# RIYA — Real-World Validation Report

**Project Root:** `E:\Nova newww AOI COMB`  
**Date:** 2026-12-21  
**Final Status:** **CONDITIONALLY READY — EXTERNAL ACTION REQUIRED**

---

## 1. Executive Summary

Performed real-world, evidence-based validation of RIYA's Advanced Agent Intelligence system across live external APIs (Gemini `gemini-3.8-live` / `gemini-3.5-flash-lite`, Yahoo Finance v8, AMFI `api.mfapi.in`, DuckDuckGo News/Text, `indian-market-mcp`), cross-process SQLite persistence, isolated multi-module Python code execution, frontend lint/build, Windows release artifact integrity, and **161 automated tests**.

**6 confirmed real-world defects** were caught during live testing and **fixed immediately** (zero duplicate registries, zero security weakening):

1. **Test B — Stock-drop query routing:** `"Why is Reliance stock falling today?"` previously generated generic quarterly-results queries instead of fall-reason queries. Fixed in [`core/intelligence/proactive_research.py`](file:///e:/Nova%20newww%20AOI%20COMB/core/intelligence/proactive_research.py).
2. **Test B — DDG US/India ticker collision:** Reliance queries previously pulled NYSE steel firm **Reliance, Inc. (RS)** news. Added `NSE India` disambiguation for `.NS`/`.BO` tickers in `proactive_research.py`.
3. **Test C — Mutual fund false-positive stock ticker:** `"Compare Parag Parikh Flexi Cap Direct Growth vs HDFC Top 100 Direct Growth mutual funds"` attached `entity='HDFC Bank'`, `ticker='HDFCBANK.NS'`. Fixed to clear equity entity/ticker when `topic == "mutual_fund"`.
4. **Test C — Missing direct AMFI NAV lookup:** Added bounded `_fetch_amfi_comparison_navs()` (`api.mfapi.in/mf/search` + `/latest`, stripping plan/option keywords for search while scoring Direct/Regular & Growth/IDCW accurately) so verified NAVs + NAV dates come directly from AMFI in ~2.8s.
5. **Test E & Test L — `coding` vs `troubleshooting` precedence + Tool Intelligence:** Added build-app intent detection before `troubleshooting`, fixed troubleshooting detection for `"Python ... timeout errors, fix it"`, and added `python`/`application`/`script` keywords to `AgentOrchestrator.select_best_tool()` in [`core/intelligence/agent_orchestrator.py`](file:///e:/Nova%20newww%20AOI%20COMB/core/intelligence/agent_orchestrator.py).
6. **CRITICAL Build Artifact Wipe (`vite.config.ts`):** `npm run build` defaulted to `emptyOutDir: true`, wiping `dist/release/1.0.0/`. Restored exact bit-for-bit release binaries from intact `deploy/dist_installer/` and `dist_desktop/` copies, verified identical SHA-256 hashes, added `build.emptyOutDir: false` in [`vite.config.ts`](file:///e:/Nova%20newww%20AOI%20COMB/vite.config.ts), and re-verified `npm run build` preserves `dist/release/1.0.0/` (`RELEASE_INTACT=True`).

---

## 2. Files Inspected & Modified

- **Inspected:** `RIYA_ADVANCED_AGENT_CAPABILITIES_REPORT.md`, `RIYA_UNIVERSAL_PROACTIVE_INTELLIGENCE_REPORT.md`, `core/mcp_client.py`, `core/gemini.py`, `core/intelligence/*.py`, `memory/memory_manager.py`, `dashboard/integration/session_adapter.py`, `dashboard/integration/api_router.py`, `vite.config.ts`, `dist/release/1.0.0/`, `deploy/dist_installer/`, `dist_desktop/`, running processes PID `480` & PID `5268`.
- **Modified:**
  - [`core/intelligence/proactive_research.py`](file:///e:/Nova%20newww%20AOI%20COMB/core/intelligence/proactive_research.py) (Fixes 1–5)
  - [`core/intelligence/agent_orchestrator.py`](file:///e:/Nova%20newww%20AOI%20COMB/core/intelligence/agent_orchestrator.py) (Fix 5)
  - [`vite.config.ts`](file:///e:/Nova%20newww%20AOI%20COMB/vite.config.ts) (Fix 6)
  - [`tests/test_proactive_intelligence.py`](file:///e:/Nova%20newww%20AOI%20COMB/tests/test_proactive_intelligence.py) (Added regression assertions for Tests B & C)

---

## 3. Acceptance Test Summary (Tests A–N)

See full per-test logs and sample outputs in [`RIYA_ACCEPTANCE_TEST_EVIDENCE.md`](file:///e:/Nova%20newww%20AOI%20COMB/RIYA_ACCEPTANCE_TEST_EVIDENCE.md).

| Test | Status | Evidence Summary |
|---|---|---|
| A — HDFC Bank Deep Research | **PASS (LIVE)** | Live Yahoo + DDG + Gemini (`gemini-3.5-flash-lite`, `5,371` chars, `18.06s`, `quality_score: 10.0`), zero fabricated NPA/NIM |
| B — Reliance Falling Today | **PASS (LIVE Data, Fixed)** | `RELIANCE.NS` `INR 1,235.50 (-2.79%)` + genuine Indian sell-off news (`1.63s`, zero NYSE RS) |
| C — Mutual Fund Comparison | **PASS (LIVE Data, Fixed)** | Exact AMFI NAVs for both funds (`96.53370` & `235.82200`, `18-12-2026`, `2.81s`), `entity=''` |
| D — Personal Portfolio | **PASS** | Honest no-data guard, zero market substitution, cross-user isolation (15/15) |
| E — Advanced Coding Agent | **PASS (Isolated Temp, Fixed)** | Multi-module SQLite app + validation + pytest (`EXIT=0`, `1 passed in 0.09s`, `VERIFIED=True`) |
| F — Multi-Step Task Execution | **PASS (Automated)** | Dependency batching, 2-thread parallel execution, failure skipping; UI cancel pending |
| G — 8-Type Memory & Restart | **PASS (Cross-Process)** | 7 persistent types survived fresh Python process; RAM-only `working` reset to `0` |
| H — Learning Effectiveness | **PASS (Automated)** | Measurable tool ranking shift (`browser_control` 0.95 beats `playwright_mcp` 0.25) |
| I — Goal Management | **PASS (Automated + API)** | Full CRUD, auto-complete at 100%, overdue/near-complete predictions, cross-user `404` |
| J — Proactive Monitoring | **PARTIAL (Opt-In Only)** | Diff detection, dedup, pause/resume/delete verified; auto-scheduler not enabled |
| K — Tool Availability & Recovery | **PASS** | Permitted fallbacks on transient errors; refuses auth/permission retries; no fake success |
| L — Universal Intelligence | **PASS (Fixed)** | 8 topics + short-answer override; `troubleshooting` vs `coding` precedence fixed |
| M — Multi-User Runtime | **PASS** | Strict isolation verified across security, portfolio, memory, goals, monitors, devices |
| N — Website & Desktop | **PARTIAL** | `tsc` + `vite build` PASS (`RELEASE_INTACT=True`), `indian-market-mcp` LIVE (`25` tools, `29.03s` cold start); PID `480` stale (`404` new routes); clean Win11 VM `NOT RUN`; public HTTPS `BLOCKED` |

---

## 4. Regression & Build Results

- `py_compile` (9 modified core/memory/dashboard modules): **`EXIT=0`**
- Consolidated regression suite (8 test files): **`119/119 PASSED`** (`1m41s`, `EXIT=0`)
- Additional intelligence/approvals/health/history suite (4 test files): **`42/42 PASSED`** (`2m10s`, `EXIT=0`)
- `npm run lint` (`tsc --noEmit`): **`EXIT=0`**
- `npm run build` (`vite build` after `emptyOutDir: false` fix): **`EXIT=0`**, `1.59s`, `RELEASE_INTACT=True`
- `indian-market-mcp` live check: **`25` tools**, **`29.03s`** cold start
- **Total automated tests passed this run:** **`161/161 PASSED`**
