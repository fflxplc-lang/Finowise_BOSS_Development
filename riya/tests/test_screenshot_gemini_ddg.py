"""
tests/test_screenshot_gemini_ddg.py — Real & deterministic verification for:
1. Screenshot command routing, capture (scale='css'), existing open (no recapture),
   Windows viewer launch & honest headless reporting, path traversal & cross-user isolation.
2. Gemini provider reliability: 503/504 bounded retry, 429 quota cooldown, 404 unsupported
   cooldown, empty Live recovery & fallback, all-models-cooling no retry storm, honest diagnostics.
3. DuckDuckGo search failure handling: genuine no-results classification, transient retry,
   rate-limit/block handling, duplicate query suppression, no news->text->text loops,
   structured logging without leaking query text.
"""
from __future__ import annotations

import http.server
import os
import shutil
import socketserver
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from actions import playwright_mcp_tool as pw_tool
from actions import web_search
from core import gemini
from core.intelligence.intent_understanding import IntentUnderstanding
from core.mcp_client import (
    close_playwright_mcp_client,
    get_playwright_user_dirs,
    is_playwright_mcp_installed,
)

# Minimal valid 1x1 PNG bytes
_VALID_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00"
    b"\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82"
)


class _DummyHTTPHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<!doctype html><html><head><title>Shot Test</title></head><body><h1>RIYA Shot OK</h1></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


@pytest.fixture(scope="module")
def local_page_url():
    srv = socketserver.TCPServer(("127.0.0.1", 0), _DummyHTTPHandler)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.shutdown()
        srv.server_close()


@pytest.fixture(autouse=True)
def reset_state():
    gemini.clear_cooldowns()
    web_search.clear_ddg_cache()
    with web_search._quota_lock:
        web_search._quota_blocked_until = 0.0
    yield
    gemini.clear_cooldowns()
    web_search.clear_ddg_cache()


@pytest.fixture(scope="module", autouse=True)
def cleanup_test_user_dirs():
    uids = (9101, 9102)
    yield
    for uid in uids:
        close_playwright_mcp_client(uid)
        for base in (ROOT / "memory" / "browser_profiles", ROOT / "memory" / "browser_artifacts"):
            target = base / f"u_{uid}"
            if target.exists():
                shutil.rmtree(target, ignore_errors=True)


# ══════════════════════════════════════════════════════════════════════════════
# 1. SCREENSHOT ROUTING, VIEWER & MULTI-USER ISOLATION (10 tests)
# ══════════════════════════════════════════════════════════════════════════════


class TestScreenshotRoutingAndDisplay:
    def test_01_intent_routing_english_hinglish_kannada(self):
        iu = IntentUnderstanding()
        for cmd in ("Capture screenshot", "Take screenshot", "take a screenshot", "screenshot lo"):
            p = iu.parse(cmd)
            assert p.primary_domain == "screenshot", cmd
            assert p.action_type == "capture_screenshot", cmd
            assert p.target_entities.get("tool") == "playwright_mcp", cmd

        for cmd in (
            "Show me the screenshot",
            "Open screenshot",
            "Open last screenshot",
            "Show captured image",
            "Screenshot open karke dikhao",
            "Open karke dikhao",
            "last screenshot dikhao",
            "screenshot torisi",
        ):
            p = iu.parse(cmd)
            assert p.primary_domain == "screenshot", cmd
            assert p.action_type == "open_last_screenshot", cmd

        p_folder = iu.parse("Show screenshot folder")
        assert p_folder.primary_domain == "screenshot"
        assert p_folder.action_type == "open_screenshot_folder"

        p_vis = iu.parse("Browse karke dikhao https://example.com")
        assert p_vis.primary_domain == "browser"
        assert p_vis.action_type == "open_browser_visible"
        assert p_vis.target_entities.get("url") == "https://example.com"

    def test_02_capture_real_screenshot_and_verify_exists(self, local_page_url, monkeypatch):
        if not is_playwright_mcp_installed():
            pytest.skip("Playwright MCP not installed")
        monkeypatch.setenv("RIYA_PLAYWRIGHT_ALLOW_LOCALHOST", "true")
        uid = 9101
        nav = pw_tool.playwright_mcp({
            "action": "call_tool",
            "tool_name": "browser_navigate",
            "arguments": {"url": local_page_url},
            "_verified_owner_user_id": uid,
        })
        assert "RIYA Shot OK" in nav or "Shot Test" in nav
        res = pw_tool.capture_user_screenshot(uid, filename="real_shot_test.png")
        assert res["ok"] is True, res
        assert res["status"] == "SCREENSHOT_CAPTURED"
        p = Path(res["path"])
        assert p.is_file()
        assert p.stat().st_size > 100
        assert pw_tool._is_valid_image_file(p) is True

    def test_03_open_existing_screenshot_never_recaptures(self):
        uid = 9101
        _, art = get_playwright_user_dirs(uid)
        img = art / "existing_only.png"
        img.write_bytes(_VALID_PNG)
        with patch.object(pw_tool, "capture_user_screenshot") as mock_cap, \
             patch.object(pw_tool, "has_interactive_desktop", return_value=True), \
             patch("os.startfile", create=True) as mock_start:
            res = pw_tool.open_user_screenshot(uid, "existing_only.png")
            assert res["ok"] is True
            assert res["opened"] is True
            assert res["status"] == "VIEWER_OPENED"
            mock_cap.assert_not_called()
            mock_start.assert_called_once_with(str(img.resolve()))

    def test_04_open_latest_screenshot_picks_newest(self):
        uid = 9101
        _, art = get_playwright_user_dirs(uid)
        older = art / "older.png"
        newer = art / "newer.png"
        older.write_bytes(_VALID_PNG)
        newer.write_bytes(_VALID_PNG)
        now = time.time()
        os.utime(older, (now - 120, now - 120))
        os.utime(newer, (now + 120, now + 120))
        with patch.object(pw_tool, "capture_user_screenshot") as mock_cap, \
             patch.object(pw_tool, "has_interactive_desktop", return_value=True), \
             patch("os.startfile", create=True) as mock_start:
            res = pw_tool.open_last_user_screenshot(uid)
            assert res["opened"] is True
            assert Path(res["path"]).name == "newer.png"
            mock_cap.assert_not_called()
            mock_start.assert_called_once_with(str(newer.resolve()))

    def test_05_reject_missing_file(self):
        res = pw_tool.open_user_screenshot(9101, "does_not_exist_12345.png")
        assert res["ok"] is False
        assert res["opened"] is False
        assert res["status"] == "BLOCKED"

    def test_06_reject_path_traversal(self):
        res = pw_tool.open_user_screenshot(9101, "../../config/api_keys.json")
        assert res["ok"] is False
        assert res["opened"] is False
        assert res["status"] == "BLOCKED"

    def test_07_reject_other_users_screenshot(self):
        _, art_b = get_playwright_user_dirs(9102)
        secret_b = art_b / "user_b_private.png"
        secret_b.write_bytes(_VALID_PNG)
        res = pw_tool.open_user_screenshot(9101, str(secret_b))
        assert res["ok"] is False
        assert res["opened"] is False
        assert res["status"] == "BLOCKED"

    def test_08_windows_viewer_and_explorer_launch(self):
        uid = 9101
        _, art = get_playwright_user_dirs(uid)
        img = art / "viewer_check.png"
        img.write_bytes(_VALID_PNG)
        with patch.object(pw_tool, "has_interactive_desktop", return_value=True), \
             patch("os.startfile", create=True) as mock_start, \
             patch("subprocess.Popen") as mock_popen:
            mock_popen.return_value = SimpleNamespace(pid=4321, poll=lambda: None)
            out = pw_tool.playwright_mcp({
                "action": "open_screenshot",
                "filename": "viewer_check.png",
                "select_in_explorer": True,
                "_verified_owner_user_id": uid,
            })
            assert "[STATUS: VIEWER_OPENED]" in out
            mock_start.assert_called_once()
            assert mock_popen.called

    def test_09_headless_environment_reports_honestly(self, monkeypatch):
        uid = 9101
        _, art = get_playwright_user_dirs(uid)
        img = art / "headless_only.png"
        img.write_bytes(_VALID_PNG)
        monkeypatch.setenv("RIYA_FORCE_HEADLESS", "true")
        res = pw_tool.open_user_screenshot(uid, "headless_only.png")
        assert res["opened"] is False
        assert res["desktop_available"] is False
        assert res["status"] == "HEADLESS_SAVED_ONLY"
        vis = pw_tool.open_visible_browser(uid, url="https://example.com")
        assert vis["ok"] is False
        assert vis["visible"] is False
        assert vis["status"] == "DESKTOP_UNAVAILABLE"

    def test_10_screenshot_chat_route_skips_websearch_and_gemini(self, tmp_path):
        from dashboard.integration import session_adapter as sa_mod
        uid = 9101
        _, art = get_playwright_user_dirs(uid)
        img = art / "chat_route_test.png"
        img.write_bytes(_VALID_PNG)
        adapter = sa_mod.get_integration_adapter()

        sid = None
        try:
            with patch.object(pw_tool, "has_interactive_desktop", return_value=True), \
                 patch("os.startfile", create=True), \
                 patch.object(web_search, "_ddg_news") as mock_news, \
                 patch.object(web_search, "_ddg_search") as mock_text, \
                 patch.object(gemini, "call_with_tools") as mock_gem:
                resp = adapter.send_chat_message(
                    message="Screenshot open karke dikhao",
                    username="boss",
                    role="Admin",
                    user_id=uid,
                )
                sid = resp["session"]["session_id"]
                assert resp["engine_used"] == "playwright_mcp_local"
                assert "[STATUS: VIEWER_OPENED]" in resp["assistant_message"]["content"]
                assert resp["assistant_message"]["metadata"]["web_search_invoked"] is False
                assert resp["assistant_message"]["metadata"]["gemini_invoked"] is False
                mock_news.assert_not_called()
                mock_text.assert_not_called()
                mock_gem.assert_not_called()
        finally:
            if sid:
                try:
                    adapter.delete_chat_session(sid, username="boss", role="Admin")
                except Exception:
                    pass


# ══════════════════════════════════════════════════════════════════════════════
# 2. GEMINI PROVIDER RELIABILITY (9 tests)
# ══════════════════════════════════════════════════════════════════════════════


class _FakeAPIError(Exception):
    def __init__(self, msg: str, code: int | None = None, status: str = "", headers: dict | None = None):
        super().__init__(msg)
        self.code = code
        self.status = status
        self.headers = headers or {}


class TestGeminiReliability:
    def _mock_client_returning(self, side_effects: list):
        cl = MagicMock()
        cl.models.generate_content.side_effect = side_effects
        return cl

    def test_01_503_bounded_retry_then_succeed(self):
        fake_resp = SimpleNamespace(text="recovered after 503")
        cl = self._mock_client_returning([
            _FakeAPIError("503 UNAVAILABLE", code=503, status="UNAVAILABLE"),
            _FakeAPIError("503 UNAVAILABLE", code=503, status="UNAVAILABLE"),
            fake_resp,
        ])
        with patch.object(gemini, "client", return_value=cl), \
             patch("time.sleep") as mock_sleep:
            out = gemini.call("hi", tier="gemini-test-503", key="fake-test-key")
            assert out is fake_resp
            assert cl.models.generate_content.call_count == 3
            assert mock_sleep.call_count == 2
            diag = gemini.get_last_call_diagnostics()
            assert diag["selected_model"] == "gemini-test-503"
            assert diag["provider_status"] == "DEGRADED"

    def test_02_504_bounded_retry_then_cooldown(self):
        cl = self._mock_client_returning([
            _FakeAPIError("504 DEADLINE_EXCEEDED", code=504, status="DEADLINE_EXCEEDED"),
            _FakeAPIError("504 DEADLINE_EXCEEDED", code=504, status="DEADLINE_EXCEEDED"),
        ])
        with patch.object(gemini, "client", return_value=cl), \
             patch("time.sleep"):
            out = gemini.call("hi", tier="gemini-test-504", key="fake-test-key")
            assert out is None
            assert gemini._cooling("gemini-test-504") is True

    def test_03_quota_429_cools_without_retry(self):
        cl = self._mock_client_returning([
            _FakeAPIError("429 RESOURCE_EXHAUSTED retry in 120s", code=429, status="RESOURCE_EXHAUSTED"),
            SimpleNamespace(text="fallback ok"),
        ])
        with patch.object(gemini, "client", return_value=cl), \
             patch.dict(gemini._LADDERS, {gemini.FAST: ("m-quota", "m-ok")}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out.text == "fallback ok"
            assert cl.models.generate_content.call_count == 2
            cd = gemini.get_cooldown_status()
            assert "m-quota" in cd
            assert cd["m-quota"]["reason"] == gemini.ERR_QUOTA_429

    def test_04_unsupported_404_long_cooldown(self):
        cl = self._mock_client_returning([
            _FakeAPIError("404 NOT_FOUND model is not supported", code=404, status="NOT_FOUND"),
            SimpleNamespace(text="next ok"),
        ])
        with patch.object(gemini, "client", return_value=cl), \
             patch.dict(gemini._LADDERS, {gemini.FAST: ("m-404", "m-ok")}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out.text == "next ok"
            cd = gemini.get_cooldown_status()
            assert cd["m-404"]["reason"] == gemini.ERR_UNSUPPORTED_404
            assert cd["m-404"]["remaining_seconds"] > 3000

    def test_05_empty_live_single_recovery_then_fallback(self):
        live_calls = {"n": 0}

        def fake_live(*a, **kw):
            live_calls["n"] += 1
            return None

        cl = self._mock_client_returning([SimpleNamespace(text="rest fallback")])
        with patch.object(gemini, "_live_call", side_effect=fake_live), \
             patch.object(gemini, "client", return_value=cl), \
             patch("time.sleep"), \
             patch.dict(gemini._LADDERS, {gemini.FAST: (gemini.LIVE, "m-rest")}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out.text == "rest fallback"
            assert live_calls["n"] == 2  # initial + single controlled recovery retry
            assert gemini._cooling(gemini.LIVE) is True

    def test_06_model_fallback_skips_cooling_model(self):
        gemini._cool("m-bad", 300, reason=gemini.ERR_QUOTA_429)
        cl = self._mock_client_returning([SimpleNamespace(text="direct good")])
        with patch.object(gemini, "client", return_value=cl), \
             patch.dict(gemini._LADDERS, {gemini.FAST: ("m-bad", "m-good")}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out.text == "direct good"
            called_models = [c.kwargs["model"] for c in cl.models.generate_content.call_args_list]
            assert called_models == ["m-good"]

    def test_07_all_models_cooling_does_not_retry_storm(self):
        gemini._cool("m-1", 120, reason=gemini.ERR_UNAVAILABLE_503)
        gemini._cool("m-2", 120, reason=gemini.ERR_QUOTA_429)
        cl = MagicMock()
        with patch.object(gemini, "client", return_value=cl), \
             patch.dict(gemini._LADDERS, {gemini.FAST: ("m-1", "m-2")}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out is None
            cl.models.generate_content.assert_not_called()
            diag = gemini.get_last_call_diagnostics()
            assert diag["provider_status"] == "COOLDOWN"

    def test_08_all_models_failed_honest_unavailable_status(self):
        cl = self._mock_client_returning([
            _FakeAPIError("429 RESOURCE_EXHAUSTED", code=429, status="RESOURCE_EXHAUSTED"),
            _FakeAPIError("404 NOT_FOUND", code=404, status="NOT_FOUND"),
        ])
        with patch.object(gemini, "client", return_value=cl), \
             patch.dict(gemini._LADDERS, {gemini.FAST: ("m-a", "m-b")}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out is None
            diag = gemini.get_last_call_diagnostics()
            assert diag["provider_status"] == "UNAVAILABLE"
            assert diag["selected_model"] == ""
            assert len(diag["fallback_attempts"]) == 2

    def test_09_live_status_on_clean_first_attempt(self):
        cl = self._mock_client_returning([SimpleNamespace(text="clean ok")])
        with patch.object(gemini, "client", return_value=cl), \
             patch.dict(gemini._LADDERS, {gemini.FAST: ("m-clean",)}):
            out = gemini.call("hi", tier=gemini.FAST, key="fake-test-key")
            assert out.text == "clean ok"
            diag = gemini.get_last_call_diagnostics()
            assert diag["provider_status"] == "LIVE"
            assert diag["selected_model"] == "m-clean"
            assert diag["fallback_attempts"] == []


# ══════════════════════════════════════════════════════════════════════════════
# 3. DUCKDUCKGO FAILURE HANDLING (8 tests)
# ══════════════════════════════════════════════════════════════════════════════


class _FakeDDGS:
    def __init__(self, news_fn=None, text_fn=None):
        self._news_fn = news_fn
        self._text_fn = text_fn

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def news(self, query, max_results=8):
        return self._news_fn(query, max_results)

    def text(self, query, max_results=6):
        return self._text_fn(query, max_results)


class TestDuckDuckGoFailureHandling:
    def test_01_genuine_no_results_classified_and_cached(self):
        calls = {"n": 0}

        def no_res(q, m):
            calls["n"] += 1
            raise RuntimeError("No results found.")

        with patch.object(web_search, "_get_ddgs", return_value=lambda: _FakeDDGS(text_fn=no_res)):
            assert web_search._ddg_search("obscure xyzzy query 123") == []
            assert web_search.get_last_ddg_meta()["status"] == "no_results"
            assert calls["n"] == 1
            # Duplicate identical query must be suppressed by negative cache
            assert web_search._ddg_search("obscure xyzzy query 123") == []
            assert web_search.get_last_ddg_meta()["cached"] is True
            assert calls["n"] == 1

    def test_02_transient_timeout_retries_once_then_succeeds(self):
        calls = {"n": 0}

        def flaky(q, m):
            calls["n"] += 1
            if calls["n"] == 1:
                raise TimeoutError("request timed out")
            return [{"title": "Hit", "body": "Snippet", "href": "https://example.com"}]

        with patch.object(web_search, "_get_ddgs", return_value=lambda: _FakeDDGS(text_fn=flaky)), \
             patch("time.sleep"):
            hits = web_search._ddg_search("flaky network test")
            assert len(hits) == 1
            assert calls["n"] == 2
            assert web_search.get_last_ddg_meta()["retries"] == 1
            assert web_search.get_last_ddg_meta()["status"] == "ok"

    def test_03_rate_limiting_not_retried_and_no_text_loop(self):
        calls = {"news": 0, "text": 0}

        def rl_news(q, m):
            calls["news"] += 1
            raise RuntimeError("403 Ratelimit")

        def text_fn(q, m):
            calls["text"] += 1
            return []

        with patch.object(web_search, "_get_ddgs", return_value=lambda: _FakeDDGS(news_fn=rl_news, text_fn=text_fn)):
            assert web_search._ddg_news("market news test") == []
            assert calls["news"] == 1
            assert calls["text"] == 0  # must NOT cascade into text search on rate limit
            assert web_search.get_last_ddg_meta()["status"] == "rate_limited"

    def test_04_bounded_retries_on_persistent_connection_error(self):
        calls = {"n": 0}

        def fail_conn(q, m):
            calls["n"] += 1
            raise ConnectionError("connection reset by peer")

        with patch.object(web_search, "_get_ddgs", return_value=lambda: _FakeDDGS(text_fn=fail_conn)), \
             patch("time.sleep"):
            assert web_search._ddg_search("conn fail test") == []
            assert calls["n"] == 2  # initial + 1 bounded retry
            assert web_search.get_last_ddg_meta()["status"] == "connection_error"

    def test_05_session_adapter_does_not_repeat_text_search_after_news_fallback(self):
        from dashboard.integration import session_adapter as sa_mod
        adapter = sa_mod.get_integration_adapter()
        calls = {"news": 0, "text": 0}

        def news_empty(q, m):
            calls["news"] += 1
            raise RuntimeError("No results found.")

        def text_empty(q, m):
            calls["text"] += 1
            raise RuntimeError("No results found.")

        with patch.object(web_search, "_get_ddgs", return_value=lambda: _FakeDDGS(news_fn=news_empty, text_fn=text_empty)):
            ctx = adapter._build_live_web_context("latest weather test xyz", [])
            assert ctx == ""
            assert calls["news"] == 1
            assert calls["text"] == 1  # NOT 2!

    def test_06_malformed_empty_query_rejected_cleanly(self):
        assert web_search._ddg_search("   ") == []
        assert web_search.get_last_ddg_meta()["status"] == "malformed_query"
        assert web_search._ddg_news("   ") == []
        assert web_search.get_last_ddg_meta()["status"] == "malformed_query"

    def test_07_news_falls_back_to_gemini_when_available(self):
        with patch.object(web_search, "_ddg_news", return_value=[]), \
             patch.object(web_search, "_gemini_search", return_value="1. Verified headline today from Gemini grounded search with enough length to pass."):
            out = web_search._news("tech headlines")
            assert "Verified headline today" in out

    def test_08_honest_no_news_message_and_redacted_query_id(self, capsys):
        secret_like = "private_user_query_token_98765"

        def no_res(q, m):
            raise RuntimeError("No results found.")

        with patch.object(web_search, "_get_ddgs", return_value=lambda: _FakeDDGS(news_fn=no_res, text_fn=no_res)), \
             patch.object(web_search, "_gemini_search", side_effect=RuntimeError("unavailable")):
            out = web_search._news(secret_like)
            assert out.startswith("No news found for:")
            captured = capsys.readouterr().out
            # Structured log uses hashed qid, NEVER raw query text
            assert secret_like not in captured
            assert "qid=" in captured
