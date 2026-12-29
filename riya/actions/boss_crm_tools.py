"""
actions/boss_crm_tools.py — Option C+ Direct Authorized BOSS Business Data Tools for RIYA.

Lets RIYA's Orchestrator retrieve structured, permission-scoped business data directly from
BOSS (`server.js` `/api/internal/ria/*`) WITHOUT copying the BOSS database and WITHOUT
depending on BOSS RIA chatbot responses. BOSS RIA (`ria_engine`) remains an optional
secondary specialist calculation tool.

All outbound callbacks carry a fresh, short-lived HMAC `X-RIYA-Boss-Assertion` bound to
the verified caller's BOSS identity (`security.boss_bridge.get_boss_context()`).
"""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from security.boss_bridge import ASSERTION_HEADER, get_boss_context, is_bridge_enabled, sign_boss_assertion

_FILLER_WORDS = frozenset({
    "show", "find", "search", "get", "list", "me", "my", "the", "a", "an", "for", "of",
    "in", "on", "to", "client", "clients", "profile", "profiles", "portfolio", "holdings",
    "holding", "asset", "allocation", "sop", "sops", "procedure", "company", "policy",
    "pending", "follow", "ups", "followup", "followups", "task", "tasks", "financial",
    "plan", "goals", "report", "reports", "summary", "business", "book", "sdc", "lms",
    "training", "course", "courses", "crm", "what", "is", "are", "all",
})


def _clean_query(raw: str) -> str:
    tokens = [t for t in re.findall(r"[a-zA-Z0-9]+", raw or "") if t.lower() not in _FILLER_WORDS]
    return " ".join(tokens).strip()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _structured(
    tool_name: str,
    domain: str,
    status: str,
    data: Any = None,
    source: str = "BOSS CRM (/api/internal/ria/*)",
    freshness: str = "live",
    limitations: str = "",
    error: str = "",
) -> str:
    payload: Dict[str, Any] = {
        "tool": tool_name,
        "domain": domain,
        "status": status,
        "data": data,
        "source": source,
        "retrieved_at": _now_iso(),
        "freshness": freshness,
    }
    if limitations:
        payload["limitations"] = limitations
    if error:
        payload["error"] = error
    return json.dumps(payload, default=str, ensure_ascii=False)


def _boss_request(
    method: str,
    path: str,
    query: Optional[Dict[str, Any]] = None,
    body: Optional[Dict[str, Any]] = None,
    extra_headers: Optional[Dict[str, str]] = None,
    timeout_s: float = 15.0,
) -> tuple[bool, int, Any, str]:
    ctx = get_boss_context()
    if not ctx:
        return False, 401, None, "No authenticated BOSS user context on this request."
    if not is_bridge_enabled():
        return False, 503, None, "BOSS bridge secret (RIYA_BOSS_BRIDGE_SECRET) is not configured."

    base = str(ctx["boss_base_url"]).rstrip("/")
    qs = ""
    if query:
        clean_q = {k: str(v) for k, v in query.items() if v is not None and str(v) != ""}
        if clean_q:
            qs = "?" + urllib.parse.urlencode(clean_q)
    url = f"{base}{path}{qs}"

    assertion = sign_boss_assertion({
        "boss_user_id": ctx["boss_user_id"],
        "member_id": ctx.get("member_id", ""),
        "email": ctx.get("email", ""),
        "name": ctx.get("name", ""),
        "crm_role": ctx.get("crm_role", ""),
        "boss_is_admin": bool(ctx.get("boss_is_admin")),
        "active": True,
    })
    headers = {
        ASSERTION_HEADER: assertion,
        "Accept": "application/json",
    }
    if extra_headers:
        headers.update(extra_headers)
    data_bytes = None
    if body is not None:
        data_bytes = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data_bytes, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return True, int(resp.status), json.loads(raw), ""
            except ValueError:
                return True, int(resp.status), raw, ""
    except urllib.error.HTTPError as exc:
        raw = ""
        try:
            raw = exc.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw)
        except Exception:
            parsed = {"error": raw[:300] or str(exc)}
        err_msg = parsed.get("error") if isinstance(parsed, dict) else str(parsed)
        return False, int(exc.code), parsed, str(err_msg or exc)
    except Exception as exc:
        return False, 503, None, f"BOSS internal API unreachable: {type(exc).__name__}: {exc}"


# ── Individual Structured Business Tool Implementations ───────────────────────

def boss_crm_search(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    q = _clean_query(str(p.get("query") or ""))
    client_id = str(p.get("client_id") or "").strip()
    ok, code, data, err = _boss_request(
        "GET", "/api/internal/ria/clients", query={"q": q, "client_id": client_id, "limit": p.get("limit", 20)}
    )
    if not ok:
        return _structured("boss_crm_search", "crm", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_crm_search", "crm", "OK", data=data,
        source="BOSS CRM (access.js scoped clients/notes/tasks)",
        limitations="Sensitive PII (PAN/Aadhaar/bank/full mobile/email) masked for AI safety.",
    )


def boss_portfolio(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    client_id = str(p.get("client_id") or "").strip()
    query = _clean_query(str(p.get("query") or ""))
    use_ria = bool(p.get("use_ria_analysis", False))
    ok, code, data, err = _boss_request(
        "GET",
        "/api/internal/ria/portfolio",
        query={"client_id": client_id, "q": query, "analyze": "1" if use_ria else "0"},
        timeout_s=30.0 if use_ria else 15.0,
    )
    if not ok:
        return _structured("boss_portfolio", "portfolio", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    if isinstance(data, dict) and data.get("status") == "NO_HOLDINGS_FOUND":
        return _structured(
            "boss_portfolio", "portfolio", "NO_HOLDINGS_FOUND", data=data,
            source="BOSS CRM (platformHoldings/transactions/assetRows)",
            limitations="Client has no verified holdings on record. General market data is NOT substituted.",
        )
    return _structured(
        "boss_portfolio", "portfolio", "OK", data=data,
        source="BOSS CRM direct records" + (" + optional ria_engine analysis" if use_ria else ""),
        limitations="Direct holdings are independent of ria_engine; optional ria_engine adds quartile/rebalance verdicts when running.",
    )


def boss_followups(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    ok, code, data, err = _boss_request(
        "GET", "/api/internal/ria/tasks/pending",
        query={"client_id": p.get("client_id", ""), "limit": p.get("limit", 25)},
    )
    if not ok:
        return _structured("boss_followups", "tasks", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured("boss_followups", "tasks", "OK", data=data, source="BOSS tasks (access.js scoped)")


def boss_financial_plan(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    client_id = str(p.get("client_id") or "").strip()
    run_engine = bool(p.get("run_engine", False))
    if run_engine and client_id:
        ok, code, data, err = _boss_request(
            "POST",
            "/api/internal/ria/financial-plan",
            body={
                "client_id": client_id,
                "monthly_expenses": p.get("monthly_expenses"),
                "goals": p.get("goals"),
            },
            timeout_s=60.0,
        )
        src = "BOSS clientGoals + optional ria_engine 14-section plan"
    else:
        ok, code, data, err = _boss_request(
            "GET", "/api/internal/ria/financial-plan", query={"client_id": client_id, "q": p.get("query", "")}
        )
        src = "BOSS clientGoals & profile (independent of ria_engine)"
    if not ok:
        return _structured("boss_financial_plan", "financial_planning", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured("boss_financial_plan", "financial_planning", "OK", data=data, source=src)


def boss_sop_search(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    q = _clean_query(str(p.get("query") or ""))
    ok, code, data, err = _boss_request(
        "GET", "/api/internal/ria/sops/search", query={"q": q, "limit": p.get("limit", 8)}
    )
    if not ok:
        return _structured("boss_sop_search", "sop_knowledge", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_sop_search", "sop_knowledge", "OK", data=data,
        source="BOSS sop-registry.json (219 indexed SOPs + branded PDF generator)",
        freshness="registry_metadata",
        limitations=(
            "All 219 entries now provide a real clickable `pdf_url` (`/api/sops/pdf/...` for the 8 official uploaded PDFs, "
            "or `/api/sops/pdf-generated/<id>.pdf` for the other 211 generated verbatim from sop-registry.json). "
            "Always state `approval_status` honestly (`official_pdf`, `curated_registry_only`, or `draft_verify_required`) "
            "and NEVER invent rules/steps not in the registry."
        ),
    )


def boss_reports(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    ok, code, data, err = _boss_request(
        "GET", "/api/internal/ria/reports",
        query={"include_book": "1" if p.get("include_book") else "0", "limit": p.get("limit", 20)},
        timeout_s=30.0 if p.get("include_book") else 15.0,
    )
    if not ok:
        return _structured("boss_reports", "reports", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_reports", "reports", "OK", data=data,
        source="BOSS book-aum.js + reviewReports (read-only)",
        limitations=(
            "Includes per-client breakdown (`clients_with_reports` and `clients_without_reports` with family head info), "
            "direct live `review_url` (`/?view=cms&id=...&drill=review`), and exported `.xlsx` download `report_url`. "
            "Read-only: RIYA cannot generate/save new .xlsx review reports server-side yet — direct Boss to click `review_url`."
        ),
    )


def boss_sdc_lookup(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    ok, code, data, err = _boss_request(
        "GET", "/api/internal/ria/sdc", query={"q": p.get("query", ""), "limit": p.get("limit", 15)}
    )
    if not ok:
        return _structured("boss_sdc_lookup", "sdc_lms", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured("boss_sdc_lookup", "sdc_lms", "OK", data=data, source="BOSS SDC/LMS (filtered courses & own progress)")


def boss_create_task(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    p = parameters or {}
    if not bool(p.get("_approved", False)):
        return _structured(
            "boss_create_task", "tasks", "APPROVAL_REQUIRED",
            error="Explicit user approval is required before creating a follow-up task in BOSS.",
        )
    title = str(p.get("title") or "").strip()
    due_date = str(p.get("due_date") or "").strip()
    if not title or not due_date:
        return _structured("boss_create_task", "tasks", "INVALID_REQUEST", error="title and due_date are required.")
    approval_id = str(p.get("_approval_id") or p.get("approval_id") or "approved")
    ok, code, data, err = _boss_request(
        "POST",
        "/api/internal/ria/actions/create-task",
        body={
            "title": title,
            "due_date": due_date,
            "client_id": p.get("client_id") or "",
            "notes": p.get("notes") or "",
            "priority": p.get("priority") or "Normal",
            "approval_id": approval_id,
        },
        extra_headers={"X-RIYA-Approval-Id": approval_id},
    )
    if not ok:
        return _structured("boss_create_task", "tasks", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured("boss_create_task", "tasks", "COMPLETED", data=data, source="BOSS tasks (approved write)")


def _normalize_family_members(p: Dict[str, Any]) -> list[Dict[str, str]]:
    raw_members = p.get("members") or p.get("member_ids") or []
    if isinstance(raw_members, str):
        raw_members = [m.strip() for m in raw_members.split(",") if m.strip()]
    if not isinstance(raw_members, list):
        return []
    out = []
    for item in raw_members:
        if isinstance(item, dict):
            cid = str(item.get("client_id") or item.get("id") or "").strip()
            rel = str(item.get("relationship") or p.get("relationship") or "").strip()
            if cid:
                out.append({"client_id": cid, "relationship": rel})
        else:
            cid = str(item or "").strip()
            if cid:
                out.append({"client_id": cid, "relationship": str(p.get("relationship") or "").strip()})
    return out


def boss_preview_family_mapping(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """Read-only Before/After Family Mapping preview (real trees, combined AUM, review report scope)."""
    p = parameters or {}
    operation = str(p.get("operation") or "link_members").strip().lower()
    members_norm = _normalize_family_members(p)
    head_id = str(p.get("family_head_id") or "").strip()
    if operation == "link_members" and (not head_id or not members_norm):
        return _structured(
            "boss_preview_family_mapping", "clients", "MISSING_INFO",
            error="Cannot preview yet: ask Boss to explicitly specify BOTH the target Family Head (name/ID) and the exact verified relationship. NEVER guess either one.",
        )
    if operation in ("link_members", "update_relationship"):
        missing_rel = [m["client_id"] for m in members_norm if not str(m.get("relationship") or "").strip()]
        if missing_rel:
            return _structured(
                "boss_preview_family_mapping", "clients", "MISSING_INFO",
                error=f"Cannot preview yet: missing explicit relationship for {', '.join(missing_rel)}. Ask Boss for the exact verified relationship — NEVER guess 'Brother', 'Spouse', etc.",
            )
    body: Dict[str, Any] = {
        "operation": operation,
        "family_head_id": head_id,
        "new_head_id": str(p.get("new_head_id") or "").strip(),
        "old_head_relationship": str(p.get("old_head_relationship") or "").strip(),
        "members": members_norm,
    }
    ok, code, data, err = _boss_request("POST", "/api/internal/ria/actions/preview-family-mapping", body=body)
    if not ok:
        return _structured("boss_preview_family_mapping", "clients", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_preview_family_mapping", "clients", "OK", data=data,
        source="BOSS clients + platformHoldings (read-only preview — zero DB changes; no documentary blood-relation proof is stored in CRM)",
        limitations="Show this exact Before/After tree, combined AUM, warnings, review-report members, and state honestly that relationship labels are manual tags confirmed by Boss (no documentary proof stored in CRM). Obtain explicit approval before calling boss_update_family_mapping.",
    )


def boss_update_family_mapping(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """Update BOSS CRM family mapping (link_members | unlink_member | change_head | update_relationship). STRICTLY approval-gated."""
    p = parameters or {}
    if not bool(p.get("_approved", False)):
        return _structured(
            "boss_update_family_mapping", "clients", "APPROVAL_REQUIRED",
            error="Explicit user approval is required before updating client family mapping in BOSS CRM.",
        )
    operation = str(p.get("operation") or "link_members").strip().lower()
    head_id = str(p.get("family_head_id") or "").strip()
    new_head_id = str(p.get("new_head_id") or "").strip()
    members_norm = _normalize_family_members(p)

    if operation == "link_members" and (not head_id or not members_norm):
        return _structured("boss_update_family_mapping", "clients", "INVALID_REQUEST",
                           error="link_members requires family_head_id and at least one member.")
    if operation in ("link_members", "update_relationship"):
        missing_rel = [m["client_id"] for m in members_norm if not str(m.get("relationship") or "").strip()]
        if missing_rel:
            return _structured(
                "boss_update_family_mapping", "clients", "INVALID_REQUEST",
                error=f"{operation} requires an explicit verified relationship for {', '.join(missing_rel)} — never guess or leave blank.",
            )
    if operation in ("unlink_member", "update_relationship") and not members_norm:
        return _structured("boss_update_family_mapping", "clients", "INVALID_REQUEST",
                           error=f"{operation} requires at least one member client ID.")
    if operation == "change_head" and not new_head_id:
        return _structured("boss_update_family_mapping", "clients", "INVALID_REQUEST",
                           error="change_head requires new_head_id.")

    approval_id = str(p.get("_approval_id") or p.get("approval_id") or "approved")
    ok, code, data, err = _boss_request(
        "POST",
        "/api/internal/ria/actions/update-family-mapping",
        body={
            "operation": operation,
            "family_head_id": head_id,
            "new_head_id": new_head_id,
            "old_head_relationship": str(p.get("old_head_relationship") or "").strip(),
            "members": members_norm,
            "approval_id": approval_id,
        },
        extra_headers={"X-RIYA-Approval-Id": approval_id},
    )
    if not ok:
        return _structured("boss_update_family_mapping", "clients", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured("boss_update_family_mapping", "clients", "COMPLETED", data=data, source="BOSS clients (approved family mapping write)")


def boss_attendance_status(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """Read-only check of the signed-in user's real HR attendance status for today in BOSS."""
    ok, code, data, err = _boss_request("GET", "/api/internal/ria/attendance/status")
    if not ok:
        return _structured("boss_attendance_status", "hrAttendance", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_attendance_status", "hrAttendance", "OK", data=data,
        source="BOSS hrAttendance (read-only live status)",
    )


def boss_attendance_punch(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """Approval-gated HR Attendance Punch In / Punch Out (enforces BOSS attendanceGuard + clock hours + leave checks)."""
    p = parameters or {}
    if not bool(p.get("_approved", False)):
        return _structured(
            "boss_attendance_punch", "hrAttendance", "APPROVAL_REQUIRED",
            error="Explicit user approval is required before recording an attendance punch in BOSS HR.",
        )
    action = str(p.get("action") or "").strip().lower()
    if action in ("in", "punch-in", "punch in", "checkin", "check_in", "clock_in"):
        action = "punch_in"
    elif action in ("out", "punch-out", "punch out", "checkout", "check_out", "clock_out"):
        action = "punch_out"
    if action not in ("punch_in", "punch_out"):
        return _structured(
            "boss_attendance_punch", "hrAttendance", "INVALID_REQUEST",
            error="Specify action='punch_in' or action='punch_out'.",
        )
    approval_id = str(p.get("_approval_id") or p.get("approval_id") or "approved")
    ok, code, data, err = _boss_request(
        "POST",
        "/api/internal/ria/actions/attendance-punch",
        body={"action": action, "approval_id": approval_id},
        extra_headers={"X-RIYA-Approval-Id": approval_id},
    )
    if not ok:
        return _structured("boss_attendance_punch", "hrAttendance", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_attendance_punch", "hrAttendance", "COMPLETED", data=data,
        source="BOSS hrAttendance (approval-gated, validated by attendanceGuard + attendanceRulesGuard; browser GPS not captured)",
    )


def boss_meeting_prep(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """One-call read-only Client Meeting Prep Briefing Card (AUM, SIP, holdings, family, tasks, KYC/mandate gaps)."""
    p = parameters or {}
    cid = str(p.get("client_id") or "").strip()
    q = str(p.get("query") or p.get("name") or "").strip()
    if not cid and not q:
        return _structured("boss_meeting_prep", "clients", "INVALID_REQUEST",
                           error="Provide client_id or client name (query) for the meeting briefing.")
    qs = f"client_id={urllib.parse.quote_plus(cid)}" if cid else f"q={urllib.parse.quote_plus(q)}"
    ok, code, data, err = _boss_request("GET", f"/api/internal/ria/client-briefing?{qs}")
    if not ok:
        return _structured("boss_meeting_prep", "clients", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_meeting_prep", "clients", "OK", data=data,
        source="BOSS CRM live records (read-only meeting prep briefing)",
    )


def boss_morning_digest(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """Read-only Daily Morning RM Digest (meetings, overdue/today tasks, mandate & KYC watchlists, attendance)."""
    ok, code, data, err = _boss_request("GET", "/api/internal/ria/morning-digest")
    if not ok:
        return _structured("boss_morning_digest", "clients", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_morning_digest", "clients", "OK", data=data,
        source="BOSS CRM live records (read-only morning RM digest)",
    )


def boss_book_summary(parameters: Dict[str, Any] | None = None, **_kw) -> str:
    """Read-only BOSS Dashboard LIVE AUM & LIVE SIP book totals with Product/Asset/Platform/Branch/RM/Source breakdowns."""
    ok, code, data, err = _boss_request("GET", "/api/internal/ria/book-summary")
    if not ok:
        return _structured("boss_book_summary", "clients", "ERROR" if code != 403 else "FORBIDDEN", error=err)
    return _structured(
        "boss_book_summary", "clients", "OK", data=data,
        source="BOSS Dashboard Live AUM & Live SIP (exact book-aum.js parity, role-scoped)",
    )


def register_boss_portfolio_provider() -> None:
    """Register BOSS CRM as an authorized personal portfolio provider in portfolio_intelligence."""
    try:
        from actions.portfolio_intelligence import register_portfolio_provider

        def _fetcher(_owner_user_id: Optional[int]) -> Dict[str, Any]:
            if not get_boss_context():
                return {"status": "PORTFOLIO_NOT_CONNECTED", "error": "No active BOSS context."}
            ok, _code, data, err = _boss_request("GET", "/api/internal/ria/portfolio")
            if not ok or not isinstance(data, dict):
                return {"status": "PROVIDER_ERROR", "error": err or "BOSS portfolio API failed."}
            return data

        register_portfolio_provider("boss_crm", _fetcher)
    except Exception:
        pass


# Primary ActionRegistry TOOL declaration (single entry; sub-actions also registered in ActionRegistry via helper)
TOOL = {
    "name": "boss_crm_search",
    "description": (
        "Search authorized BOSS CRM clients, profiles, relationships, notes, and recent activity. "
        "Returns structured JSON scoped to the signed-in user's permissions, including real clickable "
        "`links` (`profile_url`, `aum_url`, `sip_url`) and `family_members[].profile_url` for direct BOSS navigation. "
        "Show key summary facts directly inline and only link the real URLs returned."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "query": {"type": "STRING", "description": "Client name or search term."},
            "client_id": {"type": "STRING", "description": "Exact BOSS client ID if known."},
            "limit": {"type": "INTEGER", "description": "Max rows to return (default 20)."},
        },
    },
    "handler": boss_crm_search,
}

EXTRA_TOOLS = [
    {
        "name": "boss_portfolio",
        "description": (
            "Retrieve authorized BOSS client portfolio holdings, asset allocation, SIPs, and transactions "
            "directly from BOSS (independent of ria_engine). Set use_ria_analysis=true to optionally include "
            "ria_engine Hold/Reduce/Switch analytics. Never substitutes public market data for missing holdings."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "client_id": {"type": "STRING", "description": "BOSS client ID."},
                "query": {"type": "STRING", "description": "Client name if client_id is unknown."},
                "use_ria_analysis": {"type": "BOOLEAN", "description": "Optionally enrich with ria_engine analysis."},
            },
        },
        "handler": boss_portfolio,
    },
    {
        "name": "boss_followups",
        "description": "Retrieve authorized pending follow-up tasks from BOSS CRM, including real clickable `task_url` and `client_url` deep-links.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "client_id": {"type": "STRING", "description": "Optional BOSS client ID filter."},
                "limit": {"type": "INTEGER", "description": "Max tasks to return."},
            },
        },
        "handler": boss_followups,
    },
    {
        "name": "boss_financial_plan",
        "description": (
            "Retrieve authorized BOSS client financial goals and planning inputs directly from BOSS. "
            "Set run_engine=true to optionally compute the 14-section family financial plan via ria_engine."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "client_id": {"type": "STRING", "description": "BOSS client ID."},
                "query": {"type": "STRING", "description": "Client name if ID unknown."},
                "run_engine": {"type": "BOOLEAN", "description": "Run optional ria_engine 14-section plan."},
                "monthly_expenses": {"type": "NUMBER", "description": "Optional monthly expenses."},
            },
        },
        "handler": boss_financial_plan,
    },
    {
        "name": "boss_sop_search",
        "description": "Search BOSS's internal company SOPs and operational mind-map processes (219 indexed SOPs) with source docNo, date, steps, `pdf_available`, and verified `pdf_url` (only when the PDF actually exists on disk).",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "query": {"type": "STRING", "description": "SOP topic or keywords."},
                "limit": {"type": "INTEGER", "description": "Max SOP matches."},
            },
            "required": ["query"],
        },
        "handler": boss_sop_search,
    },
    {
        "name": "boss_reports",
        "description": (
            "Retrieve authorized BOSS book AUM summary and Client Review Reports with full per-client status "
            "(`clients_with_reports` and `clients_without_reports`, including family linkage), plus real clickable "
            "`review_url` (opens live Review Report directly in BOSS), `report_url` (downloads exported .xlsx), and `client_url`. "
            "Read-only: cannot generate/save new .xlsx review reports server-side."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "include_book": {"type": "BOOLEAN", "description": "Include optional ria_engine book report."},
                "limit": {"type": "INTEGER", "description": "Max report entries."},
            },
        },
        "handler": boss_reports,
    },
    {
        "name": "boss_sdc_lookup",
        "description": "Retrieve authorized BOSS Skill Development Center (SDC/LMS) courses, lessons, and own progress.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "query": {"type": "STRING", "description": "Course or training topic."},
                "limit": {"type": "INTEGER", "description": "Max items."},
            },
        },
        "handler": boss_sdc_lookup,
    },
    {
        "name": "boss_create_task",
        "description": "Create a follow-up task in BOSS CRM ONLY after explicit user approval.",
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "title": {"type": "STRING", "description": "Task title."},
                "due_date": {"type": "STRING", "description": "Due date (YYYY-MM-DD)."},
                "client_id": {"type": "STRING", "description": "Optional linked BOSS client ID."},
                "notes": {"type": "STRING", "description": "Optional task notes."},
                "priority": {"type": "STRING", "description": "Low | Normal | High."},
            },
            "required": ["title", "due_date"],
        },
        "handler": boss_create_task,
    },
    {
        "name": "boss_preview_family_mapping",
        "description": (
            "Read-only BEFORE/AFTER preview for BOSS CRM family mapping changes "
            "(link_members, unlink_member, change_head, update_relationship). "
            "Returns exact current vs proposed Family Tree, combined Family AUM, AUM delta, "
            "clients included in Family Review Report, and safety warnings. ALWAYS call this BEFORE boss_update_family_mapping."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "operation": {
                    "type": "STRING",
                    "description": "link_members | unlink_member | change_head | update_relationship",
                },
                "family_head_id": {"type": "STRING", "description": "Current Family Head client ID (required for link_members)."},
                "new_head_id": {"type": "STRING", "description": "New Family Head client ID (required for change_head)."},
                "old_head_relationship": {"type": "STRING", "description": "Optional relationship for former head after change_head."},
                "member_ids": {"type": "ARRAY", "items": {"type": "STRING"}, "description": "Member client IDs."},
                "relationship": {"type": "STRING", "description": "Optional single relationship when updating one member."},
                "members": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "client_id": {"type": "STRING"},
                            "relationship": {"type": "STRING"},
                        },
                    },
                    "description": "List of {client_id, relationship} objects.",
                },
            },
            "required": ["operation"],
        },
        "handler": boss_preview_family_mapping,
    },
    {
        "name": "boss_update_family_mapping",
        "description": (
            "Update family mapping between EXISTING authorized BOSS CRM client IDs. "
            "Supports 4 operations: link_members, unlink_member, change_head, update_relationship. "
            "Strictly requires explicit user approval via Permission Gate. ALWAYS run boss_preview_family_mapping FIRST "
            "and show Boss the Before/After preview, combined AUM, and review-report members before asking to approve."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "operation": {
                    "type": "STRING",
                    "description": "link_members | unlink_member | change_head | update_relationship (default: link_members)",
                },
                "family_head_id": {"type": "STRING", "description": "Current/target Family Head client ID."},
                "new_head_id": {"type": "STRING", "description": "New Family Head client ID (for change_head)."},
                "old_head_relationship": {"type": "STRING", "description": "Optional relationship for former head after change_head."},
                "member_ids": {
                    "type": "ARRAY",
                    "items": {"type": "STRING"},
                    "description": "Existing BOSS member client IDs.",
                },
                "relationship": {"type": "STRING", "description": "Optional relationship label (e.g. Spouse, Son, Daughter, Brother, Father, Mother, HUF)."},
                "members": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "client_id": {"type": "STRING"},
                            "relationship": {"type": "STRING"},
                        },
                    },
                    "description": "List of {client_id, relationship} objects.",
                },
            },
        },
        "handler": boss_update_family_mapping,
    },
    {
        "name": "boss_attendance_status",
        "description": "Check the signed-in employee's real HR attendance status for today in BOSS (punched in/out times, session count, HR link).",
        "parameters": {"type": "OBJECT", "properties": {}},
        "handler": boss_attendance_status,
    },
    {
        "name": "boss_attendance_punch",
        "description": (
            "Record a real HR Attendance Punch In or Punch Out in BOSS for the signed-in employee. "
            "Strictly requires explicit user approval via the Permission Gate and enforces ALL BOSS server rules "
            "(firm clock hours, approved leave check, write-once integrity). Browser GPS is not captured via chat. "
            "NEVER schedule unattended silent auto-punch-in/out — offer a daily 9:00 AM / 6:00 PM reminder instead."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "action": {
                    "type": "STRING",
                    "description": "punch_in | punch_out",
                },
            },
            "required": ["action"],
        },
        "handler": boss_attendance_punch,
    },
    {
        "name": "boss_meeting_prep",
        "description": (
            "Generate a complete 1-call Client Meeting Prep Briefing Card from live BOSS CRM data: "
            "profile, stage, KYC, mandate, live AUM, SIP, top holdings, family members & combined AUM, "
            "pending tasks, open compliance gaps, and verified deep links. Read-only."
        ),
        "parameters": {
            "type": "OBJECT",
            "properties": {
                "client_id": {"type": "STRING", "description": "BOSS Client ID (e.g. CMS-...)."},
                "query": {"type": "STRING", "description": "Client name if ID is unknown."},
            },
        },
        "handler": boss_meeting_prep,
    },
    {
        "name": "boss_morning_digest",
        "description": (
            "Daily Morning RM Digest from live BOSS CRM data: today's meetings, overdue & due-today follow-ups, "
            "mandate & KYC watchlists, and today's attendance status. Read-only."
        ),
        "parameters": {"type": "OBJECT", "properties": {}},
        "handler": boss_morning_digest,
    },
    {
        "name": "boss_book_summary",
        "description": (
            "BOSS Dashboard LIVE AUM and LIVE SIP book totals (EXACT parity with Dashboard Live AUM / Live SIP cards!), "
            "plus breakdowns by Product (Mutual Fund, PMS, Stocks, Bonds, AIF), Asset class, Platform (NJ, Finowise, Anand Rathi, etc.), "
            "Branch, RM, and Source. Call this FIRST whenever Boss asks 'Live SIP kitna hai?', 'amara/hamara live SIP', "
            "'total AUM kitna hai?', 'book SIP/AUM', or platform/product Dashboard breakdowns. Read-only & role-scoped."
        ),
        "parameters": {"type": "OBJECT", "properties": {}},
        "handler": boss_book_summary,
    },
]
