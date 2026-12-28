#!/bin/bash
# Indian Market MCP Server - Linux/Mac Installation Script

set -e

echo "============================================"
echo "Indian Market MCP Server - Installation"
echo "============================================"
echo

# Check Python version
if ! command -v python3 &> /dev/null; then
    echo "ERROR: Python 3 not found. Please install Python 3.10+"
    exit 1
fi

PYTHON_VERSION=$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')
echo "Found Python $PYTHON_VERSION"

# Check version >= 3.10
if ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'; then
    echo "ERROR: Python 3.10+ required"
    exit 1
fi

echo "[1/5] Creating virtual environment..."
python3 -m venv .venv

echo "[2/5] Activating virtual environment..."
source .venv/bin/activate

echo "[3/5] Upgrading pip..."
pip install --upgrade pip

echo "[4/5] Installing package in development mode..."
pip install -e ".[dev]"

echo "[5/5] Creating .env file from template..."
if [ ! -f .env ]; then
    cp .env.example .env
    echo "Created .env file - PLEASE EDIT IT TO ADD YOUR ALPHA VANTAGE API KEY"
else
    echo ".env already exists"
fi

echo
echo "============================================"
echo "Installation Complete!"
echo "============================================"
echo
echo "NEXT STEPS:"
echo "1. Edit .env file and add your Alpha Vantage API key"
echo "   (Get free key at: https://www.alphavantage.co/support/#api-key)"
echo
echo "2. Register with Claude Desktop:"
echo "   - Open ~/Library/Application Support/Claude/claude_desktop_config.json (Mac)"
echo "   - Or ~/.config/Claude/claude_desktop_config.json (Linux)"
echo "   - Add the configuration from README.md"
echo "   - Restart Claude Desktop"
echo
echo "3. Test the server:"
echo "   source .venv/bin/activate"
echo "   python -m indian_market_mcp"
echo