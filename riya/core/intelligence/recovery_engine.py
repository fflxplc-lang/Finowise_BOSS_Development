"""
core/intelligence/recovery_engine.py — Diagnostic Error Analysis & Safe Recovery Engine.
"""
from __future__ import annotations
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional
from core.task_progress import emit_progress

@dataclass
class DiagnosticResult:
    error_class: str
    can_retry: bool
    remediation_strategy: str
    details: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "error_class": self.error_class,
            "can_retry": self.can_retry,
            "remediation_strategy": self.remediation_strategy,
            "details": self.details,
        }

class RecoveryEngine:
    def diagnose(self, error_str: str, context: Optional[Dict[str, Any]] = None) -> DiagnosticResult:
        low = (error_str or "").lower()
        if any(w in low for w in ("timeout", "timed out", "timedout")):
            return DiagnosticResult(error_class="TIMEOUT", can_retry=True, remediation_strategy="retry_backoff", details="Execution timeout. Retry with delay.")
        if any(w in low for w in ("element not found", "selector", "waiting for locator", "no element")):
            return DiagnosticResult(error_class="ELEMENT_NOT_FOUND", can_retry=True, remediation_strategy="switch_selector", details="Target element not found. Use alternate locator.")
        if any(w in low for w in ("login", "unauthorized", "auth", "401", "403", "captcha", "mfa")):
            return DiagnosticResult(error_class="AUTH_REQUIRED", can_retry=False, remediation_strategy="prompt_user_login", details="Authentication challenge. Request user sign in.")
        if any(w in low for w in ("rate limit", "429", "quota", "resource_exhausted")):
            return DiagnosticResult(error_class="RATE_LIMIT", can_retry=True, remediation_strategy="retry_backoff", details="Rate limit. Retry after backoff.")
        if any(w in low for w in ("permission denied", "access denied", "operation not permitted")):
            return DiagnosticResult(error_class="PERMISSION_DENIED", can_retry=False, remediation_strategy="abort", details="Permission denied. Requires admin approval.")
        return DiagnosticResult(error_class="TOOL_FAILURE", can_retry=True, remediation_strategy="fallback_agent", details="Tool failure. Attempt secondary agent.")

    def propose_fallback_strategy(
        self,
        tool_name: str,
        error_str: str,
        tried_tools: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Adaptive planning helper: propose an alternate permitted tool/strategy when a step fails."""
        diag = self.diagnose(error_str)
        tried = {t.lower() for t in (tried_tools or [])}
        t_low = (tool_name or "").strip().lower()
        fallback_map: Dict[str, List[str]] = {
            "playwright_mcp": ["browser_control", "web_search"],
            "browser_control": ["playwright_mcp", "web_search"],
            "indian_market_mcp": ["mutual_fund_market", "web_search"],
            "mutual_fund_market": ["indian_market_mcp", "web_search"],
            "web_search": ["playwright_mcp"],
            "code_helper": ["dev_agent"],
            "dev_agent": ["code_helper"],
            "file_processor": ["file_controller"],
        }
        if not diag.can_retry:
            return {
                "adaptive_action": "abort_and_escalate",
                "error_class": diag.error_class,
                "alternate_tool": None,
                "reason": diag.details,
            }
        candidates = [c for c in fallback_map.get(t_low, []) if c.lower() not in tried]
        if candidates:
            return {
                "adaptive_action": "switch_tool",
                "error_class": diag.error_class,
                "alternate_tool": candidates[0],
                "reason": f"Primary tool '{tool_name}' failed ({diag.error_class}); switch to permitted fallback '{candidates[0]}'.",
            }
        return {
            "adaptive_action": diag.remediation_strategy,
            "error_class": diag.error_class,
            "alternate_tool": None,
            "reason": diag.details,
        }

    def attempt_recovery(self, task_id: str, step_id: int, error_str: str, retry_fn: Callable[[], Any], max_retries: int = 2) -> tuple[bool, Any, DiagnosticResult]:
        diag = self.diagnose(error_str)
        if not diag.can_retry:
            return False, None, diag
        emit_progress(
            task_id=task_id,
            event_type="safe_recovery_attempted",
            description=f"Attempting recovery ({diag.error_class}): {diag.remediation_strategy}",
            step_num=step_id,
            metadata=diag.to_dict(),
        )
        for attempt in range(1, max_retries + 1):
            time.sleep(0.1 * attempt)
            try:
                result = retry_fn()
                if result and not any(w in str(result).lower() for w in ("failed", "error", "exception")):
                    return True, result, diag
            except Exception as e:
                error_str = str(e)
        return False, None, diag
