"""
core/intelligence/verification_engine.py — Self-Reflection & Outcome Verification Engine.
"""
from __future__ import annotations
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

@dataclass
class VerificationResult:
    success: bool
    confidence_score: float
    summary: str
    checks_performed: List[str] = field(default_factory=list)
    anomalies: List[str] = field(default_factory=list)
    recovered: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "success": self.success,
            "confidence_score": round(self.confidence_score, 2),
            "summary": self.summary,
            "checks_performed": self.checks_performed,
            "anomalies": self.anomalies,
            "recovered": self.recovered,
        }

class VerificationEngine:
    _FAILURE_INDICATORS = [
        re.compile(r"\b(failed|error|exception|not found|denied|timeout|unable to|cannot)\b", re.IGNORECASE),
        re.compile(r"\b(traceback|syntaxerror|nameerror|attributeerror|typeerror|importerror|module not found)\b", re.IGNORECASE),
        re.compile(r"\b(unknown action|not built|not available|not implemented|not accessible|refusing to execute|recorded in headless)\b", re.IGNORECASE),
    ]
    _NON_PROOF_TOOLS = frozenset({
        "web_search", "recall_memory", "native_knowledge", "openclaw_skills", "system_inventory",
    })
    _VERIFICATION_STEP_RE = re.compile(r"\b(verify|validate|confirm|check that execution)\b", re.IGNORECASE)
    _MUTATION_GOAL_RE = re.compile(r"\b(delete|remove|update|modify|edit|write|create|install|build|execute|excute|run|send)\b", re.IGNORECASE)
    _STATUS_TAG_RE = re.compile(r"\[STATUS:\s*([^\]]+)\]", re.IGNORECASE)
    _PARTIAL_PLAYBACK_STAGES = frozenset({
        "BROWSER_OPENED",
        "WEBSITE_OPENED",
        "SEARCH_COMPLETED",
        "MEDIA_SELECTED",
        "PLAY_COMMAND_SENT",
    })

    def verify_step_result(
        self,
        step_name: str,
        expected_outcome: str,
        actual_result: Any,
        tool_name: str = "",
    ) -> VerificationResult:
        checks = [
            f"Result existence check for '{step_name}'",
            "Tool error pattern check",
            "Action-vs-informational evidence check",
        ]
        anomalies = []
        score = 1.0

        if actual_result is None or str(actual_result).strip() == "":
            anomalies.append("Tool returned empty or null output")
            score = 0.0

        res_str = str(actual_result or "")

        # Explicit structured [STATUS: ...] contract check (e.g., youtube_video, background_music)
        status_match = self._STATUS_TAG_RE.search(res_str)
        if status_match:
            checks.append("Structured [STATUS: ...] stage check")
            raw_tokens = [tok.strip().upper() for tok in status_match.group(1).split("|") if tok.strip()]
            token_set = set(raw_tokens)
            if "FAILED" in token_set:
                anomalies.append(f"Tool reported explicit FAILED status ({' | '.join(raw_tokens)})")
                score = 0.0
            elif "NOT_VERIFIED" in token_set:
                anomalies.append(f"Action outcome is NOT_VERIFIED ({' | '.join(raw_tokens)})")
                score = min(score, 0.4)
            elif (token_set & self._PARTIAL_PLAYBACK_STAGES) and "PLAYBACK_VERIFIED" not in token_set:
                anomalies.append(f"Incomplete playback stage ({' | '.join(raw_tokens)}); playback not verified")
                score = min(score, 0.4)

        for pat in self._FAILURE_INDICATORS:
            m = pat.search(res_str)
            if m:
                anomalies.append(f"Output contains failure indicator: '{m.group(0)}'")
                score -= 0.6
                break

        # Guard: read-only memory retrieval or web search output is NOT proof of
        # an external state change or post-action verification.
        t_low = (tool_name or "").strip().lower()
        looks_like_memory_dump = res_str.strip().startswith("Stored facts matching")
        looks_like_search_dump = res_str.strip().startswith("Search results for:")
        is_verify_step = bool(self._VERIFICATION_STEP_RE.search(f"{step_name} {expected_outcome}"))
        expects_mutation = bool(self._MUTATION_GOAL_RE.search(expected_outcome or ""))

        if looks_like_memory_dump and (is_verify_step or t_low == "recall_memory"):
            anomalies.append("Memory retrieval is informational only and cannot verify an executed action")
            score = 0.0
        elif t_low in self._NON_PROOF_TOOLS and is_verify_step and t_low != "system_inventory":
            anomalies.append(f"Read-only tool '{t_low}' cannot prove action completion")
            score = 0.0
        elif (t_low == "web_search" or looks_like_search_dump) and expects_mutation:
            anomalies.append("Web search snippets cannot verify a requested state-changing action")
            score = 0.0

        success = (score >= 0.6) and not anomalies
        summary = f"Step '{step_name}' verified." if success else f"Step '{step_name}' verification failed: {', '.join(anomalies)}"
        return VerificationResult(success=success, confidence_score=max(0.0, min(1.0, score)), summary=summary, checks_performed=checks, anomalies=anomalies)

    def evaluate_task_completion(self, user_goal: str, step_results: List[Dict[str, Any]]) -> VerificationResult:
        checks = ["All plan steps executed", "Individual step verification results", "Resolution of user goal"]
        total_steps = len(step_results)
        if total_steps == 0:
            return VerificationResult(success=False, confidence_score=0.0, summary="No steps were executed.", checks_performed=checks, anomalies=["Empty execution trace"])
        failed_steps = [s for s in step_results if not s.get("success", False)]
        score = (total_steps - len(failed_steps)) / total_steps
        anomalies = []
        if failed_steps:
            anomalies.append(f"{len(failed_steps)} of {total_steps} steps failed verification.")
        success = len(failed_steps) == 0
        summary = f"All {total_steps} actions executed and verified successfully." if success else f"Task partially failed: {len(failed_steps)} steps encountered issues."
        return VerificationResult(success=success, confidence_score=score, summary=summary, checks_performed=checks, anomalies=anomalies)
