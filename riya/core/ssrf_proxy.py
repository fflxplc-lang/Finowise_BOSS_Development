"""
core/ssrf_proxy.py — Local Zero-Dependency SSRF-Filtering Egress Proxy for Playwright MCP.

Every HTTP request, redirect (301/302/307/308), JS fetch(), subresource, and HTTPS
CONNECT tunnel emitted by Chromium passes through this proxy when configured with
`--proxy-server=http://127.0.0.1:<port>`.

PROTECTION AGAINST:
- Direct loopback/RFC1918/link-local/cloud-metadata/reserved IP access.
- Alternate IP encodings (decimal `2130706433`, hex `0x7f000001`, octal `0177.0.0.1`, `127.1`).
- Redirect-time SSRF (Chromium re-sends every hop through the proxy!).
- DNS rebinding (TOCTOU): resolves DNS ONCE, validates EVERY returned IP, and opens
  the outbound TCP socket directly to the validated IP literal (preserving TLS SNI/Host
  via the CONNECT tunnel).
"""
from __future__ import annotations

import ipaddress
import select
import socket
import socketserver
import threading
import urllib.parse
from typing import Optional, Tuple

_BLOCKED_HOSTNAMES = frozenset({
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
    "kubernetes.default.svc",
})


def _parse_ip_any(host: str) -> Optional[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    h = (host or "").strip().strip("[]").lower()
    if not h:
        return None
    try:
        return ipaddress.ip_address(h)
    except ValueError:
        pass
    try:
        return ipaddress.IPv4Address(socket.inet_aton(h))
    except OSError:
        return None


def _is_forbidden_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address, allow_localhost: bool) -> Optional[str]:
    # Unwrap IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_loopback:
        return None if allow_localhost else f"Blocked loopback IP {ip}"
    if str(ip) == "169.254.169.254":
        return "Blocked cloud metadata IP 169.254.169.254"
    if ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        return f"Blocked link-local/metadata/reserved IP {ip}"
    if ip.is_private and not allow_localhost:
        return f"Blocked private-network IP {ip}"
    return None


def resolve_and_validate_host(
    host: str,
    port: int,
    allow_localhost: bool = False,
) -> Tuple[bool, str, Optional[str]]:
    """Resolve `host` once, verify ALL resolved IPs, return (ok, reason, validated_ip_str)."""
    cleaned = (host or "").strip().strip("[]").lower().rstrip(".")
    if not cleaned:
        return False, "Missing hostname", None
    if cleaned in _BLOCKED_HOSTNAMES:
        return False, f"Blocked metadata host {cleaned}", None
    if cleaned == "localhost" or cleaned.endswith(".localhost"):
        if not allow_localhost:
            return False, "Blocked localhost", None
        return True, "", "127.0.0.1"
    if cleaned.endswith((".local", ".internal", ".lan", ".home.arpa")):
        return False, f"Blocked internal domain {cleaned}", None

    ip_lit = _parse_ip_any(cleaned)
    if ip_lit is not None:
        err = _is_forbidden_ip(ip_lit, allow_localhost=allow_localhost)
        if err:
            return False, err, None
        return True, "", str(ip_lit)

    try:
        infos = socket.getaddrinfo(cleaned, port, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        return False, f"DNS resolution failed for {cleaned}: {exc}", None

    validated_ip: Optional[str] = None
    for info in infos:
        ip_str = info[4][0]
        ip_obj = _parse_ip_any(ip_str)
        if ip_obj is None:
            continue
        err = _is_forbidden_ip(ip_obj, allow_localhost=allow_localhost)
        if err:
            # Fail closed if ANY record resolves to a forbidden address (prevents dual-A DNS rebinding).
            return False, err, None
        if validated_ip is None:
            validated_ip = str(ip_obj)

    if validated_ip is None:
        return False, f"No valid IP records for {cleaned}", None
    return True, "", validated_ip


def _relay(a: socket.socket, b: socket.socket, timeout_s: float = 60.0) -> None:
    sockets = [a, b]
    while True:
        try:
            rlist, _, elist = select.select(sockets, [], sockets, timeout_s)
        except Exception:
            break
        if elist or not rlist:
            break
        for src in rlist:
            dst = b if src is a else a
            try:
                data = src.recv(16384)
            except Exception:
                return
            if not data:
                return
            try:
                dst.sendall(data)
            except Exception:
                return


class _SSRFProxyHandler(socketserver.StreamRequestHandler):
    def _send_error(self, code: int, msg: str) -> None:
        body = f"RIYA SSRF Proxy Blocked: {msg}\n".encode("utf-8", errors="replace")
        resp = (
            f"HTTP/1.1 {code} Forbidden\r\n"
            f"Content-Type: text/plain; charset=utf-8\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii") + body
        try:
            self.connection.sendall(resp)
        except Exception:
            pass

    def handle(self) -> None:
        allow_local = bool(getattr(self.server, "allow_localhost", False))
        try:
            self.connection.settimeout(15.0)
            head = b""
            while b"\r\n\r\n" not in head and len(head) < 65536:
                chunk = self.connection.recv(4096)
                if not chunk:
                    return
                head += chunk
        except Exception:
            return

        sep = head.find(b"\r\n\r\n")
        header_bytes = head[:sep] if sep >= 0 else head
        remainder = head[sep + 4:] if sep >= 0 else b""
        lines = header_bytes.split(b"\r\n")
        if not lines:
            return
        try:
            parts = lines[0].decode("latin-1").split(" ")
            method, target, version = parts[0].upper(), parts[1], parts[2]
        except Exception:
            return

        if method == "CONNECT":
            if ":" in target:
                host, port_s = target.rsplit(":", 1)
                try:
                    port = int(port_s)
                except ValueError:
                    self._send_error(403, "Invalid port")
                    return
            else:
                host, port = target, 443
            ok, reason, target_ip = resolve_and_validate_host(host, port, allow_localhost=allow_local)
            if not ok or not target_ip:
                self._send_error(403, reason)
                return
            try:
                upstream = socket.create_connection((target_ip, port), timeout=15.0)
            except Exception as exc:
                self._send_error(502, f"Connect failed: {type(exc).__name__}")
                return
            try:
                self.connection.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                if remainder:
                    upstream.sendall(remainder)
                _relay(self.connection, upstream)
            finally:
                try:
                    upstream.close()
                except Exception:
                    pass
            return

        # Plain HTTP proxy request (GET/POST/HEAD/etc.)
        parsed = urllib.parse.urlparse(target)
        if parsed.scheme.lower() != "http" or not parsed.hostname:
            self._send_error(403, f"Unsupported proxy URL scheme '{parsed.scheme}'")
            return
        host = parsed.hostname
        port = parsed.port or 80
        ok, reason, target_ip = resolve_and_validate_host(host, port, allow_localhost=allow_local)
        if not ok or not target_ip:
            self._send_error(403, reason)
            return
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        rebuilt_first = f"{method} {path} {version}\r\n".encode("latin-1")
        out_headers = [rebuilt_first]
        for ln in lines[1:]:
            if ln.lower().startswith(b"proxy-connection:"):
                continue
            out_headers.append(ln + b"\r\n")
        out_headers.append(b"\r\n")
        payload = b"".join(out_headers) + remainder

        try:
            upstream = socket.create_connection((target_ip, port), timeout=15.0)
        except Exception as exc:
            self._send_error(502, f"Connect failed: {type(exc).__name__}")
            return
        try:
            upstream.sendall(payload)
            _relay(self.connection, upstream)
        finally:
            try:
                upstream.close()
            except Exception:
                pass


class _ThreadedProxyServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


class SSRFEgressProxy:
    """Managed localhost SSRF-filtering proxy for isolated browser contexts."""

    def __init__(self, allow_localhost: bool = False):
        self.allow_localhost = allow_localhost
        self._server: Optional[_ThreadedProxyServer] = None
        self._thread: Optional[threading.Thread] = None
        self.port: int = 0

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}" if self.port else ""

    def start(self) -> str:
        if self._server is not None:
            return self.url
        srv = _ThreadedProxyServer(("127.0.0.1", 0), _SSRFProxyHandler)
        srv.allow_localhost = self.allow_localhost  # type: ignore[attr-defined]
        self.port = srv.server_address[1]
        self._server = srv
        th = threading.Thread(target=srv.serve_forever, daemon=True, name="riya-ssrf-proxy")
        th.start()
        self._thread = th
        return self.url

    def stop(self) -> None:
        if self._server is not None:
            try:
                self._server.shutdown()
                self._server.server_close()
            except Exception:
                pass
            self._server = None
            self.port = 0


_global_proxy_lock = threading.Lock()
_global_proxy: Optional[SSRFEgressProxy] = None


def get_ssrf_egress_proxy(allow_localhost: bool = False) -> SSRFEgressProxy:
    global _global_proxy
    with _global_proxy_lock:
        if _global_proxy is None or _global_proxy.allow_localhost != allow_localhost or _global_proxy._server is None:
            if _global_proxy is not None:
                _global_proxy.stop()
            _global_proxy = SSRFEgressProxy(allow_localhost=allow_localhost)
            _global_proxy.start()
        return _global_proxy
