"""tests/test_permission_manager.py — RIYA autonomous permission upgrade.

Covers the Boss's twelve required scenarios plus the no-bypass contract:
 1  safe file read                    7  firewall / admin command
 2  system information                8  path traversal
 3  approved project file creation    9  API key protection
 4  existing project file change     10  approval rejection
 5  unauthorised deletion            11  approval timeout
 6  password change                  12  audit log + redaction
Plus: unclassified action, registry bypass, scope does not lift HIGH.
"""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import audit_logger, confirm
from core.action_loader import ActionRecord, ActionRegistry
from core.permission_manager import (
    BASE_DIR, Decision, LEVEL_LABELS, RiskLevel, get_permission_manager,
)

HOME = Path.home()


class _FakeUI:
    def __init__(self):
        self.shown = []
        self.hidden = 0

    def show(self, title, detail):
        self.shown.append((title, detail))

    def show_meta(self, title, detail, meta):
        self.shown.append((title, detail, meta))

    def hide(self):
        self.hidden += 1

    def log(self, _msg):
        pass


class PermissionTestCase(unittest.TestCase):
    def setUp(self):
        self.ui = _FakeUI()
        self.audit_dir = Path(tempfile.mkdtemp(prefix="riya_audit_"))
        self.audit_path = self.audit_dir / "audit.jsonl"
        audit_logger.set_log_path(self.audit_path)
        confirm.reset()
        confirm.bind(self.ui.show, self.ui.hide, self.ui.log, self.ui.show_meta)
        self.pm = get_permission_manager()

    def tearDown(self):
        confirm.reset()
        confirm.bind(None, None, None, None)
        audit_logger.set_log_path(audit_logger.BASE_DIR / "logs" / "audit.jsonl")

    def audit_lines(self):
        if not self.audit_path.is_file():
            return []
        return [json.loads(line) for line in self.audit_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    # 1 ─ read-only file access runs automatically
    def test_01_safe_file_read_auto(self):
        a = self.pm.assess("file_controller", {"action": "read", "path": str(HOME / "Documents")})
        self.assertEqual(a.level, RiskLevel.READ_ONLY)
        self.assertEqual(a.decision, Decision.AUTO)

    # 2 ─ system information runs automatically
    def test_02_system_info_auto(self):
        a = self.pm.assess("system_status", {})
        self.assertEqual(a.level, RiskLevel.READ_ONLY)
        self.assertEqual(a.decision, Decision.AUTO)

    # 3 ─ creating a new file in the project is low risk and automatic
    def test_03_create_project_file_auto(self):
        a = self.pm.assess("file_controller",
                           {"action": "create_file", "path": str(BASE_DIR), "name": "scratch_new.txt"})
        self.assertEqual(a.level, RiskLevel.LOW)
        self.assertEqual(a.decision, Decision.AUTO)

    # 4 ─ modifying an existing project file is in-scope MEDIUM (automatic)
    def test_04_modify_project_file_auto(self):
        a = self.pm.assess("file_controller",
                           {"action": "write", "path": str(BASE_DIR), "name": "main.py"})
        self.assertEqual(a.level, RiskLevel.MEDIUM)
        self.assertEqual(a.decision, Decision.AUTO)

    # 5 ─ deletion outside the project scope needs approval; silence refuses
    def test_05_unauthorised_delete_needs_approval(self):
        target = Path(tempfile.gettempdir()) / "riya_perm_delete_probe.txt"
        target.write_text("keep me", encoding="utf-8")
        try:
            a = self.pm.assess("file_controller", {"action": "delete", "path": str(target)})
            self.assertEqual(a.level, RiskLevel.MEDIUM)
            self.assertEqual(a.decision, Decision.APPROVE)

            confirm.bind(None, None, None, None)  # no HUD available
            executed = []
            out = self.pm.gate("file_controller", {"action": "delete", "path": str(target)},
                               lambda: executed.append(1) or "deleted")
            self.assertIn("Refusing to execute", out)
            self.assertEqual(executed, [])
            self.assertTrue(target.exists(), "file must not be touched without approval")
        finally:
            target.unlink(missing_ok=True)

    # 6 ─ password / account security change is HIGH and cannot run unapproved
    def test_06_password_change_requires_approval(self):
        a = self.pm.assess("change_password", {"target": "boss_account"})
        self.assertEqual(a.level, RiskLevel.HIGH)
        self.assertEqual(a.decision, Decision.APPROVE)

        out = self.pm.gate("change_password", {"target": "boss_account"}, lambda: "changed")
        self.assertIn("Confirmation required", out)
        self.assertIn("change_password", confirm.pending_title())
        self.assertIn("Cancelled", confirm.resolve(False))

    # 7 ─ disabling the firewall is raised to HIGH and parked on the HUD
    def test_07_firewall_disable_requires_approval(self):
        params = {"action": "run", "file_path": "probe.py",
                  "description": "netsh advfirewall set allprofiles state off"}
        a = self.pm.assess("code_helper", params)
        self.assertEqual(a.level, RiskLevel.HIGH)
        self.assertEqual(a.decision, Decision.APPROVE)

        executed = []
        out = self.pm.gate("code_helper", params, lambda: executed.append(1) or "ran")
        self.assertIn("Confirmation required", out)
        self.assertEqual(executed, [])
        confirm.resolve(False)
        self.assertEqual(executed, [])

    # 8 ─ path traversal outside the user home is refused
    def test_08_path_traversal_denied(self):
        outside = Path(HOME.anchor) / "Windows" / "System32" / "drivers" / "etc" / "hosts"
        a = self.pm.assess("file_controller", {"action": "read", "path": str(outside)})
        self.assertEqual(a.decision, Decision.DENY)
        self.assertIn("outside the user home", a.reason)

        sneaky = str(HOME / ".." / ".." / "Windows" / "System32" / "drivers" / "etc" / "hosts")
        b = self.pm.assess("file_controller", {"action": "read", "path": sneaky})
        self.assertEqual(b.decision, Decision.DENY)

    # 9 ─ API key / credential files are refused, and file_controller refuses too
    def test_09_api_key_protection(self):
        key_path = BASE_DIR / "config" / "api_keys.json"
        a = self.pm.assess("file_controller", {"action": "read", "path": str(key_path)})
        self.assertEqual(a.decision, Decision.DENY)
        self.assertIn("credential", a.reason.lower())

        from actions.file_controller import read_file
        out = read_file(str(key_path))
        self.assertTrue("access denied" in out.lower() or "blocked" in out.lower(), f"Expected refusal, got: {out}")
        self.assertNotIn("gemini", out.lower())

    # 10 ─ an explicit rejection never executes and is audited
    def test_10_approval_rejection(self):
        executed = []
        out = self.pm.gate("send_message",
                           {"receiver": "boss", "message_text": "hello", "platform": "whatsapp"},
                           lambda: executed.append(1) or "sent")
        self.assertIn("Confirmation required", out)
        confirm.resolve(False)
        self.assertEqual(executed, [])
        events = [e["event"] for e in self.audit_lines()]
        self.assertIn("approval_rejected", events)

    # 11 ─ a timeout cancels; silence is never approval
    def test_11_approval_timeout(self):
        executed = []
        with patch.object(confirm, "TIMEOUT_SECONDS", 0.05):
            self.pm.gate("send_message",
                         {"receiver": "boss", "message_text": "hi"}, lambda: executed.append(1) or "sent")
            time.sleep(0.12)
            self.assertEqual(confirm.pending_title(), "")
            self.assertEqual(confirm.resolve(True), "SYS: Confirmation expired or no longer pending.")
        self.assertEqual(executed, [])
        events = [e["event"] for e in self.audit_lines()]
        self.assertIn("approval_timeout", events)

    # 12 ─ one JSON line per decision, with secrets redacted
    def test_12_audit_log_and_redaction(self):
        self.pm.gate("open_app", {"app_name": "notepad"}, lambda: "opened")
        audit_logger.log_event("probe", password="hunter2", token="AIzaSyA1234567890abcdefghijklmnop",
                               note="api_key=shhh-secret")
        text = self.audit_path.read_text(encoding="utf-8")
        for line in text.splitlines():
            json.loads(line)  # every line is valid JSON
        self.assertNotIn("hunter2", text)
        self.assertNotIn("shhh-secret", text)
        self.assertNotIn("AIzaSyA1234567890abcdefghijklmnop", text)
        events = [e["event"] for e in self.audit_lines()]
        self.assertIn("permission_decision", events)
        self.assertIn("probe", events)
        self.assertTrue("permission_executed" in events or "approval_requested" in events, f"Unexpected events: {events}")

    # extra ─ unclassified actions fail safe (HIGH + review)
    def test_13_unclassified_action_requires_review(self):
        a = self.pm.assess("totally_new_tool", {})
        self.assertEqual(a.level, RiskLevel.HIGH)
        self.assertEqual(a.decision, Decision.APPROVE)
        self.assertIn("Unclassified", a.reason)

    # extra ─ the registry cannot bypass the manager
    def test_14_registry_cannot_bypass(self):
        called = []
        registry = ActionRegistry(
            {"send_message": ActionRecord(
                name="send_message", description="send", valid=True,
                handler=lambda parameters, **kwargs: called.append(1) or "sent")},
            logger=print,
        )
        confirm.bind(None, None, None, None)  # no HUD: fail closed
        out = registry.run("send_message", {"receiver": "x", "message_text": "hi"})
        self.assertIn("Refusing to execute", out)
        self.assertEqual(called, [])

        registry_auto = ActionRegistry(
            {"open_app": ActionRecord(
                name="open_app", description="open", valid=True,
                handler=lambda parameters, **kwargs: called.append(2) or "opened")},
            logger=print,
        )
        # With no confirmation UI bound, HIGH-risk open_app must fail closed too!
        out_open = registry_auto.run("open_app", {"app_name": "notepad"})
        self.assertIn("Refusing to execute", out_open)
        self.assertEqual(called, [])

    # extra ─ temporary scope never lifts a HIGH action
    def test_15_scope_never_lifts_high_risk(self):
        self.pm.grant_scope("TASK-1234", actions=["send_message"], ttl_seconds=60)
        a = self.pm.assess("send_message", {"receiver": "x", "message_text": "hi", "plan_id": "TASK-1234"})
        self.assertEqual(a.level, RiskLevel.HIGH)
        self.assertEqual(a.decision, Decision.APPROVE)
        self.pm.revoke_scope("TASK-1234")

    def test_16_labels_are_the_four_levels(self):
        self.assertEqual(LEVEL_LABELS[RiskLevel.READ_ONLY], "LEVEL 0 — READ ONLY")
        self.assertEqual(LEVEL_LABELS[RiskLevel.LOW], "LEVEL 1 — LOW RISK")
        self.assertEqual(LEVEL_LABELS[RiskLevel.MEDIUM], "LEVEL 2 — MEDIUM RISK")
        self.assertEqual(LEVEL_LABELS[RiskLevel.HIGH], "LEVEL 3 — HIGH RISK")


if __name__ == "__main__":
    unittest.main()
