/* OPERATIONS: PRODUCT / AREA + TAT ON DST, AND THE OPERATIONS INCENTIVE (26-12-2026). Asked: "add a product area
   field in our DST and mention the TAT of every task in the excel; I want to build an incentive model of our
   operation team member like sales — read and build the incentive functionality" — and "not change the sales
   incentive model". Checks the task master read from the two workbooks, the DST form (area → tasks with TAT →
   Due Date in working days), Within TAT / Delayed, the workbook's own worked examples (FINAL sheet: 36,000 EP →
   ₹3,300, 48,000 → ₹10,800, 63,000 → ₹21,450, exactly 1.00X → ₹0 at ₹0.50 a point on a ₹30,000 salary), its row
   messages, Operations as a department method, a month filled from completed DSTs, Rate pending blocking the
   sign-off, and that a sales person's sheet works out exactly as before. Synthetic data (ZZ names). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();

  await t.step('the task master holds the 130 TAT tasks by Product / Area, with the workbook’s points matched on', async () => {
    const r = await t.eval(() => {
      const all = opsAllTasks();
      const f = n => all.find(x => x.task === n) || {};
      return {n: all.filter(x => /^OT/.test(x.id)).length, areas: opsAreas().length,
        lump: f('Lump sum purchase').tat, lumpArea: f('Lump sum purchase').area,
        kyc: [f('Fresh KYC').tat, f('Fresh KYC').points.executive, f('Fresh KYC').unit],
        transmission: f('Transmission of units (deceased holder)').tat, sop: [f('SOP preparation').tat, f('SOP preparation').points.executive],
        senior: f('Quality check of transactions').area, seniorPts: f('Quality check of transactions').points.senior};
    });
    if(r.n !== 130 || r.lump !== 1 || r.lumpArea !== 'Mutual Fund' || r.kyc.join() !== '2,100,Application'
       || r.transmission !== 5 || r.sop.join() !== '5,1030' || r.senior !== 'Senior / Manager Work' || r.seniorPts !== null)
      throw new Error(JSON.stringify(r));
    return r.n + ' TAT tasks in ' + r.areas + ' areas; Fresh KYC: TAT 2, 100 points per Application';
  });

  await t.step('TAT is counted in working days: TAT 1 is the same working day, a weekly off is skipped', async () => {
    const r = await t.eval(async () => {
      const keep = JSON.parse(JSON.stringify(DB.settings || {}));
      // Monday 28-12-2026 … with Sunday off
      const a = [opsTatDue('2026-12-28', 1), opsTatDue('2026-12-28', 2), opsTatDue('2026-12-26', 2)];
      const sundayOff = !isWorkingDay('2027-01-03');
      return {a, sundayOff, sat: isWorkingDay('2026-12-26')};
    });
    if(r.a[0] !== '2026-12-28' || r.a[1] !== '2026-12-29') throw new Error(JSON.stringify(r));
    // Saturday start, TAT 2: Saturday counts if it is a working day; Sunday is never counted when it is off
    const want = r.sat ? '2026-12-28' : '2026-12-29';
    if(r.sundayOff && r.a[2] !== want) throw new Error(JSON.stringify(r));
    return 'Mon +1 → Mon, +2 → Tue; Sat +2 → ' + r.a[2];
  });

  let me;
  await t.step('Create DST: Product / Area above Task Type; choosing it lists that area’s tasks with their TAT and fills the Due Date', async () => {
    me = await t.eval(() => currentUser);
    await t.eval(() => { window._pendingTaskFields = {}; window._pendingSubTasks = []; navigate('dst', 'new'); });
    await t.page.waitForSelector('#f_productArea');
    const order = await t.eval(() => { const a = document.getElementById('f_productArea'), b = document.getElementById('f_taskType');
      return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); });
    if(!order) throw new Error('Product / Area is not above Task Type');
    await t.eval(() => { document.getElementById('f_assignedDate').value = '2026-12-28'; document.getElementById('f_dueDate').value = ''; });
    await t.page.selectOption('#f_productArea', 'Mutual Fund');
    const opts = await t.eval(() => [...document.querySelectorAll('#f_taskType option')].map(o => o.textContent));
    if(!opts.some(o => /SIP registration — TAT 1 working day \(same day\)/.test(o)) || !opts.some(o => /Folio consolidation — TAT 3 working days/.test(o)))
      throw new Error('task options: ' + opts.slice(0, 6).join(' | '));
    await t.page.selectOption('#f_taskType', 'Folio consolidation');
    const r = await t.eval(() => ({due: document.getElementById('f_dueDate').value, note: document.getElementById('opsTatNote').textContent}));
    if(r.due !== '2026-12-30' || !/TAT 3 working days/.test(r.note)) throw new Error(JSON.stringify(r));
    return opts.length - 1 + ' Mutual Fund tasks; Folio consolidation, assigned Mon 28-12 → due ' + r.due;
  });

  let dstId;
  await t.step('saved, the DST keeps its area, task, TAT and TAT due date, and shows them', async () => {
    await t.eval(me => {
      const a = document.getElementById('f_assignTo'); if(a){ a.value = me; }
      const s = document.getElementById('f_overallStatus'); if(s) s.value = 'Not Started';
      const d = document.getElementById('f_description'); if(d) d.value = 'ZZ ops TAT test';
    }, me);
    const before = await t.eval(() => DB.tasks.length);
    await t.eval(() => saveTaskForm('new', false));
    await t.page.waitForFunction(n => DB.tasks.length > n, before, {timeout: 8000}).catch(() => {});
    const r = await t.eval(() => { const x = DB.tasks.filter(t => t.description === 'ZZ ops TAT test').pop() || {};
      return {id: x.id, area: x.productArea, ops: x.opsTaskId, tat: x.tatDays, due: x.tatDueDate, type: x.taskType}; });
    if(!r.id || r.area !== 'Mutual Fund' || r.type !== 'Folio consolidation' || r.tat !== 3 || r.due !== '2026-12-30')
      throw new Error(JSON.stringify(r) + ' dialogs: ' + t.dialogs.slice(-2).join(' | '));
    dstId = r.id;
    await t.page.waitForFunction(() => /Standard TAT/.test(document.body.innerText), null, {timeout: 6000});
    return r.id + ': ' + r.area + ' › ' + r.type + ', TAT ' + r.tat + ', due ' + r.due;
  });

  await t.step('with no area chosen, Task Type is the firm’s own list exactly as before', async () => {
    await t.eval(() => { window._pendingTaskFields = {}; navigate('dst', 'new'); });
    await t.page.waitForSelector('#f_taskType', {state: 'attached'});
    const r = await t.eval(() => ({area: document.getElementById('f_productArea').value,
      opts: ((window._pickRows || {}).f_taskType || []).map(o => o.value).filter(Boolean),
      firm: cfgLabels('dst.taskTypes')}));
    if(r.area !== '' || r.firm.some(x => r.opts.indexOf(x) < 0)) throw new Error(JSON.stringify(r).slice(0, 300));
    return r.opts.length + ' task types, as configured';
  });

  await t.step('completed by the due date reads Within TAT; after it, Delayed', async () => {
    const r = await t.eval(() => ({
      within: opsTatResult({tatDueDate: '2026-12-30', overallStatus: 'Completed', completedAt: '2026-12-30T10:00:00'}),
      late: opsTatResult({tatDueDate: '2026-12-30', overallStatus: 'Completed', completedAt: '2026-12-31T10:00:00'}),
      none: opsTatResult({overallStatus: 'Completed'})}));
    if(r.within !== 'Within TAT' || r.late !== 'Delayed' || r.none !== '') throw new Error(JSON.stringify(r));
    return JSON.stringify(r);
  });

  await t.step('the workbook’s worked examples: ₹30,000 salary, ₹0.50 a point', async () => {
    const r = await t.eval(() => {
      const cfg = Object.assign(opsCfg(), {rate: 0.5});
      const kyc = opsAllTasks().find(x => x.task === 'Fresh KYC').id;   // 100 points per application
      const sheet = qty => ({monthlySalary: 30000, designation: 'Operations Executive',
        opsRows: [{taskId: kyc, role: 'Independent', tat: 'Within TAT', quality: 'Right first time', qty, approval: 'Approved'}]});
      return [300, 360, 480, 630].map(q => { const x = opsCalculate(sheet(q), cfg); return [x.totalEp, x.achievement, x.multiplier, x.total]; });
    });
    const want = [[30000, 1, 1.1, 0], [36000, 1.2, 1.1, 3300], [48000, 1.6, 1.2, 10800], [63000, 2.1, 1.3, 21450]];
    if(JSON.stringify(r.map(x => [x[0], Math.round(x[1] * 100) / 100, x[2], Math.round(x[3] * 100) / 100])) !== JSON.stringify(want)) throw new Error(JSON.stringify(r));
    return '30,000 → ₹0 · 36,000 → ₹3,300 · 48,000 → ₹10,800 · 63,000 → ₹21,450';
  });

  await t.step('weights and row messages: Joint-Leader × Delayed × Rework; every row earns (approval automatic, 31-12-2026); Duplicate; Points pending; Rate pending', async () => {
    const r = await t.eval(() => {
      const kyc = opsAllTasks().find(x => x.task === 'Fresh KYC').id;
      const row = (o) => Object.assign({taskId: kyc, role: 'Joint - Leader Role', tat: 'Delayed', quality: 'Rework done', qty: 10, approval: 'Approved'}, o);
      const x = opsCalculate({monthlySalary: 30000, designation: 'Operations Executive', opsRows: [
        row({}), row({}), row({approval: 'Pending', role: 'Independent'}), row({taskId: '', qty: 1})]}, Object.assign(opsCfg(), {rate: null}));
      const mgr = opsCalculate({monthlySalary: 30000, designation: 'Operations Manager', opsRows: [row({role: 'Independent'})]}, opsCfg());
      return {ep: x.rows[0].ep, comp: x.rows[0].composite, whys: x.rows.map(r => r.why), pending: x.ratePending, total: x.total, mgr: mgr.rows[0].why, tier: mgr.tier};
    });
    if(r.ep !== 187.5 || r.comp !== 0.1875 || r.whys[0] !== '' || !/^Duplicate/.test(r.whys[1]) || r.whys[2] !== ''
       || r.whys[3] !== 'Complete the row' || !r.pending || r.total !== null || r.mgr !== 'Points pending' || r.tier !== 'manager')
      throw new Error(JSON.stringify(r));
    return '10 × 100 × 0.75 × 0.5 × 0.5 = 187.5; ' + r.whys.slice(1).join(', ') + '; manager: Points pending; Rate pending';
  });

  let ids;
  await t.step('a department set to Operations puts its people on the Operations method; Sales and Non-sales departments are as they were', async () => {
    ids = await t.eval(async () => {
      const mkD = name => { const id = deptAutoId(name); if(!deptById(id)) DB.config.departments = deptAll().concat([{id, name, active: true, createdAt: new Date().toISOString()}]); return id; };
      const ops = mkD('ZZ Operations Desk'), sales = mkD('ZZ Sales Floor');
      await save('config');
      await incSetDeptModel(ops, 'operations'); await incSetDeptModel(sales, 'sales');
      const mk = (name, dept, desig) => ({id: uid('USR'), name, email: name.replace(/\W+/g, '.').toLowerCase() + '@example.com', role: defaultRole(), status: 'Active',
        branch: 'Head Office', designation: desig, departments: [dept], documents: [], notes: [], perms: {}, adminFlags: {}, createdAt: new Date().toISOString()});
      const o = mk('ZZ Ops Person', ops, 'Operations Executive'), s = mk('ZZ Sales Person', sales, 'RE');
      DB.team = DB.team.filter(x => !/^ZZ (Ops|Sales) Person/.test(x.name || '')).concat([o, s]);
      await save('team');
      await setMemberMonthlySalary(o.id, 30000);
      return {ops, sales, o: o.id, s: s.id};
    });
    const r = await t.eval(ids => ({o: incCategoryOf(ids.o), s: incCategoryOf(ids.s), label: incCategoryLabel(incCategoryOf(ids.o)),
      pick: (() => { const b = document.createElement('div'); b.innerHTML = renderSettingsIncentiveGrid(); const x = b.querySelector('#incDeptModels select[data-dept="' + ids.ops + '"]'); return x && x.value; })()}), ids);
    if(r.o !== 'operations' || r.s !== 'sales' || r.label !== 'Operations' || r.pick !== 'operations') throw new Error(JSON.stringify(r));
    return 'ZZ Operations Desk → Operations; ZZ Sales Floor → Sales';
  });

  await t.step('like Sales: a department named Operations with no method chosen is on Operations; choosing it in Users & Access moves the person', async () => {
    const r = await t.eval(async ids => {
      const id = deptAutoId('ZZ Operations Team');
      if(!deptById(id)) DB.config.departments = deptAll().concat([{id, name: 'ZZ Operations Team', active: true, createdAt: new Date().toISOString()}]);
      const m = Object.assign({}, incentiveConfig().departmentModels || {}); delete m[id];
      DB.config.incentive = Object.assign({}, DB.config.incentive, {departmentModels: m}); await save('config');
      const p = DB.team.find(x => x.id === ids.s);
      const was = incCategoryOf(p);
      p.departments = [id]; const now = incCategoryOf(p), why = incCategoryWhy(p);
      p.departments = [ids.sales]; await save('team');
      const sales = incDeptModel(ids.sales);
      return {dept: incDeptModel(id), was, now, why, sales};
    }, ids);
    if(r.dept !== 'operations' || r.was !== 'sales' || r.now !== 'operations' || !/ZZ Operations Team/.test(r.why) || r.sales !== 'sales') throw new Error(JSON.stringify(r));
    return 'Sales → Operations when moved to ZZ Operations Team (' + r.why + ')';
  });

  await t.step('opening the month fills rows from the person’s completed operations DSTs, Within TAT and Delayed apart', async () => {
    const month = '2026-12';
    const r = await t.eval(async ({ids, month}) => {
      const kyc = opsAllTasks().find(x => x.task === 'Fresh KYC');
      const mk = (done, due) => ({id: uid('DST'), taskType: kyc.task, productArea: kyc.area, opsTaskId: kyc.id, tatDays: 2, tatDueDate: due,
        assignTo: ids.o, assignedDate: '2026-12-01', dueDate: due, overallStatus: 'Completed', completedAt: done, description: 'ZZ ops row', createdAt: new Date().toISOString()});
      DB.tasks.push(mk('2026-12-02T10:00:00', '2026-12-02'), mk('2026-12-02T11:00:00', '2026-12-02'), mk('2026-12-05T10:00:00', '2026-12-02'));
      await save('tasks');
      (DB.hrIncentives || []).filter(x => x.userId === ids.o && x.month === month).forEach(x => { x.deletedAt = new Date().toISOString(); });
      DB.hrIncentives = (DB.hrIncentives || []).filter(x => !(x.userId === ids.o && x.month === month));
      navigate('hrincentive');
      await incOpenSheet(ids.o, month);
      const sh = incSheetFor(ids.o, month);
      return {kind: sh.kind, rows: sh.opsRows.map(x => x.tat + ':' + x.qty), salary: Math.round(opsMonthlySalary(sh))};
    }, {ids, month});
    if(r.kind !== 'operations' || r.rows.sort().join() !== 'Delayed:1,Within TAT:2' || r.salary !== 30000) throw new Error(JSON.stringify(r));
    await t.page.waitForSelector('#opsResult');
    return 'rows ' + r.rows.join(', ') + '; target ₹' + r.salary;
  });

  await t.step('the reviewer approves the rows; finalising is refused while the rate is pending, then signed off at ₹0.50', async () => {
    const r = await t.eval(async ids => {
      const sh = incSheetFor(ids.o, '2026-12');
      sh.opsRows.forEach(x => { x.approval = 'Approved'; });
      sh.opsRows.push({taskId: opsAllTasks().find(x => x.task === 'Monthly Operations MIS').id, role: 'Independent', tat: 'Within TAT', quality: 'Right first time', qty: 50, approval: 'Approved'});
      await save('hrIncentives');
      DB.config.opsIncentive = Object.assign({}, DB.config.opsIncentive, {rate: null}); await save('config');
      await incFinalise(sh.id);
      const stillDraft = sh.status;
      await opsCfgSet('rate', 0.5);
      await incFinalise(sh.id);
      return {stillDraft, status: sh.status, total: sh.finalTotal, ep: sh.snapshot.totalEp, amount: incMonthAmount(DB.team.find(x => x.id === ids.o), '2026-12').amount};
    }, ids);
    // 2×100 + 1×100×0.5 + 50×685 = 34,500 EP → 1.15X, excess 4,500 × 0.5 × 1.1 = 2,475
    if(r.stillDraft !== 'Draft' || r.status !== 'Finalised' || r.ep !== 34500 || Math.round(r.total) !== 2475 || Math.round(r.amount) !== 2475)
      throw new Error(JSON.stringify(r) + ' ' + t.dialogs.slice(-3).join(' | '));
    if(!t.dialogs.some(d => /Rate pending/.test(d))) throw new Error('no Rate pending message');
    return '34,500 EP, 1.15X → ₹' + Math.round(r.total) + ', finalised';
  });

  await t.step('the sales model is untouched: a sales person’s sheet is worked out by the sales grid, as before', async () => {
    const r = await t.eval(ids => {
      const sh = incBlankSheet(ids.s, '2026-12');
      const a = incResultOf(sh), b = incCalculate(incLiveSheet(sh));   // (31-12-2026) a Draft is read live from the records
      return {kind: sh.kind, same: JSON.stringify(a) === JSON.stringify(b), ep: incIsEp(a), model: a.model};
    }, ids);
    if(r.kind !== 'sales' || !r.same || !r.ep || r.model === 'operations') throw new Error(JSON.stringify(r));
    return 'sales sheet → incCalculate, unchanged';
  });

  await t.step('Setup › HR › Operations Incentive shows the rate, weightages and every task with its TAT and points', async () => {
    const r = await t.eval(() => { const b = document.createElement('div'); b.innerHTML = opsSetupHtml();
      return {rows: b.querySelectorAll('#opsTaskTable tbody tr').length, text: b.innerText || b.textContent}; });
    if(r.rows < 164 || !/Conversion rate/.test(r.text) || !/Work Role/.test(r.text)) throw new Error(JSON.stringify({rows: r.rows}));
    return r.rows + ' tasks listed';
  });

  await t.step('tidy up the synthetic records', async () => {
    await t.eval(async ids => {
      DB.tasks = DB.tasks.filter(x => !/^ZZ ops/.test(x.description || '')); await save('tasks');
      DB.hrIncentives = (DB.hrIncentives || []).filter(x => x.userId !== ids.o && x.userId !== ids.s); await save('hrIncentives');
    }, ids);
    return 'done';
  });
});
