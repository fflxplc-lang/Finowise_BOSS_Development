/* HOW LONG EACH SCREEN TAKES TO DRAW (01-12-2026), on the same firm-sized
   store as boot-bench.js. Signs in as an admin (the biggest view of the data),
   then for each main screen times navigate() — the screen's own render — and
   the frame after it (pagination and anything else that runs on the next
   frame), three times, reporting the median. Also times one keystroke in the
   CMS search box.
   Usage:  node tests/perf/view-bench.js
   Options (environment):
     FULL=1      every module holds a firm's worth of records, not only LMS/CMS/RMS/DST
     THROTTLE=4  the browser runs 4x slower — an ordinary office PC or laptop
     AS=rm       signed in as an RM (own scope) instead of an admin
     VIEWS=a,b   only these screens
   ---- the store below is boot-bench.js's ----
   HOW LONG BOSS TAKES TO OPEN — measured, not guessed (18-11-2026).

   Starts a server on a store the size of a working firm's, signs in, and
   reloads the page several times over a simulated office connection
   (latency and bandwidth below), reporting for each load:
     drawn    — from pressing reload to the first screen with data on it
     requests — how many went out before that, and how much came down
     data     — when the first and last store read finished
   Usage:  node tests/perf/boot-bench.js [latencyMs] [downMbps] [runs]   */
const path = require('path'), fs = require('fs'), {spawn, execFileSync} = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const {chromium} = require(path.join(__dirname, '..', 'node_modules', 'playwright-core'));
const LAT = Number(process.argv[2] || 60), MBPS = Number(process.argv[3] || 20), RUNS = Number(process.argv[4] || 3);
const PORT = 3092, WORK = path.join(__dirname, '..', '.work', 'perf-views');

function bigStore(){
  const now = new Date().toISOString(), s = {};
  const pad = (n, w) => String(n).padStart(w, '0');
  const team = Array.from({length: 60}, (_, i) => ({id: 'USR-P' + pad(i, 3), name: 'Person ' + i, email: 'p' + i + '@perf.test', role: i ? 'RM' : 'Admin',
    status: 'Active', scope: 'own', branch: ['Varanasi', 'Mumbai', 'Pune'][i % 3], perms: {CMS: {view: 1, edit: 1}}, adminFlags: {}, createdAt: now}));
  const filler = (n) => Object.fromEntries(Array.from({length: n}, (_, k) => ['field' + k, 'value ' + k + ' some text here']));
  const clients = Array.from({length: 2300}, (_, i) => Object.assign({id: 'CMS-P' + pad(i, 5), cmsName: 'Client ' + i, rmName: team[i % 60].id, branch: team[i % 60].branch,
    mobile: '98' + pad(i, 8), pan: 'ABCDE' + pad(i, 4) + 'F', state: 'cifSent', createdAt: now}, filler(30)));
  const leads = Array.from({length: 3000}, (_, i) => Object.assign({id: 'LMS-P' + pad(i, 5), firstName: 'Lead', lastName: String(i), assignedTo: team[i % 60].id,
    branch: team[i % 60].branch, mobile: '97' + pad(i, 8), createdAt: now}, filler(15)));
  const reviews = Array.from({length: 3000}, (_, i) => Object.assign({id: 'RMS-P' + pad(i, 5), clientId: clients[i % 2300].id, reviewType: 'Portfolio Review', meetingDate: '2027-01-01'}, filler(8)));
  const tasks = Array.from({length: 3000}, (_, i) => Object.assign({id: 'TSK-P' + pad(i, 5), title: 'Task ' + i, assignTo: team[i % 60].id, dueDate: '2026-12-01'}, filler(8)));
  const audit = Array.from({length: 20000}, (_, i) => ({id: 'AUD-P' + i, module: 'CMS', recordId: clients[i % 2300].id, action: 'Client Updated', by: team[i % 60].id, at: now,
    changes: [{field: 'city', oldValue: 'A', newValue: 'B'}]}));
  const uploads = Array.from({length: 40}, (_, i) => ({id: 'UP-P' + i, platform: 'NJ', fileName: 'f' + i + '.xlsx', uploadedAt: now, rows: 400}));
  Object.assign(s, {team, clients, leads, reviews, tasks, auditLog: audit, assetUploads: uploads,
    notifications: Array.from({length: 5000}, (_, i) => ({id: 'N' + i, userId: team[i % 60].id, text: 'Something happened ' + i, at: now}))});
  uploads.forEach((u, j) => { s['assetRows.' + u.id] = Array.from({length: 400}, (_, i) => ({cid: clients[(j * 400 + i) % 2300].id, scheme_name: 'Scheme ' + i, folio: 'F' + i,
    current_value: 100000 + i, invested: 90000, units: 12.3, nav: 45.6, platform: 'NJ', product: 'Mutual Fund'})); });
  if(process.env.FULL){
    const day = (i) => new Date(Date.now() - (i % 120) * 864e5).toISOString().slice(0, 10);
    const cid = (i) => clients[i % 2300].id, who = (i) => team[i % 60].id;
    s.transactions = Array.from({length: 6000}, (_, i) => ({id: 'TXN-P' + i, clientId: cid(i), product: 'Mutual Fund', platform: 'NJ', transactionType: ['Purchase', 'SIP', 'Redemption'][i % 3],
      amount: 5000 + i, status: ['Pending', 'Completed'][i % 2], createdBy: who(i), createdAt: day(i) + 'T10:00:00.000Z'}));
    s.businessEntries = Array.from({length: 4000}, (_, i) => ({id: 'BIZ-P' + i, clientId: cid(i), dbtType: 'Fresh', productCategory: 'Mutual Fund', platform: 'NJ', amount: 10000 + i,
      entryDate: day(i), createdBy: who(i), createdAt: day(i) + 'T10:00:00.000Z'}));
    s.meetings = Array.from({length: 4000}, (_, i) => ({id: 'MTG-P' + i, subject: 'Meeting ' + i, clientId: cid(i), meetingType: 'Client Meeting', scheduledDate: day(i), scheduledTime: '11:00',
      assignTo: who(i), status: ['Scheduled', 'Completed'][i % 2], createdAt: day(i) + 'T09:00:00.000Z'}));
    s.callEntries = Array.from({length: 6000}, (_, i) => ({id: 'CALL-P' + i, clientId: i % 2 ? cid(i) : '', leadId: i % 2 ? '' : leads[i % 3000].id, loggedBy: who(i), callDate: day(i),
      outcome: 'Connected', notes: 'Spoke about SIP ' + i, createdAt: day(i) + 'T12:00:00.000Z'}));
    s.queries = Array.from({length: 2500}, (_, i) => ({id: 'QRY-P' + i, clientId: cid(i), subject: 'Query ' + i, status: ['Open', 'Closed'][i % 2], assignTo: who(i), createdBy: who(i), createdAt: day(i) + 'T08:00:00.000Z'}));
    s.recommendations = Array.from({length: 2500}, (_, i) => ({id: 'REC-P' + i, clientId: cid(i), productCategory: 'Mutual Fund', investmentMode: 'Lumpsum', status: 'Draft', createdBy: who(i), createdAt: day(i) + 'T08:00:00.000Z'}));
    s.platformHoldings = Array.from({length: 12000}, (_, i) => ({id: 'PH-P' + i, clientId: cid(i), scheme: 'Scheme ' + (i % 300), platform: ['NJ', 'Anand Rathi', 'Finowise'][i % 3], product: 'Mutual Fund',
      invested: 90000, current: 100000 + i, units: 12.3, folio: 'F' + i}));
    s.platformSips = Array.from({length: 5000}, (_, i) => ({id: 'PS-P' + i, clientId: cid(i), scheme: 'Scheme ' + (i % 300), platform: 'NJ', amount: 5000, sipDay: 5, status: 'Active'}));
    s.workActivities = Array.from({length: 8000}, (_, i) => ({id: 'WA-P' + i, memberId: who(i), date: day(i), title: 'Activity ' + i, start: '10:00', end: '11:00', createdAt: day(i) + 'T08:00:00.000Z'}));
    s.hrAttendance = Array.from({length: 7200}, (_, i) => ({id: 'ATT-P' + i, memberId: who(i), date: day(Math.floor(i / 60)), in: '09:30', out: '18:30',
      sessions: [{in: day(Math.floor(i / 60)) + 'T04:00:00.000Z', out: day(Math.floor(i / 60)) + 'T13:00:00.000Z'}]}));
    s.campaigns = Array.from({length: 300}, (_, i) => ({id: 'CMP-P' + i, name: 'Campaign ' + i, status: 'Draft', createdBy: who(i), createdAt: day(i) + 'T08:00:00.000Z'}));
    s.projects = Array.from({length: 300}, (_, i) => ({id: 'PRJ-P' + i, name: 'Project ' + i, owner: who(i), status: 'Active', branch: team[i % 60].branch, createdAt: day(i) + 'T08:00:00.000Z'}));
    s.docLinks = Array.from({length: 3000}, (_, i) => ({id: 'DL-P' + i, token: 'tok' + i, type: 'CIF', recordModule: 'CMS', recordId: cid(i), createdBy: who(i), createdAt: day(i) + 'T08:00:00.000Z'}));
  }
  const out = {}; Object.keys(s).forEach(k => { out[k] = JSON.stringify(s[k]); });
  return out;
}


(async () => {
  fs.rmSync(WORK, {recursive: true, force: true}); fs.mkdirSync(WORK, {recursive: true});
  const env = Object.assign({}, process.env, {CRM_USERS_DB: path.join(WORK, 'users.db')});
  execFileSync('node', ['scripts/user.js', 'add', 'perf@perf.test', 'perfpassword1'], {cwd: ROOT, env, stdio: 'ignore'});
  execFileSync('node', ['scripts/user.js', 'role', 'perf@perf.test', 'admin'], {cwd: ROOT, env, stdio: 'ignore'});
  fs.writeFileSync(path.join(WORK, 'data.json'), JSON.stringify(bigStore()));
  const srv = spawn('node', ['server.js'], {cwd: ROOT, env: Object.assign(env, {PORT, CRM_DB_FILE: path.join(WORK, 'data.json'), CRM_REMINDERS: 'manual',
    CRM_CONNECTIONS_FILE: path.join(WORK, 'conn.json')}), stdio: 'ignore'});
  for(let i = 0; i < 100; i++){ try { await fetch('http://localhost:' + PORT + '/api/health'); break; } catch(e){ await new Promise(r => setTimeout(r, 100)); } }
  const browser = await chromium.launch({executablePath: process.env.BOSS_CHROME || undefined});
  try {
    let page = await browser.newPage({viewport: {width: 1500, height: 950}});
    const base = 'http://localhost:' + PORT;
    await page.goto(base + '/login');
    await page.fill('#email', 'perf@perf.test'); await page.fill('#password', 'perfpassword1');
    await Promise.all([page.waitForNavigation(), page.click('button[type=submit]')]);
    await page.waitForFunction(() => typeof DB !== 'undefined' && DB && DB.clients && DB.clients.length && document.getElementById('content') && document.getElementById('content').children.length, null, {timeout: 120000});
    await page.waitForTimeout(4000);
    if(process.env.AS === 'rm'){
      /* An RM's own account (USR-P001, own scope), the way BOSS makes one: synced from the team, then signed in. */
      const acct = await page.evaluate(async () => (await fetch('/api/users/sync', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()),
        body: JSON.stringify({memberId: 'USR-P001', email: 'p1@perf.test'})})).json());
      const ctx = await browser.newContext({viewport: {width: 1500, height: 950}});
      const pg = await ctx.newPage();
      await pg.goto(base + '/login'); await pg.fill('#email', 'p1@perf.test'); await pg.fill('#password', acct.password);
      await Promise.all([pg.waitForNavigation(), pg.click('button[type=submit]')]);
      /* a new account chooses its own password first, as a person would */
      if(/set-password/.test(pg.url())){
        const pw = 'Zz!perf-rm-password1';
        const r = await pg.evaluate(async ([cur, pw]) => (await fetch('/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({current: cur, password: pw, confirm: pw})})).status, [acct.password, pw]);
        if(r !== 200) throw new Error('could not set the RM password: ' + r);
        await pg.goto(base + '/');
      }
      await pg.waitForFunction(() => typeof DB !== 'undefined' && DB && DB.clients && document.getElementById('content') && document.getElementById('content').children.length, null, {timeout: 120000});
      await pg.waitForTimeout(3000);
      page = pg;
      console.log('signed in as an RM: ' + await page.evaluate(() => DB.clients.length + ' clients, ' + DB.reviews.length + ' reviews, ' + DB.tasks.length + ' tasks in reach'));
    }
    if(Number(process.env.THROTTLE) > 1){
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', {rate: Number(process.env.THROTTLE)});
      console.log('browser slowed ' + process.env.THROTTLE + 'x (an ordinary office PC)');
    }
    /* PROFILE=view: a CPU profile of drawing that one screen, the functions that took the time, by self time
       and by total time (21-12-2026, for the slow Insights › Analytics page). */
    if(process.env.PROFILE){
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', {interval: 100});
      await cdp.send('Profiler.start');
      await page.evaluate(v => { const [a, b] = v.split(':'); navigate(a, b); }, process.env.PROFILE);
      const {profile} = await cdp.send('Profiler.stop');
      const byId = new Map(profile.nodes.map(n => [n.id, n])), self = new Map(), parent = new Map();
      profile.nodes.forEach(n => (n.children || []).forEach(c => parent.set(c, n.id)));
      const dt = profile.timeDeltas, cnt = new Map();
      profile.samples.forEach((id, i) => cnt.set(id, (cnt.get(id) || 0) + (dt[i] || 0)));
      const name = n => (n.callFrame.functionName || '(anon)') + ':' + (n.callFrame.lineNumber + 1);
      const tot = new Map();
      for(const [id, us] of cnt){
        const n = byId.get(id); self.set(name(n), (self.get(name(n)) || 0) + us);
        const seen = new Set(); let cur = id;
        while(cur){ const nm = name(byId.get(cur)); if(!seen.has(nm)){ seen.add(nm); tot.set(nm, (tot.get(nm) || 0) + us); } cur = parent.get(cur); }
      }
      const top = m => [...m].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => '  ' + String(Math.round(v / 1000)).padStart(6) + ' ms  ' + k).join('\n');
      console.log('self time:\n' + top(self) + '\ntotal time:\n' + top(tot));
      return;
    }
    /* REPORTS=1: how long each report under Insights › Reports takes to draw. */
    if(process.env.REPORTS){
      const r = await page.evaluate(async () => {
        const out = [];
        for(const rep of REPORTS){
          const t0 = performance.now(); let err = '';
          try { openReport(rep.id); } catch(e){ err = String(e).slice(0, 80); }
          await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
          out.push([rep.id, Math.round(performance.now() - t0), err]);
        }
        return out;
      });
      r.forEach(x => console.log(('report ' + x[0]).padEnd(34) + String(x[1]).padStart(6) + ' ms ' + x[2]));
      return;
    }
    const views = (process.env.VIEWS || 'dashboard,lms,lng,cms,rms,dst,recommendations,meetings,calls,arc,dwt,djt,business,transactions,campaigns,projects,reports,mis,analytics,sdcanalytics,skills,teammembers,queries,recyclebin,approvals,profile,hrdashboard,hrattendance,portfolio').split(',');
    const ids = await page.evaluate(() => ({c: DB.clients[5].id, r: DB.reviews[5].id, l: DB.leads[5].id}));
    const cases = views.map(v => [v, null]).concat([['cms', ids.c], ['rms', ids.r], ['lms', ids.l], ['settings', 'importmgmt'], ['settings', 'sdccourses']]);
    const out = [];
    for(const [v, arg] of cases){
      const r = await page.evaluate(async ([v, arg]) => {
        const times = [], after = [];
        for(let k = 0; k < 3; k++){
          const t0 = performance.now();
          try { if(v === 'rms' && arg){ reviewDetailId = arg; } navigate(v, arg === null ? undefined : arg); } catch(e){ return {err: String(e)}; }
          const t1 = performance.now();
          await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
          times.push(t1 - t0); after.push(performance.now() - t1);
        }
        times.sort((a, b) => a - b); after.sort((a, b) => a - b);
        return {ms: Math.round(times[1]), next: Math.round(after[1]), rows: document.querySelectorAll('#content tr').length, nodes: document.getElementById('content').getElementsByTagName('*').length};
      }, [v, arg]);
      out.push([v + (arg ? ' › ' + arg : ''), r]);
      console.log((v + (arg ? ' › ' + arg : '')).padEnd(34) + (r.err ? 'ERROR ' + r.err : String(r.ms).padStart(6) + ' ms render' + String(r.next).padStart(6) + ' ms next frame' + String(r.rows).padStart(7) + ' rows' + String(r.nodes).padStart(8) + ' nodes'));
    }
    const key = await page.evaluate(async () => {
      navigate('cms'); await new Promise(res => setTimeout(res, 300));
      const box = document.querySelector('#content input.search, #content input[type="search"], #content input[placeholder*="Search"]');
      if(!box) return {err: 'no search box'};
      const t0 = performance.now();
      box.value = 'Client 12'; box.dispatchEvent(new Event('input', {bubbles: true}));
      await new Promise(res => setTimeout(res, 400));
      await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
      return {ms: Math.round(performance.now() - t0 - 400)};
    });
    console.log('CMS search keystroke (after its debounce)'.padEnd(34) + JSON.stringify(key));
  } finally { await browser.close(); srv.kill(); }
})().catch(e => { console.error(e); process.exit(1); });
