"""core/permission_manager.py — central permission brain for RIYA.

Every model-invoked tool call passes through :meth:`PermissionManager.gate`
before its handler runs. The manager answers three questions in one place:

* **What risk is this?** Four levels, as the Boss specified:
  READ_ONLY (0), LOW (1), MEDIUM (2), HIGH (3). Anything unclassified is HIGH,
  so a new tool fails safe instead of running unreviewed.
* **Is it authorised?** Credential paths, credential-printing commands and
  paths outside the user's home are refused outright (DENY). Temporary task
  scope can auto-approve MEDIUM work, expires, and never persists — approval is
  never upgraded into permanent authority.
* **Auto or ask?** LOW/READ_ONLY run, MEDIUM runs inside authorised scope and
  asks otherwise, HIGH always asks on the HUD via ``core.confirm``.

Tools that already own a confirmation flow (``_SELF_GATED``) are audited and
delegated, never enabled to skip their internal check. Individual actions can
no longer bypass the manager: both ActionRegistry and PluginRegistry route
through :meth:`gate`.
"""
from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass, field
from enum import IntEnum
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional

from core import audit_logger, confirm
from core.policy_gate import (
    is_blocked_command,
    is_credential_disclosure_text,
    is_high_risk_command,
    is_sensitive_path,
    mentions_credential_path,
)

BASE_DIR = Path(__file__).resolve().parent.parent
HOME_DIR = Path.home()


class RiskLevel(IntEnum):
    READ_ONLY = 0
    LOW = 1
    MEDIUM = 2
    HIGH = 3
    DENY = 4


LEVEL_LABELS = {
    RiskLevel.READ_ONLY: "LEVEL 0 — READ ONLY",
    RiskLevel.LOW: "LEVEL 1 — LOW RISK",
    RiskLevel.MEDIUM: "LEVEL 2 — MEDIUM RISK",
    RiskLevel.HIGH: "LEVEL 3 — HIGH RISK",
    RiskLevel.DENY: "DENIED BY POLICY",
}


class Decision:
    AUTO = "AUTO"        # execute now
    APPROVE = "APPROVE"  # park behind the HUD confirm gate
    DENY = "DENY"        # refuse, no execution path


# Actions that own their approval flow today. The manager audits them and
# verifies nothing sensitive slipped through, but does not double-prompt.
_SELF_GATED = frozenset({
    "computer_settings", "computer_control", "browser_control",
    "crm_browser_agent", "openclaw_run", "self_modify",
})

_READ_ONLY = frozenset({
    "web_search", "weather_report", "flight_finder", "get_exact_location",
    "openclaw_skills", "mutual_fund_market", "portfolio_check", "email_security",
    "system_status", "recall_memory", "consult_agency_specialist",
    "native_knowledge", "system_inventory",
    "boss_crm_search", "boss_portfolio", "boss_followups",
    "boss_financial_plan", "boss_sop_search", "boss_reports", "boss_sdc_lookup",
    "boss_preview_family_mapping",
    "boss_attendance_status",
    "boss_meeting_prep",
    "boss_morning_digest",
    "boss_book_summary",
})

_LOW = frozenset({
    "youtube_video", "play_background_music", "media_generate",
    "analyze_youtube_video", "screen_process", "close_camera", "manage_monitor",
    "save_memory", "save_boss_details", "self_learn", "undo",
    "stop_gesture_control", "shutdown_jarvis", "sleep_jarvis",
    "smart_notifications",
})

_MEDIUM = frozenset({
    "code_helper", "dev_agent", "auto_install_tool", "game_updater", "manage_plugins",
    "native_skill_creator", "file_processor", "work_controller",
    "start_gesture_control", "external_control", "reminder",
})

_HIGH = frozenset({
    "send_message",    # WhatsApp / Telegram / external messaging
    "boss_create_task",  # Consequential CRM task creation (requires explicit user approval)
    "boss_update_family_mapping",  # Consequential CRM client family mapping write (requires explicit user approval)
    "boss_attendance_punch",  # Consequential HR attendance punch write (requires explicit user approval)
    "desktop_control", # LLM-generated Python OS control
    "open_app",        # Local OS app launch
})

_PATH_KEYS = ("path", "destination", "file_path", "output_path", "output_dir", "target", "skill_path", "project_dir")
_FILE_MEDIUM_OPS = frozenset({"write", "move", "copy", "rename", "organize_desktop", "delete"})
_FILE_LOW_OPS = frozenset({"create_file", "create_folder", "open", "open_folder", "open_file"})
_FILE_READ_OPS = frozenset({"read", "list", "find", "largest", "disk_usage", "info"})


@dataclass
class Assessment:
    action: str
    level: RiskLevel
    decision: str
    reason: str
    resources: List[str] = field(default_factory=list)
    consequences: str = ""
    delegated: bool = False
    scope_id: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "action": self.action,
            "level": LEVEL_LABELS[self.level],
            "decision": self.decision,
            "reason": self.reason,
            "resources": self.resources,
            "delegated": self.delegated,
        }


@dataclass
class _ScopeGrant:
    actions: set
    paths: List[Path]
    expires_at: float


def _resolve(raw: Any) -> Optional[Path]:
    text = str(raw or "").strip().strip('"').strip("'")
    if not text:
        return None
    try:
        return Path(os.path.expandvars(text)).expanduser().resolve()
    except (OSError, RuntimeError, TypeError, ValueError):
        return None


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (OSError, RuntimeError, ValueError):
        return False


def _collect_resources(params: Dict[str, Any]) -> List[Path]:
    found: List[Path] = []
    base_raw = params.get("path")
    name_raw = params.get("name")
    if base_raw or name_raw:
        base = _resolve(base_raw) if base_raw else None
        if base is not None and name_raw:
            found.append(_resolve(base / str(name_raw)) or base)
        elif base is not None:
            found.append(base)
    for key in _PATH_KEYS:
        if key == "path":
            continue
        val = params.get(key)
        if val:
            resolved = _resolve(val)
            if resolved is not None:
                found.append(resolved)
    out: List[Path] = []
    seen = set()
    for p in found:
        s = str(p)
        if s not in seen:
            seen.add(s)
            out.append(p)
    return out


def _scan_text(params: Dict[str, Any]) -> str:
    parts: List[str] = []
    for key in ("action", "command", "description", "query", "value", "code",
                "app_name", "name"):
        val = params.get(key)
        if isinstance(val, str) and val.strip():
            parts.append(val[:2000])
    return "\n".join(parts)


class PermissionManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._grants: Dict[str, _ScopeGrant] = {}

    # ── scope: temporary, in-memory, expiring ─────────────────────────────
    def grant_scope(self, task_id: str, actions: Iterable[str] = (),
                    paths: Iterable[Any] = (), ttl_seconds: float = 600.0) -> None:
        tid = str(task_id or "").strip()
        if not tid:
            return
        resolved = [p for p in (_resolve(x) for x in paths) if p is not None]
        with self._lock:
            self._grants[tid] = _ScopeGrant(
                actions={str(a) for a in actions} or {"*"},
                paths=resolved,
                expires_at=time.monotonic() + max(30.0, float(ttl_seconds)),
            )

    def revoke_scope(self, task_id: str) -> None:
        with self._lock:
            self._grants.pop(str(task_id or "").strip(), None)

    def _active_grant(self, scope_id: str) -> Optional[_ScopeGrant]:
        if not scope_id:
            return None
        with self._lock:
            grant = self._grants.get(scope_id)
            if grant is None:
                return None
            if time.monotonic() > grant.expires_at:
                self._grants.pop(scope_id, None)
                return None
            return grant

    @staticmethod
    def _grant_covers(grant: _ScopeGrant, action: str, resources: List[Path]) -> bool:
        if "*" not in grant.actions and action not in grant.actions:
            return False
        if not grant.paths:
            return True
        if not resources:
            return False
        return all(any(_inside(p, root) for root in grant.paths) for p in resources)

    # ── classification ─────────────────────────────────────────────────────
    def assess(self, action: str, params: Optional[Dict[str, Any]] = None,
               ctx: Optional[Dict[str, Any]] = None) -> Assessment:
        action = str(action or "").strip()
        params = dict(params or {})
        ctx = ctx or {}
        scope_id = str(params.get("plan_id") or params.get("task_id")
                       or ctx.get("task_id") or "").strip()

        resources = _collect_resources(params)
        resource_text = " ".join(str(p) for p in resources)
        scan = _scan_text(params)

        # 1. Credential exposure — never approvable.
        if mentions_credential_path(resource_text) or any(is_sensitive_path(p) for p in resources):
            return Assessment(
                action, RiskLevel.DENY, Decision.DENY,
                "The request touches a credential or prohibited security file.",
                [str(p) for p in resources], "", False, scope_id,
            )
        if is_credential_disclosure_text(scan) or is_blocked_command(scan):
            return Assessment(
                action, RiskLevel.DENY, Decision.DENY,
                "The request would read a stored secret (credential disclosure is never approved).",
                [str(p) for p in resources], "", False, scope_id,
            )

        # 2. File operations must stay inside the user's home sandbox or project workspace.
        for p in resources:
            if not (_inside(p, HOME_DIR) or _inside(p, BASE_DIR)):
                return Assessment(
                    action, RiskLevel.DENY, Decision.DENY,
                    f"Path '{p}' is outside the user home folder and project workspace (path traversal blocked).",
                    [str(x) for x in resources], "", False, scope_id,
                )

        level, reason = self._classify(action, params)
        consequences = self._consequences(level)

        # 3. A dangerous command raises any action to HIGH.
        if level < RiskLevel.HIGH and is_high_risk_command(scan):
            level = RiskLevel.HIGH
            reason = "Command is administrative, security-related, or destructive; Boss approval required."

        delegated = action in _SELF_GATED and level < RiskLevel.DENY

        if level >= RiskLevel.HIGH:
            decision = Decision.AUTO if delegated else Decision.APPROVE
        elif level == RiskLevel.MEDIUM:
            grant = self._active_grant(scope_id)
            if delegated or (grant is not None and self._grant_covers(grant, action, resources)):
                decision = Decision.AUTO
                if grant is not None and not delegated:
                    reason += " (within the currently authorised task scope)"
            elif all(_inside(p, BASE_DIR) for p in resources) and resources:
                decision = Decision.AUTO
                reason += " (inside the RIYA project workspace)"
            else:
                decision = Decision.APPROVE
        else:
            decision = Decision.AUTO

        return Assessment(action, level, decision, reason,
                          [str(p) for p in resources], consequences, delegated, scope_id)

    def _classify(self, action: str, params: Dict[str, Any]) -> tuple[RiskLevel, str]:
        if action == "playwright_mcp":
            op = str(params.get("action", "")).strip().lower()
            tname = str(params.get("tool_name", "") or (op if op.startswith("browser_") else "")).strip().lower()
            args_str = str(params.get("arguments", "")).lower()
            if op in ("disconnect", "close", "stop") or tname in (
                "browser_evaluate", "browser_file_upload", "browser_handle_dialog",
                "browser_install", "browser_run_code", "browser_run_code_unsafe",
            ):
                return RiskLevel.HIGH, f"Playwright MCP action '{tname or op}' requires explicit user approval."
            if any(w in args_str for w in ("purchase", "payment", "checkout", "place order", "delete account", "send money", "change password")):
                return RiskLevel.HIGH, "Consequential browser action detected (payment/account change); explicit user approval required."
            if op in (
                "status", "health", "ping", "list", "list_tools", "tools",
                "open_screenshot", "open_last_screenshot", "open_screenshot_folder",
            ) or tname in (
                "browser_snapshot", "browser_console_messages", "browser_network_requests",
                "browser_take_screenshot", "browser_tabs",
            ):
                return RiskLevel.READ_ONLY, "Inspecting Playwright MCP browser status, snapshot, or user screenshot artifact is read-only."
            if op in ("capture_screenshot", "open_browser_visible"):
                return RiskLevel.LOW, f"Local Playwright MCP browser operation '{op}'."
            if tname in ("browser_click", "browser_type", "browser_fill_form", "browser_drag"):
                return RiskLevel.MEDIUM, f"Interacting with webpage via '{tname}'."
            return RiskLevel.LOW, f"Browser MCP action '{tname or op}'."

        if action == "indian_market_mcp":
            op = str(params.get("action", "")).strip().lower()
            tname = str(params.get("tool_name", "")).strip().lower()
            if op in ("disconnect", "close", "stop") or tname == "clear_cache":
                return RiskLevel.HIGH, "Disconnecting the shared MCP server or clearing its cache affects all users."
            return RiskLevel.READ_ONLY, "Querying public market data via indian_market_mcp is read-only."

        if action == "file_processor":
            op = str(params.get("action", "")).strip().lower()
            if op == "run":
                return RiskLevel.HIGH, "Executing a Python script directly is high risk and requires Admin approval."
            if op == "extract":
                return RiskLevel.MEDIUM, "Extracting an archive writes files to disk."
            return RiskLevel.LOW, "Processing a file is low risk."

        if action == "file_controller":
            op = str(params.get("action", "")).strip().lower()
            if op in _FILE_READ_OPS:
                return RiskLevel.READ_ONLY, "Reading or listing files is read-only."
            if op in _FILE_LOW_OPS:
                return RiskLevel.LOW, "Creating a new file or folder, or opening one, is low risk."
            if op == "delete":
                return RiskLevel.MEDIUM, ("Delete moves the target to the Recycle Bin (recoverable) "
                                          "inside the user folder.")
            if op in _FILE_MEDIUM_OPS:
                return RiskLevel.MEDIUM, "Modifying or moving existing files is medium risk."
            return RiskLevel.MEDIUM, "Unrecognised file operation; treated as a file modification."

        if action == "code_helper":
            op = str(params.get("action", "")).strip().lower()
            if op in ("run", "build", "auto"):
                return RiskLevel.MEDIUM, "Running or building code executes a program."
            return RiskLevel.LOW, "Writing, editing, or explaining code creates files only."

        if action == "phone_control":
            op = str(params.get("action", "")).strip().lower()
            if op in ("call", "dial", "send_sms", "sms"):
                return RiskLevel.HIGH, "Placing a call or sending an SMS reaches outside the machine."
            return RiskLevel.LOW, "Phone inspection and screenshots are low risk."

        if action in _READ_ONLY:
            return RiskLevel.READ_ONLY, "Read-only information gathering."
        if action in _LOW:
            return RiskLevel.LOW, "Routine, reversible, local action."
        if action in _MEDIUM:
            return RiskLevel.MEDIUM, "Changes state or executes controlled code."
        if action in _HIGH:
            return RiskLevel.HIGH, "Reaches outside the machine or changes account/security state."
        if action in _SELF_GATED:
            return RiskLevel.LOW, "Tool owns its own confirmation flow."
        return RiskLevel.HIGH, "Unclassified action; Boss review is required before it can run."

    @staticmethod
    def _consequences(level: RiskLevel) -> str:
        if level == RiskLevel.MEDIUM:
            return "Files or settings listed above will change. Undo is offered where available."
        if level == RiskLevel.HIGH:
            return ("This has effects RIYA cannot take back, and may be visible outside this computer."
                    " Nothing runs unless you press CONFIRM.")
        return "No lasting effect outside the requested action."

    # ── execution gate ─────────────────────────────────────────────────────
    def gate(self, action: str, params: Optional[Dict[str, Any]],
             execute: Callable[[], Any], ctx: Optional[Dict[str, Any]] = None) -> Any:
        assessment = self.assess(action, params, ctx)
        audit_logger.log_event(
            "permission_decision",
            action=action,
            parameters=params or {},
            risk=LEVEL_LABELS[assessment.level],
            decision=assessment.decision,
            reason=assessment.reason,
            resources=assessment.resources,
            delegated=assessment.delegated,
            task_scope=assessment.scope_id,
        )

        if assessment.decision == Decision.DENY:
            detail = assessment.reason
            if assessment.resources:
                detail += " Affected: " + ", ".join(assessment.resources[:4])
            return f"Blocked by RIYA permission policy: {detail} No action was taken."

        if assessment.delegated:
            return execute()

        if assessment.decision == Decision.AUTO:
            result = execute()
            audit_logger.log_event(
                "permission_executed", action=action, risk=LEVEL_LABELS[assessment.level],
                result=result, task_scope=assessment.scope_id,
            )
            return result

        meta = {
            "action": action,
            "risk": LEVEL_LABELS[assessment.level],
            "reason": assessment.reason,
            "resources": assessment.resources,
            "consequences": assessment.consequences,
            "task_scope": assessment.scope_id,
        }
        detail = assessment.reason
        if assessment.resources:
            detail += "\nAffected: " + ", ".join(assessment.resources[:4])
        detail += "\n" + assessment.consequences

        def _run_approved() -> Any:
            try:
                result = execute()
            except Exception as exc:
                audit_logger.log_event(
                    "permission_execution_failed", action=action,
                    risk=LEVEL_LABELS[assessment.level], error=str(exc),
                )
                raise
            audit_logger.log_event(
                "permission_executed", action=action, risk=LEVEL_LABELS[assessment.level],
                approved=True, result=result, task_scope=assessment.scope_id,
            )
            return result

        message = confirm.request(
            key=f"perm_{action}",
            title=f"{action} — {LEVEL_LABELS[assessment.level]}",
            detail=detail,
            run=_run_approved,
            meta=meta,
        )
        audit_logger.log_event(
            "approval_requested", action=action, risk=LEVEL_LABELS[assessment.level],
            detail=message, task_scope=assessment.scope_id,
        )
        return message

    # ── helpers used by the UI/reporting ──────────────────────────────────
    def describe(self, action: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return self.assess(action, params).to_dict()


_MANAGER = PermissionManager()


def get_permission_manager() -> PermissionManager:
    return _MANAGER
