"""
security/boss_bridge.py — Server-to-Server HMAC Bridge for BOSS (Finowise CRM) -> RIYA Option C+.

SECURITY INVARIANTS:
- Disabled (fails closed) unless `RIYA_BOSS_BRIDGE_SECRET` is configured (min 16 chars).
- Verifies HMAC-SHA256 signature over base64url payload using `hmac.compare_digest`.
- Enforces timestamp skew (+/- 60 seconds) and bounded replay nonce cache (TTL 300s).
- Maps BOSS user IDs deterministically to isolated RIYA `admin_users` rows (`boss_<user_id>`)
  so chat_sessions, memory_entries, goals, monitors, approvals, and artifacts stay per-user.
- Least-privilege role mapping:
    BOSS `role == 'admin'` -> RIYA `Admin` (server terminal stays disabled via bridge flag)
    BOSS active employee   -> RIYA `Security Analyst` (read/chat/own approvals; no terminal/files)
- Stores active request's scoped BOSS callback assertion in a ContextVar so RIYA's
  `actions/boss_crm_tools.py` calls back into BOSS strictly on behalf of the caller.
"""
from __future__ import annotations

import base64
import contextvars
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from typing import Any, Dict, Optional, Tuple

ASSERTION_HEADER = "X-RIYA-Boss-Assertion"
_MAX_SKEW_SECONDS = 60.0
_NONCE_TTL_SECONDS = 300.0
_MAX_NONCES = 4096

_NONCE_LOCK = threading.Lock()
_SEEN_NONCES: Dict[str, float] = {}

_BOSS_CTX: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "riya_boss_request_context", default=None
)


def get_bridge_secret() -> str:
    return (os.environ.get("RIYA_BOSS_BRIDGE_SECRET") or "").strip()


def is_bridge_enabled() -> bool:
    return len(get_bridge_secret()) >= 16


def get_boss_base_url() -> str:
    return (os.environ.get("BOSS_INTERNAL_URL") or "http://127.0.0.1:3000").strip().rstrip("/")


def sign_boss_assertion(claims: Dict[str, Any], secret: Optional[str] = None) -> str:
    """Create a signed `payload_b64.hmac_hex` assertion token."""
    key = (secret if secret is not None else get_bridge_secret()).strip()
    if len(key) < 16:
        raise ValueError("RIYA_BOSS_BRIDGE_SECRET must be at least 16 characters.")
    payload = dict(claims)
    payload.setdefault("ts", int(time.time()))
    payload.setdefault("nonce", secrets.token_hex(12))
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(key.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{b64}.{sig}"


def _consume_nonce(nonce: str) -> bool:
    now = time.monotonic()
    with _NONCE_LOCK:
        if len(_SEEN_NONCES) > _MAX_NONCES:
            for k in [k for k, exp in _SEEN_NONCES.items() if exp <= now]:
                _SEEN_NONCES.pop(k, None)
        if nonce in _SEEN_NONCES and _SEEN_NONCES[nonce] > now:
            return False
        _SEEN_NONCES[nonce] = now + _NONCE_TTL_SECONDS
        return True


def verify_boss_assertion(token: str, check_replay: bool = True) -> Tuple[bool, Optional[Dict[str, Any]], str]:
    """Validate HMAC signature, expiry, and nonce. Returns (ok, claims, error)."""
    secret = get_bridge_secret()
    if len(secret) < 16:
        return False, None, "BOSS bridge is not configured (RIYA_BOSS_BRIDGE_SECRET missing)."
    raw = (token or "").strip()
    if "." not in raw:
        return False, None, "Malformed BOSS assertion."
    b64, sig = raw.rsplit(".", 1)
    expected = hmac.new(secret.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig.lower()):
        return False, None, "Invalid BOSS assertion signature."
    try:
        pad = "=" * ((4 - len(b64) % 4) % 4)
        claims = json.loads(base64.urlsafe_b64decode(b64 + pad).decode("utf-8"))
    except Exception:
        return False, None, "Corrupted BOSS assertion payload."
    if not isinstance(claims, dict):
        return False, None, "BOSS assertion payload must be an object."
    if claims.get("active") is False:
        return False, None, "BOSS user account is deactivated."
    boss_uid = str(claims.get("boss_user_id") or "").strip()
    if not boss_uid:
        return False, None, "BOSS assertion missing boss_user_id."
    try:
        ts = float(claims.get("ts") or 0)
    except (TypeError, ValueError):
        return False, None, "BOSS assertion missing valid timestamp."
    if abs(time.time() - ts) > _MAX_SKEW_SECONDS:
        return False, None, "BOSS assertion expired."
    nonce = str(claims.get("nonce") or "").strip()
    if not nonce:
        return False, None, "BOSS assertion missing nonce."
    if check_replay and not _consume_nonce(nonce):
        return False, None, "BOSS assertion replay rejected."
    return True, claims, ""


def ensure_boss_riya_user(claims: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure a deterministic isolated RIYA `admin_users` row exists for this BOSS user."""
    from security.admin_auth import hash_password
    from security.database import get_security_db
    from security.rbac import Role

    boss_uid = str(claims["boss_user_id"]).strip()
    safe_suffix = "".join(ch for ch in boss_uid.lower() if ch.isalnum() or ch in ("_", "-"))[:24] or "user"
    username = f"boss_{safe_suffix}"
    target_role = Role.ADMIN.value if claims.get("boss_is_admin") else Role.SECURITY_ANALYST.value
    now = datetime.now(timezone.utc).isoformat()

    db = get_security_db()
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT id, username, role FROM admin_users WHERE LOWER(username) = LOWER(?)",
            (username,),
        ).fetchone()
        if row:
            uid = int(row["id"])
            if row["role"] != target_role:
                conn.execute(
                    "UPDATE admin_users SET role = ?, updated_at = ? WHERE id = ?",
                    (target_role, now, uid),
                )
                conn.commit()
            return {"user_id": uid, "username": row["username"], "role": target_role}

        # Non-login random password hash — bridge users authenticate exclusively via signed BOSS assertion.
        p_hash, salt = hash_password(secrets.token_urlsafe(32))
        try:
            cur = conn.execute(
                """
                INSERT INTO admin_users
                    (username, password_hash, salt, role, totp_secret, totp_enabled, backup_codes_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, '', 0, '[]', ?, ?)
                """,
                (username, p_hash, salt, target_role, now, now),
            )
            conn.commit()
            return {"user_id": int(cur.lastrowid), "username": username, "role": target_role}
        except sqlite3.IntegrityError:
            # Two first requests for the same person at once: the other one created the row. Use it.
            conn.rollback()
            row = conn.execute(
                "SELECT id, username FROM admin_users WHERE LOWER(username) = LOWER(?)",
                (username,),
            ).fetchone()
            if not row:
                raise
            return {"user_id": int(row["id"]), "username": row["username"], "role": target_role}


def build_bridge_session(claims: Dict[str, Any]) -> Dict[str, Any]:
    """Return a RIYA session dict compatible with `api_router.py` dependencies."""
    riya_user = ensure_boss_riya_user(claims)
    boss_base = str(claims.get("boss_base_url") or get_boss_base_url()).strip().rstrip("/")
    parsed = urllib.parse.urlparse(boss_base)
    # Only allow loopback/local HTTP(S) callback URLs to prevent SSRF via claims.
    if parsed.scheme not in ("http", "https") or parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
        boss_base = get_boss_base_url()

    ctx = {
        "boss_user_id": str(claims["boss_user_id"]),
        "member_id": str(claims.get("member_id") or ""),
        "email": str(claims.get("email") or ""),
        "name": str(claims.get("name") or ""),
        "crm_role": str(claims.get("crm_role") or ""),
        "boss_is_admin": bool(claims.get("boss_is_admin")),
        "scope_label": str(claims.get("scope_label") or ""),
        "boss_base_url": boss_base,
        "riya_user_id": riya_user["user_id"],
        "riya_username": riya_user["username"],
        "via_boss_bridge": True,
    }
    set_boss_context(ctx)
    return {
        "user_id": riya_user["user_id"],
        "username": riya_user["username"],
        "role": riya_user["role"],
        "csrf_token": "",
        "expires_at": time.time() + 300.0,
        "via_boss_bridge": True,
        "boss_context": ctx,
    }


def set_boss_context(ctx: Optional[Dict[str, Any]]) -> contextvars.Token:
    return _BOSS_CTX.set(ctx)


def get_boss_context() -> Optional[Dict[str, Any]]:
    return _BOSS_CTX.get()


def reset_boss_context(token: contextvars.Token) -> None:
    try:
        _BOSS_CTX.reset(token)
    except Exception:
        pass


def reset_nonce_cache_for_tests() -> None:
    with _NONCE_LOCK:
        _SEEN_NONCES.clear()
