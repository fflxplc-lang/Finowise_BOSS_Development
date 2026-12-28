"""
core/intelligence — Autonomous Intelligence Engine for RIYA.
"""
from core.intelligence.conversation_manager import ConversationManager, ConversationState, ConversationTurn
from core.intelligence.intent_understanding import IntentUnderstanding, ParsedIntent
from core.intelligence.context_and_memory import ContextAndMemoryEngine, MEMORY_TYPES
from core.intelligence.planning_engine import PlanningEngine, ExecutionPlan, PlanStep
from core.intelligence.model_router import ModelRouter, ModelStatus
from core.intelligence.safety_guard import SafetyGuard, AuditRecord
from core.intelligence.verification_engine import VerificationEngine, VerificationResult
from core.intelligence.recovery_engine import RecoveryEngine, DiagnosticResult
from core.intelligence.agent_orchestrator import AgentOrchestrator, AgentNode, AgentMessage
from core.intelligence.proactive_monitor import ProactiveMonitor, ProactiveNotice
from core.intelligence.engine import IntelligenceEngine, ExecutionReport

__all__ = [
    "IntelligenceEngine", "ExecutionReport", "ConversationManager", "ConversationState",
    "ConversationTurn", "IntentUnderstanding", "ParsedIntent", "ContextAndMemoryEngine", "MEMORY_TYPES",
    "PlanningEngine", "ExecutionPlan", "PlanStep", "AgentOrchestrator", "AgentNode",
    "AgentMessage", "ModelRouter", "ModelStatus", "SafetyGuard", "AuditRecord",
    "VerificationEngine", "VerificationResult", "RecoveryEngine", "DiagnosticResult",
    "ProactiveMonitor", "ProactiveNotice",
]

from core.intelligence.agentic_roadmap import AgenticRoadmapManager, RoadmapPillar
from core.intelligence.integration_registry import get_integrations_registry, audit_skill_categories, SKILL_CATEGORIES
from core.intelligence.chat_intelligence import CORE_8_CAPABILITIES, MEMORY_TOOL_DECLARATIONS
from core.intelligence.advisory_coach import (
    ADVISORY_IDENTITY,
    GOVERNANCE_LINE,
    ADVISORY_MODES,
    is_advisory_query,
    detect_advisory_mode,
    build_advisory_system_prompt,
    sanitize_advisory_output,
    check_compliance_guardrails,
    scrub_client_pii,
    format_inr,
    normalize_percent,
    normalize_score_10,
    compute_dqvt_composite,
)
__all__.extend([
    "AgenticRoadmapManager", "RoadmapPillar",
    "get_integrations_registry", "audit_skill_categories", "SKILL_CATEGORIES",
    "CORE_8_CAPABILITIES", "MEMORY_TOOL_DECLARATIONS",
    "ADVISORY_IDENTITY", "GOVERNANCE_LINE", "ADVISORY_MODES",
    "is_advisory_query", "detect_advisory_mode", "build_advisory_system_prompt",
    "sanitize_advisory_output", "check_compliance_guardrails", "scrub_client_pii",
    "format_inr", "normalize_percent", "normalize_score_10", "compute_dqvt_composite",
])
