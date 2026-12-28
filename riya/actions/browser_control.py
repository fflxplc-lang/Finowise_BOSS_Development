"""
actions/browser_control.py — Unified Persistent Browser Controller & Website Explorer.

Capabilities:
  * Unified persistent Playwright session per browser (`_BrowserSession` & `_SessionRegistry`).
  * Optional localhost Chrome DevTools Protocol (CDP) attachment (`connect_over_cdp`)
    with automatic fallback to a persistent profile (`launch_persistent_context`).
  * Full tab lifecycle management (`new_tab`, `list_tabs`, `switch_tab`, `close_tab`)
    without destroying the browser session when a single tab closes.
  * Structured live DOM exploration (`explore_page` & `get_interactive_elements`)
    returning headings, buttons, links, inputs, textareas, selects, ARIA roles,
    tables, status/alert banners, and temporary element indexes (`element_index`).
  * Semantic element interaction (`click`, `smart_click`, `type`, `smart_type`,
    `fill_form`, `scroll`, `press`) with ambiguity detection, disabled/hidden checks,
    CAPTCHA/MFA detection, confirmation gating for destructive controls, and
    closed-loop before/after state verification.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any, Optional

from core import confirm

try:
    from playwright.async_api import (
        async_playwright,
        Browser,
        BrowserContext,
        Page,
        Playwright,
        TimeoutError as PlaywrightTimeout,
    )
    _PLAYWRIGHT_OK = True
except ImportError:
    async_playwright = None
    Browser = object
    BrowserContext = object
    Page = object
    Playwright = object
    PlaywrightTimeout = TimeoutError
    _PLAYWRIGHT_OK = False

_OS = platform.system()   # "Windows" | "Darwin" | "Linux"

_BASE_DIR = Path(sys.executable).parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent
_CONFIG_PATH = _BASE_DIR / "config" / "api_keys.json"

# Destructive or high-consequence button/link keywords that require explicit human confirmation
_DESTRUCTIVE_KEYWORDS = (
    "delete", "remove", "destroy", "permanently delete", "erase", "purge",
    "drop table", "revoke", "terminate account", "close account",
    "pay now", "place order", "complete purchase", "confirm payment",
    "transfer funds", "send money", "wire transfer", "bulk delete",
)

# Keywords indicating sensitive fields whose values must never be echoed into logs
_SENSITIVE_FIELD_KEYWORDS = (
    "password", "passwd", "passcode", "pin", "secret", "token", "api_key",
    "apikey", "cvv", "cvc", "credit_card", "card_number", "ssn", "otp",
)

_LOCALHOST_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


def _load_browser_config() -> dict:
    try:
        if _CONFIG_PATH.exists():
            return json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def _is_localhost_cdp_url(cdp_url: str) -> bool:
    """Ensure CDP endpoint is strictly bound to localhost (never LAN or public internet)."""
    raw = (cdp_url or "").strip()
    if not raw:
        return False
    if "://" not in raw:
        raw = "http://" + raw
    try:
        parsed = urllib.parse.urlparse(raw)
        host = (parsed.hostname or "").lower().strip()
        return host in _LOCALHOST_HOSTS
    except Exception:
        return False


def _probe_cdp_endpoint(cdp_url: str, timeout: float = 1.2) -> bool:
    """Return True if a local Chrome DevTools Protocol endpoint is reachable."""
    if not _is_localhost_cdp_url(cdp_url):
        return False
    base = cdp_url.rstrip("/")
    if "://" not in base:
        base = "http://" + base
    version_url = f"{base}/json/version"
    try:
        req = urllib.request.Request(version_url, headers={"User-Agent": "Jarvis-CDP-Probe/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8", errors="ignore"))
                return bool(data.get("webSocketDebuggerUrl") or data.get("Browser"))
    except Exception:
        pass
    return False


def get_cdp_launch_instructions(port: int = 9222) -> str:
    """Instructions for starting a dedicated automation Chrome instance with localhost CDP."""
    profile_dir = Path.home() / ".jarvis_profiles" / "chrome_cdp"
    if _OS == "Windows":
        return (
            f'To attach to a running Chrome over localhost CDP, launch Chrome with:\n'
            f'  chrome.exe --remote-debugging-port={port} --remote-debugging-address=127.0.0.1 '
            f'--user-data-dir="{profile_dir}"'
        )
    return (
        f'To attach to a running Chrome over localhost CDP, launch Chrome with:\n'
        f'  google-chrome --remote-debugging-port={port} --remote-debugging-address=127.0.0.1 '
        f'--user-data-dir="{profile_dir}"'
    )


def _normalize_url(url: str) -> str:
    """
    Bare words like "instagram" -> "https://instagram.com"
    Domains like "instagram.com" -> "https://instagram.com"
    Full URLs (http://, https://, file://, data:, about:) pass through unchanged.
    """
    url = (url or "").strip()
    if not url:
        return "about:blank"
    if "://" in url or url.startswith(("about:", "data:", "javascript:")):
        return url
    if "." not in url and not url.startswith("localhost"):
        url = url + ".com"
    return "https://" + url


def _user_agent() -> str:
    if _OS == "Windows":
        return (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/124.0.0.0 Safari/537.36"
        )
    if _OS == "Darwin":
        return (
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
            "AppleWebKit/537.36 (KHTML, like Gecko) "
            "Chrome/124.0.0.0 Safari/537.36"
        )
    return (
        "Mozilla/5.0 (X11; Linux x86_64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    )


def _real_profile_dir(browser: str) -> str:
    home  = Path.home()
    local = os.environ.get("LOCALAPPDATA", "")
    roam  = os.environ.get("APPDATA", "")

    candidates: list[Path] = []

    if _OS == "Windows":
        m = {
            "chrome":   [Path(local) / "Google"          / "Chrome"          / "User Data"],
            "edge":     [Path(local) / "Microsoft"        / "Edge"            / "User Data"],
            "brave":    [Path(local) / "BraveSoftware"    / "Brave-Browser"   / "User Data"],
            "vivaldi":  [Path(local) / "Vivaldi"          / "User Data"],
            "opera":    [Path(roam)  / "Opera Software"   / "Opera Stable",
                         Path(local) / "Opera Software"   / "Opera Stable"],
            "operagx":  [Path(roam)  / "Opera Software"   / "Opera GX Stable",
                         Path(local) / "Opera Software"   / "Opera GX Stable"],
        }
        candidates = m.get(browser, [])

    elif _OS == "Darwin":
        lib = home / "Library" / "Application Support"
        m = {
            "chrome":   [lib / "Google"             / "Chrome"],
            "edge":     [lib / "Microsoft Edge"],
            "brave":    [lib / "BraveSoftware"       / "Brave-Browser"],
            "vivaldi":  [lib / "Vivaldi"],
            "opera":    [lib / "com.operasoftware.Opera"],
            "operagx":  [lib / "com.operasoftware.OperaGX"],
        }
        candidates = m.get(browser, [])

    elif _OS == "Linux":
        cfg = home / ".config"
        m = {
            "chrome":   [cfg / "google-chrome", cfg / "chromium"],
            "edge":     [cfg / "microsoft-edge"],
            "brave":    [cfg / "BraveSoftware" / "Brave-Browser"],
            "vivaldi":  [cfg / "vivaldi"],
            "opera":    [cfg / "opera"],
            "operagx":  [cfg / "opera-gx"],
        }
        candidates = m.get(browser, [])

    for p in candidates:
        if p.exists():
            print(f"[Browser] ✅ Real profile found for {browser}: {p}")
            return str(p)

    fallback = home / ".jarvis_profiles" / browser
    fallback.mkdir(parents=True, exist_ok=True)
    print(f"[Browser] ⚠️  Real profile not found for {browser}, using: {fallback}")
    return str(fallback)


def _firefox_profile_dir() -> Optional[str]:
    home = Path.home()

    if _OS == "Windows":
        base = Path(os.environ.get("APPDATA", "")) / "Mozilla" / "Firefox"
    elif _OS == "Darwin":
        base = home / "Library" / "Application Support" / "Firefox"
    else:
        base = home / ".mozilla" / "firefox"

    ini = base / "profiles.ini"
    if not ini.exists():
        return None

    current: dict[str, str] = {}
    default_path: Optional[str] = None

    for line in ini.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = line.strip()
        if line.startswith("["):
            p = current.get("Path", "")
            if p and current.get("Default") == "1":
                is_rel = current.get("IsRelative", "1") == "1"
                default_path = str(base / p) if is_rel else p
            current = {}
        elif "=" in line:
            k, _, v = line.partition("=")
            current[k.strip()] = v.strip()

    p = current.get("Path", "")
    if p and current.get("Default") == "1":
        is_rel = current.get("IsRelative", "1") == "1"
        default_path = str(base / p) if is_rel else p

    if default_path and Path(default_path).exists():
        print(f"[Browser] Firefox real profile: {default_path}")
        return default_path
    return None


def _find_opera_windows() -> Optional[str]:
    local  = os.environ.get("LOCALAPPDATA", "")
    prog   = os.environ.get("PROGRAMFILES", "")
    prog86 = os.environ.get("PROGRAMFILES(X86)", "")

    candidates = [
        Path(local)  / "Programs" / "Opera"    / "opera.exe",
        Path(local)  / "Programs" / "Opera GX" / "opera.exe",
        Path(prog)   / "Opera"    / "opera.exe",
        Path(prog86) / "Opera"    / "opera.exe",
    ]
    for p in candidates:
        if p.exists():
            print(f"[Browser] Opera found at: {p}")
            return str(p)

    try:
        import winreg
        keys = [
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\opera.exe",
            r"SOFTWARE\Clients\StartMenuInternet\OperaStable\shell\open\command",
            r"SOFTWARE\Clients\StartMenuInternet\OperaGXStable\shell\open\command",
            r"SOFTWARE\Clients\StartMenuInternet\opera\shell\open\command",
        ]
        for key_path in keys:
            for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
                try:
                    k   = winreg.OpenKey(hive, key_path)
                    val = winreg.QueryValue(k, None)
                    winreg.CloseKey(k)
                    exe = val.strip().strip('"').split('"')[0].split(" --")[0].strip()
                    if exe and Path(exe).exists():
                        print(f"[Browser] Opera found via registry: {exe}")
                        return exe
                except Exception:
                    continue
    except Exception:
        pass

    return shutil.which("opera") or None


def _find_exe_windows(prog_name: str) -> Optional[str]:
    try:
        import winreg
        paths_to_try = [
            rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{prog_name}.exe",
            rf"SOFTWARE\Clients\StartMenuInternet\{prog_name}\shell\open\command",
        ]
        for key_path in paths_to_try:
            for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
                try:
                    k   = winreg.OpenKey(hive, key_path)
                    val = winreg.QueryValue(k, None)
                    winreg.CloseKey(k)
                    exe = val.strip().strip('"').split('"')[0].split(" --")[0].strip()
                    if exe and Path(exe).exists():
                        return exe
                except Exception:
                    continue
    except Exception:
        pass
    return None


_BROWSER_SPECS: dict[str, dict] = {
    "Windows": {
        "chrome":   {"engine": "chromium", "channel": "chrome",  "bins": []},
        "edge":     {"engine": "chromium", "channel": "msedge",  "bins": []},
        "firefox":  {"engine": "firefox",  "channel": None,      "bins": ["firefox.exe"]},
        "opera":    {"engine": "chromium", "channel": None,      "bins": ["opera.exe"],  "special": "opera_windows"},
        "operagx":  {"engine": "chromium", "channel": None,      "bins": [],             "special": "opera_windows"},
        "brave":    {"engine": "chromium", "channel": None,      "bins": ["brave.exe"]},
        "vivaldi":  {"engine": "chromium", "channel": None,      "bins": ["vivaldi.exe"]},
        "safari":   None,
    },
    "Darwin": {
        "chrome":   {"engine": "chromium", "channel": "chrome",  "bins": []},
        "edge":     {"engine": "chromium", "channel": "msedge",  "bins": ["microsoft-edge"]},
        "firefox":  {"engine": "firefox",  "channel": None,      "bins": ["firefox"]},
        "opera":    {"engine": "chromium", "channel": None,      "bins": ["opera"]},
        "operagx":  {"engine": "chromium", "channel": None,      "bins": ["opera"]},
        "brave":    {"engine": "chromium", "channel": None,      "bins": ["brave browser", "brave"]},
        "vivaldi":  {"engine": "chromium", "channel": None,      "bins": ["vivaldi"]},
        "safari":   {"engine": "webkit",   "channel": None,      "bins": []},
    },
    "Linux": {
        "chrome":   {"engine": "chromium", "channel": None,
                     "bins": ["google-chrome", "google-chrome-stable", "chromium-browser", "chromium"]},
        "edge":     {"engine": "chromium", "channel": None,
                     "bins": ["microsoft-edge", "microsoft-edge-stable"]},
        "firefox":  {"engine": "firefox",  "channel": None, "bins": ["firefox"]},
        "opera":    {"engine": "chromium", "channel": None, "bins": ["opera", "opera-stable"]},
        "operagx":  {"engine": "chromium", "channel": None, "bins": ["opera", "opera-stable"]},
        "brave":    {"engine": "chromium", "channel": None, "bins": ["brave-browser", "brave"]},
        "vivaldi":  {"engine": "chromium", "channel": None, "bins": ["vivaldi-stable", "vivaldi"]},
        "safari":   None,
    },
}

_ALIASES: dict[str, str] = {
    "google chrome":   "chrome",
    "google-chrome":   "chrome",
    "chromium":        "chrome",
    "microsoft edge":  "edge",
    "ms edge":         "edge",
    "msedge":          "edge",
    "mozilla firefox": "firefox",
    "opera gx":        "operagx",
    "opera_gx":        "operagx",
}


def _resolve_browser(name: str) -> dict | None:
    name   = _ALIASES.get(name.lower().strip(), name.lower().strip())
    os_map = _BROWSER_SPECS.get(_OS, {})
    spec   = os_map.get(name)
    if spec is None:
        return None

    engine  = spec["engine"]
    channel = spec.get("channel")
    bins    = spec.get("bins", [])
    exe     = None

    if spec.get("special") == "opera_windows":
        exe = _find_opera_windows()
        if not exe:
            print(f"[Browser] ⚠️  Opera executable not found on Windows.")
        return {"engine": engine, "exe": exe, "channel": channel}

    for b in bins:
        found = shutil.which(b)
        if found:
            exe = found
            break

    if not exe and _OS == "Darwin":
        app_names = {
            "chrome":  ["Google Chrome.app"],
            "edge":    ["Microsoft Edge.app"],
            "firefox": ["Firefox.app"],
            "opera":   ["Opera.app", "Opera GX.app"],
            "brave":   ["Brave Browser.app"],
            "vivaldi": ["Vivaldi.app"],
        }
        for app in app_names.get(name, []):
            app_dir = Path("/Applications") / app / "Contents" / "MacOS"
            if app_dir.exists():
                found_bins = list(app_dir.iterdir())
                if found_bins:
                    exe = str(found_bins[0])
                    break

    if not exe and _OS == "Windows" and not channel:
        exe = _find_exe_windows(name)

    return {"engine": engine, "exe": exe, "channel": channel}


def _detect_default_browser() -> str:
    try:
        if _OS == "Windows":
            import winreg
            k = winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\Shell\Associations"
                r"\UrlAssociations\http\UserChoice",
            )
            prog_id = winreg.QueryValueEx(k, "ProgId")[0].lower()
            winreg.CloseKey(k)
            for kw in ("edge", "firefox", "opera", "brave", "vivaldi", "chrome"):
                if kw in prog_id:
                    return kw
        elif _OS == "Darwin":
            out = subprocess.run(
                ["defaults", "read",
                 "com.apple.LaunchServices/com.apple.launchservices.secure",
                 "LSHandlers"],
                capture_output=True, text=True, timeout=5,
            ).stdout.lower()
            for kw in ("firefox", "opera", "brave", "vivaldi", "safari", "chrome", "edge"):
                if kw in out:
                    return kw
        elif _OS == "Linux":
            out = subprocess.run(
                ["xdg-settings", "get", "default-web-browser"],
                capture_output=True, text=True, timeout=5,
            ).stdout.lower()
            for kw in ("firefox", "opera", "brave", "vivaldi", "chrome", "edge"):
                if kw in out:
                    return kw
    except Exception:
        pass
    return "chrome"


_SEARCH_ENGINES: dict[str, str] = {
    "google":     "https://www.google.com/search?q=",
    "bing":       "https://www.bing.com/search?q=",
    "duckduckgo": "https://duckduckgo.com/?q=",
    "yandex":     "https://yandex.com/search/?text=",
}

_MAC_APP_NAMES: dict[str, str] = {
    "chrome":  "Google Chrome",
    "edge":    "Microsoft Edge",
    "firefox": "Firefox",
    "opera":   "Opera",
    "operagx": "Opera GX",
    "brave":   "Brave Browser",
    "vivaldi": "Vivaldi",
    "safari":  "Safari",
}

_WIN_EXE_HINTS: dict[str, str] = {"chrome": "chrome", "edge": "msedge"}


def _open_native(url: str, browser_name: Optional[str]) -> str:
    """Fallback native launcher used ONLY when Playwright is not installed or explicitly requested."""
    if os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes"):
        return "Blocked: native host browser launch is disabled in multi-user mode."
    url = _normalize_url(url) if url and url.strip() else ""
    if url == "about:blank":
        url = ""
    if url:
        from actions.playwright_mcp_tool import validate_browser_url
        ok_u, err_u = validate_browser_url(url)
        if not ok_u:
            return f"Security policy blocked native browser URL: {err_u}"

    name = None
    if browser_name:
        name = _ALIASES.get(browser_name.lower().strip(), browser_name.lower().strip())
    elif not url:
        name = _detect_default_browser()

    if name:
        if _OS == "Darwin":
            app = _MAC_APP_NAMES.get(name)
            if app:
                cmd = ["open", "-a", app] + ([url] if url else [])
                try:
                    subprocess.run(cmd, check=True, timeout=10)
                    return f"Opened natively in {name}: {url}" if url else f"Opened {name} natively."
                except Exception as e:
                    print(f"[Browser] 'open -a {app}' failed ({e}), trying binary…")

        spec = _resolve_browser(name)
        exe  = spec.get("exe") if spec else None
        if not exe and _OS == "Windows":
            if name in ("opera", "operagx"):
                exe = _find_opera_windows()
            else:
                exe = _find_exe_windows(_WIN_EXE_HINTS.get(name, name))
        if exe:
            try:
                subprocess.Popen(
                    [exe, url] if url else [exe],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                return f"Opened natively in {name}: {url}" if url else f"Opened {name} natively."
            except Exception as e:
                print(f"[Browser] Native launch failed for {name}: {e}")
        print(f"[Browser] '{name}' not found — falling back to default browser.")

    if not url:
        return "Could not find a browser to open."

    try:
        if _OS == "Windows" and hasattr(os, "startfile"):
            os.startfile(url)
        elif _OS == "Darwin":
            subprocess.run(["open", url], check=True, timeout=10)
        else:
            subprocess.Popen(
                ["xdg-open", url],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        return f"Opened in your default browser: {url}"
    except Exception:
        try:
            if webbrowser.open(url):
                return f"Opened in your default browser: {url}"
        except Exception:
            pass
        return f"Could not open a browser for: {url}"


# ── JavaScript DOM Snapshot Extractor ─────────────────────────────────────────
# Executed inside page.evaluate() to inspect the live DOM safely without
# exposing sensitive field values (passwords, hidden tokens, cookies, etc.).
_DOM_EXPLORE_JS = """
(opts) => {
    const maxItems = (opts && opts.maxItems) ? opts.maxItems : 45;
    const includeHidden = Boolean(opts && opts.includeHidden);

    function isVisible(el) {
        if (!el || !el.getBoundingClientRect) return false;
        const style = window.getComputedStyle(el);
        if (!style) return false;
        if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') === 0) {
            return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
    }

    function clean(s, maxLen = 90) {
        if (!s) return '';
        const txt = String(s).replace(/\\s+/g, ' ').trim();
        return txt.length > maxLen ? txt.slice(0, maxLen) + '…' : txt;
    }

    function cssEscapeIdent(s) {
        if (window.CSS && CSS.escape) return CSS.escape(s);
        return String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
    }

    function getContextLabel(el) {
        const dialog = el.closest('[role="dialog"], dialog, .modal, [aria-modal="true"]');
        if (dialog) {
            const dTitle = dialog.getAttribute('aria-label') ||
                           (dialog.querySelector('h1,h2,h3,h4,[role="heading"]') || {}).innerText ||
                           'dialog';
            return 'dialog: ' + clean(dTitle, 40);
        }
        const form = el.closest('form');
        if (form) {
            const fName = form.getAttribute('aria-label') || form.getAttribute('name') || form.id || 'form';
            return 'form: ' + clean(fName, 40);
        }
        const nav = el.closest('nav, [role="navigation"], header, aside');
        if (nav) return 'navigation';
        return '';
    }

    function getAccessibleLabel(el) {
        const aria = el.getAttribute('aria-label');
        if (aria) return clean(aria);
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
            const parts = labelledBy.split(/\\s+/).map(id => {
                const ref = document.getElementById(id);
                return ref ? clean(ref.innerText || ref.textContent) : '';
            }).filter(Boolean);
            if (parts.length) return parts.join(' ');
        }
        if (el.id) {
            const lbl = document.querySelector(`label[for="${cssEscapeIdent(el.id)}"]`);
            if (lbl) return clean(lbl.innerText || lbl.textContent);
        }
        const parentLbl = el.closest('label');
        if (parentLbl) return clean(parentLbl.innerText || parentLbl.textContent);
        return clean(el.getAttribute('title') || '');
    }

    function buildLocator(el, tag, role, text, label, placeholder) {
        if (el.id) {
            return `#${cssEscapeIdent(el.id)}`;
        }
        const testId = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa');
        if (testId) {
            return `[data-testid="${testId.replace(/"/g, '\\\\"')}"]`;
        }
        const nameAttr = el.getAttribute('name');
        if (nameAttr && (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button')) {
            return `${tag}[name="${nameAttr.replace(/"/g, '\\\\"')}"]`;
        }
        if (placeholder && (tag === 'input' || tag === 'textarea')) {
            return `${tag}[placeholder="${placeholder.replace(/"/g, '\\\\"')}"]`;
        }
        const aria = el.getAttribute('aria-label');
        if (aria) {
            return `${tag}[aria-label="${aria.replace(/"/g, '\\\\"')}"]`;
        }
        if (role && (text || label)) {
            return `role=${role}[name="${(label || text).replace(/"/g, '\\\\"')}"]`;
        }
        if (text && (tag === 'button' || tag === 'a')) {
            return `${tag}:has-text("${text.slice(0, 45).replace(/"/g, '\\\\"')}")`;
        }
        return tag;
    }

    // 1. Headings
    const headings = [];
    for (const h of document.querySelectorAll('h1, h2, h3, [role="heading"]')) {
        if (!includeHidden && !isVisible(h)) continue;
        const txt = clean(h.innerText || h.textContent, 100);
        if (txt && !headings.includes(txt)) {
            headings.push(txt);
            if (headings.length >= 15) break;
        }
    }

    // 2. Alerts, status banners & dialogs
    const alerts = [];
    for (const a of document.querySelectorAll('[role="alert"], [role="status"], [role="dialog"], dialog[open], .alert, .toast, .notification, .error-message, .success-message')) {
        if (!includeHidden && !isVisible(a)) continue;
        const txt = clean(a.innerText || a.textContent, 140);
        if (txt && !alerts.includes(txt)) {
            alerts.push(txt);
            if (alerts.length >= 8) break;
        }
    }

    // 3. Tables & column headers
    const tables = [];
    for (const tbl of document.querySelectorAll('table, [role="table"], [role="grid"]')) {
        if (!includeHidden && !isVisible(tbl)) continue;
        const headers = [];
        for (const th of tbl.querySelectorAll('th, [role="columnheader"]')) {
            const hTxt = clean(th.innerText || th.textContent, 50);
            if (hTxt) headers.push(hTxt);
        }
        const rows = tbl.querySelectorAll('tbody tr, [role="row"]').length;
        if (headers.length || rows > 0) {
            tables.push({ columns: headers.slice(0, 12), row_count: rows });
            if (tables.length >= 5) break;
        }
    }

    // 4. Interactive elements
    const selector = [
        'button', 'a[href]', 'input:not([type="hidden"])', 'textarea', 'select',
        '[role="button"]', '[role="link"]', '[role="menuitem"]', '[role="tab"]',
        '[role="checkbox"]', '[role="switch"]', '[role="combobox"]',
        '[role="searchbox"]', '[role="textbox"]', '[role="option"]'
    ].join(', ');

    const rawNodes = Array.from(document.querySelectorAll(selector));
    const elements = [];
    const seenSet = new Set();

    for (const el of rawNodes) {
        if (seenSet.has(el)) continue;
        seenSet.add(el);
        const vis = isVisible(el);
        if (!includeHidden && !vis) continue;

        const tag = (el.tagName || '').toLowerCase();
        const inputType = (el.getAttribute('type') || (tag === 'input' ? 'text' : '')).toLowerCase();
        const role = (el.getAttribute('role') || (
            tag === 'a' ? 'link' :
            tag === 'button' ? 'button' :
            tag === 'select' ? 'combobox' :
            (tag === 'input' && (inputType === 'button' || inputType === 'submit')) ? 'button' :
            (tag === 'input' && inputType === 'search') ? 'searchbox' :
            (tag === 'input' || tag === 'textarea') ? 'textbox' : tag
        )).toLowerCase();

        const label = getAccessibleLabel(el);
        const placeholder = clean(el.getAttribute('placeholder') || '', 70);
        let text = '';
        if (tag === 'input') {
            if (inputType === 'submit' || inputType === 'button' || inputType === 'reset') {
                text = clean(el.value || '', 70);
            }
        } else if (tag === 'select') {
            const opt = el.options && el.options[el.selectedIndex];
            text = opt ? clean(opt.text, 60) : '';
        } else if (tag !== 'textarea') {
            text = clean(el.innerText || el.textContent || '', 80);
        }

        // Skip completely unlabelled, empty decorative links/buttons
        if (!text && !label && !placeholder && !el.id && !el.getAttribute('name')) {
            continue;
        }

        const enabled = !el.disabled && el.getAttribute('aria-disabled') !== 'true';
        const locator = buildLocator(el, tag, role, text, label, placeholder);
        const context = getContextLabel(el);
        const href = tag === 'a' ? clean(el.getAttribute('href') || '', 90) : '';

        elements.push({
            index: elements.length + 1,
            tag: tag,
            role: role,
            type: inputType || tag,
            text: text,
            label: label,
            placeholder: placeholder,
            name: clean(el.getAttribute('name') || '', 50),
            id: clean(el.id || '', 50),
            href: href,
            visible: vis,
            enabled: enabled,
            locator: locator,
            context: context
        });

        if (elements.length >= maxItems) break;
    }

    // 5. Security / Auth indicators (login form or CAPTCHA/MFA challenge)
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const bodyTextLow = (document.body ? (document.body.innerText || '') : '').slice(0, 3000).toLowerCase();
    const hasCaptchaOrMfa = (
        Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="turnstile"], iframe[src*="hcaptcha"], .g-recaptcha, .cf-turnstile')) ||
        bodyTextLow.includes('verify you are human') ||
        bodyTextLow.includes('two-factor authentication') ||
        bodyTextLow.includes('enter verification code')
    );

    return {
        url: window.location.href,
        title: document.title || '',
        headings: headings,
        alerts: alerts,
        tables: tables,
        elements: elements,
        auth_required: hasPasswordInput,
        captcha_or_mfa: hasCaptchaOrMfa
    };
}
"""


def _is_destructive_target(text_or_desc: str) -> bool:
    low = (text_or_desc or "").lower().strip()
    if not low:
        return False
    return any(kw in low for kw in _DESTRUCTIVE_KEYWORDS)


def _is_sensitive_field(label_or_sel: str, field_type: str = "") -> bool:
    low = f"{label_or_sel or ''} {field_type or ''}".lower()
    return any(kw in low for kw in _SENSITIVE_FIELD_KEYWORDS)



YOUTUBE_AD_SKIPPER_SCRIPT = """
(() => {
    if (window.__riya_ad_skipper_installed) return true;
    window.__riya_ad_skipper_installed = true;

    function detectAndSkipAds() {
        try {
            // 1. Click skip ad button if visible (matches all YouTube skip button variations)
            const skipSelectors = [
                '.ytp-skip-ad-button',
                '.ytp-ad-skip-button',
                '.ytp-ad-skip-button-modern',
                'button.ytp-ad-skip-button',
                'button.ytp-ad-skip-button-modern',
                '.ytp-ad-skip-button-slot button',
                '[id^="skip-button:"] button',
                '.videoAdUiSkipButton',
                'button[class*="skip-button"]',
                '.ytp-ad-text.ytp-ad-skip-button-text',
                '.ytp-ad-preview-container',
            ];
            for (const sel of skipSelectors) {
                const btn = document.querySelector(sel);
                if (btn && (btn.offsetWidth > 0 || btn.offsetHeight > 0 || btn.getClientRects().length > 0)) {
                    btn.click();
                    console.log("[Riya] ⏭️ Auto-skipped YouTube Ad:", sel);
                    return true;
                }
            }

            // 2. Dismiss banner / overlay ads
            const closeSelectors = [
                '.ytp-ad-overlay-close-button',
                'button.ytp-ad-overlay-close-button',
                '.ytp-ad-overlay-close-container button',
            ];
            for (const sel of closeSelectors) {
                const closeBtn = document.querySelector(sel);
                if (closeBtn && (closeBtn.offsetWidth > 0 || closeBtn.offsetHeight > 0)) {
                    closeBtn.click();
                    console.log("[Riya] ✖️ Dismissed overlay ad");
                }
            }

            // 3. Fast-forward unskippable video ads to the end
            const player = document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
            const isAdShowing = player && (
                player.classList.contains('ad-showing') ||
                player.classList.contains('ad-interrupting') ||
                document.querySelector('.ytp-ad-player-overlay') !== null ||
                document.querySelector('.ad-showing') !== null
            );

            if (isAdShowing) {
                const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
                if (video && !isNaN(video.duration) && isFinite(video.duration) && video.duration > 0) {
                    const skipBtn = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, button.ytp-ad-skip-button-modern, [id^="skip-button:"] button');
                    if (skipBtn) {
                        skipBtn.click();
                    } else if (video.currentTime < video.duration - 0.5) {
                        video.playbackRate = 16.0;
                        video.currentTime = video.duration - 0.1;
                        console.log("[Riya] ⏩ Fast-forwarded unskippable ad");
                    }
                }
            }
        } catch (e) {
            // Safe ignore
        }
        return false;
    }

    // Interval every 350ms
    setInterval(detectAndSkipAds, 350);

    // Mutation observer for instant trigger when ad nodes appear
    const observer = new MutationObserver(() => detectAndSkipAds());
    observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
    });
    console.log("[Riya] 🛡️ YouTube Auto Ad-Skipper active.");
    return true;
})();
"""

class _BrowserSession:
    """
    Manages a persistent Playwright browser context on its own dedicated thread
    and asyncio event loop so all Playwright objects strictly respect thread/loop
    boundaries across tool calls.

    Supports two connection modes:
      1. `cdp_attached`: Connected to an existing localhost Chrome instance over
         CDP (`connect_over_cdp("http://127.0.0.1:9222")`) when configured or
         explicitly requested.
      2. `persistent_profile`: Managed persistent browser context via
         `launch_persistent_context` (preserving cookies and login sessions).
    """

    def __init__(
        self,
        browser_name: str,
        cdp_url: Optional[str] = None,
        headless: Optional[bool] = None,
        owner_user_id: Optional[int] = None,
    ):
        self.browser_name = _ALIASES.get(browser_name.lower().strip(), browser_name.lower().strip())
        self.owner_user_id = owner_user_id
        self._spec        = _resolve_browser(self.browser_name)
        self._cdp_url     = (cdp_url or "").strip() or None
        self._headless    = headless

        self._loop:    asyncio.AbstractEventLoop | None = None
        self._thread:  threading.Thread | None          = None
        self._ready    = threading.Event()
        self._init_err: Exception | None                = None

        self._pw:           Playwright     | None = None
        self._cdp_browser:  Browser        | None = None
        self._context:      BrowserContext | None = None
        self._page:         Page           | None = None
        self._launch_lock:  asyncio.Lock   | None = None
        self.connection_mode: str                 = "not_connected"  # "cdp_attached" | "persistent_profile"
        self.profile_path:    str                 = ""

        # Latest page snapshot cache for temporary element_index resolution
        self._last_snapshot: dict[str, Any] = {}
        self._snapshot_url:  str            = ""

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._ready.clear()
        self._init_err = None
        self._thread = threading.Thread(
            target=self._run_loop,
            daemon=True,
            name=f"BrowserThread-{self.browser_name}",
        )
        self._thread.start()
        self._ready.wait(timeout=20)
        if self._init_err is not None:
            raise RuntimeError(f"Playwright initialization failed: {self._init_err}")

    def _run_loop(self):
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._async_init())
        except Exception as e:
            self._init_err = e
        finally:
            self._ready.set()
        if self._init_err is None:
            self._loop.run_forever()

    async def _async_init(self):
        if not _PLAYWRIGHT_OK or async_playwright is None:
            raise RuntimeError("Playwright is not installed. Run: pip install playwright && playwright install chromium")
        self._pw = await async_playwright().start()

    def run(self, coro, timeout: int = 60) -> Any:
        if not self._thread or not self._thread.is_alive() or not self._loop:
            self.start()
        future = asyncio.run_coroutine_threadsafe(coro, self._loop)
        return future.result(timeout=timeout)

    def close(self):
        if self._loop and self._thread and self._thread.is_alive():
            try:
                asyncio.run_coroutine_threadsafe(self._async_close(), self._loop).result(10)
            except Exception:
                pass

    async def _async_close(self):
        # If attached over CDP to the user's running browser, disconnect cleanly
        # without closing the user's tabs or terminating their browser process.
        if self.connection_mode == "cdp_attached" and self._cdp_browser is not None:
            try:
                await self._cdp_browser.close()
            except Exception:
                pass
        elif self._context is not None:
            try:
                await self._context.close()
            except Exception:
                pass
        self._cdp_browser = None
        self._context = None
        self._page = None
        self.connection_mode = "not_connected"
        self._last_snapshot = {}

    def _invalidate_snapshot(self):
        self._last_snapshot = {}
        self._snapshot_url = ""

    async def _adopt_page(self) -> Page:
        await asyncio.sleep(0.15)
        pages = [p for p in self._context.pages if not p.is_closed()] if self._context else []
        if pages:
            return pages[-1]
        return await self._context.new_page()

    def _is_context_alive(self) -> bool:
        if self._context is None:
            return False
        try:
            if self._cdp_browser is not None and not self._cdp_browser.is_connected():
                return False
            # Touch .pages to verify connection is still alive
            _ = self._context.pages
            return True
        except Exception:
            return False

    async def _launch(self, cdp_url: Optional[str] = None):
        """
        Ensure an active browser context is connected (serialized via _launch_lock
        so concurrent requests never spawn duplicate browser instances).
        """
        if self._launch_lock is None:
            self._launch_lock = asyncio.Lock()
        async with self._launch_lock:
            await self._launch_unlocked(cdp_url=cdp_url)

    async def _launch_unlocked(self, cdp_url: Optional[str] = None):
        """
        Tries localhost CDP attachment first (if configured or requested),
        then falls back to a managed persistent Playwright profile.
        """
        if self._is_context_alive():
            return

        # Clean up any stale references from a previously closed browser window
        self._context = None
        self._cdp_browser = None
        self._page = None

        if self._pw is None:
            self._pw = await async_playwright().start()

        if self._spec is None:
            raise RuntimeError(
                f"Browser '{self.browser_name}' is not supported on {_OS}."
            )

        cfg = _load_browser_config()
        effective_cdp = (
            (cdp_url or "").strip()
            or self._cdp_url
            or os.environ.get("JARVIS_CHROME_CDP_URL", "").strip()
            or str(cfg.get("chrome_cdp_url") or cfg.get("browser_cdp_url") or "").strip()
        )
        auto_cdp = bool(cfg.get("chrome_cdp_attach", False))
        if not effective_cdp and auto_cdp and self.browser_name in ("chrome", "edge", "brave"):
            effective_cdp = "http://127.0.0.1:9222"

        engine_name = self._spec["engine"]
        exe         = self._spec["exe"]
        channel     = self._spec["channel"]
        engine_obj  = getattr(self._pw, engine_name)

        # ── 1. Optional Localhost CDP Attachment (Chromium family only; DISABLED in multi-user mode) ──────
        _multi_user_block_cdp = (
            self.owner_user_id is not None
            or os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
        )
        if effective_cdp and engine_name == "chromium" and not _multi_user_block_cdp:
            if not _is_localhost_cdp_url(effective_cdp):
                print(f"[Browser] ⚠️ Refusing non-localhost CDP endpoint '{effective_cdp}' for security.")
            elif _probe_cdp_endpoint(effective_cdp):
                try:
                    cdp_endpoint = effective_cdp if "://" in effective_cdp else f"http://{effective_cdp}"
                    browser = await engine_obj.connect_over_cdp(cdp_endpoint, timeout=10_000)
                    contexts = browser.contexts
                    self._cdp_browser = browser
                    self._context = contexts[0] if contexts else await browser.new_context(no_viewport=True)
                    self._page = await self._adopt_page()
                    self.connection_mode = "cdp_attached"
                    self.profile_path = cdp_endpoint
                    print(f"[Browser] 🔗 Attached to existing {self.browser_name} via localhost CDP ({cdp_endpoint})")
                    return
                except Exception as cdp_err:
                    print(f"[Browser] ⚠️ CDP attach to {effective_cdp} failed ({cdp_err}) — falling back to persistent profile.")
            else:
                print(
                    f"[Browser] ℹ️ Local CDP endpoint {effective_cdp} not listening — "
                    f"launching managed persistent {self.browser_name} profile instead."
                )

        # ── 2. Managed Persistent Profile Context ────────────────────────────
        is_headless = (
            self._headless
            if self._headless is not None
            else bool(cfg.get("browser_headless", False))
        )

        multi_user_iso = (
            self.owner_user_id is not None
            or os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
        )
        profile_root = (
            Path.home() / ".jarvis_profiles" / f"u_{self.owner_user_id}"
            if self.owner_user_id is not None
            else Path.home() / ".jarvis_profiles"
        )
        profile_root.mkdir(parents=True, exist_ok=True)

        if engine_name == "firefox":
            ff_isolated = str(profile_root / "firefox_jarvis")
            Path(ff_isolated).mkdir(parents=True, exist_ok=True)
            profile = ff_isolated if multi_user_iso else (_firefox_profile_dir() or ff_isolated)
            kwargs: dict = {
                "headless":    is_headless,
                "slow_mo":     0,
                "viewport":    None if not is_headless else {"width": 1280, "height": 800},
                "no_viewport": not is_headless,
                "timeout":     25_000,
            }
            if exe:
                kwargs["executable_path"] = exe
            try:
                self._context = await engine_obj.launch_persistent_context(profile, **kwargs)
                self.profile_path = profile
            except Exception as e:
                print(f"[Browser] Firefox profile unavailable ({e}), using isolated JARVIS profile")
                self._context = await engine_obj.launch_persistent_context(ff_isolated, **kwargs)
                self.profile_path = ff_isolated

            self._page = await self._adopt_page()
            self.connection_mode = "persistent_profile"
            print(f"[Browser] ✅ Firefox launched (mode={self.connection_mode})")
            return

        if engine_name == "webkit":
            safari_profile = str(profile_root / "safari")
            Path(safari_profile).mkdir(parents=True, exist_ok=True)
            kwargs = {
                "headless":    is_headless,
                "slow_mo":     0,
                "viewport":    None if not is_headless else {"width": 1280, "height": 800},
                "no_viewport": not is_headless,
                "timeout":     25_000,
            }
            self._context = await engine_obj.launch_persistent_context(safari_profile, **kwargs)
            self._page = await self._adopt_page()
            self.connection_mode = "persistent_profile"
            self.profile_path = safari_profile
            print(f"[Browser] ✅ Safari launched (mode={self.connection_mode})")
            return

        # Chromium-based browsers (Chrome, Edge, Brave, Opera, Vivaldi)
        jarvis_profile = str(profile_root / self.browser_name)
        Path(jarvis_profile).mkdir(parents=True, exist_ok=True)
        if multi_user_iso:
            # In multi-user mode, NEVER fall back to the host OS user's real browser profile!
            ordered_profiles = [jarvis_profile]
        else:
            prefer_real = bool(cfg.get("browser_use_system_profile", False))
            real_profile = _real_profile_dir(self.browser_name)
            profile_candidates = [real_profile, jarvis_profile] if prefer_real else [jarvis_profile, real_profile]
            seen_p: set[str] = set()
            ordered_profiles = []
            for p_cand in profile_candidates:
                if p_cand not in seen_p:
                    seen_p.add(p_cand)
                    ordered_profiles.append(p_cand)

        base_args = [
            "--disable-blink-features=AutomationControlled",
            "--no-first-run",
            "--disable-default-apps",
            "--no-default-browser-check",
        ]
        if not is_headless:
            base_args.insert(0, "--start-maximized")
        if _OS == "Linux" and is_headless:
            base_args.extend(["--no-sandbox", "--disable-dev-shm-usage"])

        kwargs = {
            "headless":    is_headless,
            "slow_mo":     0,
            "viewport":    None if not is_headless else {"width": 1280, "height": 800},
            "no_viewport": not is_headless,
            "timeout":     25_000,
            "args":        base_args,
        }

        if exe:
            kwargs["executable_path"] = exe
        elif channel:
            kwargs["channel"] = channel

        last_err = None
        for prof in ordered_profiles:
            try:
                self._context = await engine_obj.launch_persistent_context(prof, **kwargs)
                self._page = await self._adopt_page()
                self.connection_mode = "persistent_profile"
                self.profile_path = prof
                print(f"[Browser] ✅ Launched [{self.browser_name}] (mode={self.connection_mode}, profile={prof})")
                return
            except Exception as e:
                last_err = e
                print(f"[Browser] ⚠️ Launch attempt with profile '{prof}' failed: {e}")
                # If channel="chrome" or "msedge" failed because only bundled Playwright Chromium is present,
                # retry without channel constraint.
                if "channel" in kwargs:
                    fallback_kw = dict(kwargs)
                    fallback_kw.pop("channel", None)
                    try:
                        self._context = await engine_obj.launch_persistent_context(prof, **fallback_kw)
                        self._page = await self._adopt_page()
                        self.connection_mode = "persistent_profile"
                        self.profile_path = prof
                        print(f"[Browser] ✅ Launched [{self.browser_name} via bundled Chromium] (profile={prof})")
                        return
                    except Exception as e_fb:
                        last_err = e_fb

        raise RuntimeError(f"Could not launch {self.browser_name}: {last_err}")

    async def _get_page(self, cdp_url: Optional[str] = None) -> Page:
        await self._launch(cdp_url=cdp_url)
        if self._page is None or self._page.is_closed():
            pages = [p for p in self._context.pages if not p.is_closed()] if self._context else []
            if pages:
                self._page = pages[-1]
            else:
                try:
                    self._page = await self._context.new_page()
                    await asyncio.sleep(0.15)
                except Exception as exc:
                    if "closed" in str(exc).lower() or "targetclosed" in type(exc).__name__.lower():
                        # Context was closed externally by the user — reset and relaunch cleanly once.
                        print(f"[Browser] Stale closed context detected — relaunching ({exc})")
                        await self._async_close()
                        await self._launch(cdp_url=cdp_url)
                        self._page = await self._adopt_page()
                    else:
                        raise
        return self._page

    async def get_media_state(self, observe_s: float = 1.5) -> str:
        """Inspect HTML5 <video> playback state on the current page honestly (read-only).

        Checks whether a <video> element exists, whether it is paused/ended/muted/errored,
        detects consent/login walls, and samples currentTime twice across `observe_s`
        to confirm advancing playback rather than trusting paused==false alone.
        """
        if not self._is_context_alive() or self._page is None or self._page.is_closed():
            return json.dumps({"found": False, "error": "No active browser page open."})
        page = self._page
        js_read = """() => {
            const v = document.querySelector('video');
            const body = (document.body && document.body.innerText || '').slice(0, 1200).toLowerCase();
            let wall = '';
            if (location.hostname.includes('consent.youtube.com') || body.includes('before you continue to youtube')) {
                wall = 'YouTube consent screen';
            } else if (body.includes('sign in to confirm') || body.includes('confirm you\u2019re not a bot') || body.includes('not a bot')) {
                wall = 'YouTube bot/sign-in verification';
            } else if (document.querySelector('ytd-enforcement-message-view-model')) {
                wall = 'YouTube enforcement/login modal';
            }
            if (!v) {
                return {found: false, url: location.href, title: document.title || '', consent_or_login: wall};
            }
            return {
                found: true,
                paused: Boolean(v.paused),
                ended: Boolean(v.ended),
                muted: Boolean(v.muted),
                volume: typeof v.volume === 'number' ? Number(v.volume.toFixed(2)) : null,
                currentTime: typeof v.currentTime === 'number' ? Number(v.currentTime.toFixed(2)) : 0,
                readyState: typeof v.readyState === 'number' ? v.readyState : 0,
                duration: (typeof v.duration === 'number' && Number.isFinite(v.duration)) ? Number(v.duration.toFixed(2)) : null,
                error: v.error ? (v.error.message || ('MediaError ' + v.error.code)) : '',
                url: location.href,
                title: document.title || '',
                consent_or_login: wall
            };
        }"""
        try:
            s1 = await page.evaluate(js_read)
            if not s1 or not s1.get("found"):
                return json.dumps(s1 or {"found": False})
            t1 = float(s1.get("currentTime") or 0.0)
            wait_s = max(0.3, min(float(observe_s or 1.5), 3.0))
            await asyncio.sleep(wait_s)
            s2 = await page.evaluate(js_read)
            t2 = float((s2 or {}).get("currentTime") or 0.0)
            advancing = (t2 > t1 + 0.2) and not bool((s2 or {}).get("paused")) and not bool((s2 or {}).get("ended"))
            out = dict(s2 or s1)
            out["t1"] = round(t1, 2)
            out["t2"] = round(t2, 2)
            out["observed_s"] = round(wait_s, 2)
            out["advancing"] = bool(advancing)
            return json.dumps(out, ensure_ascii=False)
        except Exception as exc:
            return json.dumps({"found": False, "error": f"{type(exc).__name__}: {exc}"})

    async def _capture_brief_state(self, page: Page) -> dict[str, Any]:
        """Lightweight before/after page state capture for closed-loop verification."""
        url = page.url
        title = ""
        try:
            title = await page.title()
        except Exception:
            pass
        snippet = ""
        alerts: list[str] = []
        try:
            info = await page.evaluate(
                """() => {
                    const clean = (s, n=260) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, n);
                    const al = [];
                    for (const el of document.querySelectorAll('[role="alert"], [role="status"], [role="dialog"], dialog[open], .alert, .toast, .notification, .error, .error-message, .success, .success-message')) {
                        const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : {width: 0, height: 0};
                        if (rect.width > 1 && rect.height > 1) {
                            const t = clean(el.innerText || el.textContent, 120);
                            if (t && !al.includes(t)) al.push(t);
                        }
                    }
                    const body = document.body ? clean(document.body.innerText || '', 320) : '';
                    return { body, alerts: al.slice(0, 5) };
                }"""
            )
            if isinstance(info, dict):
                snippet = info.get("body", "")
                alerts = info.get("alerts", [])
        except Exception:
            pass
        tab_count = len([p for p in self._context.pages if not p.is_closed()]) if self._context else 1
        return {
            "url": url,
            "title": title,
            "snippet": snippet,
            "alerts": alerts,
            "tab_count": tab_count,
        }

    async def open_session(self, url: str = "", cdp_url: Optional[str] = None) -> str:
        """Open the managed browser session (and optionally navigate to a URL)."""
        page = await self._get_page(cdp_url=cdp_url)
        mode_label = (
            f"attached via localhost CDP ({self.profile_path})"
            if self.connection_mode == "cdp_attached"
            else f"persistent automation profile ({self.browser_name})"
        )
        if url and url.strip() and url.strip() != "about:blank":
            nav_res = await self.go_to(url, cdp_url=cdp_url)
            return f"{nav_res}\nSession mode: {mode_label}"
        title = ""
        try:
            title = await page.title()
        except Exception:
            pass
        return (
            f"Opened {self.browser_name} session ({mode_label}). "
            f"Current URL: {page.url}" + (f" | Title: '{title}'" if title else "")
        )

    async def go_to(self, url: str, cdp_url: Optional[str] = None) -> str:
        url = _normalize_url(url)
        if url and url != "about:blank" and (
            self.owner_user_id is not None
            or os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
        ):
            from actions.playwright_mcp_tool import validate_browser_url
            ok_u, err_u = validate_browser_url(url)
            if not ok_u:
                return f"Security policy blocked navigation: {err_u}"
        page = await self._get_page(cdp_url=cdp_url)
        before = await self._capture_brief_state(page)
        self._invalidate_snapshot()

        async def _do_goto(p: Page) -> str:
            try:
                await p.goto(url, wait_until="domcontentloaded", timeout=30_000)
                try:
                    await p.wait_for_load_state("networkidle", timeout=3_500)
                except Exception:
                    await asyncio.sleep(0.25)
            except PlaywrightTimeout:
                pass
            except Exception as e:
                print(f"[Browser] goto exception (non-fatal): {e}")
            return p.url

        result_url = await _do_goto(page)

        if result_url in ("about:blank", "", None) and url != "about:blank":
            print(f"[Browser] Still blank after goto — retrying on fresh tab: {url}")
            try:
                new_page = await self._context.new_page()
                self._page = new_page
                page = new_page
                result_url = await _do_goto(new_page)
            except Exception as e:
                print(f"[Browser] New-tab retry failed: {e}")

        after = await self._capture_brief_state(page)
        if result_url and ("youtube.com" in result_url.lower() or "youtu.be" in result_url.lower()):
            try:
                await self.auto_skip_youtube_ads()
            except Exception:
                pass

        if result_url and (result_url != "about:blank" or url == "about:blank"):
            title_part = f" | Title: '{after['title']}'" if after.get("title") else ""
            alert_part = f" | Alerts: {'; '.join(after['alerts'])}" if after.get("alerts") else ""
            return (
                f"Navigated [{self.browser_name} / {self.connection_mode}]: "
                f"{before['url']} -> {after['url']}{title_part}{alert_part}"
            )
        return f"Navigation failed: could not load {url} (current URL: {result_url})"

    async def search(self, query: str, engine: str = "google") -> str:
        if not (query or "").strip():
            return "Please provide a search query."
        base = _SEARCH_ENGINES.get((engine or "google").lower(), _SEARCH_ENGINES["google"])
        encoded = urllib.parse.quote_plus(query.strip())
        return await self.go_to(base + encoded)

    async def explore_page(self, max_elements: int = 40, filter_text: str = "", include_hidden: bool = False) -> dict[str, Any]:
        """Extract a structured live DOM snapshot of the current page."""
        page = await self._get_page()
        try:
            await page.wait_for_load_state("domcontentloaded", timeout=5_000)
        except Exception:
            pass

        max_el = max(5, min(100, int(max_elements or 40)))
        raw_snap = await page.evaluate(
            _DOM_EXPLORE_JS,
            {"maxItems": max_el * 2 if filter_text else max_el, "includeHidden": bool(include_hidden)},
        )
        if not isinstance(raw_snap, dict):
            raw_snap = {"url": page.url, "title": "", "headings": [], "alerts": [], "tables": [], "elements": []}

        elements = raw_snap.get("elements") or []
        if filter_text and filter_text.strip():
            q = filter_text.strip().lower()
            filtered = []
            for el in elements:
                hay = " ".join(
                    str(el.get(k) or "")
                    for k in ("text", "label", "placeholder", "role", "type", "name", "id", "context")
                ).lower()
                if q in hay:
                    filtered.append(el)
            elements = filtered[:max_el]
        else:
            elements = elements[:max_el]

        # Re-index sequentially for this snapshot
        for idx, el in enumerate(elements, 1):
            el["index"] = idx

        raw_snap["elements"] = elements
        raw_snap["connection_mode"] = self.connection_mode
        raw_snap["browser"] = self.browser_name
        self._last_snapshot = raw_snap
        self._snapshot_url = raw_snap.get("url") or page.url
        return raw_snap

    def format_snapshot_report(self, snap: dict[str, Any], elements_only: bool = False) -> str:
        """Format the structured DOM snapshot into a concise, model-friendly report."""
        url = snap.get("url", "about:blank")
        title = snap.get("title", "")
        mode = snap.get("connection_mode", self.connection_mode)
        lines = [
            f"PAGE SNAPSHOT [{snap.get('browser', self.browser_name)} | {mode}]",
            f"URL: {url}",
            f"Title: {title or '(untitled)'}",
        ]

        if snap.get("captcha_or_mfa"):
            lines.append("⚠️ SECURITY CHALLENGE DETECTED: Page contains a CAPTCHA or 2FA/MFA verification prompt. Ask the user to complete it manually.")
        if snap.get("auth_required"):
            lines.append("🔒 LOGIN DETECTED: Page contains a password field. If sign-in is required, ask the user to sign in directly in the browser window.")

        if not elements_only:
            headings = snap.get("headings") or []
            if headings:
                lines.append("Headings: " + " | ".join(headings[:8]))
            alerts = snap.get("alerts") or []
            if alerts:
                lines.append("Visible Alerts/Dialogs: " + " | ".join(alerts[:5]))
            tables = snap.get("tables") or []
            for i, tbl in enumerate(tables, 1):
                cols = ", ".join(tbl.get("columns") or []) or "(no column headers)"
                lines.append(f"Table {i} ({tbl.get('row_count', 0)} rows): Columns = [{cols}]")

        elements = snap.get("elements") or []
        if not elements:
            lines.append("Interactive Elements: (none found)")
            return "\n".join(lines)

        lines.append(f"Interactive Elements ({len(elements)} shown):")
        for el in elements:
            idx = el.get("index")
            role = el.get("role") or el.get("tag") or "element"
            tag = el.get("tag", "")
            el_type = el.get("type", "")
            role_label = f"{role}" if role == tag or not el_type else f"{role}/{el_type}"

            primary_name = (
                el.get("text")
                or el.get("label")
                or el.get("placeholder")
                or el.get("name")
                or el.get("id")
                or "(unnamed)"
            )
            extras = []
            if el.get("label") and el.get("label") != primary_name:
                extras.append(f"label='{el['label']}'")
            if el.get("placeholder") and el.get("placeholder") != primary_name:
                extras.append(f"placeholder='{el['placeholder']}'")
            if el.get("context"):
                extras.append(el["context"])
            if not el.get("enabled", True):
                extras.append("DISABLED")
            extra_str = f" ({', '.join(extras)})" if extras else ""
            loc_str = el.get("locator", "")
            lines.append(f"  [{idx}] <{role_label}> \"{primary_name}\"{extra_str} -> locator: {loc_str}")

        return "\n".join(lines)

    async def _resolve_element_index(self, element_index: int) -> dict[str, Any] | None:
        page = await self._get_page()
        if not self._last_snapshot or self._snapshot_url != page.url:
            await self.explore_page(max_elements=50)
        for el in (self._last_snapshot.get("elements") or []):
            if int(el.get("index", -1)) == int(element_index):
                return el
        return None

    async def _verify_and_format_action(self, action_label: str, before: dict[str, Any], page: Page) -> str:
        """Observe post-action DOM/URL/tab state and build a verified outcome report."""
        # If a new tab/popup opened in the context, adopt the newest open page
        if self._context:
            open_pages = [p for p in self._context.pages if not p.is_closed()]
            if len(open_pages) > before.get("tab_count", 1):
                self._page = open_pages[-1]
                page = self._page

        try:
            await page.wait_for_load_state("domcontentloaded", timeout=4_000)
        except Exception:
            pass
        await asyncio.sleep(0.2)

        after = await self._capture_brief_state(page)
        changes = []
        if after["url"] != before["url"]:
            changes.append(f"URL changed: {before['url']} -> {after['url']}")
        if after["title"] != before["title"] and after["title"]:
            changes.append(f"Title changed: '{before['title']}' -> '{after['title']}'")
        if after["tab_count"] != before["tab_count"]:
            changes.append(f"Open tabs: {before['tab_count']} -> {after['tab_count']}")
        new_alerts = [a for a in after.get("alerts", []) if a not in before.get("alerts", [])]
        if new_alerts:
            changes.append(f"New alert/dialog: {'; '.join(new_alerts)}")
        elif after["snippet"] != before["snippet"]:
            changes.append("Page content updated")

        if changes:
            self._invalidate_snapshot()
            change_summary = " | ".join(changes)
        else:
            change_summary = f"Page stayed on {after['url']} (no URL/DOM transition detected)"

        return f"{action_label} | Verified state: {change_summary}"

    async def _check_locator_matches(self, loc, description: str) -> tuple[int, list[str]]:
        """Count visible matches for a Playwright locator and return (visible_count, labels)."""
        try:
            total = await loc.count()
        except Exception:
            return 0, []
        if total == 0:
            return 0, []
        vis_indices = []
        labels = []
        for i in range(min(total, 10)):
            item = loc.nth(i)
            try:
                if await item.is_visible():
                    vis_indices.append(i)
                    txt = (await item.inner_text(timeout=1_000) or "").strip()
                    if not txt:
                        txt = (
                            await item.get_attribute("aria-label")
                            or await item.get_attribute("placeholder")
                            or await item.get_attribute("name")
                            or await item.get_attribute("href")
                            or f"match #{i+1}"
                        )
                    labels.append(" ".join(str(txt).split())[:60])
            except Exception:
                continue
        return len(vis_indices), labels

    async def click(
        self,
        selector: str = None,
        text: str = None,
        element_index: int = None,
        confirmed: bool = False,
    ) -> str:
        page = await self._get_page()

        # Resolve element_index if provided
        target_label = text or selector or (f"element #{element_index}" if element_index else "")
        if element_index is not None:
            el_meta = await self._resolve_element_index(int(element_index))
            if el_meta is None:
                return f"Element index [{element_index}] not found in current page snapshot. Call explore_page first."
            if not el_meta.get("enabled", True):
                return f"Cannot click [{element_index}] '{el_meta.get('text') or el_meta.get('label')}': element is disabled."
            target_label = el_meta.get("text") or el_meta.get("label") or el_meta.get("locator") or target_label
            selector = el_meta.get("locator") or selector
            if not text and el_meta.get("text"):
                text = el_meta.get("text")

        if not selector and not text:
            return "No selector, text, or element_index provided for click."

        # Safety check: block destructive actions unless confirmed via HUD gate
        if not confirmed and _is_destructive_target(f"{text or ''} {selector or ''} {target_label}"):
            return confirm.request(
                key=f"browser_click_{target_label[:30]}",
                title=f"Click consequential browser control: '{target_label[:60]}'",
                detail=f"Page: {page.url}\nTarget: {target_label}",
                run=lambda: self.run(
                    self.click(selector=selector, text=text, element_index=element_index, confirmed=True)
                ),
            )

        before = await self._capture_brief_state(page)

        try:
            if selector and not selector.startswith("role="):
                loc = page.locator(selector)
                cnt = await loc.count()
                if cnt == 0 and text:
                    # Fallback to text locator if selector went stale
                    loc = page.get_by_text(text, exact=False)
                    cnt = await loc.count()
                if cnt == 0:
                    return f"Element not found on {page.url}: '{selector or text}'. Run explore_page to inspect current elements."

                # Check for ambiguity when clicking by text without a specific selector
                target_el = loc.first
                try:
                    if not await target_el.is_visible():
                        # Find first visible match
                        for i in range(min(cnt, 10)):
                            if await loc.nth(i).is_visible():
                                target_el = loc.nth(i)
                                break
                        else:
                            return f"Cannot click '{target_label}': element is hidden (not visible)."
                    if not await target_el.is_enabled():
                        return f"Cannot click '{target_label}': element is disabled."
                except Exception:
                    pass

                await target_el.click(timeout=8_000)
                return await self._verify_and_format_action(f"Clicked '{target_label}'", before, page)

            if text:
                # Prefer exact match first, then substring match with ambiguity check
                exact_loc = page.get_by_text(text, exact=True)
                vis_cnt, vis_labels = await self._check_locator_matches(exact_loc, text)
                if vis_cnt == 0:
                    sub_loc = page.get_by_text(text, exact=False)
                    vis_cnt, vis_labels = await self._check_locator_matches(sub_loc, text)
                    chosen_loc = sub_loc
                else:
                    chosen_loc = exact_loc

                if vis_cnt == 0:
                    return f"Element with text '{text}' not found or not visible on {page.url}."
                if vis_cnt > 1 and len(set(vis_labels)) > 1:
                    opts = ", ".join(f"'{lbl}'" for lbl in vis_labels[:5])
                    return (
                        f"Ambiguous click target '{text}' — found {vis_cnt} visible elements matching it: "
                        f"{opts}. Please specify the exact label, selector, or element_index from explore_page."
                    )

                target_el = chosen_loc.first
                for i in range(min(await chosen_loc.count(), 10)):
                    cand = chosen_loc.nth(i)
                    if await cand.is_visible():
                        target_el = cand
                        break
                if not await target_el.is_enabled():
                    return f"Cannot click '{text}': element is disabled."

                await target_el.click(timeout=8_000)
                return await self._verify_and_format_action(f"Clicked text '{text}'", before, page)

            return "No valid selector or text provided."
        except PlaywrightTimeout:
            self._invalidate_snapshot()
            return f"Click timed out on '{target_label}' ({page.url}). The element may be covered by an overlay or detached."
        except Exception as e:
            self._invalidate_snapshot()
            return f"Click error on '{target_label}': {e}"

    async def smart_click(self, description: str, element_index: int = None, confirmed: bool = False) -> str:
        """
        Click an element using semantic Playwright locators (ARIA roles, accessible labels,
        text, placeholders) with ambiguity detection and bounded fallback recovery.
        """
        if element_index is not None:
            return await self.click(element_index=element_index, confirmed=confirmed)

        description = (description or "").strip()
        if not description:
            return "Please provide an element description for smart_click."

        page = await self._get_page()
        if not confirmed and _is_destructive_target(description):
            return confirm.request(
                key=f"browser_smart_click_{description[:30]}",
                title=f"Click consequential browser control: '{description[:60]}'",
                detail=f"Page: {page.url}\nTarget description: {description}",
                run=lambda: self.run(self.smart_click(description=description, confirmed=True)),
            )

        before = await self._capture_brief_state(page)

        # 1. Check semantic ARIA roles first
        for role in ("button", "link", "menuitem", "tab", "searchbox", "textbox", "checkbox", "combobox"):
            try:
                loc = page.get_by_role(role, name=description, exact=True)
                vis_cnt, vis_labels = await self._check_locator_matches(loc, description)
                if vis_cnt == 0:
                    loc = page.get_by_role(role, name=description, exact=False)
                    vis_cnt, vis_labels = await self._check_locator_matches(loc, description)
                if vis_cnt == 0:
                    continue
                if vis_cnt > 1 and len(set(vis_labels)) > 1:
                    opts = ", ".join(f"'{lbl}'" for lbl in vis_labels[:5])
                    return (
                        f"Ambiguous '{description}' ({role}) — matches {vis_cnt} visible elements: {opts}. "
                        f"Please clarify which one or use explore_page."
                    )
                target_el = loc.first
                for i in range(min(await loc.count(), 10)):
                    if await loc.nth(i).is_visible():
                        target_el = loc.nth(i)
                        break
                if not await target_el.is_enabled():
                    return f"Cannot click ({role}) '{description}': element is disabled."
                await target_el.click(timeout=6_000)
                return await self._verify_and_format_action(f"Clicked ({role}): '{description}'", before, page)
            except Exception:
                continue

        # 2. Try label, placeholder, text, and aria/title attributes
        fallback_strategies = [
            ("label",       lambda: page.get_by_label(description, exact=False)),
            ("placeholder", lambda: page.get_by_placeholder(description, exact=False)),
            ("exact_text",  lambda: page.get_by_text(description, exact=True)),
            ("text",        lambda: page.get_by_text(description, exact=False)),
            ("attribute",   lambda: page.locator(
                f'[aria-label*="{description}" i], [title*="{description}" i], [alt*="{description}" i]'
            )),
        ]
        for strat_name, build_loc in fallback_strategies:
            try:
                loc = build_loc()
                vis_cnt, vis_labels = await self._check_locator_matches(loc, description)
                if vis_cnt == 0:
                    continue
                if vis_cnt > 1 and len(set(vis_labels)) > 1:
                    opts = ", ".join(f"'{lbl}'" for lbl in vis_labels[:5])
                    return (
                        f"Ambiguous '{description}' ({strat_name}) — matches {vis_cnt} visible elements: {opts}. "
                        f"Please clarify which one to click."
                    )
                target_el = loc.first
                for i in range(min(await loc.count(), 10)):
                    if await loc.nth(i).is_visible():
                        target_el = loc.nth(i)
                        break
                if not await target_el.is_enabled():
                    return f"Cannot click '{description}': element is disabled."
                await target_el.click(timeout=6_000)
                return await self._verify_and_format_action(f"Clicked ({strat_name}): '{description}'", before, page)
            except Exception:
                continue

        # 3. Refresh DOM snapshot and check if a matching element exists under a slightly different attribute
        snap = await self.explore_page(max_elements=40, filter_text=description)
        matches = snap.get("elements") or []
        if len(matches) == 1:
            el = matches[0]
            if not el.get("enabled", True):
                return f"Cannot click '{description}': element [{el['index']}] is disabled."
            loc_str = el.get("locator")
            if loc_str and not loc_str.startswith("role="):
                try:
                    await page.locator(loc_str).first.click(timeout=6_000)
                    return await self._verify_and_format_action(
                        f"Clicked snapshot match [{el['index']}] '{el.get('text') or el.get('label')}'",
                        before,
                        page,
                    )
                except Exception:
                    pass
        elif len(matches) > 1:
            opts = ", ".join(
                f"[{m['index']}] '{m.get('text') or m.get('label') or m.get('placeholder')}'"
                for m in matches[:5]
            )
            return f"Ambiguous '{description}' — multiple elements found on page: {opts}. Please specify which one."

        return f"Could not find visible clickable element matching '{description}' on {page.url}."

    async def _fill_and_verify_locator(
        self,
        el,
        label_desc: str,
        text: str,
        clear_first: bool = True,
        submit: bool = False,
    ) -> str:
        """Fill/type into a target locator and verify the field value without logging secrets."""
        page = await self._get_page()
        if not await el.is_visible():
            return f"Cannot type into '{label_desc}': input field is hidden."
        if not await el.is_enabled():
            return f"Cannot type into '{label_desc}': input field is disabled."

        input_type = (await el.get_attribute("type") or "").lower()
        is_secret = _is_sensitive_field(label_desc, input_type)

        try:
            if clear_first:
                await el.fill(str(text), timeout=6_000)
            else:
                await el.click(timeout=5_000)
                await el.type(str(text), delay=30)
        except Exception:
            if clear_first:
                try:
                    await el.clear(timeout=4_000)
                except Exception:
                    pass
            await el.type(str(text), delay=30)

        # Verify value was entered
        verified = False
        try:
            actual_val = await el.input_value(timeout=2_000)
            verified = (str(text) == actual_val) if clear_first else (str(text) in actual_val)
        except Exception:
            verified = True  # contenteditable or non-standard input

        display_val = "[REDACTED]" if is_secret else f"'{str(text)[:50]}'"
        status_tag = "verified" if verified else "unverified"

        if submit:
            before = await self._capture_brief_state(page)
            await el.press("Enter")
            return await self._verify_and_format_action(
                f"Typed {display_val} into '{label_desc}' ({status_tag}) and pressed Enter",
                before,
                page,
            )

        return f"Typed {display_val} into '{label_desc}' ({status_tag})."

    async def type_text(
        self,
        selector: str = None,
        text: str = "",
        clear_first: bool = True,
        element_index: int = None,
        submit: bool = False,
    ) -> str:
        page = await self._get_page()
        label_desc = selector or (f"element #{element_index}" if element_index else "focused input")

        if element_index is not None:
            el_meta = await self._resolve_element_index(int(element_index))
            if el_meta is None:
                return f"Element index [{element_index}] not found in current snapshot. Call explore_page first."
            if not el_meta.get("enabled", True):
                return f"Cannot type into [{element_index}]: field is disabled."
            selector = el_meta.get("locator") or selector
            label_desc = el_meta.get("label") or el_meta.get("placeholder") or el_meta.get("name") or label_desc

        try:
            el = page.locator(selector).first if selector else page.locator(":focus")
            if selector and await page.locator(selector).count() == 0:
                return f"Input selector '{selector}' not found on {page.url}."
            return await self._fill_and_verify_locator(
                el, label_desc, text, clear_first=clear_first, submit=submit
            )
        except Exception as e:
            return f"Type error on '{label_desc}': {e}"

    async def smart_type(
        self,
        description: str,
        text: str,
        clear_first: bool = True,
        element_index: int = None,
        submit: bool = False,
    ) -> str:
        if element_index is not None:
            return await self.type_text(
                text=text, clear_first=clear_first, element_index=element_index, submit=submit
            )

        description = (description or "").strip()
        if not description:
            return await self.type_text(text=text, clear_first=clear_first, submit=submit)

        page = await self._get_page()
        candidates = [
            ("label",       page.get_by_label(description, exact=False)),
            ("placeholder", page.get_by_placeholder(description, exact=False)),
            ("textbox",     page.get_by_role("textbox", name=description, exact=False)),
            ("searchbox",   page.get_by_role("searchbox", name=description, exact=False)),
            ("combobox",    page.get_by_role("combobox", name=description, exact=False)),
            ("attr",        page.locator(
                f'input[name*="{description}" i], textarea[name*="{description}" i], '
                f'input[aria-label*="{description}" i], textarea[aria-label*="{description}" i], '
                f'input[id*="{description}" i], textarea[id*="{description}" i]'
            )),
        ]
        # If user asked for a generic "search" or "search box", also fall back to any visible searchbox
        if "search" in description.lower():
            candidates.append(("any_searchbox", page.get_by_role("searchbox")))
            candidates.append(("search_input", page.locator('input[type="search"], input[placeholder*="search" i]')))

        for method, loc in candidates:
            try:
                vis_cnt, vis_labels = await self._check_locator_matches(loc, description)
                if vis_cnt == 0:
                    continue
                if vis_cnt > 1 and len(set(vis_labels)) > 1 and method not in ("any_searchbox", "search_input"):
                    opts = ", ".join(f"'{lbl}'" for lbl in vis_labels[:5])
                    return (
                        f"Ambiguous input field '{description}' ({method}) — matches {vis_cnt} visible inputs: {opts}. "
                        f"Please specify the exact field label or use explore_page."
                    )
                target_el = loc.first
                for i in range(min(await loc.count(), 10)):
                    if await loc.nth(i).is_visible():
                        target_el = loc.nth(i)
                        break
                return await self._fill_and_verify_locator(
                    target_el, f"{description} ({method})", text, clear_first=clear_first, submit=submit
                )
            except Exception:
                continue

        return f"Could not find visible input field matching '{description}' on {page.url}."

    async def fill_form(self, fields: dict, submit: bool = False) -> str:
        """
        Fill multiple form fields by selector, label, or placeholder and verify each field.
        Never submits the form unless `submit=True` is explicitly passed.
        """
        if not isinstance(fields, dict) or not fields:
            return "Please provide a non-empty `fields` dictionary to fill_form."

        page = await self._get_page()
        results = []
        for field_key, value in fields.items():
            key_str = str(field_key).strip()
            val_str = str(value)
            # Determine if key_str looks like a CSS/ID selector or a human field label
            is_css = key_str.startswith(("#", ".", "[")) or any(c in key_str for c in (">", "=", ":"))
            if is_css:
                res = await self.type_text(selector=key_str, text=val_str, clear_first=True, submit=False)
                if "not found" in res.lower() or "error" in res.lower():
                    res = await self.smart_type(description=key_str, text=val_str, clear_first=True, submit=False)
            else:
                res = await self.smart_type(description=key_str, text=val_str, clear_first=True, submit=False)
                if "could not find" in res.lower():
                    res = await self.type_text(selector=key_str, text=val_str, clear_first=True, submit=False)

            ok = res.startswith("Typed ")
            results.append(f"{'✓' if ok else '✗'} {key_str}: {res}")

        summary = "Form fields processed (not submitted):\n  " + "\n  ".join(results)
        if submit:
            return summary + "\nNote: Automatic form submission is disabled for safety. Review the filled fields and explicitly click the submit button when ready."
        return summary

    async def scroll(self, direction: str = "down", amount: int = 500) -> str:
        page = await self._get_page()
        try:
            amt = abs(int(amount or 500))
            d = (direction or "down").lower().strip()
            y = amt if d == "down" else (-amt if d == "up" else 0)
            x = amt if d == "right" else (-amt if d == "left" else 0)
            await page.mouse.wheel(x, y)
            await asyncio.sleep(0.15)
            scroll_pos = await page.evaluate("() => ({x: Math.round(window.scrollX), y: Math.round(window.scrollY)})")
            return f"Scrolled {d} by {amt}px (viewport scrollY={scroll_pos.get('y', 0)})."
        except Exception as e:
            return f"Scroll error: {e}"

    async def press(self, key: str) -> str:
        page = await self._get_page()
        before = await self._capture_brief_state(page)
        try:
            await page.keyboard.press(key)
            return await self._verify_and_format_action(f"Pressed key '{key}'", before, page)
        except Exception as e:
            return f"Key press error: {e}"

    async def get_text(self) -> str:
        page = await self._get_page()
        try:
            text = await page.inner_text("body")
            return text[:4_000]
        except Exception as e:
            return f"Could not get page text: {e}"

    async def get_url(self) -> str:
        page = await self._get_page()
        return page.url

    async def get_title(self) -> str:
        page = await self._get_page()
        try:
            return await page.title()
        except Exception as e:
            return f"Could not get page title: {e}"

    async def list_tabs(self) -> str:
        await self._get_page()
        pages = [p for p in self._context.pages if not p.is_closed()] if self._context else []
        if not pages:
            return "No open tabs."
        lines = [f"Open tabs in {self.browser_name} ({len(pages)}):"]
        for idx, p in enumerate(pages):
            active_mark = " ◀ active" if p == self._page else ""
            try:
                t = await p.title()
            except Exception:
                t = ""
            lines.append(f"  [{idx}] {t or '(untitled)'} — {p.url}{active_mark}")
        return "\n".join(lines)

    async def switch_tab(self, tab_index: int = None, query: str = "") -> str:
        await self._get_page()
        pages = [p for p in self._context.pages if not p.is_closed()] if self._context else []
        if not pages:
            return "No open tabs to switch to."

        target_page: Page | None = None
        if tab_index is not None:
            idx = int(tab_index)
            if 0 <= idx < len(pages):
                target_page = pages[idx]
            elif 1 <= idx <= len(pages):
                target_page = pages[idx - 1]
            else:
                return f"Invalid tab_index {tab_index}. Open tab indices are 0..{len(pages) - 1}."
        elif query and query.strip():
            q_low = query.strip().lower()
            matches = []
            for idx, p in enumerate(pages):
                try:
                    t = await p.title()
                except Exception:
                    t = ""
                if q_low in (p.url or "").lower() or q_low in (t or "").lower():
                    matches.append((idx, p, t))
            if len(matches) == 1:
                target_page = matches[0][1]
            elif len(matches) > 1:
                opts = ", ".join(f"[{i}] {t or p.url}" for i, p, t in matches)
                return f"Ambiguous tab query '{query}' — matches {len(matches)} tabs: {opts}. Specify tab_index."
            else:
                return f"No open tab matches '{query}'."
        else:
            return "Please provide tab_index or a title/URL query to switch_tab."

        self._page = target_page
        self._invalidate_snapshot()
        try:
            await target_page.bring_to_front()
        except Exception:
            pass
        title = ""
        try:
            title = await target_page.title()
        except Exception:
            pass
        return f"Switched to tab: '{title or '(untitled)'}' ({target_page.url})"

    async def new_tab(self, url: str = "") -> str:
        await self._get_page()
        new_p = await self._context.new_page()
        self._page = new_p
        self._invalidate_snapshot()
        if url and url.strip():
            return await self.go_to(url)
        return f"Opened new blank tab (total open tabs: {len([p for p in self._context.pages if not p.is_closed()])})."

    async def close_tab(self, tab_index: int = None) -> str:
        """Close the active (or specified) tab without closing the entire browser session."""
        await self._get_page()
        pages = [p for p in self._context.pages if not p.is_closed()] if self._context else []
        if not pages:
            return "No active tab to close."

        target = self._page
        if tab_index is not None:
            idx = int(tab_index)
            if 0 <= idx < len(pages):
                target = pages[idx]
            else:
                return f"Invalid tab_index {tab_index}."

        if target is None or target.is_closed():
            target = pages[-1]

        # If this is the last remaining tab in the context, open a fresh blank tab
        # BEFORE closing this one so the browser process does not exit!
        if len(pages) == 1:
            replacement = await self._context.new_page()
            await target.close()
            self._page = replacement
            self._invalidate_snapshot()
            return "Closed tab and kept browser session alive on a new blank tab."

        await target.close()
        remaining = [p for p in self._context.pages if not p.is_closed()]
        self._page = remaining[-1] if remaining else None
        self._invalidate_snapshot()
        active_url = self._page.url if self._page else "none"
        return f"Tab closed. Active tab is now: {active_url} ({len(remaining)} tab(s) open)."

    async def screenshot(self, path: str = None) -> str:
        page = await self._get_page()
        try:
            multi_user = (
                self.owner_user_id is not None
                or os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")
            )
            if multi_user:
                art_label = f"u_{int(self.owner_user_id)}" if self.owner_user_id is not None else "u_default"
                art_dir = (Path(__file__).resolve().parent.parent / "memory" / "browser_artifacts" / art_label).resolve()
                art_dir.mkdir(parents=True, exist_ok=True)
                if path:
                    cand = Path(path).expanduser()
                    save_path = (cand if cand.is_absolute() else (art_dir / cand)).resolve()
                else:
                    save_path = (art_dir / "browser_screenshot.png").resolve()
                if not save_path.is_relative_to(art_dir):
                    return "Security policy blocked screenshot path outside caller's artifacts directory."
                from core.policy_gate import is_sensitive_path
                if is_sensitive_path(save_path):
                    return "Security policy blocked writing screenshot to a sensitive path."
            elif path:
                save_path = Path(path).expanduser().resolve()
                from core.policy_gate import is_sensitive_path
                if is_sensitive_path(save_path):
                    return "Security policy blocked writing screenshot to a sensitive path."
            else:
                save_path = Path.home() / "Desktop" / "jarvis_screenshot.png"
            save_path.parent.mkdir(parents=True, exist_ok=True)
            await page.screenshot(path=str(save_path), full_page=False)
            return f"Screenshot saved: {save_path}"
        except Exception as e:
            return f"Screenshot error: {e}"

    async def back(self) -> str:
        page = await self._get_page()
        before = await self._capture_brief_state(page)
        try:
            await page.go_back(timeout=10_000)
            return await self._verify_and_format_action("Navigated back", before, page)
        except Exception as e:
            return f"Back error: {e}"

    async def forward(self) -> str:
        page = await self._get_page()
        before = await self._capture_brief_state(page)
        try:
            await page.go_forward(timeout=10_000)
            return await self._verify_and_format_action("Navigated forward", before, page)
        except Exception as e:
            return f"Forward error: {e}"

    async def reload(self) -> str:
        page = await self._get_page()
        before = await self._capture_brief_state(page)
        try:
            await page.reload(timeout=15_000)
            return await self._verify_and_format_action("Reloaded page", before, page)
        except Exception as e:
            return f"Reload error: {e}"

    async def auto_skip_youtube_ads(self) -> str:
        """Inject real-time automated YouTube ad detector & skipper into the active page and context."""
        page = await self._get_page()
        try:
            if self._context:
                try:
                    await self._context.add_init_script(YOUTUBE_AD_SKIPPER_SCRIPT)
                except Exception:
                    pass
            await page.evaluate(YOUTUBE_AD_SKIPPER_SCRIPT)
            return "YouTube Automatic Ad Detector & Skipper activated on active page."
        except Exception as e:
            return f"Could not activate YouTube ad skipper: {e}"

    async def skip_ad(self) -> str:
        """Immediately detect and skip any visible or playing YouTube ad."""
        page = await self._get_page()
        try:
            skipped = await page.evaluate(
                """() => {
                    const skipSelectors = [
                        '.ytp-skip-ad-button',
                        '.ytp-ad-skip-button',
                        '.ytp-ad-skip-button-modern',
                        'button.ytp-ad-skip-button',
                        'button.ytp-ad-skip-button-modern',
                        '.ytp-ad-skip-button-slot button',
                        '[id^="skip-button:"] button',
                        '.videoAdUiSkipButton',
                        'button[class*="skip-button"]',
                        '.ytp-ad-text.ytp-ad-skip-button-text',
                    ];
                    for (const sel of skipSelectors) {
                        const btn = document.querySelector(sel);
                        if (btn && (btn.offsetWidth > 0 || btn.offsetHeight > 0)) {
                            btn.click();
                            return 'Clicked Skip Ad button (' + sel + ')';
                        }
                    }
                    const closeSelectors = ['.ytp-ad-overlay-close-button', 'button.ytp-ad-overlay-close-button'];
                    for (const sel of closeSelectors) {
                        const btn = document.querySelector(sel);
                        if (btn && (btn.offsetWidth > 0 || btn.offsetHeight > 0)) {
                            btn.click();
                            return 'Dismissed overlay ad banner';
                        }
                    }
                    const player = document.querySelector('#movie_player') || document.querySelector('.html5-video-player');
                    if (player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'))) {
                        const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
                        if (video && isFinite(video.duration) && video.duration > 0) {
                            video.playbackRate = 16.0;
                            video.currentTime = video.duration - 0.1;
                            return 'Fast-forwarded unskippable video ad';
                        }
                    }
                    return 'No active YouTube ad detected';
                }"""
            )
            return str(skipped)
        except Exception as e:
            return f"Skip ad error: {e}"

    async def close_browser(self) -> str:
        mode = self.connection_mode
        await self._async_close()
        if mode == "cdp_attached":
            return f"Disconnected automation from {self.browser_name} (user browser window left open)."
        return f"{self.browser_name} session closed."


class _SessionRegistry:
    """Thread-safe registry managing all active browser sessions."""

    def __init__(self):
        self._sessions:        dict[str, _BrowserSession] = {}
        self._active_browser:  str                        = ""
        self._lock             = threading.Lock()
        self._last_native_url: str                        = ""

    def has(self, browser_name: str | None = None, owner_user_id: Optional[int] = None) -> bool:
        with self._lock:
            if not browser_name:
                if owner_user_id is None:
                    return bool(self._sessions)
                prefix = f"u{owner_user_id}:"
                return any(k.startswith(prefix) for k in self._sessions)
            name = _ALIASES.get(browser_name.lower().strip(), browser_name.lower().strip())
            key = self._session_key(name, owner_user_id)
            return key in self._sessions

    def note_native_url(self, url: str) -> None:
        self._last_native_url = url

    def pop_native_url(self) -> str:
        url, self._last_native_url = self._last_native_url, ""
        return url

    def _session_key(self, browser_name: str, owner_user_id: Optional[int] = None) -> str:
        return f"u{owner_user_id}:{browser_name}" if owner_user_id is not None else browser_name

    def _get_or_create(
        self,
        browser_name: str,
        cdp_url: Optional[str] = None,
        headless: Optional[bool] = None,
        owner_user_id: Optional[int] = None,
    ) -> _BrowserSession:
        key = self._session_key(browser_name, owner_user_id)
        with self._lock:
            if key not in self._sessions:
                sess = _BrowserSession(browser_name, cdp_url=cdp_url, headless=headless, owner_user_id=owner_user_id)
                sess.start()
                self._sessions[key] = sess
                print(f"[Registry] New session: {key}")
            else:
                sess = self._sessions[key]
                if cdp_url:
                    sess._cdp_url = cdp_url
                if headless is not None:
                    sess._headless = headless
                if not sess._thread or not sess._thread.is_alive():
                    sess.start()
            return sess

    def get(
        self,
        browser_name: str | None = None,
        cdp_url: Optional[str] = None,
        headless: Optional[bool] = None,
        owner_user_id: Optional[int] = None,
    ) -> _BrowserSession:
        if not browser_name:
            browser_name = self._active_browser or _detect_default_browser()
        browser_name = _ALIASES.get(browser_name.lower().strip(), browser_name.lower().strip())
        sess = self._get_or_create(browser_name, cdp_url=cdp_url, headless=headless, owner_user_id=owner_user_id)
        if owner_user_id is None:
            self._active_browser = browser_name
        return sess

    def switch(self, browser_name: str) -> str:
        browser_name = _ALIASES.get(browser_name.lower().strip(), browser_name.lower().strip())
        self._get_or_create(browser_name)
        self._active_browser = browser_name
        return f"Active browser -> {browser_name}"

    def close_one(self, browser_name: str, owner_user_id: Optional[int] = None) -> str:
        browser_name = _ALIASES.get(browser_name.lower().strip(), browser_name.lower().strip())
        key = self._session_key(browser_name, owner_user_id)
        with self._lock:
            sess = self._sessions.pop(key, None)
        if sess:
            sess.close()
            if self._active_browser in (browser_name, key):
                self._active_browser = next(iter(self._sessions), "")
            return f"{browser_name} closed."
        return f"No active session for: {browser_name}"

    def close_user_sessions(self, owner_user_id: int) -> int:
        prefix = f"u{int(owner_user_id)}:"
        with self._lock:
            keys = [k for k in self._sessions if k.startswith(prefix)]
            sessions = [self._sessions.pop(k) for k in keys]
        for s in sessions:
            try:
                s.close()
            except Exception:
                pass
        return len(sessions)

    def close_all(self) -> str:
        with self._lock:
            names    = list(self._sessions.keys())
            sessions = list(self._sessions.values())
            self._sessions.clear()
            self._active_browser = ""
        for s in sessions:
            try:
                s.close()
            except Exception:
                pass
        return "All browsers closed: " + (", ".join(names) if names else "none")

    def list_sessions(self, owner_user_id: Optional[int] = None, is_admin: bool = False) -> str:
        with self._lock:
            if not self._sessions:
                return "No active browser sessions."
            prefix = f"u{int(owner_user_id)}:" if (owner_user_id is not None and not is_admin) else ""
            lines = []
            for name, sess in self._sessions.items():
                if prefix and not name.startswith(prefix):
                    continue
                marker = " ◀ active" if name == self._active_browser else ""
                lines.append(f"  • {name} ({sess.connection_mode}){marker}")
            return ("Open browsers:\n" + "\n".join(lines)) if lines else "No active browser sessions for your account."


_registry = _SessionRegistry()


def get_shared_session(
    browser_name: str | None = None,
    cdp_url: str | None = None,
    headless: bool | None = None,
    owner_user_id: int | None = None,
) -> _BrowserSession:
    """Return a browser session scoped to owner_user_id when provided."""
    return _registry.get(browser_name=browser_name, cdp_url=cdp_url, headless=headless, owner_user_id=owner_user_id)


def get_page_snapshot(
    browser_name: str | None = None,
    max_elements: int = 40,
    filter_text: str = "",
    include_hidden: bool = False,
) -> dict[str, Any]:
    """Thread-safe helper returning the structured dict from `explore_page`."""
    sess = _registry.get(browser_name=browser_name)
    return sess.run(
        sess.explore_page(
            max_elements=max_elements,
            filter_text=filter_text,
            include_hidden=include_hidden,
        )
    )


def browser_control(
    parameters:    dict = None,
    response=None,
    player=None,
    session_memory=None,
) -> str:
    params  = parameters or {}
    action  = (params.get("action") or "open").lower().strip()
    browser = (params.get("browser") or "").lower().strip() or None
    cdp_url = (params.get("cdp_url") or "").strip() or None
    headless = params.get("headless") if isinstance(params.get("headless"), bool) else None
    result  = "Unknown action."

    raw_uid = params.get("_verified_owner_user_id")
    owner_user_id = int(raw_uid) if raw_uid is not None else None
    is_admin = bool(params.get("_is_admin", False))
    if owner_user_id is None and os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes"):
        return "Denied: browser_control requires an authenticated user context in multi-user mode."

    if action == "switch":
        target = browser or (params.get("target") or "").lower().strip()
        if owner_user_id is not None:
            result = _registry.get(browser_name=target, owner_user_id=owner_user_id).browser_name if target else "Please specify a browser."
            result = f"Active browser -> {result}" if target else result
        else:
            result = _registry.switch(target) if target else "Please specify a browser."
        _log(player, result)
        return result

    if action == "list_browsers":
        result = _registry.list_sessions(owner_user_id=owner_user_id, is_admin=is_admin)
        _log(player, result)
        return result

    if action == "close_all":
        if owner_user_id is not None and not is_admin:
            n = _registry.close_user_sessions(owner_user_id)
            result = f"Closed {n} browser session(s) for your account."
        else:
            result = _registry.close_all()
        _log(player, result)
        return result

    if action in ("close", "close_browser"):
        target = browser or (_registry._active_browser if owner_user_id is None else "chrome")
        result = _registry.close_one(target, owner_user_id=owner_user_id) if target else "No active browser session to close."
        _log(player, result)
        return result

    if action == "cdp_help":
        return get_cdp_launch_instructions()

    # If caller explicitly requested native non-automated open (`use_native=True`)
    # or Playwright is not installed in the environment, fall back to `_open_native`.
    if (params.get("use_native") is True or not _PLAYWRIGHT_OK) and action in ("open", "go_to", "search"):
        if action == "search":
            base = _SEARCH_ENGINES.get((params.get("engine") or "google").lower(), _SEARCH_ENGINES["google"])
            nav_url = base + urllib.parse.quote_plus(params.get("query", ""))
        else:
            nav_url = (params.get("url") or "").strip()
        result = _open_native(nav_url, browser)
        if result.startswith("Opened") and nav_url:
            _registry.note_native_url(_normalize_url(nav_url))
        _log(player, result)
        return result

    # ── Unified Persistent Playwright Session Execution ──────────────────────
    try:
        sess = _registry.get(browser_name=browser, cdp_url=cdp_url, headless=headless, owner_user_id=owner_user_id)
    except Exception as e:
        # Graceful degradation if Playwright cannot start
        if action in ("open", "go_to", "search"):
            nav_url = (params.get("url") or "").strip()
            if action == "search":
                base = _SEARCH_ENGINES.get((params.get("engine") or "google").lower(), _SEARCH_ENGINES["google"])
                nav_url = base + urllib.parse.quote_plus(params.get("query", ""))
            fallback_res = _open_native(nav_url, browser)
            result = f"Playwright session unavailable ({e}); {fallback_res}"
        else:
            result = f"Could not start browser session: {e}"
        _log(player, result)
        return result

    try:
        last_native = _registry.pop_native_url()
        if last_native and action not in ("open", "go_to", "search", "new_tab"):
            try:
                sess.run(sess.go_to(last_native))
            except Exception as e:
                print(f"[Browser] Could not resume last native URL ({last_native}): {e}")

        if action == "open":
            result = sess.run(sess.open_session(params.get("url", ""), cdp_url=cdp_url))
        elif action == "go_to":
            result = sess.run(sess.go_to(params.get("url", ""), cdp_url=cdp_url))
        elif action == "search":
            result = sess.run(sess.search(params.get("query", ""), params.get("engine", "google")))
        elif action in ("explore", "explore_page"):
            snap = sess.run(
                sess.explore_page(
                    max_elements=int(params.get("max_elements", 40)),
                    filter_text=params.get("filter") or params.get("query") or params.get("description") or "",
                    include_hidden=bool(params.get("include_hidden", False)),
                )
            )
            result = sess.format_snapshot_report(snap, elements_only=False)
            if player and hasattr(player, "show_content"):
                try:
                    player.show_content("BROWSER PAGE EXPLORATION", result)
                except Exception:
                    pass
        elif action == "get_interactive_elements":
            snap = sess.run(
                sess.explore_page(
                    max_elements=int(params.get("max_elements", 40)),
                    filter_text=params.get("filter") or params.get("query") or params.get("description") or "",
                    include_hidden=bool(params.get("include_hidden", False)),
                )
            )
            result = sess.format_snapshot_report(snap, elements_only=True)
        elif action == "click":
            result = sess.run(
                sess.click(
                    selector=params.get("selector"),
                    text=params.get("text"),
                    element_index=params.get("element_index"),
                )
            )
        elif action == "smart_click":
            result = sess.run(
                sess.smart_click(
                    description=params.get("description") or params.get("text") or "",
                    element_index=params.get("element_index"),
                )
            )
        elif action == "type":
            result = sess.run(
                sess.type_text(
                    selector=params.get("selector"),
                    text=params.get("text", ""),
                    clear_first=params.get("clear_first", True),
                    element_index=params.get("element_index"),
                    submit=bool(params.get("submit", False)),
                )
            )
        elif action == "smart_type":
            result = sess.run(
                sess.smart_type(
                    description=params.get("description") or params.get("selector") or "",
                    text=params.get("text", ""),
                    clear_first=params.get("clear_first", True),
                    element_index=params.get("element_index"),
                    submit=bool(params.get("submit", False)),
                )
            )
        elif action == "fill_form":
            result = sess.run(
                sess.fill_form(
                    fields=params.get("fields", {}),
                    submit=bool(params.get("submit", False)),
                )
            )
        elif action == "scroll":
            result = sess.run(
                sess.scroll(
                    direction=params.get("direction", "down"),
                    amount=int(params.get("amount", 500)),
                )
            )
        elif action == "press":
            result = sess.run(sess.press(params.get("key", "Enter")))
        elif action == "get_text":
            result = sess.run(sess.get_text())
        elif action == "get_url":
            result = sess.run(sess.get_url())
        elif action == "get_title":
            result = sess.run(sess.get_title())
        elif action == "new_tab":
            result = sess.run(sess.new_tab(params.get("url", "")))
        elif action == "list_tabs":
            result = sess.run(sess.list_tabs())
        elif action == "switch_tab":
            result = sess.run(
                sess.switch_tab(
                    tab_index=params.get("tab_index"),
                    query=params.get("query") or params.get("url") or params.get("text") or "",
                )
            )
        elif action == "close_tab":
            result = sess.run(sess.close_tab(tab_index=params.get("tab_index")))
        elif action == "screenshot":
            result = sess.run(sess.screenshot(params.get("path")))
        elif action == "back":
            result = sess.run(sess.back())
        elif action == "forward":
            result = sess.run(sess.forward())
        elif action == "reload":
            result = sess.run(sess.reload())
        elif action in ("skip_ad", "skip_youtube_ad"):
            result = sess.run(sess.skip_ad())
        elif action in ("auto_skip_youtube_ads", "skip_youtube_ads", "enable_ad_skipper"):
            result = sess.run(sess.auto_skip_youtube_ads())
        elif action in ("get_media_state", "media_state"):
            result = sess.run(sess.get_media_state(observe_s=float(params.get("observe_s", 1.5) or 1.5)))
        else:
            result = (
                f"Unknown browser action: '{action}'. Available: open, go_to, search, "
                f"explore_page, get_interactive_elements, click, smart_click, type, smart_type, "
                f"fill_form, scroll, press, get_text, get_url, get_title, new_tab, list_tabs, "
                f"switch_tab, close_tab, screenshot, back, forward, reload, switch, list_browsers, "
                f"close_browser, close_all."
            )

    except concurrent.futures.TimeoutError:
        result = f"Browser action '{action}' timed out (60s)."
    except Exception as e:
        result = f"Browser error ({action}): {e}"

    _log(player, result)
    return result


def _log(player, text: str):
    short = str(text).splitlines()[0][:90] if text else ""
    print(f"[Browser] {short}")
    if player:
        try:
            player.write_log(f"[browser] {short[:65]}")
        except Exception:
            pass


# ── Tool declaration (auto-discovered by core/action_loader.py) ──────────────
TOOL = {
    "name": "browser_control",
    "description": (
        "Controls any web browser in a unified persistent Playwright session (or attaches to a running "
        "local Chrome over CDP). Use for: opening Chrome/browsers ('open'), navigating to websites ('go_to'), "
        "searching ('search'), inspecting headings/menus/buttons/links/inputs/tables on the current page "
        "('explore_page' or 'get_interactive_elements'), clicking real UI elements ('smart_click' or 'click'), "
        "typing into inputs ('smart_type' or 'type'), filling forms without auto-submitting ('fill_form'), "
        "managing tabs ('new_tab', 'list_tabs', 'switch_tab', 'close_tab'), scrolling, and verifying page changes."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": (
                    "open | go_to | search | explore_page | get_interactive_elements | "
                    "click | smart_click | type | smart_type | fill_form | scroll | press | "
                    "get_text | get_url | get_title | new_tab | list_tabs | switch_tab | "
                    "close_tab | screenshot | back | forward | reload | switch | "
                    "list_browsers | close | close_browser | close_all"
                ),
            },
            "browser": {
                "type": "STRING",
                "description": "Target browser: chrome | edge | firefox | opera | operagx | brave | vivaldi | safari.",
            },
            "url": {
                "type": "STRING",
                "description": "URL for open / go_to / new_tab action.",
            },
            "query": {
                "type": "STRING",
                "description": "Search query for search, filter query for explore_page, or title/URL query for switch_tab.",
            },
            "engine": {
                "type": "STRING",
                "description": "Search engine: google | bing | duckduckgo | yandex (default: google).",
            },
            "selector": {
                "type": "STRING",
                "description": "CSS or Playwright locator for click/type.",
            },
            "text": {
                "type": "STRING",
                "description": "Visible text to click, or text value to type into a field.",
            },
            "description": {
                "type": "STRING",
                "description": "Accessible name, label, placeholder, or role description for smart_click / smart_type.",
            },
            "element_index": {
                "type": "INTEGER",
                "description": "1-based element index from the most recent explore_page snapshot.",
            },
            "fields": {
                "type": "OBJECT",
                "description": "Dictionary of {field_label_or_selector: value} for fill_form.",
            },
            "submit": {
                "type": "BOOLEAN",
                "description": "Whether to press Enter after typing (default: false; forms never auto-submit unless requested).",
            },
            "tab_index": {
                "type": "INTEGER",
                "description": "Tab index for switch_tab or close_tab.",
            },
            "max_elements": {
                "type": "INTEGER",
                "description": "Max interactive elements to return in explore_page (default: 40).",
            },
            "direction": {
                "type": "STRING",
                "description": "up | down | left | right for scroll.",
            },
            "amount": {
                "type": "INTEGER",
                "description": "Scroll amount in pixels (default: 500).",
            },
            "key": {
                "type": "STRING",
                "description": "Key name for press action (e.g. Enter, Escape, Tab, F5).",
            },
            "path": {
                "type": "STRING",
                "description": "Save path for screenshot.",
            },
            "clear_first": {
                "type": "BOOLEAN",
                "description": "Clear input field before typing (default: true).",
            },
            "cdp_url": {
                "type": "STRING",
                "description": "Optional localhost Chrome DevTools Protocol endpoint (e.g. http://127.0.0.1:9222).",
            },
        },
        "required": ["action"],
    },
    "handler": browser_control,
}
