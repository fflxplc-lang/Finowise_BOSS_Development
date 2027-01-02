/* A DELETE DECISION CAN BE CHANGED (30-12-2026). Asked: "give me option to undo records we rejected client
   delete request but i want to approve". Rejected → Approved deletes the client (Recycle Bin); Approved →
   Rejected brings it back. From the Approvals page (Rejected / Approved tabs) and Delete Requests.
   Synthetic data only (ZZ …). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let ids;
  const asMember = `(function(id){ window._zzWas = window._zzWas || currentUser; currentUser = id;
     window._zzCan = window._zzCan || window.can; window.can = function(){ return true; };
     window._zzMay = window._zzMay || window.mayEditRecord; window.mayEditRecord = function(){ return true; }; })`;
  const asAdmin = `(function(){ if(window._zzWas){ currentUser = window._zzWas; window._zzWas = null; }
     if(window._zzCan){ window.can = window._zzCan; window._zzCan = null; } if(window._zzMay){ window.mayEditRecord = window._zzMay; window._zzMay = null; } })`;

  await t.step('an RM asks to delete a client and the manager rejects it', async () => {
    ids = await t.eval(async ({asMember, asAdmin})=>{
      const now = new Date().toISOString(), boss = DB.team[0];
      const rm = {id: uid('USR'), name: 'ZZ Undo RM', email: 'zz.undo@finowise.test', role: (DB.config.roles||[]).map(r=>r.name||r).find(r=>r && r !== ADMIN_ROLE),
        status: 'Active', parentUserId: boss.id, managerIds: [boss.id], branch: boss.branch, perms: {}, adminFlags: {}, createdAt: now, documents: [], notes: []};
      DB.team.push(rm); await save('team');
      const c = {id: uid('CMS'), cmsName: 'ZZ Undo Client', rmName: rm.id, branch: boss.branch, createdAt: now}; initState('CMS', c); DB.clients.push(c); await save('clients');
      eval(asMember)(rm.id);
      try { await requestDelete('CMS', [c.id]); } finally { eval(asAdmin)(); }
      const q = DB.deleteRequests.find(x=>x.recordId === c.id);
      await decideDeleteRequest(q.id, false, {note: 'ZZ keep'});
      return {rm: rm.id, c: c.id, q: q.id};
    }, {asMember, asAdmin});
    const r = await t.eval(I=>({st: DB.deleteRequests.find(x=>x.id === I.q).status, del: !!DB.clients.find(x=>x.id === I.c).deletedAt}), ids);
    if(r.st !== 'Rejected' || r.del) throw new Error(JSON.stringify(r));
    return 'rejected; the client is back';
  });

  await t.step('Approvals › Rejected shows "Change to Approve"; clicking it deletes the client, as asked', async () => {
    const r = await t.eval(async I=>{
      window._ap = Object.assign(window._ap || {}, {tab: 'Rejected', cat: 'all', who: 'decide'}); navigate('approvals'); await new Promise(z=>setTimeout(z, 200));
      const tr = document.querySelector('#apTable tr[data-ap="' + I.q + '"]');
      const btn = tr && tr.querySelector('.ap-undo');
      if(!btn) return {err: 'no button: ' + (tr ? tr.textContent.replace(/\s+/g, ' ') : 'no row')};
      const label = btn.textContent.trim(); btn.click();
      for(let i = 0; i < 40 && !DB.clients.find(x=>x.id === I.c).deletedAt; i++) await new Promise(z=>setTimeout(z, 100));
      await new Promise(z=>setTimeout(z, 300));
      const q = DB.deleteRequests.find(x=>x.id === I.q), c = DB.clients.find(x=>x.id === I.c);
      return {label, st: q.status, by: q.decidedBy, changes: (q.changes || []).length, del: !!c.deletedAt, delBy: c.deletedBy, inBin: !c.deleteHiddenAt && !!c.deleteApprovedBy,
        audit: DB.auditLog.some(a=>a.recordId === I.c && /now Approved/.test(a.action)), told: DB.notifications.some(n=>n.userId === I.rm && /changed to approved/.test(n.title))};
    }, ids);
    if(r.err) throw new Error(r.err);
    if(!/Change to Approve/.test(r.label) || r.st !== 'Approved' || !r.del || r.delBy !== ids.rm || !r.inBin || r.changes !== 1 || !r.audit || !r.told) throw new Error(JSON.stringify(r));
    return 'now Approved; the client is in the Recycle Bin; change kept on the request, audited, RM told';
  });

  await t.step('the server has it too (read back from the server)', async () => {
    const r = await t.eval(async I=>{
      const res = await fetch('/api/storage-batch', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify({keys: ['clients', 'deleteRequests'], have: {}})});
      const j = await res.json();
      const val = k => { const e = (j.data || j.values || j)[k]; const v = e && typeof e === 'object' && 'value' in e ? e.value : e; return typeof v === 'string' ? JSON.parse(v) : (v || []); };
      const c = val('clients').find(x=>x.id === I.c), q = val('deleteRequests').find(x=>x.id === I.q);
      if(!c && !q) return {err: 'unreadable: ' + JSON.stringify(Object.keys(j)).slice(0, 200)};
      return {c: c && !!c.deletedAt, q: q && q.status};
    }, ids);
    if(r.err) throw new Error(r.err);
    if(r.c !== true || r.q !== 'Approved') throw new Error(JSON.stringify(r));
    return 'client deleted and request Approved on the server';
  });

  await t.step('and back again: Delete Requests › "Change to Reject" restores the client', async () => {
    const r = await t.eval(async I=>{
      navigate('deleterequests'); await new Promise(z=>setTimeout(z, 200));
      const btn = [...document.querySelectorAll('#content button')].find(b=>/Change to Reject/.test(b.textContent) && b.getAttribute('onclick').indexOf(I.q) >= 0);
      if(!btn) return {err: 'no Change to Reject button'};
      btn.click();
      for(let i = 0; i < 40 && DB.clients.find(x=>x.id === I.c).deletedAt; i++) await new Promise(z=>setTimeout(z, 100));
      const q = DB.deleteRequests.find(x=>x.id === I.q), c = DB.clients.find(x=>x.id === I.c);
      return {st: q.status, changes: (q.changes || []).length, del: !!c.deletedAt, approvedBy: c.deleteApprovedBy || ''};
    }, ids);
    if(r.err) throw new Error(r.err);
    if(r.st !== 'Rejected' || r.del || r.approvedBy || r.changes !== 2) throw new Error(JSON.stringify(r));
    return 'Rejected again; the client is back; both changes kept';
  });

  await t.step('the requester (not an approver) sees no change button', async () => {
    const r = await t.eval(async ({I, asMember, asAdmin})=>{
      eval(asMember)(I.rm);
      try { return deleteDecisionChangeable(DB.deleteRequests.find(x=>x.id === I.q)); } finally { eval(asAdmin)(); }
    }, {I: ids, asMember, asAdmin});
    if(r) throw new Error('the requester could change the decision');
    return 'only the approver, the decider or an Admin';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
