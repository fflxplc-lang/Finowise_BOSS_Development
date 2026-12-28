"""
actions/self_introspection.py — Honest, live self-inventory tool for RIYA.
Reports exact counts and status of active actions, Python plugins, logical
orchestrator agents, native SQLite skills, Agency Agents Markdown guides,
OpenClaw catalog/runtime build state, MCP servers, models, and learned rules.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent

DEFAULT_INVENTORY_CACHE_TTL_S = 300.0
_inv_lock = threading.RLock()
_inv_cache: dict[str, Any] | None = None
_inv_cache_ts: float = 0.0


def invalidate_inventory_cache() -> None:
    """Force the next inventory call to re-scan disk, plugins, and skills."""
    global _inv_cache, _inv_cache_ts
    with _inv_lock:
        _inv_cache = None
        _inv_cache_ts = 0.0


def _live_mcp_status() -> dict[str, Any]:
    """Always read live in-process MCP connection status (fast O(1) dict read)."""
    mcp_server = BASE_DIR / "indian-market-mcp" / "src" / "indian_market_mcp" / "server.py"
    mcp_st = {"connected": False, "tool_count": 0}
    try:
        from core.mcp_client import get_indian_market_mcp_client
        mcp_st = get_indian_market_mcp_client().status()
    except Exception:
        pass
    return {
        "indian_market_mcp_present": mcp_server.is_file(),
        "client_wired": (BASE_DIR / "core" / "mcp_client.py").is_file(),
        "connected_in_process": bool(mcp_st.get("connected", False)),
        "tool_count": int(mcp_st.get("tool_count", 0)),
    }


def _gather_inventory(force_refresh: bool = False, ttl_s: float = DEFAULT_INVENTORY_CACHE_TTL_S) -> dict[str, Any]:
    global _inv_cache, _inv_cache_ts
    # Serialize cold scans with _inv_lock (double-checked locking) so concurrent requests
    # never race on importlib.invalidate_caches() / action discovery.
    with _inv_lock:
        now = time.monotonic()
        if not force_refresh and _inv_cache is not None and (now - _inv_cache_ts) < ttl_s:
            cached = dict(_inv_cache)
            # Refresh live MCP connection status on every call (instant in-memory read)
            cached["mcp"] = _live_mcp_status()
            cached["cache_hit"] = True
            return cached
        info = _gather_inventory_unlocked()
        info["cache_hit"] = False
        _inv_cache = dict(info)
        _inv_cache_ts = time.monotonic()
        return info


def _gather_inventory_unlocked() -> dict[str, Any]:
    info: dict[str, Any] = {}

    # 1. Active Python actions
    try:
        from core.action_loader import discover_actions
        ar = discover_actions(BASE_DIR / "actions", reserved_names=set(), logger=lambda _m: None)
        names = sorted(ar.names())
        info["actions"] = {"count": len(names), "names": names}
    except Exception as exc:
        info["actions"] = {"count": 0, "names": [], "error": str(exc)}

    # 2. Active Python plugins
    try:
        from core.plugin_loader import discover_plugins
        pr = discover_plugins(BASE_DIR / "plugins", core_tool_names=set(), logger=lambda _m: None)
        ui_list = pr.list_for_ui()
        info["python_plugins"] = {
            "count": len(ui_list),
            "enabled": [p["name"] for p in ui_list if p.get("valid") and p.get("enabled")],
            "disabled": [p["name"] for p in ui_list if p.get("valid") and not p.get("enabled")],
            "invalid": [p["name"] for p in ui_list if not p.get("valid")],
        }
    except Exception as exc:
        info["python_plugins"] = {"count": 0, "enabled": [], "error": str(exc)}

    # 3. Orchestrator logical telemetry nodes
    try:
        from core.intelligence.agent_orchestrator import AgentOrchestrator
        orch = AgentOrchestrator()
        info["orchestrator_agents"] = [
            {
                "name": n.name,
                "role": n.role,
                "assigned_model": n.assigned_model,
                "tools": list(n.tools_used),
            }
            for n in orch.agents.values()
        ]
    except Exception as exc:
        info["orchestrator_agents"] = []
        info["orchestrator_error"] = str(exc)

    # 4. Native skills from SQLite (truthful executable vs guidance vs blocked breakdown)
    db_path = BASE_DIR / "memory" / "security.db"
    native_counts: dict[str, int] = {"executable_script": 0, "guidance_only": 0, "blocked_missing_binary": 0, "total": 0}
    if db_path.is_file():
        try:
            conn = sqlite3.connect(str(db_path))
            for kind, status, cnt in conn.execute(
                "SELECT native_kind, status, COUNT(*) FROM native_skills GROUP BY native_kind, status"
            ).fetchall():
                native_counts["total"] += cnt
                if kind == "script" and status == "active":
                    native_counts["executable_script"] += cnt
                elif status == "blocked_missing_binary":
                    native_counts["blocked_missing_binary"] += cnt
                else:
                    native_counts["guidance_only"] += cnt
            conn.close()
        except Exception as exc:
            info["native_skills_error"] = str(exc)
    info["native_skills"] = native_counts

    # 5. Agency Agents Markdown library
    try:
        from core.intelligence.agency_skill_registry import AgencySkillRegistry
        ag = AgencySkillRegistry(BASE_DIR / "vendor" / "agency-agents")
        divs: dict[str, int] = {}
        for sk in ag.list_skills():
            divs[sk.category] = divs.get(sk.category, 0) + 1
        info["agency_library"] = {"count": ag.count, "executable": False, "divisions": divs}
    except Exception:
        info["agency_library"] = {"count": 0, "executable": False, "divisions": {}}

    # 6. OpenClaw catalog & build state
    try:
        from core.intelligence.openclaw_catalog import OpenClawCatalog
        oc = OpenClawCatalog(BASE_DIR / "vendor" / "openclaw-agents")
        dist_built = (BASE_DIR / "vendor" / "openclaw-agents" / "dist").is_dir()
        info["openclaw"] = {
            "skills_catalogued": oc.skill_count,
            "plugin_manifests": oc.plugin_count,
            "runtime_built": dist_built,
        }
    except Exception:
        info["openclaw"] = {"skills_catalogued": 0, "plugin_manifests": 0, "runtime_built": False}

    # 7. MCP servers (live status from active stdio client when running)
    info["mcp"] = _live_mcp_status()

    # 8. Learned rules & memory
    try:
        from memory.memory_manager import load_memory
        mem = load_memory()
        ls = mem.get("learned_skills") or {}
        ll = mem.get("learned_lessons") or {}
        notes = mem.get("notes") or {}
        info["learned_rules_count"] = len(ls) if isinstance(ls, dict) else 0
        legacy_lessons = sum(1 for k in notes if str(k).startswith("lesson_")) if isinstance(notes, dict) else 0
        info["learned_lessons_count"] = (len(ll) if isinstance(ll, dict) else 0) + legacy_lessons
    except Exception:
        info["learned_rules_count"] = 0
        info["learned_lessons_count"] = 0

    # 9. Active Gemini ladders
    try:
        from core import gemini as core_gemini
        info["models"] = {
            "live_model": core_gemini._live_model(),
            "fast_ladder": list(core_gemini._LADDERS.get(core_gemini.FAST, ())),
            "smart_ladder": list(core_gemini._LADDERS.get(core_gemini.SMART, ())),
            "key_configured": bool(core_gemini.api_key()),
        }
    except Exception:
        info["models"] = {}

    return info


def compact_inventory_line() -> str:
    """Short factual snapshot for injecting into RIYA's chat system instruction."""
    inv = _gather_inventory()
    act_c = inv["actions"]["count"]
    pl_c = len(inv["python_plugins"].get("enabled", []))
    ag_n = len(inv["orchestrator_agents"])
    ns = inv["native_skills"]
    oc = inv["openclaw"]
    return (
        f"Live RIYA Inventory: {act_c} executable Python actions, "
        f"{pl_c} enabled Python plugin(s) ({', '.join(inv['python_plugins'].get('enabled', [])) or 'none'}), "
        f"{ag_n} logical orchestrator telemetry lanes (not standalone LLMs), "
        f"{ns['total']} OpenClaw/native skills in DB ({ns['executable_script']} executable, "
        f"{ns['guidance_only']} guidance-only, {ns['blocked_missing_binary']} blocked missing binary), "
        f"{inv['agency_library']['count']} Agency Agents read-only Markdown guides, "
        f"{oc['plugin_manifests']} OpenClaw Node/TS plugin manifests (built={oc['runtime_built']}), "
        f"MCP indian-market-mcp present={inv['mcp']['indian_market_mcp_present']} "
        f"(client_wired={inv['mcp'].get('client_wired', False)}, connected={inv['mcp']['connected_in_process']}, "
        f"tools={inv['mcp'].get('tool_count', 0)}), "
        f"{inv['learned_rules_count']} learned rule(s), {inv['learned_lessons_count']} lesson(s)."
    )


def system_inventory(parameters=None, player=None, session_memory=None, speak=None) -> str:
    params = parameters or {}
    section = str(params.get("section") or "all").lower().strip()
    as_json = bool(params.get("as_json", False))
    force_refresh = bool(params.get("force_refresh", False))
    inv = _gather_inventory(force_refresh=force_refresh)

    if as_json:
        return json.dumps(inv, indent=2, ensure_ascii=False)

    lines = ["RIYA FULL LIVE INVENTORY (Verified from disk & SQLite)"]
    lines.append("─" * 54)

    if section in ("all", "agents"):
        lines.append(f"\nAGENTS / ORCHESTRATOR LANES ({len(inv['orchestrator_agents'])} — logical coordinators, not separate LLM processes):")
        for a in inv["orchestrator_agents"]:
            tools_str = ", ".join(a["tools"]) if a["tools"] else "orchestration"
            lines.append(f"  • {a['name']} — {a['role']} [model: {a['assigned_model']} | tools: {tools_str}]")

    if section in ("all", "actions", "tools"):
        acts = inv["actions"]
        lines.append(f"\nEXECUTABLE PYTHON ACTIONS ({acts['count']}):")
        lines.append("  " + ", ".join(acts["names"]))

    if section in ("all", "plugins"):
        pl = inv["python_plugins"]
        lines.append(f"\nPYTHON PLUGINS ({pl['count']} total | {len(pl.get('enabled', []))} enabled):")
        if pl.get("enabled"):
            lines.append("  Enabled: " + ", ".join(pl["enabled"]))
        if pl.get("disabled"):
            lines.append("  Disabled: " + ", ".join(pl["disabled"]))
        if pl.get("invalid"):
            lines.append("  Invalid: " + ", ".join(pl["invalid"]))
        oc = inv["openclaw"]
        lines.append(
            f"  OpenClaw Node/TS manifests: {oc['plugin_manifests']} "
            f"(runtime built: {'YES' if oc['runtime_built'] else 'NO — dist/ missing'})"
        )

    if section in ("all", "skills"):
        ns = inv["native_skills"]
        al = inv["agency_library"]
        lines.append(f"\nSKILLS:")
        lines.append(
            f"  • Native/OpenClaw DB skills: {ns['total']} total "
            f"({ns['executable_script']} executable script, {ns['guidance_only']} guidance-only Markdown, "
            f"{ns['blocked_missing_binary']} blocked missing binary)"
        )
        divs = ", ".join(f"{k}:{v}" for k, v in sorted(al.get("divisions", {}).items()))
        lines.append(f"  • Agency Agents library: {al['count']} read-only Markdown guides ({divs or 'none'})")

    if section in ("all", "models", "memory", "mcp"):
        m = inv.get("models", {})
        if m:
            lines.append(
                f"\nMODELS: live={m.get('live_model')} | "
                f"key_configured={m.get('key_configured')} | "
                f"fast={m.get('fast_ladder')}"
            )
        mcp = inv["mcp"]
        lines.append(
            f"MCP: indian-market-mcp on disk={mcp['indian_market_mcp_present']}, "
            f"client_wired={mcp.get('client_wired', False)}, "
            f"connected_in_process={mcp['connected_in_process']}, "
            f"tools={mcp.get('tool_count', 0)}"
        )
        lines.append(
            f"MEMORY LEARNING: {inv['learned_rules_count']} learned rule(s), "
            f"{inv['learned_lessons_count']} recorded correction/lesson(s)."
        )

    return "\n".join(lines)


TOOL = {
    "name": "system_inventory",
    "description": (
        "Returns RIYA's exact, real-time inventory of her own agents, executable Python actions, "
        "plugins, native/OpenClaw skills, Agency Agents Markdown guides, MCP servers, models, "
        "and learned rules. ALWAYS call this whenever Boss asks about your own capabilities, "
        "agents, skills, plugins, tools, or system details."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "section": {
                "type": "STRING",
                "description": "all | agents | actions | plugins | skills | models | memory | mcp"
            },
            "as_json": {
                "type": "BOOLEAN",
                "description": "Return structured JSON instead of formatted text"
            }
        },
        "required": []
    },
    "handler": system_inventory,
}
