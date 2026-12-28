"""actions/native_skills.py — Riya-native skill knowledge base (search, read, stats)."""
from __future__ import annotations

from core.native_skills import TOOL_KNOWLEDGE, native_knowledge

TOOL = TOOL_KNOWLEDGE
TOOL["handler"] = native_knowledge
