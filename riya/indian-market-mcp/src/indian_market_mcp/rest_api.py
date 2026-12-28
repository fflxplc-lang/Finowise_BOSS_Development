"""REST API for Indian Market MCP Server.

This module provides HTTP endpoints that expose MCP tools for dashboard integration.
The dashboard can call these endpoints to get live market data.
"""

import os
import hmac
import json
import logging
from contextlib import asynccontextmanager
from typing import Any
from datetime import datetime

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .config import get_settings
from .fetchers.nse import NSEFetcher
from .fetchers.amfi import AMFIFetcher
from .fetchers.yahoo import YahooFinanceFetcher
from .fetchers.alphavantage import AlphaVantageFetcher
from .models import (
    Quote, IndexQuote, HistoricalData, MutualFundNAV,
    MarketBreadth, SectorPerformance, DataStatus, MarketType,
    Interval, Period, ErrorResponse, MacroData, FactorIndexData, FIIDIIData, VIXData,
)

logger = logging.getLogger(__name__)
settings = get_settings()

# Global fetcher instances (initialized at module load time)
nse_fetcher: NSEFetcher | None = None
amfi_fetcher: AMFIFetcher | None = None
yahoo_fetcher: YahooFinanceFetcher | None = None
av_fetcher: AlphaVantageFetcher | None = None


def create_app() -> FastAPI:
    """Create FastAPI application with MCP tool endpoints."""
    global nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher

    app = FastAPI(
        title="Indian Market MCP REST API",
        description="HTTP API wrapper for MCP server tools - Dashboard Integration",
        version="0.1.0",
    )

    # Enable CORS strictly for explicitly configured origins (never wildcard + credentials).
    raw_origins = os.environ.get("MCP_ALLOWED_ORIGINS", "http://127.0.0.1:8000,http://localhost:8000,http://localhost:3000")
    allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip() and o.strip() != "*"]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=allowed_origins,
        allow_credentials=bool(allowed_origins),
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
    )

    @app.middleware("http")
    async def require_mcp_auth(request: Request, call_next):
        """Protect all /api/v1/* MCP endpoints with Bearer authentication."""
        path = request.url.path
        if request.method == "OPTIONS" or path in ("/", "/health"):
            return await call_next(request)
        if path.startswith("/api/v1/"):
            expected_token = os.environ.get("MCP_API_TOKEN", "").strip()
            allow_local_no_auth = os.environ.get("MCP_ALLOW_LOCAL_NO_AUTH", "").strip().lower() in ("1", "true", "yes")
            if not expected_token:
                if not allow_local_no_auth:
                    return JSONResponse(
                        status_code=503,
                        content={"detail": "MCP REST API authentication not configured (set MCP_API_TOKEN)."},
                    )
                client_host = request.client.host if request.client else ""
                if client_host not in ("127.0.0.1", "localhost", "::1"):
                    return JSONResponse(status_code=403, content={"detail": "Forbidden"})
            else:
                auth_header = request.headers.get("Authorization", "")
                supplied = auth_header[7:].strip() if auth_header.startswith("Bearer ") else ""
                if not supplied or not hmac.compare_digest(supplied, expected_token):
                    return JSONResponse(status_code=401, content={"detail": "Unauthorized: invalid or missing MCP Bearer token."})
        return await call_next(request)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        """Initialize fetchers on startup."""
        global nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher
        logger.info("Starting Indian Market MCP REST API...")

        # Initialize fetchers
        nse_fetcher = NSEFetcher()
        amfi_fetcher = AMFIFetcher()
        yahoo_fetcher = YahooFinanceFetcher()
        av_fetcher = AlphaVantageFetcher()

        async with nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher:
            yield

        logger.info("Shutting down Indian Market MCP REST API...")

    app.router.lifespan_context = lifespan

    # ===== Response Models =====

    class ToolResult(BaseModel):
        """Standard tool result response."""
        success: bool
        data: Any = None
        error: str | None = None
        timestamp: str = Field(default_factory=lambda: datetime.now().isoformat())
        data_status: str | None = None
        is_cached: bool = False

    # ===== Helper Functions for Bypass Cache =====
    # These functions fetch fresh data without using the cache, for dashboard real-time needs

    async def _fetch_nse_quote_bypass_cache(symbol: str) -> Quote:
        """Fetch NSE quote directly bypassing cache - tries NSE first, falls back to Yahoo."""
        import yfinance as yf
        from decimal import Decimal

        symbol_upper = symbol.upper()
        cached_at = datetime.now()

        # Try NSE NextApi first
        try:
            data = await nse_fetcher._get(
                "/NextApi/apiClient/GetQuoteApi",
                params={
                    "functionName": "getSymbolData",
                    "marketType": "N",
                    "series": "EQ",
                    "symbol": symbol_upper,
                },
            )
            result = nse_fetcher._parse_quote(data, symbol_upper)
            result.is_cached = False
            result.data_status = DataStatus.LIVE
            return result
        except Exception as e:
            logger.warning(f"NSE equity API failed for {symbol}, falling back to Yahoo: {e}")

        # Fallback to Yahoo Finance
        ticker = yf.Ticker(f"{symbol_upper}.NS")
        info = ticker.info
        fast_info = ticker.fast_info if hasattr(ticker, 'fast_info') else {}

        last_price = None
        for field in ["last_price", "currentPrice", "regularMarketPrice"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            if val is not None and val != 0:
                last_price = Decimal(str(val))
                break

        prev_close = None
        for field in ["previous_close", "regularMarketPreviousClose", "previousClose"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            if val is not None and val != 0:
                prev_close = Decimal(str(val))
                break

        if last_price is None:
            raise ValueError(f"No price data available for {symbol}")

        change = last_price - prev_close
        change_pct = (change / prev_close * 100) if prev_close != 0 else Decimal("0")

        now = datetime.now()
        return Quote(
            symbol=symbol_upper,
            name=info.get("longName") or info.get("shortName"),
            last_price=last_price,
            change=change,
            change_percent=change_pct,
            open_price=Decimal(str(info.get("regularMarketOpen"))) if info.get("regularMarketOpen") else None,
            high_price=Decimal(str(info.get("regularMarketDayHigh"))) if info.get("regularMarketDayHigh") else None,
            low_price=Decimal(str(info.get("regularMarketDayLow"))) if info.get("regularMarketDayLow") else None,
            prev_close=prev_close,
            volume=info.get("regularMarketVolume"),
            timestamp=now,
            market=MarketType.NSE,
            source="NSE/Yahoo",
            retrieved_at=now,
            data_status=DataStatus.LIVE,
        )

    async def _fetch_nse_index_quote_bypass_cache(index_symbol: str) -> IndexQuote:
        """Fetch NSE index quote directly bypassing cache."""
        import yfinance as yf
        from decimal import Decimal

        target_name = nse_fetcher.INDEX_SYMBOL_MAP.get(index_symbol.upper(), index_symbol.upper())
        yahoo_symbol = YahooFinanceFetcher.INDEX_MAP.get(index_symbol.upper(), f"^{index_symbol.upper()}")

        ticker = yf.Ticker(yahoo_symbol)
        info = ticker.info
        fast_info = ticker.fast_info if hasattr(ticker, 'fast_info') else {}

        last_price, prev_close, change_pct = None, None, None

        for field in ["last_price", "currentPrice", "regularMarketPrice"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            if val is not None and val != 0:
                last_price = Decimal(str(val))
                break

        for field in ["previous_close", "regularMarketPreviousClose", "previousClose"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            if val is not None and val != 0:
                prev_close = Decimal(str(val))
                break

        now = datetime.now()
        return IndexQuote(
            symbol=index_symbol.upper(),
            name=info.get("longName") or index_symbol,
            last_price=last_price or Decimal("0"),
            change=last_price - prev_close if last_price and prev_close else Decimal("0"),
            change_percent=change_pct or Decimal("0"),
            open_price=Decimal(str(info.get("regularMarketOpen", 0))) if info.get("regularMarketOpen") else Decimal("0"),
            high_price=Decimal(str(info.get("regularMarketDayHigh", 0))) if info.get("regularMarketDayHigh") else Decimal("0"),
            low_price=Decimal(str(info.get("regularMarketDayLow", 0))) if info.get("regularMarketDayLow") else Decimal("0"),
            prev_close=prev_close or Decimal("0"),
            year_high=None,
            year_low=None,
            pe_ratio=None,
            pb_ratio=None,
            div_yield=None,
            timestamp=now,
            source="Yahoo Finance",
            retrieved_at=now,
            data_status=DataStatus.LIVE,
        )

    async def _fetch_yahoo_quote_bypass_cache(symbol: str, market: MarketType) -> Quote:
        """Fetch Yahoo quote directly bypassing cache."""
        import yfinance as yf
        from decimal import Decimal

        symbol_upper = symbol.upper()
        suffix = ".NS" if market == MarketType.NSE else ".BO"
        yahoo_symbol = f"{symbol_upper}{suffix}"

        ticker = yf.Ticker(yahoo_symbol)
        info = ticker.info
        fast_info = ticker.fast_info if hasattr(ticker, 'fast_info') else {}

        last_price = None
        for field in ["last_price", "currentPrice", "regularMarketPrice"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            if val is not None and val != 0:
                last_price = Decimal(str(val))
                break

        prev_close = None
        for field in ["previous_close", "regularMarketPreviousClose", "previousClose"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            if val is not None and val != 0:
                prev_close = Decimal(str(val))
                break

        if last_price is None:
            raise ValueError(f"No price data available for {symbol}")

        change = last_price - prev_close if prev_close else Decimal("0")
        change_pct = (change / prev_close * 100) if prev_close and prev_close != 0 else Decimal("0")

        now = datetime.now()
        return Quote(
            symbol=symbol_upper,
            name=info.get("longName") or info.get("shortName"),
            last_price=last_price,
            change=change,
            change_percent=change_pct,
            open_price=Decimal(str(info.get("regularMarketOpen"))) if info.get("regularMarketOpen") else None,
            high_price=Decimal(str(info.get("regularMarketDayHigh"))) if info.get("regularMarketDayHigh") else None,
            low_price=Decimal(str(info.get("regularMarketDayLow"))) if info.get("regularMarketDayLow") else None,
            prev_close=prev_close,
            volume=info.get("regularMarketVolume"),
            timestamp=now,
            market=market,
            source="Yahoo Finance",
            retrieved_at=now,
            data_status=DataStatus.LIVE,
        )

    async def _fetch_av_quote_bypass_cache(symbol: str, market: MarketType) -> Quote:
        """Fetch Alpha Vantage quote directly bypassing cache."""
        from decimal import Decimal

        symbol_upper = symbol.upper()
        if market == MarketType.NSE and not symbol_upper.startswith("NSE:"):
            av_symbol = f"NSE:{symbol_upper}"
        elif market == MarketType.BSE and not symbol_upper.startswith("BSE:"):
            av_symbol = f"BSE:{symbol_upper}"
        else:
            av_symbol = symbol_upper

        data = await av_fetcher._get({
            "function": "GLOBAL_QUOTE",
            "symbol": av_symbol,
        })

        quote_data = data.get("Global Quote", {})
        if not quote_data:
            raise ValueError(f"No quote data for {symbol}")

        now = datetime.now()
        last_price = Decimal(quote_data.get("05. price", "0"))
        prev_close = Decimal(quote_data.get("08. previous close", "0")) if quote_data.get("08. previous close") else Decimal("0")
        change = last_price - prev_close
        change_pct = Decimal(quote_data.get("10. change percent", "0%").replace("%", "")) if quote_data.get("10. change percent") else Decimal("0")

        return Quote(
            symbol=symbol_upper,
            name=quote_data.get("01. symbol"),
            last_price=last_price,
            change=change,
            change_percent=change_pct,
            open_price=Decimal(quote_data.get("02. open", "0")) if quote_data.get("02. open") else None,
            high_price=Decimal(quote_data.get("03. high", "0")) if quote_data.get("03. high") else None,
            low_price=Decimal(quote_data.get("04. low", "0")) if quote_data.get("04. low") else None,
            prev_close=prev_close,
            volume=int(quote_data.get("06. volume", "0")) if quote_data.get("06. volume") else None,
            timestamp=now,
            market=market,
            source="Alpha Vantage",
            retrieved_at=now,
            data_status=DataStatus.LIVE,
        )

    async def _call_tool_by_name(name: str, arguments: dict[str, Any], bypass_cache: bool = False) -> ToolResult:
        """Dispatch tool call to appropriate handler."""
        global nse_fetcher, amfi_fetcher, yahoo_fetcher, av_fetcher

        if name == "get_nse_quote":
            if bypass_cache:
                result = await _fetch_nse_quote_bypass_cache(arguments["symbol"])
            else:
                result = await nse_fetcher.get_quote(arguments["symbol"])
            return ToolResult(
                success=True,
                data=result.model_dump(),
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )

        elif name == "get_nse_index_quote":
            if bypass_cache:
                result = await _fetch_nse_index_quote_bypass_cache(arguments["index_symbol"])
            else:
                result = await nse_fetcher.get_index_quote(arguments["index_symbol"])
            return ToolResult(
                success=True,
                data=result.model_dump(),
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )

        elif name == "get_yahoo_quote":
            market = MarketType(arguments.get("market", "NSE"))
            if bypass_cache:
                result = await _fetch_yahoo_quote_bypass_cache(arguments["symbol"], market)
            else:
                result = await yahoo_fetcher.get_quote(arguments["symbol"], market)
            return ToolResult(
                success=True,
                data=result.model_dump(),
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )

        elif name == "get_av_quote":
            market = MarketType(arguments.get("market", "NSE"))
            if bypass_cache:
                result = await _fetch_av_quote_bypass_cache(arguments["symbol"], market)
            else:
                result = await av_fetcher.get_quote(arguments["symbol"], market)
            return ToolResult(
                success=True,
                data=result.model_dump(),
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )

        elif name == "get_mf_nav":
            scheme_codes = arguments.get("scheme_codes") or [arguments.get("scheme_code")]
            if not scheme_codes:
                return ToolResult(success=False, error="Provide scheme_code or scheme_codes")
            result = await amfi_fetcher.get_navs_for_funds(scheme_codes)
            data = [nav.model_dump() for nav in result.values()]
            return ToolResult(success=True, data=data)

        elif name == "get_nse_historical":
            symbol = arguments["symbol"]
            interval = Interval(arguments.get("interval", "1d"))
            period = Period(arguments.get("period", "1y"))
            result = await nse_fetcher.get_historical_data(symbol, interval, period)
            return ToolResult(success=True, data=result.model_dump())

        elif name == "get_yahoo_historical":
            symbol = arguments["symbol"]
            interval = Interval(arguments.get("interval", "1d"))
            period = Period(arguments.get("period", "1y"))
            market = MarketType(arguments.get("market", "NSE"))
            result = await yahoo_fetcher.get_historical_data(symbol, interval, period, market)
            return ToolResult(success=True, data=result.model_dump())

        elif name == "get_yahoo_index_quote":
            if bypass_cache:
                result = await _fetch_yahoo_quote_bypass_cache(arguments["index_symbol"], MarketType.NSE)
            else:
                result = await yahoo_fetcher.get_index_quote(arguments["index_symbol"])
            return ToolResult(
                success=True,
                data=result.model_dump(),
                data_status=result.data_status.value,
                is_cached=getattr(result, 'is_cached', False),
            )

        elif name in ("get_market_breadth", "get_nse_market_breadth"):
            result = await nse_fetcher.get_market_breadth(arguments.get("index", "NIFTY50"))
            return ToolResult(success=True, data=result.model_dump())

        elif name == "get_nse_sectors":
            result = await nse_fetcher.get_sector_performance()
            data = [s.model_dump() for s in result]
            return ToolResult(success=True, data=data)

        elif name == "search_nse_symbols":
            result = await nse_fetcher.search_symbols(arguments["query"])
            # Convert to JSON serializable format
            return ToolResult(success=True, data=str(result))

        elif name == "search_mf":
            result = await amfi_fetcher.search_funds(arguments["query"], arguments.get("limit", 50))
            return ToolResult(success=True, data=result)

        elif name == "get_mf_by_house":
            result = await amfi_fetcher.get_funds_by_house(arguments["fund_house"].upper())
            return ToolResult(success=True, data=result)

        elif name == "get_mf_by_category":
            result = await amfi_fetcher.get_funds_by_category(arguments["category"])
            return ToolResult(success=True, data=result)

        elif name == "get_mf_scheme_master":
            result = await amfi_fetcher.get_scheme_master()
            return ToolResult(success=True, data=result)

        elif name == "get_yahoo_quotes_batch":
            market = MarketType(arguments.get("market", "NSE"))
            results = await yahoo_fetcher.get_quotes_batch(arguments["symbols"], market)
            data = [r.model_dump() for r in results.values()]
            return ToolResult(success=True, data=data)

        elif name == "get_yahoo_fundamentals":
            market = MarketType(arguments.get("market", "NSE"))
            result = await yahoo_fetcher.get_fundamentals(arguments["symbol"], market)
            return ToolResult(success=True, data=result.model_dump())

        elif name == "get_yahoo_options":
            market = MarketType(arguments.get("market", "NSE"))
            result = await yahoo_fetcher.get_options_chain(arguments["symbol"], market)
            return ToolResult(success=True, data=result)

        elif name == "get_av_historical":
            symbol = arguments["symbol"]
            interval = Interval(arguments.get("interval", "1d"))
            period = Period(arguments.get("period", "1y"))
            market = MarketType(arguments.get("market", "NSE"))
            result = await av_fetcher.get_historical_data(
                symbol, interval, period, market,
                arguments.get("adjusted", True),
            )
            return ToolResult(success=True, data=result.model_dump())

        elif name == "search_av_symbols":
            result = await av_fetcher.search_symbols(arguments["query"], arguments.get("limit", 20))
            return ToolResult(success=True, data=result)

        elif name == "get_av_overview":
            market = MarketType(arguments.get("market", "NSE"))
            result = await av_fetcher.get_company_overview(arguments["symbol"], market)
            return ToolResult(success=True, data=result.model_dump())

        elif name == "get_av_financials":
            market = MarketType(arguments.get("market", "NSE"))
            result = await av_fetcher.get_financial_statements(arguments["symbol"], market)
            return ToolResult(success=True, data=result.model_dump())

        elif name == "get_av_earnings":
            market = MarketType(arguments.get("market", "NSE"))
            result = await av_fetcher.get_earnings(arguments["symbol"], market)
            return ToolResult(success=True, data=result.model_dump())

        elif name == "clear_cache":
            nse_fetcher.clear_cache()
            amfi_fetcher.clear_cache()
            yahoo_fetcher.clear_cache()
            av_fetcher.clear_cache()
            return ToolResult(success=True, data="All caches cleared")

        else:
            return ToolResult(success=False, error=f"Unknown tool: {name}")

    # ===== Quote Endpoints =====

    @app.get("/api/v1/quote/nse/{symbol}", response_model=ToolResult)
    async def get_nse_quote(symbol: str, bypass_cache: bool = False):
        """Get NSE equity quote."""
        try:
            if bypass_cache:
                result = await _fetch_nse_quote_bypass_cache(symbol)
            else:
                result = await nse_fetcher.get_quote(symbol.upper())
            data = result.model_dump()
            return ToolResult(
                success=True,
                data=data,
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )
        except Exception as e:
            logger.error(f"NSE quote error for {symbol}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/quote/index/{index_symbol}", response_model=ToolResult)
    async def get_nse_index_quote(index_symbol: str, bypass_cache: bool = False):
        """Get NSE index quote."""
        try:
            if bypass_cache:
                result = await _fetch_nse_index_quote_bypass_cache(index_symbol)
            else:
                result = await nse_fetcher.get_index_quote(index_symbol.upper())
            data = result.model_dump()
            return ToolResult(
                success=True,
                data=data,
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )
        except Exception as e:
            logger.error(f"NSE index quote error for {index_symbol}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/quote/yahoo/{symbol}", response_model=ToolResult)
    async def get_yahoo_quote(symbol: str, market: str = "NSE", bypass_cache: bool = False):
        """Get Yahoo Finance quote."""
        try:
            market_type = MarketType.NSE if market.upper() == "NSE" else MarketType.BSE
            if bypass_cache:
                result = await _fetch_yahoo_quote_bypass_cache(symbol, market_type)
            else:
                result = await yahoo_fetcher.get_quote(symbol, market_type)
            data = result.model_dump()
            return ToolResult(
                success=True,
                data=data,
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )
        except Exception as e:
            logger.error(f"Yahoo quote error for {symbol}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/quote/av/{symbol}", response_model=ToolResult)
    async def get_av_quote(symbol: str, market: str = "NSE", bypass_cache: bool = False):
        """Get Alpha Vantage quote."""
        try:
            market_type = MarketType.NSE if market.upper() == "NSE" else MarketType.BSE
            if bypass_cache:
                result = await _fetch_av_quote_bypass_cache(symbol, market_type)
            else:
                result = await av_fetcher.get_quote(symbol, market_type)
            data = result.model_dump()
            return ToolResult(
                success=True,
                data=data,
                data_status=result.data_status.value,
                is_cached=result.is_cached,
            )
        except Exception as e:
            logger.error(f"Alpha Vantage quote error for {symbol}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    # ===== Batch Quote Endpoint =====

    @app.post("/api/v1/quote/yahoo/batch", response_model=ToolResult)
    async def get_yahoo_quotes_batch(symbols: list[str], market: str = "NSE"):
        """Get batch quotes from Yahoo Finance."""
        try:
            market_type = MarketType.NSE if market.upper() == "NSE" else MarketType.BSE
            results = await yahoo_fetcher.get_quotes_batch(symbols, market_type)
            data = [r.model_dump() for r in results.values()]
            return ToolResult(
                success=True,
                data=data,
            )
        except Exception as e:
            logger.error(f"Yahoo batch quote error: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    # ===== Mutual Fund Endpoints =====

    @app.get("/api/v1/mf/nav/{scheme_code}", response_model=ToolResult)
    async def get_mf_nav(scheme_code: str):
        """Get mutual fund NAV."""
        try:
            result = await amfi_fetcher.get_navs_for_funds([scheme_code])
            navs = list(result.values())
            data = [nav.model_dump() for nav in navs]
            return ToolResult(success=True, data=data)
        except Exception as e:
            logger.error(f"MF NAV error for {scheme_code}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/mf/search", response_model=ToolResult)
    async def search_mf(query: str, limit: int = 50):
        """Search mutual funds."""
        try:
            result = await amfi_fetcher.search_funds(query, limit)
            return ToolResult(success=True, data=result)
        except Exception as e:
            logger.error(f"MF search error for {query}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/mf/house/{fund_house}", response_model=ToolResult)
    async def get_mf_by_house(fund_house: str):
        """Get funds by fund house."""
        try:
            result = await amfi_fetcher.get_funds_by_house(fund_house.upper())
            return ToolResult(success=True, data=result)
        except Exception as e:
            logger.error(f"MF house error for {fund_house}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    # ===== Market Breadth & Sector Endpoints =====

    @app.get("/api/v1/market/breadth", response_model=ToolResult)
    async def get_market_breadth(index: str = "NIFTY50"):
        """Get market breadth indicators."""
        try:
            result = await nse_fetcher.get_market_breadth(index.upper())
            return ToolResult(success=True, data=result.model_dump())
        except Exception as e:
            logger.error(f"Market breadth error for {index}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/market/sectors", response_model=ToolResult)
    async def get_sectors():
        """Get sector performance."""
        try:
            result = await nse_fetcher.get_sector_performance()
            data = [s.model_dump() for s in result]
            return ToolResult(success=True, data=data)
        except Exception as e:
            logger.error(f"Sectors error: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    @app.get("/api/v1/mcp/status", response_model=ToolResult)
    async def get_mcp_status():
        """Check MCP server status and available tools."""
        try:
            from .server import TOOLS
            return ToolResult(
                success=True,
                data={
                    "server": "indian-market-mcp",
                    "status": "connected",
                    "tools_count": len(TOOLS),
                    "tools": [t.name for t in TOOLS],
                }
            )
        except Exception as e:
            logger.error(f"MCP status error: {e}")
            raise HTTPException(status_code=500, detail=str(e))

    class ToolCallRequest(BaseModel):
        """Request body for tool call."""
        name: str
        arguments: dict[str, Any] = Field(default_factory=dict)
        bypass_cache: bool = False

    @app.post("/api/v1/tools/call", response_model=ToolResult)
    async def call_tool(request: ToolCallRequest):
        """Generic tool call endpoint with JSON body."""
        try:
            result = await _call_tool_by_name(request.name, request.arguments or {}, request.bypass_cache)
            return result
        except Exception as e:
            logger.error(f"Tool call error for {request.name}: {e}")
            raise HTTPException(status_code=400, detail=str(e))

    # ===== Simplified Tool Endpoints =====

    @app.get("/api/v1/tools/nse/quote/{symbol}", response_model=ToolResult)
    async def get_nse_quote_simple(symbol: str, bypass_cache: bool = False):
        """Get NSE equity quote - simplified endpoint."""
        return await get_nse_quote(symbol, bypass_cache=bypass_cache)

    @app.get("/api/v1/tools/yahoo/quote/{symbol}", response_model=ToolResult)
    async def get_yahoo_quote_simple(symbol: str, market: str = "NSE", bypass_cache: bool = False):
        """Get Yahoo Finance quote - simplified endpoint."""
        return await get_yahoo_quote(symbol, market, bypass_cache=bypass_cache)

    @app.get("/api/v1/tools/av/quote/{symbol}", response_model=ToolResult)
    async def get_av_quote_simple(symbol: str, market: str = "NSE", bypass_cache: bool = False):
        """Get Alpha Vantage quote - simplified endpoint."""
        return await get_av_quote(symbol, market, bypass_cache=bypass_cache)

    return app


# Create app instance for import
app = create_app()