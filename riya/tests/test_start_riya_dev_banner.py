"""Tests for start_riya.py local dev login banner and loopback helpers."""

from __future__ import annotations

import json
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import start_riya
from security import admin_auth


def test_is_loopback_host():
    assert start_riya._is_loopback_host("127.0.0.1") is True
    assert start_riya._is_loopback_host("localhost") is True
    assert start_riya._is_loopback_host("::1") is True
    assert start_riya._is_loopback_host("0.0.0.0") is False


def test_format_dev_login_banner_default_and_custom_password(monkeypatch):
    p_hash, salt = admin_auth.hash_password("BossSecure2026!")
    secret = "JBSWY3DPEHPK3PXP"
    fake_row = {
        "username": "boss",
        "role": "Admin",
        "password_hash": p_hash,
        "salt": salt,
        "totp_secret": secret,
        "totp_enabled": 1,
        "backup_codes_json": json.dumps(["CODE1111", "CODE2222"]),
    }

    class _FakeCursor:
        def fetchone(self):
            return fake_row

    class _FakeConn:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def execute(self, *a, **kw):
            return _FakeCursor()

    fake_auth = SimpleNamespace(db=SimpleNamespace(get_connection=lambda: _FakeConn()))
    monkeypatch.setattr(admin_auth, "get_admin_auth_service", lambda: fake_auth)

    banner = start_riya.format_dev_login_banner("http://localhost:3000/")
    assert "Username / ID     : boss" in banner
    assert "Password          : BossSecure2026!" in banner
    assert "2FA Code (TOTP)   :" in banner
    assert "(valid 30s)" in banner
    assert f"Authenticator Key : {secret}" in banner
    assert "Backup Code       : CODE1111 (single-use, 2 remaining)" in banner

    # Custom password must not claim BossSecure2026!
    c_hash, c_salt = admin_auth.hash_password("CustomPass!99")
    fake_row["password_hash"] = c_hash
    fake_row["salt"] = c_salt
    custom_banner = start_riya.format_dev_login_banner("http://localhost:3000/")
    assert "Password          : <custom password configured>" in custom_banner
    assert "BossSecure2026!" not in custom_banner


def test_is_port_open_checks_ipv6_loopback_fallback(monkeypatch):
    attempted: list[tuple[str, int]] = []

    class _DummySock:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def _fake_create_conn(addr, timeout=0.6):
        attempted.append(addr)
        if addr[0] == "::1":
            return _DummySock()
        raise OSError("IPv4 refused")

    monkeypatch.setattr(start_riya.socket, "create_connection", _fake_create_conn)
    assert start_riya._is_port_open("localhost", 3000) is True
    assert ("127.0.0.1", 3000) in attempted
    assert ("::1", 3000) in attempted


def test_next_full_totp_always_valid_30s():
    secret = "JBSWY3DPEHPK3PXP"
    # Simulate 23s into a 30s window (previously displayed "valid ~7s").
    t0 = 1_700_000_000
    t0 = (t0 // 30) * 30 + 23
    code, step, valid_seconds = start_riya._next_full_totp(secret, for_time=t0)
    assert valid_seconds == 30
    assert step == (t0 // 30) + 1
    # Accepted immediately and at the end of the full 30s lifetime.
    ok_now, matched_now = admin_auth.verify_totp_code(secret, code, for_time=t0)
    ok_end, matched_end = admin_auth.verify_totp_code(secret, code, for_time=t0 + 30)
    assert ok_now is True and matched_now == step
    assert ok_end is True and matched_end == step

    # Boundary alignment returns the exact current step with 30s validity.
    t_aligned = (t0 // 30) * 30
    code_a, step_a, valid_a = start_riya._next_full_totp(secret, for_time=t_aligned)
    assert valid_a == 30
    assert step_a == t_aligned // 30
    ok_a, _ = admin_auth.verify_totp_code(secret, code_a, for_time=t_aligned)
    assert ok_a is True

    # If the loop wakes up 1s early on a boundary, last_step prevents repeating the same code.
    code_next, step_next, valid_next = start_riya._next_full_totp(
        secret, for_time=t_aligned + 30, last_step=step_a + 1
    )
    assert valid_next == 30
    assert step_next == (t_aligned + 30) // 30 + 1
    ok_next, _ = admin_auth.verify_totp_code(secret, code_next, for_time=t_aligned + 30)
    assert ok_next is True


def test_totp_refresh_loop_auto_generates_codes(monkeypatch, capsys):
    secret = "JBSWY3DPEHPK3PXP"
    fake_user = {
        "username": "boss",
        "totp_enabled": 1,
        "totp_secret": secret,
    }
    monkeypatch.setattr(start_riya, "_get_dev_login_user", lambda: fake_user)

    times = iter([
        (1_700_000_010 // 30) * 30 + 23,
        (1_700_000_010 // 30 + 1) * 30 + 23,
    ])
    monkeypatch.setattr(start_riya.time, "time", lambda: next(times))

    stop_event = threading.Event()
    calls = {"n": 0}

    def _fake_wait(_timeout):
        calls["n"] += 1
        return calls["n"] > 2

    monkeypatch.setattr(stop_event, "wait", _fake_wait)
    initial_step = 1_700_000_010 // 30
    start_riya._print_totp_refresh_loop(stop_event, initial_step=initial_step, interval_seconds=30)

    out_lines = [line for line in capsys.readouterr().out.splitlines() if "2FA Code (TOTP)" in line]
    assert len(out_lines) == 2
    assert all("(valid 30s)" in line for line in out_lines)
    # Two consecutive expired windows must generate two distinct codes.
    code_1 = out_lines[0].split(":")[1].strip().split()[0]
    code_2 = out_lines[1].split(":")[1].strip().split()[0]
    assert code_1 != code_2
