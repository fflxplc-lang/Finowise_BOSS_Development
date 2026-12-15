/* WHO SEES WHAT: MYSQL AGAINST TODAY (15-12-2026). Synthetic data only.

   For every person on the team and every collection the access rules cover, the records the MySQL
   repository (db/repo.js) returns must be exactly the records access.js sends today from data.json —
   not one more (nobody sees what they should not) and not one fewer (nobody loses what they had).

   The team is given every kind of access there is: own; a reporting tree ("team"); a branch; team and
   branch together; all; Operations of a branch; and admin. Clients name Relationship and Operations
   Members; tasks were reassigned (their history names people); notes hang off a client or a lead by
   recordModule/recordId; some records have no owner of their own and are reached through their
   client or lead, or not at all.

   Needs a MySQL database it may empty: CRM_MYSQL_DATABASE (and _USER, _PASSWORD).
   Usage:  node tests/perf/prod-scale-bench.js   (once, builds the base store)
           node tests/mysql/scope-equivalence.js */
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(__dirname, '..', '.work', 'perf-prod', 'data.json');
const WORK = path.join(__dirname, '..', '.work', 'mysql-scope');
const { makePool } = require('../../db/mysql');
const { makeRepo } = require('../../db/repo');
const accessMod = require('../../access');

function fixture() {
  const d = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const team = JSON.parse(d.team), clients = JSON.parse(d.clients), leads = JSON.parse(d.leads);
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  // Every kind of access. 0 is Admin (as built). A reporting tree under 1 and 2.
  team.forEach((t, i) => {
    if (!i) return;
    t.parentUserId = i < 3 ? 'USR-P000' : i < 12 ? 'USR-P001' : i < 20 ? 'USR-P002' : i < 26 ? 'USR-P0' + String(3 + (i % 5)).padStart(2, '0') : 'USR-P000';
    t.scope = i < 6 ? 'team' : i < 10 ? 'branch' : i < 13 ? 'team,branch' : i === 13 ? 'all' : 'own';
    if (i >= 40 && i < 46) { t.department = 'Operations'; t.scope = 'own'; }
    if (i === 46) { t.department = 'Operations'; t.scope = 'team'; }
    if (i >= 50) t.branch = i % 2 ? 'Mumbai' : '';
  });
  clients.forEach((c, i) => {
    if (i % 7 === 0) c.relationshipMember = pick(team).id;
    if (i % 11 === 0) c.operationsMember = pick(team).id;
    if (i % 13 === 0) c.branch = '';
    if (i % 17 === 0) c.rmName = '';
  });
  leads.forEach((l, i) => { if (i % 9 === 0) l.branch = ''; if (i % 19 === 0) l.assignedTo = ''; });
  const day = '2026-12-15';
  const tasks = [], meetings = [], calls = [], comms = [], notes = [], biz = [], recs = [], txns = [], queries = [], docLinks = [];
  for (let i = 0; i < 6000; i++) {
    const c = pick(clients), l = pick(leads), t = pick(team), u = pick(team);
    const via = i % 4;   // 0: own owner, 1: through the client, 2: through the lead, 3: nobody at all
    tasks.push(Object.assign({ id: 'T' + i, dueDate: day, overallStatus: 'Open' },
      via === 0 ? { assignTo: t.id } : via === 1 ? { clientId: c.id } : via === 2 ? { leadId: l.id } : {},
      i % 10 === 0 ? { assignHistory: [{ by: u.id, from: u.id, to: t.id, at: day }], assignTo: t.id } : {},
      i % 15 === 0 ? { completedBy: u.id } : {}));
    meetings.push(Object.assign({ id: 'M' + i, scheduledDate: day }, via === 0 ? { assignTo: t.id } : via === 1 ? { clientId: c.id } : via === 2 ? { leadId: l.id } : { branch: pick(['Varanasi', 'Mumbai', '']) }));
    calls.push(Object.assign({ id: 'K' + i, callDate: day }, via === 0 ? { loggedBy: t.id } : { clientId: c.id, createdBy: u.id }));
    comms.push(Object.assign({ id: 'C' + i, at: day }, via === 0 ? { clientId: c.id } : via === 1 ? { recordModule: 'CMS', recordId: c.id } : via === 2 ? { recordModule: 'LMS', recordId: l.id } : { by: u.id }));
    notes.push(Object.assign({ id: 'N' + i }, via === 0 ? { clientId: c.id, by: u.id } : via === 1 ? { recordModule: 'CMS', recordId: c.id } : { leadId: l.id }));
    biz.push(Object.assign({ id: 'B' + i }, via === 0 ? { clientId: c.id } : via === 1 ? { leadId: l.id } : { createdBy: u.id }));
    recs.push(Object.assign({ id: 'R' + i }, via === 0 ? { createdBy: t.id } : { clientId: c.id }));
    txns.push(Object.assign({ id: 'X' + i }, via === 0 ? { rmName: t.id } : { clientId: c.id, branch: pick(['Pune', '']) }));
    if (i < 1500) queries.push(Object.assign({ id: 'Q' + i }, via === 0 ? { assignTo: t.id } : { clientId: c.id }));
    if (i < 1500) docLinks.push(Object.assign({ id: 'D' + i, token: 'tok' + i }, via === 0 ? { recordModule: 'CMS', recordId: c.id, createdBy: u.id } : { leadId: l.id }));
  }
  Object.assign(d, { team: JSON.stringify(team), clients: JSON.stringify(clients), leads: JSON.stringify(leads), tasks: JSON.stringify(tasks),
    meetings: JSON.stringify(meetings), callEntries: JSON.stringify(calls), communications: JSON.stringify(comms), recordNotes: JSON.stringify(notes),
    businessEntries: JSON.stringify(biz), recommendations: JSON.stringify(recs), transactions: JSON.stringify(txns), queries: JSON.stringify(queries),
    docLinks: JSON.stringify(docLinks) });
  fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(path.join(WORK, 'data.json'), JSON.stringify(d));
  return { d, team };
}

(async () => {
  if (!fs.existsSync(SRC)) { console.error('Run node tests/perf/prod-scale-bench.js first.'); process.exit(1); }
  const { d, team } = fixture();
  if (!process.argv.includes('--no-import')) execFileSync('node', [path.join(ROOT, 'scripts', 'mysql-import.js'), path.join(WORK, 'data.json')], { stdio: ['ignore', 'ignore', 'inherit'], env: process.env });
  const pool = makePool(process.env);
  const repo = makeRepo(pool);
  const today = accessMod.make({ storeText: (k) => d[k] });           // access.js on data.json, as the server runs it now
  const users = [{ email: 'admin@perf.test', role: 'admin', member_id: '' }]
    .concat(team.map((t) => ({ email: t.email, role: 'user', member_id: t.id })))
    .concat([{ email: 'nobody@perf.test', role: 'user', member_id: 'USR-NOT-THERE' }]);
  const collections = Object.keys(today.RULES).filter((k) => d[k]);
  let checks = 0, bad = 0, seenTotal = 0; const t0 = Date.now();
  for (const c of collections) {
    for (const u of users) {
      const want = JSON.parse(today.filterRead(u, c, d[c])).map((r) => JSON.stringify(r));
      const got = [];
      for (let off = 0; ; off += 1000) {
        const page = await repo.list(u, c, { limit: 1000, offset: off, includeDeleted: true });
        page.rows.forEach((r) => got.push(JSON.stringify(r.record)));
        if (off + 1000 >= page.total) break;
      }
      checks++; seenTotal += got.length;
      const a = want.slice().sort().join('\n'), b = got.slice().sort().join('\n');
      if (a !== b) {
        bad++;
        const W = new Set(want), G = new Set(got);
        console.log('DIFFERENT  ' + c.padEnd(16) + ' ' + (u.member_id || u.email).padEnd(14) + ' today ' + want.length + ', MySQL ' + got.length +
          '  missing: ' + want.filter((x) => !G.has(x)).slice(0, 2).join(' | ').slice(0, 200) + '  extra: ' + got.filter((x) => !W.has(x)).slice(0, 2).join(' | ').slice(0, 200));
      }
    }
  }
  await pool.end();
  console.log(checks + ' person × collection checks over ' + collections.length + ' collections (' + collections.join(', ') + '), ' + users.length + ' people; ' +
    seenTotal + ' records returned in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
  console.log(bad ? 'FAILED — ' + bad + ' differ' : 'PASSED — every person gets exactly the records they get today');
  if (bad) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exit(1); });
