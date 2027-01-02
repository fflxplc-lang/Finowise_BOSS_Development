/* A FULL PORTFOLIO REBUILD NEVER DELETES RECORDS IN BULK (30-12-2026).
   Reported (again): "This save would permanently remove 649 records from platformHoldings at once" on
   Setup › Portfolio Duplicate Audit › Apply corrected AUM & SIP to every client. The rebuild wrote the store
   as delete-and-recreate. Now a line the uploads no longer give is set aside (deletedAt + maStale: not
   counted, not deleted), a line whose key changed keeps its id, and a line taken back up keeps its id.
   Synthetic clients only. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const N = 25;    // more than the server's bulk-remove limit (20)
  await t.eval(async N => {
    window._asked = []; window.confirm = m => { if(/permanently remove/i.test(String(m))){ window._asked.push(String(m).slice(0, 120)); return false; } return true; };
    window.alert = () => {};
    const now = new Date().toISOString();
    for(let i = 1; i <= N; i++){ const c = {id: 'CMS-ZZB' + i, cmsName: 'ZZ BULK ' + i, rmName: currentUser, createdAt: now}; initState('CMS', c); DB.clients.push(c); }
    await save('clients');
    for(let i = 1; i <= N; i++){
      await maSaveManual('CMS-ZZB' + i, 'NJ', 'MF', 'aum', [{security_name: 'ZZ Fund ' + i, invested: 1000, current_value: 1000 + i}], 'seed');
      await maSaveManual('CMS-ZZB' + i, 'NJ', 'MF', 'sip', [{security_name: 'ZZ Fund ' + i, identifier: 'F' + i, sip_amount: 500, monthly_amount: 500, live: true, status: 'Active'}], 'seed');
    }
  }, N);
  const lines = () => t.eval(() => ({
    h: (DB.platformHoldings || []).filter(h=>h.source === 'multiasset' && /^CMS-ZZB/.test(h.clientId)).map(h=>({id: h.id, c: h.clientId, gone: !!h.deletedAt, stale: !!h.maStale, cur: h.current})),
    s: (DB.platformSips || []).filter(h=>h.source === 'multiasset' && /^CMS-ZZB/.test(h.clientId)).map(h=>({id: h.id, c: h.clientId, gone: !!h.deletedAt, stale: !!h.maStale})),
    asked: window._asked.slice()}));
  let before;

  await t.step(N + ' clients, one AUM and one SIP line each', async () => {
    before = await lines();
    if(before.h.filter(x=>!x.gone).length !== N || before.s.filter(x=>!x.gone).length !== N) throw new Error(JSON.stringify([before.h.length, before.s.length]));
    return N + ' + ' + N + ' lines';
  });

  await t.step('a line whose key changed (an older key format) keeps its id on a full rebuild', async () => {
    const r = await t.eval(async () => {
      const h = DB.platformHoldings.find(x=>x.clientId === 'CMS-ZZB1' && x.source === 'multiasset');
      h.key = 'ma|old-format|' + h.clientId; await save('platformHoldings');
      const id = h.id;
      await maSyncCrm();
      const now = DB.platformHoldings.filter(x=>x.clientId === 'CMS-ZZB1' && x.source === 'multiasset' && !x.deletedAt);
      return {id, now: now.map(x=>x.id), key: now[0] && now[0].key, asked: window._asked.slice()};
    });
    if(r.asked.length || r.now.length !== 1 || r.now[0] !== r.id || /old-format/.test(r.key)) throw new Error(JSON.stringify(r));
    return 'same id, new key';
  });

  await t.step('every client\'s uploads removed at once (Import Management): lines set aside, none deleted, nothing asked', async () => {
    await t.eval(async () => {
      const ids = maUploads().filter(u=>/^ZZ BULK /.test(u.clientName || '') || /^CMS-ZZB/.test(u.clientId || '')).map(u=>u.id);
      await imRemoveUploads(ids, 'ZZ bulk');
    });
    const r = await lines();
    if(r.asked.length) throw new Error('asked: ' + r.asked.join(' | '));
    const ids = x => x.map(y=>y.id).sort().join();
    if(ids(r.h) !== ids(before.h) || ids(r.s) !== ids(before.s)) throw new Error('records were deleted: ' + r.h.length + '/' + r.s.length);
    if(r.h.some(x=>!x.gone || !x.stale) || r.s.some(x=>!x.gone || !x.stale)) throw new Error('a line still counted');
    const shown = await t.eval(() => (DB.clients.filter(c=>/^CMS-ZZB/.test(c.id)).map(c=>clientBookAum(c)).reduce((a, b)=>a + b, 0)));
    if(shown) throw new Error('still counted in book AUM: ' + shown);
    return r.h.length + ' AUM + ' + r.s.length + ' SIP lines set aside; book AUM 0; no prompt';
  });

  await t.step('the server still holds every record, set aside', async () => {
    const r = await t.eval(async () => { const res = await fetch('/api/storage/platformHoldings', {headers: apiHeaders()}); const j = await res.json();
      const v = JSON.parse(j.value || '[]').filter(h=>/^CMS-ZZB/.test(h.clientId || '') && h.source === 'multiasset');
      return {n: v.length, live: v.filter(h=>!h.deletedAt).length}; });
    if(r.n !== N || r.live) throw new Error(JSON.stringify(r));
    return r.n + ' on the server, 0 counted';
  });

  await t.step('a client uploaded again: the same line comes back, same id', async () => {
    const r = await t.eval(async () => {
      const was = DB.platformHoldings.find(x=>x.clientId === 'CMS-ZZB2' && x.source === 'multiasset');
      await maSaveManual('CMS-ZZB2', 'NJ', 'MF', 'aum', [{security_name: 'ZZ Fund 2', invested: 1000, current_value: 9000}], 'again');
      const now = DB.platformHoldings.filter(x=>x.clientId === 'CMS-ZZB2' && x.source === 'multiasset' && !x.deletedAt);
      return {was: was.id, now: now.map(x=>x.id + '|' + x.current + '|' + !!x.maStale)};
    });
    if(r.now.length !== 1 || r.now[0] !== r.was + '|9000|false') throw new Error(JSON.stringify(r));
    return 'revived: ' + r.now[0];
  });

  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
