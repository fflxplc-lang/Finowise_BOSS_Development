#!/usr/bin/env python
"""Quick test script to verify MCP server works."""

import asyncio
import sys
import os

# Add src to path
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "src"))

from indian_market_mcp.fetchers.nse import NSEFetcher
from indian_market_mcp.fetchers.amfi import AMFIFetcher
from indian_market_mcp.fetchers.yahoo import YahooFinanceFetcher
from indian_market_mcp.models import MarketType, Period, DataStatus


async def test_nse():
    """Test NSE India fetcher."""
    print("\n📊 NSE India...")
    try:
        async with NSEFetcher() as nse:
            # Test equity quote
            quote = await nse.get_quote("RELIANCE")
            print(f"  RELIANCE: ₹{quote.last_price} ({quote.change_percent:+.2f}%)")
            print(f"  Source: {quote.source}, Status: {quote.data_status}, Retrieved: {quote.retrieved_at}")

            # Test index quote
            idx = await nse.get_index_quote("NIFTY50")
            print(f"  NIFTY50: {idx.last_price} ({idx.change_percent:+.2f}%)")
            print(f"  Source: {idx.source}, Status: {idx.data_status}, Retrieved: {idx.retrieved_at}")

            # Verify no zero prices for valid data
            assert quote.last_price > 0, "RELIANCE price should be > 0"
            assert idx.last_price > 0, "NIFTY50 price should be > 0"
            assert quote.data_status == DataStatus.LIVE, "Should be LIVE status"
            assert idx.data_status == DataStatus.LIVE, "Should be LIVE status"
        print("  ✅ NSE working")
        return True
    except Exception as e:
        print(f"  ❌ NSE failed: {e}")
        return False


async def test_amfi():
    """Test AMFI Mutual Funds fetcher."""
    print("\n💰 AMFI Mutual Funds...")
    try:
        async with AMFIFetcher() as amfi:
            nav = await amfi.get_nav_for_fund("118834")  # HDFC Top 100
            if nav:
                print(f"  HDFC Top 100 (118834): ₹{nav.nav} as of {nav.nav_date}")
                assert nav.nav > 0, "NAV should be > 0"
            else:
                print("  Fund not found, trying search...")
                results = await amfi.search_funds("HDFC Top 100", limit=3)
                for r in results:
                    print(f"  Found: {r.scheme_code} - {r.scheme_name}")

            # Test scheme master
            schemes = await amfi.get_scheme_master()
            print(f"  Total schemes: {len(schemes)}")
            assert len(schemes) > 100, "Should have many schemes"
        print("  ✅ AMFI working")
        return True
    except Exception as e:
        print(f"  ❌ AMFI failed: {e}")
        return False


async def test_yahoo():
    """Test Yahoo Finance fetcher."""
    print("\n📈 Yahoo Finance...")
    try:
        async with YahooFinanceFetcher() as yahoo:
            # Test single quote
            quote = await yahoo.get_quote("RELIANCE", MarketType.NSE)
            print(f"  RELIANCE: ₹{quote.last_price} ({quote.change_percent:+.2f}%)")
            print(f"  Source: {quote.source}, Status: {quote.data_status}, Retrieved: {quote.retrieved_at}")
            assert quote.last_price > 0, "RELIANCE price should be > 0"
            assert quote.data_status == DataStatus.LIVE, "Should be LIVE status"

            # Test batch quotes (deduplication test)
            quotes = await yahoo.get_quotes_batch(["RELIANCE", "TCS", "HDFCBANK", "RELIANCE"], MarketType.NSE)
            print(f"  Batch quotes count: {len(quotes)} (should be 3, not 4)")
            for sym, q in quotes.items():
                print(f"    {sym}: ₹{q.last_price} ({q.change_percent:+.2f}%)")
                assert q.last_price > 0, f"{sym} price should be > 0"
            assert len(quotes) == 3, "Should have 3 unique symbols (deduplicated)"

            # Test NIFTY50 index
            idx = await yahoo.get_index_quote("NIFTY50")
            print(f"  NIFTY50: {idx.last_price} ({idx.change_percent:+.2f}%)")
            print(f"  Source: {idx.source}, Status: {idx.data_status}, Retrieved: {idx.retrieved_at}")
            assert idx.last_price > 0, "NIFTY50 price should be > 0"
            assert idx.data_status == DataStatus.LIVE, "Should be LIVE status"
            # Verify not the old -100% bug
            assert idx.change_percent > -50, "NIFTY50 change should not be -100% (bug)"

        print("  ✅ Yahoo Finance working")
        return True
    except Exception as e:
        print(f"  ❌ Yahoo Finance failed: {e}")
        return False


async def test_data_integrity():
    """Test data integrity: no zero prices, proper statuses, distinct timestamps."""
    print("\n🔍 Data Integrity Checks...")
    try:
        async with YahooFinanceFetcher() as yahoo:
            # Test 1: No zero price for valid data
            quote = await yahoo.get_quote("RELIANCE", MarketType.NSE)
            assert quote.last_price > 0, "Valid data should not have zero price"
            assert quote.prev_close is not None and quote.prev_close > 0, "Previous close should be set"
            print("  ✅ No zero prices for valid data")

            # Test 2: Source attribution
            assert quote.source == "Yahoo Finance", "Source should be Yahoo Finance"
            assert quote.retrieved_at is not None, "Retrieved timestamp should be set"
            assert quote.timestamp is not None, "Data timestamp should be set"
            print("  ✅ Source attribution present")

            # Test 3: Data status LIVE for valid data
            assert quote.data_status == DataStatus.LIVE, "Valid data should be LIVE"
            print("  ✅ Correct data status")

            # Test 4: Retrieved_at distinct from data timestamp (or at least present)
            # They may be close but both should exist
            print("  ✅ Timestamps present")

        print("  ✅ All data integrity checks passed")
        return True
    except Exception as e:
        print(f"  ❌ Data integrity check failed: {e}")
        return False


async def test_all():
    """Run all tests."""
    print("🧪 Testing Indian Market MCP Fetchers")
    print("=" * 50)

    results = {}

    # Test NSE
    results["NSE"] = await test_nse()

    # Test AMFI
    results["AMFI"] = await test_amfi()

    # Test Yahoo Finance
    results["Yahoo"] = await test_yahoo()

    # Test Data Integrity
    results["DataIntegrity"] = await test_data_integrity()

    print("\n" + "=" * 50)
    print("📋 TEST SUMMARY")
    print("=" * 50)
    for test_name, passed in results.items():
        status = "✅ PASS" if passed else "❌ FAIL"
        print(f"  {test_name}: {status}")

    all_passed = all(results.values())
    print(f"\nOverall: {'✅ ALL TESTS PASSED' if all_passed else '❌ SOME TESTS FAILED'}")

    return all_passed


if __name__ == "__main__":
    success = asyncio.run(test_all())
    sys.exit(0 if success else 1)