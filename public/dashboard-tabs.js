/* =====================================================================
   DASHBOARD: HOME · OVERVIEW · BUSINESS INSIGHTS (31-12-2026)
   Asked (BOSS Dashboard deck): "In my dashboard three tab Home, Overview, Business Insights and every tab the
   data is show according to the everyone access. Price in crore, lakhs, rupee; change the client word to
   Samurai. When we select product, product-wise show, and after product if we select branch, that branch
   product-wise show — multiple filters — and the data is shown in a graphical view; we can choose bar graph,
   chart and other graphical notation. Make the UI effective and modern but ensure our theme is not changed."

   HOME — Punch In / Punch Out and the leave balance stay in the page header (hrPunchWidgetHtml); Daily
     Inspirational Quote; Intrapreneurship Reminder; Today's Work (the person's DJT for today); Actionables;
     Performance Tracker; Updates (Organization · Regulatory · Compliance · Product · AMC); Today's Birthdays;
     Today's Anniversaries.
   OVERVIEW — Investments: AUM, Live SIP and Samurai (clients: Active / Non-active / Total), each cut by
     Product, Asset Class or Platform. Insurance: Life, Health and General Book (annualised premium of the
     policies in force), each cut by Insurer, Policy Type, Branch, RM or Source. Crores / Lakhs / ₹ on every
     money card. A filter bar (Branch, RM, Product, Platform) narrows every card at once.
   BUSINESS INSIGHTS — Business Trend over a Period (Last 7 Days … Previous FY, or Custom) for AUM, Net Sales,
     Net SIP, Client Acquisition and Review Meetings (by default Total AUM). "View by" splits the trend
     (Product, Platform, Branch, RM, Source) and each of those can also be narrowed to chosen values, so
     "Product" then "Branch = Pune" is Pune, product-wise. Chart: Bar, Line, Area, Pie / Donut or Table — one
     parameter opens as a bar graph, several as a line graph, as the deck asks.

   Everything is read through the same visibility as the rest of BOSS (mdClients / mdTxns / mdBookRows use
   visibleRecords), so each person sees their own, their team's or the firm's figures by their access.
   The earlier dashboard cards are kept, whole, under a fourth tab ("All cards"); nothing was removed.
   Updates, reminders and extra quotes are kept in config.dashHome, written by administrators and anyone who
   manages module settings or users (access.js refuses anyone else).
   ===================================================================== */
const DT_TABS = [['home', 'Home', '🏠'], ['overview', 'Overview', '📊'], ['insights', 'Business Insights', '📈'], ['cards', 'All cards', '🗂️']];
function dtState(){
  if(!window._dt){
    let tab = 'home';
    try { tab = localStorage.getItem('boss.dashTab') || 'home'; } catch(e){}
    window._dt = {tab: DT_TABS.some(t=>t[0] === tab) ? tab : 'home', unit: {}, cut: {}, chart: {}, samurai: 'total',
      f: {branch: [], rm: [], product: [], platform: [], source: []},
      bi: {params: ['aum'], period: 'lastyear', from: '', to: '', by: '', chart: '', unit: 'cr', f: {product: [], platform: [], branch: [], rm: [], source: []}},
      upd: ''};
  }
  return window._dt;
}
function dtTab(t){ const st = dtState(); st.tab = t; try { localStorage.setItem('boss.dashTab', t); } catch(e){} render(); }
function dtToday(){ return typeof hrToday === 'function' ? hrToday() : new Date().toISOString().slice(0, 10); }

/* ---------- money in Crores / Lakhs / Rupees ---------- */
const DT_UNITS = [['cr', 'Crores'], ['l', 'Lakhs'], ['rs', '₹']];
function dtMoney(v, unit){
  const n = Number(v) || 0, neg = n < 0 ? '−' : '', a = Math.abs(n);
  if(unit === 'cr') return neg + '₹' + (a / 1e7).toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2}) + ' Cr';
  if(unit === 'l') return neg + '₹' + (a / 1e5).toLocaleString('en-IN', {minimumFractionDigits: 2, maximumFractionDigits: 2}) + ' L';
  return neg + '₹' + Math.round(a).toLocaleString('en-IN');
}
function dtUnitToggle(key, cur, onchange){
  return `<div class="dt-seg" role="radiogroup">${DT_UNITS.map(([k, l])=>`<button type="button" role="radio" aria-checked="${cur === k}" class="${cur === k ? 'on' : ''}"
    onclick="${onchange || `dtState().unit['${key}']='${k}';render()`}${onchange ? `('${k}')` : ''}">${l}</button>`).join('')}</div>`;
}

/* ---------- charts: plain SVG in the theme's own colours ---------- */
const DT_COLORS = ['#164B5E', '#F25C2A', '#1E6B85', '#047857', '#B45309', '#6D28D9', '#0E7490', '#BE185D', '#C2410C', '#5F6B7A'];
function dtChart(o){
  /* o: {type:'bar'|'line'|'area'|'pie'|'donut'|'hbar', labels:[], series:[{name, values:[]}], fmt, h} */
  const fmt = o.fmt || (v=>String(Math.round(v)));
  const series = (o.series || []).filter(s=>s && s.values);
  if(!series.length || !(o.labels || []).length) return `<div class="dt-empty">Nothing recorded for this selection.</div>`;
  if(o.type === 'pie' || o.type === 'donut') return dtPie(o.labels, series[0].values, fmt, o.type === 'donut');
  if(o.type === 'hbar') return dtHBars(o.labels, series[0].values, fmt);
  const W = 1100, H = o.h || 260, L = 74, R = 14, T = 14, B = 46;
  const all = series.reduce((a, s)=>a.concat(s.values.map(v=>Number(v) || 0)), []);
  let max = Math.max(0, ...all), min = Math.min(0, ...all);
  if(max === min) max = min + 1;
  const span = max - min, pw = W - L - R, ph = H - T - B, n = o.labels.length;
  const y = v => T + ph - ((v - min) / span) * ph;
  const ticks = [0, .25, .5, .75, 1].map(f=>min + span * f);
  const step = n > 1 ? pw / (n - 1) : pw;
  const every = Math.max(1, Math.ceil(n / 12));
  let g = `<g class="dt-axis">${ticks.map(v=>`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" /><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${esc(fmt(v, true))}</text>`).join('')}</g>`;
  const xl = i => o.type === 'bar' ? L + (i + .5) * (pw / n) : L + (n > 1 ? i * step : pw / 2);
  g += `<g class="dt-xl">${o.labels.map((lb, i)=>i % every === 0 ? `<text x="${xl(i)}" y="${H - B + 16}" text-anchor="middle">${esc(lb)}</text>` : '').join('')}</g>`;
  if(o.type === 'bar'){
    const gw = pw / n, bw = Math.max(2, Math.min(38, gw * .78 / series.length));
    series.forEach((s, si)=>{
      const col = DT_COLORS[si % DT_COLORS.length];
      g += s.values.map((v, i)=>{ v = Number(v) || 0;
        const x = L + i * gw + (gw - bw * series.length) / 2 + si * bw, y0 = y(Math.max(0, v)), h = Math.abs(y(v) - y(0));
        return `<rect x="${x}" y="${y0}" width="${bw}" height="${Math.max(1, h)}" rx="3" fill="${col}"><title>${esc(s.name + ' · ' + o.labels[i] + ': ' + fmt(v))}</title></rect>`; }).join('');
    });
  } else {
    series.forEach((s, si)=>{
      const col = DT_COLORS[si % DT_COLORS.length];
      const pts = s.values.map((v, i)=>[xl(i), y(Number(v) || 0)]);
      const d = pts.map((p, i)=>(i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
      if(o.type === 'area') g += `<path d="${d} L ${pts[pts.length - 1][0].toFixed(1)} ${y(Math.max(0, min))} L ${pts[0][0].toFixed(1)} ${y(Math.max(0, min))} Z" fill="${col}" opacity=".14" />`;
      g += `<path d="${d}" fill="none" stroke="${col}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />`;
      g += pts.map((p, i)=>`<circle cx="${p[0]}" cy="${p[1]}" r="${n > 40 ? 0 : 3.2}" fill="#fff" stroke="${col}" stroke-width="2"><title>${esc(s.name + ' · ' + o.labels[i] + ': ' + fmt(s.values[i]))}</title></circle>`).join('');
    });
  }
  const legend = series.length > 1 ? `<div class="dt-legend">${series.map((s, i)=>`<span><i style="background:${DT_COLORS[i % DT_COLORS.length]}"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
  return `<svg class="dt-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img">${g}</svg>${legend}`;
}
function dtPie(labels, values, fmt, donut){
  const rows = labels.map((l, i)=>({l, v: Math.max(0, Number(values[i]) || 0)})).filter(r=>r.v > 0);
  const tot = rows.reduce((s, r)=>s + r.v, 0);
  if(!tot) return `<div class="dt-empty">Nothing recorded for this selection.</div>`;
  const R = 90, C = 110; let a = -Math.PI / 2;
  const arcs = rows.map((r, i)=>{
    const f = r.v / tot, a2 = a + f * Math.PI * 2, col = DT_COLORS[i % DT_COLORS.length];
    const p = (ang, rad) => [C + Math.cos(ang) * rad, C + Math.sin(ang) * rad];
    const [x1, y1] = p(a, R), [x2, y2] = p(a2, R), big = f > .5 ? 1 : 0;
    const path = f >= .9999 ? `M ${C} ${C - R} A ${R} ${R} 0 1 1 ${C - .01} ${C - R} Z` : `M ${C} ${C} L ${x1} ${y1} A ${R} ${R} 0 ${big} 1 ${x2} ${y2} Z`;
    a = a2;
    return `<path d="${path}" fill="${col}"><title>${esc(r.l + ': ' + fmt(r.v) + ' (' + (f * 100).toFixed(1) + '%)')}</title></path>`;
  }).join('');
  return `<div class="dt-pie"><svg viewBox="0 0 220 220" class="dt-pie-svg">${arcs}${donut ? `<circle cx="${C}" cy="${C}" r="52" fill="var(--card)" />` : ''}</svg>
    <div class="dt-pie-key">${rows.map((r, i)=>`<div><i style="background:${DT_COLORS[i % DT_COLORS.length]}"></i><span>${esc(r.l)}</span><b>${esc(fmt(r.v))}</b><em>${(r.v / tot * 100).toFixed(1)}%</em></div>`).join('')}</div></div>`;
}
function dtHBars(labels, values, fmt){
  const rows = labels.map((l, i)=>({l, v: Number(values[i]) || 0})).filter(r=>r.v);
  const max = Math.max(1, ...rows.map(r=>Math.abs(r.v)));
  if(!rows.length) return `<div class="dt-empty">Nothing recorded for this selection.</div>`;
  return `<div class="dt-hbars">${rows.slice(0, 12).map((r, i)=>`<div class="dt-hbar"><span class="dt-hbar-l" title="${esc(r.l)}">${esc(r.l)}</span>
    <span class="dt-hbar-t"><span style="width:${Math.max(2, Math.abs(r.v) / max * 100)}%;background:${DT_COLORS[i % DT_COLORS.length]}"></span></span><b>${esc(fmt(r.v))}</b></div>`).join('')}
    ${rows.length > 12 ? `<div class="small-note" style="margin:4px 0 0">and ${rows.length - 12} more</div>` : ''}</div>`;
}
function dtChartPicker(cur, onpick, kinds){
  const K = kinds || [['bar', 'Bar'], ['line', 'Line'], ['area', 'Area'], ['pie', 'Pie'], ['donut', 'Donut'], ['table', 'Table']];
  return `<div class="dt-seg dt-chartpick">${K.map(([k, l])=>`<button type="button" class="${cur === k ? 'on' : ''}" onclick="${onpick}('${k}')">${l}</button>`).join('')}</div>`;
}

/* ---------- shared: the clients and book this person may see, narrowed by the filters ---------- */
function dtClientDims(c){ return {branch: c.branch || '—', rm: typeof teamName === 'function' ? (teamName(c.rmName) || '—') : (c.rmName || '—')}; }
function dtPass(f, dims){
  return Object.keys(f).every(k=>!(f[k] || []).length || (dims[k] !== undefined && f[k].indexOf(dims[k]) >= 0) || dims[k] === undefined);
}
function dtOptions(rows, key){
  return Array.from(new Set(rows.map(r=>r[key]).filter(v=>v !== undefined && v !== null && v !== ''))).sort((a, b)=>String(a).localeCompare(String(b)));
}
function dtFilterBar(prefix, f, opts, keys){
  const lbl = {branch: 'Branch', rm: 'RM', product: 'Product', platform: 'Platform', source: 'Source'};
  return `<div class="dt-filters">${keys.map(k=>{
    const on = f[k] || [];
    return `<label class="dt-filter"><span>${lbl[k]}</span><select onchange="dtFilterPick('${prefix}','${k}',this.value)">
      <option value="">${on.length ? on.length + ' chosen' : 'All'}</option>${(opts[k] || []).map(v=>`<option value="${esc(v)}">${on.indexOf(v) >= 0 ? '✓ ' : ''}${esc(v)}</option>`).join('')}</select></label>`;
  }).join('')}${keys.some(k=>(f[k] || []).length) ? `<div class="dt-chips">${keys.map(k=>(f[k] || []).map(v=>`<span class="dt-chip">${lbl[k]}: ${esc(v)}
      <button type="button" aria-label="Remove" onclick="dtFilterPick('${prefix}','${k}','${jsq(v)}')">×</button></span>`).join('')).join('')}
      <button type="button" class="btn sm" onclick="dtFilterClear('${prefix}')">Clear filters</button></div>` : ''}</div>`;
}
function dtFilterPick(prefix, k, v){
  const st = dtState(), f = prefix === 'bi' ? st.bi.f : st.f;
  if(!v) return;
  const a = f[k] = f[k] || [];
  const i = a.indexOf(v); if(i >= 0) a.splice(i, 1); else a.push(v);
  render();
}
function dtFilterClear(prefix){ const st = dtState(), f = prefix === 'bi' ? st.bi.f : st.f; Object.keys(f).forEach(k=>{ f[k] = []; }); render(); }

/* =====================================================================
   HOME
   ===================================================================== */
const DT_QUOTES = [
  ['The secret of getting ahead is getting started.', 'Mark Twain'],
  ['Well done is better than well said.', 'Benjamin Franklin'],
  ['It always seems impossible until it is done.', 'Nelson Mandela'],
  ['Quality is not an act, it is a habit.', 'Aristotle'],
  ['The best time to plant a tree was 20 years ago. The second best time is now.', 'Proverb'],
  ['Small deeds done are better than great deeds planned.', 'Peter Marshall'],
  ['Someone is sitting in the shade today because someone planted a tree a long time ago.', 'Warren Buffett'],
  ['Do what you can, with what you have, where you are.', 'Theodore Roosevelt'],
  ['An investment in knowledge pays the best interest.', 'Benjamin Franklin'],
  ['Success is the sum of small efforts, repeated day in and day out.', 'Robert Collier'],
  ['The way to get started is to quit talking and begin doing.', 'Walt Disney'],
  ['Arise, awake, and stop not till the goal is reached.', 'Swami Vivekananda'],
  ['You must be the change you wish to see in the world.', 'Mahatma Gandhi'],
  ['Dream, dream, dream. Dreams transform into thoughts and thoughts result in action.', 'A. P. J. Abdul Kalam'],
  ['Discipline is the bridge between goals and accomplishment.', 'Jim Rohn'],
  ['What gets measured gets managed.', 'Peter Drucker'],
  ['The client’s trust is earned in drops and lost in buckets.', 'Proverb'],
  ['Excellence is never an accident.', 'Aristotle'],
  ['Act as if what you do makes a difference. It does.', 'William James'],
  ['Opportunities don’t happen. You create them.', 'Chris Grosser'],
  ['Patience is a key element of success.', 'Bill Gates'],
  ['The harder I work, the luckier I get.', 'Samuel Goldwyn'],
  ['Wealth is the ability to fully experience life.', 'Henry David Thoreau'],
  ['Start where you are. Use what you have. Do what you can.', 'Arthur Ashe'],
  ['If you want to go fast, go alone. If you want to go far, go together.', 'Proverb'],
  ['A goal without a plan is just a wish.', 'Antoine de Saint-Exupéry'],
  ['Believe you can and you are halfway there.', 'Theodore Roosevelt'],
  ['Courage is grace under pressure.', 'Ernest Hemingway'],
  ['Every accomplishment starts with the decision to try.', 'Proverb'],
  ['Compound interest is the eighth wonder of the world.', 'Attributed to Albert Einstein'],
  ['Your attitude, not your aptitude, will determine your altitude.', 'Zig Ziglar'],
];
const DT_REMINDERS = [
  'Run your desk like it is your own business: every client you serve well is a client for life.',
  'Spot one process you can make faster today — and tell your manager how.',
  'Own the outcome, not just the task: close every loop you open.',
  'Think like an owner: what would you change if this branch were yours?',
  'One new idea a week: write it down, test it small, share what you learn.',
];
const DT_UPD_CATS = ['Organization', 'Regulatory', 'Compliance', 'Product', 'AMC'];
function dtHomeCfg(){ const h = (DB.config || {}).dashHome || {}; return {quotes: h.quotes || [], reminders: h.reminders || [], updates: h.updates || [], quotesOnly: !!h.quotesOnly}; }
function dtDayIndex(n){ const d = dtToday(); return n ? (Number(d.replace(/-/g, '')) % n) : 0; }
/* (31-12-2026) "how to change the quote every day according to us". The day's quote, in this order:
   1. a quote the firm set for today's date ("Change quote" on the banner → For a date);
   2. otherwise one from the firm's own list, turning daily — with BOSS's list as well, unless "Show only our quotes";
   the same quote for everybody all day. */
function dtQuote(){
  const h = dtHomeCfg(), today = dtToday();
  const dated = h.quotes.find(q=>q && q.text && q.date === today);
  if(dated) return [dated.text, dated.by || ''];
  const own = h.quotes.filter(q=>q && q.text && !q.date).map(q=>[q.text, q.by || '']);
  const all = h.quotesOnly && own.length ? own : own.concat(DT_QUOTES);
  return all[dtDayIndex(all.length)];
}
function dtReminder(){
  const own = dtHomeCfg().reminders.filter(Boolean);
  const all = own.length ? own : DT_REMINDERS;
  return all[dtDayIndex(all.length)];
}
function dtMayEditHome(){
  const u = typeof me === 'function' ? me() : null;
  return !!(isAdmin() || (u && u.adminFlags && (u.adminFlags.manageModuleSettings || u.adminFlags.manageUsers || u.adminFlags.managePermissions)));
}
function dtMd(d){ return /^\d{4}-\d{2}-\d{2}/.test(String(d || '')) ? String(d).slice(5, 10) : ''; }
function dtCelebrations(){
  const today = dtToday(), md = today.slice(5), y = Number(today.slice(0, 4));
  const bday = [], anniv = [];
  (DB.team || []).filter(t=>t && !t.deletedAt && isMemberActive(t)).forEach(t=>{
    if(dtMd(t.dob) === md) bday.push({name: t.name, who: 'Team', sub: t.designation || t.role || '', id: t.id, kind: 'team'});
    if(dtMd(t.anniversaryDate) === md) anniv.push({name: t.name, who: 'Team', sub: 'Wedding anniversary', id: t.id, kind: 'team'});
    if(dtMd(t.dateOfJoining) === md && Number(String(t.dateOfJoining).slice(0, 4)) < y){
      const n = y - Number(String(t.dateOfJoining).slice(0, 4));
      anniv.push({name: t.name, who: 'Team', sub: n + ' year' + (n === 1 ? '' : 's') + ' with us', id: t.id, kind: 'team'});
    }
  });
  (typeof mdClients === 'function' ? mdClients() : []).forEach(c=>{
    if(dtMd(c.dob) === md) bday.push({name: c.cmsName, who: 'Samurai', sub: typeof teamName === 'function' && c.rmName ? 'RM: ' + teamName(c.rmName) : '', id: c.id, kind: 'client'});
    if(dtMd(c.anniversaryDate) === md) anniv.push({name: c.cmsName, who: 'Samurai', sub: 'Wedding anniversary', id: c.id, kind: 'client'});
  });
  return {bday, anniv};
}
/* (01-01-2027) The cards show the first 12; the count and "View all" open every one, and each name opens the
   client (CMS) or the team member's profile. */
function dtCelOpen(kind, id){
  if(typeof closeModal === 'function') closeModal();
  if(kind === 'client') navigate('cms', id);
  else if(typeof openUserProfile === 'function') openUserProfile(id);
}
function dtCelAll(k){
  const L = dtCelebrations()[k] || [];
  const title = k === 'bday' ? '🎂 Today’s Birthdays' : '🎊 Today’s Anniversaries';
  window._dtCelK = k; window._dtCelQ = ''; window._dtCelW = '';
  const nC = L.filter(x=>x.kind === 'client').length, nT = L.length - nC;
  openModal(title + ' (' + L.length + ')', `
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:8px"><input id="dtCelQ" placeholder="Search name or RM" oninput="window._dtCelQ=this.value; dtCelPaint()" style="flex:1;min-width:180px">
      <div class="dt-seg" id="dtCelW"><button type="button" class="on" data-w="" onclick="window._dtCelW=''; dtCelPaint()">All ${L.length}</button><button type="button" data-w="client" onclick="window._dtCelW='client'; dtCelPaint()">Clients ${nC}</button><button type="button" data-w="team" onclick="window._dtCelW='team'; dtCelPaint()">Team ${nT}</button></div></div>
    <div id="dtCelList"></div>`, `<button class="btn" onclick="closeModal()">Close</button>`);
  dtCelPaint();
}
function dtCelPaint(){
  const box = document.getElementById('dtCelList'); if(!box) return;
  const q = String(window._dtCelQ || '').trim().toLowerCase(), w = window._dtCelW || '';
  const L = (dtCelebrations()[window._dtCelK] || []).filter(x=>(!w || x.kind === w) && (!q || [x.name, x.sub, x.who].join(' ').toLowerCase().indexOf(q) >= 0))
    .sort((a, b)=>String(a.name || '').localeCompare(String(b.name || '')));
  document.querySelectorAll('#dtCelW button').forEach(b=>b.classList.toggle('on', (b.dataset.w || '') === w));
  box.innerHTML = L.length ? `<div class="dt-people">${L.map(x=>`<div class="dt-person" role="button" tabindex="0" onclick="dtCelOpen('${x.kind}','${jsq(x.id)}')"><span class="dt-avatar">${esc(String(x.name || '?').trim().charAt(0).toUpperCase())}</span>
    <div><b>${esc(x.name || '')}</b><div class="small-note" style="margin:0">${esc([x.who, x.sub].filter(Boolean).join(' · '))}</div></div></div>`).join('')}</div>` : '<div class="dt-empty">Nobody matches.</div>';
}
function dtActionables(){
  const today = dtToday(), week = addInterval(today, 7, 'Days'), out = [];
  const mineTasks = (DB.tasks || []).filter(t=>t && !t.deletedAt && t.assignTo === currentUser && t.overallStatus !== 'Completed' && t.overallStatus !== 'Cancelled');
  const overdue = mineTasks.filter(t=>t.dueDate && t.dueDate < today).length;
  const dueToday = mineTasks.filter(t=>t.dueDate === today).length;
  if(overdue) out.push({n: overdue, label: 'Overdue tasks', tone: 'danger', go: "navigate('dst')"});
  if(dueToday) out.push({n: dueToday, label: 'Tasks due today', tone: 'warn', go: "navigate('dst')"});
  const dels = (DB.deleteRequests || []).filter(q=>q && q.status === 'Pending' && (q.approvers || []).indexOf(currentUser) >= 0).length;
  if(dels) out.push({n: dels, label: 'Delete requests to decide', tone: 'warn', go: "navigate('deleterequests')"});
  const leaves = (DB.hrLeave || []).filter(l=>l && l.status === 'Pending' && l.approverId === currentUser).length;
  if(leaves) out.push({n: leaves, label: 'Leave requests to approve', tone: 'info', go: "navigate('approvals')"});
  const reviews = (DB.reviews || []).filter(r=>r && !r.deletedAt && r.meetingDate >= today && r.meetingDate <= week
    && (recById(DB.clients, r.clientId) || {}).rmName === currentUser).length;
  if(reviews) out.push({n: reviews, label: 'Reviews in the next 7 days', tone: 'info', go: "navigate('rms')"});
  if(typeof ccVisible === 'function' && typeof ccStatus === 'function'){
    const cc = ccVisible().filter(t=>t.assignTo === currentUser && ccStatus(t) !== 'Completed');
    const ccOver = cc.filter(t=>ccStatus(t) === 'Overdue').length;
    if(cc.length) out.push({n: cc.length, label: 'Compliance tasks open' + (ccOver ? ' (' + ccOver + ' overdue)' : ''), tone: ccOver ? 'danger' : 'info', go: "navigate('compliance')"});
  }
  const calls = (DB.callEntries || []).filter(c=>c && !c.deletedAt && c.followUpDate && c.followUpDate <= today && c.createdBy === currentUser && !c.followUpDone).length;
  if(calls) out.push({n: calls, label: 'Call follow-ups due', tone: 'warn', go: "navigate('calls')"});
  return out;
}
/* PERFORMANCE TRACKER ON HOME (01-01-2027) — "attach the performance tracker from hr performance tracker module for
   data". The card is the HR › Performance Tracker for the person signed in (ptOf, performance-tracker.js — the
   incentive rules in Setup, nothing calculated here): method, overall score, EP / points achieved against the
   target, the incentive so far, each parameter with its completion, and last month beside it. It used to draw
   only a month's parameter rows, so early in a month (none yet) it said "No targets set" though the tracker had
   the person's method, target and last month. Clicking it opens the tracker. */
function dtPrevMonth(m){ const y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)); return mo === 1 ? (y - 1) + '-12' : y + '-' + String(mo - 1).padStart(2, '0'); }
function dtMonthLabel(m){ try { return typeof incMonthLabel === 'function' ? incMonthLabel(m) : m; } catch(e){ return m; } }
/* the card's own Month | Year filter (01-01-2027): kept for this page only */
function dtPerfState(){ return window._dtPerf = window._dtPerf || {mode: 'month', month: '', year: ''}; }
function dtPerfSet(k, v){ const st = dtPerfState(); st[k] = v; if(k === 'mode' && v === 'year' && !st.year) st.year = (st.month || dtToday()).slice(0, 4); render(); }
function dtPerfData(){
  if(typeof ptOf !== 'function') return null;
  const st = dtPerfState();
  if(st.mode === 'year' && typeof ptYear === 'function'){
    const year = st.year || dtToday().slice(0, 4);
    let p = null, last = null;
    try { p = ptYear(currentUser, year); } catch(e){ p = null; }
    try { last = ptYear(currentUser, String(Number(year) - 1)); } catch(e){ last = null; }
    if(last && !last.months.length) last = null;
    return p ? {p, last, month: year, year: true, lastLabel: String(Number(year) - 1)} : null;
  }
  const month = st.month || dtToday().slice(0, 7);
  let p = null, last = null;
  try { p = ptOf(currentUser, month); } catch(e){ p = null; }
  try { last = ptOf(currentUser, dtPrevMonth(month)); } catch(e){ last = null; }
  return p ? {p, last, month, lastLabel: dtMonthLabel(dtPrevMonth(month))} : null;
}
function dtPerfHtml(){
  const d = dtPerfData();
  if(!d) return `<div class="dt-empty">The Performance Tracker is not available.</div>`;
  const {p, last, month} = d;
  const periodLbl = d.year ? month : dtMonthLabel(month);
  const n = v => v === null || v === undefined || !isFinite(v) ? null : Number(v);
  const pct = v => n(v) === null ? '—' : Math.round(v) + '%';
  const tone = v => n(v) === null ? '' : v >= 100 ? 'ok' : v >= 60 ? 'warn' : 'danger';
  const method = typeof incCategoryLabel === 'function' ? incCategoryLabel(p.kind) : p.kind;
  const achievedLbl = p.kind === 'nonSales' ? 'Points earned' : 'EP achieved';
  const val = v => n(v) === null ? '—' : (Math.round(v * 100) / 100).toLocaleString('en-IN');
  const open = typeof hrModuleOpen !== 'function' || hrModuleOpen('hrperformance');
  const rows = (p.rows || []).slice(0, 6);
  const lastHas = last && ((last.rows || []).length || n(last.score) !== null || n(last.incentive));
  return `<div class="dt-perf" id="dtPerf" ${open ? `role="button" tabindex="0" onclick="if(!event.target.closest('a,button')) navigate('hrperformance')"` : ''}>
    <div class="dt-perf-head"><span class="badge info">${esc(method)}</span><span class="small-note" style="margin:0">${esc(p.status || '')}</span></div>
    <div class="dt-perf-kpis">
      <div><b class="${tone(p.score)}">${pct(p.score)}</b><span>Overall score</span></div>
      <div><b>${val(p.achieved)}</b><span>${achievedLbl}</span></div>
      <div><b>${p.target ? esc(money(p.target)) : '—'}</b><span>${p.kind === 'nonSales' ? 'Target' : 'EP target'}</span></div>
      <div><b class="ok">${n(p.incentive) === null ? '—' : esc(money(p.incentive))}</b><span>Incentive</span></div>
    </div>
    ${rows.length ? rows.map(r=>{ const c = n(r.completion) === null ? null : Math.max(0, Math.min(100, r.completion));
      return `<div class="dt-perf-row" title="${esc(r.label)}: ${esc(val(r.achievement))}${r.target ? ' of ' + esc(val(r.target)) : ''}"><span>${esc(r.label)}</span><span class="dt-perf-bar"><span style="width:${c === null ? 0 : c}%"></span></span><b>${c === null ? val(r.achievement) : Math.round(r.completion) + '%'}</b></div>`; }).join('')
      : `<div class="small-note" style="margin:4px 0">Nothing counted yet in ${esc(periodLbl)} — it fills in as your work is recorded.</div>`}
    ${(p.rows || []).length > rows.length ? `<div class="small-note" style="margin:2px 0 0">+ ${(p.rows || []).length - rows.length} more parameter(s)</div>` : ''}
    ${p.note ? `<div class="small-note" style="margin:6px 0 0">${esc(p.note)}</div>` : ''}
    ${d.year && p.months && p.months.length ? `<div class="dt-perf-mom">${p.months.map(m=>{ const sc = n(m.score); const h = sc === null ? 4 : Math.max(4, Math.min(100, sc));
      return `<span title="${esc(dtMonthLabel(m.month))}: ${sc === null ? 'no score' : Math.round(sc) + '%'} · ${esc(val(m.achieved))} ${p.kind === 'nonSales' ? 'points' : 'EP'}${n(m.incentive) === null ? '' : ' · ' + esc(money(m.incentive))}" onclick="event.stopPropagation(); dtPerfState().mode='month'; dtPerfSet('month','${m.month}')"><i style="height:${h}%" class="${tone(sc)}"></i><em>${esc(dtMonthLabel(m.month).slice(0, 3))}</em></span>`; }).join('')}</div>` : ''}
    ${lastHas ? `<div class="dt-perf-last">${d.year ? 'Last year' : 'Last month'} (${esc(d.lastLabel)}): <b>${pct(last.score)}</b> score · <b>${val(last.achieved)}</b> ${p.kind === 'nonSales' ? 'points' : 'EP'} · incentive <b>${n(last.incentive) === null ? '—' : esc(money(last.incentive))}</b></div>` : ''}
    ${open ? `<a href="javascript:void(0)" class="cell-link dt-more" onclick="navigate('hrperformance')">Open Performance Tracker ›</a>` : ''}</div>`;
}
function dtHome(){
  const [q, by] = dtQuote(), rem = dtReminder(), today = dtToday();
  const work = typeof djtWork === 'function' ? djtWork(today, currentUser).filter(w=>!w.cancelled) : [];
  const acts = dtActionables(), cel = dtCelebrations(), st = dtState();
  const ups = dtHomeCfg().updates.filter(u=>u && (!u.until || u.until >= today)).sort((a, b)=>String(b.date || '').localeCompare(String(a.date || '')));
  const shown = ups.filter(u=>!st.upd || u.cat === st.upd);
  const person = (x)=>`<div class="dt-person" role="button" tabindex="0" title="Open ${esc(x.name || '')}" onclick="dtCelOpen('${x.kind}','${jsq(x.id)}')"><span class="dt-avatar">${esc(String(x.name || '?').trim().charAt(0).toUpperCase())}</span>
    <div><b>${esc(x.name || '')}</b><div class="small-note" style="margin:0">${esc([x.who, x.sub].filter(Boolean).join(' · '))}</div></div></div>`;
  return `<div class="dt-home">
    <div class="dt-banner dt-quote"><div class="dt-banner-k">💡 Daily Inspirational Quote</div><div class="dt-quote-t">“${esc(q)}”</div>${by ? `<div class="dt-quote-by">— ${esc(by)}</div>` : ''}
      ${dtMaySetQuote() ? `<button type="button" class="btn sm dt-edit dt-edit-quote" onclick="dtQuoteEdit()">✎ Change quote</button>` : ''}</div>
    <div class="dt-banner dt-remind"><div class="dt-banner-k">🚀 Intrapreneurship Reminder</div><div>${esc(rem)}</div>
      ${dtMayEditHome() ? `<button type="button" class="btn sm dt-edit" onclick="dtEditHome()">✎ Change reminders</button>` : ''}</div>
    <div class="dt-home-grid">
      <div class="card dt-card"><div class="dt-card-h"><h3>📝 Today’s Work (DJT)</h3><a href="javascript:void(0)" class="cell-link" onclick="navigate('djt')">Open DJT ›</a></div>
        ${work.length ? `<ol class="dt-work">${work.slice(0, 8).map(w=>`<li class="${w.done ? 'done' : ''}" ${w.open ? `role="button" tabindex="0" onclick="${esc(w.open)}"` : ''}>
          <span class="dt-work-t">${esc(w.title || '')}</span><span class="dt-work-m">${esc([w.time, w.source].filter(Boolean).join(' · '))}</span>
          <span class="badge ${w.done ? 'ok' : 'muted'}">${esc(w.done ? 'Done' : (w.status || 'Open'))}</span></li>`).join('')}</ol>
          ${work.length > 8 ? `<div class="small-note">and ${work.length - 8} more in your DJT</div>` : ''}` : `<div class="dt-empty">Nothing planned for today yet.</div>`}</div>
      <div class="card dt-card"><div class="dt-card-h"><h3>✅ Actionables</h3></div>
        ${acts.length ? `<div class="dt-acts">${acts.map(a=>`<div class="dt-act" role="button" tabindex="0" onclick="${a.go}"><b class="dt-act-n ${a.tone}">${a.n}</b><span>${esc(a.label)}</span><span class="dt-act-go">›</span></div>`).join('')}</div>`
          : `<div class="dt-empty">You are all caught up. 🎉</div>`}</div>
      <div class="card dt-card"><div class="dt-card-h"><h3>🎯 Performance Tracker</h3>${typeof ptPeriodHtml === 'function' ? ptPeriodHtml({mode: dtPerfState().mode, month: dtPerfState().month || dtToday().slice(0, 7), year: dtPerfState().year || dtToday().slice(0, 4)}, 'dtPerfSet', 'dtPerf') : `<span class="small-note" style="margin:0">${esc(dtMonthLabel(dtToday().slice(0, 7)))}</span>`}</div>${dtPerfHtml()}</div>
      <div class="card dt-card dt-updates"><div class="dt-card-h"><h3>📣 Updates</h3>${dtMayEditHome() ? `<button type="button" class="btn sm" onclick="dtUpdateForm()">+ Post</button>` : ''}</div>
        <div class="dt-seg dt-upd-tabs"><button type="button" class="${!st.upd ? 'on' : ''}" onclick="dtState().upd='';render()">All</button>${DT_UPD_CATS.map(c=>`<button type="button" class="${st.upd === c ? 'on' : ''}" onclick="dtState().upd='${c}';render()">${c} <small>${ups.filter(u=>u.cat === c).length}</small></button>`).join('')}</div>
        ${shown.length ? `<div class="dt-upd-list">${shown.slice(0, 6).map(u=>`<div class="dt-upd"><span class="badge info">${esc(u.cat)}</span> <b>${esc(u.title || '')}</b>
          <div class="small-note" style="margin:2px 0 0">${esc(u.text || '')}</div><div class="dt-upd-m">${esc(fmtDate(u.date))}${u.by ? ' · ' + esc(teamName(u.by)) : ''}
          ${dtMayEditHome() ? ` · <a href="javascript:void(0)" class="cell-link" onclick="dtUpdateRemove('${jsq(u.id)}')">Remove</a>` : ''}</div></div>`).join('')}</div>`
          : `<div class="dt-empty">No ${st.upd ? esc(st.upd) + ' ' : ''}updates right now.</div>`}</div>
    </div>
    <div class="dt-celebrate">
      ${[['bday', '🎂 Today’s Birthdays', 'No birthdays today.'], ['anniv', '🎊 Today’s Anniversaries', 'No anniversaries today.']].map(([k, h, none])=>{
        const L = cel[k];
        return `<div class="card dt-card" id="dtCel_${k}"><div class="dt-card-h"><h3>${h}</h3>${L.length ? `<button type="button" class="badge muted dt-cel-n" title="See all ${L.length}" onclick="dtCelAll('${k}')">${L.length}</button>` : '<span class="badge muted">0</span>'}</div>
        ${L.length ? `<div class="dt-people">${L.slice(0, 12).map(person).join('')}</div>
          ${L.length > 12 ? `<a href="javascript:void(0)" class="cell-link dt-more dt-cel-all" onclick="dtCelAll('${k}')">View all ${L.length} ›</a>` : ''}` : `<div class="dt-empty">${none}</div>`}</div>`; }).join('')}
    </div></div>`;
}
async function dtSaveHome(mut, what){
  if(!dtMayEditHome()){ alert('Only an administrator, or someone who manages module settings, can change this.'); return false; }
  const was = DB.config.dashHome ? JSON.parse(JSON.stringify(DB.config.dashHome)) : null;
  const h = DB.config.dashHome = Object.assign({quotes: [], reminders: [], updates: []}, DB.config.dashHome || {});
  mut(h);
  if(await save('config') === false){ DB.config.dashHome = was; return false; }
  if(typeof logAudit === 'function') await logAudit('Dashboard', 'dashHome', what, []);
  render();
  return true;
}
function dtUpdateForm(){
  openModal('Post an update', `
    <div class="field"><label>Category<span class="req">*</span></label><select id="f_dtUpdCat">${DT_UPD_CATS.map(c=>`<option>${c}</option>`).join('')}</select></div>
    <div class="field"><label>Title<span class="req">*</span></label><input id="f_dtUpdTitle" maxlength="140"></div>
    <div class="field"><label>Details</label><textarea id="f_dtUpdText" rows="4" maxlength="1200"></textarea></div>
    <div class="field"><label>Show until (optional)</label><input type="date" id="f_dtUpdUntil" min="${esc(dtToday())}"></div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="dtUpdateSave()">Post</button>`);
}
async function dtUpdateSave(values){
  const v = values || {cat: document.getElementById('f_dtUpdCat').value, title: document.getElementById('f_dtUpdTitle').value.trim(),
    text: document.getElementById('f_dtUpdText').value.trim(), until: document.getElementById('f_dtUpdUntil').value};
  if(!v.title){ alert('Give the update a title.'); return false; }
  if(DT_UPD_CATS.indexOf(v.cat) < 0) v.cat = 'Organization';
  const row = {id: uid('UPD'), cat: v.cat, title: v.title, text: v.text || '', until: v.until || '', date: dtToday(), at: new Date().toISOString(), by: currentUser};
  const ok = await dtSaveHome(h=>{ h.updates = [row].concat(h.updates || []).slice(0, 200); }, 'Update posted: ' + v.cat + ' — ' + v.title);
  if(ok && !values) closeModal();
  return ok;
}
async function dtUpdateRemove(id){
  if(!confirm('Remove this update from the dashboard?')) return;
  await dtSaveHome(h=>{ h.updates = (h.updates || []).filter(u=>u.id !== id); }, 'Update removed');
}
function dtEditHome(){
  const h = dtHomeCfg();
  openModal('Intrapreneurship reminders', `
    <div class="small-note" style="margin:0 0 8px">One a day is shown, the same for everybody, turning daily. Leave it blank to use BOSS’s own.</div>
    <div class="field"><label>Reminders — one per line</label><textarea id="f_dtRem" rows="7">${esc(h.reminders.join('\n'))}</textarea></div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="dtEditHomeSave()">Save</button>`);
}
async function dtEditHomeSave(){
  const rem = String(document.getElementById('f_dtRem').value || '').split(/\n/).map(s=>s.trim()).filter(Boolean).slice(0, 200);
  if(await dtSaveHome(h=>{ h.reminders = rem; }, 'Intrapreneurship reminders changed')) closeModal();
}
/* ---- the quote, chosen by the firm (31-12-2026) ---- */
function dtQuoteLine(q){ return q.text + (q.by ? ' — ' + q.by : ''); }
function dtQuoteParse(l){ const m = /^(.*?)\s+[—–-]\s+([^—–-]+)$/.exec(l); return m ? {text: m[1].replace(/^[“"]|[”"]$/g, '').trim(), by: m[2].trim()} : {text: l.replace(/^[“"]|[”"]$/g, '').trim(), by: ''}; }
/* the quote is set by an admin (asked 31-12-2026: "admin can set it") */
function dtMaySetQuote(){ return isAdmin(); }
function dtQuoteEdit(){
  if(!dtMaySetQuote()){ alert('Only an admin can change the quote.'); return; }
  const h = dtHomeCfg(), today = dtToday();
  const dated = h.quotes.filter(q=>q && q.date && q.date >= today).sort((a, b)=>a.date.localeCompare(b.date));
  const own = h.quotes.filter(q=>q && q.text && !q.date);
  openModal('Daily Inspirational Quote', `
    <div class="small-note" style="margin:0 0 10px">The same quote is shown to everybody for the whole day. A quote set for a date is shown on that date;
      on other days one from your list is shown, turning daily${h.quotesOnly ? '' : ', together with BOSS’s own list'}.</div>
    <div class="section-title" style="margin:0 0 6px">For a date</div>
    <div class="field-grid">
      <div class="field"><label>Date</label><input type="date" id="f_dtQDate" value="${esc(today)}" min="${esc(today)}"></div>
      <div class="field"><label>Author (optional)</label><input id="f_dtQBy" maxlength="80"></div>
    </div>
    <div class="field"><label>Quote</label><textarea id="f_dtQText" rows="2" maxlength="400" placeholder="Type the quote for that day"></textarea></div>
    <button class="btn primary sm" onclick="dtQuoteSaveDated()">Set for that date</button>
    ${dated.length ? `<div class="table-wrap" style="margin-top:10px"><table id="dtQDated"><tbody>${dated.map(q=>`<tr><td style="white-space:nowrap"><b>${esc(fmtDate(q.date))}</b>${q.date === today ? ' <span class="badge ok">Today</span>' : ''}</td>
      <td>“${esc(q.text)}”${q.by ? ' <span class="small-note" style="display:inline;margin:0">— ' + esc(q.by) + '</span>' : ''}</td>
      <td><a href="javascript:void(0)" class="cell-link" onclick="dtQuoteRemoveDated('${jsq(q.date)}')">Remove</a></td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="section-title" style="margin:16px 0 6px">Our list — turning daily</div>
    <div class="field"><label>One per line: quote — author</label><textarea id="f_dtQList" rows="6" placeholder="Well done is better than well said. — Benjamin Franklin">${esc(own.map(dtQuoteLine).join('\n'))}</textarea></div>
    <label class="row" style="gap:8px;align-items:center;font-size:13px"><input type="checkbox" id="f_dtQOnly" style="width:auto" ${h.quotesOnly ? 'checked' : ''}> Show only our quotes (not BOSS’s own list)</label>`,
    `<button class="btn" onclick="closeModal()">Close</button><button class="btn primary" onclick="dtQuoteSaveList()">Save our list</button>`, {wide: true});
}
/* values: {date, text, by} — the form's, or given (tests). One quote per date; setting a date again replaces it. */
async function dtQuoteSaveDated(values){
  if(!dtMaySetQuote()){ alert('Only an admin can change the quote.'); return false; }
  const g = id => (document.getElementById(id) || {}).value || '';
  const v = values || {date: g('f_dtQDate'), text: g('f_dtQText').trim(), by: g('f_dtQBy').trim()};
  if(!/^\d{4}-\d{2}-\d{2}$/.test(v.date || '')){ alert('Choose the date.'); return false; }
  if(!String(v.text || '').trim()){ alert('Type the quote.'); return false; }
  const row = {text: String(v.text).trim().replace(/^[“"]|[”"]$/g, ''), by: String(v.by || '').trim(), date: v.date, at: new Date().toISOString(), setBy: currentUser};
  const ok = await dtSaveHome(h=>{ h.quotes = (h.quotes || []).filter(q=>!(q && q.date === v.date)).concat([row]); }, 'Quote set for ' + v.date + ': ' + row.text);
  if(ok && !values) dtQuoteEdit();
  return ok;
}
async function dtQuoteRemoveDated(date){
  if(!dtMaySetQuote()) return;
  const ok = await dtSaveHome(h=>{ h.quotes = (h.quotes || []).filter(q=>!(q && q.date === date)); }, 'Quote for ' + date + ' removed');
  if(ok) dtQuoteEdit();
}
async function dtQuoteSaveList(values){
  if(!dtMaySetQuote()){ alert('Only an admin can change the quote.'); return false; }
  const lines = values ? values.lines : String((document.getElementById('f_dtQList') || {}).value || '').split(/\n/);
  const only = values ? !!values.only : !!(document.getElementById('f_dtQOnly') || {}).checked;
  const list = lines.map(s=>String(s).trim()).filter(Boolean).slice(0, 365).map(dtQuoteParse).filter(q=>q.text);
  if(only && !list.length){ alert('Add at least one quote to show only your own.'); return false; }
  const ok = await dtSaveHome(h=>{ h.quotes = (h.quotes || []).filter(q=>q && q.date).concat(list); h.quotesOnly = only; },
    'Quote list changed (' + list.length + (only ? ', only ours' : ', with BOSS’s') + ')');
  if(ok && !values) closeModal();
  return ok;
}

/* =====================================================================
   OVERVIEW
   ===================================================================== */
const DT_INS_FREQ = {monthly: 12, quarterly: 4, 'half-yearly': 2, 'half yearly': 2, halfyearly: 2, 'semi-annual': 2, yearly: 1, annual: 1, annually: 1, single: 1};
function dtAnnualPremium(p){
  const amt = numVal(p.premiumAmount);
  const f = DT_INS_FREQ[String(p.premiumFrequency || '').trim().toLowerCase()] || 1;
  return amt * f;
}
function dtOverviewData(){
  const st = dtState(), f = st.f;
  const clients = mdClients();
  const byId = new Map(clients.map(c=>[c.id, c]));
  const book = mdBookRows().map(r=>Object.assign({}, r, {branch: r.branch || '—', rm: r.rm || '—', product: r.product || '—', platform: r.platform || '—'}));
  const opts = {branch: dtOptions(book.concat(clients.map(c=>Object.assign({}, dtClientDims(c)))), 'branch'), rm: dtOptions(book, 'rm'),
    product: dtOptions(book, 'product'), platform: dtOptions(book, 'platform')};
  const rows = book.filter(r=>dtPass(f, {branch: r.branch, rm: r.rm, product: r.product, platform: r.platform}));
  const cl = clients.filter(c=>dtPass({branch: f.branch, rm: f.rm}, dtClientDims(c)));
  const held = new Set(rows.filter(r=>r.aum > 0 || r.sip > 0).map(r=>r.clientId));
  const narrowedByBook = (f.product || []).length || (f.platform || []).length;
  const samuraiAll = narrowedByBook ? cl.filter(c=>held.has(c.id)) : cl;
  const active = samuraiAll.filter(c=>held.has(c.id));
  let pols = typeof caAllPolicies === 'function' ? caAllPolicies() : [];
  pols = pols.filter(p=>p.clientId ? byId.has(p.clientId) : isAdmin())
    .filter(p=>(typeof caInsStatus === 'function' ? caInsStatus(p) : (p.status || 'Active')) === 'Active')
    .map(p=>{ const c = byId.get(p.clientId) || {}; const d = dtClientDims(c);
      return Object.assign({}, p, {_book: typeof caInsCategoryOf === 'function' ? caInsCategoryOf(p.category) : (p.category || ''),
        _insurer: p.provider || '—', _type: p.subType || p.planName || p.category || '—', _branch: d.branch, _rm: d.rm,
        _source: p._src === 'register' ? 'Insurance register' : 'CMS onboarding', _val: dtAnnualPremium(p)}); })
    .filter(p=>dtPass({branch: f.branch, rm: f.rm}, {branch: p._branch, rm: p._rm}));
  return {rows, opts, samuraiAll, active, pols};
}
function dtCutButtons(key, cuts, cur){
  return `<div class="dt-cuts">${cuts.map(([k, l])=>`<button type="button" class="${cur === k ? 'on' : ''}" onclick="dtState().cut['${key}']='${cur === k ? '' : k}';render()">${l}</button>`).join('')}</div>`;
}
function dtCardChart(key, labels, values, fmt){
  const st = dtState(), kind = st.chart[key] || 'hbar';
  return `<div class="dt-cardchart">${dtChartPicker(kind, `(k=>{dtState().chart['${key}']=k;render()})`, [['hbar', 'Bars'], ['pie', 'Pie'], ['donut', 'Donut']])}
    ${dtChart({type: kind, labels, series: [{name: '', values}], fmt})}</div>`;
}
function dtGroup(rows, keyOf, valOf){
  const m = new Map();
  rows.forEach(r=>{ const k = String(keyOf(r) || '—'); m.set(k, (m.get(k) || 0) + valOf(r)); });
  return Array.from(m.entries()).filter(([, v])=>v).sort((a, b)=>b[1] - a[1]);
}
function dtMoneyCard(key, title, icon, total, rows, valOf, cuts, note){
  const st = dtState(), unit = st.unit[key] || (['life', 'health', 'general'].indexOf(key) >= 0 ? 'l' : 'cr'), cut = st.cut[key] || '';
  const fmt = v => dtMoney(v, unit);
  const g = cut ? dtGroup(rows, r=>r[(cuts.find(c=>c[0] === cut) || [])[2] || cut], valOf) : [];
  return `<div class="card dt-ov ${cut ? 'open' : ''}" id="dtCard_${key}"><div class="dt-ov-h"><span class="dt-ov-i">${icon}</span><h3>${esc(title)}</h3></div>
    ${dtUnitToggle(key, unit)}
    <div class="dt-ov-v">${esc(fmt(total))}</div>${note ? `<div class="small-note dt-ov-note">${esc(note)}</div>` : ''}
    ${dtCutButtons(key, cuts, cut)}
    ${cut ? dtCardChart(key, g.map(x=>x[0]), g.map(x=>x[1]), fmt) : ''}</div>`;
}
function dtSamuraiCard(d){
  const st = dtState(), mode = st.samurai || 'total', cut = st.cut.samurai || '';
  const set = mode === 'active' ? d.active : mode === 'non' ? d.samuraiAll.filter(c=>d.active.indexOf(c) < 0) : d.samuraiAll;
  const ids = new Set(set.map(c=>c.id));
  let g = [];
  if(cut){
    const key = {product: 'product', asset: 'asset', platform: 'platform'}[cut];
    const by = new Map();
    d.rows.filter(r=>ids.has(r.clientId) && (r.aum || r.sip)).forEach(r=>{ const k = r[key] || '—'; if(!by.has(k)) by.set(k, new Set()); by.get(k).add(r.clientId); });
    g = Array.from(by.entries()).map(([k, s])=>[k, s.size]).sort((a, b)=>b[1] - a[1]);
  }
  return `<div class="card dt-ov ${cut ? 'open' : ''}" id="dtCard_samurai"><div class="dt-ov-h"><span class="dt-ov-i">🥷</span><h3>Samurai</h3></div>
    <div class="dt-seg">${[['active', 'Active'], ['non', 'Non Active'], ['total', 'Total']].map(([k, l])=>`<button type="button" class="${mode === k ? 'on' : ''}" onclick="dtState().samurai='${k}';render()">${l}</button>`).join('')}</div>
    <div class="dt-ov-v">${set.length.toLocaleString('en-IN')}</div><div class="small-note dt-ov-note">Active: holds AUM or a live SIP. Samurai is BOSS’s word for a client here.</div>
    ${dtCutButtons('samurai', [['product', 'Product'], ['asset', 'Asset Class'], ['platform', 'Platform']], cut)}
    ${cut ? (mode === 'non' ? `<div class="dt-empty">Non-active Samurai hold nothing to split by ${esc(cut)}.</div>` : dtCardChart('samurai', g.map(x=>x[0]), g.map(x=>x[1]), v=>Math.round(v).toLocaleString('en-IN'))) : ''}</div>`;
}
function dtOverview(){
  const d = dtOverviewData(), st = dtState();
  const aum = d.rows.filter(r=>r.aum), sip = d.rows.filter(r=>r.sip);
  const inv = [['product', 'Product'], ['asset', 'Asset Class'], ['platform', 'Platform']];
  const ins = [['insurer', 'Insurer', '_insurer'], ['type', 'Policy Type', '_type'], ['branch', 'Branch', '_branch'], ['rm', 'RM', '_rm'], ['source', 'Source', '_source']];
  const book = cat => d.pols.filter(p=>p._book === cat);
  return `<div class="dt-ov-wrap">
    ${dtFilterBar('ov', st.f, d.opts, ['branch', 'rm', 'product', 'platform'])}
    <div class="dt-sec-h"><h2>💼 Investments</h2><span class="small-note" style="margin:0">Within what you may see${Object.values(st.f).some(a=>a.length) ? ', narrowed by the filters above' : ''}.</span></div>
    <div class="dt-ov-grid">
      ${dtMoneyCard('aum', 'AUM', '💰', aum.reduce((s, r)=>s + r.aum, 0), aum, r=>r.aum, inv)}
      ${dtMoneyCard('sip', 'Live SIP', '🔁', sip.reduce((s, r)=>s + r.sip, 0), sip, r=>r.sip, inv, 'Per month.')}
      ${dtSamuraiCard(d)}
    </div>
    <div class="dt-sec-h"><h2>🛡️ Insurance</h2><span class="small-note" style="margin:0">Annualised premium of the policies in force.</span></div>
    <div class="dt-ov-grid">
      ${dtMoneyCard('life', 'Life Book', '❤️', book('Life').reduce((s, p)=>s + p._val, 0), book('Life'), p=>p._val, ins, book('Life').length + (book('Life').length === 1 ? ' policy' : ' policies'))}
      ${dtMoneyCard('health', 'Health Book', '🩺', book('Health').reduce((s, p)=>s + p._val, 0), book('Health'), p=>p._val, ins, book('Health').length + (book('Health').length === 1 ? ' policy' : ' policies'))}
      ${dtMoneyCard('general', 'General Book', '🚗', book('General').reduce((s, p)=>s + p._val, 0), book('General'), p=>p._val, ins, book('General').length + (book('General').length === 1 ? ' policy' : ' policies'))}
    </div></div>`;
}

/* =====================================================================
   BUSINESS INSIGHTS
   ===================================================================== */
const DT_PARAMS = [['aum', 'AUM'], ['netSales', 'Net Sales'], ['netSip', 'Net SIP'], ['clients', 'Client Acquisition'], ['reviews', 'Review Meetings']];
const DT_PERIODS = [['7d', 'Last 7 Days'], ['15d', 'Last 15 Days'], ['lastmonth', 'Last Month'], ['lastquarter', 'Last Quarter'], ['lastyear', 'Last Year'],
  ['3y', 'Last 3 Years'], ['5y', 'Last 5 Years'], ['10y', 'Last 10 Years'], ['curfy', 'Current FY'], ['prevfy', 'Previous FY'], ['custom', 'Custom']];
function dtPeriodRange(p, from, to){
  const t = dtToday(), y = Number(t.slice(0, 4)), m = Number(t.slice(5, 7));
  const fyStart = m >= 4 ? y : y - 1;
  const ago = (n, u) => addInterval(t, -n, u);
  switch(p){
    case '7d': return [ago(6, 'Days'), t];
    case '15d': return [ago(14, 'Days'), t];
    case 'lastmonth': return [ago(1, 'Months'), t];
    case 'lastquarter': return [ago(3, 'Months'), t];
    case '3y': return [ago(3, 'Years'), t];
    case '5y': return [ago(5, 'Years'), t];
    case '10y': return [ago(10, 'Years'), t];
    case 'curfy': return [fyStart + '-04-01', t];
    case 'prevfy': return [(fyStart - 1) + '-04-01', fyStart + '-03-31'];
    case 'custom': return [/^\d{4}-\d{2}-\d{2}$/.test(from || '') ? from : ago(1, 'Years'), /^\d{4}-\d{2}-\d{2}$/.test(to || '') ? to : t];
    default: return [ago(1, 'Years'), t];
  }
}
/* the buckets the period is drawn in: days, weeks, months, quarters or years, by its length */
function dtBuckets(from, to){
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
  const out = [];
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  if(days <= 31){
    for(let d = from; d <= to; d = addInterval(d, 1, 'Days')) out.push({from: d, to: d, label: d.slice(8) + ' ' + MON[Number(d.slice(5, 7)) - 1]});
  } else if(days <= 100){
    for(let d = from; d <= to; d = addInterval(d, 7, 'Days')){ const e = addInterval(d, 6, 'Days'); out.push({from: d, to: e > to ? to : e, label: d.slice(8) + ' ' + MON[Number(d.slice(5, 7)) - 1]}); }
  } else {
    const n = days <= 1200 ? 1 : days <= 2200 ? 3 : 12;
    let d = from.slice(0, 7) + '-01';
    while(d <= to){
      const e = addInterval(addInterval(d, n, 'Months'), -1, 'Days');
      const lbl = n === 12 ? d.slice(0, 4) : n === 3 ? 'Q' + (Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1) + ' ' + d.slice(2, 4) : MON[Number(d.slice(5, 7)) - 1] + ' ' + d.slice(2, 4);
      out.push({from: d < from ? from : d, to: e > to ? to : e, label: lbl});
      d = addInterval(d, n, 'Months');
    }
  }
  return out;
}
function dtTxnDate(t){ return String(t.transactionDate || t.initiatedDate || t.executionDate || t.date || t.createdAt || '').slice(0, 10); }
function dtIsSipTxn(t){ return /sip/i.test(t.transactionType || ''); }
function dtIsSipStop(t){ return dtIsSipTxn(t) && /cancel|stop|ceas|pause|terminat/i.test(t.transactionType || '') ; }
/* Every event the five parameters are made of, each with its date and dimensions. */
function dtEvents(){
  const clientOf = id => recById(DB.clients, id) || {};
  const dimsOfTxn = t => { const c = clientOf(t.clientId), d = dtClientDims(c);
    return {product: mdLedgerProduct(t) || '—', platform: t.platform || '—', branch: d.branch, rm: d.rm, source: 'BOSS ledger'}; };
  const txns = mdTxns();
  const sales = txns.filter(t=>!dtIsSipTxn(t)).map(t=>({date: dtTxnDate(t), v: mdSigned(t), dims: dimsOfTxn(t)}));
  const sips = txns.filter(dtIsSipTxn).map(t=>({date: dtTxnDate(t), v: dtIsSipStop(t) ? -numVal(t.amount) : numVal(t.amount), dims: dimsOfTxn(t)}));
  const flows = txns.map(t=>({date: dtTxnDate(t), v: mdSigned(t), dims: dimsOfTxn(t)}));
  const clients = mdClients().map(c=>({date: String(c.dateOfOnboarding || c.createdAt || '').slice(0, 10), v: 1, dims: Object.assign({}, dtClientDims(c))}));
  const seen = new Set(mdClients().map(c=>c.id));
  const reviews = (DB.reviews || []).filter(r=>r && !r.deletedAt && seen.has(r.clientId) && r.meetingDate && r.meetingDate <= dtToday())
    .map(r=>({date: String(r.meetingDate).slice(0, 10), v: 1, dims: dtClientDims(clientOf(r.clientId))}));
  const book = mdBookRows().filter(r=>r.aum).map(r=>({v: r.aum, dims: {product: r.product || '—', platform: r.platform || '—', branch: r.branch || '—', rm: r.rm || '—', source: r.source || '—'}}));
  return {sales, sips, flows, clients, reviews, book};
}
function dtSeriesFor(param, ev, buckets, f, by){
  const pass = e => dtPass(f, e.dims);
  const keyOf = e => by ? (e.dims[by] === undefined ? '—' : e.dims[by]) : 'Total';
  const out = new Map();
  const add = (k, i, v) => { if(!out.has(k)) out.set(k, buckets.map(()=>0)); out.get(k)[i] += v; };
  const idx = d => buckets.findIndex(b=>d >= b.from && d <= b.to);
  if(param === 'aum'){
    /* today's book, stepped back by the net money in and out after each bucket's end */
    const now = new Map();
    ev.book.filter(pass).forEach(e=>{ const k = keyOf(e); now.set(k, (now.get(k) || 0) + e.v); });
    const flows = ev.flows.filter(pass);
    Array.from(now.keys()).concat(Array.from(new Set(flows.map(keyOf)))).forEach(k=>{
      if(out.has(k)) return;
      const base = now.get(k) || 0;
      out.set(k, buckets.map(b=>Math.max(0, base - flows.filter(e=>keyOf(e) === k && e.date > b.to).reduce((s, e)=>s + e.v, 0))));
    });
    return out;
  }
  const list = param === 'netSales' ? ev.sales : param === 'netSip' ? ev.sips : param === 'clients' ? ev.clients : ev.reviews;
  list.filter(pass).forEach(e=>{ const i = idx(e.date); if(i >= 0) add(keyOf(e), i, e.v); });
  return out;
}
function dtInsights(){
  const st = dtState(), bi = st.bi;
  const [from, to] = dtPeriodRange(bi.period, bi.from, bi.to);
  const buckets = dtBuckets(from, to);
  const ev = dtEvents();
  const all = ev.sales.concat(ev.sips, ev.clients, ev.reviews, ev.book);
  const opts = {}; ['product', 'platform', 'branch', 'rm', 'source'].forEach(k=>{ opts[k] = dtOptions(all.map(e=>e.dims), k); });
  const params = bi.params.length ? bi.params : ['aum'];
  const money = p => p === 'aum' || p === 'netSales' || p === 'netSip';
  const fmtOf = p => money(p) ? (v, axis) => dtMoney(v, bi.unit) : (v)=>Math.round(v).toLocaleString('en-IN');
  const chart = bi.chart || (params.length > 1 ? 'line' : 'bar');
  const lbl = k => (DT_PARAMS.find(x=>x[0] === k) || [k, k])[1];
  const byLbl = {product: 'Product', platform: 'Platform', branch: 'Branch', rm: 'RM', source: 'Source'};
  const blocks = [];
  if(bi.by){
    /* split: one chart per parameter, one series per value of the chosen dimension */
    params.forEach(p=>{
      const m = dtSeriesFor(p, ev, buckets, bi.f, bi.by);
      let series = Array.from(m.entries()).map(([name, values])=>({name, values}));
      const tot = s => p === 'aum' ? s.values[s.values.length - 1] : s.values.reduce((a, b)=>a + b, 0);
      series.sort((a, b)=>tot(b) - tot(a));
      const top = series.slice(0, 8);
      blocks.push({p, title: lbl(p) + ' by ' + byLbl[bi.by], series: top, totals: series.map(s=>[s.name, tot(s)]), fmt: fmtOf(p), more: series.length - top.length});
    });
  } else if(params.length > 1 && params.every(money) || params.length === 1){
    const series = params.map(p=>({name: lbl(p), values: (dtSeriesFor(p, ev, buckets, bi.f, '').get('Total') || buckets.map(()=>0))}));
    blocks.push({p: params[0], title: params.map(lbl).join(' · '), series, fmt: fmtOf(params[0]), totals: null});
  } else {
    params.forEach(p=>blocks.push({p, title: lbl(p), series: [{name: lbl(p), values: (dtSeriesFor(p, ev, buckets, bi.f, '').get('Total') || buckets.map(()=>0))}], fmt: fmtOf(p), totals: null}));
  }
  const kpi = p => { const s = dtSeriesFor(p, ev, buckets, bi.f, '').get('Total') || buckets.map(()=>0);
    const v = p === 'aum' ? s[s.length - 1] : s.reduce((a, b)=>a + b, 0);
    return `<div class="dt-kpi ${params.indexOf(p) >= 0 ? 'on' : ''}" role="button" tabindex="0" onclick="dtBiParam('${p}')"><span>${esc(lbl(p))}</span><b>${esc(fmtOf(p)(v))}</b>
      <em>${p === 'aum' ? 'at ' + esc(fmtDate(to)) : 'in the period'}</em></div>`; };
  const draw = b => {
    if(chart === 'table'){
      return `<div class="table-wrap"><table class="dt-table"><thead><tr><th>${bi.by ? byLbl[bi.by] : 'Period'}</th>${bi.by ? '<th class="se-r">Total</th>' : b.series.map(s=>`<th class="se-r">${esc(s.name)}</th>`).join('')}</tr></thead><tbody>
        ${bi.by ? b.totals.map(([n, v])=>`<tr><td>${esc(n)}</td><td class="se-r">${esc(b.fmt(v))}</td></tr>`).join('')
          : buckets.map((bk, i)=>`<tr><td>${esc(bk.label)}</td>${b.series.map(s=>`<td class="se-r">${esc(b.fmt(s.values[i]))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    }
    if(chart === 'pie' || chart === 'donut'){
      const pairs = bi.by ? b.totals : b.series.map(s=>[s.name, b.p === 'aum' ? s.values[s.values.length - 1] : s.values.reduce((a, c)=>a + c, 0)]);
      if(!bi.by && pairs.length < 2) return dtChart({type: chart, labels: buckets.map(x=>x.label), series: [{name: '', values: b.series[0].values}], fmt: b.fmt});
      return dtChart({type: chart, labels: pairs.map(x=>x[0]), series: [{name: '', values: pairs.map(x=>x[1])}], fmt: b.fmt});
    }
    return dtChart({type: chart, labels: buckets.map(x=>x.label), series: b.series, fmt: b.fmt, h: 280});
  };
  const flowNote = params.indexOf('aum') >= 0 ? `<div class="small-note">AUM: today’s book (platform reports and the BOSS ledger), stepped back by the net money in and out after each point. Market movement between dates is not recorded, so earlier points show the money, not the market.</div>` : '';
  const dimNote = (params.some(p=>p === 'clients' || p === 'reviews') && ['product', 'platform', 'source'].some(k=>(bi.f[k] || []).length || bi.by === k))
    ? `<div class="small-note">Client Acquisition and Review Meetings have a branch and an RM but no product, platform or source, so those filters do not narrow them.</div>` : '';
  return `<div class="dt-bi">
    <div class="dt-bi-top">
      <div class="dt-bi-trend"><span class="dt-pill-k">Business Trend</span><div class="dt-params">${DT_PARAMS.map(([k, l])=>`<button type="button" class="${params.indexOf(k) >= 0 ? 'on' : ''}" onclick="dtBiParam('${k}')">${l}</button>`).join('')}</div></div>
      <label class="dt-filter"><span>Period</span><select onchange="dtState().bi.period=this.value;render()">${DT_PERIODS.map(([k, l])=>`<option value="${k}" ${bi.period === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      ${bi.period === 'custom' ? `<label class="dt-filter"><span>From</span><input type="date" value="${esc(bi.from || from)}" onchange="dtState().bi.from=this.value;render()"></label>
        <label class="dt-filter"><span>To</span><input type="date" value="${esc(bi.to || to)}" onchange="dtState().bi.to=this.value;render()"></label>` : ''}
    </div>
    <div class="dt-kpis">${DT_PARAMS.map(([k])=>kpi(k)).join('')}</div>
    <div class="dt-bi-filters"><label class="dt-filter"><span>View by</span><select onchange="dtState().bi.by=this.value;render()"><option value="">Total</option>${Object.entries(byLbl).map(([k, l])=>`<option value="${k}" ${bi.by === k ? 'selected' : ''}>${l}-wise</option>`).join('')}</select></label>
      ${dtFilterBar('bi', bi.f, opts, ['product', 'platform', 'branch', 'rm', 'source'])}</div>
    <div class="dt-bi-tools">${dtChartPicker(chart, '(k=>{dtState().bi.chart=k;render()})')}
      ${params.some(money) ? dtUnitToggle('bi', bi.unit, `(u=>{dtState().bi.unit=u;render()})`) : ''}
      <span class="small-note" style="margin:0">${esc(fmtDate(from))} – ${esc(fmtDate(to))} · ${buckets.length} points</span></div>
    ${blocks.map(b=>`<div class="card dt-bi-card"><div class="dt-card-h"><h3>${esc(b.title)}</h3>${b.more > 0 ? `<span class="small-note" style="margin:0">top 8 shown · ${b.more} more in the table view</span>` : ''}</div>${draw(b)}</div>`).join('')}
    ${flowNote}${dimNote}</div>`;
}
function dtBiParam(k){
  const bi = dtState().bi, i = bi.params.indexOf(k);
  if(i >= 0){ if(bi.params.length > 1) bi.params.splice(i, 1); } else bi.params.push(k);
  bi.chart = '';
  render();
}

/* =====================================================================
   THE PAGE
   ===================================================================== */
function dtView(){
  const st = dtState();
  let body = '';
  try {
    body = st.tab === 'overview' ? dtOverview() : st.tab === 'insights' ? dtInsights() : st.tab === 'cards' ? viewDashboardCards() : dtHome();
  } catch(e){
    console.error('Dashboard tab', e);
    body = `<div class="card"><div class="dt-empty">This tab could not be drawn — ${esc(e.message || String(e))}</div></div>`;
  }
  return `<div class="dt-tabs" role="tablist">${DT_TABS.map(([k, l, i])=>`<button type="button" role="tab" aria-selected="${st.tab === k}" class="${st.tab === k ? 'on' : ''}" data-dt-tab="${k}" onclick="dtTab('${k}')"><span>${i}</span>${l}</button>`).join('')}</div>
    <div class="dt-body dt-${st.tab}">${body}</div>`;
}

/* The look: BOSS's own palette and shapes (--navy, --gold, --radius, --shadow-soft…), nothing new. */
(function dtStyle(){
  if(typeof document === 'undefined' || document.getElementById('dtStyle')) return;
  const s = document.createElement('style'); s.id = 'dtStyle';
  s.textContent = `
.dt-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 16px;padding:5px;background:var(--card);border:1px solid var(--line);border-radius:var(--pill);width:max-content;max-width:100%;box-shadow:var(--shadow-soft)}
.dt-tabs button{all:unset;cursor:pointer;display:inline-flex;gap:7px;align-items:center;padding:9px 18px;border-radius:var(--pill);font-weight:600;font-size:13.5px;color:var(--muted);transition:background var(--nav-t) var(--ease),color var(--nav-t) var(--ease)}
.dt-tabs button:hover{color:var(--navy);background:var(--gold-light)}
.dt-tabs button.on{background:var(--navy);color:#fff;box-shadow:0 6px 18px rgba(22,75,94,.25)}
.dt-tabs button:focus-visible{box-shadow:var(--ring)}
.dt-empty{color:var(--muted);font-size:13px;padding:14px 4px}
.dt-card{border-radius:var(--radius);padding:16px 18px;margin:0}
.dt-card-h{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 10px}
.dt-card-h h3{margin:0;font-size:15px;color:var(--navy-ink,var(--navy))}
.dt-banner{border-radius:var(--radius);padding:16px 20px;margin:0 0 12px;position:relative;box-shadow:var(--shadow-soft)}
.dt-banner-k{font-size:11.5px;letter-spacing:.06em;text-transform:uppercase;font-weight:700;opacity:.85;margin:0 0 6px}
.dt-quote{background:linear-gradient(120deg,var(--navy) 0%,var(--navy-2) 100%);color:#fff}
.dt-quote-t{font-size:18px;font-weight:600;line-height:1.4}
.dt-quote-by{opacity:.8;margin-top:6px;font-size:13px}
.dt-remind{background:var(--gold-light);border:1px solid rgba(242,92,42,.25);color:var(--text)}
.dt-remind .dt-banner-k{color:var(--gold-deep)}
.dt-edit{position:absolute;right:14px;top:12px}
.dt-edit-quote{background:rgba(255,255,255,.14);color:#fff;border-color:rgba(255,255,255,.35)}
.dt-edit-quote:hover{background:rgba(255,255,255,.24)}
.dt-home-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px;margin:0 0 14px}
.dt-celebrate{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.dt-work{list-style:none;counter-reset:w;margin:0;padding:0}
.dt-work li{counter-increment:w;display:grid;grid-template-columns:26px 1fr auto;grid-template-rows:auto auto;column-gap:8px;padding:8px 6px;border-bottom:1px solid var(--line);cursor:pointer;border-radius:8px}
.dt-work li:hover{background:var(--bg)}
.dt-work li::before{content:counter(w);grid-row:1/3;width:22px;height:22px;border-radius:50%;background:var(--gold-light);color:var(--gold-deep);font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:center}
.dt-work li.done .dt-work-t{text-decoration:line-through;color:var(--muted)}
.dt-work-t{font-weight:600;font-size:13.5px}
.dt-work-m{grid-column:2;font-size:12px;color:var(--muted)}
.dt-work .badge{grid-column:3;grid-row:1/3;align-self:center}
.dt-acts{display:flex;flex-direction:column;gap:8px}
.dt-act{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius-sm);cursor:pointer;transition:transform .15s var(--ease),box-shadow .15s var(--ease)}
.dt-act:hover{transform:translateY(-1px);box-shadow:var(--shadow-soft)}
.dt-act-n{min-width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;font-size:16px;color:#fff;background:var(--info)}
.dt-act-n.danger{background:var(--danger)}.dt-act-n.warn{background:var(--warn)}.dt-act-n.ok{background:var(--ok)}
.dt-act-go{margin-left:auto;color:var(--muted);font-size:18px}
.dt-perf-score{display:flex;align-items:baseline;gap:8px;margin:0 0 8px}
.dt-perf-score b{font-size:30px;color:var(--navy-ink,var(--navy))}
.dt-perf-score span{color:var(--muted);font-size:12.5px}
.dt-perf-row{display:grid;grid-template-columns:1fr 1.2fr 44px;align-items:center;gap:8px;font-size:13px;padding:4px 0}
.dt-perf-bar{height:8px;background:var(--line);border-radius:99px;overflow:hidden}
.dt-perf-bar span{display:block;height:100%;background:linear-gradient(90deg,var(--navy-2),var(--gold));border-radius:99px}
.dt-perf-row b{text-align:right}
#dtPerf[role=button]{cursor:pointer}
.dt-perf-head{display:flex;gap:8px;align-items:center;margin:0 0 8px}
.dt-perf-kpis{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin:0 0 10px}
.dt-perf-kpis>div{background:var(--bg);border:1px solid var(--line);border-radius:var(--radius-sm);padding:8px 10px}
.dt-perf-kpis b{display:block;font-size:18px;color:var(--navy-ink,var(--navy));overflow-wrap:anywhere}
.dt-perf-kpis b.ok{color:var(--ok)} .dt-perf-kpis b.warn{color:var(--warn)} .dt-perf-kpis b.danger{color:var(--danger)}
.dt-perf-kpis span{font-size:11.5px;color:var(--muted)}
.pt-period{display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap}
.pt-period .seg{display:inline-flex;border:1px solid var(--line);border-radius:99px;overflow:hidden;background:var(--card)}
.pt-period .seg button{border:0;background:transparent;padding:5px 12px;font:inherit;font-size:12.5px;font-weight:600;color:var(--muted);cursor:pointer}
.pt-period .seg button.on{background:var(--navy);color:#fff}
.pt-period select{padding:4px 8px;font-size:12.5px;min-width:0}
.dt-card-h:has(.pt-period){flex-wrap:wrap;gap:6px}
.dt-perf-mom{display:grid;grid-template-columns:repeat(12,1fr);gap:3px;align-items:end;height:74px;margin:8px 0 2px}
.dt-perf-mom span{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;cursor:pointer}
.dt-perf-mom i{display:block;width:70%;border-radius:4px 4px 0 0;background:var(--navy-2)}
.dt-perf-mom i.ok{background:var(--ok)} .dt-perf-mom i.warn{background:var(--warn)} .dt-perf-mom i.danger{background:var(--danger)}
.dt-perf-mom em{font-style:normal;font-size:10px;color:var(--muted);margin-top:2px}
.dt-perf-last{margin-top:8px;padding-top:8px;border-top:1px dashed var(--line);font-size:12.5px;color:var(--muted)}
.dt-more{display:inline-block;margin-top:8px}
.dt-updates{background:linear-gradient(180deg,#F3FAF6 0%,var(--card) 60%)}
.dt-upd-tabs{margin:0 0 10px;flex-wrap:wrap}
.dt-upd{padding:8px 0;border-bottom:1px solid var(--line)}
.dt-upd-m{font-size:11.5px;color:var(--muted);margin-top:3px}
.dt-people{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px}
.dt-person{display:flex;align-items:center;gap:10px;padding:8px;border-radius:var(--radius-sm);background:var(--bg)}
.dt-person[role=button]{cursor:pointer}.dt-person[role=button]:hover{box-shadow:inset 0 0 0 1px var(--line)}
button.dt-cel-n{cursor:pointer;border:0;font:inherit}.dt-cel-all{display:inline-block;margin-top:8px}
#dtCelList{max-height:60vh;overflow:auto}
.dt-avatar{width:34px;height:34px;border-radius:50%;background:var(--gold);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700}
.dt-seg{display:inline-flex;gap:3px;padding:3px;background:var(--bg);border:1px solid var(--line);border-radius:var(--pill)}
.dt-seg button{all:unset;cursor:pointer;padding:4px 11px;border-radius:var(--pill);font-size:12px;color:var(--muted);font-weight:600}
.dt-seg button.on{background:var(--navy);color:#fff}
.dt-seg button small{opacity:.7;margin-left:3px}
.dt-sec-h{display:flex;align-items:baseline;gap:12px;margin:18px 0 10px}
.dt-sec-h h2{margin:0;font-size:17px;color:var(--navy)}
.dt-ov-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:14px}
.dt-ov{border-radius:22px;padding:18px;margin:0;background:linear-gradient(160deg,var(--card) 0%,var(--card) 55%,rgba(30,107,133,.06) 100%);border:1px solid var(--line);transition:box-shadow .2s var(--ease),transform .2s var(--ease)}
.dt-ov:hover{box-shadow:var(--shadow-lift);transform:translateY(-2px)}
.dt-ov-h{display:flex;align-items:center;gap:10px;margin:0 0 10px}
.dt-ov-h h3{margin:0;font-size:19px;color:var(--navy);letter-spacing:.01em}
.dt-ov-i{width:36px;height:36px;border-radius:12px;background:var(--gold-light);display:flex;align-items:center;justify-content:center;font-size:18px}
.dt-ov-v{font-size:30px;font-weight:800;color:var(--text);margin:12px 0 2px;letter-spacing:-.01em}
.dt-ov-note{margin:0 0 6px}
.dt-cuts{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 0}
.dt-cuts button{all:unset;cursor:pointer;padding:6px 12px;border:1px solid var(--line);border-radius:var(--radius-xs);font-size:12.5px;font-weight:600;color:var(--navy);background:var(--card)}
.dt-cuts button:hover{border-color:var(--navy-2)}
.dt-cuts button.on{background:var(--navy);color:#fff;border-color:var(--navy)}
.dt-cardchart{margin-top:12px;border-top:1px dashed var(--line);padding-top:10px}
.dt-chartpick{margin:0 0 8px}
.dt-hbars{display:flex;flex-direction:column;gap:6px}
.dt-hbar{display:grid;grid-template-columns:minmax(80px,38%) 1fr auto;gap:8px;align-items:center;font-size:12.5px}
.dt-hbar-l{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dt-hbar-t{height:10px;background:var(--bg);border-radius:99px;overflow:hidden}
.dt-hbar-t span{display:block;height:100%;border-radius:99px}
.dt-pie{display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.dt-pie-svg{width:170px;height:170px;flex:none}
.dt-pie-key{flex:1;min-width:160px;display:flex;flex-direction:column;gap:4px;font-size:12.5px}
.dt-pie-key div{display:grid;grid-template-columns:12px 1fr auto 48px;gap:6px;align-items:center}
.dt-pie-key i,.dt-legend i{width:10px;height:10px;border-radius:3px;display:inline-block}
.dt-pie-key em{color:var(--muted);font-style:normal;text-align:right}
.dt-svg{width:100%;height:auto;display:block}
.dt-axis line{stroke:var(--line);stroke-width:1}
.dt-axis text,.dt-xl text{fill:var(--muted);font-size:12px;font-family:inherit}
.dt-legend{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;margin-top:6px}
.dt-legend span{display:inline-flex;align-items:center;gap:5px}
.dt-filters{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end}
.dt-filter{display:flex;flex-direction:column;gap:3px;font-size:11.5px;color:var(--muted);font-weight:600}
.dt-filter select,.dt-filter input{min-width:140px;padding:7px 10px;border:1px solid var(--line);border-radius:var(--radius-xs);background:var(--card);font:inherit;font-size:13px;color:var(--text)}
.dt-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center;width:100%}
.dt-chip{display:inline-flex;align-items:center;gap:4px;padding:3px 4px 3px 10px;background:var(--gold-light);color:var(--gold-deep);border-radius:var(--pill);font-size:12px;font-weight:600}
.dt-chip button{all:unset;cursor:pointer;width:18px;height:18px;border-radius:50%;text-align:center;line-height:18px}
.dt-chip button:hover{background:rgba(194,65,12,.15)}
.dt-bi-top{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;margin:0 0 12px}
.dt-bi-trend{display:flex;flex-direction:column;gap:6px;flex:1;min-width:300px}
.dt-pill-k{display:inline-block;width:max-content;background:var(--gold-deep);color:#fff;font-weight:700;font-size:12.5px;padding:5px 12px;border-radius:var(--radius-xs)}
.dt-params{display:flex;flex-wrap:wrap;gap:6px}
.dt-params button{all:unset;cursor:pointer;padding:8px 14px;border-radius:var(--radius-sm);border:1px solid var(--line);background:var(--card);font-weight:600;font-size:13px;color:var(--navy)}
.dt-params button.on{background:var(--navy);color:#fff;border-color:var(--navy);box-shadow:0 6px 16px rgba(22,75,94,.2)}
.dt-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:0 0 12px}
.dt-kpi{display:flex;flex-direction:column;gap:2px;padding:12px 14px;border-radius:var(--radius-sm);background:var(--card);border:1px solid var(--line);cursor:pointer}
.dt-kpi span{font-size:12px;color:var(--muted);font-weight:600}
.dt-kpi b{font-size:19px;color:var(--text)}
.dt-kpi em{font-size:11px;color:var(--muted);font-style:normal}
.dt-kpi.on{border-color:var(--navy);box-shadow:inset 0 0 0 1px var(--navy)}
.dt-bi-filters{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin:0 0 10px;padding:12px;background:var(--card);border:1px solid var(--line);border-radius:var(--radius)}
.dt-bi-tools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:0 0 10px}
.dt-bi-card{border-radius:var(--radius);margin:0 0 12px}
.dt-table td,.dt-table th{font-size:12.5px}
@media (max-width:700px){.dt-tabs{width:100%}.dt-tabs button{padding:8px 12px}.dt-ov-v{font-size:24px}}
`;
  document.head.appendChild(s);
})();
