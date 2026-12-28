# RIYA AI — Final Implementation Decision & Evidence Extraction Package

**Date:** 2026-12-17  
**Source Evidence:** [RIYA_COMPLETE_INTEGRATION_AUDIT.md](file:///e:/Nova%20newww%20AOI%20COMB/riya-dashboard/RIYA_COMPLETE_INTEGRATION_AUDIT.md) (Sections A–S) + direct repository verification  
**Mode:** Decision-preparation only (Zero code, config, dependency, or database modifications)

---

## 1. Authoritative Source Selection

- **Recommended Authoritative Backend Base:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` (`Backup_215107`, `2026-11-23`) — **pre-v1 base only, NOT production-ready as-is**.
- **Why Preferred Over Every Other Candidate:**
  - Contains all **118** `.py` files present in `C:\Riya` (`2026-11-06`) **plus 29 newer `.py` files** and **24 updated modules** (`core/native_skills.py`, `core/permission_manager.py`, `core/policy_gate.py`, `core/audit_logger.py`, `core/skills/web_api_adapter.py`, `core/perception/gesture_controller.py`, `tests/test_native_skills_migration.py`, `tests/test_policy_gate.py`).
  - Its `memory/security.db` holds the real historical security & audit state: **2** `admin_users` (`boss` Admin with `totp_enabled=1`, `test_attacker` Viewer locked), **4,001** `auth_events`, **145** `admin_activity_logs`, **133** `native_skills`, **180** `email_scans`, **252** `threat_detections`, **108** `security_alerts`, **36** `security_approvals`, **2** `connected_accounts`, **2** `oauth_tokens`, and **11** `security_settings` (`PRAGMA integrity_check = ok`).
  - By contrast, `C:\Riya\memory\security.db` has **0 `admin_users`**, **0** audit/scan/skill rows, and lacks `native_skills` and `test_policy_gate.py`.
- **Capabilities Contained:** `JarvisLive` (`main.py`), `IntelligenceEngine` (`core/intelligence/`), `ActionRegistry` (`core/action_loader.py`), `PluginRegistry` (`core/plugin_loader.py`), `NativeSkills` (`core/native_skills.py`), `OpenClawCatalog`, `AgencySkillRegistry`, `PolicyGate`, `PermissionManager`, `DashboardServer` (`dashboard/server.py`), `SecurityDatabase`, `AdminAuthService`, `RBAC`, and `Email Security` (`security/routes.py`).
- **Missing / Outdated Modules:** Entire `/api/v1/*` and `/api/v1/ws` integration layer (`dashboard/integration/*`), `tests/test_phase_b3_memory_consolidation.py`, SQLite WAL mode, persistent `sessions`, SQLite `memory_entries` + 10-key JSON migration, `chat_sessions`/`chat_messages`/`tasks` persistence, and MCP server/client support (`0` MCP modules).
- **Dashboard Support Readiness:** **Cannot support `E:\Nova newww AOI COMB\riya-dashboard` without adding the `/api/v1/*` integration layer and standalone backend launcher (`INT-001`–`INT-004`).**
- **Sources That Must Remain Untouched:** `C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` and `Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_124414` (read-only backups per `BACKUP_INFO.txt:14`), plus existing `memory/long_term.json` and root `long_term.json` data sources.
- **Inaccessible / Unverified Sources:** `C:\Users\ACER\Desktop\RIYA\Mark-LIV-Riya-Advanced-Email-Security-v6 (3)` (`Test-Path = False`, `BLOCKED / INACCESSIBLE`). `C:\Riya` is verified as an outdated subset.

---

## 2. Exact Frontend–Backend Compatibility

### 2A. All 30 Frontend HTTP/WS Endpoints vs. Discovered Backend (`Backup_215107`)

| # | Method | Frontend Path | Frontend File & Function | Matching Backend Route | Compatibility | Required Implementation / Adapter | Auth & Permission Requirements |
|---|---|---|---|---|---|---|---|
| 1 | `POST` | `/api/security/auth/login-step1` | `client.ts:117` `loginStep1` | `security/routes.py:105` `login_step1` | **PARTIAL** | Keep route; align invalid-cred HTTP `400` -> `401`/`423` (`INT-013`) | Public |
| 2 | `POST` | `/api/security/auth/login-step2` | `client.ts:125` `loginStep2` | `security/routes.py:116` `login_step2` | **PARTIAL** | Keep route; add per-token/account 2FA lockout (`INT-008`) | Public (`temp_token`) |
| 3 | `POST` | `/api/security/auth/logout` | `client.ts:133` `logout` | `security/routes.py:127` `logout` | **PARTIAL** | Persist session revocation in SQLite + validate `X-CSRF-Token` | Bearer + CSRF |
| 4 | `GET` | `/api/v1/auth/session` | `client.ts:137` `getSessionInfo` | *(Only `/api/security/auth/me` `L134`)* | **MISSING** | New v1 handler returning `AuthSessionInfo` (`csrf_token`, `v1_permissions`) | Bearer |
| 5 | `GET` | `/api/v1/health` | `client.ts:142` `getHealth` | *(None)* | **MISSING** | New v1 handler reporting `HealthResponse` & capability states | Public |
| 6 | `GET` | `/api/v1/system/status` | `client.ts:146` `getSystemStatus` | *(None)* | **MISSING** | Adapter probing `core/gemini.py`, `core/llm_client.py`, MCP | Bearer (`read`) |
| 7 | `GET` | `/api/v1/system/metrics` | `client.ts:154` `getSystemMetrics` | *(None)* | **MISSING** | `psutil` + active WS/chat/terminal session counters | Bearer (`read`) |
| 8 | `GET` | `/api/v1/mcp/status` | `client.ts:158` `getMcpStatus` | *(None)* | **MISSING** | Honest MCP capability probe (`NOT_AVAILABLE` if unconfigured) | Bearer (`read`) |
| 9 | `GET` | `/api/v1/browser/status` | `client.ts:162` `getBrowserStatus` | *(None)* | **MISSING** | Probe `playwright` import & Chrome CDP reachability | Bearer (`read`) |
| 10 | `GET` | `/api/v1/files` | `client.ts:166` `getFiles` | *(Only `server.py:988` `/api/files`)* | **CONFLICT** | New safe workspace browser (`WorkspaceFilesResponse`, no local bypass) | Bearer (`read`) + path confinement |
| 11 | `GET` | `/api/v1/agents` | `client.ts:172` `getAgents` | *(None)* | **MISSING** | Adapter over `JarvisLive`, `AgentOrchestrator`, `AgencySkillRegistry`, `.agents` | Bearer (`read`) |
| 12 | `GET` | `/api/v1/agents/{agentId}/guidance` | `client.ts:176` `getAgentGuidance` | *(None)* | **MISSING** | Read-only guidance lookup from `AgencySkillRegistry` / `.agents` | Bearer (`read`) |
| 13 | `GET` | `/api/v1/skills` | `client.ts:189` `getSkills` | *(None)* | **MISSING** | Adapter over `native_skills` DB, `OpenClawCatalog`, `AgencySkillRegistry` | Bearer (`read`) |
| 14 | `GET` | `/api/v1/tools` | `client.ts:194` `getTools` | *(None)* | **MISSING** | Adapter over `ActionRegistry` (`core/action_loader.py`) | Bearer (`read`) |
| 15 | `GET` | `/api/v1/plugins` | `client.ts:198` `getPlugins` | *(None)* | **MISSING** | Adapter over `PluginRegistry` + `OpenClawCatalog` manifests | Bearer (`read`) |
| 16 | `GET` | `/api/v1/tasks` | `client.ts:202` `getTasks` | *(None)* | **MISSING** | Adapter over `TaskProgressManager` + SQLite `tasks` table | Bearer (`read`) |
| 17 | `GET` | `/api/v1/events` | `client.ts:206` `getEvents` | *(None)* | **MISSING** | Expose bounded `EventEnvelope` ring buffer / EventBus history | Bearer (`read`) |
| 18 | `GET` | `/api/v1/memory` | `client.ts:211` `listMemory` | *(None)* | **MISSING** | SQLite `memory_entries` query adapter | Bearer (`read`) |
| 19 | `POST` | `/api/v1/memory` | `client.ts:216` `saveMemory` | *(None)* | **MISSING** | SQLite `memory_entries` upsert + `memory.updated` WS broadcast | Bearer + CSRF (`chat`/Admin) |
| 20 | `DELETE` | `/api/v1/memory/{category}/{key}` | `client.ts:223` `deleteMemory` | *(None)* | **MISSING** | SQLite `memory_entries` delete + `memory.updated` WS broadcast | Bearer + CSRF (`chat`/Admin) |
| 21 | `GET` | `/api/v1/chat/sessions` | `client.ts:231` `listChatSessions` | *(None)* | **MISSING** | SQLite `chat_sessions` list filtered by `owner_username` / Admin | Bearer (`chat`) |
| 22 | `GET` | `/api/v1/chat/sessions/{sessionId}` | `client.ts:235` `getChatSession` | *(None)* | **MISSING** | SQLite `chat_sessions` + `chat_messages` with ownership check | Bearer (`chat`, owner/Admin) |
| 23 | `DELETE` | `/api/v1/chat/sessions/{sessionId}` | `client.ts:239` `deleteChatSession` | *(None)* | **MISSING** | SQLite delete with ownership check | Bearer + CSRF (`chat`, owner/Admin) |
| 24 | `POST` | `/api/v1/chat/messages` | `client.ts:245` `sendChatMessage` | *(Only `server.py:847` `/api/command`)* | **CONFLICT** | Synchronous/task-backed adapter to `JarvisLive` / `IntelligenceEngine` | Bearer + CSRF (`chat`) |
| 25 | `GET` | `/api/v1/terminal/sessions` | `client.ts:253` `listTerminalSessions` | *(None)* | **MISSING** | Contained diagnostic session list (`owner_username` scoped) | Bearer (`terminal`: Admin only) |
| 26 | `POST` | `/api/v1/terminal/sessions` | `client.ts:257` `createTerminalSession` | *(None)* | **MISSING** | Create contained terminal session with allowlisted commands | Bearer + CSRF (`terminal`: Admin only) |
| 27 | `POST` | `/api/v1/terminal/sessions/{sessionId}/commands` | `client.ts:264` `runTerminalCommand` | *(None)* | **MISSING** | Allowlist + `PolicyGate` execution (no arbitrary shell) | Bearer + CSRF (`terminal`: Admin only) |
| 28 | `GET` | `/api/v1/approvals` | `client.ts:271` `listApprovals` | *(Only `routes.py:347` `/api/security/approvals`)* | **CONFLICT** | Adapter exposing `ApprovalCenter` in `{status, approvals}` shape | Bearer (`read`) |
| 29 | `POST` | `/api/v1/approvals/{requestId}/decide` | `client.ts:277` `decideApproval` | *(Only `routes.py:357` `.../review`)* | **CONFLICT** | Map to `ApprovalCenter.review_approval` + trigger task continuation | Bearer + CSRF (`approve`: Admin only) |
| 30 | `WS` | `/api/v1/ws` | `ws.ts:51` `connect` | *(Only `server.py:1015` `/ws`, `L906` `/ws/phone-audio`)* | **CONFLICT** | Validate `AdminAuthService` token (`4001` on fail); emit `EventEnvelope` | Query `?token=` (Bearer session token) |

### 2B. All 36 Discovered Backend Routes Accounted For
- **Compatible (3):** `/api/security/auth/login-step1`, `/api/security/auth/login-step2`, `/api/security/auth/logout`.
- **Duplicate / Conflicting Security Routes (2):** `GET /api/security/auth/me` (superseded by `/api/v1/auth/session` for Dashboard, retain for `/security`), `GET /api/security/approvals` & `POST /api/security/approvals/{request_id}/review` (conflicting path/schema with `/api/v1/approvals*`).
- **Remaining `/api/security/*` Routes (16, untouched for security UI/audit):** `GET /overview`, `GET /alerts`, `POST /alerts/{alert_id}/resolve`, `GET /emails/scans`, `GET /emails/threats`, `GET /emails/threats/{threat_id}`, `POST /emails/scan`, `POST /emails/simulate`, `GET /accounts`, `POST /accounts/connect`, `DELETE /accounts/{account_id}`, `GET /logs/audit`, `GET /logs/auth`, `GET /settings`, `POST /settings` (count: 15 + 3 auth + 1 `/auth/me` + 2 approvals = **21 routes** in `security/routes.py`).
- **Legacy `dashboard/server.py` Routes (15 total — Should NOT Be Exposed to Unauthenticated Localhost):**
  - *Conflicting with v1:* `POST /api/command`, `GET /api/files`, `WS /ws`.
  - *Legacy Phone/QR/Static UI (retain only if desktop QR pairing is kept, or gate behind explicit opt-in / auth):* `GET /`, `GET /login`, `POST /login`, `GET /auto-login`, `POST /api/device-login`, `POST /api/revoke-devices`, `POST /api/wake`, `GET /security`, `GET /static/crypto.js`, `POST /api/upload`, `GET /uploads/{filename}`, `WS /ws/phone-audio`.
  - **Security Rule:** `_is_local_client` auth bypass (`server.py:663-672`) must NOT be used on `/api/v1/*` and should be disabled/restricted on `/api/command`, `/api/files`, `/api/upload`, `/api/revoke-devices`, and `/ws` (`INT-005`).

---

## 3. Authentication & Security

### Current Login Flow (`VERIFIED`)
1. **Login Step 1:** `AuthModal.tsx` -> `useRiyaDashboard.ts:298` -> `POST /api/security/auth/login-step1` -> `AdminAuthService.login_step1` (`admin_auth.py:101`). Verifies PBKDF2-HMAC-SHA256 (`100,000` iterations) with `hmac.compare_digest`. Locks account for 15 min after 5 failures. If `totp_enabled=1` (as on `boss`), generates a 5-min `temp_token` in `_ACTIVE_SESSIONS` and returns `{success: True, requires_2fa: True, temp_token}`.
2. **Login Step 2 / 2FA:** `AuthModal.tsx` -> `useRiyaDashboard.ts:322` -> `POST /api/security/auth/login-step2` -> `AdminAuthService.login_step2_2fa` (`admin_auth.py:162`). Validates RFC 6238 TOTP (±30s window) or consumes 1 single-use backup code, resets `failed_attempts`, logs `login_success`, and issues `session_token` (`secrets.token_urlsafe(32)`) in `_ACTIVE_SESSIONS` (`session_timeout_minutes` default `60`). **Gap (`INT-008`):** Repeated bad 2FA codes are logged (`2fa_failed`) without incrementing `failed_attempts` or invalidating `temp_token`.
3. **Why Login Fails After 2FA (`INT-003`):** Immediately after `loginStep2` returns `session_token`, `useRiyaDashboard.ts:329` calls `riyaApi.getSessionInfo()` -> `GET /api/v1/auth/session`. Because `/api/v1/auth/session` is **missing** (404), `submitLoginStep2` throws and sets `authError`, leaving `authSession = null` even though Step 1 + Step 2 succeeded.
4. **Session Restoration After Browser Refresh:** `client.ts:27-28,40-63` stores `riya_v1_session_token` and `riya_v1_csrf_token` in **`sessionStorage`** (tab-scoped, persists across refresh, cleared on tab close). On boot, `useRiyaDashboard.ts:184-204` reads `sessionStorage` and calls `GET /api/v1/auth/session`; on failure (`401`/`404`) it clears `sessionStorage` (`client.ts:107-109`).
5. **"Remember Login" vs. "Remember" Memory:** There is **no** `localStorage` "Remember Login" persistence in `AuthModal.tsx` or `client.ts` (intentional security boundary via `sessionStorage`). The `"Remember"` control (`App.tsx:375-422`) is Long-Term Memory creation (`rememberMemory`), whose missing `catch` triggers an unhandled promise rejection (`INT-011`).
6. **Logout:** `useRiyaDashboard.ts:343` calls `POST /api/security/auth/logout` (with Bearer + `X-CSRF-Token`), clears `sessionStorage`, resets state, and disconnects WS.
7. **Cookies, CSRF, Expiry, RBAC, and `boss` Preservation:**
   - `security/routes.py:76` reads optional `security_token` cookie, though `login-step1/2` returns JSON `session_token` (no `Set-Cookie` header). If cookies are ever set, enforce `HttpOnly; SameSite=Strict` (`Secure` when HTTPS).
   - `client.ts:83-86` sends `X-CSRF-Token` on all non-`GET` requests; backend currently neither generates nor checks CSRF tokens (`INT-003`).
   - `_ACTIVE_SESSIONS` (`admin_auth.py:20`) is in-memory only (`INT-004`) — lost on every restart.
   - `Role` (`Admin`, `Security Analyst`, `Viewer`) in `security/rbac.py` maps cleanly to `v1_permissions`: `Admin` -> `{read, chat, terminal, approve}`, `Security Analyst` -> `{read, chat}`, `Viewer` -> `{read}`.
   - **Existing `boss` Admin account & 2FA in `Backup_215107\memory\security.db` are fully preserved** by keeping `admin_users` untouched and extending `security.db` additively.

### Recommended Session Architecture
Add a `sessions` table to `security.db` (`token_hash`, `user_id`, `username`, `role`, `csrf_token`, `stage`, `failed_2fa_attempts`, `expires_at`, `revoked_at`, `created_at`). `AdminAuthService` keeps the exact `/api/security/auth/login-step1`, `login-step2`, `logout` contracts while persisting tokens (SHA-256 hashed at rest) + CSRF tokens in SQLite, capping 2FA attempts per `temp_token` at 5, and exposing `GET /api/v1/auth/session`.

---

## 4. Backend Startup Architecture

- **Current Entry Point:** `Backup_215107\main.py:2830` instantiates `JarvisLive(ui)` inside PyQt6 UI (`ui.py`), and `JarvisLive.run()` (`main.py:2541-2545`) calls `DashboardServer().serve()` right before the blocking `while True:` Gemini Live connection loop (`main.py:2596`).
- **FastAPI App & Router Registration:** `DashboardServer._build_app()` (`dashboard/server.py:660`) creates `FastAPI(docs_url=None, redoc_url=None)` and mounts `security.routes.router` (`/api/security`, `L895-896`).
- **Environment & Configuration:** `dashboard/server.py:451-478` reads `config/api_keys.json` (no `.env` used by backend). Defaults: `mode="local"`, `host="127.0.0.1"`, `port=8000`.
- **Dependencies:** All required Python packages (`fastapi`, `uvicorn`, `cryptography`, `python_multipart`, `PyQt6`, `google.genai`, `psutil`, `playwright`, `sounddevice`, `numpy`, `requests`, `bs4`) are **VERIFIED installed** in Python `3.13.15`.
- **Can Dashboard Backend Run Independently?** **Yes**, with a clean headless launcher (e.g., `python -m dashboard.server` or `python start_backend.py`) that instantiates `DashboardServer(mode="local", host="127.0.0.1", port=8000)` + FastAPI lifespan/uvicorn without launching `PyQt6` or the microphone/Gemini Live loop.
- **Avoiding Duplicate RIYA Runtimes & Accurate Unavailability Detection:**
  - Use a single backend process on `127.0.0.1:8000` (with a port/lockfile check so headless API mode and desktop `JarvisLive` do not double-bind `:8000`, and if `JarvisLive` runs alongside, it attaches its live `IntelligenceEngine`/broadcast hooks to the active runtime rather than spawning a second agent engine).
  - Frontend detects unavailability via `GET /api/v1/health` (`useRiyaDashboard.ts:108-117`); `502`/`ECONNREFUSED` sets `backendStatus = 'UNAVAILABLE'` without guessing or falling back to Demo Mode.
- **Safest Windows 11 Architecture:** Run backend as a single-process `uvicorn` server on `127.0.0.1:8000` from the unified backend root (`CWD = PROJECT_ROOT`), with `VITE_DEV` proxying `/api` -> `127.0.0.1:8000` (or FastAPI serving `riya-dashboard/dist/` directly in production, avoiding `auto_open_chrome` to legacy `app.html`).

---

## 5. Runtime Integration

| Subsystem | Status | Integration Plan (Preserving Existing Runtime) |
|---|---|---|
| Primary `JarvisLive` / `Riya` agent (`main.py`) | **EXISTS** (Pre-v1) | Keep as sole primary agent; attach `IntelligenceEngine` + `ActionRegistry` in headless/shared service container so `/api/v1/chat/messages` uses the same runtime. |
| Existing sub-agents (`AgentOrchestrator.agents`, `AgencySkillRegistry`) | **PARTIAL** | Expose existing 10 logical `AgentNode`s + `AgencySkillRegistry` + `.agents` catalog via read-only `/api/v1/agents` adapter (`agent_orchestrator.py:60-71`). |
| Native Skills (`core/native_skills.py`, `skills/native`, `native_skills` DB) | **EXISTS** (Pre-v1) | Expose via `/api/v1/skills` adapter; keep `PolicyGate` enforcement intact. |
| Plugins (`core/plugin_loader.py`, `OpenClawCatalog` manifests) | **PARTIAL** | Expose `PluginRegistry.list_for_ui()` + manifests via `/api/v1/plugins`. |
| MCP (`McpStatusResponse`) | **MISSING** | Add honest `/api/v1/mcp/status` capability probe returning `NOT_AVAILABLE` / `UNAVAILABLE` unless real MCP servers are configured (do not invent fake MCP servers). |
| Existing Memory (`memory/memory_manager.py`, `long_term.json`) | **PARTIAL** | Consolidate additively into SQLite `memory_entries` (`norm_key` deduplication + idempotent 10-key root import) while preserving `MEMORY_PATH` & `boss_profile` compatibility. |
| Provider config (`core/gemini.py`, `core/llm_client.py`, `config/api_keys.json`) | **PARTIAL** | Replace disconnected `ModelRouter` status table (`model_router.py:38-44`) with live probe reading `core/gemini.py` and `core/llm_client.py`. |
| Tool execution & approvals (`core/action_loader.py`, `core/confirm.py`, `security/approval_center.py`) | **PARTIAL** | Expose `ActionRegistry` on `/api/v1/tools` and bridge `ApprovalCenter` + `confirm.py` onto `/api/v1/approvals` & `/decide`. |
| Voice & WebSocket (`dashboard/server.py` `/ws`, `/ws/phone-audio`, `src/api/ws.ts`) | **PARTIAL / CONFLICT** | Implement `/api/v1/ws` emitting `EventEnvelope` with `AdminAuthService` token auth; surface desktop JarvisLive requirement cleanly on Voice toggle (`INT-016`). |

---

## 6. Demo Mode vs Live Mode

- **Isolation (`VERIFIED`):** `toggleDemoMode(true)` (`useRiyaDashboard.ts:558-577`) switches to static `DEMO_SESSIONS`, mock terminal logs, and mock memory (`demo/mode`), and blocks all API mutations (`rememberMemory`, `forgetMemory`, `sendMessage`, `runTerminal`).
- **Mock Leak Prevention (`VERIFIED`):** Live Mode (`demoMode=false`, default) never injects mock data (`App.tsx:426-428`). However, `toggleDemoMode(false)` (`useRiyaDashboard.ts:570-577`) should explicitly clear all operational panels (`memoryData`, `tasksData`, `events`, `agentsData`, `skillsData`, `toolsData`, `pluginsData`, `systemStatus`, `systemMetrics`, `browserCap`, `filesData`) when unauthenticated.
- **Health & Auth Gate (`VERIFIED`):** `refreshHealth()` runs independently on a 15s interval; `refreshOperationalData()` only runs when `authSession && !demoMode` (`useRiyaDashboard.ts:253`).
- **Backend Disconnect Behavior:** `refreshHealth()` sets `backendStatus = 'UNAVAILABLE'` and `riyaWs` transitions to `'DEGRADED'` and retries (`ws.ts:89-90`) without silently activating Demo Mode.

---

## 7. Frontend Defects

| Issue ID | File & Function / Component | Root Cause | User-Visible Impact | Recommended Correction | Regression Test |
|---|---|---|---|---|---|
| **INT-011** | `src/App.tsx:376-386, 446` (`Memory` `onSubmit` & `Forget` button) | `try ... finally` lacks `catch`; `ApiError(401, 'Not authenticated')` escapes uncaught. | Console logs `Uncaught (in promise) Error: Not authenticated`; no inline error shown. | Add `memError` state + `try/catch` in `onSubmit` & `forgetMemory` displaying inline `role="alert"` banner; preserve inputs. | Browser E2E unauthenticated `Remember` submit test. |
| **INT-012** | `src/App.tsx:504-532, 546, 1753-2006` (Sidebar `activeNav`) | Non-session branch always renders Home Dashboard regardless of `activeNav`. | Clicking `Sessions`, `Workspace`, `Users`, `Search`, `Files`, `Inbox` has no visible effect. | Render corresponding view/list for each `activeNav` state while preserving the 8 session workspace tabs (`L993-1000`). | Browser E2E clicking each left-sidebar nav icon. |
| **INT-013** | `src/App.tsx:187-190`, `useRiyaDashboard.ts:392-401` (`deleteSessionById`) | `await riyaApi.deleteChatSession()` lacks `try/catch`. | Failed delete throws unhandled promise rejection with no error message. | Wrap in `try/catch`, surface error in `chatError`. | Browser E2E / mock `401`/`500` delete test. |
| **INT-016** | `src/App.tsx:67, 233, 457-468, 608` (`isVoiceActive`, `settingsSearchQuery`, `updates`) | State variables/button (`updates`) have no rendered UI or filter logic. | Mic/privacy buttons toggle nothing visible; Settings search does nothing; non-profile/memory settings tabs show placeholders. | Render desktop-voice bridge status banner when `isVoiceActive` is true, filter settings nav with `settingsSearchQuery`, map `Runtime Status` to `gateway`. | Browser E2E Settings & Mic toggle checks. |
| **INT-018** | `src/App.tsx:654, 695, 388` (Header & Memory form CSS) | Floating top-right status pill overlaps `Chat Max`/`Panel Max` at `1440x900`; 4-col grid clips right edge. | Buttons occluded in Demo session view; `Remember` button clips slightly. | Increase header right padding / flex layout and adjust grid responsiveness. | Browser E2E layout check at `1440x900` & `1280x800`. |
| **INT-019** | `package.json:14,21-22`, `vite.config.ts:22` | Unused deps (`@google/genai`, `express`, `dotenv`), `__dirname` Vite warning, no ESLint. | Build warning + missing JS/TS lint rules beyond `tsc --noEmit`. | Use `import.meta.dirname` (optional); leave deps untouched unless cleanup approved. | `npm run lint`, `npm run build`. |

---

## 8. Prioritized Implementation Roadmap

*(Deviation Note: The user-requested order places "Backend independent startup" [1] before "Frontend–Backend API compatibility" [2] and "Secure Authentication and persistent Sessions" [3]. Because `Backup_215107` lacks `sessions`, WAL mode, and `GET /api/v1/auth/session`, **Phase 3's SQLite/Session persistence must be implemented alongside or immediately before mounting `/api/v1/*` in Phase 2** so no unauthenticated v1 endpoints are ever exposed.)*

| Phase | Included Issues | Dependencies | Modules Expected to Change | Expected Result | Required Tests & Acceptance Criteria | Rollback & Risks |
|---|---|---|---|---|---|---|
| **1. Backend Independent Startup** | `INT-001`, `INT-015`, `INT-017` | Confirm backend root from `Backup_215107` | New `start_backend.py` / `dashboard/server.py` (`__main__`), `main.py` | Headless FastAPI listens on `127.0.0.1:8000` without PyQt6/Gemini Live blocking; fail-closed security mount | `GET /api/v1/health` returns `200`; port conflict check; `pytest` baseline passes | Rollback: stop process; Risk: accidental port conflict with desktop `main.py` |
| **2. Secure Auth & SQLite Foundation** *(moved ahead of v1 routes)* | `INT-003`, `INT-004`, `INT-006`, `INT-008`, `INT-013`, `INT-020` | Phase 1 | `security/database.py`, `security/admin_auth.py`, `security/routes.py` | WAL mode, `busy_timeout=5000`, `closing()` connections, `sessions` table, CSRF tokens, 2FA lockout, preserved `boss` Admin | `PRAGMA journal_mode=wal`, `integrity_check=ok`, `test_email_security.py`, session survives restart | Risk: corrupting `security.db` — mitigate via additive `CREATE TABLE IF NOT EXISTS` only |
| **3. Frontend–Backend API Compatibility (`/api/v1/*`)** | `INT-002`, `INT-003`, `INT-005` | Phases 1–2 | New `dashboard/integration/{schemas.py,session_adapter.py,api_router.py}`, `dashboard/server.py` | All 26 `/api/v1/*` endpoints active with strict Bearer+CSRF+RBAC; legacy local bypass removed | Contract tests for all 29 HTTP endpoints; `401`/`403` negative tests | Risk: import/CWD mismatch — enforce `PROJECT_ROOT` resolution |
| **4. Live Dashboard Integration** | `INT-002`, `INT-009` | Phase 3 | `session_adapter.py`, `security/approval_center.py` | Live chat sessions, contained terminal, workspace files, and approvals operational | Live browser login (2FA) + refresh persistence + approval decide E2E | Risk: `ApprovalCenter` vs `confirm.py` divergence |
| **5. WebSocket & Voice** | `INT-002`, `INT-016` | Phases 3–4 | `dashboard/integration/api_router.py` (`/api/v1/ws`), `src/App.tsx` | Authenticated `/api/v1/ws` `EventEnvelope` stream + clear desktop-voice notice in UI | WS connect/heartbeat/event delivery + `4001` reject on bad token | Risk: async loop mismatch between uvicorn & background threads |
| **6. Agents, Skills, Plugins, MCP & Memory** | `INT-007`, `INT-010`, `INT-014` | Phases 2–3 | `memory/memory_manager.py`, `core/intelligence/model_router.py`, `session_adapter.py` | SQLite `memory_entries` + 10-key idempotent import + live provider/registry/MCP adapters | `test_phase_b3_memory_consolidation.py`, `test_native_skills_migration.py`, live Memory CRUD across restart | Risk: duplicate memory keys — mitigate with `norm_key` unique index |
| **7. Demo/Live Controls & UI Defects** | `INT-011`, `INT-012`, `INT-013`, `INT-016`, `INT-018`, `INT-019` | Phase 3 | `src/App.tsx`, `src/state/useRiyaDashboard.ts` | Inline `Remember` errors, working sidebar nav, full Demo exit cleanup, clean `1440x900` layout | `npm run lint`, `npm run build`, Browser E2E (0 uncaught rejections) | Rollback: git/file revert; Risk: breaking 8-tab layout — preserve L993–1000 |
| **8. Complete End-to-End Validation** | All (`INT-001`–`INT-020`) | Phases 1–7 | Reports only | Full Live Dashboard + 2FA + Memory + Concurrency + Recovery sign-off | All pytest suites + Playwright/Browser E2E + restart/concurrency checks | None |

---

## 9. Resource and Windows Compatibility

- **OS & RAM (`Windows 11`, `8 GB RAM`):** A single headless Python `uvicorn` worker plus Vite dev server fits cleanly within 8 GB RAM when desktop PyQt6, OpenCV/3D avatar rendering, and local Ollama LLM inference are not forced to run simultaneously during headless Dashboard operation.
- **Tooling Verified on Machine:** Python `3.13.15` (all required packages installed), Node.js + Vite `8.4.4` (`npm run lint` and `npm run build` pass).
- **Avoided Overhead:** No Docker, no Redis, no separate gateway (`E:\NOVA-AI`), no OpenClaw Node process, and no heavy parallel test runners (note: `test_step2a_foundation.py`'s `rglob("*.py")` must skip `vendor\openclaw-agents\node_modules` or run targeted to avoid hanging).

---

## 10. Final Decision Summary

### A. Recommended Architecture
Single unified local stack preserving **both** existing pillars: `E:\Nova newww AOI COMB\riya-dashboard` (React + Vite) communicating over `/api/security/*`, `/api/v1/*`, and `/api/v1/ws` to `dashboard/server.py` (FastAPI/uvicorn on `127.0.0.1:8000`) backed by `Backup_215107`'s `JarvisLive` / `IntelligenceEngine`, `SecurityDatabase` (SQLite WAL), `AdminAuthService`, and `memory_manager.py`, with a headless startup mode alongside optional desktop `JarvisLive` attachment.

### B. Recommended Backend Source
`C:\Users\lenovo\Desktop\RIYA_Project_Backups\Mark-LIV-Riya-Advanced-Email-Security-v6_20261123_215107` — **VERIFIED** most complete source (147 `.py` files, populated `memory/security.db` with `boss` Admin + 2FA + 4,001 `auth_events` + 133 `native_skills`, passing `test_native_skills_migration.py` 19/19 and `test_policy_gate.py` 20/20).

### C. Critical Blockers (Verified P0 / P1)
- **P0:** `INT-001` (No backend listening on `:8000`), `INT-002` (All 26 `/api/v1/*` + `/api/v1/ws` endpoints missing), `INT-003` (`GET /api/v1/auth/session` missing & no CSRF), `INT-004` (`_ACTIVE_SESSIONS` in-memory only).
- **P1:** `INT-005` (Localhost auth bypass in `server.py`), `INT-006` (`security.db` `delete` mode, unclosed connections, missing v1/memory tables), `INT-007` (10 root JSON keys unmigrated + no SQLite Memory CRUD), `INT-008` (No 2FA lockout on `login-step2`), `INT-009` (Approval API mismatch), `INT-010` (MCP absent), `INT-011` (`Remember` uncaught promise rejection in `App.tsx`).

### D. Implementation Sequence
1. Stage active backend workspace from `Backup_215107` (keeping backup untouched).
2. Add independent headless backend entry point on `127.0.0.1:8000` (`Phase 1`).
3. Upgrade `SecurityDatabase` (WAL, `closing()`, additive tables) + persistent `AdminAuthService` sessions, CSRF, and 2FA lockout (`Phase 2`).
4. Implement/restore `dashboard/integration/{schemas.py,session_adapter.py,api_router.py}` for `/api/v1/*` and `/api/v1/ws` (`Phases 3–6`).
5. Apply targeted frontend fixes (`App.tsx` `Remember`/`deleteSession` error handling, `activeNav`, header spacing, Demo exit cleanup) (`Phase 7`).
6. Run full E2E, SQLite concurrency/recovery, and regression verification (`Phase 8`).

### E. Approval Requirements
Explicit user approval is required before implementation on:
1. Whether an off-machine copy of the missing Phase B3 `/api/v1/*` files exists, or if we should implement `dashboard/integration/*` fresh atop `Backup_215107`.
2. Target working directory for the active restored backend (e.g., `E:\Nova newww AOI COMB\riya-backend` or `C:\Riya` vs. keeping `Backup_215107` untouched).
3. Authorizing additive SQLite schema migration on the designated active `memory/security.db` (copy of `Backup_215107\memory\security.db` preserving `boss` Admin + 2FA).
4. Authorizing the targeted frontend fixes in `E:\Nova newww AOI COMB\riya-dashboard\src\App.tsx` and `useRiyaDashboard.ts`.

### F. NOT VERIFIED / BLOCKED
- `C:\Users\ACER\Desktop\RIYA\Mark-LIV-Riya-Advanced-Email-Security-v6 (3)` — **BLOCKED / INACCESSIBLE** (does not exist on disk).
- Original Phase B3 `dashboard/integration/*` and `tests/test_phase_b3_memory_consolidation.py` — **NOT VERIFIED / MISSING** (absent from all local drives/archives).
- Live authenticated UI, Live `/api/v1/memory` CRUD, Live WS streaming, and `JarvisLive.run()` live audio loop — **NOT VERIFIED** (blocked by missing backend and read-only audit boundary).
- `test_all_python_files_parse_cleanly_and_have_no_undefined_names` (`test_step2a_foundation.py`) — **NOT VERIFIED** (timed out traversing `vendor\openclaw-agents\node_modules`).

### G. Final Confidence
**8.5 / 10** — High confidence on every frontend route, auth/2FA flow, database schema, startup coupling, and missing backend gap (all directly verified in source files, SQLite PRAGMAs, pytest runs, and Browser E2E). Deducted 1.5 points strictly because the `C:\Users\ACER\...` source is inaccessible and live `/api/v1/*` backend runtime could not be observed directly.
