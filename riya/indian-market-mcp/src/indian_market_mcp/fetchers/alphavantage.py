"""Alpha Vantage data fetcher."""

import logging
from datetime import date, datetime
from decimal import Decimal
from typing import Any, Optional
import httpx

from ..config import get_settings
from ..models import (
    Quote, HistoricalData, HistoricalBar, SearchResult,
    Interval, Period, MarketType, DataStatus
)
from .base import BaseFetcher

logger = logging.getLogger(__name__)
settings = get_settings()


class AlphaVantageFetcher(BaseFetcher):
    """Fetcher for Alpha Vantage data (global + Indian markets)."""

    BASE_URL = "https://www.alphavantage.co/query"

    # Function mappings
    FUNCTIONS = {
        "quote": "GLOBAL_QUOTE",
        "daily": "TIME_SERIES_DAILY",
        "daily_adjusted": "TIME_SERIES_DAILY_ADJUSTED",
        "weekly": "TIME_SERIES_WEEKLY",
        "monthly": "TIME_SERIES_MONTHLY",
        "intraday": "TIME_SERIES_INTRADAY",
        "search": "SYMBOL_SEARCH",
        "overview": "OVERVIEW",
        "income_statement": "INCOME_STATEMENT",
        "balance_sheet": "BALANCE_SHEET",
        "cash_flow": "CASH_FLOW",
        "earnings": "EARNINGS",
    }

    # Interval mappings
    INTERVAL_MAP = {
        Interval.ONE_MIN: "1min",
        Interval.FIVE_MIN: "5min",
        Interval.FIFTEEN_MIN: "15min",
        Interval.THIRTY_MIN: "30min",
        Interval.ONE_HOUR: "60min",
    }

    def __init__(self, cache_ttl: Optional[int] = None):
        super().__init__(cache_ttl)
        self.api_key = settings.alpha_vantage_api_key

    @property
    def rate_limit(self) -> int:
        return settings.alpha_vantage_rate_limit

    @property
    def source_name(self) -> str:
        return "Alpha Vantage"

    def _check_api_key(self):
        """Check if API key is configured."""
        if not self.api_key or self.api_key == "your_alpha_vantage_key_here":
            raise ValueError("Alpha Vantage API key not configured. Set ALPHA_VANTAGE_API_KEY in .env")

    def _normalize_symbol(self, symbol: str, market: MarketType = MarketType.NSE) -> str:
        """Normalize symbol for Alpha Vantage (uses NSE: prefix for Indian stocks)."""
        symbol = symbol.upper().strip()
        if market == MarketType.NSE and not symbol.startswith("NSE:"):
            return f"NSE:{symbol}"
        elif market == MarketType.BSE and not symbol.startswith("BSE:"):
            return f"BSE:{symbol}"
        return symbol

    async def _get(self, params: dict) -> dict:
        """GET request to Alpha Vantage API."""
        self._check_api_key()
        params["apikey"] = self.api_key
        try:
            response = await self._rate_limited_request("GET", self.BASE_URL, params=params)
        except Exception as exc:
            # Never leak apikey query param inside exception text/logs.
            safe_msg = str(exc).replace(self.api_key, "<redacted>") if self.api_key else str(exc)
            raise RuntimeError(f"Alpha Vantage request failed: {safe_msg}") from None
        data = response.json()

        # Check for API errors
        if "Error Message" in data:
            raise ValueError(data["Error Message"])
        if "Note" in data:
            raise ValueError(f"API limit: {data['Note']}")
        if "Information" in data:
            raise ValueError(data["Information"])

        return data

    # ===== Quotes =====

    async def get_quote(self, symbol: str, market: MarketType = MarketType.NSE) -> Quote:
        """Get real-time quote."""
        av_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("quote", av_symbol)

        async def _fetch():
            data = await self._get({
                "function": self.FUNCTIONS["quote"],
                "symbol": av_symbol,
            })
            return self._parse_quote(data, symbol, market)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _parse_quote(self, data: dict, symbol: str, market: MarketType) -> Quote:
        """Parse Alpha Vantage quote response."""
        quote_data = data.get("Global Quote", {})
        if not quote_data:
            raise ValueError(f"No quote data for {symbol}")

        now = datetime.now()
        return Quote(
            symbol=symbol.upper(),
            name=quote_data.get("01. symbol"),
            last_price=Decimal(quote_data.get("05. price", "0")),
            change=Decimal(quote_data.get("09. change", "0")),
            change_percent=Decimal(quote_data.get("10. change percent", "0%").replace("%", "")),
            open_price=Decimal(quote_data.get("02. open", "0")) if quote_data.get("02. open") else None,
            high_price=Decimal(quote_data.get("03. high", "0")) if quote_data.get("03. high") else None,
            low_price=Decimal(quote_data.get("04. low", "0")) if quote_data.get("04. low") else None,
            prev_close=Decimal(quote_data.get("08. previous close", "0")) if quote_data.get("08. previous close") else None,
            volume=int(quote_data.get("06. volume", "0")) if quote_data.get("06. volume") else None,
            timestamp=now,
            market=market,
            source="Alpha Vantage",
            retrieved_at=now,
            data_status=DataStatus.LIVE,
        )

    # ===== Historical Data =====

    async def get_historical_data(
        self,
        symbol: str,
        interval: Interval = Interval.ONE_DAY,
        period: Period = Period.ONE_YEAR,
        market: MarketType = MarketType.NSE,
        adjusted: bool = True,
    ) -> HistoricalData:
        """Get historical OHLCV data."""
        av_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("historical", av_symbol, interval, period, adjusted)

        async def _fetch():
            if interval in [Interval.ONE_MIN, Interval.FIVE_MIN, Interval.FIFTEEN_MIN, Interval.THIRTY_MIN, Interval.ONE_HOUR]:
                function = self.FUNCTIONS["intraday"]
                params = {
                    "function": function,
                    "symbol": av_symbol,
                    "interval": self.INTERVAL_MAP[interval],
                    "outputsize": "full" if period in [Period.FIVE_YEARS, Period.TEN_YEARS, Period.MAX] else "compact",
                }
            else:
                function = self.FUNCTIONS["daily_adjusted"] if adjusted else self.FUNCTIONS["daily"]
                params = {
                    "function": function,
                    "symbol": av_symbol,
                    "outputsize": "full" if period in [Period.FIVE_YEARS, Period.TEN_YEARS, Period.MAX] else "compact",
                }

            data = await self._get(params)
            return self._parse_historical(data, symbol, interval, period, adjusted)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _parse_historical(self, data: dict, symbol: str, interval: Interval, period: Period, adjusted: bool) -> HistoricalData:
        """Parse historical data response."""
        # Find time series key
        ts_key = None
        for key in data.keys():
            if "Time Series" in key:
                ts_key = key
                break

        if not ts_key:
            raise ValueError(f"No time series data found for {symbol}")

        ts_data = data[ts_key]
        bars = []

        for timestamp_str, values in ts_data.items():
            try:
                ts = datetime.strptime(timestamp_str, "%Y-%m-%d %H:%M:%S" if " " in timestamp_str else "%Y-%m-%d")

                if adjusted and "5. adjusted close" in values:
                    close = Decimal(values["5. adjusted close"])
                else:
                    close = Decimal(values["4. close"])

                bars.append(HistoricalBar(
                    timestamp=ts,
                    open=Decimal(values["1. open"]),
                    high=Decimal(values["2. high"]),
                    low=Decimal(values["3. low"]),
                    close=close,
                    volume=int(values["6. volume"] if "6. volume" in values else values["5. volume"]),
                    adjusted_close=Decimal(values["5. adjusted close"]) if adjusted and "5. adjusted close" in values else None,
                ))
            except Exception as e:
                logger.debug(f"[AlphaVantage] Failed to parse bar: {e}")
                continue

        # Sort by timestamp
        bars.sort(key=lambda b: b.timestamp)

        return HistoricalData(
            symbol=symbol.upper(),
            interval=interval,
            period=period,
            bars=bars,
            source="Alpha Vantage",
        )

    # ===== Search =====

    async def search_symbols(self, query: str, limit: int = 20) -> list[SearchResult]:
        """Search for symbols."""
        cache_key = self._get_cache_key("search", query, limit)

        async def _fetch():
            data = await self._get({
                "function": self.FUNCTIONS["search"],
                "keywords": query,
            })

            results = []
            for match in data.get("bestMatches", [])[:limit]:
                symbol = match.get("1. symbol", "")
                name = match.get("2. name", "")
                type_ = match.get("3. type", "")
                region = match.get("4. region", "")
                currency = match.get("8. currency", "INR")

                # Determine exchange from symbol prefix
                exchange = "NSE" if symbol.startswith("NSE:") else "BSE" if symbol.startswith("BSE:") else region

                # Clean symbol
                clean_symbol = symbol.replace("NSE:", "").replace("BSE:", "")

                results.append(SearchResult(
                    symbol=clean_symbol,
                    name=name,
                    type="equity" if type_ == "Equity" else type_.lower(),
                    exchange=exchange,
                    currency=currency,
                ))

            return results

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== Fundamentals =====

    async def get_company_overview(self, symbol: str, market: MarketType = MarketType.NSE) -> dict[str, Any]:
        """Get company overview/fundamentals."""
        av_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("overview", av_symbol)

        async def _fetch():
            data = await self._get({
                "function": self.FUNCTIONS["overview"],
                "symbol": av_symbol,
            })
            return data

        return await self.get_cached_or_fetch(cache_key, _fetch)

    async def get_financial_statements(self, symbol: str, market: MarketType = MarketType.NSE) -> dict[str, Any]:
        """Get financial statements (income, balance sheet, cash flow)."""
        av_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("financials", av_symbol)

        async def _fetch():
            # Fetch all three statements in parallel
            income_task = self._get({
                "function": self.FUNCTIONS["income_statement"],
                "symbol": av_symbol,
            })
            balance_task = self._get({
                "function": self.FUNCTIONS["balance_sheet"],
                "symbol": av_symbol,
            })
            cashflow_task = self._get({
                "function": self.FUNCTIONS["cash_flow"],
                "symbol": av_symbol,
            })

            import asyncio
            income, balance, cashflow = await asyncio.gather(income_task, balance_task, cashflow_task)

            return {
                "income_statement": income.get("annualReports", []),
                "balance_sheet": balance.get("annualReports", []),
                "cash_flow": cashflow.get("annualReports", []),
                "quarterly_income": income.get("quarterlyReports", []),
                "quarterly_balance": balance.get("quarterlyReports", []),
                "quarterly_cashflow": cashflow.get("quarterlyReports", []),
            }

        return await self.get_cached_or_fetch(cache_key, _fetch)

    async def get_earnings(self, symbol: str, market: MarketType = MarketType.NSE) -> dict[str, Any]:
        """Get earnings data."""
        av_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("earnings", av_symbol)

        async def _fetch():
            data = await self._get({
                "function": self.FUNCTIONS["earnings"],
                "symbol": av_symbol,
            })
            return data

        return await self.get_cached_or_fetch(cache_key, _fetch)