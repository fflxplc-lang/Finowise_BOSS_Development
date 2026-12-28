"""
actions/indian_market_mcp_tool.py — Active MCP Client Tool for `indian-market-mcp`.

Lets RIYA (both Desktop Voice and Dashboard Chat) connect to and invoke all live
NSE India, AMFI Mutual Fund, Yahoo Finance, and Alpha Vantage tools exposed by
the bundled `indian-market-mcp` server over stdio JSON-RPC 2.0.
"""
from __future__ import annotations

import json
from typing import Any, Dict

from core.mcp_client import get_indian_market_mcp_client


def indian_market_mcp(parameters: Dict[str, Any] | None = None, player=None, session_memory=None, speak=None) -> str:
    params = parameters or {}
    action = str(params.get("action") or "list_tools").strip().lower()
    tool_name = str(params.get("tool_name") or "").strip()
    args = params.get("arguments") or {}
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except Exception:
            args = {}
    if not isinstance(args, dict):
        args = {}

    client = get_indian_market_mcp_client()

    if action in ("status", "health", "ping"):
        st = client.status()
        if not st["connected"]:
            ok = client.connect()
            st = client.status()
            if not ok:
                return f"indian-market-mcp NOT CONNECTED: {st.get('last_error') or 'unknown error'}"
        return (
            f"indian-market-mcp CONNECTED (stdio) | "
            f"server={st.get('server_info')} | "
            f"{st['tool_count']} tools: {', '.join(st['tools'])}"
        )

    if action in ("list", "list_tools", "tools"):
        try:
            tools = client.list_tools(refresh=bool(params.get("refresh", False)))
        except Exception as exc:
            return f"indian-market-mcp failed to list tools: {exc}"
        if not tools:
            return "indian-market-mcp connected, but returned 0 tools."
        lines = [f"indian-market-mcp Active Tools ({len(tools)}):"]
        for t in tools:
            lines.append(f"  • {t.get('name')}: {str(t.get('description') or '')[:140]}")
        return "\n".join(lines)

    if action in ("call", "call_tool", "run") or (tool_name and action not in ("disconnect", "close")):
        if not tool_name:
            return "Please provide 'tool_name' (e.g. get_nse_quote, get_nse_index_quote, get_mf_nav, search_mf, get_yahoo_index_quote, get_yahoo_quote, get_av_quote)."
        if tool_name == "clear_cache" and not bool(params.get("admin_authorized", False)):
            return "Denied: 'clear_cache' affects all users and requires Admin approval."
        if player:
            player.write_log(f"[MCP:indian-market] {tool_name}({args})")
        try:
            return client.call_tool(tool_name, args)
        except Exception as exc:
            return f"indian-market-mcp call '{tool_name}' failed: {exc}"

    if action in ("disconnect", "close", "stop"):
        if not bool(params.get("admin_authorized", False)):
            return "Denied: disconnecting the shared MCP client requires Admin approval."
        client.close()
        return "indian-market-mcp stdio client disconnected."

    return f"Unknown action '{action}'. Available: status | list_tools | call_tool | disconnect."


TOOL = {
    "name": "indian_market_mcp",
    "description": (
        "Connects to the active `indian-market-mcp` MCP server over stdio JSON-RPC 2.0 "
        "to access real-time & historical NSE India, AMFI Mutual Funds, Yahoo Finance, "
        "and Alpha Vantage tools (get_nse_quote, get_nse_index_quote, get_nse_market_breadth, "
        "get_nse_sectors, get_mf_nav, search_mf, get_mf_by_house, get_yahoo_quote, "
        "get_yahoo_index_quote, get_yahoo_fundamentals, get_yahoo_options, get_av_quote, "
        "get_av_financials, get_av_earnings, clear_cache)."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "status | list_tools | call_tool | disconnect"
            },
            "tool_name": {
                "type": "STRING",
                "description": "MCP tool name for call_tool (e.g. get_nse_quote, get_nse_index_quote, search_mf, get_mf_nav, get_yahoo_index_quote)"
            },
            "arguments": {
                "type": "OBJECT",
                "description": "Arguments dictionary matching the MCP tool schema (e.g. {'symbol': 'RELIANCE'} or {'index_symbol': 'NIFTY50'})"
            },
            "refresh": {
                "type": "BOOLEAN",
                "description": "Force refresh of cached tools list (for list_tools)"
            }
        },
        "required": ["action"]
    },
    "handler": indian_market_mcp,
}
