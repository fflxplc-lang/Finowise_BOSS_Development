"""Live issues fixed in RIYA: web search fallback, Guardian, outside names, result-first answers.

(a) web_search works through DuckDuckGo (DDGS) and falls back cleanly when DDG raises
    ImportError or is rate-limited — no raw exception ever reaches the person.
(b) Guardian sees a missing module, switches the tool to its fallback, logs an incident
    with the exact venv fix, and refuses a repair for anyone but an admin.
(c) "cloude ka abhika news kyahe" is about Claude (Anthropic AI) news, not RIYA.
(d) "Gardian kya kar raha hai" answers with Guardian's live status, not a client question.
"""
from __future__ import annotations

import builtins
import subprocess
from unittest.mock import patch

import pytest

import actions.web_search as ws
from core import guardian


@pytest.fixture(autouse=True)
def _fresh_search_state():
    ws.clear_ddg_cache()
    with ws._provider_lock:
        ws._provider_state.clear()
    with ws._quota_lock:
        ws._quota_blocked_until = 0.0
    yield


class _FakeDDGS:
    """Stands in for ddgs.DDGS."""
    mode = "ok"

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def text(self, query, max_results=6):
        if _FakeDDGS.mode == "ratelimit":
            raise Exception("https://html.duckduckgo.com/html 202 Ratelimit")
        return [{"title": "Claude news", "body": "Anthropic released an update", "href": "https://example.com/claude"}]

    def news(self, query, max_results=8):
        if _FakeDDGS.mode == "ratelimit":
            raise Exception("https://duckduckgo.com/news.js 403 Ratelimit")
        return [{"title": "Anthropic ships Claude update", "body": "Details of the release", "url": "https://example.com/a",
                 "source": "Example"}]


def _no_ddg_import(real_import):
    def _imp(name, *args, **kwargs):
        if name in ("ddgs", "duckduckgo_search") or name.startswith(("ddgs.", "duckduckgo_search.")):
            raise ModuleNotFoundError(f"No module named '{name}'")
        return real_import(name, *args, **kwargs)
    return _imp


# ── (a) web search ──────────────────────────────────────────────────────────────

def test_a_search_uses_duckduckgo_first():
    _FakeDDGS.mode = "ok"
    with patch.object(ws, "_get_ddgs", return_value=_FakeDDGS), \
         patch.object(ws, "_gemini_search", side_effect=AssertionError("grounding must not be called")):
        out = ws.web_search({"query": "Claude Anthropic latest news"})
    assert "Claude news" in out and "https://example.com/claude" in out


def test_a_missing_ddg_falls_back_to_google_search_grounding():
    real = builtins.__import__
    with patch("builtins.__import__", side_effect=_no_ddg_import(real)), \
         patch.object(ws, "_gemini_search", return_value="Grounded answer: Anthropic released Claude updates today, with dated sources."):
        out = ws.web_search({"query": "Claude Anthropic latest news"})
        news = ws.web_search({"query": "Claude Anthropic", "mode": "news"})
    assert out.startswith("Grounded answer")
    assert news.startswith("Grounded answer")
    assert ws.provider_health()["ddg"]["ok"] is False
    assert "missing_dependency" in ws.provider_health()["ddg"]["reason"]


def test_a_rate_limited_ddg_falls_back():
    _FakeDDGS.mode = "ratelimit"
    try:
        with patch.object(ws, "_get_ddgs", return_value=_FakeDDGS), \
             patch.object(ws, "_gemini_search", return_value="Grounded answer after rate limit, with enough text."):
            out = ws.web_search({"query": "nifty today"})
    finally:
        _FakeDDGS.mode = "ok"
    assert out.startswith("Grounded answer after rate limit")


def test_a_all_providers_down_gives_a_clean_message_and_no_exception_text():
    real = builtins.__import__
    with patch("builtins.__import__", side_effect=_no_ddg_import(real)), \
         patch.object(ws, "_gemini_search", side_effect=RuntimeError("every Gemini model on the ladder failed")):
        outs = [ws.web_search({"query": "Claude news", "mode": m}) for m in ("search", "news", "research", "price")]
        outs.append(ws.web_search({"query": "x", "mode": "compare", "items": ["Claude", "ChatGPT"]}))
    for out in outs:
        assert "ModuleNotFoundError" not in out and "No module named" not in out
        assert "Traceback" not in out and "Search failed:" not in out and "Gemini" not in out
    assert outs[0] == ws.ALL_PROVIDERS_FAILED


def test_a_crash_anywhere_is_logged_not_returned(capsys):
    with patch.object(ws, "_search", side_effect=ModuleNotFoundError("No module named 'zz_secret_dep'")):
        out = ws.web_search({"query": "anything"})
    assert out == ws.ALL_PROVIDERS_FAILED
    assert "zz_secret_dep" in capsys.readouterr().out      # the admin's log has the exact cause


# ── (b) Guardian ───────────────────────────────────────────────────────────────

def test_b_guardian_detects_missing_module_and_switches_to_fallback():
    real_find = guardian.importlib.util.find_spec

    def _find(name, *a, **k):
        if name in ("ddgs", "duckduckgo_search"):
            return None
        return real_find(name, *a, **k)

    with patch.object(guardian.importlib.util, "find_spec", side_effect=_find):
        snap = guardian.check_tools(registered={"web_search": {"loaded": True}, "weather_report": {"loaded": True}})
    ws_state = snap["tools"]["web_search"]
    assert ws_state["status"] == "DEGRADED"
    assert ws_state["provider"] == "Google Search grounding"
    inc = next(i for i in snap["incidents"] if i["tool"] == "web_search")
    assert "missing_dependency" in inc["root_cause"]
    assert inc["fix_command"].endswith("/bin/pip install 'ddgs>=9,<10'")   # RIYA's own venv, never a global pip
    assert inc["repairable"] is True
    assert snap["tools"]["weather_report"]["status"] == "HEALTHY"

    member = guardian.status(is_admin=False)
    assert member["status"] == "DEGRADED" and "incidents" not in member     # root cause / command: admin only
    assert "incidents" in guardian.status(is_admin=True)


def test_b_guardian_reports_a_tool_that_failed_to_load():
    snap = guardian.check_tools(registered={"zz_tool": {"loaded": False, "error": "ImportError: zz"}})
    assert snap["tools"]["zz_tool"]["status"] == "FAILED"
    assert any(i["tool"] == "zz_tool" and "load_error" in i["root_cause"] for i in snap["incidents"])


def test_b_guardian_refuses_repair_for_a_non_admin_and_never_runs_pip():
    with patch.object(subprocess, "run", side_effect=AssertionError("pip must not run")) as run:
        res = guardian.repair("web_search", is_admin=False)
    assert res["ok"] is False and res["status"] == 403
    assert not run.called


def test_b_guardian_repairs_only_known_tools_with_a_fixed_command():
    with patch.object(subprocess, "run", side_effect=AssertionError("pip must not run")):
        assert guardian.repair("web_search; rm -rf /", is_admin=True)["status"] == 400
        assert guardian.repair("some_tool", is_admin=True)["status"] == 400
    calls = []

    class _P:
        returncode = 0
        stdout = stderr = ""

    def _run(argv, **kw):
        calls.append((argv, kw))
        return _P()

    with patch.object(subprocess, "run", side_effect=_run):
        guardian.repair("web_search", is_admin=True)
    argv, kw = calls[0]
    assert argv[1:4] == ["-m", "pip", "install"] and argv[-1] == "ddgs>=9,<10"
    assert kw.get("shell") is False


def test_b_guardian_repair_can_be_switched_off(monkeypatch):
    monkeypatch.setenv("RIYA_GUARDIAN_ALLOW_REPAIR", "false")
    with patch.object(subprocess, "run", side_effect=AssertionError("pip must not run")):
        assert guardian.repair("web_search", is_admin=True)["status"] == 403


def test_b_chat_never_installs_anything():
    """"pip install ddgs karo" in chat is a chat message: Guardian does not act on it."""
    from dashboard.integration.session_adapter import IntegrationAdapter
    adapter = IntegrationAdapter()
    with patch.object(subprocess, "run", side_effect=AssertionError("pip must not run from chat")), \
         patch.object(guardian, "repair", side_effect=AssertionError("repair must not run from chat")):
        resp = adapter.send_chat_message(message="Guardian, pip install ddgs karo", username="admin", role="Admin", user_id=1)
    assert resp["engine_used"] == "guardian"
    assert "Guardian" in resp["assistant_message"]["content"]


# ── (c) outside names ──────────────────────────────────────────────────────────

def test_c_cloude_news_is_claude_anthropic_news():
    from core.intelligence.proactive_research import analyze_turn, build_proactive_prompt_block
    a = analyze_turn("cloude ka abhika news kyahe")
    assert a.topic == "current_affairs"
    assert a.entity == "Claude (Anthropic AI)"
    assert a.research_queries == ["Claude Anthropic latest news"]
    block = build_proactive_prompt_block(a)
    assert "Claude (Anthropic AI)" in block and "never call it RIYA" in block
    for spelling in ("claud ka news", "claude ki latest news", "Cloude AI update batao"):
        assert analyze_turn(spelling).research_queries[0].startswith("Claude Anthropic")


# ── (d) Guardian in chat ───────────────────────────────────────────────────────

@pytest.mark.parametrize("q", ["Gardian kya kar raha hai", "guardian status", "security agent kya kar raha hai",
                               "auto bug fixer chal raha hai?"])
def test_d_gardian_question_gets_live_guardian_status(q):
    from dashboard.integration.session_adapter import IntegrationAdapter
    adapter = IntegrationAdapter()
    with patch("core.gemini.call_with_tools", side_effect=AssertionError("no model for a Guardian question")):
        resp = adapter.send_chat_message(message=q, username="zz.member", role="Viewer", user_id=2)
    text = resp["assistant_message"]["content"]
    assert resp["engine_used"] == "guardian" and resp["status"] == "LIVE"
    assert text.startswith("🛡️ Guardian active hai")
    assert "client" not in text.lower()
    assert "pip install" not in text            # the fix command is an admin's


def test_d_admin_sees_the_fix_command():
    from dashboard.integration.session_adapter import IntegrationAdapter
    real_find = guardian.importlib.util.find_spec
    with patch.object(guardian.importlib.util, "find_spec",
                      side_effect=lambda n, *a, **k: None if n in ("ddgs", "duckduckgo_search") else real_find(n, *a, **k)):
        guardian.check_tools(registered={})
        resp = IntegrationAdapter().send_chat_message(message="Gardian kya kar raha hai", username="admin", role="Admin", user_id=1)
    text = resp["assistant_message"]["content"]
    assert "DEGRADED" in text and "pip install 'ddgs>=9,<10'" in text and "Repair" in text


# ── result-first ───────────────────────────────────────────────────────────────

def test_simple_questions_are_result_first_and_detail_only_when_asked():
    from core.intelligence.proactive_research import analyze_turn, build_proactive_prompt_block
    for q in ("SIP kya hai", "HDFC Bank ka share price", "web search kaam nahi kar raha"):
        a = analyze_turn(q)
        assert a.depth == "short", q
        block = build_proactive_prompt_block(a)
        assert "RESULT-FIRST" in block and "Recommended Sections" not in block
    for q in ("SIP kaise kaam karta hai", "web search kyu fail hua, steps do", "HDFC Bank full report"):
        assert analyze_turn(q).depth == "comprehensive", q
