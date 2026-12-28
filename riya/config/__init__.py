"""
config/__init__.py — Global platform and configuration helpers.
"""
import platform

def get_os() -> str:
    s = platform.system().lower()
    if s == "windows":
        return "windows"
    elif s == "darwin":
        return "mac"
    return "linux"

def is_windows() -> bool:
    return platform.system().lower() == "windows"

def is_mac() -> bool:
    return platform.system().lower() == "darwin"

def is_linux() -> bool:
    return platform.system().lower() == "linux"
