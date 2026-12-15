/* THE REMINDER TICK AT THE LIVE FIRM'S SIZE (15-12-2026). Synthetic data only.

   The server runs every reminder (attendance, DWT, insurance renewals, the DJT 9 o'clock
   letter) every 30 seconds on the one thread that answers everybody. Before 15-12-2026 each
   reminder re-parsed whole stores for every person, so a tick froze the server for 28–33 s
   at 104 MB and 60 people. Because the next tick began as soon as one ended, the server
   was frozen nearly all day.

   This takes the store prod-scale-bench.js builds (run that once first). It adds a year of
   meetings, calls, tasks and DWT activities for 60 people, about five of each per person
   today. It then times three ticks at 11:00 IST: the first sends the day's reminders, the
   other two are the steady state. It ends with the freeze monitor's view (/api/load-stats).
   Usage:  node tests/perf/prod-scale-bench.js && node tests/perf/reminder-tick-bench.js   */
const path = require('path'), fs = require('fs'), http = require('http'), { spawn, execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(__dirname, '..', '.work', 'perf-prod', 'data.json');
const WORK = path.join(__dirname, '..', '.work', 'perf-tick');
const PORT = 3094, base = 'http://127.0.0.1:' + PORT;

function build() {
  const d = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const team = JSON.parse(d.team).filter((t) => t && t.id), clients = JSON.parse(d.clients);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const day = (o) => { const x = new Date('2026-12-15T12:00:00Z'); x.setUTCDate(x.getUTCDate() + o); return x.toISOString().slice(0, 10); };
  const meetings = [], calls = [], acts = [], tasks = [];
  for (let i = 0; i < 40000; i++) {
    const t = pick(team), c = pick(clients), dd = i % 130 === 0 ? '2026-12-15' : day(-Math.floor(rnd() * 365));
    meetings.push({ id: 'MTG-' + i, assignTo: t.id, createdBy: t.id, clientId: c.id, scheduledDate: dd, scheduledTime: (9 + i % 9) + ':00',
      status: 'Scheduled', subject: 'Review meeting ' + i, meetingType: 'Review', location: 'Office', notes: 'x'.repeat(200) });
    calls.push({ id: 'CALL-' + i, loggedBy: t.id, clientId: c.id, callDate: dd, startTime: (9 + i % 9) + ':30', status: 'Planned', subject: 'Follow up ' + i, notes: 'y'.repeat(200) });
    tasks.push({ id: 'TSK-' + i, assignTo: t.id, clientId: c.id, dueDate: dd, description: 'Task ' + i, taskType: 'Service', overallStatus: 'Not Started', notes: 'z'.repeat(200) });
    if (i < 15000) acts.push({ id: 'ACT-' + i, userId: t.id, clientId: c.id, date: dd, plannedStart: (9 + i % 9) + ':15', title: 'Activity ' + i, activityType: 'Call', status: 'Planned' });
  }
  Object.assign(d, { meetings: JSON.stringify(meetings), callEntries: JSON.stringify(calls), tasks: JSON.stringify(tasks), workActivities: JSON.stringify(acts) });
  fs.rmSync(WORK, { recursive: true, force: true }); fs.mkdirSync(WORK, { recursive: true });
  fs.writeFileSync(path.join(WORK, 'data.json'), JSON.stringify(d));
  return (fs.statSync(path.join(WORK, 'data.json')).size / 1e6).toFixed(1);
}
const req = (p, opt, body) => new Promise((res, rej) => {
  const r = http.request(base + p, Object.assign({ agent: false }, opt || {}), (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => res({ h: x.headers, b })); });
  r.on('error', rej); if (body) r.end(body); else r.end();
});

(async () => {
  if (!fs.existsSync(SRC)) { console.error('Run node tests/perf/prod-scale-bench.js first: it builds ' + SRC); process.exit(1); }
  const mb = build();
  const env = Object.assign({}, process.env, { CRM_USERS_DB: path.join(WORK, 'users.db') });
  execFileSync('node', ['scripts/user.js', 'add', 'tick@perf.test', 'perfpassword1'], { cwd: ROOT, env, stdio: 'ignore' });
  const srv = spawn('node', ['server.js'], { cwd: ROOT, stdio: 'ignore', env: Object.assign(env, { PORT, CRM_DB_FILE: path.join(WORK, 'data.json'),
    CRM_REMINDERS: 'manual', CRM_CONNECTIONS_FILE: path.join(WORK, 'conn.json'), CRM_REMINDER_FILE: path.join(WORK, 'rem.json'), CRM_BUILD_GATE: 'off' }) });
  try {
    for (let i = 0; i < 600; i++) { try { await req('/api/health'); break; } catch (e) { await new Promise((r) => setTimeout(r, 100)); } }
    const login = await req('/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 'email=tick%40perf.test&password=perfpassword1');
    const H = { 'Content-Type': 'application/json', Cookie: String((login.h['set-cookie'] || [''])[0]).split(';')[0] };
    console.log('store ' + mb + ' MB, 60 people');
    for (const [label, at] of [['tick 1, 11:00 (sends the day\'s reminders)', '05:30:00'], ['tick 2, 11:00:30', '05:30:30'], ['tick 3, 11:01', '05:31:00']]) {
      const t = Date.now();
      await req('/api/reminders/run', { method: 'POST', headers: H }, JSON.stringify({ at: '2026-12-15T' + at + 'Z' }));
      console.log(label.padEnd(44) + String(Date.now() - t).padStart(7) + ' ms');
    }
    const e = JSON.parse((await req('/api/load-stats')).b).eventLoop;
    if (e) console.log('freeze monitor: ' + e.stalls.length + ' stall(s) of ' + e.stallThresholdMs + ' ms or more ' + JSON.stringify(e.stalls.map((s) => s.ms)) + ', server memory ' + e.rssMB + ' MB');
  } finally { srv.kill(); }
})().catch((e) => { console.error(e); process.exit(1); });
