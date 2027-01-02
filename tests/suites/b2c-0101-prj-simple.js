/* 01-01-2027 — remove_Auto.docx, Projects part. Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  let I;
  await t.step('ZZ clients, members and a conditional project created through the form', async () => {
    I = await t.eval(async ()=>{
      const now = new Date().toISOString(), br = (DB.config.branches || [])[0] || '';
      const mk = (n, extra) => { const c = Object.assign({id: uid('CMS'), cmsName: n, rmName: currentUser, branch: br, clientCategory: 'ZZPlat', createdAt: now, createdBy: currentUser}, extra || {}); initState('CMS', c); DB.clients.push(c); return c; };
      const a = mk('ZZ PS Alpha', {pan: 'ZZPSA1111A'}), b = mk('ZZ PS Beta', {pan: 'ZZPSB2222B'}); await save('clients');
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE);
      const m = {id: uid('USR'), name: 'ZZ PS Member', email: 'zzpsmember@finowise.test', role, status: 'Active', branch: br, perms: {Projects: {view: 1}}, adminFlags: {}, createdAt: now, documents: [], notes: []};
      DB.team.push(m); await save('team');
      openProjectForm(); await new Promise(z=>setTimeout(z, 80));
      const body = document.getElementById('modalBody');
      const labels = Array.from(body.querySelectorAll('label')).map(l=>l.textContent.trim());
      document.getElementById('f_prjName').value = 'ZZ PS Platinum check';
      document.getElementById('f_prjStart').value = '2027-01-01'; document.getElementById('f_prjEnd').value = '2027-01-31';
      const indiv = document.querySelector('input[name=prjMem][value=individuals]'); indiv.checked = true; indiv.dispatchEvent(new Event('change', {bubbles: true}));
      await new Promise(z=>setTimeout(z, 50));
      const mb = Array.from(document.getElementById('f_prjMemIds').options).find(o=>o.value === m.id);
      if(mb) mb.selected = true;
      const cond = document.querySelector('input[name=prjCli][value=conditional]'); cond.checked = true; cond.dispatchEvent(new Event('change', {bubbles: true}));
      await new Promise(z=>setTimeout(z, 50));
      window._prjCond = [{field: 'clientCategory', cmp: 'eq', value: 'ZZPlat'}]; prjSelUi();
      await saveProject('');
      const p = DB.projects.find(x=>x.name === 'ZZ PS Platinum check');
      return {labels, p: p && p.id, owner: p && p.owner, me: currentUser, member: m.id, memberPicked: !!mb, a: a.id, b: b.id, n: p ? prjClientsOf(p).length : 0};
    });
    const gone = ['Auto-reflect from client field', 'Plan (detailed)', 'Scope', 'Reference', 'Owner', 'Assign to'].filter(l=>I.labels.includes(l));
    if(gone.length || !I.p || I.owner !== I.me || I.n !== 2) throw new Error(JSON.stringify({gone, I}));
    return 'form has no Auto-reflect / Plan / Scope / Reference / Owner / Assign to · owner = creator · 2 clients picked by the condition';
  });
  await t.step('the project header: owner, assigned members, the client condition; no Scope / Reference; one card only', async () => {
    const r = await t.eval(async I=>{
      projectDetailId = I.p; navigate('projects');
      const cells = Array.from(document.querySelectorAll('.prj-headcard .prj-metacell')).map(c=>[c.querySelector('label').textContent, c.querySelector('div').textContent.trim()]);
      return {cells, dash: !!document.getElementById('prjDashboard'), check: !!document.getElementById('prjChecklist'), addCol: !!document.querySelector('#prjChecklist #prjAddCol'),
        cond: (document.getElementById('prjCondition') || {}).textContent || ''};
    }, I);
    const get = l => (r.cells.find(c=>c[0] === l) || [])[1];
    if(r.cells.some(c=>c[0] === 'Scope' || c[0] === 'Reference') || r.cells.some(c=>c[1] === '—') || !get('Owner') || get('Assigned to') !== 'ZZ PS Member') throw new Error(JSON.stringify(r.cells));
    if(!/Client Category/.test(r.cond) || !/ZZPlat/.test(r.cond) || !/2 clients/.test(r.cond) || r.dash || !r.check || !r.addCol) throw new Error(JSON.stringify(r));
    return 'Owner ' + get('Owner') + ' · Assigned to ' + get('Assigned to') + ' · "' + r.cond.replace(/\s+/g, ' ').trim().slice(0, 90) + '…"';
  });
  await t.step('Add Column: tick PAN and a column of our own → both added with Value + Yes/No; untick PAN → taken off', async () => {
    const r = await t.eval(async I=>{
      prjOpenColumnPicker(I.p);
      const noWeight = !document.getElementById('f_pcWeight') && !document.getElementById('f_pcValue');
      prjPickTick('client:pan', true);
      document.getElementById('prjPickOwn').value = 'ZZ Called'; prjPickOwn();
      const right = Array.from(document.querySelectorAll('#prjPickOn [data-on]')).map(x=>x.textContent.trim());
      await prjPickSave();
      const p = DB.projects.find(x=>x.id === I.p);
      const after = prjCols(p).map(c=>c.label + ':' + c.subs.join('+'));
      projectDetailId = I.p; navigate('projects');
      const sub = Array.from(document.querySelectorAll('#prjCheckTable thead tr:nth-child(2) th')).map(x=>x.textContent.trim());
      const pan = Array.from(document.querySelectorAll('#prjCheckTable .prj-cmsval')).map(x=>x.textContent.trim());   // read-only CMS value (01-01-2027)
      prjOpenColumnPicker(I.p); prjPickTick('client:pan', false); await prjPickSave();
      const left = prjCols(p).map(c=>c.label), hidden = prjCols(p, true).filter(c=>c.active === false).map(c=>c.label);
      return {noWeight, right, after, sub, pan, left, hidden};
    }, I);
    if(!r.noWeight || r.after.length !== 2 || !r.after.every(x=>/value\+yesno/.test(x)) || r.sub.join() !== 'Value,Yes / No,Value,Yes / No' || !r.pan.includes('ZZPSA1111A')) throw new Error(JSON.stringify(r));
    if(r.left.join() !== 'ZZ Called' || !/^PAN/.test(r.hidden.join())) throw new Error(JSON.stringify(r));
    return 'ticked: ' + r.right.join(', ') + ' → added · unticked PAN No. → taken off (values kept)';
  });
  await t.step('Yes / No are buttons; all columns Yes → the client is Done; No → back to Pending', async () => {
    await t.eval(async I=>{ prjOpenColumnPicker(I.p); prjPickTick('client:pan', true); await prjPickSave(); projectDetailId = I.p; navigate('projects'); }, I);
    const click = async (cid, yn, nth) => {
      await t.eval(({cid, yn, nth})=>{ const b = document.querySelectorAll(`#prjCheckTable tr[data-client="${cid}"] button.prj-ynb[data-yn="${yn}"]`)[nth]; b.click(); }, {cid, yn, nth}); await t.wait(350); };
    await click(I.a, 'Yes', 0);
    const one = await t.eval(a=>document.querySelector(`#prjCheckTable tr[data-client="${a}"] .badge`).textContent, I.a);
    await click(I.a, 'Yes', 1);
    const two = await t.eval(a=>({badge: document.querySelector(`#prjCheckTable tr[data-client="${a}"] .badge`).textContent, on: document.querySelectorAll(`#prjCheckTable tr[data-client="${a}"] .prj-ynb.on-yes`).length}), I.a);
    if(SHOT){ const el = await t.page.$('#prjChecklist'); await el.screenshot({path: SHOT + '/p3-checklist.png'}); const hc = await t.page.$('.prj-headcard'); await hc.screenshot({path: SHOT + '/p2-header.png'}); }
    await click(I.a, 'No', 0);
    const three = await t.eval(a=>document.querySelector(`#prjCheckTable tr[data-client="${a}"] .badge`).textContent, I.a);
    if(one !== 'Pending' || two.badge !== 'Done' || two.on !== 2 || three !== 'Pending') throw new Error(JSON.stringify({one, two, three}));
    return 'one Yes: Pending · both Yes: Done · one No: Pending';
  });
  if(SHOT) await t.step('shots: form and picker', async () => {
    await t.eval(()=>{ closeModal(); openProjectForm(); }); await t.wait(400);
    const m = await t.page.$('.modal'); await m.screenshot({path: SHOT + '/p1-form.png'});
    await t.eval(I=>{ closeModal(); prjOpenColumnPicker(I.p); }, I); await t.wait(400);
    const m2 = await t.page.$('.modal'); await m2.screenshot({path: SHOT + '/p4-picker.png'});
    await t.eval(()=>closeModal());
    return 'ok';
  });
});
