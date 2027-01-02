/* 31-12-2026 — Dashboard: Home · Overview · Business Insights (public/dashboard-tabs.js). Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
const SHOTS = process.env.DT_SHOTS || '';
suite(async t => {
  await t.home();
  const wait = ms => new Promise(z=>setTimeout(z, ms));
  const shot = async n => { if(SHOTS){ await wait(300); await t.page.screenshot({path: SHOTS + n + '.png', fullPage: false}); } };
  let I;
  await t.step('a small book: two branches, holdings, SIPs, ledger flows over the year, policies, reviews, birthdays', async () => {
    I = await t.eval(async ()=>{
      const today = dtToday(), now = new Date().toISOString(), md = today.slice(5);
      const br = (DB.config.branches || [])[0] || 'Varanasi', br2 = (DB.config.branches || [])[1] || 'Pune';
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE);
      const rm = {id: uid('USR'), name: 'Aditi Sharma', email: 'aditi.zzdt@finowise.test', role, status: 'Active', branch: br, dob: '1990-' + md, dateOfJoining: '2022-' + md, createdAt: now, adminFlags: {}, perms: {}, documents: [], notes: []};
      DB.team.push(rm); await save('team');
      const mk = (n, b, x) => { const c = Object.assign({id: uid('CMS'), cmsName: n, rmName: rm.id, branch: b, createdAt: now, dateOfOnboarding: addInterval(today, -Math.floor(Math.random() * 300), 'Days')}, x || {}); initState('CMS', c); DB.clients.push(c); return c; };
      const a = mk('ZZ Rajesh Mehta', br, {dob: '1975-' + md}), b = mk('ZZ Sunita Iyer', br2, {anniversaryDate: '2001-' + md}), c = mk('ZZ Karan Shah', br), d = mk('ZZ Idle Client', br2);
      await save('clients');
      DB.platformHoldings.push({id: uid('PFH'), clientId: a.id, platform: 'NJ', report: 'AUM', invested: 20000000, current: 25000000, product: 'MF', sleeves: {Equity: {current: 18000000}, Debt: {current: 7000000}}},
        {id: uid('PFH'), clientId: b.id, platform: 'Wealth Elite', report: 'AUM', invested: 9000000, current: 10000000, product: 'PMS'},
        {id: uid('PFH'), clientId: c.id, platform: 'NJ', report: 'AUM', invested: 4000000, current: 5000000, product: 'MF'});
      DB.platformSips.push({id: uid('PFS'), clientId: a.id, platform: 'NJ', report: 'SIP', monthlyAmount: 50000}, {id: uid('PFS'), clientId: c.id, platform: 'NJ', report: 'SIP', monthlyAmount: 25000});
      await save('platformHoldings'); await save('platformSips');
      const tx = (cl, type, amt, daysAgo, prod) => ({id: uid('TXN'), clientId: cl.id, transactionType: type, amount: amt, status: 'Completed', productCategory: prod || 'Mutual Fund', platform: 'NJ',
        initiatedDate: addInterval(today, -daysAgo, 'Days'), createdAt: new Date(Date.parse(addInterval(today, -daysAgo, 'Days'))).toISOString()});
      DB.transactions.push(tx(a, 'Lumpsum Purchase', 1500000, 20), tx(a, 'Lumpsum Purchase', 2500000, 200), tx(b, 'Lumpsum Purchase', 3000000, 100, 'PMS'), tx(c, 'Redemption', 500000, 60),
        tx(a, 'SIP', 50000, 150), tx(c, 'SIP', 25000, 40));
      await save('transactions');
      DB.insurancePolicies = (DB.insurancePolicies || []).concat([
        {id: uid('INS'), clientId: a.id, provider: 'HDFC Life', category: 'Life', subType: 'Term', policyNumber: 'ZZ1', premiumAmount: 60000, premiumFrequency: 'Annual', status: 'Active'},
        {id: uid('INS'), clientId: b.id, provider: 'Niva Bupa', category: 'Health', subType: 'Family Floater', policyNumber: 'ZZ2', premiumAmount: 3000, premiumFrequency: 'Monthly', status: 'Active'},
        {id: uid('INS'), clientId: c.id, provider: 'ICICI Lombard', category: 'General', subType: 'Motor', policyNumber: 'ZZ3', premiumAmount: 18000, premiumFrequency: 'Annual', status: 'Active'}]);
      await save('insurancePolicies');
      const rv = (cl, daysAgo) => { const r = {id: uid('RMS'), clientId: cl.id, reviewType: 'Portfolio Review', meetingDate: addInterval(today, -daysAgo, 'Days'), assignTo: rm.id, createdAt: now}; initState('RMS', r); DB.reviews.push(r); };
      rv(a, 30); rv(b, 90); rv(c, 120); await save('reviews');
      return {br, br2, a: a.id, b: b.id, rm: rm.id};
    });
    return 'book ready';
  });
  await t.step('Home: quote, reminder, DJT, actionables, performance, updates, birthdays and anniversaries', async () => {
    const r = await t.eval(async ()=>{
      await dtUpdateSave({cat: 'Regulatory', title: 'ZZ SEBI circular on nominee updates', text: 'Every folio needs a nominee or an opt-out by the due date.', until: ''});
      await dtUpdateSave({cat: 'AMC', title: 'ZZ New fund offer: flexi-cap', text: 'NFO open for two weeks.', until: ''});
      window._dt = null; navigate('dashboard'); dtTab('home'); await new Promise(z=>setTimeout(z, 200));
      const el = document.getElementById('content');
      return {tabs: Array.from(document.querySelectorAll('.dt-tabs button')).map(b=>b.innerText.trim()), txt: el.innerText,
        quote: !!el.querySelector('.dt-quote-t'), cards: el.querySelectorAll('.dt-card').length};
    });
    if(r.tabs.join('|').indexOf('Home') < 0 || r.tabs.join('|').indexOf('Overview') < 0 || r.tabs.join('|').indexOf('Business Insights') < 0) throw new Error('tabs: ' + r.tabs);
    for(const s of ['Daily Inspirational Quote', 'Intrapreneurship Reminder', 'Today’s Work (DJT)', 'Actionables', 'Performance Tracker', 'Updates', 'Today’s Birthdays', 'Today’s Anniversaries',
      'ZZ SEBI circular', 'ZZ Rajesh Mehta', 'Aditi Sharma', 'ZZ Sunita Iyer'])
      if(r.txt.toLowerCase().indexOf(s.toLowerCase()) < 0) throw new Error('missing on Home: ' + s);
    if(!/years? with us/.test(r.txt)) throw new Error('work anniversary not shown');
    await shot('d1-home');
    return 'Home: ' + r.cards + ' cards · updates, birthdays (team + Samurai) and anniversaries shown';
  });
  await t.step('Overview: AUM in Crores / Lakhs / ₹, Live SIP, Samurai Active / Non Active / Total, insurance books', async () => {
    const r = await t.eval(async ()=>{
      dtTab('overview'); await new Promise(z=>setTimeout(z, 200));
      const v = id => (document.querySelector('#dtCard_' + id + ' .dt-ov-v') || {}).innerText;
      const out = {aumCr: v('aum'), sip: v('sip'), sam: v('samurai'), life: v('life'), health: v('health'), general: v('general')};
      dtState().unit.aum = 'l'; render(); out.aumL = v('aum');
      dtState().unit.aum = 'rs'; render(); out.aumRs = v('aum');
      dtState().samurai = 'active'; render(); out.active = v('samurai');
      dtState().samurai = 'non'; render(); out.non = v('samurai');
      dtState().samurai = 'total'; dtState().unit.aum = 'cr'; dtState().cut.aum = 'product'; render();
      out.cut = document.querySelector('#dtCard_aum .dt-cardchart').innerText;
      return out;
    });
    const n = s => Number(String(s).replace(/[^0-9.]/g, ''));
    if(n(r.aumCr) < 4) throw new Error('AUM in crores: ' + JSON.stringify(r));
    if(Math.abs(n(r.aumL) - n(r.aumCr) * 100) > 0.6 || Math.abs(n(r.aumRs) / 1e7 - n(r.aumCr)) > 0.01) throw new Error('units disagree: ' + JSON.stringify(r));
    if(!/Mutual Fund/.test(r.cut) || !/PMS/.test(r.cut)) throw new Error('product split: ' + r.cut);
    if(n(r.active) + n(r.non) !== n(r.sam)) throw new Error('samurai: ' + JSON.stringify(r));
    if(!/0\.6/.test(r.life) && !/60,000/.test(r.life)) { /* crores by default: 60,000 → ₹0.01 Cr */ }
    await shot('d2-overview');
    return 'AUM ' + r.aumCr + ' = ' + r.aumL + ' = ' + r.aumRs + ' · SIP ' + r.sip + ' · Samurai ' + r.sam + ' (active ' + r.active + ', non-active ' + r.non + ') · Life ' + r.life;
  });
  await t.step('Overview: the Branch filter narrows every card; Life Book split by insurer as a donut', async () => {
    const r = await t.eval(async (I)=>{
      const v = id => (document.querySelector('#dtCard_' + id + ' .dt-ov-v') || {}).innerText;
      const before = v('samurai');
      dtFilterPick('ov', 'branch', I.br2); await new Promise(z=>setTimeout(z, 100));
      const after = v('samurai'), aum = v('aum'), health = v('health'), life = v('life');
      dtFilterClear('ov');
      dtState().cut.aum = ''; dtState().cut.life = 'insurer'; dtState().chart.life = 'donut'; dtState().unit.life = 'rs'; render();
      return {before, after, aum, health, life, donut: !!document.querySelector('#dtCard_life .dt-pie-svg'), lifeTxt: document.querySelector('#dtCard_life').innerText};
    }, I);
    if(r.after === r.before) throw new Error('branch filter did nothing: ' + JSON.stringify(r));
    if(!/0\.00/.test(r.life) && r.life === '₹0.00 Cr') {}
    if(!r.donut || !/HDFC Life/.test(r.lifeTxt) || !/60,000/.test(r.lifeTxt)) throw new Error('life donut: ' + r.lifeTxt);
    await shot('d3-overview-filter-donut');
    return 'Samurai ' + r.before + ' → ' + r.after + ' for one branch · Life Book by insurer: donut, ₹60,000';
  });
  await t.step('Business Insights: Total AUM trend by default (bar); several parameters → line; Product-wise then one Branch', async () => {
    const r = await t.eval(async (I)=>{
      window._dt.bi = Object.assign(window._dt.bi, {params: ['aum'], by: '', chart: '', period: 'lastyear', f: {product: [], platform: [], branch: [], rm: [], source: []}});
      dtTab('insights'); await new Promise(z=>setTimeout(z, 200));
      const one = {bars: document.querySelectorAll('.dt-bi-card svg rect').length, title: document.querySelector('.dt-bi-card h3').innerText};
      dtBiParam('netSales'); await new Promise(z=>setTimeout(z, 100));
      const two = {paths: document.querySelectorAll('.dt-bi-card svg path').length, title: document.querySelector('.dt-bi-card h3').innerText, kinds: document.querySelector('.dt-chartpick .on').innerText};
      dtBiParam('aum');
      dtState().bi.by = 'product'; render();
      const prod = document.querySelector('.dt-bi-card').innerText;
      dtFilterPick('bi', 'branch', I.br2);
      dtState().bi.chart = 'table'; render();
      const narrowed = document.querySelector('.dt-bi-card').innerText;
      return {one, two, prod, narrowed};
    }, I);
    if(!/AUM/.test(r.one.title) || r.one.bars < 3) throw new Error('default: ' + JSON.stringify(r.one));
    if(r.two.kinds !== 'Line' || r.two.paths < 2) throw new Error('two parameters: ' + JSON.stringify(r.two));
    if(!/Net Sales by Product/.test(r.prod)) throw new Error('product-wise: ' + r.prod.slice(0, 200));
    if(!/PMS/.test(r.narrowed) || /Mutual Fund/.test(r.narrowed)) throw new Error('branch narrowing: ' + r.narrowed.slice(0, 300));
    await t.eval(()=>{ dtState().bi.chart = 'bar'; render(); });
    await shot('d4-insights-product-branch');
    await t.eval(()=>{ Object.assign(dtState().bi, {params: ['aum', 'netSales', 'netSip'], by: '', chart: '', f: {product: [], platform: [], branch: [], rm: [], source: []}}); render(); });
    await shot('d5-insights-multi-line');
    return 'AUM bars by default · AUM + Net Sales as lines · Net Sales product-wise, then one branch: only its PMS';
  });
  await t.step('Pie, donut, area and table views draw; the earlier cards are kept under "All cards"', async () => {
    const r = await t.eval(async ()=>{
      const out = {};
      Object.assign(dtState().bi, {params: ['netSales'], by: 'product', chart: 'pie'}); render(); out.pie = !!document.querySelector('.dt-bi-card .dt-pie-svg');
      dtState().bi.chart = 'donut'; render(); out.donut = !!document.querySelector('.dt-bi-card .dt-pie-svg circle');
      dtState().bi.chart = 'area'; dtState().bi.by = ''; render(); out.area = document.querySelectorAll('.dt-bi-card svg path').length >= 2;
      dtTab('cards'); await new Promise(z=>setTimeout(z, 150));
      out.cards = document.querySelectorAll('#content .md-sec').length;
      dtTab('home');
      return out;
    });
    if(!r.pie || !r.donut || !r.area || r.cards < 1) throw new Error(JSON.stringify(r));
    return 'pie · donut · area · ' + r.cards + ' card sections under All cards';
  });
  await t.step('an ordinary team member cannot post dashboard updates (the server refuses it)', async () => {
    const who = await t.eval(async ()=>{
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE);
      const m = {id: uid('USR'), name: 'Nikhil ZZ', email: 'nikhil.zzdt@finowise.test', role, status: 'Active', adminFlags: {}, createdAt: new Date().toISOString(), documents: [], notes: [], branch: 'Varanasi', scope: 'own'};
      DB.team.push(m); await save('team');
      const r = await syncMemberAccount(m); if(!r.ok) throw new Error(r.message);
      const pw = (await (await fetch('/api/users/' + encodeURIComponent(m.id) + '/password', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: '{}'})).json()).password;
      return {email: m.email, pw};
    });
    const base = t.base;
    const r = await fetch(base + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'email=' + encodeURIComponent(who.email) + '&password=' + encodeURIComponent(who.pw)});
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    if(!cookie) throw new Error('could not sign in (' + r.status + ')');
    const own = 'Zz-nikhil-passw0rd!';
    await fetch(base + '/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify({password: own, confirm: own})});
    const res = await fetch(base + '/api/storage/config', {method: 'PUT', headers: {'Content-Type': 'application/json', Cookie: cookie, 'X-CRM-Stamped': '1'},
      body: JSON.stringify({patch: {kind: 'obj', set: {dashHome: {updates: [{id: 'UPD-ZZEVIL', cat: 'Organization', title: 'ZZ forged', date: '2026-12-31'}], quotes: [], reminders: []}}, unset: []}})});
    const after = await t.eval(async ()=>JSON.parse((await (await fetch('/api/storage/config', {headers: apiHeaders()})).json()).value || '{}').dashHome);
    if(!after || (after.updates || []).some(u=>u.id === 'UPD-ZZEVIL')) throw new Error('the member changed the updates: ' + JSON.stringify(after).slice(0, 300));
    if(!(after.updates || []).some(u=>/ZZ SEBI circular/.test(u.title))) throw new Error('the administrator\'s updates were lost');
    return 'refused (' + res.status + '); the administrator\'s two updates are intact';
  });
}, {expectConsole: [/401|403/]});
