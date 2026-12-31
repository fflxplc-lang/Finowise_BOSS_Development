"""
core/intelligence/proactive_research.py — Universal Advanced Proactive Intelligence Engine.

Upgrades RIYA across ALL topics (banking/stocks, mutual funds, coding, AI/tech,
comparisons, troubleshooting, project planning, current affairs, general knowledge)
while preserving:
- Strict personal-portfolio vs public-market separation (NEVER substitutes generic
  Nifty/Sensex/MF NAVs for personal holdings or specific single-stock queries!).
- Contextual follow-up entity resolution ("Aur kya?", "Kyu gira?", "Future kaisa hai?",
  "Advantages aur disadvantages", "Sab check karo").
- Bounded, cached, honest auto-research using existing `web_search` and market tools.
- Result-first answer depth by default; full sections only when asked (why / kaise / steps / full report).
- Response quality verification & opt-in per-user monitoring (never uncontrolled loops).
"""
from __future__ import annotations

import hashlib
import json
import re
import threading
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent.parent

# Known common Indian stock / bank entity hints -> Yahoo Finance ticker symbol (best-effort lookup ONLY).
_KNOWN_TICKERS: Dict[str, str] = {
    "hdfc bank": "HDFCBANK.NS",
    "hdfc": "HDFCBANK.NS",
    "reliance": "RELIANCE.NS",
    "reliance industries": "RELIANCE.NS",
    "ril": "RELIANCE.NS",
    "tcs": "TCS.NS",
    "tata consultancy": "TCS.NS",
    "infosys": "INFY.NS",
    "infy": "INFY.NS",
    "icici bank": "ICICIBANK.NS",
    "icici": "ICICIBANK.NS",
    "sbi": "SBIN.NS",
    "state bank of india": "SBIN.NS",
    "axis bank": "AXISBANK.NS",
    "kotak bank": "KOTAKBANK.NS",
    "kotak mahindra": "KOTAKBANK.NS",
    "wipro": "WIPRO.NS",
    "itc": "ITC.NS",
    "tata motors": "TMPV.NS",
    "tata motors pv": "TMPV.NS",
    "tata motors cv": "TMCV.NS",
    "bharti airtel": "BHARTIARTL.NS",
    "airtel": "BHARTIARTL.NS",
    "bajaj finance": "BAJFINANCE.NS",
    "l&t": "LT.NS",
    "larsen": "LT.NS",
    "hcl tech": "HCLTECH.NS",
    "maruti": "MARUTI.NS",
    "adani enterprises": "ADANIENT.NS",
}

_ENTITY_DISPLAY: Dict[str, str] = {
    "hdfc bank": "HDFC Bank",
    "hdfc": "HDFC Bank",
    "reliance": "Reliance Industries",
    "reliance industries": "Reliance Industries",
    "ril": "Reliance Industries",
    "tcs": "TCS",
    "tata consultancy": "TCS",
    "infosys": "Infosys",
    "infy": "Infosys",
    "icici bank": "ICICI Bank",
    "icici": "ICICI Bank",
    "sbi": "SBI",
    "state bank of india": "SBI",
    "axis bank": "Axis Bank",
    "kotak bank": "Kotak Mahindra Bank",
    "kotak mahindra": "Kotak Mahindra Bank",
    "wipro": "Wipro",
    "itc": "ITC",
    "tata motors": "Tata Motors",
    "bharti airtel": "Bharti Airtel",
    "airtel": "Bharti Airtel",
    "bajaj finance": "Bajaj Finance",
    "l&t": "Larsen & Toubro",
    "larsen": "Larsen & Toubro",
    "hcl tech": "HCL Tech",
    "maruti": "Maruti Suzuki",
    "adani enterprises": "Adani Enterprises",
}

_BANK_NAMES = frozenset({
    "hdfc bank", "hdfc", "icici bank", "icici", "sbi", "state bank of india",
    "axis bank", "kotak bank", "kotak mahindra", "indusind", "pnb", "bob", "bank of baroda",
    "yes bank", "idfc first", "federal bank",
})

_SHORT_DEPTH_RE = re.compile(
    r"\b(short\s+answer|brief(?:ly)?|in\s+(?:one|two|1|2|3)\s+(?:line|lines|sentence|sentences)|"
    r"tl;?dr|one[- ]?liner|chota\s+answer|sankshep\s+m(?:e|ein)|short\s+m(?:e|ein)|concise\s+only)\b",
    re.IGNORECASE,
)

# Outside products, kept by their real name whatever the spelling. "cloude ka news" is news about
# Claude (Anthropic) — never about RIYA. (display name, what to search for)
_OUTSIDE_ENTITIES: List[tuple[re.Pattern[str], str, str]] = [
    (re.compile(r"\b(?:claude|cloude|claud|clode|klaude|kloude|clawde|claudee)(?:\s*ai)?\b", re.I), "Claude (Anthropic AI)", "Claude Anthropic"),
    (re.compile(r"\b(?:chat\s*gpt|chat\s*gtp|chatgtp|chat\s*jpt|open\s*ai)\b", re.I), "ChatGPT (OpenAI)", "ChatGPT OpenAI"),
    (re.compile(r"\b(?:gemini|gemni|jemini|jeminai|gemeni)(?:\s*ai)?\b", re.I), "Gemini (Google AI)", "Google Gemini AI"),
    (re.compile(r"\b(?:deep\s*seek|dipseek)\b", re.I), "DeepSeek (AI)", "DeepSeek AI"),
]
_NEWS_ASK_RE = re.compile(
    r"\b(news|khabar|khabr|samachar|update|updates|latest|abhi\s*ka|abhika|abhi\s*ki|aaj\s*ka|aajka|today|recent|naya|nayi)\b", re.I)


def detect_outside_entities(text: str) -> List[Dict[str, str]]:
    """Outside AI products named in the text, typos included: [{display, search}]."""
    out: List[Dict[str, str]] = []
    for pat, display, search in _OUTSIDE_ENTITIES:
        if pat.search(text or ""):
            out.append({"display": display, "search": search})
    return out


# Result-first is the default. The full sectioned answer only when the person asks for it:
# why / kaise / steps / details / full report / research / compare / "aur batao".
_DETAIL_DEPTH_RE = re.compile(
    r"\b(why|kyu|kyun|kyon|kyo|kaise|kese|kaisa\s+(?:kaam|work)|how\s+(?:does|do|to|is|are|can)|"
    r"steps?(?:\s+do|\s+batao)?|step[\s-]+by[\s-]+step|process\s+batao|full\s+report|detailed|details?|"
    r"in\s+detail|vistar|explain|explanation|samjhao|samjha\s+do|"
    r"(?:pura|puri|poora|poori|full|complete)\s+(?:jankari|jaankari|details?|report|explanation|batao|analysis)|"
    r"risks?|solve|troubleshoot|deep|research|analy[sz]e|analysis|compare|comparison|vs\.?|versus|"
    r"pros?\s+(?:and|aur|&)\s+cons?|fayde|nuksan|advantages?|disadvantages?|"
    r"tell\s+me\s+more|aur\s+batao|more\s+details?|root\s+cause|checklist|guide|tutorial)\b",
    re.IGNORECASE,
)
_DETAIL_FOLLOWUPS = {"why_drop", "outlook", "pros_cons", "more_important", "latest_research"}

_FOLLOWUP_PATTERNS: List[tuple[str, re.Pattern[str]]] = [
    ("why_drop", re.compile(r"\b(kyu\s+gira|kyun\s+gira|why\s+(?:did\s+it|is\s+it)\s+(?:fall|drop|down|crash)|gira\s+kyu)\b", re.IGNORECASE)),
    ("outlook", re.compile(r"\b(future\s+kaisa|outlook|aage\s+kya|long\s+term|what\s+next\s+for\s+it)\b", re.IGNORECASE)),
    ("pros_cons", re.compile(r"\b(is\s+technology\s+ke\s+advantages|advantages?\s+(?:and|aur)\s+disadvantages?|pros?\s+(?:and|aur)\s+cons?|fayde?\s+(?:aur|and)\s+nuksan)\b", re.IGNORECASE)),
    ("more_important", re.compile(r"^\s*(?:aur\s+kya|aur\s+kya\s+important\s+hai|aur\s+batao|what\s+else|anything\s+else|tell\s+me\s+more|more\s+details?|details?\s+me\s+batao|sab\s+check\s+karo|puri\s+jankari)\s*[?!.]*\s*$", re.IGNORECASE)),
    ("latest_research", re.compile(r"^\s*(?:latest\s+information\s+research\s+karke\s+batao|latest\s+(?:info|information|news|updates?)\s+(?:research|batao|check\s+karo)|research\s+karke\s+batao)\s*[?!.]*\s*$", re.IGNORECASE)),
    ("pronoun_action", re.compile(r"^\s*(?:can\s+you\s+|please\s+|pls\s+|could\s+you\s+)?(?:generate|create|make|do|open|show|download|export|send|run|check|fix|build|prepare|banao|bana\s+do|kar\s+do|kholo|dikhao)\s+(?:it|this|that|them|one|same|isko|usko|ye|yeh|wo|woh)(?:\s+(?:now|please|pls|directly|for\s+me|abhi|karo|do))?\s*[?!.]*\s*$", re.IGNORECASE)),
    ("followup_generic", re.compile(r"\b(aur\s+kya|is\s+problem|this\s+technology|is\s+technology|iske\s+bare|iska\s+future|is\s+ke\s+baare)\b", re.IGNORECASE)),
]

_TOPIC_STRUCTURES: Dict[str, List[str]] = {
    "banking_stock": [
        "Direct Answer & Executive Summary (exact entity, exchange, timestamp, live/delayed/historical status)",
        "Company Background & Business Model",
        "Financial Performance & Latest Quarterly Results (quote ONLY verified tool figures; mark unavailable metrics honestly)",
        "Deposits, Advances, NIM, NPA & Asset Quality (for banks) / Key Segment Drivers (for corporates)",
        "Valuation & Historical Performance",
        "Key Competitors & Market Position",
        "Recent Developments (dated evidence)",
        "Key Risks & Limitations",
        "Future Outlook (scenarios — NO guaranteed return claims)",
        "Missing / Unverified Information & Practical Next Steps",
    ],
    "mutual_fund": [
        "Direct Answer & Comparison Overview (exact scheme names, Direct/Regular, Growth/IDCW)",
        "NAV, NAV Date & Category Comparison Table (source + timestamp)",
        "Strategy, Portfolio Style & Horizon Fit",
        "Costs & Risks (expense ratio/exit load if verified; mark unverified honestly)",
        "Pros, Cons & Common Misunderstandings",
        "Missing Information & Practical Next Steps",
    ],
    "coding": [
        "Goal & Design / Architecture Summary",
        "Complete Working Code (with sensible defaults)",
        "Actual Execution & Test Results (NEVER fabricate pass results)",
        "Usage Instructions & Verified Artifact Paths",
        "Edge Cases, Error Handling & Limitations",
        "Practical Next Steps & Improvements",
    ],
    "ai_tech": [
        "Direct Answer (simple, accessible explanation)",
        "Background, History & Why It Matters",
        "How It Works (step-by-step with plain-language analogies)",
        "Key Types / Architecture & Real-World Examples",
        "Advantages & Disadvantages",
        "Risks, Ethics & Limitations",
        "Recent Developments (dated if web-researched)",
        "Practical Next Steps & Learning/Usage Path",
    ],
    "comparison": [
        "Direct Recommendation Summary (by use case)",
        "Side-by-Side Comparison Table (key criteria)",
        "Detailed Breakdown of Each Option",
        "Advantages, Disadvantages & Trade-Offs",
        "Common Mistakes / Hidden Factors",
        "Practical Next Steps",
    ],
    "troubleshooting": [
        "Direct Root Cause Summary",
        "Why the Problem Happens",
        "Step-by-Step Fix",
        "How to Verify the Fix Worked",
        "Related Risks, Dependencies & Side Effects",
        "Prevention Checklist",
    ],
    "project_planning": [
        "Objective & Scope",
        "Phased Architecture & Milestones",
        "Dependencies, Risks & Mitigations",
        "Verification & Success Criteria",
        "Immediate Next Steps",
    ],
    "current_affairs": [
        "Direct Summary (with verified dates & sources)",
        "Background & Context",
        "Key Verified Facts & Timeline",
        "Impact, Implications & Different Perspectives",
        "Uncertainties / Missing Information & What to Watch Next",
    ],
    "general_knowledge": [
        "Direct Answer",
        "Background & Context",
        "Detailed Explanation (How & Why It Works)",
        "Important Facts & Practical Examples",
        "Advantages, Disadvantages & Limitations",
        "Proactive Related Information & Common Misunderstandings",
        "Practical Next Steps / Further Exploration",
    ],
}


@dataclass
class TurnAnalysis:
    raw_message: str
    topic: str
    depth: str  # "comprehensive" | "short"
    language_hint: str  # "hinglish" | "hindi" | "kannada" | "english"
    entity: str = ""
    ticker: str = ""
    entities: List[Dict[str, str]] = field(default_factory=list)
    prior_subject: str = ""
    is_bank: bool = False
    is_followup: bool = False
    followup_kind: str = ""
    needs_web_research: bool = False
    research_queries: List[str] = field(default_factory=list)
    structure: List[str] = field(default_factory=list)
    outside_entities: List[str] = field(default_factory=list)


def _detect_language(text: str) -> str:
    if re.search(r"[\u0C80-\u0CFF]", text):
        return "kannada"
    if re.search(r"[\u0900-\u097F]", text):
        return "hindi"
    hinglish_markers = ("kya", "hai", "he", "karo", "dedo", "batao", "dikhao", "mera", "mere", "puri", "pura", "jankari", "kyu", "gira", "kaisa", "aur", "nuksan", "fayde", "bana", "banao")
    low_words = {w.strip(".,!?;:") for w in (text or "").lower().split()}
    if len(low_words & set(hinglish_markers)) >= 1:
        return "hinglish"
    return "english"


def _detect_entities(text: str) -> List[Dict[str, Any]]:
    """Detect ALL known stock/bank entities in text, deduplicated by Yahoo ticker."""
    low = (text or "").lower()
    found: List[Dict[str, Any]] = []
    seen_tickers: set[str] = set()
    for name in sorted(_KNOWN_TICKERS.keys(), key=len, reverse=True):
        if re.search(rf"\b{re.escape(name)}\b", low):
            tick = _KNOWN_TICKERS[name]
            if tick in seen_tickers:
                continue
            seen_tickers.add(tick)
            found.append({
                "name": _ENTITY_DISPLAY.get(name, name.title()),
                "ticker": tick,
                "is_bank": name in _BANK_NAMES,
            })
    return found


def _detect_entity(text: str) -> tuple[str, str, bool]:
    hits = _detect_entities(text)
    if hits:
        h = hits[0]
        return h["name"], h["ticker"], bool(h["is_bank"])
    return "", "", False


def _extract_prior_entity(prior_rows: List[Any]) -> tuple[str, str, bool, str]:
    """Recover the most recent substantive user topic/entity from conversation history."""
    for row in prior_rows or []:
        rd = dict(row) if not isinstance(row, dict) else row
        if rd.get("role") != "user":
            continue
        prev = str(rd.get("content") or "").strip()
        if not prev:
            continue
        # Skip short bare follow-ups while walking backwards
        if any(pat.search(prev) for _k, pat in _FOLLOWUP_PATTERNS) and len(prev.split()) <= 6:
            continue
        ent, tick, is_bank = _detect_entity(prev)
        if ent:
            return ent, tick, is_bank, prev
        if len(prev.split()) >= 2:
            return "", "", False, prev
    return "", "", False, ""


def _classify_single_topic(text: str, entity: str, is_bank: bool) -> str:
    low = (text or "").lower()
    # Check personal portfolio FIRST (never conflate with general market!)
    from core.intelligence.intent_understanding import IntentUnderstanding
    if IntentUnderstanding().parse(text).primary_domain == "personal_portfolio":
        return "personal_portfolio"
    if re.search(r"\b(mutual\s+funds?|sip\b|swp\b|stp\b|nav\b|elss|flexi[- ]?cap|index\s+fund|small[- ]?cap|mid[- ]?cap|large[- ]?cap|debt[- ]?funds?|hybrid[- ]?funds?|credit[- ]?risk|bluechip|portfolio|promoter[- ]?pledge|liquidity\s+panic|correlation|retirement|ltcg\b|stcg\b)\b", low):
        return "mutual_fund"
    # Stock / banking / live Indian market queries MUST route to banking_stock / FinanceAgent (NOT generic current_affairs!)
    if entity or is_bank or re.search(r"\b(stock|stocks|share|shares|banking|bank\b|nifty|sensex|india\s*vix|quarterly\s+results?|npa|pe\s+ratio|valuation|earnings|live\s+market|aaj\s+(?:ka\s+)?(?:live\s+)?market|market\s+(?:kaisa|kaise|today|update|status|summary)|indian\s+market|share\s+market)\b", low):
        return "banking_stock"
    if re.search(r"\b(compare|comparison|vs\.?|versus|better between)\b", low):
        return "comparison"
    if re.search(r"\b(create|build|banao|bana\s+do|write|develop)\s+(?:a\s+|an\s+)?(?:\w+\s+){0,2}(?:application|app|program|calculator|cli|api|service|bot)\b", low):
        return "coding"
    if re.search(r"\b(error|errors|bug|fix|solve|troubleshoot|crash|exception|timeout|timed\s+out|not\s+working|problem\s+ko\s+solve|nahi\s+chal)\b", low):
        return "troubleshooting"
    if re.search(r"\b(code|program|calculator|python|javascript|typescript|react|api|run\s+karo|test\s+karo|function|class|algorithm)\b", low) or re.search(
        r"\b(?<!client\s)(?<!call\s)(?<!whatsapp\s)(?<!advisor\s)(?<!rm\s)(?<!sales\s)(?<!spoken\s)script\b", low
    ):
        return "coding"
    if re.search(r"\b(project\s+plan|roadmap|architecture\s+plan|milestone|sprint|rollout)\b", low):
        return "project_planning"
    if re.search(r"\b(artificial\s+intelligence|\bai\b|machine\s+learning|llm|neural|quantum|cloud|blockchain|technology|tech|software)\b", low):
        return "ai_tech"
    if re.search(r"\b(latest|today|aaj|current\s+affairs|news|recent|2026|2025|research\s+karke)\b", low):
        return "current_affairs"
    return "general_knowledge"


def analyze_turn(message: str, prior_rows: Optional[List[Any]] = None) -> TurnAnalysis:
    """Analyze intent, requested depth, language, entity, follow-up context, and research plan."""
    msg = (message or "").strip()
    prior = prior_rows or []
    lang = _detect_language(msg)

    followup_kind = ""
    for kind, pat in _FOLLOWUP_PATTERNS:
        if pat.search(msg):
            followup_kind = kind
            break
    # Result-first unless the person asked for depth (and never when they asked for short).
    wants_detail = bool(_DETAIL_DEPTH_RE.search(msg)) or followup_kind in _DETAIL_FOLLOWUPS
    depth = "comprehensive" if wants_detail and not _SHORT_DEPTH_RE.search(msg) else "short"

    all_entities = _detect_entities(msg)
    ent, tick, is_bank = (
        (all_entities[0]["name"], all_entities[0]["ticker"], bool(all_entities[0]["is_bank"]))
        if all_entities
        else ("", "", False)
    )
    is_followup = bool(followup_kind) and not ent
    resolved_subject = msg
    prior_subject = ""

    if is_followup:
        p_ent, p_tick, p_bank, p_prev = _extract_prior_entity(prior)
        if p_ent:
            ent, tick, is_bank = p_ent, p_tick, p_bank
            all_entities = [{"name": p_ent, "ticker": p_tick, "is_bank": p_bank}]
            resolved_subject = p_ent
            prior_subject = p_ent
        elif p_prev:
            resolved_subject = p_prev
            prior_subject = p_prev[:120]

    msg_topic = _classify_single_topic(msg, ent if not is_followup else "", is_bank if not is_followup else False)
    if is_followup and msg_topic in ("troubleshooting", "project_planning"):
        topic = msg_topic
    else:
        topic = _classify_single_topic(resolved_subject if is_followup else msg, ent, is_bank)
    if followup_kind == "pros_cons" and topic == "general_knowledge":
        topic = "ai_tech"
    if followup_kind == "latest_research" and not prior_subject:
        is_followup = False
        topic = "current_affairs"

    # Never attach a bank/company stock ticker (e.g. HDFCBANK.NS) to mutual fund queries
    # where the bank name appears only as the AMC/fund house (e.g. "HDFC Top 100 Direct Growth").
    # Code is only useful whole: a coding request gets the full answer unless short was asked for.
    if topic == "coding" and not _SHORT_DEPTH_RE.search(msg):
        depth = "comprehensive"

    if topic == "mutual_fund":
        ent = ""
        tick = ""
        is_bank = False
        all_entities = []

    is_stock_drop = (
        followup_kind == "why_drop"
        or bool(re.search(r"\b(fall|falling|drop|dropping|crash|crashing|slump|slumping|down\s+today|why\s+is\s+.+\s+(?:falling|down|dropping))\b", msg, re.IGNORECASE))
    )
    india_tag = "NSE India " if tick.endswith((".NS", ".BO")) else ""

    needs_research = topic in ("banking_stock", "mutual_fund", "current_affairs", "ai_tech", "comparison", "general_knowledge")
    if topic in ("personal_portfolio", "coding"):
        needs_research = False
    if re.search(r"\b(latest|research|jankari|analysis|results?|news|kyu\s+gira|outlook|future|compare|comparison|best|falling|fall|drop)\b", msg.lower()):
        if topic not in ("personal_portfolio", "coding"):
            needs_research = True

    queries: List[str] = []
    if needs_research:
        if topic == "banking_stock" and len(all_entities) >= 2:
            e1, e2 = all_entities[0]["name"], all_entities[1]["name"]
            queries = [
                f"{e1} vs {e2} {india_tag}comparison valuation NPA ROE 2026",
                f"{e1} {e2} {india_tag}latest quarterly results news",
            ]
        elif topic == "banking_stock" and ent:
            if is_stock_drop:
                queries = [f"{ent} {india_tag}share price fall reason latest news", f"{ent} {india_tag}stock news today"]
            elif followup_kind == "outlook":
                queries = [f"{ent} {india_tag}future outlook quarterly results analyst view"]
            elif followup_kind == "more_important":
                queries = [f"{ent} {india_tag}key risks challenges catalysts latest news", f"{ent} {india_tag}management guidance updates"]
            elif followup_kind == "latest_research":
                queries = [f"{ent} {india_tag}latest news updates 2026", f"{ent} {india_tag}quarterly results performance"]
            elif is_bank:
                queries = [f"{ent} {india_tag}latest quarterly results NPA deposits advances", f"{ent} {india_tag}share latest news valuation"]
            else:
                queries = [f"{ent} {india_tag}latest quarterly results revenue profit", f"{ent} {india_tag}stock latest news outlook"]
        elif topic == "banking_stock":
            base_q = resolved_subject if (is_followup and prior_subject) else msg
            # Broad index/market turns stay on the live Yahoo Finance + AMFI market feed;
            # unlisted individual stocks (e.g., Zomato, Trent, Suzlon) get bounded auto-research.
            if not re.search(r"\b(nifty|sensex|bank\s*nifty|indices|index|market)\b", base_q.lower()):
                queries = [f"{base_q} latest quarterly results news"]
        elif topic == "mutual_fund":
            mf_q = resolved_subject if (is_followup and followup_kind in ("more_important", "latest_research", "outlook")) else msg
            queries = [f"{mf_q} AMFI performance comparison 2026"]
        elif topic == "ai_tech":
            base_q = prior_subject if (is_followup and prior_subject) else msg
            if followup_kind == "pros_cons":
                queries = [f"{base_q} advantages disadvantages risks"]
            elif any(k in msg.lower() for k in ("latest", "research", "pura", "jankari", "explanation", "detailed", "news")):
                queries = [f"{base_q} overview recent developments"]
        elif topic == "current_affairs":
            queries = [resolved_subject if (is_followup and prior_subject) else msg]
        elif topic == "comparison":
            queries = [f"{msg} comparison features pros cons"]

    # An outside AI product asked about (typos included): keep its real name, and for news search
    # that exact topic — "cloude ka abhika news kyahe" -> "Claude Anthropic latest news".
    outside = detect_outside_entities(msg)
    if outside and topic not in ("personal_portfolio", "coding", "banking_stock", "mutual_fund"):
        if not ent:
            ent = outside[0]["display"]
        if _NEWS_ASK_RE.search(msg):
            topic = "current_affairs"
            needs_research = True
            queries = [o["search"] + " latest news" for o in outside]
        elif not queries:
            needs_research = True
            topic = "ai_tech"
            queries = [o["search"] + " overview" for o in outside]

    # Bounded research budget: max 2 queries per turn
    queries = [q.strip()[:140] for q in queries if q.strip()][:2]

    return TurnAnalysis(
        raw_message=msg,
        topic=topic,
        depth=depth,
        language_hint=lang,
        entity=ent,
        ticker=tick,
        entities=all_entities,
        prior_subject=prior_subject,
        is_bank=is_bank,
        is_followup=is_followup,
        followup_kind=followup_kind,
        needs_web_research=bool(needs_research),
        research_queries=queries,
        structure=_TOPIC_STRUCTURES.get(topic, _TOPIC_STRUCTURES["general_knowledge"]),
        outside_entities=[o["display"] for o in outside],
    )


def _fetch_single_ticker_quote(ticker: str, label: str) -> str:
    """Fetch ONE specific stock quote from Yahoo Finance v8 (never dumps unrelated indices/funds)."""
    import urllib.parse
    import urllib.request
    now_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(ticker)}?interval=1d&range=5d"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=4.0) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
        meta = data["chart"]["result"][0]["meta"]
        price = float(meta.get("regularMarketPrice", 0) or 0)
        prev = float(meta.get("chartPreviousClose") or meta.get("previousClose") or price)
        diff = price - prev
        pct = (diff / prev * 100.0) if prev else 0.0
        currency = str(meta.get("currency") or "INR")
        return (
            f"Verified Quote — {label} ({ticker}): {currency} {price:,.2f} "
            f"(Δ {diff:+.2f} / {pct:+.2f}% vs 5d baseline) | "
            f"Source: Yahoo Finance v8 API (https://finance.yahoo.com/quote/{urllib.parse.quote(ticker)}) | "
            f"Data type: Delayed/Market Feed | Fetched: {now_str}"
        )
    except Exception:
        return f"Quote unavailable for {label} ({ticker}) at {now_str} (Yahoo Finance fetch failed — do NOT invent prices)."


def _fetch_amfi_comparison_navs(query: str) -> str:
    """Fetch verified live NAV & NAV date for up to 2 named mutual funds from AMFI api.mfapi.in."""
    import urllib.parse
    import urllib.request

    now_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    raw = re.sub(r"^(?:compare|comparison\s+of|between)\s+", "", (query or "").strip(), flags=re.IGNORECASE)
    raw = re.sub(r"\s+(?:mutual\s+funds?|funds?|ka\s+detailed\s+comparison.*|comparison.*)$", "", raw, flags=re.IGNORECASE)
    parts = [p.strip() for p in re.split(r"\b(?:vs\.?|versus|and|aur)\b", raw, flags=re.IGNORECASE) if len(p.strip()) >= 4]
    # Skip generic queries with no named schemes (e.g. "Best mutual fund")
    generic_only = all(re.fullmatch(r"(?:best|top|good|mutual|fund|funds|sip|elss|detailed|ka|compare|\s)+", p.lower()) for p in parts) if parts else True
    if not parts or generic_only:
        return ""

    want_direct = "regular" not in (query or "").lower()
    want_idcw = "idcw" in (query or "").lower() or "dividend" in (query or "").lower()
    lines: List[str] = []

    for term in parts[:2]:
        try:
            search_term = re.sub(r"\b(direct|regular|plan|growth|idcw|dividend|option)\b", "", term, flags=re.IGNORECASE)
            search_term = re.sub(r"\s+", " ", search_term).strip()[:60] or term[:60]
            s_url = f"https://api.mfapi.in/mf/search?q={urllib.parse.quote(search_term)}"
            req = urllib.request.Request(s_url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=4.0) as resp:
                hits = json.loads(resp.read().decode("utf-8", errors="ignore"))
            if not isinstance(hits, list) or not hits:
                lines.append(f"- {term}: No exact AMFI scheme match found at {now_str}.")
                continue
            # Prefer matching Direct/Regular and Growth/IDCW options
            def _score(item: Dict[str, Any]) -> int:
                nm = str(item.get("schemeName") or "").lower()
                sc = 0
                if want_direct and "direct" in nm:
                    sc += 4
                if (not want_direct) and "regular" in nm:
                    sc += 4
                if want_idcw and ("idcw" in nm or "dividend" in nm):
                    sc += 3
                elif (not want_idcw) and "growth" in nm:
                    sc += 3
                return sc
            best = max(hits[:25], key=_score)
            code = str(best.get("schemeCode") or "")
            l_url = f"https://api.mfapi.in/mf/{urllib.parse.quote(code)}/latest"
            lreq = urllib.request.Request(l_url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"})
            with urllib.request.urlopen(lreq, timeout=4.0) as lresp:
                detail = json.loads(lresp.read().decode("utf-8", errors="ignore"))
            meta = detail.get("meta") or {}
            latest = ((detail.get("data") or [{}])[0]) or {}
            nav = latest.get("nav", "N/A")
            nav_date = latest.get("date", "unknown")
            lines.append(
                f"- {meta.get('scheme_name', best.get('schemeName'))} (Code: {code}, {meta.get('fund_house', '')}): "
                f"NAV INR {nav} as of {nav_date} | Source: AMFI api.mfapi.in | Data type: Official Daily NAV"
            )
        except Exception:
            lines.append(f"- {term}: AMFI NAV fetch unavailable at {now_str} (do NOT invent NAVs).")

    if not lines:
        return ""
    return f"Verified AMFI Mutual Fund NAVs (Fetched: {now_str}):\n" + "\n".join(lines)


def build_research_context(analysis: TurnAnalysis) -> str:
    """Execute bounded, honest, topic-specific auto-research.

    Returns timestamped verified snippets ONLY — NEVER substitutes generic Nifty/Sensex/MF
    NAVs for personal portfolios or single-company questions.
    """
    if analysis.topic == "personal_portfolio":
        return ""

    from concurrent.futures import ThreadPoolExecutor

    sections: List[str] = []
    ts_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    msg_low = (analysis.raw_message or "").lower()

    # Skip slow web search ONLY on timeless concept definitions with no live/rule/date markers
    _is_timeless_concept = (
        analysis.topic == "mutual_fund"
        and any(m in msg_low for m in ("kya faida", "kya fayda", "faidahe", "benefits of sip", "sip benefits", "what is sip", "rupee cost averaging", "power of compounding"))
        and not any(t in msg_low for t in ("latest", "today", "aaj", "2026", "2025", "tax", "ltcg", "stcg", "budget", "limit", "rule", "sebi", "rbi", "repo", "inflation", "news", "nav", "vs", "compare"))
    )

    def _run_market_data() -> str:
        if analysis.topic == "banking_stock" and analysis.entities:
            tickers = [e for e in analysis.entities[:3] if e.get("ticker")]
            with ThreadPoolExecutor(max_workers=3) as qex:
                quote_lines = list(qex.map(
                    lambda e: _fetch_single_ticker_quote(e["ticker"], e["name"]),
                    tickers,
                ))
            # Secondary fast official NSE enrichment (~150ms): 52W High/Low, 50/200 DMA
            # Auto-skipped when RIYA_COMMERCIAL_MODE=1 or RIYA_ENABLE_NSE_OFFICIAL_MCP=0.
            enrich_blocks: List[str] = []
            try:
                from core.mcp_client import is_nse_official_mcp_enabled
                if is_nse_official_mcp_enabled():
                    from actions.nse_official_mcp import nse_official_mcp as _nse_mcp
                    with ThreadPoolExecutor(max_workers=2) as eex:
                        enrich_blocks = [
                            b for b in eex.map(
                                lambda e: _nse_mcp({"action": "stock_enrich", "symbol": e["ticker"]}),
                                tickers[:2],
                            )
                            if b and "OFFICIAL NSE MCP STOCK ENRICHMENT" in b
                        ]
            except Exception:
                pass
            out_parts = list(quote_lines) + enrich_blocks
            return "\n\n".join(out_parts)
        if analysis.topic == "banking_stock" and analysis.ticker:
            base_q = _fetch_single_ticker_quote(analysis.ticker, analysis.entity or analysis.ticker)
            try:
                from core.mcp_client import is_nse_official_mcp_enabled
                if is_nse_official_mcp_enabled():
                    from actions.nse_official_mcp import nse_official_mcp as _nse_mcp
                    enr = _nse_mcp({"action": "stock_enrich", "symbol": analysis.ticker})
                    if enr and "OFFICIAL NSE MCP STOCK ENRICHMENT" in enr:
                        return f"{base_q}\n\n{enr}"
            except Exception:
                pass
            return base_q
        if analysis.topic == "mutual_fund" and not _is_timeless_concept:
            return _fetch_amfi_comparison_navs(analysis.raw_message) or ""
        return ""

    def _run_web_search() -> str:
        if not analysis.research_queries or _is_timeless_concept:
            return ""
        try:
            from actions import web_search
            seen_urls = set()
            collected: List[str] = []
            _ent_raw = f"{analysis.entity or ''} {analysis.ticker or ''}".lower()
            _ent_tokens = [
                tok for tok in re.split(r"[^a-z0-9]+", _ent_raw)
                if len(tok) >= 3 and tok not in ("ns", "bo", "ltd", "limited", "india", "indian", "bank", "fund", "direct", "growth", "regular", "market", "stock", "share")
            ]
            _stale_month_slug = re.compile(
                r"/on-\d{1,2}-(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b",
                re.IGNORECASE,
            )

            def _search_one(q: str):
                try:
                    return web_search._ddg_news(q, max_results=4, fallback_to_text=True) or []
                except TypeError:
                    return web_search._ddg_news(q, max_results=4) or []
                except Exception:
                    return []

            with ThreadPoolExecutor(max_workers=2) as sex:
                hit_lists = list(sex.map(_search_one, analysis.research_queries[:2]))

            for hits in hit_lists:
                for h in hits[:6]:
                    u = str(h.get("url") or "").strip()
                    if u and u in seen_urls:
                        continue
                    title = str(h.get("title") or "").strip()
                    snip = str(h.get("snippet") or "").strip()[:260]
                    blob = f"{title} {snip} {u}".lower()
                    if u and _stale_month_slug.search(u):
                        continue
                    if _ent_tokens and analysis.topic in ("banking_stock", "mutual_fund"):
                        if not any(tok in blob for tok in _ent_tokens):
                            continue
                    if u:
                        seen_urls.add(u)
                    if title or snip:
                        sfx = f" | Source: {u}" if u else ""
                        collected.append(f"- {title}: {snip}{sfx}")
                if len(collected) >= 6:
                    break
            if collected:
                return (
                    f"Auto-Researched Web Evidence (Fetched: {ts_str} — cite URLs, never invent unverified numbers):\n"
                    + "\n".join(collected[:6])
                )
            return (
                f"Auto-Research Status ({ts_str}): Web search returned no verified recent articles for "
                f"{analysis.entity or analysis.raw_message[:60]}. State clearly what could not be verified live."
            )
        except Exception:
            return ""

    # Run market data fetches and web searches concurrently (same verified evidence, ~2x faster)
    with ThreadPoolExecutor(max_workers=2) as ex:
        fut_mkt = ex.submit(_run_market_data)
        fut_web = ex.submit(_run_web_search)
        mkt_out = fut_mkt.result()
        web_out = fut_web.result()
    if mkt_out:
        sections.append(mkt_out)
    if web_out:
        sections.append(web_out)

    return "\n\n".join(sections)


def build_proactive_prompt_block(analysis: TurnAnalysis, task_mode: bool = False) -> str:
    """Build concise topic-tailored depth, structure, follow-up, and quality-gate instructions."""
    if task_mode and analysis.depth != "short":
        lines = [
            "=== PROACTIVE INTELLIGENCE DIRECTIVE (TASK MODE) ===",
            f"Topic Category: {analysis.topic}",
            "Requested Depth: TASK_SHORT — Keep output short, crisp, actionable & scannable for a busy RM (do NOT write long essays or 7-section tutorials).",
            f"Language: Respond naturally matching Boss's language ({analysis.language_hint}).",
        ]
        if analysis.is_followup:
            subject_label = analysis.entity or analysis.prior_subject or "the previous topic"
            lines.append(
                f"Contextual Follow-Up Detected (kind={analysis.followup_kind}): "
                f"Resolve pronouns like 'it'/'this'/'that'/'isko' using Recent conversation history about '{subject_label}'."
            )
        return "\n".join(lines)

    if analysis.depth == "short" and _SHORT_DEPTH_RE.search(analysis.raw_message or ""):
        depth_line = "Requested Depth: SHORT — Boss explicitly asked for a brief/short answer. Respect brevity while staying accurate."
    elif analysis.depth == "short":
        depth_line = (
            "Requested Depth: RESULT-FIRST (default) — The first 1–2 lines ARE the answer (the figure, the fact, "
            "the name, yes/no). Add at most 3 short bullet points only if they truly matter. NO section headings, "
            "NO background/history, NO pros-cons, NO risks list, NO 'next steps' unless asked. For an error or a "
            "problem: say what is wrong and what to do in 1–2 lines; give root cause / steps / checklist only when "
            "asked ('why', 'kaise', 'steps do', 'full report')."
        )
    else:
        depth_line = (
            "Requested Depth: COMPREHENSIVE (asked for) — Still open with the direct answer in 1–2 lines, then a thorough, well-structured, easy-to-understand explanation "
            "covering background, how & why it works, important facts, examples, pros/cons, risks/limitations, "
            "related overlooked facts, and practical next steps. Do NOT truncate to 2–3 sentences."
        )

    lines = [
        "=== PROACTIVE INTELLIGENCE DIRECTIVE ===",
        f"Topic Category: {analysis.topic}",
        depth_line,
        f"Language: Respond naturally matching Boss's language ({analysis.language_hint}). Explain technical terms simply.",
    ]
    if analysis.is_followup:
        subject_label = analysis.entity or analysis.prior_subject or "the previous topic"
        lines.append(
            f"Contextual Follow-Up Detected (kind={analysis.followup_kind}): "
            f"Continue seamlessly on '{subject_label}' using Recent conversation history. "
            "Do NOT ask Boss to repeat the topic or restart the explanation; focus on NEW insights/evidence not already covered."
        )
    if analysis.outside_entities:
        lines.append(
            "Outside product named: " + ", ".join(analysis.outside_entities) + ". The person means exactly this "
            "(spelling corrected). Keep its real name; never call it RIYA or treat it as yourself."
        )
    if analysis.topic == "banking_stock" and analysis.entity:
        lines.append(
            f"Entity Focus: '{analysis.entity}' ({analysis.ticker or 'ticker unverified'}). "
            "DO NOT substitute unrelated mutual fund NAVs or generic market indices."
        )
    if analysis.structure and analysis.depth == "comprehensive":
        lines.append("Recommended Sections (adapt naturally, avoid filler/repetition):")
        for idx, sec in enumerate(analysis.structure, 1):
            lines.append(f"  {idx}. {sec}")
    if analysis.depth == "short":
        lines.append("Quality Self-Check Before Replying: the first line answers the question; nothing that was not asked; data marked unverified when it is.")
        return "\n".join(lines)
    lines.append(
        "Quality Self-Check Before Replying: (a) answered actual question + why/how, "
        "(b) included proactive related risks/facts/next steps, (c) separated verified facts from assumptions, "
        "(d) marked unavailable/unverified data honestly, (e) included timestamps/sources when researched."
    )
    return "\n".join(lines)


def verify_response_quality(analysis: TurnAnalysis, response_text: str) -> Dict[str, Any]:
    """Lightweight deterministic quality evaluation for telemetry and tests."""
    txt = (response_text or "").strip()
    low = txt.lower()
    checks = {
        "non_empty": len(txt) > 0,
        "depth_appropriate": (len(txt) <= 800) if analysis.depth == "short" else (len(txt) >= 180),
        "structured": ("\n" in txt) or (analysis.depth == "short"),
        "honest_or_sourced": (
            any(m in low for m in ("source:", "http://", "https://", "utc", "unavailable", "not verified", "i don't have", "status:"))
            or analysis.topic in ("coding", "general_knowledge", "ai_tech")
        ),
        "no_generic_portfolio_leak": not (
            analysis.topic == "personal_portfolio"
            and any(g in low for g in ("sbi bluechip", "hdfc top 100", "nifty 50"))
        ),
    }
    passed = sum(1 for v in checks.values() if v)
    return {
        "score": round((passed / len(checks)) * 10, 1),
        "checks": checks,
        "topic": analysis.topic,
        "depth": analysis.depth,
    }


# ── Opt-In Per-User Proactive Monitoring (Strictly Isolated, Zero Uncontrolled Loops) ──


class UserMonitorManager:
    """Thread-safe per-user opt-in topic monitoring store (no uncontrolled background threads)."""

    def __init__(self, storage_dir: Optional[Path] = None):
        self._dir = storage_dir or (BASE_DIR / "memory" / "monitors")
        self._lock = threading.RLock()

    def _file_for(self, owner_user_id: int) -> Path:
        self._dir.mkdir(parents=True, exist_ok=True)
        return self._dir / f"u_{int(owner_user_id)}.json"

    def _load(self, owner_user_id: int) -> Dict[str, Dict[str, Any]]:
        fp = self._file_for(owner_user_id)
        if not fp.is_file():
            return {}
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    def _save(self, owner_user_id: int, items: Dict[str, Dict[str, Any]]) -> None:
        fp = self._file_for(owner_user_id)
        fp.write_text(json.dumps(items, indent=2, ensure_ascii=False), encoding="utf-8")

    @staticmethod
    def _slug(topic: str) -> str:
        raw = (topic or "").lower().strip()
        ascii_slug = re.sub(r"[^a-z0-9]+", "_", raw)[:48].strip("_")
        if ascii_slug:
            return ascii_slug
        return "m_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]

    def add_monitor(self, owner_user_id: int, topic: str, kind: str = "research") -> Dict[str, Any]:
        cleaned = (topic or "").strip()[:120]
        if not cleaned:
            raise ValueError("Monitor topic is required.")
        safe_kind = (kind or "research").strip().lower()
        if safe_kind not in ("market", "mutual_fund", "portfolio_alert", "coding_task", "research", "notification"):
            raise ValueError("Unsupported monitor kind.")
        slug = self._slug(cleaned)
        with self._lock:
            items = self._load(owner_user_id)
            rec = {
                "slug": slug,
                "owner_user_id": int(owner_user_id),
                "topic": cleaned,
                "kind": safe_kind,
                "status": "active",
                "opt_in": True,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            items[slug] = rec
            self._save(owner_user_id, items)
            return rec

    def set_status(self, owner_user_id: int, slug: str, status: str) -> Optional[Dict[str, Any]]:
        if status not in ("active", "paused"):
            raise ValueError("Status must be 'active' or 'paused'.")
        uid = int(owner_user_id)
        key = (slug or "").strip().lower()
        with self._lock:
            items = self._load(uid)
            rec = items.get(key)
            if not rec or int(rec.get("owner_user_id", -1)) != uid:
                return None
            rec["status"] = status
            self._save(uid, items)
            return dict(rec)

    def remove_monitor(self, owner_user_id: int, slug: str) -> bool:
        uid = int(owner_user_id)
        key = (slug or "").strip().lower()
        with self._lock:
            items = self._load(uid)
            rec = items.get(key)
            if not rec or int(rec.get("owner_user_id", -1)) != uid:
                return False
            items.pop(key)
            self._save(uid, items)
            return True

    def list_monitors(self, owner_user_id: int) -> List[Dict[str, Any]]:
        with self._lock:
            return list(self._load(owner_user_id).values())

    def _events_file_for(self, owner_user_id: int) -> Path:
        self._dir.mkdir(parents=True, exist_ok=True)
        return self._dir / f"u_{int(owner_user_id)}_events.json"

    def _load_events(self, owner_user_id: int) -> List[Dict[str, Any]]:
        fp = self._events_file_for(owner_user_id)
        if not fp.is_file():
            return []
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
            return data if isinstance(data, list) else []
        except Exception:
            return []

    def _save_events(self, owner_user_id: int, events: List[Dict[str, Any]]) -> None:
        fp = self._events_file_for(owner_user_id)
        fp.write_text(json.dumps(events[:100], indent=2, ensure_ascii=False), encoding="utf-8")

    def get_monitor_events(self, owner_user_id: int, limit: int = 20) -> List[Dict[str, Any]]:
        with self._lock:
            return self._load_events(int(owner_user_id))[:max(1, limit)]

    def check_user_monitors(
        self,
        owner_user_id: int,
        fetch_fn: Optional[Any] = None,
    ) -> List[Dict[str, Any]]:
        """Opt-in Continuous Monitoring check for ONE user's active monitors.

        Computes a SHA-256 fingerprint of fetched content and emits a timestamped
        event ONLY when content genuinely changes (never spawns background loops).
        """
        uid = int(owner_user_id)
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        emitted: List[Dict[str, Any]] = []

        with self._lock:
            items = self._load(uid)
            active = [(slug, dict(rec)) for slug, rec in items.items() if rec.get("status") == "active" and int(rec.get("owner_user_id", -1)) == uid]

        for slug, rec in active:
            topic = str(rec.get("topic") or slug)
            try:
                if fetch_fn is not None:
                    snapshot_text = str(fetch_fn(rec) or "")
                else:
                    from actions import web_search
                    hits = web_search._ddg_news(topic, max_results=3) or []
                    snapshot_text = "\n".join(f"{h.get('title','')}|{h.get('url','')}" for h in hits)
            except Exception as exc:
                snapshot_text = f"ERROR:{type(exc).__name__}"
                with self._lock:
                    items = self._load(uid)
                    if slug in items:
                        items[slug]["last_checked_at"] = now_iso
                        items[slug]["last_status"] = f"check_failed:{type(exc).__name__}"
                        self._save(uid, items)
                continue

            digest = hashlib.sha256(snapshot_text.encode("utf-8", errors="replace")).hexdigest()[:16]
            with self._lock:
                items = self._load(uid)
                cur = items.get(slug)
                if not cur or int(cur.get("owner_user_id", -1)) != uid:
                    continue
                prev_hash = str(cur.get("last_hash") or "")
                cur["last_checked_at"] = now_iso
                cur["last_status"] = "ok" if snapshot_text else "no_results"
                cur["last_hash"] = digest
                self._save(uid, items)

                if prev_hash and prev_hash != digest and snapshot_text:
                    ev = {
                        "slug": slug,
                        "owner_user_id": uid,
                        "topic": topic,
                        "kind": str(cur.get("kind") or "research"),
                        "summary": f"Update detected for '{topic}': {snapshot_text.splitlines()[0][:180]}",
                        "prev_hash": prev_hash,
                        "new_hash": digest,
                        "detected_at": now_iso,
                    }
                    events = self._load_events(uid)
                    events.insert(0, ev)
                    self._save_events(uid, events)
                    emitted.append(ev)
        return emitted


_user_monitor_mgr: Optional[UserMonitorManager] = None
_user_monitor_lock = threading.Lock()


def get_user_monitor_manager() -> UserMonitorManager:
    global _user_monitor_mgr
    with _user_monitor_lock:
        if _user_monitor_mgr is None:
            _user_monitor_mgr = UserMonitorManager()
        return _user_monitor_mgr
