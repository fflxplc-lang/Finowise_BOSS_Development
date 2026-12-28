"""Step 7C tests: Deterministic JSON parsing in core.gemini.as_json()."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from google.genai.errors import ClientError

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import gemini

TEST_FAKE_KEY = "AIzaTEST_AS_JSON_FAKE_KEY_12345"


def _mock_text_reply(monkeypatch, reply_text: str) -> None:
    gemini._set_last_error("")
    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: TEST_FAKE_KEY)
    monkeypatch.setattr(gemini, "_live_call", lambda *a, **kw: None)
    mock_models = MagicMock()
    mock_models.generate_content.return_value = SimpleNamespace(text=reply_text)
    mock_client = SimpleNamespace(models=mock_models)
    monkeypatch.setattr(gemini, "client", lambda *a, **kw: mock_client)


def test_as_json_simple_object(monkeypatch):
    _mock_text_reply(monkeypatch, '{"status": "ok", "count": 2}')
    assert gemini.as_json("prompt") == {"status": "ok", "count": 2}


def test_as_json_simple_array(monkeypatch):
    _mock_text_reply(monkeypatch, '["alpha", "beta", "gamma"]')
    assert gemini.as_json("prompt") == ["alpha", "beta", "gamma"]


def test_as_json_multiple_object_array(monkeypatch):
    _mock_text_reply(monkeypatch, '[{"step": 1, "action": "click"}, {"step": 2, "action": "type"}]')
    assert gemini.as_json("prompt") == [
        {"step": 1, "action": "click"},
        {"step": 2, "action": "type"},
    ]


def test_as_json_nested_object(monkeypatch):
    payload = '{"user": {"name": "Boss", "prefs": {"modes": ["fast", "smart"], "retry": true}}}'
    _mock_text_reply(monkeypatch, payload)
    assert gemini.as_json("prompt") == {
        "user": {"name": "Boss", "prefs": {"modes": ["fast", "smart"], "retry": True}}
    }


def test_as_json_nested_array(monkeypatch):
    payload = '[[1, 2], [{"a": [3, 4]}, {"b": []}]]'
    _mock_text_reply(monkeypatch, payload)
    assert gemini.as_json("prompt") == [[1, 2], [{"a": [3, 4]}, {"b": []}]]


def test_as_json_markdown_fenced_array_and_object(monkeypatch):
    fenced_array = (
        "Here is your plan:\n"
        "```json\n"
        '[{"step": 1}, {"step": 2}]\n'
        "```\n"
        "Let me know when to run."
    )
    _mock_text_reply(monkeypatch, fenced_array)
    assert gemini.as_json("prompt") == [{"step": 1}, {"step": 2}]

    fenced_obj = "```\n{\"ok\": true, \"items\": [1, 2]}\n```"
    _mock_text_reply(monkeypatch, fenced_obj)
    assert gemini.as_json("prompt") == {"ok": True, "items": [1, 2]}


def test_as_json_with_surrounding_text(monkeypatch):
    surrounded_array = 'Sure Boss! [{"step": 1}, {"step": 2}] Use {placeholder} carefully.'
    _mock_text_reply(monkeypatch, surrounded_array)
    assert gemini.as_json("prompt") == [{"step": 1}, {"step": 2}]

    surrounded_obj = 'Note [optional]: {"ok": true, "items": [1, 2]} (ignore {trailing}).'
    _mock_text_reply(monkeypatch, surrounded_obj)
    assert gemini.as_json("prompt") == {"ok": True, "items": [1, 2]}


def test_as_json_invalid_json_returns_default(monkeypatch):
    _mock_text_reply(monkeypatch, "Not valid JSON: {broken: [1, 2")
    sentinel = {"fallback": True}
    assert gemini.as_json("prompt", default=sentinel) is sentinel


def test_as_json_empty_response_returns_default(monkeypatch):
    _mock_text_reply(monkeypatch, "   \n\t ")
    assert gemini.as_json("prompt", default=[]) == []


def test_as_json_auth_failure_preserves_last_error(monkeypatch):
    gemini._set_last_error("")
    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: TEST_FAKE_KEY)
    monkeypatch.setattr(gemini, "_live_call", lambda *a, **kw: None)
    mock_models = MagicMock()
    mock_models.generate_content.side_effect = ClientError(
        400,
        {
            "error": {
                "code": 400,
                "status": "INVALID_ARGUMENT",
                "message": "API key not valid. Please pass a valid API key.",
                "details": [{"reason": "API_KEY_INVALID"}],
            }
        },
    )
    mock_client = SimpleNamespace(models=mock_models)
    monkeypatch.setattr(gemini, "client", lambda *a, **kw: mock_client)

    res = gemini.as_json("prompt", default=None)
    assert res is None
    assert gemini.get_last_error() == gemini.AUTH_FAILURE_MESSAGE


def test_as_json_crm_multistep_planning_compatibility(monkeypatch):
    from actions import crm_browser_agent

    fenced_plan = (
        "```json\n"
        "[\n"
        '  {"action": "smart_click", "description": "Reports"},\n'
        '  {"action": "smart_type", "description": "Search", "text": "Q4", "submit": false}\n'
        "]\n"
        "```"
    )
    _mock_text_reply(monkeypatch, fenced_plan)

    snapshot = {
        "url": "https://crm.example.com/home",
        "title": "CRM",
        "elements": [
            {"index": 1, "role": "button", "text": "Reports", "enabled": True},
            {"index": 2, "role": "textbox", "label": "Search", "enabled": True},
        ],
    }
    steps = crm_browser_agent._plan_steps_from_goal_and_snapshot(
        goal="Inspect conversion charts and enter Q4 filter",
        snap=snapshot,
        use_llm=True,
    )
    assert steps == [
        {"action": "smart_click", "description": "Reports"},
        {"action": "smart_type", "description": "Search", "text": "Q4", "submit": False},
    ]
