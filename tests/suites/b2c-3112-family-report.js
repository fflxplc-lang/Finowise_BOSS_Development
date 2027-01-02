/* b2c_Changes (31-12-2026) §6: Reports › Family-Wise Report — from the CMS family mapping, nothing created. Synthetic (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let ids;
  await t.step('a family of three (head + two members) and an individual, mapped the CMS way', async () => {
    ids = await t.eval(async ()=>{
      const br = (DB.config.branches || ['Varanasi'])[0], br2 = (DB.config.branches || [])[1] || 'ZZ Other';
      const mk = (nm, extra) => { const c = Object.assign({id: uid('CMS'), cmsName: 'ZZ Fam ' + nm, rmName: currentUser, branch: br, pan: 'ZZPAN' + nm.slice(0, 3).toUpperCase(), createdAt: new Date().toISOString(), createdBy: currentUser}, extra || {});
        initState('CMS', c); DB.clients.push(c); return c; };
      const head = mk('Head'), wife = mk('Wife'), son = mk('Son', {branch: br2}), solo = mk('Solo');
      await save('clients');
      await setFamilyMapping(head, 'head');
      await setFamilyMapping(wife, 'member', head.id, 'Spouse');
      await setFamilyMapping(son, 'member', head.id, 'Son');
      const today = new Date().toISOString().slice(0, 10);
      DB.platformHoldings.push({id: uid('PFH'), clientId: head.id, platform: 'ZZP', report: 'AUM', invested: 100000, current: 120000, sleeves: {Equity: {invested: 70000, current: 90000}, Debt: {invested: 30000, current: 30000}}},
                               {id: uid('PFH'), clientId: wife.id, platform: 'ZZP', report: 'AUM', invested: 50000, current: 55000, product: 'Mutual Fund'});
      DB.platformSips.push({id: uid('PFS'), clientId: son.id, platform: 'ZZP', report: 'SIP', monthlyAmount: 5000});
      await save('platformHoldings'); await save('platformSips');
      DB.transactions.push({id: uid('TXN'), clientId: wife.id, transactionType: 'Lumpsum Purchase', amount: 20000, status: 'Completed', initiatedDate: today, source: 'ZZ'},
                           {id: uid('TXN'), clientId: wife.id, transactionType: 'Lumpsum Purchase', amount: 7000, status: 'Completed', initiatedDate: '2020-01-05', source: 'ZZ'});
      await save('transactions');
      return {head: head.id, wife: wife.id, son: son.id, solo: solo.id, br2, families: (DB.clients || []).length};
    });
    return 'mapped';
  });
  await t.step('the report lists the family once, head first, consolidated; the individual is not a family', async () => {
    const r = await t.eval(async I=>{
      Object.assign(window._fam, {head: I.head, branch: '', partner: '', from: '', to: '', open: I.head});
      navigate('reports', 'familyReport'); await new Promise(z=>setTimeout(z, 200));
      const fams = famData(); const f = fams[0];
      const all = (Object.assign(window._fam, {head: ''}), famData());
      window._fam.head = I.head;
      const dist = f.dist;
      return {n: fams.length, members: f.people.map(p=>p.rel), aum: f.aum, sip: f.sip, inv: f.invested, cur: f.current, dist,
        solo: all.some(x=>x.headId === I.solo || x.people.some(p=>p.c.id === I.solo)), table: !!document.getElementById('famTable'), detail: !!document.getElementById('famMembers'),
        clientsAfter: DB.clients.length};
    }, ids);
    if(r.n !== 1 || JSON.stringify(r.members) !== JSON.stringify(['Self (Family Head)', 'Son', 'Spouse']) || r.aum !== 175000 || r.sip !== 5000 || r.inv !== 150000 || r.cur !== 175000
      || r.dist.Equity !== 90000 || r.dist.Debt !== 30000 || r.dist['Mutual Fund'] !== 55000 || r.solo || !r.table || !r.detail || r.clientsAfter !== ids.families) throw new Error(JSON.stringify(r));
    return 'members ' + r.members.join(', ') + '; AUM 1,75,000; SIP 5,000; distribution Equity/Debt/MF; no new records';
  });
  await t.step('date range narrows the transactions; branch picks families with a member there', async () => {
    const r = await t.eval(I=>{
      const today = new Date().toISOString().slice(0, 10);
      Object.assign(window._fam, {head: I.head, from: today, to: today}); const inRange = famData()[0];
      Object.assign(window._fam, {from: '', to: ''}); const allTime = famData()[0];
      Object.assign(window._fam, {head: '', branch: I.br2}); const byBranch = famData().some(x=>x.headId === I.head);
      Object.assign(window._fam, {branch: 'ZZ No Such Branch'}); const none = famData().length;
      Object.assign(window._fam, {branch: ''});
      return {inRange: inRange.txns, inBuy: inRange.buy, all: allTime.txns, byBranch, none};
    }, ids);
    if(r.inRange !== 1 || r.inBuy !== 20000 || r.all !== 2 || !r.byBranch || r.none !== 0) throw new Error(JSON.stringify(r));
    return 'today: 1 transaction (20,000), all time 2; branch of a member finds the family';
  });
  await t.step('export: families, members, distribution and transactions sheets', async () => {
    const r = await t.eval(I=>{ let got = null; const was = window.downloadXlsx; window.downloadXlsx = (sheets, name)=>{ got = {names: sheets.map(s=>s.name), rows: sheets.map(s=>s.rows.length), name}; };
      window._fam.head = I.head; famDownload(); window.downloadXlsx = was; return got; }, ids);
    if(!r || r.names.join() !== 'Families,Members,Distribution,Transactions' || r.rows[1] !== 4) throw new Error(JSON.stringify(r));
    return r.names.join(', ') + ' (' + r.rows.join('/') + ' rows)';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
