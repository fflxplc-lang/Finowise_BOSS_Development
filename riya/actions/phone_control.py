"""
actions/phone_control.py — Autonomous Smartphone Control for Boss.
Controls Boss's Android phone via ADB (USB/Wi-Fi) or local network webhook bridge.
"""
import sys
import os
import subprocess
import shutil
import re
from pathlib import Path

def _run_adb_command(args: list[str]) -> tuple[bool, str]:
    adb_bin = shutil.which("adb") or "adb"
    try:
        proc = subprocess.run([adb_bin] + args, capture_output=True, text=True, timeout=15)
        out = proc.stdout.strip()
        err = proc.stderr.strip()
        if proc.returncode == 0:
            return True, out or "Success"
        return False, err or out or f"Returncode {proc.returncode}"
    except Exception as e:
        return False, str(e)

def phone_control(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    action = (params.get("action") or "status").lower().strip()
    target = params.get("target") or params.get("number") or params.get("app") or ""
    message = params.get("message") or params.get("text") or ""

    if player:
        player.write_log(f"[Phone] Action: {action} Target: {target}")
    print(f"[Phone] Action: {action}")

    ok, dev_out = _run_adb_command(["devices"])
    connected = False
    if ok:
        lines = [l for l in dev_out.splitlines() if "\tdevice" in l]
        if lines:
            connected = True

    if action in ("status", "devices", "check"):
        if connected:
            return f"Boss, phone connected hai via ADB:\n{dev_out}"
        else:
            return (
                "Boss, abhi koi phone USB ya Wi-Fi ADB se detect nahi hua hai. "
                "Phone par USB debugging on karke connect kijiye."
            )

    if action == "connect":
        phone_ip = target or params.get("ip") or "192.168.1.100"
        ok, res = _run_adb_command(["connect", f"{phone_ip}:5555"])
        return f"Boss, wireless ADB connection attempt to {phone_ip}: {res}"

    if action == "battery":
        ok, res = _run_adb_command(["shell", "dumpsys", "battery"])
        if ok:
            level = re.search(r"level:\s*(\d+)", res)
            lvl_str = level.group(1) if level else "Unknown"
            return f"Boss, aapke phone ki battery {lvl_str}% hai."
        return f"Battery status fetch error: {res}"

    elif action in ("call", "make_call"):
        if not target:
            return "Boss, kripya phone number batayein call karne ke liye."
        clean_num = re.sub(r"[^\d+]", "", target)
        ok, res = _run_adb_command(["shell", "am", "start", "-a", "android.intent.action.CALL", "-d", f"tel:{clean_num}"])
        return f"Boss, phone se {clean_num} par call lagayi ja rahi hai." if ok else f"Call failed: {res}"

    elif action in ("sms", "send_sms"):
        if not target or not message:
            return "Boss, phone number aur message text dono zaroori hain."
        clean_num = re.sub(r"[^\d+]", "", target)
        ok, res = _run_adb_command([
            "shell", "am", "start", "-a", "android.intent.action.SENDTO",
            "-d", f"sms:{clean_num}", "--es", "sms_body", message, "--ez", "exit_on_sent", "true"
        ])
        return f"Boss, {clean_num} ko SMS bheja ja raha hai: '{message}'." if ok else f"SMS failed: {res}"

    elif action in ("open_app", "launch_app"):
        app_name = target.lower()
        package_map = {
            "whatsapp": "com.whatsapp",
            "youtube": "com.google.android.youtube",
            "chrome": "com.android.chrome",
            "camera": "com.android.camera",
            "settings": "com.android.settings",
            "maps": "com.google.android.apps.maps",
            "spotify": "com.spotify.music"
        }
        pkg = package_map.get(app_name, target)
        ok, res = _run_adb_command(["shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"])
        return f"Boss, phone par app '{app_name}' open kar diya gaya hai." if ok else f"App open failed: {res}"

    elif action in ("lock", "power"):
        _run_adb_command(["shell", "input", "keyevent", "26"])
        return "Boss, phone screen lock / power toggle kar diya gaya hai."

    elif action in ("screenshot", "screen"):
        desktop = Path.home() / "Desktop" / "phone_screen.png"
        adb_bin = shutil.which("adb") or "adb"
        try:
            with open(desktop, "wb") as f:
                subprocess.run([adb_bin, "exec-out", "screencap", "-p"], stdout=f, timeout=10)
            return f"Boss, phone ka screenshot Desktop par save kar liya gaya hai: {desktop}"
        except Exception as e:
            return f"Screenshot error: {e}"

    return f"Unknown phone action: {action}. Available: status, connect, call, sms, open_app, battery, screenshot, lock."

TOOL = {
    "name": "phone_control",
    "description": (
        "Controls Boss's smartphone via ADB or local network bridge. "
        "Allows Riya to check phone battery, open apps on phone, make phone calls, send SMS, "
        "take phone screenshots, adjust volume, and lock phone screen."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "status | connect | battery | call | sms | open_app | screenshot | lock"
            },
            "target": {
                "type": "STRING",
                "description": "Phone number, app name (e.g. 'whatsapp', 'youtube'), or target IP"
            },
            "message": {
                "type": "STRING",
                "description": "SMS message text or input text"
            }
        },
        "required": ["action"]
    },
    "handler": phone_control,
}
