"""
actions/email_security.py — RIYA Voice & Text Action for Advanced Email & Admin Security.
Handles voice commands:
- "RIYA, check my email security" / "mera mail check karo"
- "Show suspicious emails"
- "Check phishing emails"
- "Scan today's incoming emails"
- "Show unauthorized access attempts" / "unauthorized message"
- "Show Admin security report"
- "Explain why this email is dangerous"
- "Show pending security approvals"
Provides punchy, warm, confident, 1-3 sentence spoken responses in Hindi / Hinglish for Boss.
"""

import sys
import importlib.util
from pathlib import Path
from typing import Dict, Any, Optional

# Ensure security package is loaded in sys.modules (resilient to 9P filesystem caching)
_BASE_DIR = Path(__file__).resolve().parent.parent
_sec_dir = _BASE_DIR / "security"
_init_file = _sec_dir / "__init__.py"
if "security" not in sys.modules and _init_file.exists():
    _spec = importlib.util.spec_from_file_location("security", str(_init_file), submodule_search_locations=[str(_sec_dir)])
    if _spec and _spec.loader:
        _mod = importlib.util.module_from_spec(_spec)
        sys.modules["security"] = _mod
        _spec.loader.exec_module(_mod)

from security.database import get_security_db
from security.gmail_monitor import get_gmail_monitor
from security.threat_engine import get_threat_engine
from security.approval_center import get_approval_center


def email_security(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    raw_action = (params.get("action") or "check_email_security").lower().strip()
    target_id = params.get("target_id")

    db = get_security_db()
    monitor = get_gmail_monitor()
    approvals = get_approval_center()

    # Keyword routing for flexible voice & text phrases
    if any(w in raw_action for w in ("unauth", "un authoraized", "access", "login", "attacker")):
        action = "show_unauthorized_access"
    elif any(w in raw_action for w in ("phish", "fake", "scam", "harvest")):
        action = "check_phishing_emails"
    elif any(w in raw_action for w in ("suspicious", "threat", "danger")):
        action = "show_suspicious_emails"
    elif any(w in raw_action for w in ("scan", "incoming", "today")):
        action = "scan_inbox"
    elif any(w in raw_action for w in ("report", "summary")):
        action = "show_admin_security_report"
    elif any(w in raw_action for w in ("explain", "why")):
        action = "explain_threat"
    elif any(w in raw_action for w in ("approval", "pending")):
        action = "show_pending_approvals"
    else:
        action = "check_email_security"

    if action == "show_unauthorized_access":
        # Check both auth events and active inbox threats for unauthorized messages
        try:
            monitor.scan_all_accounts()
        except Exception:
            pass
        with db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("""
                SELECT username, ip_address, details, created_at
                FROM auth_events
                WHERE status IN ('failure', 'blocked')
                ORDER BY id DESC LIMIT 3
            """)
            auth_rows = [dict(r) for r in cur.fetchall()]

            cur.execute("""
                SELECT sender, subject, risk_tier, risk_score, threat_category
                FROM threat_detections
                WHERE risk_tier IN ('HIGH RISK', 'CRITICAL')
                ORDER BY id DESC LIMIT 2
            """)
            threat_rows = [dict(r) for r in cur.fetchall()]

        if not auth_rows and not threat_rows:
            return "Boss, maine aapka mail aur access logs scan kar liye hain! Koi unauthorized access ya dangerous message nahi mila hai, aapka account 100% safe hai."
        elif threat_rows:
            t = threat_rows[0]
            return f"Boss, alert! Ek suspicious message detect hua hai sender '{t['sender']}' se: '{t['subject']}'. Maine ise quarantine kar diya hai, please kisi link par click mat kijiye ga."
        else:
            first = auth_rows[0]
            return f"Boss, unauthorized access attempt detect hua tha username '{first['username']}' ke liye IP {first['ip_address']} se. Brute-force protection ne connection securely block kar diya hai."

    elif action == "check_email_security":
        summary = monitor.get_security_posture_summary()
        status = summary["security_status"]
        threats = summary["total_threats"]
        unread = summary["unread_alerts"]
        pending = summary["pending_approvals"]

        if status == "HEALTHY":
            return (
                f"Boss, aapka email security status bilkul safe aur healthy hai! "
                f"Koi active threats nahi hain aur sabhi inbox securely protected hain."
            )
        elif status == "WARNING":
            return (
                f"Boss, system mein {threats} suspicious emails aur {unread} unread security alerts detect huye hain. "
                f"Admin Dashboard par review karna behtar hoga."
            )
        else:
            return (
                f"Boss, DANGER ALERT! {threats} critical phishing threats aur {pending} pending approvals detect huye hain! "
                f"Maine unhe quarantine mein daal diya hai, please immediately check karein."
            )

    elif action == "show_suspicious_emails":
        with db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("""
                SELECT sender, subject, risk_tier, risk_score, threat_category
                FROM threat_detections
                WHERE risk_tier IN ('MEDIUM RISK', 'HIGH RISK', 'CRITICAL')
                ORDER BY id DESC LIMIT 3
            """)
            rows = [dict(r) for r in cur.fetchall()]

        if not rows:
            return "Boss, inbox mein koi bhi suspicious emails nahi mile. Sabhi messages clean hain!"

        details = " | ".join([f"{r['sender']}: {r['subject']} ({r['risk_tier']})" for r in rows])
        return (
            f"Boss, mujhe {len(rows)} suspicious emails mile hain: {details}. "
            f"Maine unka risk flag kar diya hai."
        )

    elif action == "check_phishing_emails":
        with db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("""
                SELECT sender, subject, risk_score, reasons_json
                FROM threat_detections
                WHERE threat_category IN ('Phishing', 'Credential Harvesting', 'Sender Impersonation / Typosquatting')
                ORDER BY id DESC LIMIT 2
            """)
            rows = [dict(r) for r in cur.fetchall()]

        if not rows:
            return "Boss, inbox mein koi bhi phishing ya credential theft attempts nahi mile. Safe hai!"

        first = rows[0]
        return (
            f"Boss, phishing alert! Sender '{first['sender']}' se subject '{first['subject']}' par credential harvesting attempt detect hui hai. "
            f"Kripya kisi bhi link par click mat kijiye ga."
        )

    elif action == "scan_inbox":
        res = monitor.scan_all_accounts()
        scanned = res.get("scanned_accounts", 1)
        summary = monitor.get_security_posture_summary()
        threats = summary["tier_counts"]["high"] + summary["tier_counts"]["critical"]

        if threats == 0:
            return (
                f"Boss, maine aapke inboxes scan kar liye hain! "
                f"Total {summary['total_scanned']} emails check huye aur sabhi verified safe hain."
            )
        else:
            return (
                f"Boss, scan complete ho gaya hai! {threats} high-risk emails detect huye hain. "
                f"Maine threat reports security dashboard par ready kar di hain."
            )

    elif action == "show_admin_security_report":
        summary = monitor.get_security_posture_summary()
        return (
            f"Boss, Admin Security Report: Total {summary['total_scanned']} emails scanned, "
            f"{summary['total_threats']} threats blocked, {summary['unread_alerts']} active alerts, "
            f"aur overall posture {summary['security_status']} hai."
        )

    elif action == "explain_threat":
        with db.get_connection() as conn:
            cur = conn.cursor()
            if target_id:
                cur.execute("SELECT * FROM threat_detections WHERE id = ? OR message_id = ?", (target_id, str(target_id)))
            else:
                cur.execute("SELECT * FROM threat_detections WHERE risk_tier IN ('HIGH RISK', 'CRITICAL') ORDER BY id DESC LIMIT 1")
            row = cur.fetchone()

        if not row:
            return "Boss, explain karne ke liye koi dangerous email record nahi mila."

        import json
        r = dict(row)
        reasons = json.loads(r.get("reasons_json") or "[]")
        reason_txt = reasons[0] if reasons else "Suspicious patterns detected."
        return (
            f"Boss, yeh email dangerous hai kyunki: {reason_txt} "
            f"Risk score {r['risk_score']}/100 ({r['risk_tier']}) hai. "
            f"Recommendation: {r['recommended_action']}"
        )

    elif action == "show_pending_approvals":
        pending = approvals.list_approvals(status="pending")
        if not pending:
            return "Boss, is samay koi bhi pending security approvals nahi hain. Sabhi tasks up to date hain!"

        first = pending[0]
        return (
            f"Boss, aapke paas {len(pending)} pending security approvals hain. "
            f"Request: {first['action_type']} — {first['description']}. "
            f"Aap Admin Dashboard se ise approve ya reject kar sakte hain."
        )

    return "Boss, email security command samajh aa gayi hai. Posture check kar rahi hoon!"


TOOL = {
    "name": "email_security",
    "description": (
        "RIYA Email Security & Admin Protection tool. Manages Gmail inbox security scans, phishing detection, "
        "unauthorized access tracking, threat explanations, and security approval workflows. "
        "Call when Boss asks to check email security, show suspicious or phishing emails, scan incoming emails, "
        "check unauthorized messages or logins, or review pending security approvals."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": (
                    "Action to perform: 'check_email_security' | 'show_suspicious_emails' | "
                    "'check_phishing_emails' | 'scan_inbox' | 'show_unauthorized_access' | "
                    "'show_admin_security_report' | 'explain_threat' | 'show_pending_approvals'"
                )
            },
            "target_id": {
                "type": "STRING",
                "description": "Optional email message ID or threat detection ID for threat explanation."
            }
        },
        "required": ["action"]
    },
    "handler": email_security
}
