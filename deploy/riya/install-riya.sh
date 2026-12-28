#!/usr/bin/env bash
# Installs RIYA (the Python service in riya/) next to a BOSS copy, as a systemd
# service on 127.0.0.1 only. Run once, as root, on the VPS:
#
#   sudo bash /home/finowise-test/app/deploy/riya/install-riya.sh finowise-test
#
# What it does:
#   - a Python virtualenv in /home/<user>/riya-venv with riya/requirements-server.txt
#   - asks for the Gemini API key (typed, not shown) unless one is already saved
#   - /home/<user>/riya.env (chmod 600): the key, the shared bridge secret, safe defaults
#   - adds RIYA_BOSS_BRIDGE_SECRET / RIYA_INTERNAL_URL / BOSS_INTERNAL_URL to app.env
#   - riya-<user>.service on 127.0.0.1:8000, then restarts BOSS and checks both
# Re-running it is safe: the saved key and secret are kept.
# To turn RIYA off: systemctl disable --now riya-<user>, remove RIYA_BOSS_BRIDGE_SECRET
# from app.env and restart BOSS — the assistant goes back to RIA AI only.
set -euo pipefail

U=${1:?usage: install-riya.sh <app user> [riya port]}
RPORT=${2:-8000}
HOME_DIR=/home/$U
APP=$HOME_DIR/app
ENV_FILE=$HOME_DIR/app.env
RIYA_ENV=$HOME_DIR/riya.env
VENV=$HOME_DIR/riya-venv
SVC=riya-$U

[ "$(id -u)" = 0 ] || { echo "run this as root"; exit 1; }
[ -d "$APP/riya/dashboard" ] || { echo "$APP/riya is missing — deploy a BOSS commit that has it first"; exit 1; }
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE is missing"; exit 1; }
command -v python3 >/dev/null || { echo "python3 is not installed: apt-get install -y python3 python3-venv"; exit 1; }
python3 -c 'import sys; assert sys.version_info >= (3, 10)' || { echo "RIYA needs python 3.10 or newer (python3 is $(python3 -V))"; exit 1; }
python3 -c 'import venv, ensurepip' 2>/dev/null || { echo "python3-venv is missing: apt-get install -y python3-venv"; exit 1; }

BOSS_PORT=$(sed -n 's/^PORT=//p' "$ENV_FILE"); BOSS_PORT=${BOSS_PORT:-3001}

# 1. the virtualenv and RIYA's packages (all pure-Python wheels; nothing to compile)
[ -x "$VENV/bin/python" ] || runuser -u "$U" -- python3 -m venv "$VENV"
runuser -u "$U" -- "$VENV/bin/pip" install -q --disable-pip-version-check -r "$APP/riya/requirements-server.txt"
echo "packages: installed in $VENV"

# 2. the shared secret: one value in both files
SECRET=$(sed -n 's/^RIYA_BOSS_BRIDGE_SECRET=//p' "$ENV_FILE")
if [ "${#SECRET}" -lt 16 ]; then
  SECRET=$(openssl rand -hex 32)
  sed -i '/^RIYA_BOSS_BRIDGE_SECRET=/d' "$ENV_FILE"
  echo "RIYA_BOSS_BRIDGE_SECRET=$SECRET" >> "$ENV_FILE"
fi
sed -i '/^RIYA_INTERNAL_URL=/d;/^BOSS_INTERNAL_URL=/d' "$ENV_FILE"
echo "RIYA_INTERNAL_URL=http://127.0.0.1:$RPORT" >> "$ENV_FILE"
echo "BOSS_INTERNAL_URL=http://127.0.0.1:$BOSS_PORT" >> "$ENV_FILE"
chmod 600 "$ENV_FILE"; chown "$U:$U" "$ENV_FILE"

# 3. the Gemini key: kept if already saved, else typed here (never echoed, never in git)
touch "$RIYA_ENV"; chmod 600 "$RIYA_ENV"; chown "$U:$U" "$RIYA_ENV"
KEY=$(sed -n 's/^GEMINI_API_KEY=//p' "$RIYA_ENV")
if [ -z "$KEY" ]; then
  read -rsp "Gemini API key (input hidden): " KEY; echo
  [ -n "$KEY" ] || { echo "no key given; run again when you have it"; exit 1; }
fi
TMP=$(mktemp); chmod 600 "$TMP"
grep -vE '^(GEMINI_API_KEY|RIYA_BOSS_BRIDGE_SECRET|BOSS_INTERNAL_URL|RIYA_MULTI_USER_MODE|RIYA_ALLOW_HOST_LOCAL_ACTIONS|RIYA_ALLOW_PYTHON_EXEC|RIYA_PRIMARY_PROVIDER)=' "$RIYA_ENV" > "$TMP" || true
{
  echo "GEMINI_API_KEY=$KEY"
  echo "RIYA_BOSS_BRIDGE_SECRET=$SECRET"
  echo "BOSS_INTERNAL_URL=http://127.0.0.1:$BOSS_PORT"
  echo "RIYA_PRIMARY_PROVIDER=gemini"
  echo "RIYA_MULTI_USER_MODE=true"
  echo "RIYA_ALLOW_HOST_LOCAL_ACTIONS=false"
  echo "RIYA_ALLOW_PYTHON_EXEC=false"
} >> "$TMP"
cat "$TMP" > "$RIYA_ENV"; rm -f "$TMP"
# a few RIYA tools read the key from config/api_keys.json (gitignored in riya/.gitignore)
runuser -u "$U" -- env RIYA_KEY_FILE="$APP/riya/config/api_keys.json" RIYA_ENV_FILE="$RIYA_ENV" "$VENV/bin/python" - <<'PY'
import json, os
p = os.environ["RIYA_KEY_FILE"]
key = [l.split("=", 1)[1].strip() for l in open(os.environ["RIYA_ENV_FILE"]) if l.startswith("GEMINI_API_KEY=")][0]
d = {}
if os.path.exists(p):
    try: d = json.load(open(p))
    except Exception: d = {}
d["gemini_api_key"] = key
fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f: json.dump(d, f, indent=2)
PY
unset KEY
echo "key and secret: saved (riya.env and app.env, both chmod 600)"

# 4. the service: loopback only
cat > /etc/systemd/system/$SVC.service <<UNIT
[Unit]
Description=RIYA assistant service for $U (127.0.0.1:$RPORT)
After=network.target

[Service]
User=$U
WorkingDirectory=$APP/riya
EnvironmentFile=$RIYA_ENV
ExecStart=$VENV/bin/python -m dashboard.server --host 127.0.0.1 --port $RPORT
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now $SVC
systemctl restart $SVC

ok=0
for _ in $(seq 1 40); do curl -fs "http://127.0.0.1:$RPORT/api/v1/health" >/dev/null && { ok=1; break; }; sleep 1; done
[ $ok = 1 ] && echo "riya: up on 127.0.0.1:$RPORT" || { echo "RIYA did not answer — journalctl -u $SVC -n 80"; exit 1; }

# 5. BOSS reads app.env at start
BOSS_SVC=$( [ "$U" = finowise-test ] && echo finowise-test || echo "$U" )
if systemctl cat "$BOSS_SVC" >/dev/null 2>&1; then systemctl restart "$BOSS_SVC"; echo "restarted $BOSS_SVC"; else echo "restart the BOSS service for $U yourself so it reads the secret"; fi
echo "done. Open the assistant: it should say \"RIYA Option C+ connected\"."
echo "RIYA's own data (memory/, config/) stays in $APP/riya and is not touched by deploys."
