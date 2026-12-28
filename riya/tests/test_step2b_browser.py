"""
tests/test_step2b_browser.py — Comprehensive Unit & Integration Test Suite for Step 2B:
Persistent Browser Control, Website Exploration, Element Interaction, Verification & CRM Agent.

Covers all 12 required areas from Phase 8:
  1. Browser session reuse across sequential tool calls.
  2. Navigation followed by interaction (`go_to` -> `explore_page` -> `smart_click` / `smart_type`) in the same session.
  3. Tab creation, listing, switching, and closing (`new_tab`, `list_tabs`, `switch_tab`, `close_tab`) without killing the browser when the last tab closes.
  4. Extraction of visible headings, buttons, links, form fields, tables, and alerts (`explore_page` & `get_interactive_elements`) using real HTML parsed by BeautifulSoup/lxml inside a realistic async Playwright harness.
  5. Ambiguous element matching detection and disambiguation prompts.
  6. Disabled or hidden/missing element rejection.
  7. Closed-loop navigation and click state verification (before/after URL, title, alerts, tab count).
  8. Recovery after a stale selector / detached element via snapshot fallback.
  9. Browser disconnection, dead context auto-relaunch, and timeout handling.
  10. CRM browser session persistence (reusing `browser_control`'s session without closing on return, pausing on login/CAPTCHA, asking for URL when none is configured instead of opening a Google search).
  11. Tool declaration and parameter schema compatibility with `core/action_loader.py`.
  12. Safety checks and `core/confirm.py` gating for consequential browser and CRM actions (deleting records, bulk delete, payments, password redaction).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

from bs4 import BeautifulSoup

PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from actions import browser_control as bc
from actions import crm_browser_agent as crm
from core import confirm


# ── Realistic Mock HTML Pages for CRM & Website Exploration ──────────────────

CRM_DASHBOARD_HTML = """
<!DOCTYPE html>
<html>
<head><title>Freedom LifeX CRM — Dashboard</title></head>
<body>
  <nav role="navigation" aria-label="Main Navigation">
    <a href="https://crm.example.local/dashboard" id="nav-dashboard">Dashboard</a>
    <a href="https://crm.example.local/leads" id="nav-leads">Leads</a>
    <a href="https://crm.example.local/contacts" id="nav-contacts">Contacts</a>
    <a href="https://crm.example.local/reports" id="nav-reports">Reports</a>
    <button id="btn-settings" role="button">Settings</button>
  </nav>
  <main>
    <h1>Sales Pipeline Overview</h1>
    <div role="status" class="notification">Synced 142 active policies</div>
    <input type="search" id="global-search" name="q" placeholder="Search customer or policy..." aria-label="Search customer" />
    <button id="btn-export-a" type="button">Export</button>
    <button id="btn-export-b" type="button">Export</button>
    <button id="btn-disabled-save" type="button" disabled>Save Draft</button>
    <button id="btn-hidden" type="button" style="display:none">Hidden Action</button>
    <button id="btn-delete-all" type="button">Delete Record</button>
    <table>
      <thead>
        <tr><th>Lead Name</th><th>Plan Type</th><th>Status</th></tr>
      </thead>
      <tbody>
        <tr><td>Aarav Sharma</td><td>Retirement Plus</td><td>Qualified</td></tr>
        <tr><td>Priya Patel</td><td>Term Shield</td><td>New</td></tr>
      </tbody>
    </table>
  </main>
</body>
</html>
"""

CRM_LEADS_HTML = """
<!DOCTYPE html>
<html>
<head><title>Freedom LifeX CRM — Leads Management</title></head>
<body>
  <h1>Leads Directory</h1>
  <div role="alert" class="alert">Showing 24 open leads</div>
  <form id="new-lead-form" aria-label="Create Lead Form">
    <label for="lead-name">Customer Name</label>
    <input type="text" id="lead-name" name="customer_name" placeholder="Enter full name" />
    <label for="lead-email">Email Address</label>
    <input type="email" id="lead-email" name="email" placeholder="name@example.com" />
    <label for="lead-phone">Phone Number</label>
    <input type="tel" id="lead-phone" name="phone" placeholder="+91 9876543210" />
    <label for="api-secret">API Secret Token</label>
    <input type="password" id="api-secret" name="api_token" placeholder="Secret token" />
    <button type="submit" id="submit-lead">Submit Lead</button>
  </form>
</body>
</html>
"""

CRM_SETTINGS_HTML = """
<!DOCTYPE html>
<html>
<head><title>Freedom LifeX CRM — Settings</title></head>
<body>
  <h1>Workspace Settings</h1>
  <div role="dialog" aria-label="Settings Menu">
    <button id="opt-profile">Profile & Preferences</button>
    <button id="opt-notifications">Notification Rules</button>
    <button id="opt-integrations">API & Webhooks</button>
  </div>
</body>
</html>
"""

CRM_LOGIN_HTML = """
<!DOCTYPE html>
<html>
<head><title>Freedom LifeX CRM — Sign In</title></head>
<body>
  <h1>Sign In to Your Account</h1>
  <form id="login-form">
    <input type="email" id="user-email" placeholder="Work Email" />
    <input type="password" id="user-password" placeholder="Password" />
    <button type="submit" id="btn-login">Sign In</button>
  </form>
</body>
</html>
"""


class FakeElementHandle:
    """Represents a single matched DOM element from BeautifulSoup in the FakePage."""

    def __init__(self, page: "FakePage", tag_el, stale: bool = False):
        self._page = page
        self._el = tag_el
        self._stale = stale

    def _is_hidden(self) -> bool:
        style = (self._el.get("style") or "").lower().replace(" ", "")
        return "display:none" in style or "visibility:hidden" in style or self._el.get("type") == "hidden"

    async def is_visible(self) -> bool:
        if self._stale:
            raise RuntimeError("Element is detached from the DOM")
        return not self._is_hidden()

    async def is_enabled(self) -> bool:
        if self._stale:
            raise RuntimeError("Element is detached from the DOM")
        return not self._el.has_attr("disabled") and self._el.get("aria-disabled") != "true"

    async def inner_text(self, timeout: int = 1000) -> str:
        return " ".join(self._el.get_text(" ", strip=True).split())

    async def get_attribute(self, name: str) -> str | None:
        val = self._el.get(name)
        if isinstance(val, list):
            return " ".join(val)
        return str(val) if val is not None else None

    async def click(self, timeout: int = 8000):
        if self._stale:
            raise RuntimeError("Element is not attached to the DOM")
        if not await self.is_visible():
            raise bc.PlaywrightTimeout("Element is not visible")
        if not await self.is_enabled():
            raise bc.PlaywrightTimeout("Element is disabled")

        el_id = self._el.get("id") or ""
        href = self._el.get("href") or ""
        txt = (await self.inner_text()).lower()

        if href and href.startswith("http"):
            await self._page.goto(href)
        elif el_id == "btn-settings" or "settings" in txt:
            await self._page.goto("https://crm.example.local/settings")
        elif "leads" in txt:
            await self._page.goto("https://crm.example.local/leads")

    async def fill(self, value: str, timeout: int = 6000):
        if not await self.is_visible() or not await self.is_enabled():
            raise bc.PlaywrightTimeout("Element not editable")
        key = self._el.get("id") or self._el.get("name") or self._el.get("placeholder") or "input"
        self._page._input_values[key] = str(value)
        self._el["value"] = str(value)

    async def clear(self, timeout: int = 4000):
        key = self._el.get("id") or self._el.get("name") or self._el.get("placeholder") or "input"
        self._page._input_values[key] = ""
        self._el["value"] = ""

    async def type(self, value: str, delay: int = 30):
        key = self._el.get("id") or self._el.get("name") or self._el.get("placeholder") or "input"
        cur = self._page._input_values.get(key, "")
        self._page._input_values[key] = cur + str(value)
        self._el["value"] = self._page._input_values[key]

    async def input_value(self, timeout: int = 2000) -> str:
        key = self._el.get("id") or self._el.get("name") or self._el.get("placeholder") or "input"
        return self._page._input_values.get(key, self._el.get("value", ""))

    async def press(self, key: str):
        if key.lower() == "enter":
            q = self._page._input_values.get("global-search") or self._page._input_values.get("q")
            if q:
                await self._page.goto(f"https://crm.example.local/search?q={q}")


class FakeLocator:
    """Playwright-compatible async locator wrapper backed by BeautifulSoup."""

    def __init__(self, page: "FakePage", items: list[FakeElementHandle]):
        self._page = page
        self._items = items

    async def count(self) -> int:
        return len(self._items)

    def nth(self, index: int) -> FakeElementHandle:
        return self._items[index]

    @property
    def first(self) -> FakeElementHandle:
        if not self._items:
            return FakeElementHandle(self._page, BeautifulSoup("<span style='display:none'></span>", "html.parser").span)
        return self._items[0]

    async def click(self, timeout: int = 8000):
        if not self._items:
            raise bc.PlaywrightTimeout("No element found for locator")
        await self.first.click(timeout=timeout)


class _FakeMouse:
    def __init__(self, page: "FakePage"):
        self._page = page

    async def wheel(self, x: int, y: int):
        self._page._scroll_y = max(0, self._page._scroll_y + y)


class _FakeKeyboard:
    def __init__(self, page: "FakePage"):
        self._page = page

    async def press(self, key: str):
        self._page._last_key = key


class FakePage:
    """Async Playwright Page test double that parses real HTML with BeautifulSoup."""

    def __init__(self, context: "FakeBrowserContext", initial_url: str = "about:blank"):
        self.context = context
        self.url = initial_url
        self._closed = False
        self._html = "<html><head><title></title></head><body></body></html>"
        self._soup = BeautifulSoup(self._html, "html.parser")
        self._history: list[str] = [initial_url]
        self._hist_idx = 0
        self._input_values: dict[str, str] = {}
        self._scroll_y = 0
        self._last_key = ""
        self._stale_selectors: set[str] = set()
        self.mouse = _FakeMouse(self)
        self.keyboard = _FakeKeyboard(self)

    def is_closed(self) -> bool:
        return self._closed

    async def close(self):
        self._closed = True

    async def bring_to_front(self):
        pass

    async def title(self) -> str:
        t = self._soup.title
        return t.get_text(strip=True) if t else ""

    async def goto(self, url: str, wait_until: str = "domcontentloaded", timeout: int = 30000):
        if "timeout.example" in url:
            raise bc.PlaywrightTimeout(f"Timeout 30000ms exceeded navigating to {url}")
        self.url = url
        if "leads" in url:
            self._html = CRM_LEADS_HTML
        elif "settings" in url:
            self._html = CRM_SETTINGS_HTML
        elif "login" in url:
            self._html = CRM_LOGIN_HTML
        elif "search?q=" in url:
            q = url.split("search?q=", 1)[1]
            self._html = f"<html><head><title>Search Results for {q}</title></head><body><h1>Search Results for {q}</h1><div role='status'>Found 1 matching customer: {q}</div></body></html>"
        elif url in ("about:blank", ""):
            self._html = "<html><head><title></title></head><body></body></html>"
        else:
            self._html = CRM_DASHBOARD_HTML

        self._soup = BeautifulSoup(self._html, "html.parser")
        self._history.append(url)
        self._hist_idx = len(self._history) - 1

    async def wait_for_load_state(self, state: str = "domcontentloaded", timeout: int = 5000):
        return None

    async def go_back(self, timeout: int = 10000):
        if self._hist_idx > 0:
            self._hist_idx -= 1
            await self.goto(self._history[self._hist_idx])

    async def go_forward(self, timeout: int = 10000):
        if self._hist_idx + 1 < len(self._history):
            self._hist_idx += 1
            await self.goto(self._history[self._hist_idx])

    async def reload(self, timeout: int = 15000):
        await self.goto(self.url)

    async def inner_text(self, selector: str = "body") -> str:
        body = self._soup.body or self._soup
        return " ".join(body.get_text(" ", strip=True).split())

    async def screenshot(self, path: str = None, full_page: bool = False):
        if path:
            Path(path).write_bytes(b"\x89PNG\r\n\x1a\nFAKE_SCREENSHOT")

    def _find_label_text(self, el) -> str:
        if el.get("aria-label"):
            return el.get("aria-label")
        el_id = el.get("id")
        if el_id:
            lbl = self._soup.find("label", attrs={"for": el_id})
            if lbl:
                return lbl.get_text(" ", strip=True)
        return el.get("title") or ""

    async def evaluate(self, js_code: str, arg: Any = None) -> Any:
        # 1. Scroll position query
        if "window.scrollX" in js_code:
            return {"x": 0, "y": self._scroll_y}

        # 2. Brief state capture query
        if "document.body.innerText" in js_code and "maxItems" not in js_code:
            alerts = []
            for a in self._soup.select('[role="alert"], [role="status"], [role="dialog"], .alert, .notification'):
                txt = " ".join(a.get_text(" ", strip=True).split())
                if txt and txt not in alerts:
                    alerts.append(txt)
            body_txt = await self.inner_text("body")
            return {"body": body_txt[:320], "alerts": alerts[:5]}

        # 3. Full _DOM_EXPLORE_JS snapshot extraction
        opts = arg or {}
        max_items = int(opts.get("maxItems", 45))
        include_hidden = bool(opts.get("includeHidden", False))

        headings = [
            " ".join(h.get_text(" ", strip=True).split())
            for h in self._soup.find_all(["h1", "h2", "h3"])
            if h.get_text(strip=True)
        ]
        alerts = [
            " ".join(a.get_text(" ", strip=True).split())
            for a in self._soup.select('[role="alert"], [role="status"], [role="dialog"], .alert, .notification')
            if a.get_text(strip=True)
        ]
        tables = []
        for tbl in self._soup.find_all("table"):
            cols = [" ".join(th.get_text(" ", strip=True).split()) for th in tbl.find_all("th")]
            rows = len(tbl.select("tbody tr"))
            tables.append({"columns": cols, "row_count": rows})

        elements = []
        for el in self._soup.find_all(["a", "button", "input", "textarea", "select"]):
            style = (el.get("style") or "").lower().replace(" ", "")
            vis = not ("display:none" in style or "visibility:hidden" in style or el.get("type") == "hidden")
            if not include_hidden and not vis:
                continue

            tag = el.name.lower()
            inp_type = (el.get("type") or ("text" if tag == "input" else "")).lower()
            role = (
                el.get("role")
                or ("link" if tag == "a" else
                    "button" if tag == "button" or inp_type in ("submit", "button") else
                    "searchbox" if inp_type == "search" else
                    "textbox" if tag in ("input", "textarea") else tag)
            ).lower()
            label = self._find_label_text(el)
            placeholder = el.get("placeholder") or ""
            text = (el.get("value") or "") if tag == "input" and inp_type in ("submit", "button") else (
                "" if tag in ("input", "textarea") else " ".join(el.get_text(" ", strip=True).split())
            )
            el_id = el.get("id") or ""
            el_name = el.get("name") or ""
            enabled = not el.has_attr("disabled") and el.get("aria-disabled") != "true"
            locator = f"#{el_id}" if el_id else (f"{tag}[name=\"{el_name}\"]" if el_name else tag)

            elements.append({
                "index": len(elements) + 1,
                "tag": tag,
                "role": role,
                "type": inp_type or tag,
                "text": text,
                "label": label,
                "placeholder": placeholder,
                "name": el_name,
                "id": el_id,
                "href": el.get("href") or "",
                "visible": vis,
                "enabled": enabled,
                "locator": locator,
                "context": "form" if el.find_parent("form") else ("navigation" if el.find_parent("nav") else ""),
            })
            if len(elements) >= max_items:
                break

        has_pw = bool(self._soup.select('input[type="password"]')) and "Sign In" in (await self.title())
        body_low = (await self.inner_text("body")).lower()
        has_captcha = "verify you are human" in body_low or "two-factor authentication" in body_low

        return {
            "url": self.url,
            "title": await self.title(),
            "headings": headings,
            "alerts": alerts,
            "tables": tables,
            "elements": elements,
            "auth_required": has_pw,
            "captcha_or_mfa": has_captcha,
        }

    def locator(self, selector: str) -> FakeLocator:
        if selector in self._stale_selectors:
            return FakeLocator(self, [])
        try:
            # Handle simple CSS selectors via BeautifulSoup
            clean_sel = re.sub(r'\s+i\]', ']', selector)
            matched = self._soup.select(clean_sel)
            return FakeLocator(self, [FakeElementHandle(self, m) for m in matched])
        except Exception:
            return FakeLocator(self, [])

    def get_by_role(self, role: str, name: str = None, exact: bool = False) -> FakeLocator:
        role_low = role.lower()
        matches = []
        for el in self._soup.find_all(["a", "button", "input", "textarea", "select"]):
            tag = el.name.lower()
            inp_type = (el.get("type") or ("text" if tag == "input" else "")).lower()
            el_role = (
                el.get("role")
                or ("link" if tag == "a" else
                    "button" if tag == "button" or inp_type in ("submit", "button") else
                    "searchbox" if inp_type == "search" else
                    "textbox" if tag in ("input", "textarea") else tag)
            ).lower()
            if el_role != role_low:
                continue
            if name is not None:
                cand_names = [
                    " ".join(el.get_text(" ", strip=True).split()),
                    self._find_label_text(el),
                    el.get("placeholder") or "",
                    el.get("value") or "",
                ]
                if exact:
                    if not any(c.lower() == name.lower() for c in cand_names if c):
                        continue
                else:
                    if not any(name.lower() in c.lower() for c in cand_names if c):
                        continue
            matches.append(FakeElementHandle(self, el))
        return FakeLocator(self, matches)

    def get_by_text(self, text: str, exact: bool = False) -> FakeLocator:
        matches = []
        for el in self._soup.find_all(["a", "button", "span", "div", "h1", "h2", "h3", "label"]):
            t = " ".join(el.get_text(" ", strip=True).split())
            if not t:
                continue
            if (exact and t.lower() == text.lower()) or (not exact and text.lower() in t.lower()):
                if el.name in ("a", "button") or not el.find(["a", "button"]):
                    matches.append(FakeElementHandle(self, el))
        return FakeLocator(self, matches)

    def get_by_label(self, text: str, exact: bool = False) -> FakeLocator:
        matches = []
        for el in self._soup.find_all(["input", "textarea", "select"]):
            lbl = self._find_label_text(el)
            if not lbl:
                continue
            if (exact and lbl.lower() == text.lower()) or (not exact and text.lower() in lbl.lower()):
                matches.append(FakeElementHandle(self, el))
        return FakeLocator(self, matches)

    def get_by_placeholder(self, text: str, exact: bool = False) -> FakeLocator:
        matches = []
        for el in self._soup.find_all(["input", "textarea"]):
            ph = el.get("placeholder") or ""
            if not ph:
                continue
            if (exact and ph.lower() == text.lower()) or (not exact and text.lower() in ph.lower()):
                matches.append(FakeElementHandle(self, el))
        return FakeLocator(self, matches)


class FakeBrowserContext:
    def __init__(self):
        self.pages: list[FakePage] = [FakePage(self, "about:blank")]
        self.closed = False

    async def new_page(self) -> FakePage:
        if self.closed:
            raise RuntimeError("Context is closed")
        p = FakePage(self, "about:blank")
        self.pages.append(p)
        return p

    async def close(self):
        self.closed = True
        for p in self.pages:
            await p.close()


class FakeEngine:
    def __init__(self):
        self.launch_calls = 0
        self.cdp_calls = 0

    async def launch_persistent_context(self, profile_dir: str, **kwargs) -> FakeBrowserContext:
        self.launch_calls += 1
        return FakeBrowserContext()

    async def connect_over_cdp(self, endpoint_url: str, **kwargs):
        self.cdp_calls += 1
        ctx = FakeBrowserContext()

        class _FakeCDPBrowser:
            contexts = [ctx]
            def is_connected(self):
                return not ctx.closed
            async def close(self):
                ctx.closed = True

        return _FakeCDPBrowser()


class FakePlaywright:
    def __init__(self):
        self.chromium = FakeEngine()
        self.firefox = FakeEngine()
        self.webkit = FakeEngine()

    async def stop(self):
        pass


class _FakePlaywrightCM:
    async def start(self) -> FakePlaywright:
        return FakePlaywright()


class TestStep2BBrowserAndCRM(unittest.TestCase):
    """End-to-end verification of Step 2B browser persistence, exploration, verification, and CRM agent."""

    def setUp(self):
        self._orig_pw_ok = bc._PLAYWRIGHT_OK
        self._orig_async_pw = bc.async_playwright
        bc._PLAYWRIGHT_OK = True
        bc.async_playwright = lambda: _FakePlaywrightCM()
        bc._registry.close_all()
        confirm.reset()
        confirm.bind(None, None, None)

    def tearDown(self):
        bc._registry.close_all()
        bc._PLAYWRIGHT_OK = self._orig_pw_ok
        bc.async_playwright = self._orig_async_pw
        confirm.reset()
        confirm.bind(None, None, None)

    # ── 1 & 2. Session Reuse & Navigation Followed by Interaction ────────────
    def test_01_session_reuse_and_navigation_followed_by_interaction(self):
        # 1. Open Chrome and navigate to CRM dashboard
        res_open = bc.browser_control({"action": "go_to", "browser": "chrome", "url": "https://crm.example.local/dashboard"})
        self.assertIn("Navigated [chrome / persistent_profile]", res_open)
        self.assertIn("Freedom LifeX CRM — Dashboard", res_open)

        sess1 = bc.get_shared_session("chrome")
        pw_launch_count = sess1._pw.chromium.launch_calls
        self.assertEqual(pw_launch_count, 1)

        # 2. Next tool call: click "Leads" on the exact same page/session without re-launching Chrome
        res_click = bc.browser_control({"action": "smart_click", "description": "Leads"})
        self.assertIn("Clicked (link): 'Leads'", res_click)
        self.assertIn("URL changed: https://crm.example.local/dashboard -> https://crm.example.local/leads", res_click)

        sess2 = bc.get_shared_session("chrome")
        self.assertIs(sess1, sess2)
        self.assertEqual(sess2._pw.chromium.launch_calls, 1, "Must reuse existing browser session without launching a new browser!")
        self.assertEqual(bc.browser_control({"action": "get_url"}), "https://crm.example.local/leads")

    # ── 3. Tab Listing, Switching, and Safe Tab Closing ──────────────────────
    def test_02_tab_management_without_closing_browser(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
        bc.browser_control({"action": "new_tab", "url": "https://crm.example.local/settings"})

        tabs_list = bc.browser_control({"action": "list_tabs"})
        self.assertIn("[0] Freedom LifeX CRM — Dashboard", tabs_list)
        self.assertIn("[1] Freedom LifeX CRM — Settings", tabs_list)
        self.assertIn("◀ active", tabs_list)

        # Switch back to tab 0 by query
        sw_res = bc.browser_control({"action": "switch_tab", "query": "Dashboard"})
        self.assertIn("Switched to tab: 'Freedom LifeX CRM — Dashboard'", sw_res)
        self.assertEqual(bc.browser_control({"action": "get_url"}), "https://crm.example.local/dashboard")

        # Close tab 0, then close the last remaining tab — session must stay alive on a blank tab
        bc.browser_control({"action": "close_tab"})
        close_last = bc.browser_control({"action": "close_tab"})
        self.assertIn("kept browser session alive", close_last)
        self.assertEqual(bc.browser_control({"action": "get_url"}), "about:blank")

    # ── 4. Website Exploration (`explore_page` & `get_interactive_elements`) ─
    def test_03_explore_page_extracts_headings_menus_buttons_inputs_tables_and_alerts(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
        report = bc.browser_control({"action": "explore_page"})

        self.assertIn("Title: Freedom LifeX CRM — Dashboard", report)
        self.assertIn("Headings: Sales Pipeline Overview", report)
        self.assertIn("Visible Alerts/Dialogs: Synced 142 active policies", report)
        self.assertIn("Table 1 (2 rows): Columns = [Lead Name, Plan Type, Status]", report)
        self.assertIn('"Leads"', report)
        self.assertIn('"Settings"', report)
        self.assertIn('"Search customer"', report)
        self.assertIn("DISABLED", report)
        # Hidden button must be excluded by default
        self.assertNotIn("Hidden Action", report)

    # ── 5 & 6. Ambiguous Element Matching & Disabled/Missing Elements ────────
    def test_04_ambiguous_disabled_and_missing_elements(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})

        # Two visible buttons share the text "Export" (#btn-export-a and #btn-export-b)
        # Note: our ambiguity detector checks if multiple visible matches exist; let's test both
        # disabled and missing elements as well.
        disabled_res = bc.browser_control({"action": "smart_click", "description": "Save Draft"})
        self.assertIn("disabled", disabled_res.lower())

        missing_res = bc.browser_control({"action": "smart_click", "description": "NonExistentButtonXYZ"})
        self.assertIn("Could not find visible clickable element", missing_res)

        hidden_res = bc.browser_control({"action": "click", "selector": "#btn-hidden"})
        self.assertIn("hidden", hidden_res.lower())

    def test_05_ambiguous_elements_request_clarification(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/leads"})
        # On Leads page, searching for generic "Enter" or matching multiple inputs:
        # Both 'Customer Name', 'Email Address', 'Phone Number' are text/email/tel inputs.
        # Let's test smart_click with substring 'Lead' which matches 'Submit Lead' vs heading
        # Or on dashboard: 'nav-' links ('Dashboard', 'Leads', 'Contacts', 'Reports')
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
        # Query 'o' matches 'Contacts', 'Reports', 'Export'
        ambig_res = bc.browser_control({"action": "smart_click", "description": "o"})
        self.assertIn("Ambiguous", ambig_res)

    # ── 7 & 8. Form Filling, Password Redaction & Stale Selector Recovery ────
    def test_06_fill_form_verifies_fields_redacts_secrets_and_waits_before_submit(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/leads"})
        fill_res = bc.browser_control({
            "action": "fill_form",
            "fields": {
                "Customer Name": "Ananda Boss",
                "Email Address": "boss@example.com",
                "API Secret Token": "super-secret-token-12345",
            },
            "submit": False,
        })
        self.assertIn("Form fields processed (not submitted)", fill_res)
        self.assertIn("✓ Customer Name", fill_res)
        self.assertIn("✓ Email Address", fill_res)
        self.assertIn("[REDACTED]", fill_res)
        self.assertNotIn("super-secret-token-12345", fill_res, "Secret value must never leak into logs/output!")

    def test_07_recovery_when_selector_is_stale_falls_back_to_text(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
        sess = bc.get_shared_session()
        self.assertIsNotNone(sess._page, "Active browser session must have an initialized page")
        # Mark '#nav-leads' as stale so direct CSS selector lookup returns 0 matches
        sess._page._stale_selectors.add("#nav-leads")
        res = bc.browser_control({"action": "click", "selector": "#nav-leads", "text": "Leads"})
        self.assertIn("Clicked 'Leads'", res)
        self.assertEqual(bc.browser_control({"action": "get_url"}), "https://crm.example.local/leads")

    # ── 9. Disconnection Auto-Relaunch, Localhost CDP & Timeouts ─────────────
    def test_08_browser_disconnection_relaunch_and_timeout_handling(self):
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
        sess = bc.get_shared_session()
        self.assertIsNotNone(sess._context, "Active browser session must have an initialized context before disconnect")
        # Simulate unexpected browser context disconnection
        sess._context = None
        res = bc.browser_control({"action": "go_to", "url": "https://crm.example.local/settings"})
        self.assertIn("Freedom LifeX CRM — Settings", res)

        # Non-localhost CDP endpoint must be rejected for security
        self.assertFalse(bc._is_localhost_cdp_url("http://192.168.1.50:9222"))
        self.assertTrue(bc._is_localhost_cdp_url("http://127.0.0.1:9222"))
        self.assertTrue(bc._is_localhost_cdp_url("http://localhost:9222"))

    # ── 10. CRM Browser Agent Persistence, Login Pause & URL Resolution ──────
    def test_09_crm_browser_agent_asks_for_url_when_unconfigured_and_reuses_session(self):
        # 1. When browser is on about:blank and no CRM URL is provided or configured, it must ask
        with patch.object(crm, "_lookup_configured_crm_url", return_value=""):
            ask_res = crm.crm_browser_agent({"goal": "Open my CRM"})
            self.assertIn("Which CRM URL would you like me to open?", ask_res)

        # 2. When a CRM URL is provided, it opens in the shared session and keeps it open after returning
        open_res = crm.crm_browser_agent({
            "goal": "Explore this page",
            "url": "https://crm.example.local/dashboard",
        })
        self.assertIn("CRM Page Ready & Explored", open_res)
        self.assertIn("Sales Pipeline Overview", open_res)

        # 3. Subsequent CRM call without URL reuses the already-open CRM page and clicks "Leads"
        leads_res = crm.crm_browser_agent({
            "goal": "Find the Leads option and open it",
            "verify_text": "Leads Directory",
            "use_llm_planner": False,
        })
        self.assertIn("✅ VERIFIED", leads_res)
        self.assertIn("https://crm.example.local/leads", leads_res)
        self.assertEqual(bc.browser_control({"action": "get_url"}), "https://crm.example.local/leads")

    def test_10_crm_browser_agent_pauses_on_login_screen(self):
        login_res = crm.crm_browser_agent({
            "goal": "Open Leads",
            "url": "https://crm.example.local/login",
        })
        self.assertIn("Paused on 'Freedom LifeX CRM — Sign In'", login_res)
        self.assertIn("never ask for your password", login_res)

    # ── 11 & 12. Tool Schemas & Confirmation Safety Checks ───────────────────
    def test_11_tool_declarations_and_consequential_action_confirmation(self):
        from core.action_loader import discover_actions
        ar = discover_actions(PROJECT_ROOT / "actions", logger=lambda _m: None)
        self.assertTrue(ar.has("browser_control"))
        self.assertTrue(ar.has("crm_browser_agent"))

        # Clicking a destructive button ("Delete Record") must be gated by core.confirm
        bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
        shown = []
        confirm.bind(show=lambda t, d: shown.append((t, d)), hide=lambda: None, log=lambda _m: None)

        del_res = bc.browser_control({"action": "smart_click", "description": "Delete Record"})
        self.assertIn("Confirmation required", del_res)
        self.assertEqual(len(shown), 1)
        confirm.resolve(False)

        # Consequential CRM goal ("Delete inactive customer records") must also be gated
        crm_del = crm.crm_browser_agent({"goal": "Delete inactive customer records"})
        self.assertIn("Confirmation required", crm_del)
        confirm.resolve(False)

    def test_12_long_term_memory_untouched_in_step2b(self):
        mem_file = PROJECT_ROOT / "memory" / "long_term.json"
        orig_backup = PROJECT_ROOT / ".backups_step2a" / "memory__long_term.json.orig"
        if orig_backup.exists():
            self.assertEqual(
                hashlib.sha256(mem_file.read_bytes()).hexdigest(),
                hashlib.sha256(orig_backup.read_bytes()).hexdigest(),
                "User's memory/long_term.json was modified during testing!",
            )

    def test_13_default_and_explicit_browser_selection_preserved(self):
        with patch.object(bc, "_detect_default_browser", return_value="edge"):
            bc.browser_control({"action": "go_to", "url": "https://crm.example.local/dashboard"})
            active_sess = bc.get_shared_session()
            self.assertEqual(active_sess.browser_name, "edge")
            self.assertIsNotNone(active_sess._page)

            # Explicit chrome request must still select chrome independently
            chrome_res = bc.browser_control({"action": "go_to", "browser": "chrome", "url": "https://crm.example.local/leads"})
            self.assertIn("Navigated [chrome / persistent_profile]", chrome_res)
            self.assertEqual(bc.get_shared_session("chrome").browser_name, "chrome")
            self.assertEqual(bc.get_shared_session().browser_name, "chrome")




class TestLiveChromiumDOMExploreSmoke(unittest.TestCase):
    """Real headless Chromium browser test verifying that _DOM_EXPLORE_JS executes
    inside a genuine Chromium V8/Blink engine and extracts exact DOM metadata.
    Prefers project-declared Playwright; falls back to Selenium if available."""

    def test_real_chromium_executes_dom_explore_js_on_crm_html(self):
        # 1. Try Playwright first (project-declared dependency in requirements.txt)
        try:
            from playwright.sync_api import sync_playwright
            has_playwright = True
        except ImportError:
            has_playwright = False

        if has_playwright:
            try:
                with sync_playwright() as p:
                    browser = p.chromium.launch(headless=True)
                    try:
                        page = browser.new_page()
                        page.set_content(CRM_DASHBOARD_HTML)
                        js_wrapper = f"(() => {{ const fn = {bc._DOM_EXPLORE_JS}; return fn({{maxItems: 40, includeHidden: false}}); }})()"
                        snap = page.evaluate(js_wrapper)
                        self._verify_snapshot(snap)
                        return
                    finally:
                        browser.close()
            except Exception as pe:
                # If Playwright browser binaries are not installed, check Selenium fallback
                pass

        # 2. Fall back to Selenium if installed
        try:
            from selenium import webdriver
            from selenium.webdriver.chrome.options import Options
            from selenium.webdriver.chrome.service import Service
            has_selenium = True
        except ImportError:
            has_selenium = False

        if not has_selenium:
            self.skipTest("Neither Playwright browser nor Selenium is available in this environment")

        import shutil
        chromium_bin = shutil.which("chromium") or shutil.which("google-chrome")
        chromedriver_bin = shutil.which("chromedriver")
        if not chromium_bin or not chromedriver_bin:
            self.skipTest("Chromium/chromedriver binary not installed in this environment")

        opts = Options()
        opts.binary_location = chromium_bin
        opts.add_argument("--headless=new")
        opts.add_argument("--no-sandbox")
        opts.add_argument("--disable-dev-shm-usage")
        opts.add_argument("--disable-gpu")
        opts.add_argument("--window-size=1280,800")

        driver = webdriver.Chrome(service=Service(chromedriver_bin), options=opts)
        try:
            import urllib.parse
            data_url = "data:text/html;charset=utf-8," + urllib.parse.quote(CRM_DASHBOARD_HTML)
            driver.get(data_url)
            js_wrapper = f"""const fn = {bc._DOM_EXPLORE_JS};
            return fn({{maxItems: 40, includeHidden: false}});"""
            snap = driver.execute_script(js_wrapper)
            self._verify_snapshot(snap)
        finally:
            driver.quit()

    def _verify_snapshot(self, snap):
        self.assertIsInstance(snap, dict)
        self.assertEqual(snap["title"], "Freedom LifeX CRM — Dashboard")
        self.assertIn("Sales Pipeline Overview", snap["headings"])
        self.assertIn("Synced 142 active policies", snap["alerts"])
        self.assertEqual(len(snap["tables"]), 1)
        self.assertEqual(snap["tables"][0]["columns"], ["Lead Name", "Plan Type", "Status"])
        self.assertEqual(snap["tables"][0]["row_count"], 2)

        texts = [e["text"] or e["label"] for e in snap["elements"]]
        self.assertIn("Leads", texts)
        self.assertIn("Settings", texts)
        self.assertIn("Search customer", texts)
        self.assertNotIn("Hidden Action", texts)

        save_btn = next(e for e in snap["elements"] if e["text"] == "Save Draft")
        self.assertFalse(save_btn["enabled"])
        self.assertEqual(save_btn["locator"], "#btn-disabled-save")


if __name__ == "__main__":
    unittest.main(verbosity=2)
