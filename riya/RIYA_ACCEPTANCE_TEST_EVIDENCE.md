# RIYA — Acceptance Test Evidence Log

**Project Root:** `E:\Nova newww AOI COMB`  
**Date:** 2026-12-21  
**Mode Note:** Live external calls are explicitly marked **LIVE**; isolated unit/API tests are marked **AUTOMATED**. Zero secrets printed.

---

### Test A — Advanced Market Research (`LIVE`)
- **Request:** `"Give me complete detailed research about HDFC Bank."`
- **Runtime:** Python 3.13 + `IntegrationAdapter.send_chat_message()` + Yahoo Finance v8 + DuckDuckGo News + Gemini (`gemini-3.5-flash-lite`)
- **Duration:** `18.06s`
- **Agents/Tools:** `ResearchAgent` / proactive auto-research (`_fetch_single_ticker_quote` + `web_search._ddg_news`) + Gemini tool loop
- **Actual Result:** `STATUS=LIVE`, `5,371 chars`, `proactive.quality_score=10.0`, `entity="HDFC Bank"`, `ticker="HDFCBANK.NS"`, quote `INR 868.45 (Δ -5.75 / -0.66% vs 5d baseline)`, fetched `2026-12-21 11:07 UTC`. Explicitly disclosed unavailable quarterly NPA/NIM numbers rather than fabricating them. Zero unrelated mutual funds or indices.
- **Status:** **PASS**

### Test B — Stock Movement Analysis (`LIVE Data — Defect Fixed & Retested`)
- **Request:** `"Why is Reliance stock falling today?"`
- **Initial Defect:** Generic quarterly-results queries + NYSE steel firm (`Reliance, Inc. (RS)`) headline contamination.
- **Fix Applied:** Added standalone stock-drop regex + `NSE India` disambiguation in `core/intelligence/proactive_research.py`.
- **Retest Actual Result (`1.63s`):** `queries=['Reliance Industries NSE India share price fall reason latest news', 'Reliance Industries NSE India stock news today']`; Yahoo Finance `RELIANCE.NS`: `INR 1,235.50 (Δ -35.50 / -2.79% vs 5d baseline)`; genuine Indian news hit: `"Reliance Shares Tumble Over 3%, ₹64,820 Crore In Market Wealth Vanishes As Sell-Off Deepens"` (zero NYSE RS hits).
- **Status:** **PASS**

### Test C — Mutual Fund Comparison (`LIVE Data — 2 Defects Fixed & Retested`)
- **Request:** `"Compare Parag Parikh Flexi Cap Direct Growth vs HDFC Mid Cap Direct Growth mutual funds"`
- **Initial Defects:** Attached false-positive `entity='HDFC Bank'` / `HDFCBANK.NS`; did not fetch official AMFI NAVs inside `build_research_context()`.
- **Fix Applied:** Cleared stock ticker/entity when `topic == "mutual_fund"`; added `_fetch_amfi_comparison_navs()` stripping `direct/regular/growth/idcw` for `/mf/search` while scoring exact plan/option match.
- **Retest Actual Result (`2.81s`):** `entity=''`, `ticker=''`. Returned BOTH official AMFI NAVs:
  - `Parag Parikh Flexi Cap Fund - Direct Plan - Growth (Code: 122639, PPFAS Mutual Fund): NAV INR 96.53370 as of 18-12-2026`
  - `HDFC Mid Cap Fund - Direct Plan - Growth Option (Code: 118989, HDFC Mutual Fund): NAV INR 235.82200 as of 18-12-2026`
  - Earlier check with renamed `"HDFC Top 100 Direct Growth"` honestly returned `"No exact AMFI scheme match found"` (zero fabricated NAVs).
- **Status:** **PASS**

### Test D — Personal Portfolio Intelligence (`AUTOMATED`)
- **Request:** `"Analyze my portfolio."` / `"Mere portfolio me kya hai?"` / `"saari check karo"`
- **Actual Result:** Deterministic `0c` guard returns exact honest no-data message, zero market substitution, strict `owner_user_id` isolation (`tests/test_portfolio_intelligence.py` **15/15 PASS**).
- **Status:** **PASS**

### Test E — Advanced Coding Agent (`ISOLATED EXECUTION — 2 Defects Fixed & Retested`)
- **Request:** `"Create a Python application with multiple modules, persistent data storage, input validation and automated tests. Run it, test it and fix any functional errors."`
- **Initial Defects:** Classified as `troubleshooting` (matched `"errors"`); `select_best_tool()` picked `openclaw_skills`; initial temp pytest lacked `cwd=root` (`EXIT=2`, honestly flagged `VERIFIED=False`).
- **Fix Applied:** Prioritized build-app intent as `coding` before `troubleshooting` in `proactive_research.py`; added `python`/`application`/`script` to `select_best_tool()` in `agent_orchestrator.py`.
- **Retest Actual Result (`0.99s`):** `topic=coding`, `depth=comprehensive`, `TOOL_PICK=dev_agent`, multi-module SQLite app (`storage.py`, `service.py`, `test_app.py`) executed in isolated `tempfile.TemporaryDirectory`, `pytest EXIT=0`, `1 passed in 0.09s`, `VerificationEngine` verified `True`.
- **Status:** **PASS**

### Test F — Multi-Step Task Execution (`AUTOMATED`)
- **Evidence:** `test_05_orchestrator_parallel_execution` (verified 2 concurrent worker threads via `threading.Barrier(2)`), `test_step2e_intelligence.py::test_step_dependency_skipping_on_failure`, `test_07_nine_step_agentic_loop_and_reflection`.
- **Limitation:** Interactive mid-step cancellation from dashboard UI not wired beyond step timeouts/policy abort.
- **Status:** **PASS (with documented cancellation note)**

### Test G — 8-Type Memory & Restart Persistence (`REAL CROSS-PROCESS`)
- **Evidence:** Wrote all 8 types for test user `99887` in Python Process 1; verified in fresh Python Process 2:
  `FRESH_PROC_COUNTS= {'working': 0, 'episodic': 1, 'semantic': 1, 'procedural': 1, 'project': 1, 'learning': 1, 'goal': 1, 'preference': 1}`
  `FRESH_PROC_GOALS= 1 Verify restart persistence`
- Test user `99887` cleaned up (`CLEANUP_99887=OK`).
- **Status:** **PASS**

### Test H — Learning Effectiveness (`AUTOMATED`)
- **Evidence:** `test_03_learning_memory_tool_scores_and_patterns`, `test_04_orchestrator_agents_and_tool_intelligence` (tool selection switched from `playwright_mcp` `0.25` to `browser_control` `0.95`), `test_08_nine_step_loop_records_adaptation_and_never_fakes_success` (`playwright_mcp` recorded `0.0` score on failure).
- **Status:** **PASS**

### Test I — Goal Management (`AUTOMATED + API`)
- **Evidence:** `test_02_goal_management_lifecycle_and_isolation`, `test_10_proactive_daily_report_and_predictions` (overdue, near-completion, pending project items), `test_11_intelligence_and_goals_api_auth_csrf_isolation` (`401` unauth, `403` missing CSRF, `404` cross-user).
- **Status:** **PASS**

### Test J — Proactive Monitoring (`AUTOMATED — Opt-In On-Demand`)
- **Evidence:** `test_09_continuous_monitor_change_detection_and_isolation` (baseline no alert, unchanged no duplicate, genuine SHA-256 diff emits 1 event, strict User A/B isolation).
- **Limitation:** Automatic periodic background scheduler NOT enabled (explicit on-demand `/api/v1/monitors/check` only).
- **Status:** **PARTIAL (honestly scoped)**

### Test K — Tool Availability & Recovery (`AUTOMATED`)
- **Evidence:** `test_06_adaptive_fallback_strategy` (`playwright_mcp` → `browser_control` → `web_search`; never retries `401 Unauthorized` or `Permission denied`), `test_08`, `test_false_success_and_approvals.py` (9/9 PASS).
- **Status:** **PASS**

### Test L — Universal Intelligence Matrix (`AUTOMATED — Defect Fixed & Retested`)
- **Evidence:** 8 topics (`ai_tech`, `general_knowledge`, `project_planning`, `troubleshooting`, `comparison`, `current_affairs`, `coding`, `banking_stock`) + `short` override all classified accurately after fixing `troubleshooting` vs `coding` precedence.
- **Status:** **PASS**

### Test M — Multi-User Runtime Behavior (`AUTOMATED`)
- **Evidence:** `test_multi_user_security.py` (18/18), `test_portfolio_intelligence.py` (15/15), `test_advanced_agent_capabilities.py` (11/11), `test_proactive_intelligence.py` (16/16), `test_multi_user_production.py` + `test_ssrf_proxy_and_device_agent.py` (all PASS).
- **Status:** **PASS**

### Test N — Website, MCP & Desktop (`MIXED LIVE + BLOCKED`)
- **Gemini live probe:** `gemini-3.8-live` **LIVE** (`6.16s`, `provider_status='LIVE'`).
- **Indian Market MCP live probe:** **25 tools** connected (`29.03s` cold start — near 30s timeout; timed out once under heavy concurrent pytest+build load).
- **Frontend:** `npm run lint` (`EXIT=0`), `npm run build` (`EXIT=0`, `1.59s`, `RELEASE_INTACT=True`).
- **Live Backend PID 480 (`127.0.0.1:8000`):** `/api/v1/health` `200`, `/api/v1/portfolio/status` `401`, `/api/v1/intelligence/status`, `/api/v1/goals`, `/api/v1/monitors` **`404`** (stale process started before new routes).
- **Release Package (`dist/release/1.0.0/`):** Restored & SHA-256 verified (`RIYA-Setup-Windows-x64.exe` `3BA0C3BA283F10BBDEDDC0E29420238148B695C0E2A8DF08D73CB56151827307`; `RIYA-Device-Agent.exe` `2BC538F0E7557F2400A05C98D8E6183D9762F542DAE0E74D8D8C924522F0B5FD`).
- **Clean Windows 11 VM install/uninstall:** **NOT RUN** (no VM hypervisor on dev PC).
- **Public HTTPS domain / DNS / TLS:** **BLOCKED** (external hosting required).
- **Status:** **PARTIAL**
