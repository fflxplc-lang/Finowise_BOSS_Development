"""
tests/test_greeting_protocol.py — greetings stay greetings; market data stays requested.

Verifies:
  1. A casual greeting produces no tool call anywhere in the pipeline.
  2. mutual_fund_market is reachable only from an explicit financial ask.
  3. The system prompt no longer instructs a market call on startup, and does
     instruct greeting-only behaviour.
  4. Reasoning parts are never shown as the assistant's reply.
"""
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.intelligence.engine import IntelligenceEngine
from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine

GREETINGS = ["Hello", "Hi", "Hey", "Good morning", "Good evening", "Namaste",
             "Hello Boss!", "hey boss", "hi there", "Good morning Boss!"]

FINANCIAL = ["give me mutual fund report", "market update", "nifty status",
             "show me sensex", "SIP returns batao", "Check HDFC midcap NAV",
             "What is nifty 50 doing today?", "bank nifty kaise hai",
             "Hello, what is the market update?"]

NOT_FINANCIAL = ["market research on competitors", "open the market page",
                 "what is index in python", "search for mutual fund regulations",
                 "How do I reset my password?", "open the stock market website in chrome"]


class TestIntentGreetingGate(unittest.TestCase):
    def setUp(self):
        self.intent = IntentUnderstanding()

    def test_greetings_route_to_no_tool(self):
        for text in GREETINGS:
            parsed = self.intent.parse(text)
            self.assertTrue(parsed.is_greeting, text)
            self.assertEqual(parsed.action_type, "greeting", text)
            self.assertNotIn("tool", parsed.target_entities, text)
            self.assertNotEqual(parsed.primary_domain, "finance", text)

    def test_financial_asks_reach_mutual_fund_market(self):
        for text in FINANCIAL:
            parsed = self.intent.parse(text)
            self.assertEqual(parsed.primary_domain, "finance", text)
            self.assertEqual(parsed.target_entities.get("tool"), "mutual_fund_market", text)
            self.assertFalse(parsed.is_greeting, text)

    def test_topic_or_verb_alone_is_not_enough(self):
        for text in NOT_FINANCIAL:
            parsed = self.intent.parse(text)
            self.assertNotEqual(parsed.target_entities.get("tool"), "mutual_fund_market", text)

    def test_greeting_flag_serialises(self):
        self.assertIn("is_greeting", self.intent.parse("Hi").to_dict())


class TestPlanHasNoToolOnGreeting(unittest.TestCase):
    def setUp(self):
        self.planner = PlanningEngine()
        self.intent = IntentUnderstanding()

    def test_greeting_plan_is_empty(self):
        for text in GREETINGS:
            plan = self.planner.create_plan(text, self.intent.parse(text))
            self.assertEqual(len(plan.steps), 0, text)

    def test_finance_plan_calls_the_market_tool_once(self):
        prompt = "give me mutual fund report"
        plan = self.planner.create_plan(prompt, self.intent.parse(prompt))
        tools = [s.tool_name for s in plan.steps]
        self.assertEqual(tools.count("mutual_fund_market"), 1, tools)
        self.assertTrue(all(s.tool_args.get("plan_id") for s in plan.steps))


class TestEngineEndToEnd(unittest.TestCase):
    def _engine(self):
        self.calls = []
        return IntelligenceEngine(action_runner=lambda n, a: self.calls.append(n) or "ok")

    def test_greeting_triggers_zero_tool_calls(self):
        for text in GREETINGS:
            engine = self._engine()
            report = engine.process_user_instruction(text)
            self.assertEqual(self.calls, [], f"{text} called {self.calls}")
            self.assertEqual(len(report.plan.steps), 0, text)
            self.assertIn("Riya online", report.final_response, text)
            self.assertNotIn("How can I help", report.final_response, text)
            self.assertNotIn("mutual_fund_market", report.final_response, text)

    def test_financial_ask_still_executes(self):
        engine = self._engine()
        report = engine.process_user_instruction("give me mutual fund report")
        self.assertIn("mutual_fund_market", self.calls)
        self.assertGreaterEqual(len(report.plan.steps), 1)


class TestSystemPromptRules(unittest.TestCase):
    def setUp(self):
        self.prompt = (PROJECT_ROOT / "core" / "prompt.txt").read_text(encoding="utf-8")

    def test_market_rule_has_no_startup_trigger(self):
        rule = self.prompt.split("[LIVE MUTUAL FUND & STOCK MARKET REPORT]")[1]
        rule = rule.split("[", 1)[0]
        self.assertNotIn("or on startup", rule.lower())
        self.assertIn("NEVER call mutual_fund_market otherwise", rule)

    def test_greeting_protocol_present(self):
        self.assertIn("[GREETING PROTOCOL]", self.prompt)
        block = self.prompt.split("[GREETING PROTOCOL]")[1].split("\n\n[", 1)[0]
        self.assertIn("ONE short line", block)
        self.assertIn("Call NO tools", block)
        self.assertIn("market", block.lower())
        self.assertIn("NEVER ask what Boss needs", block)

    def test_no_chatbot_phrases_survive_anywhere(self):
        # The banned list may name a phrase; it must not appear as an
        # instruction or a sample reply outside that list.
        prompt = self.prompt
        banned_block = prompt.split("[BANNED CHATBOT PATTERNS")[1].split("[VOICE DELIVERY]")[0]
        outside = prompt.replace(banned_block, "")
        for phrase in ("How can I help you today?", "Kaise help karoon",
                       "Sure Boss!", "I'd be happy to help"):
            self.assertNotIn(phrase, outside, phrase)

    def test_jarvis_register_is_declared(self):
        self.assertIn("J.A.R.V.I.S.", self.prompt)
        self.assertIn("[VOICE DELIVERY]", self.prompt)
        self.assertIn("chatbot", self.prompt.lower())


class TestNoHardcodedChatbotGreetings(unittest.TestCase):
    def test_engine_greeting_is_not_an_offer_of_help(self):
        from core.intelligence.engine import IntelligenceEngine
        engine = IntelligenceEngine(action_runner=lambda n, a: "ok")
        report = engine.process_user_instruction("Hi")
        self.assertNotIn("How can I help", report.final_response)
        self.assertNotIn("?", report.final_response)

    def test_startup_briefing_demands_no_help_offer(self):
        src = (PROJECT_ROOT / "main.py").read_text(encoding="utf-8")
        start = src.index("async def _send_startup_briefing")
        end = src.index("# ── Session memory", start)
        body = src[start:end]
        self.assertNotIn("kya madad kar sakti", body)
        self.assertIn("do NOT offer help", body)


class TestStartupBriefingIsGreetingOnly(unittest.TestCase):
    """The launch handler must not fetch or speak market data."""

    def setUp(self):
        self.src = (PROJECT_ROOT / "main.py").read_text(encoding="utf-8")
        start = self.src.index("async def _send_startup_briefing")
        end = self.src.index("# ── Session memory", start)
        self.body = self.src[start:end]

    def test_no_market_fetch_in_briefing(self):
        self.assertNotIn("fetch_live_mutual_fund_report", self.body)
        self.assertNotIn("market_future", self.body)
        self.assertNotIn("LIVE MUTUAL FUND & MARKET REPORT", self.body)

    def test_no_second_briefing_turn(self):
        self.assertNotIn("_deliver_market_report", self.body)
        self.assertEqual(self.body.count("send_client_content"), 1)

    def test_greeting_forbids_market_mention(self):
        self.assertIn("Do not mention the market", self.body)


class TestThoughtPartsAreNotSpoken(unittest.TestCase):
    def test_voice_transcript_skips_thought_parts(self):
        src = (PROJECT_ROOT / "main.py").read_text(encoding="utf-8")
        marker = 'if hasattr(sc, "model_turn")'
        block = src[src.index(marker):]
        block = block[:block.index("if sc.input_transcription")]
        self.assertIn('getattr(p, "thought", False)', block)

    def test_gemini_text_drops_reasoning_parts(self):
        from core import gemini

        thought = MagicMock(thought=True, text="**Greeting and Market Update** plan...")
        answer = MagicMock(thought=False, text="Hello Boss! How can I help you today?")
        resp = MagicMock(candidates=[MagicMock(content=MagicMock(parts=[thought, answer]))],
                         text="**Greeting and Market Update** plan...Hello Boss!")
        with patch.object(gemini, "call", return_value=resp):
            out = gemini.text("hi")
        self.assertEqual(out, "Hello Boss! How can I help you today?")
        self.assertNotIn("Greeting and Market Update", out)

    def test_gemini_text_falls_back_when_every_part_is_thought(self):
        from core import gemini

        thought = MagicMock(thought=True, text="only reasoning")
        resp = MagicMock(candidates=[MagicMock(content=MagicMock(parts=[thought]))],
                         text="only reasoning")
        with patch.object(gemini, "call", return_value=resp):
            self.assertEqual(gemini.text("hi"), "only reasoning")


if __name__ == "__main__":
    unittest.main()
