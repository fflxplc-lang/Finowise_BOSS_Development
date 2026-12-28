"""
core/skills/web_api_adapter.py — render a public web page and return it as structured JSON.

Rendering is done by the local headless Chromium through Playwright, so no external
API key or subscription is involved.

The response uses the call-result envelope popularised by api-anything
(https://github.com/goodnight000/api-anything): ``ok``, ``class``, ``data``, ``ms``,
``reason``, ``next``, ``nextCall``, ``retry``. Only the envelope is borrowed — that
project learns and replays a site's own HTTP requests and never renders a page into
headings/tables/markdown; this module does the document decomposition instead. Field
names match so an agent consuming both does not need two error vocabularies.

Security: every request is validated before the browser starts. Only http/https is
allowed, the host must not resolve to a loopback/private/link-local/reserved address,
and internal service ports are refused. Redirect targets are re-validated because a
public URL can redirect onto the local network.
"""
from __future__ import annotations

import ipaddress
import json
import socket
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urljoin, urlparse

BASE_DIR = Path(__file__).resolve().parents[2]

ALLOWED_SCHEMES = {"http", "https"}
MAX_TEXT_CHARS = 60_000
MAX_LINKS = 500
MAX_TABLES = 25

# Playwright treats timeout=0 as "wait forever". "networkidle" is *not* the
# default: it needs 500 ms with zero in-flight requests, which live pages
# (polling, analytics, chat widgets) may never reach — combined with an
# unlimited timeout that is the one combination that can hang indefinitely.
# Callers can still ask for an unlimited wait with timeout_ms=0.
DEFAULT_TIMEOUT_MS = 30_000
DEFAULT_WAIT_UNTIL = "domcontentloaded"
WAIT_STRATEGIES = ("domcontentloaded", "networkidle", "load", "commit")

BLOCKED_PORTS = {
    22, 23, 25, 111, 135, 137, 138, 139, 389, 445, 512, 513, 514, 548,
    873, 993, 995, 1080, 1433, 1521, 2049, 2375, 2376, 3306, 3389, 5432,
    5672, 5900, 6379, 7001, 8000, 8008, 8080, 8081, 8086, 8443, 8500,
    8888, 9000, 9042, 9090, 9200, 9300, 11211, 27017,
}

_BLOCKED_HOSTNAMES = {
    "localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback",
    "metadata", "metadata.google.internal", "instance-data",
}

# Local files are never fetched through the browser: Chromium would read them
# from disk, bypassing every network-level check below.
_BLOCKED_SCHEMES = {"file"}


class SSRFBlockedError(PermissionError):
    """Raised when a URL targets a non-public or internal destination."""


class InputError(ValueError):
    """Raised when the caller supplied an unusable argument."""


# ---- envelope -------------------------------------------------------------

def _ok(data: Any, ms: int, **extra: Any) -> Dict[str, Any]:
    out = {"ok": True, "class": "ok", "tier": 2, "data": data, "ms": ms}
    out.update(extra)
    return out


def _fail(klass: str, reason: str, next_step: str, action: str, ms: int,
          retry: str = "no", **extra: Any) -> Dict[str, Any]:
    out = {
        "ok": False,
        "class": klass,          # blocked | input | error | refused
        "reason": reason,
        "next": next_step,
        "nextCall": {"action": action},
        "retry": retry,
        "ms": ms,
    }
    out.update(extra)
    return out


# ---- audit ----------------------------------------------------------------

def _audit(event_type: str, url: str, decision: str, details: str, plan_id: str = "") -> None:
    try:
        from core.policy_gate import get_policy_gate
        get_policy_gate().log_audit(
            event_type=event_type,
            command=f"web_to_api {url}"[:500],
            risk_tier="CRITICAL" if decision == "DENIED" else "MEDIUM_RISK",
            plan_id=plan_id,
            decision=decision,
            details=details,
        )
    except Exception:
        pass


# ---- SSRF validation ------------------------------------------------------

def _is_public(ip: ipaddress._BaseAddress) -> bool:
    if ip.is_private or ip.is_loopback or ip.is_link_local:
        return False
    if ip.is_multicast or ip.is_reserved or ip.is_unspecified:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return _is_public(ip.ipv4_mapped)
    return ip.is_global


def validate_url(url: str, plan_id: str = "") -> Dict[str, Any]:
    """Fail-closed SSRF check. Returns parsed parts or raises SSRFBlockedError."""

    def deny(reason: str) -> None:
        _audit("web_extraction_denied", url, "DENIED", reason, plan_id)
        raise SSRFBlockedError(reason)

    raw = (url or "").strip()
    if not raw:
        deny("No URL supplied.")

    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()
    if scheme in _BLOCKED_SCHEMES:
        deny(f"Scheme '{scheme}://' is denied; only http/https is allowed.")
    if scheme not in ALLOWED_SCHEMES:
        deny(f"Scheme '{scheme or 'none'}' not allowed; only http/https.")

    host = (parsed.hostname or "").strip().lower()
    if not host:
        deny("URL has no host.")
    if host in _BLOCKED_HOSTNAMES or host.endswith((".localhost", ".internal", ".local")):
        deny(f"Internal hostname '{host}' is denied.")

    try:
        port = parsed.port
    except ValueError:
        deny("URL has an invalid port.")
    if port is not None and port in BLOCKED_PORTS:
        deny(f"Port {port} is reserved for internal services.")

    try:
        infos = socket.getaddrinfo(
            host, port or (443 if scheme == "https" else 80), proto=socket.IPPROTO_TCP)
    except (socket.gaierror, UnicodeError) as exc:
        deny(f"Could not resolve host '{host}': {exc}")

    addresses = sorted({info[4][0] for info in infos})
    for addr in addresses:
        try:
            ip = ipaddress.ip_address(addr.split("%")[0])
        except ValueError:
            deny(f"Unparsable resolved address '{addr}'.")
        if not _is_public(ip):
            deny(f"Host '{host}' resolves to a non-public address ({addr}).")

    return {"url": raw, "host": host, "scheme": scheme, "port": port, "addresses": addresses}


def _check_final_url(final_url: str, validated: Dict[str, Any], plan_id: str = "") -> None:
    """Judge the page's own URL after redirects.

    A same-origin URL was resolved once already and cannot have become private,
    so only cross-origin redirects pay for another DNS lookup. file: is judged
    here too — a hang-free run records the final URL without calling goto, and
    that URL must not be reported as extracted.
    """
    parsed = urlparse(final_url or "")
    if parsed.scheme == validated["scheme"] and (parsed.hostname or "").lower() == validated["host"]:
        return
    if (parsed.scheme or "").lower() in _BLOCKED_SCHEMES:
        reason = f"Scheme '{parsed.scheme}://' is denied; only http/https is allowed."
        _audit("web_extraction_denied", final_url, "DENIED", reason, plan_id)
        raise SSRFBlockedError(reason)
    validate_url(final_url, plan_id)


# ---- DOM extraction -------------------------------------------------------

_EXTRACT_JS = r"""
() => {
  const meta = {};
  document.querySelectorAll('meta').forEach(m => {
    const k = m.getAttribute('name') || m.getAttribute('property') || m.getAttribute('http-equiv');
    const v = m.getAttribute('content');
    if (k && v !== null) meta[k] = v;
  });
  const heads = {h1: [], h2: [], h3: []};
  ['h1', 'h2', 'h3'].forEach(tag => {
    heads[tag] = Array.from(document.querySelectorAll(tag))
      .map(e => (e.textContent || '').trim()).filter(Boolean);
  });
  const links = [];
  const seen = new Set();
  document.querySelectorAll('a[href]').forEach(a => {
    const href = a.getAttribute('href');
    const text = (a.textContent || '').trim();
    const key = href + '\u0000' + text;
    if (href && !seen.has(key)) { seen.add(key); links.push({href, text}); }
  });
  const tables = [];
  document.querySelectorAll('table').forEach(t => {
    const headers = Array.from(t.querySelectorAll('thead th')).map(th => (th.textContent || '').trim());
    const rows = [];
    t.querySelectorAll('tr').forEach(tr => {
      const cells = Array.from(tr.querySelectorAll('td, th')).map(td => (td.textContent || '').trim());
      if (cells.length) rows.push(cells);
    });
    tables.push({headers: headers, rows: rows});
  });
  const article = document.querySelector('article, main, [role="main"]');
  return {
    title: (document.title || '').trim(),
    lang: document.documentElement.getAttribute('lang') || '',
    canonical: (document.querySelector('link[rel="canonical"]') || {}).href || '',
    description: (document.querySelector('meta[name="description"]') || {}).content || '',
    meta: meta,
    headings: heads,
    links: links,
    tables: tables,
    bodyText: document.body ? (document.body.textContent || '').replace(/\s+/g, ' ').trim() : '',
    articleText: article ? (article.textContent || '').replace(/\s+/g, ' ').trim() : ''
  };
}
"""


def _to_markdown(doc: Dict[str, Any]) -> str:
    """Compact markdown rendering: title, heading hierarchy, prose, tables."""
    lines: List[str] = []
    if doc.get("title"):
        lines.append(f"# {doc['title']}\n")
    if doc.get("description"):
        lines.append(f"_{doc['description']}_\n")
    for h2 in doc["headings"]["h2"][:50]:
        lines.append(f"## {h2}")
    for h3 in doc["headings"]["h3"][:50]:
        lines.append(f"### {h3}")
    text = doc.get("article_text") or doc.get("body_text") or ""
    if text:
        lines.append("\n" + text[:MAX_TEXT_CHARS])
    for table in doc["tables"][:5]:
        if table["headers"]:
            lines.append("\n| " + " | ".join(table["headers"]) + " |")
            lines.append("| " + " | ".join("---" for _ in table["headers"]) + " |")
            for row in table["rows"][:20]:
                lines.append("| " + " | ".join(row) + " |")
    return "\n".join(lines)


def build_document(page_url: str, raw: Dict[str, Any]) -> Dict[str, Any]:
    """Normalise the browser payload into the extractor's data shape."""
    body = (raw.get("bodyText") or "")[:MAX_TEXT_CHARS]
    article = (raw.get("articleText") or "")[:MAX_TEXT_CHARS]
    links: List[Dict[str, str]] = []
    for link in (raw.get("links") or [])[:MAX_LINKS]:
        href = link.get("href") or ""
        links.append({"href": urljoin(page_url, href), "text": link.get("text") or ""})
    tables = (raw.get("tables") or [])[:MAX_TABLES]
    headings = raw.get("headings") or {"h1": [], "h2": [], "h3": []}

    doc = {
        "url": page_url,
        "title": raw.get("title") or "",
        "lang": raw.get("lang") or "",
        "canonical": raw.get("canonical") or "",
        "description": raw.get("description") or "",
        "meta": raw.get("meta") or {},
        "headings": headings,
        "body_text": body,
        "article_text": article,
        "links": links,
        "tables": tables,
    }
    doc["markdown"] = _to_markdown(doc)
    doc["counts"] = {
        "links": len(links),
        "tables": len(tables),
        "h1": len(headings.get("h1", [])),
        "h2": len(headings.get("h2", [])),
        "h3": len(headings.get("h3", [])),
        "body_chars": len(body),
        "markdown_chars": len(doc["markdown"]),
    }
    return doc


def _coerce_timeout(value: Any) -> tuple[Optional[int], Optional[str]]:
    """Accept None (unlimited), 0 (unlimited, Playwright's convention) or a positive ms.

    Booleans are rejected because True would silently mean 1 ms.
    """
    if value is None:
        return 0, None
    if isinstance(value, bool):
        return None, "timeout_ms must be an integer, not a boolean."
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None, f"timeout_ms must be an integer or null, got {value!r}."
    if number < 0:
        return None, f"timeout_ms must be >= 0 or null (unlimited), got {number}."
    return number, None


def _resolve_plan(value: str) -> tuple[str, bool]:
    """An interactive call with no plan must not stall on Plan-ID governance."""
    if value:
        return value, False
    return f"PLAN-DIRECT-{uuid.uuid4()}", True


def _summary(doc: Dict[str, Any], requested: Optional[int], effective: Optional[int],
             plan_id: str, generated: bool) -> Dict[str, Any]:
    out = {
        "url": doc.get("url") or "",
        "title": doc.get("title") or "",
        "status": doc.get("status"),
        "counts": doc.get("counts") or {},
        "markdown": (doc.get("markdown") or "")[:20_000],
        "plan_id": plan_id,
        "timeout_ms": requested,
        "effective_timeout_ms": effective,
        "timeout_unlimited": effective is not None and effective == 0,
    }
    if generated:
        out["plan_id_generated"] = True
    return out


def extract(url: str, plan_id: str = "", wait_until: str = DEFAULT_WAIT_UNTIL,
            timeout_ms: Optional[int] = DEFAULT_TIMEOUT_MS) -> Dict[str, Any]:
    """Render `url` and return an envelope dict. Never raises for caller mistakes.

    Blocking by design: the caller owns the executor. Actions routed through the
    dashboard or the voice agent already run inside ``run_in_executor``, so an
    unlimited wait never touches the asyncio loop. That is also why the default
    timeout stays finite — an unhung call occupies one executor thread.
    """
    started = time.monotonic()

    def elapsed() -> int:
        return int((time.monotonic() - started) * 1000)

    if wait_until not in WAIT_STRATEGIES:
        return _fail("input", f"wait_until must be one of {WAIT_STRATEGIES}.",
                     "Pick a supported wait strategy.", "fix_args", elapsed())

    timeout, timeout_error = _coerce_timeout(timeout_ms)
    if timeout_error:
        return _fail("input", timeout_error, "Pass a positive millisecond value, or null for unlimited.",
                     "fix_args", elapsed())

    plan_id, generated = _resolve_plan(plan_id)
    wait_note = f" plan_id_generated={generated}" if generated else ""

    try:
        validated = validate_url(url, plan_id)
    except SSRFBlockedError as exc:
        return _fail("blocked", str(exc),
                     "Use a public http(s) URL.", "fix_args", elapsed(), tier=0, plan_id=plan_id)

    _audit("web_extraction_allowed", validated["url"], "ALLOWED",
           f"host={validated['host']} addrs={validated['addresses']} "
           f"timeout_ms={timeout} wait_until={wait_until}{wait_note}", plan_id)

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return _fail("error", "Playwright is not installed.",
                     "Install Playwright and its Chromium browser.", "install_browser",
                     elapsed(), server=True, plan_id=plan_id)

    raw: Optional[Dict[str, Any]] = None
    response = None
    final = validated["url"]
    live_url: Optional[str] = None
    try:
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(headless=True)
            except Exception as exc:
                return _fail("error", f"Chromium could not start: {exc}",
                             "Install the browser with 'playwright install chromium'.",
                             "install_browser", elapsed(), server=True, plan_id=plan_id)
            try:
                page = browser.new_page()
                # page.url can go stale once the browser closes, so the live
                # value is captured here and preferred over a later read.
                # timeout=0 waits indefinitely for the wait_until condition
                # (Playwright's convention); it is not "navigate without waiting".
                response = page.goto(validated["url"], wait_until=wait_until, timeout=timeout)
                live_url = page.url
                final = live_url or validated["url"]
                try:
                    _check_final_url(final, validated, plan_id)
                except SSRFBlockedError as exc:
                    _audit("web_extraction_denied", final, "DENIED",
                           f"Redirect from {validated['url']} blocked: {exc}", plan_id)
                    return _fail("blocked", f"Redirect blocked: {exc}",
                                 "Resolve the redirect to a public host.", "fix_args",
                                 elapsed(), tier=0, plan_id=plan_id)
                raw = page.evaluate(_EXTRACT_JS)
            finally:
                browser.close()
    except Exception as exc:
        if live_url:
            final = live_url
        _audit("web_extraction_failed", validated["url"], "ERROR",
               f"{type(exc).__name__}: {exc}", plan_id)
        return _fail("error", f"{type(exc).__name__}: {exc}",
                     "The page timed out or failed to load; check the site or pass a larger timeout_ms.",
                     "retry", elapsed(), retry="safe", plan_id=plan_id)

    if raw is None:
        _audit("web_extraction_timeout", final, "ERROR",
               f"The page did not finish loading within {timeout} ms", plan_id)
        return _fail("timeout", f"The page did not finish loading within {timeout} ms.",
                     "Pass a larger timeout_ms, or timeout_ms=0 to wait indefinitely.",
                     "retry", elapsed(), retry="safe", tier=2, plan_id=plan_id,
                     timeout_ms=timeout, effective_timeout_ms=timeout, final_url=final)

    doc = build_document(final, raw)
    doc["final_url"] = final
    status = response.status if response else None
    doc["status"] = status
    doc["ok"] = bool(response and response.ok)

    if not doc["ok"]:
        return _fail("error", f"HTTP {status}", "The site rejected the request; check the URL.",
                     "check_site", elapsed(), tier=2, data=doc, plan_id=plan_id)

    return _ok(doc, elapsed(), tier=2, plan_id=plan_id,
               timeout_ms=timeout_ms, effective_timeout_ms=timeout,
               timeout_unlimited=timeout == 0,
               **({"plan_id_generated": True} if generated else {}),
               summary=_summary(doc, timeout_ms, timeout, plan_id, generated))


def web_to_api(parameters: dict) -> str:
    url = str(parameters.get("url", "")).strip()
    plan_id = str(parameters.get("plan_id", "") or "").strip()
    wait_until = str(parameters.get("wait_until", DEFAULT_WAIT_UNTIL) or DEFAULT_WAIT_UNTIL).lower()
    timeout_raw = parameters.get("timeout_ms", DEFAULT_TIMEOUT_MS)

    if not url:
        return json.dumps(_fail("input", "No URL supplied.", "Provide a public http(s) URL.",
                                "fix_args", 0), indent=1)
    envelope = extract(url, plan_id=plan_id, wait_until=wait_until, timeout_ms=timeout_raw)
    return json.dumps(envelope, ensure_ascii=False, indent=1)


TOOL = {
    "name": "web_to_api",
    "description": (
        "Render a public web page in local headless Chromium and return structured JSON: title, meta, "
        "H1-H3 headings, article/body text, a markdown rendering, resolved links, and tables. Uses the "
        "api-anything call-result envelope (ok/class/data/ms/next/nextCall/retry) so failures carry a "
        "machine-readable class and next step. Runs off the main thread, so a slow page never freezes the "
        "assistant. No API key. Private, loopback, link-local and internal-service targets are refused."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "url": {"type": "STRING", "description": "Public http(s) URL to extract."},
            "wait_until": {"type": "STRING",
                           "description": "'domcontentloaded' (default) | 'load' | 'networkidle' | 'commit'."},
            "timeout_ms": {"type": "INTEGER",
                           "description": "Navigation timeout in milliseconds. Default 30000. "
                                          "0 or null waits indefinitely on slow pages."},
            "plan_id": {"type": "STRING",
                        "description": "Plan ID for audit correlation. Auto-generated when omitted."},
        },
        "required": ["url"],
    },
    "handler": web_to_api,
}
