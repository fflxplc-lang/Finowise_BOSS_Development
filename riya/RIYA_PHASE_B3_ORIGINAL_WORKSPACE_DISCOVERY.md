# RIYA Phase B3 Original Workspace Discovery

**Date:** 2026-12-17  
**Active Project Root:** `e:\Nova newww AOI COMB\riya-dashboard`

---

## 1. Identified Locations (Section 1 Checklist)

| Item | Discovered Path / Value | Status | Evidence |
|---|---|---|---|
| 1. Current Antigravity workspace root | `e:\Nova newww AOI COMB\riya-dashboard` | **VERIFIED** | Active workspace; contains React + Vite frontend (`package.json`, `vite.config.ts`, `src/`), `.aistudio/artifacts/`, and today's validation reports. |
| 2. Original RIYA Python backend root | **Best/Newest Pre-Phase B3 Snapshot:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` (716.3 MB, `2026-11-23`)<br>**Older Copy:** `C:\Riya` (`2026-11-06`)<br>**Missing Original Source:** `C:\Users\lenovo\Desktop\Sze clude Combained Zip file\RIYA-Safe-Review-with-agents (2)\Mark-LIV-Riya-Advanced-Email-Security-v6 (3)` | **VERIFIED (Pre-Phase B3 only)** | Recorded in `BACKUP_INFO.txt` line 3; original `Sze clude Combained Zip file` folder no longer exists on Desktop. |
| 3. React Dashboard root | `e:\Nova newww AOI COMB\riya-dashboard` | **VERIFIED** | Last modified `2026-12-17 17:57`; proxies `/api` to `http://127.0.0.1:8000` (`vite.config.ts:48-54`). |
| 4. Phase B3 implementation location | **Backend:** NOT FOUND anywhere on `C:\`, `E:\`, `.gemini`, `AppData`, `OneDrive`, `.zip` archives, or WSL (`wsl -l -v` reports no distros).<br>**Frontend:** `e:\Nova newww AOI COMB\riya-dashboard\src` | **MISSING (Backend) / VERIFIED (Frontend)** | Exhaustive filesystem + archive scans returned zero hits for `session_adapter.py`, `api_router.py`, `test_phase_b3_memory_consolidation.py`, `memory_entries`, `memory_sessions`, `schema_migrations`, or `/api/v1/memory` in Python files. |
| 5. SQLite database location | `C:\Riya\memory\security.db` (`2026-11-06`)<br>`C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107\memory\security.db` (`2026-11-23`)<br>`C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_124414\memory\security.db` (`2026-11-23`) | **VERIFIED (Pre-Phase B3 DBs)** | All three are pre-Phase B3 (`journal_mode = delete`, `busy_timeout = 5000`, `integrity_check = ok`, no `memory_entries`/`schema_migrations`). |
| 6. Test directory | `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107\tests` (17 test files)<br>`C:\Riya\tests` (6 test files) | **VERIFIED (Pre-Phase B3 tests)** | Contains `test_native_skills_migration.py` (backup only), `test_step2a_foundation.py`, `test_policy_gate.py`, `test_email_security.py`, `test_step2e_intelligence.py`; **missing** `tests/test_phase_b3_memory_consolidation.py`. |
| 7. Phase B3 implementation and validation reports | **Prior Phase B3 implementation reports:** NOT FOUND on disk.<br>**Validation reports created 2026-12-17:** `e:\Nova newww AOI COMB\riya-dashboard\RIYA_PHASE_B3_*.md` (5 files). | **MISSING (Prior Implementation Reports)** | Only today's 5 validation reports exist. |
| 8. Git repository root and current branch | `C:\Users\lenovo\OneDrive - Finowise Freedom Group\Documents\antigravity\quick-nobel`<br>Branch: `master`, Commit: `f61471d Initial commit` | **VERIFIED (Legacy snapshot)** | Contains `Mark-LIV-main` (older snapshot lacking `security/database.py`, `memory/security.db`, `core/intelligence/context_and_memory.py`, and `core/native_skills.py`). No `.git` exists in `e:\Nova newww AOI COMB\riya-dashboard`, `C:\Riya`, or `Backup_215107`. |

---

## 2. Comparison: Original Snapshots vs. Active Workspace (`e:\Nova newww AOI COMB\riya-dashboard`)

- **Active workspace (`e:\Nova newww AOI COMB\riya-dashboard`)** is **frontend-only** (React 19 + Vite 8 + Tailwind CSS 4 + Express/Gemini SDK in `package.json`). It has no Python backend, no `security/`, no `memory/`, no `core/`, no `actions/`, and no `tests/`.
- **Backup snapshot (`Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107`)** is the **latest RIYA Python backend on disk**, containing `JarvisLive` (`main.py`), `core/native_skills.py`, `core/policy_gate.py`, `core/intelligence/context_and_memory.py`, `security/database.py`, `memory/memory_manager.py`, `actions/*`, and legacy `dashboard/server.py`, **but predates Phase B3** (no `dashboard/integration/*`, no `/api/v1/memory`, no SQLite `memory_entries`/`schema_migrations`, no WAL mode).
- **Other directories on disk confirmed NOT to be the Phase B3 RIYA Python backend:**
  - `E:\NOVA-AI` (separate NOVA-AI gateway project)
  - `C:\RiyaHub` and `C:\Users\lenovo\.riya` (OpenClaw/RiyaHub Node/TS runtime and state DB `riya.sqlite`)
  - `C:\Users\lenovo\Desktop\RIYA-Safe-Review-20261105-151812.zip` (Nov 5 archive; contains zero `session_adapter`, `api_router`, or `phase_b3` files)
