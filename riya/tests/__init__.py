import importlib.util
import os
import sys

def _load_test_module(name: str):
    full_name = f"tests.{name}"
    if full_name in sys.modules:
        return sys.modules[full_name]
    target = os.path.join(os.path.dirname(__file__), f"{name}.py")
    if os.path.exists(target):
        spec = importlib.util.spec_from_file_location(full_name, target)
        if spec and spec.loader:
            mod = importlib.util.module_from_spec(spec)
            sys.modules[full_name] = mod
            try:
                spec.loader.exec_module(mod)
                setattr(sys.modules[__name__], name, mod)
                return mod
            except Exception as e:
                sys.modules.pop(full_name, None)
                print(f"[Tests] Error loading {name}: {e}")
                return None
    return None

_TEST_MODULES = [
    "test_plan_enforcer",
    "test_policy_gate",
    "test_github_integration",
    "test_repository_discovery",
    "test_skill_extraction",
    "test_skill_evaluation",
    "test_self_modification",
    "test_email_security",
]

for _name in _TEST_MODULES:
    _load_test_module(_name)

def load_tests(loader, standard_tests, pattern):
    """unittest load_tests protocol: explicitly load tests from all submodules."""
    for name in _TEST_MODULES:
        mod = sys.modules.get(f"tests.{name}") or _load_test_module(name)
        if mod:
            standard_tests.addTests(loader.loadTestsFromModule(mod))
    return standard_tests
