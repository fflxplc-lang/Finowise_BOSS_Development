# RIYA–BOSS Final Owner Actions Checklist

No secrets, passwords, or private tokens are requested in chat or stored in repository files.

---

## 1. Mandatory — Close `BLK-2` (Staging Validation on `https://test.freedomlifex.in`)

1. **Provide authorized deployment access** to `finowise-test` (`/home/finowise-test/app`, port `3001`) via VPS SSH or by pushing the approved integrated code to the staging `deploy` branch:
   - BOSS files: `server.js`, `boss-riya-bridge.js`, `public/boss-riya-chat.js`, `public/index.html` (plus `access.js` unchanged).
   - RIYA service: FastAPI `DashboardServer` bound strictly to `127.0.0.1` inside its own Python venv.
2. **Create/verify a systemd unit for RIYA** on staging (e.g., `riya-boss-api.service`) bound to `127.0.0.1` with:
   - `RIYA_MULTI_USER_MODE=true`
   - `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`
   - `RIYA_PREWARM_MCP=1`
   - Configured Gemini API key via approved secret storage (`chmod 600`).
3. **Configure shared bridge secret** (`openssl rand -hex 32`) via `/home/finowise-test/app.env` and RIYA's env file:
   - Set `RIYA_BOSS_BRIDGE_SECRET` (same value in both services).
   - Set `RIYA_INTERNAL_URL` and `BOSS_INTERNAL_URL` to loopback URLs.
   - **Keep `BOSS_BRIDGE_ALLOW_TEST_USERS` unset.**
4. **Provide 4 authorized non-production staging test accounts** (via approved password manager, never in chat):
   - **Admin**, **Manager**, **RM**, **Ops** — with representative test clients/holdings/goals in staging MySQL and SOP PDFs mounted.
5. **Run staging E2E validation checklist** in [RIYA_BOSS_STAGING_VALIDATION.md](file:///e:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/RIYA_BOSS_STAGING_VALIDATION.md) confirming:
   - `/api/ria/v1/health` returns `200 LIVE` once authenticated.
   - Role scoping (`access.js`), multi-user isolation, approvals, memory, goals, Employee Chat (`chat.db`), and inline Playwright screenshot display.

## 2. Mandatory — Close `BLK-3a` (`ria-ai-fallback` Cold-Render Timer)

1. Run `tests/run.sh ria-ai-fallback` on the **target Linux headless Chromium CI runner** (no WSL/Docker/Linux exists locally) to confirm the unchanged `<=50 ms` assertion passes on the production test platform.
   - On Windows Chrome after our real fixes (`navFast` short-circuit, single `aiDrawPanel()`, `rAF` `dwtScrollToFocus()`, batched `alignTableHeads()`): warm `"open DWT"` = **`35.6 ms` idle / `49.7 ms` load (PASS)**, warm `"DWT dikhao"` = **`26.7 ms` (PASS)**, cold 1st `"DWT dikhao"` = **`61.3 ms` idle / `86.8 ms` load** (down from `136.9–190 ms`).

## 3. Optional (Non-Blocking Enhancements)

- **Gemini Quota Tier:** Ensure production Gemini billing/quota minimizes upstream `503 UNAVAILABLE` spikes (background MCP pre-warm already reduced warm `E2E-15` to `8.8s`).
- **Paired Windows Device Agent (`user_devices=0`):** Pair an authorized Windows PC only if remote desktop / music / video playback actions are needed.
- **Optional Integrations:** Local Ollama (`127.0.0.1:11434`), Alpha Vantage API key (3 skipped MCP unit tests), OpenClaw `dist/` build (180 manifests), and 34 OS CLI binaries for optional native skills.
