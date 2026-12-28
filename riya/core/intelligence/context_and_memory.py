"""
core/intelligence/context_and_memory.py — Unified 8-Type Context & Persistent Memory Engine.

Implements all 8 structured memory layers while reusing `memory/memory_manager.py`
(SQLite `memory_entries`, strictly scoped by `owner_user_id` — zero duplicate DBs):
  1. working     — current task scratchpad (per-user/session LRU in memory)
  2. episodic    — previous activities & execution events
  3. semantic    — facts & verified knowledge
  4. procedural  — playbooks / how to perform tasks
  5. project     — project decisions & progress (maps to `projects`)
  6. learning    — mistakes, successful patterns & tool effectiveness (maps to `learning`)
  7. goal        — long-term objectives & progress tracking (maps to `goal`)
  8. preference  — user preferences (maps to `preferences`)
"""
from __future__ import annotations

import json
import re
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

MEMORY_TYPES: tuple[str, ...] = (
    "working",
    "episodic",
    "semantic",
    "procedural",
    "project",
    "learning",
    "goal",
    "preference",
)

MEMORY_TYPE_CATEGORY: Dict[str, str] = {
    "episodic": "episodic",
    "semantic": "semantic",
    "procedural": "procedural",
    "project": "projects",
    "learning": "learning",
    "goal": "goal",
    "preference": "preferences",
}

_MAX_WORKING_SCOPES = 200
_MAX_WORKING_ITEMS = 40


class ContextAndMemoryEngine:
    def __init__(self, base_dir: Optional[Path] = None):
        self.base_dir = base_dir or Path(__file__).resolve().parent.parent.parent
        self.active_project_context: Dict[str, Any] = {
            "project_name": "RIYA AI Assistant",
            "active_tasks": [],
            "last_inspected_crm_lead": None,
            "browser_session_active": False,
        }
        self._working_lock = threading.RLock()
        self._working: "OrderedDict[str, List[Dict[str, Any]]]" = OrderedDict()

    @staticmethod
    def _working_scope(owner_user_id: Optional[int], session_id: Optional[str]) -> str:
        return f"u:{owner_user_id if owner_user_id is not None else 'local'}|s:{session_id or 'default'}"

    @staticmethod
    def _slug(raw: str) -> str:
        s = re.sub(r"[^a-z0-9]+", "_", (raw or "").lower().strip()).strip("_")
        return s[:48] or f"item_{int(time.time())}"

    @staticmethod
    def _now_iso() -> str:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # ── 8-Type Memory API ────────────────────────────────────────────────────

    def record_memory(
        self,
        mem_type: str,
        key: str,
        value: Any,
        owner_user_id: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Persist an entry into one of the 8 memory types (strictly scoped per user)."""
        mt = (mem_type or "").strip().lower()
        if mt not in MEMORY_TYPES:
            raise ValueError(f"Unsupported memory type '{mem_type}'. Valid: {', '.join(MEMORY_TYPES)}")
        clean_key = str(key or "").strip()[:80]
        if not clean_key:
            raise ValueError("Memory key is required.")
        str_val = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        str_val = str_val.strip()[:360]

        if mt == "working":
            scope = self._working_scope(owner_user_id, session_id)
            rec = {"type": "working", "key": clean_key, "value": str_val, "updated": self._now_iso()}
            with self._working_lock:
                bucket = self._working.get(scope)
                if bucket is None:
                    bucket = []
                    self._working[scope] = bucket
                    while len(self._working) > _MAX_WORKING_SCOPES:
                        self._working.popitem(last=False)
                else:
                    self._working.move_to_end(scope)
                bucket[:] = [item for item in bucket if item.get("key") != clean_key]
                bucket.append(rec)
                if len(bucket) > _MAX_WORKING_ITEMS:
                    del bucket[:-_MAX_WORKING_ITEMS]
            return rec

        from memory.memory_manager import save_memory_entry
        cat = MEMORY_TYPE_CATEGORY[mt]
        saved = save_memory_entry(cat, clean_key, str_val, owner_user_id=owner_user_id)
        return {"type": mt, **saved}

    def clear_working_memory(
        self,
        owner_user_id: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> None:
        scope = self._working_scope(owner_user_id, session_id)
        with self._working_lock:
            self._working.pop(scope, None)

    def recall_typed(
        self,
        mem_type: str,
        query: str = "",
        owner_user_id: Optional[int] = None,
        session_id: Optional[str] = None,
        limit: int = 10,
    ) -> List[Dict[str, Any]]:
        """Recall entries from a single memory type scoped to owner_user_id."""
        mt = (mem_type or "").strip().lower()
        if mt not in MEMORY_TYPES:
            raise ValueError(f"Unsupported memory type '{mem_type}'.")
        q_low = (query or "").strip().lower()

        if mt == "working":
            scope = self._working_scope(owner_user_id, session_id)
            with self._working_lock:
                items = [dict(x) for x in reversed(self._working.get(scope, []))]
            if q_low:
                items = [x for x in items if q_low in x["key"].lower() or q_low in x["value"].lower()]
            return items[:max(1, limit)]

        from memory.memory_manager import list_memory_entries
        cat = MEMORY_TYPE_CATEGORY[mt]
        rows = list_memory_entries(category=cat, owner_user_id=owner_user_id)
        if q_low:
            rows = [
                r for r in rows
                if q_low in str(r.get("key", "")).lower() or q_low in str(r.get("value", "")).lower()
            ]
        return [{"type": mt, **r} for r in rows[:max(1, limit)]]

    def recall_all_types(
        self,
        query: str = "",
        owner_user_id: Optional[int] = None,
        session_id: Optional[str] = None,
        limit: int = 5,
    ) -> Dict[str, List[Dict[str, Any]]]:
        """Recall matching entries grouped across all 8 memory types."""
        return {
            mt: self.recall_typed(mt, query=query, owner_user_id=owner_user_id, session_id=session_id, limit=limit)
            for mt in MEMORY_TYPES
        }

    def get_memory_summary(
        self,
        owner_user_id: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, int]:
        """Return entry counts per memory type for telemetry and dashboard status."""
        counts: Dict[str, int] = {}
        scope = self._working_scope(owner_user_id, session_id)
        with self._working_lock:
            counts["working"] = len(self._working.get(scope, []))
        from memory.memory_manager import list_memory_entries
        for mt, cat in MEMORY_TYPE_CATEGORY.items():
            try:
                counts[mt] = len(list_memory_entries(category=cat, owner_user_id=owner_user_id))
            except Exception:
                counts[mt] = 0
        return counts

    # ── Goal Management (Stored in Goal Memory, Strictly Per-User) ───────────

    @staticmethod
    def _parse_goal(row: Dict[str, Any]) -> Dict[str, Any]:
        key = str(row.get("key") or "")
        raw = str(row.get("value") or "")
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                return {"slug": key, **data, "updated": data.get("updated") or row.get("updated", "")}
        except Exception:
            pass
        return {"slug": key, "title": raw, "status": "active", "progress": 0, "priority": "normal", "updated": row.get("updated", "")}

    def add_goal(
        self,
        title: str,
        owner_user_id: Optional[int] = None,
        priority: str = "normal",
        target_date: str = "",
    ) -> Dict[str, Any]:
        clean = (title or "").strip()[:140]
        if not clean:
            raise ValueError("Goal title is required.")
        prio = (priority or "normal").strip().lower()
        if prio not in ("low", "normal", "high", "critical"):
            prio = "normal"
        slug = self._slug(clean)
        payload = {
            "title": clean,
            "status": "active",
            "progress": 0,
            "priority": prio,
            "target_date": str(target_date or "")[:20],
            "updated": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        }
        self.record_memory("goal", slug, payload, owner_user_id=owner_user_id)
        return {"slug": slug, **payload}

    def update_goal_progress(
        self,
        slug: str,
        progress: int,
        owner_user_id: Optional[int] = None,
        status: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        clean_slug = (slug or "").strip()
        existing = [g for g in self.list_goals(owner_user_id=owner_user_id) if g["slug"] == clean_slug]
        if not existing:
            return None
        goal = dict(existing[0])
        pct = max(0, min(100, int(progress)))
        new_status = (status or ("completed" if pct >= 100 else goal.get("status", "active"))).strip().lower()
        if new_status not in ("active", "paused", "completed"):
            raise ValueError("Status must be 'active', 'paused', or 'completed'.")
        payload = {
            "title": str(goal.get("title") or clean_slug)[:140],
            "status": new_status,
            "progress": pct,
            "priority": str(goal.get("priority") or "normal"),
            "target_date": str(goal.get("target_date") or "")[:20],
            "updated": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        }
        self.record_memory("goal", clean_slug, payload, owner_user_id=owner_user_id)
        return {"slug": clean_slug, **payload}

    def complete_goal(self, slug: str, owner_user_id: Optional[int] = None) -> Optional[Dict[str, Any]]:
        return self.update_goal_progress(slug, 100, owner_user_id=owner_user_id, status="completed")

    def delete_goal(self, slug: str, owner_user_id: Optional[int] = None) -> bool:
        from memory.memory_manager import delete_memory_entry
        if owner_user_id is None:
            raise ValueError("owner_user_id is required to delete a goal safely.")
        return delete_memory_entry("goal", slug, owner_user_id=owner_user_id)

    def list_goals(self, owner_user_id: Optional[int] = None, status: Optional[str] = None) -> List[Dict[str, Any]]:
        rows = self.recall_typed("goal", owner_user_id=owner_user_id, limit=100)
        goals = [self._parse_goal(r) for r in rows]
        if status:
            want = status.strip().lower()
            goals = [g for g in goals if str(g.get("status", "")).lower() == want]
        return goals

    # ── Learning Memory (Tool Effectiveness & Execution Patterns) ────────────

    def record_tool_outcome(
        self,
        tool_name: str,
        success: bool,
        owner_user_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Update cumulative success/failure stats for a tool inside Learning Memory."""
        t_key = f"tool_stat_{self._slug(tool_name)}"
        rows = self.recall_typed("learning", query=t_key, owner_user_id=owner_user_id, limit=5)
        ok_cnt, fail_cnt = 0, 0
        for r in rows:
            if r.get("key") == t_key:
                try:
                    prev = json.loads(str(r.get("value") or "{}"))
                    ok_cnt = int(prev.get("ok", 0))
                    fail_cnt = int(prev.get("fail", 0))
                except Exception:
                    pass
                break
        if success:
            ok_cnt += 1
        else:
            fail_cnt += 1
        total = ok_cnt + fail_cnt
        stats = {"tool": str(tool_name)[:60], "ok": ok_cnt, "fail": fail_cnt, "rate": round(ok_cnt / total, 3) if total else 0.0}
        self.record_memory("learning", t_key, stats, owner_user_id=owner_user_id)
        return stats

    def get_tool_scores(self, owner_user_id: Optional[int] = None) -> Dict[str, float]:
        """Return learned success rate [0.0..1.0] keyed by tool name."""
        rows = self.recall_typed("learning", query="tool_stat_", owner_user_id=owner_user_id, limit=50)
        scores: Dict[str, float] = {}
        for r in rows:
            if not str(r.get("key", "")).startswith("tool_stat_"):
                continue
            try:
                data = json.loads(str(r.get("value") or "{}"))
                tname = str(data.get("tool") or "").strip()
                if tname:
                    scores[tname] = float(data.get("rate", 0.5))
            except Exception:
                continue
        return scores

    def record_strategy_pattern(
        self,
        domain: str,
        tool_name: str,
        summary: str,
        owner_user_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        key = f"pattern_{self._slug(domain)}_{self._slug(tool_name)}"[:60]
        return self.record_memory("learning", key, f"[{domain}] {tool_name}: {str(summary)[:220]}", owner_user_id=owner_user_id)

    # ── Backward-Compatible Loader (used by IntelligenceEngine) ──────────────

    def load_relevant_memory(
        self,
        query: str = "",
        limit: int = 5,
        owner_user_id: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        result: Dict[str, Any] = {
            "user_rules": [],
            "preferences": {},
            "relevant_matches": [],
            "project_context": self.active_project_context,
            "typed_memory": {},
            "active_goals": [],
            "tool_scores": {},
        }
        try:
            if owner_user_id is not None:
                from memory.memory_manager import list_memory_entries
                entries = list_memory_entries(owner_user_id=owner_user_id)
                result["user_rules"] = [f"{e['key']}: {e['value']}" for e in entries if e.get("category") == "learned_skills"]
                result["preferences"] = {e["key"]: e["value"] for e in entries if e.get("category") == "preferences"}
                result["lessons"] = {e["key"]: e["value"] for e in entries if e.get("category") == "learned_lessons"}
                if query:
                    ql = query.lower()
                    result["relevant_matches"] = [
                        f"[{e['category']}] {e['key']}: {e['value']}"
                        for e in entries
                        if ql in e.get("key", "").lower() or ql in e.get("value", "").lower()
                    ][:limit]
                result["typed_memory"] = self.recall_all_types(query=query, owner_user_id=owner_user_id, session_id=session_id, limit=limit)
                result["active_goals"] = self.list_goals(owner_user_id=owner_user_id, status="active")
                result["tool_scores"] = self.get_tool_scores(owner_user_id=owner_user_id)
                return result

            from memory.memory_manager import load_memory, search_memory, _entry_value
            mem = load_memory()
            seen_rules = set()
            for bucket_key in ("learned_skills", "learned_skills_and_rules", "learned_rules", "rules"):
                bucket = mem.get(bucket_key)
                if isinstance(bucket, dict):
                    for k, v in bucket.items():
                        val = _entry_value(v)
                        if val and k not in seen_rules:
                            seen_rules.add(k)
                            result["user_rules"].append(f"{k}: {val}")
            lessons = mem.get("learned_lessons")
            if isinstance(lessons, dict):
                result["lessons"] = {k: _entry_value(v) for k, v in list(lessons.items())[-10:] if _entry_value(v)}
            prefs = mem.get("preferences") or {}
            if isinstance(prefs, dict):
                for k, v in prefs.items():
                    val = _entry_value(v)
                    if val:
                        result["preferences"][k] = val
            if query:
                matches = search_memory(query, limit=limit)
                if matches and matches != "No matching memories found.":
                    result["relevant_matches"] = matches.splitlines()
            result["typed_memory"] = self.recall_all_types(query=query, owner_user_id=None, session_id=session_id, limit=limit)
            result["active_goals"] = self.list_goals(owner_user_id=None, status="active")
            result["tool_scores"] = self.get_tool_scores(owner_user_id=None)
        except Exception as e:
            result["error"] = str(e)
        return result
