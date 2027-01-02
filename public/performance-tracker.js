/* =====================================================================
   HR — EMPLOYEE PERFORMANCE TRACKER (31-12-2026, b2c_Changes §4)

   Asked: a Performance Tracker in HR; everybody sees their own; performance worked out from the incentive
   parameters configured in BOSS — target, achievement, completion % and the incentive each brings — with an
   overall score; admin and authorised managers see their people; it moves as the records move; and it uses the
   existing incentive rules, not a calculation of its own.

   It does not calculate anything of its own. For a person and a month it takes exactly what Incentive
   Management takes — the saved month if there is one (incSheetFor → incResultOf, a Finalised month as it was
   finalised), otherwise the preview off the records (incPreviewSheet → incCalculate / opsPreviewSheet →
   opsCalculate / incTaskPoints) — and lays it out parameter by parameter:

     Sales grid (incCalculate)      Net Sales · Fresh SIP · Insurance · Review Meetings · New Clients.
                                    Target: the threshold where the grid has one (meetings, new clients);
                                    the money streams share the month's EP target (the qualifier), so their
                                    completion is their share of it. Incentive: the month's incentive split
                                    by each stream's share of the EP. Overall score: EP ÷ EP target.
     Operations (opsCalculate)      each task row; target the month's EP target; score = achievement.
     Task bank (incTaskPoints)      each task; target its cap where it has one; incentive points × the point
                                    value (when one is set). Score: counted ÷ caps, where caps exist.

   Who: everybody — their own. HR staff and admins — everybody. A manager — the people who report to them,
   directly or further down (managerIds / parentUserId), as the reporting line in Team Members says.
   Nothing here saves anything.
   ===================================================================== */
window._pt = window._pt || {who: '', month: ''};
function ptMonth(){ return window._pt.month || incMonthKey(); }
function ptReportsOf(userId){
  const team = (DB.team || []).filter(t=>t && isMemberActive(t));
  const out = new Set(), queue = [userId];
  while(queue.length){
    const boss = queue.shift();
    team.forEach(t=>{ const up = (t.managerIds && t.managerIds.length ? t.managerIds : [t.parentUserId]).filter(Boolean);
      if(up.indexOf(boss) >= 0 && !out.has(t.id) && t.id !== userId){ out.add(t.id); queue.push(t.id); } });
  }
  return out;
}
function ptPeople(){
  const all = (DB.team || []).filter(t=>t && isMemberActive(t));
  if(isAdmin() || (typeof hrIsStaff === 'function' && hrIsStaff())) return all;
  const mine = ptReportsOf(currentUser);
  return all.filter(t=>t.id === currentUser || mine.has(t.id));
}
function ptMaySee(userId){ return ptPeople().some(p=>p.id === userId); }
/* One person's month, parameter by parameter, from the incentive rules as they are. */
function ptOf(userId, month){
  const sheet = incSheetFor(userId, month);
  const kind = sheet ? incSheetKind(sheet) : incCategoryOf(userId);
  const n = v => Number(v) || 0;
  const pct = (a, b) => b > 0 ? a / b * 100 : null;
  const out = {userId, month, kind, saved: !!sheet, status: sheet ? (sheet.status || 'Draft') : 'From records', rows: [], score: null, incentive: null, note: ''};
  if(kind === 'sales'){
    const r = sheet ? incResultOf(sheet) : incCalculate(incPreviewSheet(userId, month));
    const q = n(r.qualifier), tot = n(r.total), ep = n(r.totalEp);
    out.rows = (r.streams || []).map(s=>{
      const target = s.kind === 'count' ? n(s.threshold) : null;
      return {label: s.label, kind: s.kind, target, targetNote: s.kind === 'count' ? '' : 'share of the EP target', achievement: n(s.business),
        completion: s.kind === 'count' ? pct(n(s.business), target) : pct(n(s.ep), q), points: n(s.ep), incentive: ep > 0 ? tot * n(s.ep) / ep : 0};
    });
    out.score = pct(ep, q); out.incentive = tot; out.target = q; out.achieved = ep;
    out.note = r.qualified ? 'Qualified — EP above the target, × ' + ((r.multiplier || {}).factor || 1) : 'Not yet qualified — EP is below the month\u2019s target';
  } else if(kind === 'operations'){
    const r = sheet ? incResultOf(sheet) : opsCalculate(opsPreviewSheet(userId, month));
    const target = n(r.target), ep = n(r.totalEp), tot = r.total === null ? null : n(r.total);
    out.rows = (r.rows || []).map(x=>({label: (x.task && (x.task.name || x.task.label)) || 'Task', kind: 'count', target: null, targetNote: 'share of the EP target',
      achievement: n(x.qty), completion: pct(n(x.ep), target), points: n(x.ep), incentive: tot === null || ep <= 0 ? null : tot * n(x.ep) / ep, why: x.why || ''}));
    out.score = pct(ep, target); out.incentive = tot; out.target = target; out.achieved = ep;
    out.note = r.ratePending ? 'The rate is not set in Setup yet, so no rupee amount' : r.qualified ? 'Qualified' : 'Not yet qualified';
  } else {
    const pts = incTaskPoints(userId, month);
    out.rows = (pts.rows || []).map(x=>{ const cap = n(x.task.cap);
      return {label: x.task.name || x.task.label || 'Task', kind: 'count', target: cap || null, targetNote: cap ? '' : 'no cap', achievement: n(x.counted),
        completion: cap ? pct(n(x.counted), cap) : null, points: n(x.points), incentive: pts.rate === null ? null : n(x.points) * pts.rate}; });
    const caps = (pts.rows || []).filter(x=>n(x.task.cap) > 0);
    out.score = caps.length ? pct(caps.reduce((s, x)=>s + n(x.counted), 0), caps.reduce((s, x)=>s + n(x.task.cap), 0)) : null;
    out.incentive = pts.payable; out.achieved = pts.points;
    out.note = pts.rate === null ? 'No point value set in Setup yet, so no rupee amount' : '';
  }
  return out;
}
/* ---- MONTH ON MONTH / YEAR BY YEAR (01-01-2027) — "add an option to see month on month or year by year filter".
   A year is its months added up, each month exactly as ptOf gives it (the incentive rules; nothing new worked
   out): achieved, target and incentive summed; each parameter's achievement, target, points and incentive summed
   and its completion worked again from the sums; the overall score = achieved ÷ target. The months run January
   to December, or to this month in the current year. `months` keeps every month's own figures for the
   month-by-month table. */
function ptYearMonths(year){
  const now = incMonthKey(), out = [];
  for(let m = 1; m <= 12; m++){ const k = year + '-' + String(m).padStart(2, '0'); if(k > now) break; out.push(k); }
  return out;
}
function ptYear(userId, year){
  const months = ptYearMonths(String(year)).map(m=>{ let r = null; try { r = ptOf(userId, m); } catch(e){ r = null; } return r; }).filter(Boolean);
  const n = v => Number(v) || 0, has = v => v !== null && v !== undefined && isFinite(v);
  const last = months[months.length - 1] || ptOf(userId, incMonthKey());
  const out = {userId, year: String(year), kind: last.kind, status: months.length + ' month' + (months.length === 1 ? '' : 's'), months, rows: [], note: ''};
  const byLabel = new Map();
  months.forEach(m=>(m.rows || []).forEach(x=>{
    const r = byLabel.get(x.label) || {label: x.label, kind: x.kind, target: 0, hasTarget: false, achievement: 0, points: 0, incentive: null, targetNote: x.targetNote || ''};
    if(has(x.target) && x.target){ r.target += n(x.target); r.hasTarget = true; }
    r.achievement += n(x.achievement); r.points += n(x.points);
    if(has(x.incentive)) r.incentive = (r.incentive || 0) + n(x.incentive);
    byLabel.set(x.label, r);
  }));
  const target = months.reduce((s, m)=>s + n(m.target), 0), achieved = months.reduce((s, m)=>s + n(m.achieved), 0);
  const incs = months.filter(m=>has(m.incentive));
  out.target = target || null; out.achieved = achieved;
  out.incentive = incs.length ? incs.reduce((s, m)=>s + n(m.incentive), 0) : null;
  out.score = target > 0 ? achieved / target * 100 : null;
  out.rows = Array.from(byLabel.values()).map(r=>{
    const shareOfEp = !r.hasTarget && target > 0 ? r.points / target * 100 : null;
    return Object.assign(r, {target: r.hasTarget ? r.target : null, completion: r.hasTarget ? (r.target > 0 ? r.achievement / r.target * 100 : null) : shareOfEp});
  });
  out.note = months.length ? 'January to ' + incMonthLabel(months[months.length - 1].month) + ', month by month as the incentive rules give each' : 'No month of this year yet';
  return out;
}
function ptYearOptions(year){
  const now = Number(incMonthKey().slice(0, 4)), ys = [];
  for(let y = now; y >= now - 4; y--) ys.push(String(y));
  if(ys.indexOf(String(year)) < 0) ys.unshift(String(year));
  return ys.map(y=>`<option value="${y}" ${y === String(year) ? 'selected' : ''}>${y}</option>`).join('');
}
/* The filter: Month | Year, then the month or the year. `st` is the state object, `go` redraws. */
function ptPeriodHtml(st, go, idp){
  const mode = st.mode === 'year' ? 'year' : 'month';
  return `<span class="pt-period" id="${idp}Period">
    <span class="seg"><button type="button" class="${mode === 'month' ? 'on' : ''}" data-mode="month" onclick="event.stopPropagation(); ${go}('mode','month')">Month</button><button type="button" class="${mode === 'year' ? 'on' : ''}" data-mode="year" onclick="event.stopPropagation(); ${go}('mode','year')">Year</button></span>
    ${mode === 'year' ? `<select id="${idp}Year" class="list-sort" onclick="event.stopPropagation()" onchange="${go}('year', this.value)">${ptYearOptions(st.year || incMonthKey().slice(0, 4))}</select>`
      : `<select id="${idp}Month" class="list-sort" onclick="event.stopPropagation()" onchange="${go}('month', this.value)">${incMonthOptions(st.month || incMonthKey())}</select>`}</span>`;
}
/* Month by month within the year: score, EP / points, target, incentive — each month clickable. */
function ptMonthsTable(y, onPick){
  if(!y.months.length) return '';
  const pts = y.kind === 'nonSales';
  return `<div class="card" style="margin-top:12px"><div class="section-title" style="margin:0 0 8px">Month on month — ${esc(y.year)}</div>
    <div class="table-wrap"><table id="ptMonths"><thead><tr><th>Month</th><th>Overall score</th><th style="text-align:right">${pts ? 'Points' : 'EP achieved'}</th><th style="text-align:right">Target</th><th style="text-align:right">Incentive</th><th>Status</th></tr></thead><tbody>
    ${y.months.slice().reverse().map(m=>`<tr ${onPick ? `class="row-clickable" onclick="${onPick}('${jsq(m.month)}')"` : ''}><td><b>${esc(incMonthLabel(m.month))}</b></td><td>${ptPctHtml(m.score)}</td>
      <td style="text-align:right">${ptVal('count', m.achieved || 0)}</td><td style="text-align:right">${m.target ? money(m.target) : '—'}</td>
      <td style="text-align:right">${m.incentive === null || m.incentive === undefined ? '—' : money(m.incentive)}</td><td><span class="small-note" style="margin:0">${esc(m.status)}</span></td></tr>`).join('')}
    <tr style="font-weight:700;border-top:2px solid var(--line)"><td>${esc(y.year)} total</td><td>${ptPctHtml(y.score)}</td><td style="text-align:right">${ptVal('count', y.achieved || 0)}</td>
      <td style="text-align:right">${y.target ? money(y.target) : '—'}</td><td style="text-align:right">${y.incentive === null ? '—' : money(y.incentive)}</td><td></td></tr>
    </tbody></table></div></div>`;
}
function ptSet(k, v){
  if(k === 'mode'){ window._pt.mode = v; if(v === 'year' && !window._pt.year) window._pt.year = ptMonth().slice(0, 4); }
  else if(k === 'year') window._pt.year = v;
  else if(k === 'month'){ window._pt.month = v; }
  render();
}
function ptPickMonth(m){ window._pt.mode = 'month'; window._pt.month = m; render(); }
function ptPctHtml(v){
  if(v === null || v === undefined || !isFinite(v)) return '<span class="small-note" style="margin:0">—</span>';
  const tone = v >= 100 ? 'var(--ok)' : v >= 60 ? 'var(--warn)' : 'var(--danger)';
  return `<div style="min-width:110px"><b style="color:${tone}">${v.toFixed(0)}%</b>
    <div style="height:6px;background:var(--line);border-radius:4px;margin-top:3px"><div style="height:6px;width:${Math.max(0, Math.min(100, v))}%;background:${tone};border-radius:4px"></div></div></div>`;
}
function ptVal(kind, v){ return kind === 'money' ? money(v) : (Math.round(Number(v) * 100) / 100).toLocaleString('en-IN'); }
function viewHrPerformance(){
  const month = ptMonth();
  const yearMode = window._pt.mode === 'year', year = window._pt.year || month.slice(0, 4);
  const periodLbl = yearMode ? year : incMonthLabel(month);
  const calc = id => yearMode ? ptYear(id, year) : ptOf(id, month);
  const people = ptPeople();
  const who = window._pt.who && ptMaySee(window._pt.who) ? window._pt.who : (people.length > 1 && (isAdmin() || hrIsStaff() || ptReportsOf(currentUser).size) ? '' : currentUser);
  const monthSel = ptPeriodHtml({mode: yearMode ? 'year' : 'month', month, year}, 'ptSet', 'pt');
  if(!who){
    const rows = people.map(p=>({p, r: calc(p.id)})).sort((a, b)=>(b.r.score || -1) - (a.r.score || -1));
    return `
      <div class="between" style="margin-bottom:10px"><div class="small-note" style="margin:0">${esc(periodLbl)} · ${rows.length} people · worked out by the incentive rules in Setup</div>
        <div class="row" style="gap:8px">${monthSel}<button class="btn sm" onclick="window._pt.who='${jsq(currentUser)}'; render()">My performance</button></div></div>
      <div class="card"><div class="table-wrap"><table id="ptTeam"><thead><tr><th>Person</th><th>Method</th><th>Designation</th><th style="text-align:right">Achieved</th><th style="text-align:right">Target</th><th>Overall score</th><th style="text-align:right">Incentive</th><th>Month</th></tr></thead><tbody>
      ${rows.map(({p, r})=>`<tr class="row-clickable" data-pt="${esc(p.id)}" onclick="window._pt.who='${jsq(p.id)}'; render()">
        <td><b>${esc(p.name || p.id)}</b></td><td>${esc(incCategoryLabel(r.kind))}</td><td>${esc(p.designation || roleOf(p) || '—')}</td>
        <td style="text-align:right">${r.achieved === undefined ? '—' : ptVal(r.kind === 'nonSales' ? 'count' : 'money', r.achieved)}${r.kind === 'nonSales' ? ' pts' : ' EP'}</td>
        <td style="text-align:right">${r.target ? money(r.target) : '—'}</td><td>${ptPctHtml(r.score)}</td>
        <td style="text-align:right">${r.incentive === null ? '—' : money(r.incentive)}</td><td><span class="small-note" style="margin:0">${esc(r.status)}</span></td></tr>`).join('') || '<tr><td colspan="8" class="empty">Nobody to show.</td></tr>'}
      </tbody></table></div></div>`;
  }
  const p = recById(DB.team, who) || {};
  const r = calc(who);
  return `
    <div class="between" style="margin-bottom:10px">
      <div>${people.length > 1 ? `<button class="btn sm ghost" onclick="window._pt.who=''; render()">← Everybody</button> ` : ''}<b style="font-size:16px">${esc(p.name || who)}</b>
        <span class="small-note" style="margin:0 0 0 6px">${esc(incCategoryLabel(r.kind))} · ${esc(p.designation || roleOf(p) || '')} · ${esc(r.status)}</span></div>
      <div class="row" style="gap:8px">${monthSel}${typeof hrModuleOpen === 'function' && hrModuleOpen('hrincentive') ? `<button class="btn sm" onclick="incSetWho('${jsq(who)}'); navigate('hrincentive')">Open incentive sheet</button>` : ''}</div></div>
    ${kpiCards([
      {label: 'Overall score', value: r.score === null ? '—' : r.score.toFixed(0) + '%', tone: r.score >= 100 ? 'ok' : r.score >= 60 ? 'warn' : 'danger'},
      {label: r.kind === 'nonSales' ? 'Points earned' : 'EP achieved', value: r.achieved === undefined ? '—' : ptVal('count', r.achieved), tone: 'info'},
      {label: 'EP target', value: r.target ? money(r.target) : '—', tone: 'purple'},
      {label: 'Incentive (' + periodLbl + ')', value: r.incentive === null ? '—' : money(r.incentive), tone: 'ok'}])}
    ${r.note ? `<div class="small-note" style="margin:6px 0 10px">${esc(r.note)}</div>` : ''}
    <div class="card"><div class="table-wrap"><table id="ptRows"><thead><tr><th>Parameter</th><th style="text-align:right">Target</th><th style="text-align:right">Achievement</th><th>Completion</th><th style="text-align:right">EP / points</th><th style="text-align:right">Incentive</th></tr></thead><tbody>
      ${r.rows.map(x=>`<tr><td><b>${esc(x.label)}</b>${x.why ? `<div class="small-note" style="margin:0">${esc(x.why)}</div>` : ''}</td>
        <td style="text-align:right">${x.target ? ptVal(x.kind, x.target) : `<span class="small-note" style="margin:0">${esc(x.targetNote || '—')}</span>`}</td>
        <td style="text-align:right">${ptVal(x.kind, x.achievement)}</td><td>${ptPctHtml(x.completion)}</td>
        <td style="text-align:right">${ptVal('count', x.points)}</td><td style="text-align:right">${x.incentive === null || x.incentive === undefined ? '—' : money(x.incentive)}</td></tr>`).join('')
        || '<tr><td colspan="6" class="empty">No incentive parameter applies to this person yet — Setup › HR › Incentive.</td></tr>'}
    </tbody></table></div></div>
    ${yearMode ? ptMonthsTable(r, 'ptPickMonth') : ''}
    <div class="small-note">Worked out by the same rules as Incentive Management (${yearMode ? 'each month of ' + esc(year) + ' added up' : r.saved ? 'the saved month' : 'from the records, as the month stands'}); it follows the records as they change.</div>`;
}
