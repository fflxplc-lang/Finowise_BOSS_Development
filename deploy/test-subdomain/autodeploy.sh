#!/usr/bin/env bash
# Auto-deployer for the test copy. Installed to /home/finowise-test/deploy.sh by
# install-autodeploy.sh and run every minute by finowise-test-deploy.timer.
#
# It watches the `deploy` branch, not `main`: changes land on main, and only
# moving `deploy` (when someone says "deploy") puts them live. On a new commit:
# back up the data, install, check, restart, and wait for /api/health. If any
# step fails, the previous commit is put back. Data in /home/finowise-test/data
# is never written by this script except to copy it into backups/.
set -uo pipefail

U=finowise-test
HOME_DIR=/home/$U
APP=$HOME_DIR/app
BRANCH=deploy
STATUS=$HOME_DIR/deploy-status.txt
BACKUPS=$HOME_DIR/backups
PORT=$(sed -n 's/^PORT=//p' $HOME_DIR/app.env)
NODE=$(command -v node)

as_app() { runuser -u $U -- "$@"; }
log() { echo "$(date -u +%FT%TZ) $*"; }
status() { echo "$(date -u +%FT%TZ) $*" > $STATUS; chown $U:$U $STATUS; log "$*"; }

healthy() {
  for _ in $(seq 1 20); do
    curl -fs "http://127.0.0.1:$PORT/api/health" >/dev/null && return 0
    sleep 1
  done
  return 1
}

# RIYA (deploy/riya/install-riya.sh), when installed: its packages, then a restart.
# Never a reason to roll BOSS back — the page falls back to RIA AI if RIYA is down.
riya_update() {
  [ -x $HOME_DIR/riya-venv/bin/pip ] || return 0
  as_app $HOME_DIR/riya-venv/bin/pip install -q --disable-pip-version-check -r $APP/riya/requirements-server.txt >/dev/null 2>&1
  systemctl try-restart riya-$U 2>/dev/null
}

install_and_start() {   # $1 = commit
  as_app git -C $APP reset -q --hard "$1" &&
  (cd $APP && as_app npm ci --omit=dev --no-audit --no-fund --loglevel=error) &&
  as_app "$NODE" --check $APP/server.js &&
  systemctl restart finowise-test &&
  { systemctl try-restart ria-engine-$U 2>/dev/null || true; } &&
  { riya_update || true; } &&
  healthy
}

as_app git -C $APP fetch -q origin "$BRANCH" 2>/dev/null || exit 0   # no deploy branch yet: nothing to do
NEW=$(as_app git -C $APP rev-parse "origin/$BRANCH")
CUR=$(as_app git -C $APP rev-parse HEAD)
[ "$NEW" = "$CUR" ] && exit 0
# A commit that already failed is not retried every minute; push a new one.
[ "$NEW" = "$(cat $HOME_DIR/deploy-failed 2>/dev/null)" ] && exit 0

log "deploying ${NEW:0:7} (was ${CUR:0:7})"
mkdir -p $BACKUPS
STAMP=$(date -u +%Y%m%d-%H%M%S)
cp -a $HOME_DIR/data "$BACKUPS/$STAMP-before-${NEW:0:7}"
# With the data in MySQL (CRM_STORAGE=mysql in app.env) the backup is a dump of the database too.
# No backup, no deploy.
if grep -q '^CRM_STORAGE=mysql' $HOME_DIR/app.env; then
  MYDB=$(sed -n 's/^CRM_MYSQL_DATABASE=//p' $HOME_DIR/app.env)
  if ! mysqldump --single-transaction --quick --no-tablespaces "$MYDB" | gzip > "$BACKUPS/$STAMP-before-${NEW:0:7}/mysql-$MYDB.sql.gz" \
     || [ ! -s "$BACKUPS/$STAMP-before-${NEW:0:7}/mysql-$MYDB.sql.gz" ]; then
    status "NOT DEPLOYED ${NEW:0:7} - the MySQL backup failed; ${CUR:0:7} still live"
    exit 1
  fi
fi
ls -1dt $BACKUPS/*/ 2>/dev/null | tail -n +21 | xargs -r rm -rf   # keep the last 20
chown -R $U:$U $BACKUPS

if install_and_start "$NEW"; then
  rm -f $HOME_DIR/deploy-failed
  status "LIVE ${NEW:0:7}"
else
  echo "$NEW" > $HOME_DIR/deploy-failed
  log "${NEW:0:7} failed; putting ${CUR:0:7} back"
  # A build from before MySQL would start from the old data.json: never roll back to one while the data is in MySQL.
  if grep -q '^CRM_STORAGE=mysql' $HOME_DIR/app.env && ! as_app git -C $APP cat-file -e "$CUR:db/load-sync.js" 2>/dev/null; then
    status "CRITICAL: ${NEW:0:7} failed and ${CUR:0:7} cannot read MySQL - not rolled back"
    exit 1
  fi
  if install_and_start "$CUR"; then
    status "ROLLED BACK to ${CUR:0:7} - ${NEW:0:7} failed (see: journalctl -u finowise-test-deploy)"
  else
    status "CRITICAL: ${NEW:0:7} failed and rolling back to ${CUR:0:7} also failed"
  fi
  exit 1
fi
