"""
tests/test_multi_user_production.py — Security, Isolation, Concurrency & Dependency Tests
for RIYA Multi-User Production Readiness Implementation.
"""
from __future__ import annotations

import io
import os
import shutil
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from actions import background_music as bg_music
from actions import browser_control as bc_mod
from actions import file_processor as fp_mod
from actions import open_app as open_app_mod
from actions import playwright_mcp_tool as pw_tool
from actions import self_modifier as sm_mod
from actions import youtube_video as yt_mod
from core.device_agent import DeviceAgentManager
from core.permission_manager import Decision, PermissionManager
from core.runtime_deps import check_runtime_dependencies
from memory import memory_manager as mm_mod
from security.database import SecurityDatabase


# ── A. Secure Local Device Agent ─────────────────────────────────────────────


@pytest.fixture()
def temp_device_mgr(tmp_path):
    db = SecurityDatabase(db_path=tmp_path / "sec_dev_test.db")
    return DeviceAgentManager(db_getter=lambda: db)


class TestLocalDeviceAgent:
    def test_register_auth_connect_and_dispatch(self, temp_device_mgr):
        dev = temp_device_mgr.register_device(owner_user_id=10, device_name="Alice-PC", platform="windows")
        assert dev["device_id"].startswith("dev_")
        assert dev["device_token"]  # one-time secret returned once

        # Wrong token rejected
        assert temp_device_mgr.authenticate_device(dev["device_id"], "wrong-token") is None
        # Valid token accepted
        authed = temp_device_mgr.authenticate_device(dev["device_id"], dev["device_token"])
        assert authed is not None and authed["owner_user_id"] == 10

        # Listing never exposes token hash
        listed = temp_device_mgr.list_devices(owner_user_id=10)
        assert len(listed) == 1
        assert "device_token_hash" not in listed[0]
        assert "device_token" not in listed[0]

        # Disconnected device fails honestly (NEVER executes on server)
        off = temp_device_mgr.dispatch_device_action(10, dev["device_id"], "media.play", {"query": "test"})
        assert off["ok"] is False
        assert off["status"] == "DEVICE_DISCONNECTED"

        # Connect and dispatch safely
        delivered = []
        temp_device_mgr.connect_device(dev["device_id"], 10, delivered.append)
        res = temp_device_mgr.dispatch_device_action(10, dev["device_id"], "media.play", {"query": "lofi"}, nonce="n1")
        assert res["ok"] is True
        assert res["executed_on_server"] is False
        assert len(delivered) == 1

        # Replay nonce blocked
        rep = temp_device_mgr.dispatch_device_action(10, dev["device_id"], "media.play", {"query": "lofi"}, nonce="n1")
        assert rep["ok"] is False
        assert rep["status"] == "REPLAY_BLOCKED"

    def test_cross_user_ownership_mismatch_and_revoke(self, temp_device_mgr):
        dev_a = temp_device_mgr.register_device(10, "Alice-PC")
        delivered = []
        temp_device_mgr.connect_device(dev_a["device_id"], 10, delivered.append)

        # User B (20) cannot dispatch to User A's device
        res = temp_device_mgr.dispatch_device_action(20, dev_a["device_id"], "media.play", {})
        assert res["ok"] is False
        assert res["status"] == "FORBIDDEN"
        assert delivered == []

        # User B cannot revoke User A's device
        ok, _msg = temp_device_mgr.revoke_device(dev_a["device_id"], actor_user_id=20)
        assert ok is False

        # Owner revokes device -> disconnects immediately & rejects future dispatch/auth
        ok, _msg = temp_device_mgr.revoke_device(dev_a["device_id"], actor_user_id=10)
        assert ok is True
        assert temp_device_mgr.authenticate_device(dev_a["device_id"], dev_a["device_token"]) is None
        res_after = temp_device_mgr.dispatch_device_action(10, dev_a["device_id"], "media.play", {})
        assert res_after["ok"] is False
        assert res_after["status"] == "REVOKED"

    def test_approval_required_and_forbidden_shell_blocked(self, temp_device_mgr):
        dev = temp_device_mgr.register_device(10, "Alice-PC")
        temp_device_mgr.connect_device(dev["device_id"], 10, lambda _e: None)

        # Sensitive action without approval rejected
        unapp = temp_device_mgr.dispatch_device_action(10, dev["device_id"], "system.lock_screen", approved=False)
        assert unapp["ok"] is False
        assert unapp["status"] == "APPROVAL_REQUIRED"

        # Sensitive action WITH approval succeeds
        app = temp_device_mgr.dispatch_device_action(10, dev["device_id"], "system.lock_screen", approved=True)
        assert app["ok"] is True

        # Arbitrary shell / exec / powershell blocked unconditionally
        for bad in ("shell", "exec", "powershell", "python", "self_modify", "cmd.run"):
            blk = temp_device_mgr.dispatch_device_action(10, dev["device_id"], bad, approved=True)
            assert blk["ok"] is False
            assert blk["status"] == "BLOCKED"


# ── B. Background Music Multi-User Session Isolation ─────────────────────────


class TestMusicMultiUserIsolation:
    def teardown_method(self):
        bg_music.stop_user_music_sessions(501)
        bg_music.stop_user_music_sessions(502)

    def test_independent_user_music_sessions_and_pause(self):
        s1 = bg_music.get_music_session(501, "dev_a")
        s2 = bg_music.get_music_session(502, "dev_b")
        assert s1 is not s2

        # Volume & loop independent
        bg_music.play_background_music({"action": "volume", "volume": 35, "_verified_owner_user_id": 501, "device_id": "dev_a"})
        bg_music.play_background_music({"action": "volume", "volume": 80, "_verified_owner_user_id": 502, "device_id": "dev_b"})
        bg_music.play_background_music({"action": "loop", "loop": True, "_verified_owner_user_id": 501, "device_id": "dev_a"})
        assert s1.volume == 35 and s1.loop is True
        assert s2.volume == 80 and s2.loop is False

        # Pausing / stopping User A does not affect User B
        fake_proc_b = SimpleNamespace(pid=99999, poll=lambda: None)
        with s2.lock:
            s2.process = fake_proc_b
            s2.is_playing = True
            s2.current_title = "User B Song"
        bg_music.play_background_music({"action": "pause", "_verified_owner_user_id": 501, "device_id": "dev_a"})
        assert s1.paused is True
        assert s2.is_playing is True and s2.current_title == "User B Song"

        # Logout cleanup for User A leaves User B intact
        bg_music.stop_user_music_sessions(501)
        assert s2.is_playing is True
        with s2.lock:
            s2.process = None
            s2.is_playing = False

    def test_multi_user_web_mode_never_plays_on_server(self, monkeypatch):
        monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
        out = bg_music.play_background_music({
            "action": "play",
            "query": "lofi",
            "_verified_owner_user_id": 501,
            "_client_mode": "web",
        })
        assert "CLIENT_PLAYBACK_REQUIRED" in out


# ── C. Video Session Isolation & Controls Routing ────────────────────────────


class TestVideoMultiUserIsolation:
    def teardown_method(self):
        yt_mod.stop_user_video_sessions(601)
        yt_mod.stop_user_video_sessions(602)

    def test_foreground_pause_controls_video_not_ffplay(self):
        yt_mod._set_video_session(601, "foreground", "playing", "https://www.youtube.com/watch?v=abc123")
        with patch.object(bg_music, "play_background_music") as mock_bg, \
             patch.object(bc_mod, "browser_control", return_value="Pressed k"):
            out = yt_mod.youtube_video({"action": "pause", "_verified_owner_user_id": 601})
            assert "[STATUS: PAUSED]" in out
            mock_bg.assert_not_called()
            assert yt_mod.get_video_session(601)["state"] == "paused"
            assert yt_mod.get_video_session(602)["state"] == "stopped"

    def test_multi_user_web_mode_returns_client_playback(self, monkeypatch):
        monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
        with patch.object(yt_mod, "_scrape_first_video_url", return_value="https://www.youtube.com/watch?v=xyz"):
            out = yt_mod.youtube_video({
                "action": "play",
                "query": "demo video",
                "_verified_owner_user_id": 601,
                "_client_mode": "web",
            })
            assert "CLIENT_PLAYBACK_REQUIRED" in out
            assert "https://www.youtube.com/watch?v=xyz" in out


# ── D. Browser Owner Context, SSRF Alternate IPs & Audit Logging ─────────────


class TestBrowserSecurityAndSSRF:
    def test_alternate_ip_ssrf_blocked(self, monkeypatch):
        monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
        for bad in (
            "http://2130706433:8000/",
            "http://0x7f000001:8000/",
            "http://0177.0.0.1:8000/",
            "http://127.1:8000/",
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/",
            "file:///etc/passwd",
        ):
            ok, _reason = pw_tool.validate_browser_url(bad, allow_localhost=False)
            assert not ok, f"Should have blocked SSRF URL: {bad}"

    def test_browser_control_requires_owner_in_multi_user_mode(self, monkeypatch):
        monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
        out = bc_mod.browser_control({"action": "open", "url": "https://example.com"})
        assert "denied" in out.lower()

    def test_browser_registry_close_one_and_list_scoped(self):
        reg = bc_mod._SessionRegistry()
        fake_a = SimpleNamespace(connection_mode="persistent_profile", close=MagicMock())
        fake_b = SimpleNamespace(connection_mode="persistent_profile", close=MagicMock())
        reg._sessions["u1:chrome"] = fake_a
        reg._sessions["u2:chrome"] = fake_b
        assert "u1:chrome" in reg.list_sessions(owner_user_id=1)
        assert "u2:chrome" not in reg.list_sessions(owner_user_id=1)
        reg.close_one("chrome", owner_user_id=1)
        fake_a.close.assert_called_once()
        fake_b.close.assert_not_called()
        assert reg.has("chrome", owner_user_id=2) is True
        assert reg.has("chrome", owner_user_id=1) is False

    def test_playwright_audit_log_writes_to_logger(self):
        with patch("core.audit_logger.log_event") as mock_log:
            pw_tool._log_audit("test_op", 77, "ok", decision="OK")
            mock_log.assert_called_once()


# ── E. P0 Hardening: self_modifier, open_app, PermissionManager, memory ──────


class TestHardeningAndDependencies:
    def test_permission_manager_elevated_host_tools(self):
        pm = PermissionManager()
        assert pm.assess("desktop_control", {"action": "run"}).decision == Decision.APPROVE
        assert pm.assess("open_app", {"app_name": "notepad"}).decision == Decision.APPROVE

    def test_open_app_blocks_shell_injection(self):
        assert open_app_mod._launch_windows("notepad.exe & calc.exe") is False
        assert open_app_mod._launch_windows("cmd; whoami") is False

    def test_self_modifier_protects_security_files_and_blocks_run_code(self, monkeypatch):
        assert sm_mod._is_protected_relpath("security/admin_auth.py") is True
        assert sm_mod._is_protected_relpath("core/permission_manager.py") is True
        assert sm_mod._is_protected_relpath("core/device_agent.py") is True
        assert sm_mod._is_protected_relpath("dashboard/integration/api_router.py") is True
        monkeypatch.setenv("RIYA_ALLOW_PYTHON_EXEC", "false")
        res = sm_mod.self_modify({"action": "run_code", "code": "print(123)"})
        assert "disabled" in res.lower()

    def test_delete_memory_entry_refuses_unscoped_delete(self):
        with pytest.raises(ValueError, match="owner_user_id"):
            mm_mod.delete_memory_entry("notes", "secret_key", owner_user_id=None)

    def test_file_processor_blocks_cross_user_path(self, tmp_path, monkeypatch):
        monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
        u2_dir = ROOT / "memory" / "uploads" / "u_9998"
        u2_dir.mkdir(parents=True, exist_ok=True)
        secret_file = u2_dir / "private_note.txt"
        secret_file.write_text("USER_9998_SECRET", encoding="utf-8")
        try:
            out = fp_mod.file_processor({
                "file_path": str(secret_file),
                "_verified_owner_user_id": 9997,
                "_is_admin": False,
            })
            assert "access denied" in out.lower()
        finally:
            shutil.rmtree(u2_dir, ignore_errors=True)

    def test_runtime_dependencies_honest_report(self):
        rep = check_runtime_dependencies()
        assert rep["status"] in ("LIVE", "DEGRADED")
        names = {d["name"] for d in rep["dependencies"]}
        assert {"python", "node", "@playwright/mcp", "chromium", "ffmpeg", "ffplay", "yt-dlp"}.issubset(names)
