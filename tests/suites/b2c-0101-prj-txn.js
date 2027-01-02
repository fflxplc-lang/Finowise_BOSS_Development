/* 01-01-2027 — (1) Projects: "remove category and type … why other value is not come … dropdown to select column";
   (2) Akash Seth: a Hybrid MF ₹11,93,768 in AUM that was never placed ("this is here but not placed transaction"),
   and a transaction that could not be found to delete. Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  let I;
  await t.step('a client with a nominee and no SIP, and a project on them', async () => {
    I = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const c = {id: uid('CMS'), cmsName: 'ZZ Seth Client', rmName: currentUser, branch: (DB.config.branches || [])[0] || '', firstNomineeName: 'ZZ Avinash', numberOfNominee: '1', createdAt: now, createdBy: currentUser};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const p = {id: uid('PRJ'), projectNo: nextProjectNo(), name: 'ZZ Nominee check', type: projectTypeLabel('clients'), category: 'Compliance', startDate: '2027-01-01', dueDate: '2027-01-31',
        owner: currentUser, status: 'Not Started', autoStatus: true, members: {mode: 'individuals', ids: []}, clientSel: {mode: 'individuals'}, createdAt: now, createdBy: currentUser,
        trackCols: [{id: uid('PCOL'), label: 'Nominee', source: 'manual', field: '', subs: ['value', 'yesno'], active: true}]};
      DB.projects.push(p); await save('projects');
      DB.projectClients.push({id: uid('PCL'), projectId: p.id, clientId: c.id, status: 'Pending', addedAt: now, addedBy: currentUser}); await save('projectClients');
      return {c: c.id, p: p.id};
    });
    return 'made';
  });
  await t.step('New Project: no Category or Type to fill; saved, it is a client checklist', async () => {
    const r = await t.eval(async ()=>{
      openProjectForm(); await new Promise(z=>setTimeout(z, 50));
      const body = document.getElementById('modalBody').textContent;
      const visible = ['f_prjCategory', 'f_prjType'].map(id=>{ const e = document.getElementById(id); return e ? e.type : 'none'; });
      document.getElementById('f_prjName').value = 'ZZ No category project';
      document.getElementById('f_prjStart').value = '2027-01-01'; document.getElementById('f_prjEnd').value = '2027-01-31';
      await saveProject('');
      const p = DB.projects.find(x=>x.name === 'ZZ No category project');
      return {labels: /Category \*|Type \*/.test(body), visible, type: p && projectTypeCode(p), cat: p && p.category, reflect: !!document.getElementById('f_prjReflect')};
    });
    if(r.labels || r.visible.some(x=>x !== 'hidden') || r.type !== 'clients' || !r.cat) throw new Error(JSON.stringify(r));
    return 'no Category / Type fields · saved as a client checklist in "' + r.cat + '"';
  });
  await t.step('the column is picked from a list; Nominee and SIP fill from the client (₹0 for no SIP); an older typed "Nominee" column fills too', async () => {
    const r = await t.eval(async I=>{
      projectDetailId = I.p; navigate('projects');
      const old = document.querySelector('#prjCheckTable .prj-cmsval'); const oldVal = old && old.textContent.trim();
      prjOpenColumnPicker(I.p);
      const opts = Array.from(document.querySelectorAll('#prjPickAll input[type=checkbox]')).map(x=>x.getAttribute('data-key'));
      prjPickTick('client:__sip', true);
      const right = document.getElementById('prjPickOn').textContent;
      await prjPickSave();
      projectDetailId = I.p; navigate('projects');
      const vals = Array.from(document.querySelectorAll('#prjCheckTable .prj-cmsval')).map(i=>i.textContent.trim());
      const heads = Array.from(document.querySelectorAll('#prjCheckTable thead tr:first-child th')).map(th=>th.textContent.trim());
      return {oldVal, opts: opts.slice(0, 5), right, vals, heads};
    }, I);
    if(r.oldVal !== 'ZZ Avinash') throw new Error('older Nominee column: ' + JSON.stringify(r));
    if(!/SIP/.test(r.right) || !r.vals.includes('₹0') || !r.vals.includes('ZZ Avinash') || !r.opts.includes('client:__nominee')) throw new Error(JSON.stringify(r));
    if(SHOT){ await new Promise(z=>setTimeout(z, 400)); const el = await t.page.$('#prjChecklist'); await el.screenshot({path: SHOT + '/x1-prj.png'}); }
    return 'picked SIP from the list · SIP → ₹0 · Nominee → ZZ Avinash (old column too) · columns: ' + r.heads.join(' | ');
  });
  await t.step('a plan transaction cannot be set to Completed by hand from the edit form', async () => {
    const r = await t.eval(async I=>{
      const now = new Date().toISOString();
      const tx = {id: uid('TXN'), clientId: I.c, transactionType: 'Purchase', productCategory: 'Hybrid MF', amount: '1193768', status: txnStartStatus(), sourceModule: 'CMS', initiatedDate: now.slice(0, 10), createdAt: now, createdBy: currentUser};
      DB.transactions.push(tx); await save('transactions');
      const msgs = []; const a = window.alert; window.alert = m => msgs.push(String(m));
      openTransactionForm(tx.id);
      const sel = document.getElementById('f_status') || document.querySelector('#modalBody select[id$="status"]');
      if(sel){ sel.value = txnDoneStatus(); }
      await saveTransaction(tx.id);
      window.alert = a; closeModal();
      return {id: tx.id, status: DB.transactions.find(x=>x.id === tx.id).status, msg: msgs[0] || '', aum: clientAum(recById(DB.clients, I.c)), found: !!sel};
    }, I);
    if(!r.found || r.status !== await t.eval(()=>txnStartStatus()) || !/Mark units allotted/.test(r.msg) || r.aum !== 0) throw new Error(JSON.stringify(r));
    I.tx = r.id;
    return 'refused: "' + r.msg.slice(0, 70) + '…" · AUM stays ₹0';
  });
  await t.step('one already marked Completed by hand: flagged on its card, the check and the portfolio; Set back takes it out of AUM', async () => {
    if(SHOT) await t.eval(()=>{ window._zzShot = true; });
    let r = await t.eval(async I=>{
      const tx = DB.transactions.find(x=>x.id === I.tx); tx.status = txnDoneStatus(); await save('transactions');   // as it is on file today
      const c = recById(DB.clients, I.c), before = clientAum(c);
      window._txnKpi = ''; window._txnQ = ''; navigate('transactions');
      const flag = !!document.querySelector('[data-txn-np="' + I.tx + '"]');
      const inCheck = txnDupPlan().items.some(x=>x.t.id === I.tx && x.kind === 'status');
      navigate('cms', I.c); if(typeof cpTab !== 'undefined') {}
      const port = cpPortfolio(c);
      const listed = port.indexOf(I.tx) >= 0 && /never placed/.test(port) && /Delete/.test(port);
      window.confirm = () => true;
      window._zzPort = port;
      if(window._zzShot) return {before, flag, inCheck, listed};
      const ok = await txnResetStatus(I.tx);
      return {before, flag, inCheck, listed, ok, after: clientAum(c), status: tx.status, from: tx.statusResetFrom};
    }, I);
    if(SHOT){
      await t.eval(()=>{ window._txnKpi = ''; window._txnQ = 'ZZ Seth'; txnView = 'board'; navigate('transactions'); });
      await new Promise(z=>setTimeout(z, 500));
      const card = await t.page.$('[data-txn-np="' + I.tx + '"]'); const cb = await (await card.evaluateHandle(e=>e.closest('.txn-card'))).asElement();
      await cb.screenshot({path: SHOT + '/x2-card.png'});
      await t.eval(()=>{ window._txnQ = ''; document.getElementById('content').innerHTML = '<div style="padding:20px;max-width:1000px">' + window._zzPort + '</div>'; });
      await new Promise(z=>setTimeout(z, 300));
      await t.page.screenshot({path: SHOT + '/x3-portfolio.png', clip: {x: 230, y: 40, width: 1100, height: 330}});
      r = Object.assign(r, await t.eval(async I=>{ window._zzShot = false; window.confirm = () => true; const ok = await txnResetStatus(I.tx); const tx = DB.transactions.find(x=>x.id === I.tx);
        return {ok, after: clientAum(recById(DB.clients, I.c)), status: tx.status, from: tx.statusResetFrom}; }, I));
    }
    if(r.before !== 1193768 || !r.flag || !r.inCheck || !r.listed || !r.ok || r.after !== 0 || r.from !== 'Completed') throw new Error(JSON.stringify(r));
    return 'AUM ₹11,93,768 → ₹0 after Set back · flagged on the card, in the check and on the portfolio row (with Open / Delete)';
  });
  await t.step('deleting a consent’s Main takes its transactions with it; restoring brings them back; one left behind earlier shows on the board', async () => {
    const r = await t.eval(async I=>{
      const now = new Date().toISOString();
      const main = {id: uid('TXN'), clientId: I.c, txnRollup: true, transactionType: 'Purchase', amount: '0', status: txnStartStatus(), createdAt: now};
      const k1 = {id: uid('TXN'), clientId: I.c, mainTransactionId: main.id, transactionType: 'Purchase', productCategory: 'Equity MF', amount: '100000', status: txnStartStatus(), createdAt: now};
      const k2 = {id: uid('TXN'), clientId: I.c, mainTransactionId: 'TXN-GONE-ZZ', transactionType: 'Purchase', productCategory: 'Debt MF', amount: '5000', status: txnStartStatus(), createdAt: now};
      DB.transactions.push(main, k1, k2); await save('transactions');
      window.confirm = () => true;
      const needs = deleteNeedsApproval;
      deleteNeedsApproval = () => false;
      try { await softDeleteRecord('Transactions', main.id); } finally { deleteNeedsApproval = needs; }
      const gone = !!DB.transactions.find(x=>x.id === k1.id).deletedAt;
      await restoreRecord('Transactions', main.id);
      const back = !DB.transactions.find(x=>x.id === k1.id).deletedAt;
      window._txnKpi = ''; txnView = 'list'; navigate('transactions');
      const orphanShown = document.getElementById('content').innerHTML.indexOf(k2.id) >= 0 || Array.from(document.querySelectorAll('#txnTable tbody tr')).some(tr=>(tr.getAttribute('onclick') || '').indexOf(k2.id) >= 0);
      const inCheck = txnDupPlan().items.some(x=>x.t.id === k2.id && x.kind === 'orphan');
      txnView = 'board';
      return {gone, back, orphanShown, inCheck};
    }, I);
    if(!r.gone || !r.back || !r.orphanShown || !r.inCheck) throw new Error(JSON.stringify(r));
    return 'child deleted with its Main, restored with it · a child whose Main is gone is listed and in the check';
  });
  await t.step('all clients at once: the Total Value card names them, clicking lists them, one button sets them all back', async () => {
    const r = await t.eval(async I=>{
      const now = new Date().toISOString();
      const c2 = {id: uid('CMS'), cmsName: 'ZZ Bulk Client', rmName: currentUser, createdAt: now}; initState('CMS', c2); DB.clients.push(c2); await save('clients');
      const mk = (cid, amt) => ({id: uid('TXN'), clientId: cid, transactionType: 'Purchase', productCategory: 'Hybrid MF', amount: amt, status: txnDoneStatus(), createdAt: now});
      const list = [mk(I.c, '200000'), mk(c2.id, '300000'), mk(c2.id, '50000')];
      const placed = Object.assign(mk(c2.id, '70000'), {placedAt: now, allottedAt: now});   // a real one: untouched
      DB.transactions.push(...list, placed); await save('transactions');
      window._txnKpi = ''; window._txnQ = ''; navigate('transactions');
      const warn = (document.getElementById('txnDoneNPWarn') || {}).innerText || '';
      document.getElementById('txnDoneNPWarn').click();
      const chip = document.getElementById('txnKpiChip').innerText;
      const inCheck = (txnOpenDupCheck(), !!document.getElementById('txnDupResetAll')); closeModal();
      window._txnKpi = 'doneNotPlaced'; navigate('transactions');
      window.confirm = () => true; window.alert = () => {};
      document.getElementById('txnResetAllBtn').click();
      await new Promise(z=>setTimeout(z, 400));
      return {warn, chip, inCheck, left: DB.transactions.filter(t=>txnDoneNotPlaced(t)).length, placed: DB.transactions.find(x=>x.id === placed.id).status,
        aum2: clientAum(c2), from: list.map(t=>DB.transactions.find(x=>x.id === t.id).statusResetFrom)};
    }, I);
    if(!/3 marked Completed, never placed/.test(r.warn) || !/Completed, never placed\s*· 3 transactions/.test(r.chip) || !/Set all 3 back/.test(r.chip) || !r.inCheck) throw new Error(JSON.stringify(r));
    if(r.left !== 0 || r.placed !== 'Completed' || r.aum2 !== 70000 || r.from.some(x=>x !== 'Completed')) throw new Error(JSON.stringify(r));
    return r.warn + ' → listed → all 3 set back · the allotted one stays Completed · AUM keeps only the real ₹70,000';
  });
});
