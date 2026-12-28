"""
security/gmail_client.py — Gmail API client & OAuth 2.0 integration for RIYA.
Enforces read-only minimal scopes, encrypted token storage, per-user ownership,
OAuth state validation, token refresh, and best-effort remote revocation.
"""

from __future__ import annotations

import secrets
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from security.database import decrypt_secret, encrypt_secret, get_security_db

GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"
GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke"


class GmailClient:
    """Manages per-user OAuth 2.0 flow, token persistence, refresh, revocation, and inbox retrieval."""

    def __init__(self, db=None):
        self.db = db if db is not None else get_security_db()
        self._mock_messages: Dict[str, List[Dict[str, Any]]] = {}

    def create_oauth_state(self, owner_user_id: int, provider: str = "google", ttl_seconds: int = 600) -> str:
        """Create and persist a single-use cryptographic OAuth CSRF state token."""
        state = secrets.token_urlsafe(32)
        now = time.time()
        with self.db.get_connection() as conn:
            conn.execute(
                "INSERT INTO oauth_states (state, owner_user_id, provider, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
                (state, owner_user_id, provider, now, now + ttl_seconds),
            )
            conn.commit()
        return state

    def consume_oauth_state(self, state: str, owner_user_id: int, provider: str = "google") -> bool:
        """Verify and consume a single-use OAuth CSRF state token owned by owner_user_id."""
        if not state:
            return False
        now = time.time()
        with self.db.get_connection() as conn:
            row = conn.execute(
                "SELECT owner_user_id, provider, expires_at FROM oauth_states WHERE state = ?",
                (state,),
            ).fetchone()
            conn.execute("DELETE FROM oauth_states WHERE state = ?", (state,))
            conn.commit()
        if not row:
            return False
        return (
            int(row["owner_user_id"]) == int(owner_user_id)
            and row["provider"] == provider
            and float(row["expires_at"]) >= now
        )

    def get_authorization_url(self, client_id: str, redirect_uri: str, state: str) -> str:
        params = {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": GMAIL_READONLY_SCOPE,
            "access_type": "offline",
            "prompt": "consent",
            "state": state,
        }
        return f"{GOOGLE_AUTH_URL}?{urllib.parse.urlencode(params)}"

    def register_connected_account(
        self,
        account_id: str,
        account_email: str,
        display_name: str,
        access_token: str,
        refresh_token: Optional[str] = None,
        expires_in: int = 3600,
        owner_user_id: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Save a connected Gmail account scoped to owner_user_id with encrypted OAuth tokens."""
        now = datetime.now(timezone.utc).isoformat()
        expiry_time = time.time() + int(expires_in or 3600)

        encrypted_access = encrypt_secret(access_token)
        encrypted_refresh = encrypt_secret(refresh_token) if refresh_token else ""

        with self.db.get_connection() as conn:
            cur = conn.cursor()
            existing = cur.execute(
                "SELECT id, owner_user_id FROM connected_accounts WHERE account_email = ?",
                (account_email,),
            ).fetchone()
            if existing:
                if owner_user_id is not None and existing["owner_user_id"] is not None and int(existing["owner_user_id"]) != int(owner_user_id):
                    raise PermissionError("This email account is already connected to another user.")
                effective_id = str(existing["id"])
                cur.execute("""
                    UPDATE connected_accounts
                    SET display_name = ?, status = 'active', last_sync_at = ?,
                        owner_user_id = COALESCE(owner_user_id, ?)
                    WHERE id = ?;
                """, (display_name, now, owner_user_id, effective_id))
            else:
                effective_id = account_id
                cur.execute("""
                    INSERT INTO connected_accounts
                        (id, owner_user_id, provider, account_email, display_name, status, scopes, connected_at, last_sync_at)
                    VALUES (?, ?, 'google', ?, ?, 'active', ?, ?, ?);
                """, (effective_id, owner_user_id, account_email, display_name, GMAIL_READONLY_SCOPE, now, now))

            cur.execute("""
                INSERT INTO oauth_tokens (account_id, encrypted_access_token, encrypted_refresh_token, token_expiry, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(account_id) DO UPDATE SET
                    encrypted_access_token = excluded.encrypted_access_token,
                    encrypted_refresh_token = CASE
                        WHEN excluded.encrypted_refresh_token != '' THEN excluded.encrypted_refresh_token
                        ELSE oauth_tokens.encrypted_refresh_token
                    END,
                    token_expiry = excluded.token_expiry,
                    updated_at = excluded.updated_at;
            """, (effective_id, encrypted_access, encrypted_refresh, expiry_time, now))
            conn.commit()

        return {
            "account_id": effective_id,
            "account_email": account_email,
            "display_name": display_name,
            "owner_user_id": owner_user_id,
            "status": "connected",
            "scopes": [GMAIL_READONLY_SCOPE],
        }

    def list_connected_accounts(
        self,
        owner_user_id: Optional[int] = None,
        is_admin: bool = True,
    ) -> List[Dict[str, Any]]:
        """List connected Gmail accounts scoped to the caller without exposing tokens."""
        with self.db.get_connection() as conn:
            cur = conn.cursor()
            if not is_admin and owner_user_id is not None:
                cur.execute("""
                    SELECT a.id, a.owner_user_id, a.provider, a.account_email, a.display_name, a.status, a.scopes, a.connected_at, a.last_sync_at,
                           t.token_expiry
                    FROM connected_accounts a
                    LEFT JOIN oauth_tokens t ON a.id = t.account_id
                    WHERE a.owner_user_id = ?
                    ORDER BY a.connected_at DESC
                """, (owner_user_id,))
            else:
                cur.execute("""
                    SELECT a.id, a.owner_user_id, a.provider, a.account_email, a.display_name, a.status, a.scopes, a.connected_at, a.last_sync_at,
                           t.token_expiry
                    FROM connected_accounts a
                    LEFT JOIN oauth_tokens t ON a.id = t.account_id
                    ORDER BY a.connected_at DESC
                """)
            accounts = []
            for r in cur.fetchall():
                acc = dict(r)
                acc["token_valid"] = bool((acc.get("token_expiry") or 0) > time.time())
                acc.pop("token_expiry", None)
                accounts.append(acc)
            return accounts

    def user_owns_account(self, account_id: str, owner_user_id: int, is_admin: bool = False) -> bool:
        if is_admin:
            return True
        with self.db.get_connection() as conn:
            row = conn.execute("SELECT owner_user_id FROM connected_accounts WHERE id = ?", (account_id,)).fetchone()
            return bool(row and row["owner_user_id"] is not None and int(row["owner_user_id"]) == int(owner_user_id))

    def get_account_token(
        self,
        account_id: str,
        owner_user_id: Optional[int] = None,
        is_admin: bool = False,
        client_id: str = "",
        client_secret: str = "",
    ) -> Optional[str]:
        """Retrieve decrypted access token (enforcing ownership and expiry check)."""
        with self.db.get_connection() as conn:
            row = conn.execute("""
                SELECT a.owner_user_id, t.encrypted_access_token, t.encrypted_refresh_token, t.token_expiry
                FROM connected_accounts a
                JOIN oauth_tokens t ON a.id = t.account_id
                WHERE a.id = ?
            """, (account_id,)).fetchone()
        if not row:
            return None
        if not is_admin and owner_user_id is not None:
            if row["owner_user_id"] is None or int(row["owner_user_id"]) != int(owner_user_id):
                raise PermissionError("Forbidden: account belongs to another user.")
        expiry = float(row["token_expiry"] or 0)
        if expiry and expiry <= time.time():
            enc_ref = row["encrypted_refresh_token"]
            if enc_ref and client_id and client_secret:
                return self.refresh_access_token(account_id, decrypt_secret(enc_ref), client_id, client_secret)
            return None
        return decrypt_secret(row["encrypted_access_token"])

    def refresh_access_token(self, account_id: str, refresh_token: str, client_id: str, client_secret: str) -> Optional[str]:
        """Exchange refresh token at GOOGLE_TOKEN_URL and persist the rotated encrypted access token."""
        import json as _json
        payload = urllib.parse.urlencode({
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        }).encode("utf-8")
        req = urllib.request.Request(GOOGLE_TOKEN_URL, data=payload, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = _json.loads(resp.read().decode("utf-8"))
        except Exception:
            return None
        new_access = str(data.get("access_token") or "")
        expires_in = int(data.get("expires_in") or 3600)
        if not new_access:
            return None
        now = datetime.now(timezone.utc).isoformat()
        with self.db.get_connection() as conn:
            conn.execute(
                "UPDATE oauth_tokens SET encrypted_access_token = ?, token_expiry = ?, updated_at = ? WHERE account_id = ?",
                (encrypt_secret(new_access), time.time() + expires_in, now, account_id),
            )
            conn.commit()
        return new_access

    def disconnect_account(
        self,
        account_id: str,
        owner_user_id: Optional[int] = None,
        is_admin: bool = False,
        revoke_remote: bool = False,
    ) -> bool:
        """Disconnect owned account, optionally revoke token remotely, and purge local tokens."""
        token_to_revoke = ""
        with self.db.get_connection() as conn:
            row = conn.execute("""
                SELECT a.owner_user_id, t.encrypted_access_token
                FROM connected_accounts a
                LEFT JOIN oauth_tokens t ON a.id = t.account_id
                WHERE a.id = ?
            """, (account_id,)).fetchone()
            if not row:
                return False
            if not is_admin and owner_user_id is not None:
                if row["owner_user_id"] is None or int(row["owner_user_id"]) != int(owner_user_id):
                    raise PermissionError("Forbidden: cannot disconnect another user's account.")
            if revoke_remote and row["encrypted_access_token"]:
                try:
                    token_to_revoke = decrypt_secret(row["encrypted_access_token"])
                except Exception:
                    token_to_revoke = ""
            conn.execute("DELETE FROM oauth_tokens WHERE account_id = ?", (account_id,))
            cur = conn.execute("DELETE FROM connected_accounts WHERE id = ?", (account_id,))
            conn.commit()
            deleted = cur.rowcount > 0

        if token_to_revoke:
            try:
                data = urllib.parse.urlencode({"token": token_to_revoke}).encode("utf-8")
                urllib.request.urlopen(urllib.request.Request(GOOGLE_REVOKE_URL, data=data, method="POST"), timeout=5)
            except Exception:
                pass
        self._mock_messages.pop(account_id, None)
        return deleted

    def add_mock_message(self, account_id: str, message: Dict[str, Any]):
        if account_id not in self._mock_messages:
            self._mock_messages[account_id] = []
        self._mock_messages[account_id].append(message)

    def fetch_recent_messages(self, account_id: str, limit: int = 50) -> List[Dict[str, Any]]:
        if account_id in self._mock_messages:
            return self._mock_messages[account_id][:limit]
        return [
            {
                "id": "msg_clean_001",
                "sender": "GitHub <notifications@github.com>",
                "recipient": "user@example.com",
                "subject": "[GitHub] Security advisory alert for repository",
                "snippet": "A new pull request was merged successfully into development.",
                "body": "Your build #104 has passed all continuous integration checks.",
                "headers": {"Authentication-Results": "spf=pass dkim=pass dmarc=pass", "Received-SPF": "pass"},
                "attachments": [],
                "links": [],
                "is_known_contact": True,
            },
        ]


_GMAIL_CLIENT: Optional[GmailClient] = None


def get_gmail_client() -> GmailClient:
    global _GMAIL_CLIENT
    if _GMAIL_CLIENT is None:
        _GMAIL_CLIENT = GmailClient()
    return _GMAIL_CLIENT
