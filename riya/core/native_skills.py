"""
core/native_skills.py — Riya-native skill layer absorbed from the OpenClaw catalog.

Two kinds of skill are absorbed, and they are not the same thing:

  guidance  A SKILL.md with no executable payload. It is *knowledge*, not a
            function, so it is exposed through ``native_knowledge`` (search +
            read) rather than turned into a fake callable.
  script    A skill that ships a real helper script with no external binary
            dependency. It is wrapped as a direct in-process Python callable.

Skills that shell out to a CLI binary that is not installed (gh, jq, notion,
himalaya, ...) are recorded with status 'blocked_missing_binary' and are NOT
registered — a wrapper that always fails is worse than no wrapper.

Every invocation goes through PolicyGate: argument sanitising, sensitive-path
blocking, and plan_id authorisation for anything that mutates.
"""
from __future__ import annotations

import ast
import json
import re
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from core.policy_gate import PolicyViolationError, get_policy_gate

BASE_DIR = Path(__file__).resolve().parent.parent
CATALOG_ROOT = BASE_DIR / "vendor" / "openclaw-agents"
NATIVE_SKILLS_DIR = BASE_DIR / "skills" / "native"

_BINS_RE = re.compile(r'"bins"\s*:\s*\[([^\]]*)\]')
_MAX_BODY = 10_000


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _db():
    from security.database import get_security_db
    return get_security_db()


def _read(path: Path) -> Optional[str]:
    try:
        return path.read_text(encoding="utf-8-sig", errors="replace")
    except OSError:
        return None


def required_bins(skill_md: Path) -> list[str]:
    text = _read(skill_md) or ""
    m = _BINS_RE.search(text)
    return re.findall(r'"([^"]+)"', m.group(1)) if m else []


def classify(skill_md: Path) -> tuple[str, list[str]]:
    """Return (native_kind, missing_bins). native_kind is never 'blocked' — status carries that."""
    missing = [b for b in required_bins(skill_md) if shutil.which(b) is None]
    if missing:
        return "binary", missing
    return ("script" if has_native_entrypoint(skill_md) else "guidance"), []


# Scripts that are exercised in-process. A skill is only a 'script' skill if a
# reviewed entrypoint is listed here; bundled helper scripts alone do not make
# one, because they may spawn processes or drive a live app.
NATIVE_ENTRYPOINTS = {
    "skill-creator": ("package_skill", "quick_validate"),
}


def has_native_entrypoint(skill_md: Path) -> bool:
    return skill_md.parent.name in NATIVE_ENTRYPOINTS


# ---- PolicyGate plumbing -------------------------------------------------

def _authorize(action: str, parameters: dict, *, mutating: bool, paths: list[str] = ()) -> dict:
    """Fail-closed authorisation for a native skill call."""
    gate = get_policy_gate()
    plan_id = str(parameters.get("plan_id", "")).strip()
    args = [action, *[str(v) for v in parameters.values() if isinstance(v, (str, int))]]

    for pat in (";", "&&", "||", "|", "`", "$("):
        for a in args:
            if pat in a:
                raise PolicyViolationError(f"Command injection character sequence '{pat}' in argument '{a}'.")

    gate.validate_argument_paths([str(p) for p in paths] + args)

    if mutating:
        if not plan_id:
            raise PolicyViolationError(
                f"Native skill action '{action}' mutates state and requires an approved Plan ID."
            )
        if not re.match(r"^[a-zA-Z0-9_\-]{4,64}$", plan_id) or plan_id.lower() in ("none", "null", "undefined"):
            raise PolicyViolationError(f"Invalid Plan ID '{plan_id}'.")
        if not gate.verify_approved_plan(plan_id, owner_user_id=parameters.get("owner_user_id")):
            raise PolicyViolationError(
                f"Plan ID '{plan_id}' is not registered as an approved, unexpired plan."
            )

    gate.log_audit(
        event_type="native_skill_call",
        command=f"native:{action}",
        risk_tier="HIGH_RISK" if mutating else "LOW_RISK",
        plan_id=plan_id or "N/A",
        decision="ALLOWED",
        details=str({k: v for k, v in parameters.items() if k != "plan_id"})[:400],
    )
    return {"plan_id": plan_id, "mutating": mutating}


# ---- absorbed script skills ---------------------------------------------

def _load_module(path: Path, name: str):
    import importlib.util
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot build import spec for {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _skill_package_skill(parameters: dict) -> str:
    """skill-creator/package_skill — bundles a skill folder into a .skill zip, in-process."""
    src = str(parameters.get("skill_path", "")).strip()
    if not src:
        return "Please give skill_path (a skill folder inside skills/)."
    path = (BASE_DIR / src).resolve() if not Path(src).is_absolute() else Path(src).resolve()
    out_dir = str(parameters.get("output_dir", "")).strip()

    _authorize("skill_package", parameters, mutating=True, paths=[str(path)] + ([out_dir] if out_dir else []))

    try:
        path.relative_to(NATIVE_SKILLS_DIR.resolve())
    except ValueError:
        return f"Refused: skill_path must live inside {NATIVE_SKILLS_DIR}."
    if not path.is_dir():
        return f"No such skill folder: {path}"

    scripts_dir = CATALOG_ROOT / "skills" / "skill-creator" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        module = _load_module(scripts_dir / "package_skill.py", "_riya_package_skill")
    except Exception as exc:
        return f"Could not load packager: {exc}"

    target = Path(out_dir).resolve() if out_dir else (BASE_DIR / "memory" / "skill_packages")
    try:
        target.relative_to((BASE_DIR / "memory").resolve())
    except ValueError:
        return f"Refused: output_dir must live inside {BASE_DIR / 'memory'}."
    target.mkdir(parents=True, exist_ok=True)
    try:
        result = module.package_skill(path, target)
    except Exception as exc:
        return f"Packaging failed: {exc}"
    return f"Packaged {path.name} -> {result}" if result else f"Packaging reported a problem for {path.name}."


def _skill_quick_validate(parameters: dict) -> str:
    """skill-creator/quick_validate — validates a SKILL.md frontmatter, read-only."""
    src = str(parameters.get("skill_path", "")).strip()
    if not src:
        return "Please give skill_path (a skill folder)."
    path = (BASE_DIR / src).resolve() if not Path(src).is_absolute() else Path(src).resolve()
    _authorize("skill_validate", parameters, mutating=False, paths=[str(path)])

    try:
        path.relative_to(NATIVE_SKILLS_DIR.resolve())
    except ValueError:
        return f"Refused: skill_path must live inside {NATIVE_SKILLS_DIR}."
    if not path.is_dir():
        return f"No such skill folder: {path}"

    scripts_dir = CATALOG_ROOT / "skills" / "skill-creator" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    module = _load_module(scripts_dir / "quick_validate.py", "_riya_quick_validate")
    valid, message = module.validate_skill(path)
    return f"{'VALID' if valid else 'INVALID'}: {message}"


def _safe_ast_scan(path: Path) -> list[str]:
    """Flag subprocess/exec imports in an absorbed script so the import is honest about it."""
    try:
        tree = ast.parse(_read(path) or "")
    except SyntaxError as exc:
        return [f"syntax error: {exc}"]
    flags = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for a in node.names:
                if a.name in ("subprocess", "ctypes", "pty"):
                    flags.append(f"import {a.name}")
        elif isinstance(node, ast.ImportFrom) and node.module in ("subprocess", "ctypes", "pty"):
            flags.append(f"from {node.module} import ...")
    return flags


# ---- registration --------------------------------------------------------

def register_skill(skill_id: str, plan_id: str = "") -> dict:
    """Record one catalogue skill in native_skills. Idempotent."""
    from core.intelligence.openclaw_catalog import OpenClawCatalog
    cat = OpenClawCatalog()
    skill = cat.get_skill(skill_id)
    if skill is None:
        raise KeyError(f"Unknown skill_id '{skill_id}'")

    kind, missing = classify(skill.file_path)
    status = "blocked_missing_binary" if missing else "active"
    tool_name = {
        "bundled/skill-creator": "native_skill_creator",
    }.get(skill_id)

    row = {
        "skill_id": skill_id,
        "name": skill.name,
        "description": skill.description,
        "native_kind": kind,
        "tool_name": tool_name,
        "provider": "riya_native",
        "legacy_provider": "openclaw",
        "plan_id": plan_id,
        "source_path": str(skill.file_path.relative_to(BASE_DIR)),
        "imported_at": _now(),
        "status": status,
    }
    if missing:
        row["description"] = f"{skill.description} [needs: {', '.join(missing)}]"

    with _db().get_connection() as conn:
        conn.execute("""
            INSERT INTO native_skills
              (skill_id, name, description, native_kind, tool_name, provider,
               legacy_provider, plan_id, source_path, imported_at, status)
            VALUES (:skill_id, :name, :description, :native_kind, :tool_name, :provider,
                    :legacy_provider, :plan_id, :source_path, :imported_at, :status)
            ON CONFLICT(skill_id) DO UPDATE SET
              name=excluded.name, description=excluded.description,
              native_kind=excluded.native_kind, tool_name=excluded.tool_name,
              plan_id=excluded.plan_id, source_path=excluded.source_path,
              imported_at=excluded.imported_at, status=excluded.status;
        """, row)
        conn.commit()
    return row


def register_all(plan_id: str = "") -> dict:
    """Absorb the whole catalogue. Returns a per-status summary."""
    from core.intelligence.openclaw_catalog import OpenClawCatalog
    cat = OpenClawCatalog()
    summary = {"active": 0, "blocked_missing_binary": 0, "by_kind": {}}
    for s in cat.list_skills():
        row = register_skill(s.skill_id, plan_id)
        summary[row["status"]] = summary.get(row["status"], 0) + 1
        summary["by_kind"][row["native_kind"]] = summary["by_kind"].get(row["native_kind"], 0) + 1
    return summary


# ---- native knowledge (guidance skills) ----------------------------------

def native_knowledge(parameters: dict) -> str:
    action = str(parameters.get("action", "search")).lower().strip()
    query = str(parameters.get("query", "")).strip()[:200]
    skill_id = str(parameters.get("skill_id", "")).strip()[:200]

    if action == "stats":
        with _db().get_connection() as conn:
            cur = conn.execute("SELECT native_kind, status, COUNT(*) AS n FROM native_skills GROUP BY native_kind, status")
            rows = [dict(r) for r in cur.fetchall()]
        return json.dumps(rows)

    if action == "read":
        if not skill_id:
            return "Please give skill_id."
        _authorize("knowledge_read", parameters, mutating=False)
        from core.intelligence.openclaw_catalog import OpenClawCatalog
        body = OpenClawCatalog().load_instructions(skill_id)
        if not body:
            return f"No readable native skill '{skill_id}'."
        return ("NATIVE SKILL REFERENCE (guidance only; it cannot execute anything).\n\n"
                + body[:_MAX_BODY])

    if not query:
        return "Please give a topic to search."
    _authorize("knowledge_search", parameters, mutating=False)
    from core.intelligence.openclaw_catalog import OpenClawCatalog
    hits = OpenClawCatalog().search_skills(query, limit=5)
    if not hits:
        return "No matching native skill."
    with _db().get_connection() as conn:
        statuses = {r["skill_id"]: r["status"] for r in conn.execute("SELECT skill_id, status FROM native_skills")}
    lines = []
    for s in hits:
        st = statuses.get(s.skill_id, "unknown")
        lines.append(f"- {s.skill_id} [{st}]: {s.name} — {s.description[:140]}")
    return "\n".join(lines)


TOOL_KNOWLEDGE = {
    "name": "native_knowledge",
    "description": (
        "Search and read Riya's native skill knowledge base (absorbed from the OpenClaw catalog). "
        "Guidance skills are reference material — use them to inform how you do a task with existing "
        "tools. Skills marked blocked_missing_binary need an external CLI that is not installed."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {"type": "STRING", "description": "'search' | 'read' | 'stats'"},
            "query": {"type": "STRING", "description": "Search keywords for action=search."},
            "skill_id": {"type": "STRING", "description": "Skill id for action=read."},
        },
        "required": ["action"],
    },
    "handler": native_knowledge,
}

TOOL_SKILL_CREATOR = {
    "name": "native_skill_creator",
    "description": (
        "Package or validate a native skill folder in skills/native. Packaging writes a .skill "
        "archive and requires a Plan ID; validation is read-only."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {"type": "STRING", "description": "'validate' | 'package'"},
            "skill_path": {"type": "STRING", "description": "Folder inside skills/native."},
            "output_dir": {"type": "STRING", "description": "Optional output directory (package only)."},
            "plan_id": {"type": "STRING", "description": "Required for action=package."},
        },
        "required": ["action", "skill_path"],
    },
    "handler": None,
}


def native_skill_creator(parameters: dict) -> str:
    action = str(parameters.get("action", "validate")).lower().strip()
    if action == "validate":
        return _skill_quick_validate(parameters)
    if action == "package":
        return _skill_package_skill(parameters)
    return "Unknown action. Use 'validate' or 'package'."


TOOL_SKILL_CREATOR["handler"] = native_skill_creator
