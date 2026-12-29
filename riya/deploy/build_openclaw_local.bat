@echo off
REM Double-click to check/build the OpenClaw Node/TS runtime locally on Windows.
powershell -ExecutionPolicy Bypass -File "%~dp0build_openclaw_local.ps1" %*
pause
