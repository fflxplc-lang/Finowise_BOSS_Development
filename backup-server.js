'use strict';
/* =====================================================================
   BACKUP & RECOVERY TO ONEDRIVE (01-01-2027) — Setup › Import / Export & Backup › Backup & Recovery

   Every night (00:00 IST by default) BOSS takes a complete backup and puts it in the firm's OneDrive:
     · every store (clients, team, transactions, folios, AUM/SIP, CRM/CMS/RMS/QMS …, settings, templates),
       taken from memory at one instant — a consistent snapshot, the site does not pause;
     · the sign-in accounts (users.db, copied with SQLite's own VACUUM INTO, consistent);
     · every other file of the data folder (connections, Aadhaar vault, history, SOPs, reminders …);
     · the media folder (training videos, documents waiting for OneDrive) — optional.
   The file is gzip-compressed and AES-256-GCM encrypted (backup-core.js) before it leaves the server; it is built
   in a temporary file that is deleted once uploaded — no backup copy stays on the server.
   Full backups weekly (Sunday by default), differential ones in between (only what changed since the full).
   An upload is good only when OneDrive's QuickXorHash and size of what it stored equal ours; a failed backup is
   retried and the administrators told (BOSS notification and email, each switchable).
   Retention removes expired backups only after a new one has succeeded, and never the newest good full backup,
   a full a kept differential needs, or the last few good ones.
   A recovery test (weekly) downloads the latest backup into a scratch folder, decrypts, extracts and validates it.

   RESTORE replaces the whole system — it does not import into the current data: the chosen backup is downloaded,
   its checksums and encryption checked, extracted into a staging folder and validated (every store parses and has
   the rows recorded, users.db passes SQLite's integrity check, the format is one this BOSS reads). Only then are
   writes frozen, the current data moved aside (kept 7 days), the restored files put in place and the server
   restarted (systemd Restart=always). On start it checks the restored data against the backup; if anything is
   wrong it puts the previous data back and restarts again. A brand-new server restores with
   scripts/boss-restore.js and the recovery key.

   Kept OUTSIDE the data folder and outside every backup (BACKUP_HOME, default /home/finowise-b2c/onedrive-backup):
   secrets.json (the encryption key), state.json (settings and history), temporary and staging folders.
   ===================================================================== */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const core = require('./backup-core');

const IST_MS = 5.5 * 3600 * 1000;
const DEFAULTS = {
  enabled: true, frequency: 'daily', days: [0, 1, 2, 3, 4, 5, 6], time: '00:00',
  incremental: true, fullDay: 0,
  retentionDays: 30, keepMin: 3,
  retry: true, retryTimes: 3, retryGapMin: 15,
  notifyBoss: true, notifyEmail: true, notifyOnSuccess: false, notifyMemberIds: [],
  restoreAccounts: [], manualAccounts: [],
  oneDriveUser: '', folder: 'BOSS Backups', includeMedia: true,
  testEvery: 'weekly', testDay: 0, testTime: '03:00',
};

function install(o) {
  const { app, checkApiKey, signedInUser, getStore, storeList, putList, writeToDisk, publishChange, usersDb, listUsers, access, microsoft } = o;
  const DB_FILE = o.dbFile, DATA_DIR = path.dirname(DB_FILE), MEDIA_ROOT = o.mediaRoot, USERS_DB = o.usersDbFile;
  const HOME = process.env.CRM_BACKUP_DIR || (path.basename(DATA_DIR) === 'data' ? path.join(path.dirname(DATA_DIR), 'onedrive-backup') : path.join(DATA_DIR, 'backup-home'));
  const TICK_MS = Number(process.env.CRM_BACKUP_TICK_MS) || 30000;
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const STATE_FILE = path.join(HOME, 'state.json'), SECRET_FILE = path.join(HOME, 'secrets.json'), MARKER = path.join(HOME, 'restore-pending.json');
  const now = () => new Date().toISOString();
  const ist = (d) => { const t = new Date((d ? new Date(d).getTime() : Date.now()) + IST_MS); return { date: t.toISOString().slice(0, 10), hm: t.toISOString().slice(11, 16), day: t.getUTCDay(), stamp: t.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-') }; };
  const rid = (p) => p + '-' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

  /* ---- state and secrets ---- */
  let state = { settings: {}, history: [], tests: [], restores: [], lastSlot: '', lastTestSlot: '', retry: null };
  try { state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch (e) { /* first run */ }
  const cfg = () => Object.assign({}, DEFAULTS, state.settings || {});
  function saveState() {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  }
  function masterKey() {
    if (process.env.CRM_BACKUP_KEY) return core.textToKey(process.env.CRM_BACKUP_KEY);
    try { return Buffer.from(JSON.parse(fs.readFileSync(SECRET_FILE, 'utf8')).key, 'base64'); } catch (e) { /* made below */ }
    const k = core.newMasterKey();
    fs.writeFileSync(SECRET_FILE, JSON.stringify({ key: k.toString('base64'), createdAt: now(), note: 'BOSS backup encryption key. Never put this file in a backup or in OneDrive.' }), { mode: 0o600 });
    return k;
  }

  /* ---- OneDrive: the Microsoft 365 connection (Setup › Connections) ---- */
  function conf() {
    const c = microsoft && microsoft();
    if (!c || !c.config) return { ok: false, why: 'Microsoft 365 is not connected — Setup › Connections › Microsoft 365 / OneDrive.' };
    const k = c.config, sec = c.secrets || {};
    if (!k.tenantId || !k.clientId || !sec.clientSecret) return { ok: false, why: 'The Microsoft 365 connection is missing its tenant, application or secret (Setup › Connections).' };
    if (!c.enabled) return { ok: false, why: 'The Microsoft 365 connection is switched off (Setup › Connections).' };
    const s = cfg();
    const user = String(s.oneDriveUser || k.backupUser || k.docsUser || k.oneDriveUser || k.userId || '').trim();
    if (!user) return { ok: false, why: 'Say whose OneDrive keeps the backups (Backup & Recovery › Settings › OneDrive account).' };
    return { ok: true, tenant: k.tenantId, client: k.clientId, secret: sec.clientSecret, user, folder: String(s.folder || 'BOSS Backups').trim() || 'BOSS Backups' };
  }
  let gcache = { key: '', g: null };
  function graph() {
    const k = conf(); if (!k.ok) throw new Error(k.why);
    const key = [k.tenant, k.client, k.secret.length, k.user, k.folder].join('|');
    if (gcache.key !== key) gcache = { key, g: core.graphClient(k) };
    return gcache.g;
  }

  /* ---- people: who is told, who may act ---- */
  const accounts = () => { try { return listUsers.all(); } catch (e) { return []; } };
  const teamOf = (acct) => access && access.memberOf ? access.memberOf(acct) : null;
  function recipients() {
    const s = cfg(), team = storeList('team');
    let ids = (s.notifyMemberIds || []).filter(Boolean);
    if (!ids.length) ids = accounts().filter((a) => a.role === 'admin').map((a) => (teamOf(a) || {}).id).filter(Boolean);
    const out = ids.map((id) => team.find((t) => t && t.id === id)).filter(Boolean).map((t) => ({ id: t.id, email: t.email || t.officialEmail || '' }));
    if (!out.length) accounts().filter((a) => a.role === 'admin').forEach((a) => out.push({ id: '', email: a.email }));
    return out;
  }
  function allowed(user, what) {
    if (!user || user.role !== 'admin') return false;
    const list = (cfg()[what === 'restore' ? 'restoreAccounts' : 'manualAccounts'] || []).map(Number);
    return !list.length || list.indexOf(Number(user.id)) >= 0;
  }
  const who = (user) => { const m = user ? teamOf(user) : null; return (m && m.id) || (user && user.email) || 'BOSS'; };
  function audit(by, action, id, details) {
    try {
      const list = storeList('auditLog');
      list.push({ id: 'AUD-' + crypto.randomBytes(3).toString('hex').toUpperCase() + Date.now().toString().slice(-4), at: now(), by, module: 'Backup', recordId: id || '', action,
        details: (details || []).map((d) => ({ field: d[0], oldValue: '', newValue: String(d[1] == null ? '' : d[1]) })) });
      putList('auditLog', list); writeToDisk();
    } catch (e) { console.error('Backup audit:', e.message); }
  }
  function tell(title, body, bad) {
    const s = cfg(), to = recipients();
    if (s.notifyBoss) {
      try {
        const list = storeList('notifications');
        to.filter((r) => r.id).forEach((r) => list.push({ id: 'NTF-' + crypto.randomBytes(3).toString('hex').toUpperCase() + Date.now().toString().slice(-4), at: now(), userId: r.id,
          title, body, view: 'settings', arg: 'backuprecovery', kind: bad ? 'alert' : 'info', by: 'BOSS' }));
        putList('notifications', list); writeToDisk(); if (publishChange) publishChange(['notifications'], 'server');
      } catch (e) { console.error('Backup notification:', e.message); }
    }
    if (s.notifyEmail && o.sendMail) {
      const emails = to.map((r) => r.email).filter(Boolean);
      if (emails.length) try { o.sendMail({ to: emails.join(','), subject: title, body: body + '\n\nSetup › Import / Export & Backup › Backup & Recovery', channel: 'internal' }, null, () => {}); } catch (e) { console.error('Backup mail:', e.message); }
    }
  }

  /* ---- what goes in ---- */
  const dbBase = path.basename(DB_FILE);
  const homeRel = path.relative(DATA_DIR, HOME);
  function skipData(rel, it) {
    const top = rel.split('/')[0];
    if (homeRel && !homeRel.startsWith('..') && (rel === homeRel || rel.startsWith(homeRel + '/'))) return true;
    if (top === dbBase || top.indexOf(dbBase + '.') === 0) return true;                 // data.json, its journal and copies — stores come from memory
    if (/^users\.db(-wal|-shm|-journal)?$/.test(top)) return true;                      // users.db: a consistent copy is added instead
    if (MEDIA_ROOT && path.resolve(DATA_DIR, rel) === path.resolve(MEDIA_ROOT)) return true;
    return /\.tmp$/.test(rel) || top === 'lost+found';
  }
  /* a top-level name in the data folder that a restore replaces: data.json and its journal, users.db, and every
     file the backup takes (not the backup folder, the media folder, temporary files or hand-made data.json copies) */
  function coveredByBackup(name) {
    if (name === dbBase || /^\d+$/.test(name.slice((dbBase + '.journal.').length)) && name.indexOf(dbBase + '.journal.') === 0) return true;
    if (/^users\.db(-wal|-shm|-journal)?$/.test(name)) return true;
    return !skipData(name, null);
  }
  function skipMedia(rel) {
    const abs = path.resolve(MEDIA_ROOT, rel);
    return abs === path.resolve(HOME) || abs.startsWith(path.resolve(HOME) + path.sep) || /\.tmp$/.test(rel);
  }
  async function countRows(snap) {
    const counts = {};
    for (const k of Object.keys(snap)) {
      await new Promise((z) => setImmediate(z));
      try { const v = JSON.parse(snap[k]); counts[k] = Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 1); } catch (e) { /* not json — kept as text */ }
    }
    return counts;
  }
  function appInfo() {
    let pkg = {}; try { pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')); } catch (e) { /* none */ }
    return { name: pkg.name || 'boss', version: pkg.version || '', build: o.buildId || '', node: process.version, format: core.FORMAT };
  }
  const manifestFile = (id) => path.join(HOME, 'manifests', id + '.json');

  /* ---- the one job at a time ---- */
  let job = null;
  const progress = (phase, pct) => { if (job) { job.phase = phase; if (pct !== undefined) job.pct = Math.round(pct * 100); } };
  const hist = (id) => state.history.find((h) => h.id === id);
  const good = () => state.history.filter((h) => h.status === 'Successful' && h.verified);
  const lastGood = () => good().slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;

  async function runBackup(opt) {
    if (job) throw new Error('A ' + job.type + ' is already running.');
    const s = cfg(), t = ist();
    /* a differential backup needs its full backup's list of contents, kept here when that full backup was made */
    const full = good().filter((h) => h.kind === 'full').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    const fullAgeDays = full ? (Date.now() - Date.parse(full.createdAt)) / 86400000 : 1e9;
    const baseOk = full && fs.existsSync(manifestFile(full.id));
    const kind = !opt.forceFull && s.incremental && baseOk && fullAgeDays < 8 && t.day !== Number(s.fullDay) ? 'diff' : 'full';
    const id = rid('BK'), name = 'BOSS-' + t.stamp + '-' + kind + '-' + id.slice(-6) + '.bossbak';
    const h = { id, name, kind, base: kind === 'diff' ? full.id : '', baseName: kind === 'diff' ? full.name : '', createdAt: now(), status: 'In Progress', trigger: opt.trigger, by: opt.by || 'BOSS', attempts: 0 };
    state.history.push(h); saveState();
    job = { type: 'backup', id, phase: 'Preparing', pct: 0, startedAt: h.createdAt };
    const tmpDir = path.join(HOME, 'tmp'); await fsp.mkdir(tmpDir, { recursive: true });
    const out = path.join(tmpDir, name), udb = path.join(tmpDir, id + '-users.db');
    try {
      const master = masterKey();
      const g = graph();
      progress('Taking a consistent snapshot');
      const snap = Object.assign({}, getStore());                          // each store is a string: this is the moment
      try { usersDb.exec("VACUUM INTO '" + udb.replace(/'/g, "''") + "'"); } catch (e) { throw new Error('Could not copy the sign-in database: ' + e.message); }
      const counts = await countRows(snap);
      const plan = Object.keys(snap).sort().map((k) => ({ p: 'store/' + encodeURIComponent(k), kind: 'text', text: snap[k] }));
      const ust = await fsp.stat(udb); plan.push({ p: 'data/users.db', kind: 'file', file: udb, size: ust.size, mtime: Math.floor(ust.mtimeMs) });
      for (const f of await core.walk(DATA_DIR, skipData)) plan.push({ p: 'data/' + f.rel, kind: 'file', file: path.join(DATA_DIR, f.rel), size: f.size, mtime: f.mtime });
      if (s.includeMedia && MEDIA_ROOT && fs.existsSync(MEDIA_ROOT)) for (const f of await core.walk(MEDIA_ROOT, skipMedia)) plan.push({ p: 'media/' + f.rel, kind: 'file', file: path.join(MEDIA_ROOT, f.rel), size: f.size, mtime: f.mtime });
      const base = kind === 'diff' ? JSON.parse(await fsp.readFile(manifestFile(full.id), 'utf8')) : null;
      const header = { id, kind, base: h.base, createdAt: h.createdAt, app: appInfo() };
      progress('Compressing and encrypting', 0);
      const r = await core.writeBackup(out, master, header, core.archive(plan, base, { kind, id, base: h.base, createdAt: h.createdAt, app: appInfo(), counts, includeMedia: !!s.includeMedia, settings: s }, (p) => progress('Compressing and encrypting', p)));
      fsp.unlink(udb).catch(() => {});
      Object.assign(h, { size: r.size, sha256: r.sha256, quickXor: r.quickXor, counts, files: r.manifest.entries.length, included: r.manifest.entries.filter((e) => e.inc).length });
      /* upload, tried again on failure; good only when OneDrive's hash of what it kept equals ours */
      let item = null, lastErr = null;
      for (let a = 1; a <= (s.retry ? 3 : 1); a++) {
        h.attempts = a;
        try {
          progress('Uploading to OneDrive', 0);
          const up = await g.upload(out, name, (p) => progress('Uploading to OneDrive', p));
          progress('Verifying the upload');
          item = await g.item(up.id);
          const qx = item && item.file && item.file.hashes && item.file.hashes.quickXorHash;
          if (!item || Number(item.size) !== r.size) throw new Error('OneDrive holds ' + (item ? item.size : 'nothing') + ' bytes, we sent ' + r.size);
          if (qx && qx !== r.quickXor) throw new Error('OneDrive\u2019s checksum of the upload does not match ours');
          h.verifyNote = qx ? 'Size and QuickXorHash match' : 'Size matches (OneDrive gave no checksum)';
          lastErr = null; break;
        } catch (e) {
          lastErr = e;
          if (item && item.id) await g.remove(item.id).catch(() => {});          // a copy that failed its check does not stay in OneDrive
          item = null; if (a < 3 && s.retry) await new Promise((z) => setTimeout(z, Number(process.env.CRM_BACKUP_RETRY_MS) || 5000 * a)); }
      }
      if (lastErr) throw lastErr;
      const side = { id, name, kind, base: h.base, baseName: h.baseName, createdAt: h.createdAt, size: r.size, sha256: r.sha256, quickXor: r.quickXor, header: r.header, counts, app: appInfo(), files: h.files };
      const sideItem = await g.putSmall(name + '.json', Buffer.from(JSON.stringify(side, null, 1)));
      if (kind === 'full') { await fsp.mkdir(path.dirname(manifestFile(id)), { recursive: true }); await fsp.writeFile(manifestFile(id), JSON.stringify(r.manifest)); }
      Object.assign(h, { status: 'Successful', verified: true, finishedAt: now(), location: { user: g.user, folder: g.path, itemId: item.id, sidecarId: sideItem && sideItem.id, webUrl: item.webUrl || '' } });
      state.retry = null; saveState();
      audit(h.by, 'Backup Completed', id, [['File', name], ['Kind', kind === 'full' ? 'Full' : 'Differential'], ['Size', r.size], ['OneDrive', g.path + '/' + name], ['Verified', h.verifyNote]]);
      if (s.notifyOnSuccess) tell('BOSS backup completed — ' + name, 'A ' + (kind === 'full' ? 'full' : 'differential') + ' backup of ' + (r.size / 1e6).toFixed(1) + ' MB is in OneDrive (' + g.path + ') and verified.');
      await retention().catch((e) => console.error('Backup retention:', e.message));
      return h;
    } catch (e) {
      Object.assign(h, { status: 'Failed', error: String(e.message || e).slice(0, 500), finishedAt: now() });
      const tries = (state.retry && state.retry.count) || 0;
      if (s.retry && opt.trigger !== 'manual' && tries < Number(s.retryTimes)) state.retry = { at: Date.now() + Number(s.retryGapMin) * 60000, count: tries + 1 };
      else state.retry = null;
      saveState();
      audit(h.by, 'Backup Failed', id, [['File', name], ['Why', h.error]]);
      tell('BOSS backup FAILED', 'The backup started ' + t.date + ' ' + t.hm + ' IST did not complete: ' + h.error + (state.retry ? '\n\nIt will be tried again at ' + ist(state.retry.at).hm + ' IST (retry ' + state.retry.count + ' of ' + s.retryTimes + ').' : ''), true);
      throw e;
    } finally {
      job = null;
      fsp.unlink(out).catch(() => {}); fsp.unlink(udb).catch(() => {});     // nothing of the backup stays on the server
    }
  }

  /* ---- retention: only after a backup succeeded; never the newest good full, a full a kept differential needs,
     or the last keepMin good backups ---- */
  async function retention() {
    const s = cfg(), days = Number(s.retentionDays) || 30, keepMin = Math.max(1, Number(s.keepMin) || 3);
    const ok = good().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const keep = new Set(ok.slice(0, keepMin).map((h) => h.id));
    const newestFull = ok.find((h) => h.kind === 'full'); if (newestFull) keep.add(newestFull.id);
    const cut = Date.now() - days * 86400000;
    const expired = ok.filter((h) => !keep.has(h.id) && Date.parse(h.createdAt) < cut);
    const kept = ok.filter((h) => expired.indexOf(h) < 0);
    kept.forEach((h) => { if (h.base) keep.add(h.base); });
    const go = expired.filter((h) => !keep.has(h.id));
    if (!go.length) return 0;
    const g = graph();
    for (const h of go) {
      try {
        await g.remove(h.location.itemId); if (h.location.sidecarId) await g.remove(h.location.sidecarId);
        h.status = 'Deleted'; h.deletedAt = now(); h.deletedBy = 'Retention (' + days + ' days)';
        fsp.unlink(manifestFile(h.id)).catch(() => {});
        audit('BOSS', 'Backup Expired', h.id, [['File', h.name], ['Retention', days + ' days']]);
      } catch (e) { console.error('Backup retention could not delete ' + h.name + ':', e.message); }
    }
    saveState();
    return go.length;
  }

  /* ---- fetching a backup chain back, checked (recovery test, restore) ---- */
  function chainOf(h) {
    if (!h || h.status !== 'Successful') throw new Error('That backup is not a successful one.');
    if (h.kind === 'full') return [h];
    const base = hist(h.base);
    if (!base || base.status !== 'Successful') throw new Error('The full backup this differential one needs (' + (h.baseName || h.base) + ') is not available.');
    return [base, h];
  }
  async function fetchChain(h, dir) {
    const g = graph(), master = masterKey(), files = [];
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const chain = chainOf(h);
    for (let i = 0; i < chain.length; i++) {
      const b = chain[i], f = path.join(dir, b.name);
      progress('Downloading ' + b.name, i / chain.length);
      await g.download(b.location.itemId, f);
      progress('Checking ' + b.name);
      const fh = await core.fileHashes(f);
      if (fh.size !== b.size || fh.sha256 !== b.sha256) throw new Error(b.name + ' from OneDrive does not match its checksum — it is damaged.');
      files.push(f);
    }
    progress('Decrypting and extracting');
    const stage = path.join(dir, 'stage');
    const ex = await core.extractChain(files, master, stage);
    progress('Rebuilding data.json');
    const dataJson = path.join(dir, 'data.json');
    await core.composeDataJson(stage, dataJson);
    progress('Validating');
    const v = await core.validateStaging(stage, ex.manifest);
    JSON.parse(await fsp.readFile(dataJson, 'utf8'));                  // the whole file parses, as BOSS will read it
    for (const f of files) await fsp.unlink(f).catch(() => {});
    return { stage, dataJson, manifest: ex.manifest, header: ex.header, validation: v };
  }
  async function runTest(opt) {
    if (job) throw new Error('A ' + job.type + ' is already running.');
    const h = opt.id ? hist(opt.id) : lastGood();
    if (!h) throw new Error('There is no successful backup to test yet.');
    job = { type: 'recovery test', id: h.id, phase: 'Starting', pct: 0, startedAt: now() };
    const dir = path.join(HOME, 'test-' + Date.now()), t0 = Date.now();
    const rec = { id: rid('RT'), at: now(), backupId: h.id, name: h.name, by: opt.by || 'BOSS' };
    try {
      const r = await fetchChain(h, dir);
      Object.assign(rec, { ok: r.validation.ok, problems: r.validation.problems, stores: Object.keys(r.validation.counts).length, ms: Date.now() - t0 });
    } catch (e) { Object.assign(rec, { ok: false, problems: [String(e.message || e)], ms: Date.now() - t0 }); }
    finally { job = null; fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
    state.tests.push(rec); state.tests = state.tests.slice(-50); saveState();
    audit(rec.by, rec.ok ? 'Recovery Test Passed' : 'Recovery Test Failed', h.id, [['Backup', h.name], ['Result', rec.ok ? 'restorable' : rec.problems.join('; ')]]);
    if (!rec.ok) tell('BOSS recovery test FAILED — ' + h.name, 'The backup could not be restored in the test: ' + rec.problems.join('; '), true);
    return rec;
  }

  /* ---- restore: validated in staging first; then writes frozen, current data aside, restored data in, restart ---- */
  async function moveInto(src, dst) {
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    try { await fsp.rename(src, dst); }
    catch (e) { if (e.code !== 'EXDEV') throw e; await fsp.cp(src, dst, { recursive: true }); await fsp.rm(src, { recursive: true, force: true }); }
  }
  async function runRestore(opt) {
    if (job) throw new Error('A ' + job.type + ' is already running.');
    const h = hist(opt.id);
    job = { type: 'restore', id: opt.id, phase: 'Starting', pct: 0, startedAt: now() };
    const dir = path.join(HOME, 'restore-' + Date.now());
    let safety = '', swapping = false, hasMediaSwap = false;
    try {
      const r = await fetchChain(h, dir);
      if (!r.validation.ok) throw new Error('The backup did not pass validation: ' + r.validation.problems.join('; '));
      progress('Freezing writes');
      await o.freezeWrites();
      safety = path.join(HOME, 'pre-restore-' + ist().stamp + '-' + crypto.randomBytes(3).toString('hex'));
      swapping = true;
      progress('Moving the current data aside');
      /* the current data: data.json and its journal, every other data-folder file the backup covers, users.db */
      const moved = [];
      for (const name of await fsp.readdir(DATA_DIR).catch(() => [])) {
        if (!coveredByBackup(name)) continue;
        await moveInto(path.join(DATA_DIR, name), path.join(safety, 'data', name)); moved.push('data/' + name);
      }
      const hasMedia = !!r.manifest.includeMedia && MEDIA_ROOT;
      hasMediaSwap = !!hasMedia;
      if (hasMedia && fs.existsSync(MEDIA_ROOT)) { await moveInto(MEDIA_ROOT, path.join(safety, 'media')); moved.push('media'); }
      progress('Putting the restored data in place');
      await moveInto(r.dataJson, DB_FILE);
      const sd = path.join(r.stage, 'data');
      for (const name of await fsp.readdir(sd).catch(() => [])) await moveInto(path.join(sd, name), path.join(DATA_DIR, name));
      if (USERS_DB && path.resolve(USERS_DB) !== path.join(DATA_DIR, 'users.db') && fs.existsSync(path.join(DATA_DIR, 'users.db'))) {
        if (fs.existsSync(USERS_DB)) { await moveInto(USERS_DB, path.join(safety, 'users.db')); moved.push('users.db'); }
        await moveInto(path.join(DATA_DIR, 'users.db'), USERS_DB);
      }
      if (hasMedia) { const sm = path.join(r.stage, 'media'); if (fs.existsSync(sm)) await moveInto(sm, MEDIA_ROOT); else await fsp.mkdir(MEDIA_ROOT, { recursive: true }); }
      const marker = { state: 'swapped', id: h.id, name: h.name, at: now(), by: opt.by, safety, moved, counts: r.manifest.counts || {}, users: r.validation.counts['(sign-in accounts)'], hasMedia: !!hasMedia };
      fs.writeFileSync(MARKER, JSON.stringify(marker, null, 1), { mode: 0o600 });
      state.restores.push({ id: rid('RS'), at: marker.at, backupId: h.id, name: h.name, by: opt.by, status: 'Restarting' }); saveState();
      fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      progress('Restarting BOSS on the restored data', 1);
      console.log('RESTORE: ' + h.name + ' is in place; restarting to load it.');
      setTimeout(() => process.exit(0), Number(process.env.CRM_BACKUP_EXIT_MS) || 800);     // systemd (Restart=always) brings BOSS back
      return marker;
    } catch (e) {
      job = null;
      fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      if (swapping) {                              // part-way through the swap: the data as it was goes back before anything else
        try { putBack(safety, hasMediaSwap); console.error('RESTORE failed while swapping (' + e.message + '); the previous data was put back.'); }
        catch (x) { console.error('RESTORE failed while swapping and the previous data could not all be put back from ' + safety + ': ' + x.message); }
      }
      if (o.writesFrozen && o.writesFrozen()) { console.error('RESTORE failed after writes were frozen:', e.message); setTimeout(() => process.exit(1), 300); }
      audit(opt.by, 'Restore Failed', opt.id, [['Backup', h ? h.name : opt.id], ['Why', e.message]]);
      throw e;
    }
  }
  /* The data from before a restore back in place: whatever the restore put in the data folder (and the media folder)
     goes to failed-restore-<time>, then everything kept in <safety> is moved back. */
  function putBack(safety, hasMedia) {
    const failed = path.join(HOME, 'failed-restore-' + Date.now());
    const p = path.join(safety, 'data');
    for (const name of fs.readdirSync(DATA_DIR)) { if (!coveredByBackup(name)) continue; fs.mkdirSync(failed, { recursive: true }); fs.renameSync(path.join(DATA_DIR, name), path.join(failed, name)); }
    if (fs.existsSync(p)) for (const name of fs.readdirSync(p)) fs.renameSync(path.join(p, name), path.join(DATA_DIR, name));
    if (fs.existsSync(path.join(safety, 'users.db')) && USERS_DB) { if (fs.existsSync(USERS_DB)) { fs.mkdirSync(failed, { recursive: true }); fs.renameSync(USERS_DB, path.join(failed, 'users.db.alt')); } fs.renameSync(path.join(safety, 'users.db'), USERS_DB); }
    if (hasMedia && fs.existsSync(path.join(safety, 'media'))) { if (fs.existsSync(MEDIA_ROOT)) { fs.mkdirSync(failed, { recursive: true }); fs.renameSync(MEDIA_ROOT, path.join(failed, 'media')); } fs.renameSync(path.join(safety, 'media'), MEDIA_ROOT); }
  }
  /* On start after a restore: the data BOSS loaded is checked against the backup; if it is wrong, the previous
     data is put back and BOSS restarts on it. */
  (function afterRestore() {
    let m; try { m = JSON.parse(fs.readFileSync(MARKER, 'utf8')); } catch (e) { return; }
    if (m.state !== 'swapped') return;
    const problems = [], st = getStore();
    Object.keys(m.counts || {}).forEach((k) => {
      let n; try { const v = JSON.parse(st[k]); n = Array.isArray(v) ? v.length : (v && typeof v === 'object' ? Object.keys(v).length : 1); } catch (e) { n = 'unreadable'; }
      /* fewer rows than the backup, or unreadable, is data lost; more is BOSS's own start-up adding to a store */
      if (n === 'unreadable' || n === undefined || n < m.counts[k]) problems.push(k + ': ' + (st[k] === undefined ? 'missing' : n + ' rows') + ', the backup had ' + m.counts[k]);
    });
    try {
      const ok = usersDb.prepare('PRAGMA integrity_check').get(); if (Object.values(ok)[0] !== 'ok') problems.push('users.db integrity');
      if (m.users !== undefined && usersDb.prepare('SELECT COUNT(*) AS n FROM users').get().n !== m.users) problems.push('sign-in accounts differ from the backup');
    } catch (e) { problems.push('users.db: ' + e.message); }
    const rs = state.restores.slice().reverse().find((x) => x.backupId === m.id);
    if (!problems.length) {
      m.state = 'done'; m.checkedAt = now(); fs.writeFileSync(MARKER, JSON.stringify(m, null, 1));
      if (rs) { rs.status = 'Completed'; rs.checkedAt = m.checkedAt; } saveState();
      setImmediate(() => {
        /* the audit log is now the backup's own, so this row is the lasting record of the restore: who, when, from what */
        audit(m.by, 'Restore Completed', m.id, [['Backup', m.name], ['Started', m.at + ' by ' + m.by], ['Health check', 'passed — ' + Object.keys(m.counts).length + ' stores match the backup'], ['Previous data kept at', m.safety]]);
        tell('BOSS restored from backup ' + m.name, 'The restore finished and the health checks passed. The data as it was before the restore is kept on the server for 7 days.');
      });
      console.log('RESTORE: health checks passed for ' + m.name);
      return;
    }
    if (!m.safety) {                                            // a new server (scripts/boss-restore.js): nothing to go back to
      m.state = 'check-failed'; m.problems = problems; fs.writeFileSync(MARKER, JSON.stringify(m, null, 1));
      console.error('RESTORE: health checks FAILED on the restored data (' + problems.join('; ') + '). There is no earlier data on this server to go back to.');
      setImmediate(() => tell('BOSS restore health check FAILED — ' + m.name, 'After restoring ' + m.name + ' the data does not match the backup: ' + problems.join('; '), true));
      return;
    }
    console.error('RESTORE: health checks FAILED (' + problems.join('; ') + ') — putting the previous data back');
    m.state = 'rolled-back'; m.problems = problems; m.rolledBackAt = now();
    try {
      putBack(m.safety, m.hasMedia);
    } catch (e) { m.rollbackError = e.message; console.error('RESTORE rollback:', e.message); }
    fs.writeFileSync(MARKER, JSON.stringify(m, null, 1));
    if (rs) { rs.status = 'Rolled back'; rs.problems = problems; } saveState();
    setTimeout(() => process.exit(1), 200);
  })();

  /* ---- the schedule (IST) ---- */
  function dueDay(s, day) {
    if (s.frequency === 'weekly') return day === Number((s.days && s.days.length ? s.days[0] : 0));
    if (s.frequency === 'custom') return (s.days || []).map(Number).indexOf(day) >= 0;
    return true;
  }
  let ticking = false;
  async function tick() {
    if (ticking || job || o.writesFrozen && o.writesFrozen()) return;
    ticking = true;
    try {
      const s = cfg(), t = ist();
      if (state.retry && state.retry.at <= Date.now()) { await runBackup({ trigger: 'retry' }).catch(() => {}); return; }
      /* OneDrive not set up yet: nothing to attempt or report each night (the page says so); the first backup runs
         as soon as it is set up */
      if (s.enabled && dueDay(s, t.day) && t.hm >= s.time && state.lastSlot !== t.date && conf().ok) {
        state.lastSlot = t.date; state.retry = null; saveState();
        await runBackup({ trigger: 'schedule' }).catch(() => {});
        return;
      }
      if (s.testEvery === 'weekly' && t.day === Number(s.testDay) && t.hm >= s.testTime && state.lastTestSlot !== t.date && lastGood()) {
        state.lastTestSlot = t.date; saveState();
        await runTest({ by: 'BOSS' }).catch(() => {});
      }
      /* the data as it was before a restore, and anything a crashed job left, go after 7 days */
      for (const name of await fsp.readdir(HOME).catch(() => [])) {
        if (!/^(pre-restore-|failed-restore-|restore-|test-)/.test(name)) continue;
        const stt = await fsp.stat(path.join(HOME, name)).catch(() => null);
        const limit = /^pre-restore-|^failed-restore-/.test(name) ? 7 * 86400000 : 86400000;
        if (stt && Date.now() - stt.mtimeMs > limit) await fsp.rm(path.join(HOME, name), { recursive: true, force: true }).catch(() => {});
      }
    } finally { ticking = false; }
  }
  /* a backup left "In Progress" by a restart is marked failed */
  state.history.filter((h) => h.status === 'In Progress').forEach((h) => { h.status = 'Failed'; h.error = 'BOSS restarted while this backup was running'; h.finishedAt = now(); });
  fs.rmSync(path.join(HOME, 'tmp'), { recursive: true, force: true });
  saveState();
  if (process.env.CRM_BACKUP !== 'off') setInterval(() => { tick().catch((e) => console.error('Backup schedule:', e.message)); }, TICK_MS).unref();

  /* ---- the API (administrators only) ---- */
  const admin = (req, res, next) => { const u = signedInUser(req); if (u && u.role === 'admin') { req.bkUser = u; return next(); } res.status(403).json({ ok: false, message: 'Only an administrator manages backups.' }); };
  const fail = (res, e, code) => res.status(code || 400).json({ ok: false, message: String(e && e.message || e) });
  function view() {
    const s = cfg(), k = conf(), lg = lastGood();
    let keyIdV = ''; try { keyIdV = core.keyId(masterKey()); } catch (e) { keyIdV = 'unreadable: ' + e.message; }
    let marker = null; try { marker = JSON.parse(fs.readFileSync(MARKER, 'utf8')); } catch (e) { /* none */ }
    return { ok: true, settings: s, connection: k.ok ? { ok: true, user: k.user, folder: k.folder } : { ok: false, why: k.why },
      history: state.history.slice(-300).reverse(), tests: state.tests.slice(-20).reverse(), restores: state.restores.slice(-20).reverse(),
      lastSuccess: lg, job, retry: state.retry, keyId: keyIdV, home: HOME, nextRun: nextRun(s), marker: marker && { state: marker.state, name: marker.name, at: marker.at, problems: marker.problems },
      accounts: accounts().filter((a) => a.role === 'admin').map((a) => ({ id: a.id, email: a.email, member: (teamOf(a) || {}).name || '' })) };
  }
  function nextRun(s) {
    if (!s.enabled) return '';
    for (let d = 0; d < 8; d++) {
      const t = ist(Date.now() + d * 86400000);
      if (!dueDay(s, t.day)) continue;
      if (d === 0 && (state.lastSlot === t.date)) continue;
      return t.date + ' ' + s.time + ' IST';
    }
    return '';
  }
  app.get('/api/backup/status', checkApiKey, admin, (req, res) => res.set('Cache-Control', 'no-store').json(view()));
  app.post('/api/backup/settings', checkApiKey, admin, (req, res) => {
    const b = req.body || {}, s = cfg(), next = {};
    const bool = (k) => { if (k in b) next[k] = !!b[k]; };
    ['enabled', 'incremental', 'retry', 'notifyBoss', 'notifyEmail', 'notifyOnSuccess', 'includeMedia'].forEach(bool);
    if ('frequency' in b) next.frequency = ['daily', 'weekly', 'custom'].indexOf(b.frequency) >= 0 ? b.frequency : 'daily';
    if ('days' in b) next.days = (Array.isArray(b.days) ? b.days : []).map(Number).filter((d) => d >= 0 && d <= 6);
    const hm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : null;
    if ('time' in b) { if (!hm(b.time)) return fail(res, 'The backup time must be HH:MM (24-hour, IST).'); next.time = b.time; }
    if ('testTime' in b && hm(b.testTime)) next.testTime = b.testTime;
    ['fullDay', 'testDay'].forEach((k) => { if (k in b) next[k] = Math.max(0, Math.min(6, Number(b[k]) || 0)); });
    if ('retentionDays' in b) next.retentionDays = Math.max(1, Math.min(3650, Number(b.retentionDays) || 30));
    if ('keepMin' in b) next.keepMin = Math.max(1, Math.min(100, Number(b.keepMin) || 3));
    if ('retryTimes' in b) next.retryTimes = Math.max(0, Math.min(10, Number(b.retryTimes) || 0));
    if ('retryGapMin' in b) next.retryGapMin = Math.max(1, Math.min(720, Number(b.retryGapMin) || 15));
    if ('testEvery' in b) next.testEvery = b.testEvery === 'off' ? 'off' : 'weekly';
    ['oneDriveUser', 'folder'].forEach((k) => { if (k in b) next[k] = String(b[k] || '').trim().slice(0, 200).replace(/[\\:*?"<>|]/g, ''); });
    ['notifyMemberIds'].forEach((k) => { if (k in b) next[k] = (Array.isArray(b[k]) ? b[k] : []).map(String).slice(0, 50); });
    ['restoreAccounts', 'manualAccounts'].forEach((k) => { if (k in b) next[k] = (Array.isArray(b[k]) ? b[k] : []).map(Number).filter(Boolean).slice(0, 50); });
    if (('restoreAccounts' in next || 'manualAccounts' in next) && !allowed(req.bkUser, 'restore')) return fail(res, 'Only an administrator who may restore changes who may restore or back up.', 403);
    const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(s[k]));
    state.settings = Object.assign({}, state.settings, next); gcache = { key: '', g: null }; saveState();
    if (changed.length) audit(who(req.bkUser), 'Backup Settings Changed', 'backup', changed.map((k) => [k, JSON.stringify(next[k])]));
    res.json(view());
  });
  app.post('/api/backup/run', checkApiKey, admin, (req, res) => {
    if (!allowed(req.bkUser, 'manual')) return fail(res, 'You are not one of the administrators allowed to start a backup (Backup & Recovery › Settings).', 403);
    if (job) return fail(res, 'A ' + job.type + ' is already running.', 409);
    const k = conf(); if (!k.ok) return fail(res, k.why);
    runBackup({ trigger: 'manual', by: who(req.bkUser), forceFull: !!(req.body && req.body.full) }).catch(() => {});
    res.json(view());
  });
  app.post('/api/backup/test', checkApiKey, admin, (req, res) => {
    if (job) return fail(res, 'A ' + job.type + ' is already running.', 409);
    runTest({ id: req.body && req.body.id, by: who(req.bkUser) }).catch(() => {});
    res.json(view());
  });
  app.post('/api/backup/check', checkApiKey, admin, async (req, res) => {
    try { const g = graph(); await g.folder(); const items = await g.list(); res.json({ ok: true, message: 'Connected to ' + g.user + '’s OneDrive, folder “' + g.path + '” (' + items.length + ' file(s)).' }); }
    catch (e) { fail(res, e, 502); }
  });
  /* backups already in OneDrive that this server does not know (a new server, or state lost) */
  app.post('/api/backup/refresh', checkApiKey, admin, async (req, res) => {
    try {
      const g = graph(), items = await g.list(), byName = new Map(items.map((x) => [x.name, x]));
      let added = 0, missing = 0;
      for (const x of items.filter((i) => /\.bossbak\.json$/.test(i.name))) {
        const side = await g.readJson(x.id).catch(() => null); if (!side || !side.id) continue;
        const main = byName.get(side.name);
        const known = hist(side.id);
        if (known) { if (main && known.status !== 'Successful' && known.status !== 'Deleted') { /* keep as recorded */ } continue; }
        if (!main) continue;
        const qx = main.file && main.file.hashes && main.file.hashes.quickXorHash;
        const same = Number(main.size) === side.size && (!qx || qx === side.quickXor);
        state.history.push({ id: side.id, name: side.name, kind: side.kind, base: side.base, baseName: side.baseName, createdAt: side.createdAt, status: same ? 'Successful' : 'Failed',
          verified: same, error: same ? undefined : 'The file in OneDrive does not match its catalogue (size or checksum) — it is damaged',
          verifyNote: 'Found in OneDrive: ' + (same ? (qx ? 'size and QuickXorHash match' : 'size matches') : 'does not match'), size: side.size, sha256: side.sha256, quickXor: side.quickXor, counts: side.counts, files: side.files, trigger: 'found in OneDrive',
          location: { user: g.user, folder: g.path, itemId: main.id, sidecarId: x.id, webUrl: main.webUrl || '' } });
        added++;
      }
      state.history.filter((h) => h.status === 'Successful' && h.location && !items.some((i) => i.id === h.location.itemId)).forEach((h) => { h.status = 'Missing in OneDrive'; missing++; });
      state.history.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      saveState();
      res.json(Object.assign(view(), { added, missing }));
    } catch (e) { fail(res, e, 502); }
  });
  /* the file itself, straight from OneDrive (a short-lived address OneDrive signs; nothing passes through BOSS) */
  app.get('/api/backup/download/:id', checkApiKey, admin, async (req, res) => {
    const h = hist(req.params.id);
    if (!h || !h.location) return fail(res, 'No such backup in OneDrive.', 404);
    try {
      const it = await graph().item(h.location.itemId);
      const url = it && it['@microsoft.graph.downloadUrl'];
      if (!url) return fail(res, 'OneDrive did not give a download address for ' + h.name, 502);
      audit(who(req.bkUser), 'Backup Downloaded', h.id, [['File', h.name]]);
      res.redirect(302, url);
    } catch (e) { fail(res, e, 502); }
  });
  app.post('/api/backup/delete', checkApiKey, admin, async (req, res) => {
    const h = hist(req.body && req.body.id);
    if (!h) return fail(res, 'No such backup.', 404);
    if (job) return fail(res, 'Wait until the running ' + job.type + ' finishes.', 409);
    const lg = lastGood(), ok = good();
    if (h.status === 'Successful' && lg && lg.id === h.id) return fail(res, 'This is the newest good backup — it is kept. Delete it after a newer one has succeeded.');
    const fulls = ok.filter((x) => x.kind === 'full');
    if (h.kind === 'full' && h.status === 'Successful' && fulls.length === 1) return fail(res, 'This is the only good full backup — it is kept.');
    const deps = ok.filter((x) => x.base === h.id);
    if (deps.length && !(req.body && req.body.cascade)) return fail(res, deps.length + ' differential backup(s) depend on this full backup; delete them with it (tick “with its differential backups”).');
    try {
      const g = h.location ? graph() : null;
      for (const x of deps.concat([h])) {
        if (g && x.location) { await g.remove(x.location.itemId); if (x.location.sidecarId) await g.remove(x.location.sidecarId); }
        x.status = 'Deleted'; x.deletedAt = now(); x.deletedBy = who(req.bkUser);
        fsp.unlink(manifestFile(x.id)).catch(() => {});
        audit(who(req.bkUser), 'Backup Deleted', x.id, [['File', x.name]]);
      }
      saveState(); res.json(view());
    } catch (e) { fail(res, e, 502); }
  });
  app.post('/api/backup/restore', checkApiKey, admin, async (req, res) => {
    const b = req.body || {};
    if (!allowed(req.bkUser, 'restore')) return fail(res, 'You are not one of the administrators allowed to restore (Backup & Recovery › Settings).', 403);
    if (String(b.confirm || '') !== 'RESTORE') return fail(res, 'Type RESTORE to confirm.');
    const h = hist(b.id);
    try { chainOf(h); } catch (e) { return fail(res, e); }
    if (job) return fail(res, 'A ' + job.type + ' is already running.', 409);
    audit(who(req.bkUser), 'Restore Started', h.id, [['Backup', h.name]]);
    runRestore({ id: h.id, by: who(req.bkUser) }).catch((e) => console.error('RESTORE:', e.message));
    res.json(view());
  });
  app.get('/api/backup/recovery-key', checkApiKey, admin, (req, res) => {
    if (!allowed(req.bkUser, 'restore')) return fail(res, 'Only an administrator allowed to restore sees the recovery key.', 403);
    const k = masterKey();
    audit(who(req.bkUser), 'Recovery Key Viewed', 'backup', []);
    res.set('Cache-Control', 'no-store').json({ ok: true, key: core.keyToText(k), keyId: core.keyId(k) });
  });

  return { runBackup, runTest, retention, state: () => state, home: HOME, tick };
}
module.exports = { install, DEFAULTS };
