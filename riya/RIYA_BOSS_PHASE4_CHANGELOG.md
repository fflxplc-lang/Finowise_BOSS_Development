# RIYA + BOSS Phase 4 — Changelog

## Files Modified in Phase 4
| File | Change |
|---|---|
| `RIYA/indian-market-mcp/src/indian_market_mcp/fetchers/nse.py` | Updated `search_symbols()` to fall back to Yahoo Finance search (`query1.finance.yahoo.com/v1/finance/search`, filtered to `.NS`/`.BO`) when NSE `/api/search` returns HTTP 404, honestly labeling the source. |
| `RIYA/indian-market-mcp/src/indian_market_mcp/server.py` | Fixed `_model_to_dict()` to preserve plain `dict` objects so `search_nse_symbols` returns pure JSON objects instead of stringified dicts. |

No new dependencies were installed. All Phase 2 and Phase 3 changes remain intact.
