#web_search.py
import contextvars
import hashlib
import json
import sys
import threading
import time
from pathlib import Path

# ── DDG Failure Classification, Dedup & Short-TTL Negative Cache ─────────────
_DDG_EMPTY_CACHE_TTL_S = 120.0   # suppress repeating identical genuine zero-result queries
_DDG_ERROR_CACHE_TTL_S = 45.0    # short cooldown for rate_limited / blocked responses
_DDG_MAX_TRANSIENT_RETRIES = 1   # bounded retry for timeout / connection_error only
_DDG_RETRY_BACKOFF_S = 0.35

# ── Provider health (read by core/guardian.py) & the one message a user sees ──
# Search runs a ladder: DuckDuckGo (ddgs) -> Google Search grounding. A provider
# that is missing, rate-limited or failing is skipped and the next one answers.
# Exceptions are logged here, never shown: only when EVERY provider fails does
# the user get ALL_PROVIDERS_FAILED, a plain status in Hinglish.
ALL_PROVIDERS_FAILED = (
    "Abhi live web search se jawab nahi mil paya — search providers is waqt jawab nahi de rahe. "
    "Thodi der baad dobara poochiye."
)
_provider_lock = threading.Lock()
_provider_state: dict[str, dict] = {}


def _mark_provider(name: str, ok: bool, reason: str = "") -> None:
    with _provider_lock:
        _provider_state[name] = {"ok": bool(ok), "reason": str(reason or "")[:300], "at": time.time()}


def provider_health() -> dict:
    """Last known state of each search provider: {name: {ok, reason, at}}."""
    with _provider_lock:
        return {k: dict(v) for k, v in _provider_state.items()}


def _log_internal(context: str, exc: Exception | str) -> None:
    """The exact error, for Guardian and the admin's server log. Never returned to a user."""
    print(f"[WebSearch] {context}: {type(exc).__name__ + ': ' if isinstance(exc, Exception) else ''}{exc}")


_ddg_cache_lock = threading.Lock()
_ddg_neg_cache: dict[tuple[str, str], tuple[float, str]] = {}
_ddg_meta_var: contextvars.ContextVar[dict | None] = contextvars.ContextVar(
    "ddg_last_meta", default=None
)


def _ddg_query_id(query: str) -> str:
    """Return a short non-reversible hash ID for structured logs (never logs private query text)."""
    norm = " ".join((query or "").lower().split())
    return hashlib.sha256(norm.encode("utf-8", errors="replace")).hexdigest()[:10]


def _classify_ddg_error(exc: Exception) -> str:
    msg = str(exc or "").lower()
    if "no results found" in msg or "no news found" in msg or msg.strip() == "no results":
        return "no_results"
    if any(k in msg for k in ("ratelimit", "rate limit", "429", "too many requests")):
        return "rate_limited"
    if any(k in msg for k in ("403", "forbidden", "captcha", "challenge", "blocked", "bot detected")):
        return "blocked"
    if any(k in msg for k in ("timeout", "timed out", "deadline")):
        return "timeout"
    if any(k in msg for k in ("connection", "dns", "name resolution", "reset by peer", "unreachable", "ssl", "eof")):
        return "connection_error"
    if any(k in msg for k in ("invalid query", "bad request", "400")):
        return "malformed_query"
    if isinstance(exc, (ValueError, KeyError, AttributeError, IndexError, TypeError)):
        return "parser_error"
    return "provider_error"


def _ddg_cache_key(search_type: str, query: str) -> tuple[str, str]:
    return (search_type, " ".join((query or "").lower().split()))


def _ddg_cache_get(search_type: str, query: str) -> str | None:
    key = _ddg_cache_key(search_type, query)
    now = time.monotonic()
    with _ddg_cache_lock:
        item = _ddg_neg_cache.get(key)
        if not item:
            return None
        expires, status = item
        if now >= expires:
            _ddg_neg_cache.pop(key, None)
            return None
        return status


def _ddg_cache_put(search_type: str, query: str, status: str) -> None:
    ttl = _DDG_EMPTY_CACHE_TTL_S if status == "no_results" else _DDG_ERROR_CACHE_TTL_S
    key = _ddg_cache_key(search_type, query)
    with _ddg_cache_lock:
        if len(_ddg_neg_cache) > 512:
            now = time.monotonic()
            for k in [k for k, (exp, _) in _ddg_neg_cache.items() if exp <= now]:
                _ddg_neg_cache.pop(k, None)
        _ddg_neg_cache[key] = (time.monotonic() + ttl, status)


def clear_ddg_cache() -> None:
    """Clear DDG negative/dedup cache (for tests or explicit resets)."""
    with _ddg_cache_lock:
        _ddg_neg_cache.clear()


def get_last_ddg_meta() -> dict:
    """Return structured metadata from the most recent DDG call in this context."""
    m = _ddg_meta_var.get()
    return dict(m) if m else {
        "provider": "ddg",
        "search_type": "",
        "query_id": "",
        "status": "unknown",
        "retries": 0,
        "fallback_provider": "none",
        "cached": False,
        "did_text_fallback": False,
    }


def _log_ddg_event(
    search_type: str,
    query: str,
    status: str,
    retries: int = 0,
    fallback_provider: str = "none",
    cached: bool = False,
    did_text_fallback: bool = False,
) -> None:
    qid = _ddg_query_id(query)
    _ddg_meta_var.set({
        "provider": "ddg",
        "search_type": search_type,
        "query_id": qid,
        "status": status,
        "retries": retries,
        "fallback_provider": fallback_provider,
        "cached": cached,
        "did_text_fallback": did_text_fallback,
    })
    print(
        f"[WebSearch] provider=ddg type={search_type} qid={qid} "
        f"status={status} retries={retries} fallback={fallback_provider}"
        + (" cached=true" if cached else "")
    )

# ── Gemini grounding quota circuit breaker ────────────────────────────────────
# The google_search grounding tool has its own small quota, separate from plain
# generation.  Once it is spent every call returns 429 — so retrying it at the
# top of every search only adds a dead round-trip before the DDG fallback runs.
# After a quota error, skip Gemini entirely for a cooldown period.
_QUOTA_COOLDOWN_SEC  = 900          # 15 minutes
_quota_blocked_until = 0.0
_quota_lock          = threading.Lock()


def _gemini_available() -> bool:
    with _quota_lock:
        return time.monotonic() >= _quota_blocked_until


def _note_gemini_error(exc: Exception) -> None:
    """Trip the breaker when the error is a quota / rate-limit rejection."""
    global _quota_blocked_until
    msg = str(exc)
    if "429" in msg or "RESOURCE_EXHAUSTED" in msg:
        with _quota_lock:
            already = time.monotonic() < _quota_blocked_until
            _quota_blocked_until = time.monotonic() + _QUOTA_COOLDOWN_SEC
        if not already:
            print(
                "[WebSearch] Gemini grounding quota exhausted — skipping it for "
                f"{_QUOTA_COOLDOWN_SEC // 60} min and serving results from DDG."
            )


class _QuotaCooldown(RuntimeError):
    """Raised instead of calling Gemini while the quota breaker is open."""


class _GeminiAuthError(RuntimeError):
    """Raised when Gemini explicitly rejects the configured API credential."""


def _log_gemini_failure(context: str, exc: Exception) -> None:
    """Log a Gemini failure — silently when it is just the expected cooldown."""
    if isinstance(exc, _QuotaCooldown):
        return          # announced once when the breaker tripped; not a warning
    if isinstance(exc, _GeminiAuthError):
        print(f"[WebSearch] \u26a0\ufe0f {context} authentication failed ({exc}) — trying DDG fallback")
        return
    print(f"[WebSearch] \u26a0\ufe0f {context} failed ({exc}) — using DDG instead")


def _run_bounded(fn, timeout: float, label: str = "task"):
    """Run fn() in a daemon thread; return its result, or None if it overruns."""
    box = [None]

    def _run():
        try:
            box[0] = fn()
        except Exception as e:
            _log_gemini_failure(label, e)

    t = threading.Thread(target=_run, daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        print(f"[WebSearch] {label} exceeded {timeout:.0f}s — moving on")
    return box[0]

def _get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).parent
    return Path(__file__).resolve().parent.parent


BASE_DIR        = _get_base_dir()
API_CONFIG_PATH = BASE_DIR / "config" / "api_keys.json"


def _get_api_key() -> str:
    with open(API_CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)["gemini_api_key"]


def _gemini_search(query: str) -> str:
    if not _gemini_available():
        _mark_provider("google_search", False, "quota_cooldown")
        raise _QuotaCooldown("Gemini grounding is in quota cooldown")

    from core import gemini

    # Grounded search reads a live page, so it gets a longer deadline than the
    # default — but it still HAS one, and it still walks the fallback ladder.
    try:
        response = gemini.call(query, tier=gemini.SEARCH,
                               config={"tools": [{"google_search": {}}]},
                               timeout_ms=30_000)
        if response is None:
            if gemini.get_last_error() == gemini.AUTH_FAILURE_MESSAGE:
                raise _GeminiAuthError(gemini.AUTH_FAILURE_MESSAGE)
            raise RuntimeError("every Gemini model on the ladder failed")
    except Exception as e:
        _note_gemini_error(e)
        _mark_provider("google_search", False, type(e).__name__)
        raise

    text = ""
    for part in response.candidates[0].content.parts:
        if hasattr(part, "text") and part.text:
            text += part.text

    text = text.strip()
    if not text:
        raise ValueError("Gemini returned an empty response.")
    _mark_provider("google_search", True)
    return text


def _get_ddgs():
    """
    Returns the DDGS class.  The package was renamed duckduckgo-search -> ddgs;
    the legacy package's endpoints are now rejected by DuckDuckGo (news() gets a
    403 Ratelimit, text() silently returns zero results), so warn loudly if we
    end up on it instead of failing in silence.
    """
    try:
        from ddgs import DDGS
        _mark_provider("ddg", True)
        return DDGS
    except ImportError:
        pass
    try:
        from duckduckgo_search import DDGS
        print(
            "[WebSearch] ⚠️ Using the deprecated 'duckduckgo-search' package — "
            "DuckDuckGo blocks its endpoints, so every search will come back "
            "empty.  Fix with:  pip install -U ddgs"
        )
        _mark_provider("ddg", True, "legacy duckduckgo-search package")
        return DDGS
    except ImportError as e:
        # Neither package is installed: DuckDuckGo is skipped, the next provider answers,
        # and core/guardian.py raises an incident with the exact fix for an admin.
        _log_internal("DuckDuckGo unavailable (no ddgs / duckduckgo-search)", e)
        _mark_provider("ddg", False, "missing_dependency: ddgs")
        return None


def _clean_public_href(href: str) -> str:
    """Keep only real http(s) URLs; strip relative proxy/redirect paths like /go/v1/..."""
    u = str(href or "").strip()
    if u.startswith(("http://", "https://")):
        return u
    return ""


def _ddg_search(query: str, max_results: int = 6) -> list[dict]:
    cleaned = (query or "").strip()
    if not cleaned:
        _log_ddg_event("text", "", "malformed_query")
        return []

    cached_status = _ddg_cache_get("text", cleaned)
    if cached_status:
        _log_ddg_event("text", cleaned, cached_status, cached=True)
        return []

    DDGS = _get_ddgs()
    if DDGS is None:
        _log_ddg_event("text", cleaned, "missing_dependency")
        return []
    retries = 0
    while True:
        results = []
        try:
            with DDGS() as ddgs:
                for r in ddgs.text(cleaned, max_results=max_results):
                    results.append({
                        "title":   r.get("title",  ""),
                        "snippet": r.get("body",   ""),
                        "url":     _clean_public_href(r.get("href", "")),
                    })
            if not results:
                _ddg_cache_put("text", cleaned, "no_results")
                _log_ddg_event("text", cleaned, "no_results", retries=retries)
            else:
                _log_ddg_event("text", cleaned, "ok", retries=retries)
            return results
        except Exception as e:
            category = _classify_ddg_error(e)
            if category in ("timeout", "connection_error") and retries < _DDG_MAX_TRANSIENT_RETRIES:
                retries += 1
                time.sleep(_DDG_RETRY_BACKOFF_S * retries)
                continue
            if category in ("no_results", "rate_limited", "blocked"):
                _ddg_cache_put("text", cleaned, category)
            if category != "no_results":
                _mark_provider("ddg", False, category)
                _log_internal("DuckDuckGo text search failed (" + category + ")", e)
            _log_ddg_event("text", cleaned, category, retries=retries)
            return []


def _ddg_news(query: str, max_results: int = 8, fallback_to_text: bool = True) -> list[dict]:
    """DDG news search with failure classification, dedup cache, and single optional text fallback."""
    cleaned = (query or "").strip()
    if not cleaned:
        _log_ddg_event("news", "", "malformed_query")
        return []

    cached_status = _ddg_cache_get("news", cleaned)
    if cached_status:
        # Don't repeat identical news search; if genuine no_results and caller wants fallback, check text cache once.
        _log_ddg_event("news", cleaned, cached_status, cached=True, did_text_fallback=False)
        return []

    DDGS = _get_ddgs()
    if DDGS is None:
        _log_ddg_event("news", cleaned, "missing_dependency")
        return []
    retries = 0
    news_status = "no_results"
    results = []
    while True:
        results = []
        try:
            with DDGS() as ddgs:
                for r in ddgs.news(cleaned, max_results=max_results):
                    results.append({
                        "title":   r.get("title",  ""),
                        "snippet": r.get("body",   ""),
                        "url":     _clean_public_href(r.get("url", "")),
                        "source":  r.get("source", ""),
                    })
            news_status = "ok" if results else "no_results"
            break
        except Exception as e:
            category = _classify_ddg_error(e)
            if category in ("timeout", "connection_error") and retries < _DDG_MAX_TRANSIENT_RETRIES:
                retries += 1
                time.sleep(_DDG_RETRY_BACKOFF_S * retries)
                continue
            news_status = category
            break

    if results:
        _log_ddg_event("news", cleaned, "ok", retries=retries)
        return results

    if news_status in ("no_results", "rate_limited", "blocked"):
        _ddg_cache_put("news", cleaned, news_status)

    # Stop repeated news -> text loops on rate_limited / blocked / malformed queries.
    if fallback_to_text and news_status == "no_results":
        text_results = _ddg_search(cleaned, max_results=max_results)
        t_status = get_last_ddg_meta().get("status", "unknown")
        _ddg_meta_var.set({
            "provider": "ddg",
            "search_type": "news",
            "query_id": _ddg_query_id(cleaned),
            "status": "ok" if text_results else t_status,
            "retries": retries,
            "fallback_provider": "ddg_text",
            "cached": False,
            "did_text_fallback": True,
        })
        return text_results

    _log_ddg_event("news", cleaned, news_status, retries=retries, did_text_fallback=False)
    return []


def _format_ddg(query: str, results: list[dict]) -> str:
    if not results:
        return f"No results found for: {query}"

    lines = [f"Search results for: {query}\n"]
    for i, r in enumerate(results, 1):
        if r.get("title"):   lines.append(f"{i}. {r['title']}")
        if r.get("snippet"): lines.append(f"   {r['snippet']}")
        if r.get("url"):     lines.append(f"   Source: {r['url']}")
        lines.append("")
    return "\n".join(lines).strip()


def _format_news(query: str, results: list[dict]) -> str:
    if not results:
        return f"No news found for: {query}"

    lines = [f"Latest news: {query}\n"]
    for i, r in enumerate(results, 1):
        title = r.get("title", "")
        if not title:
            continue
        src = f"  [{r['source']}]" if r.get("source") else ""
        lines.append(f"{i}. {title}{src}")
        if r.get("snippet"):
            lines.append(f"   {r['snippet'][:140]}")
        if r.get("url"):
            lines.append(f"   {r['url']}")
        lines.append("")
    return "\n".join(lines).strip()


# ── Briefing helper ────────────────────────────────────────────────────────────

def _gemini_headlines(n: int = 5) -> tuple[list[str], str]:
    """
    Fetches current headlines via Gemini grounded search.
    Optimised for speed: minimal prompt + strict token cap.
    Returns (headline_list, raw_text_for_display).
    """
    import re
    from core import gemini

    response = gemini.call(
        f"Current world news: {n} headlines. Numbered list, titles only.",
        tier=gemini.SEARCH,
        config={"tools": [{"google_search": {}}]},
        timeout_ms=30_000,
    )
    if response is None:
        return [], ""

    raw = ""
    for part in response.candidates[0].content.parts:
        if hasattr(part, "text") and part.text:
            raw += part.text

    headlines = []
    for line in raw.strip().split("\n"):
        line = line.strip()
        if not line:
            continue
        # Only accept lines that begin with a number — skips preamble/closing sentences
        if not re.match(r'^[\d]+[.\)\-]', line):
            continue
        clean = re.sub(r'^[\d]+[.\)\-]\s*', '', line)
        clean = re.sub(r'^\*+\s*',          '', clean).strip()
        if clean and len(clean) > 10:
            headlines.append(clean)

    return headlines[:n], raw.strip()


# ── Modes ──────────────────────────────────────────────────────────────────────

def _ddg_failed_since(t0: float) -> bool:
    """DuckDuckGo itself failed (missing, rate-limited, blocked) during THIS search — not merely found nothing."""
    d = provider_health().get("ddg") or {}
    return d.get("ok") is False and float(d.get("at") or 0) >= t0


def _empty_answer(query: str, kind: str = "results", t0: float = 0.0) -> str:
    """Nothing came back. Honest about why: no matches, or no provider could answer."""
    if _ddg_failed_since(t0 or (time.time() - 120)):
        return ALL_PROVIDERS_FAILED
    return f"No {kind} found for: {query}"


def _format_fallback_with_auth(auth_error: str, query: str, results: list[dict], kind: str = "results") -> str:
    """The grounded provider refused its credential: log that for the admin, answer from DuckDuckGo."""
    _log_internal("Google Search grounding credential rejected", auth_error)
    if not results:
        return _empty_answer(query, kind)
    return _format_ddg(query, results)

def _search(query: str) -> str:
    """Default search ladder: DuckDuckGo first, Google Search grounding when DDG is missing,
    rate-limited, failing or empty. Exceptions are logged, never returned."""
    t0 = time.time()
    results = _run_bounded(lambda: _ddg_search(query), timeout=8.0, label="DDG search") or []
    if results:
        return _format_ddg(query, results)
    try:
        return _gemini_search(query)
    except _GeminiAuthError as auth_exc:
        _log_gemini_failure("Google Search grounding", auth_exc)
    except Exception as e:
        _log_gemini_failure("Google Search grounding", e)
    return _empty_answer(query, "results", t0)


def _news(query: str) -> str:
    """
    DDG first, Gemini as backup.

    The old version raced both backends in parallel and kept the first answer.
    That burned one google_search grounding call on *every* news request —
    including the startup briefing — even when DDG had already won the race.
    Grounding has a small quota, so it ran dry after a handful of launches and
    then 429'd for everything else (research/compare), which are the modes that
    actually need a synthesised answer.

    DDG news returns in well under a second and gives raw headlines, which is
    exactly what the briefing wants, so it goes first and Gemini is only touched
    when DDG comes back empty.
    """
    gemini_query = f"latest news today: {query}" if query else "top world news today"
    ddg_query    = query if query else "world news today"

    t0 = time.time()

    def _ddg_attempt() -> str:
        return _format_news(ddg_query, _ddg_news(ddg_query, max_results=8))

    text = _run_bounded(_ddg_attempt, timeout=5.0, label="DDG news")
    if text and len(text) > 60 and not text.startswith("No news found"):
        return text

    auth_err_holder = [""]

    def _gemini_news_attempt() -> str:
        try:
            return _gemini_search(gemini_query)
        except _GeminiAuthError as auth_exc:
            auth_err_holder[0] = str(auth_exc)
            raise

    text = _run_bounded(_gemini_news_attempt, timeout=6.0, label="Gemini news")
    if text and len(text) > 60:
        return text
    if auth_err_holder[0]:
        _log_internal("Google Search grounding credential rejected (news)", auth_err_holder[0])
    return _empty_answer(query, "news", t0)


def _is_safe_public_url(url: str) -> tuple[bool, str]:
    """Basic SSRF guard for autonomous web fetching."""
    import ipaddress
    import socket
    from urllib.parse import urlparse

    parsed = urlparse((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        return False, "Only http:// and https:// URLs are allowed."
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False, "URL has no valid hostname."
    if host in ("localhost", "localhost.localdomain"):
        return False, "Refusing to fetch localhost URL via web_search."
    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
                return False, f"Refusing to fetch non-public address ({ip})."
    except socket.gaierror:
        return False, f"Could not resolve hostname '{host}'."
    except Exception:
        pass
    return True, ""


def _fetch_and_extract_page(url: str, max_chars: int = 5000, timeout: float = 8.0) -> dict:
    """Fetch a public webpage and extract clean title, text, headings, and links."""
    import requests
    from bs4 import BeautifulSoup

    ok, reason = _is_safe_public_url(url)
    if not ok:
        return {"url": url, "error": reason}
    try:
        resp = requests.get(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
            },
            timeout=timeout,
            allow_redirects=True,
        )
        ok_final, reason_final = _is_safe_public_url(resp.url)
        if not ok_final:
            return {"url": resp.url, "error": reason_final}
        resp.raise_for_status()
        ctype = (resp.headers.get("content-type") or "").lower()
        if "text" not in ctype and "html" not in ctype and "json" not in ctype and "xml" not in ctype:
            return {"url": resp.url, "error": f"Unsupported content type: {ctype}"}
        raw = resp.text[:250_000]
        if "json" in ctype:
            return {"url": resp.url, "title": resp.url, "text": raw[:max_chars], "headings": []}
        soup = BeautifulSoup(raw, "html.parser")
        for tag in soup(["script", "style", "noscript", "svg", "nav", "footer", "header", "aside"]):
            tag.decompose()
        title = (soup.title.string.strip() if soup.title and soup.title.string else "")[:200]
        headings = [h.get_text(" ", strip=True)[:120] for h in soup.find_all(["h1", "h2", "h3"])[:10]]
        text = " ".join(soup.get_text(" ", strip=True).split())
        return {
            "url": resp.url,
            "title": title,
            "headings": [h for h in headings if h],
            "text": text[:max_chars],
        }
    except Exception as e:
        return {"url": url, "error": f"{type(e).__name__}: {e}"}


def _browse(url_or_query: str, summarize: bool = False) -> str:
    """Real webpage fetch + extraction (and optional Gemini summary)."""
    target = (url_or_query or "").strip()
    if not target.startswith(("http://", "https://")):
        # Auto-pick top DDG URL if user passed a topic instead of a URL
        hits = _ddg_search(target, max_results=1)
        if not hits or not hits[0].get("url"):
            return f"Could not find a URL to browse for: {target}"
        target = hits[0]["url"]

    page = _fetch_and_extract_page(target, max_chars=6000)
    if page.get("error"):
        _log_internal("Browse failed for " + str(target), str(page.get("error")))
        return f"Yeh page abhi khul nahi paya: {target}"

    header = f"📄 {page.get('title') or target}\nSource: {page['url']}"
    if summarize:
        try:
            from core import gemini
            if gemini.api_key():
                summary = gemini.text(
                    f"Summarize the key facts, numbers, and takeaways from this webpage in concise bullet points.\n\n"
                    f"Title: {page.get('title')}\nURL: {page['url']}\n\nContent:\n{page['text'][:5000]}",
                    tier=gemini.FAST,
                    timeout_ms=20000,
                    default="",
                )
                if summary:
                    return f"{header}\n\n{summary}"
        except Exception:
            pass

    parts = [header]
    if page.get("headings"):
        parts.append("Headings: " + " | ".join(page["headings"][:8]))
    parts.append("\n" + page.get("text", "")[:3500])
    return "\n".join(parts)


def _research(query: str) -> str:
    """
    Multi-step deep research:
    1) Try Gemini grounded search if available.
    2) Otherwise search DDG, fetch & extract content from top 3 real webpages,
       and synthesize a structured analytical summary with source citations.
    """
    research_query = (
        f"Comprehensive, detailed analytical explanation of: {query}. "
        "Include background context, verified key facts/numbers, current state, comparison points, and sources."
    )
    auth_error = ""
    try:
        return _gemini_search(research_query)
    except _GeminiAuthError as auth_exc:
        auth_error = str(auth_exc)
        _log_gemini_failure("Gemini research", auth_exc)
    except Exception as e:
        _log_gemini_failure("Gemini research", e)

    results = _ddg_search(query, max_results=6)
    if not results:
        if auth_error:
            _log_internal("Google Search grounding credential rejected (research)", auth_error)
        return _empty_answer(query, "research results")

    # Fetch top 3 pages in parallel-bounded fashion (max ~10s each) for real depth
    extracted: list[dict] = []
    for r in results[:3]:
        u = r.get("url") or ""
        if u.startswith(("http://", "https://")):
            page = _fetch_and_extract_page(u, max_chars=2400, timeout=6.0)
            if not page.get("error") and page.get("text"):
                extracted.append(page)

    if extracted and not auth_error:
        try:
            from core import gemini
            if gemini.api_key():
                corpus = "\n\n".join(
                    f"[Source {i}: {p.get('title') or p['url']}]\nURL: {p['url']}\n{p['text']}"
                    for i, p in enumerate(extracted, 1)
                )
                synth = gemini.text(
                    f"Analyze and answer the research query using ONLY the extracted sources below. "
                    f"Provide structured headings, key numbers/facts, pros/cons or trends if relevant, "
                    f"and cite source URLs honestly. Never invent numbers.\n\nQuery: {query}\n\n{corpus}",
                    tier=gemini.SMART,
                    timeout_ms=25000,
                    default="",
                )
                if synth:
                    return f"DEEP RESEARCH REPORT — {query}\n{'─' * 48}\n{synth}"
        except Exception:
            pass

    lines = []
    lines.append(f"DEEP RESEARCH SOURCES — {query}")
    lines.append("─" * 48)
    for i, r in enumerate(results[:5], 1):
        lines.append(f"{i}. {r.get('title', '')}")
        if r.get("snippet"):
            lines.append(f"   {r['snippet']}")
        if r.get("url"):
            lines.append(f"   Source: {r['url']}")
    if extracted:
        lines.append("\nEXTRACTED PAGE HIGHLIGHTS:")
        for p in extracted:
            lines.append(f"\n▸ {p.get('title') or p['url']} ({p['url']})")
            lines.append("  " + p["text"][:600] + ("..." if len(p["text"]) > 600 else ""))
    return "\n".join(lines)


def _price(query: str) -> str:
    """Product price lookup — searches for current market prices."""
    price_query = f"current price of {query} — how much does it cost today"
    try:
        return _gemini_search(price_query)
    except _GeminiAuthError as auth_exc:
        _log_gemini_failure("Gemini price", auth_exc)
        results = _ddg_search(f"{query} price buy", max_results=6)
        return _format_fallback_with_auth(str(auth_exc), query, results)
    except Exception as e:
        _log_gemini_failure("Gemini price", e)
        results = _ddg_search(f"{query} price buy", max_results=6)
        return _format_ddg(query, results)


def _compare(items: list[str], aspect: str) -> str:
    query = (
        f"Compare {', '.join(items)} in terms of {aspect}. "
        "Give specific facts and data."
    )
    auth_error = ""
    try:
        return _gemini_search(query)
    except _GeminiAuthError as auth_exc:
        auth_error = str(auth_exc)
        _log_gemini_failure("Gemini compare", auth_exc)
    except Exception as e:
        _log_gemini_failure("Gemini compare", e)

    all_results: dict[str, list] = {}
    for item in items:
        try:
            all_results[item] = _ddg_search(f"{item} {aspect}", max_results=3)
        except Exception:
            all_results[item] = []

    has_any = any(all_results.get(item) for item in items)
    if auth_error:
        _log_internal("Google Search grounding credential rejected (compare)", auth_error)
    if not has_any:
        return _empty_answer(", ".join(items), "comparison results")

    lines = []
    lines.extend([f"Comparison — {aspect.upper()}", "─" * 40])
    for item in items:
        lines.append(f"\n▸ {item}")
        for r in all_results.get(item, [])[:2]:
            if r.get("snippet"):
                lines.append(f"  • {r['snippet']}")
            if r.get("url"):
                lines.append(f"    {r['url']}")
    return "\n".join(lines)


# ── Public entry point ─────────────────────────────────────────────────────────

def web_search(
    parameters:     dict,
    response=None,
    player=None,
    session_memory=None,
) -> str:
    params = parameters or {}
    query  = params.get("query", "").strip()
    mode   = params.get("mode",  "search").lower().strip()
    items  = params.get("items", [])
    aspect = params.get("aspect", "general").strip() or "general"

    if not query and not items:
        return "Please provide a search query."

    if items and mode not in ("compare",):
        mode = "compare"

    if player:
        player.write_log(f"[Search:{mode}] {query or ', '.join(items)}")

    print(f"[WebSearch] 🔍 mode={mode!r}  query={query!r}")

    try:
        if mode == "compare" and items:
            return _compare(items, aspect)
        if mode == "browse":
            return _browse(params.get("url") or query, summarize=False)
        if mode == "summarize":
            return _browse(params.get("url") or query, summarize=True)
        if mode == "news":
            return _news(query)
        if mode == "research":
            return _research(query)
        if mode == "price":
            return _price(query)
        return _search(query)

    except Exception as e:
        _log_internal("All backends failed (mode=" + mode + ")", e)
        return ALL_PROVIDERS_FAILED


# ── Tool declaration (auto-discovered by core/action_loader.py) ──────────────
TOOL = {
    "name": "web_search",
    "description": "Searches, browses, and analyzes the web. Use for ANY question about current facts, URLs, events, prices, or research topics — always prefer this over guessing. Modes: 'search' (default), 'browse' (fetch & extract a URL), 'summarize' (fetch & summarize a URL), 'news' (latest headlines), 'research' (multi-source fetch + analytical synthesis), 'price' (product cost lookup), 'compare' (side-by-side comparison).",
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "query": {
                "type": "STRING",
                "description": "Search query, topic, or URL (for browse/summarize)"
            },
            "url": {
                "type": "STRING",
                "description": "Explicit http(s) URL for browse or summarize mode"
            },
            "mode": {
                "type": "STRING",
                "description": "search | browse | summarize | news | research | price | compare"
            },
            "items": {
                "type": "ARRAY",
                "items": {
                    "type": "STRING"
                },
                "description": "Items to compare (compare mode)"
            },
            "aspect": {
                "type": "STRING",
                "description": "Comparison aspect: price | specs | reviews | features"
            }
        },
        "required": [
            "query"
        ]
    },
    "handler": web_search,
}
