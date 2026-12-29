# RIYA Third-Party Licenses & Redistribution Notices

When bundling or distributing RIYA on Windows or Linux servers, preserve the following upstream licenses:

| Component | Version (Verified Dev PC) | License | Redistribution Notes |
|---|---|---|---|
| Python | 3.13.17 | PSF License Agreement | Include PSF license text when bundling embedded Python |
| PyQt6 | 6.12.1 | GPL v3 / Commercial | Commercial builds must comply with GPL v3 or hold a Riverbank commercial license |
| Node.js | v26.15.0 | MIT License | Include Node.js LICENSE file |
| `@playwright/mcp` | 0.0.88 | Apache-2.0 | Include Apache-2.0 notice |
| Playwright / Chromium | 1.66.0 | Apache-2.0 / BSD-3-Clause | Include Chromium & Playwright notices |
| FFmpeg / FFplay | 9.0.2 (essentials build) | LGPL v2.1+ / GPL v2+/v3+ (depends on build flags) | **Verify exact build flags** (`ffmpeg -version`). GPL builds require source offer / GPL compliance |
| `yt-dlp` | 2026.12.12 | Unlicense | Public domain dedication |
| FastAPI / Uvicorn / Pydantic | 0.115.0 / 0.30.0 | MIT / BSD-3-Clause | Standard attribution |
| `cryptography` | 49.0.0 | Apache-2.0 / BSD-3-Clause | Standard attribution |
| React / Vite / Tailwind | React 19 / Vite 8 | MIT License | Standard attribution |
| Microsoft VC++ Redistributable | 2015–2022 (x64) | Microsoft Software License Terms | Redistribute only unmodified official Microsoft installer |

> **Important:** Do NOT distribute `config/api_keys.json`, `config/master_security.key`, `memory/security.db`, `memory/uploads/`, `memory/browser_profiles/`, or developer `.env` files in any installer package.
