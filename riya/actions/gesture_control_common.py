"""Shared camera-audit plumbing for the gesture control actions.

Not an action itself: action_loader skips files with no module-level TOOL, so
this stays a plain helper that both gesture actions import.
"""
from __future__ import annotations


def audit_camera_event(event_type: str, decision: str, details: str,
                       plan_id: str = "", risk_tier: str = "MEDIUM_RISK") -> None:
    """Write one camera event to security.db via the PolicyGate audit trail.

    Never raises: being unable to write the audit must not prevent Boss from
    turning his own camera off.
    """
    try:
        from core.policy_gate import get_policy_gate
        get_policy_gate().log_audit(
            event_type=event_type,
            command="camera:gesture_control",
            risk_tier=risk_tier,
            plan_id=str(plan_id or ""),
            decision=decision,
            details=details,
        )
    except Exception:
        pass
