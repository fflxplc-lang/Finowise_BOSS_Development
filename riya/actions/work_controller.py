"""
actions/work_controller.py — Active Work Monitoring & Direct Work Modification for Boss.
Allows Riya to monitor Boss's active window/files, control background monitoring,
and directly make edits/changes in Boss's open work files or active application window.
"""
import sys
import os
import time
from pathlib import Path

from actions.background_monitor import add_monitor, remove_monitor, list_monitors, check_all
from core.undo import push_undo


def _get_active_window_title() -> str:
    try:
        import pygetwindow as gw
        win = gw.getActiveWindow()
        if win and win.title:
            return win.title.strip()
    except Exception:
        pass
    return "Active Desktop Window"


def _find_work_file(query: str) -> Path | None:
    from core.policy_gate import is_sensitive_path, BASE_DIR, HOME_DIR
    def _allowed(candidate: Path) -> bool:
        try:
            resolved = candidate.resolve()
            ok_root = resolved.is_relative_to(HOME_DIR.resolve()) or resolved.is_relative_to(BASE_DIR.resolve())
            return ok_root and not is_sensitive_path(resolved)
        except Exception:
            return False

    p = Path(query)
    if p.exists() and p.is_file():
        return p.resolve() if _allowed(p) else None
    search_dirs = [
        Path.home() / "Desktop",
        Path.home() / "Documents",
        Path.home() / "Downloads",
        Path.cwd(),
    ]
    q_low = query.lower()
    for root in search_dirs:
        if not root.exists():
            continue
        try:
            for item in root.iterdir():
                if item.is_file() and q_low in item.name.lower() and _allowed(item):
                    return item.resolve()
            for item in root.glob("*/*"):
                if item.is_file() and q_low in item.name.lower() and _allowed(item):
                    return item.resolve()
        except Exception:
            continue
    return None


def work_controller(parameters=None, player=None, session_memory=None, speak=None) -> str:
    params = parameters or {}
    action = (params.get("action") or "inspect").lower().strip()
    target = (params.get("target") or params.get("file_path") or params.get("topic") or "").strip()
    content = params.get("content") or params.get("text") or ""
    find_text = params.get("find_text") or ""
    replace_text = params.get("replace_text") or content

    if player:
        player.write_log(f"[WorkControl] {action}: {target[:40]}")
    print(f"[WorkControl] Action={action} | target={target}")

    # 1. Inspect current active work window & monitored topics
    if action in ("inspect", "status", "monitor_work"):
        win_title = _get_active_window_title()
        topics = list_monitors()
        t_str = ", ".join(topics) if topics else "None"
        return (
            f"Boss, aapki active work window hai: '{win_title}'.\n"
            f"Active monitored topics: {t_str}.\n"
            "Main aapke kaam mein direct changes (file edit, text typing, replace, save) karne ke liye ready hoon."
        )

    # 2. Add/remove/check monitoring topics
    elif action == "add_monitor":
        return add_monitor(target or content or "Mutual Fund Market")
    elif action == "remove_monitor":
        return remove_monitor(target or content)
    elif action == "check_monitors":
        alerts = check_all()
        return "\n\n".join(alerts) if alerts else "Boss, sabhi monitored topics check kar liye gaye hain — abhi koi naya alert nahi hai."

    # 3. Directly type or edit inside Boss's currently active work window
    elif action in ("type_in_work", "write_in_window", "edit_active_window"):
        if not content:
            return "Boss, active window mein likhne ke liye content ya text batayein."
        try:
            import pyautogui
            import pyperclip
            pyperclip.copy(content)
            time.sleep(0.15)
            if sys.platform == "darwin":
                pyautogui.hotkey("command", "v")
            else:
                pyautogui.hotkey("ctrl", "v")
            if str(params.get("save", "false")).lower() in ("true", "1", "yes"):
                time.sleep(0.15)
                pyautogui.hotkey("ctrl", "s")
            return f"Boss, aapki active work window ('{_get_active_window_title()}') mein changes insert kar diye gaye hain!"
        except Exception as e:
            return f"Active window edit failed: {e}"

    # 4. Directly modify, append, or find-and-replace in a work file on disk
    elif action in ("edit_file", "replace_in_file", "append_file", "modify_work"):
        if not target:
            return "Boss, kaun si work file mein change karna hai uska naam ya path batayein."
        f_path = _find_work_file(target)
        if f_path is None:
            # Create on Desktop if new work file
            f_path = Path.home() / "Desktop" / target
            f_path.parent.mkdir(parents=True, exist_ok=True)
            f_path.write_text(content, encoding="utf-8")
            return f"Boss, nayi work file '{f_path.name}' Desktop par create karke update kar di gayi hai: {f_path}"

        try:
            old_data = f_path.read_text(encoding="utf-8", errors="ignore")
            push_undo(
                f"work edit on {f_path.name}",
                lambda p=f_path, d=old_data: (p.write_text(d, encoding="utf-8"), f"Restored {p.name}")[1]
            )
            if action == "replace_in_file" and find_text:
                if find_text not in old_data:
                    return f"Boss, '{find_text}' file '{f_path.name}' mein nahi mila."
                new_data = old_data.replace(find_text, replace_text)
            elif action == "append_file":
                new_data = old_data + ("\n" if old_data and not old_data.endswith("\n") else "") + content
            else:
                new_data = content

            f_path.write_text(new_data, encoding="utf-8")
            return f"Boss, aapki work file '{f_path.name}' ({f_path}) mein safaltapoorvak changes save kar diye gaye hain!"
        except Exception as e:
            return f"Work file modification error: {e}"

    # 5. Save active work in focused app
    elif action == "save_work":
        try:
            import pyautogui
            pyautogui.hotkey("ctrl", "s")
            return f"Boss, '{_get_active_window_title()}' mein aapka kaam save (Ctrl+S) kar diya gaya hai!"
        except Exception as e:
            return f"Save shortcut error: {e}"

    return f"Unknown work_controller action: {action}."


TOOL = {
    "name": "work_controller",
    "description": (
        "Controls active work monitoring and directly makes changes in Boss's work (edits work files on disk, "
        "types or replaces text inside the currently active application window, saves active work, and manages topic monitoring)."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "inspect | edit_active_window | edit_file | replace_in_file | append_file | save_work | add_monitor | remove_monitor | check_monitors"
            },
            "target": {
                "type": "STRING",
                "description": "Target work file name/path or monitoring topic"
            },
            "content": {
                "type": "STRING",
                "description": "New text or code content to write/insert into Boss's work"
            },
            "find_text": {
                "type": "STRING",
                "description": "Text to find when action is replace_in_file"
            },
            "replace_text": {
                "type": "STRING",
                "description": "Replacement text when action is replace_in_file"
            },
            "save": {
                "type": "BOOLEAN",
                "description": "Automatically press Ctrl+S after editing active window"
            }
        },
        "required": ["action"]
    },
    "handler": work_controller,
}
