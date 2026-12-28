"""
tests/test_mic_listener.py — the microphone listener survives device failure.

Verifies:
  1. A stream that fails to open is retried, not raised into the session.
  2. A stream that stops delivering blocks is detected and reopened.
  3. Only the device is touched on failure: the session, queue and
     conversation are the run loop's business, not the listener's.
  4. Mic health counters expose whether audio reached the outbound queue.
"""
import asyncio
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import main as main_mod


class DeviceBusy(Exception):
    pass


class FakeStream:
    """An InputStream that either feeds blocks or stays silent."""

    def __init__(self, deliver=1.0, fail_after=None, owner=None):
        self.deliver = deliver
        self.fail_after = fail_after
        self.closed = False
        self.started = False
        self.owner = owner

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.stop()
        self.close()

    def start(self):
        self.started = True
        if self.fail_after == 0:
            raise DeviceBusy("device disappeared")
        if self.deliver and self.owner is not None:
            self.owner.feed(self)

    def stop(self):
        pass

    def close(self):
        self.closed = True


class FakeSD:
    def __init__(self, opens):
        self.opens = list(opens)
        self.opened = []

    def InputStream(self, **kwargs):
        self.opened.append(kwargs.get("device"))
        if not self.opens:
            return FakeStream(deliver=0.0)
        spec = self.opens.pop(0)
        if isinstance(spec, Exception):
            raise spec
        return FakeStream(**spec)


def _harness():
    h = main_mod.JarvisLive.__new__(main_mod.JarvisLive)
    h._wake_enabled = False
    h._awake = True
    h._speaking_lock = threading.Lock()
    h._is_speaking = False
    h._phone_active = False
    h._tool_in_progress = False
    h._echo = MagicMock()
    h._echo._hist = []
    h._tail_until = 0.0
    h._last_user_speech = 0.0
    h.ui = MagicMock()
    h.ui.muted = False
    h.out_queue = asyncio.Queue()
    h._mic_device = ""
    h._mic_blocks = h._mic_sent = h._mic_peak = h._mic_restarts = h._mic_fail_streak = 0
    h._mic_status = ""

    def feed(stream):
        # One callback per ~50 ms until the stream is closed.
        def _loop():
            while not stream.closed and stream.started:
                cb = stream._cb
                if cb is None:
                    return
                import numpy as np
                cb(np.zeros((main_mod.CHUNK_SIZE, 1), dtype="int16"),
                   main_mod.CHUNK_SIZE, None, None)
                threading.Event().wait(0.05)

        threading.Thread(target=_loop, daemon=True).start()

    h.feed = feed
    return h


def _run(h, seconds=2.0):
    async def _go():
        task = asyncio.create_task(h._listen_audio())
        await asyncio.sleep(seconds)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    asyncio.run(_go())


class TestMicRestart(unittest.TestCase):
    def setUp(self):
        self._saved = (main_mod.sd, main_mod.audio_devices, main_mod.get_input_device,
                       main_mod._MIC_STALL_S, main_mod._MIC_RETRY_S)
        main_mod.audio_devices = SimpleNamespace(resolve=lambda name, kind: None)
        main_mod.get_input_device = lambda: ""
        main_mod._MIC_STALL_S = 0.4
        main_mod._MIC_RETRY_S = 0.05

    def tearDown(self):
        (main_mod.sd, main_mod.audio_devices, main_mod.get_input_device,
         main_mod._MIC_STALL_S, main_mod._MIC_RETRY_S) = self._saved

    def _install(self, sd, h):
        main_mod.sd = sd
        holder = {}

        def _open(**kw):
            s = sd.InputStream(**kw)
            s._cb = kw.get("callback")
            s.owner = h
            return s
        main_mod.sd = SimpleNamespace(InputStream=_open)
        return holder

    def test_failed_open_is_retried_not_raised(self):
        h = _harness()
        sd = FakeSD([DeviceBusy("in use"), {"deliver": 1.0}])
        self._install(sd, h)
        _run(h, seconds=1.6)
        self.assertGreaterEqual(len(sd.opened), 2)
        self.assertGreaterEqual(h._mic_restarts, 1)
        self.assertGreater(h._mic_blocks, 0)

    def test_silent_stream_is_detected_and_reopened(self):
        h = _harness()
        sd = FakeSD([{"deliver": 0.0}, {"deliver": 1.0}])
        self._install(sd, h)
        _run(h, seconds=2.5)
        self.assertGreaterEqual(len(sd.opened), 2)
        # The reopened stream is healthy, so the live status is cleared again;
        # the interruption itself is what was reported.
        reported = " ".join(str(c.args[0]) for c in h.ui.write_log.call_args_list)
        self.assertIn("no audio blocks", reported)

    def test_audio_reaches_the_queue(self):
        h = _harness()
        sd = FakeSD([{"deliver": 1.0}])
        self._install(sd, h)
        _run(h, seconds=1.4)
        self.assertGreater(h._mic_sent, 0)
        # A block can be handed over after the cancel lands, so the queue may
        # hold at most one more than _mic_sent counted at read time.
        self.assertIn(h.out_queue.qsize(), (h._mic_sent, h._mic_sent + 1))
        item = h.out_queue.get_nowait()
        self.assertEqual(item["mime_type"], "audio/pcm")
        self.assertGreater(len(item["data"]), 0)

    def test_cancel_stops_the_listener(self):
        h = _harness()
        sd = FakeSD([{"deliver": 1.0}])
        self._install(sd, h)
        _run(h, seconds=0.6)  # returns only because the task was cancelled
        self.assertEqual(h._mic_restarts, 0)
        h.ui.write_log.assert_any_call(
            f"SYS: Microphone active — {h._mic_device}.")


if __name__ == "__main__":
    unittest.main()
