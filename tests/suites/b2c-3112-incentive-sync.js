/* 31-12-2026 — "the review is completed but in the respective sales RM incentive dashboard it is not shown — check the
   workflow and make the connection sync"; "remove the approval column, it is approved automatically, and check the
   operations incentive dashboard — it does not show the different aspects like the sales one". Synthetic ZZ data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const M = '2026-12';
  const SH = process.env.IS_SHOTS || '';
  const shot = async (name, sel) => { if(!SH) return; await new Promise(z=>setTimeout(z, 400));
    if(sel){ await t.page.evaluate(q=>{ const e = document.querySelector(q); if(e) e.scrollIntoView({block: 'start'}); window.scrollBy(0, -90); document.querySelectorAll('.app-main, main, #content').forEach(x=>{ if(x.scrollTop) x.scrollTop -= 90; }); }, sel); await new Promise(z=>setTimeout(z, 300)); }
    await t.page.screenshot({path: SH + name + '.png'}); };
  let I;
  await t.step('HR opens Dec-2026 for a sales RM before any review is done: Review Meetings 0', async () => {
    I = await t.eval(async (M)=>{
      const now = new Date().toISOString();
      const mk = (name, cat) => ({id: uid('USR'), name, email: name.split(' ')[1].toLowerCase() + '.zzis@example.com', role: defaultRole(), status: 'Active',
        branch: 'Varanasi', incentiveCtc: 360000, incentiveCategory: cat, designation: 'Senior Executive', documents: [], notes: [], perms: {}, adminFlags: {}, createdAt: now});
      const rm = mk('ZZ Shubhra Sales', 'sales'), ops = mk('ZZ Omkar Ops', 'operations');
      DB.team.push(rm, ops); await save('team');
      await setMemberMonthlySalary(ops.id, 30000);
      const c = {id: uid('CMS'), cmsName: 'ZZ Kishan Patwari', rmName: rm.id, branch: 'Varanasi', createdAt: now};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      DB.hrIncentives = (DB.hrIncentives || []).filter(x=>x.userId !== rm.id && x.userId !== ops.id);
      await incOpenSheet(rm.id, M);
      const sh = incSheetFor(rm.id, M);
      const meet = (ptOf(rm.id, M).rows.find(r=>/Review Meetings/.test(r.label)) || {}).achievement;
      return {rm: rm.id, ops: ops.id, client: c.id, sheet: sh.id, meet};
    }, M);
    if(I.meet !== 0) throw new Error('expected 0 at the start: ' + I.meet);
    return 'sheet opened (Draft) · Review Meetings 0';
  });
  await t.step('the review goes the real way: BOSS schedules it (no Assign To), it is held 09-12 and closed; the ARC brings the client back, the cycle moves to RMS History; the next one is held 30-12', async () => {
    const r = await t.eval(async (I)=>{
      const got = await scheduleReviewOnce(I.client, 'Portfolio Review', '2026-12-09');
      const rv = got.review;
      const noOwner = !rv.assignTo && !rv.createdBy;
      rv.closedAt = '2026-12-09T12:00:00.000Z'; rv.reviewDoneDate = '2026-12-09'; await save('reviews');
      await rmsRestartCycle(rv, {reason: 'ZZ back from the ARC'});
      rv.meetingDate = '2026-12-30'; rv.closedAt = '2026-12-30T12:00:00.000Z'; await save('reviews');
      const stored = incSheetFor(I.rm, '2026-12');
      return {noOwner, cycles: (rv.rmsCycles || []).length, cycleDate: (rv.rmsCycles || [])[0] && rv.rmsCycles[0].meetingDate,
        storedBefore: (stored.meetingRows || []).reduce((n, x)=>n + (Number(x.n) || 0), 0)};
    }, I);
    if(!r.noOwner) throw new Error('expected BOSS to make the review without an owner');
    if(r.cycles !== 1 || r.cycleDate !== '2026-12-09') throw new Error('cycle: ' + JSON.stringify(r));
    return 'review made with no Assign To · cycle 1 (09-12) in RMS History · cycle 2 on 30-12 · saved sheet still says ' + r.storedBefore;
  });
  await t.step('the RM’s Performance Tracker, Dashboard figure and incentive screen all show both meetings — no button pressed', async () => {
    const r = await t.eval(async (I)=>{
      const pt = (ptOf(I.rm, '2026-12').rows.find(x=>/Review Meetings/.test(x.label)) || {}).achievement;
      const res = incResultOf(incSheetFor(I.rm, '2026-12'));
      const stream = (res.streams || []).find(s=>/Review Meetings/.test(s.label)) || {};
      window._incWho = I.rm; window._incMonth = '2026-12'; navigate('hrincentive');
      await new Promise(z=>setTimeout(z, 900));
      const txt = document.getElementById('content').innerText;
      const sh = incSheetFor(I.rm, '2026-12');
      const saved = JSON.parse((await (await fetch('/api/storage/hrIncentives', {headers: apiHeaders()})).json()).value || '[]').find(x=>x.id === sh.id) || {};
      const n = rows => (rows || []).reduce((s, x)=>s + (Number(x.n) || 0), 0);
      return {pt, stream: stream.business, screen: /Review Meetings[\s\S]{0,40}Count\s*2/.test(txt), local: n(sh.meetingRows), saved: n(saved.meetingRows), status: sh.status};
    }, I);
    if(r.pt !== 2 || r.stream !== 2) throw new Error('live count: ' + JSON.stringify(r));
    if(!r.screen) throw new Error('the incentive screen does not show Count 2');
    if(r.local !== 2 || r.saved !== 2 || r.status !== 'Draft') throw new Error('the saved Draft was not brought up to date: ' + JSON.stringify(r));
    await shot('i1-sales-incentive', '.inc-result-band');
    if(SH){ await t.eval((I)=>{ window._pt = {who: I.rm, month: '2026-12'}; navigate('hrperformance'); }, I); await shot('i2-performance-tracker'); }
    return 'Performance Tracker 2 · incentive stream 2 · screen "Count 2" · saved Draft updated to 2 (still Draft)';
  });
  await t.step('a Finalised month is never restated; a line added by hand survives the sync', async () => {
    const r = await t.eval(async (I)=>{
      const sh = incSheetFor(I.rm, '2026-12');
      sh.meetingRows.push({label: 'ZZ hand count', n: 1}); sh.updatedAt = new Date().toISOString(); await save('hrIncentives');
      incSyncDraft(sh);
      const kept = sh.meetingRows.some(x=>x.label === 'ZZ hand count');
      const frozen = JSON.parse(JSON.stringify(Object.assign({}, sh, {status: 'Finalised', snapshot: {model: 'ep', total: 123, streams: []}})));
      const live = incLiveSheet(frozen);
      return {kept, same: live === frozen, res: incResultOf(frozen).total};
    }, I);
    if(!r.kept || !r.same || r.res !== 123) throw new Error(JSON.stringify(r));
    return 'hand line kept · a Finalised month reads its snapshot (₹123), untouched';
  });
  await t.step('Operations: no Approval column; every row earns; the screen shows the payout split and By Product / Area and How the work was done', async () => {
    const r = await t.eval(async (I)=>{
      const kyc = opsAllTasks().find(x=>x.task === 'Fresh KYC');
      const mis = opsAllTasks().find(x=>x.task === 'Monthly Operations MIS');
      const mk = (task, done, due) => ({id: uid('DST'), taskType: task.task, productArea: task.area, opsTaskId: task.id, tatDays: 2, tatDueDate: due,
        assignTo: I.ops, assignedDate: '2026-12-01', dueDate: due, overallStatus: 'Completed', completedAt: done, description: 'ZZ ops', createdAt: new Date().toISOString()});
      DB.tasks.push(mk(kyc, '2026-12-02T10:00:00', '2026-12-02'), mk(kyc, '2026-12-05T10:00:00', '2026-12-02'), mk(mis, '2026-12-10T10:00:00', '2026-12-12'));
      await save('tasks');
      await incOpenSheet(I.ops, '2026-12');
      window._incWho = I.ops; window._incMonth = '2026-12'; navigate('hrincentive');
      await new Promise(z=>setTimeout(z, 600));
      const head = Array.from(document.querySelectorAll('.ops-rows thead th')).map(x=>x.innerText.trim());
      const res = incResultOf(incSheetFor(I.ops, '2026-12'));
      const before = res.totalEp;
      /* one more DST completed after the month was opened: it shows without pressing Fill from DST */
      DB.tasks.push(mk(kyc, '2026-12-20T10:00:00', '2026-12-22')); await save('tasks');
      render(); await new Promise(z=>setTimeout(z, 600));
      const after = incResultOf(incSheetFor(I.ops, '2026-12')).totalEp;
      const c = document.getElementById('content');
      return {head, before, after, whys: res.rows.map(x=>x.why), areas: (c.querySelector('#opsAreas') || {}).innerText || '',
        how: (c.querySelector('#opsHow') || {}).innerText || '', split: /MONTHLY|Monthly/.test((c.querySelector('.inc-hero-figs') || {}).innerText || '')};
    }, I);
    if(r.head.some(h=>/approval/i.test(h))) throw new Error('Approval column still there: ' + r.head);
    if(r.whys.some(Boolean) || !(r.before > 0)) throw new Error('rows do not earn: ' + JSON.stringify(r));
    if(!(r.after > r.before)) throw new Error('a DST completed later did not reach the month: ' + r.before + ' → ' + r.after);
    if(!/KYC|Account/i.test(r.areas) || !/Within TAT/.test(r.how) || !/Right first time/.test(r.how) || !/Independent/.test(r.how) || !r.split)
      throw new Error('aspects: ' + JSON.stringify(r).slice(0, 600));
    await shot('i3-ops-result', '.inc-hero');
    await shot('i4-ops-aspects', '#opsAreas');
    await shot('i5-ops-tasklist', '.ops-rows');
    return 'no Approval column · every row earns (' + r.before + ' EP → ' + r.after + ' EP after a later DST) · area cards and TAT / Quality / Work Role cards · Monthly / Quarterly / Annual split';
  });
});
