/* 31-12-2026 — "why after delete mandate amount and duplicate it is not changes the amount, and give an option to
   clickable". Transaction Tracker: amounts typed wrong are left out of the Total Value (named on the card, correctable),
   big figures fit the card, and every card filters the list. Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const total = () => t.eval(()=>{ window._txnKpi = ''; navigate('transactions'); const e = document.getElementById('txnTotalValue');
    return {title: e.getAttribute('title'), num: e.querySelector('.num').innerText, warn: (e.querySelector('.txn-kpi-warn') || {}).innerText || ''}; });
  const rupees = s => Number(String(s).split('—')[0].replace(/[^0-9.]/g, ''));
  let I, base;
  await t.step('before: the Total Value as it stands', async () => {
    base = await total();
    return base.num;
  });
  await t.step('a client with a mandate row, a good row, a row with two figures typed in one box and an impossible figure', async () => {
    I = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const c = {id: uid('CMS'), cmsName: 'ZZ Tally Client', rmName: currentUser, branch: 'Varanasi', mandateAmount: '500000', createdAt: now};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const mk = (amount, x) => Object.assign({id: uid('TXN'), clientId: c.id, transactionType: 'Purchase', productCategory: 'Mutual Fund', amount,
        status: txnStartStatus(), initiatedDate: now.slice(0, 10), createdAt: now, createdBy: currentUser}, x || {});
      const good = mk('75000'), two = mk('50,000 / 1,00,000', {schemeName: 'ZZ Flexi'}), huge = mk('25000000000', {schemeName: 'ZZ Large'}),
        mandate = mk('500000', {sourceModule: 'CMS'});
      DB.transactions.push(good, two, huge, mandate); await save('transactions');
      return {good: good.id, two: two.id, huge: huge.id, mandate: mandate.id};
    });
    const now = await total();
    const added = rupees(now.title) - rupees(base.title);
    if(added !== 575000) throw new Error('the total should take only the good row and the mandate row (₹5,75,000), took ' + added);
    if(!/2 amounts to check/.test(now.warn)) throw new Error('warning: ' + now.warn);
    return 'Total Value up by ₹5,75,000 only; the card says "' + now.warn + '"';
  });
  await t.step('the warning opens just those two; the cards filter (stage, Actual Lumpsum), with Show all', async () => {
    const r = await t.eval(async (I)=>{
      document.querySelector('#txnTotalValue .txn-kpi-warn').click();
      await new Promise(z=>setTimeout(z, 100));
      const chip = document.getElementById('txnKpiChip').innerText;
      const ids = Array.from(document.querySelectorAll('#txnTable tbody tr')).map(tr=>tr.getAttribute('onclick') || '').join(' ');
      document.querySelector('[data-txn-kpi="stage:notStarted"]').click();
      await new Promise(z=>setTimeout(z, 100));
      const stageChip = document.getElementById('txnKpiChip').innerText;
      document.getElementById('txnActualLump').click();
      const lumpOn = document.getElementById('txnActualLump').classList.contains('on');
      document.querySelector('#txnKpiChip button').click();
      const cleared = !document.getElementById('txnKpiChip');
      return {chip, both: ids.indexOf(I.two) >= 0 && ids.indexOf(I.huge) >= 0, other: ids.indexOf(I.good) >= 0, stageChip, lumpOn, cleared};
    }, I);
    if(!/Amounts to check\s*· 2 transactions/.test(r.chip) || !r.both || r.other) throw new Error(JSON.stringify(r));
    if(!/Not Started/.test(r.stageChip) || !r.lumpOn || !r.cleared) throw new Error(JSON.stringify(r));
    return r.chip.replace(/\s+/g, ' ') + ' · Not Started card filters · Actual Lumpsum card on · Show all clears';
  });
  await t.step('Total Value opens what it is made of; the mandate row deleted from the check — the total drops by ₹5,00,000', async () => {
    const r = await t.eval(async (I)=>{
      txnTotalBreakdown();
      const modal = document.getElementById('modalBody').textContent;
      closeModal();
      const plan = txnDupPlan();
      const m = plan.items.find(x=>x.t.id === I.mandate) || {};
      const a = plan.items.find(x=>x.t.id === I.two) || {};
      window.confirm = () => true; window.alert = () => {};
      await txnDupDelete([I.mandate]);
      return {modal, mandateTicked: m.sel, mandateKind: m.kind, twoKind: a.kind};
    }, I);
    if(!/By stage/.test(r.modal) || !/The 10 largest/.test(r.modal) || !/2 amounts left out/.test(r.modal)) throw new Error(r.modal.slice(0, 400));
    if(r.mandateKind !== 'mandate' || !r.mandateTicked || r.twoKind !== 'amount') throw new Error(JSON.stringify(r));
    const now = await total();
    const added = rupees(now.title) - rupees(base.title);
    if(added !== 75000) throw new Error('after deleting the mandate row: ' + added);
    return 'breakdown shows stages, products, the 10 largest and the 2 left out · mandate row deleted → total down ₹5,00,000';
  });
  await t.step('correcting an amount puts it back in the total, with the old text kept in history', async () => {
    const r = await t.eval(async (I)=>{
      const ok = await txnFixAmount(I.two, '100000');
      const tx = DB.transactions.find(x=>x.id === I.two);
      const audit = (DB.auditLog || DB.audit || []).filter ? (DB.auditLog || DB.audit || []).filter(a=>a && a.recordId === I.two).map(a=>a.action || a.title).join(' | ') : '';
      return {ok, amount: tx.amount, from: tx.amountCorrectedFrom, problem: txnAmountProblem(tx), audit};
    }, I);
    if(!r.ok || r.amount !== '100000' || r.from !== '50,000 / 1,00,000' || r.problem) throw new Error(JSON.stringify(r));
    const now = await total();
    const added = rupees(now.title) - rupees(base.title);
    if(added !== 175000 || !/1 amount to check/.test(now.warn)) throw new Error('after the correction: ' + added + ' ' + now.warn);
    return 'corrected to ₹1,00,000 (was “50,000 / 1,00,000”) · total +₹1,00,000 · 1 left to check';
  });
  await t.step('a huge total fits the card in crores, full figure on hover', async () => {
    const r = await t.eval(()=>({cr: txnKpiMoney(2864719701267), small: txnKpiMoney(75000)}));
    if(!/Cr$/.test(r.cr) || /Cr/.test(r.small)) throw new Error(JSON.stringify(r));
    return r.cr + ' · ' + r.small;
  });
});
