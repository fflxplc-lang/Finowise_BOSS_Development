# RIYA — Universal Advanced Proactive Intelligence Engine Report

**Project Root:** `E:\Nova newww AOI COMB`  
**Date:** 2026-12-21  
**Status:** IMPLEMENTED & VERIFIED (Unit + Integration + Regression Suites Green; Restart Required for Live Backend)

---

## 1. Root Causes Identified

1. **No Universal Depth / Structure Policy:** `dashboard/integration/session_adapter.py` lacked a turn-level directive specifying comprehensive default answer depth, topic-tailored section templates, language matching (English/Hindi/Hinglish/Kannada), or explicit `"short"` override handling.
2. **Broad Market Substitution & Redundant Calls:** `_build_live_web_context()` previously fetched generic `TOP_MUTUAL_FUNDS` + index data and DDG headlines even for specific single-company questions (e.g., `HDFC Bank`, `Reliance`), and ran *before* entity-aware routing.
3. **No Contextual Follow-Up Entity Resolution:** Short follow-ups such as `"Aur kya important hai?"`, `"Kyu gira?"`, `"Future kaisa hai?"`, `"Is technology ke advantages aur disadvantages batao"`, and `"Latest information research karke batao"` did not systematically resolve the active entity or prior subject into targeted research queries.
4. **Global Unscoped Monitors:** Legacy monitor storage (`actions/background_monitor.py`) lacked per-user ownership isolation.

---

## 2. Architecture & Changes Made

Reused existing architecture (`IntentUnderstanding`, `actions.web_search._ddg_news`, `actions.portfolio_intelligence`, `core.gemini.call_with_tools`, `api_router.require_v1_permission`). **Zero duplicate registries created.**

### Files Created
- [`core/intelligence/proactive_research.py`](file:///e:/Nova%20newww%20AOI%20COMB/core/intelligence/proactive_research.py)
  - `analyze_turn(message, prior_rows) -> TurnAnalysis`: Classifies across `banking_stock`, `mutual_fund`, `personal_portfolio`, `coding`, `ai_tech`, `comparison`, `troubleshooting`, `project_planning`, `current_affairs`, and `general_knowledge`; detects requested depth (`comprehensive` default, `short` when explicitly requested); detects language (`english`, `hinglish`, `hindi`, `kannada`); resolves proper entity display names (`HDFC Bank`, `Reliance Industries`, `TCS`, `ICICI Bank`, `SBI`, etc.) and `prior_subject` for follow-ups (`why_drop`, `outlook`, `pros_cons`, `more_important`, `latest_research`, `followup_generic`); builds bounded research queries (max 2 queries/turn).
  - `build_research_context(analysis)`: Fetches ONLY the single requested ticker from Yahoo Finance v8 (never dumps unrelated indices/funds) + bounded deduplicated DDG news/text hits with UTC timestamps. Returns `""` for `personal_portfolio`.
  - `build_proactive_prompt_block(analysis)`: Generates concise topic-tailored structure, depth, language, follow-up continuity, and quality self-check directives without forcing finance templates on non-finance topics.
  - `verify_response_quality(analysis, response_text)`: Deterministic quality scoring (`non_empty`, `depth_appropriate`, `structured`, `honest_or_sourced`, `no_generic_portfolio_leak`).
  - `UserMonitorManager`: Thread-safe, opt-in per-user monitor store under `memory/monitors/u_{user_id}.json` with non-ASCII SHA-256 slug fallback, strict `owner_user_id` verification, pause/resume/remove lifecycle, and **zero uncontrolled background threads**.
- [`tests/test_proactive_intelligence.py`](file:///e:/Nova%20newww%20AOI%20COMB/tests/test_proactive_intelligence.py): 16-test acceptance suite covering all 10 mandatory prompts, short override, bounded research/dedup, end-to-end `session_adapter` prompt injection, quality engine, `UserMonitorManager` isolation, and `/api/v1/monitors` auth/CSRF/isolation.

### Files Modified
- [`dashboard/integration/session_adapter.py`](file:///e:/Nova%20newww%20AOI%20COMB/dashboard/integration/session_adapter.py): Runs `analyze_turn` + `build_proactive_prompt_block` + bounded `build_research_context` *before* `_build_live_web_context`; skips redundant broad market/DDG calls when proactive research already ran (or on `personal_portfolio` turns); injects both blocks into Gemini prompt; records `assistant_metadata["proactive"]` (`topic`, `depth`, `entity`, `is_followup`, `followup_kind`, `auto_researched`, `quality_score`).
- [`dashboard/integration/api_router.py`](file:///e:/Nova%20newww%20AOI%20COMB/dashboard/integration/api_router.py): Added opt-in per-user endpoints (`GET /api/v1/monitors`, `POST /api/v1/monitors`, `POST /api/v1/monitors/{slug}/pause`, `POST /api/v1/monitors/{slug}/resume`, `DELETE /api/v1/monitors/{slug}`), all protected by `require_v1_permission("read")` with `check_csrf=True` on mutations.
- [`.gitignore`](file:///e:/Nova%20newww%20AOI%20COMB/.gitignore): Added `memory/monitors/`.

### Protected Modules Left Untouched
- `core/gemini.py` (untouched)
- `actions/background_music.py` (untouched)
- `actions/playwright_mcp_tool.py` (untouched)
- `indian-market-mcp/*` (untouched; 25 tools preserved from prior verification)
- Frontend files (`src/*`) (untouched)

---

## 3. Mandatory Review Passes

### Review Pass 1 (Edge Cases & Fixes Applied)
1. **Entity Display Names:** Replaced raw `name.title()` (`"Hdfc Bank"`) with `_ENTITY_DISPLAY` (`"HDFC Bank"`, `"Reliance Industries"`, `"TCS"`, `"ICICI Bank"`, `"SBI"`, `"ITC"`, `"HCL Tech"`, `"Larsen & Toubro"`, etc.).
2. **Follow-Up Subject Continuity:** Added `prior_subject` field on `TurnAnalysis` so non-ticker follow-ups (e.g., `"Is technology ke advantages aur disadvantages batao"` after AI explanation) retain the exact previous subject.
3. **Standalone vs Follow-Up `"Latest information research karke batao"`:** Added `latest_research` follow-up pattern — resolves active prior topic when present, otherwise routes cleanly as `current_affairs`.
4. **Unlisted Stock Auto-Research Gap (Found & Fixed):** Added fallback query for stocks outside `_KNOWN_TICKERS` (e.g., `"Zomato stock ka analysis karo"`) while explicitly excluding broad index/market turns (`nifty`, `sensex`, `bank nifty`, `indices`, `index`, `market`) so they continue using Yahoo Finance v8 + AMFI live feeds.
5. **Non-ASCII Monitor Slugs:** Added SHA-256 short-hash fallback (`m_<12hex>`) so Hindi/Kannada monitor topics never collide on `""`.
6. **Defense-in-Depth CSRF Test:** Updated `test_16` to override `get_authenticated_session` so real `require_v1_permission(check_csrf=True)` executed and rejected missing/wrong `X-CSRF-Token` with `403`.
7. **Redundant Web Calls Eliminated:** Reordered `session_adapter.py` so `proactive_research_ctx` executes before `_build_live_web_context`, skipping redundant broad market fetches when targeted research ran.

### Review Pass 2 (Architecture, Security & Regression Check)
- No duplicate registries or parallel execution engines introduced.
- Zero uncontrolled background polling or threads started.
- `personal_portfolio` guard (`0c`) remains deterministic and returns `"I don't have your portfolio data..."` with zero market substitution.
- Non-finance topics (`coding`, `ai_tech`, `troubleshooting`, `project_planning`, `general_knowledge`) never receive finance/NPA/NAV templates.
- Cross-user monitor isolation verified both at manager layer and HTTP API layer (`401` unauth, `403` missing/wrong CSRF, `404` cross-user pause/delete).
- Existing coding, market, Gemini, Playwright MCP, music, auth/RBAC, and device-agent modules remained green.

---

## 4. Exact Verification Results

| Suite | Command | Result | Duration |
|---|---|---|---|
| Syntax Compile | `python -m py_compile core\intelligence\proactive_research.py dashboard\integration\session_adapter.py dashboard\integration\api_router.py` | **EXIT=0** | <1s |
| Proactive Acceptance Suite | `python -m pytest tests/test_proactive_intelligence.py -v` | **16/16 PASSED** (2 starlette deprecation warnings) | 7.60s |
| Regression Suite | `python -m pytest tests/test_portfolio_intelligence.py tests/test_multi_user_security.py tests/test_multi_user_production.py tests/test_ssrf_proxy_and_device_agent.py tests/test_music_playback_reliability.py tests/test_start_riya_dev_banner.py -v` | **92/92 PASSED** (2 starlette deprecation warnings) | 49.73s |
| **Total Verified Automated Tests** | — | **108/108 PASSED** | **57.33s** |

### Acceptance Prompt Matrix
1. `"HDFC banking ka pura jankari dedo"` → `banking_stock`, `HDFC Bank` (`HDFCBANK.NS`), `is_bank=True`, `hinglish`, `comprehensive`, NPA/deposits/advances queries — **PASS**
2. `"Reliance stock ka advanced analysis karo"` → `banking_stock`, `Reliance Industries` (`RELIANCE.NS`), `is_bank=False`, corporate queries (no NPA) — **PASS**
3. `"Best mutual fund ka detailed comparison karo"` → `mutual_fund`, AMFI query, comparison table structure — **PASS**
4. `"Mere portfolio me kya hai?"` → `personal_portfolio`, zero research, exact honest no-data response — **PASS**
5. `"Advanced calculator program banao, run karo aur test karo"` → `coding`, coding structure, no finance terms — **PASS**
6. `"Artificial intelligence ka pura explanation do"` → `ai_tech`, bounded overview query, no finance template — **PASS**
7. `"Is technology ke advantages aur disadvantages batao"` (after #6) → `is_followup=True`, `pros_cons`, resolves AI subject — **PASS**
8. `"Aur kya important hai?"` / `"Kyu gira?"` / `"Future kaisa hai?"` / `"Sab check karo"` (after HDFC) → all resolve `HDFC Bank` with distinct targeted queries — **PASS**
9. `"Latest information research karke batao"` → `current_affairs` standalone, `banking_stock` follow-up after HDFC — **PASS**
10. `"Is problem ko solve karo aur related risks bhi batao"` → `troubleshooting` with root-cause & related-risks structure (preserved even after coding prompt) — **PASS**

---

## 5. Honest Remaining Limitations

- **Live Backend Restart Needed:** If an older `python start_riya.py` backend is still running on `127.0.0.1:8000`, restart it to load the new proactive intelligence module and `/api/v1/monitors` endpoints.
- **Monitor Scheduler Execution:** `UserMonitorManager` stores opt-in per-user monitors and enforces CRUD/pause/resume/delete lifecycle, but periodic background dispatch is intentionally deferred until wired into an explicit opt-in scheduler job (no uncontrolled background polling).
- **Live LLM Prose Check:** Acceptance tests verified routing, follow-up resolution, bounded Yahoo/DDG research, prompt injection, metadata, and security deterministically with mocks. End-to-end live Gemini prose quality depends on live API key/quota availability.
- **Direct MCP Context Pre-fetch:** `build_research_context()` uses single-ticker Yahoo v8 + bounded DDG; `indian-market-mcp` (25 tools) remains available to Gemini via its normal tool-calling loop during the turn rather than being pre-invoked redundantly.

---

## 6. Evidence-Based Readiness Score

**9.0 / 10** — All 10 acceptance scenarios, bounded auto-research, follow-up continuity, quality verification, opt-in per-user monitoring APIs, and 108/108 automated tests passed across two review passes with zero regressions. Remaining 1.0 reflects live backend restart, deferred opt-in scheduled monitor runner, and live-API end-to-end prose testing.
