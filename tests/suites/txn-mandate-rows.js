/* TRANSACTION TRACKER: ROWS MADE FROM THE MANDATE AMOUNT (31-12-2026). Asked: the Total Value also comes from the
   mandate amount — delete those, a mandate amount is not a transaction. The old Mandate Approved made a Purchase of
   the mandate amount (source CMS). The admin's Duplicate & mandate check now lists them ticked, lists any other
   transaction of exactly the mandate amount unticked, and Delete moves them to the Recycle Bin. Synthetic data (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let ids;
  await t.step('a client with a ₹10,00,000 mandate: the old mandate row, a same-amount order from elsewhere, and a real ₹15,000 order', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const c = {id: uid('CMS'), cmsName: 'ZZ Mandate Client', rmName: currentUser, createdAt: now, mandateId: 'ZZM1', mandateAmount: '1000000', mandateStatus: 'Approved'};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const mk = o => Object.assign({id: uid('TXN'), clientId: c.id, createdAt: now, initiatedDate: now.slice(0, 10)}, o);
      const old = mk({transactionType: 'Purchase', productCategory: 'Mutual Fund', amount: '1000000', status: 'Initiated', sourceModule: 'CMS'});
      const same = mk({transactionType: 'Purchase', productCategory: 'Mutual Fund', schemeName: 'ZZ Same Amount Fund', amount: '1000000', status: 'Initiated', sourceModule: 'Transactions'});
      const real = mk({transactionType: 'Purchase', productCategory: 'Mutual Fund', schemeName: 'ZZ Real Fund', amount: '15000', status: 'Initiated', sourceModule: 'Transactions'});
      DB.transactions.push(old, same, real); await save('transactions');
      return {c: c.id, old: old.id, same: same.id, real: real.id};
    });
    return 'made';
  });
  await t.step('the check lists the mandate row ticked, the same-amount row unticked, and not the real order', async () => {
    const r = await t.eval(I=>{ const p = txnDupPlan(); const f = id => p.items.find(x=>x.t.id === id);
      return {old: f(I.old) && [f(I.old).kind, f(I.old).sel], same: f(I.same) && [f(I.same).kind, f(I.same).sel], real: !!f(I.real), mandate: p.mandate}; }, ids);
    if(JSON.stringify(r.old) !== '["mandate",true]' || JSON.stringify(r.same) !== '["mandate",false]' || r.real) throw new Error(JSON.stringify(r));
    return 'old mandate row ticked; same-amount row to look at; ₹15,000 order not listed';
  });
  await t.step('from the tracker: open the check, "Tick only mandate-amount rows", Delete — Recycle Bin, Total Value drops by ₹10,00,000', async () => {
    const r = await t.eval(async I=>{
      window._txnQ = ''; txnDetailId = null; navigate('transactions'); await new Promise(z=>setTimeout(z, 150));
      const total = () => numVal(document.querySelector('.grid-kpi .kpi .num').textContent);
      const before = total(), btn = document.getElementById('txnDupBtn').textContent;
      document.getElementById('txnDupBtn').click(); await new Promise(z=>setTimeout(z, 150));
      document.getElementById('txnDupMandateOnly').click();
      // keep only the old row ticked: untick the same-amount one, which is for a person to look at
      const sameBox = document.querySelector('#txnDupTable input[value="' + I.same + '"]'); sameBox.checked = false;
      const ticked = [...document.querySelectorAll('#txnDupTable input:checked')].map(c=>c.value).filter(v=>[I.old, I.same, I.real].includes(v));
      await txnDupDelete([I.old]); await new Promise(z=>setTimeout(z, 150));
      const tx = id => DB.transactions.find(x=>x.id === id);
      return {btn, ticked, before, after: total(), oldDel: !!tx(I.old).deletedAt, sameDel: !!tx(I.same).deletedAt, realDel: !!tx(I.real).deletedAt};
    }, ids);
    if(!/mandate check/.test(r.btn) || JSON.stringify(r.ticked) !== JSON.stringify([ids.old]) || !r.oldDel || r.sameDel || r.realDel || Math.round(r.before - r.after) !== 1000000)
      throw new Error(JSON.stringify(r));
    return 'button "' + r.btn.trim() + '"; deleted the mandate row only; Total Value −₹10,00,000';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
