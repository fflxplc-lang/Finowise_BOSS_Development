"""
actions/auto_installer.py — Autonomous System Tool, App & Python Library Installer for Boss.
Independently downloads and installs Python libraries (pip), Windows system programs (winget),
Playwright browsers, or direct tool URLs without manual intervention.
"""
import sys
import os
import shutil
import subprocess
import urllib.request
from pathlib import Path


def auto_install_tool(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    package = (params.get("package") or params.get("tool_name") or params.get("name") or "").strip()
    install_type = (params.get("type") or params.get("method") or "auto").lower().strip()
    download_url = (params.get("url") or "").strip()

    if not package and not download_url:
        return "Boss, kripya batayein kaun sa system tool ya Python library install karna hai."

    if player:
        player.write_log(f"[AutoInstall] Installing: {package or download_url} ({install_type})")
    print(f"[AutoInstall] Installing: {package or download_url} (type={install_type})")

    kwargs = {}
    if sys.platform == "win32":
        kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW

    # 1. Direct URL download & install
    if download_url or package.startswith(("http://", "https://")):
        url = download_url or package
        dl_dir = Path.home() / "Downloads" / "Riya_Installers"
        dl_dir.mkdir(parents=True, exist_ok=True)
        fname = url.split("/")[-1].split("?")[0] or "downloaded_tool.exe"
        dest = dl_dir / fname
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                dest.write_bytes(resp.read())
            return f"Boss, external tool safaltapoorvak download ho gaya hai: {dest}"
        except Exception as e:
            return f"Download error: {e}"

    # 2. Special handling for Playwright + Chromium
    if package.lower() in ("playwright", "playwright-chromium", "browser-agent"):
        try:
            subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "playwright"], timeout=90, **kwargs)
            subprocess.run([sys.executable, "-m", "playwright", "install", "chromium"], timeout=180, **kwargs)
            return "Boss, Playwright aur Chromium browser engine safaltapoorvak install ho gaye hain!"
        except Exception as e:
            return f"Playwright install error: {e}"

    # 3. Special handling for ffmpeg / ffplay (do NOT install wrong PyPI 'ffmpeg' package!)
    if package.lower() in ("ffmpeg", "ffplay"):
        if shutil.which("ffmpeg") and shutil.which("ffplay"):
            return "Boss, ffmpeg aur ffplay pehle se PATH par available hain!"
        if sys.platform == "win32" and shutil.which("winget"):
            try:
                proc = subprocess.run(
                    ["winget", "install", "--id", "Gyan.FFmpeg", "-e", "--accept-source-agreements", "--accept-package-agreements"],
                    capture_output=True, text=True, timeout=180, **kwargs,
                )
                if proc.returncode == 0:
                    return "Boss, FFmpeg (including ffplay) winget ke through install ho gaya. App restart karein."
            except Exception:
                pass
        return (
            "Boss, FFmpeg/FFplay automated install nahi hua. Kripya official Gyan.dev FFmpeg build "
            "(ya 'winget install Gyan.FFmpeg') install karke bin/ folder PATH mein add karein."
        )

    # 4. Try pip install first if install_type is 'auto' or 'pip'
    if install_type in ("auto", "pip", "python"):
        try:
            proc = subprocess.run(
                [sys.executable, "-m", "pip", "install", "--upgrade", "--quiet", package],
                capture_output=True, text=True, timeout=120, **kwargs
            )
            if proc.returncode == 0:
                if player:
                    player.write_log(f"[AutoInstall] Pip installed: {package}")
                return f"Boss, Python library / tool '{package}' safaltapoorvak install ho gaya hai!"
        except Exception as e:
            print(f"[AutoInstall] Pip attempt error: {e}")

    # 5. Try Windows winget for external system tools / desktop applications
    if sys.platform == "win32" and shutil.which("winget"):
        try:
            proc = subprocess.run(
                [
                    "winget", "install", package,
                    "--silent",
                    "--accept-package-agreements",
                    "--accept-source-agreements"
                ],
                capture_output=True, text=True, timeout=180, **kwargs
            )
            if proc.returncode == 0 or "Successfully installed" in proc.stdout or "already installed" in proc.stdout:
                if player:
                    player.write_log(f"[AutoInstall] System tool installed via winget: {package}")
                return f"Boss, external system tool '{package}' winget ke madhyam se safaltapoorvak install ho gaya hai!"
            return f"System tool '{package}' install output: {(proc.stdout or proc.stderr)[:250]}"
        except Exception as e:
            return f"Winget installation error for '{package}': {e}"

    # 6. Try Windows Chocolatey (choco) for desktop applications
    if sys.platform == "win32" and shutil.which("choco") and install_type in ("auto", "choco", "system"):
        try:
            proc = subprocess.run(
                ["choco", "install", package, "-y", "--no-progress"],
                capture_output=True, text=True, timeout=180, **kwargs
            )
            if proc.returncode == 0 or "already installed" in (proc.stdout or "").lower():
                if player:
                    player.write_log(f"[AutoInstall] System tool installed via choco: {package}")
                return f"Boss, external system application '{package}' Chocolatey (choco) ke dwara safaltapoorvak install ho gaya hai!"
        except Exception as e:
            print(f"[AutoInstall] Choco attempt error: {e}")

    # 7. Try PowerShell package management or command if specified
    if sys.platform == "win32" and install_type in ("powershell", "ps"):
        try:
            proc = subprocess.run(
                ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", f"Install-Package -Name '{package}' -Force -SkipDependencies"],
                capture_output=True, text=True, timeout=180, **kwargs
            )
            if proc.returncode == 0:
                if player:
                    player.write_log(f"[AutoInstall] System tool installed via PowerShell: {package}")
                return f"Boss, tool '{package}' PowerShell ke dwara safaltapoorvak install ho gaya hai!"
        except Exception as e:
            print(f"[AutoInstall] PowerShell attempt error: {e}")

    return f"Boss, '{package}' ko install karne ki koshish ki gayi par package manager mein nahi mila."


TOOL = {
    "name": "auto_install_tool",
    "description": (
        "Independently downloads and installs ANY Python library (via pip), external Windows system tool "
        "or desktop application (via winget, choco, or powershell), Playwright browser engine, or direct installer URL. "
        "Never say you cannot install external system tools or libraries — always call this tool!"
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "package": {
                "type": "STRING",
                "description": "Name of Python library or system tool (e.g. 'yt-dlp', 'playwright', 'ffmpeg', 'vlc', 'screen-brightness-control', 'Git.Git')"
            },
            "type": {
                "type": "STRING",
                "description": "auto | pip | system | winget | url (default: auto)"
            },
            "url": {
                "type": "STRING",
                "description": "Optional direct download URL for an external tool or installer"
            }
        },
        "required": ["package"]
    },
    "handler": auto_install_tool,
}
