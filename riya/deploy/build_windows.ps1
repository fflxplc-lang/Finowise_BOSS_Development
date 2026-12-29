# RIYA Windows Desktop + Device Agent Packaging Script
# Builds:
#   1) React frontend (dist/)
#   2) Pinned @playwright/mcp dependencies
#   3) RIYA.exe (PyInstaller --onedir)
#   4) RIYA-Device-Agent.exe (PyInstaller --onedir)
#   5) RIYA-Setup-Windows-x64.exe (Inno Setup 6 ISCC.exe, if installed) + SHA256 checksums

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

Write-Host "[1/5] Building React frontend (dist/)..."
npm run build

Write-Host "[2/5] Verifying pinned @playwright/mcp dependencies..."
if (-not (Test-Path (Join-Path $Root "mcp\playwright\node_modules\@playwright\mcp\cli.js"))) {
    Push-Location (Join-Path $Root "mcp\playwright")
    npm ci --no-audit --no-fund
    Pop-Location
}

Write-Host "[3/5] Checking PyInstaller..."
$buildPy = Join-Path $Root ".build_venv\Scripts\python.exe"
$pyExe = if (Test-Path $buildPy) { $buildPy } else { "python" }
$hasPyInstaller = & $pyExe -c "import importlib.util; print('1' if importlib.util.find_spec('PyInstaller') else '0')"
if ($hasPyInstaller.Trim() -ne "1") {
    throw "BLOCKED: PyInstaller is not installed. Run: python -m pip install pyinstaller"
}

& $pyExe -m PyInstaller --noconfirm --onedir --name RIYA `
  --add-data "dist;dist" `
  --add-data "core/face_model.obj;core" `
  --add-data "skills;skills" `
  --distpath dist_desktop `
  start_riya.py

& $pyExe -m PyInstaller --noconfirm --onedir --name RIYA-Device-Agent `
  --distpath dist_desktop `
  device_agent/riya_device_agent.py

Write-Host "[4/5] Compiling Inno Setup installer..."
$iscc = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if (-not $iscc) {
    foreach ($cand in @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        "C:\Program Files\Inno Setup 6\ISCC.exe"
    )) {
        if (Test-Path $cand) { $iscc = Get-Item $cand; break }
    }
}
if (-not $iscc) {
    throw "BLOCKED: Inno Setup 6 (ISCC.exe) is not installed on this machine."
}
$isccPath = if ($iscc.Source) { $iscc.Source } else { $iscc.FullName }
& $isccPath "deploy\riya-windows-installer.iss"

Write-Host "[5/5] Writing SHA256 checksums..."
$setupExe = Join-Path $Root "deploy\dist_installer\RIYA-Setup-Windows-x64.exe"
if (Test-Path $setupExe) {
    $hash = (Get-FileHash -Path $setupExe -Algorithm SHA256).Hash
    "$hash  RIYA-Setup-Windows-x64.exe" | Out-File -FilePath "$setupExe.sha256" -Encoding ascii
    Write-Host "Built: $setupExe (SHA256: $hash)"
}
