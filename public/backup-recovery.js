/* =====================================================================
   SETUP › IMPORT / EXPORT & BACKUP › BACKUP & RECOVERY (01-01-2027)
   The nightly encrypted backups in the firm's OneDrive (backup-server.js): history, run now, download,
   delete, recovery test, restore, settings, and the recovery key. Administrators only; the server checks.
   ===================================================================== */
var BK = {data: null, err: '', timer: 0, tab: 'history'};
var BK_DAYS = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

async function bkApi(method, url, body){
  const o = {method, headers: Object.assign({'Content-Type':'application/json'}, apiHeaders()), cache: 'no-store'};
  if(body !== undefined) o.body = JSON.stringify(body);
  const r = await fetch(url, o);
  let j = null; try { j = await r.json(); } catch(e) {}
  if(!r.ok || !j || j.ok === false) throw new Error((j && j.message) || ('The server answered ' + r.status));
  return j;
}
function bkSize(n){ n = Number(n) || 0; return n >= 1e9 ? (n/1e9).toFixed(2) + ' GB' : n >= 1e6 ? (n/1e6).toFixed(1) + ' MB' : n >= 1e3 ? (n/1e3).toFixed(0) + ' KB' : n + ' B'; }
function bkWhen(iso){ if(!iso) return ''; const t = new Date(new Date(iso).getTime() + 5.5*3600e3).toISOString(); return t.slice(8,10) + '-' + t.slice(5,7) + '-' + t.slice(0,4) + ' ' + t.slice(11,16) + ' IST'; }
function bkWho(id){ const t = id && typeof DB !== 'undefined' && (DB.team||[]).find(x=>x && x.id===id); return t ? t.name : (id || ''); }
function bkBadge(h){
  const c = {'Successful':'#15803d','Failed':'#b91c1c','In Progress':'#b45309','Deleted':'#64748b','Missing in OneDrive':'#b91c1c'}[h.status] || '#475569';
  return '<span class="bk-badge" style="background:' + c + '1a;color:' + c + ';border:1px solid ' + c + '55">' + esc(h.status) + '</span>';
}

function viewBackupRecovery(){
  if(!isAdmin()) return '<div class="card"><div class="small-note">Only an administrator manages backups.</div></div>';
  setTimeout(bkLoad, 0);
  return '<div id="bkRoot"><div class="card"><div class="small-note">Loading backups…</div></div></div>';
}
async function bkLoad(){
  try { BK.data = await bkApi('GET', '/api/backup/status'); BK.err = ''; }
  catch(e){ BK.err = e.message; }
  bkPaint();
}
function bkPaint(){
  const root = document.getElementById('bkRoot'); if(!root) return;
  clearTimeout(BK.timer);
  if(BK.err && !BK.data){ root.innerHTML = '<div class="card"><div class="small-note" style="color:var(--danger)">' + esc(BK.err) + '</div></div>'; return; }
  const d = BK.data, s = d.settings, lg = d.lastSuccess, job = d.job;
  const tabs = [['history','Backup History'],['restore','Restore'],['settings','Settings'],['security','Recovery Key & Security']];
  const okCount = d.history.filter(h=>h.status==='Successful').length;
  const lastTest = d.tests[0];
  root.innerHTML = `
    <style>
      .bk-badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11.5px;font-weight:600;white-space:nowrap}
      .bk-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0}
      .bk-tabs button{border:1px solid var(--border);background:#fff;border-radius:16px;padding:5px 14px;cursor:pointer;font-size:13px}
      .bk-tabs button.on{background:var(--navy,#1e3a5f);color:#fff;border-color:transparent}
      .bk-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px 18px}
      .bk-grid label{display:block;font-size:12px;color:var(--muted);margin-bottom:3px}
      .bk-days label{display:inline-flex;gap:3px;align-items:center;margin-right:8px;font-size:13px;color:inherit}
      .bk-bar{height:6px;background:#e2e8f0;border-radius:4px;overflow:hidden;margin-top:6px}
      .bk-bar > div{height:100%;background:var(--gold,#c9a227)}
      #bkRoot td .btn{padding:3px 9px;font-size:12px}
    </style>
    <div class="grid-kpi">
      <div class="kpi"><div class="num" style="font-size:15px">${lg ? esc(bkWhen(lg.createdAt)) : 'Never'}</div><div class="lbl">Last Successful Backup</div></div>
      <div class="kpi"><div class="num">${okCount}</div><div class="lbl">Backups in OneDrive</div></div>
      <div class="kpi"><div class="num" style="font-size:15px">${s.enabled ? esc(d.nextRun || '—') : 'Off'}</div><div class="lbl">Next Automatic Backup</div></div>
      <div class="kpi"><div class="num" style="font-size:15px">${lastTest ? (lastTest.ok ? '✓ ' : '✗ ') + esc(bkWhen(lastTest.at)) : 'Not yet'}</div><div class="lbl">Last Recovery Test</div></div>
    </div>
    <div class="card" style="border-left:3px solid ${d.connection.ok ? 'var(--success,#15803d)' : 'var(--danger)'}">
      <div class="row" style="justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
        <div>
          <b>OneDrive:</b> ${d.connection.ok ? esc(d.connection.user) + ' › <code>' + esc(d.connection.folder) + '</code>' : '<span style="color:var(--danger)">' + esc(d.connection.why) + '</span>'}
          ${d.retry ? '<div class="small-note" style="margin:4px 0 0;color:#b45309">The last backup failed; it is tried again at ' + esc(bkWhen(new Date(d.retry.at).toISOString())) + ' (retry ' + d.retry.count + ').</div>' : ''}
          ${d.marker && d.marker.state === 'rolled-back' ? '<div class="small-note" style="margin:4px 0 0;color:var(--danger)">The restore of ' + esc(d.marker.name) + ' failed its health check and the previous data was put back: ' + esc((d.marker.problems||[]).join('; ')) + '</div>' : ''}
        </div>
        <div class="row" style="gap:8px">
          <button class="btn" onclick="bkCheck()">Test connection</button>
          <button class="btn" onclick="bkRefresh()">Find backups in OneDrive</button>
          <button class="btn primary" id="bkRunBtn" ${job || !d.connection.ok ? 'disabled' : ''} onclick="bkRun(false)">▶ Back up now</button>
        </div>
      </div>
      ${job ? `<div style="margin-top:10px"><b>${esc(job.type === 'backup' ? 'Backup' : job.type === 'restore' ? 'Restore' : 'Recovery test')} running:</b> ${esc(job.phase)}${job.pct ? ' — ' + job.pct + '%' : ''}<div class="bk-bar"><div style="width:${job.pct || 3}%"></div></div></div>` : ''}
      <div class="small-note" id="bkMsg" style="margin:8px 0 0"></div>
    </div>
    <div class="bk-tabs">${tabs.map(t=>`<button class="${BK.tab===t[0]?'on':''}" onclick="BK.tab='${t[0]}';bkPaint()">${t[1]}</button>`).join('')}</div>
    ${BK.tab === 'history' ? bkHistory(d) : BK.tab === 'restore' ? bkRestorePane(d) : BK.tab === 'settings' ? bkSettings(d) : bkSecurity(d)}`;
  if(job) BK.timer = setTimeout(bkLoad, 2000);
}
function bkHistory(d){
  const rows = d.history;
  if(!rows.length) return '<div class="card"><div class="small-note">No backups yet. The first one runs at the next scheduled time, or press “Back up now”.</div></div>';
  return `<div class="table-wrap"><table id="bkTable"><thead><tr><th>Date / time</th><th>File name</th><th>Type</th><th>Size</th><th>Status</th><th>Verification</th><th>OneDrive location</th><th>By</th><th></th></tr></thead><tbody>
    ${rows.map(h=>`<tr data-id="${esc(h.id)}">
      <td style="white-space:nowrap">${esc(bkWhen(h.createdAt))}</td>
      <td><code style="font-size:11.5px">${esc(h.name)}</code></td>
      <td>${h.kind === 'full' ? 'Full' : 'Differential' + (h.baseName ? '<div class="small-note" style="margin:0">on ' + esc(h.baseName.slice(5, 18)) + '</div>' : '')}</td>
      <td style="white-space:nowrap">${h.size ? bkSize(h.size) : ''}</td>
      <td>${bkBadge(h)}${h.error ? '<div class="small-note" style="margin:2px 0 0;color:var(--danger);max-width:260px">' + esc(h.error) + '</div>' : ''}${h.attempts > 1 ? '<div class="small-note" style="margin:0">' + h.attempts + ' attempts</div>' : ''}</td>
      <td>${h.verified ? '<span style="color:#15803d">✓ ' + esc(h.verifyNote || 'Verified') + '</span>' : h.status === 'Successful' ? 'Not verified' : ''}</td>
      <td style="font-size:12px">${h.location ? esc(h.location.folder) : ''}</td>
      <td style="font-size:12px">${esc(h.trigger === 'schedule' ? 'Automatic' : h.trigger === 'retry' ? 'Automatic (retry)' : bkWho(h.by))}</td>
      <td style="white-space:nowrap">${h.status === 'Successful' ? `
        <a class="btn" href="/api/backup/download/${encodeURIComponent(h.id)}" target="_blank" rel="noopener" title="Download the encrypted file">⬇</a>
        <button class="btn" title="Recovery test: download, decrypt and validate in a scratch folder" onclick="bkTest('${esc(h.id)}')">Test</button>
        <button class="btn" style="color:var(--danger)" onclick="bkRestoreAsk('${esc(h.id)}')">Restore</button>` : ''}
        ${h.status !== 'Deleted' && h.status !== 'In Progress' ? `<button class="btn" title="Delete" onclick="bkDelete('${esc(h.id)}')">🗑</button>` : ''}</td>
    </tr>`).join('')}</tbody></table></div>
    ${d.tests.length ? `<div class="section-title">Recovery Tests</div><div class="table-wrap"><table><thead><tr><th>When</th><th>Backup</th><th>Result</th><th>Took</th></tr></thead><tbody>
      ${d.tests.map(t=>`<tr><td>${esc(bkWhen(t.at))}</td><td><code style="font-size:11.5px">${esc(t.name)}</code></td><td>${t.ok ? '<span style="color:#15803d">✓ Restorable — ' + t.stores + ' stores validated</span>' : '<span style="color:var(--danger)">✗ ' + esc((t.problems||[]).join('; ')) + '</span>'}</td><td>${(t.ms/1000).toFixed(1)} s</td></tr>`).join('')}
    </tbody></table></div>` : ''}`;
}
function bkRestorePane(d){
  const ok = d.history.filter(h=>h.status==='Successful');
  return `<div class="card" style="border-left:3px solid var(--danger)">
    <div class="section-title" style="margin-top:0">Restore the whole system from a backup</div>
    <p style="color:var(--muted);font-size:13px">This <b>replaces</b> everything in BOSS — every module's records, the sign-in accounts,
      connections, settings, templates and documents — with the backup as it was when it was taken. It does not merge.
      Before anything changes, the backup is downloaded from OneDrive, its checksums and encryption are checked, and it is
      extracted and validated in a separate folder. Only then is BOSS paused, today's data moved aside (kept on the server for 7 days),
      the backup put in place and BOSS restarted. After the restart BOSS checks the data against the backup; if anything does not
      match, it puts today's data back by itself. Everyone will be signed out for about a minute.</p>
    <p style="color:var(--muted);font-size:13px">On a brand-new server, use <code>node scripts/boss-restore.js</code> with the recovery key (see DEPLOY.md).</p>
    ${ok.length ? `<div class="row" style="gap:10px;align-items:center;flex-wrap:wrap">
      <select id="bkRestoreSel" style="min-width:380px">${ok.map(h=>`<option value="${esc(h.id)}">${esc(bkWhen(h.createdAt))} — ${h.kind==='full'?'Full':'Differential'} — ${bkSize(h.size)}</option>`).join('')}</select>
      <button class="btn" style="background:var(--danger);border-color:var(--danger);color:#fff" ${d.job ? 'disabled' : ''} onclick="bkRestoreAsk(document.getElementById('bkRestoreSel').value)">Restore this backup…</button>
    </div>` : '<div class="small-note">There is no successful backup to restore yet.</div>'}
  </div>
  ${d.restores.length ? `<div class="section-title">Restores</div><div class="table-wrap"><table><thead><tr><th>When</th><th>Backup</th><th>By</th><th>Result</th></tr></thead><tbody>
    ${d.restores.map(r=>`<tr><td>${esc(bkWhen(r.at))}</td><td><code style="font-size:11.5px">${esc(r.name)}</code></td><td>${esc(bkWho(r.by))}</td><td>${esc(r.status)}${r.problems ? ' — ' + esc(r.problems.join('; ')) : ''}</td></tr>`).join('')}
  </tbody></table></div>` : ''}`;
}
function bkSettings(d){
  const s = d.settings;
  const admins = d.accounts || [];
  const ck = (k, label) => `<label style="display:flex;gap:6px;align-items:center;color:inherit;font-size:13px"><input type="checkbox" data-bk="${k}" ${s[k] ? 'checked' : ''}> ${label}</label>`;
  const days = (k, vals) => `<div class="bk-days">${BK_DAYS.map((n,i)=>`<label><input type="checkbox" data-bkday="${k}" value="${i}" ${vals.indexOf(i)>=0?'checked':''}>${n}</label>`).join('')}</div>`;
  const people = (k) => `<select multiple data-bkmulti="${k}" style="min-width:230px;height:70px">${admins.map(a=>`<option value="${a.id}" ${(s[k]||[]).map(Number).indexOf(Number(a.id))>=0?'selected':''}>${esc(a.member || a.email)}</option>`).join('')}</select><div class="small-note" style="margin:2px 0 0">None selected = every administrator.</div>`;
  const team = (typeof DB !== 'undefined' && DB.team || []).filter(t=>t && !t.deletedAt && t.status !== 'Inactive');
  return `<div class="card"><div class="bk-grid">
    <div>${ck('enabled','Automatic backup ON')}</div>
    <div><label>Schedule</label><select data-bk="frequency">${[['daily','Daily'],['weekly','Weekly'],['custom','Custom days']].map(o=>`<option value="${o[0]}" ${s.frequency===o[0]?'selected':''}>${o[1]}</option>`).join('')}</select></div>
    <div><label>Backup time (IST, 24-hour)</label><input type="time" data-bk="time" value="${esc(s.time)}"></div>
    <div><label>Days (weekly: the first ticked; custom: every ticked day)</label>${days('days', (s.days||[]).map(Number))}</div>
    <div>${ck('incremental','Differential backups between full ones (only what changed)')}</div>
    <div><label>Full backup every</label><select data-bk="fullDay">${BK_DAYS.map((n,i)=>`<option value="${i}" ${Number(s.fullDay)===i?'selected':''}>${n}</option>`).join('')}</select></div>
    <div>${ck('includeMedia','Include the media folder (training videos, documents waiting for OneDrive)')}</div>
    <div><label>OneDrive account (whose OneDrive keeps the backups)</label><input data-bk="oneDriveUser" value="${esc(s.oneDriveUser)}" placeholder="backups@yourfirm.com — empty: the Microsoft 365 connection's documents account"></div>
    <div><label>OneDrive folder</label><input data-bk="folder" value="${esc(s.folder)}"></div>
    <div><label>Keep backups for (days)</label><input type="number" min="1" data-bk="retentionDays" value="${esc(s.retentionDays)}"></div>
    <div><label>Always keep at least (newest good backups)</label><input type="number" min="1" data-bk="keepMin" value="${esc(s.keepMin)}"></div>
    <div>${ck('retry','Retry automatically when a backup fails')}</div>
    <div><label>Retries / minutes between</label><div class="row" style="gap:6px"><input type="number" min="0" max="10" data-bk="retryTimes" value="${esc(s.retryTimes)}" style="width:70px"><input type="number" min="1" data-bk="retryGapMin" value="${esc(s.retryGapMin)}" style="width:80px"></div></div>
    <div><label>Recovery test</label><select data-bk="testEvery"><option value="weekly" ${s.testEvery==='weekly'?'selected':''}>Weekly</option><option value="off" ${s.testEvery==='off'?'selected':''}>Off</option></select>
      <div class="row" style="gap:6px;margin-top:4px"><select data-bk="testDay">${BK_DAYS.map((n,i)=>`<option value="${i}" ${Number(s.testDay)===i?'selected':''}>${n}</option>`).join('')}</select><input type="time" data-bk="testTime" value="${esc(s.testTime)}"></div></div>
    <div>${ck('notifyBoss','BOSS notifications')}${ck('notifyEmail','Email notifications')}${ck('notifyOnSuccess','Also tell when a backup succeeds (failures are always told)')}</div>
    <div><label>Who is told</label><select multiple data-bkmulti="notifyMemberIds" style="min-width:230px;height:70px">${team.map(t=>`<option value="${esc(t.id)}" ${(s.notifyMemberIds||[]).indexOf(t.id)>=0?'selected':''}>${esc(t.name)}</option>`).join('')}</select><div class="small-note" style="margin:2px 0 0">None selected = the administrators.</div></div>
    <div><label>May start a backup by hand</label>${people('manualAccounts')}</div>
    <div><label>May restore (and see the recovery key)</label>${people('restoreAccounts')}</div>
  </div>
  <div class="row" style="margin-top:14px;gap:8px"><button class="btn primary" onclick="bkSaveSettings()">Save settings</button></div></div>`;
}
function bkSecurity(d){
  return `<div class="card">
    <div class="section-title" style="margin-top:0">How backups are protected</div>
    <ul style="font-size:13px;line-height:1.7;margin:0 0 10px 18px">
      <li>Compressed and encrypted on this server (AES-256-GCM, a fresh key per file derived from the master key) before upload. OneDrive only ever holds encrypted files.</li>
      <li>The master key is kept on the server in <code>${esc(d.home)}/secrets.json</code> (readable only by BOSS), outside the data folder and never in any backup.</li>
      <li>Every file is checked after upload (OneDrive's QuickXorHash and size) and by SHA-256 before a restore; any altered byte is refused.</li>
      <li>OneDrive is reached with the Microsoft 365 application's own sign-in (Setup › Connections), not a person's password.</li>
      <li>Only administrators see this page; every backup, download, deletion, restore and view of the key is in the Audit Log.</li>
      <li>A new backup never removes an older one; expired backups are removed only after a newer one has succeeded, and the newest good full backup is always kept.</li>
    </ul>
    <div class="section-title">Recovery key</div>
    <p style="color:var(--muted);font-size:13px">If this server is lost, the backups can be opened only with this key. Write it down or keep it in the firm's password manager —
      <b>not</b> in OneDrive next to the backups. Key fingerprint: <code>${esc(d.keyId)}</code></p>
    <div id="bkKeyBox"><button class="btn" onclick="bkShowKey()">Show recovery key</button></div>
  </div>`;
}

function bkMsg(t, bad){ const m = document.getElementById('bkMsg'); if(m){ m.textContent = t; m.style.color = bad ? 'var(--danger)' : ''; } }
async function bkRun(full){
  try { BK.data = await bkApi('POST', '/api/backup/run', {full: !!full}); bkPaint(); bkMsg('Backup started.'); }
  catch(e){ bkMsg(e.message, true); }
}
async function bkCheck(){ bkMsg('Checking…'); try { const j = await bkApi('POST', '/api/backup/check'); bkMsg(j.message); } catch(e){ bkMsg(e.message, true); } }
async function bkRefresh(){
  bkMsg('Looking in OneDrive…');
  try { BK.data = await bkApi('POST', '/api/backup/refresh'); bkPaint(); bkMsg((BK.data.added ? BK.data.added + ' backup(s) found and added.' : 'Nothing new in OneDrive.') + (BK.data.missing ? ' ' + BK.data.missing + ' no longer in OneDrive.' : '')); }
  catch(e){ bkMsg(e.message, true); }
}
async function bkTest(id){
  try { BK.data = await bkApi('POST', '/api/backup/test', {id}); bkPaint(); bkMsg('Recovery test started — it downloads, decrypts and validates the backup in a scratch folder. Nothing in BOSS changes.'); }
  catch(e){ bkMsg(e.message, true); }
}
async function bkDelete(id){
  const h = BK.data.history.find(x=>x.id===id); if(!h) return;
  const deps = BK.data.history.filter(x=>x.base===id && x.status==='Successful');
  if(!confirm('Delete ' + h.name + ' from OneDrive?' + (deps.length ? '\n\n' + deps.length + ' differential backup(s) need it and are deleted with it.' : ''))) return;
  try { BK.data = await bkApi('POST', '/api/backup/delete', {id, cascade: deps.length > 0}); bkPaint(); bkMsg('Deleted.'); }
  catch(e){ bkMsg(e.message, true); }
}
function bkRestoreAsk(id){
  const h = BK.data.history.find(x=>x.id===id); if(!h) return;
  openModal('Restore ' + h.name + '?', `
    <p style="font-size:13.5px">BOSS will be put back to <b>${esc(bkWhen(h.createdAt))}</b>. Everything saved after that — in every module — is replaced.
      Today's data is kept on the server for 7 days and put back automatically if the restored data fails its checks.</p>
    <p style="font-size:13.5px">Everyone is signed out while BOSS restarts (about a minute).</p>
    <label style="font-size:13px">Type <b>RESTORE</b> to confirm</label>
    <input id="bkConfirm" autocomplete="off" style="width:100%;margin-top:4px">`,
    `<button class="btn" onclick="closeModal()">Cancel</button>
     <button class="btn" style="background:var(--danger);border-color:var(--danger);color:#fff" onclick="bkRestoreGo('${esc(id)}')">Restore</button>`);
}
async function bkRestoreGo(id){
  const c = (document.getElementById('bkConfirm') || {}).value || '';
  try {
    BK.data = await bkApi('POST', '/api/backup/restore', {id, confirm: c.trim()});
    closeModal(); BK.tab = 'restore'; bkPaint();
    bkMsg('Restore started. BOSS restarts when the backup is in place; this page reloads by itself.');
    bkWaitRestart();
  } catch(e){ alert(e.message); }
}
function bkWaitRestart(){
  let seenDown = false;
  const t = setInterval(async () => {
    try {
      const r = await fetch('/api/health', {cache: 'no-store'});
      if(!r.ok) { seenDown = true; return; }
      if(seenDown) { clearInterval(t); location.reload(); return; }
      bkLoad();
    } catch(e){ seenDown = true; }
  }, 2000);
}
async function bkSaveSettings(){
  const b = {};
  document.querySelectorAll('#bkRoot [data-bk]').forEach(el => {
    const k = el.getAttribute('data-bk');
    b[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  });
  const days = {}; document.querySelectorAll('#bkRoot [data-bkday]').forEach(el => { const k = el.getAttribute('data-bkday'); (days[k] = days[k] || []); if(el.checked) days[k].push(Number(el.value)); });
  Object.assign(b, days);
  document.querySelectorAll('#bkRoot [data-bkmulti]').forEach(el => { b[el.getAttribute('data-bkmulti')] = Array.from(el.selectedOptions).map(o=>o.value); });
  try { BK.data = await bkApi('POST', '/api/backup/settings', b); bkPaint(); bkMsg('Settings saved.'); }
  catch(e){ bkMsg(e.message, true); }
}
async function bkShowKey(){
  if(!confirm('Show the recovery key? Viewing it is recorded in the Audit Log.')) return;
  try {
    const j = await bkApi('GET', '/api/backup/recovery-key');
    document.getElementById('bkKeyBox').innerHTML = `<code id="bkKey" style="display:block;padding:10px;background:#f8fafc;border:1px dashed var(--border);font-size:14px;word-break:break-all">${esc(j.key)}</code>
      <div class="small-note">Fingerprint ${esc(j.keyId)}. Keep it offline. Anyone with this key and the OneDrive files can read the backups.</div>`;
  } catch(e){ bkMsg(e.message, true); }
}
