"""NSE India data fetcher."""

import asyncio
import logging
from datetime import date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Any, Optional

from curl_cffi.requests import AsyncSession
from curl_cffi.requests.exceptions import RequestException

from ..config import get_settings
from ..models import (
    Quote, HistoricalData, HistoricalBar, IndexQuote,
    MarketBreadth, SectorPerformance, Interval, Period, MarketType, DataStatus
)
from .base import BaseFetcher

logger = logging.getLogger(__name__)
settings = get_settings()


class NSEFetcher(BaseFetcher):
    """Fetcher for NSE India data using browser TLS impersonation."""

    BASE_URL = "https://www.nseindia.com"
    API_BASE = "https://www.nseindia.com/api"

    INDEX_SYMBOL_MAP = {
        "NIFTY50": "NIFTY 50",
        "NIFTY 50": "NIFTY 50",
        "NIFTYBANK": "NIFTY BANK",
        "NIFTY BANK": "NIFTY BANK",
        "NIFTYIT": "NIFTY IT",
        "NIFTYPHARMA": "NIFTY PHARMA",
        "NIFTYAUTO": "NIFTY AUTO",
        "NIFTYFMCG": "NIFTY FMCG",
        "NIFTYMETAL": "NIFTY METAL",
        "NIFTYREALTY": "NIFTY REALTY",
        "NIFTYMEDIA": "NIFTY MEDIA",
        "NIFTYENERGY": "NIFTY ENERGY",
        "NIFTYINFRA": "NIFTY INFRA",
        "NIFTYSMLCAP250": "NIFTY SMALLCAP 250",
        "NIFTYMIDCAP150": "NIFTY MIDCAP 150",
        "INDIAVIX": "INDIA VIX",
    }

    API_HEADERS = {
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.nseindia.com/",
    }

    def __init__(self, cache_ttl: Optional[int] = None):
        super().__init__(cache_ttl)
        self._session_initialized = False
        self._cf_session: Optional[AsyncSession] = None

    @property
    def rate_limit(self) -> int:
        return settings.nse_rate_limit

    @property
    def source_name(self) -> str:
        return "NSE India"

    async def _get_cf_session(self) -> AsyncSession:
        """Lazily create a curl_cffi AsyncSession impersonating Chrome."""
        if self._cf_session is None:
            self._cf_session = AsyncSession(
                impersonate="chrome",
                timeout=settings.request_timeout_seconds,
            )
        return self._cf_session

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        if self._cf_session is not None:
            await self._cf_session.close()
            self._cf_session = None
        await super().__aexit__(exc_type, exc_val, exc_tb)

    async def _initialize_session(self, force: bool = False):
        """Initialize session by visiting NSE homepage to obtain Akamai cookies."""
        if self._session_initialized and not force:
            return

        session = await self._get_cf_session()
        timeout = min(settings.request_timeout_seconds, 20)
        try:
            resp = await session.get(self.BASE_URL, timeout=timeout)
            logger.info(f"[NSE] Homepage status: {resp.status_code}")

            try:
                resp2 = await session.get(
                    f"{self.BASE_URL}/market-data/live-equity-market",
                    timeout=timeout,
                )
                logger.info(f"[NSE] Market data status: {resp2.status_code}")
            except Exception as e:
                logger.warning(f"[NSE] Market data warm-up failed (continuing): {type(e).__name__}: {e}")

            if resp.status_code < 400:
                self._session_initialized = True
            else:
                logger.warning(f"[NSE] Homepage returned HTTP {resp.status_code}")
        except Exception as e:
            logger.warning(f"[NSE] Session initialization failed: {type(e).__name__}: {e}")
            raise

    async def _get(self, endpoint: str, params: Optional[dict] = None) -> Any:
        """GET request to NSE API with Akamai cookie init and single 403 retry."""
        if not self._rate_limit_semaphore:
            self._rate_limit_semaphore = asyncio.Semaphore(self.rate_limit)

        await self._initialize_session()
        url = f"{self.API_BASE}{endpoint}"

        async with self._rate_limit_semaphore:
            session = await self._get_cf_session()
            last_error: Optional[Exception] = None

            for attempt in range(2):
                try:
                    response = await session.get(
                        url,
                        params=params,
                        headers=self.API_HEADERS,
                        timeout=settings.request_timeout_seconds,
                    )
                except RequestException as e:
                    logger.error(f"[NSE] {type(e).__name__} for {url} with params={params}: {e}")
                    last_error = e
                    if attempt == 0:
                        await self._initialize_session(force=True)
                        continue
                    raise

                logger.info(
                    f"[NSE] {endpoint} status: {response.status_code}, "
                    f"content-type: {response.headers.get('content-type')}"
                )

                if response.status_code == 403 and attempt == 0:
                    logger.warning(f"[NSE] 403 for {endpoint}, refreshing session and retrying once")
                    self._session_initialized = False
                    await self._initialize_session(force=True)
                    continue

                if response.status_code >= 400:
                    logger.error(f"[NSE] HTTP {response.status_code} for {url}: {response.text[:300]}")
                    raise RuntimeError(f"NSE HTTP {response.status_code} for {url}")

                try:
                    return response.json()
                except Exception as e:
                    raise RuntimeError(
                        f"NSE returned non-JSON response for {url} "
                        f"(content-type={response.headers.get('content-type')})"
                    ) from e

            raise last_error or RuntimeError(f"NSE request failed for {url}")

    # ===== Helpers =====

    @staticmethod
    def _to_decimal(value: Any, default: Optional[Decimal] = None) -> Optional[Decimal]:
        """Safely convert a value to a finite Decimal (returns default for NaN/Inf/missing)."""
        from ..models import safe_finite_decimal
        parsed = safe_finite_decimal(value)
        return parsed if parsed is not None else default

    # ===== Equity Quotes =====

    async def get_quote(self, symbol: str) -> Quote:
        """Get real-time quote for a symbol via NSE NextApi."""
        symbol_upper = symbol.upper()
        cache_key = self._get_cache_key("quote", symbol_upper)

        async def _fetch():
            data = await self._get(
                "/NextApi/apiClient/GetQuoteApi",
                params={
                    "functionName": "getSymbolData",
                    "marketType": "N",
                    "series": "EQ",
                    "symbol": symbol_upper,
                },
            )
            return self._parse_quote(data, symbol_upper)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _parse_quote(self, data: dict, symbol: str) -> Quote:
        """Parse NSE NextApi quote response (with fallback to legacy shape)."""
        try:
            if "equityResponse" in data:
                eq_list = data.get("equityResponse") or []
                if not eq_list:
                    raise ValueError(f"No quote data returned for {symbol}")
                eq = eq_list[0]
                meta = eq.get("metaData") or {}
                trade = eq.get("tradeInfo") or {}

                last_price = self._to_decimal(trade.get("lastPrice"))
                if last_price is None or last_price == 0:
                    last_price = self._to_decimal(meta.get("closePrice"), Decimal("0"))
                change = self._to_decimal(meta.get("change"), Decimal("0"))
                change_pct = self._to_decimal(meta.get("pChange"), Decimal("0"))
                open_price = self._to_decimal(meta.get("open"))
                high_price = self._to_decimal(meta.get("dayHigh"))
                low_price = self._to_decimal(meta.get("dayLow"))
                prev_close = self._to_decimal(meta.get("previousClose"))
                volume_raw = trade.get("totalTradedVolume")
                volume = int(volume_raw) if volume_raw is not None else None
                name = meta.get("companyName")
            else:
                # Legacy /api/quote-equity shape
                price_info = data.get("priceInfo", {})
                security_info = data.get("securityInfo", {})
                last_price = self._to_decimal(price_info.get("lastPrice"), Decimal("0"))
                change = self._to_decimal(price_info.get("change"), Decimal("0"))
                change_pct = self._to_decimal(price_info.get("pChange"), Decimal("0"))
                open_price = self._to_decimal(price_info.get("open"))
                high_price = self._to_decimal((price_info.get("intraDayHighLow") or {}).get("max"))
                low_price = self._to_decimal((price_info.get("intraDayHighLow") or {}).get("min"))
                prev_close = self._to_decimal(price_info.get("previousClose"))
                volume = price_info.get("totalTradedVolume")
                name = security_info.get("companyName")

            now = datetime.now()
            return Quote(
                symbol=symbol.upper(),
                name=name,
                last_price=last_price,
                change=change,
                change_percent=change_pct,
                open_price=open_price,
                high_price=high_price,
                low_price=low_price,
                prev_close=prev_close,
                volume=volume,
                timestamp=now,
                market=MarketType.NSE,
                source="NSE",
                retrieved_at=now,
                data_status=DataStatus.LIVE,
            )
        except Exception as e:
            logger.error(f"[NSE] Failed to parse quote for {symbol}: {e}")
            raise

    async def get_index_quote(self, index_symbol: str) -> IndexQuote:
        """Get index quote with additional metrics from /api/allIndices."""
        cache_key = self._get_cache_key("index_quote", index_symbol.upper())

        async def _fetch():
            target_name = self.INDEX_SYMBOL_MAP.get(index_symbol.upper(), index_symbol.upper())
            data = await self._get("/allIndices")
            return self._parse_index_quote(data, index_symbol, target_name)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _parse_index_quote(self, data: dict, symbol: str, target_name: Optional[str] = None) -> IndexQuote:
        """Parse NSE /allIndices response."""
        try:
            items = data.get("data", [])
            if not items:
                raise ValueError(f"Empty index data returned for {symbol}")

            wanted = (target_name or symbol).upper()
            index_data = None
            for item in items:
                item_index = str(item.get("index", "")).upper()
                item_sym = str(item.get("indexSymbol", "")).upper()
                if item_index == wanted or item_sym == wanted:
                    index_data = item
                    break

            if index_data is None:
                raise ValueError(f"Index '{wanted}' not found in NSE allIndices response")

            now = datetime.now()
            return IndexQuote(
                symbol=symbol.upper(),
                name=index_data.get("index", symbol),
                last_price=self._to_decimal(index_data.get("last"), Decimal("0")),
                change=self._to_decimal(index_data.get("variation"), Decimal("0")),
                change_percent=self._to_decimal(index_data.get("percentChange"), Decimal("0")),
                open_price=self._to_decimal(index_data.get("open"), Decimal("0")),
                high_price=self._to_decimal(index_data.get("high"), Decimal("0")),
                low_price=self._to_decimal(index_data.get("low"), Decimal("0")),
                prev_close=self._to_decimal(index_data.get("previousClose"), Decimal("0")),
                year_high=self._to_decimal(index_data.get("yearHigh")),
                year_low=self._to_decimal(index_data.get("yearLow")),
                pe_ratio=self._to_decimal(index_data.get("pe")),
                pb_ratio=self._to_decimal(index_data.get("pb")),
                div_yield=self._to_decimal(index_data.get("dy")),
                timestamp=now,
                source="NSE",
                retrieved_at=now,
                data_status=DataStatus.LIVE,
            )
        except Exception as e:
            logger.error(f"[NSE] Failed to parse index quote for {symbol}: {e}")
            raise

    # ===== Historical Data =====

    async def get_historical_data(
        self,
        symbol: str,
        interval: Interval = Interval.ONE_DAY,
        period: Period = Period.ONE_YEAR,
    ) -> HistoricalData:
        """Get historical OHLCV data via NSE NextApi."""
        symbol_upper = symbol.upper()
        cache_key = self._get_cache_key("historical", symbol_upper, interval, period)

        async def _fetch():
            from_date, to_date = self._calculate_date_range(period)
            data = await self._get(
                "/NextApi/apiClient/GetQuoteApi",
                params={
                    "functionName": "getHistoricalTradeData",
                    "symbol": symbol_upper,
                    "series": "EQ",
                    "fromDate": from_date,
                    "toDate": to_date,
                },
            )
            return self._parse_historical(data, symbol_upper, interval, period)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _calculate_date_range(self, period: Period) -> tuple[str, str]:
        """Calculate from/to dates for period."""
        to_date = date.today()
        period_days = {
            Period.ONE_DAY: 1,
            Period.FIVE_DAYS: 5,
            Period.ONE_MONTH: 30,
            Period.THREE_MONTHS: 90,
            Period.SIX_MONTHS: 180,
            Period.ONE_YEAR: 365,
            Period.TWO_YEARS: 730,
            Period.FIVE_YEARS: 1825,
            Period.TEN_YEARS: 3650,
        }
        days = period_days.get(period, 365)
        from_date = to_date - timedelta(days=days)
        return from_date.strftime("%d-%m-%Y"), to_date.strftime("%d-%m-%Y")

    def _parse_historical(self, data: Any, symbol: str, interval: Interval, period: Period) -> HistoricalData:
        """Parse NSE NextApi historical trade data response."""
        rows = data if isinstance(data, list) else data.get("data", [])
        bars = []
        for item in rows:
            try:
                ts_raw = item.get("mtimestamp") or item.get("CH_TIMESTAMP", "")
                ts = datetime.strptime(ts_raw, "%d-%b-%Y")
                open_p = self._to_decimal(item.get("chOpeningPrice", item.get("CH_OPENING_PRICE")), Decimal("0"))
                high_p = self._to_decimal(item.get("chTradeHighPrice", item.get("CH_TRADE_HIGH_PRICE")), Decimal("0"))
                low_p = self._to_decimal(item.get("chTradeLowPrice", item.get("CH_TRADE_LOW_PRICE")), Decimal("0"))
                close_p = self._to_decimal(item.get("chClosingPrice", item.get("CH_CLOSING_PRICE")), Decimal("0"))
                vol = int(item.get("chTotTradedQty", item.get("CH_TOT_TRADED_QTY", 0)) or 0)
                bars.append(HistoricalBar(
                    timestamp=ts,
                    open=open_p,
                    high=high_p,
                    low=low_p,
                    close=close_p,
                    volume=vol,
                ))
            except Exception:
                continue

        bars.sort(key=lambda b: b.timestamp)

        return HistoricalData(
            symbol=symbol.upper(),
            interval=interval,
            period=period,
            bars=bars,
            source="NSE",
        )

    # ===== Market Breadth =====

    async def get_market_breadth(self, index: str = "NIFTY50") -> MarketBreadth:
        """Get market breadth indicators via live NSE /api/allIndices (advances/declines/unchanged)."""
        target_name = self.INDEX_SYMBOL_MAP.get(index.upper(), index.upper())
        cache_key = self._get_cache_key("breadth", target_name)

        async def _fetch():
            data = await self._get("/allIndices")
            return self._parse_breadth(data, target_name)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _parse_breadth(self, data: dict, index: str) -> MarketBreadth:
        """Parse market breadth from NSE /allIndices row, /equity-stockIndices, or legacy shape."""
        row = data
        if isinstance(data.get("data"), list) and data["data"]:
            wanted = index.upper()
            matched = None
            for item in data["data"]:
                ii = str(item.get("index", "")).upper()
                isym = str(item.get("indexSymbol", "")).upper()
                if ii == wanted or isym == wanted:
                    matched = item
                    break
            row = matched or data["data"][0]
        adv_block = row.get("advance") if isinstance(row.get("advance"), dict) else {}
        adv = int(row.get("advances") if row.get("advances") not in (None, "") else (adv_block.get("advances") or 0))
        dec = int(row.get("declines") if row.get("declines") not in (None, "") else (adv_block.get("declines") or 0))
        unch = int(row.get("unchanged") if row.get("unchanged") not in (None, "") else (adv_block.get("unchanged") or 0))
        ratio = Decimal(str(round(adv / dec, 4))) if dec > 0 else (Decimal(str(adv)) if adv > 0 else Decimal("0"))
        return MarketBreadth(
            index=index,
            advances=adv,
            declines=dec,
            unchanged=unch,
            advance_decline_ratio=ratio,
            new_highs=row.get("newHighs"),
            new_lows=row.get("newLows"),
            stocks_above_50dma=row.get("stocksAbove50DMA"),
            stocks_above_200dma=row.get("stocksAbove200DMA"),
            timestamp=datetime.now(),
        )

    # ===== Sector Performance =====

    async def get_sector_performance(self) -> list[SectorPerformance]:
        """Get live NSE sectoral index performance via /api/allIndices."""
        cache_key = self._get_cache_key("sectors")

        async def _fetch():
            data = await self._get("/allIndices")
            return self._parse_sectors(data)

        return await self.get_cached_or_fetch(cache_key, _fetch)

    def _parse_sectors(self, data: dict) -> list[SectorPerformance]:
        """Parse sectoral indices from NSE /allIndices (or legacy /sector-performance)."""
        sectors = []
        for item in data.get("data", []):
            if "index" in item or "key" in item:
                key_name = str(item.get("key") or "")
                idx_name = str(item.get("index") or item.get("indexSymbol") or "")
                if key_name and "SECTORAL" not in key_name.upper():
                    continue
                if not idx_name:
                    continue
                sectors.append(SectorPerformance(
                    sector=idx_name,
                    index_symbol=str(item.get("indexSymbol") or idx_name),
                    last_price=self._to_decimal(item.get("last"), Decimal("0")),
                    change_percent=self._to_decimal(item.get("percentChange"), Decimal("0")),
                    pe_ratio=self._to_decimal(item.get("pe")),
                    pb_ratio=self._to_decimal(item.get("pb")),
                    market_cap_crores=None,
                    timestamp=datetime.now(),
                ))
            else:
                sectors.append(SectorPerformance(
                    sector=item.get("sector", ""),
                    index_symbol=item.get("indexSymbol", ""),
                    last_price=Decimal(str(item.get("lastPrice", 0))),
                    change_percent=Decimal(str(item.get("changePercent", 0))),
                    pe_ratio=Decimal(str(item.get("pe", 0))) if item.get("pe") else None,
                    pb_ratio=Decimal(str(item.get("pb", 0))) if item.get("pb") else None,
                    market_cap_crores=Decimal(str(item.get("marketCap", 0))) if item.get("marketCap") else None,
                    timestamp=datetime.now(),
                ))
        return sectors

    # ===== Search =====

    async def search_symbols(self, query: str) -> list[dict]:
        """Search for NSE/BSE symbols (falls back to Yahoo Finance search when NSE /api/search returns 404)."""
        cache_key = self._get_cache_key("search", query)

        async def _fetch():
            try:
                data = await self._get("/search", params={"q": query})
                symbols = data.get("symbols", [])
                if symbols:
                    return symbols
            except Exception as nse_exc:
                logger.warning(f"[NSE] /search unavailable ({nse_exc}); falling back to Yahoo Finance search")
            # Supported public fallback: Yahoo Finance search filtered to Indian (.NS / .BO) listings
            try:
                import requests as _req
                resp = _req.get(
                    "https://query1.finance.yahoo.com/v1/finance/search",
                    params={"q": query, "quotesCount": 12, "newsCount": 0},
                    headers={"User-Agent": "Mozilla/5.0"},
                    timeout=settings.request_timeout_seconds,
                )
                if resp.status_code == 200:
                    out = []
                    for q in (resp.json() or {}).get("quotes", []):
                        sym = str(q.get("symbol") or "")
                        if sym.endswith((".NS", ".BO")):
                            out.append({
                                "symbol": sym.replace(".NS", "").replace(".BO", ""),
                                "yahoo_symbol": sym,
                                "name": q.get("shortname") or q.get("longname") or sym,
                                "exchange": "NSE" if sym.endswith(".NS") else "BSE",
                                "source": "Yahoo Finance (fallback for retired NSE /api/search)",
                            })
                    return out
            except Exception as yf_exc:
                logger.warning(f"[NSE] Yahoo Finance search fallback failed: {yf_exc}")
            return []

        return await self.get_cached_or_fetch(cache_key, _fetch)
