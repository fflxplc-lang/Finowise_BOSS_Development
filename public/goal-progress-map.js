/* =====================================================================
   REVIEW REPORT — NEW VERSION: FINANCIAL GOAL PROGRESS MAP (01-01-2027)

   Asked: "when we open the review report than it ask old version or new version after click on any one
   ask Family or individual if we select old than follow the old review report but when we select new
   version than this is follow the attached html file dashboard according to the selection family or
   individual the data is based on our boss dynamically".

   The attached page (Financial_Goal_Progress_Map) is a planner the adviser types into. Here nothing is
   typed: every figure is read from BOSS each time the page is drawn —
     · the goals: the client's Blueprint goals and any added on their Goals tab (clientGoals), the
       target being what the goal costs at its date, as the Blueprint works it out;
     · what is mapped to each goal: the funds and SIPs mapped on the Goals tab ("Map Goal to Folio",
       goal-mapping.js — gmGoalMapped), so a fund is never counted for two goals;
     · the return: the firm's planning return for the goal's horizon (Setup › FSL bands), the same one
       the Goals tab uses for "what the goal still needs".
   Family: every member of the family this person may open (rrFamilyOf), each goal marked as its
   member's, with a tab per member. Individual: the client alone.
   The only thing set on the page is the yearly SIP step-up (0% unless changed), kept in this browser.
   The old review report is untouched and still opens when "Old version" is chosen.
   ===================================================================== */
const GoalMap = (() => {
  const S = { clientId: '', how: 'individual', ids: [], headId: '', tab: 'Dashboard', member: '' };
  const STEP_KEY = 'boss.gpm.stepup';
  const esc = s => String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const jq = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const num = x => { const v = typeof numVal === 'function' ? numVal(x) : Number(x); return Math.max(0, isFinite(v) ? v : 0); };
  const inr = x => !isFinite(x) ? '–' : x >= 1e7 ? '₹' + (x / 1e7).toFixed(2) + ' Cr' : x >= 1e5 ? '₹' + (x / 1e5).toFixed(2) + ' L' : '₹' + Math.round(x).toLocaleString('en-IN');
  const step = () => { const v = Number(localStorage.getItem(STEP_KEY)); return isFinite(v) && v > 0 ? Math.min(50, v) : 0; };
  const clientOf = id => (DB.clients || []).find(x => x && x.id === id && !x.deletedAt);
  const thisMonth = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); };

  /* the firm's planning return for a horizon, as a fraction; 12% if the engine is not loaded */
  function rateFor(years) {
    try {
      if (typeof FSL_ENGINE === 'object' && FSL_ENGINE && typeof fslEngineCfg === 'function') {
        const r = FSL_ENGINE.bandRate(Math.max(0, years), fslEngineCfg().bands);
        if (isFinite(r) && r > 0) return r > 1 ? r / 100 : r;
      }
    } catch (e) { /* fall through */ }
    return 0.12;
  }

  /* Each goal with what is mapped to it and where it lands at its date. */
  function goalRows(ids) {
    const out = [];
    const now = thisMonth();
    ids.forEach(id => {
      const c = clientOf(id);
      if (!c) return;
      const goals = typeof clientGoals === 'function' ? clientGoals(c) : [];
      goals.forEach(g => {
        const m = typeof gmGoalMapped === 'function' ? gmGoalMapped(c, g.id) : { amount: typeof goalHaveOf === 'function' ? goalHaveOf(c, g.id) : 0, sip: 0, funds: [], sips: [] };
        const d = String(g.targetDate || '').slice(0, 10);
        const then = /^\d{4}-\d{2}/.test(d) ? new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, 1) : null;
        const months = then ? Math.max(0, (then.getFullYear() - now.getFullYear()) * 12 + then.getMonth() - now.getMonth()) : 0;
        const rate = rateFor(months / 12);
        const funds = (m.funds || []).filter(f => !f.gone || f.amount).map(f => ({ label: (f.fund && f.fund.label) || 'Fund', sub: (f.fund && f.fund.sub) || '', value: num(f.amount), mode: f.mode }));
        const sips = (m.sips || []).filter(s => !s.gone).map(s => ({ label: (s.sip && s.sip.label) || 'SIP', sub: (s.sip && s.sip.sub) || '', monthly: num(s.sip && s.sip.monthly) }));
        out.push(Object.assign({ id: g.id, memberId: c.id, member: c.cmsName || c.id, n: g.name || 'Goal', fromPlan: !!g.fromPlan, y: then ? then.getFullYear() : null, date: d, funds, sips },
          project(num(m.amount), num(m.sip), months, num(g.target), rate)));
      });
    });
    return out.sort((a, b) => (a.y || 9999) - (b.y || 9999) || a.n.localeCompare(b.n));
  }
  /* The attached page's arithmetic: monthly compounding at the yearly rate, SIP paid each month and
     stepped up each year; the gap is met by an extra SIP (same step-up) or a lumpsum today. */
  function project(v, s, months, target, rate) {
    const r = Math.pow(1 + rate, 1 / 12) - 1, st = step() / 100;
    let f = 0;
    for (let i = 0; i < months; i++) f = (f + Math.pow(1 + st, Math.floor(i / 12))) * (1 + r);
    const g = Math.pow(1 + r, months), a = v * g, b = s * f, p = a + b, gap = Math.max(0, target - p);
    return { v, s, t: target, a, b, p, gap, months, er: rate * 100, pct: target > 0 ? p / target * 100 : 0, gs: !gap ? 0 : f ? gap / f : NaN, gl: gap / g };
  }
  /* corpus and SIPs not mapped to any goal, per member */
  function unmapped(ids) {
    let amount = 0, sip = 0;
    ids.forEach(id => {
      const c = clientOf(id); if (!c || typeof gmAlloc !== 'function') return;
      const a = gmAlloc(c); amount += num(a.unmapped);
      const mappedSip = new Set(); (typeof gmRowsOf === 'function' ? gmRowsOf(c.id) : []).filter(m => m.kind === 'sip').forEach(m => mappedSip.add(m.key));
      (a.sips || []).forEach(x => { if (!mappedSip.has(x.key)) sip += num(x.monthly); });
    });
    return { amount, sip };
  }

  const status = p => p >= 100 ? 'On track' : p >= 75 ? 'Close' : 'Needs action';
  const stat = (l, v, c = '') => `<div><div class="mut">${l}</div><div class="v ${c}">${v}</div></div>`;
  const icon = n => ([[/educat|school|college|study/i, '🎓'], [/home|house|flat/i, '🏠'], [/tour|travel|holiday|vacation/i, '✈️'], [/car|vehicle|bike/i, '🚗'], [/wedding|marriage/i, '💍'], [/retire|freedom|pension/i, '🌅'], [/emergenc/i, '🛟']].find(x => x[0].test(n)) || [0, '🎯'])[1];
  const bar = o => { const a = Math.min(100, o.t ? o.a / o.t * 100 : 0), b = Math.min(100 - a, o.t ? o.b / o.t * 100 : 0);
    return `<div class="bar" role="img" aria-label="${o.pct.toFixed(0)}% achieved"><i style="width:${a}%"></i><b style="width:${b}%"></b></div><div class="mut">${status(o.pct)}. Teal: current portfolio. Orange: SIP. Striped: shortfall.</div>`; };
  function result(o) {
    if (!o.t) return `<div class="mut">No target amount on this goal in BOSS — add one in the client's Blueprint or Goals tab.</div>`;
    return `${o.pct >= 100 ? '<div class="win">🏆 Goal on track</div>' : ''}<div class="q"><div>${stat('Current mapped investment', inr(o.v))}<div class="mut">Mapped SIP ${inr(o.s)} / month</div></div><div>${stat('Target amount', inr(o.t))}<div class="mut">At goal date</div></div>
      <div>${stat('Projected amount', inr(o.p))}<div class="mut">Current portfolio grows to ${inr(o.a)}<br>SIP grows to ${inr(o.b)}</div></div><div class="ach">${stat('Goal achievement', o.pct.toFixed(1) + '%', o.pct < 100 ? 'or' : '')}<div class="dial" style="background:conic-gradient(var(--gp-${o.pct >= 100 ? 'teal' : 'or'}) ${Math.min(100, o.pct)}%,var(--gp-line) 0)"><span></span></div></div></div>${bar(o)}
      <div class="need">${o.gap ? `<div>${stat('Additional SIP / month', inr(o.gs), 'or')}</div><b>or</b><div>${stat('Additional lumpsum today', inr(o.gl), 'or')}</div><div class="mut" style="flex-basis:100%;border:0;padding:0;background:none">At ${o.er.toFixed(1)}% p.a., the firm's planning return for a ${Math.round(o.months / 12)}-year horizon.</div>`
        : `<b>✅ No additional investment needed. Projected surplus ${inr(o.p - o.t)}.</b>`}</div>`;
  }
  function memberIds() { return S.member ? [S.member] : S.ids; }
  function dash(all) {
    const Y = new Date().getFullYear();
    const sum = k => all.reduce((t, o) => t + (isFinite(o[k]) ? o[k] : 0), 0), span = Math.max(1, ...all.map(o => (o.y || Y) - Y));
    const un = unmapped(memberIds());
    if (!all.length) return `<div class="card"><b>No goals yet.</b><div class="mut">Goals come from the client's Blueprint and from their Goals tab in CMS. Add one there and it shows here.</div></div>`;
    const fam = S.how === 'family';
    return `<div class="sum">${stat('Current mapped investment', inr(sum('v')))}${stat('Mapped SIP / month', inr(sum('s')))}<div>${stat('Projected value at goal dates', inr(sum('p')))}<div class="mut">Portfolio ${inr(sum('a'))} + SIP ${inr(sum('b'))}</div></div>${stat('Additional SIP / month', inr(sum('gs')), 'or')}${stat('or Additional lumpsum today', inr(sum('gl')), 'or')}${stat('Goals on track', all.filter(o => o.t && o.pct >= 100).length + ' of ' + all.length)}</div>
      ${un.amount || un.sip ? `<div class="card gp-un"><b>Not mapped to any goal:</b> ${inr(un.amount)} of the portfolio${un.sip ? ` and ${inr(un.sip)} / month of SIPs` : ''}. Map it on the client's Goals tab (Map Goal to Folio) and it counts here.</div>` : ''}
      <div class="card scroll"><h2>Your goal route, ${Y} to ${Y + span}</h2><div class="map">${all.map(o => { const x = Math.max(0, ((o.y || Y) - Y) / span * 100), p = Math.min(100, o.pct);
        return `<div class="row"><div>${icon(o.n)} ${esc(o.n)}<div class="mut">${o.y || '—'}${fam ? ' · ' + esc(o.member) : ''} ${o.t && o.pct >= 100 ? '<span class="pill">On track</span>' : ''}</div></div><div style="padding:0 16px"><div class="track"><div class="road" style="width:${x}%"><i style="width:${p}%"></i></div><div class="stop" style="left:${x}%;background:conic-gradient(var(--gp-${p >= 100 ? 'teal' : 'or'}) ${p}%,var(--gp-line) 0)"><span></span></div></div></div><b>${o.pct.toFixed(0)}%</b></div>`; }).join('')}</div><div class="mut">Distance shows time to the goal. Ring and filled road show achievement.</div></div>
      <div class="cards">${all.map((o, i) => `<div class="card goal th${i % 5}" data-gp-goal="${esc(o.id)}"><div class="hd"><span class="ic">${icon(o.n)}</span><div><h2>${esc(o.n)}</h2>${o.y || 'No date'} · ${Math.round(o.months / 12)} years to go${fam ? ' · ' + esc(o.member) : ''}</div></div>${result(o)}</div>`).join('')}</div>`;
  }
  function mapping(all) {
    if (!all.length) return `<div class="card mut">No goals yet.</div>`;
    return all.map((o, i) => `<div class="card goal th${i % 5}"><div class="hd"><span class="ic">${icon(o.n)}</span><div><h2>${esc(o.n)}</h2>${o.y || 'No date'} · target ${inr(o.t)}${S.how === 'family' ? ' · ' + esc(o.member) : ''}${o.fromPlan ? ' · from the Blueprint' : ''}</div></div>
      <div class="scroll"><table><tr><th>Scheme mapped</th><th>Details</th><th>Mapped value</th><th>SIP / month</th><th>Return % p.a.</th></tr>
      ${o.funds.map(f => `<tr><td><b>${esc(f.label)}</b></td><td>${esc(f.sub)}${f.mode === 'full' ? ' · full' : ''}</td><td>${inr(f.value)}</td><td>—</td><td>${o.er.toFixed(1)}%</td></tr>`).join('')}
      ${o.sips.map(s => `<tr><td><b>${esc(s.label)}</b></td><td>${esc(s.sub)}</td><td>—</td><td>${inr(s.monthly)}</td><td>${o.er.toFixed(1)}%</td></tr>`).join('')}
      ${!o.funds.length && !o.sips.length ? `<tr><td colspan="5" class="mut">Nothing mapped to this goal yet — map a fund or SIP on the client's Goals tab (Map Goal to Folio).</td></tr>` : ''}</table></div></div>`).join('');
  }
  function assumptions(all) {
    const rates = Array.from(new Set(all.map(o => o.er.toFixed(1) + '%')));
    return `<div class="card"><h2>Assumptions</h2><div class="grid"><label>Yearly SIP step-up %<input id="gpStep" type="number" min="0" max="50" step="any" value="${step()}" onchange="GoalMap.setStep(this.value)"></label></div>
      <p class="mut">Return: the firm's planning return for each goal's horizon (Setup › FSL) — ${esc(rates.join(', ') || '—')} here. Target: what the goal costs at its date, from the Blueprint or the Goals tab. Current values are the funds mapped to each goal, at their latest value in BOSS; SIPs are those mapped to it. Additional SIP uses the same step-up and is the starting monthly amount; additional SIP and lumpsum are alternatives — only one is needed. The step-up is kept in this browser.</p></div>`;
  }
  const DISC = ['Mutual fund investments are subject to market risks. Read all scheme related documents carefully.',
    'Specialised Investment Fund (SIF) investments carry relatively higher risk, including possible loss of capital. Read all investment strategy related documents carefully.',
    'Past performance may or may not be sustained in future and is not a guarantee of future returns.',
    'Projections are illustrations based on assumed returns and SIP step-up. Actual results may be higher or lower. No return or goal achievement is assured or guaranteed.',
    'This report is not investment advice by a SEBI registered investment adviser, nor tax or legal advice.',
    'Current values and SIP amounts are as held in BOSS from the platforms\u2019 reports and may differ from account statements. Exit loads, expenses and taxes may reduce actual proceeds.',
    'Review the plan periodically and consult your tax adviser before acting.'];
  function company() { const c = (DB.config && DB.config.company) || {}; return { name: c.name || 'Finowise Freedom LLP', logo: c.logoDataUrl || c.logoUrl || '' }; }
  function title() {
    const c = clientOf(S.headId || S.clientId) || {};
    const who = S.member ? (clientOf(S.member) || {}).cmsName : (S.how === 'family' ? (c.cmsName || 'Client') + ' Family' : c.cmsName);
    return (who || 'Client') + ' · Financial goal progress map';
  }
  function body() {
    const all = goalRows(memberIds());
    const views = { Dashboard: dash, 'Goals and mapping': mapping, Assumptions: assumptions };
    return views[S.tab] ? views[S.tab](all) : dash(all);
  }
  function brand() {
    const co = company();
    return `<header class="brand">${co.logo ? `<img src="${esc(co.logo)}" alt="${esc(co.name)}">` : `<b>${esc(co.name)}</b>`}<div><b>${esc(co.name)}</b><div>AMFI Registered Mutual Fund and SIF Distributor</div></div></header>`;
  }
  function draw() {
    const el = document.getElementById('gpmOverlay'); if (!el) return;
    const fam = S.how === 'family';
    const members = fam ? `<div class="gp-members">${[['', 'Whole family']].concat(S.ids.map(id => [id, (clientOf(id) || {}).cmsName || id])).map(([id, n]) =>
      `<button class="${S.member === id ? 'a' : ''}" onclick="GoalMap.pick('${jq(id)}')">${esc(n)}${id && id === S.headId ? ' · head' : ''}</button>`).join('')}</div>` : '';
    el.innerHTML = `<main>${brand()}
      <div class="gp-top"><h1>${esc(title())}</h1><div class="gp-act"><span class="mut">As on ${esc(typeof fmtDate === 'function' ? fmtDate(new Date().toISOString().slice(0, 10)) : new Date().toISOString().slice(0, 10))} · New version</span>
        <button class="pri" onclick="GoalMap.pdf()">Download PDF report</button><button onclick="GoalMap.close()">✕ Close</button></div></div>
      <div class="mut">Every figure is read from BOSS when this page opens: the goals from the Blueprint and Goals tab, the funds and SIPs mapped to them, and the firm's planning returns.</div>
      ${members}<nav>${['Dashboard', 'Goals and mapping', 'Assumptions'].map(t => `<button class="${t === S.tab ? 'a' : ''}" onclick="GoalMap.tab('${jq(t)}')">${t}</button>`).join('')}</nav>
      <div id="gpView">${body()}</div>
      <div class="card disc"><b>Disclaimers</b><ul>${DISC.map(x => '<li>' + esc(x) + '</li>').join('')}</ul></div></main>`;
  }
  function css() {
    if (document.getElementById('gpmCss')) return;
    const s = document.createElement('style'); s.id = 'gpmCss';
    s.textContent = GP_CSS;
    document.head.appendChild(s);
  }
  const GP_CSS = `
#gpmOverlay{--gp-bg:#f3f8f8;--gp-card:#fff;--gp-ink:#0d2b2e;--gp-mut:#54707a;--gp-line:#d5e5e6;--gp-teal:#0b5d63;--gp-on:#fff;--gp-or:#f26a0a;position:fixed;inset:0;z-index:4100;overflow:auto;background:var(--gp-bg);color:var(--gp-ink);font-size:14px;line-height:1.5}
html.dark #gpmOverlay{--gp-bg:#071d20;--gp-card:#0d2a2e;--gp-ink:#e6f4f4;--gp-mut:#93b4b8;--gp-line:#1e474c;--gp-teal:#2aa6ad;--gp-on:#04191b;--gp-or:#ff8a2b}
#gpmOverlay *{box-sizing:border-box}#gpmOverlay main{max-width:1060px;margin:auto;padding:16px}
#gpmOverlay h1{font-size:22px;margin:0;color:var(--gp-teal)}#gpmOverlay h2{font-size:17px;margin:0 0 8px}
#gpmOverlay .gp-top{display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center;margin:6px 0}
#gpmOverlay .gp-act{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#gpmOverlay nav{display:flex;gap:4px;flex-wrap:wrap;margin:14px 0;border-bottom:3px solid var(--gp-teal)}
#gpmOverlay button{font:inherit;cursor:pointer;border:1px solid var(--gp-line);background:var(--gp-card);color:var(--gp-ink);border-radius:6px;padding:6px 12px}
#gpmOverlay nav button{border-radius:8px 8px 0 0;border:0}#gpmOverlay nav button.a,#gpmOverlay .pri,#gpmOverlay .gp-members button.a{background:var(--gp-teal);color:var(--gp-on)}
#gpmOverlay .gp-members{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px}#gpmOverlay .gp-members button{border-radius:16px}
#gpmOverlay .card{background:var(--gp-card);border:1px solid var(--gp-line);border-radius:12px;padding:14px;margin-bottom:14px}
#gpmOverlay .gp-un{border-left:4px solid var(--gp-or)}
#gpmOverlay .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
#gpmOverlay label{display:block;font-size:12px;color:var(--gp-mut)}#gpmOverlay input{width:100%;font:inherit;padding:6px 8px;border:1px solid var(--gp-line);border-radius:6px;background:var(--gp-bg);color:var(--gp-ink)}
#gpmOverlay .v{font-size:18px;font-weight:700}#gpmOverlay .mut{color:var(--gp-mut);font-size:12px}#gpmOverlay .or{color:var(--gp-or)}
#gpmOverlay .scroll{overflow-x:auto}#gpmOverlay table{border-collapse:collapse;width:100%;min-width:640px;margin:8px 0}#gpmOverlay th,#gpmOverlay td{text-align:left;padding:5px;font-size:12px;border-bottom:1px solid var(--gp-line)}
#gpmOverlay .bar{display:flex;height:16px;border-radius:8px;overflow:hidden;margin:10px 0 4px;background:repeating-linear-gradient(135deg,var(--gp-line) 0 5px,transparent 5px 10px)}
#gpmOverlay .bar i{background:var(--gp-teal)}#gpmOverlay .bar b{background:var(--gp-or)}
#gpmOverlay .map{position:relative;min-width:600px}#gpmOverlay .row{display:grid;grid-template-columns:190px 1fr 56px;gap:10px;align-items:center;padding:7px 0}
#gpmOverlay .track{position:relative;height:30px}#gpmOverlay .road{position:absolute;top:13px;left:0;height:4px;border-radius:2px;background:var(--gp-line)}#gpmOverlay .road i{display:block;height:100%;background:var(--gp-teal);border-radius:2px}
#gpmOverlay .stop{position:absolute;top:0;width:30px;height:30px;margin-left:-15px;border-radius:50%;display:grid;place-items:center}#gpmOverlay .stop span{width:20px;height:20px;border-radius:50%;background:var(--gp-card)}
#gpmOverlay .cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,440px),1fr));gap:14px}#gpmOverlay .cards .card{margin:0}
#gpmOverlay .sum{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:14px}@media(max-width:640px){#gpmOverlay .sum{grid-template-columns:1fr 1fr}}
#gpmOverlay .sum>div{background:var(--gp-card);border:1px solid var(--gp-line);border-top:4px solid var(--gp-teal);border-radius:10px;padding:12px;text-align:center;min-width:0}#gpmOverlay .sum>div:nth-child(n+4){border-top-color:var(--gp-or)}
#gpmOverlay .win{background:#08774b;color:#fff;font-weight:700;font-size:18px;text-align:center;border-radius:10px;padding:10px;margin-bottom:8px}#gpmOverlay .goal:has(.win){box-shadow:0 0 0 4px #14b877}
#gpmOverlay .pill{display:inline-block;background:#08774b;color:#fff;border-radius:10px;padding:0 8px;font-size:11px}
#gpmOverlay .brand{display:flex;flex-wrap:wrap;gap:14px;justify-content:space-between;align-items:center;background:#fff;color:#0d2b2e;border-radius:12px;border-bottom:5px solid #f26a0a;padding:10px 14px;margin-bottom:12px}
#gpmOverlay .brand b{font-size:18px;color:#0b5d63}#gpmOverlay .brand div{text-align:right;font-size:12px}#gpmOverlay .brand img{max-width:220px;max-height:80px;height:auto}
#gpmOverlay .disc{font-size:11px;color:var(--gp-mut)}
#gpmOverlay .th0{--c1:#06464d;--c2:#0f7c84}#gpmOverlay .th1{--c1:#9a3c00;--c2:#cc5a06}#gpmOverlay .th2{--c1:#075a75;--c2:#0b7f8c}#gpmOverlay .th3{--c1:#7a2e12;--c2:#b84a14}#gpmOverlay .th4{--c1:#0a4f3f;--c2:#13806a}
#gpmOverlay .goal{background:color-mix(in srgb,var(--c2) 11%,var(--gp-card));border-top:5px solid var(--c2);overflow:hidden}
#gpmOverlay .hd{display:flex;gap:12px;align-items:center;margin:-14px -14px 12px;padding:14px;background:linear-gradient(115deg,var(--c1),var(--c2));color:#fff}#gpmOverlay .hd h2{margin:0}
#gpmOverlay .ic{font-size:30px;width:52px;height:52px;border-radius:50%;background:#fff3;display:grid;place-items:center;flex:none}
#gpmOverlay .q{display:grid;grid-template-columns:1fr 1fr;gap:8px}#gpmOverlay .q>div{background:var(--gp-card);border-radius:10px;padding:10px;min-width:0}#gpmOverlay .q>div:nth-child(even){text-align:right}#gpmOverlay .q .v{font-size:20px}
#gpmOverlay .q>.ach{display:flex;justify-content:flex-end;align-items:center;gap:8px}#gpmOverlay .dial{width:58px;height:58px;border-radius:50%;flex:none;display:grid;place-items:center}#gpmOverlay .dial span{width:42px;height:42px;border-radius:50%;background:var(--gp-card)}
#gpmOverlay .need{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}#gpmOverlay .need>div{flex:1;min-width:130px;border:2px dashed var(--gp-or);border-radius:10px;padding:8px;background:var(--gp-card)}
@media print{body>*:not(#gpmOverlay){display:none!important}#gpmOverlay{position:static;overflow:visible;--gp-bg:#fff}#gpmOverlay .gp-act button,#gpmOverlay nav,#gpmOverlay .gp-members{display:none}
  #gpmOverlay .card,#gpmOverlay .goal{break-inside:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact}#gpmOverlay .hd,#gpmOverlay .bar,#gpmOverlay .dial,#gpmOverlay .stop,#gpmOverlay .win,#gpmOverlay .pill{-webkit-print-color-adjust:exact;print-color-adjust:exact}}`;

  /* Opened from ReviewReport.open once "New version" and Family / Individual are chosen. */
  function open(clientId, how, fam) {
    const c = clientOf(clientId);
    if (!c) return;
    if (typeof recordOpenToMe === 'function' && !recordOpenToMe('CMS', c)) { alert('You do not have access to this client.'); return; }
    S.clientId = clientId; S.how = how === 'family' && fam ? 'family' : 'individual';
    S.ids = S.how === 'family' ? fam.ids.slice() : [clientId]; S.headId = S.how === 'family' ? fam.headId : clientId;
    S.tab = 'Dashboard'; S.member = '';
    css();
    let el = document.getElementById('gpmOverlay');
    if (!el) { el = document.createElement('div'); el.id = 'gpmOverlay'; document.body.appendChild(el); }
    el.hidden = false;
    draw();
    el.scrollTop = 0;
  }
  function close() {
    const el = document.getElementById('gpmOverlay');
    if (el) { el.hidden = true; el.innerHTML = ''; }
    if (typeof render === 'function') render();
  }
  /* The PDF: the whole report — dashboard, each goal's mapping, assumptions, disclaimers — printed from
     the browser (Save as PDF). No outside library is loaded. */
  function pdf() {
    const all = goalRows(memberIds());
    const view = document.getElementById('gpView');
    if (!view) return;
    const keep = view.innerHTML;
    view.innerHTML = dash(all) + '<h2 style="margin-top:16px">Goals and mapping</h2>' + mapping(all) + assumptions(all);
    const t = document.title; document.title = 'Finowise-goal-report-' + title().split(' · ')[0].replace(/[^a-z0-9]+/gi, '-') + '-' + new Date().toISOString().slice(0, 10);
    const done = () => { view.innerHTML = keep; document.title = t; window.removeEventListener('afterprint', done); };
    window.addEventListener('afterprint', done);
    try { window.print(); } finally { setTimeout(() => { if (document.title !== t) done(); }, 1500); }
  }
  return {
    open, close, pdf, goalRows, project,
    tab(t) { S.tab = t; draw(); },
    pick(id) { S.member = id; draw(); },
    setStep(v) { const n = Math.max(0, Math.min(50, Number(v) || 0)); try { localStorage.setItem(STEP_KEY, String(n)); } catch (e) { /* private mode */ } draw(); },
    _state: S
  };
})();
