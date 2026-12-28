"""
actions/nse_official_mcp.py — Secondary Official NSE MCP Integration (Read-Only, Research-Only).

Data-source hierarchy (strictly enforced):
  • PRIMARY (and MANDATORY for commercial data): `indian-market-mcp` (stdio, 25 tools)
  • SECONDARY (opt-in internal research/enrichment): Official NSE MCP servers:
      - `cmmkt`    (https://mcp.nseindia.in/cmmkt/mcp)       — 18 live CM tools (~1–3 min lag)
      - `bhavcopy` (https://mcp.nseindia.in/bhavcopy/cm/mcp) — 24 safe EOD tools (P/E, P/B, 52W, DMA, breadth, etc.)

Safety & Compliance:
  • Automatically HARD-DISABLED when `RIYA_COMMERCIAL_MODE=1` (commercial traffic uses `indian-market-mcp` only).
  • Toggle off anytime with `RIYA_ENABLE_NSE_OFFICIAL_MCP=0`.
  • Blocks `force_gc` (never trigger JVM GC on NSE's public server).
  • Supplies safe required defaults so NSE Java server never throws NullPointerExceptions.
  • Executes composite calls concurrently via ThreadPoolExecutor (~200–350 ms total).
"""
from __future__ import annotations

import json
import re
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, Optional

from core.mcp_client import (
    get_nse_official_mcp_client,
    get_nse_official_mcp_status,
    is_nse_official_mcp_enabled,
)

BLOCKED_TOOLS = frozenset({"force_gc"})

_ATTRIBUTION = (
    "\n\nSource Role: Secondary — Official NSE MCP (Research / Non-Commercial Only). "
    "Primary / Commercial source: indian-market-mcp."
)

_COMMERCIAL_BLOCK_MSG = (
    "[COMMERCIAL_MODE_BLOCKED] Official NSE MCP servers (cmmkt / bhavcopy) are disabled in "
    "RIYA_COMMERCIAL_MODE=1 due to NSE non-commercial licensing restrictions. "
    "Use `indian_market_mcp` (PRIMARY / commercial-safe source) instead."
)

_DISABLED_MSG = (
    "[NSE_OFFICIAL_MCP_DISABLED] Secondary NSE official MCP is disabled "
    "(RIYA_ENABLE_NSE_OFFICIAL_MCP=0). Use `indian_market_mcp` (PRIMARY) instead."
)


def _normalize_args(tool_name: str, args: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize aliases & fill required integer/string defaults to prevent NSE Java NPEs."""
    out = dict(args or {})
    if tool_name == "cm_get_index_quote":
        if "indexName" not in out:
            for alt in ("index", "name", "symbol"):
                if out.get(alt):
                    out["indexName"] = str(out.pop(alt))
                    break
        out.setdefault("indexName", "NIFTY 50")
    elif tool_name == "cm_get_live_indices":
        out.setdefault("group", "all")
        out.setdefault("nameFilter", "")
    elif tool_name == "get_index_valuation":
        if "indexName" not in out:
            for alt in ("index", "name"):
                if out.get(alt):
                    out["indexName"] = str(out.pop(alt))
                    break
        out.setdefault("indexName", "Nifty 50")
        if out.get("months") in (None, ""):
            out["months"] = 24
        else:
            out["months"] = int(out["months"])
        out.setdefault("date", "today")
    elif tool_name == "moving_average":
        if out.get("days") in (None, ""):
            out["days"] = int(out.pop("period", 50))
        else:
            out["days"] = int(out["days"])
        if "symbol" in out:
            out["symbol"] = re.sub(r"\.(NS|BO)$", "", str(out["symbol"]).upper().strip())
    elif tool_name in ("get_52_week_high_low", "cm_get_stock_quote", "get_corporate_actions", "get_price_performance"):
        if "symbol" in out:
            out["symbol"] = re.sub(r"\.(NS|BO)$", "", str(out["symbol"]).upper().strip())
    elif tool_name in ("get_market_mood", "get_market_breadth"):
        out.setdefault("date", "today")
    return out


def _infer_server(tool_name: str, explicit_server: str = "") -> str:
    s = (explicit_server or "").strip().lower()
    if s in ("cmmkt", "bhavcopy"):
        return s
    if tool_name.startswith(("cm_", "nse_get_")):
        return "cmmkt"
    return "bhavcopy"


def _fmt_json_compact(text: str, limit: int = 1800) -> str:
    raw = (text or "").strip()
    try:
        obj = json.loads(raw)
        return json.dumps(obj, ensure_ascii=False, indent=2)[:limit]
    except Exception:
        return raw[:limit]


def _check_enabled() -> Optional[str]:
    import os
    if os.environ.get("RIYA_COMMERCIAL_MODE", "").strip().lower() in ("1", "true", "yes"):
        return _COMMERCIAL_BLOCK_MSG
    if not is_nse_official_mcp_enabled():
        return _DISABLED_MSG
    return None


def nse_official_mcp(parameters: Optional[Dict[str, Any]] = None, **kwargs: Any) -> str:
    """Execute a fast read-only secondary Official NSE MCP lookup (never replaces indian-market-mcp)."""
    params = dict(parameters or {})
    action = str(params.get("action") or "snapshot").strip().lower()

    if action == "status":
        st = get_nse_official_mcp_status()
        return json.dumps(st, ensure_ascii=False, indent=2)

    blocked = _check_enabled()
    if blocked:
        return blocked

    if action == "list_tools":
        server = str(params.get("server") or "both").strip().lower()
        targets = ["cmmkt", "bhavcopy"] if server == "both" else [server]
        lines = ["Official NSE MCP Secondary Tools (non-commercial research only):"]
        for t in targets:
            client = get_nse_official_mcp_client(t)
            if not client.status()["connected"]:
                client.connect()
            tools = [tl for tl in client.list_tools() if tl.get("name") not in BLOCKED_TOOLS]
            lines.append(f"\n[{t}] ({len(tools)} safe read-only tools):")
            for tl in tools:
                lines.append(f"  - {tl.get('name')}: {str(tl.get('description', ''))[:95]}")
        return "\n".join(lines) + _ATTRIBUTION

    if action == "snapshot":
        cm = get_nse_official_mcp_client("cmmkt")
        bh = get_nse_official_mcp_client("bhavcopy")
        index_name = str(params.get("index_name") or "NIFTY 50").strip()
        tasks = [
            ("index_quote", cm, "cm_get_index_quote", {"indexName": index_name}),
            ("india_vix", cm, "cm_get_index_quote", {"indexName": "INDIA VIX"}),
            ("valuation", bh, "get_index_valuation", {"indexName": index_name, "months": 24, "date": "today"}),
            ("breadth", bh, "get_market_breadth", {"date": "today"}),
        ]

        def _run_one(item):
            label, cli, tname, targs = item
            try:
                res = cli.call_tool(tname, targs)
                return label, res
            except Exception as exc:
                return label, {"ok": False, "text": f"{type(exc).__name__}: {exc}", "latency_ms": 0}

        with ThreadPoolExecutor(max_workers=4) as ex:
            outs = dict(ex.map(_run_one, tasks))

        lines = [f"OFFICIAL NSE MCP SECONDARY SNAPSHOT ({index_name}):"]
        for label, res in outs.items():
            status_tag = f"OK {res.get('latency_ms', 0)}ms" if res.get("ok") else "ERR"
            lines.append(f"\n[{label} | {status_tag}]\n{_fmt_json_compact(res.get('text', ''), limit=900)}")
        return "\n".join(lines) + _ATTRIBUTION

    if action == "stock_enrich":
        symbol = re.sub(r"\.(NS|BO)$", "", str(params.get("symbol") or "").upper().strip())
        if not symbol:
            return "Please pass `symbol` (e.g., 'HDFCBANK', 'RELIANCE', 'TMPV') for action='stock_enrich'."
        cm = get_nse_official_mcp_client("cmmkt")
        bh = get_nse_official_mcp_client("bhavcopy")
        tasks = [
            ("live_quote", cm, "cm_get_stock_quote", {"symbol": symbol}),
            ("52w_range", bh, "get_52_week_high_low", {"symbol": symbol}),
            ("dma_50", bh, "moving_average", {"symbol": symbol, "days": 50}),
            ("dma_200", bh, "moving_average", {"symbol": symbol, "days": 200}),
        ]

        def _run_stock(item):
            label, cli, tname, targs = item
            try:
                return label, cli.call_tool(tname, targs)
            except Exception as exc:
                return label, {"ok": False, "text": f"{type(exc).__name__}: {exc}", "latency_ms": 0}

        with ThreadPoolExecutor(max_workers=4) as ex:
            outs = dict(ex.map(_run_stock, tasks))

        lines = [f"OFFICIAL NSE MCP STOCK ENRICHMENT ({symbol} — unadjusted EOD for 52W/DMA):"]
        for label, res in outs.items():
            status_tag = f"OK {res.get('latency_ms', 0)}ms" if res.get("ok") else "ERR"
            lines.append(f"\n[{label} | {status_tag}]\n{_fmt_json_compact(res.get('text', ''), limit=750)}")
        return "\n".join(lines) + _ATTRIBUTION

    if action == "call_tool":
        tool_name = str(params.get("tool_name") or "").strip()
        if not tool_name:
            return "Please provide `tool_name` for action='call_tool' (use action='list_tools' first)."
        if tool_name in BLOCKED_TOOLS:
            return f"[BLOCKED_TOOL] '{tool_name}' is blocked for safety on public NSE MCP servers."
        server = _infer_server(tool_name, str(params.get("server") or ""))
        args = _normalize_args(tool_name, params.get("arguments") or {})
        client = get_nse_official_mcp_client(server)
        res = client.call_tool(tool_name, args)
        tag = f"OK {res.get('latency_ms', 0)}ms" if res.get("ok") else f"ERR {res.get('latency_ms', 0)}ms"
        return f"[{server}/{tool_name} | {tag}]\n{_fmt_json_compact(res.get('text', ''), limit=2600)}{_ATTRIBUTION}"

    return f"Unknown action '{action}'. Use: snapshot | stock_enrich | call_tool | list_tools | status."


TOOL = {
    "name": "nse_official_mcp",
    "description": (
        "SECONDARY read-only Official NSE MCP servers (`cmmkt` live cash-market snapshots + `bhavcopy` EOD analytics). "
        "Use `indian_market_mcp` FIRST as PRIMARY (and EXCLUSIVELY for commercial data). "
        "Use `nse_official_mcp` as fast (~150-350ms) SECONDARY research enrichment for official NSE P/E, P/B, dividend yield, "
        "52-week high/low, 50/200 DMA, market breadth, gainers/losers, and corporate actions. "
        "Actions: snapshot | stock_enrich (symbol='HDFCBANK') | call_tool (tool_name, arguments) | list_tools | status. "
        "Auto-disabled when RIYA_COMMERCIAL_MODE=1."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "snapshot | stock_enrich | call_tool | list_tools | status",
            },
            "symbol": {
                "type": "STRING",
                "description": "NSE symbol without .NS suffix (e.g. 'HDFCBANK', 'RELIANCE', 'TMPV') for stock_enrich.",
            },
            "index_name": {
                "type": "STRING",
                "description": "NSE index name (default 'NIFTY 50') for snapshot.",
            },
            "server": {
                "type": "STRING",
                "description": "Optional server override: 'cmmkt' | 'bhavcopy' | 'both'.",
            },
            "tool_name": {
                "type": "STRING",
                "description": "Exact MCP tool name for action='call_tool'.",
            },
            "arguments": {
                "type": "OBJECT",
                "description": "Arguments JSON object for action='call_tool'.",
            },
        },
        "required": ["action"],
    },
    "handler": nse_official_mcp,
}
