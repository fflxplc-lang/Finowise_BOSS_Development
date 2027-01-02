/* =====================================================================
   MOVE A CLIENT TO LNG (29-12-2026)

   Asked: from the Pending CMS → RMS list (several at once) and from a client's ⋯ menu, "Move to LNG". A client
   with no AUM moves at once; a client with AUM goes to an ADMIN for approval (not the reporting manager) and moves
   when approved.

   What a move is. LNG holds LMS leads at Not Qualified (viewLNG). A lead that became a client was folded into the
   client when it converted, so there is no lead left to move back: the move makes one from the client (name,
   mobile, email, PAN, city, branch, RM as owner, fromClientId) straight at Not Qualified, with the usual nurture
   follow-up task. The client is HIDDEN from CMS, not deleted: deletedAt keeps it off every list (as for any
   record that is gone from a module) while movedToLngAt / lngLeadId say why — it never shows in the Recycle Bin,
   is never auto-purged, and keeps every task, meeting, transaction and holding linked to it. "Restore to CMS" on
   the LNG list brings it back as it was.

   AUM is the client's book AUM (clientBookAum: the platform reports where there are any, else completed
   transactions), and — matching what the server checks before it lets a non-admin hide a client — any holding
   with a value or any completed transaction counts as AUM. The request is kept on the client (lngMove), listed in
   Approvals (Client Related) for admins only.
   ===================================================================== */
function lngmNum(x){ return Number(String(x == null ? '' : x).replace(/[^0-9.-]/g, '')) || 0; }
function lngmAum(c){ return c ? (typeof clientBookAum === 'function' ? clientBookAum(c) : 0) : 0; }
function lngmHasAum(c){
  if(!c) return false;
  if(lngmAum(c) > 0) return true;
  if((DB.platformHoldings || []).some(h=>h && !h.deletedAt && h.clientId === c.id && lngmNum(h.current) > 0)) return true;
  return (DB.transactions || []).some(t=>t && !t.deletedAt && t.clientId === c.id && t.status === 'Completed' && lngmNum(t.amount) > 0);
}
function lngmMay(){ return can('CMS', 'edit') && can('LMS', 'create'); }
function lngmPending(c){ return !!(c && c.lngMove && c.lngMove.status === 'Pending'); }
function lngmAdmins(){ return (DB.team || []).filter(t=>t && !t.deletedAt && !/inactive|left|disabled/i.test(String(t.status || 'Active')) && isAdmin(t)).map(t=>t.id); }

/* The window: who is picked, what will happen to each, and why. */
function lngmOpen(ids){
  if(!lngmMay()){ alert('Moving a client to LNG needs permission to edit clients and to create leads.'); return; }
  ids = (ids || []).filter(Boolean);
  const cs = ids.map(id=>recById(DB.clients, id)).filter(c=>c && !c.deletedAt);
  if(!cs.length){ alert('Pick at least one client.'); return; }
  const plan = cs.map(c=>({c, aum: lngmAum(c), has: lngmHasAum(c), pending: lngmPending(c)}));
  const direct = plan.filter(p=>!p.pending && !p.has).length, ask = plan.filter(p=>!p.pending && p.has).length, waiting = plan.filter(p=>p.pending).length;
  window._lngmIds = cs.map(c=>c.id);
  openModal('Move to LNG — ' + cs.length + ' client' + (cs.length === 1 ? '' : 's'), `
    <div class="small-note" style="margin:0 0 8px">Each client becomes a lead in LNG (Lead Nurture Group) at Not Qualified, owned by their RM, with a nurture follow-up task.
      The client is taken off CMS — nothing is deleted; their tasks, meetings, transactions and holdings stay as they are, and the client can be restored to CMS from LNG.</div>
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px">
      ${direct ? `<span class="badge ok">${direct} with no AUM — move now</span>` : ''}
      ${ask ? `<span class="badge warn">${ask} with AUM — sent to an admin for approval</span>` : ''}
      ${waiting ? `<span class="badge muted">${waiting} already waiting for approval — skipped</span>` : ''}</div>
    <div class="table-wrap" style="max-height:44vh;overflow:auto"><table id="lngmTable"><thead><tr><th>Client</th><th>RM</th><th>Branch</th><th>AUM</th><th>What happens</th></tr></thead><tbody>
      ${plan.map(p=>`<tr data-lngm="${esc(p.c.id)}"><td><b>${esc(p.c.cmsName || p.c.id)}</b><div class="small-note" style="margin:0">${esc(p.c.uccNo || p.c.id)}</div></td>
        <td>${esc(teamName(p.c.rmName) || '—')}</td><td>${esc(p.c.branch || '—')}</td><td>${money(p.aum)}</td>
        <td>${p.pending ? '<span class="badge muted">Waiting for approval</span>' : p.has ? '<span class="badge warn">Admin approval</span>' : '<span class="badge ok">Moves now</span>'}</td></tr>`).join('')}
    </tbody></table></div>
    <div class="field" style="margin-top:10px"><label>Reason ${ask ? '<span class="req">*</span>' : ''}</label>
      <textarea id="f_lngmReason" placeholder="Why these clients go back to nurturing — the admin reads this">${''}</textarea></div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="lngmGo" onclick="lngmGo()">Move to LNG</button>`, {wide: true});
}
async function lngmGo(){
  const reason = String((document.getElementById('f_lngmReason') || {}).value || '').trim();
  const ids = window._lngmIds || [];
  const needs = ids.map(id=>recById(DB.clients, id)).some(c=>c && !c.deletedAt && !lngmPending(c) && lngmHasAum(c));
  if(needs && !reason){ showFieldError(document.getElementById('f_lngmReason'), 'A reason is needed for the admin to approve the clients with AUM.'); return; }
  const btn = document.getElementById('lngmGo'); if(btn) btn.disabled = true;
  const r = await lngmRequest(ids, reason);
  closeModal();
  if(typeof bulkSelection !== 'undefined' && bulkSelection.CMS) bulkSelection.CMS.clear();
  alert([r.moved ? r.moved + ' client' + (r.moved === 1 ? '' : 's') + ' moved to LNG.' : '',
    r.asked ? r.asked + ' client' + (r.asked === 1 ? '' : 's') + ' with AUM sent to ' + (r.admins || 'an admin') + ' for approval. They stay in CMS until it is approved.' : '',
    r.skipped ? r.skipped + ' skipped (already waiting, or could not be moved' + (r.why ? ': ' + r.why : '') + ').' : ''].filter(Boolean).join('\n\n') || 'Nothing was moved.');
  if(clientDetailId && r.movedIds.indexOf(clientDetailId) >= 0){ clientDetailId = null; navigate('cms'); } else render();
}
/* The decision for each client: no AUM → moved; AUM → asked of the admins. */
async function lngmRequest(ids, reason){
  const out = {moved: 0, asked: 0, skipped: 0, movedIds: [], why: '', admins: ''};
  const now = new Date().toISOString();
  const asked = [];
  for(const id of ids){
    const c = recById(DB.clients, id);
    if(!c || c.deletedAt || lngmPending(c)){ out.skipped++; continue; }
    if(!lngmHasAum(c)){
      const ok = await lngmMove(c, {reason, how: 'No AUM — moved directly'});
      if(ok){ out.moved++; out.movedIds.push(c.id); } else { out.skipped++; out.why = out.why || 'not saved'; }
      continue;
    }
    c.lngMove = {id: uid('LNGQ'), status: 'Pending', requestedBy: currentUser, at: now, aum: lngmAum(c), reason};
    asked.push(c);
  }
  if(asked.length){
    await save('clients');
    for(const c of asked) await logAudit('CMS', c.id, 'Move to LNG — Admin Approval Requested', [{field: 'AUM', oldValue: '', newValue: money(c.lngMove.aum)}, {field: 'Reason', oldValue: '', newValue: reason}]);
    const admins = lngmAdmins();
    out.admins = admins.map(teamName).join(', ');
    for(const a of admins){
      if(typeof notifyUser === 'function') await notifyUser(a, {title: teamName(currentUser) + ' asked to move ' + (asked.length === 1 ? (asked[0].cmsName || asked[0].id) : asked.length + ' clients') + ' to LNG',
        body: 'They have AUM, so an admin decides. Approve or reject in Approvals.', view: 'approvals', arg: '', kind: 'lngMove'});
    }
    out.asked = asked.length;
  }
  return out;
}
/* The move itself: the LNG lead first (the server checks it is there), then the client off CMS. */
async function lngmMove(c, meta){
  meta = meta || {};
  const now = new Date().toISOString();
  const name = String(c.cmsName || '').trim().split(/\s+/);
  const lead = {id: uid('LMS'), firstName: name[0] || c.id, lastName: name.slice(1).join(' '), mobile: c.mobile || '', email: c.email || '', pan: c.pan || '',
    city: c.city || '', state: c.state || '', branch: c.branch || '', assignedTo: c.rmName || currentUser, source: c.lmsSource || 'Former client',
    description: 'Moved from CMS (client ' + (c.uccNo || c.id) + ') to LNG on ' + fmtDate(now.slice(0, 10)) + (meta.reason ? ' — ' + meta.reason : ''),
    fromClientId: c.id, fromClientCode: c.uccNo || '', createdAt: now, createdBy: currentUser};
  initState('LMS', lead);
  lead[RECORD_STATE_FIELD.LMS] = LNG_STATE;
  lead.blueprintHistory.push({state: LNG_STATE, at: now, by: currentUser, note: 'Moved from CMS'});
  lead.nurtureSince = now;
  DB.leads.push(lead);
  if(await save('leads') === false){ DB.leads = DB.leads.filter(l=>l !== lead); return false; }
  const before = {deletedAt: c.deletedAt, lngMove: c.lngMove};
  c.deletedAt = now; c.deletedBy = currentUser; c.movedToLngAt = now; c.movedToLngBy = currentUser; c.lngLeadId = lead.id;
  c.lngMove = Object.assign({}, c.lngMove || {id: uid('LNGQ'), requestedBy: currentUser, at: now, aum: lngmAum(c), reason: meta.reason || ''},
    {status: c.lngMove && c.lngMove.status === 'Pending' ? 'Approved' : 'Moved', movedAt: now, leadId: lead.id},
    meta.approvedBy ? {decidedBy: meta.approvedBy, decidedAt: now, note: meta.note || ''} : {});
  if(await save('clients') === false){
    delete c.movedToLngAt; delete c.movedToLngBy; delete c.lngLeadId; c.deletedAt = before.deletedAt; delete c.deletedBy; c.lngMove = before.lngMove;
    lead.deletedAt = now; await save('leads');
    return false;
  }
  try {
    if(typeof createLeadDST === 'function') await createLeadDST(lead, LNG_FOLLOWUP_TASK, Number(cfg('lms.nurtureFollowUpDays')) || 30,
      'Nurture ' + leadName(lead.id) + ' — moved from CMS to LNG on ' + fmtDate(now.slice(0, 10)));
  } catch(e){ console.error('LNG follow-up task', e); }
  await logAudit('CMS', c.id, 'Moved to LNG', [{field: 'LNG lead', oldValue: '', newValue: lead.id}, {field: 'How', oldValue: '', newValue: meta.how || ''},
    {field: 'AUM', oldValue: '', newValue: money(lngmAum(c))}].concat(meta.reason ? [{field: 'Reason', oldValue: '', newValue: meta.reason}] : []));
  await logAudit('LMS', lead.id, 'Moved to the Lead Nurture Group', [{field: 'From client', oldValue: '', newValue: c.id}]);
  return true;
}
/* An admin's decision on a client with AUM. */
async function lngmDecide(clientId, ok, note){
  if(!isAdmin()){ alert('Only an admin can decide a move to LNG for a client with AUM.'); return false; }
  const c = recById(DB.clients, clientId);
  if(!c || !lngmPending(c)) return false;
  if(ok){
    const done = await lngmMove(c, {reason: c.lngMove.reason, how: 'Approved by ' + teamName(currentUser), approvedBy: currentUser, note: note || ''});
    if(!done){ alert('The move was not saved.'); return false; }
  } else {
    Object.assign(c.lngMove, {status: 'Rejected', decidedBy: currentUser, decidedAt: new Date().toISOString(), note: note || ''});
    await save('clients');
    await logAudit('CMS', c.id, 'Move to LNG Rejected', [{field: 'Note', oldValue: '', newValue: note || ''}]);
  }
  if(typeof notifyUser === 'function' && c.lngMove.requestedBy && c.lngMove.requestedBy !== currentUser)
    await notifyUser(c.lngMove.requestedBy, {title: 'Move to LNG ' + (ok ? 'approved' : 'rejected') + ' — ' + (c.cmsName || c.id), body: note || '', view: ok ? 'lng' : 'cms', arg: ok ? '' : c.id, kind: 'lngMove'});
  return true;
}
/* The Approvals rows (Client Related). */
function lngmApprovalItems(){
  const out = [];
  (DB.clients || []).forEach(c=>{
    const q = c && c.lngMove;
    if(!q || !/^(Pending|Approved|Rejected)$/.test(q.status || '')) return;
    out.push({src: 'lngmove', type: 'Move to LNG', id: q.id, row: q, status: q.status, requester: q.requestedBy, at: q.at, reason: q.reason || '',
      about: (c.cmsName || c.id) + ' · AUM ' + money(q.aum || 0), record: {module: 'CMS', id: c.id},
      may: q.status === 'Pending' && isAdmin(), was: q.decidedBy === currentUser,
      history: [{at: q.at, by: q.requestedBy, what: 'Asked'}].concat(q.decidedBy ? [{at: q.decidedAt, by: q.decidedBy, what: q.status, note: q.note}] : []),
      approve: ()=>lngmDecide(c.id, true).then(()=>render()), reject: note=>lngmDecide(c.id, false, note).then(()=>render()),
      confirmApprove: 'The client becomes a lead in LNG and leaves CMS (nothing is deleted).', decide: (ok, note)=>lngmDecide(c.id, ok, note)});
  });
  return out;
}
/* Back to CMS: the client as it was; the LNG lead made for the move is taken away (to the Recycle Bin). */
async function lngmRestore(leadId){
  const lead = recById(DB.leads, leadId); if(!lead || !lead.fromClientId) return;
  const c = (DB.clients || []).find(x=>x && x.id === lead.fromClientId);
  if(!c || !c.movedToLngAt){ alert('The client this lead came from is not on file.'); return; }
  if(!(isAdmin() || (can('CMS', 'edit') && can('LMS', 'delete')))){ alert('Restoring a client to CMS needs permission to edit clients and delete leads.'); return; }
  if(!confirm('Restore ' + (c.cmsName || c.id) + ' to CMS?\n\nThe client comes back as it was, and this LNG lead goes to the Recycle Bin.')) return;
  const now = new Date().toISOString();
  delete c.deletedAt; delete c.deletedBy; c.lngRestoredAt = now; c.lngRestoredBy = currentUser;
  c.lngHistory = (c.lngHistory || []).concat([{movedAt: c.movedToLngAt, movedBy: c.movedToLngBy, leadId: c.lngLeadId, restoredAt: now, restoredBy: currentUser}]);
  delete c.movedToLngAt; delete c.movedToLngBy; delete c.lngLeadId;
  if(c.lngMove) c.lngMove.restoredAt = now;
  await save('clients');
  lead.deletedAt = now; lead.deletedBy = currentUser; await save('leads');
  await logAudit('CMS', c.id, 'Restored to CMS from LNG', [{field: 'LNG lead', oldValue: lead.id, newValue: ''}]);
  navigate('cms', c.id);
}
