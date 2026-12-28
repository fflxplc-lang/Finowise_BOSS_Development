# RIYA — Official Playwright MCP Setup & Security Guide

## Package & Pinning
RIYA integrates the official Microsoft Playwright MCP server (`@playwright/mcp@0.0.88`) in an isolated directory (`mcp/playwright/`) so its dependencies never conflict with the Vite/React frontend.

- **Server ID:** `playwright`
- **Transport:** `stdio` (JSON-RPC 2.0 over stdin/stdout — never exposes an unauthenticated HTTP/SSE port)
- **Config:** `mcp/playwright/playwright-mcp.config.json`
- **Client & Registry:** `core/mcp_client.py`
- **RIYA Action Tool:** `actions/playwright_mcp_tool.py` (auto-discovered by `ActionRegistry`)

## Installation (Fresh Machine)
```bash
# Requires Node.js >= 20
cd mcp/playwright
npm install --no-audit --no-fund
# Install Chromium browser runtime if not already cached
npx playwright install chromium
```

## Per-User Profile & Artifact Isolation
- Profile directory: `memory/browser_profiles/u_{user_id}/`
- Downloads/screenshots/PDFs: `memory/browser_artifacts/u_{user_id}/` (also used as process `cwd`)
- Both paths are `.gitignore`d and strictly outside `public/`, `dist/`, and `dashboard/static/`.
- Never passes `--shared-browser-context` or `--allow-unrestricted-file-access`.
- Cleanup a user's session data by closing their client (`close_playwright_mcp_client(user_id)`) and removing their `u_{user_id}` folders.

## Security Controls
- Outbound URL policy blocks `file://`, `javascript:`, `data:`, `chrome://`, `localhost`, loopback (`127.0.0.0/8`, `::1`), RFC1918 private IPs, and cloud metadata (`169.254.169.254`, `metadata.google.internal`).
- File uploads, screenshots, and PDF outputs are confined to the caller's `memory/browser_artifacts/u_{user_id}/` or `memory/uploads/u_{user_id}/` directories with symlink escape blocking.
- Webpage output is framed with `[UNTRUSTED_WEB_CONTENT]` to mitigate prompt injection.
- `browser_evaluate` and consequential actions require explicit user approval via `PermissionManager`.
- Service workers and page WebMCP tool injection are disabled (`--block-service-workers`, `--no-webmcp`).

## Environment Variables
- `RIYA_PLAYWRIGHT_HEADLESS=true` (default `true` for servers/multi-user)
- `RIYA_PLAYWRIGHT_ALLOW_LOCALHOST=false` (keep `false` in production; enable only for isolated local test harnesses)

## Troubleshooting
- Check Node version: `node -v` (must be >= 20).
- Verify CLI exists: `node mcp/playwright/node_modules/@playwright/mcp/cli.js --version`.
- If Chromium is missing, run `npx playwright install chromium`.
- Check live status in RIYA via `GET /api/v1/browser/status` or `GET /api/v1/mcp/status`.
