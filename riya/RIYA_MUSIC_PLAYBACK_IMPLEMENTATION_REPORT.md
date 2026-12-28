# RIYA AI — Music Playback Reliability Implementation Report

**Workspace:** `E:\Nova newww AOI COMB` (non-git workspace)  
**Date:** 2026-12-19  
**Running Backend Process:** `python start_riya.py` — **PID `18316`** listening on `http://127.0.0.1:8000` (launched with refreshed `Machine;User` `PATH`)  
**Health Check:** `HTTP 200`, `status: "LIVE"`, `capabilities.chat: "LIVE"`, `capabilities.mcp: "READY"`, `security_subsystem: "LIVE"`, `voice_live: "UNAVAILABLE"`

---

## Executive Summary

All six identified Music Playback Reliability defects (P0/P1) plus two additional runtime-discovered defects (`VerificationEngine` ignoring structured `[STATUS: ...]` tags, and `background_music._playlist_worker()` passing YouTube HTML watch URLs instead of resolved direct audio stream URLs to `ffplay`) were fixed, tested, restarted, and validated live against the running Dashboard HTTP API.

| Area | Status | Evidence |
|---|---|---|
| 1. Foreground/Background YouTube Routing | **PASS** | `music play karo` and `music play karo youtube me` both routed to foreground `youtube_video` and played in Chrome; `play music in background` routed to `play_background_music` (FFplay). |
| 2. Official FFmpeg / FFplay Installation | **PASS** | `Gyan.FFmpeg.Essentials` 9.0.2 (SHA256 verified), added to User `PATH`, `ffplay=OK` in live backend PID `18316`, harmless encode + start/terminate verified. |
| 3. Stale Playwright Context Auto-Recovery | **PASS** | `_launch_lock` serialization + single auto-recovery retry on closed-context errors; unit tests pass (`14/14` browser tests + `2` stale-context recovery tests). |
| 4. Blind Chrome `type_text` URL Fallback Eliminated | **PASS** | `youtube_video` verifies actual destination URL via `browser_control(get_url)` and prompt forbids `computer_settings(type_text)` URL claims; wrong URL returns `BROWSER_OPENED | FAILED`. |
| 5. Structured Tool Execution Status & Redaction | **PASS** | `core/gemini.py` classifies `success` / `warning` / `failed` / `timeout` / `not_verified`, attaches `verification_status`, and redacts secret-bearing arg keys (`api_key`, `token`, `password`, `secret`, `auth`). |
| 6. Real Playback Verification & Unified State Machine | **PASS** | Foreground YouTube verified advancing `<video>.currentTime` (`7.83s -> 9.34s` and `0.01s -> 1.48s`); paused video returned `PLAY_COMMAND_SENT | NOT_VERIFIED` and `VerificationEngine` blocked `"Operation complete, Boss."`. |
| Background FFplay Playback (Audibility) | **PARTIAL** | Direct YouTube audio stream URL extraction fixed; live `ffplay` process (`pid=13092`) launched, stayed running, reported via `status`, and terminated cleanly (`0` orphans). Physical speaker audibility is honestly reported as `NOT_VERIFIED` (no independent OS audio sensor). |

---

## 1. Active Frontend & Backend Roots

- **Backend Root:** `E:\Nova newww AOI COMB` (`start_riya.py`, `core/`, `actions/`, `dashboard/`, `security/`)
- **Frontend Root:** `E:\Nova newww AOI COMB\src` (built to `E:\Nova newww AOI COMB\dist\assets\index-CyHBf-3A.js`)
- **Runtime Log Directory:** `C:\Users\ACER\Desktop\Riya_Media\music_player.log`
- **API Endpoints Verified:** `GET /api/v1/health`, `POST /api/security/auth/login-step1`, `POST /api/security/auth/login-step2`, `POST /api/v1/chat/messages`, `DELETE /api/v1/chat/sessions/{id}`, `POST /api/security/auth/logout`

---

## 2. Pre-Implementation Inspection Findings

1. `E:\Nova newww AOI COMB` is **not** a git repository (no `.git` directory).
2. Prior backend process was PID `12104` on `127.0.0.1:8000` without `ffmpeg`/`ffplay` on `PATH`.
3. `_classify_playback_mode()` misrouted `"music play karo youtube me"` to background mode when `"music"`/`"song"` appeared.
4. `browser_control.py` lacked launch serialization (`_launch_lock`) and a HTML5 `<video>` media-state inspection action (`get_media_state`).
5. `core/gemini.py` could mark failed tool outputs as `status: "ok"`.
6. **Additional defects discovered during live runtime validation:**
   - `core/intelligence/verification_engine.py` did not inspect structured `[STATUS: ...]` tags, allowing `IntelligenceEngine` to reply `"Operation complete, Boss."` when `youtube_video` returned `[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED]` (video paused).
   - `actions/background_music.py` passed flat-playlist YouTube webpage URLs (`https://www.youtube.com/watch?v=...`) directly to `ffplay`, causing `Invalid data found when processing input` and immediate exit code `0`.

---

## 3. Files Changed

| File | Purpose of Change |
|---|---|
| `actions/youtube_video.py` | Unified stage constants (`BROWSER_OPENED`, `WEBSITE_OPENED`, `SEARCH_COMPLETED`, `MEDIA_SELECTED`, `PLAY_COMMAND_SENT`, `PLAYBACK_VERIFIED`, `FAILED`, `NOT_VERIFIED`), deterministic `_classify_playback_mode()` (EN/HI/KN), `_clean_music_query()`, upfront `shutil.which("ffplay")` check for background, `get_url` navigation verification, `get_media_state` verification, updated `TOOL` description. |
| `actions/browser_control.py` | Added `_launch_lock` (`asyncio.Lock`) serializing `_launch()`, stale closed-context auto-recovery (single retry) in `_get_page()`, and `get_media_state(observe_s=1.5)` inspecting `<video>` (`paused`, `ended`, `muted`, `volume`, `currentTime` samples `t1`/`t2`, `advancing`, `readyState`, `duration`, `error`, `consent_or_login`). |
| `actions/background_music.py` | Added upfront `shutil.which("ffplay")` check, structured `[STATUS: ...]` outputs for `play`/`status`/`next`/`previous`, and `_resolve_direct_stream_url()` to resolve YouTube watch URLs into direct HTTP audio stream URLs via `yt_dlp` (no file download) before invoking `ffplay`. |
| `core/gemini.py` | Structured `tool_trace` statuses (`success`, `warning`, `failed`, `timeout`, `not_verified`), `verification_status` field, and secret argument redaction. |
| `core/intelligence/planning_engine.py` | Updated `domain == "music"` routing: explicit YouTube/browser and generic music requests → `youtube_video(action="play", mode="foreground")`; explicit background/FFplay requests → `play_background_music`. |
| `core/intelligence/verification_engine.py` | Added `_STATUS_TAG_RE` / `_PARTIAL_PLAYBACK_STAGES` check so `FAILED`, `NOT_VERIFIED`, and partial stages without `PLAYBACK_VERIFIED` always fail step verification (`confidence_score=0.0` for `FAILED`, `0.4` for `NOT_VERIFIED`/partial). |
| `core/intelligence/engine.py` | Preserves `step.status = "unverified"` vs `"failed"` when verification fails and renders an `Unverified / partial steps:` section with actual tool output preview instead of suppressing it or claiming `"Operation complete, Boss."`. |
| `dashboard/integration/session_adapter.py` | Added strict prompt rule forbidding `computer_settings(type_text)` URL claims and requiring `[STATUS: PLAYBACK_VERIFIED]` before claiming playback is verified. |
| `src/components/RichMessage.tsx` | Renders green (`ok`/`success`), red (`failed`/`timeout`/`error`), and amber (`warning`/`not_verified`) tool-trace status indicators; rebuilt to `dist/assets/index-CyHBf-3A.js`. |
| `tests/test_music_playback_reliability.py` | Added unit and integration tests covering routing, FFplay presence/absence, direct stream extraction, stale-context recovery, all playback stages, `tool_trace` classification & redaction, and `VerificationEngine`/`IntelligenceEngine` honesty. |

---

## 4. Root Cause Addressed for Each Issue

1. **Routing misdirection (`"youtub me"` → background):** Fixed with deterministic priority: explicit foreground/browser/YouTube → `foreground`; explicit background/FFplay → `background`; generic music default → `foreground`.
2. **Missing FFplay:** Installed official `Gyan.FFmpeg.Essentials` 9.0.2 with verified SHA256 and added to User `PATH`.
3. **Stale Playwright context crashes:** Added `_launch_lock` + closed-context detection + safe cleanup + single relaunch retry.
4. **Blind Chrome `open_app` + `type_text` URL fallback:** Replaced with verified `browser_control` navigation + `get_url` confirmation + explicit system prompt prohibition.
5. **Failed tools logged as `status: "ok"`:** Upgraded `core/gemini.py` status classification and `VerificationEngine` `[STATUS: ...]` enforcement.
6. **No real playback verification:** Added `<video>` `currentTime` advancement check (`t1 -> t2`) for foreground YouTube; added honest `PLAY_COMMAND_SENT | NOT_VERIFIED` reporting for FFplay (never equating `proc.poll() is None` with audible sound).
7. **Live-discovered FFplay bug (`Invalid data found when processing input`):** Fixed `_playlist_worker()` by resolving YouTube watch URLs into direct audio stream URLs via `_resolve_direct_stream_url()`.
8. **Live-discovered `VerificationEngine` gap:** Fixed `verify_step_result()` and `IntelligenceEngine` so paused/unverified playback never produces `"Operation complete, Boss."`.

---

## 5. FFmpeg / FFplay Installation & Executable Verification

- **Source:** Official `Gyan.FFmpeg.Essentials` 9.0.2 (`https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip`, `114,768,076` bytes; `winget` had stalled at `0 B` and was cancelled).
- **SHA256 Verified:** `60f467265b1e312373dbcd92200c2618a74850f9b42d078e94296bb3fa2047ba` (exact match).
- **Install Path:** `C:\Users\ACER\AppData\Local\Programs\ffmpeg\ffmpeg-9.0.2-essentials_build\bin`
- **Executables Verified:**
  - `ffmpeg.exe -version` → `9.0.2-essentials_build-www.gyan.dev`
  - `ffplay.exe -version` → `9.0.2-essentials_build-www.gyan.dev`
  - `ffmpeg -f lavfi -i anullsrc -t 0.5 -f null -` → `exit=0`
  - `ffplay -nodisp -f lavfi -i anullsrc` → `alive_during_run=True`, terminated cleanly (`after_terminate_rc=1`).

---

## 6. PATH & Runtime Environment Results

- Updated **User-level `PATH`** (`Machine` PATH untouched).
- `shutil.which("ffplay")` → `C:\Users\ACER\AppData\Local\Programs\ffmpeg\ffmpeg-9.0.2-essentials_build\bin\ffplay.EXE`
- `shutil.which("ffmpeg")` → `C:\Users\ACER\AppData\Local\Programs\ffmpeg\ffmpeg-9.0.2-essentials_build\bin\ffmpeg.EXE`
- Live Dashboard process (`PID 18316`, started with refreshed `Machine;User` `PATH`) confirmed `ffplay=OK` and successfully spawned `ffplay.exe` (`pid=13092`).
- Note: Existing terminals opened before the User `PATH` update must be reopened (or reload `$env:Path`) to inherit `ffmpeg`/`ffplay`.

---

## 7. Browser Recovery Implementation

- `actions/browser_control.py` uses `self._launch_lock` (`asyncio.Lock`) to prevent concurrent duplicate browser launches.
- `_get_page()` detects closed-page/context/browser errors, safely invokes `await self._async_close()`, and retries launch/page creation **at most once**.
- Recovery failures propagate as explicit errors instead of looping or returning fake success.
- Verified with unit tests (`test_stale_closed_context_recovers_once`, `test_stale_context_recovery_failure_propagates`) and existing `test_step2b_browser.py` (`14 passed`).

---

## 8. YouTube Routing Implementation

- `_classify_playback_mode()` in `actions/youtube_video.py` evaluates deterministic rules in order:
  1. Explicit `mode` argument (`foreground` / `background`)
  2. Explicit foreground/YouTube/browser phrasing (English, Hindi, Kannada) → `foreground`
  3. Explicit background/FFplay/audio-only phrasing → `background`
  4. Generic music request default → `foreground`
- `PlanningEngine` aligns `domain == "music"` routing with the same policy.

---

## 9. Structured Tool-Status Changes

- `core/gemini.py` `call_with_tools()` emits structured `status`: `success`, `warning`, `failed`, `timeout`, `not_verified`, plus `verification_status` parsed from `[STATUS: ...]`.
- Secret-like argument keys (`key`, `token`, `password`, `secret`, `auth`) are replaced with `"<redacted>"`.
- `src/components/RichMessage.tsx` displays distinct icons for success (green), failure/timeout (red), and warning/not_verified (amber).

---

## 10. Playback Verification Method & Limitations

- **Foreground YouTube (`youtube_video` + `browser_control.get_media_state`):** Samples HTML5 `<video>` element state twice across `1.5s` (`t1`, `t2`) and checks `paused`, `ended`, `muted`, `volume`, `readyState`, `duration`, `error`, and `consent_or_login`. Returns `PLAYBACK_VERIFIED` **only** when `currentTime` advances.
- **Background FFplay (`play_background_music`):** Launches `ffplay` using a safe argument list (no shell string) against a `yt-dlp`-resolved direct HTTP audio stream URL, monitors `proc.poll()` across a `1.2s` startup window, and returns `PLAY_COMMAND_SENT | NOT_VERIFIED` (honestly noting that physical speaker audibility cannot be sensed independently).
- **Limitations:**
  - Autoplay policies, consent dialogs, login walls, or CAPTCHAs on YouTube can leave a video `PAUSED` (correctly reported as `PLAY_COMMAND_SENT | NOT_VERIFIED`).
  - FFplay cannot verify OS speaker volume, mute state, or audio device routing.

---

## 11. Tests Executed & Exact Results

| Command / Suite | Result |
|---|---|
| `python -m py_compile` on all modified Python modules | **PASS** (exit `0`) |
| `pytest tests/test_music_playback_reliability.py tests/test_false_success_and_approvals.py tests/test_session_and_music.py -q` | **PASS** — `53 passed, 5 warnings in 22.12s` |
| `pytest tests/test_music_playback_reliability.py tests/test_session_and_music.py -q` (after `_resolve_direct_stream_url` fix) | **PASS** — `45 passed, 2 warnings in 4.92s` |
| `pytest tests/test_step2b_browser.py -q` | **PASS** — `14 passed, 1 warning in 7.46s` |
| `pytest tests/test_dashboard_chat_history.py tests/test_provider_health_status.py -q` (combined earlier run) | **PASS** — `40 passed, 1 warning in 10.92s` |
| `npm run lint && npm run build` | **PASS** — built `dist/assets/index-CyHBf-3A.js` |

*Pre-existing unrelated failures noted for transparency (not caused by this task):*
- `tests/test_step2a_foundation.py::test_all_python_files_parse_cleanly_and_have_no_undefined_names` (third-party `indian-market-mcp\.venv\Lib\site-packages\pwiz.py`)
- `tests/test_permission_manager.py::test_09_api_key_protection` (expects `'Blocked'`, `actions/file_controller.py` returns `'Access denied:'`)

---

## 12. Real Dashboard Runtime Traces

### Prior Validation Run (PID `16696`, verified foreground YouTube + caught FFplay watch-URL bug)

- **Case A (`"music play karo"`, `mode="intelligence"`):**
  - `HTTP 200`, `elapsed_s=20.29`, `engine_used="IntelligenceEngine"`
  - Reply: `Operation complete, Boss. ... [STATUS: PLAYBACK_VERIFIED] YouTube par 'music' play ho raha hai! URL: https://www.youtube.com/watch?v=mbSp4gsKaU0 (currentTime 7.83s -> 9.34s, duration=121.9s, muted=False).`
  - **Status:** **PASS**
- **Case B (`"music play karo youtube me"`, `mode="intelligence"`):**
  - `HTTP 200`, `elapsed_s=13.04`, `engine_used="IntelligenceEngine"`
  - Reply: `Operation complete, Boss. ... [STATUS: PLAYBACK_VERIFIED] YouTube par 'music' play ho raha hai! URL: https://www.youtube.com/watch?v=b1nqQam2BMM (currentTime 0.01s -> 1.48s, duration=3111.46s, muted=False).`
  - **Status:** **PASS**
- **Case C (before `_resolve_direct_stream_url` fix):**
  - `HTTP 200`, `elapsed_s=7.84`, honestly reported `Task executed with warnings, Boss: ... FAILED` (`FFplay exited during startup with code 0`).
  - Root cause in `music_player.log`: `https://www.youtube.com/watch?v=XcnqrAz9YM4: Invalid data found when processing input`.

### Final Validation Run (PID `18316`, after `_resolve_direct_stream_url` fix)

- **Case C_PLAY (`"play music in background"`, `mode="intelligence"`):**
  - `HTTP 200`, `elapsed_s=7.79`, `engine_used="IntelligenceEngine"`, `status="DEGRADED"`
  - Reply: `Task executed with warnings, Boss: Task partially failed: 1 steps encountered issues. Unverified / partial steps: * Start Background Music (FFplay) (MediaAgent): [STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] Boss, 'Happy Music for Toddler Playtime – Activity 13: Lemon Color Match – Fresh & Lively Music' FFplay background stream start hua (pid=13092). Process running hai; audible speaker output independent sensor se verify nahi kiya ja sakta.`
  - OS Check: `Get-Process ffplay` confirmed **`Id=13092`, `ProcessName=ffplay` running**.
  - **Status:** **PARTIAL** (stream started & verified running; physical audibility cannot be sensed independently).
- **Case C_STATUS (`mode="auto"`):**
  - `HTTP 200`, `elapsed_s=7.96`, `engine_used="core/gemini.py (gemini-3.5-flash-lite)"`, `status="LIVE"`
  - Confirmed `FFplay process active (PID: 13092)`.
- **Case C_STOP (`mode="auto"`):**
  - `HTTP 200`, `elapsed_s=5.51`, `engine_used="core/gemini.py (gemini-3.5-flash-lite)"`, `status="LIVE"`
  - OS Check: `FFPLAY_AFTER_STOP: ''` (**zero orphan processes**).
- **Cleanup:** All disposable test chat sessions deleted and admin test session logged out.

---

## 13. Remaining Blockers & Limitations

- **OS audio audibility sensing (non-blocking limitation):** FFplay cannot confirm physical speaker output, volume, or mute state, so background FFplay intentionally remains `PLAY_COMMAND_SENT | NOT_VERIFIED`.
- **Generic query relevance:** A literal query `"play music in background"` sends a generic search to YouTube (`ytsearch10:`), which may pick unrelated results like kids' music; passing a song/genre name (e.g., `"lofi chill"`) yields targeted results.
- **Unrelated `health` / pre-existing tests:** `voice_live` remains `UNAVAILABLE` (not part of this task); pre-existing unrelated test failures are documented in Section 11.

---

## 14. Rollback Instructions

Because `E:\Nova newww AOI COMB` is not a git repo, rollback is targeted per component:

1. **FFmpeg / FFplay:** Remove `C:\Users\ACER\AppData\Local\Programs\ffmpeg\ffmpeg-9.0.2-essentials_build\bin` from User `PATH` (`[Environment]::SetEnvironmentVariable("Path", ..., "User")`) and optionally delete `C:\Users\ACER\AppData\Local\Programs\ffmpeg\`.
2. **Foreground/background routing & state machine:** Revert edits in `actions/youtube_video.py`, `core/intelligence/planning_engine.py`, and `dashboard/integration/session_adapter.py`.
3. **Browser recovery & media inspection:** Remove `_launch_lock`, recovery block in `_get_page()`, and `get_media_state()` in `actions/browser_control.py`.
4. **Background FFplay direct stream extraction:** Remove `_resolve_direct_stream_url()` and its call in `_playlist_worker()` in `actions/background_music.py`.
5. **Structured tool status & VerificationEngine:** Revert status classification in `core/gemini.py`, `_STATUS_TAG_RE` block in `core/intelligence/verification_engine.py`, `unverified` branch in `core/intelligence/engine.py`, and icon mapping in `src/components/RichMessage.tsx` (then rebuild with `npm run build`).
6. **Restart backend:** Stop the running `start_riya.py` process and restart it via `python start_riya.py`.
