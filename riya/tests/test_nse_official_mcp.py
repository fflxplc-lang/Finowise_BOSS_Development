"""Tests for StreamableHTTPMCPClient and secondary Official NSE MCP integration."""
from __future__ import annotations

import json
import time

import pytest

from actions.nse_official_mcp import _normalize_args, nse_official_mcp
from core.intelligence.integration_registry import get_integrations_registry
from core.mcp_client import StreamableHTTPMCPClient, is_nse_official_mcp_enabled


def test_ssrf_allowlist_blocks_non_nse_http_endpoints():
    with pytest.raises(ValueError):
        StreamableHTTPMCPClient("evil", "https://evil.example.com/mcp")
    with pytest.raises(ValueError):
        StreamableHTTPMCPClient("plain_http", "http://mcp.nseindia.in/cmmkt/mcp")


def test_commercial_mode_hard_blocks_nse_official_mcp(monkeypatch):
    monkeypatch.setenv("RIYA_COMMERCIAL_MODE", "1")
    monkeypatch.setenv("RIYA_ENABLE_NSE_OFFICIAL_MCP", "1")
    assert is_nse_official_mcp_enabled() is False
    out = nse_official_mcp({"action": "snapshot"})
    assert "COMMERCIAL_MODE_BLOCKED" in out
    assert "indian_market_mcp" in out

    # Registry reflects disabled status honestly in commercial mode
    reg = get_integrations_registry()
    items = reg["integrations"] if isinstance(reg, dict) else reg
    by_id = {it["id"]: it for it in items}
    assert by_id["nse_official_cmmkt_mcp"]["status"] == "COMMERCIAL_MODE_DISABLED"
    assert by_id["nse_official_bhavcopy_mcp"]["status"] == "COMMERCIAL_MODE_DISABLED"


def test_disable_flag_and_force_gc_blocked(monkeypatch):
    monkeypatch.delenv("RIYA_COMMERCIAL_MODE", raising=False)
    monkeypatch.setenv("RIYA_ENABLE_NSE_OFFICIAL_MCP", "0")
    assert is_nse_official_mcp_enabled() is False
    assert "NSE_OFFICIAL_MCP_DISABLED" in nse_official_mcp({"action": "snapshot"})

    monkeypatch.setenv("RIYA_ENABLE_NSE_OFFICIAL_MCP", "1")
    assert "BLOCKED_TOOL" in nse_official_mcp({"action": "call_tool", "tool_name": "force_gc"})


def test_normalize_args_prevents_java_npes():
    assert _normalize_args("get_index_valuation", {"index": "Nifty 50"}) == {
        "indexName": "Nifty 50", "months": 24, "date": "today",
    }
    assert _normalize_args("moving_average", {"symbol": "HDFCBANK.NS", "period": 200}) == {
        "symbol": "HDFCBANK", "days": 200,
    }
    assert _normalize_args("cm_get_index_quote", {"name": "INDIA VIX"}) == {"indexName": "INDIA VIX"}
    assert _normalize_args("cm_get_live_indices", {}) == {"group": "all", "nameFilter": ""}


def test_live_nse_official_mcp_snapshot_and_stock_enrich_fast(monkeypatch):
    monkeypatch.delenv("RIYA_COMMERCIAL_MODE", raising=False)
    monkeypatch.setenv("RIYA_ENABLE_NSE_OFFICIAL_MCP", "1")

    t0 = time.perf_counter()
    snap = nse_official_mcp({"action": "snapshot", "index_name": "NIFTY 50"})
    snap_ms = round((time.perf_counter() - t0) * 1000)
    assert "OFFICIAL NSE MCP SECONDARY SNAPSHOT" in snap
    assert "Primary / Commercial source: indian-market-mcp" in snap
    assert "index_quote | OK" in snap
    assert "valuation | OK" in snap
    assert "breadth | OK" in snap
    assert snap_ms < 10000

    t1 = time.perf_counter()
    enrich = nse_official_mcp({"action": "stock_enrich", "symbol": "HDFCBANK.NS"})
    enrich_ms = round((time.perf_counter() - t1) * 1000)
    assert "live_quote | OK" in enrich
    assert "52w_range | OK" in enrich
    assert "dma_50 | OK" in enrich
    assert "dma_200 | OK" in enrich
    assert enrich_ms < 10000

    st = json.loads(nse_official_mcp({"action": "status"}))
    assert st["role"] == "secondary_research_only"
    assert st["primary_mcp"] == "indian-market-mcp"
