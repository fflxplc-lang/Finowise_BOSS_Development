# RIYA AI — Complete Frontend + Backend + Authentication + Runtime Integration Audit

**Audit Date:** 2026-12-17  
**Audit Scope:** Active React Dashboard (`E:\Nova newww AOI COMB\riya-dashboard`) and candidate RIYA backend sources (`Backup_215107`, `C:\Riya`, `C:\Users\ACER\...`)  
**Execution Mode:** **AUDIT ONLY** (Zero source edits, zero dependency changes, zero database migrations, zero credential alterations)

---

## A. Executive Summary

The active React Dashboard (`E:\Nova newww AOI COMB\riya-dashboard`) cannot connect to the RIYA backend, authenticate administrators end-to-end, or operate in Live Mode for three verified root causes:

1. **P0 — No RIYA Backend Process Running on Port 8000 (`VERIFIED`):** `netstat -ano` and `Get-Process` confirm no process is listening on `127.0.0.1:8000`, causing Vite's `/api` proxy (`vite.config.ts:48-54`) to return `502 Bad Gateway` / `ECONNREFUSED` on `/api/v1/health`.
2. **P0 — Entire `/api/v1/*` & `/api/v1/ws` Backend Integration Layer Is Missing From All Available Backend Sources (`VERIFIED`):** Both accessible historical Python backends (`Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` and `C:\Riya`) only implement legacy `dashboard/server.py` routes (`/login`, `/api/command`, `/api/wake`, `/api/upload`, `/api/files`, `/ws`, `/ws/phone-audio`) and `/api/security/*` (`security/routes.py`). **26 of 26** `/api/v1/*` HTTP endpoints and `/api/v1/ws` expected by `riya-dashboard` do not exist in any source repository on disk. Even after `login-step1`/`login-step2` succeed on `/api/security/auth/*`, `useRiyaDashboard.ts:308,329` immediately calls `GET /api/v1/auth/session` (404), blocking login completion.
3. **P0 — Backend Coupled to Desktop Audio/GUI Startup & In-Memory Auth Sessions (`VERIFIED`):** `DashboardServer.serve()` is only launched inside `JarvisLive.run()` (`main.py:2541-2545`) alongside PyQt6 UI, audio device enumeration, and an infinite Gemini Live connect loop, with no standalone API server entry point. Additionally, `AdminAuthService` (`security/admin_auth.py:20`) stores all sessions and 2FA `temp_token` challenges in an in-memory dict (`_ACTIVE_SESSIONS`) without SQLite persistence or CSRF tokens.

**Candidate Source Verdict:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` is strictly more complete than `C:\Riya` (147 vs. 118 `.py` files, populated `security.db` with `boss` Admin + 4,001 audit events + 133 `native_skills`), while `C:\Users\ACER\Desktop\RIYA\Mark-LIV-Riya-Advanced-Email-Security-v6 (3)` does not exist on this machine (`BLOCKED / INACCESSIBLE`). However, **no available backend source contains the `/api/v1/*` integration layer**.

---

## B. Verified Project Architecture

```text
[Browser: http://localhost:3000]
   │  React 19 + Vite 8 (E:\Nova newww AOI COMB\riya-dashboard)
   │  vite.config.ts proxy: /api/* (HTTP + WS) -> http://127.0.0.1:8000
   ▼
[127.0.0.1:8000 — CURRENTLY NOT LISTENING (ECONNREFUSED / Vite 502)]
   │
   ├─ Expected by Frontend (MISSING ON DISK):
   │    • /api/v1/auth/session, /api/v1/health, /api/v1/ws
   │    • /api/v1/memory, /api/v1/chat/*, /api/v1/terminal/*, /api/v1/tasks
   │    • /api/v1/agents, /api/v1/skills, /api/v1/tools, /api/v1/plugins
   │    • /api/v1/system/*, /api/v1/mcp/status, /api/v1/browser/status
   │    • /api/v1/files, /api/v1/events, /api/v1/approvals
   │
   └─ Implemented in Backup_215107 & C:\Riya (PRE-v1):
        • JarvisLive (main.py) -> DashboardServer (dashboard/server.py, FastAPI on 127.0.0.1:8000)
        • Legacy UI/Command routes (/login, /api/command, /api/wake, /api/upload, /ws, /ws/phone-audio)
        • security_router (/api/security/* via security/routes.py + admin_auth.py + rbac.py + database.py)
        • SQLite DB: memory/security.db (journal_mode=delete, busy_timeout=5000)
        • JSON Memory: memory/long_term.json + root long_term.json
```

---

## C. Frontend API Inventory (`E:\Nova newww AOI COMB\riya-dashboard`)

Source: `src/api/client.ts` (`115–287`), `src/api/ws.ts` (`50–51`), `src/api/types.ts` (`1–416`).  
Auth mechanism (`client.ts:75-91`): `Authorization: Bearer <riya_v1_session_token>` from `sessionStorage`; `X-CSRF-Token: <riya_v1_csrf_token>` on all non-`GET` requests when present.

| # | Endpoint | Method | Request Body / Query | Expected Response Type | Auth Required |
|---|---|---|---|---|---|
| 1 | `/api/security/auth/login-step1` | `POST` | `{ username, password }` | `LoginStep1Response` | No |
| 2 | `/api/security/auth/login-step2` | `POST` | `{ temp_token, code }` | `LoginStep2Response` | No |
| 3 | `/api/security/auth/logout` | `POST` | None | `{ success: boolean }` | Bearer + CSRF |
| 4 | `/api/v1/auth/session` | `GET` | None | `AuthSessionInfo` (`csrf_token`, `v1_permissions`) | Bearer |
| 5 | `/api/v1/health` | `GET` | None | `HealthResponse` | No |
| 6 | `/api/v1/system/status` | `GET` | `?probe=bool&force=bool` | `SystemStatusResponse` | Bearer |
| 7 | `/api/v1/system/metrics` | `GET` | None | `SystemMetricsResponse` | Bearer |
| 8 | `/api/v1/mcp/status` | `GET` | None | `McpStatusResponse` | Bearer |
| 9 | `/api/v1/browser/status` | `GET` | None | `BrowserCapabilityResponse` | Bearer |
| 10 | `/api/v1/files` | `GET` | `?subpath=...` | `WorkspaceFilesResponse` | Bearer |
| 11 | `/api/v1/agents` | `GET` | None | `AgentsResponse` | Bearer |
| 12 | `/api/v1/agents/{agentId}/guidance` | `GET` | Path `agentId` | `{ agent_id, name, skill_id, executable, ... }` | Bearer |
| 13 | `/api/v1/skills` | `GET` | `?category=...` | `SkillsResponse` | Bearer |
| 14 | `/api/v1/tools` | `GET` | None | `ToolsResponse` | Bearer |
| 15 | `/api/v1/plugins` | `GET` | None | `PluginsResponse` | Bearer |
| 16 | `/api/v1/tasks` | `GET` | None | `TasksResponse` | Bearer |
| 17 | `/api/v1/events` | `GET` | `?limit=80` | `{ status, events: EventEnvelope[] }` | Bearer |
| 18 | `/api/v1/memory` | `GET` | `?category=...` | `MemoryListResponse` | Bearer |
| 19 | `/api/v1/memory` | `POST` | `{ category, key, value }` | `{ status, message }` | Bearer + CSRF |
| 20 | `/api/v1/memory/{category}/{key}` | `DELETE` | Path params | `{ status, deleted, message }` | Bearer + CSRF |
| 21 | `/api/v1/chat/sessions` | `GET` | None | `ChatSessionSummary[]` | Bearer |
| 22 | `/api/v1/chat/sessions/{sessionId}` | `GET` | Path `sessionId` | `ChatSessionDetail` | Bearer |
| 23 | `/api/v1/chat/sessions/{sessionId}` | `DELETE` | Path `sessionId` | `{ deleted: boolean }` | Bearer + CSRF |
| 24 | `/api/v1/chat/messages` | `POST` | `ChatMessageRequest` | `ChatMessageResponse` | Bearer + CSRF |
| 25 | `/api/v1/terminal/sessions` | `GET` | None | `TerminalSessionInfo[]` | Bearer |
| 26 | `/api/v1/terminal/sessions` | `POST` | `{ working_dir }` | `TerminalSessionInfo` | Bearer + CSRF |
| 27 | `/api/v1/terminal/sessions/{sessionId}/commands` | `POST` | `{ command }` | `TerminalCommandResponse` | Bearer + CSRF |
| 28 | `/api/v1/approvals` | `GET` | `?status=pending` | `{ status, approvals: ApprovalRequestItem[] }` | Bearer |
| 29 | `/api/v1/approvals/{requestId}/decide` | `POST` | `{ decision, reason }` | `{ success, request_id, decision, task_id?, execution_started }` | Bearer + CSRF |
| 30 | `/api/v1/ws` | `WS` | `?token=<session_token>` | `EventEnvelope` stream (`connection.heartbeat`, `task.*`, `approval.*`, `memory.updated`, `chat.assistant_response`) | Query token |

---

## D. Backend API Inventory (`Backup_215107` & `C:\Riya` — Identical Route Sets)

Sources: `dashboard/server.py` (`660–1049`) and `security/routes.py` (`19–423`). Dynamic discovery check: `dashboard/server.py:884-902` dynamically imports and mounts only `security.routes.router` (`/api/security`). No other routers exist.

### 1. `dashboard/server.py` Routes
- **Public / Local-Bypassed:** `GET /static/crypto.js`, `GET /login`, `GET /`, `POST /login`, `GET /auto-login`, `POST /api/device-login`, `GET /security`
- **Legacy Token or Localhost (`_auth` bypasses auth for `127.0.0.1` / `mode=="local"`!):** `POST /api/revoke-devices`, `POST /api/command`, `POST /api/wake`, `POST /api/upload`, `GET /api/files`, `GET /uploads/{filename}`
- **WebSockets:** `WS /ws`, `WS /ws/phone-audio`

### 2. `security/routes.py` (`/api/security`) Routes
- **Auth (public step1/2):** `POST /api/security/auth/login-step1`, `POST /api/security/auth/login-step2`
- **Auth (Bearer / `X-Security-Token` / `security_token` cookie):** `POST /api/security/auth/logout`, `GET /api/security/auth/me`
- **RBAC-Gated Endpoints (`Permission.*`):** `GET /overview`, `GET /alerts`, `POST /alerts/{alert_id}/resolve`, `GET /emails/scans`, `GET /emails/threats`, `GET /emails/threats/{threat_id}`, `POST /emails/scan`, `POST /emails/simulate`, `GET /accounts`, `POST /accounts/connect`, `DELETE /accounts/{account_id}`, `GET /approvals`, `POST /approvals/{request_id}/review`, `GET /logs/audit`, `GET /logs/auth`, `GET /settings`, `POST /settings`

---

## E. Frontend–Backend Compatibility Matrix

| Frontend API | Backend API (`Backup_215107` / `C:\Riya`) | HTTP Method | Authentication | Compatibility | Finding |
|---|---|---|---|---|---|
| `/api/security/auth/login-step1` | `/api/security/auth/login-step1` | `POST` | Public | **COMPATIBLE (with caveat)** | Request/response keys match, **but** invalid creds return `400` instead of `401` (`security/routes.py:112`). |
| `/api/security/auth/login-step2` | `/api/security/auth/login-step2` | `POST` | Public (`temp_token`) | **COMPATIBLE (with caveat)** | Request/response keys match; **no 2FA attempt lockout/rate limit** (`admin_auth.py:194-196`). |
| `/api/security/auth/logout` | `/api/security/auth/logout` | `POST` | Bearer (+ frontend CSRF) | **COMPATIBLE (CSRF ignored)** | Token invalidation works; backend does not check `X-CSRF-Token`. |
| `/api/v1/auth/session` | *(Missing; only `/api/security/auth/me`)* | `GET` | Bearer | **INCOMPATIBLE (404)** | **CRITICAL:** `useRiyaDashboard.ts:308,329` calls `/api/v1/auth/session` right after login; `/api/security/auth/me` lacks `authenticated`, `csrf_token`, and `v1_permissions`. |
| `/api/v1/health` | *(Missing)* | `GET` | Public | **INCOMPATIBLE (404)** | Polled every 15s (`useRiyaDashboard.ts:176-181`); without it `backendStatus` stays `UNAVAILABLE`. |
| `/api/v1/system/status` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | No provider probe or MCP status endpoint exists. |
| `/api/v1/system/metrics` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | No host telemetry endpoint exists. |
| `/api/v1/mcp/status` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | No MCP server/status endpoint exists. |
| `/api/v1/browser/status` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | No Playwright/CDP status endpoint exists. |
| `/api/v1/files` | *(Only `/api/files` for uploads dir)* | `GET` | Bearer | **INCOMPATIBLE** | Legacy `/api/files` uses `_auth` (localhost bypass) and returns `{files:[{name,size}]}` for uploads only, not `WorkspaceFilesResponse`. |
| `/api/v1/agents` & `.../guidance` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | `AgentOrchestrator` & `.agents` catalog are not exposed via HTTP. |
| `/api/v1/skills` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | `OpenClawCatalog`, `AgencySkillRegistry`, `native_skills` DB table are not exposed via HTTP. |
| `/api/v1/tools` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | `ActionRegistry` (`core/action_loader.py`) is not exposed via HTTP. |
| `/api/v1/plugins` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | `PluginRegistry` (`core/plugin_loader.py`) & manifests are not exposed via HTTP. |
| `/api/v1/tasks` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | `TaskProgressManager` events are only broadcast to legacy `/ws`. |
| `/api/v1/events` | *(Missing)* | `GET` | Bearer | **INCOMPATIBLE (404)** | `DashboardServer._history` is in-memory and never exposed over REST. |
| `/api/v1/memory` (GET/POST/DELETE) | *(Missing)* | `GET`/`POST`/`DELETE` | Bearer (+ CSRF) | **INCOMPATIBLE (404)** | `memory_manager.py` is JSON-only with no REST router. |
| `/api/v1/chat/sessions*` & `messages` | *(Only `/api/command`)* | `GET`/`POST`/`DELETE` | Bearer (+ CSRF) | **INCOMPATIBLE (404)** | No multi-session chat persistence or synchronous chat message response API exists. |
| `/api/v1/terminal/sessions*` | *(Missing)* | `GET`/`POST` | Bearer (+ CSRF) | **INCOMPATIBLE (404)** | No contained terminal API exists. |
| `/api/v1/approvals` & `.../decide` | *(Only `/api/security/approvals*`)* | `GET`/`POST` | Bearer (+ CSRF) | **INCOMPATIBLE** | Path (`/api/security/approvals` vs `/api/v1/approvals`), action (`/review` vs `/decide`), and response schema differ. |
| `/api/v1/ws?token=...` | *(Only `/ws` and `/ws/phone-audio`)* | `WS` | Query token | **INCOMPATIBLE** | Legacy `/ws` uses `_tokens` (from `/login`) and emits `{type, text}`, not `AdminAuthService` tokens or `EventEnvelope`. |

---

## F. Authentication and 2FA Findings

Inspected files: `security/admin_auth.py` (`1–301`), `security/routes.py` (`65–142`), `security/rbac.py` (`1–73`), `security/database.py` (`138–200`), and `src/components/AuthModal.tsx` (`1–140`). *(No secrets, hashes, salts, TOTP seeds, backup codes, or tokens were printed or exposed.)*

1. **Password Hashing & Verification (`admin_auth.py:23-35`):** `VERIFIED SECURE`. Uses PBKDF2-HMAC-SHA256 (`100,000` iterations, 16-byte random hex salt) and `hmac.compare_digest`.
2. **2FA TOTP & Backup Codes (`admin_auth.py:37-75, 140-206`):** `VERIFIED`. RFC 6238 6-digit TOTP (SHA-1, 30s step, ±1 drift window) + 8 single-use alphanumeric backup codes (removed upon consumption).
3. **Brute-Force Lockout (`admin_auth.py:117-138`):**
   - `login_step1`: `VERIFIED`. Locks account for 15 minutes after 5 failed password attempts, generates `brute_force_lockout` alert, logs `auth_events`.
   - `login_step2_2fa`: **FINDING (P1):** Does **not** increment `failed_attempts` or lock out on repeated invalid TOTP/backup codes (`admin_auth.py:194-196`); relies only on `temp_token` 5-minute TTL.
4. **In-Memory Session Store (`admin_auth.py:20, 208-269`):** **FINDING (P0):** `_ACTIVE_SESSIONS` is a process-local Python dictionary. No `sessions` table exists in `security.db`, so every backend restart invalidates all admin sessions and pending 2FA challenges.
5. **Admin Account State (`VERIFIED`):**
   - `Backup_215107\memory\security.db`: Contains **2 accounts** — `boss` (`Admin`, `totp_enabled=1`, `failed_attempts=0`, unlocked) and `test_attacker` (`Viewer`, `totp_enabled=0`, `failed_attempts=5`, locked).
   - `C:\Riya\memory\security.db`: Contains **0 `admin_users`** (empty — starting `C:\Riya` triggers `_ensure_default_admin()` to seed a brand-new `boss` credential/TOTP secret, diverging from historical `Backup_215107` credentials).
6. **Missing CSRF & `v1_permissions` Contract (`security/routes.py` vs `client.ts:82-86`):** **FINDING (P0):** `AdminAuthService` never generates or validates `csrf_token`, and `/api/v1/auth/session` does not exist.
7. **Legacy Localhost Auth Bypass (`dashboard/server.py:663-672, 910, 1019`):** **FINDING (P1):** `_is_local_client` / `_auth` unconditionally trusts any request when `self._mode == "local"` or `client.host in ("127.0.0.1", "localhost", "::1")`, bypassing token checks on `/api/command`, `/api/upload`, `/api/files`, `/api/revoke-devices`, and `/ws`.
8. **RBAC Enforcement (`security/rbac.py`, `security/routes.py:90-100`):** `VERIFIED` on `/api/security/*` routes (`Admin`, `Security Analyst`, `Viewer` roles enforced via `require_permission`). Not yet mapped to `v1_permissions` (`read`, `chat`, `terminal`, `approve`) required by `AuthSessionInfo`.

---

## G. Backend Startup and Runtime Findings

1. **Why Port 8000 Returns `ECONNREFUSED` (`VERIFIED`):** No Python/uvicorn process is running (`netstat -ano` shows port 8000 unbound).
2. **Python Environment & Packages (`VERIFIED`):** Python `3.13.15` has all core packages installed (`fastapi`, `uvicorn`, `cryptography`, `python_multipart`, `PyQt6`, `google.genai`, `psutil`, `playwright`, `sounddevice`, `numpy`, `requests`, `bs4`). `import dashboard.server` succeeded cleanly (`_DEPS_OK=True`, `_UPLOAD_OK=True`).
3. **Host/Port Configuration (`VERIFIED`):** `dashboard/server.py:40, 451-478, 567-577` defaults to `mode="local"`, `host="127.0.0.1"`, `port=8000` (and `Backup_215107\config\api_keys.json` contains no `dashboard_*` overrides, so port 8000 matches `vite.config.ts`).
4. **Startup Coupling & Silent Error Swallowing (`VERIFIED`):**
   - `main.py:2541-2594` only starts `DashboardServer` inside `JarvisLive.run()` (requiring PyQt6 GUI + Gemini Live loop) and catches all exceptions with `print(f"[Dashboard] Disabled: {e}")`.
   - `dashboard/server.py:884-902` catches all import/mount errors for `security_router` with a warning print (`DashboardServer` continues running *without* authentication endpoints if `security` fails to import).
   - `dashboard/server.py:1099-1100` auto-opens Chrome to `http://127.0.0.1:8000` (serving legacy `app.html`), whereas the active React dev UI runs on `http://localhost:3000`.
5. **CWD Sensitivity (`VERIFIED`):** Running `tests/test_native_skills_migration.py` from `E:\Nova newww AOI COMB\riya-dashboard` caused 4 path-traversal false rejections until `Push-Location` into `Backup_215107` (`19/19 passed`). Backend startup/tests require `PROJECT_ROOT` as working directory and on `sys.path`.
6. **Environment Variables & Configuration (`VERIFIED`):** `riya-dashboard/.env.example` lists `GEMINI_API_KEY` and `APP_URL`, while `vite.config.ts:45-47` reads `DISABLE_HMR` (no `.env` or `.env.local` file exists in `riya-dashboard`). The Python backend reads configuration from `config/api_keys.json` (`core/gemini.py:79`, `dashboard/server.py:64, 462`), not `.env`.

---

## H. Database Compatibility

Read-only inspection (`file:<path>?mode=ro`) across all existing databases:

| Database Path | `journal_mode` | `busy_timeout` | `integrity_check` | Tables | Compatibility with `riya-dashboard` |
|---|---|---|---|---|---|
| `Backup_215107\memory\security.db` (`2026-11-23`) | `delete` | `5000` | `ok` | 13 tables (`admin_users` [2], `auth_events` [4001], `admin_activity_logs` [145], `native_skills` [133], `email_scans` [180], `threat_detections` [252], `security_alerts` [108], `security_approvals` [36], `connected_accounts` [2], `oauth_tokens` [2], `security_settings` [11], `_lock_probe`, `sqlite_sequence`) | **PARTIAL:** Security/Auth/NativeSkills tables match `Backup_215107` code; **missing** `sessions`, `chat_sessions`, `chat_messages`, `tasks`, `memory_entries`, `schema_migrations`, and WAL mode. |
| `C:\Riya\memory\security.db` (`2026-11-06`) | `delete` | `5000` | `ok` | 12 tables (0 admins, 0 audit rows, 11 `security_settings`; **no `native_skills`**) | **INCOMPATIBLE / EMPTY:** Lacks `native_skills` and all historical admin/audit records. |
| `Backup_124414\memory\security.db` (`2026-11-23`) | *(earlier same-day backup)* | — | — | Same snapshot family as `Backup_215107` | Duplicate backup; do not use over `Backup_215107`. |

**Connection Cleanup Risk (`security/database.py:128-136`):** `with self.get_connection() as conn:` commits/rolls back transactions in Python's `sqlite3`, **but does not close the connection** on context exit.

---

## I. Agent, Skills, Plugins and MCP Integration

| Subsystem | Backend Implementation (`Backup_215107`) | Frontend Expectation (`riya-dashboard`) | Gap / Finding |
|---|---|---|---|
| **Primary Runtime** | `JarvisLive` (`main.py:696`) + `IntelligenceEngine` (`core/intelligence/engine.py`) | Expects `primary_agent` (`AgentItem`, `executable: true`) + `/api/v1/chat/messages` | `JarvisLive` is audio-loop driven; `IntelligenceEngine` is instantiated inside `JarvisLive.run()` (`main.py:2584`), not exposed via REST. |
| **Sub-Agents & Logical Nodes** | `AgentOrchestrator.agents` (`agent_orchestrator.py:60-71`: 10 logical `AgentNode`s) | `AgentsResponse` (`primary_agent`, `intelligence_modules`, `logical_telemetry_nodes`, `agency_library_summary`, `dot_agents_definitions`, `dot_agents_summary`) | No adapter converts `AgentOrchestrator` / `AgencySkillRegistry` / `.agents` into `AgentsResponse`. |
| **Duplicate / Disconnected Model Registries** | `core/gemini.py` (Live-first ladders) vs. `core/llm_client.py` (Ollama/OpenAI local) vs. `core/intelligence/model_router.py` (hardcoded `gemini-2.0-flash`, `gemini-1.5-pro`, `ollama-local`, `openai-compat`) | `SystemStatusResponse.providers` (`ProviderStatusItem[]`) | **FINDING (P2):** `ModelRouter` maintains a disconnected hardcoded status table that does not query `core/gemini.py` or `core/llm_client.py`. |
| **Skills Registry** | `OpenClawCatalog` (`vendor/openclaw-agents`), `AgencySkillRegistry` (`vendor/agency-agents`), `core/native_skills.py` (`skills/native` + `native_skills` DB table) | `SkillsResponse` (`native_script`, `openclaw_catalog`, `agency`, `custodian`, `learned_rule`, `dot_agents_rebranded`) | No `/api/v1/skills` endpoint; `custodian` & `.agents` categorization not implemented in `Backup_215107`. |
| **Tools & Plugins** | `core/action_loader.py` (`ActionRegistry`), `core/plugin_loader.py` (`PluginRegistry`), `plugins/smart_notifications.py` | `/api/v1/tools` (`ToolsResponse`), `/api/v1/plugins` (`PluginsResponse`) | Registries only populate inside `JarvisLive`; not exposed over HTTP. |
| **MCP Integration** | **NONE** (`0` MCP server/client modules in `Backup_215107` or `C:\Riya`) | `/api/v1/mcp/status` (`McpStatusResponse`: `native_python_mcp`, `vendored_ts_mcp`, `vendored_ts_built`) | **MISSING:** Entire MCP subsystem expected by UI (`App.tsx:1468-1476`) does not exist in candidate backends. |
| **Memory Persistence** | JSON (`memory/memory_manager.py`, `memory/long_term.json`, root `long_term.json`) | `/api/v1/memory` (`Backend SQLite`) | JSON-only; 10 root keys remain outside `memory/long_term.json`; no REST endpoint. |
| **Approval Workflows** | `core/confirm.py` (UI callback) & `security/approval_center.py` (`/api/security/approvals`) | `/api/v1/approvals` + inline chat `Permission Gate` (`App.tsx:793-845`) | Two separate approval mechanisms (`confirm.py` vs. `approval_center.py`); `/api/v1/approvals` missing. |

---

## J. Demo Mode vs Live Mode

Inspected in `src/state/useRiyaDashboard.ts` (`36-61, 120, 253, 270, 289, 357, 393, 408, 475, 497, 558-577, 623-634`), `src/App.tsx`, and verified via Browser E2E (`http://localhost:3000`):

- **Demo Mode uses isolated mock data:** `VERIFIED`. `toggleDemoMode(true)` populates `DEMO_SESSIONS` (`ui-g4 (Demo)`, `ollm-main-gateway-final-test-2 (Demo)`), mock terminal output, and a single mock Memory row (`demo/mode`), and disables `rememberMemory`, `forgetMemory`, `sendMessage`, `runTerminal`, and `refreshOperationalData`.
- **Live Mode never silently falls back to Demo Mode:** `VERIFIED`. With `demoMode=false` (default on boot) and no backend on `:8000`, UI shows `API: UNAVAILABLE`, `0 active logs`, `Backend SQLite (0 entries synced)`, and prompts `AuthModal`. Demo state is ephemeral (`useState(false)`) and does not persist across reload.
- **Minor state-cleanup gap on `toggleDemoMode(false)` (`useRiyaDashboard.ts:570-577`):** Clears `sessions` and `terminalLogs`; if unauthenticated, `memoryData` remains `null` (`0 entries synced`), though other previously populated panels (`events`) are only cleared on page reload or re-auth refresh.

---

## K. WebSocket and Voice Integration

- **WebSocket Mismatch (`src/api/ws.ts:51` vs. `dashboard/server.py:906, 1015`):**
  - Frontend connects to `ws(s)://<host>/api/v1/ws?token=<admin_session_token>`, deduplicates `EventEnvelope.event_id`, ignores `connection.heartbeat`, and closes permanently on code `4001`.
  - Backend only provides `/ws` (legacy `{type, text}` broadcasts, local-IP auth bypass, `self._tokens` from `/login`) and `/ws/phone-audio` (binary PCM stream to Gemini Live).
- **Voice UI Dead State (`src/App.tsx:67, 683, 933, 1931`):** Clicking any Mic / Privacy toggle flips `isVoiceActive`, **but `isVoiceActive` is never rendered into any modal, audio recorder, or WebSocket call** anywhere in `App.tsx`. No browser audio capture exists.

---

## L. TypeScript, Build and Dependency Issues

Verified in `E:\Nova newww AOI COMB\riya-dashboard`:

1. **`npm run lint` (`tsc --noEmit`):** **PASS** (exit code `0`). *Caveat: No ESLint configuration or script exists; `"lint"` only runs TypeScript type-checking.*
2. **`npm run build` (`vite build`):** **PASS** (exit code `0`, 1,665 modules transformed in `16.46s`). Emits Vite 8 warning on `vite.config.ts:22` (`__dirname` unsupported in `configLoader: 'native'`; recommends `import.meta.dirname`).
3. **Unused Frontend Dependencies (`package.json:14, 21-22`):** `@google/genai`, `express`, `dotenv` (and `tsx`, `@types/express`) are listed in `package.json` but never imported by `src/` or `vite.config.ts`.
4. **Dead / Unwired UI Controls (`src/App.tsx`):**
   - Left sidebar navigation tabs (`sessions`, `workspace`, `users`, `search`, `files` at `App.tsx:504-509` and `inbox` at `546`) update `activeNav`, **but the non-session render branch (`1753-2006`) ignores `activeNav` and always renders the Home Dashboard**.
   - `settingsSearchQuery` (`App.tsx:77, 233`) never filters Settings items.
   - Settings tabs other than `profile` and `memory` (`ask`, `appearance`, `notifications`, `gateway`, `channels`, `communications`, `talk`, `devices`, `cloud`, `updates`) render a static generic placeholder (`App.tsx:457-468`).
   - `Runtime Status` menu item (`App.tsx:608`) sets `activeSettingTab('updates')`, which does not exist in the Settings sidebar.
5. **Unhandled Promise Rejections & Layout Clipping:**
   - `App.tsx:376-386` (`Remember` `onSubmit`) lacks `catch`, throwing `Uncaught (in promise) Error: Not authenticated` in unauthenticated Live Mode (verified in Browser E2E).
   - `App.tsx:187-190` / `useRiyaDashboard.ts:392-401` (`deleteSessionById`) lacks `try/catch`.
   - `App.tsx:654, 695`: Floating `DEMO (MOCK)` / `Exit Demo` bar overlaps `Chat Max` / `Panel Max` at `1440x900`; horizontal `Remember` form inputs clip slightly on the right edge (verified in Browser E2E).

---

## M. Backend Source Comparison

| Criterion | `Backup_215107` (`2026-11-23`) | `C:\Riya` (`2026-11-06`) | `C:\Users\ACER\...\Mark-LIV-... (3)` |
|---|---|---|---|
| **Accessibility** | **Accessible** | **Accessible** | **INACCESSIBLE / MISSING** (`Test-Path` = `False`) |
| **Python Files** | 147 `.py` files (all 118 of `C:\Riya` + 29 newer) | 118 `.py` files (strict subset) | N/A |
| **Security Subsystem** | Complete (`routes.py`, `admin_auth.py`, `rbac.py`, `database.py` + `native_skills` table) | Same `routes.py`/`admin_auth.py`, older `database.py` | N/A |
| **Admin DB & History** | 2 `admin_users` (`boss` Admin + 2FA), 4,001 `auth_events`, 133 `native_skills` | **0 `admin_users`**, 0 audit rows, no `native_skills` | N/A |
| **Runtime Integration** | Complete `JarvisLive` + `IntelligenceEngine` + `PolicyGate` + `NativeSkills` + `PermissionManager` | Lacks `native_skills`, `permission_manager`, `policy_gate` updates | N/A |
| **Tests** | `test_native_skills_migration.py` (19/19), `test_policy_gate.py` (20/20 incl. OpenClaw), `test_email_security.py` (13/13), `test_step2e_intelligence.py` (16/16), `test_step2a_foundation.py` (20/20 filtered) | Lacks `test_native_skills_migration.py` & `test_policy_gate.py`; `test_step2a_foundation.py` 3 failures | N/A |
| **`/api/v1/*` API Layer** | **MISSING** | **MISSING** | **UNKNOWN / INACCESSIBLE** |
| **Assessment** | **Most complete verified base** (pre-v1) | **Outdated subset** | **Unavailable** |

---

## N. Missing Components and Disconnected Services

1. **Missing `/api/v1/*` Integration Layer (`BLOCKED` — not on disk):** `api_router.py`, `session_adapter.py`, `schemas.py` covering auth session/CSRF, health, system status/metrics, MCP status, browser status, workspace files, agents/skills/tools/plugins registries, tasks, events, chat sessions/messages, terminal sessions/commands, approvals, memory CRUD, and `/api/v1/ws` EventBus.
2. **Missing SQLite Consolidation & Session Persistence:** `sessions`, `chat_sessions`, `chat_messages`, `tasks`, `memory_entries`, `schema_migrations`, WAL mode.
3. **Missing MCP Integration Module:** No Python or TypeScript MCP manager/probe exists in `Backup_215107`.
4. **Disconnected Services:** `IntelligenceEngine` & `ActionRegistry` & `PluginRegistry` only live inside `JarvisLive.run()` and are unreachable when running headless HTTP; `ModelRouter` is disconnected from `core/gemini.py` & `core/llm_client.py`; frontend `activeNav` & `isVoiceActive` are disconnected in `App.tsx`.

---

## O. Complete Prioritized Issue Register

### P0 — Critical

| ID | Issue | File & Line | Observed vs. Expected | Root Cause & Evidence | Recommended Correction | Deps & Required Verification |
|---|---|---|---|---|---|---|
| **INT-001** | **No backend listening on port 8000** (`VERIFIED`) | `vite.config.ts:48-54`, `main.py:2541` | **Observed:** `ECONNREFUSED` / Vite `502` on `/api/v1/health`. **Expected:** Backend serving FastAPI on `127.0.0.1:8000`. | No Python process running; `DashboardServer` only starts inside desktop `JarvisLive.run()`. Evidence: `netstat -ano`, `Get-Process`, Browser E2E. | Add standalone headless FastAPI/uvicorn launcher (or `--api-only` mode in `main.py`) sharing `DashboardServer` app without blocking on PyQt6/Gemini Live loop. | `Backup_215107` backend; Verify `GET /api/v1/health` returns `200`. |
| **INT-002** | **Entire `/api/v1/*` HTTP & `/api/v1/ws` layer missing** (`VERIFIED`) | `src/api/client.ts:137-286`, `src/api/ws.ts:51`, `dashboard/server.py:660-1049` | **Observed:** 26 REST endpoints + `/api/v1/ws` absent from `Backup_215107` and `C:\Riya`. **Expected:** Backend implements full `/api/v1/*` contract. | Backend snapshot (`2026-11-23`) predates the `riya-dashboard` (`2026-12-17`) v1 API contract; `ACER` path missing. Evidence: Full repo search + route audit. | Recover missing `dashboard/integration/*` from external source or implement `/api/v1/*` `APIRouter` wrapping `JarvisLive` / `IntelligenceEngine` / `security`. | `INT-001`, `INT-003`; Verify all 30 endpoints in Compatibility Matrix. |
| **INT-003** | **Auth flow breaks on `GET /api/v1/auth/session` & missing CSRF** (`VERIFIED`) | `useRiyaDashboard.ts:192,308,329`, `security/routes.py:134`, `admin_auth.py:208` | **Observed:** Login Step 1/2 exist at `/api/security/auth/*`, but `getSessionInfo()` calls missing `/api/v1/auth/session` (404), and no `csrf_token` is issued. **Expected:** Session endpoint returns `{authenticated, user_id, username, role, csrf_token, expires_at, v1_permissions}`. | `security/routes.py` only has `/api/security/auth/me` without CSRF or `v1_permissions`. Evidence: `client.ts:83-86,138`, `routes.py:134-142`. | Implement `GET /api/v1/auth/session` + CSRF token issuance/validation on mutating `/api/v1/*` calls mapped from `Role`/`Permission`. | `INT-002`; Verify 2FA login + reload persistence + CSRF rejection on missing header. |
| **INT-004** | **In-memory session store wiped on restart** (`VERIFIED`) | `security/admin_auth.py:20, 143, 224` | **Observed:** `_ACTIVE_SESSIONS` is an in-memory `dict`. **Expected:** Active sessions survive backend restarts until expiry/logout. | No `sessions` table in `security.db`. Evidence: `admin_auth.py:20`, `database.py:135-386`. | Persist admin sessions (hashed token/TTL/CSRF) in SQLite `security.db`. | `INT-006`; Verify session remains valid after backend restart. |

### P1 — High

| ID | Issue | File & Line | Observed vs. Expected | Root Cause & Evidence | Recommended Correction | Deps & Required Verification |
|---|---|---|---|---|---|---|
| **INT-005** | **Localhost auth bypass on legacy `dashboard/server.py` routes** (`VERIFIED`) | `dashboard/server.py:663-672, 910, 1019` | **Observed:** `_is_local_client` bypasses bearer auth for `127.0.0.1` / `mode=="local"`. **Expected:** All command/file/WS endpoints enforce authenticated sessions. | Legacy LAN/local phone convenience logic. Evidence: `dashboard/server.py:668-670`. | Require `AdminAuthService` token validation on all v1 HTTP/WS routes regardless of client IP; retire/gate legacy `_auth`. | `INT-002`; Verify unauthenticated localhost requests return `401`. |
| **INT-006** | **SQLite `journal_mode=delete`, unclosed connections, & missing Phase B3 tables** (`VERIFIED`) | `security/database.py:128-136` | **Observed:** `security.db` uses `delete` mode; `with self.get_connection()` never closes `conn`; no `memory_entries`/`sessions`/`tasks`/`schema_migrations`. **Expected:** WAL mode, deterministic close, additive schema. | Pre-Phase B3 `SecurityDatabase`. Evidence: `PRAGMA journal_mode` = `delete`, `database.py:128-136`. | Enable `PRAGMA journal_mode=WAL`, `synchronous=NORMAL`, `busy_timeout=5000`, `closing()` connections, and additive migrations. | None; Verify `PRAGMA integrity_check=ok` & concurrent read/write tests. |
| **INT-007** | **10 root `long_term.json` keys unmigrated & no SQLite Memory CRUD** (`VERIFIED`) | `memory/memory_manager.py:16`, `long_term.json` | **Observed:** 10 root keys absent from `memory/long_term.json` & SQLite; JSON-only writes. **Expected:** Idempotent SQLite memory table + `/api/v1/memory`. | Pre-Phase B3 JSON manager. Evidence: Key diff script (`10` missing keys). | Implement additive SQLite `memory_entries` + idempotent `norm_key` import preserving JSON sources. | `INT-006`; Verify CRUD + restart persistence + 10-key migration. |
| **INT-008** | **No brute-force lockout on 2FA `login-step2`** (`VERIFIED`) | `security/admin_auth.py:162-206` | **Observed:** Repeated wrong TOTP/backup codes only log `2fa_failed`; never lock out. **Expected:** Rate-limit / invalidate `temp_token` and track failed 2FA attempts. | `login_step2_2fa` never increments `failed_attempts` or invalidates `temp_token` on N failures. | Track per-`temp_token` failures (e.g., max 5 attempts) and user lockout escalation. | None; Verify `login_step2` locks/invalidates after repeated invalid codes. |
| **INT-009** | **`Approval` API endpoint/schema mismatch** (`VERIFIED`) | `client.ts:271-285` vs `security/routes.py:347-372` | **Observed:** Frontend calls `/api/v1/approvals` & `/decide`; backend has `/api/security/approvals` & `/review`. **Expected:** Unified approval API & execution resume. | `security/routes.py` exposes email/security approvals only, not `v1` task execution approvals. | Expose `/api/v1/approvals` backed by `ApprovalCenter` + task execution callback. | `INT-002`; Verify approve/reject in UI triggers/cancels task. |
| **INT-010** | **`MCP` subsystem absent** (`VERIFIED`) | `client.ts:158-160`, `App.tsx:1468-1476` | **Observed:** Zero MCP modules in `Backup_215107`. **Expected:** `/api/v1/mcp/status` reports real MCP probe status. | MCP integration was not part of Nov 23 snapshot. | Implement honest `/api/v1/mcp/status` probe (reporting `NOT_AVAILABLE` / `UNAVAILABLE` unless real MCP servers configured). | `INT-002`; Verify `/api/v1/mcp/status` reflects real state. |
| **INT-011** | **Unauthenticated `Remember` submit causes unhandled promise rejection** (`VERIFIED`) | `src/App.tsx:376-386`, `src/api/client.ts:34` | **Observed:** Console logs `Uncaught (in promise) Error: Not authenticated`; no inline error shown. **Expected:** Inline error banner, input preserved, no unhandled rejection. | `onSubmit` uses `try ... finally` with no `catch`. Evidence: Browser E2E + `App.tsx:376-386`. | Add `memError` state and `try/catch` in `onSubmit` and `forgetMemory` handler. | None; Verify unauth `Remember` shows inline alert & 0 console errors. |

### P2 — Medium

| ID | Issue | File & Line | Observed vs. Expected | Root Cause & Evidence | Recommended Correction | Deps & Required Verification |
|---|---|---|---|---|---|---|
| **INT-012** | **Left sidebar `activeNav` tabs render Home view instead of dedicated views** (`VERIFIED`) | `src/App.tsx:504-532, 1753` | **Observed:** Clicking `Sessions & History`, `Workspace Matrix`, `Agents & Specialists`, `Search Tools & Skills`, `Workspace Files` leaves Home view unchanged. **Expected:** Switching nav renders corresponding view or opens session/panel. | Render branch only checks `showSettings` and `riya.activeSession`, ignoring `activeNav`. | Wire `activeNav` views or route to existing operational data panels without altering the 8 session tabs. | `INT-002`; Browser E2E check across sidebar icons. |
| **INT-013** | **`login_step1` returns HTTP 400 on invalid credentials & no `deleteSessionById` catch** (`VERIFIED`) | `security/routes.py:112`, `App.tsx:187-190`, `useRiyaDashboard.ts:398` | **Observed:** Auth failure returns `400` instead of `401`; `deleteSessionById` errors throw uncaught rejections. | `routes.py` raises `400`; `deleteSessionById` lacks `try/catch`. | Return `401`/`423` on failed/locked login; catch errors in `deleteSessionById`. | None; API + Browser error test. |
| **INT-014** | **Disconnected `ModelRouter` hardcoded statuses** (`VERIFIED`) | `core/intelligence/model_router.py:38-44` | **Observed:** Hardcodes `ONLINE` for `gemini-2.0-flash`, `ollama-local`, `openai-compat` without probing `core/gemini.py` or `llm_client.py`. | Static initialization in `ModelRouter.__init__`. | Wire `/api/v1/system/status` provider probe directly to `core/gemini.py` and `core/llm_client.py` (never fabricate `LIVE`). | `INT-002`; Verify provider probe reports actual key/connectivity state. |
| **INT-015** | **Silent exception swallowing on `DashboardServer` & `security_router` startup** (`VERIFIED`) | `main.py:2592-2594`, `dashboard/server.py:901-902` | **Observed:** Startup failures only `print(...)` and leave server running without security routes or dashboard. | Broad `except Exception` blocks. | Log structured errors and fail closed if security router fails to mount. | `INT-001`; Startup failure negative test. |
| **INT-016** | **Dead Voice UI toggle (`isVoiceActive`) & Settings placeholders** (`VERIFIED`) | `src/App.tsx:67, 233, 457-468, 608` | **Observed:** `isVoiceActive`, `settingsSearchQuery`, and `updates` tab have no backing UI; 10 settings tabs show generic text. | Incomplete frontend controls. | Render clear voice status/desktop bridge notice when `isVoiceActive=true`, wire search filter, align `updates` -> `gateway`/status. | None; Browser E2E. |
| **INT-017** | **`C:\Riya\memory\security.db` has 0 admins & diverges from `Backup_215107`** (`VERIFIED`) | `C:\Riya\memory\security.db` | **Observed:** `C:\Riya` DB is empty (`0` admins); `Backup_215107` has `boss` + 4,001 audit events + `native_skills`. | `C:\Riya` is an older Nov 6 pre-migration directory. | Designate `Backup_215107` as the authoritative backend base (preserving user's active DB choice). | User confirmation. |

### P3 — Low

| ID | Issue | File & Line | Observed vs. Expected | Root Cause & Evidence | Recommended Correction | Deps & Required Verification |
|---|---|---|---|---|---|---|
| **INT-018** | **Header pill & `Remember` form layout overlap/clipping** (`VERIFIED`) | `src/App.tsx:654, 695, 388` | **Observed:** `DEMO (MOCK)`/`Exit Demo` overlaps `Chat Max`/`Panel Max` at `1440x900`; `Remember` form clips slightly right. | Insufficient right padding / grid track sizing. | Adjust header flex spacing (`pr-96` or inline flow) and form grid sizing. | Browser E2E at `1440x900` & `1280x800`. |
| **INT-019** | **Unused npm packages, Vite `__dirname` warning, no ESLint config** (`VERIFIED`) | `package.json:14,21-22`, `vite.config.ts:22` | **Observed:** Unused `@google/genai`, `express`, `dotenv`; Vite warns on `__dirname`; `"lint"` is `tsc --noEmit` only. | Template leftovers from AI Studio export. | Optionally use `import.meta.dirname` and add ESLint; leave deps untouched unless approved. | `npm run build`, `npm run lint`. |
| **INT-020** | **Deprecated `datetime.utcnow()` warnings in Python 3.13** (`VERIFIED`) | `security/database.py:334`, `admin_auth.py:94`, `gmail_*.py`, `threat_engine.py`, `approval_center.py` | **Observed:** 54 pytest `DeprecationWarning`s under Python 3.13. | Naive `datetime.utcnow()` calls. | Replace with `datetime.now(timezone.utc).isoformat()`. | Existing pytest suites. |

---

## P. Recommended Implementation Architecture

Preserve **both** existing pillars without inventing a second agent engine or gateway:
1. **Frontend:** Keep `E:\Nova newww AOI COMB\riya-dashboard` (React + Vite + 8 workspace tabs) on `:3000` (dev) or served via `dist/` in production, fixing only the `Remember`/`deleteSession` error handling and header spacing.
2. **Backend (`Backup_215107` base + `v1` integration layer):**
   - Keep `JarvisLive` (`main.py`) as primary conversational/voice runtime and `security/*` (`AdminAuthService`, `RBAC`, `SecurityDatabase`) as the sole auth/security layer.
   - Add `dashboard/integration/{schemas.py,session_adapter.py,api_router.py}` exposing `/api/v1/*` and `/api/v1/ws`, mounted into `dashboard/server.py` alongside `security_router` (`/api/security/*`).
   - Add a headless API entry mode (e.g., `python -m dashboard.server` or `main.py --headless`) so the backend serves `127.0.0.1:8000` reliably for Dashboard Live Mode even without launching the PyQt6 avatar window, while attaching live `JarvisLive` callbacks when running full desktop mode.
   - Consolidate SQLite persistence additively in `memory/security.db` (WAL mode, `busy_timeout=5000`, `sessions`, `memory_entries`, `chat_sessions`, `chat_messages`, `tasks`, `schema_migrations`), keeping `long_term.json` intact.

---

## Q. Implementation Roadmap (Approval Required Before Any Edits)

1. **Phase 1 — Source Confirmation & External Recovery Check:** Confirm with user whether external Phase B3 backend files (`dashboard/integration/*`, `test_phase_b3_memory_consolidation.py`) exist off-machine; otherwise confirm `Backup_215107` as backend base.
2. **Phase 2 — SQLite & Auth Foundation:** Upgrade `SecurityDatabase` (WAL, `synchronous=NORMAL`, `closing()`, `schema_migrations`, `sessions`, `memory_entries`, `chat_*`, `tasks`); persist `AdminAuthService` sessions + CSRF tokens + `login-step2` rate limiting; migrate 10 root `long_term.json` keys idempotently.
3. **Phase 3 — `/api/v1/*` & EventBus Router:** Implement/restore `dashboard/integration/*` (`health`, `auth/session`, `memory`, `chat/*`, `terminal/*`, `agents`, `skills`, `tools`, `plugins`, `tasks`, `events`, `system/*`, `mcp/status`, `browser/status`, `files`, `approvals`, `/api/v1/ws`), enforcing strict auth (no localhost bypass) and RBAC.
4. **Phase 4 — Standalone Backend Launcher & Frontend Fixes:** Provide headless backend startup on `127.0.0.1:8000`, fix `App.tsx` `Remember`/`deleteSession` error handling and layout spacing, wire `activeNav` & `isVoiceActive` notice.
5. **Phase 5 — Full Live End-to-End Verification.**

---

## R. Verification and Acceptance Test Plan

1. **Backend Startup:** Start backend on `127.0.0.1:8000` -> `GET /api/v1/health` returns `200 OK` without `ECONNREFUSED`.
2. **Auth & 2FA E2E:** `POST /api/security/auth/login-step1` -> `POST /api/security/auth/login-step2` -> `GET /api/v1/auth/session` returns `200` with `csrf_token` and `v1_permissions`; session survives backend restart; unauthenticated `/api/v1/*` and `/api/v1/ws` return `401`/`4001`; missing `X-CSRF-Token` on `POST`/`DELETE` returns `403`.
3. **Memory & SQLite Integrity:** Verify `PRAGMA journal_mode=wal`, `busy_timeout=5000`, `integrity_check=ok`, 10 root JSON keys migrated idempotently, and live `/api/v1/memory` Create -> Restart -> Retrieve -> Delete cycle.
4. **Dashboard Browser E2E:** Verify Live Mode data loading across all 8 tabs, Demo vs. Live isolation, inline error on unauthenticated `Remember` submit (0 uncaught console errors), `npm run lint`, `npm run build`, and full `pytest` regression suites (`test_phase_b3_memory_consolidation.py`, `test_native_skills_migration.py`, `test_step2a_foundation.py`, `test_policy_gate.py`, `test_email_security.py`, `test_step2e_intelligence.py`).

---

## S. Unverified Items and Required Evidence

| Item | Status | Required Evidence to Verify |
|---|---|---|
| `C:\Users\ACER\Desktop\RIYA\Mark-LIV-Riya-Advanced-Email-Security-v6 (3)` | **BLOCKED / INACCESSIBLE** | Path does not exist on this machine (`Test-Path` = `False`). |
| Original `/api/v1/*` backend (`dashboard/integration/*`) & `test_phase_b3_memory_consolidation.py` | **NOT VERIFIED / MISSING** | Not present on `C:\`, `E:\`, `.gemini`, `AppData`, `OneDrive`, `.zip` archives, or WSL. Requires external source or implementation approval. |
| Authenticated Live Mode UI, Live `/api/v1/memory` CRUD, Live WS streaming, and CSRF/RBAC HTTP enforcement | **NOT VERIFIED** | Blocked until a backend implementing `/api/v1/*` is running on `127.0.0.1:8000`. |
| Runtime `JarvisLive.run()` startup behavior & Gemini Live audio/voice loop | **NOT VERIFIED** | Not started during this read-only audit to avoid side effects, Chrome auto-launch, or modifying runtime/DB state. |
| `test_all_python_files_parse_cleanly_and_have_no_undefined_names` (`test_step2a_foundation.py`) | **NOT VERIFIED (Timed Out)** | `rglob("*.py")` timed out >3m19s traversing `vendor\openclaw-agents\node_modules`; remaining 20/20 tests in `Backup_215107` passed. |
