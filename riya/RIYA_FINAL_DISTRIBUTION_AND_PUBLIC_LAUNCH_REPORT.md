# RIYA — Final Distribution & Public Launch Report

**Date:** 2026-12-21  
**Version:** `1.0.0`  
**Verified Active Project Root:** `E:\Nova newww AOI COMB`  
**Status Labels Used:** **PASS** | **PARTIAL** | **BLOCKED** | **NOT RUN** | **FAIL**

---

## 1. Verified Project Root & Build Dependencies

- **Project Root:** `E:\Nova newww AOI COMB`
- **Isolated Build Environment:** `E:\Nova newww AOI COMB\.build_venv` (`--system-site-packages`, zero pollution to global Python)
- **Installed & Verified Build Tool Versions:**
  - `Python`: `3.13.17`
  - `PyInstaller`: **`6.22.3`** (installed inside `.build_venv`, contrib hooks `2026.11`)
  - `Inno Setup 6`: **`6.7.3`** (`JRSoftware.InnoSetup`, installed via official `winget --scope user`, installer hash verified; `C:\Users\ACER\AppData\Local\Programs\Inno Setup 6\ISCC.exe`)
  - `Node.js` / `npm`: `v26.15.0` / `11.21.3`
  - `@playwright/mcp`: `0.0.88` (pinned in `mcp/playwright/`)
- **Virtualization Check (Clean Windows 11 VM):**
  - `Windows Sandbox`: **NOT FOUND**
  - `Hyper-V`: **NOT AVAILABLE**
  - `VirtualBox`: **NOT FOUND**
  - `VMware`: **NOT FOUND**

---

## 2. Release Artifacts (`dist/release/1.0.0/`)

| Artifact | Path | Size | SHA-256 | Status |
|---|---|---|---|---|
| **RIYA Windows Setup Installer** | `dist/release/1.0.0/RIYA-Setup-Windows-x64.exe` | **135,295,643 bytes (~129 MB)** | `3BA0C3BA283F10BBDEDDC0E29420238148B695C0E2A8DF08D73CB56151827307` | **PASS** |
| **Setup Checksum** | `dist/release/1.0.0/RIYA-Setup-Windows-x64.exe.sha256` | 94 bytes | — | **PASS** |
| **Standalone Device Agent (onedir)** | `dist/release/1.0.0/RIYA-Device-Agent/RIYA-Device-Agent.exe` (+ `_internal/`) | **2,975,311 bytes** (exe) | `2BC538F0E7557F2400A05C98D8E6183D9762F542DAE0E74D8D8C924522F0B5FD` | **PASS** |
| **Agent Checksum** | `dist/release/1.0.0/RIYA-Device-Agent.exe.sha256` | — | — | **PASS** |
| **Third-Party Notices** | `dist/release/1.0.0/THIRD_PARTY_NOTICES.md` | 1,609 bytes | — | **PASS** |
| **Version File** | `dist/release/1.0.0/VERSION.txt` | 6 bytes (`1.0.0`) | — | **PASS** |
| **Install/Upgrade/Uninstall Guide** | `dist/release/1.0.0/INSTALL_UPGRADE_UNINSTALL.md` | 2,307 bytes | — | **PASS** |

*(Build also produced `dist_desktop/RIYA/RIYA.exe` — 19,718,967 bytes, `--help` exited `0`, bundled inside `RIYA-Setup-Windows-x64.exe`.)*

---

## 3. Build & Runtime Validation Results

| Validation | Status | Evidence |
|---|---|---|
| **Device Agent Build (`RIYA-Device-Agent.exe`)** | **PASS** | PyInstaller 6.22.3 build clean (`task-902`, 47s) |
| **Device Agent CLI Smoke (`--help`, missing creds)** | **PASS** | `HELP_EXIT=0`, `MISSING_EXIT=2` (fails closed without credentials) |
| **Device Agent Live WebSocket E2E (compiled `.exe`)** | **PASS** | `EXE_CONNECTED: True`, `BAD_TOKEN_REJECTED: True`, `DISPATCH_OK: True DISPATCHED`, `CROSS_USER_FORBIDDEN: FORBIDDEN`, `RESULT_RECEIVED: True`, `REVOKED_REJECTED: True` |
| **RIYA Desktop Build (`RIYA.exe`)** | **PASS** | PyInstaller 6.22.3 build clean (`task-909`, 6m 35s), `--help` exited `0` |
| **Windows Installer Build (`RIYA-Setup-Windows-x64.exe`)** | **PASS** | Inno Setup 6.7.3 compile clean (`task-920`, 302.9s), bundles `RIYA.exe`, `RIYA-Device-Agent`, `dist/`, `mcp/playwright/`, `THIRD_PARTY_NOTICES.md`, `SetupLogging=yes`, upgrade-safe `{userappdata}\RIYA\*` (`uninsneveruninstall`) |
| **Clean Windows 11 VM Install / Upgrade / Uninstall** | **NOT RUN** | No Hyper-V, Windows Sandbox, VirtualBox, or VMware available on this machine |
| **Developer-PC Fresh Install Execution** | **NOT RUN** | Intentionally not executed against developer PC to avoid modifying existing user install/registry |
| **Production Website Config Validation** | **PASS** | Hardened `Dockerfile`, `docker-compose.yml`, `.env.example` (disabled debug/dev-login/auto-login/host-local/python-exec; SSRF proxy enabled), and `deploy/nginx.conf.example` (added dedicated `/api/v1/devices/ws` WebSocket block) |
| **Public Domain / DNS / TLS Deployment** | **BLOCKED** | No `.env`, public domain, DNS, hosting account, or TLS certificate present on this machine |

---

## 4. Full Regression Test Results (Exact Counts)

| Test Suite | Status | Count | Duration |
|---|---|---|---|
| `tests/test_ssrf_proxy_and_device_agent.py` | **PASS** | **6 / 6** | (in `task-924`) |
| `tests/test_multi_user_production.py` | **PASS** | **17 / 17** | (in `task-924`) |
| `tests/test_multi_user_security.py` | **PASS** | **18 / 18** | (in `task-924`) |
| `tests/test_portfolio_intelligence.py` | **PASS** | **15 / 15** | (in `task-924`) |
| `tests/test_music_playback_reliability.py` | **PASS** | **33 / 33** | (in `task-924`) |
| `tests/test_start_riya_dev_banner.py` | **PASS** | **3 / 3** | (in `task-924`) |
| *(Consolidated `task-924` total)* | **PASS** | **92 / 92** | **57.21s** |
| `tests/test_playwright_mcp_integration.py` (incl. `test_05` with SSRF proxy + `--proxy-bypass "<-loopback>"`) | **PASS** | **5 / 5** | **108.80s** |
| **Grand Total (latest run)** | **PASS** | **97 / 97** (0 failed, 0 skipped) | — |
| `indian-market-mcp` live stdio check *(earlier `task-772`, unchanged since)* | **PASS** | **25 tools**, `last_error: None` | 29s |
| `GEMINI_CONFIGURED` *(unchanged since)* | **PASS** | `True` (never printed) | — |
| `npm run lint` + `npm run build` *(unchanged since)* | **PASS** | 0 errors | 3.13s |

---

## 5. Mandatory Review Passes

### Review Pass 1 — Security & Packaging
- **CRITICAL Packaging Catch Fixed:** Initially only the bare `RIYA-Device-Agent.exe` was copied into `dist/release/1.0.0/`, omitting PyInstaller's `--onedir` `_internal/` runtime directory. Replaced with the complete `dist/release/1.0.0/RIYA-Device-Agent/` folder (exe + `_internal/`) and updated `RIYA-Device-Agent.exe.sha256` accordingly.
- **Nginx WebSocket Catch Fixed:** Added `location /api/v1/devices/ws` proxy block to `deploy/nginx.conf.example`.
- **Production Env Defaults Hardened:** Added `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`, `RIYA_PLAYWRIGHT_SSRF_PROXY=true`, `RIYA_PLAYWRIGHT_ALLOW_LOCALHOST=false`, and `RIYA_PLAYWRIGHT_MAX_SESSIONS=8` to `.env.example` and `Dockerfile`.
- **Git Hygiene Updated:** Added `.build_venv/`, `dist_desktop/`, `deploy/dist_installer/`, `*.spec`, and `memory/music_sessions/` to `.gitignore`.
- **License Note:** Inno Setup 6.7.3 compiler prints `Non-commercial use only` — purchase a commercial license if distributing commercially; verify PyQt6 & FFmpeg GPL/LGPL terms in `THIRD_PARTY_NOTICES.md`.

### Review Pass 2 — User Goals & End-to-End Regression
- Verified compiled `RIYA-Device-Agent.exe` connects, authenticates first-frame, rejects bad/revoked tokens, enforces cross-user ownership, and executes allowlisted `system.status` over live WebSocket.
- Verified compiled `RIYA.exe` starts cleanly (`--help` exit `0`).
- Verified `RIYA-Setup-Windows-x64.exe` compiled cleanly (`~129 MB`) with upgrade-safe user data directories and third-party license notices.
- Verified **97 / 97** pytest tests PASS (including `test_05` with the live SSRF proxy + `--proxy-bypass "<-loopback>"`).
- Zero regressions in Indian Market MCP (25 tools), Gemini, Portfolio Intelligence, background music, auth/RBAC, or dashboard build.

---

## 6. Remaining External Blockers (Require User / Hosting Provider Action)

1. **Clean Windows 11 VM Validation (`NOT RUN`):** No virtualization platform (Hyper-V / Sandbox / VirtualBox / VMware) is installed on this PC. Test `dist/release/1.0.0/RIYA-Setup-Windows-x64.exe` fresh install, upgrade, repair, and uninstall on a clean Windows 11 VM before public release.
2. **Public Domain, DNS, Hosting & TLS Certificate (`BLOCKED`):** Provide a Linux host (Docker + Compose), real domain DNS A/AAAA record, TLS cert (Let's Encrypt via Caddy/Nginx), and populated `.env` (from `.env.example`) to deploy the Website publicly.
3. **Optional Code Signing:** Sign `RIYA-Setup-Windows-x64.exe`, `RIYA.exe`, and `RIYA-Device-Agent.exe` with an Authenticode certificate before public end-user download to prevent Windows SmartScreen warnings.
4. **Optional Bundled Media/Node Binaries:** Stage official Node.js LTS, VC++ 2015–2022 Redistributable (x64), and LGPL-compliant FFmpeg/FFplay binaries if targeting fully offline clean-PC installation.

---

## 7. Final Readiness Score

- **Build, Distribution Artifacts & Local E2E Readiness:** **9.3 / 10** *(real compiled `RIYA-Setup-Windows-x64.exe`, real compiled `RIYA-Device-Agent.exe` verified over live WS, `97/97` pytest PASS incl. `test_05`, SHA-256 checksums & notices bundled).*
- **Public Launch Readiness:** **8.3 / 10** *(honestly reduced because clean Windows 11 VM validation is `NOT RUN`, code signing is optional/pending, and public domain/DNS/TLS hosting deployment is `BLOCKED` on external credentials/infrastructure).*
