"""
core package — Reusable core infrastructure for Mark-LIV / Riya.
"""
from __future__ import annotations
import os
__path__ = [os.path.dirname(__file__)]

import importlib.util
import os
import sys

_tp_file = os.path.join(os.path.dirname(__file__), "task_progress.py")
if os.path.exists(_tp_file) and "core.task_progress" not in sys.modules:
    _spec = importlib.util.spec_from_file_location("core.task_progress", _tp_file)
    if _spec and _spec.loader:
        _mod = importlib.util.module_from_spec(_spec)
        sys.modules["core.task_progress"] = _mod
        _spec.loader.exec_module(_mod)

if "core.task_progress" in sys.modules:
    task_progress = sys.modules["core.task_progress"]
    TaskProgressEvent = task_progress.TaskProgressEvent
    TaskProgressManager = task_progress.TaskProgressManager
    cancel_task = task_progress.cancel_task
    emit_progress = task_progress.emit_progress
    get_progress_manager = task_progress.get_progress_manager
    is_task_cancelled = task_progress.is_task_cancelled
    redact_sensitive = task_progress.redact_sensitive


def _load_submodule(name: str):
    import importlib.util
    import os
    import sys
    full_name = f"core.{name}"
    if full_name in sys.modules:
        return sys.modules[full_name]
    target_file = os.path.join(os.path.dirname(__file__), f"{name}.py")
    if os.path.exists(target_file):
        spec = importlib.util.spec_from_file_location(full_name, target_file)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full_name] = mod
            try:
                spec.loader.exec_module(mod)
                setattr(sys.modules[__name__], name, mod)
                return mod
            except Exception as e:
                sys.modules.pop(full_name, None)
                print(f"[Core] Error loading {name}: {e}")
                return None
    return None

for _sub in (
    "task_progress",
    "plan_enforcer",
    "policy_gate",
    "github_client",
    "repository_discovery",
    "repository_analyzer",
    "skill_extractor",
    "skill_evaluator",
    "skill_integrator",
):
    _load_submodule(_sub)
