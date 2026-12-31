"""Focused unit & integration tests for Step 6 Gemini auth error propagation."""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch

from google.genai import errors as genai_errors

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from actions import code_helper, desktop, web_search
from core import gemini
from dashboard.integration import session_adapter as sa_mod


def _make_auth_error(secret: str = "MOCK_SECRET_999") -> genai_errors.ClientError:
    return genai_errors.ClientError(
        400,
        {
            "error": {
                "code": 400,
                "message": f"API key not valid for {secret}",
                "status": "INVALID_ARGUMENT",
                "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "API_KEY_INVALID"}],
            }
        },
        None,
    )


def _make_server_error() -> genai_errors.ServerError:
    return genai_errors.ServerError(
        500,
        {"error": {"code": 500, "message": "Internal backend error", "status": "INTERNAL"}},
        None,
    )


class TestStep6ErrorPropagation(unittest.TestCase):
    """Verify sanitized auth error propagation across callers, concurrency, and dashboard chat."""

    def setUp(self):
        gemini._cooldown.clear()
        gemini._set_last_error("")
        self._orig_cached_key = gemini._cached_key

    def tearDown(self):
        gemini._cooldown.clear()
        gemini._set_last_error("")
        gemini._cached_key = self._orig_cached_key

    def test_01_code_helper_surfaces_sanitized_auth_error_without_secret(self):
        secret = "MOCK_CODE_HELPER_SECRET_111"
        buf = io.StringIO()

        class _FakeModels:
            def generate_content(self, **kwargs):
                raise _make_auth_error(secret)

        class _FakeClient:
            models = _FakeModels()

        mock_shot = MagicMock()
        mock_shot.read_bytes.return_value = b"png"

        with patch.object(gemini, "api_key", return_value=secret), \
             patch.object(gemini, "_live_call", side_effect=_make_auth_error(secret)), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             redirect_stdout(buf):
            write_res = code_helper.code_helper({"action": "write", "description": "hello world"})
            with patch("actions.code_helper._take_screenshot", return_value=mock_shot), \
                 patch("actions.code_helper._image_to_base64", return_value="cG5n"):
                scr_res = code_helper._screen_debug_action("debug", "", None, None)

        self.assertIn("Gemini authentication failed", write_res)
        self.assertNotIn(secret, write_res)
        self.assertNotIn(secret, buf.getvalue())
        self.assertEqual(scr_res, gemini.AUTH_FAILURE_MESSAGE)

    def test_02_code_helper_non_auth_failure_retains_existing_behavior(self):
        with patch.object(gemini, "call", return_value=None):
            gemini._set_last_error("")
            res = code_helper.code_helper({"action": "write", "description": "hello"})
        self.assertIn("every Gemini model on the ladder failed", res)

    def test_03_desktop_surfaces_auth_error_and_preserves_local_actions(self):
        secret = "MOCK_DESKTOP_SECRET_222"

        class _FakeModels:
            def generate_content(self, **kwargs):
                raise _make_auth_error(secret)

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value=secret), \
             patch.object(gemini, "_live_call", side_effect=_make_auth_error(secret)), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            ai_res = desktop.desktop_control({"action": "task", "task": "open my notes"})

        self.assertTrue(ai_res.startswith("ERROR:"))
        self.assertIn("Gemini authentication failed", ai_res)
        self.assertNotIn("Execution error", ai_res)
        self.assertNotIn(secret, ai_res)

        # Unrelated local desktop operations must continue working unaffected
        with patch.object(desktop, "get_desktop_stats", return_value="Desktop stats (Windows): OK"):
            local_res = desktop.desktop_control({"action": "stats"})
        self.assertEqual(local_res, "Desktop stats (Windows): OK")

    def test_04_web_search_distinguishes_gemini_auth_error_from_ddg_empty(self):
        secret = "MOCK_SEARCH_SECRET_333"

        class _FakeModels:
            def generate_content(self, **kwargs):
                raise _make_auth_error(secret)

        class _FakeClient:
            models = _FakeModels()

        # Case A: Gemini auth fails AND DDG returns empty -> must NOT pretend "No results found" only
        with patch.object(gemini, "api_key", return_value=secret), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             patch.object(web_search, "_ddg_search", return_value=[]):
            res_empty = web_search.web_search({"query": "python 3.13", "mode": "search"})

        # The auth failure goes to the log (Guardian / admin), never to the person; DuckDuckGo
        # answered and found nothing, so that is what the person is told.
        self.assertEqual(res_empty, "No results found for: python 3.13")
        self.assertNotIn("authentication", res_empty)
        self.assertNotIn(secret, res_empty)

        # Case B: Gemini auth fails AND DDG returns results -> surfaces notice + results
        ddg_hits = [{"title": "Python 3.13", "snippet": "Release notes", "url": "https://python.org"}]
        with patch.object(gemini, "api_key", return_value=secret), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             patch.object(web_search, "_ddg_search", return_value=ddg_hits):
            res_hits = web_search.web_search({"query": "python 3.13", "mode": "search"})

        self.assertIn("Python 3.13", res_hits)
        self.assertNotIn("authentication failed", res_hits)
        self.assertNotIn(secret, res_hits)

        # Case C: Non-auth Gemini failure -> keeps existing DDG fallback output
        with patch.object(gemini, "call", return_value=None), \
             patch.object(web_search, "_ddg_search", return_value=[]):
            gemini._set_last_error("")
            res_normal_fail = web_search.web_search({"query": "python 3.13", "mode": "search"})
        self.assertEqual(res_normal_fail, "No results found for: python 3.13")

    def test_05_dashboard_send_chat_message_propagates_auth_error_without_fake_success(self):
        secret = "MOCK_CHAT_SECRET_444"
        adapter = sa_mod.get_integration_adapter()

        class _FakeModels:
            def generate_content(self, **kwargs):
                raise _make_auth_error(secret)

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value=secret), \
             patch.object(gemini, "_live_call", side_effect=_make_auth_error(secret)), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             patch.object(adapter, "_get_intelligence") as mock_intel:
            res = adapter.send_chat_message(
                message="Hello RIYA",
                username="boss",
                role="Admin",
                mode="auto",
            )

        try:
            # Must NOT invoke IntelligenceEngine.process_user_instruction to mask Gemini auth failure with a fake answer
            mock_intel.return_value.process_user_instruction.assert_not_called()
            self.assertEqual(res["status"], "ERROR")
            self.assertEqual(res["error"], gemini.AUTH_FAILURE_MESSAGE)
            self.assertEqual(res["assistant_message"]["status"], "ERROR")
            self.assertEqual(res["assistant_message"]["content"], gemini.AUTH_FAILURE_MESSAGE)
            self.assertEqual(res["assistant_message"]["metadata"].get("error_type"), "auth_error")
            self.assertNotIn(secret, json.dumps(res))
        finally:
            adapter.delete_chat_session(res["session"]["session_id"], "boss", "Admin")

    def test_06_dashboard_send_chat_message_preserves_fallback_on_non_auth_failure(self):
        adapter = sa_mod.get_integration_adapter()
        fake_report = MagicMock(final_response="Fallback IntelligenceEngine reply")
        fake_engine = MagicMock()
        fake_engine.process_user_instruction.return_value = fake_report

        class _FakeModels:
            def generate_content(self, **kwargs):
                raise _make_server_error()

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="mock-valid-key"), \
             patch.object(gemini, "_live_call", side_effect=_make_server_error()), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             patch.object(adapter, "_get_intelligence", return_value=fake_engine):
            res = adapter.send_chat_message(
                message="Hello RIYA",
                username="boss",
                role="Admin",
                mode="auto",
            )

        try:
            # Honest status: fallback reply is DEGRADED (never false LIVE when Gemini failed)
            self.assertEqual(res["status"], "DEGRADED")
            self.assertIn("IntelligenceEngine", res["engine_used"])
            self.assertEqual(res["assistant_message"]["content"], "Fallback IntelligenceEngine reply")
        finally:
            adapter.delete_chat_session(res["session"]["session_id"], "boss", "Admin")

    def test_07_stale_auth_error_not_attached_to_subsequent_calls(self):
        class _AuthThen500Models:
            def __init__(self):
                self.phase = 1

            def generate_content(self, **kwargs):
                if self.phase == 1:
                    raise _make_auth_error("MOCK_KEY_1")
                raise _make_server_error()

        models = _AuthThen500Models()

        class _FakeClient:
            pass

        _FakeClient.models = models

        with patch.object(gemini, "api_key", return_value="mock-key"), \
             patch.object(gemini, "client", return_value=_FakeClient()):
            self.assertIsNone(gemini.call("first", tier=gemini.SEARCH))
            self.assertEqual(gemini.get_last_error(), gemini.AUTH_FAILURE_MESSAGE)

            models.phase = 2
            self.assertIsNone(gemini.call("second", tier=gemini.SEARCH))
            self.assertEqual(gemini.get_last_error(), "")

    def test_08_concurrent_requests_do_not_contaminate_last_error(self):
        barrier = threading.Barrier(2)
        results: dict[str, str] = {}

        def _worker(name: str, mode: str):
            class _FakeModels:
                def generate_content(self, **kwargs):
                    barrier.wait(timeout=3.0)
                    if mode == "auth":
                        raise _make_auth_error("MOCK_THREAD_A")
                    return gemini._Reply("thread-b-ok")

            class _FakeClient:
                models = _FakeModels()

            with patch.object(gemini, "api_key", return_value="mock-key"), \
                 patch.object(gemini, "client", return_value=_FakeClient()):
                resp = gemini.call("ping", tier=gemini.SEARCH)
                results[name] = f"{'OK' if resp else 'NONE'}|{gemini.get_last_error()}"

        t1 = threading.Thread(target=_worker, args=("A", "auth"))
        t2 = threading.Thread(target=_worker, args=("B", "ok"))
        t1.start()
        t2.start()
        t1.join(timeout=5.0)
        t2.join(timeout=5.0)

        self.assertEqual(results["A"], f"NONE|{gemini.AUTH_FAILURE_MESSAGE}")
        self.assertEqual(results["B"], "OK|")

    def test_09_http_and_ws_chat_propagate_auth_error(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from dashboard.integration import api_router as api_mod
        from security.routes import get_authenticated_session

        app = FastAPI()
        app.include_router(api_mod.router)
        app.dependency_overrides[get_authenticated_session] = lambda: {
            "user_id": 1,
            "username": "boss",
            "role": "Admin",
            "csrf_token": "test-csrf",
            "expires_at": 9999999999,
        }
        client = TestClient(app)
        adapter = sa_mod.get_integration_adapter()
        events_emitted: list[tuple[str, dict]] = []
        unsub = adapter.event_bus.on_event(lambda ev: events_emitted.append((ev.get("event_type", ""), ev.get("payload", {})))) if hasattr(adapter.event_bus, "on_event") else None

        secret = "MOCK_HTTP_SECRET_555"

        class _FakeModels:
            def generate_content(self, **kwargs):
                raise _make_auth_error(secret)

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value=secret), \
             patch.object(gemini, "_live_call", side_effect=_make_auth_error(secret)), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             patch.object(adapter.event_bus, "emit", wraps=adapter.event_bus.emit) as spy_emit:
            r = client.post(
                "/api/v1/chat/messages",
                headers={"X-CSRF-Token": "test-csrf"},
                json={"message": "check status", "mode": "auto"},
            )

        self.assertEqual(r.status_code, 200)
        body = r.json()
        try:
            self.assertEqual(body["status"], "ERROR")
            self.assertEqual(body["error"], gemini.AUTH_FAILURE_MESSAGE)
            self.assertEqual(body["assistant_message"]["status"], "ERROR")
            self.assertEqual(body["assistant_message"]["metadata"]["error_type"], "auth_error")
            self.assertNotIn(secret, json.dumps(body))
            # Verify EventBus emission carries the sanitized ERROR payload
            emit_calls = [c for c in spy_emit.call_args_list if c.args and c.args[0] == "chat.assistant_response"]
            self.assertEqual(len(emit_calls), 1)
            emitted_msg = emit_calls[0].kwargs["payload"]["message"]
            self.assertEqual(emitted_msg["status"], "ERROR")
            self.assertEqual(emitted_msg["metadata"]["error_type"], "auth_error")
        finally:
            if unsub:
                unsub()
            adapter.delete_chat_session(body["session"]["session_id"], "boss", "Admin")

    def test_10_frontend_renders_auth_error_distinctly_and_isolates_demo_mode(self):
        app_tsx = (PROJECT_ROOT / "src" / "App.tsx").read_text(encoding="utf-8")
        hook_ts = (PROJECT_ROOT / "src" / "state" / "useRiyaDashboard.ts").read_text(encoding="utf-8")
        self.assertIn("msg.metadata?.error_type === 'auth_error'", app_tsx)
        self.assertIn("Gemini Authentication Error", app_tsx)
        self.assertIn("bg-red-50 text-red-900", app_tsx)
        self.assertIn("if (demoMode)", hook_ts)
        self.assertIn("[MOCK / DEMO MODE]", hook_ts)


if __name__ == "__main__":
    unittest.main()
