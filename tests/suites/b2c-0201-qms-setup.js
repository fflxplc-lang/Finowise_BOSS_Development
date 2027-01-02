/* 02-01-2027 — Setup › Tasks & Meetings › Query Approval & Assignment: choose who approves a raised query (one
   person, or one per query category) and which team member it is assigned to (one person, or one per
   category; pre-selected for the approver, or assigned by itself on approval). Synthetic ZZ data. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  let I;
  await t.step('people: ZZ QS Raiser (reports to ZZ QS Boss), approvers ZZ QS Txn and ZZ QS Gen, resolvers ZZ QS Ops and ZZ QS Desk', async () => {
    I = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE) || 'Executive';
      const mk = (name, extra)=>Object.assign({id: uid('USR'), name, email: name.toLowerCase().replace(/\W/g, '') + '@zzqs.test', role, status: 'Active',
        adminFlags: {}, createdAt: now, documents: [], notes: [], branch: 'Varanasi', scope: 'own', perms: {Queries: {view: 1, edit: 1, create: 1}}}, extra);
      const boss = mk('ZZ QS Boss'), raiser = mk('ZZ QS Raiser', {parentUserId: boss.id, managerIds: [boss.id]});
      const txn = mk('ZZ QS Txn'), gen = mk('ZZ QS Gen'), ops = mk('ZZ QS Ops'), desk = mk('ZZ QS Desk');
      DB.team.push(boss, raiser, txn, gen, ops, desk); await save('team');
      const cats = queryCategories();
      return {boss: boss.id, raiser: raiser.id, txn: txn.id, gen: gen.id, ops: ops.id, desk: desk.id, cats};
    });
    if(I.cats.length < 2) throw new Error('need two query categories: ' + I.cats.join());
    return 'categories: ' + I.cats.join(', ');
  });
  await t.step('the Setup tab is listed and saves: approver per category (else ZZ QS Gen), resolver per category (else ZZ QS Desk), auto-assign', async () => {
    const r = await t.eval(async I=>{
      navigate('settings', 'qmsapproval'); await new Promise(z=>setTimeout(z, 150));
      const box = document.getElementById('qfSetup'); if(!box) return {missing: true, html: document.getElementById('content') ? '' : ''};
      const set = (id, v)=>{ const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change', {bubbles: true})); };
      set('qfS_approverMode', 'category'); set('qfS_approverId', I.gen);
      document.querySelector('[data-qf-ap="' + I.cats[0] + '"]').value = I.txn;
      set('qfS_assignMode', 'category'); set('qfS_assigneeId', I.desk);
      document.querySelector('[data-qf-as="' + I.cats[0] + '"]').value = I.ops;
      const visible = ['qfS_apCatWrap', 'qfS_asCatWrap', 'qfS_autoWrap'].map(id=>document.getElementById(id).style.display !== 'none');
      document.getElementById('qfS_autoAssign').checked = true;
      await qfSaveSettings();
      const c = DB.config.qmsFlow;
      const audit = (DB.auditLog || []).some(a=>a.action === 'QMS Automation Changed');
      return {visible, c, audit, saved: (document.getElementById('qfSaved') || {}).textContent, crumb: document.body.textContent.indexOf('Query Approval & Assignment') >= 0};
    }, I);
    if(r.missing) throw new Error('the Setup tab did not render');
    if(r.visible.join() !== 'true,true,true' || r.c.approverMode !== 'category' || r.c.approverByCategory[I.cats[0]] !== I.txn || r.c.approverId !== I.gen
      || r.c.assignMode !== 'category' || r.c.assigneeByCategory[I.cats[0]] !== I.ops || r.c.assigneeId !== I.desk || !r.c.autoAssign || !r.audit || r.saved !== 'Saved.')
      throw new Error(JSON.stringify(r));
    if(SHOT) { await t.page.addStyleTag({content: '.hr-nudge-card{display:none!important}'}); await t.page.screenshot({path: SHOT + '/qms-setup.png'}); }
    return 'saved and audited';
  });
  const raise = (cat, subject) => t.eval(async ({I, cat, subject})=>{
    const me = currentUser; currentUser = I.raiser;
    try {
      openQueryForm(); await new Promise(z=>setTimeout(z, 80));
      const c = document.getElementById('f_qCategory'); c.value = cat; c.dispatchEvent(new Event('change', {bubbles: true}));
      const shown = document.getElementById('qfApproverName').textContent;
      document.getElementById('f_qSubject').value = subject; document.getElementById('f_qDescription').value = 'ZZ QS test';
      await saveQuery('');
      const q = DB.queries.find(x=>x.subject === subject);
      return {shown, id: q.id, ap: q.approval.approverIds};
    } finally { currentUser = me; }
  }, {I, cat, subject});
  let q1, q2;
  await t.step('raising in the first category goes to its approver; another category to the one for the rest', async () => {
    q1 = await raise(I.cats[0], 'ZZ QS first'); q2 = await raise(I.cats[1], 'ZZ QS second');
    if(!/ZZ QS Txn/.test(q1.shown) || q1.ap.join() !== I.txn) throw new Error('first: ' + JSON.stringify(q1));
    if(!/ZZ QS Gen/.test(q2.shown) || q2.ap.join() !== I.gen) throw new Error('second: ' + JSON.stringify(q2));
    return I.cats[0] + ' → ZZ QS Txn · ' + I.cats[1] + ' → ZZ QS Gen (shown in the form as the category changes)';
  });
  await t.step('approved with auto-assign: each goes to its category’s team member by itself, who is told', async () => {
    const r = await t.eval(async ({I, q1, q2})=>{
      const me = currentUser;
      try {
        currentUser = I.txn; await qfApprove(q1.id, '');
        currentUser = I.gen; await qfApprove(q2.id, '');
      } finally { currentUser = me; }
      const a = DB.queries.find(x=>x.id === q1.id), b = DB.queries.find(x=>x.id === q2.id);
      const notes = JSON.parse((await (await fetch('/api/storage/notifications', {headers: apiHeaders()})).json()).value || '[]');
      return {a: a.assignTo, b: b.assignTo, told: [I.ops, I.desk].map(id=>notes.some(n=>n.userId === id && /assigned to you/.test(n.title)))};
    }, {I, q1, q2});
    if(r.a !== I.ops || r.b !== I.desk || r.told.join() !== 'true,true') throw new Error(JSON.stringify(r));
    return 'first → ZZ QS Ops, second → ZZ QS Desk, both notified';
  });
  await t.step('auto-assign off: the team member is pre-selected for the approver, who can still choose another', async () => {
    const r = await t.eval(async I=>{
      DB.config.qmsFlow = Object.assign({}, DB.config.qmsFlow, {autoAssign: false}); await save('config');
      return I;
    }, I);
    const q3 = await raise(I.cats[0], 'ZZ QS third');
    const x = await t.eval(async ({I, q3})=>{
      const me = currentUser; currentUser = I.txn;
      try {
        window._qfFilter = ''; navigate('queries'); await new Promise(z=>setTimeout(z, 120));
        const pre = (document.getElementById('qfA_' + q3.id) || {}).value;
        await qfApprove(q3.id, '');
        const after = DB.queries.find(x=>x.id === q3.id).assignTo || '';
        navigate('queries'); await new Promise(z=>setTimeout(z, 120));
        const pre2 = (document.getElementById('qfB_' + q3.id) || {}).value;
        await qfAssign(q3.id, I.desk, true);
        return {pre, after, pre2, final: DB.queries.find(x=>x.id === q3.id).assignTo};
      } finally { currentUser = me; }
    }, {I, q3});
    if(x.pre !== I.ops || x.after !== '' || x.pre2 !== I.ops || x.final !== I.desk) throw new Error(JSON.stringify(x));
    return 'pre-selected ZZ QS Ops, not assigned by itself, approver chose ZZ QS Desk';
  });
  await t.step('“The raiser’s reporting manager” still works as before', async () => {
    await t.eval(async ()=>{ DB.config.qmsFlow = Object.assign({}, DB.config.qmsFlow, {approverMode: 'manager', assignMode: 'approver'}); await save('config'); });
    const q4 = await raise(I.cats[1], 'ZZ QS fourth');
    if(q4.ap.join() !== I.boss) throw new Error(JSON.stringify(q4));
    return 'ZZ QS Boss approves';
  });
});
