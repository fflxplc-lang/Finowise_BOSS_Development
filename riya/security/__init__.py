"""
security package — Advanced Gmail & Admin Email Security Integration for RIYA.
Provides RBAC, OAuth 2.0 Gmail integration, AI threat engine, Admin 2FA authentication,
audit logging, notifications, and approval center.
"""

from pathlib import Path
import sys
import importlib.util

_PKG_DIR = Path(__file__).resolve().parent
__path__ = [str(_PKG_DIR)]

def _load_submodule(sub_name: str):
    full_name = f"security.{sub_name}"
    if full_name in sys.modules:
        return sys.modules[full_name]
    file_path = _PKG_DIR / f"{sub_name}.py"
    if file_path.exists():
        spec = importlib.util.spec_from_file_location(full_name, str(file_path))
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full_name] = mod
            try:
                spec.loader.exec_module(mod)
                setattr(sys.modules[__name__], sub_name, mod)
                return mod
            except Exception as e:
                sys.modules.pop(full_name, None)
                print(f"[Security] Error loading {sub_name}: {e}")
                return None
    return None

# Submodules to load
_SUBMODULES = [
    "database",
    "rbac",
    "admin_auth",
    "threat_engine",
    "gmail_client",
    "notifications",
    "approval_center",
    "gmail_monitor",
    "routes",
]

for _sub in _SUBMODULES:
    _load_submodule(_sub)
