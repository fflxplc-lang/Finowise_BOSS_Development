# RIYA Phase B3 Active Project Compatibility Analysis

**Date:** 2026-12-17  
**Active Project:** `e:\Nova newww AOI COMB\riya-dashboard`  
**Latest Python Backend Base on Disk:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` (Pre-Phase B3)

---

## 1. Compatibility Matrix

| Dimension | Active Project (`riya-dashboard`) | Pre-Phase B3 Backend (`Backup_215107`) | Gap / Compatibility Finding |
|---|---|---|---|
| **Missing Backend Files** | Contains no Python backend (`security/`, `memory/`, `core/`, `actions/`, `dashboard/`, `main.py`, `tests/`). | Has `JarvisLive` (`main.py`), `security/`, `memory/`, `core/`, `actions/`, `tests/` (up to Nov 23). | Missing Phase B3 `dashboard/integration/{session_adapter.py,api_router.py,schemas.py}` and `tests/test_phase_b3_memory_consolidation.py`, plus Phase B3 SQLite memory code. |
| **Existing Frontend Files** | Complete React 19 + Vite 8 app (`src/App.tsx`, `src/api/client.ts`, `src/api/types.ts`, `src/state/useRiyaDashboard.ts`, `AuthModal.tsx`, `StatusBadge.tsx`). | Only legacy static HTML/JS dashboard (`dashboard/static/`, `dashboard/server.py`). | Active `riya-dashboard` supersedes `dashboard/static/` and preserves all 8 workspace tabs (`terminal`, `activity`, `tasks`, `files`, `agents`, `browser`, `tools`, `monitor`). |
| **Hook Path Difference** | Hook is at `src/state/useRiyaDashboard.ts`. | N/A | Spec references `riya-dashboard/src/hooks/useRiyaDashboard.ts`; actual active path is `src/state/useRiyaDashboard.ts`. Keep `src/state/useRiyaDashboard.ts` to avoid breaking imports. |
| **API Schema & Route Differences** | Calls `/api/v1/health`, `/api/v1/auth/session`, `/api/v1/memory`, `/api/v1/chat/*`, `/api/v1/terminal/*`, `/api/v1/tasks`, `/api/v1/agents`, `/api/v1/skills`, `/api/v1/tools`, `/api/v1/plugins`, `/api/v1/system/*`, `/api/v1/mcp/status`, `/api/v1/browser/status`, `/api/v1/files`, `/api/v1/events`, `/api/v1/approvals`, and `/api/security/auth/login-step1`, `login-step2`, `logout`, plus WebSocket `/api/v1/ws` (via `vite.config.ts` proxy to `127.0.0.1:8000`). | `dashboard/server.py` only implements `/login`, `/api/command`, `/api/wake`, `/api/upload`, `/api/files`, `/ws`. `security/routes.py` implements `/api/security/*` (`login-step1`, `login-step2`, `logout`, etc.). | `/api/security/auth/*` matches `security/routes.py`, **but every `/api/v1/*` endpoint expected by `riya-dashboard` is missing from `Backup_215107`**. |
| **Database Path & Schema Differences** | Expects SQLite-backed `memory`, `sessions`, `tasks` via `/api/v1/*`. | `memory/security.db` has 13 tables (10 security + `native_skills` + `_lock_probe` + `sqlite_sequence`), `journal_mode=delete`, no `memory_entries`, `memory_sessions`, or `schema_migrations`. | Cannot connect `riya-dashboard` Live Memory panel to `Backup_215107` until Phase B3 `dashboard/integration/*` and `security/database.py`/`memory_manager.py` Phase B3 updates are recovered. |
| **Missing Dependencies** | Node deps installed in `node_modules/`. | `requirements.txt` includes `fastapi>=0.110,<1`, `uvicorn[standard]>=0.27,<1`, `cryptography>=42,<50`, `PyQt6`, `google-genai`, etc.; Python 3.13.15 + `pytest 8.3.2` installed globally (`starlette` logs `python_multipart` deprecation warning). | No extra gateway/engine needed; `JarvisLive` (`main.py`) + FastAPI/uvicorn stack in `requirements.txt` matches. |
| **Import-Path Differences** | N/A (Frontend). | Python modules assume `PROJECT_ROOT` on `sys.path` (`from security.database import ...`, `from memory.memory_manager import ...`, `from core...`). | When integrated into a unified root, Python backend commands must run from the RIYA root (avoiding CWD errors seen when `test_native_skills_migration.py` was invoked from `riya-dashboard`). |
| **Runtime Initialization Differences** | Vite dev server runs on `:3000` (`npm run dev`), proxying `/api` -> `127.0.0.1:8000`. | `main.py` starts `JarvisLive` and `dashboard/server.py` on port `8000` with legacy routes. | Phase B3 mounts `api_router` (`/api/v1/*`) onto the FastAPI app in `dashboard/server.py` while keeping `JarvisLive` as primary runtime. |
| **Frontend Error Handling Conflict** | `src/App.tsx:376-386` `Remember` `onSubmit` lacks `catch`, causing `"Uncaught (in promise) Error: Not authenticated"` in unauthenticated Live Mode. | N/A | Requires targeted `try/catch` fix in `src/App.tsx` (see Restoration Plan). |

---

## 2. Preservation Confirmation

- Existing React Dashboard design and all **8 workspace tabs** (`Terminal`, `Live Activity`, `Plan & Tasks`, `Files & Code`, `Agents`, `Browser`, `API & Tools`, `System Monitor`) are intact in `e:\Nova newww AOI COMB\riya-dashboard\src\App.tsx`.
- `JarvisLive` (`main.py`) remains the intended primary runtime; no secondary agent engine, memory service, database, or gateway is proposed.
