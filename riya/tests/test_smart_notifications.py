"""Unit tests for upgraded plugins/smart_notifications.py (Voice-to-Chat + persistence + mute/unmute)."""
from __future__ import annotations

import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import plugins.smart_notifications as sn


def _use_tmp_store(tmp_path: Path):
    store_file = tmp_path / "notifications.json"
    os.environ["RIYA_NOTIFICATIONS_PATH"] = str(store_file)
    sn._LOADED_PATH = None
    return store_file


def test_announce_list_status_and_persistence(tmp_path):
    store_file = _use_tmp_store(tmp_path)
    assert "0 notification" in sn.run({"action": "status"})
    assert "no notifications" in sn.run({"action": "list"}).lower()

    out = sn.run({
        "action": "announce",
        "app": "BOSS CRM",
        "sender": "System",
        "subject": "Mandate Pending",
        "body": "Sunita Deshpande mandate awaits approval",
        "urgency": "Important",
        "action_required": True,
    })
    assert "BOSS CRM" in out
    assert store_file.is_file()

    # Force reload from disk to prove persistence across restarts
    sn._LOADED_PATH = None
    sn._HISTORY.clear()
    listed = sn.run({"action": "list"})
    assert "Mandate Pending" in listed
    assert "Important" in listed


def test_mute_unmute_and_clear(tmp_path):
    _use_tmp_store(tmp_path)
    assert "muted" in sn.run({"action": "mute", "app": "WhatsApp"}).lower()
    assert "muted" in sn.run({"action": "announce", "app": "whatsapp", "subject": "Ping"}).lower()
    assert "unmuted" in sn.run({"action": "unmute", "app": "WHATSAPP"}).lower()

    class DummyPlayer:
        def __init__(self):
            self.spoken = []

        def request_say(self, text):
            self.spoken.append(text)

    dp = DummyPlayer()
    res = sn.run({"action": "announce", "app": "WhatsApp", "subject": "Client call"}, player=dp)
    assert "speech channel" in res.lower()
    assert len(dp.spoken) == 1 and "Client call" in dp.spoken[0]

    cleared = sn.run({"action": "clear"})
    assert "Cleared 1" in cleared
    assert "no notifications" in sn.run({"action": "list"}).lower()
