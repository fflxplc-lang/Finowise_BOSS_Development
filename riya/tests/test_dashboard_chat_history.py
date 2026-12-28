"""Focused tests for multi-turn conversation history in IntegrationAdapter.send_chat_message."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import gemini
from dashboard.integration.session_adapter import IntegrationAdapter
from security.database import get_security_db


def _cleanup_sessions(session_ids: list[str]) -> None:
    if not session_ids:
        return
    with get_security_db().get_connection() as conn:
        for sid in session_ids:
            conn.execute("DELETE FROM chat_messages WHERE session_id = ?", (sid,))
            conn.execute("DELETE FROM chat_sessions WHERE session_id = ?", (sid,))
        conn.commit()


def test_send_chat_message_includes_prior_session_history_and_isolates_sessions(monkeypatch):
    captured_prompts: list[str] = []

    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: "AIzaTEST_HISTORY_KEY_123")
    monkeypatch.setattr(gemini, "_set_last_error", gemini._set_last_error)
    monkeypatch.setattr(IntegrationAdapter, "_build_live_web_context", staticmethod(lambda msg, rows: ""))

    def _fake_call(prompt, **kwargs):
        captured_prompts.append(str(prompt))
        if "aaj ka market kaisahe" in str(prompt) and "Current user message: muje pura details me Batav" in str(prompt):
            return SimpleNamespace(text="Market details: NIFTY aur Sensex stable trend mein hain, Boss.")
        return SimpleNamespace(text="Boss, aaj ka market stability dikha raha hai.")

    monkeypatch.setattr(gemini, "call", _fake_call)

    adapter = IntegrationAdapter()
    created_sids: list[str] = []
    try:
        r1 = adapter.send_chat_message(
            message="aaj ka market kaisahe",
            username="boss",
            role="Admin",
            mode="auto",
        )
        sid1 = r1["session"]["session_id"]
        created_sids.append(sid1)

        r2 = adapter.send_chat_message(
            message="muje pura details me Batav",
            username="boss",
            role="Admin",
            session_id=sid1,
            mode="auto",
        )
        assert r2["assistant_message"]["content"] == "Market details: NIFTY aur Sensex stable trend mein hain, Boss."
        assert len(captured_prompts) == 2
        second_prompt = captured_prompts[1]
        assert "User: aaj ka market kaisahe" in second_prompt
        assert "RIYA: Boss, aaj ka market stability dikha raha hai." in second_prompt
        assert "Current user message: muje pura details me Batav" in second_prompt
        # Oldest-to-newest chronological order
        assert second_prompt.index("User: aaj ka market kaisahe") < second_prompt.index(
            "RIYA: Boss, aaj ka market stability dikha raha hai."
        )

        # A brand-new session must not receive sid1's conversation history
        r_other = adapter.send_chat_message(
            message="hello",
            username="boss",
            role="Admin",
            mode="auto",
        )
        created_sids.append(r_other["session"]["session_id"])
        assert "aaj ka market kaisahe" not in captured_prompts[2]
    finally:
        _cleanup_sessions(created_sids)


def test_format_recent_history_excludes_errors_and_respects_budget():
    prior_rows = [
        {"role": "assistant", "content": "Newest reply", "status": "LIVE"},
        {"role": "user", "content": "Newest ask", "status": "LIVE"},
        {"role": "assistant", "content": "Auth error leaked", "status": "ERROR"},
        {"role": "user", "content": "Older ask", "status": "LIVE"},
    ]
    block = IntegrationAdapter._format_recent_history(prior_rows, max_chars=2000)
    assert "Auth error leaked" not in block
    assert block.index("User: Older ask") < block.index("User: Newest ask") < block.index("RIYA: Newest reply")

    # Tiny budget drops older rows beyond newest entry
    tight = IntegrationAdapter._format_recent_history(prior_rows, max_chars=25)
    assert "RIYA: Newest reply" in tight
    assert "Older ask" not in tight
