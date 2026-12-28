"""Indian Market MCP Server.

This package provides:
- MCP server tools for Indian market data (npx run mcp:server)
- REST API endpoints for dashboard integration (npm run dev)

Usage:
    # MCP mode (stdin/stdout):
    python -m indian_market_mcp

    # REST API mode:
    python -m indian_market_mcp --mode api --port 8001

    # Both modes:
    python -m indian_market_mcp --mode both --port 8001
"""

__version__ = "0.1.0"
__author__ = "Market Analysis Team"

# Keep stdio MCP mode independent of optional REST API dependencies (e.g. FastAPI).
try:
    from .rest_api import app
except ImportError:
    app = None

__all__ = ["app", "__version__", "__author__"]