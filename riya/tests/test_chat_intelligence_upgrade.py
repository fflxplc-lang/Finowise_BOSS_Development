"""
tests/test_chat_intelligence_upgrade.py — Comprehensive tests for RIYA's upgraded
12-agent architecture, 8-capability chat intelligence pipeline, honest integration
registry, skill category audit, and frontend metadata contract.
"""
from __future__ import annotations

from unittest.mock import patch

from core.intelligence.agent_orchestrator import AgentOrchestrator, CANONICAL_12_AGENTS
from core.intelligence.chat_intelligence import (
    CORE_8_CAPABILITIES,
    build_dynamic_plan,
    build_multilingual_directive,
    build_pipeline_stages,
    discover_tools_and_skills,
    extract_citations,
    route_intent,
    verify_chat_output,
)
from core.intelligence.integration_registry import (
    SKILL_CATEGORIES,
    audit_skill_categories,
    get_integrations_registry,
)
from core.intelligence.intent_understanding import IntentUnderstanding
from core.intelligence.planning_engine import PlanningEngine


def test_12_canonical_agents_and_nodes_present():
    orch = AgentOrchestrator()
    agents_12 = orch.get_canonical_12_agents()
    assert len(CANONICAL_12_AGENTS) == 12
    assert len(agents_12) == 12
    keys = {a["key"] for a in agents_12}
    expected = {
        "MainOrchestratorAgent",
        "ResearchAgent",
        "CodingAgent",
        "DataAnalystAgent",
        "FinanceAgent",
        "MemoryAgent",
        "BrowserAgent",
        "AutomationAgent",
        "DocumentAgent",
        "CreativeAgent",
        "SecurityAgent",
        "VerificationAgent",
    }
    assert keys == expected
    # Every canonical role maps to a live node in orchestrator.agents
    for spec in CANONICAL_12_AGENTS:
        assert spec["node_name"] in orch.agents


def test_aaj_market_kaisa_hai_end_to_end_routing():
    iu = IntentUnderstanding()
    parsed = iu.parse("Aaj market kaisa hai?")
    assert parsed.primary_domain == "finance"

    info = route_intent("Aaj market kaisa hai?", parsed_intent=parsed)
    assert info["domain"] == "finance"
    assert info["language"] == "hinglish"

    orch = AgentOrchestrator()
    fake_decls = [
        {"name": "indian_market_mcp", "description": "NSE/AMFI MCP", "parameters": {"type": "OBJECT", "properties": {}}},
        {"name": "mutual_fund_market", "description": "MF market", "parameters": {"type": "OBJECT", "properties": {}}},
        {"name": "web_search", "description": "Web search", "parameters": {"type": "OBJECT", "properties": {}}},
        {"name": "portfolio_check", "description": "Personal portfolio", "parameters": {"type": "OBJECT", "properties": {}}},
    ]
    decls, active_agents, _skills, _sblock = discover_tools_and_skills(
        "Aaj market kaisa hai?",
        domain=info["domain"],
        topic=info["topic"],
        all_decls=fake_decls,
        orchestrator=orch,
    )
    names = {d["name"] for d in decls}
    assert "indian_market_mcp" in names
    assert "web_search" in names
    # Synthetic memory tools must always be discoverable
    assert "recall_memory" in names
    assert "save_memory" in names
    assert "FinanceAgent" in active_agents
    assert "ResearchAgent" in active_agents
    assert "VerificationAgent" in active_agents

    plan = PlanningEngine().create_plan("Aaj market kaisa hai?", parsed)
    assert len(plan.steps) == 2
    assert plan.steps[0].assigned_agent == "FinanceAgent"
    assert plan.steps[1].assigned_agent == "ResearchAgent"
    assert plan.steps[1].tool_name == "web_search"


def test_new_domains_data_document_creative_automation():
    iu = IntentUnderstanding()
    orch = AgentOrchestrator()

    p_data = iu.parse("Analyze this CSV dataset and make a chart")
    assert p_data.primary_domain == "data_analysis"
    assert "DataAnalystAgent" in orch.route_agents_for_turn(p_data.primary_domain, message=p_data.raw_prompt)

    p_doc = iu.parse("Summarize this PDF report for me")
    assert p_doc.primary_domain == "document"
    assert "DocumentAgent" in orch.route_agents_for_turn(p_doc.primary_domain, message=p_doc.raw_prompt)

    p_cre = iu.parse("Generate an image poster for our launch")
    assert p_cre.primary_domain == "creative"
    assert "CreativeAgent" in orch.route_agents_for_turn(p_cre.primary_domain, message=p_cre.raw_prompt)

    p_auto = iu.parse("Schedule a task to send daily report")
    assert p_auto.primary_domain == "automation"
    assert "AutomationAgent" in orch.route_agents_for_turn(p_auto.primary_domain, message=p_auto.raw_prompt)


def test_multilingual_directive_supports_kannada_hindi_hinglish_english():
    for lang, marker in (
        ("kannada", "ಕನ್ನಡ"),
        ("hindi", "Devanagari"),
        ("hinglish", "Hinglish"),
        ("english", "English"),
    ):
        txt = build_multilingual_directive(lang, ["MainOrchestratorAgent", "FinanceAgent"], [])
        assert marker in txt
        assert "ACTUALLY call" in txt


def test_verification_grounding_and_citations():
    research_ctx = "- NIFTY Update: Up 0.5% today | Source: https://example.com/nifty-today"
    trace = [
        {
            "tool": "web_search",
            "status": "success",
            "output_preview": "Markets higher https://example.com/market-wrap",
        }
    ]
    good_reply = "NIFTY is up 0.5% as of 2026-12-23 UTC. Source: https://example.com/nifty-today"
    v_good = verify_chat_output(good_reply, {"domain": "finance"}, tool_trace=trace, research_context=research_ctx)
    assert v_good["status"] == "verified"
    assert v_good["confidence"] >= 0.85
    assert v_good["citations_count"] == 2

    bad_url_reply = "Check https://hallucinated-site.invalid/fake for details."
    v_bad = verify_chat_output(bad_url_reply, {"domain": "finance"}, tool_trace=trace, research_context=research_ctx)
    assert any("not found in retrieved evidence" in w for w in v_bad["warnings"])
    assert v_bad["confidence"] < v_good["confidence"]

    failed_trace = [{"tool": "web_search", "status": "failed", "output_preview": "Timeout"}]
    v_fail = verify_chat_output("Some answer", {"domain": "finance"}, tool_trace=failed_trace)
    assert v_fail["tools_failed"] == 1
    assert v_fail["status"] != "verified"

    cites = extract_citations(good_reply, research_context=research_ctx, tool_trace=trace)
    assert {c["url"] for c in cites} == {"https://example.com/nifty-today", "https://example.com/market-wrap"}


def test_pipeline_stages_returns_all_8_capabilities():
    assert len(CORE_8_CAPABILITIES) == 8
    intent_info = {"domain": "finance", "language": "hinglish", "depth": "comprehensive"}
    mem_summary = {"available": True, "total_recalled": 3}
    plan_steps = build_dynamic_plan("Aaj market kaisa hai?", intent_info, ["MainOrchestratorAgent", "FinanceAgent"], [{"name": "indian_market_mcp"}, {"name": "web_search"}])
    stages = build_pipeline_stages(
        intent_info=intent_info,
        memory_summary=mem_summary,
        tool_decls=[{"name": "indian_market_mcp"}],
        skills_matched=[],
        plan_steps=plan_steps,
        tool_trace=[{"tool": "indian_market_mcp", "status": "success"}],
        research_context="Source: https://example.com/news",
        verification={"status": "verified", "confidence": 0.95, "citations_count": 1},
    )
    assert len(stages) == 8
    assert [s["key"] for s in stages] == [c["key"] for c in CORE_8_CAPABILITIES]


def test_integrations_registry_is_honest(monkeypatch):
    for var in ("GMAIL_CLIENT_ID", "GMAIL_CREDENTIALS_PATH", "GMAIL_REFRESH_TOKEN", "GMAIL_APP_PASSWORD",
                "GOOGLE_CALENDAR_TOKEN", "GOOGLE_CALENDAR_CREDENTIALS", "GCAL_CLIENT_ID",
                "GITHUB_TOKEN", "GH_TOKEN", "GOOGLE_DRIVE_TOKEN", "GOOGLE_DRIVE_CREDENTIALS",
                "GDRIVE_CLIENT_ID", "SLACK_BOT_TOKEN", "SLACK_WEBHOOK_URL", "SLACK_TOKEN",
                "NOTION_API_KEY", "NOTION_TOKEN"):
        monkeypatch.delenv(var, raising=False)
    reg = get_integrations_registry()
    ids = {i["id"]: i for i in reg["integrations"]}
    for expected in ("gmail", "google_calendar", "github", "google_drive", "slack", "notion", "boss_crm", "indian_market_mcp", "playwright_mcp"):
        assert expected in ids
    # Without env credentials, optional plugins must honestly report NOT connected
    assert ids["slack"]["connected"] is False
    assert ids["notion"]["connected"] is False
    assert ids["github"]["connected"] is False


def test_skill_categories_audit_reuses_existing_skills():
    audit = audit_skill_categories()
    assert audit["duplication_policy"] == "reuse_existing_only"
    assert len(audit["categories"]) == len(SKILL_CATEGORIES) == 12
    assert audit["total_audited"] > 0


def test_session_adapter_send_chat_message_emits_intelligence_metadata():
    from dashboard.integration.session_adapter import IntegrationAdapter

    adapter = IntegrationAdapter()
    fake_res = {
        "text": "NIFTY 50 is at 24,500 as of 2026-12-23 UTC. Source: https://example.com/nse",
        "tool_trace": [
            {
                "round": 1,
                "tool": "indian_market_mcp",
                "args": {"action": "call_tool", "tool_name": "get_nse_index_quote"},
                "status": "success",
                "duration_ms": 120.5,
                "output_preview": "NIFTY 50: 24500 https://example.com/nse",
            }
        ],
        "model": "gemini-3.8-flash",
        "input_tokens": 120,
        "output_tokens": 60,
        "auth_error": "",
    }
    captured = {}

    def _fake_call_with_tools(contents, tool_declarations, executor_fn, **kwargs):
        captured["tool_names"] = {d["name"] for d in tool_declarations}
        captured["sys"] = kwargs.get("system_instruction", "")
        return fake_res

    with patch("core.gemini.api_key", return_value="fake-key-1234567890"), \
         patch("core.gemini.call_with_tools", side_effect=_fake_call_with_tools), \
         patch("core.intelligence.proactive_research.build_research_context", return_value=""), \
         patch.object(adapter, "_build_live_web_context", return_value=""):
        resp = adapter.send_chat_message(
            message="Aaj market kaisa hai?",
            username="admin",
            role="Admin",
            user_id=1,
        )

    assert resp["status"] == "LIVE"
    assert "recall_memory" in captured["tool_names"]
    assert "save_memory" in captured["tool_names"]
    assert "indian_market_mcp" in captured["tool_names"]
    meta = resp["assistant_message"]["metadata"]
    assert "FinanceAgent" in meta["active_agents"]
    assert len(meta["pipeline_stages"]) == 8
    assert meta["verification"]["status"] == "verified"
    assert len(meta["citations"]) >= 1
    assert meta["intent"]["domain"] == "finance"
    assert meta["intent"]["language"] == "hinglish"

    status = adapter.get_intelligence_status(owner_user_id=1)
    assert len(status["agents_12"]) == 12
    assert len(status["capabilities_8"]) == 8

    integrations = adapter.list_integrations()
    assert integrations["total"] >= 9
