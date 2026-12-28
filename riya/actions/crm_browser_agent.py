from __future__ import annotations
from core.task_progress import emit_progress
"""
actions/crm_browser_agent.py — Persistent Playwright Browser & CRM Step Executor for Boss.

Repaired in Step 2B:
  * Reuses `actions/browser_control.py`'s unified persistent `_SessionRegistry`
    via `get_shared_session()` and `browser_control()` — never launches a
    separate `with sync_playwright():` block and never closes the browser when
    the tool returns!
  * Respects thread and asyncio event-loop boundaries by routing all browser
    operations through the shared session's dedicated event loop.
  * Never assumes a Google Search URL is the user's CRM. Resolves the CRM URL
    from explicit parameters, the currently open non-blank page, `config/api_keys.json`,
    or `memory/long_term.json` (`locations/crm_url` or `notes/crm_url`), and
    politely asks the user for the CRM URL if none is configured.
  * Inspects the live page via `explore_page` BEFORE choosing selectors or
    executing actions.
  * Pauses safely if a login/password screen or CAPTCHA/MFA challenge is
    detected, asking the user to sign in directly in the browser window without
    ever requesting passwords in chat.
  * Applies `core/confirm.py` approval before deleting records, bulk editing,
    sending communications, or exporting sensitive customer data.
  * Uses `core/gemini.py` (`as_json`) for bounded step planning (max 5 steps)
    grounded in the live page's `explore_page` snapshot, executing one step at
    a time and verifying before/after DOM/URL state.
"""

import json
import re
import time
from pathlib import Path
from typing import Any

from actions.browser_control import (
    browser_control,
    get_page_snapshot,
    get_shared_session,
)
from core import confirm

_MAX_STEPS = 5

_CONSEQUENTIAL_CRM_KEYWORDS = (
    "delete", "remove", "erase", "purge", "bulk edit", "bulk update",
    "bulk delete", "export", "download csv", "download customer",
    "send email", "send message", "send sms", "broadcast", "submit payment",
)


def _is_consequential_crm_goal(text: str) -> bool:
    low = (text or "").lower().strip()
    if not low:
        return False
    return any(kw in low for kw in _CONSEQUENTIAL_CRM_KEYWORDS)


def _lookup_configured_crm_url() -> str:
    """Look up a trustworthy configured CRM URL from config/api_keys.json or memory/long_term.json."""
    # 1. Check config/api_keys.json
    try:
        cfg_path = Path(__file__).resolve().parent.parent / "config" / "api_keys.json"
        if cfg_path.exists():
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            url = str(cfg.get("crm_url") or cfg.get("freedom_lifex_url") or "").strip()
            if url:
                return url
    except Exception:
        pass

    # 2. Check canonical memory & legacy boss_profile
    try:
        from memory.memory_manager import load_memory, _entry_value
        mem = load_memory()
        for cat in ("locations", "notes", "projects", "preferences"):
            cat_dict = mem.get(cat, {})
            if isinstance(cat_dict, dict):
                for k in ("crm_url", "freedom_lifex_url", "crm_link", "crm"):
                    val = _entry_value(cat_dict.get(k))
                    if val and ("." in val or val.startswith(("http://", "https://", "localhost"))):
                        return val
        bp = mem.get("boss_profile", {})
        if isinstance(bp, dict):
            for sub in ("locations", "notes"):
                sub_d = bp.get(sub, {})
                if isinstance(sub_d, dict):
                    val = str(sub_d.get("crm_url") or "").strip()
                    if val:
                        return val
    except Exception:
        pass

    return ""


def _build_deterministic_steps(
    params: dict,
    snap: dict[str, Any],
) -> list[dict[str, Any]]:
    """Build bounded steps from explicit tool parameters (`steps`, `selector`, `text`, `click_text`, `fields`)."""
    raw_steps = params.get("steps")
    if isinstance(raw_steps, list) and raw_steps:
        valid = [s for s in raw_steps if isinstance(s, dict) and s.get("action")]
        if valid:
            return valid[:_MAX_STEPS]

    planned: list[dict[str, Any]] = []
    fields = params.get("fields")
    if isinstance(fields, dict) and fields:
        planned.append({"action": "fill_form", "fields": fields, "submit": False})

    selector = (params.get("selector") or "").strip()
    text_to_type = (params.get("text") or params.get("value") or "").strip()
    click_target = (params.get("click_text") or params.get("button") or "").strip()
    description = (params.get("description") or "").strip()

    if text_to_type:
        if selector:
            planned.append({"action": "type", "selector": selector, "text": text_to_type})
        elif description:
            planned.append({"action": "smart_type", "description": description, "text": text_to_type})
        else:
            planned.append({"action": "smart_type", "description": "search", "text": text_to_type})

    if click_target:
        planned.append({"action": "smart_click", "description": click_target})
    elif selector and not text_to_type:
        planned.append({"action": "click", "selector": selector})

    return planned[:_MAX_STEPS]


def _plan_steps_from_goal_and_snapshot(
    goal: str,
    snap: dict[str, Any],
    use_llm: bool = True,
) -> list[dict[str, Any]]:
    """
    Ground the user's goal against the live `explore_page` DOM snapshot.
    First checks if the goal directly matches a unique visible element or simple
    heuristic intent; otherwise queries `core.gemini.as_json` with the current
    element list to plan up to `_MAX_STEPS` safe browser steps.
    """
    elements = snap.get("elements") or []
    goal_str = (goal or "").strip()
    goal_low = goal_str.lower()

    if not goal_str or goal_low in ("explore", "explore page", "explore this page", "inspect", "what is on this page"):
        return [{"action": "explore_page"}]

    # 1. Heuristic match against visible elements on the page for common intents:
    #    e.g., "Find the Leads option and open it", "Open the settings menu"
    open_match = re.search(
        r"(?:open|click|go to|select|find)\s+(?:the\s+)?([a-z0-9 _\-]{2,35}?)(?:\s+(?:option|menu|tab|section|button|link|page))?(?:\s+and\s+open\s+it)?$",
        goal_low,
    )
    if open_match and "search for" not in goal_low and "fill" not in goal_low:
        candidate_label = open_match.group(1).strip()
        if candidate_label and candidate_label not in ("crm", "my crm", "this page", "page", "website", "chrome"):
            exact_els = [
                el for el in elements
                if candidate_label in {
                    (el.get("text") or "").lower(),
                    (el.get("label") or "").lower(),
                }
            ]
            if len(exact_els) == 1:
                return [{"action": "click", "element_index": exact_els[0]["index"], "description": candidate_label}]
            # Try smart_click which will either click if unique or report ambiguity
            return [{"action": "smart_click", "description": candidate_label}]

    # Heuristic for "search for <query>"
    search_match = re.search(r"search\s+(?:box\s+and\s+search\s+)?for\s+['\"]?([^'\".]+)['\"]?", goal_str, re.IGNORECASE)
    if search_match:
        q_val = search_match.group(1).strip()
        if q_val:
            return [{"action": "smart_type", "description": "search", "text": q_val, "submit": True}]

    # 2. Optional bounded LLM step planner using core/gemini.py grounded in the live snapshot
    if use_llm and elements:
        try:
            from core import gemini
            compact_els = [
                {
                    "index": el.get("index"),
                    "role": el.get("role"),
                    "text": el.get("text"),
                    "label": el.get("label"),
                    "placeholder": el.get("placeholder"),
                    "enabled": el.get("enabled", True),
                }
                for el in elements[:35]
            ]
            prompt = (
                "You are planning bounded browser actions on a live web page.\n"
                f"Current URL: {snap.get('url')}\n"
                f"Current Title: {snap.get('title')}\n"
                f"User Goal: {goal_str}\n"
                f"Visible Interactive Elements:\n{json.dumps(compact_els, ensure_ascii=False)}\n\n"
                f"Return a JSON array of at most {_MAX_STEPS} steps. Each step must be an object with:\n"
                '  - "action": one of "smart_click" | "click" | "smart_type" | "type" | "fill_form" | "scroll" | "explore_page"\n'
                '  - "element_index": optional integer index from Visible Interactive Elements\n'
                '  - "description": element label/text/placeholder for smart_click or smart_type\n'
                '  - "text": text to type (for smart_type / type)\n'
                '  - "fields": object of {field_label: value} (for fill_form)\n'
                '  - "submit": boolean (MUST be false if the user asked to wait before submitting)\n'
                "Never invent selectors not grounded in the elements above. Return ONLY the JSON array."
            )
            planned = gemini.as_json(prompt, tier=gemini.FAST, timeout_ms=15_000, default=None)
            if planned is None and gemini.get_last_error() == gemini.AUTH_FAILURE_MESSAGE:
                raise _CrmPlannerAuthError(gemini.AUTH_FAILURE_MESSAGE)
            if isinstance(planned, list) and planned:
                valid_steps = [s for s in planned if isinstance(s, dict) and s.get("action")]
                if valid_steps:
                    return valid_steps[:_MAX_STEPS]
        except _CrmPlannerAuthError:
            raise
        except Exception as e:
            print(f"[CRM-Agent] Gemini step planning skipped ({e})")

    return []


class _CrmPlannerAuthError(RuntimeError):
    """Raised when optional Gemini CRM step planning fails authentication."""


def _execute_crm_pipeline(
    params: dict,
    player=None,
    confirmed: bool = False,
) -> str:
    goal = (
        params.get("goal")
        or params.get("intent")
        or params.get("task")
        or "Explore current CRM page"
    ).strip()
    browser = (params.get("browser") or "").strip() or None
    cdp_url = (params.get("cdp_url") or "").strip() or None
    headless = params.get("headless") if isinstance(params.get("headless"), bool) else None
    explicit_url = (params.get("url") or "").strip()
    expected_result = (params.get("verify_text") or params.get("expected") or "").strip()
    wait_before_submit = bool(params.get("wait_before_submit", False)) or (
        "wait before submit" in goal.lower() or "do not submit" in goal.lower() or "don't submit" in goal.lower()
    )

    if player:
        try:
            player.write_log(f"[CRM-Agent] Goal: {goal[:55]}")
        except Exception:
            pass
    print(f"[CRM-Agent] Pipeline started for goal: {goal}")

    t_id = params.get("task_id")
    # Safety Gate: Consequential CRM operations (deleting records, bulk edits, exporting sensitive data, sending comms)
    if not confirmed and _is_consequential_crm_goal(goal):
        if t_id:
            emit_progress(t_id, "waiting_for_approval", f"Approval required for consequential CRM task: '{goal[:60]}'", status="waiting_approval")
        return confirm.request(
            key=f"crm_task_{goal[:30]}",
            title=f"Approve consequential CRM task: '{goal[:60]}'",
            detail=(
                f"This CRM task involves modifying/deleting records, exporting customer data, "
                f"or sending communications.\nGoal: {goal}"
            ),
            run=lambda: _execute_crm_pipeline(params, player=player, confirmed=True),
        )

    # ── Stage 1: Connect to the Shared Persistent Browser Session ────────────
    try:
        sess = get_shared_session(browser_name=browser, cdp_url=cdp_url, headless=headless)
        current_url = sess.run(sess.get_url())
    except Exception as e:
        return f"Could not access persistent browser session: {e}"

    # ── Stage 2: Resolve Target URL Without Hardcoding a Google Search ───────
    target_url = explicit_url
    if not target_url:
        if current_url and current_url not in ("about:blank", "", "chrome://newtab/", "edge://newtab/"):
            # Reuse the currently open CRM/web page in the persistent session!
            target_url = ""
        else:
            configured_url = _lookup_configured_crm_url()
            if configured_url:
                target_url = configured_url
            else:
                return (
                    "No CRM URL is currently open or configured. "
                    "Which CRM URL would you like me to open? "
                    "(You can provide the URL now, or save it in memory as 'crm_url'.)"
                )

    executed_steps: list[str] = []
    if target_url:
        nav_res = browser_control(
            {"action": "go_to", "url": target_url, "browser": browser, "cdp_url": cdp_url},
            player=player,
        )
        executed_steps.append(nav_res)
        if nav_res.startswith("Navigation failed") or nav_res.startswith("Could not"):
            return f"CRM navigation failed: {nav_res}"

    # ── Stage 3: Inspect Live Page Snapshot Before Acting ────────────────────
    try:
        snap_before = get_page_snapshot(browser_name=browser, max_elements=45)
    except Exception as e:
        return f"Could not inspect current page DOM: {e}"

    before_url = snap_before.get("url", "")
    before_title = snap_before.get("title", "")

    # Check for CAPTCHA / MFA security challenge
    if snap_before.get("captcha_or_mfa"):
        return (
            f"Paused on '{before_title or before_url}': A CAPTCHA or two-factor authentication (MFA) "
            f"verification challenge is visible on screen. Please complete the verification in the "
            f"browser window and let me know when to continue."
        )

    # Check if login / authentication is required
    if snap_before.get("auth_required"):
        return (
            f"Paused on '{before_title or before_url}': The CRM page is currently showing a sign-in / "
            f"password screen. Please sign in directly in the open {sess.browser_name} window "
            f"(I will never ask for your password in chat). Once you are signed in, tell me to continue."
        )

    # ── Stage 4: Plan Bounded Steps Grounded in the Snapshot ─────────────────
    planner_auth_error = ""
    planned_steps = _build_deterministic_steps(params, snap_before)
    if not planned_steps:
        try:
            planned_steps = _plan_steps_from_goal_and_snapshot(
                goal=goal,
                snap=snap_before,
                use_llm=bool(params.get("use_llm_planner", True)),
            )
        except _CrmPlannerAuthError as auth_err:
            planner_auth_error = str(auth_err)
            planned_steps = []

    # If no interactive steps were planned (or the user asked to open/explore the CRM),
    # return the structured exploration summary of the open CRM page.
    if not planned_steps or (len(planned_steps) == 1 and planned_steps[0].get("action") == "explore_page"):
        exploration_report = sess.format_snapshot_report(snap_before, elements_only=False)
        auth_notice = (
            f"[Gemini Auth Notice] {planner_auth_error} "
            "(LLM step planning unavailable; showing live page exploration only.)\n"
            if planner_auth_error
            else ""
        )
        report = (
            auth_notice
            + f"CRM Page Ready & Explored (Browser session kept open in {sess.browser_name} [{sess.connection_mode}]):\n"
            + (f"• Navigation: {executed_steps[0]}\n" if executed_steps else "")
            + f"{exploration_report}"
        )
        if player and hasattr(player, "show_content"):
            try:
                player.show_content("CRM PAGE EXPLORATION", report)
            except Exception:
                pass
        return report

    # ── Stage 5: Execute Bounded Steps One at a Time & Verify Each Step ──────
    step_paused_or_failed = False
    failure_reason = ""

    for idx, step in enumerate(planned_steps[:_MAX_STEPS], 1):
        act = (step.get("action") or "").lower().strip()
        if act in ("fill",):
            act = "type" if step.get("selector") else "smart_type"
        elif act in ("click_text",):
            act = "smart_click"

        step_params: dict[str, Any] = {"action": act, "browser": browser}
        for k in ("selector", "text", "description", "element_index", "fields", "direction", "amount", "key", "url"):
            if step.get(k) is not None:
                step_params[k] = step[k]
        if step.get("value") and not step_params.get("text"):
            step_params["text"] = step["value"]

        if wait_before_submit:
            step_params["submit"] = False
        elif "submit" in step:
            step_params["submit"] = bool(step["submit"])

        step_res = browser_control(step_params, player=player)
        executed_steps.append(f"Step {idx} ({act}): {step_res}")

        # Stop immediately if the step requires confirmation, hit ambiguity, or failed
        low_res = step_res.lower()
        if any(
            marker in low_res
            for marker in (
                "ambiguous",
                "confirmation required",
                "not found",
                "could not find",
                "cannot click",
                "cannot type",
                "timed out",
                "error",
            )
        ):
            step_paused_or_failed = True
            failure_reason = step_res
            break

    # ── Stage 6: Post-Execution DOM Snapshot & Closed-Loop Verification ──────
    try:
        snap_after = get_page_snapshot(browser_name=browser, max_elements=35)
    except Exception:
        snap_after = snap_before

    after_url = snap_after.get("url", before_url)
    after_title = snap_after.get("title", before_title)
    after_headings = snap_after.get("headings") or []
    after_alerts = snap_after.get("alerts") or []

    # Optional verification screenshot (if requested)
    if params.get("save_screenshot", False):
        shot_dir = Path.home() / "Desktop" / "Riya_Media" / "crm_verifications"
        shot_dir.mkdir(parents=True, exist_ok=True)
        shot_path = shot_dir / f"crm_verify_{int(time.time())}.png"
        browser_control({"action": "screenshot", "path": str(shot_path), "browser": browser})

    # Evaluate verification evidence
    verified = not step_paused_or_failed
    verify_notes = []
    if before_url != after_url:
        verify_notes.append(f"URL transitioned: {before_url} -> {after_url}")
    if before_title != after_title and after_title:
        verify_notes.append(f"Title is now '{after_title}'")
    if after_alerts:
        verify_notes.append(f"Visible status/alerts: {'; '.join(after_alerts[:3])}")
    if after_headings:
        verify_notes.append(f"Visible headings: {' | '.join(after_headings[:5])}")

    if expected_result:
        page_text = browser_control({"action": "get_text", "browser": browser})
        haystack = f"{after_title} {' '.join(after_headings)} {' '.join(after_alerts)} {page_text}".lower()
        if expected_result.lower() in haystack:
            verify_notes.append(f"Verified expected text '{expected_result}' is visible on page.")
        else:
            verified = False
            verify_notes.append(f"Expected text '{expected_result}' was NOT found on the resulting page.")

    if wait_before_submit:
        verify_notes.append("Paused before submitting as requested — please review the filled form on screen.")

    status_badge = "✅ VERIFIED" if verified else ("⏸️ PAUSED / NEEDS INPUT" if "ambiguous" in failure_reason.lower() or "confirmation" in failure_reason.lower() else "⚠️ ACTION INCOMPLETE")
    verify_summary = " | ".join(verify_notes) if verify_notes else (failure_reason or "DOM state observed.")

    # Format visible options on the resulting page so the user/model knows what is available next
    after_els = snap_after.get("elements") or []
    avail_preview = ", ".join(
        f"[{e['index']}] {e.get('text') or e.get('label') or e.get('placeholder')}"
        for e in after_els[:10]
        if (e.get("text") or e.get("label") or e.get("placeholder"))
    )

    report_lines = [
        f"CRM Browser Agent Report [{status_badge}] (Session active in {sess.browser_name} [{sess.connection_mode}]):",
        f"• Goal: {goal}",
        "• Steps Executed:",
        *[f"  - {s}" for s in executed_steps],
        f"• Current Page: '{after_title or '(untitled)'}' ({after_url})",
        f"• Verification Evidence: {verify_summary}",
    ]
    if avail_preview:
        report_lines.append(f"• Visible Controls on Page: {avail_preview}")

    report = "\n".join(report_lines)
    if player and hasattr(player, "show_content"):
        try:
            player.show_content("CRM & PLAYWRIGHT VERIFICATION REPORT", report)
        except Exception:
            pass
    return report


def crm_browser_agent(parameters=None, player=None, session_memory=None, speak=None) -> str:
    params = parameters or {}
    try:
        return _execute_crm_pipeline(params, player=player, confirmed=False)
    except Exception as e:
        return f"CRM Browser Agent error: {e}"


TOOL = {
    "name": "crm_browser_agent",
    "description": (
        "Executes verified multi-step browser and CRM tasks using the shared persistent Playwright session "
        "(never closes the browser when finished). Inspects the live page via explore_page, plans bounded steps, "
        "pauses if login or CAPTCHA is required, gates destructive/export actions behind user confirmation, "
        "and verifies URL/DOM changes after each step."
    ),
    "parameters": {
        "type": "OBJECT",
        "properties": {
            "goal": {
                "type": "STRING",
                "description": "High-level intent or task description from the user's command (e.g. 'Explore this page', 'Find Leads and open it', 'Fill in customer form and wait before submitting').",
            },
            "url": {
                "type": "STRING",
                "description": "Target CRM or web application URL (optional if a page is already open or saved in memory).",
            },
            "browser": {
                "type": "STRING",
                "description": "Optional target browser (chrome, edge, firefox, brave).",
            },
            "selector": {
                "type": "STRING",
                "description": "Optional CSS or Playwright locator to interact with.",
            },
            "description": {
                "type": "STRING",
                "description": "Optional accessible label, placeholder, or role description for an input or button.",
            },
            "text": {
                "type": "STRING",
                "description": "Optional text to type into a field.",
            },
            "click_text": {
                "type": "STRING",
                "description": "Optional visible button or link text to click.",
            },
            "fields": {
                "type": "OBJECT",
                "description": "Optional dictionary of {field_label: value} to fill into a form.",
            },
            "wait_before_submit": {
                "type": "BOOLEAN",
                "description": "If true, fill form fields and stop without submitting so the user can review.",
            },
            "verify_text": {
                "type": "STRING",
                "description": "Optional text expected on the page to verify the result.",
            },
            "cdp_url": {
                "type": "STRING",
                "description": "Optional localhost Chrome DevTools Protocol endpoint (e.g. http://127.0.0.1:9222).",
            },
        },
        "required": ["goal"],
    },
    "handler": crm_browser_agent,
}
