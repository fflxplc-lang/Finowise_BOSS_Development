/* ARC BY PERIOD (26-12-2026). Asked: Yearly, Half-Yearly, Monthly, Weekly and Day-Wise views in ARC; each first
   shows the count for the period, and clicking a number shows the records behind it, by the period and the
   filters. Synthetic data (ZZ names). */
const {suite} = require('../lib/harness');

suite(async t => {
  /* The fixture's open / overdue split is relative to "today": 26-12 is still open on 26-12-2026 but overdue
     a few days later, which failed this suite on the calendar alone. The page's clock is pinned to the day the
     fixture was written for (timers keep running; only Date is fixed). */
  await t.page.clock.setFixedTime(new Date('2026-12-26T12:00:00'));
  await t.home();
  await t.step('five reviews of one client across the financial year', async () => {
    await t.eval(async () => {
      const c = {id: uid('CMS'), cmsName: 'ZZ Period Client', rmName: currentUser, clientCategory: 'Alpha', createdAt: new Date().toISOString()};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const mk = (date, status) => DB.meetings.push({id: uid('MTG'), isArc: true, subject: 'Annual Review — ZZ Period Client', clientId: c.id, meetingType: 'Annual Review',
        scheduledDate: date, scheduledTime: '10:00', assignTo: currentUser, status, createdAt: new Date().toISOString(), createdBy: currentUser});
      mk('2026-04-10', 'Completed'); mk('2026-11-05', 'Scheduled'); mk('2026-12-26', 'Scheduled'); mk('2026-12-28', 'Cancelled'); mk('2027-02-14', 'Scheduled');
      mk('2027-04-02', 'Scheduled');                     // next financial year
      await save('meetings');
      window._arcFilters = {category: '', rm: '', branch: '', status: '', q: 'ZZ Period Client', type: '', from: '', to: ''};
      window._arcAnchor = '2026-12-26'; window._arcMonth = '2026-12';
    });
    return '6 reviews';
  });
  const tiles = () => t.eval(() => ({label: (document.getElementById('arcPeriodLabel') || {}).textContent,
    tiles: Object.fromEntries([...document.querySelectorAll('.arc-tiles [data-arc-num]')].map(b => [b.dataset.arcNum, Number(b.textContent)]))}));

  await t.step('the view buttons: List, Yearly, Half-Yearly, Month, Week, Day', async () => {
    await t.eval(() => { window._arcView = 'list'; navigate('arc'); });
    await t.page.waitForSelector('[data-arc-view="year"]');
    const b = await t.eval(() => [...document.querySelectorAll('[data-arc-view]')].map(x => x.textContent));
    if(b.join('|') !== 'List|Yearly|Half-Yearly|Month|Week|Day') throw new Error(b.join('|'));
    return b.join(' · ');
  });

  await t.step('Yearly (FY 2026-27): total 5 — 1 completed, 2 open, 1 overdue, 1 cancelled — and a row per month', async () => {
    await t.eval(() => arcSetView('year'));
    const r = await tiles();
    const months = await t.eval(() => document.querySelectorAll('.arc-parts tbody tr').length);
    if(r.label !== 'FY 2026-27' || r.tiles.total !== 5 || r.tiles.done !== 1 || r.tiles.open !== 2 || r.tiles.overdue !== 1 || r.tiles.cancelled !== 1 || months !== 12)
      throw new Error(JSON.stringify(r) + ' months ' + months);
    return JSON.stringify(r.tiles);
  });

  await t.step('clicking the total lists those 5 reviews; clicking April’s Completed lists the one', async () => {
    await t.eval(() => document.querySelector('.arc-tiles [data-arc-num="total"]').click());
    await t.page.waitForSelector('#arcDrill');
    const a = await t.eval(() => ({n: document.querySelectorAll('#arcDrill #arcTable tbody tr').length, title: document.querySelector('#arcDrill .section-title').textContent}));
    if(a.n !== 5 || !/FY 2026-27 · Total — 5 reviews/.test(a.title)) throw new Error(JSON.stringify(a));
    await t.eval(() => document.querySelector('.arc-parts [data-arc-num="done"][data-from="2026-04-01"]').click());
    const b = await t.eval(() => ({rows: [...document.querySelectorAll('#arcDrill #arcTable tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ')), title: document.querySelector('#arcDrill .section-title').textContent}));
    if(b.rows.length !== 1 || !/Apr 2026 · Completed — 1 review/.test(b.title)) throw new Error(JSON.stringify(b));
    return a.title + ' → ' + b.title;
  });

  await t.step('Half-Yearly: H2 (Oct–Mar) has 4; Previous goes to H1 (Apr–Sep) with 1', async () => {
    await t.eval(() => arcSetView('half'));
    const h2 = await tiles();
    await t.eval(() => arcMovePeriod(-1));
    const h1 = await tiles();
    if(!/^H2/.test(h2.label) || h2.tiles.total !== 4 || !/^H1/.test(h1.label) || h1.tiles.total !== 1) throw new Error(JSON.stringify({h2, h1}));
    await t.eval(() => { window._arcAnchor = '2026-12-26'; });
    return h2.label + ': 4 · ' + h1.label + ': 1';
  });

  await t.step('Monthly (December 2026): 2, by week, with the calendar kept; Weekly: 1; Day-Wise (26 Dec): 1 and it drills down', async () => {
    await t.eval(() => { window._arcMonth = '2026-12'; arcSetView('month'); });
    const m = await tiles();
    const grid = await t.eval(() => !!document.querySelector('.arc-grid'));
    await t.eval(() => arcSetView('week'));
    const w = await tiles();
    await t.eval(() => arcSetView('day'));
    const d = await tiles();
    await t.eval(() => document.querySelector('.arc-tiles [data-arc-num="total"]').click());
    const n = await t.eval(() => document.querySelectorAll('#arcDrill #arcTable tbody tr').length);
    if(m.tiles.total !== 2 || !grid || w.tiles.total !== 1 || d.tiles.total !== 1 || n !== 1) throw new Error(JSON.stringify({m, grid, w, d, n}));
    return 'month 2 (calendar kept) · week ' + w.label + ': 1 · day: 1, listed';
  });

  await t.step('the other filters narrow the counts: status Completed leaves 1 in the year', async () => {
    await t.eval(() => { window._arcFilters.status = 'Completed'; arcSetView('year'); });
    const r = await tiles();
    if(r.tiles.total !== 1) throw new Error(JSON.stringify(r));
    await t.eval(() => { window._arcFilters.status = ''; });
    return 'total 1';
  });

  await t.step('tidy up', async () => {
    await t.eval(async () => {
      const c = DB.clients.find(x => x.cmsName === 'ZZ Period Client');
      DB.meetings = DB.meetings.filter(m => m.clientId !== c.id); await save('meetings');
      DB.clients = DB.clients.filter(x => x.id !== c.id); await save('clients');
      window._arcFilters = null; window._arcView = 'list'; window._arcAnchor = ''; window._arcPick = null;
    });
    return 'done';
  });
});
