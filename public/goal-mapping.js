/* =====================================================================
   MAP GOAL TO FOLIO — CMS › client › Goals (22-12-2026)

   Asked for: a "Map Goal to Folio" option beside each goal's Edit, opening the goal's details with:
   1. Select Fund (AUM) — map the goal to a fund or investment the client holds;
   2. Mapping Type — Full Amount (the whole available corpus of that fund) or Partial Amount (typed in);
   3. Map SIP — link an existing SIP to the goal;
   4. Corpus Allocation — what is mapped to a goal is taken off the fund's available, unmapped corpus;
   5. No double mapping — corpus mapped to one goal is not available to another.

   WHY THE TRACKER SAID ₹0. Its "folios" were the client's completed transactions only — a client whose
   portfolio came in from a platform file (most of the book) had ₹28 lakh of AUM and nothing to map.
   The funds here are the client's holdings as the rest of BOSS counts them (clientBookAum):
     · the schemes in the uploaded AUM files (multi-asset.js, the newest version of each holding), plus
       any platform total entered the older way (platformHoldings not from those files);
     · when no platform has reported, the transaction ledger's folios (clientFolios), as before.
   SIPs likewise: the SIP book (platformSips), else the ledger's SIP transactions.

   STORE goalMappings, one row per mapping: {id, clientId, goalId, kind:'fund'|'sip', key, label, mode:
   'full'|'partial', amount, monthly, at, by, updatedAt, updatedBy}. A fund is named by a key that stays
   the same across uploads (product, platform, folio, ISIN or name), so a mapping survives the next file.
     · Partial: a fixed amount, never more than what the fund has left when it is made.
     · Full: whatever of the fund the partial mappings leave — so it follows the fund's value as it
       moves. A fund mapped in full has nothing left for any other goal.
     · If a fund's value falls below what is mapped to it, partial mappings are honoured in the order
       they were made and the rest get what is left; nothing is ever counted twice.
     · A SIP goes to one goal at a time.
   A folio tagged to a goal the older way (a transaction's goalId) still counts, unless the fund has
   been mapped here, which then takes over.
   ===================================================================== */
const GM_KEY = 'goalMappings';
function gmAll(){ return Array.isArray(DB[GM_KEY]) ? DB[GM_KEY] : (DB[GM_KEY] = []); }
function gmRowsOf(clientId){ return gmAll().filter(m=>m && !m.deletedAt && m.clientId === clientId); }
const gmLow = s => String(s || '').toLowerCase().trim();

/* ---- what the client holds ------------------------------------------------ */
function gmFunds(c){
  if(!c) return [];
  const out = new Map();
  const add = (key, f) => {
    const was = out.get(key);
    if(was){ was.value += f.value; return; }
    out.set(key, Object.assign({key}, f));
  };
  let source = '';
  if(typeof maState === 'function' && typeof maUploads === 'function' && maUploads().length){
    const ck = 'c:' + c.id;
    const loans = typeof MA_LOANS !== 'undefined' ? MA_LOANS : 'Loans';
    maState().holdings.filter(r=>r && r._c && r._c.ck === ck && r.product !== loans).forEach(r=>{
      const sum = r.level === 'summary';
      const key = sum ? 'ma|sum|' + r.product + '|' + gmLow(r.platform_key || r.platform)
        : 'ma|' + r.product + '|' + (r.product === 'MF' ? '' : gmLow(r.platform_key || r.platform)) + '|' + gmLow(r.identifier)
          + '|' + (String(r.isin || '').toUpperCase() || gmLow(r.security_name));
      add(key, {label: sum ? (r.platform + ' · ' + r.product + ' (platform total)') : (r.security_name || r.isin || 'Holding'),
        sub: [r.platform, r.product, r.identifier ? 'Folio ' + r.identifier : ''].filter(Boolean).join(' · '),
        value: numVal(r.current_value), source: 'upload'});
    });
    if(out.size) source = 'upload';
  }
  /* a platform total entered the older way (not from the uploaded files) */
  (DB.platformHoldings || []).filter(h=>h && !h.deletedAt && h.clientId === c.id && h.source !== 'multiasset').forEach(h=>{
    add('ph|' + gmLow(h.platform) + '|' + gmLow(h.product || h.report), {label: (h.platform || 'Platform') + (h.product ? ' · ' + h.product : '') + ' (platform total)',
      sub: 'Platform report' + (h.reportAsOn ? ' as on ' + fmtDate(h.reportAsOn) : ''), value: numVal(h.current), source: 'platform'});
    source = source || 'platform';
  });
  if(!out.size && typeof clientFolios === 'function'){
    clientFolios(c).forEach(f=>add('tx|' + f.id, {label: f.scheme || 'Folio', sub: f.folio ? 'Folio ' + f.folio : 'From the transaction ledger',
      value: numVal(f.amount), source: 'ledger', legacyGoal: f.goalId || ''}));
  }
  return Array.from(out.values()).filter(f=>f.value > 0 || gmRowsOf(c.id).some(m=>m.kind === 'fund' && m.key === f.key))
    .sort((a, b)=>b.value - a.value || a.label.localeCompare(b.label));
}
function gmSips(c){
  if(!c) return [];
  const book = (DB.platformSips || []).filter(s=>s && !s.deletedAt && s.clientId === c.id);
  if(book.length) return book.map(s=>({key: 'ps|' + (s.key || s.id), label: s.schemeName || s.platform || 'SIP',
    sub: [s.platform, s.product, s.folio ? 'Folio ' + s.folio : '', s.sipDate ? 'day ' + s.sipDate : ''].filter(Boolean).join(' · '),
    monthly: numVal(s.monthlyAmount || s.amount)}));
  return txnBusinessOnly((DB.transactions || []).filter(t=>t && !t.deletedAt && t.clientId === c.id
    && /SIP/i.test(t.transactionType || '') && t.status !== 'Rejected'))
    .map(t=>({key: 'tx|' + t.id, label: t.schemeId && typeof schemeName === 'function' ? schemeName(t.schemeId) : (t.productCategory || 'SIP'),
      sub: [t.folioNumber ? 'Folio ' + t.folioNumber : '', t.transactionType].filter(Boolean).join(' · '), monthly: numVal(t.amount)}));
}

/* ---- who has what of each fund ------------------------------------------------ */
/* {funds: [{...fund, mapped, available, parts:[{goalId, amount, mode, rowId}]}], byGoal: Map(goalId -> {amount, sip, funds, sips})} */
function gmAllocation(c){
  const funds = gmFunds(c), rows = gmRowsOf(c.id), sips = gmSips(c);
  const byGoal = new Map();
  const g = id => { if(!byGoal.has(id)) byGoal.set(id, {amount: 0, sip: 0, funds: [], sips: []}); return byGoal.get(id); };
  const fundRows = rows.filter(m=>m.kind === 'fund').sort((a, b)=>String(a.at || '').localeCompare(String(b.at || '')));
  const fundOut = funds.map(f=>{
    const mine = fundRows.filter(m=>m.key === f.key);
    let left = f.value;
    const parts = [];
    mine.filter(m=>m.mode !== 'full').forEach(m=>{ const a = Math.max(0, Math.min(numVal(m.amount), left)); left -= a; parts.push({goalId: m.goalId, amount: a, mode: 'partial', rowId: m.id, asked: numVal(m.amount)}); });
    const full = mine.find(m=>m.mode === 'full');
    if(full){ parts.push({goalId: full.goalId, amount: left, mode: 'full', rowId: full.id}); left = 0; }
    /* the older way: a ledger folio tagged to a goal, when the fund has not been mapped here */
    if(!mine.length && f.legacyGoal){ parts.push({goalId: f.legacyGoal, amount: left, mode: 'full', legacy: true}); left = 0; }
    parts.forEach(p=>{ const x = g(p.goalId); x.amount += p.amount; x.funds.push(Object.assign({fund: f}, p)); });
    return Object.assign({}, f, {mapped: f.value - left, available: Math.max(0, left), parts});
  });
  /* a mapping to a fund the client no longer holds: kept, shown, worth nothing */
  fundRows.filter(m=>!funds.some(f=>f.key === m.key)).forEach(m=>{
    g(m.goalId).funds.push({fund: {key: m.key, label: m.label || 'Fund', sub: 'no longer held', value: 0}, amount: 0, mode: m.mode, rowId: m.id, gone: true});
  });
  rows.filter(m=>m.kind === 'sip').forEach(m=>{
    const s = sips.find(x=>x.key === m.key);
    const x = g(m.goalId);
    x.sip += s ? s.monthly : 0;
    x.sips.push({sip: s || {key: m.key, label: m.label || 'SIP', sub: 'no longer running', monthly: 0}, rowId: m.id, gone: !s});
  });
  const total = fundOut.reduce((n, f)=>n + f.value, 0), mapped = fundOut.reduce((n, f)=>n + f.mapped, 0);
  return {funds: fundOut, sips, byGoal, total, mapped, unmapped: Math.max(0, total - mapped)};
}
let gmMemo = null;
function gmAlloc(c){
  /* worked out once per draw: the tracker, the summary and the table all ask */
  const n = gmAll().length + '|' + (DB.platformHoldings || []).length + '|' + (DB.platformSips || []).length + '|' + (DB.transactions || []).length;
  if(gmMemo && gmMemo.id === c.id && gmMemo.n === n && gmMemo.t === Date.now() >> 8) return gmMemo.a;
  const a = gmAllocation(c);
  gmMemo = {id: c.id, n, t: Date.now() >> 8, a};
  return a;
}
function gmGoalMapped(c, goalId){ return (gmAlloc(c).byGoal.get(goalId) || {amount: 0, sip: 0, funds: [], sips: []}); }

/* ---- the Goal Details window ------------------------------------------------ */
function gmState(){ return window._gm = window._gm || {}; }
function gmGoalOf(c, goalId){ return (typeof clientGoals === 'function' ? clientGoals(c) : []).find(g=>g.id === goalId) || null; }
function openGoalMap(goalId, clientId){
  if(!can('CMS', 'edit')){ alert('You do not have permission.'); return; }
  const c = recById(DB.clients, clientId), g = c && gmGoalOf(c, goalId);
  if(!g){ alert('That goal is no longer on file.'); return; }
  window._gm = {goalId, clientId, fund: '', mode: 'full', amount: '', sip: '', msg: ''};
  gmMemo = null;
  openModal('Goal details — ' + esc(g.name), `<div id="gmBody">${gmBodyHtml()}</div>`,
    `<button class="btn" onclick="closeModal(); render()">Done</button>`, {wide: true});
}
function gmPaint(){ gmMemo = null; const b = document.getElementById('gmBody'); if(b) b.innerHTML = gmBodyHtml(); }
function gmSet(k, v){ const st = gmState(); st[k] = v; if(k === 'fund'){ st.amount = ''; } st.msg = ''; gmPaint(); }
function gmBodyHtml(){
  const st = gmState(), c = recById(DB.clients, st.clientId), g = c && gmGoalOf(c, st.goalId);
  if(!g) return '<div class="empty">That goal is no longer on file.</div>';
  const a = gmAlloc(c), mine = a.byGoal.get(g.id) || {amount: 0, sip: 0, funds: [], sips: []};
  const target = numVal(g.target), plan = typeof goalPlanFor === 'function' ? goalPlanFor(g, mine.amount) : null;
  const need = plan && plan.monthly ? Math.max(0, plan.monthly - mine.sip) : 0;
  const nameOf = id => { const x = gmGoalOf(c, id); return x ? x.name : 'another goal'; };
  /* WHAT IS LEFT, AND ONLY WHAT IS LEFT (24-12-2026). The list offered a fund already mapped in full to this
     goal as "₹1,60,817 available" — its own mapping counted as free again — so it read as mappable twice.
     Only funds with an unmapped balance are offered, each with what is mapped and what is left; a further
     mapping on a fund this goal already holds part of is added to that part, up to what is left. */
  const open = a.funds.filter(f=>f.available >= 1);
  const full = a.funds.length - open.length;
  const fund = open.find(f=>f.key === st.fund) || null;
  const mineOnFund = fund ? fund.parts.find(p=>p.goalId === g.id && !p.legacy) : null;
  const canTake = fund ? fund.available : 0;
  const sipTaken = new Map(gmRowsOf(c.id).filter(m=>m.kind === 'sip').map(m=>[m.key, m.goalId]));
  const kpi = (l, v, n, tone) => `<div class="cp-cov1"><label>${esc(l)}</label><div class="${tone || ''}">${v}</div>${n ? `<i>${esc(n)}</i>` : ''}</div>`;
  return `
    ${st.msg ? `<div class="badge ${st.msgTone || 'ok'}" role="status" id="gmMsg" style="margin-bottom:8px">${esc(st.msg)}</div>` : ''}
    <div class="cp-cov"><div class="cp-covrow">
      ${kpi('Target', inr(target), g.targetDate ? 'by ' + fmtDate(g.targetDate) : 'no target date')}
      ${kpi('Mapped corpus', inr(Math.round(mine.amount)), target ? Math.min(100, Math.round(mine.amount / target * 100)) + '% of the target' : '', 'ok')}
      ${kpi('Still required', inr(Math.max(0, Math.round(target - mine.amount))), g.priority ? g.priority + ' priority' : '')}
      ${kpi('SIP mapped', inr(Math.round(mine.sip)) + '/mo', need ? 'top-up needed ' + inr(Math.round(need)) + '/mo' : (plan && plan.monthly === 0 ? 'on track' : ''), 'ok')}
      ${kpi('Unmapped corpus', inr(Math.round(a.unmapped)), 'of ' + inr(Math.round(a.total)) + ' AUM')}
    </div></div>

    <div class="section-title">Mapped to this goal</div>
    ${mine.funds.length || mine.sips.length ? `<div class="table-wrap"><table id="gmMapped" data-nopage><thead><tr><th>Fund / SIP</th><th>Type</th><th style="text-align:right">Amount</th><th></th></tr></thead><tbody>
      ${mine.funds.map(p=>`<tr data-gm-row="${esc(p.rowId || '')}"><td><b>${esc(p.fund.label)}</b><div class="small-note" style="margin:0">${esc(p.fund.sub || '')}</div></td>
        <td>${p.legacy ? 'Tagged folio' : p.mode === 'full' ? 'Full amount' : 'Partial amount'}${p.gone ? ' <span class="badge warn">no longer held</span>' : ''}${p.mode === 'partial' && p.asked > p.amount ? ` <span class="badge warn" title="The fund is now worth less than was mapped">${inr(p.asked)} asked</span>` : ''}</td>
        <td style="text-align:right">${inr(Math.round(p.amount))}</td>
        <td style="text-align:right">${p.rowId ? `<button class="btn ghost sm" style="color:var(--danger)" onclick="gmRemove('${jsq(p.rowId)}')">Unmap</button>` : ''}</td></tr>`).join('')}
      ${mine.sips.map(p=>`<tr data-gm-row="${esc(p.rowId)}"><td><b>${esc(p.sip.label)}</b><div class="small-note" style="margin:0">${esc(p.sip.sub || '')}</div></td>
        <td>SIP${p.gone ? ' <span class="badge warn">no longer running</span>' : ''}</td><td style="text-align:right">${inr(Math.round(p.sip.monthly))}/mo</td>
        <td style="text-align:right"><button class="btn ghost sm" style="color:var(--danger)" onclick="gmRemove('${jsq(p.rowId)}')">Unlink</button></td></tr>`).join('')}
    </tbody></table></div>` : '<div class="small-note" style="margin:0">Nothing is mapped to this goal yet.</div>'}

    <div class="section-title">1. Select fund (AUM)</div>
    ${a.funds.length ? `<div class="field" style="margin:0">
      <select id="gmFund" data-picked="1" onchange="gmSet('fund', this.value)">
        <option value="">Choose a fund or investment…</option>
        ${open.map(f=>`<option value="${esc(f.key)}" ${st.fund === f.key ? 'selected' : ''}>${esc(f.label)} — ${f.mapped >= 1 ? inr(Math.round(f.mapped)) + ' mapped · ' : ''}${inr(Math.round(f.available))} available</option>`).join('')}
      </select></div>
      ${full ? `<div class="small-note" id="gmFullNote" style="margin:4px 0 0">${full} fund${full === 1 ? ' is' : 's are'} fully mapped and not listed \u2014 unmap ${full === 1 ? 'it' : 'one'} to free its corpus.</div>` : ''}
      ${!open.length ? '<div class="small-note" style="margin:4px 0 0">Every fund is fully mapped: nothing is left to map.</div>' : ''}
      ${fund ? `<div class="small-note" id="gmFundInfo">${esc(fund.sub || '')} · Value <b>${inr(Math.round(fund.value))}</b>
        · Already mapped <b>${inr(Math.round(fund.mapped))}</b>${fund.parts.length ? ' (' + fund.parts.map(p=>esc(p.goalId === g.id ? 'this goal' : nameOf(p.goalId)) + ' ' + inr(Math.round(p.amount))).join(', ') + ')' : ''}
        · Available <b>${inr(Math.round(canTake))}</b>${mineOnFund ? ' \u2014 mapped here is added to the ' + inr(Math.round(mineOnFund.amount)) + ' this goal holds' : ''}</div>

      <div class="section-title">2. Choose mapping type</div>
      <div class="row" style="gap:18px;flex-wrap:wrap">
        <label class="row" style="gap:6px"><input type="radio" name="gmMode" value="full" ${st.mode !== 'partial' ? 'checked' : ''} onchange="gmSet('mode','full')"> <span><b>Full amount</b> — all ${inr(Math.round(canTake))} available</span></label>
        <label class="row" style="gap:6px"><input type="radio" name="gmMode" value="partial" ${st.mode === 'partial' ? 'checked' : ''} onchange="gmSet('mode','partial')"> <span><b>Partial amount</b> — enter how much</span></label>
      </div>
      ${st.mode === 'partial' ? `<div class="field" style="max-width:260px;margin-top:8px"><label for="gmAmount">Amount (₹)</label>
        <input type="text" id="gmAmount" inputmode="decimal" value="${esc(st.amount || '')}" placeholder="up to ${esc(String(Math.floor(canTake)))}" oninput="gmState().amount=this.value">
        <div class="small-note" style="margin:4px 0 0">At most ${inr(Math.round(canTake))}, what is left of this fund.</div></div>` : ''}
      <div class="row" style="justify-content:flex-end;margin-top:8px"><button class="btn primary" id="gmMapFund" onclick="gmMapFund()">Map fund to goal</button></div>` : ''}`
      : '<div class="small-note" style="margin:0">This client holds nothing to map yet — no uploaded AUM file, platform report or completed transaction.</div>'}

    <div class="section-title">3. Map SIP</div>
    ${a.sips.length ? `<div class="row" style="gap:8px;flex-wrap:wrap;align-items:flex-end">
      <div class="field" style="margin:0;flex:1;min-width:260px"><select id="gmSip" data-picked="1" onchange="gmState().sip=this.value">
        <option value="">Choose a SIP…</option>
        ${a.sips.map(s=>{ const to = sipTaken.get(s.key);
          return `<option value="${esc(s.key)}" ${st.sip === s.key ? 'selected' : ''} ${to ? 'disabled' : ''}>${esc(s.label)} — ${inr(Math.round(s.monthly))}/mo${to ? (to === g.id ? ' · linked to this goal' : ' · linked to ' + esc(nameOf(to))) : ''}</option>`; }).join('')}
      </select></div>
      <button class="btn" id="gmMapSip" onclick="gmMapSip()">Link SIP to goal</button></div>`
      : '<div class="small-note" style="margin:0">No running SIP on file for this client.</div>'}
    <div class="small-note">Corpus mapped to a goal is taken off what is available: no other goal can map it again.
      A full mapping takes what is left of the fund and follows its value; a partial mapping is the amount entered.</div>`;
}
function gmFlash(msg, tone){ const st = gmState(); st.msg = msg; st.msgTone = tone || 'ok'; gmPaint(); }
async function gmMapFund(){
  const st = gmState(), c = recById(DB.clients, st.clientId), g = c && gmGoalOf(c, st.goalId);
  if(!g || !can('CMS', 'edit')) return;
  gmMemo = null;
  const a = gmAllocation(c), f = a.funds.find(x=>x.key === st.fund);
  if(!f){ alert('Choose a fund first.'); return; }
  const existing = gmRowsOf(c.id).find(m=>m.kind === 'fund' && m.key === f.key && m.goalId === g.id);
  const held = existing ? (f.parts.find(p=>p.rowId === existing.id) || {amount: 0}).amount : 0;
  /* only what is left unmapped can be mapped — what this goal holds already stays as it is */
  const canTake = f.available;
  if(!(canTake >= 1)){ alert('Nothing of this fund is left to map: it is fully mapped' + (held ? ' (' + inr(Math.round(held)) + ' to this goal)' : '') + '.'); return; }
  let amount = canTake, mode = st.mode === 'partial' ? 'partial' : 'full';
  if(mode === 'partial'){
    amount = numVal(String(st.amount || '').replace(/[, ₹]/g, ''));
    if(!(amount > 0)){ alert('Enter the amount to map.'); return; }
    if(amount > canTake + 0.5){ alert('Only ' + inr(Math.round(canTake)) + ' of this fund is available — ' + inr(Math.round(f.mapped)) + ' of it is already mapped.'); return; }
    amount = Math.round(Math.min(amount, canTake) * 100) / 100;
  }
  const now = new Date().toISOString();
  if(existing){
    /* a further part of a fund this goal already holds part of: added to it */
    const total = mode === 'partial' ? Math.round((held + amount) * 100) / 100 : '';
    Object.assign(existing, {mode, amount: total, label: f.label, updatedAt: now, updatedBy: currentUser});
  } else {
    gmAll().push({id: uid('GMP'), clientId: c.id, goalId: g.id, goalName: g.name, kind: 'fund', key: f.key, label: f.label,
      mode, amount: mode === 'partial' ? amount : '', at: now, by: currentUser});
  }
  if(await save(GM_KEY) === false) return;
  try { await logAudit('CMS', c.id, 'Goal Mapped to Folio', [{field: 'Goal', oldValue: '', newValue: g.name},
    {field: f.label, oldValue: held ? inr(Math.round(held)) : '', newValue: (mode === 'full' ? 'Full amount ' : 'Partial ') + inr(Math.round(amount))}]); } catch(e){}
  st.fund = ''; st.amount = ''; st.mode = 'full';
  gmFlash(f.label + ' mapped — ' + inr(Math.round(amount)));
}
async function gmMapSip(){
  const st = gmState(), c = recById(DB.clients, st.clientId), g = c && gmGoalOf(c, st.goalId);
  if(!g || !can('CMS', 'edit')) return;
  const sel = document.getElementById('gmSip'); if(sel) st.sip = sel.value;
  const s = gmSips(c).find(x=>x.key === st.sip);
  if(!s){ alert('Choose a SIP first.'); return; }
  const taken = gmRowsOf(c.id).find(m=>m.kind === 'sip' && m.key === s.key);
  if(taken){ alert(taken.goalId === g.id ? 'This SIP is already linked to this goal.' : 'This SIP is linked to ' + ((gmGoalOf(c, taken.goalId) || {}).name || 'another goal') + ' — unlink it there first.'); return; }
  const now = new Date().toISOString();
  gmAll().push({id: uid('GMP'), clientId: c.id, goalId: g.id, goalName: g.name, kind: 'sip', key: s.key, label: s.label, monthly: s.monthly, at: now, by: currentUser});
  if(await save(GM_KEY) === false) return;
  try { await logAudit('CMS', c.id, 'SIP Mapped to Goal', [{field: 'Goal', oldValue: '', newValue: g.name}, {field: s.label, oldValue: '', newValue: inr(Math.round(s.monthly)) + '/mo'}]); } catch(e){}
  st.sip = '';
  gmFlash(s.label + ' linked');
}
async function gmRemove(rowId){
  const m = gmAll().find(x=>x && x.id === rowId);
  if(!m || !can('CMS', 'edit')) return;
  if(!confirm('Unmap ' + (m.label || 'this') + ' from the goal? Its corpus becomes available again.')) return;
  m.deletedAt = new Date().toISOString(); m.deletedBy = currentUser;
  if(await save(GM_KEY) === false){ delete m.deletedAt; delete m.deletedBy; return; }
  /* said only when it is so: a refused unmap is put back by the server's copy, and used to read "unmapped" anyway */
  const now = gmAll().find(x=>x && x.id === rowId);
  if(!now || !now.deletedAt){ gmFlash((m.label || 'Mapping') + ' was not unmapped — the server did not accept it.', 'danger'); return; }
  try { await logAudit('CMS', m.clientId, m.kind === 'sip' ? 'SIP Unmapped from Goal' : 'Goal Unmapped from Folio', [{field: m.goalName || 'Goal', oldValue: m.label || '', newValue: ''}]); } catch(e){}
  gmFlash((m.label || 'Mapping') + ' unmapped');
}
/* a deleted goal lets go of what was mapped to it */
async function gmReleaseGoal(goalId){
  const now = new Date().toISOString();
  const mine = gmAll().filter(m=>m && !m.deletedAt && m.goalId === goalId);
  if(!mine.length) return;
  mine.forEach(m=>{ m.deletedAt = now; m.deletedBy = currentUser; m.note = 'goal deleted'; });
  await save(GM_KEY);
}
/* the fund table under the goals: what each holding is worth, what is mapped, what is left */
function gmFundsTableHtml(c, goals){
  const a = gmAlloc(c);
  if(!a.funds.length) return '';
  const nameOf = id => { const x = goals.find(g=>g.id === id); return x ? x.name : 'a goal no longer on file'; };
  return `<div class="table-wrap"><table id="gmFunds"><thead><tr><th>Fund / investment</th><th style="text-align:right">Value</th><th>Mapped to</th><th style="text-align:right">Available</th></tr></thead><tbody>
    ${a.funds.map(f=>`<tr><td><b>${esc(f.label)}</b><div class="small-note" style="margin:0">${esc(f.sub || '')}</div></td>
      <td style="text-align:right">${inr(Math.round(f.value))}</td>
      <td>${f.parts.length ? f.parts.map(p=>`<div>${esc(nameOf(p.goalId))} · ${inr(Math.round(p.amount))}${p.mode === 'full' ? ' <span class="small-note" style="margin:0">(full)</span>' : ''}</div>`).join('') : '<span class="small-note" style="margin:0">—</span>'}</td>
      <td style="text-align:right">${f.available > 0 ? inr(Math.round(f.available)) : '<span class="badge ok">fully mapped</span>'}</td></tr>`).join('')}
    <tr style="background:var(--bg)"><td><b>All holdings</b></td><td style="text-align:right"><b>${inr(Math.round(a.total))}</b></td>
      <td><b>${inr(Math.round(a.mapped))}</b> mapped</td><td style="text-align:right"><b>${inr(Math.round(a.unmapped))}</b></td></tr>
  </tbody></table></div>`;
}
