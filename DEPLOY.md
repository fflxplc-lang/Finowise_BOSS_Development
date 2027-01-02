# Finowise CRM — production deployment

Live at **https://boss.freedomlifex.in** (VPS `187.127.179.203`, Ubuntu 26.04 LTS).

Pushing to `main` deploys automatically. Nothing else is needed for a normal
change — no SSH, no manual steps.

## How a deploy happens

The server pulls for itself — there are **no credentials stored on GitHub**, and
no inbound port for deploys. A systemd timer checks `origin/main` every minute
using the VPS's own read-only deploy key:

```
push to main  →  (within ~60s) finowise-deploy.timer fires
              →  git fetch; if origin/main moved: reset --hard + npm ci
              →  systemctl restart finowise
              →  curl /api/health until it answers
              →  result written to https://boss.freedomlifex.in/deploy-status.txt
```

A bad push cannot take the site down. Before restarting anything the deployer
runs `npm ci` and `node --check server.js`; if either fails — or the restart
fails, or the new code doesn't answer `/api/health` within 20 seconds — it puts
the last commit that actually served back, reinstalls, restarts and verifies.

Check the result at **https://boss.freedomlifex.in/deploy-status.txt** (no password
needed):

- `LIVE <sha>` — that commit is serving.
- `ROLLED BACK to <sha> — <sha> failed: <why>` — the site is fine and running
  the older commit; the newer one never went live.
- `CRITICAL: ...` — the rollback itself is unhealthy. Only this needs you.

```bash
ssh lifex 'journalctl -u finowise-deploy -n 30 --no-pager'   # full history
ssh lifex 'systemctl list-timers finowise-deploy'            # when it next runs
ssh lifex 'runuser -u finowise -- /home/finowise/deploy.sh'  # deploy right now
```

## What's on the server

| Thing | Where |
|---|---|
| App code (a git clone of this repo) | `/home/finowise/app` |
| Deploy script + timer | `/home/finowise/deploy.sh`, `finowise-deploy.timer` — **not in the repo**, so a bad push can't break the recovery path |
| Last commit that served | `/home/finowise/data/last-good-commit` — the rollback target |
| **Data file** | `/home/finowise/data/data.json` — *outside the repo, so deploys can never wipe it* |
| Environment (`PORT`, `HOST`, `CRM_DB_FILE`, `CRM_API_KEY`) | `/home/finowise/app.env`, mode 600 |
| systemd unit | `/etc/systemd/system/finowise.service` |
| nginx site | `/etc/nginx/sites-available/lifex` |
| Credentials (site password + API key) | `/root/lifex-credentials.txt`, root-only |

The Node process listens on `127.0.0.1:3000` only; nginx terminates TLS and is
the only thing that can reach it. UFW allows 22/80/443 and nothing else.

## Two layers of access control

1. **The sign-in page** at `/login` guards the whole site — this is the real
   gate. One shared password (`CRM_PASSWORD`), a signed HttpOnly cookie good for
   7 days, and a **Sign out** button in the bottom-right of the app.
   `CRM_SESSION_SECRET` must stay set, or every restart signs everyone out.
2. **`CRM_API_KEY`** guards `/api/*` behind that. The browser gets it from
   `/config.js`, which reads it from the environment, so the secret is never
   committed. Any signed-in browser can read it, so it is a second line of
   defence, **not** per-user authentication — see README.md "Honest Limitations".

`/api/health` and `/deploy-status.txt` are deliberately reachable without
signing in, so a deploy can be checked from anywhere. Neither exposes CRM data.

## Common operations

```bash
ssh lifex                                   # root on the box
systemctl status finowise                   # is it running?
journalctl -u finowise -n 50 --no-pager     # app logs
tail -f /var/log/nginx/lifex.error.log      # proxy/TLS errors
systemctl restart finowise                  # restart by hand
```

**Change the API key:** edit `CRM_API_KEY` in `/home/finowise/app.env`, then
`systemctl restart finowise`. The browser picks the new one up on reload —
no code change, nothing to redeploy.

**Change the site password:** edit `CRM_PASSWORD` in `/home/finowise/app.env`,
then `systemctl restart finowise`. Everyone stays signed in — existing cookies
are signed with `CRM_SESSION_SECRET`, not the password.

**Sign everyone out immediately:** change `CRM_SESSION_SECRET` in the same file
and restart. Every issued cookie stops verifying.

**Remove sign-in entirely:** delete the `CRM_PASSWORD` line from
`/home/finowise/app.env` and restart — with no password set, the gate is off and
the sign-out button disappears. Don't do this while the CRM holds real client
data.

**Roll back a bad deploy:** revert the commit and push — that *is* the rollback,
since the server hard-resets to whatever `main` says, within a minute.

**Back up the data:** copy the whole data folder —
`scp -r lifex:/home/finowise/data ./backup-data` — not data.json alone. Since
15-12-2026 a save goes into `data.json.journal.<n>` beside data.json, and
data.json is brought up to date every 10 minutes, when the journal grows, and
whenever the server stops. So data.json alone, copied from a running server, can
be up to about ten minutes behind; data.json together with its journal files is
complete. (Stop the server first and data.json alone is complete.)

**Putting a backup back:** stop the server, put the backup's data.json **and**
its `data.json.journal.*` files in place (remove the current journal files), and
start it. A journal that does not continue the data.json beside it is never
applied: the server renames it `….unapplied-<time>` and says so in its log.
Emergency switch: `CRM_JOURNAL=off` in the server's env makes every save rewrite
data.json whole, as before (any journal on disk is still read in at start).

## TLS

Let's Encrypt via certbot, auto-renewing through the `certbot.timer` systemd
unit. The certificate was issued **without a contact email**, so there will be
no warning mail if renewal ever breaks. To add one:
`certbot update_account --email you@example.com`.

## Backups in OneDrive and recovery (01-01-2027)

Setup › Import / Export & Backup › **Backup & Recovery** (administrators only). Every night at 00:00 IST BOSS
takes an encrypted backup of the whole system (every store, users.db, every file of the data folder, the media
folder) and puts it in OneDrive through the Microsoft 365 connection. Full backups on Sunday, differential ones
in between. Nothing of the backup stays on the server.

- The Azure app in Setup › Connections › Microsoft 365 needs the **Files.ReadWrite.All** *application* permission
  with admin consent (the same one client documents use).
- Server-side folder: `/home/finowise-b2c/onedrive-backup` (made by BOSS itself; `CRM_BACKUP_DIR` moves it).
  It holds `secrets.json` (the encryption key, 0600), `state.json` (settings and history), and for 7 days the
  data as it was before a restore (`pre-restore-*`). It is not inside the data folder and never in a backup.
- **Keep the recovery key offline** (Backup & Recovery › Recovery Key & Security › Show). Without it and the
  server, the backups cannot be opened. `CRM_BACKUP_KEY=BOSS1-…` in app.env overrides `secrets.json`.
- `CRM_BACKUP=off` in app.env stops the automatic schedule (the page still works).

**Restore on the same server:** Backup & Recovery › Restore. The backup is downloaded, checked, extracted and
validated first; then writes stop, the current data is moved to `pre-restore-*`, the backup is put in place and
the service exits (systemd restarts it). On start BOSS checks the data against the backup and, if it does not
match, puts the previous data back by itself.

**Restore on a brand-new server:** set the server up (setup.sh), stop the service, then as the app user:

```bash
cd /home/finowise-b2c/app
export MS_TENANT_ID=… MS_CLIENT_ID=… MS_CLIENT_SECRET=… MS_ONEDRIVE_USER=<backup account> BOSS_BACKUP_KEY="BOSS1-…"
node scripts/boss-restore.js list
node scripts/boss-restore.js restore latest --data /home/finowise-b2c/data
```

Then `systemctl start finowise-b2c` and, in Backup & Recovery, press "Find backups in OneDrive".
