"""
tests/test_ssrf_proxy_and_device_agent.py — Real tests for:
1. SSRF Redirect/DNS-Rebinding Egress Proxy (`core/ssrf_proxy.py`)
2. Standalone Windows Device Agent Client (`device_agent/riya_device_agent.py`)
3. Device token rotation & revocation (`core/device_agent.py`)
"""
from __future__ import annotations

import http.server
import socket
import socketserver
import sys
import threading
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core.device_agent import DeviceAgentManager
from core.ssrf_proxy import SSRFEgressProxy, resolve_and_validate_host
from device_agent.riya_device_agent import LocalActionExecutor
from security.database import SecurityDatabase


# ── 1. SSRF Egress Proxy & Redirect-Time Isolation ───────────────────────────


class _SecretLocalHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"SECRET_INTERNAL_ENDPOINT"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def test_ssrf_proxy_blocks_direct_and_alternate_ips():
    for bad in (
        "127.0.0.1",
        "localhost",
        "2130706433",
        "0x7f000001",
        "0177.0.0.1",
        "127.1",
        "::1",
        "::ffff:127.0.0.1",
        "169.254.169.254",
        "metadata.google.internal",
        "10.0.0.5",
        "192.168.1.10",
        "172.16.0.1",
        "printer.local",
        "db.internal",
    ):
        ok, _reason, ip = resolve_and_validate_host(bad, 80, allow_localhost=False)
        assert ok is False and ip is None, f"Proxy MUST block {bad}"


def test_ssrf_proxy_blocks_dual_a_dns_rebinding_record():
    fake_infos = [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 80)),
    ]
    with patch("socket.getaddrinfo", return_value=fake_infos):
        ok, reason, ip = resolve_and_validate_host("rebind.attacker.example", 80, allow_localhost=False)
        assert ok is False
        assert ip is None
        assert "loopback" in reason.lower()


def test_ssrf_proxy_blocks_real_http_request_to_localhost():
    srv = socketserver.TCPServer(("127.0.0.1", 0), _SecretLocalHandler)
    local_port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    proxy = SSRFEgressProxy(allow_localhost=False)
    proxy_url = proxy.start()
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy_url}))
        with pytest.raises(urllib.error.HTTPError) as exc_info:
            opener.open(f"http://127.0.0.1:{local_port}/", timeout=5)
        assert exc_info.value.code == 403
        body = exc_info.value.read().decode("utf-8", errors="replace")
        assert "RIYA SSRF Proxy Blocked" in body
        assert "SECRET_INTERNAL_ENDPOINT" not in body
    finally:
        proxy.stop()
        srv.shutdown()
        srv.server_close()


def test_ssrf_proxy_allows_public_ip_resolution():
    fake_infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
    with patch("socket.getaddrinfo", return_value=fake_infos):
        ok, reason, ip = resolve_and_validate_host("example.com", 443, allow_localhost=False)
        assert ok is True
        assert reason == ""
        assert ip == "93.184.216.34"


# ── 2. Standalone Windows Device Agent Executor ──────────────────────────────


def test_device_agent_executor_allowlist_and_safety():
    ex = LocalActionExecutor()

    st = ex.execute({"request_id": "r1", "action": "system.status", "nonce": "na1"})
    assert st["ok"] is True
    assert st["status"] == "OK"
    assert "hostname" in st["result"]

    # Replay nonce rejected
    rep = ex.execute({"request_id": "r2", "action": "system.status", "nonce": "na1"})
    assert rep["ok"] is False
    assert rep["status"] == "REPLAY_BLOCKED"

    # Arbitrary shell/python/powershell blocked
    for bad in ("shell", "exec", "powershell", "python", "cmd", "self_modify"):
        r = ex.execute({"request_id": "r3", "action": bad, "approved": True})
        assert r["ok"] is False
        assert r["status"] == "BLOCKED"

    # Approval required for sensitive actions
    lock_no = ex.execute({"request_id": "r4", "action": "system.lock_screen", "approved": False})
    assert lock_no["ok"] is False
    assert lock_no["status"] == "APPROVAL_REQUIRED"

    # Shell injection in open_app blocked
    inj = ex.execute({"request_id": "r5", "action": "system.open_app", "approved": True, "params": {"app_name": "notepad & calc"}})
    assert inj["ok"] is False
    assert inj["status"] == "BLOCKED"

    # Non-image screenshot path blocked
    bad_img = ex.execute({"request_id": "r6", "action": "screenshot.open", "params": {"path": str(ROOT / "config" / "api_keys.json")}})
    assert bad_img["ok"] is False
    assert bad_img["status"] == "BLOCKED"


# ── 3. Device Token Rotation ─────────────────────────────────────────────────


def test_device_token_rotation_invalidates_old_token(tmp_path):
    db = SecurityDatabase(db_path=tmp_path / "rot_test.db")
    mgr = DeviceAgentManager(db_getter=lambda: db)
    dev = mgr.register_device(owner_user_id=7, device_name="Laptop-7")
    old_tok = dev["device_token"]
    mgr.connect_device(dev["device_id"], 7, lambda _e: None)

    # Wrong user cannot rotate
    ok_bad, _ = mgr.rotate_device_token(dev["device_id"], actor_user_id=8)
    assert ok_bad is False

    # Owner rotates -> old session dropped, old token invalid, new token valid
    ok, res = mgr.rotate_device_token(dev["device_id"], actor_user_id=7)
    assert ok is True
    new_tok = res["device_token"]
    assert new_tok != old_tok
    assert mgr.is_device_connected(dev["device_id"]) is False
    assert mgr.authenticate_device(dev["device_id"], old_tok) is None
    assert mgr.authenticate_device(dev["device_id"], new_tok) is not None
