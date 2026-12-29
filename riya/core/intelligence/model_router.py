"""
core/intelligence/model_router.py — Live AI Model Router & Execution Monitor.
"""
from __future__ import annotations
import hashlib
import json
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple


# Explicit read-only tool allowlist (fail-closed: ANY tool NOT listed here is
# treated as side-effecting so a Gemini fallback NEVER replays a CRM mutation!).
READ_ONLY_TOOLS = frozenset({
    "boss_crm_search",
    "boss_portfolio",
    "boss_followups",
    "boss_financial_plan",
    "boss_sop_search",
    "boss_reports",
    "boss_sdc_lookup",
    "boss_preview_family_mapping",
    "boss_attendance_status",
    "boss_meeting_prep",
    "boss_morning_digest",
    "boss_book_summary",
    "recall_memory",
    "search_memory",
    "web_search",
    "news_brief",
    "weather_check",
    "market_quote",
    "market_analysis",
    "mutual_fund_lookup",
    "stock_lookup",
})


def is_side_effecting_tool(tool_name: str, args: Optional[Dict[str, Any]] = None) -> bool:
    """Fail-closed side-effect classifier.

    Returns False ONLY for known pure read-only tools. All create/update/delete,
    messaging, memory writes, host tools, and unknown tools return True.
    """
    name = str(tool_name or "").strip().lower()
    if not name:
        return True
    if name in READ_ONLY_TOOLS:
        return False
    # Explicitly treat any mutating verb or unknown tool as side-effecting.
    return True


def make_idempotency_key(
    session_id: str,
    task_id: str,
    tool_name: str,
    args: Optional[Dict[str, Any]] = None,
) -> str:
    """Deterministic idempotency key preventing duplicate CRM/side-effect execution."""
    try:
        canonical_args = json.dumps(args or {}, sort_keys=True, default=str, separators=(",", ":"))
    except Exception:
        canonical_args = str(args or {})
    raw = f"{session_id}|{task_id}|{str(tool_name or '').strip().lower()}|{canonical_args}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def select_provider_for_turn(
    primary_provider: str,
    tool_decls: Optional[List[Dict[str, Any]]] = None,
    supports_tools: bool = False,
) -> Tuple[str, str]:
    """Capability-aware Single Door provider selection.

    Returns (provider_id, routing_reason):
      - Default ``gemini`` always stays on ``gemini``.
      - Company/OpenAI/Ollama routes complex/tool-requiring turns to ``gemini``
        when ``supports_tools`` is False (fail-closed capability gate).
    """
    prim = str(primary_provider or "gemini").strip().lower()
    if prim not in ("openai", "ollama"):
        return "gemini", "primary_provider=gemini"
    has_tools = bool(tool_decls)
    if has_tools and not supports_tools:
        return "gemini", f"capability_fallback:{prim}_no_tool_support"
    return prim, f"primary_provider={prim}"


def can_safely_fallback_to_gemini(executed_side_effects: Optional[List[str]]) -> bool:
    """Allow automatic Gemini fallback ONLY when ZERO side-effecting tools have executed."""
    return not bool(executed_side_effects)

@dataclass
class ModelStatus:
    provider: str
    model_name: str
    status: str = "NOT_VERIFIED"
    configured: bool = True
    credential_present: bool = False
    verified: bool = False
    current_request: str = ""
    input_tokens: int = 0
    output_tokens: int = 0
    last_latency_ms: float = 0.0
    execution_start_time: float = 0.0
    last_active: float = field(default_factory=time.time)
    error_info: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "provider": self.provider,
            "model_name": self.model_name,
            "status": self.status,
            "configured": self.configured,
            "credential_present": self.credential_present,
            "verified": self.verified,
            "current_request": self.current_request,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "latency_ms": round(self.last_latency_ms, 1),
            "error_info": self.error_info,
            "last_active": self.last_active,
        }


class ModelRouter:
    def __init__(self, broadcast_fn: Optional[Callable[[Dict[str, Any]], Any]] = None):
        self.broadcast_fn = broadcast_fn
        self._models: Dict[str, ModelStatus] = {
            "gemini-3.8-flash": ModelStatus(provider="Google Gemini", model_name="gemini-3.8-flash"),
            "gemini-2.5-flash": ModelStatus(provider="Google Gemini", model_name="gemini-2.5-flash"),
            "gemini-live": ModelStatus(provider="Google Gemini", model_name="gemini-3.8-live"),
            "ollama-local": ModelStatus(provider="Ollama", model_name="llama3.2", credential_present=True),
            "openai-compat": ModelStatus(provider="OpenAI Compatible", model_name="gpt-4o-mini", credential_present=True),
        }
        self._sync_provider_statuses()

    def _read_authoritative_provider_map(self) -> Dict[str, Dict[str, Any]]:
        """Read cached provider states from IntegrationAdapter if initialized (no live network call)."""
        try:
            from dashboard.integration.session_adapter import IntegrationAdapter

            inst = IntegrationAdapter._instance
            if inst and getattr(inst, "_provider_cache", None):
                return {str(p.get("id")): p for p in inst._provider_cache if isinstance(p, dict) and p.get("id")}
        except Exception:
            pass
        return {}

    def _sync_provider_statuses(self) -> None:
        """Align unverified/idle model states with authoritative provider health and credential state."""
        prov_map = self._read_authoritative_provider_map()
        gem_prov = prov_map.get("gemini")

        gem_key = ""
        gem_last_err = ""
        try:
            from core import gemini as core_gemini

            gem_key = core_gemini.api_key()
            gem_last_err = core_gemini.get_last_error()
        except Exception:
            pass

        for model in self._models.values():
            if model.status in ("EXECUTING", "FAILED"):
                continue
            if model.provider == "Google Gemini":
                if gem_prov:
                    model.configured = bool(gem_prov.get("configured", False))
                    model.credential_present = bool(gem_prov.get("credential_present", False))
                    model.verified = bool(gem_prov.get("verified", False))
                    model.status = str(gem_prov.get("status") or "NOT_VERIFIED")
                    model.error_info = gem_prov.get("error")
                elif gem_last_err == "Gemini authentication failed: API key rejected. Check Gemini credential configuration.":
                    model.configured = True
                    model.credential_present = bool(gem_key)
                    model.verified = False
                    model.status = "ERROR"
                    model.error_info = gem_last_err
                elif not gem_key:
                    model.configured = False
                    model.credential_present = False
                    model.verified = False
                    model.status = "UNAVAILABLE"
                    model.error_info = "Missing or placeholder Gemini credential"
                else:
                    model.configured = True
                    model.credential_present = True
                    model.verified = False
                    model.status = "NOT_VERIFIED"
                    model.error_info = None
            else:
                local_key = "local-ollama" if model.provider == "Ollama" else "local-openai"
                local_prov = prov_map.get(local_key)
                if local_prov:
                    model.configured = bool(local_prov.get("configured", True))
                    model.credential_present = bool(local_prov.get("credential_present", True))
                    model.verified = bool(local_prov.get("verified", False))
                    model.status = str(local_prov.get("status") or "NOT_VERIFIED")
                    model.error_info = local_prov.get("error")
                else:
                    model.configured = True
                    model.credential_present = True
                    model.verified = False
                    model.status = "NOT_VERIFIED"
                    model.error_info = None

    def set_broadcast_fn(self, fn: Callable[[Dict[str, Any]], Any]) -> None:
        self.broadcast_fn = fn

    def select_model_for_task(self, domain: str, complexity: str) -> str:
        if domain in ("coding", "planning") or complexity == "multi_step":
            return "gemini-3.8-flash"
        elif domain == "vision":
            return "gemini-2.5-flash"
        return "gemini-3.8-flash"

    def mark_executing(self, model_key: str, request_desc: str) -> None:
        model = self._models.get(model_key)
        if model:
            model.status = "EXECUTING"
            model.current_request = request_desc[:80]
            model.execution_start_time = time.time()
            self._emit_telemetry(model)

    def mark_complete(
        self,
        model_key: str,
        in_tokens: int = 0,
        out_tokens: int = 0,
        llm_invoked: bool = True,
    ) -> None:
        model = self._models.get(model_key)
        if model:
            latency = (time.time() - model.execution_start_time) * 1000 if model.execution_start_time else 0.0
            # Only claim LIVE/verified when an actual LLM call succeeded.
            if llm_invoked:
                model.status = "LIVE"
                model.verified = True
                model.error_info = None
            model.last_latency_ms = latency
            model.input_tokens += in_tokens
            model.output_tokens += out_tokens
            model.last_active = time.time()
            self._emit_telemetry(model)

    def mark_failed(self, model_key: str, error: str) -> None:
        model = self._models.get(model_key)
        if model:
            model.status = "FAILED"
            model.verified = False
            model.error_info = error
            self._emit_telemetry(model)

    def get_models_snapshot(self) -> List[Dict[str, Any]]:
        self._sync_provider_statuses()
        return [m.to_dict() for m in self._models.values()]

    def _emit_telemetry(self, model: ModelStatus) -> None:
        if self.broadcast_fn:
            try:
                self.broadcast_fn({
                    "type": "model_telemetry",
                    "model": model.to_dict(),
                    "all_models": self.get_models_snapshot(),
                })
            except Exception:
                pass
