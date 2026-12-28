"""Comprehensive tests for Music Playback Reliability (Phases 2-9)."""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from actions import background_music as bm_mod
from actions import browser_control as bc_mod
from actions import youtube_video as yt_mod
from core import gemini
from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine
from core.intelligence.verification_engine import VerificationEngine
from core.intelligence.engine import IntelligenceEngine


# ── Phase 2: Deterministic Foreground/Background Routing ─────────────────────

@pytest.mark.parametrize(
    "query,req_mode,expected",
    [
        ("music play karo", "auto", "foreground"),
        ("music play karo youtube me", "auto", "foreground"),
        ("play this song in browser", "auto", "foreground"),
        ("open YouTube and play a song", "auto", "foreground"),
        ("music play karo youtube nalli", "auto", "foreground"),
        ("play music in background", "auto", "background"),
        ("play using ffplay", "auto", "background"),
        ("play song audio only", "auto", "background"),
        ("music play karo", "background", "background"),
        ("music play karo", "foreground", "foreground"),
    ],
)
def test_routing_priority_is_deterministic(query, req_mode, expected):
    assert yt_mod._classify_playback_mode(query, req_mode) == expected


def test_planning_engine_routes_youtube_music_to_foreground():
    iu = IntentUnderstanding()
    planner = PlanningEngine()
    parsed = iu.parse("music play karo youtube me")
    with patch("core.intelligence.planning_engine.emit_progress"):
        plan = planner.create_plan("music play karo youtube me", parsed)
    assert len(plan.steps) == 1
    assert plan.steps[0].tool_name == "youtube_video"
    assert plan.steps[0].tool_args.get("mode") == "foreground"


def test_clean_music_query_strips_routing_filler():
    assert "kesariya" in yt_mod._clean_music_query("play Kesariya song in youtube browser").lower()
    assert "youtube" not in yt_mod._clean_music_query("play Kesariya in youtube").lower()
    assert "ffplay" not in yt_mod._clean_music_query("play lofi using ffplay").lower()


# ── Phase 3/7: FFplay Available vs Unavailable ───────────────────────────────

def test_background_fails_honestly_when_ffplay_missing():
    with patch("actions.youtube_video.shutil.which", return_value=None):
        out = yt_mod._handle_play({"query": "play music in background", "mode": "background"}, player=None)
    assert "[STATUS: FAILED]" in out
    assert "FFplay" in out


def test_background_resolve_direct_stream_url_passthrough_and_extract():
    # Direct non-YouTube URL passes through untouched
    url, err = bm_mod._resolve_direct_stream_url("https://cdn.example.com/audio.mp3")
    assert url == "https://cdn.example.com/audio.mp3"
    assert err is None

    # YouTube watch URL extracts direct stream URL via yt_dlp without download
    fake_ydl_inst = MagicMock()
    fake_ydl_inst.__enter__.return_value = fake_ydl_inst
    fake_ydl_inst.extract_info.return_value = {"url": "https://rr1---sn.googlevideo.com/videoplayback?mime=audio"}
    fake_yt_dlp = SimpleNamespace(YoutubeDL=MagicMock(return_value=fake_ydl_inst))
    with patch.object(bm_mod, "_ensure_yt_dlp", return_value=True), \
         patch.dict(sys.modules, {"yt_dlp": fake_yt_dlp}):
        url2, err2 = bm_mod._resolve_direct_stream_url("https://www.youtube.com/watch?v=CLeZyIID9Bo")
    assert url2 == "https://rr1---sn.googlevideo.com/videoplayback?mime=audio"
    assert err2 is None


def test_background_reports_not_verified_even_when_ffplay_process_running():
    fake_proc = SimpleNamespace(pid=4242, poll=lambda: None)
    with patch("actions.background_music.shutil.which", return_value="C:/ffmpeg/ffplay.exe"), \
         patch.object(bm_mod, "_stop_current_playback"), \
         patch.object(bm_mod, "_clear_history"), \
         patch.object(bm_mod, "_playlist_worker", side_effect=lambda q, ev, res, stop: (
             res.update({"ok": True}),
             setattr(bm_mod, "_CURRENT_PROCESS", fake_proc),
             setattr(bm_mod, "_CURRENT_TITLE", "Test Track"),
             setattr(bm_mod, "_IS_PLAYING", True),
             ev.set(),
         )):
        try:
            out = bm_mod.play_background_music({"action": "play", "query": "lofi test"})
            assert "PLAY_COMMAND_SENT" in out
            assert "NOT_VERIFIED" in out
            assert "PLAYBACK_VERIFIED" not in out
        finally:
            bm_mod._CURRENT_PROCESS = None
            bm_mod._IS_PLAYING = False


# ── Phase 4: Stale Playwright Context Auto-Recovery ──────────────────────────

def test_stale_closed_context_recovers_once():
    class ClosedErr(Exception):
        pass

    async def _run():
        sess = bc_mod._BrowserSession("chrome")
        fake_page = MagicMock()
        fake_page.is_closed.return_value = False
        stale_ctx = MagicMock()
        stale_ctx.pages = []

        calls = {"new_page": 0, "close": 0, "launch": 0}

        async def _new_page():
            calls["new_page"] += 1
            if calls["new_page"] == 1:
                raise ClosedErr("Target page, context or browser has been closed")
            return fake_page

        stale_ctx.new_page = _new_page

        async def _fake_launch(cdp_url=None):
            calls["launch"] += 1
            sess._context = stale_ctx

        async def _fake_close():
            calls["close"] += 1
            sess._context = None
            sess._page = None

        async def _fake_adopt():
            return fake_page

        sess._launch = _fake_launch
        sess._async_close = _fake_close
        sess._adopt_page = _fake_adopt
        sess._page = None
        sess._context = stale_ctx

        page = await sess._get_page()
        assert page is fake_page
        assert calls["new_page"] == 1
        assert calls["close"] == 1
        assert calls["launch"] == 2

    asyncio.run(_run())


def test_stale_context_recovery_failure_propagates():
    async def _run():
        sess = bc_mod._BrowserSession("chrome")
        stale_ctx = MagicMock()
        stale_ctx.pages = []

        async def _new_page():
            raise RuntimeError("Target page, context or browser has been closed")

        stale_ctx.new_page = _new_page
        launches = {"n": 0}

        async def _fake_launch(cdp_url=None):
            launches["n"] += 1
            if launches["n"] >= 2:
                raise RuntimeError("Could not launch chrome: binary crashed")
            sess._context = stale_ctx

        async def _fake_close():
            sess._context = None
            sess._page = None

        sess._launch = _fake_launch
        sess._async_close = _fake_close
        with pytest.raises(RuntimeError, match="Could not launch chrome"):
            await sess._get_page()

    asyncio.run(_run())


# ── Phase 5/7/8: Honest Stage Machine in youtube_video ───────────────────────

def test_foreground_navigation_failure_returns_failed():
    with patch.object(yt_mod, "_scrape_first_video_url", return_value="https://www.youtube.com/watch?v=abc12345678"), \
         patch("actions.browser_control.browser_control", return_value="Browser error (go_to): closed"):
        out = yt_mod._handle_play({"query": "music play karo youtube me"}, player=None)
    assert "[STATUS: FAILED]" in out


def test_foreground_wrong_url_returns_browser_opened_failed():
    def _bc(params, player=None):
        if params["action"] == "go_to":
            return "Navigated -> about:blank"
        if params["action"] == "get_url":
            return "about:blank"
        return ""

    with patch.object(yt_mod, "_scrape_first_video_url", return_value="https://www.youtube.com/watch?v=abc12345678"), \
         patch("actions.browser_control.browser_control", side_effect=_bc):
        out = yt_mod._handle_play({"query": "music play karo youtube me"}, player=None)
    assert "BROWSER_OPENED" in out and "FAILED" in out


def test_foreground_search_results_only_returns_search_completed():
    def _bc(params, player=None):
        if params["action"] == "go_to":
            return "Navigated -> https://www.youtube.com/results?search_query=test"
        if params["action"] == "get_url":
            return "https://www.youtube.com/results?search_query=test"
        return ""

    with patch.object(yt_mod, "_scrape_first_video_url", return_value=None), \
         patch("actions.browser_control.browser_control", side_effect=_bc):
        out = yt_mod._handle_play({"query": "test song in youtube"}, player=None)
    assert "[STATUS: SEARCH_COMPLETED]" in out
    assert "PLAYBACK_VERIFIED" not in out


def test_foreground_media_selected_but_play_click_fails():
    def _bc(params, player=None):
        a = params["action"]
        if a == "go_to": return "Navigated -> https://www.youtube.com/watch?v=abc12345678"
        if a == "get_url": return "https://www.youtube.com/watch?v=abc12345678"
        if a in ("click", "smart_click"): return "Element not found: play button"
        return "ok"

    with patch.object(yt_mod, "_scrape_first_video_url", return_value="https://www.youtube.com/watch?v=abc12345678"), \
         patch("actions.browser_control.browser_control", side_effect=_bc), \
         patch.object(yt_mod, "_start_youtube_ad_watcher"):
        out = yt_mod._handle_play({"query": "Kesariya in youtube"}, player=None)
    assert "MEDIA_SELECTED" in out and "NOT_VERIFIED" in out


def test_foreground_play_command_sent_but_paused_is_not_verified():
    def _bc(params, player=None):
        a = params["action"]
        if a == "go_to": return "Navigated -> https://www.youtube.com/watch?v=abc12345678"
        if a == "get_url": return "https://www.youtube.com/watch?v=abc12345678"
        if a == "click": return "Clicked button.ytp-large-play-button"
        if a == "get_media_state":
            return json.dumps({"found": True, "paused": True, "advancing": False, "t1": 0, "t2": 0})
        return "ok"

    with patch.object(yt_mod, "_scrape_first_video_url", return_value="https://www.youtube.com/watch?v=abc12345678"), \
         patch("actions.browser_control.browser_control", side_effect=_bc), \
         patch.object(yt_mod, "_start_youtube_ad_watcher"):
        out = yt_mod._handle_play({"query": "Kesariya in youtube"}, player=None)
    assert "PLAY_COMMAND_SENT" in out and "NOT_VERIFIED" in out
    assert "PLAYBACK_VERIFIED" not in out


def test_foreground_playback_verified_when_current_time_advances():
    def _bc(params, player=None):
        a = params["action"]
        if a == "go_to": return "Navigated -> https://www.youtube.com/watch?v=abc12345678"
        if a == "get_url": return "https://www.youtube.com/watch?v=abc12345678"
        if a == "click": return "Clicked button.ytp-large-play-button"
        if a == "get_media_state":
            return json.dumps({
                "found": True, "paused": False, "advancing": True,
                "t1": 0.4, "t2": 1.9, "duration": 210.0, "muted": False,
            })
        return "ok"

    with patch.object(yt_mod, "_scrape_first_video_url", return_value="https://www.youtube.com/watch?v=abc12345678"), \
         patch("actions.browser_control.browser_control", side_effect=_bc), \
         patch.object(yt_mod, "_start_youtube_ad_watcher"):
        out = yt_mod._handle_play({"query": "Kesariya in youtube"}, player=None)
    assert "[STATUS: PLAYBACK_VERIFIED]" in out
    assert "0.4s -> 1.9s" in out


# ── Phase 6: Structured Tool Status in core/gemini.py ────────────────────────

def _run_one_tool_turn(executor_fn, tool_name="youtube_video", args=None):
    fc = SimpleNamespace(name=tool_name, args=args or {"action": "play"})
    part_fc = SimpleNamespace(thought=False, text=None, function_call=fc)
    resp1 = SimpleNamespace(candidates=[SimpleNamespace(content=SimpleNamespace(parts=[part_fc]))], usage_metadata=None, model_version="mock-gemini")
    part_txt = SimpleNamespace(thought=False, text="Done.", function_call=None)
    resp2 = SimpleNamespace(candidates=[SimpleNamespace(content=SimpleNamespace(parts=[part_txt]))], usage_metadata=None, model_version="mock-gemini")
    with patch.object(gemini, "call", side_effect=[resp1, resp2]):
        return gemini.call_with_tools(
            "test",
            tool_declarations=[{"name": tool_name, "description": "d", "parameters": {"type": "OBJECT", "properties": {}}}],
            executor_fn=executor_fn,
            max_rounds=2,
        )


def test_tool_trace_classifies_failed_timeout_not_verified_and_redacts_secrets():
    r_fail = _run_one_tool_turn(lambda n, a: "Boss, 'song' online play nahi ho saka: FFplay was not found on PATH.")
    assert r_fail["tool_trace"][0]["status"] == "failed"

    r_to = _run_one_tool_turn(lambda n, a: (_ for _ in ()).throw(TimeoutError("deadline exceeded")))
    assert r_to["tool_trace"][0]["status"] == "timeout"

    r_exc = _run_one_tool_turn(lambda n, a: (_ for _ in ()).throw(RuntimeError("crash")))
    assert r_exc["tool_trace"][0]["status"] == "failed"

    r_nv = _run_one_tool_turn(lambda n, a: "[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] Paused.")
    assert r_nv["tool_trace"][0]["status"] == "not_verified"

    r_ok = _run_one_tool_turn(lambda n, a: "[STATUS: PLAYBACK_VERIFIED] Playing.", args={"api_key": "SECRET_123", "query": "test"})
    assert r_ok["tool_trace"][0]["status"] == "success"
    assert r_ok["tool_trace"][0]["verification_status"] == "PLAYBACK_VERIFIED"
    assert r_ok["tool_trace"][0]["args"]["api_key"] == "<redacted>"


# ── Phase 8: VerificationEngine & IntelligenceEngine Honesty ─────────────────

@pytest.mark.parametrize(
    "output,expected_success",
    [
        ("[STATUS: FAILED] FFplay was not found on PATH.", False),
        ("[STATUS: BROWSER_OPENED | FAILED] Chrome opened but YouTube navigation failed.", False),
        ("[STATUS: SEARCH_COMPLETED] YouTube search results opened.", False),
        ("[STATUS: MEDIA_SELECTED | NOT_VERIFIED] Video opened but play click failed.", False),
        ("[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] Video open hai, lekin video abhi PAUSED hai.", False),
        ("[STATUS: NOT_VERIFIED] Abhi online music nahi chal raha hai (ffplay=OK).", False),
        ("[STATUS: PLAYBACK_VERIFIED] Playing Kesariya (0.4s -> 1.9s).", True),
    ],
)
def test_verification_engine_respects_structured_playback_status(output, expected_success):
    ve = VerificationEngine()
    res = ve.verify_step_result("Play Music", "Play music in YouTube", output, tool_name="youtube_video")
    assert res.success is expected_success


def test_intelligence_engine_does_not_claim_complete_when_video_paused():
    def _runner(name, args):
        return (
            "[STATUS: PLAY_COMMAND_SENT | NOT_VERIFIED] "
            "YouTube video open hai (https://www.youtube.com/watch?v=Gn87IQvlQ6Y) "
            "aur Play command bheja gaya, lekin video abhi PAUSED hai."
        )

    eng = IntelligenceEngine(action_runner=_runner)
    with patch("core.intelligence.engine.emit_progress"), \
         patch("core.intelligence.planning_engine.emit_progress"):
        report = eng.process_user_instruction("music play karo youtube me", task_id="t_paused_01", emit_terminal=False)
    assert report.verification.success is False
    assert report.plan.status == "failed"
    assert report.plan.steps[0].status == "unverified"
    assert report.plan.steps[0].verification_status == "unverified"
    assert "Operation complete, Boss." not in report.final_response
    assert "NOT_VERIFIED" in report.final_response
    assert "PAUSED" in report.final_response


def test_intelligence_engine_claims_complete_only_when_playback_verified():
    def _runner(name, args):
        return "[STATUS: PLAYBACK_VERIFIED] Playing Kesariya on YouTube (0.4s -> 1.9s)."

    eng = IntelligenceEngine(action_runner=_runner)
    with patch("core.intelligence.engine.emit_progress"), \
         patch("core.intelligence.planning_engine.emit_progress"):
        report = eng.process_user_instruction("music play karo youtube me", task_id="t_ok_01", emit_terminal=False)
    assert report.verification.success is True
    assert report.plan.status == "completed"
    assert report.plan.steps[0].status == "completed"
    assert report.plan.steps[0].verification_status == "verified"
    assert "Operation complete, Boss." in report.final_response
