"""
actions/mutual_fund_market.py — Live Mutual Fund NAVs & Indian Stock Market Report for Boss.
Fetches real-time Mutual Fund NAVs (AMFI / mfapi.in) and Market Indices (Nifty 50, Sensex, Bank Nifty).
"""
import json
import urllib.request
from datetime import datetime

# Top Indian Mutual Funds (AMFI scheme codes on api.mfapi.in)
TOP_MUTUAL_FUNDS = [
    ("SBI Bluechip Fund (Direct Growth)", "119598"),
    ("HDFC Top 100 Fund (Direct Growth)", "119062"),
    ("ICICI Prudential Bluechip Fund", "120586"),
    ("Parag Parikh Flexi Cap Fund", "122639"),
    ("Nippon India Small Cap Fund", "118778"),
]

MARKET_SYMBOLS = [
    ("Nifty 50", "^NSEI"),
    ("BSE Sensex", "^BSESN"),
    ("Bank Nifty", "^NSEBANK"),
    ("India VIX", "^INDIAVIX"),
    ("Nifty IT", "^CNXIT"),
    ("Nifty Pharma", "^CNXPHARMA"),
    ("Nifty Auto", "^CNXAUTO"),
    ("Nifty FMCG", "^CNXFMCG"),
    ("Nifty Metal", "^CNXMETAL"),
]


def _fetch_json(url: str, timeout: float = 4.0) -> dict:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="ignore"))


def fetch_live_mutual_fund_report(query: str = "") -> str:
    """Fetches live Indian stock market indices and top mutual fund NAVs."""
    now_str = datetime.now().strftime("%d %b %Y, %I:%M %p IST")
    lines = [f"📊 LIVE MUTUAL FUND & MARKET REPORT ({now_str})"]
    lines.append("─" * 52)

    # 1. Fetch Market Indices concurrently (Yahoo Finance v8 chart API — fast <1.5s for 9 indices)
    from concurrent.futures import ThreadPoolExecutor

    def _fetch_one_index(item):
        label, sym = item
        try:
            url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.request.quote(sym)}?interval=1d&range=2d"
            data = _fetch_json(url, timeout=3.5)
            meta = data["chart"]["result"][0]["meta"]
            price = float(meta.get("regularMarketPrice", 0))
            prev = float(meta.get("chartPreviousClose") or meta.get("previousClose") or price)
            diff = price - prev
            pct = (diff / prev * 100.0) if prev else 0.0
            arrow = "🟢 ▲" if diff >= 0 else "🔴 ▼"
            return f"• {label}: {price:,.2f} ({arrow} {diff:+.2f} / {pct:+.2f}%)"
        except Exception:
            return None

    with ThreadPoolExecutor(max_workers=6) as ex:
        market_lines = [line for line in ex.map(_fetch_one_index, MARKET_SYMBOLS) if line]

    if market_lines:
        lines.append("📈 INDIAN MARKET INDICES (LIVE):")
        lines.extend(market_lines)
        lines.append("")

    # 2. Fetch Live Mutual Fund NAVs from api.mfapi.in (Official AMFI India data)
    mf_lines = []
    # Only query mfapi search when the text actually looks like a specific fund name,
    # NOT when Boss asked a general index/market question like "nifty 50 live" or "ajka market kyahe".
    q_low = (query or "").strip().lower()
    _generic_market_tokens = {
        "live", "market", "all", "report", "summary", "top", "today", "aaj", "ajka",
        "kya", "hai", "he", "kyahe", "batao", "show", "give", "me", "status", "update",
        "nifty", "nifty50", "50", "sensex", "bse", "nse", "bank", "banknifty", "stock",
        "share", "index", "indices", "indian", "india", "data", "price", "rate", "galat",
    }
    q_words = [w.strip(".,!?;:") for w in q_low.split() if w.strip(".,!?;:")]
    looks_like_specific_fund = (
        bool(q_words)
        and len(q_words) <= 6
        and any(w in q_low for w in ("fund", "bluechip", "midcap", "smallcap", "flexi", "elss", "sip", "nav", "axis", "sbi", "hdfc", "icici", "nippon", "parag", "mirae", "kotak", "quant", "tata", "uti"))
        and not all(w in _generic_market_tokens for w in q_words)
    )
    if looks_like_specific_fund:
        try:
            s_url = f"https://api.mfapi.in/mf/search?q={urllib.request.quote(query)}"
            s_res = _fetch_json(s_url, timeout=4.0)
            if isinstance(s_res, list) and s_res:
                for item in s_res[:3]:
                    code = item.get("schemeCode")
                    name = item.get("schemeName", f"Scheme {code}")
                    nav_data = _fetch_json(f"https://api.mfapi.in/mf/{code}/latest", timeout=3.5)
                    if nav_data.get("data"):
                        latest = nav_data["data"][0]
                        mf_lines.append(f"• {name[:48]}: NAV ₹{latest.get('nav')} (Date: {latest.get('date')})")
        except Exception:
            pass

    if not mf_lines:
        for name, code in TOP_MUTUAL_FUNDS:
            try:
                nav_data = _fetch_json(f"https://api.mfapi.in/mf/{code}/latest", timeout=3.0)
                if nav_data.get("data"):
                    latest = nav_data["data"][0]
                    mf_lines.append(f"• {name}: NAV ₹{latest.get('nav')} (as of {latest.get('date')})")
            except Exception:
                continue

    if mf_lines:
        lines.append("💼 LIVE MUTUAL FUND NAVs (AMFI / api.mfapi.in):")
        lines.extend(mf_lines)
    else:
        lines.append("• Mutual Fund NAV feed (api.mfapi.in) unavailable right now — no numbers invented.")

    if not market_lines:
        lines.append("• Yahoo Finance index feed unavailable right now — could not retrieve live Nifty/Sensex quotes.")

    lines.append(f"\nSource: Yahoo Finance v8 API & AMFI (api.mfapi.in) | Fetched: {now_str}")
    return "\n".join(lines)


def mutual_fund_market(parameters=None, player=None, session_memory=None, speak=None) -> str:
    params = parameters or {}
    query = (params.get("query") or params.get("scheme") or "live").strip()

    if player:
        player.write_log(f"[Market] Fetching live Mutual Fund & Market report: {query}")

    report = fetch_live_mutual_fund_report(query)

    if player and hasattr(player, "show_content"):
        try:
            player.show_content("LIVE MUTUAL FUND & MARKET REPORT", report)
        except Exception:
            pass

    return report


TOOL = {
    "name": "mutual_fund_market",
    "description": (
        "Fetches PUBLIC general Indian Mutual Fund NAVs (SBI, HDFC, ICICI, Parag Parikh, Nippon, or any searched fund) "
        "and PUBLIC stock market indices (Nifty 50, Sensex, Bank Nifty). "
        "NEVER use this tool to represent the user's personal portfolio, holdings, or SIPs — "
        "use `portfolio_check` for personal portfolio questions."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "query": {
                "type": "STRING",
                "description": "Optional fund name (e.g. 'SBI Bluechip', 'HDFC Midcap') or 'live' for full market report"
            }
        },
        "required": []
    },
    "handler": mutual_fund_market,
}
