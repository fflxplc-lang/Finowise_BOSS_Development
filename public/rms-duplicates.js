/* =====================================================================
   RMS — DUPLICATE CLIENT DETECTION AND MERGING (31-12-2026, b2c_Changes §2)

   Asked: when two or more RMS records are for a client with the same Name + PAN, say so, show every matching
   record with what it holds, and merge them into one primary RMS record — keeping every review meeting, RMS
   history, client detail and activity; the duplicate client no longer active on its own; an audit of what was
   merged, by whom and when; nothing ever permanently deleted.

   Found: RMS entries (the list the RMS page shows) grouped by the client's Name + PAN — the name compared
   without case, dots or extra spaces, the PAN as a valid PAN. Several entries for the same client record are
   a group too (same name, same PAN by definition). A client with no valid PAN is never grouped with another
   client by name alone: two people can share a name.

   Merge, for one group, after the admin has seen every record and picked the primary:
     1. More than one client record → the existing client merge (client-merge.js, cmMerge) into the primary's
        client: a full copy of each client merged away is kept in clientMerges (and can be unmerged), every
        record naming them — meetings, tasks, transactions, holdings, reviews… — is pointed at the primary's
        client, and the merged-away client stops being an active client.
     2. Each other RMS record becomes a review cycle in the primary's RMS History (the same step as "Merge earlier
        reviews", rmsMergeClient): a full copy of it is kept on the primary, and the record itself is kept as it
        was — tagged rmsCycleOf / rmsDupMergedInto — so its meetings, minutes, tasks and reports read as before.
        It is no longer listed as a separate RMS entry.
     3. ARC meetings not yet held that would move a merged record to RMS now move the primary instead (the
        earlier link is kept on the meeting as arcRmsReviewIdWas).
     4. Audit lines on the primary and on each merged record: which records, which clients, who, when.
   ===================================================================== */
function rdupNameKey(n){ return String(n || '').toUpperCase().replace(/[.\s]+/g, ' ').trim(); }
function rdupPan(p){ return typeof cmPan === 'function' ? cmPan(p) : String(p || '').toUpperCase().replace(/\s/g, ''); }
function rdupCanMerge(){ return (typeof isAdmin === 'function' && isAdmin()) || (can('RMS', 'edit') && typeof cmCanMerge === 'function' && cmCanMerge()); }
/* entries: the RMS list's own rows (no earlier records, no cycles) */
function rdupGroups(entries){
  const by = new Map();
  (entries || []).forEach(r=>{
    if(!r || r.deletedAt || r.mergedInto || r.rmsCycleOf || !r.clientId) return;
    const c = recById(DB.clients, r.clientId); if(!c || c.deletedAt) return;
    const pan = rdupPan(c.pan), name = rdupNameKey(c.cmsName);
    const k = pan && name ? 'NP:' + name + '|' + pan : 'C:' + c.id;
    if(!by.has(k)) by.set(k, []); by.get(k).push(r);
  });
  const out = [];
  by.forEach((list, key)=>{ if(list.length > 1) out.push({key, reviews: list, clientIds: [...new Set(list.map(r=>r.clientId))]}); });
  return out.sort((a, b)=>clientName(a.reviews[0].clientId).localeCompare(clientName(b.reviews[0].clientId)));
}
function rdupAllEntries(){
  const idx = typeof rmsEntryIndex === 'function' ? rmsEntryIndex() : null;
  return (DB.reviews || []).filter(r=>r && !r.deletedAt && !rmsIsEarlierRecord(r, idx));
}
function rdupBannerHtml(visibleEntries){
  const g = rdupGroups(visibleEntries);
  if(!g.length) return '';
  const n = g.reduce((s, x)=>s + x.reviews.length, 0);
  return `<div class="card" id="rdupBanner" style="margin:10px 0;padding:10px 14px;border-left:4px solid var(--warn);display:flex;align-items:center;gap:12px;flex-wrap:wrap">
    <span style="font-size:13px"><b>${g.length} client${g.length === 1 ? '' : 's'}</b> ${g.length === 1 ? 'has' : 'have'} more than one RMS record with the same Name + PAN
      (<b>${n}</b> records).</span>
    <button class="btn sm primary" onclick="rdupOpen()">View &amp; merge duplicates</button></div>`;
}
/* the record a merge keeps by default: the most history, then the furthest along, then the oldest */
function rdupDefaultPrimary(list){
  const stIdx = r => { try { return getBlueprint('RMS').states.findIndex(s=>s.id === stateOf('RMS', r)); } catch(e){ return 0; } };
  return list.slice().sort((a, b)=>((b.rmsCycles || []).length - (a.rmsCycles || []).length) || (stIdx(b) - stIdx(a))
    || String(a.createdAt || '').localeCompare(String(b.createdAt || '')))[0];
}
function rdupMeetingsOf(r){
  return (DB.meetings || []).filter(m=>m && !m.deletedAt && ((m.linkedModule === 'RMS' && m.linkedRecordId === r.id) || m.arcRmsReviewId === r.id));
}
function rdupOpen(){
  const groups = rdupGroups(rdupAllEntries().filter(r=>{ try { return visibleRecords([r], x=>x.assignTo || (recById(DB.clients, x.clientId) || {}).rmName, x=>(recById(DB.clients, x.clientId) || {}).branch).length; } catch(e){ return true; } }));
  const may = rdupCanMerge();
  const body = groups.map((g, gi)=>{
    const prim = rdupDefaultPrimary(g.reviews);
    return `<div class="card" data-rdup="${gi}" style="margin:0 0 12px;padding:10px 12px">
      <div class="between" style="margin-bottom:6px"><b>${esc(clientName(g.reviews[0].clientId))}</b>
        <span class="small-note" style="margin:0">${g.reviews.length} RMS records · ${g.clientIds.length} client record${g.clientIds.length === 1 ? '' : 's'}</span></div>
      <div class="table-wrap"><table><thead><tr><th>Primary</th><th>RMS record</th><th>Client</th><th>PAN</th><th>Category</th><th>Review type</th><th>Meeting date</th><th>RM</th><th>Branch</th><th>Stage</th><th>Meetings</th><th>History</th><th>Created</th></tr></thead><tbody>
      ${g.reviews.map(r=>{ const c = recById(DB.clients, r.clientId) || {};
        return `<tr><td><input type="radio" name="rdupP${gi}" value="${esc(r.id)}" ${r.id === prim.id ? 'checked' : ''} ${may ? '' : 'disabled'}></td>
          <td><a href="javascript:void(0)" class="cell-link" onclick="closeModal(); navigate('rms','${jsq(r.id)}')">${esc(r.id)}</a></td>
          <td>${esc(c.cmsName || '—')}<div class="small-note" style="margin:0">${esc(c.id || '')}${c.mobile ? ' · ' + esc(c.mobile) : ''}</div></td>
          <td>${esc(c.pan || '—')}</td><td>${esc(c.clientCategory || '—')}</td><td>${esc(r.reviewType || '—')}</td>
          <td>${r.meetingDate ? esc(fmtDate(r.meetingDate)) : '—'}</td><td>${esc(teamName(r.assignTo || c.rmName))}</td><td>${esc(c.branch || '—')}</td>
          <td>${stageBadge('RMS', r)}</td><td>${rdupMeetingsOf(r).length}</td><td>${(r.rmsCycles || []).length} cycle${(r.rmsCycles || []).length === 1 ? '' : 's'}</td>
          <td>${r.createdAt ? esc(fmtDate(String(r.createdAt).slice(0, 10))) : '—'}</td></tr>`; }).join('')}
      </tbody></table></div>
      ${may ? `<div style="text-align:right;margin-top:8px"><button class="btn sm primary" id="rdupGo${gi}" onclick="rdupMergeGroup(${gi})">Merge into the primary</button></div>` : ''}
    </div>`;
  }).join('');
  window._rdupGroups = groups;
  openModal('RMS — duplicate clients (same Name + PAN)', `
    <div class="small-note" style="margin:0 0 10px">Check each record, pick the one to keep as the primary, then merge. The other RMS records become review cycles in the
      primary's RMS History (nothing is deleted — every meeting, minute, task and report stays readable)${groups.some(g=>g.clientIds.length > 1) ? `; where they are separate client
      records, those clients are merged into the primary's client (a full copy is kept and the merge can be undone from CMS)` : ''}. Every merge is in the audit trail.
      ${may ? '' : '<br><b>Merging needs an admin, or Edit on RMS with Edit and Delete on CMS.</b>'}</div>
    ${body || '<div class="empty">No duplicates found.</div>'}`, `<button class="btn" onclick="closeModal()">Close</button>`, {wide: true});
}
async function rdupMergeGroup(gi){
  const g = (window._rdupGroups || [])[gi]; if(!g) return;
  const pick = document.querySelector('input[name="rdupP' + gi + '"]:checked');
  const primaryId = pick ? pick.value : rdupDefaultPrimary(g.reviews).id;
  if(!confirm('Merge ' + g.reviews.length + ' RMS records of ' + clientName(g.reviews[0].clientId) + ' into ' + primaryId + '?\n\n'
    + 'The others become review cycles in its RMS History' + (g.clientIds.length > 1 ? ', and their ' + (g.clientIds.length - 1) + ' other client record(s) are merged into this client' : '') + '. Nothing is deleted.')) return;
  const b = document.getElementById('rdupGo' + gi); if(b) b.disabled = true;
  try {
    const r = await rdupMerge(primaryId, g.reviews.map(x=>x.id));
    closeModal(); render();
    alert('Merged: ' + r.merged + ' RMS record' + (r.merged === 1 ? '' : 's') + ' are now in the RMS History of ' + primaryId
      + (r.clientsMerged ? '; ' + r.clientsMerged + ' client record' + (r.clientsMerged === 1 ? '' : 's') + ' merged into the primary client' : '') + '.');
  } catch(e){ if(b) b.disabled = false; alert('Not merged: ' + (e && e.message || e)); }
}
/* the merge itself; returns {merged, clientsMerged} */
async function rdupMerge(primaryId, reviewIds){
  if(!rdupCanMerge()) throw new Error('Merging needs an admin, or Edit on RMS with Edit and Delete on CMS.');
  const byId = id => (DB.reviews || []).find(r=>r && r.id === id && !r.deletedAt);
  let primary = byId(primaryId);
  if(!primary) throw new Error('The primary RMS record is no longer on file.');
  const others0 = reviewIds.filter(id=>id !== primaryId).map(byId).filter(Boolean);
  if(!others0.length) throw new Error('Nothing to merge.');
  /* same Name + PAN, checked again here — the page may be stale */
  const keyOf = r => { const c = recById(DB.clients, r.clientId) || {}; const pan = rdupPan(c.pan); return pan ? rdupNameKey(c.cmsName) + '|' + pan : 'C:' + c.id; };
  const pk = keyOf(primary);
  if(others0.some(r=>keyOf(r) !== pk)) throw new Error('These records are not the same Name + PAN any more — open the check again.');
  const clientIds = [...new Set([primary.clientId].concat(others0.map(r=>r.clientId)))];
  let clientsMerged = 0, mergeId = '';
  if(clientIds.length > 1){
    const res = await cmMerge(primary.clientId, clientIds, {});
    clientsMerged = clientIds.length - 1; mergeId = res && res.entry ? res.entry.id : '';
    primary = byId(primaryId);
  }
  const others = others0.map(r=>byId(r.id)).filter(Boolean);
  const now = new Date().toISOString();
  const n = await rmsMergeClient({entry: primary, older: others,
    reason: r=>'Duplicate RMS record ' + r.id + ' (same Name + PAN) merged into ' + primary.id,
    auditTitle: 'Duplicate RMS Records Merged (same Name + PAN)'});
  others.forEach(r=>{ r.rmsDupMergedInto = primary.id; r.rmsDupMergedAt = now; r.rmsDupMergedBy = currentUser; });
  /* ARC meetings not yet held move the primary to RMS from now on */
  let moved = 0;
  (DB.meetings || []).forEach(m=>{
    if(!m || m.deletedAt || m.status === 'Completed' || m.status === 'Cancelled') return;
    if(others.some(r=>r.id === m.arcRmsReviewId)){ m.arcRmsReviewIdWas = m.arcRmsReviewId; m.arcRmsReviewId = primary.id; moved++; }
  });
  await save('reviews');
  await save('meetings');
  await logAudit('RMS', primary.id, 'Duplicate Clients Merged in RMS', [
    {field: 'RMS records merged in', oldValue: others.map(r=>r.id).join(', '), newValue: primary.id + ' (RMS History)'},
    {field: 'Client records merged', oldValue: clientIds.filter(id=>id !== primary.clientId).join(', ') || '—', newValue: clientsMerged ? primary.clientId + (mergeId ? ' · ' + mergeId : '') : 'same client'},
    {field: 'ARC meetings re-pointed', oldValue: '', newValue: String(moved)}]);
  for(const r of others) await logAudit('RMS', r.id, 'Merged Into ' + primary.id, [{field: 'Primary RMS record', oldValue: r.id, newValue: primary.id}]);
  return {merged: n, clientsMerged, mergeId};
}
