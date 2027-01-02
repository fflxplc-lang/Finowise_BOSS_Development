/* BACKUP & RECOVERY TO ONEDRIVE (01-01-2027). Synthetic ZZ data only; a small in-memory OneDrive stands in
   for Microsoft (sign-in, upload sessions, QuickXorHash, download redirect, paging, delete).

     1. the scheduled backup runs by itself (a missed 00:00 IST is caught up), lands in OneDrive verified by
        QuickXorHash and size, is encrypted (no record text in it), and leaves no copy on the server
     2. a later backup is differential: only what changed is in it
     3. OneDrive failing: tried again, then Failed, the administrators told (BOSS notification); a checksum
        that does not match is a failure, never "Successful"
     4. download: an administrator is sent to OneDrive's own short-lived address; anyone else is refused
        every backup endpoint
     5. delete rules: the newest good backup, the only full backup, and a full backup a differential needs
        (without cascade) are kept
     6. retention removes only expired backups, after a new one succeeded, and keeps the newest full backup
     7. recovery test: passes; a backup altered in OneDrive fails it
     8. restore in place: validated, current data moved aside, restored data put in place, restart, health
        check passes — every store, the sign-in accounts, connections, data-folder files and media as they
        were in the backup; history and audit kept
     9. a restore whose data fails the health check after the restart is rolled back to the previous data
    10. a brand-new server: scripts/boss-restore.js lists the backups and restores the latest with the
        recovery key; BOSS starts on it, people sign in, "Find backups in OneDrive" lists the history;
        the wrong key and an occupied data folder are refused
   Each server is started here (as systemd would) so restarts can be tested. */
const {spawn, execFileSync} = require('child_process');
const http = require('http');
const fs = require('fs'), path = require('path'), os = require('os');
const ROOT = path.join(__dirname, '..', '..');
const core = require(path.join(ROOT, 'backup-core'));
const PORT = Number(process.env.BOSS_PORT || 3000) + 33;
const MS_PORT = PORT + 1;
const BASE = 'http://127.0.0.1:' + PORT;
const TOP = fs.mkdtempSync(path.join(os.tmpdir(), 'zzbackup-'));
const USER = 'backups@zz.test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fails = [];
async function step(name, fn){
  try { const n = await fn(); console.log('ok    ' + name + (n ? '  — ' + n : '')); }
  catch(e){ fails.push(name + ' — ' + e.message); console.log('FAIL  ' + name + ' — ' + e.message); }
}

/* ---- a tiny OneDrive ---- */
let seq = 0; const fault = {uploads: 0, badHash: 0};
const items = {root: {id: 'root', name: 'root', folder: {}, parentId: null}}, sessions = {};
const kids = (pid) => Object.values(items).filter((x) => x.parentId === pid);
const findIn = (pid, name) => kids(pid).find((x) => x.name.toLowerCase() === String(name).toLowerCase());
function out(it){
  const o = {id: it.id, name: it.name, size: it.content ? it.content.length : 0, webUrl: 'https://zz.sharepoint.test/' + it.id, lastModifiedDateTime: new Date().toISOString()};
  if(it.folder) o.folder = {childCount: kids(it.id).length};
  else { o.file = {mimeType: 'application/octet-stream', hashes: {quickXorHash: it.badHash ? 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' : new core.QuickXor().update(it.content).digest()}};
    o['@microsoft.graph.downloadUrl'] = 'http://127.0.0.1:' + MS_PORT + '/blob/' + it.id + '?sig=zz'; }
  return o;
}
function put(pid, name, buf){
  const old = findIn(pid, name); if(old) delete items[old.id];
  const it = {id: 'IT' + (++seq), name, parentId: pid, content: buf}; items[it.id] = it;
  if(fault.badHash && /\.bossbak$/.test(name)){ fault.badHash--; it.badHash = true; }
  return it;
}
const graphCalls = [];
const ms = http.createServer((req, res) => {
  const ch = []; req.on('data', (d) => ch.push(d));
  req.on('end', () => {
    const body = Buffer.concat(ch), u = new URL(req.url, 'http://x');
    const json = (s, j) => { res.statusCode = s; res.setHeader('Content-Type', 'application/json'); res.end(j === undefined ? '' : JSON.stringify(j)); };
    if(req.method === 'POST' && /\/oauth2\/v2\.0\/token$/.test(u.pathname)){
      const p = new URLSearchParams(body.toString());
      return p.get('client_secret') === 'zz-secret' ? json(200, {access_token: 'zz-token', expires_in: 3600}) : json(401, {error: 'invalid_client'});
    }
    if(u.pathname.startsWith('/blob/')){
      graphCalls.push({blob: true, auth: req.headers.authorization || ''});
      const it = items[u.pathname.slice(6)]; if(!it) return json(404, {});
      res.setHeader('Content-Length', it.content.length); return res.end(it.content);
    }
    if(u.pathname.startsWith('/upload/')){
      const s = sessions[u.pathname.slice(8)]; if(!s) return json(404, {});
      if(fault.uploads){ fault.uploads--; return json(500, {error: {code: 'generalException', message: 'zz try later'}}); }
      const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(req.headers['content-range'] || '');
      if(!m || Number(m[1]) !== s.got) return json(416, {error: {message: 'bad range'}});
      s.parts.push(body); s.got += body.length;
      if(s.got < Number(m[3])) return json(202, {nextExpectedRanges: [s.got + '-']});
      delete sessions[u.pathname.slice(8)];
      return json(201, out(put(s.pid, s.name, Buffer.concat(s.parts))));
    }
    if(req.headers.authorization !== 'Bearer zz-token') return json(401, {error: {code: 'InvalidAuthenticationToken'}});
    const base = '/v1.0/users/' + encodeURIComponent(USER) + '/drive';
    if(!u.pathname.startsWith(base)) return json(404, {error: {code: 'itemNotFound'}});
    let rest = u.pathname.slice(base.length), pid, m;
    if(rest.startsWith('/root')){ pid = 'root'; rest = rest.slice(5); }
    else { m = /^\/items\/([^/:]+)(.*)$/.exec(rest); if(!m) return json(404, {}); pid = decodeURIComponent(m[1]); rest = m[2]; if(!items[pid]) return json(404, {error: {code: 'itemNotFound'}}); }
    if((m = /^:\/(.+?):\/content$/.exec(rest)) && req.method === 'PUT') return json(201, out(put(pid, decodeURIComponent(m[1]), body)));
    if((m = /^:\/(.+?):\/createUploadSession$/.exec(rest)) && req.method === 'POST'){
      const sid = 'S' + (++seq); sessions[sid] = {pid, name: decodeURIComponent(m[1]), parts: [], got: 0};
      return json(200, {uploadUrl: 'http://127.0.0.1:' + MS_PORT + '/upload/' + sid});
    }
    if((m = /^:\/(.+?):$/.exec(rest)) && req.method === 'GET'){ const it = findIn(pid, decodeURIComponent(m[1])); return it ? json(200, out(it)) : json(404, {error: {code: 'itemNotFound'}}); }
    if(rest === '/children' && req.method === 'POST'){
      const j = JSON.parse(body.toString()); if(findIn(pid, j.name)) return json(409, {error: {code: 'nameAlreadyExists'}});
      const it = {id: 'IT' + (++seq), name: j.name, folder: {}, parentId: pid}; items[it.id] = it; return json(201, out(it));
    }
    if(rest === '/children' && req.method === 'GET'){                 // two to a page, to follow @odata.nextLink
      const all = kids(pid), at = Number(u.searchParams.get('$skiptoken') || 0), page = all.slice(at, at + 2);
      const j = {value: page.map(out)}; if(at + 2 < all.length) j['@odata.nextLink'] = 'http://127.0.0.1:' + MS_PORT + u.pathname + '?$skiptoken=' + (at + 2);
      return json(200, j);
    }
    if(rest === '/content' && req.method === 'GET'){ res.statusCode = 302; res.setHeader('Location', 'http://127.0.0.1:' + MS_PORT + '/blob/' + pid); return res.end(); }
    if(rest === '' && req.method === 'GET') return json(200, out(items[pid]));
    if(rest === '' && req.method === 'DELETE'){ delete items[pid]; return json(204); }
    return json(400, {error: {message: 'mock: ' + req.method + ' ' + rest}});
  });
});
const backupFiles = () => Object.values(items).filter((x) => /\.bossbak$/.test(x.name));

/* ---- a BOSS server in a folder of its own, restarted here as systemd would ---- */
function layout(name){
  const r = path.join(TOP, name); fs.mkdirSync(path.join(r, 'data'), {recursive: true});
  return {root: r, data: path.join(r, 'data'), media: path.join(r, 'media'), home: path.join(r, 'onedrive-backup')};
}
function envFor(L){
  return Object.assign({}, process.env, {PORT: String(PORT), CRM_DB_FILE: path.join(L.data, 'data.json'),
    CRM_REMINDERS: 'manual', RIA_ENGINE_TOKEN: '', RIA_ENGINE_PORT: String(PORT + 400), CRM_BUILD_GATE: 'off',
    CRM_MS_LOGIN_URL: 'http://127.0.0.1:' + MS_PORT, CRM_MS_GRAPH_URL: 'http://127.0.0.1:' + MS_PORT + '/v1.0',
    CRM_BACKUP_TICK_MS: '400', CRM_BACKUP_RETRY_MS: '30', CRM_BACKUP_EXIT_MS: '300', CRM_BACKUP: 'on'});
}
let srv = null, log = '';
async function start(L){
  log = '';
  srv = spawn(process.execPath, ['server.js'], {cwd: ROOT, env: envFor(L), stdio: ['ignore', 'pipe', 'pipe']});
  srv.stdout.on('data', (d) => log += d); srv.stderr.on('data', (d) => log += d);
  srv.exited = new Promise((r) => srv.once('exit', (code) => r(code)));
  for(let i = 0; i < 200; i++){ try { if((await fetch(BASE + '/api/health')).ok) return; } catch(e){} if(srv.exitCode !== null) break; await sleep(100); }
  throw new Error('the server did not start: ' + log.slice(-600));
}
async function stop(){ if(!srv) return; const s = srv; srv = null; if(s.exitCode === null){ s.kill('SIGTERM'); await Promise.race([s.exited, sleep(15000)]); } }
const signIn = async (email, pw) => {
  const r = await fetch(BASE + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: 'email=' + encodeURIComponent(email) + '&password=' + encodeURIComponent(pw)});
  const c = (r.headers.get('set-cookie') || '').split(';')[0]; if(!/finowise_session=./.test(c)) throw new Error('could not sign in as ' + email); return c;
};
let ADM = '', RM = '';
const api = async (method, p, body, cookie) => {
  const r = await fetch(BASE + p, {method, redirect: 'manual', headers: {Cookie: cookie || ADM, 'Content-Type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
  let j = null; try { j = await r.json(); } catch(e){}
  return {status: r.status, json: j, headers: r.headers};
};
const status = async () => (await api('GET', '/api/backup/status')).json;
async function idle(ms){
  for(let i = 0; i < (ms || 30000) / 150; i++){ const s = await status(); if(s && !s.job) return s; await sleep(150); }
  throw new Error('the backup job never finished');
}
const readStore = async (key) => { const r = await api('GET', '/api/storage/' + key); return JSON.parse(r.json.value); };
const addClient = async (c) => {
  const r = await fetch(BASE + '/api/storage/clients', {method: 'PUT', headers: {Cookie: ADM, 'Content-Type': 'application/json', 'X-CRM-Stamped': '1', 'X-Client-Id': 'zz-tab'},
    body: JSON.stringify({patch: {kind: 'rows', adds: [c], changes: [], removed: []}})});
  if(!r.ok) throw new Error('adding a client: ' + r.status + ' ' + (await r.text()).slice(0, 200));
};
const ids = (list) => list.map((x) => x.id).sort().join(',');

(async () => {
  await new Promise((r) => ms.listen(MS_PORT, '127.0.0.1', r));
  const A = layout('a');
  let firstId = '', diffId = '', keyText = '';
  try {
    /* ---- seed ---- */
    const now = new Date().toISOString();
    const team = [{id: 'ZZ-ADM', name: 'ZZ Admin', email: 'zzadm@bk.test', role: 'Admin', scope: 'all', status: 'Active', branch: 'ZZ'},
      {id: 'ZZ-RM', name: 'ZZ Rm', email: 'zzrm@bk.test', role: 'RM', scope: 'own', status: 'Active', branch: 'ZZ', parentUserId: 'ZZ-ADM'}];
    const clients = Array.from({length: 40}, (_, i) => ({id: 'ZZ-C' + i, cmsName: 'ZZ Secret Client ' + i, rmName: 'ZZ-RM', branch: 'ZZ', pan: 'ZZZZZ' + (1000 + i) + 'Z', createdAt: now}));
    const seed = {team, clients, transactions: [{id: 'ZZ-T1', clientId: 'ZZ-C1', amount: 5000}], leads: []};
    const st = {}; Object.keys(seed).forEach((k) => { st[k] = JSON.stringify(seed[k]); });
    fs.writeFileSync(path.join(A.data, 'data.json'), JSON.stringify(st));
    fs.mkdirSync(path.join(A.data, 'history'), {recursive: true}); fs.writeFileSync(path.join(A.data, 'history', 'zz-old.json'), '{"zz":"history"}');
    fs.writeFileSync(path.join(A.data, 'data.json.before-zz'), '{"hand":"copy"}');       // a hand-made copy: not part of a backup
    fs.mkdirSync(path.join(A.media, 'lms-videos'), {recursive: true}); fs.writeFileSync(path.join(A.media, 'lms-videos', 'zz.mp4'), Buffer.alloc(70000, 3));
    const uenv = Object.assign({}, process.env, {CRM_USERS_DB: path.join(A.data, 'users.db')});
    execFileSync(process.execPath, ['scripts/user.js', 'add', 'zzadm@bk.test', 'zzpassword1'], {cwd: ROOT, env: uenv, stdio: 'ignore'});
    execFileSync(process.execPath, ['scripts/user.js', 'role', 'zzadm@bk.test', 'admin'], {cwd: ROOT, env: uenv, stdio: 'ignore'});
    execFileSync(process.execPath, ['scripts/user.js', 'add', 'zzrm@bk.test', 'zzpassword1'], {cwd: ROOT, env: uenv, stdio: 'ignore'});
    await start(A);
    ADM = await signIn('zzadm@bk.test', 'zzpassword1'); RM = await signIn('zzrm@bk.test', 'zzpassword1');

    await step('not connected yet: nothing is attempted and the page says why', async () => {
      await sleep(1200);
      const s = await status();
      if(s.connection.ok) throw new Error('connected without a connection');
      if(s.history.length) throw new Error('a backup was attempted with no OneDrive: ' + JSON.stringify(s.history[0]).slice(0, 200));
      return s.connection.why;
    });

    await step('1. the scheduled backup runs by itself, verified in OneDrive, encrypted, nothing left on the server', async () => {
      const c = await api('PUT', '/api/connections/outlook', {enabled: true, config: {tenantId: 'zz-tenant', clientId: 'zz-client', docsUser: 'docs@zz.test'}, secrets: {clientSecret: 'zz-secret'}});
      if(c.status !== 200) throw new Error('connector ' + c.status);
      /* yesterday's slot is recorded as done, so today's 00:00 is the missed one to catch up */
      const s0 = await api('POST', '/api/backup/settings', {oneDriveUser: USER, folder: 'ZZ Backups/BOSS', time: '00:00', frequency: 'daily', enabled: true, includeMedia: true});
      if(s0.status !== 200) throw new Error('settings ' + s0.status + ' ' + JSON.stringify(s0.json));
      let s;
      for(let i = 0; i < 100; i++){ s = await status(); if(s.history.some((h) => h.status !== 'In Progress')) break; await sleep(150); }
      s = await idle();
      const h = s.history[0];
      if(!h || h.status !== 'Successful' || !h.verified || h.kind !== 'full' || h.trigger !== 'schedule') throw new Error('history: ' + JSON.stringify(h).slice(0, 300));
      if(!/QuickXorHash/.test(h.verifyNote)) throw new Error('not verified by checksum: ' + h.verifyNote);
      const f = backupFiles(); if(f.length !== 1 || f[0].content.length !== h.size) throw new Error('OneDrive holds ' + f.length + ' backup file(s)');
      if(!Object.values(items).some((x) => x.name === h.name + '.json')) throw new Error('no catalogue file beside it');
      const folder = Object.values(items).find((x) => x.id === f[0].parentId);
      if(folder.name !== 'BOSS' || items[folder.parentId].name !== 'ZZ Backups') throw new Error('not in ZZ Backups/BOSS');
      if(f[0].content.includes(Buffer.from('ZZ Secret Client')) || f[0].content.includes(Buffer.from('zzadm@bk.test'))) throw new Error('record text readable in the uploaded file');
      const left = []; (function walk(d){ for(const n of fs.readdirSync(d)){ const p = path.join(d, n); if(fs.statSync(p).isDirectory()) walk(p); else if(/\.bossbak$|users\.db$/.test(n) && !p.startsWith(A.data)) left.push(p); } })(A.home);
      if(left.length) throw new Error('left on the server: ' + left.join(', '));
      if(!fs.existsSync(path.join(A.home, 'secrets.json')) || (fs.statSync(path.join(A.home, 'secrets.json')).mode & 0o077)) throw new Error('the key file is missing or readable by others');
      const audit = await readStore('auditLog');
      if(!audit.some((a) => a.module === 'Backup' && a.action === 'Backup Completed' && a.recordId === h.id)) throw new Error('no audit row');
      firstId = h.id;
      /* from here on only backups this test starts (a real midnight must not land in the middle of a step) */
      const off = await api('POST', '/api/backup/settings', {enabled: false});
      if(off.status !== 200 || off.json.settings.enabled !== false || off.json.nextRun) throw new Error('switching the schedule off: ' + JSON.stringify(off.json && off.json.settings));
      return h.name + ', ' + h.size + ' bytes, ' + h.files + ' entries';
    });

    await step('2. the next backup is differential: only what changed', async () => {
      await addClient({id: 'ZZ-NEW1', cmsName: 'ZZ Added After Full', rmName: 'ZZ-RM', branch: 'ZZ', createdAt: new Date().toISOString()});
      fs.writeFileSync(path.join(A.data, 'history', 'zz-new.json'), '{"zz":"new"}');
      await sleep(300);
      const r = await api('POST', '/api/backup/run', {});
      if(r.status !== 200) throw new Error('run ' + r.status + ' ' + JSON.stringify(r.json));
      const s = await idle(), h = s.history[0];
      if(h.status !== 'Successful' || h.kind !== 'diff' || h.base !== firstId || h.trigger !== 'manual') throw new Error(JSON.stringify(h).slice(0, 300));
      const full = s.history.find((x) => x.id === firstId);
      if(!(h.included < full.files / 2)) throw new Error('the differential backup holds ' + h.included + ' of ' + h.files + ' entries');
      if(!(h.size < full.size)) throw new Error('not smaller than the full backup');
      diffId = h.id;
      return h.included + ' changed of ' + h.files + ' entries, ' + h.size + ' bytes (full ' + full.size + ')';
    });

    await step('3. OneDrive failing: retried, then Failed and the administrators told; a wrong checksum is a failure', async () => {
      fault.uploads = 100;
      await api('POST', '/api/backup/run', {});
      let s = await idle(60000), h = s.history[0];
      fault.uploads = 0;
      if(h.status !== 'Failed' || h.attempts !== 3) throw new Error('after failing uploads: ' + JSON.stringify(h).slice(0, 300));
      const n = await readStore('notifications');
      if(!n.some((x) => x.userId === 'ZZ-ADM' && /backup FAILED/.test(x.title) && x.view === 'settings' && x.arg === 'backuprecovery')) throw new Error('the administrator was not told');
      fault.uploads = 1;                                                     // one failure, then it goes through on the retry
      await api('POST', '/api/backup/run', {}); s = await idle(); h = s.history[0];
      if(h.status !== 'Successful' || !h.verified) throw new Error('one failed piece then success: ' + JSON.stringify(h).slice(0, 300));
      fault.badHash = 5;
      await api('POST', '/api/backup/run', {}); s = await idle(60000); h = s.history[0]; fault.badHash = 0;
      if(h.status !== 'Failed' || !/checksum/.test(h.error)) throw new Error('a wrong checksum: ' + JSON.stringify(h).slice(0, 300));
      const audit = await readStore('auditLog');
      if(!audit.some((a) => a.action === 'Backup Failed')) throw new Error('no audit of the failure');
      return 'failed after 3 tries and told; recovered on retry; checksum mismatch refused';
    });

    await step('4. download goes to OneDrive\u2019s own address; other people are refused every endpoint', async () => {
      const r = await api('GET', '/api/backup/download/' + firstId);
      if(r.status !== 302 || !/\/blob\/IT\d+\?sig=zz/.test(r.headers.get('location'))) throw new Error('download ' + r.status + ' ' + r.headers.get('location'));
      const blob = await fetch(r.headers.get('location')); const buf = Buffer.from(await blob.arrayBuffer());
      const f = backupFiles().find((x) => buf.equals(x.content)); if(!f) throw new Error('not the backup bytes');
      for(const [m, p] of [['GET', '/api/backup/status'], ['GET', '/api/backup/download/' + firstId], ['POST', '/api/backup/run'], ['POST', '/api/backup/restore'], ['GET', '/api/backup/recovery-key'], ['POST', '/api/backup/delete'], ['POST', '/api/backup/settings']]){
        const x = await api(m, p, m === 'POST' ? {id: firstId, confirm: 'RESTORE'} : undefined, RM);
        if(x.status !== 403) throw new Error(m + ' ' + p + ' answered ' + x.status + ' to a non-administrator');
      }
      const audit = await readStore('auditLog');
      if(!audit.some((a) => a.action === 'Backup Downloaded')) throw new Error('download not audited');
      return 'redirect, exact bytes, 7 endpoints refused to the RM';
    });

    await step('5. delete keeps the newest good backup, the only full one, and a full one a differential needs', async () => {
      let s = await status();
      const newest = s.history.find((h) => h.status === 'Successful');
      let r = await api('POST', '/api/backup/delete', {id: newest.id});
      if(r.status !== 400 || !/newest good/.test(r.json.message)) throw new Error('newest: ' + r.status + ' ' + JSON.stringify(r.json));
      r = await api('POST', '/api/backup/delete', {id: firstId});
      if(r.status !== 400 || !/only good full/.test(r.json.message)) throw new Error('only full: ' + r.status + ' ' + JSON.stringify(r.json));
      r = await api('POST', '/api/backup/run', {full: true}); s = await idle();
      if(s.history[0].kind !== 'full' || s.history[0].status !== 'Successful') throw new Error('forced full: ' + JSON.stringify(s.history[0]).slice(0, 200));
      r = await api('POST', '/api/backup/delete', {id: firstId});
      if(r.status !== 400 || !/depend/.test(r.json.message)) throw new Error('with dependants: ' + r.status + ' ' + JSON.stringify(r.json));
      const failed = s.history.find((h) => h.status === 'Failed');
      r = await api('POST', '/api/backup/delete', {id: failed.id});
      if(r.status !== 200 || r.json.history.find((h) => h.id === failed.id).status !== 'Deleted') throw new Error('a failed entry could not be removed');
      return 'three refusals with reasons; a failed entry removed';
    });

    await step('6. retention: expired backups removed after a new success; the newest full and the last few kept', async () => {
      await stop();
      const sf = path.join(A.home, 'state.json'), state = JSON.parse(fs.readFileSync(sf, 'utf8'));
      const old = new Date(Date.now() - 40 * 86400000).toISOString();
      state.history.filter((h) => h.id === firstId || h.base === firstId).forEach((h) => { h.createdAt = old; });
      state.history.push({id: 'BK-ZZSTUCK', name: 'zz-stuck.bossbak', kind: 'full', createdAt: new Date().toISOString(), status: 'In Progress'});
      state.settings.retentionDays = 30; state.settings.keepMin = 2;
      fs.writeFileSync(sf, JSON.stringify(state));
      await start(A); ADM = await signIn('zzadm@bk.test', 'zzpassword1');
      let s = await status();
      if(s.history.find((h) => h.id === 'BK-ZZSTUCK').status !== 'Failed') throw new Error('a backup cut off by a restart is not marked Failed');
      if(s.history.find((h) => h.id === firstId).status !== 'Successful') throw new Error('deleted before a new backup succeeded');
      const before = backupFiles().length;
      await api('POST', '/api/backup/run', {}); s = await idle();
      const gone = s.history.filter((h) => h.status === 'Deleted' && /Retention/.test(h.deletedBy || '')).map((h) => h.id);
      if(gone.indexOf(firstId) < 0 || gone.indexOf(diffId) < 0) throw new Error('expired not removed: ' + gone.join(','));
      const ok = s.history.filter((h) => h.status === 'Successful');
      if(!ok.some((h) => h.kind === 'full')) throw new Error('no full backup kept');
      if(backupFiles().length !== ok.length) throw new Error('OneDrive holds ' + backupFiles().length + ', history says ' + ok.length + ' (was ' + before + ')');
      const audit = await readStore('auditLog');
      if(!audit.some((a) => a.action === 'Backup Expired')) throw new Error('retention not audited');
      return gone.length + ' expired removed, ' + ok.length + ' kept';
    });

    await step('7. recovery test passes; a backup altered in OneDrive fails it', async () => {
      let s = await status();
      const h = s.history.find((x) => x.status === 'Successful');
      await api('POST', '/api/backup/test', {id: h.id}); s = await idle();
      const t = s.tests[0];
      if(!t || !t.ok || t.backupId !== h.id || !(t.stores >= 5)) throw new Error('test: ' + JSON.stringify(t));
      if(fs.readdirSync(A.home).some((n) => /^test-/.test(n))) throw new Error('the test folder was left behind');
      const it = Object.values(items).find((x) => x.id === h.location.itemId);
      const keep = it.content; it.content = Buffer.from(keep); it.content[it.content.length - 40] ^= 1;
      await api('POST', '/api/backup/test', {id: h.id}); s = await idle();
      it.content = keep;
      if(s.tests[0].ok || !/checksum|damaged/.test(s.tests[0].problems.join(' '))) throw new Error('an altered file passed: ' + JSON.stringify(s.tests[0]));
      return 'clean one passed (' + t.stores + ' stores), altered one refused';
    });

    let target = null, before = null;
    await step('8. restore in place: validated, current data aside, restart, health check, exactly the backup', async () => {
      await addClient({id: 'ZZ-PRE', cmsName: 'ZZ Before Target', rmName: 'ZZ-RM', branch: 'ZZ', createdAt: new Date().toISOString()});
      await sleep(300);
      await api('POST', '/api/backup/run', {}); let s = await idle(); target = s.history[0];
      if(target.status !== 'Successful' || target.kind !== 'diff') throw new Error('the target backup: ' + JSON.stringify(target).slice(0, 200));
      before = {clients: await readStore('clients'), team: await readStore('team'), transactions: await readStore('transactions')};
      /* after the backup: a client added, one removed, a file changed, a video replaced */
      await addClient({id: 'ZZ-AFTER', cmsName: 'ZZ After Backup', rmName: 'ZZ-RM', branch: 'ZZ', createdAt: new Date().toISOString()});
      fs.writeFileSync(path.join(A.data, 'history', 'zz-old.json'), '{"zz":"changed after"}');
      fs.writeFileSync(path.join(A.media, 'lms-videos', 'zz.mp4'), Buffer.alloc(10, 9));
      await sleep(300);
      let r = await api('POST', '/api/backup/restore', {id: target.id, confirm: 'yes'});
      if(r.status !== 400) throw new Error('restored without typing RESTORE');
      r = await api('POST', '/api/backup/restore', {id: target.id, confirm: 'RESTORE'});
      if(r.status !== 200) throw new Error('restore ' + r.status + ' ' + JSON.stringify(r.json));
      const code = await Promise.race([srv.exited, sleep(30000).then(() => 'timeout')]);
      if(code !== 0) throw new Error('the server did not restart for the restore (exit ' + code + '): ' + log.slice(-500));
      srv = null;
      await start(A);                                                        // systemd's Restart=always
      ADM = await signIn('zzadm@bk.test', 'zzpassword1');
      const after = {clients: await readStore('clients'), team: await readStore('team'), transactions: await readStore('transactions')};
      if(ids(after.clients) !== ids(before.clients)) throw new Error('clients differ from the backup: ' + ids(after.clients).slice(0, 200));
      if(after.clients.some((c) => c.id === 'ZZ-AFTER')) throw new Error('a client added after the backup is still there');
      if(!after.clients.some((c) => c.id === 'ZZ-PRE')) throw new Error('the differential backup\u2019s client is missing');
      if(JSON.stringify(after.transactions) !== JSON.stringify(before.transactions) || ids(after.team) !== ids(before.team)) throw new Error('transactions/team differ');
      if(fs.readFileSync(path.join(A.data, 'history', 'zz-old.json'), 'utf8') !== '{"zz":"history"}') throw new Error('a data-folder file was not restored');
      if(fs.statSync(path.join(A.media, 'lms-videos', 'zz.mp4')).size !== 70000) throw new Error('the media folder was not restored');
      if(fs.readFileSync(path.join(A.data, 'data.json.before-zz'), 'utf8') !== '{"hand":"copy"}') throw new Error('a hand-made copy in the data folder was touched');
      const conn = await api('GET', '/api/connections');
      const ol = (Array.isArray(conn.json) ? conn.json : (conn.json && conn.json.connections) || []).find((c) => c.id === 'outlook');
      if(!ol || JSON.stringify(ol).indexOf('zz-tenant') < 0 || !ol.hasSecret) throw new Error('the Microsoft connection was not restored');
      s = await status();
      if(!s.marker || s.marker.state !== 'done') throw new Error('health check: ' + JSON.stringify(s.marker));
      if(s.restores[0].status !== 'Completed') throw new Error('restore record: ' + JSON.stringify(s.restores[0]));
      if(!s.history.some((h) => h.id === target.id)) throw new Error('the backup history was lost in the restore');
      const safety = fs.readdirSync(A.home).find((n) => /^pre-restore-/.test(n));
      const sd = safety && path.join(A.home, safety, 'data');
      if(!safety || !fs.readdirSync(sd).filter((n) => /^data\.json/.test(n)).some((n) => fs.readFileSync(path.join(sd, n), 'utf8').indexOf('ZZ-AFTER') >= 0)) throw new Error('the data from before the restore was not kept');
      const audit = await readStore('auditLog');
      const row = audit.find((x) => x.action === 'Restore Completed' && x.recordId === target.id);
      if(!row || !row.details.some((d) => d.field === 'Started' && /ZZ-ADM/.test(d.newValue))) throw new Error('no lasting audit row of the restore: ' + JSON.stringify(row));
      return after.clients.length + ' clients as in ' + target.name + '; previous data kept in ' + safety;
    });

    await step('9. a restore that fails its health check after the restart is rolled back', async () => {
      await addClient({id: 'ZZ-KEEPME', cmsName: 'ZZ Today', rmName: 'ZZ-RM', branch: 'ZZ', createdAt: new Date().toISOString()});
      await sleep(300);
      const live = await readStore('clients');
      const r = await api('POST', '/api/backup/restore', {id: target.id, confirm: 'RESTORE'});
      if(r.status !== 200) throw new Error('restore ' + r.status);
      await Promise.race([srv.exited, sleep(30000)]); srv = null;
      /* damage the restored data while BOSS is down: a client lost */
      const f = path.join(A.data, 'data.json'), d = JSON.parse(fs.readFileSync(f, 'utf8'));
      d.clients = JSON.stringify(JSON.parse(d.clients).slice(1)); fs.writeFileSync(f, JSON.stringify(d));
      const L1 = spawn(process.execPath, ['server.js'], {cwd: ROOT, env: envFor(A), stdio: ['ignore', 'pipe', 'pipe']});
      let l1 = ''; L1.stdout.on('data', (x) => l1 += x); L1.stderr.on('data', (x) => l1 += x);
      const code = await Promise.race([new Promise((z) => L1.once('exit', z)), sleep(30000).then(() => 'timeout')]);
      if(code === 'timeout') { L1.kill('SIGKILL'); throw new Error('the failed check did not restart BOSS'); }
      if(!/health checks FAILED/.test(l1)) throw new Error('no health-check failure logged: ' + l1.slice(-400));
      await start(A); ADM = await signIn('zzadm@bk.test', 'zzpassword1');
      const back = await readStore('clients');
      if(ids(back) !== ids(live)) throw new Error('the previous data did not come back: ' + (back.length) + ' vs ' + live.length);
      const s = await status();
      if(s.marker.state !== 'rolled-back' || s.restores[0].status !== 'Rolled back') throw new Error(JSON.stringify(s.marker) + ' ' + JSON.stringify(s.restores[0]));
      return 'rolled back: ' + s.marker.problems.join('; ');
    });

    await step('10. a brand-new server: boss-restore.js with the recovery key, BOSS starts on it', async () => {
      const k = await api('GET', '/api/backup/recovery-key');
      keyText = k.json.key;
      if(!/^BOSS1-/.test(keyText)) throw new Error('key ' + JSON.stringify(k.json));
      const audit = await readStore('auditLog');
      if(!audit.some((a) => a.action === 'Recovery Key Viewed')) throw new Error('key view not audited');
      const want = await readStore('clients');
      await api('POST', '/api/backup/run', {full: true}); const s = await idle();
      if(s.history[0].status !== 'Successful') throw new Error('last backup failed');
      await stop();
      const B = layout('b');                                                     // empty: nothing from server A
      const cenv = Object.assign({}, process.env, {MS_TENANT_ID: 'zz-tenant', MS_CLIENT_ID: 'zz-client', MS_CLIENT_SECRET: 'zz-secret', MS_ONEDRIVE_USER: USER,
        BOSS_BACKUP_FOLDER: 'ZZ Backups/BOSS', BOSS_BACKUP_KEY: keyText, CRM_MS_LOGIN_URL: 'http://127.0.0.1:' + MS_PORT, CRM_MS_GRAPH_URL: 'http://127.0.0.1:' + MS_PORT + '/v1.0'});
      const run = (args, env) => new Promise((z) => {                           // not spawnSync: the OneDrive here must keep answering
        const p = spawn(process.execPath, ['scripts/boss-restore.js'].concat(args), {cwd: ROOT, env: env || cenv});
        let so = '', se = ''; p.stdout.on('data', (d) => so += d); p.stderr.on('data', (d) => se += d);
        p.on('exit', (code) => z({status: code, stdout: so, stderr: se}));
      });
      let x = await run(['list']);
      if(x.status !== 0 || (x.stdout.match(/\.bossbak/g) || []).length < 2) throw new Error('list: ' + x.stdout + x.stderr);
      const wrong = core.keyToText(core.newMasterKey());
      x = await run(['restore', 'latest', '--data', B.data], Object.assign({}, cenv, {BOSS_BACKUP_KEY: wrong}));
      if(x.status === 0 || !/not the one/.test(x.stderr)) throw new Error('the wrong key was accepted: ' + x.stdout + x.stderr);
      if(fs.existsSync(path.join(B.data, 'data.json'))) throw new Error('the wrong key wrote data');
      x = await run(['restore', 'latest', '--data', B.data]);
      if(x.status !== 0) throw new Error('restore: ' + x.stdout + x.stderr);
      x = await run(['restore', 'latest', '--data', B.data]);
      if(x.status === 0 || !/already exists/.test(x.stderr)) throw new Error('restored over existing data without --force');
      if(fs.statSync(path.join(B.media, 'lms-videos', 'zz.mp4')).size !== 70000) throw new Error('media not restored on the new server');
      await start(B);
      ADM = await signIn('zzadm@bk.test', 'zzpassword1');                        // the same accounts and passwords
      const got = await readStore('clients');
      if(ids(got) !== ids(want)) throw new Error('clients on the new server differ');
      let st = await status();
      if(!st.marker || st.marker.state !== 'done') throw new Error('health check on the new server: ' + JSON.stringify(st.marker) + log.slice(-300));
      if(!st.connection.ok) throw new Error('OneDrive settings: ' + JSON.stringify(st.connection));
      const r = await api('POST', '/api/backup/refresh', {});
      if(r.status !== 200 || !(r.json.added >= 2)) throw new Error('find backups: ' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
      if(r.json.keyId !== core.keyId(core.textToKey(keyText))) throw new Error('the new server would back up with a different key');
      await api('POST', '/api/backup/test', {}); st = await idle();
      if(!st.tests[0] || !st.tests[0].ok) throw new Error('recovery test on the new server: ' + JSON.stringify(st.tests[0]));
      return got.length + ' clients, accounts, connections and media on the new server; ' + r.json.added + ' backups found';
    });
    await step('11. Setup › Backup & Recovery shows the history, the restore choice, the settings and the key', async () => {
      const {chromium} = require('playwright');
      const exe = process.env.BOSS_CHROME;
      const browser = await chromium.launch(exe && fs.existsSync(exe) ? {executablePath: exe} : {});
      try {
        const ctx = await browser.newContext({viewport: {width: 1440, height: 1000}, deviceScaleFactor: process.env.BOSS_SHOTS ? 2 : 1});
        const v = ADM.split('=');
        await ctx.addCookies([{name: v[0], value: v.slice(1).join('='), domain: '127.0.0.1', path: '/'}]);
        const page = await ctx.newPage();
        await page.goto(BASE + '/', {waitUntil: 'domcontentloaded'});
        await page.waitForFunction(() => typeof navigate === 'function' && typeof DB !== 'undefined' && DB.team && DB.team.length, null, {timeout: 60000});
        await page.addStyleTag({content: '.hr-nudge-card{display:none!important}'});
        await page.evaluate(() => navigate('settings', 'backuprecovery'));
        await page.waitForSelector('#bkTable tbody tr', {timeout: 20000});
        const rows = await page.$$eval('#bkTable tbody tr', (r) => r.length);
        const text = await page.textContent('#bkRoot');
        for(const w of ['Last Successful Backup', 'ZZ Backups/BOSS', 'Successful', 'size and QuickXorHash match', 'Back up now']) if(text.indexOf(w) < 0) throw new Error('the page does not show “' + w + '”');
        const shot = async (n) => { if(process.env.BOSS_SHOTS) await page.screenshot({path: path.join(process.env.BOSS_SHOTS, n + '.png'), fullPage: false}); };
        await shot('backup-1-history');
        await page.evaluate(() => { BK.tab = 'restore'; bkPaint(); });
        await page.waitForSelector('#bkRestoreSel');
        await page.evaluate(() => bkRestoreAsk(document.getElementById('bkRestoreSel').value));
        await page.waitForSelector('#bkConfirm');
        await shot('backup-2-restore');
        await page.evaluate(() => closeModal());
        await page.evaluate(() => { BK.tab = 'settings'; bkPaint(); });
        await page.fill('[data-bk="retentionDays"]', '45');
        await page.evaluate(() => bkSaveSettings());
        await page.waitForFunction(() => BK.data && BK.data.settings.retentionDays === 45);
        await shot('backup-3-settings');
        page.on('dialog', (d) => d.accept());
        await page.evaluate(() => { BK.tab = 'security'; bkPaint(); });
        await page.click('#bkKeyBox button');
        await page.waitForSelector('#bkKey');
        const key = await page.textContent('#bkKey');
        if(key.trim() !== keyText) throw new Error('the page shows a different recovery key');
        await page.evaluate(() => { document.getElementById('bkKey').textContent = 'BOSS1-XXXX-XXXX-…  (hidden in this picture)'; });
        await shot('backup-4-security');
        return rows + ' rows; settings saved; the key shown matches';
      } finally { await browser.close(); }
    });
  } catch(e){
    fails.push('CRASHED: ' + (e && e.stack || e));
  } finally {
    await stop(); ms.close();
  }
  if(fails.length){ console.log('\n' + fails.length + ' PROBLEM(S):\n' + fails.join('\n') + '\n--- server log ---\n' + log.slice(-2500)); process.exitCode = 1; }
  else { console.log('\nALL CLEAN'); fs.rmSync(TOP, {recursive: true, force: true}); }
})();
