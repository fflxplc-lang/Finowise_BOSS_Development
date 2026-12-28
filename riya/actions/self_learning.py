"""
actions/self_learning.py — Autonomous Self-Learning & Skill Acquisition for Boss.
Stores learned habits, custom rules, and workflow preferences permanently in memory
using the canonical memory manager while preserving learned_skills_and_rules compatibility.
"""
from datetime import datetime
from pathlib import Path
from memory.memory_manager import save_memory, update_memory


def _get_memory_path() -> Path:
    from memory import memory_manager
    return memory_manager.MEMORY_PATH


def record_lesson(topic: str, lesson: str, source: str = "self_reflection", owner_user_id: int | None = None) -> bool:
    """Record a self-improvement lesson or correction in its own learned_lessons bucket."""
    topic = (topic or "").strip()[:80]
    lesson = (lesson or "").strip()[:360]
    if not topic or not lesson:
        return False
    try:
        from memory.memory_manager import save_memory_entry
        save_memory_entry("learned_lessons", f"lesson_{topic}", f"[{source}] {lesson}", owner_user_id=owner_user_id)
        return True
    except Exception:
        return False


def auto_learn_from_message(
    user_text: str,
    previous_assistant_text: str = "",
    owner_user_id: int | None = None,
) -> str | None:
    """Detect explicit teaching/correction cues and persist them safely per user."""
    import re
    txt = (user_text or "").strip()
    if len(txt) < 8:
        return None
    low = txt.lower()

    rule_match = re.match(
        r"^(?:please\s+)?(?:always|never|from now on|remember(?:\s+that)?|ab se|yaad rakh(?:o|na)?|note kar(?:o|na)?)\s*[:,]?\s*(.+)$",
        txt,
        re.IGNORECASE,
    )
    if rule_match:
        rule = rule_match.group(1).strip()
        if len(rule) >= 6:
            slug = re.sub(r"[^a-z0-9]+", "_", rule.lower()).strip("_")[:36] or "user_rule"
            if owner_user_id is not None:
                from memory.memory_manager import save_memory_entry
                save_memory_entry("learned_skills", slug, rule, owner_user_id=owner_user_id)
                return f"Learned personal rule '{slug}': {rule}"
            today_str = datetime.now().strftime("%Y-%m-%d")
            memory = update_memory({
                "learned_skills": {
                    slug: {"value": rule, "updated": today_str, "learned_from": "Boss (auto)"}
                }
            })
            learned = memory.setdefault("learned_skills_and_rules", {})
            if isinstance(learned, dict):
                learned[slug] = rule
                save_memory(memory)
            return f"Learned rule '{slug}': {rule}"

    if re.search(r"\b(galat\s*(hai|he|tha)|wrong|incorrect|sahi\s+nahi|fix\s+this|not\s+accurate)\b", low):
        if previous_assistant_text:
            snippet = previous_assistant_text.strip().replace("\n", " ")[:180]
            ts = datetime.now().strftime("%Y%m%d_%H%M")
            record_lesson(
                f"correction_{ts}",
                f"User flagged response as wrong ('{txt[:80]}'). Verify live data/tools before answering. Prior reply: {snippet}",
                source="user_correction",
                owner_user_id=owner_user_id,
            )
            return f"Recorded correction lesson ({ts})"
    return None


def self_learn(parameters=None, player=None, session_memory=None, speak=None):
    params = parameters or {}
    topic = (params.get("topic") or params.get("skill") or "general_rule").strip()
    rule = (params.get("rule") or params.get("detail") or params.get("instruction") or "").strip()
    if not rule and "text" in params:
        rule = str(params.get("text") or "").strip()
    if not rule:
        return "Boss, what rule or habit would you like me to learn?"

    today_str = datetime.now().strftime("%Y-%m-%d")
    try:
        # 1. Save into canonical 'learned_skills' category (indexed by prompt, SQLite & recall_memory)
        memory = update_memory({
            "learned_skills": {
                topic: {"value": rule, "updated": today_str, "learned_from": "Boss"}
            }
        })
        # 2. Mirror into legacy 'learned_skills_and_rules' dict for backward compatibility
        learned = memory.setdefault("learned_skills_and_rules", {})
        if isinstance(learned, dict):
            learned[topic] = rule
            save_memory(memory)

        # 3. Ensure SQLite memory_entries mirror stays in sync
        try:
            from memory.memory_manager import save_memory_entry
            save_memory_entry("learned_skills", topic, rule)
        except Exception:
            pass

        if player:
            player.write_log(f"[Self-Learn] Learned: {topic}")
        return f"Maine note kar liya hai Boss! Ab se yeh rule strictly follow hoga. Learned rule for '{topic}': '{rule}'."
    except Exception as e:
        return f"Failed to save learned rule: {e}"


TOOL = {
    "name": "self_learn",
    "description": (
        "Learns and permanently stores new preferences, rules, instructions, or habits taught by Boss. "
        "Call whenever Boss teaches you how he prefers something done or sets a new rule."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "topic": {
                "type": "STRING",
                "description": "Topic or rule name e.g. 'coding_style', 'meeting_prep', 'music_preference'"
            },
            "rule": {
                "type": "STRING",
                "description": "The exact rule or instruction to memorize"
            }
        },
        "required": ["topic", "rule"]
    },
    "handler": self_learn,
}
