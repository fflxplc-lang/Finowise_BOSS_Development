# Step 1 audit: why the server freezes, and what moving to MySQL involves (15-12-2026)

Nothing in the code was changed for this audit. All figures come from this
repo (the test copy). They were measured on a copy of the live-shaped
synthetic store in `tests/.work/perf-prod/data.json`: 53.4 MB in 3,213 keys,
with 60 team members and 4,500 clients. The live firm's store was last reported at
126 MB in about 3,300 keys, so every cost below that scales with store size
should be read at roughly 2.4×. The live VPS is also slower than this machine.

## 1. Root cause of the 10–13 s freezes

Node runs everything on one thread. While it is busy, every request waits:
loads, saves, sign-in, `/api/health`. The freeze users feel is the event loop
being held. I measured it by polling `/api/health` during each operation.

| operation | server busy | /api/health worst wait | at live size (×2.4, est.) |
|---|---:|---:|---:|
| **Reminder tick** (runs every 30 s, 60 people, after 10:00) | **1,919 ms** | **1,895 ms** | **~4.6 s here, 10 s+ on the VPS** |
| 30 people loading the app at once | 5,476 ms total | 728 ms | ~1.7 s |
| One whole 5 MB clients store PUT | 276 ms | 249 ms | ~0.6 s |
| One client row patch (normal save) | 164 ms | 143 ms | ~0.4 s |
| Parse whole data.json once | 159 ms | — | ~380 ms |
| Stringify whole data.json once | 105 ms | — | ~250 ms |

### 1a. Main cause: the reminder tick (`server.js`, `reminderTick`, every 30 s)

`setInterval(() => reminderTick(), 30000)` (server.js:7670) runs
`attendanceReminders`, `dwtReminders`, `insuranceRenewalReminders` and
`djtDailyEmails`. These loop over every team member, and **inside that loop
they re-parse whole stores**:

- `scheduledToday(memberId)` calls `storeList('meetings')`,
  `storeList('callEntries')` and `storeList('workActivities')` once **per member**.
- `hrDayRecord` / `hrEverIn` / `activeMembers` re-parse `hrAttendance` and
  `team` once per member.
- `nameOfClient` / `nameOfLead` run `storeList('clients').find(...)`. That parses
  the whole clients store (5 MB here) **once per name looked up**.
- `insuranceRenewalReminders` parses `clients` and `insPolicies` every 30 s
  after 10:00.
- `dwtPrefs` and friends call `storeObj('config')` repeatedly.

The cost is therefore **members × store size, every 30 seconds**. It grows on two
axes at once, which matches the report that freezes got worse as the firm grew.
At 53 MB and 60 people it holds the server for 1.9 s. At 126 MB, with more people
and real meetings and callEntries (the bench store has none), 10–13 s fits.

### 1b. Every save rewrites the whole data.json on disk

`writeToDisk()` (server.js:318) streams **every store** to `data.json.tmp` and
renames it, after any change. Writes are coalesced and fragments are cached, so
the CPU cost is moderate. But each save is a 126 MB disk write on the VPS. With
many users saving, the disk stays busy continuously, and backups taken during
that time copy a moving file.

### 1c. Whole-store parsing on every request

- `storeList(key)` / `storeObj(key)` `JSON.parse` the whole store on each call
  (72 `storeList` call sites).
- `putList` stringifies it back (30 call sites).
- There are 48 `JSON.parse` and 87 `JSON.stringify` calls in server.js.
- A one-row patch to clients costs 164 ms because the 5 MB store is parsed,
  changed and re-serialised.

### 1d. The browser downloads the database

- `loadAll` / `loadAllStores` in `public/index.html` (105,694 lines) fetch
  **every store the user can see** into `DB.*`: 88 collections, referenced
  2,761 times.
- An RM's cold load is 6.69 MB (234 ms server time). Admins get everything.
- Every screen, filter, total and dashboard is computed in the browser from
  those arrays.
- There are **717 `save()` call sites**: config 130, clients 75, leads 56,
  tasks 41, team 39, reviews 35, recommendations 24, meetings 22, and others.
- Live updates (SSE `liveRefresh`) re-fetch whole changed stores.

### 1e. Memory

The server holds the whole store as text, plus caches. Its resident memory (RSS) was
**568 MB for a 53 MB file**, about 10×. At 126 MB that is over 1 GB on a small
VPS, which brings swap and GC pauses with it.

### 1f. Other findings

- **Synchronous file calls in server.js:** 42 in total.
  - Most run at start-up or on rare admin actions.
  - None are on the per-save path, except history append (monthly jsonl).
- **Scheduled work:** two background jobs, plus keep-alives.
  - The 30 s reminder tick.
  - `calls.js:725` reminder interval.
  - SSE keep-alive beats every 25 s.
  - There is no separate worker. Imports (RTA, Excel), exports and reports all
    run on the request thread or in the browser.
- **Monitoring:** there is no event-loop-lag metric. The only signal is
  `/api/load-stats` (store sizes). Freezes cannot be seen from the server today.
- **Routes:**
  - server.js: 109
  - chat.js: 25
  - calls.js: 18
  - lms-videos.js: 11
  - skill-center-server.js: 3

  Most data flows through the generic `/api/storage/:key`,
  `/api/storage-batch` and `/api/public/patch`, not through per-module APIs.

## 2. Access control as it stands (Step 3 baseline)

`access.js` already enforces record scope **on the server**, so this is not
browser-only any more:

- Scopes are own / team (reporting tree) / branch / all. They can be combined
  ("team,branch").
- Ops gets branch-wide rules per module.
- Leads, clients and reviews are scoped directly. Client-mapped stores are
  scoped through their client: business, transactions, holdings, SIPs and others.
- Self-escalation is blocked. Nobody can change their own role, scope, permissions
  or branch.
- `CRM_RECORD_SCOPE=off` turns it off.

**Its cost:** scope is applied by filtering the whole parsed store per request.
In MySQL the same rules become `WHERE` clauses on indexed columns
(`rm_id`, `branch_id`, the reporting-tree closure table). The rules themselves
must carry over unchanged; Step 10 says not to change business permissions.

## 3. What MySQL fixes and what it does not

Moving storage to MySQL removes 1b, 1c and 1e. It does **not** by itself fix:

- **1a, the reminder tick.** It needs rewriting as indexed queries, or as a
  single pass per tick, whichever store backs it.
- **1d, the whole-DB browser.** The 717 save sites and 2,761 `DB.*` reads assume
  every row is in memory. Server-side pagination (Step 5/6) means rewriting
  each module's screens. This is the largest part of the project by far, and it
  has to be done module by module, not in one cutover.

## 4. Proposed order of work

1. **Immediate fix, no MySQL needed, low risk.** Rewrite the reminder tick to
   parse each store once per tick and index by member. Add event-loop-lag
   monitoring (`perf_hooks.monitorEventLoopDelay`) to `/api/load-stats` and the
   log. This should remove the 10–13 s freezes on its own, and the monitor will
   show whether it did.
2. **MySQL foundation.**
   - Pool via `mysql2`, which is pure JS, so it is allowed.
   - Versioned migrations.
   - A repository layer behind the existing `storeList` / `putList` / patch API.
   - The browser keeps working unchanged.
   - Credentials go in app.env only.
3. **Repeatable migration script.**
   - data.json → MySQL in batches.
   - Validated by counts and totals per collection.
   - data.json is never modified.
   - Rehearsed on the test server.
   - Write-pause cutover with a one-switch rollback to JSON.
4. **Module by module:**
   - Server-side paginated APIs, scope as SQL, record-level PATCH with
     optimistic version checks.
   - Then switch each module's screens from `DB.*` to those APIs.
   - Order: clients, leads, tasks, meetings, reviews, then the rest.
5. **Background worker** for imports, exports, reports, backups and reminders.
6. **Load test** at 200–500 concurrent users with the existing perf harness,
   extended. Regression suites must pass before any deploy.

## 5. Decisions needed from the owner

- **A MySQL 8.4 server.**
  - Install it on the VPS (or use a managed instance).
  - Create a database and a user for the test site, and later for live.
  - Put the credentials in `/home/finowise-test/app.env`.
  - I cannot reach the VPS from here. Locally I can only test against a MySQL
    in this container.
- **Scope.**
  - This is the test repo; the production repo is separate and outside this
    session.
  - Is the plan to prove everything on test.freedomlifex.in and then port it?
- **Targets.** For example, p95 API < 300 ms, no event-loop stall > 200 ms,
  at 500 concurrent users.
- **Go-ahead for step 4.1** (the reminder fix plus the lag monitor) first, ahead of MySQL.

## 6. Step 4.1 done: the reminder tick and the freeze monitor (15-12-2026)

To re-run: `node tests/perf/prod-scale-bench.js && node tests/perf/reminder-tick-bench.js`.
The bench uses a 104 MB synthetic store with 60 people and a year of meetings, calls, tasks
and DWT activities (about five of each per person today). It runs three ticks at 11:00 IST.

| tick | before | after |
|---|---:|---:|
| first (sends the day's 471 reminders) | **32,947 ms** | **609 ms** |
| steady state (every 30 s, all day) | **26,763–27,690 ms** | **158–175 ms** |

Before the fix, a tick froze the server for about 28 s and ticks start every 30 s, so the
server was frozen almost continuously. That is the 10–13 s freezes, and worse.

**The fixes (server.js):**
- **Each store is parsed once per tick and grouped by person** (`tickList` / `tickRows`).
  - A group is reused only while the store's text is unchanged, so a save during a tick
    is read afresh.
  - Outside a tick, every helper reads exactly as before.
- **The DJT letter is no longer rebuilt for people it was already sent to.** Before, it
  was rebuilt for every person on every tick from 09:00 to midnight, then thrown away.
- **Notifications raised together are written together** (`flushNotes`). Before, each
  one parsed and rewrote the whole notifications list. Renewal letters reuse the parsed
  communications list (`appendRows`), but only while nobody else has written it.

**Same behaviour:** old and new code were run on the same store.
- Notifications (306), reminder log (471), sent-ledger (426) and policy history were
  identical.
- Suites passed: reminders-server, djt-daily-email, insurance-workflow,
  insurance-changes, and the six attendance, six DWT and two HR suites, plus notif-dst
  and ria-attendance.

**Freeze monitor.** `/api/load-stats` now carries `eventLoop`:
- Event-loop delay p50 / p99 / max per minute, for the last 15 minutes.
- The last 50 stalls of 1 s or more (`CRM_STALL_MS` changes the threshold), with what
  was running.
- When the last reminder tick ran and how long it took.
- Server memory.

Every stall is also written to the server log as `event loop stalled N ms`. These are
numbers only; no data from the store is included.
