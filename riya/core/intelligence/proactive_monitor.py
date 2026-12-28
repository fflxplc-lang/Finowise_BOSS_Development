"""
core/intelligence/proactive_monitor.py — Proactive Intelligence, Predictive Needs & Daily Report Agent.

Strictly read-only and tenant-isolated: inspects a single user's active goals,
projects, opt-in monitors, recent failures/lessons, and preferences without
spawning uncontrolled background loops or fabricating tasks.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional


@dataclass
class ProactiveNotice:
    notice_type: str
    title: str
    message: str
    action_suggestion: Optional[str] = None
    priority: str = "normal"
    timestamp: float = field(default_factory=time.time)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "type": self.notice_type,
            "title": self.title,
            "message": self.message,
            "action_suggestion": self.action_suggestion,
            "priority": self.priority,
            "timestamp": self.timestamp,
        }


class ProactiveMonitor:
    def __init__(self, notify_fn: Optional[Callable[[str], Any]] = None):
        self.notify_fn = notify_fn
        self.last_notice_time: float = 0.0
        self.min_notice_interval_s: float = 10.0

    def formulate_next_steps(self, domain: str, completed_goal: str) -> Optional[str]:
        low = (completed_goal or "").lower()
        if domain == "crm" or "crm" in low:
            return "Would you like me to draft follow-up outreach for the newly reviewed leads, or export these metrics to your tracker?"
        if domain == "coding" or "code" in low:
            return "Shall I run the integration test suite on this implementation or check git status?"
        if domain == "research" or "search" in low:
            return "Would you like me to save these research findings into your project memory notes?"
        if domain in ("finance", "banking_stock", "mutual_fund"):
            return "Would you like me to add an opt-in monitor for this ticker or save a thesis note to Project Memory?"
        if domain == "personal_portfolio":
            return "Connect an authorized portfolio source or upload a statement to unlock holdings analysis."
        return None

    def analyze_user_state(
        self,
        owner_user_id: Optional[int] = None,
        memory_engine: Any = None,
        monitor_manager: Any = None,
    ) -> List[ProactiveNotice]:
        """Inspect user's goals, monitors, projects & recent lessons to identify real next actions."""
        notices: List[ProactiveNotice] = []
        if memory_engine is None:
            from core.intelligence.context_and_memory import ContextAndMemoryEngine
            memory_engine = ContextAndMemoryEngine()
        if monitor_manager is None:
            from core.intelligence.proactive_research import get_user_monitor_manager
            monitor_manager = get_user_monitor_manager()

        # 1. Unfinished goals
        try:
            active_goals = memory_engine.list_goals(owner_user_id=owner_user_id, status="active")
        except Exception:
            active_goals = []
        for g in active_goals[:5]:
            pct = int(g.get("progress", 0) or 0)
            prio = str(g.get("priority") or "normal")
            if pct < 100:
                notices.append(ProactiveNotice(
                    notice_type="unfinished_goal",
                    title=f"Goal in progress: {g.get('title', g.get('slug'))}",
                    message=f"Progress is {pct}% (priority: {prio}).",
                    action_suggestion=f"Advance goal '{g.get('slug')}' or update its progress.",
                    priority=prio,
                ))

        # 2. Recent failures / lessons -> predictive remediation suggestion
        try:
            lessons = memory_engine.recall_typed("learning", owner_user_id=owner_user_id, limit=5)
        except Exception:
            lessons = []
        weak_tools = []
        try:
            for tname, rate in memory_engine.get_tool_scores(owner_user_id=owner_user_id).items():
                if rate < 0.6:
                    weak_tools.append((tname, rate))
        except Exception:
            pass
        for tname, rate in weak_tools[:3]:
            notices.append(ProactiveNotice(
                notice_type="reliability_warning",
                title=f"Low tool reliability: {tname}",
                message=f"Observed success rate is {round(rate * 100)}%.",
                action_suggestion=f"Prefer adaptive fallback when '{tname}' is selected.",
                priority="high",
            ))

        # 3. Active opt-in monitors & recent change events
        if owner_user_id is not None:
            try:
                monitors = monitor_manager.list_monitors(int(owner_user_id))
                events = monitor_manager.get_monitor_events(int(owner_user_id), limit=5)
                if events:
                    latest = events[0]
                    notices.append(ProactiveNotice(
                        notice_type="monitor_change",
                        title=f"Change detected: {latest.get('topic', 'monitor')}",
                        message=str(latest.get("summary") or "Monitored content changed."),
                        action_suggestion="Review the latest update or pause the monitor if no longer needed.",
                        priority="normal",
                    ))
                elif not monitors and lessons:
                    notices.append(ProactiveNotice(
                        notice_type="opportunity",
                        title="Opt-in monitoring available",
                        message="You have no active topic monitors configured.",
                        action_suggestion="Add a topic monitor to track key stocks, projects, or releases.",
                        priority="low",
                    ))
            except Exception:
                pass
        return notices

    def predict_upcoming_needs(
        self,
        owner_user_id: Optional[int] = None,
        memory_engine: Any = None,
    ) -> List[Dict[str, str]]:
        """Anticipate likely upcoming requirements from active goals, projects & preferences."""
        if memory_engine is None:
            from core.intelligence.context_and_memory import ContextAndMemoryEngine
            memory_engine = ContextAndMemoryEngine()
        preds: List[Dict[str, str]] = []
        try:
            active_goals = memory_engine.list_goals(owner_user_id=owner_user_id, status="active")
            today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
            for g in active_goals[:5]:
                due = str(g.get("target_date") or "").strip()
                pct = int(g.get("progress", 0) or 0)
                if due and due <= today and pct < 100:
                    preds.append({
                        "kind": "overdue_goal",
                        "subject": str(g.get("title") or g.get("slug")),
                        "suggestion": "Prioritize remaining steps or revise target date.",
                    })
                elif pct >= 75 and pct < 100:
                    preds.append({
                        "kind": "near_completion",
                        "subject": str(g.get("title") or g.get("slug")),
                        "suggestion": "Schedule final verification and mark goal complete once verified.",
                    })
            projects = memory_engine.recall_typed("project", owner_user_id=owner_user_id, limit=5)
            for p in projects:
                if "todo" in str(p.get("value", "")).lower() or "pending" in str(p.get("value", "")).lower():
                    preds.append({
                        "kind": "pending_project_item",
                        "subject": str(p.get("key") or "project"),
                        "suggestion": "Review pending project note and break into executable steps.",
                    })
        except Exception:
            pass
        return preds

    def generate_daily_report(
        self,
        owner_user_id: Optional[int] = None,
        memory_engine: Any = None,
        monitor_manager: Any = None,
    ) -> Dict[str, Any]:
        """Generate an honest, evidence-based daily intelligence report for one user."""
        if memory_engine is None:
            from core.intelligence.context_and_memory import ContextAndMemoryEngine
            memory_engine = ContextAndMemoryEngine()
        if monitor_manager is None:
            from core.intelligence.proactive_research import get_user_monitor_manager
            monitor_manager = get_user_monitor_manager()

        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        notices = [n.to_dict() for n in self.analyze_user_state(owner_user_id, memory_engine, monitor_manager)]
        predictions = self.predict_upcoming_needs(owner_user_id, memory_engine)
        goals = memory_engine.list_goals(owner_user_id=owner_user_id)
        mem_counts = memory_engine.get_memory_summary(owner_user_id=owner_user_id)
        monitors = monitor_manager.list_monitors(int(owner_user_id)) if owner_user_id is not None else []
        events = monitor_manager.get_monitor_events(int(owner_user_id), limit=10) if owner_user_id is not None else []

        return {
            "generated_at": ts,
            "owner_user_id": owner_user_id,
            "status": "LIVE",
            "goals_summary": {
                "total": len(goals),
                "active": sum(1 for g in goals if g.get("status") == "active"),
                "completed": sum(1 for g in goals if g.get("status") == "completed"),
            },
            "monitors_summary": {
                "total": len(monitors),
                "active": sum(1 for m in monitors if m.get("status") == "active"),
                "recent_events": len(events),
            },
            "memory_counts": mem_counts,
            "proactive_notices": notices,
            "predicted_needs": predictions,
            "recent_monitor_events": events,
        }
