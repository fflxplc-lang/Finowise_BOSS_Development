"""
core/mcp_client.py — Zero-dependency stdio JSON-RPC 2.0 MCP Client for RIYA.

Connects to local MCP servers (starting with `indian-market-mcp`) over stdin/stdout
using standard newline-delimited JSON-RPC 2.0 framing, with thread-safe request
correlation, background stderr draining, automatic cleanup on exit, and honest
connection/tool verification telemetry.
"""
from __future__ import annotations

import atexit
import json
import os
import subprocess
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
MCP_PROTOCOL_VERSION = "2024-11-05"


class StdioMCPClient:
    """Thread-safe persistent stdio MCP client (JSON-RPC 2.0, newline-delimited)."""

    def __init__(
        self,
        name: str,
        command: List[str],
        cwd: Path,
        env: Optional[Dict[str, str]] = None,
        request_timeout_s: float = 25.0,
    ):
        self.name = name
        self.command = list(command)
        self.cwd = Path(cwd)
        self.env = env
        self.request_timeout_s = request_timeout_s

        self._lock = threading.RLock()
        self._proc: Optional[subprocess.Popen[str]] = None
        self._next_id = 1
        self._pending: Dict[int, tuple[threading.Event, Dict[str, Any]]] = {}
        self._reader_thread: Optional[threading.Thread] = None
        self._stderr_thread: Optional[threading.Thread] = None
        self._stderr_tail: deque[str] = deque(maxlen=40)
        self._connected = False
        self._initialized = False
        self._server_info: Dict[str, Any] = {}
        self._tools_cache: List[Dict[str, Any]] = []
        self._last_error: str = ""
        self._connected_at: float = 0.0

        atexit.register(self.close)

    # ── Process Lifecycle ────────────────────────────────────────────────────

    def _is_alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def connect(self, timeout_s: float = 75.0) -> bool:
        """Spawn the MCP server if needed and complete the MCP initialize handshake."""
        with self._lock:
            if self._connected and self._initialized and self._is_alive():
                return True
            self.close()
            self._last_error = ""
            if not self.cwd.is_dir():
                self._last_error = f"MCP server directory missing: {self.cwd}"
                return False
            exe = Path(self.command[0])
            if exe.is_absolute() and not exe.is_file():
                self._last_error = f"MCP Python interpreter missing: {exe}"
                return False

            # Pass only safe runtime env vars to the MCP subprocess (never leak host LLM/auth secrets).
            _ENV_ALLOWLIST = (
                "PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE",
                "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMSPEC",
                "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_ENV",
                "PLAYWRIGHT_BROWSERS_PATH", "CHROME_PATH",
                "REQUESTS_CA_BUNDLE", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
                "ALPHA_VANTAGE_API_KEY", "CACHE_TTL_SECONDS", "REQUEST_TIMEOUT_SECONDS",
                "MAX_RETRIES", "LOG_LEVEL", "MCP_SERVER_NAME", "MCP_SERVER_VERSION",
            )
            merged_env = {k: v for k, v in os.environ.items() if k.upper() in _ENV_ALLOWLIST}
            merged_env.setdefault("PYTHONUNBUFFERED", "1")
            merged_env.setdefault("PYTHONIOENCODING", "utf-8")
            if self.env:
                merged_env.update(self.env)

            try:
                creationflags = 0
                if sys.platform == "win32":
                    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                self._proc = subprocess.Popen(
                    self.command,
                    cwd=str(self.cwd),
                    env=merged_env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                    creationflags=creationflags,
                )
            except Exception as exc:
                self._last_error = f"Failed to start MCP server '{self.name}': {exc}"
                self._proc = None
                return False

            self._reader_thread = threading.Thread(
                target=self._read_stdout_loop,
                name=f"mcp-stdout-{self.name}",
                daemon=True,
            )
            self._stderr_thread = threading.Thread(
                target=self._read_stderr_loop,
                name=f"mcp-stderr-{self.name}",
                daemon=True,
            )
            self._reader_thread.start()
            self._stderr_thread.start()

        # Perform MCP initialize handshake outside the lock so reader thread runs freely
        try:
            init_res = self._send_request(
                "initialize",
                {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "RIYA", "version": "1.0.0"},
                },
                timeout_s=timeout_s,
            )
            self._send_notification("notifications/initialized", {})
            with self._lock:
                self._server_info = init_res.get("serverInfo", {}) if isinstance(init_res, dict) else {}
                self._connected = True
                self._initialized = True
                self._connected_at = time.time()
            # Pre-populate tools list to prove end-to-end tool discovery works
            self.list_tools(refresh=True, timeout_s=min(15.0, timeout_s))
            return True
        except Exception as exc:
            tail = " | ".join(list(self._stderr_tail)[-4:])
            detail = f"{exc}" + (f" [stderr: {tail[:300]}]" if tail else "")
            with self._lock:
                self._last_error = detail
            self.close()
            return False

    def close(self) -> None:
        with self._lock:
            proc = self._proc
            self._proc = None
            self._connected = False
            self._initialized = False
            pending_items = list(self._pending.values())
            self._pending.clear()
        for ev, box in pending_items:
            box["error"] = "MCP connection closed"
            ev.set()
        if proc is not None:
            try:
                if proc.stdin:
                    proc.stdin.close()
            except Exception:
                pass
            if proc.poll() is None:
                try:
                    if os.name == "nt":
                        # Kill entire Node + Chromium process tree on Windows so profile lockfiles release.
                        subprocess.run(
                            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                            capture_output=True,
                            timeout=5.0,
                        )
                    else:
                        proc.terminate()
                        proc.wait(timeout=3.0)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass

    # ── JSON-RPC I/O ─────────────────────────────────────────────────────────

    def _read_stdout_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        try:
            for raw_line in proc.stdout:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    # Ignore stray non-JSON stdout lines safely
                    self._stderr_tail.append(f"[non-json stdout] {line[:200]}")
                    continue
                if not isinstance(msg, dict):
                    continue
                msg_id = msg.get("id")
                if msg_id is not None:
                    with self._lock:
                        waiter = self._pending.pop(msg_id, None)
                    if waiter is not None:
                        ev, box = waiter
                        if "error" in msg and msg["error"]:
                            err = msg["error"]
                            box["error"] = err.get("message", str(err)) if isinstance(err, dict) else str(err)
                        else:
                            box["result"] = msg.get("result")
                        ev.set()
        except Exception as exc:
            self._stderr_tail.append(f"[stdout reader error] {exc}")
        finally:
            with self._lock:
                if self._proc is proc:
                    self._connected = False
                    self._initialized = False
                leftover = list(self._pending.values())
                self._pending.clear()
            for ev, box in leftover:
                box["error"] = "MCP server closed stdout unexpectedly"
                ev.set()

    def _read_stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        try:
            for line in proc.stderr:
                cleaned = line.strip()
                if cleaned:
                    self._stderr_tail.append(cleaned[:300])
        except Exception:
            pass

    def _write_json(self, payload: Dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False) + "\n"
        with self._lock:
            if not self._is_alive() or self._proc is None or self._proc.stdin is None:
                raise RuntimeError(f"MCP server '{self.name}' is not running.")
            self._proc.stdin.write(data)
            self._proc.stdin.flush()

    def _send_notification(self, method: str, params: Optional[Dict[str, Any]] = None) -> None:
        msg: Dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            msg["params"] = params
        self._write_json(msg)

    def _send_request(self, method: str, params: Optional[Dict[str, Any]] = None, timeout_s: Optional[float] = None) -> Any:
        timeout = timeout_s if timeout_s is not None else self.request_timeout_s
        ev = threading.Event()
        box: Dict[str, Any] = {}
        with self._lock:
            req_id = self._next_id
            self._next_id += 1
            self._pending[req_id] = (ev, box)
        payload: Dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
        if params is not None:
            payload["params"] = params
        try:
            self._write_json(payload)
        except Exception:
            with self._lock:
                self._pending.pop(req_id, None)
            raise
        if not ev.wait(timeout=timeout):
            with self._lock:
                self._pending.pop(req_id, None)
            raise TimeoutError(f"MCP request '{method}' timed out after {timeout:.1f}s")
        if "error" in box:
            raise RuntimeError(f"MCP error in '{method}': {box['error']}")
        return box.get("result")

    # ── MCP Operations ───────────────────────────────────────────────────────

    def list_tools(self, refresh: bool = False, timeout_s: float = 15.0) -> List[Dict[str, Any]]:
        if not self._connected or not self._is_alive():
            if not self.connect():
                raise RuntimeError(self._last_error or f"Could not connect to MCP server '{self.name}'")
        if not refresh and self._tools_cache:
            return list(self._tools_cache)
        res = self._send_request("tools/list", {}, timeout_s=timeout_s)
        tools = res.get("tools", []) if isinstance(res, dict) else []
        with self._lock:
            self._tools_cache = [t for t in tools if isinstance(t, dict)]
        return list(self._tools_cache)

    def call_tool_structured(
        self,
        tool_name: str,
        arguments: Optional[Dict[str, Any]] = None,
        timeout_s: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Invoke an MCP tool returning structured {ok, is_error, text, content, tool_name}."""
        if not self._connected or not self._is_alive():
            if not self.connect():
                err = self._last_error or f"Could not connect to MCP server '{self.name}'"
                return {"ok": False, "is_error": True, "tool_name": tool_name, "text": err, "content": []}
        try:
            res = self._send_request(
                "tools/call",
                {"name": tool_name, "arguments": arguments or {}},
                timeout_s=timeout_s or self.request_timeout_s,
            )
        except Exception as exc:
            return {"ok": False, "is_error": True, "tool_name": tool_name, "text": f"{type(exc).__name__}: {exc}", "content": []}
        if not isinstance(res, dict):
            return {"ok": True, "is_error": False, "tool_name": tool_name, "text": str(res), "content": []}
        content = res.get("content") or []
        texts: List[str] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                texts.append(str(item.get("text") or ""))
            elif isinstance(item, dict) and item.get("type") == "image":
                mime = item.get("mimeType") or "image/png"
                b64_len = len(str(item.get("data") or ""))
                texts.append(f"[image captured: {mime}, {b64_len} base64 chars]")
            elif isinstance(item, dict):
                texts.append(json.dumps(item, ensure_ascii=False))
            else:
                texts.append(str(item))
        out = "\n".join(t for t in texts if t).strip()
        is_err = bool(res.get("isError"))
        return {"ok": not is_err, "is_error": is_err, "tool_name": tool_name, "text": out, "content": content}

    def call_tool(self, tool_name: str, arguments: Optional[Dict[str, Any]] = None, timeout_s: Optional[float] = None) -> str:
        res = self.call_tool_structured(tool_name, arguments, timeout_s=timeout_s)
        if res["is_error"]:
            return f"MCP tool '{tool_name}' error: {res['text'] or 'unknown error'}"
        return res["text"] or "Done (empty MCP tool output)."

    def status(self) -> Dict[str, Any]:
        alive = self._connected and self._initialized and self._is_alive()
        return {
            "name": self.name,
            "connected": alive,
            "transport": "stdio",
            "cwd": str(self.cwd),
            "server_info": dict(self._server_info) if alive else {},
            "tool_count": len(self._tools_cache) if alive else 0,
            "tools": [str(t.get("name", "")) for t in self._tools_cache] if alive else [],
            "last_error": self._last_error or None,
            "connected_at": self._connected_at if alive else None,
        }


# ── Singleton Factory for indian-market-mcp ──────────────────────────────────

_market_client_lock = threading.Lock()
_market_client: Optional[StdioMCPClient] = None


def get_indian_market_mcp_client() -> StdioMCPClient:
    """Return the singleton StdioMCPClient for the bundled indian-market-mcp server."""
    global _market_client
    with _market_client_lock:
        if _market_client is None:
            mcp_dir = BASE_DIR / "indian-market-mcp"
            venv_py = (
                mcp_dir / ".venv" / "Scripts" / "python.exe"
                if sys.platform == "win32"
                else mcp_dir / ".venv" / "bin" / "python"
            )
            py_exe = str(venv_py) if venv_py.is_file() else sys.executable
            _market_client = StdioMCPClient(
                name="indian-market-mcp",
                command=[py_exe, "-m", "indian_market_mcp"],
                cwd=mcp_dir,
                env={"PYTHONPATH": str(mcp_dir / "src")},
                request_timeout_s=30.0,
            )
        return _market_client


# ── Unified MCP Server Registry (Prevents Duplicate Registrations) ───────────

_registry_lock = threading.RLock()
_registered_servers: Dict[str, Dict[str, Any]] = {}


def register_mcp_server(server_id: str, metadata: Dict[str, Any], replace: bool = False) -> Dict[str, Any]:
    """Register an MCP server under a unique ID (rejects duplicates unless replace=True)."""
    sid = (server_id or "").strip().lower()
    if not sid:
        raise ValueError("MCP server_id is required.")
    with _registry_lock:
        if sid in _registered_servers and not replace:
            return dict(_registered_servers[sid])
        entry = {"id": sid, **metadata}
        _registered_servers[sid] = entry
        return dict(entry)


def list_mcp_servers() -> List[Dict[str, Any]]:
    with _registry_lock:
        return [dict(v) for v in _registered_servers.values()]


# ── Per-User Factory for Official Microsoft Playwright MCP (`@playwright/mcp`) ─

PLAYWRIGHT_MCP_ID = "playwright"
PLAYWRIGHT_MCP_VERSION = "0.0.88"
_playwright_clients_lock = threading.RLock()
_playwright_clients: Dict[str, StdioMCPClient] = {}
_playwright_modes: Dict[str, bool] = {}  # key -> is_headless


def get_playwright_mcp_cli_path() -> Path:
    return BASE_DIR / "mcp" / "playwright" / "node_modules" / "@playwright" / "mcp" / "cli.js"


def get_playwright_user_dirs(owner_user_id: Optional[int] = None) -> tuple[Path, Path]:
    """Return isolated (profile_dir, artifacts_dir) outside public/static web roots."""
    label = f"u_{int(owner_user_id)}" if owner_user_id is not None else "u_default"
    profile_dir = BASE_DIR / "memory" / "browser_profiles" / label
    artifacts_dir = BASE_DIR / "memory" / "browser_artifacts" / label
    profile_dir.mkdir(parents=True, exist_ok=True)
    artifacts_dir.mkdir(parents=True, exist_ok=True)
    return profile_dir, artifacts_dir


def is_playwright_mcp_installed() -> bool:
    import shutil
    return bool(shutil.which("node")) and get_playwright_mcp_cli_path().is_file()


def get_playwright_mcp_client(
    owner_user_id: Optional[int] = None,
    headless: Optional[bool] = None,
    isolated: bool = False,
) -> StdioMCPClient:
    """Return a strictly per-user StdioMCPClient running official @playwright/mcp."""
    import shutil
    if owner_user_id is None and os.environ.get("RIYA_MULTI_USER_MODE", "").strip().lower() in ("1", "true", "yes"):
        raise PermissionError("Playwright MCP requires an authenticated owner_user_id in multi-user mode.")

    key = f"u_{int(owner_user_id)}" if owner_user_id is not None else "u_default"
    desired_headless = (
        headless
        if headless is not None
        else os.environ.get("RIYA_PLAYWRIGHT_HEADLESS", "true").strip().lower() not in ("0", "false", "no")
    )
    stale_client: Optional[StdioMCPClient] = None
    with _playwright_clients_lock:
        existing = _playwright_clients.get(key)
        existing_headless = _playwright_modes.get(key, True)
        if existing is not None:
            if headless is None or existing_headless == desired_headless:
                return existing
            # Caller explicitly asked to switch headless <-> visible; recycle cleanly.
            stale_client = _playwright_clients.pop(key, None)
            _playwright_modes.pop(key, None)
    if stale_client is not None:
        try:
            stale_client.close()
        except Exception:
            pass

    with _playwright_clients_lock:
        existing = _playwright_clients.get(key)
        if existing is not None and (headless is None or _playwright_modes.get(key, True) == desired_headless):
            return existing

        # Enforce concurrent Playwright/Chromium session cap to prevent DoS/RAM exhaustion.
        max_sessions = max(1, int(os.environ.get("RIYA_PLAYWRIGHT_MAX_SESSIONS", "8") or "8"))
        if key not in _playwright_clients and len(_playwright_clients) >= max_sessions:
            raise RuntimeError(
                f"Playwright MCP session limit reached ({max_sessions} active sessions). "
                "Close an existing browser session before opening a new one."
            )

        node_exe = shutil.which("node")
        if not node_exe:
            raise RuntimeError("Node.js (>=20) not found on PATH; cannot launch @playwright/mcp.")
        cli_path = get_playwright_mcp_cli_path()
        if not cli_path.is_file():
            raise RuntimeError(
                f"@playwright/mcp CLI missing at {cli_path}. Run 'npm install' inside mcp/playwright/."
            )

        profile_dir, artifacts_dir = get_playwright_user_dirs(owner_user_id)
        cmd: List[str] = [
            node_exe,
            str(cli_path),
            "--browser", "chromium",
            "--output-dir", str(artifacts_dir),
            "--block-service-workers",
            "--no-webmcp",
            "--viewport-size", "1280x720",
            "--timeout-action", "10000",
            "--timeout-navigation", "30000",
            "--caps", "pdf",
            "--redact-url-params", "access_token,token,code,api_key,apikey,key,secret,password",
        ]
        # Attach localhost SSRF-filtering egress proxy so redirects, JS fetch(), subresources,
        # and DNS rebinding cannot bypass destination policy.
        try:
            from core.ssrf_proxy import get_ssrf_egress_proxy
            allow_loc = os.environ.get("RIYA_PLAYWRIGHT_ALLOW_LOCALHOST", "").strip().lower() in ("1", "true", "yes")
            if os.environ.get("RIYA_PLAYWRIGHT_SSRF_PROXY", "true").strip().lower() not in ("0", "false", "no"):
                proxy_url = get_ssrf_egress_proxy(allow_localhost=allow_loc).url
                if proxy_url:
                    cmd.extend(["--proxy-server", proxy_url, "--proxy-bypass", "<-loopback>"])
        except Exception:
            pass
        if desired_headless:
            cmd.append("--headless")
        if isolated:
            cmd.append("--isolated")
        else:
            cmd.extend(["--user-data-dir", str(profile_dir)])

        client = StdioMCPClient(
            name=f"playwright:{key}",
            command=cmd,
            # Confine Playwright MCP workspace root & explicit file paths strictly to THIS user's dir.
            cwd=artifacts_dir,
            request_timeout_s=45.0,
        )
        _playwright_clients[key] = client
        _playwright_modes[key] = desired_headless
        return client


def close_playwright_mcp_client(owner_user_id: Optional[int] = None) -> bool:
    key = f"u_{int(owner_user_id)}" if owner_user_id is not None else "u_default"
    with _playwright_clients_lock:
        client = _playwright_clients.pop(key, None)
        _playwright_modes.pop(key, None)
    if client is not None:
        client.close()
        return True
    return False


def get_playwright_mcp_mode(owner_user_id: Optional[int] = None) -> str:
    """Return 'visible', 'headless', or 'stopped' for the caller's Playwright MCP session."""
    key = f"u_{int(owner_user_id)}" if owner_user_id is not None else "u_default"
    with _playwright_clients_lock:
        if key not in _playwright_clients:
            return "stopped"
        return "headless" if _playwright_modes.get(key, True) else "visible"


def get_playwright_mcp_summary(owner_user_id: Optional[int] = None) -> Dict[str, Any]:
    """Return honest connection & tool discovery status for Playwright MCP (no secrets/cookies)."""
    installed = is_playwright_mcp_installed()
    with _playwright_clients_lock:
        clients = dict(_playwright_clients)
    active_keys = [k for k, c in clients.items() if c.status().get("connected")]
    target_key = f"u_{int(owner_user_id)}" if owner_user_id is not None else None
    target_client = clients.get(target_key) if target_key else (next(iter(clients.values()), None))
    st = target_client.status() if target_client else {
        "connected": False, "tool_count": 0, "tools": [], "last_error": None, "server_info": {},
    }
    is_conn = bool(st.get("connected"))
    return {
        "id": PLAYWRIGHT_MCP_ID,
        "name": "playwright",
        "package": f"@playwright/mcp@{PLAYWRIGHT_MCP_VERSION}",
        "transport": "stdio",
        "installed": installed,
        "cli_path": str(get_playwright_mcp_cli_path()),
        "connected_to_riya": is_conn,
        "active_sessions": len(active_keys),
        "status": "LIVE" if is_conn else ("READY" if installed else "NOT_INSTALLED"),
        "tool_count": int(st.get("tool_count") or 0),
        "tools": list(st.get("tools") or []),
        "server_info": st.get("server_info") or {},
        "last_error": st.get("last_error"),
    }


# Register built-in MCP server IDs once (idempotent).
register_mcp_server("indian-market-mcp", {"transport": "stdio", "scope": "shared_public"})
register_mcp_server(PLAYWRIGHT_MCP_ID, {"transport": "stdio", "scope": "per_user", "package": f"@playwright/mcp@{PLAYWRIGHT_MCP_VERSION}"})


# ── Streamable HTTP MCP Client (Secondary Official NSE MCP Support) ───────────
import urllib.parse
import urllib.request
import urllib.error

ALLOWED_HTTP_MCP_HOSTS: frozenset[str] = frozenset({"mcp.nseindia.in"})
NSE_OFFICIAL_CMMKT_URL = "https://mcp.nseindia.in/cmmkt/mcp"
NSE_OFFICIAL_BHAVCOPY_URL = "https://mcp.nseindia.in/bhavcopy/cm/mcp"


class StreamableHTTPMCPClient:
    """Thread-safe Streamable HTTP JSON-RPC 2.0 MCP client (keep-alive pooled, SSRF allowlisted)."""

    def __init__(
        self,
        name: str,
        endpoint_url: str,
        allowed_hosts: frozenset[str] = ALLOWED_HTTP_MCP_HOSTS,
        request_timeout_s: float = 12.0,
    ):
        parsed = urllib.parse.urlparse(endpoint_url)
        if parsed.scheme != "https" or (parsed.hostname or "").lower() not in allowed_hosts:
            raise ValueError(
                f"Blocked MCP HTTP endpoint '{endpoint_url}': only HTTPS hosts in {sorted(allowed_hosts)} are allowed."
            )
        self.name = name
        self.endpoint_url = endpoint_url
        self.request_timeout_s = float(request_timeout_s)

        self._lock = threading.RLock()
        self._next_id = 1
        self._session_id: Optional[str] = None
        self._connected = False
        self._server_info: Dict[str, Any] = {}
        self._instructions: str = ""
        self._tools_cache: List[Dict[str, Any]] = []
        self._last_error: str = ""
        self._connected_at: float = 0.0
        self._httpx_client: Any = None
        try:
            import httpx  # optional fast keep-alive client
            self._httpx_client = httpx.Client(
                timeout=self.request_timeout_s,
                headers={"User-Agent": "RIYA/1.0 (+internal-research-mcp)"},
            )
        except Exception:
            self._httpx_client = None

        atexit.register(self.close)

    def _parse_mcp_body(self, raw_text: str, content_type: str) -> Dict[str, Any]:
        ct = (content_type or "").lower()
        if "text/event-stream" in ct:
            for line in raw_text.splitlines():
                if line.startswith("data:"):
                    payload = line[5:].strip()
                    if payload:
                        return json.loads(payload)
            return {}
        return json.loads(raw_text or "{}")

    def _post_jsonrpc(self, method: str, params: Dict[str, Any], timeout_s: Optional[float] = None) -> Dict[str, Any]:
        with self._lock:
            req_id = self._next_id
            self._next_id += 1
            sid = self._session_id

        body = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": "RIYA/1.0 (+internal-research-mcp)",
        }
        if sid:
            headers["Mcp-Session-Id"] = sid
        tout = float(timeout_s or self.request_timeout_s)

        if self._httpx_client is not None:
            resp = self._httpx_client.post(self.endpoint_url, json=body, headers=headers, timeout=tout)
            if resp.status_code >= 400:
                raise RuntimeError(f"HTTP {resp.status_code} from {self.name}: {resp.text[:240]}")
            new_sid = resp.headers.get("Mcp-Session-Id") or resp.headers.get("mcp-session-id")
            if new_sid:
                with self._lock:
                    self._session_id = new_sid
            return self._parse_mcp_body(resp.text, resp.headers.get("Content-Type", ""))

        req = urllib.request.Request(
            self.endpoint_url,
            data=json.dumps(body).encode("utf-8"),
            method="POST",
            headers=headers,
        )
        with urllib.request.urlopen(req, timeout=tout) as resp:
            new_sid = resp.headers.get("Mcp-Session-Id")
            if new_sid:
                with self._lock:
                    self._session_id = new_sid
            raw = resp.read().decode("utf-8", errors="replace")
            return self._parse_mcp_body(raw, resp.headers.get("Content-Type", ""))

    def connect(self, timeout_s: float = 12.0) -> bool:
        with self._lock:
            if self._connected and self._tools_cache:
                return True
        try:
            data = self._post_jsonrpc(
                "initialize",
                {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "RIYA", "version": "1.0.0"},
                },
                timeout_s=timeout_s,
            )
            result = data.get("result") or {}
            with self._lock:
                self._server_info = result.get("serverInfo") or {}
                self._instructions = str(result.get("instructions") or "")
                self._connected = True
                self._connected_at = time.time()
                self._last_error = ""
            self.list_tools(refresh=True, timeout_s=timeout_s)
            return True
        except Exception as exc:
            with self._lock:
                self._connected = False
                self._last_error = f"{type(exc).__name__}: {exc}"
            return False

    def list_tools(self, refresh: bool = False, timeout_s: Optional[float] = None) -> List[Dict[str, Any]]:
        with self._lock:
            if not refresh and self._tools_cache:
                return list(self._tools_cache)
        data = self._post_jsonrpc("tools/list", {}, timeout_s=timeout_s)
        tools = (data.get("result") or {}).get("tools") or []
        with self._lock:
            self._tools_cache = list(tools)
            self._connected = True
        return list(tools)

    def call_tool(self, tool_name: str, arguments: Optional[Dict[str, Any]] = None, timeout_s: Optional[float] = None) -> Dict[str, Any]:
        t0 = time.perf_counter()
        data = self._post_jsonrpc(
            "tools/call",
            {"name": str(tool_name), "arguments": dict(arguments or {})},
            timeout_s=timeout_s,
        )
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        if "error" in data and data["error"]:
            return {"ok": False, "isError": True, "latency_ms": latency_ms, "error": data["error"], "text": str(data["error"])}
        res = data.get("result") or {}
        content = res.get("content") or []
        text = content[0].get("text", "") if content and isinstance(content[0], dict) else json.dumps(res)
        return {
            "ok": not bool(res.get("isError")),
            "isError": bool(res.get("isError")),
            "latency_ms": latency_ms,
            "text": text,
            "raw": res,
        }

    def status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "name": self.name,
                "transport": "streamable-http",
                "endpoint": self.endpoint_url,
                "connected": self._connected,
                "tool_count": len(self._tools_cache),
                "tools": [t.get("name") for t in self._tools_cache],
                "server_info": dict(self._server_info),
                "last_error": self._last_error or None,
                "connected_at": self._connected_at or None,
            }

    def close(self) -> None:
        with self._lock:
            client = self._httpx_client
            self._httpx_client = None
            self._connected = False
        if client is not None:
            try:
                client.close()
            except Exception:
                pass


_nse_clients: Dict[str, StreamableHTTPMCPClient] = {}
_nse_clients_lock = threading.RLock()


def is_nse_official_mcp_enabled() -> bool:
    """Secondary NSE official MCP is enabled for internal research ONLY — ALWAYS blocked in commercial mode."""
    if os.environ.get("RIYA_COMMERCIAL_MODE", "").strip().lower() in ("1", "true", "yes"):
        return False
    raw = os.environ.get("RIYA_ENABLE_NSE_OFFICIAL_MCP", "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def get_nse_official_mcp_client(server: str = "cmmkt") -> StreamableHTTPMCPClient:
    """Return a thread-safe keep-alive StreamableHTTPMCPClient for 'cmmkt' or 'bhavcopy'."""
    key = (server or "cmmkt").strip().lower()
    if key not in ("cmmkt", "bhavcopy"):
        raise ValueError(f"Unknown NSE official MCP server '{server}'. Use 'cmmkt' or 'bhavcopy'.")
    url = NSE_OFFICIAL_CMMKT_URL if key == "cmmkt" else NSE_OFFICIAL_BHAVCOPY_URL
    with _nse_clients_lock:
        client = _nse_clients.get(key)
        if client is None:
            client = StreamableHTTPMCPClient(name=f"nse-official-{key}", endpoint_url=url, request_timeout_s=12.0)
            _nse_clients[key] = client
        return client


def get_nse_official_mcp_status() -> Dict[str, Any]:
    """Return safe, instant in-memory status for both secondary official NSE MCP servers."""
    commercial_mode = os.environ.get("RIYA_COMMERCIAL_MODE", "").strip().lower() in ("1", "true", "yes")
    enabled = is_nse_official_mcp_enabled()
    with _nse_clients_lock:
        c_cm = _nse_clients.get("cmmkt")
        c_bh = _nse_clients.get("bhavcopy")
    return {
        "enabled": enabled,
        "commercial_mode": commercial_mode,
        "role": "secondary_research_only",
        "primary_mcp": "indian-market-mcp",
        "license_notice": "Non-commercial, informational/research only. Use indian-market-mcp / licensed vendor for commercial data.",
        "cmmkt": c_cm.status() if c_cm else {"name": "nse-official-cmmkt", "transport": "streamable-http", "endpoint": NSE_OFFICIAL_CMMKT_URL, "connected": False, "tool_count": 0, "tools": []},
        "bhavcopy": c_bh.status() if c_bh else {"name": "nse-official-bhavcopy", "transport": "streamable-http", "endpoint": NSE_OFFICIAL_BHAVCOPY_URL, "connected": False, "tool_count": 0, "tools": []},
    }


register_mcp_server("nse-official-cmmkt", {"transport": "streamable-http", "scope": "secondary_research_only", "endpoint": NSE_OFFICIAL_CMMKT_URL})
register_mcp_server("nse-official-bhavcopy", {"transport": "streamable-http", "scope": "secondary_research_only", "endpoint": NSE_OFFICIAL_BHAVCOPY_URL})
