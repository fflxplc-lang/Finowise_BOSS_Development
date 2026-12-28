"""
core/intelligence/engine.py — Master RIYA Autonomous Intelligence Engine.
"""
from __future__ import annotations
import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

from core.intelligence.conversation_manager import ConversationManager, ConversationState
from core.intelligence.intent_understanding import IntentUnderstanding, ParsedIntent
from core.intelligence.context_and_memory import ContextAndMemoryEngine
from core.intelligence.planning_engine import PlanningEngine, ExecutionPlan, PlanStep
from core.intelligence.agent_orchestrator import AgentOrchestrator
from core.intelligence.model_router import ModelRouter
from core.intelligence.safety_guard import SafetyGuard
from core.intelligence.verification_engine import VerificationEngine, VerificationResult
from core.intelligence.recovery_engine import RecoveryEngine
from core.intelligence.proactive_monitor import ProactiveMonitor
from core.task_progress import emit_progress

@dataclass
class ExecutionReport:
    task_id: str
    original_prompt: str
    resolved_prompt: str
    plan: Optional[ExecutionPlan]
    verification: VerificationResult
    final_response: str
    duration_s: float
    agent_telemetry: List[Dict[str, Any]] = field(default_factory=list)
    model_telemetry: List[Dict[str, Any]] = field(default_factory=list)
    recovered: bool = False
    loop_trace: List[Dict[str, Any]] = field(default_factory=list)
    proactive_notices: List[Dict[str, Any]] = field(default_factory=list)
    strategy_adaptations: List[Dict[str, Any]] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "task_id": self.task_id,
            "original_prompt": self.original_prompt,
            "resolved_prompt": self.resolved_prompt,
            "plan": self.plan.to_dict() if self.plan else None,
            "verification": self.verification.to_dict(),
            "final_response": self.final_response,
            "duration_s": round(self.duration_s, 2),
            "recovered": self.recovered,
            "loop_trace": self.loop_trace,
            "proactive_notices": self.proactive_notices,
            "strategy_adaptations": self.strategy_adaptations,
        }

class IntelligenceEngine:
    def __init__(self, action_runner: Optional[Callable[[str, Dict[str, Any]], Any]] = None, broadcast_fn: Optional[Callable[[Dict[str, Any]], Any]] = None):
        self.action_runner = action_runner
        self.broadcast_fn = broadcast_fn
        self.conversation = ConversationManager()
        self._conversations: "OrderedDict[str, ConversationManager]" = OrderedDict()
        self._conversations_lock = threading.Lock()
        self._max_conversations = 200
        self.intent = IntentUnderstanding()
        self.memory = ContextAndMemoryEngine()
        self.planner = PlanningEngine()
        self.models = ModelRouter(broadcast_fn=self.broadcast_fn)
        self.safety = SafetyGuard()
        self.verification = VerificationEngine()
        self.recovery = RecoveryEngine()
        self.proactive = ProactiveMonitor()
        self.orchestrator = AgentOrchestrator(action_runner=self._execute_tool_wrapper, broadcast_fn=self.broadcast_fn)

    def set_action_runner(self, runner: Callable[[str, Dict[str, Any]], Any]) -> None:
        self.action_runner = runner
        self.orchestrator.set_action_runner(self._execute_tool_wrapper)

    def set_broadcast_fn(self, fn: Callable[[Dict[str, Any]], Any]) -> None:
        self.broadcast_fn = fn
        self.models.set_broadcast_fn(fn)
        self.orchestrator.set_broadcast_fn(fn)

    def _execute_tool_wrapper(self, name: str, args: Dict[str, Any]) -> Any:
        if self.action_runner:
            return self.action_runner(name, args)
        raise RuntimeError(f"Tool '{name}' cannot execute: no action_runner is configured.")

    def _get_conversation(self, user_id: Optional[int] = None, session_id: Optional[str] = None) -> ConversationManager:
        """Return a tenant/session-isolated ConversationManager for concurrent multi-user requests."""
        if user_id is None and not session_id:
            return self.conversation
        key = f"u:{user_id if user_id is not None else 'anon'}|s:{session_id or 'default'}"
        with self._conversations_lock:
            conv = self._conversations.get(key)
            if conv is None:
                conv = ConversationManager()
                self._conversations[key] = conv
                while len(self._conversations) > self._max_conversations:
                    self._conversations.popitem(last=False)
            else:
                self._conversations.move_to_end(key)
            return conv

    def process_user_instruction(
        self,
        text: str,
        task_id: Optional[str] = None,
        degraded: bool = False,
        emit_terminal: bool = True,
        user_id: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> ExecutionReport:
        start_time = time.time()
        task_id = task_id or f"task_{uuid.uuid4().hex[:8]}"
        conv = self._get_conversation(user_id=user_id, session_id=session_id)
        loop_trace: List[Dict[str, Any]] = []
        strategy_adaptations: List[Dict[str, Any]] = []

        def _trace(stage: str, detail: str) -> None:
            loop_trace.append({"step": len(loop_trace) + 1, "stage": stage, "detail": detail[:200]})

        # Phase 1: Observe
        _trace("observe", f"Received instruction ({len(text or '')} chars)")
        try:
            self.memory.record_memory("working", "last_task", f"{task_id}: {(text or '')[:120]}", owner_user_id=user_id, session_id=session_id)
        except Exception:
            pass

        # Phase 2: Understand
        conv.set_state(ConversationState.THINKING, "Understanding user instruction")
        resolved_text = conv.resolve_references(text)
        conv.add_user_turn(text, task_id=task_id)
        conv.set_active_goal(resolved_text)
        parsed_intent = self.intent.parse(resolved_text, raw_prompt=text)
        _trace("understand", f"domain={parsed_intent.primary_domain} complexity={parsed_intent.complexity}")

        # Phase 3: Recall 8-Type Memory (strictly isolated per user)
        mem_ctx = self.memory.load_relevant_memory(
            resolved_text, limit=5, owner_user_id=user_id, session_id=session_id,
        )
        learned_scores = mem_ctx.get("tool_scores") or {}
        _trace(
            "recall_memory",
            f"rules={len(mem_ctx.get('user_rules', []))} goals={len(mem_ctx.get('active_goals', []))} learned_tools={len(learned_scores)}",
        )

        emit_progress(task_id=task_id, event_type="task_accepted", description=f"Task accepted: {resolved_text[:60]}", metadata={"intent": parsed_intent.to_dict(), "rules_loaded": len(mem_ctx.get("user_rules", []))})

        # Phase 4: Plan (pass unified task_id to all orchestrator steps so DB records never get stuck)
        conv.set_state(ConversationState.PLANNING, "Formulating execution plan")
        self.orchestrator.update_agent_status("PlanningAgent", "ACTIVE", task=resolved_text[:80], progress=30)
        try:
            plan = self.planner.create_plan(resolved_text, parsed_intent, task_id=task_id)
        except TypeError:
            # Backward-compatible with test fakes overriding create_plan(goal, intent)
            plan = self.planner.create_plan(resolved_text, parsed_intent)
        self.orchestrator.update_agent_status("PlanningAgent", "IDLE", task="Plan ready", progress=100)
        plan.status = "in_progress"
        _trace("plan", f"steps={len(plan.steps)}")

        # Phase 5: Select Agents & Tools (Tool Intelligence)
        tool_pick = self.orchestrator.select_best_tool(resolved_text, learned_scores=learned_scores)
        _trace("select_agents_and_tools", f"picked={tool_pick.get('selected_tool')} source={tool_pick.get('source')}")

        step_results: List[Dict[str, Any]] = []
        failed_step_ids = set()
        completed_step_ids = set()
        any_recovery_attempted = False

        # Phase 6 & 7: Execute (dependency-aware, parallelizing independent ready steps) & Verify Results
        conv.set_state(ConversationState.EXECUTING, "Executing multi-agent plan")
        pending_steps = list(plan.steps)
        executed_count = 0
        while pending_steps:
            ready_batch: List[PlanStep] = []
            still_waiting: List[PlanStep] = []
            for st in pending_steps:
                deps = list(getattr(st, "dependencies", []) or [])
                if any(d in failed_step_ids for d in deps):
                    st.status = "skipped"
                    st.error = f"Prerequisite step(s) {[d for d in deps if d in failed_step_ids]} failed."
                    step_results.append({"step_id": st.step_id, "name": st.name, "success": False, "error": st.error})
                    failed_step_ids.add(st.step_id)
                    executed_count += 1
                    continue
                if all(d in completed_step_ids for d in deps):
                    ready_batch.append(st)
                else:
                    still_waiting.append(st)
            pending_steps = still_waiting
            if not ready_batch:
                # Cycle or unresolved dependency safety valve
                for st in pending_steps:
                    st.status = "skipped"
                    st.error = "Unresolved step dependencies."
                    step_results.append({"step_id": st.step_id, "name": st.name, "success": False, "error": st.error})
                    failed_step_ids.add(st.step_id)
                break

            runnable_batch: List[PlanStep] = []
            for st in ready_batch:
                executed_count += 1
                plan.current_step_idx = executed_count
                st.status = "running"
                is_permitted = self.safety.evaluate_and_approve(
                    task_id=task_id, action_name=st.tool_name, target=st.description,
                    risk_level=parsed_intent.risk_level, params=st.tool_args,
                )
                if not is_permitted:
                    st.status = "failed"
                    st.error = "Operation denied by safety policy."
                    step_results.append({"step_id": st.step_id, "name": st.name, "success": False, "error": st.error})
                    failed_step_ids.add(st.step_id)
                else:
                    runnable_batch.append(st)

            if not runnable_batch:
                continue

            model_key = self.models.select_model_for_task(parsed_intent.primary_domain, parsed_intent.complexity)
            self.models.mark_executing(model_key, runnable_batch[0].description)
            batch_outcomes = self.orchestrator.execute_parallel_steps(runnable_batch, task_id=task_id)

            for step in runnable_batch:
                ok_exec, actual_res, step_error = batch_outcomes.get(step.step_id, (False, None, "No execution outcome"))
                if ok_exec:
                    self.models.mark_complete(model_key, in_tokens=0, out_tokens=0, llm_invoked=False)
                else:
                    self.models.mark_failed(model_key, step_error or "execution error")
                    conv.set_state(ConversationState.PROCESSING, f"Diagnosing recovery for step {step.step_id}")
                    recovered, rec_res, diag = self.recovery.attempt_recovery(
                        task_id=task_id, step_id=step.step_id, error_str=step_error or "",
                        retry_fn=lambda s=step: self.orchestrator.execute_agent_step(s, task_id=task_id),
                    )
                    if recovered:
                        actual_res = rec_res
                        step_error = None
                        any_recovery_attempted = True
                    else:
                        adapt = self.recovery.propose_fallback_strategy(step.tool_name, step_error or "", tried_tools=[step.tool_name])
                        strategy_adaptations.append({"step_id": step.step_id, "tool": step.tool_name, **adapt})
                        step.status = "failed"
                        step.error = f"{step_error} (Recovery: {diag.remediation_strategy})"
                        failed_step_ids.add(step.step_id)
                        try:
                            from actions.self_learning import record_lesson
                            record_lesson(
                                f"step_fail_{step.tool_name}",
                                f"Goal '{resolved_text[:60]}' failed on {step.tool_name}: {(step_error or '')[:160]}",
                                owner_user_id=user_id,
                            )
                        except Exception:
                            pass

                conv.set_state(ConversationState.VERIFYING, f"Verifying step {step.step_id}")
                v_res = self.verification.verify_step_result(
                    step_name=step.name,
                    expected_outcome=step.description,
                    actual_result=actual_res,
                    tool_name=step.tool_name,
                )
                step.result = actual_res
                step.verification_status = "verified" if v_res.success else "unverified"
                if v_res.success:
                    step.status = "completed"
                    completed_step_ids.add(step.step_id)
                else:
                    if step.status not in ("failed", "skipped"):
                        anomaly_text = " ".join(v_res.anomalies).lower()
                        if "not_verified" in anomaly_text or "incomplete playback stage" in anomaly_text:
                            step.status = "unverified"
                        else:
                            step.status = "failed"
                    failed_step_ids.add(step.step_id)
                    if not step.error:
                        step.error = v_res.summary

                # Record tool effectiveness inside Learning Memory (strictly per user)
                try:
                    self.memory.record_tool_outcome(step.tool_name, v_res.success, owner_user_id=user_id)
                except Exception:
                    pass
                step_results.append({"step_id": step.step_id, "name": step.name, "success": v_res.success, "result": actual_res, "error": step.error})

        _trace("execute", f"completed={len(completed_step_ids)} failed={len(failed_step_ids)} adaptations={len(strategy_adaptations)}")

        final_verification = self.verification.evaluate_task_completion(resolved_text, step_results)
        plan.status = "completed" if final_verification.success else "failed"
        _trace("verify_results", f"success={final_verification.success} confidence={round(final_verification.confidence_score, 2)}")

        # Phase 8: Reflect & Learn (Episodic + Learning Memory)
        self.orchestrator.update_agent_status("LearningAgent", "ACTIVE", task="Recording reflection", progress=50)
        try:
            self.memory.record_memory(
                "episodic",
                f"task_{task_id}",
                f"{'OK' if final_verification.success else 'WARN'} [{parsed_intent.primary_domain}] {resolved_text[:120]}",
                owner_user_id=user_id,
            )
            if final_verification.success and plan.steps:
                self.memory.record_strategy_pattern(
                    parsed_intent.primary_domain,
                    plan.steps[0].tool_name,
                    f"Verified {len(plan.steps)} step(s) for '{resolved_text[:80]}'",
                    owner_user_id=user_id,
                )
        except Exception:
            pass
        self.orchestrator.update_agent_status("LearningAgent", "IDLE", task="Reflection saved", progress=100)
        _trace("reflect_and_learn", "Recorded episodic event and tool learning stats")

        # Phase 9: Monitor Next Actions (Proactive Agent)
        self.orchestrator.update_agent_status("ProactiveAgent", "ACTIVE", task="Identifying next actions", progress=60)
        proactive_notices: List[Dict[str, Any]] = []
        try:
            proactive_notices = [
                n.to_dict() for n in self.proactive.analyze_user_state(
                    owner_user_id=user_id, memory_engine=self.memory,
                )[:3]
            ]
        except Exception:
            proactive_notices = []
        self.orchestrator.update_agent_status("ProactiveAgent", "IDLE", task="Ready", progress=100)
        _trace("monitor_next_actions", f"notices={len(proactive_notices)}")

        conv.set_state(ConversationState.SPEAKING, "Synthesizing report")
        final_response = self._synthesize_response(resolved_text, parsed_intent, plan, final_verification, degraded=degraded)
        conv.add_assistant_turn(final_response, task_id=task_id)
        conv.set_state(ConversationState.IDLE, "Standing by")

        if emit_terminal:
            term_status = "degraded" if degraded else ("completed" if final_verification.success else "failed")
            term_event = "task_completed" if (final_verification.success and not degraded) else "task_failed"
            emit_progress(
                task_id=task_id,
                event_type=term_event,
                description=f"{'Fallback completed' if degraded else 'Task complete'}: {final_verification.summary}",
                step_num=len(plan.steps),
                total_steps=len(plan.steps),
                status=term_status,
            )
        duration = time.time() - start_time
        return ExecutionReport(
            task_id=task_id, original_prompt=text, resolved_prompt=resolved_text, plan=plan,
            verification=final_verification, final_response=final_response, duration_s=duration,
            agent_telemetry=self.orchestrator.get_agents_telemetry(), model_telemetry=self.models.get_models_snapshot(),
            recovered=any_recovery_attempted,
            loop_trace=loop_trace,
            proactive_notices=proactive_notices,
            strategy_adaptations=strategy_adaptations,
        )

    def _synthesize_response(
        self,
        goal: str,
        intent: ParsedIntent,
        plan: ExecutionPlan,
        verification: VerificationResult,
        degraded: bool = False,
    ) -> str:
        if getattr(intent, "is_greeting", False):
            return "Riya online, Boss. Awaiting orders."
        if intent.primary_domain == "approval":
            return (
                "No pending action is waiting for approval in this session, Boss. "
                "Please specify which action, plugin, or file you want me to run (no tool was executed)."
            )
        if not plan.steps:
            return (
                "I could not identify a specific executable action for that request, Boss, "
                "so I did not guess or run any tool. Please tell me the exact task, file, or tool you want to run."
            )
        lines = []
        if degraded:
            lines.append(
                f"Primary LLM unavailable — ran in DEGRADED fallback mode for: '{goal}' ({verification.summary}). "
                "Results below are NOT confirmed as a completed primary-agent action."
            )
        elif verification.success:
            lines.append(f"Operation complete, Boss. I've executed and verified the task: '{goal}'.")
        else:
            lines.append(f"Task executed with warnings, Boss: {verification.summary}")
        completed = [s for s in plan.steps if s.status == "completed"]
        if completed:
            lines.append("Actions completed:")
            for s in completed:
                preview = str(s.result).strip()[:280] if s.result else s.description
                lines.append(f"  * {s.name} ({s.assigned_agent}): {preview}")
        unverified = [s for s in plan.steps if s.status == "unverified"]
        if unverified:
            lines.append("Unverified / partial steps:")
            for s in unverified:
                preview = str(s.result).strip()[:360] if s.result else (s.error or s.description)
                lines.append(f"  * {s.name} ({s.assigned_agent}): {preview}")
        failed = [s for s in plan.steps if s.status == "failed"]
        if failed:
            lines.append("Failed steps:")
            for s in failed:
                lines.append(f"  * {s.name} ({s.assigned_agent}): {s.error}")
        suggestion = self.proactive.formulate_next_steps(intent.primary_domain, goal)
        if suggestion:
            lines.append(f"\n{suggestion}")
        return "\n".join(lines)
