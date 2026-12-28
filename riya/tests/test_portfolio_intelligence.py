"""
tests/test_portfolio_intelligence.py — Complete 15-Test Verification Suite
for Honest Personal Portfolio Intelligence, Tool Routing & Multi-User Isolation.

Note: Mock providers are used ONLY inside isolated unit tests to test real-data
analysis paths. Production code registers zero fake/sample portfolio holdings.
"""
from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from actions import mutual_fund_market as mf_mod
from actions import portfolio_intelligence as pi_mod
from actions import web_search as ws_mod
from core import gemini
from core.intelligence.intent_understanding import IntentUnderstanding
from dashboard.integration import session_adapter as sa_mod


@pytest.fixture(autouse=True)
def clean_providers():
    pi_mod.clear_portfolio_providers()
    yield
    pi_mod.clear_portfolio_providers()


def _fresh_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _stale_iso() -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=72)).isoformat()


# ── 1–4. No-data, Personal Portfolio vs General Market Intent & Follow-up ────


def test_01_no_portfolio_provider_connected():
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_NOT_CONNECTED
    assert snap["connected"] is False
    assert snap["is_live"] is False
    assert "i don't have your portfolio data" in snap["message"].lower()


def test_02_what_is_in_my_portfolio_chat_route_no_market_substitution():
    iu = IntentUnderstanding()
    for prompt in (
        "What is in my portfolio?",
        "abi portfolio me kya kya he kya karnahe",
        "Abhi portfolio mein kya hai?",
        "Mere stocks aur mutual funds dikhao",
        "Which SIPs am I running?",
        "What should I do with my portfolio?",
    ):
        p = iu.parse(prompt)
        assert p.primary_domain == "personal_portfolio", prompt
        assert p.target_entities.get("tool") == "portfolio_check", prompt

    adapter = sa_mod.get_integration_adapter()
    sid = None
    try:
        with patch.object(mf_mod, "fetch_live_mutual_fund_report") as mock_mf, \
             patch.object(ws_mod, "_ddg_news") as mock_ddg, \
             patch.object(gemini, "call_with_tools") as mock_gem:
            res = adapter.send_chat_message(
                message="abi portfolio me kya kya he kya karnahe",
                username="boss",
                role="Admin",
                user_id=1,
            )
            sid = res["session"]["session_id"]
            assert res["engine_used"] == "portfolio_intelligence"
            assert res["status"] == "DEGRADED"
            content = res["assistant_message"]["content"].lower()
            assert "i don't have your portfolio data" in content
            assert "nifty" not in content
            assert "sensex" not in content
            assert res["assistant_message"]["metadata"]["public_market_substituted"] is False
            mock_mf.assert_not_called()
            mock_ddg.assert_not_called()
            mock_gem.assert_not_called()
    finally:
        if sid:
            adapter.delete_chat_session(sid, "boss", "Admin")


def test_03_saari_check_karo_followup_never_returns_generic_funds():
    adapter = sa_mod.get_integration_adapter()
    sid = None
    try:
        with patch.object(mf_mod, "fetch_live_mutual_fund_report") as mock_mf, \
             patch.object(ws_mod, "_ddg_news") as mock_ddg, \
             patch.object(gemini, "call_with_tools") as mock_gem:
            r1 = adapter.send_chat_message(
                message="Abhi portfolio mein kya hai?",
                username="boss",
                role="Admin",
                user_id=1,
            )
            sid = r1["session"]["session_id"]
            r2 = adapter.send_chat_message(
                message="saari check karo",
                session_id=sid,
                username="boss",
                role="Admin",
                user_id=1,
            )
            assert r2["engine_used"] == "portfolio_intelligence"
            assert r2["status"] == "DEGRADED"
            txt = r2["assistant_message"]["content"].lower()
            assert "cannot check all your personal holdings" in txt
            assert "i don't have your portfolio data" in txt
            assert "sbi bluechip" not in txt
            assert "nifty 50" not in txt
            mock_mf.assert_not_called()
            mock_ddg.assert_not_called()
            mock_gem.assert_not_called()
    finally:
        if sid:
            adapter.delete_chat_session(sid, "boss", "Admin")


def test_04_general_market_intent_uses_market_tool():
    iu = IntentUnderstanding()
    for prompt in (
        "How is NIFTY performing?",
        "Show today's market",
        "What is the NAV of SBI Bluechip mutual fund?",
        "Give me Sensex update",
    ):
        p = iu.parse(prompt)
        assert p.primary_domain == "finance", prompt
        assert p.target_entities.get("tool") == "mutual_fund_market", prompt


# ── 5–10. Connected Provider States (Mocks strictly in test scope) ───────────


def test_05_portfolio_connected_with_real_holdings_mocked():
    pi_mod.register_portfolio_provider("mock_broker", lambda uid: {
        "owner_user_id": uid,
        "source": "mock_authorized_broker",
        "last_updated": _fresh_iso(),
        "stocks": [
            {"company": "TCS", "symbol": "TCS", "quantity": 10, "avg_price": 3500, "current_price": 4000},
        ],
        "mutual_funds": [
            {"scheme_name": "Test Index Fund", "plan": "Direct", "option": "Growth", "units": 100, "nav": 50, "nav_date": "2026-12-20", "invested_value": 4000},
        ],
        "sips": [
            {"fund_name": "Test Index Fund", "amount": 5000, "frequency": "monthly", "next_installment_date": "2027-01-05", "status": "active"},
        ],
    })
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_DATA_RETRIEVED
    assert snap["connected"] is True
    assert snap["is_live"] is True
    assert snap["source"] == "mock_authorized_broker"
    assert "TCS" in snap["message"]
    assert "Test Index Fund" in snap["message"]


def test_06_empty_connected_portfolio_distinct_from_not_connected():
    pi_mod.register_portfolio_provider("mock_empty", lambda uid: {
        "owner_user_id": uid,
        "source": "mock_empty_broker",
        "last_updated": _fresh_iso(),
        "stocks": [],
        "mutual_funds": [],
        "sips": [],
    })
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_NO_HOLDINGS
    assert snap["connected"] is True
    assert snap["is_live"] is True
    assert "zero holdings" in snap["message"].lower()


def test_07_partial_portfolio_flags_missing_fields():
    pi_mod.register_portfolio_provider("mock_partial", lambda uid: {
        "owner_user_id": uid,
        "source": "mock_partial_broker",
        "last_updated": _fresh_iso(),
        "stocks": [
            {"company": "INFY", "symbol": "INFY", "quantity": 5, "avg_price": None, "current_price": 1800},
        ],
    })
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_PARTIAL_DATA
    assert snap["analysis"]["summary"]["total_invested_value"] is None
    assert snap["analysis"]["summary"]["unrealized_pnl"] is None
    assert "stock:INFY:avg_price" in snap["analysis"]["missing_fields"]


def test_08_stale_portfolio_data_never_marked_live():
    pi_mod.register_portfolio_provider("mock_stale", lambda uid: {
        "owner_user_id": uid,
        "source": "mock_stale_broker",
        "last_updated": _stale_iso(),
        "stocks": [
            {"company": "HDFCBANK", "symbol": "HDFCBANK", "quantity": 2, "avg_price": 1500, "current_price": 1600},
        ],
    })
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_STALE_DATA
    assert snap["is_live"] is False
    assert "STALE" in snap["message"]


def test_09_provider_unavailable_timeout():
    def _timeout(_uid):
        raise TimeoutError("broker timeout")
    pi_mod.register_portfolio_provider("mock_timeout", _timeout)
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_PROVIDER_UNAVAILABLE
    assert snap["is_live"] is False
    assert "i don't have your portfolio data" in snap["message"].lower()


def test_10_tool_execution_failure_handled_honestly():
    def _boom(_uid):
        raise RuntimeError("500 internal broker failure")
    pi_mod.register_portfolio_provider("mock_boom", _boom)
    out = pi_mod.portfolio_check({"_verified_owner_user_id": 1})
    assert "STATUS: PROVIDER_ERROR" in out
    assert "i don't have your portfolio data" in out.lower()


# ── 11–12. Security & Multi-User Isolation ───────────────────────────────────


def test_11_user_identity_mismatch_blocked():
    pi_mod.register_portfolio_provider("mock_wrong_owner", lambda _uid: {
        "owner_user_id": 999,
        "source": "mock_broker",
        "last_updated": _fresh_iso(),
        "stocks": [{"company": "SECRET", "symbol": "SEC", "quantity": 1, "avg_price": 100, "current_price": 100}],
    })
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["status"] == pi_mod.STATUS_USER_MISMATCH
    assert snap["connected"] is False
    assert snap["analysis"] is None


def test_12_cross_user_portfolio_override_rejected():
    out = pi_mod.portfolio_check({"_verified_owner_user_id": 1, "owner_user_id": 2})
    assert "STATUS: USER_MISMATCH" in out
    assert "forbidden" in out.lower()


# ── 13–15. No Generic Substitution, No False LIVE, Exact P/L Math ────────────


def test_13_generic_mutual_funds_never_represented_as_personal_holdings():
    out = pi_mod.portfolio_check({"_verified_owner_user_id": 1, "is_check_all": True})
    low = out.lower()
    assert "i don't have your portfolio data" in low
    for generic in ("sbi bluechip", "hdfc top 100", "icici prudential", "parag parikh", "nippon india", "nifty 50", "sensex"):
        assert generic not in low


def test_14_no_false_live_status_when_not_connected():
    snap = pi_mod.get_portfolio_snapshot(owner_user_id=1)
    assert snap["is_live"] is False
    assert snap["status"] == pi_mod.STATUS_NOT_CONNECTED
    assert "LIVE" not in snap["status"]


def test_15_correct_profit_loss_and_allocation_calculations():
    analysis = pi_mod.analyze_portfolio_holdings({
        "stocks": [
            {"company": "TCS", "symbol": "TCS", "quantity": 10, "avg_price": 3000, "current_price": 3600},
        ],
        "mutual_funds": [
            {"scheme_name": "MF A", "plan": "Direct", "option": "Growth", "units": 200, "nav": 120, "nav_date": "2026-12-20", "invested_value": 20000},
        ],
        "realized_pnl": 2500,
    })
    summ = analysis["summary"]
    assert summ["total_invested_value"] == 50000.0
    assert summ["current_portfolio_value"] == 60000.0
    assert summ["unrealized_pnl"] == 10000.0
    assert summ["unrealized_return_pct"] == 20.0
    assert summ["realized_pnl"] == 2500.0
    assert summ["asset_allocation"] == {"stocks_pct": 60.0, "mutual_funds_pct": 40.0}
    assert analysis["stocks"][0]["unrealized_pnl"] == 6000.0
    assert analysis["mutual_funds"][0]["unrealized_pnl"] == 4000.0
