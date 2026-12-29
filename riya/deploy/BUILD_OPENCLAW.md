# Building & Installing the OpenClaw Node/TS Runtime

`vendor/openclaw-agents` is a **208-workspace-project monorepo** pinned to:
- **Node.js**: `>=24.16.0 <25` or `>=26.1.0`
- **pnpm**: `12.15.0` (enforced via `packageManager` in `package.json`)
- **Supply-chain policy**: `minimumReleaseAge: 10080` (7 days) with `minimumReleaseAgeStrict: true`

> **Performance note:** Do not install `node_modules` directly on a slow USB drive (`E:` measured ~28.8× slower than the `C:` SATA SSD for `.mjs` writes). Install the official pre-built npm runtime onto an SSD path via `OPENCLAW_HOME`.

## Option 1: Official Pre-built npm Runtime on SSD (Recommended — ~2 min)
```powershell
$rt = "$env:LOCALAPPDATA\riya-openclaw-runtime"
New-Item -ItemType Directory -Force -Path $rt | Out-Null
Set-Location $rt
'{"name":"riya-openclaw-runtime","private":true}' | Set-Content package.json -Encoding ascii
npm install openclaw@2026.10.10 --omit=dev --legacy-peer-deps --no-audit --no-fund
node "$rt\node_modules\openclaw\openclaw.mjs" --version
node "$rt\node_modules\openclaw\openclaw.mjs" plugins list
```
`start_boss_riya.ps1` and `riya/actions/openclaw_runtime.py` automatically detect `%LOCALAPPDATA%\riya-openclaw-runtime\node_modules\openclaw` (or an explicit `OPENCLAW_HOME` override).

## Option 2: GitHub Actions CI Verified `dist/` Artifact
1. Private CI builder workflow: [openclaw-ci-build.yml](../../.github/workflows/openclaw-ci-build.yml) (verified run `51272557473` downloaded `openclaw@2026.10.10`, verified `--version` and `plugins list`, and uploaded **`openclaw-dist-prebuilt`** — 13,334 files / 99.91 MB compressed).
2. Extract `dist/` to `riya/vendor/openclaw-agents/dist/` so `system_inventory` reports `runtime_built: true`.

## Option 3: Dedicated Linux VM / WSL / Docker Runner
```bash
chmod +x riya/deploy/openclaw-build-ci.sh
./riya/deploy/openclaw-build-ci.sh
```

## Verify Inside RIYA
1. Confirm `riya/vendor/openclaw-agents/dist/` exists (`runtime_built: true`) and `%LOCALAPPDATA%\riya-openclaw-runtime\node_modules\openclaw\openclaw.mjs` is present.
2. Call `openclaw_run({"command": "--version"})` and `openclaw_run({"command": "plugins list"})`.
3. Restart BOSS + RIYA via `start_boss_riya.bat` so the live server picks up `OPENCLAW_HOME` and `runtime_built: true`.
4. Note: OpenClaw catalog skills (`openclaw_skills`) remain Markdown guidance; only verified CLI commands and bundled OpenClaw plugins execute via `openclaw_run` behind `PolicyGate`.
