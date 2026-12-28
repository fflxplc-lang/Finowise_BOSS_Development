import os
import threading
#youtube_video.py
import json
import re
import sys
import time
import subprocess
import shutil
from pathlib import Path
from datetime import datetime
from urllib.parse import quote_plus

try:
    import pyautogui
    _PYAUTOGUI = True
except Exception:
    # Optional desktop automation may fail to initialize in headless sessions.
    pyautogui = None
    _PYAUTOGUI = False

try:
    import numpy as np
    _NUMPY = True
except ImportError:
    _NUMPY = False

try:
    import requests
    _REQUESTS_OK = True
except ImportError:
    _REQUESTS_OK = False

try:
    from youtube_transcript_api import YouTubeTranscriptApi
    _TRANSCRIPT_OK = True
except ImportError:
    _TRANSCRIPT_OK = False

# Keep this action self-contained: the project has a config/ data directory,
# not a config.py module exporting these helpers.
def is_windows() -> bool:
    return sys.platform.startswith("win")

def is_mac() -> bool:
    return sys.platform == "darwin"

def is_linux() -> bool:
    return sys.platform.startswith("linux")


def _get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent.parent


BASE_DIR        = _get_base_dir()
API_CONFIG_PATH = BASE_DIR / "config" / "api_keys.json"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}

_YT_VIDEO_FILTER = "EgIQAQ%3D%3D"


def _get_api_key() -> str:
    with open(API_CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)["gemini_api_key"]


def _open_url(url: str) -> None:
    try:
        if is_mac():
            subprocess.Popen(["open", url])
        elif is_linux():
            subprocess.Popen(["xdg-open", url])
        else:
            subprocess.Popen(["cmd", "/c", "start", "", url], shell=False)
    except Exception as e:
        print(f"[YouTube] âš ï¸ open_url failed: {e}")

def _scrape_first_video_url(query: str) -> str | None:

    if not _REQUESTS_OK:
        return None

    search_url = (
        f"https://www.youtube.com/results"
        f"?search_query={quote_plus(query)}"
        f"&sp={_YT_VIDEO_FILTER}"
    )

    try:
        r    = requests.get(search_url, headers=HEADERS, timeout=10)
        html = r.text

        video_ids = re.findall(r'"videoId":"([A-Za-z0-9_-]{11})"', html)

        seen = set()
        for vid in video_ids:
            if vid in seen:
                continue
            seen.add(vid)

            if f'/shorts/{vid}' in html:
                continue
            return f"https://www.youtube.com/watch?v={vid}"

    except Exception as e:
        print(f"[YouTube] âš ï¸ scrape_first_video_url failed: {e}")

    return None

def _extract_video_id(url: str) -> str | None:
    match = re.search(
        r"(?:v=|\/v\/|youtu\.be\/|\/embed\/|\/shorts\/)([A-Za-z0-9_-]{11})", url
    )
    return match.group(1) if match else None


def _is_valid_youtube_url(url: str) -> bool:
    return bool(re.search(r"(youtube\.com|youtu\.be)", url or ""))


def _ask_for_url(prompt_text: str = "YouTube video URL:") -> str | None:
    try:
        import tkinter as tk
        from tkinter import simpledialog

        root = tk._default_root
        if root is None:
            root = tk.Tk()
            root.withdraw()

        url = simpledialog.askstring("J.A.R.V.I.S", prompt_text, parent=root)
        return url.strip() if url else None
    except Exception as e:
        print(f"[YouTube] âš ï¸ URL dialog failed: {e}")
        return None


def _get_transcript(video_id: str) -> str | None:
    """Fetch a transcript across old and current youtube-transcript-api APIs."""
    if not _TRANSCRIPT_OK:
        return None
    try:
        api = YouTubeTranscriptApi()
        transcript_list = api.list(video_id) if hasattr(api, "list") else YouTubeTranscriptApi.list_transcripts(video_id)
        transcript = None
        lang_priority = ["en", "tr", "de", "fr", "es", "it", "pt", "ru", "ja", "ko", "ar", "zh"]
        try:
            transcript = transcript_list.find_manually_created_transcript(lang_priority)
        except Exception:
            pass
        if transcript is None:
            try:
                transcript = transcript_list.find_generated_transcript(lang_priority)
            except Exception:
                try:
                    transcript = next(iter(transcript_list), None)
                except Exception:
                    transcript = None
        if transcript is None:
            return None
        fetched = transcript.fetch()
        pieces = []
        for entry in fetched:
            text = entry.get("text", "") if isinstance(entry, dict) else getattr(entry, "text", "")
            if text:
                pieces.append(str(text).replace("\n", " ").strip())
        return " ".join(pieces) or None
    except Exception as e:
        print(f"[YouTube] Transcript fetch failed for {video_id}: {type(e).__name__}: {e}")
        return None


def _summarize_with_gemini(transcript: str, video_url: str) -> str:
    from google.genai import types
    from core import gemini

    max_chars = 80000
    truncated = transcript[:max_chars] + ("..." if len(transcript) > max_chars else "")
    # A whole transcript can be 80k characters, hence the long deadline â€” but a
    # deadline there is, and the ladder in core/gemini.py picks the model.
    response = gemini.call(
        f"Please summarize this YouTube video transcript:\n\n{truncated}",
        tier=gemini.SMART,
        timeout_ms=60_000,
        config=types.GenerateContentConfig(
            system_instruction=(
                "You are Riya, an AI assistant built by Ananda in Hosahalli for Boss. "
                "Summarize YouTube video transcripts clearly and concisely. "
                "Structure: 1-sentence overview, then 3-5 key points. "
                "Be direct. Address the user as 'Boss'. "
                "Match the language of the transcript."
            )
        )
    )
    if response is None:
        if gemini.get_last_error() == gemini.AUTH_FAILURE_MESSAGE:
            raise RuntimeError(gemini.AUTH_FAILURE_MESSAGE)
        return "I couldn't reach Gemini to summarise that transcript, Boss."
    return (response.text or "").strip()


def _save_summary(content: str, video_url: str) -> str:
    ts       = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"youtube_summary_{ts}.txt"
    desktop  = Path.home() / "Desktop"
    desktop.mkdir(parents=True, exist_ok=True)
    filepath = desktop / filename

    header = (
        f"JARVIS â€” YouTube Summary\n"
        f"{'â”€' * 50}\n"
        f"URL    : {video_url}\n"
        f"Date   : {datetime.now().strftime('%Y-%m-%d %H:%M')}\n"
        f"{'â”€' * 50}\n\n"
    )
    filepath.write_text(header + content, encoding="utf-8")

    try:
        if is_windows():
            subprocess.Popen(["notepad.exe", str(filepath)])
        elif is_mac():
            subprocess.Popen(["open", "-t", str(filepath)])
        else:
            subprocess.Popen(["xdg-open", str(filepath)])
    except Exception as e:
        print(f"[YouTube] âš ï¸ Could not open text editor: {e}")

    return str(filepath)


def _scrape_video_info(video_id: str) -> dict:
    if not _REQUESTS_OK:
        return {}
    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        r    = requests.get(url, headers=HEADERS, timeout=12)
        html = r.text
        info = {}

        for key, pattern in [
            ("title",    r'"title":\{"runs":\[\{"text":"([^"]+)"'),
            ("channel",  r'"ownerChannelName":"([^"]+)"'),
            ("views",    r'"viewCount":"(\d+)"'),
            ("duration", r'"lengthSeconds":"(\d+)"'),
            ("likes",    r'"label":"([0-9,]+ likes)"'),
        ]:
            match = re.search(pattern, html)
            if match:
                raw = match.group(1)
                if key == "views":
                    info[key] = f"{int(raw):,}"
                elif key == "duration":
                    secs = int(raw)
                    info[key] = f"{secs // 60}:{secs % 60:02d}"
                else:
                    info[key] = raw

        return info
    except Exception as e:
        print(f"[YouTube] âš ï¸ Info scrape failed: {e}")
        return {}


def _scrape_trending(region: str = "TR", max_results: int = 8) -> list[dict]:
    if not _REQUESTS_OK:
        return []
    url = f"https://www.youtube.com/feed/trending?gl={region.upper()}"
    try:
        r    = requests.get(url, headers=HEADERS, timeout=12)
        html = r.text

        titles   = re.findall(r'"title":\{"runs":\[\{"text":"([^"]+)"\}\]', html)
        channels = re.findall(r'"ownerText":\{"runs":\[\{"text":"([^"]+)"', html)

        results, seen = [], set()
        for i, title in enumerate(titles):
            if title in seen or len(title) < 5:
                continue
            seen.add(title)
            channel = channels[i] if i < len(channels) else "Unknown"
            results.append({"rank": len(results) + 1, "title": title, "channel": channel})
            if len(results) >= max_results:
                break

        return results
    except Exception as e:
        print(f"[YouTube] âš ï¸ Trending scrape failed: {e}")
        return []

_PLAYBACK_MODES = ("auto", "foreground", "background")

# Unified playback state machine constants
STATUS_BROWSER_OPENED = "BROWSER_OPENED"
STATUS_WEBSITE_OPENED = "WEBSITE_OPENED"
STATUS_SEARCH_COMPLETED = "SEARCH_COMPLETED"
STATUS_MEDIA_SELECTED = "MEDIA_SELECTED"
STATUS_PLAY_COMMAND_SENT = "PLAY_COMMAND_SENT"
STATUS_PLAYBACK_VERIFIED = "PLAYBACK_VERIFIED"
STATUS_FAILED = "FAILED"
STATUS_NOT_VERIFIED = "NOT_VERIFIED"


def _classify_playback_mode(query: str, requested_mode: str = "auto") -> str:
    """Deterministic playback mode router with strict priority:
    1. Explicit foreground/browser/YouTube intent -> 'foreground' (never overridden by 'music'/'song')
    2. Explicit background/FFplay intent -> 'background'
    3. Default for generic music requests -> 'foreground' (YouTube in managed browser)
    """
    mode = (requested_mode or "auto").strip().lower()
    if mode in {"foreground", "video", "watch", "youtube", "browser", "chrome"}:
        return "foreground"
    if mode in {"background", "audio", "ffplay", "headless"}:
        return "background"

    q = (query or "").lower()

    # Priority 1: Explicit foreground / YouTube / browser keywords (English, Hindi, Kannada)
    fg_terms = (
        "youtube", "youtub", "youtu.be", "browser", "chrome", "edge", "tab",
        "in browser", "on youtube", "in youtube", "youtub me", "youtube me",
        "youtube mein", "browser me", "browser mein", "youtube nalli", "browser nalli",
        "watch", "full video", "watch video", "video clip", "movie", "film",
        "episode", "series", "show", "cartoon", "anime", "documentary", "trailer",
        "short film", "web series", "screen", "foreground",
    )
    if any(term in q for term in fg_terms):
        return "foreground"

    # Priority 2: Explicit background / FFplay keywords (English, Hindi, Kannada)
    bg_terms = (
        "background", "bg music", "ffplay", "audio only", "audio-only",
        "headless", "without browser", "no browser", "bina browser",
        "background me", "background mein", "hinnele",
    )
    if any(term in q for term in bg_terms):
        return "background"

    # Priority 3: Default policy for generic music requests -> foreground YouTube
    return "foreground"


def _clean_music_query(raw_query: str) -> str:
    """Strip routing/filler words while keeping real song/artist terms intact."""
    q = (raw_query or "").strip()
    if not q:
        return ""
    patterns = (
        r"\b(in|on|via|using|with)\s+(youtube|youtub|browser|chrome|ffplay|background)\b",
        r"\b(youtube|youtub|browser|chrome|background)\s+(me|mein|nalli|par|pe)\b",
        r"\b(play|karo|chalao|bajao|lagao|haaku|open|please|boss|riya)\b",
        r"\b(audio[\s-]*only|headless|foreground)\b",
    )
    cleaned = q
    for pat in patterns:
        cleaned = re.sub(pat, " ", cleaned, flags=re.IGNORECASE)
    cleaned = " ".join(cleaned.split()).strip(" ,.-!?")
    return cleaned or "top hindi english songs"


_VIDEO_SESSIONS_LOCK = threading.RLock()
_VIDEO_SESSIONS: dict[str, dict] = {}


def _video_session_key(owner_user_id=None) -> str:
    return f"u_{int(owner_user_id)}" if owner_user_id is not None else "local"


def _set_video_session(owner_user_id, mode: str, state: str, url: str = "") -> None:
    key = _video_session_key(owner_user_id)
    with _VIDEO_SESSIONS_LOCK:
        _VIDEO_SESSIONS[key] = {
            "owner_user_id": owner_user_id,
            "mode": mode,
            "state": state,
            "url": url,
            "updated_at": time.time(),
        }


def get_video_session(owner_user_id=None) -> dict:
    key = _video_session_key(owner_user_id)
    with _VIDEO_SESSIONS_LOCK:
        return dict(_VIDEO_SESSIONS.get(key) or {"owner_user_id": owner_user_id, "mode": "none", "state": "stopped", "url": ""})


def stop_user_video_sessions(owner_user_id: int) -> bool:
    key = _video_session_key(owner_user_id)
    with _VIDEO_SESSIONS_LOCK:
        removed = _VIDEO_SESSIONS.pop(key, None)
    return removed is not None


def _navigate_existing_browser_tab(url: str, player=None, owner_user_id=None) -> str:
    """Navigate Riya's managed browser page instead of opening another tab."""
    try:
        from actions.browser_control import browser_control as _browser_control
        bc_params = {"action": "go_to", "url": url, "browser": "chrome"}
        if owner_user_id is not None:
            bc_params["_verified_owner_user_id"] = int(owner_user_id)
        result = _browser_control(bc_params, player=player)
        text = str(result or "")
        if text.startswith("Navigated") or "-> https://www.youtube.com/" in text:
            return text
        # Do not open a second tab as a fallback: report the real limitation.
        return f"Could not reuse the current browser tab: {text[:300]}"
    except Exception as exc:
        return f"Could not navigate the current browser tab: {type(exc).__name__}: {exc}"



_AD_WATCHER_THREAD = None
_AD_WATCHER_STOP = threading.Event()

def _start_youtube_ad_watcher(player=None) -> None:
    """Background watcher thread that continuously detects and auto-skips YouTube ads."""
    global _AD_WATCHER_THREAD, _AD_WATCHER_STOP
    _AD_WATCHER_STOP.set()
    time.sleep(0.05)
    _AD_WATCHER_STOP = threading.Event()

    def _watcher_loop():
        from actions.browser_control import browser_control as _bc
        consecutive_not_yt = 0
        while not _AD_WATCHER_STOP.is_set():
            time.sleep(1.2)
            if _AD_WATCHER_STOP.is_set():
                break
            try:
                url_res = _bc({"action": "get_url", "browser": "chrome"})
                cur_url = str(url_res or "").lower()
                if "youtube.com/watch" in cur_url or "youtube.com/embed" in cur_url or "youtu.be" in cur_url:
                    consecutive_not_yt = 0
                    skip_res = _bc({"action": "skip_ad", "browser": "chrome"})
                    if skip_res and "no active" not in skip_res.lower() and "error" not in skip_res.lower():
                        print(f"[YouTube] ⏭️ Auto-skipped ad: {skip_res}")
                        if player:
                            try:
                                player.write_log(f"[YouTube] ⏭️ Auto-skipped ad: {skip_res}")
                            except Exception:
                                pass
                else:
                    consecutive_not_yt += 1
                    if consecutive_not_yt > 50:  # ~60 seconds away from YouTube watch page
                        break
            except Exception:
                pass

    _AD_WATCHER_THREAD = threading.Thread(target=_watcher_loop, daemon=True, name="YouTubeAdWatcher")
    _AD_WATCHER_THREAD.start()

def _handle_skip_ad(parameters: dict, player) -> str:
    from actions.browser_control import browser_control as _bc
    res = _bc({"action": "skip_ad", "browser": "chrome"}, player=player)
    return f"Boss, YouTube ad status: {res}"

def _handle_play(parameters: dict, player) -> str:
    raw_query = (parameters.get("query") or "").strip()
    if not raw_query:
        return f"[STATUS: {STATUS_FAILED}] Boss, kripya batayein kaun sa song, music, ya video play karna hai?"

    if player:
        player.write_log(f"[YouTube] Media query: {raw_query}")

    # Pass raw query AND requested mode into the deterministic router so explicit
    # "youtube" / "browser" / "background" / "ffplay" always wins.
    mode = _classify_playback_mode(raw_query, parameters.get("mode", "auto"))
    query = _clean_music_query(raw_query)

    if mode == "background":
        # Check FFplay availability upfront before attempting hidden audio streaming.
        if not shutil.which("ffplay"):
            return (
                f"[STATUS: {STATUS_FAILED}] Background playback unavailable: "
                "FFplay was not found on PATH. Ask me to play it in YouTube browser (foreground) "
                "or install FFmpeg/FFplay."
            )
        try:
            from actions.background_music import play_background_music
            result = play_background_music(
                {"action": "play", "query": query}, player=player
            )
            return str(result)
        except Exception as exc:
            return f"[STATUS: {STATUS_FAILED}] Boss, background music start nahi ho saka: {type(exc).__name__}: {exc}"

    # ── Foreground YouTube flow (authorized browser tab + real state verification) ──
    video_url = _scrape_first_video_url(query)
    media_selected = bool(video_url and "youtube.com/watch" in video_url)
    target_url = video_url or (
        f"https://www.youtube.com/results?search_query={quote_plus(query)}"
        f"&sp={_YT_VIDEO_FILTER}"
    )

    navigation = _navigate_existing_browser_tab(target_url, player=player)
    if navigation.startswith("Could not") or "Navigation failed" in navigation or "Browser error" in navigation:
        return f"[STATUS: {STATUS_FAILED}] Boss, YouTube navigation failed: {navigation}"

    # Verify the actual current URL in the browser before claiming WEBSITE_OPENED.
    from actions.browser_control import browser_control as _browser_control
    try:
        actual_url_out = str(_browser_control({"action": "get_url", "browser": "chrome"}, player=player) or "")
    except Exception as exc:
        actual_url_out = f"error: {exc}"
    url_low = actual_url_out.lower()
    if "youtube.com" not in url_low and "youtu.be" not in url_low:
        return (
            f"[STATUS: {STATUS_BROWSER_OPENED} | {STATUS_FAILED}] "
            f"Browser navigation could not confirm YouTube loaded (current URL: {actual_url_out[:180]})."
        )

    # If only search results opened (no watch URL selected), report SEARCH_COMPLETED honestly.
    if not media_selected or "/results" in url_low:
        return (
            f"[STATUS: {STATUS_SEARCH_COMPLETED}] YouTube search opened for '{query}' "
            f"({actual_url_out[:160]}), but no specific track was selected or started yet."
        )

    # Attempt authorized Play button activation on the watch page.
    play_clicked = False
    play_detail = ""
    try:
        play_result = _browser_control({
            "action": "click", "selector": "button.ytp-large-play-button",
            "browser": "chrome"
        }, player=player)
        play_text = str(play_result or "")
        if any(token in play_text.lower() for token in ("could not", "not found", "ambiguous", "failed", "error")):
            play_result = _browser_control({
                "action": "smart_click", "description": "YouTube video Play button",
                "browser": "chrome"
            }, player=player)
            play_text = str(play_result or "")
        play_clicked = not any(token in play_text.lower() for token in ("could not", "not found", "ambiguous", "failed", "error"))
        play_detail = play_text[:180]
    except Exception as exc:
        play_detail = f"{type(exc).__name__}: {exc}"

    # Automatically start ad-skipper watcher only after reaching a watch page
    try:
        _browser_control({"action": "auto_skip_youtube_ads", "browser": "chrome"}, player=player)
        _browser_control({"action": "skip_ad", "browser": "chrome"}, player=player)
        _start_youtube_ad_watcher(player)
    except Exception as _ad_err:
        print(f"[YouTube] Ad-skipper setup notice: {_ad_err}")

    if not play_clicked:
        return (
            f"[STATUS: {STATUS_MEDIA_SELECTED} | {STATUS_NOT_VERIFIED}] "
            f"YouTube video opened for '{query}' ({target_url}), lekin Play button activate nahi hua "
            f"({play_detail}). Screen par Play dabayein."
        )

    # Real HTML5 <video> playback verification: check paused==False AND advancing currentTime.
    try:
        ms_raw = _browser_control(
            {"action": "get_media_state", "browser": "chrome"},
            player=player,
        )
        ms = json.loads(str(ms_raw)) if isinstance(ms_raw, str) and ms_raw.strip().startswith("{") else {}
    except Exception:
        ms = {}

    if ms.get("consent_or_login"):
        return (
            f"[STATUS: {STATUS_MEDIA_SELECTED} | {STATUS_NOT_VERIFIED}] "
            f"YouTube video opened ({target_url}), lekin consent/login wall detect hua ({ms.get('consent_or_login')}). "
            "Browser mein accept/sign in karke Play dabayein."
        )
    if ms.get("found") and ms.get("advancing") is True and ms.get("paused") is False:
        return (
            f"[STATUS: {STATUS_PLAYBACK_VERIFIED}] YouTube par '{query}' play ho raha hai! "
            f"URL: {target_url} (currentTime {ms.get('t1')}s -> {ms.get('t2')}s, duration={ms.get('duration')}s, muted={ms.get('muted')})."
        )
    if ms.get("found") and ms.get("paused") is True:
        return (
            f"[STATUS: {STATUS_PLAY_COMMAND_SENT} | {STATUS_NOT_VERIFIED}] "
            f"YouTube video open hai ({target_url}) aur Play command bheja gaya, lekin video abhi PAUSED hai "
            "(autoplay restriction ya ad/consent ho sakta hai). Screen par Play dabayein."
        )
    return (
        f"[STATUS: {STATUS_PLAY_COMMAND_SENT} | {STATUS_NOT_VERIFIED}] "
        f"YouTube video open hai ({target_url}) aur Play command bheja gaya, "
        "lekin advancing playback confirm nahi ho saka."
    )

def _handle_summarize(parameters: dict, player, speak) -> str:
    if not _TRANSCRIPT_OK:
        return "youtube-transcript-api is not installed. Run: pip install youtube-transcript-api"

    # Prefer the URL supplied by the model/user; show a dialog only when absent.
    url = (parameters.get("url") or "").strip()
    if not url:
        url = _ask_for_url("Please paste the YouTube video URL:")
    if not url:
        return "No URL provided, Boss. Summary cancelled."
    if not _is_valid_youtube_url(url):
        return "That doesn't appear to be a valid YouTube URL, Boss."

    video_id = _extract_video_id(url)
    if not video_id:
        return "Could not extract video ID from that URL, Boss."

    if player:
        player.write_log(f"[YouTube] Summarizing: {url}")
    if speak:
        speak("Fetching the transcript now, Boss. One moment.")

    transcript = _get_transcript(video_id)
    if not transcript:
        return "I couldn't retrieve a transcript for that video, Boss."

    if speak:
        speak("Transcript retrieved. Generating summary now.")

    try:
        summary = _summarize_with_gemini(transcript, url)
    except Exception as e:
        return f"Summary generation failed, Boss: {e}"

    if speak:
        speak(summary)

    if parameters.get("save", False):
        saved_path = _save_summary(summary, url)
        return f"Summary complete and saved to Desktop: {saved_path}"

    return summary


def _handle_get_info(parameters: dict, player, speak) -> str:
    url = parameters.get("url", "").strip()
    if not url:
        url = _ask_for_url("Please paste the YouTube video URL:")
    if not url or not _is_valid_youtube_url(url):
        return "Please provide a valid YouTube URL, Boss."

    video_id = _extract_video_id(url)
    if not video_id:
        return "Could not extract video ID, Boss."

    if player:
        player.write_log(f"[YouTube] Getting info: {url}")

    info = _scrape_video_info(video_id)
    if not info:
        return "Could not retrieve video information, Boss."

    lines = [
        f"{key.capitalize()}: {info[key]}"
        for key in ("title", "channel", "views", "duration", "likes")
        if key in info
    ]
    result = "\n".join(lines)

    if speak:
        speak(f"Here's the video info, Boss. {result.replace(chr(10), '. ')}")

    return result


def _handle_trending(parameters: dict, player, speak) -> str:
    region = parameters.get("region", "TR").upper()

    if player:
        player.write_log(f"[YouTube] Trending: {region}")

    trending = _scrape_trending(region=region, max_results=8)
    if not trending:
        return f"Could not fetch trending videos for region {region}, Boss."

    lines  = [f"Top trending videos in {region}:"]
    lines += [f"{v['rank']}. {v['title']} â€” {v['channel']}" for v in trending]
    result = "\n".join(lines)

    if speak:
        top3   = trending[:3]
        spoken = "Here are the top trending videos, Boss. " + ". ".join(
            f"Number {v['rank']}: {v['title']} by {v['channel']}" for v in top3
        )
        speak(spoken)

    return result

_ACTION_MAP = {
    "play":      _handle_play,
    "skip_ad":   _handle_skip_ad,
    "skip_ads":  _handle_skip_ad,
    "summarize": _handle_summarize,
    "get_info":  _handle_get_info,
    "trending":  _handle_trending,
}


def youtube_video(
    parameters:     dict,
    response=None,
    player=None,
    session_memory=None,
    speak=None,
) -> str:
    params = parameters or {}
    action = params.get("action", "play").lower().strip()

    if player:
        player.write_log(f"[YouTube] Action: {action}")
    print(f"[YouTube] â–¶ï¸  Action: {action}  Params: {params}")

    raw_uid = params.get("_verified_owner_user_id")
    owner_user_id = int(raw_uid) if raw_uid is not None else None
    client_mode = (params.get("_client_mode") or "").strip().lower()
    is_multi = os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")

    if action in {"next", "next_track", "skip_track", "previous", "stop", "pause", "resume", "status"}:
        v_sess = get_video_session(owner_user_id)
        # If the user's active session is a foreground browser video, report/control THAT tab
        # instead of wrongly routing every control to FFplay background audio!
        if v_sess.get("mode") == "foreground" and action in {"pause", "resume", "stop", "status"}:
            if action == "status":
                return f"[STATUS: {str(v_sess.get('state') or 'stopped').upper()}] Foreground YouTube session (url={v_sess.get('url') or 'none'})."
            if action == "stop":
                _set_video_session(owner_user_id, "foreground", "stopped", "")
                try:
                    from actions.browser_control import browser_control as _bc
                    bc_p = {"action": "close_tab", "browser": "chrome"}
                    if owner_user_id is not None:
                        bc_p["_verified_owner_user_id"] = owner_user_id
                    _bc(bc_p, player=player)
                except Exception:
                    pass
                return "[STATUS: STOPPED] Foreground YouTube playback session stopped."
            new_state = "paused" if action == "pause" else "playing"
            _set_video_session(owner_user_id, "foreground", new_state, v_sess.get("url", ""))
            try:
                from actions.browser_control import browser_control as _bc
                bc_p = {"action": "press", "key": "k", "browser": "chrome"}
                if owner_user_id is not None:
                    bc_p["_verified_owner_user_id"] = owner_user_id
                _bc(bc_p, player=player)
            except Exception:
                pass
            return f"[STATUS: {new_state.upper()}] Sent {action} control to foreground YouTube tab."
        try:
            from actions.background_music import play_background_music
            bg_p = {"action": action}
            if owner_user_id is not None:
                bg_p["_verified_owner_user_id"] = owner_user_id
            if client_mode:
                bg_p["_client_mode"] = client_mode
            return str(play_background_music(bg_p, player=player))
        except Exception as exc:
            return f"Boss, music {action} request failed: {type(exc).__name__}: {exc}"

    if action == "play" and is_multi and client_mode == "web":
        q = (params.get("query") or params.get("video") or "").strip()
        watch_url = _scrape_first_video_url(q) if q else ""
        if watch_url:
            _set_video_session(owner_user_id, "client_web", "ready", watch_url)
            return f"[STATUS: CLIENT_PLAYBACK_REQUIRED] Open in your browser player: {watch_url}"
        return "[STATUS: CLIENT_PLAYBACK_REQUIRED] Website video playback runs in your browser, not on the central server."

    handler = _ACTION_MAP.get(action)
    if handler is None:
        return (
            f"Unknown YouTube action: '{action}'. "
            "Available: play, next, previous, stop, pause, status, skip_ad, summarize, get_info, trending."
        )

    try:
        if action == "play":
            out = handler(params, player) or "Done."
            if "[STATUS: PLAYBACK_VERIFIED]" in str(out) or "[STATUS: PLAY_COMMAND_SENT" in str(out):
                _set_video_session(owner_user_id, "foreground", "playing", "")
            return out
        return handler(params, player, speak) or "Done."
    except Exception as e:
        print(f"[YouTube] âŒ Error in {action}: {e}")
        return f"YouTube {action} failed, Boss: {e}"


# â”€â”€ Tool declaration (auto-discovered by core/action_loader.py) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
TOOL = {
    "name": "youtube_video",
    "description": "Controls YouTube media, songs, and videos with honest playback verification. Explicit 'youtube'/'browser'/'chrome' requests ALWAYS play in foreground YouTube; explicit 'background'/'ffplay' requests use FFplay background streaming; generic music defaults to foreground YouTube. Returns structured stages: [STATUS: BROWSER_OPENED | WEBSITE_OPENED | SEARCH_COMPLETED | MEDIA_SELECTED | PLAY_COMMAND_SENT | PLAYBACK_VERIFIED | NOT_VERIFIED | FAILED]. Supports play, next, previous, stop, pause, status, skip_ad, summarize, get_info, trending.",
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "play | next | previous | stop | pause | status | summarize | get_info | trending (default: play)"
            },
            "query": {
                "type": "STRING",
                "description": "Media search query. Songs/music/video songs play as background audio; movies, shows, cartoons, and watchable videos open in the foreground."
            },
            "mode": {
                "type": "STRING",
                "description": "auto (default), background (songs/music/audio), or foreground (movies/shows/cartoons/videos)."
            },
            "save": {
                "type": "BOOLEAN",
                "description": "Save summary to Notepad (summarize only)"
            },
            "region": {
                "type": "STRING",
                "description": "Country code for trending e.g. TR, US"
            },
            "url": {
                "type": "STRING",
                "description": "YouTube URL for summarize or get_info action. Supply the URL directly when the user provides one."
            }
        },
        "required": []
    },
    "handler": youtube_video,
}

