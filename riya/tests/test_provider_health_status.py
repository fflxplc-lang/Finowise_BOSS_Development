"""Focused tests for evidence-based provider health and ModelRouter status consistency."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import requests

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core import gemini
from core.intelligence.model_router import ModelRouter
from dashboard.integration import session_adapter as sa_mod


def _mock_http_response(status_code: int, body: dict | None = None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.json.return_value = body or {}
    return resp


class TestProviderHealthAndRouterConsistency(unittest.TestCase):
    """Verify all 15 provider health, error classification, and router consistency scenarios."""

    def setUp(self):
        self._tmp_dir = Path(tempfile.mkdtemp(prefix="riya_health_test_"))
        self._orig_key_file = gemini._KEY_FILE
        self._orig_cached_key = gemini._cached_key
        self._orig_base_dir = sa_mod.BASE_DIR
        self._orig_adapter_inst = sa_mod.IntegrationAdapter._instance

        (self._tmp_dir / "config").mkdir(parents=True, exist_ok=True)
        self._cfg_file = self._tmp_dir / "config" / "api_keys.json"
        gemini._KEY_FILE = self._cfg_file
        gemini._cached_key = None
        gemini._set_last_error("")

        sa_mod.BASE_DIR = self._tmp_dir
        self.adapter = sa_mod.IntegrationAdapter()
        sa_mod.IntegrationAdapter._instance = self.adapter

    def tearDown(self):
        gemini._KEY_FILE = self._orig_key_file
        gemini._cached_key = self._orig_cached_key
        gemini._set_last_error("")
        sa_mod.BASE_DIR = self._orig_base_dir
        sa_mod.IntegrationAdapter._instance = self._orig_adapter_inst
        for p in sorted(self._tmp_dir.rglob("*"), reverse=True):
            try:
                p.unlink() if p.is_file() else p.rmdir()
            except OSError:
                pass
        try:
            self._tmp_dir.rmdir()
        except OSError:
            pass

    def _clean_env(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if k not in ("GEMINI_API_KEY", "GOOGLE_API_KEY")}
        if extra:
            env.update(extra)
        return env

    def _write_cfg(self, data: dict | None):
        if data is None:
            if self._cfg_file.exists():
                self._cfg_file.unlink()
        else:
            self._cfg_file.write_text(json.dumps(data), encoding="utf-8")

    def _get_provider(self, providers: list[dict], pid: str = "gemini") -> dict:
        for p in providers:
            if p["id"] == pid:
                return p
        self.fail(f"Provider {pid!r} not found")

    def test_01_configured_credential_without_probe_is_not_live(self):
        key = "mock-valid-looking-key-001"
        self._write_cfg({"gemini_api_key": key})
        with patch.dict(os.environ, self._clean_env(), clear=True):
            providers = self.adapter.probe_providers(probe=False, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "NOT_VERIFIED")
        self.assertTrue(gem["configured"])
        self.assertTrue(gem["credential_present"])
        self.assertFalse(gem["verified"])
        self.assertEqual(gem["source"], "config/api_keys.json")
        local = self._get_provider(providers, "local-ollama")
        self.assertEqual(local["status"], "NOT_VERIFIED")
        self.assertFalse(local["verified"])

    def test_02_missing_credential_is_unavailable(self):
        self._write_cfg(None)
        with patch.dict(os.environ, self._clean_env(), clear=True):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "UNAVAILABLE")
        self.assertFalse(gem["configured"])
        self.assertFalse(gem["credential_present"])
        self.assertFalse(gem["verified"])

    def test_03_placeholder_credential_is_unavailable(self):
        self._write_cfg({"gemini_api_key": "MY_GEMINI_API_KEY"})
        with patch.dict(os.environ, self._clean_env({"GEMINI_API_KEY": "YOUR_GEMINI_API_KEY"}), clear=True):
            providers = self.adapter.probe_providers(probe=False, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "UNAVAILABLE")
        self.assertTrue(gem["configured"])
        self.assertFalse(gem["credential_present"])
        self.assertFalse(gem["verified"])

    def test_04_confirmed_invalid_api_key_probe_reports_error(self):
        key = "mock-rejected-key-004"
        self._write_cfg({"gemini_api_key": key})
        body = {
            "error": {
                "code": 400,
                "message": "API key not valid. Please pass a valid API key.",
                "status": "INVALID_ARGUMENT",
                "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "API_KEY_INVALID"}],
            }
        }
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(400, body), requests.ConnectionError("offline")]):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "ERROR")
        self.assertFalse(gem["verified"])
        self.assertIn("API key rejected", gem["error"])
        self.assertNotIn(key, json.dumps(gem))

    def test_05_successful_mocked_probe_reports_live_and_verified(self):
        key = "mock-verified-key-005"
        self._write_cfg({"gemini_api_key": key})
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(200, {"models": []}), _mock_http_response(200, {})]) as mock_get:
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "LIVE")
        self.assertTrue(gem["verified"])
        self.assertIsNone(gem["error"])
        # Ensure API key is passed via header rather than URL query params
        called_kwargs = mock_get.call_args_list[0].kwargs
        self.assertEqual(called_kwargs.get("headers", {}).get("x-goog-api-key"), key)
        self.assertNotIn("params", called_kwargs)

        local = self._get_provider(providers, "local-ollama")
        self.assertEqual(local["status"], "LIVE")
        self.assertTrue(local["verified"])

    def test_06_network_timeout_reports_degraded(self):
        key = "mock-timeout-key-006"
        self._write_cfg({"gemini_api_key": key})
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[requests.exceptions.Timeout(f"timeout for {key}"), requests.ConnectionError("off")]):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "DEGRADED")
        self.assertFalse(gem["verified"])
        self.assertIn("Timeout", gem["error"])
        self.assertNotIn(key, json.dumps(gem))

    def test_07_http_429_reports_degraded_not_auth_error(self):
        key = "mock-rate-limited-key-007"
        self._write_cfg({"gemini_api_key": key})
        body = {"error": {"code": 429, "message": "Quota exceeded", "status": "RESOURCE_EXHAUSTED"}}
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(429, body), requests.ConnectionError("off")]):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "DEGRADED")
        self.assertFalse(gem["verified"])
        self.assertIn("429", gem["error"])

    def test_08_http_500_reports_degraded(self):
        key = "mock-server-err-key-008"
        self._write_cfg({"gemini_api_key": key})
        body = {"error": {"code": 500, "message": "Internal error", "status": "INTERNAL"}}
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(500, body), requests.ConnectionError("off")]):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "DEGRADED")
        self.assertFalse(gem["verified"])
        self.assertIn("500", gem["error"])

    def test_09_http_404_not_misclassified_as_auth_error(self):
        key = "mock-404-key-009"
        self._write_cfg({"gemini_api_key": key})
        body = {"error": {"code": 404, "message": "Not found", "status": "NOT_FOUND"}}
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(404, body), requests.ConnectionError("off")]):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "DEGRADED")
        self.assertFalse(gem["verified"])
        self.assertIn("404", gem["error"])

    def test_10_unrelated_http_400_not_misclassified_as_auth_error(self):
        key = "mock-unrelated-400-key-010"
        self._write_cfg({"gemini_api_key": key})
        body = {"error": {"code": 400, "message": "Unsupported query parameter.", "status": "INVALID_ARGUMENT"}}
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(400, body), requests.ConnectionError("off")]):
            providers = self.adapter.probe_providers(probe=True, force=True)
        gem = self._get_provider(providers)
        self.assertEqual(gem["status"], "DEGRADED")
        self.assertFalse(gem["verified"])
        self.assertIn("not an authentication error", gem["error"])

    def test_11_model_router_never_hardcodes_online_and_reflects_evidence(self):
        key = "mock-router-key-011"
        self._write_cfg({"gemini_api_key": key})
        with patch.dict(os.environ, self._clean_env(), clear=True):
            router = ModelRouter()
            snap_unverified = router.get_models_snapshot()
        for m in snap_unverified:
            self.assertNotEqual(m["status"], "ONLINE")
            self.assertEqual(m["status"], "NOT_VERIFIED")
            self.assertFalse(m["verified"])

        # After confirmed runtime auth error, ModelRouter reports ERROR
        gemini._set_last_error(gemini.AUTH_FAILURE_MESSAGE)
        with patch.dict(os.environ, self._clean_env(), clear=True):
            snap_err = router.get_models_snapshot()
        gem_models = [m for m in snap_err if m["provider"] == "Google Gemini"]
        self.assertTrue(all(m["status"] == "ERROR" and not m["verified"] for m in gem_models))

    def test_12_missing_provider_health_info_handled_safely_by_model_router(self):
        sa_mod.IntegrationAdapter._instance = None
        self._write_cfg(None)
        with patch.dict(os.environ, self._clean_env(), clear=True):
            router = ModelRouter()
            snap = router.get_models_snapshot()
        gem_models = [m for m in snap if m["provider"] == "Google Gemini"]
        self.assertTrue(all(m["status"] == "UNAVAILABLE" and not m["credential_present"] for m in gem_models))
        local_models = [m for m in snap if m["provider"] != "Google Gemini"]
        self.assertTrue(all(m["status"] == "NOT_VERIFIED" and not m["verified"] for m in local_models))

    def test_13_provider_status_consistent_between_system_status_and_model_router(self):
        key = "mock-consistent-key-013"
        self._write_cfg({"gemini_api_key": key})
        body = {
            "error": {
                "code": 400,
                "message": "API key not valid.",
                "status": "INVALID_ARGUMENT",
                "details": [{"reason": "API_KEY_INVALID"}],
            }
        }
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(400, body), _mock_http_response(200, {})]):
            sys_status = self.adapter.get_system_status(probe=True, force=True)
            router = ModelRouter()
            router_snap = router.get_models_snapshot()

        gem_prov = self._get_provider(sys_status["providers"], "gemini")
        ollama_prov = self._get_provider(sys_status["providers"], "local-ollama")
        gem_models = [m for m in router_snap if m["provider"] == "Google Gemini"]
        ollama_models = [m for m in router_snap if m["provider"] == "Ollama"]

        self.assertEqual(gem_prov["status"], "ERROR")
        self.assertTrue(all(m["status"] == gem_prov["status"] and m["verified"] == gem_prov["verified"] for m in gem_models))
        self.assertEqual(ollama_prov["status"], "LIVE")
        self.assertTrue(all(m["status"] == ollama_prov["status"] and m["verified"] == ollama_prov["verified"] for m in ollama_models))

    def test_14_no_secret_or_raw_error_leaked_in_system_status_or_router(self):
        secret = "MOCK_SENSITIVE_TOKEN_SHOULD_NOT_LEAK_12345"
        self._write_cfg({"gemini_api_key": secret})
        body = {
            "error": {
                "code": 400,
                "message": f"API key not valid: {secret}",
                "status": "INVALID_ARGUMENT",
                "details": [{"reason": "API_KEY_INVALID"}],
            }
        }
        with patch.dict(os.environ, self._clean_env(), clear=True), \
             patch("requests.get", side_effect=[_mock_http_response(400, body), requests.ConnectionError("off")]):
            sys_status = self.adapter.get_system_status(probe=True, force=True)
            router_snap = ModelRouter().get_models_snapshot()

        self.assertNotIn(secret, json.dumps(sys_status))
        self.assertNotIn(secret, json.dumps(router_snap))

    def test_15_model_selection_and_probe_cache_upgrade_remain_intact(self):
        key = "mock-selection-key-015"
        self._write_cfg({"gemini_api_key": key})
        router = ModelRouter()
        self.assertEqual(router.select_model_for_task("coding", "multi_step"), "gemini-3.8-flash")
        self.assertEqual(router.select_model_for_task("vision", "single"), "gemini-2.5-flash")
        self.assertEqual(router.select_model_for_task("general", "single"), "gemini-3.8-flash")

        # Calling probe=False first caches NOT_VERIFIED, then probe=True must NOT return stale unprobed cache
        with patch.dict(os.environ, self._clean_env(), clear=True):
            p_unprobed = self._get_provider(self.adapter.probe_providers(probe=False, force=False))
            self.assertEqual(p_unprobed["status"], "NOT_VERIFIED")
            with patch("requests.get", side_effect=[_mock_http_response(200, {"models": []}), _mock_http_response(200, {})]):
                p_probed = self._get_provider(self.adapter.probe_providers(probe=True, force=False))
            self.assertEqual(p_probed["status"], "LIVE")
            self.assertTrue(p_probed["verified"])


if __name__ == "__main__":
    unittest.main()
