"""
security/notifications.py — Real-time Security Notification Service for RIYA.
Dispatches critical security alerts across SQLite, Dashboard WebSockets, and Voice/HUD events.
"""

import json
import threading
from typing import Dict, Any, List, Optional, Callable
from datetime import datetime

from security.database import get_security_db


class SecurityNotificationService:
    """Central notification dispatcher for email threats, unauthorized logins, and approvals."""

    _instance: Optional["SecurityNotificationService"] = None
    _init_lock = threading.Lock()

    def __init__(self):
        self.db = get_security_db()
        self._ws_broadcaster: Optional[Callable[[Dict[str, Any]], Any]] = None

    @classmethod
    def get_instance(cls) -> "SecurityNotificationService":
        if cls._instance is None:
            with cls._init_lock:
                if cls._instance is None:
                    cls._instance = cls()
        return cls._instance

    def set_broadcaster(self, broadcaster: Callable[[Dict[str, Any]], Any]):
        """Register WebSocket broadcaster callback from dashboard server."""
        self._ws_broadcaster = broadcaster

    def emit_alert(
        self,
        alert_type: str,
        severity: str,
        title: str,
        description: str,
        details: Dict[str, Any] = None,
        owner_user_id: Optional[int] = None,
    ) -> int:
        """Record alert to database and dispatch to authorized real-time subscribers."""
        details = details or {}
        alert_id = self.db.create_alert(
            alert_type, severity, title, description, details, owner_user_id=owner_user_id
        )

        payload = {
            "type": "security_alert",
            "alert_id": alert_id,
            "owner_user_id": owner_user_id,
            "alert_type": alert_type,
            "severity": severity,
            "title": title,
            "description": description,
            "details": details,
            "timestamp": datetime.utcnow().isoformat()
        }

        if self._ws_broadcaster:
            try:
                self._ws_broadcaster(payload)
            except Exception:
                pass

        print(f"[SECURITY ALERT] [{severity}] {title}")
        return alert_id

    def notify_threat_detected(self, threat: Dict[str, Any], owner_user_id: Optional[int] = None) -> int:
        severity = "CRITICAL" if threat.get("risk_tier") == "CRITICAL" else "HIGH"
        title = f"Email Threat: {threat.get('threat_category')}"
        desc = f"Score: {threat.get('risk_score')}/100"
        return self.emit_alert(
            alert_type="email_threat",
            severity=severity,
            title=title,
            description=desc,
            details=threat,
            owner_user_id=owner_user_id,
        )

    def notify_unauthorized_access(self, username: str, ip_address: str, reason: str) -> int:
        return self.emit_alert(
            alert_type="unauthorized_access",
            severity="HIGH",
            title=f"Unauthorized Admin Access Attempt ({username})",
            description=f"IP: {ip_address} — {reason}",
            details={"username": username, "ip_address": ip_address, "reason": reason},
            owner_user_id=None,
        )

    def notify_approval_requested(self, approval: Dict[str, Any]) -> int:
        return self.emit_alert(
            alert_type="approval_required",
            severity="MEDIUM",
            title=f"Action Approval Required: {approval.get('action_type')}",
            description=approval.get("description", ""),
            details=approval,
            owner_user_id=approval.get("owner_user_id"),
        )


get_notification_service = SecurityNotificationService.get_instance
