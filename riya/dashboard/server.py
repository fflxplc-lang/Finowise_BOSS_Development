"""
dashboard/server.py — JARVIS Local HTTP Dashboard

Plain HTTP on port 8000 (no SSL warnings, no firewall issues).
Security at the application layer: AES-256-CBC with session-key-derived key.
CryptoJS is auto-downloaded once and served locally — no CDN needed after that.

Install deps:  pip install fastapi "uvicorn[standard]" cryptography
"""

import asyncio
import base64
import hashlib
import re
import secrets
import socket
import string
import time
from pathlib import Path

_DEPS_OK = False
try:
    from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request
    from fastapi.responses import HTMLResponse, JSONResponse, FileResponse
    from fastapi.staticfiles import StaticFiles
    import uvicorn
    _DEPS_OK = True
except ImportError:
    pass

# python-multipart is required for file uploads — optional dependency
_UPLOAD_OK = False
try:
    from fastapi import UploadFile, File as FastAPIFile
    _UPLOAD_OK = True
except Exception:
    pass

BASE_DIR    = Path(__file__).resolve().parent.parent
STATIC_DIR  = Path(__file__).parent / "static"
PORT        = 8000
MAX_UPLOAD_MB = 500


def _make_uploads_dir() -> Path:
    """Return (and create) the cross-platform uploads folder."""
    for candidate in [
        Path.home() / "Downloads" / "JARVIS Uploads",
        Path.home() / "Documents" / "JARVIS Uploads",
        BASE_DIR / "uploads",
    ]:
        try:
            candidate.mkdir(parents=True, exist_ok=True)
            return candidate
        except Exception:
            pass
    return BASE_DIR / "uploads"


UPLOADS_DIR = _make_uploads_dir()

def _get_gemini_key() -> str | None:
    try:
        import json as _json
        with open(BASE_DIR / "config" / "api_keys.json", "r", encoding="utf-8") as f:
            return _json.load(f).get("gemini_api_key")
    except Exception:
        return None

_KEY_CHARS = [c for c in (string.ascii_uppercase + string.digits)
              if c not in ('O', 'I', 'L', '0', '1')]

# ── AES-256-CBC ───────────────────────────────────────────────────────────────
_AES_SALT = b'JARVIS-DASHBOARD-v1'


def _derive_key(session_key: str) -> bytes:
    """SHA-256(sessionKey‖salt) → 32-byte AES-256 key (microseconds, no PBKDF2 needed)."""
    return hashlib.sha256(session_key.encode('utf-8') + _AES_SALT).digest()


def _decrypt_cbc(aes_key: bytes, enc_b64: str) -> str:
    """Decrypt base64(IV[16] ‖ ciphertext) with AES-256-CBC + PKCS7."""
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    from cryptography.hazmat.primitives import padding as sym_pad
    raw      = base64.b64decode(enc_b64)
    iv, ct   = raw[:16], raw[16:]
    dec      = Cipher(algorithms.AES(aes_key), modes.CBC(iv)).decryptor()
    padded   = dec.update(ct) + dec.finalize()
    unpadder = sym_pad.PKCS7(128).unpadder()
    return (unpadder.update(padded) + unpadder.finalize()).decode('utf-8')


# ── CryptoJS (auto-download once, served locally) ─────────────────────────────
_CRYPTOJS_CDN  = ("https://cdnjs.cloudflare.com/ajax/libs/"
                  "crypto-js/4.2.0/crypto-js.min.js")
_CRYPTOJS_FILE = STATIC_DIR / "crypto-js.min.js"


def _ensure_network_access(port: int) -> None:
    """Cross-platform, best-effort: open port in the OS firewall for LAN access.

    Runs in a background thread — never blocks uvicorn startup.

    Windows : writes a .bat file, runs it elevated via Windows ShellExecuteW
              (native UAC dialog, guaranteed to appear). One-time setup.
    macOS   : osascript admin dialog if the Application Firewall is on.
    Linux   : pkexec GUI → sudo -n → prints manual command as fallback.
    """
    import sys, subprocess, os, tempfile, threading

    # ── Windows ──────────────────────────────────────────────────────────────
    if sys.platform == "win32":
        import ctypes, time

        port_rule = f"JARVIS Dashboard Port {port}"
        prog_rule  = "JARVIS Dashboard Python"
        py_exe     = sys.executable

        def _netsh_rule_exists(name: str) -> bool:
            try:
                r = subprocess.run(
                    ["netsh", "advfirewall", "firewall", "show", "rule", f"name={name}"],
                    capture_output=True, text=True, timeout=5,
                )
                return r.returncode == 0 and "No rules match" not in r.stdout
            except Exception:
                return False

        def _network_is_public() -> bool:
            try:
                r = subprocess.run(
                    ["powershell", "-NoProfile", "-NonInteractive", "-Command",
                     "(Get-NetConnectionProfile | "
                     "Where-Object {$_.NetworkCategory -eq 'Public'} | "
                     "Measure-Object).Count"],
                    capture_output=True, text=True, timeout=6,
                )
                return r.stdout.strip() not in ("", "0")
            except Exception:
                return False

        need_port    = not _netsh_rule_exists(port_rule)
        need_prog    = not _netsh_rule_exists(prog_rule)
        need_private = _network_is_public()

        if not need_port and not need_prog and not need_private:
            return  # already fully configured

        # Build a .bat file — netsh + powershell, runs fast when elevated
        bat_lines = ["@echo off"]
        if need_private:
            bat_lines.append(
                'powershell -NoProfile -NonInteractive -Command "'
                'Get-NetConnectionProfile | '
                "Where-Object {$_.NetworkCategory -eq 'Public'} | "
                'Set-NetConnectionProfile -NetworkCategory Private"'
            )
        if need_port:
            bat_lines.append(
                f'netsh advfirewall firewall add rule '
                f'name="{port_rule}" protocol=TCP dir=in '
                f'localport={port} action=allow'
            )
        if need_prog:
            bat_lines.append(
                f'netsh advfirewall firewall add rule '
                f'name="{prog_rule}" dir=in action=allow '
                f'program="{py_exe}" enable=yes'
            )

        bat_body = "\r\n".join(bat_lines) + "\r\n"
        fd, bat_path = tempfile.mkstemp(suffix=".bat", prefix="jarvis_fw_")
        try:
            os.write(fd, bat_body.encode("mbcs"))   # Windows cmd.exe expects ANSI
            os.close(fd)
        except Exception:
            try:
                os.close(fd)
            except Exception:
                pass
            return

        # ── Try running directly (succeeds when already admin) ────────────────
        try:
            r = subprocess.run(
                [bat_path], capture_output=True, timeout=8, shell=True
            )
            if r.returncode == 0:
                print(f"[Dashboard] Firewall configured for port {port}.")
                try:
                    os.unlink(bat_path)
                except Exception:
                    pass
                return
        except Exception:
            pass

        # ── ShellExecuteW: native UAC elevation (most reliable on Windows) ────
        # ShellExecuteW with verb "runas" always shows the UAC dialog regardless
        # of UAC level settings. Non-blocking — uvicorn is already running.
        print("[Dashboard] One-time network setup required.")
        print("[Dashboard] >>> A Windows security dialog will appear — click 'Yes' <<<")
        try:
            ret = ctypes.windll.shell32.ShellExecuteW(
                None,       # hwnd  (no parent window)
                "runas",    # verb  (request elevation)
                bat_path,   # file  (our .bat)
                None,       # params
                None,       # working dir
                0,          # SW_HIDE (run without a visible cmd window)
            )
            if int(ret) > 32:
                # ShellExecuteW returns immediately; bat finishes in ~1 second.
                # Sleep briefly so the rules are in place before the first retry.
                time.sleep(2)
                print(f"[Dashboard] Network setup complete — port {port} is open.")
                print("[Dashboard] Refresh your phone browser to connect.")
            else:
                print("[Dashboard] Setup was not allowed.")
                print("[Dashboard] Phone connections may fail until JARVIS is run as Administrator.")
        except Exception as e:
            print(f"[Dashboard] Firewall setup error: {e}")
        finally:
            # Cleanup after the bat has had time to run
            def _cleanup(path: str) -> None:
                time.sleep(5)
                try:
                    os.unlink(path)
                except Exception:
                    pass
            threading.Thread(target=_cleanup, args=(bat_path,), daemon=True).start()
        return

    # ── macOS ─────────────────────────────────────────────────────────────────
    if sys.platform == "darwin":
        fw_ctl = "/usr/libexec/ApplicationFirewall/socketfilterfw"
        try:
            r = subprocess.run(
                [fw_ctl, "--getglobalstate"], capture_output=True, text=True, timeout=5,
            )
            if "disabled" in r.stdout.lower():
                return  # firewall off — nothing to do

            py = sys.executable
            listed = subprocess.run(
                [fw_ctl, "--listapps"], capture_output=True, text=True, timeout=5,
            )
            if py in listed.stdout:
                return  # already allowed

            print("[Dashboard] One-time network setup — enter your password in the macOS dialog.")
            subprocess.run(
                ["osascript", "-e",
                 f'do shell script "{fw_ctl} --add {py} && {fw_ctl} --unblockapp {py}"'
                 f' with administrator privileges'],
                timeout=60,
            )
        except Exception:
            pass  # macOS firewall is off by default — silent failure is fine
        return

    # ── Linux ─────────────────────────────────────────────────────────────────
    def _privileged(cmd: list[str]) -> bool:
        for prefix in (["pkexec"], ["sudo", "-n"]):
            try:
                r = subprocess.run(prefix + cmd, capture_output=True, timeout=30)
                if r.returncode == 0:
                    return True
            except Exception:
                pass
        return False

    try:  # ufw
        r = subprocess.run(["ufw", "status"], capture_output=True, text=True, timeout=5)
        if "active" in r.stdout.lower():
            if _privileged(["ufw", "allow", f"{port}/tcp"]):
                print(f"[Dashboard] ufw: port {port} allowed.")
            else:
                print(f"[Dashboard] Run manually:  sudo ufw allow {port}/tcp")
            return
    except FileNotFoundError:
        pass

    try:  # firewalld
        r = subprocess.run(
            ["firewall-cmd", "--state"], capture_output=True, text=True, timeout=5,
        )
        if "running" in r.stdout.lower():
            ok = (_privileged(["firewall-cmd", "--add-port", f"{port}/tcp", "--permanent"])
                  and _privileged(["firewall-cmd", "--reload"]))
            if ok:
                print(f"[Dashboard] firewalld: port {port} allowed.")
            else:
                print(f"[Dashboard] Run manually:  sudo firewall-cmd --add-port={port}/tcp --permanent && sudo firewall-cmd --reload")
            return
    except FileNotFoundError:
        pass

    try:  # iptables (not persistent but works until reboot)
        r = subprocess.run(["iptables", "-L", "INPUT", "-n"], capture_output=True, timeout=5)
        if r.returncode == 0:
            if _privileged(["iptables", "-A", "INPUT", "-p", "tcp", "--dport", str(port), "-j", "ACCEPT"]):
                print(f"[Dashboard] iptables: port {port} opened.")
            else:
                print(f"[Dashboard] Run manually:  sudo iptables -A INPUT -p tcp --dport {port} -j ACCEPT")
    except FileNotFoundError:
        pass  # no iptables means firewall is probably off — nothing to do


def _ensure_crypto_js() -> None:
    if _CRYPTOJS_FILE.exists():
        return
    try:
        import urllib.request
        print("[Dashboard] Downloading CryptoJS (one-time setup)…")
        urllib.request.urlretrieve(_CRYPTOJS_CDN, str(_CRYPTOJS_FILE))
        print("[Dashboard] CryptoJS cached — will serve locally from now on.")
    except Exception as e:
        print(f"[Dashboard] CryptoJS download failed: {e}")
        print(f"[Dashboard] Encryption will fall back to CDN load on client.")


# Download CryptoJS only when explicitly requested (no unverified network call at import time).


# ── helpers ───────────────────────────────────────────────────────────────────

def _local_ip() -> str:
    """Return the best LAN-facing IPv4 address, no internet required."""
    # Method 1: route trick (fast, works when internet is available)
    for probe in ("8.8.8.8", "1.1.1.1", "192.168.1.1"):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.settimeout(0.5)
            s.connect((probe, 80))
            ip = s.getsockname()[0]
            s.close()
            if not ip.startswith("127."):
                return ip
        except Exception:
            pass

    # Method 2: hostname resolution (works offline on most systems)
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if not ip.startswith("127."):
            return ip
    except Exception:
        pass

    # Method 3: enumerate all interfaces (fully offline, no external deps)
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and not ip.startswith("169.254."):
                return ip
    except Exception:
        pass

    return "127.0.0.1"


def _ensure_certs() -> bool:
    """
    Make sure config/certs holds a TLS key pair, generating a self-signed one the
    first time the dashboard runs.

    The pair is deliberately NOT shipped in the repository. A private key that
    every user downloads is the same as having no private key at all: anyone can
    present a certificate that matches it. Generating locally gives each install
    its own key, costs about a second, and happens exactly once.

    Returns True when a usable pair exists afterwards; False leaves the caller on
    plain HTTP, which still works — the QR code simply encodes http:// instead.
    """
    certs = BASE_DIR / "config" / "certs"
    key_p = certs / "jarvis.key"
    crt_p = certs / "jarvis.crt"
    if key_p.exists() and crt_p.exists():
        return True

    try:
        import datetime
        import ipaddress
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
    except ImportError:
        print("[Dashboard] cryptography not installed — serving over plain HTTP.")
        print("[Dashboard] For HTTPS run:  pip install cryptography")
        return False

    try:
        certs.mkdir(parents=True, exist_ok=True)
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

        who = x509.Name([
            x509.NameAttribute(NameOID.COMMON_NAME, "JARVIS Dashboard"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "JARVIS"),
        ])

        # The SAN has to cover every address the phone might use: the LAN IP the
        # QR code encodes, plus localhost when testing on the machine itself.
        alt = [x509.DNSName("localhost"),
               x509.IPAddress(ipaddress.IPv4Address("127.0.0.1"))]
        try:
            lan = _local_ip()
            if not lan.startswith("127."):
                alt.append(x509.IPAddress(ipaddress.IPv4Address(lan)))
        except Exception:
            pass          # no LAN address resolvable — localhost entries still work

        # Timezone-aware UTC: datetime.utcnow() is deprecated from Python 3.12 on,
        # and the builder normalises aware values to UTC itself.
        now = datetime.datetime.now(datetime.timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(who)
            .issuer_name(who)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=3650))
            .add_extension(x509.SubjectAlternativeName(alt), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .sign(key, hashes.SHA256())
        )

        key_p.write_bytes(key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        ))
        crt_p.write_bytes(cert.public_bytes(serialization.Encoding.PEM))

        try:
            import os as _os
            _os.chmod(key_p, 0o600)   # best effort — largely a no-op on Windows
        except Exception:
            pass

        print(f"[Dashboard] Generated a self-signed certificate for this machine: {certs}")
        return True
    except Exception as e:
        print(f"[Dashboard] Certificate generation failed ({e}) — serving over plain HTTP.")
        return False



def _get_dashboard_config() -> dict:
    """Read dashboard configuration from config/api_keys.json or return defaults."""
    cfg = {
        "mode": "local",       # "local" (127.0.0.1, HTTP) or "lan" (dynamic IP, HTTPS)
        "host": "127.0.0.1",
        "port": PORT,
        "use_ssl": False,
        "auto_open_chrome": True
    }
    try:
        import json as _json
        cfg_file = BASE_DIR / "config" / "api_keys.json"
        if cfg_file.exists():
            with open(cfg_file, "r", encoding="utf-8") as f:
                data = _json.load(f)
                if "dashboard_mode" in data:
                    cfg["mode"] = str(data["dashboard_mode"]).lower()
                if "dashboard_host" in data:
                    cfg["host"] = str(data["dashboard_host"])
                if "dashboard_port" in data:
                    cfg["port"] = int(data["dashboard_port"])
                if "dashboard_ssl" in data:
                    cfg["use_ssl"] = bool(data["dashboard_ssl"])
                if "dashboard_auto_open" in data:
                    cfg["auto_open_chrome"] = bool(data["dashboard_auto_open"])
    except Exception:
        pass
    return cfg


def _open_chrome(url: str) -> bool:
    """
    Open the given URL in Google Chrome on Windows or the default browser.
    Ensures GUI browser is launched without CREATE_NO_WINDOW suppression.
    """
    import os
    import shutil
    import subprocess
    import webbrowser
    import platform

    system = platform.system()
    if system == "Windows":
        chrome_candidates = [
            Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / r"Google\Chrome\Application\chrome.exe",
            Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / r"Google\Chrome\Application\chrome.exe",
            Path(os.environ.get("LOCALAPPDATA", "")) / r"Google\Chrome\Application\chrome.exe",
        ]
        which_chrome = shutil.which("chrome") or shutil.which("google-chrome")
        if which_chrome:
            chrome_candidates.insert(0, Path(which_chrome))

        for cand in chrome_candidates:
            if cand and cand.is_file():
                try:
                    popen_fn = getattr(subprocess, "_OrigPopen", subprocess.Popen)
                    popen_fn([str(cand), url], creationflags=0)
                    print(f"[Dashboard] Launched Chrome browser: {cand} -> {url}")
                    return True
                except Exception as e:
                    print(f"[Dashboard] Direct Chrome launch attempt failed ({e}), falling back...")
                    break

        try:
            os.startfile(url)
            print(f"[Dashboard] Opened {url} via Windows Shell (os.startfile)")
            return True
        except Exception:
            pass

    try:
        browser = webbrowser.get('chrome')
        if browser.open(url):
            print(f"[Dashboard] Opened {url} via webbrowser Chrome controller")
            return True
    except Exception:
        pass

    try:
        webbrowser.open(url)
        print(f"[Dashboard] Opened {url} via default browser")
        return True
    except Exception as e:
        print(f"[Dashboard] Browser launch failed ({e}). Please navigate to {url} manually.")
        return False


async def _wait_and_open_browser(url: str, host: str, port: int, max_wait: float = 6.0) -> None:
    """Poll the dashboard port until ready, then open Chrome."""
    start_time = time.time()
    while time.time() - start_time < max_wait:
        await asyncio.sleep(0.25)
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(0.4)
            res = s.connect_ex((host, port))
            s.close()
            if res == 0:
                print(f"[Dashboard] Server listening on {host}:{port}. Opening dashboard in Chrome...")
                await asyncio.sleep(0.3)
                _open_chrome(url)
                return
        except Exception:
            pass
    print(f"[Dashboard] Ready check timed out, attempting to open {url}...")
    _open_chrome(url)


def _read(name: str) -> str:
    return (STATIC_DIR / name).read_text(encoding="utf-8")


# ── DashboardServer ───────────────────────────────────────────────────────────

class DashboardServer:

    def __init__(self, mode: str | None = None, host: str | None = None, port: int | None = None):
        self._cfg                         = _get_dashboard_config()
        self._mode                        = (mode or self._cfg.get("mode") or "local").lower()
        self._port                        = port or self._cfg.get("port") or PORT

        if self._mode == "local":
            self._host = "127.0.0.1"
            self._ip   = "127.0.0.1"
        else:
            self._host = host or self._cfg.get("host") or "0.0.0.0"
            self._ip   = _local_ip()

        self._tokens: set[str]            = set()
        self._token_keys: dict[str, str]  = {}   # auth_token → session_key
        self._aes_cache:  dict[str, bytes]= {}   # session_key → AES bytes
        self._clients: set[WebSocket]     = set()
        self._history: list[dict]         = []
        self._command_queue               = asyncio.Queue()
        self._wake_callback               = None
        self._connect_callback            = None
        self._pending_keys: dict[str, float] = {}
        self._device_sessions: dict[str, dict] = {}  # device_token → {session_key}
        self._phone_audio_queue: asyncio.Queue = asyncio.Queue(maxsize=200)
        self._uploads_dir                 = UPLOADS_DIR
        self._login_html                  = _read("login.html")
        self._app_html                    = _read("app.html")
        self.app                          = self._build_app()
        # Pre-warm persistent indian-market-mcp stdio server in background so first live quote
        # does not pay subprocess boot + handshake latency inside a user chat turn.
        import os as _os
        import threading as _threading
        if (
            _os.environ.get("RIYA_PREWARM_MCP", "1").strip().lower() not in ("0", "false", "no")
            and not _os.environ.get("PYTEST_CURRENT_TEST")
        ):
            def _prewarm_market_mcp() -> None:
                try:
                    import time as _t
                    t0 = _t.perf_counter()
                    from core.mcp_client import get_indian_market_mcp_client
                    ok = get_indian_market_mcp_client().connect(timeout_s=90.0)
                    print(f"[MCP Prewarm] indian-market-mcp connected={ok} in {_t.perf_counter()-t0:.2f}s", flush=True)
                except Exception as _exc:
                    print(f"[MCP Prewarm] indian-market-mcp failed: {_exc}", flush=True)
            _threading.Thread(target=_prewarm_market_mcp, name="mcp-prewarm-market", daemon=True).start()

    # ── one-time key management ───────────────────────────────────────────

    def new_key(self, expiry_secs: int = 600) -> str:
        now = time.time()
        self._pending_keys = {k: v for k, v in self._pending_keys.items() if v > now}
        key = ''.join(secrets.choice(_KEY_CHARS) for _ in range(6))
        self._pending_keys[key] = now + expiry_secs
        return key

    def _ssl_enabled(self) -> bool:
        if self._mode == "local":
            return False
        if not self._cfg.get("use_ssl", False):
            return False
        certs = BASE_DIR / "config" / "certs"
        return (certs / "jarvis.key").exists() and (certs / "jarvis.crt").exists()

    def get_url(self) -> str:
        proto = "https" if self._ssl_enabled() else "http"
        return f"{proto}://{self._ip}:{self._port}"

    def get_manual_url(self) -> str:
        """URL for manual browser entry."""
        if self._ssl_enabled():
            return f"{self._ip}:{self._port + 1}"
        return f"{self._ip}:{self._port}"

    def _aes_key(self, session_key: str) -> bytes:
        if session_key not in self._aes_cache:
            self._aes_cache[session_key] = _derive_key(session_key)
        return self._aes_cache[session_key]

    def _decrypt(self, token: str, enc_b64: str) -> str | None:
        sk = self._token_keys.get(token)
        if not sk:
            return None
        try:
            return _decrypt_cbc(self._aes_key(sk), enc_b64)
        except Exception:
            return None

    # ── callbacks ────────────────────────────────────────────────────────

    def set_wake_callback(self, fn) -> None:
        self._wake_callback = fn

    def set_connect_callback(self, fn) -> None:
        self._connect_callback = fn

    # ── broadcast ────────────────────────────────────────────────────────

    async def broadcast(self, msg: dict) -> None:
        self._history.append(msg)
        if len(self._history) > 300:
            self._history = self._history[-300:]
        dead: set[WebSocket] = set()
        for ws in list(self._clients):
            try:
                await ws.send_json(msg)
            except Exception:
                dead.add(ws)
        self._clients -= dead

    # ── FastAPI app ───────────────────────────────────────────────────────

    def _build_app(self) -> "FastAPI":
        app = FastAPI(docs_url=None, redoc_url=None)

        import os as _os
        from fastapi.middleware.cors import CORSMiddleware
        raw_origins = _os.environ.get(
            "RIYA_ALLOWED_ORIGINS",
            "http://127.0.0.1:8000,http://localhost:8000,http://localhost:3000,http://127.0.0.1:3000",
        )
        allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip() and o.strip() != "*"]
        app.add_middleware(
            CORSMiddleware,
            allow_origins=allowed_origins,
            allow_credentials=bool(allowed_origins),
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type", "X-CSRF-Token", "X-Security-Token"],
        )

        @app.middleware("http")
        async def add_security_headers(req: Request, call_next):
            resp = await call_next(req)
            resp.headers.setdefault("X-Content-Type-Options", "nosniff")
            resp.headers.setdefault("X-Frame-Options", "DENY")
            resp.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
            resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(self), geolocation=()")
            proto = req.headers.get("x-forwarded-proto", req.url.scheme).split(",")[0].strip().lower()
            if proto == "https":
                resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
            return resp

        def _is_local_client(req: Request | None) -> bool:
            if not req or not req.client:
                return False
            return req.client.host in ("127.0.0.1", "localhost", "::1")

        def _allow_local_auto_login() -> bool:
            return _os.environ.get("RIYA_ALLOW_LOCAL_AUTO_LOGIN", "false").strip().lower() in ("1", "true", "yes")

        def _validate_admin_session(tok: str) -> dict | None:
            if not tok:
                return None
            try:
                from security.admin_auth import get_admin_auth_service
                return get_admin_auth_service().validate_session(tok)
            except Exception:
                return None

        def _is_valid_admin_token(tok: str) -> bool:
            sess = _validate_admin_session(tok)
            return bool(sess and sess.get("role") == "Admin")

        def _auth(req: Request) -> bool:
            tok = req.headers.get("authorization", "").removeprefix("Bearer ").strip()
            return bool(tok) and (tok in self._tokens or _is_valid_admin_token(tok))

        # serve CryptoJS from local cache, fallback to CDN redirect
        @app.get("/static/crypto.js")
        async def serve_crypto():
            if _CRYPTOJS_FILE.exists():
                return FileResponse(str(_CRYPTOJS_FILE),
                                    media_type="application/javascript")
            from fastapi.responses import RedirectResponse
            return RedirectResponse(_CRYPTOJS_CDN)

        @app.get("/login", response_class=HTMLResponse)
        async def login_page(req: Request):
            if _is_local_client(req) and _allow_local_auto_login():
                key = self.new_key(expiry_secs=86400)
                tok = secrets.token_urlsafe(32)
                dev_tok = secrets.token_urlsafe(32)
                self._tokens.add(tok)
                self._token_keys[tok] = key
                self._aes_key(key)
                self._device_sessions[dev_tok] = {"session_key": key}
                return HTMLResponse(f"""<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>RIYA // JARVIS</title>
<style>body{{background:#020409;color:#00f0ff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}}</style>
</head><body>
<script>
  sessionStorage.setItem('jarvis_token', '{tok}');
  sessionStorage.setItem('jarvis_key', '{key}');
  localStorage.setItem('jarvis_device_token', '{dev_tok}');
  location.replace('/');
</script>
<p>Authenticating local session...</p>
</body></html>""")
            return HTMLResponse(self._login_html)

        dist_dir = BASE_DIR / "dist"
        dist_index = dist_dir / "index.html"
        dist_assets = dist_dir / "assets"
        if dist_assets.is_dir():
            app.mount("/assets", StaticFiles(directory=str(dist_assets)), name="dashboard_assets")

        @app.get("/", response_class=HTMLResponse)
        async def index(req: Request):
            if dist_index.is_file():
                return FileResponse(str(dist_index), media_type="text/html")

            html = (self._app_html
                    .replace("__IP__", self._ip)
                    .replace("__PORT__", str(self._port)))
            return HTMLResponse(html)

        @app.get("/legacy", response_class=HTMLResponse)
        async def legacy_index(req: Request):
            html = (self._app_html
                    .replace("__IP__", self._ip)
                    .replace("__PORT__", str(self._port)))
            return HTMLResponse(html)

        @app.post("/login")
        async def login(req: Request):
            body    = await req.json()
            entered = str(body.get("pin", "")).strip().upper()
            now     = time.time()
            if entered in self._pending_keys and self._pending_keys[entered] > now:
                del self._pending_keys[entered]          # one-time use
                tok = secrets.token_urlsafe(32)
                self._tokens.add(tok)
                self._token_keys[tok] = entered
                self._aes_key(entered)                   # pre-derive & cache
                if self._connect_callback:
                    self._connect_callback()
                asyncio.create_task(self.broadcast(
                    {"type": "sys", "text": "Remote connection established."}
                ))
                return JSONResponse({"ok": True, "token": tok})
            elif _is_local_client(req) and _allow_local_auto_login():
                key = entered if entered else self.new_key(expiry_secs=86400)
                tok = secrets.token_urlsafe(32)
                self._tokens.add(tok)
                self._token_keys[tok] = key
                self._aes_key(key)
                if self._connect_callback:
                    self._connect_callback()
                return JSONResponse({"ok": True, "token": tok})
            return JSONResponse({"ok": False, "error": "Invalid or expired key"},
                                status_code=401)

        @app.get("/auto-login")
        async def auto_login(key: str = ""):
            """QR code target — validates one-time key, creates session, redirects phone."""
            now = time.time()
            if not key or key not in self._pending_keys or self._pending_keys[key] <= now:
                return HTMLResponse("""<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width">
<style>
  body{background:#07090f;color:#dde3ed;font-family:sans-serif;
       display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center}
  h2{color:#f87171;margin-bottom:12px}p{color:#5e6a7e;font-size:14px}
</style></head>
<body><div><h2>Link Expired</h2>
<p>Press <strong style="color:#dde3ed">Remote Control</strong> in JARVIS to get a new QR code.</p>
</div></body></html>""")

            del self._pending_keys[key]
            tok     = secrets.token_urlsafe(32)
            dev_tok = secrets.token_urlsafe(32)
            self._tokens.add(tok)
            self._token_keys[tok] = key
            self._aes_key(key)
            self._device_sessions[dev_tok] = {"session_key": key}

            if self._connect_callback:
                self._connect_callback()
            asyncio.create_task(self.broadcast(
                {"type": "sys", "text": "Remote connection established via QR code."}
            ))

            return HTMLResponse(f"""<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width">
<style>
  body{{background:#07090f;color:#dde3ed;font-family:sans-serif;
       display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center}}
  p{{color:#5e6a7e;font-size:14px}}
</style></head>
<body>
<script>
  sessionStorage.setItem('jarvis_token','{tok}');
  sessionStorage.setItem('jarvis_key','{key}');
  localStorage.setItem('jarvis_device_token','{dev_tok}');
  setTimeout(function(){{location.replace('/')}},400);
</script>
<p>Connecting to JARVIS…</p>
</body></html>""")

        @app.post("/api/device-login")
        async def device_login_ep(req: Request):
            """Return a fresh auth token for a previously paired device token."""
            try:
                body = await req.json()
            except Exception:
                return JSONResponse({"ok": False}, status_code=400)
            dev_tok = (body.get("device_token") or "").strip()
            if not dev_tok or dev_tok not in self._device_sessions:
                return JSONResponse({"ok": False}, status_code=401)
            session_key = self._device_sessions[dev_tok]["session_key"]
            tok = secrets.token_urlsafe(32)
            self._tokens.add(tok)
            self._token_keys[tok] = session_key
            self._aes_key(session_key)
            if self._connect_callback:
                self._connect_callback()
            asyncio.create_task(self.broadcast(
                {"type": "sys", "text": "Known device reconnected automatically."}
            ))
            return JSONResponse({"ok": True, "token": tok, "key": session_key})

        @app.post("/api/revoke-devices")
        async def revoke_devices(req: Request):
            """Invalidate all persistent device tokens (Admin only)."""
            tok = req.headers.get("authorization", "").removeprefix("Bearer ").strip()
            if not _is_valid_admin_token(tok):
                return JSONResponse({"error": "Forbidden: Admin privileges required"}, status_code=403 if tok in self._tokens else 401)
            count = len(self._device_sessions)
            self._device_sessions.clear()
            return JSONResponse({"ok": True, "revoked": count})

        @app.post("/api/command")
        async def command(req: Request):
            if not _auth(req):
                return JSONResponse({"error": "Unauthorized"}, status_code=401)
            body  = await req.json()
            token = req.headers.get("authorization", "").removeprefix("Bearer ").strip()
            enc   = body.get("enc", "")
            if enc:
                text = self._decrypt(token, enc)
                if text is None:
                    return JSONResponse({"error": "Decryption failed"}, status_code=400)
            else:
                text = (body.get("text") or "").strip()
            if text:
                await self._command_queue.put(text)
                if self._wake_callback:
                    self._wake_callback()
            return JSONResponse({"ok": True})

        @app.post("/api/wake")
        async def wake_ep(req: Request):
            if not _auth(req):
                return JSONResponse({"error": "Unauthorized"}, status_code=401)
            if self._wake_callback:
                self._wake_callback()
            return JSONResponse({"ok": True})

        # ── RIYA Advanced Email & Admin Security Subsystem ──────────────────
        @app.get("/security", response_class=HTMLResponse)
        async def security_page(req: Request):
            sec_html = STATIC_DIR / "security_dashboard.html"
            if sec_html.exists():
                return HTMLResponse(sec_html.read_text(encoding="utf-8"))
            return HTMLResponse("<h3>Security Dashboard Not Found</h3>", status_code=404)

        try:
            import sys, importlib.util
            if str(BASE_DIR) not in sys.path:
                sys.path.insert(0, str(BASE_DIR))
            sec_init = BASE_DIR / "security" / "__init__.py"
            if "security" not in sys.modules and sec_init.exists():
                spec = importlib.util.spec_from_file_location("security", str(sec_init), submodule_search_locations=[str(BASE_DIR / "security")])
                if spec and spec.loader:
                    mod = importlib.util.module_from_spec(spec)
                    sys.modules["security"] = mod
                    spec.loader.exec_module(mod)

            import os as _os_guard
            from security.notifications import get_notification_service
            from security.routes import router as security_router
            from dashboard.integration.api_router import router as v1_router
            from dashboard.integration.session_adapter import get_integration_adapter

            app.include_router(security_router)
            app.include_router(v1_router)
            # Guardian: tool health check now and every RIYA_GUARDIAN_INTERVAL_S (never under pytest)
            if not _os_guard.environ.get("PYTEST_CURRENT_TEST"):
                try:
                    from core.guardian import start as _guardian_start
                    _guardian_start()
                except Exception as _gexc:
                    print(f"[Guardian] could not start: {_gexc}", flush=True)

            def _security_ws_broadcast(payload):
                try:
                    loop = asyncio.get_running_loop()
                    loop.create_task(self.broadcast(payload))
                except RuntimeError:
                    pass
                try:
                    owner_uid = payload.get("owner_user_id") if isinstance(payload, dict) else None
                    get_integration_adapter().event_bus.emit(
                        "security.notification",
                        payload=payload,
                        owner_user_id=owner_uid,
                    )
                except Exception:
                    pass
            get_notification_service().set_broadcaster(_security_ws_broadcast)
        except Exception as _sec_err:
            raise RuntimeError(f"Failed to mount required security/v1 routers: {_sec_err}") from _sec_err

        # ── Phone mic real-time audio → Gemini Live ──────────────────────────

        @app.websocket("/ws/phone-audio")
        async def phone_audio_ws(websocket: WebSocket, token: str = ""):
            tok = token.strip()
            if not tok or (tok not in self._tokens and not _is_valid_admin_token(tok)):
                await websocket.close(code=4001)
                return
            await websocket.accept()
            asyncio.create_task(self.broadcast(
                {"type": "sys", "text": "Phone microphone live."}
            ))
            try:
                while True:
                    data = await websocket.receive_bytes()
                    try:
                        self._phone_audio_queue.put_nowait(
                            {"data": data, "mime_type": "audio/pcm"}
                        )
                    except asyncio.QueueFull:
                        pass  # drop frame rather than block
            except WebSocketDisconnect:
                pass
            finally:
                asyncio.create_task(self.broadcast(
                    {"type": "sys", "text": "Phone microphone stopped."}
                ))

        # ── File sharing ──────────────────────────────────────────────────────

        def _safe_filename(raw: str) -> str:
            name = Path(raw).name                          # strip path components
            name = re.sub(r'[<>:"/\|?*\x00-]', '_', name).strip(". ")
            return name or "upload"

        if _UPLOAD_OK:
            @app.post("/api/upload")
            async def upload_file(req: Request, file: UploadFile = FastAPIFile(...)):
                if not _auth(req):
                    return JSONResponse({"error": "Unauthorized"}, status_code=401)
                raw_name = file.filename or "upload"
                safe_name = _safe_filename(raw_name)
                dest = self._uploads_dir / safe_name
                # Avoid clobbering existing files: append _1, _2, etc.
                base, ext = dest.stem, dest.suffix
                counter = 1
                while dest.exists():
                    safe_name = f"{base}_{counter}{ext}"
                    dest = self._uploads_dir / safe_name
                    counter += 1

                size = 0
                max_bytes = MAX_UPLOAD_MB * 1024 * 1024
                try:
                    with open(dest, "wb") as fout:
                        while True:
                            chunk = await file.read(65536)
                            if not chunk:
                                break
                            size += len(chunk)
                            if size > max_bytes:
                                fout.close()
                                dest.unlink(missing_ok=True)
                                return JSONResponse(
                                    {"error": f"File exceeds {MAX_UPLOAD_MB} MB limit."},
                                    status_code=413,
                                )
                            fout.write(chunk)
                except Exception as e:
                    dest.unlink(missing_ok=True)
                    return JSONResponse({"error": f"Upload failed: {e}"}, status_code=500)

                asyncio.create_task(self.broadcast({
                    "type": "file_uploaded",
                    "name": safe_name,
                    "size": size,
                    "url": f"/uploads/{safe_name}",
                }))
                return JSONResponse({"ok": True, "name": safe_name, "size": size})

        @app.get("/api/files")
        async def list_files(req: Request):
            if not _auth(req):
                return JSONResponse({"error": "Unauthorized"}, status_code=401)
            files = []
            try:
                for f in sorted(
                    (p for p in self._uploads_dir.iterdir() if p.is_file()),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                ):
                    files.append({"name": f.name, "size": f.stat().st_size})
            except Exception:
                pass
            return JSONResponse({"files": files})

        @app.get("/uploads/{filename}")
        async def download_file(filename: str, token: str = "", req: Request = None):
            tok = token.strip() or (req.headers.get("authorization", "").removeprefix("Bearer ").strip() if req else "")
            if not tok or (tok not in self._tokens and not _is_valid_admin_token(tok)):
                return JSONResponse({"error": "Unauthorized"}, status_code=401)
            safe = Path(filename).name
            if not safe or safe in (".", "..") or ":" in safe:
                return JSONResponse({"error": "Invalid filename"}, status_code=400)
            root = self._uploads_dir.resolve()
            path = (root / safe).resolve()
            try:
                path.relative_to(root)
            except ValueError:
                return JSONResponse({"error": "Forbidden"}, status_code=403)
            if not path.exists() or not path.is_file():
                return JSONResponse({"error": "Not found"}, status_code=404)
            return FileResponse(str(path), filename=safe)

        @app.websocket("/ws")
        async def ws_ep(websocket: WebSocket, token: str = ""):
            tok = token.strip() or websocket.cookies.get("security_token", "").strip()
            if not tok or (tok not in self._tokens and not _is_valid_admin_token(tok)):
                await websocket.close(code=4001)
                return
            await websocket.accept()
            self._clients.add(websocket)
            try:
                while True:
                    data = await websocket.receive_json()
                    if data.get("type") == "command":
                        enc = data.get("enc", "")
                        t = self._decrypt(tok, enc) if enc else (data.get("text") or "").strip()
                        if t:
                            await self._command_queue.put(t)
                            if self._wake_callback:
                                self._wake_callback()
            except WebSocketDisconnect:
                pass
            finally:
                self._clients.discard(websocket)

        return app

    # ── serve ─────────────────────────────────────────────────────────────

    async def _serve_alias(self) -> None:
        """Second HTTPS server on PORT+1 sharing the same app and in-memory state."""
        ssl_key  = BASE_DIR / "config" / "certs" / "jarvis.key"
        ssl_cert = BASE_DIR / "config" / "certs" / "jarvis.crt"
        asyncio.get_event_loop().run_in_executor(None, _ensure_network_access, self._port + 1)
        cfg = uvicorn.Config(
            self.app, host="0.0.0.0", port=self._port + 1, log_level="warning",
            ssl_keyfile=str(ssl_key), ssl_certfile=str(ssl_cert),
        )
        print(f"[Dashboard] Manual entry:  {self._ip}:{self._port + 1}  (type in browser, accept cert once)")
        await uvicorn.Server(cfg).serve()

    async def serve(self, auto_open_browser: bool | None = None) -> None:
        self._loop = asyncio.get_event_loop()
        if not _DEPS_OK:
            print("[Dashboard] fastapi/uvicorn not installed — dashboard disabled.")
            print("[Dashboard] Run:  pip install fastapi 'uvicorn[standard]' cryptography")
            return

        use_ssl = self._ssl_enabled()
        bind_host = self._host

        # Firewall setup and certs only if remote LAN mode active
        if self._mode != "local":
            asyncio.get_event_loop().run_in_executor(None, _ensure_network_access, self._port)
            if self._cfg.get("use_ssl", False):
                _ensure_certs()
                use_ssl = self._ssl_enabled()
                if use_ssl:
                    asyncio.create_task(self._serve_alias())

        ssl_key  = BASE_DIR / "config" / "certs" / "jarvis.key"
        ssl_cert = BASE_DIR / "config" / "certs" / "jarvis.crt"

        cfg = uvicorn.Config(
            self.app, host=bind_host, port=self._port, log_level="warning",
            **({"ssl_keyfile": str(ssl_key), "ssl_certfile": str(ssl_cert)} if use_ssl else {}),
        )

        should_open = self._cfg.get("auto_open_chrome", True) if auto_open_browser is None else auto_open_browser
        url = self.get_url()
        print(f"[Dashboard] ========================================================")
        print(f"[Dashboard] RIYA // JARVIS AI COMMAND CENTER ONLINE")
        print(f"[Dashboard] URL:  {url}")
        if self._mode == "local":
            print(f"[Dashboard] Mode: Local Unified Server (Plain HTTP on {self._host}:{self._port})")
            if should_open:
                asyncio.create_task(_wait_and_open_browser(url, self._host, self._port))
        else:
            print(f"[Dashboard] Mode: Remote LAN ({self._ip}:{self._port})")
            print(f"[Dashboard] Press 'Remote Control' in JARVIS UI to get the QR code.")
        print(f"[Dashboard] ========================================================")

        await uvicorn.Server(cfg).serve()


def serve_standalone(host: str = "127.0.0.1", port: int = 8000, auto_open: bool = False) -> None:
    """Start the unified FastAPI + React Dashboard server without PyQt6/Gemini Live audio."""
    srv = DashboardServer(mode="local", host=host, port=port)
    asyncio.run(srv.serve(auto_open_browser=auto_open))


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="RIYA Unified Web Dashboard & API Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--open", action="store_true", help="Open browser automatically")
    args = parser.parse_args()
    serve_standalone(host=args.host, port=args.port, auto_open=args.open)
