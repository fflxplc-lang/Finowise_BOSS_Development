"""Focused unit tests for Gemini credential resolution and placeholder filtering."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

import main as riya_main
from core import gemini


class TestGeminiCredentialResolution(unittest.TestCase):
    """Verify consistent credential precedence across core.gemini and main."""

    def setUp(self):
        self._tmp_dir = Path(tempfile.mkdtemp(prefix="riya_cred_test_"))
        self._orig_key_file = gemini._KEY_FILE
        self._orig_main_cfg = riya_main.API_CONFIG_PATH
        self._orig_cached_key = gemini._cached_key
        gemini._cached_key = None

    def tearDown(self):
        gemini._KEY_FILE = self._orig_key_file
        riya_main.API_CONFIG_PATH = self._orig_main_cfg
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

    def _point_configs(self, cfg_data: dict | None) -> Path:
        cfg_path = self._tmp_dir / "api_keys.json"
        if cfg_data is None:
            if cfg_path.exists():
                cfg_path.unlink()
        else:
            cfg_path.write_text(json.dumps(cfg_data), encoding="utf-8")
        gemini._KEY_FILE = cfg_path
        riya_main.API_CONFIG_PATH = cfg_path
        return cfg_path

    def _resolve_both(self, env_vars: dict[str, str], cfg_data: dict | None, argv=None) -> tuple[str, str]:
        self._point_configs(cfg_data)
        gemini._cached_key = None
        clean_env = {k: v for k, v in os.environ.items() if k not in ("GEMINI_API_KEY", "GOOGLE_API_KEY")}
        clean_env.update(env_vars)
        test_argv = argv if argv is not None else ["main.py"]
        with patch.dict(os.environ, clean_env, clear=True), patch.object(sys, "argv", test_argv):
            core_val = gemini.api_key(refresh=True)
            main_val = riya_main._get_api_key()
        return core_val, main_val

    def test_case_1_valid_env_and_valid_config_prefers_env(self):
        env_key = "mock-valid-env-credential-0001"
        cfg_key = "mock-valid-cfg-credential-0002"
        core_val, main_val = self._resolve_both(
            {"GEMINI_API_KEY": env_key},
            {"gemini_api_key": cfg_key},
        )
        self.assertEqual(core_val, env_key)
        self.assertEqual(main_val, env_key)

    def test_case_2_placeholder_env_and_valid_config_uses_config(self):
        cfg_key = "AQ.mock_valid_config_auth_credential_00000000000000000"
        for placeholder in (
            "YOUR_GEMINI_API_KEY",
            "YOUR_API_KEY",
            "YOUR_32_CHAR_PLACEHOLDER_KEY_000",
            "MY_GEMINI_API_KEY",
            '"YOUR_KEY"',
        ):
            with self.subTest(placeholder=placeholder):
                core_val, main_val = self._resolve_both(
                    {"GEMINI_API_KEY": placeholder},
                    {"gemini_api_key": cfg_key},
                )
                self.assertEqual(core_val, cfg_key)
                self.assertEqual(main_val, cfg_key)

    def test_case_3_missing_env_and_valid_config_uses_config(self):
        cfg_key = "mock-config-only-credential-0003"
        core_val, main_val = self._resolve_both(
            {},
            {"gemini_api_key": cfg_key},
        )
        self.assertEqual(core_val, cfg_key)
        self.assertEqual(main_val, cfg_key)

    def test_case_4_placeholder_env_and_missing_config_fails_safely(self):
        core_val, main_val = self._resolve_both(
            {"GEMINI_API_KEY": "YOUR_GEMINI_API_KEY_PLACEHOLDER"},
            None,
        )
        self.assertEqual(core_val, "")
        self.assertEqual(main_val, "")

        self._point_configs(None)
        gemini._cached_key = None
        clean_env = {k: v for k, v in os.environ.items() if k not in ("GEMINI_API_KEY", "GOOGLE_API_KEY")}
        clean_env["GEMINI_API_KEY"] = "YOUR_GEMINI_API_KEY_PLACEHOLDER"
        with patch.dict(os.environ, clean_env, clear=True):
            with self.assertRaises(RuntimeError):
                gemini.client()
            self.assertIsNone(gemini.call("hello"))

    def test_case_5_placeholder_env_and_placeholder_config_fails_safely(self):
        core_val, main_val = self._resolve_both(
            {"GEMINI_API_KEY": "YOUR_API_KEY"},
            {"gemini_api_key": "MY_GEMINI_API_KEY"},
        )
        self.assertEqual(core_val, "")
        self.assertEqual(main_val, "")

        self._point_configs({"gemini_api_key": "MY_GEMINI_API_KEY"})
        gemini._cached_key = None
        clean_env = {k: v for k, v in os.environ.items() if k not in ("GEMINI_API_KEY", "GOOGLE_API_KEY")}
        clean_env["GEMINI_API_KEY"] = "YOUR_API_KEY"
        with patch.dict(os.environ, clean_env, clear=True):
            with self.assertRaises(RuntimeError):
                gemini.client()
            self.assertIsNone(gemini.call("hello"))

    def test_case_6_empty_or_whitespace_env_and_valid_config_uses_config(self):
        cfg_key = "mock-valid-config-after-empty-env-0004"
        for empty_val in ("", "   ", "\t\n"):
            with self.subTest(empty_val=repr(empty_val)):
                core_val, main_val = self._resolve_both(
                    {"GEMINI_API_KEY": empty_val},
                    {"gemini_api_key": cfg_key},
                )
                self.assertEqual(core_val, cfg_key)
                self.assertEqual(main_val, cfg_key)

    def test_google_api_key_fallback_when_gemini_env_is_placeholder(self):
        google_key = "mock-valid-google-api-key-0005"
        core_val, main_val = self._resolve_both(
            {"GEMINI_API_KEY": "YOUR_GEMINI_API_KEY", "GOOGLE_API_KEY": google_key},
            {"gemini_api_key": "mock-config-key"},
        )
        self.assertEqual(core_val, google_key)
        self.assertEqual(main_val, google_key)

    def test_main_cli_key_priority_and_placeholder_skip(self):
        cfg_key = "mock-config-key-0006"
        _, main_valid_cli = self._resolve_both(
            {"GEMINI_API_KEY": "YOUR_KEY"},
            {"gemini_api_key": cfg_key},
            argv=["main.py", "--key", "mock-cli-key-0007"],
        )
        self.assertEqual(main_valid_cli, "mock-cli-key-0007")

        _, main_placeholder_cli = self._resolve_both(
            {"GEMINI_API_KEY": "YOUR_KEY"},
            {"gemini_api_key": cfg_key},
            argv=["main.py", "--key=YOUR_KEY"],
        )
        self.assertEqual(main_placeholder_cli, cfg_key)

    def test_arbitrary_non_placeholder_key_formats_not_rejected(self):
        for candidate in (
            "mock-32-char-credential-00000001",
            "AQ.mock_express_auth_key_00000000000000000000000000",
            "short-mock-key",
        ):
            with self.subTest(candidate_len=len(candidate)):
                self.assertFalse(gemini.is_placeholder_key(candidate))


if __name__ == "__main__":
    unittest.main()
