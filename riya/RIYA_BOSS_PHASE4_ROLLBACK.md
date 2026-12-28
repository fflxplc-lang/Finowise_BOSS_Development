# RIYA + BOSS Phase 4 — Rollback Procedure (Verified Live)

## Verified Instant Kill-Switch
Tested live against isolated Express server mounting `boss-riya-bridge.js` with `RIYA_BOSS_BRIDGE_SECRET` unset:
- `GET /api/ria/v1/health` → `200 {"ok":false,"status":"NOT_CONFIGURED","error":"RIYA_BOSS_BRIDGE_SECRET is not set."}`
- `GET /api/internal/ria/clients` → `401 {"error":"Unauthorized internal RIYA request: Bridge secret not configured."}`

Removing `RIYA_BOSS_BRIDGE_SECRET` immediately disables the bridge and transparently routes BOSS AI Chat back to its original `aiSend()` path (`ria_engine` + `/api/ai/chat` + `ria-builtin.js`).

## Full File-Level Rollback
Restore from `.backups_phase2_optionc\` (see [RIYA_BOSS_PHASE3_ROLLBACK.md](file:///e:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/RIYA_BOSS_PHASE3_ROLLBACK.md)). Original `finowise-boss-test-6025091.zip` remains untouched.
