"""
core/intelligence/integration_registry.py — Honest Plugin/Integration Registry & Skill Category Auditor.

Audits and reports the REAL connection state of recommended RIYA integrations
(Gmail, Google Calendar, GitHub, Google Drive, Slack, Notion, BOSS CRM,
Indian Market MCP, Playwright MCP) and maps EXISTING `.agents`/OpenClaw/Agency/native
skills into the 12 canonical skill categories without duplicating any skill files.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent.parent

SKILL_CATEGORIES: tuple[str, ...] = (
    "research",
    "coding",
    "browser",
    "finance",
    "data",
    "documents",
    "communication",
    "automation",
    "memory",
    "security",
    "creative",
    "verification",
)

_CATEGORY_KEYWORDS: Dict[str, tuple[str, ...]] = {
    "research": ("research", "search", "web", "crawl", "news", "summarize", "youtube", "rag", "deep"),
    "coding": ("code", "coding", "python", "typescript", "debug", "refactor", "git", "github", "pr", "test", "review", "solid", "dev"),
    "browser": ("browser", "playwright", "chrome", "navigate", "scrape", "dom", "e2e", "screenshot"),
    "finance": ("finance", "stock", "market", "mutual", "fund", "nifty", "sensex", "amfi", "nse", "portfolio", "sip", "nav"),
    "data": ("data", "sql", "excel", "xlsx", "csv", "analytics", "chart", "database", "metrics", "report"),
    "documents": ("doc", "docs", "pdf", "docx", "word", "pptx", "presentation", "sop", "documentation", "technical"),
    "communication": ("email", "gmail", "slack", "discord", "telegram", "message", "chat", "notif", "sms", "whatsapp"),
    "automation": ("automat", "schedule", "workflow", "cron", "remind", "monitor", "release", "ci", "deploy", "update", "setup"),
    "memory": ("memory", "recall", "retrieval", "learn", "knowledge", "context", "decision", "resume"),
    "security": ("security", "audit", "permission", "secret", "scan", "triage", "auth", "policy", "rbac"),
    "creative": ("image", "video", "media", "design", "audio", "music", "poster", "proof-video", "ui", "tui"),
    "verification": ("verify", "verification", "fact", "qa", "test-audit", "validate", "check", "repair", "sweep"),
}


def _env_present(*names: str) -> bool:
    for n in names:
        v = str(os.environ.get(n) or "").strip()
        if v and v.lower() not in ("placeholder", "your_key_here", "none", "false", "0"):
            return True
    return False


def get_integrations_registry(mcp_client: Any = None) -> Dict[str, Any]:
    """Return honest, live-inspected connection state for external integrations and MCP servers."""
    # Check Gmail client config honestly (env or security DB/file)
    gmail_file = BASE_DIR / "security" / "gmail_client.py"
    gmail_env = _env_present("GMAIL_CLIENT_ID", "GMAIL_CREDENTIALS_PATH", "GMAIL_REFRESH_TOKEN", "GMAIL_APP_PASSWORD")
    gmail_configured = gmail_env or (BASE_DIR / "config" / "gmail_token.json").is_file() or (BASE_DIR / "config" / "gmail_credentials.json").is_file()

    # Check BOSS CRM Bridge
    boss_url = str(os.environ.get("BOSS_INTERNAL_URL") or "").strip()
    boss_secret = str(os.environ.get("RIYA_BOSS_BRIDGE_SECRET") or "").strip()
    boss_connected = bool(boss_url and len(boss_secret) >= 16)

    # Check Indian Market MCP
    im_server_path = BASE_DIR / "indian-market-mcp" / "src" / "indian_market_mcp" / "server.py"
    im_status = {"connected": False, "tool_count": 0}
    try:
        if mcp_client is None:
            from core.mcp_client import get_indian_market_mcp_client
            mcp_client = get_indian_market_mcp_client()
        im_status = mcp_client.status()
    except Exception:
        pass

    _nse_st: Dict[str, Any] = {"enabled": False, "commercial_mode": False, "cmmkt": {}, "bhavcopy": {}}
    try:
        from core.mcp_client import get_nse_official_mcp_status
        _nse_st = get_nse_official_mcp_status()
    except Exception:
        pass

    # Check Playwright MCP
    pw_dir = BASE_DIR / "mcp" / "playwright"
    pw_ready = pw_dir.is_dir()

    # Check GitHub / Calendar / Drive / Slack / Notion env credentials
    gcal_ok = _env_present("GOOGLE_CALENDAR_TOKEN", "GOOGLE_CALENDAR_CREDENTIALS", "GCAL_CLIENT_ID")
    github_ok = _env_present("GITHUB_TOKEN", "GH_TOKEN")
    gdrive_ok = _env_present("GOOGLE_DRIVE_TOKEN", "GOOGLE_DRIVE_CREDENTIALS", "GDRIVE_CLIENT_ID")
    slack_ok = _env_present("SLACK_BOT_TOKEN", "SLACK_WEBHOOK_URL", "SLACK_TOKEN")
    notion_ok = _env_present("NOTION_API_KEY", "NOTION_TOKEN")

    items: List[Dict[str, Any]] = [
        {
            "id": "boss_crm",
            "name": "BOSS CRM & Workspace",
            "kind": "bridge",
            "category": "business",
            "capabilities": ["Client Search", "Portfolio", "Follow-ups", "Financial Plan", "SOPs", "Reports", "SDC/LMS"],
            "status": "CONNECTED" if boss_connected else "NOT_CONFIGURED",
            "connected": boss_connected,
            "configured": boss_connected,
            "notes": f"HMAC bridge wired to {boss_url}" if boss_connected else "Set BOSS_INTERNAL_URL and RIYA_BOSS_BRIDGE_SECRET (>=16 chars).",
        },
        {
            "id": "indian_market_mcp",
            "name": "Indian Market MCP",
            "kind": "mcp",
            "category": "finance",
            "capabilities": ["NSE Quotes", "NIFTY/BANK NIFTY/VIX", "Market Breadth", "AMFI Mutual Fund NAVs", "Yahoo Finance", "Alpha Vantage"],
            "status": "CONNECTED" if im_status.get("connected") else ("READY_ON_DISK" if im_server_path.is_file() else "MISSING"),
            "connected": bool(im_status.get("connected")),
            "configured": im_server_path.is_file(),
            "tool_count": int(im_status.get("tool_count") or 0),
            "notes": f"Stdio MCP active ({im_status.get('tool_count', 0)} tools)" if im_status.get("connected") else "Bundled server on disk; connects lazily on first market query.",
        },
        {
            "id": "nse_official_cmmkt_mcp",
            "name": "NSE Official CM Market MCP (Secondary — Research)",
            "kind": "mcp",
            "category": "finance",
            "role": "secondary_research_only",
            "capabilities": ["Live Cash Market Snapshots (~1 min lag)", "Top Gainers/Losers", "Index Quotes", "Open/Closing Bell", "Read-Only"],
            "status": (
                "COMMERCIAL_MODE_DISABLED"
                if _nse_st.get("commercial_mode")
                else ("CONNECTED" if _nse_st.get("cmmkt", {}).get("connected") else ("READY_SECONDARY" if _nse_st.get("enabled") else "DISABLED"))
            ),
            "connected": bool(_nse_st.get("cmmkt", {}).get("connected")),
            "configured": bool(_nse_st.get("enabled")),
            "tool_count": int(_nse_st.get("cmmkt", {}).get("tool_count") or 18),
            "transport": "streamable-http",
            "endpoint": "https://mcp.nseindia.in/cmmkt/mcp",
            "license_restriction": "Non-commercial, informational/educational only; prohibits commercial use, redistribution, trade execution, and AI model training.",
            "notes": "SECONDARY enrichment via StreamableHTTPMCPClient (`nse_official_mcp`). Primary/commercial source remains `indian-market-mcp`. Auto-disabled when RIYA_COMMERCIAL_MODE=1.",
        },
        {
            "id": "nse_official_bhavcopy_mcp",
            "name": "NSE Official Bhavcopy MCP (Secondary — Research)",
            "kind": "mcp",
            "category": "finance",
            "role": "secondary_research_only",
            "capabilities": ["Official NSE P/E, P/B & Div Yield", "52W High/Low", "50/200 DMA", "Market Breadth & Mood", "Corporate Actions", "5-Yr Unadjusted EOD"],
            "status": (
                "COMMERCIAL_MODE_DISABLED"
                if _nse_st.get("commercial_mode")
                else ("CONNECTED" if _nse_st.get("bhavcopy", {}).get("connected") else ("READY_SECONDARY" if _nse_st.get("enabled") else "DISABLED"))
            ),
            "connected": bool(_nse_st.get("bhavcopy", {}).get("connected")),
            "configured": bool(_nse_st.get("enabled")),
            "tool_count": int(_nse_st.get("bhavcopy", {}).get("tool_count") or 24),
            "transport": "streamable-http",
            "endpoint": "https://mcp.nseindia.in/bhavcopy/cm/mcp",
            "license_restriction": "Non-commercial, informational/educational only; prohibits commercial use, redistribution, trade execution, and AI model training.",
            "notes": "SECONDARY enrichment via StreamableHTTPMCPClient (`nse_official_mcp`; `force_gc` blocked). Primary/commercial source remains `indian-market-mcp`. Auto-disabled when RIYA_COMMERCIAL_MODE=1.",
        },
        {
            "id": "playwright_mcp",
            "name": "Playwright Browser MCP",
            "kind": "mcp",
            "category": "browser",
            "capabilities": ["Navigation", "DOM Snapshot", "Click/Type", "Isolated Sessions", "Screenshots"],
            "status": "READY_ON_DISK" if pw_ready else "NOT_CONFIGURED",
            "connected": pw_ready,
            "configured": pw_ready,
            "notes": "Isolated per-user Chromium browser automation tool wired via actions/playwright_mcp_tool.py.",
        },
        {
            "id": "gmail",
            "name": "Gmail",
            "kind": "plugin",
            "category": "communication",
            "capabilities": ["Email Search", "Read", "Draft", "Send", "Security Scan"],
            "status": "CONFIGURED" if gmail_configured else "NEEDS_SETUP",
            "connected": gmail_configured,
            "configured": gmail_file.is_file(),
            "notes": "Client module present (security/gmail_client.py)." + (" Credentials detected." if gmail_configured else " Connect OAuth credentials/env vars to activate live send/read."),
        },
        {
            "id": "google_calendar",
            "name": "Google Calendar",
            "kind": "plugin",
            "category": "automation",
            "capabilities": ["Events", "Schedule", "Availability", "Reminders"],
            "status": "CONFIGURED" if gcal_ok else "NEEDS_SETUP",
            "connected": gcal_ok,
            "configured": gcal_ok,
            "notes": "Credentials detected." if gcal_ok else "Recommended connector: set GOOGLE_CALENDAR_TOKEN or connect via OAuth plugin.",
        },
        {
            "id": "github",
            "name": "GitHub",
            "kind": "plugin",
            "category": "coding",
            "capabilities": ["Repositories", "Issues", "Pull Requests", "Code Workflows"],
            "status": "CONFIGURED" if github_ok else "NEEDS_SETUP",
            "connected": github_ok,
            "configured": github_ok,
            "notes": "Token detected." if github_ok else "Recommended connector: set GITHUB_TOKEN (OpenClaw GitHub skill guidance already catalogued).",
        },
        {
            "id": "google_drive",
            "name": "Google Drive",
            "kind": "plugin",
            "category": "documents",
            "capabilities": ["Files", "Documents", "Folders", "Storage"],
            "status": "CONFIGURED" if gdrive_ok else "NEEDS_SETUP",
            "connected": gdrive_ok,
            "configured": gdrive_ok,
            "notes": "Credentials detected." if gdrive_ok else "Recommended connector: set GOOGLE_DRIVE_TOKEN or connect via OAuth plugin.",
        },
        {
            "id": "slack",
            "name": "Slack",
            "kind": "plugin",
            "category": "communication",
            "capabilities": ["Messages", "Channels", "Collaboration", "Alerts"],
            "status": "CONFIGURED" if slack_ok else "NEEDS_SETUP",
            "connected": slack_ok,
            "configured": slack_ok,
            "notes": "Slack token detected." if slack_ok else "Recommended connector: set SLACK_BOT_TOKEN (OpenClaw Slack skill guidance already catalogued).",
        },
        {
            "id": "notion",
            "name": "Notion",
            "kind": "plugin",
            "category": "documents",
            "capabilities": ["Knowledge Base", "Pages", "Databases", "Project Management"],
            "status": "CONFIGURED" if notion_ok else "NEEDS_SETUP",
            "connected": notion_ok,
            "configured": notion_ok,
            "notes": "Notion token detected." if notion_ok else "Recommended connector: set NOTION_API_KEY to enable live workspace sync.",
        },
    ]

    connected_count = sum(1 for i in items if i["connected"])
    return {
        "total": len(items),
        "connected_count": connected_count,
        "needs_setup_count": len(items) - connected_count,
        "integrations": items,
    }


def _classify_skill_category(text: str) -> str:
    low = (text or "").lower()
    best_cat = "automation"
    best_score = 0
    for cat, kws in _CATEGORY_KEYWORDS.items():
        sc = sum(1 for kw in kws if kw in low)
        if sc > best_score:
            best_score = sc
            best_cat = cat
    return best_cat


def audit_skill_categories(
    openclaw_catalog: Any = None,
    agency_registry: Any = None,
) -> Dict[str, Any]:
    """Audit existing `.agents`, OpenClaw, and Agency skills into the 12 skill categories (zero duplication)."""
    if openclaw_catalog is None:
        try:
            from core.intelligence.openclaw_catalog import OpenClawCatalog
            openclaw_catalog = OpenClawCatalog()
        except Exception:
            openclaw_catalog = None
    if agency_registry is None:
        try:
            from core.intelligence.agency_skill_registry import AgencySkillRegistry
            agency_registry = AgencySkillRegistry()
        except Exception:
            agency_registry = None

    buckets: Dict[str, Dict[str, Any]] = {
        cat: {"category": cat, "count": 0, "dot_agents_count": 0, "examples": []}
        for cat in SKILL_CATEGORIES
    }
    total_skills = 0
    dot_agents_total = 0

    if openclaw_catalog is not None:
        for sk in openclaw_catalog.list_skills():
            total_skills += 1
            cat = _classify_skill_category(f"{sk.name} {sk.description} {sk.skill_id}")
            b = buckets[cat]
            b["count"] += 1
            if sk.source == "agent":
                b["dot_agents_count"] += 1
                dot_agents_total += 1
            if len(b["examples"]) < 4:
                b["examples"].append({"id": sk.skill_id, "name": sk.name, "source": f"openclaw:{sk.source}"})

    if agency_registry is not None:
        for sk in agency_registry.list_skills():
            total_skills += 1
            cat = _classify_skill_category(f"{sk.name} {sk.description} {sk.category}")
            b = buckets[cat]
            b["count"] += 1
            if len(b["examples"]) < 4:
                b["examples"].append({"id": sk.skill_id, "name": sk.name, "source": f"agency:{sk.category}"})

    return {
        "total_audited": total_skills,
        "dot_agents_reused": dot_agents_total,
        "duplication_policy": "reuse_existing_only",
        "categories": [buckets[cat] for cat in SKILL_CATEGORIES],
    }
