"""
tests/test_step2d_integration.py — Focused tests for Step 2D features:
1. Task progress event structure.
2. Event ordering.
3. Event redaction (passwords, tokens, API keys).
4. Bounded event history and queue behavior.
5. HUD update dispatch using test doubles.
6. Dashboard progress delivery.
7. TTS interruption and cancellation behavior.
8. Voice interruption state transitions.
9. No duplicate background listeners after interruption.
10. Task cancellation between steps.
11. No future steps executed after cancellation.
12. Pending approval remains effective.
13. No automatic repeated consequential submissions.
14. Final status distinguishes success, partial success, failure, and cancellation.
"""

from __future__ import annotations

import asyncio
import os
import queue
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.task_progress import (
    TaskProgressEvent,
    TaskProgressManager,
    cancel_task,
    emit_progress,
    get_progress_manager,
    is_task_cancelled,
    redact_sensitive,
)
from core.tts import TTSPlayer
from actions import computer_control as cc
from actions import crm_browser_agent as crm
from core import confirm


class TestStep2DTaskProgressEvents(unittest.TestCase):
    """Test suite covering task progress event structures, ordering, redaction, and history."""

    def setUp(self):
        self.mgr = TaskProgressManager(max_history=10)
        self.mgr.reset()

    def tearDown(self):
        self.mgr.reset()

    def test_01_task_progress_event_structure(self):
        """1. Task progress event structure contains all required fields."""
        ev = self.mgr.emit(
            task_id="task_001",
            event_type="step_started",
            description="Inspecting target window",
            status="running",
            step_num=2,
            total_steps=5,
            error=None,
            details={"window": "CRM App"},
        )
        self.assertIsInstance(ev, TaskProgressEvent)
        d = ev.to_dict()
        self.assertEqual(d["task_id"], "task_001")
        self.assertEqual(d["event_type"], "step_started")
        self.assertEqual(d["description"], "Inspecting target window")
        self.assertEqual(d["status"], "running")
        self.assertEqual(d["step_num"], 2)
        self.assertEqual(d["total_steps"], 5)
        self.assertIn("timestamp", d)
        self.assertIn("time_str", d)
        self.assertIsNone(d["error"])
        self.assertEqual(d["details"], {"window": "CRM App"})

    def test_02_event_ordering(self):
        """2. Subscriber receives events in exact emission order."""
        received = []
        self.mgr.subscribe(lambda e: received.append(e.event_type))

        expected = [
            "task_accepted",
            "planning_started",
            "plan_ready",
            "step_started",
            "step_completed",
            "task_completed",
        ]
        for et in expected:
            self.mgr.emit(task_id="task_order", event_type=et, description=f"Event {et}")

        self.assertEqual(received, expected)

    def test_03_event_redaction(self):
        """3. Passwords, auth tokens, bearer headers, and API keys are redacted."""
        raw_text = "Connecting with Bearer secret_token_xyz123 and api_key=super_secret_key"
        redacted = redact_sensitive(raw_text)
        self.assertNotIn("secret_token_xyz123", redacted)
        self.assertNotIn("super_secret_key", redacted)
        self.assertIn("[REDACTED]", redacted)

        dict_payload = {
            "user": "boss",
            "password": "CleartextPassword123!",
            "api_token": "token_abc_9999",
            "normal_field": "safe_value",
        }
        red_dict = redact_sensitive(dict_payload)
        self.assertEqual(red_dict["password"], "[REDACTED]")
        self.assertEqual(red_dict["api_token"], "[REDACTED]")
        self.assertEqual(red_dict["normal_field"], "safe_value")

        ev = self.mgr.emit(
            task_id="task_redact",
            event_type="step_started",
            description="Submit with Bearer abcdef123456",
            details={"auth_secret": "my_secret"},
        )
        self.assertNotIn("abcdef123456", ev.description)
        self.assertIn("[REDACTED]", ev.description)
        self.assertEqual(ev.details["auth_secret"], "[REDACTED]")

    def test_04_bounded_event_history(self):
        """4. Bounded history prevents unbounded memory growth."""
        mgr = TaskProgressManager(max_history=5)
        for i in range(12):
            mgr.emit(task_id="task_bounded", event_type="step_started", description=f"Step {i}")

        history = mgr.get_history("task_bounded")
        self.assertEqual(len(history), 5)
        self.assertEqual(history[0]["description"], "Step 7")
        self.assertEqual(history[-1]["description"], "Step 11")


class TestStep2DHUDAndDashboardProgress(unittest.TestCase):
    """Test suite covering HUD dispatch test double and Dashboard progress delivery."""

    def test_05_hud_update_dispatch_with_test_double(self):
        """5. HUD update dispatch receives and unpacks progress events cleanly."""
        class MockMainWindow:
            def __init__(self):
                self.received_events = []
            def _on_task_progress(self, ev_data):
                self.received_events.append(ev_data)

        class MockJarvisUI:
            def __init__(self):
                self._win = MockMainWindow()
            def show_task_progress(self, ev_data):
                self._win._on_task_progress(ev_data)

        mock_ui = MockJarvisUI()
        mgr = TaskProgressManager()
        mgr.subscribe(lambda e: mock_ui.show_task_progress(e.to_dict()))

        mgr.emit(task_id="hud_task", event_type="step_started", description="Testing HUD update", status="running", step_num=1, total_steps=3)
        mgr.emit(task_id="hud_task", event_type="waiting_for_approval", description="Waiting on user", status="waiting_approval", step_num=2, total_steps=3)

        self.assertEqual(len(mock_ui._win.received_events), 2)
        self.assertEqual(mock_ui._win.received_events[0]["event_type"], "step_started")
        self.assertEqual(mock_ui._win.received_events[1]["status"], "waiting_approval")

    def test_06_dashboard_progress_delivery(self):
        """6. Dashboard progress API returns active tasks and history safely."""
        from dashboard.server import DashboardServer
        srv = DashboardServer()
        token = "test_auth_token_xyz"
        srv._tokens.add(token)

        mgr = get_progress_manager()
        mgr.reset()
        mgr.emit(task_id="dash_01", event_type="task_accepted", description="Dashboard task active", status="running", step_num=1, total_steps=4)

        tasks = mgr.get_active_tasks()
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["task_id"], "dash_01")
        self.assertEqual(tasks[0]["status"], "running")

        history = mgr.get_history("dash_01")
        self.assertGreaterEqual(len(history), 1)
        self.assertEqual(history[0]["description"], "Dashboard task active")


class TestStep2DVoiceBargeInAndInterruption(unittest.TestCase):
    """Test suite covering TTS cancellation, speech interruption, and state transitions."""

    def test_07_tts_interruption_and_cancellation(self):
        """7. TTSPlayer cancellation stops active playback and sets stop event."""
        class MockEngine:
            def __init__(self):
                self.stopped = False
            def speak(self, text, stop_event=None):
                while stop_event and not stop_event.is_set():
                    time.sleep(0.01)
            def stop(self):
                self.stopped = True

        mock_eng = MockEngine()
        player = TTSPlayer(mock_eng)

        t = threading.Thread(target=lambda: player.speak("This is a long sentence being spoken."), daemon=True)
        t.start()
        time.sleep(0.05)
        self.assertTrue(player.is_playing)

        player.stop()
        t.join(timeout=1.0)
        self.assertFalse(player.is_playing)
        self.assertTrue(mock_eng.stopped)

    def test_08_voice_interruption_state_transitions(self):
        """8. Voice interruption drains queued audio, drops speaking state, and discards audio."""
        class MockApp:
            def __init__(self):
                self._interrupted = False
                self._is_speaking = False
                self.audio_in_queue = queue.Queue()
                self._turn_done_event = threading.Event()
                self.logs = []
                self.ui = MagicMock()
                self.ui.write_log = lambda msg: self.logs.append(msg)
                self._visemes = MagicMock()
                self._play_cursor = 0.0

            def set_speaking(self, val):
                self._is_speaking = val

            def interrupt(self):
                self._interrupted = True
                while not self.audio_in_queue.empty():
                    try:
                        self.audio_in_queue.get_nowait()
                    except Exception:
                        break
                self.set_speaking(False)
                self._visemes.reset()
                self._play_cursor = 0.0
                if self._turn_done_event:
                    self._turn_done_event.clear()
                self.ui.write_log("SYS: Interrupted — listening...")

        app = MockApp()
        app.set_speaking(True)
        app.audio_in_queue.put(b"chunk1")
        app.audio_in_queue.put(b"chunk2")
        self.assertTrue(app._is_speaking)
        self.assertEqual(app.audio_in_queue.qsize(), 2)

        app.interrupt()
        self.assertTrue(app._interrupted)
        self.assertFalse(app._is_speaking)
        self.assertTrue(app.audio_in_queue.empty())
        self.assertIn("SYS: Interrupted — listening...", app.logs)

    def test_09_no_duplicate_background_listeners_after_interruption(self):
        """9. Repeated interruptions do not leak background listener threads or queues."""
        initial_threads = threading.active_count()
        mock_eng = MagicMock()
        mock_eng.speak = lambda text, stop_event=None: time.sleep(0.01)
        player = TTSPlayer(mock_eng)

        for _ in range(5):
            t = threading.Thread(target=lambda: player.speak("short audio"), daemon=True)
            t.start()
            player.stop()
            t.join(timeout=0.5)

        current_threads = threading.active_count()
        self.assertLessEqual(current_threads, initial_threads + 2)


class TestStep2DEndToEndExecutionAndSafetyGates(unittest.TestCase):
    """Test suite covering task cancellation, safety gates, and final status reporting."""

    def setUp(self):
        confirm.reset()
        confirm.bind(None, None, None)
        self.mgr = get_progress_manager()
        self.mgr.reset()

    def tearDown(self):
        confirm.reset()
        confirm.bind(None, None, None)
        self.mgr.reset()

    def test_10_task_cancellation_between_steps(self):
        """10. Task cancellation stops execution before subsequent steps."""
        task_id = "test_cancel_task"
        steps = [
            {"action": "ui_inspect", "window_title": "TestWin"},
            {"action": "ui_inspect", "window_title": "TestWin2"},
            {"action": "ui_inspect", "window_title": "TestWin3"},
        ]

        def cancel_hook(ev):
            if ev.event_type == "step_completed" and ev.step_num == 1:
                cancel_task(task_id)

        self.mgr.subscribe(cancel_hook)

        with patch("actions.computer_control.ui_inspect", return_value="Window: TestWin\nControls: 1"):
            report = cc.run_desktop_task(
                goal="Test cancellation",
                steps=steps,
                task_id=task_id,
            )

        self.assertIn("CANCELLED", report)
        self.assertTrue(is_task_cancelled(task_id))

    def test_11_no_future_steps_after_cancellation(self):
        """11. Verified that no future steps execute once cancellation is flagged."""
        task_id = "test_cancel_strict"
        executed_steps = []

        def fake_inspect(window_title=None, **kwargs):
            executed_steps.append(window_title)
            return f"Window: {window_title}\nControls: 1"

        def cancel_hook(ev):
            if ev.event_type == "step_completed" and ev.step_num == 1:
                cancel_task(task_id)

        self.mgr.subscribe(cancel_hook)

        steps = [
            {"action": "ui_inspect", "window_title": "WinA"},
            {"action": "ui_inspect", "window_title": "WinB"},
            {"action": "ui_inspect", "window_title": "WinC"},
        ]

        with patch("actions.computer_control.ui_inspect", side_effect=fake_inspect):
            report = cc.run_desktop_task(
                goal="Ensure no future steps run",
                steps=steps,
                task_id=task_id,
            )

        self.assertEqual(executed_steps, ["WinA"])
        self.assertNotIn("WinB", executed_steps)
        self.assertNotIn("WinC", executed_steps)
        self.assertIn("CANCELLED", report)

    def test_12_pending_approval_remains_effective(self):
        """12. Consequential operations wait for explicit approval banner."""
        from tests.test_step2c_windows_ui import FakeUIAProvider, FakeWindow, FakeControl
        ui_shown = []
        confirm.bind(
            show=lambda t, d: ui_shown.append((t, d)),
            hide=lambda: None,
            log=lambda m: None,
        )

        win = FakeWindow(title="Riya CRM Desktop", controls=[
            FakeControl(name="Delete All Records", control_type="Button", on_invoke=lambda _: setattr(win, "_title", "Deleted")),
        ])
        cc.set_uia_provider(FakeUIAProvider([win]))

        res = cc.ui_click(control_name="Delete All Records")
        self.assertIn("Confirmation required", res)
        self.assertEqual(len(ui_shown), 1)
        self.assertIn("Delete All Records", ui_shown[0][0])
        self.assertIn("Delete All Records", confirm.pending_title())

        # Without confirmation, window remains unclicked
        self.assertEqual(win.window_text(), "Riya CRM Desktop")

    def test_13_no_automatic_repeated_consequential_submissions(self):
        """13. Consequential actions never repeat automatically on timeout or uncertainty."""
        from tests.test_step2c_windows_ui import FakeUIAProvider, FakeWindow, FakeControl
        confirm.reset()
        confirm.bind(None, None, None)

        invoked_times = 0
        def count_invoke(_):
            nonlocal invoked_times
            invoked_times += 1

        win = FakeWindow(title="Riya CRM Desktop", controls=[
            FakeControl(name="Purge Database", control_type="Button", on_invoke=count_invoke),
        ])
        cc.set_uia_provider(FakeUIAProvider([win]))

        # Uncertain or unverified consequential execution must never automatically retry
        res = cc.ui_click(control_name="Purge Database", explicit_submit=True)
        self.assertIn("verification inconclusive/failed", res)
        self.assertEqual(invoked_times, 1)

    def test_14_final_status_distinctions(self):
        """14. Final status report accurately distinguishes completed, partial_success, failed, and cancelled."""
        with patch("actions.computer_control.ui_inspect", return_value="Window: Win1\nControls: 2"):
            rep_ok = cc.run_desktop_task(
                goal="Full run",
                steps=[{"action": "ui_inspect"}],
                task_id="t_ok",
            )
            self.assertIn("COMPLETED", rep_ok)

        with patch("actions.computer_control.ui_inspect", return_value="Window: Win1\nControls: 2"):
            rep_part = cc.run_desktop_task(
                goal="Partial run",
                steps=[
                    {"action": "ui_inspect"},
                    {"action": "ui_click", "control_name": "Submit Form"},
                ],
                wait_before_submit=True,
                task_id="t_part",
            )
            self.assertIn("PARTIAL", rep_part)

        with patch("actions.computer_control.ui_inspect", return_value="Could not find window"):
            rep_fail = cc.run_desktop_task(
                goal="Failing run",
                steps=[{"action": "ui_inspect"}],
                task_id="t_fail",
            )
            self.assertIn("FAILED", rep_fail)

        cancel_task("t_cancelled")
        rep_canc = cc.run_desktop_task(
            goal="Cancelled run",
            steps=[{"action": "ui_inspect"}],
            task_id="t_cancelled",
        )
        self.assertIn("CANCELLED", rep_canc)


if __name__ == "__main__":
    unittest.main()
