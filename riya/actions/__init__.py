"""
actions package — Action tools for RIYA / Mark-LIV.
"""

from pathlib import Path
import sys
import importlib.util

_PKG_DIR = Path(__file__).resolve().parent
__path__ = [str(_PKG_DIR)]

def _load_action_module(mod_name: str):
    full_name = f"actions.{mod_name}"
    if full_name in sys.modules:
        return sys.modules[full_name]
    target = _PKG_DIR / f"{mod_name}.py"
    if target.exists():
        spec = importlib.util.spec_from_file_location(full_name, str(target))
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full_name] = mod
            try:
                spec.loader.exec_module(mod)
                setattr(sys.modules[__name__], mod_name, mod)
                return mod
            except Exception:
                sys.modules.pop(full_name, None)
                return None
    return None

# Preload email_security if present
_load_action_module("email_security")
