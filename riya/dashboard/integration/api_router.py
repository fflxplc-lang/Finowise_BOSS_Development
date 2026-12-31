"""
dashboard/integration/api_router.py — Unified Multi-User FastAPI `/api/v1/*` + `/api/v1/ws` Router.

Enforces strict authentication (401), role-based v1_permissions (403),
X-CSRF-Token validation (403) on mutating HTTP requests, per-user data scoping,
and tenant-isolated WebSocket event delivery.
"""
from __future__ import annotations

import asyncio
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from dashboard.integration.session_adapter import get_integration_adapter
from security.admin_auth import get_admin_auth_service
from security.database import get_security_db
from security.rbac import Role
from security.routes import SESSION_COOKIE_NAME, get_authenticated_session

router = APIRouter(prefix="/api/v1", tags=["RIYA v1 API"])


def _compute_v1_permissions(role: str) -> Dict[str, bool]:
    if role == Role.ADMIN.value:
        return {"read": True, "chat": True, "terminal": True, "approve": True}
    if role == Role.SECURITY_ANALYST.value:
        return {"read": True, "chat": True, "terminal": False, "approve": False}
    return {"read": True, "chat": False, "terminal": False, "approve": False}


def require_v1_permission(perm_name: str, check_csrf: bool = False):
    def _dep(req: Request, session: Dict[str, Any] = Depends(get_authenticated_session)) -> Dict[str, Any]:
        # Server-to-server BOSS bridge sessions never get server shell/terminal access.
        if session.get("via_boss_bridge") and perm_name == "terminal":
            raise HTTPException(status_code=403, detail="Forbidden: server terminal is disabled for BOSS bridge sessions.")
        perms = _compute_v1_permissions(session.get("role", ""))
        if not perms.get(perm_name, False):
            raise HTTPException(
                status_code=403,
                detail=f"Forbidden: role '{session.get('role')}' lacks v1 permission '{perm_name}'.",
            )
        if check_csrf and not session.get("via_boss_bridge") and req.method not in ("GET", "HEAD", "OPTIONS"):
            supplied = req.headers.get("X-CSRF-Token", "").strip()
            expected = str(session.get("csrf_token", "") or "")
            if not expected or supplied != expected:
                raise HTTPException(status_code=403, detail="Forbidden: invalid or missing X-CSRF-Token.")
        return session

    return _dep


def _is_admin(session: Dict[str, Any]) -> bool:
    return session.get("role") == Role.ADMIN.value


# ── Request Schemas ───────────────────────────────────────────────────────────

class MemorySaveRequest(BaseModel):
    category: str = "notes"
    key: str
    value: str


class CredentialSaveRequest(BaseModel):
    provider: str
    key_name: str
    value: str


class McpConfigSaveRequest(BaseModel):
    server_name: str
    config: Dict[str, Any]
    enabled: bool = True


class ChatMessageRequest(BaseModel):
    message: str
    session_id: Optional[str] = None
    title: Optional[str] = None
    desktop: str = "RIYA-HOST"
    workspace: str = "workspace"
    checkout: str = "Current checkout"
    mode: str = "auto"
    attachments: Optional[list[Dict[str, Any]]] = None


class TerminalCreateRequest(BaseModel):
    working_dir: Optional[str] = None


class TerminalCommandRequest(BaseModel):
    command: str


class ApprovalDecisionRequest(BaseModel):
    decision: str
    reason: Optional[str] = ""


# ── Public Health & Auth Session ──────────────────────────────────────────────

@router.get("/health")
async def get_health():
    return get_integration_adapter().get_health()


@router.get("/auth/session")
async def get_auth_session(session: Dict[str, Any] = Depends(get_authenticated_session)):
    return {
        "authenticated": True,
        "user_id": session["user_id"],
        "username": session["username"],
        "role": session["role"],
        "csrf_token": session.get("csrf_token", ""),
        "expires_at": session["expires_at"],
        "v1_permissions": _compute_v1_permissions(session.get("role", "")),
    }


# ── System & Probes ───────────────────────────────────────────────────────────

@router.get("/system/status")
async def get_system_status(
    probe: bool = False,
    force: bool = False,
    _session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    return get_integration_adapter().get_system_status(probe=probe, force=force)


@router.get("/system/metrics")
async def get_system_metrics(_session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().get_system_metrics()


@router.get("/mcp/status")
async def get_mcp_status(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().probe_mcp(owner_user_id=session["user_id"])


@router.get("/browser/status")
async def get_browser_status(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().probe_browser(owner_user_id=session["user_id"])


@router.get("/files")
async def get_workspace_files(
    subpath: str = "",
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    if not _is_admin(session):
        raise HTTPException(status_code=403, detail="Forbidden: workspace file browsing is restricted to Admins.")
    try:
        return get_integration_adapter().list_files(subpath=subpath)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


# ── Per-User Encrypted API Credential Vault ───────────────────────────────────

@router.get("/credentials")
async def list_credentials(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return {
        "status": "LIVE",
        "credentials": get_security_db().list_user_credentials(session["user_id"]),
    }


@router.post("/credentials")
async def save_credential(
    body: CredentialSaveRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    if not body.provider.strip() or not body.key_name.strip() or not body.value.strip():
        raise HTTPException(status_code=400, detail="provider, key_name, and value are required.")
    get_security_db().set_user_credential(session["user_id"], body.provider, body.key_name, body.value)
    return {
        "status": "LIVE",
        "provider": body.provider.strip().lower(),
        "key_name": body.key_name.strip().lower(),
        "configured": True,
    }


@router.delete("/credentials/{provider}/{key_name}")
async def delete_credential(
    provider: str,
    key_name: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    deleted = get_security_db().delete_user_credential(session["user_id"], provider, key_name)
    return {"status": "LIVE", "deleted": deleted}


# ── Per-User MCP Server Configuration ─────────────────────────────────────────

@router.get("/mcp/configs")
async def list_mcp_configs(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return {
        "status": "LIVE",
        "configs": get_security_db().list_user_mcp_configs(session["user_id"]),
    }


@router.post("/mcp/configs")
async def save_mcp_config(
    body: McpConfigSaveRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    if not body.server_name.strip():
        raise HTTPException(status_code=400, detail="server_name is required.")
    get_security_db().set_user_mcp_config(
        session["user_id"], body.server_name, body.config, enabled=body.enabled
    )
    return {"status": "LIVE", "server_name": body.server_name.strip().lower(), "enabled": body.enabled}


@router.delete("/mcp/configs/{server_name}")
async def delete_mcp_config(
    server_name: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    deleted = get_security_db().delete_user_mcp_config(session["user_id"], server_name)
    return {"status": "LIVE", "deleted": deleted}


# ── Registries & Telemetry ────────────────────────────────────────────────────

@router.get("/agents")
async def get_agents(_session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().get_agents()


@router.get("/agents/{agent_id:path}/guidance")
async def get_agent_guidance(
    agent_id: str,
    _session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    info = get_integration_adapter().get_agent_guidance(agent_id)
    if not info:
        raise HTTPException(status_code=404, detail=f"Agent or guidance '{agent_id}' not found")
    return info


@router.get("/skills")
async def get_skills(
    category: Optional[str] = None,
    _session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    return get_integration_adapter().get_skills(category=category)


@router.get("/tools")
async def get_tools(_session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().get_tools()


@router.get("/plugins")
async def get_plugins(_session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().get_plugins()


@router.get("/integrations")
async def list_integrations(_session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().list_integrations()


@router.get("/tasks")
async def get_tasks(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    return get_integration_adapter().get_tasks(owner_user_id=session["user_id"], is_admin=_is_admin(session))


@router.get("/events")
async def get_events(
    limit: int = 80,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    return {
        "status": "LIVE",
        "events": get_integration_adapter().event_bus.recent(
            limit=limit, user_id=session["user_id"], role=session["role"]
        ),
    }


# ── Per-User Long-Term Memory CRUD ────────────────────────────────────────────

@router.get("/memory")
async def list_memory(
    category: Optional[str] = None,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    from memory.memory_manager import list_memory_entries
    entries = list_memory_entries(category=category, owner_user_id=session["user_id"])
    return {
        "status": "LIVE",
        "storage": "sqlite",
        "count": len(entries),
        "entries": entries,
    }


@router.post("/memory")
async def save_memory(
    body: MemorySaveRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("chat", check_csrf=True)),
):
    if not body.key.strip() or not body.value.strip():
        raise HTTPException(status_code=400, detail="Both 'key' and 'value' are required.")
    from memory.memory_manager import save_memory_entry
    entry = save_memory_entry(body.category, body.key, body.value, owner_user_id=session["user_id"])
    get_integration_adapter().event_bus.emit(
        "memory.updated",
        payload={"action": "save", "entry": entry},
        owner_user_id=session["user_id"],
    )
    return {"status": "LIVE", "message": f"Remembered {entry['category']}/{entry['key']}"}


@router.delete("/memory/{category}/{key}")
async def delete_memory(
    category: str,
    key: str,
    session: Dict[str, Any] = Depends(require_v1_permission("chat", check_csrf=True)),
):
    from memory.memory_manager import delete_memory_entry
    deleted = delete_memory_entry(category, key, owner_user_id=session["user_id"])
    get_integration_adapter().event_bus.emit(
        "memory.updated",
        payload={"action": "delete", "category": category, "key": key},
        owner_user_id=session["user_id"],
    )
    return {
        "status": "LIVE",
        "deleted": deleted,
        "message": f"Forgotten {category}/{key}" if deleted else f"Not found: {category}/{key}",
    }


# ── Chat Sessions & Messages ──────────────────────────────────────────────────

@router.get("/chat/sessions")
async def list_chat_sessions(session: Dict[str, Any] = Depends(require_v1_permission("chat"))):
    return get_integration_adapter().list_chat_sessions(
        session["username"], session["role"], user_id=session["user_id"]
    )


@router.get("/chat/sessions/{session_id}")
async def get_chat_session(
    session_id: str,
    session: Dict[str, Any] = Depends(require_v1_permission("chat")),
):
    try:
        detail = get_integration_adapter().get_chat_session(
            session_id, session["username"], session["role"], user_id=session["user_id"]
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    if not detail:
        raise HTTPException(status_code=404, detail="Chat session not found")
    return detail


@router.delete("/chat/sessions/{session_id}")
async def delete_chat_session(
    session_id: str,
    session: Dict[str, Any] = Depends(require_v1_permission("chat", check_csrf=True)),
):
    try:
        deleted = get_integration_adapter().delete_chat_session(
            session_id, session["username"], session["role"], user_id=session["user_id"]
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    return {"deleted": deleted}


@router.post("/chat/upload")
async def upload_chat_attachment(
    file: UploadFile = File(...),
    session: Dict[str, Any] = Depends(require_v1_permission("chat", check_csrf=True)),
):
    # Stream-read in chunks and reject before exhausting RAM (> 15 MB).
    max_bytes = 15 * 1024 * 1024
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(64 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail="Attachment exceeds 15 MB limit.")
        chunks.append(chunk)
    data = b"".join(chunks)
    try:
        saved = get_integration_adapter().save_chat_upload(
            filename=file.filename or "attachment",
            content=data,
            content_type=file.content_type or "",
            owner_user_id=session["user_id"],
            owner_username=session["username"],
        )
        return {"status": "LIVE", "attachment": saved}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/chat/uploads/{stored_name}")
async def get_chat_upload(
    stored_name: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    path = get_integration_adapter().resolve_chat_upload(
        stored_name, owner_user_id=session["user_id"], is_admin=_is_admin(session)
    )
    if not path:
        raise HTTPException(status_code=404, detail="Attachment not found")
    safe_inline_exts = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm", ".pdf"}
    headers = {"X-Content-Type-Options": "nosniff"}
    if path.suffix.lower() not in safe_inline_exts:
        headers["Content-Disposition"] = f'attachment; filename="{path.name}"'
    return FileResponse(path, headers=headers)


# ── Per-User Browser Artifacts (Screenshots / PDFs / Downloads for Website UI) ──

@router.get("/browser/artifacts")
async def list_browser_artifacts(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from core.mcp_client import get_playwright_user_dirs
    _, art_dir = get_playwright_user_dirs(int(session["user_id"]))
    root = art_dir.resolve()
    items = []
    allowed_exts = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".pdf", ".txt", ".csv", ".json"}
    try:
        for entry in sorted(root.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
            if entry.is_symlink() or not entry.is_file():
                continue
            if entry.suffix.lower() not in allowed_exts:
                continue
            res = entry.resolve()
            if not res.is_relative_to(root):
                continue
            st = res.stat()
            items.append({
                "filename": res.name,
                "size_bytes": st.st_size,
                "kind": "image" if res.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"} else "file",
                "url": f"/api/v1/browser/artifacts/{res.name}",
                "modified_at": st.st_mtime,
            })
    except OSError:
        pass
    return {"status": "LIVE", "artifacts": items[:100]}


@router.get("/browser/artifacts/{filename}")
async def get_browser_artifact(
    filename: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    from actions.playwright_mcp_tool import validate_browser_file_path
    from core.mcp_client import get_playwright_user_dirs
    ok_p, err_p, resolved = validate_browser_file_path(filename, int(session["user_id"]), must_exist=True)
    if not ok_p or resolved is None:
        raise HTTPException(status_code=403, detail=err_p or "Access denied")
    _, art_dir = get_playwright_user_dirs(int(session["user_id"]))
    if not resolved.resolve().is_relative_to(art_dir.resolve()):
        raise HTTPException(status_code=403, detail="Artifact must reside in caller's browser artifacts directory.")
    img_exts = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
    headers = {"X-Content-Type-Options": "nosniff"}
    if resolved.suffix.lower() not in img_exts:
        headers["Content-Disposition"] = f'attachment; filename="{resolved.name}"'
    return FileResponse(resolved, headers=headers)


# ── Local Device Agent API (Authenticated Per-User Device Binding) ─────────────

class DeviceRegisterRequest(BaseModel):
    device_name: str
    platform: str = "windows"
    capabilities: Optional[list[str]] = None


class DeviceDispatchRequest(BaseModel):
    action: str
    params: Optional[Dict[str, Any]] = None
    approved: bool = False
    nonce: Optional[str] = None


@router.get("/devices")
async def list_devices(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from core.device_agent import get_device_agent_manager
    mgr = get_device_agent_manager()
    devices = mgr.list_devices(int(session["user_id"]), is_admin=_is_admin(session))
    return {"status": "LIVE", "devices": devices}


@router.post("/devices/register")
async def register_device(
    body: DeviceRegisterRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.device_agent import get_device_agent_manager
    try:
        dev = get_device_agent_manager().register_device(
            owner_user_id=int(session["user_id"]),
            device_name=body.device_name,
            platform=body.platform,
            capabilities=body.capabilities,
        )
        return {"status": "LIVE", "device": dev}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/devices/{device_id}/revoke")
async def revoke_device(
    device_id: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.device_agent import get_device_agent_manager
    ok, msg = get_device_agent_manager().revoke_device(
        device_id=device_id,
        actor_user_id=int(session["user_id"]),
        is_admin=_is_admin(session),
    )
    if not ok:
        code = 403 if "Forbidden" in msg else 404
        raise HTTPException(status_code=code, detail=msg)
    return {"status": "LIVE", "revoked": True, "message": msg}


@router.post("/devices/{device_id}/rotate-token")
async def rotate_device_token(
    device_id: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.device_agent import get_device_agent_manager
    ok, payload = get_device_agent_manager().rotate_device_token(
        device_id=device_id,
        actor_user_id=int(session["user_id"]),
        is_admin=_is_admin(session),
    )
    if not ok:
        err = payload.get("error", "Rotation failed")
        code = 403 if "Forbidden" in err else (404 if "not found" in err.lower() else 400)
        raise HTTPException(status_code=code, detail=err)
    return {"status": "LIVE", **payload}


@router.post("/devices/{device_id}/dispatch")
async def dispatch_device_action(
    device_id: str,
    body: DeviceDispatchRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("chat", check_csrf=True)),
):
    from core.device_agent import get_device_agent_manager
    res = get_device_agent_manager().dispatch_device_action(
        owner_user_id=int(session["user_id"]),
        device_id=device_id,
        action=body.action,
        params=body.params,
        approved=body.approved,
        nonce=body.nonce,
        is_admin=_is_admin(session),
    )
    if not res["ok"]:
        status_map = {
            "FORBIDDEN": 403,
            "NOT_FOUND": 404,
            "REVOKED": 403,
            "BLOCKED": 403,
            "CAPABILITY_DENIED": 403,
            "APPROVAL_REQUIRED": 403,
            "REPLAY_BLOCKED": 409,
            "DEVICE_DISCONNECTED": 503,
            "INVALID_REQUEST": 400,
        }
        raise HTTPException(status_code=status_map.get(res["status"], 400), detail=res["error"])
    return res


@router.get("/runtime/dependencies")
async def get_runtime_dependencies(_session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from core.runtime_deps import check_runtime_dependencies
    return check_runtime_dependencies()


# ── Guardian: RIYA's own health monitor ──────────────────────────────────────

class GuardianRepairRequest(BaseModel):
    tool: str


@router.get("/guardian/status")
async def get_guardian_status(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from core.guardian import status
    return status(is_admin=_is_admin(session))


@router.post("/guardian/check")
async def run_guardian_check(session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True))):
    from core.guardian import check_tools, status
    await asyncio.to_thread(check_tools)
    return status(is_admin=_is_admin(session))


@router.post("/guardian/repair")
async def run_guardian_repair(
    body: GuardianRepairRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("approve", check_csrf=True)),
):
    """One-click repair for a BOSS admin: installs the fixed package for one known tool."""
    from core.guardian import repair
    if not _is_admin(session):
        raise HTTPException(status_code=403, detail="Only a BOSS admin can run a Guardian repair.")
    res = await asyncio.to_thread(repair, body.tool, True)
    if res.get("status", 200) != 200:
        raise HTTPException(status_code=int(res["status"]), detail=res.get("error") or "repair failed")
    return res


@router.get("/media/status")
async def get_media_status(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from actions.background_music import list_music_sessions
    from actions.youtube_video import get_video_session
    uid = int(session["user_id"])
    return {
        "status": "LIVE",
        "music_sessions": list_music_sessions(owner_user_id=uid, is_admin=_is_admin(session)),
        "video_session": get_video_session(owner_user_id=uid),
    }


@router.get("/portfolio/status")
async def get_portfolio_status(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    """Return honest personal portfolio connection & freshness status (never fabricates holdings)."""
    from actions.portfolio_intelligence import get_portfolio_snapshot
    snap = get_portfolio_snapshot(owner_user_id=int(session["user_id"]))
    return snap


# ── Opt-In Per-User Proactive Monitoring (Strictly Isolated) ───────────────────

class MonitorCreateRequest(BaseModel):
    topic: str
    kind: str = "research"


@router.get("/monitors")
async def list_user_monitors(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from core.intelligence.proactive_research import get_user_monitor_manager
    return {"status": "LIVE", "monitors": get_user_monitor_manager().list_monitors(int(session["user_id"]))}


@router.post("/monitors")
async def add_user_monitor(
    body: MonitorCreateRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.proactive_research import get_user_monitor_manager
    try:
        rec = get_user_monitor_manager().add_monitor(int(session["user_id"]), body.topic, kind=body.kind)
        return {"status": "LIVE", "monitor": rec}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/monitors/{slug}/pause")
async def pause_user_monitor(
    slug: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.proactive_research import get_user_monitor_manager
    rec = get_user_monitor_manager().set_status(int(session["user_id"]), slug, "paused")
    if not rec:
        raise HTTPException(status_code=404, detail="Monitor not found")
    return {"status": "LIVE", "monitor": rec}


@router.post("/monitors/{slug}/resume")
async def resume_user_monitor(
    slug: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.proactive_research import get_user_monitor_manager
    rec = get_user_monitor_manager().set_status(int(session["user_id"]), slug, "active")
    if not rec:
        raise HTTPException(status_code=404, detail="Monitor not found")
    return {"status": "LIVE", "monitor": rec}


@router.delete("/monitors/{slug}")
async def delete_user_monitor(
    slug: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.proactive_research import get_user_monitor_manager
    ok = get_user_monitor_manager().remove_monitor(int(session["user_id"]), slug)
    if not ok:
        raise HTTPException(status_code=404, detail="Monitor not found")
    return {"status": "LIVE", "deleted": True}


@router.post("/monitors/check")
async def check_user_monitors_now(
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.proactive_research import get_user_monitor_manager
    events = get_user_monitor_manager().check_user_monitors(int(session["user_id"]))
    return {"status": "LIVE", "changes_detected": len(events), "events": events}


@router.get("/monitors/events")
async def list_user_monitor_events(
    limit: int = 20,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    from core.intelligence.proactive_research import get_user_monitor_manager
    events = get_user_monitor_manager().get_monitor_events(int(session["user_id"]), limit=limit)
    return {"status": "LIVE", "events": events}


# ── Advanced Agent Capabilities: Status, Daily Report, 8-Type Memory & Goals ─

class TypedMemoryRequest(BaseModel):
    mem_type: str
    key: str
    value: str


class GoalCreateRequest(BaseModel):
    title: str
    priority: str = "normal"
    target_date: str = ""


class GoalUpdateRequest(BaseModel):
    progress: int
    status: Optional[str] = None


@router.get("/intelligence/status")
async def get_intelligence_status(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    uid = int(session["user_id"])
    from core.intelligence.agent_orchestrator import AgentOrchestrator
    from core.intelligence.context_and_memory import ContextAndMemoryEngine, MEMORY_TYPES
    from core.intelligence.proactive_research import get_user_monitor_manager

    adapter = get_integration_adapter()
    enriched = adapter.get_intelligence_status(owner_user_id=uid)
    orch = AgentOrchestrator()
    mem = ContextAndMemoryEngine()
    mon = get_user_monitor_manager()
    goals = mem.list_goals(owner_user_id=uid)
    monitors = mon.list_monitors(uid)
    return {
        **enriched,
        "status": "LIVE",
        "gateway": orch.describe_gateway(),
        "memory_types": list(MEMORY_TYPES),
        "memory_counts": enriched.get("memory_counts") or mem.get_memory_summary(owner_user_id=uid),
        "goals_summary": {
            "total": len(goals),
            "active": sum(1 for g in goals if g.get("status") == "active"),
            "completed": sum(1 for g in goals if g.get("status") == "completed"),
        },
        "monitors_summary": {
            "total": len(monitors),
            "active": sum(1 for m in monitors if m.get("status") == "active"),
        },
    }


@router.get("/intelligence/daily-report")
async def get_daily_intelligence_report(session: Dict[str, Any] = Depends(require_v1_permission("read"))):
    from core.intelligence.proactive_monitor import ProactiveMonitor
    return ProactiveMonitor().generate_daily_report(owner_user_id=int(session["user_id"]))


@router.get("/intelligence/memory")
async def get_typed_memory(
    mem_type: Optional[str] = None,
    query: str = "",
    limit: int = 10,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    from core.intelligence.context_and_memory import ContextAndMemoryEngine
    uid = int(session["user_id"])
    mem = ContextAndMemoryEngine()
    try:
        if mem_type:
            return {"status": "LIVE", "mem_type": mem_type, "entries": mem.recall_typed(mem_type, query=query, owner_user_id=uid, limit=limit)}
        return {"status": "LIVE", "memories": mem.recall_all_types(query=query, owner_user_id=uid, limit=limit)}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/intelligence/memory")
async def save_typed_memory(
    body: TypedMemoryRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.context_and_memory import ContextAndMemoryEngine
    try:
        saved = ContextAndMemoryEngine().record_memory(
            body.mem_type, body.key, body.value, owner_user_id=int(session["user_id"]),
        )
        return {"status": "LIVE", "entry": saved}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/goals")
async def list_user_goals(
    status: Optional[str] = None,
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    from core.intelligence.context_and_memory import ContextAndMemoryEngine
    return {"status": "LIVE", "goals": ContextAndMemoryEngine().list_goals(owner_user_id=int(session["user_id"]), status=status)}


@router.post("/goals")
async def create_user_goal(
    body: GoalCreateRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.context_and_memory import ContextAndMemoryEngine
    try:
        goal = ContextAndMemoryEngine().add_goal(
            body.title, owner_user_id=int(session["user_id"]),
            priority=body.priority, target_date=body.target_date,
        )
        return {"status": "LIVE", "goal": goal}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.patch("/goals/{slug}")
async def update_user_goal(
    slug: str,
    body: GoalUpdateRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.context_and_memory import ContextAndMemoryEngine
    try:
        goal = ContextAndMemoryEngine().update_goal_progress(
            slug, body.progress, owner_user_id=int(session["user_id"]), status=body.status,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not goal:
        raise HTTPException(status_code=404, detail="Goal not found")
    return {"status": "LIVE", "goal": goal}


@router.delete("/goals/{slug}")
async def delete_user_goal(
    slug: str,
    session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    from core.intelligence.context_and_memory import ContextAndMemoryEngine
    ok = ContextAndMemoryEngine().delete_goal(slug, owner_user_id=int(session["user_id"]))
    if not ok:
        raise HTTPException(status_code=404, detail="Goal not found")
    return {"status": "LIVE", "deleted": True}


@router.websocket("/devices/ws")
async def device_agent_ws(websocket: WebSocket):
    """Authenticated outbound WebSocket channel for authorized Local Device Agents."""
    from core.device_agent import get_device_agent_manager
    mgr = get_device_agent_manager()
    device_id = (websocket.headers.get("x-device-id") or websocket.query_params.get("device_id") or "").strip()
    device_token = (websocket.headers.get("x-device-token") or "").strip()
    await websocket.accept()
    if not device_token:
        try:
            auth_frame = await asyncio.wait_for(websocket.receive_json(), timeout=10.0)
            device_id = str(auth_frame.get("device_id") or device_id).strip()
            device_token = str(auth_frame.get("device_token") or "").strip()
        except Exception:
            await websocket.close(code=4001)
            return

    dev = mgr.authenticate_device(device_id, device_token)
    if not dev:
        await websocket.close(code=4001)
        return

    loop = asyncio.get_running_loop()

    def _send(payload: Dict[str, Any]) -> None:
        asyncio.run_coroutine_threadsafe(websocket.send_json(payload), loop)

    mgr.connect_device(dev["device_id"], dev["owner_user_id"], _send)
    try:
        await websocket.send_json({"type": "device.connected", "device_id": dev["device_id"], "status": "online"})
        while True:
            await asyncio.wait_for(websocket.receive_text(), timeout=45.0)
    except (WebSocketDisconnect, asyncio.TimeoutError, ConnectionResetError, OSError):
        pass
    finally:
        mgr.disconnect_device(dev["device_id"])


@router.post("/chat/messages")
async def send_chat_message(
    body: ChatMessageRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("chat", check_csrf=True)),
):
    if not body.message.strip() and not body.attachments:
        raise HTTPException(status_code=400, detail="Message or attachment is required")
    try:
        def _run_chat():
            from security.boss_bridge import reset_boss_context, set_boss_context
            bctx = session.get("boss_context")
            tok = set_boss_context(bctx) if bctx else None
            try:
                return get_integration_adapter().send_chat_message(
                    message=body.message.strip() or "(Attached file)",
                    username=session["username"],
                    role=session["role"],
                    session_id=body.session_id,
                    title=body.title,
                    desktop=body.desktop,
                    workspace=body.workspace,
                    checkout=body.checkout,
                    mode=body.mode,
                    attachments=body.attachments,
                    user_id=session["user_id"],
                )
            finally:
                if tok is not None:
                    reset_boss_context(tok)

        return await asyncio.to_thread(_run_chat)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))


# ── Contained Terminal ────────────────────────────────────────────────────────

@router.get("/terminal/sessions")
async def list_terminal_sessions(session: Dict[str, Any] = Depends(require_v1_permission("terminal"))):
    return get_integration_adapter().list_terminal_sessions(session["username"])


@router.post("/terminal/sessions")
async def create_terminal_session(
    body: TerminalCreateRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("terminal", check_csrf=True)),
):
    try:
        return get_integration_adapter().create_terminal_session(session["username"], body.working_dir)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))


@router.post("/terminal/sessions/{session_id}/commands")
async def run_terminal_command(
    session_id: str,
    body: TerminalCommandRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("terminal", check_csrf=True)),
):
    try:
        return get_integration_adapter().run_terminal_command(session_id, session["username"], body.command)
    except KeyError:
        raise HTTPException(status_code=404, detail="Terminal session not found")


# ── Approvals ─────────────────────────────────────────────────────────────────

@router.get("/approvals")
async def list_approvals(
    status: str = "pending",
    session: Dict[str, Any] = Depends(require_v1_permission("read")),
):
    return get_integration_adapter().list_approvals(
        status=status, owner_user_id=session["user_id"], is_admin=_is_admin(session)
    )


@router.post("/approvals/{request_id}/decide")
async def decide_approval(
    request_id: str,
    body: ApprovalDecisionRequest,
    session: Dict[str, Any] = Depends(require_v1_permission("approve", check_csrf=True)),
):
    try:
        return get_integration_adapter().decide_approval(
            request_id=request_id,
            username=session["username"],
            decision=body.decision,
            reason=body.reason or "",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# ── Authenticated & Tenant-Isolated EventBus WebSocket ────────────────────────

@router.websocket("/ws")
async def v1_websocket(websocket: WebSocket, token: str = ""):
    tok = (token or "").strip() or websocket.cookies.get(SESSION_COOKIE_NAME, "").strip()
    auth_service = get_admin_auth_service()
    session = auth_service.validate_session(tok)
    if not session:
        await websocket.close(code=4001)
        return

    adapter = get_integration_adapter()
    adapter.event_bus.bind_loop(asyncio.get_running_loop())
    await websocket.accept()
    adapter.event_bus.add_client(
        websocket,
        user_id=session["user_id"],
        username=session["username"],
        role=session["role"],
    )

    try:
        await websocket.send_json({
            "event_id": "evt_connected",
            "event_type": "connection.heartbeat",
            "timestamp": adapter.get_health()["timestamp"],
            "session_id": None,
            "task_id": None,
            "payload": {"status": "LIVE", "username": session["username"]},
        })
        while True:
            try:
                await asyncio.wait_for(websocket.receive_text(), timeout=25.0)
                # Revalidate session on client frames so revoked sessions drop promptly.
                if not auth_service.validate_session(tok):
                    await websocket.close(code=4001)
                    break
            except asyncio.TimeoutError:
                if not auth_service.validate_session(tok):
                    await websocket.close(code=4001)
                    break
                await websocket.send_json({
                    "event_id": "evt_hb",
                    "event_type": "connection.heartbeat",
                    "timestamp": adapter.get_health()["timestamp"],
                    "session_id": None,
                    "task_id": None,
                    "payload": {"status": "LIVE"},
                })
    except (WebSocketDisconnect, ConnectionResetError, OSError):
        pass
    finally:
        adapter.event_bus.remove_client(websocket)


class VoiceTtsRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=600)
    lang: str = Field(default="en-IN", max_length=20)
    voice: str = Field(default="kore", max_length=40)


_EDGE_VOICE_PRESETS = {
    "neerja_expr": "en-IN-NeerjaExpressiveNeural",
    "neerja": "en-IN-NeerjaNeural",
    "ava": "en-US-AvaNeural",
    "emma": "en-US-EmmaNeural",
    "aria": "en-US-AriaNeural",
    "swara": "hi-IN-SwaraNeural",
    "sapna": "kn-IN-SapnaNeural",
}

_TTS_VOICE_MAP = {
    "en-in": "en-IN-NeerjaExpressiveNeural",
    "hi-in": "hi-IN-SwaraNeural",
    "kn-in": "kn-IN-SapnaNeural",
    "en-us": "en-US-AvaNeural",
}


def _synth_gemini_kore_wav(text: str) -> bytes:
    import base64
    from core import gemini as cg
    from google import genai

    key = cg.api_key()
    if not key:
        raise RuntimeError("Gemini API key not configured")
    client = genai.Client(api_key=key, http_options={"api_version": "v1beta"})
    interaction = client.interactions.create(
        model="gemini-3.8-flash-tts",
        input=[{
            "type": "user_input",
            "content": [{
                "type": "text",
                "text": text,
                "annotations": [{"type": "speech_metadata", "style": "warm, calm, clear, and helpful"}],
            }],
        }],
        response_format={"type": "audio"},
        generation_config={"speech_config": [{"voice": "Kore"}]},
    )
    out = getattr(interaction, "output_audio", None)
    data = getattr(out, "data", None) if out is not None else None
    if not data:
        raise RuntimeError("Empty audio returned by Gemini TTS")
    return base64.b64decode(data)


@router.post("/voice/tts")
async def synthesize_voice_tts(
    body: VoiceTtsRequest,
    _session: Dict[str, Any] = Depends(require_v1_permission("read", check_csrf=True)),
):
    """Synthesize neural speech for Voice Mode HUD (Kore via Gemini TTS default + expressive Edge-TTS fallback)."""
    import base64
    import re as _re

    raw = str(body.text or "").strip()
    clean = _re.sub(r"```[\s\S]*?```", " ", raw)
    clean = _re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", clean)
    clean = _re.sub(r"https?://\S+", " ", clean)
    clean = _re.sub(r"[*_#`>|~•]+", " ", clean)
    clean = _re.sub(r"\s+", " ", clean).strip()[:500]
    if not clean:
        raise HTTPException(status_code=400, detail="No speakable text provided")

    req_voice = str(body.voice or "kore").strip().lower()
    fallback_from = None

    if req_voice == "kore":
        try:
            wav_bytes = await asyncio.to_thread(_synth_gemini_kore_wav, clean)
            if wav_bytes:
                return {
                    "ok": True,
                    "voice": "Kore (Gemini)",
                    "engine": "gemini-3.8-flash-tts",
                    "mime": "audio/wav",
                    "bytes": len(wav_bytes),
                    "audio_base64": base64.b64encode(wav_bytes).decode("ascii"),
                }
        except Exception as exc:
            fallback_from = f"kore ({str(exc)[:100]})"

    lang_key = str(body.lang or "en-IN").strip().lower()
    # Smart script auto-detection so Hindi / Kannada spoken replies always get a matching neural voice
    has_deva = any("\u0900" <= ch <= "\u097f" for ch in clean)
    has_kn = any("\u0c80" <= ch <= "\u0cff" for ch in clean)
    edge_voice = (
        ("kn-IN-SapnaNeural" if has_kn else None)
        or ("hi-IN-SwaraNeural" if has_deva else None)
        or _EDGE_VOICE_PRESETS.get(req_voice)
        or _TTS_VOICE_MAP.get(lang_key)
        or _TTS_VOICE_MAP.get(lang_key.split("-")[0] + "-in")
        or "en-IN-NeerjaExpressiveNeural"
    )
    try:
        import edge_tts
        buf = bytearray()
        comm = edge_tts.Communicate(clean, edge_voice)
        async for chunk in comm.stream():
            if chunk.get("type") == "audio":
                buf.extend(chunk["data"])
        if not buf:
            raise RuntimeError("Empty audio buffer returned by edge-tts")
        resp: Dict[str, Any] = {
            "ok": True,
            "voice": edge_voice,
            "engine": "edge-tts",
            "mime": "audio/mpeg",
            "bytes": len(buf),
            "audio_base64": base64.b64encode(bytes(buf)).decode("ascii"),
        }
        if fallback_from:
            resp["fallback_from"] = fallback_from
        return resp
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"TTS synthesis unavailable: {exc}")

