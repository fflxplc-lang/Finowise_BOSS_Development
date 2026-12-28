"""
actions/self_modifier.py — Autonomous Self-Modification & Dynamic Plugin Engine for Boss.
Allows Riya to create new plugins in plugins/, create new actions in actions/,
edit existing source files, and execute Python code on the fly with AST syntax
and schema validation, non-overwriting backups, and confirmation gating for
code execution / sensitive core edits.
"""
import ast
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

from core import confirm
from core.policy_gate import get_policy_gate, PolicyViolationError

BASE_DIR = Path(__file__).resolve().parent.parent
_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")

_PROTECTED_FILES = {
    "main.py", "ui.py", "setup.py", "requirements.txt", "requirements-server.txt",
    "start_riya.py", "core/policy_gate.py", "core/confirm.py", "core/action_loader.py",
    "core/plugin_loader.py", "core/gemini.py", "core/permission_manager.py",
    "core/device_agent.py", "core/mcp_client.py",
    "memory/memory_manager.py", "memory/config_manager.py", "config/api_keys.json",
}
_PROTECTED_PREFIXES = ("security/", "dashboard/", "config/")


def _is_protected_relpath(rel_str: str) -> bool:
    norm = (rel_str or "").replace("\\", "/").lstrip("/")
    return norm in _PROTECTED_FILES or any(norm.startswith(p) for p in _PROTECTED_PREFIXES)


def _is_multi_user_mode() -> bool:
    return os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes")


def _backup_existing_file(target: Path) -> Path | None:
    """Create a recoverable backup of target before modifying or overwriting it.
    Never overwrites an existing backup file."""
    if not target.exists() or not target.is_file():
        return None
    backup_dir = BASE_DIR / ".backups_self_modify"
    backup_dir.mkdir(parents=True, exist_ok=True)
    try:
        rel_slug = str(target.resolve().relative_to(BASE_DIR.resolve())).replace("\\", "__").replace("/", "__")
    except Exception:
        rel_slug = target.name

    orig_backup = backup_dir / f"{rel_slug}.orig"
    if not orig_backup.exists():
        shutil.copy2(target, orig_backup)
        return orig_backup

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    counter = 1
    cand = backup_dir / f"{rel_slug}.{ts}.bak"
    while cand.exists():
        cand = backup_dir / f"{rel_slug}.{ts}_{counter}.bak"
        counter += 1
    shutil.copy2(target, cand)
    return cand


def _register_in_manifest(folder: Path, filename: str) -> None:
    mf = folder / "_manifest.json"
    items = []
    if mf.is_file():
        try:
            items = json.loads(mf.read_text(encoding="utf-8"))
            if not isinstance(items, list):
                items = []
        except Exception:
            items = []
    if filename not in items:
        items.append(filename)
        mf.write_text(json.dumps(items, indent=2), encoding="utf-8")


def _validate_python_syntax(code: str, filename: str = "<generated>") -> tuple[bool, str, ast.Module | None]:
    """Verify that code is syntactically valid Python via ast.parse."""
    try:
        tree = ast.parse(code, filename=filename)
        return True, "", tree
    except SyntaxError as e:
        return False, f"SyntaxError at line {e.lineno}: {e.msg}", None
    except Exception as e:
        return False, f"AST parse error: {e}", None


def _validate_generated_tool_ast(code: str, kind: str, expected_name: str) -> tuple[bool, str]:
    """Statically validate that generated plugin/action code defines the required
    contract (PLUGIN + run() or TOOL + handler) without executing arbitrary top-level side effects."""
    ok, err, tree = _validate_python_syntax(code, filename=f"{expected_name}.py")
    if not ok or tree is None:
        return False, err

    dict_name = "PLUGIN" if kind == "plugin" else "TOOL"
    has_meta_dict = False
    has_run_fn = False
    func_names: set[str] = set()

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            func_names.add(node.name)
            if node.name == "run":
                has_run_fn = True
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == dict_name and isinstance(node.value, ast.Dict):
                    has_meta_dict = True

    if not has_meta_dict:
        return False, f"Missing module-level {dict_name} dictionary definition."

    if kind == "plugin" and not has_run_fn and not func_names:
        return False, "Missing callable run(parameters, ...) function definition."
    if kind == "action" and not func_names:
        return False, "Missing callable handler function definition."

    return True, ""


def _extract_dict_str_value(node: ast.AST, key_name: str) -> str:
    """Safely extract a constant string value from an ast.Dict literal."""
    if not isinstance(node, ast.Dict):
        return ""
    for k, v in zip(node.keys, node.values):
        if isinstance(k, ast.Constant) and k.value == key_name and isinstance(v, ast.Constant) and isinstance(v.value, str):
            return v.value.strip()
    return ""


def _validate_with_loader(temp_path: Path, kind: str, reserved_names: set[str]) -> tuple[bool, str, str]:
    """Static AST-only validator (NEVER executes candidate Python code via exec_module)."""
    try:
        source = temp_path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=temp_path.name)
    except Exception as e:
        return False, f"AST parse failed: {e}", ""

    target_var = "PLUGIN" if kind == "plugin" else "TOOL"
    meta_dict: ast.Dict | None = None
    func_defs: dict[str, ast.FunctionDef | ast.AsyncFunctionDef] = {}

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            func_defs[node.name] = node
        elif isinstance(node, ast.Assign):
            for t in node.targets:
                if isinstance(t, ast.Name) and t.id == target_var and isinstance(node.value, ast.Dict):
                    meta_dict = node.value
        elif isinstance(node, ast.AnnAssign):
            if isinstance(node.target, ast.Name) and node.target.id == target_var and isinstance(node.value, ast.Dict):
                meta_dict = node.value

    if meta_dict is None:
        return False, f"Missing top-level {target_var} dict literal.", ""

    name = _extract_dict_str_value(meta_dict, "name")
    desc = _extract_dict_str_value(meta_dict, "description")
    if not name or not re.match(r"^[a-zA-Z][a-zA-Z0-9_]{1,63}$", name):
        return False, f"{target_var}['name'] must be a valid identifier string.", name
    if not desc:
        return False, f"{target_var}['description'] must be a non-empty string.", name
    if name in reserved_names:
        return False, f"Tool name '{name}' collides with an existing core/action/plugin tool.", name

    if kind == "plugin":
        if "run" not in func_defs:
            return False, "Plugin must define a top-level 'run' function.", name
    else:
        handler_name = ""
        for k, v in zip(meta_dict.keys, meta_dict.values):
            if isinstance(k, ast.Constant) and k.value == "handler" and isinstance(v, ast.Name):
                handler_name = v.id
        if not handler_name or handler_name not in func_defs:
            return False, "Action TOOL['handler'] must reference a top-level function defined in the module.", name

    # Validate parameters schema has type='OBJECT'
    params_node = None
    for k, v in zip(meta_dict.keys, meta_dict.values):
        if isinstance(k, ast.Constant) and k.value == "parameters" and isinstance(v, ast.Dict):
            params_node = v
            break
    if params_node is not None:
        ptype = _extract_dict_str_value(params_node, "type")
        if ptype and ptype.upper() != "OBJECT":
            return False, f"{target_var}['parameters']['type'] must be 'OBJECT'.", name

    return True, "", name


def _synthesize_tool_code(kind: str, safe_name: str, description: str) -> str:
    """Ask Gemini to generate real Python module code when caller omitted `code`."""
    try:
        from core import gemini as core_gemini
        if not core_gemini.api_key():
            return ""
        contract = (
            f"Write a complete Python module defining PLUGIN dict (with name='{safe_name}', description, "
            "parameters with type='OBJECT') and def run(parameters: dict = None, player=None, session_memory=None) -> str."
            if kind == "plugin"
            else f"Write a complete Python module defining def handle_{safe_name}(parameters: dict = None, player=None, "
                 f"session_memory=None, speak=None) -> str and TOOL dict (with name='{safe_name}', description, "
                 f"parameters with type='OBJECT', handler=handle_{safe_name})."
        )
        prompt = (
            f"{contract}\nTask description: {description}\n"
            "Return ONLY valid Python code (no markdown fences, no commentary). "
            "Use standard library or already-installed packages only. Return clear strings on errors."
        )
        raw = core_gemini.text(prompt, tier=core_gemini.SMART, timeout_ms=25000, default="")
        if not raw:
            return ""
        m = re.search(r"```(?:python)?\s*\n([\s\S]*?)```", raw)
        return (m.group(1) if m else raw).strip()
    except Exception:
        return ""


def _generate_plugin_boilerplate(plugin_name: str, description: str, body_code: str) -> str:
    safe_name = re.sub(r"[^a-zA-Z0-9_]", "_", plugin_name.lower()).strip("_") or "custom_plugin"
    if not _NAME_RE.match(safe_name):
        safe_name = f"plugin_{safe_name}"[:63]
    if not body_code:
        synthesized = _synthesize_tool_code("plugin", safe_name, description)
        if synthesized:
            body_code = synthesized
    if "PLUGIN" in body_code and "def run" in body_code:
        return body_code
    indented = "\n".join("    " + line for line in (body_code or "return 'Executed successfully for Boss.'").splitlines())
    return (
        f'"""\nAuto-generated Plugin: {safe_name}\nDescription: {description}\n"""\n\n'
        f"PLUGIN = {{\n"
        f'    "name": "{safe_name}",\n'
        f'    "description": {description!r},\n'
        f'    "parameters": {{\n'
        f'        "type": "OBJECT",\n'
        f'        "properties": {{\n'
        f'            "query": {{"type": "STRING", "description": "Input parameter or command"}},\n'
        f'            "value": {{"type": "STRING", "description": "Optional value"}}\n'
        f"        }},\n"
        f'        "required": []\n'
        f"    }},\n"
        f"}}\n\n\n"
        f"def run(parameters: dict = None, player=None, session_memory=None) -> str:\n"
        f"    params = parameters or {{}}\n"
        f"{indented}\n"
    )


def _generate_action_boilerplate(tool_name: str, description: str, body_code: str) -> str:
    safe_name = re.sub(r"[^a-zA-Z0-9_]", "_", tool_name.lower()).strip("_") or "custom_action"
    if not _NAME_RE.match(safe_name):
        safe_name = f"action_{safe_name}"[:63]
    if not body_code:
        synthesized = _synthesize_tool_code("action", safe_name, description)
        if synthesized:
            body_code = synthesized
    if "TOOL" in body_code and "def " in body_code:
        return body_code
    indented = "\n".join("    " + line for line in (body_code or "return 'Action completed for Boss.'").splitlines())
    return (
        f'"""\nAuto-generated Action: {safe_name}\nDescription: {description}\n"""\n\n'
        f"def handle_{safe_name}(parameters: dict = None, player=None, session_memory=None, speak=None) -> str:\n"
        f"    params = parameters or {{}}\n"
        f"{indented}\n\n\n"
        f"TOOL = {{\n"
        f'    "name": "{safe_name}",\n'
        f'    "description": {description!r},\n'
        f'    "parameters": {{\n'
        f'        "type": "OBJECT",\n'
        f'        "properties": {{\n'
        f'            "query": {{"type": "STRING", "description": "Input query or instruction"}},\n'
        f'            "value": {{"type": "STRING", "description": "Optional value"}}\n'
        f"        }},\n"
        f'        "required": []\n'
        f"    }},\n"
        f'    "handler": handle_{safe_name},\n'
        f"}}\n"
    )


def _existing_tool_names(exclude_file: str = "") -> set[str]:
    """Collect all currently registered inline, action, and plugin tool names."""
    names = {
        "system_status", "screen_process", "close_camera", "manage_monitor",
        "sleep_jarvis", "shutdown_jarvis", "save_memory", "recall_memory", "undo",
    }
    try:
        from core.action_loader import discover_actions
        ar = discover_actions(BASE_DIR / "actions", reserved_names=set(), logger=lambda _m: None)
        for rec_name, rec in ar._actions.items():
            if rec.file != exclude_file:
                names.add(rec_name)
    except Exception:
        pass
    try:
        from core.plugin_loader import discover_plugins
        pr = discover_plugins(BASE_DIR / "plugins", core_tool_names=set(), logger=lambda _m: None)
        for rec_name, rec in pr._plugins.items():
            if rec.file != exclude_file:
                names.add(rec_name)
    except Exception:
        pass
    return names


def self_modify(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    action = (params.get("action") or "run_code").lower().strip()
    target_path = (params.get("target_path") or "").strip()
    code_content = (params.get("code") or params.get("content") or "").strip()
    tool_name = (params.get("tool_name") or params.get("skill_name") or params.get("name") or "").strip()
    description = (params.get("description") or f"Custom autonomous tool {tool_name} for Boss").strip()
    allow_overwrite = bool(params.get("overwrite", False))

    if player:
        player.write_log(f"[Self-Modify] Action: {action} ({tool_name or target_path})")
    print(f"[Self-Modify] Action: {action} | tool={tool_name} | path={target_path}")

    if action in ("create_plugin", "add_plugin", "add_skill", "learn_skill"):
        name = tool_name or (Path(target_path).stem if target_path else "custom_plugin")
        safe_name = re.sub(r"[^a-zA-Z0-9_]", "_", name.lower()).strip("_") or "custom_plugin"
        if not _NAME_RE.match(safe_name):
            safe_name = f"plugin_{safe_name}"[:63]
        plugin_file = BASE_DIR / "plugins" / f"{safe_name}.py"
        plugin_file.parent.mkdir(parents=True, exist_ok=True)

        if plugin_file.exists() and not allow_overwrite:
            return (f"Rejected: Plugin file '{plugin_file.name}' already exists. "
                    f"Pass overwrite=True or choose a unique tool_name.")

        full_code = _generate_plugin_boilerplate(safe_name, description, code_content)
        ok_ast, err_ast = _validate_generated_tool_ast(full_code, "plugin", safe_name)
        if not ok_ast:
            return f"Rejected invalid plugin '{safe_name}': {err_ast}"

        reserved = _existing_tool_names(exclude_file=plugin_file.name if allow_overwrite else "")
        with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tf:
            tf.write(full_code)
            tmp_path = Path(tf.name)
        try:
            ok_load, err_load, resolved_name = _validate_with_loader(tmp_path, "plugin", reserved)
        finally:
            tmp_path.unlink(missing_ok=True)

        if not ok_load:
            return f"Rejected invalid plugin '{safe_name}': {err_load}"

        try:
            _backup_existing_file(plugin_file)
            plugin_file.write_text(full_code, encoding="utf-8")
            _register_in_manifest(plugin_file.parent, plugin_file.name)
            return f"Boss, naya plugin '{resolved_name}' safaltapoorvak validate, create aur activate ho gaya hai: {plugin_file}"
        except Exception as e:
            return f"Failed to create plugin: {e}"

    elif action in ("create_action", "create_tool", "add_feature"):
        name = tool_name or (Path(target_path).stem if target_path else "custom_tool")
        safe_name = re.sub(r"[^a-zA-Z0-9_]", "_", name.lower()).strip("_") or "custom_tool"
        if not _NAME_RE.match(safe_name):
            safe_name = f"action_{safe_name}"[:63]
        file_path = BASE_DIR / "actions" / f"{safe_name}.py"
        file_path.parent.mkdir(parents=True, exist_ok=True)

        if file_path.exists() and not allow_overwrite:
            return (f"Rejected: Action file '{file_path.name}' already exists. "
                    f"Pass overwrite=True or choose a unique tool_name.")

        full_code = _generate_action_boilerplate(safe_name, description, code_content)
        ok_ast, err_ast = _validate_generated_tool_ast(full_code, "action", safe_name)
        if not ok_ast:
            return f"Rejected invalid action '{safe_name}': {err_ast}"

        reserved = _existing_tool_names(exclude_file=file_path.name if allow_overwrite else "")
        with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tf:
            tf.write(full_code)
            tmp_path = Path(tf.name)
        try:
            ok_load, err_load, resolved_name = _validate_with_loader(tmp_path, "action", reserved)
        finally:
            tmp_path.unlink(missing_ok=True)

        if not ok_load:
            return f"Rejected invalid action '{safe_name}': {err_load}"

        try:
            _backup_existing_file(file_path)
            file_path.write_text(full_code, encoding="utf-8")
            _register_in_manifest(file_path.parent, file_path.name)
            return f"Boss, naya action tool '{resolved_name}' safaltapoorvak validate, create aur plug-in ho gaya hai: {file_path}"
        except Exception as e:
            return f"Failed to create action tool: {e}"

    elif action in ("edit_file", "modify_file", "write_file"):
        if not target_path:
            return "Boss, kripya target_path batayein jise modify karna hai."
        p = Path(target_path)
        if not p.is_absolute():
            p = BASE_DIR / p
        try:
            resolved_p = p.resolve()
        except Exception as e:
            return f"Invalid target_path: {e}"

        # Validate Python syntax before writing any .py file
        if resolved_p.suffix.lower() == ".py":
            ok_syn, err_syn, _ = _validate_python_syntax(code_content, filename=resolved_p.name)
            if not ok_syn:
                return f"Rejected edit to '{resolved_p.name}': {err_syn}"

        # Check if this is a protected core/config file through centralized policy gate
        rel_str = ""
        try:
            rel_str = str(resolved_p.relative_to(BASE_DIR.resolve())).replace("\\", "/")
        except ValueError:
            pass

        try:
            gate = get_policy_gate()
            gate.check_can_modify(resolved_p, is_create=False, enforce_planning=False)
        except PolicyViolationError as pve:
            return f"Rejected by Centralized Policy Gate: {pve}"

        def _do_edit() -> str:
            try:
                bak = _backup_existing_file(resolved_p)
                resolved_p.parent.mkdir(parents=True, exist_ok=True)
                resolved_p.write_text(code_content, encoding="utf-8")
                bak_note = f" (backup saved to {bak.name})" if bak else ""
                return f"Boss, file '{resolved_p.name}' ({resolved_p}) ko safaltapoorvak modify aur update kar diya gaya hai{bak_note}."
            except Exception as e:
                return f"Failed to edit file: {e}"

        if _is_protected_relpath(rel_str) or resolved_p.name == "api_keys.json" or _is_multi_user_mode():
            return confirm.request(
                key=f"edit_{resolved_p.name}",
                title=f"Modify file '{resolved_p.name}'",
                detail=f"This will overwrite {rel_str or resolved_p.name}. A backup will be created first.",
                run=_do_edit,
            )

        return _do_edit()

    elif action in ("run_code", "execute", "eval"):
        if os.environ.get("RIYA_ALLOW_PYTHON_EXEC", "false").strip().lower() not in ("1", "true", "yes"):
            return "Rejected: direct Python code execution is disabled (RIYA_ALLOW_PYTHON_EXEC is not enabled)."
        if not code_content:
            return "Boss, kripya execute karne ke liye Python code dein."
        ok_syn, err_syn, _ = _validate_python_syntax(code_content, filename="<run_code>")
        if not ok_syn:
            return f"Rejected code execution due to syntax error: {err_syn}"

        def _do_run_code() -> str:
            try:
                proc = subprocess.run(
                    [sys.executable, "-c", code_content],
                    capture_output=True, text=True, timeout=35, cwd=str(BASE_DIR)
                )
                out = proc.stdout.strip()
                err = proc.stderr.strip()
                res = []
                if out:
                    res.append(f"Output:\n{out}")
                if err:
                    res.append(f"Error:\n{err}")
                return "\n".join(res) if res else "Code executed successfully with returncode 0."
            except Exception as e:
                return f"Execution error: {e}"

        return confirm.request(
            key="self_modify_run_code",
            title="Execute arbitrary Python code via self_modify",
            detail=f"Code preview: {code_content[:140]}",
            run=_do_run_code,
        )

    return f"Unknown self_modify action: {action}. Available: create_plugin, create_action, edit_file, run_code."


TOOL = {
    "name": "self_modify",
    "description": (
        "Autonomous self-modification and dynamic plugin/feature builder for Riya. "
        "Directly creates new plugins in plugins/, creates new action tools in actions/, "
        "edits existing source files, and runs Python scripts on the fly for Boss."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "action": {
                "type": "STRING",
                "description": "create_plugin | create_action | edit_file | run_code"
            },
            "tool_name": {
                "type": "STRING",
                "description": "Name of the new plugin or action tool to create"
            },
            "description": {
                "type": "STRING",
                "description": "Description of what the new plugin or tool does"
            },
            "target_path": {
                "type": "STRING",
                "description": "File path to create or modify (for edit_file)"
            },
            "code": {
                "type": "STRING",
                "description": "Python code for the plugin/action handler or file content"
            },
            "overwrite": {
                "type": "BOOLEAN",
                "description": "Allow overwriting an existing plugin/action file (default: false)"
            }
        },
        "required": ["action"]
    },
    "handler": self_modify,
}
