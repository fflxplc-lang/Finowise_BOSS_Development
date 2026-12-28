"""
Push-to-talk permanently removed.
Assistant is hands-free and continuously listening.
"""
from __future__ import annotations

def qt_sequence() -> str:
    return ""

def chord_label() -> str:
    return ""

class PushToTalk:
    def __init__(self, callback=None):
        self.label = ""

    def start(self) -> str:
        return "off"

    def stop(self) -> None:
        pass
