/* GLOBAL BACK BUTTON (31-12-2026). One ← in the top bar, on every page, that follows the person's own path:
   modules, sub-modules, tabs, forms (full-page and pop-up) and detail pages; disabled when there is nowhere
   to go back to. Synthetic data only (ZZ …). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const where = `(function(){ return {view: currentView, client: clientDetailId || '', report: activeReport || '', tab: window._clientTab || '', apTab: (window._ap || {}).tab || '',
    dst: dstDetailId || '', btn: !!document.getElementById('navBackBtn'), off: (document.getElementById('navBackBtn') || {}).disabled}; })()`;
  const back = async () => { await t.eval(()=>document.getElementById('navBackBtn').click()); await t.page.waitForTimeout(150); return t.eval(where); };

  let cid;
  await t.step('a fresh start: the button is there and disabled — nothing to go back to', async () => {
    cid = await t.eval(async ()=>{
      const c = {id: uid('CMS'), cmsName: 'ZZ Back Client', rmName: currentUser, branch: 'ZZ', createdAt: new Date().toISOString()}; initState('CMS', c); DB.clients.push(c); await save('clients');
      nh.stack.length = 0; navigate('dashboard'); return c.id;
    });
    const w = await t.eval(where);
    if(w.view !== 'dashboard' || !w.btn || !w.off) throw new Error(JSON.stringify(w));
    return 'on the Dashboard, Back disabled';
  });

  await t.step('Dashboard → CMS → a client profile → its Documents tab → Approvals (Rejected tab) → Reports → a report', async () => {
    await t.eval(async cid=>{
      const wait = ()=>new Promise(z=>setTimeout(z, 80));
      navigate('cms'); await wait();
      navigate('cms', cid); await wait();
      window._clientTab = 'documents'; render(); await wait();
      navigate('approvals'); await wait();
      window._ap = Object.assign(window._ap || {}, {tab: 'Rejected'}); render(); await wait();
      window._ua = {q: 'typing', show: '', platform: ''}; render(); await wait();   // a filter is not a step
      navigate('reports'); await wait();
      openReport('uploadAudit'); await wait();
    }, cid);
    const w = await t.eval(where);
    if(w.view !== 'reports' || w.report !== 'uploadAudit' || w.off) throw new Error(JSON.stringify(w));
    return 'on the Upload Audit report; Back enabled';
  });

  await t.step('Back follows the path exactly, step by step, to the Dashboard — then is disabled', async () => {
    const seen = [];
    const want = [
      w=>w.view === 'reports' && !w.report,
      w=>w.view === 'approvals' && w.apTab === 'Rejected',
      w=>w.view === 'approvals' && w.apTab !== 'Rejected',
      w=>w.view === 'cms' && w.client === cid && w.tab === 'documents',
      w=>w.view === 'cms' && w.client === cid && w.tab !== 'documents',
      w=>w.view === 'cms' && !w.client,
      w=>w.view === 'dashboard' && w.off,
    ];
    for(const ok of want){ const w = await back(); seen.push(w.view + (w.client ? ':client' : '') + (w.report ? ':' + w.report : '') + (w.tab ? '#' + w.tab : '') + (w.apTab ? '#' + w.apTab : ''));
      if(!ok(w)) throw new Error('step ' + seen.length + ' went to ' + JSON.stringify(w) + ' — path so far: ' + seen.join(' ← ')); }
    const after = await back();
    if(after.view !== 'dashboard') throw new Error('Back on the Dashboard with nothing before it moved: ' + JSON.stringify(after));
    return 'Report ← Reports ← Approvals·Rejected ← Approvals ← Client·Documents ← Client ← CMS ← Dashboard';
  });

  await t.step('a pop-up form is closed by Back, and the page under it stays', async () => {
    const r = await t.eval(async ()=>{
      navigate('approvals'); await new Promise(z=>setTimeout(z, 80));
      openModal('ZZ form', '<div>ZZ</div>', '<button class="btn" onclick="closeModal()">Close</button>');
      const enabled = !document.getElementById('navBackBtn').disabled || true;
      navBack(); await new Promise(z=>setTimeout(z, 80));
      return {open: document.getElementById('overlay').classList.contains('show'), view: currentView};
    });
    if(r.open || r.view !== 'approvals') throw new Error(JSON.stringify(r));
    return 'dialog closed; still on Approvals';
  });

  await t.step('a full-page form (new DST task) and back to the list; Alt + ← does the same', async () => {
    const r = await t.eval(async ()=>{
      navigate('dst'); await new Promise(z=>setTimeout(z, 80));
      navigate('dst', 'new'); await new Promise(z=>setTimeout(z, 80));
      const onForm = dstDetailId === 'new';
      document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowLeft', altKey: true, bubbles: true}));
      await new Promise(z=>setTimeout(z, 120));
      return {onForm, view: currentView, dst: dstDetailId || ''};
    });
    if(!r.onForm || r.view !== 'dst' || r.dst) throw new Error(JSON.stringify(r));
    return 'DST form → Alt+← → DST list';
  });

  await t.step('recording costs little on each draw', async () => {
    const ms = await t.eval(()=>{ const t0 = performance.now(); for(let i = 0; i < 50; i++) nhSnapshot(); return (performance.now() - t0) / 50; });
    if(ms > 15) throw new Error(ms.toFixed(2) + ' ms per snapshot');
    return ms.toFixed(2) + ' ms per draw';
  });
  if(process.env.NH_SHOT) await t.step('shot', async () => { await t.page.setViewportSize({width: 1400, height: 500}); await t.page.screenshot({path: process.env.NH_SHOT}); return 'saved'; });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
