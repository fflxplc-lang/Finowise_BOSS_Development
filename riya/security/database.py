"""
security/database.py — SQLite database management & encryption for RIYA Security System.
Stores security audit logs, admin users, RBAC permissions, encrypted tokens,
scan records, threat detections, alerts, and approval requests.
"""

import os
import json
import sqlite3
import hashlib
import base64
import secrets
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Dict, Any, List, Optional
from datetime import datetime, timezone

BASE_DIR = Path(__file__).resolve().parent.parent
DB_PATH = BASE_DIR / "memory" / "security.db"
KEY_FILE = BASE_DIR / "config" / "master_security.key"


def _get_or_create_master_key() -> bytes:
    KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    if KEY_FILE.exists():
        with open(KEY_FILE, "rb") as f:
            k = f.read().strip()
        if len(k) == 32:
            return k
        raise RuntimeError(
            f"Master security key at {KEY_FILE} is corrupted (expected 32 bytes, got {len(k)}). "
            "Refusing to overwrite existing key to prevent permanent data loss."
        )
    new_key = secrets.token_bytes(32)
    with open(KEY_FILE, "wb") as f:
        f.write(new_key)
    try:
        os.chmod(KEY_FILE, 0o600)
    except Exception:
        pass
    return new_key


MASTER_KEY = _get_or_create_master_key()


def encrypt_data(plaintext: str) -> str:
    """Encrypt plaintext string using AES-256-GCM (fails closed; no weak fallback)."""
    if not plaintext:
        return ""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    aesgcm = AESGCM(MASTER_KEY)
    nonce = secrets.token_bytes(12)
    ct = aesgcm.encrypt(nonce, plaintext.encode("utf-8"), None)
    return base64.b64encode(nonce + ct).decode("utf-8")


def decrypt_data(ciphertext_b64: str) -> str:
    """Decrypt base64 ciphertext using AES-256-GCM (fails closed on tamper/error)."""
    if not ciphertext_b64:
        return ""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    raw = base64.b64decode(ciphertext_b64)
    if len(raw) < 28:
        raise ValueError("Invalid ciphertext length for AES-256-GCM.")
    nonce = raw[:12]
    ct = raw[12:]
    aesgcm = AESGCM(MASTER_KEY)
    pt = aesgcm.decrypt(nonce, ct, None)
    return pt.decode("utf-8")


# Aliases
encrypt_secret = encrypt_data
decrypt_secret = decrypt_data


class SecurityDatabase:
    """Manages SQLite tables and atomic queries for the security subsystem."""

    _instance: Optional["SecurityDatabase"] = None

    def __init__(self, db_path: Path = DB_PATH):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._active_db_path = self.db_path
        self._probe_lock_and_set_path()
        self._init_db()

    @classmethod
    def get_instance(cls, db_path: Path = DB_PATH) -> "SecurityDatabase":
        if cls._instance is None:
            cls._instance = cls(db_path=db_path)
        return cls._instance

    def _probe_lock_and_set_path(self):
        """Verify target SQLite DB path is writable (never silently relocate to /tmp)."""
        conn = sqlite3.connect(str(self._active_db_path), timeout=5.0, check_same_thread=False)
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS _lock_probe (id int);")
            conn.commit()
        finally:
            conn.close()

    @contextmanager
    def get_connection(self):
        conn = sqlite3.connect(str(self._active_db_path), timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout = 5000;")
        conn.execute("PRAGMA foreign_keys = ON;")
        try:
            yield conn
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _init_db(self):
        """Create all security and v1 runtime tables and indexes if they do not exist."""
        with self.get_connection() as conn:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA synchronous = NORMAL;")
            conn.execute("PRAGMA busy_timeout = 5000;")
            cur = conn.cursor()

            # 1. admin_users
            cur.execute("""
            CREATE TABLE IF NOT EXISTS admin_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'Viewer',
                totp_secret TEXT,
                totp_enabled INTEGER NOT NULL DEFAULT 0,
                backup_codes_json TEXT DEFAULT '[]',
                failed_attempts INTEGER NOT NULL DEFAULT 0,
                locked_until REAL DEFAULT 0.0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """)

            # 2. connected_accounts
            cur.execute("""
            CREATE TABLE IF NOT EXISTS connected_accounts (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL DEFAULT 'google',
                account_email TEXT UNIQUE NOT NULL,
                display_name TEXT,
                status TEXT NOT NULL DEFAULT 'active',
                scopes TEXT NOT NULL,
                connected_at TEXT NOT NULL,
                last_sync_at TEXT
            );
            """)

            # 3. oauth_tokens
            cur.execute("""
            CREATE TABLE IF NOT EXISTS oauth_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id TEXT UNIQUE NOT NULL,
                encrypted_access_token TEXT NOT NULL,
                encrypted_refresh_token TEXT,
                token_expiry REAL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (account_id) REFERENCES connected_accounts(id) ON DELETE CASCADE
            );
            """)

            # 4. email_scans
            cur.execute("""
            CREATE TABLE IF NOT EXISTS email_scans (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scan_id TEXT UNIQUE NOT NULL,
                account_id TEXT,
                scan_type TEXT NOT NULL DEFAULT 'manual',
                status TEXT NOT NULL DEFAULT 'running',
                emails_scanned INTEGER NOT NULL DEFAULT 0,
                threats_found INTEGER NOT NULL DEFAULT 0,
                safe_count INTEGER NOT NULL DEFAULT 0,
                low_count INTEGER NOT NULL DEFAULT 0,
                medium_count INTEGER NOT NULL DEFAULT 0,
                high_count INTEGER NOT NULL DEFAULT 0,
                critical_count INTEGER NOT NULL DEFAULT 0,
                started_at TEXT NOT NULL,
                completed_at TEXT
            );
            """)

            # 5. threat_detections
            cur.execute("""
            CREATE TABLE IF NOT EXISTS threat_detections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                scan_id TEXT NOT NULL,
                account_id TEXT,
                message_id TEXT NOT NULL,
                subject TEXT,
                sender TEXT,
                recipient TEXT,
                snippet TEXT,
                threat_category TEXT NOT NULL,
                risk_score INTEGER NOT NULL,
                risk_tier TEXT NOT NULL,
                reasons_json TEXT NOT NULL DEFAULT '[]',
                evidence_json TEXT NOT NULL DEFAULT '[]',
                recommended_action TEXT NOT NULL,
                headers_analysis_json TEXT DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'detected',
                detected_at TEXT NOT NULL
            );
            """)

            # 6. security_alerts
            cur.execute("""
            CREATE TABLE IF NOT EXISTS security_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                alert_type TEXT NOT NULL,
                severity TEXT NOT NULL,
                title TEXT NOT NULL,
                description TEXT NOT NULL,
                details_json TEXT DEFAULT '{}',
                is_read INTEGER NOT NULL DEFAULT 0,
                is_resolved INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            """)

            # 7. auth_events
            cur.execute("""
            CREATE TABLE IF NOT EXISTS auth_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type TEXT NOT NULL,
                username TEXT,
                ip_address TEXT,
                user_agent TEXT,
                status TEXT NOT NULL,
                details TEXT,
                created_at TEXT NOT NULL
            );
            """)

            # 8. admin_activity_logs
            cur.execute("""
            CREATE TABLE IF NOT EXISTS admin_activity_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER,
                username TEXT NOT NULL,
                action TEXT NOT NULL,
                target TEXT,
                details_json TEXT DEFAULT '{}',
                ip_address TEXT,
                created_at TEXT NOT NULL
            );
            """)

            # 9. security_approvals
            cur.execute("""
            CREATE TABLE IF NOT EXISTS security_approvals (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT UNIQUE NOT NULL,
                action_type TEXT NOT NULL,
                description TEXT NOT NULL,
                target_entity TEXT,
                requested_by TEXT NOT NULL,
                requested_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                reviewed_by TEXT,
                reviewed_at TEXT,
                reason TEXT
            );
            """)

            # 10. security_settings
            cur.execute("""
            CREATE TABLE IF NOT EXISTS security_settings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                setting_key TEXT UNIQUE NOT NULL,
                setting_value TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'general',
                updated_at TEXT NOT NULL
            );
            """)

            # 11. native_skills — provenance for skills absorbed from the OpenClaw
            # catalog into Riya's native layer. Additive only: auth_events is the
            # immutable audit trail and is never rewritten by an import.
            cur.execute("""
            CREATE TABLE IF NOT EXISTS native_skills (
                skill_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                native_kind TEXT NOT NULL,
                tool_name TEXT,
                provider TEXT NOT NULL DEFAULT 'riya_native',
                legacy_provider TEXT DEFAULT 'openclaw',
                plan_id TEXT,
                source_path TEXT,
                imported_at TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active'
            );
            """)

            # 12. schema_migrations
            cur.execute("""
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version TEXT PRIMARY KEY,
                applied_at TEXT NOT NULL
            );
            """)

            # 13. sessions — persistent admin sessions & 2FA pending challenges
            cur.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                username TEXT NOT NULL,
                role TEXT NOT NULL,
                csrf_token TEXT NOT NULL,
                stage TEXT NOT NULL DEFAULT 'active',
                failed_2fa_attempts INTEGER NOT NULL DEFAULT 0,
                ip_address TEXT DEFAULT '',
                user_agent TEXT DEFAULT '',
                created_at REAL NOT NULL,
                expires_at REAL NOT NULL,
                revoked_at REAL
            );
            """)
            cur.execute("CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);")

            # 14. memory_entries — consolidated long-term memory store
            cur.execute("""
            CREATE TABLE IF NOT EXISTS memory_entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                key TEXT NOT NULL,
                norm_key TEXT NOT NULL,
                value TEXT NOT NULL,
                updated TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'sqlite',
                UNIQUE(category, norm_key)
            );
            """)

            # 15. chat_sessions
            cur.execute("""
            CREATE TABLE IF NOT EXISTS chat_sessions (
                session_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                desktop TEXT DEFAULT 'RIYA-HOST',
                workspace TEXT DEFAULT 'workspace',
                checkout TEXT DEFAULT 'Current checkout',
                owner_username TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            """)

            # 16. chat_messages
            cur.execute("""
            CREATE TABLE IF NOT EXISTS chat_messages (
                message_id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                status TEXT NOT NULL,
                engine TEXT NOT NULL,
                task_id TEXT,
                metadata_json TEXT DEFAULT '{}',
                FOREIGN KEY (session_id) REFERENCES chat_sessions(session_id) ON DELETE CASCADE
            );
            """)
            cur.execute("CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, timestamp);")

            # 17. tasks
            cur.execute("""
            CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                owner_user_id INTEGER,
                status TEXT NOT NULL,
                event_type TEXT NOT NULL,
                description TEXT NOT NULL,
                step_num INTEGER,
                total_steps INTEGER,
                updated_at REAL NOT NULL,
                events_json TEXT DEFAULT '[]',
                plan_json TEXT
            );
            """)

            now_iso = datetime.now(timezone.utc).isoformat()
            cur.execute("""
                INSERT OR IGNORE INTO schema_migrations (version, applied_at)
                VALUES ('v1_unified_001', ?);
            """, (now_iso,))

            self._apply_v2_multi_user_migration(cur, now_iso)

            default_settings = [
                ("two_factor_required", "true", "auth"),
                ("session_timeout_minutes", "720", "auth"),
                ("max_failed_logins", "5", "auth"),
                ("lockout_duration_minutes", "15", "auth"),
                ("phishing_threshold_score", "60", "email"),
                ("auto_quarantine_critical", "false", "email"),
                ("scan_interval_hours", "6", "email"),
                ("spf_check_enabled", "true", "email"),
                ("dkim_check_enabled", "true", "email"),
                ("dmarc_check_enabled", "true", "email"),
                ("suspicious_attachment_alert", "true", "email"),
            ]
            for key, val, cat in default_settings:
                cur.execute("""
                    INSERT OR IGNORE INTO security_settings (setting_key, setting_value, category, updated_at)
                    VALUES (?, ?, ?, ?);
                """, (key, val, cat, now_iso))

            conn.commit()

    def _table_columns(self, cur: sqlite3.Cursor, table: str) -> set:
        return {row[1] for row in cur.execute(f"PRAGMA table_info({table})").fetchall()}

    def _ensure_column(self, cur: sqlite3.Cursor, table: str, col: str, ddl: str) -> bool:
        if col not in self._table_columns(cur, table):
            cur.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl};")
            return True
        return False

    def _apply_v2_multi_user_migration(self, cur: sqlite3.Cursor, now_iso: str) -> None:
        """Safe, idempotent v2 migration adding per-user ownership, indexes, and vaults."""
        already = cur.execute(
            "SELECT 1 FROM schema_migrations WHERE version = 'v2_multi_user_001'"
        ).fetchone()

        # Find default owner for backfilling legacy single-user records (never deletes/overwrites rows).
        row = cur.execute(
            "SELECT id FROM admin_users ORDER BY CASE WHEN LOWER(username) = 'boss' THEN 0 ELSE 1 END, id ASC LIMIT 1"
        ).fetchone()
        default_owner_id = int(row[0]) if row else None

        # auth hardening column on admin_users
        self._ensure_column(cur, "admin_users", "last_totp_step", "INTEGER NOT NULL DEFAULT 0")

        # Add owner_user_id to tenant-owned tables
        tenant_tables = (
            "chat_sessions",
            "tasks",
            "connected_accounts",
            "email_scans",
            "threat_detections",
            "security_alerts",
            "security_approvals",
        )
        for tbl in tenant_tables:
            added = self._ensure_column(cur, tbl, "owner_user_id", "INTEGER")
            if (added or not already) and default_owner_id is not None:
                cur.execute(f"UPDATE {tbl} SET owner_user_id = ? WHERE owner_user_id IS NULL;", (default_owner_id,))
            cur.execute(f"CREATE INDEX IF NOT EXISTS idx_{tbl}_owner ON {tbl}(owner_user_id);")

        # Rebuild memory_entries with composite UNIQUE(owner_user_id, category, norm_key) preserving all rows.
        mem_cols = self._table_columns(cur, "memory_entries")
        if "owner_user_id" not in mem_cols:
            cur.execute("""
            CREATE TABLE IF NOT EXISTS memory_entries_v2 (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                owner_user_id INTEGER NOT NULL DEFAULT 0,
                category TEXT NOT NULL,
                key TEXT NOT NULL,
                norm_key TEXT NOT NULL,
                value TEXT NOT NULL,
                updated TEXT NOT NULL,
                source TEXT NOT NULL DEFAULT 'sqlite',
                UNIQUE(owner_user_id, category, norm_key)
            );
            """)
            fill_owner = default_owner_id if default_owner_id is not None else 0
            cur.execute("""
                INSERT OR IGNORE INTO memory_entries_v2
                    (owner_user_id, category, key, norm_key, value, updated, source)
                SELECT ?, category, key, norm_key, value, updated, source
                FROM memory_entries;
            """, (fill_owner,))
            cur.execute("DROP TABLE memory_entries;")
            cur.execute("ALTER TABLE memory_entries_v2 RENAME TO memory_entries;")
        cur.execute("CREATE INDEX IF NOT EXISTS idx_memory_entries_owner ON memory_entries(owner_user_id, category);")

        # Backfill chat_sessions owner_user_id by matching owner_username where possible
        cur.execute("""
            UPDATE chat_sessions
            SET owner_user_id = (
                SELECT u.id FROM admin_users u
                WHERE LOWER(u.username) = LOWER(chat_sessions.owner_username)
                LIMIT 1
            )
            WHERE owner_user_id IS NULL;
        """)

        # Per-user upload ownership table
        cur.execute("""
        CREATE TABLE IF NOT EXISTS chat_uploads (
            stored_name TEXT PRIMARY KEY,
            owner_user_id INTEGER NOT NULL,
            owner_username TEXT NOT NULL,
            original_name TEXT NOT NULL,
            mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
            size_bytes INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        """)
        cur.execute("CREATE INDEX IF NOT EXISTS idx_chat_uploads_owner ON chat_uploads(owner_user_id);")

        # Per-user encrypted API credential vault
        cur.execute("""
        CREATE TABLE IF NOT EXISTS user_credentials (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_user_id INTEGER NOT NULL,
            provider TEXT NOT NULL,
            key_name TEXT NOT NULL,
            encrypted_value TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(owner_user_id, provider, key_name),
            FOREIGN KEY (owner_user_id) REFERENCES admin_users(id) ON DELETE CASCADE
        );
        """)
        cur.execute("CREATE INDEX IF NOT EXISTS idx_user_credentials_owner ON user_credentials(owner_user_id);")

        # Per-user MCP server configurations (encrypted config JSON)
        cur.execute("""
        CREATE TABLE IF NOT EXISTS user_mcp_configs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_user_id INTEGER NOT NULL,
            server_name TEXT NOT NULL,
            config_json_encrypted TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL,
            UNIQUE(owner_user_id, server_name),
            FOREIGN KEY (owner_user_id) REFERENCES admin_users(id) ON DELETE CASCADE
        );
        """)
        cur.execute("CREATE INDEX IF NOT EXISTS idx_user_mcp_configs_owner ON user_mcp_configs(owner_user_id);")

        # OAuth CSRF state tokens
        cur.execute("""
        CREATE TABLE IF NOT EXISTS oauth_states (
            state TEXT PRIMARY KEY,
            owner_user_id INTEGER NOT NULL,
            provider TEXT NOT NULL DEFAULT 'google',
            created_at REAL NOT NULL,
            expires_at REAL NOT NULL
        );
        """)

        # Persisted approved-plan registry for governance of high-risk mutating plans
        cur.execute("""
        CREATE TABLE IF NOT EXISTS approved_plans (
            plan_id TEXT PRIMARY KEY,
            owner_user_id INTEGER,
            title TEXT NOT NULL,
            tool_scope TEXT DEFAULT '',
            approved_by TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'approved',
            created_at REAL NOT NULL,
            expires_at REAL
        );
        """)
        cur.execute("CREATE INDEX IF NOT EXISTS idx_approved_plans_status ON approved_plans(status);")

        # Authorized per-user local device agents (no server-side fallback for local OS actions)
        cur.execute("""
        CREATE TABLE IF NOT EXISTS user_devices (
            device_id TEXT PRIMARY KEY,
            owner_user_id INTEGER NOT NULL,
            device_name TEXT NOT NULL,
            platform TEXT NOT NULL DEFAULT 'windows',
            device_token_hash TEXT NOT NULL,
            capabilities_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'offline',
            revoked INTEGER NOT NULL DEFAULT 0,
            last_seen_at TEXT,
            created_at TEXT NOT NULL
        );
        """)
        cur.execute("CREATE INDEX IF NOT EXISTS idx_user_devices_owner ON user_devices(owner_user_id);")

        cur.execute("""
            INSERT OR IGNORE INTO schema_migrations (version, applied_at)
            VALUES ('v2_multi_user_001', ?);
        """, (now_iso,))
        cur.execute("""
            INSERT OR IGNORE INTO schema_migrations (version, applied_at)
            VALUES ('v3_plan_registry_001', ?);
        """, (now_iso,))
        cur.execute("""
            INSERT OR IGNORE INTO schema_migrations (version, applied_at)
            VALUES ('v4_device_agent_001', ?);
        """, (now_iso,))

    # --- Convenience Helper Methods ---

    def log_auth_event(self, event_type: str, username: str, ip_address: str, user_agent: str, status: str, details: str = ""):
        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO auth_events (event_type, username, ip_address, user_agent, status, details, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?);
            """, (event_type, username, ip_address, user_agent, status, details, datetime.now(timezone.utc).isoformat()))
            conn.commit()

    def log_admin_activity(self, username: str, action: str, target: str = "", details: Dict[str, Any] = None, ip_address: str = "", user_id: Optional[int] = None):
        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO admin_activity_logs (user_id, username, action, target, details_json, ip_address, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?);
            """, (user_id, username, action, target, json.dumps(details or {}), ip_address, datetime.now(timezone.utc).isoformat()))
            conn.commit()

    def create_alert(
        self,
        alert_type: str,
        severity: str,
        title: str,
        description: str,
        details: Dict[str, Any] = None,
        owner_user_id: Optional[int] = None,
    ) -> int:
        with self.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("""
                INSERT INTO security_alerts (owner_user_id, alert_type, severity, title, description, details_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?);
            """, (owner_user_id, alert_type, severity, title, description, json.dumps(details or {}), datetime.now(timezone.utc).isoformat()))
            conn.commit()
            return cur.lastrowid

    def get_alerts(
        self,
        limit: int = 50,
        unresolved_only: bool = False,
        owner_user_id: Optional[int] = None,
        is_admin: bool = True,
    ) -> List[Dict[str, Any]]:
        with self.get_connection() as conn:
            clauses = []
            params: List[Any] = []
            if unresolved_only:
                clauses.append("is_resolved = 0")
            if not is_admin and owner_user_id is not None:
                clauses.append("(owner_user_id = ?)")
                params.append(owner_user_id)
            where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
            query = f"SELECT * FROM security_alerts{where} ORDER BY id DESC LIMIT ?"
            params.append(limit)
            cur = conn.cursor()
            cur.execute(query, params)
            return [dict(row) for row in cur.fetchall()]

    def resolve_alert(self, alert_id: int, owner_user_id: Optional[int] = None, is_admin: bool = True) -> bool:
        with self.get_connection() as conn:
            if not is_admin and owner_user_id is not None:
                cur = conn.execute(
                    "UPDATE security_alerts SET is_resolved = 1 WHERE id = ? AND owner_user_id = ?",
                    (alert_id, owner_user_id),
                )
            else:
                cur = conn.execute("UPDATE security_alerts SET is_resolved = 1 WHERE id = ?", (alert_id,))
            conn.commit()
            return cur.rowcount > 0

    # --- Per-user Encrypted Credential Vault ---

    def set_user_credential(self, owner_user_id: int, provider: str, key_name: str, plaintext_value: str) -> None:
        enc = encrypt_data(plaintext_value)
        now_iso = datetime.now(timezone.utc).isoformat()
        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO user_credentials (owner_user_id, provider, key_name, encrypted_value, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(owner_user_id, provider, key_name) DO UPDATE SET
                    encrypted_value = excluded.encrypted_value,
                    updated_at = excluded.updated_at;
            """, (owner_user_id, provider.strip().lower(), key_name.strip().lower(), enc, now_iso))
            conn.commit()

    def get_user_credential(self, owner_user_id: int, provider: str, key_name: str) -> Optional[str]:
        with self.get_connection() as conn:
            row = conn.execute(
                "SELECT encrypted_value FROM user_credentials WHERE owner_user_id = ? AND provider = ? AND key_name = ?",
                (owner_user_id, provider.strip().lower(), key_name.strip().lower()),
            ).fetchone()
            return decrypt_data(row["encrypted_value"]) if row else None

    def list_user_credentials(self, owner_user_id: int) -> List[Dict[str, Any]]:
        """List credential metadata only (never returns plaintext or ciphertext values)."""
        with self.get_connection() as conn:
            rows = conn.execute(
                "SELECT id, provider, key_name, updated_at FROM user_credentials WHERE owner_user_id = ? ORDER BY provider, key_name",
                (owner_user_id,),
            ).fetchall()
            return [dict(r) | {"configured": True} for r in rows]

    def delete_user_credential(self, owner_user_id: int, provider: str, key_name: str) -> bool:
        with self.get_connection() as conn:
            cur = conn.execute(
                "DELETE FROM user_credentials WHERE owner_user_id = ? AND provider = ? AND key_name = ?",
                (owner_user_id, provider.strip().lower(), key_name.strip().lower()),
            )
            conn.commit()
            return cur.rowcount > 0

    # --- Per-user MCP Server Configurations ---

    def set_user_mcp_config(self, owner_user_id: int, server_name: str, config: Dict[str, Any], enabled: bool = True) -> None:
        enc = encrypt_data(json.dumps(config))
        now_iso = datetime.now(timezone.utc).isoformat()
        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO user_mcp_configs (owner_user_id, server_name, config_json_encrypted, enabled, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(owner_user_id, server_name) DO UPDATE SET
                    config_json_encrypted = excluded.config_json_encrypted,
                    enabled = excluded.enabled,
                    updated_at = excluded.updated_at;
            """, (owner_user_id, server_name.strip().lower(), enc, 1 if enabled else 0, now_iso))
            conn.commit()

    def list_user_mcp_configs(self, owner_user_id: int) -> List[Dict[str, Any]]:
        with self.get_connection() as conn:
            rows = conn.execute(
                "SELECT id, server_name, config_json_encrypted, enabled, updated_at FROM user_mcp_configs WHERE owner_user_id = ? ORDER BY server_name",
                (owner_user_id,),
            ).fetchall()
        out = []
        for r in rows:
            try:
                cfg = json.loads(decrypt_data(r["config_json_encrypted"]))
            except Exception:
                cfg = {}
            # Mask secret-looking keys before returning to callers/UI.
            masked = {}
            for k, v in (cfg.items() if isinstance(cfg, dict) else []):
                if any(s in str(k).lower() for s in ("key", "token", "secret", "pass", "auth")):
                    masked[k] = "<redacted>" if v else ""
                else:
                    masked[k] = v
            out.append({
                "id": r["id"],
                "server_name": r["server_name"],
                "enabled": bool(r["enabled"]),
                "config": masked,
                "updated_at": r["updated_at"],
            })
        return out

    def delete_user_mcp_config(self, owner_user_id: int, server_name: str) -> bool:
        with self.get_connection() as conn:
            cur = conn.execute(
                "DELETE FROM user_mcp_configs WHERE owner_user_id = ? AND server_name = ?",
                (owner_user_id, server_name.strip().lower()),
            )
            conn.commit()
            return cur.rowcount > 0

    # --- Chat Upload Ownership ---

    def record_chat_upload(
        self,
        stored_name: str,
        owner_user_id: int,
        owner_username: str,
        original_name: str,
        mime_type: str,
        size_bytes: int,
    ) -> None:
        with self.get_connection() as conn:
            conn.execute("""
                INSERT OR REPLACE INTO chat_uploads
                    (stored_name, owner_user_id, owner_username, original_name, mime_type, size_bytes, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?);
            """, (stored_name, owner_user_id, owner_username, original_name, mime_type, int(size_bytes), datetime.now(timezone.utc).isoformat()))
            conn.commit()

    def get_chat_upload(self, stored_name: str) -> Optional[Dict[str, Any]]:
        with self.get_connection() as conn:
            row = conn.execute("SELECT * FROM chat_uploads WHERE stored_name = ?", (stored_name,)).fetchone()
            return dict(row) if row else None

    # --- Persisted Approved-Plan Registry ---

    def register_approved_plan(
        self,
        plan_id: str,
        title: str,
        approved_by: str,
        owner_user_id: Optional[int] = None,
        tool_scope: str = "",
        ttl_seconds: Optional[int] = 86400,
    ) -> None:
        import time as _time
        now = _time.time()
        expires = (now + ttl_seconds) if ttl_seconds else None
        with self.get_connection() as conn:
            conn.execute("""
                INSERT OR REPLACE INTO approved_plans
                    (plan_id, owner_user_id, title, tool_scope, approved_by, status, created_at, expires_at)
                VALUES (?, ?, ?, ?, ?, 'approved', ?, ?);
            """, (plan_id.strip(), owner_user_id, title[:200], tool_scope[:200], approved_by, now, expires))
            conn.commit()

    def is_plan_approved(self, plan_id: str, owner_user_id: Optional[int] = None) -> bool:
        import time as _time
        pid = (plan_id or "").strip()
        if not pid:
            return False
        now = _time.time()
        with self.get_connection() as conn:
            row = conn.execute(
                "SELECT owner_user_id, status, expires_at FROM approved_plans WHERE plan_id = ?",
                (pid,),
            ).fetchone()
        if not row or row["status"] != "approved":
            return False
        if row["expires_at"] is not None and float(row["expires_at"]) < now:
            return False
        if owner_user_id is not None and row["owner_user_id"] is not None:
            return int(row["owner_user_id"]) == int(owner_user_id)
        return True

    def revoke_approved_plan(self, plan_id: str) -> bool:
        with self.get_connection() as conn:
            cur = conn.execute(
                "UPDATE approved_plans SET status = 'revoked' WHERE plan_id = ?",
                ((plan_id or "").strip(),),
            )
            conn.commit()
            return cur.rowcount > 0

    def get_setting(self, key: str, default: str = "") -> str:
        with self.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT setting_value FROM security_settings WHERE setting_key = ?", (key,))
            row = cur.fetchone()
            return row["setting_value"] if row else default

    def set_setting(self, key: str, value: str, category: str = "general"):
        with self.get_connection() as conn:
            conn.execute("""
                INSERT INTO security_settings (setting_key, setting_value, category, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at;
            """, (key, str(value), category, datetime.now(timezone.utc).isoformat()))
            conn.commit()

    def get_all_settings(self) -> Dict[str, str]:
        with self.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT setting_key, setting_value FROM security_settings")
            return {row["setting_key"]: row["setting_value"] for row in cur.fetchall()}


get_security_db = SecurityDatabase.get_instance
