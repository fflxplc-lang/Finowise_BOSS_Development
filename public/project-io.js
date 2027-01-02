/* =====================================================================
   PROJECTS — TEMPLATE, IMPORT AND EXPORT IN THE CURRENT WORKFLOW (02-01-2027)

   Asked: "in the project import and export template it is the old workflow to import project — fix it to the
   current workflow and template". The sample sheet, the importer and the export were built from PROJECT_FIELDS,
   the old project form: Category, Type, Plan, Scope, Reference, Owner, Assign To — none of which the project
   form asks any more — and nothing of what it does ask: who the members are, which clients (all / branch /
   picked / by condition, dynamic), the automatic status and the checklist columns. A project brought in by a
   sheet therefore had no members, no clients and no checklist, and an export could not be read back.

   Now the three doors use the fields below, in the order the project form has them. Each row of a sheet is
   turned into the same record the form saves (members, clientSel, autoStatus, trackCols, the owner = whoever
   imports it, a Project No), and after the write the clients are put on its checklist the way the form does
   it. Old values an existing project holds (plan, scope, …) are kept as they are; they are just not asked.
   ===================================================================== */
const PRJIO_MEM = [['national', 'National level (everybody)'], ['branch', 'Branch level'], ['individuals', 'Individuals']];
const PRJIO_CLI = [['all', 'All clients'], ['branch', 'Branch specific'], ['individuals', 'Individuals'], ['conditional', 'Conditional']];
const PRJIO_SPLIT = /\s*[;\n]\s*/;
const prjioNorm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const prjioYes = v => /^(y|yes|true|1|on)$/i.test(String(v == null ? '' : v).trim());
const prjioList = v => String(v == null ? '' : v).split(PRJIO_SPLIT).map(x=>x.trim()).filter(Boolean);
function prjioCode(pairs, v, d){
  const n = prjioNorm(v); if(!n) return d;
  const hit = pairs.find(p=>prjioNorm(p[0]) === n || prjioNorm(p[1]) === n || prjioNorm(p[1]).indexOf(n) === 0);
  return hit ? hit[0] : d;
}
const prjioLabel = (pairs, code) => (pairs.find(p=>p[0] === code) || [0, ''])[1];

/* ---- who and what a cell names ---- */
function prjioMember(word){
  const n = prjioNorm(word);
  return (DB.team || []).find(t=>t && !t.deletedAt && (prjioNorm(t.name) === n || prjioNorm(t.email) === n || t.id === word)) || null;
}
function prjioClient(word){
  const w = String(word || '').trim(), n = prjioNorm(w), up = w.toUpperCase();
  const live = (DB.clients || []).filter(c=>c && !c.deletedAt);
  const byId = live.find(c=>c.id === w); if(byId) return byId;
  const byPan = live.filter(c=>c.pan && String(c.pan).toUpperCase() === up); if(byPan.length === 1) return byPan[0];
  const byName = live.filter(c=>prjioNorm(c.cmsName || c.name) === n); if(byName.length === 1) return byName[0];
  return null;
}
function prjioColumn(word){
  const n = prjioNorm(word);
  const f = (typeof prjClientFields === 'function' ? prjClientFields() : []).find(x=>prjioNorm(x.l) === n || prjioNorm(String(x.l).replace(/\s*\(.*?\)\s*/g, '')) === n || prjioNorm(x.k) === n);
  return f ? {source: 'client', field: f.k, label: String(f.l).replace(/\s*\((book|name)[^)]*\)/i, '')} : {source: 'manual', field: '', label: String(word).trim()};
}
/* "Client Category is A+; Nominee (name) is empty" → [{field, cmp, value}] */
function prjioConditions(text){
  const fields = (typeof prjClientFields === 'function' ? prjClientFields() : []);
  const ops = (typeof PRJ_CMP !== 'undefined' ? PRJ_CMP : []).slice().sort((a, b)=>b[1].length - a[1].length);
  const out = [], bad = [];
  prjioList(text).forEach(part=>{
    const low = ' ' + part.toLowerCase() + ' ';
    let hit = null;
    for(const [k, l] of ops){
      const at = low.indexOf(' ' + l + ' ');
      if(at > 0){ hit = {k, l, at}; break; }
    }
    if(!hit){ bad.push(part); return; }
    const fieldText = part.slice(0, hit.at - 1).trim(), value = part.slice(hit.at - 1 + hit.l.length + 1).trim().replace(/^["“”']|["“”']$/g, '');
    const fn = prjioNorm(fieldText);
    const f = fields.find(x=>prjioNorm(x.l) === fn || prjioNorm(x.k) === fn || prjioNorm(String(x.l).replace(/\s*\(.*?\)\s*/g, '')) === fn);
    if(!f || (['set', 'empty'].indexOf(hit.k) < 0 && !value)){ bad.push(part); return; }
    out.push({field: f.k, cmp: hit.k, value: ['set', 'empty'].indexOf(hit.k) >= 0 ? '' : value});
  });
  return {rules: out, bad};
}

/* ---- the fields of the sheet, in the form's order ---- */
function projectIoFields(){
  const opts = pairs => pairs.map(p=>p[1]);
  const statuses = typeof projectStatuses === 'function' ? projectStatuses() : ((typeof cfgLabels === 'function' && cfgLabels('projects.statuses')) || []);
  const unknown = (list, find, what) => { const miss = prjioList(list).filter(w=>!find(w)); return miss.length ? 'BOSS does not know ' + what + ': ' + miss.slice(0, 6).join(', ') + (miss.length > 6 ? '…' : '') : ''; };
  return [
    {k: 'projectNo', l: 'Project No', t: 'text', note: 'Leave empty for a new project (BOSS numbers it). Fill it in to update that project.'},
    {k: 'name', l: 'Title', t: 'text', req: 1},
    {k: 'description', l: 'Description', t: 'textarea'},
    {k: 'startDate', l: 'Start Date', t: 'date', req: 1},
    {k: 'dueDate', l: 'End Date', t: 'date', req: 1},
    {k: 'branch', l: 'Branch', t: 'branch', note: 'Empty = firm-wide.'},
    {k: 'status', l: 'Status', t: 'select', opts: statuses, note: 'Ignored when Automatic Status is Yes.'},
    {k: 'prjMembersMode', l: 'Assigned Members', t: 'select', opts: opts(PRJIO_MEM)},
    {k: 'prjMembersBranch', l: 'Members Branch', t: 'branch', note: 'For Branch level.'},
    {k: 'prjMemberNames', l: 'Member Names', t: 'text', example: () => activeTeam().slice(0, 2).map(t=>t.name).join('; '),
      note: 'For Individuals: names or emails, separated by ;', check: v => unknown(v, prjioMember, 'these team members')},
    {k: 'prjClientsMode', l: 'Clients', t: 'select', opts: opts(PRJIO_CLI)},
    {k: 'prjClientsBranch', l: 'Clients Branch', t: 'branch', note: 'For Branch specific.'},
    {k: 'prjClientList', l: 'Client List', t: 'text', example: () => '',
      note: 'For Individuals: Client IDs, PANs or exact names, separated by ;', check: v => unknown(v, prjioClient, 'these clients (or the name is not unique)')},
    {k: 'prjConditions', l: 'Client Conditions', t: 'text', example: () => 'Client Category is A+; Nominee (name) is empty',
      note: 'For Conditional: "<client field> <is | is not | contains | is filled in | is empty | more than | less than> <value>", separated by ;',
      check: v => { const r = prjioConditions(v); return r.bad.length ? 'could not read: ' + r.bad.join(' · ') : ''; }},
    {k: 'prjConditionMatch', l: 'Condition Match', t: 'select', opts: ['ALL (AND)', 'ANY (OR)']},
    {k: 'prjDynamic', l: 'Dynamic Clients', t: 'select', opts: ['Yes', 'No'], note: 'Yes: clients who match later are added by themselves.'},
    {k: 'prjAutoStatus', l: 'Automatic Status', t: 'select', opts: ['Yes', 'No'], note: 'Not Started → In Progress → Completed, from the checklist.'},
    {k: 'prjColumns', l: 'Checklist Columns', t: 'text', example: () => 'AUM; Nominee; Called',
      note: 'Client fields (filled from BOSS) or columns of your own, in order, separated by ;'},
  ];
}

/* ---- export: a project as the sheet's columns ---- */
function projectIoShape(p){
  const m = p.members || {}, s = p.clientSel || {};
  const clients = (DB.projectClients || []).filter(r=>r && r.projectId === p.id && !r.deletedAt);
  const seen = new Set();
  const list = s.mode === 'individuals' || !s.mode ? clients.map(r=>r.clientId).filter(id=>!seen.has(id) && seen.add(id)).join('; ') : '';
  const rules = (s.conditions && s.conditions.rules) || [];
  return {
    id: p.id, projectNo: p.projectNo || '', name: p.name || '', description: p.description || '', startDate: p.startDate || '', dueDate: p.dueDate || '',
    branch: p.branch || '', status: p.status || '',
    prjMembersMode: prjioLabel(PRJIO_MEM, m.mode || 'individuals'), prjMembersBranch: m.mode === 'branch' ? (m.branch || '') : '',
    prjMemberNames: m.mode === 'individuals' || !m.mode ? (m.ids || []).map(id=>teamName(id)).filter(x=>x && x !== '—').join('; ') : '',
    prjClientsMode: prjioLabel(PRJIO_CLI, s.mode || 'individuals'), prjClientsBranch: s.mode === 'branch' ? (s.branch || '') : '',
    prjClientList: list,
    prjConditions: s.mode === 'conditional' ? rules.map(r=>prjFieldLabel(r.field) + ' ' + ((PRJ_CMP.find(x=>x[0] === r.cmp) || [0, r.cmp])[1]) + (['set', 'empty'].indexOf(r.cmp) >= 0 ? '' : ' ' + r.value)).join('; ') : '',
    prjConditionMatch: s.mode === 'conditional' ? ((s.conditions || {}).op === 'OR' ? 'ANY (OR)' : 'ALL (AND)') : '',
    prjDynamic: s.mode && s.mode !== 'individuals' ? (s.dynamic ? 'Yes' : 'No') : '',
    prjAutoStatus: p.autoStatus ? 'Yes' : 'No',
    prjColumns: (typeof prjCols === 'function' ? prjCols(p) : []).map(c=>c.label).join('; '),
    createdBy: p.createdBy ? teamName(p.createdBy) : '', createdAt: p.createdAt || '', updatedAt: p.updatedAt || '',
  };
}

/* ---- import: a sheet row → the record the project form saves ---- */
let prjioPending = [], prjioIssued = [];
/* nextProjectNo() reads DB.projects, which an import only replaces after its last row: numbers given to the
   rows before this one in the same sheet are counted here, so two new projects never share a number. */
function prjioNextNo(){
  const nums = (DB.projects || []).concat(prjioIssued.map(n=>({projectNo: n}))).map(p=>{ const m = /^PRJ-(\d+)$/.exec(p.projectNo || ''); return m ? Number(m[1]) : 0; });
  const no = 'PRJ-' + String(Math.max(0, ...nums) + 1).padStart(4, '0');
  prjioIssued.push(no);
  return no;
}
const PRJIO_KEYS = ['prjMembersMode', 'prjMembersBranch', 'prjMemberNames', 'prjClientsMode', 'prjClientsBranch', 'prjClientList', 'prjConditions', 'prjConditionMatch', 'prjDynamic', 'prjAutoStatus', 'prjColumns'];
function projectIoNormalise(rec, row, isNew){
  const has = k => row[k] !== undefined && String(row[k]).trim() !== '';
  const now = new Date().toISOString();
  if(isNew){
    if(!rec.projectNo) rec.projectNo = prjioNextNo();
    rec.createdAt = rec.createdAt || now; rec.createdBy = rec.createdBy || currentUser;
    rec.owner = rec.owner || currentUser;                                       // the owner is whoever creates it
    rec.category = rec.category || ((typeof cfgLabels === 'function' && cfgLabels('projects.categories')[0]) || '');
    rec.type = rec.type || (typeof projectTypeLabel === 'function' ? projectTypeLabel('clients') : 'Clients');
  } else rec.updatedAt = now;
  /* members */
  if(isNew || has('prjMembersMode') || has('prjMemberNames') || has('prjMembersBranch')){
    const mode = prjioCode(PRJIO_MEM, row.prjMembersMode, has('prjMembersBranch') && !has('prjMemberNames') ? 'branch' : 'individuals');
    const members = {mode};
    if(mode === 'branch') members.branch = row.prjMembersBranch || rec.branch || '';
    if(mode === 'individuals') members.ids = prjioList(row.prjMemberNames).map(prjioMember).filter(Boolean).map(t=>t.id).filter((id, i, a)=>a.indexOf(id) === i);
    rec.members = members;
  }
  /* clients */
  if(isNew || has('prjClientsMode') || has('prjClientsBranch') || has('prjConditions') || has('prjClientList')){
    const guess = has('prjConditions') ? 'conditional' : has('prjClientsBranch') ? 'branch' : 'individuals';
    const mode = prjioCode(PRJIO_CLI, row.prjClientsMode, guess);
    const sel = {mode, dynamic: mode !== 'individuals' && (has('prjDynamic') ? prjioYes(row.prjDynamic) : !!(rec.clientSel && rec.clientSel.dynamic))};
    if(mode === 'branch') sel.branch = row.prjClientsBranch || rec.branch || '';
    if(mode === 'conditional') sel.conditions = {op: /any|or/i.test(row.prjConditionMatch || '') ? 'OR' : 'AND', rules: prjioConditions(row.prjConditions).rules};
    rec.clientSel = sel;
  } else if(has('prjDynamic') && rec.clientSel && rec.clientSel.mode !== 'individuals') rec.clientSel.dynamic = prjioYes(row.prjDynamic);
  if(isNew || has('prjAutoStatus')) rec.autoStatus = has('prjAutoStatus') ? prjioYes(row.prjAutoStatus) : true;
  if(isNew && rec.autoStatus) rec.status = 'Not Started';
  if(!rec.status && typeof projectStatuses === 'function') rec.status = projectStatuses()[0];
  /* checklist columns: added in the sheet's order; a column already there stays (nothing is taken off) */
  if(has('prjColumns')){
    rec.trackCols = Array.isArray(rec.trackCols) ? rec.trackCols : [];
    const key = c => c.source === 'client' ? 'client:' + c.field : 'manual:' + prjioNorm(c.label);
    prjioList(row.prjColumns).forEach(w=>{
      let spec = prjioColumn(w);
      if(spec.source === 'manual' && typeof prjMatchField === 'function'){ const m = prjMatchField(spec.label); if(m) spec = {source: 'client', field: m, label: spec.label}; }
      const same = rec.trackCols.find(c=>key(c) === key(spec));
      if(same){ if(same.active === false) Object.assign(same, {active: true, restoredAt: now, restoredBy: currentUser}); return; }
      rec.trackCols.push(Object.assign({id: uid('PCOL'), subs: ['value', 'yesno'], weight: '', active: true, createdAt: now, createdBy: currentUser}, spec));
    });
  }
  const picked = rec.clientSel && rec.clientSel.mode === 'individuals' && has('prjClientList') ? prjioList(row.prjClientList).map(prjioClient).filter(Boolean).map(c=>c.id) : [];
  PRJIO_KEYS.concat(['createdByName']).forEach(k=>{ delete rec[k]; });
  if(rec.createdBy && !(DB.team || []).some(t=>t.id === rec.createdBy)){ const t = prjioMember(rec.createdBy); rec.createdBy = t ? t.id : currentUser; }
  prjioPending.push({id: rec.id, picked, isNew});
}
/* After the projects are saved: the clients onto each checklist, as the form does, and the status from it. */
async function projectIoAfterImport(){
  const todo = prjioPending; prjioPending = []; prjioIssued = [];
  let added = 0;
  const now = new Date().toISOString();
  for(const t of todo){
    const p = (DB.projects || []).find(x=>x.id === t.id); if(!p) continue;
    if(t.picked.length){
      const have = new Set((DB.projectClients || []).filter(r=>r.projectId === p.id && !r.deletedAt).map(r=>r.clientId));
      const add = t.picked.filter(id=>!have.has(id));
      add.forEach(cid=>{
        const id = 'PCL-' + p.id + '-' + cid, old = (DB.projectClients || []).find(r=>r.id === id);
        if(old){ delete old.deletedAt; delete old.removedByHand; return; }
        DB.projectClients.push({id, projectId: p.id, clientId: cid, status: 'Pending', remark: '', doneOn: '', doneBy: '', addedAt: now, addedBy: currentUser, addedBy_import: true});
      });
      if(add.length){ await save('projectClients'); added += add.length;
        await logAudit('Projects', p.id, 'Clients Added to Checklist', [{field: 'Clients', oldValue: '', newValue: String(add.length)}, {field: 'Pulled by', oldValue: '', newValue: 'Import'}]); }
    }
    try { if(typeof prjSyncClients === 'function') added += await prjSyncClients(p, 'imported') || 0; if(typeof prjAutoStatusSync === 'function') await prjAutoStatusSync(p); }
    catch(e){ console.error('project import follow-up', e); }
    if(t.isNew) await logAudit('Projects', p.id, 'Create', [{field: 'Project No', oldValue: '', newValue: p.projectNo || ''}, {field: 'Title', oldValue: '', newValue: p.name || ''}, {field: 'Source', oldValue: '', newValue: 'Import'}]);
  }
  return added;
}
