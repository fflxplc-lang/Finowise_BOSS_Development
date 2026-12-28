"""
tests/test_gesture_controller.py — hand gesture control, without a camera.

Verifies:
  1. EMA smoothing and screen mapping, including the first-frame snap.
  2. Pinch triggers exactly one click, and a held pinch becomes a drag.
  3. Scroll from two extended fingers, and that a fist inhibits input.
  4. start/stop lifecycle: thread ends, capture released, windows destroyed.
  5. ActionRegistry discovers both actions and dispatches them.
  6. Camera activation and deactivation reach security.db auth_events.
  7. Intent routing and single-step plans for start/stop phrases.
"""
import contextlib
import importlib
import io
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.perception.gesture_controller import (
    HandGestureController, ControllerConfig, GestureState, WRIST, THUMB_TIP,
    INDEX_TIP, INDEX_PIP, INDEX_MCP, MIDDLE_TIP, MIDDLE_PIP, MIDDLE_MCP,
    PREVIEW_WAIT_MS,
)
from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine


# ── landmark builders ────────────────────────────────────────────────────────
def _lm(x, y):
    return SimpleNamespace(x=x, y=y, z=0.0)


def _hand(*, index_out=True, middle_out=False, pinch=False) -> list:
    """A 21-landmark hand. Landmarks not set here stay at the wrist, which is
    never read by the controller."""
    lms = [_lm(0.5, 0.9) for _ in range(21)]        # 0 wrist, low on screen
    lms[INDEX_MCP] = _lm(0.5, 0.6)
    lms[INDEX_PIP] = _lm(0.5, 0.4 if index_out else 0.7)
    lms[MIDDLE_MCP] = _lm(0.55, 0.58)
    lms[MIDDLE_PIP] = _lm(0.55, 0.38 if middle_out else 0.68)
    if index_out:
        lms[INDEX_TIP] = _lm(0.5, 0.2)
    else:
        lms[INDEX_TIP] = _lm(0.5, 0.75)
    lms[MIDDLE_TIP] = _lm(0.55, 0.15) if middle_out else _lm(0.55, 0.75)
    # Thumb tip either near the index tip (pinch) or far away.
    lms[THUMB_TIP] = _lm(0.52, 0.22) if pinch else _lm(0.2, 0.8)
    return lms


class FakeCV2:
    CAP_DSHOW = 700
    CAP_PROP_FRAME_WIDTH = 3
    CAP_PROP_FRAME_HEIGHT = 4
    CAP_PROP_FPS = 5
    COLOR_BGR2RGB = 4
    FONT_HERSHEY_SIMPLEX = 0

    def __init__(self, frames=None, opened_indices=(0,), dshow_ok=True):
        self.frames = list(frames or [])
        self.opened_indices = set(opened_indices)
        self.dshow_ok = dshow_ok
        self.calls = []          # (index, backend) for every VideoCapture call
        self.opened = []         # indices only, for convenience
        self.released = 0
        self.destroyed = []
        self.waitkey_calls = []
        self.captures = []
        self.flips = []

    def VideoCapture(self, idx, backend=None):
        self.opened.append(idx)
        self.calls.append((idx, backend))
        ok = idx in self.opened_indices
        if backend is not None and not self.dshow_ok:
            ok = False
        cap = FakeCapture(self, ok)
        cap.sets = []
        self.captures.append(cap)
        return cap

    def cvtColor(self, frame, _code):
        return frame

    def flip(self, frame, code):
        self.flips.append(code)
        return frame

    def putText(self, *a, **k):
        pass

    def imshow(self, *a):
        pass

    def waitKey(self, d):
        self.waitkey_calls.append(d)
        return 0 if d == PREVIEW_WAIT_MS else -1

    def destroyWindow(self, name):
        self.destroyed.append(name)

    def destroyAllWindows(self):
        self.destroyed.append("ALL")


class FakeCapture:
    def __init__(self, cv2, ok):
        self._cv2 = cv2
        self._ok = ok

    def isOpened(self):
        return self._ok

    def read(self):
        if not self._ok:
            return False, None
        if self._cv2.frames:
            return True, self._cv2.frames.pop(0)
        time.sleep(0.005)
        return True, "frame"

    def set(self, prop, value):
        self.sets.append((prop, value))
        return True

    def release(self):
        self._cv2.released += 1
        self._ok = False


class FakeHands:
    def __init__(self, hand_provider):
        self.landmarks = hand_provider

    def process(self, _rgb):
        lms = self.landmarks()
        if lms is None:
            return SimpleNamespace(multi_hand_landmarks=None)
        return SimpleNamespace(multi_hand_landmarks=[SimpleNamespace(landmark=lms)])

    def close(self):
        pass


class FakeMouse:
    def __init__(self, size=(1000, 800)):
        self._size = size
        self.moves = []
        self.clicks = 0
        self.downs = 0
        self.ups = 0
        self.scrolls = []
        self.FAILSAFE = True

    def size(self):
        return self._size

    def moveTo(self, x, y, duration=0):
        self.moves.append((x, y))

    def click(self):
        self.clicks += 1

    def mouseDown(self):
        self.downs += 1

    def mouseUp(self):
        self.ups += 1

    def scroll(self, n):
        self.scrolls.append(n)


def _controller(hand, cv2=None, mouse=None, **cfg):
    cv2 = cv2 or FakeCV2()
    mouse = mouse or FakeMouse()
    c = HandGestureController(
        ControllerConfig(**cfg), pyautogui_mod=mouse, cv2_mod=cv2,
        mp_hands_factory=lambda _cfg: FakeHands(lambda: hand()),
    )
    return c, cv2, mouse


class TestCoordinatesAndSmoothing(unittest.TestCase):
    def test_first_frame_snaps_then_ema_glides(self):
        tip = {"x": 0.5, "y": 0.2}
        c, _cv2, mouse = _controller(lambda: _hand_at(tip))
        c._enabled.set()

        first = c.process_frame("f")
        self.assertEqual(first.mode, "move")
        self.assertEqual(first.cursor, (500, 160))   # 0.5*1000, 0.2*800

        tip["y"] = 0.5                                   # 0.5*800 = 400
        second = c.process_frame("f")
        # EMA alpha 0.25: 160 + 0.25*(400-160) = 220
        self.assertEqual(second.cursor[1], 220)
        # The helper keeps the finger extended by pushing PIP below the tip, so
        # the target here is 0.55*800 = 440, not 400.
        third = c.process_frame("f")
        self.assertEqual(third.cursor[1], 265)           # 220 + 0.25*(440-220)
        self.assertEqual(third.cursor[0], 500)
        self.assertEqual(mouse.moves[-1], third.cursor)

    def test_coordinates_clamped_to_screen(self):
        c, _cv2, _m = _controller(lambda: _hand_at({"x": 1.4, "y": -0.2}))
        c._enabled.set()
        state = c.process_frame("f")
        self.assertEqual(state.cursor, (999, 0))

    def test_handler_controls_not_dispatched_while_disabled(self):
        c, _cv2, mouse = _controller(lambda: _hand(pinch=True))
        c.disable_input()
        c.process_frame("f")
        self.assertEqual(mouse.moves, [])
        self.assertEqual(mouse.clicks, 0)


def _hand_at(tip):
    lms = _hand(index_out=True)
    lms[INDEX_TIP] = _lm(tip["x"], tip["y"])
    if lms[INDEX_TIP].y > lms[INDEX_PIP].y:      # keep the finger "extended"
        lms[INDEX_PIP] = _lm(tip["x"], tip["y"] + 0.05)
    return lms


class TestGestures(unittest.TestCase):
    def setUp(self):
        self.mouse = FakeMouse()
        self.current = {"lms": _hand()}
        self.c, self.cv2, self.mouse = _controller(
            lambda: self.current["lms"], mouse=self.mouse)
        self.c._enabled.set()

    def test_held_pinch_is_one_drag_not_repeated_clicks(self):
        self.current["lms"] = _hand(pinch=True)
        for _ in range(4):
            state = self.c.process_frame("f")
        self.assertEqual(state.mode, "drag")
        self.assertEqual(self.mouse.downs, 1)   # one press, held
        self.assertEqual(self.mouse.clicks, 0)  # never a click while dragging
        self.current["lms"] = _hand(index_out=True)
        self.c.process_frame("f")
        self.assertEqual(self.mouse.ups, 1)

    def test_pinch_tap_dispatches_exactly_one_click(self):
        self.c.config.drag_enabled = False
        self.c.config.click_enabled = True
        self.current["lms"] = _hand(pinch=True)
        # A held pinch with drag off is a single tap, fired on the first frame.
        state = self.c.process_frame("f")
        self.assertTrue(state.click)
        for _ in range(2):
            state = self.c.process_frame("f")
        self.assertFalse(state.click)
        self.assertEqual(self.mouse.clicks, 1)
        self.assertEqual(self.mouse.downs, 0)
        # Releasing and pinching again is a second click.
        self.current["lms"] = _hand(index_out=True)
        self.c.process_frame("f")
        self.current["lms"] = _hand(pinch=True)
        self.c.process_frame("f")
        self.assertEqual(self.mouse.clicks, 2)

    def test_two_finger_scroll_moves_both_ways(self):
        lms = _hand(index_out=True, middle_out=True)
        self.current["lms"] = lms
        self.c.process_frame("f")                    # establishes the reference
        lms = _hand(index_out=True, middle_out=True)
        lms[INDEX_TIP] = _lm(0.5, 0.1)               # hand moves up
        self.current["lms"] = lms
        up = self.c.process_frame("f")
        self.assertEqual(up.mode, "scroll")
        self.assertGreater(up.scroll, 0)
        lms = _hand(index_out=True, middle_out=True)
        lms[INDEX_TIP] = _lm(0.5, 0.3)               # and back down
        self.current["lms"] = lms
        down = self.c.process_frame("f")
        self.assertLess(down.scroll, 0)
        self.assertEqual(len(self.mouse.scrolls), 2)

    def test_fist_inhibits_input(self):
        self.current["lms"] = _hand(index_out=False, middle_out=False)
        state = self.c.process_frame("f")
        self.assertEqual(state.mode, "neutral")
        self.assertIsNone(state.cursor)
        self.assertEqual(self.mouse.moves, [])

    def test_lost_hand_releases_a_drag(self):
        self.current["lms"] = _hand(pinch=True)
        self.c.process_frame("f")
        self.assertEqual(self.mouse.downs, 1)
        self.current["lms"] = None
        self.c.process_frame("f")
        self.assertEqual(self.mouse.ups, 1)
        self.assertFalse(self.c._dragging)


class TestLifecycle(unittest.TestCase):
    def test_start_opens_camera_thread_and_stop_releases(self):
        cv2 = FakeCV2(opened_indices={2})
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2, camera_index=0)
        self.assertFalse(c.is_active())
        self.assertTrue(c.start())
        self.assertTrue(c.is_active())
        c.stop()
        self.assertFalse(c.is_active())
        self.assertGreaterEqual(cv2.released, 1)
        # Each index is tried with DirectShow, then with the default backend,
        # before the fallback search moves on — 0 and 1 both refuse here.
        self.assertEqual(cv2.opened[:5], [0, 0, 1, 1, 2])

    def test_camera_opens_with_directshow_and_stream_settings(self):
        cv2 = FakeCV2()
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2)
        c.start()
        deadline = time.monotonic() + 2
        while c._cap is None and time.monotonic() < deadline:
            time.sleep(0.01)
        c.stop()
        self.assertIn((0, FakeCV2.CAP_DSHOW), cv2.calls)
        sets = dict(cv2.captures[0].sets)
        self.assertEqual(sets[FakeCV2.CAP_PROP_FRAME_WIDTH], 640)
        self.assertEqual(sets[FakeCV2.CAP_PROP_FRAME_HEIGHT], 480)
        self.assertEqual(sets[FakeCV2.CAP_PROP_FPS], 30)

    def test_default_backend_used_when_directshow_fails(self):
        cv2 = FakeCV2(dshow_ok=False)
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2)
        c.start()
        deadline = time.monotonic() + 2
        while c.is_active() and c._cap is None and time.monotonic() < deadline:
            time.sleep(0.01)
        c.stop()
        self.assertEqual(cv2.calls[0], (0, FakeCV2.CAP_DSHOW))
        self.assertIn((0, None), cv2.calls)          # retried without the backend
        self.assertIn((0, FakeCV2.CAP_DSHOW), cv2.calls)  # and moved on if it still failed

    def test_opens_without_dshow_when_build_lacks_it(self):
        # cv2 lacks CAP_DSHOW: the controller must still open the camera.
        cv2 = FakeCV2()
        with patch.object(FakeCV2, "CAP_DSHOW", new=None, create=True):
            c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2)
            c.start()
            deadline = time.monotonic() + 2
            while c._frames == 0 and time.monotonic() < deadline:
                time.sleep(0.01)
            c.stop()
        self.assertIn((0, None), cv2.calls)
        self.assertGreater(c._frames, 0)

    def test_stop_destroys_preview_window(self):
        cv2 = FakeCV2()
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2, show_preview=True)
        c.start()
        deadline = time.monotonic() + 2
        while c._frames == 0 and time.monotonic() < deadline:
            time.sleep(0.01)
        before = len(cv2.waitkey_calls)
        c.stop()
        self.assertIn("ALL", cv2.destroyed)
        # One more waitKey after destroy, so the window actually closes.
        self.assertGreater(len(cv2.waitkey_calls), before)

    def test_preview_pumps_events_every_frame(self):
        cv2 = FakeCV2()
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2, show_preview=True)
        c.start()
        deadline = time.monotonic() + 2
        while c._frames < 5 and time.monotonic() < deadline:
            time.sleep(0.01)
        c.stop()
        self.assertGreaterEqual(len(cv2.waitkey_calls), 5)
        # 5 ms per pump: 1 ms starves the Windows message queue. The single
        # trailing waitKey(1) after destroy is not part of the frame loop.
        self.assertGreaterEqual(cv2.waitkey_calls.count(PREVIEW_WAIT_MS), 5)
        self.assertEqual(set(cv2.waitkey_calls) - {PREVIEW_WAIT_MS}, {1})

    def test_frames_are_mirrored_before_detection(self):
        cv2 = FakeCV2()
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2, show_preview=True)
        c.start()
        deadline = time.monotonic() + 2
        while c._frames < 3 and time.monotonic() < deadline:
            time.sleep(0.01)
        c.stop()
        self.assertGreaterEqual(len(cv2.flips), 3)
        self.assertTrue(all(code == 1 for code in cv2.flips))

    def test_bad_frame_does_not_end_the_loop(self):
        cv2 = FakeCV2(frames=[None, "frame", None, None, "frame", "frame"])
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2, show_preview=False)
        c.start()
        deadline = time.monotonic() + 2
        while c._frames < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        alive = c.is_active()
        c.stop()
        self.assertTrue(alive)
        self.assertGreaterEqual(c._frames, 2)
        self.assertIsNone(c._cap)                         # released on stop

    def test_vision_log_every_thirty_hand_frames(self):
        c, _cv2, _m = _controller(lambda: _hand())
        c._enabled.set()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            for _ in range(59):
                c.process_frame("f")
        self.assertEqual(out.getvalue().count("[Vision] Hand detected"), 1)
        with contextlib.redirect_stdout(out):
            c.process_frame("f")
        lines = [l for l in out.getvalue().splitlines() if l.startswith("[Vision]")]
        self.assertEqual(len(lines), 2)
        self.assertIn("confidence:", lines[-1])

    def test_no_camera_reports_reason(self):
        cv2 = FakeCV2(opened_indices=set())
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2)
        c.start()
        deadline = time.monotonic() + 2
        while c.is_active() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(c.is_active())
        self.assertIn("No working camera", c.last_error)

    def test_start_is_idempotent(self):
        cv2 = FakeCV2()
        c, _cv2, _m = _controller(lambda: _hand(), cv2=cv2)
        c.start()
        c.start()
        self.assertEqual(len(cv2.opened), 1)
        c.stop()

    def test_stop_without_start_is_safe(self):
        c, _cv2, _m = _controller(lambda: _hand())
        c.stop()
        self.assertFalse(c.is_active())


class TestHandLandmarkerMigration(unittest.TestCase):
    """MediaPipe 1.x has no mp.solutions; the Tasks API + a cached model are used."""

    def test_cached_model_is_not_downloaded_again(self):
        gc = importlib.import_module("core.perception.gesture_controller")
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            model = Path(tmp) / "hand_landmarker.task"
            model.write_bytes(b"x" * (gc._MODEL_MIN_BYTES + 1))
            with patch.object(gc.urllib.request, "urlopen") as urlopen:
                self.assertEqual(gc.ensure_model(model), model)
        urlopen.assert_not_called()

    def test_missing_model_is_downloaded_and_verified(self):
        gc = importlib.import_module("core.perception.gesture_controller")
        payload = b"m" * (gc._MODEL_MIN_BYTES + 1)
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            model = Path(tmp) / "models" / "hand_landmarker.task"
            resp = MagicMock()
            resp.__enter__.return_value = io.BytesIO(payload)
            with patch.object(gc.urllib.request, "urlopen", return_value=resp) as urlopen:
                self.assertEqual(gc.ensure_model(model), model)
            self.assertEqual(model.read_bytes(), payload)
            self.assertIn("hand_landmarker.task", urlopen.call_args[0][0])

    def test_short_download_is_rejected(self):
        gc = importlib.import_module("core.perception.gesture_controller")
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            model = Path(tmp) / "hand_landmarker.task"
            resp = MagicMock()
            resp.__enter__.return_value = io.BytesIO(b"tiny")
            with patch.object(gc.urllib.request, "urlopen", return_value=resp):
                with self.assertRaises(RuntimeError):
                    gc.ensure_model(model)

    def test_landmarker_options_are_video_mode_and_relaxed(self):
        gc = importlib.import_module("core.perception.gesture_controller")
        captured = {}

        class FakeLandmarker:
            @staticmethod
            def create_from_options(options):
                captured["options"] = options
                return MagicMock()

        with patch.object(gc, "ensure_model", return_value=Path("model.task")), \
             patch("mediapipe.tasks.python.vision.HandLandmarker", FakeLandmarker):
            tracker = gc._default_hands_factory(ControllerConfig())
        opts = captured["options"]
        self.assertEqual(str(opts.running_mode), "VisionTaskRunningMode.VIDEO")
        self.assertEqual(opts.num_hands, 1)
        self.assertEqual(opts.min_hand_detection_confidence, 0.5)
        self.assertEqual(opts.min_tracking_confidence, 0.5)
        self.assertFalse(hasattr(opts, "model_complexity"))
        self.assertIsInstance(tracker, gc._TaskHandTracker)

    def test_adapter_timestamps_strictly_increase(self):
        gc = importlib.import_module("core.perception.gesture_controller")
        landmarker = MagicMock()
        image_cls = MagicMock(return_value="img")
        tracker = gc._TaskHandTracker(landmarker, image_cls, "SRGB")
        for _ in range(3):
            tracker.process("frame")
        stamps = [c.args[1] for c in landmarker.detect_for_video.call_args_list]
        self.assertEqual(len(stamps), 3)
        self.assertTrue(all(b > a for a, b in zip(stamps, stamps[1:])))


class TestActionRegistration(unittest.TestCase):
    def setUp(self):
        from core.action_loader import discover_actions
        self.registry = discover_actions(PROJECT_ROOT / "actions", logger=lambda m: None)

    def test_both_actions_discovered(self):
        self.assertTrue(self.registry.has("start_gesture_control"))
        self.assertTrue(self.registry.has("stop_gesture_control"))
        self.assertFalse(self.registry.has("gesture_control_common"))

    def test_routing_through_registry(self):
        controller = MagicMock()
        controller.is_active.return_value = False
        controller._cap = object()
        controller.diagnostics.return_value = {"active": True, "camera_index": 0}
        from core.permission_manager import Assessment, Decision, RiskLevel, get_permission_manager
        pm = get_permission_manager()
        allow_res = Assessment(
            action="start_gesture_control", level=RiskLevel.MEDIUM,
            decision=Decision.AUTO, reason="unit-test-approved",
        )
        with patch.object(pm, "assess", return_value=allow_res), \
             patch("actions.gesture_control.get_controller", return_value=controller), \
             patch("actions.gesture_control._audit") as audit:
            out = self.registry.run("start_gesture_control", {"plan_id": "P1"})
        self.assertIn("active", out)
        controller.start.assert_called_once()
        # _audit is called positionally: (event_type, decision, details, plan_id)
        events = [c.args[0] for c in audit.call_args_list]
        self.assertIn("camera_activated", events)

        with patch("actions.gesture_control_stop.get_controller", return_value=controller), \
             patch("actions.gesture_control_stop.audit_camera_event") as audit2:
            controller.is_active.return_value = True
            out = self.registry.run("stop_gesture_control", {"plan_id": "P1"})
        self.assertIn("release", out)
        controller.stop.assert_called_once()
        self.assertIn("camera_deactivated",
                      [c.args[0] for c in audit2.call_args_list])


class TestSecurityAudit(unittest.TestCase):
    def test_camera_events_reach_auth_events(self):
        from core.policy_gate import PolicyGate
        from security.database import SecurityDatabase
        import tempfile

        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        db_path = Path(tmp.name) / "security.db"
        db = SecurityDatabase(db_path=db_path)
        gate = PolicyGate()

        controller = MagicMock()
        controller.is_active.return_value = False
        controller._cap = object()
        controller.diagnostics.return_value = {"active": True, "camera_index": 0}

        with patch("security.database.get_security_db", return_value=db), \
             patch("core.policy_gate.get_policy_gate", return_value=gate), \
             patch("actions.gesture_control.get_controller", return_value=controller), \
             patch("actions.gesture_control_stop.get_controller", return_value=controller):
            import actions.gesture_control as start_mod
            import actions.gesture_control_stop as stop_mod
            start_mod.start_gesture_control({"plan_id": "PLAN-GESTURE-1"})
            controller.is_active.return_value = True
            stop_mod.stop_gesture_control({"plan_id": "PLAN-GESTURE-1"})

        conn = sqlite3.connect(str(db_path))
        try:
            conn.row_factory = sqlite3.Row
            rows = conn.execute(
                "SELECT event_type, status, details, username FROM auth_events ORDER BY id"
            ).fetchall()
        finally:
            conn.close()

        types = [r["event_type"] for r in rows]
        self.assertIn("camera_activated", types)
        self.assertIn("camera_deactivated", types)
        self.assertTrue(any(r["status"] == "ACTIVE" for r in rows))
        self.assertTrue(any(r["status"] in ("RELEASED", "INACTIVE") for r in rows))
        self.assertTrue(all("PLAN-GESTURE-1" in (r["username"] or "") for r in rows))
        self.assertTrue(all("camera:gesture_control" in (r["details"] or "") for r in rows))


class TestIntentAndPlanning(unittest.TestCase):
    def setUp(self):
        self.intent = IntentUnderstanding()
        self.planner = PlanningEngine()

    def test_start_phrases(self):
        for text in ["start gesture control", "enable hand tracking",
                     "turn on gesture control", "activate hand control",
                     "gesture control chalu karo"]:
            parsed = self.intent.parse(text)
            self.assertEqual(parsed.primary_domain, "perception", text)
            self.assertEqual(parsed.target_entities.get("tool"),
                             "start_gesture_control", text)
            plan = self.planner.create_plan(text, parsed)
            self.assertEqual(len(plan.steps), 1, text)
            self.assertEqual(plan.steps[0].tool_name, "start_gesture_control", text)

    def test_stop_phrases(self):
        for text in ["stop gesture control", "disable hand tracking",
                     "turn off gesture control", "gesture control band karo"]:
            parsed = self.intent.parse(text)
            self.assertEqual(parsed.target_entities.get("tool"),
                             "stop_gesture_control", text)
            plan = self.planner.create_plan(text, parsed)
            self.assertEqual(len(plan.steps), 1, text)
            self.assertEqual(plan.steps[0].tool_name, "stop_gesture_control", text)

    def test_unrelated_gesture_mentions_do_not_start_a_camera(self):
        for text in ["what is a gesture in design", "explain hand tracking algorithms",
                     "write python code", "Hello"]:
            parsed = self.intent.parse(text)
            self.assertNotEqual(parsed.primary_domain, "perception", text)

    def test_plan_id_is_recorded(self):
        parsed = self.intent.parse("start gesture control")
        plan = self.planner.create_plan("start gesture control", parsed)
        self.assertTrue(plan.plan_id.startswith("PLAN-"))
        self.assertEqual(plan.steps[0].tool_args.get("plan_id"), plan.plan_id)


if __name__ == "__main__":
    unittest.main()
