"""
core/intelligence/conversation_manager.py — Continuous Conversation Engine for RIYA.
"""
from __future__ import annotations
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Dict, List, Optional

@dataclass
class ConversationTurn:
    role: str
    text: str
    timestamp: float = field(default_factory=time.time)
    entities: Dict[str, Any] = field(default_factory=dict)
    task_id: Optional[str] = None
    interrupted: bool = False
    metadata: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "role": self.role,
            "text": self.text,
            "timestamp": self.timestamp,
            "time_str": datetime.fromtimestamp(self.timestamp).strftime("%H:%M:%S"),
            "entities": self.entities,
            "task_id": self.task_id,
            "interrupted": self.interrupted,
        }

class ConversationState:
    IDLE = "IDLE"
    LISTENING = "LISTENING"
    PROCESSING = "PROCESSING"
    THINKING = "THINKING"
    PLANNING = "PLANNING"
    EXECUTING = "EXECUTING"
    VERIFYING = "VERIFYING"
    SPEAKING = "SPEAKING"
    WAITING_FOR_APPROVAL = "WAITING_FOR_APPROVAL"
    ERROR = "ERROR"

    VALID_STATES = {
        IDLE, LISTENING, PROCESSING, THINKING, PLANNING,
        EXECUTING, VERIFYING, SPEAKING, WAITING_FOR_APPROVAL, ERROR
    }

class ConversationManager:
    def __init__(self, max_turns: int = 25, summary_threshold: int = 15):
        self._lock = threading.RLock()
        self.max_turns = max_turns
        self.summary_threshold = summary_threshold
        self.history: List[ConversationTurn] = []
        self.summary: str = ""
        self.current_state: str = ConversationState.IDLE
        self._state_callbacks: List[Any] = []
        self.interrupted_task: Optional[Dict[str, Any]] = None
        self.last_user_input_time: float = time.time()
        self.last_assistant_output_time: float = time.time()
        self.active_entities: Dict[str, Any] = {
            "last_url": "",
            "last_file": "",
            "last_app": "",
            "last_query": "",
            "last_crm_target": "",
            "last_code_snippet": "",
            "last_task_goal": "",
        }

    def set_state(self, new_state: str, details: str = "") -> None:
        with self._lock:
            if new_state not in ConversationState.VALID_STATES:
                new_state = ConversationState.PROCESSING
            old_state = self.current_state
            self.current_state = new_state
            for cb in self._state_callbacks:
                try:
                    cb(new_state, old_state, details)
                except Exception:
                    pass

    def get_state(self) -> str:
        with self._lock:
            return self.current_state

    def add_user_turn(self, text: str, task_id: Optional[str] = None) -> ConversationTurn:
        with self._lock:
            self.last_user_input_time = time.time()
            clean_text = text.strip()
            entities = self._extract_entities(clean_text)
            self._update_active_entities(entities)
            turn = ConversationTurn(role="user", text=clean_text, entities=entities, task_id=task_id)
            self.history.append(turn)
            self._check_and_summarize()
            return turn

    def add_assistant_turn(self, text: str, task_id: Optional[str] = None, interrupted: bool = False) -> ConversationTurn:
        with self._lock:
            self.last_assistant_output_time = time.time()
            clean_text = text.strip()
            entities = self._extract_entities(clean_text)
            self._update_active_entities(entities)
            turn = ConversationTurn(role="assistant", text=clean_text, entities=entities, task_id=task_id, interrupted=interrupted)
            self.history.append(turn)
            self._check_and_summarize()
            return turn

    def resolve_references(self, text: str) -> str:
        with self._lock:
            text_low = text.lower().strip()
            resolved = text

            if self.active_entities.get("last_url"):
                url = self.active_entities["last_url"]
                if re.search(r"\b(open|visit|go to|check|inspect)\s+(that|the|this)\s+(link|url|website|site|page)\b", text_low):
                    resolved = re.sub(r"\b(that|the|this)\s+(link|url|website|site|page)\b", f"URL '{url}'", resolved, flags=re.IGNORECASE)
                elif re.search(r"\b(open|visit|go to|check|inspect)\s+(that|it)\b", text_low) :
                    resolved = f"{resolved} (referencing URL: {url})"

            if self.active_entities.get("last_file"):
                fpath = self.active_entities["last_file"]
                if re.search(r"\b(open|edit|read|check|run|inspect)\s+(that|the|this)\s+(file|script|document|code)\b", text_low):
                    resolved = re.sub(r"\b(that|the|this)\s+(file|script|document|code)\b", f"file '{fpath}'", resolved, flags=re.IGNORECASE)

            if self.active_entities.get("last_crm_target"):
                target = self.active_entities["last_crm_target"]
                if re.search(r"\b(check|update|inspect|view)\s+(that|the)\s+(lead|customer|record|opportunity|crm)\b", text_low):
                    resolved = re.sub(r"\b(that|the)\s+(lead|customer|record|opportunity|crm)\b", f"CRM record '{target}'", resolved, flags=re.IGNORECASE)

            if re.search(r"\b(continue|do the next step|next step|proceed|keep going)\b", text_low):
                if self.interrupted_task:
                    goal = self.interrupted_task.get("goal", "")
                    step = self.interrupted_task.get("current_step", 1)
                    resolved = f"Resume interrupted task: '{goal}' at step {step + 1}"
                elif self.active_entities.get("last_task_goal"):
                    resolved = f"Proceed with next step of goal: '{self.active_entities['last_task_goal']}'"

            return resolved

    def record_interruption(self, task_state: Dict[str, Any]) -> None:
        with self._lock:
            self.interrupted_task = {**task_state, "interrupted_at": time.time()}
            if self.history and self.history[-1].role == "assistant":
                self.history[-1].interrupted = True
            self.set_state(ConversationState.LISTENING, "Task interrupted by user speech")

    def has_interrupted_task(self) -> bool:
        with self._lock:
            return self.interrupted_task is not None

    def get_interrupted_task(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            return dict(self.interrupted_task) if self.interrupted_task else None

    def resume_interrupted_task(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            task = self.interrupted_task
            self.interrupted_task = None
            if task:
                self.set_state(ConversationState.EXECUTING, f"Resuming task {task.get('task_id', '')}")
            return task

    def _extract_entities(self, text: str) -> Dict[str, Any]:
        entities: Dict[str, Any] = {}
        urls = re.findall(r"https?://[^\s<>'\"]+|localhost:[0-9]+|127\.0\.0\.1:[0-9]+", text)
        if urls:
            entities["url"] = urls[0]
        files = re.findall(r"(?:[A-Za-z]:[\\/]|/|[.\w_-]+/)?\w+[\w.-]*\.(?:py|json|txt|md|csv|html|js|png|jpg|pdf)\b", text)
        if files:
            entities["file"] = files[0]
        for app in ("chrome", "youtube", "teams", "spotify", "vscode", "terminal", "calc", "notepad"):
            if re.search(rf"\b{app}\b", text, re.IGNORECASE):
                entities["app"] = app
                break
        return entities

    def _update_active_entities(self, entities: Dict[str, Any]) -> None:
        if "url" in entities:
            self.active_entities["last_url"] = entities["url"]
        if "file" in entities:
            self.active_entities["last_file"] = entities["file"]
        if "app" in entities:
            self.active_entities["last_app"] = entities["app"]

    def set_active_goal(self, goal: str) -> None:
        with self._lock:
            self.active_entities["last_task_goal"] = goal

    def _check_and_summarize(self) -> None:
        if len(self.history) <= self.max_turns:
            return
        to_summarize = self.history[:-self.summary_threshold]
        retained = self.history[-self.summary_threshold:]
        points = [f"{'User' if t.role=='user' else 'RIYA'}: {t.text[:60]}" for t in to_summarize]
        new_summary = "Summary: " + " | ".join(points[-5:])
        self.summary = f"{self.summary}\n{new_summary}".strip() if self.summary else new_summary
        self.history = retained
