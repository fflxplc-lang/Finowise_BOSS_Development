# RIYA Phase B3 Source Recovery Inventory

**Date:** 2026-12-17  
**Primary Pre-Phase B3 Backend Base Located:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107`  
**Active Frontend Root:** `e:\Nova newww AOI COMB\riya-dashboard`

> **CRITICAL HONESTY NOTICE:** None of the **Phase B3-specific backend files or Phase B3 backend modifications** exist anywhere on `C:\` or `E:\`. The inventory below distinguishes between **Phase B3 Frontend files (present)**, **Pre-Phase B3 Backend base files (present in Nov 23 backup)**, and **Missing Phase B3 Backend/Test files**.

---

## 1. SQLite Layer

| File / Feature | Exists? | Phase B3 Version? | Verified Findings |
|---|---|---|---|
| `security/database.py` | **YES** (in `Backup_215107` & `C:\Riya`) | **NO (Pre-Phase B3)** | Has 10 security tables + `native_skills` (`Backup_215107`). Missing `WAL`, `synchronous=NORMAL`, `schema_migrations`, secondary indexes, `memory_entries`, `memory_sessions`, and deterministic `conn.close()` in `get_connection()`. |
| `memory/security.db` | **YES** (in `Backup_215107` & `C:\Riya`) | **NO (Pre-Phase B3)** | `PRAGMA journal_mode` = `delete`, `busy_timeout` = `5000`, `integrity_check` = `ok`. Missing `memory_entries`, `memory_sessions`, `schema_migrations`. |

## 2. Memory Backend

| File / Feature | Exists? | Phase B3 Version? | Verified Findings |
|---|---|---|---|
| `memory/memory_manager.py` | **YES** (in `Backup_215107` & `C:\Riya`) | **NO (Pre-Phase B3)** | Uses JSON file `MEMORY_PATH = BASE_DIR / "memory" / "long_term.json"`. Missing SQLite CRUD, `memory_entries`, `memory_sessions`, `norm_key` deduplication, and idempotent import of the 10 root JSON-only keys. Preserves `MEMORY_PATH` and `boss_profile` / `learned_skills_and_rules` JSON compatibility. |
| `long_term.json` (root) | **YES** (in `Backup_215107` & `C:\Riya`) | **YES (Source Data)** | `Backup_215107\long_term.json` has 14 keys; `C:\Riya\long_term.json` has 13 keys. Both contain the **exact 10 root-only keys** absent from `memory/long_term.json`. |
| `memory/long_term.json` | **YES** (in `Backup_215107` & `C:\Riya`) | **YES (Source Data)** | Intact with 15 top-level keys in both `C:\Riya` and `Backup_215107`. |

## 3. Runtime Integration

| File | Exists? | Phase B3 Version? | Verified Findings |
|---|---|---|---|
| `core/intelligence/context_and_memory.py` | **YES** (`Backup_215107` & `C:\Riya`) | **NOT VERIFIED / Pre-Phase B3** | Calls `memory.memory_manager` (`load_memory`, `search_memory`, `_entry_value`) cleanly; compatible interface, no Phase B3-specific markers. |
| `actions/proactive.py` | **YES** (`Backup_215107` & `C:\Riya`) | **NOT VERIFIED / Pre-Phase B3** | Present in legacy snapshot. |
| `actions/background_monitor.py` | **YES** (`Backup_215107` & `C:\Riya`) | **NOT VERIFIED / Pre-Phase B3** | Present in legacy snapshot. |
| `actions/save_boss_details.py` | **YES** (`Backup_215107` & `C:\Riya`) | **NOT VERIFIED / Pre-Phase B3** | Present in legacy snapshot. |
| `actions/self_learning.py` | **YES** (`Backup_215107` & `C:\Riya`) | **NOT VERIFIED / Pre-Phase B3** | Present in legacy snapshot. |
| `main.py` | **YES** (`Backup_215107` & `C:\Riya`) | **NOT VERIFIED / Pre-Phase B3** | `JarvisLive` primary runtime present; 2694 lines in `C:\Riya`. |
| `core/native_skills.py` | **YES** (`Backup_215107` only; missing in `C:\Riya`) | **Pre-Phase B3 (Nov 23)** | Verified present and passing `test_native_skills_migration.py` (19/19) in `Backup_215107`. |

## 4. Dashboard Integration (Backend)

| File / Feature | Exists? | Phase B3 Version? | Verified Findings |
|---|---|---|---|
| `dashboard/integration/session_adapter.py` | **NO** | **MISSING** | Not found anywhere on `C:\` or `E:\`. |
| `dashboard/integration/api_router.py` | **NO** | **MISSING** | Not found anywhere on `C:\` or `E:\`. |
| `dashboard/integration/schemas.py` | **NO** | **MISSING** | Not found anywhere on `C:\` or `E:\`. |
| `/api/v1/memory` endpoints, EventBus integration, v1 Auth/RBAC | **NO** | **MISSING** | Only legacy `dashboard/server.py` (`/login`, `/api/command`, `/api/wake`, `/api/upload`, `/api/files`) and `security/routes.py` (`/api/security/*`) exist. |

## 5. Frontend (`e:\Nova newww AOI COMB\riya-dashboard`)

| File | Exists? | Phase B3 Version? | Verified Findings |
|---|---|---|---|
| `src/api/types.ts` | **YES** | **YES** | Defines `MemoryEntryItem`, `MemoryListResponse`, `AuthSessionInfo`, `ChatSessionSummary`, `TaskItem`, etc. |
| `src/api/client.ts` | **YES** | **YES** | Implements `riyaApi.listMemory`, `saveMemory`, `deleteMemory`, Bearer + `X-CSRF-Token` headers. |
| `src/state/useRiyaDashboard.ts` | **YES** (path is `src/state/`, not `src/hooks/`) | **YES** | Implements `memoryData`, `rememberMemory`, `forgetMemory`, `demoMode` guards. |
| `src/App.tsx` | **YES** | **YES (1 bug)** | Renders Long-Term Memory panel + 8 workspace tabs (`src/App.tsx:993-1000`). Bug: `onSubmit` at lines 376-386 lacks `catch` block. |

## 6. Tests

| File | Exists? | Phase B3 Version? | Verified Findings |
|---|---|---|---|
| `tests/test_phase_b3_memory_consolidation.py` | **NO** | **MISSING** | Not found anywhere on `C:\` or `E:\`. |
| `tests/test_native_skills_migration.py` | **YES** (`Backup_215107` only) | **Pre-Phase B3 (Nov 23)** | 19/19 passed when run from `Backup_215107` root. |
| `tests/test_step2a_foundation.py` | **YES** (`Backup_215107` & `C:\Riya`) | **Pre-Phase B3** | 20/20 passed (1 deselected) in `Backup_215107`; 17/20 passed, 3 failed (1 deselected) in `C:\Riya`. |
| `tests/test_policy_gate.py`, `test_email_security.py`, `test_step2e_intelligence.py` | **YES** (`Backup_215107`) | **Pre-Phase B3** | `test_policy_gate.py` 20/20 passed (including OpenClaw Runtime tests); `test_email_security.py` 13/13 passed; `test_step2e_intelligence.py` 16/16 passed. |

---

## 7. Summary Counts

- **Phase B3 Frontend files present in active workspace:** 4
- **Pre-Phase B3 Python backend/test/data files located in `Backup_215107`:** 14 core items listed above (out of 18 requested backend/test items)
- **Recovered Phase B3-specific backend files:** **0**
- **Missing Phase B3-specific backend/test files:** **4** brand-new files (`dashboard/integration/session_adapter.py`, `dashboard/integration/api_router.py`, `dashboard/integration/schemas.py`, `tests/test_phase_b3_memory_consolidation.py`) + **Phase B3 backend deltas** in `security/database.py`, `memory/memory_manager.py`, and runtime integration modules.
