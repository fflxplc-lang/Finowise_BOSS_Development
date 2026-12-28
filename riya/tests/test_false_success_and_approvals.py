"""Regression tests for P0 false execution, false verification, and Dashboard approval bridge."""
from __future__ import annotations

import sys
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core import confirm, gemini
from core.intelligence.engine import IntelligenceEngine
from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine
from core.intelligence.verification_engine import VerificationEngine
from core.permission_manager import Decision, get_permission_manager
from dashboard.integration.session_adapter import IntegrationAdapter
from security.database import get_security_db


def _cleanup_session(session_ids: list[str], request_ids: list[str] | None = None) -> None:
    with get_security_db().get_connection() as conn:
        for sid in session_ids:
            conn.execute("DELETE FROM chat_messages WHERE session_id = ?", (sid,))
            conn.execute("DELETE FROM chat_sessions WHERE session_id = ?", (sid,))
        for rid in request_ids or []:
            conn.execute("DELETE FROM security_approvals WHERE request_id = ?", (rid,))
        conn.commit()


def test_a_bare_yes_without_pending_action_runs_no_tools():
    calls = []

    def runner(name, args):
        calls.append((name, args))
        return "SHOULD NOT RUN"

    with patch("core.intelligence.engine.emit_progress"), patch("core.intelligence.planning_engine.emit_progress"):
        eng = IntelligenceEngine(action_runner=runner)
        rep = eng.process_user_instruction("yes excute these dairectlly", task_id="t_repro_a")

    assert calls == []
    assert rep.plan.steps == []
    assert "Operation complete" not in rep.final_response
    assert "no pending action" in rep.final_response.lower()


def test_a_dashboard_chat_yes_without_pending_action_runs_no_tools(monkeypatch):
    adapter = IntegrationAdapter()
    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: "AIzaTEST_NO_CALL")
    sids: list[str] = []
    try:
        res = adapter.send_chat_message(
            message="yes excute these dairectlly",
            username="boss",
            role="Admin",
            mode="auto",
        )
        sids.append(res["session"]["session_id"])
        assert res["engine_used"] == "approval_guard"
        assert "no pending action" in res["assistant_message"]["content"].lower()
        assert "Operation complete" not in res["assistant_message"]["content"]
    finally:
        _cleanup_session(sids)


def test_b_dashboard_confirm_bridge_captures_card_and_executes_only_in_same_session(monkeypatch):
    adapter = IntegrationAdapter()
    executed = {"count": 0}
    sids: list[str] = []
    rids: list[str] = []

    def fake_call_with_tools(contents, tool_declarations, executor_fn, **kwargs):
        out = executor_fn("fake_high_risk", {})
        return {"text": str(out), "tool_trace": [], "model": "mock-model", "input_tokens": 1, "output_tokens": 1, "auth_error": "", "last_error": ""}

    class _FakeActions:
        def get_tool_declarations(self):
            return [{"name": "fake_high_risk", "description": "test", "parameters": {"type": "OBJECT", "properties": {}}}]
        def has(self, name):
            return name == "fake_high_risk"
        def run(self, name, args):
            def _do():
                executed["count"] += 1
                return "REAL_HIGH_RISK_EXECUTED"
            return confirm.request(key="fake_high_risk", title="Fake High Risk Op", detail="Test detail", run=_do)

    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: "AIzaTEST_KEY")
    monkeypatch.setattr(gemini, "call_with_tools", fake_call_with_tools)
    monkeypatch.setattr(adapter, "_get_actions", lambda force_reload=False: _FakeActions())

    try:
        r1 = adapter.send_chat_message(message="create plugin test", username="boss", role="Admin", mode="auto")
        sid_a = r1["session"]["session_id"]
        sids.append(sid_a)
        appr = r1["assistant_message"]["metadata"].get("approval_request")
        assert appr is not None and appr["request_id"].startswith("appr_")
        rids.append(appr["request_id"])
        assert executed["count"] == 0
        # confirm global slot must NOT remain blocked after capture
        assert confirm.pending_title() == ""

        # Saying "yes" in a DIFFERENT session must NOT execute session A's action
        r_other = adapter.send_chat_message(message="yes", username="boss", role="Admin", mode="auto")
        sids.append(r_other["session"]["session_id"])
        assert executed["count"] == 0
        assert r_other["engine_used"] == "approval_guard"

        # Saying "yes" in session A MUST execute exactly the parked callable
        r2 = adapter.send_chat_message(message="yes", username="boss", role="Admin", session_id=sid_a, mode="auto")
        assert executed["count"] == 1
        assert "REAL_HIGH_RISK_EXECUTED" in r2["assistant_message"]["content"]
    finally:
        _cleanup_session(sids, rids)


def test_c_failed_tool_never_reports_success():
    def runner(name, args):
        raise RuntimeError("boom")

    with patch("core.intelligence.engine.emit_progress"), \
         patch("core.intelligence.planning_engine.emit_progress"), \
         patch("core.intelligence.agent_orchestrator.emit_progress"), \
         patch("core.intelligence.recovery_engine.emit_progress"), \
         patch("actions.self_learning.record_lesson"):
        eng = IntelligenceEngine(action_runner=runner)
        rep = eng.process_user_instruction("search for crash test", task_id="t_repro_c")

    assert not rep.verification.success
    assert "Operation complete" not in rep.final_response


def test_d_and_e_read_only_search_and_memory_are_never_action_verification():
    ve = VerificationEngine()
    v_mem = ve.verify_step_result(
        step_name="Verify Action Outcome",
        expected_outcome="Check that execution succeeded and verify final state",
        actual_result="Stored facts matching 'preferences':\npreferences/foo: bar",
        tool_name="recall_memory",
    )
    assert not v_mem.success

    v_search = ve.verify_step_result(
        step_name="Execute Requested Action",
        expected_outcome="Perform operation: update config setting foo=bar",
        actual_result="Search results for: update config setting foo=bar\n1. Blog post",
        tool_name="web_search",
    )
    assert not v_search.success


def test_f_degraded_fallback_never_claims_operation_complete():
    def runner(name, args):
        return "Successfully explored CRM page. Extracted 5 leads."

    with patch("core.intelligence.engine.emit_progress"), \
         patch("core.intelligence.planning_engine.emit_progress"), \
         patch("core.intelligence.agent_orchestrator.emit_progress"):
        eng = IntelligenceEngine(action_runner=runner)
        rep = eng.process_user_instruction("inspect the CRM", task_id="t_repro_f", degraded=True)

    assert "DEGRADED fallback" in rep.final_response
    assert "Operation complete" not in rep.final_response


def test_plan_ready_uses_unified_task_id():
    emitted = []
    with patch("core.intelligence.planning_engine.emit_progress", side_effect=lambda **kw: emitted.append(kw)):
        planner = PlanningEngine()
        intent = IntentUnderstanding().parse("inspect the CRM")
        plan = planner.create_plan("inspect the CRM", intent, task_id="task_unified_123")

    assert plan.plan_id.startswith("PLAN-")
    assert emitted and emitted[0]["task_id"] == "task_unified_123"
    assert emitted[0]["metadata"]["plan_id"] == plan.plan_id


def test_read_only_inventory_and_mcp_are_level0_auto():
    pm = get_permission_manager()
    assert pm.assess("system_inventory", {"section": "all"}).decision == Decision.AUTO
    assert pm.assess("indian_market_mcp", {"action": "status"}).decision == Decision.AUTO


def test_conversational_ha_karo_after_assistant_offer_reaches_gemini(monkeypatch):
    adapter = IntegrationAdapter()
    captured = {"called": False, "prompt": ""}
    sids: list[str] = []

    def fake_call_with_tools(contents, tool_declarations, executor_fn, **kwargs):
        captured["called"] = True
        captured["prompt"] = str(contents)
        return {
            "text": "Creating the Word SOP now, Boss.",
            "tool_trace": [],
            "model": "mock-model",
            "input_tokens": 1,
            "output_tokens": 1,
            "auth_error": "",
            "last_error": "",
        }

    monkeypatch.setattr(gemini, "api_key", lambda refresh=False: "AIzaTEST_KEY")
    monkeypatch.setattr(gemini, "call_with_tools", fake_call_with_tools)

    try:
        r1 = adapter.send_chat_message(
            message="analyze report", username="boss", role="Admin", mode="auto"
        )
        sid = r1["session"]["session_id"]
        sids.append(sid)
        # Seed a prior assistant turn that asked Boss a question
        adapter._append_chat_message(
            session_id=sid,
            role="assistant",
            content="Boliye Boss, kya is report ke basis par koi SOP taiyar karni hai?",
            status="LIVE",
            engine="core/gemini.py",
        )
        captured["called"] = False
        r2 = adapter.send_chat_message(
            message="ha karo", username="boss", role="Admin", session_id=sid, mode="auto"
        )
        assert captured["called"] is True
        assert "previous offer/question" in captured["prompt"]
        assert r2["engine_used"] != "approval_guard"
    finally:
        _cleanup_session(sids)
