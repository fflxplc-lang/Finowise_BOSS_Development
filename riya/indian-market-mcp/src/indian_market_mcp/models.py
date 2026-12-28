"""Pydantic models for Indian market data."""

import math
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from enum import Enum
from typing import Any, Optional
from pydantic import BaseModel, Field, field_validator


def safe_finite_decimal(v: Any) -> Optional[Decimal]:
    """Parse a value into a finite Decimal, returning None for NaN/Inf/missing/invalid values.

    Never substitutes an estimated or fabricated price.
    """
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, Decimal):
        return v if v.is_finite() else None
    if isinstance(v, float):
        if not math.isfinite(v):
            return None
        d = Decimal(str(v))
        return d if d.is_finite() else None
    if isinstance(v, int):
        return Decimal(v)
    s = str(v).strip().replace(",", "")
    if not s or s.lower() in ("nan", "inf", "+inf", "-inf", "infinity", "+infinity", "-infinity", "none", "null", "n/a", "-", "--"):
        return None
    try:
        d = Decimal(s)
        return d if d.is_finite() else None
    except (InvalidOperation, ValueError, TypeError):
        return None


class MarketType(str, Enum):
    """Market type enumeration."""
    NSE = "NSE"
    BSE = "BSE"
    MF = "MF"  # Mutual Funds


class DataStatus(str, Enum):
    """Data availability status."""
    LIVE = "LIVE"           # Real-time or near-real-time data
    DELAYED = "DELAYED"     # Delayed data (e.g., 15-min delay)
    EOD = "EOD"             # End-of-day data
    UNAVAILABLE = "UNAVAILABLE"  # Data not available


class Interval(str, Enum):
    """Time interval for historical data."""
    ONE_MIN = "1m"
    FIVE_MIN = "5m"
    FIFTEEN_MIN = "15m"
    THIRTY_MIN = "30m"
    ONE_HOUR = "1h"
    ONE_DAY = "1d"
    ONE_WEEK = "1wk"
    ONE_MONTH = "1mo"


class Period(str, Enum):
    """Period for historical data."""
    ONE_DAY = "1d"
    FIVE_DAYS = "5d"
    ONE_MONTH = "1mo"
    THREE_MONTHS = "3mo"
    SIX_MONTHS = "6mo"
    ONE_YEAR = "1y"
    TWO_YEARS = "2y"
    FIVE_YEARS = "5y"
    TEN_YEARS = "10y"
    YTD = "ytd"
    MAX = "max"


class Quote(BaseModel):
    """Real-time quote data."""
    symbol: str
    name: Optional[str] = None
    last_price: Optional[Decimal] = None
    change: Optional[Decimal] = None
    change_percent: Optional[Decimal] = None
    open_price: Optional[Decimal] = None
    high_price: Optional[Decimal] = None
    low_price: Optional[Decimal] = None
    prev_close: Optional[Decimal] = None
    volume: Optional[int] = None
    timestamp: datetime
    market: MarketType = MarketType.NSE
    source: str = "Unknown"
    retrieved_at: datetime = Field(default_factory=datetime.now)
    data_status: DataStatus = DataStatus.LIVE
    is_cached: bool = False
    cache_age_seconds: Optional[float] = None

    @field_validator("last_price", "change", "change_percent", "open_price", "high_price", "low_price", "prev_close", mode="before")
    @classmethod
    def parse_decimal(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class HistoricalBar(BaseModel):
    """Historical price bar (OHLCV)."""
    timestamp: datetime
    open: Optional[Decimal] = None
    high: Optional[Decimal] = None
    low: Optional[Decimal] = None
    close: Optional[Decimal] = None
    volume: int
    adjusted_close: Optional[Decimal] = None

    @field_validator("open", "high", "low", "close", "adjusted_close", mode="before")
    @classmethod
    def validate_finite_decimals(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class HistoricalData(BaseModel):
    """Historical data response."""
    symbol: str
    interval: Interval
    period: Period
    bars: list[HistoricalBar]
    source: str


class IndexQuote(BaseModel):
    """Index quote with additional metrics."""
    symbol: str
    name: str
    last_price: Optional[Decimal] = None
    change: Optional[Decimal] = None
    change_percent: Optional[Decimal] = None
    open_price: Optional[Decimal] = None
    high_price: Optional[Decimal] = None
    low_price: Optional[Decimal] = None
    prev_close: Optional[Decimal] = None
    year_high: Optional[Decimal] = None
    year_low: Optional[Decimal] = None
    pe_ratio: Optional[Decimal] = None
    pb_ratio: Optional[Decimal] = None
    div_yield: Optional[Decimal] = None
    timestamp: datetime
    source: str = "Unknown"
    retrieved_at: datetime = Field(default_factory=datetime.now)
    data_status: DataStatus = DataStatus.LIVE
    is_cached: bool = False
    cache_age_seconds: Optional[float] = None

    @field_validator(
        "last_price", "change", "change_percent", "open_price", "high_price",
        "low_price", "prev_close", "year_high", "year_low", "pe_ratio",
        "pb_ratio", "div_yield",
        mode="before",
    )
    @classmethod
    def validate_finite_decimals(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class MutualFundNAV(BaseModel):
    """Mutual Fund NAV data."""
    scheme_code: str
    scheme_name: str
    isin_growth: Optional[str] = None
    isin_dividend: Optional[str] = None
    nav: Decimal
    nav_date: date
    fund_house: Optional[str] = None
    scheme_type: Optional[str] = None
    scheme_category: Optional[str] = None


class MutualFundScheme(BaseModel):
    """Mutual Fund scheme metadata."""
    scheme_code: str
    scheme_name: str
    isin_growth: Optional[str] = None
    isin_dividend: Optional[str] = None
    fund_house: str
    scheme_type: str
    scheme_category: str
    launch_date: Optional[date] = None
    benchmark: Optional[str] = None
    expense_ratio: Optional[Decimal] = None
    aum_crores: Optional[Decimal] = None
    nav_date: date
    nav: Decimal


class FundComparison(BaseModel):
    """Fund comparison result."""
    funds: list[MutualFundScheme]
    comparison_date: date
    metrics: dict[str, dict[str, Any]]


class MarketBreadth(BaseModel):
    """Market breadth indicators."""
    index: str
    advances: int
    declines: int
    unchanged: int
    advance_decline_ratio: Decimal
    new_highs: Optional[int] = None
    new_lows: Optional[int] = None
    stocks_above_50dma: Optional[int] = None
    stocks_above_200dma: Optional[int] = None
    mcclellan_oscillator: Optional[Decimal] = None
    mcclellan_summation: Optional[Decimal] = None
    timestamp: datetime


class FIIDIIData(BaseModel):
    """FII/DII flow data."""
    date: date
    fii_equity_buy: Decimal
    fii_equity_sell: Decimal
    fii_equity_net: Decimal
    dii_equity_buy: Decimal
    dii_equity_sell: Decimal
    dii_equity_net: Decimal
    fii_debt_buy: Optional[Decimal] = None
    fii_debt_sell: Optional[Decimal] = None
    fii_debt_net: Optional[Decimal] = None


class VIXData(BaseModel):
    """India VIX data."""
    value: Optional[Decimal] = None
    change: Optional[Decimal] = None
    change_percent: Optional[Decimal] = None
    timestamp: datetime
    term_structure: Optional[dict[str, Decimal]] = None

    @field_validator("value", "change", "change_percent", mode="before")
    @classmethod
    def validate_finite_decimals(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class SectorPerformance(BaseModel):
    """Sector index performance."""
    sector: str
    index_symbol: str
    last_price: Optional[Decimal] = None
    change_percent: Optional[Decimal] = None
    pe_ratio: Optional[Decimal] = None
    pb_ratio: Optional[Decimal] = None
    market_cap_crores: Optional[Decimal] = None
    timestamp: datetime

    @field_validator("last_price", "change_percent", "pe_ratio", "pb_ratio", "market_cap_crores", mode="before")
    @classmethod
    def validate_finite_decimals(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class FactorIndexData(BaseModel):
    """Factor index data (Momentum, Quality, Low Vol, Value)."""
    factor: str
    index_symbol: str
    last_price: Optional[Decimal] = None
    change_percent: Optional[Decimal] = None
    returns_1m: Optional[Decimal] = None
    returns_3m: Optional[Decimal] = None
    returns_6m: Optional[Decimal] = None
    returns_1y: Optional[Decimal] = None
    timestamp: datetime

    @field_validator("last_price", "change_percent", "returns_1m", "returns_3m", "returns_6m", "returns_1y", mode="before")
    @classmethod
    def validate_finite_decimals(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class MacroData(BaseModel):
    """Macro economic indicators."""
    indicator: str
    value: Optional[Decimal] = None
    unit: str
    date: date
    change: Optional[Decimal] = None
    change_percent: Optional[Decimal] = None

    @field_validator("value", "change", "change_percent", mode="before")
    @classmethod
    def validate_finite_decimals(cls, v: Any) -> Optional[Decimal]:
        return safe_finite_decimal(v)


class SearchResult(BaseModel):
    """Symbol search result."""
    symbol: str
    name: str
    type: str  # equity, index, mutual_fund, etf
    exchange: str
    currency: str = "INR"


class ErrorResponse(BaseModel):
    """Error response model."""
    error: str
    code: str
    details: Optional[dict[str, Any]] = None