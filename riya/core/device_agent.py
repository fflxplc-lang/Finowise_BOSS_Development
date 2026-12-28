"""
core/device_agent.py — Secure Local Device Agent Registry & Dispatcher.

Establishes authenticated user-to-device binding for authorized local Windows
actions (System Control, File Explorer, Screenshot Viewer, Visible Browser,
Local Media).

SECURITY INVARIANTS:
- Every device has a unique `device_id`, `owner_user_id`, and high-entropy
  `device_token` stored ONLY as a SHA-256 hash (`device_token_hash`) in SQLite.
- User A can NEVER dispatch to, inspect, or revoke User B's device.
- Disconnected or revoked devices return honest errors — NEVER fall back to
  executing local actions on the central server!
- Replay protection via bounded TTL nonce cache.
- Unrestricted shell, arbitrary Python exec, and unapproved sensitive actions
  are blocked unconditionally.
- All events are audited via `core.audit_logger.log_event` (secret-redacted).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from core.audit_logger import log_event

# Allowed capability & action surface for remote device agents.
# Unrestricted shell / exec / arbitrary code execution are NEVER permitted.
ALLOWED_DEVICE_ACTIONS = frozenset({
    "media.play",
    "media.pause",
    "media.resume",
    "media.stop",
    "media.volume",
    "media.status",
    "video.play",
    "video.pause",
    "video.resume",
    "video.stop",
    "video.status",
    "screenshot.open",
    "screenshot.folder",
    "browser.open_visible",
    "system.volume",
    "system.brightness",
    "system.lock_screen",
    "system.sleep_display",
    "system.open_app",
    "system.status",
})

# Sensitive actions that always require explicit approval before dispatch.
APPROVAL_REQUIRED_ACTIONS = frozenset({
    "system.lock_screen",
    "system.sleep_display",
    "system.open_app",
    "system.brightness",
})

# Explicitly forbidden action names (defense in depth).
FORBIDDEN_DEVICE_ACTIONS = frozenset({
    "shell",
    "exec",
    "eval",
    "python",
    "run_code",
    "powershell",
    "cmd",
    "self_modify",
    "registry_write",
    "format_disk",
    "delete_system",
})

_NONCE_TTL_S = 300.0
_MAX_NONCES = 4096


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _is_action_forbidden(action: str) -> bool:
    low = (action or "").strip().lower()
    if low in FORBIDDEN_DEVICE_ACTIONS:
        return True
    return any(tok in low for tok in ("shell", "exec", "eval", "powershell", "self_modify", "cmd."))


class DeviceAgentManager:
    """Thread-safe registry managing per-user authorized devices and live agent connections."""

    def __init__(self, db_getter=None):
        self._db_getter = db_getter
        self._lock = threading.RLock()
        # Live connected device send callbacks: device_id -> {"owner_user_id": int, "send": callable, "connected_at": float}
        self._connections: Dict[str, Dict[str, Any]] = {}
        # Replay protection: nonce -> expires_monotonic
        self._seen_nonces: Dict[str, float] = {}

    def _get_db(self):
        if self._db_getter is not None:
            return self._db_getter()
        from security.database import get_security_db
        return get_security_db()

    def register_device(
        self,
        owner_user_id: int,
        device_name: str,
        platform: str = "windows",
        capabilities: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Register a new local device bound to `owner_user_id`. Returns one-time `device_token`."""
        name = (device_name or "").strip()[:80]
        if not name:
            raise ValueError("device_name is required.")
        plat = (platform or "windows").strip().lower()[:24]
        if plat not in ("windows", "macos", "linux", "web"):
            raise ValueError("Unsupported device platform.")

        # Keep only recognized safe capabilities.
        req_caps = capabilities if capabilities is not None else sorted(ALLOWED_DEVICE_ACTIONS)
        safe_caps = sorted({str(c).strip().lower() for c in req_caps if str(c).strip().lower() in ALLOWED_DEVICE_ACTIONS})

        device_id = f"dev_{uuid.uuid4().hex[:16]}"
        raw_token = secrets.token_urlsafe(32)
        token_hash = _hash_token(raw_token)
        now = _utc_iso()

        with self._get_db().get_connection() as conn:
            conn.execute(
                """
                INSERT INTO user_devices (
                    device_id, owner_user_id, device_name, platform,
                    device_token_hash, capabilities_json, status, revoked, last_seen_at, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'offline', 0, NULL, ?)
                """,
                (device_id, int(owner_user_id), name, plat, token_hash, json.dumps(safe_caps), now),
            )
            conn.commit()

        log_event(
            "device_agent.register",
            owner_user_id=int(owner_user_id),
            device_id=device_id,
            platform=plat,
            capabilities_count=len(safe_caps),
        )
        return {
            "device_id": device_id,
            "owner_user_id": int(owner_user_id),
            "device_name": name,
            "platform": plat,
            "capabilities": safe_caps,
            "status": "offline",
            "revoked": False,
            "created_at": now,
            # One-time secret returned ONLY at registration (never stored in plaintext).
            "device_token": raw_token,
        }

    def authenticate_device(self, device_id: str, device_token: str) -> Optional[Dict[str, Any]]:
        """Validate device credentials in constant time. Rejects unknown or revoked devices."""
        did = (device_id or "").strip()
        tok = (device_token or "").strip()
        if not did or not tok:
            return None
        supplied_hash = _hash_token(tok)
        with self._get_db().get_connection() as conn:
            row = conn.execute(
                "SELECT * FROM user_devices WHERE device_id = ?",
                (did,),
            ).fetchone()
        if not row:
            return None
        rec = dict(row)
        if int(rec.get("revoked") or 0) == 1:
            return None
        if not hmac.compare_digest(str(rec.get("device_token_hash") or ""), supplied_hash):
            log_event("device_agent.auth_failed", device_id=did, reason="bad_token")
            return None
        try:
            caps = json.loads(rec.get("capabilities_json") or "[]")
        except Exception:
            caps = []
        return {
            "device_id": rec["device_id"],
            "owner_user_id": int(rec["owner_user_id"]),
            "device_name": rec["device_name"],
            "platform": rec["platform"],
            "capabilities": caps,
            "status": rec["status"],
            "revoked": False,
        }

    def connect_device(
        self,
        device_id: str,
        owner_user_id: int,
        send_cb: Callable[[Dict[str, Any]], Any],
    ) -> None:
        now_iso = _utc_iso()
        with self._lock:
            self._connections[device_id] = {
                "owner_user_id": int(owner_user_id),
                "send": send_cb,
                "connected_at": time.time(),
            }
        with self._get_db().get_connection() as conn:
            conn.execute(
                "UPDATE user_devices SET status = 'online', last_seen_at = ? WHERE device_id = ? AND revoked = 0",
                (now_iso, device_id),
            )
            conn.commit()
        log_event("device_agent.connected", device_id=device_id, owner_user_id=int(owner_user_id))

    def disconnect_device(self, device_id: str) -> None:
        with self._lock:
            removed = self._connections.pop(device_id, None)
        with self._get_db().get_connection() as conn:
            conn.execute(
                "UPDATE user_devices SET status = 'offline', last_seen_at = ? WHERE device_id = ?",
                (_utc_iso(), device_id),
            )
            conn.commit()
        if removed:
            log_event("device_agent.disconnected", device_id=device_id, owner_user_id=removed["owner_user_id"])

    def is_device_connected(self, device_id: str) -> bool:
        with self._lock:
            return device_id in self._connections

    def list_devices(self, owner_user_id: int, is_admin: bool = False) -> List[Dict[str, Any]]:
        """List devices (caller's own, or all for Admin). Never returns `device_token_hash`."""
        with self._get_db().get_connection() as conn:
            if is_admin:
                rows = conn.execute(
                    "SELECT device_id, owner_user_id, device_name, platform, capabilities_json, status, revoked, last_seen_at, created_at "
                    "FROM user_devices ORDER BY created_at DESC"
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT device_id, owner_user_id, device_name, platform, capabilities_json, status, revoked, last_seen_at, created_at "
                    "FROM user_devices WHERE owner_user_id = ? ORDER BY created_at DESC",
                    (int(owner_user_id),),
                ).fetchall()
        out: List[Dict[str, Any]] = []
        with self._lock:
            online_ids = set(self._connections.keys())
        for r in rows:
            d = dict(r)
            try:
                caps = json.loads(d.pop("capabilities_json", "[]") or "[]")
            except Exception:
                caps = []
            revoked = bool(int(d.get("revoked") or 0))
            online = (d["device_id"] in online_ids) and not revoked
            out.append({
                **d,
                "capabilities": caps,
                "revoked": revoked,
                "connected": online,
                "status": "revoked" if revoked else ("online" if online else "offline"),
                "authorized": not revoked,
            })
        return out

    def rotate_device_token(self, device_id: str, actor_user_id: int, is_admin: bool = False) -> Tuple[bool, Dict[str, Any]]:
        """Rotate a device's secret token immediately (owner or Admin only). Disconnects old session."""
        did = (device_id or "").strip()
        with self._get_db().get_connection() as conn:
            row = conn.execute(
                "SELECT device_id, owner_user_id, revoked FROM user_devices WHERE device_id = ?",
                (did,),
            ).fetchone()
            if not row:
                return False, {"error": "Device not found."}
            if int(row["owner_user_id"]) != int(actor_user_id) and not is_admin:
                return False, {"error": "Forbidden: you do not own this device."}
            if int(row["revoked"] or 0) == 1:
                return False, {"error": "Cannot rotate token for a revoked device."}
            new_tok = secrets.token_urlsafe(32)
            conn.execute(
                "UPDATE user_devices SET device_token_hash = ?, status = 'offline', last_seen_at = ? WHERE device_id = ?",
                (_hash_token(new_tok), _utc_iso(), did),
            )
            conn.commit()
        with self._lock:
            self._connections.pop(did, None)
        log_event("device_agent.token_rotated", device_id=did, actor_user_id=int(actor_user_id))
        return True, {"device_id": did, "device_token": new_tok}

    def revoke_device(self, device_id: str, actor_user_id: int, is_admin: bool = False) -> Tuple[bool, str]:
        """Revoke a device and disconnect any live session. Owner or Admin only."""
        did = (device_id or "").strip()
        with self._get_db().get_connection() as conn:
            row = conn.execute(
                "SELECT device_id, owner_user_id, revoked FROM user_devices WHERE device_id = ?",
                (did,),
            ).fetchone()
            if not row:
                return False, "Device not found."
            if int(row["owner_user_id"]) != int(actor_user_id) and not is_admin:
                log_event("device_agent.revoke_denied", device_id=did, actor_user_id=int(actor_user_id))
                return False, "Forbidden: you do not own this device."
            conn.execute(
                "UPDATE user_devices SET revoked = 1, status = 'revoked', last_seen_at = ? WHERE device_id = ?",
                (_utc_iso(), did),
            )
            conn.commit()
        with self._lock:
            self._connections.pop(did, None)
        log_event("device_agent.revoked", device_id=did, actor_user_id=int(actor_user_id))
        return True, "Device revoked."

    def _consume_nonce(self, nonce: str) -> bool:
        now = time.monotonic()
        with self._lock:
            if len(self._seen_nonces) > _MAX_NONCES:
                expired = [k for k, exp in self._seen_nonces.items() if exp <= now]
                for k in expired:
                    self._seen_nonces.pop(k, None)
            if nonce in self._seen_nonces and self._seen_nonces[nonce] > now:
                return False
            self._seen_nonces[nonce] = now + _NONCE_TTL_S
            return True

    def dispatch_device_action(
        self,
        owner_user_id: int,
        device_id: str,
        action: str,
        params: Optional[Dict[str, Any]] = None,
        approved: bool = False,
        nonce: Optional[str] = None,
        is_admin: bool = False,
    ) -> Dict[str, Any]:
        """Validate ownership, authorization, replay nonce, and deliver action strictly to the target device.

        NEVER falls back to executing local actions on the central server!
        """
        did = (device_id or "").strip()
        act = (action or "").strip().lower()
        safe_params = dict(params or {})

        if not did or not act:
            return {"ok": False, "status": "INVALID_REQUEST", "error": "device_id and action are required."}

        if _is_action_forbidden(act) or act not in ALLOWED_DEVICE_ACTIONS:
            log_event("device_agent.action_blocked", device_id=did, owner_user_id=int(owner_user_id), action=act)
            return {
                "ok": False,
                "status": "BLOCKED",
                "error": f"Action '{act}' is not permitted on local device agents.",
            }

        req_nonce = (nonce or "").strip() or uuid.uuid4().hex
        if not self._consume_nonce(req_nonce):
            log_event("device_agent.replay_blocked", device_id=did, owner_user_id=int(owner_user_id), action=act)
            return {"ok": False, "status": "REPLAY_BLOCKED", "error": "Duplicate request nonce rejected."}

        with self._get_db().get_connection() as conn:
            row = conn.execute(
                "SELECT device_id, owner_user_id, capabilities_json, revoked, device_name FROM user_devices WHERE device_id = ?",
                (did,),
            ).fetchone()

        if not row:
            return {"ok": False, "status": "NOT_FOUND", "error": "Target device not found."}
        if int(row["owner_user_id"]) != int(owner_user_id) and not is_admin:
            log_event(
                "device_agent.ownership_mismatch",
                device_id=did,
                actor_user_id=int(owner_user_id),
                owner_user_id=int(row["owner_user_id"]),
                action=act,
            )
            return {
                "ok": False,
                "status": "FORBIDDEN",
                "error": "Forbidden: you cannot invoke actions on another user's device.",
            }
        if int(row["revoked"] or 0) == 1:
            return {"ok": False, "status": "REVOKED", "error": "Target device access has been revoked."}

        try:
            caps = set(json.loads(row["capabilities_json"] or "[]"))
        except Exception:
            caps = set()
        if act not in caps:
            return {
                "ok": False,
                "status": "CAPABILITY_DENIED",
                "error": f"Action '{act}' is not enabled for device '{row['device_name']}'.",
            }

        if act in APPROVAL_REQUIRED_ACTIONS and not approved:
            log_event("device_agent.approval_required", device_id=did, owner_user_id=int(owner_user_id), action=act)
            return {
                "ok": False,
                "status": "APPROVAL_REQUIRED",
                "error": f"Explicit user approval is required before executing '{act}'.",
            }

        with self._lock:
            conn_info = self._connections.get(did)
        if not conn_info:
            return {
                "ok": False,
                "status": "DEVICE_DISCONNECTED",
                "error": (
                    "Your local RIYA device agent is not connected. "
                    "Local execution is unavailable (central server fallback is disabled for security)."
                ),
            }

        request_id = f"dreq_{uuid.uuid4().hex[:12]}"
        envelope = {
            "type": "device.action",
            "request_id": request_id,
            "nonce": req_nonce,
            "device_id": did,
            "owner_user_id": int(row["owner_user_id"]),
            "action": act,
            "params": safe_params,
            "approved": bool(approved),
            "issued_at": _utc_iso(),
        }
        try:
            conn_info["send"](envelope)
        except Exception as exc:
            self.disconnect_device(did)
            log_event("device_agent.dispatch_failed", device_id=did, action=act, error=type(exc).__name__)
            return {
                "ok": False,
                "status": "DISPATCH_FAILED",
                "error": "Device connection dropped before action could be delivered.",
            }

        log_event(
            "device_agent.dispatched",
            request_id=request_id,
            device_id=did,
            owner_user_id=int(owner_user_id),
            action=act,
            approved=bool(approved),
        )
        return {
            "ok": True,
            "status": "DISPATCHED",
            "request_id": request_id,
            "device_id": did,
            "action": act,
            "executed_on_server": False,
        }


_device_mgr_lock = threading.Lock()
_device_mgr: Optional[DeviceAgentManager] = None


def get_device_agent_manager() -> DeviceAgentManager:
    global _device_mgr
    with _device_mgr_lock:
        if _device_mgr is None:
            _device_mgr = DeviceAgentManager()
        return _device_mgr
