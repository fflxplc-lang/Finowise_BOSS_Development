"""
tests/test_playwright_mcp_integration.py — Real End-to-End & Security Tests for Official @playwright/mcp.

Spins up real `@playwright/mcp@0.0.88` stdio processes with headless Chromium
and a local ephemeral HTTP test page to prove navigation, snapshots, form filling,
clicking, screenshots, downloads, restart/reconnect, and strict 2-user isolation.
"""
from __future__ import annotations

import functools
import http.server
import re
import shutil
import socketserver
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from actions.playwright_mcp_tool import (
    playwright_mcp,
    validate_browser_file_path,
    validate_browser_url,
)
from core.mcp_client import (
    PLAYWRIGHT_MCP_ID,
    PLAYWRIGHT_MCP_VERSION,
    close_playwright_mcp_client,
    get_playwright_mcp_client,
    get_playwright_mcp_summary,
    get_playwright_user_dirs,
    is_playwright_mcp_installed,
    list_mcp_servers,
    register_mcp_server,
)
from core.permission_manager import Decision, PermissionManager

_TEST_HTML = """<!doctype html>
<html><head><title>RIYA Playwright Test</title></head>
<body>
  <h1>RIYA Browser Test Page</h1>
  <form id="f" onsubmit="event.preventDefault(); const v=document.getElementById('name').value; localStorage.setItem('riya_user_val', v); document.cookie='riya_cookie='+encodeURIComponent(v)+'; path=/'; document.getElementById('out').textContent='SUBMITTED:' + v;">
    <label for="name">Name</label>
    <input id="name" name="name" type="text" placeholder="Enter name" />
    <button id="submitBtn" type="submit">Submit Form</button>
  </form>
  <div id="out">IDLE</div>
  <a id="dl" href="/sample.txt" download="sample.txt">Download Sample</a>
  <script>
    const cur = localStorage.getItem('riya_user_val') || 'EMPTY';
    const ck = document.cookie || 'NO_COOKIE';
    document.write('<div id="state">LS=' + cur + '|CK=' + ck + '</div>');
  </script>
</body></html>
"""


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/sample.txt"):
            body = b"RIYA_PLAYWRIGHT_DOWNLOAD_OK\n"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Disposition", 'attachment; filename="sample.txt"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        body = _TEST_HTML.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        pass


@pytest.fixture(scope="module")
def local_test_server():
    httpd = socketserver.TCPServer(("127.0.0.1", 0), _QuietHandler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.fixture(scope="module", autouse=True)
def cleanup_test_profiles():
    yield
    for uid in (9001, 9002):
        close_playwright_mcp_client(uid)
        prof, art = get_playwright_user_dirs(uid)
        shutil.rmtree(prof, ignore_errors=True)
        shutil.rmtree(art, ignore_errors=True)


def _extract_ref(snapshot_text: str, needle: str) -> str | None:
    """Extract Playwright snapshot element ref (e.g. 'e5') from a matching line."""
    for line in snapshot_text.splitlines():
        if needle.lower() in line.lower():
            m = re.search(r"\[ref=([a-zA-Z0-9]+)\]", line)
            if m:
                return m.group(1)
    return None


def test_01_registry_and_no_duplicate_registration():
    assert is_playwright_mcp_installed(), "@playwright/mcp@0.0.88 must be installed in mcp/playwright/"
    servers = list_mcp_servers()
    ids = [s["id"] for s in servers]
    assert PLAYWRIGHT_MCP_ID in ids
    assert "indian-market-mcp" in ids
    # Duplicate registration must not create duplicate entries
    register_mcp_server(PLAYWRIGHT_MCP_ID, {"transport": "stdio", "package": "dup"})
    assert [s["id"] for s in list_mcp_servers()].count(PLAYWRIGHT_MCP_ID) == 1


def test_02_ssrf_and_destination_policy_blocks_dangerous_urls():
    for bad in (
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<h1>x</h1>",
        "chrome://settings",
        "http://localhost:8000/",
        "http://127.0.0.1:8000/",
        "http://169.254.169.254/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://10.0.0.1/admin",
        "http://192.168.1.1/",
        "http://172.16.0.5/",
    ):
        ok, _reason = validate_browser_url(bad, allow_localhost=False)
        assert not ok, f"Should have blocked URL: {bad}"
    ok_pub, _ = validate_browser_url("https://example.com/", allow_localhost=False)
    assert ok_pub is True


def test_03_file_path_confinement_and_permission_gates():
    ok, _reason, _p = validate_browser_file_path("../../etc/passwd", owner_user_id=9001)
    assert not ok
    ok2, _reason2, _p2 = validate_browser_file_path(str(ROOT / "config" / "api_keys.json"), owner_user_id=9001)
    assert not ok2
    ok3, _reason3, resolved = validate_browser_file_path("shot_ok.png", owner_user_id=9001)
    assert ok3 and resolved is not None and "u_9001" in str(resolved)

    pm = PermissionManager()
    assert pm.assess("playwright_mcp", {"action": "status"}).decision == Decision.AUTO
    assert pm.assess("playwright_mcp", {"action": "call_tool", "tool_name": "browser_snapshot"}).decision == Decision.AUTO
    assert pm.assess("playwright_mcp", {"action": "call_tool", "tool_name": "browser_evaluate", "arguments": {"function": "1+1"}}).decision == Decision.APPROVE
    assert pm.assess("playwright_mcp", {"action": "call_tool", "tool_name": "browser_file_upload", "arguments": {"paths": ["a.txt"]}}).decision == Decision.APPROVE
    assert pm.assess("playwright_mcp", {"action": "disconnect"}).decision == Decision.APPROVE
    assert pm.assess("playwright_mcp", {"action": "call_tool", "tool_name": "browser_click", "arguments": {"element": "Place order & checkout"}}).decision == Decision.APPROVE


def test_04_multi_user_mode_requires_verified_owner_id(monkeypatch):
    monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
    out = playwright_mcp({"action": "status"})
    assert "denied" in out.lower()


def test_05_real_playwright_mcp_full_workflow_and_isolation(local_test_server, monkeypatch):
    # Allow loopback ONLY for this isolated ephemeral local HTTP test page.
    monkeypatch.setenv("RIYA_PLAYWRIGHT_ALLOW_LOCALHOST", "true")
    monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
    monkeypatch.setenv("RIYA_PLAYWRIGHT_HEADLESS", "true")

    # 1. Start & connect User A (9001)
    client_a = get_playwright_mcp_client(owner_user_id=9001)
    assert client_a.connect(timeout_s=45.0), f"Connect failed: {client_a.status().get('last_error')}"
    tools = client_a.list_tools(refresh=True)
    tool_names = {t["name"] for t in tools}
    assert len(tools) >= 15
    assert {"browser_navigate", "browser_snapshot", "browser_click", "browser_take_screenshot"}.issubset(tool_names)

    # 2. Verify unknown tool rejected dynamically
    unk = playwright_mcp({"action": "call_tool", "tool_name": "nonexistent_evil_tool", "_verified_owner_user_id": 9001})
    assert "not discovered" in unk.lower()

    # 3. Verify browser_evaluate requires explicit approval & browser_run_code_unsafe is blocked
    ev_blk = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_evaluate",
        "arguments": {"function": "() => 1"}, "_verified_owner_user_id": 9001,
    })
    assert "approval required" in ev_blk.lower()
    rc_blk = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_run_code_unsafe",
        "arguments": {"code": "async (page) => 1"}, "_verified_owner_user_id": 9001,
    })
    assert "blocked" in rc_blk.lower()

    # 4. Navigate to local test site & capture snapshot (verifies untrusted framing)
    nav = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_navigate",
        "arguments": {"url": local_test_server}, "_verified_owner_user_id": 9001,
    })
    assert "[UNTRUSTED_WEB_CONTENT" in nav
    assert "RIYA Playwright Test" in nav
    print(f"\n[PlaywrightMCP] Discovered {len(tools)} tools: {sorted(tool_names)}")

    snap = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_snapshot",
        "_verified_owner_user_id": 9001,
    })
    assert "[UNTRUSTED_WEB_CONTENT" in snap
    input_ref = _extract_ref(snap, "textbox")
    btn_ref = _extract_ref(snap, "Submit Form")
    dl_ref = _extract_ref(snap, "Download Sample")
    assert input_ref and btn_ref, f"Missing refs in snapshot:\n{snap}"

    # 5. Type into form & click submit (using @playwright/mcp@0.0.88 exact `target` schema), then verify snapshot
    type_res = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_type",
        "arguments": {"element": "Name textbox", "target": input_ref, "text": "ALICE_ISOLATED_9001"},
        "_verified_owner_user_id": 9001,
    })
    assert "failed" not in type_res.lower() and "invalid arguments" not in type_res.lower(), type_res

    click_res = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_click",
        "arguments": {"element": "Submit Form button", "target": btn_ref},
        "_verified_owner_user_id": 9001,
    })
    assert "failed" not in click_res.lower() and "invalid arguments" not in click_res.lower(), click_res
    snap_after = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_snapshot", "_verified_owner_user_id": 9001,
    })
    assert "SUBMITTED:ALICE_ISOLATED_9001" in snap_after, f"Form submit not reflected:\n{snap_after}"

    # 6. Capture screenshot into approved per-user artifacts directory (`scale` required by @playwright/mcp@0.0.88)
    shot_res = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_take_screenshot",
        "arguments": {"filename": "test_shot.png", "scale": "css"},
        "_verified_owner_user_id": 9001,
    })
    _, art_a = get_playwright_user_dirs(9001)
    assert (art_a / "test_shot.png").is_file(), f"Screenshot not saved! out={shot_res}"

    # 7. Download sample file into approved per-user artifacts directory (if link ref found)
    if dl_ref:
        playwright_mcp({
            "action": "call_tool", "tool_name": "browser_click",
            "arguments": {"element": "Download Sample link", "target": dl_ref},
            "_verified_owner_user_id": 9001,
        })
        time.sleep(1.0)
        dl_files = list(art_a.glob("*sample*"))
        assert dl_files, f"Expected sample.txt download in {art_a}, found: {list(art_a.iterdir())}"

    # 8. Reject unauthorized screenshot path
    bad_shot = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_take_screenshot",
        "arguments": {"filename": "../../evil_shot.png", "scale": "css"},
        "_verified_owner_user_id": 9001,
    })
    assert "blocked" in bad_shot.lower()

    # 9. Multi-user isolation: User B (9002) MUST NOT see User A's cookie or localStorage
    client_b = get_playwright_mcp_client(owner_user_id=9002)
    assert client_b is not client_a
    assert client_b.connect(timeout_s=45.0), f"User B connect failed: {client_b.status().get('last_error')}"
    playwright_mcp({
        "action": "call_tool", "tool_name": "browser_navigate",
        "arguments": {"url": local_test_server}, "_verified_owner_user_id": 9002,
    })
    snap_b = playwright_mcp({
        "action": "call_tool", "tool_name": "browser_snapshot", "_verified_owner_user_id": 9002,
    })
    assert "ALICE_ISOLATED_9001" not in snap_b, "CRITICAL: User A's cookie/storage leaked to User B!"
    assert "LS=EMPTY" in snap_b, f"Expected empty storage for User B:\n{snap_b}"
    # User B's artifacts dir must NOT contain User A's screenshot/download
    _, art_b = get_playwright_user_dirs(9002)
    assert not (art_b / "test_shot.png").exists()

    # 10. Restart & reconnect User A (and verify User A's persistent state stayed isolated)
    assert close_playwright_mcp_client(9001) is True
    client_a2 = get_playwright_mcp_client(owner_user_id=9001)
    assert client_a2.connect(timeout_s=45.0), f"Reconnect failed: {client_a2.status().get('last_error')}"
    summary = get_playwright_mcp_summary(owner_user_id=9001)
    assert summary["connected_to_riya"] is True
    assert summary["package"] == f"@playwright/mcp@{PLAYWRIGHT_MCP_VERSION}"
    assert summary["tool_count"] >= 15
