"""
Local wake-word detection permanently removed.
JARVIS is configured to always be awake and actively listening.
"""
from __future__ import annotations

WAKE_MODEL = 'hey_jarvis'
DEFAULT_THRESHOLD = 0.5
SAMPLE_RATE = 16000

def is_installed() -> bool:
    return False

def is_ready() -> bool:
    return False

def install_and_download(*args, **kwargs) -> tuple[bool, str]:
    return False, 'Wake word feature is permanently disabled.'

class WakeWordDetector:
    def __init__(self, *args, **kwargs):
        self.ready = False

    def start(self) -> bool:
        return False

    def stop(self) -> None:
        pass

    def feed(self, indata) -> None:
        pass
