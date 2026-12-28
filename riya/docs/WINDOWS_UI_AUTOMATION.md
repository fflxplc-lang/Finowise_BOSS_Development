# Windows Desktop UI Automation & Multi-Step Verification Guide (`Mark-LIV-Riya-Ultimate-Boss`)

This guide explains how Riya's **Step 2C Windows Desktop UI Automation (`actions/computer_control.py`)** inspects, targets, verifies, and safely interacts with native Windows desktop applications alongside the persistent browser tools.

---

## 1. How to Inspect the Active Window (`ui_inspect` & `ui_list_windows`)

Riya uses `pywinauto` with the **Windows UI Automation backend (`backend="uia"`)** to read accessible controls exposed by Windows applications.

- **Inspect the currently active foreground window:**
  ```python
  computer_control({"action": "ui_inspect"})
  ```
- **Inspect a specific window by title, process name, PID, or handle:**
  ```python
  computer_control({
      "action": "ui_inspect",
      "window_title": "Calculator",
      "max_controls": 40
  })
  ```
- **List all visible desktop windows:**
  ```python
  computer_control({"action": "ui_list_windows"})
  ```

### What `ui_inspect` Returns
- **Window Metadata:** `title`, `process_name`, `process_id`, temporary `handle` (`HWND`), `class_name`, `visible`, `enabled`, `focused`, and bounding `rect`.
- **Focused Control & Dialogs:** Currently focused child control and any open modal dialogs or status bars (`Dialog`, `StatusBar`, `Alert`).
- **Bounded Control List (`max_controls`, default `40`, hard cap `100`):** Each control includes a temporary 1-based `index`, `control_type` (`Button`, `Edit`, `MenuItem`, `ComboBox`, `CheckBox`, `TabItem`, etc.), `name`, `auto_id`, `class_name`, `visible`, `enabled`, `focused`, `is_sensitive`, `is_risky`, safe `value_preview`, `rect`, supported `actions`, and a stable `locator`.
- **Empty vs. Unavailable Properties:** Clearly distinguishes an empty string (`"<empty>"`) from an inaccessible/unsupported property (`"<unavailable>"`).

---

## 2. How to Use UI Automation Tools (`ui_click`, `ui_type`, `ui_fill_form`, `run_task`)

| Action | Key Parameters | Purpose |
| :--- | :--- | :--- |
| `ui_inspect` | `window_title`, `process_name`, `process_id`, `handle`, `control_type`, `max_controls` | Inspect accessible controls in the active or named window. |
| `ui_click` | `control_name`, `control_type`, `auto_id`, `control_index`, `window_title`, `allow_vision_fallback` | Click a specific accessible control using UIA patterns (`Invoke`, `Select`, `Toggle`, `click_input`) and verify state change. |
| `ui_type` | `text`, `control_name`, `control_type`, `auto_id`, `replace`, `append`, `window_title` | Enter text into a validated input control (`Edit`, `Document`, `ComboBox`), redact secrets, and verify entry. |
| `ui_fill_form` | `fields`, `window_title`, `wait_before_submit`, `submit`, `submit_control` | Fill and verify multiple form fields and pause before submitting (`wait_before_submit=True` by default). |
| `ui_list_windows` | `include_hidden` | List all top-level visible Windows applications. |
| `ui_get_focused_control` | `window_title`, `process_name` | Inspect the control that currently has keyboard focus. |
| `ui_wait_for_window` | `window_title`, `process_name`, `timeout` | Wait up to `timeout` seconds (max 30s) for a target window to appear. |
| `ui_wait_for_control` | `control_name`, `control_type`, `auto_id`, `window_title`, `timeout` | Wait up to `timeout` seconds (max 30s) for a target control to become ready. |
| `run_task` | `goal`, `steps`, `window_title`, `app_name`, `wait_before_submit` | Plan and execute a bounded multi-step desktop or cross-tool workflow (max 8 steps) with per-step verification. |

---

## 3. How Ambiguity Is Handled

- **Multiple Matching Windows:** If `window_title="Notepad"` matches two open windows (`notes_1.txt - Notepad` and `notes_2.txt - Notepad`), Riya refuses to guess and returns the candidate list with each window's `title`, `process_name`, `process_id`, and `handle` so you can clarify which window to target.
- **Multiple Matching Controls:** If `control_name="Save"` matches more than one visible button in the target window, `ui_click` and `ui_type` refuse to act arbitrarily and list each matching candidate with its temporary `index`, `auto_id`, `control_type`, and bounding `rect`.
- **Existing Text Protection:** `ui_type` checks whether a non-sensitive input already contains text. If it does, it will not overwrite the existing text unless `replace=True` (or `clear_first=True`) is explicitly passed, or `append=True` is set.

---

## 4. How Post-Action Verification Works

Every desktop interaction follows **INSPECT → PLAN → ACT → VERIFY → REPORT**:

1. **Before Acting:** Captures a baseline snapshot of the active window title, target window title, visible modal dialogs/status bars, focused control, and visible control fingerprints.
2. **Action Execution:** Invokes the semantic UIA pattern (`InvokePattern`, `SelectionItemPattern`, `TogglePattern`, or `ValuePattern`). If a control handle became stale due to a UI re-render, it performs at most **1 bounded re-inspection recovery attempt**.
3. **After Acting:** Re-inspects the window state and computes the diff:
   - Reports verified changes (`Active window changed`, `Target window title changed`, `New dialog/status`, `Focus moved`, `Visible controls updated`, or `field value confirmed`).
   - If no observable change occurred, returns an explicit `Verification warning: ... no observable UI state change was detected` rather than assuming success.

---

## 5. How Consequential Actions & Secrets Are Protected

- **Explicit HUD Confirmation Gate (`core/confirm.py`):** Clicking destructive or consequential controls (`Delete`, `Remove`, `Uninstall`, `Format`, `Pay`, `Purchase`, `Checkout`, `Transfer`, `Send`, `Reset`, or submitting consequential business/CRM records) is automatically parked behind the PyQt6 HUD `ConfirmBanner`. The action only executes if you click **CONFIRM** on screen.
- **Wait-Before-Submit Workflow:** `ui_fill_form` defaults to `wait_before_submit=True`, filling and verifying all fields and stopping so you can inspect the prepared form before authorizing submission.
- **Secret Redaction:** Any control with `IsPassword=True`, `control_type="PasswordBox"`, or a label/AutomationId matching `password`, `pin`, `token`, `secret`, `api_key`, `cvv`, or `otp` has its value redacted as `[REDACTED]` in all logs, snapshots, and return strings, and its value is never read back after typing.

---

## 6. Windows Requirements, Known Limitations & Troubleshooting

- **Windows-Only Dependencies:** Native UI Automation inspection requires Windows (`sys_platform == "win32"`) with `pywinauto`, `pywin32`, and `comtypes` installed (`pip install pywinauto pywin32 comtypes`).
- **Elevated (Administrator) Windows:** Due to Windows User Interface Privilege Isolation (UIPI), a standard user process cannot inspect or control an application running as Administrator. Riya detects this and reports an elevation boundary error instead of attempting to bypass Windows security.
- **Custom-Drawn / Non-UIA Canvases:** Legacy Win32/DirectX/OpenGL apps that do not expose a UIA accessibility tree will show few child controls in `ui_inspect`. When needed, pass `allow_vision_fallback=True` (or use `screen_click`), which verifies screenshot freshness (`<= 5s`), vision confidence (`>= 0.70`), and window bounds before clicking coordinates.
