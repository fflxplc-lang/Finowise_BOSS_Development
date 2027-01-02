/* BOSS — Production Server
 * Real Node.js backend, replacing the browser-only window.storage
 * mechanism the prototype used, which never left the browser.
 *
 * Storage: a single JSON file on disk (data.json), read into memory on
 * boot and written back on every change. No native dependencies — the
 * first version of this used better-sqlite3, but that requires compiling
 * C++ against Node's headers at install time, which fails outright on
 * networks that block nodejs.org (confirmed by actually trying it before
 * shipping this). A plain JSON file has no such risk, and at the scale
 * this CRM's actual storage needs (a few dozen named keys, not millions
 * of rows), it's a perfectly real, durable choice — verified below by
 * actually writing, restarting the process, and reading it back.
 *
 * WHAT THIS FIXES: data now lives in a real file on disk, durable across
 * restarts, shared correctly across every real device that hits this
 * server — not per-browser, not ephemeral, not dependent on any one
 * browser session staying open.
 *
 * WHAT THIS DOES NOT FIX (see README.md "Honest Limitations" section):
 * there is still no real user authentication, and the role/permission
 * rules are still only enforced in the browser's JavaScript. The
 * CRM_API_KEY check below is a minimal shared-secret gate to keep the API
 * off the open internet — it is NOT equivalent to per-user login security.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const net = require('net');
const tls = require('tls');
const https = require('https');
// A model the firm runs is often on its own network over plain http; the
// outward-facing probes still refuse it, and only the self-hosted adapter uses this.
const http = require('http');

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.CRM_API_KEY || null; // set this in production — see README.md
const DB_FILE = process.env.CRM_DB_FILE || path.join(__dirname, 'data.json');
// Connection credentials live in their OWN file, never in data.json.
// data.json is handed to any signed-in browser through /api/storage, so an SMTP
// password kept there would be readable by every user of the CRM. This file is
// only ever read by this process: secrets go in, and the API never sends one back
// out. It sits beside data.json, which in production is outside the repo.
const CONN_FILE = process.env.CRM_CONNECTIONS_FILE || path.join(path.dirname(DB_FILE), 'connections.json');

// Sign-in. One account per person: email and password, kept in SQLite beside
// the data file. This replaces the single shared access code the CRM used to
// have, so the door now records who opened it rather than only that someone did.
//
// SQLite comes from node:sqlite, built into Node 22 — not better-sqlite3, which
// compiles at install time and would break npm ci on this VPS.
const USERS_DB_FILE = process.env.CRM_USERS_DB || path.join(path.dirname(DB_FILE), 'users.db');
const usersDb = new DatabaseSync(USERS_DB_FILE);
usersDb.exec('PRAGMA journal_mode = WAL');
usersDb.exec('PRAGMA busy_timeout = 5000');
usersDb.exec(`CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
)`);
// Added after the table existed, so guard it: 'user' or 'admin'. The only
// difference is that an admin can add accounts; both see the same CRM.
if (!usersDb.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'role'").get()) {
  usersDb.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
}
// An account belongs to a team member. The CRM creates it when the member is
// created and keeps it in step, so there is one person, one record and one
// sign-in rather than the same human typed in twice.
//
//   member_id       the CRM team member this account is                                     
//   crm_role        their role in the CRM, kept for display — the gate only knows admin/user
//   active          a deactivated member cannot sign in, and any open session ends at once
//   issued_password the generated password, readable by an admin until the person uses it
//   last_login_at   when they first proved they had it
const USER_COLUMNS = {
  member_id: "ALTER TABLE users ADD COLUMN member_id TEXT",
  crm_role: "ALTER TABLE users ADD COLUMN crm_role TEXT",
  active: "ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1",
  issued_password: "ALTER TABLE users ADD COLUMN issued_password TEXT",
  last_login_at: "ALTER TABLE users ADD COLUMN last_login_at TEXT",
  // Two-step sign-in: after the password, a code emailed to this address.
  two_factor: "ALTER TABLE users ADD COLUMN two_factor INTEGER NOT NULL DEFAULT 0",
  // Password management. When the person last set a password of their own;
  // whether the one they have was issued (by account creation, a reset or a
  // temporary password) and must be replaced at their next sign-in; and a
  // pending reset link — only its hash, and when it stops working.
  password_set_at: "ALTER TABLE users ADD COLUMN password_set_at TEXT",
  must_change: "ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0",
  reset_hash: "ALTER TABLE users ADD COLUMN reset_hash TEXT",
  reset_expires: "ALTER TABLE users ADD COLUMN reset_expires INTEGER",
  reset_requested_at: "ALTER TABLE users ADD COLUMN reset_requested_at TEXT",
};
for (const [column, ddl] of Object.entries(USER_COLUMNS)) {
  if (!usersDb.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = ?").get(column)) usersDb.exec(ddl);
}
/* No password is kept readable, by anyone. An issued password used to wait
   here in plain text until the person signed in, so an admin could read it
   off their profile; it is the one thing the firm asked never to happen. A
   password still waiting is dropped (the hash it was made from stays, so it
   still signs them in) and the account is marked to choose its own at the
   next sign-in. */
usersDb.exec("UPDATE users SET must_change = 1, issued_password = NULL WHERE issued_password IS NOT NULL");
const findUserByEmail = usersDb.prepare('SELECT * FROM users WHERE email = ?');
const findUserById = usersDb.prepare('SELECT * FROM users WHERE id = ?');
const findUserByMember = usersDb.prepare('SELECT * FROM users WHERE member_id = ?');
const listUsers = usersDb.prepare('SELECT * FROM users ORDER BY id');
/* An account with no team member behind it was only ever made by the
   form on /users, which is gone — Team Members makes the person and the
   account together, through insertMemberUser below. The command line
   (scripts/user.js) has its own statement for the first account on a
   fresh system, which is the one case Team Members cannot cover. */
const insertMemberUser = usersDb.prepare(
  'INSERT INTO users (email, password_hash, role, member_id, crm_role, active, issued_password) VALUES (?, ?, ?, ?, ?, ?, ?)');
const updateUserAccount = usersDb.prepare(
  'UPDATE users SET email = ?, role = ?, member_id = ?, crm_role = ?, active = ? WHERE id = ?');
const updateUserPassword = usersDb.prepare('UPDATE users SET password_hash = ?, issued_password = ? WHERE id = ?');
/* An issued password (a new account, a temporary one) is hashed like any
   other and never kept readable; the person must replace it when they sign in. */
const setIssuedPassword = usersDb.prepare('UPDATE users SET password_hash = ?, issued_password = NULL, must_change = 1, reset_hash = NULL, reset_expires = NULL WHERE id = ?');
const setOwnPassword = usersDb.prepare("UPDATE users SET password_hash = ?, issued_password = NULL, must_change = 0, password_set_at = datetime('now'), reset_hash = NULL, reset_expires = NULL WHERE id = ?");
const setResetToken = usersDb.prepare("UPDATE users SET reset_hash = ?, reset_expires = ?, reset_requested_at = datetime('now') WHERE id = ?");
const findUserByReset = usersDb.prepare('SELECT * FROM users WHERE reset_hash = ?');
const RESET_TTL_MS = 24 * 60 * 60 * 1000;
/* What a password has to be: long enough, and not one kind of character. The
   browser says the same thing as it is typed; this is the rule that counts. */
function passwordProblem(p) {
  p = String(p || '');
  if (p.length < 8) return 'A password needs at least 8 characters.';
  if (p.length > 128) return 'A password can be at most 128 characters.';
  if (!/[a-z]/.test(p) || !/[A-Z]/.test(p)) return 'A password needs both capital and small letters.';
  if (!/[0-9]/.test(p)) return 'A password needs at least one number.';
  if (!/[^A-Za-z0-9]/.test(p)) return 'A password needs at least one symbol, such as ! @ # or $.';
  return null;
}
function resetHash(token) { return crypto.createHash('sha256').update(String(token || '')).digest('hex'); }
function originOf(req) {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  return proto.split(',')[0].trim() + '://' + req.get('host');
}
const noteUserLogin = usersDb.prepare("UPDATE users SET last_login_at = datetime('now'), issued_password = NULL WHERE id = ?");
const deleteUserById = usersDb.prepare('DELETE FROM users WHERE id = ?');
const setUserTwoFactor = usersDb.prepare('UPDATE users SET two_factor = ? WHERE id = ?');

// A password somebody has to read off a screen and type once. No look-alike
// characters, and enough of them that the length is doing the work.
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function generatePassword(length) {
  const n = length || 14;
  let out = '';
  for (let i = 0; i < n; i++) out += PASSWORD_ALPHABET[crypto.randomInt(PASSWORD_ALPHABET.length)];
  return out;
}
// What the CRM is told about an account. The password only ever leaves here
// while it is still unused; once the person has signed in there is nothing to
// show and a new one has to be issued.
function accountJson(u) {
  if (!u) return null;
  return {
    id: u.id, email: u.email, role: u.role, crmRole: u.crm_role || '', memberId: u.member_id || '',
    active: u.active === undefined ? 1 : u.active, createdAt: u.created_at, lastLoginAt: u.last_login_at || null,
    // Where the person is with their password — never the password itself.
    mustChange: !!u.must_change, passwordSetAt: u.password_set_at || null,
    resetRequestedAt: u.reset_requested_at || null,
    resetPending: !!(u.reset_hash && u.reset_expires && u.reset_expires > Date.now()),
    twoFactor: !!u.two_factor,
  };
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(plain, salt, 64).toString('hex');
}

function passwordMatches(plain, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const want = Buffer.from(hash, 'hex');
  const got = crypto.scryptSync(plain, salt, want.length);
  return crypto.timingSafeEqual(want, got);
}
// Persist this across restarts or every deploy signs everyone out.
const SESSION_SECRET = process.env.CRM_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE = 'finowise_session';

// Load the whole store into memory once at boot; every request reads/writes this
// object, and writeToDisk() persists it. Simple, and correct at this scale.
let store = {};
/* The journal beside data.json (see SAVING WRITES ONLY WHAT CHANGED, below) is replayed here, onto the
   store as read, before anything at start changes it. */
const JOURNAL_ON = String(process.env.CRM_JOURNAL || '').toLowerCase() !== 'off';
const JOURNAL_HEAD = '{"journal":1,"base":"';
const JOURNAL_ZERO = '0'.repeat(40);            // "continues the journal before it"
function journalList() {
  const dir = path.dirname(DB_FILE), base = path.basename(DB_FILE) + '.journal.';
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  return names.filter((f) => f.indexOf(base) === 0 && /^\d+$/.test(f.slice(base.length)))
    .map((f) => ({ n: Number(f.slice(base.length)), file: path.join(dir, f) })).sort((a, b) => a.n - b.n);
}
function journalApply(st, e) {
  const [op, k] = e;
  if (op === 's') { st[k] = e[2]; return true; }
  if (op === 'd') { delete st[k]; return true; }
  if (op === 'p') {
    const cur = st[k];
    if (typeof cur !== 'string' || cur.length !== e[2]) return false;
    st[k] = cur.slice(0, e[3]) + e[5] + cur.slice(cur.length - e[4]);
    return true;
  }
  return false;
}
let journalBootInfo = { hash: crypto.createHash('sha1').update('').digest('hex'), size: 0, next: 1, replayed: 0, refused: 0, had: 0 };
/* WHERE THE DATA LIVES (16-12-2026). CRM_STORAGE=mysql: in MySQL (db/), loaded here as the server
   starts and saved record by record as it changes (db/persist.js); data.json is neither read nor
   written. Otherwise: data.json, as always. */
const STORAGE_MYSQL = String(process.env.CRM_STORAGE || '').toLowerCase() === 'mysql';
let persister = null;
if (STORAGE_MYSQL) {
  const t0 = Date.now();
  let loaded;
  try {
    const out = require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'db', 'load-sync.js')],
      { env: process.env, maxBuffer: 4 * 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    loaded = JSON.parse(out.toString('utf8'));
  } catch (e) {
    // Never start on an empty store when the database is there but unreachable: stop, say why.
    console.error('CRM_STORAGE=mysql but the stores could not be loaded from MySQL. Not starting. ' + (e && e.message || e));
    process.exit(1);
  }
  store = loaded.texts;
  persister = require('./db/persist').makePersister({ pool: require('./db/mysql').makePool(process.env), store, meta: loaded.meta, inline: process.env.CRM_MYSQL_DIFF === 'inline' });
  console.log('Loaded ' + Object.keys(store).length + ' stores from MySQL in ' + (Date.now() - t0) + ' ms');
  /* A restart (every deploy) saves what is in hand first: stopCleanly, near the end of this file. */
} else if (fs.existsSync(DB_FILE)) {
  try {
    const buf = fs.readFileSync(DB_FILE);
    journalBootInfo.hash = crypto.createHash('sha1').update(buf).digest('hex');
    journalBootInfo.size = buf.length;
    store = JSON.parse(buf.toString('utf8'));
  }
  catch (e) { console.error('Could not parse existing data.json — starting from an empty store. Original error:', e.message); }
}
(function journalReplay(r) {
  if (STORAGE_MYSQL) return;            // MySQL holds the data: there is no data.json journal
  const all = journalList();
  r.had = all.length;
  if (all.length) r.next = all[all.length - 1].n + 1;
  let from = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    let head = '';
    try { const fd = fs.openSync(all[i].file, 'r'); const b = Buffer.alloc(JOURNAL_HEAD.length + 40); fs.readSync(fd, b, 0, b.length, 0); fs.closeSync(fd); head = b.toString('utf8'); }
    catch (e) { continue; }
    if (head === JOURNAL_HEAD + r.hash) { from = i; break; }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  all.forEach((j, i) => {
    if (i < from) { try { fs.unlinkSync(j.file); } catch (e) { /* gone */ } return; }        // already in data.json
    if (from < 0) {                                              // continues some other data.json: never applied
      try { fs.renameSync(j.file, j.file + '.unapplied-' + stamp); } catch (e) { /* left */ }
      console.error('JOURNAL ' + path.basename(j.file) + ' does not continue this data.json; set aside, not applied');
      return;
    }
    const lines = fs.readFileSync(j.file, 'utf8').split('\n');
    for (let l = 1; l < lines.length; l++) {
      if (!lines[l]) continue;
      let e; try { e = JSON.parse(lines[l]); } catch (err) {
        if (l === lines.length - 1) break;                       // the last line, cut off by a stop mid-write
        console.error('JOURNAL ' + path.basename(j.file) + ' line ' + (l + 1) + ' could not be read; skipped'); r.refused++; continue;
      }
      if (journalApply(store, e)) r.replayed++;
      else { r.refused++; console.error('JOURNAL ' + path.basename(j.file) + ' line ' + (l + 1) + ' (' + e[1] + ') does not fit; skipped'); }
    }
  });
  if (r.replayed || r.refused) console.log('Journal: ' + r.replayed + ' change(s) replayed onto data.json' + (r.refused ? ', ' + r.refused + ' skipped' : ''));
})(journalBootInfo);
const bootDisk = Object.assign({}, store);                       // what data.json and its journal hold, before start-up repairs
/* Client links on file get their id (made from their token) once; nothing else
   about them changes. See linkIds (19-11-2026). */
try { const l = store.docLinks ? JSON.parse(store.docLinks) : null; if (Array.isArray(l) && linkIds(l)) store.docLinks = JSON.stringify(l); } catch (e) {}
/* IMPORT HISTORY LINES GET AN ID (15-12-2026). Reported: imports could not be deleted. Lines written before
   import history lines had ids made every save of the list a whole write (a row without an id cannot be
   saved as a change), and a whole write keeps the rows it leaves out — so the line a Delete took away came
   straight back. Each such line gets an id made from what it records, the same every time, so a page that
   still holds it without one names the same line. */
function importHistoryIds(list) {
  let n = 0;
  (Array.isArray(list) ? list : []).forEach((h) => { if (h && typeof h === 'object' && (h.id === undefined || h.id === null || h.id === '')) {
    h.id = 'IMH-' + crypto.createHash('sha1').update(JSON.stringify([h.module, h.file, h.date, h.total, h.imported, h.skipped])).digest('hex').slice(0, 12); n++; } });
  return n;
}
try { const l = store.importHistory ? JSON.parse(store.importHistory) : null; if (Array.isArray(l) && importHistoryIds(l)) store.importHistory = JSON.stringify(l); } catch (e) {}
/* ---------------------------------------------------------------------
   LIVE UPDATES — one stream for the whole system

   A client fills in their form on their own link; the adviser is looking at
   the record on another screen. Until now the adviser had to press reload to
   see it. This is the one mechanism that fixes that everywhere rather than
   per module: every write the server accepts bumps a version and names the
   collections it touched, and every signed-in browser hears about it over
   one Server-Sent Events stream and re-reads just those collections.

   SSE rather than WebSockets on purpose: the traffic is one-way, it rides
   the HTTP server already running, it reconnects by itself, and it needs no
   dependency — this deploys with `npm ci --omit=dev` onto a small VPS.

   The event carries no record data at all: a version number, the names of
   the collections that changed, and which browser caused it. Reading the
   data still goes through the authenticated API, so the stream widens
   nobody's access.
   --------------------------------------------------------------------- */
let storeVersion = 0;
const liveStreams = new Set();
/* The last few hundred changes, so a browser can ask what it missed rather
   than only being told as it happens. An EventSource is the fast path and
   it is not a guarantee: a proxy can buffer it, a phone can suspend it, a
   laptop lid can close on it, and a browser freezes the timers of a tab
   nobody is looking at. Any of those and the stream goes quiet with
   nothing to say so. This is what /api/changes answers from. */
const changeLog = [];
const CHANGE_LOG_MAX = 300;
let pendingKeys = new Set(), pendingOrigin = null, pendingTimer = null;
function liveSend(res, event, payload) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n'); }
  catch (e) { /* a stream that has gone away is cleaned up by its own close handler */ }
}
/* Writes arrive in bursts — one request often saves three collections — so
   they are coalesced into a single event rather than three. */
function publishChange(keys, origin) {
  (keys || []).forEach((k) => k && pendingKeys.add(k));
  /* Writes batched together carry one origin only if they all came from the
     same tab. A batch that mixes a tab's own save with a colleague's used to
     carry the last writer's tab, and that tab then ignored the colleague's
     change as its own: it never reached the screen, and the next save from
     that tab was a step behind. Mixed, or unknown, means "not yours". */
  if (pendingOrigin === null) pendingOrigin = origin || '';
  else if (pendingOrigin !== (origin || '')) pendingOrigin = '';
  if (pendingTimer) return;
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    const changed = Array.from(pendingKeys); pendingKeys = new Set();
    const origin2 = pendingOrigin || ''; pendingOrigin = null;
    if (!changed.length) return;
    // The version moves whether or not anybody is listening: it is what a
    // browser coming back compares against to know it missed something.
    storeVersion++;
    const payload = { v: storeVersion, keys: changed, origin: origin2, at: new Date().toISOString() };
    changeLog.push(payload);
    if (changeLog.length > CHANGE_LOG_MAX) changeLog.shift();
    if (!liveStreams.size) return;
    liveStreams.forEach((res) => liveSend(res, 'change', payload));
  }, 40);
}

const storeHashCache = new Map();   // fingerprints of whole stores, for /api/storage-batch
/* person|store -> {key, src, st, h}: the fingerprint of what this person was last sent of a store, with
   the store text and access stamp it came from (access.readStamp). Same text, same stamp: same answer,
   so an unchanged store is answered "same" without filtering it again (04-12-2026). */
const readCache = new Map();
/* ---------------------------------------------------------------------
   SAVING WRITES ONLY WHAT CHANGED: THE JOURNAL (15-12-2026)

   Measured at the live size (195 MB, twenty people working): every save
   rewrote the whole of data.json, and that was the largest cost left on
   the server (11.5 of 45 s busy) — one person's change to one client cost
   the same as rewriting the firm. Now a save appends to a journal beside
   data.json, one line per store that changed, and a store that changed in
   one place (a client edited, audit lines added) is written as that place
   only — a few hundred bytes, not the store and not the file.

     data.json                 the whole store, as before (plain JSON)
     data.json.journal.<n>     what changed since, in order

   The first line of a journal names the data.json it continues from (the
   sha1 of its bytes). At start the journal(s) continuing the data.json on
   disk are replayed onto it; a journal that does not continue it (a backup's
   data.json put back by hand) is set aside as .unapplied-…, never applied.

   data.json is rewritten whole — in the background, a store at a time —
   when the journal reaches a quarter of it, every ten minutes while there
   is anything in the journal, and on every clean stop, so the file on its
   own is never far behind and is complete whenever the server is stopped
   (a deploy, a rollback to older code, a copy of data.json alone). While
   it is being rewritten, saves go on into the next journal; the old ones
   are removed only once the new file is in place.
   --------------------------------------------------------------------- */
const JOURNAL_COMPACT_MS = Math.max(10000, Number(process.env.CRM_JOURNAL_COMPACT_MS || 600000));
const journalFile = (n) => DB_FILE + '.journal.' + String(n).padStart(8, '0');
const jState = new Map();                       // key -> the value data.json + journal now hold for it
let jSeq = 0, jFd = null, jBytes = 0, fileBytes = 0;
let compacting = false, compactAgain = false, compactWaiters = [];
const journalStats = { appends: 0, bytes: 0, compactions: 0, lastCompactMs: 0, lastCompactAt: null, failures: 0 };
function journalOpen(n, baseHash) {
  const file = journalFile(n);
  fs.writeFileSync(file, JOURNAL_HEAD + baseHash + '"}\n', { mode: 0o600 });
  if (jFd !== null) { try { fs.closeSync(jFd); } catch (e) { /* closed */ } }
  jFd = fs.openSync(file, 'a');
  jSeq = n; jBytes = 0;
}
/* One store's change as one line: set, delete, or the span that changed ("p": length before, where the
   change starts, how much of the end is kept, what goes between) — checked against the length on replay. */
function sameSpan(a, b, from, to) { return a.slice(from, to) === b.slice(from, to); }
function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let lo = 0;
  while (lo < n) { const e = Math.min(n, lo + 65536); if (sameSpan(a, b, lo, e)) lo = e; else break; }
  if (lo >= n) return n;
  let l = lo, h = Math.min(n, lo + 65536);
  while (l < h) { const m = (l + h + 1) >> 1; if (a.slice(lo, m) === b.slice(lo, m)) l = m; else h = m - 1; }
  return l;
}
function commonSuffix(a, b, cap) {
  const la = a.length, lb = b.length;
  let k = 0;
  while (k < cap) { const e = Math.min(cap, k + 65536); if (a.slice(la - e, la - k) === b.slice(lb - e, lb - k)) k = e; else break; }
  if (k >= cap) return cap;
  let l = k, h = Math.min(cap, k + 65536);
  while (l < h) { const m = (l + h + 1) >> 1; if (a.slice(la - m, la - k) === b.slice(lb - m, lb - k)) l = m; else h = m - 1; }
  return l;
}
function journalEntry(k, before, after) {
  if (after === undefined) return ['d', k];
  if (typeof before === 'string' && typeof after === 'string' && before.length > 4096) {
    const p = commonPrefix(before, after);
    const s = commonSuffix(before, after, Math.min(before.length, after.length) - p);
    return ['p', k, before.length, p, s, after.slice(p, after.length - s)];
  }
  return ['s', k, after];
}
/* What changed since the last call goes into the journal, in order. */
function journalChanges() {
  if (!JOURNAL_ON || jFd === null) return false;
  const lines = [];
  for (const k of Object.keys(store)) {
    const v = store[k];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    const was = jState.get(k);
    if (was === v) continue;
    lines.push(JSON.stringify(journalEntry(k, was, v)));
    jState.set(k, v);
  }
  if (jState.size > lines.length) jState.forEach((v, k) => {
    const now = store[k];
    if (now === undefined || typeof now === 'function' || typeof now === 'symbol') { lines.push(JSON.stringify(['d', k])); jState.delete(k); }
  });
  if (!lines.length) return false;
  const text = lines.join('\n') + '\n';
  fs.writeSync(jFd, text);
  jBytes += Buffer.byteLength(text); journalStats.appends += lines.length; journalStats.bytes += Buffer.byteLength(text);
  if (jBytes > Math.max(32e6, fileBytes / 4)) setImmediate(() => compactStore());
  return true;
}
/* data.json written whole, a store at a time, with the server answering between pieces. The pieces are
   the store as it was when the write started; saves meanwhile go into the next journal. */
function writeStoreFile(file, snap, done) {
  const hash = crypto.createHash('sha1');
  let out, bytes = 0;
  try { out = fs.createWriteStream(file, { mode: 0o600 }); } catch (e) { return done(e); }
  let i = 0, finished = false;
  const end = (err) => { if (finished) return; finished = true; done(err || null, hash.digest('hex'), bytes); };
  const put = (s) => { hash.update(s, 'utf8'); bytes += Buffer.byteLength(s); return out.write(s); };
  out.on('error', (err) => { try { out.destroy(); } catch (e) { /* already gone */ } end(err); });
  out.on('finish', () => {
    fs.open(file, 'r+', (e1, fd) => {
      if (e1) return end(e1);
      fs.fsync(fd, (e2) => fs.close(fd, () => end(e2)));
    });
  });
  const pump = () => {
    while (i < snap.length) {
      const [k, v] = snap[i];
      const chunk = (i === 0 ? '{' : ',') + JSON.stringify(k) + ':' + JSON.stringify(v); i++;
      if (!put(chunk)) { out.once('drain', pump); return; }
    }
    const last = snap.length ? '}' : '{}';
    hash.update(last, 'utf8'); bytes += last.length;
    out.end(last);
  };
  pump();
}
/* BACKUP RESTORE (01-01-2027, backup-server.js): while restored data is put in place, nothing may be written over it.
   freezeWrites() stops every save (and waits for a whole-file write in progress to finish); the server then restarts. */
let diskFrozen = false;
function freezeWrites() {
  diskFrozen = true;
  return new Promise((z) => { const t = setInterval(() => { if (!compacting) { clearInterval(t); z(); } }, 25); });
}
function compactStore(cb) {
  if (persister) { if (cb) cb(true); return; }   // MySQL: data.json is neither read nor written
  if (diskFrozen) { if (cb) cb(false); return; }
  if (cb) compactWaiters.push(cb);
  if (compacting) { compactAgain = true; return; }
  compacting = true;
  const t0 = Date.now();
  journalChanges();                                              // the journal now holds everything up to here
  const snap = [];
  for (const k of Object.keys(store)) {
    const v = store[k];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    snap.push([k, v]);
  }
  const was = jSeq;
  if (JOURNAL_ON) {
    try { journalOpen(was + 1, JOURNAL_ZERO); }
    catch (e) {
      console.error('Could not start a new journal; saves write data.json whole until one starts:', e.message);
      if (jFd !== null) { try { fs.closeSync(jFd); } catch (e2) { /* closed */ } jFd = null; }
    }
  }
  const tmpFile = DB_FILE + '.tmp';
  writeStoreFile(tmpFile, snap, (err, h, bytes) => {
    const done = (ok) => {
      compacting = false;
      if (!ok) journalStats.failures++;
      const w = compactWaiters; compactWaiters = [];
      w.forEach((f) => { try { f(ok); } catch (e) { /* the caller's own */ } });
      if (compactAgain) { compactAgain = false; setImmediate(() => compactStore()); }
      else if (!ok) setTimeout(() => compactStore(), 5000);       // a failed write is tried again, not left to the next save
    };
    if (err) { console.error('Failed writing data.json:', err); return done(false); }
    try {
      /* the new journal now continues the new data.json — named before the file is swapped in, so at any
         moment the journals on disk continue whichever data.json is there */
      if (JOURNAL_ON && jSeq === was + 1) {
        const fd = fs.openSync(journalFile(jSeq), 'r+');
        fs.writeSync(fd, h, JOURNAL_HEAD.length, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd);
      }
    } catch (e) { console.error('Failed naming the journal:', e.message); return done(false); }
    fs.rename(tmpFile, DB_FILE, (err2) => {
      if (err2) { console.error('Failed finalizing data.json:', err2); return done(false); }
      fileBytes = bytes;
      journalList().forEach((j) => { if (j.n < jSeq || !JOURNAL_ON || jFd === null) { try { fs.unlinkSync(j.file); } catch (e) { /* gone */ } } });
      journalStats.compactions++; journalStats.lastCompactMs = Date.now() - t0; journalStats.lastCompactAt = new Date().toISOString();
      done(true);
    });
  });
}
/* Fingerprints kept against a store's text are dropped when that store's text changes — only those
   (04-12-2026). Emptying them all on every save made the next load re-fingerprint all 126 MB. */
function forgetStaleFingerprints() {
  storeHashCache.forEach((c, k) => { if (store[k] !== c.t) storeHashCache.delete(k); });
  readCache.forEach((c, k) => { if (store[c.key] !== c.src) readCache.delete(k); });
}
function writeToDisk() {
  if (diskFrozen) return;
  forgetStaleFingerprints();
  if (persister) { persister.schedule(); return; }      // MySQL: only what changed, record by record
  if (!JOURNAL_ON || jFd === null) return compactStore();
  try { journalChanges(); }
  catch (e) { console.error('Failed writing the journal; writing data.json whole:', e.message); compactStore(); }
}
/* Saving from here on goes into a new journal: one continuing data.json as it is on disk when nothing was
   replayed, else one continuing the replayed journals (they stay until data.json holds them). The start-up
   repairs that changed the store after it was read are the first lines of it, as any save. */
function journalStart(r) {
  fileBytes = r.size;
  Object.keys(bootDisk).forEach((k) => jState.set(k, bootDisk[k]));
  if (JOURNAL_ON) {
    try { journalOpen(r.next, r.replayed || r.refused ? JOURNAL_ZERO : r.hash); }
    catch (e) { console.error('Could not start the journal; saves write data.json whole:', e.message); }
  }
  if (r.replayed || r.refused || !JOURNAL_ON && r.had) setImmediate(() => compactStore());
  setInterval(() => { if (!compacting && (jBytes > 0 || jFd === null && JOURNAL_ON)) compactStore(); }, JOURNAL_COMPACT_MS).unref();
}
if (!persister) journalStart(journalBootInfo);
function journalReport() {
  return { on: JOURNAL_ON, journalMB: +(jBytes / 1e6).toFixed(2), fileMB: +(fileBytes / 1e6).toFixed(1), compacting, ...journalStats };
}

// ------------------------------------------------------- connections store --
/* Connector settings, split into two halves that are treated very differently.
 *
 *   config  — host, port, from-address, which provider, enabled. Not secret.
 *             The browser reads and writes this freely.
 *   secrets — passwords, API keys, access tokens. These go in and never come
 *             back out: no endpoint returns one, and the UI is told only
 *             whether a value is present, so the form can say "leave blank to
 *             keep existing" and mean it.
 *
 * Both live in connections.json, written 0600, beside data.json (outside the
 * repo in production) and never served by /api/storage.
 */
let connections = {};
if (fs.existsSync(CONN_FILE)) {
  try { connections = JSON.parse(fs.readFileSync(CONN_FILE, 'utf8')); }
  catch (e) { console.error('Could not parse connections.json — starting from an empty store. Original error:', e.message); }
}
let connWritePending = false, connWriteAgain = false;
function writeConnections() {
  if (connWritePending) { connWriteAgain = true; return; }
  connWritePending = true;
  const tmpFile = CONN_FILE + '.tmp';
  fs.writeFile(tmpFile, JSON.stringify(connections, null, 2), { mode: 0o600 }, (err) => {
    connWritePending = false;
    if (err) { console.error('Failed writing connections.json:', err); return; }
    fs.rename(tmpFile, CONN_FILE, (err2) => {
      if (err2) console.error('Failed finalizing connections.json:', err2);
      if (connWriteAgain) { connWriteAgain = false; writeConnections(); }
    });
  });
}
// What the browser is allowed to see: everything except the secrets themselves,
// plus a flag per secret saying whether one is stored.
function publicConnection(id) {
  const c = connections[id] || {};
  const secrets = c.secrets || {};
  const has = {};
  Object.keys(secrets).forEach(k => { has[k] = !!(secrets[k] && String(secrets[k]).length); });
  return {
    id,
    config: c.config || {},
    hasSecret: has,
    enabled: !!c.enabled,
    status: c.status || 'Not Connected',
    lastTestAt: c.lastTestAt || null,
    lastTestOk: c.lastTestOk === true,
    lastTestMessage: c.lastTestMessage || null,
    updatedAt: c.updatedAt || null,
    // What the assistant is allowed to do through this connector, and why.
    ai: AI_CONNECTORS.indexOf(id) >= 0 ? aiPrivacyState(id) : null,
    statusDetail: connectorStatusOf(id),
  };
}

/* ---- a real SMTP conversation, using only Node's built-in sockets ----
 * No new dependency (this deployment forbids anything that compiles at install
 * time, and nodemailer would be a dependency to audit for no gain here). It
 * connects, greets, upgrades to TLS where the port calls for it, and — when a
 * username and password are set — actually authenticates. What it reports is
 * what the mail server said.
 */
function smtpTest(opts, cb){ return smtpSession(opts, cb); }
/* The same conversation, with or without a letter to hand over. Without a
   message it is the connection test; with one it delivers, using the envelope
   the caller gives it. One implementation, so a test that passes means a send
   will too. */
function smtpSession({ host, port, secure, username, password, message }, cb) {
  const timeoutMs = 12000;
  let socket = null, done = false, buffer = '', stage = 'connect';
  const finish = (ok, message) => {
    if (done) return; done = true;
    try { if (socket) { socket.removeAllListeners(); socket.destroy(); } } catch (e) {}
    cb({ ok, stage, message });
  };
  const fail = (msg) => finish(false, msg);

  // Each step sends a command and waits for the reply code it expects.
  let steps = [], stepIndex = 0;
  const send = (line) => { try { socket.write(line + '\r\n'); } catch (e) { fail('Could not write to the server: ' + e.message); } };
  const runNext = () => {
    if (stepIndex >= steps.length) return finish(true, message
      ? 'The mail server accepted the message for delivery to ' + message.to.join(', ') + '.'
      : 'Authenticated successfully — the mail server accepted these settings.');
    const step = steps[stepIndex++];
    stage = step.stage;
    if (step.send !== null && step.send !== undefined) send(step.send);
    if (!step.expect) return runNext();
  };
  const onLine = (code, text, lines) => {
    const step = steps[stepIndex - 1];
    if (!step || !step.expect) return;
    if (step.expect.includes(code)) {
      if (step.afterEhlo) return decideTls(lines);
      if (step.afterTls) return upgradeToTls();
      return runNext();
    }
    fail(smtpExplain(stage, code, text));
  };

  // A plain connection is only safe to authenticate over once the server has
  // said it speaks STARTTLS. If it has not, the password would go across in
  // clear text, so say so instead of sending it.
  const decideTls = (lines) => {
    const offersStartTls = (lines || []).some(l => /^STARTTLS\b/i.test(String(l).trim()));
    if (offersStartTls) {
      steps = [{ stage: 'starttls', send: 'STARTTLS', expect: [220], afterTls: true }];
      stepIndex = 0;
      return runNext();
    }
    if (password) {
      return fail('This server did not offer STARTTLS on port ' + port + ', so the password would travel unencrypted. Tick SSL/TLS and use port 465, or check the host and port with your provider.');
    }
    steps = authSteps();
    stepIndex = 0;
    return runNext();
  };

  const attachReader = () => {
    socket.setEncoding('utf8');
    let replyLines = [];
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) > -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        const m = /^(\d{3})([ -])(.*)$/.exec(line);
        if (!m) continue;
        replyLines.push(m[3]);
        if (m[2] === '-') continue; // multi-line reply; keep the capability lines and wait for the last
        const lines = replyLines;
        replyLines = [];
        onLine(Number(m[1]), m[3], lines);
      }
    });
    socket.on('error', (e) => fail('Could not reach ' + host + ':' + port + ' — ' + e.message));
    socket.on('timeout', () => fail('Timed out after ' + (timeoutMs / 1000) + 's talking to ' + host + ':' + port + '.'));
    socket.setTimeout(timeoutMs);
  };

  const upgradeToTls = () => {
    stage = 'starttls';
    const plain = socket;
    plain.removeAllListeners('data');
    plain.removeAllListeners('error');
    plain.removeAllListeners('timeout');
    socket = tls.connect({ socket: plain, servername: host, rejectUnauthorized: false }, () => {
      buffer = '';
      attachReader();
      steps = authSteps();
      stepIndex = 0;
      runNext();
    });
    socket.on('error', (e) => fail('TLS handshake failed — ' + e.message));
  };

  const authSteps = () => {
    const list = [{ stage: 'ehlo', send: 'EHLO finowise-crm', expect: [250] }];
    if (username) {
      list.push({ stage: 'auth', send: 'AUTH LOGIN', expect: [334] });
      list.push({ stage: 'auth-user', send: Buffer.from(String(username)).toString('base64'), expect: [334] });
      list.push({ stage: 'auth-pass', send: Buffer.from(String(password || '')).toString('base64'), expect: [235] });
    }
    if (message) {
      list.push({ stage: 'mail-from', send: 'MAIL FROM:<' + message.from + '>', expect: [250] });
      message.to.forEach(addr => list.push({ stage: 'rcpt-to', send: 'RCPT TO:<' + addr + '>', expect: [250, 251] }));
      list.push({ stage: 'data', send: 'DATA', expect: [354] });
      // The body ends with the lone dot that closes DATA; send() adds the CRLF.
      list.push({ stage: 'body', send: message.body + '\r\n.', expect: [250] });
    }
    list.push({ stage: 'quit', send: 'QUIT', expect: null });
    return list;
  };

  const start = () => {
    attachReader();
    if (secure) {
      // Implicit TLS (465): the greeting arrives already encrypted.
      steps = authSteps();
      stepIndex = 0;
      steps.unshift({ stage: 'greeting', send: null, expect: [220] });
      runNext();
    } else {
      steps = [
        { stage: 'greeting', send: null, expect: [220] },
        { stage: 'ehlo', send: 'EHLO finowise-crm', expect: [250], afterEhlo: true },
      ];
      stepIndex = 0;
      runNext();
    }
  };

  try {
    socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: false }, start)
      : net.connect({ host, port }, start);
    socket.once('error', (e) => fail('Could not reach ' + host + ':' + port + ' — ' + e.message));
  } catch (e) {
    fail('Could not open a connection — ' + e.message);
  }
}
// Turn an SMTP reply into something worth reading.
function smtpExplain(stage, code, text) {
  if (stage === 'mail-from') return 'The server refused the From address (' + code + ' ' + text + '). It usually has to match the mailbox you signed in as — check From Email on the connector.';
  if (stage === 'rcpt-to') return 'The server refused the recipient (' + code + ' ' + text + '). Check the address, and whether this account is allowed to send outside your organisation.';
  if (stage === 'data' || stage === 'body') return 'The server accepted the envelope but not the message (' + code + ' ' + text + ').';
  if (stage === 'auth-pass' && (code === 535 || code === 534 || code === 530)) {
    return 'The server rejected the username or password (' + code + ' ' + text + '). For Microsoft 365 and Google Workspace this usually means the account needs an app password, or SMTP AUTH is switched off for it.';
  }
  if (stage === 'auth' && code === 503) return 'The server does not accept AUTH on this connection (503 ' + text + '). Try the TLS port instead.';
  if (stage === 'starttls') return 'The server would not start TLS (' + code + ' ' + text + '). Try port 465 with SSL/TLS ticked.';
  if (stage === 'greeting') return 'The server answered, but not with a mail greeting (' + code + ' ' + text + '). Check the host and port.';
  return 'The server replied ' + code + ' ' + text + ' at the ' + stage + ' step.';
}

/* A request that times out is destroyed, and destroying it also raises
   'error' — so without this guard the caller's callback runs twice, the
   second reply throws "Cannot set headers after they are sent", and the
   whole server process exits. Every outbound helper below answers once. */
function callOnce(cb) {
  let called = false;
  return function () { if (called) return; called = true; return cb.apply(this, arguments); };
}
/* ---- a real HTTPS probe for token-based connectors ----
 * The user supplies the endpoint their provider documents; this calls it for
 * real with the credential attached and reports the status line it got back.
 */
function httpsProbe({ url, method, headers, body }, cb) {
  cb = callOnce(cb);
  let target;
  try { target = new URL(url); } catch (e) { return cb({ ok: false, message: 'That is not a valid URL.' }); }
  if (target.protocol !== 'https:') return cb({ ok: false, message: 'Use an https:// endpoint — a credential must not travel over plain http.' });
  const req = https.request({
    hostname: target.hostname,
    port: target.port || 443,
    path: target.pathname + target.search,
    method: method || 'GET',
    headers: Object.assign({ 'User-Agent': 'Finowise-CRM/1.0', 'Accept': 'application/json' }, headers || {}),
    timeout: 12000,
  }, (res) => {
    let data = '';
    res.on('close', () => { if (!res.complete) cb({ ok: false, message: 'Could not reach the provider — the connection closed before the reply was complete.' }); });
    res.setEncoding('utf8');
    res.on('data', (d) => { if (data.length < 2000) data += d; });
    res.on('end', () => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      const snippet = data.trim().replace(/\s+/g, ' ').slice(0, 220);
      cb({
        ok,
        message: ok
          ? 'The provider answered ' + res.statusCode + '. The credential was accepted.'
          : 'The provider answered ' + res.statusCode + ' ' + (res.statusMessage || '') + (snippet ? ' — ' + snippet : '') +
            (res.statusCode === 401 || res.statusCode === 403 ? ' This usually means the key or token is wrong, expired, or lacks the required scope.' : ''),
      });
    });
  });
  req.on('timeout', () => { req.destroy(); cb({ ok: false, message: 'The provider did not answer within 12 seconds.' }); });
  req.on('error', (e) => cb({ ok: false, message: 'Could not reach the provider — ' + e.message }));
  if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
  req.end();
}

// httpsProbe reports whether a call worked; this one also hands back what
// came back, for the calls where the answer is the point.
function httpsProbeJson(opts, cb) {
  cb = callOnce(cb);
  let target;
  try { target = new URL(opts.url); } catch (e) { return cb({ ok: false, message: 'That is not a valid URL.' }); }
  const plain = target.protocol === 'http:' && opts.allowHttp;            // only the test provider base (CRM_AI_PROVIDER_TEST_BASE)
  if (target.protocol !== 'https:' && !plain) return cb({ ok: false, message: 'Use an https:// endpoint.' });
  const timeoutMs = Math.max(1000, Number(opts.timeout) || 15000);
  const req = (plain ? http : https).request({
    hostname: target.hostname, port: target.port || (plain ? 80 : 443),
    path: target.pathname + target.search, method: opts.method || 'GET',
    headers: Object.assign({ 'User-Agent': 'Finowise-CRM/1.0', 'Accept': 'application/json' }, opts.headers || {}),
    timeout: timeoutMs,
  }, (res) => {
    let data = '';
    res.on('close', () => { if (!res.complete) cb({ ok: false, message: 'Could not reach the provider — the connection closed before the reply was complete.' }); });
    res.setEncoding('utf8');
    res.on('data', d => { if (data.length < 20000) data += d; });
    res.on('end', () => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      let json = null;
      try { json = JSON.parse(data); } catch (e) { /* not json, which is itself informative */ }
      const why = json && json.error ? (json.error.message || json.error) : data.trim().replace(/\s+/g, ' ').slice(0, 220);
      cb({ ok, json, status: res.statusCode, message: ok ? 'OK' : ('HTTP ' + res.statusCode + (why ? ' — ' + why : '')) });
    });
  });
  req.on('timeout', () => { req.destroy(); cb({ ok: false, timeout: true, message: 'The provider did not answer within ' + Math.round(timeoutMs / 1000) + ' seconds.' }); });
  req.on('error', e => cb({ ok: false, message: 'Could not reach the provider — ' + e.message }));
  if (opts.body) req.write(opts.body);
  req.end();
}

const app = express();
app.set('trust proxy', 1); // nginx terminates TLS; needed for secure-cookie detection
/* WHEN THE SERVER STOPS ANSWERING, WHAT IT WAS DOING (15-12-2026). Reported: "it is getting stuck on different
   steps every time and taking more than expected time". From outside, boss.finowise.com did not answer even
   /api/health for 10–13 s every 15–20 s; at the live size (195 MB in 5,200 stores) a synthetic copy here never
   stalled more than 0.1 s, so the cause is something only the live server sees. This records it, for
   /api/load-stats (no data — paths without their query, so no link tokens):
   - every stall of the event loop over STALL_MS: when, how long, and the requests in flight across it, with
     how long each took (the one that blocked is the one whose time covers the stall);
   - garbage-collection pauses over GC_MS (a heap near its limit stops everything while it is swept);
   - the slowest requests of the last while, and memory now. */
const STALL_MS = 700, GC_MS = 300;
const serverWatch = { stalls: [], gcs: [], slow: [], inflight: new Map(), seq: 0, startedAt: new Date().toISOString() };
const watchPush = (list, row, max) => { list.push(row); if (list.length > max) list.splice(0, list.length - max); };
/* the route only: no query (link tokens), and no id past the route's name, except a store's key (already public above) */
const watchPath = (req) => String(req.originalUrl || req.url || '').split('?')[0].split('/')
  .map((seg, i, all) => (i < 3 || (i === 3 && (/^storage(-tail)?$/.test(all[2] || '') || /^[a-z-]+$/.test(seg))) ? seg : ':x')).join('/').slice(0, 120);
app.use((req, res, next) => {
  const id = ++serverWatch.seq, t0 = Date.now();
  serverWatch.inflight.set(id, { path: req.method + ' ' + watchPath(req), t0 });
  res.on('close', () => {
    const r = serverWatch.inflight.get(id); serverWatch.inflight.delete(id);
    const ms = Date.now() - t0;
    if (r && ms >= 1000) watchPush(serverWatch.slow, { at: new Date(t0).toISOString(), path: r.path, ms, status: res.statusCode }, 60);
  });
  next();
});
{
  let last = Date.now();
  setInterval(() => {
    const now = Date.now(), lag = now - last - 250;
    last = now;
    if (lag < STALL_MS) return;
    const from = now - lag;
    watchPush(serverWatch.stalls, { at: new Date(from).toISOString(), ms: lag,
      inflight: Array.from(serverWatch.inflight.values()).filter((r) => r.t0 <= from + 50).map((r) => ({ path: r.path, sinceMs: now - r.t0 })).slice(0, 12),
      heapMB: Math.round(process.memoryUsage().heapUsed / 1e6) }, 60);
    console.warn('[stall] the server did not answer for ' + lag + ' ms');
  }, 250).unref();
  try {
    const { PerformanceObserver, performance } = require('perf_hooks');
    new PerformanceObserver((list) => list.getEntries().forEach((e) => {
      if (e.duration >= GC_MS) watchPush(serverWatch.gcs, { at: new Date(performance.timeOrigin + e.startTime).toISOString(), ms: Math.round(e.duration),
        kind: (e.detail && e.detail.kind) || e.kind }, 60);
    })).observe({ entryTypes: ['gc'] });
  } catch (e) { /* no GC timings on this Node */ }
}
/* a restore is putting the backup in place: changes are refused until BOSS has restarted on it */
app.use((req, res, next) => {
  if (!diskFrozen || req.method === 'GET' || req.method === 'HEAD') return next();
  res.status(503).json({ ok: false, message: 'BOSS is being restored from a backup and restarts in a moment. Nothing was saved — try again shortly.' });
});
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: false })); // the sign-in form posts a normal HTML form // the Task Bank + Zoho mapping data is large; default 100kb limit would reject real saves

// ------------------------------------------------------------------ users --
// Adding accounts, for admins only. A plain server-rendered page rather than
// anything inside the CRM itself, so the app's own screens are untouched.
function usersPage({ error = null, added = null, removed = null, meId = null } = {}) {
  const rows = listUsers.all().map((u) => `
        <tr${u.active === 0 ? ' class="off"' : ''}>
          <td>${esc(u.email)}${u.member_id ? '<div class="sub2">from the Team Members module</div>' : ''}</td>
          <td class="role">${esc(u.crm_role || (u.role === 'admin' ? 'Admin' : 'User'))}
            ${u.role === 'admin' ? '<span class="tag">admin</span>' : ''}</td>
          <td class="pw">${u.active === 0
            ? '<span class="muted">deactivated</span>'
            : u.must_change
              ? '<span class="muted">must set a password at next sign-in</span>'
              : u.password_set_at
              ? '<span class="muted">set by them ' + esc(u.password_set_at) + '</span>'
              : u.last_login_at
                ? '<span class="muted">used ' + esc(u.last_login_at) + '</span>'
                : '<span class="muted">set by hand</span>'}</td>
          <td class="when">${esc(u.created_at)}</td>
          <td class="act">${u.id === meId
            ? '<span class="muted">this is you</span>'
            : `<form method="POST" action="/users/delete" onsubmit="return confirm('Delete the account for ${esc(u.email)}?\n\nThey will not be able to sign in. Their work in the CRM is untouched.')">
                 <input type="hidden" name="id" value="${u.id}">
                 <button type="submit" class="danger">Delete</button>
               </form>`}</td>
        </tr>`).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<title>Users — BOSS</title>
<link rel="icon" type="image/png" href="${DEFAULT_LOGO}">
<style>
  :root{ --navy:#0F1B2D; --navy-2:#152541; --gold:#B9863E; --line:#E4E7EC;
         --text:#1B2233; --muted:#6B7280; --ok:#1E7F5C; --danger:#B3432B;
         --font:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Arial,sans-serif; }
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;background:#F5F6F8;font-family:var(--font);color:var(--text);padding:32px 16px}
  h1{font-family:Georgia,serif;font-weight:400;font-size:23px;margin:0 0 4px}
  .sub{font-size:12px;color:var(--muted);margin-bottom:22px}
  .card{background:#fff;border:1px solid var(--line);border-radius:12px;padding:22px 20px;margin-bottom:18px}
  h2{font-size:13px;text-transform:uppercase;letter-spacing:.8px;color:var(--muted);margin:0 0 14px}
  label{display:block;font-size:12.5px;font-weight:600;margin:0 0 6px}
  input{width:100%;padding:11px 13px;font-size:15px;font-family:inherit;border:1px solid var(--line);
        border-radius:9px;margin-bottom:14px}
  input:focus{outline:none;border-color:var(--gold);box-shadow:0 0 0 3px rgba(185,134,62,.16)}
  button{padding:11px 18px;font-family:inherit;font-size:14px;font-weight:600;color:#fff;
         background:var(--navy);border:1px solid var(--navy);border-radius:9px;cursor:pointer}
  button:hover{background:var(--navy-2)}
  table{width:100%;border-collapse:collapse;font-size:13.5px}
  th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:var(--muted);
     padding:0 0 8px;border-bottom:1px solid var(--line)}
  td{padding:10px 0;border-bottom:1px solid var(--line)}
  .wrap{max-width:820px;margin:0 auto}
  td:first-child{word-break:break-all;padding-right:14px}
  .role{color:var(--muted);width:150px}
  .when{color:var(--muted);width:135px}
  .act{width:84px;text-align:right}
  .act form{margin:0}
  button.danger{padding:5px 10px;font-size:12px;font-weight:600;color:var(--danger);background:#fff;
    border:1px solid rgba(179,67,43,.35);border-radius:7px;cursor:pointer}
  button.danger:hover{background:rgba(179,67,43,.08)}
  .pw{width:150px}
  .pw code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;
    background:rgba(185,134,62,.12);border:1px solid rgba(185,134,62,.3);border-radius:6px;padding:2px 6px}
  .muted{color:var(--muted);font-size:12px}
  .sub2{color:var(--muted);font-size:11px;margin-top:2px}
  .tag{font-size:10px;text-transform:uppercase;letter-spacing:.5px;color:var(--gold);margin-left:4px}
  tr.off td{opacity:.55}
  .note{font-size:12px;color:var(--muted);margin-top:12px;line-height:1.5}
  .msg{padding:10px 12px;border-radius:9px;font-size:13px;margin-bottom:16px}
  .msg.ok{color:var(--ok);background:rgba(30,127,92,.08);border:1px solid rgba(30,127,92,.25)}
  .msg.bad{color:var(--danger);background:rgba(179,67,43,.08);border:1px solid rgba(179,67,43,.25)}
  a.back{display:inline-block;margin-top:6px;font-size:13px;color:var(--navy)}
</style>
</head>
<body>
  <div class="wrap">
    <h1>Users</h1>
    <div class="sub">Who can sign in to the CRM</div>
    ${added ? `<div class="msg ok">Added ${esc(added)}.</div>` : ''}
    ${removed ? `<div class="msg ok">Deleted ${esc(removed)}. They can no longer sign in.</div>` : ''}
    ${error ? `<div class="msg bad">${esc(error)}</div>` : ''}
    <div class="card">
      <h2>Adding somebody</h2>
      <p>An account is made by adding the person in <b>BOSS &rsaquo; Team Members</b>. Doing it there creates
      their sign-in at the same time, sends them their password, and files their role, branch, reporting line
      and access against the same record &mdash; which is the point: a person and their account are one thing,
      and making them in two places is how the two drift apart.</p>
      <p><a class="btn" href="/">Open BOSS</a></p>
      <p class="hint">A system with nobody in it yet is the one exception, and it has its own way in:
      <code>npm run user -- add you@firm.in &lt;password&gt;</code> from the server.</p>
    </div>
    <div class="card">
      <h2>Existing</h2>
      <table>
        <tr><th>Email</th><th>Role</th><th>Password</th><th>Added</th><th></th></tr>${rows}
      </table>
      <div class="note">Accounts made from the Team Members module carry the password the CRM
        generated and emailed to that person. It is shown here only until they sign in with it;
        after that, issue a new one from their profile in the CRM. An account is deactivated by
        marking the member Inactive, which also ends any session they have open.</div>
    </div>
    <a class="back" href="/">&larr; Back to the CRM</a>
  </div>
</body>
</html>`;
}

// ---------------------------------------------------------------- sign-in --
// Session cookie is "<expiry>.<hmac>" — no server-side session store to keep in
// sync, and a restart doesn't sign everyone out as long as CRM_SESSION_SECRET
// is set in the environment.
function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(String(value)).digest('hex');
}
function issueToken(userId) {
  const exp = Date.now() + SESSION_MAX_AGE_MS;
  return `${userId}.${exp}.${sign(userId + '.' + exp)}`;
}
function userIdFromToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [id, exp, sig] = token.split('.');
  if (!id || !exp || !sig || !/^\d+$/.test(id) || !/^\d+$/.test(exp)) return null;
  if (Number(exp) < Date.now()) return null;
  const expected = Buffer.from(sign(id + '.' + exp));
  const given = Buffer.from(sig);
  // Fixed-length compare: timingSafeEqual throws on a length mismatch.
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  return Number(id);
}
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1 && part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1));
  }
  return null;
}
function signedInUser(req) {
  const token = readCookie(req, COOKIE);
  const id = userIdFromToken(token);
  const user = id ? findUserById.get(id) : undefined;
  // Deactivating somebody in the CRM ends the session they already have, at
  // their next request, rather than whenever the cookie happens to expire.
  if (user && user.active === 0) return undefined;
  if (user && reonboardSignsOut(user, token)) return undefined;
  return user;
}
/* SIGN EVERYONE OUT ONCE, THEN RE-ONBOARD (31-12-2026, Setup › Users › Sign-out & Re-onboarding,
   public/reonboard.js). Asked: "when we set all member logout in a custom date one time and when he login
   after first time they fill all details which are missing their profile like new onboarded team member and
   after fill the details ask date of joining and according to this ask probation and leave assign … give an
   option also to select which team member not logout".
   config.reonboard = {id, at (ISO instant), date, time, excluded: [member ids], setBy, setAt, appliedAt}.
   From `at` on, every session issued before it ends (once: a session issued after it is untouched), for
   every account linked to a team member except those excluded. Accounts with no team member (the firm's own
   administrator login) are not affected. A session's issue time is its expiry less the session length. */
let _reonCache = { text: null, cfg: null };
function reonboardCfg() {
  const text = store.config;
  if (_reonCache.text === text) return _reonCache.cfg;
  let cfg = null;
  try { const c = (JSON.parse(text || '{}') || {}).reonboard; if (c && c.id && c.at && !c.cancelledAt && !isNaN(Date.parse(c.at))) cfg = c; } catch (e) { cfg = null; }
  _reonCache = { text, cfg };
  return cfg;
}
function reonboardSignsOut(user, token) {
  const c = reonboardCfg();
  if (!c || !user || !user.member_id) return false;
  const at = Date.parse(c.at), now = Date.now();
  if (now < at) return false;
  if ((Array.isArray(c.excluded) ? c.excluded : []).indexOf(user.member_id) >= 0) return false;
  const exp = Number(String(token || '').split('.')[1]);
  if (!exp) return false;
  return exp - SESSION_MAX_AGE_MS < at;
}
/* At `at`, once: every team member who is not excluded is put back on the first-sign-in onboarding
   (onboardingPending, as for a new joiner). Their next sign-in opens the form with what is on file already
   filled in, then the Date of Joining and probation, from which their leave follows (hr-policy.js). */
function reonboardApply() {
  const c = reonboardCfg();
  if (!c || c.appliedAt || Date.now() < Date.parse(c.at)) return 0;
  const ex = new Set(Array.isArray(c.excluded) ? c.excluded : []);
  const list = storeList('team');
  const olds = [], ids = new Set(), now = new Date().toISOString();
  list.forEach((t) => {
    if (!t || !t.id || t.deletedAt || ex.has(t.id)) return;
    if (/inactive|left|disabled|deactivated|resigned|terminated/i.test(String(t.status || 'Active'))) return;
    olds.push(rowCopy(t)); ids.add(String(t.id));
    if (t.onboardingDoneAt) t.onboardingPrevDoneAt = t.onboardingDoneAt;
    delete t.onboardingDoneAt;
    t.onboardingPending = true; t.reonboardRound = c.id; t.reonboardAskedAt = now;
  });
  if (ids.size) {
    const before = store.team;
    const next = stampRows(olds, list, ids);
    store.team = JSON.stringify(next);
    writeHistory('team', before, next, 'server / sign-out & re-onboarding ' + c.id, ids, olds);
  }
  const cfgBefore = store.config;
  const cfg = storeObj('config');
  if (cfg.reonboard && cfg.reonboard.id === c.id) {
    cfg.reonboard = Object.assign({}, cfg.reonboard, { appliedAt: now, appliedTo: ids.size });
    store.config = JSON.stringify(cfg);
    writeHistory('config', cfgBefore, cfg, 'server / sign-out & re-onboarding ' + c.id);
  }
  publishChange(ids.size ? ['team', 'config'] : ['config'], 'reonboard');
  writeToDisk();
  console.log('Re-onboarding ' + c.id + ': ' + ids.size + ' team member(s) signed out and asked to complete onboarding.');
  return ids.size;
}
function isSignedIn(req) {
  return !!signedInUser(req);
}

// Slow down password guessing. In-memory and per-process, which is all this
// single-process deployment needs.
const attempts = new Map();
const MAX_ATTEMPTS = 8, ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
function tooManyAttempts(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > ATTEMPT_WINDOW_MS) { attempts.delete(ip); return false; }
  return rec.count >= MAX_ATTEMPTS;
}
function noteFailure(ip) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.first > ATTEMPT_WINDOW_MS) attempts.set(ip, { count: 1, first: Date.now() });
  else rec.count++;
}

// Only ever redirect back to a path on this site, never to an absolute URL
// somebody appended to the query string.
function safeNext(value) {
  return typeof value === 'string' && /^\/(?!\/)/.test(value) ? value : '/';
}

// The CRM keeps its own company branding in the "config" key; reuse whatever
// logo and name have been set there so the door matches the building.
// The firm's mark, used on the sign-in page until a logo is uploaded in Setup.
const DEFAULT_LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAYAAABccqhmAABQ60lEQVR42u1dd3hU1fZd+5w7JZ0ECL2DQJDeawIWULDCjO3Zn/jU9+y9TcaOvSvYfnadseNTVJREFAUEaQmg0pESSgikzdx7zv79MRPhvWehhpSz/PLJF/zM5N6z19l1bcDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMCgDoGZyTwFA4P6ZPSBgOBQSE7uC9ce3zZEYGBQd296EIdCkgMQ//n9DY1/+GGyyxCAgUEddfE5FJL/8b2S2UdEpz505abJ/3pr2/1nbi565YZ7qzyD+vJcLHM0DOr6jY9wSBCRAqCYOQlzXxlXvHDhhJ/vyz1Orv4lqWzDZujSnUg58VQfMweIKMoAEcCGAAwMaqPhA5QXCEiioAP4FTOn2NOfOH/zw3+/uGz5oqyKFT9jR9EOwIEijwu2DSSu39AOi94ZCGAmQiEBv18ZAjAwqG3GHwpJ8vsVgkGHmZNU/uSzNj5wztWVS+Z1Li74BbsqotptgaXbEuwWkgFYDin96ypRvPzHMwDMREEBw4QABga1K6ufGwyC/H7FzCL6zYt/2/LohTfs+nFO1taly1FZbiuXW5I3wSU0A8wMQIOgAZeLdm7eiqSfVxzDzF4iqmQGEdXtMMAQgEFtBsXye0x5uTmSgkEHROCCN8YVP3fZzcXfzxtcvGQeKnY5SnotcnvdkllD83/btAAJiMpKxZWrV7fHzx/1AvB9OOwTQFgZAjAwqIHw+SBCPh/iCT6H183suXPG1MDqp548pWTBjygpLleWR5A7wS0VNJj1n2YNXAyli9Zb2wt+GAPge189YVADg1p3ZjkUEhRP0jFvblr+weQrtsyeddmu+XNTtq3fpi23hLRIsCIwAX/uyTPAAmDWiW6IzPGnz2t2/atDQGQjVg6os2GAMOfJoDZhRiBb+gARj/OTKvOevuHX+66a/+urL9y4ceq0lJIN25UnwS2EIMEaAGkQ1F7xCktJZaUOSlet74G1X3UigJEbIBMCGBjg8Cf4gCAomO9ASPD8104tevyS3J1zv+2+pWAxlA1ledxCguVvrj6LeEFw7y5wwUw2Qemi1a6yObOPA1CYF7sktSEAA4PDdusHLAoGHQDggg9GbP1m5nUrpjw1rvjHuagoiSjLYwnLQ/J/YnzSex9VkAYDsCyBSNEmlKxeNhIQD+YFgxomB2BgcNjq+RoAc8Wydrvef+W2TbNnnl++cDF2btrB0itZSCFIMzQdlOYhEAQLJ0qNRh2ztfntj/RNzDhybV0uB5ocgEGNQyjkkwwQ+f2KXG6umPH0Jesm3TLn19deOH/z5zO5bPtOZSV7SAgS0HwQLZNABLIdKNq+uREtnXEUAOTlBqQJAQwMqiHOz0OeGOkPOxACvDw0uujT6TesennyyO0LFoKiUDLRJQGW0Cpm+AfRhyUwGAxhEdsb16N82cpsAC9tKSxkQwAGBodwUu+3Rh5A87ovexZ/Ne221Y8+Or5kwXyUbivXltdFnACpwXub09v/IQJLil1bi+HZuHYEMycTUWldDQMMARgc/ji/qpGnYlH7nZ+8f+1Pjz9wvj1vtrd4QzFLj9RWols6pEEMSMZBiff/PDAWFCl3ULFhfVus/7Q9gEVAgICgIQADg4Nz6wcEUVDH6/kNKj596Iq19wYuL184O2PbLxtAUiikuCQ0SwUNwdWYsWYmEJSreKssX7wkG8CivNy6WQ40BGBQrQj5fHL60SsFUdAWLhcieS9O2PTweXeV/TCr88bCn0EOlExwCQ0tLWd3qarK+KtFuY8ZkITo5q0oK9qQDeCJnDpaDjQEYIDqqjfrqjHdMBSvmDZg+5efTFrz0uM52xfOR2WpUlaCSwippdYMAoH3CPar2/cWUlJlSSlK1m06gpktInLqokiIKQMaVGtZj0u+61T26m1TVjx656w1r7+Qs3HWXG07QrsTXBLQpGrIkSQCRSoUqHjrEdg6q2O8TEHGAzAw2Kfsfq4c6Q86zCztGc9ctvbRBwMV38/K2LJ6I6QFZSVIyeD4iC7FB3xrwGcnkAY0b9voiSz6sT2AZQh3MwRgYLDP2f1Veb23PfWvh3b8MHNk0fyFcBjKSnRLMEut4/E9xSyfuOZ42CzAXFkOVV7SCaYPwMBg79z9An+Y49l9V8WMJ69ePeXhQPGsrxN2Fu1Q7gRLuEFSs46P6dJhivL/ajAIEESstu/Czo2bugJAOBw2BGBg8MfTegD5gwpCggvDxxU/f9WtW77NG7J13gIQSLkT3RKsoePGHsvx1cycmiaGICI7UgFRVtoUAHzhsOkDMDD4H8PvVkjkD8bEORZ8NGzr/Bk3rH7qkXE7fvwRZdtKlUhwC4AkWNUmVWEoSYjaDqBUE7LcICdq+gAMDABQIBCg3D0Nf+v3Wdu/+OSGX15+/KzyhXNl8aYS7XIRZKJbamaIuMtfa35BJggWpCI27PLKTG1HEomovK61BBsCMNivvv2RwaATBMC8qH3ZO+FLV98XnBgpXJCybc1GsBTKk+CWzAxmHUvsU23rWyCwIGKtEY1EUgAkACivGho2BGBQnzfsOMybm1Z++PK1q2+77RxV8EPjjT//CgBKet1C7KnKU4t/YS3iLch21AKKXDBVAIP6WdLzSaKwim/YScWXj1+w4d4rrymdP7vl1p9XQjtwpMcliWKGX1f8Y45/wRJGE9Cgfg7s5FIQ5A8rZk7Aly+O33T/BbeUL57TZWvBUkSiWrk8biEsbWlw3WqSJYJgDSEA8iZHgMyoIQCD+gAKhXzCVxBmoqAGSUTmv+Tb8vjE23fNm3tk0dLFcEqVkgluIRNIslYAx+rmTHUv4eGyvORJTNoCoLQuqugZAjD4z9VaeXnC7w/HBDhXfTho27+/vHndM8+csGPhPJSWRpXLLcmV4JIa+j80N+ua8RMDrDW7PRLCpdYRiWgAEER1ayTYEIABmJkQ9ot4SU/z5hm9tn/072t/vv/B0yqXLrR2btqpLY+E1+uS0BzbqVfH5WRZMGCDXakJsFIbrgQYuSEfBf1h4wEY1A0EAhDd4LOIKApAMS9rtyMUumH1ffeeV754nqd4wzawy1KU7JWsVGxOvq7Nw/7+IBBABKVB7tRGSMxoNS/2Nz4AhgAMUDe09kcGgxoIR5k5LTL1/itW3nbDlZEf56VvXbMeRFJJr1cwtCSlwTVlTK86iwAEaTdq7Hi7ZC2I2X/dWxlu9gLUx5KeP6zjW3UtfPPimRu//vKW0h9nH1G0fAWEhtJer5Cs6X8S+6TrxzMigDV0omSRcerpi9rc9Fp/IorWRUEQ4wHUowRfQWHYIn84CsuCPe/Vk9Y/dsHNav68AZsLChCpUEomCMEkpdvWcKQGi3h2H/VNvYigo45O6dBcpHfqNI2IonHiVKYMaFALO/h8VQm+KC/+YGTxrPwb1z316LHblixAxY6ItjwSVoJbChXbo+dIHe+FrwYF3po6CcAsVcfO0dSjcl6Luf9ZbPoADGqhKIdfAWHFJfM7Ff/7wxtWvfjkhaXz5qB4y05tuV2QiS4BrUGa4ciY7DYTDq32fo3s+dvNdGw7Oj0zTTY8sseX1HjU4kAgpmAMsxrMALVElCOw5wrtDx6+cc2Dd8zZ9NqUC9d9Np137ShXriS3IMmCdOzwMzEEx9ZsEROY6s/tz0RgSEh2QORmbWtydc9SjXoPegBKIydmJ2Q8AAPU7LJeQDT/+GPp94dtkATPfP6szQ+ef+uOud912b5sOUgJ5fF6pIaW0No8sD2afgANLSxwZVQ3bNtEJvce+hL1Pn1GKOSTI/1BB2YWwKAWbNKNNfKsnTag5PPPb/355SknlCz8AZVltpIel4CLJXMUxAJMpgD039BaaOGKiqThORubnX/JTXzBg4SCLDbrwQ1q+oYdjpf1MirfufuGzXPzr9g1d65nx6YdWnokyJKCdayWT0yxFTdkPIDd8l+ABQGnNKpaHT1cNjn7PJ930IXvVG0vqsu/u/EAanv7LgUVSMKZ8YJ/44Pn3Lvr21nti35aAbKgZJJbQgNc5e5TbMCV2Ty/PVN/FiSc8oiT0b2DlTjymMe9gy58hwN13/iNB1D73X3wmtndtn3+1j3bv8s7cfuihYhUauXyuASxJjav969jfymgy6NOgzaZVkP/3z5vct5DJ+bmkp2bG88N1nGYKkAtu/U5UJXd355WMfXBO9c+nTt745svnbhx9o/a0VK7vJYEa2Lzav+aAKSAE406SY0zrIwxExY1OS9wZmwuIoD6YPwmBKh1qjykADD/8Oa4TY/cdM/OOfndtxQsA5FQHo9bqlgmC6h/fft/2NJLjPiyEYYWu91+QRJ2ZdRJSE+xmhx/yk+J553iI0rbFuv4CyrUo52NBjVebz8ICkIzc6PSNwN3b/7+64nb5nwPe2elEl6XAAQhfsjrWQfPXxKA4N06/y4VS/ixkLArok56y0yr8bjxPzc52X88tR75S31I+hkCqKWxfuS75/62/asv79r+3ddttq3coKVbQkohSAGK9tiuYwjgfzyA2DyDgBbxQGqXrTKObGs1HH1KXubE884m6rm+Pho/AEhzTGrorZ+fTyPDYc3FC9pd0yntqfUfvhPYnDe9wc7tu5Tb45UCIA2Oz67HDd/QeexOY1El7A1Ag6BB5IHiiNZRRS0H9pGNR5/8csML7z+LqOm2UCgkjzzyn7q+rm03qHnjurH1Wl9MvmBd/mf3lM3+usmW9Zu15XIDkgS0cff/nABoj/FlBQgJXeE4niS31WD4KKf5sSddn3TcPx+BVqivN78hANS8Nt5uwSD5AcXlK1pvfeuZh3bOzJ+wZd4PsBlKui1JOp7aI4Bhinx/VNuP3f4KTC6wYu3YUTRr20ykjRq9rOGYcf9ydZswPQCIXGYmqt8sas4QaoI6T7Y1MpjvAAT+esrffv3qk4e3fTOzcfHGrcryWkIyEZus/j4dagGwHXG0TPLIxn36oelRo15PmnDdlUSpW/fMrZhnZVADxDjDivmnljtfe+7hzTOm+7b9+COUgrIsb3yNtjYvai+7+gQRVNRWrCGbdGqPhAEDChsdO+ZWb7/z3geAHyZPdPW7eIptnhhMHwAO88huvK6veM7Lp667J/BIWf701lvWbdEi0UUkWWptY/fMjqGAKlNnYhBbEKxiZT0ISAK0wypi29SoSUOZ2L9veeaQEc8knnTL7URUzoDIDQTQ7+KgMX7jAdSM8h4ze8s/vCd3w7RPbtg693uoiHJcbrfFrOupEs/eHVgd7+OVzGASUFpoqoyyN90rU7v3RuaQER+knjAulzKGL/zvcqqBIQAczkRfTl6eGJmf73DF8vZFUx6dsvObL47atPgXLRIlBAkBzXVvw86h6OEnASU0O5WOTnRJ2bB7NyT16D+zyfCj76fBZ34MzZiRnW3l5OWr+tLWawigBgtMB3LbeILBNZUAEJn1im/r5x8/sXXG5012bNnhyCS3JZU2p3QvDyzDAkdtxVCyaed2SOg7aHWTwdmTZM7Fk4mIYxn+AOpzec8QQI10+X9qXPLu63cXTfvioh0/fIcIWHmEJZUp6u2F0QMkCNqBVhEbDVpmiNTeg3c2yRn2lPe4Gx8iom0ABIdCZNx9QwA1AiEfZOOsbBoZzHd4U173Le+/8+b2L6Z227h8DXvdbrAAgVV8KNPc/7+FPvE/EBBXJhYANDuVtk5MdcuMHr3RcNCwd1MnnHkbpfZdugfJavMgDQHUmBLflIv7WRdPmWfz96+esfazqU9tmfZJetnOUseV4LaMJt9/omr/gI7vIgADWmgIAqKVWrldkE27dkViv6GLMkcNupd6XfQWwOCQT8IX0vW9oQemDFhzMHFiXxcR2QDs8ulP3rzijVfv3vTNF7BsUh6Px9LKAYwmH/5blosAWApQQoGEgLBZRxRT4w4tZGrPIZsaZw99xHPUFU8QUcXkvn1dE8eNU7HRXfMsjQdQ80p8yaUfTnqk6KMP/r529vfsdVsMQYKNHtd/Hr74HoJYbR8QsGALxVTu6IS0RJnUfwCaD8t5MeWYMXdR+qBVpqxnCAA1fOGmwzyn/bbn33x526f/HrZx+U/K47EE1ZvNevtWziMASsTifiJAV9pKuiAbd++B5IHD5jUZOfw26nbGp1WDUvCFtSnrmRCg5hn/jIA1cmTQiS5/a8TG+5/7v21fvN+u+NetjivJsrSOHXRimBr/fy3k0MQgIpCtle0o0bhDM5nUb9jWzIEj7vaM/udkIqrgQEDkAqhPSj3GA6iNN//8t45f++7bb2/54pPk8oqIcrkTpNYOQBpkHvXvnD4CtGSuqNSJjRNlcq+h3GTY4FdTRk8IUoMeK/9jPNrAEECNXLyZGyAKBrXz1Wunrfr89f/bOu0zr9Kk4Lak5RCYFJh0PX7Uf6BPSAIqElXSgszs3QcN+gzKb3j0sUHqevIMAJg8caJr4uQpjnH3DQHUeOOv+OK5iRs+eW/y5unTQJI0CRLMMm749T3OF9BCQ+qYNg+kgKxkZeuoSG/fklIHDtnaOHvUvZ7hFz9GRGpGINvKyc1TpqxnCKBmj/HmEtEdpLd9POnOHf/+961FeflaexIJQpGlbTAktDnDAClIZYEFQUGzE3F0asNEmdpnAKePGPlC+qix91GDfisOf3a//u1ENgSwnzd/LoGCRHrX2/feu+3T8I2rZ8/TltdDIE2WVvG2XgGu1wRAsRKfIEgmOJGocrlZNux+JBJ7D/qy2bhxd1OnmLvPIZ+EPxyb7K1mIs/NzZXBYJABKFMFMPjLAxP2+0XQek/tCAUf3PTha9dsnr3E8SZaUpNNUlNsUIXqT0fq70X4v6nxkoC2bW3bmhq3ayWThg3e0LJv9t3W2KueVlc9H5c8r/7sfiAQEIWFhRTXY3Di79YdWwpiPACDP4r546Xqne/e9dCm90JXb/lhkUPJbgusIZjBqH9xf6xXP/YV0+Dn2JoCDeYKRyeke2Vav4GcOTjnyZTT/3kfUeMNAIhDPlHd2f1AICCCwSAQlxRYw9z81SkvjVm8bOloW1HPzu06PnTvVROf8/l8MhyuH5UHQwD74vZL0tvDd0/aHnrt+o0LC5WVkCSASDzHX3UXcp1/rITYHpLYinEdIwFBEMwgEtAR24FgK6NrV2QMzp7TeMwxN1GX8V8drji/6savMuqp8+f3/OzTz/9RsPwn/6oNRRmbi7ehMmLjhOHDlnz49CO9iOqPC2dCgL1BOCSC8KuSDx4IbnsvZvwiySOgy4khQCz2yB9R/VHe5d3LJSUYDrO2K6PIbJlhJQ4YXNxo4DF3J4+74jEicgLZ2RZycnS1Gj8z+fxhEQzGfubXXy/Jem3GhzffOelh30/rNrh3FG8HSCjhssDKwYo1q7s99c4HOQC+9IVCMlwP2o0NAfwFfpg80UV+v73rq6eu2BJ+5faNsxY4VrJbkoqSIhekBpjqi5jHbu+GEIuJHBkr9lGprZNSPDK1/yCkDx78Zvqpf8ultF4/AVdaoZBP+v1hB/n51fZJfaGQDBOpMKC+21jc9rXnn7vu2sfuPX/p+vUJu0p2gFwuZXm9QmiWxIyoSzrrt22nBQWFpwP4EuGwyQGYDT0Bi4JBJ5L3gn9D6I3XN+R/SfB6hOBYwpp0bLGSFk79uPl/K5RVJUQIyraVS0E26N4VacNGLM4cPuQ+6nnuG7t796t3VDce5xMAxcwJtzz53OUzv599XcHKFQ23lxQDlku5hRTM/1mjISK2o1HKGdh304wXn8siouLY2oC6XcoxHsCfT/U5dsGbR6196fXnN8z60nK5XJpZ79boFyoW9RPViwoyMYFYA4KgFbSK2sho3lAm9h9U3HzU0Q97jr7yESIqC/kgfVkBrt5RXSafzy+CwaCSUuKhdz4aP+6SK29fuGxZj/WbNwPSUi6PV7BmqX9/IpPArNdtLmr6yFvv9AfwuT8cFnW9PGgI4HcwOe72RzZN77HhqSfCW6d/mgKytIASNiyI+AGK3SFUT9pHqsRKLdYVEZ2QZMn0/gOQ1j87nHHaGbdQWp+fgav2SPIFq9fd95MKh6G+Kyjq9Pwbz9797P+94Fu+ajXYYeVxe4UGJP+JCAuDIaSlt2wvEQUFheMAfF4fwgATAvzOYk4KBrmCf2xT8vCT09e//UaHyohS0tKSNEORQH1sTychgEqlHFayWVYHJPYbvqDZoOy7aOSF70Jr/DCxr6vv5B+c6nSZmZlycnJkfn6+w8zuwOSXrvry65k3L/z559TSnbu02+uFFhCaGYL3ZpU4aeU44uhB/ZZ/9vyzPYko8sfDDMYDqKP9/QAzu7a8cPXrWz/9qENleYWSHktyvM4vEGvzrfuJvti5JyJoZu2URTklM1WmDBoRaTYsZ1LiuGvuJ6IyBijs84lJxWEdrkbj94VCVYtVnNe/+GSY/5pbHpy9YOHAtRvWAy6XciUmSK01mPGXxr/HcCJprbCxaGunf3//fXsASwOBAMU7BQ0B1PW+1bzcXDkyGHRK+qbeWfzFJ0O2r9/iuJJcMf0+ovhC7jps/CzABEiOhe6KBDsVUe1JJJk5rD8aDBw2s1H2sTdQp+O+A67FjHiSFNXYNMPMRH6/CMdUl1Kvvf/RWx565tWrl6xYaUWdqOPxeCUzS8X6Nw2GvRUn0cQEEqq4tEx+/f2CEQCWxhVbtSGAOt7NyqGwJH/QcfKe961699Xrty5erqxky2LN9Ua/j4UDoT1gCXA0qoSGbNy1g0wdPGhVoxGj7pT9L3iZiPSM7GwrLydfjwwGner8fHvc+ur5jz8de+q/rn5g1pLFXTdvLIL0eJRwuy1WB7BGlQEpJReXlmL9+vVDCJgcLCxkkwOo4wQQCGTLYDDf4e3z2qx98sE5G997uzGTYKbf+lzqBSQEtHJ01NaU0aIhJfQZuKvJoJxHkk++7jEi2g6AmANE9B8uMVdnCy8zp19z/yP3fjnnu4sX/bwSsNmxvC6pONaXKOJ3tRb7N9tHgHY0i2MH9FuS/9qL3SsjkTr9zgXq/bquuDYls6vovTdf3JX/RabjkGYhRF3L/cTEN38v9iUITRypjCpPolu0yh5CLc4+P9ThXzf3Tznl+gARbedQKNbyE9u2w9VV04fPJ4PBoBaC9JSPPz3p5Muu+v61qR9fvHDJMi2E1G63y2LNJHi35NoBDfYSETsKW4qLW89dsaHVb5/DhAB1E7ndQkR+v3PNoAdvKps5bdSODVsdmeSyYiUjqpsrtOMDPCACgdiJRLV0QbbomSWTBw+dlzlqzK3UfcI08IN7NvOo3+0IPoS9+8FgbErwo2/n9P/39Ok3Pv3CS6cuXLESrLTj9SZZSjMcwb/tFDhILjEBrMttOzVv1jddAKwr7NaNDAHUyax/QBD5FRd8PHDla0/dtvmHJUomeCTrutfZpwQgNMFigiIVa+aJaq0dJTI7tJAp/YZtSO8z8LGEcVc9QUQVgfg67eps5mFm8vtjzTwAMG3x8p4fTf3g2jsfe/z0n1autUp27mSX18NwSUtp/dtNzwf3MwCCePvOnVi5bk1rACgqKDAEUHdLfhuTNj2R+1TZ118nKMulBYGEJtQl9V4CIDXiDUwERZK5NKqTGyfL9F79VaMRI/4vecI/b4+N6l79WzNPPO6upnp+riQiB4BavGZNh/9758Nr7rrvvgsWr1zhKSneCXJZypXokaSZ9CEcuOR4FBB1HETLy3oBAPLyYAigzvn+MT2/sgGJ15XP+bpv8fYy5Un0xGrHVHeEOjjeqUikYVuSRUVUu6SQDYf0lQ0GDv22Uc4xN1HnE2YCQcwIBKw8BKtvYo+ZfOGwqKrnrynj5s9OmXzVFbffedHClSvTthVth3BZyuP1CGYtmXUsdDnEHokQApFoBBs2FTUEgPzMTNMHgDqV+Mu2KBh0uHhBu7UPB6/cvHCp9njdpLlubZnieIGbSEDZpLkyKjI6NJcp/YZvbjoyZ5Ic/o/HiUiFfD7pC4V0/AZGdU/rMXODwJTn/3XRvy65bPEvq5psLNoMWFK5Ej2CNUvF1auxQEQUjTooq6zItISEEw4bAqhLKCzcIkDAlqmhu8rmzkpTRAqCZV1K+jskIMCQrDha4ejERskyo/8gbthn+LOpZ11wD1Gr9cAlu3X3q6nXIT5nr+ONPN57X37r72MvufyaRT+vbLt+w0YQkXJ5PQLMkjUfpnUFRI7jQIBa2sqx4sRYJ1uCRX3s9Q+HC6Nl80MDdsz7zrd93WYt3ZYA6zpX0+eoo7TS1GxgD9naf+6sdpdceVTa3wKXErVaP3nyRBcDVF2yXPFSmgj7/crjcfOjb75z5vjLb5j9/JtvP/HpzG/brt+4UVkeN1tuS/73qO5hiaCYYdtOGoDE35KDxgOoM+KecttT/8yNLJznIksqaBZ1wfenuFyXBrRdXskZzRvJ5KEjtjUbeczdnpx/PE1EkZDPJ31ZWUwXB+2Lq7F1t2pM99kPPxwzPW/mjU+//lr2itW/Qjm28ng8xASpuWYJq1TaUdeuXXDDjAPXsc29p7Qft6twwXE7Nu3UVpJbcq28/XmPP1G8gC3gRKJKukm2Gj4AaUNHTc048R9XUHrbVcAlVJ16fMxMObm7M/vT5s/v+fYHU+94/LmXT1y+dh2ilRXK5faSJT3xQaua93wdZbu2VRRZhgDqCHILCpiZadNTl16/Y8likFcy12LXPybGqUEkwYq0HYmKzPYtZfKgoWuaZo+6Qw6b+DIRqSWBLHf3YGG0uow/OxCoipudJSu2t37mjedvuPXuSX9fumaNu6y0kqXHrV0erwRzTG2DambbpCIBJCXBEEAduv1zj+s8tmzxgmHlW3ZqkeSS0Fy7bn3ieKM7xZX53EBlhePxSCspe7BuNuzop1LPvP5uopTNwMUirm8QrcYEn8oPBh1mzrjx8Wf/edmt112+eNXKmByX21Jur0dqZlkbYmpJYF1Xg//6lgTMLShgkhJbCmZfXvrTchKWxULVxqllGS/taYBZ6/IK1aBNU6uJ74wVXS67amzaWXdeTpSyOd67rykY1NWZ4GNmcd8Lb50/9qIr5rz84YfB/EXzGpbs3KW8rgS2IP9IjqtGwiUsu31ysgPjAdT6pJ8gIs0/f9rnl2cfHrVr03aWCV6h4dTC1B+DhIATgbKkIzOH9kOTUWNeSDvjwluJ2m1in08i9Lu9+4esgy8YDDpCCDw/9ZNj/NfcHJxXUDB41bp1YLDjdnmkJpYO17726gSXJwogagigtsPvJwAomT/7bPXLUoskHIKyamNpl4lYldk6o0kDmZSd82tmzpgbE0f+4zWceVe11vT3VOT5Zs7Szq98+sFdD09+fsKytWvhRG1lud0kGNZuD5pqF8sKInKJbQDKqyYmDQHU0n1+RKSYOW3N3aeN37lmA+CRgpl/Gx+tDfl+AQmttdaOLZr27iIbjxrzadr4iy+l9K6rZ2RnWzl5eao6bv1AgEUwSBx399NveOiRq699+O4rCn5Zm7KrtISlx80ut1syc0xGh/54h2CNfd6a2WVZEIQ1UggFQKKOqgPX/RxATNoZ0e+ePQkrfmllV2otiAQolkurFS+JJGw7ojySRbPsnIrmZ/7j6vR/PHU8pXddzaGQHJmff8jFOJmZfD6fDAZJe71efuit0Pkn/OOKuW9+8Nmt3y9YklIaKVdur5cIJH4vb1ab/CylFSd4PGjWKHObZkZ2draZBqy18Pk1CYFdi5aP37VmBbNHstSAotogw00gSNgVEZXRqplsMPKYNZkjRp/rHnJW/u5x3UNf2ttTiuu9/LkD3p/20aTJr76Z89PqdQDY8cQz+7oOJMyr9h563B5kZDQuAADk5KA6txoZD+BgSnwTWJcub7VjzS85JdtKyBKW0HERyJqs569JgDSYyyI6s3c32fJvF05vcfn1I9xDzsr/YeJEVxDgQ53hj2f3Kez3q13MTa598NHH7nv84VmhaV/k/LRilXK5pLZclqUOf+vuQZwDiO07TU9NRoumDRcCQGa3bmYYqFYiruRS8fWnQ7BhTaqOQlNCLSA9IrDDWrIWmcdkU8NjxuamnHDd3UTkxPsZ7EO/VDPWvut2u/HA6+9ecPolV+bOKVzUasvmbZCeBOXyemTdLJETg5VIS04oPXb8SctwNpBVUGAIoFYi/uLKfl1/dHTzBpALWpEWNS8g5d/Up4kITtRWiQlumX7sScUtx5x0kWvYOe8C18c8mkPs8u85pjtt/vKeoffenvTMKy+NXvbLapAQjsebbDFrqbluKmVrZm25XbJpRsOC3mlpawFQsBp6KUwIcAgUfygY1MycWln068jSrcUQ0hKoQbfWbr85Lj0vJOwKx2mQmSmbnnrGL+3OPuNk17Bz3uWQT1b9PocyyZednW3Fs/uJtz79bODOB++bFf7k09HLfv5FuTwutlzSUlBQQtdZiWxHaU5LS0HbVq2+tG0b2dnZ0vQB1EoECAgyNk7tXLFpQ7tImYYrwRK6Bu14IMTFOZkgBGCXRp0mndtZDcb58jP/PslHRFtmBAIW+Q+t/v6eNf1XPssfdcZVNz/8zcIFPddv2gBpeZTLmyg5Pqm3L8s2amUCwLFls7QGPHRAn3efAJCTk6Pz62gCsG4TQDgW/0cL1nXFti2CCQqAJBBqyuyZpphWHwtCpEKp5r26WpnjJnyQdtZV5xFRSdWG4kMtwvlbTf/RJ+58/PlnLluw/Bc4jnJc8S07VQNTVPd7RrS0BLVt3WLJaUcdtej0mPtv1oPX0vo/AKDi1zVDsXULhAWuadXomIa9YKciopv36SWbjB7/ZOpZt15JRCoU8h3S0d09S3vPTf/shFOuvvah7+ct6LRp8xYWCQnsckurjs/B/I83Zts2t87MFN27dXmBiByfLyTDYb8ym4Fq57Q8EUne/Mg5X258981R5SW2IoskDrMHEHP7GQQGseTyqK3bDx0iGx59yhOpvusuByBCPh/5D92+PfL5fCIcDitmTrv+sWfv/uqbby77cflSaA3HY7ktDY36tv9YkNDRSJRGDRiwbcqTgW4dU5ptYWZU57ZjkwQ8mAlAgFk7iRUbN3SIlEZA0iKGPuw5QI7H0FJLtitt3WbEUNnwxDNvTzvthss5EBDMzIfK+Ks23ITDYfXGl9+O8l97/XevvffeZfMWL9FCWtplWZZTD42fCLDtKDdvkkl9e/V4rGNKsyJfKCTquvHXWQ8g3v/PvObLDr88EFhQlPdNMnncDFYEFoc5i8UQLLmyMqpbjRwiW/tOv8M18vJAABC5sQ/Oh0qkIz6nL29/5rng5/lf3zSvcJlwlONYXq9Fqv4Z/h4ioNqxbRozdPDaTyY/2YOISvkQvguTA6ie/n+Frb9mCdbJjoZ2x3dfa6p+1qOqzDkDLAQ7lVHVfOgAq8k4X8A18vI7ZgSyrZzcPHUoDlycDEV+MOjMWLaqy3k3BybP+GHuiLVr17PL49Uut9tipVFvIQh2eaXu1vkIa9RROdcT0c54fqRePJQ6GQLkxVc5lRUVNdE7toBipnfY3B2OZ/xZEiKVtmo2sIfV/PjTc5OPv+oODmRbecjXh8L4AwGOubFE6tG3Pjj/nvvvnxX+/IsRa9dvclwJScREoiok4vp59UNFbdUoo6E1ol//128447RQlapRveG/uvzLcUVZKpWXQVDsfB9Wx18I2BW2an5kRyttzITnkidcG5xxbhtvuDCTg8GD35zgC4VkMEiamT3XPfj40//31psvfjHru/TKqK1cXo/FXI9v/T0GfwVDDuzZc92tt113pdZa1OW233oTAqRs/JgAwBLUkLjK5ydwPPt+WCbMKm3VsFWmTD3+5PcannbbP/n020m8sraSec1B/3HZgYAM+/3OrLWbO/7t5ltemfHtnMEbNm9RrgRvfOGGMX5BgqOVFdy7RxafMvqY81sQbQ2FQtJfj27/OusB7FqezABQWRFpYNs2DquYCxG0clRCikdmjD5+YZNzHziDiKK5gQAd9Do7MwEQ+cGgM+WdqaNz78j95r3Pvh68Yes2x5PglXENFGP8QiBaWeG0a9Najs4ectvfTzn+y0AgYNU346+zHsCW+DJHFYk20NEoQCDNtPv0V5MZxNdXswVBjY46blvq+LF/J6JoTLorqA52iS9IxIJI3fbU/1357OtvPPTjsmVCCku53R4rNrxD9dLgKR7/MQGCBKKRSqdxZoZr9PAhbz74ryvvjgmdBJ36+GzqpAfgy4otc9SOncCO+m1nzu6v6oFkwbrC1o1HjBBNTj710qQ2vh8CS3zug72OK8AsgrHBJ7r03geffOPjdx+Zv7SQLLdbk0V7bNypn/d/VRJWguBEbCclNdUaPSR7xjO33HiBo5UIhUL1Niaqkx5AOBizcsEsiBnicBx9EnAqorph9yyZfNRxD3n6nR3iUEhSt4M7y+8LhWQwrnl4/m13vj7tm6/HbtpU5Li8iVLHRc+M3w9YJBCxo05ycqJ1wrDhc169NzCeiCoDgUC9aPipX30APh8QDkMLq4yka/ftVw2lXYqPzGlbqaRmqTJt5FFfNZtwy7UcCAj4/PpgZiGrklYLt5a1PP3amz78/Otv+xSXlToub4LFWoPIGH6VpmLEjjqpyYnW2OwRc++cdNeJRFQcYBbBelLvr1chQHH6SgEAlttTArcLzFxt4r8cG+9lJkUNB+XsbDbh9MuUYyPcrZDoEBj/hwVrugVyb/9q6ldf9SmuKHMsj9vS4Poa7v9+wi9S7jRKT7ZOyh6e98aku4/tQLTZGH8d9gCOaBarAng8cqfL7Ypt/qZDNwxIDCjBkEwQEIhURnXjvl1lo6E5d1LjocsO9lLOKuN/f/aPvV544pGpn836rmVUa+W2XJYTryzUa/tnQIAAITlaXqbatmphjRk25INnArecRUTlgYAx/jpNADnIAZAPcontkBKHehBYcFWWmWArrVMaeGXqwOyFCcdd9XQo9J3MPYjNJVXGP/X7+T2ffen5aZ9/O6eJAivLiq3dEuZMgwSgGFpVllG3IzpaJx597LP3XD7xX0TkBAIBEQwa46/bnYBxFVdKTN7GnsTYKr1DEARUKfooAQgtY8JeUQepffpx86HHXkFE5QUFRa7CwiAdTOP/tGBNt+dee3Xa599810QRK8uyZH2a3f9z4yfYjuNARcWQAb3U33zj/3nfFRdfEl8OU6f1/YwHEEcYMTEQb0aTtSKtATRBEO0exT2YrqbkmMKAEgAijsps1USmDhzxNvUbn88cEKBghA6CAxJgFn4ilb+6uN3jj06aOm3mN00dIZQUUmrT2QeAIACOVkR0w4x0a1Sf3r+ceNIJF519zMg8+CA5xLo+Z/vrVx9AQVbsRTfpuEq53eVCgIiZBR+ChB9V9for1sSU0HdIeaMThk2CZoTDhXRQjD/e5MPMKS9MeeTdT2fObGcrVi6SEubmBxFBa1bRSISy2neQZ5x44rsvPvHQ0LOPGZnnC4UkwlDG+OtTCJCbG3vZrQZvt1Ia7JQWANaHpB6uCdBCQke0btq+lUjt0eslSj/+x1DIJ/0HqeEnDxCWy8X/uveBF6d9Pat3eWWF47KkZGYIro93fewfAQKRYDtSqbwelxw1aGDJBeMnXPzMLddOSCEqqm+TfSYE+F+dk10pTVv+WupxNS2xHZaw6GAKgsWWyBAEE0tm4erRq6zBySc8BgR2eyEH+CMCgYAMBoPOHVOev+G1jz6eULRli+1K8Lo0x0p99fFa43h5z3GU0nZEdmzXVg7t13f6mePPvGp0r45LYj1gzNWxLNV4ADV0sU7I55NEZCMpZYEnNR3CZi1wCHqBiKGdqE5vnUmJRxz5Lnn7/MyBgDgYGv7ZceN/dXre8GkzZt710y8rlSvBa9XrhB8RWLCOlpfrZK9bjhwysOQC/2lXvXX/3ceM7tVxiS8UkgBMvF/fVYEbZ2URACS3brFgZ5MM8LoiYjchVv6lg3YXSbagoo6wunZTjY4a+QRw728ryQ6Cko/ewZx+4ZXXvjRnyWLL5UrQ1djTdPj3JeyRtKVYrM9R21ZEsLKO6Ijh/fp9dOGFZ18/oGXL5QBEIBBA0Lj8xgMAgJzcXA0A3jYt5zmp6VrJeLn+IF4MTAREHdUgswGldcrKR7Nj5gUO0voufzgsiEjfPumRh/Pnze/gMDtE9aPMz/+1vJWI4DCraGUlNWvc0BqXM2LFP8499/QX7rztpAEtWy6vuvVNic8QwP8u3up4ykJvRsZar5sIB1nvmiAQ0Yrcndqjcc9eU4iIcw/C7V+VvHr63Q9Omjln9nlbN29XHstjqXqU8RMcm94DoO3KSp3oseTQXt0rzjvxlHs/euKR/pdPOPFtx3FEIBAQJtFnCOB3Q0UGiKQsT2jRemViShJYOcwkDloIoFmz103C06JtEQb9/bP4IJI+UNc/XFDAzJzy2fQZjyz8+Rd2ez3EWtebqT4CwFJwxI4oDSWO7NJJnHH88f++5brrB9179aU3E1GxufVNDuCvEfIJ+MPK26x1vqtJ5ijethLkkjhYtXN2lEpt1thKbNfhUyKxg2OjpQd0IP1+v0A4rK7JaBSYvXRpO9as2E1S1wM5n91xvqPBUdm+RQvZJ6vLwlGjRt59+fiTw88Hb0N2draVl5enTIbfeAB740wDAFI6tJ2Oxk1ZA4Ji98sBRagMgEiAbRZWi+ZIb9/hU4APOPkXYBbhcFjPWLSsy9y58y7duGGTtlweUdXoR3XY8CURbK1UtDJCjTMy5NFDBm++YLz/qvCjDw669KRx4Sp3Pz8/3zEZfkMAe2n/fg2ASo7stjShSYvViR4QtNYHmkcnEJjBLhcJV5OWJfKIXnMOhvtf6PcTEfGb779zx6KfViQIl8UamujQDjPicCb7WBAYrCIVEU71JsohvbpXnHvKyY+/9NzT/W79x7mPElGlcfcNAex3HmBi375WA+pRnNam7VepjTOhlKPFATEAQWgBVrb2NkhEcus231HzIasCgKADUODwhUIyHA6rNz+f0X9ewbJTS3bu1ORyC4auk1JeBIIg0qoyogSE7Nm1C50x5ri37rj+hn4PXn3ZFa2I1vtCIQlmMkk+QwD7jck33KABILl9py9li1bQDgSLPcZ496fHUABkMyc1aQpP0+YzwBo5sb17+22pWQUFLIXA9G/zb16+cq2ULjeTViTqWNmfAAgitm1bqagSndq0l+OPGZV3xUXnH/Xc3beccXSfIwt9Pp/kKsM37r4hgANCfBZfDu82i5q2LLEsCM37PxxcJTDpMCQ3yEBKqw5zASAnPoJ8IKKe7y1Y0GPx0p9PKN1ZwsISoq4VZSWIba1UNBqlFk0ay9HDBy+7+MzT//bek4+MvGDs6K+05lhZLxw2wzuGAA7SwQsGdQAQJIavSWrVemZKwyQmO5ZW4/1MrGkwWy6Qq2HjEvQdvHxPotnf2B8Avvzks4m/rN8khUsq1prq0BIOaGYViVZQekqKzOnbd8t5p0y46ZNnH+9/7Tn+1yOVlWTifEMAhww5gYAAa6S37zg1uXUbYluDiap0+/cZUmv2uCSstEbrgNZFAIDcIO933T8cVsycXli4zL+teBukyyXrQs6fiECQOloZVR7LLftmZdlnnDDm2SnPPtbn7ssvuo+ISuOGzybONwRwKNuCFQC4+o361GneYSu5WWrCfgloMRHIVuxJTYQ7vcFKEsLh2Fnn/ZtczpUA6O6X3jxlZdGWxgCrulDxq4rzHWWLLh1ayVOPyf745n9cPfTpm2685IikpPV9J050mQSfIYDquok4AAhq2H1dgw4dv2/QOA0UVZopLuqxj1DE7E5OgDvVUwjmWMPRfiIYDGpBxIU/LT5149atLC0XatO032/PMO5NEQGstYpWVlLzRo3kuBFDf7ro/LPPevvh+08Yf8yAuYgn+OZNmWKbBJ8hgGpDbihEDFCjzkeGva06wFaaBMt9vrYJABQgE7wQ3sQt2KPhCPuh9ANAr9y8udnqteuGVZSVkxS1K/lXNbQjmEBEbFfYyuvxyiH9elWcfcqJd3/01KP9rpkw4Q073sgDk+AzBIDDsyxEE8AYdsF7om3HNckeKZjt/cq0OYDQKZnwZDRbfTCef/jf07I3F5ekgUmDa5f7L1hAQkI5WkXtKHXt1EaefvxRn91+w7WDJ135z1uJaJdJ8BkCqBFhAId8kohKG3br/l5qq6bQtrNfGzQIEI4rEZ7MZhviIoT7daMVFhYyABT+8kt20Y4StiypNcUYoDbckRRLpHKkskynpSbIMSOGbrrwb6df9Mp994wZ0737wv+o5xsYAqgBW0MZAFJ6D38JbY9whI7PBtA+nXoWBAjBDlKSyg/EfuLZf2vL9h1Dy0orSAqqNQO/Iia/rRwnSj2zOouzTjzhzSeeeWLAtaef/rwdtU093xBATbyxgjoQgED77CWJR3SdkdwoGewotU9bgzm2eIJZ20hJjBFA7n7F/wQAhRuLWxRt395B2w6YBP22xKSGBgKxTj5wtCKi0pOS5dgRwzdceN65Zz918/VndiJalx0IWMbdNwSAmrs1KLYNtkVWnxcbdOhIOqpiwz17nQ6MRQ1CsEJa4wj2e3dJbHJwxtdfddtZUZEIaM20e58n11CXX0HoaKVDXTq0l2ceP+adh++8Z+DlJ417TXOsiy8/GHSMWRkCqME9AcFYnT3nwk+oc/eVMkUIVs4+31YEIlRE9/v5PVVQQACwYu2GFjt2lQJS6po89CNIwLZZEbQY0bd35XnjT/7X5Dtu9R3RKGl9yCT5DAHUKsXgkE8Q0c6Mnj2eb9ipE6moZgm513531QZwJKTs922XGU8AVkQj3Ssj0VhCjWtimY8gSSAaqXDSUxPkKTnDf7r20otH3HjBOU86SolAICD8JslnCAC1qiIY0gxQ0phTX/R06rnZcpPQ0HrvuoII0IDWjgAq6UDXl5Xv2tEiatugA5klxqGb2BckOFJRoVo3b275jz/m4ycffXDEiUMHzA2YWN8QQG0uCSLkE0QdNjfofeSrjdq2IVWp+Lc1v3/l/DPAIBcqd3mx/wzAAsDW4h0JjuOgpvX/xNKikiORcu7Sub0887jjH3jpzjtOaEq02RcKyaCJ9Q0B1GoUZDEzKGX0sU9bHbqWCqmFht4L3R2GZgDS5caWDRkA9qsKAIAtlwsV0coUpVRNbPHVdmUFenfLEmefeNKV9137r+uj0ahR4TUEUHfGhMN+n6CEQatSuvd4Jb11JolKrQD5VzcjQUNbtgNs39kkdpvvsxYgAeBINCqly5WumEFUgwp/RNqJVNKA3kfq88f7zrzl7+c9lp2dbYGZjctvCKCuaYaiYU7OC54uPRU0C0D86e4djpUBmcp3onJTUVMAyItn9PcDUgKeWPbv8Ns/ARAgdiKV1L9HD3XW6b7TLz/z1DezAwErPz/fqPMYAqhb8PvDigMBIdqPnZ/eo8/7aa0bCUfZWv4JAxAzhADzrh2wt21qCAA53Qr31zC0VtquGT4/Q7LgqB3Vfbp04XNP8p11xcknvxMIBKx4bd8YvyGAuodc5AnWGulDxwS9XbtHpKNJ/8VsvyNAKmJDKN0cAMLh/f7xShFXxmZoD699kZSojFaorI7t5fjjR1/6zzNPCk2cONG1L8k+ny8k44M/BoYAageCwXyHAwFBHUcuadBryOsZbZoLVWlr/EFVThNBWgLluypQuqu0F7ks+MNhtT/r71wuFwuIHVJIHE7Vb0ESdmXUadmyuTV25FH333LRBZP7TpzomjJlir23qkYARDjsV2G/X6EeLDA1BIA6p1FPGSdNuDOhW78SkiSImX9vlzgxQxIoWlqO6K7iFjpqJ+5hBPv07JXjICUhuUxa8rCJgBABjnJUg8REa0z//p/cf+UlN8Hnk/MmT3b2coW5FR/40U+HPhz1wJRX/SDiuNaBgSEA1IqKAAIBovTeqxsMGTilYfs2ZEfjewT5PzcJEQhKgGyl4Gzf0RQlc5vGtb1oH7uRwAAyUtNK3C4X+DAxAIO01rYY3LvnxkfuCZ5PRDqQlcV7k/DLzs628oNBZ21ZWYvLgve8+vSLL3w5Nf/Lt5/79IucYDCofT6fCQdgdgPWkmRALnNukIDTHtwxf/457tWrM1mRZmLxO6tByFGaedu2xMjKws4AVu7rWrDsrCzKB5CQkLDaLSXKDoP9ExHsykrO6nKEOH7cmMtSiIpCoZDcm9Zen88nw+Gw89zUT46/+Jrrpny/cHGL4u07Hfr1V9n4s8+eZea+RFTBzGRGgo0HUDu6A8MhQdSxqPGQYfc07HEk2RGbiYA9xUMZgIjV7RXKtsPZtKEPsO+lwJz4v9NSU5cneb1grVGd3cAEQDmOapCWJkf07fPOFeNPft+3b8av7nrl9X++8OobH386c1aL4l3lToI3wSIbevaCRZ1veuyp2wBofzhszpghANQa2TAOBETimCunJPYatNib5hVkQ0uOO8txEUxoCSkFyrZtR/marZ0BYEvhvpUCu8UXibRv035jekoKwEpW74sXrJVD3bt2LPnbyWfeqJWirL3YbVBl/Lc9+dyNofc+eOL7BQvZZXm0ZVmWDQW31y3Wb9qsZsyZfXVo5vd9w36/MpUBQwC1xgvIy4EgosrmRw8LNOrdn6JRh7WUEFqCmAFoaAIgLBHdUYrK7UX9mNnjD4cV74OeX0Hc2IYNO3ppotu9CyT+svx4MDN/th3VTZtkiv5HHvn0sO5tVgQCAflXXX6BQMAKh8Mq+Mz/XfvuF9PuXbR0ufIkJhGDBZjBRFCsSbq9WLRsuevjDz96kJnFgdRJDQwBVCtGjgw6oZBPovu5HyT2HRRu1KqxVNGIYlHVJxeXwZVEqsyGU7SpLSqXNYvlEQJ7TQDB+CKRIxpiU6OM9NVCWtWWCCSANWvRpW3r4uuvueqxeETwl8YfDAadSW+8d8H7X33+QOHS5cqdkCAUx3RV9xQycUHIioqo+q6wMGfSq6+fHw6HjRdgCKAWRQIFWUxE3GT8STe5hw7e4WImJRzWsCAYVSRAlQIaFTsSsGhul7hfT/tghezz+SQRqfSU1DlJCUnQiqulz145jspo1JCOPKLLW02JNvt8PvFnt3/V9N9rH342dOrUj55dsGiJ8iQmCbXH/DT/JmTKUFCwPB76efUazvt29l3MnBH2+7UpDRoCqDVlQQ6FJDUYtiKz/6ibMrO6Cy5XGtKGJhFfD8aQDM3FxYhsWNsl7tfvUxYvKyuLAKBT6zZzGqQmAUqROMQzAUQE7TiybWZj56gRg6cAoKxQiP9sd0HY79dLt5Q1f3vav9/+btFCl9vrIdZ/3PfAApAMQUR6/rLlTa956InrAXBht26mQcgQQG1xA/w65PPJlOOveM4zfPj3yQ2TJSKsqioCHA8DKrZtxY416wcBQLhwn/cDagDo36vHtxlpKQrMkg5hRyCBoRjK8nqpQ6vWP548dOhCAAgS/dHtT4WFhcTMePDhh5/Pm7+ghSahABL6z/YqMqDBsNwuUbR5s579w/zLZqxa2tZ4AYYAapV0mC8ri4lINT/+2CszhmRXOFDEUjPF+3aFZYnS4hJUbt2Yzby+oT+MfUoEBoMxwhgzbMDy5pmNlgtLQB9SAiBoJ8qZDdLQrl27D4mIswMB+SeuvwiHw+qOKS9flvfj3ON2lZQ4LsuSei97nZmZpOXmwtWrkl9/4a0bAXBhYaHxAgwB1J5QYEYgYFH7k2enjcy5r3mPLMG7HMVSAMwgIopEwM6mDU3Lv/80mxmEcGhfnmlVHsBp36x1flpKChzt6EPa96u0bJKehm5HdPwKADLj5cg/cv2/W7qq7fSZM+9esXaNdnm9Uu9LnpIJ0nKJ4pJivWDZL+e9P2th93A4rALM5twZAkCtUREOhXwybfS1k5KGjZqV2izdQsRRAgLEgEtAOZvXwVmx6lgi8L42BPl8MVGCrC7d/t2sUUOw44hD1hDEpCElZWZkbDhnzNEFABDy+fQfbC0iIQQ/9/rLD//40/JUS7iY93mVKkOzQ8Jy8/K16zxTp029XgiBQr/feAGGAGpPKBBPnkWanjbu0kZHH7tTSxA06dhInyVKNxShZM0vo5m5wchg0NmXMMAXN8BLfWO/btGw0QaQEMChqQZordnt8SI9o8FCIcTO2Bbv/43kQ6GQDIfDasrH04/6YcmSU0p37lKWlHJ/R5allGLXzh28qKDA/9HchV3D4bAKBIwXYAgAtUg4JBSSlDFmYaNRoye2GDFMOBVRVhLMUojyMq3V+jVtMfelUQCQlxuQ+9J8FA8DdnVo3256WloanENUDlSO4oZpKWjVqsU3zIzfS8gxM/n9fmZm7+dffDpp2cq1cLm95ADg/fRMmJmEy6VWrP/VPfWDDy+LeRjGCzAEUJs8Ab9fc8gnPYMveDt56LF3NenTWVJpVFlMEG7SZSt+5m2LCsYDhJy/aKr5ozCgd8/er7du1BDs2EIc5DCAiMBaicbpDdC+XbsFwO525P8gu3BYEJG+4v6HH/56/ry+UUcpotg5oQMY85eWJYt37eQlPy8/p7CUm8W8AFMRMASAWiQZ4A/rUMgnG59x+20Njp7wVmrnVpZdHnGEO0GWbNpOu1YuH8dlC1pSMKh5Hw633+/TAGjiCcd+3a5585/IkoIZ+lCI/HuFLO/RrW8BsLsdec+Gn7Dfr+5/5e0JX86adcmmTVscr+WWihRikdD+FyhIgwhSr9xUlPL8lMfOBYA8c/4MAdQqLyBuAQGtRaML7ro449hxixMz0ywdqVBwSNnrV6ZWfjdzLABM2bhR7sv+nexAQBJRZeesLm9nZjSGY0e1iOftDlplkICUpMRdQ9o12wEAubm5/F9Zf17Bu5pM/zrvyYKfV7IrIVEoKBCLA/4EDIbbsmjzlq1YsnT5ecxcpTVoQgFDALUrH9DN5yMi2tn8vEvHNh47vjAxM92CZjvy60YuWbZ0LITAhmbN1L5VG3I1AAwbkfN2p5ZNo6xZggQLpoNlIwwiJCQmlAGI/PcC4nh9Xj9w5+O5PxQua0JCaHD8xx8cxSVoAaG10ms3bOr8xFvvHwMAoVDInEFDALUsHRAOqxmBbIsSu69rcd2lx2WeeNq8pHaZ3uK1xbp8w5oRrJa1DAaDOhTae0WcIJFGICBO7nNkQae2racmpSSRo7Wmg5UsZwYJActy2QAU9mCAQCAgwuGwnvbtt13mLyw4f9u2HdqyLMEHPQZhCJel1xdtw7yFP54JAGEzKWgIoPbJBwIjg/nOD5Mnuoj6rW1x/oVj2px29odNunWUzpoVaerrr4bG1g749ul/HOrWjZgZg/oPeLZDi6bQdoQgDuJ0AAGC9owpaM/bn0OffHHT0vW/eshl6UMi7MmAFFKUlpVj1dp1o5k5IxwOKzYiooYAaiP6XTzFDoV8klL7bW100eMnN//b+Vdm9O1hb9m0fiQA5BU8RfsWXvgVAJp40tgZndu2/9FteYRirfggGqDjOHLP9x6//dWPq4rbLl255tRdJcUsLZJ8KM8cK7VhW3HjSa+9dnQ8F2FGhQ0B1O7lIsq2kTLhlsc8R53et4Q8k2Jxff4+79DzhUKCiNTAnn0fatOiOZQdOUhSYQRmjajjJAHwxOvzv2Xi33z/tQmrN25IJiEV6UN3IzMzhJS8dUcx//zzitFxD8RoBsKIgtbqmYFAICByAVDPUxb/dxfhviAc6wyka8477Z2v5szKXbl+fQehoRUdIFkTCJpRWlaWAMAVv3kpPxhUzCwmXHn9yVt3FLOwrEOu4GlJKXaVldKadb+OYGYvEVVW7Us0p8l4AKidC0aCTMGgZg6IeIML7WfHDse9gMiQPn0eaNOsOUXsKB8UL4CB8opI8qc/FsSkzHNyBABesHpT6zW/buhrR20S1bCnnAChlOItJTvbv5k/qysABEwewHgAqAPJQaID354b8vk0AXTL3899fdacuTeu2ri+Hce6C8WBxQBaVWrH/fOq5VkACrcvWiQBOJ9N/7JPcWmpF2CFv1qPfBCgCAAJva1kl1xauLg/gB+RmysAmM3DxgMwqJrTJ6KyHt17vNQssykc29YHVA5gBkkXb9mxA6vWrDkCAO2cP58AYN3Wjb1KSktBQlaTLCFDCMm7ysqxet2GvgCQl5dnXrwhAAPs3hugAeDks895rWvLlrugtATFVpdTXJd0H8byoQkQUlBpaTm2btk2hIj45ZdfdogIO3eVDSyLVEKQoOrylYQQVFpRjp2lu7ozM+Xn73vC1MAQQF3OKWifzycHpSes6tK+bTg9PZ207aj9sdAqwhCCRGVZGX7dVDR4p9aZABytNa3f8GvDymgUQlTjYhJBQjkOdpWVtgOQHCsQmDyAIQCDPeADADr66KOe6NC8hdKOktiPZKDg376IGWrd5qKMKa+/dXQ8UdnAceymbNsgouo9D8zYtn1H8rK1W1PMuzYEYPBfCIf9CoEATcgesqBzx7ZfJSalkFasWMSqensLHQ8BoAnC48a6TRuwYHHhZUSCFyz4KdHRnAIIcPXO5RCYWWlKnr+osCUQG0U2b90QgAH+sz1YKYWB/Qc83a55Y2g7Gh/P3/dknSaGRVJGym394/LlQx7/4P1xvdocUeooOxnMh2MsjzUYO3duafSbv2NgCMAAe7YHawD0r/EnfNq5beul0nKRZsSkifdZEhBgrWF5vChcuZLf//Djp2fv2JwTtZ3I7kJm9RKAoxRKyyqSzZs2BGDwR8rB8cag7j17Pd+mSRNSdoT3T56LwcQgaAEQzZy3oNU9D933RllFhQUCeF/iioMUBWitYds2AUDBPgqqGhgCqB9hQFw49OILz3m1Y8tWRQAEYf87dhmAIAHFxB/lzUhc8+sml+VygVkfjp4HSLeZBTIEYPCXwqHNibZ06dz5tUaNGpHj2OrALmyGJCLL5WGmw3XxMixBSHK7K4Hf1yg0MARgACArK4sB0EnHnzilY/OmlewoSeLA5nYYDPBhlORiFpYlkJSYXAIARhrEEIAB/rQxSBzds/3yru3afpiUmkrKVopq8+wEETFzpEm7tuv+bEmJgSEAA8TkwxlAzqgRT7Zr2QQqase3CNVCz5kZEALpSaklx/U9cot5u4YADLB3ikHnHH30rC6t2nzvSnSRA62oFgrrMsBCSDTMSN8AoKwqIWhgCMDgTxCKlQT1wF59HmvTpDnpqI3aYDeEPYaYCFCadVJiAlJSUhcQkcrOzraMIIghAIO92yVI15535tSOLVqsIkFS14I5+v+2bFaK0pOT0LZly9kAkJOTY16uIQCDfdEK6HlklymZjRvDsR1dG8IALWJfAhLQWmakpjg9enSfGfvbXJMAPEyemUGty58xEREKV5c2veDGywq+X7SogdvlhSJFVCucaFLMLI8fOmjhR08/1pfoYK4/MjAeQP1oDBJZbZM3Htm+7SsN0pLJ0Y6qDcZPABxlc6O0FHRq0/bDWPwfMK2AhgAM9gVZoVBsQcmJ2a+2bdbE1rYjBYmaf5ESMZSSLRs3do4eMuTtWPxvtAANARjsE4Ixt1mcM+yYeV06dsx3JXpJsVa7U241M7rTWmtPgpc6tWv75QkjhxYCAREMBg0BGAIw2FcEAgGhHIVBgwY81rZZY6iIU6NL6UQEZdto26w5+vXr+6RSCr5QN5OHMklAgwN5f8wsxl182Y/TZv1wJCxoYsgauWeDSUGwPGHosDnvPfnQYMrNBcztbzwAgwPWClB9e/R6okVmBqmoAwEC1TDjJ0FwohF0aNkc2cOHBIlI+7qZ2994AAYHpSTIzKkjz7lwWd68RU09LpfWcATXkNdLADSzcrkseeoxI6eHHrj/mFtuvcXE/sYDMDgojUHZAUlEJd2O6PRcRkYaoratucZ0ADIgJKtIBXp26BTxnXja1Y5yzIszBGBwsBAvo9Gpx417uX3zJuWsbUk1pCVIEMGORFSzls1lzuD+950ypOfiUCgkze1vCMAAB1kroF/3FV06dvw4KTmJtNZqz8Ugh8v1V5qV221Zw3v2/uG+K/85yefzSZ+Z+zcEYIBDoRVAOUNGPNu2RTO9WyvgMCZ6iFhHIzSoe1bp+aeccx4RVWRlZTHVkoZlkwQ0qHWE7rIsfcJlV3w3Nf+bQcyxbb+C44tBqjXrL9guL1c9unSx/nbiqedef+Hpr4RCIRnXNDAwHoABDr5WANmOg4F9+j3dJjMTjm0TBFW78QtBsCvLVZtWLawxI3OeuP7C018JBAKWMX7jARjg0HbaxDduecdecGnhZ3Nmt4XL0sTVR/REBDtiO5npqdb4saM/fvrmG0/2+/0Ih0IaxvU3HoDBITW/Kq2Aiu7duz6X2agxVFTp6tr5TULAth0nNSXRGpudM+vpm288g4h0yBi/IQCD6kFOXB3oTN8pr3Rs2XIXtJaiGuoAMeOPOikJXmvs8GE/3HVP4CQiKg0EAmSSfoYADFCtJUHZs1Wr9d2OaBdKS08lRyl1KKNIEhJ2RDkpCQnWccMHzZscuPe4FkRbfabebwjAAIejJhjzBgYMerpd86a2cpQkOkSaG0LCjlY6DVITrLEjj5r72MMPHp+aSlsDzCJskn6GAAyqH2G/XyEQEGeNHT2/S+t2X3mTvMRaK8EHP+HnRCJO47Q069RRo754dlJwdDOiogCziOsVGBgCMDgcyAaE0gqD+vSf3KZpEzh2hA5UP5xQVTZiiHjM36BBonXSmFFfvHB37rgGRMWBQMAYP0wZ0ACHfUyQQMTMnHj8Zf9aPu3rb1ta0q0ZvN+kLziuMCAF7IjtpCQnWCeMGD779QfuGUNEO3yhkDRuv/EADGqI9p7P55NEVN6jc+fXMjMawnaiB3Qza6oy/konIzXFOjEnZ/YDt98zjoh2mJjfEIABatpG4Zhw6ElHnfRCh+YtItD6AKYEGUIItisqVPPMRtYpx436/LVJd45pkUpbfT6fNG6/IQAD1LSSIGkEAmJYj7a/dOnYcVpycgoppfW+L/EFmIWOlkWR1b69PO2Ecc8/f/ttJxLRjkAgIMLhsLn5DQEY1ESEunUjrTWGD+j7RPsWLaDtKIl9SAYSSTi244BtMbhvd33Oyade9ei1V11ERJFAwCj6miSgAWrDjAAzhP+a67/74Kv8/sysCCT5T/b4iVh7H9uRCp2eni5H9Om54pRxx1103pgxMwCfZA5p0+FnPACDWjElGBZEpIb26vtAh5Yt4ESi9Gf64ZIEHK2VHSmnrh3by9PGjnn72XsfHXLemDEzsrMDFhA2xm88AIPaVhZkQE646sa5H86Y0QuAAiCrxMMZBCICWGsnEkFqgzQxMKvrttHZR19/w/mnvai0hinz1T1Y5hHUD/jCYUF+v/PYu5/cvXzlyvCSn5bDSkiA1gxBBBCxE3G0EJDdOnXE0N593znv7xfeNKR1k18ACI7JDxvjNzBALd4kxMx07q25+Um9h7DVo79j9R6k0a2vg669uPVRY3n85dctfyL8oa8qUegLhcziTuMBGNQlGfEPFiy4ctWadXO+/nY2kddLzTMbySPbty0aPGjwE7kXnfskEe0AIAKBAILG5TcwqEOhQPxGv+mRp28desY5fMwFl6y65YkpdzBzk//+bwwMDOpm4peYWbz47oejmLnBHsrCkplNYtjAoJ5JihvDNzBA/VMRNoZvYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgULfw/+Sb86wZM2tOAAAAAElFTkSuQmCC';
const PREVIOUS_SHIPPED_LOGO_SIG = 'iVBORw0KGgoAAAANSUhEUgAAAlgAAAH7CAYAAAAQBuEBAAEAAElEQVR42ux9d6BlVXX+t/Y+5bb3pjN0UBBwBCwggm3ECoLdIZbYFY0tlp8aEw0h1RSNUWMS';

function branding() {
  const fallback = { name: 'BOSS', tagline: 'Wealth Management', logo: DEFAULT_LOGO };
  try {
    const company = (JSON.parse(store.config || '{}').company) || {};
    return {
      name: company.name || fallback.name,
      tagline: company.tagline || fallback.tagline,
      logo: (company.logoDataUrl && !company.logoDataUrl.includes(PREVIOUS_SHIPPED_LOGO_SIG) ? company.logoDataUrl : null)
        || company.logoUrl || DEFAULT_LOGO,
    };
  } catch (e) { return fallback; }
}

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* THE SIGN-IN PAGES (redesign 30-12-2026)

   Sign in, choose a password, reset it, and the emailed code are one page
   with a different form in it: authShell draws the page, and each of them
   hands it a form. The brand panel stands beside the form on a wide screen
   and gives way to a small masthead on a phone.

   Nothing here may claim what the server does not do. The connection line is
   shown only when the page really came over HTTPS (the page checks for
   itself), and the footer links appear only when somebody has set them:
     CRM_SUPPORT_URL, CRM_PRIVACY_URL, CRM_TERMS_URL   (https:// or mailto:)  */
const BRAND_SVG = (() => {
  try { return fs.readFileSync(path.join(__dirname, 'public', 'brand', 'logo.svg'), 'utf8'); } catch (e) { return ''; }
})();
function brandMark(b, cls) {
  // The firm's own mark is drawn as a vector; a logo uploaded in Setup is shown as it is.
  if (BRAND_SVG && b.logo === DEFAULT_LOGO) return BRAND_SVG.replace('<svg ', `<svg class="${cls}" role="img" aria-label="${esc(b.name)}" `);
  return `<img class="${cls}" src="${esc(b.logo || DEFAULT_LOGO)}" alt="${esc(b.name)}">`;
}
function authLink(v) { return /^(https:\/\/|mailto:)/i.test(String(v || '')) ? String(v) : ''; }
const AUTH_ICONS = {
  live: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
  record: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="m9 16 2 2 4-4"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  ok: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
};
function authIcon(name, size = 20) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${AUTH_ICONS[name]}</svg>`;
}
function authNote(kind, text) {
  if (!text) return '';
  return `<p class="note ${kind === 'ok' ? 'ok' : 'error'}" role="${kind === 'ok' ? 'status' : 'alert'}">${authIcon(kind === 'ok' ? 'ok' : 'alert', 18)}<span>${esc(text)}</span></p>`;
}
/* A password box with its own Show / Hide button. The button is type=button:
   it must never be the one that Enter presses. */
function passwordField({ id, label, autocomplete, placeholder = '', aside = '', extra = '', hint = '' }) {
  return `<div class="field">
        <div class="field-top"><label for="${id}">${label}</label>${aside}</div>
        <div class="pw-wrap">
          <input id="${id}" name="${id}" type="password" autocomplete="${autocomplete}" required ${extra}
                 placeholder="${esc(placeholder)}" aria-describedby="${id}-msg${hint ? ' ' + id + '-hint' : ''}">
          <button type="button" class="pw-eye" data-for="${id}" aria-label="Show password" aria-pressed="false">${authIcon('eye')}</button>
        </div>
        ${hint ? `<p class="hint" id="${id}-hint">${hint}</p>` : ''}
        <p class="field-msg" id="${id}-msg" role="alert" hidden></p>
      </div>`;
}
function authShell({ title, form }) {
  const b = branding();
  const year = new Date().getFullYear();
  const links = [['Help &amp; Support', authLink(process.env.CRM_SUPPORT_URL)], ['Privacy Policy', authLink(process.env.CRM_PRIVACY_URL)],
    ['Terms of Service', authLink(process.env.CRM_TERMS_URL)]].filter((x) => x[1]);
  const point = (icon, head, text) => `<li><span class="pt-ic">${authIcon(icon)}</span><span><b>${head}</b>${text}</span></li>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#0F1B2D">
<title>${esc(title)} — ${esc(b.name)}</title>
<link rel="icon" href="${b.logo === DEFAULT_LOGO ? '/brand/logo.svg' : esc(b.logo || DEFAULT_LOGO)}">
<link rel="preload" href="/fonts/plus-jakarta-sans-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<style>
  @font-face{font-family:"Plus Jakarta Sans";font-style:normal;font-weight:200 800;font-display:swap;
    src:url(/fonts/plus-jakarta-sans-latin-wght-normal.woff2) format("woff2")}
  :root{
    --navy:#0F1B2D; --navy-2:#152541; --gold:#B9863E; --gold-tint:#FBF5EB; --gold-light:#E8D3AE;
    --bg:#F6F8FB; --card:#FFFFFF; --line:#E6EAF0; --control:#8592A6; --text:#101828; --muted:#475467;
    --danger:#B42318; --danger-bg:#FEF3F2; --danger-line:#FECDCA; --ok:#067647; --ok-bg:#ECFDF3; --ok-line:#ABEFC6;
    --font:"Plus Jakarta Sans",Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;
  }
  *{box-sizing:border-box}
  body{margin:0; min-height:100vh; font-family:var(--font); font-size:14px; line-height:1.5; color:var(--text); background:var(--bg);
    font-variant-numeric:tabular-nums lining-nums; -webkit-font-smoothing:antialiased}
  .auth{display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.1fr); min-height:100vh}
  .side{position:relative; overflow:hidden; color:#fff; padding:48px 56px; display:flex; flex-direction:column; justify-content:space-between; gap:40px;
    background:radial-gradient(720px 420px at 0% 0%, rgba(185,134,62,.20), transparent 70%), linear-gradient(165deg,var(--navy) 0%,var(--navy-2) 60%,#0B1524 100%)}
  .side::after{content:''; position:absolute; right:-120px; bottom:-120px; width:380px; height:380px; border-radius:50%;
    border:1px solid rgba(232,211,174,.16); box-shadow:0 0 0 64px rgba(232,211,174,.03), 0 0 0 128px rgba(232,211,174,.02)}
  .lockup{display:flex; align-items:center; gap:16px}
  .tile{display:inline-flex; align-items:center; justify-content:center; background:#fff; border-radius:14px; width:56px; height:56px; padding:8px; flex:none}
  .mark{display:block; max-width:100%; max-height:100%; height:100%; width:auto; object-fit:contain}
  .word{font-size:20px; font-weight:700; letter-spacing:-.01em; line-height:1.25}
  .product{font-size:13px; line-height:1.4}
  .side .product{color:var(--gold-light)}
  .pitch{max-width:440px; position:relative; z-index:1}
  .pitch p.lead{margin:0 0 32px; font-size:28px; line-height:1.3; font-weight:600; letter-spacing:-.02em; text-wrap:balance}
  .pitch ul{list-style:none; margin:0; padding:0; display:grid; gap:20px}
  .pitch li{display:flex; gap:16px; align-items:flex-start; color:#C6D0DF}
  .pitch li b{display:block; color:#fff; font-weight:600}
  .pt-ic{flex:none; width:40px; height:40px; border-radius:10px; display:inline-flex; align-items:center; justify-content:center;
    color:var(--gold-light); background:rgba(232,211,174,.10); border:1px solid rgba(232,211,174,.20)}
  .side small{font-size:12px; color:#A9B6C9; position:relative; z-index:1}
  .main{display:flex; flex-direction:column; align-items:center; justify-content:center; padding:40px 24px 24px; gap:24px}
  .wrap{width:100%; max-width:440px}
  .main .lockup{display:none; margin-bottom:24px}
  .main .product{color:var(--muted)}
  .main .tile{border:1px solid var(--line)}
  .card{background:var(--card); border:1px solid var(--line); border-radius:16px; padding:32px; box-shadow:0 1px 3px rgba(15,27,45,.04), 0 16px 40px rgba(15,27,45,.06)}
  h1{margin:0; font-size:26px; line-height:1.25; font-weight:600; letter-spacing:-.02em}
  .intro{margin:8px 0 24px; color:var(--muted)}
  .field{margin-bottom:20px}
  .field-top{display:flex; justify-content:space-between; align-items:baseline; gap:12px; margin-bottom:8px}
  label{font-size:13px; font-weight:600}
  input[type=password],input[type=email],input[type=text]{width:100%; height:48px; padding:0 14px; font-size:16px; font-family:inherit; color:var(--text);
    border:1px solid var(--control); border-radius:10px; background:#fff; transition:border-color .15s, box-shadow .15s}
  input::placeholder{color:#667085; opacity:1}
  input:focus{outline:none; border-color:var(--gold); box-shadow:0 0 0 3px rgba(185,134,62,.28)}
  input[aria-invalid=true]{border-color:var(--danger)}
  input[aria-invalid=true]:focus{box-shadow:0 0 0 3px rgba(180,35,24,.18)}
  .pw-wrap{position:relative}
  .pw-wrap input{padding-right:52px}
  .pw-wrap input::-ms-reveal{display:none}
  .pw-eye{position:absolute; right:2px; top:2px; width:44px; height:44px; display:inline-flex; align-items:center; justify-content:center;
    border:0; background:none; color:var(--muted); border-radius:9px; cursor:pointer}
  .pw-eye:hover{color:var(--navy)}
  .pw-eye[aria-pressed=true]{color:#8A6216}
  .code{letter-spacing:.4em; font-size:20px!important; font-weight:600}
  .hint{margin:8px 0 0; font-size:12px; color:var(--muted)}
  .field-msg{margin:6px 0 0; font-size:13px; color:var(--danger)}
  .check{display:flex; align-items:center; gap:10px; min-height:44px; margin:-8px 0 8px; font-weight:500; font-size:14px; cursor:pointer}
  .check input{width:18px; height:18px; margin:0; accent-color:var(--navy)}
  .link{font:inherit; font-size:13px; font-weight:600; color:var(--navy); background:none; border:0; padding:0; cursor:pointer; text-decoration:underline;
    text-decoration-color:var(--gold); text-underline-offset:3px; position:relative}
  .link::after{content:''; position:absolute; inset:-13px -6px}
  .submit,.second{display:flex; align-items:center; justify-content:center; gap:10px; width:100%; min-height:48px; padding:0 16px; font-family:inherit; font-size:15px; font-weight:600;
    border-radius:10px; cursor:pointer; transition:background .15s}
  .submit{color:#fff; background:var(--navy); border:1px solid var(--navy)}
  .submit:hover{background:var(--navy-2)}
  .submit[aria-busy=true]{cursor:progress; background:var(--navy-2)}
  .second{margin-top:12px; color:var(--navy); background:#fff; border:1px solid var(--control)}
  .second:hover{background:var(--bg)}
  .submit:focus-visible,.second:focus-visible,.link:focus-visible,.pw-eye:focus-visible,.check input:focus-visible,a:focus-visible{outline:2px solid var(--gold); outline-offset:2px}
  .spin{display:none; width:18px; height:18px; border-radius:50%; border:2px solid rgba(255,255,255,.35); border-top-color:#fff; animation:spin .7s linear infinite}
  [aria-busy=true] .spin{display:block}
  @keyframes spin{to{transform:rotate(360deg)}}
  .note{display:flex; gap:10px; align-items:flex-start; margin:0 0 20px; padding:12px 14px; border-radius:10px; font-size:14px; border:1px solid}
  .note svg{flex:none; margin-top:2px}
  .note.error{color:var(--danger); background:var(--danger-bg); border-color:var(--danger-line)}
  .note.ok{color:var(--ok); background:var(--ok-bg); border-color:var(--ok-line)}
  .help{margin:0 0 20px; padding:14px 16px; border-radius:10px; background:var(--gold-tint); border:1px solid var(--gold-light); font-size:13px}
  .help b{display:block; margin-bottom:2px}
  .under{margin:16px 0 0; text-align:center; font-size:13px}
  .foot{width:100%; max-width:440px; font-size:12px; color:var(--muted); display:flex; flex-wrap:wrap; justify-content:center; align-items:center; gap:4px 20px; text-align:center}
  .foot a{color:var(--muted); display:inline-flex; align-items:center; min-height:44px; text-underline-offset:3px}
  .foot a:hover{color:var(--navy)}
  .secure{display:inline-flex; align-items:center; gap:6px; color:var(--ok); font-weight:600}
  .foot .copy{flex-basis:100%}
  [hidden]{display:none!important}
  @media (max-width:900px){
    .auth{grid-template-columns:minmax(0,1fr)}
    .side{display:none}
    .main{justify-content:flex-start; padding:40px 24px 24px}
    .main .lockup{display:flex}
  }
  @media (max-width:480px){ .main{padding:24px 16px} .card{padding:24px 20px} h1{font-size:24px} }
  @media (prefers-reduced-motion:reduce){ .spin{animation-duration:2s} *{transition:none!important} }
</style>
</head>
<body>
  <div class="auth">
    <aside class="side" aria-label="About ${esc(b.name)}">
      <div class="lockup"><span class="tile">${brandMark(b, 'mark')}</span>
        <div><div class="word">${esc(b.name)}</div><div class="product">BOSS – DST · Daily Service Tracker</div></div></div>
      <div class="pitch">
        <p class="lead">Every client request, tracked from the first call to done.</p>
        <ul>
          ${point('live', 'Live for the whole team', 'Work logged by a colleague shows up without a reload.')}
          ${point('record', 'Nothing goes missing', 'Each service has an owner, a due date and a history of every change.')}
          ${point('shield', 'Two-step sign-in', 'Turn it on from your profile to confirm each sign-in by email.')}
        </ul>
      </div>
      <small>For authorised ${esc(b.name)} team members.</small>
    </aside>
    <main class="main">
      <div class="wrap">
        <div class="lockup"><span class="tile">${brandMark(b, 'mark')}</span>
          <div><div class="word">${esc(b.name)}</div><div class="product">BOSS – DST · Daily Service Tracker</div></div></div>
        ${form}
      </div>
      <footer class="foot">
        <span class="secure" id="secure" hidden>${authIcon('lock', 14)}Encrypted connection</span>
        ${links.map(([l, u]) => `<a href="${esc(u)}">${l}</a>`).join('')}
        <span class="copy">© ${year} ${esc(b.name)}. Authorised access only.</span>
      </footer>
    </main>
  </div>
  <!-- The data BOSS kept in this browser to open quickly is wiped by Sign out (signOut in the page), and
       by another person signing in here. An expired session (7 days) no longer wipes it (09-12-2026):
       that made everybody download everything again once a week. -->
  <script>
    (function () {
      if (location.protocol === 'https:') document.getElementById('secure').hidden = false;
      document.querySelectorAll('.pw-eye').forEach(function (b) {
        b.addEventListener('click', function () {
          var i = document.getElementById(b.dataset.for), show = i.type === 'password';
          i.type = show ? 'text' : 'password';
          b.setAttribute('aria-pressed', String(show));
          b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        });
      });
      var fp = document.getElementById('forgot'), help = document.getElementById('forgot-help');
      if (fp) fp.addEventListener('click', function () {
        help.hidden = !help.hidden; fp.setAttribute('aria-expanded', String(!help.hidden));
      });
      var form = document.querySelector('form.card');
      function say(i, msg) {
        var m = document.getElementById(i.id + '-msg');
        if (!m) return;
        m.textContent = msg; m.hidden = !msg;
        if (msg) i.setAttribute('aria-invalid', 'true'); else i.removeAttribute('aria-invalid');
      }
      function wrong(i) {
        if (i.validity.valueMissing) return i.dataset.need || 'This is needed.';
        if (i.validity.typeMismatch) return 'That does not look like an email address. Check it and try again.';
        if (i.validity.tooShort) return 'Use at least ' + i.minLength + ' characters.';
        if (i.validity.patternMismatch) return 'The code is 6 digits.';
        if (i.id === 'confirm' && i.value !== document.getElementById('password').value) return 'The two passwords do not match.';
        return '';
      }
      form.noValidate = true;
      var fields = [].slice.call(form.querySelectorAll('input[required]'));
      fields.forEach(function (i) { i.addEventListener('input', function () { if (i.getAttribute('aria-invalid')) say(i, wrong(i)); }); });
      form.addEventListener('submit', function (e) {
        var b = e.submitter || form.querySelector('.submit');
        if (!b.formNoValidate) {
          var first = null;
          fields.forEach(function (i) { var w = wrong(i); say(i, w); if (w && !first) first = i; });
          if (first) { e.preventDefault(); first.focus(); return; }
        }
        if (b.getAttribute('aria-busy') === 'true') { e.preventDefault(); return; }
        b.setAttribute('aria-busy', 'true');
        var l = b.querySelector('.lbl'); if (l && b.dataset.busy) { l.dataset.was = l.textContent; l.textContent = b.dataset.busy; }
      });
      window.addEventListener('pageshow', function () {
        document.querySelectorAll('[aria-busy=true]').forEach(function (b) {
          b.removeAttribute('aria-busy'); var l = b.querySelector('.lbl'); if (l && l.dataset.was) l.textContent = l.dataset.was;
        });
      });
    })();
  </script>
</body>
</html>`;
}
function submitButton(label, busy) {
  return `<button type="submit" class="submit" data-busy="${esc(busy)}"><span class="spin" aria-hidden="true"></span><span class="lbl">${esc(label)}</span></button>`;
}

function loginPage({ error = null, info = null, next = '/', email = '' } = {}) {
  return authShell({ title: 'Sign in', form: `<form class="card" method="POST" action="/login">
      <input type="hidden" name="next" value="${esc(next)}">
      <h1>Welcome back</h1>
      <p class="intro">Sign in to your account.</p>
      ${authNote('error', error)}${authNote('ok', info)}
      <div class="field">
        <div class="field-top"><label for="email">Email</label></div>
        <input id="email" name="email" type="email" autocomplete="username" inputmode="email" autofocus required
               value="${esc(email)}" placeholder="name@example.com" aria-describedby="email-msg" data-need="Enter the email you sign in with.">
        <p class="field-msg" id="email-msg" role="alert" hidden></p>
      </div>
      ${passwordField({ id: 'password', label: 'Password', autocomplete: 'current-password', placeholder: 'Enter your password',
        extra: 'data-need="Enter your password."',
        aside: '<button type="button" class="link" id="forgot" aria-expanded="false" aria-controls="forgot-help">Forgot password?</button>' })}
      <div class="help" id="forgot-help" hidden><b>Ask your administrator for a reset link</b>
        They can send it from your Team Member profile in BOSS. It comes to your registered email, works once, and lasts 24 hours.</div>
      <label class="check"><input type="checkbox" name="remember" value="1" checked> Remember this device for 7 days</label>
      <input type="hidden" name="remember_asked" value="1">
      ${submitButton('Sign in', 'Signing in…')}
    </form>` });
}

app.get('/login', (req, res) => {
  if (isSignedIn(req)) return res.redirect(safeNext(req.query.next));
  const page = loginPage({ next: safeNext(req.query.next),
    info: req.query.done === 'reset' ? 'Your password is set. Sign in with it.' : null });
  res.type('html').set('Cache-Control', 'no-store').send(page);
});

/* ---------------------------------------------------------------------
   PASSWORDS — CHOSEN BY THE PERSON, NEVER READABLE BY ANYBODY

   Stored as a salted scrypt hash (hashPassword), which is what bcrypt is
   for and needs nothing compiled at install time. Nobody, admin included,
   can read one: an issued password is emailed once and must be replaced at
   the next sign-in; an admin who needs somebody back in sends a reset link.
   --------------------------------------------------------------------- */
function passwordFormPage({ title, intro, action, hidden = {}, error = null, withCurrent = false }) {
  const hiddenHtml = Object.entries(hidden).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return authShell({ title, form: `<form class="card" method="POST" action="${esc(action)}" autocomplete="off">
      ${hiddenHtml}
      <h1>${esc(title)}</h1>
      <p class="intro">${esc(intro)}</p>
      ${authNote('error', error)}
      ${withCurrent ? passwordField({ id: 'current', label: 'Current password', autocomplete: 'current-password' }) : ''}
      ${passwordField({ id: 'password', label: 'New password', autocomplete: 'new-password', extra: 'minlength="8" data-need="Choose a password."',
        hint: 'At least 8 characters, with capital and small letters, a number and a symbol.' })}
      ${passwordField({ id: 'confirm', label: 'Confirm new password', autocomplete: 'new-password', extra: 'minlength="8" data-need="Type the new password again."' })}
      ${submitButton('Set password', 'Saving…')}
    </form>` });
}
function checkNewPassword(body) {
  const p = String((body || {}).password || ''), c = String((body || {}).confirm || '');
  if (p !== c) return 'The two passwords do not match.';
  return passwordProblem(p);
}

// After signing in with an issued password: choose your own.
app.get('/set-password', (req, res) => {
  const u = signedInUser(req);
  if (!u) return res.redirect('/login');
  res.type('html').set('Cache-Control', 'no-store').send(passwordFormPage({ title: 'Choose your password',
    intro: 'You signed in with a password that was issued to you. Choose your own now — nobody else, admins included, will be able to see it.',
    action: '/set-password', hidden: { next: safeNext(req.query.next) } }));
});
app.post('/set-password', (req, res) => {
  const u = signedInUser(req);
  if (!u) return res.redirect('/login');
  const next = safeNext((req.body || {}).next);
  res.set('Cache-Control', 'no-store');
  const wrong = checkNewPassword(req.body);
  if (wrong) return res.status(400).type('html').send(passwordFormPage({ title: 'Choose your password', error: wrong,
    intro: 'You signed in with a password that was issued to you. Choose your own now.', action: '/set-password', hidden: { next } }));
  if (passwordMatches(String(req.body.password), u.password_hash))
    return res.status(400).type('html').send(passwordFormPage({ title: 'Choose your password', error: 'Choose a password different from the one you were issued.',
      intro: 'You signed in with a password that was issued to you. Choose your own now.', action: '/set-password', hidden: { next } }));
  setOwnPassword.run(hashPassword(String(req.body.password)), u.id);
  /* First sign-in (26-12-2026): the page opens the Employee Onboarding form (public/hr-policy.js hrOnbCheck). */
  const hashAt = next.indexOf('#'), base = hashAt >= 0 ? next.slice(0, hashAt) : next, hash = hashAt >= 0 ? next.slice(hashAt) : '';
  res.redirect(base + (base.indexOf('?') >= 0 ? '&' : '?') + 'onboard=1' + hash);
});

// From the profile: change it, knowing the current one.
app.post('/api/me/password', checkApiKey, (req, res) => {
  const u = signedInUser(req);
  res.set('Cache-Control', 'no-store');
  if (!u) return res.status(401).json({ ok: false, message: 'Sign in again first.' });
  const ip = req.ip || 'unknown';
  if (tooManyAttempts(ip)) return res.status(429).json({ ok: false, message: 'Too many attempts. Wait a few minutes and try again.' });
  const body = req.body || {};
  if (!u.must_change && !passwordMatches(String(body.current || ''), u.password_hash)) {
    noteFailure(ip);
    return res.status(400).json({ ok: false, message: 'Your current password is not right.' });
  }
  const wrong = checkNewPassword(body);
  if (wrong) return res.status(400).json({ ok: false, message: wrong });
  if (passwordMatches(String(body.password), u.password_hash)) return res.status(400).json({ ok: false, message: 'The new password is the same as the current one.' });
  setOwnPassword.run(hashPassword(String(body.password)), u.id);
  attempts.delete(ip);
  res.json({ ok: true, account: accountJson(findUserById.get(u.id)) });
});

// An admin sends somebody a link to choose a new password. Only the link's
// hash is kept, it works once, and it stops working after a day.
app.post('/api/users/:memberId/reset', checkApiKey, requireApiAdmin, (req, res) => {
  const user = findUserByMember.get(String(req.params.memberId || ''));
  res.set('Cache-Control', 'no-store');
  if (!user) return res.status(404).json({ ok: false, message: 'That team member has no sign-in account yet.' });
  if (user.active === 0) return res.status(409).json({ ok: false, message: 'That account is deactivated.' });
  const token = crypto.randomBytes(32).toString('base64url');
  const link = originOf(req) + '/reset-password?token=' + encodeURIComponent(token);
  const firm = branding().name;
  sendMail({
    to: user.email, channel: 'internal',
    subject: 'Set a new password for ' + firm,
    body: 'Hello,\n\nAn administrator has asked for you to set a new password for your ' + firm + ' account (' + user.email + ').\n\n'
      + 'Choose it here — the link works once, within 24 hours:\n\n    ' + link
      + '\n\nUntil you do, the password you have now still works. If you did not expect this, tell an administrator.',
  }, null, (status, json) => {
    if (!(status === 200 && json && json.ok))
      return res.status(503).json({ ok: false, message: 'The link could not be emailed (' + ((json && json.message) || 'the mail server refused it')
        + '). Check the email connector, or issue a temporary password instead.' });
    setResetToken.run(resetHash(token), Date.now() + RESET_TTL_MS, user.id);
    res.json({ ok: true, emailed: user.email, account: accountJson(findUserById.get(user.id)) });
  });
});

function resetUserFor(token) {
  if (!token) return null;
  const u = findUserByReset.get(resetHash(token));
  return u && u.reset_expires > Date.now() && u.active !== 0 ? u : null;
}
app.get('/reset-password', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = String(req.query.token || '');
  if (!resetUserFor(token)) return res.status(410).type('html').send(loginPage({ error: 'That reset link has expired or has already been used. Ask an administrator for a new one.' }));
  res.type('html').send(passwordFormPage({ title: 'Choose a new password', action: '/reset-password', hidden: { token },
    intro: 'Choose the password you will sign in with. Nobody else, admins included, will be able to see it.' }));
});
app.post('/reset-password', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = String((req.body || {}).token || '');
  const u = resetUserFor(token);
  if (!u) return res.status(410).type('html').send(loginPage({ error: 'That reset link has expired or has already been used. Ask an administrator for a new one.' }));
  const wrong = checkNewPassword(req.body);
  if (wrong) return res.status(400).type('html').send(passwordFormPage({ title: 'Choose a new password', action: '/reset-password', hidden: { token }, error: wrong,
    intro: 'Choose the password you will sign in with.' }));
  setOwnPassword.run(hashPassword(String(req.body.password)), u.id);
  res.redirect('/login?done=reset');
});

app.post('/login', (req, res) => {
  const next = safeNext((req.body || {}).next);
  const ip = req.ip || 'unknown';
  res.set('Cache-Control', 'no-store');

  if (tooManyAttempts(ip)) {
    return res.status(429).type('html')
      .send(loginPage({ error: 'Too many attempts. Wait a few minutes and try again.', next,
                       email: String((req.body || {}).email || '').trim() }));
  }
  const email = String((req.body || {}).email || '').trim();
  const password = String((req.body || {}).password || '');
  // Only the page that offers the choice can turn it down; any other caller gets the session it always got.
  const remember = !(req.body || {}).remember_asked || !!(req.body || {}).remember;
  const user = findUserByEmail.get(email);
  // A member who has been deactivated in the CRM cannot sign in. Same message
  // as a wrong password, so the page still says nothing about who exists.
  if (user && user.active === 0) {
    noteFailure(ip);
    return res.status(401).type('html')
      .send(loginPage({ error: 'That email and password do not match.', next, email }));
  }
  // One message for both cases, so this cannot be used to discover which emails exist.
  if (!user || !passwordMatches(password, user.password_hash)) {
    noteFailure(ip);
    return res.status(401).type('html')
      .send(loginPage({ error: 'That email and password do not match.', next, email }));
  }
  attempts.delete(ip);
  if (user.two_factor) {
    // The password was right; the session waits for the emailed code.
    const ch = newOtpChallenge(user, 'login', next);
    ch.remember = remember;
    return sendOtp(ch, (err) => {
      if (err) {
        otpChallenges.delete(ch.id);
        return res.status(503).type('html').send(loginPage({ next, email,
          error: 'Your account uses two-step sign-in, but the code could not be emailed (' + err
            + '). Ask an administrator to check the email connector.' }));
      }
      res.cookie(OTP_COOKIE, ch.id, { httpOnly: true, sameSite: 'lax', path: '/login',
        secure: req.secure || req.get('x-forwarded-proto') === 'https', maxAge: OTP_TTL_MS * 2 });
      res.redirect('/login/otp');
    });
  }
  completeSignIn(req, res, user, next, remember);
});

/* `remember` false: the cookie has no lifetime of its own, so the browser
   drops it when it closes. Otherwise the session is kept for the usual 7 days. */
function completeSignIn(req, res, user, next, remember = true) {
  // They have used the password they were sent, so the copy an admin could
  // read is deleted. Anyone who needs to give them one again issues a new one.
  noteUserLogin.run(user.id);
  noteLoginAlert(req, user);
  res.cookie(COOKIE, issueToken(user.id), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || req.get('x-forwarded-proto') === 'https',
    ...(remember ? { maxAge: SESSION_MAX_AGE_MS } : {}),
    path: '/',
  });
  // A password somebody else issued is replaced before anything else.
  const fresh = findUserById.get(user.id);
  if (fresh && fresh.must_change) return res.redirect('/set-password?next=' + encodeURIComponent(next));
  res.redirect(next);
}

/* ---------------------------------------------------------------------
   TWO-STEP SIGN-IN

   An account with two_factor on is not signed in by its password alone:
   a six-digit code is emailed to the account's own address and the
   session is issued only once it is typed. The code is random
   (crypto.randomInt), kept only as a keyed hash, good for five minutes
   and for five wrong tries, and can be sent again up to three times, no
   sooner than thirty seconds apart. Challenges live in memory: a restart
   in the middle of one simply means signing in again.

   Turning it on, and off, takes a code too, so a session left open on
   somebody's desk cannot quietly switch it off, and nobody can turn it
   on with an address that never receives mail and lock themselves out.
   If the mailbox is lost, an administrator on the server runs
     npm run user -- 2fa someone@company.com off
   --------------------------------------------------------------------- */
const OTP_COOKIE = 'finowise_otp';
const OTP_TTL_MS = 5 * 60 * 1000, OTP_MAX_TRIES = 5, OTP_RESEND_GAP_MS = 30 * 1000, OTP_MAX_RESENDS = 3;
const otpChallenges = new Map();
function otpHash(id, code) { return sign('otp.' + id + '.' + code); }
function newOtpChallenge(user, purpose, next) {
  for (const [k, c] of otpChallenges) if (c.expires < Date.now() - OTP_TTL_MS) otpChallenges.delete(k);
  // One pending challenge per account and purpose: a new one replaces the old.
  for (const [k, c] of otpChallenges) if (c.userId === user.id && c.purpose === purpose) otpChallenges.delete(k);
  const ch = { id: crypto.randomBytes(24).toString('hex'), userId: user.id, email: user.email, purpose,
    next: next || '/', tries: 0, resends: 0, sentAt: 0, expires: 0, hash: '' };
  otpChallenges.set(ch.id, ch);
  return ch;
}
function maskEmail(email) {
  const [name, domain] = String(email || '').split('@');
  if (!domain) return email;
  return name.slice(0, 2) + '*'.repeat(Math.max(1, name.length - 2)) + '@' + domain;
}
function sendOtp(ch, cb) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  ch.hash = otpHash(ch.id, code);
  ch.sentAt = Date.now();
  ch.expires = Date.now() + OTP_TTL_MS;
  ch.tries = 0;
  const what = ch.purpose === 'login' ? 'sign in to'
    : ch.purpose === 'enable' ? 'turn on two-step sign-in for' : 'turn off two-step sign-in for';
  const firm = branding().name;
  sendMail({
    to: ch.email, channel: 'internal',
    subject: code + ' is your ' + firm + ' verification code',
    body: 'Your verification code to ' + what + ' your ' + firm + ' account is:\n\n    ' + code
      + '\n\nIt expires in 5 minutes. Nobody from the firm will ever ask you for it.\n\n'
      + 'If you did not just try to do this, someone may know your password: change it, and tell an administrator.',
  }, null, (status, json) => {
    if (status === 200 && json && json.ok) return cb(null);
    cb((json && json.message) || 'the mail server refused it');
  });
}
// null when the code is right; otherwise why not. A wrong try is counted.
function checkOtp(ch, code) {
  if (!ch || ch.expires < Date.now()) return 'expired';
  if (ch.tries >= OTP_MAX_TRIES) return 'locked';
  const given = Buffer.from(otpHash(ch.id, String(code || '').replace(/\s/g, '')));
  const want = Buffer.from(ch.hash);
  if (given.length === want.length && crypto.timingSafeEqual(given, want)) return null;
  ch.tries++;
  return ch.tries >= OTP_MAX_TRIES ? 'locked' : 'wrong';
}
function resendProblem(ch) {
  if (ch.resends >= OTP_MAX_RESENDS) return 'The code has been sent ' + (OTP_MAX_RESENDS + 1) + ' times already. Start again.';
  const wait = Math.ceil((ch.sentAt + OTP_RESEND_GAP_MS - Date.now()) / 1000);
  if (wait > 0) return 'Wait ' + wait + ' more second' + (wait === 1 ? '' : 's') + ' before asking for another code.';
  return null;
}

/* A sign-in is told to the person it belongs to, inside BOSS, when they
   have asked for desktop notifications: every tab they have open hears
   it, and a sign-in they did not make is something they find out about
   at once rather than never. */
function noteLoginAlert(req, user) {
  if (!user || !user.member_id) return;
  try {
    const team = JSON.parse(store.team || '[]');
    const member = Array.isArray(team) ? team.find((t) => t && t.id === user.member_id) : null;
    if (!member || !member.desktopNotifEnabled) return;
    const list = JSON.parse(store.notifications || '[]');
    if (!Array.isArray(list)) return;
    const ua = String(req.get('user-agent') || '');
    const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox'
      : /Safari\//.test(ua) ? 'Safari' : 'a browser';
    const now = new Date();
    list.push({ id: 'NTF-' + crypto.randomBytes(6).toString('hex'), at: now.toISOString(), userId: member.id,
      title: 'New sign-in to your account',
      body: 'Signed in from ' + browser + ' (' + (req.ip || 'unknown address') + ') at '
        + now.toISOString().slice(0, 16).replace('T', ' ') + ' UTC. If this was not you, change your password now.',
      view: 'profile', arg: '', kind: 'login-alert', by: member.id });
    store.notifications = JSON.stringify(list);
    writeToDisk();
    publishChange(['notifications'], 'server');
  } catch (e) { /* an alert that cannot be written must not stop the sign-in */ }
}

function otpPage({ ch, error = null, info = null }) {
  return authShell({ title: 'Enter your code', form: `<form class="card" method="POST" action="/login/otp">
      <h1>Enter your sign-in code</h1>
      <p class="intro">We emailed a 6-digit code to <b>${esc(maskEmail(ch.email))}</b>. It expires in 5 minutes.</p>
      ${authNote('error', error)}${authNote('ok', info)}
      <div class="field">
        <div class="field-top"><label for="code">Code</label></div>
        <input id="code" class="code" name="code" type="password" inputmode="numeric" autocomplete="one-time-code"
               maxlength="6" pattern="[0-9]{6}" autofocus required placeholder="123456" aria-describedby="code-msg" data-need="Enter the 6-digit code.">
        <p class="field-msg" id="code-msg" role="alert" hidden></p>
      </div>
      ${submitButton('Verify and sign in', 'Checking…')}
      <button type="submit" class="second" formaction="/login/otp/resend" formnovalidate>Send a new code</button>
      <p class="under"><a class="link" href="/login">Use a different account</a></p>
    </form>` });
}
function otpChallengeOf(req) {
  const ch = otpChallenges.get(readCookie(req, OTP_COOKIE) || '');
  return ch && ch.purpose === 'login' ? ch : null;
}
function otpRestart(res, why) {
  res.clearCookie(OTP_COOKIE, { path: '/login' });
  return res.status(401).type('html').send(loginPage({ error: why }));
}
app.get('/login/otp', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ch = otpChallengeOf(req);
  if (!ch || ch.expires < Date.now()) return otpRestart(res, 'That sign-in has expired. Sign in again to get a new code.');
  res.type('html').send(otpPage({ ch }));
});
app.post('/login/otp', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ip = req.ip || 'unknown';
  const ch = otpChallengeOf(req);
  if (!ch) return otpRestart(res, 'That sign-in has expired. Sign in again to get a new code.');
  const why = checkOtp(ch, (req.body || {}).code);
  if (why === 'expired') { otpChallenges.delete(ch.id); return otpRestart(res, 'That code has expired. Sign in again to get a new one.'); }
  if (why === 'locked') { otpChallenges.delete(ch.id); noteFailure(ip); return otpRestart(res, 'Too many wrong codes. Sign in again to get a new one.'); }
  if (why) {
    noteFailure(ip);
    return res.status(401).type('html').send(otpPage({ ch,
      error: 'That code is not right. ' + (OTP_MAX_TRIES - ch.tries) + ' tr' + (OTP_MAX_TRIES - ch.tries === 1 ? 'y' : 'ies') + ' left.' }));
  }
  otpChallenges.delete(ch.id);
  const user = findUserById.get(ch.userId);
  if (!user || user.active === 0) return otpRestart(res, 'That email and password do not match.');
  res.clearCookie(OTP_COOKIE, { path: '/login' });
  completeSignIn(req, res, user, ch.next, ch.remember !== false);
});
app.post('/login/otp/resend', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ch = otpChallengeOf(req);
  if (!ch) return otpRestart(res, 'That sign-in has expired. Sign in again to get a new code.');
  const wait = resendProblem(ch);
  if (wait) return res.status(429).type('html').send(otpPage({ ch, error: wait }));
  ch.resends++;
  sendOtp(ch, (err) => {
    if (err) return res.status(503).type('html').send(otpPage({ ch, error: 'The new code could not be emailed: ' + err }));
    res.type('html').send(otpPage({ ch, info: 'A new code is on its way. Only the newest code works.' }));
  });
});

app.post('/logout', (req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.redirect('/login'); });
app.get('/logout',  (req, res) => { res.clearCookie(COOKIE, { path: '/' }); res.redirect('/login'); });

// Everything below this line needs a session. /api/health stays open so the
// deploy script can tell a release apart from a broken one without a password.
//
// (the users routes sit after this gate, so they are signed in by the time
// they are reached, and the admin check below is the only extra condition)
// A client with a form link has no account and should not need one. The page
// itself, and the three endpoints it uses, are open; every one of them checks
// the token and serves nothing beyond what that token names. /config.js is
// open too, and simply hands out nothing when nobody is signed in.
const PUBLIC_DIR = path.join(__dirname, 'public');
function isPublicCodeFile(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  // …and the typeface and the firm's mark, which the sign-in page itself is drawn with.
  if (!(/\.(js|css)$/.test(req.path) || /^\/(fonts\/[\w-]+\.woff2|brand\/[\w-]+\.svg)$/.test(req.path)) || req.path.startsWith('/api/')) return false;
  const file = path.resolve(PUBLIC_DIR, '.' + decodeURIComponent(req.path));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return false;
  try { return fs.statSync(file).isFile(); } catch (e) { return false; }
}
function isClientLinkRequest(req) {
  if (req.path.startsWith('/api/public/')) return true;
  if (req.path === '/config.js') return true;
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return false;
  const token = req.query.doc || req.query.support;
  return !!(token && publicScope(String(token)));
}
/* WHAT IS LIVE, readable without signing in: one line written by the
   server's auto-deployer (deploy/boss-finowise/autodeploy.sh) — "LIVE
   <commit>", or "ROLLED BACK to <commit> — <commit> failed". It names a
   commit and nothing else, so whoever pushed a deploy can see whether it
   took. Read before the sign-in gate on purpose. */
const DEPLOY_STATUS_FILE = process.env.CRM_DEPLOY_STATUS
  || path.join(path.dirname(path.dirname(path.resolve(DB_FILE))), 'deploy-status.txt');
app.get('/deploy-status.txt', (req, res) => {
  res.type('text/plain').set('Cache-Control', 'no-store');
  fs.readFile(DEPLOY_STATUS_FILE, 'utf8', (err, txt) => {
    if (err) return res.send('no auto-deploy has run on this server yet\n');
    res.send(String(txt).split('\n')[0].slice(0, 300) + '\n');
  });
});

/* SIGNED IN WITH A PASSWORD SOMEBODY ELSE ISSUED: choose your own first.
   Only the page that does that, signing out, and the code files are open
   until then; any other page goes there, and the data says why it refuses. */
const MUST_CHANGE_OPEN = new Set(['/set-password', '/logout', '/api/health', '/api/me/password', '/config.js', '/sw.js', '/deploy-status.txt']);
app.use((req, res, next) => {
  const u = signedInUser(req);
  if (!u || !u.must_change || MUST_CHANGE_OPEN.has(req.path) || isPublicCodeFile(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Choose your own password first.', mustChangePassword: true });
  res.redirect('/set-password?next=' + encodeURIComponent(req.originalUrl));
});
app.use((req, res, next) => {
  if (isSignedIn(req) || req.path === '/api/health' || req.path === '/api/load-stats') return next();
  // A reset link is for somebody who cannot sign in.
  if (req.path === '/reset-password') return next();
  // The service worker script carries no data; a browser fetches it without
  // being asked to sign in again, and it is what shows a push.
  if (req.path === '/sw.js') return next();
  // The app's own code — multi-asset.js, client-merge.js, the review report's
  // script and stylesheet, the PDF and zip readers — is code, not data. A
  // client opening the form link they were sent is not signed in, and when
  // these answered with the sign-in page instead, the page that needs them
  // stopped dead ("maLoadRows is not defined"). Scripts and stylesheets only,
  // and only files that are really in public/.
  if (isPublicCodeFile(req)) return next();
  if (isClientLinkRequest(req)) return next();
  // Option C+ loopback callbacks from RIYA carry X-RIYA-Boss-Assertion and are HMAC-verified inside boss-riya-bridge.js.
  if (req.path.startsWith('/api/internal/ria/') && req.headers['x-riya-boss-assertion']) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'not signed in' });
  res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
});

// Minimal shared-secret gate. Real per-user authentication is a separate, larger
// project (see README.md) — this only stops the API being wide open to anyone
// who finds the URL.
function checkApiKey(req, res, next) {
  if (!API_KEY) return next(); // no key configured — open access, fine for local/dev use only, see README
  const provided = req.get('X-API-Key');
  if (provided !== API_KEY) return res.status(401).json({ error: 'Invalid or missing X-API-Key header' });
  next();
}

/* SOP GUIDES — READ-ONLY VISUAL PDFs (27-11-2026)

   RIA AI answers an SOP question with its steps (sop-registry.json) and,
   where the deck's PDF is on the server, a "View Visual SOP Guide
   (Read-Only)" button. The PDF is drawn page by page onto a canvas in the
   page (pdf.js) — no browser PDF toolbar, no download or print button.

   The bytes are only ever served here, to a signed-in user (the gate above
   refuses /api/ without a session) with the API key, and only for a file
   the registry names: inline, never cached, never sniffed. They are read
   from CRM_SOP_DIR, else <data dir>/sops-pdf (beside data.json, outside
   git — deploys never touch it), else the repo's sops-pdf/. An admin adds
   or replaces a registered guide's PDF from RIA AI (PUT, ≤ 20 MB, must
   start %PDF-), into the data folder: decks that show client data never
   need to go into git. */
const SOP_REGISTRY_FILE = path.join(__dirname, 'sop-registry.json');
const SOP_DIRS = [process.env.CRM_SOP_DIR || path.join(path.dirname(DB_FILE), 'sops-pdf'), path.join(__dirname, 'sops-pdf')];
const SOP_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()&+-]{0,150}\.pdf$/;
function sopRegistry() {
  try { const r = JSON.parse(fs.readFileSync(SOP_REGISTRY_FILE, 'utf8')); return Array.isArray(r.sops) ? r : { sops: [] }; }
  catch (e) { return { sops: [] }; }
}
function sopPdfPath(file) {
  if (!SOP_FILE_RE.test(file) || file.indexOf('..') >= 0) return null;
  for (const d of SOP_DIRS) {
    const base = path.resolve(d), p = path.resolve(base, file);
    if (p.startsWith(base + path.sep) && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}
const sopRegistered = file => sopRegistry().sops.some(s => s && s.pdfFile === file);
app.get('/api/sops/registry', checkApiKey, (req, res) => {
  const reg = sopRegistry();
  res.set('Cache-Control', 'no-store').json({ sops: reg.sops.map(s => ({
    id: s.id, title: s.title, category: s.category, docNo: s.docNo || '', date: s.date || '', owner: s.owner || '',
    keywords: s.keywords || [], aliases: s.aliases || [], sopIds: s.sopIds || [], steps: s.steps || [],
    requires: s.requires || [], excludes: s.excludes || [],
    pages: s.slides ? Math.max(0, s.slides - (s.withholdSlides || []).length) : null,
    pdfFile: s.pdfFile || '', available: !!(s.pdfFile && sopPdfPath(s.pdfFile)) })) });
});
app.get('/api/sops/pdf/:file', checkApiKey, (req, res) => {
  const file = String(req.params.file || '');
  if (!SOP_FILE_RE.test(file) || !sopRegistered(file)) return res.status(404).json({ error: 'not a registered SOP guide' });
  const p = sopPdfPath(file);
  if (!p) return res.status(404).json({ error: 'this SOP guide has no PDF yet' });
  const asDl = req.query.download === '1' || req.query.download === 'true';
  const dlName = file.replace(/[^A-Za-z0-9._-]+/g, '_');
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `${asDl ? 'attachment' : 'inline'}; filename="${dlName}"`, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store, private, max-age=0', 'Pragma': 'no-cache', 'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  fs.createReadStream(p).on('error', () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); }).pipe(res);
});
/* Branded on-demand SOP PDF generated strictly from authorized sop-registry.json
   when no original uploaded PDF exists on disk. Never invents rules/steps. */
app.get('/api/sops/pdf-generated/:id.pdf', checkApiKey, (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || id.length > 160 || /[^A-Za-z0-9._-]/.test(id)) return res.status(400).json({ error: 'invalid SOP id' });
  const sop = sopRegistry().sops.find(s => s && String(s.id) === id);
  if (!sop) return res.status(404).json({ error: 'SOP not found in registry' });
  // Prefer the official uploaded PDF if it exists on disk
  const asDl = req.query.download === '1' || req.query.download === 'true';
  const officialPath = sop.pdfFile ? sopPdfPath(sop.pdfFile) : null;
  if (officialPath) {
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `${asDl ? 'attachment' : 'inline'}; filename="${id}.pdf"`,
      'X-SOP-PDF-Source': 'official-uploaded', 'X-SOP-Approval-Status': 'official_pdf',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store, private, max-age=0',
      'X-Frame-Options': 'SAMEORIGIN', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    return fs.createReadStream(officialPath).on('error', () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); }).pipe(res);
  }
  try {
    const { buildSopPdf } = require('./sop-pdf-generator');
    const { buffer, approval } = buildSopPdf(sop);
    const safeName = String(sop.docNo || sop.id || 'sop').replace(/[^A-Za-z0-9._-]+/g, '_') + '.pdf';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${asDl ? 'attachment' : 'inline'}; filename="${safeName}"`,
      'Content-Length': String(buffer.length),
      'X-SOP-PDF-Source': 'generated-from-registry',
      'X-SOP-Approval-Status': approval.status,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store, private, max-age=0',
      'Pragma': 'no-cache',
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    }).send(buffer);
  } catch (e) {
    console.error('SOP PDF generate failed:', e);
    res.status(500).json({ error: 'Could not generate SOP PDF.' });
  }
});
app.put('/api/sops/pdf/:file', checkApiKey, express.raw({ type: 'application/pdf', limit: '20mb' }), (req, res) => {
  const user = signedInUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can add an SOP guide.' });
  const file = String(req.params.file || '');
  if (!SOP_FILE_RE.test(file) || !sopRegistered(file)) return res.status(404).json({ error: 'not a registered SOP guide' });
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.slice(0, 5).toString('latin1') !== '%PDF-') return res.status(400).json({ error: 'That is not a PDF.' });
  try {
    const dir = path.resolve(SOP_DIRS[0]);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, '.' + file + '.' + process.pid + '.tmp');
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, path.join(dir, file));
    res.json({ ok: true, file, bytes: buf.length });
  } catch (e) { res.status(500).json({ error: 'The SOP guide could not be saved.' }); }
});

/* TRENDLYNE STOCK SCORES FOR RIA AI (30-11-2026)

   RIA AI rates the stocks of an uploaded demat statement from the firm's
   Trendlyne screener export: an administrator uploads it in Setup →
   Trendlyne Stock Scores; the page reads the sheet (xlsx / csv) and sends
   its rows here, normalised (ISIN, NSE code, name, sector, industry,
   Durability / Valuation / Momentum scores, RoE, RoA, P/E, P/B, Piotroski,
   debt / equity, margin, status). It is kept beside data.json (outside git;
   deploys never touch it) and served to any signed-in user — stock data
   only, nothing about a client. Nothing here calls Trendlyne. */
const TL_FILE = path.join(path.dirname(DB_FILE), 'trendlyne-sheet.json');
const TL_NUM = ['durability', 'valuation', 'momentum', 'roe', 'roa', 'pe', 'pb', 'piotroski', 'de', 'opm', 'price', 'mcap',
  'roce', 'divYield', 'promoter', 'promoterChg', 'fii', 'fiiChg', 'dii', 'diiChg', 'pledge', 'revGrowth', 'patGrowth'];
const TL_TXT = ['isin', 'nse', 'bse', 'name', 'sector', 'industry', 'status'];
app.get('/api/ria/trendlyne', checkApiKey, (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  let j = null;
  try { j = JSON.parse(fs.readFileSync(TL_FILE, 'utf8')); } catch (e) { j = null; }
  res.set('Cache-Control', 'no-store').json(j && Array.isArray(j.rows) ? j : { rows: [], meta: null });
});
app.put('/api/ria/trendlyne', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can replace the Trendlyne sheet.' });
  const b = req.body || {};
  if (!Array.isArray(b.rows) || b.rows.length > 20000) return res.status(400).json({ error: 'rows: a list of up to 20,000 stocks' });
  const rows = [];
  for (const r of b.rows) {
    if (!r || typeof r !== 'object') continue;
    const o = {};
    TL_TXT.forEach(k => { if (r[k] != null && r[k] !== '') o[k] = String(r[k]).slice(0, k === 'name' ? 160 : 80); });
    TL_NUM.forEach(k => { const v = Number(r[k]); if (r[k] !== null && r[k] !== '' && isFinite(v)) o[k] = v; });
    if (o.isin) o.isin = o.isin.toUpperCase();
    if (o.isin && !/^IN[A-Z0-9]{10}$/.test(o.isin)) delete o.isin;
    if (o.isin || o.nse || o.name) rows.push(o);
  }
  const meta = rows.length ? { file: String(b.file || 'Trendlyne export').slice(0, 160), asOf: String(b.asOf || '').slice(0, 10), uploadedAt: new Date().toISOString(),
    uploadedBy: user.name || user.email || '', rows: rows.length, columns: TL_NUM.filter(k => rows.some(r => r[k] != null)) } : null;
  try {
    fs.mkdirSync(path.dirname(TL_FILE), { recursive: true });
    const tmp = TL_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ meta, rows }));
    fs.renameSync(tmp, TL_FILE);
  } catch (e) { return res.status(500).json({ error: 'The Trendlyne sheet could not be saved.' }); }
  res.json({ ok: true, meta });
});

/* THE FIRM'S MARKET VALUATION & MACRO WORKBOOK (03-12-2026)

   Setup → Market Valuation & Macro Data: an administrator uploads the firm's
   workbook (Then & Now snapshots, the Market Valuation Monitor series, its
   up-probability curve and valuation bands, gold relative valuation, the
   index earnings matrix, US 10Y yield regimes). The page reads the .xlsx and
   sends it here as JSON; it is kept beside data.json (outside git; deploys
   never touch it) and given to RIA AI's engine for market-valuation answers.
   Market data only — nothing about a client. */
const MACRO_FILE = path.join(path.dirname(DB_FILE), 'macro-sheet.json');
function macroRead() { try { const j = JSON.parse(fs.readFileSync(MACRO_FILE, 'utf8')); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } }
const macroNum = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(String(v).replace(/[,%\s]/g, '').replace(/−/g, '-')); return isFinite(n) ? n : null; };
const macroDate = (v) => { const t = String(v || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(t) && !isNaN(Date.parse(t)) ? t : null; };
const macroTxt = (v, n) => (v === null || v === undefined ? '' : String(v)).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n || 120);
function macroSeries(rows, max) {
  return (Array.isArray(rows) ? rows : []).slice(0, max).map(r => Array.isArray(r) ? [macroDate(r[0]), macroNum(r[1])] : null)
    .filter(r => r && r[0] && r[1] !== null).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
function macroClean(b) {
  const out = {
    thenNow: (Array.isArray(b.thenNow) ? b.thenNow : []).slice(0, 40).map(r => r && typeof r === 'object' ? {
      metric: macroTxt(r.metric, 80), thenDate: macroDate(r.thenDate), then: macroNum(r.then), nowDate: macroDate(r.nowDate), now: macroNum(r.now),
      better: macroTxt(r.better, 12), tol: macroNum(r.tol) } : null).filter(r => r && r.metric),
    mvm: macroSeries(b.mvm, 20000),
    mvmProb: (Array.isArray(b.mvmProb) ? b.mvmProb : []).slice(0, 500).map(r => Array.isArray(r) ? [macroNum(r[0]), macroNum(r[1])] : null)
      .filter(r => r && r[0] !== null && r[1] !== null && r[1] >= 0 && r[1] <= 100).sort((a, b) => a[0] - b[0]),
    mvmBands: (Array.isArray(b.mvmBands) ? b.mvmBands : []).slice(0, 10).map(r => r && typeof r === 'object' ? { state: macroTxt(r.state, 40), from: macroNum(r.from), to: macroNum(r.to) } : null)
      .filter(r => r && r.state && (r.from !== null || r.to !== null)),
    gold: macroSeries(b.gold, 20000),
    earnings: (Array.isArray(b.earnings) ? b.earnings : []).slice(0, 100).map(r => r && typeof r === 'object' ? {
      index: macroTxt(r.index, 60), horizon: macroTxt(r.horizon, 30), period: macroTxt(r.period, 60), revenue: macroNum(r.revenue), op: macroNum(r.op), pat: macroNum(r.pat) } : null)
      .filter(r => r && r.index && r.horizon),
    regimes: (Array.isArray(b.regimes) ? b.regimes : []).slice(0, 20).map(r => r && typeof r === 'object' ? {
      from: macroDate(r.from), to: macroDate(r.to), label: macroTxt(r.label, 40), spx: macroNum(r.spx), nifty500: macroNum(r.nifty500) } : null)
      .filter(r => r && r.from && r.to && r.to > r.from),
  };
  return out;
}
app.get('/api/ria/macro', checkApiKey, (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  res.set('Cache-Control', 'no-store').json(macroRead() || { meta: null });
});
app.put('/api/ria/macro', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can replace the market valuation & macro workbook.' });
  const b = req.body || {};
  const sheet = macroClean(b);
  const counts = { thenNow: sheet.thenNow.length, mvm: sheet.mvm.length, mvmProb: sheet.mvmProb.length, mvmBands: sheet.mvmBands.length,
    gold: sheet.gold.length, earnings: sheet.earnings.length, regimes: sheet.regimes.length };
  if (!Object.values(counts).some(Boolean)) return res.status(400).json({ error: 'Nothing usable in the workbook: no sheet had rows in the expected columns.' });
  sheet.meta = { file: macroTxt(b.file || 'macro workbook', 160), source: macroTxt(b.source, 120), asOf: macroDate(b.asOf), uploadedAt: new Date().toISOString(),
    uploadedBy: user.name || user.email || '', counts };
  try {
    fs.mkdirSync(path.dirname(MACRO_FILE), { recursive: true });
    const tmp = MACRO_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(sheet));
    fs.renameSync(tmp, MACRO_FILE);
  } catch (e) { return res.status(500).json({ error: 'The workbook could not be saved.' }); }
  res.json({ ok: true, meta: sheet.meta });
});

/* THE FIRM'S VALUE MATRIX WORKBOOK (04-12-2026)

   Setup → Value Matrix Data: an administrator uploads, once a month, the
   scheme-level data a client's Value Matrix review is built from — each
   scheme's asset split, market-cap split, sector and theme weights, net
   equity, quartiles, framework score and trailing / calendar-year returns,
   with the firm's valuation framework (equity % and market-cap mix per risk
   profile, sector / theme stance). Kept beside data.json (outside git;
   deploys never touch it). Fund data only — nothing about a client: the
   client's holdings stay in BOSS and are matched to it in the browser. */
const VM_FILE = path.join(path.dirname(DB_FILE), 'value-matrix.json');
function vmRead() { try { const j = JSON.parse(fs.readFileSync(VM_FILE, 'utf8')); return j && typeof j === 'object' ? j : null; } catch (e) { return null; } }
const vmIsin = (v) => { const t = String(v || '').trim().toUpperCase(); return /^IN[A-Z0-9]{10}$/.test(t) ? t : ''; };
const vmQ = (v) => { const m = String(v || '').trim().toUpperCase().match(/^Q?([1-4])$/); return m ? 'Q' + m[1] : ''; };
function vmMap(o) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  Object.keys(o).slice(0, 40).forEach(k => { const key = macroTxt(k, 40), n = macroNum(o[k]); if (key && n !== null) out[key] = n; });
  return out;
}
function vmClean(b) {
  const pct = (v) => { const n = macroNum(v); return n === null ? null : Math.max(-100, Math.min(200, n)); };
  return {
    schemes: (Array.isArray(b.schemes) ? b.schemes : []).slice(0, 5000).map(r => r && typeof r === 'object' ? {
      name: macroTxt(r.name, 140), isin: vmIsin(r.isin), amc: macroTxt(r.amc, 80), category: macroTxt(r.category, 80), type: macroTxt(r.type, 40),
      eq: pct(r.eq), feq: pct(r.feq), gold: pct(r.gold), invit: pct(r.invit), debt: pct(r.debt), large: pct(r.large), mid: pct(r.mid), small: pct(r.small),
      netEq: pct(r.netEq), netEq24: pct(r.netEq24), q1: vmQ(r.q1), q3: vmQ(r.q3), q5: vmQ(r.q5),
      score: (() => { const n = macroNum(r.score); return n === null ? null : Math.max(0, Math.min(10, n)); })(),
      remarks: macroTxt(r.remarks, 60), comment: macroTxt(r.comment, 200) } : null).filter(r => r && r.name),
    sectors: (Array.isArray(b.sectors) ? b.sectors : []).slice(0, 5000).map(r => r && typeof r === 'object' ? { scheme: macroTxt(r.scheme, 140), isin: vmIsin(r.isin), v: vmMap(r.v) } : null)
      .filter(r => r && r.scheme && Object.keys(r.v).length),
    themes: (Array.isArray(b.themes) ? b.themes : []).slice(0, 5000).map(r => r && typeof r === 'object' ? { scheme: macroTxt(r.scheme, 140), isin: vmIsin(r.isin), v: vmMap(r.v) } : null)
      .filter(r => r && r.scheme && Object.keys(r.v).length),
    returns: (Array.isArray(b.returns) ? b.returns : []).slice(0, 25000).map(r => r && typeof r === 'object' ? { scheme: macroTxt(r.scheme, 140), isin: vmIsin(r.isin), row: macroTxt(r.row, 40), v: vmMap(r.v) } : null)
      .filter(r => r && r.scheme && Object.keys(r.v).length),
    framework: (Array.isArray(b.framework) ? b.framework : []).slice(0, 500).map(r => r && typeof r === 'object' ? {
      section: macroTxt(r.section, 40), item: macroTxt(r.item, 60), profile: macroTxt(r.profile, 40), value: macroNum(r.value), text: macroTxt(r.text, 20),
      upper: macroNum(r.upper), lower: macroNum(r.lower) } : null).filter(r => r && r.section && r.item),
  };
}
app.get('/api/ria/value-matrix', checkApiKey, (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  res.set('Cache-Control', 'no-store').json(vmRead() || { meta: null });
});
app.put('/api/ria/value-matrix', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can replace the Value Matrix workbook.' });
  const b = req.body || {};
  const sheet = vmClean(b);
  const counts = { schemes: sheet.schemes.length, sectors: sheet.sectors.length, themes: sheet.themes.length, returns: sheet.returns.length, framework: sheet.framework.length };
  if (!counts.schemes) return res.status(400).json({ error: 'The workbook has no Schemes sheet rows (Scheme Name with its asset / market-cap split). Nothing was replaced.' });
  sheet.meta = { file: macroTxt(b.file || 'value matrix workbook', 160), source: macroTxt(b.source, 120), asOf: macroDate(b.asOf), uploadedAt: new Date().toISOString(),
    uploadedBy: user.name || user.email || '', counts };
  try {
    fs.mkdirSync(path.dirname(VM_FILE), { recursive: true });
    const tmp = VM_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(sheet));
    fs.renameSync(tmp, VM_FILE);
  } catch (e) { return res.status(500).json({ error: 'The workbook could not be saved.' }); }
  res.json({ ok: true, meta: sheet.meta });
});

/* Who may read and write which records: access.js. Every read of a record
   store is narrowed to the rows the signed-in person may see, and every
   write to what they may change — the page's rules, enforced here. */
const access = require('./access').make({ storeText: (k) => store[k] });

/* ---------------------------------------------------------------------
   OPENING BOSS QUICKLY (18-11-2026)

   A refresh read every store one after another — 120-odd requests, each
   waiting for the one before, every byte uncompressed (nginx compresses
   pages, not JSON). On an office connection that was 13 of the 15 seconds
   it took to open. Two fixes, neither of which changes what anybody may see:

   · /api/storage-batch reads many stores in one request, each through the
     same access.filterRead as a single read;
   · JSON and the page's scripts go compressed when the browser accepts it
     (Node's own zlib: no new dependency, nothing compiled at install). */
const zlib = require('zlib');
function acceptsGzip(req) { return /\bgzip\b/.test(req.get('Accept-Encoding') || ''); }
/* Brotli (09-12-2026): Node's own, like gzip — no dependency. A fifth to a quarter smaller than gzip on
   BOSS's JSON and pages; compressed off the main thread (zlib's thread pool), so nobody waits on it. */
function acceptsBrotli(req) { return /\bbr\b/.test(req.get('Accept-Encoding') || ''); }
function brotliOpts(quality, size) {
  return { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: quality, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size || 0,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT } };
}
function sendJsonFast(req, res, obj, status) {
  const body = Buffer.from(JSON.stringify(obj));
  res.status(status || 200);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Accept-Encoding');
  if (body.length >= 2048 && acceptsBrotli(req)) {
    return zlib.brotliCompress(body, brotliOpts(4, body.length), (err, br) => {
      if (err) { res.setHeader('Content-Length', body.length); return res.end(body); }
      res.setHeader('Content-Encoding', 'br'); res.setHeader('Content-Length', br.length); res.end(br);
    });
  }
  if (body.length < 2048 || !acceptsGzip(req)) { res.setHeader('Content-Length', body.length); return res.end(body); }
  zlib.gzip(body, { level: 1 }, (err, gz) => {
    if (err) { res.setHeader('Content-Length', body.length); return res.end(body); }
    res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Content-Length', gz.length); res.end(gz);
  });
}
/* The page asks now and then whether its session still stands (a sign-out set in Setup ends it). */
app.get('/api/session-check', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in', signedOut: true });
  res.json({ ok: true });
});

// GET /api/storage-tail/:key?since=<mt> -> { key, value, upTo } (the lines added after <mt>) | { key, reset, upTo }
app.get('/api/storage-tail/:key', checkApiKey, (req, res) => {
  const key = req.params.key, since = Number(req.query.since);
  res.set('Cache-Control', 'no-store');
  if (!TAIL_KEYS.has(key)) return res.status(404).json({ error: 'not a log' });
  const upTo = mtLast || nextMt();    // every row stamped up to here is in the store now
  const t = storeTail.get(key);
  if (!t || store[key] !== t.at) {
    storeTail.set(key, { since: upTo, rows: [], at: store[key] });
    return res.json({ key, reset: true, upTo });
  }
  if (!(since >= t.since)) return res.json({ key, reset: true, upTo });
  const rows = t.rows.filter((r) => r._mt > since);
  sendJsonFast(req, res, { key, value: rows.length ? access.filterRead(signedInUser(req), key, JSON.stringify(rows)) : '[]', upTo });
});
// GET /api/storage/:key -> { key, value } | 404
app.get('/api/storage/:key', checkApiKey, (req, res) => {
  if (callerGone(req)) return;                       // nginx gave up on it: nobody will read the answer
  const value = store[req.params.key];
  if (value === undefined) return res.status(404).json({ error: 'not found' });
  const u = signedInUser(req);
  sendJsonFast(req, res, { key: req.params.key, value: sdcRead(req.params.key, access.filterRead(u, req.params.key, value), u) });
});
/* The course library: only the courses this person has been given
   (skill-center-server.js). Every other store passes through untouched. */
function sdcRead(key, text, user) {
  return key === 'sdcCourses' && typeof sdcServer !== 'undefined' && sdcServer ? sdcServer.filterCourses(text, user) : text;
}
/* POST /api/storage-batch {keys:[...]} -> { values: {key: text | null} }.
   null is "no such store", what a single read answers 404 for. */
/* Only what changed (18-11-2026): the browser keeps each store it read, with
   a fingerprint of exactly what it was sent, and names those fingerprints in
   `have`. A store whose fingerprint still matches what this person would be
   sent now is answered "same" and not sent again; anything else is sent whole
   with its new fingerprint. The comparison is against what the server holds
   this moment, through the same access filter, so nothing stale is ever kept. */
/* A store's fingerprint is remembered against the store itself (no copy is
   held); a copy narrowed for one person is fingerprinted afresh — a few
   milliseconds — rather than kept, so memory does not grow with the team.
   (storeHashCache is declared beside writeToDisk, which empties it.) */
function textHash(key, text) {
  const whole = store[key] === text;
  const c = whole ? storeHashCache.get(key) : null;
  if (c && c.t === text) return c.h;
  const h = crypto.createHash('sha1').update(text).digest('base64').slice(0, 27);
  if (whole) storeHashCache.set(key, { t: text, h });
  return h;
}
/* ONLY THE NEW ROWS (04-12-2026). Most of what changes between two loads is rows added at the end of a
   list — the audit log above all (10 MB on the live server, sent whole on nearly every load because
   somebody had done something). A browser names the length of the copy it holds (haveLen); when the
   list it would be sent now is that copy with rows added after it — the same text up to its closing
   bracket, then a comma — only what follows is sent ("tails"), with the new fingerprint, which the
   browser checks before keeping the result. Anything else (a row changed or gone) is sent whole. */
function appendedTail(text, heldHash, heldLen) {
  const L = Number(heldLen);
  if (!heldHash || !(L > 2) || text.length <= L || text.charCodeAt(0) !== 91 || text.charAt(L - 1) !== ',') return null;
  const h = crypto.createHash('sha1').update(text.slice(0, L - 1)).update(']').digest('base64').slice(0, 27);
  return h === heldHash ? text.slice(L - 1) : null;
}
/* ONLY THE ROWS THAT CHANGED (09-12-2026). The tail above covers rows added at the end; anything else —
   one task edited, one notification read, one client's phone changed — sent the whole list again to
   everybody who opened BOSS afterwards. On the live server that was up to 16 MB per open (tasks, clients,
   communications, notifications), 8-15 s on a 4G line: most of the "30 seconds to open".

   The server keeps the last few versions of each large list as it was sent (per access view: one view
   for everybody who sees a list whole, one per person otherwise), within a memory budget. A browser that
   holds one of them is sent only the rows that differ — each with its place in the list — and the ids
   that left. The browser rebuilds the list, and keeps it only if its fingerprint matches the server's
   (the same check the tail has); otherwise it reads that store whole, as before. Nothing about who may
   see what changes: both versions are what this person's access filter produced. */
const DELTA_MIN_CHARS = 64 * 1024;
const DELTA_BUDGET = Math.max(0, Number(process.env.CRM_DELTA_CACHE_MB || 96)) * 1e6;
const deltaKept = new Map();   // view|store -> [{h, text}] newest first
let deltaBytes = 0;
/* One view for everybody who reads a list whole, one per person otherwise — by person, not by access
   stamp, so it means the same after a restart (a stamp's counters start again). Either version is only
   ever what this person was sent; the rows sent are always from what they may see now. */
function deltaView(user, k, st) {
  return (st === 'full' || st === 'plain') && k !== 'sdcCourses' ? '*' : 'u:' + (user ? String(user.id) : '-');
}
/* KEPT ACROSS A RESTART (09-12-2026): written when the server is stopped (a deploy restarts it) and read
   back when it starts, so the first open after a deploy is sent only what changed, like any other. It is
   kept beside the media (outside the data folder, so never copied into the deploy backups), readable by
   the server's account only. A missing or damaged file is simply not used. */
function deltaFile() {
  try { return process.env.CRM_DELTA_CACHE_FILE || path.join(MEDIA_ROOT, '.delta-cache.json'); } catch (e) { return ''; }
}
function deltaSave() {
  const f = deltaFile();
  if (!f || !deltaKept.size) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const rows = [];
    deltaKept.forEach((list, vk) => rows.push([vk, list.map((e) => [e.h, e.text])]));
    fs.writeFileSync(f + '.tmp', JSON.stringify({ v: 1, rows }), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);
  } catch (e) { console.error('Keeping the list versions for after the restart failed:', e && e.message); }
}
function deltaLoad() {
  const f = deltaFile();
  if (!f || !fs.existsSync(f)) return;
  fs.readFile(f, 'utf8', (err, text) => {
    if (err) return;
    try {
      const j = JSON.parse(text);
      if (!j || j.v !== 1 || !Array.isArray(j.rows)) return;
      j.rows.forEach(([vk, list]) => {
        if (typeof vk !== 'string' || !Array.isArray(list) || deltaKept.has(vk)) return;
        const kept = list.filter((e) => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'string').slice(0, 3).map(([h, t]) => ({ h, text: t }));
        if (!kept.length || deltaBytes + kept.reduce((n, e) => n + e.text.length, 0) > DELTA_BUDGET) return;
        kept.forEach((e) => { deltaBytes += e.text.length; });
        deltaKept.set(vk, kept);
      });
    } catch (e) { console.error('The kept list versions could not be read; starting without them:', e && e.message); }
  });
}
function deltaRemember(view, k, h, text) {
  if (!DELTA_BUDGET || typeof text !== 'string' || text.length < DELTA_MIN_CHARS || text.charCodeAt(0) !== 91) return;
  const vk = view + '|' + k;
  const list = deltaKept.get(vk) || [];
  if (list.length && list[0].h === h) return;
  const was = list.findIndex((e) => e.h === h);
  if (was >= 0) { const [e] = list.splice(was, 1); list.unshift(e); }
  else { list.unshift({ h, text }); deltaBytes += text.length; }
  while (list.length > 3) deltaBytes -= list.pop().text.length;
  deltaKept.delete(vk); deltaKept.set(vk, list);              // most recently used last
  for (const [key, l] of deltaKept) {                         // oldest views go first when over budget
    if (deltaBytes <= DELTA_BUDGET) break;
    if (key === vk) continue;
    l.forEach((e) => { deltaBytes -= e.text.length; });
    deltaKept.delete(key);
  }
}
function deltaHeld(view, k, h) {
  const list = h && deltaKept.get(view + '|' + k);
  const e = list && list.find((x) => x.h === h);
  return e ? e.text : null;
}
/* The same two versions give the same delta: worked out once for everybody opening BOSS after a change. */
const deltaMemo = new Map();
function deltaFor(view, k, oldH, newH, oldText, newText) {
  const mk = view + '|' + k + '|' + oldH + '|' + newH;
  if (deltaMemo.has(mk)) return deltaMemo.get(mk);
  const d = rowsDelta(oldText, newText);
  deltaMemo.set(mk, d);
  if (deltaMemo.size > 60) deltaMemo.delete(deltaMemo.keys().next().value);
  return d;
}
/* ONLY THE ROWS CHANGED SINCE THE BROWSER'S COPY (20-12-2026). The versions kept above serve a browser
   whose copy is one of the last three of that list. A busy list — communications, notifications, tasks,
   clients — has moved on many versions by the next morning, so its whole text (up to 15 MB each) was sent
   again: on the live server 10-50 MB on an ordinary open, and 45-85 s on a slow line.

   Every row carries a stamp (_mt) set whenever it is written. A browser says the newest stamp in its copy
   (haveMt); the server sends the ids of the list in order and only the rows stamped after it. The browser
   rebuilds the list from its own rows plus those, and keeps it ONLY if its fingerprint is exactly the
   server's — a row changed without a new stamp, a row that came into this person's view, anything at all
   that differs, and the list is read whole instead, as before. So it can only ever save bytes; it cannot
   make a list wrong.

   The rows are found by scanning the text (no parse, nothing kept but ids, stamps and places), once per
   version; a few versions are remembered within a row budget. */
const STAMP_MIN_CHARS = 64 * 1024;
const stampIdx = new Map();      // view|store|hash -> {ids, mts, s, e} (most recently used last)
let stampIdxRows = 0;
const STAMP_ROW_BUDGET = 400000;
/* Top-level rows of a JSON array of objects as JSON.stringify writes it (no spaces): each row's id, _mt,
   and where it starts and ends in the text. null when the text is not such a list, or an id is missing
   or repeated. */
function stampScan(text) {
  if (typeof text !== 'string' || text.charCodeAt(0) !== 91) return null;
  const ids = [], mts = [], s = [], e = [], seen = new Set();
  const n = text.length;
  let i = 1;
  if (text === '[]') return { ids, mts, s, e };
  while (i < n) {
    if (text.charCodeAt(i) !== 123) return null;              // {
    const start = i;
    let depth = 0, expectKey = false, key = null, valFrom = -1, id, mt = 0;
    for (; i < n; i++) {
      const c = text.charCodeAt(i);
      if (c === 34) {                                          // a string
        const from = i;
        for (i++; i < n; i++) { const d = text.charCodeAt(i); if (d === 92) { i++; continue; } if (d === 34) break; }
        if (depth === 1 && expectKey) { key = text.slice(from + 1, i); expectKey = false; valFrom = i + 2; }
        continue;
      }
      if (c === 123 || c === 91) { depth++; if (depth === 1) expectKey = true; continue; }
      if (depth === 1 && (c === 44 || c === 125)) {             // , or } ends a value at the row's level
        if (key === 'id' || key === '_mt') {
          const raw = text.slice(valFrom, i);
          let v; try { v = JSON.parse(raw); } catch (x) { return null; }
          if (key === 'id') id = v; else mt = Number(v) || 0;
        }
        key = null;
        if (c === 44) { expectKey = true; continue; }
      }
      if (c === 125 || c === 93) { depth--; if (depth === 0) { i++; break; } }
    }
    if (id === undefined || id === null || typeof id === 'object') return null;
    const sid = String(id);
    if (seen.has(sid)) return null;
    seen.add(sid); ids.push(sid); mts.push(mt); s.push(start); e.push(i);
    const c = text.charCodeAt(i);
    if (c === 44) { i++; continue; }
    if (c === 93 && i === n - 1) return { ids, mts, s, e };
    return null;
  }
  return null;
}
function stampIndexOf(view, k, h, text) {
  const mk = view + '|' + k + '|' + h;
  let x = stampIdx.get(mk);
  if (x) { stampIdx.delete(mk); stampIdx.set(mk, x); return x; }
  x = stampScan(text);
  if (!x) return null;
  stampIdx.set(mk, x); stampIdxRows += x.ids.length;
  for (const [key, v] of stampIdx) { if (stampIdxRows <= STAMP_ROW_BUDGET || key === mk) break; stampIdxRows -= v.ids.length; stampIdx.delete(key); }
  return x;
}
/* {ids, put: [[index, row]...]} for a browser whose copy's newest stamp is since; null when not worth it. */
function stampDelta(view, k, h, text, since) {
  since = Number(since);
  if (!(since > 0) || typeof text !== 'string' || text.length < STAMP_MIN_CHARS) return null;
  const x = stampIndexOf(view, k, h, text);
  if (!x) return null;
  const put = [];
  let bytes = 0;
  for (let i = 0; i < x.ids.length; i++) {
    if (!(x.mts[i] > since)) continue;
    bytes += x.e[i] - x.s[i] + 8;
    if (bytes > text.length / 3) return null;                  // most of it changed: sent whole
    put.push([i, JSON.parse(text.slice(x.s[i], x.e[i]))]);
  }
  return { ids: x.ids, put };
}
/* {put: [[index, row]...], removed: [id...]} turning the list in oldText into the one in newText, or null
   when that cannot be said safely (rows without a unique id, rows that kept their content but moved, or a
   change so large that sending the list whole is about as small). */
function rowsDelta(oldText, newText) {
  let a, b;
  try { a = JSON.parse(oldText); b = JSON.parse(newText); } catch (e) { return null; }
  if (!Array.isArray(a) || !Array.isArray(b)) return null;
  const old = new Map();
  for (const r of a) {
    if (!r || typeof r !== 'object' || r.id === undefined || r.id === null) return null;
    const id = String(r.id);
    if (old.has(id)) return null;
    old.set(id, JSON.stringify(r));
  }
  const seen = new Set(), put = [], kept = [];
  let bytes = 0;
  for (let i = 0; i < b.length; i++) {
    const r = b[i];
    if (!r || typeof r !== 'object' || r.id === undefined || r.id === null) return null;
    const id = String(r.id);
    if (seen.has(id)) return null;
    seen.add(id);
    const sj = JSON.stringify(r);
    if (old.get(id) === sj) kept.push(id);
    else { put.push([i, r]); bytes += sj.length + 8; if (bytes > newText.length / 3) return null; }
  }
  let j = 0;
  for (const id of old.keys()) if (j < kept.length && kept[j] === id) j++;
  if (j !== kept.length) return null;                        // unchanged rows moved: not a delta
  const removed = [];
  for (const id of old.keys()) if (!seen.has(id)) removed.push(id);
  return { put, removed };
}
/* OPENING BOSS CANNOT TAKE THE SERVER DOWN (15-12-2026). The site went down and stayed down (504 for
   everyone, through restarts, on old code and new alike). Opening BOSS asks in one request for every store
   the person may see — 1,780 of them, about 50 MB — and the server worked each such request out in one go,
   answering nobody else meanwhile; after a restart, with nothing cached, everybody's tabs asked at once,
   each taking seconds. Past 60 s nginx gave up and showed 504, but the server went on working out the
   answers nobody would read, and each page, its request failed, then read all 1,780 stores one by one —
   so the queue grew faster than it was served and never emptied (the log: "did not answer" for 40-108 s,
   back to back). Now:
     · a request whose caller has gone (nginx gave up, the tab closed) is not worked on;
     · these requests are worked on two at a time (CRM_BATCH_CONCURRENCY), in slices of 25 ms, with
       everybody else's requests — saves, a single read, the health check — answered in between;
     · the page, when the request fails, asks again after a pause instead of reading every store alone. */
function callerGone(req) { return !!(req.socket && (req.socket.destroyed || req.socket.readyState === 'closed')) || req.aborted === true; }
const batchGate = { running: 0, queue: [], max: Math.max(1, Number(process.env.CRM_BATCH_CONCURRENCY || 2)), skipped: 0, waitedMax: 0 };
function batchEnter(req, run) {
  const job = { req, run, at: Date.now() };
  if (batchGate.running < batchGate.max) { batchGate.running++; return run(); }
  batchGate.queue.push(job);
}
function batchLeave() {
  batchGate.running--;
  while (batchGate.queue.length) {
    const job = batchGate.queue.shift();
    if (callerGone(job.req)) { batchGate.skipped++; continue; }
    batchGate.running++;
    batchGate.waitedMax = Math.max(batchGate.waitedMax, Date.now() - job.at);
    setImmediate(job.run);
    return;
  }
}
app.post('/api/storage-batch', checkApiKey, (req, res) => {
  const t0 = Date.now();
  /* every store the page asks for (1,170 on the live server): the limit was 1,000, and the rest were
     then read one request at a time (04-12-2026) */
  const keys = Array.isArray(req.body && req.body.keys) ? req.body.keys.filter((k) => typeof k === 'string').slice(0, 20000) : null;
  if (!keys) return res.status(400).json({ error: 'keys must be a list' });
  const have = req.body && req.body.have && typeof req.body.have === 'object' ? req.body.have : {};
  const haveLen = req.body && req.body.haveLen && typeof req.body.haveLen === 'object' ? req.body.haveLen : {};
  const canDelta = !!(req.body && req.body.deltas);
  const haveMt = req.body && req.body.haveMt && typeof req.body.haveMt === 'object' ? req.body.haveMt : {};
  const user = signedInUser(req), values = {}, hashes = {}, same = [], tails = {}, deltas = {};
  /* Whose copy this is, as an opaque tag: a browser that finds a different
     person's tag on its cache wipes it. */
  const who = user ? crypto.createHash('sha1').update('boss-cache:' + user.id).digest('hex').slice(0, 16) : '';
  const uk = user ? String(user.id) : '-';
  const one = (k) => {
    const v = store[k];
    if (v === undefined) { values[k] = null; return; }
    const st = access.readStamp(user, k);
    const ck = uk + '|' + k, c = st === 'full' || st === 'plain' ? null : readCache.get(ck);
    if (c && c.src === v && c.st === st && have[k] && have[k] === c.h) { same.push(k); return; }
    const text = sdcRead(k, access.filterRead(user, k, v), user);
    const h = textHash(k, text);
    if (st !== 'full' && st !== 'plain') readCache.set(ck, { key: k, src: v, st, h });
    const view = deltaView(user, k, st);
    deltaRemember(view, k, h, text);
    if (have[k] && have[k] === h) { same.push(k); return; }
    hashes[k] = h;
    const tail = appendedTail(text, have[k], haveLen[k]);
    if (tail !== null) { tails[k] = tail; return; }
    const held = canDelta ? deltaHeld(view, k, have[k]) : null;
    let d = held ? deltaFor(view, k, have[k], h, held, text) : null;
    /* not one of the versions kept: only the rows stamped after the browser's copy (stampDelta) */
    if (!d && canDelta && haveMt[k]) { try { d = stampDelta(view, k, h, text, haveMt[k]); } catch (e) { d = null; } }
    if (d) deltas[k] = d; else values[k] = text;
  };
  if (callerGone(req)) { batchGate.skipped++; return; }
  batchEnter(req, () => {
    let i = 0;
    const step = () => {
      if (callerGone(req)) { batchGate.skipped++; return batchLeave(); }
      const t = Date.now();
      try { while (i < keys.length && Date.now() - t < 25) one(keys[i++]); }
      catch (e) { batchLeave(); console.error('storage-batch:', e && e.message); if (!res.headersSent) res.status(500).json({ error: 'read failed' }); return; }
      if (i < keys.length) return setImmediate(step);
      batchLeave();
      sendJsonFast(req, res, { values, hashes, same, tails, deltas, who, ms: Date.now() - t0 });
    };
    step();
  });
});

/* HOW LONG OPENING TOOK, AS IT HAPPENED (18-11-2026). Each browser reports
   its own load once — timings in milliseconds, bytes, and which stores were
   largest by name — and the last 40 are kept in memory (gone at a restart).
   No record, no person and no value is in it: only numbers and store names,
   so it can be read without signing in, by whoever is looking into speed. */
const loadReports = [];
app.post('/api/load-report', checkApiKey, (req, res) => {
  const b = req.body || {};
  const num = (x) => (typeof x === 'number' && isFinite(x) ? Math.round(x) : null);
  const r = { at: new Date().toISOString(), total: num(b.total), html: num(b.html), script: num(b.script), data: num(b.data),
    drawn: num(b.drawn), boot: num(b.boot), batchMs: num(b.batchMs), serverMs: num(b.serverMs), bytesDown: num(b.bytesDown),
    stores: num(b.stores), fromCache: num(b.fromCache), sent: num(b.sent), deltas: num(b.deltas), writes: num(b.writes), conn: String(b.conn || '').slice(0, 20),
    biggest: Array.isArray(b.biggest) ? b.biggest.slice(0, 15).map((x) => [String(x[0]).slice(0, 60), num(x[1])]) : [],
    slowSteps: Array.isArray(b.slowSteps) ? b.slowSteps.slice(0, 15).map((x) => [String(x[0]).slice(0, 60), num(x[1])]) : [] };
  loadReports.push(r); if (loadReports.length > 40) loadReports.shift();
  res.json({ ok: true });
});
/* The same merge, on demand, for an administrator (it also runs at every start). */
app.post('/api/admin/merge-duplicate-reviews', checkApiKey, requireApiAdmin, (req, res) => {
  const n = mergeDuplicateReviews();
  if (n) writeToDisk();
  res.set('Cache-Control', 'no-store').json({ ok: true, merged: n });
});
app.post('/api/admin/merge-branches', checkApiKey, requireApiAdmin, (req, res) => {
  const n = mergeBranches();
  if (n) writeToDisk();
  res.set('Cache-Control', 'no-store').json({ ok: true, changed: n });
});
/* FREEZE MONITOR (15-12-2026).
   Node answers everybody on one thread; while it is busy, every page, save
   and sign-in waits. Nothing measured that, so a 10-second freeze left no
   trace. Now: the event loop's delay is sampled all the time and summed up
   each minute (the last hour is kept), and any stall of a second or more is
   written to the log with what was running, and kept (the last 50). Read
   it at /api/load-stats → eventLoop. Numbers only — no data from the store. */
const { monitorEventLoopDelay } = require('perf_hooks');
const loopHist = monitorEventLoopDelay({ resolution: 20 });
loopHist.enable();
const loopMinutes = [];   // { at, p50, p99, max } in ms, one per minute
const loopStalls = [];    // { at, ms, during }
const LOOP_STALL_MS = Number(process.env.CRM_LOOP_STALL_MS) || 1000;
setInterval(() => {
  const ms = (n) => +(n / 1e6).toFixed(1);
  loopMinutes.push({ at: new Date().toISOString(), p50: ms(loopHist.percentile(50)), p99: ms(loopHist.percentile(99)), max: ms(loopHist.max) });
  if (loopMinutes.length > 60) loopMinutes.shift();
  loopHist.reset();
}, 60000).unref();
let loopExpected = Date.now() + 250;
setInterval(() => {
  const now = Date.now(), late = now - loopExpected;
  loopExpected = now + 250;
  if (late < LOOP_STALL_MS) return;
  const tickJustEnded = lastTick && now - Date.parse(lastTick.at) <= late + 250;
  const during = reminderRunning || tickJustEnded ? 'reminder tick' : (writePending ? 'writing data.json' : '');
  loopStalls.push({ at: new Date(now - late).toISOString(), ms: late, during });
  if (loopStalls.length > 50) loopStalls.shift();
  console.warn('event loop stalled ' + late + ' ms' + (during ? ' during ' + during : ''));
}, 250).unref();
app.get('/api/load-stats', (req, res) => {
  let bytes = 0; Object.keys(store).forEach((k) => { bytes += (store[k] || '').length; });
  const big = Object.keys(store).map((k) => [k.replace(/^assetRows\..*/, 'assetRows.*'), (store[k] || '').length])
    .reduce((m, [k, n]) => { m[k] = (m[k] || 0) + n; return m; }, {});
  res.set('Cache-Control', 'no-store').json({ storeMB: +(bytes / 1e6).toFixed(1), stores: Object.keys(store).length,
    largestMB: Object.entries(big).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => [k, +(n / 1e6).toFixed(2)]),
    loads: loadReports.slice().reverse(), server: serverWatchReport(), disk: journalReport(),
    batch: { running: batchGate.running, waiting: batchGate.queue.length, skippedGone: batchGate.skipped, longestWaitMs: batchGate.waitedMax },
    eventLoop: { stallThresholdMs: LOOP_STALL_MS, lastMinutes: loopMinutes.slice(-15).reverse(), stalls: loopStalls.slice().reverse(),
      lastReminderTick: lastTick, rssMB: Math.round(process.memoryUsage().rss / 1e6) } });
});
function serverWatchReport() {
  const m = process.memoryUsage();
  let limitMB = null; try { limitMB = Math.round(require('v8').getHeapStatistics().heap_size_limit / 1e6); } catch (e) { /* unknown */ }
  return { since: serverWatch.startedAt, node: process.version,
    memoryMB: { rss: Math.round(m.rss / 1e6), heapUsed: Math.round(m.heapUsed / 1e6), heapTotal: Math.round(m.heapTotal / 1e6), heapLimit: limitMB, external: Math.round(m.external / 1e6) },
    stalls: serverWatch.stalls.slice().reverse(), gcPauses: serverWatch.gcs.slice().reverse(), slowRequests: serverWatch.slow.slice().reverse() };
}

/* AN ATTENDANCE ROW IS WRITTEN ONCE AND NOT EDITED.

   Everything else in BOSS is a whole-array PUT, which means the browser
   decides what the store holds. For attendance that is not good enough:
   a punch is a claim about where somebody was and when, and the one
   thing it must not be is adjustable afterwards by whoever has the page
   open. Nothing in the UI offers to edit one, but "the UI does not offer
   it" is not the same as "it cannot happen".

   So this is append-only, checked here rather than in the browser. A
   write may add a day, add a session to a day, and close an open session
   by setting its punch-out and that punch-out's location. It may not
   change a punch-in, change a punch-out that is already set, change or
   add a location to a punch already recorded, drop a session, or drop a
   day. Anything else comes back 409 naming what it tried to move.

   Since the punch clock allows Punch Out to be pressed again, a
   punch-out may also MOVE — but only later, and only with the one it
   replaces appended to that session's outHistory, so the earlier punch
   is still on the record. And a day has one punch-in: a second session
   cannot be added to a day that already has one.

   One exception, deliberate and narrow: an empty array is allowed
   through, because Reset System wipes every store and an administrator
   clearing the system is not the thing this is guarding against. What it
   guards against is a quiet edit to one timestamp among hundreds. */
const ATT_FIXED = ['in', 'inBy', 'inLoc', 'out', 'outBy', 'outLoc'];
const ATT_OUT = ['out', 'outBy', 'outLoc'];
// A later punch-out replacing an earlier one, with the earlier one kept.
function attendanceOutMoved(a, b) {
  if (!a.out || !b.out || b.out === a.out) return false;
  if (!(new Date(b.out).getTime() > new Date(a.out).getTime())) return false;
  const oldH = Array.isArray(a.outHistory) ? a.outHistory : [];
  const newH = Array.isArray(b.outHistory) ? b.outHistory : [];
  if (newH.length !== oldH.length + 1) return false;
  if (JSON.stringify(newH.slice(0, oldH.length)) !== JSON.stringify(oldH)) return false;
  const kept = newH[newH.length - 1] || {};
  return ATT_OUT.every((k) => JSON.stringify(kept[k] === undefined ? null : kept[k]) === JSON.stringify(a[k] === undefined ? null : a[k]));
}
/* LEARNING & GROWTH, SHARED AT PUNCH-OUT (04-12-2026).

   Before the day's first punch-out each person says where they learned something (Client, Management,
   Team, Self, Other), how much it moved them on (1–5 stars) and, if they like, what it was. It feeds KPIs
   and appraisals, so it is held like attendance: a row is written once, by the person whose day it is,
   one per person per day, and never edited or dropped afterwards (an empty array — Reset System — aside). */
const LEARNING_SOURCES = ['Client', 'Management', 'Team', 'Self', 'Other'];
const LEARNING_FIXED = ['userId', 'date', 'at', 'employeeId'];
/* UPDATING A SHARE AFTER IT IS SUBMITTED (05-12-2026). Asked: "add an option to update the learning after
   submitting" — "only the same date edit". The person a share belongs to may change its source, growth impact
   and remark on the day the share is for (the firm's date) — nobody else, never on a later day, and never its
   person, date or time of sharing. The same rules as a new share apply (a source from the list,
   1–5 stars, a remark). Nothing is lost: each update adds one line to the share's `edits` with the answers
   as they were before it, and stamps editedAt; earlier lines can be neither changed nor dropped. */
/* 07-12-2026 (Changes_B2C_07-12 §1): the punch-out share carries three categories, each with as many
   entries as the person writes — Learning (mandatory, at least one; `remark` is its first entry, so every
   older reader keeps working), Breakthrough and Breakdown (optional). */
const LEARNING_LISTS = ['learnings', 'breakthroughs', 'breakdowns'];
const LEARNING_NEED_ONE = 'Please add at least one entry — Learning, Break Through or Break Down — to proceed with Punch-Out.';
const LEARNING_EDITABLE = ['source', 'impact', 'remark'].concat(LEARNING_LISTS, ['entries']);
const LEARNING_MAX_ENTRIES = 20;
/* ONE KIND OF ENTRY AT A TIME (08-12-2026). A share written since then carries `entries`, each with its kind:
     learning      source, impact 1–5, text
     breakthrough  impact 1–5, remarks, why                       — all mandatory
     breakdown     impact 1–5, remarks, why, learning, action     — all mandatory
   and the older fields are worked out from them (learnings / breakthroughs / breakdowns, remark, source,
   impact). The share's impact — the self-rating its appreciation points are worked from — is the rounded
   average of the Learning and Break Through impacts only: a Break Down never earns points, and a share of
   Break Downs only has impact 0 and earns 0 (learningEarns). */
const LEARNING_ENTRY_FIELDS = { learning: ['text'], breakthrough: ['remarks', 'why'], breakdown: ['remarks', 'why', 'learning', 'action'] };
/* 09-12-2026: every written field of an entry needs at least 10 characters (ends trimmed) — the page's HR_LG_MIN. */
const LEARNING_MIN_CHARS = 10;
const learningLen = (v) => [...String(v || '').trim()].length;
function learningEarns(r) {
  if (Array.isArray(r.entries)) return r.entries.some((e) => e && e.type && e.type !== 'breakdown');
  if (LEARNING_LISTS.some((k) => Array.isArray(r[k]))) return !!((r.learnings || []).length || (r.breakthroughs || []).length);
  return true;
}
function learningEntriesOk(r) {
  const list = r.entries;
  if (!Array.isArray(list) || !list.length) return LEARNING_NEED_ONE;
  if (list.length > LEARNING_MAX_ENTRIES * 3) return 'Too many entries on one day.';
  for (const e of list) {
    if (!e || typeof e !== 'object' || !LEARNING_ENTRY_FIELDS[e.type]) return 'Each entry is a Learning, a Break Through or a Break Down.';
    if (!(Number.isInteger(e.impact) && e.impact >= 1 && e.impact <= 5)) return 'Rate the growth impact of every entry from 1 to 5 stars.';
    if (e.type === 'learning' && LEARNING_SOURCES.indexOf(e.source) < 0) return 'Pick where each learning came from: ' + LEARNING_SOURCES.join(', ') + '.';
    for (const k of LEARNING_ENTRY_FIELDS[e.type]) {
      if (typeof e[k] !== 'string' || !e[k].trim() || e[k].length > 2000) return 'Every field of a ' + (e.type === 'breakthrough' ? 'Break Through' : e.type === 'breakdown' ? 'Break Down' : 'Learning') + ' entry is required (up to 2000 characters).';
      if (learningLen(e[k]) < LEARNING_MIN_CHARS) return 'Every field of a ' + (e.type === 'breakthrough' ? 'Break Through' : e.type === 'breakdown' ? 'Break Down' : 'Learning') + ' entry needs at least ' + LEARNING_MIN_CHARS + ' characters.';
    }
  }
  const main = (e) => (e.type === 'learning' ? e.text : e.remarks).trim();
  const of = (t) => list.filter((e) => e.type === t).map(main);
  const lists = { learnings: of('learning'), breakthroughs: of('breakthrough'), breakdowns: of('breakdown') };
  if (LEARNING_LISTS.some((k) => lists[k].length > LEARNING_MAX_ENTRIES)) return 'Each kind takes up to ' + LEARNING_MAX_ENTRIES + ' entries.';
  if (LEARNING_LISTS.some((k) => JSON.stringify(r[k]) !== JSON.stringify(lists[k]))) return 'The share\'s lists are its entries.';
  const earn = list.filter((e) => e.type !== 'breakdown');
  const impact = earn.length ? Math.round(earn.reduce((n, e) => n + e.impact, 0) / earn.length) : 0;
  if (r.impact !== impact) return 'The share\'s growth impact is the average of its Learning and Break Through entries (a Break Down carries 0 points).';
  const firstL = list.find((e) => e.type === 'learning');
  if ((r.source || '') !== (firstL ? firstL.source : '')) return 'The share\'s source is its first learning\'s.';
  const remark = lists.learnings[0] || lists.breakthroughs[0] || lists.breakdowns[0];
  if (r.remark !== remark) return 'The share\'s remark is its first entry.';
  return null;
}
function learningValuesOk(r) {
  if (r.entries !== undefined && r.entries !== null) return learningEntriesOk(r);
  if (LEARNING_SOURCES.indexOf(r.source) < 0) return 'Pick where the learning came from: ' + LEARNING_SOURCES.join(', ') + '.';
  if (!(Number.isInteger(r.impact) && r.impact >= 1 && r.impact <= 5)) return 'Rate the growth impact from 1 to 5 stars.';
  if (r.remark !== undefined && r.remark !== null && (typeof r.remark !== 'string' || r.remark.length > 2000))
    return 'The remark can be up to 2000 characters.';
  /* 08-12-2026: at least one entry in ANY of the three categories — Learning, Breakthrough or Breakdown;
     none of them is required on its own. The remark is the first entry of the first category that has one
     (every older reader shows it). A share without the lists (an older page) still needs its remark. */
  const hasLists = LEARNING_LISTS.some((k) => Array.isArray(r[k]));
  if (!hasLists && (typeof r.remark !== 'string' || !r.remark.trim())) return LEARNING_NEED_ONE;
  for (const k of LEARNING_LISTS) {
    const v = r[k];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.length > LEARNING_MAX_ENTRIES) return 'Each category takes up to ' + LEARNING_MAX_ENTRIES + ' entries.';
    if (v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 2000)) return 'Each entry is written out, up to 2000 characters — remove an empty one.';
    if (v.some((x) => learningLen(x) < LEARNING_MIN_CHARS)) return 'Each entry needs at least ' + LEARNING_MIN_CHARS + ' characters.';
  }
  if (hasLists) {
    const first = LEARNING_LISTS.map((k) => (Array.isArray(r[k]) ? r[k] : [])).find((v) => v.length);
    if (!first) return LEARNING_NEED_ONE;
    if (first[0] !== r.remark) return 'The share\'s remark is its first entry.';
  }
  return null;
}
/* LEARNING RATED BY MANAGEMENT, AND APPRECIATION POINTS (07-12-2026, Changes_B2C_07-12 §3).
   The person rates their own learning (the growth impact). An Admin, or a member given "Rate Learning
   (Appreciation)", rates it too — never their own, and only a share they can see (access.js scopes the
   rows). Both ratings, weighed by the firm's factors (config.appreciation), give the Appreciation Points;
   they are worked out and checked here, so a page cannot award itself more. A rating can be revised: the
   one it replaces goes into reviewHistory, which is only ever added to. */
const APPRECIATION_DEFAULTS = { selfWeight: 30, mgmtWeight: 70, pointsPerStar: 20 };
function appreciationConfig() {
  const c = ((storeValue('config', {}) || {}).appreciation) || {};
  const n = (v, d) => (isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  const out = { selfWeight: n(c.selfWeight, APPRECIATION_DEFAULTS.selfWeight), mgmtWeight: n(c.mgmtWeight, APPRECIATION_DEFAULTS.mgmtWeight),
    pointsPerStar: n(c.pointsPerStar, APPRECIATION_DEFAULTS.pointsPerStar) };
  if (!(out.selfWeight + out.mgmtWeight > 0)) { out.selfWeight = APPRECIATION_DEFAULTS.selfWeight; out.mgmtWeight = APPRECIATION_DEFAULTS.mgmtWeight; }
  return out;
}
function appreciationOf(self, mgmt, w) {
  const score = Math.round(((Number(self) || 0) * w.selfWeight + mgmt * w.mgmtWeight) / (w.selfWeight + w.mgmtWeight) * 100) / 100;
  return { score, points: Math.round(score * w.pointsPerStar) };
}
function learningRaterOk(member) {
  if (!member) return true;                       // the API key itself (scripts, the page before sign-in)
  return member.role === 'Admin' || !!(member.adminFlags && member.adminFlags.rateLearning);
}
function learningReviewGuard(was, r, member) {
  const j = (v) => JSON.stringify(v === undefined ? null : v);
  const oldH = Array.isArray(was.reviewHistory) ? was.reviewHistory : [];
  const newH = r.reviewHistory === undefined || r.reviewHistory === null ? [] : r.reviewHistory;
  if (!Array.isArray(newH) || j(newH.slice(0, oldH.length)) !== j(oldH)) return 'a learning share\'s rating history is kept as it is (' + r.id + ')';
  if (j(was.review) === j(r.review)) return newH.length === oldH.length ? null : 'a learning share\'s rating history is kept as it is (' + r.id + ')';
  if (member && was.userId === member.id) return 'Your own learning is rated by your management, not by you.';
  if (!learningRaterOk(member)) return 'Only an Admin or a member allowed to rate learning can rate it.';
  const v = r.review;
  if (!v || typeof v !== 'object') return 'a rating cannot be removed once it is given — give a new one instead';
  if (!(Number.isInteger(v.rating) && v.rating >= 1 && v.rating <= 5)) return 'Rate the learning from 1 to 5 stars.';
  if (member && v.by !== member.id) return 'a rating is given in the rater\'s own name';
  if (!v.at || isNaN(Date.parse(v.at))) return 'a rating carries when it was given';
  if (v.note !== undefined && v.note !== null && (typeof v.note !== 'string' || v.note.length > 1000)) return 'The rating note can be up to 1000 characters.';
  if (Number(v.selfRating) !== Number(r.impact)) return 'a rating records the self-rating it was weighed with';
  const w = appreciationConfig();
  const a = learningEarns(r) ? appreciationOf(r.impact, v.rating, w) : { score: 0, points: 0 };   // a share of Break Downs only earns 0
  if (Number(v.selfWeight) !== w.selfWeight || Number(v.mgmtWeight) !== w.mgmtWeight || Number(v.pointsPerStar) !== w.pointsPerStar
    || Number(v.score) !== a.score || Number(v.points) !== a.points)
    return 'The appreciation points are worked out from the firm\'s factors (' + w.selfWeight + ' self : ' + w.mgmtWeight + ' management, ' + w.pointsPerStar + ' points a star) — reload and rate again.';
  if (was.review) {
    if (newH.length !== oldH.length + 1 || j(newH[newH.length - 1]) !== j(was.review)) return 'a revised rating keeps the one it replaces in the rating history';
  } else if (newH.length !== oldH.length) return 'a learning share\'s rating history is kept as it is (' + r.id + ')';
  return null;
}
function learningEditGuard(was, r, member) {
  const same = (k) => JSON.stringify(was[k] === undefined ? null : was[k]) === JSON.stringify(r[k] === undefined ? null : r[k]);
  const reviewWrong = learningReviewGuard(was, r, member);
  if (reviewWrong) return reviewWrong;
  const oldEdits = Array.isArray(was.edits) ? was.edits : [];
  const newEdits = r.edits === undefined || r.edits === null ? [] : r.edits;
  if (!Array.isArray(newEdits)) return 'a learning share\'s edit history must be a list';
  if (JSON.stringify(newEdits.slice(0, oldEdits.length)) !== JSON.stringify(oldEdits))
    return 'a learning share\'s edit history is kept as it is (' + r.id + ')';
  const changed = LEARNING_EDITABLE.some((k) => !same(k));
  if (!changed) {
    if (newEdits.length !== oldEdits.length || !same('editedAt') || !same('editedBy')) return 'a learning share\'s edit history is kept as it is (' + r.id + ')';
    return null;
  }
  if (member && r.userId !== member.id) return 'a learning share can only be updated by the person it belongs to';
  /* "only the same date edit": a share is updated only on the day it is for (the firm's date, BUSINESS_TZ). */
  if (bizNow().date !== was.date) return 'The learning for ' + was.date + ' can only be updated on that day.';
  const bad = learningValuesOk(r);
  if (bad) return bad;
  if (newEdits.length !== oldEdits.length + 1) return 'an update to a learning share adds one line to its edit history';
  const line = newEdits[newEdits.length - 1] || {};
  if (LEARNING_EDITABLE.some((k) => JSON.stringify(line[k] === undefined ? null : line[k]) !== JSON.stringify(was[k] === undefined ? null : was[k])))
    return 'an update to a learning share keeps the answers as they were before it';
  if (!r.editedAt || line.at !== r.editedAt) return 'an update to a learning share is stamped with when it was made';
  return null;
}
function learningGuard(before, after, member) {
  let old, next;
  try { old = JSON.parse(before || '[]'); } catch (e) { old = []; }
  try { next = JSON.parse(after); } catch (e) { return 'that is not valid JSON'; }
  if (!Array.isArray(next)) return 'the learning shares must be a list';
  if (!next.length) return null;                       // a full wipe (Reset System)
  if (!Array.isArray(old)) old = [];
  const byId = new Map(old.filter((r) => r && r.id).map((r) => [r.id, r]));
  const days = new Map();
  old.forEach((r) => { if (r && r.userId && r.date) days.set(r.userId + '|' + r.date, r.id); });
  const seen = new Set();
  for (const r of next) {
    if (!r || !r.id) return 'a learning share has no id';
    seen.add(r.id);
    const was = byId.get(r.id);
    if (was) {
      for (const k of LEARNING_FIXED) {
        if (JSON.stringify(was[k] === undefined ? null : was[k]) !== JSON.stringify(r[k] === undefined ? null : r[k]))
          return 'a learning share is not changed once it is shared (' + r.id + ' tried to change ' + k + ')';
      }
      const wrong = learningEditGuard(was, r, member);
      if (wrong) return wrong;
      continue;
    }
    if (member && r.userId !== member.id) return 'a learning share can only be written by the person it belongs to';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.date || ''))) return 'a learning share needs the date it is for';
    /* 05-12-2026: the remark is mandatory on a new share (shares made before stay as they are). */
    const bad = learningValuesOk(r);
    if (bad) return bad;
    if (r.edits !== undefined && !(Array.isArray(r.edits) && !r.edits.length)) return 'a new learning share has no edit history';
    if ((r.review !== undefined && r.review !== null) || (r.reviewHistory !== undefined && !(Array.isArray(r.reviewHistory) && !r.reviewHistory.length)))
      return 'a new learning share is rated by management after it is shared';
    const day = r.userId + '|' + r.date;
    if (days.has(day)) return 'The learning share for ' + r.date + ' has already been submitted — it is shared once a day.';
    days.set(day, r.id);
  }
  for (const r of old) if (r && r.id && !seen.has(r.id)) return 'a learning share cannot be removed (' + r.id + ')';
  return null;
}
function attendanceGuard(before, after) {
  let old;
  try { old = JSON.parse(before || '[]'); } catch (e) { return null; }
  let next;
  try { next = JSON.parse(after); } catch (e) { return 'that is not valid JSON'; }
  if (!Array.isArray(old) || !Array.isArray(next)) return null;
  if (!next.length) return null;                       // a full wipe: see above
  const byId = new Map(old.filter((r) => r && r.id).map((r) => [r.id, r]));
  const seen = new Set();
  for (const row of next) {
    if (!row || !row.id) continue;
    seen.add(row.id);
    const was = byId.get(row.id);
    if (!was) {                                        // a new day
      // 08-12-2026: HR Setup can switch Punch In / Punch Out off for chosen people — no new day is punched for them
      if (row.userId && (hrConfigNow().punchExempt || []).indexOf(row.userId) >= 0)
        return 'Punch In / Punch Out is switched off for this person (HR Setup).';
      if (Array.isArray(row.sessions) && row.sessions.length > 1)
        return 'attendance ' + row.id + ' tried to start a day with more than one punch-in';
      continue;
    }
    if (row.userId !== was.userId || row.date !== was.date)
      return 'attendance ' + row.id + ' tried to move to another person or another date';
    const oldS = Array.isArray(was.sessions) ? was.sessions : [];
    const newS = Array.isArray(row.sessions) ? row.sessions : [];
    if (newS.length < oldS.length)
      return 'attendance ' + row.id + ' tried to drop a session';
    if (newS.length > oldS.length && oldS.length >= 1)
      return 'attendance ' + row.id + ' already has a punch-in for that day';
    for (let i = 0; i < oldS.length; i++) {
      const a = oldS[i] || {}, b = newS[i] || {};
      const moved = attendanceOutMoved(a, b);
      if (!moved && JSON.stringify(a.outHistory || []) !== JSON.stringify(b.outHistory || []))
        return 'attendance ' + row.id + ' tried to change an earlier punch-out';
      for (const k of ATT_FIXED) {
        const had = a[k] !== undefined && a[k] !== null;
        if (!had) continue;                            // not set yet: may be set now
        if (moved && ATT_OUT.includes(k)) continue;    // a later punch-out, the earlier one kept
        if (JSON.stringify(a[k]) !== JSON.stringify(b[k]))
          return 'attendance ' + row.id + ' tried to change a recorded ' + k;
      }
    }
  }
  for (const r of old) if (r && r.id && !seen.has(r.id))
    return 'attendance ' + r.id + ' was dropped';
  return null;
}

/* A CLIENT RECORD IS CHECKED HERE TOO, NOT ONLY IN THE FORM.

   The Add New Client form checks every box as it is typed. This is the
   half that cannot be bypassed: whatever arrives as the clients store is
   read again, and a value that breaks one of the form's rules is refused
   before it reaches data.json.

   Only what CHANGED is judged — a field on a record that this write does
   not touch is left alone, so a client saved years ago with an
   eleven-digit mobile does not stop somebody else's edit of a different
   client. And the full Aadhaar number never belongs in this store at all:
   it lives in the vault below, and only its last four digits come here. */
const CLIENT_RULES = {
  cmsName:      { test: (v) => /[A-Za-z]/.test(v) && /^[A-Za-z][A-Za-z .'\-]*$/.test(v), message: 'Please enter a valid client name.' },
  mobile:       { kind: 'mobile', message: 'Please enter a valid 10-digit mobile number.' },
  secondMobile: { kind: 'mobile', message: 'Please enter a valid 10-digit mobile number.' },
  email:        { kind: 'email', message: 'Please enter a valid email address.' },
  pan:          { kind: 'pan', message: 'Please enter a valid PAN number.' },
  aadhaar:      { test: (v) => /^[0-9]{4}$/.test(v), message: 'Only the last four digits of an Aadhaar number are kept on a client record.' },
  mailingZip:   { test: (v) => /^[1-9][0-9]{5}$/.test(v), message: 'Please enter a valid 6-digit PIN code.' },
  ifsc:         { test: (v) => /^[A-Z]{4}0[A-Z0-9]{6}$/i.test(v), message: 'Please enter a valid IFSC code.' },
  accNo:        { test: (v) => /^[0-9]{9,18}$/.test(v), message: 'Please enter a valid bank account number.' },
  uccNo:        { test: (v) => /^[A-Za-z0-9]{3,20}$/.test(v), message: 'Please enter a valid UCC number.' },
};
function clientsGuard(before, after, strict) {
  let old;
  try { old = JSON.parse(before || '[]'); } catch (e) { old = []; }
  let next;
  try { next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(next)) return null;
  const byId = new Map((Array.isArray(old) ? old : []).filter((r) => r && r.id).map((r) => [r.id, r]));
  const problems = [];
  const uccSeen = new Map();
  next.forEach((r) => {
    if (r && !r.deletedAt && r.uccNo) {
      const k = String(r.uccNo).trim().toUpperCase();
      uccSeen.set(k, (uccSeen.get(k) || 0) + 1);
    }
  });
  for (const row of next) {
    if (!row || typeof row !== 'object' || row.deletedAt) continue;
    const was = byId.get(row.id) || {};
    /* Other screens (imports, quick edits, workflows) write clients too and
       were never held to the form's rules; holding them now would refuse a
       whole import over one odd name. Those writes get the one rule that
       is about privacy, not tidiness: a full Aadhaar number is cut to its
       last four digits instead of being stored. */
    if (!strict) {
      if (row.aadhaar != null && /^[0-9]{12}$/.test(String(row.aadhaar).replace(/\s/g, '')))
        row.aadhaar = String(row.aadhaar).replace(/\s/g, '').slice(-4);
      continue;
    }
    for (const [k, rule] of Object.entries(CLIENT_RULES)) {
      const v = row[k];
      if (v === undefined || v === null || String(v).trim() === '') continue;
      if (String(v) === String(was[k] === undefined || was[k] === null ? '' : was[k])) continue;
      const s = String(v).trim();
      const ok = rule.kind ? checkValue(rule.kind, s).ok : rule.test(s);
      if (!ok) problems.push((row.cmsName || row.id) + ' — ' + rule.message);
      if (k === 'uccNo' && ok && uccSeen.get(s.toUpperCase()) > 1)
        problems.push((row.cmsName || row.id) + ' — UCC ' + s + ' is already on another client.');
    }
  }
  return problems.length ? { problems } : { value: strict ? after : JSON.stringify(next) };
}
/* THE SAME RULES FOR A PATCH, ON THE ROWS (15-12-2026). Reported: a CIF took a long time to submit and to
   come back. Every client save — a CIF, a stage move, one field — parsed the whole client list (6 MB live)
   twice here and turned it into text again, and because that text was new the save then parsed it twice
   more to stamp it: about 1–1.7 s a save on the live server, each one holding everybody else up. A patch
   changes only its touched rows, and every other row is the row on file, which these rules already let
   through; so the form's rules are checked on the touched rows (against what they were), the UCC count on
   the whole list as it is, and a full Aadhaar number is cut on any row — a row that is not touched gets a
   copy, never a change to the shared row, and is stamped and recorded like a touched one, as before.
   list: the patched list (changed in place); oldRows: each touched row as it was; touched: their ids. */
function clientsGuardPatch(list, oldRows, touched, strict) {
  const problems = [];
  if (strict) {
    const uccSeen = new Map();
    list.forEach((r) => {
      if (r && !r.deletedAt && r.uccNo) { const k = String(r.uccNo).trim().toUpperCase(); uccSeen.set(k, (uccSeen.get(k) || 0) + 1); }
    });
    list.forEach((row) => {
      const k = rowKey(row);
      if (k === null || !touched.has(k) || typeof row !== 'object' || row.deletedAt) return;
      const was = oldRows.get(k) || {};
      for (const [f, rule] of Object.entries(CLIENT_RULES)) {
        const v = row[f];
        if (v === undefined || v === null || String(v).trim() === '') continue;
        if (String(v) === String(was[f] === undefined || was[f] === null ? '' : was[f])) continue;
        const sv = String(v).trim();
        const ok = rule.kind ? checkValue(rule.kind, sv).ok : rule.test(sv);
        if (!ok) problems.push((row.cmsName || row.id) + ' — ' + rule.message);
        if (f === 'uccNo' && ok && uccSeen.get(sv.toUpperCase()) > 1)
          problems.push((row.cmsName || row.id) + ' — UCC ' + sv + ' is already on another client.');
      }
    });
    return problems.length ? { problems } : {};
  }
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (!row || typeof row !== 'object' || row.deletedAt || row.aadhaar == null) continue;
    const a = String(row.aadhaar).replace(/\s/g, '');
    if (!/^[0-9]{12}$/.test(a)) continue;
    const k = rowKey(row);
    if (k !== null && touched.has(k)) { row.aadhaar = a.slice(-4); continue; }
    list[i] = Object.assign({}, row, { aadhaar: a.slice(-4) });
    if (k !== null) { touched.add(k); if (!oldRows.has(k)) oldRows.set(k, row); }
  }
  return {};
}

/* WHEN A PUNCH IS ALLOWED, decided here and not only by a greyed-out button.
   A new punch in has to land inside the punch clock's hours on the firm's
   clock, on a day there is attendance, by somebody not on an approved
   full-day leave, and be stamped with the time it actually happened. A punch
   out has to land before the clock closes. Rows for other days (a restore,
   an import) are not judged: only a punch made today is a punch made now. */
function attendanceRulesGuard(before, after) {
  let old, next;
  try { old = JSON.parse(before || '[]'); next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(old) || !Array.isArray(next)) return null;
  const now = bizNow();
  const cfg = hrConfigNow();
  const from = minsOf(cfg.day.from), until = minsOf(cfg.day.until);
  const byId = new Map(old.filter((r) => r && r.id).map((r) => [r.id, r]));
  for (const row of next) {
    if (!row || !row.id || row.date !== now.date) continue;
    const was = byId.get(row.id) || {};
    const oldS = Array.isArray(was.sessions) ? was.sessions : [];
    const newS = Array.isArray(row.sessions) ? row.sessions : [];
    if (newS.length > oldS.length) {
      const closed = cfg.compOffEnabled ? '' : hrClosedWhy(row.date, cfg);
      if (closed) return 'You cannot punch in today. ' + closed;
      const leave = hrApprovedLeave(row.userId, row.date);
      if (leave && !hrLeaveIsHalf(leave, cfg))
        return 'You cannot punch in today: you are on approved leave' + (leave.type ? ' (' + leave.type + ')' : '') + '.';
      if (now.mins < from) return 'Punch In opens at ' + cfg.day.from + '.';
      if (now.mins >= until) return 'The punch clock closed at ' + cfg.day.until + ' today.';
      const at = new Date((newS[newS.length - 1] || {}).in).getTime();
      // (The test suites lay down days punched in hours ago to drive; they run with CRM_ATTENDANCE_ANY_DAY=1.)
      if (process.env.CRM_ATTENDANCE_ANY_DAY !== '1' && (!isFinite(at) || Math.abs(Date.now() - at) > 10 * 60000))
        return 'A punch in has to carry the time it was made.';
    }
    for (let i = 0; i < Math.min(oldS.length, newS.length); i++) {
      const a = oldS[i] || {}, b = newS[i] || {};
      if (b.out && b.out !== a.out) {
        if (!cfg.compOffEnabled && hrClosedWhy(row.date, cfg)) return 'You cannot punch out today. ' + hrClosedWhy(row.date, cfg);
        if (now.mins >= until) return 'Punch Out closed at ' + cfg.day.until + '. Ask for a regularization if your last punch out is wrong.';
      }
    }
  }
  return null;
}

/* A service task's Due Date cannot be earlier than its Assigned Date. Only a
   task this write adds, or whose dates it changes, is judged: an old row
   with odd dates does not block somebody else's edit. */
/* WHO A TASK MAY BE GIVEN TO (04-12-2026): anybody, whatever their position in the reporting line —
   the firm asked for it. The "your own level or below" check (01-12-2026) is no longer held here. */
function tasksGuard(before, after, member, fromForm, formRecord) {
  let old, next;
  try { old = JSON.parse(before || '[]'); next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(next)) return null;
  const byId = new Map((Array.isArray(old) ? old : []).filter((r) => r && r.id).map((r) => [r.id, r]));
  /* An Assigned Date in the past is allowed (27-11-2026, asked for by the firm). */
  for (const t of next) {
    if (!t || t.deletedAt || !t.assignedDate || !t.dueDate) continue;
    const was = byId.get(t.id);
    if (was && was.assignedDate === t.assignedDate && was.dueDate === t.dueDate) continue;
    if (String(t.dueDate).slice(0, 10) < String(t.assignedDate).slice(0, 10))
      return 'Due Date cannot be earlier than Assigned Date. Please select a valid Due Date.'
        + (t.id ? ' (' + t.id + (t.taskType ? ', ' + t.taskType : '') + ')' : '');
  }
  return null;
}

/* ---------------------------------------------------------------------
   DBT → DST ON THE EXECUTION DATE (08-12-2026).

   A DBT entry showed in the DJT only on the day it was logged. Each open
   entry with an execution date now has a DST of its own ("Execute DBT")
   with one sub-task on the execution date, given to whoever logged it, so
   the work is on their DJT the day it has to be done. Kept in step here,
   on the server, after every write of the business entries, whichever
   screen or import wrote them:
   - the execution date changes → the open sub-task (and the DST's due date) move with it;
   - the entry is completed → both are marked Completed;
   - the entry is declined or deleted → both are Cancelled.
   Fixed ids (DST-DBT-<entry id>, …-EX) mean two writes at once can never
   make two. Entries executed before DBT_EXEC_TASKS_FROM are left alone, so
   old business does not flood anybody's list. Setup › Automations
   "Execute DBT" switches it off; tasks already made are kept.
   --------------------------------------------------------------------- */
const DBT_EXEC_TASKS_FROM = '2026-12-08';
function businessStatusLabels() {
  const rec = (storeValue('settings', {}) || {})['business.statuses'];
  const list = rec && Array.isArray(rec.value) ? rec.value.filter((i) => i && i.label && i.isActive !== false && !i.isArchived).map((i) => i.label) : [];
  return list.length ? list : ['Pending from Client Consent', 'Not Started', 'In Process', 'Completed', 'Declined'];
}
function businessDoneLabel() {
  const list = businessStatusLabels();
  if (list.includes('Completed')) return 'Completed';
  const live = list.filter((x) => !/declin|reject|refus|cancel/i.test(String(x)));
  return live[live.length - 1] || list[list.length - 1] || 'Completed';
}
function dbtExecTaskIds(entryId) { return { parent: 'DST-DBT-' + entryId, sub: 'DST-DBT-' + entryId + '-EX' }; }
function dbtExecDescription(e) {
  const amt = Number(String(e.amount == null ? '' : e.amount).replace(/[^0-9.\-]/g, '')) || 0;
  return 'Execute DBT ' + e.id + ': ' + [e.productCategory || 'Business', e.transactionType, amt ? '₹' + amt.toLocaleString('en-IN') : '']
    .filter(Boolean).join(' · ');
}
function dbtExecutionSync(entries) {
  if (!automationTaskOn('dbtExecution')) return 0;
  const list = Array.isArray(entries) ? entries : storeList('businessEntries');
  const tasks = storeList('tasks');
  const byId = new Map(tasks.filter((t) => t && t.id).map((t) => [t.id, t]));
  const done = businessDoneLabel();
  const now = new Date().toISOString();
  const day = (v) => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : '');
  const closed = (t) => t && (t.overallStatus === 'Completed' || t.overallStatus === 'Cancelled');
  let changed = 0;
  const set = (t, k, v) => { if (t[k] !== v) { t[k] = v; t.updatedAt = now; changed++; } };
  for (const e of list) {
    if (!e || !e.id || e.dbtRollup || (e.deletedAt && e.deleteHiddenAt && !byId.has(dbtExecTaskIds(e.id).parent))) continue;
    const ids = dbtExecTaskIds(e.id);
    const parent = byId.get(ids.parent), sub = byId.get(ids.sub);
    const exec = day(e.executionDate);
    /* the execution time (24-12-2026): the DBT's start and end, the sub-task's slot that day */
    const hhmm = (v) => { const m = /^(\d{1,2}):([0-5]\d)/.exec(String(v || '').trim()); return m && Number(m[1]) < 24 ? m[1].padStart(2, '0') + ':' + m[2] : ''; };
    const tStart = hhmm(e.executionStartTime), tEnd = hhmm(e.executionEndTime);
    const tKey = tStart && tEnd && tEnd > tStart ? tStart + '-' + tEnd : '';
    const gone = (!!e.deletedAt && !e.deleteHiddenAt) || /declin|reject|refus/i.test(String(e.status || ''));   // a delete still waiting for approval is not gone yet
    const isDone = !gone && e.status === done;
    if (!parent && !sub) {
      if (gone || isDone || !exec || exec < DBT_EXEC_TASKS_FROM || !e.createdBy) continue;
      const logged = day(e.loggedDate) || day(e.createdAt) || exec;
      const start = logged <= exec ? logged : exec;
      const base = { taskType: 'Execute DBT', clientId: e.clientId || '', leadId: e.leadId || '', assignTo: e.createdBy,
        urgencyLevel: 'High', overallStatus: 'Not Started', dbtEntryId: e.id, createdBy: e.createdBy, createdAt: now, autoCreated: 'dbtExecution' };
      const p = Object.assign({}, base, { id: ids.parent, assignedDate: start, dueDate: exec, description: dbtExecDescription(e) });
      const s2 = Object.assign({}, base, { id: ids.sub, parentTaskId: ids.parent, assignedDate: exec, dueDate: exec, dbtExecDate: exec,
        description: 'Execute on ' + exec + ' — ' + dbtExecDescription(e).replace(/^Execute /, '') },
        tKey ? { taskTime: tStart, taskEndTime: tEnd, dbtExecTime: tKey } : {});
      tasks.push(p, s2); byId.set(p.id, p); byId.set(s2.id, s2); changed += 2;
      continue;
    }
    for (const t of [parent, sub]) {
      if (!t || t.deletedAt || closed(t)) continue;
      if (gone) { set(t, 'overallStatus', 'Cancelled'); set(t, 'statusRemarks', 'The DBT entry ' + e.id + ' was ' + (e.deletedAt ? 'deleted' : 'declined') + '.'); continue; }
      if (isDone) { set(t, 'overallStatus', 'Completed'); if (!t.completedAt) set(t, 'completedAt', now); if (!t.completedBy) set(t, 'completedBy', t.assignTo || ''); continue; }
    }
    /* The execution date moved: the open sub-task goes to the new day (a day it was carried to by hand
       stays, until the execution date itself changes again). */
    if (!gone && !isDone && exec && sub && !sub.deletedAt && !closed(sub) && sub.dbtExecDate !== exec) {
      set(sub, 'assignedDate', exec); set(sub, 'dueDate', exec); set(sub, 'dbtExecDate', exec);
      set(sub, 'description', 'Execute on ' + exec + ' — ' + dbtExecDescription(e).replace(/^Execute /, ''));
      if (parent && !parent.deletedAt && !closed(parent)) {
        if (day(parent.assignedDate) > exec) set(parent, 'assignedDate', exec);
        set(parent, 'dueDate', exec);
      }
    }
    /* The execution time set or changed on the DBT: the open sub-task takes it (a time changed by hand on the
       sub-task stays, until the DBT's own time changes again). */
    if (!gone && !isDone && tKey && sub && !sub.deletedAt && !closed(sub) && sub.dbtExecTime !== tKey) {
      set(sub, 'taskTime', tStart); set(sub, 'taskEndTime', tEnd); set(sub, 'dbtExecTime', tKey);
    }
  }
  if (changed) { putList('tasks', tasks); writeToDisk(); }
  return changed;
}

// Leave: one active request per person per date. A new or changed request
// that is Pending or Approved must not overlap another Pending or Approved
// request of the same person. Rows already on the server count even when the
// page sending this write never saw them, so two requests sent at the same
// moment cannot both land. Untouched older rows are left as they are.
/* Attendance regularisation (26-12-2026, public/hr-policy.js): a new request is for yesterday or an earlier
   date — never today or a date to come — so no approval is ever raised for a day that cannot be regularised.
   Requests already on file are not looked at again. */
function regularizationGuard(before, after) {
  let old, next;
  try { old = JSON.parse(before || '[]'); next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(next)) return null;
  const known = new Set((Array.isArray(old) ? old : []).filter((r) => r && r.id).map((r) => r.id));
  const today = bizNow().date;
  for (const r of next) {
    if (!r || !r.id || known.has(r.id)) continue;
    const d = String(r.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return 'A regularisation request needs its date.';
    if (d >= today) return 'Attendance can be regularised only for yesterday or an earlier date, not ' + (d === today ? 'today' : d) + '.';
  }
  return null;
}
function leaveGuard(before, after) {
  let old, next;
  try { old = JSON.parse(before || '[]'); next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(next)) return null;
  const ACTIVE = ['Pending', 'Approved'];
  const day = (v) => String(v || '').slice(0, 10);
  const byId = new Map((Array.isArray(old) ? old : []).filter((r) => r && r.id).map((r) => [r.id, r]));
  const all = new Map(byId);
  next.forEach((r) => { if (r && r.id) all.set(r.id, r); });
  /* Cancelling: the request must say which dates went, those dates must be
     its own, and whatever is kept is written as requests that sit inside
     the original and on none of the cancelled dates. */
  const CANCELLED = ['Cancelled', 'Partially Cancelled'];
  const datesOf = (r) => {
    const out = [], d = new Date(day(r.from) + 'T00:00:00Z'), end = day(r.to || r.from);
    for (let i = 0; i < 400 && !isNaN(d) && d.toISOString().slice(0, 10) <= end; i++) {
      out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1);
    }
    return out;
  };
  for (const r of next) {
    if (!r || !r.id) continue;
    const was = byId.get(r.id);
    if (was && ACTIVE.indexOf(was.status) >= 0 && CANCELLED.indexOf(r.status) >= 0) {
      const c = r.cancellation || {};
      const own = datesOf(was);
      if (!Array.isArray(c.dates) || !c.dates.length) return 'A cancelled leave must say which dates were cancelled.';
      if (c.dates.some((d) => own.indexOf(day(d)) < 0)) return 'Only dates inside the leave itself can be cancelled.';
      const kept = own.filter((d) => c.dates.map(day).indexOf(d) < 0);
      if ((r.status === 'Cancelled') !== (kept.length === 0))
        return r.status === 'Cancelled' ? 'Some dates of this leave are still kept, so it is Partially Cancelled, not Cancelled.'
          : 'Every date of this leave was cancelled, so it is Cancelled, not Partially Cancelled.';
    }
    if (!was && r.remainderOf && ACTIVE.indexOf(r.status) >= 0) {
      const o = all.get(r.remainderOf);
      if (!o || CANCELLED.indexOf(o.status) < 0) return 'Kept dates can only follow a cancellation of the leave they belong to.';
      const own = datesOf(o), gone = ((o.cancellation || {}).dates || []).map(day);
      if (datesOf(r).some((d) => own.indexOf(d) < 0 || gone.indexOf(d) >= 0))
        return 'The kept dates must lie inside the original leave and not on a cancelled date.';
    }
  }
  /* Work is not delegated to somebody who has applied for leave on any of the same dates — Pending,
     Approved or Rejected (26-11-2026). Checked on a new request, so two people applying at once
     cannot both get through; older requests are not looked at again. */
  /* Casual Leave for a date already gone (26-12-2026, public/hr-policy.js): never sent for approval. A new
     request of that kind waiting on a manager is refused — the page records it instead as the HR policy says,
     Unpaid Leave or Absent. Leave history HR brings in (already decided) and Sick Leave are not touched. */
  const today = bizNow().date;
  for (const r of next) {
    if (!r || !r.id || byId.has(r.id) || r.status !== 'Pending' || !/casual/i.test(String(r.type || '')) || !r.from || day(r.from) >= today) continue;
    return 'Casual Leave cannot be sent for approval for a date that has passed (' + day(r.from) + '). By HR policy it is recorded as Unpaid Leave or Absent instead.';
  }
  const CLASHES = ['Pending', 'Approved', 'Rejected'];
  for (const r of next) {
    if (!r || !r.id || byId.has(r.id) || r.delegated !== 'Yes' || !r.handoverTo || !r.from) continue;
    const a1 = day(r.from), a2 = day(r.to || r.from);
    for (const o of all.values()) {
      if (!o || o.id === r.id || o.userId !== r.handoverTo || o.deletedAt || CLASHES.indexOf(o.status) < 0 || !o.from) continue;
      const b1 = day(o.from), b2 = day(o.to || o.from);
      if (a1 <= b2 && b1 <= a2)
        return 'The person chosen for your delegated work has applied for leave on ' + b1 + (b2 !== b1 ? ' to ' + b2 : '')
          + ' (' + o.status + '), which overlaps ' + a1 + (a2 !== a1 ? ' to ' + a2 : '') + '. Choose another colleague.';
    }
  }
  for (const r of next) {
    if (!r || !r.id || ACTIVE.indexOf(r.status) < 0 || !r.from) continue;
    const was = byId.get(r.id);
    if (was && was.status === r.status && day(was.from) === day(r.from) && day(was.to) === day(r.to)) continue;
    const a1 = day(r.from), a2 = day(r.to || r.from);
    for (const o of all.values()) {
      if (!o || o.id === r.id || o.userId !== r.userId || ACTIVE.indexOf(o.status) < 0 || !o.from) continue;
      const b1 = day(o.from), b2 = day(o.to || o.from);
      if (a1 <= b2 && b1 <= a2)
        return 'Leave is already ' + (o.status === 'Approved' ? 'approved' : 'requested') + ' for ' + b1
          + (b2 !== b1 ? ' to ' + b2 : '') + ', which overlaps ' + a1 + (a2 !== a1 ? ' to ' + a2 : '')
          + '. Choose dates that do not overlap, or cancel the earlier request first.';
    }
  }
  return null;
}

// Comp-off: one record per person per extra working day, so the same day
// can never be credited twice, and a decided record keeps the credit it was
// decided at. Untouched older rows are left as they are.
function compOffGuard(before, after) {
  let old, next;
  try { old = JSON.parse(before || '[]'); next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(next)) return null;
  const byId = new Map((Array.isArray(old) ? old : []).filter((r) => r && r.id).map((r) => [r.id, r]));
  const seen = new Map();
  for (const r of next) {
    if (!r || !r.id || !r.userId || !r.date) continue;
    const k = r.userId + '|' + String(r.date).slice(0, 10);
    if (seen.has(k)) return 'Comp-off for ' + String(r.date).slice(0, 10) + ' is already recorded. One day can be credited only once.';
    seen.set(k, r.id);
    const was = byId.get(r.id);
    if (was && ['Approved', 'Rejected'].indexOf(was.status) >= 0
        && (was.status !== r.status || Number(was.credit) !== Number(r.credit)))
      return 'This comp-off was already ' + was.status.toLowerCase() + ' and cannot be changed.';
  }
  return null;
}

// PUT /api/storage/:key  body: { value: "..." } -> { key, value }
/* A SAVE NEVER DROPS A RECORD IT DID NOT MEAN TO.

   The browser saves a store by sending the whole list it holds. A tab a
   moment behind — a colleague created a lead a minute ago and this tab has
   not read it yet — sent a list without that lead, and replacing the store
   with it deleted the lead. A read that failed was worse: the tab took the
   store for empty, and its next save sent back almost nothing. That is how
   records "deleted themselves".

   So a list of records is merged, not replaced: a record the server holds
   that is missing from what was sent is kept, unless the browser says it
   removed it (body.removed — the ids it had read and has taken out: a
   purge, a merge, a lead converted to a client). A reset or a restore,
   which really do mean "this and nothing else", says so with
   X-CRM-Replace. Edits to the same record are still the newest save's. */
/* =====================================================================
   SAVING WITHOUT OVERWRITING ANYBODY (changes 14-11-2026)

   A browser used to send a whole store — every lead, every client — on
   every save, and the server took its copy of every record. A tab that had
   missed an update (asleep in the background, its live connection dropped)
   then put its old copies back over newer ones the moment it saved
   anything at all: a lead qualified a minute earlier went back to "Ready
   for Qualification", an FQ result that had come in vanished.

   Two rules now, on the side that cannot be bypassed:

   1. A patch. A browser sends only what it changed — the records it added,
      and for each record it edited only the fields it edited — and the
      server applies those fields to the record as it holds it now. Fields
      nobody touched stay as they are, whoever changed them last. Two people
      editing different fields of one record both keep their change.

   2. A stamp. Every record carries _mt, set here whenever the record
      changes. A whole-store write (a tab still running the old page, a
      reset) whose copy of a record is older than the stored one does not
      replace it: the stored record is kept, and the tab is sent it.
   ===================================================================== */
/* ---- THE BUILD A PAGE WAS LOADED FROM (changes 16-11-2026) ----------
   A tab opened before an update keeps running the code it was opened
   with, and an old page saves the old way: whole lists, its own copies of
   every record. Left alone, one such tab — on a desk nobody has touched
   since last week — puts old stages and old values back over everybody's
   newer work every time it saves anything. So every page says which build
   it came from, and a save from any other build is refused: the page keeps
   its work, says so, and asks to be reloaded. */
const BUILD_ID = (() => {
  const h = crypto.createHash('sha1');
  ['server.js', 'public/index.html', 'public/client-import.js', 'public/multi-asset.js', 'public/cms-audit.js', 'public/field-detect.js', 'public/rms-conversion.js', 'public/client-merge.js', 'public/import-compare.js', 'public/book-aum.js', 'public/import-templates.js', 'public/import-management.js', 'public/marketing-creatives.js', 'public/systematic-plans.js', 'public/pagination.js', 'public/record-notes.js', 'public/skill-center.js', 'public/upskill.js', 'public/resources.js', 'public/custom-report.js', 'public/task-approvals.js', 'public/data-access.js', 'public/goal-mapping.js', 'public/ops-tasks.js', 'public/ops-incentive.js', 'public/hr-policy.js', 'public/portfolio-dup-audit.js', 'public/lng-move.js', 'public/upload-audit.js', 'public/nav-history.js', 'public/project-io.js', 'public/backup-recovery.js', 'public/qms-approval.js', 'public/goal-progress-map.js', 'public/dashboard-tabs.js', 'public/reonboard.js', 'public/project-dashboard.js', 'public/family-report.js', 'public/compliance-center.js', 'public/performance-tracker.js', 'public/meeting-frequency.js', 'public/rms-duplicates.js', 'public/adv-filter.js', 'public/skill-center.css', 'public/sdc-video-library.js', 'skill-center-server.js', 'lms-videos.js', 'client-docs-server.js', 'public/review/review-report.js', /* this copy's own */ 'public/boss-ui.js', 'public/boss-ui.css', 'public/rta-import.js', 'public/insurance-flow.js', 'public/boss-calls.js', 'public/boss-riya-chat.js', 'public/riya-voice-hud.js', 'public/riya-guard.js', 'boss-riya-bridge.js', 'endpoint-guard.js', 'sop-pdf-generator.js', 'public/ria-quartiles.js', 'public/appraisal-engine.js', 'access.js', 'chat.js', 'calls.js']
    .forEach((f) => { try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch (e) { /* a file that is not there is not part of the build */ } });
  return h.digest('hex').slice(0, 12);
})();
function buildRefusal(req) {
  if (process.env.CRM_BUILD_GATE === 'off') return null;
  const b = req.get('X-CRM-Build') || '';
  /* A page that knows its build carries it stamped in (sendPage) and says so.
     One that only asked the server is a copy from before 19-11-2026 that may
     be running older code than its answer: refused as outdated, reloaded. */
  if (b === BUILD_ID && req.get('X-CRM-Stamped') === '1') return null;
  return { error: 'outdated', reload: true, build: BUILD_ID,
    message: 'BOSS has been updated since this page was opened. Reload the page to keep saving — what you changed is kept and is sent once it has reloaded.' };
}

/* ---- EVERY CHANGE, KEPT (changes 16-11-2026) ---------------------------
   Every record a save changes, adds or removes is written to a history file
   next to the database — who, when, and for each field what it was and
   what it became; a removed record in full. Nothing in it is ever
   rewritten. It is what an administrator reads a record's earlier versions
   from, undoes a change with, and brings a deleted record back from. One
   file a month. */
const HISTORY_DIR = path.join(path.dirname(DB_FILE), 'history');
const HISTORY_SKIP = new Set(['auditLog', 'notifications', 'errorLog', 'apiReqLog', 'apiSyncRuns', 'settingsAudit',
  'automationExecutionLog', 'exportHistory', 'hrAttendance', 'changeLog']);
  const HISTORY_SKIP_PREFIX = /^(assetRows|assetFile|importReport|importFailed|queryFile|reviewFile|creativeFile|insCatalogueFile|cifFile|complianceFile)\./;
const HISTORY_QUIET_FIELDS = new Set(['_mt', 'updatedAt', 'updatedBy']);
function historyFile(d) { return path.join(HISTORY_DIR, (d || new Date()).toISOString().slice(0, 7) + '.jsonl'); }
function historyCap(v) { const t = JSON.stringify(v === undefined ? null : v); return t && t.length > 20000 ? '[' + t.length + ' characters — too large to keep in the history]' : v; }
function writeHistory(key, beforeText, afterValue, by, onlyIds, beforeParsed) {
  if (persister) persister.noteWriter(key, by);
  try {
    if (HISTORY_SKIP.has(key) || HISTORY_SKIP_PREFIX.test(key)) return;
    const before = beforeParsed !== undefined ? beforeParsed : parseOr(beforeText === undefined ? 'null' : beforeText, null);
    const at = new Date().toISOString();
    const lines = [];
    const entry = (o) => lines.push(JSON.stringify(Object.assign({ hid: at.replace(/\D/g, '').slice(0, 17) + '-' + crypto.randomBytes(3).toString('hex'), at, key, by: by || '' }, o)));
    if (Array.isArray(afterValue)) {
      const was = new Map();
      (Array.isArray(before) ? before : []).forEach((r) => { const k = rowKey(r); if (k !== null) was.set(k, r); });
      const now = new Set();
      afterValue.forEach((r) => {
        const k = rowKey(r); if (k === null) return;
        now.add(k);
        if (onlyIds && !onlyIds.has(k) && !was.has(k)) return;   // the stored row itself: nothing changed in it
        const old = was.get(k);
        if (!old) { if (Array.isArray(before)) entry({ id: k, op: 'add' }); return; }
        const fromV = {}, toV = {};
        new Set(Object.keys(old).concat(Object.keys(r))).forEach((f) => {
          if (HISTORY_QUIET_FIELDS.has(f)) return;
          if (JSON.stringify(old[f]) === JSON.stringify(r[f])) return;
          fromV[f] = historyCap(old[f] === undefined ? null : old[f]); toV[f] = historyCap(r[f] === undefined ? null : r[f]);
        });
        if (Object.keys(toV).length) entry({ id: k, op: 'update', before: fromV, after: toV });
      });
      was.forEach((old, k) => { if (!now.has(k)) entry({ id: k, op: 'remove', record: old }); });
    } else if (afterValue && typeof afterValue === 'object' && before && typeof before === 'object' && !Array.isArray(before)) {
      new Set(Object.keys(before).concat(Object.keys(afterValue))).forEach((f) => {
        if (JSON.stringify(before[f]) === JSON.stringify(afterValue[f])) return;
        entry({ id: f, op: 'update', before: { value: historyCap(before[f] === undefined ? null : before[f]) }, after: { value: historyCap(afterValue[f] === undefined ? null : afterValue[f]) } });
      });
    }
    if (!lines.length) return;
    fs.mkdirSync(HISTORY_DIR, { recursive: true });
    fs.appendFile(historyFile(), lines.join('\n') + '\n', (err) => { if (err) console.error('history not written', err.message); });
  } catch (e) { console.error('history', e && e.message); }
}
function readHistory(filter, limit) {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(HISTORY_DIR).filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort().reverse(); } catch (e) { return out; }
  for (const f of files.slice(0, 6)) {
    let text = '';
    try { text = fs.readFileSync(path.join(HISTORY_DIR, f), 'utf8'); } catch (e) { continue; }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      if (!lines[i]) continue;
      let e; try { e = JSON.parse(lines[i]); } catch (x) { continue; }
      if (filter(e)) out.push(e);
    }
    if (out.length >= limit) break;
  }
  return out;
}
/* A save that would take out many records at once is the shape a bug takes,
   not a person: refused unless the page says it means it (it asks first). */
const BULK_REMOVE_LIMIT = 20;

let mtLast = 0;
function nextMt() { const n = Date.now(); mtLast = n > mtLast ? n : mtLast + 1; return mtLast; }
function rowKey(r) { return r && typeof r === 'object' && r.id !== undefined && r.id !== null ? String(r.id) : null; }
function sameRow(a, b) {
  if (!a || !b) return false;
  const strip = (r) => { const o = Object.assign({}, r); delete o._mt; return JSON.stringify(o); };
  return strip(a) === strip(b);
}
/* Stamp the records that changed between two versions of a list. */
/* onlyIds (a patch's touched rows): every other row is the stored row itself,
   so it is not compared — comparing all of them, each turned into text twice,
   was most of a save's time on a large list (01-12-2026). */
function stampRows(beforeList, afterList, onlyIds) {
  if (!Array.isArray(afterList)) return afterList;
  const was = new Map();
  (Array.isArray(beforeList) ? beforeList : []).forEach((r) => { const k = rowKey(r); if (k !== null && (!onlyIds || onlyIds.has(k))) was.set(k, r); });
  const mt = nextMt();
  return afterList.map((r) => {
    const k = rowKey(r);
    if (k === null) return r;
    if (onlyIds && !onlyIds.has(k)) return r;
    const old = was.get(k);
    if (old && sameRow(old, r)) return old._mt !== undefined && r._mt !== old._mt ? Object.assign({}, r, { _mt: old._mt }) : r;
    return Object.assign({}, r, { _mt: mt });
  });
}
function parseOr(text, fallback) { try { const v = JSON.parse(text); return v === undefined ? fallback : v; } catch (e) { return fallback; } }
/* The stores whose save guards read the saved text (the PUT handler below): a patch to any other store is
   turned into text once, after stamping. */
const SAVE_GUARDED_TEXT = new Set(['hrAttendance', 'hrLearning', 'hrLeave', 'hrCompOff', 'hrRegularizations', 'tasks', 'clients']);
/* ONLY NEW ROWS, WRITTEN WITHOUT READING THE LIST (04-12-2026). On the live server every action adds an
   audit line to a 10 MB list, and each save parsed it, rebuilt it and turned it into text twice — about
   0.4 s with the server answering nobody, many times a minute. A save that only adds rows, none of whose
   ids is anywhere in the stored text (so none can already be there), is the stored text with the new rows
   stamped and put after it — byte for byte what the long way writes, and the same history lines. Anything
   else (a change, a removal, an id that might be there, a store with its own rules on save) goes the long
   way, as before. */
function appendOnlySave(key, before, patch) {
  if (SAVE_GUARDED_TEXT.has(key) || key === 'reviews' || key === 'docLinks' || key === 'config' || STAGE_FIELD[key]) return null;
  /* read after the write (08-12-2026): a new DBT entry makes its execution task, a slot blocked on a colleague's DWT is announced */
  if (key === 'businessEntries' || key === 'workActivities') return null;
  if (!patch || patch.kind !== 'rows' || patch.force) return null;
  if ((Array.isArray(patch.changes) && patch.changes.length) || (Array.isArray(patch.removed) && patch.removed.length)) return null;
  const adds = Array.isArray(patch.adds) ? patch.adds : [];
  /* each new id is looked for in the stored text: right for a few lines, not for a batch of thousands
     (a bulk import's audit lines) against a 45 MB log, which goes the ordinary way and reads the list once */
  if (adds.length > 50) return null;
  if (!adds.length || typeof before !== 'string' || before.length < 2 || before.charCodeAt(0) !== 91 || before.charCodeAt(before.length - 1) !== 93) return null;
  const ids = new Set();
  for (const r of adds) {
    const k = rowKey(r);
    if (k === null || ids.has(k)) return null;
    ids.add(k);
    if (before.indexOf('"id":' + JSON.stringify(k)) >= 0) return null;
    if (/^-?\d/.test(k) && before.indexOf('"id":' + k) >= 0) return null;   // stored as a number
  }
  const mt = nextMt();
  const rows = adds.map((r) => { const a = Object.assign({}, r); delete a._mt; a._mt = mt; return a; });
  const body = rows.map((r) => JSON.stringify(r)).join(',');
  return { text: before.length === 2 ? '[' + body + ']' : before.slice(0, -1) + ',' + body + ']', rows, ids };
}
/* THE LINES JUST ADDED TO A LOG, KEPT SO A TAB CAN BE SENT ONLY THOSE (11-12-2026).

   Every save writes an audit line, and every other open tab used to read
   the whole audit log back for it (45 MB on a firm-sized log), so the
   server spent its day sending the same log to everybody. The lines an
   append adds are kept here, up to TAIL_MAX of them, together with the
   store text they were added to. GET /api/storage-tail/:key?since=<mt>
   answers with the lines stamped after <mt>. If it cannot (the log was
   written some other way since, the server restarted, or <mt> is older
   than what is kept), it answers "reset" and the tab reads the whole log
   as before. */
const TAIL_KEYS = new Set(['auditLog']);
const TAIL_MAX = 5000;
const storeTail = new Map();      // key -> { since, rows, at }: every row stamped after `since` is in `rows`, while store[key] === at
function tailAppend(key, before, fast) {
  if (!TAIL_KEYS.has(key) || !fast || !fast.rows.length) return;
  let t = storeTail.get(key);
  if (!t || t.at !== before) t = { since: fast.rows[0]._mt - 1, rows: [], at: before };
  fast.rows.forEach((r) => t.rows.push(r));
  if (t.rows.length > TAIL_MAX) { const cut = t.rows.splice(0, t.rows.length - TAIL_MAX); t.since = cut[cut.length - 1]._mt; }
  t.at = fast.text;
  storeTail.set(key, t);
}
/* Apply a browser's patch to the store as the server holds it now. */
/* parsed: the stored text already parsed (shared — this copies the list and every row it changes, and
   never changes a row in it), or undefined to parse storedText here */
function applyStorePatch(storedText, patch, parsed) {
  let cur = storedText === undefined ? null : (parsed !== undefined && parsed !== null ? parsed : parseOr(storedText, undefined));
  if (cur === undefined) return { error: 'the stored value could not be read' };
  if (patch.kind === 'rows') {
    if (cur === null) cur = [];
    if (!Array.isArray(cur)) return { error: 'this store is not a list' };
    cur = cur.slice();
    const at = new Map();
    cur.forEach((r, i) => { const k = rowKey(r); if (k !== null) at.set(k, i); });
    const touched = new Set(), gone = [], conflicts = [];
    /* each touched row as it was before this patch (01-12-2026): the save stamps and records only
       these, so the stored list is not parsed a second time to find them */
    const oldRows = new Map();
    /* the same data in another field order is the same data (19-11-2026) */
    const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { if (v[k] !== undefined) o[k] = canon(v[k]); return o; }, {}) : v);
    const j = (v) => (v === undefined ? '\u0000none' : JSON.stringify(canon(v)));
    (Array.isArray(patch.changes) ? patch.changes : []).forEach((c) => {
      if (!c || c.id === undefined || c.id === null) return;
      const k = String(c.id), i = at.get(k);
      if (i === undefined) { gone.push(k); return; }      // removed meanwhile; an edit cannot bring it back
      /* A field somebody else changed after this browser read it, and that
         this save changes too: the save goes through, and the browser is
         told what the other person had, to review. */
      /* a save that does not say what it last knew still has its history lists merged, never replaced */
      const hasBase = !!(c.base && typeof c.base === 'object');
      {
        const has = new Set(hasBase ? (Array.isArray(c.baseHas) ? c.baseHas : Object.keys(c.base)) : []);
        const fields = Object.keys(c.set && typeof c.set === 'object' ? c.set : {}).concat(Array.isArray(c.unset) ? c.unset : []);
        fields.forEach((f) => {
          if (f === 'id' || f === '_mt' || HISTORY_QUIET_FIELDS.has(f) || /^(modifiedAt|modifiedBy|lastModified.*|lastActivity.*|lastSeen.*)$/.test(f)) return;
          const was = has.has(f) ? c.base[f] : undefined, now = cur[i][f];
          if (!hasBase && !/(^history$|History$)/.test(f)) return;
          const mine = c.set && Object.prototype.hasOwnProperty.call(c.set, f) ? c.set[f] : undefined;
          /* A history list both people added to is both of theirs: merged, never a clash. */
          if (/(^history$|History$|^notes$|^skipDates$)/.test(f) && Array.isArray(now) && Array.isArray(mine)) {
            const seen = new Set(mine.map((x) => JSON.stringify(x)));
            /* A history (stage history, assignment history …) is only ever added to: no screen takes an entry out.
               So an entry on file that the save lacks is kept even when the page had seen it — a page that kept
               its own older copy over a colleague's newer one (an unsaved move of its own) is not taking it out,
               and dropping it lost a colleague's Converted to RMS from the client's history (14-12-2026). Notes
               and skip dates can be taken out on purpose, so for them what the page had seen still counts. */
            const appendOnly = /(^history$|History$)/.test(f);
            const extra = now.filter((x) => !seen.has(JSON.stringify(x)) && (appendOnly || !(Array.isArray(was) && was.some((w) => JSON.stringify(w) === JSON.stringify(x)))));
            if (extra.length) { c.set[f] = mine.concat(extra); if (f !== 'notes' && f !== 'skipDates') c.set[f].sort((a, b) => String((a && a.at) || '').localeCompare(String((b && b.at) || ''))); }
            return;
          }
          if (j(now) !== j(was) && j(now) !== j(mine)) conflicts.push({ id: c.id, field: f, theirs: now, mine, base: was });
        });
      }
      const row = Object.assign({}, cur[i]);
      Object.entries(c.set && typeof c.set === 'object' ? c.set : {}).forEach(([f, v]) => { if (f !== 'id' && f !== '_mt') row[f] = v; });
      (Array.isArray(c.unset) ? c.unset : []).forEach((f) => { if (f !== 'id' && f !== '_mt') delete row[f]; });
      if (!oldRows.has(k)) oldRows.set(k, cur[i]);
      cur[i] = row; touched.add(k);
    });
    (Array.isArray(patch.adds) ? patch.adds : []).forEach((r) => {
      const k = rowKey(r); if (k === null) return;
      const add = Object.assign({}, r); delete add._mt;
      const i = at.get(k);
      if (i !== undefined) { if (!oldRows.has(k)) oldRows.set(k, cur[i]); cur[i] = Object.assign({}, cur[i], add); }
      else { at.set(k, cur.length); cur.push(add); }
      touched.add(k);
    });
    const rm = new Set((Array.isArray(patch.removed) ? patch.removed : []).map(String));
    if (rm.size) cur = cur.filter((r) => { const k = rowKey(r); if (k !== null && rm.has(k)) { if (!oldRows.has(k)) oldRows.set(k, r); return false; } return true; });
    return { value: cur, touched, gone, conflicts, oldRows };
  }
  if (patch.kind === 'obj') {
    if (cur === null) cur = {};
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return { error: 'this store is not a record' };
    cur = Object.assign({}, cur);
    Object.entries(patch.set && typeof patch.set === 'object' ? patch.set : {}).forEach(([f, v]) => { cur[f] = v; });
    (Array.isArray(patch.unset) ? patch.unset : []).forEach((f) => { delete cur[f]; });
    return { value: cur };
  }
  return { error: 'unknown patch' };
}
/* A whole-store write: a record whose copy is older than the stored one is
   not taken; the stored record stays. */
function keepNewerRows(storedText, incomingText) {
  const old = parseOr(storedText || '[]', null), next = parseOr(incomingText, null);
  if (!Array.isArray(old) || !Array.isArray(next)) return null;
  const was = new Map();
  old.forEach((r) => { const k = rowKey(r); if (k !== null) was.set(k, r); });
  const kept = [];
  const out = next.map((r) => {
    const k = rowKey(r); if (k === null) return r;
    const s = was.get(k);
    /* Judged only when the copy carries a stamp: a copy read before stamps
       existed (or built by hand) cannot be told old from new, and is taken
       as a whole write always was. */
    if (s && r._mt !== undefined && r._mt !== null && Number(s._mt || 0) > Number(r._mt) && !sameRow(s, r)) { kept.push(k); return s; }
    return r;
  });
  return kept.length ? { value: JSON.stringify(out), kept } : null;
}

/* RECORDS NOBODY'S SAVE MAY TAKE AWAY, AND STAGES THAT DO NOT GO BACK BY
   ACCIDENT (19-11-2026).

   A client's link was found "not valid any more" — on submitting, then on
   opening: a screen whose copy had drifted (an old copy of BOSS above all)
   sent the link as removed with an ordinary save. A link is a promise made to
   a client and a returned form is their answer: neither is removed by a save.
   A link is ended by marking it (status, revokedAt), which stays possible.

   And a client went back to "Awaiting for CIF" after it had reached Unit
   Allotted: a save from a screen that still showed the old stage carried the
   old stage. A stage moves only from the stage it is at now — a move made on
   a screen that saw another stage keeps everything else and leaves the stage
   where it is. */
const KEEP_ROWS = new Set(['docLinks', 'docSubmissions', 'hrLearning']);
/* A client link had no id — only its token — so every save of the list was
   a whole write, and the rule that keeps rows a person cannot see (an RM sees
   only their own clients' links) never applied to it: each RM sending a form
   wrote back only their own links and every other RM's clients found theirs
   "not valid any more". Every link now carries an id made from its token. */
function linkIds(list) {
  let n = 0;
  /* From a one-way fingerprint of the token, never the token itself: an id is
     shown and exported, and the token is the client's key to their form. */
  (Array.isArray(list) ? list : []).forEach((l) => { if (l && typeof l === 'object' && (l.id === undefined || l.id === null || l.id === '') && l.token) {
    l.id = 'DL-' + crypto.createHash('sha1').update('boss-link:' + l.token).digest('hex').slice(0, 16); n++; } });
  return n;
}
const STAGE_FIELD = { leads: 'status', clients: 'cmsStage', reviews: 'rmsStatus' };
function lastHistoryAt(row) {
  const h = row && Array.isArray(row.blueprintHistory) ? row.blueprintHistory : [];
  return h.reduce((m, e) => (e && e.at && String(e.at) > m ? String(e.at) : m), '');
}
/* BACK FROM CONVERTED TO RMS (15-12-2026). Asked: "when I click on Back it goes to Converted; I want Back to go
   to the step before". A converted client is not reopened by a save (26-11-2026), so the Back button on the
   last step moved the page and the server put the client straight back. A save may now take a client back
   off the final stage when it is that Back: the page's stage history holds every entry on file, and its
   newest entry is a Back move ("back": true) to the stage the save asks for, made after everything on file.
   A page that never saw the conversion still cannot undo it. */
function backFromFinal(now, set, sf) {
  const h = Array.isArray(set.blueprintHistory) ? set.blueprintHistory : null;
  if (!h || !h.length) return false;
  const hk = (e) => JSON.stringify([e && e.state, e && e.at, e && e.by]);
  const theirs = new Set(h.map(hk));
  if ((Array.isArray(now.blueprintHistory) ? now.blueprintHistory : []).some((e) => !theirs.has(hk(e)))) return false;
  const last = h.reduce((m, e) => (e && e.at && (!m || String(e.at) > String(m.at)) ? e : m), null);
  return !!(last && last.back === true && last.state === set[sf] && String(last.at) > lastHistoryAt(now));
}
/* A whole-list write (old code): a row's stage stands only if its own history
   ends in that stage, newer than anything the server holds. */
const FINAL_STAGE = { clients: 'convertedToRMS' };
function holdStages(key, storedText, incomingText) {
  const f = STAGE_FIELD[key];
  if (!f) return null;
  const old = parseOr(storedText || '[]', null), next = parseOr(incomingText, null);
  if (!Array.isArray(old) || !Array.isArray(next)) return null;
  const was = new Map(); old.forEach((r) => { const k = rowKey(r); if (k !== null) was.set(k, r); });
  const held = [];
  /* a stage held keeps the history on file with it (14-12-2026), and a history is only ever added to */
  const keepHist = (r, s0) => {
    const mine = Array.isArray(s0.blueprintHistory) ? s0.blueprintHistory : null;
    if (!mine) return;
    if (!Array.isArray(r.blueprintHistory)) { r.blueprintHistory = mine; return; }
    const seen = new Set(r.blueprintHistory.map((x) => JSON.stringify(x)));
    const lost = mine.filter((x) => !seen.has(JSON.stringify(x)));
    if (lost.length) r.blueprintHistory = r.blueprintHistory.concat(lost).sort((a, b) => String((a && a.at) || '').localeCompare(String((b && b.at) || '')));
  };
  let kept = 0;
  next.forEach((r) => {
    const k = rowKey(r), s0 = k === null ? null : was.get(k);
    if (!s0 || !r) return;
    if (r[f] === s0[f] || s0[f] === undefined) {
      const n0 = Array.isArray(r.blueprintHistory) ? r.blueprintHistory.length : -1;
      keepHist(r, s0);
      if ((Array.isArray(r.blueprintHistory) ? r.blueprintHistory.length : -1) !== n0) kept++;
      return;
    }
    if (FINAL_STAGE[key] && s0[f] === FINAL_STAGE[key] && !backFromFinal(s0, r, f)) { r[f] = s0[f]; r.blueprintHistory = s0.blueprintHistory; held.push(k); return; }
    const h = Array.isArray(r.blueprintHistory) ? r.blueprintHistory : [];
    const last = h.reduce((m, e) => (e && e.at && (!m || String(e.at) > String(m.at)) ? e : m), null);
    if (last && last.state === r[f] && String(last.at) > lastHistoryAt(s0)) { keepHist(r, s0); return; }
    r[f] = s0[f]; r.blueprintHistory = s0.blueprintHistory; held.push(k);
  });
  if (!held.length && kept) return { value: JSON.stringify(next), held };
  return held.length ? { value: JSON.stringify(next), held } : null;
}
/* A RECORD SENT AS NEW THAT IS ALREADY ON FILE DOES NOT TAKE ITS STAGE BACK (15-12-2026). Reported: "it
   is automatic return back previous stage — I want it to go back only when I click Back". A client sent to
   Awaiting for CIF was found at Client Created, with nothing on its timeline saying so. A save carries a
   record as an "add" when the page has no last-known copy of it (a save kept in the browser and sent again
   after a failed save or a reload, or a page whose copy of the list lost it), and an add was laid over the
   record on file whole: its stage, and its stage history, replaced by the page's old copy, with none of the
   checks a change goes through. Now an add whose id is already on file:
   - from a copy older than the one on file (its stamp, _mt, is older), and different: not taken at all;
     the page is told and shows the record as it is (the same rule as a whole-list write, keepNewerRows);
   - otherwise its other fields are taken, but its stage only when its own stage history holds every entry
     on file and ends in that stage, later than anything on file (the rule a whole-list write keeps,
     holdStages). A Back made on that page passes this; an old copy does not;
   - and a stage history (any …History list) is only added to, never replaced. */
function guardStageAdds(key, storedText, patch) {
  const f = STAGE_FIELD[key];
  const held = [];
  if (!f || !Array.isArray(patch.adds) || !patch.adds.length) return held;
  /* the stored rows from the shared parse when it is the stored text (15-12-2026); only read below */
  const onFile = storedText !== undefined && storedText === store[key]
    ? { get: (id) => storeRowById(key, id), size: storeRows(key).length }
    : new Map(parseOr(storedText || '[]', []).filter((x) => x && x.id !== undefined && x.id !== null).map((x) => [String(x.id), x]));
  if (!onFile.size) return held;
  const hk = (e) => JSON.stringify([e && e.state, e && e.at, e && e.by]);
  patch.adds = patch.adds.filter((r) => {
    const s0 = r && r.id !== undefined && r.id !== null ? onFile.get(String(r.id)) : null;
    if (!s0) return true;
    if (r._mt !== undefined && r._mt !== null && Number(s0._mt || 0) > Number(r._mt) && !sameRow(s0, r)) {
      held.push({ id: r.id, why: 'an older copy of a record on file is not saved over it', stage: s0[f] });
      return false;
    }
    Object.keys(r).forEach((k) => {
      if (!/(^history$|History$)/.test(k) || !Array.isArray(r[k]) || !Array.isArray(s0[k])) return;
      const seen = new Set(r[k].map((x) => JSON.stringify(x)));
      const lost = s0[k].filter((x) => !seen.has(JSON.stringify(x)));
      if (lost.length) r[k] = r[k].concat(lost).sort((a, b) => String((a && a.at) || '').localeCompare(String((b && b.at) || '')));
    });
    if (!Array.isArray(r.blueprintHistory) && Array.isArray(s0.blueprintHistory)) r.blueprintHistory = s0.blueprintHistory.slice();
    if (s0[f] === undefined || r[f] === s0[f]) return true;
    const mine = Array.isArray(r.blueprintHistory) ? r.blueprintHistory : [];
    const theirs = new Set(mine.map(hk));
    const hasAll = (Array.isArray(s0.blueprintHistory) ? s0.blueprintHistory : []).every((e) => theirs.has(hk(e)));
    const last = mine.reduce((m, e) => (e && e.at && (!m || String(e.at) > String(m.at)) ? e : m), null);
    const fin = FINAL_STAGE[key];
    const moves = hasAll && last && last.state === r[f] && String(last.at) > lastHistoryAt(s0)
      && !(fin && s0[f] === fin && !backFromFinal(s0, r, f));
    if (!moves) {
      r[f] = s0[f];
      /* entries for the move that was not taken are not added either */
      r.blueprintHistory = (Array.isArray(s0.blueprintHistory) ? s0.blueprintHistory : []).slice();
      held.push({ id: r.id, why: 'the stage had already moved on to ' + s0[f], stage: s0[f] });
    }
    return true;
  });
  return held;
}
/* ONE REVIEW PER CLIENT, REVIEW TYPE AND MEETING DATE (19-11-2026).

   The same client's review was on file two and three times over — same type,
   same meeting date — from separate screens or routes each making it. Any
   such copies on file are folded into one when the server starts: the most
   recently worked one stays, and takes any detail only a copy had; the copies
   go to the Recycle Bin (marked as merged, so they can be restored), and
   whatever named a copy (a task, a meeting, a link) names the one that stays.
   From then on a review identical to one on file is not added again, from any
   screen or route. */
const REVIEW_REF_STORES = ['tasks', 'meetings', 'communications', 'docLinks', 'docSubmissions', 'moms', 'callEntries', 'queries', 'reviewEdits', 'reviewReports', 'reviewHistory', 'recommendations'];
function reviewKey(r) {
  if (!r || typeof r !== 'object' || r.deletedAt || !r.clientId || !r.meetingDate) return null;
  return r.clientId + '|' + String(r.reviewType || 'Portfolio Review').trim().toLowerCase() + '|' + String(r.meetingDate).slice(0, 10);
}
function blankValue(v) { return v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length); }
/* DWT ITEMS REMOVED ON 02/03-12-2026 COME BACK (03-12-2026). Asked: "if any DWT is deleted yesterday due to
   changes, recover it". The one change that deleted DWT items was "Remove the extra" (02-12-2026): it marked a
   copy deleted with deleteReason "Copy of …". Every such item is put back, once (copyRestoredAt marks it, so an
   item removed again later stays removed). As a net, any DWT row the version history shows was taken out of the
   list outright on 2 or 3 December, and is not on file now, is added back from the copy the history kept. */
function restoreDwtRemoved() {
  const list = storeList('workActivities');
  if (!Array.isArray(list)) return 0;
  const now = new Date().toISOString();
  let n = 0;
  list.forEach((a) => {
    if (a && a.deletedAt && /^Copy of /.test(String(a.deleteReason || '')) && !a.copyRestoredAt) {
      a.restoredFrom = { deletedAt: a.deletedAt, deletedBy: a.deletedBy || '', deleteReason: a.deleteReason };
      delete a.deletedAt; delete a.deletedBy; delete a.deleteReason;
      a.copyRestoredAt = now; a.updatedAt = now; a.updatedBy = 'system';
      n++;
    }
  });
  /* the version history's copy of a row removed outright on 2–3 December */
  const have = new Set(list.filter((a) => a && a.id).map((a) => String(a.id)));
  const back = [];
  try {
    const file = path.join(HISTORY_DIR, '2026-12.jsonl');
    if (fs.existsSync(file)) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line) => {
        if (!line) return;
        let e; try { e = JSON.parse(line); } catch (x) { return; }
        if (!e || e.key !== 'workActivities' || e.op !== 'remove' || !e.record || !e.id) return;
        const day = String(e.at || '').slice(0, 10);
        if (day !== '2026-12-02' && day !== '2026-12-03') return;
        if (have.has(String(e.id))) return;
        const r = Object.assign({}, e.record, { restoredAt: now, restoredFrom: { removedAt: e.at, by: e.by || '' } });
        delete r.deletedAt;
        back.push(r); have.add(String(e.id));
      });
    }
  } catch (e) { console.error('DWT restore: history not read', e && e.message); }
  if (!n && !back.length) return 0;
  const before = store.workActivities;
  const next = list.concat(back);
  store.workActivities = JSON.stringify(next);
  writeHistory('workActivities', before, next, 'server / DWT items removed on 2–3 Dec restored');
  publishChange(['workActivities'], 'dwt-restore');
  console.log('DWT: ' + n + ' item(s) removed by "Remove the extra" restored, ' + back.length + ' removed outright put back.');
  return n + back.length;
}
/* CONVERTED TO RMS, WITH NOTHING SAYING WHEN (14-12-2026). Reported: a client converted today (the
   timeline says so: "Converted to RMS" by Akash Seth, 12:47) was at Converted to RMS in CMS and had a review in
   RMS, but was not in the CMS → RMS conversions report, which dates a conversion by the client's stage history.
   A colleague's save from a page that had not seen the conversion replaced the stage history: the server kept
   the stage (a finished journey is never reopened) but took that page's history, which had no conversion in it.
   That is fixed in the save itself; this puts the entry back for clients it already happened to, from the
   client's own activity log (Stage Change to Converted to RMS, or the Converted to RMS line), marked restored.
   A client with no such line is left as it is. Runs at start; a client it has put right is not looked at again. */
function restoreConversionHistory() {
  const list = storeList('clients');
  const lack = new Map();
  list.forEach((c) => {
    if (!c || c.deletedAt || c.cmsStage !== 'convertedToRMS') return;
    const h = Array.isArray(c.blueprintHistory) ? c.blueprintHistory : [];
    if (h.some((e) => e && e.state === 'convertedToRMS')) return;
    lack.set(String(c.id), c);
  });
  if (!lack.size) return 0;
  const found = new Map();
  storeList('auditLog').forEach((a) => {
    if (!a || a.module !== 'CMS' || !a.at || !lack.has(String(a.recordId))) return;
    const stage = Array.isArray(a.details) && a.details.some((d) => d && d.field === 'stage' && /converted to rms/i.test(String(d.newValue || '')));
    if (!stage && !/^Converted to RMS/i.test(String(a.action || ''))) return;
    const k = String(a.recordId), was = found.get(k);
    /* the latest Stage Change to it (the moment of the move); the Converted to RMS line, written just after, if there is none */
    if (!was || (stage && !was.stage) || (stage === was.stage && String(a.at) > String(was.at))) found.set(k, { at: String(a.at), by: a.by || '', action: a.action || '', stage });
  });
  if (!found.size) return 0;
  const before = store.clients, ids = new Set(), olds = [];
  const next = list.map((c) => {
    const f = c && found.get(String(c.id));
    if (!f) return c;
    olds.push(c); ids.add(String(c.id));
    const h = (Array.isArray(c.blueprintHistory) ? c.blueprintHistory : []).concat([{ state: 'convertedToRMS', at: f.at, by: f.by,
      via: 'Convert to RMS (restored from the activity log: ' + f.action + ')', restored: true }]);
    h.sort((a, b) => String((a && a.at) || '').localeCompare(String((b && b.at) || '')));
    return Object.assign({}, c, { blueprintHistory: h });
  });
  const stamped = stampRows(olds, next, ids);
  store.clients = JSON.stringify(stamped);
  writeHistory('clients', before, stamped, 'server / conversion history restored from the activity log', ids, olds);
  publishChange(['clients'], 'conversion-history');
  console.log('CMS: Converted to RMS put back on the stage history of ' + ids.size + ' client(s), from their activity log.');
  return ids.size;
}
/* A DECIDED DELETE IS SETTLED ON THE SERVER (31-12-2026). Reported: delete requests rejected on the Approvals
   page, yet the clients stayed out of the CMS list and its search — while the client page itself still opened
   by its id. Asking for a delete hides the record at once (deletedAt + deleteHiddenAt, see requestDelete in
   index.html); the decision then took the mark off from the deciding browser's own copy of the record and saved
   that copy. When that copy did not carry the mark — loaded before the request was made, or that store not
   loaded at all — nothing was sent, and the record stayed hidden on the server for good.
   So the server now settles it from the request itself: a record still hidden for a request that is no longer
   waiting is put as the decision says — Rejected or Withdrawn: the mark comes off and it is back where it was;
   Approved: it stays deleted and goes to the Recycle Bin like any approved delete. A record with another
   request still waiting is left alone. Only the hide a request made is touched: the row carries deleteHiddenAt
   (only requestDelete sets it), or its deletedAt is the very moment the request was made by that person.
   Runs at every start (fixing records already stuck) and a few seconds after delete requests are saved. */
function settleDeleteDecisions() {
  const reqs = storeList('deleteRequests').filter((q) => q && q.id && q.recordId && q.dbKey);
  if (!reqs.length) return 0;
  const byRec = new Map();
  reqs.forEach((q) => { const k = q.dbKey + '\u0000' + q.recordId; if (!byRec.has(k)) byRec.set(k, []); byRec.get(k).push(q); });
  const keys = Array.from(new Set(reqs.map((q) => q.dbKey))).filter((k) => store[k] !== undefined && /^[A-Za-z][\w.-]*$/.test(k));
  const now = new Date().toISOString();
  let total = 0;
  for (const key of keys) {
    const list = storeList(key);
    const olds = [], ids = new Set();
    for (const r of list) {
      if (!r || typeof r !== 'object' || !r.id || !r.deletedAt) continue;
      const qs = byRec.get(key + '\u0000' + r.id);
      if (!qs || qs.some((q) => q.status === 'Pending')) continue;
      const q = qs.find((x) => x.id === r.deleteRequestId)
        || qs.find((x) => x.at && x.at === r.deletedAt && (!r.deletedBy || r.deletedBy === x.requestedBy))
        || (r.deleteHiddenAt ? qs.slice().sort((a, b) => String(b.decidedAt || b.at || '').localeCompare(String(a.decidedAt || a.at || '')))[0] : null);
      if (!q) continue;
      const fromThisRequest = !!r.deleteHiddenAt || (q.at && q.at === r.deletedAt);
      if (!fromThisRequest) continue;
      const before = rowCopy(r);
      if (q.status === 'Rejected' || q.status === 'Withdrawn') {
        if (r.deleteApprovedBy && !r.deleteHiddenAt) continue;      // deleted with an approval: not this hide
        delete r.deletedAt; delete r.deletedBy; delete r.deleteHiddenAt; delete r.deleteRequestId; delete r.deleteApprovedBy;
      } else if (q.status === 'Approved') {
        if (!r.deleteHiddenAt && !r.deleteRequestId) continue;      // settled already
        delete r.deleteHiddenAt; delete r.deleteRequestId;
        if (!r.deleteApprovedBy) r.deleteApprovedBy = q.decidedBy || '';
        if (q.requestedBy) r.deletedBy = q.requestedBy;
      } else continue;
      r.updatedAt = now;
      olds.push(before); ids.add(String(r.id));
    }
    if (!ids.size) continue;
    const beforeText = store[key];
    const next = stampRows(olds, list, ids);
    store[key] = JSON.stringify(next);
    writeHistory(key, beforeText, next, 'server / delete request decided — record settled', ids, olds);
    publishChange([key], 'delete-settled');
    console.log('Delete requests: ' + ids.size + ' ' + key + ' record(s) settled as decided (' + Array.from(ids).slice(0, 5).join(', ') + (ids.size > 5 ? '…' : '') + ').');
    total += ids.size;
  }
  return total;
}
let _settleTimer = null;
function settleDeleteDecisionsSoon() {
  if (_settleTimer) clearTimeout(_settleTimer);
  /* the deciding browser saves the record itself right after the request: it is let land first */
  _settleTimer = setTimeout(() => { _settleTimer = null; try { if (settleDeleteDecisions()) writeToDisk(); } catch (e) { console.error('Settling delete decisions failed:', e && e.message); } }, 4000);
  if (_settleTimer.unref) _settleTimer.unref();
}
function mergeDuplicateReviews() {
  const list = storeList('reviews');
  const groups = new Map();
  list.forEach((r) => { if (r && r.mergedInto) return; const k = reviewKey(r); if (!k) return; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  /* The review's own record of work decides; the server's write stamp only breaks a tie. */
  const at = (r) => Math.max(Date.parse(r.updatedAt || '') || 0, Date.parse(r.modifiedAt || '') || 0, Date.parse(lastHistoryAt(r)) || 0, Date.parse(r.createdAt || '') || 0);
  const into = {}, now = new Date().toISOString();
  groups.forEach((rows) => {
    if (rows.length < 2) return;
    rows.sort((a, b) => at(b) - at(a) || (Number(b._mt) || 0) - (Number(a._mt) || 0) || JSON.stringify(b).length - JSON.stringify(a).length);
    const keep = rows[0];
    rows.slice(1).forEach((o) => {
      Object.keys(o).forEach((f) => { if (['id', '_mt', 'deletedAt', 'deletedBy', 'createdAt'].indexOf(f) < 0 && blankValue(keep[f]) && !blankValue(o[f])) keep[f] = o[f]; });
      o.deletedAt = now; o.deletedBy = 'system'; o.mergedInto = keep.id;
      o.deleteReason = 'Duplicate of ' + keep.id + ' (same client, review type and meeting date) — merged into it';
      into[o.id] = keep.id;
    });
  });
  const n = Object.keys(into).length;
  if (!n) return 0;
  putList('reviews', list);
  REVIEW_REF_STORES.forEach((key) => {
    if (store[key] === undefined) return;
    const rows = storeList(key);
    let hit = 0;
    rows.forEach((r) => {
      if (!r || typeof r !== 'object') return;
      if (r.reviewId && into[r.reviewId]) { r.reviewId = into[r.reviewId]; hit++; }
      if (r.recordModule === 'RMS' && r.recordId && into[r.recordId]) { r.recordId = into[r.recordId]; hit++; }
    });
    if (hit) putList(key, rows);
  });
  console.log('Reviews: ' + n + ' duplicate(s) merged into the review that stays (in the Recycle Bin, restorable).');
  return n;
}
/* ONE NAME PER BRANCH (19-11-2026).

   "Varanasi" and "Varanasi Branch" were two branches on every dashboard,
   filter and report though they are one office; so were Pune / Pune Branch
   and others. A branch is known by its name with the word "Branch" (or
   "Office"), capitals, spaces and punctuation set aside; the standard name is
   that one, without "Branch". At start the branch list keeps one name per
   branch and every record's branch is put to it (logs excepted — they say
   what was true when written); every save is put to it as well, so a
   variation cannot come back in. Nothing is removed: a record keeps every
   field and only its branch's spelling changes, each change in the history. */
function branchKey(n) { return String(n || '').toLowerCase().replace(/\b(branch|office)\b/g, ' ').replace(/[^a-z0-9]/g, ''); }
function branchTidy(n) {
  let t = String(n || '').replace(/\b(branch|office)\b/ig, ' ').replace(/\s+/g, ' ').trim();
  if (t && t === t.toLowerCase()) t = t.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  return t;
}
const branchCache = { text: null, map: null };
function branchMap() {
  if (branchCache.text === store.config && branchCache.map) return branchCache.map;
  const cfg = parseOr(store.config || '{}', {}) || {};
  const m = new Map();
  (Array.isArray(cfg.branches) ? cfg.branches : []).forEach((b) => { const k = branchKey(b); if (k && !m.has(k)) m.set(k, branchTidy(b)); });
  branchCache.text = store.config; branchCache.map = m;
  return m;
}
function canonBranch(v) {
  if (typeof v !== 'string' || !v.trim()) return v;
  const k = branchKey(v);
  if (!k) return v;
  return branchMap().get(k) || branchTidy(v);
}
function canonBranchList(list) {
  const seen = new Set(), out = [];
  (Array.isArray(list) ? list : []).forEach((b) => { if (typeof b !== 'string') { out.push(b); return; } const k = branchKey(b); if (!k || seen.has(k)) return; seen.add(k); out.push(branchTidy(b)); });
  return out;
}
const BRANCH_SKIP = /(Log|History|Runs|Queue|Audit)$|^notifications$|^errorLog$/;
function canonRowBranches(rows) {
  let n = 0;
  (Array.isArray(rows) ? rows : []).forEach((r) => { if (r && typeof r === 'object' && typeof r.branch === 'string') { const c = canonBranch(r.branch); if (c !== r.branch) { r.branch = c; n++; } } });
  return n;
}
function mergeBranches() {
  let total = 0;
  const cfg = parseOr(store.config || '{}', null);
  if (cfg && Array.isArray(cfg.branches)) {
    const next = canonBranchList(cfg.branches);
    if (JSON.stringify(next) !== JSON.stringify(cfg.branches)) {
      const before = store.config;
      cfg.branches = next;
      store.config = JSON.stringify(cfg);
      writeHistory('config', before, cfg, 'server / one name per branch');
      publishChange(['config'], 'branch-merge');
      total++;
    }
  }
  Object.keys(store).forEach((key) => {
    if (BRANCH_SKIP.test(key) || key === 'config') return;
    const t = store[key];
    if (typeof t !== 'string' || t.charAt(0) !== '[' || t.indexOf('"branch"') < 0) return;
    const rows = parseOr(t, null);
    if (!Array.isArray(rows)) return;
    const n = canonRowBranches(rows);
    if (n) { putList(key, rows); total += n; }
  });
  if (total) console.log('Branches: ' + total + ' name(s) put to one standard name per branch.');
  return total;
}
/* What a save would add that is a review already on file. */
function duplicateReviewAdds(storedText, adds) {
  const live = new Map();
  parseOr(storedText || '[]', []).forEach((r) => { const k = reviewKey(r); if (k && !live.has(k)) live.set(k, r.id); });
  const out = [];
  (adds || []).forEach((r) => { const k = reviewKey(r); if (!k) return; if (live.has(k) && live.get(k) !== r.id) out.push({ id: r.id, dupOf: live.get(k) }); else live.set(k, r.id); });
  return out;
}
function mergeRecordList(before, after, removed) {
  let old, next;
  try { old = JSON.parse(before || '[]'); next = JSON.parse(after); } catch (e) { return null; }
  if (!Array.isArray(old) || !Array.isArray(next)) return null;
  const sent = new Set(next.filter((r) => r && typeof r === 'object' && r.id !== undefined && r.id !== null).map((r) => String(r.id)));
  const gone = new Set((Array.isArray(removed) ? removed : []).map(String));
  const keep = old.filter((r) => r && typeof r === 'object' && r.id !== undefined && r.id !== null
    && !sent.has(String(r.id)) && !gone.has(String(r.id)));
  if (!keep.length) return null;
  return { value: JSON.stringify(next.concat(keep)), kept: keep.length };
}
/* ONE PAGE DOES AN AUTOMATIC STEP (14-12-2026). Several people working the same clients each have the
   page open, and an automatic step (a CIF that came back moves the client to Documents Verification) must
   happen once, straight away, from whichever of those pages sees it first — not only from the client's
   RM's page, with the rest waiting fifteen minutes. The first page to ask for a job gets it; any other
   page asking within the next two minutes is told no. In memory only: a restart forgets the claims, and
   the page still reads the client fresh before it moves, so the worst a restart does is let a second
   page check again. */
const autoClaims = new Map();
const AUTO_CLAIM_MS = 2 * 60000;
app.post('/api/claim', checkApiKey, (req, res) => {
  const name = String((req.body || {}).name || '').slice(0, 200);
  if (!/^[a-z]+:[A-Za-z0-9_-]+$/.test(name)) return res.status(400).json({ error: 'bad claim name' });
  const now = Date.now();
  for (const [k, v] of autoClaims) if (now - v.at > AUTO_CLAIM_MS) autoClaims.delete(k);
  const who = ((signedInUser(req) || {}).email || '') + '|' + String((req.body || {}).tab || '');
  const held = autoClaims.get(name);
  if (held && held.who !== who) return res.json({ granted: false });
  autoClaims.set(name, { who, at: now });
  res.json({ granted: true });
});
app.get('/api/build', checkApiKey, (req, res) => { res.set('Cache-Control', 'no-store').json({ build: BUILD_ID }); });
app.put('/api/storage/:key', checkApiKey, (req, res) => {
  const stale = buildRefusal(req);
  if (stale) return res.status(409).json(stale);
  /* SKILL DEVELOPMENT CENTER (01-12-2026, from the FreedomLifex build).
     The video library is written by its own endpoints (lms-videos.js) and
     nothing else — only an admin restoring a backup may write it whole. */
  if (req.params.key === 'lmsVideos' && !(((signedInUser(req) || {}).role === 'admin') && req.get('X-CRM-Replace') === '1')) {
    console.warn('refused: ' + ((signedInUser(req) || {}).email || '?') + ' wrote lmsVideos directly');
    return res.status(403).json({ error: 'Videos are added and removed in Setup › Skill Development Center › Video Library.', refused: true });
  }
  /* Lesson progress: each person writes their own rows only (userId); an admin may write any. */
  if (req.params.key === 'sdcProgress' && (signedInUser(req) || {}).role !== 'admin') {
    const m = sdcServer.memberOf(signedInUser(req));
    const mineId = m ? m.id : null;
    const cur = storeList('sdcProgress');
    const ownerOf = (id) => { const r = cur.find((x) => x && String(x.id) === String(id)); return r ? r.userId : undefined; };
    const p = (req.body || {}).patch;
    let foreign = false;
    if (p && p.kind === 'rows') {
      (p.adds || []).forEach((r) => { if (!r || r.userId !== mineId || (ownerOf(r.id) !== undefined && ownerOf(r.id) !== mineId)) foreign = true; });
      (p.changes || []).forEach((c) => { const o = ownerOf(c && c.id); if (o !== undefined && o !== mineId) foreign = true; if (c && c.set && 'userId' in c.set && c.set.userId !== mineId) foreign = true; });
      (p.removed || []).forEach((id) => { const o = ownerOf(id); if (o !== undefined && o !== mineId) foreign = true; });
    } else if (typeof (req.body || {}).value === 'string') {
      // A whole-list save keeps everybody else's rows as they are and takes only this person's.
      let incoming = []; try { incoming = JSON.parse(req.body.value); } catch (e) { incoming = []; }
      if (!Array.isArray(incoming)) incoming = [];
      req.body.value = JSON.stringify(cur.filter((r) => r && r.userId !== mineId).concat(incoming.filter((r) => r && r.userId === mineId)));
    }
    if (foreign) return res.status(403).json({ error: 'You can only record your own progress.', refused: true });
  }
  // Assignment results are written by the server when an assignment is graded
  // (skill-center-server.js), never by a page — only an admin may correct one.
  if (req.params.key === 'sdcResults' && !((signedInUser(req) || {}).role === 'admin'))
    return res.status(403).json({ error: 'Assignment results are recorded by BOSS when an assignment is submitted.', refused: true });
  // The course library is written by admins and course managers only (skill-center-server.js).
  if (req.params.key === 'sdcCourses' && !sdcServer.mayManage(signedInUser(req)))
    return res.status(403).json({ error: 'Only an admin or a course manager can change the course library.', refused: true });
  // Late-arrival notices are recorded by the server when it sends them (lateArrivalAlerts), never by a page.
  if (req.params.key === 'hrLateAlerts' && !((signedInUser(req) || {}).role === 'admin'))
    return res.status(403).json({ error: 'Late-arrival notices are recorded by BOSS when they are sent.', refused: true });
  /* Audit Mode (12-12-2026, public/cms-audit.js): one setting that narrows what every user sees to the
     platforms under audit. Only an administrator turns it on, changes or resets it. */
  if (req.params.key === 'auditMode' && !access.isAdminUser(signedInUser(req))) {
    console.warn('refused: ' + ((signedInUser(req) || {}).email || '?') + ' wrote auditMode');
    return res.status(403).json({ error: 'Only an administrator can change Audit Mode.', refused: true });
  }
  // Client documents (08-12-2026) are stored in OneDrive by the server; their notes are written only there.
  if (/^cifFile\./.test(req.params.key))
    return res.status(403).json({ error: 'Documents are uploaded through the client\'s Documents (they are stored in OneDrive).', refused: true });
  let { value } = req.body || {};
  let patch = (req.body || {}).patch;
  /* every save keeps to one name per branch */
  if (req.params.key === 'config') {
    if (patch && patch.kind === 'obj' && patch.set && Array.isArray(patch.set.branches)) patch.set.branches = canonBranchList(patch.set.branches);
    if (typeof value === 'string') { const c = parseOr(value, null); if (c && Array.isArray(c.branches)) { c.branches = canonBranchList(c.branches); value = JSON.stringify(c); } }
  } else if (!BRANCH_SKIP.test(req.params.key)) {
    if (patch && patch.kind === 'rows') {
      canonRowBranches(patch.adds);
      (Array.isArray(patch.changes) ? patch.changes : []).forEach((c) => { if (c && c.set && typeof c.set.branch === 'string') c.set.branch = canonBranch(c.set.branch); });
    }
    if (typeof value === 'string' && value.indexOf('"branch"') >= 0) { const inc = parseOr(value, null); if (Array.isArray(inc) && canonRowBranches(inc)) value = JSON.stringify(inc); }
  }
  if (req.params.key === 'importHistory') {
    if (typeof value === 'string') { const inc = parseOr(value, null); if (Array.isArray(inc) && importHistoryIds(inc)) value = JSON.stringify(inc); }
    if (patch && typeof patch === 'object' && Array.isArray(patch.adds)) importHistoryIds(patch.adds);
  }
  if (req.params.key === 'docLinks') {
    if (typeof value === 'string') { const inc = parseOr(value, null); if (Array.isArray(inc) && linkIds(inc)) value = JSON.stringify(inc); }
    if (patch && typeof patch === 'object' && Array.isArray(patch.adds)) linkIds(patch.adds);
  }
  const before = store[req.params.key];
  let merged = 0, touched = null, gone = [], keptStale = [], conflicts = [];
  /* the list a patch produced, while nothing after it has changed it: read once, not parsed again */
  let patchedList = null, patchedText = null, patchedOld = null;
  /* Only what this person may change goes through; the rest is left as it
     is and said back, so the page can put its copy right. */
  const guard = access.guardWrite(signedInUser(req), req.params.key, before, patch && typeof patch === 'object' ? patch : null,
    value, Array.isArray((req.body || {}).removed) ? req.body.removed.slice() : null);
  const denied = guard.denied || [];
  if (patch && typeof patch === 'object') patch = guard.patch;
  else { value = guard.value; if (guard.removed) req.body.removed = guard.removed; }
  if (denied.length) console.warn('access: ' + ((signedInUser(req) || {}).email || '?') + ' — ' + denied.length + ' change(s) to ' + req.params.key + ' refused: ' + denied.slice(0, 3).map((d) => d.id + ' (' + d.why + ')').join('; '));
  /* Logs and histories drop their oldest entries by design; the guard is for
     records people work on. */
  const bulkOk = req.get('X-CRM-Bulk-Remove') === '1' || req.get('X-CRM-Replace') === '1'
    || HISTORY_SKIP.has(req.params.key) || HISTORY_SKIP_PREFIX.test(req.params.key) || /(Log|History|Runs|Queue)$/.test(req.params.key);
  if (patch && typeof patch === 'object') {
    if (!bulkOk && patch.kind === 'rows' && Array.isArray(patch.removed) && patch.removed.length > BULK_REMOVE_LIMIT) {
      return res.status(409).json({ error: 'bulk-remove', count: patch.removed.length,
        message: 'This save would permanently remove ' + patch.removed.length + ' records from ' + req.params.key + ' at once.' });
    }
    if (KEEP_ROWS.has(req.params.key) && req.get('X-CRM-Replace') !== '1' && Array.isArray(patch.removed) && patch.removed.length) {
      patch.removed.forEach((id) => denied.push({ id, why: 'a client link or a returned form is not removed by a save', quiet: true }));
      patch.removed = [];
    }
    if (req.params.key === 'reviews' && Array.isArray(patch.adds) && patch.adds.length) {
      const dup = duplicateReviewAdds(before, patch.adds);
      if (dup.length) {
        const ids = new Set(dup.map((d) => String(d.id)));
        patch.adds = patch.adds.filter((r) => !ids.has(String(r && r.id)));
        dup.forEach((d) => denied.push({ id: d.id, why: 'the same review (client, type and meeting date) is already on file as ' + d.dupOf, quiet: true, dupOf: d.dupOf }));
      }
    }
    const sf = STAGE_FIELD[req.params.key];
    if (sf && Array.isArray(patch.adds) && patch.adds.length) {
      const held = guardStageAdds(req.params.key, before, patch);
      held.forEach((h) => denied.push(Object.assign({ quiet: true }, h)));
    }
    if (sf && Array.isArray(patch.changes)) {
      /* the rows on file, from the shared parse (15-12-2026: parsing the 6 MB client list here was part of every
         client save's second on the live server); only read */
      const nowRows = before !== undefined && before === store[req.params.key]
        ? { get: (id) => storeRowById(req.params.key, id) }
        : new Map(parseOr(before || '[]', []).filter((x) => x && x.id !== undefined).map((x) => [String(x.id), x]));
      patch.changes.forEach((c) => {
        /* A stage is moved, never blanked: a record without one reads as the
           first step of the journey (19-11-2026). */
        if (c && Array.isArray(c.unset) && c.unset.indexOf(sf) >= 0) {
          const now0 = nowRows.get(String(c.id));
          if (now0 && now0[sf]) { c.unset = c.unset.filter((f) => f !== sf); denied.push({ id: c.id, why: 'a stage is not cleared by a save', quiet: true }); }
        }
        if (c && c.set && Object.prototype.hasOwnProperty.call(c.set, sf) && (c.set[sf] === '' || c.set[sf] === null)) {
          const now1 = nowRows.get(String(c.id));
          if (now1 && now1[sf]) { delete c.set[sf]; denied.push({ id: c.id, why: 'a stage is not cleared by a save', quiet: true }); }
        }
        if (!c || !c.set || !Object.prototype.hasOwnProperty.call(c.set, sf)) return;
        const now = nowRows.get(String(c.id));
        /* A finished journey is not reopened by a save (26-11-2026): a client converted to RMS stays converted. */
        const fin = FINAL_STAGE[req.params.key];
        if (fin && now && now[sf] === fin && c.set[sf] !== fin && !backFromFinal(now, c.set, sf)) {
          /* and not its stage history either (14-12-2026): that page never saw the conversion, so its history
             has no entry for it, and taking it left the client at Converted to RMS with nothing saying when —
             missing from the conversions report. The history on file stays as it is. */
          delete c.set[sf]; delete c.set.blueprintHistory;
          if (c.base) { delete c.base[sf]; delete c.base.blueprintHistory; }
          denied.push({ id: c.id, why: 'the client is already converted to RMS', quiet: true });
          return;
        }
        if (!now || now[sf] === undefined || now[sf] === c.set[sf]) return;
        /* A STAGE MOVES ONLY ON TOP OF THE HISTORY ON FILE (09-12-2026). Reported again and again: a client
           moved on (skipped to Unit Allotted) went back by itself to an earlier step, with nothing on its
           timeline saying so. A page held an older stage move it had never saved; when a colleague's change
           was read in, that unsaved move was kept and the page's "last known" copy moved to the server's —
           so the next save of the client list, made for any client, sent the old stage with a base that
           matched, and the check below took it for a real move. Whatever "last known" copy a page sends, a
           stage change now stands only when the page's stage history holds every entry the server's does:
           a page that never saw the later moves cannot undo them. */
        const hist = now.blueprintHistory;
        if (Array.isArray(hist) && hist.length && Array.isArray(c.set.blueprintHistory)) {
          const hk = (e) => JSON.stringify([e && e.state, e && e.at, e && e.by]);
          const theirs = new Set(c.set.blueprintHistory.map(hk));
          if (hist.some((e) => !theirs.has(hk(e)))) {
            delete c.set[sf]; delete c.set.blueprintHistory;
            if (c.base) { delete c.base[sf]; delete c.base.blueprintHistory; }
            denied.push({ id: c.id, why: 'the stage had already moved on to ' + now[sf], quiet: true, stage: now[sf] });
            return;
          }
        }
        const knew = c.base && (Array.isArray(c.baseHas) ? c.baseHas.indexOf(sf) >= 0 : Object.prototype.hasOwnProperty.call(c.base, sf)) ? c.base[sf] : undefined;
        if (knew === now[sf]) return;                          // moved from the stage it is at: a real move
        /* A MOVE NEWER THAN EVERYTHING ON FILE STANDS (21-12-2026). Asked: "if at the merging time one is converted
           CMS to RMS, then after merging it is also converted". A merge keeps the stage furthest along and writes it
           with every record's stage history, ending in an entry for the stage kept. Made from a page whose last-known
           copy of the client was a step behind the server's, it was refused here — the client stayed at the
           duplicate's step although the other record had been converted. The rule a whole-list write keeps
           (holdStages) holds here too: a page whose stage history has every entry on file (checked above) and ends
           in the stage it asks for, later than anything on file, made that move after every move the server knows. */
        {
          const mine = Array.isArray(c.set.blueprintHistory) ? c.set.blueprintHistory : null;
          const last = mine && mine.reduce((m, e) => (e && e.at && (!m || String(e.at) > String(m.at)) ? e : m), null);
          if (last && last.state === c.set[sf] && String(last.at) > lastHistoryAt(now)) return;
        }
        /* AND NOT THE MOVE'S HISTORY EITHER (20-12-2026). Reported: "the process is again go back in previous
           step". A client's timeline said Converted to RMS (15 Dec) while the client stood at an earlier step,
           and was worked on from there. A stage move refused here because the page's last-known stage was not the
           one on file kept the page's stage history all the same — with the entry for the move that was not
           made. The timeline then claimed a stage the client never reached, and the stage looked to have gone
           back by itself. The history on file stays as it is, as every other refusal above already does. */
        delete c.set[sf]; delete c.set.blueprintHistory;
        if (c.base) { delete c.base[sf]; delete c.base.blueprintHistory; }
        denied.push({ id: c.id, why: 'the stage had already moved on to ' + now[sf], quiet: true, stage: now[sf] });
      });
    }
    /* A save that only adds new rows at the end — every audit line, notification, communication —
       is written without reading the stored list (04-12-2026; see appendOnlySave). */
    const fast = appendOnlySave(req.params.key, before, patch);
    if (fast) {
      store[req.params.key] = fast.text;
      tailAppend(req.params.key, before, fast);
      writeToDisk();
      writeHistory(req.params.key, before, fast.rows, (signedInUser(req) || {}).email || 'browser', fast.ids, []);
      publishChange([req.params.key], req.get('X-Client-Id') || '');
      return res.json({ key: req.params.key, ok: true, rows: fast.rows, gone: [], kept: [], merged: 0, conflicts: [], denied });
    }
    /* Only what the browser changed, applied to the store as it is now. */
    const r = applyStorePatch(before, patch, before !== undefined && before === store[req.params.key] ? access.parsed(req.params.key) : undefined);
    if (r.error) return res.status(409).json({ error: r.error });
    /* Somebody else changed a field this save changes too: nothing is written
       until the person saving has seen both and chosen. */
    if (r.conflicts && r.conflicts.length && !patch.force) {
      const ids = new Set(r.conflicts.map((c) => String(c.id)));
      const current = parseOr(before || '[]', []).filter((x) => x && ids.has(String(x.id)));
      return res.status(409).json({ error: 'conflict', conflicts: r.conflicts, rows: current });
    }
    /* turned into text once, at the end — unless a guard below reads the text (04-12-2026: it was done twice) */
    /* clients: its guard reads the rows themselves (clientsGuardPatch), so the list is not turned into text here */
    value = SAVE_GUARDED_TEXT.has(req.params.key) && req.params.key !== 'clients' ? JSON.stringify(r.value) : r.value;
    patchedList = r.value; patchedText = value; patchedOld = r.oldRows || null;
    touched = r.touched || null; gone = r.gone || []; conflicts = r.conflicts || [];
  } else {
    if (typeof value !== 'string') return res.status(400).json({ error: 'body.value must be a string (the CRM already JSON.stringifies before sending)' });
    if (req.get('X-CRM-Replace') !== '1' && before !== undefined) {
      const k = keepNewerRows(before, value);
      if (k) { value = k.value; keptStale = k.kept; }
      if (req.params.key === 'reviews') {
        const inc = parseOr(value, null);
        if (Array.isArray(inc)) {
          const had = new Set(parseOr(before || '[]', []).map((r) => r && String(r.id)));
          const dup = duplicateReviewAdds(before, inc.filter((r) => r && !had.has(String(r.id))));
          if (dup.length) {
            const ids = new Set(dup.map((d) => String(d.id)));
            value = JSON.stringify(inc.filter((r) => !(r && ids.has(String(r.id)))));
            dup.forEach((d) => denied.push({ id: d.id, why: 'the same review is already on file as ' + d.dupOf, quiet: true, dupOf: d.dupOf }));
          }
        }
      }
      const hs = holdStages(req.params.key, before, value);
      if (hs) { value = hs.value; hs.held.forEach((id) => denied.push({ id, why: 'the stage had already moved on', quiet: true })); }
      if (KEEP_ROWS.has(req.params.key) && Array.isArray((req.body || {}).removed)) req.body.removed = [];
      const removing = Array.isArray((req.body || {}).removed) ? req.body.removed.length : 0;
      if (!bulkOk && removing > BULK_REMOVE_LIMIT) {
        return res.status(409).json({ error: 'bulk-remove', count: removing,
          message: 'This save would permanently remove ' + removing + ' records from ' + req.params.key + ' at once.' });
      }
      const m = mergeRecordList(before, value, (req.body || {}).removed);
      if (m) { value = m.value; merged = m.kept; }
    }
  }
  if (req.params.key === 'hrAttendance') {
    const wrong = attendanceGuard(store.hrAttendance, value);
    if (wrong) return res.status(409).json({ error: 'attendance is append-only: ' + wrong });
    const refused = attendanceRulesGuard(store.hrAttendance, value);
    if (refused) return res.status(409).json({ error: refused });
  }
  if (req.params.key === 'hrLearning') {
    const wrong = learningGuard(store.hrLearning, value, memberOfUser(signedInUser(req)));
    if (wrong) return res.status(422).json({ error: wrong });
  }
  if (req.params.key === 'hrLeave') {
    const wrong = leaveGuard(store.hrLeave, value);
    if (wrong) return res.status(422).json({ error: wrong });
  }
  if (req.params.key === 'hrRegularizations') {
    const wrong = regularizationGuard(store.hrRegularizations, value);
    if (wrong) return res.status(422).json({ error: wrong });
  }
  if (req.params.key === 'hrCompOff') {
    const wrong = compOffGuard(store.hrCompOff, value);
    if (wrong) return res.status(422).json({ error: wrong });
  }
  if (req.params.key === 'tasks') {
    const form = String(req.get('X-CRM-Form') || '');
    const wrong = tasksGuard(store.tasks, value, memberOfUser(signedInUser(req)), form === 'dst' || form.startsWith('dst:'), form.startsWith('dst:') ? form.slice(4) : '');
    if (wrong) return res.status(422).json({ error: wrong });
  }
  if (req.params.key === 'clients' && Array.isArray(patchedList) && touched && patchedOld && value === patchedList) {
    const checked = clientsGuardPatch(patchedList, patchedOld, touched, req.get('X-CRM-Form') === 'client');
    if (checked.problems) return res.status(422).json({ error: 'Not saved: ' + checked.problems.slice(0, 5).join(' '), problems: checked.problems });
  } else if (req.params.key === 'clients') {
    if (typeof value !== 'string') { value = JSON.stringify(value); patchedText = value; }
    const checked = clientsGuard(store.clients, value, req.get('X-CRM-Form') === 'client');
    if (checked && checked.problems) {
      const wrong = checked.problems;
      return res.status(422).json({ error: 'Not saved: ' + wrong.slice(0, 5).join(' '), problems: wrong });
    }
    if (checked) value = checked.value;
  }
  /* Every record that changed is stamped. */
  /* A task that reached Completed without saying who completed it gets it
     here, once, from the save that completed it — not from whichever
     colleague's screen next saved the list (19-11-2026). */
  if (req.params.key === 'tasks') {
    const tl = parseOr(value, null);
    if (Array.isArray(tl)) {
      const who = (memberOfUser(signedInUser(req)) || {}).id || '';
      let hit = 0;
      tl.forEach((t) => { if (t && t.overallStatus === 'Completed' && !t.completedBy && !t.deletedAt) { t.completedBy = t.assignTo || who; if (!t.completedMarkedBy) t.completedMarkedBy = who; if (!t.completedAt) t.completedAt = new Date().toISOString(); hit++; } });
      if (hit) value = JSON.stringify(tl);
    }
  }
  /* A slot blocked on a colleague's DWT names who blocked it from the account that saved it, never
     from what the page says (08-12-2026). */
  let dwtBlockedNew = [];
  if (req.params.key === 'workActivities') {
    const asText = typeof value === 'string';
    const wl = asText ? parseOr(value, null) : value;
    if (Array.isArray(wl)) {
      const had = new Set(parseOr(before || '[]', []).filter((r) => r && r.id).map((r) => r.id));
      const who = (memberOfUser(signedInUser(req)) || {}).id || '';
      let hit = 0;
      wl.forEach((a) => {
        if (!a || !a.id || had.has(a.id) || a.sourceType !== 'blocked') return;
        if (who && a.blockedBy !== who) { a.blockedBy = who; hit++; }
        if (!a.deletedAt && a.userId && a.userId !== a.blockedBy) dwtBlockedNew.push(a);
      });
      if (hit && asText) value = JSON.stringify(wl);
    }
  }
  const untouchedSincePatch = patchedList && value === patchedText;
  const finalList = untouchedSincePatch ? patchedList : parseOr(value, null);
  if (Array.isArray(finalList)) {
    /* Only a patch nothing changed afterwards (no guard rewrote other rows) may skip the untouched rows. */
    const onlyIds = untouchedSincePatch && touched && patchedOld ? touched : null;
    /* with onlyIds, the rows that changed as they were is all stamping and the history need */
    const beforeList = onlyIds ? Array.from(patchedOld.values()) : parseOr(before || '[]', []);
    const stamped = stampRows(beforeList, finalList, onlyIds);
    value = JSON.stringify(stamped);
    store[req.params.key] = value;
    writeToDisk();
    writeHistory(req.params.key, before, stamped, (signedInUser(req) || {}).email || 'browser', onlyIds, before !== undefined && Array.isArray(beforeList) ? beforeList : undefined);
    /* What the tab needs back: the records it touched as they now stand,
       and any it does not hold the server's version of. */
    let sent = null;
    if (!patch) { const inc = parseOr((req.body || {}).value, null); if (Array.isArray(inc)) { sent = new Map(); inc.forEach((r) => { const k = rowKey(r); if (k !== null) sent.set(k, r); }); } }
    const rows = stamped.filter((r) => {
      const k = rowKey(r); if (k === null) return false;
      if (touched) return touched.has(k);
      if (!sent) return false;
      const mine = sent.get(k);
      return !mine || mine._mt !== r._mt || !sameRow(mine, r);
    });
    publishChange([req.params.key], (merged || keptStale.length) ? '' : (req.get('X-Client-Id') || ''));
    if (dwtBlockedNew.length) dwtBlockedNotify(dwtBlockedNew);
    if (req.params.key === 'businessEntries') { try { dbtExecutionSync(); } catch (e) { console.error('DBT execution tasks', e.message); } }
    if (req.params.key === 'deleteRequests') settleDeleteDecisionsSoon();
    return res.json({ key: req.params.key, ok: true, rows, gone, kept: keptStale, merged, conflicts, denied });
  }
  if (typeof value !== 'string') value = JSON.stringify(value);    // a record patched (see SAVE_GUARDED_TEXT)
  store[req.params.key] = value;
  writeToDisk();
  writeHistory(req.params.key, before, parseOr(value, null), (signedInUser(req) || {}).email || 'browser');
  publishChange([req.params.key], merged ? '' : (req.get('X-Client-Id') || ''));
  if (req.params.key === 'deleteRequests') settleDeleteDecisionsSoon();
  res.json({ key: req.params.key, ok: true, value: patch ? value : undefined, merged, denied });
});

// DELETE /api/storage/:key -> { key, deleted } | 404
// The CRM uses this to drop stores belonging to features that were removed (the Incentive
// and Appraisal modules, the old partner/level hierarchy), so their rows don't linger in
// data.json or reappear in a full-system export.
app.delete('/api/storage/:key', checkApiKey, (req, res) => {
  const stale = buildRefusal(req);
  if (stale) return res.status(409).json(stale);
  if (req.params.key === 'sdcCourses' && !sdcServer.mayManage(signedInUser(req)))
    return res.status(403).json({ error: 'Only an admin or a course manager can remove the course library.' });
  if (req.params.key === 'sdcResults' && !((signedInUser(req) || {}).role === 'admin'))
    return res.status(403).json({ error: 'Only an admin can remove assignment results.' });
  if (req.params.key === 'hrLateAlerts' && !((signedInUser(req) || {}).role === 'admin'))
    return res.status(403).json({ error: 'Only an admin can remove late-arrival notices.' });
  if (/^cifFile\./.test(req.params.key))
    return res.status(403).json({ error: 'A client document is deleted from the client\'s Documents.' });
  if (req.params.key === 'lmsVideos' && !((signedInUser(req) || {}).role === 'admin'))
    return res.status(403).json({ error: 'Only an admin can remove the video library.' });
  if (!access.mayDeleteStore(signedInUser(req), req.params.key)) return res.status(403).json({ error: 'forbidden', message: 'Only an administrator can remove that whole list.' });
  if (store[req.params.key] === undefined) return res.status(404).json({ error: 'not found' });
  delete store[req.params.key];
  writeToDisk();
  publishChange([req.params.key], req.get('X-Client-Id') || '');
  res.json({ key: req.params.key, deleted: true });
});

/* ---------------------------------------------------------------------
   CONNECTIONS API
   The browser sends configuration and, when the user types one, a secret.
   Secrets go into connections.json and are never sent back: the only thing
   the UI learns is whether one is stored, which is what lets the password
   box honestly say "leave blank to keep existing".

   The catalog of connectors — their labels, provider presets and help text —
   lives in public/index.html (search for CONNECTOR_CATALOG). This table is
   the half the server needs: which connectors exist, and how each one is
   actually tested. Field keys must agree between the two.
   --------------------------------------------------------------------- */
const CONNECTOR_KIND = {
  email:       'smtp',      // the External channel: clients and everyone outside the firm (noreply@)
  emailInternal: 'smtp',    // the Internal channel: employees, partners, management (BOSS@) — 07-12-2026
  whatsapp:    'https',
  sms:         'https',
  gcal:        'https',
  outlook:     'graph',
  txnplatform: 'https',
  exchange:    'https',
  marketdata:  'https',   // the Market Snapshot's API (07-12-2026)
  nsemcp:      'mcp',     // NSE's own MCP servers: index levels, quotes, history (24-12-2026, nse-mcp.js)
  // AI Insights. Two of these are APIs the server can call and two are
  // editors that can only call us, so they are not the same kind of thing
  // and are not implemented as though they were.
  claude:      'https',
  gemini:      'https',
  vscode:      'inbound',
  cursor:      'inbound',
  /* A model the firm runs itself, or an enterprise gateway it controls, behind
     an OpenAI-compatible endpoint — Ollama, vLLM, LM Studio, a private
     deployment. This is the only shape in which "our data does not leave our
     control" can be true rather than promised, so it is the one the assistant
     prefers and the only kind that is privacy-verified by its nature. */
  bossai:      'selfhosted',
};
/* Which connectors the AI Assistant may speak through at all. The others are
   mail, calendars and transaction platforms: nothing about them is a model. */
const AI_CONNECTORS = ['bossai', 'claude', 'gemini'];
/* Where a connector's traffic goes. 'private' is an endpoint the firm runs or
   contracts for; 'public' is somebody else's multi-tenant API. The distinction
   is not cosmetic: it decides whether BOSS will put business data through it.
   An inbound connector sends nothing anywhere, so it is neither. */
const CONNECTOR_REACH = { bossai: 'private', claude: 'public', gemini: 'public' };
/* An administrator attests, per connector, that its privacy terms have been
   read and meet the firm's requirements — zero retention, no training on our
   data, no sharing. Until they do, a public endpoint is refused business data,
   whatever its key says. A private endpoint the firm runs is verified by what
   it is, because the data never leaves their own infrastructure.

   This is deliberately a gate and not a warning. The requirement BOSS was
   given says: if the privacy requirements cannot be verified, do not transmit
   confidential data to that connector. A banner nobody reads is not that. */
const { validateModelEndpoint, quickCheckEndpoint } = require('./endpoint-guard');

function aiPrivacyState(id) {
  const c = connections[id] || {};
  const config = c.config || {};
  const reach = CONNECTOR_REACH[id] || null;
  if (!reach) return { ok: false, reach: null, why: 'This connector is not a model BOSS can talk to.' };
  if (reach === 'private') {
    const baseUrl = String(config.baseUrl || '').trim();
    if (!baseUrl) {
      return { ok: false, reach: 'private', verified: false, by: null,
        why: 'No endpoint is configured yet. Save and run Test Connection to verify the resolved IP before enabling.' };
    }
    const cached = c._endpointCheck;
    if (cached && cached.url === baseUrl.replace(/\/+$/, '')) {
      if (!cached.ok) {
        return { ok: false, reach: cached.reach || 'public', verified: false, by: 'endpoint-guard',
          classification: cached.classification || 'blocked', addresses: cached.addresses || [],
          why: cached.reason || 'Endpoint failed SSRF/privacy validation.' };
      }
      if (cached.classification === 'private_verified') {
        return { ok: true, reach: 'private', verified: true, by: 'dns-ip-check',
          classification: 'private_verified', addresses: cached.addresses || [],
          why: cached.why || 'Resolved exclusively to private/loopback IP(s). Also enforce host egress policy.' };
      }
      // Resolved to a public IP: NEVER claim "Verified by deployment"! Require explicit admin attestation.
      if (config.privacyVerified === true) {
        return { ok: true, reach: 'public', verified: true, by: config.privacyVerifiedBy || 'an administrator',
          classification: 'external_public', addresses: cached.addresses || [],
          at: config.privacyVerifiedAt || null, note: config.privacyNote || '',
          why: 'Endpoint resolved to public IP(s) (' + (cached.addresses || []).join(', ') + '); allowed only because an administrator attested its privacy terms.' };
      }
      return { ok: false, reach: 'public', verified: false, by: 'dns-ip-check',
        classification: 'external_public', addresses: cached.addresses || [],
        why: 'Endpoint resolved to public IP(s) (' + (cached.addresses || []).join(', ') + '). It is NOT verified as private-by-deployment. Administrator privacy attestation is required.' };
    }
    const q = quickCheckEndpoint(baseUrl);
    if (!q.ok) {
      return { ok: false, reach: q.reach || null, verified: false, by: 'endpoint-guard',
        why: q.reason || 'Endpoint failed safety validation.' };
    }
    if (q.classification === 'private_verified') {
      return { ok: true, reach: 'private', verified: true, by: 'ip-literal-check',
        classification: 'private_verified',
        why: 'Private/loopback IP literal detected. Run Test Connection to confirm reachability.' };
    }
    return { ok: false, reach: null, verified: false, by: null,
      classification: 'pending_dns_check',
      why: 'Hostname privacy is NOT verified until Test Connection resolves DNS and checks the actual IP address.' };
  }
  if (config.privacyVerified === true) {
    return { ok: true, reach, verified: true, by: config.privacyVerifiedBy || 'an administrator',
      at: config.privacyVerifiedAt || null, note: config.privacyNote || '',
      why: 'An administrator has recorded that this provider\'s terms meet the firm\'s requirements.' };
  }
  return { ok: false, reach, verified: false,
    why: 'This is a public API and nobody has recorded that its privacy terms were checked. '
       + 'BOSS will not send business data through it until an administrator verifies it in Setup \u2192 Connections.' };
}
/* The four things a connector's status can honestly be. */
function connectorStatusOf(id) {
  const c = connections[id] || {};
  const stored = c.status || 'Not Connected';
  if (AI_CONNECTORS.indexOf(id) >= 0 && stored === 'Connected') {
    const p = aiPrivacyState(id);
    if (!p.ok) return 'Privacy Requirements Not Verified';
  }
  if (/^Configured/.test(stored)) return 'Configuration Error';
  return stored;
}
/* An editor is not an API with an endpoint to probe. VS Code and Cursor
   reach BOSS, not the other way round: the connector issues a key, the
   extension sends it to /api/ai/hello, and only then — once a call has
   actually arrived and been accepted — does the connector read Connected.
   Nothing here ever claims a connection that has not happened. */
const INBOUND_CONNECTORS = ['vscode', 'cursor'];

// Presets write URLs like .../Accounts/{{accountSid}}.json; fill them from the
// connector's own configuration so the user edits an ID field, not a URL.
function fillTemplate(text, config) {
  // An empty field is not a value: leave the placeholder in place so the test
  // reports which field is missing instead of calling a half-built URL.
  return String(text || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (config && config[k] !== undefined && config[k] !== null && String(config[k]).length ? String(config[k]) : m));
}

// Turns the saved auth style into the header (or query string) the provider wants.
function buildHttpsProbe(config, secrets) {
  let url = fillTemplate(config.testUrl, config);
  const headers = {};
  const style = config.authStyle || 'Bearer token';
  if (style === 'Bearer token') {
    if (!secrets.token) return { error: 'No access token is stored yet. Enter one and save first.' };
    headers.Authorization = 'Bearer ' + secrets.token;
  } else if (style === 'API key header') {
    if (!secrets.apiKey) return { error: 'No API key is stored yet. Enter one and save first.' };
    headers[config.headerName || 'X-API-Key'] = secrets.apiKey;
  } else if (style === 'Basic auth') {
    if (!secrets.password) return { error: 'No password or auth token is stored yet. Enter one and save first.' };
    headers.Authorization = 'Basic ' + Buffer.from((config.username || '') + ':' + secrets.password).toString('base64');
  } else if (style === 'Query parameter') {
    if (!secrets.apiKey) return { error: 'No API key is stored yet. Enter one and save first.' };
    url += (url.indexOf('?') === -1 ? '?' : '&') + encodeURIComponent(config.paramName || 'key') + '=' + encodeURIComponent(secrets.apiKey);
  } else {
    return { error: 'Unknown authentication style "' + style + '".' };
  }
  // Some providers want a second, non-secret header alongside the credential
  // — Anthropic's API version, for one. The connector's preset carries it.
  String(config.staticHeaders || '').split(/[\n;]+/).forEach(line => {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  });
  if (!url) return { error: 'No test endpoint is set for this connector.' };
  if (/\{\{\w+\}\}/.test(url)) return { error: 'The test endpoint still contains a placeholder (' + (url.match(/\{\{\w+\}\}/) || [])[0] + '). Fill in that field and save.' };
  return { url, method: config.testMethod || 'GET', headers };
}

// GET /api/connections -> [{ id, config, hasSecret, enabled, status, ... }]
app.get('/api/connections', checkApiKey, (req, res) => {
  const ids = Object.keys(CONNECTOR_KIND);
  // An API connector's credential lives in the same file under its own
  // prefix; it is not one of these and is never listed here.
  Object.keys(connections).forEach(id => {
    if (id.indexOf('apiconn:') === 0) return;
    if (ids.indexOf(id) === -1) ids.push(id);
  });
  res.json({ connections: ids.map(publicConnection) });
});

function requireConnectorAdmin(req, res) {
  const u = signedInUser(req);
  if (!u || u.role !== 'admin') {
    res.status(403).json({ error: 'Only an administrator can manage connectors.' });
    return null;
  }
  return u;
}
function logConnectorAudit(action, id, user, detail) {
  try {
    const safe = { id, action, at: new Date().toISOString(), by: (user && (user.email || user.name || user.id)) || 'admin', detail: String(detail || '').slice(0, 200) };
    console.log('[conn-audit]', JSON.stringify(safe));
    if (typeof writeHistory === 'function') writeHistory('settings', [{ op: 'update', id: 'conn:' + id, after: safe }], user);
  } catch (e) {}
}

// PUT /api/connections/:id  body: { config, enabled, secrets }
// A secret arriving as an empty string means "keep what is stored"; sending
// null for one clears it.
app.put('/api/connections/:id', checkApiKey, async (req, res) => {
  const adminUser = requireConnectorAdmin(req, res);
  if (!adminUser) return;
  const id = req.params.id;
  if (!CONNECTOR_KIND[id]) return res.status(404).json({ error: 'unknown connector: ' + id });
  const body = req.body || {};
  const existing = connections[id] || { config: {}, secrets: {} };
  const prevBaseUrl = String((existing.config && existing.config.baseUrl) || '').trim().replace(/\/+$/, '');
  if (id === 'bossai' && body.config && typeof body.config === 'object' && body.config.baseUrl !== undefined) {
    const rawUrl = String(body.config.baseUrl || '').trim();
    if (rawUrl) {
      const check = await validateModelEndpoint(rawUrl);
      if (!check.ok) {
        logConnectorAudit('save_blocked_ssrf', id, adminUser, check.reason);
        return res.status(400).json({ error: 'Endpoint blocked by security policy: ' + check.reason });
      }
      existing._endpointCheck = Object.assign({ url: rawUrl.replace(/\/+$/, ''), checkedAt: new Date().toISOString() }, check);
    } else {
      delete existing._endpointCheck;
    }
  }
  if (body.config && typeof body.config === 'object') {
    const prevPrivacy = existing.config && existing.config.privacyVerified;
    existing.config = Object.assign({}, existing.config, body.config);
    if (id === 'bossai' && body.config.baseUrl !== undefined) {
      const nextBaseUrl = String(body.config.baseUrl || '').trim().replace(/\/+$/, '');
      if (nextBaseUrl !== prevBaseUrl && body.config.privacyVerified !== true) {
        existing.config.privacyVerified = false;
        delete existing.config.privacyVerifiedBy;
        delete existing.config.privacyVerifiedAt;
      }
    }
    if (body.config.privacyVerified === true && prevPrivacy !== true) {
      existing.config.privacyVerifiedBy = adminUser.name || adminUser.email || String(adminUser.id);
      existing.config.privacyVerifiedAt = new Date().toISOString();
    } else if (body.config.privacyVerified === false) {
      delete existing.config.privacyVerifiedBy;
      delete existing.config.privacyVerifiedAt;
    }
  }
  if (typeof body.enabled === 'boolean') existing.enabled = body.enabled;
  existing.secrets = existing.secrets || {};
  if (body.secrets && typeof body.secrets === 'object') {
    Object.keys(body.secrets).forEach(k => {
      const v = body.secrets[k];
      if (v === null) { delete existing.secrets[k]; return; }   // explicitly cleared
      if (typeof v === 'string' && v.length) existing.secrets[k] = v;
      // '' — the user left the box blank, so the stored value stands
    });
  }
  // Changing the configuration invalidates an earlier successful test.
  if (body.config || (body.secrets && Object.keys(body.secrets).length)) {
    if (existing.status === 'Connected') existing.status = 'Configured — not tested since the last change';
    existing.lastTestOk = false;
  }
  existing.updatedAt = new Date().toISOString();
  connections[id] = existing;
  writeConnections();
  logConnectorAudit('save', id, adminUser, `enabled=${!!existing.enabled} status=${existing.status || 'Not Connected'} secretChanged=${Boolean(body.secrets && Object.keys(body.secrets).length)}`);
  if (id === 'marketdata') marketSnapCache = null;
  if (id === 'nsemcp') { NseMcp.reset(); marketSnapCache = null; marketBoardCache = null; }
  res.json({ connection: publicConnection(id) });
});

/* ---------------------------------------------------------------------
   MAIL — sending for real, through the stored Email connector.

   The CRM has always recorded what it "sent"; with SMTP credentials on the
   server it can actually send. If the connector is not set up, this says so
   and sends nothing: the caller records an honest "not sent" rather than a
   cheerful lie.
   --------------------------------------------------------------------- */
function encodeHeader(text) {
  const str = String(text || '');
  // Plain ASCII goes as-is; anything else is encoded so accents and ₹ survive.
  return /^[\x20-\x7E]*$/.test(str) ? str : '=?UTF-8?B?' + Buffer.from(str, 'utf8').toString('base64') + '?=';
}
function b64lines(buf) {
  return Buffer.from(buf).toString('base64').replace(/(.{76})/g, '$1\r\n');
}
// A filename a mail client will accept: no quotes, no CR/LF, nothing that could
// smuggle another header in, and non-ASCII encoded rather than sent raw.
function safeFilename(name) {
  const clean = String(name || 'attachment').replace(/[\r\n"\\]/g, '').replace(/[\/]/g, '-').trim().slice(0, 120);
  return clean || 'attachment';
}
const ATTACH_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,60}$/;
function buildMessage({ fromEmail, fromName, to, cc, replyTo, subject, body, html, attachments, textAlt, inline }) {
  const boundaryDate = new Date().toUTCString();
  const id = '<' + crypto.randomBytes(12).toString('hex') + '@finowise-crm>';
  // base64 keeps UTF-8 intact and sidesteps line-length limits entirely.
  // base64 also means no body line can begin with a dot, so the lone dot that
  // ends DATA is never forged by the message itself.
  const encoded = b64lines(Buffer.from(String(body || ''), 'utf8'));
  const files = Array.isArray(attachments) ? attachments.filter(a => a && a.content) : [];
  const headers = [
    'From: ' + (fromName ? encodeHeader(fromName) + ' <' + fromEmail + '>' : fromEmail),
    'To: ' + to.join(', '),
  ];
  if (cc && cc.length) headers.push('Cc: ' + cc.join(', '));
  if (replyTo) headers.push('Reply-To: ' + replyTo);
  headers.push('Subject: ' + encodeHeader(subject));
  headers.push('Date: ' + boundaryDate);
  headers.push('Message-ID: ' + id);
  headers.push('MIME-Version: 1.0');
  /* (09-12-2026) An HTML letter the server draws itself (the DJT letters) carries its plain-text copy
     and its logo with it: multipart/alternative of the text and a multipart/related of the HTML and the
     images it names by cid:. Clients that show no HTML read the text. */
  const pics = Array.isArray(inline) ? inline.filter((p) => p && p.cid && p.content) : [];
  if (!files.length && html && (textAlt || pics.length)) {
    const alt = '=_finowise_alt_' + crypto.randomBytes(12).toString('hex');
    const rel = '=_finowise_rel_' + crypto.randomBytes(12).toString('hex');
    headers.push('Content-Type: multipart/alternative; boundary="' + alt + '"');
    const htmlPart = ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', encoded];
    const parts = ['--' + alt, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
      b64lines(Buffer.from(String(textAlt || ''), 'utf8')), '--' + alt];
    if (pics.length) {
      parts.push('Content-Type: multipart/related; boundary="' + rel + '"', '', '--' + rel, ...htmlPart);
      pics.forEach((p) => {
        const type = /^image\/(png|jpeg|gif)$/.test(String(p.contentType || '')) ? p.contentType : 'image/png';
        parts.push('--' + rel, 'Content-Type: ' + type, 'Content-Transfer-Encoding: base64',
          'Content-ID: <' + String(p.cid).replace(/[^A-Za-z0-9.@_-]/g, '') + '>', 'Content-Disposition: inline', '',
          b64lines(Buffer.from(String(p.content), 'base64')));
      });
      parts.push('--' + rel + '--');
    } else parts.push(...htmlPart);
    parts.push('--' + alt + '--', '');
    return { text: headers.join('\r\n') + '\r\n\r\n' + parts.join('\r\n'), messageId: id };
  }
  if (!files.length) {
    headers.push('Content-Type: text/' + (html ? 'html' : 'plain') + '; charset=UTF-8');
    headers.push('Content-Transfer-Encoding: base64');
    return { text: headers.join('\r\n') + '\r\n\r\n' + encoded, messageId: id };
  }
  // With attachments the message becomes multipart/mixed: the note first, then
  // one part per file. The boundary is random, so nothing in a document can
  // accidentally (or deliberately) end a part early.
  const boundary = '=_finowise_' + crypto.randomBytes(16).toString('hex');
  headers.push('Content-Type: multipart/mixed; boundary="' + boundary + '"');
  const parts = [
    '--' + boundary,
    'Content-Type: text/' + (html ? 'html' : 'plain') + '; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encoded,
  ];
  files.forEach(a => {
    const name = safeFilename(a.filename);
    const type = ATTACH_TYPE_RE.test(String(a.contentType || '')) ? a.contentType : 'application/octet-stream';
    parts.push('--' + boundary,
      'Content-Type: ' + type + '; name="' + name + '"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="' + name + '"',
      '',
      b64lines(Buffer.from(String(a.content), 'base64')));
  });
  parts.push('--' + boundary + '--', '');
  return { text: headers.join('\r\n') + '\r\n\r\n' + parts.join('\r\n'), messageId: id };
}
const ADDRESS_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
function cleanAddresses(value) {
  return String(value == null ? '' : value).split(/[,;]/).map(a => a.trim()).filter(Boolean);
}

// The client-credentials flow, which is what a server-to-server integration
// uses: no user sits in front of this, so there is nobody to send to a consent
// screen. The secret never leaves this process.
function graphToken(config, secrets, cb) {
  cb = callOnce(cb);
  const body = new URLSearchParams({
    client_id: config.clientId || '',
    client_secret: secrets.clientSecret || '',
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  }).toString();
  const target = new URL('https://login.microsoftonline.com/' + encodeURIComponent(config.tenantId || '') + '/oauth2/v2.0/token');
  const req = https.request({
    hostname: target.hostname, path: target.pathname, method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    timeout: 12000,
  }, (res) => {
    let data = '';
    res.on('close', () => { if (!res.complete) cb('Could not reach Microsoft — the connection closed before the reply was complete.'); });
    res.setEncoding('utf8');
    res.on('data', d => { if (data.length < 8000) data += d; });
    res.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(data); } catch (e) { /* fall through to the message below */ }
      if (res.statusCode >= 200 && res.statusCode < 300 && parsed.access_token) return cb(null, parsed.access_token);
      const why = parsed.error_description ? String(parsed.error_description).split('\n')[0] : (parsed.error || ('HTTP ' + res.statusCode));
      cb('Microsoft refused the credentials — ' + why);
    });
  });
  req.on('timeout', () => { req.destroy(); cb('Microsoft did not answer within 12 seconds.'); });
  req.on('error', e => cb('Could not reach Microsoft — ' + e.message));
  req.write(body);
  req.end();
}

// POST /api/outlook/meeting  { subject, start, end }
// Creates a real Teams meeting on the connected mailbox and returns its join
// link. 409 when the connector is not set up, so the UI can say which part.
app.post('/api/outlook/meeting', checkApiKey, (req, res) => {
  const c = connections.outlook;
  const config = (c && c.config) || {}, secrets = (c && c.secrets) || {};
  if (!c || !config.tenantId || !config.clientId) return res.status(409).json({ ok: false, notConfigured: true,
    message: 'Microsoft 365 is not connected. Add it under Setup → Connections.' });
  if (!c.enabled) return res.status(409).json({ ok: false, notConfigured: true,
    message: 'The Microsoft 365 connector is switched off. Tick "Enable this channel" on it.' });
  if (!config.userId) return res.status(409).json({ ok: false, notConfigured: true,
    message: 'The connector has no mailbox on it. Set the user principal name (you@firm.com) that meetings should be created under.' });
  const body = req.body || {};
  const start = body.start ? new Date(body.start) : new Date();
  if (isNaN(start)) return res.status(400).json({ ok: false, message: 'That start time is not a date.' });
  const end = body.end ? new Date(body.end) : new Date(start.getTime() + 60 * 60 * 1000);
  graphToken(config, secrets, (err, token) => {
    if (err) return res.status(502).json({ ok: false, message: err });
    const payload = JSON.stringify({
      startDateTime: start.toISOString(),
      endDateTime: (isNaN(end) ? new Date(start.getTime() + 3600000) : end).toISOString(),
      subject: String(body.subject || 'Meeting').slice(0, 250),
    });
    httpsProbeJson({
      url: 'https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(config.userId) + '/onlineMeetings',
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: payload,
    }, (r) => {
      if (!r.ok) return res.status(502).json({ ok: false, message: 'Microsoft refused to create the meeting — ' + r.message });
      const join = r.json && (r.json.joinWebUrl || r.json.joinUrl);
      if (!join) return res.status(502).json({ ok: false, message: 'Microsoft created the meeting but returned no join link.' });
      res.json({ ok: true, joinUrl: join, id: r.json.id || '' });
    });
  });
});

// POST /api/mail/send  { to, cc?, subject, body, html?, replyTo?, attachments? }
// attachments: [{ filename, contentType, content }] where content is base64.
// 200 with { ok:true } only when the mail server took the message.
app.post('/api/mail/send', checkApiKey, (req, res) => sendMailRequest(req.body || {}, res, null));

/* ---------------------------------------------------------------------
   PIN AND IFSC LOOKUPS

   A team member's PIN fills their city, state and country; their IFSC
   fills the bank and the branch. Both are public directories — India
   Post's PIN list and the RBI IFSC list Razorpay publishes — asked from
   here rather than from the page, because a browser cannot call either
   without CORS they do not grant. The answer is cached, since a PIN or
   an IFSC does not move. Either base URL can be pointed elsewhere by
   environment variable, which is how the tests run without the internet.
   --------------------------------------------------------------------- */
const PIN_LOOKUP_URL = process.env.CRM_PIN_LOOKUP_URL || 'https://api.postalpincode.in/pincode/';
const IFSC_LOOKUP_URL = process.env.CRM_IFSC_LOOKUP_URL || 'https://ifsc.razorpay.com/';
const lookupCache = new Map();
async function lookupJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Finowise-CRM/1.0' },
    signal: AbortSignal.timeout(8000) });
  let json = null;
  try { json = await res.json(); } catch (e) { /* a 404 page is not JSON, which is itself the answer */ }
  return { status: res.status, json };
}
function cachedLookup(key, work, res) {
  if (lookupCache.has(key)) return res.json(lookupCache.get(key));
  work().then((answer) => {
    if (answer.ok || answer.notFound) {
      if (lookupCache.size > 5000) lookupCache.clear();
      lookupCache.set(key, answer);
    }
    res.status(answer.ok || answer.notFound ? 200 : 502).json(answer);
  }).catch((e) => res.status(502).json({ ok: false,
    message: e && e.name === 'TimeoutError' ? 'the directory did not answer in time' : 'the directory could not be reached' }));
}
/* Two-step sign-in, from My Profile. Status, then a code to the account's
   own address, then the code back — and only then is it switched. */
const meOtp = new Map();   // userId -> challenge for enabling or disabling
app.get('/api/me/2fa', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ ok: false, message: 'not signed in' });
  res.set('Cache-Control', 'no-store').json({ ok: true, enabled: !!user.two_factor, email: maskEmail(user.email) });
});
app.post('/api/me/2fa/start', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ ok: false, message: 'not signed in' });
  const action = (req.body || {}).action === 'disable' ? 'disable' : 'enable';
  if ((action === 'enable') === !!user.two_factor)
    return res.status(409).json({ ok: false, message: 'Two-step sign-in is already ' + (user.two_factor ? 'on' : 'off') + '.' });
  const was = meOtp.get(user.id);
  if (was && was.purpose === action && (req.body || {}).resend) {
    const wait = resendProblem(was);
    if (wait) return res.status(429).json({ ok: false, message: wait });
    was.resends++;
    return sendOtp(was, (err) => err ? res.status(503).json({ ok: false, message: 'The code could not be emailed: ' + err })
      : res.json({ ok: true, sentTo: maskEmail(user.email), resendsLeft: OTP_MAX_RESENDS - was.resends }));
  }
  const ch = newOtpChallenge(user, action);
  otpChallenges.delete(ch.id);           // not a sign-in: it lives in meOtp only
  meOtp.set(user.id, ch);
  sendOtp(ch, (err) => {
    if (err) { meOtp.delete(user.id); return res.status(503).json({ ok: false, message: 'The code could not be emailed: ' + err }); }
    res.json({ ok: true, sentTo: maskEmail(user.email), resendsLeft: OTP_MAX_RESENDS });
  });
});
app.post('/api/me/2fa/verify', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ ok: false, message: 'not signed in' });
  const ch = meOtp.get(user.id);
  if (!ch) return res.status(409).json({ ok: false, message: 'Ask for a code first.' });
  const why = checkOtp(ch, (req.body || {}).code);
  if (why === 'expired' || why === 'locked') {
    meOtp.delete(user.id);
    return res.status(401).json({ ok: false, restart: true, message: why === 'expired'
      ? 'That code has expired. Ask for a new one.' : 'Too many wrong codes. Ask for a new one.' });
  }
  if (why) return res.status(401).json({ ok: false, message: 'That code is not right. '
    + (OTP_MAX_TRIES - ch.tries) + ' tr' + (OTP_MAX_TRIES - ch.tries === 1 ? 'y' : 'ies') + ' left.' });
  meOtp.delete(user.id);
  setUserTwoFactor.run(ch.purpose === 'enable' ? 1 : 0, user.id);
  res.json({ ok: true, enabled: ch.purpose === 'enable' });
});

function pinLookup(req, res) {
  const pin = String(req.params.pin || '');
  if (!/^[1-9][0-9]{5}$/.test(pin)) return res.status(400).json({ ok: false, message: 'A PIN code is 6 digits.' });
  cachedLookup('pin:' + pin, async () => {
    const { json } = await lookupJson(PIN_LOOKUP_URL + pin);
    const row = Array.isArray(json) ? json[0] : null;
    if (!row || typeof row !== 'object') return { ok: false, message: 'the PIN directory gave no usable answer' };
    const offices = Array.isArray(row.PostOffice) ? row.PostOffice : [];
    if (String(row.Status) !== 'Success' || !offices.length) return { ok: false, notFound: true };
    const first = offices[0] || {};
    return { ok: true, pin, city: first.District || first.Block || '', state: first.State || '',
      country: first.Country || 'India', offices: offices.slice(0, 20).map((o) => o && o.Name).filter(Boolean) };
  }, res);
}
app.get('/api/lookup/pincode/:pin', checkApiKey, pinLookup);
/* A client filling their own form types a PIN too, and their city, state
   and country fill the same way. The link's token is the permission: a
   PIN is public information, but the lookup is not offered to anyone
   who does not hold a live link. */
app.get('/api/public/pincode/:pin', (req, res) => {
  if (!publicScope(String(req.query.token || ''))) return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  pinLookup(req, res);
});
function ifscLookup(req, res) {
  const code = String(req.params.code || '').toUpperCase();
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(code)) return res.status(400).json({ ok: false, message: 'An IFSC is 11 characters, like SBIN0001234.' });
  cachedLookup('ifsc:' + code, async () => {
    const { status, json } = await lookupJson(IFSC_LOOKUP_URL + code);
    if (status === 404) return { ok: false, notFound: true };
    if (status !== 200 || !json || !json.BANK) return { ok: false, message: 'the IFSC directory gave no usable answer' };
    return { ok: true, ifsc: code, bank: json.BANK, branch: json.BRANCH || '', city: json.CITY || '',
      state: json.STATE || '', address: json.ADDRESS || '', micr: json.MICR || '' };
  }, res);
}
app.get('/api/lookup/ifsc/:code', checkApiKey, ifscLookup);
/* A client filling their own CIF types the IFSC too: the same lookup,
   behind the same rule as the PIN one — a live link is the permission. */
app.get('/api/public/ifsc/:code', (req, res) => {
  if (!publicScope(String(req.query.token || ''))) return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  ifscLookup(req, res);
});

/* ---------------------------------------------------------------------
   THE AADHAAR VAULT.

   A client record keeps the last four digits of an Aadhaar number and
   nothing more, because data.json is handed to every signed-in browser.
   The full number, where the firm needs it, lives here instead: in its
   own file beside data.json, encrypted, and served by this process only
   to an account management has approved by name or by role.

   Approval is decided here, against the sign-in account, not by hiding a
   button in the page — the page only asks. An admin account is
   management: it grants and withdraws access, and it is not exempt
   itself; an admin who wants to see a number approves themselves, and
   that approval is on the record like anybody else's. Every look, and
   every refusal, is written to the vault's own log.
   --------------------------------------------------------------------- */
const AADHAAR_FILE = process.env.CRM_AADHAAR_FILE || path.join(path.dirname(DB_FILE), 'aadhaar-vault.json');
const AADHAAR_KEY_FILE = AADHAAR_FILE.replace(/\.json$/, '') + '.key';
function aadhaarKey() {
  if (process.env.CRM_AADHAAR_KEY) return crypto.createHash('sha256').update(process.env.CRM_AADHAAR_KEY).digest();
  if (process.env.CRM_SESSION_SECRET) {
    return crypto.createHash('sha256').update(process.env.CRM_SESSION_SECRET + ':aadhaar-vault').digest();
  }
  // No secret configured (a laptop): a key of its own, kept beside the vault.
  try { return Buffer.from(fs.readFileSync(AADHAAR_KEY_FILE, 'utf8').trim(), 'hex'); } catch (e) { /* first run */ }
  const k = crypto.randomBytes(32);
  fs.writeFileSync(AADHAAR_KEY_FILE, k.toString('hex'), { mode: 0o600 });
  return k;
}
function vaultRead() {
  try {
    const v = JSON.parse(fs.readFileSync(AADHAAR_FILE, 'utf8'));
    return { clients: v.clients || {}, approved: { emails: (v.approved || {}).emails || [], roles: (v.approved || {}).roles || [] },
      log: Array.isArray(v.log) ? v.log : [] };
  } catch (e) { return { clients: {}, approved: { emails: [], roles: [] }, log: [] }; }
}
function vaultWrite(v) {
  v.log = v.log.slice(-5000);
  const tmp = AADHAAR_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(v), { mode: 0o600 });
  fs.renameSync(tmp, AADHAAR_FILE);
}
function vaultSeal(number) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', aadhaarKey(), iv);
  const enc = Buffer.concat([c.update(number, 'utf8'), c.final()]);
  return { iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), enc: enc.toString('hex') };
}
function vaultOpen(row) {
  const d = crypto.createDecipheriv('aes-256-gcm', aadhaarKey(), Buffer.from(row.iv, 'hex'));
  d.setAuthTag(Buffer.from(row.tag, 'hex'));
  return Buffer.concat([d.update(Buffer.from(row.enc, 'hex')), d.final()]).toString('utf8');
}
// The same check the page makes: 12 digits, not starting 0 or 1, Verhoeff check digit.
const VH_D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],
  [4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],
  [8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const VH_P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],
  [9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
function aadhaarValid(d) {
  if (!/^[2-9][0-9]{11}$/.test(d)) return false;
  let c = 0;
  d.split('').reverse().forEach((ch, i) => { c = VH_D[c][VH_P[i % 8][Number(ch)]]; });
  return c === 0;
}
function aadhaarApproved(user, v) {
  if (!user) return false;
  const email = String(user.email || '').toLowerCase();
  if (v.approved.emails.some((e) => String(e).toLowerCase() === email)) return true;
  return !!user.crm_role && v.approved.roles.indexOf(user.crm_role) >= 0;
}
function vaultLog(v, user, action, clientId, note) {
  v.log.push({ at: new Date().toISOString(), by: (user && user.email) || '', action, clientId: clientId || '', note: note || '' });
}
// Who may see, and whether the person asking is one of them.
app.get('/api/aadhaar/access', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  const v = vaultRead();
  const admin = !!(user && user.role === 'admin');
  res.set('Cache-Control', 'no-store').json({ ok: true, me: { email: (user && user.email) || '', admin,
    approved: aadhaarApproved(user, v) }, approved: admin ? v.approved : undefined,
    log: admin ? v.log.slice(-200).reverse() : undefined });
});
app.put('/api/aadhaar/access', checkApiKey, requireApiAdmin, (req, res) => {
  const user = signedInUser(req);
  const b = req.body || {};
  const v = vaultRead();
  const list = (x) => Array.from(new Set((Array.isArray(x) ? x : []).map((s) => String(s).trim()).filter(Boolean)));
  const before = JSON.stringify(v.approved);
  v.approved = { emails: list(b.emails).map((e) => e.toLowerCase()), roles: list(b.roles) };
  if (JSON.stringify(v.approved) !== before) {
    vaultLog(v, user, 'access changed', '', 'accounts: ' + (v.approved.emails.join(', ') || 'none')
      + '; roles: ' + (v.approved.roles.join(', ') || 'none'));
  }
  vaultWrite(v);
  res.json({ ok: true, approved: v.approved });
});
// Store a full number. Anybody who may edit a client may put one in; seeing
// it again is the approved question.
app.put('/api/aadhaar/:clientId', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  const id = String(req.params.clientId || '');
  const number = String((req.body || {}).number || '').replace(/[\s-]/g, '');
  if (!id) return res.status(400).json({ ok: false, message: 'Which client?' });
  const v = vaultRead();
  if (!number) {
    if (v.clients[id]) { delete v.clients[id]; vaultLog(v, user, 'removed', id); vaultWrite(v); }
    return res.json({ ok: true, removed: true });
  }
  if (!aadhaarValid(number)) return res.status(422).json({ ok: false, message: 'Please enter a valid Aadhaar number.' });
  v.clients[id] = Object.assign(vaultSeal(number), { last4: number.slice(-4), at: new Date().toISOString(),
    by: (user && user.email) || '' });
  vaultLog(v, user, 'stored', id, 'ending ' + number.slice(-4));
  vaultWrite(v);
  res.json({ ok: true, last4: number.slice(-4) });
});
app.get('/api/aadhaar/:clientId', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  const id = String(req.params.clientId || '');
  const v = vaultRead();
  res.set('Cache-Control', 'no-store');
  if (!aadhaarApproved(user, v)) {
    vaultLog(v, user, 'refused', id); vaultWrite(v);
    return res.status(403).json({ ok: false, message: 'The full Aadhaar number is shown only to people management has approved.' });
  }
  const row = v.clients[id];
  if (!row) return res.status(404).json({ ok: false, message: 'Only the last four digits of this Aadhaar number are on file.' });
  let number;
  try { number = vaultOpen(row); } catch (e) {
    return res.status(500).json({ ok: false, message: 'The stored number could not be read.' });
  }
  vaultLog(v, user, 'viewed', id, 'ending ' + row.last4); vaultWrite(v);
  res.json({ ok: true, number });
});

/* ---------------------------------------------------------------------
   LIVE NAVs

   AMFI publishes every scheme's latest NAV in one public text file, once
   each business day. The page cannot read it (no CORS), so it asks here:
   it sends the scheme names (and ISINs, when an import gave them) of the
   holdings it is drawing, and gets back each one's latest NAV and its
   date. The file is read at most once every thirty minutes. The URL can be
   pointed elsewhere by environment variable, which is how the tests run
   without the internet.
   --------------------------------------------------------------------- */
const NAV_URL = process.env.CRM_NAV_URL || 'https://www.amfiindia.com/spages/NAVAll.txt';
let navCache = null, navLoading = null;
const NAV_DROP = new Set(['fund', 'plan', 'option', 'growth', 'the', 'india', 'scheme', 'of', 'mutual', 'mf']);
function navTokens(name) {
  return String(name || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
    .filter((w) => w && !NAV_DROP.has(w));
}
async function navList() {
  if (navCache && Date.now() - navCache.at < 30 * 60 * 1000) return navCache;
  if (navLoading) return navLoading;
  navLoading = (async () => {
    const res = await fetch(NAV_URL, { headers: { 'User-Agent': 'Finowise-CRM/1.0' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error('AMFI answered ' + res.status);
    const rows = [];
    /* AMFI's columns are read from its header line: the file once had 6 (… Scheme Name;Net Asset Value;Date) and now
       has 8 (… Scheme Name;Plan;Option;Net Asset Value;Date). The plan and option, when given, say direct / growth. */
    let col = { nav: 4, date: 5, plan: -1, option: -1 };
    /* The file's own headings: "Open Ended Schemes(Equity Scheme - Flexi Cap Fund)" opens a SEBI category, and a
       line with no ';' under it names the fund house of the rows that follow (04-12-2026, for Value Matrix). */
    let amc = '', cat = '';
    String(await res.text()).split(/\r?\n/).forEach((line) => {
      const f = line.split(';');
      if (f.length === 1) {
        const t = line.trim();
        if (!t) return;
        const m = /schemes?\s*\((.+)\)\s*$/i.exec(t);
        if (m) { cat = m[1].trim(); amc = ''; } else if (t.length <= 120) amc = t;
        return;
      }
      if (/^\s*scheme code\s*;/i.test(line)) {
        const h = f.map((x) => x.trim().toLowerCase());
        const at = (re) => h.findIndex((x) => re.test(x));
        col = { nav: at(/net asset value/), date: at(/^date$/), plan: at(/^plan$/), option: at(/^option$/) };
        if (col.nav < 0) col.nav = 4;
        if (col.date < 0) col.date = col.nav + 1;
        return;
      }
      if (f.length < 6 || !/^\d+$/.test(f[0].trim())) return;
      const nav = parseFloat(f[col.nav]);
      if (!isFinite(nav)) return;
      const name = f[3].trim();
      const plan = col.plan >= 0 ? String(f[col.plan] || '') : '', option = col.option >= 0 ? String(f[col.option] || '') : '';
      rows.push({ code: f[0].trim(), isin: [f[1].trim(), f[2].trim()].filter((x) => x && x !== '-'), name, nav, date: String(f[col.date] || '').trim(), amc, cat,
        toks: new Set(navTokens(name)), direct: /\bdirect\b/i.test(name + ' ' + plan),
        growth: /growth/i.test(name + ' ' + option) && !/idcw|dividend|bonus/i.test(name + ' ' + option) });
    });
    if (!rows.length) throw new Error('the NAV file had no schemes in it');
    navCache = { at: Date.now(), fetchedAt: new Date().toISOString(), rows };
    return navCache;
  })();
  try { return await navLoading; } finally { navLoading = null; }
}
/* The scheme a holding is: by ISIN when there is one; otherwise the AMFI
   name holding every word of the holding's name, the same plan (direct
   or regular) and the growth option preferred, the shortest name winning. */
function navMatch(list, q) {
  const isin = String(q.isin || '').trim().toUpperCase();
  if (isin) { const hit = list.rows.find((r) => r.isin.includes(isin)); if (hit) return hit; }
  const want = navTokens(q.name).filter((w) => !['direct', 'regular', 'idcw', 'dividend', 'payout', 'reinvestment'].includes(w));
  if (!want.length) return null;
  const direct = /\bdirect\b/i.test(q.name || '');
  let best = null, score = -1;
  for (const r of list.rows) {
    if (!want.every((w) => r.toks.has(w))) continue;
    const s = (r.direct === direct ? 4 : 0) + (r.growth ? 2 : 0) - r.toks.size / 100;
    if (s > score) { score = s; best = r; }
  }
  return best;
}
app.post('/api/market/nav', checkApiKey, async (req, res) => {
  const items = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 500) : [];
  try {
    const list = await navList();
    const results = items.map((q) => {
      const hit = navMatch(list, q || {});
      return hit ? { name: q.name, isin: q.isin || '', code: hit.code, scheme: hit.name, nav: hit.nav, date: hit.date } : { name: q.name, isin: q.isin || '', missing: true };
    });
    res.set('Cache-Control', 'no-store').json({ ok: true, source: 'AMFI', fetchedAt: list.fetchedAt, results });
  } catch (e) {
    // A 200 with ok:false, not a 5xx: AMFI being down is an answer the
    // client card shows ("statement values shown"), not a failed request
    // for the browser to log against the page.
    res.set('Cache-Control', 'no-store').json({ ok: false, message: e && e.name === 'TimeoutError' ? 'AMFI did not answer in time' : 'the AMFI NAV list could not be read: ' + (e && e.message || e) });
  }
});

/* ---------------------------------------------------------------------
   LIVE MARKET PRICES

   "HDFC Bank ka share live dikhao", "Reliance ya TCS, konsa loon?": LEXI
   reads any listed company or index here. The page sends a name or a
   symbol; this resolves it to an NSE (or BSE) listing, reads a year of
   daily prices and works out what an advisor looks at: the day's move,
   where it sits in its 52-week range, returns, RSI and the 20/50/200-day
   averages. Headlines come with the search.

   The source is Yahoo Finance's public chart and search endpoints, which
   need no key. They are unofficial and can change or be rate-limited, so
   everything that knows their shape is in the two functions below: a
   licensed feed replaces them without touching anything else. Answers are
   kept for a minute. CRM_MARKET_URL points it elsewhere (the tests).
   --------------------------------------------------------------------- */
const MARKET_URL = String(process.env.CRM_MARKET_URL || 'https://query1.finance.yahoo.com').replace(/\/+$/, '');
const MARKET_SOURCE = 'Yahoo Finance';
const marketCache = new Map();
// How long a price answer is kept; the tests set CRM_MARKET_CACHE_SECONDS=0 so a second read sees the feed's new price.
const marketTtl = (ms) => (process.env.CRM_MARKET_CACHE_SECONDS ? Number(process.env.CRM_MARKET_CACHE_SECONDS) * 1000 : ms);
async function marketGet(path, ttl) {
  const url = MARKET_URL + path;
  const hit = marketCache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.json;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Finowise-CRM/1.0)', Accept: 'application/json' },
    signal: AbortSignal.timeout(12000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('the price feed answered ' + res.status);
  const json = await res.json();
  marketCache.set(url, { at: Date.now(), json });
  if (marketCache.size > 400) marketCache.delete(marketCache.keys().next().value);
  return json;
}
// The names people use for the indices, mapped to the feed's symbols.
const MARKET_ALIASES = {
  'nifty': '^NSEI', 'nifty 50': '^NSEI', 'nifty50': '^NSEI', 'sensex': '^BSESN', 'bse sensex': '^BSESN',
  'bank nifty': '^NSEBANK', 'banknifty': '^NSEBANK', 'nifty bank': '^NSEBANK', 'nifty it': '^CNXIT',
  'nifty midcap': '^NSEMDCP50', 'midcap': '^NSEMDCP50', 'nifty pharma': '^CNXPHARMA', 'nifty auto': '^CNXAUTO',
};
const marketIndian = (s) => /\.(NS|BO)$/.test(s) || /^\^/.test(s);
/* A name or a symbol to listings, best first: NSE before BSE, and the
   headlines the search returned. */
async function marketSearch(q) {
  const key = q.toLowerCase().replace(/\s+/g, ' ').trim();
  if (MARKET_ALIASES[key]) return { listings: [{ symbol: MARKET_ALIASES[key], name: q.toUpperCase(), type: 'INDEX' }], news: [] };
  const json = await marketGet('/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=10&newsCount=6&lang=en-IN&region=IN', 10 * 60 * 1000);
  const quotes = ((json && json.quotes) || []).filter((x) => x && x.symbol && marketIndian(x.symbol)
    && /^(EQUITY|INDEX|ETF)$/i.test(x.quoteType || 'EQUITY'));
  quotes.sort((a, b) => (/\.NS$/.test(b.symbol) - /\.NS$/.test(a.symbol)));
  const seen = new Set(), listings = [];
  quotes.forEach((x) => {
    const base = x.symbol.replace(/\.(NS|BO)$/, '');
    if (seen.has(base)) return; seen.add(base);
    listings.push({ symbol: x.symbol, name: x.longname || x.shortname || x.symbol, type: x.quoteType || 'EQUITY',
      sector: x.sectorDisp || x.sector || '', industry: x.industryDisp || x.industry || '' });
  });
  // A bare NSE code ("TCS", "HDFCBANK") that the search did not return still gets tried as itself.
  if (!listings.length && /^[A-Z0-9&-]{2,20}$/i.test(q.trim())) listings.push({ symbol: q.trim().toUpperCase() + '.NS', name: q.trim().toUpperCase(), type: 'EQUITY' });
  const news = ((json && json.news) || []).slice(0, 6).map((n) => ({ title: n.title, publisher: n.publisher || '',
    time: n.providerPublishTime ? new Date(n.providerPublishTime * 1000).toISOString() : '' }));
  return { listings, news };
}
const marketRound = (n, d = 2) => (n == null || !isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
function marketSma(c, n) { return c.length >= n ? c.slice(-n).reduce((a, b) => a + b, 0) / n : null; }
function marketRsi(c, n = 14) {
  if (c.length <= n) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) gain += d; else loss -= d; }
  gain /= n; loss /= n;
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n; loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}
/* The checks a chartist runs, computed here so the model reads them and never
   works them out: trend strength (ADX), momentum (MACD, RSI), volatility (ATR,
   Bollinger Bands), the nearest levels, volume against its norm and how many
   of the standard checks lean up. A checklist of what the chart shows, not a
   forecast. */
function marketEma(c, n) {
  if (c.length < n) return [];
  const k = 2 / (n + 1), out = new Array(c.length).fill(null);
  let e = c.slice(0, n).reduce((a, b) => a + b, 0) / n; out[n - 1] = e;
  for (let i = n; i < c.length; i++) { e = c[i] * k + e * (1 - k); out[i] = e; }
  return out;
}
function marketAdx(H, L, C, n = 14) {
  if (C.length < n * 2 + 1) return null;
  let tr = 0, pdm = 0, ndm = 0; const dx = [];
  for (let i = 1; i <= C.length - 1; i++) {
    const up = H[i] - H[i - 1], dn = L[i - 1] - L[i];
    const t = Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1]));
    const p = up > dn && up > 0 ? up : 0, m = dn > up && dn > 0 ? dn : 0;
    if (i <= n) { tr += t; pdm += p; ndm += m; }
    else { tr = tr - tr / n + t; pdm = pdm - pdm / n + p; ndm = ndm - ndm / n + m; }
    if (i >= n && tr > 0) {
      const pdi = 100 * pdm / tr, ndi = 100 * ndm / tr;
      dx.push({ dx: pdi + ndi === 0 ? 0 : 100 * Math.abs(pdi - ndi) / (pdi + ndi), pdi, ndi });
    }
  }
  if (dx.length < n) return null;
  let adx = dx.slice(0, n).reduce((a, b) => a + b.dx, 0) / n;
  for (let i = n; i < dx.length; i++) adx = (adx * (n - 1) + dx[i].dx) / n;
  const last = dx[dx.length - 1];
  return { adx, plusDi: last.pdi, minusDi: last.ndi };
}
function marketAtr(H, L, C, n = 14) {
  if (C.length <= n) return null;
  const tr = (i) => Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1]));
  let a = 0; for (let i = 1; i <= n; i++) a += tr(i); a /= n;
  for (let i = n + 1; i < C.length; i++) a = (a * (n - 1) + tr(i)) / n;
  return a;
}
function marketTechnicals(C, H, L, V, price, rsi, sma50, sma200) {
  const R = marketRound, t = {};
  const e12 = marketEma(C, 12), e26 = marketEma(C, 26);
  if (e26.length) {
    const line = []; for (let i = 0; i < C.length; i++) if (e26[i] != null) line.push(e12[i] - e26[i]);
    const sig = marketEma(line, 9);
    if (sig.length) {
      const m = line[line.length - 1], sg = sig[sig.length - 1], h = m - sg, hp = line[line.length - 2] - sig[sig.length - 2];
      t.macd = { line: R(m, 2), signal: R(sg, 2), histogram: R(h, 2), histogramRising: h > hp,
        state: m > sg ? (m > 0 ? 'above its signal line and above zero: bullish momentum' : 'above its signal line but still below zero: a recovery attempt')
          : (m < 0 ? 'below its signal line and below zero: bearish momentum' : 'below its signal line but above zero: momentum fading') };
    }
  }
  if (C.length >= 20) {
    const w = C.slice(-20), mid = w.reduce((a, b) => a + b, 0) / 20, sd = Math.sqrt(w.reduce((a, b) => a + (b - mid) ** 2, 0) / 20);
    const up = mid + 2 * sd, lo = mid - 2 * sd;
    t.bollinger = { upper: R(up), middle: R(mid), lower: R(lo), percentB: sd ? R((price - lo) / (up - lo) * 100, 0) : null, bandwidthPct: mid ? R(4 * sd / mid * 100, 1) : null };
  }
  const adx = marketAdx(H, L, C);
  if (adx) t.trendStrength = { adx: R(adx.adx, 0), plusDi: R(adx.plusDi, 0), minusDi: R(adx.minusDi, 0),
    reading: adx.adx >= 40 ? 'very strong trend' : adx.adx >= 25 ? 'a trending market' : adx.adx >= 20 ? 'a trend is forming' : 'no real trend: a range-bound market',
    direction: adx.plusDi > adx.minusDi ? 'buyers lead' : 'sellers lead' };
  const atr = marketAtr(H, L, C);
  if (atr) t.atr14 = { value: R(atr), pctOfPrice: price ? R(atr / price * 100, 1) : null };
  if (C.length > 20) {
    const r = []; for (let i = C.length - 60 > 0 ? C.length - 60 : 1; i < C.length; i++) r.push(Math.log(C[i] / C[i - 1]));
    const mu = r.reduce((a, b) => a + b, 0) / r.length;
    t.volatilityPct = R(Math.sqrt(r.reduce((a, b) => a + (b - mu) ** 2, 0) / (r.length - 1)) * Math.sqrt(252) * 100, 1);
  }
  const lv = {}; [20, 60].forEach((n) => { if (L.length >= n) { lv['low' + n] = R(Math.min(...L.slice(-n))); lv['high' + n] = R(Math.max(...H.slice(-n))); } });
  if (lv.low20 != null) {
    t.levels = lv;
    t.levels.note = 'support is the recent lows, resistance the recent highs; ' + (price <= lv.low20 * 1.01 ? 'price is sitting on its 20-day support' : price >= lv.high20 * 0.99 ? 'price is pressing its 20-day resistance' : 'price is between them');
  }
  const vs = V.filter((v) => v > 0);
  if (V.length >= 21 && V[V.length - 1] > 0 && vs.length > V.length * 0.8) {
    const avg = V.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
    if (avg > 0) t.volumeVsAvg20 = R(V[V.length - 1] / avg, 2);
  }
  // A cross of the 50- and 200-day averages in the last 30 sessions.
  if (C.length >= 230) {
    const sm = (i, n) => C.slice(i - n + 1, i + 1).reduce((a, b) => a + b, 0) / n;
    let was = null;
    for (let i = C.length - 31; i < C.length; i++) { const above = sm(i, 50) > sm(i, 200); if (was != null && above !== was) t.crossLast30 = above ? 'golden cross (50-day moved above the 200-day)' : 'death cross (50-day moved below the 200-day)'; was = above; }
  }
  // The checklist: one point each way, so the advisor sees how broad the lean is.
  const checks = [];
  const add = (label, ok) => { if (ok != null) checks.push({ label, up: !!ok }); };
  if (sma50 != null) add('price vs 50-day average', price > sma50);
  if (sma200 != null) add('price vs 200-day average', price > sma200);
  if (sma50 != null && sma200 != null) add('50-day vs 200-day average', sma50 > sma200);
  if (t.macd) { add('MACD vs signal line', t.macd.line > t.macd.signal); add('MACD histogram direction', t.macd.histogramRising); }
  if (rsi != null) add('RSI vs 50', rsi > 50);
  if (t.trendStrength) add('buyers vs sellers (+DI vs -DI)', t.trendStrength.plusDi > t.trendStrength.minusDi);
  const ups = checks.filter((c) => c.up).length;
  if (checks.length >= 4) {
    const share = ups / checks.length;
    t.checklist = { positive: ups, of: checks.length, bias: share >= 0.75 ? 'bullish' : share <= 0.25 ? 'bearish' : share >= 0.55 ? 'mildly bullish' : share <= 0.45 ? 'mildly bearish' : 'neutral',
      againstTheLean: checks.filter((c) => c.up !== (share >= 0.5)).map((c) => c.label) };
  }
  if (rsi != null) t.rsiReading = rsi >= 70 ? 'overbought: stretched, prone to a pause' : rsi <= 30 ? 'oversold: stretched down, prone to a bounce' : rsi >= 55 ? 'firm' : rsi <= 45 ? 'weak' : 'neutral';
  return t;
}
/* One listing's year of daily prices, read down to what an advisor uses. */
async function marketQuote(symbol, opts) {
  const json = await marketGet('/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=1y&interval=1d', marketTtl(60 * 1000));
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r || !r.meta) return null;
  const m = r.meta, q = ((r.indicators || {}).quote || [])[0] || {};
  const bars = (r.timestamp || []).map((t, i) => ({ t: t * 1000, c: (q.close || [])[i], h: (q.high || [])[i], l: (q.low || [])[i], v: (q.volume || [])[i] || 0 }))
    .filter((b) => b.c != null && isFinite(b.c));
  if (!bars.length && m.regularMarketPrice == null) return null;
  const price = m.regularMarketPrice != null ? m.regularMarketPrice : bars[bars.length - 1].c;
  const time = m.regularMarketTime ? m.regularMarketTime * 1000 : bars[bars.length - 1].t;
  // The previous session's close: the last bar from an earlier trading day than the price's own (in IST).
  const istDay = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);
  const earlier = bars.filter((b) => istDay(b.t) < istDay(time));
  const prev = earlier.length ? earlier[earlier.length - 1].c : (m.previousClose != null ? m.previousClose : null);
  const closes = bars.map((b) => b.c);
  if (closes.length && istDay(bars[bars.length - 1].t) === istDay(time)) closes[closes.length - 1] = price; else closes.push(price);
  const history = bars.map((b) => [istDay(b.t), marketRound(b.c)]);
  if (history.length && history[history.length - 1][0] === istDay(time)) history[history.length - 1][1] = marketRound(price); else history.push([istDay(time), marketRound(price)]);
  const back = (n) => (closes.length > n ? (price / closes[closes.length - 1 - n] - 1) * 100 : null);
  const hi = m.fiftyTwoWeekHigh != null ? m.fiftyTwoWeekHigh : Math.max(...bars.map((b) => b.h || b.c));
  const lo = m.fiftyTwoWeekLow != null ? m.fiftyTwoWeekLow : Math.min(...bars.map((b) => b.l || b.c));
  const sma50 = marketSma(closes, 50), sma200 = marketSma(closes, 200);
  // High, low and volume lined up with `closes` (a live price on a new day adds a bar of its own).
  const H = bars.map((b) => (b.h != null && isFinite(b.h) ? b.h : b.c)), L = bars.map((b) => (b.l != null && isFinite(b.l) ? b.l : b.c)), V = bars.map((b) => b.v);
  if (closes.length > H.length) { H.push(price); L.push(price); V.push(0); } else { H[H.length - 1] = Math.max(H[H.length - 1], price); L[L.length - 1] = Math.min(L[L.length - 1], price); }
  const technical = marketTechnicals(closes, H, L, V, price, marketRsi(closes), sma50, sma200);
  return {
    symbol: m.symbol || symbol, name: m.longName || m.shortName || symbol, exchange: m.fullExchangeName || m.exchangeName || '',
    currency: m.currency || 'INR', price: marketRound(price), time: new Date(time).toISOString(),
    prevClose: marketRound(prev), change: prev ? marketRound(price - prev) : null, changePct: prev ? marketRound((price / prev - 1) * 100) : null,
    dayHigh: marketRound(m.regularMarketDayHigh), dayLow: marketRound(m.regularMarketDayLow),
    high52: marketRound(hi), low52: marketRound(lo), fromHigh52Pct: hi ? marketRound((price / hi - 1) * 100) : null,
    returnsPct: { week: marketRound(back(5)), month: marketRound(back(21)), quarter: marketRound(back(63)), halfYear: marketRound(back(126)),
      year: closes.length > 200 ? marketRound((price / closes[0] - 1) * 100) : null },
    technical,
    rsi14: marketRound(marketRsi(closes), 1), sma20: marketRound(marketSma(closes, 20)), sma50: marketRound(sma50), sma200: marketRound(sma200),
    trend: sma50 && sma200 ? (price > sma50 && sma50 > sma200 ? 'uptrend: above the 50-day average, which is above the 200-day'
      : price < sma50 && sma50 < sma200 ? 'downtrend: below the 50-day average, which is below the 200-day'
      : 'mixed: between its 50-day and 200-day averages') : null,
    closes: bars.slice(-60).map((b, i, a) => [istDay(b.t), marketRound(i === a.length - 1 && istDay(b.t) === istDay(time) ? price : b.c)]),
    // The whole year, for the large chart a click on the card opens. Not sent to the model.
    history: history,
    // Research only: the year's daily open / high / low / close / volume, for pivots, ATR and swing levels.
    ...(opts && opts.ohlc ? { ohlc: (r.timestamp || []).map((t, i) => [istDay(t * 1000), marketRound((q.open || [])[i]), marketRound((q.high || [])[i]),
      marketRound((q.low || [])[i]), marketRound((q.close || [])[i]), (q.volume || [])[i] || 0]).filter((b) => [1, 2, 3, 4].every((k) => b[k] != null && isFinite(b[k]))) } : {}),
  };
}
/* Research only: the last five sessions in 15-minute candles, for VWAP, intraday ATR and the day's range. Kept a
   minute. [time ISO, open, high, low, close, volume]; an empty list when the feed has none (the engine then works
   from daily candles and says so). */
async function marketIntraday(symbol) {
  const json = await marketGet('/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=5d&interval=15m', marketTtl(60 * 1000));
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r) return { interval: '15m', bars: [] };
  const q = ((r.indicators || {}).quote || [])[0] || {};
  const bars = (r.timestamp || []).map((t, i) => [new Date(t * 1000).toISOString(), marketRound((q.open || [])[i]), marketRound((q.high || [])[i]),
    marketRound((q.low || [])[i]), marketRound((q.close || [])[i]), (q.volume || [])[i] || 0]).filter((b) => [1, 2, 3, 4].every((k) => b[k] != null && isFinite(b[k])));
  return { interval: '15m', range: '5d', bars: bars.slice(-400) };
}
const MARKET_SYMBOL_RE = /^[\^A-Za-z0-9.&_-]{1,30}$/;
// GET /api/market/quote?q=<company, index or symbol>, or ?symbol=<the feed's own symbol> to refresh one listing without searching
app.get('/api/market/quote', checkApiKey, async (req, res) => {
  const sym = String(req.query.symbol || '').trim();
  if (sym) {
    res.set('Cache-Control', 'no-store');
    if (!MARKET_SYMBOL_RE.test(sym)) return res.json({ ok: false, message: 'That is not a symbol.' });
    try {
      const quote = await marketQuote(sym);
      if (!quote) return res.json({ ok: false, notFound: true, query: sym, message: 'No price for "' + sym + '".' });
      return res.json({ ok: true, source: MARKET_SOURCE, fetchedAt: new Date().toISOString(), query: sym, quote, news: [], alternatives: [] });
    } catch (e) {
      return res.json({ ok: false, query: sym, message: 'live prices could not be read: ' + (e && e.message || e) });
    }
  }
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (!q) return res.status(400).json({ ok: false, message: 'Say which company or index.' });
  res.set('Cache-Control', 'no-store');
  try {
    const found = await marketSearch(q);
    for (const l of found.listings.slice(0, 3)) {
      const quote = await marketQuote(l.symbol);
      if (!quote) continue;
      if (l.sector) quote.sector = l.sector;
      if (l.industry) quote.industry = l.industry;
      return res.json({ ok: true, source: MARKET_SOURCE, fetchedAt: new Date().toISOString(), query: q, quote,
        news: found.news, alternatives: found.listings.filter((x) => x.symbol !== l.symbol).slice(0, 3) });
    }
    res.json({ ok: false, notFound: true, query: q, message: 'No NSE or BSE listing matched "' + q + '".' });
  } catch (e) {
    // As with NAVs: the feed being down is an answer for LEXI to pass on, not a failed request.
    res.json({ ok: false, query: q, message: e && e.name === 'TimeoutError' ? 'the price feed did not answer in time' : 'live prices could not be read: ' + (e && e.message || e) });
  }
});

/* The candles behind the large chart: open, high, low, close and volume for
   the timeframe asked, in the feed's own bar size for it. */
const MARKET_RANGES = { '1D': ['1d', '5m'], '5D': ['5d', '15m'], '1M': ['1mo', '1d'], '3M': ['3mo', '1d'], '6M': ['6mo', '1d'],
  YTD: ['ytd', '1d'], '1Y': ['1y', '1d'], '5Y': ['5y', '1wk'], ALL: ['max', '1mo'] };
// GET /api/market/candles?symbol=<the feed's symbol>&range=1D|5D|1M|3M|6M|YTD|1Y|5Y|ALL
app.get('/api/market/candles', checkApiKey, async (req, res) => {
  const symbol = String(req.query.symbol || '').trim(), range = String(req.query.range || '6M').toUpperCase(), rg = MARKET_RANGES[range];
  res.set('Cache-Control', 'no-store');
  if (!MARKET_SYMBOL_RE.test(symbol) || !rg) return res.json({ ok: false, message: 'Say which symbol and which range.' });
  try {
    const json = await marketGet('/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=' + rg[0] + '&interval=' + rg[1],
      marketTtl(rg[1].endsWith('m') && rg[1] !== '1mo' ? 20 * 1000 : 45 * 1000));
    const r = json && json.chart && json.chart.result && json.chart.result[0];
    if (!r || !r.meta) return res.json({ ok: false, notFound: true, symbol, message: 'No prices for "' + symbol + '".' });
    const m = r.meta, q = ((r.indicators || {}).quote || [])[0] || {};
    const candles = (r.timestamp || []).map((t, i) => [t * 1000, (q.open || [])[i], (q.high || [])[i], (q.low || [])[i], (q.close || [])[i], (q.volume || [])[i] || 0])
      .filter((c) => [1, 2, 3, 4].every((k) => c[k] != null && isFinite(c[k])))
      .map((c) => [c[0], marketRound(c[1]), marketRound(c[2]), marketRound(c[3]), marketRound(c[4]), c[5]]);
    res.json({ ok: true, source: MARKET_SOURCE, fetchedAt: new Date().toISOString(), symbol: m.symbol || symbol, range, interval: rg[1],
      currency: m.currency || 'INR', price: marketRound(m.regularMarketPrice), time: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : '',
      prevClose: marketRound(m.chartPreviousClose != null ? m.chartPreviousClose : m.previousClose), candles });
  } catch (e) {
    res.json({ ok: false, symbol, message: e && e.name === 'TimeoutError' ? 'the price feed did not answer in time' : 'candles could not be read: ' + (e && e.message || e) });
  }
});

/* =====================================================================
   MARKET SNAPSHOT (07-12-2026)

   Asked: at Punch In, and from a button left of Approvals, a market snapshot —
   the last traded price of Nifty, Sensex, Gold, Silver and Crude oil, each
   one's trend (Positive / Negative / Sideways), and the important economy
   events — read through the firm's own market data API.

   Where the numbers come from:
     - the firm's API, once Setup › Integrations › Market Data is filled in,
       enabled and the provider is not the built-in feed. The Quote endpoint
       is a URL with {{symbol}} in it; each instrument has its own symbol; the
       JSON paths say where the price, the previous close (or the change %)
       and the time are in the answer. The credential is held on the server
       (connections.json) and goes only to that API — never to a browser.
     - otherwise the built-in feed BOSS already uses for prices (Yahoo
       Finance: free, unofficial, may be delayed), always labelled as such.
       Gold, silver and crude are then the international futures, in USD.
   Trend: the day's change against a band (Setup, default ±0.25%): above it
   Positive, below it Negative, inside it Sideways.
   Economy events: what an admin lists on the snapshot itself (config
   marketEvents), plus the API's own events endpoint when one is set.
   Answers are kept for a minute; the page asks again on Refresh.
   ===================================================================== */
/* NSE OVER MCP AS THE SOURCE OF INDIAN INDEX LEVELS (24-12-2026). When the NSE Market Data (MCP) connector is
   enabled, Nifty 50 on the Market Snapshot, and Nifty 50, Nifty Bank, Nifty IT and India VIX on the Markets
   board, are NSE's own figures (1-3 minutes behind the market), each card naming NSE as its source. Sensex is
   BSE's index and gold, silver and crude trade on MCX: NSE has none of them, so they keep their feed. An NSE
   answer that is missing or fails leaves the card on its feed — the page is never emptied by NSE being down. */
const NseMcp = require('./nse-mcp');
const NSE_INDEX_NAMES = ['NIFTY 50', 'NIFTY BANK', 'NIFTY IT', 'INDIA VIX'];
const NSE_BOARD_NAMES = { '^NSEI': 'NIFTY 50', '^NSEBANK': 'NIFTY BANK', '^CNXIT': 'NIFTY IT', '^INDIAVIX': 'INDIA VIX' };
const NSE_SOURCE = 'NSE (official MCP, 1-3 min delayed)';
function nseConf(evenIfOff) {
  const c = connections.nsemcp || {};
  const cfg = c.config || {};
  return { on: !!c.enabled || !!evenIfOff, rtUrl: String(cfg.rtUrl || '').trim() || NseMcp.NSE_MCP_DEFAULTS.rtUrl,
    histUrl: String(cfg.histUrl || '').trim() || NseMcp.NSE_MCP_DEFAULTS.histUrl, token: String((c.secrets || {}).token || '') };
}
function nseTime(t) {
  if (!t) return '';
  const s = String(t).trim();
  if (/^\d{10,13}$/.test(s)) return new Date(Number(s) > 1e12 ? Number(s) : Number(s) * 1000).toISOString();
  const zoned = /[zZ]$|[+-]\d\d:?\d\d$|GMT/.test(s);
  /* NSE's local strings are IST: "24-Dec-2026 15:30:00", "2026-12-24 15:30:00", "2026-12-24T15:30:00" */
  const d = zoned || !/\d{1,2}:\d{2}/.test(s) ? new Date(s)
    : /^\d{4}-\d\d-\d\dT/.test(s) ? new Date(s + '+05:30') : new Date(s + ' GMT+0530');
  return isNaN(d) ? '' : d.toISOString();
}
/* [[item, 'NIFTY 50'], …] — each item takes NSE's level when NSE has it. band: the Snapshot's trend band, or null. */
async function nseOverlay(pairs, band) {
  const n = nseConf();
  if (!n.on || !pairs.length) return null;
  try {
    const lv = await NseMcp.indexLevels(n.rtUrl, n.token, pairs.map((p) => p[1]));
    pairs.forEach(([item, name]) => {
      const q = lv.got[name];
      if (!q) return;
      const time = nseTime(q.time) || new Date().toISOString();
      const age = Math.max(0, Math.round((Date.now() - Date.parse(time)) / 60000));
      delete item.error;
      Object.assign(item, { price: marketRound(q.price), prevClose: marketRound(q.prevClose), change: marketRound(q.change), changePct: marketRound(q.changePct),
        time, source: NSE_SOURCE, unit: 'points', note: 'NSE (official MCP)' + (item.spark && item.spark.length ? ' · line: ' + MARKET_BUILTIN_SOURCE.replace(/ \(.*$/, '') : '') });
      if (band != null) item.trend = marketTrendOf(item.changePct, band);
      if (item.freshness) { item.freshness = age < 30 ? 'delayed' : 'last'; item.delayMin = age; }
    });
    const used = pairs.filter((p) => lv.got[p[1]]).length;
    return { ok: used > 0, used, of: pairs.length, message: used === pairs.length ? '' : (lv.errors[0] || 'NSE gave no level for ' + pairs.filter((p) => !lv.got[p[1]]).map((p) => p[1]).join(', ')) };
  } catch (e) {
    return { ok: false, used: 0, of: pairs.length, message: e.message };
  }
}

const MARKET_INSTRUMENTS = [
  { key: 'nifty', label: 'Nifty 50', cfg: 'symNifty', builtin: '^NSEI', builtinUnit: 'points' },
  { key: 'sensex', label: 'Sensex', cfg: 'symSensex', builtin: '^BSESN', builtinUnit: 'points' },
  { key: 'gold', label: 'Gold', cfg: 'symGold', builtin: 'GC=F', builtinUnit: 'USD / oz (COMEX futures)' },
  { key: 'silver', label: 'Silver', cfg: 'symSilver', builtin: 'SI=F', builtinUnit: 'USD / oz (COMEX futures)' },
  { key: 'crude', label: 'Crude Oil', cfg: 'symCrude', builtin: 'CL=F', builtinUnit: 'USD / barrel (NYMEX futures)' },
];
const MARKET_BUILTIN_SOURCE = 'Built-in feed (Yahoo Finance — free, may be delayed)';
let marketSnapCache = null;
/* "data.quotes.0.ltp", "data.quotes[0].ltp" — a dotted path into the API's answer. */
function marketJsonPath(obj, path) {
  if (!path) return undefined;
  return String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)
    .reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function marketNum(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[,\s₹$%]/g, ''));
  return isFinite(n) ? n : null;
}
function marketTrendOf(pct, band) {
  if (pct == null || !isFinite(pct)) return null;
  return pct > band ? 'Positive' : pct < -band ? 'Negative' : 'Sideways';
}
function marketCustomOn(c) {
  const cfg = (c && c.config) || {};
  return !!(c && c.enabled && cfg.provider && !/built-in/i.test(cfg.provider) && cfg.testUrl);
}
/* One call to the firm's API, with its credential. Plain http only to this machine itself (a local relay). */
function marketApiGet(cfg, secrets, url) {
  return new Promise((resolve) => {
    const probe = buildHttpsProbe(Object.assign({}, cfg, { testUrl: url }), secrets || {});
    if (probe.error) return resolve({ ok: false, message: probe.error });
    let loop = false; try { loop = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(probe.url).hostname); } catch (e) {}
    httpsProbeJson(Object.assign({}, probe, { timeout: 10000, allowHttp: loop }), resolve);
  });
}
async function marketCustomItem(inst, cfg, secrets, band) {
  const sym = String(cfg[inst.cfg] || '').trim();
  const base = { key: inst.key, label: inst.label, symbol: sym, unit: cfg[inst.cfg + 'Unit'] || '' };
  if (!sym) return Object.assign(base, { error: 'No symbol is set for ' + inst.label + ' in Setup › Integrations & API › Connections › Market Data.' });
  const url = String(cfg.testUrl).replace(/\{\{symbol\}\}/g, encodeURIComponent(sym));
  const r = await marketApiGet(cfg, secrets, url);
  if (!r.ok || !r.json) return Object.assign(base, { error: r.ok ? 'The API did not answer with JSON.' : r.message });
  const price = marketNum(marketJsonPath(r.json, cfg.pricePath || 'price'));
  if (price == null) return Object.assign(base, { error: 'No price at "' + (cfg.pricePath || 'price') + '" in the API’s answer.' });
  const prev = marketNum(marketJsonPath(r.json, cfg.prevClosePath));
  let pct = marketNum(marketJsonPath(r.json, cfg.changePctPath));
  if (pct == null && prev) pct = (price / prev - 1) * 100;
  let change = marketNum(marketJsonPath(r.json, cfg.changePath));
  if (change == null && prev) change = price - prev;
  const t = marketJsonPath(r.json, cfg.timePath);
  return Object.assign(base, { price: marketRound(price), prevClose: marketRound(prev), change: marketRound(change), changePct: marketRound(pct),
    trend: marketTrendOf(pct, band), time: t ? (isFinite(Number(t)) ? new Date(Number(t) > 1e12 ? Number(t) : Number(t) * 1000).toISOString() : String(t)) : '' });
}
async function marketBuiltinItem(inst, band) {
  const base = { key: inst.key, label: inst.label, symbol: inst.builtin, unit: inst.builtinUnit };
  try {
    const q = await marketQuote(inst.builtin);
    if (!q) return Object.assign(base, { error: 'The built-in feed has no price for ' + inst.label + '.' });
    return Object.assign(base, { price: q.price, prevClose: q.prevClose, change: q.change, changePct: q.changePct, trend: marketTrendOf(q.changePct, band), time: q.time });
  } catch (e) {
    return Object.assign(base, { error: 'The built-in feed could not be read: ' + (e && e.message || e) });
  }
}
async function marketSnapshot(force) {
  const ttl = marketTtl(60 * 1000);
  if (!force && marketSnapCache && Date.now() - marketSnapCache.at < ttl) return marketSnapCache.value;
  const c = connections.marketdata || {};
  const cfg = c.config || {}, secrets = c.secrets || {};
  const custom = marketCustomOn(c);
  const band = Math.max(0, Number(cfg.trendBand) || 0.25);
  const items = await Promise.all(MARKET_INSTRUMENTS.map((i) => (custom ? marketCustomItem(i, cfg, secrets, band) : marketBuiltinItem(i, band))));
  const today = bizNow().date, until = new Date(Date.parse(today + 'T00:00:00Z') + 7 * 86400000).toISOString().slice(0, 10);
  const events = ((storeValue('config', {}) || {}).marketEvents || []).filter((e) => e && e.title && e.date >= today && e.date <= until)
    .map((e) => ({ date: e.date, time: e.time || '', title: e.title, impact: e.impact || '', country: e.country || '', source: 'BOSS' }));
  let eventsError = '';
  if (custom && cfg.eventsUrl) {
    const r = await marketApiGet(cfg, secrets, String(cfg.eventsUrl));
    const list = r.ok && r.json ? marketJsonPath(r.json, cfg.eventsPath) : null;
    const arr = Array.isArray(list) ? list : (r.ok && Array.isArray(r.json) && !cfg.eventsPath ? r.json : null);
    if (!arr) eventsError = r.ok ? 'No list of events at "' + (cfg.eventsPath || '(the whole answer)') + '".' : r.message;
    else arr.slice(0, 40).forEach((x) => {
      const title = marketJsonPath(x, cfg.eventTitlePath || 'title');
      if (!title) return;
      const when = String(marketJsonPath(x, cfg.eventDatePath || 'date') || '');
      events.push({ date: when.slice(0, 10), time: when.length > 10 ? when.slice(11, 16) : '', title: String(title).slice(0, 200),
        impact: String(marketJsonPath(x, cfg.eventImpactPath || 'impact') || ''), country: String(marketJsonPath(x, cfg.eventCountryPath || 'country') || ''), source: 'API' });
    });
  }
  events.sort((a, b) => String(a.date + a.time).localeCompare(String(b.date + b.time)));
  const nse = await nseOverlay(items.filter((i) => i.key === 'nifty').map((i) => [i, 'NIFTY 50']), band);
  const value = { ok: true, custom, source: custom ? (cfg.provider || 'Your market data API') : MARKET_BUILTIN_SOURCE,
    fetchedAt: new Date().toISOString(), trendBand: band, items, events, eventsError, nse };
  marketSnapCache = { at: Date.now(), value };
  return value;
}
/* =====================================================================
   MARKET DATA BOARD (08-12-2026)

   Asked: market data like the Market Intelligence page in the screenshot —
   Indian indices, global markets, gold and commodities, currency and yields —
   "the difference is that commodities and currency is separated". So the
   board has five sections: Indian Indices, Global Markets, Commodities,
   Currency, Bond Yields. Each card: last price, the day's change, a line of
   the latest session, and how fresh the price is — "live" (under 2 minutes
   old), "delayed N min" (under 30), otherwise "last price · <when>" (the
   market is shut). Read from the built-in feed (Yahoo Finance, free,
   unofficial, may be delayed), named on the page; one minute's cache.
   ===================================================================== */
const MARKET_BOARD = [
  { id: 'indian', title: 'Indian Indices', items: [
    ['^NSEI', 'NIFTY 50'], ['^BSESN', 'SENSEX'], ['^NSEBANK', 'NIFTY Bank'], ['^CNXIT', 'NIFTY IT'], ['^INDIAVIX', 'India VIX']] },
  { id: 'global', title: 'Global Markets', items: [
    ['^GSPC', 'S&P 500'], ['^IXIC', 'Nasdaq'], ['^DJI', 'Dow Jones'], ['^FTSE', 'FTSE 100'], ['^N225', 'Nikkei 225'], ['^HSI', 'Hang Seng']] },
  { id: 'commodities', title: 'Commodities', items: [
    ['GOLDBEES.NS', 'Gold (Nippon Gold ETF, ₹)'], ['GC=F', 'Gold (USD/oz)'], ['SI=F', 'Silver (USD/oz)'], ['CL=F', 'Crude oil (USD/bbl)'], ['NG=F', 'Natural gas (USD/MMBtu)'], ['HG=F', 'Copper (USD/lb)']] },
  { id: 'currency', title: 'Currency', items: [
    ['INR=X', 'USD / INR'], ['EURINR=X', 'EUR / INR'], ['GBPINR=X', 'GBP / INR'], ['JPYINR=X', 'JPY / INR'], ['DX-Y.NYB', 'US Dollar Index']] },
  { id: 'yields', title: 'Bond Yields', items: [['^TNX', 'US 10-year yield'], ['^FVX', 'US 5-year yield']] },
];
async function marketBoardItem(symbol, label) {
  const base = { symbol, label };
  try {
    let json = await marketGet('/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=1d&interval=5m', marketTtl(60 * 1000));
    let r = json && json.chart && json.chart.result && json.chart.result[0];
    const pts = (x) => { const q = (((x || {}).indicators || {}).quote || [])[0] || {};
      return (x && x.timestamp || []).map((t, i) => [t * 1000, (q.close || [])[i]]).filter((p) => p[1] != null && isFinite(p[1])); };
    if (!r || pts(r).length < 2) {   // a quiet day: the last five days instead
      json = await marketGet('/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=5d&interval=30m', marketTtl(60 * 1000));
      r = (json && json.chart && json.chart.result && json.chart.result[0]) || r;
    }
    if (!r || !r.meta) return Object.assign(base, { error: 'No price from the feed.' });
    const m = r.meta, p = pts(r);
    const price = m.regularMarketPrice != null ? m.regularMarketPrice : (p.length ? p[p.length - 1][1] : null);
    if (price == null) return Object.assign(base, { error: 'No price from the feed.' });
    const time = m.regularMarketTime ? m.regularMarketTime * 1000 : (p.length ? p[p.length - 1][0] : Date.now());
    let prev = m.previousClose != null ? m.previousClose : (m.chartPreviousClose != null ? m.chartPreviousClose : null);
    if (prev == null && p.length > 1) prev = p[p.length - 2][1];
    const step = Math.max(1, Math.ceil(p.length / 48));
    const spark = p.filter((x, i) => i % step === 0 || i === p.length - 1).map((x) => marketRound(x[1]));
    const age = Math.max(0, Math.round((Date.now() - time) / 60000));
    return Object.assign(base, { price: marketRound(price), prevClose: marketRound(prev), change: prev ? marketRound(price - prev) : null,
      changePct: prev ? marketRound((price / prev - 1) * 100) : null, currency: m.currency || '', time: new Date(time).toISOString(),
      freshness: age < 2 ? 'live' : age < 30 ? 'delayed' : 'last', delayMin: age, spark });
  } catch (e) { return Object.assign(base, { error: 'The feed could not be read: ' + (e && e.message || e) }); }
}
/* GOLD, SILVER AND CRUDE IN RUPEES (09-12-2026, b2c_changes_09-12 §4). Asked for in ₹, from MCX. MCX prices
   come only through a licensed feed (a broker's API such as Kite / Upstox / Angel, or a data vendor); the
   built-in feed has none. So:
   - when the Market Data connector is set up (Setup › Integrations & API › Connections › Market Data) with
     symbols for Gold, Silver and Crude Oil, these three cards are that API's MCX prices, named as such;
   - until then they are the international futures converted at the day's USD/INR — gold per 10 g, silver
     per kg, crude per barrel — and every card says plainly that it is not the MCX price (MCX trades higher
     by the import duty and taxes). */
const TROY_OZ_G = 31.1034768;
const MARKET_INR = [
  { key: 'gold', cfg: 'symGold', label: 'Gold (₹ / 10 g)', from: 'GC=F', per: 10 / TROY_OZ_G, mcxUnit: '₹ / 10 g' },
  { key: 'silver', cfg: 'symSilver', label: 'Silver (₹ / kg)', from: 'SI=F', per: 1000 / TROY_OZ_G, mcxUnit: '₹ / kg' },
  { key: 'crude', cfg: 'symCrude', label: 'Crude oil (₹ / bbl)', from: 'CL=F', per: 1, mcxUnit: '₹ / bbl' },
];
async function marketInrItems(bySymbol) {
  const c = connections.marketdata || {};
  const cfg = c.config || {};
  if (marketCustomOn(c) && MARKET_INR.some((m) => String(cfg[m.cfg] || '').trim())) {
    const band = Math.max(0, Number(cfg.trendBand) || 0.25);
    return Promise.all(MARKET_INR.map(async (m) => {
      const inst = MARKET_INSTRUMENTS.find((i) => i.key === m.key);
      const r = await marketCustomItem(inst, cfg, c.secrets || {}, band);
      const unit = r.unit || m.mcxUnit;
      return Object.assign({}, r, { symbol: r.symbol || m.key, label: m.label.replace(/\(.*\)/, '(MCX' + (unit ? ', ' + unit : '') + ')'),
        note: 'MCX · ' + (cfg.provider || 'your market data API'), freshness: r.time ? undefined : 'last' });
    }));
  }
  const fx = bySymbol['INR=X'];
  return MARKET_INR.map((m) => {
    const q = bySymbol[m.from];
    const base = { symbol: m.from + '×INR', label: m.label };
    if (!fx || fx.price == null) return Object.assign(base, { error: 'No USD/INR rate to convert with.' });
    if (!q || q.price == null) return Object.assign(base, { error: (q && q.error) || 'No international price to convert.' });
    const k = fx.price * m.per, conv = (v) => (v == null ? null : marketRound(v * k));
    return Object.assign(base, { price: conv(q.price), prevClose: conv(q.prevClose), change: conv(q.change), changePct: q.changePct,
      currency: 'INR', time: q.time, freshness: q.freshness, delayMin: q.delayMin, spark: (q.spark || []).map(conv),
      note: '≈ international price × USD/INR — not the MCX price', approx: true });
  });
}
let marketBoardCache = null;
async function marketBoard(force) {
  if (!force && marketBoardCache && Date.now() - marketBoardCache.at < marketTtl(60 * 1000)) return marketBoardCache.value;
  const sections = await Promise.all(MARKET_BOARD.map(async (sec) => ({ id: sec.id, title: sec.title,
    items: await Promise.all(sec.items.map(([sym, label]) => marketBoardItem(sym, label))) })));
  try {
    const bySymbol = {};
    sections.forEach((sec) => sec.items.forEach((i) => { bySymbol[i.symbol] = i; }));
    const com = sections.find((sec) => sec.id === 'commodities');
    if (com) com.items = (await marketInrItems(bySymbol)).concat(com.items);
  } catch (e) { console.error('market INR commodities', e && e.message); }
  const ind = sections.find((sec) => sec.id === 'indian');
  const nse = ind ? await nseOverlay(ind.items.filter((i) => NSE_BOARD_NAMES[i.symbol]).map((i) => [i, NSE_BOARD_NAMES[i.symbol]]), null) : null;
  const value = { ok: true, source: MARKET_BUILTIN_SOURCE, fetchedAt: new Date().toISOString(), sections, nse };
  marketBoardCache = { at: Date.now(), value };
  return value;
}
// GET /api/market/board[?refresh=1] — anybody signed in.
app.get('/api/market/board', checkApiKey, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(await marketBoard(req.query.refresh === '1')); }
  catch (e) { res.json({ ok: false, message: 'The market data could not be read: ' + (e && e.message || e) }); }
});
/* NSE's tools, for Setup's "Try a tool" and anything else in BOSS that wants NSE data (24-12-2026).
   GET  /api/nse/tools                      → both servers' tools, with their inputs
   POST /api/nse/call {server, tool, args}  → that tool's answer (server: 'rt' near real-time, 'hist' historical)
   Every NSE tool only reads public market data; the address called is the one saved in Setup. */
app.get('/api/nse/tools', checkApiKey, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const n = nseConf(true);
  const one = (url) => NseMcp.listTools(url, n.token, req.query.refresh === '1').then((tools) => ({ ok: true, tools }), (e) => ({ ok: false, message: e.message, tools: [] }));
  const [rt, hist] = await Promise.all([one(n.rtUrl), one(n.histUrl)]);
  res.json({ ok: rt.ok || hist.ok, enabled: !!(connections.nsemcp || {}).enabled, rt, hist });
});
app.post('/api/nse/call', checkApiKey, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const b = req.body || {};
  const n = nseConf(true);
  const url = b.server === 'hist' ? n.histUrl : n.rtUrl;
  const tool = String(b.tool || '');
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(tool)) return res.status(400).json({ ok: false, message: 'Which tool?' });
  const args = b.args && typeof b.args === 'object' && !Array.isArray(b.args) ? b.args : {};
  try { res.json({ ok: true, server: b.server === 'hist' ? 'hist' : 'rt', tool, data: await NseMcp.callTool(url, n.token, tool, args) }); }
  catch (e) { res.json({ ok: false, message: e.message }); }
});
// GET /api/market/snapshot[?refresh=1] — anybody signed in.
app.get('/api/market/snapshot', checkApiKey, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json(await marketSnapshot(req.query.refresh === '1')); }
  catch (e) { res.json({ ok: false, message: 'The market snapshot could not be read: ' + (e && e.message || e) }); }
});

// One send, whether it came from the CRM or from a client's own page. `allowed`
// is null for a signed-in sender and a list of addresses for a public one, so a
// form link can write to the people it concerns and to nobody else.
function sendMailRequest(body, res, allowed) {
  sendMail(body, allowed, (status, json) => res.status(status).json(json));
}
// The same send for the server's own letters (a sign-in code), which have
// no request to answer: done(status, { ok, message }).
/* TWO CHANNELS: INTERNAL AND EXTERNAL (07-12-2026, Changes_B2C_07-12 §4).

   Every mail BOSS sends — from a page, a client's own link, a sign-in code, a reminder — comes through
   sendMail(), so the channel is chosen here and nowhere else:

   - INTERNAL (connector `emailInternal`, BOSS@finowise.in): every recipient is one of the firm's own
     people — a team member's address on file, or a sign-in account's.
   - EXTERNAL (connector `email`, noreply@finowise.in): anything with even one recipient outside the
     firm — a client, a lead, anybody else. A letter to a client copied to the RM is client-facing.

   A sender may name the channel (body.channel). Naming "internal" for a letter that reaches somebody
   outside is refused, so an internal message cannot leak out through the wrong door; naming "external"
   is always allowed. A channel that is set up but switched off, or failing its test, sends nothing and
   says so — never a quiet detour through the other one.

   Until the Internal channel is set up at all (no SMTP host saved on it), internal mail keeps going the
   way all mail went before, through the one connector the firm has, and is logged as such — so sign-in
   codes and password links keep arriving while the firm sets the second channel up. Every attempt, sent
   or not, is written to the delivery log (mail-log.json beside connections.json), channel by channel. */
const MAIL_LOG_FILE = process.env.CRM_MAIL_LOG_FILE || path.join(path.dirname(CONN_FILE), 'mail-log.json');
const MAIL_LOG_MAX = 4000;
let mailLog = (() => { try { const v = JSON.parse(fs.readFileSync(MAIL_LOG_FILE, 'utf8')); return Array.isArray(v) ? v : []; } catch (e) { return []; } })();
let mailLogTimer = null;
function mailLogAdd(row) {
  mailLog.push(Object.assign({ id: 'ML-' + crypto.randomBytes(5).toString('hex'), at: new Date().toISOString() }, row));
  if (mailLog.length > MAIL_LOG_MAX) mailLog = mailLog.slice(-MAIL_LOG_MAX);
  if (mailLogTimer) return;
  mailLogTimer = setTimeout(() => {
    mailLogTimer = null;
    try { fs.writeFileSync(MAIL_LOG_FILE, JSON.stringify(mailLog), { mode: 0o600 }); } catch (e) { console.error('mail log not written:', e.message); }
  }, 300);
}
/* Every address that is one of the firm's own people. */
function internalAddresses() {
  const set = new Set();
  const add = (a) => { if (a && ADDRESS_RE.test(String(a).trim())) set.add(String(a).trim().toLowerCase()); };
  storeRows('team').forEach((m) => { if (m && !m.deletedAt) ['email', 'officialEmail', 'personalEmail', 'workEmail'].forEach((k) => add(m[k])); });
  try { listUsers.all().forEach((u) => { if (u.active !== 0) add(u.email); }); } catch (e) { /* no accounts table */ }
  ['email', 'emailInternal'].forEach((id) => { const c = (connections[id] || {}).config || {}; add(c.fromEmail || c.username); });
  return set;
}
/* Every address on a client's or a lead's record. A letter to one of these is client-facing, even when the
   same address is also on a team member (somebody testing with their own address, an employee who is also a
   client): routed by the address alone it went by the Internal channel, and so reached the client while the
   External channel was switched off (fixed 09-12-2026). Only a letter the server itself names "internal" —
   a sign-in code, a password link, a notice to a team member — may go internally to such an address. */
function clientAddresses() {
  const set = new Set();
  const add = (a) => { if (a && ADDRESS_RE.test(String(a).trim())) set.add(String(a).trim().toLowerCase()); };
  ['clients', 'leads'].forEach((k) => storeList(k).forEach((r) => {
    if (r && !r.deletedAt) ['email', 'contactEmail', 'alternateEmail', 'secondaryEmail'].forEach((f) => add(r[f]));
  }));
  return set;
}
function mailChannelSetUp(id) { const c = connections[id]; return !!(c && c.config && c.config.host); }
/* Which channel a letter goes by, and which connector carries it. */
function mailRoute(to, cc, asked) {
  const mine = internalAddresses();
  const outside = to.concat(cc).filter((a) => !mine.has(a.toLowerCase()));
  const want = asked === 'internal' || asked === 'external' ? asked : '';
  if (want === 'internal' && outside.length)
    return { error: 'This is an internal message, and ' + outside[0] + ' is not one of the firm\'s people. Internal mail goes only to the firm\'s own addresses.' };
  const clients = want ? null : clientAddresses();
  const clientFacing = clients ? to.concat(cc).some((a) => clients.has(a.toLowerCase())) : false;
  const channel = want || (outside.length || clientFacing ? 'external' : 'internal');
  if (channel === 'internal' && !mailChannelSetUp('emailInternal'))
    return { channel, id: 'email', single: true };          // not set up yet: the one connector the firm has
  return { channel, id: channel === 'internal' ? 'emailInternal' : 'email', single: false };
}
const MAIL_CHANNEL_NAME = { internal: 'Internal', external: 'External' };
/* extra (server letters only, never from a request): { textAlt, inline } — see buildMessage. */
function sendMail(body, allowed, done, extra) {
  const to = cleanAddresses(body.to), cc = cleanAddresses(body.cc);
  if (!to.length) return done(400, { ok: false, message: 'No recipient.' });
  const bad = to.concat(cc).find(a => !ADDRESS_RE.test(a));
  if (bad) return done(400, { ok: false, message: '"' + bad + '" is not a usable email address.' });
  if (allowed) {
    const set = new Set(allowed.filter(Boolean).map((a) => String(a).toLowerCase()));
    const outside = to.concat(cc).find((a) => !set.has(a.toLowerCase()));
    if (outside) return done(403, { ok: false,
      message: 'This link may only write to the people it concerns, not to ' + outside + '.' });
  }
  const route = mailRoute(to, cc, String(body.channel || '').toLowerCase());
  const log = (ok, message, extra) => mailLogAdd(Object.assign({ channel: route.channel || 'internal', connector: route.id || '', single: !!route.single,
    to, cc, subject: String(body.subject || '(no subject)').slice(0, 300), ok: !!ok, status: ok ? 'Sent' : 'Failed', message: String(message || '').slice(0, 500),
    source: String(body.source || (allowed ? 'Client page' : 'BOSS')).slice(0, 80) }, extra || {}));
  const refuse = (status, json) => { log(false, json.message, { status: 'Not Sent' }); return done(status, Object.assign({ channel: route.channel ? MAIL_CHANNEL_NAME[route.channel] : '' }, json)); };
  if (route.error) return refuse(409, { ok: false, message: route.error });
  const c = connections[route.id];
  const config = (c && c.config) || {}, secrets = (c && c.secrets) || {};
  const label = route.id === 'emailInternal' ? 'The Internal email channel' : route.single ? 'The email connector' : 'The External email channel';
  const where = ' (Setup → Communication Management)';

  if (!c || !config.host) return refuse(409, { ok: false, notConfigured: true,
    message: route.single ? 'No email connector is set up yet. Add your SMTP details under Setup → Communication Management.' : label + ' is not set up yet' + where + '.' });
  if (!c.enabled) return refuse(409, { ok: false, notConfigured: true,
    message: label + ' is switched off. Tick "Enable this channel" on it and test the connection' + where + '.' });
  if (c.status !== 'Connected') return refuse(409, { ok: false, notConfigured: true,
    message: label + ' has not passed a connection test' + (c.lastTestMessage ? ' — ' + c.lastTestMessage : '') + '.' });

  const fromEmail = (config.fromEmail || config.username || '').trim();
  if (!ADDRESS_RE.test(fromEmail)) return refuse(409, { ok: false, notConfigured: true,
    message: label + ' has no usable From address. Set From Email on it.' });

  // Attachments are capped well under the JSON body limit, so a huge file is
  // refused with a sentence rather than by the request dying halfway.
  const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, 10) : [];
  let attachBytes = 0;
  for (const a of attachments) {
    if (!a || typeof a.content !== 'string') return done(400, { ok: false, message: 'An attachment had no content.' });
    if (!/^[A-Za-z0-9+/=\s]*$/.test(a.content)) return done(400, { ok: false, message: 'An attachment was not base64.' });
    attachBytes += Math.ceil(a.content.replace(/\s/g, '').length * 3 / 4);
  }
  if (attachBytes > 12 * 1024 * 1024) return refuse(413, { ok: false,
    message: 'The attachments come to ' + Math.round(attachBytes / (1024 * 1024)) + 'MB. Most mailboxes refuse anything over about 10MB — send a link instead.' });

  const msg = buildMessage({
    fromEmail, fromName: config.fromName, to, cc,
    replyTo: (body.replyTo || '').trim() || undefined,
    subject: body.subject || '(no subject)',
    body: body.body || '',
    html: !!body.html,
    attachments,
    textAlt: extra && extra.textAlt, inline: extra && extra.inline,
  });
  smtpSession({
    host: config.host,
    port: Number(config.port) || (config.secure ? 465 : 587),
    secure: !!config.secure,
    username: config.username || '',
    password: secrets.password || '',
    message: { from: fromEmail, to: to.concat(cc), body: msg.text },
  }, (result) => {
    log(result.ok, result.message, { from: fromEmail });
    done(200, { ok: !!result.ok, message: result.message, messageId: result.ok ? msg.messageId : undefined,
      from: fromEmail, to, cc, channel: MAIL_CHANNEL_NAME[route.channel], singleChannel: !!route.single });
  });
}
/* Who may read the delivery log and the channels' state: an Admin, or a member who manages module settings. */
function mailAdminOk(req) {
  const user = signedInUser(req);
  if (!user) return true;                                   // the API key alone (scripts, tests before sign-in)
  if (user.role === 'admin') return true;
  const m = memberOfUser(user);
  return !!(m && (m.role === 'Admin' || (m.adminFlags && m.adminFlags.manageModuleSettings)));
}
function mailChannelState(id) {
  const c = connections[id] || {}, cfg = c.config || {};
  return { setUp: !!cfg.host, enabled: !!c.enabled, connected: c.status === 'Connected', status: c.status || '',
    from: cfg.fromEmail || cfg.username || '', fromName: cfg.fromName || '', host: cfg.host || '', lastTestAt: c.lastTestAt || '', lastTestMessage: c.lastTestMessage || '' };
}
// GET /api/mail/channels — the two channels, and whether internal mail is still on the single connector.
app.get('/api/mail/channels', checkApiKey, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const since = Date.now() - 7 * 86400000;
  const recent = (ch) => { const l = mailLog.filter((r) => r.channel === ch && Date.parse(r.at) >= since);
    return { sent: l.filter((r) => r.ok).length, failed: l.filter((r) => !r.ok).length, last: (l[l.length - 1] || {}).at || '' }; };
  res.json({ ok: true, internal: Object.assign(mailChannelState('emailInternal'), { last7: recent('internal') }),
    external: Object.assign(mailChannelState('email'), { last7: recent('external') }), singleChannel: !mailChannelSetUp('emailInternal') });
});
// GET /api/mail/log?channel=internal|external&status=Sent|Failed|Not Sent&q=&limit= — newest first.
app.get('/api/mail/log', checkApiKey, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!mailAdminOk(req)) return res.status(403).json({ ok: false, message: 'Only an Admin, or a member who manages module settings, can read the delivery log.' });
  const ch = String(req.query.channel || ''), st = String(req.query.status || ''), q = String(req.query.q || '').toLowerCase();
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
  const rows = [];
  for (let i = mailLog.length - 1; i >= 0 && rows.length < limit; i--) {
    const r = mailLog[i];
    if (ch && r.channel !== ch) continue;
    if (st && r.status !== st) continue;
    if (q && ![r.subject, (r.to || []).join(' '), (r.cc || []).join(' '), r.message, r.source].join(' ').toLowerCase().includes(q)) continue;
    rows.push(r);
  }
  res.json({ ok: true, rows, total: mailLog.length });
});

/* ---------------------------------------------------------------------
   API CONNECTORS

   A connector is a piece of configuration the firm writes in Setup: an
   external system, a URL, an authentication method, a module and a
   field map. It lives in the CRM's own store like everything else the
   firm configures — except its credential, which lives here, beside the
   SMTP password, in connections.json outside the repository. The
   browser can set it and can say whether one is stored; it can never
   read one back.

   Three things have to happen on the server rather than in the page.

   1. THE CREDENTIAL. A key in the browser is a key in the DOM, in the
      backup file and in anybody's devtools. It is written once and
      never served.
   2. THE CALL. A page cannot call an arbitrary API anyway — the browser
      refuses it without CORS the other side has no reason to grant —
      and a call made here can have the credential attached without the
      page ever holding it.
   3. THE OTHER DIRECTION. An external system that wants BOSS data, or
      wants to push into BOSS, needs somewhere to knock. That is
      /api/share/:id, authorised by a token held here, which answers
      from this server's own copy of the store.

   The proxy is an admin tool that makes the server fetch a URL, so it
   is deliberately narrow: https only, no private or loopback address,
   one call per request, a size cap and a timeout.
   --------------------------------------------------------------------- */
const API_CONN_PREFIX = 'apiconn:';
function apiConnEntry(id) {
  return connections[API_CONN_PREFIX + id] || { secrets: {} };
}
/* An address this server must not be talked into fetching. The proxy is
   open to an administrator by design; it is not a way to reach whatever
   else happens to be listening on this machine or its network. */
function privateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '[::1]') return true;
  if (/\.(internal|local|lan|home|intranet)$/.test(h)) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = +m[1], b = +m[2];
  if (a === 127 || a === 0 || a === 10) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}
/* The one outbound call, with the stored credential put on it here. */
function apiConnFetch(opts, cb) {
  cb = callOnce(cb);
  let target;
  try { target = new URL(opts.url); } catch (e) { return cb({ ok: false, status: 0, message: 'That is not a valid URL.' }); }
  if (target.protocol !== 'https:')
    return cb({ ok: false, status: 0, message: 'Use an https:// endpoint — a credential must not travel over plain http.' });
  if (privateHost(target.hostname))
    return cb({ ok: false, status: 0, message: 'That address is on this server\'s own network, which a connector may not reach.' });
  const started = Date.now();
  const req = https.request({
    hostname: target.hostname, port: target.port || 443,
    path: target.pathname + target.search, method: opts.method || 'GET',
    headers: Object.assign({ 'User-Agent': 'BOSS-CRM/1.0', 'Accept': 'application/json' }, opts.headers || {}),
    timeout: Number(opts.timeout) || 20000,
  }, (res) => {
    let data = '', over = false;
    res.on('close', () => { if (!res.complete) cb({ ok: false, status: 0, message: 'Could not reach it — the connection closed before the reply was complete.' }); });
    res.setEncoding('utf8');
    res.on('data', d => { if (data.length < 400000) data += d; else over = true; });
    res.on('end', () => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      let json = null;
      try { json = JSON.parse(data); } catch (e) { /* not json, which is itself informative */ }
      cb({
        ok, status: res.statusCode, json,
        text: json ? null : data.slice(0, 4000),
        truncated: over, ms: Date.now() - started,
        message: ok ? ('HTTP ' + res.statusCode)
          : ('HTTP ' + res.statusCode + ' ' + (res.statusMessage || '')
             + (data ? ' — ' + data.trim().replace(/\s+/g, ' ').slice(0, 300) : '')),
      });
    });
  });
  req.on('timeout', () => { req.destroy(); cb({ ok: false, status: 0, message: 'The external system did not answer in time.' }); });
  req.on('error', e => cb({ ok: false, status: 0, message: 'Could not reach it — ' + e.message }));
  if (opts.body) req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
  req.end();
}
// GET /api/apiconnectors -> which connectors hold a credential, and nothing else
app.get('/api/apiconnectors', checkApiKey, (req, res) => {
  const out = {};
  Object.keys(connections).forEach(k => {
    if (k.indexOf(API_CONN_PREFIX) !== 0) return;
    const s = connections[k].secrets || {};
    out[k.slice(API_CONN_PREFIX.length)] = {
      hasSecret: !!(s.secret && String(s.secret).length),
      hasShareToken: !!(s.shareToken && String(s.shareToken).length),
      updatedAt: connections[k].updatedAt || null,
    };
  });
  res.json({ connectors: out });
});
/* PUT /api/apiconnectors/:id  { secret, shareToken }
   '' leaves what is stored alone; null clears it; anything else replaces
   it. Nothing here is ever read back out. */
app.put('/api/apiconnectors/:id', checkApiKey, (req, res) => {
  const id = String(req.params.id || '').slice(0, 80);
  if (!/^[A-Za-z0-9_\-:.]+$/.test(id)) return res.status(400).json({ error: 'bad connector id' });
  const key = API_CONN_PREFIX + id;
  const entry = connections[key] || { secrets: {} };
  entry.secrets = entry.secrets || {};
  ['secret', 'shareToken'].forEach(k => {
    const v = (req.body || {})[k];
    if (v === null) { delete entry.secrets[k]; return; }
    if (typeof v === 'string' && v.length) entry.secrets[k] = v;
  });
  entry.updatedAt = new Date().toISOString();
  connections[key] = entry;
  writeConnections();
  const s = entry.secrets;
  res.json({ id, hasSecret: !!s.secret, hasShareToken: !!s.shareToken });
});
app.delete('/api/apiconnectors/:id', checkApiKey, (req, res) => {
  const key = API_CONN_PREFIX + req.params.id;
  if (!connections[key]) return res.status(404).json({ error: 'nothing stored for that connector' });
  delete connections[key];
  writeConnections();
  res.json({ id: req.params.id, deleted: true });
});
/* POST /api/apiconnectors/:id/call  { url, method, headers, body, auth }
   auth says where the stored credential goes; the credential itself is
   never in the request and never in the reply. */
app.post('/api/apiconnectors/:id/call', checkApiKey, (req, res) => {
  const id = String(req.params.id || '');
  const b = req.body || {};
  const secret = (apiConnEntry(id).secrets || {}).secret || '';
  const auth = b.auth || {};
  const headers = {};
  Object.keys(b.headers || {}).forEach(k => { headers[k] = String((b.headers || {})[k]); });
  let url = String(b.url || '');
  if (auth.kind && auth.kind !== 'none') {
    if (!secret) return res.json({ ok: false, status: 0,
      message: 'No credential is stored for this connector. Paste it in Setup and save, then try again.' });
    if (auth.kind === 'bearer') headers['Authorization'] = 'Bearer ' + secret;
    else if (auth.kind === 'basic') headers['Authorization'] = 'Basic ' + Buffer.from(String(auth.username || '') + ':' + secret).toString('base64');
    else if (auth.kind === 'header') headers[String(auth.headerName || 'X-API-Key')] = String(auth.prefix || '') + secret;
    else if (auth.kind === 'query') {
      const sep = url.indexOf('?') >= 0 ? '&' : '?';
      url += sep + encodeURIComponent(String(auth.paramName || 'api_key')) + '=' + encodeURIComponent(secret);
    }
  }
  apiConnFetch({ url, method: b.method || 'GET', headers, body: b.body, timeout: b.timeout }, (r) => res.json(r));
});
/* POST /api/apiconnectors/:id/token  { url, clientId, scope }
   OAuth 2.0 client credentials: the one grant a server can complete on
   its own. The client secret is the stored credential, so it never
   leaves this process; what comes back is handed to the caller as a
   bearer token to use for the next call and nothing is kept. */
app.post('/api/apiconnectors/:id/token', checkApiKey, (req, res) => {
  const b = req.body || {};
  const secret = (apiConnEntry(String(req.params.id || '')).secrets || {}).secret || '';
  if (!secret) return res.json({ ok: false, message: 'No client secret is stored for this connector.' });
  const form = 'grant_type=client_credentials'
    + '&client_id=' + encodeURIComponent(String(b.clientId || ''))
    + '&client_secret=' + encodeURIComponent(secret)
    + (b.scope ? '&scope=' + encodeURIComponent(String(b.scope)) : '');
  apiConnFetch({
    url: String(b.url || ''), method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) },
    body: form,
  }, (r) => {
    const tok = r.json && (r.json.access_token || r.json.accessToken);
    if (!r.ok || !tok) return res.json({ ok: false, message: r.message || 'No access_token came back.' });
    res.json({ ok: true, token: tok, expiresIn: r.json.expires_in || null });
  });
});
/* ---- the other direction: a door the external system knocks on ----
   GET  /api/share/:id?token=…  hands over the rows that connector shares.
   POST /api/share/:id?token=…  takes rows it pushes, into a queue BOSS
   drains. Both are authorised by that connector's own share token, held
   in connections.json and compared here; neither uses the CRM's API key,
   so giving a partner a token does not give them the CRM. */
function shareConnector(id) {
  let list = [];
  try { list = JSON.parse(store['apiConnectors'] || '[]'); } catch (e) { list = []; }
  return (Array.isArray(list) ? list : []).find(c => c && c.id === id) || null;
}
function shareAuthorised(req, id) {
  const want = (apiConnEntry(id).secrets || {}).shareToken || '';
  const got = String(req.query.token || req.get('X-Share-Token') || '');
  if (!want) return 'No share token is set for this connector.';
  if (got.length !== want.length || got !== want) return 'That token is not the one for this connector.';
  return '';
}
app.get('/api/share/:id', (req, res) => {
  const id = String(req.params.id || '');
  const conn = shareConnector(id);
  if (!conn) return res.status(404).json({ error: 'unknown connector' });
  if (conn.active === false) return res.status(403).json({ error: 'that connector is switched off' });
  if (conn.direction === 'in') return res.status(403).json({ error: 'that connector only imports; it shares nothing' });
  const why = shareAuthorised(req, id);
  if (why) return res.status(401).json({ error: why });
  const cap = Number(conn.shareLimit) || 1000;
  const read = (key) => {
    let rows = [];
    try { rows = JSON.parse(store[key] || '[]'); } catch (e) { rows = []; }
    return Array.isArray(rows) ? rows.filter(r => r && !r.deletedAt) : [];
  };
  /* A whole-system connector answers in BOSS's own export shape — the
     same { modules: { … } } the Export screen writes — so a mirror or a
     second BOSS needs no field map and no translation. */
  if (conn.module === '*') {
    const want = Array.isArray(conn.stores) && conn.stores.length ? conn.stores : [];
    if (!want.length) return res.status(409).json({
      error: 'that connector carries no module — open it in Setup and choose what it should share' });
    const modules = {};
    let count = 0;
    want.forEach(k => { modules[k] = read(k).slice(0, cap); count += modules[k].length; });
    return res.json({ source: 'BOSS', connector: conn.name || id, exportedAt: new Date().toISOString(),
      count, modules });
  }
  /* The connector names the store its module lives in; the browser
     writes it when the connector is saved, so this process needs no
     second copy of that map to fall out of step with. */
  if (!conn.store) return res.status(409).json({
    error: 'that connector does not say which store it reads — open it in Setup and save it again' });
  const maps = (conn.map || []).filter(m => m && m.boss && m.ext);
  const out = read(conn.store).slice(0, cap)
    .map(r => {
      const o = {};
      maps.forEach(m => { o[m.ext] = r[m.boss] === undefined ? null : r[m.boss]; });
      return o;
    });
  res.json({ connector: conn.name || id, module: conn.module || '', count: out.length, records: out });
});
app.post('/api/share/:id', (req, res) => {
  const id = String(req.params.id || '');
  const conn = shareConnector(id);
  if (!conn) return res.status(404).json({ error: 'unknown connector' });
  if (conn.active === false) return res.status(403).json({ error: 'that connector is switched off' });
  if (conn.direction === 'out') return res.status(403).json({ error: 'that connector only shares; it imports nothing' });
  const why = shareAuthorised(req, id);
  if (why) return res.status(401).json({ error: why });
  const body = req.body || {};
  /* A whole-system push is one object carrying every module, and goes
     into the queue as one item; anything else is a list of records. */
  const whole = conn.module === '*';
  const rows = whole ? [body]
    : (Array.isArray(body) ? body : (Array.isArray(body.records) ? body.records : [body]));
  if (whole && !(body.modules && typeof body.modules === 'object'))
    return res.status(400).json({ error: 'a whole-system connector expects {"modules":{"leads":[…]}} — the shape the Export screen writes' });
  if (!rows.length) return res.status(400).json({ error: 'no records in that body' });
  if (!whole && rows.length > 500) return res.status(413).json({ error: 'send at most 500 records at a time' });
  let inbox = [];
  try { inbox = JSON.parse(store['apiInbox'] || '[]'); } catch (e) { inbox = []; }
  if (!Array.isArray(inbox)) inbox = [];
  inbox.push({ id: 'IN-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    connectorId: id, at: new Date().toISOString(), rows, from: req.ip || '' });
  while (inbox.length > 200) inbox.shift();          // a queue, not an archive
  store['apiInbox'] = JSON.stringify(inbox);
  writeToDisk();
  publishChange(['apiInbox'], '');
  res.json({ ok: true, queued: whole
      ? Object.values(body.modules).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)
      : rows.length,
    note: 'Queued. BOSS maps and applies these the moment a session picks the change up.' });
});

// DELETE /api/connections/:id — forgets the stored credential entirely, for
// when a connector is being retired or a key has to be revoked.
app.delete('/api/connections/:id', checkApiKey, (req, res) => {
  const adminUser = requireConnectorAdmin(req, res);
  if (!adminUser) return;
  const id = req.params.id;
  if (!connections[id]) return res.status(404).json({ error: 'nothing stored for ' + id });
  delete connections[id];
  writeConnections();
  logConnectorAudit('delete', id, adminUser, 'credentials removed');
  res.json({ id, deleted: true, connection: publicConnection(id) });
});

// POST /api/connections/:id/test -> runs a real check and records what happened
app.post('/api/connections/:id/test', checkApiKey, async (req, res) => {
  const adminUser = requireConnectorAdmin(req, res);
  if (!adminUser) return;
  const id = req.params.id;
  const kind = CONNECTOR_KIND[id];
  if (!kind) return res.status(404).json({ error: 'unknown connector: ' + id });
  const c = connections[id] || { config: {}, secrets: {} };
  const config = c.config || {}, secrets = c.secrets || {};

  const finish = (result) => {
    c.status = result.ok ? 'Connected' : 'Not Connected';
    c.lastTestAt = new Date().toISOString();
    c.lastTestOk = !!result.ok;
    c.lastTestMessage = result.message;
    connections[id] = c;
    writeConnections();
    res.json({ ok: !!result.ok, message: result.message, connection: publicConnection(id) });
  };

  // Microsoft Graph speaks OAuth rather than a bearer token you can paste, so
  // the test is the token exchange itself: if the tenant, the application and
  // the secret line up, a token comes back and the mailbox is reachable.
  if (kind === 'graph') {
    if (!config.tenantId || !config.clientId) return finish({ ok: false,
      message: 'Microsoft 365 needs a Directory (tenant) ID and an Application (client) ID. Both are on the app registration in Entra ID.' });
    if (!secrets.clientSecret) return finish({ ok: false,
      message: 'No client secret is stored. Paste the secret VALUE (not its ID) from Certificates & secrets, then save.' });
    return graphToken(config, secrets, (err, token) => {
      if (err) return finish({ ok: false, message: err });
      /* The course-video folder too, when one is set (Skill Development videos kept in OneDrive): the test
         answers for the whole connection. */
      const odUser = String(config.oneDriveUser || config.userId || '').trim(), odFolder = String(config.oneDriveFolder || '').trim().replace(/^\/+|\/+$/g, '');
      const checkOneDrive = (msg) => {
        if (!config.oneDriveUser && !config.oneDriveFolder) return finish({ ok: true, message: msg });
        if (!odUser) return finish({ ok: false, message: msg + ' For course videos, say whose OneDrive holds them.' });
        const graphBase = String(process.env.CRM_MS_GRAPH_URL || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
        httpsProbe({
          url: graphBase + '/users/' + encodeURIComponent(odUser) + '/drive/' + (odFolder ? 'root:/' + odFolder.split('/').map(encodeURIComponent).join('/') + ':' : 'root'),
          headers: { Authorization: 'Bearer ' + token },
        }, (r) => finish(r.ok
          ? { ok: true, message: msg + ' Course videos: the OneDrive of ' + odUser + (odFolder ? ' and its folder “' + odFolder + '”' : '') + ' can be read.' }
          : { ok: false, message: msg + ' But the course-video ' + (odFolder ? 'folder “' + odFolder + '” in the OneDrive of ' : 'OneDrive of ') + odUser + ' could not be read — '
              + (/generalException|mysite|ResourceNotFound/i.test(String(r.message)) ? 'this user has no OneDrive yet: it needs a Microsoft 365 licence that includes OneDrive and must have opened OneDrive once.'
                : /40[13]/.test(String(r.message)) ? 'the app registration needs the Files.Read.All application permission, with admin consent.'
                : /404/.test(String(r.message)) ? 'check that this user has OneDrive and that the folder exists.' : r.message) }));
      };
      if (!config.userId) return checkOneDrive('Microsoft 365 issued a token, so the tenant, application and secret are right. Add the mailbox (a user principal name, like you@firm.com) to create meeting links.');
      httpsProbe({
        url: 'https://graph.microsoft.com/v1.0/users/' + encodeURIComponent(config.userId),
        headers: { Authorization: 'Bearer ' + token },
      }, (r) => r.ok
        ? checkOneDrive('Connected. Microsoft 365 issued a token and the mailbox ' + config.userId + ' was found.')
        : finish({ ok: false, message: 'A token was issued, but the mailbox could not be read — ' + r.message }));
    });
  }

  /* NSE over MCP (24-12-2026): the handshake and tool list of both servers, then the index levels the
     Market Snapshot would take — a real call each, nothing assumed. */
  if (id === 'nsemcp') {
    const n = nseConf(true);
    const bad = [['Near real-time', n.rtUrl], ['Historical', n.histUrl]].map(([l, u]) => (NseMcp.urlProblem(u) ? l + ' server address ' + NseMcp.urlProblem(u) : '')).filter(Boolean);
    if (bad.length) return finish({ ok: false, message: bad.join('; ') + '.' });
    NseMcp.reset();
    const one = (label, url) => NseMcp.probe(url, n.token).then((r) => ({ label, ok: true, r }), (e) => ({ label, ok: false, e }));
    return Promise.all([one('Near real-time', n.rtUrl), one('Historical', n.histUrl)]).then(async (rs) => {
      const parts = rs.map((x) => x.ok
        ? x.label + ': ' + (x.r.server.name || 'connected') + ', ' + x.r.tools.length + ' tools (' + x.r.tools.slice(0, 6).map((t) => t.name).join(', ') + (x.r.tools.length > 6 ? ', …' : '') + ')'
        : x.label + ': ' + x.e.message);
      let idx = '';
      if (rs[0].ok) {
        try {
          const lv = await NseMcp.indexLevels(n.rtUrl, n.token, NSE_INDEX_NAMES);
          const names = Object.keys(lv.got);
          idx = names.length ? ' Index levels: ' + names.map((k) => k + ' ' + lv.got[k].price).join(' · ') + '.'
            : ' No index levels came back (' + (lv.errors[0] || 'none listed') + ') — the Market Snapshot keeps its other feed for those.';
        } catch (e) { idx = ' Index levels could not be read: ' + e.message; }
      }
      const ok = rs.every((x) => x.ok);
      finish({ ok, message: parts.join(' · ') + '.' + idx + (ok && !c.enabled ? ' Tick "Enable this channel" and save to use it.' : '') });
    }).catch((e) => finish({ ok: false, message: 'The test failed: ' + (e && e.message || e) }));
  }

  /* Market Data: the test is a real snapshot through the saved settings — each instrument's price, or why not. */
  if (id === 'marketdata') {
    if (!config.provider || /built-in/i.test(config.provider))
      return marketSnapshot(true).then((v) => finish({ ok: v.items.some((i) => i.price != null),
        message: 'Using the built-in feed (no key needed): ' + v.items.map((i) => i.label + ' ' + (i.price != null ? i.price : '— ' + i.error)).join(' · ') }));
    if (!config.testUrl) return finish({ ok: false, message: 'No Quote endpoint is set. Paste your API’s quote URL with {{symbol}} where the symbol goes, and save.' });
    const was = c.enabled; c.enabled = true; connections[id] = c;
    return marketSnapshot(true).then((v) => {
      c.enabled = was; marketSnapCache = null;
      const got = v.items.filter((i) => i.price != null);
      finish({ ok: got.length === v.items.length,
        message: (got.length === v.items.length ? 'Connected. ' : got.length ? 'Partly working. ' : 'Not working. ')
          + v.items.map((i) => i.label + ': ' + (i.price != null ? i.price + (i.changePct != null ? ' (' + (i.changePct > 0 ? '+' : '') + i.changePct + '%, ' + i.trend + ')' : '') : i.error)).join(' · ')
          + (config.eventsUrl ? ' · Events: ' + (v.eventsError || v.events.filter((e) => e.source === 'API').length + ' read') : '')
          + (got.length === v.items.length && !was ? ' — tick "Enable this channel" and save to use it.' : '') });
    }).catch((e) => { c.enabled = was; finish({ ok: false, message: 'The test failed: ' + (e && e.message || e) }); });
  }

  if (kind === 'smtp') {
    if (!config.host) return finish({ ok: false, message: 'No SMTP host is set. Fill the form in and save first.' });
    if (config.username && !secrets.password) return finish({ ok: false, message: 'A username is set but no password is stored. Enter the password and save first.' });
    return smtpTest({
      host: config.host,
      port: Number(config.port) || (config.secure ? 465 : 587),
      secure: !!config.secure,
      username: config.username || '',
      password: secrets.password || '',
    }, finish);
  }

  /* The firm's own model. The honest test is to ask it what it serves: a
     model list that answers proves the endpoint is up, reachable from this
     server, and speaking the protocol the assistant will use. */
  if (kind === 'selfhosted') {
    const base = String(config.baseUrl || '').replace(/\/+$/, '');
    if (!base) return finish({ ok: false, message: 'No endpoint is set. Put your model server\u2019s base URL here \u2014 the one ending /v1 on most of them.' });
    const check = await validateModelEndpoint(base);
    c._endpointCheck = Object.assign({ url: base, checkedAt: new Date().toISOString() }, check);
    if (!check.ok) {
      logConnectorAudit('test_blocked_ssrf', id, adminUser, check.reason);
      return finish({ ok: false, message: 'Endpoint blocked by security policy: ' + check.reason });
    }
    const headers = {};
    if (secrets.apiKey) headers.Authorization = 'Bearer ' + secrets.apiKey;
    return httpProbeJsonAny({ url: base + '/models', headers }, (r) => {
      if (!r.ok) return finish({ ok: false, message: r.message });
      const list = ((r.json && r.json.data) || []).map(m => m && m.id).filter(Boolean);
      if (config.model && list.length && list.indexOf(config.model) === -1)
        return finish({ ok: false, message: 'The server answered, but it does not serve \u201c' + config.model
          + '\u201d. It serves: ' + list.slice(0, 8).join(', ') + '.' });
      const privNote = check.classification === 'private_verified'
        ? 'Resolved only to private IP(s): ' + check.addresses.join(', ') + '. Verified: client data stays on your network.'
        : config.privacyVerified === true
          ? 'This address is public (' + check.addresses.join(', ') + '); an administrator has ticked the privacy box, so BOSS uses it.'
          : 'This address is public (' + check.addresses.join(', ') + '), so client data would travel over the internet. BOSS sends it nothing until an administrator ticks the privacy box below.';
      logConnectorAudit('test_ok', id, adminUser, `cls=${check.classification} models=${list.length}`);
      return finish({ ok: true, message: 'Model server answered'
        + (list.length ? ' and serves ' + list.length + ' model(s)' : '')
        + '. ' + privNote });
    });
  }

  if (kind === 'inbound') {
    if (!secrets.apiKey) return finish({ ok: false,
      message: 'No key has been issued yet. Save one here, then paste it — with this BOSS address — into the editor extension.' });
    if (!config.lastSeenAt) return finish({ ok: false,
      message: 'The key is stored, but no editor has called in with it yet. Until one does this stays Not Connected.' });
    return finish({ ok: true,
      message: 'Connected. The last call in was at ' + config.lastSeenAt + (config.lastSeenAgent ? ' from ' + config.lastSeenAgent : '') + '.' });
  }

  const probe = buildHttpsProbe(config, secrets);
  if (probe.error) return finish({ ok: false, message: probe.error });
  httpsProbe(probe, finish);
});


/* ---------------------------------------------------------------------
   THE AI SERVICE LAYER

   One endpoint, one place credentials live, one place the privacy rules
   are enforced. No module calls a provider itself and no key ever reaches
   a browser: the page sends what it wants said, the server decides whether
   it may be said at all and, if so, says it.

   What this will not do:
     - talk to a connector that is not enabled, not connected, or whose
       privacy terms nobody has verified;
     - write a prompt, a completion or anything out of a record to disk.
       The access log keeps who asked, through which connector, how long
       the exchange was and whether it worked. It does not keep what was
       in it, because an application log is the easiest place in a system
       for client data to end up by accident;
     - act on anything. It returns text. Every change to a BOSS record is
       made by BOSS, by a user who pressed something.
   --------------------------------------------------------------------- */
/* A request that times out is destroyed, and destroying it also raises
   'error' — so without this guard the caller's callback runs twice. The AI
   provider call answers once (brought in with RIA AI, 23-11-2026). */
function callOnce(cb) {
  let called = false;
  return function () { if (called) return; called = true; return cb.apply(this, arguments); };
}
const AI_MAX_CHARS = 120000;      // a request larger than this is a mistake, not a prompt
const AI_TIMEOUT_MS = 60000;
let aiCallSeq = 0;
/* Zero-retention / no-training controls, where the provider publishes one.
   Sent on every call so the posture does not depend on somebody having
   ticked a box in a console. */
function aiPrivacyHeaders(id) {
  if (id === 'claude') return { 'anthropic-version': '2023-06-01' };
  return {};
}
/* Tests only: point the public providers at a local stand-in. Never set on a server. */
const AI_TEST_BASE = String(process.env.CRM_AI_PROVIDER_TEST_BASE || '').replace(/\/+$/, '');
/* Client PII never reaches an AI provider, whatever path built the prompt — the
   records sent with a question, the chat history (which holds answers such as the
   Personal & KYC profile card), a planner or report round. PAN and Aadhaar keep
   their last 4, an email its first letter and domain, a mobile number its last 4.
   Mobile and Aadhaar are masked only where a label says what they are, so an
   amount is never taken for a phone number. */
function aiScrubPii(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, (m) => '******' + m.slice(-4))
    .replace(/\b([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g, '$1***@$2')
    .replace(/((?:mobile|phone|whats\s?app|contact|cell|mob)[^:\n"]{0,24}(?:\\?")?\s*[:=]\s*(?:\*\*)?\s*(?:\\?")?\s*)(?:\+?91[\s-]?)?[6-9]\d{5}(\d{4})(?!\d)/gi, '$1******$2')
    .replace(/(aadha+r[^:\n"]{0,24}(?:\\?")?\s*[:=]\s*(?:\*\*)?\s*(?:\\?")?\s*)\d{4}[\s-]?\d{4}[\s-]?(\d{4})(?!\d)/gi, '$1********$2');
}
function aiProviderCall(params, cb) {
  const scrubbed = Object.assign({}, params, {
    system: aiScrubPii(params.system),
    messages: (params.messages || []).map((m) => (m && typeof m.content === 'string' ? Object.assign({}, m, { content: aiScrubPii(m.content) }) : m)),
  });
  return aiProviderCallRaw(scrubbed, cb);
}
function aiProviderCallRaw({ id, kind, config, secrets, system, messages, maxTokens, temperature, timeoutMs, model: modelOverride }, cb) {
  const cap = Math.min(Number(maxTokens) || 1500, 4000);
  const temp = temperature === undefined ? 0.2 : Math.max(0, Math.min(1, Number(temperature) || 0));
  if (id === 'claude') {
    const model = modelOverride || config.model;
    if (!model) return cb({ ok: false, message: 'No model is set on the Claude connector. Put the model identifier from your account’s documentation in its Model field.' });
    return httpsProbeJson({
      timeout: timeoutMs, allowHttp: !!AI_TEST_BASE,
      url: (AI_TEST_BASE || 'https://api.anthropic.com') + '/v1/messages',
      method: 'POST',
      headers: Object.assign({ 'x-api-key': secrets.apiKey || '', 'Content-Type': 'application/json' }, aiPrivacyHeaders(id)),
      body: JSON.stringify({ model, max_tokens: cap, temperature: temp,
        system: system || undefined, messages }),
    }, (r) => {
      if (!r.ok) return cb({ ok: false, status: r.status, timeout: r.timeout, message: r.message });
      const parts = (r.json && r.json.content) || [];
      const text = parts.filter(p => p && p.type === 'text').map(p => p.text).join('').trim();
      cb(text ? { ok: true, text } : { ok: false, message: 'The provider answered, but with nothing in it.' });
    });
  }
  if (id === 'gemini') {
    const model = modelOverride || config.model;
    if (!model) return cb({ ok: false, message: 'No model is set on the Gemini connector. Put the model identifier from Google’s documentation in its Model field.' });
    const contents = messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }] }));
    return httpsProbeJson({
      timeout: timeoutMs, allowHttp: !!AI_TEST_BASE,
      url: (AI_TEST_BASE || 'https://generativelanguage.googleapis.com') + '/v1beta/models/' + encodeURIComponent(model)
         + ':generateContent?key=' + encodeURIComponent(secrets.apiKey || ''),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ contents,
        generationConfig: { maxOutputTokens: cap, temperature: temp } },
        system ? { systemInstruction: { parts: [{ text: system }] } } : {})),
    }, (r) => {
      if (!r.ok) return cb({ ok: false, status: r.status, timeout: r.timeout, message: r.message });
      const cands = (r.json && r.json.candidates) || [];
      const text = ((cands[0] || {}).content || {}).parts
        ? cands[0].content.parts.map(p => p.text || '').join('').trim() : '';
      cb(text ? { ok: true, text } : { ok: false, message: 'The provider answered, but with nothing in it.' });
    });
  }
  // The firm's own model, behind an OpenAI-compatible endpoint. Ollama, vLLM,
  // LM Studio and every enterprise gateway worth the name speak this, so one
  // adapter covers them all and the firm is not locked to a vendor.
  if (kind === 'selfhosted') {
    const base = String(config.baseUrl || '').replace(/\/+$/, '');
    if (!base) return cb({ ok: false, message: 'No endpoint is set. Put your model server’s base URL in the connector.' });
    const model = config.model;
    if (!model) return cb({ ok: false, message: 'No model is set on the connector.' });
    const msgs = (system ? [{ role: 'system', content: system }] : []).concat(messages);
    const headers = { 'Content-Type': 'application/json' };
    if (secrets.apiKey) headers.Authorization = 'Bearer ' + secrets.apiKey;
    return httpProbeJsonAny({
      timeout: timeoutMs,
      url: base + '/chat/completions', method: 'POST', headers,
      body: JSON.stringify({ model, messages: msgs, max_tokens: cap, temperature: temp, stream: false }),
    }, (r) => {
      if (!r.ok) return cb({ ok: false, status: r.status, timeout: r.timeout, message: r.message });
      const ch = ((r.json && r.json.choices) || [])[0] || {};
      const text = String((ch.message && ch.message.content) || ch.text || '').trim();
      cb(text ? { ok: true, text } : { ok: false, message: 'The model answered, but with nothing in it.' });
    });
  }
  cb({ ok: false, message: 'That connector is not a model BOSS can talk to.' });
}
/* Fail-closed SSRF-guarded HTTP/HTTPS probe for self-hosted model endpoints.
   Validates DNS + resolved IP(s) + port BEFORE connecting, refuses unvalidated
   redirects (re-checks every Location hop, max 3), and blocks plain HTTP on public IPs. */
function httpProbeJsonAny(opts, cb, _hops) {
  cb = callOnce(cb);
  const hops = Number(_hops || 0);
  if (hops > 3) return cb({ ok: false, message: 'Too many redirects from model endpoint.' });
  validateModelEndpoint(opts.url).then((check) => {
    if (!check.ok) return cb({ ok: false, status: 403, message: 'Blocked by endpoint security guard: ' + check.reason });
    let target;
    try { target = new URL(opts.url); } catch (e) { return cb({ ok: false, message: 'That is not a valid URL.' }); }
    const pinnedIp = (check.addresses && check.addresses[0]) || null;
    const pinnedFamily = pinnedIp && pinnedIp.includes(':') ? 6 : 4;
    const pinnedLookup = pinnedIp ? (h, o, cb2) => {
      if (typeof o === 'function') { cb2 = o; o = {}; }
      if (o && o.all) return cb2(null, [{ address: pinnedIp, family: pinnedFamily }]);
      return cb2(null, pinnedIp, pinnedFamily);
    } : undefined;
    const lib = target.protocol === 'http:' ? http : https;
    const req = lib.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: target.pathname + target.search,
      method: opts.method || 'GET',
      headers: Object.assign({ 'User-Agent': 'Finowise-BOSS/1.0', 'Accept': 'application/json' }, opts.headers || {}),
      lookup: pinnedLookup,
      timeout: Math.max(1000, Number(opts.timeout) || AI_TIMEOUT_MS),
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        let nextUrl = '';
        let nextParsed = null;
        try { nextParsed = new URL(res.headers.location, target); nextUrl = nextParsed.toString(); } catch (e) {
          res.resume();
          return cb({ ok: false, status: res.statusCode, message: 'Invalid redirect URL from model server.' });
        }
        const nextHeaders = Object.assign({}, opts.headers || {});
        if (nextParsed.origin !== target.origin) {
          Object.keys(nextHeaders).forEach((k) => { if (k.toLowerCase() === 'authorization') delete nextHeaders[k]; });
        }
        res.resume();
        return httpProbeJsonAny(Object.assign({}, opts, { url: nextUrl, headers: nextHeaders }), cb, hops + 1);
      }
      let data = '';
      res.on('close', () => { if (!res.complete) cb({ ok: false, message: 'Could not reach the model server — the connection closed before the reply was complete.' }); });
      res.setEncoding('utf8');
      res.on('data', (d) => { if (data.length < 400000) data += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) { /* reported below */ }
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        cb({ ok, json, status: res.statusCode, message: ok ? 'ok'
          : 'The model server answered ' + res.statusCode + ' ' + (res.statusMessage || '')
            + (data ? ' — ' + data.trim().replace(/\s+/g, ' ').slice(0, 220) : '') });
      });
    });
    req.on('timeout', () => { req.destroy(); cb({ ok: false, timeout: true, message: 'The model server did not answer in time.' }); });
    req.on('error', (e) => cb({ ok: false, message: 'Could not reach the model server — ' + e.message }));
    if (opts.body) req.write(opts.body);
    req.end();
  }).catch((e) => cb({ ok: false, message: 'Endpoint validation failed: ' + (e && e.message) }));
}

/* =====================================================================
   RIA AI ALWAYS ANSWERS

   A provider that is overloaded (HTTP 503 "high demand"), rate-limited
   (429), failing (5xx), slow, or that answers with nothing used to reach
   the person as a red error after up to 15 seconds, and the assistant's
   record-planning step could hit that twice in one question. Now:

     - each call has a time budget for what it is: 6 seconds to decide
       which records to read or to write a report specification, 9 for an
       answer or a rewrite (CRM_AI_PLAN_BUDGET_MS, CRM_AI_ANSWER_BUDGET_MS);
     - Gemini answering 404/429/5xx or timing out on its model is tried
       down a chain of faster models while the budget has room
       (CRM_AI_GEMINI_FALLBACK_MODELS, default gemini-2.5-flash,
       gemini-2.0-flash, gemini-1.5-flash — the configured model is skipped);
     - "DWT dikhao" / "open DWT" — a request only to open a screen — is
       answered here at once with the OPEN line, with no provider call;
     - a question on the firm's advisory house view (bucket strategy, the
       Finowise Fund Basket, STP/SWP, rebalancing…) carries that view from
       ria-knowledge.js to the provider, and to the built-in answer;
     - whatever is left unanswered is answered here, by ria-builtin.js, from
       the SOPs and records the page sent with the question (and, for total
       AUM, the Dashboard's Live AUM figure for the person's own scope), and
       returned as an ordinary answer.
   ===================================================================== */
const RiaBuiltin = require('./ria-builtin');
const RiyaGuard = require('./public/riya-guard');
const AI_PLAN_BUDGET_MS = Math.max(2000, Number(process.env.CRM_AI_PLAN_BUDGET_MS) || 6000);
const AI_ANSWER_BUDGET_MS = Math.max(3000, Number(process.env.CRM_AI_ANSWER_BUDGET_MS) || 9000);
const AI_GEMINI_CHAIN = String(process.env.CRM_AI_GEMINI_FALLBACK_MODELS || process.env.CRM_AI_GEMINI_FAST_MODEL || 'gemini-2.5-flash,gemini-2.0-flash,gemini-1.5-flash')
  .split(',').map(x => x.trim()).filter(x => /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(x));
const AI_RETRY_FLOOR_MS = 2500;
/* A model the provider does not have (404) is worth the next model too. */
const aiChainRetryable = (r) => RiaBuiltin.retryable(r) || Number(r && r.status) === 404;
function aiAnswerWithin(params, budgetMs, cb) {
  const t0 = Date.now();
  const first = String((params.config || {}).model || '');
  const chain = params.id === 'gemini' ? AI_GEMINI_CHAIN.filter(m => m !== first) : [];
  let tries = 0, firstFail = null;
  const attempt = (model) => {
    const left = budgetMs - (Date.now() - t0);
    const more = chain.length > 0;
    /* Leave room for the next model when there is one. */
    const timeoutMs = more ? Math.max(AI_RETRY_FLOOR_MS, left - AI_RETRY_FLOOR_MS) : left;
    tries++;
    aiProviderCall(Object.assign({}, params, { timeoutMs }, model ? { model } : {}), (r) => {
      const now = budgetMs - (Date.now() - t0);
      if (!r.ok && firstFail === null) firstFail = r.status || (r.timeout ? 'timeout' : 'error');
      if (r.ok || !chain.length || !aiChainRetryable(r) || now < AI_RETRY_FLOOR_MS)
        return cb(Object.assign({ tries }, tries > 1 ? { first: firstFail } : {}, r, r.ok && model ? { model } : {}));
      attempt(chain.shift());
    });
  };
  attempt('');
}
/* A total-AUM question that reaches the fallback is answered with the
   Dashboard's own figure for the person's scope, as GET /api/ai/aum does. */
function aiAumForFallback(req, question) {
  if (!/\baum\b|assets under management/i.test(String(question || ''))) return null;
  try {
    const user = signedInUser(req);
    if (!user) return null;
    const s = aumStores();
    const scope = aumScopeFor(user, s);
    if (scope.refuse) return { ok: false, message: scope.message };
    const mine = new Set(scope.clients.map(c => c.id));
    const input = { clients: scope.clients, holdings: s.holdings, sips: s.sips,
      txns: BookAum.eligibleTxns(s.transactions).filter(t => mine.has(t.clientId)) };
    const sum = BookAum.aumSummary(BookAum.bookRows(input), input);
    return { ok: true, total: sum.total, scope: { kind: scope.kind, label: scope.label },
      source: 'Dashboard Live AUM logic (platform reports first, otherwise completed BOSS transactions with redemptions deducted).' };
  } catch (e) { return null; }
}

/* =====================================================================
   RIA AI'S PYTHON ENGINE (28-11-2026)

   A separate Python service (ria_engine/, python3 -m ria_engine.server) on
   127.0.0.1:RIA_ENGINE_PORT does RIA AI's own analysis — a client's
   portfolio with Hold / Reduce / Switch / Review, model portfolios from the
   fund basket, rebalancing plans, the book report — and keeps its own SQLite
   database of what it built and said (ria-engine.sqlite beside data.json).

   The browser never talks to it. It asks /api/ria/engine/*, signed in; this
   server works out which clients that person may see (the same scope as the
   Dashboard's Live AUM: own / team / branch / firm), passes only those clients
   and their holdings, SIPs and transactions, and relays the answer. The
   engine never opens data.json. When the engine is not running (not
   installed yet, restarting), these routes say so with 503 and RIA AI keeps
   answering the way it always has.

   RIA_ENGINE_URL (default http://127.0.0.1:8765) and RIA_ENGINE_TOKEN (shared
   with the engine; put it in the server's env file, never in git).
   ===================================================================== */
const RIA_ENGINE_URL = process.env.RIA_ENGINE_URL || 'http://127.0.0.1:' + (process.env.RIA_ENGINE_PORT || 8765);
const RIA_ENGINE_TOKEN = process.env.RIA_ENGINE_TOKEN || '';
const RIA_ENGINE_DEFAULT_STORES = ['clients', 'platformHoldings', 'platformSips', 'transactions', 'schemes', 'amcs', 'config', 'clientGoals'];
let riaEngineStoreKeys = null;
function riaEngineCall(method, pathname, body, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(pathname, RIA_ENGINE_URL); } catch (e) { return resolve({ status: 503, body: { error: 'engine address is not valid' } }); }
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method,
      headers: Object.assign({ 'X-Ria-Engine-Token': RIA_ENGINE_TOKEN }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { j = { error: 'the engine answered with something that is not JSON' }; }
        resolve({ status: r.statusCode, body: j });
      });
    });
    req.setTimeout(timeoutMs || 60000, () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 503, body: { error: 'RIA AI\'s Python engine is not running.' } }));
    if (data) req.write(data);
    req.end();
  });
}
async function riaEngineKeys() {
  if (riaEngineStoreKeys) return riaEngineStoreKeys;
  const h = await riaEngineCall('GET', '/health', null, 5000);
  if (h.status === 200 && h.body && Array.isArray(h.body.stores)) riaEngineStoreKeys = h.body.stores;
  return riaEngineStoreKeys || RIA_ENGINE_DEFAULT_STORES;
}
/* The person's clients — unified with access.js (fixes P0 #2 scope divergence:
   no firm_wide_admin_only override, honors isOps, relationshipMember, operationsMember). */
function riaEngineScope(user) {
  const s = aumStores();
  const v = access.viewer(user);
  if (v.none) return { refuse: 'no_access', message: 'You do not have permission to view client portfolios.' };
  const clients = s.clients.filter(c => c && !c.deletedAt && access.seesRow(user, 'clients', c));
  const label = v.full ? 'Firm-wide' : (v.scopes && v.scopes.length ? v.scopes.join('+') : 'Scoped');
  return { kind: v.full ? 'firm' : 'scoped', label, clients };
}
/* Only what the person may see: their clients, and matching rows of every other store.
   Multi-asset assetRows.* rows are pre-filtered to the caller's authorized clients. */
function riaEngineStores(keys, clients) {
  const ids = new Set(clients.map(c => c.id));
  const out = { clients };
  const clientOf = (r) => (r && (r.clientId || (r._c && r._c.clientId) || r.client_id)) || null;
  const want = keys.filter(k => k !== 'clients');
  const expand = [];
  if (want.includes('assetUploads') && !want.some(k => k.startsWith('assetRows'))) want.push('assetRows.*');
  want.forEach(k => { if (k.endsWith('*')) Object.keys(store).filter(x => x.startsWith(k.slice(0, -1))).forEach(x => expand.push(x)); else expand.push(k); });
  expand.forEach(k => {
    if (store[k] === undefined) return;
    let v; try { v = JSON.parse(store[k]); } catch (e) { return; }
    if (Array.isArray(v)) {
      if (k.startsWith('assetRows.')) v = bossRiyaBridgeMod.filterAssetRowsForClients(v, clients);
      else if (k === 'schemes' || k === 'assetUploads') v = v.filter(r => r && !r.deletedAt);
      else if (k !== 'team') v = v.filter(r => { const c = clientOf(r); return c && ids.has(c); });
    }
    /* staff records: only who they are and their branch — never salary, ID or bank fields */
    if (k === 'team' && Array.isArray(v)) v = v.map(t => ({ id: t && t.id, name: t && (t.name || t.fullName || ''), branch: t && (t.branch || '') }));
    out[k] = v;
  });
  return out;
}
function riaEngineRoute(pathname, opts) {
  opts = opts || {};
  return async (req, res) => {
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ error: 'not signed in' });
    const scope = riaEngineScope(user);
    if (scope.refuse) return res.status(403).json({ error: scope.message });
    const body = Object.assign({}, req.body || {}, { user: { id: user.id, name: user.name || '', email: user.email || '', role: user.role || '' }, scope: scope.label });
    delete body.stores;
    if (opts.needsData !== false) body.stores = riaEngineStores(await riaEngineKeys(), scope.clients);
    if (opts.clientIds) body.client_ids = scope.clients.map(c => c.id);
    const r = await riaEngineCall('POST', pathname, body, opts.timeout);
    res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
  };
}
app.get('/api/ria/engine/health', checkApiKey, async (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  const r = await riaEngineCall('GET', '/health', null, 4000);
  /* not running is an answer, not an error: 200 {ok:false}, so a page that asks does not log a failure */
  if (r.status !== 200) return res.set('Cache-Control', 'no-store').json({ ok: false, error: (r.body && r.body.error) || 'engine not running' });
  res.set('Cache-Control', 'no-store').json({ ok: true, version: r.body.version, quartiles: r.body.quartiles, basket: r.body.basket });
});
app.post('/api/ria/engine/client/analyze', checkApiKey, riaEngineRoute('/client/analyze'));
app.post('/api/ria/engine/portfolio/build', checkApiKey, riaEngineRoute('/portfolio/build'));
app.post('/api/ria/engine/portfolio/rebalance', checkApiKey, riaEngineRoute('/portfolio/rebalance'));
app.post('/api/ria/engine/book/report', checkApiKey, riaEngineRoute('/book/report', { timeout: 120000 }));
/* a family's 14-section financial plan: the engine checks every client_id against the person's own clients (404 otherwise) */
app.post('/api/ria/engine/financial-plan', checkApiKey, riaEngineRoute('/financial-plan', { timeout: 120000 }));
/* RIA AI RESEARCH (01-12-2026): a stock deep-dive, a comparison, a screener — answered by the engine from the
   firm's Trendlyne export, the quartile sheet and live quotes. The engine says which quotes it needs; this server
   fetches them with the same quote code as /api/market/quote (Yahoo Finance, cached) and asks again. Only stock
   symbols and stock / fund names ever go to the feed — never a client's name, PAN, mobile, e-mail or account; a
   name that matches one of the person's clients is not searched. CRM records go only when a client is in focus. */
const RIA_RES_QUOTE_KEYS = ['symbol', 'name', 'exchange', 'price', 'time', 'prevClose', 'change', 'changePct', 'dayHigh', 'dayLow', 'high52', 'low52', 'fromHigh52Pct',
  'returnsPct', 'technical', 'rsi14', 'sma20', 'sma50', 'sma200', 'trend'];
/* Phase 2 / 3 feeds. mfapi.in: a fund's NAV history (by its AMFI code), kept 12 hours. NSE: the day's FII / DII cash
   flows, kept 3 hours (NSE publishes them once a day after the close). Each falls back to "not available" on its own;
   the engine keeps the last good answer and labels it. The URLs move for the tests (CRM_MFAPI_URL, CRM_NSE_FIIDII_URL). */
const MFAPI_URL = String(process.env.CRM_MFAPI_URL || 'https://api.mfapi.in').replace(/\/+$/, '');
const NSE_FIIDII_URL = process.env.CRM_NSE_FIIDII_URL || 'https://www.nseindia.com/api/fiidiiTradeReact';
const NSE_HOSTS = /^(www\.)?nseindia\.(com|in)$|^127\.0\.0\.1$|^localhost$/;
const mfHistCache = new Map();
let fiiDiiCache = null;
const mfDateMs = (d) => { const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(d || '')); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : NaN; };
/* the whole history (newest first, as mfapi.in gives it) and the scheme's meta; kept 12 hours */
async function mfHistoryFull(code) {
  const hit = mfHistCache.get(code);
  if (hit && Date.now() - hit.at < 12 * 3600 * 1000) return hit;
  const r = await fetch(MFAPI_URL + '/mf/' + encodeURIComponent(code), { headers: { 'User-Agent': 'Finowise-CRM/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('mfapi.in answered ' + r.status);
  const j = await r.json();
  const all = (Array.isArray(j && j.data) ? j.data : []).filter(x => x && isFinite(mfDateMs(x.date)) && isFinite(parseFloat(x.nav))).map(x => [x.date, x.nav]);
  if (!all.length) throw new Error('mfapi.in had no NAV history for scheme ' + code);
  const m = j && j.meta && typeof j.meta === 'object' ? j.meta : {};
  const v = { at: Date.now(), all, meta: { fundHouse: String(m.fund_house || '').slice(0, 120), type: String(m.scheme_type || '').slice(0, 80), category: String(m.scheme_category || '').slice(0, 120) } };
  mfHistCache.set(code, v);
  return v;
}
async function mfHistory(code) {
  const cut = Date.now() - 6 * 366 * 864e5;
  const v = (await mfHistoryFull(code)).all.filter(x => mfDateMs(x[0]) >= cut);
  if (!v.length) throw new Error('mfapi.in had no NAV history for scheme ' + code);
  return v;
}
/* VALUE MATRIX AUTO-FILL (04-12-2026). What BOSS can source itself for a scheme, so the monthly workbook need not
   carry it: the AMFI code, fund house and SEBI category (AMFI's NAV file), and trailing / calendar-year returns worked
   out from the NAV history (mfapi.in). Up to a year the return is absolute, beyond it a CAGR; a period the history does
   not reach is left out, never estimated. Benchmark, category average and rank are not in these feeds. Scheme names and
   ISINs only go out — nothing about a client. */
function vmSplitCat(c) {
  const m = /^\s*([A-Za-z ]+?)\s+Schemes?\s*-\s*(.+?)\s*$/i.exec(String(c || ''));
  if (!m) return { type: '', category: String(c || '').trim().slice(0, 80) };
  const type = m[1].trim().replace(/\b\w/g, (x) => x.toUpperCase());
  return { type: /^(Equity|Debt|Hybrid)$/i.test(type) ? type : type.replace(/ Oriented$/i, ''), category: m[2].replace(/\s+Fund$/i, '').trim().slice(0, 80) };
}
function vmReturns(all) {
  const D = 864e5, pts = all.map((x) => [mfDateMs(x[0]), parseFloat(x[1])]).filter((p) => isFinite(p[0]) && p[1] > 0).sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return null;
  const first = pts[0], last = pts[pts.length - 1];
  /* the last NAV on or before a day — only when the history reaches back to it (within 10 days) */
  const at = (ms) => {
    if (ms < first[0] - 10 * D) return null;
    let lo = 0, hi = pts.length - 1, k = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (pts[mid][0] <= ms) { k = mid; lo = mid + 1; } else hi = mid - 1; }
    return k < 0 ? (first[0] - ms <= 10 * D ? first : null) : (ms - pts[k][0] <= 10 * D ? pts[k] : null);
  };
  const r2 = (x) => Math.round(x * 100) / 100;
  const ago = (months) => { const d = new Date(last[0]); d.setUTCMonth(d.getUTCMonth() - months); return d.getTime(); };
  const out = {};
  [['1M', 1], ['3M', 3], ['6M', 6], ['1Y', 12], ['3Y', 36], ['5Y', 60], ['7Y', 84], ['10Y', 120], ['15Y', 180]].forEach(([k, mo]) => {
    const p = at(ago(mo)); if (!p) return;
    const ratio = last[1] / p[1];
    out[k] = r2(mo <= 12 ? (ratio - 1) * 100 : (Math.pow(ratio, 12 / mo) - 1) * 100);
  });
  const yrs = (last[0] - first[0]) / (365.25 * D);
  if (yrs > 0.05) out['Since Inception'] = r2(yrs >= 1 ? (Math.pow(last[1] / first[1], 1 / yrs) - 1) * 100 : (last[1] / first[1] - 1) * 100);
  const ly = new Date(last[0]).getUTCFullYear();
  const ye = (y) => at(Date.UTC(y, 11, 31));
  const p0 = ye(ly - 1); if (p0 && p0 !== last) out.CYTD = r2((last[1] / p0[1] - 1) * 100);
  for (let y = ly - 1; y >= ly - 10; y--) { const a = ye(y - 1), b = ye(y); if (a && b && b[0] > a[0]) out['CY' + y] = r2((b[1] / a[1] - 1) * 100); }
  return { v: out, asOf: new Date(last[0]).toISOString().slice(0, 10), from: new Date(first[0]).toISOString().slice(0, 10) };
}
app.post('/api/ria/value-matrix/auto', checkApiKey, async (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  const items = (Array.isArray((req.body || {}).items) ? req.body.items : []).slice(0, 60)
    .map((q) => ({ name: macroTxt(q && q.name, 140), isin: vmIsin(q && q.isin) })).filter((q) => q.name || q.isin);
  let list;
  try { list = await navList(); } catch (e) {
    return res.set('Cache-Control', 'no-store').json({ ok: false, message: e && e.name === 'TimeoutError' ? 'AMFI did not answer in time' : 'the AMFI NAV list could not be read' });
  }
  const results = await riaPool(items, 4, async (q) => {
    const hit = navMatch(list, q);
    if (!hit) return { name: q.name, isin: q.isin, missing: true };
    const o = Object.assign({ name: q.name, isin: q.isin, code: hit.code, scheme: hit.name, amc: hit.amc || '' }, vmSplitCat(hit.cat), { nav: hit.nav, navDate: hit.date });
    try {
      const h = await mfHistoryFull(hit.code);
      const r = vmReturns(h.all);
      if (r) { o.returns = r.v; o.asOf = r.asOf; o.historyFrom = r.from; }
      if (!o.amc && h.meta.fundHouse) o.amc = h.meta.fundHouse;
      if (!o.category && h.meta.category) Object.assign(o, vmSplitCat(h.meta.category));
    } catch (e) { o.returnsError = 'NAV history could not be read (' + String(e && e.message || 'mfapi.in').slice(0, 80) + ')'; }
    return o;
  });
  res.set('Cache-Control', 'no-store').json({ ok: true, source: 'AMFI NAVAll · mfapi.in', fetchedAt: list.fetchedAt, results });
});
/* VALUE MATRIX PEER QUARTILES (07-12-2026). A scheme's 1Y / 3Y / 5Y quartile within its SEBI category, worked out by
   BOSS where the firm's workbook does not give one: the peers are every scheme AMFI's NAV file lists under the same
   category heading, in the same plan (regular or direct) and the growth option; each one's trailing return comes from
   its NAV history (mfapi.in, the same point-to-point / CAGR as the report's returns); ranked best first, Q1 the top
   quarter … Q4 the bottom. A horizon with fewer than VM_Q_MIN peers that reach back that far is left out. Only each
   peer's three returns are kept (in memory and in vm-peer-returns.json beside the data, 24 hours), never the history.
   The first ask for a category reads its peers' histories; that is given VM_Q_BUDGET ms, and what is still being read
   is answered as pending and carries on in the background, so the next ask finds it. Scheme names / ISINs only come
   in — nothing about a client. */
const VM_Q_TTL = 24 * 3600 * 1000, VM_Q_MIN = 8, VM_Q_MAX_PEERS = 250;
const VM_Q_BUDGET = Number(process.env.CRM_VM_Q_BUDGET_MS || 25000);
const VM_Q_FILE = path.join(path.dirname(DB_FILE), 'vm-peer-returns.json');
const vmPeerRet = new Map(), vmPeerBusy = new Map();
try { const j = JSON.parse(fs.readFileSync(VM_Q_FILE, 'utf8')); Object.entries(j || {}).forEach(([k, v]) => { if (v && Date.now() - v.at < VM_Q_TTL) vmPeerRet.set(k, v); }); } catch (e) { /* none yet */ }
let vmPeerSaveT = null;
function vmPeerSave() {
  if (vmPeerSaveT) return;
  vmPeerSaveT = setTimeout(() => { vmPeerSaveT = null;
    const o = {}; vmPeerRet.forEach((v, k) => { if (Date.now() - v.at < VM_Q_TTL) o[k] = v; });
    fs.writeFile(VM_Q_FILE, JSON.stringify(o), () => {}); }, 2000);
  if (vmPeerSaveT.unref) vmPeerSaveT.unref();
}
function vmPeerReturns(code) {
  const hit = vmPeerRet.get(code);
  if (hit && Date.now() - hit.at < VM_Q_TTL) return Promise.resolve(hit);
  if (vmPeerBusy.has(code)) return vmPeerBusy.get(code);
  const p = (async () => {
    let v;
    try {
      const h = mfHistCache.get(code);
      let all = h && Date.now() - h.at < 12 * 3600 * 1000 ? h.all : null;
      if (!all) {
        const r = await fetch(MFAPI_URL + '/mf/' + encodeURIComponent(code), { headers: { 'User-Agent': 'Finowise-CRM/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error('mfapi.in answered ' + r.status);
        const j = await r.json();
        all = (Array.isArray(j && j.data) ? j.data : []).filter((x) => x && isFinite(mfDateMs(x.date)) && isFinite(parseFloat(x.nav))).map((x) => [x.date, x.nav]);
      }
      const rr = vmReturns(all || []);
      v = { at: Date.now(), r: rr ? { '1Y': rr.v['1Y'], '3Y': rr.v['3Y'], '5Y': rr.v['5Y'] } : {}, asOf: rr ? rr.asOf : null };
    } catch (e) {
      v = { at: Date.now() - VM_Q_TTL + 30 * 60000, r: {}, err: String(e && e.message || e).slice(0, 80) };   // a failed read is tried again after 30 minutes
    }
    vmPeerRet.set(code, v); vmPeerSave();
    return v;
  })();
  vmPeerBusy.set(code, p);
  p.finally(() => vmPeerBusy.delete(code));
  return p;
}
/* the peers of an AMFI row: same category heading, same plan, growth option, one row per code */
function vmPeersOf(list, hit) {
  const seen = new Set();
  return list.rows.filter((r) => r.cat === hit.cat && r.direct === hit.direct && (r.growth || r.code === hit.code) && !seen.has(r.code) && seen.add(r.code));
}
/* rank best first; ties share the better rank; Q = the quarter the rank falls in */
function vmQuartile(mine, others) {
  if (mine == null || !isFinite(mine) || others.length < VM_Q_MIN) return null;
  const rank = 1 + others.filter((x) => x > mine).length, of = others.length;
  return { q: 'Q' + Math.min(4, Math.floor((rank - 1) * 4 / of) + 1), rank, of };
}
app.post('/api/ria/value-matrix/quartiles', checkApiKey, async (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  const items = (Array.isArray((req.body || {}).items) ? req.body.items : []).slice(0, 60)
    .map((q) => ({ name: macroTxt(q && q.name, 140), isin: vmIsin(q && q.isin) })).filter((q) => q.name || q.isin);
  let list;
  try { list = await navList(); } catch (e) {
    return res.set('Cache-Control', 'no-store').json({ ok: false, message: e && e.name === 'TimeoutError' ? 'AMFI did not answer in time' : 'the AMFI NAV list could not be read' });
  }
  const plan = items.map((q) => {
    const hit = navMatch(list, q);
    if (!hit) return { q, missing: true };
    const peers = vmPeersOf(list, hit);
    return { q, hit, peers, tooMany: peers.length > VM_Q_MAX_PEERS };
  });
  const codes = [...new Set(plan.filter((x) => x.hit && !x.tooMany).flatMap((x) => x.peers.map((r) => r.code)))];
  const work = riaPool(codes, 6, (c) => vmPeerReturns(c));
  let timer;
  await Promise.race([work, new Promise((z) => { timer = setTimeout(z, VM_Q_BUDGET); })]);
  clearTimeout(timer);
  const ready = (c) => { const v = vmPeerRet.get(c); return v && Date.now() - v.at < VM_Q_TTL ? v : null; };
  const results = plan.map((x) => {
    if (x.missing) return { name: x.q.name, isin: x.q.isin, missing: true };
    const o = { name: x.q.name, isin: x.q.isin, code: x.hit.code, scheme: x.hit.name, category: vmSplitCat(x.hit.cat).category, plan: x.hit.direct ? 'Direct' : 'Regular', peers: x.peers.length };
    if (x.tooMany) { o.error = 'the category has more than ' + VM_Q_MAX_PEERS + ' schemes'; return o; }
    const pending = x.peers.filter((r) => !ready(r.code)).length;
    if (pending) o.pending = pending;
    const mine = ready(x.hit.code);
    o.quartiles = {};
    ['1Y', '3Y', '5Y'].forEach((h) => {
      const others = x.peers.filter((r) => r.code !== x.hit.code).map((r) => ready(r.code)).filter((v) => v && v.r[h] != null).map((v) => v.r[h]);
      const my = mine && mine.r[h] != null ? mine.r[h] : null;
      const qq = pending || my == null ? null : vmQuartile(my, others.concat([my]));
      if (qq) o.quartiles[h] = Object.assign(qq, { ret: my });
    });
    o.asOf = mine && mine.asOf || null;
    return o;
  });
  res.set('Cache-Control', 'no-store').json({ ok: true, source: 'Computed from AMFI NAV history (mfapi.in), ranked within the SEBI category (same plan, growth option)', fetchedAt: list.fetchedAt, minPeers: VM_Q_MIN, results });
});
/* VALUE MATRIX PERFORMANCE (05-12-2026): the Client Review's "Portfolio Returns" back-test and "Key Ratios", worked out
   from AMFI NAV history and the Nifty 500 index (vm-perf.js). In: scheme names / ISINs with today's percentage weights —
   never a rupee value or anything about the client. The risk-free rate is the firm's (Framework sheet) when the page
   sends one, else the RBI policy repo rate read live, else Sharpe / Sortino / Treynor are left out. */
const { vmPerformance } = require('./vm-perf');
const VM_BENCH = { symbol: '^CRSLDX', label: 'Nifty 500 (price index)', source: MARKET_SOURCE + ' · monthly close' };
app.post('/api/ria/value-matrix/perf', checkApiKey, async (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  const body = req.body || {};
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 60)
    .map((q) => ({ name: macroTxt(q && q.name, 140), isin: vmIsin(q && q.isin), weight: Math.max(0, Math.min(100, Number(q && q.weight) || 0)) })).filter((q) => (q.name || q.isin) && q.weight > 0);
  if (!items.length) return res.status(400).json({ error: 'no scheme with a weight' });
  let list;
  try { list = await navList(); } catch (e) {
    return res.set('Cache-Control', 'no-store').json({ ok: false, message: e && e.name === 'TimeoutError' ? 'AMFI did not answer in time' : 'the AMFI NAV list could not be read' });
  }
  const got = await riaPool(items, 4, async (q) => {
    const hit = navMatch(list, q);
    if (!hit) return { q, error: 'not found in AMFI’s NAV list' };
    try { const h = await mfHistoryFull(hit.code); return { q, code: hit.code, nav: h.all.map((x) => [mfDateMs(x[0]), parseFloat(x[1])]) }; }
    catch (e) { return { q, code: hit.code, error: 'NAV history could not be read' }; }
  });
  let bench = [], benchError = '';
  try { bench = (await marketSeries(VM_BENCH.symbol)).map((p) => [Date.parse(p[0] + 'T00:00:00Z'), p[1]]).filter((p) => isFinite(p[0])); if (!bench.length) benchError = 'no history'; }
  catch (e) { benchError = String(e && e.message || 'did not answer').slice(0, 80); }
  let rf = Number(body.rf), rfSource = 'Framework sheet (Risk-free rate %)';
  if (!(body.rf !== '' && body.rf != null && isFinite(rf) && rf >= 0 && rf < 20)) {
    rf = null; rfSource = '';
    try { const r = await rbiRepoRate(); rf = r.value.repo; rfSource = 'RBI policy repo rate (live, ' + r.value.date + ')'; } catch (e) { rfSource = 'not available (no Risk-free rate % in the Framework sheet and RBI could not be read)'; }
  }
  const ok = got.filter((g) => g.nav && g.nav.length);
  const p = vmPerformance(ok.map((g) => ({ weight: g.q.weight, nav: g.nav })), bench, rf);
  const byKey = new Map(ok.map((g, i) => [g, p.schemes[i]]));
  res.set('Cache-Control', 'no-store').json({
    ok: true, source: 'AMFI NAV history (mfapi.in) · ' + VM_BENCH.label + ', ' + VM_BENCH.source,
    bench: Object.assign({ label: VM_BENCH.label, source: VM_BENCH.source }, benchError ? { error: benchError } : {}, p.bench || {}),
    rf: { value: rf, source: rfSource }, ratioWindow: p.ratioWindow || null, portfolio: p.portfolio,
    schemes: got.map((g) => ({ name: g.q.name, isin: g.q.isin, weight: g.q.weight, code: g.code || '', error: g.error || '', ratios: byKey.get(g) || null })),
  });
});
async function riaFund(names) {
  const list = await navList();
  let hit = null;
  for (const n of (Array.isArray(names) ? names : []).slice(0, 2)) { hit = navMatch(list, { name: String(n || '').slice(0, 120) }); if (hit) break; }
  if (!hit) return { error: 'not found in AMFI’s NAV list' };
  const out = { nav: { code: hit.code, scheme: hit.name, nav: hit.nav, date: hit.date }, source: 'AMFI · mfapi.in', fetchedAt: new Date().toISOString() };
  try { out.history = await mfHistory(hit.code); } catch (e) { out.historyError = 'NAV history could not be fetched (' + (e && e.message || 'mfapi.in') + ')'; }
  return out;
}
async function riaFiiDii() {
  if (fiiDiiCache && Date.now() - fiiDiiCache.at < 3 * 3600 * 1000) return fiiDiiCache.v;
  /* NSE's API answers only a visitor holding its cookies: without the home-page visit first it says 401 / 403 (or sends
     an HTML page), which is why "FII / DII: not available — NSE answered 401" was all the pulse ever showed (24-12-2026). */
  const r = await nseGet(NSE_FIIDII_URL);
  if (!r.ok) throw new Error('NSE answered ' + r.status);
  let j; try { j = await r.json(); } catch (e) { throw new Error('NSE sent a page, not data'); }
  const rows = (Array.isArray(j) ? j : []).filter(x => x && x.category).slice(0, 6)
    .map(x => ({ category: String(x.category).slice(0, 20), date: String(x.date || '').slice(0, 20), buyValue: String(x.buyValue || ''), sellValue: String(x.sellValue || ''), netValue: String(x.netValue || '') }));
  if (!rows.length) throw new Error('NSE gave no FII / DII rows');
  const v = { rows, source: 'NSE', fetchedAt: new Date().toISOString() };
  fiiDiiCache = { at: Date.now(), v };
  return v;
}
async function riaPool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
/* GET /api/ria/research/feeds (admin): can the server reach each feed right now? */
app.get('/api/ria/research/feeds', checkApiKey, async (req, res) => {
  const user = signedInUser(req);
  if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can check the market feeds.' });
  const probe = async (feed, fn) => { const t0 = Date.now(); try { const detail = await fn(); return { feed, ok: true, ms: Date.now() - t0, detail }; } catch (e) { return { feed, ok: false, ms: Date.now() - t0, error: String(e && e.message || e) }; } };
  const out = await Promise.all([
    probe('Yahoo Finance (Nifty 50)', async () => { const q = await marketQuote('^NSEI'); if (!q) throw new Error('no quote'); return 'Nifty 50 ' + q.price + ' as of ' + q.time; }),
    probe('AMFI NAVAll.txt', async () => { const l = await navList(); return l.rows.length + ' schemes'; }),
    probe('mfapi.in (NAV history)', async () => { const l = await navList(); const any = l.rows.find(r => r.growth && !r.direct) || l.rows[0]; const h = await mfHistory(any.code); return h.length + ' NAVs for ' + any.name; }),
    probe('NSE FII / DII', async () => { const v = await riaFiiDii(); return v.rows.map(r => r.category + ' ' + r.date).join(', '); }),
  ]);
  res.set('Cache-Control', 'no-store').json({ ok: out.every(x => x.ok), checkedAt: new Date().toISOString(), feeds: out });
});
function riaResUpload(u) {
  if (!u || typeof u !== 'object' || !Array.isArray(u.holdings)) return null;
  const n = v => (typeof v === 'number' && isFinite(v) ? v : null);
  return { who: String(u.who || '').slice(0, 80), holdings: u.holdings.slice(0, 500).map(h => ({ name: String((h && h.name) || '').slice(0, 160),
    isin: /^IN[A-Z0-9]{10}$/.test(String((h && h.isin) || '')) ? h.isin : '', value: n(h && h.value), pnl: n(h && h.pnl), pnl_pct: n(h && h.pnl_pct) })).filter(h => h.name && h.value > 0) };
}
app.post('/api/ria/engine/research', checkApiKey, async (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ error: 'not signed in' });
  const scope = riaEngineScope(user);
  if (scope.refuse) return res.status(403).json({ error: scope.message });
  const b = req.body || {};
  let tl = { rows: [], meta: null };
  try { tl = JSON.parse(fs.readFileSync(TL_FILE, 'utf8')); } catch (e) { /* no sheet yet */ }
  const body = { q: String(b.q || '').slice(0, 400), lang: b.lang === 'hi' || b.lang === 'en' ? b.lang : undefined, client_id: b.client_id ? String(b.client_id) : null,
    upload: riaResUpload(b.upload), trendlyne: tl, user: { id: user.id, name: user.name || '', email: user.email || '', role: user.role || '' }, scope: scope.label,
    stores: b.client_id ? riaEngineStores(await riaEngineKeys(), scope.clients) : {} };
  let r = await riaEngineCall('POST', '/research', body, 60000);
  const need = r.status === 200 && r.body && r.body.handled && Array.isArray(r.body.need) ? r.body.need.slice(0, 24) : [];
  if (need.length) {
    const nm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const clientNames = new Set(scope.clients.map(c => nm(c && (c.cmsName || c.name))).filter(x => x && x.split(' ').length >= 2));
    const quotes = {};
    await riaPool(need, 6, async (n) => {
      const key = String((n && n.key) || '').slice(0, 120);
      if (n && n.kind === 'fund') { try { quotes[key] = await riaFund(n.names); } catch (e) { quotes[key] = { error: 'AMFI could not be read (' + (e && e.message || e) + ')' }; } return; }
      if (n && n.kind === 'fiidii') { try { quotes[key] = await riaFiiDii(); } catch (e) { quotes[key] = { error: String(e && e.message || 'NSE did not answer') }; } return; }
      try {
        let sym = n.symbol && MARKET_SYMBOL_RE.test(String(n.symbol)) ? String(n.symbol) : null;
        const query = String(n.query || '').slice(0, 80);
        if (!sym && query) {
          if (clientNames.has(nm(query)) || [...clientNames].some(c => nm(query).includes(c))) { quotes[key] = { error: 'not searched: that is a client’s name' }; return; }
          const found = await marketSearch(query);
          sym = found.listings.length ? found.listings[0].symbol : null;
        }
        if (!sym) { quotes[key] = { error: 'not found on the live feed' }; return; }
        const qt = await marketQuote(sym, { ohlc: !!(n && n.bars) });
        if (!qt) { quotes[key] = { error: 'no price for ' + sym }; return; }
        const slim = {}; RIA_RES_QUOTE_KEYS.forEach(k => { if (qt[k] !== undefined) slim[k] = qt[k]; });
        quotes[key] = { quote: slim, source: MARKET_SOURCE, fetchedAt: new Date().toISOString() };
        // A single stock's deep-dive asks for candles too: the year's daily ones, and 15-minute ones when the feed has them.
        if (n && n.bars) {
          quotes[key].ohlc = (qt.ohlc || []).slice(-260);
          try { quotes[key].intraday = await marketIntraday(qt.symbol || sym); } catch (e) { quotes[key].intraday = { interval: '15m', bars: [], error: 'intraday candles could not be read' }; }
        }
      } catch (e) { quotes[key] = { error: 'the live feed did not answer' }; }
    });
    r = await riaEngineCall('POST', '/research', Object.assign(body, { quotes }), 60000);
  }
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
});
/* A month-by-month history (the feed's whole range), for the macro charts: US 10Y yield, S&P 500, Nifty 500, USD/INR,
   a gold ETF and the Nifty 50. Kept 12 hours. [[YYYY-MM-DD, close], …] */
async function marketSeries(symbol) {
  const json = await marketGet('/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=max&interval=1mo', marketTtl(12 * 3600 * 1000));
  const r = json && json.chart && json.chart.result && json.chart.result[0];
  if (!r) return [];
  const q = ((r.indicators || {}).quote || [])[0] || {};
  const adj = (((r.indicators || {}).adjclose || [])[0] || {}).adjclose;
  return (r.timestamp || []).map((t, i) => [new Date(t * 1000 + 330 * 60000).toISOString().slice(0, 10), marketRound((q.close || [])[i] != null ? q.close[i] : (adj || [])[i], 4)])
    .filter(p => p[1] != null && isFinite(p[1]) && p[1] > 0);
}
/* Macro auto-fill (04-12-2026): the two Then & Now figures Yahoo does not carry. NSE's index list gives the Nifty 50
   P/E and P/B (kept 3 hours); RBI's home page states the policy repo rate (kept 12 hours). Each is read as published,
   range-checked, and never estimated: a failed read is "not available" and the engine falls back to its last good one.
   The URLs move for the tests (CRM_NSE_INDICES_URL, CRM_RBI_URL). Nothing about a client is sent. */
const NSE_INDICES_URL = process.env.CRM_NSE_INDICES_URL || 'https://www.nseindia.com/api/allIndices';
const RBI_URL = process.env.CRM_RBI_URL || 'https://www.rbi.org.in/';
const RBI_HOSTS = /^([a-z0-9-]+\.)?rbi\.org\.in$|^127\.0\.0\.1$|^localhost$/;
const macroAutoCache = {};
const MONS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function macroDay(t) {           // "04-Dec-2026 15:30" / "04-12-2026" / "2026-12-04" → 2026-12-04
  const s = String(t || ''); let m = /(\d{1,2})[-\s/]([A-Za-z]{3})[a-z]*[-\s/](\d{4})/.exec(s);
  if (m && MONS[m[2].toLowerCase()] !== undefined) return new Date(Date.UTC(+m[3], MONS[m[2].toLowerCase()], +m[1])).toISOString().slice(0, 10);
  m = /(\d{4})-(\d{2})-(\d{2})/.exec(s); if (m) return m[0];
  m = /(\d{2})[-/](\d{2})[-/](\d{4})/.exec(s); return m ? m[3] + '-' + m[2] + '-' + m[1] : null;
}
async function macroFetch(url, hosts, accept, cookie) {
  const h = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64)', Accept: accept, 'Accept-Language': 'en-IN,en;q=0.9' };
  if (cookie) h.Cookie = cookie;
  if (hosts === NSE_HOSTS) h.Referer = 'https://www.nseindia.com/';
  const r = await fetch(url, { headers: h, signal: AbortSignal.timeout(12000) });
  let host = ''; try { host = new URL(r.url || url).hostname; } catch (e) { host = ''; }
  if (!hosts.test(host)) throw new Error('redirected to an unexpected host');
  return r;
}
/* One way into NSE for every NSE read (FII / DII, the index list). NSE hands its API out only to a visitor who has
   opened the site once: on a 401 / 403, or an HTML page where JSON was asked for, take the cookies from the site's home
   page and ask once more. The cookies are kept 10 minutes. Nothing about a client is ever sent. */
let nseCookie = null;
async function nseGet(url) {
  const accept = 'application/json,text/plain,*/*';
  const fresh = nseCookie && Date.now() - nseCookie.at < 10 * 60 * 1000 ? nseCookie.v : '';
  let r = await macroFetch(url, NSE_HOSTS, accept, fresh);
  const notJson = (x) => x.ok && !/json/i.test(x.headers.get('content-type') || '');
  if (r.status === 401 || r.status === 403 || notJson(r)) {
    const home = await macroFetch(new URL(url).origin + '/', NSE_HOSTS, 'text/html,*/*');
    const ck = (typeof home.headers.getSetCookie === 'function' ? home.headers.getSetCookie() : []).map(x => String(x).split(';')[0]).filter(Boolean).join('; ');
    if (ck) nseCookie = { at: Date.now(), v: ck };
    r = await macroFetch(url, NSE_HOSTS, accept, ck || fresh);
  }
  return r;
}
async function nseNiftyValuation() {
  const c = macroAutoCache.nse; if (c && Date.now() - c.at < 3 * 3600 * 1000) return c.v;
  const r = await nseGet(NSE_INDICES_URL);
  if (!r.ok) throw new Error('NSE answered ' + r.status);
  const j = await r.json();
  const row = (Array.isArray(j && j.data) ? j.data : []).find(x => x && /^nifty\s*50$/i.test(String(x.index || x.indexSymbol || '').trim()));
  if (!row) throw new Error('NSE gave no NIFTY 50 row');
  const pe = macroNum(row.pe), pb = macroNum(row.pb);
  if (pe === null || pb === null || pe < 5 || pe > 80 || pb < 0.5 || pb > 20) throw new Error('NSE gave no usable P/E and P/B');
  const v = { value: { pe, pb, date: macroDay(j.timestamp) || new Date().toISOString().slice(0, 10) }, source: 'NSE', fetchedAt: new Date().toISOString() };
  macroAutoCache.nse = { at: Date.now(), v };
  return v;
}
async function rbiRepoRate() {
  const c = macroAutoCache.rbi; if (c && Date.now() - c.at < 12 * 3600 * 1000) return c.v;
  const r = await macroFetch(RBI_URL, RBI_HOSTS, 'text/html,*/*');
  if (!r.ok) throw new Error('RBI answered ' + r.status);
  const txt = String(await r.text()).slice(0, 2000000).replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ');
  const m = /Policy\s+Repo\s+Rate\s*[:\-–]?\s*(\d{1,2}(?:\.\d{1,2})?)\s*%/i.exec(txt);
  const repo = m ? Number(m[1]) : null;
  if (repo === null || !(repo > 0 && repo < 20)) throw new Error('RBI’s page did not state the policy repo rate');
  const v = { value: { repo, date: new Date().toISOString().slice(0, 10) }, source: 'RBI', fetchedAt: new Date().toISOString() };
  macroAutoCache.rbi = { at: Date.now(), v };
  return v;
}
const MACRO_VALUE = { 'MAC:NSEVAL': nseNiftyValuation, 'MAC:REPO': rbiRepoRate };
/* Only these live symbols are read for the macro answer, whatever the engine asks. */
const MACRO_LIVE = { 'MAC:NIFTY': ['quote', '^NSEI'], 'MAC:BRENT': ['quote', 'BZ=F'], 'MAC:TNX': ['series', '^TNX'], 'MAC:SPX': ['series', '^GSPC'],
  'MAC:N500': ['series', '^CRSLDX'], 'MAC:USDINR': ['series', 'INR=X'], 'MAC:GOLDBEES': ['series', 'GOLDBEES.NS'], 'MAC:NIFTYM': ['series', '^NSEI'] };
app.post('/api/ria/engine/macro', checkApiKey, async (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ error: 'not signed in' });
  const b = req.body || {};
  const body = { q: String(b.q || '').slice(0, 400), full: !!b.full, macro: macroRead() || {},
    matrix: (Array.isArray(b.matrix) ? b.matrix : []).slice(0, 10).map(x => String(x || '').slice(0, 600)) };
  // the one-line backdrop under an allocation answer reads the uploaded sheet only: no live fetch
  if (b.backdrop) body.quotes = {};
  let r = await riaEngineCall('POST', '/macro', body, 60000);
  const need = r.status === 200 && r.body && r.body.handled && Array.isArray(r.body.need) ? r.body.need.slice(0, 12) : [];
  if (need.length) {
    const quotes = {};
    await riaPool(need, 4, async (n) => {
      const key = String((n && n.key) || ''), live = MACRO_LIVE[key];
      if (MACRO_VALUE[key]) { try { quotes[key] = await MACRO_VALUE[key](); } catch (e) { quotes[key] = { error: String(e && e.message || 'did not answer').slice(0, 120) }; } return; }
      if (!live) return;
      try {
        if (live[0] === 'series') {
          const series = await marketSeries(live[1]);
          quotes[key] = series.length ? { series, symbol: live[1], source: MARKET_SOURCE, fetchedAt: new Date().toISOString() } : { error: 'no history for ' + live[1] };
        } else {
          const qt = await marketQuote(live[1]);
          quotes[key] = qt ? { quote: { symbol: qt.symbol, price: qt.price, time: qt.time, changePct: qt.changePct }, source: MARKET_SOURCE, fetchedAt: new Date().toISOString() }
            : { error: 'no price for ' + live[1] };
        }
      } catch (e) { quotes[key] = { error: 'the live feed did not answer' }; }
    });
    r = await riaEngineCall('POST', '/macro', Object.assign(body, { quotes }), 60000);
  }
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
});
/* GET /api/ria/macro/auto (signed in): what RIA AI can fill in Then & Now by itself right now, for the Setup tab. */
app.get('/api/ria/macro/auto', checkApiKey, async (req, res) => {
  if (!signedInUser(req)) return res.status(401).json({ error: 'not signed in' });
  const now = () => new Date().toISOString();
  const quote = async (sym) => { const q = await marketQuote(sym); if (!q || q.price == null) throw new Error('no price for ' + sym); return { value: q.price, date: macroDay(q.time), source: MARKET_SOURCE }; };
  const one = async (fn) => { try { return await fn(); } catch (e) { return { error: String(e && e.message || 'did not answer').slice(0, 120) }; } };
  const [nifty, brent, us10y, nse, rbi] = await Promise.all([
    one(() => quote('^NSEI')), one(() => quote('BZ=F')),
    one(async () => {
      const s = await marketSeries('^TNX'); if (!s.length) throw new Error('no history for ^TNX');
      const vals = s.map(p => p[1]).sort((a, b) => a - b), div = vals[Math.floor(vals.length / 2)] > 20 ? 10 : 1, last = s[s.length - 1];
      return { value: marketRound(last[1] / div, 2), date: last[0], source: MARKET_SOURCE + ' · monthly close' };
    }),
    one(nseNiftyValuation), one(rbiRepoRate)]);
  const v = (x, k) => x.error ? { error: x.error } : { value: x.value[k], date: x.value.date, source: x.source };
  res.set('Cache-Control', 'no-store').json({ ok: true, checkedAt: now(),
    rows: { nifty, pe: v(nse, 'pe'), pb: v(nse, 'pb'), brent, repo: v(rbi, 'repo'), us10y } });
});
app.post('/api/ria/engine/portfolios', checkApiKey, riaEngineRoute('/portfolios', { needsData: false, clientIds: true }));
app.post('/api/ria/engine/client/history', checkApiKey, async (req, res) => {
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ error: 'not signed in' });
  const scope = riaEngineScope(user);
  if (scope.refuse) return res.status(403).json({ error: scope.message });
  const id = String((req.body || {}).client_id || '');
  if (!scope.clients.some(c => c.id === id)) return res.status(404).json({ error: 'That client is not among the records you can see.' });
  const r = await riaEngineCall('POST', '/client/history', { client_id: id }, 10000);
  res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
});

// POST /api/ai/chat  { connector, system?, messages:[{role,content}], maxTokens?, temperature? }
// Returns { ok, text } or { ok:false, message, reason }. Signed-in users only.
app.post('/api/ai/chat', checkApiKey, (req, res) => {
  // Single Door Integration (Phase 2): BOSS must NOT call Ollama/vLLM/LM Studio or external AI APIs directly.
  // All AI traffic flows through RIYA (/api/ria/v1/chat/messages). Set BOSS_ALLOW_DIRECT_AI=1 only for isolated legacy testing.
  /* Only once RIYA is set up on this server (the bridge secret is there): until then RIA AI keeps its own model path. */
  if (String(process.env.RIYA_BOSS_BRIDGE_SECRET || '').trim().length >= 16 && process.env.BOSS_ALLOW_DIRECT_AI !== '1') {
    return res.status(403).json({
      ok: false,
      reason: 'single_door_enforced',
      message: 'Direct BOSS-to-model calls are disabled. Route AI requests through RIYA (/api/ria/v1/chat/messages).',
    });
  }
  const t0 = Date.now();
  const seq = ++aiCallSeq;
  const body = req.body || {};
  const id = String(body.connector || '').toLowerCase();
  const deny = (code, message, extra) => {
    console.log('[ai] #' + seq + ' ' + (id || '?') + ' refused: ' + code);
    res.status(code === 'not_configured' ? 409 : 403)
       .json(Object.assign({ ok: false, reason: code, message }, extra || {}));
  };
  if (AI_CONNECTORS.indexOf(id) === -1)
    return deny('unknown', 'That is not a connector the assistant can speak through.');
  const c = connections[id];
  if (!c) return deny('not_configured', 'That connector has not been set up yet.');
  if (!c.enabled) return deny('disabled', 'That connector is switched off. Tick “Enable this channel” on it.');
  if (c.status !== 'Connected')
    return deny('not_connected', 'That connector is not connected. Test it in Setup → Connections first.');
  /* The gate. A public API with unverified terms gets nothing, however good
     its key is — which is the whole point of the requirement. */
  const p = aiPrivacyState(id);
  if (!p.ok) return deny('privacy', p.why, { privacy: p });

  const messages = Array.isArray(body.messages) ? body.messages
    .filter(m => m && typeof m.content === 'string' && m.content.length)
    .map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content) }))
    : [];
  if (!messages.length) return res.status(400).json({ ok: false, message: 'There is nothing to ask.' });
  const size = messages.reduce((n, m) => n + m.content.length, 0) + String(body.system || '').length;
  if (size > AI_MAX_CHARS)
    return res.status(413).json({ ok: false, reason: 'too_big',
      message: 'That is ' + Math.round(size / 1000) + 'KB of context. Narrow the request — a filter, a shorter period, fewer records — so only what the task needs is sent.' });

  const system = body.system ? String(body.system) : '';
  const callKind = RiaBuiltin.classify(system);
  const budget = callKind === 'plan' || callKind === 'report' ? AI_PLAN_BUDGET_MS : AI_ANSWER_BUDGET_MS;
  /* "DWT dikhao": only a screen to open. Answered here, at once. */
  /* Security first: a question about the assistant's own code, prompt, keys, models or servers is
     refused here and never reaches a model (public/riya-guard.js; the page checks the same). */
  if (callKind === 'chat' && RiyaGuard.asksForInternals(RiaBuiltin.questionOf(messages))) {
    console.log('[ai] #' + seq + ' ' + id + ' refused: internals');
    return res.json({ ok: true, text: RiyaGuard.REFUSAL, connector: id, reach: p.reach, via: 'builtin', guarded: true });
  }
  if (callKind === 'chat') {
    const nav = RiaBuiltin.pageOpenAnswer(system, messages);
    if (nav) {
      console.log('[ai] #' + seq + ' ' + id + ' page-open in=' + size + 'ch ' + (Date.now() - t0) + 'ms');
      return res.json({ ok: true, text: nav, connector: id, reach: p.reach, via: 'builtin', navigation: true });
    }
  }
  /* The firm's own advisory view, for a question on it. */
  const houseView = callKind === 'chat' ? RiaBuiltin.knowledgeFor(RiaBuiltin.questionOf(messages)) : '';
  const providerSystem = houseView ? system + '\n\nFINOWISE HOUSE VIEW (the firm\u2019s own advisory guidance for this question: answer from it, and say it is the firm\u2019s view):\n' + houseView : system;
  aiAnswerWithin({ id, kind: CONNECTOR_KIND[id], config: c.config || {}, secrets: c.secrets || {},
    system: providerSystem, messages, maxTokens: body.maxTokens, temperature: body.temperature }, budget, (r) => {
    /* What goes in the log: who, through what, how big, how long, and whether
       it worked. Not the prompt, not the answer, not a record id. */
    const tail = ' in=' + size + 'ch ' + callKind + ' tries=' + (r.tries || 1) + (r.first ? ' first=' + r.first : '') + ' ' + (Date.now() - t0) + 'ms';
    if (r.ok) {
      console.log('[ai] #' + seq + ' ' + id + ' ok out=' + String(r.text).length + 'ch' + tail);
      const safe = callKind === 'chat' ? RiyaGuard.scrubReply(r.text) : { text: r.text };
      return res.json({ ok: true, text: safe.text, connector: id, reach: p.reach, via: p.by || p.reach });
    }
    /* The provider could not answer: BOSS answers from what it was given. */
    let text;
    try {
      const q = callKind === 'chat' ? RiaBuiltin.questionOf(messages) : '';
      text = RiaBuiltin.answer({ system, messages, aum: callKind === 'chat' ? aiAumForFallback(req, q) : null });
    } catch (e) {
      console.error('[ai] #' + seq + ' built-in answer failed: ' + (e && e.message));
      text = 'BOSS could not put an answer together for that. Name the client, the record or the process, or say which screen to open.';
    }
    console.log('[ai] #' + seq + ' ' + id + ' fallback (' + (r.status ? 'HTTP ' + r.status : r.timeout ? 'timeout' : 'no answer') + ') out=' + String(text).length + 'ch' + tail);
    res.json({ ok: true, text, connector: id, reach: p.reach, via: 'builtin', fallback: true });
  });
});
// GET /api/ai/status -> which connectors the assistant may actually use, and why not where it may not.
app.get('/api/ai/status', checkApiKey, (req, res) => {
  const singleDoor = String(process.env.RIYA_BOSS_BRIDGE_SECRET || '').trim().length >= 16;
  const directAllowed = !singleDoor || process.env.BOSS_ALLOW_DIRECT_AI === '1';
  res.json({
    singleDoor,
    directBypassBlocked: !directAllowed,
    gateway: '/api/ria/v1/chat/messages',
    connectors: AI_CONNECTORS.map(id => {
      const c = connections[id] || {};
      const p = aiPrivacyState(id);
      return { id, enabled: !!c.enabled, status: connectorStatusOf(id), reach: p.reach,
               usable: !!c.enabled && c.status === 'Connected' && p.ok, privacy: p };
    }),
  });
});

/* ---------------------------------------------------------------------
   RIA AI'S TOTAL AUM — the Dashboard's figure, worked out here

   GET /api/ai/aum -> { ok, total, scope, source, computedAt, dataDate,
                        composition, notes } — totals only, never a client row.

   The book is public/book-aum.js, the same file the Dashboard's Live AUM card
   is built from, so the two cannot disagree. Who is in scope follows the
   Dashboard's visibility rules (all / branch / team / own, clients by rmName)
   with one deliberate difference: the firm-wide total is only for an
   ADMINISTRATOR ACCOUNT, and that is decided by the users.db role — which
   lives here and cannot be changed through /api/storage — never by the team
   record or anything the browser says. An account whose team record would
   show it the whole firm, but which is not a users.db administrator, is
   refused rather than given the firm-wide figure.

   The scope of a non-administrator is read from its team record (branch,
   reporting line), exactly as the Dashboard reads it. Until storage writes
   are authorised on the server, that record is only as trustworthy as the
   Dashboard's own scope; it can never widen to firm-wide here.
   --------------------------------------------------------------------- */
const BookAum = require(path.join(__dirname, 'public', 'book-aum.js'));
const AUM_ADMIN_ROLE = 'Admin';
const AUM_DEFAULT_ROLES = ['Admin', 'President / CEO', 'Senior Vice President', 'Vice President',
  'Senior General manager', 'General Manager', 'Senior Manager', 'Manager', 'Senior Executive', 'Executive'];
/* Parsed copies, reused only while the stored text is exactly what was parsed:
   a write replaces the string, so the very next request parses afresh. (Not
   keyed on storeVersion, which moves on a short timer after a write.) */
const aumCache = {};
function aumParse(k, fallback) {
  const raw = store[k];
  const hit = aumCache[k];
  if (hit && hit.raw === raw) return hit.value;
  let value = fallback;
  try { const v = JSON.parse(raw || JSON.stringify(fallback)); value = (Array.isArray(fallback) ? Array.isArray(v) : (v && typeof v === 'object')) ? v : fallback; }
  catch (e) { value = fallback; }
  aumCache[k] = { raw, value };
  return value;
}
function aumStores() {
  return { clients: aumParse('clients', []), team: aumParse('team', []), holdings: aumParse('platformHoldings', []),
    sips: aumParse('platformSips', []), transactions: aumParse('transactions', []), config: aumParse('config', {}) };
}
/* The page's roleOf()/defaultRole(): a member with no role of its own is the
   most junior role the firm has, never Admin unless Admin is all there is. */
function aumMemberRole(m, config) {
  if (m && m.role) return m.role;
  const list = Array.isArray(config.roles) && config.roles.length ? config.roles : AUM_DEFAULT_ROLES;
  const roles = list.includes(AUM_ADMIN_ROLE) ? list : [AUM_ADMIN_ROLE].concat(list);
  const norm = (x) => String(x == null ? '' : x).trim().toLowerCase();
  const junior = AUM_DEFAULT_ROLES.filter(r => r !== AUM_ADMIN_ROLE).slice(-1)[0];
  return roles.find(r => norm(r) === norm(junior)) || roles.find(r => r !== AUM_ADMIN_ROLE) || AUM_ADMIN_ROLE;
}
/* The page's userDescendants(): everyone below a member on the reporting line. */
function aumDescendants(team, id) {
  const out = []; const seen = new Set([id]); const queue = team.filter(t => t && t.parentUserId === id);
  while (queue.length) {
    const u = queue.shift();
    if (seen.has(u.id)) continue;
    seen.add(u.id); out.push(u); queue.push(...team.filter(t => t && t.parentUserId === u.id));
  }
  return out;
}
function aumScopeFor(user, s) {
  const all = s.clients.filter(c => c && !c.deletedAt);
  if (user.role === 'admin')
    return { kind: 'firm', label: 'Firm-wide: every client in this BOSS (administrator account)', clients: all };
  const m = s.team.find(t => t && t.id === user.member_id);
  if (!m) return { refuse: 'no_member', message: 'This sign-in is not linked to a team member, so BOSS cannot tell which clients are in its scope. Nothing was calculated.' };
  /* several scopes at once (01-12-2026): "team,branch" adds up; "all" is the firm */
  const parts = String(m.scope || 'own').split(',').map(x => x.trim());
  if (aumMemberRole(m, s.config) === AUM_ADMIN_ROLE || parts.includes('all'))
    return { refuse: 'firm_wide_admin_only', message: 'Firm-wide AUM is available to administrator accounts only. This account’s scope covers the whole firm, so no total was given; an administrator can provide it.' };
  /* The Dashboard's Live AUM card needs CMS view: the page's can('CMS','view')
     — the module open to this role (config.moduleRoles.CMS; empty = open) and
     View ticked on the member. Whoever the card is closed to gets no total here. */
  const cmsRoles = (s.config.moduleRoles || {}).CMS;
  const cmsOpen = !Array.isArray(cmsRoles) || !cmsRoles.length || cmsRoles.includes(aumMemberRole(m, s.config));
  if (!cmsOpen || !(m.perms && m.perms.CMS && m.perms.CMS.view))
    return { refuse: 'no_cms_view', message: 'Your account cannot see client AUM (it needs CMS view), so no AUM total was calculated.' };
  /* National branch (11-12-2026): every branch's clients, as the Dashboard shows a National person (access.js isNational). */
  if (/^\s*national\s*$/i.test(String(m.branch || '')))
    return { kind: 'national', label: 'National: the clients of every branch', clients: all };
  const hasTeam = parts.includes('team'), hasBranch = parts.includes('branch');
  if (hasTeam && hasBranch) {
    const ids = new Set([m.id].concat(aumDescendants(s.team, m.id).map(t => t.id)));
    return { kind: 'team+branch', label: 'Your branch (' + (m.branch || 'none set') + ') and the ' + (ids.size - 1) + ' people who report to you',
      clients: all.filter(c => c.branch === m.branch || ids.has(c.rmName)) };
  }
  if (hasBranch)
    return { kind: 'branch', label: 'Your branch: ' + (m.branch || '(no branch set on your profile)'), clients: all.filter(c => c.branch === m.branch) };
  if (hasTeam) {
    const ids = new Set([m.id].concat(aumDescendants(s.team, m.id).map(t => t.id)));
    return { kind: 'team', label: 'You and the ' + (ids.size - 1) + ' people who report to you', clients: all.filter(c => ids.has(c.rmName)) };
  }
  return { kind: 'own', label: 'Your own clients', clients: all.filter(c => c.rmName === m.id) };
}
app.get('/api/ai/aum', checkApiKey, (req, res) => {
  const t0 = Date.now();
  const user = signedInUser(req);
  if (!user) return res.status(401).json({ ok: false, reason: 'signed_out', message: 'Sign in again to see AUM.' });
  const s = aumStores();
  const scope = aumScopeFor(user, s);
  if (scope.refuse) {
    console.log('[ai-aum] user #' + user.id + ' refused: ' + scope.refuse);
    return res.status(403).json({ ok: false, reason: scope.refuse, message: scope.message });
  }
  const mine = new Set(scope.clients.map(c => c.id));
  const input = { clients: scope.clients, holdings: s.holdings, sips: s.sips,
    txns: BookAum.eligibleTxns(s.transactions).filter(t => mine.has(t.clientId)) };
  const sum = BookAum.aumSummary(BookAum.bookRows(input), input);
  const notes = [];
  if (sum.clientsWithoutAum) notes.push(sum.clientsWithoutAum + ' of ' + sum.clientsInScope + ' clients in scope have no platform holdings and no completed BOSS transactions, so they add nothing.');
  if (sum.clientsWithBothLedgerIgnored) notes.push(sum.clientsWithBothLedgerIgnored + ' clients have both a platform report and BOSS transactions; the platform report is used and the ledger is not added on top, as on the Dashboard.');
  if (sum.holdingsWithoutReportDate) notes.push(sum.holdingsWithoutReportDate + ' platform holdings carry no report date; they are counted, but their as-on date is unknown.');
  notes.push('Only completed transactions count (pending, submitted and rejected do not), Main summary records are not double-counted, and redemptions are deducted.');
  notes.push('The manual "AUM" field on client records is not used.');
  if (scope.kind !== 'firm') notes.push('Firm-wide AUM is available to administrator accounts only; this figure covers your scope.');
  const computedAt = new Date().toISOString();
  console.log('[ai-aum] user #' + user.id + ' scope=' + scope.kind + ' clients=' + sum.clientsInScope + ' ' + (Date.now() - t0) + 'ms');
  res.set('Cache-Control', 'no-store').json({
    ok: true,
    total: sum.total,
    scope: { kind: scope.kind, label: scope.label },
    source: 'Dashboard Live AUM logic: each client’s imported platform report where there is one, otherwise completed BOSS transactions with redemptions deducted.',
    dataset: 'This BOSS only (Finowise B2C)',
    computedAt,
    dataDate: { platformAsOn: sum.platformAsOn, holdingsWithoutReportDate: sum.holdingsWithoutReportDate, ledgerReadAt: computedAt },
    composition: {
      fromPlatformHoldings: sum.fromPlatformHoldings, fromBossLedger: sum.fromBossLedger,
      clientsInScope: sum.clientsInScope, clientsWithAum: sum.clientsWithAum, clientsWithoutAum: sum.clientsWithoutAum,
      clientsUsingPlatformHoldings: sum.clientsUsingPlatformHoldings, clientsUsingLedger: sum.clientsUsingLedger,
      clientsWithBothLedgerIgnored: sum.clientsWithBothLedgerIgnored,
    },
    notes,
  });
});

/* The editors' way in. Not behind the CRM's API key: an extension running on
   somebody's laptop holds the connector's own key and nothing else, which is
   exactly the credential being checked here. A wrong key is a 401 and is not
   recorded; a right one marks the connector Connected and stamps when. */
app.post('/api/ai/hello', (req, res) => {
  const body = req.body || {};
  const id = String(body.connector || '').toLowerCase();
  if (INBOUND_CONNECTORS.indexOf(id) === -1) return res.status(404).json({ ok: false, error: 'unknown editor connector' });
  const c = connections[id];
  const stored = c && c.secrets && c.secrets.apiKey;
  if (!stored) return res.status(409).json({ ok: false, error: 'no key has been issued for this connector yet' });
  const given = String(body.key || '');
  if (given.length !== String(stored).length
      || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(String(stored)))) {
    return res.status(401).json({ ok: false, error: 'that key does not match the one stored' });
  }
  c.config = c.config || {};
  c.config.lastSeenAt = new Date().toISOString();
  c.config.lastSeenAgent = String(body.agent || '').slice(0, 120);
  c.status = 'Connected';
  c.lastTestAt = c.config.lastSeenAt;
  c.lastTestOk = true;
  c.lastTestMessage = 'The editor called in' + (c.config.lastSeenAgent ? ' from ' + c.config.lastSeenAgent : '') + '.';
  connections[id] = c;
  writeConnections();
  res.json({ ok: true, connector: id, at: c.config.lastSeenAt });
});

/* GET /api/events — the stream. Signed in, like the rest of the CRM; the
   browser cannot put a header on an EventSource, so the session cookie is
   what authenticates it, and the payload carries no record data either way. */
app.get('/api/events', (req, res) => {
  if (!isSignedIn(req) && API_KEY && req.get('X-API-Key') !== API_KEY) {
    return res.status(401).json({ error: 'sign in first' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',   // nginx must not buffer a stream
  });
  res.write('retry: 3000\n\n');
  liveStreams.add(res);
  // What the version is right now, so a browser that reconnects can tell
  // whether it missed anything while it was away.
  liveSend(res, 'hello', { v: storeVersion, at: new Date().toISOString() });
  const beat = setInterval(() => { try { res.write(': beat\n\n'); } catch (e) {} }, 25000);
  const stop = () => { clearInterval(beat); liveStreams.delete(res); };
  req.on('close', stop);
  req.on('error', stop);
});

/* Internal chat (chat.js): one-to-one and group conversations between team
   members, kept in their own chat.db beside data.json and served only to the
   people in each conversation. */
const chatCore = require('./chat').mountChat(app, { checkApiKey, signedInUser, memberOfUser, storeList, listUsers,
  dataDir: path.dirname(DB_FILE), pushTo: (id, payload) => pushTo(id, payload), log: (m) => console.log(m) });
/* Voice and video calls and meetings (calls.js), on the same people, rules
   and stream as chat. */
require('./calls').mountCalls(app, chatCore, { checkApiKey, pushTo: (id, payload) => pushTo(id, payload), log: (m) => console.log(m) });

/* GET /api/changes?since=N - what this browser has missed.
   The stream's safety net: the same information, pulled rather than
   pushed, so a tab that was asleep, behind a buffering proxy or off the
   network catches up by asking instead of by being reloaded by hand.
   `gap` says the log no longer reaches back that far, so the browser
   should re-read everything rather than trust a partial list. */
app.get('/api/changes', (req, res) => {
  if (!isSignedIn(req) && API_KEY && req.get('X-API-Key') !== API_KEY) {
    return res.status(401).json({ error: 'sign in first' });
  }
  const since = Number(req.query.since || 0) || 0;
  const oldestHeld = changeLog.length ? changeLog[0].v : storeVersion + 1;
  res.set('Cache-Control', 'no-store').json({
    version: storeVersion,
    gap: since > 0 && since < oldestHeld - 1,
    changes: changeLog.filter((c) => c.v > since),
  });
});

/* The build being served, so a browser can say which one it has. Taken
   from the file itself rather than from git: the deploy script lives on
   the server and this has to be true whatever put the file there. */
function currentBuild() {
  try {
    const st = fs.statSync(path.join(__dirname, 'public', 'index.html'));
    return String(Math.round(st.mtimeMs)).slice(-9) + '-' + st.size;
  } catch (e) { return 'unknown'; }
}
const buildStamp = currentBuild();
app.get('/api/health', (req, res) => res.set('Cache-Control', 'no-store').json({
  ok: true, keys: Object.keys(store).length, version: storeVersion,
  build: currentBuild(), startedBuild: buildStamp, gate: BUILD_ID,
  storage: persister ? persister.status() : { mode: 'json' },
}));

// Hands the browser the shared API key from the environment, so the secret
// stays out of git. Not itself a secret channel — the whole site sits behind
// nginx basic auth in production; see README.md on what this key does and doesn't do.
function requireAdmin(req, res, next) {
  const user = signedInUser(req);
  if (user && user.role === 'admin') return next();
  res.status(403).type('html').send(
    '<p style="font-family:system-ui;padding:24px">Only an admin can manage users. '
    + '<a href="/">Back to the CRM</a></p>');
}

app.get('/users', requireAdmin, (req, res) => {
  res.type('html').set('Cache-Control', 'no-store')
     .send(usersPage({ meId: (signedInUser(req) || {}).id }));
});

// Deleting an account is the other half of adding one. The person's records in
// the CRM are left exactly as they are — this only takes away the way in, and
// their session stops working at their next request.
app.post('/users/delete', requireAdmin, (req, res) => {
  const me = signedInUser(req) || {};
  const id = Number((req.body || {}).id);
  res.set('Cache-Control', 'no-store');
  const user = id ? findUserById.get(id) : null;
  if (!user) return res.status(404).type('html').send(usersPage({ error: 'No such account.', meId: me.id }));
  if (user.id === me.id) {
    return res.status(409).type('html')
      .send(usersPage({ error: 'That is the account you are signed in with.', meId: me.id }));
  }
  // Never leave the system with nobody who can manage accounts.
  if (user.role === 'admin' && listUsers.all().filter((u) => u.role === 'admin' && u.active !== 0).length <= 1) {
    return res.status(409).type('html')
      .send(usersPage({ error: 'That is the only admin account — make somebody else an admin first.', meId: me.id }));
  }
  deleteUserById.run(user.id);
  res.type('html').send(usersPage({ removed: user.email, meId: me.id }));
});

/* Accounts are made in one place: Team Members, which creates the person
   and the account they sign in with in the same breath. This page used to
   be a second way, and a second way is how a person and their account
   drift apart — an account with no team member behind it has no role, no
   branch, no reporting line and no access, and nothing in the CRM to
   attach them to. The form is gone and so is the route behind it, because
   a route left answering is a form somebody can still post to.

   A system with nobody in it is the one case this cannot cover, and that
   has the command line: npm run user -- add <email> <password>. */
app.post('/users', requireAdmin, (req, res) => {
  res.status(410).set('Cache-Control', 'no-store').type('html').send(usersPage({
    error: 'Accounts are made in BOSS \u203a Team Members now, which creates the person and their sign-in '
         + 'together. Nothing was added.',
    meId: (signedInUser(req) || {}).id,
  }));
});

// ------------------------------------------------- accounts, from the CRM --
// The Team Members module owns these. It creates a member, and the account
// that member signs in with is created here in the same breath — same email,
// same role, and a generated password the CRM mails to them. Nothing is typed
// in twice, and the two cannot drift apart.
function requireApiAdmin(req, res, next) {
  const user = signedInUser(req);
  if (user && user.role === 'admin') return next();
  res.status(403).json({ ok: false, message: 'Only an admin can manage sign-in accounts.' });
}

// Every account, for the CRM's Team Members screens.
app.get('/api/users', checkApiKey, requireApiAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ok: true, users: listUsers.all().map(accountJson) });
});

// Create or update the account a team member signs in with. Called whenever a
// member is saved, so it has to be safe to call again with nothing changed.
app.post('/api/users/sync', checkApiKey, requireApiAdmin, (req, res) => {
  const body = req.body || {};
  const memberId = String(body.memberId || '').trim();
  const email = String(body.email || '').trim();
  const crmRole = String(body.crmRole || '').trim();
  const role = body.admin ? 'admin' : 'user';
  const active = body.active === false ? 0 : 1;
  res.set('Cache-Control', 'no-store');
  if (!memberId) return res.status(400).json({ ok: false, message: 'Which team member is this for?' });
  if (!ADDRESS_RE.test(email)) return res.status(400).json({ ok: false, message: '"' + email + '" is not a usable email address.' });

  const byMember = findUserByMember.get(memberId);
  const byEmail = findUserByEmail.get(email);
  if (byEmail && byMember && byEmail.id !== byMember.id) {
    return res.status(409).json({ ok: false, message: email + ' already signs in as somebody else.' });
  }
  // An account that exists for this member, or one already on this address that
  // nobody owns yet — adopt it rather than refusing, so a CRM installed after
  // the accounts were made lines up with them.
  const existing = byMember || (byEmail && !byEmail.member_id ? byEmail : null);
  if (existing) {
    updateUserAccount.run(email, role, memberId, crmRole, active, existing.id);
    const after = findUserById.get(existing.id);
    return res.json({ ok: true, created: false, adopted: !byMember, account: accountJson(after) });
  }
  if (byEmail) return res.status(409).json({ ok: false, message: email + ' already signs in as somebody else.' });

  const password = String(body.password || '') || generatePassword();
  if (password.length < 8) return res.status(400).json({ ok: false, message: 'A password needs at least 8 characters.' });
  insertMemberUser.run(email, hashPassword(password), role, memberId, crmRole, active, null);
  // Returned once, below, to be emailed; never kept readable. They choose their own at first sign-in.
  usersDb.prepare('UPDATE users SET must_change = 1 WHERE email = ?').run(email);
  const made = findUserByEmail.get(email);
  res.json({ ok: true, created: true, password, account: accountJson(made) });
});

// A fresh password for a member who never got theirs, or lost it.
app.post('/api/users/:memberId/password', checkApiKey, requireApiAdmin, (req, res) => {
  const user = findUserByMember.get(String(req.params.memberId || ''));
  res.set('Cache-Control', 'no-store');
  if (!user) return res.status(404).json({ ok: false, message: 'That team member has no sign-in account yet.' });
  const password = generatePassword();
  setIssuedPassword.run(hashPassword(password), user.id);
  res.json({ ok: true, password, account: accountJson(findUserById.get(user.id)) });
});

/* Two-step sign-in for somebody else, from Setup (changes 15-11-2026).
   An admin can switch it on — every sign-in then needs a code emailed to
   that person's own address — or off, for somebody who has lost their
   mailbox. No code is asked of the admin: the switch is theirs to make,
   and the CRM writes it into the audit trail under their name. */
app.post('/api/users/:memberId/2fa', checkApiKey, requireApiAdmin, (req, res) => {
  const user = findUserByMember.get(String(req.params.memberId || ''));
  res.set('Cache-Control', 'no-store');
  if (!user) return res.status(404).json({ ok: false, message: 'That team member has no sign-in account yet.' });
  const on = !!(req.body || {}).enabled;
  if (on && !ADDRESS_RE.test(String(user.email || ''))) return res.status(400).json({ ok: false, message: 'Their sign-in address cannot receive a code.' });
  setUserTwoFactor.run(on ? 1 : 0, user.id);
  meOtp.delete(user.id);
  res.json({ ok: true, enabled: on, account: accountJson(findUserById.get(user.id)) });
});

/* ---- READING THE HISTORY, AND PUTTING THINGS BACK (admin only) ------- */
app.get('/api/history', checkApiKey, requireApiAdmin, (req, res) => {
  const key = String(req.query.key || ''), id = String(req.query.id || '');
  const limit = Math.min(500, Number(req.query.limit) || 200);
  res.set('Cache-Control', 'no-store');
  if (!key) return res.status(400).json({ ok: false, message: 'Which store?' });
  res.json({ ok: true, entries: readHistory((e) => e.key === key && (!id || String(e.id) === id), limit) });
});
/* Records that were removed and are not back: what can be restored. */
app.get('/api/history/deleted', checkApiKey, requireApiAdmin, (req, res) => {
  const key = String(req.query.key || '');
  res.set('Cache-Control', 'no-store');
  const present = {};
  const seen = new Set();
  const list = readHistory((e) => e.op === 'remove' && (!key || e.key === key), 1000).filter((e) => {
    const k = e.key + ':' + e.id;
    if (seen.has(k)) return false;
    seen.add(k);
    if (!present[e.key]) present[e.key] = new Set(storeList(e.key).map((r) => r && String(r.id)));
    return !present[e.key].has(String(e.id));
  });
  res.json({ ok: true, entries: list.slice(0, 300) });
});
/* Undo one change (its fields go back to what they were, where nobody has
   changed them again since), or bring a removed record back whole. Written
   the way any save is: stamped, in the history itself, and live to every tab. */
app.post('/api/history/undo', checkApiKey, requireApiAdmin, (req, res) => {
  const hid = String((req.body || {}).hid || '');
  res.set('Cache-Control', 'no-store');
  const e = readHistory((x) => x.hid === hid, 1)[0];
  if (!e) return res.status(404).json({ ok: false, message: 'That change is no longer in the history.' });
  const before = store[e.key];
  const cur = parseOr(before || 'null', null);
  const by = ((signedInUser(req) || {}).email || 'admin') + ' (restored)';
  let next, restored = [], kept = [];
  if (Array.isArray(cur) || (cur === null && e.op !== 'update')) {
    const list = Array.isArray(cur) ? cur.slice() : [];
    const i = list.findIndex((r) => r && String(r.id) === String(e.id));
    if (e.op === 'remove') {
      if (i >= 0) return res.status(409).json({ ok: false, message: 'That record is already back.' });
      if (e.record && e.record.key && list.some((r) => r && r.key && String(r.key) === String(e.record.key)))
        return res.status(409).json({ ok: false, message: 'That line has been written again since — it is back already, and a second copy would count twice.' });
      const rec = Object.assign({}, e.record); delete rec._mt;
      list.push(rec); restored = ['the whole record'];
    } else if (e.op === 'update') {
      if (i < 0) return res.status(409).json({ ok: false, message: 'That record is not there any more — restore it first.' });
      const row = Object.assign({}, list[i]);
      /* A STAGE IS PUT BACK ONLY WITH ITS HISTORY, AND NEVER OFF CONVERTED TO RMS (20-12-2026). "Undo this
         change" put each field back on its own: a client's stage could go back while its stage history (changed
         again since) stayed, so the timeline said one stage and the client stood at another; and a converted
         client could be taken off Converted to RMS with nothing on its timeline saying so. The stage and its
         history now go back together or not at all, and a finished journey is left finished. */
      const sf = STAGE_FIELD[e.key], fin = FINAL_STAGE[e.key];
      const differs = (f) => JSON.stringify(row[f] === undefined ? null : row[f]) !== JSON.stringify((e.after || {})[f] === undefined ? null : e.after[f]);
      const stageHeld = sf && Object.prototype.hasOwnProperty.call(e.before || {}, sf) && (
        (fin && row[sf] === fin && (e.before || {})[sf] !== fin)
        || differs(sf)
        || (Object.prototype.hasOwnProperty.call(e.before || {}, 'blueprintHistory') && differs('blueprintHistory')));
      Object.keys(e.before || {}).forEach((f) => {
        if (differs(f) || (stageHeld && (f === sf || f === 'blueprintHistory'))) { kept.push(f); return; }
        const v = e.before[f];
        if (v === null) delete row[f]; else row[f] = v;
        restored.push(f);
      });
      list[i] = row;
    } else return res.status(400).json({ ok: false, message: 'An added record is removed from its own screen, not from here.' });
    next = stampRows(Array.isArray(cur) ? cur : [], list);
  } else if (cur && typeof cur === 'object' && e.op === 'update') {
    next = Object.assign({}, cur);
    const f = e.id;
    if (JSON.stringify(next[f] === undefined ? null : next[f]) !== JSON.stringify((e.after || {}).value === undefined ? null : e.after.value)) kept.push(f);
    else { const v = (e.before || {}).value; if (v === null || v === undefined) delete next[f]; else next[f] = v; restored.push(f); }
  } else return res.status(409).json({ ok: false, message: 'That store has changed shape; nothing was restored.' });
  if (!restored.length) return res.status(409).json({ ok: false, kept, message: 'Nothing was put back: ' + kept.join(', ') + ' changed again since, and the newer value stands.' });
  store[e.key] = JSON.stringify(next);
  writeToDisk();
  writeHistory(e.key, before, next, by);
  publishChange([e.key], '');
  res.json({ ok: true, key: e.key, id: e.id, restored, kept });
});

/* Several removed records back at once (26-11-2026): one write per list, each record exactly as it
   was kept; one already back is left alone and counted. Written the way any save is. */
app.post('/api/history/restore', checkApiKey, requireApiAdmin, (req, res) => {
  const hids = Array.isArray((req.body || {}).hids) ? req.body.hids.map(String).slice(0, 2000) : [];
  res.set('Cache-Control', 'no-store');
  if (!hids.length) return res.status(400).json({ ok: false, message: 'Choose what to restore.' });
  const want = new Set(hids);
  const entries = readHistory((x) => want.has(x.hid) && x.op === 'remove', hids.length);
  const by = ((signedInUser(req) || {}).email || 'admin') + ' (restored)';
  const byKey = new Map();
  entries.forEach((e) => { if (!byKey.has(e.key)) byKey.set(e.key, []); byKey.get(e.key).push(e); });
  const restored = [], already = [], keys = [];
  for (const [key, list] of byKey) {
    const before = store[key];
    const cur = parseOr(before || 'null', null);
    if (cur !== null && !Array.isArray(cur)) continue;
    const rows = Array.isArray(cur) ? cur.slice() : [];
    const have = new Set(rows.map((r) => r && String(r.id)));
    /* A line BOSS works out (a client's imported platform line carries its own key) may have been
       written again since under a new id: it is back already, and a second copy would count twice. */
    const haveKey = new Set(rows.map((r) => r && r.key && String(r.key)).filter(Boolean));
    list.forEach((e) => {
      if (have.has(String(e.id)) || (e.record && e.record.key && haveKey.has(String(e.record.key)))) { already.push({ key, id: e.id }); return; }
      if (e.record && e.record.key) haveKey.add(String(e.record.key));
      const rec = Object.assign({}, e.record); delete rec._mt;
      rows.push(rec); have.add(String(e.id)); restored.push({ key, id: e.id });
    });
    if (rows.length === (Array.isArray(cur) ? cur.length : 0)) continue;
    const next = stampRows(Array.isArray(cur) ? cur : [], rows);
    store[key] = JSON.stringify(next);
    writeHistory(key, before, next, by);
    keys.push(key);
  }
  if (keys.length) { writeToDisk(); publishChange(keys, ''); }
  res.json({ ok: true, restored, already, missing: hids.length - entries.length, keys });
});

// Removing a team member removes the account with them.
app.delete('/api/users/:memberId', checkApiKey, requireApiAdmin, (req, res) => {
  const user = findUserByMember.get(String(req.params.memberId || ''));
  res.set('Cache-Control', 'no-store');
  if (!user) return res.json({ ok: true, removed: false });
  const signedIn = signedInUser(req);
  if (signedIn && signedIn.id === user.id) {
    return res.status(409).json({ ok: false, message: 'That is the account you are signed in with.' });
  }
  deleteUserById.run(user.id);
  res.json({ ok: true, removed: true, email: user.email });
});

// ------------------------------------------------- the client's own pages --
// A lead filling in a BIS, a client signing off an allocation, somebody asking
// a question on their support link: none of them have an account here, and it
// would be absurd to ask them to sign in to answer their own adviser.
//
// So those pages are open — but only as far as their token reaches. The token
// names one record; this works out what that record is, hands the page a copy
// of just that much of the store, and accepts back only writes that stay
// inside it. The CRM's own key is never given out, and nothing here can read
// another client's anything.
function storeList(key) {
  const raw = store[key];
  if (raw === undefined) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
/* Setup › Automations can switch off the task the website raises; a missing
   or unset value keeps the default (on), so nothing changes until someone does. */
function automationTaskOn(id) {
  const settings = storeValue('settings', {}) || {};
  const rec = settings['automation.task.' + id];
  if (rec && rec.value === false) return false;
  return true;
}
function storeValue(key, fallback) {
  const raw = store[key];
  if (raw === undefined) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}
/* Everything a client's own link writes goes through here, so this is where
   their submissions join the stream. The origin says it came from a client
   link rather than from a CRM tab, which is exactly the case no open browser
   should ignore. */
/* ONLY THE ROWS A CLIENT'S FORM TOUCHED (14-12-2026). putList stamps and diffs the whole store, which on
   a full book is about a second for one CIF coming back — clients, docLinks and docSubmissions each read,
   compared row by row and written — with the server answering nobody meanwhile. olds: id → the row as it
   was before this change (null for a new row). Every other row is the stored row itself. */
function putRows(key, list, olds) {
  if (!olds || !olds.size) return putList(key, list);
  const before = store[key];
  const ids = new Set(Array.from(olds.keys(), String));
  const beforeList = Array.from(olds.values()).filter(Boolean);
  const next = stampRows(beforeList, list, ids);
  store[key] = JSON.stringify(next);
  writeHistory(key, before, next, 'server / client link', ids, beforeList);
  publishChange([key], 'client-link');
  if (key === 'businessEntries') { try { dbtExecutionSync(next); } catch (e) { console.error('DBT execution tasks', e.message); } }
}
const rowCopy = (r) => (r ? JSON.parse(JSON.stringify(r)) : null);
function putList(key, list) {
  const before = store[key];
  const next = stampRows(storeList(key), list);
  store[key] = JSON.stringify(next);
  writeHistory(key, before, next, 'server / client link');
  publishChange([key], 'client-link');
  if (key === 'businessEntries') { try { dbtExecutionSync(next); } catch (e) { console.error('DBT execution tasks', e.message); } }
}

/* ---------------------------------------------------------------------
   FIELD VALIDATION, on the side that cannot be bypassed.

   The page checks a mobile, an email and a PAN as they are typed, which
   is where it helps the person filling the form. This is the other half:
   what a client's own link posts back arrives from outside, over a token
   anyone holding the link has, so it is checked again here before it
   reaches a record.

   The patterns and the wording are the same settings the page reads, so
   a firm that relaxes a rule relaxes it in both places at once; the
   defaults below are only what applies before anybody has set one.
   --------------------------------------------------------------------- */
const VALIDATION_DEFAULTS = {
  mobile: { pattern: '^[0-9]{10}$', message: 'Please enter a valid 10-digit mobile number.' },
  email:  { pattern: '^[^@\\s]+@[^@\\s.]+(\\.[^@\\s.]+)+$', message: 'Please enter a valid email address.' },
  pan:    { pattern: '^[A-Z]{5}[0-9]{4}[A-Z]$', message: 'Please enter a valid PAN number in the format ABCDE1234F.', upper: true },
};
function validationSetting(kind, what) {
  const settings = storeValue('settings', {}) || {};
  const key = 'validation.' + kind + (what === 'pattern' ? 'Pattern' : 'Message');
  const row = settings[key];
  const v = row && row.value;
  return (typeof v === 'string' && v.trim()) ? v : VALIDATION_DEFAULTS[kind][what];
}
/* The same tidying the page does: a space, the country code or a leading
   0 around ten digits is still that mobile number. */
function tidyMobile(v) {
  const s = String(v).trim();
  if (!/^[+0-9 ()\-.]+$/.test(s)) return s;
  const d = s.replace(/[^0-9]/g, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d.length === 10 ? d : s;
}
/* { ok, value, message }. A blank passes — whether an answer is required
   is the form's question, not this one's. An unreadable pattern turns the
   check off rather than locking everybody out of their own forms. */
function checkValue(kind, raw) {
  const spec = VALIDATION_DEFAULTS[kind];
  if (!spec) return { ok: true, value: raw };
  let value = raw === null || raw === undefined ? '' : String(raw);
  if (spec.upper) value = value.toUpperCase();
  if (!value.trim()) return { ok: true, value };
  if (kind === 'mobile') value = tidyMobile(value);
  let re;
  try { re = new RegExp(validationSetting(kind, 'pattern')); } catch (e) { return { ok: true, value }; }
  return re.test(value) ? { ok: true, value }
                        : { ok: false, value, message: validationSetting(kind, 'message') };
}
/* Which rule a key is under, by what it is called — the same reading the
   page does, so neither side can decide a field is exempt. */
function validationKindOfKey(key) {
  const k = String(key || '').toLowerCase();
  if (/(^|[^a-z])pan([^a-z]|$)/.test(k) || k.endsWith('pan')) return 'pan';
  if (/mobile|phone/.test(k)) return 'mobile';
  if (/email/.test(k)) return 'email';
  return '';
}
/* Walk anything a client posted and report what breaks a rule. Values are
   corrected in place where correcting is right (a PAN in lower case is
   the same PAN); anything else is reported and nothing is stored. */
/* A list of nominees splits the holding between them (08-12-2026: a Share % of 1020 was accepted). Each
   share is 0 to 100, and together they come to exactly 100% once any is given. Mirrors formShareProblems
   in the page. */
function shareProblems(rows, path) {
  if (!/nominee/i.test(path) || !rows.some((r) => r && typeof r === 'object' && Object.keys(r).some((k) => /^share/i.test(k)))) return [];
  const out = [];
  let total = 0, any = false;
  rows.forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    const k = Object.keys(r).find((x) => /^share/i.test(x));
    const raw = k ? r[k] : undefined;
    if (raw === undefined || raw === null || String(raw).trim() === '') return;
    const n = Number(String(raw).replace(/[,%\s]/g, ''));
    if (!isFinite(n) || n < 0 || n > 100) { out.push({ field: path + '[' + i + '].' + k, message: 'Nominee ' + (i + 1) + ': a share is between 0 and 100%.' }); return; }
    total += n; any = true;
  });
  total = Math.round(total * 100) / 100;
  if (any && !out.length && total !== 100) out.push({ field: path, message: 'The nominees\' shares add up to ' + total + '% — they must add up to 100%.' });
  return out;
}
function validateSubmitted(value, path, out) {
  out = out || [];
  path = path || '';
  if (Array.isArray(value)) {
    shareProblems(value, path).forEach((w) => out.push(w));
    value.forEach((v, i) => validateSubmitted(v, path + '[' + i + ']', out));
    return out;
  }
  if (value && typeof value === 'object') {
    Object.keys(value).forEach((k) => {
      const kind = validationKindOfKey(k);
      const v = value[k];
      if (kind && (typeof v === 'string' || typeof v === 'number')) {
        const got = checkValue(kind, v);
        if (got.ok) { if (got.value !== v) value[k] = got.value; }
        else out.push({ field: path ? path + '.' + k : k, message: got.message });
        return;
      }
      validateSubmitted(v, path ? path + '.' + k : k, out);
    });
  }
  return out;
}

/* The blueprint input sheets. Mirrors APPROACH_FORMS in the page — kept here
   because what a client sends back on one of these must land on the record
   whatever the browser manages to do about it. */
const PLAN_FORM_TYPES = ['GAB', 'MULTIGOAL', 'INSPIRING', 'DURATION', 'INCOME', 'SINGLEGOAL'];

/* The record a plan belongs to, wherever it is now: the lead it was built for,
   or the client that lead became. */
function planOwnerFor(leadId) {
  if (!leadId) return null;
  const leads = storeList('leads');
  const lead = leads.find((l) => l && l.id === leadId);
  if (lead) return { record: lead, key: 'leads', list: leads };
  const clients = storeList('clients');
  const client = clients.find((c) => c && (c.id === leadId || c.convertedFromLeadId === leadId));
  return client ? { record: client, key: 'clients', list: clients } : null;
}

/* An ISEQ coming back is the other half of the same problem, and it is the
   half that bit. The input sheet has had this since Mod 14: the server writes
   what came back onto the record, so the answers never depend on the page's
   own patch getting through. The ISEQ had nothing of the kind — the page set
   the score on the lead and PUT the whole list, and a tab holding that lead
   from before the client answered could PUT it back without one. The
   submission survives, the score card survives, and the stage goes on reading
   "Awaiting the ISEQ score" with the answer sitting one table away.

   So the score is applied here too, on the server, from the row that arrived.
   A score already on the record is left alone: a later ISEQ replaces an
   earlier one only because it is the later submission, which is the row the
   page sends. */
/* A CIF coming back marks the client's CIF received, here (changes
   17-11-2026, item 5): the client's own page may not change their record,
   so it used to stay on "Waiting for the client's CIF" though the form was
   in. The staff page moves the stage on (cifHealStage in index.html). */
/* A CIF IS KNOWN BY ITS CATEGORY, NOT ITS NAME (12-12-2026). Reported: a client's CIF was submitted
   and the client still showed "Waiting for the client's CIF — On hold". This only knew a CIF by "CIF"
   in the form's type, so a CIF the firm built itself in Setup › Forms (type CUSTOM:<id>, category CIF)
   was never marked received here; and a CIF link sent while the client was still a lead names the lead,
   not the client. Both are recognised now. */
function isCifFormType(type) {
  const t = String(type || '');
  if (/CIF/i.test(t)) return true;
  if (!t.startsWith('CUSTOM:')) return false;
  const f = ((storeObj('config').customForms) || []).find((x) => x && 'CUSTOM:' + x.id === t);
  return !!(f && String(f.category || '') === 'CIF');
}
function applyCifSubmissionToOwner(link, sub) {
  if (!link || !sub) return false;
  if (!isCifFormType(link.type) && !isCifFormType(sub.type)) return false;
  /* the shared parse, and a copy of the one row changed (15-12-2026: not a parse of the whole list) */
  const list = storeRows('clients').slice();
  const at = (link.recordModule === 'CMS' && link.recordId)
    ? list.findIndex((c) => c && c.id === link.recordId)
    : list.findIndex((c) => c && !c.deletedAt && ((link.token && c.cifDocToken === link.token)
        || (link.leadId && c.convertedFromLeadId === link.leadId)));
  if (at < 0 || list[at].cifSubmittedAt) return false;
  const old = list[at];
  const rec = list[at] = Object.assign({}, old);
  rec.cifSubmittedAt = sub.submittedAt || new Date().toISOString();
  rec.cifReceivedDate = String(rec.cifSubmittedAt).slice(0, 10);
  rec.cifSubmissionId = sub.id || '';
  putRows('clients', list, new Map([[rec.id, old]]));
  return true;
}
function applyIseqSubmissionToOwner(link, sub) {
  if (!link || !sub) return false;
  if (!/^ISEQ/.test(String(sub.type || ''))) return false;
  if (sub.score === undefined || sub.score === null) return false;
  const owner = link.recordModule === 'CMS' && link.recordId
    ? (() => { const list = storeList('clients');
               const rec = list.find((c) => c && c.id === link.recordId);
               return rec ? { record: rec, key: 'clients', list } : null; })()
    : planOwnerFor(link.leadId || sub.leadId);
  if (!owner) return false;
  const rec = owner.record;
  const when = sub.submittedAt || new Date().toISOString();
  // Only a newer answer moves it, so re-posting an old row cannot walk the
  // profile backwards.
  if (rec.iseqAnsweredAt && String(rec.iseqAnsweredAt) > String(when)) return false;
  rec.iseqScore = sub.score;
  rec.iseqMaxScore = sub.maxScore;
  rec.iseqCategory = sub.category;
  rec.iseqFormType = sub.type;
  rec.iseqProfileDate = String(when).slice(0, 10);
  rec.iseqAnsweredAt = when;
  putList(owner.key, owner.list);
  return true;
}
/* AN FQ RESULT IS WRITTEN ONTO THE LEAD HERE, as the ISEQ is: the page used
   to be the only writer, and a stale save from any tab could then wipe it —
   the adviser saw "Sent — not back yet" over a result that had come in.
   Only a newer answer moves it, so nothing newer is ever walked back. */
function applyFqSubmissionToLead(link, sub) {
  if (!sub || !/^FQ/.test(String(sub.type || ''))) return false;
  if (sub.score === undefined || sub.score === null) return false;
  const leadId = (link && link.leadId) || sub.leadId;
  if (!leadId) return false;
  const list = storeList('leads');
  const lead = list.find((l) => l && l.id === leadId);
  if (!lead) return false;
  const when = sub.submittedAt || new Date().toISOString();
  if (lead.fqAnsweredAt && String(lead.fqAnsweredAt) >= String(when) && lead.fqScore !== undefined && lead.fqScore !== null) return false;
  lead.fqScore = sub.score;
  if (sub.maxScore !== undefined) lead.fqMaxScore = sub.maxScore;
  if (sub.category) lead.fqCategory = sub.category;
  lead.fqPercent = Number(sub.maxScore) > 0 ? Math.round(Number(sub.score) / Number(sub.maxScore) * 100) : (lead.fqPercent || 0);
  if (sub.sections) lead.fqSections = sub.sections;
  lead.fqFormType = sub.type;
  lead.fqTestDate = String(when).slice(0, 10);
  lead.fqAnsweredAt = when;
  if (link && link.token && !lead.fqDocToken) { lead.fqDocToken = link.token; lead.fqSentAt = lead.fqSentAt || link.createdAt || when; }
  putList('leads', list);
  return true;
}
/* Once, at start: an FQ result, or the "sent" mark of an FQ link, that a
   stale save took off a lead is put back from what is on file — the
   submission and the link themselves were never touched. Blanks and older
   answers only. */
function repairFqOnLeads() {
  try {
    const links = storeList('docLinks');
    let fixed = 0;
    storeList('docSubmissions').filter((s) => s && /^FQ/.test(String(s.type || '')) && s.score !== undefined && s.score !== null)
      .sort((a, b) => String(a.submittedAt || '').localeCompare(String(b.submittedAt || '')))
      .forEach((s) => { const link = links.find((l) => l && l.token === s.token); if (applyFqSubmissionToLead(link || { leadId: s.leadId }, s)) fixed++; });
    const list = storeList('leads');
    let sent = 0;
    links.filter((l) => l && l.leadId && /^FQ/.test(String(l.type || '')))
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
      .forEach((l) => {
        const lead = list.find((x) => x && x.id === l.leadId);
        if (!lead || lead.fqDocToken) return;
        lead.fqDocToken = l.token; lead.fqSentAt = l.createdAt || ''; sent++;
      });
    if (sent) putList('leads', list);
    if (fixed || sent) { writeToDisk(); console.log('FQ repair: ' + fixed + ' result(s) and ' + sent + ' sent mark(s) put back on leads'); }
  } catch (e) { console.error('FQ repair failed', e); }
}

/* An input sheet coming back IS the answer of record, so the server writes it
   onto the lead or client itself rather than trusting the page to. The page
   still does its own half — the stage it moves, the notification it raises —
   but the answers no longer depend on that patch getting through. Only blanks
   are filled, so an adviser's later correction is never overwritten. */
function applyPlanSubmissionToOwner(link, sub) {
  if (!link || !sub || PLAN_FORM_TYPES.indexOf(link.type) < 0) return false;
  const answers = sub.answers && typeof sub.answers === 'object' ? sub.answers : null;
  if (!answers) return false;
  const owner = planOwnerFor(link.leadId);
  if (!owner) return false;
  const rec = owner.record;
  const blank = (v) => v === undefined || v === null || v === ''
    || (Array.isArray(v) && !v.length);
  rec.formData = rec.formData && typeof rec.formData === 'object' ? rec.formData : {};
  const held = Object.assign({}, rec.formData[link.type]);
  let filled = 0;
  Object.keys(answers).forEach((k) => {
    if (blank(answers[k])) return;
    if (!blank(held[k])) return;
    held[k] = answers[k];
    filled++;
  });
  rec.formData[link.type] = held;
  rec.planFormReturnedAt = sub.submittedAt || new Date().toISOString();
  // …and the round the answers were for is told it has them, which is what the
  // Prepare Plan step actually waits on. A sheet can come back before any round
  // exists — the adviser sent it straight from the Plan tab — so one is opened
  // here rather than letting the answers arrive with nowhere to belong.
  const rounds = Array.isArray(rec.planRounds) ? rec.planRounds : [];
  let round = rounds.length ? rounds[rounds.length - 1] : null;
  if (!round || round.clientDecision) {
    round = { n: rounds.length + 1, type: link.type, createdAt: new Date().toISOString() };
    rounds.push(round);
    rec.planRounds = rounds;
  }
  if (!round.type) round.type = link.type;
  if (!round.inputSubmittedAt) {
    round.inputSubmittedAt = rec.planFormReturnedAt;
    round.inputSubmittedBy = sub.submittedBy || 'Client';
  }
  putList(owner.key, owner.list);
  return filled > 0 || !!round;
}

// What a token is allowed to see and touch. Returns null when it means nothing.
/* A CIF TAKING LONG TO SUBMIT AND COME BACK (15-12-2026). Every request from a client's link — opening the
   form, each file, the submit — parsed six whole stores here (the 6 MB client list among them) to find one
   link and its records. They are looked up in the shared parse of each store now (storeRows, read only),
   and what is handed on is a copy of each record found, as a fresh parse used to give. */
function publicScope(token) {
  if (!token || typeof token !== 'string') return null;
  const s = publicScopeShared(token);
  if (!s) return null;
  const r = s.records;
  return Object.assign({}, s, { link: rowCopy(s.link),
    records: Object.fromEntries(Object.keys(r).map((k) => [k, rowCopy(r[k])])), owner: rowCopy(s.owner) });
}
function publicScopeShared(token) {
  const links = storeRows('docLinks');
  const clients = storeRows('clients');
  const leads = storeRows('leads');
  const reviews = storeRows('reviews');
  const recs = storeRows('recommendations');
  const team = storeRows('team');

  const link = links.find((l) => l && l.token === token);
  /* A copy deleted in the Forms module no longer opens (19-11-2026). */
  if (link && link.deletedAt) return null;
  if (link) {
    const lead = link.leadId ? leads.find((l) => l.id === link.leadId) : null;
    // A lead that converted while its link was out with the client is no longer
    // in LMS. The link still names it, so the client it became is found here —
    // otherwise their page would load empty and every write from it be refused.
    const converted = !lead && link.leadId
      ? clients.find((c) => c && (c.id === link.leadId || c.convertedFromLeadId === link.leadId))
      : null;
    const client = link.recordModule === 'CMS' ? clients.find((c) => c.id === link.recordId)
      : converted
      || (lead && lead.convertedToClientId ? clients.find((c) => c.id === lead.convertedToClientId) : null);
    const review = reviews.find((r) => r && (r.ctFormToken === token || (link.recordModule === 'RMS' && r.id === link.recordId))) || null;
    const rec = link.allocationId ? recs.find((r) => r.id === link.allocationId) : null;
    const reviewClient = review ? clients.find((c) => c.id === review.clientId) : null;
    const owner = (lead && lead.assignedTo) || (client && client.rmName) || (review && review.assignTo) || '';
    return {
      kind: 'doc', token, link,
      ids: new Set([link.token, lead && lead.id, client && client.id, review && review.id, rec && rec.id,
                    reviewClient && reviewClient.id].filter(Boolean)),
      records: { lead, client: client || reviewClient, review, rec },
      owner: team.find((t) => t.id === owner) || null,
    };
  }
  const client = clients.find((c) => c && c.supportToken === token);
  if (client) {
    // Their own tickets are theirs to add to — writing back on one they raised
    // last week is the ordinary case, not an escape from the link.
    const mine = storeRows('queries').filter((q) => q && q.clientId === client.id).map((q) => q.id);
    return {
      kind: 'support', token, link: null,
      ids: new Set([client.id].concat(mine)),
      records: { client },
      owner: team.find((t) => t.id === client.rmName) || null,
    };
  }
  return null;
}
// The addresses a page may write to: the person it belongs to, their adviser,
// and the firm itself. Not the world.
function publicMailTargets(scope) {
  const out = [];
  const r = scope.records || {};
  [r.lead, r.client, r.review].forEach((rec) => { if (rec && rec.email) out.push(rec.email); });
  if (scope.owner && scope.owner.email) out.push(scope.owner.email);
  const conn = connections.email || {};
  const from = (conn.config || {}).fromEmail || (conn.config || {}).username || '';
  if (from) out.push(from);
  const company = (storeValue('config', {}) || {}).company || {};
  if (company.email) out.push(company.email);
  return out;
}
// The slice of the store a public page is given. Lists the page needs whole
// (its own form templates, the firm's branding) come whole; lists about people
// are cut down to the one record the token names.
// The 7 Events sheet keeps the planner's own half on the record: the goal
// planning, the asset mapping and the execution plan, with the notes they
// wrote on each. The client's page needs the input form and nothing else, so
// the rest never leaves the building.
const SEVEN_EVENTS_INTERNAL = ['gp', 'map', 'mapMeta', 'exec', 'eaa'];
function scrubForClient(record) {
  const se = record && record.formData && record.formData.SEVENEVENTS;
  if (!se || typeof se !== 'object') return record;
  const copy = Object.assign({}, record);
  copy.formData = Object.assign({}, record.formData);
  const kept = {};
  Object.keys(se).forEach((k) => { if (!SEVEN_EVENTS_INTERNAL.includes(k)) kept[k] = se[k]; });
  copy.formData.SEVENEVENTS = kept;
  return copy;
}

// A public page holds part of a record, so what comes back is merged, not
// substituted — and `formData` is merged a level deeper, because each form's
// answers live under their own key and a page that only saw one of them must
// not be able to wipe the others. The planner's half of a 7 Events sheet is
// never sent out, so it is put back from what is on file.
/* A CLIENT'S PAGE MOVES A STAGE ONLY FROM THE STAGE IT IS AT (05-12-2026). Reported: a client the team
   had skipped on to Family Mapping went back to Documents Verification when they submitted the CIF they had
   opened earlier — their page's copy still read Awaiting CIF, it moved that copy, and this route took its
   stage and its whole stage history as they came, over the client's. The staff route has held stages since
   19-11 (a stage moves only from the stage it is at now); this route never did. Now:
   - a stage change stands only when the page names the stage it saw (__was) and that is the stage on file;
     a finished journey (Converted to RMS) is never reopened from here;
   - a history list (blueprintHistory, …History, history) is added to, never replaced: entries on file stay,
     and the page's new entries are appended — none for a stage move that was held.
   The rest of what the page sent (the client's answers, dates) is kept. */
const PUBLIC_HISTORY_FIELD = /(^history$|History$)/;
function publicStageGuard(key, stored, set, was) {
  const f = STAGE_FIELD[key];
  let held = false;
  if (f && Object.prototype.hasOwnProperty.call(set, f) && set[f] !== stored[f]) {
    const fin = FINAL_STAGE[key];
    const known = was && typeof was === 'object' && Object.prototype.hasOwnProperty.call(was, f);
    const knew = known ? (was[f] === null ? undefined : was[f]) : '\u0000unknown';
    if ((fin && stored[f] === fin) || knew !== stored[f]) { delete set[f]; held = true; }
  }
  Object.keys(set).forEach((k) => {
    if (!PUBLIC_HISTORY_FIELD.test(k) || !Array.isArray(set[k])) return;
    const mine = Array.isArray(stored[k]) ? stored[k] : [];
    const seen = new Set(mine.map((x) => JSON.stringify(x)));
    const extra = held && k === 'blueprintHistory' ? [] : set[k].filter((x) => !seen.has(JSON.stringify(x)));
    set[k] = mine.concat(extra);
  });
  return held ? (stored.id + ' stayed at ' + stored[f]) : '';
}
function mergeFromClient(stored, incoming) {
  const out = Object.assign({}, stored, incoming, { id: stored.id });
  if (incoming && (incoming.formData || stored.formData)) {
    out.formData = Object.assign({}, stored.formData || {}, incoming.formData || {});
    const se = out.formData.SEVENEVENTS, old = (stored.formData || {}).SEVENEVENTS;
    if (se && typeof se === 'object' && old && typeof old === 'object') {
      const kept = Object.assign({}, se);
      SEVEN_EVENTS_INTERNAL.forEach((k) => { if (old[k] !== undefined) kept[k] = old[k]; });
      out.formData.SEVENEVENTS = kept;
    }
  }
  return out;
}

function publicBundle(scope) {
  const only = (key, keep) => storeRows(key).filter(keep);      // the shared parse: only read and sent (15-12-2026)
  const r = scope.records || {};
  const ids = scope.ids;
  const mine = (x) => x && ids.has(x.id);
  const bundle = {
    docLinks: scope.link ? [scope.link] : [],
    docSubmissions: only('docSubmissions', (x) => x && x.token === scope.token),
    leads: [r.lead].filter(Boolean).map(scrubForClient),
    clients: [r.client].filter(Boolean).map(scrubForClient),
    reviews: [r.review].filter(Boolean),
    recommendations: [r.rec].filter(Boolean),
    // The adviser's name and address appear on what the client is sent; nothing
    // else about the team goes out.
    team: (scope.owner ? [scope.owner] : []).map((t) => ({ id: t.id, name: t.name, email: t.email, role: t.role })),
    config: storeValue('config', null),
    settings: storeValue('settings', {}),
    schemes: storeList('schemes'),
    amcs: storeList('amcs'),
    // The service tasks that belong to this record. A form coming back closes
    // the task that was chasing it, so the page has to see them — but only
    // their bones: what a colleague wrote on one is not the client's business.
    tasks: only('tasks', (x) => x && !x.deletedAt && (ids.has(x.leadId) || ids.has(x.clientId)))
      .map((t) => ({ id: t.id, taskType: t.taskType, leadId: t.leadId, clientId: t.clientId,
                     overallStatus: t.overallStatus, dueDate: t.dueDate })),
    transactions: [],
    // The business entry this lead's plan has already raised, so approving a
    // plan updates that row instead of writing a second one.
    businessEntries: only('businessEntries', (x) => x && !x.deletedAt && ids.has(x.leadId)),
    communications: [], auditLog: [], notifications: [],
    queries: [], queryReplies: [],
  };
  if (scope.kind === 'support' && r.client) {
    bundle.queries = only('queries', (x) => x && x.clientId === r.client.id && !x.deletedAt);
    const qids = new Set(bundle.queries.map((q) => q.id));
    // Internal notes are the team's, and stay the team's.
    bundle.queryReplies = only('queryReplies', (x) => x && qids.has(x.queryId) && !x.internal && !x.deletedAt);
  }
  void mine;
  return bundle;
}
// Rows a public page may add to, and records it may change. Anything else is
// refused by name rather than ignored, so a mistake here is loud.
const PUBLIC_APPEND_KEYS = ['docSubmissions', 'tasks', 'communications', 'auditLog', 'notifications',
  'queries', 'queryReplies', 'leads', 'transactions',
  // A client approving their plan raises the business entry from it.
  'businessEntries',
  /* …and the allocation the plan decided, which the Asset Allocation module
     is supposed to hold for every plan. It was being refused here and the
     refusal was swallowed by the page, so a plan approved on the client's
     own link left no allocation row behind — only one approved inside the
     CRM did. The row names the lead it belongs to, so it comes back into
     this link's reach for the updates that follow. */
  'recommendations'];
const PUBLIC_UPDATE_KEYS = ['docLinks', 'leads', 'clients', 'reviews', 'recommendations', 'queries',
  'tasks', 'transactions', 'businessEntries'];
// A row is this token's business if it IS one of its records, or if it hangs
// off one — the task chasing this form, the transaction from this allocation.
function rowInScope(row, scope) {
  if (!row) return false;
  if (scope.ids.has(row.id)) return true;
  return ['leadId', 'clientId', 'recordId', 'reviewId', 'allocationId', 'queryId', 'refId']
    .some((k) => row[k] && scope.ids.has(row[k]));
}

// Serving the page IS the client opening the form, so that is where it is
// recorded — a link has no id of its own for the page to patch back, and this
// is the one place that always knows the form was actually looked at.
function noteLinkOpened(scope) {
  const link = scope && scope.link;
  if (!link || link.openedAt) return;
  const links = storeList('docLinks');
  const row = links.find((l) => l && l.token === link.token);
  if (!row || row.openedAt) return;
  row.openedAt = new Date().toISOString();
  row.history = (row.history || []).concat([{ at: row.openedAt, what: 'Opened by the client' }]);
  putList('docLinks', links);
  writeToDisk();
}

app.get('/api/public/bundle', (req, res) => {
  const scope = publicScope(String(req.query.token || ''));
  res.set('Cache-Control', 'no-store');
  if (!scope) return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  noteLinkOpened(scope);
  // Whether a mail this page sends can actually go. The page cannot read the
  // connector itself — it only needs to know whether to promise anything.
  const conn = connections.email || {};
  const mail = {
    // The firm's own address is on the certificate this page may issue, so the
    // page is told it. It is the address mail already arrives from.
    from: ((conn.config || {}).fromEmail || (conn.config || {}).username || ''),
    ready: !!(conn.enabled && conn.status === 'Connected' && ((conn.config || {}).fromEmail || (conn.config || {}).username)),
    message: !conn.config || !(conn.config || {}).host ? 'No email connector is set up yet.'
      : !conn.enabled ? 'The email connector is switched off.'
      : conn.status !== 'Connected' ? 'The email connector has not passed a connection test.' : '',
  };
  res.json({ ok: true, kind: scope.kind, store: publicBundle(scope), mail });
});

// What the page did: rows added, and records changed. Every id is checked
// against the token's own scope before anything is written.
/* Who owns the record a client link belongs to, and a line in their bell
   when the client sends something back. Written here, on the server, so one
   submission makes one notification however many CRM tabs happen to be
   open — and so it exists at all when none is. */
function ownerOfLinkRecord(link) {
  if (!link) return null;
  if (link.leadId) {
    const lead = storeRowById('leads', link.leadId);
    return lead ? { userId: lead.assignedTo, name: ((lead.firstName || '') + ' ' + (lead.lastName || '')).trim(), view: 'lms', arg: lead.id } : null;
  }
  if (link.recordModule === 'CMS' && link.recordId) {
    const c = storeRowById('clients', link.recordId);
    return c ? { userId: c.rmName, name: c.cmsName || '', view: 'cms', arg: c.id } : null;
  }
  if (link.recordModule === 'RMS' && link.recordId) {
    const r = storeRowById('reviews', link.recordId);
    const c = r ? storeRowById('clients', r.clientId) : null;
    return r ? { userId: (c && c.rmName) || r.assignedTo, name: (c && c.cmsName) || '', view: 'rms', arg: r.id } : null;
  }
  return null;
}
function notifyOwnerOfSubmission(link, row) {
  const owner = ownerOfLinkRecord(link);
  if (!owner || !owner.userId) return;
  // The link carries the form's own name; a link minted before it did falls
  // back to its type, tidied rather than printed raw.
  const what = (link.formName || String(link.type || 'form').replace(/_/g, ' ')).toString()
    .replace(/Goal Based Planning/g, 'Goal Based Investment'); // renamed; older links carry the old name
  /* added to the end of the store like the reminders' (notifyInApp), not by reading and rewriting all of it
     with every row compared — that was half of a CIF submit's time (15-12-2026) */
  notifyInApp(owner.userId, {
    id: 'NTF-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
    at: new Date().toISOString(), userId: owner.userId,
    title: what + ' submitted' + (owner.name ? ' by ' + owner.name : ''),
    body: 'It came back at ' + new Date().toLocaleString('en-IN') + ' and is on the record now.',
    view: owner.view, arg: owner.arg, kind: 'submission', by: 'Client', _mt: nextMt(),
  });
}
app.post('/api/public/patch', (req, res) => {
  const scope = publicScope(String(req.query.token || ''));
  res.set('Cache-Control', 'no-store');
  if (!scope) return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  const body = req.body || {};
  const appends = body.appends || {}, updates = body.updates || {};
  const refused = [];

  /* What a client's own link posts arrives from outside. The page checks
     a mobile, an email and a PAN as they are typed; this is the check
     that cannot be skipped by posting straight at the endpoint. Nothing
     is stored unless it passes, so a refused submission leaves the record
     exactly as it was.

     Only what the client is actually entering is checked — the rows they
     are adding, which is where their answers arrive. An update carries a
     whole record forward, including fields filled in long before these
     rules existed; refusing those would mean a lead with one bad PAN on
     file could never be written to again, which is not a validation rule
     but a lockout. Those fields reach the record through the answers
     above, and the answers are checked. */
  const wrong = validateSubmitted(appends);
  if (wrong.length) {
    return res.status(400).json({ ok: false, invalid: wrong,
      message: wrong.length === 1 ? wrong[0].message
        : 'Some of what was sent is not valid: ' + wrong.map((w) => w.message).join(' ') });
  }

  /* A CONSENT IS ANSWERED ONLY ON THE PLAN'S CURRENT LINK, WHILE IT IS WITH THE CLIENT (07-12-2026).
     The adviser may take a plan back from the client to change it, and send the changed plan on a fresh
     link; that loop runs until the client approves. A page still open on the old link must not approve
     (or query) a plan that is being changed underneath it, or one that has gone out again on a newer
     link — so an answer (an ALLOC submission, or the plan's status moving) is taken only when the plan
     on file is "Sent to Client" and its link (clientLinkToken) is this one. Nothing is written otherwise. */
  const recsNow = storeList('recommendations');
  const stale = (rec) => rec && (rec.status !== 'Sent to Client' || (rec.clientLinkToken && rec.clientLinkToken !== scope.token));
  const revising = [];
  (Array.isArray(appends.docSubmissions) ? appends.docSubmissions : []).forEach((row) => {
    if (!row || row.type !== 'ALLOC' || !row.allocationId) return;
    const rec = recsNow.find((x) => x && x.id === row.allocationId);
    if (stale(rec)) revising.push(rec.id);
  });
  Object.entries((updates && updates.recommendations) || {}).forEach(([id, row]) => {
    const rec = recsNow.find((x) => x && x.id === id);
    if (!rec || !row) return;
    const set = row.__set && typeof row.__set === 'object' ? row.__set : row;
    if (Object.prototype.hasOwnProperty.call(set, 'status') && set.status !== rec.status && stale(rec)) revising.push(rec.id);
  });
  if (revising.length) {
    return res.status(409).json({ ok: false, revising: Array.from(new Set(revising)),
      message: 'Your relationship manager is revising this plan, so it cannot be answered here any more. You will receive the updated plan on a new link.' });
  }

  for (const [key, rows] of Object.entries(appends)) {
    if (!PUBLIC_APPEND_KEYS.includes(key)) { refused.push('add to ' + key); continue; }
    if (!Array.isArray(rows) || !rows.length) continue;
    const list = storeRows(key).slice();         // shared rows: only added to here (15-12-2026)
    const have = new Set(list.map((x) => x && x.id));
    const added = new Map();
    rows.forEach((row) => {
      if (!row || typeof row !== 'object' || !row.id || have.has(row.id)) return;
      list.push(row);
      have.add(row.id);
      added.set(row.id, null);
      // A row this page just created belongs to it, so it may amend it again.
      scope.ids.add(row.id);
    });
    if (added.size) putRows(key, list, added);
    // A form coming back is the link's own history — recorded here because the
    // page cannot patch a link row (it has a token, not an id).
    if (key === 'docSubmissions') {
      /* the shared rows, each link changed here replaced by a copy first (15-12-2026) */
      const links = storeRows('docLinks').slice();
      const ownLinks = new Set();
      let touched = false;
      const linkOlds = new Map();
      rows.forEach((row) => {
        if (!row || !row.token) return;
        const li = links.findIndex((l) => l && l.token === row.token);
        if (li < 0) return;
        if (!ownLinks.has(links[li])) { links[li] = rowCopy(links[li]); ownLinks.add(links[li]); }
        const link = links[li];
        if (link.id && !linkOlds.has(link.id)) linkOlds.set(link.id, rowCopy(link));
        const again = !!link.submittedAt;
        // An FQ link goes out before the client has said which age bracket
        // they are in, so what came back names the assessment they actually
        // answered. The link becomes that one — otherwise its own module
        // would file it under the bracket it happened to boot on.
        if (link.fqPick && row.type && row.type !== link.type) link.type = row.type;
        link.status = 'Submitted';
        link.submittedAt = row.submittedAt || new Date().toISOString();
        link.submittedBy = row.submittedBy || 'Client';
        link.history = (link.history || []).concat([{ at: link.submittedAt,
          what: again ? 'Re-submitted' : 'Submitted', note: row.submittedVia || '' }]);
        touched = true;
      });
      if (touched) { if (linkOlds.size && Array.from(linkOlds.keys()).every(Boolean)) putRows('docLinks', links, linkOlds); else putList('docLinks', links); }
      // …and whoever owns that record is told, so a submission that lands
      // while nobody is looking at the right screen is still waiting for
      // them when they come back to it. (Before the record is marked below, 15-12-2026: the owner is the
      // same either way, and it is then found in the client list as already parsed, not parsed again.)
      rows.forEach((row) => {
        if (!row || !row.token) return;
        const link = links.find((l) => l && l.token === row.token);
        if (link) notifyOwnerOfSubmission(link, row);
      });
      // An input sheet is the one submission that has to change the record it
      // came from, so it is applied here rather than left to the page.
      rows.forEach((row) => {
        if (!row || !row.token) return;
        const link = links.find((l) => l && l.token === row.token);
        if (link) applyPlanSubmissionToOwner(link, row);
        // …and an ISEQ, whichever link it came back on. A submission whose
        // link has gone still names its lead, so it is applied from the row.
        if (link) applyIseqSubmissionToOwner(link, row);
        if (link) applyCifSubmissionToOwner(link, row);
        else if (row.leadId) applyIseqSubmissionToOwner({ leadId: row.leadId }, row);
        applyFqSubmissionToLead(link || { leadId: row.leadId }, row);
      });
    }
  }
  for (const [key, byId] of Object.entries(updates)) {
    if (!PUBLIC_UPDATE_KEYS.includes(key)) { refused.push('change ' + key); continue; }
    const list = storeRows(key).slice();         // shared rows: each one changed is replaced by a merged copy below
    let touched = false;
    const olds = new Map();
    for (const [id, row] of Object.entries(byId || {})) {
      const idx = list.findIndex((x) => x && x.id === id);
      if (idx < 0) { refused.push(key + '/' + id); continue; }
      if (!scope.ids.has(id) && !rowInScope(list[idx], scope)) { refused.push(key + '/' + id); continue; }
      if (!olds.has(id)) olds.set(id, rowCopy(list[idx]));
      // Merge rather than replace: the page only ever held part of the store,
      // and must not be able to blank a field it never saw. A page sends only
      // the fields it changed (__set / __unset); an older page sent its whole
      // copy, which is still merged as it always was.
      if (row && row.__set && typeof row.__set === 'object') {
        const set = Object.assign({}, row.__set); delete set.id; delete set._mt;
        const heldWhy = publicStageGuard(key, list[idx], set, row.__was);
        if (heldWhy) console.log('[public] stage held — ' + key + ' ' + heldWhy + ' (the page had an older copy)');
        const next = mergeFromClient(list[idx], set);
        (Array.isArray(row.__unset) ? row.__unset : []).forEach((f) => { if (f !== 'id' && f !== '_mt' && f !== 'formData') delete next[f]; });
        list[idx] = next;
      } else {
        /* an older page sends its whole copy: the same hold — it names no stage it saw, so it moves none */
        const whole = Object.assign({}, row); delete whole.__was;
        publicStageGuard(key, list[idx], whole, null);
        list[idx] = mergeFromClient(list[idx], whole);
      }
      touched = true;
    }
    if (touched) putRows(key, list, olds);
  }
  writeToDisk();
  if (refused.length) return res.status(403).json({ ok: false, message: 'Outside this link: ' + refused.join(', ') });
  res.json({ ok: true });
});

/* =====================================================================
   THE APPROVAL TRAIL

   Every approval in the CRM — the reporting manager signing a plan off,
   and the client saying yes to it — is written here rather than only onto
   the record it decided. The browser cannot be trusted with the address it
   came from, so the address, the time and (for a signed-in approver) the
   account are stamped by the server; everything else is what the approver
   actually said.

   Two ways in, because there are two kinds of approver: one for somebody
   signed into the CRM, one for the client on their own document link. Both
   append to the same list, so the trail reads as one.
   ===================================================================== */
function callerIp(req) {
  const raw = (req.ip || (req.connection && req.connection.remoteAddress) || '').toString();
  // ::ffff:203.0.113.9 is an IPv4 address wearing an IPv6 coat. Written plainly.
  return raw.replace(/^::ffff:/, '') || 'unknown';
}
function recordApproval(req, fields) {
  const list = storeList('approvals');
  const row = Object.assign({}, fields, {
    id: fields.id || ('APR-' + Math.random().toString(36).slice(2, 10).toUpperCase()),
    at: new Date().toISOString(),
    ip: callerIp(req),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  });
  list.push(row);
  putList('approvals', list);
  writeToDisk();
  return row;
}
// An approval given by somebody signed into the CRM: a reporting manager, an
// admin. The account is taken from the session, not from the body.
app.post('/api/approvals', checkApiKey, (req, res) => {
  const b = req.body || {};
  const user = signedInUser(req);
  res.set('Cache-Control', 'no-store');
  if (!b.decision) return res.status(400).json({ ok: false, message: 'decision is required' });
  const row = recordApproval(req, {
    module: String(b.module || 'LMS'),
    recordId: String(b.recordId || ''),
    leadId: b.leadId || null,
    clientId: b.clientId || null,
    subject: String(b.subject || ''),
    kind: String(b.kind || 'Plan'),
    planRound: b.planRound === undefined ? null : b.planRound,
    planType: String(b.planType || ''),
    planVersionLabel: String(b.planVersionLabel || ''),
    ref: String(b.ref || ''),
    approverType: 'Internal',
    approverName: String(b.approverName || (user && user.email) || ''),
    approverId: String(b.approverId || ''),
    account: (user && user.email) || '',
    decision: String(b.decision),
    remarks: String(b.remarks || ''),
    via: 'CRM',
  });
  res.json({ ok: true, approval: row });
});
// An approval given by the person the document was sent to. The link is the
// authority: whatever it is scoped to is what the approval may name.
/* CIF DOCUMENTS UPLOADED FROM THE CLIENT'S OWN LINK (05-12-2026). The CIF's document checklist
   (PAN card, Aadhaar, cancelled cheque…) used to be tick-boxes only; each line now takes the file
   itself, optionally. The page holds no API key, so the file comes here: the token must open a
   client page (a CIF/doc link), only an image or a PDF of up to 10 MB is taken, and a link may store
   at most CIF_FILE_MAX_PER_LINK files. The file is a key of its own (cifFile.<id>, like a ticket's
   queryFile.<id>); the form's answers carry only its id, name and size, under
   "<checklist key>_files", and staff open it from the record. */
const CIF_FILE_MAX_BYTES = 10 * 1024 * 1024;
const CIF_FILE_MAX_PER_LINK = 60;
const CIF_FILE_TYPES = /^(image\/(png|jpe?g|webp|gif|heic|heif)|application\/pdf)$/i;
function cifFileCheck(body) {
  const name = String((body && body.name) || '').replace(/[\\/\u0000-\u001f]/g, '').slice(0, 160);
  const type = String((body && body.type) || '').toLowerCase();
  const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String((body && body.dataUrl) || ''));
  if (!name) return { error: 'The file has no name.' };
  if (!m || !CIF_FILE_TYPES.test(m[1]) || (type && !CIF_FILE_TYPES.test(type))) return { error: 'Only a photo (JPG, PNG) or a PDF can be uploaded.' };
  const bytes = Math.floor(m[2].replace(/\s/g, '').length * 3 / 4);
  if (bytes > CIF_FILE_MAX_BYTES) return { error: 'That file is larger than 10 MB. Please upload a smaller copy.' };
  return { name, type: m[1].toLowerCase(), size: bytes, dataUrl: 'data:' + m[1] + ';base64,' + m[2].replace(/\s/g, '') };
}
app.post('/api/public/file', (req, res) => {
  const scope = publicScope(String(req.query.token || ''));
  res.set('Cache-Control', 'no-store');
  if (!scope || scope.kind !== 'doc') return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  const f = cifFileCheck(req.body || {});
  if (f.error) return res.status(400).json({ ok: false, message: f.error });
  // The token is written first in each file's JSON, so a link's files are counted without parsing them.
  const head = '{"token":' + JSON.stringify(scope.token) + ',';
  const mine = Object.keys(store).filter((k) => k.startsWith('cifFile.') && String(store[k]).startsWith(head)).length;
  if (mine >= CIF_FILE_MAX_PER_LINK) return res.status(429).json({ ok: false, message: 'This link has had as many files as it can take. Please send the rest to your adviser.' });
  /* 08-12-2026: the file goes to the firm's OneDrive, in the client's own folder (client-docs-server.js);
     BOSS keeps only its note. */
  clientDocs.publicUpload(scope, req.body || {}).then((r) => res.status(r.status).json(r.json),
    (e) => res.status(500).json({ ok: false, message: 'The file could not be stored just now. Please try again.' }));
});

app.post('/api/public/approval', (req, res) => {
  const token = String(req.query.token || '');
  const scope = publicScope(token);
  res.set('Cache-Control', 'no-store');
  if (!scope) return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  const b = req.body || {};
  if (!b.decision) return res.status(400).json({ ok: false, message: 'decision is required' });
  const links = storeList('docLinks');
  const link = links.find((l) => l && l.token === token) || {};
  const row = recordApproval(req, {
    module: link.recordModule || 'LMS',
    recordId: link.leadId || link.recordId || '',
    leadId: link.leadId || null,
    clientId: link.recordModule === 'CMS' ? link.recordId : null,
    subject: String(b.subject || ''),
    kind: String(b.kind || 'Plan'),
    planRound: link.planRound === undefined ? (b.planRound === undefined ? null : b.planRound) : link.planRound,
    planType: String(b.planType || link.type || ''),
    planVersionLabel: String(b.planVersionLabel || ''),
    // What exactly was approved, when a record can hold more than one thing
    // that gets approved: an asset allocation carries its own reference.
    ref: String(b.ref || link.allocationId || ''),
    approverType: 'External',
    approverName: String(b.approverName || ''),
    approverId: '',
    account: '',
    decision: String(b.decision),
    remarks: String(b.remarks || ''),
    via: 'Client link',
    token,
  });
  res.json({ ok: true, approval: row });
});

// The mails a client's own page sends: their score card, their copy of a form,
// the note that tells their adviser they have answered.
app.post('/api/public/mail', (req, res) => {
  const scope = publicScope(String(req.query.token || ''));
  res.set('Cache-Control', 'no-store');
  if (!scope) return res.status(404).json({ ok: false, message: 'This link is not valid any more.' });
  sendMailRequest(req.body || {}, res, publicMailTargets(scope));
});

/* =====================================================================
   WEBSITE FQ LEADS — the public "Know Your FQ Score" test on the
   Finowise website.

   The website posts twice for one test, both with the test's attemptId:
     step "details"  when the client gives name + mobile to see the result:
                     the lead is stored at once, "no call time chosen yet";
     step "call"     when they fill "When suits you?" (Select Preferred Time
                     with 1-3 times, or Any Time): the same lead (found by the
                     attemptId) gets the call request, the RM's task and a
                     notification. If the details post never arrived, this
                     one creates the lead.
   A post with no step (older cached pages) is a "call" post. Same mobile and
   same name: the client's existing lead is updated with the new test. Same
   mobile, different name: a new lead that names the earlier one(s). A repeat
   post of the same step (the website retries on a network error) adds nothing.

   Where it lands:
     branch  the client's city, matched (ignoring case) against the
             branches in Settings › Branches, or against an explicit
             city → branch table in config.websiteLeadCityBranches
             ({"Navi Mumbai":"Mumbai", ...}). A city that matches neither
             goes to config.websiteLeadDefaultBranch, or no branch.
     RM      an active team member in that branch whose role or
             designation reads as a Relationship Manager; of those, the
             one holding the fewest open leads. No RM in the branch → the
             lead is left unassigned and shows in the branch's
             "unowned leads" count.

   The browser posting here is a stranger, so: the origin is checked
   against WEBSITE_LEAD_ORIGINS (comma-separated; unset = any origin),
   every field is trimmed and bounded, and one address may post only a
   handful of times a minute.
   ===================================================================== */
const WEBSITE_LEAD_ORIGINS = String(process.env.WEBSITE_LEAD_ORIGINS || '')
  .split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
const websiteLeadHits = new Map();
function websiteLeadCors(req, res) {
  const origin = String(req.headers.origin || '').replace(/\/+$/, '');
  const allowed = !WEBSITE_LEAD_ORIGINS.length || (origin && WEBSITE_LEAD_ORIGINS.includes(origin));
  if (origin && allowed) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.set('Access-Control-Max-Age', '600');
  }
  return allowed;
}
function websiteLeadThrottled(req) {
  const ip = callerIp(req), now = Date.now();
  // A call from this machine itself is not a stranger: nginx hands every
  // visitor's own address on (trust proxy), so only the server, its health
  // checks and the test suites ever arrive as loopback.
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return false;
  const hits = (websiteLeadHits.get(ip) || []).filter((t) => now - t < 60 * 1000);
  hits.push(now);
  websiteLeadHits.set(ip, hits);
  if (websiteLeadHits.size > 5000) websiteLeadHits.clear();
  return hits.length > 6;
}
function wlText(v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 120); }
function websiteLeadBranch(city) {
  const cfg = storeValue('config', {}) || {};
  const c = wlText(city).toLowerCase();
  const branches = Array.isArray(cfg.branches) ? cfg.branches : [];
  if (c) {
    const map = cfg.websiteLeadCityBranches && typeof cfg.websiteLeadCityBranches === 'object' ? cfg.websiteLeadCityBranches : {};
    const mapped = Object.keys(map).find((k) => k.trim().toLowerCase() === c);
    if (mapped && map[mapped]) return String(map[mapped]);
    const same = branches.find((b) => String(b).trim().toLowerCase() === c);
    if (same) return same;
  }
  return cfg.websiteLeadDefaultBranch ? String(cfg.websiteLeadDefaultBranch) : '';
}
const WEBSITE_RM_RE = /relationship|\brm\b|wealth manager|advis[eo]r/i;
function websiteLeadRm(branch, leads) {
  if (!branch) return '';
  const b = branch.toLowerCase();
  const rms = storeList('team').filter((t) => t && t.id && !t.deletedAt
    && !/inactive|left|disabled|deactivated/i.test(String(t.status || 'Active'))
    && String(t.branch || '').trim().toLowerCase() === b
    && WEBSITE_RM_RE.test(String(t.role || '') + ' ' + String(t.designation || '')));
  if (!rms.length) return '';
  const open = (id) => leads.filter((l) => l && l.assignedTo === id && !l.deletedAt && !l.convertedToClientId).length;
  rms.sort((x, y) => open(x.id) - open(y.id) || String(x.id).localeCompare(String(y.id)));
  return rms[0].id;
}
function websiteLeadId() {
  return 'LMS-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4);
}

app.options('/api/public/website-lead', (req, res) => {
  if (!websiteLeadCors(req, res)) return res.status(403).end();
  res.status(204).end();
});
app.post('/api/public/website-lead', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!websiteLeadCors(req, res)) return res.status(403).json({ ok: false, message: 'This website is not allowed to send leads.' });
  if (websiteLeadThrottled(req)) return res.status(429).json({ ok: false, message: 'Too many requests. Please try again in a minute.' });
  const b = req.body || {};
  const step = String(b.step || '') === 'details' ? 'details' : 'call';
  if (step === 'call' && b.consent !== true) return res.status(400).json({ ok: false, message: 'Consent to connect is required.' });

  const name = wlText(b.name, 80);
  const digits = String(b.mobile || '').replace(/\D/g, '');
  const mobile = digits.slice(-10);
  const email = wlText(b.email, 120);
  const city = wlText(b.city, 60);
  const referralName = wlText(b.referralName, 80);
  const occupation = wlText(b.occupation, 60);
  const wrong = [];
  if (name.length < 2) wrong.push('Please enter your full name.');
  if (!/^[6-9]\d{9}$/.test(mobile)) wrong.push('Please enter a valid 10-digit mobile number.');
  if (email && !ADDRESS_RE.test(email)) wrong.push('Please enter a valid email.');
  if (!city) wrong.push('Please enter your city.');

  const fq = b.fq && typeof b.fq === 'object' ? b.fq : {};
  const score = Number(fq.score);
  if (!Number.isFinite(score) || score < 0 || score > 100) wrong.push('The FQ score is missing.');
  const answers = (Array.isArray(fq.answers) ? fq.answers : []).slice(0, 50).map((a, i) => ({
    no: i + 1,
    pillar: wlText(a && a.pillar, 40),
    question: wlText(a && a.question, 300),
    answer: wlText(a && a.answer, 300),
    option: wlText(a && a.option, 2),
    points: Number.isFinite(Number(a && a.points)) ? Number(a.points) : null,
  }));
  if (!answers.length) wrong.push('The FQ answers are missing.');
  /* Up to three times the client would like to be called, as the LMS's own
     FQ page takes them: "YYYY-MM-DDTHH:MM" in India time. None is fine —
     they would rather the RM offered one. */
  const rawSlots = Array.isArray(b.slots) ? b.slots : [];
  const slots = [];
  rawSlots.slice(0, 10).forEach((v) => {
    const t = String(v || '').trim();
    if (t && !slots.includes(t)) slots.push(t);
  });
  /* The client chooses "Select Preferred Time" (1-3 times) or "Any Time".
     The choice is kept on the lead as said, never left blank, and no time is
     made up for an Any Time request. (Older pages send no choice: times
     given = Preferred Time, none = Any Time.) */
  const prefRaw = String(b.timePreference || '').toLowerCase();
  const timePreference = step === 'details' ? 'Not chosen yet'
    : prefRaw === 'any' ? 'Any Time' : prefRaw === 'preferred' ? 'Preferred Time' : (slots.length ? 'Preferred Time' : 'Any Time');
  if (timePreference !== 'Preferred Time') slots.length = 0;
  else if (!slots.length) wrong.push('Please give at least one preferred time, or choose Any Time.');
  const note = wlText(b.note, 500);
  if (slots.length > 3) wrong.push('Please give at most 3 times.');
  if (slots.some((t) => !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t) || isNaN(new Date(t + ':00+05:30'))))
    wrong.push('One of the times is not a complete date and time.');
  else if (slots.some((t) => new Date(t + ':00+05:30').getTime() <= Date.now()))
    wrong.push('One of the times has already passed. Please pick times still to come.');
  if (wrong.length) return res.status(400).json({ ok: false, message: wrong.join(' ') });
  const slotText = (t) => new Date(t + ':00+05:30').toLocaleString('en-IN', { timeZone: 'Asia/Kolkata',
    weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const timesLine = timePreference === 'Preferred Time' ? 'Preferred time' + (slots.length > 1 ? 's' : '') + ': ' + slots.map(slotText).join(' · ')
    : timePreference === 'Any Time' ? 'Call time: Any Time — call them whenever it suits.'
    : 'No call time chosen yet.';

  // The website asks the BOSS assessment itself (one bank per age group), so
  // the result is stored in the same fields an FQ link fills: points of the
  // maximum, the percentage the client was shown, the category and the
  // index-wise breakdown.
  const FQ_STAGE_KEYS = ['FQ_YOUNG', 'FQ_YOUNGMARRIED', 'FQ_MARRIEDCHILD', 'FQ_GOLDEN'];
  const stageKey = FQ_STAGE_KEYS.includes(String(fq.stage || '')) ? String(fq.stage) : '';
  const points = Number(fq.points), maxPoints = Number(fq.max);
  const hasPoints = Number.isFinite(points) && Number.isFinite(maxPoints) && maxPoints > 0 && points >= 0 && points <= maxPoints;
  const sections = (Array.isArray(fq.sections) ? fq.sections : []).slice(0, 10)
    .map((x) => ({ name: wlText(x && x.name, 40), score: Number(x && x.score), max: Number(x && x.max) }))
    .filter((x) => x.name && Number.isFinite(x.score) && Number.isFinite(x.max) && x.max > 0);
  const pillars = {};
  Object.entries(fq.pillars && typeof fq.pillars === 'object' ? fq.pillars : {}).slice(0, 10)
    .forEach(([k, v]) => { if (Number.isFinite(Number(v))) pillars[wlText(k, 40)] = Number(v); });
  const now = new Date().toISOString();
  const completed = new Date(fq.completedAt);
  const fqTest = {
    score, band: wlText(fq.band, 40), pillars, answers,
    stage: stageKey, stageLabel: wlText(fq.stageLabel, 40),
    points: hasPoints ? points : null, maxPoints: hasPoints ? maxPoints : null, sections,
    completedAt: isNaN(completed) ? now : completed.toISOString(),
    receivedAt: now, consentToConnect: step === 'call', consentAt: step === 'call' ? now : null,
    referralName, occupation, city, timePreference,
    callSlots: step === 'call' ? slots.slice() : [], callNote: step === 'call' ? note : '',
  };
  const when = new Date(fqTest.completedAt).toLocaleString('en-IN', { timeZone: BUSINESS_TZ });
  const summary = 'Website FQ Test — score ' + score + '/100' + (hasPoints ? ' · ' + points + ' of ' + maxPoints + ' points' : '')
    + (fqTest.band ? ' (' + fqTest.band + ')' : '') + (fqTest.stageLabel ? ' · ' + fqTest.stageLabel : '')
    + ', completed ' + when + '.\nReferral: ' + (referralName || '—') + ' · Occupation: ' + (occupation || '—')
    + ' · City: ' + city + '\n' + (step === 'call' ? 'Client consented to connect with the team. ' : 'Client gave their details to see the FQ result. ') + timesLine + '\n'
    + answers.map((a) => a.no + '. [' + a.pillar + '] ' + a.question + ' → ' + (a.option ? a.option + ') ' : '') + a.answer).join('\n');

  const fqFields = {
    fqScore: hasPoints ? points : score,
    fqMaxScore: hasPoints ? maxPoints : 100,
    fqPercent: score,
    fqCategory: fqTest.band,
    fqBand: fqTest.band,
    fqTestDate: fqTest.completedAt.slice(0, 10),
    fqAnsweredAt: fqTest.completedAt,
  };
  if (sections.length) fqFields.fqSections = sections;
  if (stageKey) fqFields.fqFormType = stageKey;
  const leads = storeList('leads');
  const sameMobile = (l) => l && !l.deletedAt && String(l.mobile || '').replace(/\D/g, '').slice(-10) === mobile;

  /* One test, one lead. The website gives each test an attemptId and posts
     again when the network fails, so a second post of the same test is the
     same lead, answered "ok" with nothing added. (Pages cached from before
     attemptId existed are matched on mobile + the moment the test finished.) */
  const attemptId = /^[A-Za-z0-9_-]{8,64}$/.test(String(fq.attemptId || '')) ? String(fq.attemptId) : '';
  if (attemptId) fqTest.attemptId = attemptId;
  const repeat = leads.find((l) => sameMobile(l) && l.fqTest && (attemptId
    ? l.fqTest.attemptId === attemptId
    : !isNaN(completed) && !l.fqTest.attemptId && l.fqTest.completedAt === fqTest.completedAt));
  const thanks = 'Thank you! Our team will get in touch with you shortly.';
  if (repeat) {
    const callDone = repeat.meetingRequest && attemptId && repeat.meetingRequest.attemptId === attemptId;
    if (step === 'details' || !attemptId || callDone) return res.json({ ok: true, created: false, repeat: true, leadId: repeat.id, message: thanks });
    // "When suits you?" for a test whose details are already on this lead
    const lead = repeat;
    lead.meetingRequest = { at: now, slots, note, preference: timePreference, status: 'Open', source: 'Website FQ Test', timesOffered: slots.length, attemptId };
    lead.callTimePreference = timePreference;
    lead.consentToConnect = true;
    /* The call request belongs to this attempt: written on the latest copy and on the same attempt in
       the history, so a later test does not lose it (26-11-2026). */
    const callOn = (t) => { if (!t || (attemptId && t.attemptId !== attemptId)) return;
      t.timePreference = timePreference; t.consentToConnect = true; t.consentAt = now; t.callSlots = slots.slice(); t.callNote = note; };
    callOn(lead.fqTest);
    (Array.isArray(lead.fqHistory) ? lead.fqHistory : []).forEach(callOn);
    lead.description = (lead.description ? lead.description + '\n\n' : '') + 'Call time chosen on the website (' + new Date(now).toLocaleString('en-IN', { timeZone: BUSINESS_TZ })
      + '): ' + timesLine + (note ? '\nWhat they would like to cover: ' + note : '');
    lead.updatedAt = now;
    putList('leads', leads);
    if (lead.assignedTo && automationTaskOn('webMeetingRequest')) {
      const tasks = storeList('tasks');
      tasks.push({ id: 'DST-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
        taskType: 'Client Meeting Request', leadId: lead.id, assignTo: lead.assignedTo,
        assignedDate: now.slice(0, 10), dueDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
        urgencyLevel: 'High', overallStatus: 'Not Started',
        description: 'Wants to meet (website FQ test, score ' + score + '/100). ' + timesLine });
      putList('tasks', tasks);
      const list = storeList('notifications');
      list.push({ id: 'NTF-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
        at: now, userId: lead.assignedTo, title: 'Website lead chose a call time: ' + name,
        body: 'FQ score ' + score + '/100 · ' + city + (lead.branch ? ' · ' + lead.branch + ' branch' : '') + '. ' + timesLine,
        view: 'lms', arg: lead.id, kind: 'submission', by: 'Website' });
      putList('notifications', list);
    }
    const audit = storeList('auditLog');
    audit.push({ id: 'AUD-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
      at: now, by: 'Website', module: 'LMS', recordId: lead.id, action: 'Edit',
      details: [{ field: 'Call time (website)', oldValue: 'Not chosen yet', newValue: timePreference + (slots.length ? ': ' + slots.join(', ') : '') }] });
    putList('auditLog', audit);
    writeToDisk();
    return res.json({ ok: true, created: false, updated: true, leadId: lead.id, message: thanks });
  }

  /* Same mobile AND same name: the same person taking the test again, so
     their lead is updated (new score, new call request, history kept).
     Same mobile with a different name (a family member on one phone) is a
     new lead: it names the earlier lead(s) and keeps their branch and RM
     while that RM is still active. */
  const normName = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const leadName = (l) => normName(l.name || [l.firstName, l.lastName].filter(Boolean).join(' '));
  const earlier = leads.filter(sameMobile)
    .sort((x, y) => String(y.updatedAt || y.createdAt || '').localeCompare(String(x.updatedAt || x.createdAt || '')));
  const existing = earlier.find((l) => leadName(l) === normName(name));
  let lead, created = false;
  if (existing) {
    lead = existing;
    if (!lead.email && email) lead.email = email;
    if (!lead.city) lead.city = city;
    if (referralName) lead.referralName = referralName;
    if (occupation) lead.occupation = occupation;
    if (!lead.branch) lead.branch = websiteLeadBranch(city);
    if (!lead.assignedTo) lead.assignedTo = websiteLeadRm(lead.branch, leads);
    Object.assign(lead, fqFields);
    lead.fqTest = fqTest;
    lead.fqHistory = (Array.isArray(lead.fqHistory) ? lead.fqHistory : []).concat([fqTest]).slice(-50);
    if (step === 'call') lead.consentToConnect = true;
    lead.description = (lead.description ? lead.description + '\n\n' : '') + summary;
    lead.updatedAt = now;
  } else {
    created = true;
    const prev = earlier[0];
    const prevRmActive = prev && prev.assignedTo && storeList('team').some((t) => t && t.id === prev.assignedTo && !t.deletedAt
      && !/inactive|left|disabled|deactivated/i.test(String(t.status || 'Active')));
    const parts = name.split(' ');
    const branch = (prev && prev.branch) || websiteLeadBranch(city);
    const earlierLine = earlier.length
      ? 'Earlier lead' + (earlier.length > 1 ? 's' : '') + ' with this mobile (a different name): '
        + earlier.slice(0, 5).map((l) => l.id).join(', ') + '.\n'
      : '';
    lead = {
      id: websiteLeadId(),
      firstName: parts[0], lastName: parts.slice(1).join(' '),
      mobile, email, city, branch,
      source: 'Website', callType: 'Inbound',
      referralName, occupation,
      assignedTo: prevRmActive ? prev.assignedTo : websiteLeadRm(branch, leads),
      fqTest, fqHistory: [fqTest],
      consentToConnect: step === 'call',
      description: earlierLine + summary,
      status: 'created',
      blueprintHistory: [{ state: 'created', at: now, by: 'Website' }],
      createdAt: now, createdBy: 'Website',
    };
    if (earlier.length) lead.earlierLeadIds = earlier.slice(0, 10).map((l) => l.id);
    Object.assign(lead, fqFields);
    leads.push(lead);
  }
  if (step === 'call') {
    lead.meetingRequest = { at: now, slots, note, preference: timePreference, status: 'Open', source: 'Website FQ Test', timesOffered: slots.length, attemptId };
    lead.callTimePreference = timePreference;
  } else if (created || !lead.callTimePreference) {
    lead.callTimePreference = timePreference;
  }
  putList('leads', leads);

  // The same task the LMS raises when a client asks to meet from their FQ page.
  if (lead.assignedTo && step === 'call' && automationTaskOn('webMeetingRequest')) {
    const tasks = storeList('tasks');
    tasks.push({ id: 'DST-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
      taskType: 'Client Meeting Request', leadId: lead.id, assignTo: lead.assignedTo,
      assignedDate: now.slice(0, 10), dueDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      urgencyLevel: 'High', overallStatus: 'Not Started',
      description: 'Wants to meet (website FQ test, score ' + score + '/100). ' + timesLine });
    putList('tasks', tasks);
  }

  const audit = storeList('auditLog');
  audit.push({ id: 'AUD-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
    at: now, by: 'Website', module: 'LMS', recordId: lead.id, action: created ? 'Create' : 'Edit',
    details: [{ field: 'FQ Score (website)', oldValue: '', newValue: String(score) }] });
  putList('auditLog', audit);

  if (lead.assignedTo) {
    const list = storeList('notifications');
    list.push({
      id: 'NTF-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
      at: now, userId: lead.assignedTo,
      title: (created ? (earlier.length ? 'New website lead (same mobile as ' + earlier[0].id + '): ' : 'New website lead: ')
        : 'Website lead took the FQ test again: ') + name,
      body: 'FQ score ' + score + '/100 · ' + city + (lead.branch ? ' · ' + lead.branch + ' branch' : '') + '. '
        + (step === 'call' ? 'They asked to talk to the team. ' : '') + timesLine,
      view: 'lms', arg: lead.id, kind: 'submission', by: 'Website',
    });
    putList('notifications', list);
  }
  writeToDisk();
  res.json({ ok: true, created, leadId: lead.id, message: thanks });
});



/* =====================================================================
   WEBSITE BLUEPRINT FORMS — the five goal cards on the Finowise website.

   The website draws each blueprint's client input form itself, from BOSS's
   own definitions (generated into the site's js/blueprint-forms.js from
   gabSectionsFor / fslSectionsFor / seSectionsFor("client") and the Goal
   Based Investment template), and posts the finished form here. It is
   stored exactly where BOSS's own client page stores it:

     · "Your details" go onto the lead (name, mobile, email, DOB, PAN …),
       as unifiedApplyBasics does;
     · the sheet goes into lead.formData[type] — a workbook's whole client
       half by top-level key, so the RM's own inputs are never overwritten;
       a template's answers merged over what is held;
     · the plan round is told its input is in (inputSubmittedAt), which is
       what Prepare Plan waits on;
     · a link and a submission row are written, so the Forms registry shows
       it came back, from the website.

     Single Goal / Multiple Goal  -> MULTIGOAL (Goal Based Investment)
     Inspiring Goal               -> FSL (Financial Success Ladder)
     7 Events                     -> SEVENEVENTS
     Golden Age                   -> GAB

   One lead per mobile number; sending it again updates that lead.
   ===================================================================== */
const WEBSITE_GOALS = {
  single:      { type: 'MULTIGOAL',   goal: 'Single Goal' },
  multiple:    { type: 'MULTIGOAL',   goal: 'Multiple Goal' },
  inspiring:   { type: 'FSL',         goal: 'Inspiring Goal' },
  sevenevents: { type: 'SEVENEVENTS', goal: 'Comprehensive Freedom Blueprint (7 Events) Plan' },
  goldenage:   { type: 'GAB',         goal: 'Golden Age Blueprint' },
};
const WEBSITE_FORM_NAMES = {
  MULTIGOAL: 'Goal Based Investment', FSL: 'FSL — Financial Success Ladder',
  SEVENEVENTS: 'Comprehensive Freedom Blueprint (7 Events)', GAB: 'GAB — Golden Age Blueprint',
};
// "Your details" -> the lead, the fields unifiedApplyBasics writes.
const WEBSITE_BASICS_TO_LEAD = { me_mobile: 'mobile', me_email: 'email', me_occupation: 'occupation', me_dob: 'dob',
  me_pin: 'pin', me_city: 'city', me_state: 'state', me_country: 'country', me_pan: 'pan' };
// The Goal Based Investment template's own first section (clientSkip), read
// back from "Your details" exactly as BOSS's unified page does.
const WEBSITE_MG_FROM_BASICS = { date: 'me_date', name: 'me_name', mobile: 'me_mobile', email: 'me_email',
  occupation: 'me_occupation', dob: 'me_dob', city: 'me_city', country: 'me_country' };
const WEBSITE_SHEET_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
/* The ISEQ rides with the form, as on BOSS's unified client page: the age
   version follows the date of birth in "Your details" (under 50 / 50 and
   over), the website scores it from BOSS's own scoring (points × the
   version's multiplier, banded), and it is stored as BOSS stores one. */
const WEBSITE_ISEQ_TYPES = { ISEQ_UNDER50: 'ISEQ \u2014 Investor Suitability (under 50)', ISEQ_OVER50: 'ISEQ \u2014 Investor Suitability (50 and over)' };
const WEBSITE_ISEQ_AGE_SPLIT = 50;
// BOSS's own default score-card letter, for a server whose Setup has never saved its templates.
const WEBSITE_ISEQ_MAIL = {"subject": "Your ISEQ result — {Category}", "body": "Dear {Name},\n\nThank you for completing your ISEQ (Investor Suitability and Evaluation Questionnaire) assessment.\n\nUnderstanding your risk profile helps us assess your risk preferences, investment approach, and comfort with market fluctuations. Based on your ISEQ result, we can provide incidental advice to help guide portfolio creation in alignment with your risk profile and financial goals.\n\nYour ISEQ Result\nISEQ Score: {Score}\nISEQ Category: {Category}\n\nWhat this means:\n{CategoryNote}\n\nIf you have any questions regarding your ISEQ result, or would like to understand how it relates to your investment portfolio, please feel free to connect with us.\n\n{Signature}"};
function websiteAgeOn(dob) {
  const d = new Date(String(dob) + 'T00:00:00');
  if (isNaN(d)) return null;
  const n = new Date();
  let a = n.getFullYear() - d.getFullYear();
  if (n.getMonth() < d.getMonth() || (n.getMonth() === d.getMonth() && n.getDate() < d.getDate())) a--;
  return a >= 0 && a <= 120 ? a : null;
}
function websiteDocToken() {
  return 'DOC-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4);
}

/* The ISEQ score card, as BOSS's own client page sends it: the firm's
   template from Setup (or BOSS's default), filled with the result, to the
   client; and a line on the record saying whether it went — the same line
   deliverMail writes. */
function websiteSendIseqCard(lead, iseq, name) {
  const cfg = storeValue('config', {}) || {};
  const tpl = (cfg.mailTemplates && cfg.mailTemplates.iseqScoreCard) || WEBSITE_ISEQ_MAIL;
  const team = storeList('team');
  const rm = (team.find((t) => t && t.id === lead.assignedTo) || {}).name || '';
  const firm = ((cfg.company || {}).name) || '';
  const txt = (v) => { const n = Number(v); return isFinite(n) ? String(Math.round(n * 100) / 100) : ''; };
  const vars = { Name: name, Score: txt(iseq.score), MaxScore: txt(iseq.max), Category: iseq.category, CategoryNote: iseq.note,
    Equity: iseq.equity, Debt: iseq.debt, Gold: iseq.gold, Horizons: iseq.horizons,
    Date: new Date().toLocaleDateString('en-IN', { timeZone: BUSINESS_TZ, day: '2-digit', month: 'short', year: 'numeric' }),
    RMName: rm, FirmName: firm, Signature: 'Warm regards,\n' + [rm, firm].filter(Boolean).join('\n') };
  const fill = (str) => String(str || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
  const subject = fill(tpl.subject), body = fill(tpl.body);
  const log = (status, note) => {
    const audit = storeList('auditLog');
    audit.push({ id: 'AUD-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
      at: new Date().toISOString(), by: 'Website', module: 'LMS', recordId: lead.id, action: 'ISEQ Score Card \u2014 ' + status,
      details: [{ field: 'To', oldValue: '', newValue: lead.email || 'no address on file' }, { field: 'Subject', oldValue: '', newValue: subject },
        { field: 'Result', oldValue: '', newValue: note },
        { field: 'Risk profile', oldValue: '', newValue: iseq.category + ' \u2014 ' + txt(iseq.score) + '/' + txt(iseq.max) }]
        .concat(iseq.equity || iseq.debt || iseq.gold ? [{ field: 'Recommended allocation', oldValue: '', newValue: 'Equity ' + iseq.equity + ' · Debt ' + iseq.debt + ' · Gold ' + iseq.gold }] : []) });
    putList('auditLog', audit);
    writeToDisk();
  };
  if (!lead.email) return log('Not Sent', 'No email address on the lead.');
  try {
    sendMail({ to: lead.email, subject, body }, null, (status, json) => {
      log(json && json.ok ? 'Sent' : 'Not Sent', (json && json.message) || (json && json.ok ? 'Sent.' : 'The mail server did not take it.'));
    });
  } catch (e) { log('Not Sent', String(e && e.message || e)); }
}

/* The website's blueprint form fills City and State from a PIN, as BOSS's
   own client page does. Same lookup; the website's origin rule, and a limit
   of its own so looking up PINs never eats into submitting the form. */
const websitePinHits = new Map();
app.options('/api/public/website-pincode/:pin', (req, res) => {
  if (!websiteLeadCors(req, res)) return res.status(403).end();
  res.status(204).end();
});
app.get('/api/public/website-pincode/:pin', (req, res) => {
  if (!websiteLeadCors(req, res)) return res.status(403).json({ ok: false });
  const ip = callerIp(req), now = Date.now();
  const hits = (websitePinHits.get(ip) || []).filter((x) => now - x < 60 * 1000);
  hits.push(now); websitePinHits.set(ip, hits);
  if (websitePinHits.size > 5000) websitePinHits.clear();
  if (hits.length > 30 && ip !== '127.0.0.1' && ip !== '::1') return res.status(429).json({ ok: false });
  pinLookup(req, res);
});
app.options('/api/public/website-blueprint', (req, res) => {
  if (!websiteLeadCors(req, res)) return res.status(403).end();
  res.status(204).end();
});
app.post('/api/public/website-blueprint', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!websiteLeadCors(req, res)) return res.status(403).json({ ok: false, message: 'This website is not allowed to send leads.' });
  if (websiteLeadThrottled(req)) return res.status(429).json({ ok: false, message: 'Too many requests. Please try again in a minute.' });
  const b = req.body || {};
  const pick = WEBSITE_GOALS[String(b.goal || '')];
  const basicsIn = b.basics && typeof b.basics === 'object' ? b.basics : {};
  const basics = {};
  Object.keys(basicsIn).forEach((k) => { if (/^me_[a-z]+$/.test(k)) basics[k] = wlText(basicsIn[k], 120); });
  const name = wlText(basics.me_name, 80);
  const mobile = String(basics.me_mobile || '').replace(/\D/g, '').slice(-10);
  const email = wlText(basics.me_email, 120);
  const sheet = b.sheet && typeof b.sheet === 'object' && !Array.isArray(b.sheet) ? b.sheet : null;
  const wrong = [];
  if (!pick) wrong.push('Please choose a goal.');
  if (name.length < 2) wrong.push('Please enter your full name.');
  if (!/^[6-9]\d{9}$/.test(mobile)) wrong.push('Please enter a valid 10-digit mobile number.');
  if (!ADDRESS_RE.test(email)) wrong.push('Please enter a valid email.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(basics.me_dob || ''))) wrong.push('Please enter your date of birth.');
  if (pick && pick.type === 'SEVENEVENTS' && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(basics.me_pan || '').toUpperCase()))
    wrong.push('Please enter a valid PAN.');
  if (!sheet) wrong.push('The form is empty.');
  const iq = b.iseq && typeof b.iseq === 'object' ? b.iseq : null;
  if (!iq) wrong.push('Please answer the risk questionnaire (ISEQ).');
  let iseq = null;
  if (iq) {
    const age = websiteAgeOn(basics.me_dob);
    const want = age === null ? '' : (age < WEBSITE_ISEQ_AGE_SPLIT ? 'ISEQ_UNDER50' : 'ISEQ_OVER50');
    const answers = {};
    Object.keys(iq.answers && typeof iq.answers === 'object' ? iq.answers : {}).slice(0, 40)
      .forEach((k) => { if (/^[A-Za-z0-9_]{1,40}$/.test(k)) answers[k] = wlText(iq.answers[k], 200); });
    const score = Number(iq.score), max = Number(iq.max);
    if (!WEBSITE_ISEQ_TYPES[iq.type] || (want && iq.type !== want)) wrong.push('The risk questionnaire does not match your age.');
    else if (!Object.keys(answers).length || !Number.isFinite(score) || !Number.isFinite(max) || max <= 0 || score < 0 || score > max || !wlText(iq.category, 60))
      wrong.push('Please answer every question of the risk questionnaire.');
    else iseq = { type: iq.type, answers, score, max, raw: Number(iq.raw) || null, category: wlText(iq.category, 60),
      note: wlText(iq.note, 600), equity: wlText(iq.equity, 30), debt: wlText(iq.debt, 30), gold: wlText(iq.gold, 30),
      horizons: String(iq.horizons || '').slice(0, 1200) };
  }
  if (b.consent !== true) wrong.push('Please agree to be contacted by our team.');
  if (wrong.length) return res.status(400).json({ ok: false, message: wrong.join(' ') });
  if (basics.me_pan) basics.me_pan = basics.me_pan.toUpperCase();
  basics.me_mobile = mobile;

  const now = new Date().toISOString();
  const type = pick.type;
  const leads = storeList('leads');
  let lead = leads.find((l) => l && !l.deletedAt && String(l.mobile || '').replace(/\D/g, '').slice(-10) === mobile);
  let created = false;
  if (!lead) {
    created = true;
    const city = basics.me_city || '';
    const branch = websiteLeadBranch(city);
    lead = {
      id: websiteLeadId(), firstName: '', lastName: '', mobile, email, city, branch, source: 'Website', callType: 'Inbound',
      assignedTo: websiteLeadRm(branch, leads), description: '', status: 'created',
      blueprintHistory: [{ state: 'created', at: now, by: 'Website' }], createdAt: now, createdBy: 'Website',
    };
    leads.push(lead);
  }
  // Their own details, onto the record.
  const parts = name.split(' ');
  lead.firstName = parts[0];
  lead.lastName = parts.slice(1).join(' ');
  Object.keys(WEBSITE_BASICS_TO_LEAD).forEach((k) => { if (basics[k]) lead[WEBSITE_BASICS_TO_LEAD[k]] = basics[k]; });
  if (!lead.branch) lead.branch = websiteLeadBranch(lead.city);
  if (!lead.assignedTo) lead.assignedTo = websiteLeadRm(lead.branch, leads);

  // The sheet, where BOSS keeps it.
  lead.formData = lead.formData && typeof lead.formData === 'object' ? lead.formData : {};
  if (type === 'MULTIGOAL') {
    const answers = Object.assign({}, sheet);
    Object.keys(WEBSITE_MG_FROM_BASICS).forEach((k) => { if (basics[WEBSITE_MG_FROM_BASICS[k]]) answers[k] = basics[WEBSITE_MG_FROM_BASICS[k]]; });
    lead.formData.MULTIGOAL = Object.assign({}, lead.formData.MULTIGOAL, answers);
  } else {
    // A workbook: the client's half by top-level key, the RM's untouched.
    const held = lead.formData[type] && typeof lead.formData[type] === 'object' ? lead.formData[type] : {};
    const touched = (Array.isArray(b.touched) ? b.touched : Object.keys(sheet)).filter((k) => WEBSITE_SHEET_KEY_RE.test(String(k)));
    const merged = Object.assign({}, held);
    touched.forEach((k) => { if (sheet[k] !== undefined) merged[k] = sheet[k]; });
    if (sheet.v !== undefined && merged.v === undefined) merged.v = sheet.v;
    lead.formData[type] = merged;
  }
  const wb = lead.websiteBlueprint && typeof lead.websiteBlueprint === 'object' ? lead.websiteBlueprint : {};
  wb.goal = pick.goal; wb.goalKey = String(b.goal); wb.type = type;
  wb.startedAt = wb.startedAt || now; wb.submittedAt = now;
  wb.history = (Array.isArray(wb.history) ? wb.history : []).concat([{ at: now, goal: pick.goal, type }]).slice(-20);
  lead.websiteBlueprint = wb;
  if (!lead.planRounds || !lead.planRounds.length || !lead.transformationForm) {
    lead.transformationForm = type;
    lead.investmentApproach = 'Transformation';
  }
  // The round the answers are for, told it has them.
  const rounds = Array.isArray(lead.planRounds) ? lead.planRounds : [];
  let round = rounds.length ? rounds[rounds.length - 1] : null;
  if (!round || round.clientDecision || (round.type && round.type !== type)) {
    round = { n: rounds.length + 1, type, createdAt: now };
    rounds.push(round);
  }
  if (!round.type) round.type = type;
  if (!round.inputSubmittedAt) { round.inputSubmittedAt = now; round.inputSubmittedBy = 'Client'; }
  lead.planRounds = rounds;
  lead.planFormReturnedAt = now;

  // The form's trail: one website link per lead and blueprint, a submission each time.
  const links = storeList('docLinks');
  let link = links.find((l) => l && l.leadId === lead.id && l.type === type && l.createdBy === 'Website');
  const again = !!link;
  if (!link) {
    link = { token: websiteDocToken(), leadId: lead.id, type, formName: WEBSITE_FORM_NAMES[type] || type, createdAt: now,
      createdBy: 'Website', sharedBy: 'Website', sharedAt: now, source: 'Website', stage: 'Lead Created',
      history: [{ at: now, by: 'Website', what: 'Created', note: 'Filled in on the website' }] };
    links.push(link);
  }
  link.status = 'Submitted';
  link.websiteGoal = pick.goal;
  link.submittedAt = now;
  link.submittedBy = 'Client';
  link.history = (link.history || []).concat([{ at: now, by: 'Website', what: again ? 'Re-submitted' : 'Submitted', note: 'Website — ' + pick.goal }]);
  lead.planFormToken = link.token;
  putList('docLinks', links);
  const subs = storeList('docSubmissions');
  subs.push({ id: 'DOCSUB-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
    token: link.token, leadId: lead.id, type, answers: type === 'MULTIGOAL' ? lead.formData.MULTIGOAL : { sheet: true },
    basics, submittedAt: now, submittedBy: 'Client', submittedVia: 'Website', websiteGoal: pick.goal });
  // The ISEQ: a link and a submission of its own, its score on the lead.
  let iseqLink = lead.iseqDocToken ? links.find((l) => l && l.token === lead.iseqDocToken) : null;
  if (!iseqLink || iseqLink.leadId !== lead.id) {
    iseqLink = { token: websiteDocToken(), leadId: lead.id, createdAt: now, createdBy: 'Website', sharedBy: 'Website', sharedAt: now,
      source: 'Website', stage: 'Lead Created', history: [{ at: now, by: 'Website', what: 'Created', note: 'Answered on the website with the input form' }] };
    links.push(iseqLink);
  }
  iseqLink.type = iseq.type;
  iseqLink.formName = WEBSITE_ISEQ_TYPES[iseq.type];
  iseqLink.status = 'Submitted'; iseqLink.submittedAt = now; iseqLink.submittedBy = 'Client';
  iseqLink.history = (iseqLink.history || []).concat([{ at: now, by: 'Website', what: 'Submitted', note: 'Website — ' + iseq.category }]);
  link.iseqToken = iseqLink.token; link.iseqType = iseq.type;
  putList('docLinks', links);
  const iseqAttempt = subs.filter((x) => x && x.token === iseqLink.token).length + 1;
  subs.push({ id: 'DOCSUB-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
    token: iseqLink.token, leadId: lead.id, type: iseq.type, answers: iseq.answers, submittedAt: now, submittedBy: 'Client',
    submittedVia: 'Website', attempt: iseqAttempt, score: iseq.score, maxScore: iseq.max, category: iseq.category });
  lead.iseqDocToken = iseqLink.token;
  lead.iseqScore = iseq.score; lead.iseqMaxScore = iseq.max; lead.iseqCategory = iseq.category;
  lead.iseqFormType = iseq.type; lead.iseqVariant = WEBSITE_ISEQ_TYPES[iseq.type];
  lead.iseqProfileDate = now.slice(0, 10); lead.iseqAnsweredAt = now;
  lead.leadAge = websiteAgeOn(basics.me_dob);
  putList('docSubmissions', subs);
  putList('leads', leads);

  const audit = storeList('auditLog');
  audit.push({ id: 'AUD-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
    at: now, by: 'Website', module: 'LMS', recordId: lead.id, action: created ? 'Create' : 'Input Form Submitted',
    details: [{ field: 'Website goal', oldValue: '', newValue: pick.goal },
              { field: 'Blueprint', oldValue: '', newValue: WEBSITE_FORM_NAMES[type] || type },
              { field: 'Submitted by', oldValue: '', newValue: 'Client (website)' }] });
  putList('auditLog', audit);
  if (lead.assignedTo) {
    const list = storeList('notifications');
    list.push({ id: 'NTF-' + Math.random().toString(36).slice(2, 7).toUpperCase() + Date.now().toString().slice(-4),
      at: now, userId: lead.assignedTo,
      title: (created ? 'New website lead: ' : 'Website blueprint ' + (again ? 're-submitted' : 'submitted') + ': ') + name,
      body: pick.goal + ' — the ' + (WEBSITE_FORM_NAMES[type] || type) + ' input form came back from the website and is on the lead, '
        + 'and the ISEQ came with it: ' + iseq.category + '. '
        + (lead.city || '') + (lead.branch ? ' · ' + lead.branch + ' branch' : '') + '.',
      view: 'lms', arg: lead.id, kind: 'submission', by: 'Website' });
    putList('notifications', list);
  }
  writeToDisk();
  res.json({ ok: true, created, leadId: lead.id, goal: pick.goal, form: WEBSITE_FORM_NAMES[type] || type,
    iseq: { score: iseq.score, max: iseq.max, category: iseq.category },
    message: 'Thank you! Your ' + (WEBSITE_FORM_NAMES[type] || type) + ' details and your risk questionnaire have reached our team. Your relationship manager will be in touch.' });
  websiteSendIseqCard(lead, iseq, name);
});

app.get('/config.js', (req, res) => {
  const user = signedInUser(req);
  // A client's form page loads this too. It gets nothing: no API key, no
  // identity — that page talks only to the public endpoints, with its token.
  if (!user) {
    return res.type('application/javascript').set('Cache-Control', 'no-store')
      .send('window.CRM_API_KEY = "";window.CRM_IS_ADMIN = false;'
          + 'window.CRM_USER_EMAIL = "";window.CRM_MEMBER_ID = "";');
  }
  res.type('application/javascript').set('Cache-Control', 'no-store')
     .send('window.CRM_API_KEY = ' + JSON.stringify(API_KEY || '') + ';'
         + 'window.CRM_IS_ADMIN = ' + JSON.stringify(!!(user && user.role === 'admin')) + ';'
         // Who is signed in, so the CRM can work as them rather than as
         // whichever team member happens to be first in the list.
         + 'window.CRM_USER_EMAIL = ' + JSON.stringify((user && user.email) || '') + ';'
         // The member this sign-in is (its own link, else its official or personal address —
         // which the page may not be shown, access.js keeping personal details private).
         + 'window.CRM_MEMBER_ID = ' + JSON.stringify((user && user.member_id) || ((memberOfUser(user) || {}).id) || '') + ';');
});

/* ---------------------------------------------------------------------
   REMINDERS THE SERVER SENDS BY ITSELF

   A reminder that only exists while somebody happens to have a tab open
   is not a reminder. These run here, on a timer, against the records as
   they stand at that minute, and each one is written down when it goes
   out so a restart, a second timer tick or a deploy never sends it twice.

   Two kinds:
     - attendance: 09:15 "you have not punched in" (email + browser push),
       18:00 "you are still punched in" (BOSS notification + push),
       19:00 the same by email, if they still have not punched out.
     - the Daily Working Tracker: a meeting, call or planned activity
       reaches its start time (and, if the person asked for one, a few
       minutes before it) — a BOSS notification, a push, and email if
       they chose it.

   Times are the firm's, not the server's: BUSINESS_TZ (Asia/Kolkata unless
   CRM_BUSINESS_TZ says otherwise). Browser push needs the person to have
   allowed it on that device; when they have not, the BOSS notification is
   still there for them.
   --------------------------------------------------------------------- */
const webpush = require('web-push');
const BUSINESS_TZ = process.env.CRM_BUSINESS_TZ || 'Asia/Kolkata';
const REMINDER_FILE = process.env.CRM_REMINDER_FILE || path.join(path.dirname(DB_FILE), 'reminders.json');
const VAPID_FILE = process.env.CRM_VAPID_FILE || path.join(path.dirname(DB_FILE), 'push-vapid.json');

/* The firm's date, clock and weekday right now. */
function bizNow(at) {
  const d = at ? new Date(at) : new Date();
  const parts = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(d).forEach((p) => { parts[p.type] = p.value; });
  return { date: parts.year + '-' + parts.month + '-' + parts.day, hhmm: parts.hour + ':' + parts.minute,
    mins: Number(parts.hour) * 60 + Number(parts.minute), dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday) };
}
function storeObj(key) {
  try { const v = JSON.parse(store[key] || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { return {}; }
}
function hhmmOk(v) { return /^\d{1,2}:\d{2}$/.test(String(v || '')); }
function minsOf(hhmm) { const b = String(hhmm).split(':'); return Number(b[0]) * 60 + Number(b[1]); }
/* "11:00", "11:00 AM", "4:30pm" -> minutes after midnight, or null. */
function clockMins(v) {
  const m = /^\s*(\d{1,2})[:.](\d{2})\s*([ap]\.?m\.?)?\s*$/i.exec(String(v || ''));
  if (!m) return null;
  let h = Number(m[1]); const min = Number(m[2]);
  if (m[3]) { const pm = /p/i.test(m[3]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
function clockText(mins) { return String(Math.floor(mins / 60)).padStart(2, '0') + ':' + String(mins % 60).padStart(2, '0'); }

/* ---- the attendance calendar, read the way the page reads it ---- */
function hrConfigNow() {
  const c = storeObj('hrConfig');
  const day = Object.assign({ punchInFrom: '08:45', punchOutUntil: '20:45' }, c.day || {});
  const r = Object.assign({ enabled: true, inEmailAt: '09:15', outNotifyAt: '18:00', outEmailAt: '19:00' }, c.reminders || {});
  return {
    day: { from: hhmmOk(day.punchInFrom) ? day.punchInFrom : '08:45', until: hhmmOk(day.punchOutUntil) ? day.punchOutUntil : '20:45' },
    weeklyOff: Array.isArray(c.weeklyOff) ? c.weeklyOff : [],
    holidays: Array.isArray(c.holidays) ? c.holidays : [],
    leaveTypes: Array.isArray(c.leaveTypes) ? c.leaveTypes : [],
    // With comp-off on, a Sunday, weekly off or holiday can be worked and punched.
    compOffEnabled: ((c.annualLeave || {}).compOffEnabled) !== false,
    // 08-12-2026: people HR Setup has switched Punch In / Punch Out off for — never reminded
    punchExempt: Array.isArray(c.punchExempt) ? c.punchExempt : [],
    reminders: {
      enabled: r.enabled !== false,
      inAt: hhmmOk(r.inEmailAt) ? r.inEmailAt : '09:15',
      outNotifyAt: hhmmOk(r.outNotifyAt) ? r.outNotifyAt : '18:00',
      outEmailAt: hhmmOk(r.outEmailAt) ? r.outEmailAt : '19:00',
    },
  };
}
function dowOf(date) { const d = new Date(date + 'T12:00:00Z'); return isNaN(d) ? -1 : d.getUTCDay(); }
/* Why there is no attendance on this date, or ''. */
function hrClosedWhy(date, cfg) {
  cfg = cfg || hrConfigNow();
  if (process.env.CRM_ATTENDANCE_ANY_DAY === '1') return '';
  if (dowOf(date) === 0) return 'There is no attendance on Sundays.';
  const h = cfg.holidays.find((x) => x && x.date === date);
  if (h) return 'It is a holiday' + (h.name ? ' — ' + h.name : '') + '.';
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  if (cfg.weeklyOff.indexOf(names[dowOf(date)]) >= 0) return 'It is a weekly off.';
  return '';
}
/* ---- ONE READ PER STORE PER REMINDER TICK (15-12-2026) ----
   The tick ran every reminder for every person, and each of them parsed the
   whole meetings, call, activity, attendance, task, review, business and
   client stores again — the clients store once per client NAME shown. That is
   people × store size every 30 seconds, all on the one thread that answers
   everybody: 1.9 s of a frozen server at 53 MB and 60 people, measured, and
   about the 10–13 s freezes the firm saw at 126 MB. Now, while a tick runs,
   each store is parsed once and grouped by person, and the groups are kept
   only as long as the store's text is unchanged (a save in the middle of a
   tick is read afresh). Outside a tick everything reads exactly as before. */
let tickMemo = null;
function tickList(key) {
  if (!tickMemo) return storeList(key);
  const raw = store[key], c = tickMemo.get(key);
  if (c && c.raw === raw) return c.val;
  const val = storeList(key);
  tickMemo.set(key, { raw, val });
  return val;
}
/* The rows of a store whose keyOf(row) is `k`, in store order. */
function tickRows(key, name, keyOf, k) {
  if (!tickMemo) return storeList(key).filter((r) => r && keyOf(r) === k);
  const id = key + '#' + name, raw = store[key], c = tickMemo.get(id);
  let map = c && c.raw === raw ? c.val : null;
  if (!map) {
    map = new Map();
    tickList(key).forEach((r) => {
      if (!r) return;
      const g = keyOf(r);
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(r);
    });
    tickMemo.set(id, { raw, val: map });
  }
  return map.get(k) || [];
}
const tickById = (r) => r.id;
function hrApprovedLeave(userId, date) {
  return tickRows('hrLeave', 'user', (r) => r.userId, userId).find((l) => l && l.userId === userId && l.status === 'Approved'
    && String(l.from || '') <= date && date <= String(l.to || l.from || '')) || null;
}
function hrLeaveIsHalf(leave, cfg) {
  if (!leave) return false;
  if (leave.unit) return leave.unit === 'half';
  const t = (cfg || hrConfigNow()).leaveTypes.find((x) => (typeof x === 'string' ? x : (x && x.name)) === leave.type);
  return !!(t && typeof t === 'object' && t.unit === 'half');
}
/* REMINDERS READ EACH STORE ONCE PER VERSION (15-12-2026). The site went down: the reminder check that runs
   every 30 s took about 45 s on the live server (a 2-core machine whose host takes most of its CPU), so it
   ran back to back and the server answered nobody. It parsed whole stores inside its per-person loops —
   the clients store (6 MB) again for every client named in every person's meeting, call and activity, the
   attendance store once per person, and every person's DJT letter (clients, tasks, meetings, reviews,
   business, activities, twice) every tick all day. These reads now share one parse per store version, and
   names are looked up in an index. What storeRows returns is SHARED: only for code that reads it, never
   for code that changes rows (anything that writes the store back uses storeList, a copy of its own).
   It is the very parse the access checks keep (access.parsed), so a store version is parsed once for both
   — and the client save (PUT /api/storage/clients) starts from it too (15-12-2026). */
const storeRowsMemo = new Map();
function storeRows(key) {
  const raw = store[key];
  if (raw === undefined) return [];
  const c = storeRowsMemo.get(key);
  if (c && c.t === raw) return c.v;
  let v = access.parsed(key);
  if (!Array.isArray(v)) v = [];
  storeRowsMemo.set(key, { t: raw, v, by: null });
  return v;
}
/* by id, as text: a row whose id is the number 5 is found by 5 and by '5', as rowKey reads ids */
function storeRowById(key, id) {
  if (id === undefined || id === null) return null;
  storeRows(key);
  const c = storeRowsMemo.get(key);
  if (!c) return null;
  if (!c.by) { c.by = new Map(); c.v.forEach((r) => { if (r && r.id !== undefined && r.id !== null && !c.by.has(String(r.id))) c.by.set(String(r.id), r); }); }
  return c.by.get(String(id)) || null;
}
function hrDayRecord(userId, date) {
  return storeRows('hrAttendance').find((r) => r && r.userId === userId && r.date === date) || null;
}
function hrOpen(rec) { return rec && Array.isArray(rec.sessions) ? rec.sessions.find((s) => s && s.in && !s.out) || null : null; }
function hrEverIn(rec) { return !!(rec && Array.isArray(rec.sessions) && rec.sessions.some((s) => s && s.in)); }

/* Everybody who keeps attendance: the active team. */
function activeMembers() {
  return tickList('team').filter((t) => t && t.id && !t.deletedAt
    && !/inactive|left|disabled|deactivated/i.test(String(t.status || 'Active')));
}
function memberEmail(m) {
  if (m.email && ADDRESS_RE.test(String(m.email))) return String(m.email).trim();
  try { const u = findUserByMember.get(m.id); if (u && ADDRESS_RE.test(u.email)) return u.email; } catch (e) { /* no account */ }
  return '';
}
/* The member a signed-in account is, by the link the account was made with
   or, for older accounts, by its address. */
function memberOfUser(user) {
  if (!user) return null;
  const team = storeList('team');
  const want = String(user.email || '').trim().toLowerCase();
  const live = team.filter((t) => t && !t.deletedAt);
  const personal = want ? live.filter((t) => String(t.personalEmail || '').trim().toLowerCase() === want) : [];
  return team.find((t) => t && t.id === user.member_id)
    || (want && live.find((t) => String(t.email || '').trim().toLowerCase() === want))
    || (personal.length === 1 ? personal[0] : null) || null;
}

/* ---- the ledger: what went out, so nothing goes twice ---- */
function remindersRead() {
  try {
    const v = JSON.parse(fs.readFileSync(REMINDER_FILE, 'utf8'));
    return { sent: v.sent && typeof v.sent === 'object' ? v.sent : {}, log: Array.isArray(v.log) ? v.log : [],
      subs: v.subs && typeof v.subs === 'object' ? v.subs : {} };
  } catch (e) { return { sent: {}, log: [], subs: {} }; }
}
let reminders = remindersRead();
function remindersWrite() {
  // Ten days of "already sent" is all that can ever matter again.
  const cutoff = bizNow(Date.now() - 10 * 86400000).date;
  Object.keys(reminders.sent).forEach((k) => { if (String(reminders.sent[k].date || '') < cutoff) delete reminders.sent[k]; });
  reminders.log = reminders.log.slice(-3000);
  const tmp = REMINDER_FILE + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(reminders)); fs.renameSync(tmp, REMINDER_FILE); }
  catch (e) { console.error('reminders: could not write the ledger —', e.message); }
}
function reminderLog(entry) { reminders.log.push(Object.assign({ at: new Date().toISOString() }, entry)); }

/* ---- browser push ---- */
function vapidKeys() {
  if (process.env.CRM_VAPID_PUBLIC && process.env.CRM_VAPID_PRIVATE)
    return { publicKey: process.env.CRM_VAPID_PUBLIC, privateKey: process.env.CRM_VAPID_PRIVATE };
  try { const v = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); if (v.publicKey && v.privateKey) return v; } catch (e) { /* first run */ }
  const k = webpush.generateVAPIDKeys();
  try { fs.writeFileSync(VAPID_FILE, JSON.stringify(k), { mode: 0o600 }); } catch (e) { console.error('push: could not keep the VAPID keys —', e.message); }
  return k;
}
const VAPID = vapidKeys();
webpush.setVapidDetails(process.env.CRM_VAPID_SUBJECT || 'mailto:admin@localhost', VAPID.publicKey, VAPID.privateKey);

/* Push to every device a person has allowed it on. A subscription the push
   service says is gone (404/410) is forgotten. */
async function pushTo(memberId, payload) {
  const subs = (reminders.subs[memberId] || []).slice();
  if (!subs.length) return { sent: 0, why: 'no device has allowed browser notifications' };
  let sent = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 3600 }); sent++; }
    catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410))
        reminders.subs[memberId] = (reminders.subs[memberId] || []).filter((x) => x.endpoint !== s.endpoint);
    }
  }
  return { sent, why: sent ? '' : 'the push service refused it' };
}
/* A BOSS notification: the bell, the toast, and a desktop notification in
   any tab the person has open. */
/* Rows added to a store by the server, with the store's parsed copy kept for the next
   append while a tick runs — but only while nobody else has written that store since
   (the text is compared), so a save made in between is never lost (15-12-2026). */
const appendCache = new Map();
function appendRows(key, rows) {
  const c = appendCache.get(key);
  const list = c && c.raw === store[key] ? c.list : storeList(key);
  rows.forEach((r) => list.push(r));
  const raw = JSON.stringify(list);
  store[key] = raw;
  if (tickMemo) appendCache.set(key, { raw, list }); else appendCache.delete(key);
}
/* ONE NOTIFICATION IS ONE ROW, NOT THE WHOLE STORE (15-12-2026). Each one used to parse the whole
   notifications store (5 MB live), add a row, write all of it back and save — for every reminder, so a
   reminder check sending a few hundred took minutes of the server's time (measured: 332 s on a copy of the
   live data; on the live server it ran back to back and took the site down). The row is now added at the
   end of the stored text, and the save and the live announcement go once for all the rows of a moment. */
let notifyFlush = null, notifyPending = [];
function notifyInApp(memberId, n) {
  const row = Object.assign({ id: 'NTF-' + crypto.randomBytes(6).toString('hex'), at: new Date().toISOString(),
    userId: memberId, view: '', arg: '', by: 'server' }, n);
  notifyPending.push(row);
  if (!notifyFlush) notifyFlush = setImmediate(notifyFlushNow);
  return row;
}
/* The rows waiting, added to the store in one go: one join, one save, one announcement. */
function notifyFlushNow() {
  if (notifyFlush) { clearImmediate(notifyFlush); notifyFlush = null; }
  const rows = notifyPending; notifyPending = [];
  if (!rows.length) return;
  const add = rows.map((r) => JSON.stringify(r)).join(',');
  const cur = store.notifications;
  if (cur === undefined || cur === '[]') store.notifications = '[' + add + ']';
  else if (typeof cur === 'string' && cur.length > 2 && cur.charCodeAt(0) === 91 && cur.charCodeAt(cur.length - 1) === 93 && cur.charCodeAt(cur.length - 2) === 125)
    store.notifications = cur.slice(0, -1) + ',' + add + ']';      // [...,{…}] -> [...,{…},{new}…]
  else { const list = storeList('notifications'); rows.forEach((r) => list.push(r)); store.notifications = JSON.stringify(list); }
  writeToDisk();
  publishChange(['notifications'], 'server');
}
/* Told that a colleague blocked a slot on one's DWT: the bell and an email (08-12-2026). */
function dwtBlockedNotify(rows) {
  const team = storeList('team');
  const name = (id) => ((team.find((t) => t && t.id === id) || {}).name || id || 'A colleague');
  const site = (process.env.CRM_PUBLIC_URL || '').replace(/\/+$/, '');
  for (const a of rows) {
    try {
      const m = team.find((t) => t && t.id === a.userId);
      if (!m) continue;
      const by = name(a.blockedBy);
      const d = new Date(String(a.date) + 'T00:00:00Z');
      const day = isNaN(d) ? String(a.date || '') : d.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
      const when = day + (a.plannedStart ? ', ' + a.plannedStart + (a.plannedEnd ? '–' + a.plannedEnd : '') : '');
      const title = by + ' blocked a slot on your DWT: ' + (a.title || 'a slot');
      const body = when + (a.activityType ? ' · ' + a.activityType : '') + (a.notes ? '\nNote: ' + a.notes : '');
      notifyInApp(m.id, { title, body, view: 'dwt', arg: String(a.date || ''), kind: 'dwt', by: a.blockedBy || 'server' });
      mailTo(memberEmail(m), title, 'Hello ' + (m.name || '') + ',\n\n' + by + ' has blocked this time on your DWT (weekly planner):\n\n'
        + (a.title || '') + '\n' + body + '\n\nIt is yours now — you can change, complete or clear it in BOSS'
        + (site ? ': ' + site + '/#dwt' : '') + '.\n\n— BOSS', 'internal').catch(() => {});
    } catch (e) { console.error('DWT block notice', e.message); }
  }
}
/* channel: 'internal' for a letter to a team member (a reminder, a notice); left out, the server routes by
   the recipient — a client's renewal reminder goes by the External channel. */
/* html: { html, text, inline } — an HTML letter with its plain-text copy and embedded images (the DJT letters). */
function mailTo(address, subject, body, channel, html) {
  return new Promise((resolve) => {
    if (!address) return resolve({ ok: false, message: 'no email address on the account' });
    const b = html ? { to: address, subject, body: html.html, html: true, channel: channel || '' } : { to: address, subject, body, channel: channel || '' };
    sendMail(b, null, (status, json) => resolve({ ok: !!(json && json.ok), message: (json && json.message) || '' }),
      html ? { textAlt: html.text || body, inline: html.inline } : undefined);
  });
}
/* Once per key, ever. The key is written before anything is sent, so two
   ticks racing each other cannot both send. */
function claim(key, date) {
  if (reminders.sent[key]) return false;
  reminders.sent[key] = { date, at: new Date().toISOString() };
  return true;
}

/* ---- attendance ---- */
async function attendanceReminders(now) {
  const cfg = hrConfigNow();
  if (!cfg.reminders.enabled) return;
  if (hrClosedWhy(now.date, cfg)) return;
  const until = minsOf(cfg.day.until);
  const site = process.env.CRM_PUBLIC_URL || '';
  for (const m of activeMembers()) {
    if (m.attendanceExempt || cfg.punchExempt.indexOf(m.id) >= 0) continue;
    const leave = hrApprovedLeave(m.id, now.date);
    const rec = hrDayRecord(m.id, now.date);
    // 09:15 — nobody has punched in. Checked again right before each send.
    if (now.mins >= minsOf(cfg.reminders.inAt) && now.mins < until && !leave && !hrEverIn(rec)) {
      if (claim('in-mail:' + m.id + ':' + now.date, now.date)) {
        const r = await mailTo(memberEmail(m), 'Reminder: you have not punched in today',
          'Hello ' + (m.name || '') + ',\n\nIt is past ' + cfg.reminders.inAt + ' and BOSS has no punch in for you today ('
          + now.date + ').\n\nPlease punch in from the Dashboard' + (site ? ': ' + site : '') + '.\n\nIf you are on leave or working '
          + 'elsewhere, speak to your reporting manager.\n\n— BOSS', 'internal');
        reminderLog({ kind: 'punch-in', channel: 'email', userId: m.id, date: now.date, ok: r.ok, message: r.message });
      }
      if (claim('in-push:' + m.id + ':' + now.date, now.date)) {
        const r = await pushTo(m.id, { title: 'You have not punched in', body: 'It is past ' + cfg.reminders.inAt
          + ' and there is no punch in on your record for today.', url: '/?view=dashboard', tag: 'punch-in-' + now.date });
        reminderLog({ kind: 'punch-in', channel: 'push', userId: m.id, date: now.date, ok: r.sent > 0, message: r.why });
      }
    }
    // 18:00 — punched in, not out: in BOSS and as a push.
    const open = hrOpen(rec);
    if (open && now.mins >= minsOf(cfg.reminders.outNotifyAt) && now.mins < until) {
      if (claim('out-app:' + m.id + ':' + now.date, now.date)) {
        notifyInApp(m.id, { title: 'You are still punched in', kind: 'hr-reminder', view: 'dashboard', tag: 'punch-out-' + now.date,
          body: 'It is past ' + cfg.reminders.outNotifyAt + ' and you have not punched out today. Punch out before '
            + cfg.day.until + '.' });
        reminderLog({ kind: 'punch-out', channel: 'in-app', userId: m.id, date: now.date, ok: true, message: '' });
      }
      if (claim('out-push:' + m.id + ':' + now.date, now.date)) {
        const r = await pushTo(m.id, { title: 'You are still punched in', body: 'It is past ' + cfg.reminders.outNotifyAt
          + ' and you have not punched out today.', url: '/?view=dashboard', tag: 'punch-out-' + now.date });
        reminderLog({ kind: 'punch-out', channel: 'push', userId: m.id, date: now.date, ok: r.sent > 0, message: r.why });
      }
    }
    // 19:00 — the same, by email, only if the record still says so now.
    if (now.mins >= minsOf(cfg.reminders.outEmailAt) && now.mins < until && hrOpen(hrDayRecord(m.id, now.date))) {
      if (claim('out-mail:' + m.id + ':' + now.date, now.date)) {
        const r = await mailTo(memberEmail(m), 'Reminder: you have not punched out today',
          'Hello ' + (m.name || '') + ',\n\nYou punched in today (' + now.date + ') and have not punched out yet. Punch out in BOSS before '
          + cfg.day.until + (site ? ': ' + site : '') + '.\n\nIf you forgot and have already left, raise an attendance regularization.\n\n— BOSS', 'internal');
        reminderLog({ kind: 'punch-out', channel: 'email', userId: m.id, date: now.date, ok: r.ok, message: r.message });
      }
    }
  }
}

/* ---- late arrivals (26-12-2026) ----
   HR Setup › Probation, Casual Leave & Late Arrival Policy (public/hr-policy.js): the late arrivals allowed a
   month (3), the late time allowed a month (2 hours) and, if set, the most one arrival may be late. A late
   arrival is a first punch in after the office start time plus the grace — the attendance screens' own rule
   (hrLateMinutes) — on a day with no approved leave and no approved regularisation. Once the month passes a
   limit, the employee, their reporting manager(s) and HR / Management (admins and HR administrators / HR staff)
   are emailed and told in BOSS, with the name, the number of late arrivals, the total late time and the rule
   broken. Each late arrival past the limit is notified once (the reminder ledger); a run sends at most one
   notice a person — the latest — so turning the policy on mid-month does not send a backlog. Every notice is
   kept in hrLateAlerts. */
function latePolicyNow() {
  const c = storeObj('hrConfig');
  const p = c.policy && typeof c.policy === 'object' ? c.policy : {};
  const num = (v, d) => { if (v === '' || v === null || v === undefined) return d; const n = Number(v); return isFinite(n) && n >= 0 ? n : d; };
  const day = c.day || {};
  return { start: hhmmOk(day.start) ? minsOf(day.start) : null, startText: day.start || '', grace: num(day.graceMinutes, 0),
    latestAt: hhmmOk(p.lateLatestAt) ? minsOf(p.lateLatestAt) : null, maxCount: num(p.lateMaxCount, 3), maxTotal: num(p.lateMaxTotalMinutes, 120), notify: p.lateNotify !== false };
}
function lateMonthOf(userId, ym, pol, ctx) {
  const leave = ctx.leave.filter((l) => l && l.userId === userId && l.status === 'Approved');
  const regs = ctx.regs.filter((g) => g && g.userId === userId && g.status === 'Approved');
  return ctx.att.filter((r) => r && r.userId === userId && String(r.date || '').slice(0, 7) === ym)
    .map((r) => {
      const s = Array.isArray(r.sessions) ? r.sessions.find((x) => x && x.in) : null;
      if (!s || leave.some((l) => String(l.from || '') <= r.date && r.date <= String(l.to || l.from || '')) || regs.some((g) => g.date === r.date)) return null;
      /* (28-12-2026) With a Latest arrival time set, that is the line: only a punch in after it is late, counted
         from it. Without one, the office start time plus the grace, as the attendance screens read it. */
      const at = bizNow(s.in).mins, over = Math.round(at - (pol.latestAt !== null ? pol.latestAt : pol.start + pol.grace));
      return over > 0 ? { date: r.date, minutes: over, at } : null;
    }).filter(Boolean).sort((a, b) => a.date.localeCompare(b.date));
}
/* 570 -> "9:30 AM" */
function clock12(mins) { const h = Math.floor(mins / 60), m = mins % 60; return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + ' ' + (h < 12 ? 'AM' : 'PM'); }
function hrPeopleForLate() {
  return activeMembers().filter((t) => t.role === 'Admin' || (t.hrAccess && (Number(t.hrAccess.admin) || Number(t.hrAccess.staff))));
}
let lateLastRun = 0;
async function lateArrivalAlerts(now, force) {
  if (!force && Date.now() - lateLastRun < 10 * 60 * 1000) return;     // every ten minutes is soon enough
  lateLastRun = Date.now();
  const pol = latePolicyNow();
  if ((pol.start === null && pol.latestAt === null) || !pol.notify) return;
  const ym = now.date.slice(0, 7);
  const ctx = { leave: storeList('hrLeave'), regs: storeList('hrRegularizations'),
    att: storeRows('hrAttendance').filter((r) => r && String(r.date || '').slice(0, 7) === ym) };
  const team = storeList('team');
  const site = (process.env.CRM_PUBLIC_URL || '').replace(/\/+$/, '');
  const hm = (m) => Math.floor(m / 60) + 'h ' + String(Math.round(m % 60)).padStart(2, '0') + 'm';
  const hrPeople = hrPeopleForLate();
  const cfg = hrConfigNow();
  const added = [];
  for (const m of activeMembers()) {
    if (m.attendanceExempt || cfg.punchExempt.indexOf(m.id) >= 0) continue;
    const list = lateMonthOf(m.id, ym, pol, ctx);
    if (!list.length) continue;
    /* the running count and total after each late arrival, and the rules broken by then */
    let total = 0; const breaches = [];
    list.forEach((x, i) => {
      total += x.minutes;
      const why = [];
      if (i + 1 > pol.maxCount) why.push((i + 1) + ' late arrivals this month — more than the ' + pol.maxCount + ' allowed');
      if (total > pol.maxTotal) why.push(hm(total) + ' late in all this month — more than the ' + hm(pol.maxTotal) + ' allowed');
      if (why.length) breaches.push({ date: x.date, minutes: x.minutes, at: x.at, count: i + 1, total, why });
    });
    if (!breaches.length) continue;
    const fresh = breaches.filter((b) => !reminders.sent['late:' + m.id + ':' + b.date]);
    if (!fresh.length) continue;
    fresh.forEach((b) => claim('late:' + m.id + ':' + b.date, now.date));
    const b = fresh[fresh.length - 1];
    const managers = (Array.isArray(m.managerIds) && m.managerIds.length ? m.managerIds : [m.parentUserId]).filter(Boolean)
      .map((id) => team.find((t) => t && t.id === id)).filter((t) => t && !t.deletedAt);
    const people = [m].concat(managers, hrPeople).filter((t, i, a) => t && a.findIndex((x) => x && x.id === t.id) === i);
    const subject = 'Late arrival policy: ' + (m.name || 'an employee') + ' — ' + b.count + ' late arrival' + (b.count === 1 ? '' : 's') + ' in ' + ym;
    const body = 'Employee: ' + (m.name || m.id) + (m.employeeId ? ' (' + m.employeeId + ')' : '') + '\n'
      + 'Month: ' + ym + '\nLate arrivals so far: ' + b.count + '\nTotal late time: ' + hm(b.total) + '\n'
      + 'Latest: ' + b.date + ', arrived ' + clock12(b.at) + ' — ' + hm(b.minutes) + ' after '
      + (pol.latestAt !== null ? clock12(pol.latestAt) : pol.startText + (pol.grace ? ' (+' + pol.grace + ' min grace)' : '')) + '\n\n'
      + 'Policy: a punch in after ' + (pol.latestAt !== null ? clock12(pol.latestAt) : pol.startText + (pol.grace ? ' + ' + pol.grace + ' min grace' : ''))
      + ' is late; ' + pol.maxCount + ' late arrivals and ' + hm(pol.maxTotal) + ' of late time are allowed a month.\n'
      + 'Broken: \n- ' + b.why.join('\n- ') + '\n\nAll late arrivals this month:\n'
      + list.filter((x) => x.date <= b.date).map((x) => '- ' + x.date + ': ' + hm(x.minutes)).join('\n')
      + (site ? '\n\nAttendance in BOSS: ' + site + '/#hrattendance' : '') + '\n\n— BOSS';
    const sentTo = [];
    for (const t of people) {
      const addr = memberEmail(t);
      notifyInApp(t.id, { title: subject, body: b.why.join('; '), view: 'hrattendance', kind: 'hr-late' });
      if (!addr) continue;
      const r = await mailTo(addr, subject, 'Hello ' + (t.name || '') + ',\n\n' + (t.id === m.id ? 'Your attendance has passed the late arrival limit.\n\n' : '') + body, 'internal');
      sentTo.push({ id: t.id, ok: r.ok });
      reminderLog({ kind: 'late-arrival', channel: 'email', userId: t.id, date: now.date, ok: r.ok, message: r.message });
    }
    added.push({ id: 'LATE-' + crypto.randomBytes(6).toString('hex'), userId: m.id, branch: m.branch || '', month: ym, date: b.date,
      count: b.count, totalMinutes: b.total, minutes: b.minutes, why: b.why, at: new Date().toISOString(), sentTo });
  }
  if (added.length) {
    const cur = storeList('hrLateAlerts');
    store.hrLateAlerts = JSON.stringify(cur.concat(added));
    writeToDisk();
    publishChange(['hrLateAlerts'], 'server');
  }
}

/* ---- the Daily Working Tracker ---- */
/* The page's own rule for whether a planned activity lands on a date. */
function weekStartOfDate(date, startsMonday) {
  const d = new Date(date + 'T12:00:00Z');
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - (startsMonday ? (dow + 6) % 7 : dow));
  return d.toISOString().slice(0, 10);
}
/* Was this activity done on this day? A recurring slot records each day it
   was completed in doneOn[date]; one saved before that, or a slot on a
   single day, carries status Completed and the day it was done. The same
   rule as dwtDoneEntry() in the browser. */
function activityDoneOn(a, date) {
  if (a.doneOn && a.doneOn[date]) return true;
  const recurring = (a.days && a.days.length > 1) || a.repeatWeekly;
  return a.status === 'Completed' && (!recurring || (a.completedOn || a.date) === date);
}
/* The day's Actual Work, first line — where dwtActivityBlock() in the page reads it. */
function activityActualWork(a, date) {
  const recurring = (a.days && a.days.length > 1) || a.repeatWeekly;
  let own = a;
  if (recurring) {
    own = (a.doneOn && a.doneOn[date]) || (a.actualOn && a.actualOn[date]) || null;
    if (!own && a.status === 'Completed' && (a.completedOn || a.date) === date) own = a;
  }
  const w = String((own && own.actualNotes) || '').trim().split(/\n/)[0].trim();
  return w.length > 60 ? w.slice(0, 59) + '…' : w;
}
function activityOccursOn(a, day, startsMonday) {
  if ((a.skipDates || []).includes(day)) return false;
  if (day < a.date && !(a.days && a.days.length)) return false;
  if (a.days && a.days.length) {
    if (!a.days.includes(dowOf(day))) return false;
    if (a.repeatWeekly) return weekStartOfDate(day, startsMonday) >= weekStartOfDate(a.date, startsMonday);
    return weekStartOfDate(day, startsMonday) === weekStartOfDate(a.date, startsMonday);
  }
  const rec = a.recurrence && a.recurrence !== 'none' ? a.recurrence : null;
  if (!rec) return day === a.date;
  if (a.recurrenceUntil && day > a.recurrenceUntil) return false;
  const diff = Math.round((new Date(day + 'T12:00:00Z') - new Date(a.date + 'T12:00:00Z')) / 86400000);
  if (rec === 'daily') return diff >= 0;
  if (rec === 'weekdays') return diff >= 0 && dowOf(day) >= 1 && dowOf(day) <= 5;
  if (rec === 'weekly') return diff >= 0 && diff % 7 === 0;
  if (rec === 'monthly') return new Date(day + 'T12:00:00Z').getUTCDate() === new Date(a.date + 'T12:00:00Z').getUTCDate();
  return day === a.date;
}
function nameOfClient(id) { const c = storeRowById('clients', id); return c ? (c.cmsName || '') : ''; }
function nameOfLead(id) { const l = storeRowById('leads', id); return l ? ((l.firstName || '') + ' ' + (l.lastName || '')).trim() : ''; }
/* MEETING ATTENDEES (10-12-2026). A meeting is on the day of its organizer and of every BOSS person
   attending it — attendeesInternal (mapped from their registered email when the meeting was saved) and the
   colleagues named at RMS Mode of Meeting (withTeam). The same rule as the page's meetingInternalIds. */
function meetingPeopleIds(m) {
  if (!m) return [];
  const ids = [m.assignTo || m.createdBy].concat(Array.isArray(m.attendeesInternal) ? m.attendeesInternal : [], Array.isArray(m.withTeam) ? m.withTeam : []);
  return Array.from(new Set(ids.filter((x) => typeof x === 'string' && x)));
}
function memberName(id) { const t = storeRowById('team', id); return t ? (t.name || id) : ''; }
function meetingEndText(m) {
  const at = clockMins(m && m.scheduledTime);
  if (at === null) return '';
  const end = clockMins(m.scheduledEndTime);
  return clockText(end !== null && end > at ? end : at + (Number(m.durationMin) || 60));
}
/* Everything on somebody's day that has a start time, as the planner shows it. */
function scheduledToday(memberId, date, startsMonday) {
  const out = [];
  storeRows('meetings').forEach((m) => {
    if (!m || m.deletedAt || m.scheduledDate !== date || !meetingPeopleIds(m).includes(memberId)) return;
    if (/completed|cancelled|not required/i.test(m.status || '')) return;
    const start = clockMins(m.scheduledTime);
    if (start === null) return;
    out.push({ kind: 'meeting', id: m.id, title: m.subject || m.meetingType || 'Meeting', start,
      who: m.clientId ? nameOfClient(m.clientId) : (m.withName || ''), link: m.meetingLink || '', where: m.location || '' });
  });
  storeRows('callEntries').forEach((c) => {
    if (!c || c.deletedAt || (c.loggedBy || c.createdBy) !== memberId || c.callDate !== date) return;
    if (/completed|cancelled/i.test(c.status || '')) return;
    const start = clockMins(c.startTime);
    if (start === null) return;
    out.push({ kind: 'call', id: c.id, title: c.subject || ((c.callCategory || 'Call') + (c.callType ? ' (' + c.callType + ')' : '')), start,
      who: c.clientId ? nameOfClient(c.clientId) : (c.leadId ? nameOfLead(c.leadId) : ''), link: '', where: '' });
  });
  storeRows('workActivities').forEach((a) => {
    if (!a || a.deletedAt || a.userId !== memberId || !activityOccursOn(a, date, startsMonday)) return;
    if (a.status === 'Cancelled') return;
    if (activityDoneOn(a, date)) return;
    if ((a.startedOn || {})[date]) return;
    const start = clockMins(a.plannedStart);
    if (start === null) return;
    const isMeeting = /meeting/i.test(a.activityType || '');
    out.push({ kind: isMeeting ? 'meeting' : 'activity', source: 'manual', id: a.id, title: a.title || a.activityType || 'Activity', start,
      who: a.clientId ? nameOfClient(a.clientId) : (a.leadId ? nameOfLead(a.leadId) : ''), link: '', where: '' });
  });
  return out;
}
function dwtPrefs(m) {
  const p = Object.assign({ activities: true, meetings: true, inApp: true, desktop: true, email: false, advanceMinutes: 0 }, m.reminderPrefs || {});
  p.advanceMinutes = Math.max(0, Math.min(120, Number(p.advanceMinutes) || 0));
  return p;
}
async function dwtReminders(now) {
  const startsMonday = (((storeObj('config').general) || {}).weekStartsOn) !== 'Sunday';
  for (const m of activeMembers()) {
    const p = dwtPrefs(m);
    for (const it of scheduledToday(m.id, now.date, startsMonday)) {
      if (it.kind === 'meeting' ? !p.meetings : !p.activities) continue;
      /* Which reminder is due: the one at the start, or the one ahead of it.
         A reminder more than 15 minutes late is not sent by push or email —
         the BOSS notification is still written, so it is waiting for them. */
      const marks = [{ at: it.start, which: 'start' }];
      if (p.advanceMinutes) marks.push({ at: it.start - p.advanceMinutes, which: 'pre' });
      for (const mk of marks) {
        if (now.mins < mk.at) continue;
        if (mk.which === 'pre' && now.mins >= it.start) continue;
        const late = now.mins - mk.at > 15;
        if (late && mk.which === 'pre') continue;
        // The time is in the key: a rescheduled item is a new reminder, and the old time never fires.
        const key = 'dwt:' + mk.which + ':' + m.id + ':' + it.kind + ':' + it.id + ':' + now.date + ':' + clockText(it.start);
        if (!claim(key, now.date)) continue;
        const when = clockText(it.start);
        const title = it.kind === 'meeting' ? 'Meeting: ' + it.title : 'Scheduled: ' + it.title;
        const body = mk.which === 'pre'
          ? (it.kind === 'meeting' ? 'Your meeting “' + it.title + '” starts at ' + when + ', in ' + (it.start - now.mins) + ' minutes.'
            : 'Your scheduled activity “' + it.title + '” starts at ' + when + ', in ' + (it.start - now.mins) + ' minutes.')
          : (it.kind === 'meeting' ? 'Your meeting “' + it.title + '” is scheduled to start now (' + when + '). Please join or begin the meeting.'
            : 'Your scheduled activity “' + it.title + '” is due to start now (' + when + ').');
        const extra = [it.who ? 'With: ' + it.who : '', it.where ? 'Where: ' + it.where : '', it.link ? 'Link: ' + it.link : ''].filter(Boolean).join(' · ');
        const meta = { kind: it.kind, source: it.source || it.kind, id: it.id, date: now.date, time: when, who: it.who, link: it.link, where: it.where, which: mk.which };
        if (p.inApp) {
          notifyInApp(m.id, { title, body: body + (extra ? '\n' + extra : ''), kind: 'dwt-reminder', view: 'dwt', arg: now.date, meta, tag: key });
          reminderLog({ kind: 'dwt-' + mk.which, channel: 'in-app', userId: m.id, date: now.date, ok: true, message: it.title + ' ' + when });
        }
        if (p.desktop && !late) {
          const r = await pushTo(m.id, { title, body: body + (extra ? ' ' + extra : ''), url: '/?view=dwt', tag: key });
          reminderLog({ kind: 'dwt-' + mk.which, channel: 'push', userId: m.id, date: now.date, ok: r.sent > 0, message: r.why });
        }
        if (p.email && !late) {
          const r = await mailTo(memberEmail(m), title + ' at ' + when, body + (extra ? '\n\n' + extra.split(' · ').join('\n') : '') + '\n\n— BOSS', 'internal');
          reminderLog({ kind: 'dwt-' + mk.which, channel: 'email', userId: m.id, date: now.date, ok: r.ok, message: r.message });
        }
      }
    }
  }
}
/* ---- insurance renewals (Insurance Agency SOP, Phase 5) ----
   A policy in force on the CMS insurance journey has its next premium due
   date on the client (insNextDueDate). The client is emailed 30, 15 and 7
   days before it, on the day, and through the grace period (7, 15 and 30
   days after); the RM gets a BOSS notification with the first one. Each
   is sent once per policy, due date and step, from 10:00 in the firm's day.
   The wording is the firm's "Insurance — renewal premium reminder"
   template, and the firm's email switches hold it like any other letter. */
const INS_REMINDER_DAYS = [30, 15, 7, 0, -7, -15, -30];
const INS_REMINDER_DEFAULT = {
  subject: 'Premium due on {DueDate} — policy {PolicyNo}',
  body: 'Dear {ClientName},\n\nThis is a reminder that the premium of {Premium} on your {Company} policy {PolicyNo} ({Plan}) is due on {DueDate}.\n\nPaying on time keeps your cover in force without a break. If you have already paid, please ignore this note, or send us the receipt and we will update our records.\n\n{Signature}',
};
function dayDiff(from, to) {
  const a = new Date(from + 'T12:00:00Z'), b = new Date(to + 'T12:00:00Z');
  return Math.round((b - a) / 86400000);
}
function addDays(date, n) { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function fmtDay(date) {
  const d = new Date(date + 'T12:00:00Z');
  return isNaN(d) ? date : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
function inr(v) { const n = Number(v); return v && isFinite(n) ? '₹' + n.toLocaleString('en-IN') : ''; }
/* Which reminder is due today for a premium `left` days away, or null. */
function insReminderStep(left) {
  if (left > INS_REMINDER_DAYS[0] || left < INS_REMINDER_DAYS[INS_REMINDER_DAYS.length - 1]) return null;
  for (let i = 0; i < INS_REMINDER_DAYS.length; i++) {
    const step = INS_REMINDER_DAYS[i], next = INS_REMINDER_DAYS[i + 1];
    if (left <= step && (next === undefined || left > next)) return step;
  }
  return null;
}
async function insuranceRenewalReminders(now) {
  if (now.mins < 10 * 60) return;
  const cfg = storeObj('config');
  const held = cfg.mailOutflow === false ? 'Email outflow is switched off'
    : (cfg.mailModuleOff || {}).CMS ? 'Email for CMS is switched off'
    : (cfg.mailTemplatesOff || {}).insRenewalReminder ? 'The renewal reminder template is switched off' : '';
  const tpl = Object.assign({}, INS_REMINDER_DEFAULT, (cfg.mailTemplates || {}).insRenewalReminder || {});
  const firm = (cfg.company || {}).name || '';
  /* The reminders come from the policies the Life, Health and General
     Insurance modules hold — one per policy in force — and never from the
     client record, so a client is not reminded twice for one premium. */
  const policies = storeList('insPolicies');
  let touched = false;
  for (const p of policies) {
    if (!p || p.deletedAt || p.status !== 'Active' || !/^\d{4}-\d{2}-\d{2}$/.test(String(p.insNextDueDate || ''))) continue;
    const c = tickRows('clients', 'id', tickById, p.clientId).find((x) => x && !x.deletedAt);
    if (!c) continue;
    const due = p.insNextDueDate, left = dayDiff(now.date, due);
    const step = insReminderStep(left);
    if (step === null) continue;
    // Kept until a month past the due date, so a step is never sent twice.
    if (!claim('ins-renewal:' + c.id + ':' + (p.insPolicyNo || p.id) + ':' + due + ':' + step, addDays(due, 40))) continue;
    const company = p.insCompany === 'Other' ? (p.insCompanyOther || '') : (p.insCompany || '');
    const vars = { ClientName: c.cmsName || '', Name: c.cmsName || '', PolicyNo: p.insPolicyNo || '', Company: company,
      Plan: p.insPlanName || '', Premium: inr(p.insPremium), DueDate: fmtDay(due), FirmName: firm, Signature: firm };
    const fill = (t) => String(t || '').replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
    const subject = fill(tpl.subject), body = fill(tpl.body);
    const address = ADDRESS_RE.test(String(c.email || '')) ? String(c.email).trim() : '';
    let r;
    if (held) r = { ok: false, held: true, message: held + ' — nothing was sent.' };
    else if (!address) r = { ok: false, message: 'no email address on this client' };
    else r = await mailTo(address, subject, body);
    const when = left > 0 ? left + ' days before' : left === 0 ? 'on the due date' : -left + ' days into the grace period';
    reminderLog({ kind: 'insurance-renewal', channel: 'email', clientId: c.id, date: now.date, due, step, ok: r.ok, message: r.message });
    // On the client's Sent Mail tab and in its insurance history, like a letter sent from the page.
    appendRows('communications', [{ id: 'COM-' + crypto.randomBytes(6).toString('hex'), clientId: c.id, leadId: null, channel: 'Email', direction: 'Outbound',
      status: r.ok ? 'Sent' : r.held ? 'Held' : 'Not Sent', statusNote: r.message || '', subject, body, address,
      at: new Date().toISOString(), by: 'server', module: 'CMS', recordId: c.id, label: 'Insurance Renewal Reminder (automatic)' }]);
    p.history = (Array.isArray(p.history) ? p.history : []).concat([{ at: new Date().toISOString(), by: 'server', step: 'insRenewalAuto',
      label: 'Renewal reminder (' + when + ')', note: (r.ok ? 'Emailed to ' + address : 'Not sent: ' + (r.message || '')) + ' — premium due ' + fmtDay(due) }]);
    touched = true;
    if (step === INS_REMINDER_DAYS[0] && c.rmName) {
      notifyInApp(c.rmName, { title: 'Renewal premium due in 30 days', kind: 'insurance-renewal', view: p.module || 'inslife', arg: p.id,
        body: (c.cmsName || 'A client') + ' — policy ' + (p.insPolicyNo || '') + ', ' + inr(p.insPremium) + ' due ' + fmtDay(due) + '.' });
    }
  }
  if (touched) {
    store.insPolicies = JSON.stringify(policies);
    writeToDisk();
    publishChange(['insPolicies', 'communications'], 'server');
  }
}

/* ---- DJT: the 9 o'clock email ----
   Every morning each person is sent their own day from the Daily Job
   Tracker: what was on their list yesterday and how much of it got done,
   what they wrote as yesterday's learning, breakdown and breakthrough, and
   what is on their list today. It is read the way the DJT page reads it —
   service tasks due, meetings, reviews of their clients, business they
   logged and their DWT blocks — and only ever their own. Sent once a day
   from 09:00 in the firm's time zone, with a BOSS notification beside it.
   Setup › General › "DJT: daily email" turns it off.

   WHEN IT GOES IS SETUP'S (16-12-2026). The 09:00 was written into the code, and nothing stopped a letter
   that could not go at 09:00 from going whenever the server next looked: the reminders were off on the live
   server until the afternoon, and at 17:23 everybody was sent "Good morning — here is your day". Setup ›
   General › "DJT: Send Time" says when (09:00 unless set) and "DJT: Do Not Send After" when a day's letter
   is no longer worth sending (12:00 unless set; empty for no limit): a day missed past it is not sent late.
   The greeting is the one for the hour it actually goes. */
/* A Setup › General setting as the server reads it. Setup saves it in the settings store (settings['general.x']);
   the DJT switches were read from config.general instead, where Setup never writes — so turning the DJT emails
   off in Setup did not stop them (16-12-2026). Setup's value counts; config.general is read when Setup holds
   none, as it always was. */
function generalSetting(name) {
  const s = (storeValue('settings', {}) || {})['general.' + name];
  if (s && typeof s === 'object' && s.value !== undefined && s.value !== null) return s.value;
  return ((storeObj('config').general) || {})[name];
}
function djtMailTimes() {
  const sendAt = generalSetting('djtDailyAt');
  const at = hhmmOk(sendAt) ? minsOf(sendAt) : 9 * 60;
  const lim0 = generalSetting('djtSendUntil');
  const lim = lim0 === undefined ? '12:00' : lim0;
  const until = hhmmOk(lim) && minsOf(lim) > at ? minsOf(lim) : null;
  return { at, until };
}
function greetingAt(mins) { return mins < 12 * 60 ? 'Good morning' : mins < 17 * 60 ? 'Good afternoon' : 'Good evening'; }
const DWT_DJT_OPT_IN_FROM = '2026-11-18';   // as in index.html: a slot made before this was on the DJT without the tickbox
function djtDayWork(memberId, date, startsMonday) {
  const out = [];
  const clientOf = (id) => storeRowById('clients', id);
  const who = (r) => (r.clientId ? nameOfClient(r.clientId) : (r.leadId ? nameOfLead(r.leadId) : (r.withName || '')));
  /* THE MAIL IS THE DJT (29-12-2026). The letter listed every DWT slot and every main DST task due that day; the
     DJT page (djtWork in index.html) lists only what is on the person's DJT. Same rules here now:
     - DST: sub-tasks on their Date of Action (assignedDate, else dueDate), whoever holds the main task while it
       is open — main tasks are not listed (03-12-2026);
     - DWT: only slots with "Add to DJT" ticked (slots made before 18-11-2026, when the choice came in, keep their
       place), and not a slot whose own DST task is already listed;
     - DBT: not an entry whose "Execute DBT" sub-task is already listed. */
  const tasks = storeRows('tasks');
  const taskById = new Map(tasks.filter((t) => t && t.id).map((t) => [t.id, t]));
  const actionDay = (t) => { const v = String(t.assignedDate || t.dueDate || '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    return v.slice(0, 10); };
  const holder = (t, p) => (t.overallStatus === 'Completed' || t.overallStatus === 'Cancelled') ? (t.assignTo || (p && p.assignTo) || '') : ((p && !p.deletedAt && p.assignTo) || t.assignTo || '');
  const hhmm = (x) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(x || '')) ? String(x) : '');
  const dstHere = new Set(), execHere = new Set();
  tasks.forEach((t) => {
    if (!t || t.deletedAt || !t.parentTaskId || actionDay(t) !== date) return;
    const p = taskById.get(t.parentTaskId);
    if (p && p.deletedAt) return;
    if (holder(t, p) !== memberId) return;
    const a = hhmm(t.taskTime), b = hhmm(t.taskEndTime);
    dstHere.add(t.id); if (t.dbtEntryId) execHere.add(t.dbtEntryId);
    out.push({ src: 'DST', title: t.description || t.taskType || t.id,
      detail: ['Sub-task of ' + ((p && (p.description || p.taskType)) || 'a task'), who(t)].filter(Boolean).join(' · '), time: a && b ? a + '–' + b : a,
      status: t.overallStatus || 'Not Started', done: t.overallStatus === 'Completed', cancelled: t.overallStatus === 'Cancelled' });
  });
  storeRows('meetings').forEach((m) => {
    if (!m || m.deletedAt || m.scheduledDate !== date || !meetingPeopleIds(m).includes(memberId)) return;
    const at = clockMins(m.scheduledTime);
    const org = m.assignTo || m.createdBy, end = meetingEndText(m);
    const others = meetingPeopleIds(m).filter((id) => id !== org).map(memberName).filter(Boolean)
      .concat(Array.isArray(m.attendeesExternal) ? m.attendeesExternal : []);
    out.push({ src: m.isArc ? 'ARC' : 'Meeting', title: m.subject || m.meetingType || 'Meeting',
      detail: [m.meetingType, who(m), org && org !== memberId ? 'Organizer: ' + memberName(org) : '', others.length ? 'Attendees: ' + others.join(', ') : '',
        m.agenda ? 'Agenda: ' + String(m.agenda).split(/\n/)[0].slice(0, 80) : ''].filter(Boolean).join(' · '),
      time: at === null ? '' : clockText(at) + (end ? '–' + end : ''), status: m.status || 'Scheduled', done: m.status === 'Completed', cancelled: m.status === 'Cancelled' });
  });
  storeRows('reviews').forEach((r) => {
    if (!r || r.deletedAt || r.meetingDate !== date) return;
    const c = clientOf(r.clientId);
    if (!c || c.rmName !== memberId) return;
    const closed = /^closed$/i.test(String(r.rmsStatus || ''));
    out.push({ src: 'RMS', title: r.reviewType || 'Portfolio Review', detail: c.cmsName || '', status: closed ? 'Completed' : 'Open', done: closed, cancelled: false });
  });
  storeRows('businessEntries').forEach((b) => {
    if (!b || b.deletedAt || b.createdBy !== memberId || String(b.createdAt || '').slice(0, 10) !== date || execHere.has(b.id)) return;
    out.push({ src: 'DBT', title: (b.productCategory || 'Business') + (b.amount ? ' — ' + inr(b.amount) : ''), detail: [b.transactionType, who(b)].filter(Boolean).join(' · '),
      status: b.status || 'Not Started', done: b.status === 'Completed', cancelled: false });
  });
  storeRows('workActivities').forEach((a) => {
    if (!a || a.deletedAt || a.userId !== memberId || !activityOccursOn(a, date, startsMonday)) return;
    if (!(a.addToDjt === true || (a.addToDjt !== false && a.createdAt && String(a.createdAt) < DWT_DJT_OPT_IN_FROM))) return;
    if (a.dstTaskId && dstHere.has(a.dstTaskId)) return;
    const at = clockMins(a.plannedStart);
    const done = activityDoneOn(a, date);
    /* (09-12-2026) The day's Actual Work names the job, as on the week (dwtShownTitle in the page). */
    const planned = a.title || a.activityType || 'Activity';
    const work = activityActualWork(a, date);
    out.push({ src: 'DWT', title: work || planned, detail: [work && work !== planned ? 'Planned: ' + planned : '', a.activityType, who(a)].filter(Boolean).join(' · '),
      time: at === null ? '' : clockText(at), status: done ? 'Completed' : (a.status === 'Cancelled' ? 'Cancelled' : 'Planned'), done, cancelled: a.status === 'Cancelled' });
  });
  return out.sort((x, y) => String(x.time || 'zz').localeCompare(String(y.time || 'zz')));
}
function djtDailyLetter(m, today, startsMonday, greeting) {
  const yday = addDays(today, -1);
  const was = djtDayWork(m.id, yday, startsMonday), now = djtDayWork(m.id, today, startsMonday);
  const entry = storeRows('djtEntries').find((e) => e && e.userId === m.id && e.date === yday) || {};
  if (!was.length && !now.length && !entry.learning && !entry.breakdown && !entry.breakthrough) return null;
  const line = (w) => '  ' + (w.done ? '✓' : w.cancelled ? '✗' : '•') + ' ' + (w.time ? w.time + ' ' : '') + '[' + w.src + '] ' + w.title
    + (w.detail ? ' — ' + w.detail : '') + (w.done || w.cancelled ? '' : ' (' + w.status + ')');
  const doneY = was.filter((w) => w.done), openY = was.filter((w) => !w.done && !w.cancelled);
  const firm = (storeObj('config').company || {}).name || 'BOSS';
  const parts = [(greeting || 'Good morning') + ' ' + (String(m.name || '').split(' ')[0] || '') + ',', '',
    'Here is your day from the Daily Job Tracker.', '',
    'YESTERDAY — ' + fmtDay(yday) + ' (' + doneY.length + ' of ' + was.length + ' done)'];
  if (doneY.length) parts.push('Completed:', ...doneY.map(line));
  if (openY.length) parts.push('Still open — carry these forward in DJT:', ...openY.map(line));
  if (!was.length) parts.push('  Nothing was on your list.');
  const refl = [['Learning', entry.learning], ['Breakdown', entry.breakdown], ['Breakthrough', entry.breakthrough]].filter((x) => x[1]);
  if (refl.length) parts.push('', 'What you wrote:', ...refl.map((x) => '  ' + x[0] + ': ' + String(x[1]).trim()));
  parts.push('', 'TODAY — ' + fmtDay(today) + ' (' + now.length + ' job' + (now.length === 1 ? '' : 's') + ')');
  if (now.length) parts.push(...now.map(line)); else parts.push('  Nothing is on your list yet.');
  const site = process.env.CRM_PUBLIC_URL || '';
  parts.push('', 'Open BOSS' + (site ? ' (' + site.replace(/\/$/, '') + ')' : '') + ' › Operations › DJT to tick off or carry forward.', '', '— ' + firm);
  const look = djtMailLook();
  const html = djtMail.selfLetterHtml({ firstName: String(m.name || '').split(' ')[0] || '', greeting, person: djtPerson(m), was, now, entry,
    ydayLabel: fmtDay(yday), todayLabel: fmtDay(today), firm, logo: look.src, site: site.replace(/\/$/, '') });
  return { subject: 'Your day: ' + now.length + ' job' + (now.length === 1 ? '' : 's') + ' today · ' + doneY.length + ' of ' + was.length + ' done yesterday',
    body: parts.join('\n'), html: { html, text: parts.join('\n'), inline: look.inline },
    today: now.length, doneY: doneY.length, totalY: was.length, openY: openY.length, was, now, entry };
}
/* ---- the DJT letters' look and the people in them (09-12-2026) ----
   The logo goes inside the mail (cid:) when it is an uploaded image, so Gmail and Outlook show it without
   fetching anything; a logo kept as a web address is linked. A very large upload is left out (the
   firm's name stands in its place) rather than making every morning letter heavy. */
const djtMail = require('./djt-mail');
function djtMailLook() {
  const logo = String(branding().logo || '');
  const m = /^data:(image\/(?:png|jpeg|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(logo);
  if (m && m[2].length < 400 * 1024) return { src: 'cid:boss-logo', inline: [{ cid: 'boss-logo', contentType: m[1], content: m[2].replace(/\s/g, '') }] };
  if (/^https:\/\//.test(logo)) return { src: logo, inline: [] };
  return { src: '', inline: [] };
}
/* A person's reporting managers: managerIds (the first is the primary), or the older parentUserId. */
function djtManagerIds(t) {
  const ids = Array.isArray(t.managerIds) && t.managerIds.length ? t.managerIds : (t.parentUserId ? [t.parentUserId] : []);
  return ids.filter((id) => id && id !== t.id);
}
/* A person's department, as named in Setup › Departments (the first, when there are several), or the
   older free-text department. */
function djtDepartment(t) {
  const all = (storeObj('config').departments) || [];
  const ids = Array.isArray(t.departments) ? t.departments : [];
  const name = ids.map((id) => (all.find((d) => d && d.id === id) || {}).name).filter(Boolean)[0] || t.department || '';
  return String(name).trim() || 'No department';
}
function djtPerson(t) {
  const team = storeRows('team');
  const boss = team.find((x) => x && x.id === djtManagerIds(t)[0]);
  return { name: t.name || '', designation: t.designation || t.role || '', department: djtDepartment(t), manager: boss ? boss.name || '' : '' };
}
/* Everybody below a manager in the reporting line, directly or further down — through every manager a
   person reports to, and safe against a loop in the line. */
function djtReportsUnder(managerId) {
  const team = storeRows('team').filter((t) => t && t.id && !t.deletedAt);
  const out = new Set(), queue = [managerId];
  while (queue.length) {
    const cur = queue.shift();
    team.forEach((t) => {
      if (t.id === managerId || out.has(t.id) || djtManagerIds(t).indexOf(cur) < 0) return;
      out.add(t.id); queue.push(t.id);
    });
  }
  return out;
}
/* A manager's team letters: one per department of the people below them who have a DJT day to report. */
function djtTeamLetters(manager, letters, today, greeting) {
  const under = djtReportsUnder(manager.id);
  if (!under.size) return [];
  const byDept = new Map();
  activeMembers().forEach((t) => {
    if (!under.has(t.id) || !letters.has(t.id)) return;
    const p = djtPerson(t), L = letters.get(t.id);
    if (!byDept.has(p.department)) byDept.set(p.department, []);
    byDept.get(p.department).push({ person: p, was: L.was, now: L.now, entry: L.entry });
  });
  const firm = (storeObj('config').company || {}).name || 'BOSS';
  const site = (process.env.CRM_PUBLIC_URL || '').replace(/\/+$/, '');
  const look = djtMailLook();
  return [...byDept.keys()].sort((a, b) => a.localeCompare(b)).map((department) => {
    const people = byDept.get(department).sort((a, b) => a.person.name.localeCompare(b.person.name));
    const d = { firstName: String(manager.name || '').split(' ')[0] || '', greeting, department, people, firm, logo: look.src, site,
      ydayLabel: fmtDay(addDays(today, -1)), todayLabel: fmtDay(today) };
    const done = people.reduce((n, p) => n + p.was.filter((w) => w.done).length, 0), planned = people.reduce((n, p) => n + p.was.length, 0);
    return { department, count: people.length,
      subject: 'Team DJT · ' + department + ': ' + done + ' of ' + planned + ' done yesterday · ' + people.length + ' ' + (people.length === 1 ? 'person' : 'people'),
      text: djtMail.teamLetterText(d), html: djtMail.teamLetterHtml(d), inline: look.inline };
  });
}
/* The letters are worked out once a day: after a pass that went through everybody, later ticks that day
   do nothing — unless the active team has changed since (somebody added), when it runs again; the ledger
   (claim) still keeps anybody from getting a letter twice. It used to work out every letter every 30 s,
   all day, to find each one already sent (15-12-2026). */
let djtSwept = { date: '', team: '' };
async function djtDailyEmails(now) {
  const when = djtMailTimes();
  if (now.mins < when.at) return;
  if (when.until !== null && now.mins >= when.until) return;      // too late for today's letter: it is not sent late
  const teamSig = activeMembers().map((m) => m.id).sort().join(',');
  if (djtSwept.date === now.date && djtSwept.team === teamSig) return;
  await djtDailyEmailsNow(now);
  djtSwept = { date: now.date, team: teamSig };
}
async function djtDailyEmailsNow(now) {
  const cfg = storeObj('config');
  if (generalSetting('djtDailyEmail') === false) return;
  const held = cfg.mailOutflow === false ? 'Email outflow is switched off' : '';
  const startsMonday = ((cfg.general || {}).weekStartsOn) !== 'Sunday';
  const letters = new Map();
  for (const m of activeMembers()) {
    /* Already sent today: the letter is not worked out again. It used to be, for every person on
       every tick from 09:00 to midnight, only to be thrown away at the claim below (15-12-2026). */
    if (reminders.sent['djt-daily:' + m.id + ':' + now.date]) continue;
    const letter = djtDailyLetter(m, now.date, startsMonday, greetingAt(now.mins));
    if (!letter) continue;
    letters.set(m.id, letter);
    if (!claim('djt-daily:' + m.id + ':' + now.date, now.date)) continue;
    notifyInApp(m.id, { title: letter.subject, kind: 'djt-daily', view: 'djt', arg: now.date,
      body: letter.today + ' on today\'s list; yesterday ' + letter.doneY + ' of ' + letter.totalY + ' done' + (letter.openY ? ', ' + letter.openY + ' still open' : '') + '.' });
    const address = memberEmail(m);
    const r = held ? { ok: false, message: held + ' — nothing was sent.' } : await mailTo(address, letter.subject, letter.body, 'internal', letter.html);
    reminderLog({ kind: 'djt-daily', channel: 'email', userId: m.id, date: now.date, ok: r.ok, message: r.message || (address ? '' : 'no email address') });
  }
  /* TEAM LETTERS (09-12-2026). A manager is also sent the day of the people below them in the reporting
     line — directly or further down — one email per department. Setup › General › "DJT: team report
     email" turns these off without touching the personal letters. */
  if (generalSetting('djtTeamEmail') === false) return;
  for (const m of activeMembers()) {
    let team;
    try { team = djtTeamLetters(m, letters, now.date, greetingAt(now.mins)); } catch (e) { console.error('DJT team letter', e.message); continue; }
    for (const t of team) {
      if (!claim('djt-team:' + m.id + ':' + t.department.toLowerCase() + ':' + now.date, now.date)) continue;
      const address = memberEmail(m);
      const r = held ? { ok: false, message: held + ' — nothing was sent.' } : await mailTo(address, t.subject, t.text, 'internal', { html: t.html, text: t.text, inline: t.inline });
      reminderLog({ kind: 'djt-team', channel: 'email', userId: m.id, date: now.date, department: t.department, people: t.count, ok: r.ok, message: r.message || (address ? '' : 'no email address') });
    }
  }
}

let reminderRunning = false;
let lastTick = null;   // when the last tick ran and how long it took, for /api/load-stats
async function reminderTick(at) {
  if (reminderRunning) return;           // one tick at a time: a slow mail server must not overlap the next
  reminderRunning = true;
  tickMemo = new Map();
  const t0 = Date.now();
  try {
    const now = bizNow(at);
    await attendanceReminders(now);
    await lateArrivalAlerts(now, process.env.CRM_REMINDERS === 'manual');
    await dwtReminders(now);
    await insuranceRenewalReminders(now);
    await djtDailyEmails(now);
  } catch (e) { console.error('reminders:', e && e.message || e); }
  finally {
    notifyFlushNow();
    tickMemo = null;                     // nothing parsed is kept between ticks
    appendCache.clear();
    lastTick = { at: new Date().toISOString(), ms: Date.now() - t0 };
    remindersWrite(); reminderRunning = false;
  }
}
if (process.env.CRM_REMINDERS !== 'off' && process.env.CRM_REMINDERS !== 'manual') {
  setTimeout(() => reminderTick(), 5000);
  setInterval(() => reminderTick(), 30000).unref();
}
/* The test suites run with CRM_REMINDERS=manual: no timer, and a tick is
   run on request at a time of their choosing. Never available otherwise. */
if (process.env.CRM_REMINDERS === 'manual') {
  app.post('/api/reminders/run', checkApiKey, async (req, res) => {
    await reminderTick(req.body && req.body.at);
    res.json({ ok: true, log: reminders.log.slice(-50) });
  });
}

/* The page's side of push: the public key, and this device's subscription. */
app.get('/api/push/key', (req, res) => res.json({ publicKey: VAPID.publicKey }));
app.post('/api/push/subscribe', checkApiKey, (req, res) => {
  const member = memberOfUser(signedInUser(req));
  if (!member) return res.status(403).json({ error: 'this account is not linked to a team member' });
  const s = req.body && req.body.subscription;
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth)
    return res.status(400).json({ error: 'that is not a push subscription' });
  const list = (reminders.subs[member.id] || []).filter((x) => x.endpoint !== s.endpoint);
  list.push({ endpoint: s.endpoint, keys: { p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) }, at: new Date().toISOString() });
  reminders.subs[member.id] = list.slice(-10);
  remindersWrite();
  res.json({ ok: true, devices: reminders.subs[member.id].length });
});
app.post('/api/push/unsubscribe', checkApiKey, (req, res) => {
  const member = memberOfUser(signedInUser(req));
  if (!member) return res.status(403).json({ error: 'this account is not linked to a team member' });
  const endpoint = req.body && req.body.endpoint;
  reminders.subs[member.id] = (reminders.subs[member.id] || []).filter((x) => endpoint && x.endpoint !== endpoint);
  remindersWrite();
  res.json({ ok: true, devices: reminders.subs[member.id].length });
});
/* What went out: your own, or everybody's for an administrator. */
app.get('/api/reminders/log', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  const member = memberOfUser(user);
  const all = user && user.role === 'admin';
  const rows = reminders.log.filter((r) => all || (member && r.userId === member.id)).slice(-300).reverse();
  res.json({ rows, devices: member ? (reminders.subs[member.id] || []).length : 0, timezone: BUSINESS_TZ, now: bizNow() });
});
/* A TEAM MEMBER'S DJT (17-12-2026). Asked for: "a user see their team member djt and also see the team
   member's team member djt and admin see all". The DJT page is drawn from the record stores, and a
   manager whose access scope is "own" is not sent their team's tasks, meetings, reviews or business —
   so a report's day showed empty. This sends, for one person below the asker in the reporting line
   (any manager mapping, every level down) and for the days asked, only the rows that day is drawn from,
   with clients and leads reduced to their names. Admins and scope "all" already hold everything. */
function djtBelow(managerId) {
  const team = storeRows('team'), out = new Set(), queue = [managerId], seen = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    team.forEach((t) => { if (t && t.id && t.id !== managerId && !out.has(t.id) && djtManagerIds(t).includes(id)) { out.add(t.id); queue.push(t.id); } });
  }
  return out;
}
app.get('/api/djt/rows', checkApiKey, (req, res) => {
  const user = signedInUser(req);
  const v = access.viewer(user);
  const target = String(req.query.user || '');
  const day = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : '');
  const from = day(req.query.from), to = day(req.query.to);
  if (!target || !from || !to || to < from || addDays(from, 7) < to) return res.status(400).json({ error: 'user, from and to (at most a week) are needed' });
  if (!v.full) {
    if (!v.m || v.none) return res.status(403).json({ error: 'Not signed in as a team member.' });
    /* or somebody an administrator granted them sight of (Setup › Data Access & Visibility, 22-12-2026) */
    if (target !== v.m.id && !djtBelow(v.m.id).has(target) && !(v.granted && v.granted.has(target)))
      return res.status(403).json({ error: 'That person does not report to you, and you have not been given access to their data.' });
    if (!access.can(v, 'DST', 'view')) return res.status(403).json({ error: 'No access to the Daily Job Tracker.' });
  }
  const lo = addDays(from, -1), hi = addDays(to, 1);
  const inDays = (d) => !!d && d >= from && d <= to, near = (d) => !!d && d >= lo && d <= hi;
  const tasks = [], parents = new Map();
  storeRows('tasks').forEach((t) => {
    if (!t || t.deletedAt || !t.parentTaskId || !near(String(t.assignedDate || t.dueDate || '').slice(0, 10))) return;
    const p = storeRowById('tasks', t.parentTaskId);
    if (t.assignTo !== target && !(p && p.assignTo === target)) return;
    tasks.push(t);
    if (p) parents.set(String(p.id), p);
  });
  const meetings = storeRows('meetings').filter((m) => m && !m.deletedAt && inDays(m.scheduledDate) && meetingPeopleIds(m).includes(target));
  const reviews = storeRows('reviews').filter((r) => r && !r.deletedAt && inDays(r.meetingDate) && (storeRowById('clients', r.clientId) || {}).rmName === target);
  const businessEntries = storeRows('businessEntries').filter((b) => b && !b.deletedAt && b.createdBy === target && near(String(b.createdAt || '').slice(0, 10)));
  const hrLearning = storeRows('hrLearning').filter((r) => r && r.userId === target && inDays(r.date));
  const cids = new Set(), lids = new Set();
  [].concat(tasks, Array.from(parents.values()), meetings, reviews, businessEntries).forEach((r) => { if (r.clientId) cids.add(String(r.clientId)); if (r.leadId) lids.add(String(r.leadId)); });
  const clients = Array.from(cids).map((id) => storeRowById('clients', id)).filter(Boolean).map((c) => ({ id: c.id, cmsName: c.cmsName, rmName: c.rmName, branch: c.branch }));
  const leads = Array.from(lids).map((id) => storeRowById('leads', id)).filter(Boolean).map((l) => ({ id: l.id, firstName: l.firstName, lastName: l.lastName }));
  res.set('Cache-Control', 'no-store').json({ user: target, from, to,
    rows: { tasks: tasks.concat(Array.from(parents.values())), meetings, reviews, businessEntries, hrLearning, clients, leads } });
});
/* Attendance as the server sees it today, for the page to check itself against. */
app.get('/api/attendance/today', checkApiKey, (req, res) => {
  const member = memberOfUser(signedInUser(req));
  // An account with no team member behind it has no attendance to answer for.
  if (!member) return res.json({ member: false });
  const now = bizNow();
  const cfg = hrConfigNow();
  const rec = hrDayRecord(member.id, now.date);
  const leave = hrApprovedLeave(member.id, now.date);
  res.json({ userId: member.id, date: now.date, time: now.hhmm, punchedIn: hrEverIn(rec), open: !!hrOpen(rec),
    leave: leave ? { type: leave.type || '', half: hrLeaveIsHalf(leave, cfg) } : null, closed: hrClosedWhy(now.date, cfg) });
});

// Serve the CRM itself — one process, one command, no separate static host needed.
/* The page and its scripts, compressed once per version of each file and
   kept: the page alone is 6 MB, about a sixth of that compressed. Revalidated
   on every load as before (max-age=0 + ETag), so a deploy is picked up at once. */
/* THE PAGE KNOWS WHICH BUILD IT IS (19-11-2026).

   A page used to ask the server which build it was (/api/build) after it
   opened. A copy of an older page — restored by the browser from its cache,
   or one whose first ask failed — asked, got today's answer, and its saves
   went through as current: old code, including the clash question an older
   build still asked ("yours: blank"), writing over today's. Now the build is
   written into the page as it is sent. An old copy carries its old build,
   its saves are refused as outdated, and what it changed is sent after a
   reload. The page is never used from cache without asking (no-cache). */
const pageCache = { key: '', raw: null, gz: null };
function stampedPage(cb) {
  const file = path.join(PUBLIC_DIR, 'index.html');
  fs.stat(file, (err, st) => {
    if (err) return cb(err);
    const key = BUILD_ID + '-' + st.size + '-' + Math.round(st.mtimeMs);
    if (pageCache.key === key) return cb(null, pageCache);
    fs.readFile(file, 'utf8', (e2, html) => {
      if (e2) return cb(e2);
      const stamp = '<script>window.CRM_BUILD=' + JSON.stringify(BUILD_ID) + ';window.CRM_BUILD_STAMPED=true;</script>';
      let out = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + stamp) : stamp + html;
      out = versionAssetUrls(out);
      const raw = Buffer.from(out, 'utf8');
      zlib.gzip(raw, { level: 9 }, (e3, gz) => {
        if (e3) return cb(e3);
        Object.assign(pageCache, { key, raw, gz, br: null, tag: 'W/"p-' + key.replace(/[^\w-]/g, '') + '"' });
        /* The brotli copy takes some seconds at its best setting; it is made in the background and served
           from when it is ready — gzip until then. */
        zlib.brotliCompress(raw, brotliOpts(11, raw.length), (e4, br) => { if (!e4 && pageCache.key === key) pageCache.br = br; });
        cb(null, pageCache);
      });
    });
  });
}
/* THE PAGE'S OWN SCRIPTS ARE ASKED FOR ONCE PER VERSION (09-12-2026). Each of the ~20 script and style
   files the page loads was asked about again on every open (max-age=0), one round trip each before
   anything ran. The page now names each with its version (?v=size-mtime), and a named version is kept by
   the browser for a year: a deploy that changes a file changes its name, so it is fetched at once. */
const assetVersions = new Map();
function assetVersion(rel) {
  try {
    const file = path.join(PUBLIC_DIR, rel);
    if (file.indexOf(PUBLIC_DIR + path.sep) !== 0) return '';
    const st = fs.statSync(file);
    return st.isFile() ? st.size.toString(36) + '-' + Math.round(st.mtimeMs).toString(36) : '';
  } catch (e) { return ''; }
}
function versionAssetUrls(html) {
  return html.replace(/(<script\b[^>]*\bsrc="|<link\b[^>]*\bhref=")\/([A-Za-z0-9_\/.-]+\.(?:js|css))"/g, (m, pre, rel) => {
    if (rel === 'config.js') return m;                // written per sign-in, never kept
    const v = assetVersion(rel);
    if (v) assetVersions.set('/' + rel, v);
    return v ? pre + '/' + rel + '?v=' + v + '"' : m;
  });
}
function sendPage(req, res, next) {
  stampedPage((err, pg) => {
    if (err) return next(err);
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', pg.tag);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.get('If-None-Match') === pg.tag) { res.status(304); return res.end(); }
    const br = pg.br && acceptsBrotli(req), gz = !br && acceptsGzip(req), body = br ? pg.br : gz ? pg.gz : pg.raw;
    if (br) res.setHeader('Content-Encoding', 'br');
    else if (gz) res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', body.length);
    res.status(200);
    return req.method === 'HEAD' ? res.end() : res.end(body);
  });
}
/* SKILL DEVELOPMENT CENTER (01-12-2026, taken from the FreedomLifex build):
   courses with per-course access, thumbnails and covers, the graded course
   assignment (skill-center-server.js), and its training-video library
   (lms-videos.js). No S3 here: videos and images are kept on the server's
   disk and streamed with byte ranges. They are kept in MEDIA_ROOT, NOT in the
   data folder: every deploy copies the data folder whole and keeps twenty
   copies (deploy/boss-finowise/autodeploy.sh), which training videos of a GB
   each would fill the disk with. On the server the data folder is
   /home/finowise-b2c/data, so the videos go to /home/finowise-b2c/media.
   CRM_MEDIA_DIR sets the place outright. */
const MEDIA_ROOT = process.env.CRM_MEDIA_DIR
  || (path.basename(path.dirname(DB_FILE)) === 'data' ? path.join(path.dirname(path.dirname(DB_FILE)), 'media') : path.join(path.dirname(DB_FILE), 'media'));
var sdcServer = require('./skill-center-server').install({ app, checkApiKey, signedInUser, storeList, storeValue,
  dataDir: MEDIA_ROOT, s3: null, cluster: null, preload: null, putList, writeToDisk,
  // Lesson videos kept in OneDrive play through the Microsoft 365 connection (Setup → Connections).
  microsoft: () => { const c = connections.outlook; return c ? { config: c.config || {}, secrets: c.secrets || {}, enabled: !!c.enabled } : null; } });
/* CLIENT DOCUMENTS IN ONEDRIVE (08-12-2026): CIF documents are stored in the firm's OneDrive, one folder
   per client; BOSS keeps only the notes (client-docs-server.js). A file OneDrive cannot take at once waits
   in MEDIA_ROOT/client-docs-queue (outside the data folder, so never copied into the deploy backups). */
var clientDocs = require('./client-docs-server').install({ app, checkApiKey, signedInUser, store, storeList, storeValue, putList, writeToDisk,
  publishChange, access, queueDir: process.env.CRM_DOCS_QUEUE_DIR || path.join(MEDIA_ROOT, 'client-docs-queue'),
  microsoft: () => { const c = connections.outlook; return c ? { config: c.config || {}, secrets: c.secrets || {}, enabled: !!c.enabled } : null; } });
/* BACKUP & RECOVERY TO ONEDRIVE (01-01-2027): nightly encrypted backups of the whole system in the firm's OneDrive,
   through the same Microsoft 365 connection; restore in place or on a new server (backup-server.js, backup-core.js,
   scripts/boss-restore.js). */
var backupServer = require('./backup-server').install({ app, checkApiKey, signedInUser, getStore: () => store, storeList, putList, writeToDisk, publishChange,
  usersDb, listUsers, access, dbFile: DB_FILE, usersDbFile: USERS_DB_FILE, mediaRoot: MEDIA_ROOT, buildId: BUILD_ID, sendMail,
  freezeWrites, writesFrozen: () => diskFrozen,
  microsoft: () => { const c = connections.outlook; return c ? { config: c.config || {}, secrets: c.secrets || {}, enabled: !!c.enabled } : null; } });
require('./lms-videos').install({ app, express, checkApiKey, signedInUser, storeList, store, writeToDisk, writeHistory, publishChange,
  isPartnerSide: () => false, s3: null, dataDir: MEDIA_ROOT }).useSkillCenter(sdcServer);
/* OPTION C+ RIYA INTEGRATION BRIDGE:
   Exposes unified access.js-scoped /api/internal/ria/* direct business data APIs,
   fixes missing POST /api/clients/pan-match, and proxies /api/ria/v1/* to the single
   RIYA Master Gateway (127.0.0.1:8000) with HMAC user assertions. Leaves Employee Chat & Calls untouched. */
const bossRiyaBridgeMod = require('./boss-riya-bridge');
bossRiyaBridgeMod.mount(app, {
  store, access, findUserById, signedInUser, checkApiKey,
  riaEngineCall, RiaBuiltin, sdcServer, baseDir: __dirname,
  writeHistory, publishChange,
  readStoreArr: storeList,
  writeStoreArr: putList,
  bookAum: require('./public/book-aum'),
  attendanceGuard, attendanceRulesGuard, bizNow, hrConfigNow,
  getServerPort: () => PORT,
});
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const p = req.path;
  if (p === '/' || p === '/index.html' || (!/\.[a-z0-9]+$/i.test(p) && !/^\/api\//.test(p))) return sendPage(req, res, next);
  next();
});
const gzFiles = new Map();
/* A file asked for by the version the page named is kept by the browser; any other ask is checked again. */
function assetCacheHeader(req) {
  const v = req.query && req.query.v;
  return v && assetVersions.get(req.path) === v ? 'public, max-age=31536000, immutable' : 'public, max-age=0';
}
app.use((req, res, next) => {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || !acceptsGzip(req)) return next();
  const p = req.path;
  if (!/\.(js|css)$/i.test(p)) return next();
  let file;
  try { file = path.join(PUBLIC_DIR, decodeURIComponent(p)); } catch (e) { return next(); }
  if (file.indexOf(PUBLIC_DIR + path.sep) !== 0) return next();
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return next();
    const tag = 'W/"gz-' + st.size.toString(16) + '-' + Math.round(st.mtimeMs).toString(16) + '"';
    const type = /\.html$/i.test(file) ? 'text/html; charset=utf-8' : /\.css$/i.test(file) ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', assetCacheHeader(req));
    res.setHeader('ETag', tag);
    if (req.get('If-None-Match') === tag) { res.status(304); return res.end(); }
    const wantBr = acceptsBrotli(req);
    const send = (hit) => {
      const br = wantBr && hit.br, body = br ? hit.br : hit.gz;
      res.setHeader('Content-Type', type); res.setHeader('Content-Encoding', br ? 'br' : 'gzip'); res.setHeader('Content-Length', body.length);
      res.status(200); return req.method === 'HEAD' ? res.end() : res.end(body);
    };
    const hit = gzFiles.get(file);
    if (hit && hit.tag === tag) return send(hit);
    fs.readFile(file, (e2, buf) => {
      if (e2) return next();
      zlib.gzip(buf, { level: 9 }, (e3, gz) => {
        if (e3) return next();
        const entry = { tag, gz, br: null };
        gzFiles.set(file, entry);
        zlib.brotliCompress(buf, brotliOpts(11, buf.length), (e4, br) => { if (!e4) entry.br = br; });
        send(entry);
      });
    });
  });
});
app.use(express.static(PUBLIC_DIR));
app.get('/*splat', (req, res, next) => sendPage(req, res, next));

const HOST = process.env.HOST || '0.0.0.0'; // in production bind to 127.0.0.1 so only nginx can reach it
repairFqOnLeads();
try { if (mergeDuplicateReviews()) writeToDisk(); } catch (e) { console.error('Merging duplicate reviews failed:', e && e.message); }
try { if (restoreDwtRemoved()) writeToDisk(); } catch (e) { console.error('Restoring DWT items failed:', e && e.message); }
try { if (restoreConversionHistory()) writeToDisk(); } catch (e) { console.error('Restoring conversion history failed:', e && e.message); }
try { if (settleDeleteDecisions()) writeToDisk(); } catch (e) { console.error('Settling delete decisions failed:', e && e.message); }
try { reonboardApply(); } catch (e) { console.error('Re-onboarding failed:', e && e.message); }
setInterval(() => { try { reonboardApply(); } catch (e) { console.error('Re-onboarding failed:', e && e.message); } }, 30 * 1000).unref();
try { if (mergeBranches()) writeToDisk(); } catch (e) { console.error('Merging branch names failed:', e && e.message); }
deltaLoad();
/* Stopped (a deploy, a restart): a data write under way is let finish — it used to be cut off, and the
   file swap only kept the old one — and the list versions are kept for after the restart. */
let stopping = false;
function stopCleanly(sig) {
  if (stopping) return;
  stopping = true;
  /* Every save is already in data.json or its journal (written as it happens), so stopping at any moment
     loses nothing. data.json is still made whole before exiting, so that the file on its own is complete
     whenever the server is stopped — for older code put back by a rollback, or a copy taken of it alone.
     Given 60 s; if that runs out the journal is replayed at the next start. */
  try { notifyFlushNow(); } catch (e) { console.error('Notifications at stop:', e.message); }
  if (persister) {                      // MySQL: what is in hand is saved there before stopping
    console.log(sig + ': saving to MySQL before stopping');
    try { deltaSave(); } catch (e) { console.error('List versions at stop:', e.message); }
    persister.flushNow(60000).then((ok) => { if (!ok) console.error('mysql: stopping with ' + persister.pendingKeys().length + ' store(s) not saved'); process.exit(0); },
      () => process.exit(1));
    setTimeout(() => process.exit(1), 65000).unref();
    return;
  }
  let gone = false;
  const finish = () => {
    if (gone) return;
    gone = true;
    try { if (JOURNAL_ON && jFd !== null) journalChanges(); } catch (e) { console.error('Journal at stop:', e.message); }
    deltaSave();
    process.exit(0);
  };
  setTimeout(finish, 60000).unref();
  try { compactStore(finish); } catch (e) { console.error('Writing data.json at stop failed:', e.message); finish(); }
}
process.on('SIGTERM', () => stopCleanly('SIGTERM'));
process.on('SIGINT', () => stopCleanly('SIGINT'));
app.listen(PORT, HOST, () => {
  console.log(`BOSS server running on http://localhost:${PORT}`);
  console.log(persister ? 'Data: MySQL (' + require('./db/mysql').settings(process.env).database + ')' : `Database file: ${DB_FILE}`);
  console.log(API_KEY ? 'API key protection: ENABLED' : 'API key protection: DISABLED (set CRM_API_KEY env var before real deployment)');
});
