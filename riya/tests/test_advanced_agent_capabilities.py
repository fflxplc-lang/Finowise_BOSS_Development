"""
tests/test_advanced_agent_capabilities.py — Complete Verification Suite for
RIYA's Advanced Agent Capabilities, 8-Type Memory System, 9-Step Agentic Loop,
Parallel Multi-Agent Orchestration, Adaptive Planning, Continuous Monitoring,
Proactive Daily Reports & Strict Multi-User Isolation.
"""
from __future__ import annotations

import sys
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from core.intelligence.agent_orchestrator import AgentOrchestrator
from core.intelligence.context_and_memory import ContextAndMemoryEngine, MEMORY_TYPES
from core.intelligence.engine import IntelligenceEngine
from core.intelligence.planning_engine import ExecutionPlan, PlanStep
from core.intelligence.proactive_monitor import ProactiveMonitor
from core.intelligence.proactive_research import UserMonitorManager
from core.intelligence.recovery_engine import RecoveryEngine
from memory import memory_manager as mm

USER_A = 99001
USER_B = 99002


@pytest.fixture(autouse=True)
def cleanup_test_memory():
    def _wipe(uid: int) -> None:
        db = mm._get_sec_db()
        if db is not None:
            with db.get_connection() as conn:
                conn.execute("DELETE FROM memory_entries WHERE owner_user_id = ?", (uid,))
                conn.commit()
    _wipe(USER_A)
    _wipe(USER_B)
    yield
    _wipe(USER_A)
    _wipe(USER_B)


# ── 1. 8-Type Memory System & Multi-User Isolation ──────────────────────────


def test_01_eight_memory_types_isolated_per_user():
    mem = ContextAndMemoryEngine()
    assert len(MEMORY_TYPES) == 8

    for idx, mt in enumerate(MEMORY_TYPES):
        mem.record_memory(mt, f"k_{mt}", f"userA secret {mt} #{idx}", owner_user_id=USER_A, session_id="s1")

    # User A sees all 8 memory types
    counts_a = mem.get_memory_summary(owner_user_id=USER_A, session_id="s1")
    for mt in MEMORY_TYPES:
        assert counts_a[mt] == 1, f"Expected 1 entry in {mt} for User A"

    # User B sees ZERO of User A's memories across all 8 types
    counts_b = mem.get_memory_summary(owner_user_id=USER_B, session_id="s1")
    for mt in MEMORY_TYPES:
        assert counts_b[mt] == 0, f"Cross-user leak in {mt} for User B!"

    all_a = mem.recall_all_types(query="userA", owner_user_id=USER_A, session_id="s1")
    assert all(len(all_a[mt]) == 1 for mt in MEMORY_TYPES)

    # Working memory also isolates sessions
    assert mem.recall_typed("working", owner_user_id=USER_A, session_id="other_session") == []
    mem.clear_working_memory(owner_user_id=USER_A, session_id="s1")
    assert mem.recall_typed("working", owner_user_id=USER_A, session_id="s1") == []

    with pytest.raises(ValueError):
        mem.record_memory("unknown_type", "x", "y", owner_user_id=USER_A)


# ── 2. Goal Management ──────────────────────────────────────────────────────


def test_02_goal_management_lifecycle_and_isolation():
    mem = ContextAndMemoryEngine()
    g = mem.add_goal("Launch RIYA v2", owner_user_id=USER_A, priority="high", target_date="2026-12-01")
    slug = g["slug"]
    assert g["status"] == "active"
    assert g["progress"] == 0

    # User B cannot see, update, or delete User A's goal
    assert mem.list_goals(owner_user_id=USER_B) == []
    assert mem.update_goal_progress(slug, 50, owner_user_id=USER_B) is None
    assert mem.delete_goal(slug, owner_user_id=USER_B) is False

    upd = mem.update_goal_progress(slug, 80, owner_user_id=USER_A)
    assert upd and upd["progress"] == 80 and upd["status"] == "active"

    done = mem.complete_goal(slug, owner_user_id=USER_A)
    assert done and done["progress"] == 100 and done["status"] == "completed"

    assert mem.delete_goal(slug, owner_user_id=USER_A) is True
    assert mem.list_goals(owner_user_id=USER_A) == []


# ── 3. Learning Memory & Tool Effectiveness Scores ──────────────────────────


def test_03_learning_memory_tool_scores_and_patterns():
    mem = ContextAndMemoryEngine()
    mem.record_tool_outcome("playwright_mcp", True, owner_user_id=USER_A)
    mem.record_tool_outcome("playwright_mcp", True, owner_user_id=USER_A)
    mem.record_tool_outcome("playwright_mcp", False, owner_user_id=USER_A)
    mem.record_tool_outcome("browser_control", True, owner_user_id=USER_A)

    scores = mem.get_tool_scores(owner_user_id=USER_A)
    assert round(scores["playwright_mcp"], 2) == 0.67
    assert scores["browser_control"] == 1.0
    assert mem.get_tool_scores(owner_user_id=USER_B) == {}

    rec = mem.record_strategy_pattern("research", "web_search", "Deduplicated news hits", owner_user_id=USER_A)
    assert rec["type"] == "learning"


# ── 4. Specialized Agents, Tool Intelligence & Unified Gateway ──────────────


def test_04_orchestrator_agents_and_tool_intelligence():
    orch = AgentOrchestrator()
    gw = orch.describe_gateway()
    for required_agent in (
        "MainAgent", "ProactiveAgent", "ResearchAgent", "PlanningAgent",
        "MemoryAgent", "ExecutionAgent", "VerificationAgent", "LearningAgent", "MonitoringAgent",
    ):
        assert required_agent in gw["agents"], f"Missing {required_agent}"

    # Tool Intelligence favors higher-scoring learned tool
    pick = orch.select_best_tool(
        "navigate browser to example.com",
        available_tools=["playwright_mcp", "browser_control", "web_search"],
        learned_scores={"playwright_mcp": 0.25, "browser_control": 0.95},
    )
    assert pick["selected_tool"] == "browser_control"
    assert pick["source"] == "intent+learning_memory"

    pf_pick = orch.select_best_tool("check my portfolio")
    assert pf_pick["selected_tool"] == "portfolio_check"


# ── 5. Parallel Independent Step Execution ──────────────────────────────────


def test_05_orchestrator_parallel_execution():
    active_threads = set()
    lock = threading.Lock()
    barrier = threading.Barrier(2, timeout=3.0)

    def runner(tool_name, tool_args):
        with lock:
            active_threads.add(threading.current_thread().ident)
        barrier.wait()
        return f"Executed {tool_name}"

    orch = AgentOrchestrator(action_runner=runner)
    steps = [
        PlanStep(step_id=1, name="S1", description="Task 1", assigned_agent="ResearchAgent", assigned_model="local", tool_name="web_search", tool_args={"query": "a"}),
        PlanStep(step_id=2, name="S2", description="Task 2", assigned_agent="MemoryAgent", assigned_model="local", tool_name="recall_memory", tool_args={"query": "b"}),
    ]
    with patch("core.permission_manager.get_permission_manager") as mock_pm:
        from core.permission_manager import Decision
        mock_pm.return_value.assess.return_value.decision = Decision.AUTO
        outcomes = orch.execute_parallel_steps(steps, task_id="par_1")

    assert outcomes[1][0] is True and outcomes[2][0] is True
    assert len(active_threads) == 2  # genuinely ran concurrently on 2 worker threads


# ── 6. Adaptive Planning & Self-Healing ─────────────────────────────────────


def test_06_adaptive_fallback_strategy():
    rec = RecoveryEngine()
    sw = rec.propose_fallback_strategy("playwright_mcp", "Element timeout waiting for locator")
    assert sw["adaptive_action"] == "switch_tool"
    assert sw["alternate_tool"] == "browser_control"

    sw2 = rec.propose_fallback_strategy("playwright_mcp", "Timeout", tried_tools=["browser_control"])
    assert sw2["alternate_tool"] == "web_search"

    # Never retry auth or permission denials
    auth = rec.propose_fallback_strategy("playwright_mcp", "401 Unauthorized login required")
    assert auth["adaptive_action"] == "abort_and_escalate"
    assert auth["alternate_tool"] is None

    perm = rec.propose_fallback_strategy("open_app", "Permission denied by policy")
    assert perm["adaptive_action"] == "abort_and_escalate"


# ── 7. 9-Step Agentic Intelligence Loop (Success & Honest Failure) ──────────


def test_07_nine_step_agentic_loop_and_reflection():
    def fake_runner(tool_name, args):
        return f"Verified result from {tool_name}"

    eng = IntelligenceEngine(action_runner=fake_runner)
    fake_plan = ExecutionPlan(
        plan_id="p_loop_1",
        goal="research test",
        steps=[
            PlanStep(step_id=1, name="Gather", description="Read info", assigned_agent="ResearchAgent", assigned_model="local", tool_name="recall_memory", tool_args={"query": "x"}),
            PlanStep(step_id=2, name="Check", description="Read more", assigned_agent="ResearchAgent", assigned_model="local", tool_name="system_inventory", tool_args={}),
        ],
    )
    with patch.object(eng.planner, "create_plan", return_value=fake_plan), \
         patch.object(eng.safety, "evaluate_and_approve", return_value=True), \
         patch("core.permission_manager.get_permission_manager") as mock_pm:
        from core.permission_manager import Decision
        mock_pm.return_value.assess.return_value.decision = Decision.AUTO
        rep = eng.process_user_instruction(
            "run multi step check", task_id="t_loop_1", emit_terminal=False,
            user_id=USER_A, session_id="s_loop",
        )

    stages = [e["stage"] for e in rep.loop_trace]
    assert stages == [
        "observe", "understand", "recall_memory", "plan",
        "select_agents_and_tools", "execute", "verify_results",
        "reflect_and_learn", "monitor_next_actions",
    ]
    assert rep.verification.success is True
    assert len(eng.memory.recall_typed("episodic", owner_user_id=USER_A)) >= 1
    assert eng.memory.get_tool_scores(owner_user_id=USER_A)["system_inventory"] == 1.0


def test_08_nine_step_loop_records_adaptation_and_never_fakes_success():
    def failing_runner(tool_name, args):
        raise RuntimeError("Request timed out connecting to remote browser")

    eng = IntelligenceEngine(action_runner=failing_runner)
    fake_plan = ExecutionPlan(
        plan_id="p_fail_1",
        goal="open page",
        steps=[
            PlanStep(step_id=1, name="Browse", description="Open page", assigned_agent="BrowserAgent", assigned_model="local", tool_name="playwright_mcp", tool_args={}),
        ],
    )
    with patch.object(eng.planner, "create_plan", return_value=fake_plan), \
         patch.object(eng.safety, "evaluate_and_approve", return_value=True), \
         patch("core.permission_manager.get_permission_manager") as mock_pm, \
         patch("time.sleep"):
        from core.permission_manager import Decision
        mock_pm.return_value.assess.return_value.decision = Decision.AUTO
        rep = eng.process_user_instruction(
            "open browser page", task_id="t_fail_1", emit_terminal=False,
            user_id=USER_A, session_id="s_fail",
        )

    assert rep.verification.success is False
    assert "Operation complete" not in rep.final_response
    assert len(rep.strategy_adaptations) == 1
    assert rep.strategy_adaptations[0]["alternate_tool"] == "browser_control"
    assert eng.memory.get_tool_scores(owner_user_id=USER_A)["playwright_mcp"] == 0.0


# ── 8. Continuous Monitoring Agent Change Detection ─────────────────────────


def test_09_continuous_monitor_change_detection_and_isolation(tmp_path: Path):
    mgr = UserMonitorManager(storage_dir=tmp_path / "mon")
    mgr.add_monitor(USER_A, "HDFC Bank Results", kind="market")
    mgr.add_monitor(USER_B, "Infosys News", kind="market")

    # Baseline check establishes fingerprint without false alert
    ev0 = mgr.check_user_monitors(USER_A, fetch_fn=lambda r: "Q2 profit 16000cr")
    assert ev0 == []
    # Unchanged check emits zero duplicate events
    ev1 = mgr.check_user_monitors(USER_A, fetch_fn=lambda r: "Q2 profit 16000cr")
    assert ev1 == []
    # Genuine change emits exactly one timestamped event
    ev2 = mgr.check_user_monitors(USER_A, fetch_fn=lambda r: "Q3 profit 17500cr")
    assert len(ev2) == 1
    assert ev2[0]["owner_user_id"] == USER_A
    assert "Q3 profit 17500cr" in ev2[0]["summary"]
    assert mgr.get_monitor_events(USER_A) == ev2
    assert mgr.get_monitor_events(USER_B) == []


# ── 9. Proactive Agent, Predictions & Daily Intelligence Report ─────────────


def test_10_proactive_daily_report_and_predictions(tmp_path: Path):
    mem = ContextAndMemoryEngine()
    mgr = UserMonitorManager(storage_dir=tmp_path / "mon_rep")
    mem.add_goal("Finish deployment", owner_user_id=USER_A, priority="high", target_date="2020-01-01")
    g2 = mem.add_goal("Write docs", owner_user_id=USER_A, priority="normal")
    mem.update_goal_progress(g2["slug"], 85, owner_user_id=USER_A)
    mem.record_memory("project", "riya_v2", "Pending security review note", owner_user_id=USER_A)
    mem.record_tool_outcome("flaky_tool", False, owner_user_id=USER_A)
    mgr.add_monitor(USER_A, "Release notes", kind="research")

    report = ProactiveMonitor().generate_daily_report(
        owner_user_id=USER_A, memory_engine=mem, monitor_manager=mgr,
    )
    assert report["status"] == "LIVE"
    assert report["goals_summary"]["active"] == 2
    assert report["monitors_summary"]["active"] == 1
    notice_types = {n["type"] for n in report["proactive_notices"]}
    assert "unfinished_goal" in notice_types
    assert "reliability_warning" in notice_types
    pred_kinds = {p["kind"] for p in report["predicted_needs"]}
    assert {"overdue_goal", "near_completion", "pending_project_item"} <= pred_kinds


# ── 10. FastAPI Endpoints Auth (401), CSRF (403) & Cross-User Isolation ─────


def test_11_intelligence_and_goals_api_auth_csrf_isolation(tmp_path: Path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from dashboard.integration import api_router as ar_mod
    from core.intelligence import proactive_research as pr_mod

    test_mon = UserMonitorManager(storage_dir=tmp_path / "api_mon")
    app = FastAPI()
    app.include_router(ar_mod.router)
    client = TestClient(app)

    # Unauthenticated -> 401
    for path in ("/api/v1/intelligence/status", "/api/v1/intelligence/daily-report", "/api/v1/intelligence/memory", "/api/v1/goals", "/api/v1/monitors/events"):
        assert client.get(path).status_code == 401, path

    sess = {"user_id": USER_A, "role": "User", "csrf_token": "csrf-a"}
    app.dependency_overrides[ar_mod.get_authenticated_session] = lambda: sess

    with patch.object(pr_mod, "get_user_monitor_manager", return_value=test_mon):
        # Missing CSRF on mutations -> 403
        assert client.post("/api/v1/goals", json={"title": "Test"}).status_code == 403
        assert client.post("/api/v1/intelligence/memory", json={"mem_type": "semantic", "key": "k", "value": "v"}).status_code == 403
        assert client.post("/api/v1/monitors/check").status_code == 403

        # User A creates goal + typed memory + status + daily report
        r_g = client.post("/api/v1/goals", json={"title": "Ship agents", "priority": "high"}, headers={"X-CSRF-Token": "csrf-a"})
        assert r_g.status_code == 200
        g_slug = r_g.json()["goal"]["slug"]

        r_m = client.post("/api/v1/intelligence/memory", json={"mem_type": "semantic", "key": "lang", "value": "Python 3.13"}, headers={"X-CSRF-Token": "csrf-a"})
        assert r_m.status_code == 200

        st = client.get("/api/v1/intelligence/status").json()
        assert st["gateway"]["agents_count"] >= 15
        assert len(st["memory_types"]) == 8
        assert st["goals_summary"]["active"] == 1

        dr = client.get("/api/v1/intelligence/daily-report").json()
        assert dr["status"] == "LIVE"
        assert dr["goals_summary"]["active"] == 1

        # Switch to User B -> strict isolation
        sess.clear()
        sess.update({"user_id": USER_B, "role": "User", "csrf_token": "csrf-b"})
        assert client.get("/api/v1/goals").json()["goals"] == []
        assert client.patch(f"/api/v1/goals/{g_slug}", json={"progress": 50}, headers={"X-CSRF-Token": "csrf-b"}).status_code == 404
        assert client.delete(f"/api/v1/goals/{g_slug}", headers={"X-CSRF-Token": "csrf-b"}).status_code == 404
        assert client.get("/api/v1/intelligence/memory?mem_type=semantic").json()["entries"] == []

        # User A updates & deletes own goal
        sess.clear()
        sess.update({"user_id": USER_A, "role": "User", "csrf_token": "csrf-a"})
        r_p = client.patch(f"/api/v1/goals/{g_slug}", json={"progress": 100}, headers={"X-CSRF-Token": "csrf-a"})
        assert r_p.status_code == 200 and r_p.json()["goal"]["status"] == "completed"
        assert client.delete(f"/api/v1/goals/{g_slug}", headers={"X-CSRF-Token": "csrf-a"}).status_code == 200
        app.dependency_overrides.clear()
