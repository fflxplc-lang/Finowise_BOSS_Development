"""
security/approval_center.py — Approval Workflow Manager for RIYA Security.
Coordinates explicit Boss approval for sensitive operations like modifying emails,
disconnecting accounts, changing security thresholds, and executing remediation actions.
"""

import secrets
from typing import Dict, Any, List, Optional
from datetime import datetime

from security.database import get_security_db
from security.notifications import get_notification_service


class ApprovalCenter:
    """Manages pending security requests, verification, and audit history."""

    _instance: Optional["ApprovalCenter"] = None

    def __init__(self):
        self.db = get_security_db()
        self.notifier = get_notification_service()

    @classmethod
    def get_instance(cls) -> "ApprovalCenter":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    def request_approval(
        self,
        action_type: str,
        description: str,
        target_entity: str,
        requested_by: str = "RIYA Agent",
        owner_user_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Submit a new critical action for explicit human review."""
        request_id = f"appr_{secrets.token_hex(6)}"
        now = datetime.utcnow().isoformat()

        with self.db.get_connection() as conn:
            conn.execute("""
                INSERT INTO security_approvals
                    (request_id, owner_user_id, action_type, description, target_entity, requested_by, requested_at, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending');
            """, (request_id, owner_user_id, action_type, description, target_entity, requested_by, now))
            conn.commit()

        approval_record = {
            "request_id": request_id,
            "owner_user_id": owner_user_id,
            "action_type": action_type,
            "description": description,
            "target_entity": target_entity,
            "requested_by": requested_by,
            "requested_at": now,
            "status": "pending"
        }

        self.notifier.notify_approval_requested(approval_record)
        return approval_record

    def list_approvals(
        self,
        status: Optional[str] = None,
        limit: int = 50,
        owner_user_id: Optional[int] = None,
        is_admin: bool = True,
    ) -> List[Dict[str, Any]]:
        """List approval requests scoped by caller (Admins see all; others see own only)."""
        with self.db.get_connection() as conn:
            clauses = []
            params: List[Any] = []
            if status:
                clauses.append("status = ?")
                params.append(status)
            if not is_admin and owner_user_id is not None:
                clauses.append("owner_user_id = ?")
                params.append(owner_user_id)
            where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
            params.append(limit)
            cur = conn.cursor()
            cur.execute(f"SELECT * FROM security_approvals{where} ORDER BY id DESC LIMIT ?", params)
            return [dict(r) for r in cur.fetchall()]

    def review_approval(
        self,
        request_id: str,
        reviewed_by: str,
        decision: str,
        reason: str = ""
    ) -> Dict[str, Any]:
        """Approve or reject a pending approval request."""
        decision = decision.lower()
        if decision not in ("approved", "rejected"):
            return {"success": False, "error": "Decision must be 'approved' or 'rejected'"}

        now = datetime.utcnow().isoformat()
        with self.db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT * FROM security_approvals WHERE request_id = ?", (request_id,))
            row = cur.fetchone()
            if not row:
                return {"success": False, "error": f"Approval request '{request_id}' not found"}

            rec = dict(row)
            if rec["status"] != "pending":
                return {"success": False, "error": f"Request '{request_id}' already {rec['status']}"}

            cur.execute("""
                UPDATE security_approvals
                SET status = ?, reviewed_by = ?, reviewed_at = ?, reason = ?
                WHERE request_id = ? AND status = 'pending'
            """, (decision, reviewed_by, now, reason, request_id))
            if cur.rowcount == 0:
                return {"success": False, "error": f"Request '{request_id}' was already reviewed concurrently."}
            conn.commit()

        self.db.log_admin_activity(
            username=reviewed_by,
            action=f"approval_{decision}",
            target=request_id,
            details={"action_type": rec["action_type"], "reason": reason},
            user_id=rec.get("owner_user_id"),
        )

        return {
            "success": True,
            "request_id": request_id,
            "status": decision,
            "reviewed_by": reviewed_by,
            "reviewed_at": now
        }


get_approval_center = ApprovalCenter.get_instance
