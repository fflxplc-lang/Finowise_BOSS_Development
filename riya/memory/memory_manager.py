import json
import re
from datetime import datetime
from threading import Lock
from pathlib import Path
import sys


def get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent.parent


BASE_DIR         = get_base_dir()
MEMORY_PATH      = BASE_DIR / "memory" / "long_term.json"
ROOT_MEMORY_PATH = BASE_DIR / "long_term.json"
_lock            = Lock()
_sqlite_synced   = False
MAX_VALUE_LENGTH = 380

MEMORY_MAX_CHARS  = 200_000
PROMPT_CORE_CHARS = 900
PROMPT_INDEX_CHARS = 420
PROMPT_MAX_PER_CATEGORY = 6

# Reserved top-level keys that hold non-category metadata structures
_NON_CATEGORY_KEYS = {"sessions", "companion", "monitors", "boss_profile", "learned_skills_and_rules"}

# Map legacy boss_profile subkeys to canonical categories
_BOSS_PROFILE_MAP = {
    "favorites":       "favorites",
    "favorite":        "favorites",
    "locations":       "locations",
    "location":        "locations",
    "contacts":        "contact_details",
    "contact":         "contact_details",
    "contact_details": "contact_details",
    "preferences":     "preferences",
    "projects":        "projects",
    "relationships":   "relationships",
    "wishes":          "wishes",
    "notes":           "notes",
}


def _empty_memory() -> dict:
    return {
        "identity":        {},
        "favorites":       {},
        "locations":       {},
        "contact_details": {},
        "preferences":     {},
        "learned_skills":  {},
        "projects":        {},
        "relationships":   {},
        "wishes":          {},
        "notes":           {},
    }


def _entry_value(entry) -> str:
    """Accept both the {'value': ..., 'updated': ...} shape and a bare string."""
    if isinstance(entry, dict):
        return str(entry.get("value", "") or "").strip()
    if isinstance(entry, (str, int, float, bool)):
        return str(entry).strip()
    return ""


def _normalize_legacy_memory(data: dict) -> dict:
    """Non-destructively surface legacy boss_profile and learned_skills_and_rules
    records into canonical categories while keeping existing raw keys intact."""
    if not isinstance(data, dict):
        return _empty_memory()

    base = _empty_memory()
    for key in base:
        if key not in data or not isinstance(data.get(key), dict):
            data[key] = {}

    # 1. Migrate/mirror boss_profile.<subcat>.<key> into canonical categories
    bp = data.get("boss_profile")
    if isinstance(bp, dict):
        for subcat, items in bp.items():
            if not isinstance(items, dict):
                continue
            canon_cat = _BOSS_PROFILE_MAP.get(subcat.lower().strip(), "notes")
            target_cat = data.setdefault(canon_cat, {})
            if not isinstance(target_cat, dict):
                continue
            for k, v in items.items():
                val_str = _entry_value(v)
                if not val_str:
                    continue
                # If canonical category doesn't have this key yet, add it;
                # if it already has a different value under the same key (e.g. work_location),
                # preserve both by storing the boss_profile variant if not already present.
                if k not in target_cat:
                    target_cat[k] = {
                        "value": _truncate_value(val_str),
                        "updated": (v.get("updated") if isinstance(v, dict) and v.get("updated") else "2026-10-23"),
                    }
                elif _entry_value(target_cat.get(k)) != val_str:
                    alt_key = f"{k}_profile"
                    if alt_key not in target_cat:
                        target_cat[alt_key] = {
                            "value": _truncate_value(val_str),
                            "updated": (v.get("updated") if isinstance(v, dict) and v.get("updated") else "2026-10-23"),
                        }

    # 2. Migrate/mirror learned_skills_and_rules.<topic> into learned_skills
    lsr = data.get("learned_skills_and_rules")
    if isinstance(lsr, dict):
        target_ls = data.setdefault("learned_skills", {})
        if isinstance(target_ls, dict):
            for k, v in lsr.items():
                val_str = _entry_value(v)
                if not val_str:
                    continue
                if k not in target_ls:
                    target_ls[k] = {
                        "value": _truncate_value(val_str),
                        "updated": (v.get("updated") if isinstance(v, dict) and v.get("updated") else "2026-10-23"),
                    }

    return data


def load_memory() -> dict:
    if not MEMORY_PATH.exists():
        return _empty_memory()
    with _lock:
        try:
            raw = MEMORY_PATH.read_text(encoding="utf-8")
            if not raw.strip():
                return _empty_memory()
            data = json.loads(raw)
            if isinstance(data, dict):
                return _normalize_legacy_memory(data)
            return _empty_memory()
        except Exception as e:
            print(f"[Memory] ⚠️ Load error: {e}")
            return _empty_memory()


def _all_entries(memory: dict) -> list[tuple]:
    entries = []
    for cat, items in memory.items():
        if cat in _NON_CATEGORY_KEYS or not isinstance(items, dict):
            continue
        for key, entry in items.items():
            if isinstance(entry, dict) and "value" in entry:
                entries.append((cat, key, entry))
            elif isinstance(entry, str) and entry.strip():
                entries.append((cat, key, {"value": entry.strip(), "updated": "0000-00-00"}))
    return entries


_trim_notifier = None


def set_trim_notifier(fn) -> None:
    """Register a callable(str) that surfaces trims to the user."""
    global _trim_notifier
    _trim_notifier = fn


def _trim_to_limit(memory: dict) -> dict:
    if len(json.dumps(memory, ensure_ascii=False)) <= MEMORY_MAX_CHARS:
        return memory
    entries = _all_entries(memory)
    entries.sort(key=lambda t: t[2].get("updated", "0000-00-00"))
    dropped = []
    for cat, key, _ in entries:
        if len(json.dumps(memory, ensure_ascii=False)) <= MEMORY_MAX_CHARS:
            break
        if isinstance(memory.get(cat), dict) and key in memory[cat]:
            del memory[cat][key]
            dropped.append(f"{cat}/{key}")
            print(f"[Memory] 🗑️  Trimmed {cat}/{key}")
    if dropped and _trim_notifier:
        try:
            _trim_notifier(
                f"SYS: Memory full — forgot {len(dropped)} oldest entries "
                f"({', '.join(dropped[:3])}{'…' if len(dropped) > 3 else ''})"
            )
        except Exception:
            pass
    return memory


def save_memory(memory: dict) -> None:
    if not isinstance(memory, dict):
        return
    memory = _trim_to_limit(memory)
    MEMORY_PATH.parent.mkdir(parents=True, exist_ok=True)
    with _lock:
        MEMORY_PATH.write_text(
            json.dumps(memory, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )


def _truncate_value(val: str) -> str:
    if isinstance(val, str) and len(val) > MAX_VALUE_LENGTH:
        return val[:MAX_VALUE_LENGTH].rstrip() + "…"
    return val


def _recursive_update(target: dict, updates: dict) -> bool:
    changed = False
    for key, value in updates.items():
        if value is None:
            continue
        if isinstance(value, str) and not value.strip():
            continue
        if isinstance(value, dict) and "value" not in value:
            if key not in target or not isinstance(target[key], dict):
                target[key] = {}
                changed = True
            if _recursive_update(target[key], value):
                changed = True
        else:
            new_val  = _truncate_value(str(value["value"] if isinstance(value, dict) else value))
            entry    = {"value": new_val, "updated": datetime.now().strftime("%Y-%m-%d")}
            if isinstance(value, dict):
                for extra_k, extra_v in value.items():
                    if extra_k not in ("value", "updated"):
                        entry[extra_k] = extra_v
            existing = target.get(key, {})
            if not isinstance(existing, dict) or existing.get("value") != new_val:
                target[key] = entry
                changed = True
    return changed


def update_memory(memory_update: dict) -> dict:
    if not isinstance(memory_update, dict) or not memory_update:
        return load_memory()
    memory = load_memory()
    if _recursive_update(memory, memory_update):
        save_memory(memory)
        print(f"[Memory] 💾 Saved: {list(memory_update.keys())}")
    return memory


def _pretty(key: str) -> str:
    return str(key).replace("_", " ").strip()


# Identity is always in the prompt; these categories compete for the remaining
# budget by recency.
_CATEGORY_LABELS = {
    "favorites":       "Boss's Favorites",
    "locations":       "Saved Locations & Addresses",
    "contact_details": "Contact Details & Info",
    "preferences":     "Preferences",
    "learned_skills":  "Learned Rules & Habits",
    "projects":        "Active projects / goals",
    "relationships":   "People in their life",
    "wishes":          "Wishes / plans",
    "learned_lessons": "Learned Lessons",
    "episodic":        "Episodic Memory (Activities & Events)",
    "semantic":        "Semantic Memory (Facts & Knowledge)",
    "procedural":      "Procedural Memory (Task Playbooks)",
    "learning":        "Learning Memory (Strategies & Patterns)",
    "goal":            "Goal Memory (Long-Term Objectives)",
    "notes":           "Notes",
}

_IDENTITY_FIELDS = ["name", "age", "birthday", "city", "job",
                    "language", "school", "nationality"]


def format_memory_for_prompt(memory: dict | None) -> str:
    """Build the memory block that goes into the system prompt."""
    if not memory or not isinstance(memory, dict):
        return ""

    memory = _normalize_legacy_memory(dict(memory))
    core_lines: list[str] = []

    # 1. Identity - always, in full
    identity = memory.get("identity", {}) or {}
    if isinstance(identity, dict):
        for field in _IDENTITY_FIELDS:
            val = _entry_value(identity.get(field))
            if not val:
                continue
            if field == "language":
                core_lines.append(
                    f"Has spoken to you in: {val} (an observation about the past — "
                    f"always answer in the language of their CURRENT message)")
            else:
                core_lines.append(f"{field.title()}: {val}")
        for key, entry in identity.items():
            if key in _IDENTITY_FIELDS:
                continue
            val = _entry_value(entry)
            if val:
                core_lines.append(f"{_pretty(key).title()}: {val}")

    # 2. Everything else, most recently updated first
    rest: list[tuple[str, str, str, str]] = []   # (updated, cat, key, value)
    for cat in _CATEGORY_LABELS:
        cat_dict = memory.get(cat, {}) or {}
        if not isinstance(cat_dict, dict):
            continue
        for key, entry in cat_dict.items():
            val = _entry_value(entry)
            if not val:
                continue
            updated = (entry.get("updated", "") if isinstance(entry, dict) else "") or "0000-00-00"
            rest.append((updated, cat, key, val))
    rest.sort(key=lambda t: t[0], reverse=True)

    used     = sum(len(l) + 1 for l in core_lines)
    shown: dict[str, list[str]] = {}
    overflow: dict[str, list[str]] = {}

    per_cat_used: dict[str, int] = {}
    for _updated, cat, key, val in rest:
        line = f"  - {_pretty(key).title()}: {val}"
        if (per_cat_used.get(cat, 0) < PROMPT_MAX_PER_CATEGORY
                and used + len(line) + 1 <= PROMPT_CORE_CHARS):
            shown.setdefault(cat, []).append(line)
            per_cat_used[cat] = per_cat_used.get(cat, 0) + 1
            used += len(line) + 1
        else:
            overflow.setdefault(cat, []).append(_pretty(key))

    indexed: list[str] = []
    if overflow:
        cats   = [c for c in _CATEGORY_LABELS if overflow.get(c)]
        cursor = {c: 0 for c in cats}
        while cats:
            for cat in list(cats):
                i = cursor[cat]
                if i >= len(overflow[cat]):
                    cats.remove(cat)
                    continue
                indexed.append(overflow[cat][i])
                cursor[cat] = i + 1

    for cat, label in _CATEGORY_LABELS.items():
        if shown.get(cat):
            core_lines.append("")
            core_lines.append(f"{label}:")
            core_lines.extend(shown[cat])

    if not core_lines and not indexed:
        return ""

    out = [
        "[WHAT YOU KNOW ABOUT THIS PERSON — use naturally, never recite like a list]",
        *core_lines,
    ]

    # 3. The index of what is on disk but not in this prompt
    if indexed:
        budget, names = PROMPT_INDEX_CHARS, []
        for n in indexed:
            if budget - len(n) - 2 < 0:
                break
            names.append(n)
            budget -= len(n) + 2
        if names:
            out.append("")
            out.append(
                "[ALSO REMEMBERED — values not shown here. Call recall_memory "
                "with a keyword to read any of these before saying you do not know]"
            )
            out.append(", ".join(names)
                       + (f" (+{len(indexed) - len(names)} more)"
                          if len(indexed) > len(names) else ""))

    return "\n".join(out) + "\n"


# ── Recall ────────────────────────────────────────────────────────────────────

def _score(query_words: list[str], cat: str, key: str, value: str) -> int:
    """Cheap lexical relevance."""
    hay_key = _pretty(key).lower()
    hay_val = value.lower()
    cat_low = _pretty(cat).lower()
    score   = 0
    for w in query_words:
        if not w:
            continue
        if w == hay_key:
            score += 10
        elif w in hay_key:
            score += 6
        if w in hay_val:
            score += 3
        if w in cat_low or w in cat.lower():
            score += 2
    return score


def search_memory(query: str, limit: int = 8) -> str:
    """Find stored facts matching `query`. Backs the recall_memory tool."""
    memory = load_memory()
    words  = [w for w in re.split(r"[^\w]+", (query or "").lower()) if len(w) > 1]

    rows: list[tuple[int, str, str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()

    for cat, items in memory.items():
        if cat in _NON_CATEGORY_KEYS or not isinstance(items, dict):
            continue
        for key, entry in items.items():
            val = _entry_value(entry)
            if not val:
                continue
            pair = (cat, _pretty(key).lower())
            if pair in seen_pairs:
                continue
            seen_pairs.add(pair)
            s = _score(words, cat, key, val) if words else 1
            if s > 0:
                rows.append((s, cat, key, val))

    if not rows:
        return (f"Nothing stored about '{query}'." if query
                else "I have not stored anything about this person yet.")

    rows.sort(key=lambda r: (-r[0], r[2]))
    lines = [f"{cat}/{_pretty(key)}: {val}" for _s, cat, key, val in rows[:max(1, limit)]]
    head  = (f"Stored facts matching '{query}':" if query
             else "Everything currently stored:")
    more  = (f"\n(+{len(rows) - len(lines)} more — search with a narrower keyword)"
             if len(rows) > len(lines) else "")
    return head + "\n" + "\n".join(lines) + more


def _norm_key(key: str) -> str:
    cleaned = re.sub(r"[^a-z0-9]+", "_", str(key or "").strip().lower()).strip("_")
    return cleaned or str(key or "").strip().lower()


def _infer_root_category(key: str) -> str:
    low = key.lower()
    if "identity" in low or "creator" in low:
        return "identity"
    if "favorite" in low or "beverage" in low:
        return "favorites"
    if "phone" in low or "contact" in low:
        return "contact_details"
    if "rule" in low or "protocol" in low or "preference" in low:
        return "learned_skills"
    return "notes"


def _get_sec_db():
    try:
        from security.database import get_security_db
        return get_security_db()
    except Exception:
        return None


def sync_memory_to_sqlite(force: bool = False) -> int:
    """Idempotently mirror memory/long_term.json and root long_term.json into SQLite memory_entries."""
    global _sqlite_synced
    if _sqlite_synced and not force:
        return 0
    db = _get_sec_db()
    if db is None:
        return 0

    inserted = 0
    candidates: list[tuple[str, str, str, str, str]] = []  # (category, key, value, updated, source)
    mem = load_memory()
    for cat, items in mem.items():
        if cat in _NON_CATEGORY_KEYS or not isinstance(items, dict):
            continue
        for k, entry in items.items():
            val = _entry_value(entry)
            if not val:
                continue
            upd = (entry.get("updated", "") if isinstance(entry, dict) else "") or datetime.now().strftime("%Y-%m-%d")
            candidates.append((cat, str(k), val, str(upd), "memory_json"))

    if ROOT_MEMORY_PATH.exists():
        try:
            root_raw = json.loads(ROOT_MEMORY_PATH.read_text(encoding="utf-8"))
            if isinstance(root_raw, dict):
                for k, v in root_raw.items():
                    val = _entry_value(v)
                    if not val:
                        continue
                    cat = _infer_root_category(str(k))
                    candidates.append((cat, str(k), _truncate_value(val), "2026-10-23", "root_json"))
        except Exception:
            pass

    with db.get_connection() as conn:
        for cat, key, val, upd, src in candidates:
            nk = _norm_key(key)
            existing = conn.execute(
                "SELECT value FROM memory_entries WHERE category = ? AND norm_key = ?",
                (cat, nk),
            ).fetchone()
            if existing is None:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO memory_entries (category, key, norm_key, value, updated, source)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (cat, key, nk, val, upd, src),
                )
                inserted += 1
            elif existing["value"] != val and src == "root_json":
                alt_nk = f"{nk}_root"
                alt_key = f"{key}_root"
                conn.execute(
                    """
                    INSERT OR IGNORE INTO memory_entries (category, key, norm_key, value, updated, source)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (cat, alt_key, alt_nk, val, upd, src),
                )
                inserted += 1
        conn.commit()

    _sqlite_synced = True
    return inserted


def list_memory_entries(category: str | None = None, owner_user_id: int | None = None) -> list[dict]:
    """Return memory entries from SQLite scoped to owner_user_id when provided."""
    if owner_user_id is None:
        sync_memory_to_sqlite()
    db = _get_sec_db()
    if db is None:
        if owner_user_id is not None:
            return []
        rows = all_entries_for_ui()
        if category:
            rows = [r for r in rows if r["category"] == category]
        return rows

    with db.get_connection() as conn:
        clauses: list[str] = []
        params: list = []
        if owner_user_id is not None:
            clauses.append("owner_user_id = ?")
            params.append(int(owner_user_id))
        if category:
            clauses.append("category = ?")
            params.append(category)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        cur = conn.execute(
            f"SELECT category, key, value, updated FROM memory_entries{where} ORDER BY updated DESC, id DESC",
            params,
        )
        return [dict(r) for r in cur.fetchall()]


def save_memory_entry(category: str, key: str, value: str, owner_user_id: int | None = None) -> dict:
    """Upsert into SQLite memory_entries (scoped per user when owner_user_id is set)."""
    if owner_user_id is None:
        sync_memory_to_sqlite()
    valid = set(_CATEGORY_LABELS.keys()) | {"identity"}
    cat = category if category in valid else "notes"
    clean_key = str(key).strip()
    clean_val = _truncate_value(str(value).strip())
    upd = datetime.now().strftime("%Y-%m-%d")
    nk = _norm_key(clean_key)

    db = _get_sec_db()
    uid = int(owner_user_id) if owner_user_id is not None else 0
    if db is not None:
        with db.get_connection() as conn:
            if owner_user_id is None:
                row = conn.execute(
                    "SELECT id FROM admin_users ORDER BY CASE WHEN LOWER(username) = 'boss' THEN 0 ELSE 1 END, id ASC LIMIT 1"
                ).fetchone()
                uid = int(row[0]) if row else 0
            conn.execute(
                """
                INSERT INTO memory_entries (owner_user_id, category, key, norm_key, value, updated, source)
                VALUES (?, ?, ?, ?, ?, ?, 'sqlite')
                ON CONFLICT(owner_user_id, category, norm_key) DO UPDATE SET
                    key = excluded.key,
                    value = excluded.value,
                    updated = excluded.updated,
                    source = 'sqlite'
                """,
                (uid, cat, clean_key, nk, clean_val, upd),
            )
            conn.commit()
    # Mirror to legacy global JSON ONLY for desktop single-user mode (owner_user_id is None).
    if owner_user_id is None:
        update_memory({cat: {clean_key: {"value": clean_val}}})
    return {"category": cat, "key": clean_key, "value": clean_val, "updated": upd}


def delete_memory_entry(
    category: str,
    key: str,
    owner_user_id: int | None = None,
    allow_global: bool = False,
) -> bool:
    """Delete from SQLite memory_entries (scoped per user; refuses unscoped delete unless allow_global=True)."""
    if owner_user_id is None and not allow_global:
        raise ValueError("Refusing unscoped cross-user memory delete without owner_user_id.")
    if owner_user_id is None:
        sync_memory_to_sqlite()
    nk = _norm_key(key)
    deleted = False
    db = _get_sec_db()
    if db is not None:
        with db.get_connection() as conn:
            if owner_user_id is not None:
                cur = conn.execute(
                    "DELETE FROM memory_entries WHERE owner_user_id = ? AND category = ? AND (key = ? OR norm_key = ?)",
                    (int(owner_user_id), category, key, nk),
                )
            else:
                cur = conn.execute(
                    "DELETE FROM memory_entries WHERE category = ? AND (key = ? OR norm_key = ?)",
                    (category, key, nk),
                )
            conn.commit()
            deleted = cur.rowcount > 0
    if owner_user_id is None and allow_global:
        json_res = forget(key, category)
        return deleted or json_res.startswith("Forgotten:")
    return deleted


def format_user_memory_for_prompt(owner_user_id: int, max_chars: int = 2500) -> str:
    """Format strictly one user's SQLite memory entries for LLM system prompt injection."""
    entries = list_memory_entries(owner_user_id=owner_user_id)
    if not entries:
        return ""
    lines: list[str] = []
    used = 0
    for e in entries:
        line = f"- [{e['category']}] {e['key']}: {e['value']}"
        if used + len(line) > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
    return "\n".join(lines)


def all_entries_for_ui() -> list[dict]:
    """Flat list for the memory panel."""
    memory = load_memory()
    rows = []
    for cat, items in memory.items():
        if cat in _NON_CATEGORY_KEYS or not isinstance(items, dict):
            continue
        for key, entry in items.items():
            val = _entry_value(entry)
            if not val:
                continue
            rows.append({
                "category": cat,
                "key":      key,
                "value":    val,
                "updated":  (entry.get("updated", "") if isinstance(entry, dict) else ""),
            })
    rows.sort(key=lambda r: (r["updated"] or "0000-00-00"), reverse=True)
    return rows


def remember(key: str, value: str, category: str = "notes") -> str:
    valid = set(_CATEGORY_LABELS.keys()) | {"identity"}
    if category not in valid:
        category = "notes"
    update_memory({category: {key: {"value": value}}})
    return f"Remembered: {category}/{key} = {value}"


def forget(key: str, category: str = "notes") -> str:
    memory = load_memory()
    cat    = memory.get(category, {})
    if isinstance(cat, dict) and key in cat:
        del cat[key]
        memory[category] = cat
        save_memory(memory)
        return f"Forgotten: {category}/{key}"
    return f"Not found: {category}/{key}"


forget_memory = forget


# ── Session memory ─────────────────────────────────────────────────────────────

_SESSION_MAX = 3


def save_session_summary(summary: str, language: str = "") -> None:
    """Append a 1-2 sentence session summary to long_term.json['sessions']."""
    summary = (summary or "").strip()
    if not summary:
        return
    memory   = load_memory()
    sessions = memory.get("sessions", [])
    if not isinstance(sessions, list):
        sessions = []
    entry: dict = {
        "date":    datetime.now().strftime("%Y-%m-%d"),
        "summary": summary[:280],
    }
    if language:
        entry["language"] = language
    sessions.append(entry)
    memory["sessions"] = sessions[-_SESSION_MAX:]
    save_memory(memory)
    print(f"[Memory] 📝 Session saved ({entry['date']}): {summary[:60]}…")


def pop_last_session() -> dict | None:
    """Return AND remove the most recent session entry."""
    with _lock:
        if not MEMORY_PATH.exists():
            return None
        try:
            memory   = json.loads(MEMORY_PATH.read_text(encoding="utf-8"))
            sessions = memory.get("sessions", [])
            if not isinstance(sessions, list) or not sessions:
                return None
            entry = sessions.pop()
            memory["sessions"] = sessions
            MEMORY_PATH.write_text(
                json.dumps(memory, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            return entry
        except Exception as e:
            print(f"[Memory] ⚠️ pop_last_session error: {e}")
            return None
