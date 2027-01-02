/* =====================================================================
   PORTFOLIO DUPLICATE AUDIT (28-12-2026)

   Setup › Platform files › Duplicate audit. Asked: find the clients whose AUM or SIP was added more than
   once by earlier uploads, show the client, folio, AUM, SIP and the suspected duplicate amount, tell a
   legitimate repeated folio from a repeated upload, and let the admin remove the extra record.

   What it reads (multi-asset.js): every upload's rows, the figures as BOSS counts them now (maState —
   the newest full report replaces the older one), and the figures as BOSS counted them before 28-12-2026
   (maCountRows(…, false) — the newest row of each holding).

   What it finds, per client:
     A. Older upload still added — rows of an older report that the old rule kept adding on top of the
        newer report. The new rule already leaves them out; the old version can be removed to tidy up.
     B. Same portfolio uploaded twice — two uploads holding exactly the same rows for a client + category
        + platform (same holdings, folios and values), whatever the file was called.
     C. Counted twice now — after the new rule, the same folio + scheme with the same value (or the same
        SIP: amount and start) still counted more than once. "Remove this record" takes one out.
     D. Legitimate separate records — the same folio + scheme more than once with different values, or
        imported as separate copies on purpose. Shown so they are not mistaken for duplicates; nothing to do.

   Removing never deletes what was uploaded: a record is taken out the way a hand removal is (a newer hand
   entry, maSaveManual), and an old version through the upload's own Remove — both audited, both undoable.
   ===================================================================== */
const PDA = {q: '', type: '', last: null};

function pdaMay(){ return typeof isAdmin === 'function' && (isAdmin() || (typeof canAdmin === 'function' && canAdmin('manageModuleSettings'))); }
function pdaAum(r){ return r && r._u && r._u.kind !== 'sip' && r.product !== MA_LOANS ? (Number(r.current_value) || 0) : 0; }
function pdaSip(r){ return r && r._u && r._u.kind === 'sip' && r.live !== false ? (Number(r.monthly_amount) || Number(r.sip_amount) || 0) : 0; }
function pdaAmt(r){ return pdaAum(r) + pdaSip(r); }
/* The holding's identity as the screens read it (multi-asset.js maState idKey). */
function pdaIdKey(r){
  return r._c.ck + '|' + r.product + '|' + (r.product === 'MF' ? '' : r.platform_key) + '|'
    + String(r.identifier || '').toLowerCase() + '|' + (String(r.isin || '').toUpperCase() || String(r.security_name || '').toLowerCase());
}
/* The same record, field for field (no file, version or upload date). */
function pdaSig(r){
  const skip = {as_of: 1, cid: 1, client_name: 1, manual: 1};
  const o = {};
  Object.keys(r).sort().forEach(k=>{ if(skip[k]) return; const v = r[k]; o[k] = typeof v === 'number' ? Math.round(v * 100) / 100 : v; });
  return JSON.stringify(o);
}
/* Same folio + same scheme (however the platform spells it) + same value: a repeat, not a second record. */
function pdaDupKey(r){
  const scheme = (typeof maSchemeKey === 'function' && maSchemeKey(r.security_name)) || String(r.isin || '').toUpperCase() || maKey(r.security_name);
  const base = r._c.ck + '|' + (r._u.kind === 'sip' ? 'sip' : 'aum') + '|' + r.product + '|' + maKey(r.identifier) + '|' + scheme;
  return {group: base, exact: base + '|' + (r._u.kind === 'sip'
    ? Math.round(Number(r.sip_amount) || 0) + '|' + String(r.start_date || '')
    : Math.round(Number(r.current_value) || 0) + '|' + Math.round((Number(r.quantity) || 0) * 1000))};
}
function pdaClientOf(r){
  const c = r._c || {};
  const rec = c.clientId ? (DB.clients || []).find(x=>x && x.id === c.clientId) : null;
  return {ck: c.ck, clientId: c.clientId || '', name: (rec && rec.cmsName) || c.name || MA_UNASSIGNED, pan: c.pan || (rec && rec.pan) || '',
    code: rec ? (rec.clientCode || rec.ucc || '') : ''};
}
function pdaUpLabel(u){ return u ? (u.file || '') + ' · v' + (u.version || '') + (u.uploadType === 'platform' ? ' (Platform Wise)' : u.manual ? ' (by hand)' : '') + (u.at ? ' · ' + String(u.at).slice(0, 10) : '') : ''; }

function pdaScan(){
  if(typeof maState !== 'function') return {findings: [], clients: 0};
  if(typeof maInvalidate === 'function') maInvalidate();
  const st = maState();
  const nowRows = st.holdings.concat(st.sips);
  const legacy = maCountRows(st.all, false);
  const legacyRows = legacy.holdings.concat(legacy.sips);
  const nowSet = new Set(nowRows), legacySet = new Set(legacyRows);
  const newerOf = new Map();
  nowRows.forEach(x=>{ if(!maIsFullReport(x._u)) return; const k = maScopeKey(x); if(!newerOf.has(k) || (x._u.seq || 0) > (newerOf.get(k).seq || 0)) newerOf.set(k, x._u); });
  const findings = [];
  const add = (type, r, extra) => findings.push(Object.assign({type, client: pdaClientOf(r), product: r.product, platform: r.platform,
    folio: r.identifier || '', scheme: r.security_name || r.isin || '', kind: r._u.kind === 'sip' ? 'SIP' : 'AUM',
    aum: pdaAum(r), sip: pdaSip(r), row: r}, extra));

  /* A. counted under the old rule, left out now */
  const oldOnly = legacyRows.filter(r=>!nowSet.has(r) && pdaAmt(r) > 0);
  const supersededIds = new Set((st.superseded || []).map(r=>r._u.id));
  oldOnly.forEach(r=>{
    const newer = newerOf.get(maScopeKey(r)) || null;
    add('older', r, {dup: pdaAmt(r), uploads: [r._u], newer,
      note: 'Counted before 28-12-2026 on top of ' + (newer ? pdaUpLabel(newer) : 'the newer report') + '. Left out now.'});
  });

  /* B. the same rows for a client + scope in two uploads */
  const byScope = new Map();
  st.all.forEach(r=>{ if(r.removed) return; const k = maScopeKey(r); if(!byScope.has(k)) byScope.set(k, new Map());
    const m = byScope.get(k); if(!m.has(r._u)) m.set(r._u, []); m.get(r._u).push(r); });
  const twinOf = new Map();          // upload → set of scopes it is a twin in
  byScope.forEach(m=>{
    const seen = new Map();
    Array.from(m.entries()).sort((a, b)=>(a[0].seq || 0) - (b[0].seq || 0)).forEach(([u, rows])=>{
      const sig = rows.map(pdaSig).sort().join('\n');
      if(seen.has(sig)){
        const first = seen.get(sig), sample = rows[0];
        const counted = rows.some(r=>legacySet.has(r)) && m.get(first).some(r=>legacySet.has(r));
        if(!twinOf.has(first)) twinOf.set(first, 0); twinOf.set(first, twinOf.get(first) + 1);
        add('twice', sample, {aum: rows.reduce((n, r)=>n + pdaAum(r), 0), sip: rows.reduce((n, r)=>n + pdaSip(r), 0), folio: rows.length > 1 ? rows.length + ' records' : sample.identifier || '',
          scheme: rows.length > 1 ? Array.from(new Set(rows.map(r=>r.security_name).filter(Boolean))).slice(0, 3).join(', ') : sample.security_name || '',
          dup: counted ? rows.reduce((n, r)=>n + pdaAmt(r), 0) : 0, uploads: [first, u], older: first,
          note: 'Same ' + rows.length + ' record' + (rows.length === 1 ? '' : 's') + ' as ' + pdaUpLabel(first) + (counted ? ' — both were added before 28-12-2026' : '') + '.'});
      } else seen.set(sig, u);
    });
  });
  /* an older copy can be removed only when every client + scope in it has a later identical copy */
  const scopesOf = new Map();
  st.all.forEach(r=>{ if(!scopesOf.has(r._u)) scopesOf.set(r._u, new Set()); scopesOf.get(r._u).add(maScopeKey(r)); });
  findings.filter(f=>f.type === 'twice').forEach(f=>{ f.removable = (twinOf.get(f.older) || 0) >= (scopesOf.get(f.older) || new Set()).size; });
  findings.filter(f=>f.type === 'older').forEach(f=>{ const u = f.uploads[0];
    f.removable = supersededIds.has(u.id) && !st.currentUploads.has(u.id); });

  /* C and D. what is still counted, more than once */
  const groups = new Map();
  nowRows.forEach(r=>{ const k = pdaDupKey(r); if(!groups.has(k.group)) groups.set(k.group, []); groups.get(k.group).push({r, exact: k.exact}); });
  groups.forEach(list=>{
    if(list.length < 2) return;
    const byExact = new Map();
    list.forEach(x=>{ if(!byExact.has(x.exact)) byExact.set(x.exact, []); byExact.get(x.exact).push(x.r); });
    byExact.forEach(rows=>{
      const plain = rows.filter(r=>!r.dup_ok);
      if(plain.length > 1){
        plain.forEach((r, i)=>add('counted', r, {dup: i === 0 ? 0 : pdaAmt(r), keep: i === 0, uploads: [r._u],
          note: i === 0 ? 'The copy kept.' : 'Same folio, scheme and value as another record counted for this client (' + pdaUpLabel(plain[0]._u) + ').'}));
      }
      rows.filter(r=>r.dup_ok).forEach(r=>add('legit', r, {dup: 0, uploads: [r._u], note: 'Imported as a separate record on purpose ("Import duplicate rows too").'}));
    });
    if(byExact.size > 1) list.filter(x=>!x.r.dup_ok && (byExact.get(x.exact) || []).length === 1).forEach(x=>add('legit', x.r, {dup: 0, uploads: [x.r._u],
      note: 'Same folio and scheme as ' + (list.length - 1) + ' other record' + (list.length === 2 ? '' : 's') + ' with a different value or SIP — a separate record.'}));
  });

  const affected = new Set(findings.filter(f=>f.type !== 'legit' && f.dup > 0).map(f=>f.client.ck));
  const sum = (type, k) => findings.filter(f=>f.type === type).reduce((n, f)=>n + (k === 'dup' ? f.dup : f[k]), 0);
  const res = {at: new Date().toISOString(), findings, affected: affected.size,
    oldAum: findings.filter(f=>f.type === 'older').reduce((n, f)=>n + f.aum, 0), oldSip: findings.filter(f=>f.type === 'older').reduce((n, f)=>n + f.sip, 0),
    nowAum: findings.filter(f=>f.type === 'counted').reduce((n, f)=>n + (f.keep ? 0 : f.aum), 0), nowSip: findings.filter(f=>f.type === 'counted').reduce((n, f)=>n + (f.keep ? 0 : f.sip), 0),
    twice: findings.filter(f=>f.type === 'twice').length, legit: findings.filter(f=>f.type === 'legit').length, sum};
  PDA.last = res;
  return res;
}

const PDA_TYPES = {
  older:   ['warn',   'Older upload still added',       'Fixed: left out of AUM / SIP now'],
  twice:   ['warn',   'Same portfolio uploaded twice',  'Fixed: counted once now'],
  counted: ['danger', 'Counted twice now',              'Needs action'],
  legit:   ['muted',  'Legitimate separate record',     'Nothing to do'],
};
function pdaHtml(){
  if(!pdaMay()) return '<div class="empty">Only an administrator can run the Portfolio Duplicate Audit.</div>';
  if(typeof maUploads !== 'function' || !maUploads().length) return '<div class="empty">No portfolio has been uploaded yet.</div>';
  const R = PDA.last || pdaScan();
  const q = maKey(PDA.q);
  const list = R.findings.filter(f=>(!PDA.type || f.type === PDA.type) && (!q || maKey(f.client.name + ' ' + f.client.clientId + ' ' + f.client.pan + ' ' + f.folio + ' ' + f.scheme + ' ' + f.platform).indexOf(q) >= 0))
    .sort((a, b)=>(a.type === 'legit') - (b.type === 'legit') || String(a.client.name).localeCompare(String(b.client.name)) || b.dup - a.dup);
  const card = (label, value, sub, type) => `<div class="card pda-card ${PDA.type === type ? 'pda-on' : ''}" style="flex:1;min-width:170px;cursor:${type !== undefined ? 'pointer' : 'default'}" ${type !== undefined ? `onclick="PDA.type=${type ? `'${type}'` : "''"}; render()"` : ''}>
    <div class="small-note" style="margin:0">${esc(label)}</div><div style="font-size:20px;font-weight:700">${value}</div><div class="small-note" style="margin:0">${esc(sub)}</div></div>`;
  const n = t => R.findings.filter(f=>f.type === t).length;
  const rows = list.slice(0, 1500).map(f=>{
    const i = R.findings.indexOf(f), t = PDA_TYPES[f.type];
    let act = '';
    if(f.type === 'counted' && !f.keep) act = f.client.clientId ? `<button class="btn sm danger" onclick="pdaRemoveRecord(${i})">Remove this record</button>` : '<span class="small-note">Not tied to a BOSS client</span>';
    else if((f.type === 'older' || f.type === 'twice') && f.removable) act = `<button class="btn sm" onclick="pdaRemoveUpload(${i})">Remove old copy</button>`;
    return `<tr data-pda="${f.type}">
      <td><span class="badge ${t[0]}">${esc(t[1])}</span><div class="small-note" style="margin:2px 0 0">${esc(t[2])}</div></td>
      <td><b>${esc(f.client.name)}</b><div class="small-note" style="margin:0">${esc(f.client.clientId || '—')}${f.client.pan ? ' · ' + esc(f.client.pan) : ''}</div></td>
      <td>${esc(f.product)} · ${esc(f.platform)}<div class="small-note" style="margin:0">${esc(f.kind)}</div></td>
      <td>${esc(f.folio || '—')}<div class="small-note" style="margin:0">${esc(String(f.scheme).slice(0, 80))}</div></td>
      <td style="text-align:right">${f.aum ? money(f.aum) : '—'}</td><td style="text-align:right">${f.sip ? money(f.sip) : '—'}</td>
      <td style="text-align:right;font-weight:700;color:var(--${f.dup ? 'danger' : 'muted'})">${f.dup ? money(f.dup) : '—'}</td>
      <td class="small-note" style="min-width:220px">${esc(f.note || '')}<div style="margin-top:2px">${esc((f.uploads || []).map(pdaUpLabel).join(' ⟷ '))}</div></td>
      <td>${act}</td></tr>`;
  }).join('');
  return `<div class="card" style="margin-bottom:12px">
      <div class="section-title" style="margin-top:0">Portfolio Duplicate Audit</div>
      <div class="small-note" style="margin:0 0 8px">Scans every client's uploaded portfolio for AUM or SIP added more than once. Since 28-12-2026 a newer
        portfolio report for a client, category and platform <b>replaces</b> the older one, and the same portfolio uploaded again is skipped, so older
        uploads are no longer added on top. Rows marked <b>Fixed</b> show what was counted twice before; <b>Counted twice now</b> needs a decision.
        Removing never deletes an upload's rows: it is a hand removal, on the audit trail, and can be undone from the upload history.</div>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <button class="btn" onclick="PDA.last=null; render()">Scan again</button>
        <button class="btn primary" onclick="pdaResync()">Apply corrected AUM &amp; SIP to every client</button>
        <button class="btn" onclick="pdaExport()">Download as Excel</button>
        <span class="small-note" style="margin:auto 0">Scanned ${esc(String(R.at).slice(11, 16))}</span></div></div>
    <div class="row" style="gap:10px;flex-wrap:wrap;margin-bottom:12px">
      ${card('Clients affected', R.affected, 'with an amount added more than once', '')}
      ${card('Older uploads still added (fixed)', money(R.oldAum) + (R.oldSip ? ' + SIP ' + money(R.oldSip) : ''), n('older') + ' record(s)', 'older')}
      ${card('Same portfolio uploaded twice', n('twice'), 'client + platform + category', 'twice')}
      ${card('Counted twice now', money(R.nowAum) + (R.nowSip ? ' + SIP ' + money(R.nowSip) : ''), n('counted') + ' record(s) — needs action', 'counted')}
      ${card('Legitimate separate records', n('legit'), 'same folio, a separate record', 'legit')}</div>
    <div class="row" style="gap:8px;margin-bottom:8px"><input id="pdaQ" placeholder="Search client, ID, PAN, folio, scheme, platform" value="${esc(PDA.q)}"
      oninput="PDA.q=this.value; clearTimeout(window._pdaT); window._pdaT=setTimeout(()=>{ render(); const e=document.getElementById('pdaQ'); if(e){ e.focus(); e.setSelectionRange(e.value.length, e.value.length); } }, 250)" style="max-width:380px">
      ${PDA.type ? `<button class="btn sm" onclick="PDA.type=''; render()">Show all</button>` : ''}</div>
    <div class="table-wrap" id="pdaTable"><table><thead><tr><th>Finding</th><th>Client · Client ID</th><th>Category · Platform</th><th>Folio · Scheme</th>
      <th style="text-align:right">AUM</th><th style="text-align:right">SIP / month</th><th style="text-align:right">Suspected duplicate</th><th>Why · Source</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="9" class="empty">No duplicate found.</td></tr>'}</tbody></table></div>
    ${list.length > 1500 ? `<div class="small-note">Showing 1,500 of ${list.length}. Download as Excel for all.</div>` : ''}`;
}

/* "Remove this record": the record is taken out as a hand removal for this client, platform and category —
   the other records under the same holding stay, so a legitimate second record is not lost. */
async function pdaRemoveRecord(i){
  if(!pdaMay()) return;
  const f = PDA.last && PDA.last.findings[i];
  if(!f || f.type !== 'counted' || f.keep || !f.client.clientId) return;
  const r = f.row, kind = r._u.kind === 'sip' ? 'sip' : 'aum';
  if(!confirm('Remove this record for ' + f.client.name + '?\n\n' + f.product + ' · ' + f.platform + ' · folio ' + (f.folio || '—') + '\n' + f.scheme
    + '\n' + (f.aum ? 'AUM ' + money(f.aum) : '') + (f.sip ? ' SIP ' + money(f.sip) + '/month' : '')
    + '\n\nThe copy it repeats stays. The uploaded file is not changed; this is saved as a hand removal and can be undone from the upload history.')) return;
  const st = maState();
  const list = kind === 'sip' ? st.sips : st.holdings;
  const key = pdaIdKey(r);
  const same = list.filter(x=>pdaIdKey(x) === key);
  let dropped = false;
  const rest = same.filter(x=>{ if(!dropped && x === r){ dropped = true; return false; } return true; });
  const clean = x => { const o = {}; Object.keys(x).forEach(k=>{ if(['client_name', 'pan', 'cid', 'product', 'manual'].indexOf(k) < 0) o[k] = x[k]; }); return o; };
  const rows = rest.length ? rest.map(clean) : [{security_name: r.security_name, isin: r.isin || null, identifier: r.identifier || null, level: r.level || null, removed: true}];
  try {
    await maSaveManual(f.client.clientId, r.platform, r.product, kind, rows, 'Removed as a duplicate (Portfolio Duplicate Audit): ' + (r.identifier || '') + ' ' + (r.security_name || ''));
  } catch(e){ alert('That did not work:\n\n' + ((e && e.message) || e)); return; }
  await logAudit('CMS', f.client.clientId, 'Portfolio duplicate removed', [
    {field: 'Record', oldValue: f.product + ' · ' + f.platform + ' · ' + (f.folio || '—') + ' · ' + f.scheme, newValue: 'removed'},
    {field: 'Amount', oldValue: (f.aum ? 'AUM ' + f.aum : '') + (f.sip ? ' SIP ' + f.sip : ''), newValue: ''},
    {field: 'From', oldValue: pdaUpLabel(r._u), newValue: ''}]);
  PDA.last = null;
  render();
}
async function pdaRemoveUpload(i){
  if(!pdaMay()) return;
  const f = PDA.last && PDA.last.findings[i];
  if(!f || !f.removable) return;
  const u = f.type === 'twice' ? f.older : f.uploads[0];
  if(!u || typeof maRemoveUpload !== 'function') return;
  await maRemoveUpload(u.id);          // asks, removes, audits and re-applies the figures
  PDA.last = null;
  render();
}
async function pdaResync(){
  if(!pdaMay()) return;
  if(!confirm('Apply the corrected AUM and SIP to every client?\n\nThe client pages, Book AUM, dashboards and reports are brought in line with '
    + 'the latest portfolio of each client (older uploads no longer added on top). No uploaded data is deleted.')) return;
  await maSyncCrm();
  await logAudit('Import', 'portfolio-dup-audit', 'Portfolio figures re-applied after the duplicate audit', [
    {field: 'Clients affected', oldValue: '', newValue: String((PDA.last || {}).affected || 0)}]);
  PDA.last = null;
  render();
  alert('Done. Every client\'s AUM and SIP now follow their latest portfolio.');
}
function pdaExport(){
  const R = PDA.last || pdaScan();
  const head = ['Finding', 'Status', 'Client', 'Client ID', 'PAN', 'Category', 'Platform', 'AUM / SIP', 'Folio', 'Scheme', 'AUM', 'SIP / month', 'Suspected duplicate', 'Why', 'Source'];
  const rows = R.findings.map(f=>[PDA_TYPES[f.type][1], PDA_TYPES[f.type][2], f.client.name, f.client.clientId, f.client.pan, f.product, f.platform, f.kind,
    f.folio, f.scheme, f.aum || '', f.sip || '', f.dup || '', f.note || '', (f.uploads || []).map(pdaUpLabel).join(' / ')]);
  downloadXlsx([{name: 'Duplicate audit', rows: [head].concat(rows)}], 'BOSS_portfolio_duplicate_audit_' + maToday() + '.xlsx');
}
