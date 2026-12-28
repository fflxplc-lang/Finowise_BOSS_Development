"""Entry point for Indian Market MCP Server."""

import argparse
import asyncio
import sys

from .server import main as mcp_main


def main():
    """Run MCP server, REST API, or both."""
    parser = argparse.ArgumentParser(
        description="Indian Market MCP - Market data server for Indian markets"
    )
    parser.add_argument(
        "--mode",
        choices=["mcp", "api", "both"],
        default="mcp",
        help="Run mode: mcp (MCP server only), api (REST API only), or both (default: mcp)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8001,
        help="Port for REST API when running in 'api' or 'both' mode (default: 8001)",
    )

    args = parser.parse_args()

    if args.mode == "mcp":
        asyncio.run(mcp_main())
    elif args.mode == "api":
        from .rest_api_main import main as api_main
        api_main()
    elif args.mode == "both":
        import threading
        import time

        # Run REST API in a separate thread
        def run_api():
            uvicorn.run(
                "indian_market_mcp.rest_api:app",
                host="0.0.0.0",
                port=args.port,
            )

        import uvicorn

        api_thread = threading.Thread(target=run_api, daemon=True)
        api_thread.start()

        print(f"REST API server running on port {args.port}")
        print("MCP server running on stdin/stdout")
        print("Press Ctrl+C to stop")

        # Run MCP server in main thread
        try:
            asyncio.run(mcp_main())
        except KeyboardInterrupt:
            print("\nShutting down...")
            sys.exit(0)


if __name__ == "__main__":
    main()