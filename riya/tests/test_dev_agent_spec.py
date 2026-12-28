"""
tests/test_dev_agent_spec.py — dev_agent asks before it invents a domain.

Verifies:
  1. "make a model" with no purpose returns a clarifying question and builds
     nothing (no planner call, no files).
  2. A stated purpose builds normally.
  3. The question names the three things that decide the build.
  4. Progress printing survives a cp1252 console (the stall that killed a build).
  5. The prompt forbids inventing the domain.
"""
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import actions.dev_agent as da

VAGUE = ["make a model", "mujhe ek model banana hai", "i have to create model",
         "मुझे एक मॉडल बनाना है", "build a machine learning model",
         "ek ai model banani hai", "train a model for me"]

SPECIFIED = [
    "make a model to predict customer churn from CSV",
    "churn classifier on customers.csv",
    "spam detection model for emails",
    "train a regression model to forecast house prices",
    "model that classifies images of birds",
    "make a model, use any dataset you like",
]


class TestVagueGate(unittest.TestCase):
    def test_vague_requests_are_detected(self):
        for text in VAGUE:
            self.assertTrue(da._is_vague_model_request(text), text)

    def test_stated_requests_are_not_gated(self):
        for text in SPECIFIED:
            self.assertFalse(da._is_vague_model_request(text), text)

    def test_vague_request_returns_a_question_and_builds_nothing(self):
        for text in VAGUE:
            with patch.object(da, "_build_project") as build:
                out = da.dev_agent({"description": text})
            build.assert_not_called()
            self.assertIn("data", out, text)
            self.assertIn("predict", out, text)
            self.assertIn("classification", out, text)
            self.assertNotIn("Standard supervised", out, text)
            self.assertNotIn("breast", out.lower(), text)

    def test_spec_from_boss_unlocks_the_build(self):
        with patch.object(da, "_build_project", return_value="built") as build:
            out = da.dev_agent({"description": "mujhe ek model banana hai",
                                "spec": "churn CSV, classification, yes/no"})
        self.assertEqual(out, "built")
        sent = build.call_args.kwargs["description"]
        self.assertIn("churn CSV", sent)

    def test_specified_request_skips_the_gate(self):
        with patch.object(da, "_build_project", return_value="built"):
            self.assertEqual(
                da.dev_agent({"description": "spam detection model for emails"}),
                "built")

    def test_empty_description_asks_for_one(self):
        out = da.dev_agent({"description": ""})
        self.assertIn("kya banana hai", out)


class TestSaySurvivesCodePage(unittest.TestCase):
    def test_say_does_not_raise_when_stdout_cannot_encode(self):
        class Cp1252(io.StringIO):
            encoding = "cp1252"

            def write(self, s):
                s.encode("cp1252")   # raises like the real console
                return super().write(s)

        buf = Cp1252()
        with patch.object(sys, "stdout", buf):
            da._say("✅ Written: a.py (10 chars)")
        self.assertTrue(buf.getvalue().startswith("[DevAgent] "))

    def test_write_file_does_not_swallow_a_success_into_a_failure(self):
        src = (PROJECT_ROOT / "actions" / "dev_agent.py").read_text(encoding="utf-8")
        self.assertNotIn('print(f"[DevAgent]', src)
        self.assertIn("def _say(", src)


class TestPromptForbidsInventingDomain(unittest.TestCase):
    def setUp(self):
        self.prompt = (PROJECT_ROOT / "core" / "prompt.txt").read_text(encoding="utf-8")

    def test_domain_exception_stated(self):
        self.assertIn("never invent the DOMAIN", self.prompt)
        self.assertIn("breast cancer", self.prompt)
        self.assertIn("`spec`", self.prompt)

    def test_clear_code_requests_still_build(self):
        self.assertIn("build a Flask API", self.prompt)


if __name__ == "__main__":
    unittest.main()
