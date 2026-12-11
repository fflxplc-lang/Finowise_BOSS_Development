/* =====================================================================
   THE INSURANCE JOURNEY — CHANGES OF 10-12-2026

   What the firm asked for on the CMS insurance route, kept here beside the
   journey itself (INS_STEPS_ASK and insuranceAfterStep in index.html):

   1 Send Illustration to Client: "Premium" for "Modal Premium"; Riders is a
     dropdown (the list is Setup › Clients (CMS) › Insurance Riders), each
     rider picked with the additional premium it costs, and the Total
     Premium worked out from them.
   2 The product's catalogue goes with the illustration by default. Each
     product's catalogue is uploaded once, in Setup › Insurance Product
     Catalogues; the box attaches the one for the company and plan chosen.
   3 Consent: the illustration letter carries a link the client gives their
     consent on, and their consent moves the case on to the CIF by itself.
     The same page takes their consent to a loading after the medical.
   4 The CIF: Open Input Sheet | Send to Client | Not Required. The insurance
     CIF is its own form: 1. Basic Details for everyone, then 2. Life,
     3. Health or 4. General Insurance — the part for the insurance chosen.
   5 After the medical: accepted without loading (same premium), accepted
     with loading (premium added, the client consents), additional
     requirements (a task with the remark), or rejected — the steps are in
     INS_STEPS_ASK; what the loading does to the premium is here.

   Loaded before index.html's own script, so nothing at the top level here
   reads anything of index.html's: every name of it is used inside a
   function, at the time it is called.
   ===================================================================== */

/* ---------------------------------------------------------------------
   PREMIUM, RIDERS AND THE TOTAL
   --------------------------------------------------------------------- */
function insNum(v){
  const n = Number(String(v === undefined || v === null ? '' : v).replace(/[^\d.\-]/g, ''));
  return isFinite(n) ? n : 0;
}
/* The riders on the record. A client from before the dropdown has only the
   names, typed as one line; they read as riders with no premium. */
function insRiderListOf(r){
  if(Array.isArray(r && r.insRiderList)) return r.insRiderList.filter(x=>x && x.name);
  return String((r && r.insRiders) || '').split(/\s*[,;]\s*/).filter(Boolean).map(name=>({name, premium: ''}));
}
function insRiderPremiumOf(r){ return insRiderListOf(r).reduce((s, x)=>s + insNum(x.premium), 0); }
/* Premium, plus every rider's additional premium, plus a loading the
   insurer added after the medical. */
function insTotalPremiumOf(r){
  if(!r) return 0;
  return insNum(r.insPremium) + insRiderPremiumOf(r) + insNum(r.insLoadingPremium);
}
function insSetTotalPremium(r){
  const t = insTotalPremiumOf(r);
  if(t > 0) r.insTotalPremium = String(t); else delete r.insTotalPremium;
}
/* "Critical Illness (+₹2,400), Waiver of Premium" — for the panel and the letters. */
function insRidersLine(r){
  return insRiderListOf(r).map(x=>x.name + (insNum(x.premium) ? ' (+' + insMoney(insNum(x.premium)) + ')' : '')).join(', ');
}
function insRiderChoices(){
  const list = typeof cfgLabels === 'function' ? cfgLabels('cms.insRiders') : [];
  return list.length ? list : ['Accidental Death Benefit','Critical Illness','Waiver of Premium'];
}
const INS_RIDER_OTHER = 'Other (type the name)';
function insRiderRowHtml(x){
  const opts = insRiderChoices();
  const known = !x.name || opts.indexOf(x.name) >= 0;
  const pick = known ? (x.name || '') : INS_RIDER_OTHER;
  return `<div class="ins-rider-row">
    <select class="ins-rider-name" aria-label="Rider" onchange="insRiderNamePicked(this)">
      <option value="">Select a rider…</option>
      ${opts.concat([INS_RIDER_OTHER]).map(o=>`<option value="${esc(o)}" ${o===pick?'selected':''}>${esc(o)}</option>`).join('')}
    </select>
    <input type="text" class="ins-rider-other" placeholder="Rider name" value="${esc(known ? '' : x.name)}" style="${known ? 'display:none' : ''}">
    <input type="text" inputmode="decimal" class="ins-rider-prem" aria-label="Additional premium (₹)" placeholder="Additional premium (₹)" value="${esc(x.premium === undefined ? '' : x.premium)}">
    <button type="button" class="btn ghost sm" title="Remove this rider" onclick="insRiderRemove(this)">✕</button>
  </div>`;
}
function insRidersEditorHtml(r){
  const rows = insRiderListOf(r);
  return `<div class="field" id="insRidersBox"><label>Riders <span class="small-note" style="margin:0">— rider, then its additional premium (₹)</span></label>
    <input type="hidden" id="f_insRiders" value="${esc(rows.map(x=>x.name).join(', '))}">
    <div id="insRiderRows">${rows.map(insRiderRowHtml).join('')}</div>
    <button type="button" class="btn sm ghost" id="insRiderAddBtn" onclick="insRiderAdd()">+ Add rider</button>
    <div class="small-note" style="margin:4px 0 0">Pick each rider from the list and enter the additional premium it costs (0 if it is included). The list is in Setup › Clients (CMS) › Insurance Riders.</div>
  </div>
  <div class="field" id="insTotalBox"><label>Total Premium (₹) <span class="small-note" style="margin:0">— worked out: premium + riders</span></label>
    <input type="text" id="insTotalPremium" readonly tabindex="-1" style="font-weight:700;background:var(--bg-soft,rgba(0,0,0,.03))" value="">
    <div class="small-note" id="insTotalSplit" style="margin:4px 0 0"></div></div>`;
}
function insRiderAdd(){
  const host = document.getElementById('insRiderRows'); if(!host) return;
  host.insertAdjacentHTML('beforeend', insRiderRowHtml({name:'', premium:''}));
  const sel = host.lastElementChild && host.lastElementChild.querySelector('select');
  if(sel) sel.focus();
  insRidersSync();
}
function insRiderRemove(btn){
  const row = btn && btn.closest('.ins-rider-row'); if(row) row.remove();
  insRidersSync();
}
function insRiderNamePicked(sel){
  const other = sel.parentNode.querySelector('.ins-rider-other');
  if(other){ other.style.display = sel.value === INS_RIDER_OTHER ? '' : 'none'; if(sel.value === INS_RIDER_OTHER) other.focus(); }
  insRidersSync();
}
/* The rows as they stand, and what is wrong with them, if anything. */
function insRidersRead(){
  const list = [], problems = [];
  document.querySelectorAll('#insRiderRows .ins-rider-row').forEach(row=>{
    const sel = row.querySelector('.ins-rider-name').value;
    const name = (sel === INS_RIDER_OTHER ? row.querySelector('.ins-rider-other').value : sel).trim();
    const raw = row.querySelector('.ins-rider-prem').value.trim();
    if(!name && !raw) return;                         // an empty row is no rider
    if(!name){ problems.push('a rider with a premium but no name'); return; }
    if(raw === '' || !isFinite(Number(raw.replace(/,/g, ''))) || Number(raw.replace(/,/g, '')) < 0){
      problems.push('the additional premium for ' + name + ' (0 if it is included)'); return; }
    if(list.some(x=>x.name.toLowerCase() === name.toLowerCase())){ problems.push(name + ' is picked twice'); return; }
    list.push({name, premium: String(Number(raw.replace(/,/g, '')))});
  });
  return {list, problem: problems.length ? 'Please fix the riders:\n\n• ' + problems.join('\n• ') : ''};
}
/* The total, every time the premium or a rider changes. */
function insRidersSync(){
  const out = document.getElementById('insTotalPremium'); if(!out) return;
  const read = insRidersRead();
  const hidden = document.getElementById('f_insRiders');
  if(hidden) hidden.value = read.list.map(x=>x.name).join(', ');
  const base = insNum((document.getElementById('f_insPremium') || {}).value);
  const riders = read.list.reduce((s, x)=>s + insNum(x.premium), 0);
  const loading = insNum((window._insStepRecord || {}).insLoadingPremium);
  const total = base + riders + loading;
  out.value = total ? insMoney(total) : '';
  const split = document.getElementById('insTotalSplit');
  if(split) split.textContent = total ? 'Premium ' + (insMoney(base) || '₹0') + (riders ? ' + riders ' + insMoney(riders) : '')
    + (loading ? ' + loading ' + insMoney(loading) : '') : '';
}

/* What the step box does once it is open: the total kept up to date, the
   product's catalogue attached, the company's products offered as plans. */
function insStepModalWire(r, stepId){
  window._insStepRecord = r;
  const form = document.getElementById('insStepForm'); if(!form) return;
  if(document.getElementById('insRidersBox')){
    form.addEventListener('input', insRidersSync);
    form.addEventListener('change', insRidersSync);
    insRidersSync();
  }
  const st = (typeof INS_STEPS_ASK === 'function' ? INS_STEPS_ASK()[stepId] : null) || {};
  if(st.mail && st.mail.attach && st.mail.consent === 'illustration'){
    const again = ()=>{ insPlanSuggestions(); insCatalogueAttach(); };
    ['f_insCompany','f_insCompanyOther','f_insPlanName'].forEach(id=>{
      const el = document.getElementById(id);
      if(el){ el.addEventListener('change', again); if(id !== 'f_insCompany') el.addEventListener('input', insPlanSuggestions); }
    });
    again();
  }
}

/* ---------------------------------------------------------------------
   PRODUCT CATALOGUES — kept in Setup, attached with the illustration

   The list (company, plan, file name and size) is in the config; each file
   is a store of its own, insCatalogueFile.<id>, so the config every page
   loads does not carry them, and they are read only when one is attached.
   --------------------------------------------------------------------- */
const insCatFileKey = id => 'insCatalogueFile.' + id;
const INS_CAT_LIMIT = 8 * 1024 * 1024;
function insCatNorm(s){ return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function insCatalogues(){ return ((DB.config || {}).insCatalogues || []).filter(c=>c && !c.deletedAt); }
/* The company's own catalogue for that plan; failing that, one the company
   has for all its products (no plan named). */
function insCatalogueFor(company, plan){
  const co = insCatNorm(company), pl = insCatNorm(plan);
  if(!co) return null;
  const mine = insCatalogues().filter(c=>insCatNorm(c.company) === co);
  return (pl && mine.find(c=>insCatNorm(c.plan) === pl)) || mine.find(c=>!insCatNorm(c.plan)) || null;
}
function insStepCompany(){
  const co = (document.getElementById('f_insCompany') || {}).value || '';
  return co === 'Other' ? ((document.getElementById('f_insCompanyOther') || {}).value || '') : co;
}
/* The plans this company has catalogues for, offered as the plan name is typed. */
function insPlanSuggestions(){
  const box = document.getElementById('f_insPlanName'); if(!box) return;
  const co = insCatNorm(insStepCompany());
  const plans = insCatalogues().filter(c=>c.plan && (!co || insCatNorm(c.company) === co)).map(c=>c.plan);
  let dl = document.getElementById('dl_insPlans');
  if(!dl){ dl = document.createElement('datalist'); dl.id = 'dl_insPlans'; box.parentNode.appendChild(dl); }
  dl.innerHTML = plans.filter((p, i)=>plans.indexOf(p) === i).map(p=>`<option value="${esc(p)}">`).join('');
  box.setAttribute('list', 'dl_insPlans'); box.setAttribute('autocomplete', 'off');
}
/* By default: the catalogue for what is chosen goes in the attachments,
   and one for a product no longer chosen comes out. The adviser can still
   remove it there. */
let insCatAttachSeq = 0;
async function insCatalogueAttach(){
  if(typeof composeAttachments === 'undefined') return;
  const seq = ++insCatAttachSeq;
  const cat = insCatalogueFor(insStepCompany(), (document.getElementById('f_insPlanName') || {}).value);
  const keep = composeAttachments.filter(a=>!a.catalogueId || (cat && a.catalogueId === cat.id));
  const changed = keep.length !== composeAttachments.length;
  composeAttachments.length = 0; keep.forEach(a=>composeAttachments.push(a));
  if(cat && !composeAttachments.some(a=>a.catalogueId === cat.id)){
    const f = await sget(insCatFileKey(cat.id), null);
    if(seq !== insCatAttachSeq) return;            // the choice moved on while the file was read
    if(f && f.dataUrl){
      composeAttachments.push({filename: f.name || cat.fileName || 'catalogue.pdf', contentType: f.type || 'application/pdf',
        content: String(f.dataUrl).split(',')[1] || '', bytes: cat.size || 0, catalogueId: cat.id});
    }
  } else if(!changed) { insCatNote(cat); return; }
  if(typeof refreshComposeAttachments === 'function') refreshComposeAttachments();
  insCatNote(cat);
}
function insCatNote(cat){
  let note = document.getElementById('insCatNote');
  const plan = document.getElementById('f_insPlanName');
  if(!note && plan){ note = document.createElement('div'); note.id = 'insCatNote'; note.className = 'small-note'; note.style.margin = '4px 0 0'; plan.closest('.field') ? plan.closest('.field').appendChild(note) : plan.parentNode.appendChild(note); }
  if(!note) return;
  note.textContent = cat ? '📎 Catalogue “' + (cat.fileName || 'catalogue') + '” goes with the illustration (Email the client › Attachments).'
    : (insStepCompany() ? 'No catalogue in Setup › Insurance Product Catalogues for this product.' : '');
}

function renderSettingsInsCatalogues(){
  const list = insCatalogues().slice().sort((a, b)=>(a.company + a.plan).localeCompare(b.company + b.plan));
  const cos = (typeof INS_COMPANIES !== 'undefined' ? INS_COMPANIES : []).filter(c=>c !== 'Other');
  return `
    <div class="section-title" style="margin-top:0">Insurance Product Catalogues</div>
    <p style="color:var(--muted);font-size:13px;margin-top:0">Upload each product’s catalogue once. When an adviser sends the benefit illustration, the catalogue for the company and plan chosen is attached by default — they can still remove it. Leave the plan blank for a catalogue that covers all of a company’s products.</p>
    <div class="card" style="margin-bottom:14px" id="insCatForm">
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px">
        <div class="field" style="margin:0"><label>Insurance Company <span class="req">*</span></label>
          <input type="text" id="insCatCompany" list="dl_insCatCos" placeholder="e.g., TATA" autocomplete="off">
          <datalist id="dl_insCatCos">${cos.map(c=>`<option value="${esc(c)}">`).join('')}</datalist></div>
        <div class="field" style="margin:0"><label>Plan / Product Name</label>
          <input type="text" id="insCatPlan" placeholder="e.g., Sampoorna Raksha (blank = all)"></div>
        <div class="field" style="margin:0"><label>Category</label>
          <select id="insCatCategory"><option value="">—</option>${(typeof INS_CATEGORIES !== 'undefined' ? INS_CATEGORIES : []).map(c=>`<option>${esc(c)}</option>`).join('')}</select></div>
        <div class="field" style="margin:0"><label>Catalogue file <span class="req">*</span></label>
          <input type="file" id="insCatFile" accept=".pdf,image/*"></div>
      </div>
      <div class="row" style="margin-top:10px"><button class="btn primary sm" onclick="insCatSave()">Add catalogue</button>
        <span class="small-note" style="margin:0 0 0 8px">PDF or image, up to ${fmtBytes(INS_CAT_LIMIT)}.</span></div>
    </div>
    <div class="table-wrap"><table class="table" id="insCatTable"><thead><tr><th>Company</th><th>Plan / Product</th><th>Category</th><th>Catalogue</th><th>Added</th><th></th></tr></thead>
      <tbody>${list.length ? list.map(c=>`<tr data-id="${esc(c.id)}"><td>${esc(c.company)}</td><td>${c.plan ? esc(c.plan) : '<i class="small-note">all products</i>'}</td>
        <td>${esc(c.category || '')}</td>
        <td><a href="javascript:void(0)" class="cell-link" onclick="insCatOpen('${jsq(c.id)}')">📎 ${esc(c.fileName || 'catalogue')}</a> <span class="small-note">${fmtBytes(c.size || 0)}</span></td>
        <td>${esc(fmtDate(c.at))}${c.by ? ' · ' + esc(teamName(c.by)) : ''}</td>
        <td><button class="btn ghost sm" style="color:var(--danger)" onclick="insCatRemove('${jsq(c.id)}')">Remove</button></td></tr>`).join('')
        : `<tr><td colspan="6" class="empty">No catalogues yet.</td></tr>`}</tbody></table></div>`;
}
async function insCatSave(){
  if(typeof canAdmin === 'function' && !canAdmin('manageModuleSettings')){ alert('You do not have permission to change this.'); return; }
  const company = (document.getElementById('insCatCompany').value || '').trim();
  const plan = (document.getElementById('insCatPlan').value || '').trim();
  const category = document.getElementById('insCatCategory').value || '';
  const input = document.getElementById('insCatFile');
  const file = input && input.files && input.files[0];
  if(!company){ alert('Enter the insurance company.'); return; }
  if(!file){ alert('Choose the catalogue file.'); return; }
  if(file.size > INS_CAT_LIMIT){ alert('“' + file.name + '” is over ' + fmtBytes(INS_CAT_LIMIT) + '. Most mailboxes refuse an attachment that size — please upload a smaller copy.'); return; }
  const same = insCatalogues().find(c=>insCatNorm(c.company) === insCatNorm(company) && insCatNorm(c.plan) === insCatNorm(plan));
  if(same && !confirm('There is already a catalogue for ' + company + (plan ? ' › ' + plan : ' (all products)') + ': “' + same.fileName + '”.\n\nReplace it with “' + file.name + '”?')) return;
  const dataUrl = await new Promise(res=>{ const fr = new FileReader(); fr.onload = ()=>res(fr.result); fr.readAsDataURL(file); });
  const id = uid('INSCAT');
  if(await sset(insCatFileKey(id), {name: file.name, type: file.type || 'application/pdf', dataUrl}) === false){ alert('The file could not be saved. Please try again.'); return; }
  DB.config.insCatalogues = (DB.config.insCatalogues || []).filter(c=>c !== same);
  if(same) await sdel(insCatFileKey(same.id));
  DB.config.insCatalogues.push({id, company, plan, category, fileName: file.name, size: file.size, at: new Date().toISOString(), by: currentUser});
  await save('config');
  await logAudit('Setup', id, same ? 'Insurance Catalogue Replaced' : 'Insurance Catalogue Added',
    [{field:'Product', oldValue: same ? same.fileName : '', newValue: company + (plan ? ' › ' + plan : ' (all products)') + ' — ' + file.name}]);
  render();
}
async function insCatRemove(id){
  if(typeof canAdmin === 'function' && !canAdmin('manageModuleSettings')){ alert('You do not have permission to change this.'); return; }
  const c = insCatalogues().find(x=>x.id === id); if(!c) return;
  if(!confirm('Remove the catalogue for ' + c.company + (c.plan ? ' › ' + c.plan : '') + '?\n\nIllustrations already sent keep the copy they went with.')) return;
  DB.config.insCatalogues = (DB.config.insCatalogues || []).filter(x=>x.id !== id);
  await save('config');
  await sdel(insCatFileKey(id));
  await logAudit('Setup', id, 'Insurance Catalogue Removed', [{field:'Product', oldValue: c.company + (c.plan ? ' › ' + c.plan : '') + ' — ' + c.fileName, newValue:''}]);
  render();
}
async function insCatOpen(id){
  const f = await sget(insCatFileKey(id), null);
  if(!f || !f.dataUrl){ alert('The file is not there any more.'); return; }
  const a = document.createElement('a'); a.href = f.dataUrl; a.download = f.name || 'catalogue'; document.body.appendChild(a); a.click(); a.remove();
}

/* ---------------------------------------------------------------------
   THE CLIENT'S CONSENT — to the illustration, and to a loading
   --------------------------------------------------------------------- */
const INS_CONSENT_YES = 'I have gone through it and give my consent';
const INS_CONSENT_NO = 'I would like changes';
function insConsentContent(){
  return [
    {k:'ins_consent', l:'Your decision', t:'select', opts:[INS_CONSENT_YES, INS_CONSENT_NO], req:1},
    {k:'ins_consentRemark', l:'Anything you would like to tell us (what to change, a question)', t:'textarea'},
  ];
}
/* What the client is consenting to, as it stood when the link went out —
   kept on the link, so a later change to the record does not change what
   they agreed to. */
function insConsentSummary(r, kind){
  const rows = [['Plan', insPlanLine(r)], ['Sum assured', insMoney(r.insSumAssured)],
    ['Premium', r.insPremium ? insMoney(r.insPremium) + (r.insPremiumFrequency ? ' (' + r.insPremiumFrequency + ')' : '') : ''],
    ['Riders', insRidersLine(r)]];
  if(kind === 'loading') rows.push(['Loading', insMoney(r.insLoadingPremium) + (r.insLoadingReason ? ' — ' + r.insLoadingReason : '')]);
  rows.push([kind === 'loading' ? 'Revised total premium' : 'Total premium', insMoney(insTotalPremiumOf(r))]);
  if(kind !== 'loading') rows.push(['Policy term', r.insPolicyTerm ? r.insPolicyTerm + ' years' : ''], ['Premium paying term', r.insPayingTerm ? r.insPayingTerm + ' years' : '']);
  return rows.filter(x=>x[1]);
}
async function insCreateConsentLink(r, kind){
  const token = await createDocLink(undefined, 'INS_CONSENT', {recordModule:'CMS', recordId: r.id});
  const link = (DB.docLinks || []).find(l=>l.token === token);
  if(link){
    link.insConsent = {kind, summary: insConsentSummary(r, kind), client: r.cmsName || '', n: (r.insIllustrations || []).length + (kind === 'illustration' ? 1 : 0)};
    await save('docLinks');
  }
  r.insConsent = {kind, token, at: new Date().toISOString()};
  window._insConsentMade = token;
  return token;
}
/* After the step: the link made for its letter, or one made now if the
   illustration went by WhatsApp or by hand. */
async function insEnsureConsentLink(r, kind){
  const made = window._insConsentMade; window._insConsentMade = null;
  if(made && r.insConsent && r.insConsent.token === made && r.insConsent.kind === kind) return;
  await insCreateConsentLink(r, kind);
  window._insConsentMade = null;
}
function renderInsConsentPage(link, existingSub){
  const c = link.insConsent || {};
  /* The questions, even on a page that has not been given the firm's config. */
  DB.config.formTemplates = DB.config.formTemplates || {};
  if(!(DB.config.formTemplates.INS_CONSENT || []).length) DB.config.formTemplates.INS_CONSENT = insConsentContent().map(f=>Object.assign({id: 'FF_' + f.k}, f));
  const fields = linkAskedFields(link, clientFormFields('INS_CONSENT'));
  const what = c.kind === 'loading' ? 'the revised premium after the medical' : 'the benefit illustration';
  document.getElementById('root').innerHTML = `
  <div class="public-wrap">
    <div class="public-card">
      <div class="public-head">${brandMarkHtml()}
        <p>Your consent${c.client ? ' — ' + esc(c.client) : ''}</p></div>
      <div class="public-body" id="publicDocBody">
        <p style="margin-top:0">Please go through ${what}${c.kind === 'loading' ? '' : ' (the illustration and the product catalogue are attached to our email)'} and tell us whether you give your consent.</p>
        <table class="table" id="insConsentSummary" style="margin:0 0 16px"><tbody>
          ${(c.summary || []).map(([l, v])=>`<tr><td>${esc(l)}</td><td><b>${esc(v)}</b></td></tr>`).join('')}
        </tbody></table>
        ${formBodyHtml(fields, {})}
        <div class="row form-submit-row" style="margin-top:16px"><button class="btn primary" onclick="submitDocForm('${jsq(link.token)}')">Submit</button></div>
        ${complianceFooterHtml()}
      </div>
    </div>
  </div>`;
}
/* The client's answer. A consent on the link that is current moves the case
   on; one on an earlier link, or a request for changes, is put on the
   journey's history for the adviser (the owner is notified by the server). */
async function insConsentSubmitted(link, answers){
  if(!link || link.type !== 'INS_CONSENT' || link.recordModule !== 'CMS') return;
  const r = recById(DB.clients, link.recordId); if(!r) return;
  const c = link.insConsent || {};
  const yes = (answers || {}).ins_consent === INS_CONSENT_YES;
  const remark = String((answers || {}).ins_consentRemark || '').trim();
  const now = new Date().toISOString();
  const current = r.insConsent && r.insConsent.token === link.token;
  if(current){
    if(yes){ r.insConsent.givenAt = now; delete r.insConsent.changesAt; } else r.insConsent.changesAt = now;
    r.insConsent.online = true;
    if(remark) r.insConsent.remark = remark;
  }
  const cur = stateOf('CMS', r);
  const moveTo = current && yes ? (c.kind === 'illustration' && cur === 'insIllustration' ? 'insIllustrationAccepted'
    : c.kind === 'loading' && cur === 'insLoadingConsent' ? 'insLoadingApproved' : '') : '';
  if(moveTo === 'insLoadingApproved') r.insLoadingConsentOn = now.slice(0, 10);
  if(!moveTo){
    const label = yes ? (current ? 'Client Gave Consent' : 'Client Gave Consent on an Earlier Link') : 'Client Asked for Changes';
    r.insHistory = (r.insHistory || []).concat([{at: now, by: 'client', step: 'insConsent', label,
      note: (c.kind === 'loading' ? 'Loading' : 'Illustration' + (c.n ? ' ' + c.n : '')) + (remark ? ' — ' + remark : '')}]);
  }
  await save('clients');
  if(moveTo) await clientLinkMove('CMS', r.id, moveTo, {auto: true});
}
/* On the stage: the link, and where the client's answer stands. */
function insConsentStatusHtml(r, cur){
  const kind = cur === 'insIllustration' ? 'illustration' : cur === 'insLoadingConsent' ? 'loading' : '';
  const c = r && r.insConsent;
  if(!kind || !c || c.kind !== kind) return '';
  const url = docUrl(c.token);
  const where = c.givenAt ? '✔ Consent given ' + fmtDate(c.givenAt) + (c.online ? ' on the link' : '')
    : c.changesAt ? '✎ The client asked for changes ' + fmtDate(c.changesAt) + (c.remark ? ': “' + c.remark + '”' : '')
    : 'Waiting for the client’s consent — link sent ' + fmtDate(c.at) + '.';
  return `<div class="small-note" id="insConsentStatus" style="margin:0 0 8px">${esc(where)}<br>
    Consent link: <a href="${esc(url)}" target="_blank" class="cell-link">${esc(url)}</a></div>`;
}

/* ---------------------------------------------------------------------
   THE INSURANCE CIF — Basic Details | Life | Health | General
   --------------------------------------------------------------------- */
function insCifContent(){
  const yn = ['No','Yes'];
  return [
    {k:'ins_cif_secBasic', l:'1. Basic Details', t:'section', part:'basic'},
    {k:'cif_name', l:'Full Name (as on PAN)', t:'text', req:1},
    {k:'cif_dob', l:'Date of Birth', t:'date', req:1},
    {k:'cif_gender', l:'Gender', t:'select', opts:['Female','Male','Other'], req:1},
    {k:'cif_maritalStatus', l:'Marital Status', t:'select', opts:['Married','Unmarried','Widowed','Separated']},
    {k:'cif_pan', l:'PAN', t:'text', req:1},
    {k:'cif_aadhaar', l:'Aadhaar Number', t:'text'},
    {k:'cif_mobile', l:'Mobile', t:'phone', req:1},
    {k:'cif_email', l:'E-mail ID', t:'email', req:1},
    {k:'cif_address', l:'Address', t:'textarea', req:1},
    {k:'cif_city', l:'City', t:'text'},
    {k:'cif_occupation', l:'Occupation', t:'text', req:1},
    {k:'ins_cif_employer', l:'Employer / Business Name', t:'text'},
    {k:'ins_cif_annualIncome', l:'Annual Income (₹)', t:'number', req:1},
    {k:'ins_cif_education', l:'Highest Education', t:'select', opts:['Below 10th','10th','12th','Graduate','Post Graduate','Professional']},
    {k:'ins_cif_nominees', l:'Nominee(s)', t:'table', minRows:1, maxRows:4, rowLabel:'Nominee',
     cols:[{k:'name',l:'Nominee Name'},{k:'relation',l:'Relation'},{k:'dob',l:'Date of Birth'},{k:'share',l:'Share %', t:'number'}]},
    {k:'cif_politically', l:'Are you a politically exposed person?', t:'select', opts:['No','Yes','Related to one'], req:1},

    {k:'ins_cif_secLife', l:'2. Life Insurance', t:'section', part:'life'},
    {k:'ins_life_height', l:'Height (cm)', t:'number', req:1},
    {k:'ins_life_weight', l:'Weight (kg)', t:'number', req:1},
    {k:'ins_life_smoker', l:'Do you smoke or use tobacco?', t:'select', opts:yn, req:1},
    {k:'ins_life_alcohol', l:'Do you consume alcohol?', t:'select', opts:yn, req:1},
    {k:'ins_life_medical', l:'Any illness, surgery or ongoing treatment? Give details', t:'textarea'},
    {k:'ins_life_family', l:'Family medical history (parents, siblings)', t:'textarea'},
    {k:'ins_life_hazard', l:'Hazardous occupation or hobby (e.g., mining, aviation, adventure sports)?', t:'select', opts:yn},
    {k:'ins_life_existing', l:'Existing life insurance policies', t:'table', maxRows:10, rowLabel:'Policy',
     cols:[{k:'insurer',l:'Insurer'},{k:'policyNo',l:'Policy No.'},{k:'sumAssured',l:'Sum Assured (₹)', t:'number'},{k:'year',l:'Year Taken'}]},
    {k:'ins_life_declined', l:'Has any insurer ever declined, postponed or loaded a proposal on your life?', t:'select', opts:yn},

    {k:'ins_cif_secHealth', l:'3. Health Insurance', t:'section', part:'health'},
    {k:'ins_h_members', l:'Members to be covered', t:'table', minRows:1, maxRows:8, rowLabel:'Member',
     cols:[{k:'name',l:'Name'},{k:'relation',l:'Relation'},{k:'dob',l:'Date of Birth'},{k:'height',l:'Height (cm)', t:'number'},{k:'weight',l:'Weight (kg)', t:'number'}]},
    {k:'ins_h_preExisting', l:'Pre-existing diseases of any member (diabetes, BP, thyroid…)', t:'textarea'},
    {k:'ins_h_hospital', l:'Hospitalisation or surgery in the last 4 years? Give details', t:'textarea'},
    {k:'ins_h_medication', l:'Any member on regular medication?', t:'select', opts:yn, req:1},
    {k:'ins_h_smoker', l:'Does any member smoke or use tobacco?', t:'select', opts:yn, req:1},
    {k:'ins_h_existing', l:'Existing health policies', t:'table', maxRows:10, rowLabel:'Policy',
     cols:[{k:'insurer',l:'Insurer'},{k:'policyNo',l:'Policy No.'},{k:'cover',l:'Cover (₹)', t:'number'},{k:'since',l:'Continuously Insured Since'}]},
    {k:'ins_h_claims', l:'Claims made in the last 4 years', t:'textarea'},

    {k:'ins_cif_secGeneral', l:'4. General Insurance', t:'section', part:'general'},
    {k:'ins_g_type', l:'What is to be insured', t:'select', opts:['Motor','Home','Travel','Marine','Business / Shop','Other'], req:1},
    {k:'ins_g_asset', l:'Description (vehicle make & registration, property address, trip, goods…)', t:'textarea', req:1},
    {k:'ins_g_value', l:'Value to be insured (₹)', t:'number', req:1},
    {k:'ins_g_prevInsurer', l:'Previous insurer', t:'text'},
    {k:'ins_g_prevPolicy', l:'Previous policy no.', t:'text'},
    {k:'ins_g_prevExpiry', l:'Previous policy expiry date', t:'date'},
    {k:'ins_g_claims', l:'Claims in the previous policy period', t:'select', opts:yn},
    {k:'ins_g_ncb', l:'No Claim Bonus (%), where applicable', t:'number'},

    {k:'ins_cif_secDecl', l:'Declaration', t:'section', part:'basic'},
    {k:'cif_declaration', l:'I confirm the information above is true and complete, and that nothing material has been withheld.', t:'select', opts:['I confirm'], req:1},
  ];
}
/* Which parts this client is asked: Basic Details always, and the part for
   the insurance chosen — all three when nothing is chosen yet. */
function insCifPartsFor(r){
  if(r && r.insCategory === 'Life Insurance') return ['basic','life'];
  if(r && r.insCategory === 'General Insurance') return r.insGeneralCategory === 'Health' ? ['basic','health'] : ['basic','general'];
  return ['basic','life','health','general'];
}
/* A question the firm adds in Setup belongs to the part whose heading it is under. */
function insCifAskedKeys(r){
  const want = insCifPartsFor(r);
  let part = 'basic';
  const keys = [];
  (formFields('INS_CIF') || []).forEach(f=>{
    if(f.t === 'section'){ part = f.part || part; return; }
    if(FORM_LAYOUT_TYPES.includes(f.t)) return;
    if(want.indexOf(part) >= 0) keys.push(f.k);
  });
  return keys;
}
function insCifSheetFields(r){ return linkAskedFields({onlyFields: insCifAskedKeys(r)}, formFields('INS_CIF')); }
/* Open Input Sheet: the same CIF, filled in here. Save keeps it as a draft;
   Save & Submit is the CIF received, and moves the case on. */
function insOpenCifSheet(module, recordId){
  const r = recById(DB.clients, recordId); if(!r) return;
  const fields = insCifSheetFields(r);
  const parts = insCifPartsFor(r).map(p=>({basic:'Basic Details', life:'Life Insurance', health:'Health Insurance', general:'General Insurance'})[p]);
  openModal('CIF — Input Sheet', (fields.length
      ? `<div class="small-note" style="margin:0 0 10px">${esc(r.cmsName || '')}${insPlanLine(r) ? ' · ' + esc(insPlanLine(r)) : ''}<br>
          ${esc(parts.join(' · '))}. Fill in what the client tells you. <b>Save</b> keeps it to finish later; <b>Save &amp; Submit</b> records the CIF as received and moves on to Documents Verification.</div>`
        + `<div id="insCifSheet">${formBodyHtml(fields, clientFormDataFor(r, 'INS_CIF'))}</div>`
      : `<div class="empty">The insurance CIF has no questions yet — add them in Setup › Forms.</div>`),
    `<button class="btn" onclick="closeModal()">Cancel</button>
     ${fields.length ? `<button class="btn" onclick="insSaveCifSheet('${jsq(recordId)}', false)">Save</button>
     <button class="btn primary" onclick="insSaveCifSheet('${jsq(recordId)}', true)">Save &amp; Submit</button>` : ''}`);
  if(typeof applyConditionalFields === 'function') applyConditionalFields();
}
async function insSaveCifSheet(recordId, submit){
  const r = recById(DB.clients, recordId); if(!r) return;
  const fields = insCifSheetFields(r);
  const answers = readFormAnswers(fields);
  if(submit){
    const missing = fields.filter(f=>f.req && !FORM_LAYOUT_TYPES.includes(f.t) && isFormAnswerEmpty(answers[f.k]));
    if(missing.length){ alert('Please fill these before submitting the CIF:\n\n• ' + missing.map(f=>f.l).join('\n• ') + '\n\nOr Save it and finish later.'); return; }
  }
  r.formData = Object.assign({}, r.formData);
  r.formData.INS_CIF = Object.assign({}, r.formData.INS_CIF, answers);
  r.cifFormType = 'INS_CIF';
  r.cifFormName = formLabelOf('INS_CIF');
  r.cifFilledAt = new Date().toISOString();
  r.cifFilledBy = currentUser;
  if(submit){ r.cifSubmittedAt = r.cifFilledAt; r.cifFilledInternally = true; }
  await save('clients');
  const asked = fields.filter(f=>!FORM_LAYOUT_TYPES.includes(f.t));
  await logAudit('CMS', r.id, submit ? 'CIF Filled In and Submitted' : 'CIF Filled In', [
    {field:'Format', oldValue:'', newValue: formLabelOf('INS_CIF')},
    {field:'Answered', oldValue:'', newValue: asked.filter(f=>!isFormAnswerEmpty(r.formData.INS_CIF[f.k])).length + ' of ' + asked.length}]);
  closeModal();
  if(submit && stateOf('CMS', r) === 'insCif') await doTransition('CMS', r.id, 'insCifReceivedT');
  else render();
}
