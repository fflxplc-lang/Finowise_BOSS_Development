"""Entry point for Indian Market MCP REST API Server."""

import argparse
import uvicorn


def main():
    """Run the REST API server."""
    parser = argparse.ArgumentParser(description="Indian Market MCP REST API Server")
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Host to bind to (default: 127.0.0.1)",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=8001,
        help="Port to bind to (default: 8001)",
    )
    parser.add_argument(
        "--reload",
        action="store_true",
        help="Enable auto-reload in development",
    )

    args = parser.parse_args()

    print(f"Starting Indian Market MCP REST API on {args.host}:{args.port}")
    print("Press Ctrl+C to stop")

    uvicorn.run(
        "indian_market_mcp.rest_api:app",
        host=args.host,
        port=args.port,
        reload=args.reload,
    )


if __name__ == "__main__":
    main()