/* =====================================================================
   HR POLICY (26-12-2026): first-login onboarding, probation and the leave it unlocks, past-dated Casual
   Leave, the regularisation date rule and the late-arrival policy. Asked:
   1. A new employee who signs in for the first time and sets their password gets an onboarding form —
      every My Profile field, then their Date of Joining. From the joining date BOSS decides whether they
      are on probation: during probation the leave balance is 0; once it ends leave is switched on, pro-rata
      for the months left in the year at 12 a year — on the leave dashboard with nobody doing anything.
   2. Sick Leave unchanged. Casual Leave for a date already gone does not go to the manager: it is recorded
      as Unpaid Leave or as Absent, by HR policy.
   3. Regularisation only for yesterday or earlier — never today or a future date, and no request raised.
   4. HR Setup › late arrival: the most minutes one arrival may be late, the late arrivals allowed a month
      (3) and the late time allowed a month (2 hours). Past the limit an email goes to the employee, their
      reporting manager and HR/Management (server.js lateArrivalAlerts), with name, count, total time and
      the rule broken.
   5. All of it from HR Setup (no code change to alter a rule), worked out live, and written to the audit log.

   The settings live under hrConfig.policy, which hrCfg() carries through every other HR Setup save.
   ===================================================================== */
const HR_POLICY_DEFAULTS = {
  probationMonths: 6,          // months from the Date of Joining
  pastCasualAs: 'Unpaid',      // 'Unpaid' (recorded as Unpaid Leave) or 'Absent' (no leave; the day stays absent)
  lateLatestAt: '',            // latest arrival clock time, e.g. '09:30': a punch in after it is late, counted from it; blank = office start + grace
  lateMaxCount: 3,             // late arrivals allowed a month
  lateMaxTotalMinutes: 120,    // late time allowed a month (2 hours)
  lateNotify: true,            // email the employee, manager and HR once the limit is passed
};
function hrPolicy(){
  const c = (typeof hrCfg === 'function' ? hrCfg().policy : null) || {};
  const num = (v, d) => { if(v === '' || v === null || v === undefined) return d; const n = Number(v); return isFinite(n) && n >= 0 ? n : d; };
  return {
    probationMonths: num(c.probationMonths, HR_POLICY_DEFAULTS.probationMonths),
    pastCasualAs: c.pastCasualAs === 'Absent' ? 'Absent' : 'Unpaid',
    lateLatestAt: /^\d{2}:\d{2}$/.test(String(c.lateLatestAt || '')) ? c.lateLatestAt : '',
    lateMaxCount: num(c.lateMaxCount, HR_POLICY_DEFAULTS.lateMaxCount),
    lateMaxTotalMinutes: num(c.lateMaxTotalMinutes, HR_POLICY_DEFAULTS.lateMaxTotalMinutes),
    lateNotify: c.lateNotify !== false,
  };
}

/* ---------- probation and the paid leave it unlocks ---------- */
function hrDojOf(userId){
  const t = (DB.team || []).find(x=>x && x.id === userId);
  const d = t && String(t.dateOfJoining || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : '';
}
/* {doj, months, end, done}: end is the day probation is over and leave starts. null without a joining date. */
/* (28-12-2026) The probation period is the person's own, entered at onboarding (or set by HR on the profile);
   only someone who has none on file falls back to HR Setup's default. */
function hrProbMonthsOf(userId){
  const t = (DB.team || []).find(x=>x && x.id === userId);
  const v = t ? t.probationMonths : undefined;
  if(v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return isFinite(n) && n >= 0 ? Math.floor(n) : null;
}
function hrProbationOf(userId){
  const doj = hrDojOf(userId);
  if(!doj) return null;
  const own = hrProbMonthsOf(userId);
  const months = own !== null ? own : hrPolicy().probationMonths;
  const end = months > 0 ? addInterval(doj, months, 'Months') : doj;
  return {doj, months, end, done: hrToday() >= end};
}
/* The paid leave a person is entitled to in a calendar year.
   - No joining date on file: the full entitlement, as before (nobody already working loses leave).
   - Probation over before the year began: the full entitlement.
   - Probation not over yet (or over only in a later year): 0.
   - Probation over during the year: the entitlement for the whole months left in it after probation ends
     (the month it ends counts when it ends on the 1st) — 12 a year is 1 a month — rounded down to a half day. */
function hrPaidEntitlement(userId, year){
  const full = hrAlCfg().paidPerYear;
  const y = String(year || hrToday().slice(0, 4));
  const p = hrProbationOf(userId);
  if(!p) return {days: full, from: y + '-01-01', why: ''};
  if(p.end <= y + '-01-01') return {days: full, from: y + '-01-01', why: ''};
  if(p.end.slice(0, 4) > y || !p.done)
    return {days: 0, from: p.end, probation: true,
      why: 'On probation until ' + fmtDate(p.end) + ' (joined ' + fmtDate(p.doj) + ', ' + p.months + ' months) — leave balance is 0 until then.'};
  const m = Number(p.end.slice(5, 7)), d = Number(p.end.slice(8, 10));
  const months = 12 - m + (d === 1 ? 1 : 0);
  const days = Math.floor(full * months / 12 * 2) / 2;
  return {days, from: p.end, prorated: true,
    why: 'Probation completed on ' + fmtDate(p.end) + ': ' + months + ' month' + (months === 1 ? '' : 's') + ' left in ' + y + ' × '
      + hrAhNum(full) + ' a year ÷ 12 = ' + hrAhNum(days) + ' day' + (days === 1 ? '' : 's') + '.'};
}
function hrProbationNoteHtml(userId){
  const e = hrPaidEntitlement(userId);
  if(!e.why) return '';
  return `<div class="small-note hr-probation-note" style="margin:6px 0 0;color:var(--${e.probation ? 'warn' : 'info'})">${e.probation ? '⏳' : '✓'} ${esc(e.why)}</div>`;
}

/* ---------- first sign-in: the onboarding form ---------- */
/* Asked for when the account was made by an administrator (onboardingPending on the new team record) or the
   person has just set the password they were issued (/set-password sends them to /?onboard=1). Someone whose
   profile is already complete with a joining date on file is not asked again. */
function hrOnbIncomplete(u){ return !!u && (!hrDojOf(u.id) || (typeof profileMissing === 'function' && profileMissing(u).length > 0)); }
function hrOnbNeeded(){ const u = me(); return !!(u && u.onboardingPending && !u.onboardingDoneAt); }
async function hrOnbCheck(){
  const u = me();
  if(!u) return;
  const q = new URLSearchParams(location.search);
  if(q.get('onboard') === '1'){
    q.delete('onboard');
    history.replaceState(null, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash);
    if(!u.onboardingDoneAt && !u.onboardingPending && hrOnbIncomplete(u)){ u.onboardingPending = true; await save('team'); }
  }
  await hrProbationLog(u);
  /* No "Later" (28-12-2026): onboarding is finished before BOSS is used. If another window is open at sign-in,
     it waits for that one to close. */
  if(hrOnbNeeded() && !window._onbLater){
    const tryOpen = () => { if(window._onbLater || !hrOnbNeeded()) return;
      if(document.querySelector('#overlay.show')) return setTimeout(tryOpen, 1000);
      hrOpenOnboarding(1); };
    setTimeout(tryOpen, 300);
  }
}
/* Probation completion goes on the record once, the first time the person's own BOSS sees it. */
async function hrProbationLog(u){
  const p = u && hrProbationOf(u.id);
  if(!p || !p.done || u.probationCompletedOn === p.end) return;
  if(!p.months) return;
  const e = hrPaidEntitlement(u.id, p.end.slice(0, 4));
  u.probationCompletedOn = p.end;
  await save('team');
  await logAudit('HR', u.id, 'Probation Completed — Leave Activated', [
    {field:'Person', oldValue:'', newValue: u.name || u.id},
    {field:'Date of Joining', oldValue:'', newValue: p.doj},
    {field:'Probation ended', oldValue:'', newValue: p.end},
    {field:'Paid leave for ' + p.end.slice(0, 4), oldValue:'0', newValue: hrAhNum(e.days) + (e.why ? ' — ' + e.why : '')}]);
}
function hrOpenOnboarding(step){
  const u = me(); if(!u) return;
  if(step === 2) return hrOpenOnboardingDoj();
  const groups = profileMyGroups(u);
  openModal('Welcome to BOSS — Employee Onboarding (1 of 2)', `
    ${u.reonboardRound ? (()=>{ const miss = typeof profileMissing === 'function' ? profileMissing(u) : [];
      return `<div class="small-note hr-reonb-note" style="margin:0 0 10px">Please check and complete your details — the same ones as <b>My Profile</b>.
        What BOSS already holds is <b>filled in</b>; ${miss.length ? '<b>' + miss.length + '</b> still to fill: ' + esc(miss.slice(0, 6).map(m=>m.label).join(', ')) + (miss.length > 6 ? ' and ' + (miss.length - 6) + ' more' : '') + '.' : 'nothing is missing — check it and go on.'}
        Next you will be asked for your Date of Joining and probation.</div>`; })()
      : `<div class="small-note" style="margin:0 0 10px">Fill in your details — the same ones as <b>My Profile</b>. Next you will be asked for your Date of Joining.</div>`}
    <div id="hrOnbForm">${groups.map(([g, fields])=>`
      <div class="section-title" style="margin:12px 0 6px">${(typeof PROFILE_GROUP_ICON !== 'undefined' && PROFILE_GROUP_ICON[g]) || '📇'} ${esc(g)}</div>
      <div class="field-grid">${fields.map(f=>fieldInput(f, u[f.k])).join('')}</div>`).join('')}</div>`,
    `<button class="btn primary" id="hrOnbNext" onclick="hrOnbSaveProfile()">Save &amp; Next</button>`, {noClose: true});
  hrOnbLockHeld(u, groups);
}
/* (31-12-2026) Asked: "ensure the data is not change their profile which are already present". On the onboarding
   form what the profile already holds is shown filled and locked, and hrOnbSaveProfile never writes it: only the
   empty fields can be filled. A correction to something on file is made in My Profile, as before. */
function hrOnbHeld(v){
  if(v === undefined || v === null || v === false) return false;
  if(Array.isArray(v)) return v.length > 0;
  if(typeof v === 'object') return Object.keys(v).length > 0;
  return String(v).trim() !== '';
}
function hrOnbLockHeld(u, groups){
  let n = 0;
  groups.forEach(([, fields])=>fields.forEach(f=>{
    if(!hrOnbHeld(u[f.k])) return;
    const el = document.getElementById('f_' + f.k);
    if(!el) return;
    if(el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'radio' || el.type === 'file') el.disabled = true; else el.readOnly = true;
    el.classList.add('hr-onb-held'); el.style.background = 'var(--bg)'; el.title = 'Already on your profile — change it in My Profile if it is wrong.';
    n++;
  }));
  const form = document.getElementById('hrOnbForm');
  if(n && form) form.insertAdjacentHTML('beforebegin', `<div class="small-note hr-onb-held-note" style="margin:0 0 8px">🔒 ${n} detail${n === 1 ? '' : 's'} already on your profile ${n === 1 ? 'is' : 'are'} shown locked and will not be changed. To correct one, use My Profile.</div>`);
}
async function hrOnbSaveProfile(){
  const u = me(); if(!u) return;
  const fields = profileMyGroups(u).reduce((a, p)=>a.concat(p[1]), []);
  const before = Object.assign({}, u);
  const data = readFields(fields);
  fields.forEach(f=>{ if(hrOnbHeld(before[f.k])) data[f.k] = before[f.k]; });   /* what is on file stays as it is */
  if(!validateRequired(fields, data)) return;
  const certBad = typeof memberCertDateProblem === 'function' ? memberCertDateProblem(Object.assign({}, u, data)) : '';
  if(certBad){ alert(certBad); return; }
  fields.forEach(f=>{ if(data[f.k] !== undefined && !hrOnbHeld(before[f.k])) u[f.k] = data[f.k]; });
  await save('team');
  await logAudit('Team', u.id, 'Onboarding — Profile Completed', diffFields(before, u, fields));
  hrOpenOnboardingDoj();
}
function hrOpenOnboardingDoj(){
  const u = me(); if(!u) return;
  const set = hrDojOf(u.id), pm = hrProbMonthsOf(u.id);
  const ro = 'readonly style="background:var(--bg)"';
  openModal('Employee Onboarding — Date of Joining (2 of 2)', `
    <div class="field"><label>Date of Joining<span class="req">*</span></label>
      <input type="date" id="f_onbDoj" value="${esc(set)}" max="${esc(addInterval(hrToday(), 90, 'Days'))}" ${set ? ro : ''} oninput="hrOnbDojPreview()"></div>
    <div class="field"><label>Probation period (months)<span class="req">*</span></label>
      <input type="number" id="f_onbProb" min="0" max="24" step="1" placeholder="As in your appointment letter, e.g. 3 or 6 (0 if none)" value="${pm === null ? '' : pm}" ${pm !== null ? ro : ''} oninput="hrOnbDojPreview()"></div>
    ${set || pm !== null ? '<div class="small-note" style="margin:-4px 0 8px">What is already on file cannot be changed here. HR can correct it if it is wrong.</div>' : ''}
    <div class="card" id="hrOnbPreview" style="background:var(--bg);margin:0"></div>`,
    `<button class="btn primary" id="hrOnbFinish" onclick="hrOnbFinish()">Finish onboarding</button>`, {noClose: true});
  hrOnbDojPreview();
}
/* What the joining date means, before it is saved: probation end and this year's leave. */
function hrOnbProbValue(){
  const v = String((document.getElementById('f_onbProb') || {}).value || '').trim();
  if(v === '') return null;
  const n = Number(v);
  return isFinite(n) && n >= 0 && n <= 24 && Math.floor(n) === n ? n : NaN;
}
function hrOnbPreviewText(doj, months){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(doj || '')) return 'Enter your Date of Joining.';
  if(months === null || months === undefined) return 'Enter your probation period in months (0 if you have none).';
  if(isNaN(months)) return 'The probation period is a whole number of months, 0 to 24.';
  const end = months > 0 ? addInterval(doj, months, 'Months') : doj;
  const done = hrToday() >= end;
  const y = hrToday().slice(0, 4);
  let days;
  if(end <= y + '-01-01') days = hrAlCfg().paidPerYear;
  else if(!done) days = 0;
  else { const m = Number(end.slice(5, 7)), d = Number(end.slice(8, 10)); days = Math.floor(hrAlCfg().paidPerYear * (12 - m + (d === 1 ? 1 : 0)) / 12 * 2) / 2; }
  return (months ? 'Probation: ' + months + ' months, ' + (done ? 'completed on ' : 'until ') + fmtDate(end) + '. ' : 'No probation period. ')
    + (done ? 'Paid leave is active: ' + hrAhNum(days) + ' day(s) for ' + y + '.' : 'Your leave balance is 0 until probation is over; it starts by itself on ' + fmtDate(end) + '.');
}
function hrOnbDojPreview(){
  const el = document.getElementById('hrOnbPreview');
  if(el) el.textContent = hrOnbPreviewText((document.getElementById('f_onbDoj') || {}).value || '', hrOnbProbValue());
}
async function hrOnbFinish(){
  const u = me(); if(!u) return;
  const doj = ((document.getElementById('f_onbDoj') || {}).value || '').trim();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(doj)){ alert('Enter your Date of Joining.'); return; }
  if(doj > addInterval(hrToday(), 90, 'Days')){ alert('That joining date is more than 90 days away. Check the year.'); return; }
  const months = hrOnbProbValue();
  if(months === null){ alert('Enter your probation period in months (0 if you have none).'); return; }
  if(isNaN(months)){ alert('The probation period is a whole number of months, 0 to 24.'); return; }
  const had = hrDojOf(u.id), hadProb = hrProbMonthsOf(u.id);
  if(!had) Object.assign(u, {dateOfJoining: doj, dojEnteredBy: u.id, dojEnteredAt: new Date().toISOString()});
  if(hadProb === null) Object.assign(u, {probationMonths: months, probationEnteredBy: u.id, probationEnteredAt: new Date().toISOString()});
  u.onboardingDoneAt = new Date().toISOString();
  u.onboardingPending = false;
  await save('team');
  const p = hrProbationOf(u.id), e = hrPaidEntitlement(u.id);
  await logAudit('HR', u.id, 'Onboarding Completed', [
    {field:'Person', oldValue:'', newValue: u.name || u.id},
    {field:'Date of Joining', oldValue: had || '', newValue: hrDojOf(u.id)},
    {field:'Probation period (months)', oldValue: hadProb === null ? '' : String(hadProb), newValue: String(hrProbMonthsOf(u.id))},
    {field:'Probation', oldValue:'', newValue: p ? (p.months + ' months, ' + (p.done ? 'completed ' : 'until ') + p.end) : '—'},
    {field:'Paid leave this year', oldValue:'', newValue: hrAhNum(e.days) + (e.why ? ' — ' + e.why : '')}]);
  const hr = (DB.team || []).filter(t=>t && t.id !== u.id && isMemberActive(t) && (hrIsAdmin(t) || hrIsStaff(t))).map(t=>t.id);
  if(hr.length) await notifyUsers(hr, {title: (u.name || 'A new employee') + ' completed onboarding',
    body: 'Date of Joining ' + fmtDate(hrDojOf(u.id)) + '. ' + (p ? (p.done ? 'Probation completed ' : 'On probation until ') + fmtDate(p.end) + '.' : ''),
    view: 'team', kind: 'hr-onboarding'});
  closeModal();
  alert('Onboarding complete.\n\n' + hrOnbPreviewText(hrDojOf(u.id), hrProbMonthsOf(u.id)));
  render();
}

/* ---------- Casual Leave for a date already gone ---------- */
/* Not sent to the manager. Recorded, by HR Setup, either as Unpaid Leave (approved by the rule, so the day
   reads as unpaid leave) or as Absent (a closed request that grants nothing, so the day stays absent). */
function hrIsCasual(type){ return /casual/i.test(String(type || '')); }
function hrPastCasual(type, from){ return hrIsCasual(type) && !!from && from < hrToday(); }
function hrPastCasualText(){
  return hrPolicy().pastCasualAs === 'Absent'
    ? 'Casual Leave cannot be taken for a date that has passed. It is not sent for approval: by HR policy the day is marked Absent.'
    : 'Casual Leave cannot be taken for a date that has passed. It is not sent for approval: by HR policy it is recorded as Unpaid Leave.';
}
async function hrRecordPastCasual(u, f){
  const asAbsent = hrPolicy().pastCasualAs === 'Absent';
  if(!confirm(hrPastCasualText() + '\n\n' + fmtDate(f.from) + (f.to !== f.from ? ' to ' + fmtDate(f.to) : '') + '\n\nRecord it this way?')) return;
  const now = new Date().toISOString();
  const row = {id: uid('HRL'), userId: u.id, from: f.from, to: f.to, type: f.type, category: 'Unpaid', unit: f.unit, reason: f.reason,
    status: asAbsent ? 'Rejected' : 'Approved', autoRule: 'pastCasual', autoAs: asAbsent ? 'Absent' : 'Unpaid Leave',
    approverId: '', approverWhy: 'HR policy — past-dated Casual Leave', decidedBy: 'policy', decidedAt: now,
    remarks: asAbsent ? 'Past-dated Casual Leave: marked Absent by HR policy (no approval).' : 'Past-dated Casual Leave: recorded as Unpaid Leave by HR policy (no approval).',
    requestedAt: now, requestedBy: u.id, at: now, duration: f.duration, session: f.session, delegated: f.delegated || 'No', handoverTo: '', delegateEmail: '',
    delegatedTasks: [], employee: hrLeaveEmployee(u)};
  const before = Array.isArray(DB.hrLeave) ? DB.hrLeave : [];
  DB.hrLeave = before.concat([row]);
  if(await save('hrLeave') === false){ DB.hrLeave = before; return; }
  await logAudit('HR', row.id, 'Past-dated Casual Leave — ' + row.autoAs, [
    {field:'Person', oldValue:'', newValue: u.name || u.id},
    {field:'Dates', oldValue:'', newValue: f.from + ' to ' + f.to},
    {field:'Recorded as', oldValue:'Casual Leave', newValue: row.autoAs},
    {field:'Approval', oldValue:'', newValue: 'Not sent (HR policy)'}]);
  closeModal();
  alert('Recorded as ' + row.autoAs + '. Nothing was sent for approval.');
  render();
}

/* ---------- regularisation: yesterday or earlier ---------- */
function hrRegDateProblem(date){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return 'Choose the date to regularise.';
  if(date >= hrToday()) return 'Attendance can be regularised only for yesterday or an earlier date — not for '
    + (date === hrToday() ? 'today' : 'a future date') + '. No request was raised.';
  return '';
}

/* ---------- late arrivals ---------- */
/* Every late arrival of a person in a month (yyyy-mm): [{date, minutes}], from the punch-ins and the office
   start time and grace in HR Setup — the same rule as the attendance screens (hrLateMinutes). Days on
   approved leave, and days with an approved regularisation, are not counted. */
function hrLateArrivals(userId, ym){
  return (DB.hrAttendance || []).filter(r=>r && r.userId === userId && String(r.date || '').slice(0, 7) === ym)
    .filter(r=>!hrLeaveOn(userId, r.date) && !(DB.hrRegularizations || []).some(g=>g && g.userId === userId && g.date === r.date && g.status === 'Approved'))
    .map(r=>{ const d = new Date(hrFirstIn(r)), at = isNaN(d) ? null : d.getHours() * 60 + d.getMinutes();
      /* (28-12-2026) With a Latest arrival time set, only a punch in after it is late, counted from it. */
      const lim = hrPolicy().lateLatestAt;
      return {date: r.date, at, minutes: lim ? (at === null ? 0 : at - hrClockMins(lim)) : hrLateMinutes(r)}; })
    .filter(x=>x.minutes > 0)
    .sort((a, b)=>a.date.localeCompare(b.date));
}
function hrClockMins(hhmm){ const b = String(hhmm).split(':'); return Number(b[0]) * 60 + Number(b[1]); }
/* 570 -> "9:30 AM" */
function hrClock12(mins){ const h = Math.floor(mins / 60), m = mins % 60; return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + ' ' + (h < 12 ? 'AM' : 'PM'); }
/* The month against the policy: count, total and which limits are passed. */
function hrLateStatus(userId, ym){
  const p = hrPolicy(), list = hrLateArrivals(userId, ym);
  const total = list.reduce((n, x)=>n + x.minutes, 0);
  const broken = [];
  if(list.length > p.lateMaxCount) broken.push(list.length + ' late arrivals, more than the ' + p.lateMaxCount + ' allowed a month');
  if(total > p.lateMaxTotalMinutes) broken.push(hrDuration(total) + ' late in all, more than the ' + hrDuration(p.lateMaxTotalMinutes) + ' allowed a month');
  return {list, count: list.length, total, broken, over: broken.length > 0};
}
function hrLateAlertsAll(){ return Array.isArray(DB.hrLateAlerts) ? DB.hrLateAlerts : []; }
function hrLateCardHtml(userId){
  if(!hrCfg().day.start && !hrPolicy().lateLatestAt) return '';
  const ym = hrToday().slice(0, 7), p = hrPolicy(), s = hrLateStatus(userId, ym);
  const alerts = hrLateAlertsAll().filter(a=>a && a.userId === userId).slice(-5).reverse();
  return `<div class="card" id="hrLateCard" style="margin-top:14px;border-left:3px solid var(--${s.over ? 'danger' : 'ok'})">
    <div class="between"><div class="section-title" style="margin:0">⏰ Late arrivals — ${esc(new Date(ym + '-01T00:00:00').toLocaleDateString('en-IN', {month: 'long', year: 'numeric'}))}</div>
      <span class="badge ${s.over ? 'danger' : 'ok'}">${s.over ? 'Over the limit' : 'Within the limit'}</span></div>
    <div class="grid-kpi" style="margin:10px 0 0">
      <div class="kpi"><div class="num" id="hrLateCount" style="color:var(--${s.count > p.lateMaxCount ? 'danger' : 'info'})">${s.count}</div><div class="lbl">Late arrivals (of ${p.lateMaxCount} allowed)</div></div>
      <div class="kpi"><div class="num" id="hrLateTotal" style="color:var(--${s.total > p.lateMaxTotalMinutes ? 'danger' : 'info'})">${esc(hrDuration(s.total))}</div><div class="lbl">Late in all (of ${esc(hrDuration(p.lateMaxTotalMinutes))} allowed)</div></div>
    </div>
    ${s.list.length ? `<div class="small-note" style="margin:8px 0 0">${s.list.map(x=>esc(fmtDate(x.date)) + ' — ' + esc(hrDuration(x.minutes))).join(' · ')}</div>` : ''}
    ${s.over ? `<div class="small-note" style="margin:6px 0 0;color:var(--danger)">${s.broken.map(esc).join('<br>')}</div>` : ''}
    ${alerts.length ? `<div class="small-note" style="margin:6px 0 0">Notices sent: ${alerts.map(a=>esc(fmtDate(a.date)) + ' (' + esc(String(a.count)) + ' late, ' + esc(hrDuration(a.totalMinutes)) + ')').join(' · ')}</div>` : ''}
  </div>`;
}
/* For HR: everyone's month against the policy, and the notices that went out. */
function hrLateTeamHtml(){
  if((!hrCfg().day.start && !hrPolicy().lateLatestAt) || !hrIsStaff()) return '';
  const ym = window._hrLateYm || hrToday().slice(0, 7);
  const rows = (DB.team || []).filter(t=>t && isMemberActive(t)).map(t=>({t, s: hrLateStatus(t.id, ym)})).filter(x=>x.s.count)
    .sort((a, b)=>(b.s.over - a.s.over) || (b.s.count - a.s.count));
  const sent = hrLateAlertsAll().filter(a=>a && a.month === ym);
  return `<div class="card" id="hrLateTeam" style="margin-top:14px">
    <div class="between"><div class="section-title" style="margin:0">⏰ Late arrivals by person</div>
      <input type="month" value="${esc(ym)}" onchange="window._hrLateYm=this.value; render()" style="border:1px solid var(--line);border-radius:8px;padding:4px 8px"></div>
    ${rows.length ? `<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>Person</th><th class="se-r">Late arrivals</th><th class="se-r">Late in all</th><th>Policy</th><th class="se-r">Notices sent</th></tr></thead><tbody>
      ${rows.map(({t, s})=>`<tr><td><b>${esc(t.name || t.id)}</b></td><td class="se-r">${s.count}</td><td class="se-r">${esc(hrDuration(s.total))}</td>
        <td>${s.over ? `<span class="badge danger">Over</span> <span class="small-note" style="margin:0">${s.broken.map(esc).join('; ')}</span>` : '<span class="badge ok">Within</span>'}</td>
        <td class="se-r">${sent.filter(a=>a.userId === t.id).length}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty" style="padding:12px">No late arrivals this month.</div>'}
  </div>`;
}

/* ---------- HR Setup: the policy card ---------- */
function hrPolicySetupHtml(){
  const p = hrPolicy(), start = hrCfg().day.start;
  return `<div class="card" id="hrPolicySetup" style="margin-top:14px">
    <div class="section-title" style="margin-top:0">Probation, Casual Leave &amp; Late Arrival Policy</div>
    <div class="field-grid">
      <div class="field"><label>Default probation period (months) — only for people with none of their own</label>
        <input type="number" min="0" step="1" id="f_polProb" value="${esc(String(p.probationMonths))}">
        <div class="small-note" style="margin-top:4px">During probation the paid leave balance is 0. After it, leave is pro-rata for the months left in the year (annual entitlement ÷ 12 a month). 0 = no probation. Each employee enters their own probation months at onboarding (HR can correct it on their profile); this default applies only to someone with none on file.</div></div>
      <div class="field"><label>Casual Leave asked for a past date is recorded as</label>
        <select id="f_polPastCasual"><option value="Unpaid" ${p.pastCasualAs === 'Unpaid' ? 'selected' : ''}>Unpaid Leave</option><option value="Absent" ${p.pastCasualAs === 'Absent' ? 'selected' : ''}>Absent</option></select>
        <div class="small-note" style="margin-top:4px">Either way it is not sent for approval. Sick Leave is not affected.</div></div>
    </div>
    <div class="section-title" style="margin:12px 0 6px">Late arrival</div>
    ${start ? '' : '<div class="small-note" style="margin:0 0 8px;color:var(--warn)">The office start time is not set above, so nobody can be late yet. Set it to switch late tracking on.</div>'}
    <div class="field-grid">
      <div class="field"><label>Latest arrival time</label><input type="time" id="f_polLateAt" value="${esc(p.lateLatestAt)}">
        <div class="small-note" style="margin-top:4px">Only a punch in after this time (e.g. 9:30 AM) is late, counted from it, against the two monthly limits. Blank: late is counted from the office start time plus the grace.</div></div>
      <div class="field"><label>Late arrivals allowed a month</label><input type="number" min="0" step="1" id="f_polLateCount" value="${esc(String(p.lateMaxCount))}"></div>
      <div class="field"><label>Late time allowed a month (minutes)</label><input type="number" min="0" step="5" id="f_polLateTotal" value="${esc(String(p.lateMaxTotalMinutes))}"></div>
    </div>
    <div class="field"><label><input type="checkbox" id="f_polLateNotify" style="width:auto" ${p.lateNotify ? 'checked' : ''}>
      Past the limit, email the employee, their reporting manager and HR / Management automatically</label></div>
    <button class="btn primary" onclick="hrSavePolicy()">Save policy</button>
  </div>`;
}
async function hrSavePolicy(){
  if(!hrIsAdmin()){ alert('HR configuration is an administrator’s to change.'); return; }
  const g = id => String((document.getElementById(id) || {}).value || '').trim();
  const n = (id, label, blankOk) => { const v = g(id); if(v === '' && blankOk) return ''; const x = Number(v); if(v === '' || !isFinite(x) || x < 0){ throw new Error('Enter ' + label + ' as 0 or more.'); } return x; };
  let next;
  try {
    next = {probationMonths: n('f_polProb', 'the probation months'), pastCasualAs: g('f_polPastCasual') === 'Absent' ? 'Absent' : 'Unpaid',
      lateLatestAt: /^\d{2}:\d{2}$/.test(g('f_polLateAt')) ? g('f_polLateAt') : '', lateMaxCount: n('f_polLateCount', 'the late arrivals allowed a month'),
      lateMaxTotalMinutes: n('f_polLateTotal', 'the late time allowed a month'), lateNotify: !!(document.getElementById('f_polLateNotify') || {}).checked};
  } catch(e){ alert(e.message); return; }
  const was = hrPolicy(), c = hrCfg();
  c.policy = next;
  if(await hrCfgSave(c)){
    await logAudit('HR', 'config', 'HR Policy Changed', Object.keys(next).filter(k=>String(was[k]) !== String(next[k]))
      .map(k=>({field: k, oldValue: String(was[k]), newValue: String(next[k])})));
    alert('Saved. The new policy applies straight away.');
    render();
  }
}

/* (31-12-2026) The day turning over. Every leave balance is worked out live for the calendar year of today's date
   (hrLeaveBalances → hrPaidEntitlement: full entitlement once probation is over, 0 during it, pro-rata in the year it
   ends; nothing carried forward). A page left open across midnight would still show yesterday's year until the next
   click, so once a minute BOSS checks the date and, when it has changed, draws the page again — on 1 January the
   header's leave chip and the leave screens show the new year's balance by themselves. Not while a form is open:
   it waits for that to close, so nothing being typed is lost. */
(function hrDayWatch(){
  if(typeof window === 'undefined' || window._hrDayWatch) return;
  let day = '';
  window._hrDayWatch = setInterval(()=>{
    try {
      if(typeof hrToday !== 'function' || typeof currentUser === 'undefined' || !currentUser) return;
      const now = hrToday();
      if(!day){ day = now; return; }
      if(now === day) return;
      if(document.querySelector('#overlay.show')) return;
      day = now;
      if(typeof render === 'function') render();
    } catch(e){}
  }, 30000);
})();
