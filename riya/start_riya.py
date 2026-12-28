"""
start_riya.py — Unified Launcher for RIYA (Backend + Dashboard in One Project).

Modes:
  python start_riya.py            -> Start unified FastAPI + built React Dashboard on http://127.0.0.1:8000
  python start_riya.py --open     -> Same, and open browser automatically
  python start_riya.py --dev      -> Run backend (:8000) + Vite dev server (:3000) together
  python start_riya.py --desktop  -> Run full desktop PyQt6 + Gemini Live runtime (main.py)
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

TOTP_PERIOD_SECONDS = 30

BASE_DIR = Path(__file__).resolve().parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))


def _is_loopback_host(host: str) -> bool:
    return (host or "").strip().lower() in ("127.0.0.1", "localhost", "::1")


def _is_port_open(host: str, port: int) -> bool:
    hosts = [host]
    if _is_loopback_host(host):
        for candidate in ("127.0.0.1", "::1"):
            if candidate not in hosts:
                hosts.append(candidate)
    for target in hosts:
        try:
            with socket.create_connection((target, port), timeout=0.6):
                return True
        except OSError:
            continue
    return False


def _get_dev_login_user() -> dict | None:
    """Fetch the primary local dashboard admin user row from the security DB."""
    from security.admin_auth import get_admin_auth_service
    from security.database import get_security_db

    auth = get_admin_auth_service()
    with auth.db.get_connection() if hasattr(auth, "db") else get_security_db().get_connection() as conn:
        row = conn.execute(
            "SELECT username, role, password_hash, salt, totp_secret, totp_enabled, backup_codes_json "
            "FROM admin_users ORDER BY CASE WHEN LOWER(username) = 'boss' THEN 0 ELSE 1 END, id ASC LIMIT 1"
        ).fetchone()
    return dict(row) if row else None


def _next_full_totp(
    secret: str,
    for_time: int | None = None,
    last_step: int | None = None,
) -> tuple[str, int, int]:
    """Return (totp_code, step, valid_seconds) valid for a full 30s window.

    Uses the current RFC 6238 step when aligned on a 30s boundary, or the upcoming
    step (accepted immediately via backend window=1 drift tolerance) otherwise so
    every printed code starts with a full 30s lifetime.
    """
    from security.admin_auth import get_totp_code

    now = int(time.time()) if for_time is None else int(for_time)
    current_step = now // TOTP_PERIOD_SECONDS
    step = current_step if (now % TOTP_PERIOD_SECONDS == 0) else current_step + 1
    if last_step is not None and step == last_step and step < current_step + 1:
        step = current_step + 1
    totp_code = get_totp_code(secret, for_time=step * TOTP_PERIOD_SECONDS)
    return totp_code, step, TOTP_PERIOD_SECONDS


def _build_dev_login_banner(dashboard_url: str = "http://localhost:3000/") -> tuple[str, int | None]:
    """Build the local development dashboard sign-in banner and return (banner, totp_step)."""
    from security.admin_auth import verify_password

    user = _get_dev_login_user()
    if not user:
        return "", None

    username = user["username"]
    is_default_pw = verify_password("BossSecure2026!", user["password_hash"], user["salt"])
    pw_display = "BossSecure2026!" if is_default_pw else "<custom password configured>"

    lines = [
        "=" * 64,
        f"[RIYA DEV LOGIN] Local Dashboard Credentials ({dashboard_url})",
        f"  Username / ID     : {username}",
        f"  Password          : {pw_display}",
    ]

    totp_step: int | None = None
    if user.get("totp_enabled"):
        secret = user.get("totp_secret") or ""
        if secret:
            totp_code, totp_step, valid_seconds = _next_full_totp(secret)
            lines.append(f"  2FA Code (TOTP)   : {totp_code} (valid {valid_seconds}s)")
            lines.append(f"  Authenticator Key : {secret}")
        try:
            backup_codes = json.loads(user.get("backup_codes_json") or "[]")
        except Exception:
            backup_codes = []
        if backup_codes:
            lines.append(
                f"  Backup Code       : {backup_codes[0]} "
                f"(single-use, {len(backup_codes)} remaining)"
            )
    else:
        lines.append("  2FA Status        : Disabled")

    lines.append("=" * 64)
    return "\n".join(lines), totp_step


def format_dev_login_banner(dashboard_url: str = "http://localhost:3000/") -> str:
    """Build the local development dashboard sign-in banner (ID, password, 2FA TOTP, backup code)."""
    banner, _ = _build_dev_login_banner(dashboard_url=dashboard_url)
    return banner


def _print_dev_login_banner(dashboard_url: str = "http://localhost:3000/", show: bool = False) -> int | None:
    if not show and os.environ.get("RIYA_SHOW_DEV_LOGIN", "").strip().lower() not in ("1", "true", "yes"):
        print(
            f"[RIYA] Dashboard ready at {dashboard_url} "
            f"(pass --show-dev-login or set RIYA_SHOW_DEV_LOGIN=true to print local credentials).",
            flush=True,
        )
        return None
    try:
        banner, totp_step = _build_dev_login_banner(dashboard_url=dashboard_url)
        if banner:
            print("\n" + banner + "\n", flush=True)
        return totp_step
    except Exception as exc:
        print(f"[RIYA] Could not read dev login banner: {exc}", flush=True)
        return None


def _print_totp_refresh_loop(
    stop_event: threading.Event,
    initial_step: int | None = None,
    interval_seconds: float = TOTP_PERIOD_SECONDS,
) -> None:
    """Continuously print a fresh 30s TOTP code whenever the previous one expires."""
    last_step = initial_step
    next_tick = time.monotonic() + interval_seconds
    while True:
        wait_for = max(0.0, next_tick - time.monotonic())
        if stop_event.wait(wait_for):
            break
        next_tick += interval_seconds
        now_mono = time.monotonic()
        if next_tick < now_mono:
            next_tick = now_mono + interval_seconds
        try:
            user = _get_dev_login_user()
            if not user or not user.get("totp_enabled") or not user.get("totp_secret"):
                continue
            totp_code, last_step, valid_seconds = _next_full_totp(
                user["totp_secret"], last_step=last_step
            )
            timestamp = time.strftime("%H:%M:%S")
            print(
                f"[RIYA DEV LOGIN] 2FA Code (TOTP)   : {totp_code} (valid {valid_seconds}s) [{timestamp}]",
                flush=True,
            )
        except Exception as exc:
            print(f"[RIYA] Could not refresh 2FA code: {exc}", flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="RIYA Unified Project Launcher")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--open", action="store_true", help="Open browser after startup")
    parser.add_argument("--dev", action="store_true", help="Run backend (:8000) alongside Vite dev server (:3000)")
    parser.add_argument("--desktop", action="store_true", help="Launch desktop PyQt6 + Gemini Live runtime (main.py)")
    parser.add_argument("--show-dev-login", action="store_true", help="Print local dev login credentials on startup")
    args = parser.parse_args()

    os.chdir(BASE_DIR)

    if args.desktop:
        return subprocess.call([sys.executable, str(BASE_DIR / "main.py")])

    if args.dev:
        npm_cmd = "npm.cmd" if sys.platform == "win32" else "npm"
        backend_proc = None
        if _is_port_open(args.host, args.port):
            print(f"[RIYA] Backend already listening on http://{args.host}:{args.port} (reusing).")
        else:
            backend_proc = subprocess.Popen(
                [sys.executable, "-m", "dashboard.server", "--host", args.host, "--port", str(args.port)],
                cwd=str(BASE_DIR),
            )
            for _ in range(30):
                if _is_port_open(args.host, args.port):
                    break
                time.sleep(0.25)

        vite_proc = subprocess.Popen([npm_cmd, "run", "dev:vite"], cwd=str(BASE_DIR))
        banner_printed = False
        totp_stop_event = threading.Event()
        totp_thread: threading.Thread | None = None

        def _start_banner_and_refresher() -> None:
            nonlocal totp_thread
            initial_step = _print_dev_login_banner("http://localhost:3000/", show=args.show_dev_login)
            if initial_step is not None and totp_thread is None:
                totp_thread = threading.Thread(
                    target=_print_totp_refresh_loop,
                    args=(totp_stop_event, initial_step),
                    daemon=True,
                )
                totp_thread.start()

        try:
            for _ in range(40):
                if vite_proc.poll() is not None:
                    break
                if backend_proc is not None and backend_proc.poll() is not None:
                    break
                if _is_port_open("localhost", 3000):
                    if _is_loopback_host(args.host):
                        time.sleep(0.3)
                        _start_banner_and_refresher()
                    banner_printed = True
                    break
                time.sleep(0.5)
            if not banner_printed and vite_proc.poll() is None and _is_loopback_host(args.host):
                _start_banner_and_refresher()
            while vite_proc.poll() is None:
                if backend_proc is not None and backend_proc.poll() is not None:
                    break
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            totp_stop_event.set()
            if totp_thread is not None:
                totp_thread.join(timeout=1.0)
            if vite_proc.poll() is None:
                vite_proc.terminate()
            if backend_proc is not None and backend_proc.poll() is None:
                backend_proc.terminate()
        return 0

    from dashboard.server import serve_standalone
    serve_standalone(host=args.host, port=args.port, auto_open=args.open)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
