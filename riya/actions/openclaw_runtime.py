"""actions/openclaw_runtime.py — let Riya run OpenClaw (plugins/CLI) from vendor/openclaw-agents.

OpenClaw plugins are Node/TypeScript, so they run through the OpenClaw CLI, not Python.
Every run is subject to PolicyGate security verification, risk classification,
sensitive path filtering, and explicit user confirmation for mutating operations.
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
from pathlib import Path

from core import confirm

_LOCAL = Path(__file__).resolve().parents[1] / "vendor" / "openclaw-agents"


def _candidates() -> list[Path]:
    """Where a built OpenClaw runtime may live:
    1. OPENCLAW_HOME environment variable (highest priority override).
    2. RIYA Project local vendor installation (primary).
    3. Custom path defined in config/api_keys.json.
    4. Optional legacy host installation fallback (if present on the host).
    """
    found: list[Path] = []
    # 1. Environment variable override
    env = os.environ.get("OPENCLAW_HOME", "").strip()
    if env:
        found.append(Path(env))

    # 2. RIYA Project local installation (primary source)
    found.append(_LOCAL)

    # 3. Dynamic configuration from api_keys.json
    try:
        cfg_file = Path(__file__).resolve().parents[1] / "config" / "api_keys.json"
        if cfg_file.exists():
            with open(cfg_file, "r", encoding="utf-8") as f:
                data = json.load(f)
                custom_home = data.get("openclaw_home") or data.get("openclaw_path")
                if custom_home:
                    p = Path(custom_home)
                    if p.exists() and p not in found:
                        found.append(p)
    except Exception:
        pass

    # 4. Standard per-user SSD install fallback (faster than USB/network project drives)
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app:
        ssd_rt = Path(local_app) / "riya-openclaw-runtime" / "node_modules" / "openclaw"
        if ssd_rt.exists() and ssd_rt not in found:
            found.append(ssd_rt)

    # 5. Graceful host fallback if existing on disk
    legacy = Path("C:/Riya/vendor/openclaw-agents")
    if legacy.exists() and legacy != _LOCAL and legacy not in found:
        found.append(legacy)

    return found


def _has_deps(root: Path) -> bool:
    """True if OpenClaw runtime dependencies (verified via @openclaw/fs-safe) exist locally or hoisted."""
    candidates = [root / "node_modules"]
    if root.parent.name == "node_modules":
        candidates.append(root.parent)
    elif (root.parent / "node_modules").is_dir():
        candidates.append(root.parent / "node_modules")
    for nm in candidates:
        if nm.is_dir() and (nm / "@openclaw" / "fs-safe").is_dir():
            return True
    return False


def _root() -> Path:
    """First candidate that is fully built; otherwise this project's own folder (for error messages)."""
    for c in _candidates():
        try:
            if (c / "openclaw.mjs").is_file() and _has_deps(c) and (c / "dist").is_dir():
                return c
        except OSError:
            continue
    return _LOCAL
_TIMEOUT = 180
_MAX_OUT = 6000
# OpenClaw needs Node 24.16+ (<25) or 26.1+
_NODE_OK = re.compile(r"^v(24\.(1[6-9]|[2-9]\d)|26\.([1-9]|\d{2,})|2[7-9]\.|[3-9]\d\.)")


def _setup_problem() -> str:
    root = _root()
    if not (root / "openclaw.mjs").is_file():
        return "OpenClaw is not present in vendor/openclaw-agents."
    node = shutil.which("node")
    if not node:
        return "Node.js is not installed. Install Node 24.16+ (or 26.1+), then run 'pnpm install' and 'pnpm build' in vendor/openclaw-agents."
    try:
        ver = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=15).stdout.strip()
    except Exception as exc:
        return f"Could not check the Node.js version: {exc}"
    if not _NODE_OK.match(ver):
        return f"Node {ver} is too old for OpenClaw (needs 24.16+ below 25, or 26.1+)."
    if not _has_deps(root):
        return "OpenClaw dependencies are missing. Run 'pnpm install' and 'pnpm build' once inside vendor/openclaw-agents."
    if not (root / "dist").is_dir():
        return (
            "OpenClaw is not built yet. Run 'pnpm install' and 'pnpm build' inside vendor/openclaw-agents, "
            "or set OPENCLAW_HOME to the path of your built OpenClaw directory."
        )
    return ""


def _is_read_only(args: list[str]) -> bool:
    """Harmless commands that only print information run without a confirm banner."""
    if not args:
        return False
    if args[-1] in ("--help", "-h"):
        return True
    return args in (["--version"], ["-v"], ["plugins", "list"])


def _execute(args: list[str]) -> str:
    try:
        proc = subprocess.run(
            [shutil.which("node") or "node", "openclaw.mjs", *args],
            cwd=str(_root()), capture_output=True, text=True,
            timeout=_TIMEOUT, encoding="utf-8", errors="replace",
        )
    except subprocess.TimeoutExpired:
        return f"OpenClaw command timed out after {_TIMEOUT}s."
    except Exception as exc:
        return f"OpenClaw command failed to start: {exc}"
    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    text = out if out else err
    if proc.returncode != 0:
        text = f"(exit code {proc.returncode})\n{err or out}"
    return text[:_MAX_OUT] or "OpenClaw finished with no output."


def openclaw_run(parameters: dict) -> str:
    # ── Phase 2A: Mandatory Security PolicyGate (Fail-Closed) ─────────────────
    try:
        from core.policy_gate import get_policy_gate, PolicyViolationError, RiskTier
        gate = get_policy_gate()
        if gate is None:
            raise RuntimeError("PolicyGate instance unavailable.")
    except Exception as exc:
        return f"Security Policy Violation: Security PolicyGate unavailable ({exc}). Operation failed closed."

    command = str(parameters.get("command", "")).strip()[:500]
    if not command:
        return "Please give the OpenClaw command to run, for example 'plugins list'."
    try:
        args = shlex.split(command)
    except ValueError as exc:
        return f"Could not parse that command: {exc}"
    if args and args[0] in ("openclaw", "openclaw.mjs"):
        args = args[1:]
    if not args:
        return "Please give the OpenClaw command to run, for example 'plugins list'."

    # Validate against PolicyGate security boundaries
    try:
        decision = gate.validate_openclaw_command(command=command, args=args, parameters=parameters)
    except PolicyViolationError as pve:
        last_logs = gate.get_audit_log(1)
        if not (last_logs and last_logs[-1].get("decision") == "BLOCKED" and last_logs[-1].get("command") == command):
            gate.log_audit(
                event_type="openclaw_blocked",
                command=command,
                risk_tier="BLOCKED",
                plan_id=str(parameters.get("plan_id", "")),
                decision="BLOCKED",
                details=str(pve)
            )
        return f"Security Policy Violation: {pve}"
    except Exception as exc:
        return f"Security Policy Error: Validation failed closed ({exc})."

    problem = _setup_problem()
    if problem:
        return problem

    risk_tier = decision.get("risk_tier", RiskTier.HIGH_RISK)
    plan_id = decision.get("plan_id") or "N/A"

    # Read-only path: executed immediately and audit-logged
    if risk_tier == RiskTier.READ_ONLY and _is_read_only(args):
        gate.log_audit(
            event_type="openclaw_execution",
            command=command,
            risk_tier=risk_tier,
            plan_id=plan_id,
            decision="EXECUTED_READ_ONLY"
        )
        return _execute(args)

    # Mutating / High-risk path: parked behind HUD confirmation with audit trail
    pretty = "openclaw " + " ".join(shlex.quote(a) for a in args)
    root_folder = _root()

    def _execute_confirmed() -> str:
        gate.log_audit(
            event_type="openclaw_execution",
            command=command,
            risk_tier=risk_tier,
            plan_id=plan_id,
            decision="EXECUTED_CONFIRMED"
        )
        return _execute(args)

    return confirm.request(
        key=f"openclaw_{args[0]}",
        title=f"Run OpenClaw [{risk_tier}]: {pretty[:60]}",
        detail=f"Command: {pretty}\nFolder: {root_folder}\nRisk: {risk_tier}\nPlan ID: {plan_id}",
        run=_execute_confirmed,
    )


TOOL = {
    "name": "openclaw_run",
    "description": (
        "Run an OpenClaw CLI command so Riya can use OpenClaw plugins and features as her own "
        "(messaging channels, memory, browser tools, plugins list/enable, agents). Use after "
        "openclaw_skills shows which skill or plugin fits the task. Read-only commands ('plugins list', "
        "'--help', '--version') run immediately; anything else needs the user to press CONFIRM on screen. "
        "If unsure of the syntax, first run the same command with '--help' (for example 'plugins --help') "
        "and read the result back to the user."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "command": {
                "type": "STRING",
                "description": "OpenClaw CLI arguments only, e.g. 'plugins list' or 'message send --help'."
            },
            "plan_id": {
                "type": "STRING",
                "description": "Approved Plan ID tracking the task, e.g. 'PLAN-2026-001'. Required for high-risk operations."
            }
        },
        "required": ["command"],
    },
    "handler": openclaw_run,
}
