# BOSS + RIYA — Phase 1: Full Feature Audit and Integration Plan

> **Audit Scope Notice:** Phase 1 is **audit and planning only**. No production code, working features, or live data were modified. No deployments were performed. Secrets (`config/api_keys.json`, `.env`, tokens, keys) were not read or printed. End-to-end BOSS ↔ RIYA integration has **not** been implemented or E2E-tested yet.

---

## 1. Verified Project Locations

| Project | Location Inspected | Runtime / Snapshot | Notes |
|---|---|---|---|
| **RIYA (Assistant & Multi-Agent Core)** | `e:\combain with boss\Nova newww AOI COMB\Nova newww AOI Boss Com` | Python `3.13.17`, Node `v26.15.0` | Full FastAPI `/api/v1/*` backend, React 19/Vite 8 `dist/` built, `memory/security.db` (25 tables), `indian-market-mcp/.venv` present, `mcp/playwright` (`@playwright/mcp` `0.0.88`) installed, `vendor/openclaw-agents/dist/` **missing**. |
| **BOSS (Finowise CRM)** | Uploaded `finowise-boss-test-6025091.zip` (5,255,147 bytes), extracted read-only to scratch: `C:\Users\ACER\.gemini\antigravity\brain\7d7097ca-af55-4a99-af6b-f23adbc4cd55\scratch\boss_extract\finowise-boss-test-6025091` | Node `>=22.13` (`server.js`), Python 3 stdlib (`ria_engine/server.py`) | Test-repo snapshot (`finowise-boss-test-6025091`, 470 files). External live DB (`data.json` / MySQL), `users.db`, `chat.db`, `connections.json`, `sops-pdf/` runtime data, `trendlyne-sheet.json`, `macro-sheet.json`, and `value-matrix.json` are **not** inside the code archive (expected: kept outside git on server). |

**Missing / Not Available in This Audit:**
- Live BOSS runtime (`data.json` / MySQL instance, `users.db`, `chat.db`, SMTP/LiveKit/TURN credentials, actual `sops-pdf/*.pdf` files — all 108 SOP metadata records exist in `sop-registry.json`, PDF binaries live outside git).
- Live Gemini API key validation (keys were intentionally not inspected or sent over the network).
- Built OpenClaw runtime (`vendor/openclaw-agents/dist/` does not exist).
- Real Windows Device Agent end-to-end execution (no devices registered in `user_devices`: 0 rows; several local actions in `device_agent/riya_device_agent.py` are stubs).

---

## 2. BOSS and RIYA Architecture

### 2.1 BOSS (Main Business Application — Remains Primary)
- **Server:** `server.js` (7,967 lines, Express `^5.2.1`, only 3 npm deps: `express`, `mysql2`, `web-push`, zero native builds). Serves single-file SPA `public/index.html` (7.3 MB, 105,694 lines) with build-gate headers (`X-CRM-Build`, `X-CRM-Stamped`).
- **Auth & Sessions:** SQLite `users.db` (`node:sqlite`, `scrypt` password hashes, email-based 6-digit OTP 2FA, `finowise_session` HMAC-signed HttpOnly cookie, 7-day TTL, IP rate limiter). Optional shared `CRM_API_KEY`.
- **Dual Storage:** In-memory `store` object persisted either to atomic JSON (`data.json`) or MySQL (`CRM_STORAGE=mysql`, `db/schema.js` ~65+ `c_*` tables with generated indexed columns, `db/persist.js` off-thread diff worker, `db/repo.js` optimistic concurrency).
- **Separate SQLite DBs:**
  - `chat.db` — Employee chat (`chat.js`, 25 routes under `/api/chat/*`, SSE `/api/chat/stream`) + WebRTC/LiveKit calls & meetings (`calls.js`, 18 routes under `/api/chat/calls*` & `/api/chat/meetings*`). **Must remain untouched by RIYA.**
  - `ria-engine.sqlite` — Python `ria_engine/server.py` (stdlib `ThreadingHTTPServer`, `127.0.0.1:8765`, `X-Ria-Engine-Token`) storing `portfolios`, `analyses`, and `recommendations`.
- **Existing AI Chatbot Layer in BOSS:**
  - `public/index.html` (`ai` state object, line 66573 — **in-memory only, no persistent server chat history**).
  - `POST /api/ai/chat` (`server.js:5182`) → routes to `bossai` / `claude` / `gemini` (privacy-gated via `aiPrivacyState`, PII-scrubbed via `aiScrubPii`, 6s/9s budgets) → falls back to `ria-builtin.js` + `ria-knowledge.js` + `ria-fund-basket.json` + `public/book-aum.js`.
  - `POST /api/ria/engine/*` (`server.js:4708-5169`) → relays authorized records to Python `ria_engine/server.py` for portfolio analysis, model portfolios, rebalancing, book reports, 14-section family financial plans, stock/fund research, and macro insights.
- **Real-Time & Scheduled:** SSE `/api/events`, catch-up `/api/changes?since=N`, 30s `reminderTick` (attendance, DWT, insurance renewals, DJT emails via raw TCP/TLS SMTP + Web Push).

### 2.2 RIYA (AI Intelligence Assistant — Replaces Only BOSS Chatbot Intelligence)
- **Server:** `dashboard/server.py` (1,164 lines, FastAPI) mounting `security.routes.router` (32 auth/security routes) and `dashboard/integration/api_router.py` (`/api/v1/*`, 1,007 lines, RBAC + CSRF + WS `/api/v1/ws`).
- **Unified Runtime Adapter:** `dashboard/integration/session_adapter.py` (`IntegrationAdapter`, 2,724 lines) orchestrates `send_chat_message()` with:
  1. Session-scoped approval interception before any LLM call.
  2. Deterministic routing for local screenshots / visible browser (`playwright_mcp`) and honest personal portfolio checks (`portfolio_check`).
  3. Primary Gemini REST tool-calling (`core/gemini.py:call_with_tools`, max 5 rounds, 25s timeout) enriched with `proactive_research`, `system_inventory`, per-user SQLite memory, and attachments.
  4. Fallback to `IntelligenceEngine` (9-phase loop: Observe → Understand → 8-Type Memory → Plan → Select Agents & Tools → Execute/Recover → Verify → Reflect & Learn → Monitor) when Gemini fails (non-auth errors).
- **Registries (Single Source of Truth — Do Not Duplicate):**
  - `ActionRegistry` (`core/action_loader.py`): **42 action `TOOL` dicts** (47 `.py` files incl. 5 helper modules; plus 10 inline desktop core tools in `main.py`).
  - `PluginRegistry` (`core/plugin_loader.py`): **1 plugin** (`smart_notifications`).
  - `AgentOrchestrator` (`core/intelligence/agent_orchestrator.py`): **15 `AgentNode`s**.
  - `AgencySkillRegistry` (`core/intelligence/agency_skill_registry.py`): **283 Markdown skills** across 18 divisions (`vendor/agency-agents/divisions.json`).
  - `OpenClawCatalog` (`core/intelligence/openclaw_catalog.py`): **133 skills** + **180 plugin manifests** (`vendor/openclaw-agents`; `dist/` **not built**).
  - `native_skills` (`core/native_skills.py`): **133 DB rows** (101 `guidance`, 1 `script` [`skill-creator`], 31 `blocked_missing_binary`).
  - `StdioMCPClient` (`core/mcp_client.py`): `indian-market-mcp` (**25 tools**) and per-user `@playwright/mcp` (`0.0.88`, SSRF-proxied).
- **Persistence:** `memory/security.db` (SQLite WAL, 25 tables, Fernet-encrypted credentials/secrets using `config/master_security.key`). Multi-user isolated across `chat_sessions`, `chat_messages`, `chat_uploads`, `memory_entries`, `user_credentials`, `user_devices`, `user_mcp_configs`, `browser_profiles/u_<id>`, `browser_artifacts/u_<id>`, and `EventBus` WebSocket.

### 2.3 Target Integration Topology (Single Runtime, No Duplication)

```mermaid
flowchart LR
    Browser["BOSS Browser SPA\n(public/index.html)"]
    EmpChat["BOSS Employee Chat & Calls\n(chat.js + calls.js + chat.db + LiveKit)"]
    BossNode["BOSS Express Server\n(server.js + access.js)"]
    BossData[("BOSS Data\ndata.json / MySQL + users.db\n+ sop-registry.json / sops-pdf\n+ trendlyne / macro / value-matrix")]
    RiaEng["BOSS ria_engine\n(127.0.0.1:8765 + ria-engine.sqlite)\nDeterministic Advisory & Plans"]
    RiyaGW["RIYA FastAPI Gateway\n(127.0.0.1:8000 /api/v1/*)\nSingle AgentOrchestrator + Registries"]
    RiyaDB[("RIYA security.db\nChat History, 8-Type Memory,\nGoals, Approvals, Monitors")]
    MCP["MCP Servers (stdio)\nindian-market-mcp (25 tools)\n@playwright/mcp (per-user SSRF-proxied)"]
    DevAgent["Registered Windows Device Agent\n(device_agent/riya_device_agent.py)\nOutbound WS /api/v1/devices/ws"]

    Browser -->|"Session Cookie + API"| BossNode
    Browser -.->|"Unchanged!"| EmpChat
    BossNode --- BossData
    BossNode -->|"X-Ria-Engine-Token\nScoped Stores"| RiaEng
    BossNode -->|"Server-to-Server HMAC Bridge\n(user + role + scope + CSRF)"| RiyaGW
    RiyaGW --- RiyaDB
    RiyaGW --> MCP
    RiyaGW -->|"Read-only / Approved Business\nTool Callbacks (Scoped!)"| BossNode
    RiyaGW -->|"Business Analysis Tools"| RiaEng
    DevAgent -->|"Authenticated Outbound WS\n(Allowlisted Local Actions)"| RiyaGW
```

**Core Principle:** The browser **never** calls RIYA (`:8000`) or `ria_engine` (`:8765`) directly. BOSS `server.js` remains the single entry point, authenticates the user, enforces unified record-level permissions, and bridges ONLY the AI chatbot widget to RIYA.

---

## 3. Complete Feature Compatibility Matrix

### Direct Runtime Test Evidence Executed During This Audit
- **BOSS `ria_engine/tests`:** `python -m unittest discover -s ria_engine/tests -v` → **115/115 PASSED** (3.19s).
- **RIYA 12-file `pytest` subset:** `136 passed, 6 failed` (4m 40s):
  - **Passed completely (9 files):** `test_portfolio_intelligence.py`, `test_advanced_agent_capabilities.py`, `test_ssrf_proxy_and_device_agent.py`, `test_playwright_mcp_integration.py`, `test_false_success_and_approvals.py`, `test_multi_user_security.py`, `test_proactive_intelligence.py`, `test_dashboard_chat_history.py`, `test_start_riya_dev_banner.py`.
  - **6 failures observed (exact causes):**
    1. `test_native_skills_migration.py::test_status_tracks_binary_availability` — `bundled/gemini` DB row marked `active` while `missing=['gemini']`.
    2. `test_permission_manager.py::test_09_api_key_protection` — `file_controller.read_file` properly denied access (`"Access denied: ...api_keys.json"`), but test asserted substring `"Blocked"`.
    3. `test_permission_manager.py::test_12_audit_log_and_redaction` — `open_app` is now `HIGH RISK` and fails closed waiting for approval instead of auto-executing `permission_executed` (stale test expectation).
    4. `test_permission_manager.py::test_14_registry_cannot_bypass` — same reason: `open_app` refuses execution without confirmation UI.
    5. `test_policy_gate.py::test_openclaw_mutating_command_fails_closed_without_ui` — `openclaw_run` returned `"openclaw is not built yet"` (`vendor/openclaw-agents/dist/` absent).
    6. `test_policy_gate.py::test_openclaw_version_execution_and_audit` — audit log recorded `"ALLOWED"` instead of `"EXECUTED_READ_ONLY"`.

### Status Legend
- **VERIFIED** — directly tested and passed in this audit.
- **AVAILABLE** — real code exists; runtime not verified in this audit.
- **ADAPTATION REQUIRED** — code exists but needs wiring/changes for safe BOSS integration.
- **BLOCKED** — cannot run as-is due to missing build, stub, or external prerequisite.
- **NOT FOUND** — requested capability/endpoint does not exist in code.
- **NOT TESTED** — exists; requires live external keys/browser/device/OS not tested here.

### 3.1 Core RIYA Platform & Registered Features

| Feature | Current RIYA status | BOSS integration point | Required changes | Platform limits | Test needed |
|---|---|---|---|---|---|
| **Agent Gateway & Routing** (`dashboard/server.py`, `dashboard/integration/api_router.py`, `session_adapter.py:IntegrationAdapter.send_chat_message`, `agent_orchestrator.py:AgentOrchestrator`, `engine.py:IntelligenceEngine`, `intent_understanding.py`, `planning_engine.py`, `recovery_engine.py`, `verification_engine.py`, `conversation_manager.py`, `actions/self_introspection.py:system_inventory`) | **VERIFIED** (15 `AgentNode`s; multi-user, false-success, chat history, proactive & advanced capability unit suites passed) | Replace BOSS `POST /api/ai/chat` intelligence call in `server.js:5182` via new server-to-server proxy endpoint (keep `/api/ai/chat` contract backward-compatible) | Add trusted BOSS→RIYA identity assertion (HMAC-signed header with `boss_user_id`, `member_id`, `role`, `scope`); add BOSS business intents to `intent_understanding.py` & `AgentOrchestrator.select_best_tool()` | Runs on server; zero direct browser→RIYA access | E2E proxy test: BOSS login → chat → RIYA tool routing → BOSS response |
| **ActionRegistry** (`core/action_loader.py:discover_actions`, 42 `TOOL` dicts + 5 helper modules) | **AVAILABLE** (all 42 tools discovered; `actions/_manifest.json` has dangling `chrome_gpt.py` entry) | Expose BOSS business tools (`boss_portfolio`, `boss_followups`, `boss_financial_plan`, `boss_research`, `boss_sop_search`, `boss_create_task`, `boss_report`) via `ActionRegistry` | Clean dangling `chrome_gpt.py` in `actions/_manifest.json`; register new BOSS callback actions tagged with risk level (`READ_ONLY` vs `HIGH`/`APPROVE`); honor `RIYA_MULTI_USER_MODE=true` | Host-only tools blocked in web/multi-user mode (`_HOST_ONLY_TOOLS`) | Verify `system_inventory` lists all registered actions & blocks host-only tools |
| **PluginRegistry** (`core/plugin_loader.py:discover_plugins`, `plugins/smart_notifications.py`) | **AVAILABLE** (1 plugin registered; `plugins/_template.py` present) | Optional bridge to BOSS `notifications` / Web Push (`server.js`) | Keep `smart_notifications` read/advisory or forward events to BOSS notification store; gate via `PermissionManager` | Server-side only; no direct desktop toast for web users | Test plugin discovery & permission gating under BOSS context |
| **Skills & Agent Discovery — Agency** (`core/intelligence/agency_skill_registry.py:AgencySkillRegistry`, 283 skills across 18 divisions) | **AVAILABLE** (read-only Markdown catalog loaded from `vendor/agency-agents/divisions.json`) | Discoverable via `/api/v1/skills`, `/api/v1/agents/{id}/guidance`, and `system_inventory` | Surface read-only advisory/finance/research skills inside BOSS chatbot prompts; keep untrusted-guidance disclaimer | Read-only prompt guidance on server | Query "list available agents, skills and tools" through BOSS proxy |
| **Skills & Agent Discovery — OpenClaw Catalog** (`core/intelligence/openclaw_catalog.py:OpenClawCatalog`, 133 skills, 180 plugin manifests) | **AVAILABLE** (catalog discovery works read-only) | Read-only guidance search via `openclaw_skills` | No change for discovery; keep guidance labeled untrusted | Discovery works on server without OpenClaw build | Test `openclaw_skills` search via BOSS chat |
| **OpenClaw CLI Runtime** (`actions/openclaw_runtime.py:openclaw_run`, `vendor/openclaw-agents/`) | **BLOCKED** (`vendor/openclaw-agents/dist/` does not exist; 2 `test_policy_gate.py` tests failed) | Do **not** expose until built & audited | Build `vendor/openclaw-agents` (`pnpm install && pnpm build`) or set `OPENCLAW_HOME`; fix `"ALLOWED"` vs `"EXECUTED_READ_ONLY"` audit label mismatch | Requires Node `>=24.16`/`26.1+` & server-side PolicyGate plan approval | Re-run `test_policy_gate.py` after build |
| **Native Skills Migration** (`core/native_skills.py`, `actions/native_skills.py:native_knowledge`, `actions/native_skill_creator.py:native_skill_creator`, `skills/native/skill-creator`) | **ADAPTATION REQUIRED** (133 rows in `native_skills`: 101 `guidance`, 1 `script`, 31 `blocked_missing_binary`; 1 test failed on `bundled/gemini` status mismatch) | Use `native_knowledge` for skill lookup; gate `native_skill_creator` to Admin only | Fix binary availability check so `bundled/gemini` shows `blocked_missing_binary` when `gemini` CLI missing | `skill-creator` runs server-side only with `PolicyGate` approval | Re-run `test_native_skills_migration.py` |
| **Memory, Conversation History & Goals** (`memory/memory_manager.py`, `core/intelligence/context_and_memory.py:ContextAndMemoryEngine` 8-type memory + goals, `security/database.py`, `chat_sessions`/`chat_messages`/`chat_uploads`) | **VERIFIED** (`test_dashboard_chat_history.py`, `test_multi_user_security.py`, `test_advanced_agent_capabilities.py` passed) | Replaces BOSS's **in-memory-only** `ai.turns` (`public/index.html:66573`) with persistent per-user SQLite sessions | Map BOSS `user.id` deterministically to RIYA `owner_user_id`; wire "Continue previous conversation" & "Clear chat" (`aiClearTurns`) to `/api/v1/chat/sessions`; migrate optional BOSS `ai.activeClient` context as session metadata | Server-side SQLite (`security.db`); strictly isolated per user | Create session → refresh BOSS browser → continue conversation; verify User A cannot read User B's sessions |
| **Gemini & Model Fallback** (`core/gemini.py`, `core/llm_client.py`, `core/intelligence/model_router.py`) | **ADAPTATION REQUIRED** (code complete; **bug**: `call_with_tools` L991 passes `tier=used_model` to `call()`, re-adding `LIVE` rung to REST fallback; model name mismatch between `main.py` / `gemini.py` / `model_router.py`) | Primary LLM brain replacing BOSS's direct `claude`/`gemini`/`bossai` REST caller in `server.js` | Fix `call_with_tools` fallback ladder to exclude `LIVE`; unify model defaults across `gemini.py` & `model_router.py`; keep BOSS's `aiPrivacyState` gate + `aiScrubPii` scrubber active before outbound LLM calls; fall back to BOSS `ria-builtin.js` if RIYA + Gemini + local LLM are all unavailable | Requires valid `GEMINI_API_KEY` or running Ollama/OpenAI-compat server | Live API probe test + simulated 429/404/timeout fallback test + PII scrub check |
| **Indian Market MCP** (`core/mcp_client.py:get_indian_market_mcp_client`, `actions/indian_market_mcp_tool.py:indian_market_mcp`, `indian-market-mcp/` — **25 tools**) | **AVAILABLE** (`indian-market-mcp/.venv` exists; stdio client wired; live NSE/AMFI/Yahoo/AV network calls not run in audit) | Complement BOSS `ria_engine/research/` (which covers Trendlyne + quartiles + Yahoo + AMFI + mfapi + NSE FII/DII) with live batch quotes, options, market breadth, and Alpha Vantage financials | Keep BOSS `ria_engine` authoritative for firm's quartile sheet, fund basket, & Trendlyne scores; route general live market lookups to `indian_market_mcp` (strictly labelled as public market data with source + timestamp!) | Server-side stdio subprocess; NSE/Yahoo rate-limit & Alpha Vantage API key optional | Live smoke test calling `get_mf_nav`, `search_mf`, `get_nse_index_quote`, `get_yahoo_quote` |
| **Playwright MCP, Screenshots & Visible Browser Mode** (`core/mcp_client.py:get_playwright_mcp_client`, `mcp/playwright/playwright-mcp.config.json`, `actions/playwright_mcp_tool.py`, `actions/browser_control.py`, `actions/crm_browser_agent.py`) | **VERIFIED** (unit tests `test_playwright_mcp_integration.py` passed; `@playwright/mcp` `0.0.88` installed; **NOT TESTED** against live external URLs/CDP `:9222`) | Serve screenshots/PDFs via BOSS authenticated proxy forwarding `/api/v1/browser/artifacts/{filename}` | Add `playwright` to `requirements-server.txt` / Docker image if deploying headless Linux; keep `RIYA_PLAYWRIGHT_SSRF_PROXY=true` and `RIYA_PLAYWRIGHT_ALLOW_LOCALHOST=false` | **Headless server** generates screenshots/PDFs for the web UI; **visible browser** (`open_browser_visible`) requires local desktop or registered Windows Device Agent | E2E test: open safe HTTPS URL → capture screenshot → display inline in BOSS chat |
| **Web Research & Source Reporting** (`actions/web_search.py`, `actions/youtube_analysis.py`, `core/intelligence/proactive_research.py`) | **VERIFIED** (`test_proactive_intelligence.py` passed for monitor/context logic; **NOT TESTED** live DDG/YouTube scraping) | Research requests in BOSS chatbot beyond `ria_engine/research/` | Require source URLs + "As of" timestamps in answers; never transmit client names/PANs/mobiles to web search (mirror BOSS `server.js:5019` guard!) | Server-side outbound HTTPS; `ddgs` not listed in `requirements-server.txt` | Test search + source citations + confirm client PII never leaves server |
| **Web-to-API Adapter** (`actions/web_to_api.py`, `core/skills/web_api_adapter.py`) | **AVAILABLE** (SSRF-hardened headless Chromium extractor; not run in this audit) | Optional research/extraction helper | Add Playwright deps if enabled on Linux server; keep fail-closed SSRF guard | Headless server only | SSRF negative test (`127.0.0.1`, `169.254.169.254`, `file://`) + public URL extract |
| **Portfolio Intelligence** (`actions/portfolio_intelligence.py:portfolio_check`, `actions/mutual_fund_market.py`) | **VERIFIED** (`test_portfolio_intelligence.py` passed; strict no-fabrication invariant verified) | Register a **BOSS portfolio provider** via `register_portfolio_provider("boss_crm", ...)` calling scoped BOSS `ria_engine` `/client/analyze`! | Add `owner_user_id` + `client_id` context to provider signature (currently `fetcher(owner_user_id)` — adapt to pass `client_id` / active BOSS client!); keep `REQUIRED_NO_DATA_MESSAGE` when no client holdings exist; never substitute market indices | Server-side only; must enforce unified `access.js` scope before returning holdings | Test client with holdings, client without holdings (honest no-data), and unauthorized cross-RM client (403) |
| **File & Report Handling** (`actions/file_controller.py`, `actions/file_processor.py`, `actions/media_generator.py`) | **ADAPTATION REQUIRED** (code exists; `test_09_api_key_protection` failed on `"Access denied"` vs `"Blocked"` string mismatch; `RIYA_ALLOW_PYTHON_EXEC=false` in prod) | Connect to BOSS `review-report.js` (`.xlsx` JSZip), `riaPlanPdf()` (client-side PDF), and chat file uploads (`/api/v1/chat/upload`, 15 MB limit) | Confine `file_controller` & `file_processor` to per-user upload/artifact dirs in multi-user mode; keep `RIYA_ALLOW_PYTHON_EXEC=false`; optionally add server-side PDF/XLSX export helper later | Server sandbox only; never exposes server repo or `config/` files | Upload PDF/XLSX statement in BOSS chat → parse summary → reject path traversal |
| **Background Music & Video Playback** (`actions/background_music.py:play_background_music`, `actions/youtube_video.py:youtube_video`) | **ADAPTATION REQUIRED** (per-user session tracking + `_client_mode` guard exist; requires `yt-dlp`, `ffplay`/ffmpeg; **NOT TESTED** live audio/video) | Optional link/embed response in BOSS web UI; local playback **only** via desktop app or registered Windows Device Agent (once stub fixed) | Never spawn `ffplay` on the central BOSS server for web users; return playable URL/metadata or dispatch to user's Windows Device Agent | **Web browser** cannot run local `ffplay`; requires client-side player or Device Agent | Verify web request never plays audio on server host |
| **Registered Windows Device Agent** (`core/device_agent.py:DeviceAgentManager`, `device_agent/riya_device_agent.py`, `core/ssrf_proxy.py`) | **ADAPTATION REQUIRED / PARTIALLY BLOCKED** (`test_ssrf_proxy_and_device_agent.py` **VERIFIED**; `user_devices` = 0 rows; **critical caveat**: `LocalActionExecutor.execute()` stubs `media.*`, `video.*`, `browser.open_visible`, `system.volume`, `system.brightness`, `system.sleep_display` with fake `ACK`!) | Optional "Connected Devices" section in BOSS Settings/AI drawer proxied to `/api/v1/devices/*` | Implement real OS handlers in `riya_device_agent.py` (or honestly return `NOT_IMPLEMENTED` instead of `ok: True, "ACK"`!); package/distribute installer (`RIYA-Device-Agent.spec`) for user PCs | **Requires user-installed local Windows agent** making outbound WSS to `/api/v1/devices/ws`; never falls back to server | Pair test Windows PC → test `system.status`, `screenshot.open`, `system.lock_screen` (approved) & revoke token |
| **Computer Control & Local OS Actions** (`computer_control.py`, `computer_settings.py`, `desktop.py`, `open_app.py`, `screen_processor.py`, `gesture_control*.py`, `phone_control.py`, `send_message.py`, `work_controller.py`, `dev_agent.py`) | **BLOCKED for Web / AVAILABLE for Desktop** (`_HOST_ONLY_TOOLS` blocks these in `RIYA_MULTI_USER_MODE=true`; Windows deps `pywinauto`, `pycaw`, `pywin32`, `comtypes`, `wmi`, `adb`) | **Not** callable on BOSS web server! Only a small safe subset (`system.lock_screen`, `system.open_app`, `screenshot.open`, etc.) belongs on the Device Agent | Keep `_HOST_ONLY_TOOLS` hard-blocked on server; keep `send_message` UI automation disabled on server (use BOSS SMTP / future WhatsApp API instead) | **Website cannot control user's desktop, mouse, keyboard, webcam, or USB phone** | Confirm server rejects all `_HOST_ONLY_TOOLS` when called from BOSS web session |
| **User Approvals & Permissions** (`core/confirm.py`, `core/permission_manager.py`, `core/policy_gate.py`, `core/intelligence/safety_guard.py`, `core/audit_logger.py`, `core/undo.py`, `security/approval_center.py`) | **VERIFIED** (`test_false_success_and_approvals.py` passed; fail-closed confirmed; **minor bugs**: `_SELF_GATED` says `"self_modifier"` instead of `"self_modify"`; 2 `test_permission_manager.py` tests have stale expectations) | Unified approval UI inside BOSS AI chat panel bridging RIYA `ApprovalCenter` + BOSS `POST /api/approvals` (`server.js:6429`) | Fix `"self_modifier"` → `"self_modify"` in `permission_manager.py:69-72`; persist BOSS business write proposals (`boss_create_task`, etc.) as session-bound approval cards before executing write callbacks | Server-enforced; fail-closed without explicit user approval | Propose follow-up task → verify no DB write before approval → approve → verify BOSS task created |
| **Demo & Live Modes** (`src/state/useRiyaDashboard.ts`, `src/App.tsx`, `src/components/AuthModal.tsx`) | **ADAPTATION REQUIRED** (frontend-only mock in RIYA React UI; **no** backend `demo_mode` flag) | BOSS test environment already runs at `test.freedomlifex.in` with real DB copy; **do not** show mock RIYA demo data in BOSS | Keep BOSS AI strictly `LIVE` / `DEGRADED` / `UNAVAILABLE` (matching RIYA backend honest status flags); never fabricate client holdings or tasks | N/A | Confirm BOSS UI never loads RIYA frontend demo-mode fixtures |
| **Background Tasks, Monitors & Automation** (`actions/background_monitor.py`, `actions/proactive.py`, `actions/reminder.py`, `actions/self_learning.py`, `actions/self_modifier.py`, `actions/auto_installer.py`, `actions/game_updater.py`, `actions/system_monitor.py`, `actions/weather_report.py`, `actions/location_finder.py`, `actions/flight_finder.py`, `actions/email_security.py`, `actions/external_control.py`, `actions/plugin_control.py`, `actions/save_boss_details.py`, `actions/code_helper.py`, `core/intelligence/proactive_research.py:UserMonitorManager`, `proactive_monitor.py:ProactiveMonitor`) | **VERIFIED** for `UserMonitorManager` & `ProactiveMonitor` (`test_proactive_intelligence.py` passed); **AVAILABLE** / **NOT TESTED** for utility actions; **BLOCKED for Web** for OS-level `reminder`, `self_modify`, `auto_installer`, `proactive` screen watch, `game_updater`, `external_control`, `location_finder` | Opt-in per-user research monitors (`/api/v1/monitors/*`) & daily intelligence report (`/api/v1/intelligence/daily-report`) can enrich BOSS AI tab; **keep BOSS `reminderTick` (30s) & DST auto-tasks authoritative** for CRM reminders/renewals! | Disable `self_modify`, `auto_installer`, `external_control`, `reminder`, `game_updater`, `phone_control` in BOSS server mode; optionally sync RIYA monitor alerts into BOSS in-app `notifications` | Server scheduler for opt-in web monitors only; BOSS handles SMTP/Web Push/CRM DST tasks | Create monitor in BOSS AI → pause/resume/delete → confirm isolated per user |
| **RIYA Inline Core Tools (`main.py`)** (`consult_agency_specialist`, `system_status`, `screen_process`, `close_camera`, `manage_monitor`, `sleep_jarvis`, `shutdown_jarvis`, `save_memory`, `recall_memory`, `undo`) | **AVAILABLE** (desktop runtime; `save_memory`/`recall_memory`/`system_status` also wired in `session_adapter.py`) | Expose `consult_agency_specialist`, `system_status`, `manage_monitor`, `save_memory`, `recall_memory`, `undo` inside BOSS AI | Keep `screen_process`, `close_camera`, `sleep_jarvis`, `shutdown_jarvis` desktop-only | Camera/power actions unavailable in browser | Verify `consult_agency_specialist` & memory tools work via `/api/v1/chat/messages` |
| **RIYA Standalone React UI (`src/`, `dist/`) & Legacy Static UI (`dashboard/static/`)** | **AVAILABLE** (`dist/index.html` built; standalone dev login TOTP 30s auto-refresh **VERIFIED** via `test_start_riya_dev_banner.py`) | **Do not replace BOSS `public/index.html`.** Reuse only RIYA API contracts inside BOSS AI drawer (optional: link Admin-only ops view separately) | Build thin UI enhancements inside BOSS AI drawer for: session list, approval cards, source links, inline browser screenshots, and device status | Embedded inside BOSS SPA | Verify BOSS navigation, Employee Chat, Calls, CRM & LMS UI are unaffected |

---

## 4. BOSS Business Data & Chatbot Integration Map

| BOSS Module | Status in Code | Exact Files / Routes | Data Source / Tables | Notes & Gaps for RIYA Integration |
|---|---|---|---|---|
| **AI Chatbot & Knowledge Base** | **CONFIRMED** (Python engine **VERIFIED**: 115/115 tests) | `server.js:5182` (`POST /api/ai/chat`, `GET /api/ai/status`, `GET /api/ai/aum`, `POST /api/ai/hello`), `ria-builtin.js`, `ria-knowledge.js`, `ria-fund-basket.json`, `public/ria-quartiles.js`, `public/index.html:66573` (`ai` state), `ria_engine/server.py` (`/api/ria/engine/*`) | `ria-engine.sqlite` (`portfolios`, `analyses`, `recommendations`), `connections.json`, JSON/JS knowledge files | **Key Gap:** `ai.turns` is in-memory only (lost on page reload). Must preserve `ria-knowledge.js` (3-bucket strategy, Hinglish fuzzy match), `ria-fund-basket.json` (Nov 2026 refresh), `public/ria-quartiles.js` (152 KB), and `ria-builtin.js` as offline fallback! |
| **Employee Chat & Calls** | **CONFIRMED** (**DO NOT REPLACE**) | `chat.js` (25 routes `/api/chat/*`), `calls.js` (18 routes `/api/chat/calls*`, `/api/chat/meetings*`), `public/boss-calls.js`, `public/lib/livekit/livekit-client.umd.js` | Separate SQLite **`chat.db`** (12 tables) + LiveKit SFU + coturn TURN | **Completely isolated** from AI chatbot. Leave 100% untouched. (Note: no `/api/calls*` prefix exists; calls are under `/api/chat/calls*`.) |
| **Clients & CRM** | **CONFIRMED** (storage-based; **1 broken route found**) | Generic `/api/storage/:key` & `/api/storage-batch` (`server.js:1679,1722,2704,2957`); `public/client-import.js`, `client-merge.js`, `record-notes.js`; Aadhaar vault `/api/aadhaar/:clientId` | `clients` (`c_clients`), `leads` (`c_leads`), `reviews`, `clientGoals`, `clientDocuments`, `clientFeedback`, `clientMerges`, `recordNotes`, `communications`, `docLinks`, `docSubmissions`, `queries`, `moms`, `meetings`, `callEntries`, `campaigns`, `partners`, `projects`, `businessEntries`, `complianceItems`, `aadhaar-vault.json` | **No `/api/clients*` CRUD routes exist.** **BUG FOUND:** `public/index.html:72158,72394` calls `POST /api/clients/pan-match`, which is **NOT FOUND** in `server.js` (silently swallowed). Family Head grouping lives in `familyHeadLookup` / `familyMappingType` / `riaPlanFamily`. |
| **Portfolios, Holdings & SIPs** | **CONFIRMED** (Python pipeline **VERIFIED**) | `public/book-aum.js`, `multi-asset.js`, `systematic-plans.js`, `rta-import.js`, `import-compare.js`, `import-management.js`, `import-templates.js`; `ria_engine/{normalize,classify,analysis,portfolio,book}.py`; `POST /api/ria/engine/client/analyze`, `/portfolio/build`, `/portfolio/rebalance`, `/book/report` | `platformHoldings`, `platformSips`, `transactions`, `recommendations`, `aumMonthly`, `assetUploads`, `assetRows.<id>`, `assetFile.<id>`, `systematicUploads`, `import*`, `amcs`, `schemes`, `commissionRates`, `multiProductSchemes` | No dedicated REST CRUD endpoints (uses `/api/storage/:key`). `ria_engine` never reads `data.json` directly — Node passes scoped stores. Strong fit for RIYA `portfolio_check` provider! |
| **Financial Planning** | **CONFIRMED** (Python math **VERIFIED**) | `ria_engine/financial_plan.py` (1,278 lines), `POST /api/ria/engine/financial-plan` (`server.js:4720`), `public/index.html:75474-75517` (`riaPlanRun`, `riaPlanPdf`) | `ria-engine.sqlite` (`analyses` kind `'financial_plan'`, `recommendations`) + scoped CRM stores (`clientGoals`, etc.) | Produces 14-section JSON plan; PDF rendered **client-side** via `downloadPdf()` (no server-side PDF generator installed). |
| **Reports & Research** | **CONFIRMED** (Python research/macro/technicals **VERIFIED**) | `ria_engine/research/*.py` (9 modules), `vm-perf.js`, `public/review/review-report.js` + `client-review.xlsx` (JSZip); `/api/ria/engine/research`, `/macro`, `/api/ria/{trendlyne,macro,value-matrix}`, `/api/ria/value-matrix/{auto,quartiles,perf}`, `/api/ria/research/feeds`, `/api/market/{nav,quote,candles}` | `trendlyne-sheet.json`, `macro-sheet.json`, `value-matrix.json`, `vm-peer-returns.json`, `reviewEdits`, `reviewReports`, `reviewFile.<id>` | Client-name leak guard already exists on `POST /api/ria/engine/research` (`server.js:5019`). External feeds: Yahoo Finance, AMFI `NAVAll.txt`, mfapi.in, NSE India, RBI. |
| **Tasks & Follow-Ups** | **CONFIRMED** (storage-based; DST tasks client-side) | `GET/PUT /api/storage/tasks` (`tasksGuard`, `server.js:2064`), `reminderTick` (30s, `server.js:7802`), `POST /api/reminders/run` (manual mode), `POST /api/public/website-lead` | `tasks` (`c_tasks`), `workActivities` (DWT), `djtEntries` (DJT), `reminders.json`, `notifications` | **No `/api/tasks*` REST routes exist.** RIYA needs a thin server-side BOSS endpoint (`POST /api/internal/ria/tasks` or scoped helper) to query pending follow-ups and create approved tasks with `tasksGuard` + `access.js` validation! |
| **SOPs & Learning Center (SDC)** | **CONFIRMED** | `sop-registry.json` (**108 SOPs**, all with `pdfFile`), `GET/PUT /api/sops/{registry,pdf/:file}` (`server.js:1442-1460`), `scripts/sops-build.js`; `skill-center-server.js` (`/api/sdc/*`), `lms-videos.js` (`/api/lms/*`), `public/skill-center.js`, `sdc-video-library.js` | `sop-registry.json` + `<dataDir>/sops-pdf/*.pdf`, `sdcCourses`, `sdcProgress`, `sdcResults`, `lmsVideos` + `MEDIA_ROOT` | **No `/api/skill*` endpoints exist** (uses `/api/sdc/*` & `/api/lms/*`). Actual PDF files reside outside the git repo on the server. Note: `SOP-GUIDES.md` metadata exists; full guide text extraction from PDFs not indexed for RIYA yet. |
| **Users, Roles & Record-Level Permissions** | **CONFIRMED** (**CRITICAL SCOPE DIVERGENCE FOUND**) | `access.js` (515 lines), `db/repo.js`, `server.js` (`users.db`, `riaEngineScope` L4665, `aumScopeFor`, `signedInUser`, `POST /api/approvals`, `deleteRequests`, `accessRequests`) | `users.db` (`users`), `team` (`c_team`), `config`, `settings`, `approvals`, `deleteRequests`, `accessRequests` | **CRITICAL:** `/api/ria/engine/*` uses `riaEngineScope()`/`aumScopeFor()`, **not** `access.js`! Four differences found (see below). |
| **WhatsApp Messaging** | **NOT FOUND** (connector stub only) | `server.js:2988` (`whatsapp: 'https'` in `CONNECTOR_KIND`) | `connections.json` | Testable via `POST /api/connections/:id/test` HTTPS probe only. **No sending route or webhook exists.** |
| **Server-Side PDF Generation** | **NOT FOUND** | Client-side only (`downloadPdf()` in `public/index.html:75515`) | Browser | `package.json` has no Puppeteer/wkhtmltopdf/PDFKit. RIYA `@playwright/mcp` can generate PDFs headless if needed later. |

### Critical Security Finding: `access.js` vs `riaEngineScope()` Divergence
Before connecting RIYA to BOSS client data, **unify** `server.js:4665` (`riaEngineScope`) with `access.js`:
1. **Firm-wide override:** `aumScopeFor()` refuses non-`users.db` admins claiming `scope: all` (`firm_wide_admin_only`), **but `riaEngineScope()` (L4669) overrides that refusal and grants firm-wide access**.
2. **Missing `isOps` branch-wide grant:** `access.js` supports Operations branch-wide visibility (`settings['access.opsBranchWide']`); `riaEngineScope()` does not.
3. **Missing `relationshipMember` / `operationsMember` checks:** `riaEngineScope()` checks only `c.rmName` & `c.branch`, whereas `access.js` also checks `relationshipMember` and `operationsMember` (and their managers).
4. **Member binding & `assetRows.*`:** `aumScopeFor()` matches only `t.id === user.member_id` (no email fallback), and `riaEngineStores()` (L4686) sends `assetRows.*` rows without `clientId` **whole** to Python (relying on Python to filter by client PAN). Filtering `assetRows.*` on the Node side to the caller's authorized client PANs/names before calling Python or RIYA removes that over-sharing surface.

---

## 5. Recommended Integration Design

### 5.1 Single-Runtime Reuse (Zero Duplicate Gateways)
- **Do NOT** rebuild `AgentOrchestrator`, `ActionRegistry`, `PluginRegistry`, `AgencySkillRegistry`, `OpenClawCatalog`, or `StdioMCPClient` inside Node.
- **Do NOT** rewrite BOSS's `ria_engine` Python math (`normalize.py`, `analysis.py`, `portfolio.py`, `financial_plan.py`, `research/*.py`).
- Run **one** RIYA FastAPI gateway (`127.0.0.1:8000`, `RIYA_MULTI_USER_MODE=true`, `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`, `RIYA_ALLOW_PYTHON_EXEC=false`, `RIYA_PLAYWRIGHT_SSRF_PROXY=true`) alongside BOSS `server.js` and `ria_engine` (`127.0.0.1:8765`).

### 5.2 BOSS Login → RIYA User Context Mapping
1. Browser authenticates exclusively with BOSS (`finowise_session` cookie).
2. Add a small server-to-server trust endpoint/header mode in RIYA (enabled **only** when `RIYA_BOSS_BRIDGE_SECRET` is configured and request originates from loopback/private network):
   - BOSS `server.js` computes an HMAC-SHA256 assertion containing `{ boss_user_id, member_id, email, name, crm_role, boss_is_admin, scope_summary, ts, nonce }`.
   - RIYA validates signature + timestamp skew (`±60s`) + nonce, then maps `boss_user_id` → a deterministic `admin_users` row (external identity key `boss:<user_id>`) so **all** RIYA tables (`chat_sessions`, `chat_messages`, `memory_entries`, `user_devices`, `user_monitors`, `browser_artifacts`, `security_approvals`) stay natively per-user isolated!
   - Role mapping (least privilege):
     - BOSS `users.role === 'admin'` → RIYA `Admin` (chat/read/approve; keep server `terminal` **off** unless explicitly enabled for ops).
     - BOSS active employee/RM/Ops → RIYA `Security Analyst` (or new `Advisor` role with `{ read: true, chat: true, terminal: false, approve: true-for-own-proposals }`, **never** server workspace file browsing or server terminal!).
     - Inactive/deactivated BOSS user → rejected immediately (`401`).

### 5.3 How RIYA Retrieves Authorized BOSS Records
- **Never** let RIYA read `data.json`, MySQL, `users.db`, `chat.db`, or `aadhaar-vault.json` directly.
- Expose a loopback-only, HMAC-authenticated **internal BOSS AI Data & Action API** (`/api/internal/ria/*`, requiring the short-lived per-request user assertion from step 5.2):
  - `GET /api/internal/ria/clients?q=...` — scoped via **unified `access.js`**. Masks/omits PAN, Aadhaar, mobile, email, bank, address unless strictly required (never sent to public LLMs!).
  - `POST /api/internal/ria/portfolio/analyze` — relays to `ria_engine /client/analyze` using unified-scoped stores (strips `assetRows.*` to caller's clients).
  - `POST /api/internal/ria/portfolio/build` & `/rebalance` — relays to `ria_engine`.
  - `POST /api/internal/ria/financial-plan` — relays to `ria_engine /financial-plan`.
  - `POST /api/internal/ria/research` & `/macro` — relays to `ria_engine` (with client-name leak guard!).
  - `GET /api/internal/ria/tasks/pending` — scoped pending tasks/follow-ups from `tasks`.
  - `GET /api/internal/ria/sops/search?q=...` — searches `sop-registry.json` (108 SOPs) + returns `/api/sops/pdf/:file` viewer link.
  - `POST /api/internal/ria/actions/create-task` — **requires verified approval token** from RIYA `ApprovalCenter` + validates `tasksGuard` & `access.js` write permission + writes audit entry to BOSS `history/` & `auditLog`.
- Register a thin RIYA action module (`actions/boss_crm_tools.py`) in `ActionRegistry` calling those loopback endpoints using the caller's scoped request context (never global credentials, never cross-user caching!).
- Also register the BOSS portfolio fetcher into `actions/portfolio_intelligence.py:register_portfolio_provider("boss_crm", ...)` so `portfolio_check` uses **real authorized client holdings** when a client is resolved, and still returns `REQUIRED_NO_DATA_MESSAGE` if no client/holdings exist.

### 5.4 Preserving Existing BOSS Chatbot Knowledge & History
- Inject BOSS's `ria-knowledge.js` (`knowledgeFor(question)` — 3-Bucket strategy, fund basket, Hinglish guidance) into RIYA's prompt context as an authoritative **Finowise House View** block when answering advisory questions.
- Keep `ria-fund-basket.json` and `public/ria-quartiles.js` loaded by `ria_engine/reference.py` (single source of truth).
- Keep `ria-builtin.js` as the final graceful degradation fallback in `server.js` if RIYA (`:8000`) is unreachable, so BOSS chat **never** goes completely blank.
- Upgrade BOSS's `public/index.html` AI drawer to store/load persistent `session_id`s from RIYA (`chat_sessions` / `chat_messages`), preserving `ai.activeClient` pill, `aiClearTurns` (maps to new session), and `pageOpenAnswer` instant screen navigation!

### 5.5 Tool, Agent, Skill, Plugin & MCP Selection
- Add BOSS domain keywords/routes to `core/intelligence/intent_understanding.py` and `AgentOrchestrator.select_best_tool()`:
  - Client portfolio / AUM / holdings / SIP / rebalance → `boss_portfolio` (via `ria_engine`) → `portfolio_check`.
  - Follow-ups / pending tasks / due today → `boss_followups`.
  - Financial plan / retirement / goal plan → `boss_financial_plan` (via `ria_engine`).
  - Client report / review sheet / book report → `boss_report`.
  - Mutual fund / stock research / Nifty / Sensex / FII-DII → `boss_research` (`ria_engine` first for firm quartile/Trendlyne view) + `indian_market_mcp` (for extra live quotes/breadth/AV data, clearly labelled as public market data).
  - SOP / process / how-to / form → `boss_sop_search` (108 SOPs).
  - Create task / schedule follow-up → `boss_create_task` (forces `APPROVE` confirmation card!).
  - Open website / screenshot → `playwright_mcp` (headless server capture, SSRF-proxied).
  - List capabilities → `system_inventory` (live counts across all registries).
- Apply BOSS `aiScrubPii` **inside RIYA** before any outbound call to Gemini/external LLMs, and respect BOSS `aiPrivacyState` (if public LLM terms aren't approved in BOSS Setup, route only to `bossai`/local Ollama or deterministic `ria_engine` + `ria-builtin.js`).

### 5.6 Approved Business Actions Returning Results to BOSS
1. User asks: *"Create a follow-up task for Ramesh tomorrow at 11 AM."*
2. RIYA classifies `boss_create_task` as `RiskLevel.HIGH` (`Decision.APPROVE`).
3. RIYA creates a session-bound `security_approvals` card (title, client, due date, assignee, exact payload) and returns it to BOSS chat **without writing to BOSS**.
4. User clicks **Approve** in BOSS AI drawer (or replies `yes` / `approve` in same session).
5. RIYA verifies the session & approver, calls `POST /api/internal/ria/actions/create-task` with the approval receipt + user assertion.
6. BOSS validates `access.js` + `tasksGuard`, inserts into `tasks` (triggers SSE `/api/events` so BOSS UI updates live!), logs `auditLog` + `history/`, and returns `{ ok: true, task_id, url/screen }`.
7. RIYA verifies the returned result via `VerificationEngine` (never claims success without `task_id`!) and replies with confirmation.

### 5.7 Website vs Server vs Registered Windows Device Limits

| Capability | Browser (BOSS Website) | Central Server (BOSS + RIYA) | Registered Windows Device Agent |
|---|---|---|---|
| CRM / Portfolio / Financial Plan / SOPs / Research | UI display & PDF viewer | **YES** (authorized scoped API + `ria_engine`) | Not needed |
| Chat History, 8-Type Memory, Goals, Opt-in Monitors | UI panel | **YES** (`security.db`, per-user) | Not needed |
| Employee Chat & Voice/Video Calls | **YES** (`chat.js`, `calls.js`, LiveKit) | **YES** (signaling/DB — untouched) | Not needed |
| Indian Market MCP & Web Research | Displays results + source links | **YES** (stdio MCP + HTTPS) | Not needed |
| Headless Website Screenshot / PDF Capture | Displays image via auth proxy | **YES** (`@playwright/mcp`, SSRF-proxied) | Optional |
| **Visible** Browser Window on User's PC | **NO** (browsers cannot spawn OS windows) | **NO** (wrong machine / headless) | **Stubbed today** — implement first |
| Play Local Background Music / Video on User's PC | Can play **embedded** web audio/video only | **NO** (`ffplay` on server is blocked in web mode) | **Stubbed today** — implement first |
| Open Local App / Lock Screen / Screenshot Folder / Volume / Brightness | **NO** | **NO** (`_HOST_ONLY_TOOLS` blocked) | `system.status`, `screenshot.open`, `screenshot.folder`, `system.lock_screen`, `system.open_app` implemented; volume/brightness/sleep **stubbed** |
| Arbitrary Shell / PowerShell / `self_modify` / `send_message` GUI | **NO** | **NO** (blocked by PolicyGate & DeviceAgent) | **NO** (permanently forbidden) |

---

## 6. Trace of 10 Real Business Workflows

| # | User Request | What Already Works | What Is Missing | How to Implement |
|---|---|---|---|---|
| 1 | **Show a client's actual portfolio** | BOSS `ria_engine/server.py` `/client/analyze` + `normalize.py` + `analysis.py` (**VERIFIED** 115 tests); RIYA `portfolio_intelligence.py` strict no-data rule (**VERIFIED**) | No BOSS provider registered in RIYA; `riaEngineScope` differs from `access.js`; `assetRows.*` not pre-filtered on Node | Unify `riaEngineScope` with `access.js`; add `/api/internal/ria/portfolio/analyze`; register `boss_crm` provider + `boss_portfolio` tool. If no client holdings exist, return honest no-data message (never market indices!). |
| 2 | **Show pending follow-ups** | BOSS `tasks` store + DST auto-tasks + `reminderTick`; `access.js` task visibility rules | No `/api/tasks*` REST route; no RIYA `boss_followups` tool | Add `GET /api/internal/ria/tasks/pending` (filtered by `access.js` + due/overdue/status); add `boss_followups` read-only tool & intent routing. |
| 3 | **Prepare a financial plan** | BOSS `ria_engine/financial_plan.py` 14-section plan (**VERIFIED**); `POST /api/ria/engine/financial-plan`; `riaPlanPdf()` client-side export | RIYA has no tool calling `/financial-plan` or returning BOSS's `riaPlanPdf` button trigger | Add `/api/internal/ria/financial-plan` + `boss_financial_plan` tool returning structured plan summary + `ui_action: { type: 'download_plan_pdf', plan_id }` so BOSS renders the existing PDF export. |
| 4 | **Generate a client report** | BOSS `ria_engine/book.py` book report (**VERIFIED**); `public/review/review-report.js` + `client-review.xlsx` (JSZip client-side); RIYA `file_processor` | No unified RIYA `boss_report` tool; no server-side PDF/XLSX exporter | Add `boss_report` tool calling `ria_engine` `/book/report` or `/client/analyze` and returning a UI trigger to open BOSS's existing Review Report tab (`.xlsx`) with client pre-selected. Optional later: Playwright PDF render. |
| 5 | **Research a mutual fund using market data** | BOSS `ria_engine/research/mf.py` + `public/ria-quartiles.js` + AMFI/mfapi.in (**VERIFIED**); RIYA `indian_market_mcp` (25 tools) + `mutual_fund_market` | Combined routing (firm quartile/basket view + live MCP fallback) | Route MF queries to `boss_research` first (adds Finowise quartile, verdict & basket peer); enrich missing live fields via `indian_market_mcp`; always label as **public market data** with "As of" & source! |
| 6 | **Find a company SOP** | BOSS `sop-registry.json` (108 SOPs, all with `pdfFile`), `GET /api/sops/registry`, `GET /api/sops/pdf/:file`, `ria-builtin.js` SOP matching | No RIYA `boss_sop_search` tool; PDF bodies not text-indexed; actual `sops-pdf/` lives outside repo | Add `GET /api/internal/ria/sops/search` (searches titles, aliases, keywords, steps in `sop-registry.json`); return matched SOP summaries + clickable link opening BOSS's watermarked PDF viewer. Optional phase 2: index PDF text. |
| 7 | **Create a follow-up task after approval** | RIYA `ApprovalCenter` + session-bound chat approval bridge (**VERIFIED**); BOSS `tasksGuard` + `POST /api/approvals` + SSE `/api/events` | No BOSS task-creation endpoint; no `boss_create_task` tool | Add `boss_create_task` (`RiskLevel.HIGH`, `APPROVE`); on approval, call `POST /api/internal/ria/actions/create-task` with approval receipt; BOSS inserts task, emits SSE, returns `task_id`; RIYA verifies `task_id`. |
| 8 | **Open a website and show a screenshot** | RIYA `playwright_mcp` (`@playwright/mcp` `0.0.88`, SSRF proxy, per-user artifacts, `/api/v1/browser/artifacts/{filename}`, **VERIFIED** unit tests) | BOSS has no proxy route for RIYA browser artifacts; `playwright` missing from `requirements-server.txt`; visible browser requires Device Agent | Add authenticated BOSS proxy `GET /api/ria/browser/artifacts/:file` → RIYA `/api/v1/browser/artifacts/:file`; render screenshot inline in BOSS AI chat; document visible browser requires paired Windows Device Agent. |
| 9 | **Continue a previous conversation** | RIYA `chat_sessions` / `chat_messages` / `ConversationManager` (**VERIFIED** `test_dashboard_chat_history.py`) | BOSS `ai.turns` (`public/index.html:66573`) is in-memory only and lost on reload | Wire BOSS AI drawer to RIYA `/api/v1/chat/sessions` (list, resume, delete/new); persist `session_id` in browser storage & sync `ai.activeClient` per session. |
| 10 | **List available agents, skills and tools** | RIYA `actions/self_introspection.py:system_inventory`, `/api/v1/{agents,skills,tools,plugins,mcp/status}` | BOSS doesn't route inventory queries to RIYA or include BOSS `ria_engine`/SOP/SDC counts | Route capability queries to `system_inventory` and append BOSS-registered business tool counts (`boss_*` + `ria_engine` + 108 SOPs) so counts are 100% live & accurate. |

---

## 7. Phased Implementation Roadmap (Future Phases — Do Not Execute Yet)

### Phase 2A — Security, Scope Unification & Bug Fixes (Prerequisite)
- **Files:** BOSS `server.js` (`riaEngineScope`, `riaEngineStores`, missing `POST /api/clients/pan-match`); RIYA `core/gemini.py` (L991 fallback ladder), `core/permission_manager.py` (L69 `"self_modify"`), `actions/_manifest.json` (remove dangling `chrome_gpt.py`), `core/native_skills.py` (binary status check), `core/policy_gate.py` (audit decision label), stale tests (`test_permission_manager.py`).
- **Expected behavior:** Unified `access.js` scoping on `/api/ria/engine/*` (no firm-wide override, includes `isOps` & `relationshipMember`/`operationsMember`, pre-filters `assetRows.*`); `call_with_tools` never hits `LIVE` rung on REST fallback; clean pytest baseline.
- **Preserved:** All BOSS CRM, Employee Chat, Calls, `ria_engine` math, and RIYA desktop runtime.
- **Acceptance tests:** Cross-user/branch scope tests, `ria_engine` 115 tests, RIYA pytest subset 0 failures.

### Phase 2B — Server-to-Server Bridge & Identity Mapping
- **Files:** BOSS `server.js` (new HMAC bridge helper + `/api/internal/ria/*` read-only endpoints for clients, portfolio, plans, book, research, macro, tasks, SOPs + `/api/ria/v1/*` proxy); RIYA `security/routes.py` / `dashboard/integration/api_router.py` (trusted BOSS assertion dependency + `boss:<user_id>` mapping + `Advisor` least-privilege role).
- **Dependencies:** Shared `RIYA_BOSS_BRIDGE_SECRET` in server env files (mode `0600`), loopback binding.
- **Expected behavior:** BOSS users seamlessly authenticate into their isolated RIYA identity without a second login or exposing RIYA `:8000` to the internet.
- **Preserved:** Existing RIYA standalone TOTP login remains intact for non-bridge requests; BOSS `finowise_session` untouched.
- **Acceptance tests:** Forged/expired/replayed HMAC rejected (401); deactivated BOSS user rejected (401); User A cannot read User B's sessions/memory/artifacts (403/404).

### Phase 2C — Business Tools, Knowledge Injection & Honest Portfolio Routing
- **Files:** RIYA `actions/boss_crm_tools.py` (new), `actions/portfolio_intelligence.py` (client-aware provider hook), `core/intelligence/intent_understanding.py`, `core/intelligence/agent_orchestrator.py`, `dashboard/integration/session_adapter.py` (inject `FINOWISE HOUSE VIEW` + `aiScrubPii` + `aiPrivacyState` gate).
- **Dependencies:** Phase 2A + 2B.
- **Expected behavior:** Workflows 1–6 and 10 work end-to-end inside BOSS; missing portfolio data explicitly reports no holdings; public market data is always labelled with source & timestamp; `ria-builtin.js` remains fallback if RIYA is down.
- **Acceptance tests:** Trace all 10 workflows (except 7–9 handled next) against test CRM data; verify PII scrubber strips PAN/Aadhaar/mobile/email before any Gemini call.

### Phase 2D — Approval-Gated Writes, Persistent Chat History & Browser Screenshots
- **Files:** BOSS `server.js` (`POST /api/internal/ria/actions/create-task`, `GET /api/ria/browser/artifacts/:file`, SSE refresh); BOSS `public/index.html` (AI drawer only: session sidebar/resume, approval card UI, inline screenshot preview, `ui_action` PDF/Review links); RIYA `requirements-server.txt` (add `ddgs`, `playwright` optional extra if headless browsing deployed).
- **Expected behavior:** Workflows 7, 8, and 9 work end-to-end. Task creation never writes without explicit approval. Conversations survive reloads. Screenshots display cleanly via auth proxy.
- **Preserved:** `public/index.html` Employee Chat, Calls, CRM forms, LMS, and `ai.activeClient` pill UX.
- **Acceptance tests:** Approval reject = 0 DB rows; approval accept = 1 task + live SSE event; reload resumes chat; SSRF blocks internal URLs.

### Phase 2E — Optional Hardening: Windows Device Agent & OpenClaw
- **Files:** RIYA `device_agent/riya_device_agent.py` (implement real OS handlers or return honest `NOT_IMPLEMENTED` instead of fake `ACK`); `vendor/openclaw-agents/` (optional build).
- **External requirements:** User-installed Windows agent EXE (`RIYA-Device-Agent.spec`), valid WSS TLS cert, per-user device pairing token, optional `pnpm` build for OpenClaw.
- **Acceptance tests:** Disconnected agent never falls back to server; real OS action verified on Windows test machine; revoked token disconnects immediately.

---

## 8. Test Plan & Acceptance Criteria

1. **Automated Unit/Integration (Must Stay Green):**
   - BOSS: `python -m unittest discover -s ria_engine/tests -v` (115+ tests).
   - BOSS Node/Playwright suite: `tests/suites/ria-*.js`, `boss-bot.js`, `chat.js`, `calls.js`, `record-access-server.js`, `skill-center.js`.
   - RIYA: all 36 modules in `tests/` (target: 0 failures after Phase 2A fixes).
2. **New BOSS ↔ RIYA E2E Tests Required:**
   - Scope parity test: `access.js` vs unified `/api/internal/ria/*` for Admin, Manager (`team`), Branch Head (`branch`), RM (`own`), Operations (`isOps`), and `relationshipMember`/`operationsMember`.
   - PII egress test: assert mock LLM receives **zero** raw PAN, Aadhaar, mobile, email, bank account, or client names in market/research calls.
   - Honest portfolio test: client with holdings → real holdings; client with zero holdings → honest no-data statement (zero Nifty/Sensex/popular MF substitution).
   - Approval round-trip test: unapproved `boss_create_task` writes nothing; approved writes exactly once and emits BOSS SSE.
   - Conversation continuity test: multi-turn session persisted across browser reload and strictly isolated between two BOSS users.
   - Regression smoke: BOSS Employee Chat (`chat.db`), Calls/Meetings, SOP PDF viewer, LMS/SDC, and RIYA standalone mode all still pass unchanged.
   - Fallback test: stopping RIYA (`:8000`) gracefully falls back to BOSS `ria-builtin.js` without crashing BOSS.

---

## 9. Mandatory Review Passes

### Review Pass 1 — Completeness
Checked all requested RIYA features and BOSS modules against actual files:
- **RIYA accounted for:** Agent Gateway, `AgentOrchestrator` (15 nodes), `ActionRegistry` (42 `TOOL` dicts + 5 helpers), `PluginRegistry` (1 plugin), `AgencySkillRegistry` (283 skills), `OpenClawCatalog` (133 skills, 180 plugin manifests), `native_skills` (133 DB rows), 10 inline `main.py` tools, 8-type memory/history/goals, Gemini + local LLM fallback, `indian-market-mcp` (25 tools), `@playwright/mcp` (`0.0.88`), `web_to_api`, web/YouTube research, `portfolio_intelligence`, file/media handling, music/video playback, Device Agent, SSRF proxy, computer control/gesture/phone/message/dev_agent, approvals/permissions/policy gate/audit/undo, Demo vs Live modes, background monitors/automation.
- **BOSS accounted for:** AI chatbot + knowledge base + `ria_engine`, Employee Chat (`chat.js`), Calls/Meetings (`calls.js`), Clients/CRM, Portfolios/Holdings/SIPs, Financial Planning, Reports & Research, Tasks/Follow-ups/DST/Reminders, SOPs (108) & SDC/LMS, Users/Roles/`access.js` vs `riaEngineScope`, Approvals/SMTP/WhatsApp/Backup/History.
- **Gaps found in Pass 1:**
  1. `actions/_manifest.json` references non-existent `chrome_gpt.py`.
  2. BOSS `public/index.html:72158,72394` calls non-existent `POST /api/clients/pan-match`.
  3. BOSS has **no** WhatsApp sending implementation (HTTPS probe stub only) and **no** server-side PDF generator.
  4. BOSS `requirements`/deployment uses Node `>=22.13` (no native builds), while RIYA `requirements-server.txt` omits `playwright`, `ddgs`, and `yt-dlp`, and has a lower `google-genai` floor (`>=1.0`) than `requirements.txt` (`>=2.8`).
  5. `device_agent/riya_device_agent.py` returns fake `ok: True, "ACK"` for 6 action families (`media.*`, `video.*`, `browser.open_visible`, `system.volume`, `system.brightness`, `system.sleep_display`).
  6. `sop-registry.json` PDF binary contents are not text-indexed yet (only titles/keywords/aliases/steps are searchable without external PDF extraction).
  7. BOSS's `tests/suites/ria-*.js` (29 suites) and `indian-market-mcp/tests/` were **not** executed during this audit (no live Node/BOSS server or external network probe launched).

### Review Pass 2 — User Goals
Verified the plan against every user goal:
- **BOSS stays main business app; RIYA replaces only AI chatbot intelligence:** Yes — Employee Chat, Calls, CRM, LMS, and dashboard stay untouched.
- **BOSS business knowledge preserved:** Yes — `ria-knowledge.js`, `ria-fund-basket.json`, `public/ria-quartiles.js`, `ria-builtin.js`, `ria_engine`, and `sop-registry.json` remain authoritative.
- **Authorized operations & record-level permissions:** Yes — unified `access.js` gate + HMAC assertion + approval cards before writes.
- **Full RIYA intelligence without duplicate gateways/registries:** Yes — single FastAPI RIYA runtime reused via server-to-server bridge.
- **Existing chatbot continuity:** Yes — `ai.activeClient`, `pageOpenAnswer`, `riaPlanPdf`, `ria-builtin.js` fallback preserved, plus persistent SQLite chat history added.
- **No false claims about website PC control or portfolio data:** Yes — browser/server/device boundaries explicit; strict no-fabrication portfolio rule preserved.
- **Gaps found in Pass 2:**
  1. `riaEngineScope` divergence must be closed **before** enabling client portfolio queries through RIYA.
  2. BOSS's `aiPrivacyState` gate (`privacyVerified`) must carry over into RIYA so confidential client data cannot bypass BOSS's privacy policy when calling Gemini.
  3. `core/gemini.py:call_with_tools` fallback bug (`tier=used_model` re-adds `LIVE`) must be fixed so tool calls don't fail unnecessarily during model fallback.
  4. `BOSS` Node tests (`npm` / Playwright) and live Gemini/MCP/Playwright E2E tests are still pending Phase 2.

---

## 10. Blockers & Evidence-Based Readiness Score

### Active Blockers
| Severity | Blocker | Impact | Resolution |
|---|---|---|---|
| **HIGH** | No server-to-server BOSS ↔ RIYA bridge yet | RIYA cannot authenticate BOSS users or call BOSS business data/actions | Implement Phase 2B (`RIYA_BOSS_BRIDGE_SECRET` HMAC + `/api/internal/ria/*`) |
| **HIGH** | `riaEngineScope()` vs `access.js` security divergence + un-filtered `assetRows.*` | Potential cross-scope data exposure if bridged directly | Unify scope logic in Phase 2A |
| **MEDIUM** | `device_agent/riya_device_agent.py` returns stubbed `ACK` for 6 action families | False-success risk for visible browser, media, volume/brightness, sleep display | Implement real handlers or return `NOT_IMPLEMENTED` |
| **MEDIUM** | `vendor/openclaw-agents/dist/` not built | `openclaw_run` CLI tools unavailable | Optional: build with `pnpm` (or leave disabled) |
| **MEDIUM** | `core/gemini.py:991` fallback re-includes `LIVE` + 6 RIYA pytest failures | Less reliable tool fallback & noisy test suite | Fix in Phase 2A |
| **LOW** | Missing `POST /api/clients/pan-match` in BOSS; dangling `chrome_gpt.py` in `actions/_manifest.json`; `"self_modifier"` typo in `permission_manager.py` | Minor dead/mismatched wiring | Clean up in Phase 2A |
| **EXTERNAL** | Live Gemini API key, BOSS runtime DBs (`data.json`/MySQL, `users.db`, `sops-pdf/`), optional LiveKit/TURN, SMTP, Alpha Vantage key, Windows Device Agent installer | Required for live production E2E verification | Configure in deployment environment |

### Evidence-Based Readiness Score

| Dimension | Score | Basis |
|---|---|---|
| **BOSS Business & Advisory Engine (`ria_engine`)** | **85 / 100** | 115/115 unit tests passed; rich CRM/SOP/planning/research code confirmed; deduct for `riaEngineScope` divergence, missing `pan-match`, in-memory chat history |
| **RIYA Core Intelligence & Security** | **78 / 100** | 136/142 targeted unit tests passed; clean multi-user isolation, approvals, SSRF proxy, honest portfolio rules; deduct for 6 test failures, `call_with_tools` `LIVE` fallback bug, stubbed Device Agent actions, unbuilt OpenClaw |
| **BOSS ↔ RIYA End-to-End Integration** | **0 / 100** | Not started (Phase 1 is audit & planning only) |
| **Overall Integration Readiness** | **62 / 100 (Ready to Start Phase 2A/2B)** | Both codebases are strong and architecturally compatible, with zero reason to duplicate gateways; full feature claims must wait until Phase 2 E2E testing passes. |

---

## 11. ಸಣ್ಣ ಕನ್ನಡ ಸಾರಾಂಶ (Kannada Summary)

### ಏನು ಈಗಾಗಲೇ ಕೆಲಸ ಮಾಡುತ್ತದೆ?
- **BOSS ನ `ria_engine` (Python)** ಈಗಾಗಲೇ **115/115 tests pass** ಆಗಿವೆ — client portfolio analysis, model portfolio, rebalancing, book report, 14-section financial plan, stock/fund research ಮತ್ತು macro insights.
- **RIYA ನ core modules** (portfolio honest-check, approvals, multi-user security, SSRF proxy, Device Agent registry, chat history, proactive monitors, TOTP 30s auto-refresh) **136 targeted unit tests pass** ಆಗಿವೆ.
- **BOSS Employee Chat (`chat.js`), Calls/Meetings (`calls.js`), 108 SOP registry (`sop-registry.json`), ಮತ್ತು SDC/LMS** ಪ್ರತ್ಯೇಕವಾಗಿ ಮತ್ತು ಸ್ಪಷ್ಟವಾಗಿ ಇವೆ — ಇವನ್ನು ಬದಲಾಯಿಸಬೇಕಾಗಿಲ್ಲ.

### ಏನು integrate ಮಾಡಬೇಕು?
- BOSS `server.js` ಮತ್ತು RIYA (`127.0.0.1:8000`) ನಡುವೆ **server-to-server HMAC bridge** ನಿರ್ಮಿಸಬೇಕು (duplicate gateway ಅಥವಾ agent ಬೇಡ).
- `riaEngineScope()` ಅನ್ನು `access.js` ಜೊತೆ ಏಕೀಕರಿಸಬೇಕು ಮತ್ತು `assetRows.*` ಅನ್ನು Node ಮಟ್ಟದಲ್ಲೇ filter ಮಾಡಬೇಕು.
- RIYA ನಲ್ಲಿ `boss_crm_tools` (`boss_portfolio`, `boss_followups`, `boss_financial_plan`, `boss_report`, `boss_research`, `boss_sop_search`, `boss_create_task`) ಮತ್ತು `boss_crm` portfolio provider ಸೇರಿಸಬೇಕು.
- BOSS ನ AI chat drawer ನಲ್ಲಿ **persistent chat history**, **approval cards**, **inline browser screenshots**, ಮತ್ತು `ria-builtin.js` fallback ಉಳಿಸಿಕೊಳ್ಳಬೇಕು.
- `core/gemini.py:991` fallback bug, `permission_manager.py` `"self_modify"` typo, `actions/_manifest.json` (`chrome_gpt.py`), ಮತ್ತು `device_agent/riya_device_agent.py` stubbed actions ಸರಿಪಡಿಸಬೇಕು.

### ಏನು ಇನ್ನೂ test ಮಾಡಬೇಕು?
- BOSS ನ **29 `tests/suites/ria-*.js` Playwright/Node suites**, `boss-bot.js`, `chat.js`, `calls.js`, ಮತ್ತು `indian-market-mcp/tests/`.
- Live Gemini API fallback, live NSE/AMFI/Yahoo/mfapi.in calls, live Playwright URL screenshot & SSRF tests.
- RIYA ಯ 6 ವಿಫಲ pytest ಪ್ರಕರಣಗಳ fix ಮತ್ತು re-run.
- BOSS ↔ RIYA ಪೂರ್ಣ End-to-End tests (10 business workflows, cross-user isolation, PII scrubbing, approval round-trip).

### ಯಾವ featuresಗೆ external setup ಬೇಕು?
- **Gemini API key** (ಅಥವಾ local Ollama/OpenAI-compatible server).
- **Live BOSS data & env** (`data.json` / MySQL, `users.db`, `chat.db`, `connections.json`, `sops-pdf/*.pdf`, Trendlyne/Macro/Value Matrix sheets, `RIYA_BOSS_BRIDGE_SECRET`).
- **Optional external services:** LiveKit + TURN (group calls), SMTP (email/OTP/reminders), Alpha Vantage API key (extra market data), WhatsApp Business API (ಪ್ರಸ್ತುತ sending code ಇಲ್ಲ), OpenClaw `pnpm` build (`vendor/openclaw-agents/dist/`).
- **Local Windows PC control / visible browser / local music:** ಪ್ರತಿ ಬಳಕೆದಾರರ Windows PC ನಲ್ಲಿ **RIYA Device Agent** install & pair ಮಾಡಬೇಕು (website ನೇರವಾಗಿ PC control ಮಾಡಲು ಸಾಧ್ಯವಿಲ್ಲ).
