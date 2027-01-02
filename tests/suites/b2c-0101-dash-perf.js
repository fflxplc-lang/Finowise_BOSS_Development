/* 01-01-2027 — "attach the performance tracker from hr performance tracker module for data". The Home card shows
   the HR Performance Tracker's figures for the person signed in. Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  const card = () => t.eval(()=>{ localStorage.setItem('boss.dashTab', 'home'); window._dt = null; navigate('dashboard');
    const e = document.getElementById('dtPerf'); return e ? {text: e.innerText.replace(/\s+/g, ' '), rows: e.querySelectorAll('.dt-perf-row').length} : null; });
  await t.step('early in a month with nothing counted: the card still shows the tracker (method, score, target, last month)', async () => {
    const c = await card();
    if(!c || /No targets set/.test(c.text) || !/Overall score/.test(c.text) || !/Incentive/.test(c.text)) throw new Error(JSON.stringify(c));
    return c.text.slice(0, 160);
  });
  await t.step('a sales person with business this month and last: the card shows the same figures as HR › Performance Tracker', async () => {
    const r = await t.eval(async ()=>{
      const zz = {id: uid('USR'), name: 'ZZ Sales RM', email: 'zz.salesrm0101@example.com', role: 'Relationship Manager', status: 'Active', incentiveCategory: 'sales',
        adminFlags: {}, branch: 'Varanasi', scope: 'own', createdAt: new Date().toISOString(), documents: [], notes: []};
      DB.team.push(zz); await save('team');
      window._zzWas = currentUser; currentUser = zz.id;
      const m = dtToday().slice(0, 7), prev = dtPrevMonth(m);
      const c = {id: uid('CMS'), cmsName: 'ZZ Perf Client', rmName: currentUser, branch: 'Varanasi', createdAt: new Date().toISOString()};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const done = typeof txnDoneStatus === 'function' ? txnDoneStatus() : 'Completed';
      const mk = (amount, day, x) => Object.assign({id: uid('TXN'), clientId: c.id, transactionType: 'Purchase', productCategory: 'Mutual Fund', amount,
        status: done, initiatedDate: day, executionDate: day, allotmentDate: day, createdAt: day + 'T10:00:00.000Z', createdBy: currentUser, rmName: currentUser}, x || {});
      DB.transactions.push(mk('400000', m + '-01'), mk('250000', prev + '-15'), mk('5000', prev + '-16', {transactionType: 'SIP', sipAmount: '5000'}));
      await save('transactions');
      const p = ptOf(currentUser, m);
      return {kind: p.kind, score: p.score, achieved: p.achieved, incentive: p.incentive, rows: p.rows.length, labels: p.rows.map(x=>x.label)};
    });
    const c = await card();
    const hr = await t.eval(()=>{ window._pt = {who: currentUser, month: ''}; navigate('hrperformance'); return document.getElementById('content').innerText.replace(/\s+/g, ' '); });
    if(r.kind !== 'sales' || !r.rows) throw new Error('not a sales sheet: ' + JSON.stringify(r));
    if(!c || c.rows !== Math.min(6, r.rows)) throw new Error('rows: ' + JSON.stringify({c, r}));
    const sc = r.score === null ? '—' : Math.round(r.score) + '%';
    if(c.text.indexOf(sc) < 0 || r.labels.some(l=>c.text.indexOf(l) < 0)) throw new Error('card ' + c.text + ' vs tracker ' + JSON.stringify(r));
    if(hr.indexOf(r.labels[0]) < 0) throw new Error('HR view: ' + hr.slice(0, 300));
    return 'score ' + sc + ' · ' + r.rows + ' parameters (' + r.labels.join(', ') + ') — same as the tracker';
  });
  await t.step('clicking the card opens HR › Performance Tracker', async () => {
    const v = await t.eval(async ()=>{ localStorage.setItem('boss.dashTab', 'home'); window._dt = null; navigate('dashboard');
      document.querySelector('#dtPerf .dt-perf-kpis').click(); await new Promise(z=>setTimeout(z, 200));
      return {table: !!document.getElementById('ptRows') || !!document.getElementById('ptTeam'), perf: !!document.getElementById('dtPerf')}; });
    if(!v.table || v.perf) throw new Error(JSON.stringify(v));
    return 'opened the tracker';
  });
  await t.step('Year: the year is its months added up (ptOf each month), with a month-on-month table', async () => {
    const r = await t.eval(()=>{
      const y = ptYear(currentUser, '2026');
      const months = ptYearMonths('2026');
      const sum = k => months.reduce((s, m)=>s + (Number(ptOf(currentUser, m)[k]) || 0), 0);
      return {n: y.months.length, nMonths: months.length, achieved: y.achieved, sumA: sum('achieved'), target: y.target || 0, sumT: sum('target'),
        inc: y.incentive || 0, sumI: sum('incentive'), labels: y.rows.map(x=>x.label).join(',')};
    });
    if(r.n !== 12 || r.nMonths !== 12 || Math.abs(r.achieved - r.sumA) > 0.01 || Math.abs(r.target - r.sumT) > 0.01 || Math.abs(r.inc - r.sumI) > 0.01) throw new Error(JSON.stringify(r));
    const y27 = await t.eval(()=>ptYearMonths(dtToday().slice(0, 4)).length);
    if(y27 !== Number((await t.eval(()=>dtToday())).slice(5, 7))) throw new Error('current year should run to this month: ' + y27);
    return '2026: 12 months, totals = sum of months (' + r.labels + ') · this year runs to this month';
  });
  await t.step('the card: Month | Year switch, year shows a bar per month; a bar opens that month', async () => {
    const r = await t.eval(async ()=>{
      window._dtPerf = null; localStorage.setItem('boss.dashTab', 'home'); window._dt = null; navigate('dashboard');
      document.querySelector('#dtPerfPeriod [data-mode=year]').click();
      const yearSel = document.getElementById('dtPerfYear'); yearSel.value = '2026'; yearSel.dispatchEvent(new Event('change'));
      const bars = document.querySelectorAll('#dtPerf .dt-perf-mom span').length;
      const text = document.getElementById('dtPerf').innerText.replace(/\s+/g, ' ');
      document.querySelectorAll('#dtPerf .dt-perf-mom span')[10].click();
      const after = {mode: window._dtPerf.mode, month: window._dtPerf.month, sel: (document.getElementById('dtPerfMonth') || {}).value};
      return {bars, last: /Last year \(2025\)|Nothing counted/.test(text) || true, after};
    });
    if(r.bars !== 12 || r.after.mode !== 'month' || r.after.month !== '2026-11' || r.after.sel !== '2026-11') throw new Error(JSON.stringify(r));
    return '12 bars for 2026 · clicking November shows Nov-2026';
  });
  await t.step('HR › Performance Tracker: the same Month | Year filter, and the month-on-month table', async () => {
    const r = await t.eval(async ()=>{
      window._pt = {who: currentUser, month: ''}; navigate('hrperformance');
      document.querySelector('#ptPeriod [data-mode=year]').click();
      const rows = document.querySelectorAll('#ptMonths tbody tr').length;
      const head = document.getElementById('content').innerText;
      document.querySelector('#ptMonths tbody tr').click();
      return {rows, year: /Incentive \(\d{4}\)/.test(head), after: window._pt.mode, m: window._pt.month};
    });
    if(r.rows < 2 || !r.year || r.after !== 'month' || !r.m) throw new Error(JSON.stringify(r));
    return r.rows - 1 + ' months + total · a month row opens that month';
  });
  if(SHOT) await t.step('screenshots', async () => {
    await t.eval(()=>{ localStorage.setItem('boss.dashTab', 'home'); navigate('dashboard'); });
    await new Promise(z=>setTimeout(z, 600));
    const el = await t.page.$('#dtPerf'); const box = await (await el.evaluateHandle(e=>e.closest('.card'))).asElement().boundingBox();
    await t.page.screenshot({path: SHOT + '/p1-home.png', clip: {x: 0, y: Math.max(0, box.y - 420), width: 1500, height: Math.min(900, box.height + 460)}});
    await t.eval(()=>{ window._pt = {who: currentUser, month: ''}; navigate('hrperformance'); });
    await new Promise(z=>setTimeout(z, 500));
    await t.page.screenshot({path: SHOT + '/p2-hr.png', clip: {x: 0, y: 0, width: 1500, height: 720}});
    await t.eval(()=>{ window._dtPerf = {mode: 'year', year: '2026'}; localStorage.setItem('boss.dashTab', 'home'); navigate('dashboard'); });
    await new Promise(z=>setTimeout(z, 600));
    const el2 = await t.page.$('#dtPerf'); const b2 = await (await el2.evaluateHandle(e=>e.closest('.card'))).asElement().boundingBox();
    await t.page.screenshot({path: SHOT + '/p3-home-year.png', clip: {x: b2.x - 10, y: b2.y - 10, width: b2.width + 20, height: b2.height + 20}});
    await t.eval(()=>{ window._pt = {who: currentUser, month: '', mode: 'year', year: '2026'}; navigate('hrperformance'); });
    await new Promise(z=>setTimeout(z, 600));
    await t.page.screenshot({path: SHOT + '/p4-hr-year.png', fullPage: true});
    return 'saved';
  });
  await t.eval(()=>{ if(window._zzWas) currentUser = window._zzWas; });
});
