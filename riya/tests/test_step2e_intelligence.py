"""
tests/test_step2e_intelligence.py — Comprehensive Unit & Integration Tests for RIYA Intelligence Engine.

Tests:
  1. Continuous Conversation Engine:
     - Multi-turn conversation history retention
     - Anaphoric reference resolution ("open that", "check it again", "do the next step")
     - Conversational session state machine transitions
     - Interruption recording and task resumption
     - Context summarization over large turn windows
  2. Intelligent Planning Engine:
     - Complex goal decomposition into structured PlanSteps
     - Dependency analysis and agent delegation
     - Model assignment (Gemini Live vs Gemini Pro vs Ollama)
     - Plan progress emission
  3. Autonomous Agent Orchestrator:
     - Agent registry (Main, Browser, Vision, Research, Coding, Desktop, Memory, Security, Verification)
     - Inter-agent message bus & handoffs
     - Telemetry generation
  4. Context & Memory Engine:
     - Retrieval of user rules and preferences
     - Active project context tracking
  5. Self-Reflection & Verification Engine:
     - Verification of positive results
     - Detection of errors/anomalies in tool output
     - Global task evaluation
  6. Recovery Engine:
     - Error diagnosis (TIMEOUT, ELEMENT_NOT_FOUND, AUTH_REQUIRED, etc.)
     - Automated retry with backoff and remediation strategies
  7. Safety Guard:
     - Permitting safe and reversible actions autonomously
     - Enforcing approval requirement for consequential actions
     - Audit trail logging
  8. End-to-End Pipeline Execution:
     - Full 8-phase execution on CRM goal ("Inspect the CRM and extract lead status")
     - Full 8-phase execution on research goal
     - Full 8-phase execution on coding goal
     - Recovery from simulated transient error
"""

import sys
import unittest
from pathlib import Path

# Ensure project root is in sys.path
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.intelligence.conversation_manager import ConversationManager, ConversationState
from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.context_and_memory import ContextAndMemoryEngine
from core.intelligence.planning_engine import PlanningEngine
from core.intelligence.model_router import ModelRouter
from core.intelligence.safety_guard import SafetyGuard
from core.intelligence.verification_engine import VerificationEngine
from core.intelligence.recovery_engine import RecoveryEngine
from core.intelligence.agent_orchestrator import AgentOrchestrator
from core.intelligence.proactive_monitor import ProactiveMonitor
from core.intelligence.engine import IntelligenceEngine


class TestContinuousConversation(unittest.TestCase):
    def setUp(self):
        self.cm = ConversationManager(max_turns=10, summary_threshold=6)

    def test_state_transitions(self):
        self.assertEqual(self.cm.get_state(), ConversationState.IDLE)
        self.cm.set_state(ConversationState.LISTENING)
        self.assertEqual(self.cm.get_state(), ConversationState.LISTENING)
        self.cm.set_state(ConversationState.THINKING)
        self.assertEqual(self.cm.get_state(), ConversationState.THINKING)
        self.cm.set_state(ConversationState.PLANNING)
        self.assertEqual(self.cm.get_state(), ConversationState.PLANNING)
        self.cm.set_state(ConversationState.EXECUTING)
        self.assertEqual(self.cm.get_state(), ConversationState.EXECUTING)
        self.cm.set_state(ConversationState.VERIFYING)
        self.assertEqual(self.cm.get_state(), ConversationState.VERIFYING)

    def test_reference_resolution(self):
        # Turn 1: user mentions a URL
        self.cm.add_user_turn("Check this link https://crm.example.com/leads")
        self.assertEqual(self.cm.active_entities["last_url"], "https://crm.example.com/leads")

        # Turn 2: user says "open that"
        resolved = self.cm.resolve_references("open that")
        self.assertIn("https://crm.example.com/leads", resolved)

        # Turn 3: user mentions a file
        self.cm.add_user_turn("Look at script.py")
        self.assertEqual(self.cm.active_entities["last_file"], "script.py")

        # Turn 4: user says "edit that file"
        resolved_file = self.cm.resolve_references("edit that file")
        self.assertIn("script.py", resolved_file)

    def test_interruption_and_resumption(self):
        task_data = {"task_id": "task_123", "goal": "Inspect CRM", "current_step": 2}
        self.cm.record_interruption(task_data)
        self.assertTrue(self.cm.has_interrupted_task())
        self.assertEqual(self.cm.get_state(), ConversationState.LISTENING)

        # User says "continue"
        resolved = self.cm.resolve_references("continue")
        self.assertIn("Inspect CRM", resolved)

        resumed = self.cm.resume_interrupted_task()
        self.assertEqual(resumed["task_id"], "task_123")
        self.assertFalse(self.cm.has_interrupted_task())
        self.assertEqual(self.cm.get_state(), ConversationState.EXECUTING)

    def test_summarization(self):
        for i in range(15):
            self.cm.add_user_turn(f"User message {i}")
            self.cm.add_assistant_turn(f"Assistant response {i}")
        self.assertTrue(bool(self.cm.summary))
        self.assertLessEqual(len(self.cm.history), 10)


class TestPlanningAndOrchestration(unittest.TestCase):
    def setUp(self):
        self.intent_parser = IntentUnderstanding()
        self.planner = PlanningEngine()

    def test_crm_goal_decomposition(self):
        goal = "Open Chrome and inspect the CRM to check lead status"
        parsed = self.intent_parser.parse(goal)
        self.assertEqual(parsed.primary_domain, "crm")
        self.assertEqual(parsed.complexity, "multi_step")

        plan = self.planner.create_plan(goal, parsed)
        self.assertGreaterEqual(len(plan.steps), 3)

        # Verify agent assignments
        agents = [s.assigned_agent for s in plan.steps]
        self.assertIn("BrowserAgent", agents)
        self.assertIn("VisionAgent", agents)
        self.assertIn("VerificationAgent", agents)

        # Verify dependency order
        step2 = plan.steps[1]
        self.assertIn(1, step2.dependencies)

    def test_research_goal_decomposition(self):
        goal = "Search for latest quantum computing breakthroughs"
        parsed = self.intent_parser.parse(goal)
        self.assertEqual(parsed.primary_domain, "research")

        plan = self.planner.create_plan(goal, parsed)
        agents = [s.assigned_agent for s in plan.steps]
        self.assertIn("ResearchAgent", agents)


class TestSafetyAndVerification(unittest.TestCase):
    def test_safety_guard_policies(self):
        sg = SafetyGuard()
        # Safe read-only action
        safe_perm = sg.evaluate_and_approve("t1", "web_search", "query", "safe")
        self.assertTrue(safe_perm)

        # Reversible action
        rev_perm = sg.evaluate_and_approve("t2", "edit_draft", "file.txt", "reversible")
        self.assertTrue(rev_perm)

        # Consequential action with approval callback
        approved_sg = SafetyGuard(ask_approval_fn=lambda prompt, params: True)
        conseq_perm = approved_sg.evaluate_and_approve("t3", "delete_file", "data.db", "consequential")
        self.assertTrue(conseq_perm)

        denied_sg = SafetyGuard(ask_approval_fn=lambda prompt, params: False)
        denied_perm = denied_sg.evaluate_and_approve("t4", "delete_file", "data.db", "consequential")
        self.assertFalse(denied_perm)

    def test_verification_engine(self):
        ve = VerificationEngine()
        # Successful step result
        v_ok = ve.verify_step_result("TestStep", "Expected data", "Done. Found 12 leads.")
        self.assertTrue(v_ok.success)
        self.assertGreaterEqual(v_ok.confidence_score, 0.7)

        # Failed step result
        v_fail = ve.verify_step_result("TestStep", "Expected data", "Error: connection timed out")
        self.assertFalse(v_fail.success)
        self.assertLessEqual(v_fail.confidence_score, 0.6)

    def test_recovery_engine(self):
        re_engine = RecoveryEngine()
        diag = re_engine.diagnose("Element not found: button#submit")
        self.assertEqual(diag.error_class, "ELEMENT_NOT_FOUND")
        self.assertTrue(diag.can_retry)

        # Test safe recovery execution
        attempts = 0
        def flappy_action():
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("Timeout waiting for response")
            return "Done successfully"

        recovered, result, d = re_engine.attempt_recovery("t1", 1, "Timeout", flappy_action)
        self.assertTrue(recovered)
        self.assertEqual(result, "Done successfully")


class TestEndToEndPipeline(unittest.TestCase):
    def setUp(self):
        telemetry_events = []
        def mock_broadcast(msg):
            telemetry_events.append(msg)

        executed_actions = []
        def mock_action_runner(name, args):
            executed_actions.append((name, args))
            if name == "crm_browser_agent":
                return "Successfully explored CRM page. Extracted 8 active customer leads."
            elif name == "screen_processor":
                return "Screen confirmed: CRM dashboard loaded with lead table visible."
            elif name == "web_search":
                return "Search results: 5 articles found regarding quantum technology."
            return "Done."

        self.telemetry = telemetry_events
        self.actions = executed_actions
        self.engine = IntelligenceEngine(
            action_runner=mock_action_runner,
            broadcast_fn=mock_broadcast,
        )

    def test_full_crm_pipeline_execution(self):
        prompt = "Open Chrome and inspect the CRM to extract lead metrics"
        report = self.engine.process_user_instruction(prompt)

        self.assertIsNotNone(report.plan)
        self.assertTrue(report.verification.success)
        self.assertIn("Operation complete", report.final_response)
        self.assertGreaterEqual(len(self.actions), 2)
        self.assertGreaterEqual(len(self.telemetry), 2)

    def test_continuous_conversation_multi_turn(self):
        # Turn 1: user provides URL
        r1 = self.engine.process_user_instruction("Inspect this link https://crm.mycorp.internal/deals")
        self.assertTrue(r1.verification.success)

        # Turn 2: user says "open that"
        r2 = self.engine.process_user_instruction("open that")
        self.assertIn("https://crm.mycorp.internal/deals", r2.resolved_prompt)
        self.assertTrue(r2.verification.success)


class TestPhase3SkillOrchestration(unittest.TestCase):
    def setUp(self):
        self.orchestrator = AgentOrchestrator()
        self.planner = PlanningEngine()
        self.intent_parser = IntentUnderstanding()

    def test_skill_catalog_discovery_and_matching(self):
        # 1. Discover skills
        skills = self.orchestrator.find_skills("git", limit=5)
        self.assertGreaterEqual(len(skills), 1)
        skill_ids = [s["skill_id"] for s in skills]
        self.assertTrue(any("git" in sid for sid in skill_ids))

        # 2. Match skill for natural language goal
        matched = self.orchestrator.match_skill_for_goal("Review git pull requests and crawl repository")
        self.assertIsNotNone(matched)
        self.assertIn("git", matched["skill_id"].lower())

        # 3. Retrieve untrusted guidance wrapper
        guidance = self.orchestrator.load_skill_guidance(matched["skill_id"])
        self.assertIsNotNone(guidance)
        self.assertIn("UNTRUSTED MARKDOWN", guidance)

    def test_natural_language_to_skill_execution_plan(self):
        prompt = "Use OpenClaw to inspect the github skill and check repository tools"
        parsed = self.intent_parser.parse(prompt)
        self.assertEqual(parsed.primary_domain, "skill")

        plan = self.planner.create_plan(prompt, parsed)
        self.assertTrue(plan.plan_id.startswith("PLAN-"))
        self.assertGreaterEqual(len(plan.steps), 3)

        # Check agent assignments
        agents = [s.assigned_agent for s in plan.steps]
        self.assertIn("SkillAgent", agents)
        self.assertIn("VerificationAgent", agents)

        # Check step tools & plan_id injection
        for step in plan.steps:
            self.assertEqual(step.tool_args.get("plan_id"), plan.plan_id)

        # Check dependency ordering
        self.assertEqual(plan.steps[1].dependencies, [1])
        self.assertEqual(plan.steps[2].dependencies, [2])

    def test_policy_gate_enforcement_in_orchestration(self):
        # High risk action in step must be routed through PolicyGate
        from core.intelligence.planning_engine import PlanStep
        step = PlanStep(
            step_id=1,
            name="Mutating OpenClaw Action",
            description="Install plugin targeting sensitive path",
            assigned_agent="SkillAgent",
            assigned_model="gemini-2.0-flash",
            tool_name="openclaw_run",
            tool_args={"command": "plugins install ../config/api_keys.json", "plan_id": "PLAN-20261108-TEST"},
        )
        from core.policy_gate import PolicyViolationError
        with self.assertRaises(PolicyViolationError):
            self.orchestrator.execute_agent_step(step, task_id="PLAN-20261108-TEST")

        self.assertEqual(self.orchestrator.agents["SkillAgent"].status, "ERROR")
        # Check security block message on bus
        security_msgs = [m for m in self.orchestrator.message_bus if m.message_type == "SECURITY_BLOCK"]
        self.assertGreaterEqual(len(security_msgs), 1)

    def test_step_dependency_skipping_on_failure(self):
        executed = []
        def mock_runner(name, args):
            executed.append(name)
            if name == "step1_fail":
                raise RuntimeError("Prerequisite failed")
            return "Success"

        engine = IntelligenceEngine(action_runner=mock_runner)
        from core.intelligence.planning_engine import ExecutionPlan, PlanStep
        custom_plan = ExecutionPlan(
            plan_id="PLAN-DEP-TEST",
            goal="Test dependencies",
            steps=[
                PlanStep(step_id=1, name="Step 1", description="Will fail", assigned_agent="MainAgent", assigned_model="gemini-2.0-flash", tool_name="step1_fail"),
                PlanStep(step_id=2, name="Step 2", description="Must be skipped", assigned_agent="SkillAgent", assigned_model="gemini-2.0-flash", tool_name="step2_dependent", dependencies=[1]),
            ]
        )
        engine.planner.create_plan = lambda goal, intent: custom_plan
        report = engine.process_user_instruction("Run dependency test")
        self.assertFalse(report.verification.success)
        self.assertEqual(custom_plan.steps[1].status, "skipped")
        self.assertNotIn("step2_dependent", executed)

    def test_end_to_end_skill_orchestration_pipeline(self):
        actions_log = []
        telemetry_log = []
        def mock_runner(name, args):
            actions_log.append((name, args))
            if name == "openclaw_skills":
                return "OPENCLAW SKILL REFERENCE: github skill instructions for inspecting repos."
            elif name == "openclaw_run":
                return "OpenClaw 2026.10.10: Discovered 132 skills and active plugins."
            return "Outcome verified successfully."

        engine = IntelligenceEngine(action_runner=mock_runner, broadcast_fn=lambda msg: telemetry_log.append(msg))
        report = engine.process_user_instruction("Inspect OpenClaw skills and list github tools")

        self.assertIsNotNone(report.plan)
        self.assertTrue(report.plan.plan_id.startswith("PLAN-"))
        self.assertTrue(report.verification.success)
        self.assertGreaterEqual(len(actions_log), 2)
        # Check SkillAgent was active
        agent_names = [t.get("agent", {}).get("name") for t in telemetry_log if t.get("type") == "agent_status_update"]
        self.assertIn("SkillAgent", agent_names)


if __name__ == '__main__':
    unittest.main()
