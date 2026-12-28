"""
tests/test_step2c_windows_ui.py — Automated test suite for Step 2C:
Windows Desktop UI Automation (UIA), Safe Window Targeting, Vision Fallback,
Closed-Loop Post-Action Verification, Multi-Step Task Execution, and Safety Gates.
"""
from __future__ import annotations

import hashlib
import platform
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from actions import computer_control as cc
from core import confirm
from core.action_loader import discover_actions

PROJECT_ROOT = Path(__file__).resolve().parent.parent


class FakeRect:
    def __init__(self, left: int = 100, top: int = 100, right: int = 500, bottom: int = 400):
        self.left = left
        self.top = top
        self.right = right
        self.bottom = bottom


class FakeControl:
    def __init__(
        self,
        name: str | None = "",
        control_type: str = "Button",
        auto_id: str | None = "",
        class_name: str | None = "Button",
        visible: bool = True,
        enabled: bool = True,
        focused: bool = False,
        is_password: bool = False,
        value: str | None = None,
        checked: bool = False,
        rect: FakeRect | None = None,
        is_stale: bool = False,
        is_inaccessible: bool = False,
        on_invoke=None,
    ):
        self._name = name
        self._control_type = control_type
        self._auto_id = auto_id
        self._class_name = class_name
        self._visible = visible
        self._enabled = enabled
        self._focused = focused
        self._is_password = is_password
        self.value = value
        self.checked = checked
        self._rect = rect or FakeRect(120, 140, 260, 180)
        self.is_stale = is_stale
        self.is_inaccessible = is_inaccessible
        self._on_invoke = on_invoke
        self.invoked_count = 0
        self.selected_count = 0
        self.toggled_count = 0

    def window_text(self):
        if self._name is None:
            raise RuntimeError("Property unavailable")
        return self._name

    def control_type(self):
        return self._control_type

    def automation_id(self):
        if self._auto_id is None:
            raise RuntimeError("AutomationId unavailable")
        return self._auto_id

    def class_name(self):
        if self._class_name is None:
            raise RuntimeError("ClassName unavailable")
        return self._class_name

    def is_visible(self):
        return self._visible

    def is_enabled(self):
        return self._enabled

    def has_keyboard_focus(self):
        return self._focused

    def is_password(self):
        return self._is_password

    def rectangle(self):
        return self._rect

    def get_value(self):
        return self.value

    def set_edit_text(self, text: str):
        if self.is_stale:
            raise RuntimeError("Element is stale")
        self.value = str(text)
        self._focused = True

    def get_toggle_state(self):
        return 1 if self.checked else 0

    def toggle(self):
        if self.is_stale:
            raise RuntimeError("Element is stale")
        self.toggled_count += 1
        self.checked = not self.checked
        if self._on_invoke:
            self._on_invoke(self)

    def select(self):
        if self.is_stale:
            raise RuntimeError("Element is stale")
        self.selected_count += 1
        self._focused = True
        if self._on_invoke:
            self._on_invoke(self)

    def invoke(self):
        if self.is_stale:
            raise RuntimeError("Element is stale")
        self.invoked_count += 1
        if self._on_invoke:
            self._on_invoke(self)


class FakeWindow:
    def __init__(
        self,
        title: str = "Sample App",
        process_name: str = "sample.exe",
        process_id: int = 4200,
        handle: int = 1001,
        class_name: str = "MainWindow",
        visible: bool = True,
        enabled: bool = True,
        focused: bool = True,
        controls: list[FakeControl] | None = None,
        rect: FakeRect | None = None,
        is_elevated_inaccessible: bool = False,
    ):
        self._title = title
        self.process_name = process_name
        self._pid = process_id
        self.handle = handle
        self._class_name = class_name
        self._visible = visible
        self._enabled = enabled
        self._focused = focused
        self.controls = list(controls or [])
        self._rect = rect or FakeRect(100, 100, 900, 700)
        self.is_elevated_inaccessible = is_elevated_inaccessible

    def window_text(self):
        return self._title

    def process_id(self):
        return self._pid

    def class_name(self):
        return self._class_name

    def is_visible(self):
        return self._visible

    def is_enabled(self):
        return self._enabled

    def has_keyboard_focus(self):
        return self._focused

    def rectangle(self):
        return self._rect

    def descendants(self):
        if self.is_elevated_inaccessible:
            raise PermissionError("UIPI elevation boundary")
        return list(self.controls)

    def set_focus(self):
        self._focused = True


class FakeUIAProvider:
    def __init__(self, windows: list[FakeWindow] | None = None, available: bool = True, reason: str = "ok"):
        self.windows = list(windows or [])
        self.available = available
        self.reason = reason

    def is_available(self) -> tuple[bool, str]:
        return self.available, self.reason

    def list_windows(self, include_hidden: bool = False) -> list[FakeWindow]:
        if include_hidden:
            return list(self.windows)
        return [w for w in self.windows if w.is_visible()]

    def get_active_window(self) -> FakeWindow | None:
        for w in self.windows:
            if w.is_visible() and w.has_keyboard_focus():
                return w
        vis = [w for w in self.windows if w.is_visible()]
        return vis[0] if vis else None


class TestStep2CWindowsUIAutomation(unittest.TestCase):
    """Deterministic unit and integration tests for Step 2C capabilities."""

    def setUp(self):
        confirm.reset()
        self.confirmed_prompts: list[tuple[str, str]] = []
        confirm.bind(
            show=lambda title, detail: self.confirmed_prompts.append((title, detail)),
            hide=lambda: None,
            log=lambda msg: None,
        )

    def tearDown(self):
        cc.set_uia_provider(None)
        confirm.reset()

    def _build_standard_window(self) -> FakeWindow:
        win = FakeWindow(title="Riya CRM Desktop", process_name="riyacrm.exe", process_id=5120, handle=2048)

        def _open_settings(_ctrl):
            win._title = "Riya CRM Desktop - Settings"
            win.controls.append(
                FakeControl(
                    name="Settings Dialog",
                    control_type="Dialog",
                    auto_id="dlg_settings",
                )
            )
            win.controls.append(
                FakeControl(
                    name="Enable Dark Mode",
                    control_type="CheckBox",
                    auto_id="chk_dark_mode",
                    checked=True,
                )
            )

        win.controls = [
            FakeControl(name="Settings", control_type="Button", auto_id="btn_settings", on_invoke=_open_settings),
            FakeControl(name="Search Customer", control_type="Edit", auto_id="txt_search", value="", focused=True),
            FakeControl(name="Customer Name", control_type="Edit", auto_id="txt_cust_name", value=""),
            FakeControl(name="Company Email", control_type="Edit", auto_id="txt_cust_email", value="existing@acme.com"),
            FakeControl(name="API Secret Token", control_type="Edit", auto_id="txt_secret_token", is_password=True, value="super-secret"),
            FakeControl(name="Save Draft", control_type="Button", auto_id="btn_save_draft", on_invoke=lambda _: win.controls.append(FakeControl(name="Draft Saved", control_type="StatusBar", auto_id="status_saved"))),
            FakeControl(name="NoOp Button", control_type="Button", auto_id="btn_noop", on_invoke=lambda _: None),
            FakeControl(name="Delete All Records", control_type="Button", auto_id="btn_delete_all", on_invoke=lambda _: setattr(win, "_title", "Deleted")),
            FakeControl(name="Export Disabled", control_type="Button", auto_id="btn_disabled", enabled=False),
            FakeControl(name="Hidden Debug Button", control_type="Button", auto_id="btn_hidden", visible=False),
            FakeControl(name="", control_type="Pane", auto_id=None, class_name="CustomPane"),
            FakeControl(name="Corrupt Control", control_type="Custom", is_inaccessible=True),
        ]
        return win

    def test_01_ui_inspect_returns_structured_bounded_schema(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        params: dict = {"action": "ui_inspect", "max_controls": 6}
        out = cc.computer_control(params)

        self.assertIn("Window: 'Riya CRM Desktop'", out)
        snap = params.get("_last_ui_snapshot")
        self.assertIsNotNone(snap)
        self.assertEqual(snap["status"], "ok")
        self.assertEqual(snap["window"]["title"], "Riya CRM Desktop")
        self.assertEqual(snap["window"]["process_name"], "riyacrm.exe")
        self.assertEqual(snap["window"]["process_id"], 5120)
        self.assertEqual(snap["window"]["handle"], 2048)
        self.assertTrue(snap["window"]["handle_is_temporary"])
        self.assertEqual(len(snap["controls"]), 6)
        self.assertTrue(snap["truncated"])
        self.assertEqual(snap["skipped_inaccessible"], 1)
        self.assertEqual(snap["focused_control"]["name"], "Search Customer")

        # Inspect full controls to check <empty> vs <unavailable> and secret redaction
        params_full: dict = {"action": "ui_inspect", "max_controls": 40}
        cc.computer_control(params_full)
        full_controls = params_full["_last_ui_snapshot"]["controls"]
        names = [c["name"] for c in full_controls]
        self.assertNotIn("Hidden Debug Button", names)

        pane_ctrl = [c for c in full_controls if c["control_type"] == "Pane"][0]
        self.assertEqual(pane_ctrl["name"], "<empty>")
        self.assertEqual(pane_ctrl["auto_id"], "<unavailable>")

        secret_ctrl = [c for c in full_controls if c["auto_id"] == "txt_secret_token"][0]
        self.assertTrue(secret_ctrl["is_sensitive"])
        self.assertEqual(secret_ctrl["value_preview"], "[REDACTED]")

    def test_02_missing_and_elevated_windows_produce_clear_errors(self):
        elevated_win = FakeWindow(
            title="Administrator: Command Prompt",
            process_name="cmd.exe",
            process_id=900,
            handle=999,
            is_elevated_inaccessible=True,
        )
        cc.set_uia_provider(FakeUIAProvider([elevated_win]))

        missing_res = cc.computer_control({"action": "ui_inspect", "window_title": "NonExistentApp"})
        self.assertIn("was not found or has closed", missing_res)

        elevated_res = cc.computer_control({"action": "ui_inspect", "window_title": "Administrator"})
        self.assertIn("elevated privileges", elevated_res)

    def test_03_multiple_matching_windows_are_handled_safely(self):
        w1 = FakeWindow(title="notes_1.txt - Notepad", process_name="notepad.exe", process_id=101, handle=11)
        w2 = FakeWindow(title="notes_2.txt - Notepad", process_name="notepad.exe", process_id=102, handle=22)
        cc.set_uia_provider(FakeUIAProvider([w1, w2]))

        params: dict = {"action": "ui_inspect", "window_title": "Notepad"}
        res = cc.computer_control(params)
        self.assertIn("Multiple windows (2) match 'Notepad'", res)
        self.assertEqual(params["_last_ui_snapshot"]["status"], "ambiguous_window")
        self.assertEqual(len(params["_last_ui_snapshot"]["candidates"]), 2)

        # Disambiguating by process_id succeeds cleanly
        res_disambig = cc.computer_control({"action": "ui_inspect", "window_title": "Notepad", "process_id": 102})
        self.assertIn("Window: 'notes_2.txt - Notepad'", res_disambig)

    def test_04_ambiguous_controls_do_not_cause_arbitrary_clicks(self):
        win = FakeWindow(title="Dual Save App")
        b1 = FakeControl(name="Save", control_type="Button", auto_id="btn_save_top")
        b2 = FakeControl(name="Save", control_type="Button", auto_id="btn_save_bottom")
        win.controls = [b1, b2]
        cc.set_uia_provider(FakeUIAProvider([win]))

        params: dict = {"action": "ui_click", "control_name": "Save"}
        res = cc.computer_control(params)
        self.assertIn("Ambiguous control target: 2 controls match 'Save'", res)
        self.assertEqual(b1.invoked_count, 0)
        self.assertEqual(b2.invoked_count, 0)

    def test_05_disabled_controls_are_not_clicked(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        res = cc.computer_control({"action": "ui_click", "control_name": "Export Disabled"})
        self.assertIn("control is disabled (enabled=False)", res)

    def test_06_hidden_controls_are_handled_correctly(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        res_click = cc.computer_control({"action": "ui_click", "control_name": "Hidden Debug Button"})
        self.assertIn("hidden or off-screen (visible=False)", res_click)

        res_type = cc.computer_control({
            "action": "ui_type",
            "control_name": "Hidden Debug Button",
            "text": "abc",
        })
        self.assertIn("hidden (visible=False)", res_type)

    def test_07_text_entry_is_verified_and_protects_existing_text(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        # Typing into empty field succeeds and verifies readback
        params: dict = {"action": "ui_type", "control_name": "Search Customer", "text": "Hosahalli Enterprises"}
        res = cc.computer_control(params)
        self.assertIn("Verified state: field value confirmed", res)
        self.assertTrue(params["_last_verification"]["verified"])

        # Typing into non-input Button control is rejected
        res_btn = cc.computer_control({"action": "ui_type", "control_name": "Settings", "text": "hello"})
        self.assertIn("cannot accept text entry", res_btn)

        # Typing into a field that already has text without replace=True refuses to overwrite
        res_existing = cc.computer_control({
            "action": "ui_type",
            "control_name": "Company Email",
            "text": "new@acme.com",
        })
        self.assertIn("Refusing to overwrite existing content automatically", res_existing)

        # With replace=True, overwrites and verifies
        res_replace = cc.computer_control({
            "action": "ui_type",
            "control_name": "Company Email",
            "text": "new@acme.com",
            "replace": True,
        })
        self.assertIn("Verified state: field value confirmed", res_replace)

    def test_08_sensitive_field_values_are_redacted(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        secret_value = "MyTopSecretPassword#2026"
        params: dict = {
            "action": "ui_type",
            "control_name": "API Secret Token",
            "text": secret_value,
            "replace": True,
        }
        res = cc.computer_control(params)
        self.assertNotIn(secret_value, res)
        self.assertIn("[REDACTED]", res)
        self.assertIn("secret value readback skipped for security", res)
        self.assertTrue(params["_last_verification"]["redacted"])

    def test_09_stale_controls_trigger_safe_recovery_or_clear_failure(self):
        win = self._build_standard_window()
        stale_btn = FakeControl(name="Dynamic Refresh", control_type="Button", auto_id="btn_dyn", is_stale=True)
        fresh_btn = FakeControl(
            name="Dynamic Refresh",
            control_type="Button",
            auto_id="btn_dyn",
            is_stale=False,
            on_invoke=lambda _: setattr(win, "_title", "Refreshed App"),
        )
        # First descendants() call returns stale_btn during initial lookup if we swap on recovery
        win.controls.append(fresh_btn)
        cc.set_uia_provider(FakeUIAProvider([win]))

        # Stale control_index mismatch is caught safely
        res_stale_idx = cc.computer_control({
            "action": "ui_click",
            "control_index": 99,
        })
        self.assertIn("Stale UI control reference", res_stale_idx)

        # Simulate control handle becoming stale right before invoke, then recovering on re-inspection
        flaky_btn = FakeControl(name="Flaky Save", control_type="Button", auto_id="btn_flaky", is_stale=True)
        recovered_btn = FakeControl(
            name="Flaky Save",
            control_type="Button",
            auto_id="btn_flaky",
            is_stale=False,
            on_invoke=lambda _: setattr(win, "_title", "Saved via Recovery"),
        )
        win.controls = [flaky_btn]
        orig_resolve = cc._resolve_target_window

        call_counter = {"n": 0}

        def _recovering_resolve(*args, **kwargs):
            call_counter["n"] += 1
            if call_counter["n"] >= 3:
                win.controls = [recovered_btn]
            return orig_resolve(*args, **kwargs)

        with patch.object(cc, "_resolve_target_window", side_effect=_recovering_resolve):
            res_rec = cc.computer_control({"action": "ui_click", "control_name": "Flaky Save"})
        self.assertIn("Clicked 'Flaky Save'", res_rec)
        self.assertIn("Saved via Recovery", res_rec)

    def test_10_post_action_verification_distinguishes_success_from_no_change(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        # Action that causes observable state change (Settings opens dialog & changes title)
        params_ok: dict = {"action": "ui_click", "control_name": "Settings"}
        res_ok = cc.computer_control(params_ok)
        self.assertIn("Verified state:", res_ok)
        self.assertTrue(params_ok["_last_verification"]["verified"])

        # Action that does nothing (NoOp Button) reports verification warning
        params_noop: dict = {"action": "ui_click", "control_name": "NoOp Button"}
        res_noop = cc.computer_control(params_noop)
        self.assertIn("Verification warning:", res_noop)
        self.assertIn("no observable UI state change was detected", res_noop)
        self.assertFalse(params_noop["_last_verification"]["verified"])

    def test_11_risky_actions_invoke_confirmation_mechanism(self):
        win = self._build_standard_window()
        cc.set_uia_provider(FakeUIAProvider([win]))

        res_gate = cc.computer_control({"action": "ui_click", "control_name": "Delete All Records"})
        self.assertIn("Confirmation required", res_gate)
        self.assertEqual(len(self.confirmed_prompts), 1)
        self.assertEqual(win.window_text(), "Riya CRM Desktop")

        # Cancelling prevents execution
        cancel_msg = confirm.resolve(False)
        self.assertIn("Cancelled", cancel_msg)
        self.assertEqual(win.window_text(), "Riya CRM Desktop")

        # Requesting again and approving executes and verifies
        cc.computer_control({"action": "ui_click", "control_name": "Delete All Records"})
        approve_msg = confirm.resolve(True)
        self.assertIn("Clicked 'Delete All Records'", approve_msg)
        self.assertEqual(win.window_text(), "Deleted")

    def test_12_wait_before_submit_does_not_submit_form_prematurely(self):
        win = self._build_standard_window()
        submit_btn = FakeControl(
            name="Submit",
            control_type="Button",
            auto_id="btn_submit",
            on_invoke=lambda _: setattr(win, "_title", "Submitted"),
        )
        win.controls.append(submit_btn)
        cc.set_uia_provider(FakeUIAProvider([win]))

        params: dict = {
            "action": "ui_fill_form",
            "fields": {
                "Customer Name": "Ananda Boss",
                "Company Email": "boss@example.com",
                "API Secret Token": "HiddenToken999",
            },
            "wait_before_submit": True,
        }
        res = cc.computer_control(params)
        self.assertIn("3/3 fields filled and verified", res)
        self.assertIn("Stopped before submitting as requested", res)
        self.assertNotIn("HiddenToken999", res)
        self.assertEqual(submit_btn.invoked_count, 0)
        self.assertTrue(params["_last_form_report"]["waited_before_submit"])
        self.assertFalse(params["_last_form_report"]["submitted"])

    def test_13_multi_step_task_execution_and_adaptive_plan_recovery(self):
        win = self._build_standard_window()
        # Rename 'Settings' button to 'Preferences' to test adaptive plan recovery when UI differs
        win.controls[0]._name = "Preferences"
        cc.set_uia_provider(FakeUIAProvider([win]))

        params: dict = {
            "action": "run_task",
            "goal": "Inspect the window, navigate to Settings, and tell me which options are available",
            "window_title": "Riya CRM Desktop",
        }
        res = cc.computer_control(params)
        self.assertIn("Multi-Step Task Report (COMPLETED)", res)
        self.assertIn("[Plan adapted: 'Settings' -> 'Preferences']", res)
        report = params["_last_task_report"]
        self.assertEqual(report["status"], "completed")
        self.assertEqual(len(report["completed_steps"]), 3)
        self.assertEqual(len(report["failed_steps"]), 0)

    def test_14_tool_declarations_contain_correct_parameters_without_duplicates(self):
        registry = discover_actions(PROJECT_ROOT / "actions")
        self.assertTrue(registry.has("computer_control"))
        decls = [d for d in registry.get_tool_declarations() if d["name"] == "computer_control"]
        self.assertEqual(len(decls), 1)
        props = decls[0]["parameters"]["properties"]
        for expected_key in (
            "action", "window_title", "process_name", "process_id", "handle",
            "control_name", "control_type", "auto_id", "control_index",
            "max_controls", "text", "replace", "append", "fields",
            "wait_before_submit", "submit", "goal", "steps", "allow_vision_fallback",
        ):
            self.assertIn(expected_key, props)

    def test_15_missing_windows_apis_and_vision_fallback_safety(self):
        # When UIA is unavailable (e.g. non-Windows without custom provider), returns clear explanation & alternatives
        cc.set_uia_provider(
            FakeUIAProvider(
                windows=[],
                available=False,
                reason="Windows UI Automation requires Windows. Available alternatives: screenshot, screen_find, screen_click.",
            )
        )
        params: dict = {"action": "ui_inspect"}
        res = cc.computer_control(params)
        self.assertIn("requires Windows", res)
        self.assertIn("screen_find", res)
        self.assertEqual(params["_last_ui_snapshot"]["status"], "unavailable")

        # Vision fallback refuses low-confidence coordinate clicks
        with patch.object(
            cc,
            "_screen_find_with_metadata",
            return_value={
                "x": 200,
                "y": 200,
                "confidence": 0.42,
                "screen_w": 1920,
                "screen_h": 1080,
                "captured_at": cc.time.monotonic(),
            },
        ):
            low_conf_res = cc._verified_vision_click_fallback("Uncertain Button")
            self.assertIn("below safety threshold", low_conf_res)

    def test_16_long_term_memory_untouched_in_step2c(self):
        mem_path = PROJECT_ROOT / "memory" / "long_term.json"
        orig_path = PROJECT_ROOT / ".backups_step2c" / "memory__long_term.json.step2b.orig"
        if orig_path.exists():
            self.assertEqual(
                hashlib.sha256(mem_path.read_bytes()).hexdigest(),
                hashlib.sha256(orig_path.read_bytes()).hexdigest(),
                "User's memory/long_term.json was modified during testing!",
            )


@unittest.skipUnless(platform.system() == "Windows", "Requires Windows desktop UIA session")
class TestWindowsLiveUIASmoke(unittest.TestCase):
    """Real Windows UIA smoke test (executed only on Windows hosts)."""

    def test_live_windows_uia_list_windows(self):
        if not getattr(cc, "_PYWINAUTO", False):
            detail = getattr(cc, "_PYWINAUTO_IMPORT_ERROR", "") or "pywinauto unavailable"
            self.skipTest(
                f"Optional Windows UIA live smoke prerequisite unavailable ({detail}); "
                "requires loadable pywinauto + pywin32 win32ui/MFC runtime."
            )
        cc.set_uia_provider(None)
        params: dict = {"action": "ui_list_windows"}
        out = cc.computer_control(params)
        self.assertTrue(
            out.startswith("Visible desktop windows") or "No visible top-level" in out,
            f"Unexpected output: {out}",
        )


if __name__ == "__main__":
    unittest.main()
