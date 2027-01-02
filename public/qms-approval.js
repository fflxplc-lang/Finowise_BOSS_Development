/* =====================================================================
   QMS — RAISE A QUERY, APPROVAL, ASSIGNMENT, AUTOMATION (01-01-2027, remove_Auto.docx)

   Asked: remove the Owner field from Raise a Query; a raised query can be sent for approval; it shows in the
   Approval Manager's QMS, who approves or rejects it (rejection kept in its history) and assigns a team member;
   the Raise a Query section shows the counts — pending approval, approved, rejected, assigned — updating by
   themselves; the assignee sees it in their QMS, with a notification and an email; an administrator switches
   each automation on or off on its own and chooses who approves; every step is kept with who and when.

   ON THE QUERY (DB.queries), nothing existing is changed:
     q.approval = {state: 'Pending' | 'Approved' | 'Rejected', approverIds: [...], requestedBy, requestedAt,
                   decidedBy, decidedAt, reason}
     q.flow     = [{at, by, action, detail}]   — raised, sent for approval, approved, rejected, assigned, resolved
     q.assignTo / q.assignedBy / q.assignedAt  — the member who resolves it
   A query raised without approval (or with the workflow off) works exactly as before.

   SETTINGS: DB.config.qmsFlow — {enabled, approverMode: 'manager' | 'fixed', approverId, fallbackId,
     notifyApprover, notifyAssignee, notifyRaiser, emailApprover, emailAssignee, emailRaiser, askByDefault}.
   Each switch is read on its own, so turning one off stops only that one.
   ===================================================================== */
/* (02-01-2027) Setup › Tasks & Meetings › Query Approval & Assignment: who approves (the raiser's reporting manager,
   one person, or a person per query category) and who resolves (the approver chooses, one person, or a person
   per category — pre-selected for the approver, or assigned by itself on approval when autoAssign is on).
     approverMode 'category' + approverByCategory {category: memberId}; assignMode 'approver' | 'fixed' | 'category',
     assigneeId, assigneeByCategory {category: memberId}, autoAssign */
const QF_DEFAULTS = {enabled: true, approverMode: 'manager', approverId: '', fallbackId: '', askByDefault: true,
  approverByCategory: {}, assignMode: 'approver', assigneeId: '', assigneeByCategory: {}, autoAssign: false,
  notifyApprover: true, notifyAssignee: true, notifyRaiser: true, emailApprover: false, emailAssignee: true, emailRaiser: false};
function qfCfg(){ return Object.assign({}, QF_DEFAULTS, (DB.config && DB.config.qmsFlow) || {}); }
function qfOn(){ return !!qfCfg().enabled; }
function qfNow(){ return new Date().toISOString(); }
function qfLog(q, action, detail){ (q.flow = Array.isArray(q.flow) ? q.flow : []).push({at: qfNow(), by: currentUser, action, detail: detail || ''}); }
function qfMember(id){ return (DB.team || []).find(t=>t && t.id === id) || null; }
function qfActive(id){ const t = qfMember(id); return !!(t && (typeof isMemberActive !== 'function' || isMemberActive(t))); }

/* Who approves a query raised by this person: their reporting manager (or the one person set), else the
   fallback set in the settings, else the administrators. */
function qfApproversFor(raiserId, category){
  const c = qfCfg();
  let ids = [];
  const byCat = c.approverMode === 'category' && category && (c.approverByCategory || {})[category];
  if(byCat) ids = [byCat];
  else if((c.approverMode === 'fixed' || c.approverMode === 'category') && c.approverId) ids = [c.approverId];
  else if(typeof userManagerIds === 'function') ids = userManagerIds(qfMember(raiserId)).slice(0, 1);
  ids = ids.filter(id=>id && id !== raiserId && qfActive(id));
  if(!ids.length && c.fallbackId && qfActive(c.fallbackId) && c.fallbackId !== raiserId) ids = [c.fallbackId];
  if(!ids.length) ids = (DB.team || []).filter(t=>t && t.id !== raiserId && qfActive(t.id) && t.role === (typeof ADMIN_ROLE !== 'undefined' ? ADMIN_ROLE : 'Admin')).map(t=>t.id).slice(0, 3);
  return ids;
}
/* The team member who resolves this query by the Setup rule ('' when the approver chooses). */
function qfDefaultAssignee(q){
  const c = qfCfg();
  let id = '';
  if(c.assignMode === 'category') id = (c.assigneeByCategory || {})[(q && q.category) || ''] || c.assigneeId || '';
  else if(c.assignMode === 'fixed') id = c.assigneeId || '';
  return id && qfActive(id) ? id : '';
}
function qfState(q){ return (q && q.approval && q.approval.state) || ''; }
function qfIsApprover(q){ return !!(q && q.approval && (q.approval.approverIds || []).indexOf(currentUser) >= 0); }
function qfMayDecide(q){ return !!(q && qfState(q) === 'Pending' && (qfIsApprover(q) || (typeof isAdmin === 'function' && isAdmin()))); }
function qfMayAssign(q){ return !!(q && qfState(q) === 'Approved' && (qfIsApprover(q) || (typeof isAdmin === 'function' && isAdmin()) || (typeof can === 'function' && can('Queries', 'edit') && q.approval.decidedBy === currentUser))); }

/* ---- the counts, for the Raise a Query section and the QMS page ---------------------------------- */
function qfMine(){
  return (DB.queries || []).filter(q=>q && !q.deletedAt && q.approval
    && (q.createdBy === currentUser || qfIsApprover(q) || q.assignTo === currentUser || (typeof isAdmin === 'function' && isAdmin())));
}
function qfCounts(){
  const L = qfMine();
  return {
    pending: L.filter(q=>qfState(q) === 'Pending').length,
    approved: L.filter(q=>qfState(q) === 'Approved').length,
    rejected: L.filter(q=>qfState(q) === 'Rejected').length,
    assigned: L.filter(q=>qfState(q) === 'Approved' && q.assignTo).length,
    forMe: L.filter(q=>qfMayDecide(q) && qfIsApprover(q)).length,
    toAssign: L.filter(q=>qfMayAssign(q) && !q.assignTo).length
  };
}
function qfCountsHtml(clickable){
  if(!qfOn()) return '';
  const n = qfCounts();
  const chip = (k, label, v, tone) => `<${clickable ? 'button type="button"' : 'div'} class="qf-chip ${tone}" data-qf="${k}" ${clickable ? `onclick="window._qfFilter=window._qfFilter==='${k}'?'':'${k}'; render()"` : ''}
    ${clickable && window._qfFilter === k ? 'aria-pressed="true"' : ''}><b>${v}</b> <span>${label}</span></${clickable ? 'button' : 'div'}>`;
  return `<div class="qf-counts" id="${clickable ? 'qfCounts' : 'qfCountsForm'}">${chip('pending', 'Pending approval', n.pending, 'warn')}${chip('approved', 'Approved', n.approved, 'ok')}${chip('rejected', 'Rejected', n.rejected, 'danger')}${chip('assigned', 'Assigned for resolution', n.assigned, 'info')}</div>`;
}

/* ---- the Raise a Query form: the approval box ------------------------------------------------------ */
function qfFormHtml(q){
  if(!qfOn() || (q && q.id)) return '';
  const catEl = document.getElementById('f_qCategory');
  const names = qfApproverNames(catEl ? catEl.value : (typeof queryCategories === 'function' ? queryCategories()[0] : ''));
  return `<div class="field qf-form"><label class="qf-send"><input type="checkbox" id="f_qSendApproval" ${qfCfg().askByDefault ? 'checked' : ''}>
      Send for approval<span id="qfApproverName">${names ? ` — to <b>${esc(names)}</b>` : ''}</span></label>
    <div class="small-note" style="margin:2px 0 0">The Approval Manager approves or rejects it and assigns the team member who will resolve it.</div>
    ${qfCountsHtml(false)}</div>`;
}

function qfApproverNames(category){
  return qfApproversFor(currentUser, category).map(id=>typeof teamName === 'function' ? teamName(id) : id).filter(Boolean).join(', ');
}
/* the approver shown follows the category chosen in the form */
document.addEventListener('change', (e) => {
  if(!e.target || e.target.id !== 'f_qCategory') return;
  const el = document.getElementById('qfApproverName'); if(!el) return;
  const n = qfApproverNames(e.target.value);
  el.innerHTML = n ? ` — to <b>${esc(n)}</b>` : '';
});

/* ---- notifications and email, each under its own switch --------------------------------------------- */
async function qfTell(userIds, o, notifyKey, emailKey){
  const c = qfCfg(), ids = [...new Set((userIds || []).filter(id=>id && id !== currentUser))];
  if(!ids.length) return {notified: 0, emailed: 0};
  let notified = 0, emailed = 0;
  if(c[notifyKey] && typeof notifyUsers === 'function'){ const m = await notifyUsers(ids, {title: o.title, body: o.body, view: 'queries', arg: o.id, kind: 'query'}); notified = (m || []).length; }
  if(c[emailKey] && typeof deliverMail === 'function'){
    for(const id of ids){
      const t = qfMember(id), to = t && (t.email || t.officialEmail || '');
      if(!to) continue;
      try { const r = await deliverMail({to, subject: o.title, body: o.mail || o.body, module: 'Queries', recordId: o.id, label: 'QMS email', clientId: o.clientId || null, signAs: currentUser}); if(r && r.sent !== false) emailed++; } catch(e){ /* logged by the mailer */ }
    }
  }
  return {notified, emailed};
}
function qfMailBody(q, lead){
  const c = q.clientId && typeof recById === 'function' ? recById(DB.clients || [], q.clientId) : null;
  return [lead, '', 'Query: ' + q.id, 'Subject: ' + (q.subject || ''), c ? 'Client: ' + (c.cmsName || '') : '', 'Category: ' + (q.category || '') + ' · Priority: ' + (q.priority || ''),
    'Raised by: ' + (typeof teamName === 'function' ? teamName(q.createdBy) : q.createdBy), '', String(q.description || '').slice(0, 1500), '', 'Open BOSS › Queries to work on it.'].filter(x=>x !== '').join('\n');
}

/* Called by saveQuery once a new query is saved. */
async function qfAfterRaise(q){
  qfLog(q, 'Raised', q.subject || '');
  const box = document.getElementById('f_qSendApproval');
  if(!qfOn() || !box || !box.checked){ await save('queries'); return; }
  const ap = qfApproversFor(currentUser, q.category);
  q.approval = {state: 'Pending', approverIds: ap, requestedBy: currentUser, requestedAt: qfNow()};
  qfLog(q, 'Sent for approval', ap.map(teamName).join(', ') || 'no approver found');
  await save('queries');
  await logAudit('Queries', q.id, 'Sent for Approval', [{field: 'Approval Manager', oldValue: '', newValue: ap.map(teamName).join(', ')}]);
  await qfTell(ap, {id: q.id, title: 'Query ' + q.id + ' waits for your approval — ' + (q.subject || ''), body: String(q.description || '').slice(0, 160),
    mail: qfMailBody(q, (teamName(currentUser) || 'A colleague') + ' has raised a query that waits for your approval.')}, 'notifyApprover', 'emailApprover');
}

/* ---- the Approval Manager's actions ------------------------------------------------------------------ */
async function qfApprove(id, assignTo){
  const q = (DB.queries || []).find(x=>x.id === id); if(!q) return false;
  if(!qfMayDecide(q)){ alert('Only the query\u2019s Approval Manager (or an administrator) can approve it.'); return false; }
  Object.assign(q.approval, {state: 'Approved', decidedBy: currentUser, decidedAt: qfNow()});
  qfLog(q, 'Approved', '');
  await save('queries');
  await logAudit('Queries', q.id, 'Query Approved', [{field: 'Approval', oldValue: 'Pending', newValue: 'Approved'}]);
  await qfTell([q.createdBy], {id: q.id, title: 'Query ' + q.id + ' approved — ' + (q.subject || ''), body: 'Approved by ' + teamName(currentUser),
    mail: qfMailBody(q, 'Your query has been approved by ' + teamName(currentUser) + '.')}, 'notifyRaiser', 'emailRaiser');
  if(!assignTo && qfCfg().autoAssign) assignTo = qfDefaultAssignee(q);        // Setup: assigned by itself on approval
  if(assignTo) await qfAssign(id, assignTo, true);
  return true;
}
async function qfReject(id, reason){
  const q = (DB.queries || []).find(x=>x.id === id); if(!q) return false;
  if(!qfMayDecide(q)){ alert('Only the query\u2019s Approval Manager (or an administrator) can reject it.'); return false; }
  if(reason === undefined){ reason = prompt('Why is this query rejected? (kept in its history)', ''); if(reason === null) return false; }
  reason = String(reason || '').trim();
  if(!reason){ alert('Give a reason — it is kept in the query\u2019s history.'); return false; }
  const was = q.status;
  Object.assign(q.approval, {state: 'Rejected', decidedBy: currentUser, decidedAt: qfNow(), reason});
  (q.approval.rejections = q.approval.rejections || []).push({at: q.approval.decidedAt, by: currentUser, reason});
  const closed = (typeof queryStatuses === 'function' ? queryStatuses() : []).find(s=>/closed/i.test(s));
  if(closed) q.status = closed;
  q.resolution = q.resolution || ('Rejected: ' + reason);
  qfLog(q, 'Rejected', reason);
  await save('queries');
  await logAudit('Queries', q.id, 'Query Rejected', [{field: 'Approval', oldValue: 'Pending', newValue: 'Rejected'}, {field: 'Reason', oldValue: '', newValue: reason}, {field: 'Status', oldValue: was || '', newValue: q.status || ''}]);
  await qfTell([q.createdBy], {id: q.id, title: 'Query ' + q.id + ' rejected — ' + (q.subject || ''), body: 'Reason: ' + reason,
    mail: qfMailBody(q, 'Your query has been rejected by ' + teamName(currentUser) + '.\nReason: ' + reason)}, 'notifyRaiser', 'emailRaiser');
  return true;
}
async function qfAssign(id, memberId, quiet){
  const q = (DB.queries || []).find(x=>x.id === id); if(!q) return false;
  if(!qfMayAssign(q)){ alert('A query is assigned by its Approval Manager once it is approved.'); return false; }
  if(!memberId || !qfActive(memberId)){ alert('Choose the team member who will resolve it.'); return false; }
  const was = q.assignTo || '';
  q.assignTo = memberId; q.assignedBy = currentUser; q.assignedAt = qfNow();
  const inProg = (typeof queryStatuses === 'function' ? queryStatuses() : []).find(s=>/progress/i.test(s));
  if(inProg && /^open$/i.test(q.status || '')) q.status = inProg;
  qfLog(q, was ? 'Reassigned' : 'Assigned', teamName(memberId) + (was ? ' (was ' + teamName(was) + ')' : ''));
  await save('queries');
  await logAudit('Queries', q.id, 'Query Assigned', [{field: 'Assigned to', oldValue: was ? teamName(was) : '', newValue: teamName(memberId)}]);
  const r = await qfTell([memberId], {id: q.id, title: 'Query ' + q.id + ' assigned to you — ' + (q.subject || ''), body: String(q.description || '').slice(0, 160),
    mail: qfMailBody(q, teamName(currentUser) + ' has assigned this query to you to resolve.')}, 'notifyAssignee', 'emailAssignee');
  if(!quiet && typeof render === 'function') render();
  return r;
}
/* the resolver's step is logged when a query under the workflow is resolved or closed */
function qfNoteStatus(q, before){
  if(!q || !q.approval || before === q.status) return;
  if(/resolved|closed/i.test(q.status || '') && !/resolved|closed/i.test(before || '')) qfLog(q, 'Resolved', (q.status || '') + ' by ' + teamName(currentUser));
  else qfLog(q, 'Status changed', (before || '—') + ' → ' + (q.status || ''));
}

/* ---- on the QMS page: the Approval Manager's queue ---------------------------------------------------- */
function qfMemberOptions(sel){
  return (DB.team || []).filter(t=>t && qfActive(t.id)).sort((a, b)=>String(a.name || '').localeCompare(String(b.name || '')))
    .map(t=>`<option value="${esc(t.id)}" ${t.id === sel ? 'selected' : ''}>${esc(t.name || t.id)}</option>`).join('');
}
function qfQueueHtml(){
  if(!qfOn()) return '';
  const L = qfMine();
  const pend = L.filter(q=>qfMayDecide(q)), assign = L.filter(q=>qfMayAssign(q) && !q.assignTo);
  const f = window._qfFilter || '';
  const listed = f ? L.filter(q=>f === 'assigned' ? (qfState(q) === 'Approved' && q.assignTo) : qfState(q) === ({pending: 'Pending', approved: 'Approved', rejected: 'Rejected'})[f]) : [];
  const row = (q, act) => `<tr data-qf-row="${esc(q.id)}"><td><a href="javascript:void(0)" onclick="navigate('queries','${jsq(q.id)}')"><b>${esc(q.id)}</b></a> ${esc(q.subject || '')}
      <div class="small-note" style="margin:2px 0 0">Raised by ${esc(teamName(q.createdBy) || '—')} · ${esc(fmtDate(String(q.createdAt || '').slice(0, 10)))}${q.clientId ? ' · ' + esc(clientName(q.clientId)) : ''}</div></td>
    <td>${esc(q.priority || '')}</td><td>${act}</td></tr>`;
  const decide = q => `<div class="row" style="gap:6px;flex-wrap:wrap;justify-content:flex-end"><select id="qfA_${esc(q.id)}" class="qf-sel"><option value="">Assign to — after approving</option>${qfMemberOptions(qfDefaultAssignee(q))}</select>
    <button class="btn sm primary" data-qf-approve="${esc(q.id)}" onclick="qfApprove('${jsq(q.id)}', (document.getElementById('qfA_${jsq(q.id)}')||{}).value).then(()=>render())">Approve</button>
    <button class="btn sm" style="color:var(--danger)" data-qf-reject="${esc(q.id)}" onclick="qfReject('${jsq(q.id)}').then(()=>render())">Reject</button></div>`;
  const assignBox = q => `<div class="row" style="gap:6px;justify-content:flex-end"><select id="qfB_${esc(q.id)}" class="qf-sel"><option value="">Choose a team member</option>${qfMemberOptions(qfDefaultAssignee(q))}</select>
    <button class="btn sm primary" data-qf-assign="${esc(q.id)}" onclick="qfAssign('${jsq(q.id)}', (document.getElementById('qfB_${jsq(q.id)}')||{}).value)">Assign</button></div>`;
  const state = q => `<span class="badge ${({Pending: 'warn', Approved: 'ok', Rejected: 'danger'})[qfState(q)] || ''}">${esc(qfState(q))}</span>${q.assignTo ? ' → ' + esc(teamName(q.assignTo)) : ''}${q.approval.reason ? `<div class="small-note" style="margin:2px 0 0">${esc(q.approval.reason)}</div>` : ''}`;
  if(!pend.length && !assign.length && !f && !L.length) return '';
  return `<div class="card qf-card" id="qfQueue"><div class="row" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
      <b style="font-size:14px">Query approvals</b>${(typeof isAdmin === 'function' && isAdmin()) ? `<button class="btn sm ghost" onclick="qfOpenSettings()">⚙ Automation settings</button>` : ''}</div>
    ${qfCountsHtml(true)}
    ${pend.length ? `<div class="qf-h">Waiting for your approval (${pend.length})</div><div class="table-wrap"><table><tbody>${pend.map(q=>row(q, decide(q))).join('')}</tbody></table></div>` : ''}
    ${assign.length ? `<div class="qf-h">Approved — assign a team member (${assign.length})</div><div class="table-wrap"><table><tbody>${assign.map(q=>row(q, assignBox(q))).join('')}</tbody></table></div>` : ''}
    ${f ? `<div class="qf-h">${esc(({pending: 'Pending approval', approved: 'Approved', rejected: 'Rejected', assigned: 'Assigned for resolution'})[f])} (${listed.length})</div>
      <div class="table-wrap"><table><tbody>${listed.map(q=>row(q, state(q))).join('') || '<tr><td class="empty">None.</td></tr>'}</tbody></table></div>` : ''}
    ${!pend.length && !assign.length && !f ? '<div class="small-note">Nothing waits for you. Click a count to see those queries.</div>' : ''}</div>`;
}
/* the query's own page: its approval and its history */
function qfTicketHtml(q){
  if(!q || (!q.approval && !(q.flow || []).length)) return '';
  const a = q.approval;
  return `<div class="card qf-card" id="qfTicket"><b style="font-size:14px">Approval &amp; history</b>
    ${a ? `<div style="margin:6px 0"><span class="badge ${({Pending: 'warn', Approved: 'ok', Rejected: 'danger'})[a.state] || ''}">${esc(a.state)}</span>
      · Approval Manager: ${esc((a.approverIds || []).map(teamName).join(', ') || '—')}${a.decidedBy ? ' · decided by ' + esc(teamName(a.decidedBy)) + ' on ' + esc(String(a.decidedAt || '').replace('T', ' ').slice(0, 16)) : ''}
      ${q.assignTo ? ' · assigned to <b>' + esc(teamName(q.assignTo)) + '</b>' + (q.assignedBy ? ' by ' + esc(teamName(q.assignedBy)) : '') : ''}</div>
      ${qfMayDecide(q) ? `<div style="margin:6px 0">${`<div class="row" style="gap:6px;flex-wrap:wrap"><select id="qfA_${esc(q.id)}" class="qf-sel"><option value="">Assign to — after approving</option>${qfMemberOptions(qfDefaultAssignee(q))}</select>
        <button class="btn sm primary" onclick="qfApprove('${jsq(q.id)}', (document.getElementById('qfA_${jsq(q.id)}')||{}).value).then(()=>render())">Approve</button>
        <button class="btn sm" style="color:var(--danger)" onclick="qfReject('${jsq(q.id)}').then(()=>render())">Reject</button></div>`}</div>` : ''}
      ${qfMayAssign(q) ? `<div class="row" style="gap:6px;margin:6px 0"><select id="qfB_${esc(q.id)}" class="qf-sel"><option value="">${q.assignTo ? 'Reassign to' : 'Assign to'}</option>${qfMemberOptions(q.assignTo ? '' : qfDefaultAssignee(q))}</select>
        <button class="btn sm primary" onclick="qfAssign('${jsq(q.id)}', (document.getElementById('qfB_${jsq(q.id)}')||{}).value)">${q.assignTo ? 'Reassign' : 'Assign'}</button></div>` : ''}` : ''}
    <div class="qf-hist">${(q.flow || []).map(h=>`<div class="small-note" style="margin:2px 0">${esc(String(h.at || '').replace('T', ' ').slice(0, 16))} · <b>${esc(h.action)}</b> · ${esc(teamName(h.by) || h.by || '')}${h.detail ? ' — ' + esc(h.detail) : ''}</div>`).join('')}</div></div>`;
}

/* ---- automation settings (administrators) ------------------------------------------------------------- */
function qfMayConfigure(){ return (typeof isAdmin === 'function' && isAdmin()) || (typeof canAdmin === 'function' && canAdmin('manageWorkflows')); }
function qfSettingsBody(){
  const c = qfCfg(), cats = typeof queryCategories === 'function' ? queryCategories() : [];
  const sw = (k, l, note) => `<label class="qf-sw"><input type="checkbox" id="qfS_${k}" ${c[k] ? 'checked' : ''}> <span><b>${l}</b>${note ? `<span class="small-note" style="display:block;margin:0">${note}</span>` : ''}</span></label>`;
  const show = (id, on) => `id="${id}" style="${on ? '' : 'display:none'}"`;
  const catTable = (kind, map, emptyLabel) => `<div class="table-wrap"><table class="qf-cat"><thead><tr><th>Query category</th><th>${kind === 'ap' ? 'Approval Manager' : 'Resolved by'}</th></tr></thead><tbody>
    ${cats.map((cat, i)=>`<tr><td>${esc(cat)}</td><td><select class="qf-sel" data-qf-${kind}="${esc(cat)}" id="qfS_${kind}_${i}"><option value="">${emptyLabel}</option>${qfMemberOptions((map || {})[cat] || '')}</select></td></tr>`).join('')}
    </tbody></table></div>`;
  return `
    <div class="qf-h">Approval</div>
    ${sw('enabled', 'Approval workflow', 'Raise a Query offers “Send for approval”. Off: queries are raised as before.')}
    ${sw('askByDefault', '“Send for approval” ticked by default')}
    <div class="field"><label>Who approves a query</label><select id="qfS_approverMode" onchange="qfSettingsShow()">
      <option value="manager" ${c.approverMode === 'manager' ? 'selected' : ''}>The raiser’s reporting manager</option>
      <option value="fixed" ${c.approverMode === 'fixed' ? 'selected' : ''}>One Approval Manager for every query</option>
      <option value="category" ${c.approverMode === 'category' ? 'selected' : ''}>An Approval Manager for each query category</option></select></div>
    <div class="field" ${show('qfS_fixedWrap', c.approverMode !== 'manager')}><label id="qfS_fixedLabel">${c.approverMode === 'category' ? 'Approval Manager for a category not set below' : 'Approval Manager'}</label><select id="qfS_approverId"><option value="">—</option>${qfMemberOptions(c.approverId)}</select></div>
    <div ${show('qfS_apCatWrap', c.approverMode === 'category')}>${catTable('ap', c.approverByCategory, 'The one above')}</div>
    <div class="field"><label>If there is none (no reporting manager, or the person is inactive)</label><select id="qfS_fallbackId"><option value="">The administrators</option>${qfMemberOptions(c.fallbackId)}</select></div>
    <div class="qf-h">Assignment — who resolves an approved query</div>
    <div class="field"><label>Resolved by</label><select id="qfS_assignMode" onchange="qfSettingsShow()">
      <option value="approver" ${c.assignMode === 'approver' ? 'selected' : ''}>The Approval Manager chooses each time</option>
      <option value="fixed" ${c.assignMode === 'fixed' ? 'selected' : ''}>One team member for every query</option>
      <option value="category" ${c.assignMode === 'category' ? 'selected' : ''}>A team member for each query category</option></select></div>
    <div class="field" ${show('qfS_asFixedWrap', c.assignMode !== 'approver')}><label id="qfS_asFixedLabel">${c.assignMode === 'category' ? 'Team member for a category not set below' : 'Team member'}</label><select id="qfS_assigneeId"><option value="">—</option>${qfMemberOptions(c.assigneeId)}</select></div>
    <div ${show('qfS_asCatWrap', c.assignMode === 'category')}>${catTable('as', c.assigneeByCategory, 'The one above')}</div>
    <div ${show('qfS_autoWrap', c.assignMode !== 'approver')}>${sw('autoAssign', 'Assign by itself when the query is approved', 'Off: the team member is pre-selected and the Approval Manager can change it before approving.')}</div>
    <div class="qf-h">Notifications in BOSS</div>
    ${sw('notifyApprover', 'Tell the Approval Manager when a query waits for approval')}
    ${sw('notifyAssignee', 'Tell the team member when a query is assigned to them')}
    ${sw('notifyRaiser', 'Tell the raiser when their query is approved or rejected')}
    <div class="qf-h">Emails</div>
    ${sw('emailAssignee', 'Email the team member the query’s details when it is assigned')}
    ${sw('emailApprover', 'Email the Approval Manager when a query waits for approval')}
    ${sw('emailRaiser', 'Email the raiser when their query is approved or rejected')}
    <div class="small-note">Each switch works on its own — turning one off stops only that one. Emails also follow Setup › Email Sending. Query categories are set in Setup › Query Management.</div>`;
}
function qfSettingsShow(){
  const g = id => document.getElementById(id);
  const am = (g('qfS_approverMode') || {}).value, sm = (g('qfS_assignMode') || {}).value;
  if(g('qfS_fixedWrap')) g('qfS_fixedWrap').style.display = am === 'manager' ? 'none' : '';
  if(g('qfS_fixedLabel')) g('qfS_fixedLabel').textContent = am === 'category' ? 'Approval Manager for a category not set below' : 'Approval Manager';
  if(g('qfS_apCatWrap')) g('qfS_apCatWrap').style.display = am === 'category' ? '' : 'none';
  if(g('qfS_asFixedWrap')) g('qfS_asFixedWrap').style.display = sm === 'approver' ? 'none' : '';
  if(g('qfS_asFixedLabel')) g('qfS_asFixedLabel').textContent = sm === 'category' ? 'Team member for a category not set below' : 'Team member';
  if(g('qfS_asCatWrap')) g('qfS_asCatWrap').style.display = sm === 'category' ? '' : 'none';
  if(g('qfS_autoWrap')) g('qfS_autoWrap').style.display = sm === 'approver' ? 'none' : '';
}
function qfOpenSettings(){
  if(!qfMayConfigure()){ alert('Only an administrator changes the QMS automation.'); return; }
  openModal('Query approval & assignment', qfSettingsBody(),
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="qfSave" onclick="qfSaveSettings()">Save</button>`);
}
/* Setup › Tasks & Meetings › Query Approval & Assignment */
function viewQmsApprovalSetup(){
  if(!qfMayConfigure()) return '<div class="card"><div class="small-note">You need the Manage Workflows permission to change this.</div></div>';
  return `<div class="card qf-setup" id="qfSetup">${qfSettingsBody()}
    <div class="row" style="margin-top:14px;gap:8px;align-items:center"><button class="btn primary" id="qfSave" onclick="qfSaveSettings()">Save</button><span class="small-note" id="qfSaved" style="margin:0"></span></div></div>`;
}
async function qfSaveSettings(){
  if(!qfMayConfigure()) return;
  const g = id => document.getElementById('qfS_' + id);
  const before = qfCfg(), next = {};
  ['enabled', 'askByDefault', 'autoAssign', 'notifyApprover', 'notifyAssignee', 'notifyRaiser', 'emailApprover', 'emailAssignee', 'emailRaiser'].forEach(k=>{ next[k] = !!(g(k) && g(k).checked); });
  const pick = (v, ok, d) => ok.indexOf(v) >= 0 ? v : d;
  next.approverMode = pick((g('approverMode') || {}).value, ['manager', 'fixed', 'category'], 'manager');
  next.approverId = (g('approverId') || {}).value || '';
  next.fallbackId = (g('fallbackId') || {}).value || '';
  next.assignMode = pick((g('assignMode') || {}).value, ['approver', 'fixed', 'category'], 'approver');
  next.assigneeId = (g('assigneeId') || {}).value || '';
  const map = (kind) => { const m = {}; document.querySelectorAll('[data-qf-' + kind + ']').forEach(el=>{ if(el.value) m[el.getAttribute('data-qf-' + kind)] = el.value; }); return m; };
  next.approverByCategory = map('ap'); next.assigneeByCategory = map('as');
  if(next.approverMode === 'fixed' && !next.approverId){ alert('Choose the Approval Manager.'); return; }
  if(next.approverMode === 'category' && !next.approverId && !Object.keys(next.approverByCategory).length){ alert('Choose an Approval Manager for at least one category, or one for every category.'); return; }
  if(next.assignMode === 'fixed' && !next.assigneeId){ alert('Choose the team member who resolves queries.'); return; }
  if(next.assignMode === 'category' && !next.assigneeId && !Object.keys(next.assigneeByCategory).length){ alert('Choose a team member for at least one category, or one for every category.'); return; }
  DB.config.qmsFlow = next;
  await save('config');
  const txt = v => (v && typeof v === 'object') ? Object.keys(v).map(k=>k + ': ' + teamName(v[k])).join('; ') : String(v);
  const changes = Object.keys(next).filter(k=>JSON.stringify(before[k]) !== JSON.stringify(next[k])).map(k=>({field: k, oldValue: txt(before[k]), newValue: txt(next[k])}));
  if(changes.length) await logAudit('Setup', 'qmsFlow', 'QMS Automation Changed', changes);
  if(document.getElementById('qfSetup')){ render(); const n = document.getElementById('qfSaved'); if(n) n.textContent = 'Saved.'; }
  else { closeModal(); render(); }
}
