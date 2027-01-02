/* =====================================================================
   SETUP › USERS › SIGN-OUT & RE-ONBOARDING (31-12-2026)
   Asked: "give me option in setup where when we set all member logout in a custom date one time and when he
   login after first time they fill all details which are missing their profile like new onboarded team member
   and after fill the details ask date of joining and according to this ask probation and leave assign
   according but give an option also to select which team member not logout and ensure which data is already
   present show them filled".

   - A user manager picks a date and time and ticks who stays signed in. Saved in config.reonboard.
   - At that moment the server (server.js reonboardSignsOut / reonboardApply), once:
       · ends every session issued before it, for each team member not ticked;
       · puts each of them back on the first-sign-in onboarding (onboardingPending), as for a new joiner.
   - Their next sign-in opens the onboarding form (hr-policy.js): every My Profile detail, with what BOSS
     already holds filled in, then the Date of Joining and probation, from which their leave follows.
   - A session started after the moment is never touched again: it is one time.
   - Until the moment comes it can be changed or cancelled; afterwards the screen shows who has completed.
   ===================================================================== */
/* ---- AN OPEN PAGE WHOSE SESSION HAS ENDED GOES TO SIGN-IN (01-01-2027) ----
   Reported at the first scheduled sign-out: "sign out working stay sign in" — a team member not ticked to stay
   signed in still had BOSS open at the set time. The server ended the session (every request now answered 401
   "not signed in"), but the page never looked at a 401: it kept showing what it had already drawn, so the person
   looked signed in until they reloaded. Now:
     · any 401 from BOSS's own /api/ is checked once (config.js tells whether this browser is still signed in);
       if it is not, the page says so and goes to the sign-in page — the scheduled sign-out, a deactivated
       account, a password changed elsewhere, an expired session alike;
     · while a sign-out is scheduled, an open page asks the server at the set moment (and each minute after, until
       it has an answer), so it goes even if nobody touches it. */
(function(){
  if(window._reonFetchWrapped || typeof window.fetch !== 'function') return;
  window._reonFetchWrapped = true;
  const realFetch = window.fetch.bind(window);
  window._reonRealFetch = realFetch;
  window.fetch = function(input, init){
    const p = realFetch(input, init);
    return p.then(res=>{
      try {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        const u = new URL(url, location.href);
        if(res && res.status === 401 && u.origin === location.origin && u.pathname.indexOf('/api/') === 0) reonSessionCheck();
      } catch(e){}
      return res;
    });
  };
})();
let _reonChecking = null;
/* Is this browser still signed in? config.js answers with the signed-in email, or none. */
function reonSessionCheck(){
  if(window._reonGone) return Promise.resolve(false);
  if(_reonChecking) return _reonChecking;
  _reonChecking = (window._reonRealFetch || fetch)('/config.js', {cache: 'no-store', credentials: 'same-origin'})
    .then(r=>r.ok ? r.text() : '')
    .then(txt=>{
      const signedOut = /window\.CRM_USER_EMAIL\s*=\s*""/.test(txt);
      if(signedOut) reonSessionEnded();
      return !signedOut;
    })
    .catch(()=>true)   /* offline: not a sign-out */
    .finally(()=>{ setTimeout(()=>{ _reonChecking = null; }, 5000); });
  return _reonChecking;
}
function reonSessionEnded(){
  if(window._reonGone) return;
  window._reonGone = true;
  const c = (typeof DB !== 'undefined' && DB && DB.config && DB.config.reonboard) || null;
  const due = c && c.at && !c.cancelledAt && Date.parse(c.at) <= Date.now();
  const msg = due ? 'You have been signed out as scheduled. Sign in again to continue — you will be asked to complete your profile.'
    : 'Your session has ended. Sign in again to continue.';
  try {
    const b = document.createElement('div'); b.id = 'reonSignedOut'; b.setAttribute('role', 'alert'); b.textContent = msg;
    b.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:100000;background:#143a52;color:#fff;padding:12px 18px;border-radius:12px;font-weight:600;box-shadow:0 8px 30px rgba(0,0,0,.25);max-width:90vw';
    document.body.appendChild(b);
  } catch(e){}
  if(window._reonNoRedirect) return;   /* tests */
  setTimeout(()=>{ location.href = '/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash); }, 1800);
}
/* At the scheduled moment, an open page asks for itself (it may be sitting on a screen that reads nothing). */
function reonWatch(){
  const c = (typeof DB !== 'undefined' && DB && DB.config && DB.config.reonboard) || null;
  if(!c || !c.at || c.cancelledAt || window._reonGone) return;
  const at = Date.parse(c.at); if(isNaN(at)) return;
  const me = window.CRM_MEMBER_ID || (typeof currentUser !== 'undefined' ? currentUser : '');
  if(me && (c.excluded || []).indexOf(me) >= 0) return;
  const now = Date.now();
  if(now < at) return;
  if(now > at + 6 * 3600 * 1000) return;           /* long past: the next request (and the 401 check) is enough */
  if(window._reonWatched === c.id) return;
  reonSessionCheck().then(stillIn=>{ if(stillIn) window._reonWatched = c.id; });
}
setInterval(()=>{ try { reonWatch(); } catch(e){} }, 20 * 1000);
document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState === 'visible'){ try { reonWatch(); } catch(e){} } });

function reonCfg(){ const c = (DB.config || {}).reonboard; return c && c.id ? c : null; }
function reonActive(){ const c = reonCfg(); return c && !c.cancelledAt ? c : null; }
function reonMayManage(){
  const u = typeof me === 'function' ? me() : null;
  return !!(isAdmin() || (u && u.adminFlags && (u.adminFlags.manageUsers || u.adminFlags.managePermissions)));
}
function reonPeople(){
  return (DB.team || []).filter(t=>t && t.id && !t.deletedAt && isMemberActive(t))
    .sort((a, b)=>String(a.name || '').localeCompare(String(b.name || '')));
}
function reonState(){ return window._reon = window._reon || {edit: false, keep: null, q: '', date: '', time: ''}; }
/* the moment, as an instant, from the date and time typed in this browser (the firm's own clock) */
function reonInstant(date, time){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(time || '')) return null;
  const d = new Date(date + 'T' + time + ':00');
  return isNaN(d.getTime()) ? null : d.toISOString();
}
function reonWhen(c){ return c ? fmtDate(c.date) + ' at ' + c.time : ''; }
/* what the onboarding form will ask each person: the profile details still blank, and the joining date */
function reonGaps(t){
  let missing = [];
  try { missing = typeof profileMissing === 'function' ? profileMissing(t) : []; } catch(e){ missing = []; }
  const doj = typeof hrDojOf === 'function' ? hrDojOf(t.id) : (t.dateOfJoining || '');
  const prob = typeof hrProbMonthsOf === 'function' ? hrProbMonthsOf(t.id) : null;
  return {missing, doj, prob};
}
function reonStartEdit(){
  const st = reonState(), c = reonActive();
  st.edit = true; st.q = '';
  st.keep = new Set(c && !c.appliedAt ? (c.excluded || []) : [currentUser]);
  const tomorrow = addInterval(typeof hrToday === 'function' ? hrToday() : new Date().toISOString().slice(0, 10), 1, 'Days');
  st.date = c && !c.appliedAt ? c.date : tomorrow;
  st.time = c && !c.appliedAt ? c.time : '09:00';
  render();
}
function reonCancelEdit(){ const st = reonState(); st.edit = false; st.keep = null; render(); }
function reonToggle(id, on){ const st = reonState(); if(!st.keep) return; if(on) st.keep.add(id); else st.keep.delete(id); reonCount(); }
function reonAllShown(on){
  const st = reonState(); if(!st.keep) return;
  document.querySelectorAll('#reonMembers input[data-reon]').forEach(x=>{ x.checked = on; if(on) st.keep.add(x.dataset.reon); else st.keep.delete(x.dataset.reon); });
  reonCount();
}
function reonCount(){
  const st = reonState(), n = reonPeople().length, k = reonPeople().filter(t=>st.keep && st.keep.has(t.id)).length;
  const a = document.getElementById('reonOutCount'), b = document.getElementById('reonKeepCount');
  if(a) a.textContent = n - k; if(b) b.textContent = k;
}
function reonFilter(q){
  reonState().q = q;
  const s = String(q || '').trim().toLowerCase();
  document.querySelectorAll('#reonMembers [data-reon-row]').forEach(r=>{ r.style.display = !s || r.dataset.reonRow.indexOf(s) >= 0 ? '' : 'none'; });
}
/* Saved from the form. values: {date, time, keep: [member ids]} — the test calls it directly too. */
async function reonSchedule(values){
  if(!reonMayManage()){ alert('Only an administrator or a user manager can sign the team out.'); return false; }
  const st = reonState();
  const v = values || {date: (document.getElementById('f_reonDate') || {}).value, time: (document.getElementById('f_reonTime') || {}).value, keep: Array.from(st.keep || [])};
  const at = reonInstant(v.date, v.time);
  if(!at){ alert('Choose the date and the time.'); return false; }
  if(Date.parse(at) < Date.now() - 60 * 1000 && !values){ alert('That moment has passed. Choose a time from now on.'); return false; }
  const people = reonPeople(), keep = Array.from(new Set(v.keep || [])).filter(id=>recById(DB.team || [], id));
  const out = people.filter(t=>keep.indexOf(t.id) < 0);
  if(!out.length){ alert('Everybody is ticked to stay signed in — there is nobody to sign out.'); return false; }
  if(!values && !confirm('On ' + fmtDate(v.date) + ' at ' + v.time + ', ' + out.length + ' team member(s) will be signed out, once.\n\n'
    + 'At their next sign-in each fills in the onboarding form — their details (what BOSS has is filled in), then the Date of Joining and probation, which set their leave.\n\n'
    + keep.length + ' stay signed in and are not asked.\n\nSchedule it?')) return false;
  const was = reonCfg(), now = new Date().toISOString();
  const history = ((was && was.history) || []).concat(was && (was.appliedAt || was.cancelledAt) ? [{id: was.id, at: was.at, date: was.date, time: was.time,
    excluded: was.excluded, setBy: was.setBy, appliedAt: was.appliedAt || '', appliedTo: was.appliedTo || 0, cancelledAt: was.cancelledAt || ''}] : []).slice(-20);
  const keepId = was && !was.appliedAt && !was.cancelledAt ? was.id : uid('RON');
  DB.config.reonboard = {id: keepId, at, date: v.date, time: v.time, excluded: keep.sort(), setBy: currentUser, setAt: now, history};
  if(await save('config') === false){ DB.config.reonboard = was; return false; }
  await logAudit('Team', keepId, was && was.id === keepId ? 'Sign-out & Re-onboarding Changed' : 'Sign-out & Re-onboarding Scheduled', [
    {field: 'When', oldValue: was && was.id === keepId ? reonWhen(was) : '', newValue: fmtDate(v.date) + ' at ' + v.time},
    {field: 'Signed out', oldValue: '', newValue: out.length + ' team member(s)'},
    {field: 'Stay signed in', oldValue: '', newValue: keep.map(teamName).join(', ') || '—'}]);
  st.edit = false; st.keep = null;
  render();
  return true;
}
async function reonCancel(){
  const c = reonActive();
  if(!c || c.appliedAt) return;
  if(!reonMayManage()){ alert('Only an administrator or a user manager can change this.'); return; }
  if(!confirm('Cancel the sign-out set for ' + reonWhen(c) + '? Nobody will be signed out or asked.')) return;
  DB.config.reonboard = Object.assign({}, c, {cancelledAt: new Date().toISOString(), cancelledBy: currentUser});
  await save('config');
  await logAudit('Team', c.id, 'Sign-out & Re-onboarding Cancelled', [{field: 'Was set for', oldValue: reonWhen(c), newValue: 'cancelled'}]);
  render();
}
function reonMemberRows(st){
  return reonPeople().map(t=>{
    const g = reonGaps(t), keep = st.keep.has(t.id);
    const hay = [t.name, t.email, t.role, t.branch, t.designation].join(' ').toLowerCase();
    return `<tr data-reon-row="${esc(hay)}">
      <td><input type="checkbox" data-reon="${esc(t.id)}" ${keep ? 'checked' : ''} onchange="reonToggle(this.dataset.reon, this.checked)" aria-label="Keep ${esc(t.name || '')} signed in"></td>
      <td><b>${esc(t.name || t.id)}</b>${t.id === currentUser ? ' <span class="badge muted">you</span>' : ''}<div class="small-note" style="margin:0">${esc([t.designation || t.role, t.branch].filter(Boolean).join(' · '))}</div></td>
      <td>${g.missing.length ? `<span class="badge warn" title="${esc(g.missing.map(m=>m.label).join(', '))}">${g.missing.length} to fill</span>` : '<span class="badge ok">complete</span>'}</td>
      <td>${g.doj ? esc(fmtDate(g.doj)) : '<span class="badge warn">not on file</span>'}</td>
      <td>${g.prob !== null ? g.prob + ' months' : '<span class="muted">—</span>'}</td></tr>`;
  }).join('');
}
function reonStatusRows(c){
  const rows = (DB.team || []).filter(t=>t && !t.deletedAt && t.reonboardRound === c.id)
    .sort((a, b)=>(a.onboardingDoneAt ? 1 : 0) - (b.onboardingDoneAt ? 1 : 0) || String(a.name || '').localeCompare(String(b.name || '')));
  return rows;
}
function renderSettingsReonboard(){
  if(!reonMayManage()) return `<div class="card"><div class="small-note">Only an administrator or a user manager can use this.</div></div>`;
  const st = reonState(), c = reonActive();
  const intro = `<div class="small-note" style="margin:0 0 12px">Sign the team out <b>once</b>, at a date and time you choose. At their next sign-in each person fills in the
    onboarding form, as a new joiner does: every detail of <b>My Profile</b> (what BOSS already holds is shown filled in, so they only add what is missing),
    then their <b>Date of Joining</b> and <b>probation period</b> — from which BOSS sets their leave (0 during probation, then pro-rata).
    Tick anyone who should <b>stay signed in</b>: they are not signed out and not asked.</div>`;
  if(st.edit && st.keep){
    const n = reonPeople().length, k = reonPeople().filter(t=>st.keep.has(t.id)).length;
    return `<div class="card">${intro}
      <div class="field-grid">
        <div class="field"><label>Date<span class="req">*</span></label><input type="date" id="f_reonDate" value="${esc(st.date)}" min="${esc(typeof hrToday === 'function' ? hrToday() : '')}"></div>
        <div class="field"><label>Time<span class="req">*</span></label><input type="time" id="f_reonTime" value="${esc(st.time)}"></div>
      </div>
      <div class="row" style="gap:12px;align-items:center;margin:10px 0">
        <input type="search" placeholder="Search team members" value="${esc(st.q)}" oninput="reonFilter(this.value)" style="max-width:280px">
        <button class="btn sm" onclick="reonAllShown(true)">Tick all shown</button><button class="btn sm" onclick="reonAllShown(false)">Untick all shown</button>
        <span class="small-note" style="margin:0">Signed out: <b id="reonOutCount">${n - k}</b> · Stay signed in: <b id="reonKeepCount">${k}</b></span>
      </div>
      <div class="table-wrap"><table id="reonMembers"><thead><tr><th>Stay signed in</th><th>Team member</th><th>Profile details</th><th>Date of Joining</th><th>Probation</th></tr></thead>
        <tbody>${reonMemberRows(st)}</tbody></table></div>
      <div class="row" style="gap:8px;justify-content:flex-end;margin-top:12px">
        <button class="btn" onclick="reonCancelEdit()">Back</button>
        <button class="btn primary" id="reonSave" onclick="reonSchedule()">Schedule the sign-out</button></div></div>`;
  }
  if(c && !c.appliedAt){
    const keep = (c.excluded || []).map(teamName);
    return `<div class="card">${intro}
      <div class="card" style="background:var(--bg);margin:0 0 12px"><b>Set for ${esc(reonWhen(c))}</b>
        <div class="small-note" style="margin:4px 0 0">${reonPeople().filter(t=>(c.excluded || []).indexOf(t.id) < 0).length} team member(s) will be signed out and asked to complete onboarding.
        Stay signed in: ${esc(keep.join(', ') || 'nobody')}. Set by ${esc(teamName(c.setBy))} on ${esc(fmtDate(c.setAt))}.</div></div>
      <div class="row" style="gap:8px"><button class="btn" onclick="reonStartEdit()">Change</button><button class="btn" onclick="reonCancel()">Cancel it</button></div></div>`;
  }
  let status = '';
  if(c && c.appliedAt){
    const rows = reonStatusRows(c), done = rows.filter(t=>t.onboardingDoneAt).length;
    status = `<div class="card" style="margin-top:12px"><div class="section-title" style="margin:0 0 6px">Last sign-out — ${esc(reonWhen(c))}</div>
      <div class="small-note" style="margin:0 0 8px">${rows.length} signed out and asked · <b>${done}</b> completed · <b>${rows.length - done}</b> still to complete (asked at their next sign-in).</div>
      <div class="table-wrap"><table id="reonStatus"><thead><tr><th>Team member</th><th>Onboarding</th><th>Date of Joining</th><th>Probation</th></tr></thead><tbody>
      ${rows.map(t=>{ const g = reonGaps(t); return `<tr><td>${esc(t.name || t.id)}</td>
        <td>${t.onboardingDoneAt ? '<span class="badge ok">Completed ' + esc(fmtDate(t.onboardingDoneAt)) + '</span>' : '<span class="badge warn">Pending</span>'}</td>
        <td>${g.doj ? esc(fmtDate(g.doj)) : '—'}</td><td>${g.prob !== null ? g.prob + ' months' : '—'}</td></tr>`; }).join('') || '<tr><td colspan="4" class="muted">Nobody.</td></tr>'}
      </tbody></table></div></div>`;
  }
  return `<div class="card">${intro}<button class="btn primary" id="reonNew" onclick="reonStartEdit()">Set a sign-out date</button></div>${status}`;
}
/* The page notices a session the server has ended (this sign-out, or the account deactivated) and goes to the
   sign-in page instead of carrying on with saves that cannot land. */
async function reonSessionCheck(){
  try {
    const r = await fetch('/api/session-check', {cache: 'no-store', credentials: 'same-origin'});
    if(r.status === 401){ location.href = '/login?next=' + encodeURIComponent('/'); }
  } catch(e){}
}
if(typeof window !== 'undefined' && !window._reonPoll){
  window._reonPoll = setInterval(()=>{ const c = reonActive(); const at = c ? Date.parse(c.at) : 0; if(c && Date.now() >= at - 5000 && Date.now() < at + 8 * 864e5) reonSessionCheck(); }, 30 * 1000);
}
