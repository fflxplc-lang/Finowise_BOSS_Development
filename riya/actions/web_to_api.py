"""actions/web_to_api.py — extract a public web page into structured JSON via headless Chromium."""
from __future__ import annotations

from core.skills.web_api_adapter import TOOL, web_to_api

TOOL = TOOL
TOOL["handler"] = web_to_api
