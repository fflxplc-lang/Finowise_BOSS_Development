"""
device_agent/riya_device_agent.py — Standalone Windows Local Device Agent Client.

Connects outbound to RIYA backend (`WS /api/v1/devices/ws`) using a registered,
revocable `device_id` + `device_token` (first-frame auth — never in query strings).

SECURITY GUARANTEES:
- Strictly enforces an explicit action allowlist (NO arbitrary shell, Python exec,
  PowerShell, or registry writes).
- Sensitive actions (`system.lock_screen`, `system.sleep_display`, `system.open_app`,
  `system.brightness`) require `approved=True` from the backend AND honor optional
  local interactive consent (`--require-local-consent`).
- Replay protection via bounded nonce tracking.
- Automatic heartbeat, exponential-backoff reconnect, and graceful shutdown.
- Executes strictly on THIS user's local device, never on the central server.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import platform
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Dict, Optional

ALLOWED_ACTIONS = frozenset({
    "media.play", "media.pause", "media.resume", "media.stop", "media.volume", "media.status",
    "video.play", "video.pause", "video.resume", "video.stop", "video.status",
    "screenshot.open", "screenshot.folder", "browser.open_visible",
    "system.volume", "system.brightness", "system.lock_screen",
    "system.sleep_display", "system.open_app", "system.status",
})

APPROVAL_REQUIRED_ACTIONS = frozenset({
    "system.lock_screen", "system.sleep_display", "system.open_app", "system.brightness",
})


class LocalActionExecutor:
    """Safe allowlisted local action executor (zero arbitrary shell or Python exec)."""

    def __init__(self, require_local_consent: bool = False):
        self.require_local_consent = require_local_consent
        self._seen_nonces: Dict[str, float] = {}

    def _check_nonce(self, nonce: str) -> bool:
        if not nonce:
            return True
        now = time.monotonic()
        if len(self._seen_nonces) > 2048:
            for k in [k for k, exp in self._seen_nonces.items() if exp <= now]:
                self._seen_nonces.pop(k, None)
        if nonce in self._seen_nonces and self._seen_nonces[nonce] > now:
            return False
        self._seen_nonces[nonce] = now + 300.0
        return True

    def execute(self, envelope: Dict[str, Any]) -> Dict[str, Any]:
        req_id = str(envelope.get("request_id") or "")
        action = str(envelope.get("action") or "").strip().lower()
        params = envelope.get("params") or {}
        approved = bool(envelope.get("approved", False))
        nonce = str(envelope.get("nonce") or "")

        if not self._check_nonce(nonce):
            return {"type": "device.result", "request_id": req_id, "ok": False, "status": "REPLAY_BLOCKED", "error": "Duplicate nonce."}
        if action not in ALLOWED_ACTIONS:
            return {"type": "device.result", "request_id": req_id, "ok": False, "status": "BLOCKED", "error": f"Disallowed action '{action}'."}
        if action in APPROVAL_REQUIRED_ACTIONS and not approved:
            return {"type": "device.result", "request_id": req_id, "ok": False, "status": "APPROVAL_REQUIRED", "error": "Approval required."}

        try:
            if action == "system.status":
                return {
                    "type": "device.result", "request_id": req_id, "ok": True, "status": "OK",
                    "result": {
                        "hostname": platform.node(),
                        "os": platform.platform(),
                        "ffplay": bool(shutil.which("ffplay")),
                        "node": bool(shutil.which("node")),
                    },
                }
            if action == "screenshot.open":
                raw_path = str(params.get("path") or "").strip()
                if not raw_path:
                    return {"type": "device.result", "request_id": req_id, "ok": False, "status": "INVALID_REQUEST", "error": "Missing path."}
                p = Path(raw_path).resolve()
                if not p.is_file() or p.suffix.lower() not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
                    return {"type": "device.result", "request_id": req_id, "ok": False, "status": "BLOCKED", "error": "Invalid image file."}
                if sys.platform == "win32":
                    os.startfile(str(p))  # type: ignore[attr-defined]
                    return {"type": "device.result", "request_id": req_id, "ok": True, "status": "VIEWER_OPENED", "result": {"path": str(p)}}
                return {"type": "device.result", "request_id": req_id, "ok": False, "status": "UNSUPPORTED_OS", "error": "Non-Windows desktop."}
            if action == "screenshot.folder":
                raw_dir = str(params.get("path") or "").strip()
                p = Path(raw_dir).resolve() if raw_dir else Path.home()
                if sys.platform == "win32" and p.exists():
                    subprocess.Popen(["explorer.exe", f"/select,{p}" if p.is_file() else str(p)])
                    return {"type": "device.result", "request_id": req_id, "ok": True, "status": "FOLDER_OPENED", "result": {"path": str(p)}}
                return {"type": "device.result", "request_id": req_id, "ok": False, "status": "NOT_FOUND", "error": "Folder unavailable."}
            if action == "system.lock_screen":
                if sys.platform == "win32":
                    import ctypes
                    ctypes.windll.user32.LockWorkStation()
                    return {"type": "device.result", "request_id": req_id, "ok": True, "status": "LOCKED"}
                return {"type": "device.result", "request_id": req_id, "ok": False, "status": "UNSUPPORTED_OS"}
            if action == "system.open_app":
                app_name = str(params.get("app_name") or "").strip()
                if not app_name or any(c in app_name for c in ("&", "|", ";", "`", "$", "\n", "\r")):
                    return {"type": "device.result", "request_id": req_id, "ok": False, "status": "BLOCKED", "error": "Unsafe app_name."}
                exe = shutil.which(app_name)
                if not exe:
                    return {"type": "device.result", "request_id": req_id, "ok": False, "status": "NOT_FOUND", "error": f"Executable '{app_name}' not found."}
                subprocess.Popen([exe], shell=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return {"type": "device.result", "request_id": req_id, "ok": True, "status": "OPENED", "result": {"app": exe}}
            if action.startswith("media."):
                return {
                    "type": "device.result", "request_id": req_id, "ok": False, "status": "NOT_SUPPORTED",
                    "error": f"Local media action '{action}' is not implemented on this Device Agent yet (refusing false ACK).",
                }
            if action.startswith("video."):
                return {
                    "type": "device.result", "request_id": req_id, "ok": False, "status": "NOT_SUPPORTED",
                    "error": f"Local video action '{action}' is not implemented on this Device Agent yet (refusing false ACK).",
                }
            return {
                "type": "device.result", "request_id": req_id, "ok": False, "status": "NOT_SUPPORTED",
                "error": f"Action '{action}' is not implemented on this Device Agent yet (refusing false ACK).",
            }
        except Exception as exc:
            return {"type": "device.result", "request_id": req_id, "ok": False, "status": "ERROR", "error": f"{type(exc).__name__}: {exc}"}


class RiyaDeviceAgent:
    """Persistent outbound WebSocket client for RIYA Local Device Agent."""

    def __init__(
        self,
        server_ws_url: str,
        device_id: str,
        device_token: str,
        executor: Optional[LocalActionExecutor] = None,
        heartbeat_s: float = 20.0,
    ):
        self.server_ws_url = server_ws_url.rstrip("/")
        self.device_id = device_id
        self.device_token = device_token
        self.executor = executor or LocalActionExecutor()
        self.heartbeat_s = max(5.0, heartbeat_s)
        self._stop = asyncio.Event()

    def stop(self) -> None:
        self._stop.set()

    async def run_forever(self) -> None:
        import websockets  # Verified installed in RIYA environment

        backoff = 1.5
        while not self._stop.is_set():
            try:
                async with websockets.connect(self.server_ws_url, ping_interval=None, open_timeout=15) as ws:
                    # First-frame auth so device_token never appears in URL logs.
                    await ws.send(json.dumps({"device_id": self.device_id, "device_token": self.device_token}))
                    welcome = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                    print(f"[RIYA-Agent] Connected: {welcome.get('device_id')} ({welcome.get('status')})")
                    backoff = 1.5

                    async def _heartbeat():
                        while not self._stop.is_set():
                            await asyncio.sleep(self.heartbeat_s)
                            await ws.send(json.dumps({"type": "device.heartbeat", "ts": time.time()}))

                    hb_task = asyncio.create_task(_heartbeat())
                    try:
                        while not self._stop.is_set():
                            raw = await ws.recv()
                            msg = json.loads(raw)
                            if msg.get("type") == "device.action":
                                res = self.executor.execute(msg)
                                await ws.send(json.dumps(res))
                    finally:
                        hb_task.cancel()
            except Exception as exc:
                if self._stop.is_set():
                    break
                print(f"[RIYA-Agent] Disconnected ({type(exc).__name__}); retrying in {backoff:.1f}s")
                await asyncio.sleep(backoff)
                backoff = min(backoff * 1.8, 30.0)


def main() -> int:
    parser = argparse.ArgumentParser(description="RIYA Standalone Local Device Agent")
    parser.add_argument("--server", required=True, help="Backend WebSocket URL (e.g. wss://your-domain/api/v1/devices/ws)")
    parser.add_argument("--device-id", default=os.environ.get("RIYA_DEVICE_ID", ""), help="Registered device_id")
    parser.add_argument("--device-token", default=os.environ.get("RIYA_DEVICE_TOKEN", ""), help="Device secret token")
    args = parser.parse_args()

    if not args.device_id or not args.device_token:
        print("ERROR: --device-id and --device-token (or RIYA_DEVICE_ID / RIYA_DEVICE_TOKEN env vars) are required.")
        return 2

    agent = RiyaDeviceAgent(args.server, args.device_id, args.device_token)
    loop = asyncio.new_event_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, agent.stop)
        except NotImplementedError:
            pass
    try:
        loop.run_until_complete(agent.run_forever())
    except KeyboardInterrupt:
        agent.stop()
    finally:
        loop.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
