/* TRANSACTION TRACKER: REPEATED TRANSACTIONS AND THE TOTAL VALUE (29-12-2026). Asked: Total Value far too high,
   some transactions repeat — check, fix, and give an option to delete.
   Cause: an approved plan line with no stored id got a random one on every open; when that sheet could not be
   saved (the person may raise transactions but not edit the plan) the id was lost, the line's transactions were
   not found, and the plan was raised again — every open. Guarded: a lost id no longer raises anything twice; the
   admin Duplicate check finds the repeats left behind, keeps one per line, and deletes the rest to the Recycle Bin;
   the Total Value drops by exactly their amount; cards carry a Delete. Synthetic data only (ZZ). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  let ids;
  await t.step('an approved plan with two lines and no line ids: raised once', async () => {
    ids = await t.eval(async () => {
      const c = {id: uid('CMS'), cmsName: 'ZZ Txn Dup Client', rmName: currentUser, createdAt: new Date().toISOString(), createdBy: currentUser};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const rec = {id: uid('REC'), clientId: c.id, status: 'Client Accepted', clientDecision: 'Approved', productCategory: 'Mutual Fund', allocType: 'Purchase',
        schemes: [{schemeName: 'ZZ Dup Scheme One', amount: '139343', transactionType: 'Purchase', productCategory: 'Mutual Fund'},
                  {schemeName: 'ZZ Dup Scheme Two', amount: '50000', transactionType: 'Purchase', productCategory: 'Mutual Fund'}],
        createdAt: new Date().toISOString(), createdBy: currentUser};
      DB.recommendations.push(rec); await save('recommendations');
      await allocRaiseTransactions(rec);
      return {c: c.id, r: rec.id, n: DB.transactions.filter(x => x.recommendationId === rec.id && !x.deletedAt).length};
    });
    if(ids.n !== 2) throw new Error('raised ' + ids.n);
    return '2 transactions';
  });

  await t.step('the line ids are lost (sheet save refused) and the app opens again, twice: nothing raised again', async () => {
    const n = await t.eval(async ids => {
      for(let i = 0; i < 2; i++){
        const rec = DB.recommendations.find(x => x.id === ids.r);
        rec.schemes.forEach(l => { delete l.id; });          // what a refused save leaves on the next open
        await migrateConsentTransactions();
      }
      return DB.transactions.filter(x => x.recommendationId === ids.r && !x.deletedAt).length;
    }, ids);
    if(n !== 2) throw new Error('raised again: now ' + n);
    return 'still 2';
  });

  await t.step('the repeats the old behaviour left (same lines raised 3 more times, random lost ids) are found; Total Value includes them', async () => {
    const r = await t.eval(async ids => {
      const base = DB.transactions.filter(x => x.recommendationId === ids.r && !x.deletedAt);
      for(let k = 0; k < 3; k++) base.forEach(b => DB.transactions.push(Object.assign({}, b, {id: uid('TXN'), allocLineId: 'ALN-LOST-' + k + b.id, createdAt: new Date(Date.now() + 1000 * (k + 1)).toISOString()})));
      // a different client's genuine transaction of the same amount is not a repeat
      DB.transactions.push({id: uid('TXN'), clientId: DB.clients.find(x => x.id !== ids.c && !x.deletedAt).id, schemeName: 'ZZ Dup Scheme One', amount: '139343', transactionType: 'Purchase', createdAt: new Date().toISOString()});
      await save('transactions');
      const plan = txnDupPlan();
      const mine = plan.items.filter(x => x.t.recommendationId === ids.r);
      window._txnQ = ''; txnDetailId = null; navigate('transactions'); await new Promise(z => setTimeout(z, 150));
      return {repeats: mine.filter(x => x.kind === 'repeat').length, sel: mine.filter(x => x.sel).length, kept: [...new Set(mine.map(x => x.keep))].sort(),
        base: base.map(b => b.id).sort(), other: plan.items.some(x => x.t.clientId !== ids.c && x.kind === 'repeat' && /ZZ Dup/.test(x.t.schemeName || '')),
        btn: (document.getElementById('txnDupBtn') || {}).textContent || '', total: document.querySelector('.grid-kpi .kpi .num').textContent};
    }, ids);
    if(r.repeats !== 6 || r.sel !== 6 || JSON.stringify(r.kept) !== JSON.stringify(r.base) || r.other || !/check \(\d+\)/.test(r.btn))
      throw new Error(JSON.stringify(r));
    ids.totalBefore = r.total;
    return '6 repeats ticked, the 2 originals kept; another client’s same amount not flagged; button "' + r.btn + '"';
  });

  await t.step('Duplicate check → Delete ticked: the 6 go to the Recycle Bin (restorable), Total Value drops by their amount', async () => {
    const r = await t.eval(async ids => {
      const tot = () => txnBusinessOnly(DB.transactions.filter(x => !x.deletedAt)).reduce((s, x) => s + numVal(x.amount), 0);
      const before = tot();
      txnOpenDupCheck();
      const rows = document.querySelectorAll('#txnDupTable tbody tr').length;
      document.querySelectorAll('#txnDupTable input[type=checkbox]').forEach(c => { const tx = DB.transactions.find(x => x.id === c.value); c.checked = !!tx && tx.recommendationId === ids.r; });
      txnDupCount();
      await txnDupDelete();
      const mine = DB.transactions.filter(x => x.recommendationId === ids.r);
      return {rows, drop: before - tot(), live: mine.filter(x => !x.deletedAt).length, binned: mine.filter(x => x.deletedAt && x.deleteReason).length,
        again: txnDupPlan().items.filter(x => x.t.recommendationId === ids.r).length};
    }, ids);
    if(r.live !== 2 || r.binned !== 6 || r.drop !== 3 * (139343 + 50000) || r.again) throw new Error(JSON.stringify(r));
    return r.rows + ' listed; 6 deleted; total down ' + r.drop + '; nothing left to flag';
  });

  await t.step('each card has a Delete for whoever may delete transactions', async () => {
    const r = await t.eval(async ids => {
      window._txnQ = 'ZZ Txn Dup Client'; navigate('transactions'); await new Promise(z => setTimeout(z, 150));
      const n = document.querySelectorAll('[data-txn-del]').length; window._txnQ = ''; return n;
    }, ids);
    if(r < 1) throw new Error('no delete on the cards');
    return r + ' cards with 🗑';
  });

  await t.step('tidy up', async () => {
    await t.eval(async ids => {
      DB.transactions = DB.transactions.filter(x => x.recommendationId !== ids.r && !(x.schemeName === 'ZZ Dup Scheme One' && !x.recommendationId)); await save('transactions');
      DB.recommendations = DB.recommendations.filter(x => x.id !== ids.r); await save('recommendations');
      DB.clients = DB.clients.filter(x => x.id !== ids.c); await save('clients');
    }, ids);
    return 'done';
  });
});
