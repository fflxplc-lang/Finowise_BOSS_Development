"""
security/gmail_monitor.py — Automated Gmail Inbox Monitoring & Threat Scanner for RIYA.
Scans incoming messages, coordinates threat evaluation, updates database records,
and calculates unified security posture statistics.
"""

import json
import secrets
from typing import Dict, Any, List, Optional
from datetime import datetime

from security.database import get_security_db
from security.gmail_client import get_gmail_client
from security.threat_engine import get_threat_engine, ThreatTier
from security.notifications import get_notification_service


class GmailMonitorService:
    """Orchestrates inbox scans across connected accounts and compiles security stats."""

    _instance: Optional["GmailMonitorService"] = None

    def __init__(self):
        self.db = get_security_db()
        self.gmail = get_gmail_client()
        self.engine = get_threat_engine()
        self.notifier = get_notification_service()

    @classmethod
    def get_instance(cls) -> "GmailMonitorService":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    def scan_account_inbox(
        self,
        account_id: str,
        scan_type: str = "manual",
        owner_user_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Scan messages for a specific connected account and log threat results."""
        scan_id = f"scan_{secrets.token_hex(6)}"
        now = datetime.utcnow().isoformat()

        messages = self.gmail.fetch_recent_messages(account_id)

        stats = {
            "total": len(messages),
            "threats": 0,
            "safe": 0,
            "low": 0,
            "medium": 0,
            "high": 0,
            "critical": 0
        }

        detections = []

        with self.db.get_connection() as conn:
            cur = conn.cursor()

            # Record initial scan entry
            cur.execute("""
                INSERT INTO email_scans (scan_id, owner_user_id, account_id, scan_type, status, emails_scanned, threats_found, started_at)
                VALUES (?, ?, ?, ?, 'running', ?, 0, ?)
            """, (scan_id, owner_user_id, account_id, scan_type, len(messages), now))
            conn.commit()

            # Analyze each email
            for msg in messages:
                threat = self.engine.analyze_email(msg)
                tier = threat["risk_tier"]

                if tier == ThreatTier.SAFE.value:
                    stats["safe"] += 1
                elif tier == ThreatTier.LOW_RISK.value:
                    stats["low"] += 1
                elif tier == ThreatTier.MEDIUM_RISK.value:
                    stats["medium"] += 1
                elif tier == ThreatTier.HIGH_RISK.value:
                    stats["high"] += 1
                    stats["threats"] += 1
                    self.notifier.notify_threat_detected(threat, owner_user_id=owner_user_id)
                elif tier == ThreatTier.CRITICAL.value:
                    stats["critical"] += 1
                    stats["threats"] += 1
                    self.notifier.notify_threat_detected(threat, owner_user_id=owner_user_id)

                detections.append(threat)

                cur.execute("""
                    INSERT INTO threat_detections (
                        scan_id, owner_user_id, account_id, message_id, subject, sender, recipient, snippet,
                        threat_category, risk_score, risk_tier, reasons_json, evidence_json,
                        recommended_action, headers_analysis_json, status, detected_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'detected', ?)
                """, (
                    scan_id,
                    owner_user_id,
                    account_id,
                    threat["message_id"],
                    threat["subject"],
                    threat["sender"],
                    threat["recipient"],
                    msg.get("snippet", ""),
                    threat["threat_category"],
                    threat["risk_score"],
                    threat["risk_tier"],
                    json.dumps(threat["reasons"]),
                    json.dumps(threat["evidence"]),
                    threat["recommended_action"],
                    json.dumps(threat["headers_analysis"]),
                    now
                ))

            # Finalize scan entry
            cur.execute("""
                UPDATE email_scans
                SET status = 'completed',
                    emails_scanned = ?,
                    threats_found = ?,
                    safe_count = ?,
                    low_count = ?,
                    medium_count = ?,
                    high_count = ?,
                    critical_count = ?,
                    completed_at = ?
                WHERE scan_id = ?
            """, (
                stats["total"],
                stats["threats"],
                stats["safe"],
                stats["low"],
                stats["medium"],
                stats["high"],
                stats["critical"],
                datetime.utcnow().isoformat(),
                scan_id
            ))
            conn.commit()

        return {
            "scan_id": scan_id,
            "account_id": account_id,
            "status": "completed",
            "stats": stats,
            "detections": detections
        }

    def scan_all_accounts(
        self,
        owner_user_id: Optional[int] = None,
        is_admin: bool = True,
    ) -> Dict[str, Any]:
        """Trigger scan across caller's authorized connected accounts."""
        accounts = self.gmail.list_connected_accounts(owner_user_id=owner_user_id, is_admin=is_admin)
        if not accounts:
            return self.scan_account_inbox("default_primary", scan_type="automated", owner_user_id=owner_user_id)

        results = []
        for acc in accounts:
            results.append(
                self.scan_account_inbox(
                    acc["id"],
                    scan_type="automated",
                    owner_user_id=acc.get("owner_user_id") if owner_user_id is None else owner_user_id,
                )
            )
        return {"scanned_accounts": len(results), "results": results}

    def get_security_posture_summary(self) -> Dict[str, Any]:
        """Aggregate security metrics across database for dashboard cards and voice reports."""
        with self.db.get_connection() as conn:
            cur = conn.cursor()

            cur.execute("SELECT COUNT(*) as total_accounts FROM connected_accounts WHERE status = 'active'")
            total_accounts = cur.fetchone()["total_accounts"]

            cur.execute("SELECT SUM(emails_scanned) as total_scanned, SUM(threats_found) as total_threats FROM email_scans")
            row = cur.fetchone()
            total_scanned = row["total_scanned"] or 0
            total_threats = row["total_threats"] or 0

            cur.execute("SELECT COUNT(*) as unread_alerts FROM security_alerts WHERE is_resolved = 0")
            unread_alerts = cur.fetchone()["unread_alerts"]

            cur.execute("SELECT COUNT(*) as pending_approvals FROM security_approvals WHERE status = 'pending'")
            pending_approvals = cur.fetchone()["pending_approvals"]

            cur.execute("""
                SELECT risk_tier, COUNT(*) as count
                FROM threat_detections
                GROUP BY risk_tier
            """)
            tier_counts = {r["risk_tier"]: r["count"] for r in cur.fetchall()}

            cur.execute("""
                SELECT threat_category, COUNT(*) as count
                FROM threat_detections
                WHERE risk_tier IN ('HIGH RISK', 'CRITICAL')
                GROUP BY threat_category
                ORDER BY count DESC
                LIMIT 5
            """)
            top_threats = [{"category": r["threat_category"], "count": r["count"]} for r in cur.fetchall()]

            # Determine overall security status
            status = "HEALTHY"
            if tier_counts.get("CRITICAL", 0) > 0 or unread_alerts > 5:
                status = "DANGER"
            elif tier_counts.get("HIGH RISK", 0) > 0 or unread_alerts > 0:
                status = "WARNING"

            return {
                "security_status": status,
                "total_accounts": total_accounts,
                "total_scanned": total_scanned,
                "total_threats": total_threats,
                "unread_alerts": unread_alerts,
                "pending_approvals": pending_approvals,
                "tier_counts": {
                    "safe": tier_counts.get(ThreatTier.SAFE.value, 0),
                    "low": tier_counts.get(ThreatTier.LOW_RISK.value, 0),
                    "medium": tier_counts.get(ThreatTier.MEDIUM_RISK.value, 0),
                    "high": tier_counts.get(ThreatTier.HIGH_RISK.value, 0),
                    "critical": tier_counts.get(ThreatTier.CRITICAL.value, 0)
                },
                "top_threats": top_threats
            }


get_gmail_monitor = GmailMonitorService.get_instance
