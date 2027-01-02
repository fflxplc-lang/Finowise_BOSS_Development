/* b2c_Changes (31-12-2026) §5: the Compliance Center — its own module. Synthetic data (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let ids;
  await t.step('the module is in the rail and in the permission grid as Compliance', async () => {
    const r = await t.eval(async ()=>{ navigate('compliance'); await new Promise(z=>setTimeout(z, 150));
      return {view: currentView, rail: railNavGroups().some(g=>g.id === 'compliance'), perm: MODULES.indexOf('Compliance') >= 0,
        tabs: [...document.querySelectorAll('#ccTabs [data-cc-tab]')].map(b=>b.textContent.trim()), cats: ccCategories().length}; });
    if(r.view !== 'compliance' || !r.rail || !r.perm || r.tabs.length !== 4 || r.cats < 5) throw new Error(JSON.stringify(r));
    return r.tabs.join(' · ') + ' · ' + r.cats + ' categories to start with';
  });
  await t.step('a new category with its own workflow; a task raised in it takes the workflow', async () => {
    ids = await t.eval(async ()=>{
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE), now = new Date().toISOString();
      const mk = name => ({id: uid('USR'), name, email: name.replace(/\W/g, '').toLowerCase() + '@finowise.test', role, status: 'Active', branch: (DB.config.branches || [])[0], perms: {}, adminFlags: {}, createdAt: now, documents: [], notes: []});
      const doer = mk('ZZ Comp Doer'), stranger = mk('ZZ Comp Stranger');
      DB.team.push(doer, stranger); await save('team');
      const cat = await ccSaveCat('', {name: 'ZZ GST return', description: 'monthly', recurrence: 'Monthly', remindDays: 5, requireEvidence: true, requireReview: true, checklist: ['Reconcile', 'File']});
      navigate('compliance'); ccEdit(''); document.getElementById('cc_cat').value = cat.id; ccCatPicked(cat.id);
      const form = {list: document.getElementById('cc_list').value, rec: document.getElementById('cc_rec').value, ev: document.getElementById('cc_ev').checked, rv: document.getElementById('cc_rv').checked};
      closeModal();
      const due = addInterval(new Date().toISOString().slice(0, 10), 3, 'Days');
      const task = await ccSaveTask('', {title: 'ZZ GST return Dec', cat: cat.id, due, to: doer.id, rev: '', rec: form.rec, rem: 5, ev: form.ev, rv: form.rv, desc: '', list: form.list});
      return {doer: doer.id, stranger: stranger.id, cat: cat.id, task: task.id, form, status: ccStatus(task), notified: DB.notifications.some(n=>n.userId === doer.id && /assigned/.test(n.title))};
    });
    if(ids.form.list !== 'Reconcile\nFile' || ids.form.rec !== 'Monthly' || !ids.form.ev || !ids.form.rv || ids.status !== 'Due Soon' || !ids.notified) throw new Error(JSON.stringify(ids));
    return 'workflow carried over; status Due Soon; the assignee was notified';
  });
  await t.step('it cannot be completed with the checklist open or no evidence; then it goes for review, and approval completes it', async () => {
    const r = await t.eval(async I=>{
      const was = currentUser; currentUser = I.doer; const say = []; const a = window.alert; window.alert = m=>say.push(m);
      await ccComplete(I.task);
      const t = ccTask(I.task);
      for(const c of t.checklist) await ccTick(I.task, c.id, true);
      await ccComplete(I.task);
      const f = new File(['ZZ ack'], 'zz-ack.txt', {type: 'text/plain'});
      await ccAttach(I.task, [f]);
      await ccComplete(I.task);
      const submitted = ccStatus(t);
      currentUser = was; window.alert = a;
      await ccReview(I.task, true);
      const next = DB.complianceTasks.find(x=>x.previousId === I.task);
      const file = await sget(ccFileKey(t.evidence[0].id), null);
      closeModal();
      return {say, submitted, final: ccStatus(t), by: t.completedBy, next: next && {due: next.dueDate, done: next.checklist.some(c=>c.done), ev: next.evidence.length},
        want: addInterval(t.dueDate, 1, 'Months'), file: !!(file && file.dataUrl), hist: t.history.map(h=>h.action)};
    }, ids);
    if(r.say.length !== 2 || !/checklist/.test(r.say[0]) || !/evidence/.test(r.say[1]) || r.submitted !== 'Awaiting Review' || r.final !== 'Completed' || r.by !== ids.doer
      || !r.next || r.next.due !== r.want || r.next.done || r.next.ev || !r.file) throw new Error(JSON.stringify(r));
    return 'refused twice (' + r.say.map(s=>s.slice(0, 30)).join(' / ') + '); reviewed; next due ' + r.next.due + '; history: ' + r.hist.join(', ');
  });
  await t.step('overdue: status, a once-only reminder to assignee and raiser; the dashboard counts it', async () => {
    const r = await t.eval(async I=>{
      const past = addInterval(new Date().toISOString().slice(0, 10), -2, 'Days');
      const task = await ccSaveTask('', {title: 'ZZ Late filing', cat: I.cat, due: past, to: I.doer, rev: '', rec: 'None', rem: 0, ev: false, rv: false, desc: '', list: ''});
      const before = DB.notifications.length;
      await ccDailyReminders(); const once = DB.notifications.length - before;
      await ccDailyReminders(); const twice = DB.notifications.length - before;
      window._cc.tab = 'dashboard'; navigate('compliance'); await new Promise(z=>setTimeout(z, 100));
      const card = [...document.querySelectorAll('.mkpi')].find(k=>/Overdue/.test(k.textContent));
      return {st: ccStatus(task), once, twice, overdue: card && card.querySelector('.mkpi-num').textContent.trim()};
    }, ids);
    if(r.st !== 'Overdue' || r.once < 2 || r.twice !== r.once || !(Number(r.overdue) >= 1)) throw new Error(JSON.stringify(r));
    return 'Overdue; ' + r.once + ' notices once, none the second time; dashboard overdue ' + r.overdue;
  });
  await t.step('who sees what: the assignee sees theirs without any permission; a stranger without Compliance › View sees nothing and no rail item', async () => {
    const r = await t.eval(I=>{
      const was = currentUser, wasAdmin = window.isAdmin; window.isAdmin = u=>u ? wasAdmin(u) : false;
      currentUser = I.doer; const doer = {n: ccVisible().length, open: ccOpen(), mayCreate: ccCan('create')};
      currentUser = I.stranger; const stranger = {n: ccVisible().length, open: ccOpen(), rail: railNavGroups().some(g=>g.id === 'compliance')};
      currentUser = was; window.isAdmin = wasAdmin;
      return {doer, stranger};
    }, ids);
    if(r.doer.n < 3 || !r.doer.open || r.doer.mayCreate || r.stranger.n || r.stranger.open || r.stranger.rail) throw new Error(JSON.stringify(r));
    return 'assignee ' + r.doer.n + ' tasks (cannot raise); stranger 0, no rail item';
  });
  await t.step('the server keeps the tasks and narrows them by its record rule', async () => {
    const r = await t.eval(async I=>{
      const res = await fetch('/api/storage-batch', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify({keys: ['complianceTasks', 'complianceCategories'], have: {}})});
      const j = await res.json(); const v = k => { const x = (j.values || j)[k]; return typeof x === 'string' ? JSON.parse(x) : (x && x.value !== undefined ? (typeof x.value === 'string' ? JSON.parse(x.value) : x.value) : x); };
      return {tasks: (v('complianceTasks') || []).filter(t=>/^ZZ /.test(t.title)).length, cat: (v('complianceCategories') || []).some(c=>c.name === 'ZZ GST return')};
    }, ids);
    if(r.tasks < 3 || !r.cat) throw new Error(JSON.stringify(r));
    return r.tasks + ' tasks and the new category on the server';
  });
  await t.step('the register downloads with a history sheet', async () => {
    const r = await t.eval(()=>{ Object.assign(window._cc, {status: '', cat: '', who: '', q: 'ZZ'}); const x = ccReportRows(); return {rows: x.body.length, head: x.head.length, hist: x.hist.length}; });
    if(r.rows < 3 || r.hist < 5) throw new Error(JSON.stringify(r));
    return r.rows + ' rows, ' + (r.hist - 1) + ' history lines';
  });
  await t.step('a deleted task is kept, out of the lists', async () => {
    const r = await t.eval(async I=>{ window.confirm = ()=>true; await ccDelete(I.task); const t = ccTask(I.task); return {kept: !!t, at: !!t.deletedAt, listed: ccVisible().some(x=>x.id === I.task)}; }, ids);
    if(!r.kept || !r.at || r.listed) throw new Error(JSON.stringify(r));
    return 'kept, marked deleted, not listed';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
