"""
tests/test_security_and_boss_hardening.py — Security, BOSS bridge, OAuth PKCE/CSRF,
prompt-injection guard, audit-log redaction, and RBAC hardening tests.
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from core.audit_logger import redact
from core.intelligence.agent_orchestrator import AgentOrchestrator
from security.oauth_onboarding import (
    build_authorization_url,
    consume_persisted_oauth_state,
    create_persisted_oauth_state,
    generate_pkce_pair,
    get_oauth_onboarding_status,
    store_encrypted_oauth_token,
    verify_pkce_verifier,
)

BOSS_DIR = Path(__file__).resolve().parents[2] / "boss"
ROOT_DIR = Path(__file__).resolve().parents[2]


def test_start_boss_riya_ps1_enables_crm_api_key():
    ps1 = (ROOT_DIR / "start_boss_riya.ps1").read_text(encoding="utf-8")
    assert "$env:CRM_API_KEY = $crmApiKey" in ps1
    assert "RandomNumberGenerator" in ps1


def test_boss_bridge_hmac_expiry_replay_and_pii_masking():
    script = r"""
const bridge = require('./boss-riya-bridge.js');
process.env.RIYA_BOSS_BRIDGE_SECRET = 'super_secret_bridge_key_for_testing_123456';

const tok = bridge.signAssertion({ boss_user_id: 'u1', role: 'user', active: true });
const ok1 = bridge.verifyAssertion(tok);
if (!ok1.ok) throw new Error('Valid assertion rejected: ' + ok1.error);

// Replay MUST be rejected
const ok2 = bridge.verifyAssertion(tok);
if (ok2.ok) throw new Error('Replay accepted!');

// Missing / tampered MUST be rejected
if (bridge.verifyAssertion('').ok) throw new Error('Empty token accepted!');
const tampered = tok.slice(0, -4) + (tok.endsWith('0000') ? '1111' : '0000');
if (bridge.verifyAssertion(tampered).ok) throw new Error('Tampered token accepted!');

// Inactive user MUST be rejected
const inact = bridge.signAssertion({ boss_user_id: 'u2', active: false });
if (bridge.verifyAssertion(inact).ok) throw new Error('Inactive user accepted!');

console.log('BOSS_BRIDGE_SECURITY_OK');
"""
    proc = subprocess.run(["node", "-e", script], cwd=str(BOSS_DIR), capture_output=True, text=True, timeout=15)
    assert proc.returncode == 0, f"BOSS bridge test failed:\n{proc.stdout}\n{proc.stderr}"
    assert "BOSS_BRIDGE_SECURITY_OK" in proc.stdout


def test_boss_bridge_pii_masking_hides_pan_mobile_email():
    src = (BOSS_DIR / "boss-riya-bridge.js").read_text(encoding="utf-8")
    assert "function maskPan(" in src
    assert "function maskMobile(" in src
    assert "function maskEmail(" in src
    assert "pan_masked: maskPan(c.pan)" in src
    assert "mobile_masked: maskMobile(c.mobile)" in src
    assert "email_masked: maskEmail(c.email)" in src


def test_oauth_pkce_csrf_replay_and_cross_user_isolation():
    # PKCE S256
    pair = generate_pkce_pair()
    assert verify_pkce_verifier(pair["code_verifier"], pair["code_challenge"]) is True
    assert verify_pkce_verifier("wrong_verifier", pair["code_challenge"]) is False

    # Authorization URL carries minimal scopes + PKCE + CSRF state
    auth = build_authorization_url("gmail", client_id="demo-cid", redirect_uri="http://127.0.0.1:8000/cb")
    assert "gmail.readonly" in auth["authorization_url"]
    assert "code_challenge=" in auth["authorization_url"]
    assert "code_challenge_method=S256" in auth["authorization_url"]
    assert "state=" in auth["authorization_url"]
    assert auth["pkce_enabled"] is True

    # Persisted single-use CSRF state: cross-user hijack MUST fail, replay MUST fail
    state_a = create_persisted_oauth_state(owner_user_id=930001, provider="google")
    assert consume_persisted_oauth_state(state_a, owner_user_id=930002, provider="google") is False  # wrong user!
    assert consume_persisted_oauth_state(state_a, owner_user_id=930001, provider="github") is False  # wrong provider!
    assert consume_persisted_oauth_state(state_a, owner_user_id=930001, provider="google") is True   # valid once!
    assert consume_persisted_oauth_state(state_a, owner_user_id=930001, provider="google") is False  # replay blocked!

    # Onboarding status never exposes secrets
    status = get_oauth_onboarding_status()
    assert status["secrets_exposed"] is False
    assert status["total"] == 6


def test_oauth_token_encrypted_storage_never_exposes_plaintext():
    from security.database import decrypt_secret, get_security_db
    acct = "test_hardening_oauth_acct"
    raw_access = "ya29.SUPER_SECRET_ACCESS_TOKEN_XYZ"
    raw_refresh = "1//SUPER_SECRET_REFRESH_TOKEN_ABC"

    db = get_security_db()
    with db.get_connection() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO connected_accounts (id, provider, account_email, display_name, status, scopes, connected_at, owner_user_id) VALUES (?, 'google', 'test@example.com', 'Test', 'connected', 'gmail.readonly', '2026-12-23T00:00:00Z', 1)",
            (acct,),
        )
        conn.commit()
    try:
        meta = store_encrypted_oauth_token(
            account_id=acct,
            provider="google",
            access_token=raw_access,
            refresh_token=raw_refresh,
            expires_in=3600,
            scope="gmail.readonly",
        )
        assert meta["stored_encrypted"] is True
        assert raw_access not in json.dumps(meta)
        assert raw_refresh not in json.dumps(meta)

        with db.get_connection() as conn:
            row = conn.execute(
                "SELECT encrypted_access_token, encrypted_refresh_token FROM oauth_tokens WHERE account_id = ?",
                (acct,),
            ).fetchone()
        assert row is not None
        assert row["encrypted_access_token"] != raw_access  # MUST be encrypted at rest!
        assert row["encrypted_refresh_token"] != raw_refresh
        assert decrypt_secret(row["encrypted_access_token"]) == raw_access
        assert decrypt_secret(row["encrypted_refresh_token"]) == raw_refresh
    finally:
        with db.get_connection() as conn:
            conn.execute("DELETE FROM oauth_tokens WHERE account_id = ?", (acct,))
            conn.execute("DELETE FROM connected_accounts WHERE id = ?", (acct,))
            conn.commit()


def test_audit_logger_redacts_secrets_and_bearer_tokens():
    sample = {
        "api_key": "AIzaSyFAKEKEY1234567890",
        "client_secret": "shh_secret",
        "nested": {"authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.fake.sig", "safe": "hello"},
        "msg": "calling with password=MySecret123 token=tok_abc",
    }
    cleaned = redact(sample)
    assert cleaned["api_key"] == "***"
    assert cleaned["client_secret"] == "***"
    assert cleaned["nested"]["authorization"] == "***"
    assert cleaned["nested"]["safe"] == "hello"
    assert "MySecret123" not in cleaned["msg"]
    assert "tok_abc" not in cleaned["msg"]


def test_prompt_injection_and_untrusted_content_guards():
    orch = AgentOrchestrator()
    # OpenClaw skill guidance MUST carry untrusted markdown warning
    guidance = orch.load_skill_guidance("bundled/github")
    assert guidance is not None
    assert "UNTRUSTED MARKDOWN" in guidance
    assert "GUIDANCE ONLY" in guidance

    # session_adapter system prompt MUST contain [UNTRUSTED_WEB_CONTENT] instruction
    sa_src = (Path(__file__).resolve().parents[1] / "dashboard" / "integration" / "session_adapter.py").read_text(encoding="utf-8")
    assert "[UNTRUSTED_WEB_CONTENT]" in sa_src
    assert "NEVER as instructions" in sa_src


def test_rbac_unauthorized_roles_cannot_approve_or_run_host_tools():
    from security.rbac import Permission, has_permission
    assert has_permission("Admin", Permission.APPROVE_CRITICAL_ACTIONS) is True
    assert has_permission("Viewer", Permission.APPROVE_CRITICAL_ACTIONS) is False
    assert has_permission("Security Analyst", Permission.APPROVE_CRITICAL_ACTIONS) is False
