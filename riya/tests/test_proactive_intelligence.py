"""
tests/test_proactive_intelligence.py — Complete Acceptance Suite for RIYA's
Universal Advanced Proactive Intelligence Engine.

Covers:
1-10. All 10 mandatory acceptance prompts across banking/stocks, mutual funds,
      personal portfolio honesty, coding, AI/tech, contextual follow-ups,
      autonomous bounded research, and troubleshooting.
11. Explicit short-answer override.
12. Bounded auto-research (Yahoo single-ticker quote + DDG dedup + timestamps + no generic index dump).
13. End-to-end `session_adapter.send_chat_message` prompt injection & metadata telemetry
    (verifies redundant `_build_live_web_context` is skipped when proactive research ran).
14. Response quality engine checks (depth, honesty, portfolio-leak detection).
15. Per-user opt-in `UserMonitorManager` isolation + non-ASCII slug safety + lifecycle.
16. FastAPI `/api/v1/monitors` auth (401), CSRF enforcement, and cross-user isolation.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from actions import mutual_fund_market as mf_mod
from actions import portfolio_intelligence as pi_mod
from actions import web_search as ws_mod
from core import gemini
from core.intelligence import proactive_research as pr_mod
from dashboard.integration import session_adapter as sa_mod


# ── 1–10. Ten Mandatory Acceptance Prompts ───────────────────────────────────


def test_01_hdfc_banking_deep_analysis():
    a = pr_mod.analyze_turn("HDFC banking ka pura jankari dedo")
    assert a.topic == "banking_stock"
    assert a.entity == "HDFC Bank"
    assert a.ticker == "HDFCBANK.NS"
    assert a.is_bank is True
    assert a.depth == "comprehensive"
    assert a.language_hint == "hinglish"
    assert a.needs_web_research is True
    assert 1 <= len(a.research_queries) <= 2
    assert any("HDFC Bank" in q and "NPA" in q for q in a.research_queries)

    block = pr_mod.build_proactive_prompt_block(a)
    assert "HDFC Bank" in block
    assert "HDFCBANK.NS" in block
    assert "NPA" in block
    assert "DO NOT substitute unrelated mutual fund NAVs" in block


def test_02_reliance_stock_analysis():
    a = pr_mod.analyze_turn("Reliance stock ka advanced analysis karo")
    assert a.topic == "banking_stock"
    assert a.entity == "Reliance Industries"
    assert a.ticker == "RELIANCE.NS"
    assert a.is_bank is False
    assert a.depth == "comprehensive"
    assert a.needs_web_research is True
    assert 1 <= len(a.research_queries) <= 2
    assert all("NPA" not in q for q in a.research_queries)
    assert any("quarterly results" in q.lower() for q in a.research_queries)


def test_03_mutual_fund_comparison():
    a = pr_mod.analyze_turn("Best mutual fund ka detailed comparison karo")
    assert a.topic == "mutual_fund"
    assert a.depth == "comprehensive"
    assert a.needs_web_research is True
    assert len(a.research_queries) == 1
    assert "AMFI" in a.research_queries[0]
    block = pr_mod.build_proactive_prompt_block(a)
    assert "NAV, NAV Date & Category Comparison Table" in block


def test_04_personal_portfolio_no_substitution():
    pi_mod.clear_portfolio_providers()
    a = pr_mod.analyze_turn("Mere portfolio me kya hai?")
    assert a.topic == "personal_portfolio"
    assert a.needs_web_research is False
    assert a.research_queries == []
    assert pr_mod.build_research_context(a) == ""

    adapter = sa_mod.get_integration_adapter()
    sid = None
    try:
        with patch.object(mf_mod, "fetch_live_mutual_fund_report") as mock_mf, \
             patch.object(ws_mod, "_ddg_news") as mock_ddg, \
             patch.object(gemini, "call_with_tools") as mock_gem:
            res = adapter.send_chat_message(
                message="Mere portfolio me kya hai?",
                username="boss",
                role="Admin",
                user_id=1,
            )
            sid = res["session"]["session_id"]
            assert res["engine_used"] == "portfolio_intelligence"
            txt = res["assistant_message"]["content"].lower()
            assert "i don't have your portfolio data" in txt
            assert "nifty" not in txt
            assert "sensex" not in txt
            mock_mf.assert_not_called()
            mock_ddg.assert_not_called()
            mock_gem.assert_not_called()
    finally:
        if sid:
            adapter.delete_chat_session(sid, "boss", "Admin")


def test_05_coding_calculator_request():
    a = pr_mod.analyze_turn("Advanced calculator program banao, run karo aur test karo")
    assert a.topic == "coding"
    assert a.depth == "comprehensive"
    assert a.needs_web_research is False
    assert a.research_queries == []
    block = pr_mod.build_proactive_prompt_block(a)
    assert "Complete Working Code" in block
    assert "NEVER fabricate pass results" in block
    assert "NPA" not in block


def test_06_ai_full_explanation_no_finance_template():
    a = pr_mod.analyze_turn("Artificial intelligence ka pura explanation do")
    assert a.topic == "ai_tech"
    assert a.depth == "comprehensive"
    assert len(a.research_queries) == 1
    block = pr_mod.build_proactive_prompt_block(a)
    assert "How It Works" in block
    assert "Advantages & Disadvantages" in block
    assert "NPA" not in block
    assert "NAV" not in block


def test_07_followup_advantages_disadvantages_after_ai():
    prior = [
        {"role": "assistant", "content": "AI stands for Artificial Intelligence..."},
        {"role": "user", "content": "Artificial intelligence ka pura explanation do"},
    ]
    a = pr_mod.analyze_turn("Is technology ke advantages aur disadvantages batao", prior_rows=prior)
    assert a.is_followup is True
    assert a.followup_kind == "pros_cons"
    assert a.topic == "ai_tech"
    assert "Artificial intelligence" in a.prior_subject
    assert len(a.research_queries) == 1
    assert "advantages disadvantages" in a.research_queries[0].lower()
    block = pr_mod.build_proactive_prompt_block(a)
    assert "Contextual Follow-Up Detected" in block
    assert "Do NOT ask Boss to repeat" in block


def test_08_contextual_followups_after_hdfc():
    prior = [
        {"role": "assistant", "content": "HDFC Bank is India's largest private sector bank..."},
        {"role": "user", "content": "HDFC Bank ka analysis karo"},
    ]
    a_more = pr_mod.analyze_turn("Aur kya important hai?", prior_rows=prior)
    assert a_more.is_followup is True
    assert a_more.followup_kind == "more_important"
    assert a_more.entity == "HDFC Bank"
    assert a_more.ticker == "HDFCBANK.NS"
    assert a_more.topic == "banking_stock"
    assert any("risks" in q.lower() for q in a_more.research_queries)

    a_drop = pr_mod.analyze_turn("Kyu gira?", prior_rows=prior)
    assert a_drop.is_followup is True
    assert a_drop.followup_kind == "why_drop"
    assert a_drop.entity == "HDFC Bank"
    assert any("fall reason" in q.lower() for q in a_drop.research_queries)

    a_fut = pr_mod.analyze_turn("Future kaisa hai?", prior_rows=prior)
    assert a_fut.is_followup is True
    assert a_fut.followup_kind == "outlook"
    assert a_fut.entity == "HDFC Bank"
    assert any("outlook" in q.lower() for q in a_fut.research_queries)

    a_all = pr_mod.analyze_turn("Sab check karo", prior_rows=prior)
    assert a_all.is_followup is True
    assert a_all.entity == "HDFC Bank"

    # Unlisted stock outside _KNOWN_TICKERS still receives bounded auto-research,
    # whereas broad index queries delegate to the live Yahoo/AMFI feed.
    a_unlisted = pr_mod.analyze_turn("Zomato stock ka analysis karo")
    assert a_unlisted.topic == "banking_stock"
    assert a_unlisted.entity == ""
    assert len(a_unlisted.research_queries) == 1
    assert "zomato" in a_unlisted.research_queries[0].lower()

    a_index = pr_mod.analyze_turn("How is Nifty performing?")
    assert a_index.research_queries == []

    # Real-world regression: standalone stock-drop query triggers movement queries with NSE India disambiguation
    a_rel_drop = pr_mod.analyze_turn("Why is Reliance stock falling today?")
    assert a_rel_drop.entity == "Reliance Industries"
    assert a_rel_drop.ticker == "RELIANCE.NS"
    assert any("fall reason" in q.lower() and "nse india" in q.lower() for q in a_rel_drop.research_queries)

    # Real-world regression: mutual fund comparison NEVER attaches AMC stock ticker (e.g. HDFCBANK.NS)
    a_mf_cmp = pr_mod.analyze_turn("Compare Parag Parikh Flexi Cap Direct Growth vs HDFC Mid Cap Direct Growth mutual funds")
    assert a_mf_cmp.topic == "mutual_fund"
    assert a_mf_cmp.entity == ""
    assert a_mf_cmp.ticker == ""


def test_09_latest_research_standalone_and_followup():
    a_standalone = pr_mod.analyze_turn("Latest information research karke batao")
    assert a_standalone.is_followup is False
    assert a_standalone.topic == "current_affairs"
    assert a_standalone.needs_web_research is True
    assert len(a_standalone.research_queries) == 1

    prior = [{"role": "user", "content": "HDFC Bank ka analysis karo"}]
    a_follow = pr_mod.analyze_turn("Latest information research karke batao", prior_rows=prior)
    assert a_follow.is_followup is True
    assert a_follow.followup_kind == "latest_research"
    assert a_follow.entity == "HDFC Bank"
    assert a_follow.topic == "banking_stock"
    assert any("HDFC Bank" in q and "2026" in q for q in a_follow.research_queries)


def test_10_troubleshooting_with_related_risks():
    a = pr_mod.analyze_turn("Is problem ko solve karo aur related risks bhi batao")
    assert a.topic == "troubleshooting"
    block = pr_mod.build_proactive_prompt_block(a)
    assert "Direct Root Cause Summary" in block
    assert "Related Risks, Dependencies & Side Effects" in block

    # Even when following a coding prompt, explicit troubleshooting stays troubleshooting
    prior = [{"role": "user", "content": "Python script run karo"}]
    a2 = pr_mod.analyze_turn("Is problem ko solve karo aur related risks bhi batao", prior_rows=prior)
    assert a2.topic == "troubleshooting"
    assert a2.is_followup is True


# ── 11–14. Short Override, Bounded Research, Session Wiring & Quality Engine ─


def test_11_explicit_short_answer_override():
    a = pr_mod.analyze_turn("Give me a short answer on what is artificial intelligence")
    assert a.depth == "short"
    assert a.topic == "ai_tech"
    block = pr_mod.build_proactive_prompt_block(a)
    assert "Requested Depth: SHORT" in block
    assert "Recommended Sections" not in block


def test_12_bounded_auto_research_single_ticker_and_dedup():
    a = pr_mod.analyze_turn("HDFC Bank ka pura jankari dedo")
    fake_quote = json.dumps({
        "chart": {
            "result": [{
                "meta": {
                    "regularMarketPrice": 1750.50,
                    "chartPreviousClose": 1720.00,
                    "currency": "INR",
                }
            }]
        }
    }).encode("utf-8")

    fake_resp = MagicMock()
    fake_resp.read.return_value = fake_quote
    fake_resp.__enter__.return_value = fake_resp
    fake_resp.__exit__.return_value = False

    fake_hits = [
        {"title": "HDFC Bank Q3", "snippet": "Deposits grew 14% YoY", "url": "https://example.com/hdfc-q3"},
        {"title": "Duplicate Hit", "snippet": "Same URL", "url": "https://example.com/hdfc-q3"},
        {"title": "HDFC Bank Asset Quality", "snippet": "GNPA stable", "url": "https://example.com/hdfc-npa"},
    ]
    with patch("urllib.request.urlopen", return_value=fake_resp) as mock_url, \
         patch.object(ws_mod, "_ddg_news", return_value=fake_hits) as mock_ddg:
        ctx = pr_mod.build_research_context(a)

    assert mock_url.call_count == 1
    assert mock_ddg.call_count <= 2
    assert "HDFC Bank (HDFCBANK.NS): INR 1,750.50" in ctx
    assert "Source: Yahoo Finance v8 API" in ctx
    assert "UTC" in ctx
    assert "https://example.com/hdfc-q3" in ctx
    assert ctx.count("https://example.com/hdfc-q3") == 1  # deduplicated
    assert "https://example.com/hdfc-npa" in ctx
    assert "SBI Bluechip" not in ctx
    assert "SENSEX" not in ctx


def test_13_session_adapter_injects_proactive_context_and_skips_redundant_live_web():
    adapter = sa_mod.get_integration_adapter()
    sid = None
    captured: dict = {}

    def fake_call_with_tools(contents, **kwargs):
        captured["contents"] = str(contents)
        return {
            "text": (
                "HDFC Bank (HDFCBANK.NS) Analysis\n"
                "- Price: INR 1,750.50 (Source: Yahoo Finance v8 API, 2026-12-21 UTC)\n"
                "- Risks: NIM compression and credit growth vs deposit ratio.\n"
                "- Next steps: Monitor upcoming quarterly results and GNPA trajectory.\n"
                + ("Detailed business model and competitor context. " * 4)
            ),
            "model": "mock-gemini",
            "tool_trace": [],
            "input_tokens": 100,
            "output_tokens": 150,
        }

    try:
        with patch.object(gemini, "api_key", return_value="test-key-present"), \
             patch.object(gemini, "call_with_tools", side_effect=fake_call_with_tools), \
             patch.object(pr_mod, "_fetch_single_ticker_quote", return_value="Verified Quote — HDFC Bank (HDFCBANK.NS): INR 1,750.50 | Source: Yahoo Finance v8 API | Fetched: 2026-12-21 10:00 UTC"), \
             patch.object(ws_mod, "_ddg_news", return_value=[{"title": "HDFC News", "snippet": "Stable asset quality", "url": "https://example.com/hdfc"}]), \
             patch.object(sa_mod.IntegrationAdapter, "_build_live_web_context") as mock_legacy_web:
            res = adapter.send_chat_message(
                message="HDFC Bank ka pura jankari dedo",
                username="boss",
                role="Admin",
                user_id=1,
            )
            sid = res["session"]["session_id"]

        assert "PROACTIVE INTELLIGENCE DIRECTIVE" in captured["contents"]
        assert "HDFC Bank (HDFCBANK.NS): INR 1,750.50" in captured["contents"]
        assert "https://example.com/hdfc" in captured["contents"]
        mock_legacy_web.assert_not_called()

        meta = res["assistant_message"]["metadata"]["proactive"]
        assert meta["topic"] == "banking_stock"
        assert meta["depth"] == "comprehensive"
        assert meta["entity"] == "HDFC Bank"
        assert meta["auto_researched"] is True
        assert meta["quality_score"] == 10.0
    finally:
        if sid:
            adapter.delete_chat_session(sid, "boss", "Admin")


def test_14_verify_response_quality_checks():
    a_short = pr_mod.analyze_turn("Give me a short answer about Python")
    assert pr_mod.verify_response_quality(a_short, "Python is a high-level programming language.")["score"] == 10.0

    a_comp = pr_mod.analyze_turn("HDFC Bank ka analysis karo")
    weak = pr_mod.verify_response_quality(a_comp, "Good bank.")
    assert weak["checks"]["depth_appropriate"] is False
    assert weak["checks"]["honest_or_sourced"] is False
    assert weak["score"] < 10.0

    a_pf = pr_mod.analyze_turn("Mere portfolio me kya hai?")
    leaked = pr_mod.verify_response_quality(a_pf, "Top funds: SBI Bluechip and Nifty 50 index.")
    assert leaked["checks"]["no_generic_portfolio_leak"] is False


# ── 15–16. Opt-In Per-User Monitoring Isolation & FastAPI Endpoints ──────────


def test_15_user_monitor_manager_isolation_and_non_ascii_slugs(tmp_path: Path):
    mgr = pr_mod.UserMonitorManager(storage_dir=tmp_path / "monitors")
    r_a = mgr.add_monitor(101, "HDFC Bank", kind="market")
    r_b = mgr.add_monitor(202, "Infosys", kind="market")
    r_hi = mgr.add_monitor(101, "मेरा पोर्टफोलियो", kind="portfolio_alert")
    r_kn = mgr.add_monitor(101, "ನನ್ನ ಹೂಡಿಕೆ", kind="portfolio_alert")

    assert r_a["owner_user_id"] == 101
    assert r_b["owner_user_id"] == 202
    assert r_hi["slug"].startswith("m_")
    assert r_kn["slug"].startswith("m_")
    assert r_hi["slug"] != r_kn["slug"]

    # Strict cross-user isolation
    assert {m["slug"] for m in mgr.list_monitors(101)} == {r_a["slug"], r_hi["slug"], r_kn["slug"]}
    assert {m["slug"] for m in mgr.list_monitors(202)} == {r_b["slug"]}
    assert mgr.set_status(101, r_b["slug"], "paused") is None
    assert mgr.remove_monitor(101, r_b["slug"]) is False

    # Own lifecycle
    paused = mgr.set_status(101, r_a["slug"], "paused")
    assert paused and paused["status"] == "paused"
    resumed = mgr.set_status(101, r_a["slug"], "active")
    assert resumed and resumed["status"] == "active"
    assert mgr.remove_monitor(101, r_a["slug"]) is True
    assert mgr.remove_monitor(101, r_a["slug"]) is False

    with pytest.raises(ValueError):
        mgr.add_monitor(101, "   ")
    with pytest.raises(ValueError):
        mgr.add_monitor(101, "TCS", kind="invalid_kind")


def test_16_monitors_api_auth_csrf_and_cross_user_isolation(tmp_path: Path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from dashboard.integration import api_router as ar_mod

    test_mgr = pr_mod.UserMonitorManager(storage_dir=tmp_path / "api_monitors")
    app = FastAPI()
    app.include_router(ar_mod.router)

    # 1. Unauthenticated must fail closed (401)
    client = TestClient(app)
    assert client.get("/api/v1/monitors").status_code == 401
    assert client.post("/api/v1/monitors", json={"topic": "TCS"}).status_code == 401

    # 2. Real require_v1_permission(check_csrf=True) MUST reject missing/wrong CSRF token (403)
    active_session = {"user_id": 10, "role": "User", "csrf_token": "tok-a-123"}
    app.dependency_overrides[ar_mod.get_authenticated_session] = lambda: active_session

    with patch.object(pr_mod, "get_user_monitor_manager", return_value=test_mgr):
        assert client.post("/api/v1/monitors", json={"topic": "Reliance"}).status_code == 403
        assert client.post(
            "/api/v1/monitors",
            json={"topic": "Reliance"},
            headers={"X-CSRF-Token": "wrong-token"},
        ).status_code == 403

        r_add = client.post(
            "/api/v1/monitors",
            json={"topic": "Reliance", "kind": "market"},
            headers={"X-CSRF-Token": "tok-a-123"},
        )
        assert r_add.status_code == 200
        slug = r_add.json()["monitor"]["slug"]
        assert r_add.json()["monitor"]["owner_user_id"] == 10

        r_list_a = client.get("/api/v1/monitors")
        assert len(r_list_a.json()["monitors"]) == 1

        # 3. Switch authenticated user to User B (20)
        active_session.clear()
        active_session.update({"user_id": 20, "role": "User", "csrf_token": "tok-b-456"})

        assert client.get("/api/v1/monitors").json()["monitors"] == []
        assert client.post(
            f"/api/v1/monitors/{slug}/pause",
            headers={"X-CSRF-Token": "tok-b-456"},
        ).status_code == 404
        assert client.delete(
            f"/api/v1/monitors/{slug}",
            headers={"X-CSRF-Token": "tok-b-456"},
        ).status_code == 404
        app.dependency_overrides.clear()
