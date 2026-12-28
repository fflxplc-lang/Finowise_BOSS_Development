# RIYA + BOSS Phase 3 — Rollback Procedure

1. **Instant Feature Kill-Switch:** Unset `RIYA_BOSS_BRIDGE_SECRET` in BOSS and RIYA env files and restart. BOSS transparently falls back to its original `aiSend()` path (`ria_engine` + `/api/ai/chat` + `ria-builtin.js`); RIYA rejects all bridge headers.
2. **File-Level Rollback:** Restore pre-Phase 2/3 snapshots from `.backups_phase2_optionc\` (see [RIYA_BOSS_PHASE2_ROLLBACK.md](file:///e:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/RIYA_BOSS_PHASE2_ROLLBACK.md)), plus restore `core/intelligence/intent_understanding.py`, `core/intelligence/planning_engine.py`, `actions/playwright_mcp_tool.py`, and remove `security/boss_bridge.py`, `actions/boss_crm_tools.py`, `tests/conftest.py`, `tests/test_option_c_plus_integration.py`.
3. **BOSS Rollback:** Delete working copy `E:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091` or re-extract original immutable `finowise-boss-test-6025091.zip`.
4. **DB Note:** Production BOSS databases (`data.json`/MySQL, `users.db`, `chat.db`) were never touched. Pytest runs are isolated via `tests/conftest.py`.
