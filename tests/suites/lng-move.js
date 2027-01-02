/* MOVE TO LNG (29-12-2026). Asked: in Pending CMS → RMS tick several and Move to LNG; in a client's ⋯ menu the
   same. AUM 0 → moved at once; AUM > 0 → an ADMIN approves (not the manager), then it moves.
   Checked: the Pending list's ticks and button; the window says what happens to each; no AUM → an LNG lead (Not
   Qualified, owned by the RM, from the client) and the client off CMS but not deleted (not in the Recycle Bin,
   linked records untouched); AUM → waiting in Approvals for admins, moved on approve, kept on reject; the ⋯ menu
   and the CMS bulk bar offer it; Restore to CMS brings the client back. The server lets an RM without Delete
   permission hide a client only as this move, only with the lead on file, and never one with AUM.
   Synthetic data only (ZZ). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  let ids;
  await t.step('three clients pending CMS → RMS: one with no AUM, two with holdings', async () => {
    ids = await t.eval(async () => {
      const now = new Date().toISOString();
      const mk = name => { const c = {id: uid('CMS'), cmsName: name, mobile: '9800000' + Math.floor(100 + Math.random() * 899), rmName: currentUser, branch: (DB.config.branches || [])[0] || '',
        clientCategory: 'Dormant', createdAt: '2020-01-01T00:00:00Z', createdBy: currentUser}; initState('CMS', c); DB.clients.push(c); return c; };
      const z = mk('ZZ Lng Zero Client'), r = mk('ZZ Lng Rich Client'), r2 = mk('ZZ Lng Rich Two');
      await save('clients');
      DB.platformHoldings.push({id: uid('PH'), clientId: r.id, current: '500000', schemeName: 'ZZ Fund', createdAt: now},
        {id: uid('PH'), clientId: r2.id, current: '250000', schemeName: 'ZZ Fund', createdAt: now});
      await save('platformHoldings');
      const task = {id: uid('DST'), taskType: 'Other', clientId: z.id, assignTo: currentUser, description: 'ZZ task of the zero client', overallStatus: 'Not Started', createdAt: now};
      DB.tasks.push(task); await save('tasks');
      return {z: z.id, r: r.id, r2: r2.id, task: task.id};
    });
    return 'Zero (₹0), Rich (₹5,00,000), Rich Two (₹2,50,000)';
  });

  await t.step('Pending CMS → RMS: each row has a tick; the button counts them; the window says what happens to each', async () => {
    const r = await t.eval(async ids => {
      window._rcFilters = null;
      rcDrill('', '');
      const box = id => document.querySelector('#rcDrillTable .rc-pick[value="' + id + '"]');
      const has = [ids.z, ids.r].map(id => !!box(id));
      const disabledBefore = document.getElementById('rcLngBtn').disabled;
      [ids.z, ids.r].forEach(id => { box(id).checked = true; }); rcPickCount();
      const n = document.getElementById('rcLngN').textContent;
      document.getElementById('rcLngBtn').click();
      const rows = Object.fromEntries([...document.querySelectorAll('#lngmTable tr[data-lngm]')].map(tr => [tr.dataset.lngm, tr.innerText.replace(/\s+/g, ' ')]));
      return {has, disabledBefore, n, z: rows[ids.z], r: rows[ids.r]};
    }, ids);
    if(r.has.some(x => !x) || !r.disabledBefore || r.n !== '2' || !/Moves now/.test(r.z || '') || !/Admin approval/.test(r.r || '')) throw new Error(JSON.stringify(r));
    return 'ticks + "Move to LNG (2)"; Zero: moves now · Rich: admin approval';
  });

  await t.step('a reason is required for the AUM one; then Zero moves at once and Rich waits for an admin', async () => {
    const r = await t.eval(async ids => {
      await lngmGo();                                         // no reason yet
      const stillOpen = !!document.getElementById('lngmTable');
      document.getElementById('f_lngmReason').value = 'ZZ dormant for years';
      await lngmGo();
      const z = DB.clients.find(c => c.id === ids.z), rr = DB.clients.find(c => c.id === ids.r);
      const lead = DB.leads.find(l => l.id === z.lngLeadId);
      return {stillOpen, zHidden: !!z.deletedAt, zMoved: !!z.movedToLngAt, lead: lead && {state: stateOf('LMS', lead), from: lead.fromClientId, owner: lead.assignedTo === z.rmName, name: lead.firstName + ' ' + lead.lastName},
        inLng: lngLeads().some(l => l.id === z.lngLeadId), task: DB.tasks.find(x => x.id === ids.task).clientId === ids.z && !DB.tasks.find(x => x.id === ids.task).deletedAt,
        bin: (navigate('recyclebin'), document.body.innerText.indexOf('ZZ Lng Zero Client') >= 0),
        rich: {hidden: !!rr.deletedAt, status: rr.lngMove && rr.lngMove.status}};
    }, ids);
    if(!r.stillOpen) throw new Error('went ahead with no reason');
    if(!r.zHidden || !r.zMoved || !r.lead || r.lead.state !== 'notQualified' || r.lead.from !== ids.z || !r.lead.owner || r.lead.name !== 'ZZ Lng Zero Client' || !r.inLng || !r.task || r.bin)
      throw new Error('zero: ' + JSON.stringify(r));
    if(r.rich.hidden || r.rich.status !== 'Pending') throw new Error('rich: ' + JSON.stringify(r.rich));
    if(!t.dialogs.some(d => /1 client moved to LNG/.test(d) && /sent to .* for approval/.test(d))) throw new Error('summary: ' + t.dialogs.slice(-1));
    return 'Zero → LNG lead at Not Qualified (owner = RM), client off CMS, not in the Recycle Bin, its task untouched; Rich waiting';
  });

  await t.step('Approvals lists it (Client Related) for an admin; approve → Rich moves; reject → Rich Two stays', async () => {
    const r = await t.eval(async ids => {
      const c2 = DB.clients.find(c => c.id === ids.r2);
      await lngmRequest([ids.r2], 'ZZ second');
      const item = apItems().find(x => x.src === 'lngmove' && x.record.id === ids.r);
      const cat = item && apCategory(item);
      const ok = item && item.mine && item.status === 'Pending';
      await item.decide(true, '');
      const item2 = apItems().find(x => x.src === 'lngmove' && x.record.id === ids.r2);
      await item2.decide(false, 'ZZ keep them');
      const rr = DB.clients.find(c => c.id === ids.r);
      return {cat, ok, rMoved: !!rr.movedToLngAt && !!rr.deletedAt, rStatus: rr.lngMove.status, rBy: rr.lngMove.decidedBy === currentUser,
        r2: {hidden: !!c2.deletedAt, status: c2.lngMove.status, note: c2.lngMove.note},
        after: apItems().filter(x => x.src === 'lngmove' && [ids.r, ids.r2].includes(x.record.id)).map(x => x.status).sort().join()};
    }, ids);
    if(r.cat !== 'client' || !r.ok || !r.rMoved || r.rStatus !== 'Approved' || !r.rBy || r.r2.hidden || r.r2.status !== 'Rejected' || r.r2.note !== 'ZZ keep them' || r.after !== 'Approved,Rejected')
      throw new Error(JSON.stringify(r));
    return 'Client Related · approved → moved · rejected → stays in CMS with the note';
  });

  await t.step('a client’s ⋯ menu and the CMS bulk bar offer Move to LNG', async () => {
    const r = await t.eval(async ids => {
      clientDetailId = ids.r2; navigate('cms', ids.r2); await new Promise(z => setTimeout(z, 150));
      const html = viewClientDetail(ids.r2);
      clientDetailId = null;
      bulkSelection.CMS.clear(); bulkSelection.CMS.add(ids.r2);
      const bar = bulkBar('CMS');
      bulkSelection.CMS.clear();
      return {menu: /Move to LNG/.test(html), bar: /cmsBulkLng/.test(bar)};
    }, ids);
    if(!r.menu || !r.bar) throw new Error(JSON.stringify(r));
    return 'in the ⋯ menu and on the bulk bar';
  });

  await t.step('Restore to CMS from LNG: the client is back as it was, the LNG lead goes', async () => {
    const r = await t.eval(async ids => {
      const z = DB.clients.find(c => c.id === ids.z), leadId = z.lngLeadId;
      navigate('lng'); await new Promise(z => setTimeout(z, 100));
      const btn = !!document.querySelector('[data-lng-restore="' + leadId + '"]');
      await lngmRestore(leadId);
      return {btn, back: !z.deletedAt && !z.movedToLngAt, lead: !!(DB.leads.find(l => l.id === leadId) || {}).deletedAt, hist: (z.lngHistory || []).length};
    }, ids);
    if(!r.btn || !r.back || !r.lead || r.hist !== 1) throw new Error(JSON.stringify(r));
    return 'restored; the lead to the Recycle Bin; the move kept in the client’s history';
  });

  await t.step('the server: an RM without Delete permission may move their own client with no AUM — not one with AUM, and not without the lead', async () => {
    const s = await t.eval(async () => {
      const now = new Date().toISOString();
      const role = (DB.config.roles || []).map(r => r.name || r).find(r => r && r !== ADMIN_ROLE) || 'Executive';
      const rm = {id: uid('USR'), name: 'Rina ZZ', email: 'rina.zzlng@finowise.test', role, status: 'Active', adminFlags: {}, scope: 'own', branch: 'Varanasi',
        perms: {LMS: {view: 1, edit: 1, create: 1}, CMS: {view: 1, edit: 1}}, createdAt: now};
      DB.team.push(rm); await save('team');
      const mk = name => { const c = {id: uid('CMS'), cmsName: name, rmName: rm.id, branch: 'Varanasi', createdAt: now, createdBy: rm.id}; initState('CMS', c); DB.clients.push(c); return c.id; };
      const a = mk('ZZ Srv Zero'), b = mk('ZZ Srv Rich'), c = mk('ZZ Srv NoLead');
      await save('clients');
      DB.platformHoldings.push({id: uid('PH'), clientId: b, current: '100000', createdAt: now}); await save('platformHoldings');
      const res = await syncMemberAccount(rm); if(!res.ok) throw new Error(res.message);
      const p = await (await fetch('/api/users/' + encodeURIComponent(rm.id) + '/password', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: '{}'})).json();
      return {rm: rm.id, email: rm.email, pw: p.password, a, b, c, build: window.CRM_BUILD};
    });
    ids.srv = s;
    const base = t.base;
    const login = await fetch(base + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'email=' + encodeURIComponent(s.email) + '&password=' + encodeURIComponent(s.pw)});
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    if(!cookie) throw new Error('could not sign in (' + login.status + ')');
    const own = 'Zz-lng-passw0rd!';
    await fetch(base + '/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify({password: own, confirm: own})});
    const api = async (path, body) => { const res = await fetch(base + path, {method: 'PUT', headers: {'Content-Type': 'application/json', Cookie: cookie, 'X-CRM-Build': s.build, 'X-CRM-Stamped': '1', 'X-Client-Id': 'zz-lng'}, body: JSON.stringify(body)});
      let j = null; try { j = await res.json(); } catch(e){} return j || {}; };
    const now = new Date().toISOString();
    const lead = (id, cid) => ({id, firstName: 'ZZ Srv', lastName: 'Lead', assignedTo: s.rm, branch: 'Varanasi', status: 'notQualified', fromClientId: cid, createdAt: now, createdBy: s.rm});
    const move = (cid, leadId) => api('/api/storage/clients', {patch: {kind: 'rows', adds: [], removed: [], force: true, changes: [{id: cid, set: {deletedAt: now, deletedBy: s.rm, movedToLngAt: now, movedToLngBy: s.rm, lngLeadId: leadId}}]}});
    const la = 'LMS-ZZSRVA' + Date.now(), lb = 'LMS-ZZSRVB' + Date.now();
    await api('/api/storage/leads', {patch: {kind: 'rows', adds: [lead(la, s.a), lead(lb, s.b)], changes: [], removed: [], force: true}});
    const ra = await move(s.a, la), rb = await move(s.b, lb), rc = await move(s.c, 'LMS-NOPE');
    const all = await t.eval(async () => JSON.parse((await (await fetch('/api/storage/clients', {headers: apiHeaders()})).json()).value || '[]'));
    const got = id => all.find(c => c.id === id) || {};
    const out = {a: !!got(s.a).deletedAt, b: !!got(s.b).deletedAt, c: !!got(s.c).deletedAt,
      whyB: ((rb.denied || [])[0] || {}).why || '', whyC: ((rc.denied || [])[0] || {}).why || ''};
    if(!out.a || out.b || out.c || !/AUM/.test(out.whyB) || !/lead/.test(out.whyC)) throw new Error(JSON.stringify({out, ra, rb, rc}));
    return 'no AUM: moved · with AUM: refused ("' + out.whyB + '") · no lead: refused ("' + out.whyC + '")';
  });

  await t.step('tidy up', async () => {
    await t.eval(async ids => {
      const cids = [ids.z, ids.r, ids.r2].concat(ids.srv ? [ids.srv.a, ids.srv.b, ids.srv.c] : []);
      DB.leads = DB.leads.filter(l => cids.indexOf(l.fromClientId) < 0); await save('leads');
      DB.tasks = DB.tasks.filter(x => cids.indexOf(x.clientId) < 0 && !(x.leadId && !DB.leads.some(l => l.id === x.leadId) && /ZZ Lng|ZZ Srv/.test(x.description || ''))); await save('tasks');
      DB.platformHoldings = DB.platformHoldings.filter(h => cids.indexOf(h.clientId) < 0); await save('platformHoldings');
      DB.clients = DB.clients.filter(c => cids.indexOf(c.id) < 0); await save('clients');
      if(ids.srv){ DB.team = DB.team.filter(m => m.id !== ids.srv.rm); await save('team'); }
    }, ids);
    return 'done';
  });
});
