"""
core/intelligence/safety_guard.py — Autonomy & Consequential Action Safety Guard.
"""
from __future__ import annotations
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional
from core.task_progress import emit_progress

@dataclass
class AuditRecord:
    action_name: str
    target: str
    risk_level: str
    approved: bool
    approver: str
    timestamp: float = field(default_factory=time.time)
    details: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "action_name": self.action_name,
            "target": self.target,
            "risk_level": self.risk_level,
            "approved": self.approved,
            "approver": self.approver,
            "timestamp": self.timestamp,
        }

class SafetyGuard:
    def __init__(self, ask_approval_fn: Optional[Callable[[str, Dict[str, Any]], bool]] = None):
        self.ask_approval_fn = ask_approval_fn
        self.audit_log: List[AuditRecord] = []

    def evaluate_and_approve(self, task_id: str, action_name: str, target: str, risk_level: str, params: Optional[Dict[str, Any]] = None) -> bool:
        params = params or {}
        if risk_level != "consequential":
            self.audit_log.append(AuditRecord(action_name=action_name, target=target, risk_level=risk_level, approved=True, approver="policy_auto", details=params))
            return True

        emit_progress(
            task_id=task_id,
            event_type="waiting_for_approval",
            description=f"Action '{action_name}' requires approval: {target}",
            status="waiting_for_approval",
            metadata={"action": action_name, "target": target, "params": params},
        )

        approved = False
        if self.ask_approval_fn:
            try:
                approved = self.ask_approval_fn(f"Permit {action_name} on {target}?", params)
            except Exception:
                approved = False
        else:
            # There is no synchronous approval bridge: core.confirm parks the
            # action and returns immediately by design, and blocking an executor
            # thread here would stall the voice loop. Fail closed and record it.
            try:
                from core import audit_logger
                audit_logger.log_event(
                    "approval_unavailable", action=action_name, target=target,
                    risk_level=risk_level, decision="DENIED",
                    details="SafetyGuard has no approval callback; fail-closed.",
                )
            except Exception:
                pass
            approved = False

        self.audit_log.append(AuditRecord(action_name=action_name, target=target, risk_level=risk_level, approved=approved, approver="user" if approved else "user_denied", details=params))
        return approved

    def get_audit_trail(self) -> List[Dict[str, Any]]:
        return [r.to_dict() for r in self.audit_log]
