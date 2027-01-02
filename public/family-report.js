/* =====================================================================
   REPORTS › FAMILY-WISE REPORT (31-12-2026, b2c_Changes §6)

   Asked: a report by the client's family — the Family Head and every member mapped under them; the
   family's money consolidated beside each member's own (total AUM, total SIP, investment distribution,
   portfolio, transactions and performance); filters by family head, branch, partner and date range, as the
   person's permissions allow; and an export. "The report should use the existing family mapping in the CRM
   and should not create separate or duplicate family records."

   It reads only. The family is the one CMS already holds (familyHeadLookup — what familySync() /
   setFamilyMapping() keep in step with Family Mapping Type and Family or Individual): a head is a client
   whose familyHeadLookup is itself (or marked Family Head), its members are the clients pointing at it.
   The figures are the book figures every other report uses — clientBookAum / clientBookSip (the platform's
   report where there is one, the BOSS ledger where not) — and the clients are repClients(): the person's
   own scope, so nobody sees a family member they could not open in CMS.

   Filters: family head; branch and partner pick the families with at least one member in that branch / from
   that partner; the date range narrows the transactions (initiated in the range). Nothing is saved.
   ===================================================================== */
window._fam = window._fam || {head: '', branch: '', partner: '', from: '', to: '', open: ''};
function famHeadOf(c){
  if(!c) return '';
  const h = String(c.familyHeadLookup || '');
  if(h) return h;
  return c.familyMappingType === 'Family Head' ? c.id : '';
}
function famRelation(c, headId){ return c.id === headId ? 'Self (Family Head)' : (c.relationshipWithFamilyHead || 'Member'); }
function famTxnDate(t){ return String(t.initiatedDate || t.transactionDate || t.createdAt || '').slice(0, 10); }
/* One client's portfolio, as the book has it. */
function famClientBook(c){
  const hold = (DB.platformHoldings || []).filter(h=>h && !h.deletedAt && h.clientId === c.id);
  const dist = {};
  let invested = 0, current = 0;
  hold.forEach(h=>{
    invested += numVal(h.invested); current += numVal(h.current);
    const sl = h.sleeves && typeof h.sleeves === 'object' ? Object.keys(h.sleeves).filter(k=>numVal((h.sleeves[k] || {}).current) > 0) : [];
    if(sl.length) sl.forEach(k=>{ dist[k] = (dist[k] || 0) + numVal(h.sleeves[k].current); });
    else { const k = h.product || h.category || h.platform || 'Other'; dist[k] = (dist[k] || 0) + numVal(h.current); }
  });
  const aum = clientBookAum(c), sip = clientBookSip(c);
  if(!hold.length && aum > 0) dist['Recorded in BOSS'] = aum;
  return {aum, sip, invested: hold.length ? invested : null, current: hold.length ? current : null, dist, platforms: [...new Set(hold.map(h=>h.platform).filter(Boolean))]};
}
function famTxns(c, f){
  return txnBusinessOnly((DB.transactions || []).filter(t=>t && !t.deletedAt && t.clientId === c.id && t.status !== 'Rejected'))
    .filter(t=>{ const d = famTxnDate(t); return (!f.from || d >= f.from) && (!f.to || d <= f.to); });
}
function famData(){
  const f = window._fam;
  const rows = repClients().map(x=>x.c);
  const byHead = new Map();
  rows.forEach(c=>{ const h = famHeadOf(c); if(!h) return; if(!byHead.has(h)) byHead.set(h, []); byHead.get(h).push(c); });
  const fams = [];
  byHead.forEach((members, headId)=>{
    const head = recById(DB.clients || [], headId);
    if(f.head && headId !== f.head) return;
    if(f.branch && !members.some(m=>(m.branch || '') === f.branch)) return;
    if(f.partner && !members.some(m=>(m.referrerPartnerId || '') === f.partner)) return;
    members.sort((a, b)=>(a.id === headId ? -1 : b.id === headId ? 1 : String(a.cmsName || '').localeCompare(String(b.cmsName || ''))));
    const people = members.map(c=>{
      const book = famClientBook(c), txns = famTxns(c, f);
      const buy = txns.filter(t=>!/Redemption/i.test(t.transactionType || '')).reduce((s, t)=>s + numVal(t.amount), 0);
      const red = txns.filter(t=>/Redemption/i.test(t.transactionType || '')).reduce((s, t)=>s + numVal(t.amount), 0);
      return {c, book, txns, buy, red, rel: famRelation(c, headId)};
    });
    const dist = {};
    people.forEach(p=>Object.keys(p.book.dist).forEach(k=>{ dist[k] = (dist[k] || 0) + p.book.dist[k]; }));
    const withPf = people.filter(p=>p.book.invested !== null);
    fams.push({headId, head, headName: head ? head.cmsName : '(family head not in your access)', people,
      aum: people.reduce((s, p)=>s + p.book.aum, 0), sip: people.reduce((s, p)=>s + p.book.sip, 0),
      invested: withPf.length ? withPf.reduce((s, p)=>s + p.book.invested, 0) : null, current: withPf.length ? withPf.reduce((s, p)=>s + p.book.current, 0) : null,
      buy: people.reduce((s, p)=>s + p.buy, 0), red: people.reduce((s, p)=>s + p.red, 0), txns: people.reduce((s, p)=>s + p.txns.length, 0), dist,
      branch: (head && head.branch) || (members[0] && members[0].branch) || ''});
  });
  return fams.sort((a, b)=>b.aum - a.aum);
}
function famGain(inv, cur){ return inv && cur !== null ? ((cur - inv) / inv * 100) : null; }
function famPct(v){ return v === null || v === undefined || !isFinite(v) ? '—' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%'; }
function famHeads(){
  const seen = new Map();
  repClients().forEach(({c})=>{ const h = famHeadOf(c); if(h && !seen.has(h)) seen.set(h, clientName(h)); });
  return [...seen.entries()].sort((a, b)=>String(a[1]).localeCompare(String(b[1])));
}
function famView(){
  const f = window._fam, fams = famData();
  const members = fams.reduce((s, x)=>s + x.people.length, 0);
  const aum = fams.reduce((s, x)=>s + x.aum, 0), sip = fams.reduce((s, x)=>s + x.sip, 0);
  const branches = (DB.config.branches || []).map(b=>typeof b === 'string' ? b : b.name).filter(Boolean);
  const partners = (DB.partners || []).filter(p=>p && !p.deletedAt);
  const set = (k, v) => `window._fam.${k}=${v}; render()`;
  return `
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:10px" id="famFilters">
      <select class="list-sort" id="famHead" onchange="${set('head', 'this.value')}"><option value="">Every family</option>${famHeads().map(([id, n])=>`<option value="${esc(id)}" ${f.head === id ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>
      <select class="list-sort" id="famBranch" onchange="${set('branch', 'this.value')}"><option value="">Every branch</option>${branches.map(b=>`<option ${f.branch === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select>
      <select class="list-sort" id="famPartner" onchange="${set('partner', 'this.value')}"><option value="">Every partner</option>${partners.map(p=>`<option value="${esc(p.id)}" ${f.partner === p.id ? 'selected' : ''}>${esc(p.name || p.partnerName || p.id)}</option>`).join('')}</select>
      <label class="small-note" style="margin:0">Transactions from <input type="date" id="famFrom" value="${esc(f.from)}" onchange="${set('from', 'this.value')}"></label>
      <label class="small-note" style="margin:0">to <input type="date" id="famTo" value="${esc(f.to)}" onchange="${set('to', 'this.value')}"></label>
      ${f.head || f.branch || f.partner || f.from || f.to ? `<button class="btn sm ghost" onclick="Object.assign(window._fam,{head:'',branch:'',partner:'',from:'',to:''}); render()">Clear</button>` : ''}
      <span style="flex:1"></span>${can('CMS', 'export') || isAdmin() ? `<button class="btn" id="famExport" onclick="famDownload()">⬇ Download Excel</button>` : ''}
    </div>
    ${kpiCards([{label: 'Families', value: fams.length, tone: 'info'}, {label: 'Family members', value: members, tone: 'purple'},
      {label: 'Total AUM', value: money(aum), tone: 'ok'}, {label: 'Total SIP (monthly)', value: money(sip), tone: 'warn'}])}
    <div class="card" style="margin-top:10px"><div class="table-wrap"><table id="famTable"><thead><tr><th>Family Head</th><th>Members</th><th>Branch</th>
      <th style="text-align:right">Total AUM</th><th style="text-align:right">Total SIP</th><th style="text-align:right">Invested</th><th style="text-align:right">Gain</th><th style="text-align:right">Transactions</th></tr></thead><tbody>
      ${fams.map(x=>`<tr class="row-clickable" data-fam="${esc(x.headId)}" onclick="window._fam.open = window._fam.open === '${jsq(x.headId)}' ? '' : '${jsq(x.headId)}'; render()">
        <td><b>${esc(x.headName)}</b></td><td>${x.people.length}</td><td>${esc(x.branch || '—')}</td><td style="text-align:right"><b>${money(x.aum)}</b></td>
        <td style="text-align:right">${money(x.sip)}</td><td style="text-align:right">${x.invested === null ? '—' : money(x.invested)}</td>
        <td style="text-align:right">${famPct(famGain(x.invested, x.current))}</td><td style="text-align:right">${x.txns}</td></tr>
        ${f.open === x.headId ? `<tr><td colspan="8" style="background:var(--bg2, #f7f8fa)">${famDetailHtml(x)}</td></tr>` : ''}`).join('')
        || '<tr><td colspan="8" class="empty">No family is mapped among the clients you can see. Families are mapped in CMS (Family Mapping).</td></tr>'}
    </tbody></table></div></div>
    <div class="small-note">From the family mapping in CMS — nothing here creates or changes a family. AUM and SIP are the book figures (the platform report where there is one, the BOSS ledger where not).
      Branch and partner pick families with a member there; the dates narrow the transactions. Click a family for its members, distribution and transactions.</div>`;
}
function famDetailHtml(x){
  const total = Object.values(x.dist).reduce((s, v)=>s + v, 0);
  const dist = Object.entries(x.dist).sort((a, b)=>b[1] - a[1]);
  const txns = [].concat(...x.people.map(p=>p.txns.map(t=>({t, c: p.c})))).sort((a, b)=>famTxnDate(b.t).localeCompare(famTxnDate(a.t))).slice(0, 50);
  return `<div style="padding:6px 2px">
    <b>Members</b>
    <div class="table-wrap"><table id="famMembers"><thead><tr><th>Client</th><th>Relationship</th><th>PAN</th><th>Branch</th><th>RM</th><th style="text-align:right">AUM</th><th style="text-align:right">SIP</th>
      <th style="text-align:right">Invested</th><th style="text-align:right">Current</th><th style="text-align:right">Gain</th><th style="text-align:right">Bought</th><th style="text-align:right">Redeemed</th></tr></thead><tbody>
      ${x.people.map(p=>`<tr><td><a href="javascript:void(0)" onclick="navigate('cms','${jsq(p.c.id)}')">${esc(p.c.cmsName || p.c.id)}</a></td><td>${esc(p.rel)}</td><td>${esc(p.c.pan || p.c.panNumber || '')}</td>
        <td>${esc(p.c.branch || '')}</td><td>${esc(teamName(p.c.rmName))}</td><td style="text-align:right">${money(p.book.aum)}</td><td style="text-align:right">${money(p.book.sip)}</td>
        <td style="text-align:right">${p.book.invested === null ? '—' : money(p.book.invested)}</td><td style="text-align:right">${p.book.current === null ? '—' : money(p.book.current)}</td>
        <td style="text-align:right">${famPct(famGain(p.book.invested, p.book.current))}</td><td style="text-align:right">${money(p.buy)}</td><td style="text-align:right">${money(p.red)}</td></tr>`).join('')}
      <tr style="font-weight:600"><td>Family total</td><td></td><td></td><td></td><td></td><td style="text-align:right">${money(x.aum)}</td><td style="text-align:right">${money(x.sip)}</td>
        <td style="text-align:right">${x.invested === null ? '—' : money(x.invested)}</td><td style="text-align:right">${x.current === null ? '—' : money(x.current)}</td>
        <td style="text-align:right">${famPct(famGain(x.invested, x.current))}</td><td style="text-align:right">${money(x.buy)}</td><td style="text-align:right">${money(x.red)}</td></tr>
    </tbody></table></div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;margin-top:10px">
      <div><b>Investment distribution</b><div class="table-wrap"><table id="famDist"><thead><tr><th>Asset / product</th><th style="text-align:right">Value</th><th style="text-align:right">Share</th></tr></thead><tbody>
        ${dist.map(([k, v])=>`<tr><td>${esc(k)}</td><td style="text-align:right">${money(v)}</td><td style="text-align:right">${total ? (v / total * 100).toFixed(1) + '%' : '—'}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">No holdings.</td></tr>'}
      </tbody></table></div></div>
      <div><b>Transactions</b>${txns.length === 50 ? ' <span class="small-note" style="margin:0">(latest 50; the download has all)</span>' : ''}<div class="table-wrap"><table id="famTxns"><thead><tr><th>Date</th><th>Client</th><th>Type</th><th>Scheme</th><th style="text-align:right">Amount</th><th>Status</th></tr></thead><tbody>
        ${txns.map(({t, c})=>`<tr><td>${famTxnDate(t) ? fmtDate(famTxnDate(t)) : '—'}</td><td>${esc(c.cmsName || '')}</td><td>${esc(t.transactionType || '')}</td><td>${esc(t.schemeName || t.scheme || '')}</td>
          <td style="text-align:right">${money(numVal(t.amount))}</td><td>${esc(t.status || '')}</td></tr>`).join('') || '<tr><td colspan="6" class="empty">No transactions in this range.</td></tr>'}
      </tbody></table></div></div>
    </div></div>`;
}
function famDownload(){
  if(!(isAdmin() || can('CMS', 'export'))){ alert('Downloading needs CMS › Export.'); return; }
  const fams = famData();
  const fam = [['Family Head', 'Members', 'Branch', 'Total AUM', 'Total SIP', 'Invested', 'Current', 'Gain %', 'Bought (range)', 'Redeemed (range)', 'Transactions (range)']]
    .concat(fams.map(x=>[x.headName, x.people.length, x.branch, x.aum, x.sip, x.invested === null ? '' : x.invested, x.current === null ? '' : x.current,
      famGain(x.invested, x.current) === null ? '' : Number(famGain(x.invested, x.current).toFixed(2)), x.buy, x.red, x.txns]));
  const mem = [['Family Head', 'Client', 'Relationship', 'PAN', 'Branch', 'RM', 'Partner', 'AUM', 'SIP', 'Invested', 'Current', 'Gain %', 'Platforms', 'Bought (range)', 'Redeemed (range)']];
  const dist = [['Family Head', 'Asset / product', 'Value', 'Share %']];
  const tx = [['Family Head', 'Client', 'Date', 'Type', 'Scheme', 'Amount', 'Status']];
  fams.forEach(x=>{
    x.people.forEach(p=>{
      const partner = p.c.referrerPartnerId ? ((recById(DB.partners || [], p.c.referrerPartnerId) || {}).name || p.c.referrerPartnerId) : '';
      mem.push([x.headName, p.c.cmsName || p.c.id, p.rel, p.c.pan || p.c.panNumber || '', p.c.branch || '', teamName(p.c.rmName), partner, p.book.aum, p.book.sip,
        p.book.invested === null ? '' : p.book.invested, p.book.current === null ? '' : p.book.current,
        famGain(p.book.invested, p.book.current) === null ? '' : Number(famGain(p.book.invested, p.book.current).toFixed(2)), p.book.platforms.join(', '), p.buy, p.red]);
      p.txns.forEach(t=>tx.push([x.headName, p.c.cmsName || '', famTxnDate(t), t.transactionType || '', t.schemeName || t.scheme || '', numVal(t.amount), t.status || '']));
    });
    const total = Object.values(x.dist).reduce((s, v)=>s + v, 0);
    Object.entries(x.dist).forEach(([k, v])=>dist.push([x.headName, k, v, total ? Number((v / total * 100).toFixed(2)) : '']));
  });
  downloadXlsx([{name: 'Families', rows: fam}, {name: 'Members', rows: mem}, {name: 'Distribution', rows: dist}, {name: 'Transactions', rows: tx}],
    'BOSS_family_report_' + new Date().toISOString().slice(0, 10) + '.xlsx');
  if(typeof logAudit === 'function') logAudit('Reports', 'familyReport', 'Family-wise report downloaded', [{field: 'Families', oldValue: '', newValue: String(fams.length)}]);
}
