# RIYA — Phase 0: Unified MCP Architecture Audit

**Mode:** Audit-only (no files installed, connected, migrated, deleted, built, or modified).  
**Workspace:** `E:\Nova newww AOI COMB` (non-git workspace)  
**Audit Date:** 2026-12-21  
**Host OS (Measured):** Microsoft Windows 10 Pro `10.0.19045` *(note: prompt specifies planning for Windows 11 & 8 GB RAM; measured host is Windows 10 Pro with **7.92 GB** total RAM)*

---

## Executive Summary

| Audit Check | Status | Key Evidence |
|---|---|---|
| Active Frontend & Python Backend Roots | **PASS** | Verified: frontend `src/` → `dist/`, backend `main.py` / `start_riya.py` / `core/` / `actions/` / `dashboard/` / `security/` / `memory/`. |
| Unified Multi-Server MCP Client / Gateway | **FAIL** | Only a **single-server singleton** (`core/mcp_client.py::StdioMCPClient` hardcoded to `indian-market-mcp`) exists; no multi-server config, registry, router, Streamable HTTP transport, or lazy tool-exposure layer. |
| `indian-market-mcp` Live Connection (Current) | **NOT VERIFIED** | Backend is stopped post-restart (`PORT_8000: NOT LISTENING`). Server is `CONFIGURED` + `TOOLS_DISCOVERED` (25 tools in source; prior live connection verified earlier in session, not re-connected in audit-only mode). |
| `indian-market-mcp` Optional REST Mode | **FAIL** | `fastapi` is **NOT INSTALLED** in `indian-market-mcp\.venv` (stdio mode works because `__init__.py` lazy-imports `rest_api`). |
| Vendored OpenClaw MCP Source | **FAIL (Unbuilt)** | `vendor/openclaw-agents/dist` does **not** exist (`openclaw.mjs`: True, `node_modules`: True, `dist`: False). Massive Node/TS gateway (SQLite+Postgres schemas) — unsuitable to run directly on 8 GB RAM. |
| `JarvisLive` & Dashboard Tool Execution Preserved | **PASS** | Single `ActionRegistry` (`core/action_loader.py`) + `PluginRegistry` (`core/plugin_loader.py`) shared by `JarvisLive` and `IntegrationAdapter`, both gated by `PermissionManager`. |
| Least-Privilege Tool Exposure (Per-Request Filtering) | **FAIL** | Both `main.py` (L1251–1253) and `session_adapter.py` (L1776–1780) dump **all 48** tool declarations (10 inline + 37 actions + 1 plugin) into every LLM turn. |
| MCP Security & Env Isolation | **FAIL** | `StdioMCPClient.connect()` copies full `os.environ`; `indian_market_mcp` is blanketed as `READ_ONLY` even for `clear_cache` or future mutating servers; `claude_desktop_config.json` contains a stale external path. |
| Error/Timeout/Verification Propagation | **PARTIAL** | `core/gemini.py` catches `TimeoutError`/exceptions and `[STATUS: ...]` tags, **but** misses `"MCP tool '...' error:"` prefix (`isError=True`), `session_adapter.py` L1848 still checks `status == "ok"` instead of `"success"`, and `StdioMCPClient` lacks MCP `notifications/cancelled`. |
| Current Memory Overhead Measured | **PASS** | Measured host RAM: `7.92 GB` total (`1.69 GB` free during prior active stack with Chrome+Edge+RIYA; `2.24 GB` free post-restart with RIYA backend stopped). |

---

## 1. Verified Active Project Paths

| Component | Verified Path | Evidence / Notes |
|---|---|---|
| Workspace Root | `E:\Nova newww AOI COMB` | No `.git` directory; contains unrelated backup folders (`.backups_*`, `repair_backup`, `jarvish new version`). |
| Active Frontend Source | `E:\Nova newww AOI COMB\src` | React/Vite/TypeScript (`package.json`, `vite.config.ts`, `tsconfig.json`). |
| Active Frontend Build Output | `E:\Nova newww AOI COMB\dist` | Served by Unified FastAPI Dashboard (`dist/assets/index-CyHBf-3A.js`). |
| Unified Launcher | `E:\Nova newww AOI COMB\start_riya.py` | Starts Dashboard backend on `127.0.0.1:8000` (currently stopped post-restart: `PORT_8000: NOT LISTENING`). |
| Voice MainAgent (`JarvisLive`) | `E:\Nova newww AOI COMB\main.py` | Class `JarvisLive` (L703), 10 inline `TOOL_DECLARATIONS`. |
| Action Registry & Actions | `E:\Nova newww AOI COMB\core\action_loader.py` + `actions\` | 37 auto-discovered `TOOL` actions across 47 files in `actions/`. |
| Plugin Registry & Plugins | `E:\Nova newww AOI COMB\core\plugin_loader.py` + `plugins\` | 1 active plugin (`smart_notifications.py`). |
| Dashboard Adapter | `E:\Nova newww AOI COMB\dashboard\integration\session_adapter.py` | Bridges Dashboard REST API (`/api/v1/*`) to `core/gemini.py`, `IntelligenceEngine`, registries, and approvals. |
| Dashboard API Router | `E:\Nova newww AOI COMB\dashboard\integration\api_router.py` | Prefix `/api/v1`. |
| Security API Router | `E:\Nova newww AOI COMB\security\routes.py` | Prefix `/api/security`. |
| Central Permission & Policy | `core\permission_manager.py`, `core\policy_gate.py`, `core\confirm.py` | Risk levels `READ_ONLY` (0) → `DENY` (4), approval bridge to Dashboard ApprovalCenter. |
| Memory & SQLite DB | `memory\memory_manager.py`, `memory\long_term.json`, `memory\security.db` | Single SQLite DB (`3,796,992` bytes, 19 tables) shared by security, chat, tasks, memory entries, and native skills. |
| Config / Secrets | `config\api_keys.json`, `config\master_security.key` | No root `.env` file (`MISSING: E:\Nova newww AOI COMB\.env`). |
| Existing MCP Client | `core\mcp_client.py` | Zero-dependency `StdioMCPClient` (newline-delimited JSON-RPC 2.0, protocol `2024-11-05`). |
| Bundled MCP Server | `indian-market-mcp\` | Own `.venv` (`Python 3.13.17`, `mcp 2.4.0`), `indian-market-mcp\.env`, 25 tools. |
| Vendored OpenClaw Repo | `vendor\openclaw-agents\` | Version `2026.10.10`, Node `v26.15.0`, pnpm `12.29.0`, `node_modules` present, **`dist` missing**. |

**Available Host CLIs (verified):** `git` (`C:\Program Files\Git\cmd\git.exe`), `gh` (`C:\Program Files\GitHub CLI\gh.exe`), `uv` (`C:\Users\ACER\.local\bin\uv.exe`), `node` (`v26.15.0`), `pnpm` (`12.29.0`), `npx`. `docker` is **NOT FOUND**.

---

## 2. Existing Architecture Diagram

```mermaid
flowchart TD
    subgraph UI["Active Frontends"]
        DASH["Dashboard React UI (src/ -> dist/)"]
        VOICE["Desktop Voice UI (ui.py)"]
    end

    subgraph CORE["Unified RIYA Core (Python 3.13.17 — main python has NO mcp SDK)"]
        API["FastAPI /api/v1 (api_router.py)\n& /api/security (routes.py)"]
        SA["IntegrationAdapter (session_adapter.py)"]
        JL["JarvisLive (main.py:703)\n10 inline TOOL_DECLARATIONS"]
        GEM["core/gemini.py\ncall_with_tools() (REST, max 5 rounds)"]
        IE["IntelligenceEngine (fallback / intelligence mode)\nVerificationEngine"]
        AR["ActionRegistry (core/action_loader.py)\n37 actions"]
        PR["PluginRegistry (core/plugin_loader.py)\n1 plugin"]
        PM["PermissionManager.gate() + PolicyGate + confirm.bind()"]
        DB[("memory/security.db\n(19 SQLite tables) + long_term.json")]
    end

    subgraph MCP_NOW["Current MCP Surface (Single-Server Only)"]
        ACT["actions/indian_market_mcp_tool.py\n(TOOL: indian_market_mcp)"]
        CLI["core/mcp_client.py\nStdioMCPClient singleton\n(no HTTP, no multi-server registry)"]
        IM["indian-market-mcp (.venv, mcp 2.4.0)\n25 tools over stdio JSON-RPC 2.0"]
        OC["vendor/openclaw-agents\n(Node/TS, dist MISSING, unbuilt)"]
    end

    DASH --> API --> SA
    VOICE --> JL
    SA --> GEM
    SA --> IE
    SA --> AR
    SA --> PR
    SA --> DB
    JL --> AR
    JL --> PR
    JL --> DB
    AR --> PM
    PR --> PM
    AR --> ACT --> CLI --> IM
    AR -.->|"openclaw_run (fails: dist missing)"| OC
```

---

## 3. Trace of Existing Tool Execution Paths

### A. `JarvisLive` (Voice / Desktop) — `main.py`
1. `JarvisLive.__init__` discovers actions (`main.py:812`) via `discover_actions()` and plugins (`main.py:820`) via `discover_plugins()`.
2. At `LiveConnectConfig` build time (`main.py:1251–1253`), **all** declarations are concatenated into one flat list: `TOOL_DECLARATIONS` (10) + `_action_registry.get_tool_declarations()` (37) + `_plugin_registry.get_tool_declarations()` (1) = **48 tools**.
3. `_execute_tool()` (`main.py:1393–1685`) checks `PermissionManager.assess()` (`main.py:1403`), handles inline tools directly, or dispatches via `loop.run_in_executor(...)` to `_action_registry.run()` (`main.py:1607`) or `_plugin_registry.run()` (`main.py:1655`).
4. Both `ActionRegistry.run()` (`core/action_loader.py:110`) and `PluginRegistry.run()` (`core/plugin_loader.py:103`) enforce `get_permission_manager().gate(...)`.
5. After `self_modify`, `main.py:1610–1639` hot-reloads both registries and sets `_pending_tool_refresh = True`.

### B. Dashboard Chat — `dashboard/integration/session_adapter.py`
1. `POST /api/v1/chat/messages` → `IntegrationAdapter.send_chat_message()` (`session_adapter.py:1470`).
2. Binds `confirm.bind()` approval bridge to capture Level 2/3 approval cards into `security_approvals` and Dashboard UI (`session_adapter.py:1406`).
3. Primary path builds **all** `actions_reg.get_tool_declarations() + plugins_reg.get_tool_declarations()` (`session_adapter.py:1774–1780`) and calls `core/gemini.py::call_with_tools()` (max 5 rounds, 25s timeout per round).
4. `_tool_exec()` (`session_adapter.py:1810–1838`) handles `recall_memory`, `save_memory`, `actions_reg.run()`, and `plugins_reg.run()`.
   - **Gap:** `Dashboard` exposes `actions` + `plugins` + hardwired `recall_memory`/`save_memory`, while the other 8 inline `JarvisLive` tools (`system_status`, `screen_process`, `close_camera`, `manage_monitor`, `sleep_jarvis`, `shutdown_jarvis`, `undo`, `consult_agency_specialist`) are **not** declared identically via a single shared catalog.
5. Fallback / `intelligence` mode calls `IntelligenceEngine.process_user_instruction()` (`session_adapter.py:1906`), which plans steps and verifies via `VerificationEngine`.

---

## 4. Existing MCP Servers, Client & Status Matrix

Status taxonomy strictly follows: `DISCOVERED` | `CONFIGURED` | `CONNECTED` | `TOOLS_DISCOVERED` | `EXECUTION_VERIFIED` (plus `UNBUILT` / `FAILED`).

| Server / Component | Transport | Location | Lifecycle State (Current Audit) | Notes |
|---|---|---|---|---|
| Unified MCP Gateway / Multi-Server Client | N/A | Does **not** exist | **MISSING (FAIL)** | `core/mcp_client.py` only instantiates a singleton factory `get_indian_market_mcp_client()` (L330). No JSON/YAML server registry, no dynamic namespace prefixing, no Streamable HTTP/SSE transport, no OAuth flow. |
| `indian-market-mcp` | stdio JSON-RPC 2.0 (`2024-11-05`) | `indian-market-mcp\` (`.venv`, `mcp 2.4.0`) | **CONFIGURED + TOOLS_DISCOVERED** *(prior session: `EXECUTION_VERIFIED`; current post-restart: not connected)* | 25 tools defined in `src/indian_market_mcp/server.py`. Wrapped by single meta-tool `indian_market_mcp` (`actions/indian_market_mcp_tool.py`). Lazily connects on first tool call or `status` probe. Dashboard backend is currently stopped (`PORT_8000: NOT LISTENING`). |
| `indian-market-mcp` REST API mode | HTTP (`--mode api`) | `indian-market-mcp\src\indian_market_mcp\rest_api.py` | **FAILED** | `fastapi` is **NOT INSTALLED** in `indian-market-mcp\.venv`. |
| `indian-market-mcp/claude_desktop_config.json` | stdio | `indian-market-mcp\claude_desktop_config.json` | **CONFIGURED (STALE)** | Points `cwd` to `C:\Users\ACER\AppData\Local\Claude-3p\local-agent-mode-sessions\...` and `command: "python"` (not `.venv\Scripts\python.exe`). Placeholder `YOUR_API_KEY_HERE`. |
| Vendored OpenClaw MCP Stack | Node/TS gateway + stdio/OAuth | `vendor\openclaw-agents\src\...` | **DISCOVERED / UNBUILT (NOT USABLE AS-IS)** | Contains extensive MCP code (`agent-bundle-mcp-*`, `gateway/node-mcp-*`, `infra/state-migrations.mcp-oauth-*`, `node-host/mcp.ts`, `security/audit-mcporter-registry.ts`), **but `dist/` does not exist**. `openclaw_run` fails its own `_setup_problem()` check (L89). Also targets SQLite + Postgres multi-family schemas (`state`, `agent`, `workboard`, `logbook`, `team-reports`). |

### Assessment of Vendored OpenClaw MCP Source
- **Usability:** **Not usable without a heavy Node/TS build** (`pnpm build`) and even then it is a **separate multi-channel AI gateway with its own database engine, OAuth store, and agent loop** — directly violating RIYA's principles (*"Do not introduce a second Agent Engine"* and *"Account for 8 GB RAM"*).
- **Recommended disposition:** Keep `vendor/openclaw-agents` strictly as **read-only reference / skill catalog** via `actions/openclaw_skills.py`. Do **not** build or run it as RIYA's MCP gateway.

---

## 5. Existing Tools Inventory & Duplicate Map

### Total Existing RIYA Tools (AST-verified)
- **Inline `TOOL_DECLARATIONS` (`main.py`):** **10** — `consult_agency_specialist`, `system_status`, `screen_process`, `close_camera`, `manage_monitor`, `sleep_jarvis`, `shutdown_jarvis`, `save_memory`, `recall_memory`, `undo`
- **Auto-discovered `actions/*.py` (`TOOL` dict):** **37**
  - *Automation/Desktop:* `open_app`, `computer_control`, `computer_settings`, `desktop_control`, `start_gesture_control`, `stop_gesture_control`, `external_control`, `phone_control`, `reminder`
  - *Browser/Web/Media:* `browser_control`, `crm_browser_agent`, `web_search`, `flight_finder`, `youtube_video`, `analyze_youtube_video`, `play_background_music`, `media_generate`
  - *Files/Code/Dev:* `file_controller`, `file_processor`, `code_helper`, `dev_agent`, `auto_install_tool`, `game_updater`, `work_controller`
  - *Memory/Self/Plugins:* `save_boss_details`, `self_learn`, `self_modify`, `system_inventory`, `manage_plugins`, `openclaw_skills`, `openclaw_run`
  - *Comms/Email/Info/Finance:* `send_message`, `email_security`, `weather_report`, `get_exact_location`, `mutual_fund_market`, `indian_market_mcp`
- **Active `plugins/*.py` (`PLUGIN` dict):** **1** — `smart_notifications`
- **Bundled `indian-market-mcp` Tools (25, exposed behind 1 meta-tool `indian_market_mcp`):**
  - *NSE (6):* `get_nse_quote`, `get_nse_index_quote`, `get_nse_historical`, `get_nse_market_breadth`, `get_nse_sectors`, `search_nse_symbols`
  - *AMFI MF (5):* `get_mf_nav`, `search_mf`, `get_mf_by_house`, `get_mf_by_category`, `get_mf_scheme_master`
  - *Yahoo Finance (7):* `get_yahoo_quote`, `get_yahoo_quotes_batch`, `get_yahoo_historical`, `get_yahoo_historical_range`, `get_yahoo_index_quote`, `get_yahoo_fundamentals`, `get_yahoo_options`
  - *Alpha Vantage (6):* `get_av_quote`, `get_av_historical`, `search_av_symbols`, `get_av_overview`, `get_av_financials`, `get_av_earnings`
  - *Utility (1):* `clear_cache`

### Duplicate & Overlap Map (Existing Tools vs Proposed MCP Servers)

| Domain | Existing RIYA Tools | Proposed MCP Equivalent | Overlap / Decision |
|---|---|---|---|
| **Indian Markets & Mutual Funds** | `mutual_fund_market` (mfapi.in + Yahoo v8) + `indian_market_mcp` (25 tools) | `indian-market-mcp` (NSE/AMFI/Yahoo/AV) | **DUPLICATE** — `mutual_fund_market` overlaps `get_mf_nav`, `search_mf`, `get_yahoo_index_quote`. Keep `indian-market-mcp` canonical for stocks/NSE/AV/historical; keep `mutual_fund_market` as lightweight fallback only when MCP is offline (or retire duplicate prompts). |
| **Browser Automation** | `browser_control` (115 KB Playwright + CDP + `get_media_state`), `crm_browser_agent` | Playwright MCP / Chrome DevTools MCP | **HIGH DUPLICATE** — Do **not** add Playwright MCP on 8 GB RAM; it spawns a second Node+Chromium stack competing with RIYA's persistent Playwright context. |
| **Filesystem** | `file_controller` (35 KB, home-sandboxed + Recycle Bin), `file_processor` (45 KB, `.xlsx`/`.docx`/`.pdf`/`.csv`) | Filesystem MCP (`@modelcontextprotocol/server-filesystem`) | **HIGH DUPLICATE** — Existing tools already integrate `PermissionManager` path checks and Recycle Bin undo. Only add MCP filesystem if scoped strictly to an external/isolated workspace directory. |
| **Desktop / GUI** | `computer_control` (123 KB UIA), `computer_settings`, `desktop_control`, `open_app` | Windows MCP / Computer-Use MCP | **DUPLICATE** — No benefit over existing native UIA implementation. |
| **Web Search / Fetch** | `web_search` (25 KB, search/browse/summarize/SSRF guard) | Fetch MCP / Brave Search MCP | **PARTIAL OVERLAP** — Fetch MCP is optional only if cleaner Markdown extraction is needed beyond `web_search`. |
| **Memory** | `save_memory`, `recall_memory`, `save_boss_details`, `self_learn` (`memory/security.db` + `long_term.json`) | Knowledge Graph / Memory MCP | **DO NOT DUPLICATE** — Principle requires preserving RIYA's current Memory Manager and SQLite DB. |
| **Database (SQLite)** | Direct `sqlite3` inside `security/database.py` (no model-facing SQL tool) | Read-only SQLite MCP (`--read-only`) | **MISSING** — Only expose read-only queries against non-credential tables (never `admin_users`, `oauth_tokens`, `sessions`). |
| **Git / GitHub** | **None** (`git` & `gh` CLIs exist on host, no RIYA tool wrapper) | Official GitHub MCP (Streamable HTTP / local) or scoped Git MCP | **MISSING (High Value)** — Clean greenfield capability with zero duplication. |
| **OpenClaw Tools** | `openclaw_skills` (read-only Markdown catalog), `openclaw_run` (broken: `dist` missing) | OpenClaw MCP | **UNUSABLE / OVERLAPS** — Keep `openclaw_skills` read-only; do not build OpenClaw runtime. |

---

## 6. Missing Capabilities

1. **Unified Multi-Server MCP Registry & Gateway (`core/mcp_gateway.py`):** Config-driven server registry (`config/mcp_servers.json`), lifecycle states (`DISCOVERED`/`CONFIGURED`/`CONNECTED`/`TOOLS_DISCOVERED`/`EXECUTION_VERIFIED`/`FAILED`), idle shutdown for 8 GB RAM, and per-server health probes.
2. **Streamable HTTP Transport (Remote MCP):** Needed for remote servers (e.g., GitHub hosted MCP) without installing heavy local runtimes. Main Python currently lacks `mcp` SDK (`main: mcp NOT INSTALLED`).
3. **Scoped / Lazy Tool Exposure:** Mechanism to expose only relevant MCP toolsets per request/domain instead of stuffing all 48+ tools (plus N MCP tools) into every Gemini prompt.
4. **MCP Cancellation (`notifications/cancelled`) & Hard Per-Server Resource Limits:** `StdioMCPClient` times out client-side (`ev.wait(timeout)`) but does not send `notifications/cancelled` to stop long-running server work.
5. **Per-Tool Risk Classification for MCP Tools:** `PermissionManager` currently classifies by top-level action name only (`indian_market_mcp` → `READ_ONLY`), not by `(server_name, mcp_tool_name)`.
6. **Git / GitHub Read/Write Integration** (with approval gate on pushes/PRs/issues/deletes).
7. **Read-Only Structured DB Query Tool** (strict table allowlist, never auth/token tables).

---

## 7. Security Findings

| Severity | Finding | Location | Risk |
|---|---|---|---|
| **HIGH** | **Full environment inheritance to MCP child processes** | `core/mcp_client.py:79–83` | `os.environ.copy()` leaks every host/RIYA secret (API keys, tokens, credentials) into every future stdio MCP server. Must switch to strict env allowlist per server. |
| **HIGH** | **Coarse blanket `READ_ONLY` risk for `indian_market_mcp`** | `core/permission_manager.py:78` | Every tool invoked through `indian_market_mcp` — including `clear_cache` (state mutation) or any future write tool on a generic MCP wrapper — bypasses approval checks. MCP tools must be classified per `(server, tool)` and default to `HIGH` (fail-safe) unless explicitly allowlisted `READ_ONLY`. |
| **MEDIUM** | **No credential vault separation / plaintext JSON config** | `config/api_keys.json`, `indian-market-mcp/.env` | Keys live in plaintext files (`config/api_keys.json` has `gemini_api_key`; `indian-market-mcp/.env` has `ALPHA_VANTAGE_API_KEY`). No OS Credential Manager / DPAPI wrapper for future MCP OAuth tokens. *(Note: `security/database.py` has `oauth_tokens` table & `config/master_security.key`, 32 bytes.)* |
| **MEDIUM** | **Name mismatch between `self_modify` tool and `_SELF_GATED` set** | `actions/self_modifier.py` vs `core/permission_manager.py:71` | `_SELF_GATED` lists `"self_modifier"` while registered `TOOL["name"]` is `"self_modify"`. It currently fails safe to `HIGH`, which is safe, but indicates drift between tool names and policy sets. |
| **MEDIUM** | **Silent non-detection of MCP `isError=True` in `core/gemini.py`** | `core/mcp_client.py:306` vs `core/gemini.py:800` | `call_tool()` returns `"MCP tool '<name>' error: ..."`, which does **not** match `out_low.startswith(("browser error", "tool ", "failed", "rejected", "error", ...))`. Tool errors can be mislogged as `status: "success"`. |
| **LOW** | **Stale `claude_desktop_config.json` path & placeholder secret** | `indian-market-mcp/claude_desktop_config.json:4–9` | Points to an external Claude-3p session folder and `command: "python"` instead of `.venv\Scripts\python.exe`. |
| **LOW** | **Prompt-injection boundary for external MCP tool output** | General MCP integration | External MCP tool outputs (GitHub issues, web fetch, PR comments) must be treated as untrusted data (just like `openclaw_skills` / `consult_agency_specialist` already do). |

**Positive Security Controls Already Present:**
- `PermissionManager.assess()` blocks credential paths, credential-disclosure text, and path traversal outside `HOME_DIR` / `BASE_DIR` (`core/permission_manager.py:248–268`).
- `core/gemini.py:818–822` redacts arg keys containing `key`, `token`, `password`, `secret`, `auth` in `tool_trace`.
- `Dashboard` enforces CSRF + RBAC + 2FA TOTP + `confirm.bind()` ApprovalCenter popups.

---

## 8. Dependency & Import Failures / Gaps

| Environment / File | Check Result | Details |
|---|---|---|
| Main RIYA Python (`3.13.17`) | **GAP** | `mcp` SDK: **NOT INSTALLED**. Installed: `httpx 0.29.0`, `google-genai 2.34.0`, `playwright 1.66.0`, `fastapi 0.115.0`, `uvicorn 0.30.0`, `pydantic 2.14.4`. |
| `indian-market-mcp\.venv` (`3.13.17`) | **PARTIAL** | Installed: `mcp 2.4.0`, `httpx 0.29.0`, `curl_cffi 0.17.1`, `pandas 3.1.2`, `numpy 2.5.5`, `pydantic 2.14.4`, `yfinance 1.9.0`, `uvicorn 0.58.0`. **Missing: `fastapi`** (`--mode api` and `--mode both` fail on import; stdio mode works). |
| `session_adapter.py:1848` | **MINOR BUG** | Checks `payload.get("status") == "ok"` after `core/gemini.py` was upgraded to emit `"success"`, causing `progress_steps` to store `"success"` rather than `"completed"`. |
| `core/mcp_client.py` + `core/gemini.py:800` | **MINOR BUG** | `"mcp tool "` error prefix not caught by `core/gemini.py` failure matcher. |
| `vendor/openclaw-agents` | **UNBUILT** | `dist/` directory missing (`openclaw_run` fails). Node `v26.15.0` and pnpm `12.29.0` are installed. |
| `indian-market-mcp\.venv\...\pwiz.py` | **PRE-EXISTING** | Previously noted third-party syntax/lint failure affecting `tests/test_step2a_foundation.py`. |

---

## 9. Error, Timeout, Cancellation & Verification Propagation

| Mechanism | `JarvisLive` (`main.py`) | Dashboard (`core/gemini.py` + `session_adapter.py`) | `StdioMCPClient` (`core/mcp_client.py`) |
|---|---|---|---|
| **Exceptions** | Caught in `_execute_tool()` (L1661) → `"Tool '{name}' failed: {e}"` + `speak_error()` | Caught in `call_with_tools()` (L780–785) → `status="failed"` / `"timeout"` | Reader thread fails waiters on EOF/error; JSON-RPC `error` raises `RuntimeError` |
| **Timeouts** | Relies on blocking `run_in_executor` (no uniform per-tool timeout wrapper!) | `timeout_ms=25000` for Gemini HTTP call; **no** hard timeout around `executor_fn()` itself | `ev.wait(timeout=request_timeout_s)` (default `30s` for `indian-market-mcp`) |
| **Cancellation** | None per active tool call | None per active tool call | **Missing:** does not send MCP `notifications/cancelled` after timeout; stale late response is popped/ignored |
| **Structured Verification** | Passes string result directly to Gemini Live | Parses `[STATUS: ...]` tags in `core/gemini.py` (L789–815) & `VerificationEngine` (L69–82); misses `"MCP tool ... error:"` | Distinguishes `connected` vs `initialized` vs `tools_cache`, checks `res.get("isError")` |

---

## 10. Measured RAM & Process Overhead

### Host Snapshot A (Active Stack Running — before server restart)
- **OS:** Microsoft Windows 10 Pro `10.0.19045`
- **Total Physical RAM:** **`7.92 GB`**
- **Free Physical RAM:** **`1.69 GB`** (~78.7% utilized!)
- **Key Processes:**
  - `chrome.exe` (multiple renderers + GPU + audio/storage): **~1.7 GB+** combined (largest single renderer: `499.2 MB`, main: `229.7 MB`, GPU: `170.3 MB`)
  - `msedge.exe` + `msedgewebview2.exe`: **~500 MB+** combined (`171.3 MB` main Edge, `91 MB` renderer, WebView2 renderers `72.9 MB` / `67.2 MB`)
  - `python.exe start_riya.py`: **`146.3 MB`** working set

### Host Snapshot B (Post-Restart, RIYA Backend Stopped)
- **Total Physical RAM:** **`7.92 GB`**
- **Free Physical RAM:** **`2.24 GB`**
- `PORT_8000`: NOT LISTENING; `PORT_9222`: NOT LISTENING
- `msedge.exe` + `msedgewebview2.exe` + `chrome.exe` still dominate RAM usage.

### RAM Budget Implication (8 GB Machine)
- **Safe headroom for MCP servers:** **≤ 250–400 MB total** across all active MCP child processes combined.
- **Keep lazy + idle-unload:** Spawn stdio MCP servers **on demand** and terminate idle ones after e.g. `5–10 min` inactivity.
- **Do NOT run concurrently:**
  - OpenClaw Node/TS gateway (heavy Node + Postgres/SQLite)
  - A second Playwright MCP Chromium instance (would add 400–800 MB RAM!)
  - Multiple heavy `npx` Node MCP servers sitting idle

---

## 11. Recommended MCP Connection Order

1. **Tier 1 — Fix & Harden Existing `indian-market-mcp` (Local stdio, already present):**
   - Zero new installs; smallest delta. Add per-tool risk allowlist, env allowlist, `"mcp tool "` error detection, `notifications/cancelled`, idle auto-shutdown.
2. **Tier 2 — GitHub MCP (Remote Streamable HTTP, *not* local Node/Docker):**
   - Zero duplicate with existing RIYA tools; near-zero local RAM overhead (remote HTTP vs local child process); high developer value; require approval for writes/PRs/issues. *(Alternative: read-only local `gh` / `git` MCP wrapper with zero Node overhead.)*
3. **Tier 3 — Read-Only SQLite / Project Docs Inspector (Tiny local stdio):**
   - Optional narrow read-only query tool strictly excluding `admin_users`, `oauth_tokens`, `sessions`, `auth_events`.
4. **Defer / Do NOT Connect:**
   - **Playwright MCP** (duplicate of `browser_control.py`, high RAM cost).
   - **Generic Filesystem MCP** (duplicate of `file_controller.py` + `file_processor.py`).
   - **Memory / Knowledge Graph MCP** (violates single Memory Manager + SQLite principle).
   - **OpenClaw Node/TS Gateway** (unbuilt, duplicates agent engine, high RAM cost).

---

## 12. Phase 1 Implementation Design (Proposal Only — Awaiting Approval)

Design preserves `JarvisLive`, `MemoryManager` + `memory/security.db`, `ActionRegistry`, `PluginRegistry`, `PermissionManager`, and `IntegrationAdapter` — **no second agent engine, no duplicate tool registry**.

1. **Extend `core/mcp_client.py` → Minimal Unified `MCPGateway` (still zero heavy deps):**
   - Keep `StdioMCPClient` (with **strict env allowlist**, `notifications/cancelled` on timeout, idle TTL shutdown, and explicit lifecycle states: `DISCOVERED`, `CONFIGURED`, `CONNECTED`, `TOOLS_DISCOVERED`, `EXECUTION_VERIFIED`, `FAILED`).
   - Add lightweight `StreamableHTTPMCPClient` using existing `httpx 0.29.0` (already installed in main Python!) — avoids needing the full `mcp` SDK in main Python unless OAuth/sampling is later required.
   - Read declarative server definitions from **`config/mcp_servers.json`** (enabled/disabled, transport `stdio`|`http`, command/url, `env_allowlist`, `idle_ttl_s`, `default_risk`, `read_only_tools`).
   - Store any secret token references as **env/vault key names only** (never plaintext tokens inside `config/mcp_servers.json`).
2. **Expose Through Existing Single Registry (No Duplicate Registry):**
   - Register **one** lightweight router action (`mcp_gateway` — or evolve `indian_market_mcp` cleanly while keeping an alias for backward compatibility) **plus** a **per-request domain filter** in `session_adapter.py` / `main.py` so only matching server tool schemas are injected on demand (never dumping 100+ MCP tools into every LLM turn).
3. **Granular Permission Gate:**
   - Update `PermissionManager.assess()` to accept `(server, tool)` metadata and classify each MCP tool individually: **default `HIGH` (approval required)** unless explicitly listed in that server's `read_only_tools` allowlist.
   - Preserve `core.confirm` / Dashboard ApprovalCenter popup for every mutating or external side-effect MCP call.
4. **Fix Two Existing Wiring Bugs:**
   - Recognize `"mcp tool "` prefix as `failed` in `core/gemini.py:800` and handle `[STATUS: ...]` consistently.
   - Update `session_adapter.py:1848` to treat both `"ok"` and `"success"` as `"completed"` in `progress_steps`.
5. **Memory & RAM Guardrails (8 GB):**
   - Lazy connect on first relevant request; idle disconnect after `300s`; hard cap on max concurrent stdio child processes (e.g., `2`).
6. **Honest Telemetry:**
   - Upgrade `/api/v1/mcp/status` (`probe_mcp()`) to report exact per-server lifecycle state (`DISCOVERED` / `CONFIGURED` / `CONNECTED` / `TOOLS_DISCOVERED` / `EXECUTION_VERIFIED` / `FAILED`), PID/RAM estimate, `tool_count`, and `last_error` — never claiming `CONNECTED` merely from config presence.

---

*Audit completed in strict read-only mode. No source code, dependencies, configs, databases, or running services were modified. Waiting for explicit approval before Phase 1 implementation.*
