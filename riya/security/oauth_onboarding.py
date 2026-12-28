"""
security/oauth_onboarding.py — Secure, read-only OAuth 2.0 onboarding helper for RIYA.

Features:
  - Inspects config/oauth_integrations.example.json and live env vars (presence ONLY —
    NEVER prints, logs, or returns client secrets, refresh tokens, or access tokens).
  - Generates PKCE (S256) + CSRF state authorization URLs using minimal read-only scopes
    for Gmail, Google Calendar, Google Drive, GitHub, Slack, and Notion.
  - Refuses external API calls unless explicit user authorization & real tokens exist.

CLI:
  python -m security.oauth_onboarding
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional

CONFIG_TEMPLATE_PATH = Path(__file__).resolve().parents[1] / "config" / "oauth_integrations.example.json"


def _load_template() -> Dict[str, Any]:
    if not CONFIG_TEMPLATE_PATH.is_file():
        return {}
    return json.loads(CONFIG_TEMPLATE_PATH.read_text(encoding="utf-8")).get("integrations") or {}


def _is_env_set(name: str) -> bool:
    v = str(os.environ.get(name) or "").strip()
    return bool(v and v.lower() not in ("placeholder", "replace_with_your_key", "none", "null", "false"))


def get_oauth_onboarding_status() -> Dict[str, Any]:
    """Return secret-free onboarding readiness for all 6 external OAuth integrations."""
    specs = _load_template()
    results: List[Dict[str, Any]] = []
    for key, spec in specs.items():
        req_env = list(spec.get("required_env") or [])
        present = [e for e in req_env if _is_env_set(e)]
        missing = [e for e in req_env if not _is_env_set(e)]
        ready = len(missing) == 0 and len(req_env) > 0
        results.append({
            "id": key,
            "name": spec.get("display_name", key),
            "auth_type": spec.get("auth_type", "oauth2"),
            "minimal_scopes": list(spec.get("scopes") or []),
            "required_env_status": {e: ("SET" if e in present else "NOT_SET") for e in req_env},
            "ready_for_api_calls": ready,
            "status": "READY_FOR_USER_CONSENT_TEST" if ready else "PENDING_USER_AUTHORIZATION",
            "missing_env_vars": missing,
        })
    return {
        "total": len(results),
        "ready_count": sum(1 for r in results if r["ready_for_api_calls"]),
        "pending_count": sum(1 for r in results if not r["ready_for_api_calls"]),
        "secrets_exposed": False,
        "integrations": results,
    }


def generate_pkce_pair() -> Dict[str, str]:
    """Generate RFC 7636 PKCE verifier + S256 code_challenge."""
    verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return {"code_verifier": verifier, "code_challenge": challenge, "code_challenge_method": "S256"}


def build_authorization_url(
    integration_id: str,
    client_id: str,
    redirect_uri: str,
    state: Optional[str] = None,
    use_pkce: bool = True,
) -> Dict[str, Any]:
    """Build a minimal-scope OAuth 2.0 authorization URL without making any network call."""
    specs = _load_template()
    spec = specs.get(integration_id)
    if not spec:
        raise ValueError(f"Unknown integration '{integration_id}'. Valid: {', '.join(sorted(specs))}")
    if not client_id or not redirect_uri:
        raise ValueError("Both client_id and redirect_uri are required.")

    csrf_state = state or secrets.token_urlsafe(32)
    scopes = list(spec.get("scopes") or [])
    params: Dict[str, str] = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(scopes),
        "state": csrf_state,
    }
    if integration_id in ("gmail", "google_calendar", "google_drive"):
        params["access_type"] = "offline"
        params["prompt"] = "consent"
    pkce = None
    if use_pkce and integration_id in ("gmail", "google_calendar", "google_drive", "github"):
        pkce = generate_pkce_pair()
        params["code_challenge"] = pkce["code_challenge"]
        params["code_challenge_method"] = pkce["code_challenge_method"]

    url = f"{spec['auth_url']}?{urllib.parse.urlencode(params)}"
    return {
        "integration_id": integration_id,
        "authorization_url": url,
        "state": csrf_state,
        "minimal_scopes": scopes,
        "pkce_enabled": pkce is not None,
        "note": "No network call made; user must open authorization_url and grant consent.",
    }


def verify_pkce_verifier(code_verifier: str, expected_challenge: str) -> bool:
    """Verify an RFC 7636 PKCE verifier against its S256 code_challenge (constant-time)."""
    if not code_verifier or not expected_challenge:
        return False
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    actual = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return secrets.compare_digest(actual, expected_challenge)


def create_persisted_oauth_state(owner_user_id: int, provider: str, ttl_seconds: int = 600) -> str:
    """Persist a single-use cryptographic OAuth CSRF state token scoped to owner_user_id."""
    import time
    from security.database import get_security_db
    state = secrets.token_urlsafe(32)
    now = time.time()
    db = get_security_db()
    with db.get_connection() as conn:
        conn.execute(
            "INSERT INTO oauth_states (state, owner_user_id, provider, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
            (state, int(owner_user_id), str(provider), now, now + int(ttl_seconds)),
        )
        conn.commit()
    return state


def consume_persisted_oauth_state(state: str, owner_user_id: int, provider: str) -> bool:
    """Validate & atomically consume a single-use CSRF state (prevents replay & cross-user hijack)."""
    import time
    from security.database import get_security_db
    if not state:
        return False
    now = time.time()
    db = get_security_db()
    with db.get_connection() as conn:
        row = conn.execute(
            "SELECT owner_user_id, provider, expires_at FROM oauth_states WHERE state = ?",
            (state,),
        ).fetchone()
        if row is not None and int(row["owner_user_id"]) == int(owner_user_id) and str(row["provider"]) == str(provider):
            conn.execute("DELETE FROM oauth_states WHERE state = ?", (state,))
            conn.commit()
            return float(row["expires_at"]) >= now
    return False


def store_encrypted_oauth_token(
    account_id: str,
    provider: str,
    access_token: str,
    refresh_token: str = "",
    expires_in: int = 3600,
    scope: str = "",
) -> Dict[str, Any]:
    """Store encrypted OAuth tokens in SQLite oauth_tokens (never returns raw token values)."""
    import time
    from datetime import datetime, timezone
    from security.database import encrypt_secret, get_security_db
    if not access_token:
        raise ValueError("access_token is required.")
    now_iso = datetime.now(timezone.utc).isoformat()
    exp_ts = time.time() + int(expires_in or 3600)
    enc_access = encrypt_secret(access_token)
    enc_refresh = encrypt_secret(refresh_token) if refresh_token else ""
    db = get_security_db()
    with db.get_connection() as conn:
        existing = conn.execute(
            "SELECT encrypted_refresh_token FROM oauth_tokens WHERE account_id = ?",
            (str(account_id),),
        ).fetchone()
        final_refresh = enc_refresh or (existing["encrypted_refresh_token"] if existing else "")
        conn.execute("DELETE FROM oauth_tokens WHERE account_id = ?", (str(account_id),))
        conn.execute(
            """
            INSERT INTO oauth_tokens (account_id, encrypted_access_token, encrypted_refresh_token, token_expiry, updated_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (str(account_id), enc_access, final_refresh, exp_ts, now_iso),
        )
        conn.commit()
    return {
        "account_id": str(account_id),
        "provider": str(provider),
        "stored_encrypted": True,
        "has_refresh_token": bool(refresh_token),
        "expires_at": exp_ts,
        "updated_at": now_iso,
    }


def main() -> None:
    print(json.dumps(get_oauth_onboarding_status(), indent=2))


if __name__ == "__main__":
    main()
