/* 01-01-2027 — Projects client checklist, round 2: CMS values read-only and named (RM Name), Yes/No recorded on the
   client's CMS, one row per client (no duplicates after Remove), Remove only for the creator, the creator deletes
   their own project with no approval, status + advanced filters, Modified by, remarks by members, column order;
   DBT Created By. Synthetic ZZ data. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  const base = t.base;
  let ids;
  await t.step('ZZ people (Meera manages Arjun), two ZZ clients with RM Meera, a project with Arjun as member', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE) || 'Executive';
      const P = {Projects: {view: 1, edit: 1, create: 1}};
      const mk = (name, extra)=>Object.assign({id: uid('USR'), name, email: name.toLowerCase().replace(/\W/g, '') + '.zzpc@finowise.test', role, status: 'Active',
        adminFlags: {}, createdAt: now, documents: [], notes: [], branch: 'Varanasi', scope: 'own', perms: P}, extra);
      const meera = mk('ZZ PC Meera'), arjun = mk('ZZ PC Arjun', {parentUserId: meera.id, managerIds: [meera.id]});
      DB.team.push(meera, arjun); await save('team');
      const pw = {};
      for(const m of [meera, arjun]){
        const r = await syncMemberAccount(m); if(!r.ok) throw new Error(r.message);
        pw[m.id] = (await (await fetch('/api/users/' + encodeURIComponent(m.id) + '/password', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: '{}'})).json()).password;
      }
      const c1 = {id: uid('CLI'), cmsName: 'ZZ PC Client One', mobile: '9000000001', rmName: meera.id, branch: 'Varanasi', stage: 'Active', createdAt: now, createdBy: currentUser};
      const c2 = {id: uid('CLI'), cmsName: 'ZZ PC Client Two', mobile: '9000000002', rmName: meera.id, branch: 'Pune', stage: 'Active', createdAt: now, createdBy: currentUser};
      DB.clients.push(c1, c2); await save('clients');
      const p = {id: uid('PRJ'), projectNo: 'PRJ-ZZPC', name: 'ZZ PC Checklist', type: projectTypeLabel('clients'), status: 'Not Started', owner: currentUser, createdBy: currentUser, createdAt: now,
        members: {mode: 'individuals', ids: [arjun.id]}, clientSel: {mode: 'conditional', conditions: {op: 'AND', rules: [{field: 'cmsName', cmp: 'has', value: 'ZZ PC Client'}]}, dynamic: true}, trackCols: []};
      DB.projects.push(p); await save('projects');
      await prjSyncClients(p, 'test');
      for(const f of ['mobile', 'rmName']) await prjAddColumn(p.id, {source: 'client', field: f, label: f === 'rmName' ? 'RM Name' : 'Mobile', subs: ['value', 'yesno']});
      await prjAddColumn(p.id, {source: 'manual', label: 'ZZ Called', subs: ['value', 'yesno'], manualOnly: true});
      return {meera: meera.id, arjun: arjun.id, emails: {[meera.id]: meera.email, [arjun.id]: arjun.email}, pw, build: window.CRM_BUILD, p: p.id, c1: c1.id, c2: c2.id};
    });
    return 'project ' + ids.p + ' · 2 clients · columns Mobile, RM Name, ZZ Called';
  });
  await t.step('CMS values are read-only; RM Name shows the name, not the user id', async () => {
    const r = await t.eval(async I=>{
      projectDetailId = I.p; navigate('projects'); await new Promise(z=>setTimeout(z, 250));
      const tr = document.querySelector('#prjCheckTable tr[data-client="' + I.c1 + '"]');
      const vals = Array.from(tr.querySelectorAll('.prj-cmsval')).map(x=>x.textContent.trim());
      const inputs = tr.querySelectorAll('input.prj-val').length;
      const typed = await prjSetCell(I.p, I.c1, DB.projects.find(p=>p.id === I.p).trackCols[0].id, 'value', '123');
      return {vals, inputs, typed};
    }, ids);
    if(r.vals.join('|') !== '9000000001|ZZ PC Meera' || r.inputs !== 1 || r.typed !== null) throw new Error(JSON.stringify(r));
    return 'Mobile 9000000001 · RM Name "ZZ PC Meera" (read-only) · only the project\'s own column takes typing';
  });
  await t.step('a Yes is recorded on the client’s CMS: its timeline, and a Projects tab on the client', async () => {
    const r = await t.eval(async I=>{
      window.alert = () => {};
      const p = DB.projects.find(x=>x.id === I.p), cols = prjCols(p);
      for(const c of cols) await prjSetCell(I.p, I.c1, c.id, 'yes', 'Yes');
      await new Promise(z=>setTimeout(z, 200));
      const audit = await (await fetch('/api/audit?module=CMS&recordId=' + encodeURIComponent(I.c1), {headers: apiHeaders()})).json().catch(()=>null);
      const rows = (audit && (audit.rows || audit.entries || audit)) || [];
      const local = (DB.auditLog || []).filter(a=>a.module === 'CMS' && a.recordId === I.c1 && /Project Checklist/.test(a.action));
      const tab = prjClientCmsTab(DB.clients.find(c=>c.id === I.c1));
      return {n: Array.isArray(rows) ? rows.filter(a=>/Project Checklist/.test(a.action || '')).length : 0, local: local.length, tab: /ZZ PC Checklist/.test(tab) && (tab.match(/prj-ynro yes/g) || []).length, done: projectChecklist(p).find(x=>x.client.id === I.c1).done};
    }, ids);
    if(!(r.n >= 3 || r.local >= 3) || r.tab !== 3 || !r.done) throw new Error(JSON.stringify(r));
    return 'client timeline entries ' + Math.max(r.n, r.local) + ' · CMS Projects tab shows 3 Yes · row Done';
  });
  await t.step('one row per client; Remove takes every copy off and the selection does not bring it back', async () => {
    const r = await t.eval(async I=>{
      window.confirm = () => true;
      const now = new Date().toISOString();
      DB.projectClients.push({id: uid('PCL'), projectId: I.p, clientId: I.c2, status: 'Pending', remark: '', addedAt: now, addedBy: currentUser});
      await save('projectClients');
      const p = DB.projects.find(x=>x.id === I.p);
      const listed = projectChecklist(p).filter(x=>x.client.id === I.c2).length;
      const row = projectChecklist(p).find(x=>x.client.id === I.c2).row;
      await removeChecklistClient(row.id);
      const after = projectChecklist(p).filter(x=>x.client.id === I.c2).length;
      const again = await prjSyncClients(p, 'dynamic, on opening');
      const ids2 = DB.projectClients.filter(x=>x.projectId === I.p && x.clientId === I.c1).map(x=>x.id);
      return {listed, after, again, left: projectChecklist(p).filter(x=>x.client.id === I.c2).length, ids2};
    }, ids);
    if(r.listed !== 1 || r.after !== 0 || r.again !== 0 || r.left !== 0 || r.ids2[0] !== 'PCL-' + ids.p + '-' + ids.c1) throw new Error(JSON.stringify(r));
    return 'a doubled client listed once · Remove → gone · the selection did not re-add it · selection rows have one id per client';
  });
  await t.step('an assigned member: no Remove, writes a remark; Modified by shows them', async () => {
    const r = await t.eval(async I=>{
      const me = currentUser; currentUser = I.arjun;
      try {
        navigate('projects'); await new Promise(z=>setTimeout(z, 200));
        const tr = document.querySelector('#prjCheckTable tr[data-client="' + I.c1 + '"]');
        const rm = tr.querySelectorAll('.prj-rm').length, remark = !!tr.querySelector('input.prj-remark');
        const row = projectChecklist(DB.projects.find(x=>x.id === I.p)).find(x=>x.client.id === I.c1).row;
        await setChecklistRemark(row.id, 'ZZ spoke to the client');
        await new Promise(z=>setTimeout(z, 150));
        const mod = document.querySelector('#prjCheckTable tr[data-client="' + I.c1 + '"] .prj-mod').textContent;
        return {rm, remark, mod, saved: row.remark, by: row.remarkBy};
      } finally { currentUser = me; }
    }, ids);
    if(r.rm !== 0 || !r.remark || !/ZZ PC Arjun/.test(r.mod) || r.saved !== 'ZZ spoke to the client' || r.by !== ids.arjun) throw new Error(JSON.stringify(r));
    return 'no Remove for Arjun · remark saved · Modified by "' + r.mod.trim().replace(/\s+/g, ' ') + '"';
  });
  await t.step('status filter and advanced filter (a column’s Yes / No, branch, RM, modified by)', async () => {
    const r = await t.eval(async I=>{
      const p = DB.projects.find(x=>x.id === I.p);
      DB.projectClients.push({id: uid('PCL'), projectId: I.p, clientId: I.c2, status: 'Pending', remark: '', addedAt: new Date().toISOString(), addedBy: currentUser}); await save('projectClients');
      navigate('projects'); await new Promise(z=>setTimeout(z, 200));
      const count = () => document.querySelectorAll('#prjCheckTable tbody tr[data-client]').length;
      const all = count();
      document.querySelector('#prjStatusFilter [data-st="done"]').click(); await new Promise(z=>setTimeout(z, 100));
      const done = count();
      document.querySelector('#prjStatusFilter [data-st="all"]').click(); await new Promise(z=>setTimeout(z, 100));
      document.getElementById('prjAfBtn').click(); await new Promise(z=>setTimeout(z, 100));
      const col = prjCols(p)[0].id;
      prjAfSet('col', 'blank', col); await new Promise(z=>setTimeout(z, 100));
      const blank = count(), who = Array.from(document.querySelectorAll('#prjCheckTable tbody tr[data-client]')).map(tr=>tr.dataset.client);
      prjAfClear(); prjAfSet('branch', 'Pune'); await new Promise(z=>setTimeout(z, 100));
      const pune = count();
      prjAfClear(); prjAfSet('by', I.arjun); await new Promise(z=>setTimeout(z, 100));
      const byA = count();
      prjAfClear(); prjAf().open = false; render();
      return {all, done, blank, who, pune, byA};
    }, ids).catch(async e=>{ throw e; });
    if(r.all !== 2 || r.done !== 1 || r.blank !== 1 || r.who[0] !== ids.c2 || r.pune !== 1 || r.byA !== 1) throw new Error(JSON.stringify(r));
    return 'All 2 · Done 1 · "Mobile: not marked" 1 · Branch Pune 1 · Modified by Arjun 1';
  });
  await t.step('column order: ▲ ▼ in Add Column reorder the checklist', async () => {
    const r = await t.eval(async I=>{
      const p = DB.projects.find(x=>x.id === I.p);
      const before = prjCols(p).map(c=>c.label);
      prjOpenColumnPicker(I.p); await new Promise(z=>setTimeout(z, 80));
      const last = document.querySelectorAll('#prjPickOn .prj-pickrow')[2];
      last.querySelector('[data-mv="up"]').click(); document.querySelectorAll('#prjPickOn .prj-pickrow')[1].querySelector('[data-mv="up"]').click();
      const shown = Array.from(document.querySelectorAll('#prjPickOn .prj-pickrow span:nth-child(2)')).map(s=>s.textContent);
      await prjPickSave(); await new Promise(z=>setTimeout(z, 150));
      const heads = Array.from(document.querySelectorAll('#prjCheckTable thead tr:first-child th[colspan]')).map(th=>th.textContent.replace('✎', '').trim());
      return {before, shown, after: prjCols(p).map(c=>c.label), heads};
    }, ids);
    if(r.after.join() !== 'ZZ Called,Mobile,RM Name' || r.heads.join() !== r.after.join()) throw new Error(JSON.stringify(r));
    return r.before.join(' · ') + ' → ' + r.after.join(' · ');
  });
  if(SHOT) await t.step('shots', async () => {
    await t.page.addStyleTag({content: '.hr-nudge-card{display:none!important}'});
    await t.eval(async I=>{ closeModal(); projectDetailId = I.p; navigate('projects'); prjAf().open = true; render(); await new Promise(z=>setTimeout(z, 250)); document.getElementById('prjChecklist').scrollIntoView(); }, ids);
    await t.wait(300); let el = await t.page.$('#prjChecklist'); await el.screenshot({path: SHOT + '/k1-checklist.png'});
    await t.eval(async I=>{ prjAf().open = false; prjOpenColumnPicker(I.p); }, ids); await t.wait(300);
    el = await t.page.$('.modal'); await el.screenshot({path: SHOT + '/k2-picker.png'});
    await t.eval(async I=>{ closeModal(); navigate('cms', I.c1); await new Promise(z=>setTimeout(z, 200)); window._clientTab = 'projects'; render(); }, ids);
    await t.wait(500); el = await t.page.$('[data-prj]'); if(!el) throw new Error('no Projects tab on the client'); await el.screenshot({path: SHOT + '/k3-cms-projects.png'});
    return 'ok';
  });
  /* ---- the server: the creator deletes their own project without approval; a member cannot delete someone else's ---- */
  const sessions = {};
  async function as(who){
    if(sessions[who]) return sessions[who];
    const r = await fetch(base + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'email=' + encodeURIComponent(ids.emails[who]) + '&password=' + encodeURIComponent(ids.pw[who])});
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    const own = 'Zz-' + who.slice(-6) + '-passw0rd!';
    await fetch(base + '/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify({password: own, confirm: own})});
    const api = async (method, path, body) => { const res = await fetch(base + path, {method, headers: Object.assign({'Content-Type': 'application/json', Cookie: cookie, 'X-CRM-Build': ids.build, 'X-CRM-Stamped': '1', 'X-Client-Id': 'zz-' + who}), body: body ? JSON.stringify(body) : undefined});
      let j = null; try { j = await res.json(); } catch(e){} return {status: res.status, body: j}; };
    return (sessions[who] = {api});
  }
  const adminList = key => t.eval(async key=>JSON.parse((await (await fetch('/api/storage/' + key, {headers: apiHeaders()})).json()).value || '[]'), key);
  await t.step('server: Arjun (deletes need his manager’s approval) deletes his own project at once; not the project he is only a member of', async () => {
    const A = await as(ids.arjun), now = new Date().toISOString();
    const mine = {id: 'PRJ-ZZPCMINE', name: 'ZZ PC Arjun own', owner: ids.arjun, createdBy: ids.arjun, createdAt: now, status: 'Not Started', members: {mode: 'individuals', ids: []}};
    await A.api('PUT', '/api/storage/projects', {patch: {kind: 'rows', adds: [mine], changes: [], removed: []}});
    await A.api('PUT', '/api/storage/projects', {patch: {kind: 'rows', adds: [], changes: [{id: mine.id, set: {deletedAt: now, deletedBy: ids.arjun}}], removed: []}});
    await A.api('PUT', '/api/storage/projects', {patch: {kind: 'rows', adds: [], changes: [{id: ids.p, set: {deletedAt: now, deletedBy: ids.arjun}}], removed: []}});
    const L = await adminList('projects');
    const a = L.find(x=>x.id === mine.id), b = L.find(x=>x.id === ids.p);
    if(!a || !a.deletedAt || !b || b.deletedAt) throw new Error(JSON.stringify({a: a && a.deletedAt, b: b && b.deletedAt}));
    return 'own project deleted without approval · the admin’s project untouched';
  });
  await t.step('DBT list has a Created By column with the creator’s name', async () => {
    const r = await t.eval(async I=>{
      const now = new Date().toISOString();
      DB.businessEntries.push({id: uid('DBT'), clientId: I.c1, dbtType: 'Investment', productCategory: 'Mutual Fund', transactionType: 'SIP', amount: 5000, status: 'Not Started', loggedDate: now.slice(0, 10), createdAt: now, createdBy: I.meera, remarks: 'ZZ PC dbt'});
      await save('businessEntries');
      navigate('business'); await new Promise(z=>setTimeout(z, 250));
      const ths = Array.from(document.querySelectorAll('#content th')).map(th=>th.textContent.trim());
      const cells = Array.from(document.querySelectorAll('#content td[data-col="createdBy"]')).map(td=>td.textContent.trim());
      return {has: ths.indexOf('Created By') >= 0, named: cells.indexOf('ZZ PC Meera') >= 0, n: cells.length};
    }, ids);
    if(!r.has || !r.named) throw new Error(JSON.stringify(r));
    return 'Created By column · "ZZ PC Meera" shown';
  });
});
