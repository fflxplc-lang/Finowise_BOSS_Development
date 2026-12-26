/* RIYA BRIDGE (26-12-2026): BOSS <-> RIYA through boss-riya-bridge.js.

   A server of this suite's own, with a bridge secret and a stand-in RIYA.
   What has to hold:
     - /api/internal/ria/* answers only a direct loopback call carrying a
       valid, fresh assertion signed with the shared secret: no header,
       a wrong signature, a replayed one, or one that came through nginx
       (X-Forwarded-For) is refused;
     - what it answers is the person's own scope (access.js): an admin sees
       the firm, an account linked to no team member sees nobody; PAN and
       mobile are masked;
     - /api/ria/v1/* is for a signed-in person only; RIYA's admin surface
       (credentials, devices, files ...) is refused to a non-admin;
     - the chat goes to RIYA with the person's signed identity, and when
       RIYA is down the answer still comes, from BOSS's built-in RIA;
     - with no secret configured nothing opens: health says NOT_CONFIGURED. */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { spawn, execFileSync } = require('child_process');
const bridge = require('../../boss-riya-bridge');

const ROOT = path.join(__dirname, '..', '..');
const PORT = Number(process.env.BOSS_PORT || 3000) + 811;
const RIYA_PORT = PORT + 1;
const SECRET = 'zz-test-bridge-secret-0123456789abcdef';
const ADMIN = { email: 'zz.admin@zz.test', password: 'zzpassword1' };
const PLAIN = { email: 'zz.plain@zz.test', password: 'zzpassword2' };

let failures = 0;
async function step(name, fn) {
  try { const r = await fn(); console.log('ok    ' + name + (r ? '  — ' + r : '')); }
  catch (e) { failures++; console.log('FAIL  ' + name + ' — ' + (e && e.message || e)); }
}

/* ---- the stand-in RIYA ---- */
let riyaUp = true; const riyaSeen = [];
const riya = http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (!riyaUp) { req.socket.destroy(); return; }
    riyaSeen.push({ method: req.method, url: req.url, assertion: req.headers['x-riya-boss-assertion'] || '', body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/health') return res.end(JSON.stringify({ status: 'LIVE' }));
    if (req.url === '/api/v1/chat/messages') return res.end(JSON.stringify({ session_id: 'S1', reply: 'RIYA STAND-IN ANSWER' }));
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
});

async function startServer(withSecret) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'riya-bridge-'));
  const users = path.join(dir, 'users.db');
  const run = (a) => execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'user.js')].concat(a), { env: Object.assign({}, process.env, { CRM_USERS_DB: users }), stdio: 'ignore' });
  run(['add', ADMIN.email, ADMIN.password]); run(['role', ADMIN.email, 'admin']);
  run(['add', PLAIN.email, PLAIN.password]);
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({
    clients: JSON.stringify([
      { id: 'CMS-ZZ1', cmsName: 'ZZ Riya One', pan: 'ABCDE1234F', mobile: '9876543210', branch: 'Pune', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'CMS-ZZ2', cmsName: 'ZZ Riya Two', pan: 'PQRSX6789K', mobile: '9123456780', branch: 'Mumbai', createdAt: '2026-12-01T00:00:00Z' },
    ]),
  }));
  const env = Object.assign({}, process.env, {
    PORT: String(PORT), HOST: '127.0.0.1', CRM_STORAGE: 'json', CRM_DB_FILE: path.join(dir, 'data.json'), CRM_USERS_DB: users,
    CRM_CONNECTIONS_FILE: path.join(dir, 'connections.json'), CRM_REMINDERS: 'manual',
    RIYA_INTERNAL_URL: 'http://127.0.0.1:' + RIYA_PORT, BOSS_INTERNAL_URL: 'http://127.0.0.1:' + PORT,
  });
  if (withSecret) env.RIYA_BOSS_BRIDGE_SECRET = SECRET; else delete env.RIYA_BOSS_BRIDGE_SECRET;
  delete env.BOSS_BRIDGE_ALLOW_TEST_USERS;
  let log = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env });
  child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const base = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 150; i++) { try { if ((await fetch(base + '/api/health')).ok) break; } catch (e) { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  return { base, dir, log: () => log, stop: () => new Promise((r) => { if (child.exitCode !== null || child.signalCode !== null) return r(); child.once('exit', r); child.kill(); }) };
}
async function login(base, who) {
  const r = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: who.email, password: who.password }).toString() });
  const cookie = (r.headers.getSetCookie() || []).map((c) => c.split(';')[0]).find((c) => /^finowise_session=/.test(c));
  if (!cookie) throw new Error('could not sign in as ' + who.email);
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: Object.assign({ Cookie: cookie }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* not json */ }
    return { status: res.status, json, text };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
}
const internal = async (base, p, headers) => {
  const res = await fetch(base + p, { headers: headers || {} });
  let json = null; try { json = await res.json(); } catch (e) { /* not json */ }
  return { status: res.status, json };
};
const userId = (srv, email) => JSON.parse(execFileSync(process.execPath, ['-e',
  `const D=require('node:sqlite');const db=new D.DatabaseSync(process.argv[1]);console.log(JSON.stringify(db.prepare('SELECT id FROM users WHERE email=?').get(process.argv[2])))`,
  path.join(srv.dir, 'users.db'), email]).toString()).id;

(async () => {
  await new Promise((r) => riya.listen(RIYA_PORT, '127.0.0.1', r));
  let srv = await startServer(true);
  try {
    const adminId = userId(srv, ADMIN.email), plainId = userId(srv, PLAIN.email);
    const sign = (id) => bridge.signAssertion({ boss_user_id: String(id), active: true }, SECRET);

    await step('internal route: no assertion is refused (401), and so is a wrong signature', async () => {
      const a = await internal(srv.base, '/api/internal/ria/clients');
      const bad = sign(adminId).replace(/.$/, (c) => (c === '0' ? '1' : '0'));
      const b = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': bad });
      if (a.status !== 401 || b.status !== 401) throw new Error('no header ' + a.status + ', bad signature ' + b.status);
      return 'no header 401, bad signature 401';
    });
    await step('internal route: an assertion signed with another secret is refused', async () => {
      const other = bridge.signAssertion({ boss_user_id: String(adminId), active: true }, 'zz-some-other-secret-0000000000');
      const r = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': other });
      if (r.status !== 401) throw new Error('status ' + r.status);
      return '401';
    });
    await step('internal route: a valid assertion for the admin gets the firm, PAN and mobile masked', async () => {
      const r = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': sign(adminId) });
      if (r.status !== 200) throw new Error('status ' + r.status + ' ' + JSON.stringify(r.json));
      const c = r.json.clients || [];
      if (c.length !== 2) throw new Error(c.length + ' clients');
      const raw = JSON.stringify(r.json);
      if (/ABCDE1234F|9876543210|PQRSX6789K|9123456780/.test(raw)) throw new Error('raw PAN or mobile in the answer');
      if (!c.some((x) => x.pan_masked === '******234F')) throw new Error('PAN not masked as expected: ' + JSON.stringify(c.map((x) => x.pan_masked)));
      return c.length + ' clients, PAN ******234F, mobile ******3210';
    });
    await step('internal route: the same assertion sent twice is a replay and is refused', async () => {
      const tok = sign(adminId);
      const a = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': tok });
      const b = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': tok });
      if (a.status !== 200 || b.status !== 401) throw new Error('first ' + a.status + ', second ' + b.status);
      return 'first 200, replay 401';
    });
    await step('internal route: a call that came through nginx (X-Forwarded-For) is refused even with a valid assertion', async () => {
      const r = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': sign(adminId), 'X-Forwarded-For': '203.0.113.9' });
      if (r.status !== 403) throw new Error('status ' + r.status);
      return '403';
    });
    await step('internal route: an account linked to no team member sees no client', async () => {
      const r = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': sign(plainId) });
      if (r.status !== 200 || (r.json.clients || []).length !== 0) throw new Error('status ' + r.status + ', ' + JSON.stringify(r.json).slice(0, 200));
      return '0 clients';
    });
    await step('internal route: an unknown user id is refused', async () => {
      const r = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': sign(987654) });
      if (r.status !== 401) throw new Error('status ' + r.status);
      return '401';
    });
    await step('internal write: create-task without an approval id is refused', async () => {
      const res = await fetch(srv.base + '/api/internal/ria/actions/create-task', { method: 'POST',
        headers: { 'X-RIYA-Boss-Assertion': sign(adminId), 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'ZZ', due_date: '2099-01-01' }) });
      if (res.status !== 403) throw new Error('status ' + res.status);
      return '403';
    });

    await step('proxy: not signed in is refused', async () => {
      const r = await fetch(srv.base + '/api/ria/v1/chat/sessions');
      if (r.status !== 401) throw new Error('status ' + r.status);
      return '401';
    });
    const admin = await login(srv.base, ADMIN), plain = await login(srv.base, PLAIN);
    await step('proxy: health is LIVE when RIYA answers', async () => {
      const r = await admin.get('/api/ria/v1/health');
      if (!r.json || r.json.ok !== true) throw new Error(r.text.slice(0, 200));
      return 'ok';
    });
    await step('proxy: the chat reaches RIYA with the person\'s signed identity', async () => {
      riyaSeen.length = 0;
      const r = await admin.post('/api/ria/v1/chat/messages', { message: 'zz hello' });
      if (r.status !== 200 || !r.json || r.json.reply !== 'RIYA STAND-IN ANSWER') throw new Error(r.status + ' ' + r.text.slice(0, 200));
      const seen = riyaSeen.find((x) => x.url === '/api/v1/chat/messages');
      const v = seen && (process.env.RIYA_BOSS_BRIDGE_SECRET = SECRET, bridge.verifyAssertion(seen.assertion));
      delete process.env.RIYA_BOSS_BRIDGE_SECRET;
      if (!v || !v.ok || String(v.claims.boss_user_id) !== String(adminId)) throw new Error('assertion at RIYA: ' + JSON.stringify(v));
      return 'RIYA answered; assertion names user ' + adminId;
    });
    await step('proxy: RIYA\'s admin surface is refused to a non-admin, open to an admin', async () => {
      const a = await plain.get('/api/ria/v1/credentials'), b = await plain.get('/api/ria/v1/devices'), c = await plain.post('/api/ria/v1/mcp/configs', {});
      const d = await admin.get('/api/ria/v1/credentials');
      if (a.status !== 403 || b.status !== 403 || c.status !== 403) throw new Error('non-admin: ' + [a.status, b.status, c.status].join('/'));
      if (d.status !== 200) throw new Error('admin: ' + d.status);
      const e = await plain.get('/api/ria/v1/chat/sessions');
      if (e.status !== 200) throw new Error('non-admin chat sessions: ' + e.status);
      return 'non-admin 403 on credentials, devices, MCP configs; chat open; admin 200';
    });
    await step('proxy: RIYA down — the chat still answers, from BOSS\'s built-in RIA', async () => {
      riyaUp = false;
      try {
        const r = await admin.post('/api/ria/v1/chat/messages', { message: 'What should I do if a KYC is on hold?' });
        if (r.status !== 200 || !r.json || r.json.via !== 'boss_builtin_fallback' || !String(r.json.reply || '').trim()) throw new Error(r.status + ' ' + r.text.slice(0, 200));
        return 'DEGRADED, answered (' + String(r.json.reply).length + ' chars)';
      } finally { riyaUp = true; }
    });
    await step('pan-match: scoped, and no raw PAN in the answer', async () => {
      const a = await admin.post('/api/clients/pan-match', { pan: 'ABCDE1234F' });
      const p = await plain.post('/api/clients/pan-match', { pan: 'ABCDE1234F' });
      if (!a.json || a.json.matches.length !== 1 || /ABCDE1234F/.test(a.text)) throw new Error('admin: ' + a.text.slice(0, 200));
      if (!p.json || p.json.matches.length !== 0) throw new Error('plain: ' + p.text.slice(0, 200));
      return 'admin 1 match (masked), unlinked account 0';
    });
    await srv.stop();

    srv = await startServer(false);
    await step('no secret configured: health says NOT_CONFIGURED, internal routes refuse even a well-formed assertion', async () => {
      const admin2 = await login(srv.base, ADMIN);
      const h = await admin2.get('/api/ria/v1/health');
      const id2 = userId(srv, ADMIN.email);
      const r = await internal(srv.base, '/api/internal/ria/clients', { 'X-RIYA-Boss-Assertion': bridge.signAssertion({ boss_user_id: String(id2), active: true }, SECRET) });
      if (!h.json || h.json.status !== 'NOT_CONFIGURED') throw new Error('health ' + h.text.slice(0, 200));
      if (r.status !== 401) throw new Error('internal ' + r.status);
      return 'NOT_CONFIGURED; internal 401';
    });
  } finally {
    await srv.stop(); riya.close();
    try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* temp */ }
    if (failures) console.log('\n--- server log ---\n' + srv.log().slice(-2000));
    console.log(failures ? '\n' + failures + ' PROBLEM(S)' : '\nALL CLEAN');
    process.exitCode = failures ? 1 : 0;
  }
})();
