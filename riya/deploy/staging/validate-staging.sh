#!/usr/bin/env bash
# Read-only staging validation script for BLK-2 (https://test.freedomlifex.in).
# Checks unauthenticated fail-closed behavior; optionally performs authenticated
# /api/ria/v1/health check if STAGING_EMAIL and STAGING_PASSWORD are exported in
# the caller's shell (passed via stdin, never argv, never printed or logged).
set -euo pipefail

BASE_URL="${STAGING_BASE_URL:-https://test.freedomlifex.in}"
fails=0
boss_tmp="$(mktemp)"
auth_tmp="$(mktemp)"
cookie_jar="$(mktemp)"
trap 'rm -f "$boss_tmp" "$auth_tmp" "$cookie_jar"' EXIT

check() {
  local label="$1" got="$2" want="$3"
  if [[ "$got" == "$want" ]]; then
    echo "PASS  $label (HTTP $got)"
  else
    echo "FAIL  $label (got HTTP $got, expected HTTP $want)"
    fails=$((fails + 1))
  fi
}

echo "=== Read-only probes against $BASE_URL ==="
code_boss="$(curl -s -o "$boss_tmp" -w '%{http_code}' "$BASE_URL/api/health" || echo 000)"
check "BOSS /api/health" "$code_boss" "200"
cat "$boss_tmp" 2>/dev/null || true
echo

code_ria_unauth="$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/api/ria/v1/health" || echo 000)"
check "Unauthenticated /api/ria/v1/health rejected" "$code_ria_unauth" "401"

code_internal_unauth="$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/api/internal/ria/clients" || echo 000)"
check "Unauthenticated /api/internal/ria/clients rejected" "$code_internal_unauth" "401"

if [[ -n "${STAGING_EMAIL:-}" && -n "${STAGING_PASSWORD:-}" ]]; then
  echo "=== Authenticated smoke probe (credentials passed via stdin, not argv) ==="
  login_code="$(
    python3 -c 'import json, os, sys; sys.stdout.write(json.dumps({"email": os.environ["STAGING_EMAIL"], "password": os.environ["STAGING_PASSWORD"]}))' \
    | curl -s -c "$cookie_jar" -o /dev/null -w '%{http_code}' \
        -H 'Content-Type: application/json' \
        --data-binary @- \
        "$BASE_URL/api/auth/login" || echo 000
  )"
  if [[ "$login_code" == "200" ]]; then
    auth_health_code="$(curl -s -b "$cookie_jar" -o "$auth_tmp" -w '%{http_code}' "$BASE_URL/api/ria/v1/health" || echo 000)"
    check "Authenticated /api/ria/v1/health" "$auth_health_code" "200"
    cat "$auth_tmp" 2>/dev/null || true
    echo
  else
    echo "INFO  Direct /api/auth/login returned HTTP $login_code (email OTP 2FA may be active; complete interactive browser sign-in for Admin/Manager/RM/Ops)."
  fi
else
  echo "INFO  STAGING_EMAIL / STAGING_PASSWORD not set — skipped authenticated probe."
fi

exit $(( fails > 0 ))
