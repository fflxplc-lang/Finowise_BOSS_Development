# RIYA + BOSS Phase 4 — Staging & Production Deployment Checklist

## 1. Pre-Deployment Backups
- [ ] Back up BOSS `data.json` (or MySQL dump), `users.db`, `chat.db`, `connections.json`, and `ria-engine.sqlite`.
- [ ] Back up RIYA `memory/security.db` and `config/` (keep `master_security.key` safe; never commit secrets).

## 2. Required Environment Variables
**Both BOSS & RIYA:**
- [ ] `RIYA_BOSS_BRIDGE_SECRET` — strong random secret (>= 32 chars, mode `0600`).

**RIYA (`127.0.0.1:8000`):**
- [ ] `RIYA_MULTI_USER_MODE=true`
- [ ] `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`
- [ ] `RIYA_ALLOW_PYTHON_EXEC=false`
- [ ] `RIYA_PLAYWRIGHT_SSRF_PROXY=true`
- [ ] `RIYA_PLAYWRIGHT_ALLOW_LOCALHOST=false`
- [ ] `BOSS_INTERNAL_URL=http://127.0.0.1:<BOSS_PORT>`
- [ ] `GEMINI_API_KEY` (or `config/api_keys.json` — funded quota tier).

**BOSS (`server.js`):**
- [ ] `RIYA_INTERNAL_URL=http://127.0.0.1:8000`
- [ ] `BOSS_INTERNAL_URL=http://127.0.0.1:<BOSS_PORT>`
- [ ] Existing `CRM_SESSION_SECRET`, `RIA_ENGINE_PORT=8765`, `RIA_ENGINE_TOKEN`, SMTP/LiveKit vars unchanged.
- [ ] Ensure `BOSS_BRIDGE_ALLOW_TEST_USERS` is **UNSET / NOT `1`** in staging and production!

## 3. Startup Order & Health Checks
1. [ ] Start BOSS `ria_engine` (`127.0.0.1:8765`) → `GET /health` returns `200`.
2. [ ] Start RIYA FastAPI (`127.0.0.1:8000`) → `GET /api/v1/health` returns `LIVE`.
3. [ ] Start BOSS Express (`node server.js`) → `GET /api/health` returns `200`, `GET /api/ria/v1/health` (signed in) returns `ok: true`.
4. [ ] Confirm `GET /api/ria/v1/terminal/sessions` returns `403` even for a BOSS Admin session.
5. [ ] Confirm `GET /api/ria/v1/health` without session returns `401`.

## 4. Staging Acceptance Before Production Flip
- [ ] Run `cd tests && npm install && bash run.sh ria-engine ria-financial-plan ria-research ria-market-mf ria-scoped-access` on staging.
- [ ] Complete live browser click-through of `E2E-15, 20, 22, 29, 31–34` in BOSS AI Chat.
- [ ] Confirm Employee Chat & Calls (`chat.db`) work unaffected.
- [ ] Confirm kill-switch rollback (unset `RIYA_BOSS_BRIDGE_SECRET` → BOSS falls back cleanly to `ria-builtin.js`).
