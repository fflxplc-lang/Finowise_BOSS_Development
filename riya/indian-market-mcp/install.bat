@echo off
REM Indian Market MCP Server - Windows Installation Script

echo ============================================
echo Indian Market MCP Server - Installation
echo ============================================
echo.

REM Check Python version
python --version 2>nul
if %errorlevel% neq 0 (
    echo ERROR: Python not found. Please install Python 3.10+ from https://python.org
    pause
    exit /b 1
)

echo [1/5] Creating virtual environment...
python -m venv .venv
if %errorlevel% neq 0 (
    echo ERROR: Failed to create virtual environment
    pause
    exit /b 1
)

echo [2/5] Activating virtual environment...
call .venv\Scripts\activate.bat

echo [3/5] Upgrading pip...
python -m pip install --upgrade pip

echo [4/5] Installing package in development mode...
pip install -e ".[dev]"

echo [5/5] Creating .env file from template...
if not exist .env (
    copy .env.example .env
    echo Created .env file - PLEASE EDIT IT TO ADD YOUR ALPHA VANTAGE API KEY
) else (
    echo .env already exists
)

echo.
echo ============================================
echo Installation Complete!
echo ============================================
echo.
echo NEXT STEPS:
echo 1. Edit .env file and add your Alpha Vantage API key
echo    (Get free key at: https://www.alphavantage.co/support/#api-key)
echo.
echo 2. Register with Claude Desktop:
echo    - Open %APPDATA%\Claude\claude_desktop_config.json
echo    - Add the configuration from README.md
echo    - Restart Claude Desktop
echo.
echo 3. Test the server:
echo    .venv\Scripts\activate.bat
echo    python -m indian_market_mcp
echo.
pause