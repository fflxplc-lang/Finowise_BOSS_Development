"""
tests/test_session_and_music.py — session continuity and music queue controls.

Verifies:
  1. The Gemini receive loop re-enters receive() after a turn instead of
     treating the normal end of a turn as a dropped session.
  2. Close code and reason are recorded in logs/session_errors.log.
  3. Every tool call gets a structured FunctionResponse back.
  4. "next" / "change song" / "skip" route to a skip action, never to play.
  5. Already played tracks are excluded from later queue lookups.
"""
import asyncio
import importlib
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine

SKIP_COMMANDS = ["next", "next song", "change song", "change", "skip",
                 "skip this song", "Next song please", "agla gaana chalao"]
NOT_SKIP = ["next.js is a framework", "google next.js tutorial",
            "send next email", "skip ad", "skip this ad", "play movie"]


class TestSkipRouting(unittest.TestCase):
    def setUp(self):
        self.intent = IntentUnderstanding()
        self.planner = PlanningEngine()

    def test_skip_commands_route_to_next_action(self):
        for text in SKIP_COMMANDS:
            parsed = self.intent.parse(text)
            self.assertEqual(parsed.primary_domain, "music", text)
            self.assertEqual(parsed.action_type, "skip_track", text)
            self.assertEqual(parsed.target_entities.get("action"), "next", text)
            plan = self.planner.create_plan(text, parsed)
            self.assertEqual(len(plan.steps), 1, text)
            step = plan.steps[0]
            self.assertEqual(step.tool_name, "play_background_music", text)
            self.assertEqual(step.tool_args.get("action"), "next", text)
            # A skip must never carry a search query back to the server.
            self.assertNotIn("query", step.tool_args, text)

    def test_unrelated_next_is_not_a_skip(self):
        for text in NOT_SKIP:
            parsed = self.intent.parse(text)
            self.assertNotEqual(parsed.action_type, "skip_track", text)

    def test_play_music_still_plays(self):
        parsed = self.intent.parse("play music")
        self.assertEqual(parsed.action_type, "play_music")
        plan = self.planner.create_plan("play music", parsed)
        self.assertEqual(plan.steps[0].tool_args.get("action"), "play")


class _MusicModule:
    """Reload background_music against a temp Riya_Media directory."""

    def __enter__(self):
        import actions.background_music as bm
        self.bm = importlib.reload(bm)
        self._dir = tempfile.TemporaryDirectory()
        d = Path(self._dir.name)
        self.bm._LOG_DIR = d
        self.bm._HISTORY_PATH = d / "music_history.json"
        self.bm._PLAYED_HISTORY.clear()
        return self.bm

    def __exit__(self, *exc):
        self.bm._PLAYED_HISTORY.clear()
        self._dir.cleanup()


class TestMusicQueue(unittest.TestCase):
    def test_next_action_aliases(self):
        with _MusicModule() as bm:
            bm._IS_PLAYING = False
            for name in ("next", "next_track", "skip", "skip_track", "change song", "change"):
                reply = bm.play_background_music({"action": name})
                self.assertIn("koi track nahi", reply, name)

    def test_next_never_starts_a_new_search(self):
        with _MusicModule() as bm:
            bm._IS_PLAYING = True
            bm._CURRENT_PROCESS = SimpleNamespace(poll=lambda: None)
            bm._CURRENT_TITLE = "Old"
            called = []
            bm._search_results = lambda q, limit=10: called.append(q) or []
            bm._advance_track = lambda wait_s=6.0: "advanced"
            self.assertEqual(bm.play_background_music({"action": "next"}), "advanced")
            self.assertEqual(called, [])
            bm._CURRENT_PROCESS = None
            bm._IS_PLAYING = False

    def test_advance_track_swaps_and_kills(self):
        with _MusicModule() as bm:
            class Proc:
                def __init__(self):
                    self.killed = False
                def poll(self):
                    return -9 if self.killed else None

            old = Proc()
            bm._CURRENT_PROCESS = old
            bm._CURRENT_TITLE = "Old Song"
            bm._IS_PLAYING = True
            bm._kill_process_soon = lambda p, d=0.0: setattr(p, "killed", True)

            def swap():
                time.sleep(0.2)
                bm._CURRENT_PROCESS = Proc()
                bm._CURRENT_TITLE = "New Song"

            threading.Thread(target=swap).start()
            reply = bm._advance_track(wait_s=3)
            self.assertTrue(old.killed)
            self.assertIn("Old Song", reply)
            self.assertIn("New Song", reply)
            bm._CURRENT_PROCESS = None
            bm._IS_PLAYING = False

    def test_played_tracks_are_excluded_and_persisted(self):
        with _MusicModule() as bm:
            items = [
                {"id": "a", "url": "http://x/a", "title": "A"},
                {"id": "b", "url": "http://x/b", "title": "B"},
                {"id": "c", "url": "http://x/c", "title": "C"},
            ]
            bm._search_results = lambda q, limit=10: items
            self.assertEqual(bm._next_track("lofi", [])["id"], "a")
            bm._record_played("lofi", "a")
            self.assertEqual(bm._next_track("lofi", bm._played_ids("lofi"))["id"], "b")
            bm._record_played("lofi", "b")
            bm._record_played("lofi", "c")
            self.assertIsNone(bm._next_track("lofi", bm._played_ids("lofi")))
            # Survives a process restart: the sidecar is reloaded from disk.
            bm._PLAYED_HISTORY.clear()
            self.assertEqual(bm._played_ids("lofi"), ["a", "b", "c"])
            saved = json.loads(bm._HISTORY_PATH.read_text(encoding="utf-8"))
            self.assertIn("lofi", saved)

    def test_fresh_play_clears_history(self):
        with _MusicModule() as bm:
            bm._record_played("lofi", "a")
            bm._stop_current_playback = lambda: None
            bm._playlist_worker = lambda *a, **k: None
            import unittest.mock as um
            with um.patch.object(bm.threading, "Thread"):
                started = um.MagicMock()
                started.wait.return_value = False
                with um.patch.object(bm.threading, "Event", return_value=started):
                    bm.play_background_music({"action": "play", "query": "lofi"})
            self.assertEqual(bm._played_ids("lofi"), [])


class _Stop(Exception):
    pass


FINISHED = object()


class _FakeSession:
    """Mimics google-genai AsyncSession.receive(): one turn per call."""

    def __init__(self, turns):
        self.turns = list(turns)
        self.calls = 0
        # Between turns the real socket is OPEN; that is what distinguishes a
        # finished turn from a dropped session.
        self._ws = SimpleNamespace(state=SimpleNamespace(name="OPEN"))

    async def receive(self):
        self.calls += 1
        if not self.turns:
            raise _Stop()
        for msg in self.turns.pop(0):
            yield msg


def _make_harness(main_mod, session, tmp_log):
    main_mod.SESSION_ERROR_LOG = Path(tmp_log) / "session_errors.log"
    main_mod._TURN_REENTRY_DELAY_S = 0.0
    harness = SimpleNamespace(
        session=session,
        ui=MagicMock(),
        _resume_handle=None,
        _thinking_start=0.0,
        _turn_done_event=threading.Event(),
        _interrupted=False,
        audio_in_queue=SimpleNamespace(put_nowait=lambda b: None, empty=lambda: True, get_nowait=lambda: None),
        out_queue=asyncio.Queue(),
        _visemes=MagicMock(),
        _last_user_speech=0.0,
        _is_speaking=False,
        _tool_in_progress=False,
        _last_out_logged="",
        _session_log=[],
        _dashboard=None,
        _vision_close_pending=False,
        _vision_busy=False,
        _pending_vision=None,
        _pending_tool_refresh=False,
        _asst_name="RIYA",
        request_reconnect=MagicMock(),
    )
    harness._receive_audio = lambda: main_mod.JarvisLive._receive_audio(harness)
    return harness


def _turn(tool_call=None):
    sc = SimpleNamespace(output_transcription=None, input_transcription=None,
                         model_turn=None, turn_complete=True)
    return SimpleNamespace(data=None, server_content=sc, session_resumption_update=None,
                           tool_call=tool_call)


class TestReceiveLoopContinuity(unittest.TestCase):
    def setUp(self):
        import main as main_mod
        self.main = main_mod

    def test_two_turns_keep_one_session_without_reconnect(self):
        session = _FakeSession([[_turn()], [_turn()]])
        with tempfile.TemporaryDirectory() as tmp:
            h = _make_harness(self.main, session, tmp)
            with self.assertRaises(_Stop):
                asyncio.run(h._receive_audio())
            self.assertEqual(session.calls, 3)  # two turns + the terminating call
            h.request_reconnect.assert_not_called()
            h.ui.write_log.assert_not_called()

    def test_tool_call_gets_structured_response(self):
        fc = SimpleNamespace(name="play_background_music", args={"action": "next"}, id="fc-1")
        session = _FakeSession([[_turn(SimpleNamespace(function_calls=[fc]))]])
        sent = []

        async def _send_tool_response(function_responses):
            sent.extend(function_responses)

        with tempfile.TemporaryDirectory() as tmp:
            h = _make_harness(self.main, session, tmp)
            h.session.send_tool_response = _send_tool_response

            async def _exec(fc_):
                return self.main.types.FunctionResponse(
                    id=fc_.id, name=fc_.name, response={"result": "ok"})

            h._execute_tool = _exec
            h._flush_pending_vision = unittest.mock.AsyncMock(return_value=False)
            with self.assertRaises(_Stop):
                asyncio.run(h._receive_audio())
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0].name, "play_background_music")
            self.assertEqual(sent[0].id, "fc-1")
            self.assertEqual(sent[0].response, {"result": "ok"})
            h.request_reconnect.assert_not_called()

    def test_close_is_logged_with_code_and_reason(self):
        class Closed(Exception):
            pass

        session = _FakeSession([])
        session.receive = MagicMock(side_effect=Closed("connection closed"))
        with tempfile.TemporaryDirectory() as tmp:
            h = _make_harness(self.main, session, tmp)
            with self.assertRaises(Closed):
                asyncio.run(h._receive_audio())
            log = Path(tmp) / "session_errors.log"
            self.assertTrue(log.exists())
            entry = json.loads(log.read_text(encoding="utf-8").strip().splitlines()[-1])
            self.assertEqual(entry["event"], "receive_exception")
            self.assertIn("Closed", entry["detail"])

    def test_helper_writes_close_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.main.SESSION_ERROR_LOG = Path(tmp) / "session_errors.log"
            self.main._log_session_error("connection_closed", 1011, "internal error", "boom")
            entry = json.loads(self.main.SESSION_ERROR_LOG.read_text(encoding="utf-8").strip())
            self.assertEqual((entry["code"], entry["reason"]), (1011, "internal error"))
            # Restore for other tests in the session.
            self.main.SESSION_ERROR_LOG = PROJECT_ROOT / "logs" / "session_errors.log"


if __name__ == "__main__":
    unittest.main()
