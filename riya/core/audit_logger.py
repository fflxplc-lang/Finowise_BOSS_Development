"""core/audit_logger.py — Append-only, redacted audit trail for RIYA.

Every permission decision, approval request, approval outcome, and execution
result lands here as one JSON object per line, so the Boss can reconstruct what
RIYA was asked to do and what actually happened. Secrets never reach the file:
values under credential-shaped keys, and credential-shaped strings (API keys,
bearer tokens, ``password=`` pairs and friends), are replaced with ``***``
before the line is written.

The log is best-effort by design: a failure to write an audit line must never
take down the action that is being audited. ``log_event`` therefore swallows
I/O errors and returns the entry it tried to write.
"""
from __future__ import annotations

import json
import os
import re
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

BASE_DIR = Path(__file__).resolve().parent.parent
_DEFAULT_PATH = BASE_DIR / "logs" / "audit.jsonl"
_MAX_BYTES = 5 * 1024 * 1024
_MAX_STR = 600
_MAX_LIST = 20

_lock = threading.Lock()
_path: Path = Path(os.environ.get("RIYA_AUDIT_LOG", "") or _DEFAULT_PATH)

# Key names whose values are secrets regardless of their shape.
_SECRET_KEY_RE = re.compile(
    r"(passw|passwd|password|pwd|secret|token|api[_-]?key|apikey|credential"
    r"|private[_-]?key|authorization|bearer|session[_-]?key|client[_-]?secret)",
    re.IGNORECASE,
)

# Credential-shaped strings inside free text.
_VALUE_PATTERNS = (
    re.compile(r"\b(AIza[0-9A-Za-z_\-]{20,})"),
    re.compile(r"\b(AQ\.[0-9A-Za-z_\-\.]{16,})"),
    re.compile(r"\b(ya29\.[0-9A-Za-z_\-\.]{16,})"),
    re.compile(r"\b(1//[0-9A-Za-z_\-\.]{16,})"),
    re.compile(r"\b(sk-[A-Za-z0-9_\-]{16,})"),
    re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{16,})"),
    re.compile(r"\b(xox[baprs]-[A-Za-z0-9\-]{10,})"),
    re.compile(r"\b(AKIA[0-9A-Z]{16})\b"),
    re.compile(r"(?i)\b(bearer\s+)([A-Za-z0-9._\-]{8,})"),
    re.compile(
        r"(?i)\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|credential"
        r"|private[_-]?key)\b(\s*[:=]\s*)([^\s,;\"']+)"
    ),
)


def get_log_path() -> Path:
    return _path


def set_log_path(path: str | os.PathLike[str]) -> None:
    """Point the audit trail at a different file (tests, diagnostics)."""
    global _path
    with _lock:
        _path = Path(path)


def _redact_text(text: str) -> str:
    for pat in _VALUE_PATTERNS:
        if pat.groups >= 3:
            text = pat.sub(lambda m: f"{m.group(1)}{m.group(2)}***", text)
        elif pat.pattern.lower().startswith("(?i)\\b(bearer"):
            text = pat.sub(lambda m: f"{m.group(1)}***", text)
        else:
            text = pat.sub("***", text)
    return text


def redact(value: Any, _depth: int = 0) -> Any:
    """Return a JSON-safe copy with credentials removed and long fields clipped."""
    if _depth > 6:
        return "***"
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        for key, val in list(value.items())[:50]:
            skey = str(key)
            if _SECRET_KEY_RE.search(skey):
                out[skey] = "***" if val not in (None, "") else val
            else:
                out[skey] = redact(val, _depth + 1)
        return out
    if isinstance(value, (list, tuple, set)):
        return [redact(v, _depth + 1) for v in list(value)[:_MAX_LIST]]
    if isinstance(value, bytes):
        return f"<{len(value)} bytes>"
    if isinstance(value, str):
        text = _redact_text(value)
        return text[:_MAX_STR] + ("…" if len(text) > _MAX_STR else "")
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    try:
        return redact(str(value), _depth + 1)
    except Exception:
        return "<unserializable>"


def _rotate_if_needed(path: Path) -> None:
    try:
        if path.is_file() and path.stat().st_size > _MAX_BYTES:
            backup = path.with_name(path.name + ".1")
            os.replace(path, backup)
    except OSError:
        pass


def log_event(event: str, **fields: Any) -> Dict[str, Any]:
    """Append one redacted audit line. Never raises."""
    entry: Dict[str, Any] = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "event": str(event),
        "pid": os.getpid(),
    }
    entry.update(redact(fields))
    try:
        with _lock:
            path = _path
            path.parent.mkdir(parents=True, exist_ok=True)
            _rotate_if_needed(path)
            with path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass
    return entry


def recent(limit: int = 50) -> List[Dict[str, Any]]:
    """Best-effort tail read of the audit trail (for reports and diagnostics)."""
    try:
        with _lock:
            path = _path
            if not path.is_file():
                return []
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        out = []
        for line in lines[-limit:]:
            try:
                out.append(json.loads(line))
            except Exception:
                continue
        return out
    except Exception:
        return []
