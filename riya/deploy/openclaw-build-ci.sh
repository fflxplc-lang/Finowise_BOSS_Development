#!/usr/bin/env bash
# Reproducible CI / dedicated Linux build script for vendor/openclaw-agents.
# Pins pnpm@12.15.0 (matching package.json packageManager) and avoids Windows hardlink stalls.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OC_DIR="${ROOT_DIR}/vendor/openclaw-agents"

if [[ ! -d "${OC_DIR}" ]]; then
  echo "ERROR: ${OC_DIR} not found" >&2
  exit 1
fi

echo "=== OpenClaw CI Build ==="
echo "Dir : ${OC_DIR}"
echo "Node: $(node --version)"

# Enable pinned pnpm@12.15.0 via corepack or global install
if command -v corepack >/dev/null 2>&1; then
  corepack enable
  corepack prepare pnpm@12.15.0 --activate
else
  npm install -g pnpm@12.15.0
fi
echo "pnpm: $(pnpm --version)"

cd "${OC_DIR}"
pnpm install --frozen-lockfile --reporter=append-only
pnpm build

if [[ ! -d "${OC_DIR}/dist" ]]; then
  echo "ERROR: dist/ directory was not generated!" >&2
  exit 1
fi

echo "=== Verifying OpenClaw CLI ==="
node openclaw.mjs --version
node openclaw.mjs plugins list | head -n 40
echo "SUCCESS: OpenClaw runtime built and verified at ${OC_DIR}/dist"
