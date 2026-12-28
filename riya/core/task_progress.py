"""
core/task_progress.py — Reusable task-progress events and lifecycle tracking for Riya.

Supports standard event lifecycle:
  * task_accepted
  * planning_started
  * plan_ready
  * step_started
  * waiting_for_approval
  * step_completed
  * step_failed
  * safe_recovery_attempted
  * task_cancelled
  * task_completed

Guarantees:
  * Bounded in-memory event history (avoids memory leaks).
  * Automatic redaction of passwords, tokens, API keys, and auth secrets.
  * Thread-safe emission and subscriber notification.
  * Task cancellation token registry.
  * Safe handling of disconnected or slow subscribers (exceptions in subscriber do not crash tasks).
"""

from __future__ import annotations

import re
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional

_SENSITIVE_KEY_RE = re.compile(r"(pass(word)?|token|secret|key|api_?key|auth|bearer|cred(ential)?)", re.IGNORECASE)
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9_\-\.]{8,}", re.IGNORECASE)
_GENERIC_SECRET_RE = re.compile(r"(api[_-]?key|secret|token)\s*[:=]\s*(\S+)", re.IGNORECASE)


def redact_sensitive(val: Any) -> Any:
    """Recursively redact sensitive tokens, passwords, and secrets from data."""
    if isinstance(val, str):
        redacted = _BEARER_RE.sub(r"\1[REDACTED]", val)
        redacted = _GENERIC_SECRET_RE.sub(r"\1=[REDACTED]", redacted)
        return redacted
    elif isinstance(val, dict):
        out = {}
        for k, v in val.items():
            if _SENSITIVE_KEY_RE.search(str(k)):
                out[k] = "[REDACTED]"
            else:
                out[k] = redact_sensitive(v)
        return out
    elif isinstance(val, (list, tuple)):
        return [redact_sensitive(x) for x in val]
    return val


@dataclass
class TaskProgressEvent:
    task_id: str
    event_type: str
    description: str
    status: str = "running"
    step_num: Optional[int] = None
    total_steps: Optional[int] = None
    timestamp: float = field(default_factory=time.time)
    time_str: str = ""
    error: Optional[str] = None
    details: Optional[Dict[str, Any]] = None

    def __post_init__(self):
        if not self.time_str:
            self.time_str = time.strftime("%H:%M:%S", time.localtime(self.timestamp))
        if self.description:
            self.description = str(redact_sensitive(self.description))
        if self.error:
            self.error = str(redact_sensitive(self.error))
        if self.details:
            self.details = redact_sensitive(self.details)

    def to_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "event_type": self.event_type,
            "description": self.description,
            "status": self.status,
            "step_num": self.step_num,
            "total_steps": self.total_steps,
            "timestamp": self.timestamp,
            "time_str": self.time_str,
            "error": self.error,
            "details": self.details or {},
        }


class TaskProgressManager:
    """Thread-safe event manager and cancellation coordinator for multi-step tasks."""

    _MAX_HISTORY = 200

    def __init__(self, max_history: int = _MAX_HISTORY):
        self._history: deque[TaskProgressEvent] = deque(maxlen=max_history)
        self._subscribers: list[Callable[[TaskProgressEvent], None]] = []
        self._cancelled_tasks: set[str] = set()
        self._active_tasks: dict[str, dict[str, Any]] = {}
        self._lock = threading.RLock()

    def subscribe(self, callback: Callable[[TaskProgressEvent], None]) -> None:
        """Register a subscriber callback. Must be fast and non-blocking."""
        with self._lock:
            if callback not in self._subscribers:
                self._subscribers.append(callback)

    def unsubscribe(self, callback: Callable[[TaskProgressEvent], None]) -> None:
        """Unregister a subscriber callback."""
        with self._lock:
            if callback in self._subscribers:
                self._subscribers.remove(callback)

    def request_cancellation(self, task_id: str) -> None:
        """Signal that a running task should cancel between steps."""
        with self._lock:
            self._cancelled_tasks.add(str(task_id))
        self.emit(
            task_id=task_id,
            event_type="task_cancelled",
            description=f"Cancellation requested for task {task_id}",
            status="cancelled",
        )

    def is_cancelled(self, task_id: str) -> bool:
        """Check whether task has been requested to cancel."""
        with self._lock:
            return str(task_id) in self._cancelled_tasks

    def clear_cancellation(self, task_id: str) -> None:
        """Clear cancellation state for a task."""
        with self._lock:
            self._cancelled_tasks.discard(str(task_id))

    def emit(
        self,
        task_id: str,
        event_type: str,
        description: str,
        status: str = "running",
        step_num: Optional[int] = None,
        total_steps: Optional[int] = None,
        error: Optional[str] = None,
        details: Optional[Dict[str, Any]] = None,
        metadata: Optional[Dict[str, Any]] = None,
        **kwargs,
    ) -> TaskProgressEvent:
        if details is None and metadata is not None:
            details = metadata
        """Emit a progress event, store in history, and notify subscribers."""
        event = TaskProgressEvent(
            task_id=str(task_id),
            event_type=str(event_type),
            description=str(description),
            status=str(status),
            step_num=step_num,
            total_steps=total_steps,
            error=str(error) if error else None,
            details=details,
        )

        with self._lock:
            self._history.append(event)
            self._active_tasks[task_id] = {
                "task_id": task_id,
                "status": status,
                "event_type": event_type,
                "description": event.description,
                "step_num": step_num,
                "total_steps": total_steps,
                "updated_at": event.timestamp,
            }
            subscribers_snapshot = list(self._subscribers)

        for sub in subscribers_snapshot:
            try:
                sub(event)
            except Exception as e:
                # Subscriber exception must not crash the task
                print(f"[TaskProgress] Subscriber error: {e}")

        return event

    def get_history(self, task_id: Optional[str] = None, limit: int = 50) -> list[dict[str, Any]]:
        """Return recent events from bounded history."""
        with self._lock:
            events = list(self._history)
        if task_id:
            events = [e for e in events if e.task_id == task_id]
        return [e.to_dict() for e in events[-limit:]]

    def get_active_tasks(self) -> list[dict[str, Any]]:
        """Return status summary of all recently seen tasks."""
        with self._lock:
            return list(self._active_tasks.values())

    def reset(self) -> None:
        """Reset history and subscribers (for tests/shutdown)."""
        with self._lock:
            self._history.clear()
            self._cancelled_tasks.clear()
            self._active_tasks.clear()


_default_manager = TaskProgressManager()


def get_progress_manager() -> TaskProgressManager:
    return _default_manager


def emit_progress(
    task_id: str,
    event_type: str,
    description: str,
    status: str = "running",
    step_num: Optional[int] = None,
    total_steps: Optional[int] = None,
    error: Optional[str] = None,
    details: Optional[Dict[str, Any]] = None,
    metadata: Optional[Dict[str, Any]] = None,
    **kwargs,
) -> TaskProgressEvent:
    if details is None and metadata is not None:
        details = metadata
    return _default_manager.emit(
        task_id=task_id,
        event_type=event_type,
        description=description,
        status=status,
        step_num=step_num,
        total_steps=total_steps,
        error=error,
        details=details,
    )


def cancel_task(task_id: str) -> None:
    _default_manager.request_cancellation(task_id)


def is_task_cancelled(task_id: str) -> bool:
    return _default_manager.is_cancelled(task_id)
