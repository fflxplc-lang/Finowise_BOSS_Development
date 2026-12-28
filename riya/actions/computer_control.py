from __future__ import annotations
from core.task_progress import emit_progress, is_task_cancelled
# computer_control.py — Windows UI Automation (UIA), Screen Vision Fallback & Verified Desktop Control

import io
import json
import platform
import random
import re
import string
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

if platform.system() == "Windows":
    _WIN_HIDE: dict = {"creationflags": subprocess.CREATE_NO_WINDOW}
else:
    _WIN_HIDE: dict = {}

try:
    import pyautogui
    pyautogui.FAILSAFE = True
    pyautogui.PAUSE = 0.05
    _PYAUTOGUI = True
except ImportError:
    pyautogui = None  # type: ignore[assignment]
    _PYAUTOGUI = False

try:
    import pyperclip
    _PYPERCLIP = True
except ImportError:
    pyperclip = None  # type: ignore[assignment]
    _PYPERCLIP = False

try:
    import pygetwindow as gw
    _PYGETWINDOW = True
except ImportError:
    gw = None  # type: ignore[assignment]
    _PYGETWINDOW = False

try:
    import psutil
    _PSUTIL = True
except ImportError:
    psutil = None  # type: ignore[assignment]
    _PSUTIL = False

try:
    from pywinauto import Application as _PywinautoApp, Desktop as _PywinautoDesktop
    from pywinauto import findwindows as _pywinauto_findwindows
    _PYWINAUTO = True
    _PYWINAUTO_IMPORT_ERROR = ""
except ImportError as _pywinauto_err:
    _PywinautoApp = None  # type: ignore[assignment]
    _PywinautoDesktop = None  # type: ignore[assignment]
    _pywinauto_findwindows = None  # type: ignore[assignment]
    _PYWINAUTO = False
    _PYWINAUTO_IMPORT_ERROR = str(_pywinauto_err)


def _base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent.parent


_BASE = _base_dir()
_CONFIG_PATH = _BASE / "config" / "api_keys.json"
_MEMORY_PATH = _BASE / "memory" / "long_term.json"

# ── Safety & Bound Constants ─────────────────────────────────────────────────
DEFAULT_MAX_CONTROLS = 40
HARD_MAX_CONTROLS = 100
MAX_CONTROL_NAME_CHARS = 120
MAX_VALUE_PREVIEW_CHARS = 80
MAX_WAIT_TIMEOUT_S = 30.0
DEFAULT_WAIT_TIMEOUT_S = 5.0
MAX_TASK_STEPS = 8
MAX_RECOVERY_ATTEMPTS = 1
SCREENSHOT_MAX_AGE_S = 5.0
MIN_VISION_CONFIDENCE = 0.70

_SENSITIVE_KEYWORDS = (
    "password", "passwd", "pwd", "passcode", "pin", "secret",
    "token", "api_key", "apikey", "private_key", "cvv", "cvc",
    "otp", "mfa", "2fa", "credit_card", "card_number", "ssn",
)

_RISKY_CONTROL_KEYWORDS = (
    "delete", "remove", "erase", "format", "uninstall", "wipe",
    "pay", "pay now", "purchase", "buy now", "checkout", "place order",
    "transfer", "wire", "send money", "send email", "send message",
    "submit order", "confirm payment", "revoke", "disable firewall",
    "reset pc", "factory reset", "shutdown", "restart", "drop table",
    "bulk delete", "permanently delete",
)

_RISKY_GOAL_KEYWORDS = (
    "delete", "remove", "erase", "format", "uninstall", "pay",
    "purchase", "checkout", "transfer", "send email", "send message",
    "change password", "disable security", "disable firewall",
    "install software", "submit payment", "submit transaction",
)

_SAFE_NAVIGATION_KEYWORDS = (
    "settings", "options", "preferences", "menu", "file", "edit",
    "view", "help", "leads", "contacts", "dashboard", "search",
    "filter", "tab", "details", "profile", "about", "open", "inspect",
)

_TEXT_INPUT_CONTROL_TYPES = {
    "edit", "document", "combobox", "textbox", "searchbox", "passwordbox", "spinner",
}


# ── Pluggable UIA Provider for Testing & Windows Execution ───────────────────
_custom_uia_provider: Any = None
_last_ui_snapshot: dict[str, Any] | None = None


def set_uia_provider(provider: Any) -> None:
    """Register a custom UIA provider (or None to restore default pywinauto backend)."""
    global _custom_uia_provider, _last_ui_snapshot
    _custom_uia_provider = provider
    _last_ui_snapshot = None


def get_uia_provider() -> Any:
    return _custom_uia_provider


def get_last_ui_snapshot() -> dict[str, Any] | None:
    return _last_ui_snapshot


# ── Helpers: Config, OS, Redaction & Risk Assessment ─────────────────────────
def _load_config() -> dict:
    try:
        return json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _platform_os() -> str:
    return {"Windows": "windows", "Darwin": "mac", "Linux": "linux"}.get(
        platform.system(), "linux"
    )


def _get_os() -> str:
    return _load_config().get("os_system", _platform_os()).lower()


def _get_api_key() -> str:
    return _load_config().get("gemini_api_key", "")


def _is_sensitive_label(*labels: str | None, control_type: str = "", is_password_prop: bool = False) -> bool:
    if is_password_prop:
        return True
    if str(control_type or "").strip().lower() == "passwordbox":
        return True
    combined = " ".join(str(x or "").lower() for x in labels)
    for kw in _SENSITIVE_KEYWORDS:
        if re.search(rf"(?<![a-z0-9]){re.escape(kw)}(?![a-z0-9])", combined) or kw in combined:
            return True
    return False


def _redact_if_sensitive(text: str, is_sensitive: bool) -> str:
    if is_sensitive:
        return "[REDACTED]"
    s = str(text or "")
    return f"{s[:60]}{'…' if len(s) > 60 else ''}"


def _is_risky_desktop_action(
    control_name: str = "",
    auto_id: str = "",
    control_type: str = "",
    window_title: str = "",
    goal: str = "",
    explicit_submit: bool = False,
) -> tuple[bool, str]:
    """Evaluate whether interacting with a control or executing a desktop step is consequential."""
    c_text = f"{control_name} {auto_id}".strip().lower()
    g_text = f"{goal} {window_title}".strip().lower()

    # Pure navigation/inspection labels are safe unless paired with a destructive label
    for r_kw in _RISKY_CONTROL_KEYWORDS:
        if r_kw in c_text:
            return True, f"Consequential control detected ('{control_name or auto_id}' matches '{r_kw}')"

    if explicit_submit and any(w in c_text for w in ("submit", "save", "confirm", "finish", "apply", "send")):
        if any(k in g_text for k in ("crm", "lead", "customer", "order", "payment", "invoice", "account", "security", "transaction")):
            return True, f"Submitting consequential record/form via '{control_name or auto_id}'"

    for g_kw in _RISKY_GOAL_KEYWORDS:
        if g_kw in g_text and any(w in c_text for w in ("ok", "yes", "confirm", "apply", "submit", "save", "continue", "next")) and not any(
            s in c_text for s in ("cancel", "close", "back")
        ):
            return True, f"Goal involves consequential operation ('{g_kw}') on confirmation control '{control_name or auto_id}'"

    return False, ""


def _safe_prop(getter: Callable[[], Any], max_len: int = MAX_CONTROL_NAME_CHARS) -> str:
    """Distinguish an empty property ('<empty>') from an unavailable property ('<unavailable>')."""
    try:
        val = getter()
        if val is None:
            return "<unavailable>"
        s = str(val).strip()
        if not s:
            return "<empty>"
        if len(s) > max_len:
            return s[:max_len] + "…"
        return s
    except Exception:
        return "<unavailable>"


def _raw_prop(getter: Callable[[], Any], default: Any = "") -> Any:
    try:
        val = getter()
        return default if val is None else val
    except Exception:
        return default


def _extract_rect(ctrl: Any) -> dict[str, int] | None:
    try:
        r = ctrl.rectangle() if callable(getattr(ctrl, "rectangle", None)) else getattr(ctrl, "rect", None)
        if r is None:
            return None
        if isinstance(r, dict):
            left = int(r.get("left", 0))
            top = int(r.get("top", 0))
            right = int(r.get("right", left + int(r.get("width", 0))))
            bottom = int(r.get("bottom", top + int(r.get("height", 0))))
        else:
            left = int(getattr(r, "left", 0))
            top = int(getattr(r, "top", 0))
            right = int(getattr(r, "right", 0))
            bottom = int(getattr(r, "bottom", 0))
        return {
            "left": left,
            "top": top,
            "right": right,
            "bottom": bottom,
            "width": max(0, right - left),
            "height": max(0, bottom - top),
        }
    except Exception:
        return None


def _resolve_process_name(pid: int | None, ctrl: Any = None) -> str:
    if ctrl is not None:
        pname = _raw_prop(lambda: getattr(ctrl, "process_name", None)() if callable(getattr(ctrl, "process_name", None)) else getattr(ctrl, "process_name", None), "")
        if pname:
            return str(pname)
    if pid and _PSUTIL:
        try:
            return psutil.Process(int(pid)).name()
        except Exception:
            pass
    return "<unavailable>"


def _supported_actions_for_control(ctrl: Any, control_type: str) -> list[str]:
    actions: list[str] = []
    ct = (control_type or "").lower()
    if ct in ("button", "Splitbutton", "menuitem", "hyperlink", " headeritem"):
        actions.extend(["invoke", "click"])
    elif ct in ("edit", "document", "textbox", "searchbox", "passwordbox"):
        actions.extend(["set_text", "type_keys", "click"])
    elif ct in ("combobox",):
        actions.extend(["select", "set_text", "click"])
    elif ct in ("checkbox",):
        actions.extend(["toggle", "click"])
    elif ct in ("radiobutton", "tabitem", "listitem", "treeitem", "dataitem"):
        actions.extend(["select", "click"])
    else:
        if callable(getattr(ctrl, "invoke", None)):
            actions.append("invoke")
        if callable(getattr(ctrl, "set_edit_text", None)):
            actions.append("set_text")
        if callable(getattr(ctrl, "select", None)):
            actions.append("select")
        if callable(getattr(ctrl, "toggle", None)):
            actions.append("toggle")
        actions.append("click")
    # Deduplicate while preserving order
    seen: set[str] = set()
    return [a for a in actions if not (a in seen or seen.add(a))]


# ── Native pywinauto (backend="uia") Adapter ─────────────────────────────────
class _PywinautoUIAProvider:
    """Production Windows UI Automation provider backed by pywinauto(backend='uia')."""

    def is_available(self) -> tuple[bool, str]:
        if platform.system() != "Windows":
            return False, (
                f"Windows UI Automation requires Windows (current host OS: {platform.system()}). "
                "Available alternatives: use action='screenshot', 'screen_find', or 'screen_click'."
            )
        if not _PYWINAUTO:
            if _PYWINAUTO_IMPORT_ERROR:
                return False, (
                    f"pywinauto UIA backend unavailable ({_PYWINAUTO_IMPORT_ERROR}). "
                    "Ensure pywinauto, pywin32 (win32ui/MFC runtime), and comtypes are properly installed."
                )
            return False, (
                "pywinauto is not installed. Run in PowerShell: "
                "pip install pywinauto pywin32 comtypes"
            )
        return True, "ok"

    def list_windows(self, include_hidden: bool = False) -> list[Any]:
        desktop = _PywinautoDesktop(backend="uia")
        wins = desktop.windows(visible_only=not include_hidden)
        return list(wins or [])

    def get_active_window(self) -> Any:
        if platform.system() == "Windows":
            try:
                import ctypes
                hwnd = ctypes.windll.user32.GetForegroundWindow()
                if hwnd:
                    app = _PywinautoApp(backend="uia").connect(handle=hwnd)
                    return app.window(handle=hwnd)
            except PermissionError as e:
                raise PermissionError(f"Active window is elevated or protected by Windows UIPI: {e}") from e
            except Exception:
                pass
        wins = self.list_windows(include_hidden=False)
        for w in wins:
            try:
                if getattr(w, "has_keyboard_focus", lambda: False)() or getattr(w, "is_active", lambda: False)():
                    return w
            except Exception:
                continue
        return wins[0] if wins else None


def _active_provider() -> Any:
    if _custom_uia_provider is not None:
        return _custom_uia_provider
    return _PywinautoUIAProvider()


def _serialize_window_summary(win: Any) -> dict[str, Any]:
    title_prop = _safe_prop(
        lambda: win.window_text() if callable(getattr(win, "window_text", None)) else getattr(win, "title", None),
        max_len=160,
    )
    pid = _raw_prop(
        lambda: win.process_id() if callable(getattr(win, "process_id", None)) else getattr(win, "process_id", None),
        None,
    )
    handle = _raw_prop(
        lambda: win.handle if hasattr(win, "handle") else (win.element_info.handle if hasattr(win, "element_info") else None),
        None,
    )
    class_name = _safe_prop(
        lambda: win.class_name() if callable(getattr(win, "class_name", None)) else getattr(win, "class_name", None),
        max_len=80,
    )
    visible = bool(_raw_prop(lambda: win.is_visible() if callable(getattr(win, "is_visible", None)) else getattr(win, "visible", True), True))
    enabled = bool(_raw_prop(lambda: win.is_enabled() if callable(getattr(win, "is_enabled", None)) else getattr(win, "enabled", True), True))
    focused = bool(_raw_prop(lambda: win.has_keyboard_focus() if callable(getattr(win, "has_keyboard_focus", None)) else getattr(win, "focused", False), False))
    rect = _extract_rect(win)
    proc_name = _resolve_process_name(pid, win)
    return {
        "title": title_prop,
        "process_name": proc_name,
        "process_id": int(pid) if pid is not None else None,
        "handle": int(handle) if handle is not None else None,
        "handle_is_temporary": True,
        "class_name": class_name,
        "visible": visible,
        "enabled": enabled,
        "focused": focused,
        "rect": rect,
    }


def _resolve_target_window(
    window_title: str | None = None,
    process_name: str | None = None,
    process_id: int | None = None,
    handle: int | None = None,
    include_hidden: bool = False,
) -> tuple[Any | None, dict[str, Any]]:
    """Resolve the target window safely, detecting missing, ambiguous, or elevated windows."""
    provider = _active_provider()
    ok, reason = provider.is_available()
    if not ok:
        return None, {
            "status": "unavailable",
            "error": reason,
            "alternatives": ["screenshot", "screen_find", "screen_click"],
        }

    try:
        all_windows = provider.list_windows(include_hidden=include_hidden)
    except PermissionError as e:
        return None, {
            "status": "access_denied",
            "error": f"Access denied while enumerating Windows UI Automation tree (elevated/protected window): {e}",
        }
    except Exception as e:
        return None, {
            "status": "error",
            "error": f"Failed to enumerate desktop windows via UIA: {e}",
        }

    # If no filter specified, inspect the active foreground window
    if not window_title and not process_name and process_id is None and handle is None:
        try:
            active_win = provider.get_active_window()
        except PermissionError as e:
            return None, {
                "status": "access_denied",
                "error": f"Active window is running with elevated privileges (Administrator) and cannot be inspected: {e}",
            }
        except Exception as e:
            return None, {
                "status": "error",
                "error": f"Could not access the active window: {e}",
            }
        if active_win is None:
            return None, {
                "status": "not_found",
                "error": "No active foreground window found.",
            }
        if getattr(active_win, "is_elevated_inaccessible", False):
            return None, {
                "status": "access_denied",
                "error": "Active window is running with elevated privileges (Administrator) or protected by Windows UIPI.",
            }
        return active_win, {"status": "ok"}

    # Filtered window lookup
    exact_matches: list[tuple[Any, dict[str, Any]]] = []
    partial_matches: list[tuple[Any, dict[str, Any]]] = []
    wt_query = (window_title or "").strip().lower()
    pn_query = (process_name or "").strip().lower()

    for w in all_windows:
        try:
            if getattr(w, "is_closed", False):
                continue
        except Exception:
            continue
        meta = _serialize_window_summary(w)
        if not include_hidden and not meta["visible"]:
            continue

        if handle is not None:
            if meta["handle"] == int(handle):
                exact_matches.append((w, meta))
            continue

        if process_id is not None:
            if meta["process_id"] != int(process_id):
                continue
            if not wt_query and not pn_query:
                exact_matches.append((w, meta))
                continue

        title_raw = "" if meta["title"] in ("<empty>", "<unavailable>") else meta["title"].lower()
        proc_raw = "" if meta["process_name"] in ("<empty>", "<unavailable>") else meta["process_name"].lower()

        if pn_query:
            proc_stem = proc_raw[:-4] if proc_raw.endswith(".exe") else proc_raw
            q_stem = pn_query[:-4] if pn_query.endswith(".exe") else pn_query
            if proc_raw != pn_query and proc_stem != q_stem and q_stem not in proc_raw:
                continue

        if wt_query:
            if title_raw == wt_query:
                exact_matches.append((w, meta))
            elif wt_query in title_raw:
                partial_matches.append((w, meta))
        else:
            exact_matches.append((w, meta))

    candidates = exact_matches if exact_matches else partial_matches

    if not candidates:
        available = [
            f"'{m['title']}' (process={m['process_name']}, pid={m['process_id']}, handle={m['handle']})"
            for m in (_serialize_window_summary(w) for w in all_windows[:10])
            if m["visible"] and m["title"] not in ("<empty>", "<unavailable>")
        ]
        avail_str = ", ".join(available) if available else "none"
        target_desc = window_title or process_name or f"pid={process_id}" or f"handle={handle}"
        return None, {
            "status": "not_found",
            "error": (
                f"Target window '{target_desc}' was not found or has closed. "
                f"Currently visible windows: {avail_str}"
            ),
            "available_windows": available,
        }

    if len(candidates) > 1:
        options = [
            {
                "title": m["title"],
                "process_name": m["process_name"],
                "process_id": m["process_id"],
                "handle": m["handle"],
            }
            for _, m in candidates
        ]
        opt_str = "; ".join(
            f"'{o['title']}' (process={o['process_name']}, pid={o['process_id']}, handle={o['handle']})"
            for o in options
        )
        return None, {
            "status": "ambiguous_window",
            "error": (
                f"Multiple windows ({len(candidates)}) match '{window_title or process_name}': {opt_str}. "
                "Please clarify the exact window title, process_id, or handle instead of guessing."
            ),
            "candidates": options,
        }

    chosen_win, chosen_meta = candidates[0]
    if getattr(chosen_win, "is_elevated_inaccessible", False):
        return None, {
            "status": "access_denied",
            "error": (
                f"Window '{chosen_meta['title']}' is running with elevated privileges (Administrator) "
                "or is protected by Windows UIPI, so its controls cannot be inspected."
            ),
        }

    return chosen_win, {"status": "ok", "window": chosen_meta}


def _iter_window_controls(win: Any) -> tuple[list[Any], int]:
    """Return raw child controls from a window, tracking count of inaccessible controls."""
    skipped_inaccessible = 0
    raw_list: list[Any] = []
    try:
        if callable(getattr(win, "descendants", None)):
            items = win.descendants()
        elif callable(getattr(win, "children", None)):
            items = win.children()
        elif isinstance(getattr(win, "controls", None), list):
            items = win.controls
        else:
            items = []
        for item in items:
            try:
                if getattr(item, "is_inaccessible", False):
                    skipped_inaccessible += 1
                    continue
                raw_list.append(item)
            except Exception:
                skipped_inaccessible += 1
    except PermissionError:
        raise
    except Exception:
        skipped_inaccessible += 1
    return raw_list, skipped_inaccessible


def _read_control_value_preview(ctrl: Any, control_type: str, is_sensitive: bool) -> str | None:
    """Safely read non-sensitive control value or toggle/selection state."""
    if is_sensitive:
        return "[REDACTED]"
    ct = (control_type or "").lower()
    if ct in ("edit", "document", "combobox", "textbox", "searchbox", "spinner"):
        try:
            if callable(getattr(ctrl, "get_value", None)):
                val = ctrl.get_value()
            elif callable(getattr(ctrl, "texts", None)):
                txts = ctrl.texts()
                val = txts[0] if txts else ""
            elif hasattr(ctrl, "value"):
                val = ctrl.value
            else:
                val = None
            if val is None:
                return "<unavailable>"
            s = str(val)
            if not s:
                return "<empty>"
            return s[:MAX_VALUE_PREVIEW_CHARS] + ("…" if len(s) > MAX_VALUE_PREVIEW_CHARS else "")
        except Exception:
            return "<unavailable>"
    if ct in ("checkbox", "radiobutton"):
        try:
            if callable(getattr(ctrl, "get_toggle_state", None)):
                st = ctrl.get_toggle_state()
                return "checked" if st == 1 else ("unchecked" if st == 0 else str(st))
            if hasattr(ctrl, "checked"):
                return "checked" if bool(ctrl.checked) else "unchecked"
        except Exception:
            return "<unavailable>"
    return None


def _serialize_control(ctrl: Any, index: int) -> dict[str, Any]:
    name = _safe_prop(
        lambda: ctrl.window_text() if callable(getattr(ctrl, "window_text", None)) else getattr(ctrl, "name", None),
        max_len=MAX_CONTROL_NAME_CHARS,
    )
    control_type = _safe_prop(
        lambda: (
            ctrl.element_info.control_type
            if hasattr(ctrl, "element_info") and hasattr(ctrl.element_info, "control_type")
            else (ctrl.control_type() if callable(getattr(ctrl, "control_type", None)) else getattr(ctrl, "control_type", None))
        ),
        max_len=60,
    )
    auto_id = _safe_prop(
        lambda: (
            ctrl.element_info.automation_id
            if hasattr(ctrl, "element_info") and hasattr(ctrl.element_info, "automation_id")
            else (ctrl.automation_id() if callable(getattr(ctrl, "automation_id", None)) else getattr(ctrl, "auto_id", None))
        ),
        max_len=80,
    )
    class_name = _safe_prop(
        lambda: (
            ctrl.element_info.class_name
            if hasattr(ctrl, "element_info") and hasattr(ctrl.element_info, "class_name")
            else (ctrl.class_name() if callable(getattr(ctrl, "class_name", None)) else getattr(ctrl, "class_name", None))
        ),
        max_len=80,
    )
    visible = bool(_raw_prop(lambda: ctrl.is_visible() if callable(getattr(ctrl, "is_visible", None)) else getattr(ctrl, "visible", True), True))
    enabled = bool(_raw_prop(lambda: ctrl.is_enabled() if callable(getattr(ctrl, "is_enabled", None)) else getattr(ctrl, "enabled", True), True))
    focused = bool(_raw_prop(lambda: ctrl.has_keyboard_focus() if callable(getattr(ctrl, "has_keyboard_focus", None)) else getattr(ctrl, "focused", False), False))
    is_pwd_prop = bool(_raw_prop(lambda: ctrl.is_password() if callable(getattr(ctrl, "is_password", None)) else getattr(ctrl, "is_password", False), False))

    raw_name = "" if name in ("<empty>", "<unavailable>") else name
    raw_auto = "" if auto_id in ("<empty>", "<unavailable>") else auto_id
    raw_cls = "" if class_name in ("<empty>", "<unavailable>") else class_name
    raw_ct = "" if control_type in ("<empty>", "<unavailable>") else control_type

    is_sensitive = _is_sensitive_label(raw_name, raw_auto, raw_cls, control_type=raw_ct, is_password_prop=is_pwd_prop)
    is_risky, _ = _is_risky_desktop_action(control_name=raw_name, auto_id=raw_auto, control_type=raw_ct)

    rect = _extract_rect(ctrl)
    actions = _supported_actions_for_control(ctrl, raw_ct)
    val_preview = _read_control_value_preview(ctrl, raw_ct, is_sensitive)

    # Stable locator includes only stable identifiers actually exposed by the UI
    locator: dict[str, str] = {}
    if raw_auto:
        locator["auto_id"] = raw_auto
    if raw_name:
        locator["name"] = raw_name
    if raw_ct:
        locator["control_type"] = raw_ct
    if not locator and raw_cls:
        locator["class_name"] = raw_cls

    return {
        "index": index,
        "index_is_temporary": True,
        "control_type": control_type,
        "name": name,
        "auto_id": auto_id,
        "class_name": class_name,
        "visible": visible,
        "enabled": enabled,
        "focused": focused,
        "is_sensitive": is_sensitive,
        "is_risky": is_risky,
        "value_preview": val_preview,
        "rect": rect,
        "actions": actions,
        "locator": locator,
    }


# ── Phase 2.A: ui_inspect ────────────────────────────────────────────────────
def ui_inspect(
    window_title: str | None = None,
    process_name: str | None = None,
    process_id: int | None = None,
    handle: int | None = None,
    control_type: str | None = None,
    max_controls: int = DEFAULT_MAX_CONTROLS,
    include_hidden: bool = False,
    parameters: dict | None = None,
) -> str:
    """Inspect the active Windows application or a specifically identified application window."""
    global _last_ui_snapshot

    cap = max(1, min(int(max_controls or DEFAULT_MAX_CONTROLS), HARD_MAX_CONTROLS))
    win, info = _resolve_target_window(
        window_title=window_title,
        process_name=process_name,
        process_id=process_id,
        handle=handle,
        include_hidden=include_hidden,
    )
    if win is None:
        if isinstance(parameters, dict):
            parameters["_last_ui_snapshot"] = info
        return info.get("error", "Could not inspect window.")

    try:
        win_summary = _serialize_window_summary(win)
        raw_controls, skipped_inaccessible = _iter_window_controls(win)
    except PermissionError as e:
        err_snap = {
            "status": "access_denied",
            "error": f"Window is running with elevated privileges or protected by Windows UIPI: {e}",
        }
        if isinstance(parameters, dict):
            parameters["_last_ui_snapshot"] = err_snap
        return err_snap["error"]
    except Exception as e:
        err_snap = {
            "status": "error",
            "error": f"Failed to inspect controls in window: {e}",
        }
        if isinstance(parameters, dict):
            parameters["_last_ui_snapshot"] = err_snap
        return err_snap["error"]

    ct_filter = (control_type or "").strip().lower()
    controls_out: list[dict[str, Any]] = []
    dialogs_and_status: list[str] = []
    focused_ctrl_summary: dict[str, Any] | None = None
    total_matching = 0

    for raw_c in raw_controls:
        try:
            if getattr(raw_c, "is_stale", False):
                skipped_inaccessible += 1
                continue
            c_dict = _serialize_control(raw_c, index=len(controls_out) + 1)
        except Exception:
            skipped_inaccessible += 1
            continue

        if not include_hidden and not c_dict["visible"]:
            continue

        raw_ct = "" if c_dict["control_type"] in ("<empty>", "<unavailable>") else c_dict["control_type"].lower()
        raw_nm = "" if c_dict["name"] in ("<empty>", "<unavailable>") else c_dict["name"]

        if raw_ct in ("dialog", "window", "statusbar", "alert", " tooltip", "infobar") and raw_nm:
            if len(dialogs_and_status) < 10:
                dialogs_and_status.append(f"{c_dict['control_type']}: {raw_nm}")

        if c_dict["focused"] and focused_ctrl_summary is None:
            focused_ctrl_summary = {
                "name": c_dict["name"],
                "control_type": c_dict["control_type"],
                "auto_id": c_dict["auto_id"],
                "enabled": c_dict["enabled"],
                "is_sensitive": c_dict["is_sensitive"],
            }

        if ct_filter and raw_ct != ct_filter:
            continue

        total_matching += 1
        if len(controls_out) < cap:
            c_dict["index"] = len(controls_out) + 1
            controls_out.append(c_dict)

    snapshot = {
        "status": "ok",
        "timestamp": time.monotonic(),
        "window": win_summary,
        "focused_control": focused_ctrl_summary,
        "dialogs_and_status": dialogs_and_status,
        "controls": controls_out,
        "total_controls_found": total_matching,
        "max_controls": cap,
        "truncated": total_matching > cap,
        "skipped_inaccessible": skipped_inaccessible,
    }
    _last_ui_snapshot = snapshot
    if isinstance(parameters, dict):
        parameters["_last_ui_snapshot"] = snapshot

    # Format concise, informative summary for voice & tool output
    lines = [
        f"Window: '{win_summary['title']}' (process={win_summary['process_name']}, "
        f"pid={win_summary['process_id']}, handle={win_summary['handle']}, "
        f"visible={win_summary['visible']}, enabled={win_summary['enabled']})"
    ]
    if focused_ctrl_summary:
        lines.append(
            f"Focused control: '{focused_ctrl_summary['name']}' "
            f"({focused_ctrl_summary['control_type']}, auto_id={focused_ctrl_summary['auto_id']})"
        )
    if dialogs_and_status:
        lines.append(f"Dialogs/Status: {' | '.join(dialogs_and_status)}")

    lines.append(
        f"Accessible controls ({len(controls_out)} shown of {total_matching}"
        f"{f', {skipped_inaccessible} inaccessible skipped' if skipped_inaccessible else ''}):"
    )
    for c in controls_out:
        state_flags = []
        if not c["enabled"]:
            state_flags.append("DISABLED")
        if not c["visible"]:
            state_flags.append("HIDDEN")
        if c["focused"]:
            state_flags.append("FOCUSED")
        if c["is_sensitive"]:
            state_flags.append("SENSITIVE")
        if c["is_risky"]:
            state_flags.append("CONFIRM_REQUIRED")
        flag_str = f" [{', '.join(state_flags)}]" if state_flags else ""
        val_str = f" val={c['value_preview']}" if c["value_preview"] not in (None, "<empty>", "<unavailable>") else ""
        auto_str = f" auto_id={c['auto_id']}" if c["auto_id"] not in ("<empty>", "<unavailable>") else ""
        lines.append(
            f"  [{c['index']}] ({c['control_type']}) '{c['name']}'{auto_str}{val_str}{flag_str} "
            f"actions={','.join(c['actions'])}"
        )

    return "\n".join(lines)


# ── Matching & Closed-Loop State Capture Helpers ─────────────────────────────
def _capture_desktop_state(
    window_title: str | None = None,
    process_name: str | None = None,
    process_id: int | None = None,
    handle: int | None = None,
) -> dict[str, Any]:
    """Capture observable desktop window & control state for before/after verification."""
    provider = _active_provider()
    ok, _ = provider.is_available()
    if not ok:
        return {"available": False}

    try:
        active_win = provider.get_active_window()
        active_meta = _serialize_window_summary(active_win) if active_win is not None else {}
    except Exception:
        active_meta = {}

    win, info = _resolve_target_window(
        window_title=window_title,
        process_name=process_name,
        process_id=process_id,
        handle=handle,
    )
    if win is None:
        return {
            "available": True,
            "target_present": False,
            "active_window_title": active_meta.get("title", "<unavailable>"),
            "active_window_handle": active_meta.get("handle"),
        }

    win_meta = _serialize_window_summary(win)
    raw_ctrls, _ = _iter_window_controls(win)
    ctrl_fingerprints: list[str] = []
    dialogs: list[str] = []
    focused_name = "<none>"

    for rc in raw_ctrls[:80]:
        try:
            if getattr(rc, "is_stale", False):
                continue
            cd = _serialize_control(rc, index=0)
            if not cd["visible"]:
                continue
            val = cd["value_preview"] if not cd["is_sensitive"] else "[REDACTED]"
            ctrl_fingerprints.append(f"{cd['control_type']}:{cd['name']}:{cd['auto_id']}:{cd['enabled']}:{val}")
            if cd["focused"]:
                focused_name = f"{cd['control_type']}:{cd['name']}"
            if cd["control_type"].lower() in ("dialog", "window", "statusbar", "alert") and cd["name"] not in ("<empty>", "<unavailable>"):
                dialogs.append(f"{cd['control_type']}: {cd['name']}")
        except Exception:
            continue

    return {
        "available": True,
        "target_present": True,
        "window_title": win_meta["title"],
        "window_handle": win_meta["handle"],
        "active_window_title": active_meta.get("title", win_meta["title"]),
        "active_window_handle": active_meta.get("handle", win_meta["handle"]),
        "focused_control": focused_name,
        "dialogs": dialogs,
        "control_count": len(ctrl_fingerprints),
        "fingerprint": "|".join(ctrl_fingerprints),
    }


def _diff_desktop_states(before: dict[str, Any], after: dict[str, Any]) -> tuple[bool, list[str]]:
    """Compare before and after desktop states and return (changed: bool, changes: list[str])."""
    if not before.get("available") or not after.get("available"):
        return False, ["UIA state comparison unavailable"]

    changes: list[str] = []
    if before.get("active_window_title") != after.get("active_window_title"):
        changes.append(
            f"Active window changed: '{before.get('active_window_title')}' -> '{after.get('active_window_title')}'"
        )
    if before.get("window_title") != after.get("window_title") and after.get("window_title"):
        changes.append(
            f"Target window title changed: '{before.get('window_title')}' -> '{after.get('window_title')}'"
        )
    if before.get("target_present") and not after.get("target_present"):
        changes.append("Target window closed")

    before_dialogs = set(before.get("dialogs") or [])
    after_dialogs = set(after.get("dialogs") or [])
    new_dialogs = [d for d in (after.get("dialogs") or []) if d not in before_dialogs]
    if new_dialogs:
        changes.append(f"New dialog/status: {'; '.join(new_dialogs)}")

    if before.get("focused_control") != after.get("focused_control") and after.get("focused_control") not in (None, "<none>"):
        changes.append(f"Focus moved to {after.get('focused_control')}")

    if before.get("control_count") != after.get("control_count"):
        changes.append(
            f"Visible controls updated ({before.get('control_count')} -> {after.get('control_count')} controls)"
        )
    elif before.get("fingerprint") != after.get("fingerprint"):
        changes.append("Control state/content updated in window")

    return len(changes) > 0, changes


def _match_controls_in_window(
    win: Any,
    control_name: str | None = None,
    control_type: str | None = None,
    auto_id: str | None = None,
    class_name: str | None = None,
    control_index: int | None = None,
    include_hidden: bool = True,
) -> tuple[list[tuple[Any, dict[str, Any]]], str | None]:
    """Find matching controls in `win` and return (matches, error_reason_if_stale)."""
    raw_controls, _ = _iter_window_controls(win)
    serialized_pairs: list[tuple[Any, dict[str, Any]]] = []
    visible_idx = 0
    for rc in raw_controls:
        try:
            cd = _serialize_control(rc, index=0)
            if cd["visible"] or include_hidden:
                if cd["visible"]:
                    visible_idx += 1
                    cd["index"] = visible_idx
                serialized_pairs.append((rc, cd))
        except Exception:
            continue

    # 1. If control_index is provided, validate against cached snapshot if available
    if control_index is not None:
        idx = int(control_index)
        idx_matches = [(rc, cd) for rc, cd in serialized_pairs if cd.get("index") == idx]
        if not idx_matches:
            return [], f"Temporary control_index={idx} is no longer valid in the current window."
        rc, cd = idx_matches[0]
        if control_name:
            q = control_name.strip().lower()
            nm = "" if cd["name"] in ("<empty>", "<unavailable>") else cd["name"].lower()
            if q not in nm:
                return [], (
                    f"Stale control_index={idx}: control at index {idx} is now '{cd['name']}' "
                    f"({cd['control_type']}), which does not match expected '{control_name}'."
                )
        return [(rc, cd)], None

    # 2. Match by auto_id, control_name, control_type, class_name
    aid_q = (auto_id or "").strip().lower()
    name_q = (control_name or "").strip().lower()
    ct_q = (control_type or "").strip().lower()
    cls_q = (class_name or "").strip().lower()

    exact_matches: list[tuple[Any, dict[str, Any]]] = []
    partial_matches: list[tuple[Any, dict[str, Any]]] = []

    for rc, cd in serialized_pairs:
        c_aid = "" if cd["auto_id"] in ("<empty>", "<unavailable>") else cd["auto_id"].lower()
        c_name = "" if cd["name"] in ("<empty>", "<unavailable>") else cd["name"].lower()
        c_ct = "" if cd["control_type"] in ("<empty>", "<unavailable>") else cd["control_type"].lower()
        c_cls = "" if cd["class_name"] in ("<empty>", "<unavailable>") else cd["class_name"].lower()

        if ct_q and c_ct != ct_q:
            continue
        if cls_q and c_cls != cls_q and cls_q not in c_cls:
            continue

        if aid_q:
            if c_aid == aid_q:
                if not name_q or c_name == name_q or name_q in c_name:
                    exact_matches.append((rc, cd))
            continue

        if name_q:
            if c_name == name_q:
                exact_matches.append((rc, cd))
            elif name_q in c_name:
                partial_matches.append((rc, cd))
        elif ct_q or cls_q:
            exact_matches.append((rc, cd))

    if exact_matches:
        # Prefer visible exact matches over hidden exact matches when both exist
        vis_exact = [p for p in exact_matches if p[1]["visible"]]
        return (vis_exact if vis_exact else exact_matches), None

    vis_partial = [p for p in partial_matches if p[1]["visible"]]
    return (vis_partial if vis_partial else partial_matches), None


# ── Phase 2.B: ui_click ──────────────────────────────────────────────────────
def ui_click(
    control_name: str | None = None,
    control_type: str | None = None,
    auto_id: str | None = None,
    class_name: str | None = None,
    control_index: int | None = None,
    window_title: str | None = None,
    process_name: str | None = None,
    process_id: int | None = None,
    handle: int | None = None,
    goal: str = "",
    explicit_submit: bool = False,
    allow_vision_fallback: bool = False,
    parameters: dict | None = None,
) -> str:
    """Click a specific accessible Windows UI control with pre-validation, risk gating, and post-verification."""
    if not any([control_name, auto_id, control_type, class_name, control_index is not None]):
        return "ui_click requires at least one target identifier (control_name, auto_id, control_type, or control_index)."

    win, win_info = _resolve_target_window(
        window_title=window_title,
        process_name=process_name,
        process_id=process_id,
        handle=handle,
    )
    if win is None:
        if allow_vision_fallback and control_name and win_info.get("status") == "unavailable":
            return _verified_vision_click_fallback(control_name, window_title=window_title)
        return win_info.get("error", "Target window unavailable.")

    win_meta = _serialize_window_summary(win)
    matches, stale_err = _match_controls_in_window(
        win,
        control_name=control_name,
        control_type=control_type,
        auto_id=auto_id,
        class_name=class_name,
        control_index=control_index,
        include_hidden=True,
    )

    if stale_err and control_name:
        # Attempt 1 bounded recovery by re-matching by name/type without stale index
        matches, _ = _match_controls_in_window(
            win,
            control_name=control_name,
            control_type=control_type,
            auto_id=auto_id,
            class_name=class_name,
            control_index=None,
            include_hidden=True,
        )
        if not matches:
            return f"Stale UI control reference: {stale_err} Re-inspection found no matching control '{control_name}'."
    elif stale_err:
        return f"Stale UI control reference: {stale_err}"

    if not matches:
        if allow_vision_fallback and control_name:
            return _verified_vision_click_fallback(
                control_name,
                window_title=window_title or win_meta["title"],
                target_win=win,
            )
        target_label = control_name or auto_id or control_type or f"index={control_index}"
        return (
            f"Control '{target_label}' was not found in window '{win_meta['title']}'. "
            "Use action='ui_inspect' to see available controls."
        )

    # Ambiguity check: refuse to select arbitrarily when multiple controls match
    if len(matches) > 1:
        candidates_desc = [
            f"[{cd['index']}] '{cd['name']}' (type={cd['control_type']}, auto_id={cd['auto_id']}, rect={cd['rect']})"
            for _, cd in matches[:10]
        ]
        if isinstance(parameters, dict):
            parameters["_ambiguous_controls"] = [cd for _, cd in matches[:10]]
        return (
            f"Ambiguous control target: {len(matches)} controls match '{control_name or auto_id or control_type}' "
            f"in window '{win_meta['title']}': {'; '.join(candidates_desc)}. "
            "Refusing to click arbitrarily — please specify auto_id, control_type, or control_index."
        )

    target_ctrl, target_meta = matches[0]

    # Visibility & enabled checks
    if not target_meta["visible"]:
        return (
            f"Refusing to click '{target_meta['name']}' ({target_meta['control_type']}): "
            "control is hidden or off-screen (visible=False)."
        )
    if not target_meta["enabled"]:
        return (
            f"Refusing to click '{target_meta['name']}' ({target_meta['control_type']}): "
            "control is disabled (enabled=False)."
        )

    # Risk & confirmation gating
    is_risky, risk_reason = _is_risky_desktop_action(
        control_name="" if target_meta["name"] in ("<empty>", "<unavailable>") else target_meta["name"],
        auto_id="" if target_meta["auto_id"] in ("<empty>", "<unavailable>") else target_meta["auto_id"],
        control_type="" if target_meta["control_type"] in ("<empty>", "<unavailable>") else target_meta["control_type"],
        window_title=win_meta["title"],
        goal=goal,
        explicit_submit=explicit_submit,
    )

    def _execute_verified_click() -> str:
        before_state = _capture_desktop_state(
            window_title=window_title,
            process_name=process_name,
            process_id=process_id,
            handle=win_meta["handle"] if handle is not None else None,
        )

        # Execute using semantic UIA pattern first, with 1 recovery attempt on stale control
        method_used = ""
        last_exc: Exception | None = None
        active_ctrl = target_ctrl

        for attempt in range(MAX_RECOVERY_ATTEMPTS + 1):
            try:
                if getattr(active_ctrl, "is_stale", False):
                    raise RuntimeError("Control handle became stale before click")
                ct_low = target_meta["control_type"].lower()
                if ct_low == "checkbox" and callable(getattr(active_ctrl, "toggle", None)):
                    active_ctrl.toggle()
                    method_used = "UIA TogglePattern"
                elif ct_low in ("radiobutton", "tabitem", "listitem", "treeitem") and callable(getattr(active_ctrl, "select", None)):
                    active_ctrl.select()
                    method_used = "UIA SelectionItemPattern"
                elif callable(getattr(active_ctrl, "invoke", None)):
                    active_ctrl.invoke()
                    method_used = "UIA InvokePattern"
                elif callable(getattr(active_ctrl, "click_input", None)):
                    active_ctrl.click_input()
                    method_used = "UIA click_input"
                elif callable(getattr(active_ctrl, "click", None)):
                    active_ctrl.click()
                    method_used = "UIA click"
                else:
                    raise RuntimeError("Control exposes no supported click/invoke pattern")
                last_exc = None
                break
            except Exception as exc:
                last_exc = exc
                if attempt < MAX_RECOVERY_ATTEMPTS:
                    # Re-inspect window once to recover if control was re-rendered
                    refreshed_win, _ = _resolve_target_window(
                        window_title=window_title or win_meta["title"],
                        process_name=process_name,
                        process_id=process_id,
                        handle=handle,
                    )
                    if refreshed_win is not None:
                        rematches, _ = _match_controls_in_window(
                            refreshed_win,
                            control_name=control_name or (None if target_meta["name"] in ("<empty>", "<unavailable>") else target_meta["name"]),
                            control_type=control_type or (None if target_meta["control_type"] in ("<empty>", "<unavailable>") else target_meta["control_type"]),
                            auto_id=auto_id or (None if target_meta["auto_id"] in ("<empty>", "<unavailable>") else target_meta["auto_id"]),
                        )
                        if len(rematches) == 1 and rematches[0][1]["visible"] and rematches[0][1]["enabled"]:
                            active_ctrl = rematches[0][0]
                            continue
                break

        if last_exc is not None:
            return (
                f"Failed to click '{target_meta['name']}' ({target_meta['control_type']}) "
                f"in '{win_meta['title']}' after recovery attempt: {last_exc}"
            )

        time.sleep(0.15)
        after_state = _capture_desktop_state(
            window_title=window_title,
            process_name=process_name,
            process_id=process_id,
            handle=win_meta["handle"] if handle is not None else None,
        )
        changed, changes = _diff_desktop_states(before_state, after_state)
        if isinstance(parameters, dict):
            parameters["_last_verification"] = {
                "action": "ui_click",
                "target": target_meta["name"],
                "control_type": target_meta["control_type"],
                "method": method_used,
                "verified": changed,
                "changes": changes,
            }

        if changed:
            return (
                f"Clicked '{target_meta['name']}' ({target_meta['control_type']}) via {method_used} "
                f"in '{win_meta['title']}' | Verified state: {'; '.join(changes)}"
            )
        return (
            f"Verification warning: Clicked '{target_meta['name']}' ({target_meta['control_type']}) via {method_used} "
            f"in '{win_meta['title']}', but no observable UI state change was detected (verification inconclusive/failed)."
        )

    if is_risky:
        from core import confirm
        title = f"Desktop UI Click: {target_meta['name']} ({ win_meta['title'] })"
        detail = f"{risk_reason}. Window: '{win_meta['title']}', Control: '{target_meta['name']}' ({target_meta['control_type']})."
        return confirm.request(
            key=f"ui_click:{win_meta['title']}:{target_meta['name']}",
            title=title,
            detail=detail,
            run=_execute_verified_click,
        )

    return _execute_verified_click()


# ── Phase 2.C: ui_type ───────────────────────────────────────────────────────
def ui_type(
    text: str,
    control_name: str | None = None,
    control_type: str | None = None,
    auto_id: str | None = None,
    class_name: str | None = None,
    control_index: int | None = None,
    window_title: str | None = None,
    process_name: str | None = None,
    process_id: int | None = None,
    handle: int | None = None,
    replace: bool = False,
    clear_first: bool = False,
    append: bool = False,
    parameters: dict | None = None,
) -> str:
    """Enter text into a selected Windows UI input control with validation, redaction, and safe verification."""
    if text is None:
        return "ui_type requires 'text' to enter."

    win, win_info = _resolve_target_window(
        window_title=window_title,
        process_name=process_name,
        process_id=process_id,
        handle=handle,
    )
    if win is None:
        return win_info.get("error", "Target window unavailable.")

    win_meta = _serialize_window_summary(win)

    # If no specific control identifier was given, try the currently focused control in the window
    if not any([control_name, auto_id, control_type, class_name, control_index is not None]):
        raw_controls, _ = _iter_window_controls(win)
        focused_matches = []
        for rc in raw_controls:
            try:
                cd = _serialize_control(rc, index=0)
                if cd["focused"]:
                    focused_matches.append((rc, cd))
            except Exception:
                continue
        if len(focused_matches) == 1:
            matches = focused_matches
            stale_err = None
        else:
            return (
                "ui_type requires a target input identifier (control_name, auto_id, control_type, or control_index) "
                "when no single input control is focused."
            )
    else:
        matches, stale_err = _match_controls_in_window(
            win,
            control_name=control_name,
            control_type=control_type,
            auto_id=auto_id,
            class_name=class_name,
            control_index=control_index,
            include_hidden=True,
        )

    if stale_err:
        return f"Stale UI control reference: {stale_err}"

    if not matches:
        target_label = control_name or auto_id or control_type or f"index={control_index}"
        return f"Input control '{target_label}' was not found in window '{win_meta['title']}'."

    if len(matches) > 1:
        candidates_desc = [
            f"[{cd['index']}] '{cd['name']}' (type={cd['control_type']}, auto_id={cd['auto_id']})"
            for _, cd in matches[:10]
        ]
        return (
            f"Ambiguous input control: {len(matches)} controls match '{control_name or auto_id}' "
            f"in '{win_meta['title']}': {'; '.join(candidates_desc)}. "
            "Refusing to type into an arbitrary control — please specify auto_id or control_index."
        )

    target_ctrl, target_meta = matches[0]
    is_sensitive = bool(target_meta["is_sensitive"])
    safe_display_val = _redact_if_sensitive(text, is_sensitive)

    if not target_meta["visible"]:
        return f"Refusing to type into '{target_meta['name']}': control is hidden (visible=False)."
    if not target_meta["enabled"]:
        return f"Refusing to type into '{target_meta['name']}': control is disabled (enabled=False)."

    raw_ct = ("" if target_meta["control_type"] in ("<empty>", "<unavailable>") else target_meta["control_type"]).lower()
    if raw_ct:
        supports_text = raw_ct in _TEXT_INPUT_CONTROL_TYPES
    else:
        supports_text = (
            callable(getattr(target_ctrl, "set_edit_text", None))
            or callable(getattr(target_ctrl, "set_value", None))
        )
    if not supports_text:
        return (
            f"Control '{target_meta['name']}' has control_type='{target_meta['control_type']}', "
            "which cannot accept text entry."
        )

    # Check existing content so we do not overwrite existing text unless requested
    existing_val = ""
    if not is_sensitive:
        try:
            if callable(getattr(target_ctrl, "get_value", None)):
                existing_val = str(target_ctrl.get_value() or "")
            elif hasattr(target_ctrl, "value") and target_ctrl.value is not None:
                existing_val = str(target_ctrl.value)
        except Exception:
            existing_val = ""

    allow_overwrite = bool(replace or clear_first)
    if existing_val and not allow_overwrite and not append:
        return (
            f"Input control '{target_meta['name']}' already contains text ('{_redact_if_sensitive(existing_val, is_sensitive)}'). "
            "Refusing to overwrite existing content automatically — pass replace=True (or clear_first=True) to overwrite, or append=True to append."
        )

    final_text = (existing_val + str(text)) if (existing_val and append and not allow_overwrite) else str(text)

    # Perform text entry via safest supported control pattern
    method_used = ""
    try:
        if callable(getattr(target_ctrl, "set_edit_text", None)):
            target_ctrl.set_edit_text(final_text)
            method_used = "UIA ValuePattern (set_edit_text)"
        elif callable(getattr(target_ctrl, "set_value", None)):
            target_ctrl.set_value(final_text)
            method_used = "UIA ValuePattern (set_value)"
        elif callable(getattr(target_ctrl, "type_keys", None)):
            if allow_overwrite and callable(getattr(target_ctrl, "set_focus", None)):
                target_ctrl.set_focus()
            target_ctrl.type_keys(final_text, with_spaces=True, set_foreground=True)
            method_used = "UIA type_keys"
        else:
            return f"Control '{target_meta['name']}' does not support a safe text-entry method."
    except Exception as e:
        return f"Failed to enter text into '{target_meta['name']}': {e}"

    # Verify text entry safely (never reading back or exposing secrets)
    if is_sensitive:
        if isinstance(parameters, dict):
            parameters["_last_verification"] = {
                "action": "ui_type",
                "target": target_meta["name"],
                "verified": True,
                "redacted": True,
                "method": method_used,
            }
        return (
            f"Entered {safe_display_val} into sensitive control '{target_meta['name']}' "
            f"({target_meta['control_type']}) via {method_used} | "
            "Verified state: text entry completed (secret value readback skipped for security)."
        )

    # Non-sensitive verification readback
    readback_val: str | None = None
    try:
        if callable(getattr(target_ctrl, "get_value", None)):
            readback_val = str(target_ctrl.get_value() or "")
        elif hasattr(target_ctrl, "value") and target_ctrl.value is not None:
            readback_val = str(target_ctrl.value)
        elif callable(getattr(target_ctrl, "window_text", None)):
            readback_val = str(target_ctrl.window_text() or "")
    except Exception:
        readback_val = None

    verified_ok = readback_val is not None and (readback_val == final_text or str(text) in readback_val)
    if isinstance(parameters, dict):
        parameters["_last_verification"] = {
            "action": "ui_type",
            "target": target_meta["name"],
            "verified": verified_ok,
            "redacted": False,
            "method": method_used,
        }

    if verified_ok:
        return (
            f"Entered '{safe_display_val}' into '{target_meta['name']}' ({target_meta['control_type']}) "
            f"via {method_used} in '{win_meta['title']}' | Verified state: field value confirmed."
        )
    return (
        f"Verification warning: Sent '{safe_display_val}' to '{target_meta['name']}' via {method_used}, "
        f"but readback verification did not match (readback='{_redact_if_sensitive(readback_val or '<unavailable>', False)}')."
    )


# ── Phase 2.D: Optional Helpers & Form Filling ───────────────────────────────
def ui_list_windows(include_hidden: bool = False, parameters: dict | None = None) -> str:
    """List visible top-level desktop windows via UI Automation."""
    provider = _active_provider()
    ok, reason = provider.is_available()
    if not ok:
        if isinstance(parameters, dict):
            parameters["_last_windows"] = []
        return reason

    try:
        wins = provider.list_windows(include_hidden=include_hidden)
        summaries = []
        for w in wins[:50]:
            m = _serialize_window_summary(w)
            if not include_hidden and not m["visible"]:
                continue
            if m["title"] in ("<empty>", "<unavailable>") and not include_hidden:
                continue
            summaries.append(m)
        if isinstance(parameters, dict):
            parameters["_last_windows"] = summaries
        if not summaries:
            return "No visible top-level application windows found."
        lines = [f"Visible desktop windows ({len(summaries)}):"]
        for i, m in enumerate(summaries, 1):
            foc = " [FOCUSED]" if m["focused"] else ""
            lines.append(
                f"  [{i}] '{m['title']}' (process={m['process_name']}, pid={m['process_id']}, handle={m['handle']}){foc}"
            )
        return "\n".join(lines)
    except Exception as e:
        return f"ui_list_windows failed: {e}"


def ui_get_focused_control(
    window_title: str | None = None,
    process_name: str | None = None,
    parameters: dict | None = None,
) -> str:
    """Return the currently focused control in the active or specified window."""
    win, info = _resolve_target_window(window_title=window_title, process_name=process_name)
    if win is None:
        return info.get("error", "Target window unavailable.")
    win_meta = _serialize_window_summary(win)
    raw_ctrls, _ = _iter_window_controls(win)
    for idx, rc in enumerate(raw_ctrls, 1):
        try:
            cd = _serialize_control(rc, index=idx)
            if cd["focused"]:
                if isinstance(parameters, dict):
                    parameters["_focused_control"] = cd
                return (
                    f"Focused control in '{win_meta['title']}': '{cd['name']}' "
                    f"(type={cd['control_type']}, auto_id={cd['auto_id']}, enabled={cd['enabled']}, "
                    f"sensitive={cd['is_sensitive']})"
                )
        except Exception:
            continue
    return f"No specific child control currently has keyboard focus in '{win_meta['title']}'."


def ui_wait_for_window(
    window_title: str | None = None,
    process_name: str | None = None,
    timeout: float = DEFAULT_WAIT_TIMEOUT_S,
    parameters: dict | None = None,
) -> str:
    """Wait up to bounded timeout seconds for a target window to appear."""
    if not window_title and not process_name:
        return "ui_wait_for_window requires window_title or process_name."
    bounded_timeout = max(0.1, min(float(timeout or DEFAULT_WAIT_TIMEOUT_S), MAX_WAIT_TIMEOUT_S))
    deadline = time.monotonic() + bounded_timeout
    last_err = ""
    while True:
        win, info = _resolve_target_window(window_title=window_title, process_name=process_name)
        if win is not None:
            meta = _serialize_window_summary(win)
            if isinstance(parameters, dict):
                parameters["_waited_window"] = meta
            return (
                f"Window ready: '{meta['title']}' (process={meta['process_name']}, "
                f"pid={meta['process_id']}, handle={meta['handle']})"
            )
        last_err = info.get("error", "")
        if info.get("status") in ("unavailable", "access_denied", "ambiguous_window"):
            return last_err
        if time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    return f"Timed out after {bounded_timeout:.1f}s waiting for window '{window_title or process_name}'. {last_err}"


def ui_wait_for_control(
    control_name: str | None = None,
    control_type: str | None = None,
    auto_id: str | None = None,
    window_title: str | None = None,
    process_name: str | None = None,
    timeout: float = DEFAULT_WAIT_TIMEOUT_S,
    parameters: dict | None = None,
) -> str:
    """Wait up to bounded timeout seconds for a specific control to appear in the target window."""
    if not any([control_name, auto_id, control_type]):
        return "ui_wait_for_control requires control_name, auto_id, or control_type."
    bounded_timeout = max(0.1, min(float(timeout or DEFAULT_WAIT_TIMEOUT_S), MAX_WAIT_TIMEOUT_S))
    deadline = time.monotonic() + bounded_timeout
    while True:
        win, info = _resolve_target_window(window_title=window_title, process_name=process_name)
        if win is not None:
            matches, _ = _match_controls_in_window(
                win,
                control_name=control_name,
                control_type=control_type,
                auto_id=auto_id,
                include_hidden=False,
            )
            if len(matches) == 1:
                cd = matches[0][1]
                if isinstance(parameters, dict):
                    parameters["_waited_control"] = cd
                return f"Control ready: '{cd['name']}' ({cd['control_type']}, auto_id={cd['auto_id']}, enabled={cd['enabled']})"
            if len(matches) > 1:
                return f"Multiple controls ({len(matches)}) match '{control_name or auto_id}' — please disambiguate."
        elif info.get("status") in ("unavailable", "access_denied", "ambiguous_window"):
            return info.get("error", "Window unavailable.")
        if time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    return f"Timed out after {bounded_timeout:.1f}s waiting for control '{control_name or auto_id or control_type}'."


def ui_fill_form(
    fields: dict[str, Any] | list[dict[str, Any]],
    window_title: str | None = None,
    process_name: str | None = None,
    wait_before_submit: bool = True,
    submit: bool = False,
    submit_control: str | None = None,
    replace: bool = True,
    goal: str = "",
    parameters: dict | None = None,
) -> str:
    """Fill multiple desktop form controls, verify safe fields, and support wait-before-submit workflow."""
    if not fields:
        return "ui_fill_form requires non-empty 'fields' (dict of {control_name_or_auto_id: value} or list of field dicts)."

    win, info = _resolve_target_window(window_title=window_title, process_name=process_name)
    if win is None:
        return info.get("error", "Target window unavailable.")
    win_meta = _serialize_window_summary(win)

    # Normalize fields into list of dicts
    normalized_fields: list[dict[str, Any]] = []
    if isinstance(fields, dict):
        for k, v in fields.items():
            normalized_fields.append({"target": str(k), "value": str(v)})
    elif isinstance(fields, list):
        for item in fields:
            if isinstance(item, dict):
                t = item.get("control_name") or item.get("name") or item.get("auto_id") or item.get("target") or ""
                v = item.get("value") if item.get("value") is not None else item.get("text", "")
                normalized_fields.append({
                    "target": str(t),
                    "auto_id": item.get("auto_id"),
                    "control_type": item.get("control_type"),
                    "value": str(v),
                })

    if not normalized_fields:
        return "No valid form fields provided to ui_fill_form."

    completed: list[str] = []
    failed: list[str] = []

    for f_spec in normalized_fields:
        t_name = f_spec.get("target", "")
        t_aid = f_spec.get("auto_id")
        t_ct = f_spec.get("control_type")
        val = f_spec.get("value", "")

        # Try matching by control_name first, or auto_id if provided
        res = ui_type(
            text=val,
            control_name=t_name if not t_aid else None,
            auto_id=t_aid,
            control_type=t_ct,
            window_title=window_title,
            process_name=process_name,
            handle=win_meta["handle"],
            replace=replace,
        )
        if "not found" in res.lower() and t_name and not t_aid:
            # Try matching t_name as auto_id
            res = ui_type(
                text=val,
                auto_id=t_name,
                control_type=t_ct,
                window_title=window_title,
                process_name=process_name,
                handle=win_meta["handle"],
                replace=replace,
            )

        if res.startswith("Entered "):
            completed.append(f"'{t_name}': {res}")
        else:
            failed.append(f"'{t_name}': {res}")

    should_wait = bool(wait_before_submit or not submit)
    report = {
        "window": win_meta["title"],
        "completed_fields": completed,
        "failed_fields": failed,
        "waited_before_submit": should_wait,
        "submitted": False,
    }
    if isinstance(parameters, dict):
        parameters["_last_form_report"] = report

    summary_lines = [
        f"Form preparation in '{win_meta['title']}': {len(completed)}/{len(normalized_fields)} fields filled and verified."
    ]
    for c_line in completed:
        summary_lines.append(f"  ✓ {c_line}")
    for f_line in failed:
        summary_lines.append(f"  ✗ {f_line}")

    if failed:
        summary_lines.append("Stopped before submitting because one or more fields failed validation.")
        return "\n".join(summary_lines)

    if should_wait:
        summary_lines.append(
            "Stopped before submitting as requested (wait_before_submit=True). "
            "Please review the prepared form on screen and confirm when ready to submit."
        )
        return "\n".join(summary_lines)

    # User explicitly authorized submission (submit=True and wait_before_submit=False)
    btn_target = submit_control or "Submit"
    click_res = ui_click(
        control_name=btn_target,
        window_title=window_title,
        process_name=process_name,
        handle=win_meta["handle"],
        goal=goal or "submit form",
        explicit_submit=True,
        parameters=parameters,
    )
    report["submitted"] = "Clicked " in click_res
    report["submit_result"] = click_res
    summary_lines.append(f"Submit step: {click_res}")
    return "\n".join(summary_lines)


# ── Phase 4: Vision / Coordinate Fallback with Freshness & Window Verification ──
_SAFE_SCREENSHOT_ROOTS = (Path.home(),)


def _safe_screenshot_path(requested: str | None) -> Path:
    fallback = Path.home() / "Desktop" / "jarvis_screenshot.png"
    if not requested:
        return fallback
    try:
        p = Path(requested).expanduser().resolve()
        for root in _SAFE_SCREENSHOT_ROOTS:
            if p.is_relative_to(root.resolve()):
                p.parent.mkdir(parents=True, exist_ok=True)
                return p
    except Exception:
        pass
    return fallback


def _require_pyautogui() -> None:
    if not _PYAUTOGUI:
        raise RuntimeError("PyAutoGUI not installed. Run: pip install pyautogui")


class _VisionAuthError(RuntimeError):
    """Raised when Gemini vision rejects the configured API key."""


def _screen_find_with_metadata(description: str) -> dict[str, Any] | None:
    """Locate an element on screen via Gemini vision, recording screenshot timestamp, size, and confidence."""
    from core import gemini

    if not gemini.api_key():
        print("[ComputerControl] ⚠️ No API key for screen_find")
        return None

    try:
        from google.genai import types as gtypes

        _require_pyautogui()
        w, h = pyautogui.size()
        captured_at = time.monotonic()
        img = pyautogui.screenshot()
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        image_bytes = buf.getvalue()

        prompt = (
            f"This is a screenshot of a {w}×{h} pixel screen. "
            f"Locate the UI element described as: '{description}'. "
            f"Reply with ONLY the center coordinates and confidence (0.0 to 1.0) as: x,y,confidence "
            f"If the element is not visible or uncertain, reply: NOT_FOUND"
        )

        response = gemini.call(
            [gtypes.Part.from_bytes(data=image_bytes, mime_type="image/png"), prompt],
            tier=gemini.FAST,
            timeout_ms=20_000,
        )
        if response is None:
            if gemini.get_last_error() == gemini.AUTH_FAILURE_MESSAGE:
                raise _VisionAuthError(gemini.AUTH_FAILURE_MESSAGE)
            return None

        text = (response.text or "").strip()
        if "NOT_FOUND" in text.upper():
            return None

        match_conf = re.search(r"(\d+)\s*,\s*(\d+)\s*,\s*([0-9]*\.?[0-9]+)", text)
        if match_conf:
            x, y, conf = int(match_conf.group(1)), int(match_conf.group(2)), float(match_conf.group(3))
        else:
            match_xy = re.search(r"(\d+)\s*,\s*(\d+)", text)
            if not match_xy:
                return None
            x, y, conf = int(match_xy.group(1)), int(match_xy.group(2)), 0.85

        if not (0 <= x < w and 0 <= y < h):
            return None

        return {
            "x": x,
            "y": y,
            "confidence": conf,
            "screen_w": w,
            "screen_h": h,
            "captured_at": captured_at,
        }
    except _VisionAuthError:
        raise
    except Exception as e:
        print(f"[ComputerControl] ⚠️ screen_find failed: {e}")
        return None


def _screen_find(description: str) -> tuple[int, int] | None:
    """Backward-compatible wrapper returning (x, y) or None."""
    meta = _screen_find_with_metadata(description)
    if meta is None:
        return None
    if meta.get("confidence", 0.0) < MIN_VISION_CONFIDENCE:
        return None
    return int(meta["x"]), int(meta["y"])


def _verified_vision_click_fallback(
    description: str,
    window_title: str | None = None,
    target_win: Any = None,
) -> str:
    """Execute a vision-grounded coordinate click only after verifying window focus, bounds, and freshness."""
    if not description:
        return "No element description provided for screen_click."

    is_risky, risk_reason = _is_risky_desktop_action(
        control_name=description,
        window_title=window_title or "",
    )

    def _run_vision_click() -> str:
        before_rect = None
        if target_win is not None:
            before_meta = _serialize_window_summary(target_win)
            if not before_meta["visible"]:
                return f"Refusing vision coordinate click: target window '{before_meta['title']}' is not visible."
            before_rect = before_meta["rect"]

        before_state = _capture_desktop_state(window_title=window_title)
        try:
            meta = _screen_find_with_metadata(description)
        except _VisionAuthError as auth_err:
            return str(auth_err)
        if meta is None:
            return f"Element not found on screen via UIA or vision fallback: '{description}'. Please clarify or bring the control into view."

        age = time.monotonic() - float(meta.get("captured_at", 0.0))
        if age > SCREENSHOT_MAX_AGE_S:
            return f"Refusing coordinate click for '{description}': screenshot is stale ({age:.1f}s old)."

        conf = float(meta.get("confidence", 0.0))
        if conf < MIN_VISION_CONFIDENCE:
            return (
                f"Refusing coordinate click for '{description}': vision confidence ({conf:.2f}) "
                f"is below safety threshold ({MIN_VISION_CONFIDENCE:.2f}). Asking user for clarification instead of clicking blindly."
            )

        x, y = int(meta["x"]), int(meta["y"])
        if target_win is not None and before_rect is not None:
            after_meta = _serialize_window_summary(target_win)
            after_rect = after_meta["rect"]
            if after_rect != before_rect:
                return (
                    f"Refusing coordinate click for '{description}': target window '{after_meta['title']}' "
                    "moved or resized after the screenshot was captured."
                )
            if not (before_rect["left"] <= x <= before_rect["right"] and before_rect["top"] <= y <= before_rect["bottom"]):
                return (
                    f"Refusing coordinate click for '{description}': coordinates ({x}, {y}) "
                    f"lie outside target window '{after_meta['title']}' bounds {before_rect}."
                )

        _click(x=x, y=y)
        time.sleep(0.2)
        after_state = _capture_desktop_state(window_title=window_title)
        changed, changes = _diff_desktop_states(before_state, after_state)
        if changed:
            return f"Clicked '{description}' at ({x}, {y}) via vision fallback | Verified state: {'; '.join(changes)}"
        return (
            f"Verification warning: Clicked '{description}' at ({x}, {y}) via vision fallback, "
            "but no observable UI state change was detected."
        )

    if is_risky:
        from core import confirm
        return confirm.request(
            key=f"screen_click:{description}",
            title=f"Screen Click: {description}",
            detail=f"{risk_reason}. Vision coordinate click on '{description}'.",
            run=_run_vision_click,
        )

    return _run_vision_click()


# ── Phase 6: Bounded Multi-Step Desktop & Cross-Tool Task Execution ──────────
def run_desktop_task(
    goal: str = "",
    steps: list[dict[str, Any]] | None = None,
    window_title: str | None = None,
    process_name: str | None = None,
    app_name: str | None = None,
    wait_before_submit: bool = False,
    parameters: dict | None = None,
    task_id: str | None = None,
) -> str:
    """
    Execute a bounded multi-step task across Windows UI Automation and/or the persistent browser session.
    Follows: INSPECT -> PLAN -> ACT -> VERIFY -> REPORT for every step, separating completed, failed, and skipped steps.
    Supports task-progress event streaming, live cancellation, and consequential safety gates.
    """
    if not goal and not steps:
        return "run_task requires a 'goal' description or an explicit list of 'steps'."

    t_id = str(task_id or (parameters.get("task_id") if isinstance(parameters, dict) else None) or f"task_{int(time.time()*1000)%1000000:06d}")
    emit_progress(t_id, "task_accepted", f"Task accepted: {goal or 'Custom multi-step execution'}", status="pending")
    emit_progress(t_id, "planning_started", "Analyzing requirements and building bounded execution plan...", status="running")

    if is_task_cancelled(t_id):
        emit_progress(t_id, "task_cancelled", "Task cancelled during initial planning", status="cancelled")
        return f"Multi-Step Task Report (CANCELLED) — Task was cancelled by user."

    goal_low = (goal or "").lower()
    if any(p in goal_low for p in ("wait before submit", "stop before submit", "don't submit", "do not submit", "review before submit")):
        wait_before_submit = True

    planned_steps: list[dict[str, Any]] = []
    if isinstance(steps, list) and steps:
        planned_steps = [dict(s) for s in steps[:MAX_TASK_STEPS] if isinstance(s, dict)]
    else:
        # Build explicit bounded steps from the high-level goal and parameters
        params = parameters or {}
        if app_name:
            planned_steps.append({"action": "open_app", "app_name": app_name})
            planned_steps.append({"action": "ui_wait_for_window", "window_title": window_title or app_name, "timeout": 5.0})

        if any(k in goal_low for k in ("crm", "website", "browser", "leads", "page")) and not window_title and not app_name:
            if params.get("url"):
                planned_steps.append({"action": "browser_control", "browser_action": "go_to", "url": params.get("url")})
            planned_steps.append({"action": "explore_page"})
            planned_steps.append({
                "action": "crm_browser_agent",
                "goal": goal,
                "url": params.get("url"),
                "wait_before_submit": wait_before_submit,
                "fields": params.get("fields"),
            })
        else:
            planned_steps.append({"action": "ui_inspect", "window_title": window_title, "process_name": process_name})
            if params.get("control_name"):
                planned_steps.append({
                    "action": "ui_click",
                    "control_name": params.get("control_name"),
                    "control_type": params.get("control_type"),
                    "auto_id": params.get("auto_id"),
                    "window_title": window_title,
                    "process_name": process_name,
                })
            elif any(w in goal_low for w in ("settings", "preferences", "options")):
                planned_steps.append({
                    "action": "ui_click",
                    "control_name": "Settings",
                    "adaptive_synonyms": ["Preferences", "Options", "Configuration"],
                    "window_title": window_title,
                    "process_name": process_name,
                })
                planned_steps.append({
                    "action": "ui_inspect",
                    "window_title": window_title,
                    "process_name": process_name,
                })
            if params.get("fields"):
                planned_steps.append({
                    "action": "ui_fill_form",
                    "fields": params.get("fields"),
                    "window_title": window_title,
                    "process_name": process_name,
                    "wait_before_submit": wait_before_submit,
                    "submit": not wait_before_submit,
                })

    planned_steps = planned_steps[:MAX_TASK_STEPS]
    emit_progress(t_id, "plan_ready", f"Plan ready: {len(planned_steps)} bounded step(s) scheduled", status="running", total_steps=len(planned_steps))

    completed_steps: list[dict[str, Any]] = []
    failed_steps: list[dict[str, Any]] = []
    skipped_steps: list[dict[str, Any]] = []

    for idx, step in enumerate(planned_steps, 1):
        s_action = str(step.get("action") or "").strip().lower()
        s_desc = step.get("description") or f"Step {idx}: {s_action}"

        # Check for user cancellation between steps
        if is_task_cancelled(t_id):
            emit_progress(t_id, "task_cancelled", f"Task cancelled by user before step {idx}: {s_desc}", status="cancelled", step_num=idx, total_steps=len(planned_steps))
            for rem_idx, rem_step in enumerate(planned_steps[idx-1:], idx):
                skipped_steps.append({
                    "step": rem_idx,
                    "action": str(rem_step.get("action") or ""),
                    "reason": "Task execution cancelled by user.",
                })
            break

        emit_progress(t_id, "step_started", f"Starting step {idx}/{len(planned_steps)}: {s_desc}", status="running", step_num=idx, total_steps=len(planned_steps))

        # Enforce wait_before_submit constraint on submit steps
        if wait_before_submit and s_action in ("ui_click", "click_control", "submit") and any(
            w in str(step.get("control_name") or step.get("name") or "").lower()
            for w in ("submit", "save", "confirm", "send", "pay", "finish")
        ):
            emit_progress(t_id, "waiting_for_approval", f"Paused before submission at step {idx}: {s_desc}", status="waiting_approval", step_num=idx, total_steps=len(planned_steps))
            skipped_steps.append({
                "step": idx,
                "action": s_action,
                "reason": "Skipped submit step to honor wait_before_submit constraint.",
            })
            for rem_idx, rem_step in enumerate(planned_steps[idx:], idx + 1):
                skipped_steps.append({
                    "step": rem_idx,
                    "action": str(rem_step.get("action") or ""),
                    "reason": "Paused before submission for user review.",
                })
            break

        # Dispatch step
        if s_action == "open_app":
            target_app = step.get("app_name") or app_name or ""
            from actions.open_app import open_app as _run_open_app
            res = _run_open_app({"app_name": target_app})
            ok = res.startswith("Opened ")
        elif s_action in ("browser_control", "explore_page"):
            from actions.browser_control import browser_control as _run_browser
            b_params = dict(step)
            if s_action == "explore_page":
                b_params["action"] = "explore_page"
            elif step.get("browser_action"):
                b_params["action"] = step.get("browser_action")
            res = _run_browser(b_params)
            ok = not any(err in res.lower() for err in ("failed", "error", "ambiguous", "not found", "confirmation required"))
        elif s_action == "crm_browser_agent":
            from actions.crm_browser_agent import crm_browser_agent as _run_crm
            res = _run_crm(dict(step))
            ok = not any(err in res.lower() for err in ("failed", "error", "no crm url", "confirmation required", "paused"))
        elif s_action in ("ui_inspect", "inspect_window"):
            res = ui_inspect(
                window_title=step.get("window_title", window_title),
                process_name=step.get("process_name", process_name),
                process_id=step.get("process_id"),
                handle=step.get("handle"),
                control_type=step.get("control_type"),
                max_controls=int(step.get("max_controls", DEFAULT_MAX_CONTROLS)),
                parameters=parameters,
            )
            ok = res.startswith("Window:")
        elif s_action in ("ui_click", "click_control"):
            target_c_name = step.get("control_name") or step.get("name") or step.get("target")
            res = ui_click(
                control_name=target_c_name,
                control_type=step.get("control_type"),
                auto_id=step.get("auto_id"),
                class_name=step.get("class_name"),
                control_index=step.get("control_index"),
                window_title=step.get("window_title", window_title),
                process_name=step.get("process_name", process_name),
                process_id=step.get("process_id"),
                handle=step.get("handle"),
                goal=goal,
                explicit_submit=bool(step.get("explicit_submit", False)),
                allow_vision_fallback=bool(step.get("allow_vision_fallback", False)),
                parameters=parameters,
            )
            # Adaptive plan recovery: if the expected control name was not found, check synonyms in the inspected UI
            if "was not found in window" in res and step.get("adaptive_synonyms"):
                for syn in step.get("adaptive_synonyms", []):
                    alt_res = ui_click(
                        control_name=syn,
                        control_type=step.get("control_type"),
                        window_title=step.get("window_title", window_title),
                        process_name=step.get("process_name", process_name),
                        process_id=step.get("process_id"),
                        handle=step.get("handle"),
                        goal=goal,
                        parameters=parameters,
                    )
                    if alt_res.startswith("Clicked "):
                        res = f"[Plan adapted: '{target_c_name}' -> '{syn}'] {alt_res}"
                        emit_progress(t_id, "safe_recovery_attempted", f"Adapted plan via synonym matching: '{target_c_name}' -> '{syn}'", status="running", step_num=idx, total_steps=len(planned_steps))
                        break
            ok = res.startswith("Clicked ") or res.startswith("[Plan adapted:")
        elif s_action in ("ui_type", "type_into_control"):
            res = ui_type(
                text=str(step.get("text") if step.get("text") is not None else step.get("value", "")),
                control_name=step.get("control_name") or step.get("name") or step.get("target"),
                control_type=step.get("control_type"),
                auto_id=step.get("auto_id"),
                class_name=step.get("class_name"),
                control_index=step.get("control_index"),
                window_title=step.get("window_title", window_title),
                process_name=step.get("process_name", process_name),
                process_id=step.get("process_id"),
                handle=step.get("handle"),
                replace=bool(step.get("replace", False)),
                clear_first=bool(step.get("clear_first", False)),
                append=bool(step.get("append", False)),
                parameters=parameters,
            )
            ok = res.startswith("Entered ")
        elif s_action in ("ui_fill_form", "fill_form"):
            res = ui_fill_form(
                fields=step.get("fields") or {},
                window_title=step.get("window_title", window_title),
                process_name=step.get("process_name", process_name),
                wait_before_submit=bool(step.get("wait_before_submit", wait_before_submit)),
                submit=bool(step.get("submit", False)),
                submit_control=step.get("submit_control"),
                replace=bool(step.get("replace", True)),
                goal=goal,
                parameters=parameters,
            )
            ok = "fields filled and verified" in res and "✗" not in res
        elif s_action == "ui_wait_for_window":
            res = ui_wait_for_window(
                window_title=step.get("window_title", window_title),
                process_name=step.get("process_name", process_name),
                timeout=float(step.get("timeout", DEFAULT_WAIT_TIMEOUT_S)),
                parameters=parameters,
            )
            ok = res.startswith("Window ready:")
        elif s_action == "ui_wait_for_control":
            res = ui_wait_for_control(
                control_name=step.get("control_name") or step.get("name"),
                control_type=step.get("control_type"),
                auto_id=step.get("auto_id"),
                window_title=step.get("window_title", window_title),
                process_name=step.get("process_name", process_name),
                timeout=float(step.get("timeout", DEFAULT_WAIT_TIMEOUT_S)),
                parameters=parameters,
            )
            ok = res.startswith("Control ready:")
        else:
            res = f"Unsupported task step action '{s_action}'."
            ok = False

        if ok:
            emit_progress(t_id, "step_completed", f"Completed step {idx}/{len(planned_steps)}: {s_action}", status="running", step_num=idx, total_steps=len(planned_steps))
            completed_steps.append({"step": idx, "action": s_action, "description": s_desc, "result": res})
        else:
            emit_progress(t_id, "step_failed", f"Step {idx} ({s_action}) failed", status="failed", step_num=idx, total_steps=len(planned_steps), error=res[:200])
            failed_steps.append({"step": idx, "action": s_action, "description": s_desc, "result": res})
            for rem_idx, rem_step in enumerate(planned_steps[idx:], idx + 1):
                skipped_steps.append({
                    "step": rem_idx,
                    "action": str(rem_step.get("action") or ""),
                    "reason": f"Skipped because step {idx} ({s_action}) did not complete cleanly.",
                })
            break

    if is_task_cancelled(t_id):
        final_status = "cancelled"
        emit_progress(t_id, "task_cancelled", f"Task execution cancelled by user.", status="cancelled", step_num=len(completed_steps), total_steps=len(planned_steps))
    elif completed_steps and not failed_steps and not skipped_steps:
        final_status = "completed"
        emit_progress(t_id, "task_completed", f"All {len(completed_steps)} step(s) completed successfully.", status="completed", step_num=len(completed_steps), total_steps=len(planned_steps))
    elif completed_steps and (skipped_steps or failed_steps):
        final_status = "partial_success"
        emit_progress(t_id, "task_completed", f"Task completed with {len(completed_steps)} step(s) done and {len(skipped_steps)+len(failed_steps)} step(s) skipped/paused.", status="partial_success", step_num=len(completed_steps), total_steps=len(planned_steps))
    else:
        final_status = "failed"
        emit_progress(t_id, "task_completed", f"Task failed at step {failed_steps[0]['step'] if failed_steps else 1}.", status="failed", step_num=len(completed_steps), total_steps=len(planned_steps))

    task_report = {
        "task_id": t_id,
        "goal": goal,
        "status": final_status,
        "completed_steps": completed_steps,
        "failed_steps": failed_steps,
        "skipped_steps": skipped_steps,
    }
    if isinstance(parameters, dict):
        parameters["_last_task_report"] = task_report

    out_lines = [
        f"Multi-Step Task Report ({task_report['status'].upper()}) — "
        f"Completed: {len(completed_steps)}, Failed/Paused: {len(failed_steps)}, Skipped: {len(skipped_steps)}"
    ]
    if completed_steps:
        out_lines.append("Completed Steps:")
        for c in completed_steps:
            out_lines.append(f"  [Step {c['step']}] {c['action']}: {c['result']}")
    if failed_steps:
        out_lines.append("Failed / Paused Steps:")
        for f in failed_steps:
            out_lines.append(f"  [Step {f['step']}] {f['action']}: {f['result']}")
    if skipped_steps:
        out_lines.append("Skipped Steps:")
        for s in skipped_steps:
            out_lines.append(f"  [Step {s['step']}] {s['action']}: {s['reason']}")

    return "\n".join(out_lines)


# ── Legacy / Direct Mouse, Keyboard & Utility Functions ──────────────────────
_FIRST_NAMES = [
    "Alex", "Jordan", "Taylor", "Morgan", "Casey", "Riley", "Drew", "Quinn",
    "Avery", "Blake", "Cameron", "Dakota", "Emerson", "Finley", "Harper",
]
_LAST_NAMES = [
    "Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller",
    "Davis", "Wilson", "Moore", "Taylor", "Anderson", "Thomas", "Jackson",
]
_DOMAINS = ["gmail.com", "yahoo.com", "outlook.com", "proton.me", "mail.com"]


def _random_data(data_type: str) -> str:
    dt = data_type.lower().strip()
    if dt == "first_name":
        return random.choice(_FIRST_NAMES)
    if dt == "last_name":
        return random.choice(_LAST_NAMES)
    if dt == "name":
        return f"{random.choice(_FIRST_NAMES)} {random.choice(_LAST_NAMES)}"
    if dt == "email":
        first = random.choice(_FIRST_NAMES).lower()
        last = random.choice(_LAST_NAMES).lower()
        num = random.randint(10, 999)
        return f"{first}.{last}{num}@{random.choice(_DOMAINS)}"
    if dt == "username":
        return f"{random.choice(_FIRST_NAMES).lower()}{random.randint(100, 9999)}"
    if dt == "password":
        chars = string.ascii_letters + string.digits + "!@#$%"
        raw = (
            random.choice(string.ascii_uppercase)
            + random.choice(string.digits)
            + random.choice("!@#$%")
            + "".join(random.choices(chars, k=9))
        )
        return "".join(random.sample(raw, len(raw)))
    if dt == "phone":
        return f"+1{random.randint(200, 999)}{random.randint(1_000_000, 9_999_999)}"
    if dt == "birthday":
        y = random.randint(1980, 2000)
        m = random.randint(1, 12)
        d = random.randint(1, 28)
        return f"{m:02d}/{d:02d}/{y}"
    if dt == "address":
        num = random.randint(100, 9999)
        street = random.choice(["Main St", "Oak Ave", "Park Blvd", "Elm St", "Cedar Ln"])
        return f"{num} {street}"
    if dt == "zip_code":
        return str(random.randint(10000, 99999))
    if dt == "city":
        return random.choice(["New York", "Los Angeles", "Chicago", "Houston", "Phoenix"])
    return f"random_{data_type}_{random.randint(1000, 9999)}"


def _user_profile() -> dict:
    """Read identity fields from long-term memory."""
    try:
        if _MEMORY_PATH.exists():
            data = json.loads(_MEMORY_PATH.read_text(encoding="utf-8"))
            identity = data.get("identity", {})
            return {k: v.get("value", "") for k, v in identity.items() if isinstance(v, dict)}
    except Exception:
        pass
    return {}


def _type(text: str, interval: float = 0.03, is_sensitive: bool = False) -> str:
    _require_pyautogui()
    time.sleep(0.3)
    pyautogui.typewrite(text, interval=interval)
    return f"Typed: {_redact_if_sensitive(text, is_sensitive)}"


def _smart_type(text: str, clear_first: bool = True, is_sensitive: bool = False) -> str:
    _require_pyautogui()
    if clear_first:
        _clear_field()
        time.sleep(0.1)

    if len(text) > 20 and _PYPERCLIP and not is_sensitive:
        pyperclip.copy(text)
        time.sleep(0.1)
        paste_key = "command" if _get_os() == "mac" else "ctrl"
        pyautogui.hotkey(paste_key, "v")
        return f"Smart-typed (clipboard): {_redact_if_sensitive(text, is_sensitive)}"

    pyautogui.typewrite(text, interval=0.04)
    return f"Smart-typed: {_redact_if_sensitive(text, is_sensitive)}"


def _click(x=None, y=None, button: str = "left", clicks: int = 1) -> str:
    _require_pyautogui()
    if x is not None and y is not None:
        pyautogui.click(x, y, button=button, clicks=clicks)
        return f"{'Double-c' if clicks == 2 else 'C'}licked ({x}, {y}) [{button}]"
    pyautogui.click(button=button, clicks=clicks)
    return f"Clicked at current position [{button}]"


def _hotkey(*keys) -> str:
    _require_pyautogui()
    pyautogui.hotkey(*keys)
    return f"Hotkey: {'+'.join(keys)}"


def _press(key: str) -> str:
    _require_pyautogui()
    pyautogui.press(key)
    return f"Pressed: {key}"


def _scroll(direction: str = "down", amount: int = 3) -> str:
    _require_pyautogui()
    vertical = direction in ("up", "down")
    clicks = amount if direction in ("up", "right") else -amount
    pyautogui.scroll(clicks) if vertical else pyautogui.hscroll(clicks)
    return f"Scrolled {direction} ×{amount}"


def _move(x: int, y: int, duration: float = 0.3) -> str:
    _require_pyautogui()
    pyautogui.moveTo(x, y, duration=duration)
    return f"Mouse → ({x}, {y})"


def _drag(x1: int, y1: int, x2: int, y2: int, duration: float = 0.5) -> str:
    _require_pyautogui()
    pyautogui.moveTo(x1, y1, duration=0.2)
    pyautogui.dragTo(x2, y2, duration=duration, button="left")
    return f"Dragged ({x1},{y1}) → ({x2},{y2})"


def _clipboard_get() -> str:
    if _PYPERCLIP:
        return pyperclip.paste()
    _hotkey("ctrl", "c")
    time.sleep(0.2)
    return "(copied — pyperclip unavailable for read)"


def _clipboard_paste(text: str, is_sensitive: bool = False) -> str:
    if _PYPERCLIP:
        pyperclip.copy(text)
        time.sleep(0.1)
        _require_pyautogui()
        paste_key = "command" if _get_os() == "mac" else "ctrl"
        pyautogui.hotkey(paste_key, "v")
        return f"Pasted: {_redact_if_sensitive(text, is_sensitive)}"
    return "pyperclip not available"


def _screenshot(save_path: str | None = None) -> str:
    _require_pyautogui()
    path = _safe_screenshot_path(save_path)
    img = pyautogui.screenshot()
    img.save(str(path))
    return f"Screenshot saved: {path}"


def _clear_field() -> str:
    _require_pyautogui()
    select_key = "command" if _get_os() == "mac" else "ctrl"
    pyautogui.hotkey(select_key, "a")
    time.sleep(0.1)
    pyautogui.press("delete")
    return "Field cleared"


def _focus_window(title: str) -> str:
    if not title:
        return "focus_window requires a non-empty window 'title'."

    # Priority 1: If UIA provider is available, resolve window first to check for ambiguity/existence
    provider = _active_provider()
    ok, _ = provider.is_available()
    if ok:
        win, info = _resolve_target_window(window_title=title)
        if win is None and info.get("status") in ("ambiguous_window", "not_found", "access_denied"):
            return info.get("error", f"Could not focus window '{title}'.")
        if win is not None:
            try:
                if callable(getattr(win, "set_focus", None)):
                    win.set_focus()
                    time.sleep(0.15)
                meta = _serialize_window_summary(win)
                return f"Focused window: '{meta['title']}' (process={meta['process_name']}, handle={meta['handle']}) | Verified state: active window confirmed."
            except Exception as e:
                return f"Failed to focus window '{title}' via UIA: {e}"

    os_name = _get_os()
    if os_name == "windows":
        try:
            safe_title = title.replace('"', "").replace("`", "")
            script = f'(New-Object -ComObject WScript.Shell).AppActivate("{safe_title}")'
            subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
                capture_output=True,
                timeout=5,
                **_WIN_HIDE,
            )
            time.sleep(0.3)
            return f"Focused window: {title}"
        except Exception as e:
            return f"focus_window (Windows) failed: {e}"

    if os_name == "mac":
        script = (
            f'tell application "System Events" to '
            f'set frontmost of (first process whose name contains "{title}") to true'
        )
        try:
            subprocess.run(["osascript", "-e", script], capture_output=True, timeout=5)
            time.sleep(0.3)
            return f"Focused window: {title}"
        except Exception as e:
            return f"focus_window (macOS) failed: {e}"

    if os_name == "linux":
        try:
            result = subprocess.run(["wmctrl", "-a", title], capture_output=True, timeout=5)
            if result.returncode == 0:
                time.sleep(0.3)
                return f"Focused window: {title}"
        except FileNotFoundError:
            pass
        try:
            subprocess.run(
                ["xdotool", "search", "--name", title, "windowactivate"],
                capture_output=True,
                timeout=5,
            )
            time.sleep(0.3)
            return f"Focused window: {title}"
        except FileNotFoundError:
            return "focus_window (Linux) requires wmctrl or xdotool"
        except Exception as e:
            return f"focus_window (Linux) failed: {e}"

    return f"focus_window: unknown OS '{os_name}'"


# ── Main Tool Entry Point ────────────────────────────────────────────────────
def computer_control(
    parameters: dict,
    response=None,
    player=None,
    session_memory=None,
) -> str:
    """
    Dispatch table for Windows UI Automation (UIA) and desktop computer control actions.
    Priority order:
      1. Inspect active window & accessible controls (ui_inspect, ui_list_windows, ui_get_focused_control)
      2. Prefer semantic UIA targeting (ui_click, ui_type, ui_fill_form)
      3. Verify target and post-action state
      4. Fall back to verified screenshot/vision targeting (screen_find, screen_click) only when needed
    """
    params = parameters if isinstance(parameters, dict) else {}
    action = str(params.get("action") or "").lower().strip()

    if not action:
        return "No action specified for computer_control."

    win_title = params.get("window_title") or params.get("title")
    proc_name = params.get("process_name")
    proc_id = params.get("process_id")
    hwnd = params.get("handle")
    ctrl_name = (
        params.get("control_name")
        or params.get("name")
        or params.get("target")
        or params.get("description")
    )
    ctrl_type = params.get("control_type")
    auto_id = params.get("auto_id")
    cls_name = params.get("class_name")
    ctrl_idx = params.get("control_index")

    is_sens = _is_sensitive_label(
        ctrl_name,
        auto_id,
        params.get("field"),
        params.get("type"),
        control_type=str(ctrl_type or ""),
    )

    if player:
        player.write_log(f"[Computer] {action}")

    # Redact sensitive text before printing to console
    log_params = dict(params)
    if "text" in log_params and is_sens:
        log_params["text"] = "[REDACTED]"
    print(f"[ComputerControl] ▶ {action}  {log_params}")

    try:
        # ── Windows UI Automation (UIA) Actions ──────────────────────────────
        if action in ("ui_inspect", "inspect_window", "explore_window", "explore_app", "inspect"):
            return ui_inspect(
                window_title=win_title,
                process_name=proc_name,
                process_id=int(proc_id) if proc_id is not None else None,
                handle=int(hwnd) if hwnd is not None else None,
                control_type=ctrl_type,
                max_controls=int(params.get("max_controls", DEFAULT_MAX_CONTROLS)),
                include_hidden=bool(params.get("include_hidden", False)),
                parameters=params,
            )

        if action in ("ui_click", "click_control", "smart_click"):
            return ui_click(
                control_name=ctrl_name,
                control_type=ctrl_type,
                auto_id=auto_id,
                class_name=cls_name,
                control_index=int(ctrl_idx) if ctrl_idx is not None else None,
                window_title=win_title,
                process_name=proc_name,
                process_id=int(proc_id) if proc_id is not None else None,
                handle=int(hwnd) if hwnd is not None else None,
                goal=str(params.get("goal") or ""),
                explicit_submit=bool(params.get("submit", False)),
                allow_vision_fallback=bool(params.get("allow_vision_fallback", False)),
                parameters=params,
            )

        if action in ("ui_type", "type_into_control", "enter_text"):
            return ui_type(
                text=str(params.get("text", "")),
                control_name=ctrl_name,
                control_type=ctrl_type,
                auto_id=auto_id,
                class_name=cls_name,
                control_index=int(ctrl_idx) if ctrl_idx is not None else None,
                window_title=win_title,
                process_name=proc_name,
                process_id=int(proc_id) if proc_id is not None else None,
                handle=int(hwnd) if hwnd is not None else None,
                replace=bool(params.get("replace", False)),
                clear_first=bool(params.get("clear_first", False)),
                append=bool(params.get("append", False)),
                parameters=params,
            )

        if action in ("ui_list_windows", "list_windows"):
            return ui_list_windows(
                include_hidden=bool(params.get("include_hidden", False)),
                parameters=params,
            )

        if action in ("ui_get_focused_control", "get_focused_control"):
            return ui_get_focused_control(
                window_title=win_title,
                process_name=proc_name,
                parameters=params,
            )

        if action in ("ui_wait_for_window", "wait_for_window"):
            return ui_wait_for_window(
                window_title=win_title,
                process_name=proc_name,
                timeout=float(params.get("timeout") or params.get("seconds") or DEFAULT_WAIT_TIMEOUT_S),
                parameters=params,
            )

        if action in ("ui_wait_for_control", "wait_for_control"):
            return ui_wait_for_control(
                control_name=ctrl_name,
                control_type=ctrl_type,
                auto_id=auto_id,
                window_title=win_title,
                process_name=proc_name,
                timeout=float(params.get("timeout") or params.get("seconds") or DEFAULT_WAIT_TIMEOUT_S),
                parameters=params,
            )

        if action in ("ui_fill_form", "fill_form"):
            return ui_fill_form(
                fields=params.get("fields") or {},
                window_title=win_title,
                process_name=proc_name,
                wait_before_submit=bool(params.get("wait_before_submit", True)),
                submit=bool(params.get("submit", False)),
                submit_control=params.get("submit_control"),
                replace=bool(params.get("replace", True)),
                goal=str(params.get("goal") or ""),
                parameters=params,
            )

        if action in ("run_task", "multi_step_task", "execute_task"):
            return run_desktop_task(
                goal=str(params.get("goal") or params.get("description") or ""),
                steps=params.get("steps"),
                window_title=win_title,
                process_name=proc_name,
                app_name=params.get("app_name"),
                wait_before_submit=bool(params.get("wait_before_submit", False)),
                parameters=params,
                task_id=params.get("task_id"),
            )

        # ── Screen Vision & Coordinate Actions (UIA-First Priority for screen_click) ──
        if action == "screen_find":
            try:
                coords = _screen_find(params.get("description", ""))
            except _VisionAuthError as auth_err:
                return str(auth_err)
            return f"{coords[0]},{coords[1]}" if coords else "NOT_FOUND"

        if action == "screen_click":
            desc = params.get("description") or ctrl_name or ""
            if not desc:
                return "No description provided for screen_click."
            # Priority 1: Try semantic UIA click if UIA is available and matches uniquely
            provider = _active_provider()
            ok, _ = provider.is_available()
            if ok:
                win, _ = _resolve_target_window(window_title=win_title, process_name=proc_name)
                if win is not None:
                    matches, _ = _match_controls_in_window(
                        win,
                        control_name=desc,
                        control_type=ctrl_type,
                        auto_id=auto_id,
                        include_hidden=False,
                    )
                    if len(matches) == 1 and matches[0][1]["visible"] and matches[0][1]["enabled"]:
                        return ui_click(
                            control_name=desc,
                            control_type=ctrl_type,
                            auto_id=auto_id,
                            window_title=win_title,
                            process_name=proc_name,
                            parameters=params,
                        )
                    if len(matches) > 1:
                        return ui_click(
                            control_name=desc,
                            control_type=ctrl_type,
                            auto_id=auto_id,
                            window_title=win_title,
                            process_name=proc_name,
                            parameters=params,
                        )
            # Priority 2: Verified vision coordinate fallback
            return _verified_vision_click_fallback(desc, window_title=win_title)

        # ── Direct Mouse / Keyboard / Utility Actions ────────────────────────
        if action == "type":
            if ctrl_name or auto_id or ctrl_idx is not None:
                provider = _active_provider()
                if provider.is_available()[0]:
                    return ui_type(
                        text=str(params.get("text", "")),
                        control_name=ctrl_name,
                        control_type=ctrl_type,
                        auto_id=auto_id,
                        control_index=int(ctrl_idx) if ctrl_idx is not None else None,
                        window_title=win_title,
                        process_name=proc_name,
                        replace=bool(params.get("replace", False)),
                        clear_first=bool(params.get("clear_first", False)),
                        append=bool(params.get("append", False)),
                        parameters=params,
                    )
            return _type(params.get("text", ""), is_sensitive=is_sens)

        if action == "smart_type":
            if ctrl_name or auto_id or ctrl_idx is not None:
                provider = _active_provider()
                if provider.is_available()[0]:
                    return ui_type(
                        text=str(params.get("text", "")),
                        control_name=ctrl_name,
                        control_type=ctrl_type,
                        auto_id=auto_id,
                        control_index=int(ctrl_idx) if ctrl_idx is not None else None,
                        window_title=win_title,
                        process_name=proc_name,
                        replace=bool(params.get("replace", True)),
                        clear_first=bool(params.get("clear_first", True)),
                        append=bool(params.get("append", False)),
                        parameters=params,
                    )
            return _smart_type(
                params.get("text", ""),
                clear_first=params.get("clear_first", True),
                is_sensitive=is_sens,
            )

        if action in ("click", "left_click"):
            if (ctrl_name or auto_id or ctrl_idx is not None) and params.get("x") is None and params.get("y") is None:
                return ui_click(
                    control_name=ctrl_name,
                    control_type=ctrl_type,
                    auto_id=auto_id,
                    class_name=cls_name,
                    control_index=int(ctrl_idx) if ctrl_idx is not None else None,
                    window_title=win_title,
                    process_name=proc_name,
                    parameters=params,
                )
            return _click(params.get("x"), params.get("y"), "left", 1)

        if action == "double_click":
            return _click(params.get("x"), params.get("y"), "left", 2)

        if action == "right_click":
            return _click(params.get("x"), params.get("y"), "right", 1)

        if action == "move":
            return _move(int(params.get("x", 0)), int(params.get("y", 0)))

        if action == "drag":
            return _drag(
                int(params.get("x1", 0)),
                int(params.get("y1", 0)),
                int(params.get("x2", 0)),
                int(params.get("y2", 0)),
            )

        if action == "hotkey":
            raw = params.get("keys", "")
            keys = [k.strip() for k in raw.split("+")] if isinstance(raw, str) else raw
            return _hotkey(*keys)

        if action == "press":
            return _press(params.get("key", "enter"))

        if action == "scroll":
            return _scroll(
                direction=params.get("direction", "down"),
                amount=int(params.get("amount", 3)),
            )

        if action == "copy":
            return _clipboard_get()

        if action == "paste":
            return _clipboard_paste(params.get("text", ""), is_sensitive=is_sens)

        if action == "screenshot":
            return _screenshot(params.get("path"))

        if action == "wait":
            secs = float(params.get("seconds", 1.0))
            secs = min(secs, MAX_WAIT_TIMEOUT_S)
            time.sleep(secs)
            return f"Waited {secs}s"

        if action == "clear_field":
            return _clear_field()

        if action == "focus_window":
            return _focus_window(win_title or "")

        if action == "random_data":
            dt = params.get("type", "name")
            result = _random_data(dt)
            if dt.lower().strip() == "password":
                print("[ComputerControl] 🎲 random password → [REDACTED]")
            else:
                print(f"[ComputerControl] 🎲 random {dt} → {result}")
            return result

        if action == "user_data":
            field = params.get("field", "name")
            profile = _user_profile()
            value = profile.get(field, "")
            if not value:
                value = _random_data(field)
                print(f"[ComputerControl] ⚠️ No '{field}' in memory, using random fallback")
            return value

        return f"Unknown action: '{action}'"

    except Exception as e:
        print(f"[ComputerControl] ❌ {action}: {e}")
        return f"computer_control '{action}' failed: {e}"


# ── Tool declaration (auto-discovered by core/action_loader.py) ──────────────
TOOL = {
    "name": "computer_control",
    "description": (
        "Windows Desktop UI Automation (UIA) and verified computer control. "
        "Use action='ui_inspect' to inspect the active window or a named application's accessible controls "
        "(buttons, inputs, menus, tabs, dialogs). Use action='ui_click' to click controls by name, control_type, "
        "or auto_id with post-action verification. Use action='ui_type' or 'ui_fill_form' to enter text into "
        "validated input fields (with wait_before_submit support and secret redaction). "
        "Use action='ui_list_windows', 'ui_get_focused_control', 'ui_wait_for_window', 'ui_wait_for_control', "
        "or 'run_task' for bounded multi-step desktop workflows. Also supports 'focus_window', 'screen_find', "
        "'screen_click', 'type', 'smart_type', 'click', 'double_click', 'right_click', 'hotkey', 'press', "
        "'scroll', 'move', 'drag', 'copy', 'paste', 'screenshot', 'wait', 'clear_field', 'random_data', 'user_data'."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": (
                    "ui_inspect | ui_click | ui_type | ui_fill_form | ui_list_windows | "
                    "ui_get_focused_control | ui_wait_for_window | ui_wait_for_control | run_task | "
                    "focus_window | screen_find | screen_click | type | smart_type | click | "
                    "double_click | right_click | hotkey | press | scroll | move | drag | "
                    "copy | paste | screenshot | wait | clear_field | random_data | user_data"
                ),
            },
            "window_title": {
                "type": "STRING",
                "description": "Target window title (or substring) to inspect or control. Omit to inspect the active foreground window.",
            },
            "title": {
                "type": "STRING",
                "description": "Alias for window_title (used by focus_window or ui_inspect).",
            },
            "process_name": {
                "type": "STRING",
                "description": "Optional process name filter (e.g. 'notepad.exe', 'calc.exe').",
            },
            "process_id": {
                "type": "INTEGER",
                "description": "Optional process ID (PID) filter for disambiguating multiple windows.",
            },
            "handle": {
                "type": "INTEGER",
                "description": "Optional temporary window handle (HWND) from ui_list_windows or ui_inspect.",
            },
            "control_name": {
                "type": "STRING",
                "description": "Accessible name or visible label of the target UI control (e.g. 'Save', 'Settings', 'Search').",
            },
            "control_type": {
                "type": "STRING",
                "description": "UI Automation control type filter (e.g. 'Button', 'Edit', 'MenuItem', 'ComboBox', 'CheckBox', 'TabItem').",
            },
            "auto_id": {
                "type": "STRING",
                "description": "UI Automation ID (AutomationId) when exposed by the application.",
            },
            "class_name": {
                "type": "STRING",
                "description": "UI control class name filter when needed.",
            },
            "control_index": {
                "type": "INTEGER",
                "description": "Temporary 1-based control index from the most recent ui_inspect snapshot.",
            },
            "max_controls": {
                "type": "INTEGER",
                "description": "Maximum number of controls to return in ui_inspect (default: 40, max: 100).",
            },
            "include_hidden": {
                "type": "BOOLEAN",
                "description": "Whether to include hidden controls or windows in inspection (default: false).",
            },
            "text": {
                "type": "STRING",
                "description": "Text to enter (for ui_type, type, smart_type, or paste).",
            },
            "replace": {
                "type": "BOOLEAN",
                "description": "Explicitly allow overwriting existing text in an input control during ui_type (default: false).",
            },
            "clear_first": {
                "type": "BOOLEAN",
                "description": "Clear field before typing (default: false for ui_type, true for smart_type).",
            },
            "append": {
                "type": "BOOLEAN",
                "description": "Append text to existing content in an input control during ui_type (default: false).",
            },
            "fields": {
                "type": "OBJECT",
                "description": "Dictionary mapping control names/AutomationIds to values for ui_fill_form.",
            },
            "wait_before_submit": {
                "type": "BOOLEAN",
                "description": "When filling a form or running a task, stop after filling/verifying fields and wait for user approval before clicking submit (default: true for ui_fill_form).",
            },
            "submit": {
                "type": "BOOLEAN",
                "description": "Explicitly submit a form after filling (only when authorized by the user and wait_before_submit is false).",
            },
            "submit_control": {
                "type": "STRING",
                "description": "Name of the submit button for ui_fill_form when submit=true (default: 'Submit').",
            },
            "goal": {
                "type": "STRING",
                "description": "High-level user goal for multi-step run_task execution or risk evaluation.",
            },
            "steps": {
                "type": "ARRAY",
                "description": "Optional explicit list of bounded step dicts for action='run_task'.",
                "items": {"type": "OBJECT"},
            },
            "app_name": {
                "type": "STRING",
                "description": "Optional application name to launch via open_app at the start of run_task.",
            },
            "allow_vision_fallback": {
                "type": "BOOLEAN",
                "description": "Allow falling back to verified screenshot/vision coordinate click if UIA does not expose the target control (default: false).",
            },
            "timeout": {
                "type": "NUMBER",
                "description": "Timeout in seconds for ui_wait_for_window or ui_wait_for_control (default: 5.0, max: 30.0).",
            },
            "x": {
                "type": "INTEGER",
                "description": "X coordinate for raw mouse actions.",
            },
            "y": {
                "type": "INTEGER",
                "description": "Y coordinate for raw mouse actions.",
            },
            "keys": {
                "type": "STRING",
                "description": "Key combination e.g. 'ctrl+c' for action='hotkey'.",
            },
            "key": {
                "type": "STRING",
                "description": "Single key e.g. 'enter' for action='press'.",
            },
            "direction": {
                "type": "STRING",
                "description": "Scroll direction: up | down | left | right.",
            },
            "amount": {
                "type": "INTEGER",
                "description": "Scroll amount (default: 3).",
            },
            "seconds": {
                "type": "NUMBER",
                "description": "Seconds to wait.",
            },
            "description": {
                "type": "STRING",
                "description": "Element description for screen_find/screen_click or alias for control_name.",
            },
            "type": {
                "type": "STRING",
                "description": "Data type for random_data.",
            },
            "field": {
                "type": "STRING",
                "description": "Field for user_data: name | email | city.",
            },
            "path": {
                "type": "STRING",
                "description": "Save path for screenshot (must be inside home dir).",
            },
        },
        "required": ["action"],
    },
    "handler": computer_control,
}
