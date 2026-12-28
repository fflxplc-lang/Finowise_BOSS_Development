# RIYA — Remaining Blockers & Follow-Up Actions

**Project Root:** `E:\Nova newww AOI COMB`  
**Date:** 2026-12-21  
**Gate:** `CONDITIONALLY READY — EXTERNAL ACTION REQUIRED`

---

## 1. Operational / External Blockers (Preventing Unconditional `PRODUCTION APPROVED`)

| ID | Blocker | Severity | Owner / Action Required |
|---|---|---|---|
| B-01 | **Live Backend Process Stale (PID `480`)** — `http://127.0.0.1:8000` returns `404` for `/api/v1/intelligence/status`, `/api/v1/goals`, and `/api/v1/monitors` because it started before those routes were added. | High (local ops) | Restart backend: `python start_riya.py --dev --show-dev-login` |
| B-02 | **Public HTTPS Domain, DNS & TLS Hosting** — No production domain, DNS records, TLS certificate, or remote server credentials configured. | High (external) | Provision host + DNS + TLS reverse proxy (`deploy/nginx.conf.example`) and run live HTTPS smoke tests |
| B-03 | **Clean Windows 11 VM Installer Validation (`NOT RUN`)** — No Hyper-V, Windows Sandbox, VMware, or VirtualBox available on the developer PC. | Medium (external infra) | Run clean install, Device Agent registration, music/video/browser/screenshot checks, upgrade, and uninstall on a clean Win11 VM |

## 2. Non-Blocking Functional & Operational Notes

| ID | Item | Impact | Recommended Next Step |
|---|---|---|---|
| N-01 | **`indian-market-mcp` Cold Start (~29.03s)** — Timed out once at `30.0s` under heavy concurrent pytest+build load; succeeded in `29.03s` standalone (`25` tools). | Medium | Keep MCP subprocess warm / pre-connected at backend startup or raise `initialize` timeout to `45s` |
| N-02 | **Opt-In Monitor Background Scheduler** — `UserMonitorManager.check_user_monitors()` is verified on-demand (`POST /api/v1/monitors/check`), with zero automatic polling loops. | Low | Wire an explicit opt-in scheduler tick when users enable background alerts |
| N-03 | **Move Release Bundles Out of `dist/`** — Fixed immediately via `build.emptyOutDir: false` in `vite.config.ts` so `npm run build` no longer wipes `dist/release/1.0.0/`. | Low | Long-term, store release packages under a sibling `release/` folder outside Vite's `dist/` |
| N-04 | **Direct Quarterly Filing Metrics (NPA / NIM / ROE)** — Yahoo v8 & DDG provide live quote + news accurately, and Gemini honestly flags missing granular quarterly figures. | Low | Optional: wire official NSE/BSE quarterly filings parser into `indian-market-mcp` |
| N-05 | **Interactive Mid-Step Cancellation** — Steps have timeouts and dependency abort, but dashboard cancel-button propagation into running worker threads is not yet wired. | Low | Add cooperative `threading.Event` cancel token to `IntelligenceEngine` |
| N-06 | **Playwright MCP E2E** — Unchanged code (previously 5/5 PASS with 26 tools & SSRF proxy); not re-run during this validation turn. | Low | Re-run `pytest tests/test_playwright_mcp_integration.py` before final public launch |
