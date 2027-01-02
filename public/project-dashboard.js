/* =====================================================================
   PROJECTS — MEMBERS, CLIENT SELECTION, AUTOMATIC STATUS, DYNAMIC DASHBOARD
   (31-12-2026, b2c_Changes §8)

   Added to the Projects Tracker, not instead of it: a project's checklist, tasks, auto-reflect rule and
   everything already recorded keep working as they did. What a project can now also carry:

   B. Assigned members — p.members {mode: 'national' | 'branch' | 'individuals', branch, ids}. National is
      every active team member; Branch every active member of that branch; Individuals the people picked.
      Worked out when read, so a person who joins the branch is on the project. The owner and the
      "Assign to" are always members. Members see the project (here and on the server, access.js
      RULES.projects people) and update its dashboard.
   C. Clients — p.clientSel {mode: 'all' | 'branch' | 'individuals' | 'conditional', branch,
      conditions: {op: 'AND' | 'OR', rules: [{field, cmp, value}]}, dynamic}. The clients are the
      project's existing checklist rows (projectClients), so the checklist, its auto-reflect and its
      remarks work on them unchanged: All / Branch / Conditional add the matching clients when the
      project is saved, and — when "dynamic" is ticked — every client who matches later is added the
      next time the project is opened. Individuals are picked with the existing "Add clients". A client
      who stops matching is not taken off (nothing is removed by a rule).
   D. Status, automatically — p.autoStatus (on for a new project): Not Started until a member does
      anything; In Progress once a dashboard cell, a checklist row or a task is worked; Completed when
      everything required is done (every applicable Yes/No is Yes, every task Done, every checklist row
      Done). The progress % is shown beside it. Untick it and status is set by hand, as before.
   E. Dashboard columns — p.trackCols [{id, label, source: 'manual' | 'client', field, subs: ['value',
      'yesno'], weight, active}]. The owner or an administrator adds, changes, removes and restores them.
      A client-field column shows that field (or the book AUM / SIP) live from the client; a manual
      column's Value is typed in. Members fill the Value and mark Yes / No / N/A, client by client.
      The cells are their own store, projectTracking {id, projectId, clientId, colId, value, yes, by, at,
      history} — one row per project × client × column, kept with who and when.
   F. Weighted progress — over the active columns that have a Yes/No: Yes counts its weight, No (or not
      yet marked) counts as not done, N/A is left out altogether. Weights default to 1 each (equal); a
      column can be given its own. Per client, and for the whole project over all its clients.
   G. Removing a column only switches it off (active: false). Its cells stay where they are; adding the
      same column again (same client field, or same name for a manual one) switches the same column
      back on, and every value reappears. Each add / change / remove / restore is in p.trackHistory and
      the audit log.
   ===================================================================== */
const PRJ_AUTO_STATUSES = ['Not Started', 'In Progress', 'Completed'];
const PRJ_YN = ['', 'Yes', 'No', 'N/A'];
const PRJ_CMP = [['eq', 'is'], ['ne', 'is not'], ['has', 'contains'], ['set', 'is filled in'], ['empty', 'is empty'], ['gt', 'more than'], ['lt', 'less than']];
const PRJ_SPECIAL_FIELDS = [{k: '__aum', l: 'AUM (book)'}, {k: '__sip', l: 'SIP (book, monthly)'}, {k: '__nominee', l: 'Nominee (name)'}, {k: '__nominees', l: 'Nominees (all names)'}];
/* (01-01-2027) "why other value is not come": a column named "Nominee" matched no field (the client holds
   firstNomineeName, secondNomineeName …), so it was taken as a typed-in column and stayed blank; and a SIP of
   nothing showed as blank, not ₹0. Nominee is now a field of its own, 0 shows as ₹0, and the column is picked
   from a list of the client's fields rather than typed. */
function prjNominees(c){
  const ords = typeof CMS_NOMINEE_ORDINALS !== 'undefined' ? CMS_NOMINEE_ORDINALS : ['first', 'second', 'third'];
  const names = ords.map(o=>c[o + 'NomineeName']).filter(x=>String(x || '').trim());
  if(!names.length && String(c.nomineeName || '').trim()) names.push(c.nomineeName);
  return names.map(x=>String(x).trim());
}
function prjClientFields(){
  const seen = new Set();
  return PRJ_SPECIAL_FIELDS.concat((typeof cmsFieldsFlatAll === 'function' ? cmsFieldsFlatAll() : []).filter(f=>f && f.k && !seen.has(f.k) && seen.add(f.k))
    .map(f=>({k: f.k, l: f.l || f.k})));
}
function prjFieldLabel(k){ const f = prjClientFields().find(x=>x.k === k); return f ? f.l : k; }
function prjFieldValue(c, k){
  if(!c) return '';
  if(k === '__aum') return clientBookAum(c);
  if(k === '__sip') return clientBookSip(c);
  if(k === '__nominee') return prjNominees(c)[0] || '';
  if(k === '__nominees') return prjNominees(c).join(', ');
  const v = c[k];
  return Array.isArray(v) ? v.join(', ') : (v == null ? '' : v);
}

/* The value as BOSS holds it, written out (money for AUM / SIP). */
function prjFieldText(c, k){
  const v = prjFieldValue(c, k);
  if(k === '__aum' || k === '__sip') return money(Number(v) || 0);
  /* (01-01-2027) "RM Name shows the user id": fields that hold a team member (RM, referred by …) hold their id —
     it is written out as the name, as everywhere else in BOSS. */
  return String(v == null ? '' : v).split(', ').map(prjTeamIdName).join(', ');
}
function prjTeamIdName(x){
  const t = x && /^USR-/.test(x) ? (DB.team || []).find(m=>m && m.id === x) : null;
  return t ? (typeof teamName === 'function' ? teamName(t.id) : t.name) || x : x;
}
/* What a Value cell shows: what was typed for this project, else (a client-field column) the value in BOSS. */
/* A typed-in column named after a client field (e.g. "Nominee", added before it was one) reads that field until
   something is typed in its cell — shown, never written over what the team typed. */
function prjColField(col){ return col.source === 'client' ? col.field : (col.manualOnly ? '' : prjMatchField(col.label)); }
function prjColIsClient(col){ return !!prjColField(col); }
function prjCellValue(c, col, cell){
  const own = cell && String(cell.value || '') !== '' ? String(cell.value) : '';
  return own || (prjColIsClient(col) ? prjFieldText(c, prjColField(col)) : '');
}
/* A column named after something BOSS already holds on a client (AUM, SIP, PAN, KYC Status…) is read from it. */
function prjMatchField(label){
  const n = x => String(x || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');
  const want = n(label); if(!want) return '';
  if(want === 'aum') return '__aum';
  if(want === 'sip' || want === 'sipamount') return '__sip';
  if(want === 'nominee' || want === 'nomineename') return '__nominee';
  if(want === 'nominees') return '__nominees';
  const f = prjClientFields().find(f=>n(f.l) === want || n(f.k) === want);
  return f ? f.k : '';
}

/* ---- B. members ------------------------------------------------------ */
function prjMembers(p){
  if(!p) return [];
  const team = (DB.team || []).filter(t=>t && isMemberActive(t));
  const m = p.members || {};
  let ids = [];
  if(m.mode === 'national') ids = team.map(t=>t.id);
  else if(m.mode === 'branch') ids = team.filter(t=>(t.branch || '') === (m.branch || '')).map(t=>t.id);
  else if(Array.isArray(m.ids)) ids = m.ids.slice();
  return [...new Set(ids.concat([p.owner, p.assignTo]).filter(Boolean))];
}
/* "Assigned to" on the project: its members, in words (01-01-2027). */
function prjMembersText(p){
  const m = (p && p.members) || {}, picked = Array.isArray(m.ids) ? m.ids : [], ids = prjMembers(p).filter(id=>(id !== p.owner && id !== p.assignTo) || picked.indexOf(id) >= 0 || m.mode === 'national' || m.mode === 'branch');
  if(m.mode === 'national') return 'Everybody — national level (' + ids.length + ')';
  if(m.mode === 'branch') return 'Branch ' + esc(m.branch || '—') + ' (' + ids.length + ')';
  const names = ids.map(id=>esc(teamName(id))).filter(Boolean);
  return names.length ? names.slice(0, 8).join(', ') + (names.length > 8 ? ' and ' + (names.length - 8) + ' more' : '') : '';
}
/* The rule that picks the project's clients, spelt out for the members (01-01-2027). */
function prjConditionHtml(p){
  const sel = (p && p.clientSel) || {}, n = prjClientsOf(p).length;
  let what;
  if(sel.mode === 'all') what = 'All clients';
  else if(sel.mode === 'branch') what = 'Clients of branch <b>' + esc(sel.branch || '—') + '</b>';
  else if(sel.mode === 'conditional'){
    const rules = (sel.conditions || {}).rules || [], op = (sel.conditions || {}).op === 'OR' ? 'any' : 'all';
    what = 'Clients matching ' + op + ' of: <ul style="margin:4px 0 0 18px;padding:0">' + rules.map(r=>'<li><b>' + esc(prjFieldLabel(r.field)) + '</b> '
      + esc((PRJ_CMP.find(x=>x[0] === r.cmp) || [0, r.cmp])[1]) + (['set', 'empty'].indexOf(r.cmp) >= 0 ? '' : ' “<b>' + esc(r.value) + '</b>”') + '</li>').join('') + '</ul>';
  } else what = 'Clients picked one by one';
  return `<div class="prj-meta" id="prjCondition"><div class="prj-metacell wide"><label>Which clients, and when a client is done</label><div>${what}
    <div class="small-note" style="margin:4px 0 0">${n} client${n === 1 ? '' : 's'} now${sel.dynamic ? ' · clients who match later are added by themselves' : ''}
    · ${prjYnCols(p).length ? 'a client is done when every column below is <b>Yes</b>' : reflectRule(p.reflectRule) ? 'a client is done when ' + esc(reflectRule(p.reflectRule).label) + ' is in order in CMS' : 'a client is done when marked ✓ Done'}.</div></div></div></div>`;
}
function prjIsMember(p){ return prjMembers(p).indexOf(currentUser) >= 0; }
function prjMayConfigure(p){ return isAdmin() || (p && p.owner === currentUser) || (p && p.createdBy === currentUser && can('Projects', 'edit')); }
function prjMayTrack(p){ return isAdmin() || prjMayConfigure(p) || prjIsMember(p) || can('Projects', 'edit'); }
/* Projects this person is a member of, beyond what their scope already shows. */
function prjMemberProjects(){ return (DB.projects || []).filter(p=>p && !p.deletedAt && prjIsMember(p)); }

/* ---- C. clients ------------------------------------------------------- */
function prjRuleMatch(rule, c){
  const raw = prjFieldValue(c, rule.field), v = String(raw == null ? '' : raw).trim().toLowerCase(), want = String(rule.value == null ? '' : rule.value).trim().toLowerCase();
  switch(rule.cmp){
    case 'eq': return v === want;
    case 'ne': return v !== want;
    case 'has': return want ? v.indexOf(want) >= 0 : true;
    case 'set': return v !== '';
    case 'empty': return v === '';
    case 'gt': return numVal(raw) > numVal(rule.value);
    case 'lt': return numVal(raw) < numVal(rule.value);
    default: return false;
  }
}
function prjSelMatch(sel, c){
  if(!sel || !c || c.deletedAt) return false;
  if(sel.mode === 'all') return true;
  if(sel.mode === 'branch') return (c.branch || '') === (sel.branch || '');
  if(sel.mode === 'conditional'){
    const rules = ((sel.conditions || {}).rules || []).filter(r=>r && r.field && r.cmp);
    if(!rules.length) return false;
    return (sel.conditions.op === 'OR') ? rules.some(r=>prjRuleMatch(r, c)) : rules.every(r=>prjRuleMatch(r, c));
  }
  return false;
}
/* Add the clients the selection reaches (and the viewer can see) that are not on the project yet. */
async function prjSyncClients(p, why){
  const sel = p && p.clientSel;
  if(!sel || sel.mode === 'individuals' || !sel.mode) return 0;
  /* (01-01-2027) "when we remove the record it is making duplicate": a selection re-added the client someone
     removed, and two people opening the project at once each added the same client under a random id. A
     removed client stays removed (Add clients brings them back), and a row added by the selection has one id
     per project and client, so two browsers adding it at once write the same row. */
  const have = new Set((DB.projectClients || []).filter(r=>r.projectId === p.id).map(r=>r.clientId));
  const pool = visibleRecords((DB.clients || []).filter(c=>c && !c.deletedAt), c=>c.rmName, c=>c.branch);
  const now = new Date().toISOString();
  const add = pool.filter(c=>!have.has(c.id) && prjSelMatch(sel, c));
  if(!add.length) return 0;
  add.forEach(c=>DB.projectClients.push({id: 'PCL-' + p.id + '-' + c.id, projectId: p.id, clientId: c.id, status: 'Pending', remark: '', doneOn: '', doneBy: '',
    addedAt: now, addedBy: currentUser, addedBySelection: sel.mode}));
  await save('projectClients');
  await logAudit('Projects', p.id, 'Clients Added by Selection', [{field: 'Clients', oldValue: '', newValue: String(add.length)},
    {field: 'Selection', oldValue: '', newValue: prjSelText(sel)}, {field: 'When', oldValue: '', newValue: why || 'saved'}]);
  return add.length;
}
function prjSelText(sel){
  if(!sel || !sel.mode) return 'Picked one by one';
  if(sel.mode === 'all') return 'All clients';
  if(sel.mode === 'branch') return 'Branch: ' + (sel.branch || '—');
  if(sel.mode === 'individuals') return 'Picked one by one';
  const rules = ((sel.conditions || {}).rules || []);
  return rules.map(r=>prjFieldLabel(r.field) + ' ' + ((PRJ_CMP.find(x=>x[0] === r.cmp) || [0, r.cmp])[1]) + (['set', 'empty'].indexOf(r.cmp) >= 0 ? '' : ' “' + r.value + '”'))
    .join(' ' + ((sel.conditions || {}).op === 'OR' ? 'OR' : 'AND') + ' ') + (sel.dynamic ? ' (dynamic)' : '');
}
function prjClientsOf(p){
  const seen = new Set();
  return (DB.projectClients || []).filter(r=>r.projectId === p.id && !r.deletedAt).map(r=>{
    if(seen.has(r.clientId)) return null; seen.add(r.clientId);
    return (DB.clients || []).find(c=>c.id === r.clientId && !c.deletedAt) || null;
  }).filter(Boolean);
}

/* ---- the form: members and clients ----------------------------------- */
function prjSelectionFormHtml(d){
  const m = d.members || {mode: d.id ? 'individuals' : 'individuals', ids: []};
  const s = d.clientSel || {mode: 'individuals', conditions: {op: 'AND', rules: []}, dynamic: false};
  window._prjCond = JSON.parse(JSON.stringify((s.conditions && s.conditions.rules && s.conditions.rules.length) ? s.conditions.rules : [{field: 'clientCategory', cmp: 'eq', value: ''}]));
  const branches = DB.config.branches || [];
  const team = activeTeam();
  const radio = (name, val, cur, label) => `<label style="margin-right:12px"><input type="radio" name="${name}" value="${val}" ${cur === val ? 'checked' : ''} onchange="prjSelUi()"> ${esc(label)}</label>`;
  return `<div class="section-title" style="margin-top:12px">Assigned members</div>
    <div id="prjMemModes">${radio('prjMem', 'national', m.mode, 'National level (everybody)')}${radio('prjMem', 'branch', m.mode, 'Branch level')}${radio('prjMem', 'individuals', m.mode || 'individuals', 'Individuals')}</div>
    <div id="prjMemBranchWrap" class="field" style="margin-top:6px"><select id="f_prjMemBranch">${branches.map(b=>`<option ${m.branch === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></div>
    <div id="prjMemIdsWrap" class="field" style="margin-top:6px"><select id="f_prjMemIds" multiple size="6" style="width:100%">${team.map(t=>`<option value="${esc(t.id)}" ${(m.ids || []).indexOf(t.id) >= 0 ? 'selected' : ''}>${esc(t.name)}${t.branch ? ' · ' + esc(t.branch) : ''}</option>`).join('')}</select>
      <div class="small-note" style="margin:2px 0 0">Ctrl / ⌘ + click to pick several. The owner and Assign to are always members.</div></div>
    <div class="section-title" style="margin-top:12px">Clients</div>
    <div id="prjCliModes">${radio('prjCli', 'all', s.mode, 'All clients')}${radio('prjCli', 'branch', s.mode, 'Branch specific')}${radio('prjCli', 'individuals', s.mode || 'individuals', 'Individuals')}${radio('prjCli', 'conditional', s.mode, 'Conditional')}</div>
    <div id="prjCliBranchWrap" class="field" style="margin-top:6px"><select id="f_prjCliBranch">${branches.map(b=>`<option ${s.branch === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></div>
    <div id="prjCliIndWrap" class="small-note" style="margin-top:6px">Pick the clients on the project page with <b>Add clients</b>.</div>
    <div id="prjCliCondWrap" style="margin-top:6px">
      <div class="row" style="gap:8px;align-items:center">Match <select id="f_prjCondOp"><option value="AND" ${(s.conditions || {}).op !== 'OR' ? 'selected' : ''}>ALL of (AND)</option><option value="OR" ${(s.conditions || {}).op === 'OR' ? 'selected' : ''}>ANY of (OR)</option></select></div>
      <div id="prjCondRows"></div>
      <a href="javascript:void(0)" onclick="prjCondAdd()">+ Add a condition</a> · <span id="prjCondCount" class="small-note" style="margin:0"></span></div>
    <label id="prjCliDynWrap" style="display:block;margin-top:6px"><input type="checkbox" id="f_prjDynamic" ${s.dynamic ? 'checked' : ''}> Dynamic — add clients who match later, too</label>
    <label style="display:block;margin-top:10px"><input type="checkbox" id="f_prjAutoStatus" ${d.id ? (d.autoStatus ? 'checked' : '') : 'checked'}> Set the status automatically (Not Started → In Progress → Completed)</label>`;
}
function prjCondRowsHtml(){
  const fields = prjClientFields();
  return (window._prjCond || []).map((r, i)=>`<div class="row prj-cond" style="gap:6px;margin:4px 0">
    <select onchange="window._prjCond[${i}].field=this.value; prjCondCount()">${fields.map(f=>`<option value="${esc(f.k)}" ${r.field === f.k ? 'selected' : ''}>${esc(f.l)}</option>`).join('')}</select>
    <select onchange="window._prjCond[${i}].cmp=this.value; prjCondCount()">${PRJ_CMP.map(([k, l])=>`<option value="${k}" ${r.cmp === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
    <input value="${esc(r.value || '')}" placeholder="value" oninput="window._prjCond[${i}].value=this.value; prjCondCount()">
    <button type="button" class="btn ghost sm" onclick="window._prjCond.splice(${i},1); prjSelUi()">✕</button></div>`).join('');
}
function prjCondAdd(){ (window._prjCond = window._prjCond || []).push({field: 'clientCategory', cmp: 'eq', value: ''}); prjSelUi(); }
function prjCondCount(){
  const el = document.getElementById('prjCondCount'); if(!el) return;
  const op = (document.getElementById('f_prjCondOp') || {}).value || 'AND';
  const sel = {mode: 'conditional', conditions: {op, rules: window._prjCond || []}};
  const n = visibleRecords((DB.clients || []).filter(c=>!c.deletedAt), c=>c.rmName, c=>c.branch).filter(c=>prjSelMatch(sel, c)).length;
  el.textContent = n + ' client' + (n === 1 ? '' : 's') + ' match now';
}
function prjSelUi(){
  const val = n => (document.querySelector('input[name="' + n + '"]:checked') || {}).value || 'individuals';
  const show = (id, on) => { const el = document.getElementById(id); if(el) el.style.display = on ? '' : 'none'; };
  const mm = val('prjMem'), cm = val('prjCli');
  show('prjMemBranchWrap', mm === 'branch'); show('prjMemIdsWrap', mm === 'individuals');
  show('prjCliBranchWrap', cm === 'branch'); show('prjCliIndWrap', cm === 'individuals'); show('prjCliCondWrap', cm === 'conditional'); show('prjCliDynWrap', cm !== 'individuals');
  const rows = document.getElementById('prjCondRows'); if(rows) rows.innerHTML = prjCondRowsHtml();
  if(cm === 'conditional') prjCondCount();
}
/* What the form says, or null (with a message) when it cannot be saved. */
function prjSelectionRead(values){
  if(values) return values;
  const val = n => (document.querySelector('input[name="' + n + '"]:checked') || {}).value;
  const mm = val('prjMem');
  if(!mm) return {};                                   // the form was not drawn: nothing to change
  const members = {mode: mm};
  if(mm === 'branch') members.branch = (document.getElementById('f_prjMemBranch') || {}).value || '';
  if(mm === 'individuals') members.ids = Array.from((document.getElementById('f_prjMemIds') || {}).selectedOptions || []).map(o=>o.value);
  const cm = val('prjCli') || 'individuals';
  const clientSel = {mode: cm, dynamic: cm !== 'individuals' && !!(document.getElementById('f_prjDynamic') || {}).checked};
  if(cm === 'branch') clientSel.branch = (document.getElementById('f_prjCliBranch') || {}).value || '';
  if(cm === 'conditional'){
    const rules = (window._prjCond || []).filter(r=>r.field && r.cmp && (['set', 'empty'].indexOf(r.cmp) >= 0 || String(r.value || '').trim() !== ''));
    if(!rules.length){ alert('Add at least one condition, with a value, for a conditional client selection.'); return null; }
    clientSel.conditions = {op: (document.getElementById('f_prjCondOp') || {}).value === 'OR' ? 'OR' : 'AND', rules: rules.map(r=>({field: r.field, cmp: r.cmp, value: String(r.value || '').trim()}))};
  }
  return {members, clientSel, autoStatus: !!(document.getElementById('f_prjAutoStatus') || {}).checked};
}

/* ---- E/F. the dashboard's cells and progress --------------------------- */
function prjCols(p, all){ return (p.trackCols || []).filter(c=>c && (all || c.active !== false)); }
function prjCellMap(p){
  const m = new Map();
  (DB.projectTracking || []).forEach(r=>{ if(r && r.projectId === p.id && !r.deletedAt) m.set(r.clientId + '|' + r.colId, r); });
  return m;
}
function prjWeight(col){ const w = Number(col.weight); return w > 0 ? w : 1; }
/* (01-01-2027) every column has a Value and a Yes/No — the sub-column choice was removed — so every column counts. */
function prjYnCols(p){ return prjCols(p); }
function prjClientProgress(p, clientId, cells){
  const cols = prjYnCols(p);
  let done = 0, total = 0;
  cols.forEach(col=>{
    const cell = cells.get(clientId + '|' + col.id), y = cell ? cell.yes : '';
    if(y === 'N/A') return;
    total += prjWeight(col); if(y === 'Yes') done += prjWeight(col);
  });
  return {done, total, pct: total ? Math.round(done / total * 1000) / 10 : null};
}
let prjCellMemo = null;
function prjCellsFor(p){
  const n = (DB.projectTracking || []).length + '|' + (p.trackCols || []).length + '|' + (Date.now() >> 9);
  if(prjCellMemo && prjCellMemo.id === p.id && prjCellMemo.n === n) return prjCellMemo.m;
  prjCellMemo = {id: p.id, n, m: prjCellMap(p)};
  return prjCellMemo.m;
}
function prjCellsDirty(){ prjCellMemo = null; }
/* null when the project has no columns; otherwise whether every column is Yes for this client */
function prjColsDone(p, clientId){
  if(!prjYnCols(p).length) return null;
  const r = prjClientProgress(p, clientId, prjCellsFor(p));
  return r.total > 0 && r.done === r.total;
}
function prjTrackProgress(p){
  const cols = prjYnCols(p);
  if(!cols.length) return null;
  const clients = prjClientsOf(p);
  if(!clients.length) return null;
  const cells = prjCellMap(p);
  let done = 0, total = 0, full = 0;
  clients.forEach(c=>{ const r = prjClientProgress(p, c.id, cells); done += r.done; total += r.total; if(r.total && r.done === r.total) full++; });
  return {total: clients.length, done: full, pending: clients.length - full, pct: total ? Math.round(done / total * 100) : 100, noun: 'clients', weighted: true, rawPct: total ? done / total * 100 : 100};
}
/* D. the status the project's own activity says it has. */
function prjDerivedStatus(p){
  const tasks = (DB.projectTasks || []).filter(t=>t.projectId === p.id && !t.deletedAt);
  const checklist = typeof projectChecklist === 'function' && projectTypeCode(p) === 'clients' ? projectChecklist(p) : [];
  const track = prjTrackProgress(p);
  const cellsWorked = (DB.projectTracking || []).some(r=>r && r.projectId === p.id && !r.deletedAt && (r.yes || String(r.value || '') !== ''));
  const started = cellsWorked || tasks.some(t=>t.status && t.status !== 'To Do') || checklist.some(r=>!r.auto && r.done) || (checklist.length && checklist.some(r=>r.auto && r.done));
  const parts = [];
  if(track) parts.push(track.rawPct >= 100);
  if(tasks.length) parts.push(tasks.every(t=>t.status === 'Done'));
  if(checklist.length && !track) parts.push(checklist.every(r=>r.done));
  const complete = parts.length > 0 && parts.every(Boolean);
  return complete ? 'Completed' : started ? 'In Progress' : 'Not Started';
}
async function prjAutoStatusSync(p){
  if(!p || !p.autoStatus || p.deletedAt) return false;
  const want = prjDerivedStatus(p);
  if(p.status === want) return false;
  const was = p.status;
  p.status = want; p.statusAutoAt = new Date().toISOString();
  (p.trackHistory = p.trackHistory || []).push({at: p.statusAutoAt, by: currentUser, action: 'Status set automatically', detail: (was || '—') + ' → ' + want});
  await save('projects');
  await logAudit('Projects', p.id, 'Status Changed Automatically', [{field: 'Status', oldValue: was || '', newValue: want}]);
  return true;
}
async function prjSetCell(projectId, clientId, colId, sub, value){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  if(!p || !prjMayTrack(p)){ alert('Only the project\u2019s members, its owner and administrators update its dashboard.'); return null; }
  const col = prjCols(p, true).find(c=>c.id === colId);
  if(!col || col.active === false) return null;
  if(sub === 'yes' && PRJ_YN.indexOf(value) < 0) return null;
  /* (01-01-2027) a column read from the client's CMS record shows the CMS value and is not typed over here */
  if(sub === 'value' && prjColIsClient(col)){ alert('“' + col.label + '” comes from the client’s CMS record — change it in CMS.'); return null; }
  /* (31-12-2026) a client-field Value fills itself from BOSS; typing over it keeps the typed value for this
     project (r.value), and typing the system value back — or clearing it — returns it to the live one. */
  if(sub === 'value' && prjColIsClient(col)){
    const sys = prjFieldText(recById(DB.clients || [], clientId), prjColField(col));
    if(String(value).trim() === '' || String(value).trim() === sys) value = '';
  }
  DB.projectTracking = DB.projectTracking || [];
  let r = DB.projectTracking.find(x=>x && x.projectId === projectId && x.clientId === clientId && x.colId === colId && !x.deletedAt);
  const now = new Date().toISOString();
  if(!r){ r = {id: uid('PTR'), projectId, clientId, colId, value: '', yes: '', createdAt: now, createdBy: currentUser, history: []}; DB.projectTracking.push(r); }
  const key = sub === 'yes' ? 'yes' : 'value', before = r[key] == null ? '' : String(r[key]);
  if(before === String(value)) return r;
  r[key] = value; r.by = currentUser; r.at = now; prjCellsDirty();
  (r.history = r.history || []).push({at: now, by: currentUser, field: col.label + (sub === 'yes' ? ' · Yes/No' : ' · Value'), from: before, to: String(value)});
  await save('projectTracking');
  await logAudit('Projects', projectId, 'Dashboard Updated', [{field: clientName(clientId) + ' — ' + col.label + (sub === 'yes' ? ' (Yes/No)' : ' (Value)'), oldValue: before, newValue: String(value)}]);
  /* (01-01-2027) "if we tick yes or no it should be recorded in the client's CMS": the tick goes on the client's
     own timeline too, and the client's CMS page has a Projects tab listing every tick (prjClientCmsTab). */
  await logAudit('CMS', clientId, 'Project Checklist Updated', [{field: (p.name || 'Project') + ' — ' + col.label + (sub === 'yes' ? '' : ' (Value)'), oldValue: before, newValue: String(value)}]);
  await prjAutoStatusSync(p);
  return r;
}

/* ---- E/G. columns: add, change, remove (hide), restore ------------------ */
function prjColKey(c){ return c.source === 'client' ? 'client:' + c.field : 'manual:' + String(c.label || '').trim().toLowerCase(); }
async function prjColHistory(p, action, col, detail){
  (p.trackHistory = p.trackHistory || []).push({at: new Date().toISOString(), by: currentUser, action, colId: col.id, label: col.label, detail: detail || ''});
  await save('projects');
  await logAudit('Projects', p.id, 'Dashboard Column ' + action, [{field: 'Column', oldValue: action === 'Removed' ? col.label : '', newValue: action === 'Removed' ? '(hidden — data kept)' : col.label + (detail ? ' — ' + detail : '')}]);
}
async function prjAddColumn(projectId, spec){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  if(!p || !prjMayConfigure(p)){ alert('Columns are set by the project\u2019s owner or an administrator.'); return null; }
  const label = String(spec.label || '').trim() || (spec.source === 'client' ? prjFieldLabel(spec.field) : '');
  if(!label){ alert('Give the column a name.'); return null; }
  if(spec.source === 'client' && !spec.field){ alert('Choose the client field.'); return null; }
  const subs = (spec.subs || []).filter(x=>x === 'value' || x === 'yesno');
  if(!subs.length){ alert('Choose at least one sub-column: Value or Yes/No.'); return null; }
  let source = spec.source === 'client' ? 'client' : 'manual', field = source === 'client' ? spec.field : '';
  if(source === 'manual' && !spec.manualOnly){ const m = prjMatchField(label); if(m){ source = 'client'; field = m; } }   // "AUM" fills itself from BOSS
  const want = {source, field, label};
  p.trackCols = p.trackCols || [];
  const same = p.trackCols.find(c=>prjColKey(c) === prjColKey(want));
  if(same && same.active !== false){ alert('“' + same.label + '” is already a column.'); return null; }
  if(same){                                                // G: the same column comes back, with its data
    Object.assign(same, {active: true, label, subs, weight: Number(spec.weight) > 0 ? Number(spec.weight) : '', restoredAt: new Date().toISOString(), restoredBy: currentUser});
    await prjColHistory(p, 'Restored', same, 'its earlier values are back');
    await prjAutoStatusSync(p);
    return same;
  }
  const col = Object.assign({id: uid('PCOL'), subs, weight: Number(spec.weight) > 0 ? Number(spec.weight) : '', active: true, createdAt: new Date().toISOString(), createdBy: currentUser}, want);
  p.trackCols.push(col);
  await prjColHistory(p, 'Added', col, (col.source === 'client' ? 'client field ' + prjFieldLabel(col.field) : 'project field') + ' · ' + subs.join(' + '));
  await prjAutoStatusSync(p);
  return col;
}
async function prjEditColumn(projectId, colId, spec){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  if(!p || !prjMayConfigure(p)) return null;
  const col = prjCols(p, true).find(c=>c.id === colId); if(!col) return null;
  const before = col.label + ' · ' + (col.subs || []).join('+') + ' · weight ' + (col.weight || 'equal');
  if(spec.label !== undefined && String(spec.label).trim()) col.label = String(spec.label).trim();
  if(spec.subs){ const s = spec.subs.filter(x=>x === 'value' || x === 'yesno'); if(s.length) col.subs = s; }
  if(spec.weight !== undefined) col.weight = Number(spec.weight) > 0 ? Number(spec.weight) : '';
  await prjColHistory(p, 'Changed', col, before + ' → ' + col.label + ' · ' + col.subs.join('+') + ' · weight ' + (col.weight || 'equal'));
  await prjAutoStatusSync(p);
  return col;
}
async function prjRemoveColumn(projectId, colId, noConfirm){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  if(!p || !prjMayConfigure(p)) return false;
  const col = prjCols(p).find(c=>c.id === colId); if(!col) return false;
  if(!noConfirm && !confirm('Remove “' + col.label + '” from the dashboard?\n\nIts values are kept. Add the same column again and they all come back.')) return false;
  col.active = false; col.removedAt = new Date().toISOString(); col.removedBy = currentUser; prjCellsDirty();
  await prjColHistory(p, 'Removed', col);
  await prjAutoStatusSync(p);
  render();
  return true;
}
async function prjRestoreColumn(projectId, colId){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  const col = p && prjCols(p, true).find(c=>c.id === colId);
  if(!col) return null;
  return prjAddColumn(projectId, {source: col.source, field: col.field, label: col.label, subs: col.subs, weight: col.weight});
}
function prjOpenColumnForm(projectId, colId){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  if(!p || !prjMayConfigure(p)){ alert('Columns are set by the project\u2019s owner or an administrator.'); return; }
  if(!colId) return prjOpenColumnPicker(projectId);
  /* changing a column: its name only (every column has a Value and a Yes/No) */
  const c = prjCols(p, true).find(x=>x.id === colId); if(!c) return;
  const name = prompt('Column name', c.label); if(name === null || !String(name).trim() || String(name).trim() === c.label) return;
  return prjEditColumn(projectId, colId, {label: String(name).trim()}).then(()=>render());
  const col = colId ? prjCols(p, true).find(c=>c.id === colId) : null;
  const fields = prjClientFields();
  openModal(col ? 'Change column' : 'Add a dashboard column', `
    ${col ? '' : `<div class="field"><label>Column</label><select id="f_pcPick" onchange="prjPickChanged(this)">
      <option value="">— choose —</option>
      <optgroup label="From the client (filled in from BOSS)">${fields.map(f=>`<option value="client:${esc(f.k)}" data-label="${esc(String(f.l).replace(/\s*\((book|name)[^)]*\)/i, ''))}">${esc(f.l)}</option>`).join('')}</optgroup>
      <optgroup label="Typed in by the team"><option value="manual:">Other — a project field (type its name)</option></optgroup></select></div>
      <input type="hidden" id="f_pcSource" value=""><input type="hidden" id="f_pcField" value="">`}
    <div class="field"><label>Column name</label><input id="f_pcLabel" value="${esc(col ? col.label : '')}" placeholder="${col ? '' : 'filled in from the column chosen — change it if you like'}"></div>
    <div class="field"><label>Sub-columns</label>
      <label><input type="checkbox" id="f_pcValue" ${!col || (col.subs || []).indexOf('value') >= 0 ? 'checked' : ''}> Value</label>
      <label style="margin-left:12px"><input type="checkbox" id="f_pcYes" ${!col || (col.subs || []).indexOf('yesno') >= 0 ? 'checked' : ''}> Yes/No (counts towards progress)</label></div>
    <div class="field"><label>Weight (blank = equal)</label><input type="number" min="0" step="0.5" id="f_pcWeight" value="${esc(col ? col.weight || '' : '')}"></div>
    ${col ? '' : '<div class="small-note">A client column (AUM, SIP, Nominee, PAN, KYC Status…) fills its Value from each client\u2019s record; it can still be corrected in the cell. Yes/No is left blank for the team to mark. A column removed earlier comes back with all its values when it is added again.</div>'}`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="pcSave" onclick="prjSaveColumnForm('${jsq(projectId)}','${jsq(colId || '')}')">${col ? 'Save' : 'Add column'}</button>`);
}
function prjPickChanged(sel){
  const v = String(sel.value || ''), i = v.indexOf(':'), src = v.slice(0, i), field = v.slice(i + 1);
  document.getElementById('f_pcSource').value = src; document.getElementById('f_pcField').value = field;
  const lab = document.getElementById('f_pcLabel'), opt = sel.selectedOptions[0];
  if(src === 'client' && opt && (!lab.value || lab.dataset.auto === '1')){ lab.value = opt.getAttribute('data-label') || opt.textContent; lab.dataset.auto = '1'; }
  if(src === 'manual' && lab.dataset.auto === '1'){ lab.value = ''; lab.dataset.auto = ''; lab.focus(); }
}
async function prjSaveColumnForm(projectId, colId){
  const g = id => document.getElementById(id) || {};
  if(!colId && !g('f_pcSource').value){ alert('Choose the column — a client field, or Other to type one in.'); return; }
  const subs = [g('f_pcValue').checked ? 'value' : '', g('f_pcYes').checked ? 'yesno' : ''].filter(Boolean);
  const r = colId ? await prjEditColumn(projectId, colId, {label: g('f_pcLabel').value, subs, weight: g('f_pcWeight').value})
    : await prjAddColumn(projectId, {source: g('f_pcSource').value, field: g('f_pcField').value, label: g('f_pcLabel').value, subs, weight: g('f_pcWeight').value, manualOnly: g('f_pcSource').value === 'manual' ? false : undefined});
  if(r){ closeModal(); render(); }
}

/* ---- the dashboard card --------------------------------------------- */
window._prjDash = window._prjDash || {q: '', page: 0};
function prjDashboardCard(p){
  const may = prjMayConfigure(p), track = prjMayTrack(p);
  const cols = prjCols(p), hidden = prjCols(p, true).filter(c=>c.active === false);
  const clients = prjClientsOf(p);
  const cells = prjCellMap(p);
  const q = String(window._prjDash.q || '').toLowerCase();
  const shown = clients.filter(c=>!q || String(c.cmsName || '').toLowerCase().includes(q) || String(c.pan || '').toLowerCase().includes(q));
  const per = 100, page = Math.min(window._prjDash.page || 0, Math.max(0, Math.ceil(shown.length / per) - 1));
  const slice = shown.slice(page * per, page * per + per);
  const tp = prjTrackProgress(p);
  const members = prjMembers(p);
  const yesSel = (c, col, cell) => track
    ? `<select class="prj-yn" data-c="${esc(c.id)}" data-col="${esc(col.id)}" onchange="prjSetCell('${jsq(p.id)}','${jsq(c.id)}','${jsq(col.id)}','yes',this.value).then(()=>render())">${PRJ_YN.map(v=>`<option value="${v}" ${(cell && cell.yes || '') === v ? 'selected' : ''}>${v || '—'}</option>`).join('')}</select>`
    : esc((cell && cell.yes) || '—');
  /* (01-01-2027) a client-field Value is the CMS value, read-only, here as on the checklist */
  const valCell = (c, col, cell) => prjColIsClient(col)
    ? `<span class="prj-cmsval" title="From the client\u2019s CMS record — change it in CMS">${esc(prjFieldText(c, prjColField(col)) || '—')}</span>`
    : track ? `<input class="prj-val" style="width:110px" value="${esc((cell && cell.value) || '')}" onchange="prjSetCell('${jsq(p.id)}','${jsq(c.id)}','${jsq(col.id)}','value',this.value).then(()=>render())">` : esc((cell && cell.value) || '—');
  return `<div class="card prj-listcard" id="prjDashboard">
    <div class="prj-listhead"><div class="row" style="gap:8px;align-items:center;flex-wrap:wrap"><b style="font-size:14px">Project dashboard</b>
        <span class="prj-count">${clients.length} client${clients.length === 1 ? '' : 's'}</span>
        <span class="small-note" style="margin:0">Members: ${esc(p.members && p.members.mode === 'national' ? 'National (' + members.length + ')' : p.members && p.members.mode === 'branch' ? 'Branch ' + (p.members.branch || '') + ' (' + members.length + ')' : members.map(teamName).join(', ') || '—')}
          · Clients: ${esc(prjSelText(p.clientSel))}${p.autoStatus ? ' · status set automatically' : ''}</span></div>
      <div class="row" style="gap:6px">${may ? `<button class="btn sm primary" id="prjAddCol" onclick="prjOpenColumnForm('${jsq(p.id)}')">+ Add column</button>` : ''}
        <button class="btn sm" onclick="prjDownload('${jsq(p.id)}')">⬇ Download</button></div></div>
    ${tp ? `<div class="small-note" style="margin:4px 0 8px" id="prjWeighted">Weighted progress <b>${tp.pct}%</b> over ${cols.filter(c=>(c.subs || []).indexOf('yesno') >= 0).length} Yes/No column(s)
      ${cols.some(c=>Number(c.weight) > 0) ? '(custom weights)' : '(equal weights)'} · N/A is not counted · ${tp.done} of ${tp.total} clients complete</div>` : ''}
    ${!cols.length ? `<div class="small-note">No columns yet.${may ? ' Add the fields this project tracks — a client field (AUM, SIP, KYC…) or one of the project\u2019s own — each with a Value and / or a Yes/No.' : ''}</div>` : `
    <input class="search" placeholder="Search clients" value="${esc(window._prjDash.q || '')}" onchange="window._prjDash.q=this.value; window._prjDash.page=0; render()" style="max-width:260px;margin-bottom:6px">
    <div class="table-wrap"><table id="prjDashTable"><thead><tr><th rowspan="2">Client</th>
      ${cols.map(col=>`<th colspan="${(col.subs || []).length}" style="text-align:center">${esc(col.label)}${Number(col.weight) > 0 ? ` <span class="small-note" style="margin:0">×${esc(col.weight)}</span>` : ''}
        ${may ? `<a href="javascript:void(0)" title="Change" onclick="prjOpenColumnForm('${jsq(p.id)}','${jsq(col.id)}')">✎</a> <a href="javascript:void(0)" title="Remove (data kept)" class="prj-colrm" onclick="prjRemoveColumn('${jsq(p.id)}','${jsq(col.id)}')">✕</a>` : ''}</th>`).join('')}
      <th rowspan="2">Status / Progress</th></tr>
      <tr>${cols.map(col=>(col.subs || []).map(s=>`<th style="font-weight:500">${s === 'value' ? 'Value' : 'Yes/No'}</th>`).join('')).join('')}</tr></thead><tbody>
      ${slice.map(c=>{ const pr = prjClientProgress(p, c.id, cells);
        return `<tr data-client="${esc(c.id)}"><td><a href="javascript:void(0)" onclick="clientDetailId='${jsq(c.id)}';navigate('cms')">${esc(c.cmsName || c.id)}</a></td>
          ${cols.map(col=>{ const cell = cells.get(c.id + '|' + col.id); return (col.subs || []).map(s=>`<td>${s === 'value' ? valCell(c, col, cell) : yesSel(c, col, cell)}</td>`).join(''); }).join('')}
          <td class="prj-cpct"><b>${pr.pct === null ? '—' : pr.pct + '%'}</b></td></tr>`; }).join('') || `<tr><td colspan="99" class="empty">${clients.length ? 'No client matches.' : 'No clients on this project yet.'}</td></tr>`}
    </tbody></table></div>
    ${shown.length > per ? `<div class="row" style="gap:6px;margin-top:6px"><button class="btn sm" ${page ? '' : 'disabled'} onclick="window._prjDash.page=${page - 1}; render()">‹</button>
      <span class="small-note" style="margin:0">${page * per + 1}–${Math.min(shown.length, page * per + per)} of ${shown.length}</span>
      <button class="btn sm" ${(page + 1) * per < shown.length ? '' : 'disabled'} onclick="window._prjDash.page=${page + 1}; render()">›</button></div>` : ''}`}
    ${hidden.length && may ? `<div class="small-note" style="margin-top:8px" id="prjHiddenCols">Removed columns (their values are kept): ${hidden.map(c=>`${esc(c.label)} <a href="javascript:void(0)" onclick="prjRestoreColumn('${jsq(p.id)}','${jsq(c.id)}').then(()=>render())">restore</a>`).join(' · ')}</div>` : ''}
    ${(p.trackHistory || []).length ? `<details style="margin-top:8px"><summary class="small-note" style="display:inline;margin:0">Column &amp; status history (${p.trackHistory.length})</summary>
      ${p.trackHistory.slice().reverse().slice(0, 100).map(h=>`<div class="small-note" style="margin:2px 0">${esc(String(h.at || '').replace('T', ' ').slice(0, 16))} · ${esc(teamName(h.by))} · ${esc(h.action)}${h.label ? ' “' + esc(h.label) + '”' : ''}${h.detail ? ' — ' + esc(h.detail) : ''}</div>`).join('')}</details>` : ''}
  </div>`;
}
function prjDownload(projectId){
  const p = (DB.projects || []).find(x=>x.id === projectId); if(!p) return;
  if(!(isAdmin() || can('Projects', 'export') || prjMayConfigure(p))){ alert('Downloading needs Projects › Export.'); return; }
  const cols = prjCols(p), cells = prjCellMap(p);
  const head = ['Client', 'PAN', 'Branch'];
  cols.forEach(col=>(col.subs || []).forEach(s=>head.push(col.label + (s === 'value' ? ' — Value' : ' — Yes/No'))));
  head.push('Progress %', 'Last updated by', 'Last updated');
  const rows = prjClientsOf(p).map(c=>{
    const out = [c.cmsName || c.id, c.pan || '', c.branch || ''];
    let last = null;
    cols.forEach(col=>{ const cell = cells.get(c.id + '|' + col.id); if(cell && (!last || String(cell.at) > String(last.at))) last = cell;
      (col.subs || []).forEach(s=>out.push(s === 'value' ? prjCellValue(c, col, cell) : (cell && cell.yes) || '')); });
    const pr = prjClientProgress(p, c.id, cells);
    out.push(pr.pct === null ? '' : pr.pct, last ? teamName(last.by) : '', last ? String(last.at || '').slice(0, 16).replace('T', ' ') : '');
    return out;
  });
  downloadXlsx([{name: 'Dashboard', rows: [head].concat(rows)}], 'BOSS_project_' + (p.projectNo || p.id) + '_dashboard.xlsx');
}

/* =====================================================================
   (01-01-2027, remove_Auto.docx) THE CLIENT CHECKLIST CARRIES THE COLUMNS.
   "Remove this section" (the separate Project dashboard) — "Add Column here beside the Add clients" —
   "one side all column show, which one I tick it will add the second side … by default Value, Yes/No and
   weight present so remove it … again open and uncheck any it is remove" — "yes or no clickable button.
   After all fields yes than it is completed".
   The columns sit in the checklist between Client and Status; each has a Value and Yes / No buttons; a
   client whose every column is Yes is Done (projectChecklist). A column unticked is hidden, its values kept,
   and ticked again comes back with them (prjAddColumn restores it).
   ===================================================================== */
function prjYesBtns(p, c, col, cell, track){
  const y = (cell && cell.yes) || '';
  if(!track) return `<span class="prj-ynro ${y === 'Yes' ? 'yes' : y === 'No' ? 'no' : ''}">${esc(y || '—')}</span>`;
  const b = v => `<button type="button" class="prj-ynb ${y === v ? (v === 'Yes' ? 'on-yes' : 'on-no') : ''}" data-yn="${v}" data-c="${esc(c.id)}" data-col="${esc(col.id)}"
    title="${y === v ? 'Click again to clear' : v}" onclick="prjSetCell('${jsq(p.id)}','${jsq(c.id)}','${jsq(col.id)}','yes','${y === v ? '' : v}').then(()=>render())">${v}</button>`;
  return `<span class="prj-yn2">${b('Yes')}${b('No')}${y === 'N/A' ? ' <span class="small-note" style="margin:0">N/A</span>' : ''}</span>`;
}
function prjValCell(p, c, col, cell, track){
  if(prjColIsClient(col)){
    /* (01-01-2027) the client's CMS value, read-only — it is changed in CMS, never typed over here */
    const shown = prjFieldText(c, prjColField(col));
    return `<span class="prj-cmsval" title="From the client\u2019s CMS record — change it in CMS">${esc(shown || '—')}</span>`;
  }
  return track ? `<input class="prj-val" style="width:110px" value="${esc((cell && cell.value) || '')}" onchange="prjSetCell('${jsq(p.id)}','${jsq(c.id)}','${jsq(col.id)}','value',this.value).then(()=>render())">`
    : esc((cell && cell.value) || '—');
}
/* the last change on a client's row: a Yes/No, a typed value or the remark — who and when */
function prjModified(p, row, clientId, cells){
  let at = String(row.remarkAt || ''), by = row.remarkBy || '';
  if(String(row.doneAt || row.doneOn || '') > at && row.doneBy){ at = String(row.doneAt || row.doneOn); by = row.doneBy; }
  prjCols(p, true).forEach(col=>{ const c = cells.get(clientId + '|' + col.id); if(c && c.by && String(c.at || '') > at){ at = String(c.at); by = c.by; } });
  return {at, by};
}
function prjAf(){ return (window._prjAf = window._prjAf || {open: false, cols: {}, branch: '', rm: '', by: ''}); }
function prjAfCount(){ const a = prjAf(); return Object.keys(a.cols).filter(k=>a.cols[k]).length + (a.branch ? 1 : 0) + (a.rm ? 1 : 0) + (a.by ? 1 : 0); }
function prjAfSet(k, v, colId){ const a = prjAf(); if(k === 'col') a.cols[colId] = v; else a[k] = v; window._prjDash.page = 0; render(); }
function prjAfClear(){ const a = prjAf(); a.cols = {}; a.branch = a.rm = a.by = ''; window._prjDash.page = 0; render(); }
function prjAfHtml(p, all, cols, cells){
  const a = prjAf(); if(!a.open) return '';
  const uniq = f => [...new Set(all.map(f).filter(Boolean))].sort();
  const sel = (label, k, opts, cur, colId) => `<label class="prj-af-f"><span>${esc(label)}</span><select data-af="${esc(colId || k)}" onchange="prjAfSet('${k}', this.value${colId ? `, '${jsq(colId)}'` : ''})">
    <option value="">Any</option>${opts.map(([v, l])=>`<option value="${esc(v)}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  return `<div class="prj-af" id="prjAf">
    ${cols.map(col=>sel(col.label, 'col', [['Yes', 'Yes'], ['No', 'No'], ['blank', 'Not marked']], a.cols[col.id] || '', col.id)).join('')}
    ${sel('Branch', 'branch', uniq(r=>r.client.branch).map(b=>[b, b]), a.branch)}
    ${sel('RM', 'rm', uniq(r=>r.client.rmName).map(id=>[id, teamName(id) || id]), a.rm)}
    ${sel('Modified by', 'by', uniq(r=>prjModified(p, r.row, r.client.id, cells).by).map(id=>[id, teamName(id) || id]), a.by)}
    ${prjAfCount() ? `<button class="btn sm ghost" onclick="prjAfClear()">Clear filters</button>` : ''}</div>`;
}
function prjAfMatch(p, r, cells){
  const a = prjAf();
  for(const colId of Object.keys(a.cols)){ const want = a.cols[colId]; if(!want) continue;
    const y = ((cells.get(r.client.id + '|' + colId) || {}).yes) || '';
    if(want === 'blank' ? y !== '' : y !== want) return false; }
  if(a.branch && (r.client.branch || '') !== a.branch) return false;
  if(a.rm && (r.client.rmName || '') !== a.rm) return false;
  if(a.by && prjModified(p, r.row, r.client.id, cells).by !== a.by) return false;
  return true;
}
function prjChecklistCard(p, rule){
  window._prjFilter = window._prjFilter || 'all';
  /* (01-01-2027) Remove is for the project's creator / owner (and administrators); members mark Yes / No and write remarks. */
  const all = projectChecklist(p), edit = can('Projects', 'edit'), may = prjMayConfigure(p), track = prjMayTrack(p);
  const cols = prjCols(p), hidden = prjCols(p, true).filter(c=>c.active === false), cells = prjCellsFor(p);
  const q = String(window._prjDash.q || '').toLowerCase();
  const nDone = all.filter(r=>r.done).length;
  const rows = all.filter(r=>(window._prjFilter === 'all' || (window._prjFilter === 'done') === r.done)
    && (!q || String(r.client.cmsName || '').toLowerCase().includes(q) || String(r.client.pan || '').toLowerCase().includes(q))
    && prjAfMatch(p, r, cells));
  const per = 100, page = Math.min(window._prjDash.page || 0, Math.max(0, Math.ceil(rows.length / per) - 1));
  const slice = rows.slice(page * per, page * per + per);
  const tp = cols.length ? prjTrackProgress(p) : null;
  const span = 5 + cols.length * 2 + (may ? 1 : 0);
  return `<div class="card prj-listcard" id="prjChecklist">
    <div class="prj-listhead">
      <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">
        <b style="font-size:14px">Client checklist</b><span class="prj-count">${all.length}</span>
        <div class="dt-seg prj-stf" id="prjStatusFilter">${[['all', 'All', all.length], ['pending', 'Pending', all.length - nDone], ['done', 'Done', nDone]].map(([v, l, n])=>`<button type="button" data-st="${v}" class="${window._prjFilter === v ? 'on' : ''}" onclick="window._prjFilter='${v}'; window._prjDash.page=0; render()">${l} <small>${n}</small></button>`).join('')}</div>
        <input class="search" placeholder="Search clients" value="${esc(window._prjDash.q || '')}" onchange="window._prjDash.q=this.value; window._prjDash.page=0; render()" style="max-width:220px">
        <button class="btn sm ${prjAf().open || prjAfCount() ? 'primary' : 'ghost'}" id="prjAfBtn" onclick="prjAf().open=!prjAf().open; render()">⚲ Advanced filter${prjAfCount() ? ' (' + prjAfCount() + ')' : ''}</button>
      </div>
      <div class="row" style="gap:10px;align-items:center">
        ${may ? `<button class="btn sm primary" id="prjAddCol" onclick="prjOpenColumnPicker('${jsq(p.id)}')">＋ Add Column</button>` : ''}
        ${edit ? `<a href="javascript:void(0)" class="prj-add" onclick="openAddClients('${p.id}')">👤+ Add clients</a>` : ''}
        ${cols.length ? `<button class="btn sm ghost" onclick="prjDownload('${jsq(p.id)}')">⬇ Download</button>` : ''}
      </div>
    </div>
    ${prjAfHtml(p, all, cols, cells)}
    ${rule && !cols.length ? `<div class="small-note" style="margin:0 0 10px">Reflecting <b>${esc(rule.label)}</b> live from each client's record — a row ticks itself the moment the client is fixed in CMS.</div>` : ''}
    ${tp ? `<div class="small-note" style="margin:0 0 8px" id="prjWeighted">${tp.done} of ${tp.total} clients complete · ${tp.pct}% of all Yes / No marked Yes · a client is Done when every column is Yes</div>` : ''}
    <div class="table-wrap"><table id="prjCheckTable"><thead>
      <tr><th ${cols.length ? 'rowspan="2"' : ''}>Client</th>
        ${cols.map(col=>`<th colspan="2" style="text-align:center">${esc(col.label)}${may ? ` <a href="javascript:void(0)" title="Rename" onclick="prjOpenColumnForm('${jsq(p.id)}','${jsq(col.id)}')">✎</a>` : ''}</th>`).join('')}
        <th ${cols.length ? 'rowspan="2"' : ''}>Status</th><th ${cols.length ? 'rowspan="2"' : ''}>Remark</th><th ${cols.length ? 'rowspan="2"' : ''}>Modified by</th><th ${cols.length ? 'rowspan="2"' : ''}>Done on</th>${may || (edit && !cols.length) ? `<th ${cols.length ? 'rowspan="2"' : ''}></th>` : ''}</tr>
      ${cols.length ? `<tr>${cols.map(()=>'<th style="font-weight:500">Value</th><th style="font-weight:500">Yes / No</th>').join('')}</tr>` : ''}
    </thead><tbody>${slice.map(r=>{ const c = r.client, mod = prjModified(p, r.row, c.id, cells);
      return `<tr data-client="${esc(c.id)}">
        <td><a href="javascript:void(0)" class="prj-clientlink" onclick="clientDetailId='${jsq(c.id)}';navigate('cms')">${esc(c.cmsName)}</a>
          <div class="small-note" style="margin:2px 0 0">${esc(c.branch || '')}${c.pan ? ' · ' + esc(c.pan) : ''}</div></td>
        ${cols.map(col=>{ const cell = cells.get(c.id + '|' + col.id); return `<td>${prjValCell(p, c, col, cell, track)}</td><td>${prjYesBtns(p, c, col, cell, track)}</td>`; }).join('')}
        <td>${r.done ? '<span class="badge ok">Done</span>' : '<span class="badge warn">Pending</span>'}${r.auto && !cols.length ? '<div class="small-note" style="margin:2px 0 0">auto</div>' : ''}</td>
        <td>${track || edit ? `<input class="prj-remark" value="${esc(r.row.remark || '')}" placeholder="Write a remark" onchange="setChecklistRemark('${r.row.id}', this.value)">` : esc(r.row.remark || '—')}</td>
        <td class="prj-mod">${mod.by ? `<b>${esc(teamName(mod.by) || mod.by)}</b><div class="small-note" style="margin:0">${esc(String(mod.at).replace('T', ' ').slice(0, 16))}</div>` : '—'}</td>
        <td>${r.auto ? (cols.length && r.done ? esc(prjDoneOn(p, c.id, cells)) : '—') : (r.doneOn ? fmtDate(r.doneOn) : '—')}</td>
        ${may || (edit && !cols.length) ? `<td><div class="row" style="gap:6px;justify-content:flex-end">
          ${r.auto || !edit ? '' : `<button class="btn ghost sm" onclick="toggleChecklistDone('${r.row.id}')">${r.done ? 'Undo' : '✓ Done'}</button>`}
          ${may ? `<button class="btn ghost sm prj-rm" style="color:var(--danger)" onclick="removeChecklistClient('${r.row.id}')">Remove</button>` : ''}</div></td>` : ''}
      </tr>`; }).join('') || `<tr><td colspan="${span}" class="empty">${all.length ? 'No client matches.' : 'No clients yet. Click “Add clients”.'}</td></tr>`}
    </tbody></table></div>
    ${rows.length > per ? `<div class="row" style="gap:6px;margin-top:6px"><button class="btn sm" ${page ? '' : 'disabled'} onclick="window._prjDash.page=${page - 1}; render()">‹</button>
      <span class="small-note" style="margin:0">${page * per + 1}–${Math.min(rows.length, page * per + per)} of ${rows.length}</span>
      <button class="btn sm" ${(page + 1) * per < rows.length ? '' : 'disabled'} onclick="window._prjDash.page=${page + 1}; render()">›</button></div>` : ''}
    ${hidden.length && may ? `<div class="small-note" style="margin-top:8px" id="prjHiddenCols">Columns taken off (their values are kept — tick them again in Add Column): ${hidden.map(c=>esc(c.label)).join(' · ')}</div>` : ''}
    ${(p.trackHistory || []).length ? `<details style="margin-top:8px"><summary class="small-note" style="display:inline;margin:0">Column &amp; status history (${p.trackHistory.length})</summary>
      ${p.trackHistory.slice().reverse().slice(0, 100).map(h=>`<div class="small-note" style="margin:2px 0">${esc(String(h.at || '').replace('T', ' ').slice(0, 16))} · ${esc(teamName(h.by))} · ${esc(h.action)}${h.label ? ' “' + esc(h.label) + '”' : ''}${h.detail ? ' — ' + esc(h.detail) : ''}</div>`).join('')}</details>` : ''}
  </div>`;
}
/* when a client's last column was marked Yes */
function prjDoneOn(p, clientId, cells){
  let at = '';
  prjYnCols(p).forEach(col=>{ const c = cells.get(clientId + '|' + col.id); if(c && c.yes === 'Yes' && String(c.at || '') > at) at = String(c.at || ''); });
  return at ? fmtDate(at.slice(0, 10)) : '—';
}
/* ---- Add Column: every column on one side, the ticked ones on the other ---- */
function prjPickerItems(p){
  const keyOf = c => prjColKey(c);
  const have = new Map(prjCols(p, true).map(c=>[keyOf(c), c]));
  const items = prjClientFields().map(f=>({key: 'client:' + f.k, label: String(f.l).replace(/\s*\((book|name)[^)]*\)/i, ''), full: f.l, source: 'client', field: f.k, group: 'From the client — filled in from BOSS'}));
  prjCols(p, true).filter(c=>c.source !== 'client').forEach(c=>items.push({key: keyOf(c), label: c.label, full: c.label, source: 'manual', field: '', group: 'This project\u2019s own'}));
  (window._prjPick && window._prjPick.extra || []).forEach(x=>{ if(!items.some(i=>i.key === x.key)) items.push(x); });
  items.forEach(i=>{ const c = have.get(i.key); i.active = !!(c && c.active !== false); if(c) i.label = c.label; });
  return items;
}
function prjOpenColumnPicker(projectId){
  const p = (DB.projects || []).find(x=>x.id === projectId);
  if(!p || !prjMayConfigure(p)){ alert('Columns are set by the project\u2019s owner or an administrator.'); return; }
  const items = prjPickerItems(p);
  window._prjPick = {projectId, q: '', extra: (window._prjPick && window._prjPick.projectId === projectId && window._prjPick.extra) || [],
    on: new Set(items.filter(i=>i.active).map(i=>i.key)), order: prjCols(p).map(c=>prjColKey(c))};
  openModal('Add Column', `<div class="prj-pick">
      <div class="prj-pickside"><div class="prj-pickh">All columns</div>
        <input class="search" id="prjPickQ" placeholder="Search columns" oninput="window._prjPick.q=this.value; prjPickPaint()">
        <div id="prjPickAll" class="prj-picklist"></div>
        <div class="row" style="gap:6px;margin-top:6px"><input id="prjPickOwn" placeholder="A column of your own, e.g. Called" style="flex:1"><button class="btn sm" onclick="prjPickOwn()">Add</button></div></div>
      <div class="prj-pickside"><div class="prj-pickh">On the checklist <span class="prj-count" id="prjPickN"></span></div>
        <div id="prjPickOn" class="prj-picklist"></div>
        <div class="small-note">Each column gets a <b>Value</b> (a client field fills itself from BOSS) and <b>Yes / No</b> buttons. A client is Done when every column is Yes. Untick a column to take it off — its values are kept and come back if you tick it again.</div></div>
    </div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="prjPickSave" onclick="prjPickSave()">Add Column</button>`);
  prjPickPaint();
}
function prjPickPaint(){
  const st = window._prjPick; if(!st) return;
  const p = (DB.projects || []).find(x=>x.id === st.projectId); if(!p) return;
  const items = prjPickerItems(p), q = String(st.q || '').toLowerCase();
  const groups = {};
  items.filter(i=>!q || i.full.toLowerCase().includes(q)).forEach(i=>{ (groups[i.group] = groups[i.group] || []).push(i); });
  const allEl = document.getElementById('prjPickAll'), onEl = document.getElementById('prjPickOn');
  if(!allEl || !onEl) return;
  allEl.innerHTML = Object.keys(groups).map(g=>`<div class="prj-pickg">${esc(g)}</div>` + groups[g].map(i=>`<label class="prj-pickrow"><input type="checkbox" data-key="${esc(i.key)}" ${st.on.has(i.key) ? 'checked' : ''}
    onchange="prjPickTick(this.getAttribute('data-key'), this.checked)"> ${esc(i.full)}</label>`).join('')).join('') || '<div class="small-note">No column matches.</div>';
  const on = [...st.on].sort((a, b)=>{ const ia = st.order.indexOf(a), ib = st.order.indexOf(b); return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib); });
  /* (01-01-2027) the checklist's columns follow this order: drag a row, or use ▲ ▼ */
  onEl.innerHTML = on.map((k, n)=>{ const i = items.find(x=>x.key === k) || {label: k}; return `<div class="prj-pickrow on" draggable="true" data-on="${esc(k)}"
      ondragstart="event.dataTransfer.setData('text/plain', this.dataset.on); this.classList.add('drag')" ondragend="this.classList.remove('drag')"
      ondragover="event.preventDefault()" ondrop="event.preventDefault(); prjPickMove(event.dataTransfer.getData('text/plain'), this.dataset.on)">
    <span class="prj-grip" title="Drag to reorder">⋮⋮</span><span style="flex:1">${esc(i.label)}</span>
    <button type="button" class="prj-mv" data-mv="up" title="Move up" ${n ? '' : 'disabled'} onclick="prjPickStep('${jsq(k)}', -1)">▲</button>
    <button type="button" class="prj-mv" data-mv="down" title="Move down" ${n < on.length - 1 ? '' : 'disabled'} onclick="prjPickStep('${jsq(k)}', 1)">▼</button>
    <a href="javascript:void(0)" title="Take off" onclick="prjPickTick('${jsq(k)}', false)">✕</a></div>`; }).join('') || '<div class="small-note">Tick columns on the left.</div>';
  document.getElementById('prjPickN').textContent = on.length;
}
function prjPickOrdered(){ const st = window._prjPick; return [...st.on].sort((a, b)=>{ const ia = st.order.indexOf(a), ib = st.order.indexOf(b); return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib); }); }
function prjPickStep(key, d){
  const st = window._prjPick; if(!st) return;
  const on = prjPickOrdered(), i = on.indexOf(key), j = i + d;
  if(i < 0 || j < 0 || j >= on.length) return;
  [on[i], on[j]] = [on[j], on[i]];
  st.order = on.concat(st.order.filter(k=>on.indexOf(k) < 0)); prjPickPaint();
}
function prjPickMove(from, to){
  const st = window._prjPick; if(!st || !from || from === to) return;
  const on = prjPickOrdered(), i = on.indexOf(from); if(i < 0) return;
  on.splice(i, 1); const j = on.indexOf(to); on.splice(j < 0 ? on.length : j, 0, from);
  st.order = on.concat(st.order.filter(k=>on.indexOf(k) < 0)); prjPickPaint();
}
function prjPickTick(key, on){
  const st = window._prjPick; if(!st) return;
  if(on){ st.on.add(key); if(st.order.indexOf(key) < 0) st.order.push(key); } else st.on.delete(key);
  prjPickPaint();
}
function prjPickOwn(){
  const el = document.getElementById('prjPickOwn'), name = String((el && el.value) || '').trim();
  if(!name) return;
  const st = window._prjPick, key = 'manual:' + name.toLowerCase();
  const m = prjMatchField(name);
  const k = m ? 'client:' + m : key;
  if(!m && !st.extra.some(x=>x.key === key)) st.extra.push({key, label: name, full: name, source: 'manual', field: '', group: 'This project\u2019s own'});
  prjPickTick(k, true); el.value = '';
}
async function prjPickSave(){
  const st = window._prjPick; if(!st) return;
  const p = (DB.projects || []).find(x=>x.id === st.projectId); if(!p) return;
  const items = prjPickerItems(p);
  const btn = document.getElementById('prjPickSave'); if(btn) btn.disabled = true;
  let added = 0, removed = 0;
  try {
    for(const c of prjCols(p)) if(!st.on.has(prjColKey(c))){ if(await prjRemoveColumn(p.id, c.id, true)) removed++; }
    const order = [...st.on].sort((a, b)=>{ const ia = st.order.indexOf(a), ib = st.order.indexOf(b); return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib); });
    for(const k of order){
      if(prjCols(p).some(c=>prjColKey(c) === k)) continue;
      const i = items.find(x=>x.key === k); if(!i) continue;
      if(await prjAddColumn(p.id, {source: i.source, field: i.field, label: i.label, subs: ['value', 'yesno'], manualOnly: i.source === 'manual'})) added++;
    }
    /* the columns take the order set on the right */
    const order2 = prjPickOrdered(), before = prjCols(p).map(c=>c.label).join(' · ');
    const rank = c => { const i = order2.indexOf(prjColKey(c)); return c.active === false ? 1e9 : (i < 0 ? 1e8 : i); };
    p.trackCols = (p.trackCols || []).map((c, n)=>[c, n]).sort((a, b)=>(rank(a[0]) - rank(b[0])) || (a[1] - b[1])).map(x=>x[0]);
    const after = prjCols(p).map(c=>c.label).join(' · ');
    if(after !== before && !added && !removed) await prjColHistory(p, 'Reordered', {id: '', label: ''}, after);
    else if(after !== before){ await save('projects'); }
  } finally { if(btn) btn.disabled = false; }
  st.extra = [];
  closeModal(); render();
  return {added, removed};
}

/* ---- (01-01-2027) on the client's CMS page: the projects the client is on and every Yes / No marked ---- */
function prjClientProjects(clientId){
  const ids = new Set((DB.projectClients || []).filter(r=>r && r.clientId === clientId && !r.deletedAt).map(r=>r.projectId));
  return (DB.projects || []).filter(p=>p && !p.deletedAt && ids.has(p.id));
}
function prjClientCmsTab(c){
  const L = prjClientProjects(c.id);
  if(!L.length) return '<div class="card"><div class="empty">This client is not on any project.</div></div>';
  return L.map(p=>{
    const cols = prjCols(p), cells = prjCellsFor(p), row = (projectChecklist(p).find(r=>r.client.id === c.id) || {});
    const mod = row.row ? prjModified(p, row.row, c.id, cells) : {};
    return `<div class="card prof-card" data-prj="${esc(p.id)}"><div class="row" style="justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <b style="font-size:14px"><a href="javascript:void(0)" class="cell-link" onclick="projectDetailId='${jsq(p.id)}'; navigate('projects')">${esc(p.name || p.projectNo || 'Project')}</a></b>
        ${row.done ? '<span class="badge ok">Done</span>' : '<span class="badge warn">Pending</span>'}</div>
      ${cols.length ? `<div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>Column</th><th>Value</th><th>Yes / No</th><th>By</th><th>On</th></tr></thead><tbody>
        ${cols.map(col=>{ const cell = cells.get(c.id + '|' + col.id) || {};
          return `<tr><td>${esc(col.label)}</td><td>${esc(prjCellValue(c, col, cell) || '—')}</td><td>${cell.yes ? `<span class="prj-ynro ${cell.yes === 'Yes' ? 'yes' : cell.yes === 'No' ? 'no' : ''}">${esc(cell.yes)}</span>` : '—'}</td>
            <td>${cell.by ? esc(teamName(cell.by)) : '—'}</td><td>${cell.at ? esc(String(cell.at).replace('T', ' ').slice(0, 16)) : '—'}</td></tr>`; }).join('')}</tbody></table></div>` : ''}
      ${row.row && row.row.remark ? `<div class="small-note" style="margin:6px 0 0">Remark: ${esc(row.row.remark)}</div>` : ''}
      ${mod.by ? `<div class="small-note" style="margin:2px 0 0">Last modified by ${esc(teamName(mod.by))} · ${esc(String(mod.at).replace('T', ' ').slice(0, 16))}</div>` : ''}</div>`;
  }).join('');
}
