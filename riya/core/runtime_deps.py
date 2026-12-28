"""
core/runtime_deps.py — Honest Runtime Dependency Checker & Diagnostics for RIYA.

Reports exact availability of Python, Node.js, @playwright/mcp, Chromium,
FFmpeg/FFplay, yt-dlp, PyQt6, and Windows native libs without faking OK status.
"""
from __future__ import annotations

import importlib.metadata as _meta
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List

BASE_DIR = Path(__file__).resolve().parent.parent


def _pkg_version(name: str) -> str:
    try:
        return _meta.version(name)
    except Exception:
        return ""


def _find_chromium_binary() -> bool:
    if sys.platform == "win32":
        local = os.environ.get("LOCALAPPDATA", "")
        roots = [Path(local) / "ms-playwright"] if local else []
    elif sys.platform == "darwin":
        roots = [Path.home() / "Library" / "Caches" / "ms-playwright"]
    else:
        roots = [Path.home() / ".cache" / "ms-playwright", Path("/root/.cache/ms-playwright")]
    for root in roots:
        if root.is_dir():
            for child in root.iterdir():
                if child.is_dir() and child.name.startswith("chromium"):
                    return True
    return False


def _node_version() -> str:
    node_exe = shutil.which("node")
    if not node_exe:
        return ""
    try:
        proc = subprocess.run([node_exe, "--version"], capture_output=True, text=True, timeout=5)
        return proc.stdout.strip() if proc.returncode == 0 else ""
    except Exception:
        return ""


def check_runtime_dependencies() -> Dict[str, Any]:
    """Return structured, honest dependency manifest & health report (no secrets)."""
    node_ver = _node_version()
    pw_cli = BASE_DIR / "mcp" / "playwright" / "node_modules" / "@playwright" / "mcp" / "cli.js"
    chromium_ok = _find_chromium_binary()
    ffmpeg_path = shutil.which("ffmpeg") or ""
    ffplay_path = shutil.which("ffplay") or ""
    ytdlp_ver = _pkg_version("yt-dlp")
    pyqt_ver = _pkg_version("PyQt6")
    pywin32_ver = _pkg_version("pywin32")
    pw_py_ver = _pkg_version("playwright")

    items: List[Dict[str, Any]] = [
        {
            "name": "python",
            "category": "manual_or_bundled",
            "available": sys.version_info >= (3, 11),
            "version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
            "required_for": "RIYA backend & PyQt6 desktop runtime",
        },
        {
            "name": "node",
            "category": "manual_or_bundled",
            "available": bool(node_ver),
            "version": node_ver,
            "required_for": "Official @playwright/mcp browser automation",
        },
        {
            "name": "@playwright/mcp",
            "category": "bundled_or_provisioned",
            "available": pw_cli.is_file(),
            "version": "0.0.88" if pw_cli.is_file() else "",
            "required_for": "Per-user isolated MCP web browsing",
        },
        {
            "name": "chromium",
            "category": "auto_provisioned",
            "available": chromium_ok,
            "version": "installed" if chromium_ok else "",
            "required_for": "Playwright headless & visible browser automation",
        },
        {
            "name": "playwright_python",
            "category": "auto_installed",
            "available": bool(pw_py_ver),
            "version": pw_py_ver,
            "required_for": "Legacy browser_control & foreground YouTube",
        },
        {
            "name": "ffmpeg",
            "category": "manual_or_bundled",
            "available": bool(ffmpeg_path),
            "version": "on_path" if ffmpeg_path else "",
            "required_for": "Media conversion & transcription (Desktop/Backend)",
        },
        {
            "name": "ffplay",
            "category": "manual_or_bundled",
            "available": bool(ffplay_path),
            "version": "on_path" if ffplay_path else "",
            "required_for": "Desktop background music playback (not needed for Website)",
        },
        {
            "name": "yt-dlp",
            "category": "auto_installed",
            "available": bool(ytdlp_ver),
            "version": ytdlp_ver,
            "required_for": "Desktop audio stream URL resolution (not needed for Website)",
        },
        {
            "name": "PyQt6",
            "category": "desktop_only",
            "available": bool(pyqt_ver),
            "version": pyqt_ver,
            "required_for": "Windows Desktop GUI (main.py)",
        },
    ]
    if sys.platform == "win32":
        items.append({
            "name": "pywin32",
            "category": "auto_installed",
            "available": bool(pywin32_ver),
            "version": pywin32_ver,
            "required_for": "Windows Recycle Bin & COM integration (Desktop)",
        })

    missing_required = [
        i["name"]
        for i in items
        if not i["available"] and i["name"] in ("python", "node", "@playwright/mcp", "chromium")
    ]
    return {
        "status": "LIVE" if not missing_required else "DEGRADED",
        "platform": sys.platform,
        "missing_browser_deps": [i["name"] for i in items if not i["available"] and i["name"] in ("node", "@playwright/mcp", "chromium")],
        "missing_media_deps": [i["name"] for i in items if not i["available"] and i["name"] in ("ffmpeg", "ffplay", "yt-dlp")],
        "vc_redist_note": "Clean Windows PCs may require Microsoft Visual C++ 2015-2022 Redistributable (x64) for Qt6/OpenCV/pywin32.",
        "dependencies": items,
    }
