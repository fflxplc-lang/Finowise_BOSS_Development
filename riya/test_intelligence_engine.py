#!/usr/bin/env python3
"""
Test script to verify Intelligence Engine integration with RIYA.
Tests the complete flow: Intent Understanding → Planning → Agent Orchestration → Verification
"""

import sys
import asyncio
from pathlib import Path

# Add project root to path
sys.path.insert(0, str(Path(__file__).parent))

def test_intent_understanding():
    """Test the Intent Understanding engine."""
    print("=" * 60)
    print("TEST 1: Intent Understanding")
    print("=" * 60)

    from core.intelligence.intent_understanding import IntentUnderstanding

    intent_engine = IntentUnderstanding()

    test_cases = [
        ("Hello Riya", "greeting"),
        ("Mutual fund market kaisa chal raha hai?", "finance"),
        ("Play music", "music"),
        ("Next song", "music"),
        ("Open Chrome", "desktop"),
        ("Search for AI news", "research"),
        ("Create a new tool for file processing", "self_modify"),
        ("Remember my favorite food is pizza", "memory"),
        ("Start gesture control", "perception"),
        ("Stop gesture control", "perception"),
        ("Inspect the CRM", "crm"),
        ("What's on my screen?", "vision"),
        ("Write a Python script to process CSV", "coding"),
        ("Build a model to predict stock prices", "coding"),
        ("OpenClaw skill for git", "skill"),
        ("Convert website to API", "web_extract"),
    ]

    passed = 0
    failed = 0

    for text, expected_domain in test_cases:
        result = intent_engine.parse(text)
        status = "✓" if result.primary_domain == expected_domain else "✗"
        if result.primary_domain == expected_domain:
            passed += 1
        else:
            failed += 1
        print(f"  {status} '{text}' → domain: {result.primary_domain} (expected: {expected_domain}), action: {result.action_type}, greeting: {result.is_greeting}")

    print(f"\n  Results: {passed} passed, {failed} failed")
    return failed == 0


def test_planning_engine():
    """Test the Planning Engine."""
    print("\n" + "=" * 60)
    print("TEST 2: Planning Engine")
    print("=" * 60)

    from core.intelligence.planning_engine import PlanningEngine
    from core.intelligence.intent_understanding import IntentUnderstanding

    planner = PlanningEngine()
    intent_engine = IntentUnderstanding()

    test_cases = [
        "Mutual fund market kaisa chal raha hai?",
        "Play music",
        "Next song",
        "Create a new tool for file processing",
        "Remember my favorite food is pizza",
        "Inspect the CRM",
        "Search for AI news",
        "OpenClaw skill for git",
        "Write a Python script",
    ]

    passed = 0
    failed = 0

    for text in test_cases:
        parsed_intent = intent_engine.parse(text)
        plan = planner.create_plan(text, parsed_intent)

        if plan.steps:
            passed += 1
            print(f"  ✓ '{text[:40]}' → {len(plan.steps)} steps")
            for step in plan.steps[:3]:
                print(f"      Step {step.step_id}: {step.name} ({step.tool_name})")
        else:
            failed += 1
            print(f"  ✗ '{text[:40]}' → No steps generated (greeting: {parsed_intent.is_greeting})")

    print(f"\n  Results: {passed} passed, {failed} failed")
    return failed == 0


def test_openclaw_catalog():
    """Test the OpenClaw Catalog."""
    print("\n" + "=" * 60)
    print("TEST 3: OpenClaw Catalog")
    print("=" * 60)

    from core.intelligence.openclaw_catalog import OpenClawCatalog

    catalog = OpenClawCatalog()

    print(f"  Skills loaded: {catalog.skill_count}")
    print(f"  Plugins loaded: {catalog.plugin_count}")

    # Test search
    skills = catalog.search_skills("git", limit=3)
    print(f"  Git skills found: {len(skills)}")
    for s in skills:
        print(f"    - {s.skill_id}: {s.name}")

    skills = catalog.search_skills("github", limit=3)
    print(f"  GitHub skills found: {len(skills)}")
    for s in skills:
        print(f"    - {s.skill_id}: {s.name}")

    plugins = catalog.search_plugins("discord", limit=3)
    print(f"  Discord plugins found: {len(plugins)}")
    for p in plugins:
        print(f"    - {p.plugin_id}: {p.name}")

    return catalog.skill_count > 0


def test_agent_orchestrator():
    """Test the Agent Orchestrator."""
    print("\n" + "=" * 60)
    print("TEST 4: Agent Orchestrator")
    print("=" * 60)

    from core.intelligence.agent_orchestrator import AgentOrchestrator
    from core.intelligence.planning_engine import PlanStep

    # Mock action runner
    def mock_action_runner(name, args):
        return f"Mock result from {name} with {args}"

    orchestrator = AgentOrchestrator(action_runner=mock_action_runner)

    print(f"  Agents available: {len(orchestrator.agents)}")
    for name, agent in orchestrator.agents.items():
        print(f"    - {name}: {agent.role} (model: {agent.assigned_model})")

    # Test finding skills
    skills = orchestrator.find_skills("git", limit=2)
    print(f"  Git skills via orchestrator: {len(skills)}")
    for s in skills:
        print(f"    - {s['skill_id']}: {s['name']}")

    # Test loading skill guidance
    if skills:
        guidance = orchestrator.load_skill_guidance(skills[0]['skill_id'])
        print(f"  Skill guidance loaded: {len(guidance)} chars")

    return True


def test_intelligence_engine_full():
    """Test the full Intelligence Engine."""
    print("\n" + "=" * 60)
    print("TEST 5: Full Intelligence Engine")
    print("=" * 60)

    from core.intelligence.engine import IntelligenceEngine

    # Mock action runner
    def mock_action_runner(name, args):
        if name == "mutual_fund_market":
            return "LIVE MUTUAL FUND & MARKET REPORT: Nifty 50: 24,500 (+0.5%), Sensex: 80,500 (+0.3%)"
        elif name == "play_background_music":
            return "Music started playing in background"
        elif name == "web_search":
            return "Search results: AI news shows rapid advancement in LLMs"
        elif name == "openclaw_skills":
            return "Found skill: bundled/github"
        elif name == "recall_memory":
            return "Preferences: language=Hindi"
        elif name == "save_boss_details":
            return "Saved to memory"
        elif name == "screen_processor":
            return "Screen captured"
        elif name == "code_helper":
            return "Code generated successfully"
        elif name == "self_modify":
            return "Tool created and registered"
        return f"Mock result from {name}"

    engine = IntelligenceEngine(action_runner=mock_action_runner)

    test_cases = [
        "Mutual fund market kaisa chal raha hai?",
        "Play music",
        "Search for latest AI news",
        "Create a tool to process files",
    ]

    passed = 0
    failed = 0

    for text in test_cases:
        try:
            report = engine.process_user_instruction(text)
            if report.verification.success:
                passed += 1
                print(f"  ✓ '{text[:40]}' → SUCCESS ({report.duration_s:.2f}s)")
                print(f"      Steps: {len(report.plan.steps) if report.plan else 0}, Response: {report.final_response[:80]}")
            else:
                failed += 1
                print(f"  ✗ '{text[:40]}' → FAILED: {report.verification.summary}")
        except Exception as e:
            failed += 1
            print(f"  ✗ '{text[:40]}' → ERROR: {e}")

    print(f"\n  Results: {passed} passed, {failed} failed")
    return failed == 0


def test_memory_system():
    """Test the Memory System."""
    print("\n" + "=" * 60)
    print("TEST 6: Memory System")
    print("=" * 60)

    from memory.memory_manager import load_memory, update_memory, search_memory, format_memory_for_prompt

    # Test loading memory
    memory = load_memory()
    print(f"  Memory loaded: {len(memory)} categories")
    for cat, items in memory.items():
        if isinstance(items, dict) and items:
            print(f"    {cat}: {len(items)} items")

    # Test saving memory
    update_memory({"notes": {"test_key": {"value": "Test value from test script"}}})
    print("  Memory saved successfully")

    # Test searching memory
    results = search_memory("test")
    print(f"  Search results for 'test': {results[:100]}")

    # Test formatting for prompt
    mem_str = format_memory_for_prompt(memory)
    print(f"  Formatted memory for prompt: {len(mem_str)} chars")

    return True


def test_skills_and_plugins_discovery():
    """Test Skills and Plugins Discovery."""
    print("\n" + "=" * 60)
    print("TEST 7: Skills & Plugins Discovery")
    print("=" * 60)

    from core.action_loader import discover_actions
    from core.plugin_loader import discover_plugins

    base_dir = Path(__file__).parent

    # Test actions discovery
    action_registry = discover_actions(
        actions_dir=base_dir / "actions",
        reserved_names=set(),
        logger=lambda msg: None
    )
    print(f"  Actions discovered: {len(action_registry.names())}")
    for name in sorted(action_registry.names()):
        print(f"    - {name}")

    # Test plugins discovery
    plugin_registry = discover_plugins(
        plugins_dir=base_dir / "plugins",
        core_tool_names=action_registry.names(),
        logger=lambda msg: None,
        notify=lambda msg: None
    )
    print(f"  Plugins discovered: {len(plugin_registry.names())}")
    for name in sorted(plugin_registry.names()):
        print(f"    - {name}")

    return len(action_registry.names()) > 0


def main():
    """Run all tests."""
    print("\n" + "#" * 60)
    print("# RIYA INTELLIGENCE ENGINE INTEGRATION TESTS")
    print("#" * 60)

    all_passed = True

    try:
        all_passed &= test_intent_understanding()
    except Exception as e:
        print(f"  ✗ Intent Understanding test crashed: {e}")
        all_passed = False

    try:
        all_passed &= test_planning_engine()
    except Exception as e:
        print(f"  ✗ Planning Engine test crashed: {e}")
        all_passed = False

    try:
        all_passed &= test_openclaw_catalog()
    except Exception as e:
        print(f"  ✗ OpenClaw Catalog test crashed: {e}")
        all_passed = False

    try:
        all_passed &= test_agent_orchestrator()
    except Exception as e:
        print(f"  ✗ Agent Orchestrator test crashed: {e}")
        all_passed = False

    try:
        all_passed &= test_intelligence_engine_full()
    except Exception as e:
        print(f"  ✗ Full Intelligence Engine test crashed: {e}")
        all_passed = False

    try:
        all_passed &= test_memory_system()
    except Exception as e:
        print(f"  ✗ Memory System test crashed: {e}")
        all_passed = False

    try:
        all_passed &= test_skills_and_plugins_discovery()
    except Exception as e:
        print(f"  ✗ Skills & Plugins Discovery test crashed: {e}")
        all_passed = False

    print("\n" + "#" * 60)
    if all_passed:
        print("# ALL TESTS PASSED ✓")
    else:
        print("# SOME TESTS FAILED ✗")
    print("#" * 60)

    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())