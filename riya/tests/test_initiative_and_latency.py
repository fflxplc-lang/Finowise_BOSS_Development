"""
tests/test_initiative_and_latency.py — build orders get a plan, voice replies get fast.

Verifies:
  1. "I have to create model" and friends route to coding, not research.
  2. Navigating to an existing site is still a browser action.
  3. The prompt orders a plan-first reply and bans "How can I help".
  4. Turn tuning is enabled with a short silence window, and proactive audio —
     the server-side "was that even for me?" judgement that delayed replies —
     is off.
"""
import json
import sys
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine

BUILD_ORDERS = [
    "I have to create model",
    "i need to build an app",
    "create a model for price prediction",
    "build me a website",
    "make an API",
    "create a new dashboard",
    "train a classifier",
    "mujhe ek model banana hai",
    "website banani hai",
    "app banao",
]

NOT_BUILD = [
    "open the website",
    "chrome kholo",
    "what is a model in machine learning",
    "market research on competitors",
    "Hello",
]


class TestBuildOrdersBecomePlans(unittest.TestCase):
    def setUp(self):
        self.intent = IntentUnderstanding()
        self.planner = PlanningEngine()

    def test_build_orders_route_to_coding(self):
        for text in BUILD_ORDERS:
            parsed = self.intent.parse(text)
            self.assertEqual(parsed.primary_domain, "coding", text)
            plan = self.planner.create_plan(text, parsed)
            self.assertTrue(plan.steps, text)
            self.assertEqual(plan.steps[0].tool_name, "code_helper", text)

    def test_build_orders_never_degrade_to_research(self):
        for text in BUILD_ORDERS:
            plan = self.planner.create_plan(text, self.intent.parse(text))
            tools = [s.tool_name for s in plan.steps]
            self.assertNotIn("web_search", tools, text)

    def test_non_build_requests_keep_their_route(self):
        self.assertEqual(self.intent.parse("open the website").primary_domain, "browser")
        self.assertEqual(self.intent.parse("chrome kholo").primary_domain, "browser")
        self.assertNotEqual(self.intent.parse("what is a model in machine learning").primary_domain,
                            "coding")
        self.assertEqual(self.intent.parse("Hello").primary_domain, "system")


class TestInitiativeRuleInPrompt(unittest.TestCase):
    def setUp(self):
        self.prompt = (PROJECT_ROOT / "core" / "prompt.txt").read_text(encoding="utf-8")

    def test_initiative_block_present(self):
        self.assertIn("[INITIATIVE — PLAN FIRST, ASK ONLY WHAT BLOCKS WORK]", self.prompt)
        block = self.prompt.split("[INITIATIVE")[1].split("\n\n[", 1)[0]
        self.assertIn("NEVER reply", block)
        self.assertIn("Then begin executing the first step in the SAME turn", block)

    def test_generic_advice_is_forbidden(self):
        block = self.prompt.split("[INITIATIVE")[1].split("\n\n[", 1)[0]
        self.assertIn("NEVER answer a build request with generic advice", block)


class TestLatencyConfig(unittest.TestCase):
    def setUp(self):
        self.cfg = json.loads(
            (PROJECT_ROOT / "config" / "api_keys.json").read_text(encoding="utf-8"))

    def test_proactive_audio_off(self):
        # Proactive audio makes the server judge whether each utterance is for
        # the assistant, which is what delayed the first word of a reply.
        self.assertFalse(self.cfg.get("proactive_audio", True))

    def test_turn_tuning_enabled_and_short(self):
        tuning = self.cfg.get("turn_tuning") or {}
        self.assertTrue(tuning.get("enabled"))
        self.assertLessEqual(int(tuning.get("silence_ms", 9999)), 500)

    def test_api_key_survives_config_edits(self):
        self.assertGreater(len(str(self.cfg.get("gemini_api_key", ""))), 15)


if __name__ == "__main__":
    unittest.main()
