#!/usr/bin/env node
'use strict';
/* RECOVER BOSS ON A NEW (OR EMPTY) SERVER FROM THE ONEDRIVE BACKUPS (01-01-2027).

   Needs: this repository checked out (npm ci), the Microsoft 365 app's details, and the recovery key that
   Setup › Backup & Recovery showed ("BOSS1-…"). Nothing else from the old server.

     export MS_TENANT_ID=…  MS_CLIENT_ID=…  MS_CLIENT_SECRET=…        # the Azure app (Files.ReadWrite.All)
     export MS_ONEDRIVE_USER=backups@yourfirm.com                      # whose OneDrive holds the backups
     export BOSS_BACKUP_FOLDER="BOSS Backups"                          # optional, this is the default
     export BOSS_BACKUP_KEY="BOSS1-…"                                  # or --key-file <file holding it>

     node scripts/boss-restore.js list
     node scripts/boss-restore.js restore latest --data /home/finowise-b2c/data
     node scripts/boss-restore.js restore <file name> --data … [--media …] [--backup-home …] [--force]

   restore downloads the backup (and the full backup a differential one needs), checks its checksums, decrypts
   it, extracts it into a staging folder and validates it (every store, users.db's integrity, the format) before
   anything is written. Then it puts data.json, users.db, connections and every other data file, and the media
   folder, in place. It refuses a data folder that already holds a data.json unless --force (then the existing
   files are moved to <backup-home>/pre-restore-<time>, not deleted). It also keeps the recovery key on this
   server so later backups stay readable with the same key. Start BOSS afterwards; on its first start it checks
   the data against the backup and says so in its log and in Backup & Recovery. */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const core = require('../backup-core');

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force') o.force = true;
    else if (a.startsWith('--')) o[a.slice(2)] = argv[++i];
    else o._.push(a);
  }
  return o;
}
const say = (s) => process.stdout.write(s + '\n');
const die = (s) => { process.stderr.write('boss-restore: ' + s + '\n'); process.exit(1); };

function graph() {
  const k = { tenant: process.env.MS_TENANT_ID, client: process.env.MS_CLIENT_ID, secret: process.env.MS_CLIENT_SECRET,
    user: process.env.MS_ONEDRIVE_USER, folder: process.env.BOSS_BACKUP_FOLDER || 'BOSS Backups' };
  const miss = ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_ONEDRIVE_USER'].filter((n) => !process.env[n]);
  if (miss.length) die('set ' + miss.join(', ') + ' (see the top of this file)');
  return core.graphClient(k);
}
function key(o) {
  let t = process.env.BOSS_BACKUP_KEY;
  if (o['key-file']) t = fs.readFileSync(o['key-file'], 'utf8').trim();
  if (!t) die('give the recovery key: BOSS_BACKUP_KEY="BOSS1-…" or --key-file <file>');
  try { return core.textToKey(t); } catch (e) { return die(e.message); }
}
async function catalogue(g) {
  const items = await g.list(), byName = new Map(items.map((x) => [x.name, x])), out = [];
  for (const x of items.filter((i) => /\.bossbak\.json$/.test(i.name))) {
    const s = await g.readJson(x.id).catch(() => null);
    if (!s || !s.id || !byName.has(s.name)) continue;
    out.push(Object.assign({}, s, { item: byName.get(s.name) }));
  }
  return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}
async function moveInto(src, dst) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  try { await fsp.rename(src, dst); } catch (e) { if (e.code !== 'EXDEV') throw e; await fsp.cp(src, dst, { recursive: true }); await fsp.rm(src, { recursive: true, force: true }); }
}

async function main() {
  const o = args(process.argv.slice(2)), cmd = o._[0];
  if (cmd === 'list') {
    const list = await catalogue(graph());
    if (!list.length) return say('No BOSS backups in that OneDrive folder.');
    list.forEach((b) => say([b.createdAt.slice(0, 16).replace('T', ' ') + 'Z', b.kind === 'full' ? 'full' : 'diff', (b.size / 1e6).toFixed(1) + ' MB', b.name, b.kind === 'diff' ? '(needs ' + b.baseName + ')' : ''].join('  ')));
    return;
  }
  if (cmd !== 'restore') return say('usage: boss-restore.js list | restore <name|latest> --data <data folder> [--media <folder>] [--backup-home <folder>] [--force]');
  if (!o.data) die('say where the data goes: --data /home/<user>/data');
  const master = key(o), g = graph();
  const DATA = path.resolve(o.data);
  const MEDIA = path.resolve(o.media || process.env.CRM_MEDIA_DIR || (path.basename(DATA) === 'data' ? path.join(path.dirname(DATA), 'media') : path.join(DATA, 'media')));
  const HOME = path.resolve(o['backup-home'] || process.env.CRM_BACKUP_DIR || (path.basename(DATA) === 'data' ? path.join(path.dirname(DATA), 'onedrive-backup') : path.join(DATA, 'backup-home')));
  const DBF = path.join(DATA, 'data.json');
  if (fs.existsSync(DBF) && !o.force) die(DBF + ' already exists. Stop BOSS first; add --force to move the current data aside and restore over it.');

  const list = await catalogue(g);
  const pick = o._[1] === 'latest' || !o._[1] ? list[list.length - 1] : list.find((b) => b.name === o._[1] || b.id === o._[1]);
  if (!pick) die(o._[1] ? 'no backup called ' + o._[1] + ' (try: list)' : 'no backups in that OneDrive folder');
  const chain = pick.kind === 'diff' ? [list.find((b) => b.id === pick.base), pick] : [pick];
  if (!chain[0]) die(pick.name + ' is a differential backup and its full backup (' + pick.baseName + ') is not in OneDrive');
  if (pick.header && pick.header.keyId && pick.header.keyId !== core.keyId(master)) die('that recovery key is not the one these backups were made with');

  await fsp.mkdir(HOME, { recursive: true, mode: 0o700 });
  const work = path.join(HOME, 'restore-' + Date.now());
  await fsp.mkdir(work, { recursive: true, mode: 0o700 });
  try {
    const files = [];
    for (const b of chain) {
      const f = path.join(work, b.name);
      say('Downloading ' + b.name + ' (' + (b.size / 1e6).toFixed(1) + ' MB)…');
      await g.download(b.item.id, f);
      const h = await core.fileHashes(f);
      if (h.size !== b.size || h.sha256 !== b.sha256) die(b.name + ' does not match its checksum — damaged in OneDrive or in transfer');
      files.push(f);
    }
    say('Checksums match. Decrypting and extracting into ' + work + ' …');
    const stage = path.join(work, 'stage');
    const ex = await core.extractChain(files, master, stage);
    const dataJson = path.join(work, 'data.json');
    await core.composeDataJson(stage, dataJson);
    const v = await core.validateStaging(stage, ex.manifest);
    JSON.parse(await fsp.readFile(dataJson, 'utf8'));
    if (!v.ok) die('the backup did not pass validation: ' + v.problems.join('; '));
    say('Validated: ' + Object.keys(v.counts).length + ' stores' + (v.counts['(sign-in accounts)'] !== undefined ? ', ' + v.counts['(sign-in accounts)'] + ' sign-in accounts' : '') + '; made by BOSS ' + ((ex.manifest.app || {}).version || '?') + '.');
    for (const f of files) await fsp.unlink(f).catch(() => {});

    let safety = '';
    const existing = await fsp.readdir(DATA).catch(() => []);
    const hasMedia = !!ex.manifest.includeMedia;
    if (existing.length || hasMedia && fs.existsSync(MEDIA)) {
      safety = path.join(HOME, 'pre-restore-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 13));
      for (const n of existing) { if (path.join(DATA, n) === HOME || path.join(DATA, n) === MEDIA) continue; await moveInto(path.join(DATA, n), path.join(safety, 'data', n)); }
      if (hasMedia && fs.existsSync(MEDIA)) await moveInto(MEDIA, path.join(safety, 'media'));
      say('The data that was here is kept in ' + safety);
    }
    await fsp.mkdir(DATA, { recursive: true });
    await moveInto(dataJson, DBF);
    const sd = path.join(stage, 'data');
    for (const n of await fsp.readdir(sd).catch(() => [])) await moveInto(path.join(sd, n), path.join(DATA, n));
    if (hasMedia) { const sm = path.join(stage, 'media'); if (fs.existsSync(sm)) await moveInto(sm, MEDIA); else await fsp.mkdir(MEDIA, { recursive: true }); }
    const sec = path.join(HOME, 'secrets.json');
    if (!fs.existsSync(sec)) fs.writeFileSync(sec, JSON.stringify({ key: master.toString('base64'), createdAt: new Date().toISOString(), note: 'BOSS backup encryption key. Never put this file in a backup or in OneDrive.' }), { mode: 0o600 });
    /* the backup settings as they were (schedule, retention, who is told), with the OneDrive account and folder used here */
    const sf = path.join(HOME, 'state.json');
    if (!fs.existsSync(sf)) fs.writeFileSync(sf, JSON.stringify({ settings: Object.assign({}, ex.manifest.settings || {}, { oneDriveUser: g.user, folder: g.path }), history: [], tests: [], restores: [] }, null, 1), { mode: 0o600 });
    fs.writeFileSync(path.join(HOME, 'restore-pending.json'), JSON.stringify({ state: 'swapped', id: pick.id, name: pick.name, at: new Date().toISOString(), by: 'boss-restore.js',
      safety: '', moved: [], counts: ex.manifest.counts || {}, users: v.counts['(sign-in accounts)'], hasMedia }, null, 1), { mode: 0o600 });
    say('Restored ' + pick.name + ' into ' + DATA + (hasMedia ? ' and ' + MEDIA : '') + '.');
    say('Now make these folders the BOSS user\u2019s (chown -R), start BOSS, and open Setup › Backup & Recovery › "Find backups in OneDrive".');
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}
main().catch((e) => die(e && e.message || String(e)));
