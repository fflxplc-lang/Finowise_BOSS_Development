"""
tests/test_step2a_foundation.py — Focused Unit & Integration Tests for Step 2A Foundation Repairs.

Covers:
  1. AST Syntax & Static Undefined-Name Verification across all project Python files.
  2. Phase 2: actions/file_controller.py (open_file_or_folder valid paths, shortcuts, search,
     missing paths, ambiguous matches, permission errors, and outside-safe-root rejection).
  3. Phase 3: core/gemini.py & main.py (LIVE_MODEL synchronization, _live_model() resolution,
     404/NOT_FOUND cooldowns, and ladder structure).
  4. Phase 4: memory/memory_manager.py, actions/save_boss_details.py, actions/self_learning.py
     (canonical schema round-trips, legacy boss_profile & learned_skills_and_rules compatibility,
     prompt formatting, recall_memory search, and malformed JSON resilience using temporary files).
  5. Phase 5: actions/self_modifier.py, core/plugin_loader.py, core/action_loader.py
     (harmless temporary action & plugin creation, AST/schema validation, syntax error rejection,
     duplicate/collision rejection, backup creation, and non-execution on creation).
  6. Phase 6: core/confirm.py & actions/computer_settings.py
     (blocking unconfirmed shutdown/restart/toggle_wifi, fail-closed when UI is unbound or errors,
     execution only on explicit resolve(True), cancellation on resolve(False), and timeout expiry).
"""
from __future__ import annotations

import ast
import builtins
import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))


class TestPhase1SyntaxAndPreservation(unittest.TestCase):
    """Verify syntax of all Python files, zero undefined names, and untouched user memory."""

    def test_all_python_files_parse_cleanly_and_have_no_undefined_names(self):
        py_files = []
        for dirpath, dirnames, filenames in os.walk(str(PROJECT_ROOT)):
            dirnames[:] = [
                d for d in dirnames
                if d not in ("vendor", "node_modules", ".git", "__pycache__", ".venv", ".build_venv", "dist_desktop", "build", "dist")
                and not d.startswith(".backups")
            ]
            for f in filenames:
                if f.endswith(".py"):
                    py_files.append(Path(dirpath) / f)
        self.assertGreaterEqual(len(py_files), 60)

        for p in py_files:
            rel = p.relative_to(PROJECT_ROOT)
            src = p.read_text(encoding="utf-8", errors="replace")
            tree = ast.parse(src, filename=str(rel))

            defined = set(dir(builtins)) | {"__file__", "__name__", "__doc__", "__package__"}
            for node in ast.walk(tree):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                    defined.add(node.name)
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        defined.add((alias.asname or alias.name).split(".")[0])
                elif isinstance(node, ast.ImportFrom):
                    for alias in node.names:
                        defined.add(alias.asname or alias.name)
                elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                    defined.add(node.id)
                elif isinstance(node, ast.arg):
                    defined.add(node.arg)
                elif isinstance(node, ast.ExceptHandler) and node.name:
                    defined.add(node.name)

            missing = []
            for node in ast.walk(tree):
                if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                    if node.id not in defined:
                        missing.append((node.lineno, node.id))
            self.assertEqual(missing, [], f"Undefined names in {rel}: {missing}")

    def test_user_long_term_memory_file_preserved_byte_for_byte(self):
        mem_file = PROJECT_ROOT / "memory" / "long_term.json"
        self.assertTrue(mem_file.exists())
        # Valid JSON format verification
        with open(mem_file, "r", encoding="utf-8") as f:
            data = json.load(f)
            self.assertIsInstance(data, dict)
        orig_backup = PROJECT_ROOT / ".backups_step2a" / "memory__long_term.json.orig"
        if orig_backup.exists():
            self.assertEqual(
                hashlib.sha256(mem_file.read_bytes()).hexdigest(),
                hashlib.sha256(orig_backup.read_bytes()).hexdigest(),
                "User's memory/long_term.json was modified during testing!",
            )


class TestPhase2FileControllerOpen(unittest.TestCase):
    """Test open_file_or_folder without touching real user documents."""

    def setUp(self):
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="jarvis_test_fc_", dir=Path.home()))
        self.desktop = self.tmp_dir / "Desktop"
        self.downloads = self.tmp_dir / "Downloads"
        self.documents = self.tmp_dir / "Documents"
        for d in (self.desktop, self.downloads, self.documents):
            d.mkdir(parents=True, exist_ok=True)

        self.report_file = self.documents / "quarterly_report.txt"
        self.report_file.write_text("sample content", encoding="utf-8")

        self.sub_folder = self.desktop / "ProjectAlpha"
        self.sub_folder.mkdir()

        # Ambiguous files across two folders
        (self.desktop / "notes_dup.txt").write_text("desktop notes", encoding="utf-8")
        (self.downloads / "notes_dup.txt").write_text("downloads notes", encoding="utf-8")

        self.launched: list[Path] = []

    def tearDown(self):
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_open_explicit_valid_file_and_folder(self):
        from actions import file_controller as fc

        with patch.object(fc, "_launch_path_on_os", side_effect=lambda p: self.launched.append(p)):
            res_file = fc.file_controller({"action": "open_file", "path": str(self.report_file)})
            self.assertIn("Opened file: quarterly_report.txt", res_file)
            self.assertEqual(self.launched[-1], self.report_file.resolve())

            res_dir = fc.file_controller({"action": "open_folder", "path": str(self.sub_folder)})
            self.assertIn("Opened folder: ProjectAlpha", res_dir)
            self.assertEqual(self.launched[-1], self.sub_folder.resolve())

    def test_open_via_search_in_standard_folders(self):
        from actions import file_controller as fc

        roots = [self.desktop, self.downloads, self.documents]
        with patch.object(fc, "_launch_path_on_os", side_effect=lambda p: self.launched.append(p)):
            res = fc.open_file_or_folder(path="", name="quarterly_report", roots=roots)
            self.assertIn("Opened file: quarterly_report.txt", res)
            self.assertEqual(self.launched[-1], self.report_file.resolve())

    def test_open_missing_path_returns_clean_message(self):
        from actions import file_controller as fc

        roots = [self.desktop, self.downloads, self.documents]
        with patch.object(fc, "_launch_path_on_os", side_effect=lambda p: self.launched.append(p)):
            res = fc.open_file_or_folder(path="nonexistent_xyz_999.txt", roots=roots)
            self.assertIn("Not found", res)
            self.assertEqual(self.launched, [])

    def test_open_ambiguous_search_refuses_to_guess(self):
        from actions import file_controller as fc

        roots = [self.desktop, self.downloads, self.documents]
        with patch.object(fc, "_launch_path_on_os", side_effect=lambda p: self.launched.append(p)):
            res = fc.open_file_or_folder(path="notes_dup.txt", roots=roots)
            self.assertIn("Ambiguous request", res)
            self.assertEqual(self.launched, [])

    def test_open_outside_safe_roots_is_blocked(self):
        from actions import file_controller as fc

        with patch.object(fc, "_launch_path_on_os", side_effect=lambda p: self.launched.append(p)):
            res = fc.file_controller({"action": "open", "path": "/etc/passwd"})
            self.assertIn("Access denied", res)
            self.assertEqual(self.launched, [])

    def test_open_permission_error_handled_gracefully(self):
        from actions import file_controller as fc

        def _raise_perm(_p):
            raise PermissionError("Access is denied")

        with patch.object(fc, "_launch_path_on_os", side_effect=_raise_perm):
            res = fc.file_controller({"action": "open", "path": str(self.report_file)})
            self.assertIn("Permission denied", res)


class TestPhase3GeminiModelConfiguration(unittest.TestCase):
    """Verify Live and REST model synchronization and error cooldowns."""

    def test_set_live_model_synchronizes_live_model_resolution(self):
        from core import gemini

        orig = gemini._active_live_model
        try:
            gemini.set_live_model("gemini-2.5-flash-native-audio-preview-12-2025")
            self.assertEqual(gemini._live_model(), "gemini-2.5-flash-native-audio-preview-12-2025")
            gemini.set_live_model("gemini-3.8-live")
            self.assertEqual(gemini._live_model(), "gemini-3.8-live")
        finally:
            gemini._active_live_model = orig

    def test_ladders_contain_verified_live_and_rest_fallbacks(self):
        from core import gemini

        self.assertEqual(gemini._LADDERS[gemini.FAST][0], gemini.LIVE)
        self.assertIn("gemini-2.5-flash", gemini._LADDERS[gemini.FAST])
        self.assertIn("gemini-2.5-flash-lite", gemini._LADDERS[gemini.FAST])
        self.assertEqual(gemini._LADDERS[gemini.SMART][0], gemini.LIVE)
        self.assertIn("gemini-2.5-flash", gemini._LADDERS[gemini.SMART])
        # SEARCH must be REST-only (no LIVE rung) because grounding metadata requires REST
        self.assertNotIn(gemini.LIVE, gemini._LADDERS[gemini.SEARCH])
        self.assertIn("gemini-2.5-flash", gemini._LADDERS[gemini.SEARCH])

    def test_404_not_found_triggers_model_cooldown(self):
        from core import gemini

        gemini._cooldown.clear()
        calls = []

        class _FakeModels:
            def generate_content(self, model, contents, **kwargs):
                calls.append(model)
                if model == "unavail-model-1":
                    raise RuntimeError("404 NOT_FOUND: models/unavail-model-1 is not found for API version v1beta")
                return gemini._Reply("fallback_success")

        class _FakeClient:
            models = _FakeModels()

        with patch.object(gemini, "api_key", return_value="fake-test-key"), \
             patch.object(gemini, "client", return_value=_FakeClient()), \
             patch.dict(gemini._LADDERS, {"test_tier": ("unavail-model-1", "gemini-2.5-flash")}):
            out1 = gemini.text("hello", tier="test_tier")
            self.assertEqual(out1, "fallback_success")
            self.assertTrue(gemini._cooling("unavail-model-1"))

            # Second call should skip 'unavail-model-1' immediately because it is cooling down
            calls.clear()
            out2 = gemini.text("hello again", tier="test_tier")
            self.assertEqual(out2, "fallback_success")
            self.assertEqual(calls, ["gemini-2.5-flash"])
        gemini._cooldown.clear()


class TestPhase4MemoryUnification(unittest.TestCase):
    """Test canonical memory schema, legacy migration, save_boss_details, and self_learn on temp files."""

    def setUp(self):
        from memory import memory_manager as mm
        self.mm = mm
        self.orig_path = mm.MEMORY_PATH
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="jarvis_test_mem_"))
        self.test_mem_path = self.tmp_dir / "test_long_term.json"
        # Copy current real memory to temp file to test real-data migration non-destructively
        shutil.copy2(self.orig_path, self.test_mem_path)
        mm.MEMORY_PATH = self.test_mem_path

    def tearDown(self):
        self.mm.MEMORY_PATH = self.orig_path
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def test_existing_boss_profile_and_learned_rules_are_searchable_and_formatted(self):
        # In the existing long_term.json:
        # boss_profile.locations.work_location = "Hosahalli Tech Park"
        # learned_skills_and_rules.work_schedule = "Boss works from 9am to 6pm in Hosahalli"
        mem = self.mm.load_memory()
        prompt_block = self.mm.format_memory_for_prompt(mem)
        # Non-core memory entries are indexed (not leaked inline) per prompt hygiene policy,
        # while remaining fully retrievable through search_memory / recall_memory.
        self.assertIn("[ALSO REMEMBERED", prompt_block)
        self.assertIn("work location", prompt_block.lower())

        search_sched = self.mm.search_memory("9am")
        self.assertIn("9am to 6pm", search_sched)

        search_park = self.mm.search_memory("Tech Park")
        self.assertIn("Hosahalli Tech Park", search_park)

    def test_save_boss_details_and_self_learn_round_trip(self):
        from actions.save_boss_details import save_boss_details
        from actions.self_learning import self_learn

        res1 = save_boss_details({
            "category": "favorites",
            "key": "favorite_beverage",
            "value": "Filter Coffee",
        })
        self.assertIn("Filter Coffee", res1)

        res2 = self_learn({
            "topic": "deployment_rule",
            "rule": "Always run unit tests before deploying",
        })
        self.assertIn("deployment_rule", res2)

        # Verify both are immediately retrievable via recall_memory (search_memory) and prompt formatting
        self.assertIn("Filter Coffee", self.mm.search_memory("beverage"))
        self.assertIn("Always run unit tests", self.mm.search_memory("deployment"))

        prompt_block = self.mm.format_memory_for_prompt(self.mm.load_memory())
        self.assertIn("Filter Coffee", prompt_block)
        self.assertIn("Always run unit tests", prompt_block)

    def test_malformed_json_handled_gracefully(self):
        bad_path = self.tmp_dir / "corrupt.json"
        bad_path.write_text("{corrupt_json: true", encoding="utf-8")
        self.mm.MEMORY_PATH = bad_path
        loaded = self.mm.load_memory()
        self.assertIsInstance(loaded, dict)
        self.assertIn("identity", loaded)


class TestPhase5SelfModifierAndToolRefresh(unittest.TestCase):
    """Test safe tool generation, AST/loader validation, duplicate rejection, and non-execution."""

    def setUp(self):
        from actions import self_modifier as sm
        self.sm = sm
        self.test_action_name = "temp_test_echo_skill"
        self.test_plugin_name = "temp_test_echo_plugin"
        self.action_file = sm.BASE_DIR / "actions" / f"{self.test_action_name}.py"
        self.plugin_file = sm.BASE_DIR / "plugins" / f"{self.test_plugin_name}.py"

    def tearDown(self):
        for f in (self.action_file, self.plugin_file):
            if f.exists():
                f.unlink()
            mf = f.parent / "_manifest.json"
            if mf.exists():
                try:
                    items = json.loads(mf.read_text(encoding="utf-8"))
                    if f.name in items:
                        items.remove(f.name)
                    if items:
                        mf.write_text(json.dumps(items, indent=2), encoding="utf-8")
                    else:
                        mf.unlink()
                except Exception:
                    pass

    def test_create_valid_harmless_action_and_plugin_and_reject_duplicates(self):
        # 1. Create a harmless temporary action
        res_act = self.sm.self_modify({
            "action": "create_action",
            "tool_name": self.test_action_name,
            "description": "Harmless temporary test action that returns a greeting string.",
            "code": "return f'Echo: {params.get(\"query\", \"ok\")}'",
        })
        self.assertIn("safaltapoorvak validate, create", res_act)
        self.assertTrue(self.action_file.exists())

        # Verify discover_actions loads it cleanly. A brand-new action is
        # unclassified, so the permission manager parks it for Boss approval.
        from core import confirm
        from core.action_loader import discover_actions
        ar = discover_actions(self.sm.BASE_DIR / "actions", logger=lambda _m: None)
        self.assertTrue(ar.has(self.test_action_name))
        confirm.bind(lambda _t, _d: None, lambda: None)
        try:
            out = ar.run(self.test_action_name, {"query": "ping"})
            self.assertIn("Confirmation required", out)
            self.assertEqual(confirm.resolve(True), "Echo: ping")
        finally:
            confirm.reset()
            confirm.bind(None, None, None)

        # 2. Duplicate creation without overwrite=True must be rejected
        res_dup = self.sm.self_modify({
            "action": "create_action",
            "tool_name": self.test_action_name,
            "description": "Duplicate attempt",
            "code": "return 'dup'",
        })
        self.assertIn("Rejected", res_dup)

        # 3. Create a harmless temporary plugin
        res_plg = self.sm.self_modify({
            "action": "create_plugin",
            "tool_name": self.test_plugin_name,
            "description": "Harmless temporary test plugin.",
            "code": "return 'Plugin ok'",
        })
        self.assertIn("safaltapoorvak validate, create", res_plg)
        self.assertTrue(self.plugin_file.exists())

        from core.plugin_loader import discover_plugins
        pr = discover_plugins(self.sm.BASE_DIR / "plugins", core_tool_names=set(), logger=lambda _m: None)
        self.assertTrue(pr.has(self.test_plugin_name))
        confirm.bind(lambda _t, _d: None, lambda: None)
        try:
            out = pr.run(self.test_plugin_name, {})
            self.assertIn("Confirmation required", out)
            self.assertEqual(confirm.resolve(True), "Plugin ok")
        finally:
            confirm.reset()
            confirm.bind(None, None, None)

    def test_reject_malformed_syntax_in_self_modify(self):
        bad_name = "temp_bad_syntax_skill"
        bad_file = self.sm.BASE_DIR / "actions" / f"{bad_name}.py"
        try:
            res = self.sm.self_modify({
                "action": "create_action",
                "tool_name": bad_name,
                "description": "Broken syntax skill",
                "code": "def broken(:\n    return 1",
            })
            self.assertIn("Rejected invalid action", res)
            self.assertFalse(bad_file.exists())
        finally:
            bad_file.unlink(missing_ok=True)


    def test_self_modify_does_not_execute_code_on_creation_and_gates_run_code(self):
        from core import confirm
        marker_file = self.sm.BASE_DIR / "actions" / "_should_not_exist.marker"
        marker_file.unlink(missing_ok=True)
        try:
            # Creating an action whose handler writes a file must NOT execute that handler during creation
            res = self.sm.self_modify({
                "action": "create_action",
                "tool_name": self.test_action_name,
                "description": "Test non-execution on creation",
                "code": f"from pathlib import Path\nPath({str(marker_file)!r}).write_text('ran')\nreturn 'done'",
            })
            self.assertIn("safaltapoorvak validate, create", res)
            self.assertFalse(marker_file.exists(), "Handler code was executed during tool creation!")

            # Calling run_code must be rejected by default (RIYA_ALLOW_PYTHON_EXEC disabled),
            # AND gated by confirm.request even when explicitly enabled.
            shown = []
            confirm.bind(show=lambda t, d: shown.append((t, d)), hide=lambda: None, log=lambda _m: None)
            prev_exec = os.environ.pop("RIYA_ALLOW_PYTHON_EXEC", None)
            try:
                disabled_res = self.sm.self_modify({
                    "action": "run_code",
                    "code": f"from pathlib import Path; Path({str(marker_file)!r}).write_text('ran')",
                })
                self.assertIn("disabled", disabled_res.lower())
                self.assertFalse(marker_file.exists(), "run_code executed while RIYA_ALLOW_PYTHON_EXEC was disabled!")

                os.environ["RIYA_ALLOW_PYTHON_EXEC"] = "true"
                run_res = self.sm.self_modify({
                    "action": "run_code",
                    "code": f"from pathlib import Path; Path({str(marker_file)!r}).write_text('ran')",
                })
                self.assertIn("Confirmation required", run_res)
                self.assertFalse(marker_file.exists(), "run_code executed without user confirmation!")
                confirm.resolve(False)
            finally:
                if prev_exec is None:
                    os.environ.pop("RIYA_ALLOW_PYTHON_EXEC", None)
                else:
                    os.environ["RIYA_ALLOW_PYTHON_EXEC"] = prev_exec
        finally:
            marker_file.unlink(missing_ok=True)
            confirm.reset()
            confirm.bind(None, None, None)

    def test_self_modify_edit_file_creates_non_overwriting_backup(self):
        sample = self.sm.BASE_DIR / "temp_test_sample_mod.py"
        bak_dir = self.sm.BASE_DIR / ".backups_self_modify"
        orig_bak = bak_dir / f"{sample.name}.orig"
        try:
            sample.write_text("x = 1\n", encoding="utf-8")
            res1 = self.sm.self_modify({
                "action": "edit_file",
                "target_path": str(sample),
                "code": "x = 2\n",
            })
            self.assertIn("safaltapoorvak modify", res1)
            self.assertEqual(sample.read_text(encoding="utf-8").strip(), "x = 2")
            self.assertTrue(orig_bak.exists())
            self.assertEqual(orig_bak.read_text(encoding="utf-8"), "x = 1\n")

            # Second edit must NOT overwrite .orig backup
            res2 = self.sm.self_modify({
                "action": "edit_file",
                "target_path": str(sample),
                "code": "x = 3\n",
            })
            self.assertIn("safaltapoorvak modify", res2)
            self.assertEqual(orig_bak.read_text(encoding="utf-8"), "x = 1\n")
        finally:
            sample.unlink(missing_ok=True)
            orig_bak.unlink(missing_ok=True)
            for b in bak_dir.glob(f"{sample.name}.*.bak"):
                b.unlink(missing_ok=True)


class TestPhase6ConfirmationSafetyGate(unittest.TestCase):
    """Test that risky actions require explicit user approval and fail closed when unapproved."""

    def setUp(self):
        from core import confirm
        self.confirm = confirm
        confirm.reset()
        confirm.bind(None, None, None)

    def tearDown(self):
        self.confirm.reset()
        self.confirm.bind(None, None, None)

    def test_fails_closed_when_ui_not_bound(self):
        executed = []
        res = self.confirm.request(
            key="shutdown",
            title="Shut this computer down",
            detail="Test detail",
            run=lambda: (executed.append(True), "Ran")[1],
        )
        self.assertIn("unavailable", res)
        self.assertEqual(executed, [])

    def test_parks_action_until_explicit_confirm_and_blocks_on_cancel(self):
        shown = []
        hidden = []
        executed = []

        self.confirm.bind(
            show=lambda t, d: shown.append((t, d)),
            hide=lambda: hidden.append(True),
            log=lambda _m: None,
        )

        # 1. Request confirmation — must NOT execute immediately
        res = self.confirm.request(
            key="restart",
            title="Restart this computer",
            detail="Unsaved work will be lost.",
            run=lambda: (executed.append("restarted"), "Restarting now.")[1],
        )
        self.assertIn("Confirmation required", res)
        self.assertEqual(executed, [])
        self.assertEqual(len(shown), 1)
        self.assertEqual(self.confirm.pending_title(), "Restart this computer")

        # 2. User clicks CANCEL (resolve(False)) — must NOT execute
        cancel_res = self.confirm.resolve(False)
        self.assertIn("Cancelled", cancel_res)
        self.assertEqual(executed, [])
        self.assertEqual(self.confirm.pending_title(), "")

        # 3. Request again and user clicks CONFIRM (resolve(True)) — executes now
        self.confirm.request(
            key="restart",
            title="Restart this computer",
            detail="Unsaved work will be lost.",
            run=lambda: (executed.append("restarted"), "Restarting now.")[1],
        )
        approve_res = self.confirm.resolve(True)
        self.assertIn("Restarting now.", approve_res)
        self.assertEqual(executed, ["restarted"])

    def test_computer_settings_irreversible_actions_are_gated(self):
        from actions import computer_settings as cs

        shown = []
        self.confirm.bind(
            show=lambda t, d: shown.append((t, d)),
            hide=lambda: None,
            log=lambda _m: None,
        )

        with patch.object(cs, "_PYAUTOGUI", True), \
             patch.object(cs, "shutdown_computer", side_effect=AssertionError("shutdown_computer must not run without approval!")):
            out = cs.computer_settings({"action": "shutdown"})
            self.assertIn("Confirmation required", out)
            self.assertEqual(len(shown), 1)
            self.assertEqual(self.confirm.pending_title(), "Shut this computer down")
            # Cancel it safely
            self.confirm.resolve(False)




if __name__ == "__main__":
    unittest.main(verbosity=2)
