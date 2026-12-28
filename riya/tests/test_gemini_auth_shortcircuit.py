"""Focused unit tests for Gemini auth error classification and ladder short-circuit."""
from __future__ import annotations

import io
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from google.genai import errors as genai_errors

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core import gemini


def _make_client_error(code: int, message: str, status: str, reason: str | None = None) -> genai_errors.ClientError:
    details: dict = {
        "error": {
            "code": code,
            "message": message,
            "status": status,
        }
    }
    if reason:
        details["error"]["details"] = [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason}]
    return genai_errors.ClientError(code, details, None)


def _make_server_error(code: int, message: str, status: str = "INTERNAL") -> genai_errors.ServerError:
    return genai_errors.ServerError(
        code,
        {"error": {"code": code, "message": message, "status": status}},
        None,
    )


class TestGeminiAuthShortCircuit(unittest.TestCase):
    """Verify exact auth error detection and ladder short-circuit behavior."""

    def setUp(self):
        gemini._cooldown.clear()
        gemini._set_last_error("")

    def tearDown(self):
        gemini._cooldown.clear()
        gemini._set_last_error("")

    def test_1_invalid_api_key_message_stops_after_first_model(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                raise _make_client_error(
                    400,
                    "API key not valid. Please pass a valid API key.",
                    "INVALID_ARGUMENT",
                )

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-rejected-key-001"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertIsNone(res)
        self.assertEqual(calls, ["gemini-3.8-flash"])
        self.assertFalse(gemini._cooling("gemini-3.8-flash"))
        self.assertEqual(gemini.get_last_error(), gemini.AUTH_FAILURE_MESSAGE)

    def test_2_api_key_invalid_structured_reason_stops_ladder(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                raise _make_client_error(
                    400,
                    "Authentication rejected by gateway.",
                    "INVALID_ARGUMENT",
                    reason="API_KEY_INVALID",
                )

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-rejected-key-002"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertIsNone(res)
        self.assertEqual(calls, ["gemini-3.8-flash"])
        self.assertEqual(gemini.get_last_error(), gemini.AUTH_FAILURE_MESSAGE)

    def test_3_unrelated_http_400_invalid_argument_not_classified_as_auth_and_falls_back(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                if model == "gemini-3.8-flash":
                    raise _make_client_error(
                        400,
                        "Unable to submit request because thinking_budget is unsupported on this model.",
                        "INVALID_ARGUMENT",
                    )
                return gemini._Reply("recovered")

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-valid-key-003"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertIsNotNone(res)
        self.assertEqual(res.text, "recovered")
        self.assertEqual(calls, ["gemini-3.8-flash", "gemini-2.5-flash"])
        self.assertEqual(gemini.get_last_error(), "")

    def test_4_http_429_retains_retry_and_cooldown(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                if model == "gemini-3.8-flash":
                    raise _make_client_error(429, "Quota exceeded for metric.", "RESOURCE_EXHAUSTED")
                return gemini._Reply("ok-after-429")

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-valid-key-004"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertEqual(res.text, "ok-after-429")
        self.assertEqual(calls, ["gemini-3.8-flash", "gemini-2.5-flash"])
        self.assertTrue(gemini._cooling("gemini-3.8-flash"))

    def test_5_http_500_retains_fallback_behavior(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                if model == "gemini-3.8-flash":
                    raise _make_server_error(500, "Internal error encountered.")
                return gemini._Reply("ok-after-500")

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-valid-key-005"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertEqual(res.text, "ok-after-500")
        self.assertEqual(calls, ["gemini-3.8-flash", "gemini-2.5-flash"])
        self.assertFalse(gemini._cooling("gemini-3.8-flash"))

    def test_6_network_timeout_retains_fallback_behavior(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                if model == "gemini-3.8-flash":
                    raise TimeoutError("request timed out after 10s")
                return gemini._Reply("ok-after-timeout")

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-valid-key-006"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertEqual(res.text, "ok-after-timeout")
        # core/gemini.py performs 1 transient retry on 504 timeout before falling back to next model
        self.assertEqual(calls, ["gemini-3.8-flash", "gemini-3.8-flash", "gemini-2.5-flash"])

    def test_7_model_unavailable_404_retains_fallback_and_cooldown(self):
        calls: list[str] = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                if model == "gemini-3.8-flash":
                    raise _make_client_error(404, "models/gemini-3.8-flash is not found for API version v1beta", "NOT_FOUND")
                return gemini._Reply("ok-after-404")

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-valid-key-007"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertEqual(res.text, "ok-after-404")
        self.assertEqual(calls, ["gemini-3.8-flash", "gemini-2.5-flash"])
        self.assertTrue(gemini._cooling("gemini-3.8-flash"))

    def test_8_auth_error_logging_never_exposes_credential(self):
        secret_key = "MOCK_SECRET_CREDENTIAL_DO_NOT_LOG_999"
        buf = io.StringIO()

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                raise _make_client_error(
                    400,
                    f"API key not valid for {secret_key}",
                    "INVALID_ARGUMENT",
                    reason="API_KEY_INVALID",
                )

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value=secret_key), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             redirect_stdout(buf):
            res = gemini.call("hello", tier=gemini.SEARCH)

        self.assertIsNone(res)
        out = buf.getvalue()
        self.assertIn("Gemini authentication failed: API key rejected.", out)
        self.assertNotIn(secret_key, out)
        self.assertNotIn(secret_key, gemini.get_last_error())

    def test_9_fast_smart_and_search_ladders_all_short_circuit_on_auth_error(self):
        for tier, expected_first in (
            (gemini.FAST, gemini.LIVE),
            (gemini.SMART, gemini.LIVE),
            (gemini.SEARCH, "gemini-3.8-flash"),
        ):
            with self.subTest(tier=tier):
                attempts: list[str] = []

                def _fake_live(*args, **kwargs):
                    attempts.append(gemini.LIVE)
                    raise genai_errors.APIError(
                        1007,
                        {"message": "API key not valid. Please pass a valid API key."},
                        None,
                    )

                class _FakeModels:
                    def generate_content(self, model, contents, **kwargs):
                        attempts.append(model)
                        raise _make_client_error(
                            400,
                            "API key not valid. Please pass a valid API key.",
                            "INVALID_ARGUMENT",
                            reason="API_KEY_INVALID",
                        )

                class _FakeClient:
                    models = _FakeModels()

                with patch.object(gemini, "api_key", return_value="mock-bad-key-009"), \
                     patch.object(gemini, "_live_call", side_effect=_fake_live), \
                     patch.object(gemini, "client", return_value=_FakeClient()):
                    res = gemini.call("hello", tier=tier)

                self.assertIsNone(res)
                self.assertEqual(attempts, [expected_first])


if __name__ == "__main__":
    unittest.main()
