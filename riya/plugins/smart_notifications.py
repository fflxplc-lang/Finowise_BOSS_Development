"""Notification announcement & Voice-to-Chat helper plugin for Riya.

Supports:
  - announce: record a notification, return a clean spoken line, push to Riya's
    speech channel (desktop) AND SecurityNotificationService (web) if available.
  - list: show recent stored notifications (persisted in JSON, survives restarts).
  - status: report active state, stored count, and muted apps.
  - mute / unmute: manage muted app names (case-insensitive).
  - clear: wipe stored notification history.

Honest limitation: Windows does not expose a general system-wide toast listener
to ordinary desktop scripts without extra app capabilities/permissions.
"""
from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any

PLUGIN = {
    "name": "smart_notifications",
    "description": (
        "Announce a notification supplied to Riya (for desktop speech and web "
        "Voice-to-Chat alerts), list recent notifications, mute/unmute apps, "
        "clear history, or check status. Does not independently intercept OS toasts."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "announce | list | status | mute | unmute | clear (default: announce)",
            },
            "sender": {"type": "STRING", "description": "Person or sender name"},
            "app": {"type": "STRING", "description": "Application name, e.g. BOSS CRM, WhatsApp, Outlook"},
            "subject": {"type": "STRING", "description": "Notification title or subject"},
            "body": {"type": "STRING", "description": "Notification text"},
            "urgency": {"type": "STRING", "description": "Low | Normal | Important | Urgent"},
            "action_required": {"type": "BOOLEAN", "description": "Whether the notification needs action"},
        },
        "required": [],
    },
}


@dataclass
class Notification:
    sender: str
    app: str
    subject: str
    body: str
    timestamp: float
    urgency: str = "Normal"
    action_required: bool = False


_HISTORY: list[Notification] = []
_MUTED_APPS: set[str] = set()
_MAX_HISTORY = 100
_LOADED_PATH: str | None = None


def _store_path() -> Path:
    env_p = os.environ.get("RIYA_NOTIFICATIONS_PATH", "").strip()
    if env_p:
        return Path(env_p)
    return Path(__file__).resolve().parent.parent / "memory" / "notifications.json"


def _load_state() -> None:
    global _LOADED_PATH
    p = _store_path()
    p_str = str(p)
    if _LOADED_PATH == p_str:
        return
    _LOADED_PATH = p_str
    _HISTORY.clear()
    _MUTED_APPS.clear()
    if not p.is_file():
        return
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        for item in (data.get("history") or [])[-_MAX_HISTORY:]:
            if isinstance(item, dict) and item.get("app") and item.get("subject") is not None:
                _HISTORY.append(Notification(
                    sender=str(item.get("sender") or "Unknown sender"),
                    app=str(item.get("app") or "BOSS"),
                    subject=str(item.get("subject") or ""),
                    body=str(item.get("body") or ""),
                    timestamp=float(item.get("timestamp") or 0.0),
                    urgency=str(item.get("urgency") or "Normal"),
                    action_required=bool(item.get("action_required", False)),
                ))
        for app_name in (data.get("muted_apps") or []):
            if str(app_name).strip():
                _MUTED_APPS.add(str(app_name).strip())
    except Exception:
        pass


def _save_state() -> None:
    p = _store_path()
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "history": [asdict(n) for n in _HISTORY[-_MAX_HISTORY:]],
            "muted_apps": sorted(_MUTED_APPS),
        }
        p.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def _speak(player: Any, text: str) -> bool:
    """Use the same speech bridge main.py already exposes to plugins."""
    callback = getattr(player, "request_say", None) if player is not None else None
    if callable(callback):
        try:
            callback(text)
            return True
        except Exception as exc:
            print(f"[SmartNotifications] Speech request failed: {exc}")
    return False


def _emit_web_notification(note: Notification, spoken: str) -> bool:
    """Forward alert to RIYA's web SecurityNotificationService if initialized (best-effort)."""
    try:
        from security.notifications import get_notification_service
        svc = get_notification_service()
        sev = {"Urgent": "critical", "Important": "warning", "Normal": "info", "Low": "info"}.get(note.urgency, "info")
        if hasattr(svc, "create_notification"):
            svc.create_notification(
                title=f"[{note.app}] {note.subject}",
                message=spoken,
                severity=sev,
                category="voice_chat",
            )
            return True
    except Exception:
        pass
    return False


def run(parameters: dict = None, player=None, session_memory=None) -> str:
    _load_state()
    params = parameters or {}
    action = str(params.get("action", "announce")).strip().lower()

    if action == "status":
        muted = ", ".join(sorted(_MUTED_APPS)) if _MUTED_APPS else "none"
        return (
            f"Notification helper is ready; {len(_HISTORY)} notification(s) stored "
            f"(persisted at {_store_path().name}); muted apps: {muted}. "
            "Web Voice-to-Chat alerts are supported via browser speech; "
            "automatic system-wide Windows toast monitoring is not configured."
        )
    if action == "list":
        if not _HISTORY:
            return "Boss, there are no notifications recorded by Riya yet."
        return "Recent notifications:\n" + "\n".join(
            f"- {n.app}: {n.subject or n.body or '(no text)'} ({n.urgency})"
            for n in _HISTORY[-10:]
        )
    if action == "mute":
        app = str(params.get("app") or "").strip()[:80]
        if not app:
            return "Please specify 'app' to mute."
        _MUTED_APPS.add(app)
        _save_state()
        return f"Notifications from {app} are now muted."
    if action == "unmute":
        app = str(params.get("app") or "").strip()[:80]
        if not app:
            return "Please specify 'app' to unmute."
        matched = [x for x in _MUTED_APPS if x.casefold() == app.casefold()]
        for m in matched:
            _MUTED_APPS.discard(m)
        _save_state()
        return f"Notifications from {app} are now unmuted." if matched else f"{app} was not muted."
    if action == "clear":
        cnt = len(_HISTORY)
        _HISTORY.clear()
        _save_state()
        return f"Cleared {cnt} stored notification(s)."
    if action != "announce":
        return "Unknown notification action. Available actions: announce, list, status, mute, unmute, clear."

    app = str(params.get("app") or "Windows").strip()[:80]
    sender = str(params.get("sender") or "Unknown sender").strip()[:120]
    subject = str(params.get("subject") or "New notification").strip()[:200]
    body = str(params.get("body") or "").strip()[:1000]
    urgency = str(params.get("urgency") or "Normal").strip().title()
    if urgency not in {"Low", "Normal", "Important", "Urgent"}:
        urgency = "Normal"

    if app.casefold() in {x.casefold() for x in _MUTED_APPS}:
        return f"Notifications from {app} are muted."

    note = Notification(
        sender=sender, app=app, subject=subject, body=body,
        timestamp=time.time(), urgency=urgency,
        action_required=bool(params.get("action_required", False)),
    )
    _HISTORY.append(note)
    del _HISTORY[:-_MAX_HISTORY]
    _save_state()

    spoken = f"Boss, {app} se {urgency.lower()} notification aaya hai: {subject}."
    if body:
        spoken += f" {body}"
    if note.action_required:
        spoken += " Is par aapka dhyan chahiye."

    print(f"[SmartNotifications] {asdict(note)}")
    web_sent = _emit_web_notification(note, spoken)
    if _speak(player, spoken):
        return f"Notification from {app} recorded and sent to Riya's speech channel."
    if web_sent:
        return f"Notification from {app} recorded and queued for Web Voice-to-Chat alerts: {spoken}"
    return (
        f"Notification from {app} recorded (persisted). Spoken summary: {spoken}"
    )
