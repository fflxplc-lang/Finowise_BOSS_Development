# RIYA + BOSS Phase 2 — Rollback Procedure

All pre-modification RIYA files (including a snapshot of `memory/security.db`) were backed up to `.backups_phase2_optionc\` before Phase 2 edits. The original uploaded BOSS snapshot (`finowise-boss-test-6025091.zip` and scratch extract) was never modified.

## 1. Disable Bridge Without Removing Code (Instant Rollback)
Unset `RIYA_BOSS_BRIDGE_SECRET` in both BOSS and RIYA environments and restart.
- `boss-riya-bridge.js` immediately fails closed (`NOT_CONFIGURED`).
- `public/boss-riya-chat.js` sees `ok: false` from `/api/ria/v1/health` and transparently falls back to BOSS's original `aiSend()` path (`ria_engine` + `/api/ai/chat` + `ria-builtin.js`).
- `security/boss_bridge.py` refuses all `X-RIYA-Boss-Assertion` headers.

## 2. Full File-Level Rollback — RIYA
From `e:\combain with boss\Nova newww AOI COMB\Nova newww AOI Boss Com` (PowerShell):
```powershell
$backup = ".backups_phase2_optionc"
Get-ChildItem -Recurse -File $backup | ForEach-Object {
  $rel = $_.FullName.Substring((Resolve-Path $backup).Path.Length + 1)
  Copy-Item $_.FullName $rel -Force
}
Remove-Item -Force -ErrorAction SilentlyContinue "security\boss_bridge.py","actions\boss_crm_tools.py","tests\conftest.py","tests\test_option_c_plus_integration.py"
```
Rebuild RIYA frontend only if needed: `npm run build`.

## 3. Full File-Level Rollback — BOSS Working Copy
Delete `E:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091` (or re-extract cleanly from the original `finowise-boss-test-6025091.zip`).

## 4. Database Safety
- No production `data.json`, MySQL schema, `users.db`, or `chat.db` was touched.
- `memory/security.db` row counts were verified byte-identical before and after Phase 2 tests (`tasks=398`, `memory_entries=60`, `chat_sessions=1`, `chat_messages=30`, `user_devices=0`, `security_approvals=41`, `admin_users=2`, `native_skills=133`).
