# RIYA–BOSS Staging Validation Report (`https://test.freedomlifex.in`)

> **Status: `BLOCKED` (External Deployment & Account Access Unavailable)**
>
> Staging is **live and healthy** as a standalone BOSS Express + MySQL instance, but the Option C+ bridge (`boss-riya-bridge.js`, `public/boss-riya-chat.js`, RIYA FastAPI service, and `RIYA_BOSS_BRIDGE_SECRET`) cannot be deployed or tested from this environment because no VPS SSH access, GitHub push/deploy token, or authorized staging test accounts exist locally. Zero staging mutations or authorization bypasses were attempted.

**Validated On:** 2026-12-22
**Target URL:** `https://test.freedomlifex.in`

---

## 1. Live Read-Only Probes Executed

| Probe | Result | Notes |
|---|---|---|
| `GET https://test.freedomlifex.in/api/health` | **HTTP 200** | `ok: true`, `keys: 117`, `version: 104`, `build: "011082388-7300777"`, `gate: "85df97203207"`, `storage.mode: "mysql"`, `unsavedStores: 0`, `failing: false`, `records: 107`, `lastError: null` |
| `GET https://test.freedomlifex.in/api/ria/v1/health` | **HTTP 401 Unauthorized** | Unauthenticated probe rejected properly; confirms no anonymous exposure of `/api/ria/v1/*` |
| Local env credential check (`STAGING\|SSH\|FINOWISE\|BOSS_TEST\|CRM_USER\|CRM_PASS\|RIYA_BOSS`) | **None present** | Zero VPS SSH keys, staging login accounts, or bridge secrets exist on this machine |

---

## 2. Deployment Architecture Inspected from Repository

From [TEST-SUBDOMAIN.md](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/TEST-SUBDOMAIN.md), [app.env.example](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/deploy/test-subdomain/app.env.example), and [finowise-test.service](file:///E:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/finowise-boss-test-6025091/deploy/test-subdomain/finowise-test.service):

| Component | Configured Staging Value |
|---|---|
| Linux user | `finowise-test` |
| App directory | `/home/finowise-test/app` |
| Data directory | `/home/finowise-test/data/` (production MySQL/JSON strictly isolated) |
| Node port | `3001` (`HOST=127.0.0.1`) |
| systemd unit | `finowise-test.service` |
| Secrets file | `/home/finowise-test/app.env` (`chmod 600`, owner `finowise-test`) |
| Existing env vars | `PORT`, `HOST`, `CRM_DB_FILE`, `CRM_USERS_DB`, `CRM_API_KEY`, `CRM_SESSION_SECRET` |
| **Missing Option C+ env vars** | `RIYA_BOSS_BRIDGE_SECRET`, `RIYA_INTERNAL_URL`, `BOSS_INTERNAL_URL` |
| **Must stay UNSET on staging/prod** | `BOSS_BRIDGE_ALLOW_TEST_USERS` |

*Note:* The Option C+ RIYA FastAPI service does not yet have a systemd unit under `deploy/`; one must be provisioned alongside `finowise-test.service` (bound strictly to `127.0.0.1`, sharing the same `RIYA_BOSS_BRIDGE_SECRET` via `EnvironmentFile` with `chmod 600`).

---

## 3. Staging Validation Checklist (Pending Owner Execution / Access)

| # | Check | Status | Remaining Dependency |
|---:|---|---|---|
| 1 | Deploy updated BOSS (`server.js`, `boss-riya-bridge.js`, `public/boss-riya-chat.js`, `public/index.html`) to `finowise-test` | **BLOCKED** | VPS SSH / `deploy` branch push access |
| 2 | Deploy RIYA FastAPI service bound to `127.0.0.1` with `RIYA_MULTI_USER_MODE=true` & `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false` | **BLOCKED** | VPS SSH / systemd unit & Python venv |
| 3 | Configure `RIYA_BOSS_BRIDGE_SECRET` (`openssl rand -hex 32`) in `/home/finowise-test/app.env` and RIYA env; keep `BOSS_BRIDGE_ALLOW_TEST_USERS` **unset** | **BLOCKED** | Owner secret management |
| 4 | Authenticate and verify `/api/ria/v1/health` returns `200 LIVE` | **BLOCKED** | Steps 1–3 + Admin test login |
| 5 | Test Admin, Manager, RM, and Ops role scoping (`access.js`) against real staging MySQL records | **BLOCKED** | 4 authorized staging test accounts |
| 6 | Validate real BOSS Employee Chat (`chat.db`) remains separate and operational | **BLOCKED** (local Playwright `chat.js`: **PASS**) | Staging accounts |
| 7 | Validate multi-user memory, goals, approvals, and `boss_create_task` | **BLOCKED** (local dual-server: **PASS**) | Staging accounts |
| 8 | Validate browser UI click-through for SOP citations, portfolio+market MCP, and screenshot display | **BLOCKED** | Staging browser session |

---

## 4. Exact Owner Actions Required to Close BLK-2

1. Provide SSH/deployment access (or push approved commits to the staging `deploy` branch) for `finowise-test` (`test.freedomlifex.in`, port `3001`).
2. Add the RIYA FastAPI service behind `127.0.0.1` with `RIYA_MULTI_USER_MODE=true`, `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`, and the Gemini API key.
3. Generate a unique `RIYA_BOSS_BRIDGE_SECRET` (`openssl rand -hex 32`) into both `/home/finowise-test/app.env` and RIYA's env file; confirm `BOSS_BRIDGE_ALLOW_TEST_USERS` is **unset**.
4. Provide 4 authorized non-production test accounts (**Admin**, **Manager**, **RM**, **Ops**) with representative staging test records and SOP PDFs mounted.
5. Re-run the staging validation checklist above (plus Playwright smoke against `https://test.freedomlifex.in`) and verify zero unexpected `memory/security.db` or staging MySQL mutations.
