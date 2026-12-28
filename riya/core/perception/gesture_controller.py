"""core/perception/gesture_controller.py — webcam hand-gesture pointer control.

One worker thread owns the camera. Each frame is mirrored, run through
MediaPipe's HandLandmarker (VIDEO mode), interpreted into a gesture, and the
pointer is driven through pyautogui. Detection never blocks shutdown: the
thread only ever exits on `stop()` or a camera that cannot be opened.

MediaPipe 1.x ships no `mp.solutions.hands`; the Tasks API is used instead and
`hand_landmarker.task` is downloaded once from Google's model storage, then
cached under `models/`.
"""
from __future__ import annotations

import os
import shutil
import threading
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional, Tuple

PREVIEW_WINDOW = "RIYA Gesture Control - Preview"

MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/"
    "hand_landmarker/float16/1/hand_landmarker.task"
)
_MODEL_DIR = Path(__file__).resolve().parents[2] / "models"
MODEL_PATH = _MODEL_DIR / "hand_landmarker.task"
_MODEL_MIN_BYTES = 1_000_000

PREVIEW_WAIT_MS = 5
FRAME_RETRY_S = 0.01
VISION_LOG_EVERY = 30

PINCH_THRESHOLD = 0.05
SCROLL_GAIN = 0.6
MIN_SCROLL_DEADZONE = 0.004

WRIST = 0
THUMB_TIP = 4
INDEX_MCP = 5
INDEX_PIP = 6
INDEX_TIP = 8
MIDDLE_MCP = 9
MIDDLE_PIP = 10
MIDDLE_TIP = 12


@dataclass
class GestureState:
    cursor: Optional[Tuple[int, int]] = None
    click: bool = False
    scroll: int = 0
    mode: str = "neutral"
    hand_seen: bool = False


@dataclass
class ControllerConfig:
    camera_index: int = 0
    max_num_hands: int = 1
    # Relaxed from 0.7: the tracker was dropping hands at normal desk distance.
    min_detection_confidence: float = 0.5
    min_tracking_confidence: float = 0.5
    ema_alpha: float = 0.25
    pinch_threshold: float = PINCH_THRESHOLD
    scroll_gain: float = SCROLL_GAIN
    show_preview: bool = True
    frame_width: int = 640
    frame_height: int = 480
    fps: int = 30
    click_enabled: bool = True
    drag_enabled: bool = True
    scroll_enabled: bool = True


def ensure_model(path: Path = MODEL_PATH, url: str = MODEL_URL) -> Path:
    """Return a usable hand_landmarker.task, downloading it once if absent."""
    if path.is_file() and path.stat().st_size >= _MODEL_MIN_BYTES:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".part")
    try:
        with urllib.request.urlopen(url, timeout=60) as resp, open(tmp, "wb") as fh:
            shutil.copyfileobj(resp, fh)
        if tmp.stat().st_size < _MODEL_MIN_BYTES:
            raise OSError("downloaded model file is smaller than expected")
        os.replace(tmp, path)
    except Exception as exc:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise RuntimeError(
            f"Could not download the hand landmarker model from {url}: {exc}. "
            f"Place hand_landmarker.task in {path.parent} manually."
        ) from exc
    return path


class _TaskHandTracker:
    """Adapter giving HandLandmarker the `.process(rgb)` shape the controller uses."""

    def __init__(self, landmarker, image_cls, image_format):
        self._landmarker = landmarker
        self._image_cls = image_cls
        self._image_format = image_format
        self._last_ts_ms = 0
        self._started = time.monotonic()

    def process(self, rgb_frame):
        ts_ms = int((time.monotonic() - self._started) * 1000)
        if ts_ms <= self._last_ts_ms:
            ts_ms = self._last_ts_ms + 1
        self._last_ts_ms = ts_ms
        image = self._image_cls(image_format=self._image_format, data=rgb_frame)
        return self._landmarker.detect_for_video(image, ts_ms)

    def close(self):
        self._landmarker.close()


def _default_hands_factory(config: ControllerConfig) -> Any:
    model_path = ensure_model()
    from mediapipe import Image, ImageFormat
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import (
        HandLandmarker, HandLandmarkerOptions, RunningMode,
    )

    options = HandLandmarkerOptions(
        base_options=BaseOptions(model_asset_path=str(model_path)),
        running_mode=RunningMode.VIDEO,
        num_hands=max(1, int(config.max_num_hands)),
        min_hand_detection_confidence=float(config.min_detection_confidence),
        min_hand_presence_confidence=float(config.min_detection_confidence),
        min_tracking_confidence=float(config.min_tracking_confidence),
    )
    return _TaskHandTracker(HandLandmarker.create_from_options(options), Image, ImageFormat.SRGB)


def _param(mod: Any, name: str, default: Any) -> Any:
    return getattr(mod, name, default)


def _hand_confidence(result: Any) -> float:
    """Handedness score from a HandLandmarkerResult; trackerless mocks report 0."""
    scores = getattr(result, "handedness", None) or getattr(result, "handednesses", None)
    try:
        return float(scores[0][0].score)
    except (TypeError, IndexError, AttributeError, ValueError):
        return 0.0


class HandGestureController:
    def __init__(
        self,
        config: Optional[ControllerConfig] = None,
        *,
        pyautogui_mod: Any = None,
        cv2_mod: Any = None,
        mp_hands_factory: Optional[Callable[[ControllerConfig], Any]] = None,
        image_size: Optional[Callable[[], Tuple[int, int]]] = None,
    ):
        self.config = config or ControllerConfig()
        self._pyautogui = pyautogui_mod
        self._cv2 = cv2_mod
        self._mp_hands_factory = mp_hands_factory
        self._image_size = image_size

        self._hands: Any = None
        self._cap: Any = None
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self._enabled = threading.Event()
        self._enabled.set()
        self._lock = threading.RLock()
        self._preview_lock = threading.Lock()
        self._preview_open = False

        self._frames = 0
        self._hand_frames = 0
        self._last_state = GestureState()
        self._ema: Optional[Tuple[float, float]] = None
        self._dragging = False
        self._pinch_latched = False
        self._scroll_ref_y: Optional[float] = None
        self._fail_reason = ""

    # ── lifecycle ────────────────────────────────────────────────────────────
    def is_active(self) -> bool:
        thread = self._thread
        return thread is not None and thread.is_alive()

    def input_enabled(self) -> bool:
        return self._enabled.is_set()

    def enable_input(self) -> None:
        self._enabled.set()

    def disable_input(self) -> None:
        self._enabled.clear()
        self._release_drag()

    @property
    def last_error(self) -> str:
        return self._fail_reason

    def start(self) -> bool:
        with self._lock:
            if self.is_active():
                return True
            try:
                self._check_dependencies()
            except Exception as exc:
                self._fail_reason = str(exc)
                return False
            self._stop_event.clear()
            self._fail_reason = ""
            self._thread = threading.Thread(
                target=self._run, name="riya-gesture-control", daemon=True)
            self._thread.start()
        return True

    def stop(self, join_timeout: float = 3.0) -> None:
        with self._lock:
            thread = self._thread
            self._stop_event.set()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=join_timeout)
        with self._lock:
            self._release()
            self._close_hands()
            self._thread = None
        self._destroy_windows()

    def diagnostics(self) -> dict:
        with self._lock:
            camera_index = self.config.camera_index if self._cap is not None else None
        return {
            "active": self.is_active(),
            "camera_index": camera_index,
            "frames": self._frames,
            "hand_frames": self._hand_frames,
            "last_gesture": self._last_state.mode,
            "last_cursor": self._last_state.cursor,
            "input_enabled": self.input_enabled(),
            "preview": self.config.show_preview,
            "error": self._fail_reason,
        }

    def _check_dependencies(self) -> None:
        if self._cv2 is None:
            import cv2
            self._cv2 = cv2
        if self._pyautogui is None:
            import pyautogui
            pyautogui.FAILSAFE = False
            self._pyautogui = pyautogui

    def _close_hands(self) -> None:
        hands, self._hands = self._hands, None
        if hands is None:
            return
        try:
            hands.close()
        except Exception:
            pass

    # ── worker ───────────────────────────────────────────────────────────────
    def _run(self) -> None:
        cv2 = self._cv2
        try:
            self._open_camera()
            if self._cap is None:
                self._fail_reason = (
                    f"No working camera found (tried index {self.config.camera_index} "
                    "and fallbacks 0-4)."
                )
                return
            if self._hands is None:
                factory = self._mp_hands_factory or _default_hands_factory
                try:
                    self._hands = factory(self.config)
                except Exception as exc:
                    self._fail_reason = str(exc)
                    return
            while not self._stop_event.is_set():
                ret, frame = self._cap.read()
                if not ret or frame is None:
                    # Cameras hiccup (and DirectShow sometimes returns empty
                    # frames while warming up); retry rather than kill the loop.
                    time.sleep(FRAME_RETRY_S)
                    continue
                frame = cv2.flip(frame, 1)
                self._frames += 1
                self.process_frame(frame)
                if self.config.show_preview:
                    self._draw_preview(frame)
        except Exception as exc:
            self._fail_reason = f"Gesture worker stopped: {exc}"
        finally:
            with self._lock:
                self._release()

    def _open_camera(self) -> None:
        cams = [self.config.camera_index] + [
            i for i in range(5) if i != self.config.camera_index]
        for idx in cams:
            if self._stop_event.is_set():
                return
            cap = self._try_open(idx)
            if cap is not None:
                self.config.camera_index = idx
                with self._lock:
                    self._cap = cap
                # The first read after DirectShow opens can stall for seconds
                # while the sensor warms up; absorb it before the first frame
                # is shown, so the preview does not look frozen.
                try:
                    cap.read()
                except Exception:
                    pass
                return

    def _try_open(self, idx: int) -> Any:
        cv2 = self._cv2
        dshow = _param(cv2, "CAP_DSHOW", None)
        attempts = [dshow, None] if dshow is not None else [None]
        for backend in attempts:
            try:
                cap = cv2.VideoCapture(idx, backend) if backend is not None \
                    else cv2.VideoCapture(idx)
            except Exception:
                continue
            if cap is not None and cap.isOpened():
                self._configure_capture(cap)
                return cap
            if cap is not None:
                try:
                    cap.release()
                except Exception:
                    pass
        return None

    def _configure_capture(self, cap: Any) -> None:
        cv2 = self._cv2
        # Uncompressed 640x480 over USB tops out at ~1 frame per second on many
        # webcams; DirectShow negotiates via FOURCC, so ask for compressed
        # format first, then size and rate.
        fourcc = _param(cv2, "VideoWriter_fourcc", None)
        fourcc_prop = _param(cv2, "CAP_PROP_FOURCC", None)
        if fourcc is not None and fourcc_prop is not None:
            try:
                cap.set(fourcc_prop, fourcc(*"MJPG"))
            except Exception:
                pass
        # These are requests, not guarantees: the driver may round them.
        for prop, value in (
            ("CAP_PROP_FRAME_WIDTH", self.config.frame_width),
            ("CAP_PROP_FRAME_HEIGHT", self.config.frame_height),
            ("CAP_PROP_FPS", self.config.fps),
        ):
            code = _param(cv2, prop, None)
            if code is None:
                continue
            try:
                cap.set(code, value)
            except Exception:
                pass

    def _release(self) -> None:
        cap, self._cap = self._cap, None
        if cap is not None:
            try:
                cap.release()
            except Exception:
                pass
        self._release_drag()
        self._ema = None
        self._scroll_ref_y = None

    def _destroy_windows(self) -> None:
        cv2 = self._cv2
        if cv2 is None:
            return
        with self._preview_lock:
            if not self._preview_open:
                return
            self._preview_open = False
        try:
            cv2.destroyAllWindows()
            cv2.waitKey(1)
        except Exception:
            pass

    # ── perception ───────────────────────────────────────────────────────────
    def process_frame(self, frame: Any) -> GestureState:
        cv2 = self._cv2
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        if self._hands is None:
            factory = self._mp_hands_factory or _default_hands_factory
            self._hands = factory(self.config)

        try:
            result = self._hands.process(rgb)
        except Exception as exc:
            self._fail_reason = f"Hand detection failed: {exc}"
            return self._last_state

        hand = getattr(result, "multi_hand_landmarks", None)
        if not hand:
            self._on_hand_lost()
            self._last_state = GestureState(mode="neutral", hand_seen=False)
            return self._last_state

        self._hand_frames += 1
        if self._hand_frames % VISION_LOG_EVERY == 0:
            confidence = _hand_confidence(result)
            print(f"[Vision] Hand detected (confidence: {confidence:.2f})", flush=True)

        landmarks = hand[0].landmark
        state = self._interpret(landmarks)
        state.hand_seen = True

        if not self._enabled.is_set():
            self._release_drag()
            state = GestureState(cursor=state.cursor, mode="paused", hand_seen=True)
            self._last_state = state
            return state

        if state.cursor is not None:
            self._pyautogui.moveTo(*state.cursor)
        if state.click:
            self._pyautogui.click()
        if state.mode == "drag" and not self._dragging:
            self._pyautogui.mouseDown()
            self._dragging = True
        elif state.mode != "drag" and self._dragging:
            self._release_drag()
        if self.config.scroll_enabled and state.scroll:
            self._pyautogui.scroll(state.scroll)

        self._last_state = state
        return state

    def _interpret(self, lm: list) -> GestureState:
        tip = lm[INDEX_TIP]
        pip = lm[INDEX_PIP]
        middle_tip = lm[MIDDLE_TIP]
        middle_pip = lm[MIDDLE_PIP]

        # Image y grows downward: a fingertip above its PIP joint is extended.
        index_out = tip.y < pip.y
        middle_out = middle_tip.y < middle_pip.y

        if not index_out:
            # Fist (index folded) — including palm-down, where every tip sits
            # below its joint. Safety neutral: no pointer events at all.
            self._scroll_ref_y = None
            self._ema = None
            self._pinch_latched = False
            self._release_drag()
            return GestureState(mode="neutral")

        if middle_out and self.config.scroll_enabled:
            self._pinch_latched = False
            self._release_drag()
            target = tip.y
            if self._scroll_ref_y is None:
                self._scroll_ref_y = target
                return GestureState(mode="scroll")
            dy = self._scroll_ref_y - target        # up means scroll up
            self._scroll_ref_y = target
            amount = int(dy * self.config.scroll_gain * 100)
            if abs(dy) < MIN_SCROLL_DEADZONE:
                amount = 0
            return GestureState(scroll=amount, mode="scroll")

        self._scroll_ref_y = None
        cursor = self._map_cursor(tip.x, tip.y)

        thumb = lm[THUMB_TIP]
        pinch = ((thumb.x - tip.x) ** 2 + (thumb.y - tip.y) ** 2) ** 0.5 \
            < self.config.pinch_threshold

        if pinch and self.config.drag_enabled:
            return GestureState(cursor=cursor, mode="drag")
        if pinch and self.config.click_enabled:
            click = not self._pinch_latched
            self._pinch_latched = True
            return GestureState(cursor=cursor, click=click, mode="click")
        self._pinch_latched = False
        return GestureState(cursor=cursor, mode="move")

    def _map_cursor(self, x: float, y: float) -> Tuple[int, int]:
        nw, nh = self._screen_size()
        tx, ty = x * nw, y * nh
        # A fingertip can leave the frame; the pointer must not.
        tx = min(max(tx, 0.0), float(nw - 1))
        ty = min(max(ty, 0.0), float(nh - 1))
        if self._ema is None:
            self._ema = (tx, ty)
        else:
            alpha = self.config.ema_alpha
            self._ema = (
                self._ema[0] + alpha * (tx - self._ema[0]),
                self._ema[1] + alpha * (ty - self._ema[1]),
            )
        return (int(round(self._ema[0])), int(round(self._ema[1])))

    def _screen_size(self) -> Tuple[int, int]:
        if self._image_size is not None:
            w, h = self._image_size()
            return int(w), int(h)
        try:
            w, h = self._pyautogui.size()
            return int(w), int(h)
        except Exception:
            return 1920, 1080

    def _on_hand_lost(self) -> None:
        self._release_drag()
        self._ema = None
        self._scroll_ref_y = None
        self._pinch_latched = False

    def _release_drag(self) -> None:
        if not self._dragging:
            return
        self._dragging = False
        try:
            if self._pyautogui is not None:
                self._pyautogui.mouseUp()
        except Exception:
            pass

    # ── preview ──────────────────────────────────────────────────────────────
    def _draw_preview(self, frame: Any) -> None:
        cv2 = self._cv2
        state = self._last_state
        status = f"{state.mode}  cursor={state.cursor}" if state.hand_seen else "no hand"
        cv2.putText(frame, f"RIYA gesture: {status}", (10, 28),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 0), 2)
        cv2.imshow(PREVIEW_WINDOW, frame)
        with self._preview_lock:
            self._preview_open = True
        # Pump the Windows message queue every frame; 1 ms starves it and the
        # window stops repainting until the queue times out.
        key = cv2.waitKey(PREVIEW_WAIT_MS) & 0xFF
        if key == 27:            # Esc ends gesture control
            self._stop_event.set()


_CONTROLLER: Optional[HandGestureController] = None
_CONTROLLER_LOCK = threading.Lock()


def get_controller(**kwargs: Any) -> HandGestureController:
    global _CONTROLLER
    with _CONTROLLER_LOCK:
        if _CONTROLLER is None:
            _CONTROLLER = HandGestureController(**kwargs)
        return _CONTROLLER
