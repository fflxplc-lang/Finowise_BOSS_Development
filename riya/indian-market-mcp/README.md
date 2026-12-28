# Indian Market MCP Server

MCP (Model Context Protocol) server providing real-time and historical Indian market data from multiple sources:

- **NSE India** - Equity quotes, indices, historical data, market breadth, sector performance
- **AMFI** - Mutual fund NAVs, scheme metadata, search by fund house/category
- **Yahoo Finance** - Global + Indian equities, historical data, fundamentals, options
- **Alpha Vantage** - Global + Indian equities, financial statements, earnings, technical indicators

## Quick Start

### 1. Install Dependencies

```bash
cd indian-market-mcp
pip install -e .
```

Or with dev dependencies:
```bash
pip install -e ".[dev]"
```

### 2. Configure API Keys

```bash
cp .env.example .env
# Edit .env and add your Alpha Vantage API key
# Get free key at: https://www.alphavantage.co/support/#api-key
```

### 3. Run Server (stdio mode for Claude Desktop)

```bash
python -m indian_market_mcp
```

### 4. Register with Claude Desktop

Add to your Claude Desktop config (`claude_desktop_config.json`):

**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
**Mac:** `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "indian-market-mcp": {
      "command": "python",
      "args": ["-m", "indian_market_mcp"],
      "cwd": "C:\\full\\path\\to\\indian-market-mcp",
      "env": {
        "ALPHA_VANTAGE_API_KEY": "your_key_here"
      }
    }
  }
}
```

Restart Claude Desktop. The server tools will be available.

## Available Tools

### NSE India
| Tool | Description |
|------|-------------|
| `get_nse_quote` | Real-time equity quote (RELIANCE, TCS, etc.) |
| `get_nse_index_quote` | Index quote (NIFTY50, NIFTYBANK, etc.) |
| `get_nse_historical` | Historical OHLCV data |
| `get_nse_market_breadth` | Advances/declines, A/D ratio, new highs/lows |
| `get_nse_sectors` | Sector index performance |
| `search_nse_symbols` | Search symbols |

### Mutual Funds (AMFI)
| Tool | Description |
|------|-------------|
| `get_mf_nav` | Latest NAV for one or more scheme codes |
| `search_mf` | Search funds by name/code/ISIN |
| `get_mf_by_house` | All funds from a fund house (HDFC, ICICI, SBI, etc.) |
| `get_mf_by_category` | All funds in a category (Large Cap, Debt, Hybrid, etc.) |
| `get_mf_scheme_master` | Full scheme metadata |

### Yahoo Finance
| Tool | Description |
|------|-------------|
| `get_yahoo_quote` | Real-time quote (NSE/BSE) |
| `get_yahoo_quotes_batch` | Multiple quotes at once |
| `get_yahoo_historical` | Historical data with periods |
| `get_yahoo_historical_range` | Custom date range |
| `get_yahoo_index_quote` | Index quotes (NIFTY50, SENSEX, etc.) |
| `get_yahoo_fundamentals` | Key ratios, financials |
| `get_yahoo_options` | Options chain |

### Alpha Vantage
| Tool | Description |
|------|-------------|
| `get_av_quote` | Real-time quote |
| `get_av_historical` | Historical data (intraday + daily) |
| `search_av_symbols` | Symbol search |
| `get_av_overview` | Company overview |
| `get_av_financials` | Income statement, balance sheet, cash flow |
| `get_av_earnings` | Earnings data |

## Usage Examples

### In Claude Desktop (after registration)

```
"Get the current quote for RELIANCE on NSE"
"What's the NAV for HDFC Mutual Fund scheme code 118834?"
"Show me historical data for TCS for the last 6 months"
"Compare NAVs for scheme codes 118834, 120503, 101206"
"Get market breadth for NIFTY50"
"Show all large cap equity funds from HDFC"
"Get fundamentals for INFY from Yahoo Finance"
"Get Alpha Vantage financial statements for RELIANCE"
```

### Direct Python Usage

```python
import asyncio
from indian_market_mcp.fetchers.nse import NSEFetcher
from indian_market_mcp.fetchers.amfi import AMFIFetcher
from indian_market_mcp.fetchers.yahoo import YahooFinanceFetcher

async def main():
    async with NSEFetcher() as nse, AMFIFetcher() as amfi, YahooFinanceFetcher() as yahoo:
        # NSE quote
        quote = await nse.get_quote("RELIANCE")
        print(f"RELIANCE: ₹{quote.last_price} ({quote.change_percent:+.2f}%)")

        # Mutual fund NAV
        nav = await amfi.get_nav_for_fund("118834")
        print(f"HDFC Top 100: ₹{nav.nav} as of {nav.nav_date}")

        # Yahoo historical
        hist = await yahoo.get_historical_data("TCS", period="6mo")
        print(f"TCS 6M bars: {len(hist.bars)}")

asyncio.run(main())
```

## Data Sources & Rate Limits

| Source | Rate Limit | Notes |
|--------|------------|-------|
| NSE India | 60 req/min | Public website, no API key needed |
| AMFI | 30 req/min | Public text files, no API key needed |
| Yahoo Finance | 100 req/min | Via yfinance, no API key needed |
| Alpha Vantage | 5 req/min (free) | Requires API key, 25/day free tier |

## Caching

All fetchers use in-memory TTL cache (default 5 minutes). Clear with `clear_cache` tool.

## Development

```bash
# Run tests
pytest

# Lint
ruff check .

# Type check
mypy src/
```

## Extending

Add new fetchers in `src/indian_market_mcp/fetchers/` following the `BaseFetcher` pattern. Register tools in `server.py`.

## License

MIT