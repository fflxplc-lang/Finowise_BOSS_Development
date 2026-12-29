#!/usr/bin/env bash
# Check-first staging setup helper for Option C+ RIYA FastAPI backend alongside finowise-test.service.
# Includes consistent SQLite backup and automatic rollback on health-check failure.
# Run as root on the staging VPS ONLY after approving deployment.
# Never prints or logs secret values.
set -euo pipefail

BOSS_ENV="/home/finowise-test/app.env"
RIYA_DIR="/opt/riya"
RIYA_ENV_DIR="/etc/riya"
RIYA_ENV="${RIYA_ENV_DIR}/riya.env"
SERVICE_SRC="${RIYA_DIR}/deploy/staging/riya-boss-api.service"
SERVICE_DST="/etc/systemd/system/riya-boss-api.service"
BACKUP_DIR="/var/backups/riya-staging"
TS="$(date +%Y%m%d_%H%M%S)"
PREV_UNIT_BAK=""
DB_BAK=""
WAS_ACTIVE=0
ROLLBACK_ARMED=0

fail() { echo "ERROR: $*" >&2; exit 1; }
info() { echo "[INFO] $*"; }

rollback() {
  local rc=$?
  if [[ "$ROLLBACK_ARMED" -ne 1 || "$rc" -eq 0 ]]; then
    return 0
  fi
  echo "[ROLLBACK] Setup failed (exit $rc) — restoring previous staging state..." >&2
  ROLLBACK_ARMED=0
  set +e
  systemctl stop riya-boss-api.service >/dev/null 2>&1
  if [[ -n "$DB_BAK" && -f "$DB_BAK" ]]; then
    rm -f "$RIYA_DIR/memory/security.db-wal" "$RIYA_DIR/memory/security.db-shm"
    cp -a "$DB_BAK" "$RIYA_DIR/memory/security.db"
    [[ -f "${DB_BAK}-wal" ]] && cp -a "${DB_BAK}-wal" "$RIYA_DIR/memory/security.db-wal"
    [[ -f "${DB_BAK}-shm" ]] && cp -a "${DB_BAK}-shm" "$RIYA_DIR/memory/security.db-shm"
    chown riya:riya "$RIYA_DIR/memory/security.db"*
    echo "[ROLLBACK] Restored security.db from backup." >&2
  fi
  if [[ -n "$PREV_UNIT_BAK" && -f "$PREV_UNIT_BAK" ]]; then
    cp -a "$PREV_UNIT_BAK" "$SERVICE_DST"
    systemctl daemon-reload
    if [[ "$WAS_ACTIVE" -eq 1 ]]; then
      systemctl start riya-boss-api.service >/dev/null 2>&1
    fi
    echo "[ROLLBACK] Restored previous riya-boss-api.service unit." >&2
  else
    systemctl disable riya-boss-api.service >/dev/null 2>&1
    rm -f "$SERVICE_DST"
    systemctl daemon-reload
    echo "[ROLLBACK] Removed newly installed riya-boss-api.service unit." >&2
  fi
  exit "$rc"
}
trap rollback EXIT

[[ "$(id -u)" -eq 0 ]] || fail "Run as root on the staging VPS."
[[ -f "$BOSS_ENV" ]] || fail "Missing BOSS staging env file: $BOSS_ENV"
[[ -d "$RIYA_DIR" ]] || fail "Missing RIYA directory: $RIYA_DIR"
[[ -f "$RIYA_ENV" ]] || fail "Missing RIYA env file: $RIYA_ENV (copy from deploy/staging/riya.env.example and populate secrets first)."
[[ -f "$SERVICE_SRC" ]] || fail "Missing systemd unit template: $SERVICE_SRC"
[[ -x "$RIYA_DIR/.venv/bin/python" ]] || fail "Missing venv python at $RIYA_DIR/.venv/bin/python."

# Verify BOSS_BRIDGE_ALLOW_TEST_USERS is NOT enabled in either env file
if grep -qE '^\s*BOSS_BRIDGE_ALLOW_TEST_USERS\s*=' "$BOSS_ENV" 2>/dev/null; then
  fail "BOSS_BRIDGE_ALLOW_TEST_USERS must remain UNSET in $BOSS_ENV."
fi
if grep -qE '^\s*BOSS_BRIDGE_ALLOW_TEST_USERS\s*=' "$RIYA_ENV" 2>/dev/null; then
  fail "BOSS_BRIDGE_ALLOW_TEST_USERS must remain UNSET in $RIYA_ENV."
fi

# Verify mandatory key names exist and are non-empty WITHOUT printing values
check_nonempty_key() {
  local file="$1" key="$2" min_len="${3:-1}"
  local val
  val="$(awk -F= -v k="$key" '$1 == k { sub(/^[^=]*=/, ""); print; exit }' "$file" | tr -d '\r\n')"
  if [[ ${#val} -lt "$min_len" ]]; then
    fail "Key '$key' in $file is missing or shorter than $min_len chars."
  fi
}

check_nonempty_key "$BOSS_ENV" "RIYA_BOSS_BRIDGE_SECRET" 16
check_nonempty_key "$RIYA_ENV" "RIYA_BOSS_BRIDGE_SECRET" 16
check_nonempty_key "$RIYA_ENV" "GEMINI_API_KEY" 8

# Ensure both files carry the exact same bridge secret (compare SHA-256 digests in memory only)
b_hash="$(awk -F= '$1 == "RIYA_BOSS_BRIDGE_SECRET" { sub(/^[^=]*=/, ""); print; exit }' "$BOSS_ENV" | tr -d '\r\n' | sha256sum | awk '{print $1}')"
r_hash="$(awk -F= '$1 == "RIYA_BOSS_BRIDGE_SECRET" { sub(/^[^=]*=/, ""); print; exit }' "$RIYA_ENV" | tr -d '\r\n' | sha256sum | awk '{print $1}')"
[[ "$b_hash" == "$r_hash" ]] || fail "RIYA_BOSS_BRIDGE_SECRET mismatch between $BOSS_ENV and $RIYA_ENV."
unset b_hash r_hash

# Ensure mandatory hardening flags are set in RIYA env (tolerates surrounding spaces)
for flag in "RIYA_MULTI_USER_MODE=true" "RIYA_ALLOW_HOST_LOCAL_ACTIONS=false" "RIYA_ALLOW_PYTHON_EXEC=false" "RIYA_ALLOW_LOCAL_AUTO_LOGIN=false"; do
  grep -qE "^[[:space:]]*${flag}[[:space:]]*$" "$RIYA_ENV" || fail "Required flag missing in $RIYA_ENV: $flag"
done

# Create non-root riya user if absent
if ! id -u riya >/dev/null 2>&1; then
  info "Creating system user 'riya'..."
  useradd --system --no-create-home --shell /usr/sbin/nologin riya
fi

# Prepare isolated backup directory (root-only) and writable RIYA runtime directories
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
mkdir -p \
  "$RIYA_DIR/memory" \
  "$RIYA_DIR/memory/.cache" \
  "$RIYA_DIR/memory/uploads" \
  "$RIYA_DIR/memory/browser_artifacts" \
  "$RIYA_DIR/logs" \
  "$RIYA_DIR/config"

# Check if service is currently active; save previous unit and stop cleanly before SQLite backup
if systemctl is-active --quiet riya-boss-api.service 2>/dev/null; then
  WAS_ACTIVE=1
fi
if [[ -f "$SERVICE_DST" ]]; then
  PREV_UNIT_BAK="${BACKUP_DIR}/riya-boss-api.service.${TS}.bak"
  cp -a "$SERVICE_DST" "$PREV_UNIT_BAK"
fi

ROLLBACK_ARMED=1
if [[ "$WAS_ACTIVE" -eq 1 ]]; then
  info "Stopping running riya-boss-api.service for consistent SQLite backup..."
  systemctl stop riya-boss-api.service
fi

if [[ -f "$RIYA_DIR/memory/security.db" ]]; then
  DB_BAK="${BACKUP_DIR}/security.db.${TS}.bak"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$RIYA_DIR/memory/security.db" ".backup '${DB_BAK}'"
  else
    cp -a "$RIYA_DIR/memory/security.db" "$DB_BAK"
    [[ -f "$RIYA_DIR/memory/security.db-wal" ]] && cp -a "$RIYA_DIR/memory/security.db-wal" "${DB_BAK}-wal"
    [[ -f "$RIYA_DIR/memory/security.db-shm" ]] && cp -a "$RIYA_DIR/memory/security.db-shm" "${DB_BAK}-shm"
  fi
  chmod 600 "$DB_BAK"
  info "Backed up RIYA security.db to $DB_BAK."
  # Retain latest 20 security.db backups
  ls -1t "${BACKUP_DIR}"/security.db.*.bak 2>/dev/null | tail -n +21 | xargs -r rm -f
fi

chown root:riya "$RIYA_ENV_DIR"
chmod 750 "$RIYA_ENV_DIR"
chown riya:riya "$RIYA_ENV"
chmod 600 "$RIYA_ENV"
chown -R riya:riya "$RIYA_DIR/memory" "$RIYA_DIR/logs" "$RIYA_DIR/config"

info "Installing systemd unit $SERVICE_DST..."
cp "$SERVICE_SRC" "$SERVICE_DST"
systemctl daemon-reload
systemctl enable riya-boss-api.service
systemctl restart riya-boss-api.service

# Wait for loopback health
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8000/api/v1/health >/dev/null 2>&1; then
    info "RIYA backend healthy on http://127.0.0.1:8000/api/v1/health"
    break
  fi
  sleep 1
  if [[ "$i" -eq 30 ]]; then
    fail "RIYA backend did not become healthy within 30s (check: journalctl -u riya-boss-api -n 50 --no-pager)"
  fi
done

info "Restarting finowise-test.service so it picks up RIYA_BOSS_BRIDGE_SECRET..."
systemctl restart finowise-test.service
for i in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:3001/api/health >/dev/null 2>&1; then
    info "BOSS staging healthy on http://127.0.0.1:3001/api/health"
    break
  fi
  sleep 1
  if [[ "$i" -eq 20 ]]; then
    fail "BOSS staging did not become healthy within 20s (check: journalctl -u finowise-test -n 50 --no-pager)"
  fi
done

ROLLBACK_ARMED=0
info "Staging setup complete. Run validate-staging.sh next."
