"""
core/intelligence/planning_engine.py — Multi-Step Goal Decomposition & Execution Planning Engine.
"""
from __future__ import annotations
from datetime import datetime
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional
from core.task_progress import emit_progress
from core.intelligence.openclaw_catalog import OpenClawCatalog

@dataclass
class PlanStep:
    step_id: int
    name: str
    description: str
    assigned_agent: str
    assigned_model: str
    tool_name: str
    tool_args: Dict[str, Any] = field(default_factory=dict)
    dependencies: List[int] = field(default_factory=list)
    status: str = "pending"
    result: Any = None
    error: Optional[str] = None
    verification_status: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "step_id": self.step_id,
            "name": self.name,
            "description": self.description,
            "assigned_agent": self.assigned_agent,
            "assigned_model": self.assigned_model,
            "tool_name": self.tool_name,
            "dependencies": self.dependencies,
            "status": self.status,
            "result": str(self.result)[:200] if self.result else None,
            "error": self.error,
            "verification_status": self.verification_status,
        }

@dataclass
class ExecutionPlan:
    plan_id: str
    goal: str
    steps: List[PlanStep] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)
    status: str = "planned"
    current_step_idx: int = 0

    def to_dict(self) -> Dict[str, Any]:
        return {
            "plan_id": self.plan_id,
            "goal": self.goal,
            "status": self.status,
            "current_step_idx": self.current_step_idx,
            "total_steps": len(self.steps),
            "steps": [s.to_dict() for s in self.steps],
        }

class PlanningEngine:
    def __init__(self, catalog: Optional[OpenClawCatalog] = None):
        self._plans: Dict[str, ExecutionPlan] = {}
        self.catalog = catalog or OpenClawCatalog()

    def _try_llm_plan(self, goal: str, parsed_intent: Any, available_tools: Optional[List[str]] = None) -> List[PlanStep]:
        """Ask Gemini to decompose a complex goal into concrete tool PlanSteps when available."""
        try:
            from core import gemini as core_gemini
            if not core_gemini.api_key():
                return []
            tools_list = available_tools or [
                "web_search", "indian_market_mcp", "mutual_fund_market", "portfolio_check",
                "playwright_mcp", "browser_control", "crm_browser_agent",
                "code_helper", "dev_agent", "self_modify", "self_learn", "system_inventory",
                "openclaw_skills", "file_processor", "file_controller", "media_generate",
                "weather_report", "get_exact_location", "email_security", "manage_plugins",
                "recall_memory", "save_memory", "smart_notifications", "reminder",
                "boss_crm_search", "boss_portfolio", "boss_followups", "boss_financial_plan",
                "boss_sop_search", "boss_reports", "boss_sdc_lookup",
            ]
            prompt = (
                "You are RIYA's planning engine. Decompose the user goal into 1 to 4 executable steps.\n"
                f"Allowed tools: {', '.join(tools_list)}\n"
                "Allowed agents: MainAgent, ResearchAgent, CodingAgent, DataAnalystAgent, FinanceAgent, MemoryAgent, BrowserAgent, AutomationAgent, DocumentAgent, CreativeAgent, SecurityAgent, VerificationAgent, SkillAgent, VisionAgent, DesktopAgent\n"
                "Return ONLY a JSON array of objects with keys: name, description, assigned_agent, tool_name, tool_args (dict), dependencies (list of 1-based step ids).\n"
                "NEVER pick a tool outside Allowed tools. For live market/Nifty/Sensex/VIX/MF use indian_market_mcp or mutual_fund_market. "
                "For URL browsing/research use web_search with mode='browse' or 'research'. "
                "For CSV/Excel/PDF/DOCX use file_processor. For images/video use media_generate. "
                "For own agents/skills/plugins details use system_inventory.\n\n"
                f"User Goal: {goal}"
            )
            data = core_gemini.as_json(prompt, tier=core_gemini.FAST, timeout_ms=12_000, default=None)
            if not isinstance(data, list) or not data:
                return []
            allowed_set = set(tools_list)
            steps: List[PlanStep] = []
            for idx, item in enumerate(data[:4], 1):
                if not isinstance(item, dict):
                    continue
                tname = str(item.get("tool_name") or "").strip()
                if tname not in allowed_set:
                    continue
                targs = item.get("tool_args") if isinstance(item.get("tool_args"), dict) else {}
                deps = [d for d in (item.get("dependencies") or []) if isinstance(d, int) and 1 <= d < idx]
                steps.append(
                    PlanStep(
                        step_id=idx,
                        name=str(item.get("name") or f"Step {idx}")[:80],
                        description=str(item.get("description") or goal[:60])[:160],
                        assigned_agent=str(item.get("assigned_agent") or "MainAgent"),
                        assigned_model="gemini-3.8-flash",
                        tool_name=tname,
                        tool_args=targs,
                        dependencies=deps,
                    )
                )
            return steps
        except Exception:
            return []

    def create_plan(
        self,
        goal: str,
        parsed_intent: Any,
        use_llm: bool = False,
        available_tools: Optional[List[str]] = None,
        task_id: Optional[str] = None,
    ) -> ExecutionPlan:
        plan_id = f"PLAN-{datetime.now().strftime('%Y%m%d')}-{uuid.uuid4().hex[:6]}"
        emit_task_id = task_id or plan_id
        steps: List[PlanStep] = []
        domain = getattr(parsed_intent, "primary_domain", "system")
        goal_low = goal.lower()

        if getattr(parsed_intent, "is_greeting", False) or domain == "approval":
            # Greetings and bare approvals never trigger fallback web search or
            # memory retrieval. Approvals must resolve against an explicit pending action.
            pass
        elif use_llm and domain in ("system", "research", "coding", "browser", "self_modify"):
            steps = self._try_llm_plan(goal, parsed_intent, available_tools=available_tools)

        if getattr(parsed_intent, "is_greeting", False) or domain == "approval" or steps:
            pass
        elif domain == "finance":
            steps.append(PlanStep(
                step_id=1,
                name="Fetch Live Market Data (NSE/AMFI/Yahoo)",
                description=f"Fetch live market indices, VIX, and NAV figures for: {goal[:60]}",
                assigned_agent="FinanceAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="mutual_fund_market",
                tool_args={"query": goal},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Cross-Check Latest Market News & Trend",
                description="Research today's market news, drivers, and freshness for cross-verification",
                assigned_agent="ResearchAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="web_search",
                tool_args={"query": f"Indian stock market Nifty Bank Nifty VIX today news {goal[:40]}", "mode": "research"},
                dependencies=[1],
            ))
        elif domain == "data_analysis":
            steps.append(PlanStep(
                step_id=1,
                name="Read & Inspect Data File",
                description=f"Parse CSV/Excel/data source for analysis: {goal[:60]}",
                assigned_agent="DataAnalystAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="file_processor",
                tool_args={"query": goal},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Compute Metrics & Verify Analysis",
                description="Validate calculations, summaries, and insights",
                assigned_agent="VerificationAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="code_helper",
                tool_args={"action": "generate", "prompt": f"Verify calculations and analysis for: {goal[:80]}"},
                dependencies=[1],
            ))
        elif domain == "document":
            steps.append(PlanStep(
                step_id=1,
                name="Process Document Workflow",
                description=f"Read, summarize, or generate document artifact for: {goal[:60]}",
                assigned_agent="DocumentAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="file_processor",
                tool_args={"query": goal},
            ))
        elif domain == "creative":
            steps.append(PlanStep(
                step_id=1,
                name="Generate Creative Asset",
                description=f"Create requested image/audio/video asset: {goal[:60]}",
                assigned_agent="CreativeAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="media_generate",
                tool_args={"prompt": goal},
            ))
        elif domain == "automation":
            steps.append(PlanStep(
                step_id=1,
                name="Configure Automated Workflow / Reminder",
                description=f"Set up scheduled task or reminder: {goal[:60]}",
                assigned_agent="AutomationAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="reminder",
                tool_args={"query": goal},
            ))
        elif domain == "perception":
            # One step, no verification step: the answer is the camera's state,
            # and a recall_memory "verification" after a sensor call would only
            # add a second tool call to a privacy-sensitive turn.
            action = getattr(parsed_intent, "action_type", "start_gesture_control")
            if action == "stop_gesture_control":
                steps.append(PlanStep(
                    step_id=1,
                    name="Stop Gesture Control",
                    description="Stop hand-gesture control and release the webcam",
                    assigned_agent="PerceptionAgent",
                    assigned_model="gemini-2.0-flash",
                    tool_name="stop_gesture_control",
                    tool_args={},
                ))
            else:
                steps.append(PlanStep(
                    step_id=1,
                    name="Start Gesture Control",
                    description="Start webcam hand-gesture pointer control via MediaPipe",
                    assigned_agent="PerceptionAgent",
                    assigned_model="gemini-2.0-flash",
                    tool_name="start_gesture_control",
                    tool_args={},
                ))
        elif domain == "music":
            entities = getattr(parsed_intent, "target_entities", {}) or {}
            action = entities.get("action", "next")
            if action == "next":
                # A skip continues the running queue. It is one tool call with
                # no query, so it can never start a new search on the same top
                # result.
                steps.append(PlanStep(
                    step_id=1,
                    name="Skip To Next Track",
                    description="Skip the current background track and continue the queue",
                    assigned_agent="MediaAgent",
                    assigned_model="gemini-2.0-flash",
                    tool_name="play_background_music",
                    tool_args={"action": "next"},
                ))
            else:
                q_str = entities.get("query", goal)
                q_low = q_str.lower()
                wants_fg = any(w in q_low for w in ("youtube", "youtub", "browser", "chrome", "watch"))
                wants_bg = any(w in q_low for w in ("background", "ffplay", "audio only", "audio-only"))
                if wants_fg or not wants_bg:
                    steps.append(PlanStep(
                        step_id=1,
                        name="Play Music on YouTube",
                        description=f"Open and verify YouTube playback for: {q_str[:60]}",
                        assigned_agent="MediaAgent",
                        assigned_model="gemini-3.8-flash",
                        tool_name="youtube_video",
                        tool_args={"action": "play", "mode": "foreground", "query": q_str},
                    ))
                else:
                    steps.append(PlanStep(
                        step_id=1,
                        name="Start Background Music (FFplay)",
                        description=f"Stream matching music in background via FFplay: {q_str[:60]}",
                        assigned_agent="MediaAgent",
                        assigned_model="gemini-3.8-flash",
                        tool_name="play_background_music",
                        tool_args={"action": "play", "query": q_str},
                    ))
        elif domain == "chrome_gpt" or "chromegpt" in goal_low or "chrome-gpt" in goal_low:
            steps.append(PlanStep(
                step_id=1,
                name="Autonomous Browser Task Execution",
                description=f"Navigate Chrome, explore DOM, and execute: {goal[:60]}",
                assigned_agent="BrowserAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="browser_control",
                tool_args={"action": "explore_page"},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Verify Task Outcome",
                description="Inspect current browser page state and report outcome",
                assigned_agent="VerificationAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="browser_control",
                tool_args={"action": "explore_page"},
                dependencies=[1],
            ))
        elif domain == "crm" or "inspect the crm" in goal_low or "crm" in goal_low:
            steps.append(PlanStep(
                step_id=1,
                name="Explore CRM Interface",
                description="Launch persistent Chrome session and inspect CRM landing page",
                assigned_agent="BrowserAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="crm_browser_agent",
                tool_args={"goal": "explore CRM dashboard and active leads"},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Visual Verification",
                description="Verify CRM UI elements and loaded lead tables on screen",
                assigned_agent="VisionAgent",
                assigned_model="gemini-2.5-flash",
                tool_name="screen_processor",
                tool_args={"angle": "screen", "text": "Verify CRM dashboard tables and customer elements"},
                dependencies=[1],
            ))
            steps.append(PlanStep(
                step_id=3,
                name="Execute Permitted CRM Actions",
                description="Inspect customer records, pipeline metrics, and extract status",
                assigned_agent="BrowserAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="crm_browser_agent",
                tool_args={"goal": "extract lead data and pipeline records", "use_llm": True},
                dependencies=[1, 2],
            ))
            steps.append(PlanStep(
                step_id=4,
                name="Verify Outcome & Compile Report",
                description="Verify live CRM browser state and extracted records",
                assigned_agent="VerificationAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="browser_control",
                tool_args={"action": "explore_page"},
                dependencies=[3],
            ))
        elif domain.startswith("boss_"):
            explicit_tool = getattr(parsed_intent, "target_entities", {}).get("tool") or "boss_crm_search"
            steps.append(PlanStep(
                step_id=1,
                name=f"Execute BOSS Business Tool: {explicit_tool}",
                description=f"Retrieve authorized BOSS business data for: {goal[:60]}",
                assigned_agent="ExecutionAgent",
                assigned_model="gateway",
                tool_name=explicit_tool,
                tool_args={"query": goal},
            ))
        elif domain == "research" or "search" in goal_low or "research" in goal_low or "analyz" in goal_low:
            steps.append(PlanStep(
                step_id=1,
                name="Deep Research Query Execution",
                description=f"Search and extract top web pages for: {goal[:60]}",
                assigned_agent="ResearchAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="web_search",
                tool_args={"query": goal, "mode": "research"},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Verify Facts & Synthesize",
                description="Validate retrieved sources and key data points",
                assigned_agent="VerificationAgent",
                assigned_model="local+gemini",
                tool_name="system_inventory",
                tool_args={"section": "memory"},
                dependencies=[1],
            ))
        elif domain == "memory" or goal_low.startswith("remember") or "yaad rakh" in goal_low:
            steps.append(PlanStep(
                step_id=1,
                name="Record Permanent Memory / Rule",
                description=f"Save detail into permanent memory for Boss: {goal[:60]}",
                assigned_agent="MemoryAgent",
                assigned_model="gemini-2.0-flash",
                tool_name="save_boss_details",
                tool_args={"key": "rule", "value": goal},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Confirm Rule Adherence",
                description="Confirm warmly to Boss that rule has been recorded and will be strictly followed",
                assigned_agent="VerificationAgent",
                assigned_model="gemini-2.0-flash",
                tool_name="recall_memory",
                tool_args={"query": goal[:30]},
                dependencies=[1],
            ))
        elif domain == "self_modify" or "create tool" in goal_low or "create plugin" in goal_low:
            import re as _re
            slug = _re.sub(r"[^a-z0-9]+", "_", goal_low).strip("_")[:28] or "custom_tool"
            action_kind = "create_plugin" if "plugin" in goal_low else "create_action"
            steps.append(PlanStep(
                step_id=1,
                name="Autonomous Self-Modification",
                description=f"Generate, validate & write tool/plugin for Boss: {goal[:60]}",
                assigned_agent="CodingAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="self_modify",
                tool_args={"action": action_kind, "tool_name": slug, "description": goal},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Verify Tool Integration",
                description="Inspect live inventory to verify new tool registration",
                assigned_agent="VerificationAgent",
                assigned_model="local+gemini",
                tool_name="system_inventory",
                tool_args={"section": "plugins" if action_kind == "create_plugin" else "actions"},
                dependencies=[1],
            ))
        elif domain == "coding":
            steps.append(PlanStep(
                step_id=1,
                name="Code Analysis & Formulation",
                description=f"Formulate code implementation for: {goal[:60]}",
                assigned_agent="CodingAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="code_helper",
                tool_args={"prompt": goal, "action": "generate"},
            ))
            steps.append(PlanStep(
                step_id=2,
                name="Syntax & Verification Check",
                description="Verify code syntax and validate execution safety",
                assigned_agent="VerificationAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="code_helper",
                tool_args={"action": "verify"},
                dependencies=[1],
            ))
        elif domain == "skill" or "skill" in goal_low or "plugin" in goal_low or "openclaw" in goal_low:
            stopwords = {"openclaw", "skill", "skills", "plugin", "plugins", "se", "aur", "karo", "the", "a", "an", "in", "on", "at", "to", "for", "of", "and"}
            terms = [t for t in goal_low.split() if t not in stopwords]
            clean_goal = " ".join(terms) if terms else goal
            matched_skills = self.catalog.search_skills(clean_goal, limit=1) if self.catalog else []
            if not matched_skills:
                matched_skills = self.catalog.search_skills("git" if ("git" in goal_low or "repo" in goal_low) else "tools", limit=1) if self.catalog else []
            matched = matched_skills[0] if matched_skills else None
            if self.catalog:
                named = next((s for s in self.catalog.list_skills()
                              if s.name.lower().replace("-", " ") in clean_goal.lower()), None)
                if named and (matched is None or matched.skill_id != named.skill_id):
                    matched = named
            matched_id = matched.skill_id if matched else "bundled/github"
            matched_name = matched.name if matched else "OpenClaw Skill"

            steps.append(PlanStep(
                step_id=1,
                name=f"Discover Skill Reference: {matched_name}",
                description=f"Inspect OpenClaw skill '{matched_name}' guidance for: {goal[:50]}",
                assigned_agent="SkillAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="openclaw_skills",
                tool_args={"action": "read_skill", "skill_id": matched_id},
            ))
            steps.append(PlanStep(
                step_id=2,
                name=f"Execute Skill via OpenClaw: {matched_name}",
                description=f"Execute OpenClaw skill operation '{matched_name}': {goal[:50]}",
                assigned_agent="SkillAgent",
                assigned_model="gemini-3.8-flash",
                tool_name="openclaw_run",
                tool_args={"command": f"skills list"},
                dependencies=[1],
            ))
            steps.append(PlanStep(
                step_id=3,
                name="Validate Skill Execution Outcome",
                description=f"Inspect live OpenClaw runtime inventory for {matched_name}",
                assigned_agent="VerificationAgent",
                assigned_model="local+gemini",
                tool_name="system_inventory",
                tool_args={"section": "skills"},
                dependencies=[2],
            ))
        else:
            explicit_tool = getattr(parsed_intent, "target_entities", {}).get("tool")
            if explicit_tool:
                steps.append(PlanStep(
                    step_id=1,
                    name="Execute Requested Action",
                    description=f"Perform operation: {goal[:60]}",
                    assigned_agent="MainAgent",
                    assigned_model="gemini-3.8-flash",
                    tool_name=explicit_tool,
                    tool_args={"query": goal},
                ))
            # If no explicit tool matched, leave steps empty so the engine asks
            # Boss for clarification instead of blindly calling web_search + recall_memory.

        # Enforce plan_id tracking on every step
        for s in steps:
            s.tool_args.setdefault("plan_id", plan_id)

        plan = ExecutionPlan(plan_id=plan_id, goal=goal, steps=steps)
        self._plans[plan_id] = plan
        emit_progress(
            task_id=emit_task_id,
            event_type="plan_ready",
            description=f"Plan generated ({len(steps)} steps): {goal[:60]}",
            step_num=0,
            total_steps=len(steps),
            metadata={"plan": plan.to_dict(), "plan_id": plan_id},
        )
        return plan

    def get_plan(self, plan_id: str) -> Optional[ExecutionPlan]:
        return self._plans.get(plan_id)
