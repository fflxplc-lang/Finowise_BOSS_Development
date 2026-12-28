"""
security/routes.py — FastAPI Router for RIYA Multi-User Auth & Security Subsystem.
Enforces strict backend authentication (401), RBAC (403), CSRF protection,
per-IP rate limiting, HttpOnly session cookies, and tenant ownership scoping.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel

from security.admin_auth import get_admin_auth_service, get_auth_rate_limiter
from security.approval_center import get_approval_center
from security.database import get_security_db
from security.gmail_client import get_gmail_client
from security.gmail_monitor import get_gmail_monitor
from security.rbac import Permission, Role, get_role_permissions, has_permission

router = APIRouter(prefix="/api/security", tags=["Security Subsystem"])

SESSION_COOKIE_NAME = "security_token"


def _is_https_request(req: Request) -> bool:
    proto = req.headers.get("x-forwarded-proto", req.url.scheme).split(",")[0].strip().lower()
    return proto == "https"


def _set_session_cookie(response: Response, req: Request, token: str, max_age: int = 43200) -> None:
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=max_age,
        httponly=True,
        samesite="lax",
        secure=_is_https_request(req),
        path="/",
    )


def _clear_session_cookie(response: Response) -> None:
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", samesite="lax")


def _self_registration_enabled() -> bool:
    return os.environ.get("RIYA_ALLOW_SELF_REGISTRATION", "false").strip().lower() in ("1", "true", "yes")


# --- Request Models ---

class LoginStep1Request(BaseModel):
    username: str
    password: str


class LoginStep2Request(BaseModel):
    temp_token: str
    code: str


class RegisterRequest(BaseModel):
    username: str
    password: str


class CreateUserRequest(BaseModel):
    username: str
    password: str
    role: str = Role.VIEWER.value
    enable_2fa: bool = False


class UpdateRoleRequest(BaseModel):
    role: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


class Enable2FARequest(BaseModel):
    secret: str
    code: str


class ScanRequest(BaseModel):
    account_id: Optional[str] = None


class ApprovalReviewRequest(BaseModel):
    decision: str
    reason: Optional[str] = ""


class SettingUpdateRequest(BaseModel):
    key: str
    value: str
    category: Optional[str] = "general"


class ConnectAccountRequest(BaseModel):
    account_id: str
    account_email: str
    display_name: str
    access_token: str
    refresh_token: Optional[str] = None
    expires_in: Optional[int] = 3600


class SimulationRequest(BaseModel):
    account_id: str
    simulation_type: str


# --- Authentication & Authorization Dependencies ---

def get_client_ip(req: Request) -> str:
    trusted_proxy = os.environ.get("RIYA_TRUSTED_PROXY", "").strip().lower() in ("1", "true", "yes")
    if trusted_proxy:
        xff = req.headers.get("x-forwarded-for", "").strip()
        if xff:
            return xff.split(",")[0].strip()
    if req.client:
        return req.client.host
    return "127.0.0.1"


def _enforce_rate_limit(req: Request, bucket: str) -> None:
    ip = get_client_ip(req)
    ok, retry_after = get_auth_rate_limiter().allow(f"{bucket}:{ip}")
    if not ok:
        raise HTTPException(
            status_code=429,
            detail=f"Too many requests. Please wait {retry_after} seconds and try again.",
            headers={"Retry-After": str(retry_after)},
        )


def _extract_token(req: Request) -> tuple[str, bool]:
    """Return (token, came_from_cookie)."""
    auth_header = req.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        tok = auth_header[7:].strip()
        if tok:
            return tok, False
    if "X-Security-Token" in req.headers:
        tok = req.headers["X-Security-Token"].strip()
        if tok:
            return tok, False
    cookie_tok = req.cookies.get(SESSION_COOKIE_NAME, "").strip()
    if cookie_tok:
        return cookie_tok, True
    return "", False


def get_authenticated_session(req: Request) -> Dict[str, Any]:
    # Optional server-to-server HMAC assertion from BOSS (Finowise CRM) for Option C+ bridge.
    from security.boss_bridge import ASSERTION_HEADER, build_bridge_session, verify_boss_assertion
    boss_tok = req.headers.get(ASSERTION_HEADER, "").strip()
    if boss_tok:
        ok_b, claims, err_b = verify_boss_assertion(boss_tok)
        if not ok_b or not claims:
            raise HTTPException(status_code=401, detail=f"Invalid BOSS bridge assertion: {err_b}")
        session = build_bridge_session(claims)
        session["_from_cookie"] = False
        return session

    token, from_cookie = _extract_token(req)
    if not token:
        raise HTTPException(status_code=401, detail="Authentication required: No security token provided.")

    auth_service = get_admin_auth_service()
    session = auth_service.validate_session(token)
    if not session:
        raise HTTPException(status_code=401, detail="Authentication failed: Session expired or invalid.")

    # Track auth source so CSRF can be enforced unconditionally for cookie-authenticated mutations.
    session = dict(session)
    session["_from_cookie"] = from_cookie
    return session


def require_csrf(req: Request, session: Dict[str, Any] = Depends(get_authenticated_session)) -> Dict[str, Any]:
    """Require matching X-CSRF-Token on mutating requests (mandatory when cookie-authenticated)."""
    if req.method in ("POST", "PUT", "PATCH", "DELETE"):
        supplied = req.headers.get("X-CSRF-Token", "").strip()
        expected = str(session.get("csrf_token", "") or "")
        if session.get("_from_cookie") or supplied:
            if not supplied or not expected or supplied != expected:
                raise HTTPException(status_code=403, detail="Invalid or missing CSRF token.")
    return session


def require_permission(perm: Permission, check_csrf: bool = False):
    def _perm_checker(req: Request, session: Dict[str, Any] = Depends(get_authenticated_session)) -> Dict[str, Any]:
        if check_csrf and req.method in ("POST", "PUT", "PATCH", "DELETE"):
            supplied = req.headers.get("X-CSRF-Token", "").strip()
            expected = str(session.get("csrf_token", "") or "")
            if session.get("_from_cookie") or supplied:
                if not supplied or not expected or supplied != expected:
                    raise HTTPException(status_code=403, detail="Invalid or missing CSRF token.")
        role = session.get("role", "")
        if not has_permission(role, perm):
            raise HTTPException(
                status_code=403,
                detail=f"Forbidden: Role '{role}' lacks required permission '{perm.value}'."
            )
        return session
    return _perm_checker


def _is_admin(session: Dict[str, Any]) -> bool:
    return session.get("role") == Role.ADMIN.value


# --- Authentication Endpoints ---

@router.get("/auth/config")
async def auth_config():
    return {
        "self_registration_enabled": _self_registration_enabled(),
    }


@router.post("/auth/register")
async def register(req: Request, data: RegisterRequest):
    if not _self_registration_enabled():
        raise HTTPException(status_code=403, detail="Self-registration is disabled. Contact your administrator.")
    _enforce_rate_limit(req, "register")
    auth_service = get_admin_auth_service()
    res = auth_service.register_user(
        username=data.username,
        password=data.password,
        ip_address=get_client_ip(req),
        user_agent=req.headers.get("User-Agent", ""),
    )
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error", "Registration failed"))
    return res


@router.post("/auth/login-step1")
async def login_step1(req: Request, response: Response, data: LoginStep1Request):
    _enforce_rate_limit(req, "login_step1")
    ip = get_client_ip(req)
    ua = req.headers.get("User-Agent", "")
    auth_service = get_admin_auth_service()
    res = auth_service.login_step1(data.username, data.password, ip_address=ip, user_agent=ua)
    if not res.get("success"):
        err = res.get("error", "Login failed")
        code = 423 if "locked" in err.lower() else 401
        raise HTTPException(status_code=code, detail=err)
    if res.get("session_token"):
        timeout_s = max(300, int(get_security_db().get_setting("session_timeout_minutes", "720")) * 60)
        _set_session_cookie(response, req, res["session_token"], max_age=timeout_s)
    return res


@router.post("/auth/login-step2")
async def login_step2(req: Request, response: Response, data: LoginStep2Request):
    _enforce_rate_limit(req, "login_step2")
    ip = get_client_ip(req)
    ua = req.headers.get("User-Agent", "")
    auth_service = get_admin_auth_service()
    res = auth_service.login_step2_2fa(data.temp_token, data.code, ip_address=ip, user_agent=ua)
    if not res.get("success"):
        err = res.get("error", "2FA verification failed")
        code = 423 if "locked" in err.lower() else 401
        raise HTTPException(status_code=code, detail=err)
    if res.get("session_token"):
        timeout_s = max(300, int(get_security_db().get_setting("session_timeout_minutes", "720")) * 60)
        _set_session_cookie(response, req, res["session_token"], max_age=timeout_s)
    return res


@router.post("/auth/logout")
async def logout(req: Request, response: Response, session: Dict[str, Any] = Depends(require_csrf)):
    auth_service = get_admin_auth_service()
    uid = session.get("user_id")
    auth_service.logout(session["session_token"], ip_address=get_client_ip(req))
    _clear_session_cookie(response)
    # Clean up per-user Playwright MCP browser, legacy browser, music, and video sessions on logout.
    if uid is not None:
        for _cleanup_fn in (
            lambda u=int(uid): __import__("core.mcp_client", fromlist=["close_playwright_mcp_client"]).close_playwright_mcp_client(u),
            lambda u=int(uid): __import__("actions.browser_control", fromlist=["_registry"])._registry.close_user_sessions(u),
            lambda u=int(uid): __import__("actions.background_music", fromlist=["stop_user_music_sessions"]).stop_user_music_sessions(u),
            lambda u=int(uid): __import__("actions.youtube_video", fromlist=["stop_user_video_sessions"]).stop_user_video_sessions(u),
        ):
            try:
                _cleanup_fn()
            except Exception:
                pass
    return {"success": True, "message": "Logged out successfully"}


@router.get("/auth/me")
async def get_current_user_profile(session: Dict[str, Any] = Depends(get_authenticated_session)):
    return {
        "user_id": session["user_id"],
        "username": session["username"],
        "role": session["role"],
        "permissions": list(get_role_permissions(session["role"])),
        "expires_at": session["expires_at"],
    }


@router.post("/auth/change-password")
async def change_password(
    response: Response,
    data: ChangePasswordRequest,
    session: Dict[str, Any] = Depends(require_csrf),
):
    res = get_admin_auth_service().change_password(session["user_id"], data.current_password, data.new_password)
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error"))
    _clear_session_cookie(response)
    return res


@router.get("/auth/2fa/setup")
async def setup_2fa(session: Dict[str, Any] = Depends(get_authenticated_session)):
    setup = get_admin_auth_service().get_user_totp_setup(session["username"])
    if not setup:
        raise HTTPException(status_code=404, detail="User not found")
    return setup


@router.post("/auth/2fa/enable")
async def enable_2fa(data: Enable2FARequest, session: Dict[str, Any] = Depends(require_csrf)):
    res = get_admin_auth_service().enable_totp(session["user_id"], data.secret, data.code)
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error"))
    return res


@router.post("/auth/2fa/backup-codes")
async def regenerate_backup_codes(session: Dict[str, Any] = Depends(require_csrf)):
    return get_admin_auth_service().regenerate_backup_codes(session["user_id"])


# --- Admin User Management (MANAGE_USERS) ---

@router.get("/users")
async def list_users(session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_USERS))):
    return get_admin_auth_service().list_users()


@router.post("/users")
async def create_user(
    req: Request,
    data: CreateUserRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_USERS, check_csrf=True)),
):
    res = get_admin_auth_service().create_user(
        username=data.username,
        password=data.password,
        role=data.role,
        enable_2fa=data.enable_2fa,
        actor_username=session["username"],
        ip_address=get_client_ip(req),
        user_agent=req.headers.get("User-Agent", ""),
    )
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error"))
    return res


@router.patch("/users/{user_id}/role")
async def update_user_role(
    user_id: int,
    data: UpdateRoleRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_USERS, check_csrf=True)),
):
    res = get_admin_auth_service().update_user_role(user_id, data.role, session["username"])
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error"))
    return res


@router.post("/users/{user_id}/revoke-sessions")
async def revoke_user_sessions(
    user_id: int,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_USERS, check_csrf=True)),
):
    revoked = get_admin_auth_service().revoke_user_sessions(user_id)
    return {"success": True, "user_id": user_id, "revoked_sessions": revoked}


@router.delete("/users/{user_id}")
async def delete_user(
    user_id: int,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_USERS, check_csrf=True)),
):
    res = get_admin_auth_service().delete_user(user_id, session["user_id"], session["username"])
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error"))
    return res


# --- Overview & Monitoring ---

@router.get("/overview")
async def get_overview(session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_SECURITY_OVERVIEW))):
    monitor = get_gmail_monitor()
    return monitor.get_security_posture_summary()


# --- Security Alerts (Tenant-Scoped) ---

@router.get("/alerts")
async def get_alerts(
    unresolved_only: bool = False,
    limit: int = 50,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_ALERTS)),
):
    db = get_security_db()
    return db.get_alerts(
        limit=limit,
        unresolved_only=unresolved_only,
        owner_user_id=session["user_id"],
        is_admin=_is_admin(session),
    )


@router.post("/alerts/{alert_id}/resolve")
async def resolve_alert(
    alert_id: int,
    session: Dict[str, Any] = Depends(require_permission(Permission.RESOLVE_ALERTS, check_csrf=True)),
):
    db = get_security_db()
    ok = db.resolve_alert(alert_id, owner_user_id=session["user_id"], is_admin=_is_admin(session))
    if not ok:
        raise HTTPException(status_code=404, detail="Alert not found or access denied.")
    db.log_admin_activity(
        username=session["username"],
        action="resolve_alert",
        target=f"alert_{alert_id}",
        user_id=session["user_id"],
    )
    return {"success": True, "alert_id": alert_id, "resolved": True}


# --- Email Threats & Scans (Tenant-Scoped) ---

@router.get("/emails/scans")
async def get_email_scans(
    limit: int = 20,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_EMAIL_METRICS)),
):
    db = get_security_db()
    with db.get_connection() as conn:
        cur = conn.cursor()
        if _is_admin(session):
            cur.execute("SELECT * FROM email_scans ORDER BY id DESC LIMIT ?", (limit,))
        else:
            cur.execute("SELECT * FROM email_scans WHERE owner_user_id = ? ORDER BY id DESC LIMIT ?", (session["user_id"], limit))
        return [dict(r) for r in cur.fetchall()]


@router.get("/emails/threats")
async def get_email_threats(
    tier: Optional[str] = None,
    limit: int = 50,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_EMAIL_METRICS)),
):
    db = get_security_db()
    with db.get_connection() as conn:
        clauses = []
        params: List[Any] = []
        if tier:
            clauses.append("risk_tier = ?")
            params.append(tier)
        if not _is_admin(session):
            clauses.append("owner_user_id = ?")
            params.append(session["user_id"])
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(limit)
        rows = [dict(r) for r in conn.execute(f"SELECT * FROM threat_detections{where} ORDER BY id DESC LIMIT ?", params).fetchall()]
        if not has_permission(session["role"], Permission.VIEW_EMAIL_HEADERS):
            for r in rows:
                r.pop("headers_analysis_json", None)
        return rows


@router.get("/emails/threats/{threat_id}")
async def get_threat_detail(
    threat_id: int,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_EMAIL_HEADERS)),
):
    db = get_security_db()
    with db.get_connection() as conn:
        if _is_admin(session):
            row = conn.execute("SELECT * FROM threat_detections WHERE id = ?", (threat_id,)).fetchone()
        else:
            row = conn.execute(
                "SELECT * FROM threat_detections WHERE id = ? AND owner_user_id = ?",
                (threat_id, session["user_id"]),
            ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Threat detection not found")
        return dict(row)


@router.post("/emails/scan")
async def trigger_inbox_scan(
    req: Request,
    data: ScanRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.TRIGGER_INBOX_SCAN, check_csrf=True)),
):
    monitor = get_gmail_monitor()
    gmail = get_gmail_client()
    if data.account_id and not gmail.user_owns_account(data.account_id, session["user_id"], is_admin=_is_admin(session)):
        raise HTTPException(status_code=403, detail="Forbidden: cannot scan another user's connected account.")
    db = get_security_db()
    db.log_admin_activity(
        username=session["username"],
        action="manual_inbox_scan",
        target=data.account_id or "own_accounts",
        ip_address=get_client_ip(req),
        user_id=session["user_id"],
    )
    if data.account_id:
        return monitor.scan_account_inbox(data.account_id, scan_type="manual", owner_user_id=session["user_id"])
    return monitor.scan_all_accounts(owner_user_id=session["user_id"], is_admin=_is_admin(session))


@router.post("/emails/simulate")
async def simulate_phishing_email(
    data: SimulationRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.TRIGGER_PHISHING_SIM, check_csrf=True)),
):
    gmail = get_gmail_client()
    if not _is_admin(session) and not gmail.user_owns_account(data.account_id, session["user_id"], is_admin=False):
        raise HTTPException(status_code=403, detail="Forbidden: cannot simulate emails for another user's account.")
    sim_types = {
        "credential_harvesting": {
            "id": "sim_cred_001",
            "sender": "Security Team <security-alert@g00gle.com>",
            "recipient": "user@example.com",
            "subject": "CRITICAL: Urgent action required — verify your password within 24 hours",
            "snippet": "Unauthorized access attempt detected. Click here to login and reset your password.",
            "body": "Dear User,\nUnauthorized activity detected. Click here to login immediately:\nhttp://192.168.1.100/login",
            "headers": {"Authentication-Results": "spf=fail dkim=fail dmarc=fail", "Received-SPF": "fail"},
            "attachments": [],
            "links": ["http://192.168.1.100/login"],
            "is_known_contact": False,
        },
        "malicious_attachment": {
            "id": "sim_att_002",
            "sender": "Billing Department <billing@acme-vendor.com>",
            "recipient": "user@example.com",
            "subject": "Overdue Invoice Payment #88392",
            "snippet": "Please find attached the past-due invoice details.",
            "body": "Please find attached overdue invoice for immediate payment.",
            "headers": {"Authentication-Results": "spf=pass dkim=pass dmarc=pass", "Received-SPF": "pass"},
            "attachments": [{"filename": "invoice_88392.pdf.exe", "size": 45000}],
            "links": [],
            "is_known_contact": False,
        },
    }
    msg = sim_types.get(data.simulation_type, sim_types["credential_harvesting"])
    gmail.add_mock_message(data.account_id, msg)
    return {
        "success": True,
        "message": f"Simulated {data.simulation_type} email added to {data.account_id}.",
        "simulated_message": msg,
    }


# --- Connected Accounts (Tenant-Scoped) ---

@router.get("/accounts")
async def list_connected_accounts(session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_CONNECTED_ACCOUNTS))):
    gmail = get_gmail_client()
    return gmail.list_connected_accounts(owner_user_id=session["user_id"], is_admin=_is_admin(session))


@router.post("/accounts/connect")
async def connect_account(
    data: ConnectAccountRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_CONNECTED_ACCOUNTS, check_csrf=True)),
):
    gmail = get_gmail_client()
    try:
        res = gmail.register_connected_account(
            account_id=data.account_id,
            account_email=data.account_email,
            display_name=data.display_name,
            access_token=data.access_token,
            refresh_token=data.refresh_token,
            expires_in=data.expires_in or 3600,
            owner_user_id=session["user_id"],
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    db = get_security_db()
    db.log_admin_activity(
        username=session["username"],
        action="connect_gmail_account",
        target=data.account_email,
        user_id=session["user_id"],
    )
    return res


@router.delete("/accounts/{account_id}")
async def disconnect_account(
    account_id: str,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_CONNECTED_ACCOUNTS, check_csrf=True)),
):
    gmail = get_gmail_client()
    try:
        success = gmail.disconnect_account(
            account_id,
            owner_user_id=session["user_id"],
            is_admin=_is_admin(session),
            revoke_remote=True,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    db = get_security_db()
    db.log_admin_activity(
        username=session["username"],
        action="disconnect_gmail_account",
        target=account_id,
        user_id=session["user_id"],
    )
    return {"success": success, "account_id": account_id}


# --- Approval Center (Tenant-Scoped) ---

@router.get("/approvals")
async def list_approvals(
    status: Optional[str] = None,
    limit: int = 50,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_APPROVALS)),
):
    approvals = get_approval_center()
    return approvals.list_approvals(
        status=status,
        limit=limit,
        owner_user_id=session["user_id"],
        is_admin=_is_admin(session),
    )


@router.post("/approvals/{request_id}/review")
async def review_approval(
    request_id: str,
    data: ApprovalReviewRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.APPROVE_CRITICAL_ACTIONS, check_csrf=True)),
):
    approvals = get_approval_center()
    res = approvals.review_approval(
        request_id=request_id,
        reviewed_by=session["username"],
        decision=data.decision,
        reason=data.reason or "",
    )
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error"))
    return res


# --- Audit & Activity Logs (Tenant-Scoped for non-Admin) ---

@router.get("/logs/audit")
async def get_admin_audit_logs(
    limit: int = 100,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_AUDIT_LOGS)),
):
    db = get_security_db()
    with db.get_connection() as conn:
        if _is_admin(session):
            rows = conn.execute("SELECT * FROM admin_activity_logs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM admin_activity_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?",
                (session["user_id"], limit),
            ).fetchall()
        return [dict(r) for r in rows]


@router.get("/logs/auth")
async def get_auth_event_logs(
    limit: int = 100,
    session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_AUDIT_LOGS)),
):
    db = get_security_db()
    with db.get_connection() as conn:
        if _is_admin(session):
            rows = conn.execute("SELECT * FROM auth_events ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM auth_events WHERE LOWER(username) = LOWER(?) ORDER BY id DESC LIMIT ?",
                (session["username"], limit),
            ).fetchall()
        return [dict(r) for r in rows]


# --- Settings ---

@router.get("/settings")
async def get_security_settings(session: Dict[str, Any] = Depends(require_permission(Permission.VIEW_SECURITY_OVERVIEW))):
    db = get_security_db()
    return db.get_all_settings()


@router.post("/settings")
async def update_security_setting(
    data: SettingUpdateRequest,
    session: Dict[str, Any] = Depends(require_permission(Permission.MANAGE_SECURITY_SETTINGS, check_csrf=True)),
):
    db = get_security_db()
    db.set_setting(data.key, data.value, category=data.category or "general")
    db.log_admin_activity(
        username=session["username"],
        action="update_setting",
        target=data.key,
        details={"new_value": data.value},
        user_id=session["user_id"],
    )
    return {"success": True, "key": data.key, "value": data.value}
