"""MCP Server for Indian Market Data."""

import json
import logging
import sys
from contextlib import asynccontextmanager
from datetime import date
from typing import Any

from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import (
    Tool, TextContent, CallToolResult, ListToolsResult,
    CallToolRequestParams, PaginatedRequestParams,
)

from .config import get_settings
from .fetchers.nse import NSEFetcher
from .fetchers.amfi import AMFIFetcher
from .fetchers.yahoo import YahooFinanceFetcher
from .fetchers.alphavantage import AlphaVantageFetcher
from .models import (
    MarketType, Interval, Period,
)

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger(__name__)

settings = get_settings()

# Global fetcher instances
nse_fetcher: NSEFetcher | None = None
amfi_fetcher: AMFIFetcher | None = None
yahoo_fetcher: YahooFinanceFetcher | None = None
av_fetcher: AlphaVantageFetcher | None = None


@asynccontextmanager
async def lifespan(app: Server):
    """Manage fetcher lifecycle."""
    global nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher

    logger.info("Starting Indian Market MCP Server...")
    nse_fetcher = NSEFetcher()
    amfi_fetcher = AMFIFetcher()
    yahoo_fetcher = YahooFinanceFetcher()
    av_fetcher = AlphaVantageFetcher()

    async with nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher:
        yield

    logger.info("Shutting down Indian Market MCP Server...")


# Create MCP server
server = Server("indian-market-mcp", lifespan=lifespan)


# ===== Tool Definitions =====

TOOLS = [
    # NSE Equity Tools
    Tool(
        name="get_nse_quote",
        description="Get near-real-time quote for NSE equity (cached for up to 5 minutes)",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "NSE symbol (e.g., RELIANCE, TCS, HDFCBANK)"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_nse_index_quote",
        description="Get near-real-time index quote (cached for up to 5 minutes)",
        inputSchema={
            "type": "object",
            "properties": {
                "index_symbol": {"type": "string", "description": "Index symbol (e.g., NIFTY50, NIFTYBANK, NIFTYIT)"},
            },
            "required": ["index_symbol"],
        },
    ),
    Tool(
        name="get_nse_historical",
        description="Get historical OHLCV data for NSE equity",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "NSE symbol"},
                "interval": {"type": "string", "enum": ["1d", "1wk", "1mo"], "default": "1d"},
                "period": {"type": "string", "enum": ["1d", "5d", "1mo", "3mo", "6mo", "1y", "2y", "5y", "10y", "ytd", "max"], "default": "1y"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_nse_market_breadth",
        description="Get market breadth indicators for NSE index",
        inputSchema={
            "type": "object",
            "properties": {
                "index": {"type": "string", "default": "NIFTY50", "description": "Index symbol"},
            },
        },
    ),
    Tool(
        name="get_nse_sectors",
        description="Get sector performance for NSE",
        inputSchema={"type": "object", "properties": {}},
    ),
    Tool(
        name="search_nse_symbols",
        description="Search NSE symbols",
        inputSchema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query"},
            },
            "required": ["query"],
        },
    ),

    # AMFI Mutual Fund Tools
    Tool(
        name="get_mf_nav",
        description="Get latest NAV for mutual fund(s)",
        inputSchema={
            "type": "object",
            "properties": {
                "scheme_codes": {"type": "array", "items": {"type": "string"}, "description": "List of scheme codes"},
                "scheme_code": {"type": "string", "description": "Single scheme code (alternative)"},
            },
        },
    ),
    Tool(
        name="search_mf",
        description="Search mutual funds by name or code",
        inputSchema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query"},
                "limit": {"type": "integer", "default": 50},
            },
            "required": ["query"],
        },
    ),
    Tool(
        name="get_mf_by_house",
        description="Get all funds from a fund house",
        inputSchema={
            "type": "object",
            "properties": {
                "fund_house": {"type": "string", "description": "Fund house name (e.g., HDFC, ICICI, SBI)"},
            },
            "required": ["fund_house"],
        },
    ),
    Tool(
        name="get_mf_by_category",
        description="Get all funds in a category",
        inputSchema={
            "type": "object",
            "properties": {
                "category": {"type": "string", "description": "Category (e.g., Equity, Debt, Hybrid, Large Cap)"},
            },
            "required": ["category"],
        },
    ),
    Tool(
        name="get_mf_scheme_master",
        description="Get full scheme master data (all funds metadata)",
        inputSchema={"type": "object", "properties": {}},
    ),

    # Yahoo Finance Tools (Global + Indian)
    Tool(
        name="get_yahoo_quote",
        description="Get near-real-time quote from Yahoo Finance (cached for up to 5 minutes)",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol (e.g., RELIANCE, AAPL)"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_yahoo_quotes_batch",
        description="Get near-real-time quotes for multiple symbols from Yahoo Finance (cached for up to 5 minutes)",
        inputSchema={
            "type": "object",
            "properties": {
                "symbols": {"type": "array", "items": {"type": "string"}, "description": "List of symbols"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbols"],
        },
    ),
    Tool(
        name="get_yahoo_historical",
        description="Get historical data from Yahoo Finance",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "interval": {"type": "string", "enum": ["1m", "5m", "15m", "30m", "1h", "1d", "1wk", "1mo"], "default": "1d"},
                "period": {"type": "string", "enum": ["1d", "5d", "1mo", "3mo", "6mo", "1y", "2y", "5y", "10y", "ytd", "max"], "default": "1y"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_yahoo_historical_range",
        description="Get historical data for specific date range",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "start": {"type": "string", "description": "Start date (YYYY-MM-DD)"},
                "end": {"type": "string", "description": "End date (YYYY-MM-DD)"},
                "interval": {"type": "string", "enum": ["1m", "5m", "15m", "30m", "1h", "1d", "1wk", "1mo"], "default": "1d"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol", "start", "end"],
        },
    ),
    Tool(
        name="get_yahoo_index_quote",
        description="Get near-real-time index quote from Yahoo Finance (cached for up to 5 minutes)",
        inputSchema={
            "type": "object",
            "properties": {
                "index_symbol": {"type": "string", "description": "Index (e.g., NIFTY50, SENSEX, NIFTYBANK)"},
            },
            "required": ["index_symbol"],
        },
    ),
    Tool(
        name="get_yahoo_fundamentals",
        description="Get fundamental data for a stock",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_yahoo_options",
        description="Get options chain data",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),

    # Alpha Vantage Tools
    Tool(
        name="get_av_quote",
        description="Get near-real-time quote from Alpha Vantage (cached for up to 5 minutes)",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_av_historical",
        description="Get historical data from Alpha Vantage",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "interval": {"type": "string", "enum": ["1min", "5min", "15min", "30min", "60min", "1d", "1wk", "1mo"], "default": "1d"},
                "period": {"type": "string", "enum": ["1d", "5d", "1mo", "3mo", "6mo", "1y", "2y", "5y", "10y", "ytd", "max"], "default": "1y"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
                "adjusted": {"type": "boolean", "default": True},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="search_av_symbols",
        description="Search symbols on Alpha Vantage",
        inputSchema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query"},
                "limit": {"type": "integer", "default": 20},
            },
            "required": ["query"],
        },
    ),
    Tool(
        name="get_av_overview",
        description="Get company overview from Alpha Vantage",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_av_financials",
        description="Get financial statements from Alpha Vantage",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),
    Tool(
        name="get_av_earnings",
        description="Get earnings data from Alpha Vantage",
        inputSchema={
            "type": "object",
            "properties": {
                "symbol": {"type": "string", "description": "Symbol"},
                "market": {"type": "string", "enum": ["NSE", "BSE"], "default": "NSE"},
            },
            "required": ["symbol"],
        },
    ),

    # Utility Tools
    Tool(
        name="clear_cache",
        description="Clear all fetcher caches",
        inputSchema={"type": "object", "properties": {}},
    ),
]


# ===== Helper Functions =====

def _model_to_dict(model: Any) -> Any:
    """Convert Pydantic model to dict (leaving plain dicts/primitives intact)."""
    if isinstance(model, dict):
        return model
    if hasattr(model, "model_dump"):
        return model.model_dump()
    elif hasattr(model, "dict"):
        return model.dict()
    return str(model)


def _models_to_json(models: list[Any]) -> str:
    """Convert list of models to JSON string."""
    return json.dumps([_model_to_dict(m) for m in models], default=str, indent=2)


def _model_to_json(model: Any) -> str:
    """Convert model to JSON string."""
    return json.dumps(_model_to_dict(model), default=str, indent=2)


def _text_content(text: str) -> list[TextContent]:
    """Create a list with a single TextContent item."""
    return [TextContent(type="text", text=text)]


def _tool_result(content: Any, is_error: bool = False) -> CallToolResult:
    """Create a CallToolResult with clean JSON serialization for models, dicts, and lists."""
    if isinstance(content, str):
        text = content
    elif hasattr(content, "model_dump") or hasattr(content, "dict") or isinstance(content, dict):
        text = _model_to_json(content)
    elif isinstance(content, (list, tuple)):
        text = _models_to_json(list(content))
    else:
        text = json.dumps(content, default=str, indent=2)

    return CallToolResult(
        content=[TextContent(type="text", text=text)],
        is_error=is_error,
    )


# ===== Tool Handlers =====

async def handle_list_tools(ctx: Any = None, params: PaginatedRequestParams | None = None) -> ListToolsResult:
    """List all available tools (compatible with mcp v2 (ctx, params) handler signature)."""
    return ListToolsResult(tools=TOOLS)


async def handle_call_tool(ctx: Any, params: Any = None) -> CallToolResult:
    """Handle tool calls (compatible with mcp v2 (ctx, typed_params) and v1 (request))."""
    global nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher
    req_obj = params if params is not None else ctx
    if hasattr(req_obj, "params"):
        name = req_obj.params.name
        arguments = req_obj.params.arguments or {}
    else:
        name = req_obj.name
        arguments = req_obj.arguments or {}

    try:
        # NSE Tools
        if name == "get_nse_quote":
            result = await nse_fetcher.get_quote(arguments["symbol"])
            return _tool_result(result)

        elif name == "get_nse_index_quote":
            result = await nse_fetcher.get_index_quote(arguments["index_symbol"])
            return _tool_result(result)

        elif name == "get_nse_historical":
            result = await nse_fetcher.get_historical_data(
                arguments["symbol"],
                Interval(arguments.get("interval", "1d")),
                Period(arguments.get("period", "1y")),
            )
            return _tool_result(result)

        elif name == "get_nse_market_breadth":
            result = await nse_fetcher.get_market_breadth(arguments.get("index", "NIFTY50"))
            return _tool_result(result)

        elif name == "get_nse_sectors":
            result = await nse_fetcher.get_sector_performance()
            return _tool_result(list(result))

        elif name == "search_nse_symbols":
            result = await nse_fetcher.search_symbols(arguments["query"])
            return _tool_result(result)

        # AMFI Tools
        elif name == "get_mf_nav":
            scheme_codes = arguments.get("scheme_codes") or ([arguments.get("scheme_code")] if arguments.get("scheme_code") else [])
            if not scheme_codes:
                return _tool_result("Error: Provide scheme_code or scheme_codes", is_error=True)
            result = await amfi_fetcher.get_navs_for_funds(scheme_codes)
            return _tool_result(list(result.values()))

        elif name == "search_mf":
            result = await amfi_fetcher.search_funds(arguments["query"], arguments.get("limit", 50))
            return _tool_result(result)

        elif name == "get_mf_by_house":
            result = await amfi_fetcher.get_funds_by_house(arguments["fund_house"])
            return _tool_result(result)

        elif name == "get_mf_by_category":
            result = await amfi_fetcher.get_funds_by_category(arguments["category"])
            return _tool_result(result)

        elif name == "get_mf_scheme_master":
            result = await amfi_fetcher.get_scheme_master()
            return _tool_result(result)

        # Yahoo Finance Tools
        elif name == "get_yahoo_quote":
            result = await yahoo_fetcher.get_quote(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_yahoo_quotes_batch":
            result = await yahoo_fetcher.get_quotes_batch(
                arguments["symbols"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(list(result.values()))

        elif name == "get_yahoo_historical":
            result = await yahoo_fetcher.get_historical_data(
                arguments["symbol"],
                Interval(arguments.get("interval", "1d")),
                Period(arguments.get("period", "1y")),
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_yahoo_historical_range":
            result = await yahoo_fetcher.get_historical_data_range(
                arguments["symbol"],
                date.fromisoformat(arguments["start"]),
                date.fromisoformat(arguments["end"]),
                Interval(arguments.get("interval", "1d")),
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_yahoo_index_quote":
            result = await yahoo_fetcher.get_index_quote(arguments["index_symbol"])
            return _tool_result(result)

        elif name == "get_yahoo_fundamentals":
            result = await yahoo_fetcher.get_fundamentals(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_yahoo_options":
            result = await yahoo_fetcher.get_options_chain(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        # Alpha Vantage Tools
        elif name == "get_av_quote":
            result = await av_fetcher.get_quote(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_av_historical":
            result = await av_fetcher.get_historical_data(
                arguments["symbol"],
                Interval(arguments.get("interval", "1d")),
                Period(arguments.get("period", "1y")),
                MarketType(arguments.get("market", "NSE")),
                arguments.get("adjusted", True),
            )
            return _tool_result(result)

        elif name == "search_av_symbols":
            result = await av_fetcher.search_symbols(arguments["query"], arguments.get("limit", 20))
            return _tool_result(result)

        elif name == "get_av_overview":
            result = await av_fetcher.get_company_overview(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_av_financials":
            result = await av_fetcher.get_financial_statements(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        elif name == "get_av_earnings":
            result = await av_fetcher.get_earnings(
                arguments["symbol"],
                MarketType(arguments.get("market", "NSE")),
            )
            return _tool_result(result)

        # Utility
        elif name == "clear_cache":
            nse_fetcher.clear_cache()
            amfi_fetcher.clear_cache()
            yahoo_fetcher.clear_cache()
            av_fetcher.clear_cache()
            return _tool_result("All caches cleared")

        else:
            return _tool_result(f"Unknown tool: {name}", is_error=True)

    except Exception as e:
        logger.error(f"Tool {name} failed: {e}", exc_info=True)
        return _tool_result(f"Error: {str(e)}", is_error=True)


# ===== Register Request Handlers =====

server.add_request_handler("tools/list", PaginatedRequestParams, handle_list_tools)
server.add_request_handler("tools/call", CallToolRequestParams, handle_call_tool)


async def main():
    """Run the MCP server."""
    async with stdio_server() as (read_stream, write_stream):
        await server.run(
            read_stream,
            write_stream,
            server.create_initialization_options(),
        )


if __name__ == "__main__":
    import asyncio
    asyncio.run(main())