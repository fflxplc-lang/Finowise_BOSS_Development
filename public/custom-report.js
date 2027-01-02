/* =====================================================================
   REPORTS › CUSTOM REPORT (21-12-2026)

   Asked for: "In the Report section, add a Custom Report option that allows users to generate reports based
   on their selected fields and date ranges. 1. Users select the required field or report category. 2. Based
   on the selected field, the system dynamically displays the relevant filters — e.g. DJT asks for the team
   member. 3. Users select the date range (start and end). 4. Once all selections are complete, the system
   generates and displays the report."

   One page, four steps, nothing saved anywhere:
   1. WHAT — a category from across BOSS: DJT, Leads, Clients, Reviews, Service Tasks, Meetings, Calls,
      Business (DBT), Transactions, Queries, Attendance. Only the ones this person may open are offered.
   2. FILTERS — each category brings its own: the team member (required for DJT; optional elsewhere), branch,
      stage / status, type, source… The pick lists are made from the records themselves, so a status the firm
      added is offered without code.
   3. WHEN — start and end date (or a quick range); each category says which date it is read by.
   4. The report draws itself the moment the required choices are made, and again on every change: totals,
      a breakdown by status and by person, and the rows, with Download CSV and Print.

   WHO SEES WHAT. A report is drawn only from records this person can already see: the server sends each
   person only the rows their scope reaches (access.js), and the page narrows them again exactly as each module
   does (visibleRecords). DJT and Attendance name a person: the people offered are the ones the DJT page offers
   (yourself, everyone below you in the reporting line, everyone for an admin or scope "all"). Another person's
   DJT is read from /api/djt/rows, which checks that same line, a week at a time, and laid over the stores only
   while the report is drawn — never kept in them, so nothing of theirs is saved back.
   ===================================================================== */

const CR_MAX_ROWS_SHOWN = 500;
const CR_MAX_DAYS_PERSON = 92;            // DJT and Attendance are worked out day by day

/* ---- dates ---------------------------------------------------------- */
function crPad(n){ return String(n).padStart(2, '0'); }
function crIso(d){ return d.getFullYear() + '-' + crPad(d.getMonth() + 1) + '-' + crPad(d.getDate()); }
/* A record's date as the day it fell on here: a plain date is taken as it is, a timestamp as the local day. */
function crDay(v){
  if(!v) return '';
  const s = String(v);
  if(/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(s);
  return isNaN(d) ? s.slice(0, 10) : crIso(d);
}
function crToday(){ return crIso(new Date()); }
function crAddDays(day, n){ const d = new Date(day + 'T12:00:00'); d.setDate(d.getDate() + n); return crIso(d); }
function crDaysBetween(a, b){ return Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 86400000); }
const CR_RANGES = [
  ['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['lastweek', 'Last week'], ['month', 'This month'],
  ['lastmonth', 'Last month'], ['last30', 'Last 30 days'], ['quarter', 'This quarter'], ['fy', 'This financial year'],
  /* 24-12-2026: a report by tag (or anything not tied to when a record was made) wants every record */
  ['all', 'All time']];
function crRange(id){
  const t = new Date(), today = crIso(t);
  const monday = d => { const x = new Date(d); const k = (x.getDay() + 6) % 7; x.setDate(x.getDate() - k); return x; };
  if(id === 'today') return [today, today];
  if(id === 'yesterday'){ const y = crAddDays(today, -1); return [y, y]; }
  if(id === 'week') return [crIso(monday(t)), today];
  if(id === 'lastweek'){ const m = monday(t); m.setDate(m.getDate() - 7); const s = crIso(m); return [s, crAddDays(s, 6)]; }
  if(id === 'month') return [crIso(new Date(t.getFullYear(), t.getMonth(), 1)), today];
  if(id === 'lastmonth') return [crIso(new Date(t.getFullYear(), t.getMonth() - 1, 1)), crIso(new Date(t.getFullYear(), t.getMonth(), 0))];
  if(id === 'last30') return [crAddDays(today, -29), today];
  if(id === 'quarter'){ const q = Math.floor(t.getMonth() / 3) * 3; return [crIso(new Date(t.getFullYear(), q, 1)), today]; }
  if(id === 'all') return ['1900-01-01', today];
  if(id === 'fy'){ const y = t.getMonth() >= 3 ? t.getFullYear() : t.getFullYear() - 1; return [y + '-04-01', today]; }
  return null;
}

/* ---- small helpers -------------------------------------------------- */
function crName(id){ if(!id) return ''; const n = typeof teamName === 'function' ? teamName(id) : id; return n && n !== '—' ? n : String(id); }
function crClient(id){ if(!id) return ''; const c = (DB.clients || []).find(x=>x && x.id === id); return c ? (c.cmsName || c.id) : ''; }
function crLead(id){ if(!id) return ''; const l = (DB.leads || []).find(x=>x && x.id === id); return l ? ((l.firstName || '') + ' ' + (l.lastName || '')).trim() || l.id : ''; }
function crWho(r){ return crClient(r.clientId) || crLead(r.leadId) || r.withName || ''; }
function crStage(mod, r){ try { return stateLabel(mod, stateOf(mod, r)); } catch(e){ return ''; } }
function crAmt(v){ return typeof numVal === 'function' ? numVal(v) : (Number(String(v || '0').replace(/[^0-9.-]/g, '')) || 0); }
function crMoney(n){ return typeof money === 'function' ? money(n) : '₹' + Math.round(n).toLocaleString('en-IN'); }
function crFmt(day){ return day ? (typeof fmtDate === 'function' ? fmtDate(day) : day) : ''; }
function crCan(perm){ return typeof can === 'function' ? can(perm, 'view') : true; }
function crVisible(list, owner, branch){
  const rows = (list || []).filter(r=>r && !r.deletedAt);
  return typeof visibleRecords === 'function' ? visibleRecords(rows, owner, branch || (r=>r.branch)) : rows;
}
/* The people a DJT or Attendance report may be drawn for: the DJT page's own list. */
function crPeople(){
  if(typeof djtPeople === 'function') return djtPeople();
  const m = typeof me === 'function' ? me() : null;
  return m ? [m] : [];
}

/* ---- the categories -------------------------------------------------
   list(): the records this person may see; date(r): the day the record is read by (dateLabel says which);
   owner(r): the person it belongs to (filter "person"); filters: [k, label, value(r)] pick lists made from
   the records; cols: [label, value(r), kind] — kind 'money' sums and formats, 'date' formats a day. */
const CR_CATS = [
  {id:'djt', icon:'🗓️', label:'DJT · Daily Job Tracker', perm:'DST', person:'required', personLabel:'Team member',
   about:'Every job on the person\'s day, collected from the modules that own it — sub-tasks, meetings, reviews, business and DWT blocks — with what was done, and the reflection written for the day.',
   dateLabel:'the day the work was on', special:'djt'},
  {id:'leads', icon:'🎯', label:'Leads', perm:'LMS', personLabel:'Assigned to', dateLabel:'date created',
   about:'Leads created in the range, with their stage, source and owner.',
   list:()=>DB.leads, owner:r=>r.assignedTo, date:r=>crDay(r.createdAt),
   filters:[['stage', 'Stage', r=>crStage('LMS', r)], ['source', 'Lead source', r=>r.source]],
   cols:[['Lead', r=>((r.firstName || '') + ' ' + (r.lastName || '')).trim() || r.id], ['Mobile', r=>r.mobile || ''], ['Source', r=>r.source || ''],
     ['Stage', r=>crStage('LMS', r)], ['Assigned to', r=>crName(r.assignedTo)], ['Branch', r=>r.branch || ''], ['Created', r=>crDay(r.createdAt), 'date']]},
  {id:'clients', icon:'👥', label:'Clients', perm:'CMS', personLabel:'Relationship manager', dateLabel:'date created',
   about:'Clients created in the range, with their CMS stage, category, RM and book.',
   list:()=>DB.clients, owner:r=>r.rmName, date:r=>crDay(r.dateOfOnboarding || r.createdAt),
   /* Tag (24-12-2026): the tags on the client (record-notes.js, the Tag button on its page); a client carries
      several, so the filter offers each tag in use and keeps the clients that carry the one chosen */
   filters:[['stage', 'CMS stage', r=>crStage('CMS', r)], ['category', 'Client category', r=>r.clientCategory],
     ['tag', 'Tag', r=>crTags(r), 'multi']],
   cols:[['Client', r=>r.cmsName || r.id], ['Code', r=>(typeof clientCode === 'function' ? clientCode(r) : r.id)], ['Stage', r=>crStage('CMS', r)],
     ['Category', r=>r.clientCategory || ''], ['RM', r=>crName(r.rmName)], ['Branch', r=>r.branch || ''],
     ['AUM', r=>(typeof clientBookAum === 'function' ? clientBookAum(r) : 0), 'money'], ['Onboarded', r=>crDay(r.dateOfOnboarding || r.createdAt), 'date'],
     ['Tags', r=>crTags(r).join(', ')]]},
  {id:'reviews', icon:'🔁', label:'Reviews (RMS)', perm:'RMS', personLabel:'Relationship manager', dateLabel:'review meeting date',
   about:'Reviews whose meeting falls in the range, with their status and type.',
   list:()=>DB.reviews, owner:r=>r.assignTo || ((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).rmName,
   branch:r=>r.branch || ((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).branch, date:r=>crDay(r.meetingDate || r.createdAt),
   filters:[['status', 'Status', r=>crStage('RMS', r)], ['type', 'Review type', r=>r.reviewType]],
   cols:[['Client', r=>crClient(r.clientId)], ['Review type', r=>r.reviewType || ''], ['Meeting', r=>crDay(r.meetingDate), 'date'], ['Status', r=>crStage('RMS', r)],
     ['RM', r=>crName(r.assignTo || ((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).rmName)]]},
  {id:'tasks', icon:'🛠️', label:'Service Tasks (DST)', perm:'DST', personLabel:'Assigned to', dateLabel:'date assigned',
   about:'Service tasks assigned in the range, with their status and due date.',
   list:()=>DB.tasks, owner:r=>r.assignTo, date:r=>crDay(r.assignedDate || r.createdAt),
   filters:[['level', 'Task level', r=>r.parentTaskId ? 'Sub-task' : 'Main task'], ['status', 'Status', r=>r.overallStatus || 'Not Started'], ['type', 'Task type', r=>r.taskType]],
   cols:[['Task type', r=>r.taskType || ''], ['Description', r=>r.description || ''], ['Client / lead', crWho], ['Assigned', r=>crDay(r.assignedDate), 'date'],
     ['Due', r=>crDay(r.dueDate), 'date'], ['Status', r=>r.overallStatus || 'Not Started'], ['Assigned to', r=>crName(r.assignTo)]]},
  {id:'meetings', icon:'📅', label:'Meetings', perm:'Meetings', personLabel:'Organizer or attendee', dateLabel:'meeting date',
   about:'Meetings held or scheduled in the range, with who organized and attended them.',
   list:()=>DB.meetings, owner:r=>(typeof meetingOrganizerOf === 'function' ? meetingOrganizerOf(r) : r.assignTo || r.createdBy),
   personMatch:(r, id)=>(typeof meetingHas === 'function' ? meetingHas(r, id) : false) || (r.assignTo || r.createdBy) === id,
   date:r=>crDay(r.scheduledDate),
   filters:[['status', 'Status', r=>r.status || 'Scheduled'], ['type', 'Meeting type', r=>r.meetingType]],
   cols:[['Subject', r=>r.subject || r.meetingType || 'Meeting'], ['Type', r=>r.meetingType || ''], ['With', crWho], ['Date', r=>crDay(r.scheduledDate), 'date'],
     ['Time', r=>r.scheduledTime || ''], ['Status', r=>r.status || 'Scheduled'], ['Organizer', r=>crName(r.assignTo || r.createdBy)]]},
  {id:'calls', icon:'📞', label:'Calls', perm:'Calls', personLabel:'Logged by', dateLabel:'call date',
   about:'Calls made or received in the range.',
   list:()=>DB.callEntries, owner:r=>r.loggedBy, date:r=>crDay(r.callDate || r.createdAt),
   filters:[['status', 'Status', r=>r.status], ['type', 'Call type', r=>r.callType], ['category', 'Call category', r=>r.callCategory]],
   cols:[['Subject', r=>r.subject || ''], ['With', crWho], ['Type', r=>r.callType || ''], ['Category', r=>r.callCategory || ''], ['Date', r=>crDay(r.callDate || r.createdAt), 'date'],
     ['Status', r=>r.status || ''], ['Logged by', r=>crName(r.loggedBy)]]},
  {id:'business', icon:'💰', label:'Business (DBT)', perm:'Business', personLabel:'Logged by', dateLabel:'date logged',
   about:'Business logged in the range, with its amount, product and status.',
   list:()=>DB.businessEntries, owner:r=>r.createdBy, date:r=>crDay(r.loggedDate || r.createdAt),
   branch:r=>{ const c = (DB.clients || []).find(x=>x && x.id === r.clientId); if(c) return c.branch || ''; const l = (DB.leads || []).find(x=>x && x.id === r.leadId); return (l && l.branch) || ''; },
   filters:[['dbtType', 'DBT type', r=>r.dbtType], ['product', 'Product category', r=>r.productCategory], ['txnType', 'Transaction type', r=>r.transactionType], ['status', 'Status', r=>r.status]],
   cols:[['Client / lead', crWho], ['DBT type', r=>r.dbtType || ''], ['Product', r=>r.productCategory || ''], ['Transaction', r=>r.transactionType || ''],
     ['Amount', r=>crAmt(r.amount), 'money'], ['Logged', r=>crDay(r.loggedDate || r.createdAt), 'date'], ['Execution', r=>crDay(r.executionDate), 'date'],
     ['Status', r=>r.status || ''], ['Logged by', r=>crName(r.createdBy)]], amount:r=>crAmt(r.amount)},
  {id:'transactions', icon:'💳', label:'Transactions', perm:'Transactions', personLabel:'Relationship manager', dateLabel:'date initiated',
   about:'Transactions initiated in the range, with their amount, type and status.',
   list:()=>DB.transactions, owner:r=>((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).rmName || r.createdBy,
   branch:r=>((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).branch || r.branch, date:r=>crDay(r.initiatedDate || r.createdAt),
   filters:[['txnType', 'Transaction type', r=>r.transactionType], ['product', 'Product category', r=>r.productCategory], ['status', 'Status', r=>r.status]],
   cols:[['Client', r=>crClient(r.clientId)], ['Product', r=>r.product || r.productCategory || ''], ['Type', r=>r.transactionType || ''], ['Amount', r=>crAmt(r.amount), 'money'],
     ['Initiated', r=>crDay(r.initiatedDate || r.createdAt), 'date'], ['Status', r=>r.status || ''], ['RM', r=>crName(((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).rmName)]],
   amount:r=>crAmt(r.amount)},
  {id:'queries', icon:'🎫', label:'Queries (QMS)', perm:'Queries', personLabel:'Assigned to', dateLabel:'date raised',
   about:'Tickets raised in the range, with their status, category and priority.',
   list:()=>DB.queries, owner:r=>r.assignTo || ((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).rmName,
   branch:r=>r.branch || ((DB.clients || []).find(c=>c && c.id === r.clientId) || {}).branch, date:r=>crDay(r.createdAt),
   filters:[['status', 'Status', r=>r.status], ['category', 'Category', r=>r.category], ['priority', 'Priority', r=>r.priority]],
   cols:[['Subject', r=>r.subject || ''], ['Client', r=>crClient(r.clientId)], ['Category', r=>r.category || ''], ['Priority', r=>r.priority || ''],
     ['Status', r=>r.status || ''], ['Raised', r=>crDay(r.createdAt), 'date'], ['Assigned to', r=>crName(r.assignTo)]]},
  {id:'attendance', icon:'🕘', label:'Attendance', perm:'', person:'optional', personLabel:'Team member',
   about:'Each working day of the range: first punch in, last punch out, hours worked and the day\'s status (present, leave, holiday, absent…).',
   dateLabel:'the day', special:'attendance'},
];
/* ---- ANY FIELD OF THE CATEGORY (26-12-2026) ------------------------------
   Asked: "when we choose any field — for example Clients — then all client related fields that are present in
   the client field come, and we make a condition or filtering according to our need and generate the report;
   other fields also follow the same rule". Each category now offers every field its module keeps — the same
   field list its form uses, the firm's custom fields included — plus any other value its records carry, for:
   - CONDITIONS: field · operator · value, as many as wanted, all or any of them;
   - COLUMNS: which fields the report shows (the usual columns until somebody chooses);
   - DATE: which date places a record in the range (date created, onboarding, review date…).
   Values read the way the screens show them (a person's name, not their id). Still only the records this
   person can see. */
const CR_FIELD_SRC = {leads:'LMS', clients:'CMS', reviews:'RMS', tasks:'DST', meetings:'Meetings', business:'Business', transactions:'Transactions'};
const CR_SKIP_KEYS = /^(_|deletedAt$|stamp$|rev$|__)/;
const CR_PICK_TYPES = /^(select|team|clientselect|leadselect|partnerselect|reviewselect|schemeselect|amcselect|radio|multiselect|checkboxes|boolean|yesno)$/;
function crHuman(k){ return String(k).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^./, c=>c.toUpperCase()); }
/* Calls and Queries keep no field list of their own: these are the fields their forms write. */
const CR_BASE_FIELDS = {
  calls: [{k:'subject',l:'Subject'}, {k:'callType',l:'Call Type',t:'select'}, {k:'callCategory',l:'Call Category',t:'select'},
    {k:'callDate',l:'Call Date',t:'date'}, {k:'startTime',l:'Start Time'}, {k:'duration',l:'Duration'}, {k:'status',l:'Status',t:'select'},
    {k:'clientId',l:'Client',t:'clientselect'}, {k:'leadId',l:'Lead',t:'leadselect'}, {k:'loggedBy',l:'Logged By',t:'team'},
    {k:'assignTo',l:'Assigned To',t:'team'}, {k:'branch',l:'Branch',t:'select'}, {k:'description',l:'Description'}],
  queries: [{k:'subject',l:'Subject'}, {k:'category',l:'Category',t:'select'}, {k:'priority',l:'Priority',t:'select'},
    {k:'status',l:'Status',t:'select'}, {k:'channel',l:'Channel',t:'select'}, {k:'clientId',l:'Client',t:'clientselect'},
    {k:'raisedBy',l:'Raised By'}, {k:'assignTo',l:'Assigned To',t:'team'}, {k:'branch',l:'Branch',t:'select'},
    {k:'description',l:'Description'}, {k:'createdAt',l:'Raised On',t:'date'}],
};
function crModuleFields(cat){
  if(CR_BASE_FIELDS[cat.id]) return CR_BASE_FIELDS[cat.id];
  const m = CR_FIELD_SRC[cat.id];
  try {
    if(m === 'CMS' && typeof cmsFieldsFlatVisible === 'function') return cmsFieldsFlatVisible();
    if(m && typeof moduleFieldsVisible === 'function') return moduleFieldsVisible(m);
  } catch(e){}
  return [];
}
window._crFieldMemo = window._crFieldMemo || {};
/* [{k, l, t, f (the module's field def or null), group}] — the module's fields, then the record's other values. */
function crFieldsOf(cat){
  if(!cat || cat.special) return [];
  const recs = crRecords(cat);
  const memo = window._crFieldMemo[cat.id];
  if(memo && memo.n === recs.length && memo.cfg === (DB.config && DB.config.customFields)) return memo.list;
  const out = [], seen = new Set();
  crModuleFields(cat).forEach(f=>{
    if(!f || !f.k || seen.has(f.k) || f.t === 'section' || f.t === 'heading') return;
    seen.add(f.k); out.push({k: f.k, l: f.l || crHuman(f.k), t: f.t || 'text', f, group: 'Fields'});
  });
  const extra = new Map();
  for(const r of recs){
    for(const k of Object.keys(r)){
      if(seen.has(k) || extra.has(k) || CR_SKIP_KEYS.test(k)) continue;
      const v = r[k];
      if(v === null || v === undefined || v === '') continue;
      if(typeof v === 'object' && !(Array.isArray(v) && v.every(x=>typeof x !== 'object'))) continue;
      extra.set(k, /(Date|At|On)$/.test(k) || /^date/i.test(k) ? 'date' : typeof v === 'number' ? 'number' : 'text');
    }
  }
  Array.from(extra.entries()).sort((a, b)=>crHuman(a[0]).localeCompare(crHuman(b[0]))).forEach(([k, t])=>out.push({k, l: crHuman(k), t, f: null, group: 'Other values on the record'}));
  window._crFieldMemo[cat.id] = {n: recs.length, cfg: DB.config && DB.config.customFields, list: out};
  return out;
}
function crField(cat, k){ return crFieldsOf(cat).find(x=>x.k === k) || null; }
function crKind(fd){
  const t = fd.t || '';
  if(t === 'date' || t === 'datetime') return 'date';
  if(t === 'num' || t === 'number' || t === 'currency' || t === 'percent') return 'number';
  if(CR_PICK_TYPES.test(t) || (fd.f && (fd.f.opts || fd.f.optsKey))) return 'pick';
  return 'text';
}
/* The value as the screens show it; a list gives each item. */
function crShow(fd, v){
  if(v === null || v === undefined) return '';
  if(typeof v === 'boolean') return v ? 'Yes' : 'No';
  if(crKind(fd) === 'date') return crDay(v);
  try { if(fd.f && typeof displayFieldValue === 'function'){ const d = displayFieldValue(fd.f, v); return d == null ? '' : String(d); } } catch(e){}
  return String(v);
}
function crValues(fd, r){
  const v = r[fd.k];
  return Array.isArray(v) ? v.map(x=>crShow(fd, x)).filter(Boolean) : [crShow(fd, v)];
}
function crFieldText(fd, r){ return crValues(fd, r).filter(Boolean).join(', '); }
const CR_OPS = {
  text:   [['is', 'is'], ['not', 'is not'], ['has', 'contains'], ['nothas', 'does not contain'], ['empty', 'is empty'], ['filled', 'is not empty']],
  pick:   [['is', 'is'], ['not', 'is not'], ['empty', 'is empty'], ['filled', 'is not empty']],
  number: [['eq', '='], ['ne', '≠'], ['gt', '>'], ['ge', '≥'], ['lt', '<'], ['le', '≤'], ['between', 'between'], ['empty', 'is empty'], ['filled', 'is not empty']],
  date:   [['on', 'on'], ['before', 'before'], ['after', 'after'], ['between', 'between'], ['empty', 'is empty'], ['filled', 'is not empty']],
};
function crCondOk(fd, c, r){
  const kind = crKind(fd), vals = crValues(fd, r).filter(x=>String(x).trim() !== '');
  if(c.op === 'empty') return !vals.length;
  if(c.op === 'filled') return vals.length > 0;
  const want = String(c.v == null ? '' : c.v).trim();
  if(want === '' && c.op !== 'between') return true;            // an unfinished condition narrows nothing
  const lc = s => String(s).trim().toLowerCase();
  if(kind === 'number'){
    const n = vals.length ? crAmt(r[fd.k]) : null; if(n === null) return false;
    const a = crAmt(c.v), b = crAmt(c.v2);
    return c.op === 'eq' ? n === a : c.op === 'ne' ? n !== a : c.op === 'gt' ? n > a : c.op === 'ge' ? n >= a
      : c.op === 'lt' ? n < a : c.op === 'le' ? n <= a : c.op === 'between' ? (c.v === '' || n >= a) && (c.v2 === '' || c.v2 == null || n <= b) : true;
  }
  if(kind === 'date'){
    const d = vals[0] || ''; if(!d) return false;
    return c.op === 'on' ? d === want : c.op === 'before' ? d < want : c.op === 'after' ? d > want
      : c.op === 'between' ? (!c.v || d >= c.v) && (!c.v2 || d <= c.v2) : true;
  }
  if(c.op === 'is') return vals.some(x=>lc(x) === lc(want));
  if(c.op === 'not') return !vals.some(x=>lc(x) === lc(want));
  if(c.op === 'has') return vals.some(x=>lc(x).indexOf(lc(want)) >= 0);
  if(c.op === 'nothas') return !vals.some(x=>lc(x).indexOf(lc(want)) >= 0);
  return true;
}
function crCondsOk(cat, st, r){
  const conds = (st.conds || []).map(c=>({c, fd: crField(cat, c.k)})).filter(x=>x.fd);
  if(!conds.length) return true;
  return st.condAny ? conds.some(x=>crCondOk(x.fd, x.c, r)) : conds.every(x=>crCondOk(x.fd, x.c, r));
}
function crCondText(cat, c){
  const fd = crField(cat, c.k); if(!fd) return '';
  const op = (CR_OPS[crKind(fd)].find(o=>o[0] === c.op) || ['', c.op])[1];
  if(c.op === 'empty' || c.op === 'filled') return fd.l + ' ' + op;
  if(c.op === 'between') return fd.l + ' between ' + (crKind(fd) === 'date' ? crFmt(c.v) : c.v || '…') + ' and ' + (crKind(fd) === 'date' ? crFmt(c.v2) : c.v2 || '…');
  return fd.l + ' ' + op + ' ' + (crKind(fd) === 'date' ? crFmt(c.v) : (c.v || '…'));
}
/* ---- the controls ---- */
function crFieldOptions(cat, value, filter){
  const groups = {};
  crFieldsOf(cat).filter(filter || (()=>true)).forEach(fd=>{ (groups[fd.group] = groups[fd.group] || []).push(fd); });
  return Object.entries(groups).map(([g, list])=>`<optgroup label="${esc(g)}">${list.map(fd=>`<option value="${esc(fd.k)}" ${fd.k === value ? 'selected' : ''}>${esc(fd.l)}</option>`).join('')}</optgroup>`).join('');
}
function crDistinctShown(cat, fd){
  const seen = new Set();
  /* the field's own options first (a value nobody has picked yet can still be asked for) */
  const own = fd.f && Array.isArray(fd.f.opts) ? fd.f.opts : [];
  own.forEach(o=>{ const v = typeof o === 'object' && o ? (o.label || o.value) : o; if(v != null && String(v).trim()) seen.add(crShow(fd, typeof o === 'object' && o ? (o.value || o.label) : o) || String(v)); });
  for(const r of crRecords(cat)){ crValues(fd, r).forEach(v=>{ v = String(v).trim(); if(v) seen.add(v); }); if(seen.size > 400) break; }
  return Array.from(seen).sort((a, b)=>a.localeCompare(b));
}
function crValueInput(cat, fd, c, i, which){
  const kind = crKind(fd), v = which === 2 ? c.v2 : c.v, on = `crSetCond(${i},'${which === 2 ? 'v2' : 'v'}',this.value)`;
  if(kind === 'date') return `<input type="date" class="cr-cv" value="${esc(v || '')}" onchange="${on}">`;
  if(kind === 'number') return `<input type="number" step="any" class="cr-cv" value="${esc(v == null ? '' : v)}" onchange="${on}" placeholder="${which === 2 ? 'to' : 'value'}">`;
  const opts = crDistinctShown(cat, fd);
  if(kind === 'pick' && opts.length && opts.length <= 400 && (c.op === 'is' || c.op === 'not'))
    return `<select class="cr-cv" onchange="${on}"><option value="">Select…</option>${opts.map(o=>`<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const list = 'crdl_' + i;
  return `<input type="text" class="cr-cv" list="${list}" value="${esc(v || '')}" onchange="${on}" placeholder="value"><datalist id="${list}">${opts.slice(0, 400).map(o=>`<option value="${esc(o)}">`).join('')}</datalist>`;
}
function crCondsHtml(cat, st){
  const conds = st.conds || [];
  const rows = conds.map((c, i)=>{
    const fd = crField(cat, c.k);
    const ops = fd ? CR_OPS[crKind(fd)] : [];
    return `<div class="cr-cond" data-cond="${i}">
      <select class="cr-ck" onchange="crSetCond(${i},'k',this.value)"><option value="">Field…</option>${crFieldOptions(cat, c.k)}</select>
      ${fd ? `<select class="cr-co" onchange="crSetCond(${i},'op',this.value)">${ops.map(o=>`<option value="${o[0]}" ${o[0] === c.op ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select>
        ${c.op === 'empty' || c.op === 'filled' ? '' : crValueInput(cat, fd, c, i, 1) + (c.op === 'between' ? ' <span class="small-note" style="margin:0">and</span> ' + crValueInput(cat, fd, c, i, 2) : '')}` : ''}
      <button type="button" class="btn ghost sm" title="Remove this condition" onclick="crDropCond(${i})">✕</button></div>`;
  }).join('');
  return `<div class="cr-conds">
      <div class="cr-conds-h"><b>Conditions</b> <span class="small-note" style="margin:0">— any field of ${esc(cat.label.replace(/ \(.*\)$/, ''))} (${crFieldsOf(cat).length} fields)</span>
        ${conds.length > 1 ? `<select onchange="crSetAny(this.value)" style="margin-left:8px"><option value="" ${!st.condAny ? 'selected' : ''}>match all of them</option><option value="1" ${st.condAny ? 'selected' : ''}>match any of them</option></select>` : ''}</div>
      ${rows}
      <button type="button" class="btn sm" onclick="crAddCond()">+ Add condition</button>
    </div>`;
}
function crColumnsHtml(cat, st){
  const chosen = crColIds(cat, st);
  const box = (id, label) => `<label class="cr-colpick"><input type="checkbox" ${chosen.indexOf(id) >= 0 ? 'checked' : ''} onchange="crToggleCol('${jsq(id)}', this.checked)"> ${esc(label)}</label>`;
  const groups = {};
  crFieldsOf(cat).forEach(fd=>{ (groups[fd.group] = groups[fd.group] || []).push(fd); });
  return `<details class="cr-cols" ${st.colsOpen ? 'open' : ''} ontoggle="crState().colsOpen = this.open">
      <summary><b>Columns</b> <span class="small-note" style="margin:0">— ${chosen.length} shown${st.cols ? '' : ' (the usual ones)'}; open to choose any field</span></summary>
      <div class="row" style="gap:8px;margin:8px 0"><button type="button" class="btn ghost sm" onclick="crColsReset()">Usual columns</button>
        <button type="button" class="btn ghost sm" onclick="crColsAll()">Every field</button><button type="button" class="btn ghost sm" onclick="crColsNone()">Clear</button></div>
      <div class="small-note" style="margin:0 0 4px">Usual</div><div class="cr-colgrid">${cat.cols.map(c=>box('d:' + c[0], c[0])).join('')}</div>
      ${Object.entries(groups).map(([g, list])=>`<div class="small-note" style="margin:8px 0 4px">${esc(g)}</div><div class="cr-colgrid">${list.map(fd=>box('f:' + fd.k, fd.l)).join('')}</div>`).join('')}
    </details>`;
}
function crDateKeyHtml(cat, st){
  const dates = crFieldsOf(cat).filter(fd=>crKind(fd) === 'date');
  if(!dates.length) return '';
  return `<div class="field cr-f"><label for="cr_datekey">Place records in the range by</label><select id="cr_datekey" onchange="crSetDateKey(this.value)">
      <option value="">${esc(crHuman(cat.dateLabel))} (usual)</option>${crFieldOptions(cat, st.dateKey, fd=>crKind(fd) === 'date')}</select></div>`;
}
/* ---- state changes ---- */
function crAddCond(){ const st = crState(); st.conds = (st.conds || []).concat([{k: '', op: '', v: '', v2: ''}]); crRedraw(); }
function crDropCond(i){ const st = crState(); (st.conds || []).splice(i, 1); crRedraw(); }
function crSetAny(v){ crState().condAny = !!v; crRedraw(); }
function crSetCond(i, key, value){
  const st = crState(), c = (st.conds || [])[i]; if(!c) return;
  c[key] = value;
  if(key === 'k'){ const fd = crField(crCat(st.cat), value); c.op = fd ? CR_OPS[crKind(fd)][0][0] : ''; c.v = ''; c.v2 = ''; }
  crRedraw();
}
function crSetDateKey(v){ crState().dateKey = v || ''; crRedraw(); }
function crColIds(cat, st){ return st.cols ? st.cols.slice() : cat.cols.map(c=>'d:' + c[0]); }
function crToggleCol(id, on){
  const st = crState(), cat = crCat(st.cat); let ids = crColIds(cat, st);
  ids = on ? (ids.indexOf(id) >= 0 ? ids : ids.concat([id])) : ids.filter(x=>x !== id);
  st.cols = ids; st.colsOpen = true; crRedraw();
}
function crColsReset(){ const st = crState(); st.cols = null; st.colsOpen = true; crRedraw(); }
function crColsAll(){ const st = crState(), cat = crCat(st.cat); st.cols = cat.cols.map(c=>'d:' + c[0]).concat(crFieldsOf(cat).map(fd=>'f:' + fd.k)); st.colsOpen = true; crRedraw(); }
function crColsNone(){ const st = crState(); st.cols = []; st.colsOpen = true; crRedraw(); }
/* The columns as [label, value(r), kind]. */
function crColumns(cat, st){
  if(!st.cols) return cat.cols;
  return st.cols.map(id=>{
    if(id.indexOf('d:') === 0) return cat.cols.find(c=>c[0] === id.slice(2)) || null;
    const fd = crField(cat, id.slice(2)); if(!fd) return null;
    const kind = crKind(fd) === 'date' ? 'date' : fd.t === 'currency' ? 'money' : '';
    return [fd.l, kind === 'money' ? (r=>crAmt(r[fd.k])) : (r=>crFieldText(fd, r)), kind];
  }).filter(Boolean);
}
function crDateOf(cat, st, r){
  if(st.dateKey){ const fd = crField(cat, st.dateKey); if(fd) return crValues(fd, r)[0] || ''; }
  return cat.date(r);
}
function crCat(id){ return CR_CATS.find(c=>c.id === id) || null; }
function crCatsAllowed(){ return CR_CATS.filter(c=>!c.perm || crCan(c.perm)); }

/* ---- state ---------------------------------------------------------- */
function crState(){
  if(!window._cr){ const r = crRange('month'); window._cr = {cat:'', f:{}, from:r[0], to:r[1], range:'month'}; }
  return window._cr;
}
function crRedraw(){
  const el = document.getElementById('crWrap');
  if(el) el.innerHTML = crBody(); else if(typeof render === 'function') render();
}
function crPickCat(id){ const st = crState(); st.cat = id; st.f = {}; st.conds = []; st.condAny = false; st.cols = null; st.dateKey = ''; crRedraw(); }
function crSetFilter(k, v){ const st = crState(); if(v) st.f[k] = v; else delete st.f[k]; crRedraw(); }
function crSetDate(which, v){ const st = crState(); st[which] = v; st.range = ''; crRedraw(); }
function crSetRange(id){ const st = crState(); const r = crRange(id); if(r){ st.from = r[0]; st.to = r[1]; st.range = id; } crRedraw(); }

/* ---- what is missing before a report can be drawn -------------------- */
function crMissing(cat, st){
  if(!cat) return 'Choose what the report is about.';
  if(cat.person === 'required' && !st.f.person) return 'Select the ' + cat.personLabel.toLowerCase() + ' the ' + cat.label.split(' ·')[0] + ' report is for.';
  if(!st.from || !st.to) return 'Choose the start and end date.';
  if(st.to < st.from) return 'The end date is before the start date.';
  if(cat.special && crDaysBetween(st.from, st.to) + 1 > CR_MAX_DAYS_PERSON) return 'A ' + cat.label.split(' ·')[0] + ' report covers at most ' + CR_MAX_DAYS_PERSON + ' days — shorten the range.';
  return '';
}

/* ---- the page ------------------------------------------------------- */
function crView(){ return `<div id="crWrap">${crBody()}</div>`; }
function crBody(){
  const st = crState(), cats = crCatsAllowed();
  if(st.cat && !cats.some(c=>c.id === st.cat)){ st.cat = ''; st.f = {}; }
  const cat = crCat(st.cat);
  if(!cats.length) return `<div class="empty">There is nothing here you may report on.</div>`;
  const step = (n, title, body) => `<div class="cr-step"><div class="cr-step-h"><span class="cr-num">${n}</span>${esc(title)}</div>${body}</div>`;
  const missing = crMissing(cat, st);
  return `
    <div class="small-note" style="margin:0 0 12px">Choose what the report is about, then who and which records, then the dates. The report draws itself as soon as the choices are complete, from the records you can see.</div>
    <div class="cr-steps">
      ${step(1, 'What is the report about?', `<div class="cr-cats">${cats.map(c=>`<button type="button" class="cr-cat ${c.id === st.cat ? 'on' : ''}" aria-pressed="${c.id === st.cat}" onclick="crPickCat('${c.id}')">${c.icon} ${esc(c.label)}</button>`).join('')}</div>
        ${cat ? `<div class="small-note" style="margin:8px 0 0">${esc(cat.about)}</div>` : ''}`)}
      ${cat ? step(2, 'Filters', crFiltersHtml(cat, st) + (cat.special ? '' : crCondsHtml(cat, st) + crColumnsHtml(cat, st))) : ''}
      ${cat ? step(3, 'Date range', crDatesHtml(cat, st)) : ''}
    </div>
    <div id="crOut" class="cr-out">${missing ? `<div class="cr-wait">${esc(missing)}</div>` : crReportHtml(cat, st)}</div>`;
}
function crSelectHtml(id, label, options, value, onchange, req){
  return `<div class="field cr-f"><label for="${id}">${esc(label)}${req ? ' <span class="req">*</span>' : ''}</label>
    <select id="${id}" data-picked="1" onchange="${onchange}">
      <option value="">${req ? 'Select…' : 'All'}</option>
      ${options.map(o=>`<option value="${esc(o[0])}" ${String(o[0]) === String(value || '') ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}
    </select></div>`;
}
/* The pick lists of a category, made from its records (all dates), so a value the firm added is there. */
function crTags(r){ return Array.isArray(r && r.tags) ? r.tags.filter(t=>typeof t === 'string' && t.trim()).map(t=>t.trim()) : []; }
function crDistinct(rows, fn){
  const seen = new Map();
  const put = v => { v = String(v == null ? '' : v).trim(); if(v && !seen.has(v)) seen.set(v, v); };
  /* a filter whose value is a list (tags) offers each item */
  rows.forEach(r=>{ let v = ''; try { v = fn(r); } catch(e){} if(Array.isArray(v)) v.forEach(put); else put(v); });
  return Array.from(seen.keys()).sort((a, b)=>a.localeCompare(b)).map(v=>[v, v]);
}
function crFiltersHtml(cat, st){
  if(cat.special){
    const people = crPeople().map(p=>[p.id, p.name + (p.id === currentUser ? ' (you)' : '')]);
    return `<div class="cr-frow">${crSelectHtml('cr_person', cat.personLabel, people, st.f.person, "crSetFilter('person', this.value)", cat.person === 'required')}</div>
      <div class="small-note" style="margin:6px 0 0">${cat.person === 'required' ? 'Required.' : 'Leave on All for everyone listed.'} You can choose yourself${crPeople().length > 1 ? ' and the people who report to you' : ''}.</div>`;
  }
  const rows = crRecords(cat);
  const owners = new Map();
  rows.forEach(r=>{ const o = cat.owner(r); if(o && !owners.has(o)) owners.set(o, crName(o)); });
  if(cat.id === 'meetings') rows.forEach(r=>{ (typeof meetingInternalIds === 'function' ? meetingInternalIds(r) : []).forEach(id=>{ if(id && !owners.has(id)) owners.set(id, crName(id)); }); });
  const people = Array.from(owners.entries()).sort((a, b)=>a[1].localeCompare(b[1]));
  const branchFn = cat.branch || (r=>r.branch);
  const branches = crDistinct(rows, branchFn);
  return `<div class="cr-frow">
      ${crSelectHtml('cr_person', cat.personLabel, people, st.f.person, "crSetFilter('person', this.value)")}
      ${branches.length > 1 ? crSelectHtml('cr_branch', 'Branch', branches, st.f.branch, "crSetFilter('branch', this.value)") : ''}
      ${(cat.filters || []).map(f=>{ const opts = crDistinct(rows, f[2]); return opts.length ? crSelectHtml('cr_' + f[0], f[1], opts, st.f[f[0]], `crSetFilter('${f[0]}', this.value)`) : ''; }).join('')}
    </div>`;
}
function crDatesHtml(cat, st){
  return `<div class="cr-frow">
      ${cat.special ? '' : crDateKeyHtml(cat, st)}
      <div class="field cr-f"><label for="cr_from">Start date <span class="req">*</span></label><input id="cr_from" type="date" value="${esc(st.from || '')}" onchange="crSetDate('from', this.value)"></div>
      <div class="field cr-f"><label for="cr_to">End date <span class="req">*</span></label><input id="cr_to" type="date" value="${esc(st.to || '')}" onchange="crSetDate('to', this.value)"></div>
    </div>
    <div class="cr-ranges">${CR_RANGES.filter(r=>!(cat.special && r[0] === 'all')).map(r=>`<button type="button" class="btn sm ${st.range === r[0] ? 'primary' : 'ghost'}" onclick="crSetRange('${r[0]}')">${esc(r[1])}</button>`).join('')}</div>
    <div class="small-note" style="margin:6px 0 0">Records are placed in the range by ${esc(st.dateKey && !cat.special && crField(cat, st.dateKey) ? crField(cat, st.dateKey).l.toLowerCase() : cat.dateLabel)}.</div>`;
}

/* ---- the records ---------------------------------------------------- */
function crRecords(cat){
  if(!cat || cat.special) return [];
  return crVisible(cat.list(), cat.owner, cat.branch);
}
/* The rows of a category the choices select. */
function crSelect(cat, st){
  const branchFn = cat.branch || (r=>r.branch);
  return crRecords(cat).filter(r=>{
    const d = crDateOf(cat, st, r);
    if(!d || d < st.from || d > st.to) return false;
    if(!crCondsOk(cat, st, r)) return false;
    if(st.f.person && !(cat.personMatch ? cat.personMatch(r, st.f.person) : cat.owner(r) === st.f.person)) return false;
    if(st.f.branch && String(branchFn(r) || '') !== st.f.branch) return false;
    for(const f of (cat.filters || [])){
      if(!st.f[f[0]]) continue;
      let v = ''; try { v = f[2](r); } catch(e){}
      if(f[3] === 'multi'){ if(!(Array.isArray(v) ? v : []).some(x=>String(x).trim() === st.f[f[0]])) return false; continue; }
      if(String(v == null ? '' : v).trim() !== st.f[f[0]]) return false;
    }
    return true;
  }).sort((a, b)=>String(crDateOf(cat, st, b)).localeCompare(String(crDateOf(cat, st, a))));
}
/* One table, whatever the category: {head, kinds, rows (values), sums, groups, cards}. */
function crBuild(cat, st){
  if(cat.special === 'djt') return crBuildDjt(st);
  if(cat.special === 'attendance') return crBuildAttendance(st);
  const recs = crSelect(cat, st);
  const cols = crColumns(cat, st);
  const head = cols.map(c=>c[0]), kinds = cols.map(c=>c[2] || '');
  const rows = recs.map(r=>cols.map(c=>{ try { const v = c[1](r); return v == null ? '' : v; } catch(e){ return ''; } }));
  const total = cat.amount ? recs.reduce((s, r)=>s + cat.amount(r), 0) : null;
  const statusF = (cat.filters || []).find(f=>f[0] === 'status' || f[0] === 'stage');
  const groups = [];
  if(statusF) groups.push({title:'By ' + statusF[1].toLowerCase(), list: crGroup(recs, statusF[2], cat.amount)});
  if(!st.f.person) groups.push({title:'By ' + cat.personLabel.toLowerCase(), list: crGroup(recs, r=>crName(cat.owner(r)) || 'Unassigned', cat.amount)});
  const cards = [{label: cat.label.replace(/ \(.*\)$/, ''), value: String(recs.length)}];
  if(total !== null) cards.push({label:'Total amount', value: crMoney(total)});
  if(statusF){ const g = groups[0].list[0]; if(g) cards.push({label:'Most common ' + statusF[1].toLowerCase(), value: g.label + ' (' + g.n + ')'}); }
  return {head, kinds, rows, groups, cards};
}
function crGroup(recs, fn, amount){
  const m = new Map();
  recs.forEach(r=>{ let k = ''; try { k = fn(r); } catch(e){} k = String(k == null ? '' : k).trim() || '(blank)';
    const g = m.get(k) || {label:k, n:0, amt:0}; g.n++; if(amount) g.amt += amount(r); m.set(k, g); });
  return Array.from(m.values()).sort((a, b)=>b.n - a.n || a.label.localeCompare(b.label));
}

/* ---- DJT: the person's day, every day of the range -------------------- */
/* Another person's DJT rows, read a week at a time (/api/djt/rows allows up to a week) and kept for a minute. */
function crDjtFetch(userId, from, to){
  if(userId === currentUser) return {rows: null, done: true};
  window._crDjt = window._crDjt || {};
  const key = userId + '|' + from + '|' + to, c = window._crDjt[key];
  if(c && (c.loading || Date.now() - c.at < 60000)) return c;
  const entry = window._crDjt[key] = {loading: true, at: Date.now(), rows: c && c.rows, error: ''};
  const chunks = [];
  for(let s = from; s <= to; s = crAddDays(s, 7)){ const e = crAddDays(s, 6) > to ? to : crAddDays(s, 6); chunks.push([s, e]); }
  Promise.all(chunks.map(([s, e])=>fetch('/api/djt/rows?user=' + encodeURIComponent(userId) + '&from=' + s + '&to=' + e, {headers: apiHeaders()})
    .then(r=>r.json().then(j=>{ if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j.rows || {}; }))))
    .then(parts=>{
      const merged = {};
      parts.forEach(p=>Object.keys(p).forEach(k=>{
        const have = merged[k] = merged[k] || [], ids = new Set(have.map(r=>r && String(r.id)));
        (p[k] || []).forEach(r=>{ if(r && !ids.has(String(r.id))){ ids.add(String(r.id)); have.push(r); } });
      }));
      Object.assign(entry, {rows: merged, loading: false, done: true, at: Date.now()});
    })
    .catch(e=>Object.assign(entry, {loading: false, done: true, error: String(e.message || e), at: Date.now()}))
    .then(()=>{ if(document.getElementById('crWrap')) crRedraw(); });
  return entry;
}
function crBuildDjt(st){
  const uid = st.f.person;
  const got = crDjtFetch(uid, st.from, st.to);
  if(got.loading && !got.rows) return {loading: 'Reading ' + crName(uid) + '\'s DJT…'};
  if(got.error) return {error: 'The DJT for ' + crName(uid) + ' could not be read: ' + got.error};
  const head = ['Date', 'Source', 'Job', 'Detail', 'Time', 'Status'], kinds = ['date', '', '', '', '', ''];
  const rows = [], reflections = [];
  let done = 0, open = 0, cancelled = 0;
  const bySource = new Map();
  const collect = ()=>{
    for(let d = st.from; d <= st.to; d = crAddDays(d, 1)){
      let work = [];
      try { work = typeof djtWork === 'function' ? djtWork(d, uid) : []; } catch(e){ work = []; }
      work.forEach(w=>{
        rows.push([d, w.source || '', w.title || '', w.detail || '', w.time || '', w.cancelled ? 'Cancelled' : w.done ? 'Done' : (w.status || 'Open')]);
        if(w.cancelled) cancelled++; else if(w.done) done++; else open++;
        const g = bySource.get(w.source || '—') || {label: w.source || '—', n: 0, amt: 0}; g.n++; bySource.set(g.label, g);
      });
      const e = typeof djtEntryFor === 'function' ? djtEntryFor(d, uid) : null;
      if(e && (e.learning || e.breakdown || e.breakthrough)) reflections.push({d, e});
    }
  };
  if(got.rows && typeof djtOverlay === 'function') djtOverlay(got.rows, collect); else collect();
  return {head, kinds, rows,
    cards: [{label:'Jobs on the DJT', value: String(rows.length)}, {label:'Done', value: String(done)}, {label:'Still open', value: String(open)},
      {label:'Cancelled', value: String(cancelled)}, {label:'Days with a reflection', value: String(reflections.length)}],
    groups: [{title:'By source', list: Array.from(bySource.values()).sort((a, b)=>b.n - a.n)}],
    extra: reflections.length ? `<div class="section-title">Reflections — learning, breakdown, breakthrough</div>
      <div class="res-tbl-wrap"><table class="res-tbl cr-tbl"><thead><tr><th>Date</th><th>Learning</th><th>Breakdown</th><th>Breakthrough</th></tr></thead><tbody>
      ${reflections.map(x=>`<tr><td>${esc(crFmt(x.d))}</td><td>${esc(x.e.learning || '')}</td><td>${esc(x.e.breakdown || '')}</td><td>${esc(x.e.breakthrough || '')}</td></tr>`).join('')}
      </tbody></table></div>` : '',
    csvExtra: reflections.map(x=>[x.d, 'Reflection', 'Learning: ' + (x.e.learning || ''), 'Breakdown: ' + (x.e.breakdown || '') + ' · Breakthrough: ' + (x.e.breakthrough || ''), '', ''])};
}

/* ---- Attendance: each day of the range, for each person ---------------- */
function crHhmm(iso){ if(!iso) return ''; const d = new Date(iso); return isNaN(d) ? '' : crPad(d.getHours()) + ':' + crPad(d.getMinutes()); }
function crBuildAttendance(st){
  const people = st.f.person ? crPeople().filter(p=>p.id === st.f.person) : crPeople();
  const head = ['Date', 'Team member', 'First in', 'Last out', 'Hours worked', 'Status'], kinds = ['date', '', '', '', '', ''];
  const rows = [], byStatus = new Map();
  let minutes = 0, present = 0;
  for(let d = st.from; d <= st.to; d = crAddDays(d, 1)){
    people.forEach(p=>{
      const rec = typeof hrAttendanceOf === 'function' ? hrAttendanceOf(p.id, d) : null;
      let status = {label: rec ? 'Recorded' : '—', code: ''};
      try { if(typeof hrDayStatus === 'function') status = hrDayStatus(p.id, d, rec); } catch(e){}
      const ss = rec && Array.isArray(rec.sessions) ? rec.sessions.filter(s=>s && s.in) : [];
      const first = ss.length ? ss.map(s=>s.in).sort()[0] : '';
      const outs = ss.map(s=>s.out).filter(Boolean).sort();
      let m = 0; try { m = rec && typeof hrWorkedMinutes === 'function' ? hrWorkedMinutes(rec) : 0; } catch(e){}
      minutes += m; if(m > 0) present++;
      rows.push([d, p.name, crHhmm(first), crHhmm(outs[outs.length - 1]), m ? Math.floor(m / 60) + 'h ' + crPad(m % 60) + 'm' : '', status.label]);
      const g = byStatus.get(status.label) || {label: status.label, n: 0, amt: 0}; g.n++; byStatus.set(status.label, g);
    });
  }
  return {head, kinds, rows,
    cards: [{label:'Person-days', value: String(rows.length)}, {label:'Days worked', value: String(present)},
      {label:'Hours worked', value: Math.floor(minutes / 60) + 'h ' + crPad(minutes % 60) + 'm'},
      {label:'Average a worked day', value: present ? (minutes / present / 60).toFixed(1) + ' h' : '—'}],
    groups: [{title:'By status', list: Array.from(byStatus.values()).sort((a, b)=>b.n - a.n)}]};
}

/* ---- drawing the report --------------------------------------------- */
function crCell(v, kind){ return kind === 'money' ? esc(crMoney(v)) : kind === 'date' ? esc(crFmt(v)) : esc(String(v)); }
function crReportHtml(cat, st){
  let r;
  try { r = crBuild(cat, st); } catch(e){ return `<div class="res-error">The report could not be drawn: ${esc(e.message || e)}</div>`; }
  if(r.loading) return `<div class="cr-wait">${esc(r.loading)}</div>`;
  if(r.error) return `<div class="res-error">${esc(r.error)}</div>`;
  const parts = [cat.label.split(' ·')[0] + ' report'];
  if(st.f.person) parts.push(crName(st.f.person));
  const title = parts.join(' — ') + ' · ' + crFmt(st.from) + ' to ' + crFmt(st.to);
  const shown = r.rows.slice(0, CR_MAX_ROWS_SHOWN);
  const chosen = Object.keys(st.f).filter(k=>k !== 'person' && st.f[k]).map(k=>{ const f = (cat.filters || []).find(x=>x[0] === k); return (k === 'branch' ? 'Branch' : f ? f[1] : k) + ': ' + st.f[k]; })
    .concat(cat.special ? [] : (st.conds || []).map(c=>crCondText(cat, c)).filter(Boolean).map((x, i, a)=>a.length > 1 && st.condAny ? 'any: ' + x : x));
  return `
    <div class="cr-rep-head">
      <div><h3 style="margin:0">${cat.icon} ${esc(title)}</h3>
        ${chosen.length ? `<div class="small-note" style="margin:2px 0 0">${esc(chosen.join(' · '))}</div>` : ''}</div>
      <div class="row" style="gap:8px">
        <button class="btn sm" onclick="crDownloadCsv()" ${r.rows.length ? '' : 'disabled'}>⬇️ Download CSV</button>
        <button class="btn sm ghost" onclick="window.print()">🖨 Print / PDF</button>
      </div>
    </div>
    <div class="res-cards">${(r.cards || []).map(c=>`<div class="res-card"><div class="res-card-l">${esc(c.label)}</div><div class="res-card-v">${esc(c.value)}</div></div>`).join('')}</div>
    ${r.rows.length ? `${(r.groups || []).filter(g=>g.list.length > 1 || (g.list[0] && g.list[0].label !== '(blank)')).length ? `<div class="cr-groups">${(r.groups || []).map(g=>!g.list.length ? '' : `<div class="cr-group">
        <div class="res-section-t">${esc(g.title)}</div>
        ${g.list.slice(0, 12).map(x=>`<div class="res-kv"><span>${esc(x.label)}</span><b>${x.n}${cat.amount ? ' · ' + esc(crMoney(x.amt)) : ''}</b></div>`).join('')}
        ${g.list.length > 12 ? `<div class="small-note">and ${g.list.length - 12} more</div>` : ''}</div>`).join('')}</div>` : ''}
      <div class="section-title">${r.rows.length} row${r.rows.length === 1 ? '' : 's'}${r.rows.length > CR_MAX_ROWS_SHOWN ? ' — the first ' + CR_MAX_ROWS_SHOWN + ' shown; Download CSV has all of them' : ''}</div>
      <div class="res-tbl-wrap" style="max-height:560px"><table class="res-tbl cr-tbl"><thead><tr>${r.head.map(h=>`<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${shown.map(row=>`<tr>${row.map((v, i)=>`<td>${crCell(v, r.kinds[i])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
      : `<div class="cr-wait">Nothing matches these choices between ${esc(crFmt(st.from))} and ${esc(crFmt(st.to))}.</div>`}
    ${r.extra || ''}`;
}
function crDownloadCsv(){
  const st = crState(), cat = crCat(st.cat);
  if(!cat || crMissing(cat, st)) return;
  const r = crBuild(cat, st);
  if(!r || !r.rows) return;
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lines = [r.head.map(q).join(',')].concat(r.rows.concat(r.csvExtra || []).map(row=>row.map((v, i)=>q(r.kinds[i] === 'money' ? Math.round(Number(v) || 0) : v)).join(',')));
  const name = ['Custom-Report', cat.id, st.f.person ? crName(st.f.person) : '', st.from, st.to].filter(Boolean).join('-').replace(/[^A-Za-z0-9.-]+/g, '-') + '.csv';
  if(typeof exportDownload === 'function') exportDownload(name, lines.join('\r\n'));
  if(typeof logAudit === 'function') logAudit('Reports', 'customReport', 'Custom report downloaded', [{field: 'Report', oldValue: '', newValue: cat.label + ' · ' + st.from + ' to ' + st.to}]);
}

/* ---- styles --------------------------------------------------------- */
(function(){
  if(typeof document === 'undefined' || document.getElementById('crStyles')) return;
  const s = document.createElement('style'); s.id = 'crStyles';
  s.textContent = `
  .cr-steps{display:grid;gap:12px}
  .cr-step{border:1px solid var(--border, #EEE8E2);border-radius:12px;padding:12px 14px;background:var(--card, #fff)}
  .cr-step-h{font-weight:700;display:flex;align-items:center;gap:8px;margin-bottom:8px}
  .cr-num{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:var(--primary, #164B5E);color:#fff;font-size:12px}
  .cr-cats{display:flex;flex-wrap:wrap;gap:8px}
  .cr-cat{border:1px solid var(--border, #EEE8E2);background:var(--card, #fff);color:inherit;border-radius:20px;padding:7px 14px;cursor:pointer;font:inherit;font-size:13.5px}
  .cr-cat:hover{border-color:var(--primary, #164B5E)}
  .cr-cat.on{background:var(--primary, #164B5E);border-color:var(--primary, #164B5E);color:#fff}
  .cr-frow{display:flex;flex-wrap:wrap;gap:10px}
  .cr-f{min-width:180px;flex:1 1 180px;max-width:280px;margin:0}
  .cr-ranges{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .cr-out{margin-top:14px}
  .cr-wait{padding:18px;border:1px dashed var(--border, #EEE8E2);border-radius:12px;text-align:center;color:var(--muted, #5F6B7A)}
  .cr-rep-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:10px}
  .cr-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin:12px 0}
  .cr-group{border:1px solid var(--border, #EEE8E2);border-radius:10px;padding:8px 10px}
  .cr-tbl td{white-space:normal;max-width:320px}
  .cr-conds{margin-top:12px;border-top:1px dashed var(--border, #EEE8E2);padding-top:10px;display:grid;gap:8px;justify-items:start}
  .cr-cond{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
  .cr-cond select,.cr-cond input{min-width:150px;max-width:260px}
  .cr-cols{margin-top:12px;border-top:1px dashed var(--border, #EEE8E2);padding-top:10px}
  .cr-cols summary{cursor:pointer}
  .cr-colgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:4px 12px}
  .cr-colpick{font-size:13px;display:flex;gap:6px;align-items:center;font-weight:400}
  @media print{.cr-steps,.cr-rep-head .row{display:none!important}.res-tbl-wrap{max-height:none!important;overflow:visible!important}}`;
  document.head.appendChild(s);
})();
