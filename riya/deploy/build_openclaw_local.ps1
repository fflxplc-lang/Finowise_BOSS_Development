# Executable PowerShell builder for vendor/openclaw-agents on Windows.
# Uses pinned pnpm@12.15.0 (via npx if needed), runs frozen install + build,
# and verifies dist/ and `node openclaw.mjs --version`.

param(
    [switch]$SkipInstall,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RiyaDir   = Split-Path -Parent $ScriptDir
$OcDir     = Join-Path $RiyaDir "vendor\openclaw-agents"

if (-not (Test-Path (Join-Path $OcDir "package.json"))) {
    throw "OpenClaw directory not found at: $OcDir"
}

Write-Host "=== OpenClaw Local Builder ===" -ForegroundColor Cyan
Write-Host "Dir : $OcDir"

$nodeVer = (node --version).Trim()
Write-Host "Node: $nodeVer"
if ($nodeVer -notmatch "^v(24\.(1[6-9]|[2-9]\d)|26\.([1-9]|\d{2,})|2[7-9]\.|[3-9]\d\.)") {
    throw "Node $nodeVer does not satisfy OpenClaw requirement (>=24.16.0 <25 || >=26.1.0)."
}

# Check if already built
$distDir = Join-Path $OcDir "dist"
if ($CheckOnly) {
    $built = (Test-Path $distDir) -and (Test-Path (Join-Path $OcDir "openclaw.mjs"))
    Write-Host ("Built (dist/ exists): {0}" -f $built) -ForegroundColor $(if ($built) { "Green" } else { "Yellow" })
    if ($built) {
        Push-Location $OcDir
        try { node openclaw.mjs --version } finally { Pop-Location }
    }
    exit $(if ($built) { 0 } else { 1 })
}

# Resolve pinned pnpm@12.15.0 without requiring global overwrite or corepack
$pnpmCmd = "pnpm"
$pnpmArgsPrefix = @()
try {
    $curPnpm = (pnpm --version 2>$null).Trim()
    Write-Host "pnpm (installed): $curPnpm (repo pins 12.15.0)" -ForegroundColor Yellow
    if ($curPnpm -ne "12.15.0") {
        Write-Host "Using pinned pnpm@12.15.0 via npx..." -ForegroundColor Cyan
        $pnpmCmd = "npx"
        $pnpmArgsPrefix = @("--yes", "pnpm@12.15.0")
    }
} catch {
    Write-Host "pnpm not found globally; using npx --yes pnpm@12.15.0..." -ForegroundColor Cyan
    $pnpmCmd = "npx"
    $pnpmArgsPrefix = @("--yes", "pnpm@12.15.0")
}

Push-Location $OcDir
try {
    if (-not $SkipInstall) {
        Write-Host "[1/3] Installing 208 workspace dependencies (frozen lockfile)..." -ForegroundColor Cyan
        Write-Host "      TIP: If Windows Defender slows linking, run on Linux/CI via .github/workflows/openclaw-ci-build.yml." -ForegroundColor DarkGray
        & $pnpmCmd @pnpmArgsPrefix install --frozen-lockfile --reporter=append-only
        if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
    } else {
        Write-Host "[1/3] Skipping install (-SkipInstall)" -ForegroundColor Yellow
    }

    Write-Host "[2/3] Building vendor/openclaw-agents/dist/ ..." -ForegroundColor Cyan
    & $pnpmCmd @pnpmArgsPrefix build
    if ($LASTEXITCODE -ne 0) { throw "pnpm build failed with exit code $LASTEXITCODE" }

    if (-not (Test-Path $distDir)) {
        throw "Build finished, but dist/ directory was NOT created at $distDir"
    }

    Write-Host "[3/3] Verifying OpenClaw CLI..." -ForegroundColor Cyan
    node openclaw.mjs --version
    if ($LASTEXITCODE -ne 0) { throw "node openclaw.mjs --version failed." }

    Write-Host ""
    Write-Host "SUCCESS! OpenClaw runtime is built and verified at: $distDir" -ForegroundColor Green
    Write-Host "Restart start_boss_riya.bat so RIYA detects runtime_built=True." -ForegroundColor Cyan
} finally {
    Pop-Location
}
