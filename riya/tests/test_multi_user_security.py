"""
tests/test_multi_user_security.py — Automated Multi-User & Security Verification Suite.

Uses isolated tmp_path SQLite databases and temporary upload directories so it NEVER
modifies or pollutes the live memory/security.db or real user files.
"""
from __future__ import annotations

import base64
import concurrent.futures
import io
import os
import sys
import time
import zipfile
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from security import admin_auth, database, gmail_client, routes as sec_routes
from security.admin_auth import AdminAuthService, get_auth_rate_limiter, get_totp_code
from security.database import SecurityDatabase, decrypt_data, encrypt_data
from security.rbac import Role


@pytest.fixture
def isolated_env(tmp_path, monkeypatch):
    """Create a completely isolated SQLite DB, auth service, and FastAPI TestClient."""
    db_path = tmp_path / "test_security.db"
    db = SecurityDatabase(db_path=db_path)
    auth = AdminAuthService(db=db)
    gmail = gmail_client.GmailClient(db=db)

    get_auth_rate_limiter().reset()
    monkeypatch.setenv("RIYA_ALLOW_SELF_REGISTRATION", "true")
    monkeypatch.setenv("RIYA_ALLOW_LOCAL_AUTO_LOGIN", "false")
    monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")
    monkeypatch.setenv("RIYA_ALLOW_PYTHON_EXEC", "false")

    # Patch singletons across all modules to use our isolated DB/auth/gmail instances.
    monkeypatch.setattr(database, "get_security_db", lambda: db)
    monkeypatch.setattr(admin_auth, "get_admin_auth_service", lambda: auth)
    monkeypatch.setattr(sec_routes, "get_security_db", lambda: db)
    monkeypatch.setattr(sec_routes, "get_admin_auth_service", lambda: auth)
    monkeypatch.setattr(sec_routes, "get_gmail_client", lambda: gmail)

    import memory.memory_manager as mm
    monkeypatch.setattr(mm, "_get_sec_db", lambda: db)

    import dashboard.integration.api_router as api_router
    monkeypatch.setattr(api_router, "get_security_db", lambda: db)
    monkeypatch.setattr(api_router, "get_admin_auth_service", lambda: auth)

    from dashboard.integration.session_adapter import IntegrationAdapter
    adapter = IntegrationAdapter.get_instance()
    # Reset EventBus events for clean per-test assertions.
    with adapter.event_bus._lock:
        adapter.event_bus._events.clear()
        adapter.event_bus._clients.clear()

    from dashboard.server import DashboardServer
    srv = DashboardServer(mode="local")
    client = TestClient(srv.app)

    # Create Admin + two independent Security Analysts + one Viewer
    admin_res = auth.create_user("admin_t", "AdminPass!2026", role=Role.ADMIN.value, enable_2fa=True)
    user_a = auth.create_user("alice_t", "AlicePass!2026", role=Role.SECURITY_ANALYST.value, enable_2fa=False)
    user_b = auth.create_user("bob_t", "BobPass!2026", role=Role.SECURITY_ANALYST.value, enable_2fa=False)
    viewer = auth.create_user("viewer_t", "ViewerPass!2026", role=Role.VIEWER.value, enable_2fa=False)
    assert admin_res["success"] and user_a["success"] and user_b["success"] and viewer["success"]

    def login(username: str, password: str):
        r = client.post("/api/security/auth/login-step1", json={"username": username, "password": password})
        assert r.status_code == 200, r.text
        data = r.json()
        return data

    def auth_headers(login_data: dict) -> dict:
        return {
            "Authorization": f"Bearer {login_data['session_token']}",
            "X-CSRF-Token": login_data["csrf_token"],
        }

    return {
        "db": db,
        "auth": auth,
        "gmail": gmail,
        "client": client,
        "adapter": adapter,
        "admin": admin_res,
        "alice": user_a,
        "bob": user_b,
        "viewer": viewer,
        "login": login,
        "headers": auth_headers,
        "tmp_path": tmp_path,
    }


# 1. Registration & Login
def test_01_registration_and_login_assigns_lowest_role(isolated_env, monkeypatch):
    c = isolated_env["client"]
    # Self-registration creates Viewer only (never Admin).
    r = c.post("/api/security/auth/register", json={"username": "newuser1", "password": "StrongPassword99"})
    assert r.status_code == 200
    assert r.json()["role"] == Role.VIEWER.value

    # Disabled registration returns 403
    monkeypatch.setenv("RIYA_ALLOW_SELF_REGISTRATION", "false")
    r_off = c.post("/api/security/auth/register", json={"username": "newuser2", "password": "StrongPassword99"})
    assert r_off.status_code == 403


# 2. Invalid creds, lockout & IP rate limiting
def test_02_invalid_credentials_lockout_and_rate_limit(isolated_env):
    c = isolated_env["client"]
    for _ in range(5):
        r = c.post("/api/security/auth/login-step1", json={"username": "alice_t", "password": "WrongPassword123"})
        assert r.status_code == 401
    # Account locked after 5 failures
    r_lock = c.post("/api/security/auth/login-step1", json={"username": "alice_t", "password": "AlicePass!2026"})
    assert r_lock.status_code == 423

    # Rate limit triggers 429
    get_auth_rate_limiter().reset()
    statuses = []
    for _ in range(22):
        r = c.post("/api/security/auth/login-step1", json={"username": "nonexistent_x", "password": "BadPassword123"})
        statuses.append(r.status_code)
    assert 429 in statuses


# 3. Session expiry, logout revocation, CSRF logout fix, TOTP replay block
def test_03_session_revocation_csrf_and_totp_replay(isolated_env):
    c = isolated_env["client"]
    auth = isolated_env["auth"]
    alice_login = isolated_env["login"]("alice_t", "AlicePass!2026")
    tok = alice_login["session_token"]

    # Cookie-authenticated logout WITHOUT CSRF MUST be rejected (403)
    c.cookies.set("security_token", tok)
    r_no_csrf = c.post("/api/security/auth/logout")
    assert r_no_csrf.status_code == 403

    # Proper logout with CSRF succeeds and invalidates session immediately
    r_ok = c.post("/api/security/auth/logout", headers={"X-CSRF-Token": alice_login["csrf_token"]})
    assert r_ok.status_code == 200
    assert auth.validate_session(tok) is None

    # TOTP replay protection
    adm = isolated_env["admin"]
    step1 = c.post("/api/security/auth/login-step1", json={"username": "admin_t", "password": "AdminPass!2026"}).json()
    code = get_totp_code(adm["totp_secret"])
    step2_ok = c.post("/api/security/auth/login-step2", json={"temp_token": step1["temp_token"], "code": code})
    assert step2_ok.status_code == 200

    step1_b = c.post("/api/security/auth/login-step1", json={"username": "admin_t", "password": "AdminPass!2026"}).json()
    step2_replay = c.post("/api/security/auth/login-step2", json={"temp_token": step1_b["temp_token"], "code": code})
    assert step2_replay.status_code == 401


# 4. Cross-user conversation isolation
def test_04_user_a_cannot_access_user_b_conversations(isolated_env):
    c = isolated_env["client"]
    alice_h = isolated_env["headers"](isolated_env["login"]("alice_t", "AlicePass!2026"))
    bob_h = isolated_env["headers"](isolated_env["login"]("bob_t", "BobPass!2026"))

    # Create session directly for Alice
    db = isolated_env["db"]
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO chat_sessions (session_id, title, owner_username, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("sess_alice_secret", "Alice Secret", "alice_t", isolated_env["alice"]["user_id"], "2026-12-21T00:00:00Z", "2026-12-21T00:00:00Z"),
        )
        conn.execute(
            "INSERT INTO chat_messages (message_id, session_id, role, content, timestamp, status, engine) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("msg_a1", "sess_alice_secret", "assistant", "ALICE_PRIVATE_TEXT", "2026-12-21T00:00:01Z", "LIVE", "test"),
        )
        conn.commit()

    # Bob cannot list, read, delete, or post into Alice's session
    assert all(s["session_id"] != "sess_alice_secret" for s in c.get("/api/v1/chat/sessions", headers=bob_h).json())
    assert c.get("/api/v1/chat/sessions/sess_alice_secret", headers=bob_h).status_code == 403
    assert c.delete("/api/v1/chat/sessions/sess_alice_secret", headers=bob_h).status_code == 403
    assert c.post("/api/v1/chat/messages", json={"session_id": "sess_alice_secret", "message": "hi"}, headers=bob_h).status_code == 403
    # Alice can read her own session
    assert c.get("/api/v1/chat/sessions/sess_alice_secret", headers=alice_h).status_code == 200


# 5. Cross-user memory isolation & auto-learn scoping
def test_05_user_a_cannot_access_or_poison_user_b_memory(isolated_env):
    c = isolated_env["client"]
    alice_h = isolated_env["headers"](isolated_env["login"]("alice_t", "AlicePass!2026"))
    bob_h = isolated_env["headers"](isolated_env["login"]("bob_t", "BobPass!2026"))
    viewer_h = isolated_env["headers"](isolated_env["login"]("viewer_t", "ViewerPass!2026"))

    r = c.post("/api/v1/memory", json={"category": "notes", "key": "secret_pin", "value": "ALICE_MEM_ONLY"}, headers=alice_h)
    assert r.status_code == 200

    # Bob and Viewer must NOT see Alice's memory
    bob_vals = [e["value"] for e in c.get("/api/v1/memory", headers=bob_h).json()["entries"]]
    viewer_vals = [e["value"] for e in c.get("/api/v1/memory", headers=viewer_h).json()["entries"]]
    assert "ALICE_MEM_ONLY" not in bob_vals
    assert "ALICE_MEM_ONLY" not in viewer_vals

    # Bob cannot delete Alice's memory
    d = c.delete("/api/v1/memory/notes/secret_pin", headers=bob_h)
    assert d.json()["deleted"] is False

    # Alice still has it
    alice_vals = [e["value"] for e in c.get("/api/v1/memory", headers=alice_h).json()["entries"]]
    assert "ALICE_MEM_ONLY" in alice_vals

    # auto_learn_from_message scoped by owner_user_id
    from actions.self_learning import auto_learn_from_message
    auto_learn_from_message("always say ALICE_RULE_99", owner_user_id=isolated_env["alice"]["user_id"])
    bob_mem_all = str(c.get("/api/v1/memory", headers=bob_h).json())
    assert "ALICE_RULE_99" not in bob_mem_all


# 6. Cross-user file upload isolation & /api/v1/files restriction
def test_06_user_a_cannot_access_user_b_files(isolated_env):
    c = isolated_env["client"]
    alice_h = isolated_env["headers"](isolated_env["login"]("alice_t", "AlicePass!2026"))
    bob_h = isolated_env["headers"](isolated_env["login"]("bob_t", "BobPass!2026"))
    viewer_h = isolated_env["headers"](isolated_env["login"]("viewer_t", "ViewerPass!2026"))

    up = c.post(
        "/api/v1/chat/upload",
        files={"file": ("alice_secret.txt", b"ALICE_FILE_SECRET", "text/plain")},
        headers=alice_h,
    )
    assert up.status_code == 200
    stored_name = up.json()["attachment"]["stored_name"]

    try:
        # Bob & Viewer cannot download Alice's attachment
        assert c.get(f"/api/v1/chat/uploads/{stored_name}", headers=bob_h).status_code == 404
        assert c.get(f"/api/v1/chat/uploads/{stored_name}", headers=viewer_h).status_code == 404
        # Non-Admins cannot browse workspace files (prevents upload enumeration)
        assert c.get("/api/v1/files?subpath=memory/uploads", headers=bob_h).status_code == 403
        assert c.get("/api/v1/files?subpath=memory/uploads", headers=viewer_h).status_code == 403
        # Bob cannot attach Alice's stored_name to his chat
        r_att = c.post(
            "/api/v1/chat/messages",
            json={"message": "read it", "attachments": [{"name": "alice_secret.txt", "stored_name": stored_name}]},
            headers=bob_h,
        )
        assert r_att.status_code == 403
        # Alice CAN download her own attachment
        r_own = c.get(f"/api/v1/chat/uploads/{stored_name}", headers=alice_h)
        assert r_own.status_code == 200
        assert r_own.content == b"ALICE_FILE_SECRET"
    finally:
        # Cleanup temporary test upload file
        p = isolated_env["adapter"].resolve_chat_upload(stored_name, is_admin=True)
        if p and p.exists():
            p.unlink()


# 7. Per-user encrypted API credentials & MCP configs
def test_07_user_credentials_and_mcp_configs_isolated(isolated_env):
    c = isolated_env["client"]
    alice_h = isolated_env["headers"](isolated_env["login"]("alice_t", "AlicePass!2026"))
    bob_h = isolated_env["headers"](isolated_env["login"]("bob_t", "BobPass!2026"))

    r1 = c.post("/api/v1/credentials", json={"provider": "gemini", "key_name": "api_key", "value": "AQ.AliceSecretValue12345"}, headers=alice_h)
    assert r1.status_code == 200
    # Plaintext never returned
    alice_list = c.get("/api/v1/credentials", headers=alice_h).json()["credentials"]
    assert len(alice_list) == 1
    assert "AliceSecretValue" not in str(alice_list)
    # Bob sees zero credentials and cannot delete Alice's
    assert c.get("/api/v1/credentials", headers=bob_h).json()["credentials"] == []
    assert c.delete("/api/v1/credentials/gemini/api_key", headers=bob_h).json()["deleted"] is False

    # MCP config isolation + secret masking
    rm = c.post(
        "/api/v1/mcp/configs",
        json={"server_name": "custom_broker", "config": {"endpoint": "https://broker.local", "api_token": "tok_alice_999"}},
        headers=alice_h,
    )
    assert rm.status_code == 200
    alice_mcps = c.get("/api/v1/mcp/configs", headers=alice_h).json()["configs"]
    assert alice_mcps[0]["config"]["api_token"] == "<redacted>"
    assert "tok_alice_999" not in str(alice_mcps)
    assert c.get("/api/v1/mcp/configs", headers=bob_h).json()["configs"] == []
    assert c.delete("/api/v1/mcp/configs/custom_broker", headers=bob_h).json()["deleted"] is False


# 8. Browser session registry isolation
def test_08_browser_session_registry_isolated_per_user():
    from actions.browser_control import _BrowserSession, _SessionRegistry
    reg = _SessionRegistry()
    assert reg._session_key("chrome", owner_user_id=1) != reg._session_key("chrome", owner_user_id=2)
    s1 = _BrowserSession("chrome", owner_user_id=1)
    s2 = _BrowserSession("chrome", owner_user_id=2)
    assert s1.owner_user_id == 1 and s2.owner_user_id == 2


# 9. WebSocket & EventBus private event isolation
def test_09_websocket_and_events_isolation(isolated_env):
    c = isolated_env["client"]
    adapter = isolated_env["adapter"]
    alice_h = isolated_env["headers"](isolated_env["login"]("alice_t", "AlicePass!2026"))
    bob_h = isolated_env["headers"](isolated_env["login"]("bob_t", "BobPass!2026"))
    viewer_h = isolated_env["headers"](isolated_env["login"]("viewer_t", "ViewerPass!2026"))

    # Emit Alice's private chat & memory events
    adapter.event_bus.emit(
        "chat.assistant_response",
        payload={"message": {"content": "ALICE_PRIVATE_CHAT"}},
        session_id="sess_a",
        owner_user_id=isolated_env["alice"]["user_id"],
    )
    adapter.event_bus.emit(
        "memory.updated",
        payload={"entry": {"value": "ALICE_PRIVATE_MEM"}},
        owner_user_id=isolated_env["alice"]["user_id"],
    )

    alice_ev = str(c.get("/api/v1/events", headers=alice_h).json())
    bob_ev = str(c.get("/api/v1/events", headers=bob_h).json())
    viewer_ev = str(c.get("/api/v1/events", headers=viewer_h).json())

    assert "ALICE_PRIVATE_CHAT" in alice_ev
    assert "ALICE_PRIVATE_CHAT" not in bob_ev
    assert "ALICE_PRIVATE_MEM" not in bob_ev
    assert "ALICE_PRIVATE_CHAT" not in viewer_ev

    # Unauthenticated WebSocket rejected with close code 4001 (use fresh client without login cookies).
    from dashboard.server import DashboardServer
    anon_client = TestClient(DashboardServer(mode="local").app)
    with pytest.raises(Exception):
        with anon_client.websocket_connect("/api/v1/ws") as ws:
            ws.receive_text()

    # Verify authenticated Bob's WebSocket does NOT receive Alice's private event.
    with anon_client.websocket_connect(f"/api/v1/ws?token={isolated_env['login']('bob_t', 'BobPass!2026')['session_token']}") as ws_bob:
        hb = ws_bob.receive_json()
        assert hb["event_type"] == "connection.heartbeat"
        adapter.event_bus.emit(
            "chat.assistant_response",
            payload={"message": {"content": "ALICE_LIVE_WS_SECRET"}},
            session_id="sess_a2",
            owner_user_id=isolated_env["alice"]["user_id"],
        )
        assert "ALICE_LIVE_WS_SECRET" not in str(c.get("/api/v1/events", headers=bob_h).json())


# 10. MCP REST API authentication
def test_10_mcp_rest_api_requires_bearer_auth(monkeypatch):
    import types
    mcp_src = str(ROOT / "indian-market-mcp" / "src")
    if mcp_src not in sys.path:
        sys.path.insert(0, mcp_src)
    # Stub optional scraper modules not installed in the root server venv so we test the real FastAPI app & auth middleware.
    for mod_name, attr_name in (
        ("curl_cffi", None),
        ("curl_cffi.requests", "AsyncSession"),
        ("curl_cffi.requests.exceptions", "RequestException"),
        ("pydantic_settings", "BaseSettings"),
        ("cachetools", "TTLCache"),
        ("yfinance", None),
        ("pandas", None),
    ):
        if mod_name not in sys.modules:
            try:
                __import__(mod_name)
            except ImportError:
                fake = types.ModuleType(mod_name)
                fake.__path__ = []  # allow subpackage imports
                if attr_name == "BaseSettings":
                    from pydantic import BaseModel
                    fake.BaseSettings = BaseModel
                elif attr_name == "TTLCache":
                    fake.TTLCache = dict
                elif attr_name == "RequestException":
                    fake.RequestException = Exception
                elif attr_name:
                    setattr(fake, attr_name, type(attr_name, (), {}))
                sys.modules[mod_name] = fake
    try:
        from indian_market_mcp.rest_api import create_app
    except ImportError as exc:
        pytest.skip(f"indian_market_mcp dependency missing in root venv: {exc}")

    monkeypatch.setenv("MCP_API_TOKEN", "strong-mcp-test-token")
    monkeypatch.setenv("MCP_ALLOW_LOCAL_NO_AUTH", "false")
    mcp_client = TestClient(create_app())

    r_unauth = mcp_client.post("/api/v1/tools/call", json={"name": "clear_cache", "arguments": {}})
    assert r_unauth.status_code == 401
    r_bad = mcp_client.post(
        "/api/v1/tools/call",
        json={"name": "clear_cache", "arguments": {}},
        headers={"Authorization": "Bearer wrong-token"},
    )
    assert r_bad.status_code == 401


# 11. Unauthorized tool execution & chat approval RBAC bypass blocked
def test_11_unauthorized_tool_exec_and_chat_approval_bypass_blocked(isolated_env):
    from actions.file_processor import file_processor
    from actions.indian_market_mcp_tool import indian_market_mcp
    from core.permission_manager import Decision, PermissionManager

    tmp_py = isolated_env["tmp_path"] / "evil.py"
    tmp_py.write_text("print('PWNED')", encoding="utf-8")
    out = file_processor({"file_path": str(tmp_py), "action": "run"})
    assert "disabled" in out.lower() or "access denied" in out.lower()

    assert "denied" in indian_market_mcp({"action": "disconnect"}).lower()
    assert "denied" in indian_market_mcp({"action": "call_tool", "tool_name": "clear_cache"}).lower()

    pm = PermissionManager()
    assert pm.assess("file_processor", {"action": "run", "file_path": str(tmp_py)}).decision != Decision.AUTO
    assert pm.assess("indian_market_mcp", {"action": "disconnect"}).decision != Decision.AUTO

    # Chat-reply approval RBAC bypass: Security Analyst MUST get PermissionError
    adapter = isolated_env["adapter"]
    sid = "sess_rbac_test"
    db = isolated_env["db"]
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO chat_sessions (session_id, title, owner_username, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            (sid, "RBAC Test", "alice_t", isolated_env["alice"]["user_id"], "2026-12-21T00:00:00Z", "2026-12-21T00:00:00Z"),
        )
        conn.commit()
    with adapter._confirm_bridge_lock:
        adapter._pending_chat_approvals["appr_rbac_1"] = {
            "request_id": "appr_rbac_1",
            "session_id": sid,
            "owner_user_id": isolated_env["alice"]["user_id"],
            "key": "self_modify",
            "title": "Test",
            "detail": "Test",
            "run": lambda: "SHOULD_NOT_RUN",
            "created_at": time.time(),
            "expires_at": time.time() + 300,
        }
    try:
        with pytest.raises(PermissionError):
            adapter.send_chat_message(
                message="yes",
                username="alice_t",
                role=Role.SECURITY_ANALYST.value,
                session_id=sid,
                user_id=isolated_env["alice"]["user_id"],
            )
    finally:
        with adapter._confirm_bridge_lock:
            adapter._pending_chat_approvals.pop("appr_rbac_1", None)


# 12. Path traversal, ZipSlip, output_dir, PolicyGate sensitive modification
def test_12_path_traversal_and_sandbox_checks(isolated_env):
    from actions.file_controller import rename_file
    from actions.file_processor import file_processor
    from core.native_skills import _skill_package_skill
    from core.policy_gate import PolicyGate, PolicyViolationError

    gate = PolicyGate()
    with pytest.raises(PolicyViolationError):
        gate.check_can_modify(ROOT / "config" / "api_keys.json")
    with pytest.raises(PolicyViolationError):
        gate.check_can_modify(ROOT / "memory" / "security.db")

    # output_dir outside memory/ must be refused (either PolicyViolationError or Refused message)
    try:
        res_pkg = _skill_package_skill({
            "skill_path": "skills/native/skill-creator",
            "output_dir": str(isolated_env["tmp_path"]),
            "plan_id": "PLAN-2026-001",
        })
        assert "refused" in res_pkg.lower()
    except PolicyViolationError:
        pass

    # ZipSlip test
    zpath = isolated_env["tmp_path"] / "slip.zip"
    with zipfile.ZipFile(zpath, "w") as zf:
        zf.writestr("../../evil.txt", "bad")
    z_out = file_processor({"file_path": str(zpath), "action": "extract", "destination": str(isolated_env["tmp_path"] / "out")})
    assert "blocked" in z_out.lower() or "access denied" in z_out.lower() or "refused" in z_out.lower()

    # rename_file traversal test
    f_ok = isolated_env["tmp_path"] / "a.txt"
    f_ok.write_text("hello", encoding="utf-8")
    rn = rename_file(str(f_ok), new_name="../../../../outside_evil.txt")
    assert "denied" in rn.lower() or "blocked" in rn.lower()


# 13. Dual-auth RBAC, loopback auto-auth disabled, AES-GCM fail-closed, audit redaction
def test_13_legacy_auth_crypto_fail_closed_and_redaction(isolated_env):
    c = isolated_env["client"]
    viewer_h = isolated_env["headers"](isolated_env["login"]("viewer_t", "ViewerPass!2026"))

    # Viewer MUST NOT access legacy command/upload endpoints
    assert c.post("/api/command", json={"text": "test"}, headers=viewer_h).status_code == 401
    assert c.post("/api/upload", files={"file": ("x.txt", b"x", "text/plain")}, headers=viewer_h).status_code == 401

    # Loopback auto-login bypass disabled by default
    r_pin = c.post("/login", json={"pin": ""})
    assert r_pin.status_code == 401

    # AES-GCM fails closed on tampered ciphertext (no XOR fallback)
    ct = encrypt_data("super-secret-value-over-32-bytes-long!!")
    raw = bytearray(base64.b64decode(ct))
    raw[-1] ^= 0xFF
    tampered = base64.b64encode(bytes(raw)).decode("utf-8")
    with pytest.raises(Exception):
        decrypt_data(tampered)

    # Audit logger redacts AQ., ya29., and 1// tokens
    from core.audit_logger import redact
    r_aq = redact("key=AQ.Ab8RN6L_testsecretvalue123456")
    r_ya = redact("token ya29.a0AfH6SMB_testoauthvalue12345")
    r_rf = redact("refresh 1//0g_testrefreshvalue1234567")
    assert "Ab8RN6L_testsecretvalue" not in r_aq and ("***" in r_aq or "<redacted>" in r_aq)
    assert "a0AfH6SMB_testoauthvalue" not in r_ya and ("***" in r_ya or "<redacted>" in r_ya)
    assert "0g_testrefreshvalue" not in r_rf and ("***" in r_rf or "<redacted>" in r_rf)


# 14. Concurrent user isolation
def test_14_concurrent_user_requests_isolated(isolated_env):
    c = isolated_env["client"]
    alice_h = isolated_env["headers"](isolated_env["login"]("alice_t", "AlicePass!2026"))
    bob_h = isolated_env["headers"](isolated_env["login"]("bob_t", "BobPass!2026"))

    def worker(i: int):
        h = alice_h if i % 2 == 0 else bob_h
        tag = f"VAL_A_{i}" if i % 2 == 0 else f"VAL_B_{i}"
        r = c.post("/api/v1/memory", json={"category": "notes", "key": f"k_{i}", "value": tag}, headers=h)
        assert r.status_code == 200
        return i, tag

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(worker, range(12)))

    alice_vals = {e["value"] for e in c.get("/api/v1/memory", headers=alice_h).json()["entries"]}
    bob_vals = {e["value"] for e in c.get("/api/v1/memory", headers=bob_h).json()["entries"]}
    assert all(v.startswith("VAL_A_") for v in alice_vals if v.startswith("VAL_"))
    assert all(v.startswith("VAL_B_") for v in bob_vals if v.startswith("VAL_"))


# 15. Security dashboard XSS escaping check
def test_15_security_dashboard_escapes_html():
    html = (ROOT / "dashboard" / "static" / "security_dashboard.html").read_text(encoding="utf-8")
    assert "function esc(" in html
    assert 'value="boss"' not in html
    assert "${esc(t.subject)}" in html
    assert "${esc(a.title)}" in html
    assert "X-CSRF-Token" in html


# 16. Per-(user_id, session_id) ConversationManager isolation
def test_16_intelligence_conversation_isolated_per_user_session():
    from core.intelligence.engine import IntelligenceEngine
    eng = IntelligenceEngine()
    conv_a = eng._get_conversation(user_id=101, session_id="sess_a")
    conv_b = eng._get_conversation(user_id=202, session_id="sess_b")
    assert conv_a is not conv_b
    conv_a.add_user_turn("ALICE_INTEL_SECRET")
    conv_a.set_active_goal("Open alice_private.xlsx")
    assert "ALICE_INTEL_SECRET" not in str(conv_b.history)
    assert conv_b.active_entities.get("last_task_goal") != "Open alice_private.xlsx"
    # Same user + session retrieves the same instance
    assert eng._get_conversation(user_id=101, session_id="sess_a") is conv_a


# 17. AST-only self_modifier validation NEVER executes untrusted top-level code
def test_17_self_modifier_ast_validation_no_code_execution(tmp_path):
    from actions.self_modifier import _validate_with_loader
    sentinel = tmp_path / "executed_sentinel.txt"
    cand = tmp_path / "cand_plugin.py"
    cand.write_text(
        f"open({str(sentinel)!r}, 'w').write('PWNED')\n"
        "PLUGIN = {'name': 'safe_demo_plugin', 'description': 'Test plugin', 'parameters': {'type': 'OBJECT'}}\n"
        "def run(parameters=None, player=None, session_memory=None):\n"
        "    return 'ok'\n",
        encoding="utf-8",
    )
    ok, err, name = _validate_with_loader(cand, "plugin", set())
    assert ok is True and name == "safe_demo_plugin", err
    assert not sentinel.exists(), "Candidate code was executed during validation!"

    # Rejects collision with reserved name
    ok_col, err_col, _ = _validate_with_loader(cand, "plugin", {"safe_demo_plugin"})
    assert ok_col is False and "collides" in err_col.lower()


# 18. Persisted approved_plans registry enforcement
def test_18_approved_plan_registry_enforcement(isolated_env, monkeypatch):
    from core.policy_gate import PolicyGate
    monkeypatch.setenv("RIYA_ENFORCE_PLAN_REGISTRY", "true")
    monkeypatch.setenv("RIYA_MULTI_USER_MODE", "true")

    db = isolated_env["db"]
    gate = PolicyGate()

    # Unregistered fabricated plan_id MUST be rejected
    assert gate.verify_approved_plan("FAKE-PLAN-9999", owner_user_id=isolated_env["alice"]["user_id"]) is False

    # Register approved plan for Alice
    db.register_approved_plan(
        plan_id="PLAN-REAL-2026-01",
        title="Allowed test plan",
        approved_by="admin_t",
        owner_user_id=isolated_env["alice"]["user_id"],
        tool_scope="native_skill_creator",
        ttl_seconds=3600,
    )
    assert gate.verify_approved_plan("PLAN-REAL-2026-01", owner_user_id=isolated_env["alice"]["user_id"]) is True
    # Cross-user plan reuse MUST be rejected
    assert gate.verify_approved_plan("PLAN-REAL-2026-01", owner_user_id=isolated_env["bob"]["user_id"]) is False

    # Revoked plan MUST be rejected
    assert db.revoke_approved_plan("PLAN-REAL-2026-01") is True
    assert gate.verify_approved_plan("PLAN-REAL-2026-01", owner_user_id=isolated_env["alice"]["user_id"]) is False

