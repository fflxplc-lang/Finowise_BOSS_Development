# RIYA + BOSS — Active Project Discovery & Validation Preparation Report

> **Mode:** Strict read-only inspection. Zero source changes, config edits, installs, restarts, deployments, or database modifications were performed. Zero secret values were printed or recorded.

**Inspected:** 2026-12-22

---

## 1. Exact Active Project Root Paths

The active BOSS + RIYA Option C+ integration is deployed across **two sibling directories** (not a single git monorepo — **neither folder contains `.git`**):

| Component | Exact Absolute Path | Git Repo / Branch / SHA | Role |
|---|---|---|---|
| **RIYA (Active Antigravity Workspace)** | `E:\combain with boss\Nova newww AOI COMB\Nova newww AOI Boss Com` | **No `.git` directory** | Primary AI assistant, FastAPI gateway, single `ActionRegistry`/`PluginRegistry`, MCP clients, memory, React dashboard |
| **BOSS (Integrated Working Copy)** | `E:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091` | **No `.git` directory** | Authoritative business app (Express + JSON/MySQL + `users.db` + `chat.db`), Option C+ bridge (`boss-riya-bridge.js`), AI drawer adapter (`public/boss-riya-chat.js`), `ria_engine`, 321 Playwright suites |
| **Parent Folder** | `E:\combain with boss\Nova newww AOI COMB` | **No `.git` directory** | Container holding both sibling projects |

*(Also present on disk, unrelated to this active Option C+ workspace: `E:\NOVA-AI`.)*

---

## 2. Evidence Confirming This Is the Merged Option C+ Project (`VERIFIED`)

| Requirement | Status | Direct Source Evidence |
|---|---|---|
| BOSS remains authoritative business application | **VERIFIED** | [server.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/server.js#L4666) (`riaEngineScope(user)` via `access.js`); [server.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/server.js#L7930) (`require('./boss-riya-bridge')`) |
| RIYA remains primary AI assistant | **VERIFIED** | [index.html](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/public/index.html#L19) loads `/boss-riya-chat.js`; [index.html](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/public/index.html#L67909-L67910) routes `aiSend()` to `window.bossRiyaChat.tryHandleChat(q)` while preserving instant `bossPageOpenIntent` ([L67888-L67892](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/public/index.html#L67888-L67892)) |
| Fail-closed HMAC bridge (`X-RIYA-Boss-Assertion`) | **VERIFIED** | [boss-riya-bridge.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/boss-riya-bridge.js#L23-L51) (`min 16 chars`, returns `NOT_CONFIGURED`/`503` when unset); [boss_bridge.py](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/security/boss_bridge.py#L31-L86); [boss_crm_tools.py](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/actions/boss_crm_tools.py#L9-L22) |
| Test-user bypass gated strictly behind explicit env flag | **VERIFIED** | [boss-riya-bridge.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/boss-riya-bridge.js#L230) (`process.env.BOSS_BRIDGE_ALLOW_TEST_USERS === '1'`); must stay **unset** on staging/prod |
| Single `ActionRegistry` & `PluginRegistry` (zero duplicates) | **VERIFIED** | Exactly 1 `class ActionRegistry:` (`core/action_loader.py:71`, loads primary `TOOL` + `EXTRA_TOOLS` from `actions/boss_crm_tools.py:317`); exactly 1 `class PluginRegistry:` (`plugins/registry.py:52`); [session_adapter.py](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/dashboard/integration/session_adapter.py#L2176-L2177) uses `self._get_actions()` / `self._get_plugins()` |
| Existing skills, plugins, MCP servers intact | **VERIFIED** | Present on disk: `core/action_loader.py`, `plugins/smart_notifications.py`, `core/mcp_client.py`, `indian-market-mcp/`, `mcp/playwright/node_modules/@playwright/mcp/cli.js`; background pre-warm wired in [dashboard/server.py](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/dashboard/server.py#L600-L606) (`RIYA_PREWARM_MCP`) |
| BOSS Employee Chat remains separate on `chat.db` | **VERIFIED** | [server.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/server.js#L5453) & [chat.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/chat.js#L37-L67) (`CRM_CHAT_DB` or `path.join(dataDir, 'chat.db')` via `node:sqlite` `DatabaseSync`) |
| Zero DB copying | **VERIFIED** | `actions/boss_crm_tools.py` proxies authenticated requests to `BOSS_INTERNAL_URL` scoped via `access.js` |

---

## 3. Entry Points & Startup Commands

| Service | Entry Point | Default Port | Startup Command |
|---|---|---:|---|
| **BOSS Backend + Static Frontend** | `E:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091\server.js` | `3000` (local) / `3001` (staging) | `npm start` (`node server.js`) |
| **BOSS Optional `ria_engine`** | `ria_engine/server.py` | `8765` | `python -m ria_engine.server` (`python3` on Linux) |
| **RIYA Backend + Unified Server** | `E:\combain with boss\Nova newww AOI COMB\Nova newww AOI Boss Com\start_riya.py` & `dashboard/server.py` | `8000` | `python start_riya.py` (or `--dev` with Vite) |
| **RIYA Frontend (React + Vite)** | `E:\combain with boss\Nova newww AOI COMB\Nova newww AOI Boss Com\package.json` | `3000` (dev) | `npm run dev:vite` / `npm run build` |

---

## 4. Current Running Status & Open Ports (`VERIFIED`)

- **Running `node` / `python` / `uvicorn` / `vite` dev processes:** **None** (0 running locally).
- **Listening TCP ports in `3000–9000`:** Only Windows OS services (`5040` PID `6196`, `7680` PID `11652`). Neither BOSS (`3000`/`3001`) nor RIYA (`8000`) is running locally right now.

---

## 5. BLK-2 Staging Readiness Audit (`https://test.freedomlifex.in`)

| Item | Status | Observed Evidence |
|---|---|---|
| `GET https://test.freedomlifex.in/api/health` | **VERIFIED** | `HTTP 200` — `ok: true`, `keys: 117`, `version: 104`, `build: "011082388-7300777"`, `gate: "85df97203207"`, `storage.mode: "mysql"`, `unsavedStores: 0`, `failing: false`, `records: 107`, `lastError: null` |
| `GET https://test.freedomlifex.in/api/ria/v1/health` | **BLOCKED (401)** | `HTTP 401 Unauthorized` (unauthenticated; bridge not verified live on staging) |
| BOSS staging deploy files | **VERIFIED (exist)** | `deploy/test-subdomain/{setup.sh,autodeploy.sh,install-autodeploy.sh,finowise-test.service,nginx.conf,app.env.example}` (`PORT=3001`, `HOST=127.0.0.1`, nginx proxy `http://127.0.0.1:3001`) |
| RIYA container deploy file | **VERIFIED (exists)** | `RIYA/Dockerfile` sets `RIYA_MULTI_USER_MODE=true`, `RIYA_ENFORCE_PLAN_REGISTRY=true`, `RIYA_ALLOW_LOCAL_AUTO_LOGIN=false`, `RIYA_SHOW_DEV_LOGIN=false`, `RIYA_ALLOW_PYTHON_EXEC=false`, `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`, `RIYA_PLAYWRIGHT_SSRF_PROXY=true`, `RIYA_PLAYWRIGHT_ALLOW_LOCALHOST=false` |
| RIYA staging systemd unit | **NOT FOUND** | `RIYA/deploy/` contains Windows installer + nginx/Caddy examples only — no `riya-boss-api.service` unit yet |
| Local env vars / secrets / SSH / test accounts | **BLOCKED (missing)** | Zero env vars matching `RIYA\|BOSS\|CRM\|GEMINI\|PLAYWRIGHT\|STAGING\|SSH\|ALPHA\|OLLAMA` set in current shell; only `.env.example` exists (no live `.env` in either root) |

### Exact Relevant Environment Variable Names (Names Only — Never Values)
- **BOSS (`deploy/test-subdomain/app.env.example` + `boss-riya-bridge.js`):** `PORT`, `HOST`, `CRM_DB_FILE`, `CRM_USERS_DB`, `CRM_CHAT_DB`, `CRM_API_KEY`, `CRM_SESSION_SECRET`, `CRM_STORAGE`, `CRM_MYSQL_DATABASE`, `RIYA_BOSS_BRIDGE_SECRET`, `RIYA_INTERNAL_URL`, `BOSS_INTERNAL_URL` *(keep `BOSS_BRIDGE_ALLOW_TEST_USERS` **unset**)*
- **RIYA (`.env.example` + `dashboard/server.py` + `security/boss_bridge.py`):** `APP_URL`, `GEMINI_API_KEY`, `RIYA_BOSS_BRIDGE_SECRET`, `BOSS_INTERNAL_URL`, `RIYA_MULTI_USER_MODE`, `RIYA_ALLOW_HOST_LOCAL_ACTIONS`, `RIYA_PREWARM_MCP`, `RIYA_ALLOW_PYTHON_EXEC`, `RIYA_ALLOW_LOCAL_AUTO_LOGIN`, `RIYA_SHOW_DEV_LOGIN`, `RIYA_ALLOW_SELF_REGISTRATION`, `RIYA_ALLOWED_ORIGINS`, `RIYA_TRUSTED_PROXY`, `RIYA_ENFORCE_PLAN_REGISTRY`, `RIYA_PLAYWRIGHT_HEADLESS`, `RIYA_PLAYWRIGHT_ALLOW_LOCALHOST`, `RIYA_PLAYWRIGHT_MAX_SESSIONS`, `RIYA_PLAYWRIGHT_SSRF_PROXY`, `RIYA_BOOTSTRAP_ADMIN_USER`, `RIYA_BOOTSTRAP_ADMIN_PASSWORD`, `MCP_ALLOW_LOCAL_NO_AUTH`, `MCP_ALLOWED_ORIGINS`, `MCP_API_TOKEN`

### Exact Commands for BLK-2 Validation (Run on VPS / Owner Host — Do Not Paste Secrets in Chat)
```bash
# 1. Read-only health probe from your machine
curl -i https://test.freedomlifex.in/api/health
curl -i https://test.freedomlifex.in/api/ria/v1/health

# 2. On staging VPS (finowise-test), verify existing app.env keys ONLY (no values)
ssh root@187.127.179.203 "cut -d= -f1 /home/finowise-test/app.env | sort -u"

# 3. Verify staging services & port 3001
ssh root@187.127.179.203 "systemctl status finowise-test --no-pager; ss -ltnp | grep -E ':3001|:8000'"

# 4. Generate a fresh bridge secret on VPS (write directly to secret store, do not paste into chat)
openssl rand -hex 32
```
Then, once **Admin / Manager / RM / Ops** test accounts and the RIYA systemd unit (`127.0.0.1:8000`, `RIYA_MULTI_USER_MODE=true`, `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`, `RIYA_PREWARM_MCP=1`, `RIYA_BOSS_BRIDGE_SECRET` shared, `BOSS_BRIDGE_ALLOW_TEST_USERS` **unset**) are deployed, authenticate in a browser at `https://test.freedomlifex.in` and verify `/api/ria/v1/health`, role scoping (`access.js`), Employee Chat (`chat.db`), approvals, memory, and goals.

---

## 6. BLK-3a Playwright & Linux CI Readiness Audit

| Item | Status | Direct Evidence |
|---|---|---|
| `tests/run.sh` | **VERIFIED (exists)** | `E:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091\tests\run.sh` |
| `tests/parallel.sh` | **VERIFIED (exists)** | `E:\combain with boss\Nova newww AOI COMB\finowise-boss-test-6025091\tests\parallel.sh` |
| `tests/package.json` | **VERIFIED (exists)** | Dev-only `playwright-core: "1.49.1"` (`npm test` → `bash run.sh`, `npm run all` → `bash parallel.sh`) |
| `tests/playwright.config.{js,ts}` | **NOT FOUND** | Custom runner scripts (`run.sh` / `parallel.sh`), no `@playwright/test` config file |
| `ria-ai-fallback.js` & `<=50 ms` check | **VERIFIED (exists)** | [ria-ai-fallback.js](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/tests/suites/ria-ai-fallback.js#L439-L468) — measures `performance.now()` around `await aiSend()` (`r.ms > 50` at L458 `"DWT dikhao"` & L466 `"open DWT"`) |
| Suite counts | **VERIFIED** | `29` mandatory `ria-*.js` suites (`321` total `.js` suites in `tests/suites/`) |
| Existing `.work/` artifacts | **VERIFIED (exist)** | `tests/.work/{report-order,serial,ria-engine-suite.sqlite,ria-plan-suite-4300.sqlite,ria-macro-4300.sqlite,ria-market-mf-4300.sqlite,ria-order-suite-4300.sqlite,ria-research-4300.sqlite}` |
| Linux CI workflow (`.github/workflows`, `.gitlab-ci.yml`, `Jenkinsfile`) | **NOT FOUND** | Zero CI workflows in either BOSS root or RIYA root |
| Local Chromium (Windows) | **VERIFIED** | `C:\Program Files\Google\Chrome\Application\chrome.exe` exists |
| Local Linux Chromium / WSL / Docker | **BLOCKED (absent)** | `/opt/pw-browsers/chromium-1194/chrome-linux/chrome` = `False`; `wsl.exe` unconfigured; `docker` not installed |

### Exact Commands for BLK-3a Validation (On Target Linux Host / CI Runner)
```bash
cd /path/to/finowise-boss-test-6025091
npm ci --omit=dev
cd tests
npm ci
# Ensure Chromium binary exists (or export BOSS_CHROME=/path/to/chrome)
npx playwright-core install chromium

# Run unchanged ria-ai-fallback (strict <=50 ms threshold preserved)
BOSS_PORT=4400 SUITE_TIMEOUT=180 ./run.sh ria-ai-fallback

# Or run all 29 mandatory ria-* suites
BOSS_PORT=4100 SUITE_TIMEOUT=180 ./run.sh $(ls suites/ria-*.js | xargs -n1 basename | sed 's/\.js$//' | tr '\n' ' ')
```
*Windows reference (Git Bash, already verified `28/29` clean + `ria-ai-fallback` cold timer only):*
```bash
cd "/e/combain with boss/Nova newww AOI COMB/finowise-boss-test-6025091/tests"
BOSS_PORT=4400 SUITE_TIMEOUT=180 BOSS_CHROME="/c/Program Files/Google/Chrome/Application/chrome.exe" ./run.sh ria-ai-fallback
```

---

## 7. Missing Access, Credentials & Dependencies (Names Only)

- **Git repo / source control:** Neither active directory has `.git` (cannot verify branch/commit SHA locally; confirm canonical git remotes before pushing to staging `deploy` branch).
- **BLK-2 missing:** VPS SSH / `deploy` branch push access, `riya-boss-api.service` systemd unit on staging, `RIYA_BOSS_BRIDGE_SECRET` configured in both services, `GEMINI_API_KEY` on staging RIYA, `RIYA_INTERNAL_URL`/`BOSS_INTERNAL_URL`, and 4 authorized staging accounts (**Admin**, **Manager**, **RM**, **Ops**).
- **BLK-3a missing:** Linux CI workflow (`.github/workflows/`), Linux Chromium runtime (`/opt/pw-browsers/chromium-1194/chrome-linux/chrome` or `BOSS_CHROME` pointing to `playwright-core` Chromium).

---

## 8. Risks & Blockers Summary

1. **Uncommitted / non-git working copies:** Without `.git` in either root, deploying manually risks overwriting or drifting from the staging git `deploy` branch (`build: 011082388-7300777`).
2. **Missing RIYA staging systemd unit:** `deploy/test-subdomain/` deploys BOSS only (`finowise-test.service`); RIYA must be added as a separate loopback service sharing `RIYA_BOSS_BRIDGE_SECRET`.
3. **No Linux CI runner locally:** `ria-ai-fallback` cold-render `<=50 ms` check cannot be marked Linux PASS until actually executed on Linux Chromium.

---

## 9. Verification Status Breakdown

- **VERIFIED:** Active sibling paths, Option C+ architecture & single registries, `chat.db` separation, fail-closed HMAC bridge, `RIYA_PREWARM_MCP`, `BOSS/deploy/test-subdomain/` configs, `RIYA/Dockerfile` hardened defaults, `https://test.freedomlifex.in/api/health` (`HTTP 200`, MySQL healthy), `tests/run.sh`, `tests/parallel.sh`, `tests/package.json`, `ria-ai-fallback.js` `<=50 ms` assertion, `29` mandatory / `321` total suites, local Chrome path, 0 running dev processes/ports.
- **NOT VERIFIED:** Git branch/SHA (no `.git`), RIYA staging systemd service (not yet created), live authenticated staging workflows across Admin/Manager/RM/Ops, Linux headless Chromium execution of `ria-ai-fallback`.
- **BLOCKED:** `BLK-2` (missing VPS SSH/deploy access, secret configuration, and staging test accounts; `/api/ria/v1/health` returns `401`) and `BLK-3a` Linux run (no WSL/Docker/Linux Chromium locally or CI workflow in repo).
