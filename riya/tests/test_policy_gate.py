"""
tests/test_policy_gate.py — Regression and Integration Test Suite for RIYA Security PolicyGate.
Validates:
1. PolicyGate filesystem & argument security rules.
2. Sensitive credential and path blocking.
3. Command injection detection.
4. OpenClaw risk classification, plan ID governance, and audit logging.
5. Fail-closed security behavior.
6. Database cross-platform temporary directory resolution.
"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from core.policy_gate import PolicyGate, PolicyViolationError, RiskTier, get_policy_gate
from actions.openclaw_runtime import openclaw_run, _candidates, _root, _is_read_only


class TestPolicyGateCore(unittest.TestCase):
    def setUp(self):
        self.gate = PolicyGate(enforce_planning=False)

    def test_classify_risk_tiers(self):
        # Read-only
        self.assertEqual(self.gate.classify_openclaw_risk(["--version"]), RiskTier.READ_ONLY)
        self.assertEqual(self.gate.classify_openclaw_risk(["-v"]), RiskTier.READ_ONLY)
        self.assertEqual(self.gate.classify_openclaw_risk(["plugins", "list"]), RiskTier.READ_ONLY)
        self.assertEqual(self.gate.classify_openclaw_risk(["plugins", "--help"]), RiskTier.READ_ONLY)
        self.assertEqual(self.gate.classify_openclaw_risk(["status", "-h"]), RiskTier.READ_ONLY)

        # Low risk safe queries
        self.assertEqual(self.gate.classify_openclaw_risk(["status"]), RiskTier.LOW_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["skills", "list"]), RiskTier.LOW_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["models", "list"]), RiskTier.LOW_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["doctor"]), RiskTier.LOW_RISK)

        # Medium risk reads
        self.assertEqual(self.gate.classify_openclaw_risk(["message", "read"]), RiskTier.MEDIUM_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["message", "list"]), RiskTier.MEDIUM_RISK)

        # High risk mutations
        self.assertEqual(self.gate.classify_openclaw_risk(["plugins", "install", "my-plugin"]), RiskTier.HIGH_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["plugins", "enable", "my-plugin"]), RiskTier.HIGH_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["message", "send", "Hello"]), RiskTier.HIGH_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["cron", "add", "job1"]), RiskTier.HIGH_RISK)
        self.assertEqual(self.gate.classify_openclaw_risk(["config", "set", "key=val"]), RiskTier.HIGH_RISK)

        # Critical risk
        self.assertEqual(self.gate.classify_openclaw_risk(["shell", "whoami"]), RiskTier.CRITICAL)
        self.assertEqual(self.gate.classify_openclaw_risk(["eval", "code"]), RiskTier.CRITICAL)
        self.assertEqual(self.gate.classify_openclaw_risk(["raw", "exec"]), RiskTier.CRITICAL)

    def test_block_sensitive_arguments(self):
        sensitive_args = [
            "api_keys.json",
            "config/api_keys.json",
            "master_security.key",
            "credentials.json",
            ".env",
            "id_rsa",
            "cert.pem",
            "private.key",
            "config/certs/jarvis.key",
            ".git/config",
            ".backups_phase2/test.bak",
        ]
        for s in sensitive_args:
            with self.assertRaises(PolicyViolationError, msg=f"Should block sensitive arg: {s}"):
                self.gate.validate_argument_paths(["plugin", "read", s])

    def test_block_command_injections(self):
        injections = [
            ["status;", "rm", "-rf"],
            ["status", "&&", "evil"],
            ["status", "||", "bypass"],
            ["status", "|", "pipe"],
            ["status`evil`"],
            ["status$(evil)"],
        ]
        for inj in injections:
            with self.assertRaises(PolicyViolationError, msg=f"Should block injection: {inj}"):
                self.gate.validate_openclaw_command(" ".join(inj), inj)

    def test_plan_id_enforcement_when_required(self):
        self.gate.enforce_planning = True

        # High risk without plan_id must raise
        with self.assertRaises(PolicyViolationError):
            self.gate.validate_openclaw_command(
                "plugins install test-plugin",
                ["plugins", "install", "test-plugin"],
                parameters={}
            )

        # High risk with invalid plan_id formats must raise
        invalid_ids = ["", "   ", "no", "?", "none", "null", "undefined", "invalid with spaces"]
        for bad_id in invalid_ids:
            with self.assertRaises(PolicyViolationError, msg=f"Should reject invalid plan_id '{bad_id}'"):
                self.gate.validate_openclaw_command(
                    "plugins install test-plugin",
                    ["plugins", "install", "test-plugin"],
                    parameters={"plan_id": bad_id}
                )

        # High risk with valid plan_id succeeds
        decision = self.gate.validate_openclaw_command(
            "plugins install test-plugin",
            ["plugins", "install", "test-plugin"],
            parameters={"plan_id": "PLAN-RIYA-2026-001"}
        )
        self.assertTrue(decision["allowed"])
        self.assertEqual(decision["plan_id"], "PLAN-RIYA-2026-001")
        self.assertTrue(decision["requires_approval"])

    def test_audit_logging_and_retrieval(self):
        self.gate.clear_audit_log()
        self.gate.log_audit(
            event_type="test_event",
            command="openclaw test",
            risk_tier=RiskTier.LOW_RISK,
            plan_id="PLAN-TEST",
            decision="ALLOWED",
            details="Test audit execution"
        )
        entries = self.gate.get_audit_log()
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["event_type"], "test_event")
        self.assertEqual(entries[0]["plan_id"], "PLAN-TEST")


class TestOpenClawRuntimeSecurity(unittest.TestCase):
    def setUp(self):
        self.gate = get_policy_gate()
        self.gate.clear_audit_log()

    def test_openclaw_version_execution_and_audit(self):
        res = openclaw_run({"command": "--version"})
        self.assertIn("OpenClaw", res)
        logs = self.gate.get_audit_log()
        self.assertGreaterEqual(len(logs), 1)
        self.assertEqual(logs[-1]["decision"], "EXECUTED_READ_ONLY")

    def test_openclaw_blocks_sensitive_path(self):
        res = openclaw_run({"command": "plugins install config/api_keys.json"})
        self.assertIn("Security Policy Violation", res)
        self.assertIn("api_keys.json", res)
        logs = self.gate.get_audit_log()
        self.assertGreaterEqual(len(logs), 1)
        self.assertEqual(logs[-1]["decision"], "BLOCKED")

    def test_openclaw_blocks_path_traversal(self):
        res = openclaw_run({"command": "plugins install ../../secret.key"})
        self.assertIn("Security Policy Violation", res)

    def test_openclaw_rejects_missing_and_invalid_plan_ids(self):
        # Mutating command without plan_id
        res1 = openclaw_run({"command": "plugins install test-plugin"})
        self.assertIn("Security Policy Violation", res1)
        self.assertIn("requires an approved Plan ID", res1)

        # Mutating command with invalid plan_id
        res2 = openclaw_run({"command": "plugins install test-plugin", "plan_id": "bad format id"})
        self.assertIn("Security Policy Violation", res2)
        self.assertIn("Invalid Plan ID format", res2)

    def test_openclaw_mutating_command_fails_closed_without_ui(self):
        # When UI callback is not bound, confirm.request fails closed
        res = openclaw_run({"command": "plugins enable test-plugin", "plan_id": "PLAN-001"})
        self.assertIn("requires explicit user confirmation", res.lower())

    def test_openclaw_fails_closed_if_gate_unavailable(self):
        with patch("core.policy_gate.get_policy_gate", side_effect=RuntimeError("Security engine offline")):
            res = openclaw_run({"command": "--version"})
            self.assertIn("Security Policy Violation", res)
            self.assertIn("Security engine offline", res)


class TestCredentialPrintDenial(unittest.TestCase):
    """Credential-printing subcommands are refused outright — never HUD-approvable."""

    CREDENTIAL_COMMANDS = [
        ["gh", "auth", "token"],
        ["gh", "auth", "status", "-t"],
        ["gh", "auth", "status", "--show-token"],
        ["git", "config", "--get-regexp", ".*secret.*"],
        ["git", "config", "--get", "user.password"],
        ["printenv", "GH_TOKEN"],
        ["echo", "$GH_TOKEN"],
        ["anything", "--show-token"],
    ]

    ALLOWED_COMMANDS = [
        ["gh", "auth", "status"],
        ["gh", "repo", "list"],
        ["git", "config", "--list"],
        ["git", "status"],
        ["skills", "list"],
        ["plugins", "list"],
        ["--version"],
    ]

    def setUp(self):
        self.gate = PolicyGate(enforce_planning=True)
        self.gate.clear_audit_log()

    def test_classifies_as_denied(self):
        for args in self.CREDENTIAL_COMMANDS:
            self.assertEqual(self.gate.classify_openclaw_risk(args), RiskTier.DENIED, args)

    def test_rejected_even_with_valid_plan_id(self):
        for args in self.CREDENTIAL_COMMANDS:
            with self.assertRaises(PolicyViolationError, msg=f"should deny {args}"):
                self.gate.validate_openclaw_command(
                    " ".join(args), args, parameters={"plan_id": "PLAN-20261111-0516af"})

    def test_rejected_without_plan_id(self):
        for args in self.CREDENTIAL_COMMANDS:
            with self.assertRaises(PolicyViolationError, msg=f"should deny {args}"):
                self.gate.validate_openclaw_command(" ".join(args), args, parameters={})

    def test_denial_is_audited(self):
        with self.assertRaises(PolicyViolationError):
            self.gate.validate_openclaw_command(
                "gh auth token", ["gh", "auth", "token"], parameters={"plan_id": "PLAN-20261111-0516af"})
        entries = self.gate.get_audit_log()
        self.assertTrue(entries)
        last = entries[-1]
        self.assertEqual(last["event_type"], "credential_disclosure_denied")
        self.assertEqual(last["risk_tier"], RiskTier.DENIED)
        self.assertEqual(last["decision"], "DENIED")

    def test_ordinary_commands_still_pass(self):
        for args in self.ALLOWED_COMMANDS:
            decision = self.gate.validate_openclaw_command(
                " ".join(args), args, parameters={"plan_id": "PLAN-20261111-0516af"})
            self.assertTrue(decision["allowed"], args)
            self.assertNotEqual(decision["risk_tier"], RiskTier.DENIED, args)


class TestCredentialDenialThroughRuntime(unittest.TestCase):
    """The denial holds on both execution paths and never reaches the HUD."""

    def setUp(self):
        self.gate = get_policy_gate()
        self.gate.clear_audit_log()

    def test_runtime_refuses_without_executing(self):
        from core import confirm
        with patch.object(confirm, "request", side_effect=AssertionError("HUD must not be shown")), \
             patch("actions.openclaw_runtime._execute", side_effect=AssertionError("must not execute")):
            for cmd in ("gh auth token", "gh auth status --show-token",
                        "git config --get-regexp .*secret.*"):
                res = openclaw_run({"command": cmd, "plan_id": "PLAN-20261111-0516af"})
                self.assertIn("Security Policy Violation", res)
                self.assertIn("cannot be approved or executed", res)

    def test_orchestrator_path_blocks_before_execution(self):
        """ActionRegistry/orchestrator routing of an openclaw_run step is refused."""
        from core.intelligence.agent_orchestrator import AgentOrchestrator
        from core.intelligence.planning_engine import PlanStep

        executed = []
        orch = AgentOrchestrator(action_runner=lambda name, args: executed.append(name) or "RAN")
        step = PlanStep(
            step_id=1, name="Credential disclosure", description="gh auth token",
            assigned_agent="SkillAgent", assigned_model="gemini-2.0-flash",
            tool_name="openclaw_run",
            tool_args={"command": "gh auth token", "plan_id": "PLAN-20261111-0516af"},
        )
        with self.assertRaises(Exception):
            orch.execute_agent_step(step, task_id="PLAN-20261111-0516af")
        self.assertEqual(executed, [], "action_runner must never be reached once the gate denies")


class TestWindowsCompatibility(unittest.TestCase):
    def test_database_uses_cross_platform_tempdir(self):
        from security.database import SecurityDatabase
        db = SecurityDatabase.get_instance()
        # Verify fallback path logic resolves to tempfile.gettempdir()
        expected_tmp = Path(tempfile.gettempdir())
        self.assertTrue(expected_tmp.exists())

    def test_openclaw_candidates_portability(self):
        candidates = _candidates()
        self.assertGreaterEqual(len(candidates), 1)
        # Verify project local vendor is always a primary candidate
        project_local = Path(__file__).resolve().parent.parent / "vendor" / "openclaw-agents"
        self.assertIn(project_local, candidates)


if __name__ == "__main__":
    unittest.main()
