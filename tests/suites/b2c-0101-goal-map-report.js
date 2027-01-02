/* 01-01-2027 — Review report: "ask old version or new version … then Family or individual … new version follows the
   attached html (Financial Goal Progress Map) … data based on our BOSS dynamically". Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  let I;
  await t.step('a ZZ family of two, with holdings, SIPs, goals and funds mapped to them', async () => {
    I = await t.eval(async ()=>{
      const now = new Date().toISOString(), y = new Date().getFullYear();
      const mk = (n, pan, extra) => { const c = Object.assign({id: uid('CMS'), cmsName: n, pan, rmName: currentUser, createdAt: now, createdBy: currentUser}, extra || {}); initState('CMS', c); DB.clients.push(c); return c; };
      const head = mk('ZZ GPM Ramesh', 'ZZGPM1111A'), wife = mk('ZZ GPM Sunita', 'ZZGPM2222B');
      wife.familyHeadLookup = head.id; wife.familyOrIndividual = 'Family'; head.familyOrIndividual = 'Family';
      await save('clients');
      await maSaveManual(head.id, 'NJ', 'MF', 'aum', [{security_name: 'ZZ Flexi Cap Fund - Regular Growth', identifier: '2001', invested: 500000, current_value: 600000},
        {security_name: 'ZZ Liquid Fund - Regular Growth', identifier: '2002', invested: 200000, current_value: 200000}], 'typed in');
      await maSaveManual(head.id, 'NJ', 'MF', 'sip', [{security_name: 'ZZ Flexi Cap Fund - Regular Growth', identifier: '2001', sip_amount: 10000, monthly_amount: 10000, frequency: 'Monthly', start_date: '2025-01-05', sip_day: 5, status: 'Active', live: true}], 'typed in');
      await maSaveManual(wife.id, 'NJ', 'MF', 'aum', [{security_name: 'ZZ Balanced Advantage Fund - Regular Growth', identifier: '3001', invested: 250000, current_value: 300000}], 'typed in');
      const g = (c, n, t, yr) => ({id: uid('GOL'), clientId: c.id, name: n, target: String(t), targetDate: (y + yr) + '-12-01', createdAt: now, createdBy: currentUser});
      const edu = g(head, 'ZZ Child education', 2500000, 9), tour = g(head, 'ZZ World tour', 300000, 3), home = g(wife, 'ZZ Dream home', 4000000, 6);
      DB.clientGoals.push(edu, tour, home); await save('clientGoals');
      const fund = (c, re) => gmFunds(c).find(f=>re.test(f.label)), sip = c => gmSips(c)[0];
      const row = (c, goal, kind, f, extra) => Object.assign({id: uid('GMP'), clientId: c.id, goalId: goal.id, kind, key: f.key, label: f.label, mode: 'full', at: now, by: currentUser}, extra || {});
      DB.goalMappings = DB.goalMappings || [];
      DB.goalMappings.push(row(head, edu, 'fund', fund(head, /Flexi/)), row(head, edu, 'sip', sip(head)), row(head, tour, 'fund', fund(head, /Liquid/)), row(wife, home, 'fund', fund(wife, /Balanced/)));
      await save('goalMappings');
      return {head: head.id, wife: wife.id, edu: edu.id, tour: tour.id, home: home.id};
    });
    return 'made';
  });
  await t.step('opening the review report asks Old or New version first, then Family or Individual', async () => {
    const r = await t.eval(async I=>{
      await ReviewReport.open(I.wife); await new Promise(z=>setTimeout(z, 150));
      const first = {old: !!document.getElementById('rrChooseOld'), neu: !!document.getElementById('rrChooseNew'), fam: !!document.getElementById('rrChooseFamily')};
      document.getElementById('rrChooseNew').click(); await new Promise(z=>setTimeout(z, 150));
      const second = {fam: !!document.getElementById('rrChooseFamily'), ind: !!document.getElementById('rrChooseIndividual'), title: document.querySelector('.modal-title, .modal h2, .modal h3') ? document.querySelector('.modal-title, .modal h2, .modal h3').textContent : (document.querySelector('.modal') || {}).textContent.slice(0, 80)};
      return {first, second};
    }, I);
    if(SHOT){
      await t.eval(async I=>{ await ReviewReport.open(I.wife); }, I); await new Promise(z=>setTimeout(z, 500));
      const m = await t.page.$('.modal'); if(m) await m.screenshot({path: SHOT + '/g0-version.png'});
      await t.eval(()=>document.getElementById('rrChooseNew').click()); await new Promise(z=>setTimeout(z, 500));
      const m2 = await t.page.$('.modal'); if(m2) await m2.screenshot({path: SHOT + '/g0-famind.png'});
    }
    if(!r.first.old || !r.first.neu || r.first.fam || !r.second.fam || !r.second.ind || !/New version/.test(r.second.title)) throw new Error(JSON.stringify(r));
    return 'Old / New → (New version) Family / Individual';
  });
  await t.step('New + Family: the goal progress map for the whole family, from BOSS; a tab per member', async () => {
    const r = await t.eval(async I=>{
      document.getElementById('rrChooseFamily').click(); await new Promise(z=>setTimeout(z, 250));
      const ov = document.getElementById('gpmOverlay');
      const txt = ov ? ov.textContent.replace(/\s+/g, ' ') : '';
      const cards = ov ? ov.querySelectorAll('.cards .goal').length : 0;
      const rows = GoalMap.goalRows([I.head, I.wife]);
      const edu = rows.find(x=>x.id === I.edu);
      const members = ov ? Array.from(ov.querySelectorAll('.gp-members button')).map(b=>b.textContent) : [];
      const oldOpen = !!(document.getElementById('rrOverlay') && !document.getElementById('rrOverlay').hidden);
      return {open: !!(ov && !ov.hidden), txt: txt.slice(0, 1500), cards, members, oldOpen, edu: {v: edu.v, s: edu.s, t: edu.t, pct: edu.pct, gs: edu.gs, er: edu.er}, total: rows.reduce((n, x)=>n + x.v, 0)};
    }, I);
    if(!r.open || r.oldOpen || r.cards !== 3 || r.members.join('|') !== 'Whole family|ZZ GPM Ramesh · head|ZZ GPM Sunita') throw new Error(JSON.stringify(r));
    if(r.edu.v !== 600000 || r.edu.s !== 10000 || r.edu.t !== 2500000 || !(r.edu.pct > 0) || r.total !== 1100000) throw new Error(JSON.stringify(r.edu) + ' total ' + r.total);
    if(!/ZZ GPM Ramesh Family · Financial goal progress map/.test(r.txt) || !/₹11.00 L/.test(r.txt)) throw new Error(r.txt);
    if(SHOT){ await t.page.setViewportSize({width: 1200, height: 1700}); await new Promise(z=>setTimeout(z, 300)); await t.page.screenshot({path: SHOT + '/g1-family.png', fullPage: false}); }
    return '3 goals, ₹11.00 L mapped across the family · education: ₹6 L + ₹10,000/mo SIP toward ₹25 L at ' + r.edu.er.toFixed(1) + '% → ' + r.edu.pct.toFixed(1) + '%';
  });
  await t.step('a member’s tab shows theirs only; Goals and mapping lists what is mapped; step-up changes the figures', async () => {
    const r = await t.eval(async I=>{
      GoalMap.pick(I.wife);
      const wifeCards = document.querySelectorAll('#gpmOverlay .cards .goal').length;
      GoalMap.tab('Goals and mapping');
      const map = document.getElementById('gpView').textContent;
      GoalMap.pick(''); GoalMap.tab('Dashboard');
      const before = GoalMap.goalRows([I.head]).find(x=>x.id === I.edu).p;
      GoalMap.setStep(10);
      const after = GoalMap.goalRows([I.head]).find(x=>x.id === I.edu).p;
      GoalMap.setStep(0);
      return {wifeCards, map: /ZZ Balanced Advantage/.test(map) && !/ZZ Flexi/.test(map), before, after};
    }, I);
    if(r.wifeCards !== 1 || !r.map || !(r.after > r.before)) throw new Error(JSON.stringify(r));
    return 'Sunita: 1 goal · mapping lists her fund · 10% step-up lifts the projection';
  });
  await t.step('BOSS data changes show at once: unmapping a fund drops it from the goal', async () => {
    const r = await t.eval(async I=>{
      const m = DB.goalMappings.find(x=>x.goalId === I.tour); m.deletedAt = new Date().toISOString(); await save('goalMappings');
      if(typeof gmMemo !== 'undefined') gmMemo = null;
      GoalMap.tab('Dashboard');
      const tour = GoalMap.goalRows([I.head]).find(x=>x.id === I.tour);
      const un = document.querySelector('#gpmOverlay .gp-un'); 
      return {v: tour.v, un: un ? un.textContent.replace(/\s+/g, ' ') : ''};
    }, I);
    if(r.v !== 0 || !/Not mapped to any goal: ₹2.00 L/.test(r.un)) throw new Error(JSON.stringify(r));
    return 'World tour now ₹0 mapped · "' + r.un.slice(0, 60) + '…"';
  });
  await t.step('New + Individual: the client alone; Old version still opens the old review report', async () => {
    const r = await t.eval(async I=>{
      GoalMap.close();
      await ReviewReport.open(I.head, 'individual', 'new'); await new Promise(z=>setTimeout(z, 200));
      const ind = document.querySelectorAll('#gpmOverlay .cards .goal').length, members = document.querySelectorAll('#gpmOverlay .gp-members').length;
      const ttl = document.querySelector('#gpmOverlay h1').textContent;
      GoalMap.close();
      await ReviewReport.open(I.head); await new Promise(z=>setTimeout(z, 150));
      document.getElementById('rrChooseOld').click(); await new Promise(z=>setTimeout(z, 150));
      document.getElementById('rrChooseIndividual').click();
      let old = false; for(let i = 0; i < 40 && !old; i++){ await new Promise(z=>setTimeout(z, 250)); old = !!document.querySelector('#rrOverlay .xl-title b'); }
      const gp = document.getElementById('gpmOverlay');
      ReviewReport.close();
      return {ind, members, ttl, old, gpHidden: !gp || gp.hidden};
    }, I);
    if(r.ind !== 2 || r.members || !/^ZZ GPM Ramesh · Financial goal progress map/.test(r.ttl) || !r.old || !r.gpHidden) throw new Error(JSON.stringify(r));
    return 'Individual: Ramesh’s 2 goals, no member tabs · Old version opened the review workbook';
  });
});
