"""
tests/test_email_security.py — Comprehensive Unit Test Suite for RIYA Email Security & Admin Shield.
Covers 12 functional areas:
1. Gmail OAuth connection & encrypted token storage.
2. Email scanning & ingestion.
3. Unknown sender detection (does NOT falsely classify as malicious).
4. Phishing URL & typosquatting detection.
5. Attachment risk detection (double extensions, executables, macros).
6. Admin authentication, PBKDF2 hashing, and brute-force lockout.
7. Two-Factor Authentication (RFC 6238 TOTP and backup codes).
8. Unauthorized API access (401/403 HTTP exception enforcement).
9. Role-based permission checks (RBAC matrix).
10. Security notification delivery (DB alerts & WebSocket dispatch).
11. Audit log generation & data minimization.
12. Approval workflow (request, review, decision tracking).
13. Voice tool actions & Hindi/Hinglish responses for Boss.
"""

import os
import sys
import json
import time
import unittest
import importlib.util
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

# Ensure security package in sys.modules
sec_dir = BASE_DIR / "security"
init_file = sec_dir / "__init__.py"
if "security" not in sys.modules and init_file.exists():
    spec = importlib.util.spec_from_file_location("security", str(init_file), submodule_search_locations=[str(sec_dir)])
    if spec and spec.loader:
        mod = importlib.util.module_from_spec(spec)
        sys.modules["security"] = mod
        spec.loader.exec_module(mod)

# Ensure actions.email_security in sys.modules
act_file = BASE_DIR / "actions" / "email_security.py"
if "actions.email_security" not in sys.modules and act_file.exists():
    spec_act = importlib.util.spec_from_file_location("actions.email_security", str(act_file))
    if spec_act and spec_act.loader:
        mod_act = importlib.util.module_from_spec(spec_act)
        sys.modules["actions.email_security"] = mod_act
        spec_act.loader.exec_module(mod_act)

from security.database import get_security_db, encrypt_secret, decrypt_secret
from security.rbac import Role, Permission, has_permission, get_role_permissions
from security.admin_auth import (
    get_admin_auth_service, hash_password, verify_password,
    generate_totp_secret, get_totp_code, verify_totp_code, generate_backup_codes
)
from security.threat_engine import get_threat_engine, ThreatTier, ThreatCategory
from security.gmail_client import get_gmail_client
from security.notifications import get_notification_service
from security.approval_center import get_approval_center
from security.gmail_monitor import get_gmail_monitor
from actions.email_security import TOOL as EMAIL_SECURITY_TOOL


class TestEmailSecuritySystem(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        cls.db = get_security_db()
        cls.auth = get_admin_auth_service()
        cls.threat_engine = get_threat_engine()
        cls.gmail = get_gmail_client()
        cls.notifier = get_notification_service()
        cls.approvals = get_approval_center()
        cls.monitor = get_gmail_monitor()

    # 1. Gmail OAuth connection & encrypted token storage
    def test_01_gmail_oauth_and_encrypted_tokens(self):
        acc_id = "test_acc_oauth_01"
        email = "boss.testing@gmail.com"
        raw_access = "ya29.a0AfH6SMD_MockAccessToken_123456"
        raw_refresh = "1//04_MockRefreshToken_7890"

        # Register connected account
        res = self.gmail.register_connected_account(
            account_id=acc_id,
            account_email=email,
            display_name="Boss Work",
            access_token=raw_access,
            refresh_token=raw_refresh,
            expires_in=3600
        )
        self.assertEqual(res["account_id"], acc_id)
        self.assertEqual(res["status"], "connected")

        # Verify token in DB is encrypted and NOT plain text
        with self.db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT encrypted_access_token FROM oauth_tokens WHERE account_id = ?", (acc_id,))
            row = cur.fetchone()
            self.assertIsNotNone(row)
            self.assertNotEqual(row["encrypted_access_token"], raw_access)

        # Verify decrypted token matches original
        decrypted = self.gmail.get_account_token(acc_id)
        self.assertEqual(decrypted, raw_access)

        # Verify list connected accounts does not leak raw tokens
        accounts = self.gmail.list_connected_accounts()
        found = [a for a in accounts if a["id"] == acc_id]
        self.assertTrue(len(found) == 1)
        self.assertNotIn("encrypted_access_token", found[0])
        self.assertNotIn("access_token", found[0])

    # 2. Email scanning & ingestion
    def test_02_email_scanning_and_ingestion(self):
        acc_id = "test_scan_acc_02"
        self.gmail.register_connected_account(acc_id, "scan.user@gmail.com", "Scan User", "token123")

        # Add mock clean email
        self.gmail.add_mock_message(acc_id, {
            "id": "clean_msg_101",
            "sender": "Colleague <colleague@acme.org>",
            "recipient": "scan.user@gmail.com",
            "subject": "Project sync meeting notes",
            "snippet": "Here are the notes from our Tuesday engineering review.",
            "body": "Hi Ananda, Here is the project summary. All unit tests pass.",
            "headers": {"Authentication-Results": "spf=pass dkim=pass dmarc=pass", "Received-SPF": "pass"},
            "attachments": [],
            "links": [],
            "is_known_contact": True
        })

        scan_res = self.monitor.scan_account_inbox(acc_id, scan_type="automated")
        self.assertEqual(scan_res["status"], "completed")
        self.assertGreaterEqual(scan_res["stats"]["total"], 1)
        self.assertGreaterEqual(scan_res["stats"]["safe"], 1)

    # 3. Unknown sender detection (does NOT falsely classify as malicious)
    def test_03_unknown_sender_guardrail(self):
        unknown_email = {
            "id": "unknown_sender_01",
            "sender": "Dr. Alan Turing <alan@cambridge.ac.uk>",
            "recipient": "boss@example.com",
            "subject": "Research collaboration on autonomous systems",
            "snippet": "Hello, I wanted to discuss your work on continuous wake engines.",
            "body": "Dear Ananda Boss,\nI came across your Riya architecture paper and would love to connect.",
            "headers": {
                "Authentication-Results": "spf=pass dkim=pass dmarc=pass",
                "Received-SPF": "pass"
            },
            "attachments": [],
            "links": ["https://www.cambridge.ac.uk"],
            "is_known_contact": False  # UNKNOWN SENDER
        }

        result = self.threat_engine.analyze_email(unknown_email)
        # Senders that are unknown but clean must NOT be classified as HIGH RISK or CRITICAL
        self.assertIn(result["risk_tier"], [ThreatTier.SAFE.value, ThreatTier.LOW_RISK.value])
        self.assertLess(result["risk_score"], 40)
        self.assertNotIn("Phishing", result["threat_category"])

    # 4. Phishing URL & typosquatting detection
    def test_04_phishing_and_typosquatting_detection(self):
        phish_email = {
            "id": "phish_001",
            "sender": "Google Security <alert@g00gle.com>",  # Typosquatting
            "recipient": "boss@example.com",
            "subject": "URGENT: Your account will be suspended within 24 hours",
            "snippet": "Immediate action required. Verify your password to prevent suspension.",
            "body": "Dear Boss, click here to login and reset your password immediately: http://192.168.1.1/login",
            "headers": {
                "Authentication-Results": "spf=fail dkim=fail dmarc=fail",
                "Received-SPF": "fail"
            },
            "attachments": [],
            "links": ["http://192.168.1.1/login"],
            "is_known_contact": False
        }

        result = self.threat_engine.analyze_email(phish_email)
        self.assertIn(result["risk_tier"], [ThreatTier.HIGH_RISK.value, ThreatTier.CRITICAL.value])
        self.assertGreaterEqual(result["risk_score"], 70)
        self.assertIn("Typosquatting", result["threat_category"])
        self.assertTrue(any("g00gle" in r.lower() or "typosquatting" in r.lower() for r in result["reasons"]))

    # 5. Attachment risk detection
    def test_05_attachment_risk_detection(self):
        # Double extension executable
        double_ext_email = {
            "id": "double_ext_001",
            "sender": "Vendor Invoices <billing@vendor.com>",
            "recipient": "boss@example.com",
            "subject": "Attached Invoice Dec 2026",
            "snippet": "Please review invoice.",
            "body": "See attached document.",
            "headers": {"Authentication-Results": "spf=pass"},
            "attachments": [{"filename": "invoice_dec2026.pdf.exe", "size": 150000}],
            "links": [],
            "is_known_contact": False
        }

        result = self.threat_engine.analyze_email(double_ext_email)
        self.assertIn(result["risk_tier"], [ThreatTier.HIGH_RISK.value, ThreatTier.CRITICAL.value])
        self.assertEqual(result["threat_category"], ThreatCategory.MALICIOUS_ATTACHMENT.value)
        self.assertTrue(any("double extension" in r.lower() for r in result["reasons"]))

        # Macro-enabled office document
        macro_email = {
            "id": "macro_002",
            "sender": "Reports <reports@external.com>",
            "recipient": "boss@example.com",
            "subject": "Sales Summary Spreadsheet",
            "snippet": "Please open attached spreadsheet.",
            "body": "Enable macros when prompted.",
            "headers": {},
            "attachments": [{"filename": "sales_q4.xlsm", "size": 200000}],
            "links": [],
            "is_known_contact": False
        }
        res_macro = self.threat_engine.analyze_email(macro_email)
        self.assertTrue(any("macro-enabled" in r.lower() for r in res_macro["reasons"]))

    # 6. Admin authentication & password hashing
    def test_06_admin_auth_and_lockout(self):
        # PBKDF2 test
        p_hash, salt = hash_password("SuperSecretBoss123!")
        self.assertTrue(verify_password("SuperSecretBoss123!", p_hash, salt))
        self.assertFalse(verify_password("WrongPassword!", p_hash, salt))

        # Test login step 1 with default admin
        res1 = self.auth.login_step1("boss", "BossSecure2026!", ip_address="127.0.0.1")
        self.assertTrue(res1["success"])
        self.assertTrue(res1["requires_2fa"])
        self.assertIn("temp_token", res1)

        # Test brute force lockout with dummy user
        test_user = "test_attacker"
        h, s = hash_password("CorrectPass")
        with self.db.get_connection() as conn:
            conn.execute("INSERT OR REPLACE INTO admin_users (username, password_hash, salt, role, created_at, updated_at) VALUES (?, ?, ?, 'Viewer', 'now', 'now')",
                         (test_user, h, s))
            conn.commit()

        # 5 consecutive failed attempts
        for i in range(5):
            res_fail = self.auth.login_step1(test_user, "WrongPass", ip_address="192.168.1.99")
            self.assertFalse(res_fail["success"])

        # 6th attempt should be blocked due to account lockout
        res_blocked = self.auth.login_step1(test_user, "CorrectPass", ip_address="192.168.1.99")
        self.assertFalse(res_blocked["success"])
        self.assertIn("locked", res_blocked["error"].lower())

    # 7. Two-Factor Authentication (RFC 6238 TOTP and backup codes)
    def test_07_totp_2fa_and_backup_codes(self):
        secret = generate_totp_secret()
        now = int(time.time())
        code = get_totp_code(secret, now)
        self.assertEqual(len(code), 6)
        self.assertTrue(code.isdigit())

        # Verify within window (verify_totp_code returns (ok: bool, matched_step: int))
        ok_good, _ = verify_totp_code(secret, code, window=1, for_time=now)
        self.assertTrue(ok_good)
        # Wrong code
        ok_bad, _ = verify_totp_code(secret, "999999", window=1, for_time=now)
        self.assertFalse(ok_bad)

        # Test step 1 & step 2 flow
        res1 = self.auth.login_step1("boss", "BossSecure2026!", ip_address="127.0.0.1")
        temp_tok = res1["temp_token"]

        # Get boss user secret to compute code
        setup = self.auth.get_user_totp_setup("boss")
        valid_code = get_totp_code(setup["totp_secret"])

        # Complete step 2
        res2 = self.auth.login_step2_2fa(temp_tok, valid_code, ip_address="127.0.0.1")
        self.assertTrue(res2["success"])
        self.assertIn("session_token", res2)
        session_token = res2["session_token"]

        # Validate session
        valid_session = self.auth.validate_session(session_token)
        self.assertIsNotNone(valid_session)
        self.assertEqual(valid_session["username"], "boss")
        self.assertEqual(valid_session["role"], Role.ADMIN.value)

        # Logout
        self.auth.logout(session_token)
        self.assertIsNone(self.auth.validate_session(session_token))

    # 8. Unauthorized API access enforcement
    def test_08_unauthorized_api_access_enforcement(self):
        from fastapi import HTTPException
        from security.routes import get_authenticated_session, require_permission

        # Mock request without token
        class MockRequest:
            headers = {}
            cookies = {}
            client = None

        req_no_token = MockRequest()
        with self.assertRaises(HTTPException) as cm:
            get_authenticated_session(req_no_token)
        self.assertEqual(cm.exception.status_code, 401)

        # Test 403 Forbidden with insufficient permission
        viewer_session = {"username": "junior_viewer", "role": Role.VIEWER.value}
        checker = require_permission(Permission.MANAGE_SECURITY_SETTINGS)
        with self.assertRaises(HTTPException) as cm_perm:
            checker(req_no_token, session=viewer_session)
        self.assertEqual(cm_perm.exception.status_code, 403)

    # 9. Role-Based Access Control (RBAC matrix)
    def test_09_rbac_permissions(self):
        # Admin has all permissions
        for perm in Permission:
            self.assertTrue(has_permission(Role.ADMIN.value, perm))

        # Security Analyst permissions
        self.assertTrue(has_permission(Role.SECURITY_ANALYST.value, Permission.VIEW_SECURITY_OVERVIEW))
        self.assertTrue(has_permission(Role.SECURITY_ANALYST.value, Permission.TRIGGER_INBOX_SCAN))
        self.assertTrue(has_permission(Role.SECURITY_ANALYST.value, Permission.RESOLVE_ALERTS))
        # But Analyst cannot manage settings or approve critical actions
        self.assertFalse(has_permission(Role.SECURITY_ANALYST.value, Permission.MANAGE_SECURITY_SETTINGS))
        self.assertFalse(has_permission(Role.SECURITY_ANALYST.value, Permission.APPROVE_CRITICAL_ACTIONS))

        # Viewer has limited read-only permissions
        self.assertTrue(has_permission(Role.VIEWER.value, Permission.VIEW_SECURITY_OVERVIEW))
        self.assertFalse(has_permission(Role.VIEWER.value, Permission.VIEW_EMAIL_HEADERS))
        self.assertFalse(has_permission(Role.VIEWER.value, Permission.TRIGGER_INBOX_SCAN))
        self.assertFalse(has_permission(Role.VIEWER.value, Permission.MANAGE_CONNECTED_ACCOUNTS))

    # 10. Security Notification Delivery
    def test_10_security_notifications(self):
        received_broadcasts = []
        def mock_ws_broadcast(payload):
            received_broadcasts.append(payload)

        self.notifier.set_broadcaster(mock_ws_broadcast)
        alert_id = self.notifier.emit_alert(
            alert_type="test_alert",
            severity="CRITICAL",
            title="Firewall Alert",
            description="High risk probe detected.",
            details={"source_ip": "10.0.0.1"}
        )

        self.assertGreater(alert_id, 0)
        self.assertEqual(len(received_broadcasts), 1)
        self.assertEqual(received_broadcasts[0]["alert_id"], alert_id)
        self.assertEqual(received_broadcasts[0]["severity"], "CRITICAL")

        # Verify recorded in DB
        alerts = self.db.get_alerts(limit=5)
        self.assertTrue(any(a["id"] == alert_id for a in alerts))

    # 11. Audit log generation & data minimization
    def test_11_audit_log_generation_and_data_minimization(self):
        self.db.log_admin_activity(
            username="boss",
            action="update_phishing_threshold",
            target="security_settings",
            details={"old_score": 60, "new_score": 75},
            ip_address="127.0.0.1"
        )

        with self.db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT * FROM admin_activity_logs WHERE action = 'update_phishing_threshold'")
            row = cur.fetchone()
            self.assertIsNotNone(row)
            row_dict = dict(row)
            self.assertEqual(row_dict["username"], "boss")
            self.assertEqual(row_dict["target"], "security_settings")
            # Verify data minimization: no passwords or raw credentials in logs
            details_str = row_dict["details_json"].lower()
            self.assertNotIn("password", details_str)
            self.assertNotIn("token", details_str)

    # 12. Approval workflow
    def test_12_approval_workflow(self):
        appr = self.approvals.request_approval(
            action_type="quarantine_email_box",
            description="Quarantine suspect inbox for user@domain.com",
            target_entity="user@domain.com",
            requested_by="RIYA Auto-Defense"
        )
        req_id = appr["request_id"]
        self.assertEqual(appr["status"], "pending")

        # List pending
        pending = self.approvals.list_approvals(status="pending")
        self.assertTrue(any(p["request_id"] == req_id for p in pending))

        # Review and approve
        rev = self.approvals.review_approval(
            request_id=req_id,
            reviewed_by="boss",
            decision="approved",
            reason="Verified by Boss Ananda"
        )
        self.assertTrue(rev["success"])
        self.assertEqual(rev["status"], "approved")

        # Try to review again -> should fail because already approved
        rev_repeat = self.approvals.review_approval(req_id, "boss", "rejected")
        self.assertFalse(rev_repeat["success"])

    # 13. Voice commands & Hindi/Hinglish responses for Boss
    def test_13_riya_voice_tool(self):
        handler = EMAIL_SECURITY_TOOL["handler"]

        # Voice command 1: Check security posture
        resp_posture = handler({"action": "check_email_security"})
        self.assertIn("Boss", resp_posture)

        # Voice command 2: Show suspicious emails
        resp_suspicious = handler({"action": "show_suspicious_emails"})
        self.assertIn("Boss", resp_suspicious)

        # Voice command 3: Check phishing emails
        resp_phish = handler({"action": "check_phishing_emails"})
        self.assertIn("Boss", resp_phish)

        # Voice command 4: Scan today's incoming emails
        resp_scan = handler({"action": "scan_inbox"})
        self.assertIn("Boss", resp_scan)

        # Voice command 5: Show unauthorized access attempts
        resp_unauth = handler({"action": "show_unauthorized_access"})
        self.assertIn("Boss", resp_unauth)

        # Voice command 6: Show admin security report
        resp_rep = handler({"action": "show_admin_security_report"})
        self.assertIn("Boss", resp_rep)

        # Voice command 7: Explain threat
        resp_explain = handler({"action": "explain_threat"})
        self.assertIn("Boss", resp_explain)

        # Voice command 8: Show pending approvals
        resp_appr = handler({"action": "show_pending_approvals"})
        self.assertIn("Boss", resp_appr)


if __name__ == "__main__":
    unittest.main()
