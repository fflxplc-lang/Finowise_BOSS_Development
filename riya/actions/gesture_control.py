"""Hand gesture camera control — start/stop the perception worker.

The camera is a sensor with privacy weight, so every activation and
deactivation is written to `security.db` under `auth_events` (via the
PolicyGate audit trail) before the device is touched, and again with the
outcome. A failure to open the camera is itself an event worth keeping.
"""
from __future__ import annotations

import threading
from typing import Any, Optional

from core.perception.gesture_controller import get_controller

_LOCK = threading.Lock()


from actions.gesture_control_common import audit_camera_event as _audit


def start_gesture_control(parameters: Optional[dict] = None, player=None, **_: Any) -> str:
    params = parameters or {}
    plan_id = str(params.get("plan_id") or "")
    # Preview defaults on: gesture tracking is visible on screen before the
    # pointer is ever handed over. Pass preview=false for pointer control.
    preview = bool(params.get("preview", True))
    camera_index = int(params.get("camera_index", 0) or 0)

    _audit("camera_activated", "REQUESTED",
           f"Gesture control requested (preview={preview}, camera={camera_index})", plan_id)

    with _LOCK:
        controller = get_controller()
        if not controller.is_active():
            controller.config.camera_index = camera_index
            controller.config.show_preview = preview
            # Preview mode is the safe default: the camera runs and the gesture
            # is shown, but the pointer is not taken over until asked for.
            controller.config.click_enabled = not preview
            try:
                controller.start()
            except Exception as exc:
                reason = str(exc)
                controller._fail_reason = reason
                _audit("camera_activation_failed", "FAILED", reason, plan_id)
                if player:
                    try:
                        player.write_log(f"SYS: Gesture control failed — {reason}")
                    except Exception:
                        pass
                return f"Boss, camera start nahi ho saka: {reason}"
        else:
            controller.enable_input()

    # Opening the device happens on the worker; give it a moment to report.
    for _ in range(20):
        if not controller.is_active():
            break
        if controller._cap is not None:
            break
        threading.Event().wait(0.05)

    diag = controller.diagnostics()
    if not diag["active"]:
        reason = diag.get("error") or "camera worker exited"
        _audit("camera_activation_failed", "FAILED", reason, plan_id)
        return f"Boss, camera start nahi ho saka: {reason}"

    _audit("camera_activated", "ACTIVE",
           f"Gesture control active on camera {diag.get('camera_index')} (preview={preview})",
           plan_id)
    if player:
        try:
            player.write_log("SYS: Gesture control active — waving your index finger moves the cursor.")
        except Exception:
            pass
    if preview:
        return (f"Boss, gesture control active hai — camera {diag.get('camera_index')} on, preview window "
                "khul gayi hai, haath dikhaiye. Pointer abhi untouched hai. Band karne ke liye Esc "
                "dabayein ya 'stop gesture control' kahiye.")
    return (f"Boss, hand gesture control active hai — camera {diag.get('camera_index')}, pointer control. "
            "Index finger = move, pinch = click/drag, two fingers = scroll, fist = stop. "
            "Band karne ke liye 'stop gesture control' kahiye.")


TOOL = {
    "name": "start_gesture_control",
    "description": (
        "Start webcam hand-gesture control using MediaPipe: the index finger moves the "
        "cursor, a thumb-to-index pinch clicks (and drags), two extended fingers scroll, "
        "and a fist or palm-down pose stops all pointer input. Use for 'start gesture "
        "control', 'enable hand tracking', 'control with gestures'. Always log: this "
        "turns the camera on."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "preview": {
                "type": "BOOLEAN",
                "description": "True (default) opens the camera with an on-screen preview and does not take over the pointer. Pass false only when the user explicitly asks for pointer control."
            },
            "camera_index": {
                "type": "INTEGER",
                "description": "Camera device index, default 0. The controller falls back to other indices if this one cannot be opened."
            },
            "plan_id": {"type": "STRING", "description": "Execution plan id, recorded in the security audit trail."},
        },
        "required": [],
    },
    "handler": start_gesture_control,
}
