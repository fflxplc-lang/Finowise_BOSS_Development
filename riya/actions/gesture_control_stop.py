"""Stop hand-gesture control and release the webcam."""
from __future__ import annotations

import threading
from typing import Any, Optional

from actions.gesture_control_common import audit_camera_event
from core.perception.gesture_controller import get_controller

_LOCK = threading.Lock()


def stop_gesture_control(parameters: Optional[dict] = None, player=None, **_: Any) -> str:
    params = parameters or {}
    plan_id = str(params.get("plan_id") or "")
    audit_camera_event("camera_deactivated", "REQUESTED",
                       "Gesture control stop requested", plan_id)

    with _LOCK:
        controller = get_controller()
        was_active = controller.is_active()
        try:
            controller.stop()
        except Exception as exc:
            audit_camera_event("camera_deactivation_failed", "FAILED", str(exc), plan_id)
            return f"Boss, gesture control band karte waqt error aaya: {exc}"

    audit_camera_event("camera_deactivated", "RELEASED" if was_active else "INACTIVE",
                       "Gesture control stopped; camera released", plan_id)
    if player:
        try:
            player.write_log("SYS: Gesture control stopped — camera released.")
        except Exception:
            pass
    if not was_active:
        return "Boss, gesture control pehle se off tha; camera free hai."
    return "Boss, gesture control band kar diya aur camera release kar diya hai."


TOOL = {
    "name": "stop_gesture_control",
    "description": (
        "Stop hand-gesture control and release the webcam. Use for 'stop gesture "
        "control', 'disable hand tracking', 'stop hand control', 'camera band karo'."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "plan_id": {"type": "STRING", "description": "Execution plan id, recorded in the security audit trail."},
        },
        "required": [],
    },
    "handler": stop_gesture_control,
}
