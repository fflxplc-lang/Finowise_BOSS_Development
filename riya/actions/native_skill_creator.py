"""actions/native_skill_creator.py — validate or package a skill folder under skills/native."""
from __future__ import annotations

from core.native_skills import TOOL_SKILL_CREATOR, native_skill_creator

TOOL = TOOL_SKILL_CREATOR
TOOL["handler"] = native_skill_creator
