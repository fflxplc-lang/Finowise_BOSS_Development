# RIYA Multi-User Feature Compatibility & Production Readiness Audit

**Audit type:** READ-ONLY (no code/config/dependency/process changes)  
**Date:** 2026-12-21  
**Auditor:** OpenCode (Big Pickle)  
**Workspace:** `E:\Nova newww AOI COMB`

## 1. Executive Summary

RIYA's active codebase contains real implementations for music playback, YouTube/video/browser automation, Playwright MCP, screenshots, file operations, and Windows system-control actions. However, the codebase is **not production-ready for secure multi-user use across Website + Windows Desktop on clean PCs**.

**Top findings (evidence-based):**
- **P0 security isolation gap (website/central runtime):** desktop/system-control and legacy browser-control actions execute on the host process with no authenticated per-user device binding. A web/API-invoked action would act on the server/developer machine, not the requesting user's PC (`actions/computer_control.py`, `actions/browser_control.py`, `core/action_loader.py`, `dashboard/integration/session_adapter.py`).
- **P0 browser session isolation gap (legacy `browser_control`):** `browser_control()` creates/uses registry sessions without `owner_user_id` (`actions/browser_control.py:2384-2448` calls `_registry.get(...)` with no owner), while the session registry supports `owner_user_id` (`actions/browser_control.py:2271-2364`). This can cross-contaminate browser state when used in shared runtime.
- **P1 Playwright MCP is partially multi-user-ready but not clean-PC ready:** per-user profile/artifact dirs and owner checks exist (`core/mcp_client.py:417-507`, `actions/playwright_mcp_tool.py:200-440,606-761`), but runtime depends on Node.js + local `mcp/playwright/node_modules` + Playwright browser binaries; no installer/bundling evidence.
- **P1 Music/video are single-process, host-local, and dependency-fragile:** background music uses global process state and FFplay/yt-dlp (`actions/background_music.py:23-33,191-205,320-360,506-585`); YouTube flow mixes managed browser + desktop automation and falls back to native open (`actions/youtube_video.py:370-560,682-686`). Not per-user isolated.
- **P1 Screenshot/file flows are split-brain:** Playwright screenshot tool is per-user and path-confined (`actions/playwright_mcp_tool.py:80-367,523-565`), but `screen_processor` is camera-only (no desktop screenshot path) and `file_controller` operates on local Desktop/Downloads/Home and opens files via OS shell without user scoping (`actions/screen_processor.py:78-179`, `actions/file_controller.py:122-355,831-930`).
- **P2 Web multi-user auth foundation exists:** `/api/v1` uses authenticated sessions, CSRF, RBAC, and per-user WS event filtering (`dashboard/integration/api_router.py:28-205,495-545`, `security/routes.py:181-231`, `dashboard/integration/session_adapter.py:99-205`). Legacy `/ws` dashboard channel still exists and is less tenant-scoped (`dashboard/server.py:1067-1125`).

**No fixes were applied. No destructive/runtime-control tests were executed. No clean-PC or concurrent multi-user runtime validation was performed.**

## 2. Verified Active Project Root

| Check | Result | Evidence |
|---|---|---|
| Requested root exists | VERIFIED | `E:\Nova newww AOI COMB` directory listing inspected |
| Backend entrypoints present | VERIFIED | `main.py`, `start_riya.py`, `dashboard/server.py` present |
| Frontend present | VERIFIED | `src/App.tsx`, `src/api/client.ts`, `src/api/ws.ts`, `src/state/useRiyaDashboard.ts`, `package.json` present |
| Actions/core/security/mcp present | VERIFIED | `actions/`, `core/`, `security/`, `mcp/playwright/` present |
| Existing audit reports present | VERIFIED | multiple `RIYA_*_REPORT.md` files in root |
| Git repo | VERIFIED (not a repo) | Environment: `Is directory a git repo: no` |

**Verified active project root:** `E:\Nova newww AOI COMB`

## 3. Existing Architecture Diagram

```text
                        +-----------------------------+
                        | React/Vite Web UI (src/)    |
                        | Auth modal + dashboard      |
                        +--------------+--------------+
                                       | HTTPS/HTTP (same origin)
                                       | /api/security/*, /api/v1/*
                                       | /api/v1/ws (token/cookie)
                                       v
+-------------------+      +-------------------------------+      +----------------------+
| PyQt6 Desktop UI  | ---> | FastAPI Dashboard Server      | ---> | IntegrationAdapter   |
| main.py + ui.py   |      | dashboard/server.py           |      | session_adapter.py   |
| Gemini Live voice |      | legacy /ws + /uploads + /api  |      | EventBus + registries|
+---------+---------+      +---------------+---------------+      +----------+-----------+
          |                                 |                               |
          | local process                   |                               +--> Security DB (SQLite WAL)
          |                                 |                               +--> Memory manager (per-user APIs)
          v                                 v                               +--> Action/Plugin registries
+---------------------------+     +---------------------------+              +--> MCP/Playwright probes
| ActionRegistry/handlers   |<--->| core/mcp_client.py        |-------------> @playwright/mcp (stdio, node)
| actions/*.py              |     | per-user Playwright MCP   |              per-user profile/artifacts
| music/video/browser/files |     +---------------------------+
| computer_control etc      |
+-------------+-------------+
              |
              +--> Local OS/apps (PyAutoGUI/PyWinAuto/subprocess/FFplay)
              +--> Local browser/profile (browser_control Playwright persistent)
              +--> YouTube/yt-dlp/web endpoints
```

## 4. Desktop Application Technology

| Component | Evidence | Status |
|---|---|---|
| Desktop runtime | `start_riya.py` supports `--desktop`/default desktop and launches `main.py`; `main.py` imports `PyQt6`, `sounddevice`, Gemini Live and UI components | VERIFIED |
| Desktop UI | `ui.py` present in root (large file) | VERIFIED (file present; behavior not runtime-tested) |
| Web dashboard frontend | React + Vite (`package.json`, `src/App.tsx`, `src/api/client.ts`, `src/api/ws.ts`) | VERIFIED |
| Web backend | FastAPI/Uvicorn (`dashboard/server.py`, `dashboard/integration/api_router.py`) | VERIFIED |
| Installer/packaging tech for end-user desktop | `setup.py` installs Python deps and Playwright browsers; no Electron/Tauri/MSIX/Inno/NSIS/WiX packaging config found in root scan | PARTIALLY VERIFIED / MISSING EVIDENCE |
| Docker/server packaging | `Dockerfile`, `docker-compose.yml`, `requirements-server.txt` exist | VERIFIED |

## 5. Complete Feature-by-Feature Findings

### A. Background Music Playback

**What exists (VERIFIED):**
- Online streaming via `yt-dlp` URL resolution (no download) + `ffplay` subprocess playback (`actions/background_music.py:3-5,191-205,320-360,506-585`).
- Status/next/stop controls and in-process worker thread (`_playlist_worker`, global state).
- Windows-focused implementation (`sys.platform != "win32"` returns failure; `CREATE_NO_WINDOW`).

**Key findings:**
- **P0/P1 Multi-user isolation failure:** playback state is global module state (`_CURRENT_PROCESS`, `_IS_PLAYING`, `_CURRENT_TITLE`, `_LOCK`, one worker) (`background_music.py:23-33,258-320,506-585`). One process can serve only one shared playback context.
- **P1 Host-execution mismatch:** audio plays on the machine running the Python process (FFplay subprocess), not on the remote website user's device.
- **P1 Clean-PC dependency gap:** requires `yt-dlp` Python package and `ffplay` on PATH (`_ensure_yt_dlp`, `shutil.which("ffplay")`). `requirements.txt` does not declare yt-dlp/ffmpeg; Dockerfile does not install ffmpeg.
- **P2 Website compatibility limitation:** browser-side playback control is not implemented; web chat can only trigger server-side action.
- **P2 State leakage risk:** no owner/session binding in tool params/handler; no per-user queue/history partition.

### B. Video Playback

**What exists (VERIFIED):**
- `actions/youtube_video.py` routes playback by mode: foreground YouTube/browser vs background FFplay (`_classify_playback_mode`, `open_youtube_video`).
- Foreground uses `browser_control` to navigate/play/skip ads and verifies media state (`youtube_video.py:370-560`).
- Background delegates to `play_background_music` (`youtube_video.py:443-458,682-686`).

**Key findings:**
- **P1 Multi-user/session isolation gap:** foreground browser calls go through `actions.browser_control.browser_control()` without owner/user context; browser_control session lookup is global (`browser_control.py:2384-2448`).
- **P1 Desktop automation side effects:** ad-skip uses PyAutoGUI coordinate clicks/keyboard and window focus behavior (imports/logic in `youtube_video.py`, including ad-skip section around 500+). Unsafe/unreliable on shared hosts/headless.
- **P1 Clean-PC deps:** needs browser/Playwright runtime (for managed browser path), yt-dlp/ffplay for background mode, and possibly desktop GUI session for ad-skip/visible behavior.
- **P2 Website behavior mismatch:** "foreground YouTube" in server context means server host browser, not end-user browser tab.

### C. Web Browsing / Playwright MCP

**What exists (VERIFIED):**
- Two browser layers exist:
  - Legacy/custom Playwright controller: `actions/browser_control.py` (persistent contexts, CDP attach support, tab management).
  - Official Playwright MCP wrapper: `actions/playwright_mcp_tool.py` + `core/mcp_client.py` stdio MCP client.
- MCP client supports per-user profile/artifact dirs and per-user client cache (`core/mcp_client.py:417-507`).
- Playwright MCP tool validates URLs (SSRF/private/metadata blocking), confines file paths, blocks unsafe tools, and requires owner identity in multi-user mode (`playwright_mcp_tool.py:200-220,369-440,462-565,606-760`).

**Key findings:**
- **P0 Legacy browser_control isolation gap:** `browser_control()` never passes `owner_user_id` to `_registry.get(...)` (`browser_control.py:2438`), though registry supports owner scoping (`2271-2364`). Shared runtime can reuse wrong browser session/profile.
- **P1 Browser profile fallback risk:** when not in explicit multi-user isolation mode, profile selection may use real local browser profile (`browser_control.py:1152-1165`). This is dangerous for shared server use.
- **P1 Playwright MCP clean-PC/runtime deps:** requires Node.js (`node` found on this machine), `mcp/playwright/node_modules/@playwright/mcp/cli.js`, and installed Playwright browser binaries. `is_playwright_mcp_installed()` checks node+CLI only (`core/mcp_client.py:427-430`), not browser binaries.
- **P1 Visible browser limitations:** `open_visible_browser` correctly refuses when no interactive desktop (`playwright_mcp_tool.py:369-440`), but this means website users on remote/headless deployments cannot get visible local browser.
- **P2 Artifact path consistency:** Playwright MCP stores under `memory/browser_artifacts/u_{id}`; legacy browser_control screenshot default uses `Desktop/jarvis_screenshot.png` or per-user artifact only in some paths (`browser_control.py:2134-2147`) — inconsistent.

### D. Windows System Control

**What exists (VERIFIED):**
- `actions/computer_control.py` provides UIA + PyAutoGUI + pywinauto + PowerShell/Win32 desktop control (mouse/keyboard/window/UI inspection). Imports and OS guards indicate Windows-local automation.
- Action registry executes handlers in-process (`core/action_loader.py:100-135`).

**Key findings:**
- **P0 Critical architecture/security issue:** No evidence of per-user device binding or "execute on requesting user's local agent" routing. In web/server deployment, these actions would run on the host machine running RIYA.
- **P0 Remote-control risk:** Dashboard chat can invoke tools through integration adapter/tool execution path (server-side). This is unacceptable for local Windows control in multi-user website mode.
- **P1 Consent/approval coverage incomplete for remote context:** permission manager exists (`core/permission_manager.py`) and confirm bridge exists in dashboard adapter, but this does not solve wrong-machine execution.
- **P1 Clean-PC dependency gap:** requires Windows desktop session, pywinauto/pyautogui/comtypes/pywin32/etc., accessibility permissions; not suitable for headless server.
- **BLOCKED:** No safe non-destructive end-to-end proof was run to show web user cannot trigger host control; conclusion is based on static architecture inspection.

## 6. Screenshots and File Operations

**What exists (VERIFIED):**
- Playwright MCP screenshot capture/open/list uses per-user artifact dirs and strict path validation/symlink checks (`actions/playwright_mcp_tool.py:80-367,523-565`).
- Chat uploads are stored per-user (`dashboard/integration/session_adapter.py:1416-1510`) and download route checks ownership (`dashboard/integration/api_router.py:395-405`).
- File controller opens/lists/searches Desktop/Downloads/Documents/Home and executes OS open commands (`actions/file_controller.py:122-355,831-930`).
- `actions/screen_processor.py` currently provides camera open/vision helpers (OpenCV/PIL) and does not implement a desktop screenshot capture tool.

**Key findings:**
- **P1 File/screenshot isolation split:** browser-artifact screenshots are scoped; generic file controller and local file-opening are not user-scoped and target host user directories.
- **P1 Cross-user exposure risk (shared host):** any user able to invoke `file_controller`/desktop file actions on shared backend can access host files/desktop state.
- **P2 Legacy dashboard `/uploads` endpoint risk:** legacy `/uploads` and `/files` in `dashboard/server.py` are token-guarded but not per-user partitioned like v1 upload routes (`dashboard/server.py:1018-1088`). Legacy surface area increases confusion.
- **P2 Path validation inconsistency:** Playwright MCP has strong path confinement; file_controller allows broad home-directory operations by design.

## 7. Multi-User Security and Isolation Audit

| Component | Required verification | Status | Evidence / Notes |
|---|---|---|---|
| Authentication | Correct user identity | PARTIALLY VERIFIED | Session token + session lookup in `security/routes.py`; `/api/v1/ws` validates token/cookie (`api_router.py:495-545`). No runtime login test executed. |
| Browser | Independent browser profiles | PARTIALLY VERIFIED / FAILING MIXED | Playwright MCP uses per-user profile dirs and enforces owner in multi-user mode (`core/mcp_client.py:417-447`, `playwright_mcp_tool.py:200-220,606-609`). Legacy `browser_control` does **not** pass owner_user_id (`browser_control.py:2384-2448`). |
| Music | Independent playback | FAILED (by design/evidence) | Global module-level playback state/process (`background_music.py:23-33,258-320,506-585`). |
| Video | Independent playback | FAILED / PARTIALLY VERIFIED | Background uses shared music globals; foreground uses shared browser_control path and host browser (`youtube_video.py:370-560`). |
| System Control | Correct local device | FAILED | Local host automation tools (`computer_control.py`, browser_control native ops) with no device-user binding. |
| Screenshots | Per-user storage | PARTIALLY VERIFIED | Playwright MCP screenshots per-user (`playwright_mcp_tool.py`, `core/mcp_client.py`). No unified per-user screenshot model for native/desktop screenshots. |
| Files | Per-user access | PARTIALLY VERIFIED / FAILING MIXED | Chat uploads scoped and checked (`session_adapter.py:1416-1510`, `api_router.py:395-405`). `file_controller` exposes host home directories without user scoping (`file_controller.py:122-355`). |
| MCP | Per-user credentials and sessions | PARTIALLY VERIFIED | Per-user Playwright MCP client cache and dirs (`core/mcp_client.py`); MCP config/credentials tables are per-user (`security/database.py:505-545`). No live multi-user MCP concurrency test run. |
| WebSocket | Per-user connections | PARTIALLY VERIFIED | v1 WS binds authenticated session and EventBus filters by user/role (`api_router.py:495-545`, `session_adapter.py:99-205`). Legacy `/ws` exists separately (`dashboard/server.py:1067-1125`). |
| Tasks | Per-user execution context | PARTIALLY VERIFIED | Task rows include `owner_user_id` and filtering exists (`session_adapter.py:257-299,1171-1225`). End-to-end isolation not runtime-tested. |
| Memory | Per-user data | PARTIALLY VERIFIED | Memory entries CRUD supports `owner_user_id` (`memory/memory_manager.py:528-640`); chat uploads/memory routes use session user. Legacy JSON memory mirror exists for single-user mode. |
| Approvals | Per-user permissions | PARTIALLY VERIFIED | Approval requests store owner (`session_adapter.py:1531-1568`, `security/database.py` approval tables/logic). Confirm bridge is process-local context. No concurrent web-user approval test run. |
| Logs | No cross-user sensitive data | NOT VERIFIED | Audit/event logging exists, but no comprehensive log redaction/isolation audit performed; some logs print operational details. |

**Concurrency/global-state observations (evidence):**
- Background music globals/shared process (`actions/background_music.py:23-33`).
- Browser control global `_registry` and active browser state (`actions/browser_control.py:2248-2466`) with owner support available but not used by entrypoint.
- Playwright MCP client cache is per-user keyed (`core/mcp_client.py:410-507`) — positive.
- Dashboard terminal sessions stored in-memory by username only (`session_adapter.py:2294-2365`) — weak for multi-user identity if usernames collide/rename; not ID-scoped.

## 8. Clean Windows PC Compatibility

### Dependency inventory (evidence-based)

| Dependency / Requirement | Evidence | Classification | Notes |
|---|---|---|---|
| Python runtime | `start_riya.py`, `main.py`, requirements files, Dockerfile uses Python 3.12 | Required (backend/desktop) | Version not pinned for Windows installer; local machine shows Python 3.13.17. |
| Python packages (desktop) | `requirements.txt` (PyQt6, sounddevice, numpy, playwright, pyautogui, pywinauto etc.) | Required for full desktop | Heavy; some optional but imported by features. |
| Python packages (server) | `requirements-server.txt` | Required on backend/server | Missing media/browser OS deps. |
| Node.js / npm / npx | `mcp/playwright/package.json` (`@playwright/mcp 0.0.88`), `core/mcp_client.py` checks `node` | Required for Playwright MCP | Present on dev machine (node v26.15.0, npm found). |
| Playwright MCP npm install | `mcp/playwright/node_modules` exists in workspace; client expects `mcp/playwright/node_modules/@playwright/mcp/cli.js` | Required (currently local folder) | Not clean-PC verified; no install step in setup/start scripts. |
| Playwright browser binaries (Chromium) | MCP launches `--browser chromium`; no install script found | Required for Playwright MCP visible/headless browser | `is_playwright_mcp_installed()` does not verify browser binaries. |
| FFmpeg/FFplay | `background_music.py` uses `ffplay`; `youtube_video.py` checks ffplay for background mode | Required for background music/audio mode | Found on dev machine in user AppData/WinGet; not bundled. |
| yt-dlp (Python package) | `background_music.py` imports/executes `yt_dlp` | Required for music/video background stream resolution | Not listed in requirements files. |
| Google Chrome/Edge/Firefox (optional/system) | `browser_control.py` can launch persistent contexts and CDP attach | Optional/feature-dependent | Needed for legacy browser_control real-browser modes/visible UX. |
| Windows GUI session | visible browser/screenshot viewer/system control | Required for local desktop/visible control features | Headless/server cannot satisfy visible local control. |
| PyWinAuto/UIAutomation/pyautogui/pywin32 | `computer_control.py` imports | Required for Windows system control | Windows-only; permissions/UAC/foreground focus constraints. |
| Audio devices/drivers | `main.py` uses sounddevice; music playback via ffplay | Required for local audio features | Server playback cannot reach website user speakers. |
| VC++/Win32 runtime dependencies | not explicitly documented; PyQt6/pywin32 commonly need them | NOT VERIFIED / potentially required | No installer evidence found. |

### Clean Windows PC readiness (feature-specific)

| Feature | Can new user run without manual dev setup? | Status | Why |
|---|---|---|---|
| Background Music | No (not proven) | NOT VERIFIED / LIKELY FAIL | Needs Python env + yt-dlp + FFplay PATH + network/YouTube access. |
| Video Playback (foreground browser) | No (not proven) | NOT VERIFIED / LIKELY FAIL | Needs browser automation deps/binaries; mode behavior differs by environment. |
| Video Playback (background) | No | LIKELY FAIL | Same as music (ffplay+yt-dlp). |
| Playwright MCP browsing | No | LIKELY FAIL | Needs Node/npm + MCP package + Playwright browser install. |
| Visible browser via Playwright MCP | No on headless/server; conditional on desktop | PARTIALLY VERIFIED | Explicit desktop-availability gate exists. |
| System control | Desktop-local only, risky | FAIL for website multi-user | Host-local control architecture; no per-user device agent. |
| Screenshots (Playwright) | Conditional | PARTIALLY VERIFIED | Needs working Playwright MCP; open-viewer requires desktop. |
| Screenshots/File open (native) | Desktop-local only | PARTIALLY VERIFIED | Works only on local machine context; not safe for shared web users. |

## 9. Website vs Windows Desktop Feature Matrix

| Feature | Developer PC | Website | Windows Desktop | Clean PC | Multi-user |
|---|---|---|---|---|---|
| Background Music | VERIFIED (code+local ffplay/ffmpeg/node/python presence on this machine) | BLOCKED/UNSAFE (would run on server host, no browser audio delivery) | PARTIALLY VERIFIED (local runtime path exists) | NOT VERIFIED (missing bundling) | FAILED (global process/state) |
| Video Playback | PARTIALLY VERIFIED (code paths exist) | BLOCKED/UNSAFE (host browser/host audio) | PARTIALLY VERIFIED | NOT VERIFIED | FAILED / PARTIAL (shared globals/browser control path) |
| Web Browsing (Playwright MCP) | PARTIALLY VERIFIED (node+pkg present) | PARTIALLY VERIFIED (API/tool exists, per-user dirs) | PARTIALLY VERIFIED | NOT VERIFIED (browser binaries/npm install not proven) | PARTIALLY VERIFIED (MCP layer) / FAILED (legacy browser_control) |
| Visible Browser | PARTIALLY VERIFIED (desktop gate exists) | BLOCKED on headless server (explicitly) | PARTIALLY VERIFIED | NOT VERIFIED | PARTIALLY VERIFIED (per-user MCP session) |
| Headless Browser | PARTIALLY VERIFIED | PARTIALLY VERIFIED (server-side) | PARTIALLY VERIFIED | NOT VERIFIED | PARTIALLY VERIFIED (MCP layer) |
| Screenshot Capture (Playwright) | PARTIALLY VERIFIED | PARTIALLY VERIFIED (saved server-side per-user) | PARTIALLY VERIFIED | NOT VERIFIED | PARTIALLY VERIFIED |
| Screenshot Display/Open | PARTIALLY VERIFIED | FAILED/BLOCKED for remote user desktop (opens on server/host) | PARTIALLY VERIFIED | NOT VERIFIED | FAILED for shared host |
| File Explorer / file open | PARTIALLY VERIFIED | FAILED/UNSAFE (host file system access/open) | PARTIALLY VERIFIED | NOT VERIFIED | FAILED |
| System Control | PARTIALLY VERIFIED (code present) | FAILED/UNSAFE (would control host) | PARTIALLY VERIFIED (local only) | NOT VERIFIED | FAILED |

**Legend:** VERIFIED = direct evidence observed in this audit context; PARTIALLY VERIFIED = code/structure exists but not end-to-end validated in target scenario; NOT VERIFIED = no safe/runtime proof; BLOCKED = cannot be safely/meaningfully supported by current architecture; FAILED = evidence indicates incorrect/unsafe behavior.

## 10. Production Architecture Recommendation (Preserve working features)

### Recommended target architecture

1. **Split "control plane" from "device plane" (P0)**
   - Keep central FastAPI + React for auth, chat, memory, approvals, audit, task orchestration.
   - Introduce a **local RIYA Device Agent** (Windows service/tray app) for system-control, local file operations, local screenshot open, local media playback on user machine.
   - Website must never execute desktop-control actions on server host; it should enqueue signed commands to the authenticated user's registered device agent.

2. **Keep Playwright MCP, but harden it as the browser backend (P1)**
   - Use Playwright MCP as the canonical browser automation path for server-side/headless browser tasks.
   - Deprecate or refactor `actions/browser_control.py` entrypoint to require `owner_user_id` and route through per-user sessions only (or wrap MCP).
   - Keep per-user profile/artifact dirs (`memory/browser_profiles/u_<id>`, `memory/browser_artifacts/u_<id>`).

3. **Media architecture (P1)**
   - **Website:** stream audio/video via browser/player UI using authenticated media URLs (or client-side YouTube embed/player) — not FFplay on server.
   - **Windows Desktop:** keep local FFplay/yt-dlp path as optional local-engine mode, but make it per-user-session scoped and explicitly "local device only".
   - Preserve current music implementation behavior for desktop single-user mode behind feature flag/runtime mode.

4. **Identity/authorization propagation (P0/P1)**
   - Propagate authenticated `owner_user_id` into action execution context for every tool call (ActionRegistry/adapter bridge).
   - Deny host-local actions in multi-user server mode unless target is an owned registered device agent.

5. **Packaging/deployment (P1/P2)**
   - Bundle or bootstrap: Python runtime, FFmpeg, Node runtime (if MCP required), Playwright browser binaries, and app dependencies.
   - Provide installer preflight checks and a diagnostics screen (green/red for ffplay, node, playwright browser, desktop permissions).

## 11. Critical Blockers (P0/P1/P2)

### P0-01 — Host-local system control exposed to shared runtime architecture
- **Component:** `actions/computer_control.py`, `actions/file_controller.py` (open/desktop), `core/action_loader.py`, `dashboard/integration/session_adapter.py`
- **What is wrong:** System/file/desktop actions execute in-process on the host OS; no per-user device binding or remote-device routing.
- **Why it matters:** A website user could control the server/developer machine or access host files.
- **Evidence:** `computer_control.py` uses PyAutoGUI/PyWinAuto/UIA locally; `action_loader.run()` invokes handlers directly; no owner/device routing in registry.
- **Recommended fix:** Gate these actions to `desktop-local` mode or authenticated device-agent target; deny in multi-user web/server mode.
- **Expected result:** Web users cannot trigger local OS actions on server host.

### P0-02 — Legacy browser_control is not user-scoped at entrypoint
- **Component:** `actions/browser_control.py:2384-2448`, `2271-2364`
- **What is wrong:** Registry supports `owner_user_id`, but `browser_control()` never passes it.
- **Why it matters:** Shared sessions/profile leakage across users; wrong-user browser automation.
- **Evidence:** `sess = _registry.get(browser_name=browser, cdp_url=cdp_url, headless=headless)` (no owner_user_id).
- **Recommended fix:** Add `owner_user_id` param (from verified context) and require it in multi-user mode; include owner in session key everywhere.
- **Expected result:** Each user gets isolated browser session/profile.

### P0-03 — Shared global music playback state/process
- **Component:** `actions/background_music.py:23-33,258-320,506-585`
- **What is wrong:** Single global process/title/lock/worker for playback.
- **Why it matters:** One user's play/stop/next affects all users; no tenant isolation.
- **Evidence:** module globals and `_stop_current_playback()` kills current process globally.
- **Recommended fix:** Per-user playback manager keyed by owner/device session; or disable server-side playback in web multi-user mode.
- **Expected result:** Independent playback control per user/device.

### P1-01 — Playwright MCP clean-PC dependency gap
- **Component:** `core/mcp_client.py:427-507`, `mcp/playwright/package.json`, `Dockerfile`
- **What is wrong:** Runtime assumes Node + local MCP CLI + Chromium browser binaries.
- **Why it matters:** New users/clean installs will fail "Playwright not installed / cannot launch".
- **Evidence:** node/cli checks only; no browser binary install check; Dockerfile doesn't install Node/Playwright browsers.
- **Recommended fix:** Installer/bootstrap step: install Node (or bundle), `npm ci` in `mcp/playwright`, `npx playwright install chromium`; add health preflight.
- **Expected result:** One-click/automatic setup for browser automation.

### P1-02 — FFplay/yt-dlp not packaged or declared consistently
- **Component:** `actions/background_music.py`, `actions/youtube_video.py`, `requirements.txt`, `requirements-server.txt`, `Dockerfile`
- **What is wrong:** ffplay/yt-dlp required at runtime but not consistently declared/bundled.
- **Why it matters:** Music/video fails on clean PCs.
- **Evidence:** runtime checks `shutil.which("ffplay")` and imports `yt_dlp`; no yt-dlp in requirements files.
- **Recommended fix:** Add explicit dependency packaging (ffmpeg binaries + yt-dlp package) and startup diagnostics.
- **Expected result:** Predictable install and clear degraded-mode messaging.

### P1-03 — Legacy `/ws` and legacy upload/list endpoints are less tenant-scoped
- **Component:** `dashboard/server.py:1018-1125`
- **What is wrong:** legacy WS broadcasts to global clients and legacy uploads list/download are not per-user partitioned like v1 endpoints.
- **Why it matters:** Potential cross-user data leakage/confusion if legacy endpoints are used.
- **Evidence:** global `self._clients` broadcast; uploads stored/listed from shared `_uploads_dir`.
- **Recommended fix:** Disable legacy endpoints in multi-user mode or align them with v1 auth + owner scoping.
- **Expected result:** Single secure API surface.

### P1-04 — Terminal sessions are in-memory and username-scoped (not user_id-scoped)
- **Component:** `dashboard/integration/session_adapter.py:2294-2365`
- **What is wrong:** terminal session ownership keyed by username only, in-memory.
- **Why it matters:** weaker identity binding, no persistence/restart safety, potential edge-case collisions.
- **Evidence:** `owner_username` checks only; no `owner_user_id`.
- **Recommended fix:** key by `owner_user_id`, persist metadata/audit, enforce same RBAC+CSRF.
- **Expected result:** Stronger tenant isolation and auditability.

### P2-01 — Desktop-only behaviors exposed as generic tools
- **Component:** `actions/file_controller.py`, `actions/screen_processor.py`, `actions/browser_control.py` open_native/screenshot paths
- **What is wrong:** Tools assume local desktop environment (Desktop/Downloads/open file explorer/camera on host).
- **Why it matters:** confusing/broken behavior for website users; unsafe on shared hosts.
- **Evidence:** `Path.home()/Desktop` defaults and `os.startfile`/`xdg-open`; camera capture reads local hardware.
- **Recommended fix:** capability-gate by runtime mode (desktop-local vs web-server) and return explicit unsupported status.
- **Expected result:** Honest behavior per platform.

## 12. Music Dependency and Playback Analysis

| Aspect | Evidence | Assessment |
|---|---|---|
| Resolution/download behavior | yt-dlp used with `skip_download` / URL resolution; FFplay streams URL | VERIFIED (no intentional local media download in code) |
| Player | FFplay subprocess (`shutil.which('ffplay')`) | VERIFIED |
| Process control | global `_CURRENT_PROCESS`; stop/next kills process | VERIFIED |
| Isolation | no owner/user parameter; globals shared | FAILED for multi-user |
| Execution location | local process running action | Server-host local execution (not end-user browser) |
| Clean PC deps | ffplay binary + yt-dlp + Python + network | NOT BUNDLED / NOT VERIFIED |
| Browser audio fallback | none in `background_music.py`; web fallback exists only via different YouTube/browser flow | PARTIAL |

## 13. Video Dependency and Playback Analysis

| Aspect | Evidence | Assessment |
|---|---|---|
| Foreground mode | `_navigate_existing_browser_tab` -> `browser_control` goto + play + ad skip + media state polling | VERIFIED in code |
| Background mode | delegates to `play_background_music` (ffplay/yt-dlp) | VERIFIED in code |
| Browser dependency | Playwright/managed browser or native open fallback | PARTIAL |
| Ad-skip mechanism | PyAutoGUI click/keypress and DOM attempts | Desktop-only/fragile |
| Multi-user isolation | no owner context passed into browser_control calls | FAILED / RISK |
| Clean PC deps | browser + playwright + ffplay/yt-dlp depending on mode | NOT VERIFIED |
| Website suitability | server-side browser/audio unless redesigned | BLOCKED for true end-user playback |

## 14. Playwright/MCP Analysis

| Aspect | Evidence | Assessment |
|---|---|---|
| MCP client | `core/mcp_client.py` stdio JSON-RPC client with timeout and cleanup | VERIFIED |
| Per-user MCP sessions | client cache keyed by `u_{owner_user_id}`; multi-user mode requires owner | VERIFIED |
| Per-user profiles/artifacts | `memory/browser_profiles/u_<id>`, `memory/browser_artifacts/u_<id>` | VERIFIED |
| Security controls | URL validation blocks localhost/private/metadata (configurable localhost), path confinement, symlink rejection, tool schema validation | VERIFIED in code |
| Visible/headless handling | explicit desktop-availability check; can switch modes by recreating client | VERIFIED |
| Tooling deps | Node required; CLI path under `mcp/playwright/node_modules/@playwright/mcp/cli.js` | VERIFIED |
| Browser binary verification | not checked explicitly | GAP |
| Concurrency test (2 users) | not executed | NOT VERIFIED |
| Legacy browser_control | owner-aware registry exists but entrypoint not owner-aware | CRITICAL GAP |

## 15. System-Control Security Analysis

| Aspect | Evidence | Assessment |
|---|---|---|
| Local control capability | `computer_control.py` uses PyAutoGUI, PyWinAuto, Win32/UIA, subprocess | VERIFIED |
| Runs on host machine | in-process action handlers | VERIFIED (architectural) |
| Per-user device targeting | no device registry/routing in inspected action path | MISSING |
| Website-to-local-device secure channel | not found; web API executes server-side tool handlers | MISSING |
| Consent/approval | permission manager + confirm bridge exist | PARTIAL (insufficient for wrong-machine risk) |
| Multi-user safety | unsafe in shared server mode | FAILED |
| Safe validation performed | no real system-control actions executed | COMPLIANT WITH AUDIT RULES |

**Conclusion:** System-control features are **desktop-local only** until a device-authenticated local agent architecture is implemented.

## 16. Screenshot and File Isolation Analysis

| Area | Evidence | Assessment |
|---|---|---|
| Playwright screenshots | per-user artifact dir, filename validation, image magic validation, viewer open only for same-user path | GOOD foundation |
| Open last screenshot | searches only user artifact dir | GOOD |
| Chat uploads | per-user upload dir and DB ownership checks | GOOD |
| File listing (`/api/v1/files`) | admin-only, confined to BASE_DIR | PARTIAL (admin scope OK, not user workspace model) |
| `file_controller` | opens/searches Desktop/Downloads/Documents/Home on host | NOT multi-user safe |
| Legacy `/uploads` | shared upload dir and global listing/download by token only | RISKY legacy surface |

## 17. Clean Windows PC Dependency Inventory

### Required for end users (target state)
- RIYA desktop installer package (missing/unknown)
- Python runtime (embedded or system) for desktop mode
- Node.js runtime (if Playwright MCP retained client-side/server-side as-is)
- Playwright browser binaries (Chromium)
- FFmpeg/FFplay
- yt-dlp
- Supported browser (Chrome/Edge/Firefox)
- Windows permissions (microphone/camera/accessibility as needed)

### Current classification (observed)
- **Bundled in repo/workspace:** `mcp/playwright/node_modules` present in workspace (dev artifact), Python source, frontend source.
- **Automatically installed by installer:** NOT VERIFIED. `setup.py` installs Python deps and runs `playwright install chromium firefox` (Python Playwright package browsers) but does not install Node/FFmpeg/yt-dlp or package the app.
- **Must be installed manually (current reality):** likely Node/npm (if missing), Playwright browser binaries for MCP (separate from Python Playwright), FFmpeg/FFplay, yt-dlp, Python deps; desktop runtime setup.
- **Backend-only (recommended):** FastAPI server, DB, API orchestration.
- **Dev-only:** Vite dev server, pytest/dev tooling, source build tools.

## 18. Website vs Desktop Compatibility Matrix (Execution Readiness)

| Feature | Website (current) | Windows Desktop (current) | Required architecture for production |
|---|---|---|---|
| Background Music | Server-side FFplay only (wrong target) | Local FFplay possible | Web: browser audio/player; Desktop: local per-user engine |
| Video Playback | Server-side browser/audio possible (wrong target) | Local browser/player possible | Web: embedded/browser playback; Desktop: local player/browser |
| Web Browsing / Playwright | Possible for server-side automation with strong MCP path | Possible | Keep MCP server-side per-user; isolate legacy browser_control |
| System Control | Unsafe | Correct only on local machine | Device-agent only, user-approved, device-bound |
| Screenshots | Capture/store per-user OK; opening on host not OK | OK local | Web: view/download in UI; Desktop: local open allowed |
| File Operations | Host-path tools unsafe | Local only | Per-user sandbox + explicit device-local agent ops |

## 19. Existing Test Results (Observed in this audit)

| Test / Check | Result | Notes |
|---|---|---|
| Project structure discovery | PASS | Root and key components identified. |
| Static inspection of 4 requested feature areas | PASS | Relevant files inspected with line evidence. |
| Dependency presence spot-check (`ffplay/ffmpeg/node/npm/npx/python`) | PARTIAL PASS | All found on this developer machine; not clean-PC proof. |
| Multi-user runtime concurrency test (2+ users) | NOT RUN | Read-only audit; no safe live concurrent test harness executed. |
| Clean Windows PC install test | NOT RUN | No clean VM/image execution performed. |
| Website end-to-end feature test | NOT RUN | No running web session exercised. |
| Desktop end-to-end feature test | NOT RUN | Would require launching runtime and interacting with system. |
| Destructive/system-control action tests | NOT RUN (intentional) | Prohibited by audit rules. |
| Existing tests reviewed (`tests/test_browser_control.py`, `tests/test_playwright_mcp.py`) | NOT VERIFIED | Files not found at those paths during this audit. |

## 20. Missing Test Coverage

1. Two authenticated web users simultaneously triggering Playwright MCP browse/screenshot (session/file isolation proof).
2. Two users triggering music/video commands concurrently (prove no cross-control / no shared process).
3. Clean Windows VM install with no Python/Node/FFmpeg preinstalled (installer validation).
4. Website user requesting system-control action -> must be denied or routed to owned device agent only.
5. Desktop user local system-control action with permission prompts and audit trail.
6. Browser profile isolation verification (cookies/storage state) across users.
7. Legacy `/ws` and legacy `/uploads` security tests (cross-user access attempts).
8. Playwright browser binary presence check (`playwright install chromium`) and failure-mode UX.
9. Screenshot open behavior on headless server vs desktop session (no false success).
10. File controller sandbox escape tests (symlink/path traversal/UNC) in web multi-user context.

## 21. Recommended Production Architecture (Decision)

**Adopt a hybrid architecture (recommended):**
- **Central server (web):** auth, RBAC, chat, memory, task/event bus, approvals, audit, per-user metadata, server-safe MCP browsing jobs.
- **Local Windows device agent (per user PC):** system control, local file explorer/open, local screenshot viewing/opening, local media playback on that device.
- **Strict rule:** website backend never executes local Windows control on server host for a remote user.

This preserves existing desktop-local capabilities while making web multi-user safe.

## 22. Phased Implementation Roadmap (Recommendations Only — DO NOT EXECUTE)

### Phase 1: P0 security and user isolation
- Disable/deny host-local system-control/file-open/screen-control tools in multi-user web mode.
- Add owner/device context propagation to all action executions.
- Fix `browser_control` entrypoint to require/pass `owner_user_id`; remove unsafe shared-profile fallback in multi-user mode.
- Disable or harden legacy `/ws` and legacy upload endpoints.

### Phase 2: Local device agent and system-control architecture
- Build Windows device-agent with device registration, per-user binding, mutual auth, and command allowlist.
- Route system-control/screenshot-open/file-open to device agent only after user approval.

### Phase 3: Music and video multi-user compatibility
- Introduce per-user playback sessions (or web playback service) and remove global process state.
- Separate "server-side media processing" from "play on user's device/browser".
- Add dependency checks and graceful capability reporting.

### Phase 4: Browser/MCP multi-user compatibility
- Standardize on Playwright MCP per-user sessions; deprecate legacy browser_control paths.
- Add concurrency tests for 2+ users (profiles, cookies, artifacts, tabs).

### Phase 5: Installer and dependency packaging
- Package FFmpeg/FFplay, yt-dlp, Node (if needed), Playwright browsers, Python runtime/deps.
- Add preflight diagnostics and repair/bootstrap scripts.

### Phase 6: Clean-PC, concurrent-user and production validation
- Clean Windows VM tests, web+desktop E2E tests, concurrency/load tests, security regression tests.

## 23. Files Inspected (primary evidence)

- `main.py` (startup/runtime wiring, local desktop+live session)
- `start_riya.py` (launch modes, dev desktop/web)
- `dashboard/server.py` (FastAPI server, legacy ws/uploads, static serving)
- `dashboard/integration/api_router.py` (v1 auth/RBAC/CSRF/ws endpoints)
- `dashboard/integration/session_adapter.py` (event bus isolation, chat/tasks/uploads/terminal)
- `security/routes.py` (auth/session/csrf dependencies)
- `security/database.py` (user-scoped tables, encrypted credentials/MCP configs/uploads/approvals)
- `security/admin_auth.py` (auth/session model)
- `core/action_loader.py` (action discovery/execution path)
- `core/permission_manager.py` (risk gating model)
- `core/mcp_client.py` (stdio MCP client, Playwright per-user dirs/client)
- `core/plugin_loader.py` (plugin loading model)
- `core/gemini.py` / `core/llm_client.py` (key/provider handling patterns)
- `actions/background_music.py`
- `actions/youtube_video.py`
- `actions/browser_control.py`
- `actions/playwright_mcp_tool.py`
- `actions/computer_control.py`
- `actions/file_controller.py`
- `actions/screen_processor.py`
- `memory/memory_manager.py`
- `memory/config_manager.py`
- `src/App.tsx`, `src/api/client.ts`, `src/api/ws.ts`, `src/state/useRiyaDashboard.ts`
- `package.json`, `requirements.txt`, `requirements-server.txt`, `Dockerfile`, `docker-compose.yml`, `mcp/playwright/package.json`, `setup.py`

## 24. Evidence and Limitations

### Evidence collected (safe/read-only)
- Source inspection and static architecture tracing.
- Local dependency presence checks on developer machine (`ffplay`, `ffmpeg`, `node`, `npm`, `npx`, `python` found).
- Workspace artifact inspection (`memory/browser_profiles/u_1,u_9101`, `memory/browser_artifacts/u_1,u_2`, uploads present) supporting per-user directory design.

### Limitations
- No live end-to-end tests executed against running dashboard/desktop sessions.
- No clean Windows VM test performed.
- No two-user concurrent runtime test performed.
- No real system-control actions executed (by design).
- No network-isolated Playwright/YouTube runtime verification performed.
- Some files are very large (`main.py`, `browser_control.py`, `session_adapter.py`) and were audited by targeted inspection; unreviewed branches may contain additional issues.

## 25. Mandatory Review Passes

### Review Pass 1 — Completeness and Security (completed)
- **Inspected requested feature areas:** music, video, browser/Playwright MCP, system control, screenshots/files — YES.
- **Inspected backend/frontend/desktop:** YES (`dashboard/*`, `src/*`, `main.py`/`start_riya.py`).
- **Local vs server execution identified:** YES (explicitly called out per feature).
- **Machine-specific dependencies identified:** YES (FFplay/yt-dlp/Node/Playwright/PyQt/Win32).
- **Auth/isolation inspected:** YES (security routes/db, API router, WS, memory/uploads/tasks).
- **Hidden/global state checked:** YES (music globals, browser registry, terminal sessions).
- **Evidence-backed findings:** YES (file+line references).
- **Residual gap:** no live multi-user runtime proof; marked NOT VERIFIED.

### Review Pass 2 — User Goals and Regression Coverage (completed)
- **All 4 core features covered for website + desktop + clean PC + multi-user lens:** YES.
- **Recommendations preserve working architecture where possible:** YES (keep MCP per-user model; keep desktop-local mode; split device agent).
- **Background music implementation not modified:** YES (read-only audit).
- **No unrelated components changed:** YES.
- **Roadmap practical/phased:** YES.
- **Unverified assumptions clearly labeled:** YES.

## 26. Final Quality Score

- **Audit completeness:** 8/10 (all requested areas inspected statically; no live E2E/concurrency/clean-PC runs)
- **Evidence quality:** 8/10 (concrete file/line evidence; some runtime claims remain unverified)
- **Multi-user security coverage:** 8/10 (major isolation boundaries analyzed; no penetration-style runtime validation)
- **Website/Desktop compatibility coverage:** 9/10 (both surfaces mapped with explicit mode limitations)
- **Dependency audit coverage:** 8/10 (key runtime deps identified; installer/packaging artifacts incomplete)
- **Overall audit quality:** 8/10

**No 10/10 scores awarded** because live clean-PC and concurrent multi-user runtime validations were not executed.