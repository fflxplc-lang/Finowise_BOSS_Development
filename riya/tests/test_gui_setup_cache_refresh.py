"""Focused unit tests for GUI setup validation and Gemini credential cache refresh."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import ui as riya_ui
from core import gemini


class _DummyLog:
    def __init__(self):
        self.lines: list[str] = []

    def append_log(self, msg: str):
        self.lines.append(str(msg))


class _DummyOverlay:
    def __init__(self):
        self.hidden = False
        self._key_input = MagicMock()
        self._key_input.styleSheet.return_value = ""

    def hide(self):
        self.hidden = True


class _DummyWindow:
    def __init__(self, ready: bool = False):
        self._ready = ready
        self._overlay = _DummyOverlay()
        self._log = _DummyLog()
        self._assistant_name = "Riya"
        self.applied_states: list[str] = []

    def _apply_state(self, state: str):
        self.applied_states.append(state)


class TestGuiSetupCacheRefresh(unittest.TestCase):
    """Verify GUI setup validation, cache refresh, and client credential freshness."""

    def setUp(self):
        self._tmp_dir = Path(tempfile.mkdtemp(prefix="riya_gui_setup_"))
        self._orig_api_file = riya_ui.API_FILE
        self._orig_config_dir = riya_ui.CONFIG_DIR
        self._orig_key_file = gemini._KEY_FILE
        self._orig_cached_key = gemini._cached_key

        self._cfg_file = self._tmp_dir / "api_keys.json"
        riya_ui.CONFIG_DIR = self._tmp_dir
        riya_ui.API_FILE = self._cfg_file
        gemini._KEY_FILE = self._cfg_file
        gemini._cached_key = None

    def tearDown(self):
        riya_ui.API_FILE = self._orig_api_file
        riya_ui.CONFIG_DIR = self._orig_config_dir
        gemini._KEY_FILE = self._orig_key_file
        gemini._cached_key = self._orig_cached_key
        for p in self._tmp_dir.glob("*"):
            try:
                p.unlink()
            except OSError:
                pass
        try:
            self._tmp_dir.rmdir()
        except OSError:
            pass

    def _clean_env(self):
        return {k: v for k, v in os.environ.items() if k not in ("GEMINI_API_KEY", "GOOGLE_API_KEY")}

    def test_1_successful_save_triggers_api_key_refresh_and_hides_secret_from_logs(self):
        win = _DummyWindow()
        new_key = "mock-gui-saved-credential-1001"
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch.object(gemini, "api_key", wraps=gemini.api_key) as spy_api_key:
            ok = riya_ui.MainWindow._on_setup_done(win, new_key, "windows")

        self.assertTrue(ok)
        self.assertTrue(win._ready)
        self.assertIsNone(win._overlay)
        self.assertEqual(win.applied_states, ["LISTENING"])
        spy_api_key.assert_called_with(refresh=True)
        self.assertEqual(gemini.api_key(), new_key)
        joined_logs = "\n".join(win._log.lines)
        self.assertNotIn(new_key, joined_logs)

    def test_2_placeholder_credential_rejected_in_setup_and_check_config(self):
        for placeholder in ("YOUR_API_KEY", "YOUR_GEMINI_API_KEY", "MY_GEMINI_API_KEY"):
            with self.subTest(placeholder=placeholder):
                win = _DummyWindow(ready=True)
                with patch.dict(os.environ, self._clean_env(), clear=True):
                    ok = riya_ui.MainWindow._on_setup_done(win, placeholder, "windows")
                self.assertFalse(ok)
                self.assertFalse(win._ready)
                self.assertIsNotNone(win._overlay)
                self.assertFalse(win._overlay.hidden)
                self.assertFalse(self._cfg_file.exists())
                self.assertNotIn(placeholder, "\n".join(win._log.lines))

        self._cfg_file.write_text(
            json.dumps({"gemini_api_key": "YOUR_API_KEY", "os_system": "windows"}),
            encoding="utf-8",
        )
        self.assertFalse(riya_ui.MainWindow._check_config(win))

    def test_3_missing_or_whitespace_credential_does_not_mark_setup_ready(self):
        for empty in ("", "   ", "\t\n", None):
            with self.subTest(empty=repr(empty)):
                win = _DummyWindow(ready=True)
                with patch.dict(os.environ, self._clean_env(), clear=True):
                    ok = riya_ui.MainWindow._on_setup_done(win, empty, "windows")
                self.assertFalse(ok)
                self.assertFalse(win._ready)
                self.assertFalse(self._cfg_file.exists())

        self.assertFalse(riya_ui.MainWindow._check_config(_DummyWindow()))

    def test_4_previously_cached_credential_refreshed_and_client_uses_new_key(self):
        old_key = "mock-old-cached-credential-0001"
        new_key = "mock-new-refreshed-credential-0002"
        self._cfg_file.write_text(
            json.dumps({"gemini_api_key": old_key, "os_system": "windows", "assistant_name": "Riya"}),
            encoding="utf-8",
        )

        with patch.dict(os.environ, self._clean_env(), clear=True):
            self.assertEqual(gemini.api_key(), old_key)

            created_clients: list[str] = []

            def _fake_genai_client(api_key=None, **kwargs):
                created_clients.append(api_key)
                return MagicMock(api_key=api_key)

            with patch("google.genai.Client", side_effect=_fake_genai_client):
                c1 = gemini.client()
                self.assertEqual(c1.api_key, old_key)

                win = _DummyWindow()
                ok = riya_ui.MainWindow._on_setup_done(win, new_key, "windows")
                self.assertTrue(ok)
                self.assertEqual(gemini.api_key(), new_key)

                c2 = gemini.client()
                self.assertEqual(c2.api_key, new_key)

        self.assertEqual(created_clients, [old_key, new_key])
        self.assertNotIn(old_key, "\n".join(win._log.lines))
        self.assertNotIn(new_key, "\n".join(win._log.lines))

    def test_5_failed_config_write_does_not_refresh_or_mark_ready(self):
        old_key = "mock-existing-cached-credential-0003"
        new_key = "mock-unsaved-credential-0004"
        gemini._cached_key = old_key
        win = _DummyWindow()

        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch.object(Path, "write_text", side_effect=OSError("disk full")), \
             patch.object(gemini, "api_key", wraps=gemini.api_key) as spy_api_key:
            ok = riya_ui.MainWindow._on_setup_done(win, new_key, "windows")

        self.assertFalse(ok)
        self.assertFalse(win._ready)
        self.assertEqual(gemini._cached_key, old_key)
        spy_api_key.assert_not_called()
        self.assertNotIn(new_key, "\n".join(win._log.lines))

    def test_6_refresh_exception_handled_safely_without_marking_ready(self):
        win = _DummyWindow()
        new_key = "mock-valid-key-refresh-throws-0005"

        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("core.gemini.api_key", side_effect=RuntimeError("refresh boom")):
            ok = riya_ui.MainWindow._on_setup_done(win, new_key, "windows")

        self.assertFalse(ok)
        self.assertFalse(win._ready)
        self.assertIsNotNone(win._overlay)
        self.assertNotIn(new_key, "\n".join(win._log.lines))


if __name__ == "__main__":
    unittest.main()
