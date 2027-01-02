/* =====================================================================
   COMPLIANCE CENTER — its own module (31-12-2026, b2c_Changes §5)

   Asked: "a new independent module named Compliance Center … a centralized place to manage, monitor and track
   all compliance-related activities across the organization", with tasks and checklists, deadlines and
   reminders, documents and evidence, assignment to team members, pending / completed / overdue tracking,
   history and audit trail, role-based access, reports and dashboards — and "designed so that additional
   compliance categories and workflows can be added dynamically in the future".

   Records
     complianceTasks       one row per obligation to meet: {id, title, description, categoryId, assignTo,
                           reviewer, branch, dueDate, recurrence, remindDays, requireEvidence, requireReview,
                           checklist:[{id, text, done, by, at}], evidence:[{id, name, type, size, at, by}],
                           comments:[{at, by, text}], status, history:[{at, by, action, detail}], …}.
                           The evidence file itself is a key of its own, complianceFile.<id> — as a ticket
                           image or a creative is — so the list stays light.
     complianceCategories  the categories, each with its workflow: the checklist a new task starts with, how
                           often it comes round, how many days ahead to remind, whether evidence is needed
                           and whether somebody reviews it before it counts as done. Added and changed here,
                           by whoever administers the module — nothing about a category is written in code.

   Status (worked out, never typed): Completed · Awaiting Review (submitted, a reviewer to approve) · Overdue
   (past its due date, not done) · Due Soon (inside its reminder window) · In Progress (some of the checklist
   ticked) · Pending. A recurring task, once completed, opens its next occurrence on the next due date.

   Access
     Admin, and anybody with Compliance › View, sees the tasks their scope reaches (own / team / branch /
     all, as everywhere — the server's record rule, access.js RULES.complianceTasks, narrows the read the
     same way). Anybody a task is assigned to, or who reviews it, sees that task whatever their permissions.
     Compliance › Create raises tasks; Edit changes them; Assign hands them on; Delete removes one (kept, marked
     deleted, restorable by an administrator); Approve reviews; Export downloads. The categories and their
     workflows are for an administrator or Manage Module Settings.

   The earlier Setup › Compliance Center (the audit-readiness checklist, complianceItems) is untouched; it is
   reached from here as "Audit readiness".
   ===================================================================== */
window._cc = window._cc || {tab: 'dashboard', status: '', cat: '', who: '', q: '', open: ''};
const CC_RECUR = ['None', 'Monthly', 'Quarterly', 'Half-yearly', 'Yearly'];
const CC_RECUR_MONTHS = {Monthly: 1, Quarterly: 3, 'Half-yearly': 6, Yearly: 12};
const ccFileKey = id => 'complianceFile.' + id;
function ccDefaultCategories(){
  const at = '2026-12-31T00:00:00.000Z';
  const mk = (id, name, description, checklist, recurrence, remindDays, ev, rev)=>({id, name, description, checklist, recurrence, remindDays,
    requireEvidence: ev, requireReview: rev, active: true, createdAt: at, createdBy: 'system', history: []});
  return [
    mk('CCAT-REG', 'Regulatory filing', 'Returns, reports and filings due to SEBI, AMFI, the exchanges or the depositories.',
      ['Prepare the filing', 'Check the figures', 'File / submit', 'Keep the acknowledgement'], 'Quarterly', 10, true, true),
    mk('CCAT-KYC', 'KYC & client due diligence', 'Client KYC, re-KYC, FATCA / CRS and risk-profile reviews.',
      ['Collect the documents', 'Verify against the KRA', 'Update BOSS'], 'None', 7, true, false),
    mk('CCAT-LIC', 'Licences & certifications', 'ARN, EUIN, NISM certificates and registrations that lapse if not renewed.',
      ['Check the expiry', 'Apply for renewal', 'Upload the renewed certificate'], 'Yearly', 30, true, false),
    mk('CCAT-AUD', 'Internal audit', 'The firm\u2019s own periodic checks of its records and processes.',
      ['Pick the sample', 'Check the records', 'Note the findings', 'Agree the actions'], 'Half-yearly', 14, true, true),
    mk('CCAT-DATA', 'Data protection & security', 'Access reviews, backups, password and device policies.',
      ['Review who has access', 'Confirm the backups', 'Record the outcome'], 'Quarterly', 7, false, false),
    mk('CCAT-OTH', 'Other', 'Anything else the firm has to do and be able to show it did.', [], 'None', 7, false, false)];
}
function ccCategories(){ return (DB.complianceCategories || []).filter(c=>c && !c.deletedAt); }
function ccCategory(id){ return ccCategories().find(c=>c.id === id) || (DB.complianceCategories || []).find(c=>c && c.id === id) || null; }
function ccCan(action){ return isAdmin() || can('Compliance', action); }
function ccMayAdminister(){ return isAdmin() || canAdmin('manageModuleSettings'); }
function ccMine(t){ return t && (t.assignTo === currentUser || t.reviewer === currentUser || t.createdBy === currentUser); }
function ccAll(){ return (DB.complianceTasks || []).filter(t=>t && !t.deletedAt); }
/* The tasks this person may see: their scope's, by the module's permission; their own always. */
function ccVisible(){
  const all = ccAll();
  if(isAdmin()) return all;
  const scoped = ccCan('view') ? visibleRecords(all, t=>t.assignTo, t=>t.branch || ((recById(DB.team, t.assignTo) || {}).branch) || '') : [];
  const seen = new Set(scoped.map(t=>t.id));
  return scoped.concat(all.filter(t=>!seen.has(t.id) && ccMine(t)));
}
function ccOpen(){ return isAdmin() || ccCan('view') || ccAll().some(ccMine); }
function ccToday(){ return new Date().toISOString().slice(0, 10); }
function ccDaysTo(d){ return d ? Math.round((new Date(String(d).slice(0, 10) + 'T00:00:00Z') - new Date(ccToday() + 'T00:00:00Z')) / 86400000) : null; }
function ccStatus(t){
  if(!t) return 'Pending';
  if(t.status === 'Completed') return 'Completed';
  if(t.status === 'Awaiting Review') return 'Awaiting Review';
  const d = ccDaysTo(t.dueDate);
  if(d !== null && d < 0) return 'Overdue';
  if(d !== null && d <= (Number(t.remindDays) || 0)) return 'Due Soon';
  if((t.checklist || []).some(c=>c.done) || (t.evidence || []).length) return 'In Progress';
  return 'Pending';
}
const CC_STATUSES = ['Pending', 'In Progress', 'Due Soon', 'Overdue', 'Awaiting Review', 'Completed'];
function ccTone(s){ return s === 'Completed' ? 'ok' : s === 'Overdue' ? 'danger' : s === 'Due Soon' || s === 'Awaiting Review' ? 'warn' : 'info'; }
function ccBadge(s){ return `<span class="badge ${ccTone(s)}">${esc(s)}</span>`; }
function ccTask(id){ return (DB.complianceTasks || []).find(t=>t && t.id === id) || null; }
function ccLog(t, action, detail){
  t.history = t.history || [];
  t.history.push({at: new Date().toISOString(), by: currentUser, action, detail: detail || ''});
  t.updatedAt = new Date().toISOString(); t.updatedBy = currentUser;
}
async function ccSave(t, action, changes){
  await save('complianceTasks');
  await logAudit('Compliance', t.id, action, changes || [{field: 'Task', oldValue: '', newValue: t.title}]);
}
function ccMayWork(t){ return isAdmin() || t.assignTo === currentUser || ccCan('edit'); }
function ccMayReview(t){ return isAdmin() || t.reviewer === currentUser || (ccCan('approve') && t.assignTo !== currentUser); }

/* ---- the page ------------------------------------------------------ */
function viewCompliance(){
  if(!ccOpen()) return `<div class="card"><div class="empty">The Compliance Center is open to administrators, to anybody given
    Compliance › View in Setup › Users &amp; Access, and to whoever a compliance task is assigned to.</div></div>`;
  const s = window._cc;
  const tabs = [['dashboard', 'Dashboard'], ['tasks', 'Tasks'], ['reports', 'Reports'], ['categories', 'Categories & Workflows']];
  const bar = `<div class="between" style="margin-bottom:10px;flex-wrap:wrap;gap:8px">
      <div class="pill-row" id="ccTabs">${tabs.map(([k, l])=>`<button class="btn sm ${s.tab === k ? 'primary' : ''}" data-cc-tab="${k}" onclick="window._cc.tab='${k}'; render()">${esc(l)}</button>`).join('')}</div>
      <div class="row" style="gap:8px">${ccCan('create') ? `<button class="btn primary" id="ccNew" onclick="ccEdit('')">+ New compliance task</button>` : ''}
        ${typeof settingsTabOpen === 'function' && canAdmin('manageModuleSettings') ? `<button class="btn" onclick="navigate('compliancecenter')">🛡 Audit readiness</button>` : ''}</div></div>`;
  let body = '';
  if(s.tab === 'tasks') body = ccTasksHtml();
  else if(s.tab === 'reports') body = ccReportsHtml();
  else if(s.tab === 'categories') body = ccCategoriesHtml();
  else body = ccDashboardHtml();
  if(s.open) setTimeout(()=>{ const id = window._cc.open; window._cc.open = ''; if(ccTask(id)) ccShow(id); }, 0);
  return bar + body;
}
function ccCounts(rows){
  const out = {total: rows.length}; CC_STATUSES.forEach(k=>{ out[k] = 0; });
  rows.forEach(t=>{ out[ccStatus(t)]++; });
  return out;
}
function ccDashboardHtml(){
  const rows = ccVisible(), c = ccCounts(rows);
  const month = ccToday().slice(0, 7);
  const doneMonth = rows.filter(t=>t.status === 'Completed' && String(t.completedAt || '').slice(0, 7) === month).length;
  const done = rows.filter(t=>t.status === 'Completed');
  const onTime = done.filter(t=>!t.dueDate || String(t.completedAt || '').slice(0, 10) <= t.dueDate).length;
  const byCat = ccCategories().map(cat=>({cat, list: rows.filter(t=>t.categoryId === cat.id)})).filter(x=>x.list.length);
  const people = {}; rows.forEach(t=>{ (people[t.assignTo || ''] = people[t.assignTo || ''] || []).push(t); });
  const next = rows.filter(t=>t.status !== 'Completed' && t.status !== 'Awaiting Review').sort((a, b)=>String(a.dueDate || '9').localeCompare(String(b.dueDate || '9'))).slice(0, 8);
  const go = st => `window._cc.tab='tasks'; window._cc.status='${st}'; render()`;
  return `
    ${kpiCards([
      {label: 'All tasks', value: c.total, tone: 'info', onclick: go('')},
      {label: 'Pending', value: c.Pending + c['In Progress'], tone: 'purple', onclick: go('open')},
      {label: 'Due soon', value: c['Due Soon'], tone: 'warn', onclick: go('Due Soon')},
      {label: 'Overdue', value: c.Overdue, tone: 'danger', onclick: go('Overdue')},
      {label: 'Awaiting review', value: c['Awaiting Review'], tone: 'warn', onclick: go('Awaiting Review')},
      {label: 'Completed this month', value: doneMonth, tone: 'ok', onclick: go('Completed')},
      {label: 'Completed on time', value: done.length ? Math.round(onTime / done.length * 100) + '%' : '—', tone: 'ok'}])}
    <div class="grid2" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px;margin-top:12px">
      <div class="card"><b>Next due</b>
        <div class="table-wrap" style="margin-top:8px"><table id="ccNext"><thead><tr><th>Task</th><th>Assigned to</th><th>Due</th><th>Status</th></tr></thead><tbody>
        ${next.map(t=>`<tr class="row-clickable" onclick="ccShow('${jsq(t.id)}')"><td><b>${esc(t.title)}</b><div class="small-note" style="margin:0">${esc((ccCategory(t.categoryId) || {}).name || '')}</div></td>
          <td>${esc(teamName(t.assignTo))}</td><td>${t.dueDate ? fmtDate(t.dueDate) : '—'}</td><td>${ccBadge(ccStatus(t))}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">Nothing outstanding.</td></tr>'}
        </tbody></table></div></div>
      <div class="card"><b>By category</b>
        <div class="table-wrap" style="margin-top:8px"><table id="ccByCat"><thead><tr><th>Category</th><th style="text-align:right">Open</th><th style="text-align:right">Overdue</th><th style="text-align:right">Completed</th></tr></thead><tbody>
        ${byCat.map(x=>{ const k = ccCounts(x.list); return `<tr class="row-clickable" onclick="window._cc.tab='tasks'; window._cc.cat='${jsq(x.cat.id)}'; window._cc.status=''; render()"><td>${esc(x.cat.name)}</td>
          <td style="text-align:right">${k.total - k.Completed}</td><td style="text-align:right">${k.Overdue ? `<b style="color:var(--danger)">${k.Overdue}</b>` : 0}</td><td style="text-align:right">${k.Completed}</td></tr>`; }).join('') || '<tr><td colspan="4" class="empty">No tasks yet.</td></tr>'}
        </tbody></table></div></div>
      <div class="card"><b>By person</b>
        <div class="table-wrap" style="margin-top:8px"><table id="ccByPerson"><thead><tr><th>Person</th><th style="text-align:right">Open</th><th style="text-align:right">Overdue</th><th style="text-align:right">Completed</th></tr></thead><tbody>
        ${Object.keys(people).map(id=>{ const k = ccCounts(people[id]); return `<tr class="row-clickable" onclick="window._cc.tab='tasks'; window._cc.who='${jsq(id)}'; window._cc.status=''; render()"><td>${esc(id ? teamName(id) : 'Unassigned')}</td>
          <td style="text-align:right">${k.total - k.Completed}</td><td style="text-align:right">${k.Overdue ? `<b style="color:var(--danger)">${k.Overdue}</b>` : 0}</td><td style="text-align:right">${k.Completed}</td></tr>`; }).join('') || '<tr><td colspan="4" class="empty">No tasks yet.</td></tr>'}
        </tbody></table></div></div>
    </div>`;
}
function ccFiltered(){
  const s = window._cc, q = String(s.q || '').toLowerCase();
  return ccVisible().filter(t=>{
    const st = ccStatus(t);
    if(s.status === 'open' ? (st === 'Completed') : (s.status && st !== s.status)) return false;
    if(s.cat && t.categoryId !== s.cat) return false;
    if(s.who && (t.assignTo || '') !== s.who) return false;
    if(q && !(String(t.title || '') + ' ' + (t.description || '') + ' ' + teamName(t.assignTo)).toLowerCase().includes(q)) return false;
    return true;
  }).sort((a, b)=>String(a.dueDate || '9').localeCompare(String(b.dueDate || '9')));
}
function ccFilterBar(){
  const s = window._cc, rows = ccVisible();
  const people = [...new Set(rows.map(t=>t.assignTo || ''))];
  return `<div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:10px">
    <input class="list-sort" id="ccQ" placeholder="Search tasks" value="${esc(s.q || '')}" onchange="window._cc.q=this.value; render()" style="min-width:200px">
    <select class="list-sort" id="ccStatus" onchange="window._cc.status=this.value; render()"><option value="">Every status</option><option value="open" ${s.status === 'open' ? 'selected' : ''}>Not completed</option>
      ${CC_STATUSES.map(x=>`<option ${s.status === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>
    <select class="list-sort" id="ccCat" onchange="window._cc.cat=this.value; render()"><option value="">Every category</option>${ccCategories().map(c=>`<option value="${esc(c.id)}" ${s.cat === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
    <select class="list-sort" id="ccWho" onchange="window._cc.who=this.value; render()"><option value="">Everybody</option>${people.map(id=>`<option value="${esc(id)}" ${s.who === id ? 'selected' : ''}>${esc(id ? teamName(id) : 'Unassigned')}</option>`).join('')}</select>
    ${s.status || s.cat || s.who || s.q ? `<button class="btn sm ghost" onclick="Object.assign(window._cc,{status:'',cat:'',who:'',q:''}); render()">Clear</button>` : ''}
  </div>`;
}
function ccTasksHtml(){
  const rows = ccFiltered();
  return ccFilterBar() + `<div class="card"><div class="table-wrap"><table id="ccTasks"><thead><tr><th>Task</th><th>Category</th><th>Assigned to</th><th>Due</th><th>Checklist</th><th>Evidence</th><th>Status</th></tr></thead><tbody>
    ${rows.map(t=>{ const cl = t.checklist || []; return `<tr class="row-clickable" data-cc="${esc(t.id)}" onclick="ccShow('${jsq(t.id)}')">
      <td><b>${esc(t.title)}</b>${t.recurrence && t.recurrence !== 'None' ? ` <span class="small-note" style="margin:0">🔁 ${esc(t.recurrence)}</span>` : ''}</td>
      <td>${esc((ccCategory(t.categoryId) || {}).name || '—')}</td><td>${esc(teamName(t.assignTo))}</td>
      <td>${t.dueDate ? fmtDate(t.dueDate) : '—'}</td><td>${cl.length ? cl.filter(c=>c.done).length + ' / ' + cl.length : '—'}</td>
      <td>${(t.evidence || []).length || (t.requireEvidence ? '<span style="color:var(--warn)">needed</span>' : '—')}</td><td>${ccBadge(ccStatus(t))}</td></tr>`; }).join('')
      || '<tr><td colspan="7" class="empty">No compliance task matches.</td></tr>'}
  </tbody></table></div></div><div class="small-note">${rows.length} task${rows.length === 1 ? '' : 's'}.</div>`;
}
function ccReportsHtml(){
  const rows = ccFiltered();
  const c = ccCounts(rows);
  return ccFilterBar() + kpiCards([
      {label: 'Tasks in this report', value: c.total, tone: 'info'}, {label: 'Completed', value: c.Completed, tone: 'ok'},
      {label: 'Overdue', value: c.Overdue, tone: 'danger'}, {label: 'Awaiting review', value: c['Awaiting Review'], tone: 'warn'}])
    + `<div class="card" style="margin-top:10px"><div class="between"><b>Compliance register</b>${ccCan('export') ? `<button class="btn" id="ccExport" onclick="ccDownload()">⬇ Download Excel</button>` : ''}</div>
      <div class="small-note">The filters above choose what goes in. Every task, its category, person, dates, checklist, evidence and status;
      a second sheet carries each task's history.</div></div>`;
}
function ccReportRows(){
  const rows = ccFiltered();
  const head = ['Task', 'Category', 'Assigned to', 'Reviewer', 'Branch', 'Due date', 'Recurrence', 'Status', 'Checklist done', 'Checklist items', 'Evidence files', 'Completed on', 'Completed by', 'Created on', 'Created by'];
  const body = rows.map(t=>[t.title, (ccCategory(t.categoryId) || {}).name || '', teamName(t.assignTo), t.reviewer ? teamName(t.reviewer) : '', t.branch || '',
    t.dueDate || '', t.recurrence || 'None', ccStatus(t), (t.checklist || []).filter(x=>x.done).length, (t.checklist || []).length, (t.evidence || []).length,
    String(t.completedAt || '').slice(0, 10), t.completedBy ? teamName(t.completedBy) : '', String(t.createdAt || '').slice(0, 10), teamName(t.createdBy)]);
  const hist = [['Task', 'When', 'Who', 'What', 'Detail']];
  rows.forEach(t=>(t.history || []).forEach(h=>hist.push([t.title, String(h.at || '').replace('T', ' ').slice(0, 16), teamName(h.by), h.action, h.detail || ''])));
  return {head, body, hist};
}
function ccDownload(){
  if(!ccCan('export')){ alert('Downloading the compliance register needs Compliance › Export.'); return; }
  const r = ccReportRows();
  downloadXlsx([{name: 'Compliance register', rows: [r.head].concat(r.body)}, {name: 'History', rows: r.hist}], 'BOSS_compliance_register_' + ccToday() + '.xlsx');
}

/* ---- one task ------------------------------------------------------- */
function ccShow(id){
  const t = ccTask(id);
  if(!t || !(isAdmin() || ccVisible().some(x=>x.id === id))){ alert('That compliance task is not one you can open.'); return; }
  const st = ccStatus(t), work = ccMayWork(t) && t.status !== 'Completed' && t.status !== 'Awaiting Review';
  const cat = ccCategory(t.categoryId) || {};
  const cl = t.checklist || [];
  openModal(`
    <div class="between"><div><h3 style="margin:0">${esc(t.title)}</h3><div class="small-note" style="margin:2px 0 0">${esc(cat.name || '')}${t.recurrence && t.recurrence !== 'None' ? ' · 🔁 ' + esc(t.recurrence) : ''}</div></div>${ccBadge(st)}</div>
    ${t.description ? `<p style="white-space:pre-wrap;margin:10px 0">${esc(t.description)}</p>` : ''}
    <div class="row" style="gap:16px;flex-wrap:wrap;margin:8px 0" id="ccFacts">
      <div><div class="small-note" style="margin:0">Assigned to</div><b>${esc(teamName(t.assignTo))}</b></div>
      <div><div class="small-note" style="margin:0">Due</div><b>${t.dueDate ? fmtDate(t.dueDate) : '—'}</b></div>
      ${t.reviewer || t.requireReview ? `<div><div class="small-note" style="margin:0">Reviewer</div><b>${esc(t.reviewer ? teamName(t.reviewer) : 'Anyone with Compliance › Approve')}</b></div>` : ''}
      <div><div class="small-note" style="margin:0">Reminder</div><b>${Number(t.remindDays) || 0} days before</b></div>
      ${t.completedAt ? `<div><div class="small-note" style="margin:0">Completed</div><b>${fmtDate(t.completedAt)} · ${esc(teamName(t.completedBy))}</b></div>` : ''}</div>
    <div class="section-title">Checklist</div>
    <div id="ccChecklist">${cl.map(c=>`<label class="row" style="gap:8px;margin:4px 0"><input type="checkbox" ${c.done ? 'checked' : ''} ${work ? '' : 'disabled'} onchange="ccTick('${jsq(t.id)}','${jsq(c.id)}',this.checked)">
      <span>${esc(c.text)}</span>${c.done && c.by ? `<span class="small-note" style="margin:0">— ${esc(teamName(c.by))}, ${fmtDate(c.at)}</span>` : ''}</label>`).join('') || '<div class="small-note">No checklist.</div>'}</div>
    <div class="section-title">Documents &amp; evidence ${t.requireEvidence ? '<span class="small-note" style="margin:0">(needed before it can be completed)</span>' : ''}</div>
    <div id="ccEvidence">${(t.evidence || []).map(e=>`<div class="row" style="gap:8px;margin:3px 0">📎 <a href="javascript:void(0)" onclick="ccOpenFile('${jsq(e.id)}')">${esc(e.name)}</a>
      <span class="small-note" style="margin:0">${Math.round((e.size || 0) / 1024)} KB · ${esc(teamName(e.by))} · ${fmtDate(e.at)}</span></div>`).join('') || '<div class="small-note">Nothing attached yet.</div>'}</div>
    ${work ? `<input type="file" id="ccFile" multiple style="margin-top:6px" onchange="ccAttach('${jsq(t.id)}', this.files)">` : ''}
    <div class="section-title">Comments</div>
    <div id="ccComments">${(t.comments || []).map(c=>`<div style="margin:4px 0"><b>${esc(teamName(c.by))}</b> <span class="small-note" style="margin:0">${String(c.at || '').replace('T', ' ').slice(0, 16)}</span><div style="white-space:pre-wrap">${esc(c.text)}</div></div>`).join('') || '<div class="small-note">No comments.</div>'}</div>
    <div class="row" style="gap:6px;margin-top:6px"><input id="ccComment" placeholder="Add a comment" style="flex:1"><button class="btn sm" onclick="ccComment('${jsq(t.id)}')">Add</button></div>
    <details style="margin-top:12px"><summary><b>History</b> (${(t.history || []).length})</summary><div id="ccHistory">${(t.history || []).slice().reverse().map(h=>`<div class="small-note" style="margin:3px 0">${String(h.at || '').replace('T', ' ').slice(0, 16)} · <b>${esc(teamName(h.by))}</b> · ${esc(h.action)}${h.detail ? ' — ' + esc(h.detail) : ''}</div>`).join('')}</div></details>
    <div class="row" style="gap:8px;justify-content:flex-end;margin-top:14px;flex-wrap:wrap" id="ccActions">
      ${work ? `<button class="btn primary" id="ccDone" onclick="ccComplete('${jsq(t.id)}')">${t.requireReview ? 'Submit for review' : 'Mark completed'}</button>` : ''}
      ${t.status === 'Awaiting Review' && ccMayReview(t) ? `<button class="btn primary" id="ccApprove" onclick="ccReview('${jsq(t.id)}', true)">Approve</button><button class="btn" id="ccSendBack" onclick="ccReview('${jsq(t.id)}', false)">Send back</button>` : ''}
      ${t.status === 'Completed' && (isAdmin() || ccCan('edit')) ? `<button class="btn" id="ccReopen" onclick="ccReopen('${jsq(t.id)}')">Reopen</button>` : ''}
      ${ccCan('edit') ? `<button class="btn" onclick="ccEdit('${jsq(t.id)}')">Edit</button>` : ''}
      ${ccCan('delete') ? `<button class="btn danger" onclick="ccDelete('${jsq(t.id)}')">Delete</button>` : ''}
      <button class="btn ghost" onclick="closeModal()">Close</button></div>`);
}
async function ccTick(id, itemId, on){
  const t = ccTask(id); if(!t || !ccMayWork(t)) return;
  const c = (t.checklist || []).find(x=>x.id === itemId); if(!c) return;
  c.done = !!on; if(on){ c.by = currentUser; c.at = new Date().toISOString(); } else { delete c.by; delete c.at; }
  ccLog(t, on ? 'Checklist ticked' : 'Checklist unticked', c.text);
  await ccSave(t, 'Compliance Checklist Updated', [{field: c.text, oldValue: on ? 'Not done' : 'Done', newValue: on ? 'Done' : 'Not done'}]);
  ccShow(id); render();
}
async function ccAttach(id, files){
  const t = ccTask(id); if(!t || !ccMayWork(t)) return;
  const max = 10 * 1024 * 1024;
  for(const f of Array.from(files || [])){
    if(f.size > max){ alert('“' + f.name + '” is over 10 MB.'); continue; }
    const dataUrl = await new Promise((res, rej)=>{ const r = new FileReader(); r.onload = ()=>res(r.result); r.onerror = ()=>rej(r.error); r.readAsDataURL(f); });
    const eid = uid('CCEV');
    if(await sset(ccFileKey(eid), {name: f.name, type: f.type || '', dataUrl}) === false){ alert('“' + f.name + '” could not be saved. Please try again.'); continue; }
    (t.evidence = t.evidence || []).push({id: eid, name: f.name, type: f.type || '', size: f.size, at: new Date().toISOString(), by: currentUser});
    ccLog(t, 'Evidence attached', f.name);
  }
  await ccSave(t, 'Compliance Evidence Attached', [{field: 'Evidence', oldValue: '', newValue: (t.evidence || []).map(e=>e.name).join(', ')}]);
  ccShow(id); render();
}
async function ccOpenFile(eid){
  const f = await sget(ccFileKey(eid), null);
  if(!f || !f.dataUrl){ alert('That file is not there any more.'); return; }
  const a = document.createElement('a'); a.href = f.dataUrl; a.download = f.name || 'evidence'; document.body.appendChild(a); a.click(); a.remove();
}
async function ccComment(id){
  const t = ccTask(id); if(!t) return;
  const el = document.getElementById('ccComment'), text = String((el && el.value) || '').trim();
  if(!text) return;
  (t.comments = t.comments || []).push({at: new Date().toISOString(), by: currentUser, text});
  ccLog(t, 'Comment', text.slice(0, 120));
  await ccSave(t, 'Compliance Comment Added', [{field: 'Comment', oldValue: '', newValue: text.slice(0, 200)}]);
  ccShow(id);
}
/* What still stands between a task and done. */
function ccBlockers(t){
  const out = [];
  const left = (t.checklist || []).filter(c=>!c.done);
  if(left.length) out.push(left.length + ' checklist item' + (left.length === 1 ? '' : 's') + ' not done');
  if(t.requireEvidence && !(t.evidence || []).length) out.push('no evidence attached');
  return out;
}
async function ccComplete(id){
  const t = ccTask(id); if(!t || !ccMayWork(t)) return;
  const b = ccBlockers(t);
  if(b.length){ alert('Not yet: ' + b.join('; ') + '.'); return; }
  const was = ccStatus(t);
  if(t.requireReview){
    t.status = 'Awaiting Review'; t.submittedAt = new Date().toISOString(); t.submittedBy = currentUser;
    ccLog(t, 'Submitted for review');
    await ccSave(t, 'Compliance Task Submitted', [{field: 'Status', oldValue: was, newValue: 'Awaiting Review'}]);
    const who = t.reviewer ? [t.reviewer] : (DB.team || []).filter(m=>isMemberActive(m) && m.id !== currentUser && (isAdmin(m) || (m.perms && m.perms.Compliance && m.perms.Compliance.approve))).map(m=>m.id);
    if(who.length) await notifyUsers(who, {title: 'Compliance task to review: ' + t.title, body: teamName(currentUser) + ' has submitted it.', view: 'compliance', arg: t.id, kind: 'compliance'});
  } else await ccFinish(t, was);
  ccShow(id); render();
}
async function ccFinish(t, was){
  t.status = 'Completed'; t.completedAt = new Date().toISOString(); t.completedBy = t.submittedBy || currentUser;
  ccLog(t, 'Completed');
  const next = ccNextOccurrence(t);
  await ccSave(t, 'Compliance Task Completed', [{field: 'Status', oldValue: was, newValue: 'Completed'}]);
  if(next){
    DB.complianceTasks.push(next);
    await ccSave(next, 'Compliance Task Created', [{field: 'Task', oldValue: '', newValue: next.title + ' (next ' + t.recurrence + ' occurrence, due ' + next.dueDate + ')'}]);
    if(next.assignTo && next.assignTo !== currentUser) await notifyUser(next.assignTo, {title: 'Compliance task: ' + next.title, body: 'Due ' + fmtDate(next.dueDate), view: 'compliance', arg: next.id, kind: 'compliance'});
  }
}
/* A recurring task's next round: the same task, the checklist cleared, due one period after this one was due. */
function ccNextOccurrence(t){
  const n = CC_RECUR_MONTHS[t.recurrence];
  if(!n || !t.dueDate) return null;
  if((DB.complianceTasks || []).some(x=>x && !x.deletedAt && x.previousId === t.id)) return null;
  const now = new Date().toISOString();
  const next = {id: uid('CMP'), title: t.title, description: t.description || '', categoryId: t.categoryId, assignTo: t.assignTo, reviewer: t.reviewer || '',
    branch: t.branch || '', dueDate: addInterval(t.dueDate, n, 'Months'), recurrence: t.recurrence, remindDays: t.remindDays,
    requireEvidence: !!t.requireEvidence, requireReview: !!t.requireReview,
    checklist: (t.checklist || []).map(c=>({id: uid('CCI'), text: c.text, done: false})), evidence: [], comments: [],
    status: 'Open', previousId: t.id, createdAt: now, createdBy: currentUser, history: []};
  ccLog(next, 'Created', 'next ' + t.recurrence + ' occurrence of a completed task');
  return next;
}
async function ccReview(id, ok){
  const t = ccTask(id); if(!t || t.status !== 'Awaiting Review' || !ccMayReview(t)) return;
  if(ok){ t.reviewedBy = currentUser; t.reviewedAt = new Date().toISOString(); ccLog(t, 'Approved'); await ccFinish(t, 'Awaiting Review'); }
  else {
    const why = String(prompt('Why is it going back? (the assignee will see this)') || '').trim();
    t.status = 'Open'; ccLog(t, 'Sent back', why);
    await ccSave(t, 'Compliance Task Sent Back', [{field: 'Status', oldValue: 'Awaiting Review', newValue: 'Open' + (why ? ' — ' + why : '')}]);
    if(t.assignTo) await notifyUser(t.assignTo, {title: 'Compliance task sent back: ' + t.title, body: why || 'Please look at it again.', view: 'compliance', arg: t.id, kind: 'compliance'});
  }
  ccShow(id); render();
}
async function ccReopen(id){
  const t = ccTask(id); if(!t || !(isAdmin() || ccCan('edit'))) return;
  const why = String(prompt('Why is it being reopened?') || '').trim();
  t.status = 'Open'; ccLog(t, 'Reopened', why);
  await ccSave(t, 'Compliance Task Reopened', [{field: 'Status', oldValue: 'Completed', newValue: 'Open' + (why ? ' — ' + why : '')}]);
  ccShow(id); render();
}
async function ccDelete(id){
  const t = ccTask(id); if(!t || !ccCan('delete')) return;
  if(!confirm('Delete “' + t.title + '”?\n\nIt is kept, with its history and evidence, and an administrator can bring it back.')) return;
  t.deletedAt = new Date().toISOString(); t.deletedBy = currentUser; ccLog(t, 'Deleted');
  await ccSave(t, 'Compliance Task Deleted', [{field: 'Task', oldValue: t.title, newValue: '(deleted)'}]);
  closeModal(); render();
}

/* ---- raising and changing a task ------------------------------------ */
function ccEdit(id){
  const t = id ? ccTask(id) : null;
  if(t ? !ccCan('edit') : !ccCan('create')){ alert(t ? 'Changing a compliance task needs Compliance › Edit.' : 'Raising a compliance task needs Compliance › Create.'); return; }
  const cats = ccCategories().filter(c=>c.active !== false || (t && t.categoryId === c.id));
  const people = (DB.team || []).filter(m=>isMemberActive(m));
  const v = t || {categoryId: (cats[0] || {}).id || '', assignTo: currentUser, recurrence: 'None', remindDays: 7, checklist: []};
  const opts = (sel, list) => list.map(m=>`<option value="${esc(m.id)}" ${sel === m.id ? 'selected' : ''}>${esc(m.name || m.id)}</option>`).join('');
  openModal(`<h3 style="margin-top:0">${t ? 'Change compliance task' : 'New compliance task'}</h3>
    <div class="form-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
      <label style="grid-column:1/-1">Title<input id="cc_title" value="${esc(v.title || '')}"></label>
      <label>Category<select id="cc_cat" onchange="ccCatPicked(this.value)">${cats.map(c=>`<option value="${esc(c.id)}" ${v.categoryId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label>
      <label>Due date<input type="date" id="cc_due" value="${esc(v.dueDate || '')}"></label>
      <label>Assigned to<select id="cc_to" ${t && !ccCan('assign') && t.assignTo ? 'disabled' : ''}>${opts(v.assignTo, people)}</select></label>
      <label>Reviewer (optional)<select id="cc_rev"><option value="">—</option>${opts(v.reviewer, people)}</select></label>
      <label>Recurrence<select id="cc_rec">${CC_RECUR.map(r=>`<option ${(v.recurrence || 'None') === r ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
      <label>Remind this many days before<input type="number" min="0" id="cc_rem" value="${Number(v.remindDays) || 0}"></label>
      <label><input type="checkbox" id="cc_ev" ${v.requireEvidence ? 'checked' : ''}> Evidence needed before completing</label>
      <label><input type="checkbox" id="cc_rv" ${v.requireReview ? 'checked' : ''}> Reviewed before it counts as done</label>
      <label style="grid-column:1/-1">Description<textarea id="cc_desc" rows="3">${esc(v.description || '')}</textarea></label>
      <label style="grid-column:1/-1">Checklist — one item per line<textarea id="cc_list" rows="4">${esc((v.checklist || []).map(c=>c.text).join('\n'))}</textarea></label>
    </div>
    <div class="row" style="gap:8px;justify-content:flex-end;margin-top:12px"><button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" id="ccSaveTask" onclick="ccSaveTask('${jsq(id || '')}')">${t ? 'Save' : 'Create'}</button></div>`);
  if(!t) ccCatPicked(v.categoryId);
}
/* A new task takes its category's workflow: checklist, recurrence, reminder, evidence and review. */
function ccCatPicked(catId){
  const c = ccCategory(catId); if(!c) return;
  const set = (id, val, prop) => { const el = document.getElementById(id); if(el) el[prop || 'value'] = val; };
  set('cc_list', (c.checklist || []).join('\n')); set('cc_rec', c.recurrence || 'None'); set('cc_rem', Number(c.remindDays) || 0);
  set('cc_ev', !!c.requireEvidence, 'checked'); set('cc_rv', !!c.requireReview, 'checked');
}
async function ccSaveTask(id, values){
  const t = id ? ccTask(id) : null;
  if(t ? !ccCan('edit') : !ccCan('create')) return null;
  const g = k => values ? values[k] : (document.getElementById('cc_' + k) || {});
  const val = k => values ? values[k] : g(k).value;
  const chk = k => values ? !!values[k] : !!g(k).checked;
  const title = String(val('title') || '').trim();
  if(!title){ alert('Give the task a title.'); return null; }
  const due = String(val('due') || '');
  if(!due){ alert('Give the task a due date.'); return null; }
  let assignTo = String(val('to') || '');
  if(t && t.assignTo && assignTo !== t.assignTo && !ccCan('assign')) assignTo = t.assignTo;
  const lines = String(val('list') || '').split('\n').map(x=>x.trim()).filter(Boolean);
  const now = new Date().toISOString();
  const row = t || {id: uid('CMP'), createdAt: now, createdBy: currentUser, status: 'Open', evidence: [], comments: [], history: []};
  const before = t ? JSON.parse(JSON.stringify(t)) : null;
  const old = (row.checklist || []);
  Object.assign(row, {title, description: String(val('desc') || '').trim(), categoryId: String(val('cat') || ''), dueDate: due, assignTo,
    reviewer: String(val('rev') || ''), recurrence: CC_RECUR.indexOf(val('rec')) >= 0 ? val('rec') : 'None', remindDays: Math.max(0, Number(val('rem')) || 0),
    requireEvidence: chk('ev'), requireReview: chk('rv'),
    checklist: lines.map(text=>old.find(c=>c.text === text) || {id: uid('CCI'), text, done: false}),
    branch: (recById(DB.team, assignTo) || {}).branch || row.branch || ''});
  const changes = [];
  if(before){
    ['title', 'categoryId', 'dueDate', 'assignTo', 'reviewer', 'recurrence', 'remindDays', 'requireEvidence', 'requireReview', 'description'].forEach(k=>{
      if(String(before[k] == null ? '' : before[k]) !== String(row[k] == null ? '' : row[k])) changes.push({field: k, oldValue: String(before[k] == null ? '' : before[k]), newValue: String(row[k] == null ? '' : row[k])});
    });
    if(before.checklist.map(c=>c.text).join('\n') !== row.checklist.map(c=>c.text).join('\n')) changes.push({field: 'checklist', oldValue: before.checklist.length + ' items', newValue: row.checklist.length + ' items'});
    ccLog(row, 'Changed', changes.map(c=>c.field).join(', '));
  } else { ccLog(row, 'Created'); DB.complianceTasks = DB.complianceTasks || []; DB.complianceTasks.push(row); }
  await ccSave(row, before ? 'Compliance Task Updated' : 'Compliance Task Created', before ? (changes.length ? changes : [{field: 'Task', oldValue: '', newValue: 'no change'}]) : null);
  if(row.assignTo && row.assignTo !== currentUser && (!before || before.assignTo !== row.assignTo))
    await notifyUser(row.assignTo, {title: 'Compliance task assigned: ' + row.title, body: 'Due ' + fmtDate(row.dueDate), view: 'compliance', arg: row.id, kind: 'compliance'});
  if(!values){ closeModal(); render(); }
  return row;
}

/* ---- categories & workflows ----------------------------------------- */
function ccCategoriesHtml(){
  const may = ccMayAdminister();
  const all = (DB.complianceCategories || []).filter(c=>c && !c.deletedAt);
  return `<div class="card"><div class="between"><div><b>Categories &amp; workflows</b><div class="small-note" style="margin:0">Each category carries the workflow a new task in it starts with.
      Add one whenever a new kind of obligation comes up — nothing here is fixed in the code.</div></div>
      ${may ? `<button class="btn primary" id="ccNewCat" onclick="ccEditCat('')">+ Add category</button>` : ''}</div>
    <div class="table-wrap" style="margin-top:8px"><table id="ccCats"><thead><tr><th>Category</th><th>Checklist</th><th>Recurrence</th><th>Reminder</th><th>Evidence</th><th>Review</th><th>Tasks</th><th></th></tr></thead><tbody>
    ${all.map(c=>`<tr><td><b>${esc(c.name)}</b>${c.active === false ? ' <span class="badge">Off</span>' : ''}<div class="small-note" style="margin:0">${esc(c.description || '')}</div></td>
      <td>${(c.checklist || []).length} item${(c.checklist || []).length === 1 ? '' : 's'}</td><td>${esc(c.recurrence || 'None')}</td><td>${Number(c.remindDays) || 0} days</td>
      <td>${c.requireEvidence ? 'Needed' : '—'}</td><td>${c.requireReview ? 'Reviewed' : '—'}</td><td>${ccAll().filter(t=>t.categoryId === c.id).length}</td>
      <td>${may ? `<button class="btn sm" onclick="ccEditCat('${jsq(c.id)}')">Edit</button>` : ''}</td></tr>`).join('')}
    </tbody></table></div></div>`;
}
function ccEditCat(id){
  if(!ccMayAdminister()){ alert('Categories and workflows are for an administrator or Manage Module Settings.'); return; }
  const c = id ? ccCategory(id) : {name: '', description: '', checklist: [], recurrence: 'None', remindDays: 7, requireEvidence: false, requireReview: false, active: true};
  openModal(`<h3 style="margin-top:0">${id ? 'Change category' : 'New category'}</h3>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
      <label style="grid-column:1/-1">Name<input id="ccc_name" value="${esc(c.name || '')}"></label>
      <label style="grid-column:1/-1">Description<input id="ccc_desc" value="${esc(c.description || '')}"></label>
      <label>Recurrence<select id="ccc_rec">${CC_RECUR.map(r=>`<option ${(c.recurrence || 'None') === r ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
      <label>Remind days before<input type="number" min="0" id="ccc_rem" value="${Number(c.remindDays) || 0}"></label>
      <label><input type="checkbox" id="ccc_ev" ${c.requireEvidence ? 'checked' : ''}> Evidence needed</label>
      <label><input type="checkbox" id="ccc_rv" ${c.requireReview ? 'checked' : ''}> Reviewed before done</label>
      <label><input type="checkbox" id="ccc_on" ${c.active !== false ? 'checked' : ''}> In use (offered for new tasks)</label>
      <label style="grid-column:1/-1">Checklist — one item per line<textarea id="ccc_list" rows="5">${esc((c.checklist || []).join('\n'))}</textarea></label>
    </div>
    <div class="small-note">A change applies to tasks raised from now on; tasks already raised keep what they were given.</div>
    <div class="row" style="gap:8px;justify-content:flex-end;margin-top:12px"><button class="btn ghost" onclick="closeModal()">Cancel</button>
      <button class="btn primary" id="ccSaveCat" onclick="ccSaveCat('${jsq(id || '')}')">Save</button></div>`);
}
async function ccSaveCat(id, values){
  if(!ccMayAdminister()) return null;
  const el = k => document.getElementById('ccc_' + k) || {};
  const v = values || {name: el('name').value, description: el('desc').value, recurrence: el('rec').value, remindDays: el('rem').value,
    requireEvidence: !!el('ev').checked, requireReview: !!el('rv').checked, active: !!el('on').checked, checklist: String(el('list').value || '').split('\n')};
  const name = String(v.name || '').trim();
  if(!name){ alert('Give the category a name.'); return null; }
  if((DB.complianceCategories || []).some(c=>c && !c.deletedAt && c.id !== id && String(c.name).trim().toLowerCase() === name.toLowerCase())){ alert('There is already a category called “' + name + '”.'); return null; }
  if(!Array.isArray(DB.complianceCategories) || !DB.complianceCategories.length) DB.complianceCategories = ccDefaultCategories();
  const now = new Date().toISOString();
  let c = id ? DB.complianceCategories.find(x=>x.id === id) : null;
  const before = c ? JSON.stringify(c) : '';
  if(!c){ c = {id: uid('CCAT'), createdAt: now, createdBy: currentUser, history: []}; DB.complianceCategories.push(c); }
  Object.assign(c, {name, description: String(v.description || '').trim(), recurrence: CC_RECUR.indexOf(v.recurrence) >= 0 ? v.recurrence : 'None',
    remindDays: Math.max(0, Number(v.remindDays) || 0), requireEvidence: !!v.requireEvidence, requireReview: !!v.requireReview, active: v.active !== false,
    checklist: (Array.isArray(v.checklist) ? v.checklist : String(v.checklist || '').split('\n')).map(x=>String(x).trim()).filter(Boolean), updatedAt: now, updatedBy: currentUser});
  (c.history = c.history || []).push({at: now, by: currentUser, action: before ? 'Changed' : 'Created'});
  await save('complianceCategories');
  await logAudit('Compliance', c.id, before ? 'Compliance Category Updated' : 'Compliance Category Created', [{field: 'Category', oldValue: before ? JSON.parse(before).name : '', newValue: name}]);
  if(!values){ closeModal(); render(); }
  return c;
}

/* ---- reminders -------------------------------------------------------
   Once a day, on the first page load that sees it: whoever a task is assigned to hears when it comes inside
   its reminder window, and again (with its reviewer and whoever raised it) the day it goes overdue. Each is
   sent once per due date, marked on the task, so two people opening BOSS do not send it twice. */
async function ccDailyReminders(){
  const rows = (DB.complianceTasks || []).filter(t=>t && !t.deletedAt && t.status !== 'Completed' && t.status !== 'Awaiting Review' && t.dueDate);
  let changed = false;
  for(const t of rows){
    if(!(isAdmin() || ccMine(t))) continue;
    const st = ccStatus(t), r = t.reminded = t.reminded || {};
    if(st === 'Due Soon' && r.soon !== t.dueDate && t.assignTo){
      r.soon = t.dueDate; changed = true; ccLog(t, 'Reminder sent', 'due ' + t.dueDate);
      await notifyUser(t.assignTo, {title: 'Compliance due soon: ' + t.title, body: 'Due ' + fmtDate(t.dueDate), view: 'compliance', arg: t.id, kind: 'compliance'});
    } else if(st === 'Overdue' && r.overdue !== t.dueDate){
      r.overdue = t.dueDate; changed = true; ccLog(t, 'Overdue notice sent', 'was due ' + t.dueDate);
      await notifyUsers([...new Set([t.assignTo, t.reviewer, t.createdBy].filter(x=>x && x !== 'system'))],
        {title: 'Compliance overdue: ' + t.title, body: 'Was due ' + fmtDate(t.dueDate) + ' · ' + teamName(t.assignTo), view: 'compliance', arg: t.id, kind: 'compliance'});
    }
  }
  if(changed) await save('complianceTasks');
  return changed;
}
