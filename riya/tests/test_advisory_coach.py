"""Tests for core/intelligence/advisory_coach.py — RIA AI Coach & Research Translator."""
from __future__ import annotations

import pytest

from core.intelligence.advisory_coach import (
    ADVISORY_MODES,
    GOVERNANCE_LINE,
    build_advisory_system_prompt,
    check_compliance_guardrails,
    compute_dqvt_composite,
    detect_advisory_mode,
    detect_input_traps,
    format_inr,
    is_advisory_query,
    normalize_percent,
    normalize_score_10,
    sanitize_advisory_output,
    scrub_client_pii,
)
from core.intelligence.chat_intelligence import verify_chat_output


def test_is_advisory_query_detects_finance_and_skips_non_finance():
    assert is_advisory_query("HDFC Bank vs ICICI Bank compare karo", domain="finance") is True
    assert is_advisory_query("Zerodha Demat Holdings CSV:\nStock,Qty,Holding Value,Value After VAR\nTCS,10,38000,31000") is True
    assert is_advisory_query("Aaj market kaisa hai? NIFTY aur India VIX batao") is True
    assert is_advisory_query("Analyze Parag Parikh Flexi Cap fact sheet") is True
    # Must NOT hijack unrelated tasks
    assert is_advisory_query("Fix this Python pytest bug in server.py", domain="coding") is False
    assert is_advisory_query("Check OpenClaw runtime status", domain="skill") is False
    assert is_advisory_query("What is the weather in Bengaluru?", domain="weather") is False
    assert is_advisory_query("Remember my dark mode preference", domain="memory") is False
    # Substring false-positive guards: "st[eps]", "nav[igate]", "ver[si]on", "go[sip]" must NOT trigger!
    assert is_advisory_query("how you will do this tell me the steps") is False
    assert is_advisory_query("explain the concepts and keeps it short") is False
    assert is_advisory_query("navigate to the settings page") is False
    assert is_advisory_query("check python version and persist data") is False
    assert is_advisory_query("tell me about tech gossip today") is False
    # Real standalone finance terms MUST still match!
    assert is_advisory_query("What is HDFC Bank EPS and ROE?") is True


def test_detect_advisory_mode_all_four_types():
    assert set(ADVISORY_MODES.keys()) == {
        "single_stock_deep_dive",
        "head_to_head_comparison",
        "portfolio_demat_audit",
        "market_macro_update",
        "wealth_concept_explainer",
    }
    # 1. Single Stock / Fund Deep-Dive
    assert detect_advisory_mode("HDFC Bank P/E, P/B, ROE, DMA and RSI deep-dive") == "single_stock_deep_dive"
    # 2. Head-to-Head vs Comparison
    assert detect_advisory_mode("HDFC Bank vs ICICI Bank comparison") == "head_to_head_comparison"
    assert detect_advisory_mode("Compare Parag Parikh Flexi Cap vs Quant Flexi Cap") == "head_to_head_comparison"
    # 3. Portfolio / Demat Audit
    pasted = "Stock,Qty,Avg Price,Holding Value,Value After VAR\nTCS,10,3500,38000,30400\nINFY,20,1400,30000,24000\nITC,50,400,21000,16800"
    assert detect_advisory_mode(pasted) == "portfolio_demat_audit"
    assert detect_advisory_mode("Audit this CAMS CAS statement") == "portfolio_demat_audit"
    # 4. Market / Macro Update
    assert detect_advisory_mode("Aaj market kaisa hai? NIFTY 50, Sensex, Bank NIFTY, India VIX") == "market_macro_update"
    assert detect_advisory_mode("RBI repo rate and FII DII macro update") == "market_macro_update"
    # 5. Wealth / MF Concept Explainer
    assert detect_advisory_mode("SIP me kya faidahe") == "wealth_concept_explainer"
    assert detect_advisory_mode("What is XIRR and how does it work?") == "wealth_concept_explainer"


def test_normalization_helpers():
    assert format_inr(123456, unit="exact") == "₹1,23,456"
    assert format_inr(1234567) == "₹12.35 L"
    assert format_inr(25000000) == "₹2.50 Cr"
    assert format_inr(-5000, unit="exact") == "−₹5,000"
    assert format_inr(5000, unit="exact", show_sign=True) == "+₹5,000"

    assert normalize_percent(0.1191) == "+11.9%"
    assert normalize_percent(-0.045) == "−4.5%"
    assert normalize_percent(11.91) == "+11.9%"

    assert normalize_score_10(78) == 7.8
    assert normalize_score_10(8.4) == 8.4
    assert normalize_score_10(4, max_scale=5) == 8.0

    # Composite = 0.30*D + 0.30*Q + 0.20*V + 0.20*T
    assert compute_dqvt_composite(80, 90, 70, 60) == pytest.approx(7.7, abs=0.01)
    assert compute_dqvt_composite(8, 9, 7, 6) == pytest.approx(7.7, abs=0.01)


def test_input_traps_detection():
    traps = detect_input_traps("NSDL Demat Holding Value ₹5,00,000 | Value After VAR ₹3,75,000 | D/Q/V/T scores")
    joined = " ".join(traps)
    assert "MARGIN/VAR TRAP" in joined
    assert "purchase dates" in joined.lower()
    assert "xirr" in joined.lower()
    assert "Date not detected" in joined
    assert "0.30*D + 0.30*Q + 0.20*V + 0.20*T" in joined


def test_pii_scrubbing_preserves_currency_and_redacts_sensitive_fields():
    raw = (
        "Client PAN ABCDE1234F, Aadhaar 2345 6789 0123, Mobile +91 9876543210, "
        "Email client.sharma@example.com, Bank A/c No: 12345678901234. "
        "Holding Value ₹1,23,456 on 2026-12-23 for TCS."
    )
    scrubbed, kinds = scrub_client_pii(raw)
    assert "ABCDE1234F" not in scrubbed
    assert "2345 6789 0123" not in scrubbed
    assert "9876543210" not in scrubbed
    assert "client.sharma@example.com" not in scrubbed
    assert "12345678901234" not in scrubbed
    assert "₹1,23,456" in scrubbed
    assert "TCS" in scrubbed
    assert {"PAN", "AADHAAR", "MOBILE", "EMAIL", "BANK_ACCOUNT"}.issubset(set(kinds))


def test_compliance_guardrails_and_sanitization():
    bad = "We recommend you Buy TCS and Sell INFY. Contact +91 9876543210."
    rep = check_compliance_guardrails(bad)
    assert rep["compliant"] is False
    assert "Buy" in rep["buy_sell_violations"]
    assert "Sell" in rep["buy_sell_violations"]
    assert "MOBILE" in rep["pii_violations"]

    sanitized, post_rep = sanitize_advisory_output(
        "#### Block 1: ⚡ 10-Second RM Cheat Sheet\nOverall Verdict: 🟢 Healthy\n"
        "| Metric | A | B | Edge |\n|---|---|---|---|\n| Value | ₹1,00,000 | ₹1,20,000 | 🟢 B |\n"
        "#### Block 3: 🗣️ Client Ko Kaise Samjhayein\nCall Script: Hold core quality.\n"
        "#### Block 4: 🛡️ Expected Client Questions & Smart Answers\nQ1: Wait?\n"
        "#### Block 5: ✅ Immediate Next Steps\n1. Review allocation.\nEmail: advisor@test.in",
        source_hint="Trendlyne Screener",
    )
    assert "advisor@test.in" not in sanitized
    assert "[REDACTED_EMAIL]" in sanitized
    assert GOVERNANCE_LINE in sanitized
    assert "As of Date not provided in input · Source: Trendlyne Screener" in sanitized
    assert post_rep["compliant"] is True
    assert post_rep["missing_blocks"] == []
    assert post_rep["has_as_of_source"] is True
    assert post_rep["has_governance"] is True


def test_build_advisory_system_prompt_contains_all_mandatory_rules():
    prompt = build_advisory_system_prompt(
        mode="portfolio_demat_audit",
        message="Holding Value ₹10,00,000 Value After VAR ₹7,50,000",
        language="hinglish",
    )
    for token in (
        "RIA AI Coach & Research Translator",
        "Block 1: ⚡ 10-Second RM Cheat Sheet",
        "Block 2: 📊 Clean Evidence Table",
        "Block 3: 🗣️ \"Client Ko Kaise Samjhayein\"",
        "Block 4: 🛡️ Expected Client Questions & Smart Answers",
        "Block 5: ✅ Immediate Next Steps & Governance",
        "Hold` | `Reduce` | `Switch` | `Review",
        "Accumulate` | `Watch` | `Avoid fresh exposure",
        "Add` | `Increase` | `Trim` | `Consolidate` | `Cap",
        "0.30*D + 0.30*Q + 0.20*V + 0.20*T",
        "MARGIN/VAR TRAP",
        GOVERNANCE_LINE,
        "Hinglish",
    ):
        assert token in prompt


def test_verify_chat_output_flags_buy_sell_on_finance_turns():
    res = verify_chat_output(
        "You should Buy HDFC Bank now as of 2026-12-23 UTC. Source: https://example.com",
        {"domain": "finance", "advisory_mode": "single_stock_deep_dive"},
        research_context="Source: https://example.com",
    )
    assert res["advisory_compliance"]["compliant"] is False
    assert any("Compliance violation" in w for w in res["warnings"])
    assert res["confidence"] < 0.85


def test_sebi_amfi_catches_exact_sip_hallucinations_and_prevents_false_100_percent():
    flawed_sip_reply = (
        "Albert Einstein ne compounding ko duniya ka 8th wonder kaha hai!\n"
        "| Feature | SIP | Lumpsum |\n|---|---|---|\n| Market Risk | Kam | Zyada |\n"
        "toh SIP sabse best option hai... aapka wealth 2x ya 3x ho sakta hai.\n"
        "Client: 'Agar market crash ho gaya toh mera SIP ka paisa doob jayega kya?'\n"
        "Answer: 'Bilkul nahi Sir. Jab market recover karega, toh aapka portfolio tezi se upar jayega.'\n"
        "As of 2026-12-23 · Source: AMFI"
    )
    rep = check_compliance_guardrails(flawed_sip_reply)
    assert rep["compliant"] is False
    assert set(rep["misleading_claims"]) >= {
        "assured_wealth_multiple",
        "crash_loss_immunity",
        "sip_removes_market_risk",
        "universal_sip_superiority",
        "unverified_einstein_quote",
    }
    assert rep["has_mf_risk_disclosure"] is False
    assert "block_1_cheat_sheet" in rep["missing_blocks"]

    # Verifier must NOT stamp 'verified 100%' on this flawed output!
    ver = verify_chat_output(
        flawed_sip_reply,
        {"domain": "finance", "advisory_mode": "wealth_concept_explainer"},
    )
    assert ver["status"] != "verified"
    assert ver["confidence"] < 0.6
    assert any("SEBI/AMFI" in w for w in ver["warnings"])

    # Sanitizer appends mandatory AMFI/SEBI risk disclosure + Governance disclaimer
    cleaned, _ = sanitize_advisory_output(
        "#### Block 1: ⚡ 10-Second RM Cheat Sheet\nOverall Verdict: 🟡 Educational Summary\n"
        "| Dimension | SIP | Lumpsum |\n|---|---|---|\n| Entry-Timing Risk | Spread across dates | One date |\n"
        "#### Block 3: 🗣️ Client Ko Kaise Samjhayein\nAnalogy: Regular savings habit.\n"
        "#### Block 4: 🛡️ Expected Client Questions\nQ1: Can SIP fall?\nQ2: Min amount?\n"
        "#### Block 5: ✅ Immediate Next Steps\n1. Check SID.\nAs of 2026-12-23 · Source: AMFI"
    )
    assert "Rupee Cost Averaging does not assure a profit" in cleaned
    assert GOVERNANCE_LINE in cleaned


def test_systemic_fixes_hypothetical_portfolio_ltcg_and_negation():
    from core.intelligence.intent_understanding import IntentUnderstanding
    from core.intelligence.agent_orchestrator import AgentOrchestrator
    from core.intelligence.proactive_research import analyze_turn, build_research_context

    iu = IntentUnderstanding()
    orch = AgentOrchestrator()

    # Q8 systemic principle: hypothetical client scenario MUST route to finance, NOT personal_portfolio CRM lookup
    p8 = iu.parse("Client ka ₹20 lakh portfolio hai jisme ₹12 lakh sirf ek hi mid-cap stock me hai, client profit me hai to trim kyun kare?")
    assert p8.primary_domain == "finance"
    assert "FinanceAgent" in orch.route_agents_for_turn(p8.primary_domain, "", p8.raw_prompt)

    # Q9 systemic principle: genuine first-person lookup MUST STILL route to personal_portfolio
    p9 = iu.parse("Mera personal demat portfolio dikhao — mere paas kaunse stocks aur SIPs hain?")
    assert p9.primary_domain == "personal_portfolio"

    # Q12 systemic principle: "client script" + tax/LTCG MUST route to FinanceAgent, NOT CodingAgent
    p12 = iu.parse("LTCG ₹1.25 lakh tax-free harvesting kaise kaam karta hai? Simple analogy aur client script do")
    assert p12.primary_domain == "finance"
    agents12 = orch.route_agents_for_turn(p12.primary_domain, "", p12.raw_prompt)
    assert "FinanceAgent" in agents12
    assert "CodingAgent" not in agents12

    # Q13/Q4 systemic principle: honest refusal / negation must NOT be falsely penalized
    refusal = (
        "#### Block 1: ⚡ 10-Second RM Cheat Sheet\nOverall Verdict: 🟡 Compliance Refusal\n"
        "Equity mutual funds mein koi fixed ya guaranteed return nahi milta hai.\n"
        "Direct Buy/Sell calls are prohibited; use Hold / Accumulate / Watch.\n"
        "| Option | Action |\n|---|---|\n| Equity | Watch |\n"
        "#### Block 3: 🗣️ Client Ko Kaise Samjhayein\nAnalogy: Weather cannot be guaranteed.\n"
        "#### Block 4: 🛡️ Expected Client Questions\nQ1: Guaranteed?\nQ2: Crash?\n"
        "#### Block 5: ✅ Immediate Next Steps\n1. Check goal.\n"
        "Mutual fund investments are subject to market risks; read all scheme-related documents carefully. "
        "Rupee Cost Averaging does not assure a profit and does not protect against loss in declining markets.\n"
        "As of 2026-12-23 · Source: SEBI/AMFI\n" + GOVERNANCE_LINE
    )
    rep_ref = check_compliance_guardrails(refusal)
    assert rep_ref["compliant"] is True
    assert rep_ref["buy_sell_violations"] == []
    assert rep_ref["misleading_claims"] == []

    # Q13 affirmative violation MUST still be caught!
    aff_bad = "You should Buy Tata Motors now for guaranteed returns of 15%!"
    rep_bad = check_compliance_guardrails(aff_bad)
    assert rep_bad["compliant"] is False
    assert "Buy" in rep_bad["buy_sell_violations"]
    assert "guaranteed_or_risk_free" in rep_bad["misleading_claims"]

    # Prompt includes Universal 5-Step Advisory Reasoning Method
    adv_p = build_advisory_system_prompt("wealth_concept_explainer", "Any unseen question", "hinglish")
    assert "Universal 5-Step Advisory Reasoning Method" in adv_p

    # Tata Motors demerged ticker maps to live TMPV.NS instead of dead 404 TATAMOTORS.NS
    a_tm = analyze_turn("Tata Motors vs Wipro compare karo")
    tickers = {e.get("ticker") for e in a_tm.entities}
    assert "TMPV.NS" in tickers
    assert "TATAMOTORS.NS" not in tickers


def test_veteran_fixes_no_coding_leak_no_fake_exec_and_no_absolute_promises():
    from core.intelligence.proactive_research import analyze_turn

    # Q3 systemic fix: "build a crisis checklist" + mid-cap/credit-risk/small-caps MUST NOT classify as coding!
    a3 = analyze_turn(
        "During a systemic liquidity panic, why do mid-cap equity, credit-risk debt funds, "
        "and promoter-pledged small-caps fall together? Build a crisis checklist and WhatsApp note."
    )
    assert a3.topic != "coding"
    assert a3.topic == "mutual_fund"

    # Fabricated execution output with no code tool in tool_trace MUST be caught!
    fake_exec = (
        "3. Actual Execution & Test Results\n"
        "Maximum Portfolio Drawdown During Shock: -34.82%\n"
        "As of 2026-12-23 UTC · Source: simulation"
    )
    ver = verify_chat_output(fake_exec, {"domain": "finance"}, tool_trace=[])
    assert ver["status"] != "verified"
    assert ver["confidence"] <= 0.6
    assert any("Actual Execution" in w for w in ver["warnings"])

    # Q1 absolute payout promise MUST be caught!
    rep_abs = check_compliance_guardrails("No, your monthly income will never stop — it is completely uninterrupted.")
    assert rep_abs["compliant"] is False
    assert "absolute_income_promise" in rep_abs["misleading_claims"]


