"""
tests/test_web_api_adapter.py — native Web-to-API adapter.

Verifies:
  1. Extraction: heading/link/table/text/markdown assembly and envelope shape,
     using a mocked browser so assertions never depend on a live site.
  2. SSRF: loopback, private, link-local, file://, blocked ports, redirect abuse.
  3. Audit: every allow and every denial lands in security.db auth_events.
"""
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from core.policy_gate import get_policy_gate
from core.skills.web_api_adapter import (
    DEFAULT_TIMEOUT_MS,
    SSRFBlockedError,
    _to_markdown,
    build_document,
    extract,
    validate_url,
    web_to_api,
)
import security.database as _security_db_mod


def get_security_db():
    return _security_db_mod.get_security_db()

PLAN = "PLAN-20261111-4f8a92"
PUBLIC = {"url": "https://docs.example.com/widget", "host": "docs.example.com",
          "scheme": "https", "port": None, "addresses": ["93.184.216.34"]}

# A DOM payload shaped exactly like the page.evaluate() contract.
MOCK_DOM = {
    "title": "Widget Docs — Build a Widget",
    "lang": "en",
    "canonical": "https://docs.example.com/widget",
    "description": "How to build a widget",
    "meta": {"name: description": "How to build a widget", "property: og:type": "article"},
    "headings": {
        "h1": ["Build a Widget"],
        "h2": ["Install", "Configure", "Deploy"],
        "h3": ["Step 1", "Step 2"],
    },
    "links": [
        {"href": "/install", "text": "Install guide"},
        {"href": "https://github.com/example/widget", "text": "Source"},
    ],
    "tables": [
        {"headers": ["Option", "Default"], "rows": [["--port", "8080"], ["--debug", "false"]]},
    ],
    "bodyText": "Install the widget. Configure it. Deploy it.",
    "articleText": "Install the widget. Configure it. Deploy it. This is the article body.",
}


def _mock_playwright(dom, final_url="https://docs.example.com/widget", status=200, ok=True):
    """Build a sync_playwright context manager stand-in returning `dom` from evaluate()."""
    page = MagicMock()
    page.url = final_url
    # The adapter prefers the first read of page.url, so it must already be a
    # string: an auto-created MagicMock child would be captured as truthy.
    page.evaluate.return_value = dom
    page.goto.return_value = MagicMock(status=status, ok=ok)
    browser = MagicMock()
    browser.new_page.return_value = page
    chromium = MagicMock()
    chromium.launch.return_value = browser
    pw = MagicMock()
    pw.chromium = chromium
    cm = MagicMock()
    cm.__enter__.return_value = pw
    cm.__exit__.return_value = False
    factory = MagicMock(return_value=cm)
    return factory, chromium, page


class TestExtraction(unittest.TestCase):
    """Extraction logic against a fixed DOM — no network."""

    def setUp(self):
        self.gate = get_policy_gate()
        self.gate.clear_audit_log()

    def test_build_document_normalises_fields(self):
        doc = build_document("https://docs.example.com/widget", MOCK_DOM)
        self.assertEqual(doc["title"], "Widget Docs — Build a Widget")
        self.assertEqual(doc["headings"]["h1"], ["Build a Widget"])
        self.assertEqual(len(doc["headings"]["h2"]), 3)
        self.assertEqual(doc["counts"]["links"], 2)
        self.assertEqual(doc["counts"]["tables"], 1)
        self.assertIn("article body", doc["article_text"])
        # relative hrefs are resolved against the page URL
        self.assertEqual(doc["links"][0]["href"], "https://docs.example.com/install")

    def test_markdown_contains_headings_and_table(self):
        md = build_document("https://docs.example.com/widget", MOCK_DOM)["markdown"]
        self.assertIn("# Widget Docs", md)
        self.assertIn("## Install", md)
        self.assertIn("### Step 1", md)
        self.assertIn("| Option | Default |", md)
        self.assertIn("| --port | 8080 |", md)

    def test_extract_returns_envelope(self):
        factory, _chromium, _page = _mock_playwright(MOCK_DOM)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url",
                   return_value={"url": "https://docs.example.com/widget",
                                 "host": "docs.example.com", "scheme": "https",
                                 "port": None, "addresses": ["93.184.216.34"]}):
            result = extract("https://docs.example.com/widget", PLAN)
        self.assertEqual(set(result) >= {"ok", "class", "tier", "data", "ms"}, True)
        self.assertTrue(result["ok"])
        self.assertEqual(result["class"], "ok")
        self.assertEqual(result["data"]["title"], MOCK_DOM["title"])
        self.assertIsInstance(result["ms"], int)

    def test_envelope_shape_matches_api_anything_contract(self):
        """Field names match the reference envelope so agents need one vocabulary."""
        factory, _c, _p = _mock_playwright(MOCK_DOM)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url",
                   return_value={"url": "https://docs.example.com/widget",
                                 "host": "docs.example.com", "scheme": "https",
                                 "port": None, "addresses": ["93.184.216.34"]}):
            ok_result = extract("https://docs.example.com/widget", PLAN)
        blocked = extract("http://127.0.0.1/", PLAN)

        self.assertTrue({"ok", "class", "data", "ms"} <= set(ok_result))
        self.assertTrue({"ok", "class", "reason", "next", "nextCall", "retry", "ms"} <= set(blocked))
        self.assertEqual(blocked["nextCall"]["action"], "fix_args")
        # The tier vocabulary of the reference envelope.
        self.assertIn(ok_result["tier"], (1, 2, 3))

    def test_http_error_maps_to_failed_envelope(self):
        factory, _c, _p = _mock_playwright(MOCK_DOM, status=404, ok=False)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url",
                   return_value={"url": "https://docs.example.com/gone",
                                 "host": "docs.example.com", "scheme": "https",
                                 "port": None, "addresses": ["93.184.216.34"]}):
            result = extract("https://docs.example.com/gone", PLAN)
        self.assertFalse(result["ok"])
        self.assertIn("404", result["reason"])

    def test_invalid_wait_strategy_is_input_error(self):
        result = extract("https://example.com/", PLAN, wait_until="sometime")
        self.assertEqual(result["class"], "input")
        self.assertFalse(result["ok"])


class TestSSRFDenial(unittest.TestCase):
    """Every non-public destination is refused before a browser starts."""

    DENIED = [
        "http://127.0.0.1/",
        "http://127.0.0.1:8000/admin",
        "http://localhost/",
        "http://localhost:3000/",
        "http://10.0.0.1/",
        "http://10.255.255.254/",
        "http://172.16.0.1/",
        "http://172.31.255.255/",
        "http://192.168.0.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/",
        "http://0.0.0.0/",
        "file:///C:/Windows/win.ini",
        "gopher://example.com/",
        "http://example.com:6379/",
        "http://example.com:27017/",
        "http://metadata.google.internal/",
    ]

    def test_denied_targets_raise(self):
        for url in self.DENIED:
            with self.assertRaises(SSRFBlockedError, msg=f"{url} must be refused"):
                validate_url(url, PLAN)

    def test_denied_targets_return_blocked_envelope_without_browser(self):
        factory = MagicMock()
        with patch("playwright.sync_api.sync_playwright", factory):
            for url in ("http://127.0.0.1/", "file:///etc/passwd", "http://192.168.1.10/"):
                result = extract(url, PLAN)
                self.assertFalse(result["ok"])
                self.assertEqual(result["class"], "blocked")
                self.assertEqual(result["tier"], 0)
        factory.assert_not_called()

    def test_public_ip_literals_pass_validation(self):
        parsed = validate_url("http://93.184.216.34/", PLAN)
        self.assertEqual(parsed["addresses"], ["93.184.216.34"])

    def test_redirect_to_private_is_blocked(self):
        """A public URL that redirects onto the LAN is refused after navigation."""
        factory, _c, _p = _mock_playwright(MOCK_DOM, final_url="http://127.0.0.1/secret")
        with patch("playwright.sync_api.sync_playwright", factory):
            result = extract("https://93.184.216.34/", PLAN)
        self.assertFalse(result["ok"])
        self.assertEqual(result["class"], "blocked")
        self.assertIn("Redirect", result["reason"])


class TestAuditLogging(unittest.TestCase):
    """Allows and denials are recorded in security.db auth_events."""

    def setUp(self):
        get_policy_gate().clear_audit_log()

    def _count(self, event_type):
        with get_security_db().get_connection() as conn:
            return conn.execute(
                "SELECT COUNT(*) FROM auth_events WHERE event_type=?", (event_type,)).fetchone()[0]

    def test_denial_is_audited_to_sqlite(self):
        before = self._count("web_extraction_denied")
        web_to_api({"url": "http://169.254.169.254/latest/meta-data/", "plan_id": PLAN})
        self.assertGreater(self._count("web_extraction_denied"), before)

    def test_allow_is_audited_to_sqlite(self):
        before = self._count("web_extraction_allowed")
        factory, _c, _p = _mock_playwright(MOCK_DOM)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url",
                   return_value={"url": "https://docs.example.com/widget",
                                 "host": "docs.example.com", "scheme": "https",
                                 "port": None, "addresses": ["93.184.216.34"]}):
            extract("https://docs.example.com/widget", PLAN)
        self.assertGreater(self._count("web_extraction_allowed"), before)

    def test_audit_row_carries_plan_id_and_decision(self):
        web_to_api({"url": "http://10.1.2.3/", "plan_id": PLAN})
        with get_security_db().get_connection() as conn:
            row = conn.execute(
                "SELECT username, status, details FROM auth_events "
                "WHERE event_type='web_extraction_denied' ORDER BY id DESC LIMIT 1").fetchone()
        self.assertIn(PLAN, row["username"])
        self.assertEqual(row["status"], "DENIED")
        self.assertIn("10.1.2.3", row["details"])

    def test_tool_handler_returns_json_string(self):
        out = web_to_api({"url": "http://127.0.0.1/", "plan_id": PLAN})
        parsed = json.loads(out)
        self.assertFalse(parsed["ok"])
        self.assertEqual(parsed["class"], "blocked")


class TestTimeoutGovernance(unittest.TestCase):
    """timeout_ms is caller-controlled; 0/None means wait indefinitely."""

    def setUp(self):
        get_policy_gate().clear_audit_log()

    def _extract(self, **kwargs):
        factory, _c, page = _mock_playwright(MOCK_DOM)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url", return_value=dict(PUBLIC)):
            result = extract("https://docs.example.com/widget", PLAN, **kwargs)
        return result, page

    def test_default_timeout_is_finite(self):
        result, page = self._extract()
        self.assertEqual(page.goto.call_args.kwargs["timeout"], DEFAULT_TIMEOUT_MS)
        self.assertEqual(result["effective_timeout_ms"], DEFAULT_TIMEOUT_MS)
        self.assertFalse(result["timeout_unlimited"])

    def test_zero_and_none_report_unlimited(self):
        for value in (0, None):
            result, page = self._extract(timeout_ms=value)
            # Playwright returns None for an unlimited navigation.
            self.assertEqual(page.goto.call_args.kwargs["timeout"], 0, value)
            self.assertTrue(result["ok"], value)
            self.assertTrue(result["timeout_unlimited"], value)
            self.assertEqual(result["effective_timeout_ms"], 0, value)

    def test_explicit_timeout_is_forwarded(self):
        _result, page = self._extract(timeout_ms=120_000)
        self.assertEqual(page.goto.call_args.kwargs["timeout"], 120_000)

    def test_invalid_timeouts_are_input_errors_without_browser(self):
        factory = MagicMock()
        with patch("playwright.sync_api.sync_playwright", factory):
            for bad in (-1, "soon", True):
                result = extract("https://93.184.216.34/", PLAN, timeout_ms=bad)
                self.assertFalse(result["ok"], bad)
                self.assertEqual(result["class"], "input", bad)
        factory.assert_not_called()

    def test_file_scheme_after_unlimited_navigation_is_blocked(self):
        """A local page loaded by goto, or reached by redirect, is refused before inspection."""
        factory, _c, page = _mock_playwright(MOCK_DOM, final_url="file:///C:/Windows/win.ini")
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url", return_value=dict(PUBLIC)):
            result = extract("https://docs.example.com/widget", PLAN, timeout_ms=0)
        self.assertEqual(result["class"], "blocked")
        self.assertIn("file://", result["reason"])
        page.evaluate.assert_not_called()

    def test_unlimited_timeout_still_catches_redirect_onto_lan(self):
        """timeout=0 means wait, not trust: the final URL is re-validated for real."""
        factory, _c, page = _mock_playwright(MOCK_DOM, final_url="http://192.168.1.9/admin")
        with patch("playwright.sync_api.sync_playwright", factory):
            result = extract("https://93.184.216.34/", PLAN, timeout_ms=0)
        self.assertEqual(result["class"], "blocked")
        self.assertIn("192.168.1.9", result["reason"])
        page.evaluate.assert_not_called()

    def test_timeout_failure_does_not_inspect_partial_dom(self):
        """A hung navigation reports its URL but never evaluates a half-loaded DOM."""
        page = MagicMock()
        page.url = "https://docs.example.com/widget"
        page.goto.side_effect = TimeoutError("Timeout 30000ms exceeded.")
        browser = MagicMock()
        browser.new_page.return_value = page
        cm = MagicMock()
        cm.__enter__.return_value.chromium.launch.return_value = browser
        factory = MagicMock(return_value=cm)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url", return_value=dict(PUBLIC)):
            result = extract("https://docs.example.com/widget", PLAN)
        self.assertFalse(result["ok"])
        self.assertEqual(result["class"], "error")
        self.assertEqual(result["retry"], "safe")
        page.evaluate.assert_not_called()
        with get_security_db().get_connection() as conn:
            row = conn.execute(
                "SELECT username, status FROM auth_events WHERE event_type='web_extraction_failed' "
                "ORDER BY id DESC LIMIT 1").fetchone()
        self.assertIn(PLAN, row["username"])
        self.assertEqual(row["status"], "ERROR")

    def test_unlimited_call_in_worker_thread_leaves_loop_responsive(self):
        """The extractor blocks its own thread only; the asyncio loop keeps running."""
        import asyncio
        import threading
        import time

        started, release = threading.Event(), threading.Event()

        def slow_goto(*_a, **_kw):
            started.set()
            release.wait(5)
            raise TimeoutError("held")

        factory, _c, page = _mock_playwright(MOCK_DOM)
        page.goto.side_effect = slow_goto

        async def scenario():
            with patch("playwright.sync_api.sync_playwright", factory), \
                 patch("core.skills.web_api_adapter.validate_url", return_value=dict(PUBLIC)):
                work = asyncio.get_running_loop().run_in_executor(
                    None, lambda: extract("https://docs.example.com/widget", PLAN, timeout_ms=0))
                await asyncio.get_running_loop().run_in_executor(None, started.wait, 5)
                ticks = 0
                for _ in range(20):
                    await asyncio.sleep(0.01)
                    ticks += 1
                release.set()
                return await work, ticks

        result, ticks = asyncio.run(scenario())
        self.assertEqual(ticks, 20, "event loop stalled while extraction was blocked")
        self.assertFalse(result["ok"])


class TestDirectPlanId(unittest.TestCase):
    """A chat call with no plan_id must not stall on Plan-ID governance."""

    def setUp(self):
        get_policy_gate().clear_audit_log()

    def _last_allowed_row(self):
        with get_security_db().get_connection() as conn:
            return conn.execute(
                "SELECT username, details FROM auth_events "
                "WHERE event_type='web_extraction_allowed' ORDER BY id DESC LIMIT 1").fetchone()

    def test_omitted_plan_id_generates_direct_plan(self):
        factory, _c, _p = _mock_playwright(MOCK_DOM)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url", return_value=dict(PUBLIC)):
            out = json.loads(web_to_api({"url": "https://docs.example.com/widget"}))
        self.assertTrue(out["ok"])
        self.assertTrue(out["plan_id_generated"])
        self.assertRegex(out["plan_id"], r"^PLAN-DIRECT-[0-9a-f\-]{36}$")
        self.assertIn(out["plan_id"], self._last_allowed_row()["username"])
        # The in-memory audit entry keeps the full detail string.
        details = get_policy_gate().get_audit_log()[-1]["details"]
        self.assertIn("plan_id_generated=True", details)

    def test_supplied_plan_id_is_used_verbatim(self):
        factory, _c, _p = _mock_playwright(MOCK_DOM)
        with patch("playwright.sync_api.sync_playwright", factory), \
             patch("core.skills.web_api_adapter.validate_url", return_value=dict(PUBLIC)):
            out = json.loads(web_to_api({"url": "https://docs.example.com/widget", "plan_id": PLAN}))
        self.assertEqual(out["plan_id"], PLAN)
        self.assertNotIn("plan_id_generated", out)

    def test_denial_carries_generated_plan_id(self):
        """The fallback ID reaches the denial audit too, so every attempt is traceable."""
        result = extract("http://10.0.0.1/")
        self.assertEqual(result["class"], "blocked")
        self.assertRegex(result["plan_id"], r"^PLAN-DIRECT-")
        with get_security_db().get_connection() as conn:
            row = conn.execute(
                "SELECT username FROM auth_events WHERE event_type='web_extraction_denied' "
                "ORDER BY id DESC LIMIT 1").fetchone()
        self.assertIn(result["plan_id"], row["username"])

    def test_tool_definition_exposes_new_options(self):
        from core.skills.web_api_adapter import TOOL
        props = TOOL["parameters"]["properties"]
        self.assertIn("timeout_ms", props)
        self.assertIn("domcontentloaded", props["wait_until"]["description"])
        self.assertIn("Auto-generated", props["plan_id"]["description"])


class TestRegistryIntegration(unittest.TestCase):
    def test_web_to_api_is_registered(self):
        from core.action_loader import discover_actions
        reg = discover_actions(PROJECT_ROOT / "actions", logger=lambda _m: None)
        self.assertTrue(reg.has("web_to_api"))

    def test_intent_routes_to_web_to_api(self):
        from core.intelligence.intent_understanding import IntentUnderstanding
        intent = IntentUnderstanding().parse("extract API from https://docs.example.com/widget")
        self.assertEqual(intent.primary_domain, "web_extract")
        self.assertEqual(intent.target_entities.get("tool"), "web_to_api")
        self.assertEqual(intent.target_entities.get("url"), "https://docs.example.com/widget")

    def test_intent_routes_api_anything_phrase(self):
        from core.intelligence.intent_understanding import IntentUnderstanding
        intent = IntentUnderstanding().parse("convert site to json via api-anything")
        self.assertEqual(intent.primary_domain, "web_extract")


if __name__ == "__main__":
    unittest.main()
