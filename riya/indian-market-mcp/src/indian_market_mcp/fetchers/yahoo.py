"""Yahoo Finance data fetcher using yfinance library."""

import logging
import urllib.parse
import warnings
from datetime import date, datetime
from decimal import Decimal
from enum import Enum
from typing import Any, Optional
import httpx

from ..config import get_settings
from ..models import (
    Quote, HistoricalData, HistoricalBar, IndexQuote,
    SearchResult, Interval, Period, MarketType, DataStatus,
    safe_finite_decimal,
)
from .base import BaseFetcher

logger = logging.getLogger(__name__)
settings = get_settings()

# Lazy-loaded so server.py finishes MCP initialize handshake in seconds instead of paying
# ~28s pandas/yfinance cold import before responding to stdio initialize!
yf = None
pd = None


def _ensure_yf():
    global yf, pd
    if yf is None:
        warnings.filterwarnings("ignore", category=DeprecationWarning, module="yfinance")
        import yfinance as _yf
        import pandas as _pd
        yf = _yf
        pd = _pd
    return yf


class DataSource(str, Enum):
    """Data source enumeration."""
    YAHOO_FINANCE = "Yahoo Finance"
    NSE_INDIA = "NSE India"
    AMFI = "AMFI"
    ALPHA_VANTAGE = "Alpha Vantage"


class YahooFinanceFetcher(BaseFetcher):
    """Fetcher for Yahoo Finance data (global + Indian markets)."""

    # Indian market suffixes for Yahoo Finance
    NSE_SUFFIX = ".NS"
    BSE_SUFFIX = ".BO"

    # Indian index symbol mapping (verified working symbols)
    INDEX_MAP = {
        "NIFTY50": "^NSEI",
        "NIFTY 50": "^NSEI",
        "INDIAVIX": "^INDIAVIX",
        "INDIA VIX": "^INDIAVIX",
        "NIFTYBANK": "^NSEBANK",
        "NIFTY BANK": "^NSEBANK",
        "NIFTYIT": "^CNXIT",
        "NIFTYPHARMA": "^CNXPHARMA",
        "NIFTYAUTO": "^CNXAUTO",
        "NIFTYFMCG": "^CNXFMCG",
        "NIFTYMETAL": "^CNXMETAL",
        "NIFTYREALTY": "^CNXREALTY",
        "NIFTYMEDIA": "^CNXMEDIA",
        "NIFTYENERGY": "^CNXENERGY",
        "NIFTYINFRA": "^CNXINFRA",
        "SENSEX": "^BSESN",
        "NIFTYNEXT50": "^NSMIDCP",
        "NIFTYMIDCAP150": "^CNXMIDCAP",
        "NIFTYSMLCAP250": "^CNXSMLCAP",
    }

    def __init__(self, cache_ttl: Optional[int] = None):
        super().__init__(cache_ttl)

    @property
    def rate_limit(self) -> int:
        return settings.yfinance_rate_limit

    @property
    def source_name(self) -> str:
        return DataSource.YAHOO_FINANCE.value

    def _normalize_symbol(self, symbol: str, market: MarketType = MarketType.NSE) -> str:
        """Normalize symbol for Yahoo Finance."""
        symbol = symbol.upper().strip()
        if market == MarketType.NSE and not symbol.endswith(self.NSE_SUFFIX):
            return f"{symbol}{self.NSE_SUFFIX}"
        elif market == MarketType.BSE and not symbol.endswith(self.BSE_SUFFIX):
            return f"{symbol}{self.BSE_SUFFIX}"
        return symbol

    def _denormalize_symbol(self, symbol: str) -> tuple[str, MarketType]:
        """Extract base symbol and market from Yahoo symbol."""
        if symbol.endswith(self.NSE_SUFFIX):
            return symbol[:-len(self.NSE_SUFFIX)], MarketType.NSE
        elif symbol.endswith(self.BSE_SUFFIX):
            return symbol[:-len(self.BSE_SUFFIX)], MarketType.BSE
        return symbol, MarketType.NSE

    def _validate_price_data(self, info: dict, fast_info: Any, symbol: str) -> tuple[Optional[Decimal], Optional[Decimal], Optional[Decimal]]:
        """
        Validate and extract finite price data from yfinance response.
        Returns (last_price, prev_close, change_pct) or (None, None, None) if unavailable.
        Never returns NaN/Infinity and never estimates missing prices.
        """
        last_price = None
        for field in ["last_price", "currentPrice", "regularMarketPrice"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            dec = safe_finite_decimal(val)
            if dec is not None and dec != 0:
                last_price = dec
                break

        prev_close = None
        for field in ["previous_close", "regularMarketPreviousClose", "previousClose"]:
            val = fast_info.get(field) if hasattr(fast_info, 'get') else None
            if val is None:
                val = info.get(field)
            dec = safe_finite_decimal(val)
            if dec is not None and dec != 0:
                prev_close = dec
                break

        if last_price is None or prev_close is None:
            logger.warning(f"[Yahoo] Missing/non-finite price data for {symbol}: last_price={last_price}, prev_close={prev_close}")
            return last_price, prev_close, None

        change = last_price - prev_close
        change_pct = (change / prev_close * Decimal("100")) if prev_close != 0 else None

        return last_price, prev_close, safe_finite_decimal(change_pct)

    # ===== Quotes =====

    async def get_quote(self, symbol: str, market: MarketType = MarketType.NSE) -> Quote:
        """Get real-time quote via direct Yahoo Finance v8 Chart API (httpx, zero yfinance/pandas)."""
        yahoo_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("quote", yahoo_symbol)

        async def _fetch():
            retrieved_at = datetime.now()
            meta, ind, err = await self._fetch_yahoo_chart_meta(yahoo_symbol)
            if err or not meta:
                if err:
                    logger.warning(f"[Yahoo/httpx] Quote '{yahoo_symbol}' unavailable: {err}")
                return Quote(
                    symbol=symbol.upper(),
                    name=symbol.upper(),
                    last_price=None,
                    change=None,
                    change_percent=None,
                    open_price=None,
                    high_price=None,
                    low_price=None,
                    prev_close=None,
                    volume=None,
                    timestamp=retrieved_at,
                    market=market,
                    source=DataSource.YAHOO_FINANCE.value,
                    retrieved_at=retrieved_at,
                    data_status=DataStatus.UNAVAILABLE,
                )

            closes = (ind or {}).get("close") or []
            last_price = safe_finite_decimal(meta.get("regularMarketPrice"))
            data_status = DataStatus.LIVE
            if last_price is None:
                last_price = self._last_finite(closes)
                data_status = DataStatus.DELAYED if last_price is not None else DataStatus.UNAVAILABLE

            prev_close = (
                safe_finite_decimal(meta.get("chartPreviousClose"))
                or safe_finite_decimal(meta.get("previousClose"))
                or self._prev_finite(closes)
            )
            open_price = safe_finite_decimal(meta.get("regularMarketOpen")) or self._last_finite((ind or {}).get("open"))
            high_price = safe_finite_decimal(meta.get("regularMarketDayHigh")) or self._last_finite((ind or {}).get("high"))
            low_price = safe_finite_decimal(meta.get("regularMarketDayLow")) or self._last_finite((ind or {}).get("low"))
            vol_raw = meta.get("regularMarketVolume")
            volume = int(vol_raw) if isinstance(vol_raw, (int, float)) and safe_finite_decimal(vol_raw) is not None else None

            safe_change = (
                safe_finite_decimal(last_price - prev_close)
                if (last_price is not None and prev_close is not None)
                else None
            )
            safe_pct = (
                safe_finite_decimal((last_price - prev_close) / prev_close * Decimal("100"))
                if (last_price is not None and prev_close is not None and prev_close != 0)
                else None
            )

            return Quote(
                symbol=symbol.upper(),
                name=str(meta.get("longName") or meta.get("shortName") or symbol.upper()),
                last_price=last_price,
                change=safe_change,
                change_percent=safe_pct,
                open_price=open_price,
                high_price=high_price,
                low_price=low_price,
                prev_close=prev_close,
                volume=volume,
                timestamp=retrieved_at,
                market=market,
                source=DataSource.YAHOO_FINANCE.value,
                retrieved_at=retrieved_at,
                data_status=data_status,
            )

        return await self.get_cached_or_fetch(cache_key, _fetch)

    async def get_quotes_batch(self, symbols: list[str], market: MarketType = MarketType.NSE) -> dict[str, Quote]:
        """Get quotes for multiple symbols efficiently with deduplication."""
        # Deduplicate input symbols
        unique_symbols = list(dict.fromkeys(symbols))  # Preserves order
        yahoo_symbols = [self._normalize_symbol(s, market) for s in unique_symbols]
        cache_key = self._get_cache_key("quotes_batch", tuple(sorted(yahoo_symbols)))

        async def _fetch():
            _ensure_yf()
            retrieved_at = datetime.now()
            tickers = yf.Tickers(" ".join(yahoo_symbols))
            results = {}

            for yahoo_symbol in yahoo_symbols:
                try:
                    ticker = tickers.tickers[yahoo_symbol]
                    info = ticker.info

                    try:
                        fast_info = ticker.fast_info
                    except Exception:
                        fast_info = {}

                    base_symbol, _ = self._denormalize_symbol(yahoo_symbol)
                    last_price, prev_close, change_pct = self._validate_price_data(info, fast_info, base_symbol)

                    if last_price is None:
                        results[base_symbol] = Quote(
                            symbol=base_symbol,
                            name=info.get("longName") or info.get("shortName"),
                            last_price=Decimal("0"),
                            change=Decimal("0"),
                            change_percent=Decimal("0"),
                            open_price=None,
                            high_price=None,
                            low_price=None,
                            prev_close=None,
                            volume=None,
                            timestamp=retrieved_at,
                            market=market,
                            source=DataSource.YAHOO_FINANCE.value,
                            retrieved_at=retrieved_at,
                            data_status=DataStatus.UNAVAILABLE,
                        )
                        continue

                    open_price = info.get("regularMarketOpen")
                    high_price = info.get("regularMarketDayHigh")
                    low_price = info.get("regularMarketDayLow")
                    volume = info.get("regularMarketVolume")

                    results[base_symbol] = Quote(
                        symbol=base_symbol,
                        name=info.get("longName") or info.get("shortName"),
                        last_price=last_price,
                        change=last_price - prev_close,
                        change_percent=change_pct,
                        open_price=Decimal(str(open_price)) if open_price is not None else None,
                        high_price=Decimal(str(high_price)) if high_price is not None else None,
                        low_price=Decimal(str(low_price)) if low_price is not None else None,
                        prev_close=prev_close,
                        volume=volume if volume is not None else None,
                        timestamp=retrieved_at,
                        market=market,
                        source=DataSource.YAHOO_FINANCE.value,
                        retrieved_at=retrieved_at,
                        data_status=DataStatus.LIVE,
                    )
                except Exception as e:
                    logger.warning(f"[Yahoo] Failed to fetch quote for {yahoo_symbol}: {e}")
                    continue

            return results

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== Historical Data =====

    async def get_historical_data(
        self,
        symbol: str,
        interval: Interval = Interval.ONE_DAY,
        period: Period = Period.ONE_YEAR,
        market: MarketType = MarketType.NSE,
    ) -> HistoricalData:
        """Get historical OHLCV data."""
        yahoo_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("historical", yahoo_symbol, interval, period)

        async def _fetch():
            _ensure_yf()
            ticker = yf.Ticker(yahoo_symbol)
            hist = ticker.history(period=period.value, interval=interval.value)

            bars = []
            for idx, row in hist.iterrows():
                try:
                    bars.append(HistoricalBar(
                        timestamp=idx.to_pydatetime() if hasattr(idx, 'to_pydatetime') else idx,
                        open=Decimal(str(row["Open"])),
                        high=Decimal(str(row["High"])),
                        low=Decimal(str(row["Low"])),
                        close=Decimal(str(row["Close"])),
                        volume=int(row["Volume"]),
                        adjusted_close=Decimal(str(row["Close"])),
                    ))
                except Exception:
                    continue

            return HistoricalData(
                symbol=symbol.upper(),
                interval=interval,
                period=period,
                bars=bars,
                source=DataSource.YAHOO_FINANCE.value,
            )

        return await self.get_cached_or_fetch(cache_key, _fetch)

    async def get_historical_data_range(
        self,
        symbol: str,
        start: date,
        end: date,
        interval: Interval = Interval.ONE_DAY,
        market: MarketType = MarketType.NSE,
    ) -> HistoricalData:
        """Get historical data for specific date range."""
        yahoo_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("historical_range", yahoo_symbol, start, end, interval)

        async def _fetch():
            _ensure_yf()
            ticker = yf.Ticker(yahoo_symbol)
            hist = ticker.history(start=start, end=end, interval=interval.value)

            bars = []
            for idx, row in hist.iterrows():
                try:
                    bars.append(HistoricalBar(
                        timestamp=idx.to_pydatetime() if hasattr(idx, 'to_pydatetime') else idx,
                        open=Decimal(str(row["Open"])),
                        high=Decimal(str(row["High"])),
                        low=Decimal(str(row["Low"])),
                        close=Decimal(str(row["Close"])),
                        volume=int(row["Volume"]),
                        adjusted_close=Decimal(str(row["Close"])),
                    ))
                except Exception:
                    continue

            return HistoricalData(
                symbol=symbol.upper(),
                interval=interval,
                period=Period.ONE_DAY,
                bars=bars,
                source=DataSource.YAHOO_FINANCE.value,
            )

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== Yahoo Finance v8 Lightweight HTTP Chart Helper =====

    async def _fetch_yahoo_chart_meta(self, yahoo_symbol: str, timeout_s: float = 8.0) -> tuple[Optional[dict[str, Any]], Optional[dict[str, Any]], Optional[str]]:
        """Fetch chart metadata + recent closes directly from Yahoo Finance v8 via httpx.

        Zero yfinance/pandas import overhead. Never estimates missing prices.
        Returns (meta_dict, indicators_dict, error_or_none).
        """
        url = (
            f"https://query1.finance.yahoo.com/v8/finance/chart/"
            f"{urllib.parse.quote(yahoo_symbol, safe='')}?interval=1d&range=5d"
        )
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36",
            "Accept": "application/json",
        }
        try:
            async with httpx.AsyncClient(timeout=timeout_s, follow_redirects=True) as client:
                resp = await client.get(url, headers=headers)
            if resp.status_code != 200:
                return None, None, f"HTTP {resp.status_code} from Yahoo Finance chart API"
            payload = resp.json()
            chart = (payload or {}).get("chart") or {}
            if chart.get("error"):
                return None, None, str(chart["error"])
            results = chart.get("result") or []
            if not results:
                return None, None, f"No chart result for symbol '{yahoo_symbol}'"
            res0 = results[0] or {}
            meta = res0.get("meta") or {}
            quote_ind = ((res0.get("indicators") or {}).get("quote") or [{}])[0] or {}
            return meta, quote_ind, None
        except httpx.TimeoutException as exc:
            return None, None, f"Timeout fetching '{yahoo_symbol}': {exc}"
        except httpx.HTTPError as exc:
            return None, None, f"HTTP error fetching '{yahoo_symbol}': {exc}"
        except Exception as exc:
            return None, None, f"Unexpected error fetching '{yahoo_symbol}': {type(exc).__name__}: {exc}"

    @staticmethod
    def _last_finite(seq: Any) -> Optional[Decimal]:
        """Return the last finite Decimal in a sequence, or None."""
        if not isinstance(seq, list):
            return None
        for val in reversed(seq):
            d = safe_finite_decimal(val)
            if d is not None:
                return d
        return None

    @staticmethod
    def _prev_finite(seq: Any) -> Optional[Decimal]:
        """Return the second-to-last finite Decimal in a sequence, or None."""
        if not isinstance(seq, list):
            return None
        found = 0
        for val in reversed(seq):
            d = safe_finite_decimal(val)
            if d is not None:
                found += 1
                if found == 2:
                    return d
        return None

    # ===== Index Quotes (Lightweight httpx — zero yfinance/pandas overhead!) =====

    async def get_index_quote(self, index_symbol: str) -> IndexQuote:
        """Get index quote via direct Yahoo Finance v8 Chart API (httpx, sub-second warm)."""
        yahoo_symbol = self.INDEX_MAP.get(index_symbol.upper().strip(), index_symbol.strip())
        cache_key = self._get_cache_key("index_quote", yahoo_symbol)

        async def _fetch():
            retrieved_at = datetime.now()
            meta, ind, err = await self._fetch_yahoo_chart_meta(yahoo_symbol)
            if err or not meta:
                if err:
                    logger.warning(f"[Yahoo/httpx] Index '{yahoo_symbol}' unavailable: {err}")
                return IndexQuote(
                    symbol=index_symbol.upper(),
                    name=index_symbol.upper(),
                    last_price=None,
                    change=None,
                    change_percent=None,
                    open_price=None,
                    high_price=None,
                    low_price=None,
                    prev_close=None,
                    timestamp=retrieved_at,
                    source=DataSource.YAHOO_FINANCE.value,
                    retrieved_at=retrieved_at,
                    data_status=DataStatus.UNAVAILABLE,
                )

            closes = (ind or {}).get("close") or []
            last_price = safe_finite_decimal(meta.get("regularMarketPrice"))
            data_status = DataStatus.LIVE
            if last_price is None:
                last_price = self._last_finite(closes)
                data_status = DataStatus.DELAYED if last_price is not None else DataStatus.UNAVAILABLE

            prev_close = (
                safe_finite_decimal(meta.get("chartPreviousClose"))
                or safe_finite_decimal(meta.get("previousClose"))
                or self._prev_finite(closes)
            )
            open_price = safe_finite_decimal(meta.get("regularMarketOpen")) or self._last_finite((ind or {}).get("open"))
            high_price = safe_finite_decimal(meta.get("regularMarketDayHigh")) or self._last_finite((ind or {}).get("high"))
            low_price = safe_finite_decimal(meta.get("regularMarketDayLow")) or self._last_finite((ind or {}).get("low"))
            year_high = safe_finite_decimal(meta.get("fiftyTwoWeekHigh"))
            year_low = safe_finite_decimal(meta.get("fiftyTwoWeekLow"))

            safe_change = (
                safe_finite_decimal(last_price - prev_close)
                if (last_price is not None and prev_close is not None)
                else None
            )
            safe_pct = (
                safe_finite_decimal((last_price - prev_close) / prev_close * Decimal("100"))
                if (last_price is not None and prev_close is not None and prev_close != 0)
                else None
            )

            if last_price is None:
                data_status = DataStatus.UNAVAILABLE

            return IndexQuote(
                symbol=index_symbol.upper(),
                name=str(meta.get("longName") or meta.get("shortName") or index_symbol.upper()),
                last_price=last_price,
                change=safe_change,
                change_percent=safe_pct,
                open_price=open_price,
                high_price=high_price,
                low_price=low_price,
                prev_close=prev_close,
                year_high=year_high,
                year_low=year_low,
                timestamp=retrieved_at,
                source=DataSource.YAHOO_FINANCE.value,
                retrieved_at=retrieved_at,
                data_status=data_status,
            )

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== Search =====

    async def search_symbols(self, query: str, limit: int = 20) -> list[SearchResult]:
        """Search for symbols using Yahoo Finance search."""
        cache_key = self._get_cache_key("search", query, limit)

        async def _fetch():
            _ensure_yf()
            results = []
            try:
                ticker = yf.Ticker(query.upper())
                info = ticker.info
                if info and info.get("symbol"):
                    base_symbol, market = self._denormalize_symbol(info["symbol"])
                    results.append(SearchResult(
                        symbol=base_symbol,
                        name=info.get("longName") or info.get("shortName") or query,
                        type="equity",
                        exchange="NSE" if market == MarketType.NSE else "BSE",
                    ))
            except Exception:
                pass

            return results[:limit]

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== Fundamentals =====

    async def get_fundamentals(self, symbol: str, market: MarketType = MarketType.NSE) -> dict[str, Any]:
        """Get fundamental data for a stock."""
        yahoo_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("fundamentals", yahoo_symbol)

        async def _fetch():
            _ensure_yf()
            ticker = yf.Ticker(yahoo_symbol)
            info = ticker.info

            fundamentals = {
                "symbol": symbol.upper(),
                "name": info.get("longName"),
                "sector": info.get("sector"),
                "industry": info.get("industry"),
                "market_cap": info.get("marketCap"),
                "enterprise_value": info.get("enterpriseValue"),
                "pe_ratio": info.get("trailingPE"),
                "forward_pe": info.get("forwardPE"),
                "pb_ratio": info.get("priceToBook"),
                "ps_ratio": info.get("priceToSalesTrailing12Months"),
                "dividend_yield": info.get("dividendYield"),
                "beta": info.get("beta"),
                "eps": info.get("trailingEps"),
                "forward_eps": info.get("forwardEps"),
                "book_value": info.get("bookValue"),
                "debt_to_equity": info.get("debtToEquity"),
                "roe": info.get("returnOnEquity"),
                "roa": info.get("returnOnAssets"),
                "profit_margin": info.get("profitMargins"),
                "revenue_growth": info.get("revenueGrowth"),
                "earnings_growth": info.get("earningsGrowth"),
                "free_cash_flow": info.get("freeCashflow"),
                "operating_cash_flow": info.get("operatingCashflow"),
                "shares_outstanding": info.get("sharesOutstanding"),
                "float_shares": info.get("floatShares"),
                "held_by_institutions": info.get("heldPercentInstitutions"),
                "held_by_insiders": info.get("heldPercentInsiders"),
                "source": DataSource.YAHOO_FINANCE.value,
                "retrieved_at": datetime.now().isoformat(),
            }

            return {k: v for k, v in fundamentals.items() if v is not None}

        return await self.get_cached_or_fetch(cache_key, _fetch)

    # ===== Options =====

    async def get_options_chain(self, symbol: str, market: MarketType = MarketType.NSE) -> dict[str, Any]:
        """Get options chain data."""
        yahoo_symbol = self._normalize_symbol(symbol, market)
        cache_key = self._get_cache_key("options", yahoo_symbol)

        async def _fetch():
            _ensure_yf()
            ticker = yf.Ticker(yahoo_symbol)
            try:
                expirations = ticker.options
                if not expirations:
                    return {"error": "No options data available", "source": DataSource.YAHOO_FINANCE.value}

                nearest_exp = expirations[0]
                chain = ticker.option_chain(nearest_exp)

                return {
                    "symbol": symbol.upper(),
                    "expiration": nearest_exp,
                    "calls": chain.calls.to_dict("records") if not chain.calls.empty else [],
                    "puts": chain.puts.to_dict("records") if not chain.puts.empty else [],
                    "all_expirations": expirations,
                    "source": DataSource.YAHOO_FINANCE.value,
                    "retrieved_at": datetime.now().isoformat(),
                }
            except Exception as e:
                return {"error": str(e), "source": DataSource.YAHOO_FINANCE.value}

        return await self.get_cached_or_fetch(cache_key, _fetch)