/* =====================================================================
   OPERATIONS: PRODUCT / AREA AND TAT ON DST, AND THE OPERATIONS INCENTIVE (26-12-2026)

   Asked: "add a product area field in our DST and mention the TAT of every task in the excel; I want to build
   an incentive model of our operation team member like sales — read and build the incentive functionality".
   Three files: Operations_Task_List_With_TAT_1.xlsx (130 tasks by Product / Area with a Standard TAT),
   Operations_Incentive_as_on_22-12-2026.xlsx (FINAL and Back End) and its Full Guide (.docx).

   1. DST. "Product / Area" sits above Task Type. Chosen, Task Type lists that area's tasks, each with its TAT,
      and picking one fills the Due Date: TAT is in working days, 1 = the same working day (weekly offs from
      Setup › General › Working Days and HR holidays are skipped). The DST keeps productArea, opsTaskId,
      tatDays and tatDueDate; once Completed it reads Within TAT or Delayed against tatDueDate. With no area
      chosen, Task Type is the firm's own list exactly as before.

   2. The incentive. A third method beside Sales and Non-sales — Operations — chosen per department (Setup › HR
      › Incentive Grid › Who is paid which way) or on the account. The SALES MODEL IS NOT CHANGED: its grid, its
      rates, its sheet and its arithmetic are untouched; only the places that decide which method a person is on
      know a third answer. The Operations month is the workbook's FINAL sheet:
        Earned points of a row = Quantity × Points per unit (by designation) × RW × TW × QW
          RW Work Role: Independent 1 · Joint - Leader Role 0.75 · Joint - Support Role 0.5 · Joint with Senior 0.25
          TW TAT:       Within TAT 1 · Delayed 0.5
          QW Quality:   Right first time 1 · Rework done 0.5
        Every row earns (31-12-2026: approval is automatic — the Approval column is gone). Target EP = the monthly fixed salary. Achievement = Total EP ÷ Target.
        Qualified at 1.00X or more. Excess = Total EP − Target.
        Multiplier: below 1.00X 0 · 1.00X 1.10 · 1.50X 1.20 · 2.00X 1.30.
        Final incentive = Excess × Conversion rate × Multiplier — "Rate pending" until a rate is approved.
        Paid 50% the next month, 25% after the quarter, 25% in April.
      The month's rows fill themselves from the person's Completed DSTs that carry an operations task: one row
      per task and TAT result, quantity = how many, TAT taken from the DST itself. Work Role, Quality and
      Approval are the reviewer's; rows can be added by hand, as on the workbook.
   ===================================================================== */

const OPS_ROLES = ['Independent', 'Joint - Leader Role', 'Joint - Support Role', 'Joint with Senior'];
const OPS_TATS = ['Within TAT', 'Delayed'];
const OPS_QUALITIES = ['Right first time', 'Rework done'];
/* (31-12-2026) "remove the approval column it is approved automatic": every row earns; an old row's stored
   approval value is ignored. */
const OPS_TIERS = [['executive', 'Executive'], ['senior', 'Senior'], ['manager', 'Manager']];

function opsDefaults(){
  return {
    rate: null,                                  // Back End C4: ₹ per excess point — blank until management approves
    multiplier: [{from: 0, factor: 0}, {from: 1, factor: 1.1}, {from: 1.5, factor: 1.2}, {from: 2, factor: 1.3}],
    role: {'Independent': 1, 'Joint - Leader Role': 0.75, 'Joint - Support Role': 0.5, 'Joint with Senior': 0.25},
    tat: {'Within TAT': 1, 'Delayed': 0.5},
    quality: {'Right first time': 1, 'Rework done': 0.5},
    disbursal: [{label: 'Monthly', share: 0.5, note: 'Paid the next month'},
                {label: 'Quarterly', share: 0.25, note: 'Paid the month after the quarter ends'},
                {label: 'Annual', share: 0.25, note: 'Paid in April'}],
    /* which designations read the Senior and the Manager points (Back End list 4); everybody else is Executive */
    seniorDesignations: ['Senior Operations Executive'],
    managerDesignations: ['Operations Manager'],
    taskEdits: {},     // {taskId: {tat, unit, points:{executive, senior, manager}, active}}
    addedTasks: [],    // tasks the firm adds: {id, area, task, unit, tat, points}
  };
}
function opsCfg(){
  const d = opsDefaults();
  const s = (typeof DB !== 'undefined' && DB.config && DB.config.opsIncentive) || {};
  return Object.assign(d, s, {role: Object.assign({}, d.role, s.role), tat: Object.assign({}, d.tat, s.tat),
    quality: Object.assign({}, d.quality, s.quality)});
}
async function opsCfgSet(key, value){
  if(!opsMaySetUp()){ alert('The operations incentive is HR’s to set.'); return; }
  const before = (DB.config.opsIncentive || {})[key];
  DB.config.opsIncentive = Object.assign({}, DB.config.opsIncentive, {[key]: value});
  await save('config');
  await logAudit('Settings', 'opsIncentive', 'Operations incentive changed',
    [{field: key, oldValue: JSON.stringify(before === undefined ? '' : before).slice(0, 180), newValue: JSON.stringify(value).slice(0, 180)}]);
  render();
}
function opsMaySetUp(){ return (typeof incMayAdminister === 'function' && incMayAdminister()) || (typeof isAdmin === 'function' && isAdmin()); }
function opsNum(v){ if(v === null || v === undefined || v === '') return null; const n = Number(String(v).replace(/[,\s₹]/g, '')); return isFinite(n) ? n : null; }

/* ---- the task master, with the firm's edits ---------------------------- */
function opsAllTasks(){
  const cfg = opsCfg();
  const seed = (typeof OPS_TASK_SEED !== 'undefined' ? OPS_TASK_SEED : []);
  return seed.concat(cfg.addedTasks || []).map(t=>{
    const e = (cfg.taskEdits || {})[t.id] || {};
    return Object.assign({}, t, {
      tat: e.tat !== undefined ? opsNum(e.tat) : t.tat,
      unit: e.unit !== undefined ? e.unit : t.unit,
      points: Object.assign({}, t.points, e.points || {}),
      active: e.active !== undefined ? e.active !== false : t.active !== false});
  });
}
function opsTasks(){ return opsAllTasks().filter(t=>t.active); }
function opsTask(id){ return id ? opsAllTasks().find(t=>t.id === id) || null : null; }
function opsAreas(){ const out = []; opsTasks().forEach(t=>{ if(out.indexOf(t.area) < 0) out.push(t.area); }); return out; }
function opsTasksOfArea(area){ return opsTasks().filter(t=>t.area === area); }
function opsTatLabel(tat){ return tat == null ? 'TAT not set' : 'TAT ' + tat + ' working day' + (tat === 1 ? ' (same day)' : 's'); }

/* ---- TAT in working days ------------------------------------------------ */
function opsIsWorkday(day){
  const work = typeof isWorkingDay === 'function' ? isWorkingDay(day) : new Date(day + 'T00:00:00').getDay() !== 0;
  const holiday = typeof hrHolidayOn === 'function' ? (()=>{ try { return !!hrHolidayOn(day); } catch(e){ return false; } })() : false;
  return work && !holiday;
}
function opsAddDay(day, n){ const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
/* The day a task is due on: TAT 1 is the first working day from the start (the start itself, when it is one). */
function opsTatDue(start, tat){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(String(start || '')) || !(Number(tat) >= 1)) return '';
  let day = start, left = Number(tat), guard = 0;
  while(guard++ < 400){
    if(opsIsWorkday(day)){ left--; if(left === 0) return day; }
    day = opsAddDay(day, 1);
  }
  return '';
}
function opsLocalDay(iso){
  if(!iso) return '';
  const d = new Date(iso); if(isNaN(d)) return String(iso).slice(0, 10);
  return typeof hrDateKey === 'function' ? hrDateKey(d) : new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
/* Within TAT / Delayed for a completed DST; Open / Overdue for one still running; '' with no TAT. */
function opsTatResult(t){
  if(!t || !t.tatDueDate) return '';
  if(t.overallStatus === 'Completed'){
    const done = opsLocalDay(t.completedAt || t.updatedAt);
    return done && done <= t.tatDueDate ? 'Within TAT' : 'Delayed';
  }
  if(t.overallStatus === 'Cancelled') return '';
  return opsLocalDay(new Date().toISOString()) > t.tatDueDate ? 'Overdue' : 'Open';
}

/* ---- the DST form --------------------------------------------------------- */
/* Product / Area, then Task Type: the area's tasks with their TAT, or — no area — the firm's own list as before. */
function opsDstTaskTypeHtml(rec, taskTypeField){
  rec = rec || {};
  const area = rec.productArea || '';
  return `<div id="opsDstWrap">${opsDstInnerHtml(area, rec.taskType || '', taskTypeField)}</div>`;
}
function opsDstInnerHtml(area, taskType, taskTypeField){
  const areas = opsAreas();
  if(area && areas.indexOf(area) < 0) areas.push(area);
  const areaSel = `<div class="field"><label>Product / Area</label><select id="f_productArea" onchange="opsDstArea(this.value)">
      <option value="">Select…</option>${areas.map(a=>`<option value="${esc(a)}" ${a === area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
      <div class="small-note" style="margin-top:4px">Choose the area to pick an operations task with its TAT. Leave it blank for the other task types.</div></div>`;
  if(!area) return areaSel + (taskTypeField ? fieldInput(taskTypeField, taskType) : '');
  const list = opsTasksOfArea(area);
  const cur = list.find(t=>t.task === taskType);
  const opts = list.slice();
  if(taskType && !cur) opts.unshift({id: '', task: taskType, tat: null, legacy: true});
  return areaSel + `<div class="field"><label>Task Type <span class="req">*</span></label>
      <select id="f_taskType" onchange="opsDstPick()"><option value="">Select…</option>${opts.map(t=>`<option value="${esc(t.task)}" data-ops="${esc(t.id || '')}" ${t.task === taskType ? 'selected' : ''}>${esc(t.task)}${t.legacy ? '' : ' — ' + esc(opsTatLabel(t.tat))}</option>`).join('')}</select>
      <div class="small-note" id="opsTatNote" style="margin-top:4px">${cur ? esc(opsTatLabel(cur.tat)) + (cur.tat ? ' — the Due Date follows it from the Assigned Date.' : ' — set it in Setup › HR › Operations Incentive.') : ''}</div></div>`;
}
function opsDstArea(area){
  const wrap = document.getElementById('opsDstWrap'); if(!wrap) return;
  const f = typeof moduleFieldsVisible === 'function' ? moduleFieldsVisible('DST').find(x=>x.k === 'taskType') : null;
  wrap.innerHTML = opsDstInnerHtml(area, '', f);
}
function opsDstPick(){
  const sel = document.getElementById('f_taskType'), area = (document.getElementById('f_productArea') || {}).value || '';
  if(!sel) return;
  const t = opsTasksOfArea(area).find(x=>x.task === sel.value);
  const note = document.getElementById('opsTatNote');
  if(note) note.textContent = t ? opsTatLabel(t.tat) + (t.tat ? ' — the Due Date follows it from the Assigned Date.' : '') : '';
  const a = document.getElementById('f_assignedDate'), d = document.getElementById('f_dueDate');
  if(t && t.tat && a && d){
    const due = opsTatDue(a.value || opsLocalDay(new Date().toISOString()), t.tat);
    if(due && (!d.value || d.dataset.opsAuto === d.value)){ d.value = due; d.dataset.opsAuto = due; }
    if(typeof dstDateCheck === 'function') dstDateCheck();
  }
}
/* What the form adds to the task on Save. */
function opsDstRead(data, prior){
  prior = prior || {};
  const el = document.getElementById('f_productArea');
  if(!el) return data;                       // a form without the field changes nothing
  const area = el.value || '';
  data.productArea = area;
  const t = area ? opsTasksOfArea(area).find(x=>x.task === data.taskType) : null;
  data.opsTaskId = t ? t.id : '';
  /* An edit that keeps the task and the Assigned Date keeps the TAT it was given: a later change to the
     master (or a holiday added) does not move the goalposts of work already running. */
  if(t && prior.opsTaskId === t.id && prior.assignedDate === data.assignedDate && prior.tatDueDate){
    data.tatDays = prior.tatDays; data.tatDueDate = prior.tatDueDate; return data;
  }
  data.tatDays = t && t.tat ? t.tat : '';
  data.tatDueDate = t && t.tat ? opsTatDue(data.assignedDate, t.tat) : '';
  return data;
}
/* A new Assigned Date moves a Due Date that the TAT filled (one typed by hand stays). */
if(typeof document !== 'undefined') document.addEventListener('change', e=>{
  if(e.target && e.target.id === 'f_assignedDate' && document.getElementById('opsTatNote')) opsDstPick();
});
function opsTatBadge(t){
  const r = opsTatResult(t);
  if(!r) return '';
  const tone = r === 'Within TAT' ? 'ok' : r === 'Delayed' || r === 'Overdue' ? 'danger' : 'info';
  return `<span class="badge ${tone}">${esc(r)}</span>`;
}

/* ---- the incentive: one person, one month -------------------------------- */
function opsTierOf(designation){
  const cfg = opsCfg(), k = s => String(s || '').trim().toLowerCase();
  const d = k(designation);
  if((cfg.managerDesignations || []).map(k).indexOf(d) >= 0) return 'manager';
  if((cfg.seniorDesignations || []).map(k).indexOf(d) >= 0) return 'senior';
  return 'executive';
}
function opsSheetTier(sheet){ return sheet.tier || opsTierOf(sheet.designation); }
function opsMonthlySalary(sheet){
  if(sheet.monthlySalary !== undefined && sheet.monthlySalary !== '' && sheet.monthlySalary !== null) return Number(sheet.monthlySalary) || 0;
  return (Number(sheet.annualCtc) || 0) / 12;
}
/* The person's Completed DSTs in the month that carry an operations task, counted by task and TAT result. */
function opsDstCounts(userId, month){
  const groups = {};
  (DB.tasks || []).forEach(t=>{
    if(!t || t.deletedAt || !t.opsTaskId || t.assignTo !== userId || t.overallStatus !== 'Completed') return;
    if(opsLocalDay(t.completedAt || t.updatedAt).slice(0, 7) !== month) return;
    const tat = opsTatResult(t) === 'Delayed' ? 'Delayed' : 'Within TAT';
    const key = t.opsTaskId + '|' + tat;
    (groups[key] = groups[key] || {taskId: t.opsTaskId, tat, dst: []}).dst.push(t.id);
  });
  return Object.values(groups);
}
/* Fill the rows from the DSTs: a row read before and not changed by hand is replaced; a changed or hand-made row stays. */
function opsFillFromDst(sheet){
  const said = {};   // a remark written on a row read from the DSTs stays with that task and TAT when it is read again
  (sheet.opsRows || []).forEach(r=>{ if(r && r.auto && !r.edited && r.remarks) said[r.taskId + '|' + r.tat] = r.remarks; });
  const keep = (sheet.opsRows || []).filter(r=>!r.auto || r.edited);
  const claimed = new Set();
  keep.forEach(r=>(r.dst || []).forEach(id=>claimed.add(id)));
  const fresh = opsDstCounts(sheet.userId, sheet.month).map(g=>{
    const ids = g.dst.filter(id=>!claimed.has(id));
    return ids.length ? {taskId: g.taskId, role: 'Independent', tat: g.tat, quality: 'Right first time', qty: ids.length,
      remarks: said[g.taskId + '|' + g.tat] || '', dst: ids, auto: true} : null;
  }).filter(Boolean);
  sheet.opsRows = keep.concat(fresh);
  return fresh.length;
}
function opsRowKey(r){ return [r.taskId, r.role, r.tat, r.quality].join('|'); }
function opsCalculate(sheet, cfgIn){
  const cfg = cfgIn || opsCfg();
  const tier = opsSheetTier(sheet);
  const seen = {};
  const rows = (sheet.opsRows || []).map((r, i)=>{
    const t = opsTask(r.taskId);
    const ppu = t ? opsNum((t.points || {})[tier]) : null;
    const rw = cfg.role[r.role], tw = cfg.tat[r.tat], qw = cfg.quality[r.quality];
    const qty = Number(r.qty) || 0;
    let why = '';
    if(!r.taskId || !r.role || !r.tat || !r.quality) why = 'Complete the row';
    else if(!t) why = 'Not found';
    else if(seen[opsRowKey(r)] !== undefined) why = 'Duplicate of row ' + (seen[opsRowKey(r)] + 1);
    else if(ppu === null) why = 'Points pending';
    if(r.taskId && r.role && r.tat && r.quality && seen[opsRowKey(r)] === undefined) seen[opsRowKey(r)] = i;
    const composite = (rw == null || tw == null || qw == null) ? null : rw * tw * qw;
    const ep = !why && composite !== null ? qty * ppu * composite : 0;
    return {i, task: t, ppu, rw, tw, qw, composite, qty, ep, why, role: r.role, tat: r.tat, quality: r.quality};
  });
  const totalEp = rows.reduce((s, r)=>s + r.ep, 0);
  const target = opsMonthlySalary(sheet);
  const achievement = target > 0 ? totalEp / target : 0;
  const qualified = target > 0 && achievement >= 1;
  const excess = Math.max(0, totalEp - target);
  const band = (cfg.multiplier || []).slice().sort((a, b)=>a.from - b.from).filter(b=>achievement >= Number(b.from)).pop() || {factor: 0};
  const multiplier = qualified ? Number(band.factor) || 0 : 0;
  const rate = opsNum(cfg.rate);
  const total = rate === null ? null : (qualified ? excess * rate * multiplier : 0);
  return {model: 'operations', tier, rows, totalEp, target, achievement, qualified, excess, multiplier, rate, total,
    ratePending: rate === null, problems: rows.filter(r=>r.why),
    disbursal: (cfg.disbursal || []).map(d=>({label: d.label, share: Number(d.share) || 0, note: d.note || '', amount: total === null ? null : total * (Number(d.share) || 0)}))};
}
/* A month not yet opened, worked out from the DSTs as they stand (nothing saved). */
function opsPreviewSheet(userId, month){
  const s = incBlankSheet(userId, month);
  s.opsRows = [];
  opsFillFromDst(s);
  return s;
}

/* ---- the screen ------------------------------------------------------------ */
function opsFmtX(x){ return (Math.round(x * 100) / 100).toFixed(2) + 'X'; }
function opsPts(n){ return Math.round(n).toLocaleString('en-IN'); }
function opsSheetHtml(sheet, who, month, live){
  const shown = live || sheet || opsPreviewSheet(who, month);
  const r = sheet && sheet.status === 'Finalised' && sheet.snapshot && sheet.snapshot.model === 'operations' ? sheet.snapshot : opsCalculate(shown);
  const may = sheet ? !incGuardEdit(sheet) : false;
  const id = sheet ? sheet.id : '';
  const sel = (key, i, list, v) => `<select ${may ? '' : 'disabled'} onchange="opsSetRow('${id}',${i},'${key}',this.value)">${list.map(o=>`<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const taskSel = (i, row) => {
    const t = opsTask(row.taskId);
    const area = row._area || (t && t.area) || '';
    return `<select ${may ? '' : 'disabled'} onchange="opsSetRow('${id}',${i},'_area',this.value)"><option value="">Area…</option>${opsAreas().map(a=>`<option ${a === area ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
      <select ${may ? '' : 'disabled'} onchange="opsSetRow('${id}',${i},'taskId',this.value)"><option value="">Task…</option>${(area ? opsAllTasks().filter(x=>x.area === area && (x.active || x.id === row.taskId)) : []).map(x=>`<option value="${esc(x.id)}" ${x.id === row.taskId ? 'selected' : ''}>${esc(x.task)}</option>`).join('')}</select>`;
  };
  const rowsHtml = (shown.opsRows || []).map((row, i)=>{
    const c = r.rows[i] || {};
    const t = c.task || opsTask(row.taskId);
    return `<tr data-ops-row="${i}">
      <td style="min-width:240px">${row.auto && !row.edited ? `<div><b>${esc(t ? t.task : row.taskId)}</b></div><div class="small-note" style="margin:0">${esc(t ? t.area : '')}</div>` : taskSel(i, row)}
        ${(row.dst || []).length ? `<div class="small-note" style="margin:2px 0 0" title="${esc(row.dst.join(', '))}">from ${row.dst.length} DST${row.dst.length === 1 ? '' : 's'}</div>` : ''}</td>
      <td>${esc(t ? t.unit || '' : '')}</td>
      <td>${sel('role', i, OPS_ROLES, row.role)}</td>
      <td>${sel('tat', i, OPS_TATS, row.tat)}</td>
      <td>${sel('quality', i, OPS_QUALITIES, row.quality)}</td>
      <td><input type="number" min="0" style="width:70px" value="${esc(row.qty == null ? '' : row.qty)}" ${may ? '' : 'disabled'} onchange="opsSetRow('${id}',${i},'qty',this.value)"></td>
      <td class="se-r">${c.ppu == null ? '—' : opsPts(c.ppu)}</td>
      <td class="se-r">${c.composite == null ? '—' : (Math.round(c.composite * 10000) / 10000)}</td>
      <td class="se-r"><b>${c.why ? `<span class="small-note" style="color:var(--warn)">${esc(c.why)}</span>` : opsPts(c.ep)}</b></td>
      <td><input type="text" value="${esc(row.remarks || '')}" ${may ? '' : 'disabled'} placeholder="Proof / comment" onchange="opsSetRow('${id}',${i},'remarks',this.value)"></td>
      <td>${may ? `<button class="btn ghost sm" style="color:var(--danger)" title="Remove this row" onclick="opsDropRow('${id}',${i})">✕</button>` : ''}</td>
    </tr>`;
  }).join('');
  const card = (lbl, val, cls) => `<div class="inc-kv"><span>${lbl}</span>${cls ? val : `<b>${val}</b>`}</div>`;
  return `
    <div class="inc-result-band">RESULT · OPERATIONS</div>
    <div class="inc-grid" id="opsResult">
      <div class="inc-stream ${r.qualified ? 'paid' : ''}">
        <div class="inc-stream-head"><span class="inc-stream-no">Points</span><span class="inc-stream-name">Earned Points</span></div>
        ${card('Total EP', opsPts(r.totalEp))}
        ${card('Target EP (monthly fixed salary)', opsPts(r.target))}
        ${card('Achievement', opsFmtX(r.achievement))}
        ${card('Result', r.qualified ? '<span class="inc-pill ok">Qualified</span>' : '<span class="inc-pill no">Not Qualified</span>', true)}
      </div>
      <div class="inc-stream ${r.qualified ? 'paid' : ''}">
        <div class="inc-stream-head"><span class="inc-stream-no">Pay</span><span class="inc-stream-name">Incentive</span></div>
        ${card('Excess Points', opsPts(r.excess))}
        ${card('Multiplier', r.qualified ? '× ' + r.multiplier : '—')}
        ${card('Conversion rate', r.ratePending ? '<span class="inc-pill warn">Rate pending</span>' : '₹' + r.rate + ' / point', r.ratePending)}
        ${card('Designation points', esc((OPS_TIERS.find(x=>x[0] === r.tier) || [])[1] || r.tier))}
      </div>
      <div class="inc-congrats">
        <div class="inc-congrats-msg">${r.total > 0 ? 'Congratulations!' : 'Keep going!'}<br>Your incentive for<br>${esc(incMonthLabel(month))}</div>
        <div class="inc-total" id="opsTotal">${r.total === null ? 'Rate pending' : money(r.total)}</div>
      </div>
    </div>
    ${opsAspectsHtml(r)}
    ${r.total !== null && r.total > 0 ? `<div class="inc-calc-title">When it is paid</div><div class="inc-grid">${r.disbursal.map(d=>`<div class="inc-stream"><div class="inc-kv"><span>${esc(d.label)} · ${Math.round(d.share * 100)}%</span><b>${money(d.amount)}</b></div>
      <div class="inc-note">${esc(d.note)}${typeof incPayMonth === 'function' && incPayMonth(month, d.label) ? ' — ' + esc(incMonthLabel(incPayMonth(month, d.label))) : ''}</div></div>`).join('')}</div>` : ''}
    <div class="inc-calc-title">Matrix &amp; calculation</div>
    ${sheet ? `<div class="card"><div class="field-grid">
      <div class="field"><label>Monthly Fixed Salary (the target)</label><input type="number" id="opsSalary" value="${esc(Math.round(opsMonthlySalary(sheet)))}" ${may ? '' : 'disabled'} onchange="opsSetHeader('${id}','monthlySalary',this.value)"></div>
      <div class="field"><label>Designation</label><input type="text" value="${esc(sheet.designation || '')}" ${may ? '' : 'disabled'} onchange="opsSetHeader('${id}','designation',this.value)"></div>
      <div class="field"><label>Points read for</label><select ${may ? '' : 'disabled'} onchange="opsSetHeader('${id}','tier',this.value)">
        <option value="" ${!sheet.tier ? 'selected' : ''}>By designation (${esc((OPS_TIERS.find(x=>x[0] === opsTierOf(sheet.designation)) || [])[1])})</option>
        ${OPS_TIERS.map(([k, l])=>`<option value="${k}" ${sheet.tier === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>${sheet.status === 'Finalised' ? `<div class="small-note">Finalised ${fmtDate(sheet.finalisedAt)} by ${esc(teamName(sheet.finalisedBy))} at ${money(sheet.finalTotal || 0)}. A later change to a point, rate or band does not restate it.</div>` : ''}</div>`
      : `<div class="small-note">Worked out from the DSTs as they stand. ${incMayAdminister() ? 'Open the month to review the rows, set Work Role and Quality, and finalise it.' : 'HR opens the month to review and finalise it.'}</div>`}
    <div class="card" style="margin-top:14px">
      <div class="between" style="gap:10px;flex-wrap:wrap">
        <div><div class="section-title" style="margin:0">Task list</div>
          <div class="small-note" style="margin:4px 0 0">Earned points = Quantity × Points per unit × Work Role × TAT × Quality. Every row counts — approval is automatic.
            Rows marked "from N DSTs" are this person’s Completed DSTs of the month, with Within TAT / Delayed taken from each DST.</div></div>
        ${may ? `<div class="row" style="gap:8px"><button class="btn" onclick="opsFill('${id}')">↻ Fill from DST</button><button class="btn" onclick="opsAddRow('${id}')">+ Add row</button></div>` : ''}
      </div>
      <div class="table-wrap" style="margin-top:8px"><table class="ops-rows"><thead><tr>
        <th>Task</th><th>Unit</th><th>Work Role</th><th>TAT</th><th>Quality</th><th>Quantity</th><th class="se-r">Points / unit</th><th class="se-r">Composite</th><th class="se-r">Earned Points</th><th>Reference / Remarks</th><th></th>
      </tr></thead><tbody>${rowsHtml || `<tr><td colspan="11" class="empty">No operations work this month. Completed DSTs with a Product / Area task appear here${may ? '; or add a row' : ''}.</td></tr>`}</tbody>
      <tfoot><tr><td colspan="8" class="se-r"><b>Total</b></td><td class="se-r"><b>${opsPts(r.totalEp)}</b></td><td colspan="2"></td></tr></tfoot></table></div>
    </div>`;
}
function opsSheet(id){ return (DB.hrIncentives || []).find(s=>s.id === id) || null; }
async function opsSetRow(sheetId, i, key, value){
  const sheet = opsSheet(sheetId);
  const no = incGuardEdit(sheet); if(no){ alert(no); render(); return; }
  const row = (sheet.opsRows || [])[i]; if(!row) return;
  if(key === '_area'){ row._area = value; row.taskId = ''; }
  else row[key] = key === 'qty' ? (value === '' ? '' : Math.max(0, Number(value) || 0)) : value;
  if(row.auto && key !== 'remarks') row.edited = true;
  sheet.updatedAt = new Date().toISOString();
  await save('hrIncentives');
  render();
}
async function opsAddRow(sheetId){
  const sheet = opsSheet(sheetId);
  const no = incGuardEdit(sheet); if(no){ alert(no); return; }
  sheet.opsRows = sheet.opsRows || [];
  sheet.opsRows.push({taskId: '', role: 'Independent', tat: 'Within TAT', quality: 'Right first time', qty: '', remarks: ''});
  sheet.updatedAt = new Date().toISOString();
  await save('hrIncentives'); render();
}
async function opsDropRow(sheetId, i){
  const sheet = opsSheet(sheetId);
  const no = incGuardEdit(sheet); if(no){ alert(no); return; }
  (sheet.opsRows || []).splice(i, 1);
  sheet.updatedAt = new Date().toISOString();
  await save('hrIncentives'); render();
}
async function opsSetHeader(sheetId, key, value){
  const sheet = opsSheet(sheetId);
  const no = incGuardEdit(sheet); if(no){ alert(no); render(); return; }
  sheet[key] = key === 'monthlySalary' ? (Number(value) || 0) : value;
  sheet.updatedAt = new Date().toISOString();
  await save('hrIncentives'); render();
}
async function opsFill(sheetId){
  const sheet = opsSheet(sheetId);
  const no = incGuardEdit(sheet); if(no){ alert(no); return; }
  const n = opsFillFromDst(sheet);
  sheet.updatedAt = new Date().toISOString();
  await save('hrIncentives');
  await logAudit('HR', sheet.id, 'Operations sheet filled from DST', [{field: 'Rows read', oldValue: '', newValue: String(n)}]);
  render();
}

/* ---- Setup › HR › Operations Incentive -------------------------------------- */
function opsSetupHtml(){
  const cfg = opsCfg(), may = opsMaySetUp();
  const dis = may ? '' : 'disabled';
  const num = (v, on, w) => `<input type="number" step="any" value="${esc(v == null ? '' : v)}" ${dis} style="width:${w || 90}px;text-align:right" onchange="${on}">`;
  const weights = (key, title, list) => `<div><b style="font-size:12.5px">${title}</b><table style="margin-top:4px"><tbody>${list.map(l=>`<tr><td>${esc(l)}</td><td class="se-r">${num(cfg[key][l], `opsWeightSet('${key}','${jsq(l)}',this.value)`, 80)}</td></tr>`).join('')}</tbody></table></div>`;
  const tasks = opsAllTasks();
  return `
    <div class="section-title" style="margin-top:0">Operations Incentive</div>
    <p style="color:var(--muted);font-size:13px;margin-top:0">The operations team’s incentive, from the firm’s workbook
      (Operations_Incentive_as_on_22-12-2026 and its guide), and the operations task list with each task’s TAT. The sales
      grid is separate and is not changed by anything here. Who is on this method is set per department in
      <a href="javascript:void(0)" class="cell-link" onclick="navigate('settings','incentivegrid')">Incentive Grid › Who is paid which way</a> (choose “Operations”).</p>
    ${may ? '' : '<div class="small-note">You need Administer HR to change any of this.</div>'}
    <div class="card"><div class="section-title" style="margin-top:0">1 · Conversion rate</div>
      <div class="field"><label>₹ per excess point</label>${num(cfg.rate, `opsCfgSet('rate', this.value === '' ? null : Number(this.value))`, 140)}
        <div class="small-note" style="margin-top:4px">${cfg.rate == null || cfg.rate === '' ? '<b>Rate pending</b> — enter it once management approves it. Until then the incentive reads “Rate pending” and a month cannot be finalised.' : 'Final incentive = Excess Points × this rate × Multiplier.'}</div></div></div>
    <div class="card" style="margin-top:14px"><div class="section-title" style="margin-top:0">2 · Achievement multiplier</div>
      <table><thead><tr><th>From (X)</th><th>Multiplier</th></tr></thead><tbody>${(cfg.multiplier || []).map((b, i)=>`<tr><td>${num(b.from, `opsBandSet(${i},'from',this.value)`)}</td><td>${num(b.factor, `opsBandSet(${i},'factor',this.value)`)}</td></tr>`).join('')}</tbody></table>
      <div class="small-note">Achievement = Total EP ÷ Target EP. Below 1.00X there is no incentive; at exactly 1.00X it is ₹0 (no excess).</div></div>
    <div class="card" style="margin-top:14px"><div class="section-title" style="margin-top:0">3 · Weightages</div>
      <div class="row" style="gap:28px;align-items:flex-start;flex-wrap:wrap">${weights('role', 'Work Role (RW)', OPS_ROLES)}${weights('tat', 'TAT (TW)', OPS_TATS)}${weights('quality', 'Quality (QW)', OPS_QUALITIES)}</div></div>
    <div class="card" style="margin-top:14px"><div class="section-title" style="margin-top:0">4 · Designations and payout</div>
      <div class="field-grid">
        <div class="field"><label>Designations that read the Senior points</label><input type="text" value="${esc((cfg.seniorDesignations || []).join(', '))}" ${dis} onchange="opsCfgSet('seniorDesignations', this.value.split(',').map(x=>x.trim()).filter(Boolean))"></div>
        <div class="field"><label>Designations that read the Manager points</label><input type="text" value="${esc((cfg.managerDesignations || []).join(', '))}" ${dis} onchange="opsCfgSet('managerDesignations', this.value.split(',').map(x=>x.trim()).filter(Boolean))"></div>
      </div>
      <div class="small-note">Anybody else reads the Executive points. A month’s sheet can also be set to one of the three by hand.</div>
      <table style="margin-top:8px"><thead><tr><th>Paid</th><th>Share</th><th>When</th></tr></thead><tbody>${(cfg.disbursal || []).map((d, i)=>`<tr><td>${esc(d.label)}</td><td>${num(d.share, `opsDisbursalSet(${i},this.value)`)}</td><td class="small-note">${esc(d.note)}</td></tr>`).join('')}</tbody></table>
      <div class="small-note">The 50 / 25 / 25 split comes from the sales file; the guide asks the firm to confirm it for operations.</div></div>
    <div class="card" style="margin-top:14px"><div class="section-title" style="margin-top:0">5 · Operations tasks, TAT and points</div>
      <div class="small-note" style="margin-top:0">TAT = working days for the team to finish its part after receiving complete documents (1 = same working day); time taken by the AMC, RTA, broker, bank or lender is not included. These tasks are what DST offers under Product / Area. Blank points = Points pending: the task earns nothing on that designation until filled.</div>
      <div class="table-wrap" style="max-height:560px;overflow:auto"><table id="opsTaskTable"><thead><tr><th>Product / Area</th><th>Task</th><th>Unit</th><th class="se-r">TAT (days)</th><th class="se-r">Executive</th><th class="se-r">Senior</th><th class="se-r">Manager</th><th>In use</th></tr></thead><tbody>
      ${tasks.map(t=>`<tr data-ops-task="${esc(t.id)}" style="${t.active ? '' : 'opacity:.55'}"><td>${esc(t.area)}${t.group ? `<div class="small-note" style="margin:0">${esc(t.group)}</div>` : ''}</td><td>${esc(t.task)}</td>
        <td><input type="text" value="${esc(t.unit || '')}" ${dis} style="width:110px" onchange="opsTaskSet('${t.id}','unit',this.value)"></td>
        <td class="se-r">${num(t.tat, `opsTaskSet('${t.id}','tat',this.value)`, 70)}</td>
        ${OPS_TIERS.map(([k])=>`<td class="se-r">${num((t.points || {})[k], `opsTaskSet('${t.id}','points.${k}',this.value)`, 80)}</td>`).join('')}
        <td><input type="checkbox" ${t.active ? 'checked' : ''} ${dis} onchange="opsTaskSet('${t.id}','active',this.checked)"></td></tr>`).join('')}
      </tbody></table></div>
      ${may ? `<div class="section-title" style="font-size:12.5px;margin-top:14px">Add a task</div>
      <div class="field-grid">
        <div class="field"><label>Product / Area</label><input type="text" id="opsNewArea" list="opsAreaList" placeholder="e.g. Mutual Fund"><datalist id="opsAreaList">${opsAreas().map(a=>`<option value="${esc(a)}">`).join('')}</datalist></div>
        <div class="field"><label>Task</label><input type="text" id="opsNewTask"></div>
        <div class="field"><label>Unit</label><input type="text" id="opsNewUnit" placeholder="Request"></div>
        <div class="field"><label>TAT (working days)</label><input type="number" id="opsNewTat" min="1"></div>
        <div class="field"><label>Points: Executive</label><input type="number" id="opsNewPts"></div>
      </div><button class="btn sm" onclick="opsTaskAdd()">Add task</button>` : ''}
    </div>`;
}
async function opsWeightSet(key, label, value){ const m = Object.assign({}, opsCfg()[key], {[label]: Number(value) || 0}); await opsCfgSet(key, m); }
async function opsBandSet(i, k, value){ const b = opsCfg().multiplier.map(x=>Object.assign({}, x)); if(!b[i]) return; b[i][k] = Number(value) || 0; await opsCfgSet('multiplier', b); }
async function opsDisbursalSet(i, value){ const d = opsCfg().disbursal.map(x=>Object.assign({}, x)); if(!d[i]) return; d[i].share = Number(value) || 0; await opsCfgSet('disbursal', d); }
async function opsTaskSet(id, key, value){
  const edits = JSON.parse(JSON.stringify(opsCfg().taskEdits || {}));
  const e = edits[id] = edits[id] || {};
  if(key.indexOf('points.') === 0){ e.points = Object.assign({}, e.points, {[key.slice(7)]: value === '' ? null : Number(value)}); }
  else if(key === 'tat') e.tat = value === '' ? null : Math.max(1, Math.round(Number(value) || 1));
  else e[key] = value;
  await opsCfgSet('taskEdits', edits);
}
async function opsTaskAdd(){
  const v = id => ((document.getElementById(id) || {}).value || '').trim();
  const area = v('opsNewArea'), task = v('opsNewTask');
  if(!area || !task){ alert('Give the task its Product / Area and its name.'); return; }
  if(opsAllTasks().some(t=>t.area === area && t.task.toLowerCase() === task.toLowerCase())){ alert('That task is already in ' + area + '.'); return; }
  const added = (opsCfg().addedTasks || []).slice();
  added.push({id: uid('OTX'), area, task, unit: v('opsNewUnit'), tat: v('opsNewTat') ? Math.max(1, Math.round(Number(v('opsNewTat')))) : null,
    points: {executive: v('opsNewPts') === '' ? null : Number(v('opsNewPts')), senior: null, manager: null}});
  await opsCfgSet('addedTasks', added);
}


/* (31-12-2026) "check their incentive dashboard, it is not like the sales dashboard; here it does not show all the
   different aspects". The sales month shows a card per stream; the operations month showed only the total. Now, in
   the same cards: one per Product / Area the person worked in (tasks, quantity, within TAT / delayed, earned points),
   then how the work was done — TAT, quality and work role — each with its share of the points. Read from the same
   rows and arithmetic as the total, so the cards always add up to it. */
function opsAspectsHtml(r){
  const rows = (r.rows || []).filter(x=>x.task && x.qty > 0);
  if(!rows.length) return '';
  const areas = [];
  rows.forEach(x=>{
    let a = areas.find(y=>y.area === x.task.area);
    if(!a){ a = {area: x.task.area || 'Other', tasks: new Set(), qty: 0, within: 0, delayed: 0, ep: 0}; areas.push(a); }
    a.tasks.add(x.task.id); a.qty += x.qty; a.ep += x.ep;
    if(x.tat === 'Delayed') a.delayed += x.qty; else a.within += x.qty;
  });
  areas.sort((a, b)=>b.ep - a.ep || b.qty - a.qty);
  const tot = rows.reduce((s, x)=>s + x.qty, 0);
  const by = (fn) => { const m = {}; rows.forEach(x=>{ const k = fn(x); m[k] = m[k] || {qty: 0, ep: 0}; m[k].qty += x.qty; m[k].ep += x.ep; }); return m; };
  const pct = n => tot ? Math.round(n / tot * 100) + '%' : '—';
  const kv = (l, v) => `<div class="inc-kv"><span>${esc(l)}</span><b>${v}</b></div>`;
  const aspect = (no, name, m, order) => `<div class="inc-stream">
    <div class="inc-stream-head"><span class="inc-stream-no">${esc(no)}</span><span class="inc-stream-name">${esc(name)}</span></div>
    ${order.filter(k=>m[k]).map(k=>kv(k, m[k].qty + ' · ' + pct(m[k].qty))).join('') || kv('—', '0')}
    <div class="inc-note">quantity · share of the work</div>
    <div class="inc-kv inc-pay"><span>Earned Points</span><b>${opsPts(order.reduce((s, k)=>s + (m[k] ? m[k].ep : 0), 0))}</b></div></div>`;
  return `<div class="inc-calc-title">By Product / Area</div>
    <div class="inc-grid" id="opsAreas">${areas.map((a, i)=>`<div class="inc-stream ${a.ep > 0 ? 'paid' : ''}">
      <div class="inc-stream-head"><span class="inc-stream-no">Area ${i + 1}</span><span class="inc-stream-name">${esc(a.area)}</span></div>
      ${kv('Tasks', a.tasks.size)}${kv('Quantity', a.qty)}
      ${kv('Within TAT', a.within)}${kv('Delayed', a.delayed)}
      <div class="inc-note">Quantity × points per unit × work role × TAT × quality</div>
      <div class="inc-kv inc-pay"><span>Earned Points</span><b>${opsPts(a.ep)}</b></div></div>`).join('')}</div>
    <div class="inc-calc-title">How the work was done</div>
    <div class="inc-grid" id="opsHow">
      ${aspect('TAT', 'Turnaround', by(x=>x.tat), OPS_TATS)}
      ${aspect('Quality', 'Quality', by(x=>x.quality), OPS_QUALITIES)}
      ${aspect('Role', 'Work Role', by(x=>x.role), OPS_ROLES)}
    </div>`;
}
