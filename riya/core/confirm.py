"""
core/confirm.py — Explicit user confirmation gate for consequential or irreversible actions.

When an action such as system shutdown, restart, WiFi toggle, protected file
modification, or arbitrary code execution is requested, `request()` posts a
confirmation banner to the HUD UI and parks the callable in `_pending` until
the human user explicitly clicks CONFIRM or CANCEL on screen (which invokes
`resolve(accepted)`).

Safety guarantees:
  * Never auto-executes a gated action.
  * If no UI callback is bound (or the UI callback raises), fails safely and
    refuses to execute the action.
  * Pending requests expire automatically after TIMEOUT_SECONDS (90s).
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Callable, Optional

TIMEOUT_SECONDS = 90.0


@dataclass
class _Pending:
    key:     str
    title:   str
    detail:  str
    run:     Callable[[], str]
    at:      float
    meta:    dict


_pending: Optional[_Pending] = None
_lock = threading.Lock()

_show_cb: Optional[Callable[[str, str], None]] = None
_show_meta_cb: Optional[Callable[[str, str, dict], None]] = None
_hide_cb: Optional[Callable[[], None]] = None
_log_cb:  Optional[Callable[[str], None]] = None


def bind(show: Optional[Callable[[str, str], None]],
         hide: Optional[Callable[[], None]],
         log: Optional[Callable[[str], None]] = None,
         show_meta: Optional[Callable[[str, str, dict], None]] = None) -> None:
    """Bind the UI callbacks that display and dismiss the confirmation banner.

    ``show_meta`` is optional and additive: an older UI that only knows
    ``show(title, detail)`` keeps working, and the risk metadata is folded into
    the detail text instead.
    """
    global _show_cb, _hide_cb, _log_cb, _show_meta_cb
    with _lock:
        _show_cb, _hide_cb, _log_cb = show, hide, log
        _show_meta_cb = show_meta


def is_available() -> bool:
    """True when a confirmation can actually reach a human on screen."""
    return _show_cb is not None


def _audit(event: str, **fields) -> None:
    try:
        from core import audit_logger
        audit_logger.log_event(event, **fields)
    except Exception:
        pass


def _compose_detail(detail: str, meta: Optional[dict]) -> str:
    if not meta:
        return detail
    parts = [detail] if detail else []
    if meta.get("risk"):
        parts.append(f"RISK: {meta['risk']}")
    if meta.get("reason"):
        parts.append(f"WHY: {meta['reason']}")
    resources = meta.get("resources") or []
    if resources:
        parts.append("AFFECTS: " + ", ".join(str(r)[:140] for r in resources[:4]))
    if meta.get("consequences"):
        parts.append(str(meta["consequences"]))
    return "\n".join(p for p in parts if p)


def _log(msg: str) -> None:
    cb = _log_cb
    if cb is not None:
        try:
            cb(msg)
        except Exception:
            pass


def _clear_expired_locked(now: float) -> None:
    global _pending
    if _pending is not None and (now - _pending.at) > TIMEOUT_SECONDS:
        expired_title = _pending.title
        expired_key = _pending.key
        _pending = None
        if _hide_cb is not None:
            try:
                _hide_cb()
            except Exception:
                pass
        _log(f"SYS: Confirmation expired after {int(TIMEOUT_SECONDS)}s — cancelled '{expired_title}'.")
        _audit("approval_timeout", key=expired_key, title=expired_title,
               timeout_seconds=TIMEOUT_SECONDS, decision="CANCELLED")


def pending_title() -> str:
    """Title of the action currently waiting for user approval, or '' if none."""
    with _lock:
        _clear_expired_locked(time.monotonic())
        return _pending.title if _pending is not None else ""


def pop_pending_callable():
    """Atomically detach and return the parked _Pending object (used by the
    Dashboard ApprovalCenter bridge so multiple chat sessions don't block each other)."""
    global _pending
    with _lock:
        _clear_expired_locked(time.monotonic())
        p = _pending
        _pending = None
        return p


def request(key: str, title: str, detail: str, run: Callable[[], str],
            meta: Optional[dict] = None) -> str:
    """Park `run` behind an explicit user confirmation banner on the HUD.

    ``meta`` is optional risk information (level, reason, resources,
    consequences) for the HUD. Old callers pass four arguments and are
    unchanged; old UIs receive the same information folded into ``detail``.

    Fails closed (never executes `run`) if the confirmation UI is unbound or
    raises an error, or if another confirmation is already waiting.
    """
    global _pending
    if not callable(run):
        return "Confirmation failed: invalid action callable."

    now = time.monotonic()
    with _lock:
        _clear_expired_locked(now)
        if _pending is not None:
            return (f"There is already a confirmation waiting on screen "
                    f"('{_pending.title}'). Please answer that one first.")
        if _show_cb is None:
            _log(f"WARN: Blocked unconfirmed action '{title}' (confirmation UI unavailable).")
            _audit("approval_unavailable", key=str(key or title), title=str(title),
                   decision="REFUSED")
            return (f"Action '{title}' requires explicit user confirmation, "
                    f"but the confirmation UI is unavailable. Refusing to execute.")
        _pending = _Pending(
            key=str(key or title),
            title=str(title),
            detail=str(detail or ""),
            run=run,
            at=now,
            meta=dict(meta or {}),
        )
        show_fn = _show_cb
        show_meta_fn = _show_meta_cb

    try:
        if show_meta_fn is not None and meta:
            show_meta_fn(str(title), str(detail or ""), dict(meta))
        else:
            show_fn(str(title), _compose_detail(str(detail or ""), meta))
    except Exception as e:
        with _lock:
            _pending = None
        _log(f"ERR: Confirmation UI failed for '{title}' — action blocked ({e}).")
        _audit("approval_ui_failed", key=str(key or title), error=str(e), decision="CANCELLED")
        return f"Could not display confirmation prompt for '{title}' ({e}). Action cancelled for safety."

    _audit("approval_waiting", key=str(key or title), title=str(title),
           risk=(meta or {}).get("risk", ""), decision="PENDING")

    _log(f"SYS: Confirmation required — '{title}'. Waiting for user approval on screen.")
    return (f"Confirmation required for '{title}'. I have placed a confirmation "
            f"prompt on screen — it will only run if you press CONFIRM.")


def resolve(accepted: bool) -> str:
    """Called by the UI when the user clicks CONFIRM (True) or CANCEL (False)."""
    global _pending
    now = time.monotonic()
    with _lock:
        _clear_expired_locked(now)
        item = _pending
        _pending = None
        hide_fn = _hide_cb

    if hide_fn is not None:
        try:
            hide_fn()
        except Exception:
            pass

    if item is None:
        msg = "SYS: Confirmation expired or no longer pending."
        _log(msg)
        return msg

    if not accepted:
        msg = f"SYS: Cancelled — '{item.title}' was not approved."
        _log(msg)
        _audit("approval_rejected", key=item.key, title=item.title,
               risk=item.meta.get("risk", ""), decision="REJECTED")
        return msg

    _log(f"SYS: Confirmed by user — executing '{item.title}'...")
    _audit("approval_granted", key=item.key, title=item.title,
           risk=item.meta.get("risk", ""), decision="APPROVED")
    try:
        res = item.run()
        out = res or f"Done: {item.title}."
        _log(f"SYS: {out}")
        _audit("approval_executed", key=item.key, title=item.title, result=out)
        return out
    except Exception as e:
        err = f"ERR: Confirmed action '{item.title}' failed — {e}"
        _log(err)
        _audit("approval_execution_failed", key=item.key, title=item.title, error=str(e))
        return err


def reset() -> None:
    """Clear any pending confirmation state (used at shutdown or in tests)."""
    global _pending
    with _lock:
        _pending = None
