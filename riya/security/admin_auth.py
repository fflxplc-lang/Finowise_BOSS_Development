"""
security/admin_auth.py — Multi-User Authentication, 2FA (RFC 6238 TOTP),
session management, rate limiting, and brute-force lockout for RIYA Security.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import struct
import threading
import time
from collections import defaultdict, deque
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Deque, Dict, List, Optional, Tuple

from security.database import decrypt_data, encrypt_data, get_security_db
from security.rbac import Role

# In-memory session cache: session_token -> session_data (re-verified against SQLite on lookup)
_ACTIVE_SESSIONS: Dict[str, Dict[str, Any]] = {}
_CACHE_LOCK = threading.RLock()

_PBKDF2_ITERATIONS_NEW = 310_000
_PBKDF2_ITERATIONS_LEGACY = 100_000
_USERNAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._\-]{2,31}$")
_ENC_PREFIX = "enc:"
_HASH_CODE_PREFIX = "sha256:"

# Precomputed dummy hash to equalize timing on unknown-username lookups.
_DUMMY_SALT = "00" * 16
_DUMMY_HASH = hashlib.pbkdf2_hmac("sha256", b"dummy-password", _DUMMY_SALT.encode("utf-8"), _PBKDF2_ITERATIONS_LEGACY).hex()


@dataclass(frozen=True)
class UserContext:
    """Immutable authenticated user identity propagated through requests and services."""
    user_id: int
    username: str
    role: str
    session_token: str = ""
    csrf_token: str = ""

    @property
    def is_admin(self) -> bool:
        return self.role == Role.ADMIN.value


class AuthRateLimiter:
    """Thread-safe sliding-window per-IP / per-key rate limiter for auth endpoints."""

    def __init__(self, max_attempts: int = 20, window_seconds: int = 60):
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)
        self._lock = threading.Lock()

    def allow(self, key: str) -> Tuple[bool, int]:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            dq = self._hits[key]
            while dq and dq[0] < cutoff:
                dq.popleft()
            if len(dq) >= self.max_attempts:
                retry_after = max(1, int(self.window_seconds - (now - dq[0])))
                return False, retry_after
            dq.append(now)
            return True, 0

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


_AUTH_RATE_LIMITER = AuthRateLimiter(max_attempts=20, window_seconds=60)


def get_auth_rate_limiter() -> AuthRateLimiter:
    return _AUTH_RATE_LIMITER


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _encrypt_totp_secret(secret_b32: str) -> str:
    if not secret_b32:
        return ""
    if secret_b32.startswith(_ENC_PREFIX):
        return secret_b32
    return f"{_ENC_PREFIX}{encrypt_data(secret_b32)}"


def decrypt_totp_secret(stored: Optional[str]) -> str:
    """Decrypt stored TOTP secret, transparently supporting legacy plaintext rows."""
    if not stored:
        return ""
    if stored.startswith(_ENC_PREFIX):
        return decrypt_data(stored[len(_ENC_PREFIX):])
    return stored


def hash_backup_code(code: str) -> str:
    clean = code.strip().upper()
    return f"{_HASH_CODE_PREFIX}{hashlib.sha256(clean.encode('utf-8')).hexdigest()}"


def _consume_backup_code(backup_codes: List[str], candidate: str) -> Tuple[bool, List[str]]:
    clean = candidate.strip().upper()
    cand_hash = hash_backup_code(clean)
    for idx, stored in enumerate(backup_codes):
        if stored.startswith(_HASH_CODE_PREFIX):
            if hmac.compare_digest(stored, cand_hash):
                return True, backup_codes[:idx] + backup_codes[idx + 1:]
        else:
            if hmac.compare_digest(str(stored).strip().upper(), clean):
                return True, backup_codes[:idx] + backup_codes[idx + 1:]
    return False, backup_codes


def hash_password(password: str, salt: Optional[str] = None, iterations: int = _PBKDF2_ITERATIONS_NEW) -> Tuple[str, str]:
    """Hash password with PBKDF2-HMAC-SHA256 and salt."""
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations)
    return f"pbkdf2_sha256${iterations}${dk.hex()}", salt


def verify_password(password: str, password_hash: str, salt: str) -> bool:
    """Verify password against stored PBKDF2 hash (supports legacy bare-hex and tagged formats)."""
    if not password_hash or not salt:
        return False
    if password_hash.startswith("pbkdf2_sha256$"):
        parts = password_hash.split("$", 2)
        if len(parts) != 3:
            return False
        try:
            iters = int(parts[1])
        except ValueError:
            return False
        expected_hex = parts[2]
    else:
        iters = _PBKDF2_ITERATIONS_LEGACY
        expected_hex = password_hash
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), iters)
    return hmac.compare_digest(dk.hex(), expected_hex)


def validate_password_policy(password: str) -> Optional[str]:
    """Return error string if password violates baseline policy, else None."""
    if not password or len(password) < 10:
        return "Password must be at least 10 characters long."
    if password.lower() in ("password123", "bosssecure2026!", "admin123456"):
        return "Password is too common. Choose a stronger passphrase."
    if not any(c.isdigit() for c in password) or not any(c.isalpha() for c in password):
        return "Password must include both letters and digits."
    return None


def generate_totp_secret() -> str:
    """Generate a random 160-bit Base32 secret for TOTP."""
    raw = secrets.token_bytes(20)
    return base64.b32encode(raw).decode("utf-8").replace("=", "")


def get_totp_code(secret_b32: str, for_time: Optional[int] = None) -> str:
    """Calculate 6-digit TOTP code according to RFC 6238 / RFC 4226."""
    plain_secret = decrypt_totp_secret(secret_b32)
    if for_time is None:
        for_time = int(time.time())
    counter = for_time // 30
    pad = (8 - len(plain_secret) % 8) % 8
    key = base64.b32decode(plain_secret.upper() + "=" * pad)
    msg = struct.pack(">Q", counter)
    h = hmac.new(key, msg, hashlib.sha1).digest()
    offset = h[-1] & 0x0F
    code = (struct.unpack(">I", h[offset:offset + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return str(code).zfill(6)


def verify_totp_code(
    secret_b32: str,
    code: str,
    window: int = 1,
    for_time: Optional[int] = None,
    last_used_step: int = 0,
) -> Tuple[bool, int]:
    """Verify TOTP code within ±window drift and prevent replay of last_used_step."""
    plain_secret = decrypt_totp_secret(secret_b32)
    if not plain_secret or not code:
        return False, 0
    if for_time is None:
        for_time = int(time.time())
    clean_code = str(code).strip()
    if not clean_code.isdigit() or len(clean_code) != 6:
        return False, 0
    base_step = for_time // 30
    for offset in range(-window, window + 1):
        step = base_step + offset
        if last_used_step and step <= last_used_step:
            continue
        expected = get_totp_code(plain_secret, step * 30)
        if hmac.compare_digest(expected, clean_code):
            return True, step
    return False, 0


def generate_backup_codes(count: int = 8) -> Tuple[List[str], List[str]]:
    """Return (plaintext_codes_for_user, hashed_codes_for_db)."""
    plain = [secrets.token_hex(4).upper() for _ in range(count)]
    hashed = [hash_backup_code(c) for c in plain]
    return plain, hashed


class AdminAuthService:
    """Handles multi-user auth, 2FA verification, session lifecycle, RBAC users, and lockouts."""

    def __init__(self, db=None):
        self.db = db if db is not None else get_security_db()
        self._bootstrap_admin_from_env()

    def _bootstrap_admin_from_env(self) -> None:
        """
        Never seed a hardcoded default password.
        Only bootstrap an initial Admin account if admin_users is empty AND
        RIYA_BOOTSTRAP_ADMIN_PASSWORD is explicitly provided in the environment.
        """
        bootstrap_pw = os.environ.get("RIYA_BOOTSTRAP_ADMIN_PASSWORD", "").strip()
        if not bootstrap_pw:
            return
        bootstrap_user = os.environ.get("RIYA_BOOTSTRAP_ADMIN_USER", "admin").strip().lower()
        if not _USERNAME_RE.match(bootstrap_user):
            return
        with self.db.get_connection() as conn:
            count = conn.execute("SELECT COUNT(*) as count FROM admin_users").fetchone()["count"]
            if count == 0:
                p_hash, salt = hash_password(bootstrap_pw)
                secret = generate_totp_secret()
                _, hashed_backup = generate_backup_codes()
                now = datetime.now(timezone.utc).isoformat()
                conn.execute("""
                    INSERT INTO admin_users
                        (username, password_hash, salt, role, totp_secret, totp_enabled, backup_codes_json, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?);
                """, (bootstrap_user, p_hash, salt, Role.ADMIN.value, _encrypt_totp_secret(secret), json.dumps(hashed_backup), now, now))
                conn.commit()

    def _lockout_policy(self) -> Tuple[int, int]:
        try:
            max_attempts = max(3, int(self.db.get_setting("max_failed_logins", "5")))
        except ValueError:
            max_attempts = 5
        try:
            lock_mins = max(1, int(self.db.get_setting("lockout_duration_minutes", "15")))
        except ValueError:
            lock_mins = 15
        return max_attempts, lock_mins * 60

    def _sweep_expired_cache(self, now: float) -> None:
        with _CACHE_LOCK:
            expired = [k for k, v in _ACTIVE_SESSIONS.items() if v.get("expires_at", 0) < now]
            for k in expired:
                _ACTIVE_SESSIONS.pop(k, None)

    # --- Registration & User Management ---

    def register_user(self, username: str, password: str, ip_address: str = "", user_agent: str = "") -> Dict[str, Any]:
        """Public self-registration: ALWAYS creates lowest-privilege Viewer role."""
        return self.create_user(
            username=username,
            password=password,
            role=Role.VIEWER.value,
            enable_2fa=False,
            actor_username=username,
            ip_address=ip_address,
            user_agent=user_agent,
        )

    def create_user(
        self,
        username: str,
        password: str,
        role: str = Role.VIEWER.value,
        enable_2fa: bool = False,
        actor_username: str = "system",
        ip_address: str = "",
        user_agent: str = "",
    ) -> Dict[str, Any]:
        clean_user = (username or "").strip().lower()
        if not _USERNAME_RE.match(clean_user):
            return {"success": False, "error": "Username must be 3-32 chars (letters, numbers, ., _, -)."}
        pw_err = validate_password_policy(password)
        if pw_err:
            return {"success": False, "error": pw_err}
        try:
            valid_role = Role(role).value
        except ValueError:
            return {"success": False, "error": f"Invalid role '{role}'."}

        p_hash, salt = hash_password(password)
        now = datetime.now(timezone.utc).isoformat()
        totp_secret_plain = generate_totp_secret() if enable_2fa else ""
        totp_stored = _encrypt_totp_secret(totp_secret_plain) if enable_2fa else None
        plain_backup: List[str] = []
        hashed_backup: List[str] = []
        if enable_2fa:
            plain_backup, hashed_backup = generate_backup_codes()

        with self.db.get_connection() as conn:
            existing = conn.execute("SELECT id FROM admin_users WHERE LOWER(username) = ?", (clean_user,)).fetchone()
            if existing:
                return {"success": False, "error": "Unable to register account with those details."}
            cur = conn.execute("""
                INSERT INTO admin_users
                    (username, password_hash, salt, role, totp_secret, totp_enabled, backup_codes_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
            """, (clean_user, p_hash, salt, valid_role, totp_stored, 1 if enable_2fa else 0, json.dumps(hashed_backup), now, now))
            user_id = int(cur.lastrowid)
            conn.commit()

        self.db.log_auth_event("user_created", clean_user, ip_address, user_agent, "success", f"role={valid_role}, by={actor_username}")
        res: Dict[str, Any] = {
            "success": True,
            "user_id": user_id,
            "username": clean_user,
            "role": valid_role,
            "totp_enabled": bool(enable_2fa),
        }
        if enable_2fa:
            res["totp_secret"] = totp_secret_plain
            res["backup_codes"] = plain_backup
        return res

    def list_users(self) -> List[Dict[str, Any]]:
        with self.db.get_connection() as conn:
            rows = conn.execute("""
                SELECT id, username, role, totp_enabled, failed_attempts, locked_until, created_at, updated_at
                FROM admin_users ORDER BY id ASC
            """).fetchall()
            now = time.time()
            out = []
            for r in rows:
                d = dict(r)
                d["totp_enabled"] = bool(d["totp_enabled"])
                d["locked"] = bool(d.get("locked_until") and d["locked_until"] > now)
                out.append(d)
            return out

    def update_user_role(self, target_user_id: int, new_role: str, actor_username: str) -> Dict[str, Any]:
        try:
            valid_role = Role(new_role).value
        except ValueError:
            return {"success": False, "error": f"Invalid role '{new_role}'."}
        now = datetime.now(timezone.utc).isoformat()
        with self.db.get_connection() as conn:
            cur = conn.execute(
                "UPDATE admin_users SET role = ?, updated_at = ? WHERE id = ?",
                (valid_role, now, target_user_id),
            )
            conn.commit()
            if cur.rowcount == 0:
                return {"success": False, "error": "User not found."}
        self.revoke_user_sessions(target_user_id)
        self.db.log_admin_activity(actor_username, "update_user_role", f"user_{target_user_id}", {"role": valid_role})
        return {"success": True, "user_id": target_user_id, "role": valid_role}

    def revoke_user_sessions(self, target_user_id: int) -> int:
        now = time.time()
        with self.db.get_connection() as conn:
            cur = conn.execute(
                "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (now, target_user_id),
            )
            conn.commit()
            count = int(cur.rowcount or 0)
        with _CACHE_LOCK:
            to_drop = [k for k, v in _ACTIVE_SESSIONS.items() if v.get("user_id") == target_user_id]
            for k in to_drop:
                _ACTIVE_SESSIONS.pop(k, None)
        return count

    def delete_user(self, target_user_id: int, actor_user_id: int, actor_username: str) -> Dict[str, Any]:
        if target_user_id == actor_user_id:
            return {"success": False, "error": "Admins cannot delete their own account."}
        self.revoke_user_sessions(target_user_id)
        with self.db.get_connection() as conn:
            cur = conn.execute("DELETE FROM admin_users WHERE id = ?", (target_user_id,))
            conn.commit()
            if cur.rowcount == 0:
                return {"success": False, "error": "User not found."}
        self.db.log_admin_activity(actor_username, "delete_user", f"user_{target_user_id}")
        return {"success": True, "user_id": target_user_id}

    def change_password(self, user_id: int, current_password: str, new_password: str) -> Dict[str, Any]:
        pw_err = validate_password_policy(new_password)
        if pw_err:
            return {"success": False, "error": pw_err}
        with self.db.get_connection() as conn:
            row = conn.execute("SELECT username, password_hash, salt FROM admin_users WHERE id = ?", (user_id,)).fetchone()
            if not row:
                return {"success": False, "error": "User not found."}
            if not verify_password(current_password, row["password_hash"], row["salt"]):
                return {"success": False, "error": "Current password is incorrect."}
            p_hash, salt = hash_password(new_password)
            now = datetime.now(timezone.utc).isoformat()
            conn.execute(
                "UPDATE admin_users SET password_hash = ?, salt = ?, updated_at = ? WHERE id = ?",
                (p_hash, salt, now, user_id),
            )
            conn.commit()
        self.revoke_user_sessions(user_id)
        return {"success": True, "message": "Password changed. Please sign in again."}

    def enable_totp(self, user_id: int, secret_b32: str, code: str) -> Dict[str, Any]:
        ok, step = verify_totp_code(secret_b32, code)
        if not ok:
            return {"success": False, "error": "Invalid verification code."}
        plain_backup, hashed_backup = generate_backup_codes()
        now = datetime.now(timezone.utc).isoformat()
        with self.db.get_connection() as conn:
            conn.execute(
                "UPDATE admin_users SET totp_secret = ?, totp_enabled = 1, last_totp_step = ?, backup_codes_json = ?, updated_at = ? WHERE id = ?",
                (_encrypt_totp_secret(secret_b32), step, json.dumps(hashed_backup), now, user_id),
            )
            conn.commit()
        return {"success": True, "totp_enabled": True, "backup_codes": plain_backup}

    def regenerate_backup_codes(self, user_id: int) -> Dict[str, Any]:
        plain_backup, hashed_backup = generate_backup_codes()
        now = datetime.now(timezone.utc).isoformat()
        with self.db.get_connection() as conn:
            conn.execute(
                "UPDATE admin_users SET backup_codes_json = ?, updated_at = ? WHERE id = ?",
                (json.dumps(hashed_backup), now, user_id),
            )
            conn.commit()
        return {"success": True, "backup_codes": plain_backup}

    # --- Login / 2FA / Session Lifecycle ---

    def login_step1(self, username: str, password: str, ip_address: str = "", user_agent: str = "") -> Dict[str, Any]:
        """Verify username & password with constant-time dummy work and configurable lockout."""
        username = (username or "").strip().lower()
        now = time.time()
        self._sweep_expired_cache(now)
        max_attempts, lock_duration_s = self._lockout_policy()

        with self.db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT * FROM admin_users WHERE LOWER(username) = ?", (username,))
            user = cur.fetchone()

            if not user:
                # Equalize timing to mitigate username enumeration.
                verify_password(password or "", _DUMMY_HASH, _DUMMY_SALT)
                self.db.log_auth_event("login_failed", username, ip_address, user_agent, "failure", "Invalid credentials")
                return {"success": False, "error": "Invalid username or password"}

            user = dict(user)
            if user["locked_until"] and user["locked_until"] > now:
                remaining_mins = int((user["locked_until"] - now) / 60) + 1
                self.db.log_auth_event("login_blocked", username, ip_address, user_agent, "blocked", f"Account locked ({remaining_mins}m left)")
                return {"success": False, "error": f"Account is temporarily locked due to multiple failed attempts. Try again in {remaining_mins} minutes."}

            if not verify_password(password or "", user["password_hash"], user["salt"]):
                cur.execute("UPDATE admin_users SET failed_attempts = failed_attempts + 1 WHERE id = ?", (user["id"],))
                failed = int(cur.execute("SELECT failed_attempts FROM admin_users WHERE id = ?", (user["id"],)).fetchone()[0])
                locked_until = 0.0
                if failed >= max_attempts:
                    locked_until = now + lock_duration_s
                    cur.execute("UPDATE admin_users SET locked_until = ? WHERE id = ?", (locked_until, user["id"]))
                conn.commit()
                if failed >= max_attempts:
                    self.db.create_alert(
                        alert_type="brute_force_lockout",
                        severity="HIGH",
                        title=f"Admin account locked: {user['username']}",
                        description=f"Account '{user['username']}' locked for {lock_duration_s // 60} minutes after {failed} failed password attempts.",
                        details={"username": user["username"], "ip_address": ip_address, "attempts": failed},
                        owner_user_id=user["id"],
                    )
                self.db.log_auth_event("login_failed", username, ip_address, user_agent, "failure", f"Incorrect password (attempt {failed}/{max_attempts})")
                return {"success": False, "error": "Invalid username or password"}

            if user["totp_enabled"]:
                temp_token = secrets.token_urlsafe(32)
                csrf_token = secrets.token_urlsafe(32)
                expires_at = now + 300
                pending_data = {
                    "stage": "2fa_pending",
                    "user_id": user["id"],
                    "username": user["username"],
                    "role": user["role"],
                    "csrf_token": csrf_token,
                    "ip_address": ip_address,
                    "user_agent": user_agent,
                    "created_at": now,
                    "expires_at": expires_at,
                    "failed_2fa_attempts": 0,
                }
                with _CACHE_LOCK:
                    _ACTIVE_SESSIONS[temp_token] = pending_data
                conn.execute("""
                    INSERT OR REPLACE INTO sessions
                        (token_hash, user_id, username, role, csrf_token, stage, failed_2fa_attempts, ip_address, user_agent, created_at, expires_at, revoked_at)
                    VALUES (?, ?, ?, ?, ?, '2fa_pending', 0, ?, ?, ?, ?, NULL);
                """, (_hash_token(temp_token), user["id"], user["username"], user["role"], csrf_token, ip_address, user_agent, now, expires_at))
                conn.commit()
                return {
                    "success": True,
                    "requires_2fa": True,
                    "temp_token": temp_token,
                    "message": "Enter your 6-digit authenticator code or emergency backup code.",
                }

            # Reset failed attempts even when 2FA is disabled
            cur.execute("UPDATE admin_users SET failed_attempts = 0, locked_until = 0 WHERE id = ?", (user["id"],))
            conn.commit()
            self.db.log_auth_event("login_success", user["username"], ip_address, user_agent, "success", "Password verified (2FA disabled)")
            return self._create_session(user, ip_address, user_agent)

    def login_step2_2fa(self, temp_token: str, code: str, ip_address: str = "", user_agent: str = "") -> Dict[str, Any]:
        """Verify 2FA TOTP code (with replay protection) or single-use backup code."""
        now = time.time()
        tok_hash = _hash_token(temp_token)
        max_attempts, lock_duration_s = self._lockout_policy()

        with self.db.get_connection() as conn:
            row = conn.execute(
                "SELECT * FROM sessions WHERE token_hash = ? AND stage = '2fa_pending' AND revoked_at IS NULL",
                (tok_hash,),
            ).fetchone()
            pending = dict(row) if row else None
            if not pending or pending.get("expires_at", 0) < now:
                with _CACHE_LOCK:
                    _ACTIVE_SESSIONS.pop(temp_token, None)
                conn.execute("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?", (now, tok_hash))
                conn.commit()
                return {"success": False, "error": "2FA session expired. Please log in again."}

            user_id = pending["user_id"]
            cur = conn.cursor()
            user_row = cur.execute("SELECT * FROM admin_users WHERE id = ?", (user_id,)).fetchone()
            if not user_row:
                return {"success": False, "error": "User not found"}
            user = dict(user_row)

            if user.get("locked_until") and user["locked_until"] > now:
                with _CACHE_LOCK:
                    _ACTIVE_SESSIONS.pop(temp_token, None)
                conn.execute("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?", (now, tok_hash))
                conn.commit()
                return {"success": False, "error": "Account is temporarily locked due to failed attempts."}

            last_step = int(user.get("last_totp_step") or 0)
            totp_valid, matched_step = verify_totp_code(user["totp_secret"], code, last_used_step=last_step)
            backup_used = False

            if not totp_valid:
                backup_codes = json.loads(user["backup_codes_json"] or "[]")
                matched, remaining = _consume_backup_code(backup_codes, code)
                if matched:
                    cur.execute("UPDATE admin_users SET backup_codes_json = ? WHERE id = ?", (json.dumps(remaining), user_id))
                    backup_used = True
                    totp_valid = True

            if not totp_valid:
                # Atomic SQL increment avoids concurrent brute-force race.
                cur.execute("UPDATE sessions SET failed_2fa_attempts = failed_2fa_attempts + 1 WHERE token_hash = ?", (tok_hash,))
                attempts = int(cur.execute("SELECT failed_2fa_attempts FROM sessions WHERE token_hash = ?", (tok_hash,)).fetchone()[0])
                if attempts >= max_attempts:
                    with _CACHE_LOCK:
                        _ACTIVE_SESSIONS.pop(temp_token, None)
                    locked_until = now + lock_duration_s
                    cur.execute("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?", (now, tok_hash))
                    cur.execute("UPDATE admin_users SET failed_attempts = failed_attempts + 1, locked_until = ? WHERE id = ?", (locked_until, user_id))
                    conn.commit()
                    self.db.create_alert(
                        alert_type="2fa_brute_force_lockout",
                        severity="HIGH",
                        title=f"2FA challenge locked: {user['username']}",
                        description=f"2FA token revoked and account locked for {lock_duration_s // 60} minutes after {attempts} invalid codes.",
                        details={"username": user["username"], "ip_address": ip_address, "attempts": attempts},
                        owner_user_id=user_id,
                    )
                    self.db.log_auth_event("2fa_locked", user["username"], ip_address, user_agent, "blocked", "2FA challenge invalidated")
                    return {"success": False, "error": "Too many invalid 2FA codes. Challenge invalidated; please log in again."}
                conn.commit()
                self.db.log_auth_event("2fa_failed", user["username"], ip_address, user_agent, "failure", f"Invalid 2FA code (attempt {attempts}/{max_attempts})")
                return {"success": False, "error": "Invalid 2FA code. Please check your authenticator app or backup code."}

            with _CACHE_LOCK:
                _ACTIVE_SESSIONS.pop(temp_token, None)
            cur.execute("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?", (now, tok_hash))
            if matched_step:
                cur.execute(
                    "UPDATE admin_users SET failed_attempts = 0, locked_until = 0, last_totp_step = ? WHERE id = ?",
                    (matched_step, user_id),
                )
            else:
                cur.execute("UPDATE admin_users SET failed_attempts = 0, locked_until = 0 WHERE id = ?", (user_id,))
            conn.commit()

            msg = "2FA verified via backup code" if backup_used else "2FA verified successfully"
            self.db.log_auth_event("login_success", user["username"], ip_address, user_agent, "success", msg)
            return self._create_session(user, ip_address, user_agent)

    def _create_session(self, user: Dict[str, Any], ip_address: str, user_agent: str) -> Dict[str, Any]:
        """Generate authenticated session token and persist in SQLite + cache."""
        now = time.time()
        session_timeout = int(self.db.get_setting("session_timeout_minutes", "720")) * 60
        session_token = secrets.token_urlsafe(32)
        csrf_token = secrets.token_urlsafe(32)
        expires_at = now + session_timeout

        session_data = {
            "session_token": session_token,
            "csrf_token": csrf_token,
            "user_id": int(user["id"]),
            "username": user["username"],
            "role": user["role"],
            "ip_address": ip_address,
            "user_agent": user_agent,
            "created_at": now,
            "expires_at": expires_at,
            "stage": "active",
        }
        with _CACHE_LOCK:
            _ACTIVE_SESSIONS[session_token] = session_data
        with self.db.get_connection() as conn:
            conn.execute("""
                INSERT OR REPLACE INTO sessions
                    (token_hash, user_id, username, role, csrf_token, stage, failed_2fa_attempts, ip_address, user_agent, created_at, expires_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, NULL);
            """, (_hash_token(session_token), user["id"], user["username"], user["role"], csrf_token, ip_address, user_agent, now, expires_at))
            conn.commit()

        self.db.log_admin_activity(
            username=user["username"],
            action="login",
            target="admin_dashboard",
            details={"ip_address": ip_address, "role": user["role"]},
            ip_address=ip_address,
            user_id=user["id"],
        )

        return {
            "success": True,
            "session_token": session_token,
            "csrf_token": csrf_token,
            "user_id": int(user["id"]),
            "username": user["username"],
            "role": user["role"],
            "expires_at": expires_at,
            "message": f"Welcome, {user['username']}! Authenticated as {user['role']}.",
        }

    def validate_session(self, session_token: str) -> Optional[Dict[str, Any]]:
        """Validate session token against SQLite (so revocations/role changes apply immediately)."""
        if not session_token:
            return None
        now = time.time()
        tok_hash = _hash_token(session_token)
        with self.db.get_connection() as conn:
            row = conn.execute("""
                SELECT s.*, u.role AS current_role, u.locked_until AS user_locked_until, u.username AS current_username
                FROM sessions s
                JOIN admin_users u ON u.id = s.user_id
                WHERE s.token_hash = ? AND s.stage = 'active' AND s.revoked_at IS NULL
            """, (tok_hash,)).fetchone()
            if not row:
                with _CACHE_LOCK:
                    _ACTIVE_SESSIONS.pop(session_token, None)
                return None
            r = dict(row)
            if r.get("expires_at", 0) < now:
                conn.execute("UPDATE sessions SET revoked_at = ? WHERE token_hash = ?", (now, tok_hash))
                conn.commit()
                with _CACHE_LOCK:
                    _ACTIVE_SESSIONS.pop(session_token, None)
                return None
            if r.get("user_locked_until") and r["user_locked_until"] > now:
                return None
            session = {
                "session_token": session_token,
                "csrf_token": r["csrf_token"],
                "user_id": int(r["user_id"]),
                "username": r["current_username"],
                "role": r["current_role"],
                "ip_address": r.get("ip_address", ""),
                "user_agent": r.get("user_agent", ""),
                "created_at": r["created_at"],
                "expires_at": r["expires_at"],
                "stage": r["stage"],
            }
            with _CACHE_LOCK:
                _ACTIVE_SESSIONS[session_token] = session
            return session

    def logout(self, session_token: str, ip_address: str = "") -> bool:
        """Terminate active session in both memory and SQLite."""
        now = time.time()
        with _CACHE_LOCK:
            session = _ACTIVE_SESSIONS.pop(session_token, None)
        with self.db.get_connection() as conn:
            if session is None and session_token:
                row = conn.execute(
                    "SELECT user_id, username FROM sessions WHERE token_hash = ?",
                    (_hash_token(session_token),),
                ).fetchone()
                if row:
                    session = dict(row)
            cur = conn.execute(
                "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
                (now, _hash_token(session_token)),
            )
            conn.commit()
            revoked_in_db = cur.rowcount > 0
        if session or revoked_in_db:
            self.db.log_admin_activity(
                username=(session or {}).get("username", "unknown"),
                action="logout",
                target="admin_dashboard",
                details={"ip_address": ip_address},
                ip_address=ip_address,
                user_id=(session or {}).get("user_id"),
            )
            return True
        return False

    def get_user_totp_setup(self, username: str) -> Optional[Dict[str, Any]]:
        """Get or generate TOTP secret and provisioning URI for setup (case-insensitive)."""
        clean_user = (username or "").strip().lower()
        with self.db.get_connection() as conn:
            cur = conn.cursor()
            cur.execute("SELECT id, username, totp_secret, totp_enabled FROM admin_users WHERE LOWER(username) = ?", (clean_user,))
            user = cur.fetchone()
            if not user:
                return None
            user = dict(user)
            secret = decrypt_totp_secret(user["totp_secret"])
            if not secret:
                secret = generate_totp_secret()
                cur.execute(
                    "UPDATE admin_users SET totp_secret = ? WHERE id = ?",
                    (_encrypt_totp_secret(secret), user["id"]),
                )
                conn.commit()
            uri = f"otpauth://totp/RIYA%20Security:{user['username']}?secret={secret}&issuer=RIYA%20Security"
            return {
                "username": user["username"],
                "totp_secret": secret,
                "provisioning_uri": uri,
                "totp_enabled": bool(user["totp_enabled"]),
            }


_AUTH_SERVICE: Optional[AdminAuthService] = None


def get_admin_auth_service() -> AdminAuthService:
    global _AUTH_SERVICE
    if _AUTH_SERVICE is None:
        _AUTH_SERVICE = AdminAuthService()
    return _AUTH_SERVICE
