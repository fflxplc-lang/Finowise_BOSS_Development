"""Guardian — RIYA's own health monitor.

"Guardian" (also "Gardian", "security agent", "auto bug fixer") is RIYA itself
watching RIYA: the SecurityAgent (permission and credential checks), the
VerificationAgent (checks tool results) and this module, the System Health
Monitor. It is never a CRM client.

What it does
- On start and every RIYA_GUARDIAN_INTERVAL_S seconds (default 600) it checks
  every registered tool and the packages each one needs, without importing
  them (importlib.util.find_spec).
- A tool whose package is missing is marked DEGRADED and switched to its
  fallback (web_search: DuckDuckGo -> Google Search grounding), so people keep
  getting answers.
- Each problem becomes an incident: the tool, the exact root cause, the
  fallback in use and the exact command that fixes it in RIYA's own venv.

What it never does
- It never runs pip, a shell or any code because of something said in chat.
  A repair runs only from repair(), which the API allows to a BOSS admin
  alone, and only for a package in REPAIRS below: a fixed argument list,
  no shell, nothing taken from the request but the tool's name.
"""
from __future__ import annotations

import importlib
import importlib.util
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

# tool -> what it needs. "modules" is a list of alternatives: any one present is enough.
TOOL_DEPENDENCIES: Dict[str, Dict[str, Any]] = {
    "web_search": {
        "modules": ["ddgs", "duckduckgo_search"],
        "package": "ddgs>=9,<10",
        "fallback": "Google Search grounding",
        "label": "Web search (DuckDuckGo)",
    },
    "voice_tts": {
        "modules": ["edge_tts"],
        "package": "edge-tts>=7.4.3",
        "fallback": "the browser's own voice",
        "label": "Voice Mode speech",
    },
}

# Tools for RIYA on a desktop (screen, mouse, apps, phone). On the shared server (multi-user mode)
# they are never offered, so a missing desktop package there is not a fault and is not reported.
DESKTOP_ONLY_TOOLS = {
    "screen_processor", "open_app", "desktop_control", "computer_control", "computer_settings",
    "start_gesture_control", "stop_gesture_control", "external_control", "phone_control", "send_message",
    "work_controller", "get_exact_location", "openclaw_run", "self_modify", "reminder", "auto_install_tool",
    "game_updater", "file_controller", "file_processor", "dev_agent", "code_helper", "system_inventory",
    "manage_plugins", "openclaw_skills", "browser_control", "playwright_mcp", "crm_browser_agent",
    "play_background_music", "youtube_video", "media_generate",
}


def _server_mode() -> bool:
    return os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")


# The only installs repair() may run. Keys are tool names; values are fixed pip specs.
REPAIRS: Dict[str, str] = {name: dep["package"] for name, dep in TOOL_DEPENDENCIES.items()}

_GUARDIAN_WORDS = re.compile(
    r"\b(?:guardian|gaurdian|gardian|gardien|guardain|gaurdain|guardien|garidan|"
    r"security\s*agent|sec\s*agent|auto[\s-]*bug[\s-]*fix(?:er)?|bug\s*fixer|self[\s-]*heal(?:ing)?|"
    r"health\s*monitor|system\s*health)\b",
    re.I,
)

_lock = threading.Lock()
_state: Dict[str, Any] = {"checked_at": None, "tools": {}, "incidents": [], "checks": 0}
_thread: Optional[threading.Thread] = None


def is_guardian_query(text: str) -> bool:
    """True when the message is about Guardian / RIYA's own health (never a client lookup)."""
    return bool(_GUARDIAN_WORDS.search(str(text or "")))


def _module_present(name: str) -> bool:
    """Installed right now: on disk, not only still loaded in this process from before an uninstall."""
    importlib.invalidate_caches()
    mod = sys.modules.get(name)
    if mod is not None:
        spec = getattr(mod, "__spec__", None)
        origin = getattr(spec, "origin", None) or getattr(mod, "__file__", None)
        if origin and origin not in ("built-in", "frozen") and not os.path.exists(origin):
            return False
        return True
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def venv_pip_command(package: str) -> str:
    """The exact command an admin runs on the server, in RIYA's own venv (never the system pip)."""
    prefix = Path(sys.prefix)
    home = Path.home()
    try:
        shown = "~/" + str(prefix.relative_to(home))
    except ValueError:
        shown = prefix.name or str(prefix)
    return f"{shown}/bin/pip install '{package}'"


def _registered_tools() -> Dict[str, Dict[str, Any]]:
    """Every action RIYA discovered, with whether it loaded."""
    out: Dict[str, Dict[str, Any]] = {}
    try:
        from core.action_loader import discover_actions
        base = Path(__file__).resolve().parent.parent
        reg = discover_actions(base / "actions", logger=lambda *_: None)
        for rec in getattr(reg, "_all_records", []) or []:
            out[rec.name] = {"loaded": bool(rec.valid), "error": str(rec.error or "")[:200]}
    except Exception as exc:  # the check itself must never take RIYA down
        out["_registry"] = {"loaded": False, "error": f"{type(exc).__name__}: {exc}"[:200]}
    return out


def check_tools(registered: Optional[Dict[str, Dict[str, Any]]] = None) -> Dict[str, Any]:
    """Run one health check and return the new state. Safe to call at any time."""
    tools: Dict[str, Dict[str, Any]] = {}
    incidents: List[Dict[str, Any]] = []
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    for name, dep in TOOL_DEPENDENCIES.items():
        present = [m for m in dep["modules"] if _module_present(m)]
        if present:
            tools[name] = {"status": "HEALTHY", "provider": present[0], "label": dep["label"]}
            continue
        tools[name] = {"status": "DEGRADED", "provider": dep["fallback"], "label": dep["label"]}
        incidents.append({
            "tool": name,
            "label": dep["label"],
            "root_cause": "missing_dependency: none of " + ", ".join(dep["modules"]) + " is installed in RIYA's venv",
            "fallback": dep["fallback"],
            "fix_command": venv_pip_command(dep["package"]),
            "repairable": name in REPAIRS,
            "at": now,
        })

    reg = registered if registered is not None else _registered_tools()
    for name, info in sorted(reg.items()):
        if name in tools or (_server_mode() and name in DESKTOP_ONLY_TOOLS):
            continue
        if info.get("loaded"):
            tools[name] = {"status": "HEALTHY", "provider": name, "label": name}
        else:
            tools[name] = {"status": "FAILED", "provider": None, "label": name}
            incidents.append({
                "tool": name, "label": name,
                "root_cause": "load_error: " + str(info.get("error") or "the tool did not load"),
                "fallback": None, "fix_command": None, "repairable": False, "at": now,
            })

    # web_search's own last result (rate limits, a refused key) — read, not probed
    try:
        from actions.web_search import provider_health
        ph = provider_health()
        if "web_search" in tools:
            tools["web_search"]["providers"] = ph
    except Exception:
        pass

    with _lock:
        _state.update({"checked_at": now, "tools": tools, "incidents": incidents})
        _state["checks"] = int(_state.get("checks") or 0) + 1
        snap = _snapshot_locked()
    for inc in incidents:
        print(f"[Guardian] INCIDENT tool={inc['tool']} cause={inc['root_cause']} "
              f"fallback={inc['fallback']} fix={inc['fix_command']}", flush=True)
    return snap


def _snapshot_locked() -> Dict[str, Any]:
    return {
        "checked_at": _state["checked_at"],
        "checks": _state["checks"],
        "tools": {k: dict(v) for k, v in _state["tools"].items()},
        "incidents": [dict(i) for i in _state["incidents"]],
    }


def status(is_admin: bool = False) -> Dict[str, Any]:
    """The current state. Root causes and fix commands are for an admin only."""
    with _lock:
        snap = _snapshot_locked() if _state["checked_at"] else None
    if snap is None:
        snap = check_tools()
    degraded = [t for t, v in snap["tools"].items() if v["status"] != "HEALTHY"]
    out: Dict[str, Any] = {
        "status": "DEGRADED" if degraded else "HEALTHY",
        "checked_at": snap["checked_at"],
        "tools_checked": len(snap["tools"]),
        "degraded": [{"tool": t, "label": snap["tools"][t]["label"], "status": snap["tools"][t]["status"],
                      "using": snap["tools"][t]["provider"]} for t in degraded],
    }
    if is_admin:
        out["incidents"] = snap["incidents"]
    return out


def status_reply(is_admin: bool = False) -> str:
    """Guardian's answer in chat: result first, short."""
    st = status(is_admin=is_admin)
    n = st["tools_checked"]
    if st["status"] == "HEALTHY":
        return f"🛡️ Guardian active hai — {n} tools check kiye, sab theek chal rahe hain. Last check: {st['checked_at']} (UTC)."
    lines = [f"🛡️ Guardian active hai — {n} tools check kiye, {len(st['degraded'])} mein dikkat hai; inka kaam fallback se chal raha hai:"]
    for d in st["degraded"]:
        using = f" → abhi {d['using']} se" if d.get("using") else ""
        lines.append(f"- {d['label']}: {d['status']}{using}")
    if is_admin:
        fixes = [i for i in st.get("incidents", []) if i.get("fix_command")]
        if fixes:
            lines.append("Fix (admin, server par RIYA ke venv mein):")
            for i in fixes:
                lines.append(f"- {i['fix_command']}")
            lines.append("Ya assistant panel mein Guardian ka **Repair** button dabaiye (sirf admin).")
    lines.append(f"Last check: {st['checked_at']} (UTC).")
    return "\n".join(lines)


def repair(tool: str, is_admin: bool) -> Dict[str, Any]:
    """Install the fixed package for one known tool, in RIYA's own venv. Admin only.

    Nothing from the request reaches the command but the choice of tool, which
    must be a key of REPAIRS. No shell. Off when RIYA_GUARDIAN_ALLOW_REPAIR=false.
    """
    if not is_admin:
        return {"ok": False, "status": 403, "error": "Only a BOSS admin can run a Guardian repair."}
    if os.environ.get("RIYA_GUARDIAN_ALLOW_REPAIR", "true").strip().lower() in ("0", "false", "no"):
        return {"ok": False, "status": 403, "error": "Guardian repair is switched off on this server."}
    spec = REPAIRS.get(str(tool or ""))
    if not spec:
        return {"ok": False, "status": 400, "error": "Guardian has no repair for that tool."}
    argv = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "-q", spec]
    print(f"[Guardian] REPAIR approved by an admin: tool={tool} package={spec}", flush=True)
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=300, shell=False)
    except Exception as exc:
        print(f"[Guardian] REPAIR failed to run: {type(exc).__name__}: {exc}", flush=True)
        return {"ok": False, "status": 500, "error": "The repair could not run. See RIYA's log."}
    importlib.invalidate_caches()
    if p.returncode != 0:
        print(f"[Guardian] REPAIR pip exit={p.returncode}: {(p.stderr or p.stdout)[-800:]}", flush=True)
        return {"ok": False, "status": 500, "error": "The install did not succeed. See RIYA's log.",
                "fix_command": venv_pip_command(spec)}
    snap = check_tools()
    healthy = (snap["tools"].get(tool) or {}).get("status") == "HEALTHY"
    return {"ok": healthy, "status": 200, "tool": tool, "now": (snap["tools"].get(tool) or {}).get("status")}


def start(interval_s: Optional[float] = None) -> None:
    """Check once now, then every interval, in a daemon thread. Called once at RIYA start."""
    global _thread
    if _thread is not None and _thread.is_alive():
        return
    every = float(interval_s or os.environ.get("RIYA_GUARDIAN_INTERVAL_S", "600") or 600)

    def _loop() -> None:
        while True:
            try:
                check_tools()
            except Exception as exc:
                print(f"[Guardian] health check failed: {type(exc).__name__}: {exc}", flush=True)
            time.sleep(max(60.0, every))

    _thread = threading.Thread(target=_loop, name="riya-guardian", daemon=True)
    _thread.start()
