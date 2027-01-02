/* =====================================================================
   CLIENT-WISE AUM & SIP UPLOAD AUDIT (30-12-2026)

   Asked: "add a option in report section where we see and download client
   wise aum or sip file uploaded or not and show the value and number of
   different file so that we audit our system".

   Reports › Operations & KPIs › AUM & SIP Upload Audit. One row per client
   the person may see (repClients: the same visibility as every report):
     · AUM file — uploaded or not, how many different files, on which
       platforms (with each platform's file count), the latest upload date;
     · SIP file — the same;
     · the values the screens count: book AUM (current value) and live SIP
       per month, with the number of live SIP lines;
     · every distinct file behind the client, AUM and SIP together.
   A file is one upload (a client-wise statement, a platform-wise bulk file,
   a hand entry) or one batch of the older platform import. A bulk file
   counts once for each client whose rows are in it. Upload rows that match
   no client are counted on their own, so nothing goes missing from the
   audit. Filters: search, what is missing, platform. Download: the rows
   shown, as an Excel sheet. Read-only: nothing here changes any data.
   ===================================================================== */
window._ua = window._ua || {q: '', show: '', platform: ''};

function uaKindOf(u){ return u && u.kind === 'sip' ? 'sip' : 'aum'; }
function uaLabel(p){ return typeof impPlatformLabel === 'function' ? impPlatformLabel(p) : (p || '—'); }

/* Everything the report shows, worked out once per draw. */
function uaData(){
  const per = new Map();       // clientId → {aum:{files:Map(id→{platform,at}),}, sip:{…}}
  const slot = id => { if(!per.has(id)) per.set(id, {aum: new Map(), sip: new Map()}); return per.get(id); };
  let unmatchedRows = 0;
  const unmatchedFiles = new Set();
  const st = typeof maState === 'function' ? maState() : {all: []};
  (st.all || []).forEach(r=>{
    const u = r._u; if(!u) return;
    const cid = r._c && r._c.clientId;
    if(!cid){ unmatchedRows++; unmatchedFiles.add(u.id); return; }
    const k = uaKindOf(u);
    const m = slot(cid)[k];
    if(!m.has(u.id)) m.set(u.id, {platform: u.platform || '—', at: String(u.snapshotDate || u.at || '').slice(0, 10), file: u.file || '',
      how: u.manual ? 'Entered by hand' : u.uploadType === 'client' ? 'Client-wise' : 'Platform-wise (bulk)'});
  });
  /* the older platform import: each batch is a file */
  [['platformHoldings', 'aum'], ['platformSips', 'sip']].forEach(([store, k])=>{
    (DB[store] || []).forEach(h=>{
      if(!h || h.deletedAt || !h.clientId || h.source === 'multiasset') return;
      const id = 'L:' + (h.batchId || h.platform || '?');
      const m = slot(h.clientId)[k];
      if(!m.has(id)) m.set(id, {platform: uaLabel(h.platform), at: String(h.reportAsOn || h.asOf || '').slice(0, 10), file: h.file || '', how: 'Older platform import'});
    });
  });
  const live = new Map();       // clientId → live SIP lines
  (DB.platformSips || []).forEach(x=>{ if(x && !x.deletedAt && x.clientId) live.set(x.clientId, (live.get(x.clientId) || 0) + 1); });
  const side = m => {
    const files = Array.from(m.values());
    const plats = new Map();
    files.forEach(f=>plats.set(f.platform, (plats.get(f.platform) || 0) + 1));
    const latest = files.reduce((a, f)=>f.at > a ? f.at : a, '');
    return {n: files.length, platforms: Array.from(plats).sort((a, b)=>a[0].localeCompare(b[0])),
      latest, bulk: files.filter(f=>/bulk/i.test(f.how)).length};
  };
  const rows = (typeof repClients === 'function' ? repClients() : []).map(({c, aum, sip})=>{
    const p = per.get(c.id) || {aum: new Map(), sip: new Map()};
    const ids = new Set([...p.aum.keys(), ...p.sip.keys()]);
    return {c, aum: side(p.aum), sip: side(p.sip), files: ids.size, aumValue: numVal(aum), sipValue: numVal(sip), liveSips: live.get(c.id) || 0};
  });
  return {rows, unmatchedRows, unmatchedFiles: unmatchedFiles.size,
    totalFiles: (typeof maUploads === 'function' ? maUploads().length : 0)};
}

const UA_SHOW = [['', 'Every client'], ['hasAum', 'AUM file uploaded'], ['hasSip', 'SIP file uploaded'], ['both', 'AUM and SIP file uploaded'], ['noAum', 'No AUM file'], ['noSip', 'No SIP file'],
  ['none', 'Neither file'], ['aumNoValue', 'AUM file but value 0'], ['multi', 'More than one AUM file']];
function uaFilter(rows){
  const s = window._ua, q = String(s.q || '').trim().toLowerCase();
  return rows.filter(r=>{
    if(s.show === 'hasAum' && !r.aum.n) return false;
    if(s.show === 'hasSip' && !r.sip.n) return false;
    if(s.show === 'both' && !(r.aum.n && r.sip.n)) return false;
    if(s.show === 'noAum' && r.aum.n) return false;
    if(s.show === 'noSip' && r.sip.n) return false;
    if(s.show === 'none' && (r.aum.n || r.sip.n)) return false;
    if(s.show === 'aumNoValue' && !(r.aum.n && !r.aumValue)) return false;
    if(s.show === 'multi' && r.aum.n < 2) return false;
    if(s.platform && !r.aum.platforms.concat(r.sip.platforms).some(p=>p[0] === s.platform)) return false;
    if(q && ![r.c.cmsName, r.c.pan, r.c.id, typeof clientCode === 'function' ? clientCode(r.c) : '', teamName(r.c.rmName), r.c.branch]
      .some(v=>String(v || '').toLowerCase().indexOf(q) >= 0)) return false;
    return true;
  });
}
function uaSet(k, v){ window._ua[k] = v; render(); }
const uaPlat = side => side.platforms.map(p=>p[0] + (p[1] > 1 ? ' (' + p[1] + ')' : '')).join(', ');

function uaView(){
  const D = uaData(), s = window._ua;
  const rows = uaFilter(D.rows).sort((a, b)=>String(a.c.cmsName || '').localeCompare(String(b.c.cmsName || '')));
  const all = D.rows;
  const n = f => all.filter(f).length;
  const platforms = [...new Set(all.flatMap(r=>r.aum.platforms.concat(r.sip.platforms).map(p=>p[0])))].sort();
  const yes = (side, label) => side.n
    ? `<span class="badge ok">${side.n} file${side.n === 1 ? '' : 's'}</span><div class="small-note" style="margin:2px 0 0">${esc(uaPlat(side))}${side.latest ? ' · latest ' + esc(fmtDate(side.latest)) : ''}</div>`
    : `<span class="badge danger">No ${label} file</span>`;
  return `
    ${kpiCards([
      {label: 'Clients', value: all.length, tone: 'info', onclick: "uaSet('show','')", selected: !s.show},
      {label: 'AUM file uploaded', value: n(r=>r.aum.n), tone: 'ok', onclick: "uaSet('show','hasAum')", selected: s.show === 'hasAum'},
      {label: 'No AUM file', value: n(r=>!r.aum.n), tone: 'danger', onclick: "uaSet('show','noAum')", selected: s.show === 'noAum'},
      {label: 'SIP file uploaded', value: n(r=>r.sip.n), tone: 'ok', onclick: "uaSet('show','hasSip')", selected: s.show === 'hasSip'},
      {label: 'No SIP file', value: n(r=>!r.sip.n), tone: 'warn', onclick: "uaSet('show','noSip')", selected: s.show === 'noSip'},
      {label: 'Neither file', value: n(r=>!r.aum.n && !r.sip.n), tone: 'purple', onclick: "uaSet('show','none')", selected: s.show === 'none'}])}
    <div class="small-note" style="margin:6px 0 12px">
      ${D.totalFiles} uploaded file${D.totalFiles === 1 ? '' : 's'} on record ·
      book AUM ${money(all.reduce((t, r)=>t + r.aumValue, 0))} · live SIP ${money(all.reduce((t, r)=>t + r.sipValue, 0))}/month
      ${D.unmatchedRows ? ` · <b style="color:var(--danger)">${D.unmatchedRows} uploaded row${D.unmatchedRows === 1 ? '' : 's'} in ${D.unmatchedFiles} file${D.unmatchedFiles === 1 ? '' : 's'} match no client</b> — they count for nobody until the client is added or matched` : ''}
    </div>
    <div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:10px">
      <input id="f_uaQ" class="search" placeholder="Search client, PAN, code, RM, branch…" value="${esc(s.q || '')}" style="max-width:280px" onchange="uaSet('q', this.value)">
      <select id="f_uaShow" onchange="uaSet('show', this.value)">${UA_SHOW.map(([v, l])=>`<option value="${v}" ${s.show === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
      <select id="f_uaPlatform" onchange="uaSet('platform', this.value)"><option value="">Every platform</option>${platforms.map(p=>`<option ${s.platform === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select>
      <span style="flex:1"></span>
      <span class="small-note" style="margin:0">${rows.length} of ${all.length} client${all.length === 1 ? '' : 's'}</span>
      <button class="btn sm primary" id="uaDownload" onclick="uaDownload()">⬇ Download Excel</button>
    </div>
    ${rows.length ? `<div class="table-wrap"><table id="uaTable"><thead><tr>
        <th>Client</th><th>RM · Branch</th><th>AUM file</th><th style="text-align:right">AUM (current)</th>
        <th>SIP file</th><th style="text-align:right">Live SIP / month</th><th style="text-align:right">Files</th></tr></thead><tbody>
      ${rows.map(r=>`<tr data-ua="${esc(r.c.id)}">
        <td><a href="javascript:void 0" onclick="window._clientTab='portfolio'; navigate('cms','${jsq(r.c.id)}')"><b>${esc(r.c.cmsName || '—')}</b></a>
          <div class="small-note" style="margin:0">${esc(typeof clientCode === 'function' ? clientCode(r.c) : r.c.id)}${r.c.pan ? ' · ' + esc(r.c.pan) : ''}</div></td>
        <td>${esc(teamName(r.c.rmName))}<div class="small-note" style="margin:0">${esc(r.c.branch || '—')}</div></td>
        <td>${yes(r.aum, 'AUM')}</td>
        <td style="text-align:right">${r.aumValue ? money(r.aumValue) : '—'}</td>
        <td>${yes(r.sip, 'SIP')}</td>
        <td style="text-align:right">${r.sipValue ? money(r.sipValue) : '—'}${r.liveSips ? `<div class="small-note" style="margin:0">${r.liveSips} SIP${r.liveSips === 1 ? '' : 's'}</div>` : ''}</td>
        <td style="text-align:right"><b>${r.files}</b></td></tr>`).join('')}
    </tbody></table></div>` : `<div class="empty">No client matches these filters.</div>`}`;
}

function uaDownload(){
  const D = uaData();
  const rows = uaFilter(D.rows).sort((a, b)=>String(a.c.cmsName || '').localeCompare(String(b.c.cmsName || '')));
  const head = ['Client', 'Client code', 'PAN', 'RM', 'Branch',
    'AUM file uploaded', 'AUM files', 'AUM platforms', 'Latest AUM upload', 'AUM (current value)',
    'SIP file uploaded', 'SIP files', 'SIP platforms', 'Latest SIP upload', 'Live SIP per month', 'Live SIP lines', 'Different files (AUM + SIP)'];
  const body = rows.map(r=>[r.c.cmsName || '', typeof clientCode === 'function' ? clientCode(r.c) : r.c.id, r.c.pan || '', teamName(r.c.rmName), r.c.branch || '',
    r.aum.n ? 'Yes' : 'No', r.aum.n, uaPlat(r.aum), r.aum.latest ? fmtDate(r.aum.latest) : '', r.aumValue,
    r.sip.n ? 'Yes' : 'No', r.sip.n, uaPlat(r.sip), r.sip.latest ? fmtDate(r.sip.latest) : '', r.sipValue, r.liveSips, r.files]);
  const today = typeof maToday === 'function' ? maToday() : new Date().toISOString().slice(0, 10);
  downloadXlsx([{name: 'Upload audit', rows: [head].concat(body)}], 'BOSS_AUM_SIP_upload_audit_' + today + '.xlsx');
  if(typeof logAudit === 'function') logAudit('Reports', 'uploadAudit', 'AUM & SIP upload audit downloaded', [{field: 'Clients', oldValue: '', newValue: String(rows.length)}]);
}
