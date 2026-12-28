"""Online-only background music streaming for Riya.

Uses yt-dlp only to resolve a stream URL; it never downloads audio files.
FFplay plays each stream and the worker resolves the next track after it ends
until the user stops playback.

Track history is session-level: every search result already played is written
to a sidecar next to the log, and later searches skip those entries. That is
what keeps "next"/"change song" from replaying the same top hit.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import quote_plus

_BASE_DIR = Path(__file__).resolve().parent.parent


@dataclass
class MusicSession:
    """Isolated per-user / per-device background music playback session."""
    session_key: str
    owner_user_id: int | None = None
    device_id: str | None = None
    lock: threading.RLock = field(default_factory=threading.RLock)
    process: object = None
    is_playing: bool = False
    paused: bool = False
    current_title: str = ""
    current_query: str = ""
    volume: int = 100
    loop: bool = False
    stop_event: threading.Event = field(default_factory=threading.Event)
    worker_thread: threading.Thread | None = None
    played_history: dict = field(default_factory=dict)

    def history_path(self) -> Path:
        if self.owner_user_id is None:
            return _HISTORY_PATH
        safe_dev = "".join(c for c in (self.device_id or "default") if c.isalnum() or c in ("-", "_"))[:24] or "default"
        d = _BASE_DIR / "memory" / "music_sessions"
        d.mkdir(parents=True, exist_ok=True)
        return d / f"u_{int(self.owner_user_id)}_{safe_dev}_history.json"

    def status_dict(self) -> dict:
        with self.lock:
            alive = bool(self.process is not None and self.process.poll() is None)
            state = "paused" if self.paused else ("playing_unverified" if (self.is_playing and alive) else "stopped")
            return {
                "session_key": self.session_key,
                "owner_user_id": self.owner_user_id,
                "device_id": self.device_id,
                "state": state,
                "title": self.current_title,
                "query": self.current_query,
                "volume": self.volume,
                "loop": self.loop,
                "paused": self.paused,
                "pid": self.process.pid if alive else None,
                "verified_audio": False,
            }


_SESSIONS_LOCK = threading.RLock()
_SESSIONS: dict[str, MusicSession] = {}


def _music_session_key(owner_user_id: int | None = None, device_id: str | None = None) -> str:
    if owner_user_id is None:
        return "local"
    safe_dev = "".join(c for c in (device_id or "default") if c.isalnum() or c in ("-", "_"))[:24] or "default"
    return f"u_{int(owner_user_id)}:{safe_dev}"


def get_music_session(owner_user_id: int | None = None, device_id: str | None = None) -> MusicSession:
    key = _music_session_key(owner_user_id, device_id)
    with _SESSIONS_LOCK:
        sess = _SESSIONS.get(key)
        if sess is None:
            sess = MusicSession(session_key=key, owner_user_id=owner_user_id, device_id=device_id)
            _SESSIONS[key] = sess
        return sess


def stop_session_playback(sess: MusicSession) -> None:
    """Stop only the specified user/device MusicSession (never affects other users)."""
    with sess.lock:
        sess.stop_event.set()
        proc = sess.process
        sess.process = None
        sess.is_playing = False
        sess.paused = False
        sess.current_title = ""
        thread = sess.worker_thread
        sess.worker_thread = None
    if proc is not None:
        _kill_process_soon(proc)
    if thread and thread.is_alive() and thread is not threading.current_thread():
        thread.join(timeout=2)


def stop_user_music_sessions(owner_user_id: int) -> int:
    """Stop and remove ALL music sessions belonging to `owner_user_id` (logout/revoke cleanup)."""
    prefix = f"u_{int(owner_user_id)}:"
    with _SESSIONS_LOCK:
        keys = [k for k in _SESSIONS if k.startswith(prefix)]
        targets = [_SESSIONS.pop(k) for k in keys]
    for s in targets:
        try:
            stop_session_playback(s)
        except Exception:
            pass
    return len(targets)


def list_music_sessions(owner_user_id: int | None = None, is_admin: bool = False) -> list[dict]:
    with _SESSIONS_LOCK:
        items = list(_SESSIONS.values())
    out = []
    for s in items:
        if owner_user_id is not None and not is_admin and s.owner_user_id != int(owner_user_id):
            continue
        out.append(s.status_dict())
    return out


_CURRENT_PROCESS = None
_IS_PLAYING = False
_CURRENT_TITLE = ""
_LOCK = threading.RLock()
_STOP_EVENT = threading.Event()  # compatibility alias for the active session
_WORKER_THREAD = None
_ACTIVE_STOP_EVENT = _STOP_EVENT
_CURRENT_QUERY = ""
_PLAYED_HISTORY: dict = {}  # {query_key: [video_id, ...]}, most recent last

_LOG_DIR = Path.home() / "Desktop" / "Riya_Media"
_HISTORY_PATH = _LOG_DIR / "music_history.json"
_HISTORY_LIMIT = 200  # per query, bounds the sidecar for long sessions


def _log(message: str) -> None:
    try:
        _LOG_DIR.mkdir(parents=True, exist_ok=True)
        with (_LOG_DIR / "music_player.log").open("a", encoding="utf-8", errors="replace") as f:
            f.write(f"\n[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}\n")
    except Exception:
        pass


def _ensure_yt_dlp() -> bool:
    try:
        import yt_dlp  # noqa: F401
        return True
    except ImportError:
        _log("yt-dlp is not installed; refusing to download/install dependencies automatically.")
        return False


def _query_key(query: str) -> str:
    return " ".join(query.lower().split())


def _load_history() -> dict:
    """Load the played-track sidecar into memory. Never raises."""
    global _PLAYED_HISTORY
    with _LOCK:
        if _PLAYED_HISTORY:
            return _PLAYED_HISTORY
        try:
            raw = json.loads(_HISTORY_PATH.read_text(encoding="utf-8"))
        except Exception:
            raw = {}
        if isinstance(raw, dict):
            _PLAYED_HISTORY = {
                str(k): [str(x) for x in v][-_HISTORY_LIMIT:]
                for k, v in raw.items() if isinstance(v, list)
            }
        return _PLAYED_HISTORY


def _save_history() -> None:
    try:
        _LOG_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _HISTORY_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(_PLAYED_HISTORY, ensure_ascii=False, indent=0), encoding="utf-8")
        os.replace(tmp, _HISTORY_PATH)
    except Exception as exc:
        _log(f"Could not persist music history: {exc}")


def _played_ids(query: str) -> list[str]:
    return list(_load_history().get(_query_key(query), []))


def _record_played(query: str, video_id: str | None) -> None:
    if not video_id:
        return
    key = _query_key(query)
    with _LOCK:
        ids = _PLAYED_HISTORY.setdefault(key, [])
        if video_id in ids:
            ids.remove(video_id)
        ids.append(video_id)
        del ids[:-_HISTORY_LIMIT]
    _save_history()


def _clear_history(query: str | None = None) -> None:
    """Forget played tracks (all queries, or one) so a fresh play starts over."""
    with _LOCK:
        if query is None:
            _PLAYED_HISTORY.clear()
        else:
            _PLAYED_HISTORY.pop(_query_key(query), None)
    _save_history()


def _search_results(query: str, limit: int = 10) -> list[dict]:
    """Search YouTube and return [{id, url, title}] in rank order.

    The URL is resolved in the same call so no media is ever downloaded.
    """
    if not _ensure_yt_dlp():
        raise RuntimeError("yt-dlp is not installed. Run: python -m pip install -U yt-dlp")
    import yt_dlp

    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "extract_flat": "in_playlist",
        "playlistend": limit,
        "format": "bestaudio[ext=m4a]/bestaudio",
        "noprogress": True,
    }
    search = f"ytsearch{limit}:{query}"
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(search, download=False) or {}
    entries = info.get("entries") or [info]
    results: list[dict] = []
    for entry in entries:
        if not entry:
            continue
        vid = entry.get("id")
        url = entry.get("url") or entry.get("webpage_url")
        if vid and "://" in str(url or ""):
            results.append({
                "id": str(vid),
                "url": str(url),
                "title": str(entry.get("title") or vid),
            })
    return results


def _resolve_direct_stream_url(target_url: str) -> tuple[str | None, str | None]:
    """Resolve a YouTube webpage URL from flat search into a direct audio stream URL.

    Never downloads media. Direct non-YouTube audio stream URLs pass through unchanged.
    """
    raw = str(target_url or "").strip()
    if not raw:
        return None, "Empty track URL."
    low = raw.lower()
    needs_extract = any(h in low for h in ("youtube.com/watch", "youtu.be/", "music.youtube.com/watch", "youtube.com/shorts/"))
    if not needs_extract:
        return raw, None
    if not _ensure_yt_dlp():
        return None, "yt-dlp is not installed. Run: python -m pip install -U yt-dlp"
    import yt_dlp

    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "format": "bestaudio[ext=m4a]/bestaudio/best",
        "noprogress": True,
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(raw, download=False) or {}
    except Exception as exc:
        return None, f"Could not extract audio stream URL: {exc}"

    direct = str(info.get("url") or "").strip()
    if direct.startswith(("http://", "https://")):
        return direct, None
    for fmt in info.get("requested_formats") or []:
        cand = str(fmt.get("url") or "").strip()
        if cand.startswith(("http://", "https://")):
            return cand, None
    return None, "yt-dlp did not return a direct HTTP audio stream URL."


def _resolve_stream_url(query: str, track_index: int = 0) -> tuple[str | None, str | None]:
    """Resolve one online audio URL. No media file is downloaded."""
    if not _ensure_yt_dlp():
        return None, "yt-dlp is not installed. Run: python -m pip install -U yt-dlp"
    cmd = [
        sys.executable, "-m", "yt_dlp",
        "--no-warnings", "--format", "bestaudio[ext=m4a]/bestaudio",
        "--playlist-items", str(track_index + 1), "--get-url", f"ytsearch10:{query}",
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=25)
    except subprocess.TimeoutExpired:
        return None, "Online music search timed out."
    except Exception as exc:
        return None, f"Could not start yt-dlp: {exc}"
    if result.returncode != 0 or not result.stdout.strip():
        detail = (result.stderr or result.stdout or "No stream URL returned").strip()
        _log(f"Stream URL resolution failed for {query!r}: {detail}")
        return None, detail[-1000:]
    url = next((line.strip() for line in result.stdout.splitlines() if line.strip().startswith(("http://", "https://"))), None)
    if not url:
        detail = "yt-dlp did not return a usable HTTP stream URL."
        _log(detail)
        return None, detail
    return url, None


def _stop_legacy_riya_players() -> None:
    """Stop only legacy Riya MediaPlayer PowerShell processes, never Chrome or other apps."""
    if sys.platform != "win32":
        return
    ps = """
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process | Where-Object {
    $_.Name -ieq 'powershell.exe' -and
    $_.CommandLine -match 'presentationCore' -and
    $_.CommandLine -match 'MediaPlayer' -and
    $_.CommandLine -match 'Riya_Media\\music_cache'
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}
"""
    try:
        subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                       capture_output=True, timeout=5, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except Exception as exc:
        _log(f"Could not check for legacy Riya music processes: {exc}")


def _kill_process_soon(proc, delay: float = 0.0) -> None:
    """Terminate one FFplay stream without holding the caller."""
    def _kill():
        if delay:
            time.sleep(delay)
        try:
            if proc.poll() is None:
                if sys.platform == "win32":
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                                   capture_output=True, timeout=5)
                else:
                    proc.terminate()
        except Exception as exc:
            _log(f"Error killing music player: {exc}")
    threading.Thread(target=_kill, daemon=True, name="RiyaMusicKill").start()


def _stop_current_playback() -> None:
    global _CURRENT_PROCESS, _IS_PLAYING, _CURRENT_TITLE, _WORKER_THREAD, _ACTIVE_STOP_EVENT, _STOP_EVENT
    # Each playback session owns its own stop event. Never clear an old worker's
    # event when a replacement song starts, or an old resolver may start again.
    active_stop = _ACTIVE_STOP_EVENT
    active_stop.set()
    _STOP_EVENT.set()
    with _LOCK:
        proc = _CURRENT_PROCESS
        _CURRENT_PROCESS = None
        _IS_PLAYING = False
        _CURRENT_TITLE = ""
    if proc is not None:
        try:
            if proc.poll() is None:
                if sys.platform == "win32":
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True, timeout=5)
                else:
                    proc.terminate()
        except Exception as exc:
            _log(f"Error stopping music player: {exc}")
    thread = _WORKER_THREAD
    if thread and thread.is_alive() and thread is not threading.current_thread():
        thread.join(timeout=2)
    # Older versions launched an untracked infinite PowerShell loop. Stop only
    # those processes when their command line identifies Riya's music cache.
    _stop_legacy_riya_players()


def _advance_track(wait_s: float = 6.0) -> str:
    """End the current stream; the running worker then resolves the next one.

    This is the "next"/"change song" path: the queue keeps going under the same
    query, and already-played tracks are excluded, so the same top hit cannot
    come back.
    """
    with _LOCK:
        proc = _CURRENT_PROCESS
        title = _CURRENT_TITLE
        if proc is None or proc.poll() is not None:
            return "Boss, abhi koi track nahi chal raha hai, isliye skip karne ke liye kuch nahi hai."
    _kill_process_soon(proc)
    # Wait until the worker has moved on so the caller reports the truth.
    deadline = time.monotonic() + wait_s
    while time.monotonic() < deadline:
        with _LOCK:
            now = _CURRENT_PROCESS
            if now is not None and now is not proc and now.poll() is None:
                new_title = _CURRENT_TITLE
                _log(f"Advanced from {title!r} to {new_title!r}")
                return f"Boss, '{title}' skip kar diya. Ab '{new_title}' chal raha hai."
        time.sleep(0.1)
    return f"Boss, '{title}' skip kar diya; agla track load ho raha hai."


def _play_one_stream(
    stream_url: str,
    title: str,
    stop_event: threading.Event,
    first_started: threading.Event | None = None,
    first_result: dict | None = None,
) -> tuple[bool, str]:
    """Play an online audio stream with FFplay without saving the media."""
    global _CURRENT_PROCESS, _CURRENT_TITLE, _IS_PLAYING

    ffplay = shutil.which("ffplay")
    if not ffplay:
        return False, "FFplay was not found on PATH."

    if stop_event.is_set():
        return True, "STOPPED"

    proc = None
    log_path = _LOG_DIR / "music_player.log"

    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        _log(f"Starting FFplay online stream: {title}")

        command = [
            ffplay,
            "-nodisp",
            "-vn",
            "-autoexit",
            "-loglevel", "warning",
            "-volume", "100",
            "-rw_timeout", "15000000",
            stream_url,
        ]

        with log_path.open("a", encoding="utf-8", errors="replace") as log:
            proc = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )

        with _LOCK:
            _CURRENT_PROCESS = proc
            _CURRENT_TITLE = title
            _IS_PLAYING = False

        # Give FFplay a moment to detect immediate startup failures. A skip
        # request during this window kills the process, which shows up as an
        # exit and is reported as SKIPPED rather than a failure.
        startup_deadline = time.monotonic() + 1.2
        while time.monotonic() < startup_deadline:
            if stop_event.is_set():
                return True, "STOPPED"

            exit_code = proc.poll()
            if exit_code is not None:
                if not _stream_is_current(proc):
                    return True, "SKIPPED"
                detail = f"FFplay exited during startup with code {exit_code}."
                _log(f"{detail} Track: {title}")
                return False, detail

            time.sleep(0.1)

        if stop_event.is_set():
            return True, "STOPPED"

        with _LOCK:
            if _CURRENT_PROCESS is proc:
                _IS_PLAYING = True

        # Tell the caller that the player process started; this does not
        # guarantee that sound is audible through the selected audio device.
        if first_started is not None and first_result is not None:
            if not first_started.is_set():
                first_result.update(ok=True, error=None)
                first_started.set()

        while not stop_event.is_set():
            exit_code = proc.poll()
            if exit_code is not None:
                if not _stream_is_current(proc):
                    return True, "SKIPPED"
                if exit_code == 0:
                    return True, "ENDED"
                return False, f"FFplay exited with code {exit_code}."

            time.sleep(0.25)

        return True, "STOPPED"

    except Exception as exc:
        _log(f"FFplay error for {title!r}: {exc}")
        return False, f"FFplay error: {exc}"

    finally:
        with _LOCK:
            if proc is not None and _CURRENT_PROCESS is proc:
                _CURRENT_PROCESS = None
                _IS_PLAYING = False


def _stream_is_current(proc) -> bool:
    """False when the registry has moved off this process, i.e. it was skipped."""
    with _LOCK:
        return _CURRENT_PROCESS is proc


def _next_track(query: str, played: list[str]) -> dict | None:
    """First search result for this query that has not been played yet."""
    seen = set(played)
    for item in _search_results(query):
        if item["id"] not in seen:
            return item
    return None


def _playlist_worker(query: str, first_started: threading.Event, first_result: dict, stop_event: threading.Event) -> None:
    """Resolve and stream tracks one at a time until stop is requested."""
    global _IS_PLAYING, _CURRENT_TITLE
    track_count = 0
    failures = 0
    while not stop_event.is_set():
        try:
            item = _next_track(query, _played_ids(query))
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
            _log(f"Could not resolve next stream for {query!r}: {error}")
            if not first_started.is_set():
                first_result.update(ok=False, error=error)
                first_started.set()
            failures += 1
            if failures >= 2:
                break
            stop_event.wait(2)
            continue
        if stop_event.is_set():
            break
        if not item:
            error = "All matching tracks have already been played. Say play music again to start a fresh queue."
            _log(f"No unplayed results left for {query!r}")
            if not first_started.is_set():
                first_result.update(ok=False, error=error)
                first_started.set()
            break

        failures = 0
        track_count += 1
        title = item["title"]
        stream_url, resolve_err = _resolve_direct_stream_url(item["url"])
        if not stream_url:
            _log(f"Direct stream resolution failed for {title}: {resolve_err}")
            _record_played(query, item["id"])
            if not first_started.is_set():
                first_result.update(ok=False, error=resolve_err or "Could not resolve audio stream URL.")
                first_started.set()
            failures += 1
            if failures >= 2:
                break
            stop_event.wait(1)
            continue
        ok, detail = _play_one_stream(stream_url, title, stop_event, first_started, first_result)
        _record_played(query, item["id"])
        if detail in ("STOPPED", "SKIPPED"):
            if detail == "SKIPPED":
                _log(f"Skipped: {title}")
                continue
            break
        if ok:
            if not first_started.is_set():
                first_result.update(ok=True, error=None)
                first_started.set()
            _log(f"Stream finished: {title}")
            continue
        _log(f"Stream playback failed for {title}: {detail}")
        if not first_started.is_set():
            first_result.update(ok=False, error=detail)
            first_started.set()
        failures += 1
        if failures >= 2:
            break
        stop_event.wait(2)

    with _LOCK:
        _IS_PLAYING = False
        _CURRENT_TITLE = ""
    if not first_started.is_set():
        first_result.update(ok=False, error="Playback stopped before a stream was confirmed.")
        first_started.set()


def play_background_music(parameters=None, player=None, session_memory=None, speak=None):
    global _IS_PLAYING, _CURRENT_TITLE, _WORKER_THREAD, _ACTIVE_STOP_EVENT, _STOP_EVENT, _CURRENT_QUERY
    params = parameters or {}
    action = (params.get("action") or "play").lower().strip()
    query = (params.get("query") or params.get("song") or "").strip()
    raw_uid = params.get("_verified_owner_user_id")
    owner_user_id = int(raw_uid) if raw_uid is not None else None
    device_id = (params.get("device_id") or "").strip() or None
    client_mode = (params.get("_client_mode") or "").strip().lower()
    is_multi = os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
    action = {
        "next_track": "next", "skip": "next", "skip_track": "next",
        "change song": "next", "change": "next", "next song": "next",
        "previous": "previous", "prev": "previous", "back": "previous",
    }.get(action, action)

    if player:
        try: player.write_log(f"[Music] Action: {action} Query: {query}")
        except Exception: pass
    print(f"[Music] Background Music: {action} - {query}")

    # In multi-user web mode, NEVER play audio on the central server speakers!
    if is_multi and client_mode == "web" and not device_id:
        if action == "status":
            sess = get_music_session(owner_user_id, device_id)
            return f"[STATUS: CLIENT_PLAYBACK_REQUIRED] Server audio disabled for web sessions. State: {sess.status_dict()['state']}."
        return (
            "[STATUS: CLIENT_PLAYBACK_REQUIRED] Website playback runs on your browser/device, "
            "not the central server. Connect your local RIYA Desktop Agent or use the in-browser player."
        )

    # Scoped per-user/per-device session branch (keeps multi-user playback completely isolated).
    if owner_user_id is not None:
        sess = get_music_session(owner_user_id, device_id)
        if action in ("volume", "set_volume"):
            try:
                vol = max(0, min(100, int(params.get("volume", 100))))
            except (TypeError, ValueError):
                return "[STATUS: FAILED] Volume must be an integer between 0 and 100."
            with sess.lock:
                sess.volume = vol
            return f"[STATUS: UPDATED] Volume preference set to {vol}% for your session."
        if action == "loop":
            loop_val = bool(params.get("loop", not sess.loop))
            with sess.lock:
                sess.loop = loop_val
            return f"[STATUS: UPDATED] Loop mode {'enabled' if loop_val else 'disabled'} for your session."
        if action in ("stop", "off"):
            stop_session_playback(sess)
            return "[STATUS: STOPPED] Stopped your music session (other users unaffected)."
        if action == "pause":
            with sess.lock:
                sess.paused = True
            stop_session_playback(sess)
            with sess.lock:
                sess.paused = True
            return "[STATUS: PAUSED] Paused your music session (other users unaffected)."
        if action == "resume":
            with sess.lock:
                prev_q = sess.current_query
                sess.paused = False
            if not prev_q:
                return "[STATUS: FAILED] No previous track to resume in your session."
            query = prev_q
            action = "play"
        if action == "status":
            st = sess.status_dict()
            ffplay_path = shutil.which("ffplay")
            if st["state"] == "playing_unverified":
                return f"[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] '{st['title']}' running for your session (vol={st['volume']}%, loop={st['loop']}, pid={st['pid']})."
            return f"[STATUS: {st['state'].upper()}] No active music in your session (vol={st['volume']}%, loop={st['loop']}, ffplay={'OK' if ffplay_path else 'MISSING'})."
        if action == "list_sessions":
            items = list_music_sessions(owner_user_id=owner_user_id, is_admin=bool(params.get("_is_admin", False)))
            return f"Music sessions ({len(items)}): " + json.dumps(items)
        if action == "play":
            if not query:
                query = sess.current_query or "Hindi Bollywood lofi chill music"
            if sys.platform != "win32":
                return "[STATUS: FAILED] Local FFplay streaming is configured for Windows Desktop."
            if not shutil.which("ffplay"):
                return "[STATUS: FAILED] FFplay was not found on PATH."
            stop_session_playback(sess)
            with sess.lock:
                sess.current_query = query
                sess.paused = False
                sess.stop_event = threading.Event()
                ev = sess.stop_event
            first_started = threading.Event()
            first_result: dict = {}

            def _scoped_worker():
                try:
                    results = _search_results(query)
                except Exception as exc:
                    first_result.update(ok=False, error=f"{type(exc).__name__}: {exc}")
                    first_started.set()
                    return
                if not results:
                    first_result.update(ok=False, error="No matching tracks found.")
                    first_started.set()
                    return
                idx = 0
                while not ev.is_set() and idx < len(results):
                    item = results[idx]
                    url, r_err = _resolve_direct_stream_url(item["url"])
                    if not url:
                        idx += 1
                        continue
                    ffplay = shutil.which("ffplay")
                    if not ffplay:
                        first_result.update(ok=False, error="FFplay missing on PATH.")
                        first_started.set()
                        return
                    cmd = [
                        ffplay, "-nodisp", "-vn", "-autoexit", "-loglevel", "warning",
                        "-volume", str(sess.volume), "-rw_timeout", "15000000", url,
                    ]
                    proc = subprocess.Popen(
                        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    with sess.lock:
                        sess.process = proc
                        sess.current_title = item["title"]
                        sess.is_playing = True
                    if not first_started.is_set():
                        first_result.update(ok=True, title=item["title"], pid=proc.pid)
                        first_started.set()
                    while not ev.is_set() and proc.poll() is None:
                        time.sleep(0.25)
                    if ev.is_set():
                        break
                    if sess.loop:
                        continue
                    idx += 1
                with sess.lock:
                    sess.process = None
                    sess.is_playing = False
                if not first_started.is_set():
                    first_result.update(ok=False, error="No playable audio stream found.")
                    first_started.set()

            worker = threading.Thread(target=_scoped_worker, daemon=True, name=f"RiyaMusic_{sess.session_key}")
            with sess.lock:
                sess.worker_thread = worker
            worker.start()
            if not first_started.wait(timeout=45):
                stop_session_playback(sess)
                return f"[STATUS: FAILED] '{query}' stream did not start within 45s."
            if not first_result.get("ok"):
                stop_session_playback(sess)
                return f"[STATUS: FAILED] '{query}' could not start: {first_result.get('error', 'unknown')}"
            return (
                f"[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] '{first_result.get('title') or query}' "
                f"FFplay stream started for your session (pid={first_result.get('pid')}, vol={sess.volume}%, loop={sess.loop})."
            )

    if action in ("stop", "pause", "off"):
        _stop_current_playback()
        return "Boss, Riya ka background music player stop kar diya hai. Agar audio ab bhi sunai de, source kisi aur app/tab mein ho sakta hai."

    if action == "status":
        ffplay_path = shutil.which("ffplay")
        with _LOCK:
            if _IS_PLAYING and _CURRENT_PROCESS and _CURRENT_PROCESS.poll() is None:
                return (
                    f"[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] Boss, '{_CURRENT_TITLE}' ka FFplay process "
                    f"(pid={_CURRENT_PROCESS.pid}) chal raha hai (audio audibility OS mixer se alag verify nahi ki gayi)."
                )
        return f"[STATUS: NOT_VERIFIED] Boss, abhi online music nahi chal raha hai (ffplay={'OK' if ffplay_path else 'MISSING'})."

    if action == "next":
        # A skip keeps the current query and queue; it must never start a new
        # search, which is what replayed the same top hit before.
        if not _IS_PLAYING:
            return "[STATUS: FAILED] Boss, abhi koi track nahi chal raha hai. Play music kahiye, phir main next kar dungi."
        return _advance_track()

    if action == "previous":
        return "[STATUS: FAILED] Boss, previous track playback abhi support nahi karta; next kahiye ya play music se naya queue shuru kar dijiye."

    if not query:
        query = "Hindi Bollywood lofi chill music"

    if sys.platform != "win32":
        return "[STATUS: FAILED] Boss, online background streaming ka yeh player abhi Windows ke liye configured hai."

    if not shutil.which("ffplay"):
        return "[STATUS: FAILED] Boss, background audio play nahi ho saka: FFplay was not found on PATH."

    # Stop the previous Riya stream first. A new per-session event prevents an
    # old search/resolve thread from reviving after the new song starts.
    _stop_current_playback()
    # Every fresh play starts a new queue: never replay what already played.
    _clear_history(query)
    stop_event = threading.Event()
    _ACTIVE_STOP_EVENT = stop_event
    _STOP_EVENT = stop_event
    _CURRENT_QUERY = query
    first_started = threading.Event()
    first_result: dict = {}
    worker = threading.Thread(target=_playlist_worker, args=(query, first_started, first_result, stop_event), daemon=True, name="RiyaOnlineMusic")
    _WORKER_THREAD = worker
    worker.start()
    if not first_started.wait(timeout=45):
        _stop_current_playback()
        return f"[STATUS: FAILED] Boss, '{query}' ka online stream 45 seconds mein start confirm nahi hua. Internet ya yt-dlp logs check karein."
    if not first_result.get("ok"):
        _stop_current_playback()
        error = str(first_result.get("error") or "Unknown stream error")
        return f"[STATUS: FAILED] Boss, '{query}' online play nahi ho saka: {error[:220]}"
    with _LOCK:
        now_playing = _CURRENT_TITLE
        proc_pid = _CURRENT_PROCESS.pid if (_CURRENT_PROCESS and _CURRENT_PROCESS.poll() is None) else None
    if proc_pid:
        return (
            f"[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] Boss, '{now_playing or query}' FFplay background stream start hua "
            f"(pid={proc_pid}). Process running hai; audible speaker output independent sensor se verify nahi kiya ja sakta. "
            "'Next' se agla track, 'Stop music' se band."
        )
    return f"[STATUS: FAILED] Boss, '{now_playing or query}' ke liye FFplay process active nahi raha."


TOOL = {
    "name": "play_background_music",
    "description": (
        "Online-only background music streaming. Does not download or cache songs. "
        "Supports play, next, previous, stop, pause, and status. "
        "Use action='next' for 'next song', 'change song', 'skip this song' — never a new play. "
        "A new play request stops/replaces the prior Riya stream. After each track ends, "
        "the next unplayed matching track continues automatically until stopped."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {"type": "STRING", "description": "play | next | previous | stop | pause | status (default: play)"},
            "query": {"type": "STRING", "description": "Song name, artist, or music genre to stream online (play only)"},
        },
        "required": [],
    },
    "handler": play_background_music,
}
