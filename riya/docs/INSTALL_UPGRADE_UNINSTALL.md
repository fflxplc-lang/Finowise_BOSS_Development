# RIYA AI Assistant — Install, Upgrade & Uninstall Guide (v1.0.0)

## Clean Installation (Windows x64)

1. Verify the installer checksum before running:
   ```powershell
   Get-FileHash .\RIYA-Setup-Windows-x64.exe -Algorithm SHA256
   Get-Content  .\RIYA-Setup-Windows-x64.exe.sha256
   ```
2. Run `RIYA-Setup-Windows-x64.exe` (user-level install; writes setup log automatically via `SetupLogging=yes`).
   - For silent installation with explicit log path:
     ```powershell
     .\RIYA-Setup-Windows-x64.exe /VERYSILENT /LOG="install_riya.log"
     ```
3. Launch **RIYA AI Assistant** from Start Menu or Desktop shortcut.
4. *(Optional — Website Remote Control)* Register your Windows PC inside RIYA Dashboard (`POST /api/v1/devices/register`) to get your one-time `device_id` and `device_token`, then start **RIYA Local Device Agent**:
   ```powershell
   .\device_agent\RIYA-Device-Agent.exe --server wss://<YOUR_DOMAIN>/api/v1/devices/ws --device-id <ID> --device-token <TOKEN>
   ```
   *(You can also supply credentials via `RIYA_DEVICE_ID` and `RIYA_DEVICE_TOKEN` environment variables.)*

> **Note:** On very clean Windows installations, Qt6/OpenCV/pywin32 may require **Microsoft Visual C++ 2015–2022 Redistributable (x64)** from Microsoft. Local FFplay background music streaming requires `ffmpeg`/`ffplay` on `PATH` (not needed for Website playback).

## Upgrade (Preserves User Data)

- Run the newer `RIYA-Setup-Windows-x64.exe` directly over the existing installation.
- The installer preserves `%APPDATA%\RIYA\config`, `%APPDATA%\RIYA\memory`, and `%APPDATA%\RIYA\logs` (`uninsneveruninstall` flag).
- Active RIYA processes are closed cleanly during upgrade (`CloseApplications=yes`).

## Repair

- Re-run `RIYA-Setup-Windows-x64.exe` over the existing installation to restore program files, `dist/`, `mcp/playwright/`, and `RIYA-Device-Agent.exe` without touching user data.

## Uninstall

- Open **Settings → Apps → Installed apps → RIYA AI Assistant → Uninstall** (or Start Menu → **Uninstall RIYA AI Assistant**).
- Program binaries and `dist/` are removed.
- User data under `%APPDATA%\RIYA\` (`config`, `memory`, `logs`) is **intentionally preserved** so no user data or credentials are lost accidentally. Remove that folder manually only if you want a complete wipe.
