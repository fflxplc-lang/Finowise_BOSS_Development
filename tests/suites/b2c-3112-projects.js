/* b2c_Changes (31-12-2026) §8: Projects — members, client selection, automatic status, dashboard columns,
   weighted progress, removing a column keeps its data. Synthetic (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let I;
  await t.step('clients and people to work with', async () => {
    I = await t.eval(async ()=>{
      const branches = DB.config.branches || [];
      const brA = branches[0], brB = branches[1] || branches[0];
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE), now = new Date().toISOString();
      const mkU = (name, branch) => ({id: uid('USR'), name, email: name.replace(/\W/g, '').toLowerCase() + '@finowise.test', role, status: 'Active', branch, perms: {Projects: {view: 1}}, adminFlags: {}, createdAt: now, documents: [], notes: []});
      const m1 = mkU('ZZ Prj Member', brA), m2 = mkU('ZZ Prj Outsider', brB);
      DB.team.push(m1, m2); await save('team');
      const mkC = (nm, extra) => { const c = Object.assign({id: uid('CMS'), cmsName: 'ZZ Prj ' + nm, rmName: currentUser, branch: brA, clientCategory: 'ZZGold', createdAt: now, createdBy: currentUser}, extra || {}); initState('CMS', c); DB.clients.push(c); return c; };
      const a = mkC('Alpha', {clientCategory: 'ZZGold', city: 'ZZPune'}), b = mkC('Beta', {clientCategory: 'ZZGold', city: 'ZZMumbai'}), c = mkC('Gamma', {clientCategory: 'ZZSilver', city: 'ZZPune'});
      await save('clients');
      return {m1: m1.id, m2: m2.id, a: a.id, b: b.id, c: c.id, brA, brB};
    });
    return 'made';
  });
  await t.step('the form offers National / Branch / Individuals and All / Branch / Individuals / Conditional, and AND / OR conditions', async () => {
    const r = await t.eval(async ()=>{ openProjectForm(); await new Promise(z=>setTimeout(z, 50));
      const out = {mem: [...document.querySelectorAll('input[name=prjMem]')].map(x=>x.value), cli: [...document.querySelectorAll('input[name=prjCli]')].map(x=>x.value),
        op: [...document.querySelectorAll('#f_prjCondOp option')].map(o=>o.value), auto: !!(document.getElementById('f_prjAutoStatus') || {}).checked};
      closeModal(); return out; });
    if(r.mem.join() !== 'national,branch,individuals' || r.cli.join() !== 'all,branch,individuals,conditional' || r.op.join() !== 'AND,OR' || !r.auto) throw new Error(JSON.stringify(r));
    return 'all options there; automatic status ticked for a new project';
  });
  await t.step('a conditional, dynamic project: category ZZGold AND city ZZPune picks Alpha only; OR picks all three; a new match joins on opening', async () => {
    const r = await t.eval(async I=>{
      const sel = rules => ({mode: 'conditional', dynamic: true, conditions: {op: rules.op, rules: rules.r}});
      const and = sel({op: 'AND', r: [{field: 'clientCategory', cmp: 'eq', value: 'ZZGold'}, {field: 'city', cmp: 'eq', value: 'ZZPune'}]});
      const or = sel({op: 'OR', r: [{field: 'clientCategory', cmp: 'eq', value: 'ZZGold'}, {field: 'city', cmp: 'eq', value: 'ZZPune'}]});
      const zz = c => /^ZZ Prj /.test(c.cmsName);
      const andN = DB.clients.filter(c=>zz(c) && prjSelMatch(and, c)).map(c=>c.cmsName), orN = DB.clients.filter(c=>zz(c) && prjSelMatch(or, c)).length;
      const p = {id: uid('PRJ'), projectNo: nextProjectNo(), name: 'ZZ Nominee drive', type: projectTypeLabel('tasks'), category: 'Other', startDate: '2026-12-01', dueDate: '2027-01-31',
        owner: currentUser, branch: '', status: 'Not Started', autoStatus: true, members: {mode: 'individuals', ids: [I.m1]}, clientSel: and, createdAt: new Date().toISOString(), createdBy: currentUser};
      DB.projects.push(p); await save('projects');
      await prjSyncClients(p, 'saved');
      const first = prjClientsOf(p).map(c=>c.cmsName);
      const d = DB.clients.find(c=>c.id === I.c); d.clientCategory = 'ZZGold'; await save('clients');      // Gamma now matches
      projectDetailId = p.id; navigate('projects'); await new Promise(z=>setTimeout(z, 300));
      const after = prjClientsOf(p).map(c=>c.cmsName).sort();
      return {andN, orN, first, after, pid: p.id, status: p.status};
    }, I);
    if(JSON.stringify(r.andN) !== '["ZZ Prj Alpha"]' || r.orN !== 3 || JSON.stringify(r.first) !== '["ZZ Prj Alpha"]' || JSON.stringify(r.after) !== '["ZZ Prj Alpha","ZZ Prj Gamma"]' || r.status !== 'Not Started') throw new Error(JSON.stringify(r));
    I.pid = r.pid;
    return 'AND → Alpha; OR → 3; Gamma joined when it came to match; status Not Started';
  });
  await t.step('members: National is everybody, Branch is that branch, Individuals plus owner; a member who is out of scope still sees it', async () => {
    const r = await t.eval(I=>{
      const p = DB.projects.find(x=>x.id === I.pid);
      const nat = prjMembers({members: {mode: 'national'}}).length, active = DB.team.filter(isMemberActive).length;
      const br = prjMembers({members: {mode: 'branch', branch: I.brB}}).every(id=>(recById(DB.team, id) || {}).branch === I.brB);
      const ind = prjMembers(p).sort().join() === [I.m1, currentUser].sort().join();
      const was = currentUser, wasAdmin = window.isAdmin; window.isAdmin = u=>u ? wasAdmin(u) : false;
      currentUser = I.m1; const mine = prjMemberProjects().some(x=>x.id === I.pid), track = prjMayTrack(p), conf = prjMayConfigure(p);
      currentUser = I.m2; const other = prjMemberProjects().some(x=>x.id === I.pid);
      currentUser = was; window.isAdmin = wasAdmin;
      return {nat: nat === active, br, ind, mine, track, conf, other};
    }, I);
    if(!r.nat || !r.br || !r.ind || !r.mine || !r.track || r.conf || r.other) throw new Error(JSON.stringify(r));
    return 'national = all active; branch filtered; member sees and updates it but cannot change columns; outsider does not see it';
  });
  await t.step('columns with Value + Yes/No sub-columns, from a client field (AUM) and the project\'s own; the dashboard draws them', async () => {
    const r = await t.eval(async I=>{
      const aum = await prjAddColumn(I.pid, {source: 'client', field: '__aum', label: '', subs: ['value', 'yesno']});
      const kyc = await prjAddColumn(I.pid, {source: 'manual', label: 'ZZ Nominee form', subs: ['value', 'yesno']});
      const f3 = await prjAddColumn(I.pid, {source: 'manual', label: 'ZZ F3', subs: ['yesno']});
      const f4 = await prjAddColumn(I.pid, {source: 'manual', label: 'ZZ F4', subs: ['yesno']});
      const f5 = await prjAddColumn(I.pid, {source: 'manual', label: 'ZZ F5', subs: ['yesno']});
      render(); await new Promise(z=>setTimeout(z, 100));
      const head = [...document.querySelectorAll('#prjDashTable thead tr:first-child th')].map(th=>th.textContent.replace(/[✎✕]/g, '').trim());
      return {ids: [aum.id, kyc.id, f3.id, f4.id, f5.id], aumLabel: aum.label, head, rows: document.querySelectorAll('#prjDashTable tbody tr[data-client]').length};
    }, I);
    if(r.aumLabel !== 'AUM (book)' || r.head[0] !== 'Client' || r.head[r.head.length - 1] !== 'Status / Progress' || r.head.length !== 7 || r.rows !== 2) throw new Error(JSON.stringify(r));
    I.cols = r.ids;
    return r.head.join(' | ');
  });
  /* (01-01-2027) a client-field Value is the CMS value, read-only: typing over it is refused */
  await t.step('Value fills itself from BOSS (a column called "SIP" reads the client\'s SIP); Yes/No is left blank; it cannot be typed over', async () => {
    const r = await t.eval(async I=>{
      DB.platformSips.push({id: uid('PFS'), clientId: I.a, platform: 'ZZP', report: 'SIP', monthlyAmount: 4500}); await save('platformSips');
      const col = await prjAddColumn(I.pid, {source: 'manual', label: 'SIP', subs: ['value', 'yesno']});
      render(); await new Promise(z=>setTimeout(z, 80));
      const row = document.querySelector('#prjDashTable tr[data-client="' + I.a + '"]');
      window.alert = () => {};
      const inputs = [...row.querySelectorAll('.prj-cmsval')].map(i=>i.textContent.trim());
      const yn = [...row.querySelectorAll('select.prj-yn')].map(s=>s.value);
      const p = DB.projects.find(x=>x.id === I.pid), cl = DB.clients.find(c=>c.id === I.a);
      await prjSetCell(I.pid, I.a, col.id, 'value', '₹5,000 from form');
      const typed = prjCellValue(cl, col, prjCellMap(p).get(I.a + '|' + col.id));
      await prjSetCell(I.pid, I.a, col.id, 'value', '');
      const back = prjCellValue(cl, col, prjCellMap(p).get(I.a + '|' + col.id));
      await prjRemoveColumn(I.pid, col.id, true);
      return {source: col.source, field: col.field, inputs, yn, typed, back, sys: money(4500)};
    }, I);
    if(r.source !== 'client' || r.field !== '__sip' || r.inputs.indexOf(r.sys) < 0 || r.yn.some(v=>v !== '') || r.typed !== r.sys || r.back !== r.sys) throw new Error(JSON.stringify(r));
    return '"SIP" → client SIP ' + r.sys + ' filled in; every Yes/No blank; typing over it refused — stays ' + r.typed;
  });
  await t.step('the document\'s example: Yes, Yes, Yes, No, No → 60%; a member\'s first mark puts the project In Progress', async () => {
    const r = await t.eval(async I=>{
      const was = currentUser; currentUser = I.m1;
      const yes = ['Yes', 'Yes', 'Yes', 'No', 'No'];
      for(let i = 0; i < 5; i++) await prjSetCell(I.pid, I.a, I.cols[i], 'yes', yes[i]);
      await prjSetCell(I.pid, I.a, I.cols[1], 'value', 'ZZ-F-0091');
      currentUser = was;
      const p = DB.projects.find(x=>x.id === I.pid);
      const pr = prjClientProgress(p, I.a, prjCellMap(p));
      const cell = DB.projectTracking.find(x=>x.projectId === I.pid && x.clientId === I.a && x.colId === I.cols[1]);
      return {pct: pr.pct, status: p.status, by: cell.by, value: cell.value, hist: cell.history.length};
    }, I);
    if(r.pct !== 60 || r.status !== 'In Progress' || r.by !== I.m1 || r.value !== 'ZZ-F-0091' || r.hist !== 2) throw new Error(JSON.stringify(r));
    return '60%; In Progress; the cell keeps who and its history';
  });
  await t.step('N/A is not counted; weights are configurable; project progress is over all its clients', async () => {
    const r = await t.eval(async I=>{
      const p = DB.projects.find(x=>x.id === I.pid);
      await prjSetCell(I.pid, I.a, I.cols[3], 'yes', 'N/A'); await prjSetCell(I.pid, I.a, I.cols[4], 'yes', 'N/A');
      const na = prjClientProgress(p, I.a, prjCellMap(p)).pct;                  // 3 of 3 applicable
      await prjSetCell(I.pid, I.a, I.cols[3], 'yes', 'No'); await prjSetCell(I.pid, I.a, I.cols[4], 'yes', 'No');
      await prjEditColumn(I.pid, I.cols[0], {weight: 3});                     // AUM weighs 3: (3+1+1)/(3+1+1+1+1) = 5/7
      const w = prjClientProgress(p, I.a, prjCellMap(p)).pct;
      const proj = projectProgress(p).pct;                                     // Gamma has nothing yet: 5 / 14
      return {na, w, proj};
    }, I);
    if(r.na !== 100 || r.w !== 71.4 || r.proj !== 36) throw new Error(JSON.stringify(r));
    return 'N/A left out → 100%; weight 3 → 71.4%; project (2 clients) 36%';
  });
  await t.step('removing a column hides it and keeps its values; adding it again brings them back; all of it in the history', async () => {
    const r = await t.eval(async I=>{
      const p = DB.projects.find(x=>x.id === I.pid);
      await prjRemoveColumn(I.pid, I.cols[1], true);
      const hidden = !prjCols(p).some(c=>c.id === I.cols[1]);
      const kept = DB.projectTracking.find(x=>x.projectId === I.pid && x.clientId === I.a && x.colId === I.cols[1]);
      render(); await new Promise(z=>setTimeout(z, 50));
      const headNow = [...document.querySelectorAll('#prjDashTable thead tr:first-child th')].some(th=>/ZZ Nominee form/.test(th.textContent));
      const back = await prjAddColumn(I.pid, {source: 'manual', label: 'ZZ Nominee form', subs: ['value', 'yesno']});
      const cell = prjCellMap(p).get(I.a + '|' + back.id);
      return {hidden, kept: kept && kept.value, headNow, sameId: back.id === I.cols[1], back: cell && cell.value, yes: cell && cell.yes,
        hist: (p.trackHistory || []).map(h=>h.action).filter(a=>/Added|Removed|Restored|Changed/.test(a))};
    }, I);
    if(!r.hidden || r.kept !== 'ZZ-F-0091' || r.headNow || !r.sameId || r.back !== 'ZZ-F-0091' || r.yes !== 'Yes' || r.hist.indexOf('Removed') < 0 || r.hist.indexOf('Restored') < 0 || r.hist.indexOf('Changed') < 0) throw new Error(JSON.stringify(r));
    return 'hidden with data kept; restored as the same column with ZZ-F-0091 and Yes; history: ' + [...new Set(r.hist)].join(', ');
  });
  await t.step('everything Yes on every client → Completed automatically, with 100%', async () => {
    const r = await t.eval(async I=>{
      const p = DB.projects.find(x=>x.id === I.pid);
      for(const cid of [I.a, I.c]) for(const col of I.cols) await prjSetCell(I.pid, cid, col, 'yes', 'Yes');
      return {status: p.status, pct: projectProgress(p).pct, list: (navigate('projects'), projectDetailId = null, render(), [...document.querySelectorAll('#prjTable tbody tr')].some(tr=>/ZZ Nominee drive/.test(tr.textContent) && /100%/.test(tr.textContent)))};
    }, I);
    if(r.status !== 'Completed' || r.pct !== 100) throw new Error(JSON.stringify(r));
    return 'Completed, 100%' + (r.list ? '; the list shows 100%' : '');
  });
  await t.step('an existing project with no new settings works as before', async () => {
    const r = await t.eval(async ()=>{
      const p = {id: uid('PRJ'), projectNo: nextProjectNo(), name: 'ZZ Old style', type: projectTypeLabel('tasks'), category: 'Other', status: 'Planned', owner: currentUser, createdAt: new Date().toISOString()};
      DB.projects.push(p); DB.projectTasks.push({id: uid('PTK'), projectId: p.id, title: 'ZZ t', status: 'Done'}, {id: uid('PTK'), projectId: p.id, title: 'ZZ t2', status: 'To Do'});
      await save('projects'); await save('projectTasks');
      const changed = await prjAutoStatusSync(p);
      return {pct: projectProgress(p).pct, status: p.status, changed};
    });
    if(r.pct !== 50 || r.status !== 'Planned' || r.changed) throw new Error(JSON.stringify(r));
    return 'tasks progress 50%; its hand-set status untouched';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
