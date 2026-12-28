"""
actions/portfolio_intelligence.py — Honest Personal Portfolio Intelligence & Routing.

CRITICAL DISTINCTION:
- Public market data (Nifty 50, Sensex, Bank Nifty, AMFI NAVs via `mutual_fund_market`
  or `indian_market_mcp`) is NOT personal portfolio data.
- This module checks ONLY authorized, user-owned portfolio providers.
- If no authorized portfolio source is connected or no verified holdings exist,
  RIYA MUST explicitly report that it does not have the user's portfolio data —
  NEVER substituting generic market indices or popular mutual funds!
- Never requests or stores broker passwords, OTPs, or PINs.
- Never places trades or modifies SIPs.
"""
from __future__ import annotations

import os
import threading
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

REQUIRED_NO_DATA_MESSAGE = (
    "I don't have your portfolio data yet. I can access general market information, "
    "but I cannot see your personal stocks, mutual funds or SIP holdings. "
    "Connect an authorized portfolio source or provide a portfolio statement if you want me to analyze it."
)

SHORT_CANNOT_CHECK_MESSAGE = (
    "I don't have your portfolio data. I cannot check all your personal holdings because "
    "no authorized portfolio data is available. I will not guess your investments."
)

# Canonical truthful statuses (for backend, chat, and UI)
STATUS_CONNECTED = "PORTFOLIO_CONNECTED"
STATUS_NOT_CONNECTED = "PORTFOLIO_NOT_CONNECTED"
STATUS_AUTH_REQUIRED = "AUTH_REQUIRED"
STATUS_DATA_RETRIEVED = "DATA_RETRIEVED"
STATUS_PARTIAL_DATA = "PARTIAL_DATA"
STATUS_NO_HOLDINGS = "NO_HOLDINGS_FOUND"
STATUS_STALE_DATA = "STALE_DATA"
STATUS_PROVIDER_UNAVAILABLE = "PROVIDER_UNAVAILABLE"
STATUS_PROVIDER_ERROR = "PROVIDER_ERROR"
STATUS_RATE_LIMITED = "RATE_LIMITED"
STATUS_USER_MISMATCH = "USER_MISMATCH"
STATUS_INVALID_RECORDS = "INVALID_RECORDS"

_DEFAULT_STALE_HOURS = 24.0

# Registry of REAL authorized portfolio providers (empty by default until a user connects one).
# Provider callable signature: (owner_user_id: int | None) -> dict
_PROVIDERS_LOCK = threading.RLock()
_PORTFOLIO_PROVIDERS: Dict[str, Callable[[Optional[int]], Dict[str, Any]]] = {}


def register_portfolio_provider(name: str, fetcher: Callable[[Optional[int]], Dict[str, Any]]) -> None:
    """Register an authorized personal portfolio provider (never mock/sample data in production)."""
    key = (name or "").strip().lower()
    if not key or not callable(fetcher):
        raise ValueError("Provider name and callable fetcher are required.")
    with _PROVIDERS_LOCK:
        _PORTFOLIO_PROVIDERS[key] = fetcher


def unregister_portfolio_provider(name: str) -> bool:
    with _PROVIDERS_LOCK:
        return _PORTFOLIO_PROVIDERS.pop((name or "").strip().lower(), None) is not None


def clear_portfolio_providers() -> None:
    """Clear registered providers (used in tests or explicit disconnect)."""
    with _PROVIDERS_LOCK:
        _PORTFOLIO_PROVIDERS.clear()


def get_portfolio_providers() -> List[str]:
    with _PROVIDERS_LOCK:
        return sorted(_PORTFOLIO_PROVIDERS.keys())


def _parse_iso_dt(raw: Any) -> Optional[datetime]:
    s = str(raw or "").strip()
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _is_stale(last_updated: Any, max_age_hours: float = _DEFAULT_STALE_HOURS) -> bool:
    dt = _parse_iso_dt(last_updated)
    if dt is None:
        return True
    age_s = (datetime.now(timezone.utc) - dt).total_seconds()
    return age_s > max(1.0, max_age_hours) * 3600.0


def _to_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool) or val == "":
        return None
    try:
        num = float(val)
        return num if num == num else None  # reject NaN
    except (TypeError, ValueError):
        return None


def analyze_portfolio_holdings(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize and calculate verified metrics ONLY from real input holdings.

    Never invents missing average price, NAV, units, or returns.
    """
    raw_stocks = payload.get("stocks") or []
    raw_mfs = payload.get("mutual_funds") or []
    raw_sips = payload.get("sips") or []
    missing_fields: List[str] = []
    invalid_count = 0

    stocks_out: List[Dict[str, Any]] = []
    mfs_out: List[Dict[str, Any]] = []
    sips_out: List[Dict[str, Any]] = []

    stocks_invested = 0.0
    stocks_current = 0.0
    stocks_invested_complete = True
    stocks_current_complete = True

    for item in raw_stocks:
        if not isinstance(item, dict) or not (item.get("symbol") or item.get("company")):
            invalid_count += 1
            continue
        qty = _to_float(item.get("quantity"))
        avg_p = _to_float(item.get("avg_price"))
        cur_p = _to_float(item.get("current_price"))
        if qty is None or qty < 0:
            invalid_count += 1
            continue
        inv = round(qty * avg_p, 2) if avg_p is not None else None
        cur = round(qty * cur_p, 2) if cur_p is not None else None
        if inv is None:
            stocks_invested_complete = False
            missing_fields.append(f"stock:{item.get('symbol') or item.get('company')}:avg_price")
        else:
            stocks_invested += inv
        if cur is None:
            stocks_current_complete = False
            missing_fields.append(f"stock:{item.get('symbol') or item.get('company')}:current_price")
        else:
            stocks_current += cur
        pnl = round(cur - inv, 2) if (cur is not None and inv is not None) else None
        pnl_pct = round((pnl / inv) * 100.0, 2) if (pnl is not None and inv and inv > 0) else None
        stocks_out.append({
            "company": str(item.get("company") or item.get("symbol") or ""),
            "symbol": str(item.get("symbol") or ""),
            "quantity": qty,
            "avg_price": avg_p,
            "current_price": cur_p,
            "invested_value": inv,
            "current_value": cur,
            "unrealized_pnl": pnl,
            "unrealized_pnl_pct": pnl_pct,
        })

    mf_invested = 0.0
    mf_current = 0.0
    mf_invested_complete = True
    mf_current_complete = True

    for item in raw_mfs:
        if not isinstance(item, dict) or not item.get("scheme_name"):
            invalid_count += 1
            continue
        units = _to_float(item.get("units"))
        nav = _to_float(item.get("nav"))
        inv = _to_float(item.get("invested_value"))
        if units is None or units < 0:
            invalid_count += 1
            continue
        cur = round(units * nav, 2) if nav is not None else None
        if inv is None:
            mf_invested_complete = False
            missing_fields.append(f"mf:{item.get('scheme_name')}:invested_value")
        else:
            mf_invested += inv
        if cur is None:
            mf_current_complete = False
            missing_fields.append(f"mf:{item.get('scheme_name')}:nav")
        else:
            mf_current += cur
        pnl = round(cur - inv, 2) if (cur is not None and inv is not None) else None
        pnl_pct = round((pnl / inv) * 100.0, 2) if (pnl is not None and inv and inv > 0) else None
        mfs_out.append({
            "scheme_name": str(item.get("scheme_name") or ""),
            "plan": str(item.get("plan") or "unknown"),
            "option": str(item.get("option") or "unknown"),
            "units": units,
            "nav": nav,
            "nav_date": str(item.get("nav_date") or ""),
            "invested_value": round(inv, 2) if inv is not None else None,
            "current_value": cur,
            "unrealized_pnl": pnl,
            "unrealized_pnl_pct": pnl_pct,
        })

    for item in raw_sips:
        if not isinstance(item, dict) or not item.get("fund_name"):
            invalid_count += 1
            continue
        amt = _to_float(item.get("amount"))
        if amt is None or amt < 0:
            invalid_count += 1
            continue
        sips_out.append({
            "fund_name": str(item.get("fund_name") or ""),
            "amount": round(amt, 2),
            "frequency": str(item.get("frequency") or "monthly"),
            "next_installment_date": str(item.get("next_installment_date") or ""),
            "status": str(item.get("status") or "unknown"),
        })

    has_any_valid = bool(stocks_out or mfs_out or sips_out)
    total_invested: Optional[float] = None
    total_current: Optional[float] = None
    if (stocks_out or mfs_out) and (not stocks_out or stocks_invested_complete) and (not mfs_out or mf_invested_complete):
        total_invested = round(stocks_invested + mf_invested, 2)
    if (stocks_out or mfs_out) and (not stocks_out or stocks_current_complete) and (not mfs_out or mf_current_complete):
        total_current = round(stocks_current + mf_current, 2)

    abs_pnl = round(total_current - total_invested, 2) if (total_current is not None and total_invested is not None) else None
    ret_pct = round((abs_pnl / total_invested) * 100.0, 2) if (abs_pnl is not None and total_invested and total_invested > 0) else None

    allocation: Dict[str, float] = {}
    if total_current and total_current > 0:
        if stocks_out and stocks_current_complete:
            allocation["stocks_pct"] = round((stocks_current / total_current) * 100.0, 2)
        if mfs_out and mf_current_complete:
            allocation["mutual_funds_pct"] = round((mf_current / total_current) * 100.0, 2)

    # Concentration warning (only when values are verified)
    concentration_warnings: List[str] = []
    if total_current and total_current > 0:
        for s in stocks_out:
            if s["current_value"] is not None and (s["current_value"] / total_current) >= 0.30:
                pct = round((s["current_value"] / total_current) * 100.0, 1)
                concentration_warnings.append(f"Stock '{s['symbol'] or s['company']}' is {pct}% of verified portfolio value.")
        for m in mfs_out:
            if m["current_value"] is not None and (m["current_value"] / total_current) >= 0.40:
                pct = round((m["current_value"] / total_current) * 100.0, 1)
                concentration_warnings.append(f"Mutual fund '{m['scheme_name']}' is {pct}% of verified portfolio value.")

    realized_pnl = _to_float(payload.get("realized_pnl"))

    return {
        "has_holdings": has_any_valid,
        "stocks": stocks_out,
        "mutual_funds": mfs_out,
        "sips": sips_out,
        "summary": {
            "total_invested_value": total_invested,
            "current_portfolio_value": total_current,
            "unrealized_pnl": abs_pnl,
            "unrealized_return_pct": ret_pct,
            "return_basis": "absolute_unrealized_pnl_over_invested" if ret_pct is not None else "unavailable_missing_inputs",
            "realized_pnl": round(realized_pnl, 2) if realized_pnl is not None else None,
            "asset_allocation": allocation,
            "concentration_warnings": concentration_warnings,
        },
        "missing_fields": missing_fields,
        "invalid_record_count": invalid_count,
    }


def get_portfolio_snapshot(
    owner_user_id: Optional[int],
    requested_owner_user_id: Optional[int] = None,
    stale_after_hours: float = _DEFAULT_STALE_HOURS,
) -> Dict[str, Any]:
    """Retrieve and verify personal portfolio status strictly for `owner_user_id`.

    Never falls back to public market data or another user's cached holdings.
    """
    is_multi = os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
    if requested_owner_user_id is not None and owner_user_id is not None and int(requested_owner_user_id) != int(owner_user_id):
        return {
            "status": STATUS_USER_MISMATCH,
            "connected": False,
            "is_live": False,
            "source": "none",
            "last_updated": None,
            "message": "Forbidden: requested portfolio ownership does not match your authenticated user identity.",
            "analysis": None,
        }
    if is_multi and owner_user_id is None:
        return {
            "status": STATUS_AUTH_REQUIRED,
            "connected": False,
            "is_live": False,
            "source": "none",
            "last_updated": None,
            "message": "Authentication is required to access personal portfolio data.",
            "analysis": None,
        }

    with _PROVIDERS_LOCK:
        providers = dict(_PORTFOLIO_PROVIDERS)

    if not providers:
        return {
            "status": STATUS_NOT_CONNECTED,
            "connected": False,
            "is_live": False,
            "source": "none",
            "last_updated": None,
            "available_market_sources": ["mutual_fund_market (AMFI/Yahoo)", "indian_market_mcp (NSE/AMFI/Yahoo/AV)"],
            "message": REQUIRED_NO_DATA_MESSAGE,
            "analysis": None,
        }

    last_err_status = STATUS_PROVIDER_UNAVAILABLE
    last_err_msg = ""

    for pname, fetcher in providers.items():
        try:
            raw = fetcher(owner_user_id)
        except PermissionError:
            last_err_status = STATUS_AUTH_REQUIRED
            last_err_msg = f"Portfolio provider '{pname}' requires authentication or re-authorization."
            continue
        except TimeoutError:
            last_err_status = STATUS_PROVIDER_UNAVAILABLE
            last_err_msg = f"Portfolio provider '{pname}' timed out."
            continue
        except Exception as exc:
            msg_low = str(exc).lower()
            if "429" in msg_low or "rate limit" in msg_low:
                last_err_status = STATUS_RATE_LIMITED
                last_err_msg = f"Portfolio provider '{pname}' rate-limited the request."
            elif "401" in msg_low or "403" in msg_low or "auth" in msg_low or "token" in msg_low:
                last_err_status = STATUS_AUTH_REQUIRED
                last_err_msg = f"Portfolio provider '{pname}' requires re-authentication."
            else:
                last_err_status = STATUS_PROVIDER_ERROR
                last_err_msg = f"Portfolio provider '{pname}' error: {type(exc).__name__}"
            continue

        if not isinstance(raw, dict):
            last_err_status = STATUS_INVALID_RECORDS
            last_err_msg = f"Portfolio provider '{pname}' returned an invalid payload."
            continue

        # Check explicit provider status flags
        p_status = str(raw.get("status") or "").strip().upper()
        if p_status in (STATUS_AUTH_REQUIRED, "DISCONNECTED", STATUS_NOT_CONNECTED, STATUS_RATE_LIMITED, STATUS_PROVIDER_UNAVAILABLE, STATUS_PROVIDER_ERROR):
            last_err_status = STATUS_NOT_CONNECTED if p_status == "DISCONNECTED" else p_status
            last_err_msg = str(raw.get("message") or f"Portfolio provider '{pname}' status: {p_status}.")
            continue

        # Strictly verify returned ownership matches caller
        returned_uid = raw.get("owner_user_id")
        if owner_user_id is not None and returned_uid is not None and int(returned_uid) != int(owner_user_id):
            return {
                "status": STATUS_USER_MISMATCH,
                "connected": False,
                "is_live": False,
                "source": pname,
                "last_updated": None,
                "message": "Security block: portfolio provider returned holdings for a different user identity.",
                "analysis": None,
            }

        source = str(raw.get("source") or pname)
        last_updated = raw.get("last_updated")
        stale = _is_stale(last_updated, max_age_hours=stale_after_hours)
        analysis = analyze_portfolio_holdings(raw)

        if not analysis["has_holdings"]:
            if analysis["invalid_record_count"] > 0:
                return {
                    "status": STATUS_INVALID_RECORDS,
                    "connected": True,
                    "is_live": False,
                    "source": source,
                    "last_updated": last_updated,
                    "message": (
                        f"Portfolio provider '{source}' returned only invalid/incomplete records "
                        f"({analysis['invalid_record_count']} skipped). No holdings were invented."
                    ),
                    "analysis": analysis,
                }
            return {
                "status": STATUS_NO_HOLDINGS,
                "connected": True,
                "is_live": not stale,
                "source": source,
                "last_updated": last_updated,
                "message": (
                    f"Your connected portfolio account ({source}) currently reports zero holdings "
                    f"(as of {last_updated or 'unknown timestamp'})."
                ),
                "analysis": analysis,
            }

        if stale:
            status = STATUS_STALE_DATA
            is_live = False
        elif analysis["missing_fields"] or analysis["invalid_record_count"] > 0:
            status = STATUS_PARTIAL_DATA
            is_live = True
        else:
            status = STATUS_DATA_RETRIEVED
            is_live = True

        return {
            "status": status,
            "connected": True,
            "is_live": is_live,
            "source": source,
            "last_updated": last_updated,
            "message": _format_portfolio_report(status, source, last_updated, analysis, is_live),
            "analysis": analysis,
        }

    return {
        "status": last_err_status,
        "connected": False,
        "is_live": False,
        "source": "none",
        "last_updated": None,
        "message": f"{last_err_msg or 'No authorized portfolio provider responded.'} {REQUIRED_NO_DATA_MESSAGE}".strip(),
        "analysis": None,
    }


def _fmt_inr(val: Optional[float]) -> str:
    return f"₹{val:,.2f}" if val is not None else "N/A (missing input)"


def _format_portfolio_report(
    status: str,
    source: str,
    last_updated: Any,
    analysis: Dict[str, Any],
    is_live: bool,
) -> str:
    lines = [
        f"[STATUS: {status}] Personal Portfolio Report ({'LIVE' if is_live else 'NOT LIVE'})",
        f"Source: {source} | Last Updated: {last_updated or 'unknown'}",
        "─" * 52,
    ]
    if status == STATUS_STALE_DATA:
        lines.append("⚠️ Notice: This portfolio snapshot is STALE (older than freshness threshold).")
    if status == STATUS_PARTIAL_DATA:
        lines.append(f"⚠️ Notice: PARTIAL DATA — missing fields: {', '.join(analysis['missing_fields'][:6])}.")

    if analysis["stocks"]:
        lines.append("\nSTOCKS:")
        for s in analysis["stocks"]:
            lines.append(
                f"• {s['company']} ({s['symbol']}): qty={s['quantity']} | avg={_fmt_inr(s['avg_price'])} | "
                f"LTP={_fmt_inr(s['current_price'])} | invested={_fmt_inr(s['invested_value'])} | "
                f"current={_fmt_inr(s['current_value'])} | unrealized P/L={_fmt_inr(s['unrealized_pnl'])}"
            )
    if analysis["mutual_funds"]:
        lines.append("\nMUTUAL FUNDS:")
        for m in analysis["mutual_funds"]:
            lines.append(
                f"• {m['scheme_name']} [{m['plan']} / {m['option']}]: units={m['units']} | "
                f"NAV={_fmt_inr(m['nav'])} ({m['nav_date'] or 'date N/A'}) | "
                f"invested={_fmt_inr(m['invested_value'])} | current={_fmt_inr(m['current_value'])} | "
                f"unrealized P/L={_fmt_inr(m['unrealized_pnl'])}"
            )
    if analysis["sips"]:
        lines.append("\nSIPs:")
        for sip in analysis["sips"]:
            lines.append(
                f"• {sip['fund_name']}: {_fmt_inr(sip['amount'])} ({sip['frequency']}) | "
                f"status={sip['status']} | next={sip['next_installment_date'] or 'N/A'}"
            )

    summ = analysis["summary"]
    lines.append("\nOVERALL SUMMARY:")
    lines.append(f"• Total Invested: {_fmt_inr(summ['total_invested_value'])}")
    lines.append(f"• Current Value: {_fmt_inr(summ['current_portfolio_value'])}")
    lines.append(f"• Unrealized P/L: {_fmt_inr(summ['unrealized_pnl'])}")
    if summ["unrealized_return_pct"] is not None:
        lines.append(f"• Return (%): {summ['unrealized_return_pct']:+.2f}% (basis: {summ['return_basis']})")
    if summ["realized_pnl"] is not None:
        lines.append(f"• Realized P/L: {_fmt_inr(summ['realized_pnl'])}")
    if summ["asset_allocation"]:
        lines.append(f"• Allocation: {summ['asset_allocation']}")
    for warn in summ["concentration_warnings"]:
        lines.append(f"• Risk Warning: {warn}")
    lines.append("\nNote: Read-only analysis only. No trades or SIP modifications are performed automatically.")
    return "\n".join(lines)


def portfolio_check(parameters: Optional[Dict[str, Any]] = None, player=None, session_memory=None, speak=None) -> str:
    params = parameters or {}
    # Strictly prefer verified server-side identity; never let tool args override ownership.
    raw_verified = params.get("_verified_owner_user_id")
    raw_supplied = params.get("owner_user_id")
    owner_uid = int(raw_verified) if raw_verified is not None else None
    req_uid = int(raw_supplied) if raw_supplied is not None else None
    snap = get_portfolio_snapshot(owner_user_id=owner_uid, requested_owner_user_id=req_uid)
    if player:
        try:
            player.write_log(f"[Portfolio] status={snap['status']} source={snap['source']}")
        except Exception:
            pass
    if snap["status"] == STATUS_NOT_CONNECTED and params.get("is_check_all"):
        return f"[STATUS: {STATUS_NOT_CONNECTED}] {SHORT_CANNOT_CHECK_MESSAGE}"
    return f"[STATUS: {snap['status']}] {snap['message']}" if not str(snap["message"]).startswith("[STATUS:") else str(snap["message"])


TOOL = {
    "name": "portfolio_check",
    "description": (
        "Checks the authenticated user's ACTUAL personal investment portfolio (stocks, mutual funds, SIPs) "
        "from connected authorized portfolio providers ONLY. NEVER returns public Nifty/Sensex/AMFI market "
        "data as personal holdings. If no portfolio source is connected, honestly reports that personal "
        "portfolio data is unavailable. Use `mutual_fund_market` or `indian_market_mcp` ONLY for general "
        "public market prices/indices/NAVs."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "query": {
                "type": "STRING",
                "description": "Optional focus area: all | stocks | mutual_funds | sips | advice",
            },
            "is_check_all": {
                "type": "BOOLEAN",
                "description": "True when user asked to check all holdings ('saari check karo').",
            },
        },
        "required": [],
    },
    "handler": portfolio_check,
}
