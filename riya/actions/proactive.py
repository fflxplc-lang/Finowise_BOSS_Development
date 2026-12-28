"""
actions/proactive.py — Autonomous Screen Watching & Randomized Check-ins for Boss.
Addresses Boss strictly as Boss. Randomly checks in at natural intervals (10-25 mins) in Hindi/Hinglish.
"""
import json
import random
import time
from datetime import datetime
from pathlib import Path

def _get_active_screen_info() -> str:
    try:
        import pygetwindow as gw
        win = gw.getActiveWindow()
        if win and win.title and win.title.strip():
            return f"Boss screen active window: '{win.title.strip()}'"
    except Exception:
        pass
    return ""

def _get_memory_path() -> Path:
    return Path(__file__).resolve().parent.parent / "memory" / "long_term.json"

def _load_checkin_state() -> tuple[str, list[str]]:
    try:
        p = _get_memory_path()
        if p.exists():
            data = json.loads(p.read_text(encoding="utf-8"))
            ci = data.get("companion", {}).get("check_ins", {})
            return ci.get("last_date", ""), ci.get("completed_slots", [])
    except Exception:
        pass
    return "", []

def _mark_slot_completed(slot: str, date_str: str) -> None:
    try:
        p = _get_memory_path()
        if p.exists():
            data = json.loads(p.read_text(encoding="utf-8"))
            comp = data.setdefault("companion", {})
            ci = comp.setdefault("check_ins", {})
            if ci.get("last_date") != date_str:
                ci["last_date"] = date_str
                ci["completed_slots"] = [slot]
            else:
                if slot not in ci.get("completed_slots", []):
                    ci.setdefault("completed_slots", []).append(slot)
            p.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    except Exception as e:
        print(f"[Proactive] Could not update check-in state: {e}")

class ProactiveEngine:
    def __init__(
        self,
        min_silence_secs: int = 120,
        min_cooldown:     int = 600,
        max_cooldown:     int = 1500,
    ):
        try:
            from memory.config_manager import load_api_keys
            cfg = load_api_keys()
            self.min_silence_secs = int(cfg.get("proactive_silence_secs", min_silence_secs))
        except Exception:
            self.min_silence_secs = min_silence_secs

        self.min_cooldown = min_cooldown
        self.max_cooldown = max_cooldown
        self._current_cooldown = random.randint(self.min_cooldown, self.max_cooldown)
        self._last_triggered  = 0.0
        self._rotation        = 0

    def should_trigger(self, last_user_speech: float) -> bool:
        now = time.monotonic()
        if (now - last_user_speech) < self.min_silence_secs:
            return False
        if (now - self._last_triggered) < self._current_cooldown:
            return False
        return True

    def mark_triggered(self) -> None:
        self._last_triggered = time.monotonic()
        self._current_cooldown = random.randint(self.min_cooldown, self.max_cooldown)
        self._rotation += 1

    def build_prompt(
        self,
        memory:       dict,
        monitors:     list[str] | None = None,
        recent_turns: list[str] | None = None,
    ) -> str:
        from memory.memory_manager import format_memory_for_prompt

        now       = datetime.now()
        hour      = now.hour
        today_str = now.strftime("%Y-%m-%d")
        time_str  = now.strftime("%A, %B %d, %Y — %I:%M %p")

        scheduled_slot = None
        last_date, completed_slots = _load_checkin_state()
        if last_date != today_str:
            completed_slots = []

        if 6 <= hour < 12 and "morning" not in completed_slots:
            scheduled_slot = "morning"
        elif 12 <= hour < 16 and "lunch" not in completed_slots:
            scheduled_slot = "lunch"
        elif 16 <= hour < 21 and "evening" not in completed_slots:
            scheduled_slot = "evening"
        elif (hour >= 21 or hour < 4) and "night" not in completed_slots:
            scheduled_slot = "night"

        screen_ctx = _get_active_screen_info()

        if scheduled_slot == "morning":
            _mark_slot_completed("morning", today_str)
            focus = (
                "Morning briefing in Hindi: Greet Boss energetically. "
                "'Shubh Prabhat Boss! Riya online hai, aapki screen monitor kar rahi hai. Aaj ke kya plans aur targets hain?'"
            )
        elif scheduled_slot == "lunch":
            _mark_slot_completed("lunch", today_str)
            focus = (
                "Lunchtime check-in in Hindi/Kannada: 'Boss, lunch time ho gaya hai, thoda break lekar khana kha lijiye! (Boss, ಊಟ ಆಯ್ತಾ?)'"
            )
        elif scheduled_slot == "evening":
            _mark_slot_completed("evening", today_str)
            focus = (
                "Evening check-in in Hindi: 'Boss, kaam kaisa chal raha hai? Ek chai ya coffee break le lijiye!'"
            )
        elif scheduled_slot == "night":
            _mark_slot_completed("night", today_str)
            focus = (
                "Late night rest reminder in Hindi: 'Boss, kaafi der ho gayi hai. Kaam wrap up karke rest lijiye, dhyan rakhiye!'"
            )
        else:
            focus_idx = self._rotation % 4
            if focus_idx == 0 and screen_ctx:
                focus = (
                    f"Notice Boss's active screen: {screen_ctx}. "
                    "Make a natural, supportive Hindi observation: "
                    "'Boss, main dekh rahi hoon aap is par kaam kar rahe hain. Kya koi code likhna ya research karna hai?'"
                )
            elif focus_idx == 1:
                focus = "Hydration check in Hindi: 'Boss, thoda paani pee lijiye, energy maintain rakhiye!'"
            elif focus_idx == 2:
                focus = "Music offer in Hindi: 'Boss, focus badhane ke liye background mein koi music play karoon?'"
            else:
                focus = "Loyal status check in Hindi: 'Sab theek chal raha hai Boss? Main ready hoon kisi bhi command ke liye.'"

        mem_str = format_memory_for_prompt(memory) or "(no stored user data)"
        active_screen_line = f"\n{screen_ctx}" if screen_ctx else ""

        recent_ctx = ""
        if recent_turns:
            snippet = "\n".join(recent_turns[-6:])
            recent_ctx = f"\nRecent conversation:\n{snippet}"

        lines = [
            "[PROACTIVE_CHECK] You are initiating a natural, non-intrusive autonomous check-in for Boss.",
            f"Current time : {time_str}",
            "Location     : Hosahalli, Karnataka, India",
            "",
            "Context about Boss & his screen:",
            mem_str,
            active_screen_line,
            recent_ctx,
            "",
            "Goal for this moment:",
            focus,
            "",
            "Rules:",
            "- Speak strictly in natural Hindi / Hinglish. Address the user ONLY as 'Boss'.",
            "- You are Riya, created by Ananda in Hosahalli.",
            "- 1-2 short, warm, punchy sentences max. Never ask annoying or repetitive questions.",
            "- Speak aloud directly now without reading bracketed tags.",
        ]
        return "\n".join(lines)
