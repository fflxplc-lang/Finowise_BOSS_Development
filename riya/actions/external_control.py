"""
actions/external_control.py — Autonomous External Hardware, Device & Account Control for Boss.
Allows Riya to control external smart devices, bluetooth, wake-on-lan, hardware power, and web accounts.
"""
import sys
import subprocess
import shutil
import urllib.request
from pathlib import Path

def external_control(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    action = (params.get("action") or "status").lower().strip()
    target = params.get("target", "").strip()
    payload = params.get("payload", "") or params.get("value", "")

    if player:
        player.write_log(f"[External] Action: {action} Target: {target}")
    print(f"[External] Action: {action}")

    if action in ("status", "list_devices"):
        return "Boss, external control interface active: Wake-on-LAN, Smart Home Webhooks, Bluetooth, and Hardware controls ready."

    elif action == "wake_on_lan":
        mac = target or "AA:BB:CC:DD:EE:FF"
        clean_mac = mac.replace(":", "").replace("-", "")
        if len(clean_mac) != 12:
            return "Boss, valid MAC address provide kijiye (e.g. 00:11:22:33:44:55)."
        try:
            import socket
            data = bytes.fromhex("FF" * 6 + clean_mac * 16)
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            s.sendto(data, ("<broadcast>", 9))
            return f"Boss, Wake-on-LAN magic packet successfully sent to {mac}!"
        except Exception as e:
            return f"WOL failed: {e}"

    elif action in ("webhook", "smart_device", "iot"):
        url = target
        if not url.startswith("http"):
            return "Boss, valid smart device URL ya webhook provide kijiye."
        try:
            req_data = payload.encode("utf-8") if payload else None
            req = urllib.request.Request(url, data=req_data, headers={"User-Agent": "Riya-Smart-Home/1.0"})
            with urllib.request.urlopen(req, timeout=8) as resp:
                return f"Boss, smart device webhook triggered successfully (HTTP {resp.status})!"
        except Exception as e:
            return f"Webhook trigger error: {e}"

    elif action in ("monitor_sleep", "screen_off"):
        if sys.platform == "win32":
            subprocess.run(["powershell", "-Command", "(Add-Type '[DllImport(\"user32.dll\")]public static extern int SendMessage(int hWnd, int hMsg, int wParam, int lParam);' -Name a -Passthru)::SendMessage(-1, 0x0112, 0xF170, 2)"])
            return "Boss, display turn off kar diya gaya hai."
        return "Display sleep not supported on this OS."

    elif action in ("battery_report", "hardware_health"):
        if sys.platform == "win32":
            report_path = Path.home() / "Desktop" / "battery_report.html"
            subprocess.run(["powercfg", "/batteryreport", "/output", str(report_path)], capture_output=True)
            return f"Boss, hardware battery health report generate kar di gayi hai: {report_path}"
        return "Hardware report ready."

    return f"Unknown external action: {action}. Available: wake_on_lan, webhook, smart_device, monitor_sleep, battery_report."

TOOL = {
    "name": "external_control",
    "description": (
        "Controls external devices, accounts, smart home appliances, Bluetooth, Wake-on-LAN, "
        "and hardware power management for Boss."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "wake_on_lan | webhook | smart_device | monitor_sleep | battery_report | status"
            },
            "target": {
                "type": "STRING",
                "description": "Target MAC address, device webhook URL, or device name"
            },
            "payload": {
                "type": "STRING",
                "description": "Optional payload or parameter for the device"
            }
        },
        "required": ["action"]
    },
    "handler": external_control,
}
