# RIYA Phase B3 File-by-File Restoration Plan

**Date:** 2026-12-17  
**Source Base Available on Disk:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` (Pre-Phase B3 Python backend)  
**Active Project Target:** `e:\Nova newww AOI COMB\riya-dashboard` (or parent integration root `e:\Nova newww AOI COMB\RIYA-Backend` / co-located Python backend root — **do not overwrite frontend files**)

> **EXECUTION BLOCKER:** Because the original **Phase B3 backend source files** (`dashboard/integration/*`, Phase B3 `security/database.py`, Phase B3 `memory/memory_manager.py`, and `tests/test_phase_b3_memory_consolidation.py`) were **not found** on disk, **Phase B3 restoration cannot execute yet** without obtaining the Phase B3 backend source from its external backup/branch/archive. The table below documents the exact status and planned action for every file in Section 2 & Section 7.

---

## 1. File-by-File Matrix

| File | Source (Original / Discovered Path) | Destination (Active Project Path) | Status | Action | Dependencies | Risk | Validation |
|---|---|---|---|---|---|---|---|
| `riya-dashboard/src/api/types.ts` | `e:\Nova newww AOI COMB\riya-dashboard\src\api\types.ts` | `e:\Nova newww AOI COMB\riya-dashboard\src\api\types.ts` | **Exists (Phase B3)** | **Keep** | None | Low | `npm run lint`, `npm run build` |
| `riya-dashboard/src/api/client.ts` | `e:\Nova newww AOI COMB\riya-dashboard\src\api\client.ts` | `e:\Nova newww AOI COMB\riya-dashboard\src\api\client.ts` | **Exists (Phase B3)** | **Keep** | `types.ts` | Low | `npm run lint`, Browser E2E |
| `riya-dashboard/src/state/useRiyaDashboard.ts` | `e:\Nova newww AOI COMB\riya-dashboard\src\state\useRiyaDashboard.ts` | `e:\Nova newww AOI COMB\riya-dashboard\src\state\useRiyaDashboard.ts` | **Exists (Phase B3; path is `state/` not `hooks/`)** | **Keep** | `client.ts`, `ws.ts`, `types.ts` | Low | `npm run lint`, Browser E2E |
| `riya-dashboard/src/App.tsx` | `e:\Nova newww AOI COMB\riya-dashboard\src\App.tsx` | `e:\Nova newww AOI COMB\riya-dashboard\src\App.tsx` | **Exists (Conflict: unauth `Remember` `onSubmit` uncaught rejection at L376-386)** | **Merge (Targeted Fix)** | `useRiyaDashboard.ts`, `ApiError` | Low | `npm run lint`, `npm run build`, Browser E2E |
| `dashboard/integration/schemas.py` | **Missing from machine** | `<RIYA_BACKEND_ROOT>\dashboard\integration\schemas.py` | **Missing** | **Restore (Requires external source)** | Pydantic / FastAPI | High | Import check + API schema test |
| `dashboard/integration/session_adapter.py` | **Missing from machine** | `<RIYA_BACKEND_ROOT>\dashboard\integration\session_adapter.py` | **Missing** | **Restore (Requires external source)** | `security/database.py`, `memory/memory_manager.py`, `core/*` | High | `test_phase_b3_memory_consolidation.py` + Live API |
| `dashboard/integration/api_router.py` | **Missing from machine** | `<RIYA_BACKEND_ROOT>\dashboard\integration\api_router.py` | **Missing** | **Restore (Requires external source)** | `session_adapter.py`, `schemas.py`, `security/rbac.py`, `security/admin_auth.py` | High | `/api/v1/memory` CRUD + RBAC + CSRF E2E |
| `dashboard/server.py` | `Backup_215107\dashboard\server.py` (Pre-Phase B3) | `<RIYA_BACKEND_ROOT>\dashboard\server.py` | **Conflict (Pre-Phase B3; lacks `/api/v1` router mount)** | **Merge (after recovering Phase B3 mount)** | `dashboard/integration/api_router.py`, `security/routes.py` | Medium | Backend startup on `:8000` + `/api/v1/health` |
| `security/database.py` | `Backup_215107\security\database.py` (Pre-Phase B3) | `<RIYA_BACKEND_ROOT>\security\database.py` | **Conflict (Pre-Phase B3; lacks WAL, `synchronous=NORMAL`, `schema_migrations`, `memory_entries`, `memory_sessions`)** | **Merge (Recover Phase B3 delta before running)** | `sqlite3`, `cryptography` | High | `PRAGMA journal_mode=wal`, `busy_timeout=5000`, `integrity_check=ok`, concurrency test |
| `memory/memory_manager.py` | `Backup_215107\memory\memory_manager.py` (Pre-Phase B3) | `<RIYA_BACKEND_ROOT>\memory\memory_manager.py` | **Conflict (Pre-Phase B3; JSON-only, lacks SQLite CRUD & `norm_key` migration)** | **Merge (Recover Phase B3 delta before running)** | `security/database.py`, `long_term.json`, `memory/long_term.json` | High | `test_phase_b3_memory_consolidation.py`, `test_step2a_foundation.py` |
| `core/intelligence/context_and_memory.py` | `Backup_215107\core\intelligence\context_and_memory.py` | `<RIYA_BACKEND_ROOT>\core\intelligence\context_and_memory.py` | **Exists (Pre-Phase B3)** | **Restore / Verify against Phase B3** | `memory/memory_manager.py` | Medium | `test_step2e_intelligence.py` |
| `actions/proactive.py` | `Backup_215107\actions\proactive.py` | `<RIYA_BACKEND_ROOT>\actions\proactive.py` | **Exists (Pre-Phase B3)** | **Restore / Verify** | `memory/memory_manager.py` | Low | `test_step2a_foundation.py` |
| `actions/background_monitor.py` | `Backup_215107\actions\background_monitor.py` | `<RIYA_BACKEND_ROOT>\actions\background_monitor.py` | **Exists (Pre-Phase B3)** | **Restore / Verify** | `memory/memory_manager.py` | Low | `test_step2a_foundation.py` |
| `actions/save_boss_details.py` | `Backup_215107\actions\save_boss_details.py` | `<RIYA_BACKEND_ROOT>\actions\save_boss_details.py` | **Exists (Pre-Phase B3)** | **Restore / Verify** | `memory/memory_manager.py` | Low | `test_step2a_foundation.py` (`TestPhase4MemoryUnification`) |
| `actions/self_learning.py` | `Backup_215107\actions\self_learning.py` | `<RIYA_BACKEND_ROOT>\actions\self_learning.py` | **Exists (Pre-Phase B3)** | **Restore / Verify** | `memory/memory_manager.py` | Low | `test_step2a_foundation.py` (`TestPhase4MemoryUnification`) |
| `main.py` | `Backup_215107\main.py` | `<RIYA_BACKEND_ROOT>\main.py` | **Exists (Pre-Phase B3)** | **Restore / Merge Phase B3 startup hooks** | `core/*`, `actions/*`, `memory/*`, `dashboard/*` | Medium | Startup & restart verification |
| `core/native_skills.py` | `Backup_215107\core\native_skills.py` | `<RIYA_BACKEND_ROOT>\core\native_skills.py` | **Exists (Pre-Phase B3; missing in `C:\Riya`)** | **Restore** | `core/policy_gate.py`, `security/database.py` | Low | `tests/test_native_skills_migration.py` (19/19) |
| `tests/test_phase_b3_memory_consolidation.py` | **Missing from machine** | `<RIYA_BACKEND_ROOT>\tests\test_phase_b3_memory_consolidation.py` | **Missing** | **Restore (Requires external source)** | Phase B3 `database.py`, `memory_manager.py`, `api_router.py` | High | `pytest tests/test_phase_b3_memory_consolidation.py` |
| `tests/test_native_skills_migration.py` | `Backup_215107\tests\test_native_skills_migration.py` | `<RIYA_BACKEND_ROOT>\tests\test_native_skills_migration.py` | **Exists (Nov 23)** | **Restore** | `core/native_skills.py`, `security/database.py` | Low | `pytest tests/test_native_skills_migration.py` |
| `tests/test_step2a_foundation.py` | `Backup_215107\tests\test_step2a_foundation.py` | `<RIYA_BACKEND_ROOT>\tests\test_step2a_foundation.py` | **Exists (Nov 23)** | **Restore** | `core/*`, `actions/*`, `memory/*` | Low | `pytest tests/test_step2a_foundation.py` |
| `memory/long_term.json` & `long_term.json` | `C:\Riya` / `Backup_215107` (verify active copy first) | `<RIYA_BACKEND_ROOT>\` & `<RIYA_BACKEND_ROOT>\memory\` | **Exists (Preserve)** | **Keep (Read-only migration input)** | None | High | Key count + byte preservation check |
| `memory/security.db` | Active `memory/security.db` (do NOT overwrite with old DB) | `<RIYA_BACKEND_ROOT>\memory\security.db` | **Conflict (Pre-Phase B3 schema)** | **Keep & Migrate in-place only after Phase B3 code recovery** | Phase B3 `security/database.py` | High | `PRAGMA integrity_check`, `schema_migrations`, row count checks |

---

## 2. Dashboard `Remember` Error Fix Plan (Section 7)

**Target:** `e:\Nova newww AOI COMB\riya-dashboard\src\App.tsx` (lines 78–82 and 375–423)

### Current Verified Defect
At `src/App.tsx:376-386`:
```tsx
onSubmit={async (e) => {
  e.preventDefault();
  if (!memKey.trim() || !memVal.trim()) return;
  setMemBusy(true);
  try {
    await riya.rememberMemory(memCat, memKey.trim(), memVal.trim());
    setMemKey('');
    setMemVal('');
  } finally {
    setMemBusy(false);
  }
}}
```
When unauthenticated (or when backend returns 401/403/422/500/network failure), `riya.rememberMemory` throws `ApiError` (or `TypeError` on network failure), which escapes the `try/finally` as an unhandled promise rejection (`Uncaught (in promise) Error: Not authenticated` at `src/api/client.ts:34`), clears nothing, and shows no feedback to the user.

### Planned Minimal Fix (Do Not Apply Until Execution Approval)
1. Add component state alongside `memBusy` (`src/App.tsx:81`):
   `const [memError, setMemError] = useState('');`
2. Clear `setMemError('')` at the start of `onSubmit`, and add a `catch (err)` block before `finally`:
   - If `err instanceof ApiError` (status `401`/`403`), display a clear inline authentication/authorization message (e.g., `err.detail` / `"Sign in required to save memory"`).
   - If `err instanceof Error` (network or backend validation error), display `err.message`.
   - Otherwise display `'Failed to save memory entry'`.
   - Keep `memKey` and `memVal` intact on error so the user doesn't lose input and never report success or switch to Demo Mode.
3. Also wrap `forgetMemory` click handler (`src/App.tsx:446`) with error capture into `memError` so delete failures are surfaced inline too.
4. Render `{memError && (<div role="alert" className="...">{memError}</div>)}` inside the `activeSettingTab === 'memory'` panel while preserving the existing UI layout.
