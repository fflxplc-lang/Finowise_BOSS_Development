"""
core/intelligence/chat_intelligence.py — Unified 8-Capability Chat Intelligence Engine for RIYA.

Implements the 8 core capabilities that turn a normal chatbot into an intelligent,
evidence-backed multi-agent assistant (while reusing ALL existing registries & memory):
  1. Intent Router        — domain, topic, depth, language (EN/HI/Hinglish/KN), follow-up
  2. Dynamic Planner      — structured execution steps mapped to the 12 specialized agents
  3. Tool Discovery       — ActionRegistry + PluginRegistry + memory tools + OpenClaw/Agency skills
  4. Tool Execution       — ranked schemas & learned success rates (actual execution via caller)
  5. Research Loop        — Search -> Read -> Cross-check -> Analyze with citations & freshness UTC
  6. Memory Retrieval     — 8-type persistent memory (strictly isolated per owner_user_id)
  7. Verification         — checks tool errors, URL grounding (anti-hallucination), freshness, quality
  8. Response Directives  — multilingual, context-aware, structured ChatGPT-grade instructions
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

CORE_8_CAPABILITIES: tuple[Dict[str, str], ...] = (
    {"id": "1", "key": "intent_router", "name": "Intent Router", "description": "Understands user goal, domain, language (EN/HI/Hinglish/KN), and follow-ups."},
    {"id": "2", "key": "dynamic_planner", "name": "Dynamic Planner", "description": "Builds step-by-step execution plans across the 12 specialized agent roles."},
    {"id": "3", "key": "tool_discovery", "name": "Tool Discovery", "description": "Discovers real executable actions, plugins, MCP tools, and reusable .agents/OpenClaw skills."},
    {"id": "4", "key": "tool_execution", "name": "Tool Execution", "description": "Actually executes tools via Gemini function calling and PermissionManager (never fakes runs)."},
    {"id": "5", "key": "research_loop", "name": "Research Loop", "description": "Search -> Read -> Cross-check -> Analyze with dated evidence and clickable citations."},
    {"id": "6", "key": "memory_retrieval", "name": "Memory Retrieval", "description": "Retrieves 8-type memory (working, episodic, semantic, procedural, project, learning, goal, preference)."},
    {"id": "7", "key": "verification", "name": "Verification", "description": "Validates outputs against real tool results, URL grounding, errors, and data freshness."},
    {"id": "8", "key": "response_generator", "name": "Response Generator", "description": "Synthesizes clear, structured, multilingual answers grounded strictly in verified evidence."},
)

# Synthetic first-class memory tool schemas so Gemini REST can ACTUALLY call recall_memory / save_memory!
MEMORY_TOOL_DECLARATIONS: List[Dict[str, Any]] = [
    {
        "name": "recall_memory",
        "description": (
            "Search RIYA's 8-type persistent memory (episodic, semantic, procedural, project decisions, "
            "learning lessons, goals, preferences, notes) for the current user. Call this whenever Boss "
            "asks about previous conversations, past decisions, project context, or saved preferences."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "query": {"type": "STRING", "description": "Keyword or topic to recall from memory."},
            },
            "required": ["query"],
        },
    },
    {
        "name": "save_memory",
        "description": (
            "Save a rule, fact, preference, project decision, or note into RIYA's persistent SQLite memory "
            "scoped strictly to the current user. Categories: notes | preferences | projects | semantic | "
            "procedural | episodic | goal | learning."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "category": {"type": "STRING", "description": "Memory category (e.g. projects, semantic, preferences, notes, goal)."},
                "key": {"type": "STRING", "description": "Short unique identifier key."},
                "value": {"type": "STRING", "description": "Concise fact, decision, or rule to remember."},
            },
            "required": ["key", "value"],
        },
    },
]

_DOMAIN_TOOL_GROUPS: List[Tuple[Tuple[str, ...], set[str]]] = [
    (("boss", "client", "crm", "profile", "investor", "note", "relationship", "pan", "family", "mapping", "household", "unlink", "head", "brief", "prep", "meeting"),
     {"boss_crm_search", "boss_portfolio", "boss_followups", "boss_financial_plan", "boss_reports", "boss_sop_search", "boss_preview_family_mapping", "boss_update_family_mapping", "boss_meeting_prep"}),
    (("digest", "morning", "daily brief", "aaj ka plan", "aaj kya hai", "today summary", "watchlist"),
     {"boss_morning_digest", "boss_followups", "boss_attendance_status"}),
    (("live sip", "live aum", "total sip", "total aum", "book sip", "book aum", "amara", "hamara", "our sip", "our aum", "dashboard", "nj", "finowise", "anand rathi"),
     {"boss_book_summary", "boss_portfolio", "boss_morning_digest"}),
    (("portfolio", "holding", "allocation", "sip", "aum", "rebalance"),
     {"boss_book_summary", "boss_portfolio", "portfolio_check", "mutual_fund_market", "indian_market_mcp"}),
    (("follow", "pending", "task", "due", "remind", "schedule", "alert", "monitor"),
     {"boss_followups", "boss_create_task", "boss_crm_search", "smart_notifications", "reminder"}),
    (("punch", "attendance", "haziri", "clock in", "clock out", "check in", "check out", "login time", "logout time"),
     {"boss_attendance_status", "boss_attendance_punch", "smart_notifications", "reminder"}),
    (("plan", "goal", "retirement", "corpus", "expense"),
     {"boss_financial_plan", "boss_portfolio", "boss_crm_search", "recall_memory", "save_memory"}),
    (("sop", "procedure", "policy", "guide", "kyc", "onboarding", "onboard", "bounce", "mandate", "iin", "fatca", "nach", "enach"),
     {"boss_sop_search", "boss_crm_search"}),
    (("report", "review", "book"),
     {"boss_reports", "boss_portfolio", "boss_crm_search", "file_processor"}),
    (("sdc", "lms", "course", "training", "lesson", "learning"),
     {"boss_sdc_lookup"}),
    (("nifty", "sensex", "vix", "nav", "mutual fund", "stock", "quote", "market", "sector", "breadth", "equity", "nse", "bse", "amfi", "share", "tcs", "reliance", "hdfc", "icici", "sbi", "infosys", "dma", "52w", "gainer", "loser"),
     {"indian_market_mcp", "nse_official_mcp", "mutual_fund_market", "portfolio_check", "web_search", "boss_portfolio"}),
    (("browser", "screenshot", "website", "url", "http", "navigate", "open", "scrape", "extract"),
     {"playwright_mcp", "web_search", "web_to_api"}),
    (("research", "news", "latest", "search", "compare", "web", "aaj", "khabar", "today", "source", "cite"),
     {"web_search", "playwright_mcp"}),
    (("code", "python", "javascript", "typescript", "script", "debug", "bug", "error", "refactor", "test", "function", "api", "app", "build", "repo"),
     {"code_helper", "dev_agent", "file_controller", "openclaw_skills"}),
    (("data", "csv", "excel", "xlsx", "sql", "database", "chart", "graph", "dataset", "spreadsheet", "calculate"),
     {"file_processor", "code_helper", "boss_reports"}),
    (("file", "pdf", "docx", "word", "pptx", "presentation", "upload", "document", "summarize", "read"),
     {"file_processor", "file_controller"}),
    (("image", "photo", "poster", "thumbnail", "banner", "logo", "draw", "design", "art", "creative", "generate image", "generate photo", "generate poster", "generate video", "generate logo", "generate art", "image banao", "poster banao", "video banao"),
     {"media_generate"}),
    (("music", "song", "audio", "play"),
     {"play_background_music", "youtube_video"}),
    (("video", "youtube", "watch"),
     {"youtube_video", "analyze_youtube_video", "media_generate"}),
    (("weather", "mausam", "temperature", "rain", "forecast"),
     {"weather_report"}),
    (("email", "gmail", "phishing", "spam", "security", "audit", "credential", "password"),
     {"email_security", "system_inventory"}),
    (("remember", "yaad", "memory", "previous", "decision", "last time", "preference", "save", "note kar"),
     {"recall_memory", "save_memory", "self_learn"}),
    (("skill", "agency", "native", "openclaw"),
     {"openclaw_skills", "native_knowledge", "system_inventory"}),
    (("plugin", "notif", "announce", "integration", "connector", "slack", "notion", "calendar", "drive", "github"),
     {"smart_notifications", "manage_plugins", "system_inventory", "openclaw_skills"}),
]

_CORE_GENERAL_TOOLS: set[str] = {
    "indian_market_mcp", "mutual_fund_market", "portfolio_check",
    "web_search", "playwright_mcp", "file_processor", "code_helper",
    "media_generate", "recall_memory", "save_memory",
    "boss_crm_search", "boss_portfolio", "boss_followups", "boss_sop_search",
    "openclaw_skills", "system_inventory",
}

_URL_RE = re.compile(r"https?://[^\s<>'\"\)\]]+")
_MD_LINK_RE = re.compile(r"\[([^\]]{1,120})\]\((https?://[^\s)]+)\)")


@dataclass
class ChatIntelligenceContext:
    intent_domain: str
    intent_action: str
    complexity: str
    risk_level: str
    topic: str
    depth: str
    language: str
    is_followup: bool
    followup_kind: str
    entity: str
    active_agents: List[str] = field(default_factory=list)
    plan_steps: List[Dict[str, Any]] = field(default_factory=list)
    skills_matched: List[Dict[str, str]] = field(default_factory=list)
    memory_used: Dict[str, Any] = field(default_factory=dict)
    memory_prompt_block: str = ""
    skills_prompt_block: str = ""
    research_queries: List[str] = field(default_factory=list)
    freshness_utc: str = ""


def _now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def route_intent(
    message: str,
    prior_rows: Optional[List[Any]] = None,
    parsed_intent: Any = None,
    proactive_analysis: Any = None,
) -> Dict[str, Any]:
    """Capability 1: Unified Intent Router combining IntentUnderstanding + proactive_research."""
    if parsed_intent is None:
        from core.intelligence.intent_understanding import IntentUnderstanding
        parsed_intent = IntentUnderstanding().parse(message, raw_prompt=message)
    if proactive_analysis is None:
        try:
            from core.intelligence.proactive_research import analyze_turn
            proactive_analysis = analyze_turn(message, prior_rows or [])
        except Exception:
            proactive_analysis = None

    domain = getattr(parsed_intent, "primary_domain", "system")
    topic = getattr(proactive_analysis, "topic", domain) if proactive_analysis else domain
    depth = getattr(proactive_analysis, "depth", "comprehensive") if proactive_analysis else "comprehensive"
    lang = getattr(proactive_analysis, "language_hint", "english") if proactive_analysis else "english"
    is_followup = bool(getattr(proactive_analysis, "is_followup", False)) if proactive_analysis else False
    followup_kind = str(getattr(proactive_analysis, "followup_kind", "") or "") if proactive_analysis else ""
    entity = str(getattr(proactive_analysis, "entity", "") or "") if proactive_analysis else ""

    # Catch Hinglish/Kannada broad market asks ("Aaj market kaisa hai?") & bank/stock comparisons cleanly
    low = (message or "").lower()
    if domain == "system" and (
        topic in ("banking_stock", "mutual_fund")
        or any(k in low for k in ("aaj market", "market kaisa", "market kaise", "nifty", "bank nifty", "india vix", "sensex"))
    ):
        if not any(pk in low for pk in ("my portfolio", "mera portfolio", "mere stocks", "my holdings", "meri holdings")):
            domain = "finance"

    return {
        "domain": domain,
        "action_type": getattr(parsed_intent, "action_type", "general_query"),
        "complexity": getattr(parsed_intent, "complexity", "simple"),
        "risk_level": getattr(parsed_intent, "risk_level", "safe"),
        "topic": topic,
        "depth": depth,
        "language": lang,
        "is_followup": is_followup,
        "followup_kind": followup_kind,
        "entity": entity,
        "parsed_intent": parsed_intent,
        "proactive_analysis": proactive_analysis,
    }


def recall_context(
    memory_engine: Any,
    query: str,
    owner_user_id: Optional[int] = None,
    session_id: Optional[str] = None,
    limit: int = 4,
) -> Tuple[str, Dict[str, Any]]:
    """Capability 6: Recall relevant entries across ALL 8 memory types (strictly user-isolated)."""
    if memory_engine is None:
        try:
            from core.intelligence.context_and_memory import ContextAndMemoryEngine
            memory_engine = ContextAndMemoryEngine()
        except Exception:
            return "", {"available": False, "types": {}}

    try:
        mem_ctx = memory_engine.load_relevant_memory(
            query=query,
            limit=limit,
            owner_user_id=owner_user_id,
            session_id=session_id,
        )
    except Exception:
        return "", {"available": False, "types": {}}

    typed = mem_ctx.get("typed_memory") or {}
    goals = mem_ctx.get("active_goals") or []
    tool_scores = mem_ctx.get("tool_scores") or {}
    rules = mem_ctx.get("user_rules") or []

    lines: List[str] = []
    if rules:
        lines.append("Saved Rules: " + " | ".join(str(r)[:120] for r in rules[:4]))
    if goals:
        g_txt = ", ".join(f"{g.get('title', g.get('slug'))} ({g.get('progress', 0)}%)" for g in goals[:4])
        lines.append(f"Active Goals: {g_txt}")

    type_counts: Dict[str, int] = {}
    for mt in ("project", "episodic", "semantic", "procedural", "preference", "learning"):
        entries = typed.get(mt) or []
        type_counts[mt] = len(entries)
        if entries:
            snippet = " | ".join(f"{e.get('key', '')}: {str(e.get('value', ''))[:100]}" for e in entries[:3])
            lines.append(f"{mt.title()} Memory: {snippet}")
    type_counts["working"] = len(typed.get("working") or [])
    type_counts["goal"] = len(goals)
    rules_count = len(rules)
    lessons_count = len(mem_ctx.get("lessons") or {})

    block = ""
    if lines:
        block = "=== 8-TYPE MEMORY CONTEXT (user-isolated) ===\n" + "\n".join(f"- {l}" for l in lines)

    summary = {
        "available": True,
        "total_recalled": sum(type_counts.values()) + rules_count + lessons_count,
        "rules_count": rules_count,
        "lessons_count": lessons_count,
        "types": type_counts,
        "tool_scores_loaded": len(tool_scores),
        "tool_scores": tool_scores,
    }
    return block, summary


def discover_tools_and_skills(
    message: str,
    domain: str,
    topic: str,
    all_decls: List[Dict[str, Any]],
    orchestrator: Any = None,
    learned_scores: Optional[Dict[str, float]] = None,
    max_tools: int = 18,
    prior_rows: Optional[List[Any]] = None,
) -> Tuple[List[Dict[str, Any]], List[str], List[Dict[str, str]], str]:
    """Capability 3: Discover active tools (including memory tools), 12-agent routing, and reusable skills."""
    low = (message or "").lower()
    # On short pronoun/action follow-ups ("can you generate it", "do it", "open it", "banao")
    # OR short client-name confirmations right after a clarification prompt ("Anil", "Sunita Deshpande"),
    # also consider keywords from the recent turn(s) so domain tools stay available.
    match_text = low
    if prior_rows and len(low.split()) <= 7:
        has_action_pronoun = bool(re.search(
            r"\b(it|this|that|them|iska|uska|inki|unki|same|generate|create|make|do|open|download|banao|dikhao|karo)\b",
            low,
        ))
        prev_asst_asked = False
        prev_user_txt = ""
        for pr in prior_rows:
            prd = dict(pr) if not isinstance(pr, dict) else pr
            role_p = str(prd.get("role") or "")
            txt_p = str(prd.get("content") or "").strip().lower()
            if not prev_asst_asked and role_p == "assistant" and (
                "kis client" in txt_p or "which client" in txt_p or "kis ka" in txt_p or "kiska" in txt_p
            ):
                prev_asst_asked = True
            if not prev_user_txt and role_p == "user" and txt_p:
                prev_user_txt = txt_p
            if prev_user_txt and (prev_asst_asked or not has_action_pronoun):
                break
        if prev_user_txt and (has_action_pronoun or (prev_asst_asked and len(low.split()) <= 4)):
            match_text = f"{low} {prev_user_txt}"
    scores = learned_scores or {}

    # Always include synthetic memory tools (so Gemini can actually recall/save memory!)
    seen_names = {str(d.get("name") or "") for d in all_decls}
    combined_decls = list(all_decls)
    for mtool in MEMORY_TOOL_DECLARATIONS:
        if mtool["name"] not in seen_names:
            combined_decls.append(mtool)
            seen_names.add(mtool["name"])

    # Always keep core introspection + memory tools available so Gemini can recall/save decisions on ANY turn
    selected_names = {"system_inventory", "recall_memory", "save_memory"}
    for kws, tnames in _DOMAIN_TOOL_GROUPS:
        # Word-boundary match prevents "nav" in "navigate", "dma" in "roadmap", "nse" in "response", "sip" in "gossip", "test" in "latest"!
        if any(re.search(r"\b" + re.escape(kw.strip()) + r"\b", match_text) for kw in kws):
            selected_names.update(tnames)

    # Also pull by routed domain so terse queries still get the right tools
    domain_extras = {
        "finance": {"indian_market_mcp", "nse_official_mcp", "mutual_fund_market", "web_search", "portfolio_check"},
        "personal_portfolio": {"portfolio_check", "boss_portfolio"},
        "research": {"web_search", "playwright_mcp"},
        "coding": {"code_helper", "dev_agent", "file_controller"},
        "data_analysis": {"file_processor", "code_helper", "boss_reports"},
        "document": {"file_processor", "file_controller", "boss_sop_search", "boss_reports"},
        "creative": {"media_generate", "youtube_video"},
        "automation": {"boss_followups", "boss_create_task", "smart_notifications", "manage_plugins"},
        "browser": {"playwright_mcp", "web_search", "web_to_api"},
        "memory": {"recall_memory", "save_memory", "self_learn"},
        "security": {"email_security", "system_inventory"},
        "skill": {"openclaw_skills", "native_knowledge", "system_inventory"},
    }
    selected_names.update(domain_extras.get(domain, set()))

    # Honor explicit tool names mentioned in the prompt
    for d in combined_decls:
        nm = str(d.get("name") or "")
        if nm and nm.lower() in low:
            selected_names.add(nm)

    if len(selected_names) > 1:
        picked = [d for d in combined_decls if str(d.get("name") or "") in selected_names]
    else:
        picked = [d for d in combined_decls if str(d.get("name") or "") in _CORE_GENERAL_TOOLS]
    if not picked:
        picked = combined_decls[:max_tools]

    # Rank selected tools by learned reliability score (preserving stability)
    picked.sort(key=lambda d: float(scores.get(str(d.get("name") or ""), 0.75)), reverse=True)
    picked = picked[:max_tools]

    # Route the 12 canonical specialized agent roles
    active_agents: List[str] = ["MainOrchestratorAgent", "VerificationAgent"]
    skills_matched: List[Dict[str, str]] = []
    skills_block = ""
    if orchestrator is not None:
        try:
            active_agents = orchestrator.route_agents_for_turn(domain=domain, topic=topic, message=message)
        except Exception:
            pass
        # Reuse existing .agents / OpenClaw skills without duplicating them
        if domain not in ("personal_portfolio", "greeting", "approval"):
            try:
                hits = orchestrator.find_skills(message, limit=3) or []
                for h in hits:
                    skills_matched.append({
                        "skill_id": str(h.get("skill_id") or ""),
                        "name": str(h.get("name") or ""),
                        "source": f"openclaw:{h.get('source', 'catalog')}",
                    })
                if skills_matched:
                    s_lines = [f"- {s['name']} ({s['source']}, id={s['skill_id']})" for s in skills_matched]
                    skills_block = (
                        "Reusable Existing Skills Matched (read-only guidance via openclaw_skills if helpful; do NOT duplicate):\n"
                        + "\n".join(s_lines)
                    )
            except Exception:
                pass

    return picked, active_agents, skills_matched, skills_block


def build_dynamic_plan(
    message: str,
    intent_info: Dict[str, Any],
    active_agents: List[str],
    tool_decls: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Capability 2: Build a concise, transparent multi-step execution plan for the chat turn."""
    domain = intent_info.get("domain", "system")
    avail = {str(d.get("name") or "") for d in tool_decls}

    def _pick(*candidates: str) -> str:
        for c in candidates:
            if c in avail:
                return c
        return candidates[0] if candidates else ""

    if domain == "finance":
        return [
            {"stage": "intent", "agent": "MainOrchestratorAgent", "action": "Route market query & language", "tool": "intent_router"},
            {"stage": "market_data", "agent": "FinanceAgent", "action": "Fetch NIFTY / BANK NIFTY / VIX / NAV live data", "tool": _pick("indian_market_mcp", "mutual_fund_market")},
            {"stage": "research", "agent": "ResearchAgent", "action": "Search & cross-check latest market news and trend", "tool": _pick("web_search")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Verify data freshness, timestamps & citations", "tool": "verification_engine"},
        ]
    if domain == "personal_portfolio":
        return [
            {"stage": "intent", "agent": "MainOrchestratorAgent", "action": "Isolate personal portfolio request (no public substitution)", "tool": "intent_router"},
            {"stage": "portfolio", "agent": "FinanceAgent", "action": "Check authorized personal holdings source", "tool": _pick("portfolio_check", "boss_portfolio")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Verify honesty & no generic index leak", "tool": "verification_engine"},
        ]
    if domain == "data_analysis":
        return [
            {"stage": "memory", "agent": "MemoryAgent", "action": "Load project context & uploaded file paths", "tool": _pick("recall_memory")},
            {"stage": "analyze", "agent": "DataAnalystAgent", "action": "Read CSV/Excel/data and compute metrics", "tool": _pick("file_processor", "code_helper")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Validate figures & summaries", "tool": "verification_engine"},
        ]
    if domain == "coding":
        return [
            {"stage": "memory", "agent": "MemoryAgent", "action": "Load project conventions & rules", "tool": _pick("recall_memory")},
            {"stage": "code", "agent": "CodingAgent", "action": "Write, analyze, or debug implementation", "tool": _pick("code_helper", "dev_agent")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Check syntax, edge cases & test evidence", "tool": "verification_engine"},
        ]
    if domain == "document":
        return [
            {"stage": "read", "agent": "DocumentAgent", "action": "Read/process PDF, DOCX, Excel, or SOP", "tool": _pick("file_processor", "boss_sop_search")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Verify citations & completeness", "tool": "verification_engine"},
        ]
    if domain == "creative":
        return [
            {"stage": "create", "agent": "CreativeAgent", "action": "Generate or process requested media/design asset", "tool": _pick("media_generate", "youtube_video")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Confirm actual artifact creation", "tool": "verification_engine"},
        ]
    if domain == "research":
        return [
            {"stage": "search", "agent": "ResearchAgent", "action": "Search -> Read -> Cross-check multiple sources", "tool": _pick("web_search", "playwright_mcp")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Verify citations, dates & contradictions", "tool": "verification_engine"},
        ]
    if domain in ("browser", "crm"):
        return [
            {"stage": "browse", "agent": "BrowserAgent", "action": "Navigate, inspect DOM & capture snapshot", "tool": _pick("playwright_mcp", "browser_control")},
            {"stage": "verify", "agent": "VerificationAgent", "action": "Verify observed page state", "tool": "verification_engine"},
        ]

    # Default multi-agent plan
    primary = active_agents[1] if len(active_agents) > 1 else "MainOrchestratorAgent"
    return [
        {"stage": "understand", "agent": "MainOrchestratorAgent", "action": f"Route '{domain}' turn & recall context", "tool": "intent_router"},
        {"stage": "execute", "agent": primary, "action": "Answer using verified tools and context", "tool": _pick("web_search", "recall_memory", "system_inventory")},
        {"stage": "verify", "agent": "VerificationAgent", "action": "Validate accuracy, language & honesty", "tool": "verification_engine"},
    ]


def extract_citations(
    reply_text: str,
    research_context: str = "",
    tool_trace: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, str]]:
    """Capability 5: Extract clean, deduplicated citations from tool trace, research context, and reply."""
    evidence_urls: set[str] = set()
    citations: List[Dict[str, str]] = []
    seen: set[str] = set()

    def _add(url: str, title: str = "", source_type: str = "web") -> None:
        u = (url or "").strip().rstrip(".,;:")
        if not u.startswith(("http://", "https://")) or u in seen:
            return
        seen.add(u)
        citations.append({
            "url": u,
            "title": (title or u.split("/")[2] if len(u.split("/")) > 2 else u)[:90],
            "source_type": source_type,
        })

    # 1. Grounded URLs from research context
    for line in (research_context or "").splitlines():
        for u in _URL_RE.findall(line):
            clean_u = u.rstrip(".,;:")
            evidence_urls.add(clean_u)
            t = line.split(":", 1)[0].lstrip("- 0123456789.").strip()
            _add(clean_u, title=t, source_type="research")

    # 2. Grounded URLs from actual executed tool outputs
    for rec in (tool_trace or []):
        preview = str(rec.get("output_preview") or "")
        tname = str(rec.get("tool") or "tool")
        for u in _URL_RE.findall(preview):
            clean_u = u.rstrip(".,;:")
            evidence_urls.add(clean_u)
            _add(clean_u, title=f"Source ({tname})", source_type=tname)

    # 3. Markdown links in reply (only add as verified if URL existed in evidence or no evidence was required)
    for title, u in _MD_LINK_RE.findall(reply_text or ""):
        clean_u = u.rstrip(".,;:")
        if clean_u in evidence_urls:
            _add(clean_u, title=title, source_type="verified_reply")

    return citations[:10]


def verify_chat_output(
    reply_text: str,
    intent_info: Dict[str, Any],
    tool_trace: Optional[List[Dict[str, Any]]] = None,
    research_context: str = "",
    freshness_utc: str = "",
) -> Dict[str, Any]:
    """Capability 7: Verify chat output against actual tool evidence, URL grounding & data freshness."""
    txt = (reply_text or "").strip()
    trace = list(tool_trace or [])
    fresh = freshness_utc or _now_utc()
    warnings: List[str] = []
    checks: List[str] = ["non_empty", "tool_outcome_check", "url_grounding_check", "freshness_check"]

    score = 1.0
    if not txt:
        return {
            "status": "failed",
            "confidence": 0.0,
            "freshness_utc": fresh,
            "checks": checks,
            "warnings": ["Empty assistant response."],
            "tools_ok": 0,
            "tools_failed": 0,
            "citations_count": 0,
        }

    # Check tool failures / timeouts
    tools_failed = sum(1 for t in trace if str(t.get("status") or "").lower() in ("failed", "timeout", "error"))
    tools_ok = sum(1 for t in trace if str(t.get("status") or "").lower() in ("success", "ok"))
    if tools_failed:
        warnings.append(f"{tools_failed} tool call(s) failed or timed out during execution.")
        score -= min(0.4, 0.2 * tools_failed)

    # Detect dead placeholder links like [View SOP](#) or fake interactive-button promises
    dead_links = re.findall(r"\[[^\]]{1,140}\]\(\s*(?:#[^\s)]*|(?:javascript|data|vbscript):[^\s)]*|about:blank)?\s*\)", txt, re.IGNORECASE)
    if dead_links:
        warnings.append(f"Dead/placeholder link(s) detected ({len(dead_links)}). Only real verified URLs or /api/sops/pdf/ links are allowed.")
        checks.append("no_dead_links_check")
        score -= 0.25

    # Check for ungrounded URLs in reply when tools/research ran
    evidence_blob = (research_context or "") + "\n" + "\n".join(str(t.get("output_preview") or "") for t in trace)
    evidence_urls = {u.rstrip(".,;:") for u in _URL_RE.findall(evidence_blob)}
    reply_urls = {u.rstrip(".,;:") for u in _URL_RE.findall(txt)}
    if reply_urls and evidence_urls:
        ungrounded = [u for u in reply_urls if u not in evidence_urls]
        if ungrounded:
            warnings.append(f"{len(ungrounded)} URL(s) in reply were not found in retrieved evidence.")
            score -= 0.15

    domain = intent_info.get("domain", "system")
    low = txt.lower()

    # Detect fabricated code-execution output claims when no code tool actually executed
    code_tools_ran = any(str(t.get("tool") or "") in ("code_helper", "dev_agent") for t in trace)
    if (not code_tools_ran) and re.search(r"(?:actual\s+execution\s*(?:&|and)\s*test\s+results|execution\s+output\s*:|test\s+results\s*:)", low):
        warnings.append("Honesty violation: reply reports 'Actual Execution & Test Results' even though no code execution tool ran.")
        checks.append("no_fabricated_execution_check")
        score -= 0.40

    # Check freshness mention on time-sensitive finance/news queries
    if domain in ("finance", "research") and not any(k in low for k in ("utc", "ist", "as of", "fetched", "today", "source", "http", "unavailable", "not verified", "delayed", "live")):
        warnings.append("Live/research reply does not explicitly state data freshness or source.")
        score -= 0.1

    # Check proactive quality helper when proactive_analysis exists
    proactive_analysis = intent_info.get("proactive_analysis")
    quality_score = None
    if proactive_analysis is not None:
        try:
            from core.intelligence.proactive_research import verify_response_quality
            qr = verify_response_quality(proactive_analysis, txt)
            quality_score = qr.get("score")
        except Exception:
            pass

    citations = extract_citations(txt, research_context=research_context, tool_trace=trace)
    advisory_compliance: Optional[Dict[str, Any]] = None
    if domain in ("finance", "personal_portfolio") or intent_info.get("advisory_mode"):
        try:
            from core.intelligence.advisory_coach import check_compliance_guardrails
            advisory_compliance = check_compliance_guardrails(txt)
            if advisory_compliance.get("warnings"):
                warnings.extend(advisory_compliance["warnings"])
                checks.append("advisory_compliance_check")
                if not advisory_compliance.get("compliant"):
                    penalty = 0.2
                    if advisory_compliance.get("misleading_claims"):
                        penalty = 0.35
                    score -= penalty
            if advisory_compliance.get("missing_blocks") and intent_info.get("advisory_mode"):
                # Don't penalize terse unit tests that have no advisory_mode; do warn on real advisory turns!
                warnings.append(
                    f"Missing mandatory RIA AI Coach block(s): {', '.join(advisory_compliance['missing_blocks'])}"
                )
                score -= 0.1
        except Exception:
            pass

    score = max(0.0, min(1.0, score))
    if score >= 0.85 and tools_failed == 0:
        status = "verified"
    elif score >= 0.55:
        status = "partial"
    else:
        status = "unverified"

    return {
        "status": status,
        "confidence": round(score, 2),
        "quality_score": quality_score,
        "freshness_utc": fresh,
        "checks": checks,
        "warnings": warnings,
        "tools_ok": tools_ok,
        "tools_failed": tools_failed,
        "citations_count": len(citations),
        "citations": citations,
        "advisory_compliance": advisory_compliance,
    }


def build_pipeline_stages(
    intent_info: Dict[str, Any],
    memory_summary: Dict[str, Any],
    tool_decls: List[Dict[str, Any]],
    skills_matched: List[Dict[str, str]],
    plan_steps: List[Dict[str, Any]],
    tool_trace: List[Dict[str, Any]],
    research_context: str,
    verification: Dict[str, Any],
) -> List[Dict[str, str]]:
    """Return the live status of all 8 core intelligence pipeline capabilities for telemetry & UI."""
    return [
        {"id": "1", "key": "intent_router", "label": "Intent Router", "status": "completed", "detail": f"{intent_info.get('domain')} · {intent_info.get('language')}"},
        {"id": "2", "key": "dynamic_planner", "label": "Dynamic Planner", "status": "completed", "detail": f"{len(plan_steps)} step(s)"},
        {"id": "3", "key": "tool_discovery", "label": "Tool Discovery", "status": "completed", "detail": f"{len(tool_decls)} tool(s), {len(skills_matched)} skill(s)"},
        {"id": "4", "key": "tool_execution", "label": "Tool Execution", "status": "completed" if tool_trace else "skipped", "detail": f"{len(tool_trace)} executed" if tool_trace else "Answered from context"},
        {"id": "5", "key": "research_loop", "label": "Research Loop", "status": "completed" if (research_context or any(t.get("tool") == "web_search" for t in tool_trace)) else "skipped", "detail": f"{verification.get('citations_count', 0)} citation(s)"},
        {"id": "6", "key": "memory_retrieval", "label": "Memory Retrieval", "status": "completed" if memory_summary.get("available") else "skipped", "detail": f"{memory_summary.get('total_recalled', 0)} recalled"},
        {"id": "7", "key": "verification", "label": "Verification", "status": verification.get("status", "unverified"), "detail": f"{int((verification.get('confidence') or 0) * 100)}% confidence"},
        {"id": "8", "key": "response_generator", "label": "Response Generator", "status": "completed", "detail": f"{intent_info.get('language')} · {intent_info.get('depth')}"},
    ]


def build_multilingual_directive(language: str, active_agents: List[str], plan_steps: List[Dict[str, Any]]) -> str:
    """Capability 8: Inject concise orchestration, multilingual & execution directives."""
    lang_label = {
        "kannada": "Kannada (ಕನ್ನಡ — natural, clear, accurate)",
        "hindi": "Hindi (Devanagari — natural, clear, accurate)",
        "hinglish": "Hinglish (natural mix of Hindi & English)",
        "english": "English (clear, well-structured, concise yet thorough)",
    }.get(language, "matching Boss's language (English/Hindi/Hinglish/Kannada)")

    agent_line = ", ".join(active_agents) if active_agents else "MainOrchestratorAgent"
    plan_line = " → ".join(f"[{s['agent']}] {s['action']}" for s in plan_steps[:4]) if plan_steps else ""
    parts = [
        "=== RIYA 8-CAPABILITY ORCHESTRATION ===",
        f"Active Specialized Agents: {agent_line}",
        f"Response Language: {lang_label}",
        "Execution Rule: ACTUALLY call the relevant tools/MCPs/memory when needed — NEVER just describe what you would call.",
        "Honesty Rule: NEVER estimate or invent missing live metrics (e.g. India VIX, stock prices, PE ratio, NAV). If a metric is absent from tool output/feed, explicitly say it is unavailable.",
        "Research Loop: For factual/market/news questions, Search -> Read -> Cross-check -> Analyze, state data freshness (UTC/date), and cite real http(s) URLs from tool results.",
    ]
    if plan_line:
        parts.append(f"Execution Plan: {plan_line}")
    return "\n".join(parts)


def record_turn_reflection(
    memory_engine: Any,
    message: str,
    intent_info: Dict[str, Any],
    tool_trace: List[Dict[str, Any]],
    verification: Dict[str, Any],
    owner_user_id: Optional[int] = None,
    session_id: Optional[str] = None,
    task_id: str = "",
) -> None:
    """Post-turn working + episodic memory & tool effectiveness learning (strictly user-isolated)."""
    if memory_engine is None:
        return
    try:
        memory_engine.record_memory(
            "working",
            "last_chat_turn",
            f"[{intent_info.get('domain')}] {(message or '')[:120]} -> verify={verification.get('status')}",
            owner_user_id=owner_user_id,
            session_id=session_id,
        )
    except Exception:
        pass
    try:
        if tool_trace:
            memory_engine.record_memory(
                "episodic",
                f"chat_{task_id or 'turn'}",
                f"[{intent_info.get('domain')}] {len(tool_trace)} tool(s), status={verification.get('status')}: {(message or '')[:100]}",
                owner_user_id=owner_user_id,
            )
            for rec in tool_trace:
                tname = str(rec.get("tool") or "").strip()
                if tname:
                    ok = str(rec.get("status") or "").lower() in ("success", "ok")
                    memory_engine.record_tool_outcome(tname, ok, owner_user_id=owner_user_id)
    except Exception:
        pass
