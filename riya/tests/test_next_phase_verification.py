"""
tests/test_next_phase_verification.py — Comprehensive verification suite for:
  - 10 banking/stock comparisons -> FinanceAgent + banking_stock + multi-ticker quotes
  - 10 mutual fund comparisons -> FinanceAgent + mutual_fund
  - 10 live market questions -> FinanceAgent + finance domain
  - 10 memory recall questions -> MemoryAgent + recall_memory tool availability
  - 10 skills and plugin questions -> proper discovery & honest status
  - Indian Market MCP NaN/Infinity/None validation safety
  - MCP timeout and recovery (stdio client reconnect & fallback)
  - System Inventory TTL cache (before/after speed + live MCP refresh + invalidation)
  - Multi-user memory isolation (user A cannot read user B's saved preferences/goals)
  - Official NSE MCP licensing & compatibility metadata
"""
from __future__ import annotations

import math
import sys
import time
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import pytest

from core.intelligence.agent_orchestrator import AgentOrchestrator
from core.intelligence.chat_intelligence import discover_tools_and_skills, route_intent
from core.intelligence.context_and_memory import ContextAndMemoryEngine
from core.intelligence.integration_registry import get_integrations_registry
from core.intelligence.proactive_research import analyze_turn, build_research_context
from core.intelligence.recovery_engine import RecoveryEngine
from core.mcp_client import StdioMCPClient

MCP_SRC = Path(__file__).resolve().parents[1] / "indian-market-mcp" / "src"
if str(MCP_SRC) not in sys.path:
    sys.path.insert(0, str(MCP_SRC))

BANKING_STOCK_COMPARISONS = [
    "HDFC Bank vs ICICI Bank comparison",
    "Compare HDFC Bank and SBI latest share price",
    "ICICI Bank vs Axis Bank which is stronger?",
    "Kotak Bank vs HDFC Bank valuation comparison",
    "SBI vs ICICI Bank NPA and ROE comparison",
    "Compare Axis Bank and Kotak Mahindra Bank",
    "TCS vs Infosys comparison with latest prices",
    "Infosys vs Wipro vs HCL Tech comparison",
    "Reliance vs TCS market cap and price comparison",
    "Compare HDFC Bank vs ICICI Bank risks and strengths",
]

MUTUAL_FUND_COMPARISONS = [
    "Compare Parag Parikh Flexi Cap vs HDFC Flexi Cap Direct Growth",
    "SBI Bluechip vs ICICI Prudential Bluechip mutual fund comparison",
    "Compare Nippon India Small Cap vs Axis Small Cap Direct Growth",
    "HDFC Top 100 vs SBI Bluechip NAV comparison",
    "Compare UTI Nifty 50 Index Fund vs HDFC Index Fund Nifty 50",
    "Best flexi cap mutual fund comparison 2026",
    "Compare ELSS mutual funds Quant vs Mirae Asset",
    "Mid cap mutual fund comparison HDFC vs Kotak Direct Growth",
    "Compare direct vs regular mutual fund SIP returns",
    "Parag Parikh Flexi Cap vs Quant Flexi Cap risk comparison",
]

LIVE_MARKET_QUESTIONS = [
    "Aaj market kaisa hai?",
    "NIFTY 50 ka live status batao",
    "Bank Nifty today update and trend",
    "What is India VIX right now?",
    "Sensex aaj kitna upar ya niche hai?",
    "Show me today's NSE market summary",
    "Live market indices report dedo",
    "Nifty 50, Sensex aur Bank Nifty update",
    "Today's share market status and VIX",
    "Market kaisa chal raha hai aaj?",
]

MEMORY_RECALL_QUESTIONS = [
    "Maine apna investing focus kya bataya tha?",
    "What did I ask you to remember about my goals?",
    "Show my previous project decisions from memory",
    "Yaad hai maine pichli baar kya rule save kiya tha?",
    "Recall my preference for mutual funds",
    "What is saved in my memory about Nifty?",
    "Meri last time wali preference batao",
    "Check my memory for saved notes",
    "What goal did I save earlier?",
    "Retrieve my project context from memory",
]

SKILLS_PLUGIN_QUESTIONS = [
    "Check which OpenClaw skills are available for GitHub",
    "Show code review OpenClaw skill guidance",
    "Which Python plugins are enabled right now?",
    "What is the status of OpenClaw plugin manifests?",
    "List available OpenClaw skills for Slack",
    "Is the smart_notifications plugin working?",
    "Show native executable skills vs guidance-only skills",
    "Check which Agency Agents guides cover security",
    "Can you search OpenClaw skills for Docker?",
    "Show plugin status and manage_plugins safety policy",
]


@pytest.fixture(scope="module")
def orch() -> AgentOrchestrator:
    return AgentOrchestrator()


@pytest.mark.parametrize("prompt", BANKING_STOCK_COMPARISONS)
def test_10_banking_stock_comparisons_route_to_finance_agent(prompt: str, orch: AgentOrchestrator):
    analysis = analyze_turn(prompt)
    assert analysis.topic == "banking_stock", f"Expected banking_stock for {prompt!r}, got {analysis.topic}"
    assert len(analysis.entities) >= 2, f"Expected >=2 entities for {prompt!r}, got {analysis.entities}"
    info = route_intent(prompt, proactive_analysis=analysis)
    assert info["domain"] == "finance"
    agents = orch.route_agents_for_turn(info["domain"], topic=info["topic"], message=prompt)
    assert "FinanceAgent" in agents
    assert "ResearchAgent" in agents
    assert "VerificationAgent" in agents


def test_stock_comparison_fetches_both_real_quotes_and_urls():
    analysis = analyze_turn("HDFC Bank vs ICICI Bank comparison")
    calls = []

    def _fake_quote(ticker: str, label: str) -> str:
        calls.append((ticker, label))
        return f"Verified Quote — {label} ({ticker}): INR 1,000.00 | Source: Yahoo Finance v8 API (https://finance.yahoo.com/quote/{ticker}) | Fetched: 2026-12-23 05:30 UTC"

    with patch("core.intelligence.proactive_research._fetch_single_ticker_quote", side_effect=_fake_quote), \
         patch("actions.web_search._ddg_news", return_value=[]):
        ctx = build_research_context(analysis)

    tickers = {t for t, _ in calls}
    assert "HDFCBANK.NS" in tickers
    assert "ICICIBANK.NS" in tickers
    assert "https://finance.yahoo.com/quote/HDFCBANK.NS" in ctx
    assert "https://finance.yahoo.com/quote/ICICIBANK.NS" in ctx
    assert "UTC" in ctx


@pytest.mark.parametrize("prompt", MUTUAL_FUND_COMPARISONS)
def test_10_mutual_fund_comparisons_route_to_finance_agent(prompt: str, orch: AgentOrchestrator):
    analysis = analyze_turn(prompt)
    assert analysis.topic == "mutual_fund", f"Expected mutual_fund for {prompt!r}, got {analysis.topic}"
    # AMC names in MF comparisons must NEVER attach a single bank stock ticker
    assert analysis.ticker == ""
    info = route_intent(prompt, proactive_analysis=analysis)
    assert info["domain"] == "finance"
    agents = orch.route_agents_for_turn(info["domain"], topic=info["topic"], message=prompt)
    assert "FinanceAgent" in agents


@pytest.mark.parametrize("prompt", LIVE_MARKET_QUESTIONS)
def test_10_live_market_questions_route_to_finance_agent(prompt: str, orch: AgentOrchestrator):
    info = route_intent(prompt)
    assert info["domain"] == "finance", f"Expected finance for {prompt!r}, got {info['domain']}"
    agents = orch.route_agents_for_turn(info["domain"], topic=info["topic"], message=prompt)
    assert "FinanceAgent" in agents
    assert "VerificationAgent" in agents


@pytest.mark.parametrize("prompt", MEMORY_RECALL_QUESTIONS)
def test_10_memory_recall_questions_activate_memory_agent(prompt: str, orch: AgentOrchestrator):
    info = route_intent(prompt)
    agents = orch.route_agents_for_turn(info["domain"], topic=info["topic"], message=prompt)
    assert "MemoryAgent" in agents, f"Expected MemoryAgent for {prompt!r}, got {agents}"
    decls, _, _, _ = discover_tools_and_skills(prompt, info["domain"], info["topic"], [], orchestrator=orch)
    assert "recall_memory" in {d["name"] for d in decls}


@pytest.mark.parametrize("prompt", SKILLS_PLUGIN_QUESTIONS)
def test_10_skills_and_plugin_questions_discover_tools(prompt: str, orch: AgentOrchestrator):
    info = route_intent(prompt)
    fake_decls = [
        {"name": "openclaw_skills", "description": "OpenClaw catalog", "parameters": {"type": "OBJECT", "properties": {}}},
        {"name": "smart_notifications", "description": "Notifications plugin", "parameters": {"type": "OBJECT", "properties": {}}},
        {"name": "manage_plugins", "description": "Plugin manager", "parameters": {"type": "OBJECT", "properties": {}}},
        {"name": "native_knowledge", "description": "Native guides", "parameters": {"type": "OBJECT", "properties": {}}},
    ]
    decls, _, _, _ = discover_tools_and_skills(prompt, info["domain"], info["topic"], fake_decls, orchestrator=orch)
    names = {d["name"] for d in decls}
    assert bool(names & {"openclaw_skills", "smart_notifications", "manage_plugins", "system_inventory"})


def test_indian_market_mcp_nan_infinity_and_missing_values():
    from indian_market_mcp.models import HistoricalBar, IndexQuote, Quote, VIXData, safe_finite_decimal

    # Direct helper checks
    assert safe_finite_decimal(Decimal("NaN")) is None
    assert safe_finite_decimal(Decimal("Infinity")) is None
    assert safe_finite_decimal(Decimal("-Infinity")) is None
    assert safe_finite_decimal(float("nan")) is None
    assert safe_finite_decimal(float("inf")) is None
    assert safe_finite_decimal("NaN") is None
    assert safe_finite_decimal("-") is None
    assert safe_finite_decimal("") is None
    assert safe_finite_decimal(None) is None
    assert safe_finite_decimal("25,345.50") == Decimal("25345.50")
    assert safe_finite_decimal(13.37) == Decimal("13.37")

    now = datetime.now()
    # Must NOT raise Pydantic ValidationError when Yahoo sends NaN/Inf!
    iq = IndexQuote(
        symbol="NIFTY50",
        name="NIFTY 50",
        last_price=Decimal("25345.50"),
        change=Decimal("NaN"),
        change_percent=Decimal("NaN"),
        open_price=float("inf"),
        high_price=float("nan"),
        low_price="-inf",
        prev_close=Decimal("NaN"),
        pe_ratio="NaN",
        timestamp=now,
    )
    assert iq.last_price == Decimal("25345.50")  # valid data preserved!
    assert iq.change is None
    assert iq.change_percent is None
    assert iq.open_price is None
    assert iq.high_price is None
    assert iq.low_price is None
    assert iq.prev_close is None
    assert iq.pe_ratio is None

    q = Quote(symbol="HDFCBANK", last_price=float("nan"), change=Decimal("NaN"), change_percent=None, timestamp=now)
    assert q.last_price is None and q.change is None and q.change_percent is None

    vix = VIXData(value=Decimal("13.37"), change=Decimal("NaN"), change_percent=float("inf"), timestamp=now)
    assert vix.value == Decimal("13.37") and vix.change is None and vix.change_percent is None

    bar = HistoricalBar(timestamp=now, open=float("nan"), high=Decimal("100"), low=Decimal("90"), close=Decimal("95"), volume=1000)
    assert bar.open is None and bar.high == Decimal("100")


def test_mcp_timeout_and_recovery_strategy():
    # RecoveryEngine must propose fallback to mutual_fund_market on MCP timeout
    rec = RecoveryEngine()
    diag = rec.diagnose("MCP request 'initialize' timed out after 30.0s")
    assert diag.error_class == "TIMEOUT"
    assert diag.can_retry is True
    fb = rec.propose_fallback_strategy("indian_market_mcp", "MCP request 'initialize' timed out")
    assert fb["adaptive_action"] == "switch_tool"
    assert fb["alternate_tool"] == "mutual_fund_market"

    # StdioMCPClient with non-existent executable fails cleanly without crashing
    cli = StdioMCPClient(name="fake-timeout-test", command=["__nonexistent_mcp_bin__"], cwd=Path("."))
    ok = cli.connect(timeout_s=2.0)
    assert ok is False
    st = cli.status()
    assert st["connected"] is False
    assert st["last_error"]


def test_system_inventory_ttl_cache_speed_and_invalidation():
    from actions import self_introspection as si

    si.invalidate_inventory_cache()
    t0 = time.perf_counter()
    first = si._gather_inventory(force_refresh=True, ttl_s=30.0)
    cold_s = time.perf_counter() - t0
    assert first.get("cache_hit") is False

    t1 = time.perf_counter()
    second = si._gather_inventory(ttl_s=30.0)
    warm_s = time.perf_counter() - t1
    assert second.get("cache_hit") is True
    assert warm_s < cold_s
    assert warm_s < 0.2, f"Expected cached inventory <0.2s, got {warm_s:.3f}s"

    # Invalidation forces re-scan
    si.invalidate_inventory_cache()
    third = si._gather_inventory(ttl_s=30.0)
    assert third.get("cache_hit") is False


def test_multi_user_memory_isolation():
    mem = ContextAndMemoryEngine()
    key_a = "iso_test_pref_a"
    key_b = "iso_test_pref_b"
    uid_a, uid_b = 900001, 900002

    mem.record_memory("preference", key_a, "USER_A_SECRET_NIFTY_ONLY", owner_user_id=uid_a, session_id="sa")
    mem.record_memory("preference", key_b, "USER_B_SECRET_SMALLCAP_ONLY", owner_user_id=uid_b, session_id="sb")
    mem.record_memory("working", "active_note", "USER_A_WORKING_ONLY", owner_user_id=uid_a, session_id="sa")

    recalled_a = mem.recall_all_types(query="iso_test_pref", owner_user_id=uid_a, session_id="sa")
    recalled_b = mem.recall_all_types(query="iso_test_pref", owner_user_id=uid_b, session_id="sb")
    vals_a = [e["value"] for e in recalled_a["preference"]]
    vals_b = [e["value"] for e in recalled_b["preference"]]

    assert "USER_A_SECRET_NIFTY_ONLY" in vals_a
    assert "USER_B_SECRET_SMALLCAP_ONLY" not in vals_a
    assert "USER_B_SECRET_SMALLCAP_ONLY" in vals_b
    assert "USER_A_SECRET_NIFTY_ONLY" not in vals_b

    # Working memory also strictly isolated across users
    work_b = mem.recall_typed("working", owner_user_id=uid_b, session_id="sb")
    assert all("USER_A_WORKING_ONLY" not in e["value"] for e in work_b)

    # Cleanup test rows
    from memory.memory_manager import delete_memory_entry
    delete_memory_entry("preferences", key_a, owner_user_id=uid_a)
    delete_memory_entry("preferences", key_b, owner_user_id=uid_b)
    mem.clear_working_memory(owner_user_id=uid_a, session_id="sa")
    mem.clear_working_memory(owner_user_id=uid_b, session_id="sb")


def test_official_nse_mcp_evaluation_documented():
    reg = get_integrations_registry()
    by_id = {i["id"]: i for i in reg["integrations"]}
    assert "nse_official_cmmkt_mcp" in by_id
    assert "nse_official_bhavcopy_mcp" in by_id
    assert by_id["nse_official_cmmkt_mcp"]["status"] in ("EVALUATED_NOT_DEPLOYED", "READY_SECONDARY")
    assert by_id["nse_official_cmmkt_mcp"]["transport"] == "streamable-http"
    assert "Non-commercial" in by_id["nse_official_cmmkt_mcp"]["license_restriction"]
    # Existing indian_market_mcp preserved
    assert "indian_market_mcp" in by_id


def test_yahoo_httpx_index_and_equity_quote_handles_errors_and_nan():
    import subprocess
    mcp_py = Path(__file__).resolve().parents[1] / "indian-market-mcp" / ".venv" / "Scripts" / "python.exe"
    py_exe = str(mcp_py) if mcp_py.is_file() else sys.executable
    script = r"""
import asyncio, sys
from decimal import Decimal
from unittest.mock import AsyncMock, patch
sys.path.insert(0, r"src")
from indian_market_mcp.fetchers.yahoo import YahooFinanceFetcher
from indian_market_mcp.models import DataStatus

async def _run():
    fetcher = YahooFinanceFetcher()
    meta = {
        "longName": "NIFTY 50",
        "regularMarketPrice": 25357.5,
        "chartPreviousClose": float("nan"),
        "regularMarketOpen": float("inf"),
        "regularMarketDayHigh": 25470.0,
        "regularMarketDayLow": None,
        "fiftyTwoWeekHigh": "NaN",
    }
    ind = {"close": [25400.0, 25357.5], "open": [25410.0], "low": [25300.0]}
    with patch.object(fetcher, "_fetch_yahoo_chart_meta", new=AsyncMock(return_value=(meta, ind, None))):
        iq = await fetcher.get_index_quote("NIFTY50")
        assert iq.data_status == DataStatus.LIVE
        assert iq.last_price == Decimal("25357.5")
        assert iq.high_price == Decimal("25470.0")
        assert iq.year_high is None
        assert iq.prev_close == Decimal("25400.0")

    with patch.object(fetcher, "_fetch_yahoo_chart_meta", new=AsyncMock(return_value=(None, None, "HTTP 500"))):
        iq_err = await fetcher.get_index_quote("NIFTYIT")
        assert iq_err.data_status == DataStatus.UNAVAILABLE
        assert iq_err.last_price is None
        assert iq_err.change is None

    with patch.object(fetcher, "_fetch_yahoo_chart_meta", new=AsyncMock(return_value=(None, None, "Timeout"))):
        q_err = await fetcher.get_quote("HDFCBANK")
        assert q_err.data_status == DataStatus.UNAVAILABLE
        assert q_err.last_price is None
        assert q_err.change_percent is None

    print("HTTPX_MCP_TESTS_OK")

asyncio.run(_run())
"""
    mcp_dir = Path(__file__).resolve().parents[1] / "indian-market-mcp"
    proc = subprocess.run([py_exe, "-c", script], cwd=str(mcp_dir), capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, f"MCP venv test failed:\nSTDOUT: {proc.stdout}\nSTDERR: {proc.stderr}"
    assert "HTTPX_MCP_TESTS_OK" in proc.stdout


def test_yahoo_httpx_no_eager_yfinance_import_in_source():
    yahoo_py = Path(__file__).resolve().parents[1] / "indian-market-mcp" / "src" / "indian_market_mcp" / "fetchers" / "yahoo.py"
    src = yahoo_py.read_text(encoding="utf-8")
    assert "import httpx" in src
    assert "https://query1.finance.yahoo.com/v8/finance/chart/" in src
    # Top-level eager imports removed
    top_lines = "\n".join(src.splitlines()[:25])
    assert "import yfinance" not in top_lines
    assert "import pandas" not in top_lines
