# RIYA in BOSS (test.freedomlifex.in)

RIYA is a separate Python service (FastAPI, Gemini). BOSS does not contain it:
BOSS talks to it over the loopback port through `boss-riya-bridge.js`.

```
browser ──► BOSS /api/ria/v1/*  (signed-in person)  ──►  RIYA 127.0.0.1:8000 /api/v1/*
                                   signed assertion
RIYA    ──► BOSS /api/internal/ria/*  (loopback only, signed assertion, access.js scope)
```

## What is in BOSS

| File | What it does |
|---|---|
| `boss-riya-bridge.js` | The bridge: signs and checks the `X-RIYA-Boss-Assertion` (HMAC-SHA256, 60 s, one use); the `/api/internal/ria/*` data routes RIYA reads (clients, portfolio, goals, tasks, SOPs, reports, SDC, house view) and its two approved writes (create a task, map a family); the `/api/ria/v1/*` proxy for the page; `POST /api/clients/pan-match`. |
| `public/boss-riya-chat.js` | The page side: sends a chat message to RIYA through the proxy, keeps the session, shows approvals and screenshots. |
| `public/index.html` | The assistant panel: Chat Mode (RIYA) and Task Mode (the clickable desk). A question goes to RIYA when it is connected; when it is not, RIA AI answers exactly as before. |
| `server.js` | Mounts the bridge; the engine's client scope now follows `access.js`. |

## Safety rules the bridge keeps

- **No secret, nothing opens.** Without `RIYA_BOSS_BRIDGE_SECRET` (16+ characters) the internal routes refuse every call and the page uses RIA AI.
- **Internal routes answer the loopback only.** A call that came through nginx (`X-Forwarded-For` / `X-Real-IP`) or from another machine is refused before the assertion is read.
- **Every read is the person's own scope** (`access.js`). PAN, mobile and email are masked; folio and bank numbers show the last 4 only.
- **Writes need an approval id** from RIYA's approval card.
- **RIYA's admin surface** (`/credentials`, `/mcp/configs`, `/devices`, `/files`, `/system`, `/runtime`, `/monitors`) is for a BOSS admin only.
- `BOSS_BRIDGE_ALLOW_TEST_USERS` must stay **unset** on the server.

- **Family mapping** has a read-only preview (`/actions/preview-family-mapping`: before and after,
  combined AUM, warnings) and the write applies exactly the same plan, with an approval id.
  Operations: link members, unlink a member, change the head, change a relationship.
- **Single door.** Once RIYA is set up (the secret is there), the page can no longer call a model
  directly (`/api/ai/chat` answers 403 `single_door_enforced`); everything goes through RIYA.
  Without the secret nothing changes and RIA AI keeps its own model path.
  `BOSS_ALLOW_DIRECT_AI=1` reopens it for testing only.
- **Connectors** (Setup → integrations) can be saved, tested and removed by an admin only. A
  self-hosted model's address is checked against DNS and its real IP before BOSS calls it:
  cloud-metadata addresses, BOSS's and RIYA's own ports and redirects to them are refused, and a
  public IP is never shown as "verified by deployment".
- Replayed assertions are remembered in `bridge-nonces.sqlite` beside `data.json` (built-in
  `node:sqlite`, nothing to install), so a restart does not forget them.

## Also in the page

- **🎤 Voice input** in the assistant (Chrome / Edge), and **🔔 Desk Alerts**: off until the
  person turns them on; then pending follow-ups, mandates and review meetings, new tasks and new
  messages show as a card. While Voice Mode is locked (`RIA_VOICE_LOCKED` in index.html) they are
  shown only, never read aloud.
- RIYA's links to a client's review report open it (`&drill=review`, `report_id=`).
- **SOP PDFs**: an SOP with no uploaded PDF opens as a PDF generated from its registry steps
  (`/api/sops/pdf-generated/<id>.pdf`), marked as generated; an uploaded PDF always wins.

Tested by `tests/suites/riya-bridge.js`.

## Guardian (RIYA's own health monitor)

"Guardian" (also "Gardian", "security agent", "auto bug fixer") is RIYA watching itself
(`riya/core/guardian.py`), never a CRM client.

- At start and every `RIYA_GUARDIAN_INTERVAL_S` seconds (default 600) it checks every tool and
  the packages each needs. A tool with a missing package is marked DEGRADED and runs on its
  fallback: web search goes DuckDuckGo (`ddgs`) → Google Search grounding.
- Each problem is logged as `[Guardian] INCIDENT …` with the cause and the exact fix in RIYA's
  venv, e.g. `~/riya-venv/bin/pip install 'ddgs>=9,<10'`.
- Asked in chat ("Gardian kya kar raha hai"), RIYA answers from the live check. Everyone sees the
  status; only an admin sees causes and fix commands.
- A BOSS admin sees a 🛡️ Guardian strip in the assistant panel with a **Repair** button. Repair
  installs only the fixed package listed for that tool (no shell, nothing typed by a person), after
  a confirmation. Nothing said in chat ever runs pip. Set `RIYA_GUARDIAN_ALLOW_REPAIR=false` in
  `riya.env` to switch the button off; the fix command is still shown.
- Web search never shows a raw error. When every provider fails, the person sees one plain line
  and the exact causes stay in RIYA's log.

Tested by `riya/tests/test_guardian_and_search_fixes.py` and `tests/suites/riya-bridge.js`.

## Turning it on (on the VPS, once)

RIYA's code is in `riya/` and arrives with every deploy. Installing it as a service is one
command, as root (it asks for the Gemini API key; typing is hidden):

```bash
sudo bash /home/finowise-test/app/deploy/riya/install-riya.sh finowise-test
```

It makes `/home/finowise-test/riya-venv`, writes `/home/finowise-test/riya.env` (chmod 600) with the
key and the bridge secret, adds the same secret to `app.env`, installs `riya-finowise-test.service`
on `127.0.0.1:8000` (not reachable from outside), restarts BOSS and checks both answer.
Afterwards each deploy updates RIYA's packages and restarts it (`autodeploy.sh`; re-run
`install-autodeploy.sh` once so the server has that version).

**Check.** Open the assistant: it says **RIYA Option C+ connected**. Or, signed in as an admin,
`https://test.freedomlifex.in/api/ria/v1/health` shows `"ok": true`. If not:
`journalctl -u riya-finowise-test -n 80`.

RIYA keeps its own data (`riya/memory/`, `riya/config/api_keys.json`, `master_security.key`) beside
its code; all of it is gitignored and a deploy does not remove it.

To turn RIYA off again: `systemctl disable --now riya-finowise-test`, remove `RIYA_BOSS_BRIDGE_SECRET`
from `app.env` and restart `finowise-test`: the assistant goes back to RIA AI only.
