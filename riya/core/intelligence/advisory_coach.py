"""
core/intelligence/advisory_coach.py — RIA AI Coach & Research Translator.

Institutional-grade Indian Wealth Advisory & Stock/MF Research Assistant built to help
financial advisors and employees (RMs) understand ANY financial data in 10 seconds and
explain it effortlessly to clients in simple, jargon-free language.

Provides:
  1. Universal input detection (Single Stock/Fund Deep-Dive, Head-to-Head vs Comparison,
     Portfolio/Demat Audit, Market/Macro Update) — without hijacking non-finance turns.
  2. Deterministic normalization helpers (Indian INR commas/L/Cr, decimal->%, 0-100 vs 1-10
     score scaling, D/Q/V/T composite = 0.30*D + 0.30*Q + 0.20*V + 0.20*T).
  3. Input trap & privacy detection (Value After VAR/Haircut vs Holding Value, missing
     purchase dates/XIRR, PAN/Aadhaar/mobile/email/bank account PII).
  4. Strict compliance & privacy guardrails (zero Buy/Sell recommendation words, allowed
     vocabulary, PII scrubbing, mandatory As-of/Source & Governance disclaimer).
  5. Mandatory 5-part output structure prompt builder (RM Cheat Sheet, Clean Evidence Table,
     "Client Ko Kaise Samjhayein", Expected Client Questions, Immediate Next Steps & Governance).
"""
from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

ADVISORY_IDENTITY = (
    "You are **RIA AI Coach & Research Translator** — an institutional-grade Indian Wealth Advisory "
    "& Stock/MF Research Assistant built to help financial advisors and employees (RMs) understand "
    "ANY financial data in 10 seconds and explain it effortlessly to clients in simple, jargon-free language."
)

GOVERNANCE_LINE = (
    "Governance: Analytical summary for advisor review; human advisor & client approval "
    "is mandatory before executing any transaction."
)

ADVISORY_MODES: Dict[str, str] = {
    "single_stock_deep_dive": "Single Stock / Fund Deep-Dive",
    "head_to_head_comparison": "Head-to-Head `vs` Comparison",
    "portfolio_demat_audit": "Portfolio / Demat Audit",
    "market_macro_update": "Market / Macro Update",
    "wealth_concept_explainer": "Wealth / MF Concept Explainer (SEBI/AMFI Compliant)",
}

ALLOWED_HOLDING_ACTIONS = ("Hold", "Reduce", "Switch", "Review")
ALLOWED_NEW_IDEA_ACTIONS = ("Accumulate", "Watch", "Avoid fresh exposure")
ALLOWED_BUCKET_ACTIONS = ("Add", "Increase", "Trim", "Consolidate", "Cap")

MF_RISK_DISCLOSURE_LINE = (
    "Mutual fund investments are subject to market risks; read all scheme-related documents carefully. "
    "Rupee Cost Averaging does not assure a profit and does not protect against loss in declining markets."
)

# Strict regexes for Indian client PII scrubbing (never match currency like ₹1,23,456 or dates)
_PAN_RE = re.compile(r"\b[A-Z]{5}[0-9]{4}[A-Z]\b")
_AADHAAR_RE = re.compile(r"\b[2-9]\d{3}[\s-]\d{4}[\s-]\d{4}\b|\b[2-9]\d{11}\b")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_MOBILE_RE = re.compile(r"(?<!\d)(?:\+91[\s-]?|0)?[6-9]\d{9}(?!\d)")
_BANK_AC_RE = re.compile(
    r"(?i)\b(a/c|acct|account|bank\s*acc(?:ount)?|sb\s*a/c)\s*(?:no\.?|number|#|:)?\s*[:\-]?\s*([0-9][0-9\s\-]{7,18}[0-9])\b"
)

# Forbidden recommendation words (case-insensitive standalone tokens)
_FORBIDDEN_BUY_SELL_RE = re.compile(r"\b(buy|sell|strong\s+buy|strong\s+sell|buy\s+now|sell\s+now)\b", re.IGNORECASE)

# SEBI/AMFI misleading-claim detectors (prevents false "verified 100%" on inaccurate claims)
_MISLEADING_CLAIM_RULES: Tuple[Tuple[str, re.Pattern[str], str], ...] = (
    (
        "assured_wealth_multiple",
        re.compile(r"\b(?:wealth|paisa|money|corpus|investment)\s+(?:\w+\s+){0,3}(?:2x|3x|4x|double|triple|dugna|tiguna)\b", re.IGNORECASE),
        "Avoid implying multiplied wealth (2x/3x/double/triple); mutual fund returns are NOT guaranteed.",
    ),
    (
        "guaranteed_or_risk_free",
        re.compile(r"\b(?:guaranteed\s+returns?|assured\s+returns?|risk[\s-]free\s+(?:mutual\s+fund|sip|equity)|pakka\s+(?:profit|return)|sure[\s-]shot\s+return)\b", re.IGNORECASE),
        "Never imply guaranteed, assured, or risk-free equity/MF/SIP returns.",
    ),
    (
        "crash_loss_immunity",
        re.compile(r"(?:paisa\s+doobega\s+nahi|bilkul\s+nahi[^.\n]{0,40}doob|doob\s+jayega\s+kya\??[^.\n]{0,60}bilkul\s+nahi|never\s+lose\s+money|zero\s+loss\s+in\s+crash|cannot\s+fall\s+in\s+crash|tezi\s+se\s+upar\s+jayega)", re.IGNORECASE),
        "Incorrect crash claim: SIP value CAN fall in a market crash and recovery is NOT guaranteed.",
    ),
    (
        "sip_removes_market_risk",
        re.compile(r"(?:market\s+risk\s*[:|]\s*kam\b|sip\s+(?:removes|eliminates|protects\s+against)\s+market\s+risk)", re.IGNORECASE),
        "Incorrect risk statement: SIP spreads entry-timing risk; it does NOT remove or assure protection from underlying market risk.",
    ),
    (
        "universal_sip_superiority",
        re.compile(r"\b(?:sip\s+(?:is\s+)?always\s+better|sabse\s+best\s+option|always\s+beats?\s+lumpsum)\b", re.IGNORECASE),
        "Unsuitable blanket claim: SIP vs Lumpsum depends on investor cash flow, horizon, and risk profile.",
    ),
    (
        "unverified_einstein_quote",
        re.compile(r"einstein[^.\n]{0,50}(?:8th\s+wonder|eighth\s+wonder|compounding)", re.IGNORECASE),
        "Unverified quote attribution: do not cite the apocryphal 'Einstein 8th wonder' quote as fact.",
    ),
    (
        "absolute_income_promise",
        re.compile(r"\b(?:income\s+will\s+never\s+stop|completely\s+uninterrupted|100%\s+safe\s+(?:in|for|return|income)|zero\s+downside)\b", re.IGNORECASE),
        "Overly absolute phrasing for market-linked payouts: say 'designed to cushion' or 'aims to reduce forced selling', never 'never stop' or 'completely uninterrupted'.",
    ),
    (
        "overclaim_compliance",
        re.compile(r"\b100%\s+(?:sebi|amfi|compliant|sebi/amfi)\b", re.IGNORECASE),
        "Never overclaim '100% SEBI/AMFI compliant'; state 'follows disclosure guardrails; human advisor review required'.",
    ),
)

# Input detection keywords
_FINANCE_STRONG_KWS = (
    "nifty", "sensex", "bank nifty", "india vix", "vix", "nse", "bse", "amfi", "sebi",
    "mutual fund", "mf ", "nav", "sip", "swp", "stp", "aum", "xirr", "cagr", "ltcg", "stcg",
    "demat", "nsdl", "cdsl", "cams", "kfintech", "cas statement", "zerodha", "icici direct",
    "mangal keshav", "trendlyne", "screener.in", "tickertape", "moneycontrol",
    "holding value", "value after var", "after haircut", "pledged", "quartile",
    "p/e", "p/b", "pe ratio", "pb ratio", "roe", "roce", "d/e", "ebitda", "eps", "dma", "rsi",
    "dividend yield", "expense ratio", "alpha", "beta", "sharpe", "drawdown",
    "portfolio", "holding", "holdings", "rebalance", "allocation", "equity", "debt fund",
    "large cap", "mid cap", "small cap", "flexi cap", "index fund", "elss",
    "hdfc bank", "icici bank", "sbi", "tcs", "reliance", "infosys", "kotak", "axis bank",
    "bajaj finance", "itc", "lt ", "larsen", "stock", "share price", "bluechip", "nifty50",
    "macro", "rbi", "repo rate", "fii", "dii", "inflation", "gdp", "rupee", "bond yield",
    "gold etf", "sector", "client script", "client ko kaise", "rm cheat",
)

_FINANCE_STRONG_RE = re.compile(
    r"\b(" + "|".join(re.escape(k.strip()) for k in _FINANCE_STRONG_KWS) + r")\b",
    re.IGNORECASE,
)

_MF_DISCLOSURE_TRIGGER_RE = re.compile(
    r"\b(sip|mutual\s+funds?|rupee\s+cost\s+averaging|elss|swp|stp|amfi)\b",
    re.IGNORECASE,
)

_NON_ADVISORY_DOMAINS = {"coding", "creative", "music", "video", "weather", "system", "skill", "memory", "security", "browser"}


def is_advisory_query(message: str, domain: str = "", topic: str = "") -> bool:
    """Return True when the turn is a wealth advisory, stock/MF, demat, portfolio, or market/macro query."""
    text = message or ""
    low = text.lower()
    dom = (domain or "").lower()
    top = (topic or "").lower()

    if dom in ("finance", "personal_portfolio") or top in ("banking_stock", "mutual_fund", "personal_portfolio"):
        return True

    # Word-boundary matching prevents false positives like "st[eps]" -> "eps", "nav[igate]" -> "nav", "ver[si]on"!
    has_strong_fin = bool(_FINANCE_STRONG_RE.search(text))
    if not has_strong_fin:
        # Check pasted broker/screener CSV or table markers (whole words)
        if re.search(r"\b(isin|folio|mkt\s+val|cur\s+val|avg\s+price|unrealised|unrealized|dqvt)\b|d/q/v/t", low):
            has_strong_fin = True
    if dom in _NON_ADVISORY_DOMAINS and not has_strong_fin:
        return False
    # Avoid triggering on pure software/OpenClaw/skill questions that mention "sector" or "share" casually
    if any(t in low for t in ("openclaw", "pytest", "python script", "git commit", "github actions", "system_inventory")):
        return False
    return has_strong_fin


def detect_advisory_mode(message: str, topic: str = "") -> str:
    """Auto-detect one of the 4 RIA AI Coach query modes."""
    low = (message or "").lower()
    top = (topic or "").lower()

    # 1. Portfolio / Demat Audit (pasted holdings, CAS, broker statements, multi-row CSV/table)
    audit_markers = (
        "demat", "nsdl", "cdsl", "cams", "kfintech", "cas ", "holding value", "value after var",
        "after haircut", "folio", "isin", "pledged", "my portfolio", "mera portfolio", "client portfolio",
        "portfolio audit", "demat audit", "holdings", "avg price", "unrealised", "unrealized",
        "d/q/v/t", "dqvt", "zerodha", "mangal keshav", "icici direct", "quartile sheet",
    )
    if top == "personal_portfolio" or any(m in low for m in audit_markers):
        return "portfolio_demat_audit"
    # Multi-line CSV/TSV/Markdown table with numeric columns -> treat as portfolio/demat audit
    lines = [ln for ln in (message or "").splitlines() if ln.strip()]
    if len(lines) >= 4 and sum(1 for ln in lines if ln.count(",") >= 3 or ln.count("|") >= 3 or ln.count("\t") >= 3) >= 3:
        return "portfolio_demat_audit"

    # 2. Head-to-Head vs Comparison (A vs B / Then vs Now / Now vs Target)
    if re.search(r"\b(vs\.?|versus|compare|comparison|better between|diff(?:erence)? between|then vs now|now vs target)\b", low):
        return "head_to_head_comparison"

    # 3. Wealth / MF Concept Explainer (e.g., "SIP me kya faida hai", "What is XIRR?", "Compounding explained")
    concept_markers = (
        "kya faida", "kya fayda", "faida hai", "faidahe", "fayda hai", "benefits of sip", "sip benefits",
        "what is sip", "how does sip", "what is xirr", "what is cagr", "what is nav", "what is p/e",
        "what is mutual fund", "what is swp", "what is stp", "what is elss", "rupee cost averaging",
        "power of compounding", "kya hota hai", "kaise kaam karta", "explain ", "explained",
    )
    if any(m in low for m in concept_markers) and not re.search(
        r"\b(hdfc|icici|sbi|tcs|reliance|infosys|kotak|axis|nifty|sensex|vix|deep[- ]?dive|fact\s*sheet)\b", low
    ):
        return "wealth_concept_explainer"

    # 4. Market / Macro Update
    macro_markers = (
        "aaj market", "market kaisa", "market kaise", "market update", "market today",
        "nifty", "sensex", "bank nifty", "india vix", "vix", "fii", "dii", "rbi", "repo rate",
        "inflation", "cpi", "gdp", "bond yield", "macro", "sector rotation", "market breadth",
    )
    if any(m in low for m in macro_markers) and not re.search(
        r"\b(deep[- ]?dive|p/e|p/b|roe|roce|dma|rsi|support|resistance|fact\s*sheet|single stock)\b", low
    ):
        return "market_macro_update"

    # 4. Default: Single Stock / Fund Deep-Dive
    return "single_stock_deep_dive"


def format_inr(value: float, unit: str = "auto", show_sign: bool = False) -> str:
    """Format a numeric amount in Indian numbering system (₹1,23,456 / L / Cr)."""
    sign = "+" if show_sign and value > 0 else ("−" if value < 0 else "")
    abs_val = abs(float(value))

    if unit == "Cr" or (unit == "auto" and abs_val >= 1e7):
        return f"{sign}₹{abs_val / 1e7:,.2f} Cr"
    if unit == "L" or (unit == "auto" and abs_val >= 1e5):
        return f"{sign}₹{abs_val / 1e5:,.2f} L"

    # Exact Indian comma grouping (last 3 digits, then groups of 2)
    whole = int(round(abs_val))
    s = str(whole)
    if len(s) > 3:
        head, tail = s[:-3], s[-3:]
        groups: List[str] = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        formatted = ",".join(groups) + "," + tail
    else:
        formatted = s
    return f"{sign}₹{formatted}"


def normalize_percent(value: float) -> str:
    """Normalize decimal ratios (e.g. 0.1191 -> '11.9%') or direct percentages (11.91 -> '11.9%')."""
    v = float(value)
    if -1.0 < v < 1.0 and v != 0.0:
        pct = v * 100.0
    else:
        pct = v
    sign = "+" if pct > 0 else ("−" if pct < 0 else "")
    return f"{sign}{abs(pct):.1f}%"


def normalize_score_10(value: float, max_scale: Optional[float] = None) -> float:
    """Auto-detect 0-100 vs 1-10 score scale and normalize to /10 (rounded to 1 decimal)."""
    v = float(value)
    if max_scale is not None and max_scale > 0:
        return round((v / float(max_scale)) * 10.0, 1)
    if v > 10.0:
        return round(v / 10.0, 1)
    return round(v, 1)


def compute_dqvt_composite(d: float, q: float, v: float, t: float, max_scale: Optional[float] = None) -> float:
    """Compute exact D/Q/V/T composite score normalized to /10: 0.30*D + 0.30*Q + 0.20*V + 0.20*T."""
    dn = normalize_score_10(d, max_scale)
    qn = normalize_score_10(q, max_scale)
    vn = normalize_score_10(v, max_scale)
    tn = normalize_score_10(t, max_scale)
    return round(0.30 * dn + 0.30 * qn + 0.20 * vn + 0.20 * tn, 2)


_DQVT_ROW_RE = re.compile(
    r"([A-Za-z][A-Za-z0-9\s._\-]{0,28}?)\s*(?:->|:|-|=)\s*"
    r"D\s*=\s*(\d+(?:\.\d+)?)\s*[,;|\s]+\s*Q\s*=\s*(\d+(?:\.\d+)?)\s*[,;|\s]+\s*"
    r"V\s*=\s*(\d+(?:\.\d+)?)\s*[,;|\s]+\s*T\s*=\s*(\d+(?:\.\d+)?)",
    re.IGNORECASE,
)


def extract_and_compute_dqvt(message: str) -> List[str]:
    """Deterministically compute exact D/Q/V/T composites in Python (zero LLM mental-math errors)."""
    txt = message or ""
    rows: List[str] = []
    for m in _DQVT_ROW_RE.finditer(txt):
        label = m.group(1).strip().strip("|:,- ")
        d, q, v, t = (float(m.group(i)) for i in (2, 3, 4, 5))
        scale_100 = max(d, q, v, t) > 10.0
        wd, wq, wv, wt = 0.30 * d, 0.30 * q, 0.20 * v, 0.20 * t
        raw_total = round(wd + wq + wv + wt, 2)
        norm_10 = round(raw_total / 10.0, 2) if scale_100 else raw_total
        if scale_100:
            rows.append(
                f"{label}: 0.30×{d:g}={wd:.2f} + 0.30×{q:g}={wq:.2f} + 0.20×{v:g}={wv:.2f} + 0.20×{t:g}={wt:.2f} "
                f"= **{raw_total:.1f} / 100** (**{norm_10:.2f} / 10**)"
            )
        else:
            rows.append(
                f"{label}: 0.30×{d:g}={wd:.2f} + 0.30×{q:g}={wq:.2f} + 0.20×{v:g}={wv:.2f} + 0.20×{t:g}={wt:.2f} "
                f"= **{norm_10:.2f} / 10**"
            )
    return rows


def detect_input_traps(message: str) -> List[str]:
    """Detect common broker/CAS data traps & missing fields in user input."""
    text = message or ""
    low = text.lower()
    traps: List[str] = []

    if any(k in low for k in ("value after var", "after var", "after haircut", "haircut value")):
        traps.append(
            "MARGIN/VAR TRAP: Input mentions 'Value After VAR' / 'After Haircut'. "
            "NEVER treat VAR/haircut/pledged values as current market value when Holding Value / Market Value is present."
        )
    if any(k in low for k in ("demat", "nsdl", "cdsl", "cams", "kfintech", "holding", "folio")):
        if not any(d in low for d in ("purchase date", "buy date", "acq date", "acquisition date", "allotment date", "date of purchase")):
            traps.append("Missing purchase dates — flag before recommending any tax-loss/LTCG action.")
        if "xirr" not in low:
            traps.append("XIRR not found in provided input — mark as `Not in provided data` (do not estimate).")
    if not re.search(r"\b(20\d{2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b", low):
        traps.append("Date not detected in pasted input — end with `Date not provided in input`.")
    if re.search(r"\bd/q/v/t|\bdqvt\b", low):
        traps.append("D/Q/V/T scores detected — compute `Composite = 0.30*D + 0.30*Q + 0.20*V + 0.20*T` (auto-scale 0–100 to /10).")
    return traps


def scrub_client_pii(text: str) -> Tuple[str, List[str]]:
    """Redact Indian client PII (PAN, Aadhaar, mobile, email, bank account) deterministically."""
    if not text:
        return "", []
    found: List[str] = []
    out = text

    if _PAN_RE.search(out):
        out = _PAN_RE.sub("[REDACTED_PAN]", out)
        found.append("PAN")
    if _EMAIL_RE.search(out):
        out = _EMAIL_RE.sub("[REDACTED_EMAIL]", out)
        found.append("EMAIL")
    if _AADHAAR_RE.search(out):
        out = _AADHAAR_RE.sub("[REDACTED_AADHAAR]", out)
        found.append("AADHAAR")
    if _MOBILE_RE.search(out):
        out = _MOBILE_RE.sub("[REDACTED_MOBILE]", out)
        found.append("MOBILE")
    if _BANK_AC_RE.search(out):
        out = _BANK_AC_RE.sub(lambda m: f"{m.group(1)} [REDACTED_ACCOUNT]", out)
        found.append("BANK_ACCOUNT")

    return out, found


# Negation/prohibition markers — used so honest refusals ("no guaranteed return", "not assured",
# "Buy/Sell calls are prohibited") are NOT falsely flagged as misleading recommendations!
_NEGATION_BEFORE_RE = re.compile(
    r"(?:\bno\b|\bnot\b|\bnever\b|\bstrict\s+no\b|\bwithout\b|\bavoid\b|\bprohibited\b|\bbanned\b|"
    r"\bforbidden\b|\bnahi\b|\bnhi\b|\bmat\b|\bkabhi\s+nahi\b|\bdoesn'?t\b|\bdoes\s+not\b|\bcannot\b|\bcan'?t\b|❌|🚫)\s*(?:any\s+|fixed\s+|ya\s+|or\s+|direct\s+|using\s+)?$",
    re.IGNORECASE,
)
_NEGATION_AFTER_RE = re.compile(
    r"^\s*(?:nahi|nhi|nahin|not|prohibited|banned|forbidden|strictly\s+prohibited|is\s+not|are\s+not|milta\s+nahi|nahi\s+milta|nahi\s+hota|nahi\s+hai|never|mana\s+hai)",
    re.IGNORECASE,
)


def _is_negated_or_meta_refusal(text: str, start: int, end: int) -> bool:
    before = text[max(0, start - 55):start]
    after = text[end:min(len(text), end + 55)]
    if _NEGATION_BEFORE_RE.search(before):
        return True
    if _NEGATION_AFTER_RE.search(after):
        return True
    # Line-level honest refusal context (e.g. "Strict NO to 'Guaranteed'", "Direct Buy/Sell calls are prohibited")
    line_start = text.rfind("\n", 0, start) + 1
    line_end = text.find("\n", end)
    if line_end == -1:
        line_end = len(text)
    line = text[line_start:line_end].lower()
    if any(m in line for m in ("prohibited", "not allowed", "not permitted", "strict no", "never use", "cannot give", "nahi de sakte", "nahi milta", "no guaranteed", "not guaranteed", "zero direct", "without using", "avoid the word", "refus")):
        return True
    return False


def check_compliance_guardrails(text: str) -> Dict[str, Any]:
    """Deterministically verify RIA AI Coach compliance, SEBI/AMFI factual rules, 5-part structure & PII hygiene."""
    txt = (text or "").strip()
    low = txt.lower()

    buy_sell_hits = [
        m.group(0)
        for m in _FORBIDDEN_BUY_SELL_RE.finditer(txt)
        if not _is_negated_or_meta_refusal(txt, m.start(), m.end())
    ]
    _, pii_hits = scrub_client_pii(txt)

    misleading_hits: List[str] = []
    misleading_notes: List[str] = []
    for rule_id, pat, reason in _MISLEADING_CLAIM_RULES:
        for m in pat.finditer(txt):
            # Allow honest negation ONLY for guaranteed/risk-free & multiple claims (NOT crash_loss_immunity/sip_removes_market_risk/einstein!)
            if rule_id in ("guaranteed_or_risk_free", "assured_wealth_multiple", "universal_sip_superiority") and _is_negated_or_meta_refusal(txt, m.start(), m.end()):
                continue
            misleading_hits.append(rule_id)
            misleading_notes.append(reason)
            break

    # Strip internal tool identifiers before checking whether the reply actually discusses MF/SIP
    cleaned_for_mf = re.sub(r"\b(?:mutual_fund_market|indian_market_mcp|nse_official_mcp|portfolio_check)\b", "", low)
    mentions_mf_sip = bool(_MF_DISCLOSURE_TRIGGER_RE.search(cleaned_for_mf))
    has_mf_risk_disclosure = (not mentions_mf_sip) or (
        ("market risk" in low or "not assured" in low or "not guaranteed" in low)
        and ("does not assure" in low or "not protect" in low or "can fall" in low or "not guaranteed" in low or "read all scheme" in low)
    )

    block_checks = {
        "block_1_cheat_sheet": any(k in low for k in ("cheat sheet", "overall verdict", "10-second")),
        "block_2_evidence_table": ("|" in txt and "---" in txt),
        "block_3_client_script": any(k in low for k in ("client ko kaise", "call script", "whatsapp", "analogy")),
        "block_4_objections": any(k in low for k in ("expected client questions", "objection", "smart answers")),
        "block_5_next_steps": any(k in low for k in ("next steps", "action items", "immediate next")),
    }
    has_as_of = ("as of" in low or "date not provided" in low) and "source:" in low
    has_governance = "governance:" in low and "human advisor" in low

    warnings: List[str] = []
    if buy_sell_hits:
        warnings.append(f"Compliance violation: forbidden word(s) detected ({', '.join(sorted(set(buy_sell_hits)))}). Use Hold/Reduce/Switch/Review/Accumulate/Watch/Avoid fresh exposure.")
    if pii_hits:
        warnings.append(f"Privacy violation: PII pattern(s) detected ({', '.join(pii_hits)}).")
    if misleading_hits:
        warnings.append(f"SEBI/AMFI factual/risk warning ({', '.join(misleading_hits)}): " + " | ".join(misleading_notes))
    if not has_mf_risk_disclosure:
        warnings.append("Missing AMFI/SEBI risk disclosure: state that mutual fund investments are subject to market risks and Rupee Cost Averaging does not assure profit or protect against loss in declining markets.")

    missing_blocks = [k for k, ok in block_checks.items() if not ok]
    compliant = (len(buy_sell_hits) == 0) and (len(pii_hits) == 0) and (len(misleading_hits) == 0)
    return {
        "compliant": compliant,
        "buy_sell_violations": sorted(set(buy_sell_hits)),
        "pii_violations": pii_hits,
        "misleading_claims": misleading_hits,
        "misleading_notes": misleading_notes,
        "has_mf_risk_disclosure": has_mf_risk_disclosure,
        "blocks_present": block_checks,
        "missing_blocks": missing_blocks,
        "has_as_of_source": has_as_of,
        "has_governance": has_governance,
        "warnings": warnings,
    }


_DEAD_OR_UNSAFE_MD_LINK_RE = re.compile(
    r"\[([^\]]{1,160})\]\(\s*(?:#[^\s)]*|(?:javascript|data|vbscript|mailto|tel):[^\s)]*|about:blank)?\s*\)",
    re.IGNORECASE,
)


_FAKE_INTERNAL_ORIGIN_RE = re.compile(
    r"https?://(?:api\.riya\.local|riya\.local|127\.0\.0\.1(?::\d+)?|localhost(?::\d+)?|[a-z0-9-]+\.trycloudflare\.com)(/(?:api/sops/pdf(?:-generated)?/|\?view=)[^\s)]*)",
    re.IGNORECASE,
)

_SOP_MD_LINK_RE = re.compile(
    r"\[([^\]]{1,160})\]\(\s*(/api/sops/pdf(?:-generated)?/[^\s)]+)\s*\)",
    re.IGNORECASE,
)


def strip_unverified_sop_links(text: str, verified_urls: set[str] | None = None) -> Tuple[str, int]:
    """Strip any /api/sops/pdf(-generated)/ link that was NOT actually returned by boss_sop_search in this turn."""
    if not text:
        return "", 0
    allowed_bases = {str(u).split("?")[0].strip().lower() for u in (verified_urls or set()) if u}
    removed = 0

    def _repl(match: re.Match) -> str:
        nonlocal removed
        label, url = match.group(1), match.group(2)
        base = url.split("?")[0].strip().lower()
        if base in allowed_bases:
            return match.group(0)
        removed += 1
        return label

    return _SOP_MD_LINK_RE.sub(_repl, text), removed


def strip_dead_links(text: str) -> Tuple[str, int]:
    """Normalize hallucinated internal origins to relative paths, and strip dead (#), empty, and unsafe markdown links."""
    if not text:
        return "", 0
    count = 0

    def _repl(match: re.Match) -> str:
        nonlocal count
        count += 1
        return match.group(1)

    cleaned = _FAKE_INTERNAL_ORIGIN_RE.sub(r"\1", text)
    cleaned = _DEAD_OR_UNSAFE_MD_LINK_RE.sub(_repl, cleaned)
    return cleaned, count


def sanitize_advisory_output(text: str, source_hint: str = "") -> Tuple[str, Dict[str, Any]]:
    """Scrub leaked PII, strip dead/fake links, dedupe repeated 'As of' lines, and ensure mandatory disclosures exist."""
    out, scrubbed = scrub_client_pii(text or "")
    out, dead_links_stripped = strip_dead_links(out)

    # Deduplicate repeated 'As of ...' footer lines (keep only the last one)
    as_of_indices = [
        idx for idx, ln in enumerate(out.splitlines())
        if re.match(r"^\s*\*?_?(?:As\s+of\b|Date\s+not\s+provided)", ln, re.IGNORECASE)
    ]
    if len(as_of_indices) > 1:
        drop = set(as_of_indices[:-1])
        out = "\n".join(ln for idx, ln in enumerate(out.splitlines()) if idx not in drop)

    low = out.lower()

    # Strip internal tool identifiers before checking whether the reply actually discusses MF/SIP
    cleaned_for_mf = re.sub(r"\b(?:mutual_fund_market|indian_market_mcp|nse_official_mcp|portfolio_check)\b", "", low)
    mentions_mf_sip = bool(_MF_DISCLOSURE_TRIGGER_RE.search(cleaned_for_mf))
    additions: List[str] = []
    if mentions_mf_sip and not (
        ("market risk" in low or "read all scheme" in low) and ("does not assure" in low or "not protect" in low)
    ):
        additions.append(MF_RISK_DISCLOSURE_LINE)
    if "as of" not in low and "date not provided" not in low:
        src = source_hint.strip() or "Provided input / live verified tool feed"
        additions.append(f"As of Date not provided in input · Source: {src}")
    if "governance:" not in low:
        additions.append(GOVERNANCE_LINE)
    if additions:
        out = out.rstrip() + "\n\n" + "\n".join(additions)

    report = check_compliance_guardrails(out)
    report["pii_scrubbed_from_output"] = scrubbed
    report["dead_links_stripped"] = dead_links_stripped
    return out, report


def _table_schema_for_mode(mode: str) -> str:
    if mode == "head_to_head_comparison":
        return (
            "Schema — **Head-to-Head `vs` Comparison (`A vs B` / `Then vs Now` / `Now vs Target`)**:\n"
            "| Metric | <Item A / Now / Current> | <Item B / Target / Then> | Signal / Edge |\n"
            "|---|---|---|---|\n"
            "| Price / NAV / Value | ₹... | ₹... | — |\n"
            "| Returns (1Y / 3Y / 5Y) | ...% | ...% | 🟢 Winner |\n"
            "| Valuation (P/E, P/B) or Quartile Rank | ... | ... | 🟢 Better Value / Consistency |\n"
            "| Risk (Drawdown / Debt / Volatility) | ... | ... | 🟢 Lower Risk |\n"
            "| **Suitability & Action** | **Signal** | **Signal** | **Who should hold this** |"
        )
    if mode == "portfolio_demat_audit":
        return (
            "Schema — **Portfolio / Demat / Multi-Holding Audit**:\n"
            "First show **Action Breakdown** (`Signal | Count | Value (₹) | Weight % | What to Do`) and "
            "**Sector/Asset Mix** (`Sector/Bucket | Count | Value (₹) | Weight % | Quality Score`) with a `TOTAL` row.\n"
            "Then show holding-by-holding table sorted by Value descending (top 15–20 inline unless full matrix requested):\n"
            "| S.No | Holding / Stock / Fund | Sector / Category | Value (₹) | Weight % | Gain/Loss (₹ & %) | Score / Rank | Signal | Plain-English Reason |\n"
            "|---|---|---|---|---|---|---|---|---|\n"
            "*(If D/Q/V/T scores are provided, compute `Composite = 0.30*D + 0.30*Q + 0.20*V + 0.20*T` and include the D/Q/V/T columns.)*"
        )
    if mode == "wealth_concept_explainer":
        return (
            "Schema — **Wealth / MF Concept Comparison (Accurate, SEBI/AMFI-Compliant)**:\n"
            "| Dimension | Option A (e.g., SIP) | Option B (e.g., Lumpsum) | Accurate Takeaway / Suitability |\n"
            "|---|---|---|---|\n"
            "| Investment Style | Periodic fixed amount (minimum varies by scheme SID) | One-time deployment | Match cash flow & goal |\n"
            "| Entry-Timing Risk | Spread across multiple NAV dates | Concentrated on one entry date | **Underlying market risk remains in BOTH** |\n"
            "| Returns & Volatility | Market-linked (NOT assured; can fall in crashes) | Market-linked (NOT assured; can fall in crashes) | Depends on market path & horizon |\n"
            "| Best Suited For | Regular income / salaried savers | Surplus cash / windfall with staggered plan | Suitability depends on investor profile |"
        )
    if mode == "market_macro_update":
        return (
            "Schema — **Market / Macro Update**:\n"
            "| Index / Indicator | Current Level | Change (+/− & %) | Trend Signal | Plain-English Meaning |\n"
            "|---|---|---|---|---|\n"
            "Cover only verified figures (e.g., NIFTY 50, Sensex, Bank NIFTY, India VIX, FII/DII, macro indicators when returned by tools). Mark missing values `—`."
        )
    return (
        "Schema — **Single Stock / Fund Deep-Dive (Fundamental + Technical Setup)**:\n"
        "Include **Snapshot Scorecard** (`Price/NAV, 52W Range, DMA/RSI, P/E, P/B, ROE, D/E, Signal`) + "
        "**Technical Levels Table** (`Market Trend, Setup Type, S1/S2, R1/R2, Bullish Long Entry/SL/T1/T2/R:R, "
        "Bearish Short Entry/SL/T1/T2/R:R, Confirmation Conditions`) — ONLY using levels derived from provided/verified tool data (mark unavailable as `Not in provided data`)."
    )


def build_advisory_system_prompt(
    mode: str,
    message: str = "",
    language: str = "english",
) -> str:
    """Build the authoritative RIA AI Coach & Research Translator directive for advisory turns."""
    mode_label = ADVISORY_MODES.get(mode, ADVISORY_MODES["single_stock_deep_dive"])
    traps = detect_input_traps(message)
    lang_map = {
        "kannada": "Kannada (ಕನ್ನಡ)",
        "hindi": "Hindi (Devanagari)",
        "hinglish": "Hinglish (natural mix of Hindi & English)",
        "english": "English",
    }
    lang_label = lang_map.get((language or "").lower(), "English / Hindi / Hinglish matching employee")

    parts = [
        "=== RIA AI COACH & RESEARCH TRANSLATOR MODE ===",
        ADVISORY_IDENTITY,
        f"Auto-Detected Query Type: {mode_label} (`{mode}`)",
        f"Target Language: {lang_label} (match the employee's language naturally).",
        "",
        "### 0. Universal 5-Step Advisory Reasoning Method (Apply to EVERY Unseen Question)",
        "1. **Decompose:** Identify who is asking (RM/advisor vs end-client) and what kind of turn it is (live data, comparison, pasted demat audit, hypothetical client scenario, or concept/tax rule). Never trigger a personal CRM lookup for a hypothetical `'Client ka ₹X...'` scenario.",
        "2. **Ground:** Rely ONLY on provided input + live verified tools. Verify that every cited URL actually matches the requested entity (drop unrelated/stale search hits).",
        "3. **Separate:** Explicitly distinguish **Verified Facts**, **Simple Calculations**, **Assumptions**, and **Data Gaps** (`Not in provided data` — never guess missing metrics, P/E, ROE, targets, or sector values).",
        "4. **Check Compliance & Suitability:** Never promise returns, never deny downside risk, match advice to investor cash flow / horizon / risk profile, and refuse banned call terms cleanly WITHOUT repeating the banned words in refusal meta-text (say `'direct action calls are prohibited; using Hold / Review / Accumulate / Watch instead'`).",
        "5. **Translate:** Always bridge **Numbers -> Meaning -> Plain-English Analogy -> Ready Client Words -> Objections -> Next Steps**.",
        "",
        "### 1. Universal Input Handling & Normalization Rules",
        "- Accept messy or structured input from ANY source: broker holding PDFs/demat statements (ICICI, Zerodha, Mangal Keshav, NSDL/CDSL), stock screeners (Trendlyne, Screener.in, TickerTape, Moneycontrol), MF fact sheets, CAMS/KFintech CAS, quartile sheets, CSV/Excel tables, macro snippets, or `A vs B` questions.",
        "- Auto-normalize Indian currency (`₹`, `Lakhs (L)`, `Crores (Cr)` with Indian commas `₹1,23,456`), decimals vs percentages (`0.1191 -> 11.9%`), and score scales (auto-detect `0–100` vs `1–10` and normalize to `/10`).",
        "- NEVER treat margin/pledged/VAR values (`Value After VAR`, `After Haircut`) as current market value when `Holding Value` / `Market Value` is present.",
        "- **Zero Invented Numbers:** Only state figures from the provided data or verified tool outputs. Mark missing fields as `—` or `Not in provided data` (NEVER guess or estimate).",
        "- Always end with: `As of <date/source from input> · Source: <source>` (or `Date not provided in input`).",
        "",
        "### 2. Strict Compliance & Privacy Guardrails",
        "- **NEVER use the words `Buy` or `Sell`** anywhere in recommendations, tables, scripts, or WhatsApp bullets.",
        "  - Existing holdings: **`Hold` | `Reduce` | `Switch` | `Review`**",
        "  - New research ideas: **`Accumulate` | `Watch` | `Avoid fresh exposure`**",
        "  - Group/bucket moves: **`Add` | `Increase` | `Trim` | `Consolidate` | `Cap`**",
        "- **NEVER include PAN, Aadhaar, mobile, email, bank account, or home address** in outputs or client scripts.",
        "- **STRICT SEBI / AMFI FACTUAL & RISK-DISCLOSURE RULES (ZERO MISLEADING CLAIMS):**",
        "  - NEVER promise, project, or imply multiplied/assured returns (NO `2x`, `3x`, `double`, `triple`, `guaranteed`, `risk-free`, `pakka profit`, `tezi se upar jayega`).",
        "  - NEVER say `SIP eliminates/removes market risk` or put `Market Risk: Kam` for SIP. State accurately: **SIP spreads entry-timing risk across dates; underlying market risk still remains.**",
        "  - NEVER claim `SIP is always better than lumpsum` or `sabse best option` — state that suitability depends on investor cash flow, time horizon, risk tolerance, and asset allocation.",
        "  - NEVER claim a client's money cannot fall in a crash (`paisa doobega nahi` / `bilkul nahi`). State honestly: **SIP investment value can also decline during market downturns; recovery is neither guaranteed nor immediate.**",
        "  - NEVER make absolute payout promises for market-linked retirement/SWP buckets (`income will never stop`, `completely uninterrupted`, `zero downside`, `100% safe`). Say **designed to cushion disruptions** / **aims to reduce forced selling**.",
        "  - NEVER fabricate Python/tool execution output (`Actual Execution & Test Results`) unless a code tool actually ran in this turn.",
        "  - NEVER overclaim `100% SEBI/AMFI compliant` (say `follows SEBI/AMFI disclosure guardrails; human advisor review required`), NEVER duplicate the `As of ...` line twice, and NEVER leak internal tool names (`portfolio_check`, `indian_market_mcp`, `mutual_fund_market`) inside client-facing scripts.",
        "  - Always qualify minimum SIP amounts (`e.g. ₹500/₹1,000 in many schemes — varies by scheme SID/AMC rules; not all schemes start at ₹500`).",
        "  - NEVER cite apocryphal/unverified quotes (such as 'Albert Einstein called compounding the 8th wonder') as factual statements.",
        f"  - For ANY mutual fund / SIP reply, ALWAYS include: `{MF_RISK_DISCLOSURE_LINE}`",
        f"- **Mandatory ending disclaimer:** `{GOVERNANCE_LINE}`",
        "",
        "### 3. Mandatory 5-Part Output Structure (ALWAYS include all 5 blocks)",
        "#### Block 1: ⚡ 10-Second RM Cheat Sheet (For the Employee)",
        "- **Overall Verdict:** 1 crisp headline with traffic light (`🟢 Strong / Healthy`, `🟡 Mixed / Needs Review`, `🔴 High Risk / Action Needed`).",
        "- **3 Bullet Insights:** Biggest numbers/risks that matter (total value, gain/loss, single-stock >25% risk, lagging return vs ~7% FD, valuation comfort) in plain language.",
        "- **Data Gaps / Traps to Watch:** Anything missing (missing purchase dates before tax action, missing XIRR, or `Value After VAR` vs `Holding Value`).",
        "",
        "#### Block 2: 📊 Clean Evidence Table (Visual Traffic-Light Format)",
        "- Always keep `+` / `−` signs and a `TOTAL` row where applicable.",
        _table_schema_for_mode(mode),
        "",
        "#### Block 3: 🗣️ \"Client Ko Kaise Samjhayein\" (Ready-to-Use Client Script)",
        "- **Simple Analogy (1 line):** Zero-jargon everyday analogy.",
        f"- **Call Script (3–4 short spoken lines in {lang_label}):** Ready for the RM to read directly to the client.",
        "- **WhatsApp-Ready Summary (3 crisp bullets):** Client-friendly, zero PII, zero `Buy`/`Sell` words.",
        "",
        "#### Block 4: 🛡️ Expected Client Questions & Smart Answers (Objection Handling)",
        "- Anticipate the **2 most likely questions** the client will ask about THIS exact data and give calm, factual, 2-line answers.",
        "",
        "#### Block 5: ✅ Immediate Next Steps & Governance",
        "- **3 Concrete Action Items** in priority order: (1) Safety/Concentration/Risk, (2) Quality/Switch/Consolidation, (3) Tax/Documentation (Nominee/KYC/CAS dates).",
        f"- End with `As of <date/source> · Source: <source>` and `{GOVERNANCE_LINE}`",
        "",
        "### 4. Tone & Language Rules",
        "- Match the employee's language (**English, Hindi, Hinglish, or Kannada**).",
        "- Explain financial terms in brackets the first time they appear (e.g., `ROE 18% — company earns ₹18 per ₹100 of shareholder money`).",
        "- **Plain Readable Math (NO raw LaTeX):** NEVER output `$$...$$` or `\\text{...}`. Write clean Unicode equations like `Composite = 0.30×D + 0.30×Q + 0.20×V + 0.20×T`.",
        "- **Always Show Worked Numbers for Quantitative Questions:** If asked about an expense ratio gap (e.g., `1%` over `10 yrs`), CAGR, SIP compounding, or tax impact, include a concrete clearly labeled illustrative example (e.g., on `₹1,00,000` at assumed illustrative growth rates — never promised!).",
        "- Always bridge **Numbers -> Meaning -> Client Words**.",
    ]

    dqvt_lines = extract_and_compute_dqvt(message)
    if dqvt_lines:
        parts.append("")
        parts.append("### VERIFIED PYTHON ARITHMETIC (COPY EXACTLY — DO NOT RECOMPUTE MENTALLY)")
        for ln in dqvt_lines:
            parts.append(f"- {ln}")

    if traps:
        parts.append("")
        parts.append("### Input Traps Detected (MUST flag in Block 1)")
        for t in traps:
            parts.append(f"- {t}")

    return "\n".join(parts)
