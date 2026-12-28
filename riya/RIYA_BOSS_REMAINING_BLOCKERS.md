# RIYA–BOSS Remaining Blockers

**Updated:** 2026-12-22

---

## Mandatory Blockers Preventing `PRODUCTION APPROVED`

| Priority | ID | Blocker | Type | Current Status |
|---|---|---|---|---|
| **P1** | `BLK-2` | Live staging validation on `https://test.freedomlifex.in` (Admin/Manager/RM/Ops, real MySQL, RIYA systemd unit + `RIYA_BOSS_BRIDGE_SECRET`) | External access / secrets / accounts | **`BLOCKED`** — staging `/api/health` is `HTTP 200` (`mysql`, healthy, `records: 107`); `/api/ria/v1/health` is `HTTP 401`; zero local VPS creds/accounts. |
| **P2** | `BLK-3a` | `ria-ai-fallback` cold 1st `"DWT dikhao"` `<=50 ms` timer on Windows Chrome | Environment / cold JIT | **`FAIL` (1/29 mandatory suites)** — all functional assertions pass (30 API answers, zero `"busy"`). Warm calls **PASS** (`26.7 ms` / `35.6 ms` idle, `49.7 ms` load); cold 1st call improved `136.9–190 ms → 61.3 ms` idle (`86.8 ms` load). No local Linux/WSL/Docker target. |

## Closed Blockers (Verified This Cycle)

- **`BLK-1` (Gemini `E2E-15` & `E2E-31`–`34`):** **CLOSED** — Added non-blocking background `indian-market-mcp` pre-warm in [dashboard/server.py](file:///e:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/dashboard/server.py#L594-L610) (`15.8s` cold boot moved out of user turn) + task-relevant tool-subset pruning in [session_adapter.py](file:///e:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/dashboard/integration/session_adapter.py#L2174-L2251). `task-680` achieved **9/9 LIVE PASS** (`E2E-15-warm-1: 34.0s`, `E2E-15-warm-2: 8.8s`, `E2E-31: 14.2s`, `E2E-32: 26.7s`, `E2E-33: 15.8s`, `E2E-34: 4.4s`, `E2E-16-skill: 12.2s`, `E2E-17-plugin: 20.2s`, `E2E-20-screenshot: 13.0s`).
- **RIYA Core Regression (`test_step2a_foundation.py`):** **CLOSED** — Both outdated expectations updated cleanly (verifying `[ALSO REMEMBERED]` memory hygiene + `search_memory`, AND both default-disabled `RIYA_ALLOW_PYTHON_EXEC` and opt-in `confirm.request` gate). Full 8-file suite now **`74/74 PASS (100%)`**.

## Optional / Non-Blocking Items

| ID | Item | Status | Notes |
|---|---|---|---|
| `OPT-1` | Paired Windows Device Agent (`user_devices=0`) | `BLOCKED` (no device) | 15 fake ACKs already fixed to honest `NOT_SUPPORTED` |
| `OPT-2` | Local Ollama (`127.0.0.1:11434`) | `UNAVAILABLE` | Optional offline LLM fallback |
| `OPT-3` | Alpha Vantage API key | `UNSET` | 3/14 `indian-market-mcp` unit tests skipped |
| `OPT-4` | OpenClaw `dist/` build (180 manifests) | `UNBUILT` | Optional external agent bundle |
| `OPT-5` | 34 `native_skills` missing OS CLI binaries | `BLOCKED` (OS tools) | Optional CLI skills |

See [RIYA_BOSS_OWNER_ACTIONS.md](file:///e:/combain%20with%20boss/Nova%20newww%20AOI%20COMB/Nova%20newww%20AOI%20Boss%20Com/RIYA_BOSS_OWNER_ACTIONS.md) for the single consolidated owner action checklist.
