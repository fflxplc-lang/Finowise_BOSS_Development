"""
tests/test_native_skills_migration.py — OpenClaw -> Riya native skill absorption.

Verifies:
  a. Native skills invoke directly through ActionRegistry.run with no OpenClaw
     process, CLI, or Node dependency.
  b. Historical security.db context survives the migration untouched.
  c. PolicyGate rejects unauthorised mutations and sensitive-path access.
"""

import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.action_loader import discover_actions
from core.intelligence.openclaw_catalog import OpenClawCatalog
from core.native_skills import classify, has_native_entrypoint, register_all, required_bins
from core.policy_gate import PolicyViolationError, get_policy_gate
from security.database import get_security_db

PLAN = "PLAN-20261111-32f52d"


def _registry():
    return discover_actions(PROJECT_ROOT / "actions", logger=lambda _m: None)


class TestNativeInvocation(unittest.TestCase):
    """(a) Direct invocation, no OpenClaw runtime involved."""

    @classmethod
    def setUpClass(cls):
        cls.registry = _registry()
        cls.catalog = OpenClawCatalog()

    def test_native_tools_are_registered(self):
        self.assertTrue(self.registry.has("native_knowledge"))
        self.assertTrue(self.registry.has("native_skill_creator"))

    def test_five_diverse_skills_resolve_without_openclaw_runtime(self):
        """Five skills across guidance/script/binary kinds resolve from the native layer."""
        picks = []
        for sid in ("bundled/summarize", "bundled/skill-creator", "bundled/obsidian",
                    "bundled/notion", "bundled/model-usage"):
            if self.catalog.get_skill(sid):
                picks.append(sid)
        picks = picks[:5]
        self.assertEqual(len(picks), 5, f"expected 5 catalogue skills, got {picks}")

        with get_security_db().get_connection() as conn:
            statuses = {r["skill_id"]: r["status"] for r in conn.execute("SELECT skill_id, status FROM native_skills")}
        self.assertEqual(len(statuses), self.catalog.skill_count, "every catalogued skill must be registered")

        for sid in picks:
            self.assertIn(sid, statuses)
            out = self.registry.run("native_knowledge", {"action": "read", "skill_id": sid})
            self.assertNotIn("failed", out.lower())
            self.assertIn("NATIVE SKILL REFERENCE", out)

    def test_no_subprocess_or_node_in_native_path(self):
        """The native modules must not reach for OpenClaw's runtime."""
        for rel in ("core/native_skills.py", "actions/native_skills.py", "actions/native_skill_creator.py"):
            src = (PROJECT_ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn("openclaw.mjs", src, rel)
            self.assertNotIn("import subprocess", src, rel)

    def test_script_skill_runs_in_process(self):
        out = self.registry.run("native_skill_creator",
                                {"action": "validate", "skill_path": "skills/native/skill-creator"})
        self.assertIn("VALID", out)

    def test_blocked_skills_are_not_disguised_as_working(self):
        with get_security_db().get_connection() as conn:
            blocked = [dict(r) for r in conn.execute(
                "SELECT skill_id, description FROM native_skills WHERE status='blocked_missing_binary'")]
        self.assertGreater(len(blocked), 0)
        for row in blocked:
            self.assertIn("needs:", row["description"])

    def test_classification_is_dependency_aware(self):
        import shutil

        gh = self.catalog.get_skill("bundled/github")
        if gh:
            kind, missing = classify(gh.file_path)
            absent = [b for b in required_bins(gh.file_path) if shutil.which(b) is None]
            if absent:
                self.assertEqual(kind, "binary")
                self.assertEqual(missing, absent)
            else:
                self.assertEqual(kind, "guidance")
                self.assertEqual(missing, [])
        creator = self.catalog.get_skill("bundled/skill-creator")
        if creator:
            self.assertTrue(has_native_entrypoint(creator.file_path))

    def test_status_tracks_binary_availability(self):
        """A skill is active exactly when its required binaries resolve."""
        import shutil

        with get_security_db().get_connection() as conn:
            rows = [dict(r) for r in conn.execute(
                "SELECT skill_id, name, status FROM native_skills")]
        for row in rows:
            skill = self.catalog.get_skill(row["skill_id"])
            if skill is None:
                continue
            absent = [b for b in required_bins(skill.file_path) if shutil.which(b) is None]
            expected = "blocked_missing_binary" if absent else "active"
            self.assertEqual(row["status"], expected,
                             f"{row['skill_id']}: status={row['status']} but missing={absent}")


class TestHistoricalContextIntact(unittest.TestCase):
    """(b) The migration adds data; it never rewrites the audit trail."""

    EXPECTED_TABLES = {
        "admin_users", "connected_accounts", "oauth_tokens", "email_scans",
        "threat_detections", "security_alerts", "auth_events",
        "admin_activity_logs", "security_approvals", "security_settings",
        "native_skills",
    }

    def test_all_original_tables_present(self):
        with get_security_db().get_connection() as conn:
            tables = {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
        self.assertTrue(self.EXPECTED_TABLES.issubset(tables), self.EXPECTED_TABLES - tables)

    def test_auth_events_history_readable_and_not_rewritten(self):
        with get_security_db().get_connection() as conn:
            total = conn.execute("SELECT COUNT(*) FROM auth_events").fetchone()[0]
            openclaw = conn.execute(
                "SELECT COUNT(*) FROM auth_events WHERE event_type LIKE '%openclaw%'").fetchone()[0]
            sample = conn.execute(
                "SELECT event_type, status, created_at FROM auth_events ORDER BY id LIMIT 1").fetchone()
        self.assertGreater(total, 300, "pre-existing audit history must remain")
        self.assertGreater(openclaw, 200, "openclaw audit events must be preserved verbatim")
        self.assertIsNotNone(sample)

    def test_prior_migration_records_survive(self):
        with get_security_db().get_connection() as conn:
            row = conn.execute(
                "SELECT target FROM admin_activity_logs WHERE action='skill_catalog_import' LIMIT 1").fetchone()
        self.assertIsNotNone(row, "earlier karpathy import must still be recorded")

    def test_import_is_idempotent(self):
        with get_security_db().get_connection() as conn:
            before = conn.execute("SELECT COUNT(*) FROM native_skills").fetchone()[0]
        register_all(PLAN)
        with get_security_db().get_connection() as conn:
            after = conn.execute("SELECT COUNT(*) FROM native_skills").fetchone()[0]
        self.assertEqual(before, after)

    def test_provenance_recorded(self):
        with get_security_db().get_connection() as conn:
            row = conn.execute(
                "SELECT provider, legacy_provider, plan_id FROM native_skills LIMIT 1").fetchone()
        self.assertEqual(row["provider"], "riya_native")
        self.assertEqual(row["legacy_provider"], "openclaw")
        self.assertEqual(row["plan_id"], PLAN)


class TestPolicyGateEnforcement(unittest.TestCase):
    """(c) Fail-closed on unauthorised mutation and sensitive paths."""

    @classmethod
    def setUpClass(cls):
        cls.registry = _registry()

    def test_package_without_plan_id_is_rejected(self):
        out = self.registry.run("native_skill_creator",
                                {"action": "package", "skill_path": "skills/native/skill-creator"})
        self.assertIn("requires an approved Plan ID", out)

    def test_invalid_plan_id_is_rejected(self):
        for bad in ("none", "null", "abc"):
            out = self.registry.run("native_skill_creator", {
                "action": "package", "skill_path": "skills/native/skill-creator", "plan_id": bad})
            self.assertIn("Plan ID", out, bad)

    def test_sensitive_path_is_blocked(self):
        out = self.registry.run("native_knowledge",
                                {"action": "read", "skill_id": "../../config/api_keys.json"})
        self.assertIn("prohibited", out)

    def test_master_key_is_blocked(self):
        out = self.registry.run("native_skill_creator",
                                {"action": "validate", "skill_path": "config/master_security.key"})
        self.assertIn("prohibited", out.lower())
        self.assertIn("master_security.key", out)

    def test_packaging_outside_native_root_is_refused(self):
        out = self.registry.run("native_skill_creator", {
            "action": "package", "skill_path": "actions", "plan_id": PLAN})
        self.assertIn("Refused", out)

    def test_injection_characters_rejected_directly(self):
        gate = get_policy_gate()
        with self.assertRaises(PolicyViolationError):
            gate.validate_openclaw_command(
                "skills install x; rm -rf /", ["skills", "install", "x;", "rm", "-rf", "/"], {"plan_id": PLAN})

    def test_native_calls_are_audited(self):
        self.registry.run("native_knowledge", {"action": "search", "query": "github"})
        with get_security_db().get_connection() as conn:
            n = conn.execute(
                "SELECT COUNT(*) FROM auth_events WHERE event_type='native_skill_call'").fetchone()[0]
        self.assertGreater(n, 0)


if __name__ == "__main__":
    unittest.main()
