# RIA AI — behaviour, routing, website-action and NSE audit (24-12-2026)

This audit came out of live user testing on TEST. Nothing was redesigned: `ria_engine/`, `ria-research`, `ria-macro`,
`ria-upload-review`, `ria-demat-review`, `ria-financial-plan` and `ria-report-card` are unchanged. The work is in
`public/index.html` (the RIA desk, the router and the forms), plus `nseGet()` in `server.js`.

## 1. Result first
- The AI brief (`aiSystemBrief`) and `BOSS_ANSWER_RULES` now have a **RESULT FIRST** rule. The first line gives the direct
  result. There is no background, no methodology paragraph and no closing summary unless the user asks for one
  ("kaise aaya", "kaise nikala", "how was this calculated", "why", "summary do").
- Answers that BOSS builds itself keep their method on the turn in `turn.explain`. `RIA_EXPLAIN_RE` shows that method
  when the user asks for it. The total AUM answer is the first one to work this way: it shows the total, scope, source
  and date, and "kaise nikala" shows how it was made up, the client counts and the notes. SOP leaves keep their
  "notes" for "why". A model answer has no `explain`, so "why" goes to the model, which sees the history.

## 2. Drill-down pills for multi-path SOPs (`RIA_TREES`)
Seven trees: **transmission, mandate, KYC, nomination, redemption / switch / SWP / STP, account opening, bank change**.
- Each fork asks one question and shows 2–5 pills. A pill, the option's number, or words that pick exactly one option
  all move down.
- A question that already names a branch skips that fork. For example, "demat transmission sole holder with nominee
  documents" goes straight to the checklist.
- A leaf shows only that branch's steps, documents and TAT. Leaves come from three places:
  - a registry guide (`sop-registry.json`), shown with its deck, as the SOP route shows it;
  - a `BOSS_SOPS` entry, where `dKey` picks one branch of that entry's documents;
  - text written in the tree, for the demat transmission branches that no guide covers. These leaves carry a note to
    confirm the DP / RTA's current form and the ₹5 lakh threshold.
- There are 76 leaves. The suite renders every one of them and checks that it holds a checklist and never says Buy / Sell.
- **Single-path SOPs keep the existing SOP route.** No compliance SOP has branches, so none became a tree.

## 3. One field, nothing else
`riaSurgicalFields(q)` recognises a question that asks for one or more client fields and nothing else:
DOB, age, PAN, mobile, email, address, nominee, IIN / UCC, anniversary, occupation, bank, risk profile, KYC, mandate,
AUM, SIP, RM and branch. Such a question gets "**Name — Field:** value" and nothing more.
- The full profile card comes only for "details / profile / info".
- The answer turn is `private`, so it is never sent to a model with a later question. It has no download.
- **PAN and other protected fields follow Setup › Field security.** This is BOSS's own per-role rule
  (`fieldVisible('CMS', …)`). A role the rule hides a field from is told why, and is not shown the value.
- Record scope still comes from the server (`access.js`). The browser only ever holds the clients the user may see.

## 4. Pronoun lock
- A "which client?" list now clears the client in hand (`ai.activeClient`) and remembers the candidates (`ai.lastPick`).
- "iska / iski / inka / his / her…" with a field resolves only to the single client locked in the conversation.
- With no single client locked, RIA asks "Which client?":
  - with the same pills, if a list is waiting;
  - with the client open on screen as one pill, if there is one;
  - otherwise by name / PAN / mobile lookup.
- Pronoun words can no longer be mistaken for a client's name.

## 5. Website map and guided forms
RIA already knew every page in the left rail: `bossPages()` is built from `NAV_GROUPS` and Setup's live switches, and
`bossOpen()` opens them. The new piece is `RIA_FORMS`. For a request to create or edit a record, it asks
**Fresh / Existing**, then opens the real form:

| Request | Fresh | Existing |
|---|---|---|
| DBT | `openBusinessForm(null, client)`: the DBT sheet, on the client when one is named | the client's DBT entry (one opens directly; several show as pills) |
| Transaction / SIP entry | `openTransactionForm(null, client)` (SIP pre-selects the SIP type) | the client's transactions |
| Client onboarding | `openClientForm(null)` | `openClientForm(id)` |
| Mandate details | — | the client's record, scrolled to its mandate fields |
| Lead (LMS) | `openLeadForm()` | the lead, found by name |
| Task (DST) | `openTaskForm(null, client)` | the client's open tasks |
| Review (RMS) / Meeting | `openReviewForm` / `openMeetingForm` | the client's reviews / meetings |
| Leave | `hrOpenLeaveRequest()` (opens directly) | — |
| DWT / DJT | opens the page | — |

How the requests are told apart:
- "DBT dikhao" still opens the page.
- "DBT kaise banate hain" is still a question.
- Every open first checks the module's permission (`can()`).

## 6. NSE: what is connected
- **There is no NSE MCP server anywhere in this codebase.** No MCP connector type exists. The only text mentioning
  "MCP" is Cursor setup help.
- NSE is reached by direct HTTPS reads from the server. They go only to NSE hosts (`NSE_HOSTS`), and no client data is
  sent:
  - **FII / DII cash flows**: `riaFiiDii()` reads `/api/fiidiiTradeReact`. The result is kept 3 hours, and the engine
    keeps the last good one for 2 days. It feeds the Market Pulse.
  - **Nifty 50 P/E and P/B**: `nseNiftyValuation()` reads `/api/allIndices`. The result is kept 3 hours and feeds the
    macro auto-fill.
- **Bug fixed.** The FII / DII read sent no cookie. NSE answers 401 / 403, or an HTML page, until the visitor has opened
  its home page, so on a real server the pulse could only say "FII / DII: not available — NSE answered 401". Both reads
  now go through `nseGet()`. On 401 / 403 / HTML it takes the cookies from the site's home page (kept 10 minutes) and
  asks once more.
- Display: the table shows "Gross purchases / Gross sales / Net", then "As of <date> · Source: NSE (provisional FII / DII
  cash-market data)". Last-good data is labelled as such. Buy / Sell never appears, though NSE's own field names are
  buyValue / sellValue.
- Not from NSE:
  - quotes, technicals and index levels come from Yahoo Finance;
  - NAVs come from AMFI / mfapi.in.
- No feed provides corporate actions, announcements or option-chain data. RIA says so rather than guessing.

### Live check on TEST (after deploy)
1. As an admin, open `https://test.freedomlifex.in/api/ria/research/feeds`. "NSE FII / DII" should be `ok: true` with
   that day's date.
2. In RIA AI, ask "FII DII data". The table should end with "_As of <date> · Source: NSE …_".
3. If NSE still refuses, the TEST server's IP is blocked by NSE. The pulse then says "not available" and names the reason.

## Tests
- `tests/suites/ria-guided-flows.js`, 15 steps:
  - one field only; multi-turn pronouns;
  - the list → "Which client?" → pick flow; the no-client case; Field security;
  - the full card on "details";
  - result-first AUM and "kaise nikala";
  - transmission pills → branch → checklist, including typed answers and a named branch;
  - six other trees;
  - every leaf rendering, with no Buy / Sell;
  - DBT Fresh / Existing opening the real forms; lead, transaction and leave forms;
  - the brief's rules.
- `tests/suites/ria-nse-feed.js`: a fake NSE that refuses requests without its cookie. Checks the cookie dance, the
  pulse table, "As of · Source: NSE", no Buy / Sell, and that no client data reaches NSE.
- `ria_engine/tests/test_nse_pulse.py`: rendering of the pulse's FII / DII section. Checks the table, the as-of line,
  the stale label, a failed read, and no order words.
