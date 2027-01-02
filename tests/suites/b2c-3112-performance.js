/* b2c_Changes (31-12-2026) §4: HR › Performance Tracker — the incentive rules, parameter by parameter; own view for
   everybody, the reporting line for managers, everybody for admin/HR. Synthetic data (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let ids;
  await t.step('a manager and an RM reporting to them, and someone outside the line', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString(), role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE);
      const mk = (name, up)=>({id: uid('USR'), name, email: name.replace(/\W/g, '').toLowerCase() + '@finowise.test', role, status: 'Active', parentUserId: up || null, managerIds: up ? [up] : [], branch: (DB.config.branches || [])[0], perms: {}, adminFlags: {}, createdAt: now, documents: [], notes: []});
      const mgr = mk('ZZ Perf Manager'), rm = Object.assign(mk('ZZ Perf RM', mgr.id), {incentiveCategory: 'sales'}), sub = mk('ZZ Perf Sub', rm.id), other = mk('ZZ Perf Other');
      DB.team.push(mgr, rm, sub, other); await save('team');
      return {mgr: mgr.id, rm: rm.id, sub: sub.id, other: other.id};
    });
    return 'made';
  });
  await t.step('HR › Performance Tracker is in the rail and draws the team list for the admin', async () => {
    const r = await t.eval(async ()=>{ window._pt = {who: '', month: ''}; navigate('hrperformance'); await new Promise(z=>setTimeout(z, 200));
      return {rail: [...document.querySelectorAll('.nav-item')].some(n=>/Performance Tracker/.test(n.textContent)) || navGroupOf('hrperformance') === 'hr', rows: document.querySelectorAll('#ptTeam tr[data-pt]').length, view: currentView}; });
    if(r.view !== 'hrperformance' || !r.rail || r.rows < 4) throw new Error(JSON.stringify(r));
    return r.rows + ' people listed';
  });
  await t.step('each person\'s figures are the incentive rules\' own: the incentive equals Incentive Management\'s amount; parameters = the rules\' streams', async () => {
    const r = await t.eval(I=>{
      const m = incMonthKey(), out = [];
      for(const id of [I.rm, currentUser]){
        const p = ptOf(id, m), inc = incMonthAmount(recById(DB.team, id), m);
        const streams = p.kind === 'sales' ? incCalculate(incPreviewSheet(id, m)).streams.length : p.rows.length;
        out.push({kind: p.kind, same: (p.incentive === null && inc.amount === null) || Math.abs((p.incentive || 0) - (inc.amount || 0)) < 0.01, rows: p.rows.length, streams});
      }
      return out;
    }, ids);
    if(r[0].kind !== 'sales' || r[0].rows !== 5 || r.some(x=>!x.same || x.rows !== x.streams)) throw new Error(JSON.stringify(r));
    return r.map(x=>x.kind + ': ' + x.rows + ' parameters, incentive matches').join(' · ');
  });
  await t.step('one person\'s page: parameter table with target, achievement, completion, incentive; overall score card', async () => {
    const r = await t.eval(async I=>{ window._pt.who = I.rm; render(); await new Promise(z=>setTimeout(z, 100));
      const head = [...document.querySelectorAll('#ptRows th')].map(th=>th.textContent.trim());
      return {head, score: /Overall score/.test(document.getElementById('content').textContent)}; }, ids);
    if(JSON.stringify(r.head) !== JSON.stringify(['Parameter', 'Target', 'Achievement', 'Completion', 'EP / points', 'Incentive']) || !r.score) throw new Error(JSON.stringify(r));
    return r.head.join(' · ');
  });
  await t.step('who sees whom: the manager — self, the RM and the RM\'s report, not the outsider; the RM — self and their report; the report — self only', async () => {
    const r = await t.eval(I=>{
      const was = currentUser, wasStaff = window.hrIsStaff, wasAdmin = window.isAdmin;
      const as = id => { currentUser = id; window.isAdmin = ()=>false; window.hrIsStaff = ()=>false; const s = ptPeople().map(p=>p.id); currentUser = was; window.isAdmin = wasAdmin; window.hrIsStaff = wasStaff; return s; };
      return {mgr: as(I.mgr), rm: as(I.rm), sub: as(I.sub)};
    }, ids);
    const same = (a, b) => a.slice().sort().join() === b.slice().sort().join();
    if(!same(r.mgr, [ids.mgr, ids.rm, ids.sub]) || !same(r.rm, [ids.rm, ids.sub]) || !same(r.sub, [ids.sub])) throw new Error(JSON.stringify(r));
    return 'manager 3 · RM 2 · report 1';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
