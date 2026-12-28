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

- **🎤 Voice input** in the assistant (Chrome / Edge), and **🔔 Desk & Voice Alerts**: off until the
  person turns them on; then pending follow-ups, mandates and review meetings, new tasks and new
  messages show as a card and are read aloud.
- RIYA's links to a client's review report open it (`&drill=review`, `report_id=`).
- **SOP PDFs**: an SOP with no uploaded PDF opens as a PDF generated from its registry steps
  (`/api/sops/pdf-generated/<id>.pdf`), marked as generated; an uploaded PDF always wins.

Tested by `tests/suites/riya-bridge.js`.

## Turning it on (on the VPS, once)

1. **RIYA's code.** The RIYA folder must be complete: `dashboard/`, `core/`, `actions/`, `config/`,
   and also `security/`, `memory/`, `plugins/`, `skills/`, `vendor/`. Without `security/` and
   `memory/` its server does not start. Copy it to `/opt/riya` (not the Windows `.venv`).
2. **RIYA's own setup.** As root:
   ```bash
   python3 -m venv /opt/riya/.venv
   /opt/riya/.venv/bin/pip install -r /opt/riya/requirements-server.txt
   ```
   Then follow `/opt/riya/deploy/staging/setup-staging.sh` (it installs `riya-boss-api.service`,
   bound to `127.0.0.1:8000`). Put the Gemini key in `/etc/riya/riya.env` (`chmod 600`), never in git.
3. **The shared secret.** Make one secret and put the same value in both files:
   ```bash
   openssl rand -hex 32
   ```
   - `/home/finowise-test/app.env`: `RIYA_BOSS_BRIDGE_SECRET=<it>`, `RIYA_INTERNAL_URL=http://127.0.0.1:8000`, `BOSS_INTERNAL_URL=http://127.0.0.1:3001`
   - `/etc/riya/riya.env`: `RIYA_BOSS_BRIDGE_SECRET=<it>`, `BOSS_INTERNAL_URL=http://127.0.0.1:3001`, `RIYA_MULTI_USER_MODE=true`, `RIYA_ALLOW_HOST_LOCAL_ACTIONS=false`, `RIYA_ALLOW_PYTHON_EXEC=false`
4. Restart both:
   ```bash
   systemctl restart riya-boss-api finowise-test
   ```
5. **Check.** Signed in as an admin, open `https://test.freedomlifex.in/api/ria/v1/health`:
   `"ok": true` means RIYA is connected. `NOT_CONFIGURED` means the secret is missing in
   `app.env`; `UNAVAILABLE` means RIYA is not running on port 8000.

To turn RIYA off again, remove `RIYA_BOSS_BRIDGE_SECRET` from `app.env` and restart
`finowise-test`: the assistant goes back to RIA AI only.
