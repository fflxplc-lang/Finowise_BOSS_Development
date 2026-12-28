# RIYA + BOSS Phase 2 — Changelog

## Active Directories
- **RIYA:** `e:\combain with boss\Nova newww AOI COMB\Nova newww AOI Boss Com`
- **BOSS Working Copy (created from immutable audit snapshot):** `e:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091`
- **Pre-change Backup Directory:** `.backups_phase2_optionc\` inside RIYA workspace

## New Files Created
| File | Purpose |
|---|---|
| `RIYA/tests/conftest.py` | Session-scoped pytest isolation copying `memory/security.db` & redirecting audit logs to temp dir (eliminates live DB contamination). |
| `RIYA/security/boss_bridge.py` | Server-to-server HMAC-SHA256 assertion signing/verification, replay nonce cache, timestamp skew check, `boss_<user_id>` deterministic mapping, least-privilege roles, `ContextVar` request scope. |
| `RIYA/actions/boss_crm_tools.py` | 8 direct Option C+ `ActionRegistry` tools (`boss_crm_search`, `boss_portfolio`, `boss_followups`, `boss_financial_plan`, `boss_sop_search`, `boss_reports`, `boss_sdc_lookup`, `boss_create_task`) + `boss_crm` portfolio provider registration. |
| `RIYA/tests/test_option_c_plus_integration.py` | End-to-end isolated verification harness spawning real Express + `boss-riya-bridge.js` + `access.js` alongside FastAPI `api_router.py`. |
| `BOSS/boss-riya-bridge.js` | Modular Express bridge implementing unified `access.js`-scoped `/api/internal/ria/*`, fixed `POST /api/clients/pan-match`, `assetRows.*` pre-filtering, and authenticated `/api/ria/v1/*` + `/api/ria/browser/artifacts/:filename` proxy with graceful `ria-builtin.js` fallback. |
| `BOSS/public/boss-riya-chat.js` | Lightweight AI drawer frontend adapter for RIYA Master Gateway, persistent `session_id`, tool-trace reporting, artifact URL rewriting, approval card helpers, and graceful fallback. |

## Modified Files
| File | Summary of Change |
|---|---|
| `RIYA/actions/open_app.py` | Added missing `import os` (fixed `NameError` at lines 104 & 110). |
| `RIYA/actions/_manifest.json` | Removed dangling non-existent `"chrome_gpt.py"` entry. |
| `RIYA/core/permission_manager.py` | Fixed `_SELF_GATED` typo (`"self_modifier"` → `"self_modify"`), added 7 `boss_*` read tools to `_READ_ONLY` and `boss_create_task` to `_HIGH` (`APPROVE`). |
| `RIYA/core/gemini.py` | Added `allow_live: bool = True` & `fallback_ladder` to `call()`; updated `call_with_tools()` to pass `allow_live=False` and `fallback_ladder=rest_ladder` (eliminates `LIVE` rung from REST tool fallback). |
| `RIYA/device_agent/riya_device_agent.py` | Replaced stubbed `ok: True, status: "ACK"` for unimplemented actions (`media.*`, `video.*`, `browser.open_visible`, `system.volume`, `system.brightness`, `system.sleep_display`) with honest `ok: False, status: "NOT_SUPPORTED"`. |
| `RIYA/indian-market-mcp/src/indian_market_mcp/server.py` | Fixed `_tool_result()` to emit clean JSON for Pydantic models, dicts, and lists (fixed tuple-string bug). |
| `RIYA/indian-market-mcp/src/indian_market_mcp/fetchers/nse.py` | Replaced retired 404 endpoints with live NSE `/allIndices` for both `get_market_breadth()` and `get_sector_performance()`. |
| `RIYA/indian-market-mcp/src/indian_market_mcp/fetchers/yahoo.py` | Added `"NIFTY 50"`, `"INDIA VIX"`, `"INDIAVIX"`, `"NIFTY BANK"` to `INDEX_MAP`, guarded `ticker.info` & lazy `fast_info`, and added `ticker.history(period="5d")` fallback. |
| `RIYA/core/mcp_client.py` | Passed `env={"PYTHONPATH": str(mcp_dir / "src")}` when spawning `indian-market-mcp` so the active workspace code runs instead of the stale moved `.pth` path. |
| `RIYA/actions/playwright_mcp_tool.py` | Hid `browser_run_code_unsafe` from `list_tools` output (already hard-blocked on invocation). |
| `RIYA/security/routes.py` | Added verified `X-RIYA-Boss-Assertion` support in `get_authenticated_session()` (fails closed unless `RIYA_BOSS_BRIDGE_SECRET` >= 16 chars). |
| `RIYA/dashboard/integration/api_router.py` | Blocked server `terminal` (`403`) for BOSS bridge sessions and skipped browser CSRF check only for HMAC-authenticated server-to-server bridge calls. |
| `RIYA/core/action_loader.py` | Added optional `EXTRA_TOOLS` list support and `register_boss_portfolio_provider()` post-load hook (zero duplicate registries). |
| `RIYA/core/intelligence/agent_orchestrator.py` | Added BOSS domain intent routing (`boss_followups`, `boss_create_task`, `boss_sop_search`, `boss_financial_plan`, `boss_reports`, `boss_sdc_lookup`, `boss_crm_search`, `boss_portfolio`). |
| `BOSS/server.js` | Unified `riaEngineScope()` & `riaEngineStores()` with `access.js` + `filterAssetRowsForClients()` (fixes P0 #2) and mounted `boss-riya-bridge.js`. |
| `BOSS/public/index.html` | Loaded `/boss-riya-chat.js` and added minimal Option C+ routing hook in `aiSend()` (keeps instant nav client-side, falls back to legacy BOSS path if RIYA offline, leaves Employee Chat & Calls untouched). |
