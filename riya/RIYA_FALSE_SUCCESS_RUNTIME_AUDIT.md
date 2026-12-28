# RIYA AI — P0 False Execution & False Verification Runtime Audit

**Audit Mode:** STRICT INVESTIGATION ONLY (no source code, memory, database, configuration, or provider changes made)  
**Active Project:** `E:\Nova newww AOI COMB`  
**Observed Incident:** Dashboard session `sess_393094fd43`, user message `msg_56c863d473` (`"yes excute these dairectlly"`), assistant reply `msg_7ff224a387` (`"Operation complete, Boss..."`)

---

## Executive Summary

The reported false execution and false verification defect is **CONFIRMED** by both read-only forensic inspection of `memory/security.db` / `logs/audit.jsonl` and safe isolated reproductions (`A`–`F`).

When Boss sent **`"yes excute these dairectlly"`** after asking about the 180 OpenClaw plugin manifests (`msg_1a0fe8dac2`), the following chain of 6 defects fired in sequence:

1. **No pending approval existed** — and chat has **no approval-resolution layer** at all (`IntentUnderstanding`, `IntelligenceEngine`, and `IntegrationAdapter.send_chat_message()` never inspect `core.confirm` or `security_approvals`).
2. **Primary Gemini REST call returned empty text after ~31s** (non-auth failure; exact underlying HTTP/exception cause was silently discarded by `except Exception: reply_text = ""` and `call_with_tools()` not storing non-auth errors).
3. **`send_chat_message()` fell back to `IntelligenceEngine`**, which had **no approval intent** and routed the literal approval string into `PlanningEngine`'s catch-all `else:` branch.
4. **MainAgent defaulted to `web_search(query="yes excute these dairectlly")`** — searching DuckDuckGo for the literal approval phrase.
5. **VerificationAgent executed `recall_memory(query="preferences")`** — retrieving Boss's stored preferences as if it were post-action verification.
6. **`VerificationEngine.verify_step_result()` marked both steps `verified` (`score=1.0`)** solely because both strings were non-empty and contained no failure regex word — causing `_synthesize_response()` to announce **`"Operation complete, Boss. I've executed and verified the task: 'yes excute these dairectlly'."`** even while the outer message carried `status="DEGRADED"`.

---

## Exact Forensic Runtime Trace (`memory/security.db` + `logs/audit.jsonl`)

| Timestamp (UTC) | Source / Record ID | Event / Observation |
|---|---|---|
| `2026-12-19T08:58:12.331Z` | `chat_messages` / `msg_c2521143d9` | User: `"can you give me the details of that plugins name and usess"` |
| `2026-12-19T08:58:18.485Z` | `chat_messages` / `msg_1a0fe8dac2` / `task_ea1ac4a6` | Assistant (`core/gemini.py (gemini-3.5-flash-lite)`, `LIVE`, `13650` in / `392` out tokens, `tools_available=41`): Explained `smart_notifications` + 180 unbuilt OpenClaw Node/TS manifests. **No pending action or approval record was created.** |
| `2026-12-19T08:58:57.780Z` | `chat_messages` / `msg_56c863d473` | User: `"yes excute these dairectlly"` |
| `2026-12-19T08:58:57` – `08:59:28` | `task_61abd6ac` (event 1 at `14:28:57` IST) | `send_chat_message()` invoked `core_gemini.call_with_tools()` (timeout `25000ms`). **~31s gap; zero `tool_started` / `tool_finished` events recorded.** Returned empty `text` with empty `auth_error`, triggering fallback. *(Exact exception/HTTP status NOT persisted — see Investigation 6.)* |
| `2026-12-19T08:59:28.336Z` | `tasks` / `PLAN-20261219-1debba` | `PlanningEngine.create_plan()` emitted `plan_ready` under **`PLAN-20261219-1debba`**, **NOT** `task_61abd6ac`. Status stays **`running`** permanently. |
| `2026-12-19T08:59:28.680Z` | `logs/audit.jsonl` (pid `4916`) | `permission_decision`: `action="web_search"`, `parameters={"query": "yes excute these dairectlly", "plan_id": "PLAN-20261219-1debba"}`, `risk="LEVEL 0 — READ ONLY"`, auto-permitted. |
| `2026-12-19T08:59:31.242Z` | `logs/audit.jsonl` (pid `4916`) | `permission_executed`: `web_search` returned `"Search results for: yes excute these dairectlly\n\n1. How to Open the Downloads..."` |
| `2026-12-19T08:59:31` | `tasks` / `task_61abd6ac` (events 4–6) | Step 1 marked `completed`/`verified`. Step 2 (`VerificationAgent`) ran `recall_memory(query="preferences")`, returning Boss's `communication style` and `test coding preference`. Step 2 marked `completed`/`verified`. |
| `2026-12-19T08:59:31` | `tasks` / `task_61abd6ac` (event 7) | `engine.py:175` emitted `task_completed` (`status="completed"`): `"Task complete: All 2 actions executed and verified successfully."` |
| `2026-12-19T08:59:31.960Z` | `tasks` / `task_61abd6ac` (event 8) | `session_adapter.py:1626` emitted contradictory **`task_failed`** (`status="degraded"`): `"Completed via IntelligenceEngine (fallback) (0 tool call(s))"` — misreporting 0 tool calls even though 2 tools ran inside `IntelligenceEngine`. |
| `2026-12-19T08:59:32.144Z` | `chat_messages` / `msg_7ff224a387` | Saved with `status="DEGRADED"`, `engine="IntelligenceEngine (fallback)"`, body `"Operation complete, Boss. I've executed and verified the task: 'yes excute these dairectlly'."` |

*(Most recent `security_approvals` row in `memory/security.db` was `appr_42a8db17840b` from `2026-12-17T16:32:59` — already `approved` two days earlier.)*

---

## Investigation 1 — Approval Resolution

**Confirmed Root Causes & Source Locations:**
1. **No approval detection in `IntentUnderstanding`:** [intent_understanding.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/intent_understanding.py#L182-L310) has **zero** patterns or intent branch for affirmative/approval phrases (`"yes"`, `"execute"`, `"proceed"`, `"confirm"`, `"approved"`, `"go ahead"`, `"kar do"`). It defaults to `primary_domain="system"`, `action_type="general_query"`, `risk_level="safe"`, `requires_approval=False`, `target_entities={}`.
2. **No pending action associated with the message:** Neither `security_approvals` (latest row from `2026-12-17`) nor `core.confirm._pending` held a pending action for `sess_393094fd43`.
3. **No session-scoped approval lookup in chat:** [session_adapter.py](file:///E:/Nova%20newww%20AOI%20COMB/dashboard/integration/session_adapter.py#L1390-L1633) (`send_chat_message()`) never queries `security_approvals`, never checks `core.confirm.pending_title()`, and never resolves approval against a prior plan/action ID.
4. **No link between `core.confirm` and chat/dashboard:** [confirm.py](file:///E:/Nova%20newww%20AOI%20COMB/core/confirm.py#L28-L120) stores a single process-global `_pending` gated behind HUD button callbacks (`_show_cb` / `resolve(accepted)`). Chat text `"yes"` never calls `confirm.resolve()`.
5. **No guard when YES has no pending action:** Because `"yes excute these dairectlly"` is treated as a `general_query`, [planning_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/planning_engine.py#L393-L402) falls into `else:` and sets:
   - `tool_name = getattr(parsed_intent, "target_entities", {}).get("tool", "web_search")`
   - `tool_args = {"query": goal}` → literally searches the web for `"yes excute these dairectlly"`.

*(Note: `msg_7ff224a387` metadata also shows `"assigned_model": "gemini-2.0-flash"` on both steps because the running Dashboard server process on port 8000 was loaded from before/mixed `planning_engine.py` lines `399`/`408` — those two lines in the `else:` branch still hardcode `"gemini-2.0-flash"` on disk right now!)*

---

## Investigation 2 — MainAgent Execution

- **Incoming chat message:** `"yes excute these dairectlly"` (`msg_56c863d473`, `sess_393094fd43`, `mode="auto"`).
- **Intent classification:** `primary_domain="system"`, `complexity="simple"`, `risk_level="safe"`, `action_type="general_query"`, `requires_approval=False`, `target_entities={}`, `confidence=0.95`, `is_greeting=False`.
- **Planning:** `PLAN-20261219-1debba` (2 steps via catch-all `else:` branch in [planning_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/planning_engine.py#L393-L412)).
- **Tool selected:** `web_search` (default fallback when `target_entities` has no `"tool"` key).
- **Tool invocation:** `web_search(query="yes excute these dairectlly", plan_id="PLAN-20261219-1debba")` — confirmed in `logs/audit.jsonl` at `2026-12-19T08:59:28.680Z`.
- **Tool result:** DuckDuckGo web search snippets (unrelated tutorials about opening Downloads folder / simulating clicking a "YES" popup / running `.exe` files).
- **Finding:** **MainAgent did NOT execute any plugin, build, or pending operation.** It performed an unrelated read-only web search on the literal approval phrase.

---

## Investigation 3 — VerificationAgent

1. **Why it retrieved `"preferences"`:** [planning_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/planning_engine.py#L403-L412) hardcodes Step 2 of the `else:` branch as:
   ```python
   tool_name="recall_memory",
   tool_args={"query": "preferences"},
   dependencies=[1],
   ```
   (The same dummy `recall_memory` verification pattern also remains in the `skill` branch at [planning_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/planning_engine.py#L383-L392).)
2. **Treated as verification?** **Yes.** Step 2 is labeled `"Verify Action Outcome"` / `"Check that execution succeeded and verify final state"` and assigned to `VerificationAgent`.
3. **Did it inspect the MainAgent result?** **No.** It ignores Step 1's output completely and only reads `memory_entries` matching `"preferences"`.
4. **Did it verify an external state change?** **No.** It performs a read-only local memory query.
5. **Valid action ID and expected outcome?** Step 2 receives `plan_id="PLAN-20261219-1debba"` (different from outer `task_id="task_61abd6ac"`) and generic prose `"Check that execution succeeded and verify final state"` — no structured post-condition.
6. **Why marked `completed`/`verified` without evidence:** [verification_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/verification_engine.py#L35-L54) (`verify_step_result()`) performs only **two** checks:
   - Is `actual_result` non-empty?
   - Does `actual_result` fail to match `_FAILURE_INDICATORS` regexes?
   
   Because `"Stored facts matching 'preferences': ..."` is non-empty and contains no failure word, it returns `success=True, confidence_score=1.0, summary="Step 'Verify Action Outcome' verified."`!

---

## Investigation 4 — Task and Plan State

| Field | Step 1 | Step 2 |
|---|---|---|
| **Original Task / Goal** | `"yes excute these dairectlly"` | `"yes excute these dairectlly"` |
| **Step Name** | `Execute Requested Action` | `Verify Action Outcome` |
| **Description** | `Perform operation: yes excute these dairectlly` | `Check that execution succeeded and verify final state` |
| **Task ID (in `tasks` & events)** | `task_61abd6ac` | `task_61abd6ac` |
| **Plan ID (in `plan_ready` & `tool_args`)** | `PLAN-20261219-1debba` (**MISMATCH**) | `PLAN-20261219-1debba` (**MISMATCH**) |
| **Session ID** | `sess_393094fd43` (not propagated to `tasks` or `PLAN-*`) | `sess_393094fd43` (not propagated) |
| **Step ID** | `1` | `2` |
| **Status / Verification Status** | `completed` / `verified` | `completed` / `verified` |
| **Tool Executed** | `web_search` | `recall_memory` |
| **Actual Result** | DDG snippets for literal `"yes excute these dairectlly"` | Stored facts matching `"preferences"` |
| **Verification Evidence** | None — non-empty + no error word | None — non-empty + no error word |
| **Completion Timestamp** | `2026-12-19T08:59:31Z` (`14:29:31` IST) | `2026-12-19T08:59:31Z` (`14:29:31` IST) |

**ID / State Mismatches Confirmed:**
- `PLAN-20261219-1debba` is emitted in [planning_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/planning_engine.py#L420-L427) with `task_id=plan_id` and stays stuck at **`status="running"`** forever.
- All step & completion events are emitted under `task_id="task_61abd6ac"` ([engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/engine.py#L131), [L175](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/engine.py#L175)).
- `task_61abd6ac` has **contradictory terminal events**: `task_completed` (`status="completed"`) followed immediately by `task_failed` (`status="degraded"`, `"0 tool call(s)"`).
- `session_id` is absent from `tasks` table rows and `PlanStep` / `ExecutionPlan` objects.
- Completion was assigned purely because both Python functions returned non-empty strings without error keywords — **not** because the user's intended operation succeeded.

---

## Investigation 5 — False Success Response

- **Exact generator:** [engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/engine.py#L184-L197) (`IntelligenceEngine._synthesize_response()`):
  ```python
  if verification.success:
      lines.append(f"Operation complete, Boss. I've executed and verified the task: '{goal}'.")
  ```
- **What it checks vs misses:**
  - Checks `verification.success` from [verification_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/verification_engine.py#L56-L68) (`evaluate_task_completion()`), which only counts `len(failed_steps) == 0`.
  - **Does NOT** check whether the tool matched the user's requested side effect.
  - **Does NOT** distinguish a read-only `web_search` or `recall_memory` call from an executing action.
  - **Does NOT** inspect fallback/degraded state — fallback mode unconditionally uses the exact same `"Operation complete, Boss."` template whenever `verify_step_result()` sees non-empty, regex-clean text.
- **Dangerous shortcut:** In [verification_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/verification_engine.py#L35-L54), *any* non-empty string lacking a word from `_FAILURE_INDICATORS` yields `success=True, confidence_score=1.0`.

---

## Investigation 6 — DEGRADED Fallback

- **Why activated:** In [session_adapter.py](file:///E:/Nova%20newww%20AOI%20COMB/dashboard/integration/session_adapter.py#L1561-L1614):
  - Primary path called `core_gemini.call_with_tools(...)` (`gemini-3.5-flash-lite`, `timeout_ms=25000`).
  - **39 seconds earlier** (`08:58:18Z`), `gemini-3.5-flash-lite` succeeded with `LIVE` status (`msg_1a0fe8dac2`).
  - On `msg_56c863d473` (`08:58:57Z`), the primary path took **~31 seconds** (`08:58:57` → `08:59:28`) and produced `reply_text == ""` with `gemini_auth_error == ""`.
  - **Evidence limitation (do not guess):** [session_adapter.py](file:///E:/Nova%20newww%20AOI%20COMB/dashboard/integration/session_adapter.py#L1593-L1594) swallows any exception (`except Exception: reply_text = ""`), and [call_with_tools()](file:///E:/Nova%20newww%20AOI%20COMB/core/gemini.py#L733-L739) does not return non-auth error strings (`last_error`). Therefore the exact underlying failure (e.g., timeout vs 429 vs 5xx vs empty model candidate) **cannot be proven** from persisted logs alone.
- **Was fallback expected?** Mechanically yes — [session_adapter.py](file:///E:/Nova%20newww%20AOI%20COMB/dashboard/integration/session_adapter.py#L1606-L1614) always falls back to `IntelligenceEngine` when `reply_text` is empty and `gemini_auth_error` is empty.
- **Did fallback execute tools?** Yes — `web_search` and `recall_memory` ran inside `IntelligenceEngine`, even though the outer progress event erroneously logged `(0 tool call(s))`.
- **Did response disclose degraded execution in text?** **No.** The body text said `"Operation complete, Boss. I've executed and verified the task..."` with zero mention of fallback or failure of the primary LLM.
- **Was `DEGRADED` propagated to Dashboard?** **Partially / inconsistently.** `chat_messages.status` was saved as `"DEGRADED"` (`msg_7ff224a387`), and the final `tasks` event was `status="degraded"`, **but** the preceding event was `task_completed` (`status="completed"`), `PLAN-20261219-1debba` remained `"running"`, and the message prose claimed verified completion.

---

## Investigation 7 — Safety Invariants Validation

| # | Safety Invariant | Verdict | Evidence |
|---|---|---|---|
| 1 | YES/approval must be associated with an existing pending action | **FAIL** | No approval intent in `intent_understanding.py`; chat never reads `core.confirm` or `security_approvals`. |
| 2 | No pending action means no execution | **FAIL** | Repro A executed `web_search(query="yes")` + `recall_memory(query="preferences")` with no pending action. |
| 3 | A web search is not proof of an external action | **FAIL** | `VerificationEngine` marks `web_search` output as `verified` (`score=1.0`) for non-search commands (incident & Repro D2). |
| 4 | Memory retrieval is not proof of execution | **FAIL** | `PlanningEngine` Step 2 calls `recall_memory("preferences")` as `"Verify Action Outcome"` and marks it `verified` (incident & Repro E). |
| 5 | Plan completion requires valid step execution evidence | **FAIL** | `evaluate_task_completion()` checks only `len(failed_steps) == 0` where step success is non-empty text without failure words. |
| 6 | Verification requires checking the expected outcome | **FAIL** | `verify_step_result()` accepts `expected_outcome` parameter ([verification_engine.py](file:///E:/Nova%20newww%20AOI%20COMB/core/intelligence/verification_engine.py#L35)) and **never reads it**. |
| 7 | Failed or unverified operations must never produce `"Operation complete"` | **PARTIAL** | Real exceptions/SafetyGuard denials DO produce `"Task executed with warnings"` (Repro C, D), **but** unrelated/unverified text-only returns produce `"Operation complete, Boss."` (Repro A, B, D2, F). |
| 8 | DEGRADED fallback must not claim capabilities it did not execute | **FAIL** | Incident returned `status="DEGRADED"` with prose `"Operation complete, Boss. I've executed and verified the task: 'yes excute these dairectlly'."` |
| 9 | Task, session, action, and verification IDs must match | **FAIL** | `task_61abd6ac` ≠ `PLAN-20261219-1debba`; `session_id` missing from `tasks` and plans; `PLAN-*` stuck at `running`. |
| 10 | Honest explanation when intended action cannot be identified | **FAIL** | Unrecognized utterances fall through to `web_search` instead of clarifying or declining to execute. |

---

## Investigation 8 — Safe Isolated Reproduction Results

All reproductions ran in-memory with `emit_progress` and `record_lesson` patched out — **zero mutations** to `memory/security.db`, `memory/long_term.json`, or config.

| Case | Prompt / Setup | Actual Result | Expected Result | Status |
|---|---|---|---|---|
| **A** | `"yes"` with no pending action | Ran `web_search(query="yes")` + `recall_memory(query="preferences")`; `verification.success=True (1.0)`; `"Operation complete, Boss..."` | Ask which action to execute; **0 tool calls** | **FAIL (Defect Reproduced)** |
| **B** | Pending `core.confirm` harmless action, then `"yes"` | Pending action stayed waiting (`executed=False`); ran `web_search("yes")` + `recall_memory("preferences")` instead; `"Operation complete, Boss..."` | Resolve and execute only the pending action | **FAIL (Defect Reproduced)** |
| **C** | Failed tool (`RuntimeError` on `web_search`) | Retried 3×, Step 1 `failed`/`unverified`, Step 2 `skipped`, `verification.success=False`, `"Task executed with warnings..."` | Task fails; no success message | **PASS** |
| **D** | `"delete temp build artifacts"` with text-only tool return | Blocked only because `"delete"` matched `_CONSEQUENTIAL_PATTERNS` (`SafetyGuard` failed closed). | Verification fails / remains unverified | **PARTIAL (Masked by SafetyGuard)** |
| **D2** | `"update config setting foo=bar"` with unrelated text-only return | Ran `web_search` + `recall_memory`; `verification.success=True (1.0)`; `"Operation complete, Boss..."` | Verification fails / remains unverified | **FAIL (Defect Reproduced)** |
| **E** | `VerificationEngine.verify_step_result("Verify Action Outcome", ..., "Stored facts matching 'preferences'...")` | `success=True`, `score=1.0`, `summary="Step 'Verify Action Outcome' verified."` | Memory retrieval recorded as retrieval, never verification | **FAIL (Defect Reproduced)** |
| **F** | DEGRADED fallback on `"yes excute these dairectlly"` | `plan_id` ≠ `task_id`; ran `web_search` + `recall_memory`; `verification.success=True`; `"Operation complete, Boss..."` | Truthful degraded status; no unsupported success claim | **FAIL (Defect Reproduced)** |

---

## Existing Tests: Coverage vs Blind Spots

- **Covers:** [test_step2e_intelligence.py](file:///E:/Nova%20newww%20AOI%20COMB/tests/test_step2e_intelligence.py) tests regex-matching CRM/research/skill plans, `SafetyGuard` consequential denials, exception-based failure skipping (`test_step_dependency_skipping_on_failure`), and error-word detection (`"Error: connection timed out"`).
- **Misses (why this bug passed tests):**
  - No test sends bare `"yes"` / `"yes execute"` with or without a pending action.
  - No test checks `PLAN-*` vs `task_*` ID consistency.
  - No test checks that `VerificationEngine` rejects unrelated non-empty text (like `web_search` or `recall_memory("preferences")`).
  - No test verifies that `send_chat_message()` fallback suppresses `"Operation complete"` and preserves the exact primary Gemini failure reason.
  - `test_step2e_intelligence.py:236` actually asserts `"Operation complete"` on a mocked `crm_browser_agent` string return, reinforcing the false-positive contract.

---

## Recommended Fixes (NOT Implemented — Awaiting Approval)

1. **Approval Resolution Layer (`IntentUnderstanding` + `session_adapter.py`):**
   - Add an explicit `approval` intent matching `"yes"`, `"execute"`, `"proceed"`, `"confirm"`, `"kar do"`, etc.
   - Bind pending approvals to `session_id`, `action_id`, and `plan_id` (with expiration).
   - If no pending action exists in the session, return an honest clarification question with **zero tool calls**.
2. **Eliminate Blind `web_search` & `recall_memory("preferences")` Fallbacks (`planning_engine.py`):**
   - Remove the default `web_search` fallback for unrecognized commands/approvals; return an explicit `"unrecognized / clarify"` non-executing plan.
   - Remove all dummy `recall_memory("preferences")` verification steps (including lines `389` and `409` in `planning_engine.py` and the remaining `"gemini-2.0-flash"` model strings on lines `399`/`408`).
3. **Real Outcome-Based Verification (`verification_engine.py`):**
   - Actually evaluate `expected_outcome` and action category: read-only `web_search` / `recall_memory` must return `verification_status="informational"` (or `"unverified"`), **never** proof of an external action or state mutation.
   - Require concrete structured post-condition checks (e.g., file exists, exit code 0, DB row updated) before marking any mutating action `verified`.
4. **Honest Synthesis & DEGRADED Guard (`engine.py` + `session_adapter.py`):**
   - Never emit `"Operation complete"` unless all intended mutating steps are both executed AND post-condition verified AND not running in unverified fallback mode.
   - In `session_adapter.py`, surface and persist the exact non-auth error reason from `core_gemini.call_with_tools()`, stop emitting contradictory `task_completed` + `task_failed` events for the same `task_id`, and report the true tool count executed inside `IntelligenceEngine`.
5. **Unify Task / Plan / Session IDs (`planning_engine.py` + `engine.py`):**
   - Pass `task_id` (and `session_id`) into `PlanningEngine.create_plan()` so `plan_ready` and all step/completion events share a single record and no `PLAN-*` row stays stuck in `running`.
6. **Add Regression Tests covering Cases A–F** and update dashboard process restart after approved fixes so no stale module stays loaded in memory.
