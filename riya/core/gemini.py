"""
One place where the assistant's one-shot Gemini calls are made.

WHY THIS EXISTS
    The live conversation runs on the Live API and is not what this file is
    about. Everything else — reading a screenshot, parsing a flight page,
    turning a request into a shell command, working out which WhatsApp button
    answers a call — was a separate `genai.Client(...)` built at the point of
    use, with the model name written inline. Sixteen files did it, twenty-six
    times, and not one of them set a timeout.

    That is not tidiness, it is three real faults:

    NO TIMEOUT.  The SDK waits forever by default. `gemini-flash-latest` spent
    an afternoon returning 504 DEADLINE_EXCEEDED, and every one of those calls
    became an unbounded hang — measured at ten seconds of silence while a phone
    rang, and worse elsewhere, because nothing was there to give up.

    NO FALLBACK.  One hardcoded alias meant that when that alias was unwell,
    the feature was simply gone. A ladder costs nothing when the first rung
    works and saves the feature when it does not.

    NO SINGLE PLACE TO CHANGE.  A new model release meant editing sixteen files
    and hoping none were missed.

THE LIVE MODEL DOES THIS WORK, AND IT LEADS THE LADDER
    Not the user's conversation — a separate, throwaway session per call, so
    nothing a plugin asks is ever heard by the person at the microphone.

    It leads because of quota. This is a voice assistant; the Live API is the
    dependency it already has, and it draws on a different pool from the text
    models. On the free tier it is the TEXT pool that runs out, and when it does
    every side call fails and the feature behind it dies with it. Putting Live
    first means ordinary use stops spending the pool that runs dry.

    The reply arrives through output_transcription, because these models refuse
    response_modalities=["TEXT"] with a 1007 — they only speak. That sounds
    fatal for structured output and is not: the transcription is the model's own
    text of what it said, and it returned "Mum ❤ click here for contact info",
    indented Python inside markdown fences, and src/utils/helpers_v2.py
    character for character.

    It cannot carry grounding metadata, so grounded web search stays on REST.

THE LADDER, MEASURED
    Live, one throwaway session:
        connect                     0.24s
        short structured JSON       1.7 - 2.8s
        2300 characters of code     3.39s, not truncated
        three concurrent sessions   all fine, 4.77s wall clock
    REST text models, same prompt, same afternoon:
        gemini-2.5-flash-lite       0.76s   ...then 429, quota exhausted
        gemini-2.5-flash            0.80s   ...then 429
        gemini-flash-lite-latest    2.58s
        gemini-flash-latest         504, every time
    So REST is two to four times quicker while it lasts, and the whole point of
    the ladder is that it does not last. Pinned REST names sit behind Live;
    rolling `-latest` aliases sit behind those, because they were the ones
    having a bad day.

    Where the answer depends only on stable input, cache it and neither pool is
    touched twice: `plugins/_whatsapp_core.py` is the worked example — one
    request per WhatsApp language for the lifetime of the install.
"""
from __future__ import annotations

import asyncio
import contextvars
import json
import random
import re
import sys
import time
import threading
from pathlib import Path

if getattr(sys, "frozen", False):
    _BASE = Path(sys.executable).parent
else:
    _BASE = Path(__file__).resolve().parent.parent

_KEY_FILE = _BASE / "config" / "api_keys.json"

# Ladders, tried left to right. Change a model HERE and the whole app follows.
FAST = "fast"      # short classification, extraction, one-line decisions
SMART = "smart"    # reasoning, generation, long documents, images
SEARCH = "search"  # grounded search — REST only, see below

# A rung that means "ask the Live model instead", through a short throwaway
# session rather than the REST text API.
#
# WHY IT LEADS
#     This is a voice assistant: the Live API is the dependency it already has,
#     and it draws on a DIFFERENT quota pool from the text models. On the free
#     tier the text pool is the one that runs out — an afternoon of ordinary use
#     exhausts it, and when it does, every one of these side calls fails and the
#     feature behind it dies. The Live pool is untouched by that.
#
# WHAT IT COSTS, MEASURED
#     connect                      0.24s
#     short structured JSON        1.7 - 2.8s   (REST: 0.76s)
#     2300 characters of code      3.39s, not truncated
#     three concurrent sessions    all fine, 4.77s wall clock
#     So it is two to four times slower than REST when REST is available, and
#     infinitely faster than REST when REST is out of quota.
#
# THE THING WORTH KNOWING
#     These models only speak — response_modalities=["TEXT"] is refused with a
#     1007. The reply comes back through output_transcription, which sounds like
#     it would mangle anything structured. It does not: it is the model's own
#     text of what it said, and it survived "Mum ❤ click here for contact info",
#     indented Python inside markdown fences, and src/utils/helpers_v2.py
#     character for character. That is what makes this usable at all.
#
#     What it cannot carry is grounding metadata, so grounded web search stays
#     on REST — see SEARCH.
LIVE = "live"

_LADDERS = {
    FAST: (LIVE, "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite"),
    SMART: (LIVE, "gemini-3.8-flash", "gemini-3.6-flash", "gemini-2.5-flash"),
    # Grounded search needs response.candidates[...].grounding_metadata, which a
    # Live turn does not produce. REST only, and it says so rather than silently
    # returning an answer with no sources behind it.
    SEARCH: ("gemini-3.8-flash", "gemini-2.5-flash", "gemini-flash-latest", "gemini-2.5-flash-lite"),
}

# The Live model to use for one-shot calls. main.py owns the real one; this is
# only the fallback for when this module is imported without it (tests).
_LIVE_FALLBACK = "gemini-3.8-live"
_active_live_model: str | None = None


def set_live_model(model_name: str) -> None:
    """Keep the one-shot Live model synchronized with main.py's active Live model."""
    global _active_live_model
    cleaned = (model_name or "").strip()
    if cleaned:
        _active_live_model = cleaned

# How many one-shot Live sessions may exist at once.
#
# THE USER'S CONVERSATION OUTRANKS EVERY SIDE CALL.
# Nothing here can reach the microphone or the speaker — main.py has exactly one
# `.receive()` and it is bound to its own session, and audio only reaches the
# speaker through that one loop — so a side call cannot answer the user or talk
# over the reply. Verified alongside a live main session: four side calls fired
# while it was connected, each got its own answer, and the main session replied
# correctly both before and after with no errors.
#
# What a side call CAN do is take up a concurrent-session slot. That is the one
# way it could hurt the conversation, so it is capped, and a call that cannot
# get a slot quickly does not queue behind the others — it falls to the REST
# rung, which is what the ladder is for.
# Three, from the measurement: four side calls plus the conversation ran
# together without complaint, so three leaves the conversation a slot in hand
# while still covering any burst this app actually produces — tool calls run one
# after another, and the screen agent's loop is sequential.
_LIVE_SLOTS = threading.BoundedSemaphore(3)
_LIVE_SLOT_WAIT = 3.0

_ONE_SHOT_SYSTEM = (
    "You are a data-processing function, not an assistant and not in a "
    "conversation. There is no person listening to you. Produce exactly the "
    "output the request asks for and nothing else: no greeting, no "
    "acknowledgement, no 'Understood', no explanation, no closing remark, no "
    "restating of the question. If the request asks for JSON, emit only the "
    "JSON. If it asks for code, emit only the code. If it asks for one word, "
    "emit that one word. Preserve the exact spelling, punctuation, capitals "
    "and whitespace of anything you are asked to copy or return."
)

# Milliseconds. Not a preference: the API rejects anything under ten seconds
# with "Minimum allowed deadline is 10s", so this is the tightest bound it will
# accept. Callers with a long job (a whole document, a big image) pass more.
DEFAULT_TIMEOUT_MS = 10_000
MIN_TIMEOUT_MS = 10_000

_key_lock = threading.Lock()
_cached_key: str | None = None

# Per-category cooldowns and bounded retry configuration.
_COOLDOWN_SECONDS = 300              # default / quota 429 cooldown (5 min)
_COOLDOWN_UNSUPPORTED_SECONDS = 3600 # 404 / unsupported model on endpoint (1 hr)
_COOLDOWN_UNAVAILABLE_SECONDS = 60   # 503 UNAVAILABLE after bounded retries (1 min)
_COOLDOWN_TIMEOUT_SECONDS = 90       # 504 DEADLINE_EXCEEDED after bounded retries (90s)
_COOLDOWN_EMPTY_LIVE_SECONDS = 60    # repeated empty Live turn (1 min)

_MAX_RETRIES_503 = 2          # max 3 attempts total per model on transient 503
_MAX_RETRIES_504 = 1          # max 2 attempts total per model on transient 504
_MAX_RETRIES_EMPTY_LIVE = 1   # single controlled recovery attempt on empty Live turn
_MAX_INLINE_RETRY_WAIT_S = 5.0

ERR_UNAVAILABLE_503 = "UNAVAILABLE_503"
ERR_TIMEOUT_504 = "TIMEOUT_504"
ERR_QUOTA_429 = "QUOTA_429"
ERR_UNSUPPORTED_404 = "UNSUPPORTED_404"
ERR_EMPTY_RESPONSE = "EMPTY_RESPONSE"
ERR_AUTH = "AUTH_ERROR"
ERR_PERMANENT = "PERMANENT_ERROR"

_cooldown: dict[str, float] = {}
_cooldown_reasons: dict[str, str] = {}
_cool_lock = threading.Lock()


def _cool(model: str, seconds: float = _COOLDOWN_SECONDS, reason: str = "") -> None:
    dur = max(5.0, float(seconds))
    with _cool_lock:
        _cooldown[model] = time.monotonic() + dur
        if reason:
            _cooldown_reasons[model] = reason


def _cooling(model: str) -> bool:
    with _cool_lock:
        until = _cooldown.get(model, 0.0)
        if until and time.monotonic() < until:
            return True
        _cooldown.pop(model, None)
        _cooldown_reasons.pop(model, None)
        return False


def get_cooldown_status() -> dict[str, dict]:
    """Return remaining cooldown seconds and reason for each currently cooling model."""
    now = time.monotonic()
    out: dict[str, dict] = {}
    with _cool_lock:
        expired = [m for m, until in _cooldown.items() if until <= now]
        for m in expired:
            _cooldown.pop(m, None)
            _cooldown_reasons.pop(m, None)
        for m, until in _cooldown.items():
            out[m] = {
                "remaining_seconds": round(max(0.0, until - now), 1),
                "reason": _cooldown_reasons.get(m, "cooldown"),
            }
    return out


def clear_cooldowns() -> None:
    """Clear all model cooldowns (intended for tests and explicit admin resets)."""
    with _cool_lock:
        _cooldown.clear()
        _cooldown_reasons.clear()


def _parse_retry_after(exc: BaseException) -> float | None:
    """Extract Retry-After seconds from HTTP headers or error text if present."""
    resp = getattr(exc, "response", None)
    headers = getattr(resp, "headers", None) if resp is not None else getattr(exc, "headers", None)
    if headers:
        try:
            ra = headers.get("Retry-After") or headers.get("retry-after")
            if ra is not None:
                val = float(str(ra).strip())
                if val >= 0:
                    return min(val, 3600.0)
        except Exception:
            pass
    msg = str(exc or "")
    m = re.search(r"retry\s*(?:in|after)\s+([0-9]+(?:\.[0-9]+)?)\s*(?:s|sec|seconds?)", msg, re.IGNORECASE)
    if m:
        try:
            return min(float(m.group(1)), 3600.0)
        except Exception:
            pass
    m_delay = re.search(r"['\"]?retryDelay['\"]?\s*[:=]\s*['\"]?([0-9]+(?:\.[0-9]+)?)s", msg, re.IGNORECASE)
    if m_delay:
        try:
            return min(float(m_delay.group(1)), 3600.0)
        except Exception:
            pass
    return None


def classify_error(exc: BaseException) -> tuple[str, bool, float | None]:
    """Classify a Gemini exception into (category, retryable, retry_after_seconds)."""
    if is_auth_error(exc):
        return ERR_AUTH, False, None

    retry_after = _parse_retry_after(exc)
    code = getattr(exc, "code", None)
    status = str(getattr(exc, "status", "") or "").strip().upper()
    msg = str(exc or "")
    msg_up = msg.upper()
    msg_low = msg.lower()

    if code == 429 or status == "RESOURCE_EXHAUSTED" or "429" in msg_up or "RESOURCE_EXHAUSTED" in msg_up or "out of quota" in msg_low or "quota exceeded" in msg_low:
        return ERR_QUOTA_429, False, retry_after
    if (
        code == 404
        or status == "NOT_FOUND"
        or "404" in msg_up
        or "NOT_FOUND" in msg_up
        or "not found for api version" in msg_low
        or "is not supported for" in msg_low
        or "model unavailable" in msg_low
    ):
        return ERR_UNSUPPORTED_404, False, None
    if (
        code == 503
        or status == "UNAVAILABLE"
        or "503" in msg_up
        or "UNAVAILABLE" in msg_up
        or "overloaded" in msg_low
        or "high demand" in msg_low
        or "temporarily unavailable" in msg_low
    ):
        return ERR_UNAVAILABLE_503, True, retry_after
    if (
        code == 504
        or status == "DEADLINE_EXCEEDED"
        or isinstance(exc, (TimeoutError, asyncio.TimeoutError))
        or "504" in msg_up
        or "DEADLINE_EXCEEDED" in msg_up
        or "timed out" in msg_low
        or "deadline" in msg_low
    ):
        return ERR_TIMEOUT_504, True, retry_after
    if "came back empty" in msg_low or "empty response" in msg_low:
        return ERR_EMPTY_RESPONSE, True, None
    if code in (400, 403) or status in ("INVALID_ARGUMENT", "PERMISSION_DENIED"):
        return ERR_PERMANENT, False, None
    return ERR_PERMANENT, False, None


_PLACEHOLDER_MARKERS = (
    "YOUR_",
    "MY_GEMINI_API_KEY",
    "PLACEHOLDER",
    "REPLACE_ME",
    "REPLACE_WITH",
    "API_KEY_HERE",
    "GEMINI_API_KEY_HERE",
    "CHANGE_ME",
)


def is_placeholder_key(value: str | None) -> bool:
    """Return True when a credential candidate is empty or an obvious placeholder."""
    if value is None:
        return True
    cleaned = str(value).strip()
    if not cleaned:
        return True
    unquoted = cleaned.strip("\"'").strip()
    if not unquoted:
        return True
    upper = unquoted.upper()
    return any(marker in upper for marker in _PLACEHOLDER_MARKERS)


def api_key(refresh: bool = False) -> str:
    """The Gemini key from env vars or config/api_keys.json, ignoring obvious placeholders."""
    global _cached_key
    with _key_lock:
        if _cached_key is not None and not refresh:
            return _cached_key
        import os
        # 1. Check env vars (ignore empty or obvious placeholder values)
        for env_name in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
            env_k = os.environ.get(env_name)
            if env_k and not is_placeholder_key(env_k):
                _cached_key = env_k.strip()
                return _cached_key
        # 2. Check config file (ignore empty or obvious placeholder values)
        try:
            data = json.loads(_KEY_FILE.read_text(encoding="utf-8"))
            cfg_k = str(data.get("gemini_api_key") or "").strip()
            _cached_key = cfg_k if not is_placeholder_key(cfg_k) else ""
        except Exception:
            _cached_key = ""
        return _cached_key


def client(timeout_ms: int = DEFAULT_TIMEOUT_MS, key: str = ""):
    """A configured genai.Client with a deadline on it. Raises if there is no
    key, because a caller that cannot work without one should say so."""
    from google import genai
    from google.genai import types as gtypes

    key = key or api_key()
    if not key:
        raise RuntimeError("no Gemini API key is configured")
    return genai.Client(
        api_key=key,
        http_options=gtypes.HttpOptions(timeout=max(MIN_TIMEOUT_MS, int(timeout_ms))),
    )


class _Reply:
    """What a Live turn hands back, shaped like the REST response's `.text` so
    every existing call site keeps working unchanged."""

    __slots__ = ("text",)

    def __init__(self, text: str):
        self.text = text


def _live_model() -> str:
    """Whatever main.py is running, so upgrading or rotating the assistant updates this."""
    if _active_live_model:
        return _active_live_model
    for mod_name in ("main", "__main__"):
        mod = sys.modules.get(mod_name)
        m = getattr(mod, "LIVE_MODEL", None) if mod else None
        if m:
            return m
    return _LIVE_FALLBACK


def _to_live_parts(contents) -> list:
    """REST `contents` -> Live `parts`. Accepts a bare string, a list of
    strings, and the SDK's Part objects (which is how every image is passed
    here), because those are the three shapes the call sites actually use."""
    import base64

    items = contents if isinstance(contents, (list, tuple)) else [contents]
    parts = []
    for item in items:
        if isinstance(item, str):
            parts.append({"text": item})
            continue
        blob = getattr(item, "inline_data", None)
        if blob is not None:
            data = getattr(blob, "data", None)
            mime = getattr(blob, "mime_type", None) or "application/octet-stream"
            if isinstance(data, bytes):
                data = base64.b64encode(data).decode("ascii")
            parts.append({"inline_data": {"mime_type": mime, "data": data}})
            continue
        txt = getattr(item, "text", None)
        if txt:
            parts.append({"text": txt})
            continue
        if isinstance(item, dict):
            parts.append(item)
    return parts


async def _live_turn(parts: list, system: str, key: str, timeout_s: float) -> str:
    from google import genai
    from google.genai import types as gtypes

    cl = genai.Client(api_key=key, http_options={"api_version": "v1beta"})
    # Silence the persona, or it answers instead of complying.
    #
    # These are conversational models and they behave like it: asked "Reply with
    # one word: ok" a Live turn came back with "Understood." — it treated the
    # instruction as something to acknowledge rather than something to do. The
    # REST models do not, because nobody ever taught them to be in a
    # conversation. Every call through this module wants a value, not a reply,
    # so the session is told what it is before it is told what to do.
    kwargs = {
        "response_modalities": ["AUDIO"],
        "output_audio_transcription": {},
        "system_instruction": _ONE_SHOT_SYSTEM + (f"\n\n{system}" if system else ""),
    }

    cm = cl.aio.live.connect(model=_live_model(),
                             config=gtypes.LiveConnectConfig(**kwargs))
    session = await asyncio.wait_for(cm.__aenter__(), 30)
    try:
        await session.send_client_content(
            turns={"role": "user", "parts": parts}, turn_complete=True)
        chunks: list[str] = []

        async def drain():
            async for resp in session.receive():
                sc = getattr(resp, "server_content", None)
                if sc and sc.output_transcription and sc.output_transcription.text:
                    chunks.append(sc.output_transcription.text)

        await asyncio.wait_for(drain(), timeout=timeout_s)
        # The transcription can trail the audio turn by a beat; a short second
        # drain stops a reply being cut mid-token. chat_takeover learned this
        # the same way and for the same reason.
        try:
            await asyncio.wait_for(drain(), timeout=1.5)
        except asyncio.TimeoutError:
            pass
        return "".join(chunks).strip()
    finally:
        try:
            await cm.__aexit__(None, None, None)
        except Exception:
            pass


def _live_call(contents, config, timeout_ms: int, key: str):
    """One throwaway Live session, run on its own loop in its own thread.

    A dedicated thread rather than asyncio.run() on the caller's: these are
    invoked from plugin executor threads, from UI worker threads and from
    main.py's own event loop, and asyncio.run() inside a thread that already has
    a running loop raises. Its own thread has no loop to collide with, wherever
    it was called from.

    Reconnecting costs 0.24s, so nothing is kept alive between calls — no
    session lifetime cap to manage, no GoAway to handle, no shared state.
    """
    system = ""
    if config is not None:
        system = getattr(config, "system_instruction", None) or \
            (config.get("system_instruction") if isinstance(config, dict) else "") or ""

    parts = _to_live_parts(contents)
    if not parts:
        return None

    if not _LIVE_SLOTS.acquire(timeout=_LIVE_SLOT_WAIT):
        # Every slot is busy. Do not wait it out: falling to REST costs less
        # than holding a session the user's conversation might want.
        raise RuntimeError("no free Live slot — leaving them for the conversation")

    box: dict = {}

    def runner():
        try:
            box["text"] = asyncio.run(
                _live_turn(parts, str(system), key, max(10.0, timeout_ms / 1000.0)))
        except BaseException as e:                     # noqa: BLE001
            box["error"] = e

    try:
        th = threading.Thread(target=runner, daemon=True, name="gemini-live-oneshot")
        th.start()
        th.join(timeout=max(15.0, timeout_ms / 1000.0 + 20.0))
    finally:
        _LIVE_SLOTS.release()
    if "error" in box:
        raise box["error"]
    text = box.get("text")
    return _Reply(text) if text else None


AUTH_FAILURE_MESSAGE = (
    "Gemini authentication failed: API key rejected. "
    "Check Gemini credential configuration."
)
_AUTH_ERROR_REASONS = frozenset({
    "API_KEY_INVALID",
    "API_KEY_EXPIRED",
})
_AUTH_ERROR_PHRASES = (
    "api key not valid",
    "api_key_invalid",
    "api_key_expired",
    "api key expired",
    "invalid api key",
    "service account is deleted or disabled",
    "service account bound to the api key must be active",
)
_last_error_var: contextvars.ContextVar[str] = contextvars.ContextVar(
    "gemini_last_error", default=""
)
_last_diag_var: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "gemini_last_diagnostics", default=None
)


def _set_last_error(message: str) -> None:
    _last_error_var.set(message)


def _set_last_diagnostics(diag: dict) -> None:
    _last_diag_var.set(diag)


def get_last_error() -> str:
    """Return the current context's sanitized Gemini diagnostic error message, if any."""
    return _last_error_var.get()


def get_last_call_diagnostics() -> dict:
    """Return structured, secret-free diagnostics for the latest Gemini call in this context."""
    d = _last_diag_var.get()
    if not d:
        return {
            "selected_model": "",
            "provider_status": "UNKNOWN",
            "failure_category": "",
            "fallback_attempts": [],
            "cooldown_state": get_cooldown_status(),
            "final_reason": "",
        }
    out = dict(d)
    out["cooldown_state"] = get_cooldown_status()
    return out


def _extract_error_reasons(details) -> set[str]:
    reasons: set[str] = set()
    if not isinstance(details, dict):
        return reasons
    top_reason = details.get("reason")
    if isinstance(top_reason, str) and top_reason.strip():
        reasons.add(top_reason.strip().upper())
    err_obj = details.get("error")
    containers = [details]
    if isinstance(err_obj, dict):
        containers.append(err_obj)
    for container in containers:
        nested = container.get("details")
        if isinstance(nested, list):
            for item in nested:
                if isinstance(item, dict):
                    r = item.get("reason")
                    if isinstance(r, str) and r.strip():
                        reasons.add(r.strip().upper())
    return reasons


def is_auth_error(exc: BaseException) -> bool:
    """Return True only for confirmed invalid-credential / auth failures.

    Distinguishes explicit key rejection (e.g. API_KEY_INVALID, 'API key not
    valid', HTTP 401 UNAUTHENTICATED) from unrelated HTTP 400 invalid-argument
    errors, 429 rate limits, 5xx server errors, 404 model availability, and
    network/timeout errors.
    """
    code = getattr(exc, "code", None)
    status = str(getattr(exc, "status", "") or "").strip().upper()
    if code == 401 or status == "UNAUTHENTICATED":
        return True

    reasons = _extract_error_reasons(getattr(exc, "details", None))
    if reasons & _AUTH_ERROR_REASONS:
        return True

    candidates = [getattr(exc, "message", None), str(exc)]
    for raw in candidates:
        if not raw:
            continue
        low = str(raw).lower()
        if any(phrase in low for phrase in _AUTH_ERROR_PHRASES):
            return True
    return False


def call(contents, tier: str = FAST, config=None,
         timeout_ms: int = DEFAULT_TIMEOUT_MS, key: str = "",
         allow_live: bool = True, fallback_ladder: tuple[str, ...] | None = None):
    """Run one generation, walking the ladder until one answers.

    Returns the SDK's own response object, so callers that need more than the
    text — grounding metadata, candidates, usage — still get it. Returns None
    when every model on the ladder failed; the reason for each is printed, since
    a silent None during a session nobody can debug is how the original problem
    stayed hidden.
    """
    # `tier` is normally FAST or SMART. Anything else is taken to be an explicit
    # model name — screen_agent lets the user pick one in its settings — and it
    # is tried first, with the reasoning ladder behind it. So a user's choice is
    # honoured, and a user's choice that is having an outage still degrades to
    # something that answers instead of to nothing.
    if fallback_ladder is not None:
        base = tuple(m for m in fallback_ladder if allow_live or m != LIVE)
        if tier in base:
            ladder = (tier,) + tuple(m for m in base if m != tier)
        elif tier not in _LADDERS and (allow_live or tier != LIVE):
            ladder = (tier,) + tuple(m for m in base if m != tier)
        else:
            ladder = base
    else:
        ladder = _LADDERS.get(tier)
        if ladder is None:
            ladder = (tier,) + tuple(m for m in _LADDERS[SMART] if m != tier)
    if not allow_live:
        ladder = tuple(m for m in ladder if m != LIVE)

    resolved_key = key or api_key()
    if not resolved_key:
        _set_last_error("no Gemini API key is configured")
        _set_last_diagnostics({
            "selected_model": "",
            "provider_status": "NO_KEY",
            "failure_category": ERR_AUTH,
            "fallback_attempts": [],
            "final_reason": "no Gemini API key is configured",
        })
        print("[Gemini] no Gemini API key is configured")
        return None

    _set_last_error("")
    cl = None
    attempts_log: list[dict] = []
    eligible = [m for m in ladder if not _cooling(m)]
    if not eligible:
        cd = get_cooldown_status()
        shortest = min((cd[m]["remaining_seconds"] for m in ladder if m in cd), default=0.0)
        reason = f"All eligible Gemini models are in cooldown (next retry in ~{int(shortest)}s)."
        _set_last_error(reason)
        _set_last_diagnostics({
            "selected_model": "",
            "provider_status": "COOLDOWN",
            "failure_category": ERR_UNAVAILABLE_503,
            "fallback_attempts": [],
            "final_reason": reason,
        })
        print(f"[Gemini] {reason}")
        return None

    last_cat = ""
    last_reason = ""
    for model in eligible:
        max_retries = _MAX_RETRIES_EMPTY_LIVE if model == LIVE else 0
        attempt = 0
        while True:
            attempt += 1
            try:
                if model == LIVE:
                    reply = _live_call(contents, config, timeout_ms, resolved_key)
                    if reply is not None and getattr(reply, "text", "").strip():
                        _set_last_diagnostics({
                            "selected_model": _live_model(),
                            "provider_status": "LIVE" if not attempts_log else "DEGRADED",
                            "failure_category": "",
                            "fallback_attempts": attempts_log,
                            "final_reason": "ok",
                        })
                        return reply
                    raise RuntimeError("the Live turn came back empty")
                if cl is None:
                    cl = client(timeout_ms=timeout_ms, key=resolved_key)
                kwargs = {"model": model, "contents": contents}
                if config is not None:
                    kwargs["config"] = config
                resp = cl.models.generate_content(**kwargs)
                _set_last_diagnostics({
                    "selected_model": model,
                    "provider_status": "LIVE" if not attempts_log else "DEGRADED",
                    "failure_category": "",
                    "fallback_attempts": attempts_log,
                    "final_reason": "ok",
                })
                return resp
            except Exception as e:
                category, retryable, retry_after = classify_error(e)
                last_cat = category
                msg = str(e)[:180]
                last_reason = f"{model}: {category}: {msg}"
                attempts_log.append({
                    "model": model,
                    "attempt": attempt,
                    "category": category,
                    "retry_after": retry_after,
                })

                if category == ERR_AUTH:
                    _set_last_error(AUTH_FAILURE_MESSAGE)
                    _set_last_diagnostics({
                        "selected_model": model,
                        "provider_status": "AUTH_FAILED",
                        "failure_category": ERR_AUTH,
                        "fallback_attempts": attempts_log,
                        "final_reason": AUTH_FAILURE_MESSAGE,
                    })
                    print(f"[Gemini] {AUTH_FAILURE_MESSAGE}")
                    return None

                if category == ERR_QUOTA_429:
                    cool_s = max(30.0, min(retry_after or _COOLDOWN_SECONDS, 3600.0))
                    _cool(model, cool_s, reason=ERR_QUOTA_429)
                    print(f"[Gemini] {model}: out of quota — cooling down for {int(cool_s)}s")
                    break

                if category == ERR_UNSUPPORTED_404:
                    _cool(model, _COOLDOWN_UNSUPPORTED_SECONDS, reason=ERR_UNSUPPORTED_404)
                    print(f"[Gemini] {model}: model unavailable/unsupported on this endpoint — cooling down for {_COOLDOWN_UNSUPPORTED_SECONDS // 60} min")
                    break

                if category == ERR_UNAVAILABLE_503:
                    model_max_retries = _MAX_RETRIES_503
                    if retryable and (attempt - 1) < model_max_retries:
                        wait_s = retry_after if retry_after is not None else min(0.5 * (2 ** (attempt - 1)) + random.uniform(0.05, 0.25), _MAX_INLINE_RETRY_WAIT_S)
                        if wait_s <= _MAX_INLINE_RETRY_WAIT_S:
                            print(f"[Gemini] {model}: 503 UNAVAILABLE — retry {attempt}/{model_max_retries} in {wait_s:.2f}s")
                            time.sleep(wait_s)
                            continue
                        cool_s = max(30.0, min(wait_s, 3600.0))
                        _cool(model, cool_s, reason=ERR_UNAVAILABLE_503)
                        print(f"[Gemini] {model}: 503 Retry-After={int(wait_s)}s — cooling down")
                        break
                    _cool(model, retry_after or _COOLDOWN_UNAVAILABLE_SECONDS, reason=ERR_UNAVAILABLE_503)
                    print(f"[Gemini] {model}: 503 UNAVAILABLE exhausted retries — cooling down for {int(retry_after or _COOLDOWN_UNAVAILABLE_SECONDS)}s")
                    break

                if category == ERR_TIMEOUT_504:
                    model_max_retries = _MAX_RETRIES_504
                    if retryable and (attempt - 1) < model_max_retries:
                        wait_s = min(0.6 * (2 ** (attempt - 1)) + random.uniform(0.05, 0.2), _MAX_INLINE_RETRY_WAIT_S)
                        print(f"[Gemini] {model}: 504 DEADLINE_EXCEEDED — retry {attempt}/{model_max_retries} in {wait_s:.2f}s")
                        time.sleep(wait_s)
                        continue
                    _cool(model, _COOLDOWN_TIMEOUT_SECONDS, reason=ERR_TIMEOUT_504)
                    print(f"[Gemini] {model}: 504 timeout exhausted retries — cooling down for {_COOLDOWN_TIMEOUT_SECONDS}s")
                    break

                if category == ERR_EMPTY_RESPONSE and model == LIVE:
                    if (attempt - 1) < max_retries:
                        print(f"[Gemini] {model}: empty Live turn — single recovery retry")
                        time.sleep(0.25)
                        continue
                    _cool(model, _COOLDOWN_EMPTY_LIVE_SECONDS, reason=ERR_EMPTY_RESPONSE)
                    print(f"[Gemini] {model}: empty Live turn persisted — cooling down for {_COOLDOWN_EMPTY_LIVE_SECONDS}s")
                    break

                print(f"[Gemini] {model}: {category} ({type(e).__name__}): {msg[:140]}")
                break

    final_msg = last_reason or "every eligible Gemini model failed"
    # Preserve get_last_error() contract: generic non-auth provider failures stay in
    # get_last_call_diagnostics() so existing auth/fallback callers keep working cleanly.
    _set_last_diagnostics({
        "selected_model": "",
        "provider_status": "UNAVAILABLE",
        "failure_category": last_cat or ERR_PERMANENT,
        "fallback_attempts": attempts_log,
        "final_reason": final_msg,
    })
    return None


def text(contents, tier: str = FAST, config=None,
         timeout_ms: int = DEFAULT_TIMEOUT_MS, key: str = "", default: str = "") -> str:
    """`call`, reduced to the reply text. `default` when nothing answered."""
    resp = call(contents, tier=tier, config=config,
                timeout_ms=timeout_ms, key=key)
    if resp is None:
        return default
    # `resp.text` concatenates every part, reasoning included. Prefer the parts
    # that are not marked as thoughts so a reply never carries the model's
    # working-out (e.g. its own "**Heading**" section titles) to the user.
    reply = ""
    for cand in getattr(resp, "candidates", None) or []:
        for part in getattr(getattr(cand, "content", None), "parts", None) or []:
            if not getattr(part, "thought", False) and getattr(part, "text", None):
                reply += part.text
    if not reply:
        reply = getattr(resp, "text", None) or ""
    return reply.strip() or default


_JSON_DECODE_FAILED = object()


def _decode_json_from_text(candidate: str):
    """Attempt full json.loads, then scan top-level object/array delimiters via raw_decode."""
    stripped = (candidate or "").strip()
    if not stripped:
        return _JSON_DECODE_FAILED
    try:
        return json.loads(stripped)
    except Exception:
        pass

    decoder = json.JSONDecoder()
    for idx, ch in enumerate(stripped):
        if ch not in "{[":
            continue
        try:
            obj, _end = decoder.raw_decode(stripped, idx)
            return obj
        except json.JSONDecodeError:
            continue
    return _JSON_DECODE_FAILED


def as_json(contents, tier: str = FAST, config=None,
            timeout_ms: int = DEFAULT_TIMEOUT_MS, key: str = "", default=None):
    """`text`, parsed as JSON, tolerating the fences and prose a model wraps it
    in. `default` when nothing answered or the answer would not parse."""
    raw = text(contents, tier=tier, config=config, timeout_ms=timeout_ms, key=key)
    if not raw:
        return default

    # Prefer markdown-fenced payloads when present before scanning surrounding prose.
    fenced_blocks = re.findall(r"```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)```", raw)
    for block in fenced_blocks:
        parsed = _decode_json_from_text(block)
        if parsed is not _JSON_DECODE_FAILED:
            return parsed

    parsed = _decode_json_from_text(raw)
    if parsed is not _JSON_DECODE_FAILED:
        return parsed

    print("[Gemini] reply was not JSON: could not decode valid JSON payload")
    return default


def _extract_response_text(resp) -> str:
    reply = ""
    for cand in getattr(resp, "candidates", None) or []:
        for part in getattr(getattr(cand, "content", None), "parts", None) or []:
            if not getattr(part, "thought", False) and getattr(part, "text", None):
                reply += part.text
    if not reply:
        reply = getattr(resp, "text", None) or ""
    return reply.strip()


def _extract_function_calls(resp) -> list[dict]:
    calls: list[dict] = []
    for cand in getattr(resp, "candidates", None) or []:
        for part in getattr(getattr(cand, "content", None), "parts", None) or []:
            fc = getattr(part, "function_call", None)
            if fc is not None and getattr(fc, "name", None):
                raw_args = getattr(fc, "args", None)
                args_dict = dict(raw_args) if isinstance(raw_args, dict) else {}
                calls.append({"name": str(fc.name), "args": args_dict})
    return calls


def _usage_tokens(resp) -> tuple[int, int]:
    um = getattr(resp, "usage_metadata", None)
    if um is None:
        return 0, 0
    return int(getattr(um, "prompt_token_count", 0) or 0), int(getattr(um, "candidates_token_count", 0) or 0)


def call_with_tools(
    contents,
    tool_declarations: list[dict],
    executor_fn,
    system_instruction: str = "",
    tier: str = FAST,
    max_rounds: int = 5,
    timeout_ms: int = 25_000,
    on_step=None,
) -> dict:
    """Multi-turn REST function-calling loop using Gemini tool declarations.

    Routes every generation round through ``call()`` on REST-only models (skips
    the LIVE rung because Live one-shot sessions cannot carry REST tool schemas).
    Returns a dict:
        {
            "text": str,
            "tool_trace": list[dict],
            "model": str,
            "input_tokens": int,
            "output_tokens": int,
            "auth_error": str,
        }
    """
    from google.genai import types as gtypes

    # Choose REST-only ladder starting from the first non-LIVE model
    base_ladder = _LADDERS.get(tier) or _LADDERS[FAST]
    rest_ladder = tuple(m for m in base_ladder if m != LIVE) or ("gemini-2.5-flash",)

    func_decls = []
    for d in tool_declarations or []:
        if not isinstance(d, dict) or not d.get("name"):
            continue
        params = d.get("parameters") or {"type": "OBJECT", "properties": {}}
        try:
            func_decls.append(
                gtypes.FunctionDeclaration(
                    name=d["name"],
                    description=(d.get("description") or "")[:900],
                    parameters=params,
                )
            )
        except Exception:
            continue

    tools_cfg = [gtypes.Tool(function_declarations=func_decls)] if func_decls else None
    gen_cfg = gtypes.GenerateContentConfig(
        system_instruction=system_instruction or None,
        tools=tools_cfg,
    )

    # Normalize starting conversation into Content list
    if isinstance(contents, str):
        convo = [gtypes.Content(role="user", parts=[gtypes.Part.from_text(text=contents)])]
    elif isinstance(contents, list) and contents and isinstance(contents[0], gtypes.Content):
        convo = list(contents)
    elif isinstance(contents, list):
        parts = []
        for item in contents:
            if isinstance(item, str):
                parts.append(gtypes.Part.from_text(text=item))
            else:
                parts.append(item)
        convo = [gtypes.Content(role="user", parts=parts)]
    else:
        convo = [gtypes.Content(role="user", parts=[gtypes.Part.from_text(text=str(contents))])]

    tool_trace: list[dict] = []
    total_in = 0
    total_out = 0
    used_model = rest_ladder[0]
    auth_error = ""
    last_error = ""
    final_text = ""

    for round_idx in range(max(1, max_rounds)):
        resp = call(
            convo,
            tier=used_model,
            config=gen_cfg,
            timeout_ms=timeout_ms,
            allow_live=False,
            fallback_ladder=rest_ladder,
        )
        if resp is None:
            err = get_last_error()
            if err == AUTH_FAILURE_MESSAGE:
                auth_error = err
            last_error = err or f"Gemini call to '{used_model}' returned None (timeout, quota, or transient error)."
            break

        in_t, out_t = _usage_tokens(resp)
        total_in += in_t
        total_out += out_t
        model_ver = getattr(resp, "model_version", None)
        if model_ver:
            used_model = str(model_ver)

        fcalls = _extract_function_calls(resp)
        if not fcalls:
            final_text = _extract_response_text(resp)
            break

        # Append the model's function-call turn verbatim (preserves thought signatures if any)
        cand = (getattr(resp, "candidates", None) or [None])[0]
        if cand is not None and getattr(cand, "content", None) is not None:
            convo.append(cand.content)
        else:
            convo.append(
                gtypes.Content(
                    role="model",
                    parts=[gtypes.Part.from_function_call(name=c["name"], args=c["args"]) for c in fcalls],
                )
            )

        resp_parts = []
        for fc in fcalls:
            tname = fc["name"]
            targs = fc["args"]
            t0 = time.time()
            status = "success"
            verification_status = "not_applicable"
            if on_step:
                try:
                    on_step("tool_started", tname, targs, round_idx + 1)
                except Exception:
                    pass
            try:
                output = executor_fn(tname, targs)
            except TimeoutError as exc:
                output = f"Tool '{tname}' timed out: {exc}"
                status = "timeout"
            except Exception as exc:
                output = f"Tool '{tname}' error: {type(exc).__name__}: {exc}"
                status = "failed"
            dur_ms = round((time.time() - t0) * 1000, 1)
            out_str = str(output)
            out_low = out_str.lower()
            if status == "success":
                if "[status: playback_verified]" in out_low:
                    status = "success"
                    verification_status = "PLAYBACK_VERIFIED"
                elif "timed out" in out_low or "timeout" in out_low[:80]:
                    status = "timeout"
                    verification_status = "FAILED"
                elif (
                    "[status: failed]" in out_low
                    or "nahi ho saka" in out_low
                    or "not found on path" in out_low
                    or out_low.startswith(("browser error", "tool ", "failed", "rejected", "error", "browse failed", "file not found", "no file path", "could not ", "action '"))
                ):
                    status = "failed"
                    verification_status = "FAILED"
                elif "[status: not_verified]" in out_low or "not_verified" in out_low:
                    status = "not_verified"
                    verification_status = "NOT_VERIFIED"
                elif "[status: search_completed]" in out_low:
                    status = "success"
                    verification_status = "SEARCH_COMPLETED"
                elif "[status: website_opened]" in out_low:
                    status = "success"
                    verification_status = "WEBSITE_OPENED"
                elif "[status: browser_opened]" in out_low:
                    status = "warning"
                    verification_status = "BROWSER_OPENED"
            # Redact secret-looking arg keys before recording into tool_trace
            safe_args = {}
            for ak, av in (targs or {}).items():
                if any(sk in str(ak).lower() for sk in ("key", "token", "password", "secret", "auth")):
                    safe_args[ak] = "<redacted>"
                else:
                    safe_args[ak] = av
            try:
                from core.audit_logger import redact as _audit_redact
                safe_preview = str(_audit_redact(out_str[:600]))
            except Exception:
                safe_preview = out_str[:600]
            rec = {
                "round": round_idx + 1,
                "tool": tname,
                "args": safe_args,
                "status": status,
                "verification_status": verification_status,
                "duration_ms": dur_ms,
                "output_preview": safe_preview,
            }
            tool_trace.append(rec)
            if on_step:
                try:
                    on_step("tool_finished", tname, rec, round_idx + 1)
                except Exception:
                    pass
            resp_parts.append(
                gtypes.Part.from_function_response(
                    name=tname,
                    response={"result": out_str[:6000]},
                )
            )
        convo.append(gtypes.Content(role="user", parts=resp_parts))

    # If the loop finished all rounds on tool calls without emitting final prose,
    # run one final no-tools synthesis turn so we don't drop real tool outputs into DEGRADED fallback.
    if not final_text and tool_trace and not auth_error:
        final_cfg = gtypes.GenerateContentConfig(system_instruction=system_instruction or None)
        convo.append(
            gtypes.Content(
                role="user",
                parts=[gtypes.Part.from_text(text="Now provide your clear, final answer to Boss based strictly on the tool results above. Do not call any more tools.")],
            )
        )
        synth_resp = call(convo, tier=used_model, config=final_cfg, timeout_ms=timeout_ms)
        if synth_resp is not None:
            in_t, out_t = _usage_tokens(synth_resp)
            total_in += in_t
            total_out += out_t
            final_text = _extract_response_text(synth_resp)

    return {
        "text": final_text,
        "tool_trace": tool_trace,
        "model": used_model,
        "input_tokens": total_in,
        "output_tokens": total_out,
        "auth_error": auth_error,
        "last_error": last_error,
    }
