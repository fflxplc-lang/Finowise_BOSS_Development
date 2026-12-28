# RIYA Phase B3 Recovery & Validation Plan

**Date:** 2026-12-17  
**Prerequisite:** Recover/obtain the missing Phase B3 Python backend files (`dashboard/integration/*`, Phase B3 `security/database.py`, Phase B3 `memory/memory_manager.py`, `tests/test_phase_b3_memory_consolidation.py`) before execution.

---

## 1. Controlled Restoration Sequence (Pending Approval & Missing Source Recovery)

1. **Locate Missing Phase B3 Backend Source:** Obtain the missing Phase B3 Python backend from the user's original source location (not currently present on `C:\` or `E:\`).
2. **Stage Unified Backend Root:** Confirm target backend path alongside `e:\Nova newww AOI COMB\riya-dashboard` (using `Backup_215107` as the pre-Phase B3 Python base if restoring incrementally, never modifying existing backups).
3. **Restore Phase B3 Modules & Integration Router:**
   - Apply Phase B3 `security/database.py` (WAL, `synchronous=NORMAL`, `busy_timeout=5000`, `schema_migrations`, `memory_entries`, `memory_sessions`, indexes, deterministic connection close).
   - Apply Phase B3 `memory/memory_manager.py` (SQLite CRUD, `norm_key` deduplication, idempotent import of all 10 root keys, `MEMORY_PATH` test isolation, legacy compatibility).
   - Restore `dashboard/integration/{schemas.py,session_adapter.py,api_router.py}` and mount `/api/v1/*` in `dashboard/server.py` while keeping `JarvisLive` (`main.py`) as the primary runtime.
   - Restore `tests/test_phase_b3_memory_consolidation.py` and verify runtime integrations (`core/intelligence/context_and_memory.py`, `actions/*`, `core/native_skills.py`).
4. **Apply Frontend `Remember` Error-Handling Fix:**
   - Update `e:\Nova newww AOI COMB\riya-dashboard\src\App.tsx` (`onSubmit` around line 376 and `forgetMemory` around line 446) to catch `ApiError` / network errors and render inline alerts without touching Demo Mode or the 8 workspace tabs.
5. **Confirm Target `security.db` & Run Additive Migration:**
   - Confirm exact active `memory/security.db` path with the user, record pre-migration row counts, execute additive migration, and verify idempotency and JSON preservation.

---

## 2. Post-Restoration Validation Gate

1. **Python Regression Suites (run from backend root):**
   - `python -m pytest -v tests/test_phase_b3_memory_consolidation.py`
   - `python -m pytest -v tests/test_native_skills_migration.py`
   - `python -m pytest -v tests/test_step2a_foundation.py`
   - `python -m pytest -v tests/test_policy_gate.py tests/test_email_security.py tests/test_step2e_intelligence.py`
2. **SQLite Concurrency & Integrity Checks:**
   - Verify `PRAGMA journal_mode == wal`, `PRAGMA synchronous == 1` (`NORMAL`), `PRAGMA busy_timeout == 5000`, `PRAGMA integrity_check == ok`, `schema_migrations` version, concurrent read/write test with zero `database is locked` errors, and deterministic connection close.
3. **Frontend Build & Lint (`e:\Nova newww AOI COMB\riya-dashboard`):**
   - `npm run lint`
   - `npm run build`
4. **Live End-to-End & Browser Security Validation:**
   - Start backend on `127.0.0.1:8000` and Vite on `localhost:3000`.
   - Verify `/api/v1/memory` authenticated CRUD across backend restart, unauthorized/RBAC/CSRF rejection, Demo vs. Live Mode isolation, inline `Remember` error handling when unauthenticated, and zero secret/memory value leakage in server logs.
