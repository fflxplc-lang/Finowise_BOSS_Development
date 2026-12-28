"""Tests for Indian Market MCP fetchers."""

import pytest
import asyncio
from datetime import date, timedelta
from decimal import Decimal

from indian_market_mcp.fetchers.nse import NSEFetcher
from indian_market_mcp.fetchers.amfi import AMFIFetcher
from indian_market_mcp.fetchers.yahoo import YahooFinanceFetcher
from indian_market_mcp.fetchers.alphavantage import AlphaVantageFetcher
from indian_market_mcp.models import MarketType, Interval, Period


@pytest.mark.asyncio
async def test_nse_quote():
    """Test NSE quote fetching."""
    async with NSEFetcher() as fetcher:
        quote = await fetcher.get_quote("RELIANCE")
        assert quote.symbol == "RELIANCE"
        assert quote.last_price > 0
        assert quote.market == MarketType.NSE
        print(f"NSE RELIANCE: ₹{quote.last_price} ({quote.change_percent:+.2f}%)")


@pytest.mark.asyncio
async def test_nse_index_quote():
    """Test NSE index quote fetching."""
    async with NSEFetcher() as fetcher:
        quote = await fetcher.get_index_quote("NIFTY50")
        assert quote.symbol == "NIFTY50"
        assert quote.last_price > 0
        print(f"NSE NIFTY50: {quote.last_price} ({quote.change_percent:+.2f}%)")


@pytest.mark.asyncio
async def test_nse_historical():
    """Test NSE historical data fetching."""
    async with NSEFetcher() as fetcher:
        hist = await fetcher.get_historical_data("TCS", period=Period.ONE_MONTH)
        assert hist.symbol == "TCS"
        assert len(hist.bars) > 0
        print(f"NSE TCS 1M: {len(hist.bars)} bars")


@pytest.mark.asyncio
async def test_amfi_scheme_master():
    """Test AMFI scheme master fetching."""
    async with AMFIFetcher() as fetcher:
        schemes = await fetcher.get_scheme_master()
        assert len(schemes) > 1000  # Should have thousands of schemes
        print(f"AMFI Schemes: {len(schemes)}")


@pytest.mark.asyncio
async def test_amfi_search():
    """Test AMFI fund search."""
    async with AMFIFetcher() as fetcher:
        results = await fetcher.search_funds("HDFC Large Cap", limit=10)
        assert len(results) > 0
        assert any("HDFC" in s.fund_house for s in results)
        print(f"AMFI Search 'HDFC Large Cap': {len(results)} results")


@pytest.mark.asyncio
async def test_amfi_nav():
    """Test AMFI NAV fetching."""
    async with AMFIFetcher() as fetcher:
        # Mirae Asset Large & Midcap Fund - Direct Plan - Growth
        nav = await fetcher.get_nav_for_fund("118834")
        assert nav is not None
        assert nav.nav > 0
        print(f"AMFI NAV 118834: ₹{nav.nav} as of {nav.nav_date}")


@pytest.mark.asyncio
async def test_yahoo_quote():
    """Test Yahoo Finance quote fetching."""
    async with YahooFinanceFetcher() as fetcher:
        quote = await fetcher.get_quote("RELIANCE", MarketType.NSE)
        assert quote.symbol == "RELIANCE"
        assert quote.last_price > 0
        print(f"Yahoo RELIANCE: ₹{quote.last_price} ({quote.change_percent:+.2f}%)")


@pytest.mark.asyncio
async def test_yahoo_historical():
    """Test Yahoo Finance historical data."""
    async with YahooFinanceFetcher() as fetcher:
        hist = await fetcher.get_historical_data("TCS", period=Period.SIX_MONTHS, market=MarketType.NSE)
        assert hist.symbol == "TCS"
        assert len(hist.bars) > 50  # ~120 trading days
        print(f"Yahoo TCS 6M: {len(hist.bars)} bars")


@pytest.mark.asyncio
async def test_yahoo_batch_quotes():
    """Test Yahoo Finance batch quotes."""
    async with YahooFinanceFetcher() as fetcher:
        quotes = await fetcher.get_quotes_batch(["RELIANCE", "TCS", "HDFCBANK"], MarketType.NSE)
        assert len(quotes) == 3
        for sym, quote in quotes.items():
            assert quote.last_price > 0
            print(f"Yahoo {sym}: ₹{quote.last_price}")


@pytest.mark.asyncio
async def test_yahoo_index():
    """Test Yahoo Finance index quotes."""
    async with YahooFinanceFetcher() as fetcher:
        quote = await fetcher.get_index_quote("NIFTY50")
        assert quote.symbol == "NIFTY50"
        assert quote.last_price > 0
        print(f"Yahoo NIFTY50: {quote.last_price} ({quote.change_percent:+.2f}%)")


@pytest.mark.asyncio
async def test_yahoo_fundamentals():
    """Test Yahoo Finance fundamentals."""
    async with YahooFinanceFetcher() as fetcher:
        fund = await fetcher.get_fundamentals("RELIANCE", MarketType.NSE)
        assert "pe_ratio" in fund or "market_cap" in fund
        print(f"Yahoo RELIANCE Fundamentals: {list(fund.keys())[:10]}...")


# Alpha Vantage tests (require API key)
@pytest.mark.asyncio
@pytest.mark.skipif(
    __import__("os").getenv("ALPHA_VANTAGE_API_KEY") in [None, "your_alpha_vantage_key_here"],
    reason="Alpha Vantage API key not configured"
)
async def test_av_quote():
    """Test Alpha Vantage quote fetching."""
    async with AlphaVantageFetcher() as fetcher:
        quote = await fetcher.get_quote("RELIANCE", MarketType.NSE)
        assert quote.symbol == "RELIANCE"
        assert quote.last_price > 0
        print(f"AV RELIANCE: ₹{quote.last_price} ({quote.change_percent:+.2f}%)")


@pytest.mark.asyncio
@pytest.mark.skipif(
    __import__("os").getenv("ALPHA_VANTAGE_API_KEY") in [None, "your_alpha_vantage_key_here"],
    reason="Alpha Vantage API key not configured"
)
async def test_av_historical():
    """Test Alpha Vantage historical data."""
    async with AlphaVantageFetcher() as fetcher:
        hist = await fetcher.get_historical_data("TCS", period=Period.ONE_MONTH, market=MarketType.NSE)
        assert hist.symbol == "TCS"
        assert len(hist.bars) > 0
        print(f"AV TCS 1M: {len(hist.bars)} bars")


@pytest.mark.asyncio
@pytest.mark.skipif(
    __import__("os").getenv("ALPHA_VANTAGE_API_KEY") in [None, "your_alpha_vantage_key_here"],
    reason="Alpha Vantage API key not configured"
)
async def test_av_search():
    """Test Alpha Vantage symbol search."""
    async with AlphaVantageFetcher() as fetcher:
        results = await fetcher.search_symbols("RELIANCE")
        assert len(results) > 0
        print(f"AV Search 'RELIANCE': {len(results)} results")


if __name__ == "__main__":
    # Run tests manually
    async def run_all():
        print("Running fetcher tests...")
        print("=" * 50)

        tests = [
            ("NSE Quote", test_nse_quote),
            ("NSE Index", test_nse_index_quote),
            ("NSE Historical", test_nse_historical),
            ("AMFI Scheme Master", test_amfi_scheme_master),
            ("AMFI Search", test_amfi_search),
            ("AMFI NAV", test_amfi_nav),
            ("Yahoo Quote", test_yahoo_quote),
            ("Yahoo Historical", test_yahoo_historical),
            ("Yahoo Batch", test_yahoo_batch_quotes),
            ("Yahoo Index", test_yahoo_index),
            ("Yahoo Fundamentals", test_yahoo_fundamentals),
        ]

        for name, test_func in tests:
            try:
                print(f"\n🧪 {name}...")
                await test_func()
                print(f"✅ {name} passed")
            except Exception as e:
                print(f"❌ {name} failed: {e}")

        print("\n" + "=" * 50)
        print("Tests complete!")

    asyncio.run(run_all())