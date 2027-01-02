/* 31-12-2026 — Reported: delete requests rejected on the Approvals page, yet the clients stayed out of the CMS
   list and its search (the client page still opened by its id). Cause: the decision took the "hidden while it
   waits" mark off the deciding browser's own copy of the record; a copy that never carried the mark (loaded
   before the request was made) sent nothing, and the client stayed hidden on the server. The server now settles
   a decided request itself (settleDeleteDecisions in server.js). Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const base = t.base;
  let ids;
  await t.step('Arjun (reports to Meera) with CMS delete permission; four of his clients', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE) || 'Executive';
      const mk = (name, extra)=>Object.assign({id: uid('USR'), name, email: name.toLowerCase().split(' ')[0] + '.zz3112d@finowise.test', role, status: 'Active',
        adminFlags: {}, createdAt: now, documents: [], notes: [], branch: 'Varanasi'}, extra);
      const meera = mk('Meera ZZ', {scope: 'team', perms: {CMS: {view: 1, edit: 1, create: 1, delete: 1}}});
      const arjun = mk('Arjun ZZ', {scope: 'own', parentUserId: meera.id, managerIds: [meera.id], perms: {CMS: {view: 1, edit: 1, create: 1, delete: 1}}});
      DB.team.push(meera, arjun); await save('team');
      const pw = {};
      for(const m of [meera, arjun]){
        const r = await syncMemberAccount(m); if(!r.ok) throw new Error(r.message);
        pw[m.id] = (await (await fetch('/api/users/' + encodeURIComponent(m.id) + '/password', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: '{}'})).json()).password;
      }
      const cl = ['ZZ SHOBHANA REJECTCASE', 'ZZ VITTHAL REJECTCASE', 'ZZ APPROVED CASE', 'ZZ STILL WAITING'].map(n=>{
        const c = {id: uid('CMS'), cmsName: n, rmName: arjun.id, branch: 'Varanasi', createdAt: now, createdBy: arjun.id}; initState('CMS', c); DB.clients.push(c); return c.id; });
      await save('clients');
      return {meera: meera.id, arjun: arjun.id, emails: {[meera.id]: meera.email, [arjun.id]: arjun.email}, pw, build: window.CRM_BUILD, clients: cl};
    });
    return 'Meera · Arjun · 4 clients';
  });
  async function as(who){
    const r = await fetch(base + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'email=' + encodeURIComponent(ids.emails[who]) + '&password=' + encodeURIComponent(ids.pw[who])});
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    if(!cookie) throw new Error('could not sign in (' + r.status + ')');
    const own = 'Zz-' + who.slice(-6) + '-passw0rd!';
    await fetch(base + '/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify({password: own, confirm: own})});
    return async (method, path, body) => {
      const res = await fetch(base + path, {method, headers: Object.assign({'Content-Type': 'application/json', Cookie: cookie, 'X-CRM-Build': ids.build, 'X-CRM-Stamped': '1', 'X-Client-Id': 'zz-' + who}), body: body ? JSON.stringify(body) : undefined});
      let j = null; try { j = await res.json(); } catch(e){}
      return {status: res.status, body: j};
    };
  }
  const server = () => t.eval(async ()=>JSON.parse((await (await fetch('/api/storage/clients', {headers: apiHeaders()})).json()).value || '[]'));
  const wait = ms => new Promise(z=>setTimeout(z, ms));
  let reqs;
  await t.step('Arjun asks (from his own browser) to delete all four: hidden on the server; this browser never saw the mark', async () => {
    const A = await as(ids.arjun);
    const now = new Date().toISOString();
    reqs = ids.clients.map((cid, i)=>({id: 'DRQ-ZZ3112' + i, module: 'CMS', dbKey: 'clients', recordId: cid, label: 'ZZ', kind: 'record', requestedBy: ids.arjun, at: now, approvers: [ids.meera], status: 'Pending', reason: ''}));
    await A('PUT', '/api/storage/deleteRequests', {patch: {kind: 'rows', adds: reqs, changes: [], removed: []}});
    const res = await A('PUT', '/api/storage/clients', {patch: {kind: 'rows', adds: [], removed: [],
      changes: reqs.map(q=>({id: q.recordId, set: {deleteRequestId: q.id, deletedAt: now, deletedBy: ids.arjun, deleteHiddenAt: now}}))}});
    const s = await server();
    const hidden = ids.clients.filter(id=>(s.find(c=>c.id === id) || {}).deleteHiddenAt).length;
    if(hidden !== 4) throw new Error('hidden on the server: ' + hidden + ' ' + JSON.stringify(res.body && res.body.denied));
    /* the approver's page as it was when it loaded: requests known, the client rows without the mark */
    const local = await t.eval(async (I)=>{
      const fresh = JSON.parse((await (await fetch('/api/storage/deleteRequests', {headers: apiHeaders()})).json()).value || '[]');
      DB.deleteRequests = fresh;
      I.clients.forEach(id=>{ const c = DB.clients.find(x=>x.id === id); delete c.deletedAt; delete c.deleteHiddenAt; delete c.deleteRequestId; delete c.deletedBy; });
      return I.clients.filter(id=>!(DB.clients.find(x=>x.id === id) || {}).deletedAt).length;
    }, ids);
    return 'hidden on the server: 4 · the approver\'s copy shows ' + local + ' unmarked';
  });
  await t.step('rejected in one batch from the Approvals page (two), approved (one), one left waiting', async () => {
    await t.eval(async (R)=>{
      await decideDeleteRequests([R[0].id, R[1].id], false, 'ZZ keep these');
      await decideDeleteRequest(R[2].id, true, {note: ''});
    }, reqs);
    await wait(6000);
    const s = await server(), g = id => s.find(c=>c.id === id) || {};
    const [r1, r2, ap, wt] = ids.clients.map(g);
    if(r1.deletedAt || r1.deleteHiddenAt || r1.deleteRequestId || r2.deletedAt || r2.deleteHiddenAt) throw new Error('rejected still hidden: ' + JSON.stringify([r1, r2]));
    if(!ap.deletedAt || ap.deleteHiddenAt || ap.deleteRequestId || !ap.deleteApprovedBy) throw new Error('approved not settled: ' + JSON.stringify(ap));
    if(!wt.deletedAt || !wt.deleteHiddenAt) throw new Error('the waiting one was touched: ' + JSON.stringify(wt));
    return 'rejected: back on the server · approved: deleted, for the Recycle Bin · waiting: still hidden';
  });
  await t.step('CMS search finds the rejected clients again (after the live update reaches the page)', async () => {
    const r = await t.eval(async ()=>{
      for(let i = 0; i < 40 && DB.clients.filter(c=>/REJECTCASE/.test(c.cmsName) && c.deletedAt).length; i++) await new Promise(z=>setTimeout(z, 250));
      if(typeof reloadStoreFromServer === 'function') await reloadStoreFromServer('clients');
      window._cmsSearch = 'REJECTCASE'; window._cmsView = ''; navigate('cms'); await new Promise(z=>setTimeout(z, 300));
      const txt = document.getElementById('content').innerText;
      window._cmsSearch = 'ZZ APPROVED CASE'; render(); await new Promise(z=>setTimeout(z, 200));
      const txt2 = document.getElementById('content').innerText;
      window._cmsSearch = ''; render();
      return {shob: /ZZ SHOBHANA REJECTCASE/.test(txt), vit: /ZZ VITTHAL REJECTCASE/.test(txt), approved: /ZZ APPROVED CASE/.test(txt2.replace(/Searches[^\n]*/, ''))};
    });
    if(!r.shob || !r.vit) throw new Error('not in the CMS search: ' + JSON.stringify(r));
    return 'both rejected clients listed in CMS';
  });
}, {expectConsole: [/409/]});
