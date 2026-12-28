"""
tests/test_unified_v1_integration.py — End-to-End Integration Tests for Unified RIYA Project.
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from dashboard.server import DashboardServer
from memory.memory_manager import list_memory_entries
from security.admin_auth import AdminAuthService, get_admin_auth_service, get_totp_code, hash_password
from security.database import get_security_db


class TestUnifiedRiyaIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = get_security_db()
        cls.auth = get_admin_auth_service()
        cls.server = DashboardServer(mode="local", host="127.0.0.1", port=8000)
        cls.client = TestClient(cls.server.app)
        cls._cached_boss_session: tuple[str, str] | None = None

    def _login_as_boss(self) -> tuple[str, str]:
        if self.__class__._cached_boss_session is not None:
            return self.__class__._cached_boss_session
        r1 = self.client.post("/api/security/auth/login-step1", json={"username": "boss", "password": "BossSecure2026!"})
        self.assertEqual(r1.status_code, 200, r1.text)
        d1 = r1.json()
        self.assertTrue(d1.get("requires_2fa"))
        setup = self.auth.get_user_totp_setup("boss")
        code = get_totp_code(setup["totp_secret"])
        r2 = self.client.post("/api/security/auth/login-step2", json={"temp_token": d1["temp_token"], "code": code})
        self.assertEqual(r2.status_code, 200, r2.text)
        d2 = r2.json()
        self.__class__._cached_boss_session = (d2["session_token"], d2["csrf_token"])
        return self.__class__._cached_boss_session

    def test_01_sqlite_wal_and_boss_preserved(self):
        with self.db.get_connection() as conn:
            jm = conn.execute("PRAGMA journal_mode").fetchone()[0]
            ic = conn.execute("PRAGMA integrity_check").fetchone()[0]
            boss = conn.execute("SELECT username, role, totp_enabled FROM admin_users WHERE username = 'boss'").fetchone()
            ns_count = conn.execute("SELECT COUNT(*) FROM native_skills").fetchone()[0]
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}

        self.assertEqual(jm.lower(), "wal")
        self.assertEqual(ic.lower(), "ok")
        self.assertIsNotNone(boss)
        self.assertEqual(boss["role"], "Admin")
        self.assertEqual(ns_count, 133)
        for tbl in ("sessions", "memory_entries", "chat_sessions", "chat_messages", "tasks", "schema_migrations"):
            self.assertIn(tbl, tables)

    def test_02_root_and_legacy_routes_serve(self):
        r_root = self.client.get("/")
        self.assertEqual(r_root.status_code, 200)
        self.assertIn("text/html", r_root.headers.get("content-type", ""))
        self.assertIn("RIYA Dashboard", r_root.text)

        r_sec = self.client.get("/security")
        self.assertEqual(r_sec.status_code, 200)

        r_health = self.client.get("/api/v1/health")
        self.assertEqual(r_health.status_code, 200)
        self.assertEqual(r_health.json()["status"], "LIVE")

    def test_03_unauthenticated_v1_rejected_even_on_localhost(self):
        for ep in ("/api/v1/auth/session", "/api/v1/system/status", "/api/v1/memory", "/api/v1/agents", "/api/v1/files"):
            res = self.client.get(ep)
            self.assertEqual(res.status_code, 401, f"{ep} returned {res.status_code}")

        # Legacy localhost bypass removed
        res_cmd = self.client.post("/api/command", json={"text": "hello"})
        self.assertEqual(res_cmd.status_code, 401)

    def test_04_auth_csrf_and_session_restart_persistence(self):
        token, csrf = self._login_as_boss()
        headers = {"Authorization": f"Bearer {token}"}

        sess_res = self.client.get("/api/v1/auth/session", headers=headers)
        self.assertEqual(sess_res.status_code, 200)
        sdata = sess_res.json()
        self.assertTrue(sdata["authenticated"])
        self.assertEqual(sdata["username"], "boss")
        self.assertEqual(sdata["csrf_token"], csrf)
        self.assertTrue(all(sdata["v1_permissions"].values()))

        # Simulate backend restart by clearing in-memory session cache and constructing fresh AdminAuthService
        from security import admin_auth
        admin_auth._ACTIVE_SESSIONS.clear()
        fresh_auth = AdminAuthService()
        restored = fresh_auth.validate_session(token)
        self.assertIsNotNone(restored)
        self.assertEqual(restored["username"], "boss")

        # Mutation without CSRF must fail 403
        no_csrf = self.client.post("/api/v1/memory", headers=headers, json={"category": "notes", "key": "x", "value": "y"})
        self.assertEqual(no_csrf.status_code, 403)

    def test_05_memory_migration_and_crud_cycle(self):
        token, csrf = self._login_as_boss()
        headers = {"Authorization": f"Bearer {token}", "X-CSRF-Token": csrf}

        entries = list_memory_entries()
        self.assertGreaterEqual(len(entries), 15)
        keys = {e["key"].lower() for e in entries}
        self.assertIn("favorite_beverage", keys)

        # Create -> List -> Delete cycle
        r_save = self.client.post("/api/v1/memory", headers=headers, json={"category": "notes", "key": "e2e_test_key", "value": "unified_riya_ok"})
        self.assertEqual(r_save.status_code, 200)

        r_list = self.client.get("/api/v1/memory?category=notes", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(r_list.status_code, 200)
        self.assertTrue(any(e["key"] == "e2e_test_key" and e["value"] == "unified_riya_ok" for e in r_list.json()["entries"]))

        r_del = self.client.delete("/api/v1/memory/notes/e2e_test_key", headers=headers)
        self.assertEqual(r_del.status_code, 200)
        self.assertTrue(r_del.json()["deleted"])

    def test_06_all_v1_operational_endpoints_and_ws(self):
        token, csrf = self._login_as_boss()
        h_get = {"Authorization": f"Bearer {token}"}
        h_mut = {"Authorization": f"Bearer {token}", "X-CSRF-Token": csrf}

        for ep in (
            "/api/v1/system/status",
            "/api/v1/system/metrics",
            "/api/v1/mcp/status",
            "/api/v1/browser/status",
            "/api/v1/files",
            "/api/v1/agents",
            "/api/v1/skills",
            "/api/v1/tools",
            "/api/v1/plugins",
            "/api/v1/tasks",
            "/api/v1/events",
            "/api/v1/chat/sessions",
            "/api/v1/approvals?status=pending",
        ):
            r = self.client.get(ep, headers=h_get)
            self.assertEqual(r.status_code, 200, f"{ep} -> {r.status_code}: {r.text}")

        # Path traversal protection
        r_trav = self.client.get("/api/v1/files?subpath=../../Windows", headers=h_get)
        self.assertEqual(r_trav.status_code, 403)

        # Contained terminal create + safe command + blocked command
        r_term = self.client.post("/api/v1/terminal/sessions", headers=h_mut, json={})
        self.assertEqual(r_term.status_code, 200)
        tid = r_term.json()["session_id"]

        r_pwd = self.client.post(f"/api/v1/terminal/sessions/{tid}/commands", headers=h_mut, json={"command": "pwd"})
        self.assertEqual(r_pwd.status_code, 200)
        self.assertEqual(r_pwd.json()["status"], "OK")

        r_bad = self.client.post(f"/api/v1/terminal/sessions/{tid}/commands", headers=h_mut, json={"command": "dir && whoami"})
        self.assertEqual(r_bad.status_code, 200)
        self.assertEqual(r_bad.json()["status"], "BLOCKED")

        # Chat session via IntelligenceEngine mode (deterministic offline)
        r_chat = self.client.post(
            "/api/v1/chat/messages",
            headers=h_mut,
            json={"message": "system status check", "mode": "intelligence"},
        )
        self.assertEqual(r_chat.status_code, 200, r_chat.text)
        sid = r_chat.json()["session"]["session_id"]
        r_del_chat = self.client.delete(f"/api/v1/chat/sessions/{sid}", headers=h_mut)
        self.assertEqual(r_del_chat.status_code, 200)
        self.assertTrue(r_del_chat.json()["deleted"])

        # WebSocket auth + heartbeat
        with self.client.websocket_connect(f"/api/v1/ws?token={token}") as ws:
            msg = ws.receive_json()
            self.assertEqual(msg["event_type"], "connection.heartbeat")


if __name__ == "__main__":
    unittest.main()
