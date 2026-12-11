/* THE INSURANCE JOURNEY — CHANGES OF 10-12-2026 (BOSS_Changes_as_on_10122026).

   1 Send Illustration: "Premium" (not "Modal Premium"); Riders a dropdown
     from Setup, each with its additional premium; the Total Premium worked
     out by itself.
   2 The product's catalogue, uploaded in Setup › Insurance Product
     Catalogues, attached to the illustration by default.
   3 The letter carries a consent link; the client consenting on it, on
     their own signed-out page, moves the case to the CIF by itself.
   4 The CIF stage offers Open Input Sheet | Send to Client | Not Required;
     the insurance CIF has Basic Details, Life, Health and General parts and
     a Life client is asked Basic + Life; the input sheet's Save & Submit
     moves the case on. The documents checklist is grouped with a bar.
   5 Medical: Examination Mode / Date / Diagnostic Center Name, Medical
     Status must be Medical Complete, no insurer-portal question; then the
     outcome: additional requirements (a task with the remark), accepted
     with loading (premium added, the client consents on their link, the
     case goes on to the policy), accepted without loading, rejected. */
const {suite} = require('../lib/harness');

const waitForMail = async (t, re, ms) => {
  const until = Date.now() + (ms || 6000);
  while(Date.now() < until){
    const hit = t.mail.matching(re);
    if(hit.length) return hit[hit.length - 1];
    await t.wait(200);
  }
  return null;
};
const CID = 'CMS-ZINC';

suite({mail: true}, async t => {
  const step = async (id, fill, opts) => t.eval(async (a) => {
    const c = DB.clients.find(x => x.id === a.cid);
    const said = []; const al = window.alert; window.alert = m => said.push(String(m));
    try {
      if(STAGE_FORM_HANDLERS[a.id] === 'openInsuranceStepModal'){
        openInsuranceStepModal('CMS', c.id, a.id);
        await new Promise(r => setTimeout(r, 30));
        for(const [k, v] of Object.entries(a.fill || {})){
          const el = document.getElementById('f_' + k);
          if(!el) throw new Error('no box for ' + k + ' on ' + a.id);
          el.value = v; el.dispatchEvent(new Event('change', {bubbles: true}));
        }
        for(const [name, prem] of (a.opts.riders || [])){
          insRiderAdd();
          const row = [...document.querySelectorAll('#insRiderRows .ins-rider-row')].pop();
          row.querySelector('.ins-rider-name').value = name;
          row.querySelector('.ins-rider-prem').value = prem;
          row.querySelector('.ins-rider-prem').dispatchEvent(new Event('input', {bubbles: true}));
        }
        await new Promise(r => setTimeout(r, 300));   // the catalogue is read in
        a.out = {total: (document.getElementById('insTotalPremium') || {}).value || '', att: composeAttachments.map(x => x.filename)};
        const box = document.getElementById('f_insMail');
        if(box) box.checked = !!a.opts.mail;
        await submitInsuranceStep(c.id, a.id);
      } else await doTransition('CMS', c.id, a.id);
    } finally { window.alert = al; }
    const r = DB.clients.find(x => x.id === a.cid);
    return {said, stage: stateOf('CMS', r), out: a.out || {}, r: JSON.parse(JSON.stringify(r))};
  }, {id, fill, opts: opts || {}, cid: CID});

  /* The client's own page, signed out, in a browser of its own. */
  const consentOnLink = async (token, yes, remark) => {
    const ctx = await t.page.context().browser().newContext();
    const p = await ctx.newPage();
    const said = []; p.on('dialog', async d => { said.push(d.message()); await d.accept(); });
    await p.goto(t.url('/?doc=' + encodeURIComponent(token)), {waitUntil: 'domcontentloaded'});
    await p.waitForTimeout(2000);
    const page = await p.evaluate(() => ({summary: (document.getElementById('insConsentSummary') || {}).textContent || '',
      decision: !!document.getElementById('f_ins_consent')}));
    await p.evaluate(async a => {
      const el = document.getElementById('f_ins_consent');
      el.value = a.yes ? INS_CONSENT_YES : INS_CONSENT_NO; el.dispatchEvent(new Event('change', {bubbles: true}));
      const rm = document.getElementById('f_ins_consentRemark'); if(rm) rm.value = a.remark || '';
      await submitDocForm(a.token);
    }, {token, yes, remark});
    await p.waitForTimeout(1500);
    await ctx.close();
    const back = await t.eval(async cid => {
      await liveRefresh(['clients', 'docLinks', 'docSubmissions', 'tasks']);
      const r = DB.clients.find(x => x.id === cid);
      return {stage: stateOf('CMS', r), consent: r.insConsent || null, hist: (r.insHistory || []).map(h => h.label)};
    }, CID);
    return Object.assign(back, {page, said});
  };

  await t.step('Setup: a product catalogue is uploaded; the riders list is in Setup › Clients (CMS)', async () => {
    await t.eval(async () => { navigate('settings', 'inscatalogues'); await new Promise(r => setTimeout(r, 200)); });
    await t.page.fill('#insCatCompany', 'TATA');
    await t.page.fill('#insCatPlan', 'Sampoorna Raksha');
    await t.page.setInputFiles('#insCatFile', {name: 'ZZ_Sampoorna_Catalogue.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 catalogue')});
    await t.eval(async () => { await insCatSave(); await new Promise(r => setTimeout(r, 200)); });
    const r = await t.eval(async () => {
      const c = insCatalogueFor('tata', 'SAMPOORNA raksha');
      const f = c ? await sget(insCatFileKey(c.id), null) : null;
      return {c, file: !!(f && f.dataUrl), row: (document.getElementById('insCatTable') || {}).textContent || '',
        inConfig: JSON.stringify(DB.config.insCatalogues || []).indexOf('base64') >= 0, riders: cfgLabels('cms.insRiders')};
    });
    if(!r.c || !r.file || !/ZZ_Sampoorna_Catalogue\.pdf/.test(r.row)) throw new Error(JSON.stringify(r));
    if(r.inConfig) throw new Error('the file itself went into the config');
    if(r.riders.indexOf('Critical Illness') < 0) throw new Error('riders: ' + r.riders);
    return 'catalogue kept under its own key; ' + r.riders.length + ' riders in Setup';
  });

  await t.step('Send Illustration: Premium (not Modal Premium), Riders a dropdown with additional premiums, Total auto-calculated, catalogue attached, consent link in the letter', async () => {
    const r0 = await t.eval(async cid => {
      const c = {id: cid, cmsName: 'ZZ Insured Changes', email: 'zzinc@example.com', mobile: '9800111444',
        createdAt: new Date().toISOString(), assignedTo: me().id, rmName: me().id};
      initState('CMS', c); DB.clients = DB.clients.filter(x => x.id !== c.id).concat([c]); await save('clients');
      await doTransition('CMS', c.id, 'toInsurance');
      openInsuranceStepModal('CMS', c.id, 'insIllustrationSentT');
      const labels = [...document.querySelectorAll('#insStepForm label')].map(l => l.textContent.trim());
      insRiderAdd();
      const opts = [...document.querySelectorAll('#insRiderRows select option')].map(o => o.value);
      closeModal();
      return {labels, opts};
    }, CID);
    if(r0.labels.some(l => /Modal Premium/.test(l)) || !r0.labels.some(l => /^Premium \(₹\)/.test(l))) throw new Error('labels: ' + r0.labels.join(' | '));
    if(!r0.labels.some(l => /Total Premium/.test(l)) || r0.opts.indexOf('Critical Illness') < 0) throw new Error(JSON.stringify(r0));
    const bad = await step('insIllustrationSentT', {insCategory: 'Life Insurance', insCompany: 'TATA', insLifeType: 'Term Insurance',
      insPlanName: 'Sampoorna Raksha', insPremium: '20000', insIllustrationSentOn: '2026-12-10'}, {riders: [['Critical Illness', '']]});
    if(!bad.said.length || !/additional premium for Critical Illness/.test(bad.said[0])) throw new Error('a rider without its premium went through: ' + JSON.stringify(bad.said));
    await t.eval(() => closeModal());
    const r = await step('insIllustrationSentT', {insCategory: 'Life Insurance', insCompany: 'TATA', insLifeType: 'Term Insurance',
      insPlanName: 'Sampoorna Raksha', insSumAssured: '10000000', insPremium: '20000', insPremiumFrequency: 'Yearly'},
      {mail: true, riders: [['Critical Illness', '1500'], ['Waiver of Premium', '500']]});
    if(r.said.length) throw new Error(r.said.join(' | '));
    if(r.stage !== 'insIllustration') throw new Error('stage ' + r.stage);
    if(!/22,000/.test(r.out.total)) throw new Error('total on the box: ' + r.out.total);
    if(r.out.att.indexOf('ZZ_Sampoorna_Catalogue.pdf') < 0) throw new Error('catalogue not attached: ' + r.out.att);
    if(r.r.insTotalPremium !== '22000' || (r.r.insRiderList || []).length !== 2 || r.r.insRiders !== 'Critical Illness, Waiver of Premium') throw new Error(JSON.stringify(r.r));
    const m = await waitForMail(t, /Sampoorna Raksha/);
    if(!m) throw new Error('no letter');
    const text = m.text || m.body;
    if(!/ZZ_Sampoorna_Catalogue\.pdf/.test(m.body)) throw new Error('the catalogue is not on the letter');
    if(!/Critical Illness \(\+₹1,500\)/.test(text) || !/Total premium: ₹22,000/.test(text)) throw new Error('riders/total not in the letter');
    if(!/\?doc=DOC/.test(text) || !r.r.insConsent || !r.r.insConsent.token) throw new Error('no consent link in the letter');
    return 'total ₹22,000; catalogue attached; consent link sent';
  });

  await t.step('the client consents on their link and the case moves on to the CIF by itself', async () => {
    const token = await t.eval(cid => DB.clients.find(x => x.id === cid).insConsent.token, CID);
    const r = await consentOnLink(token, true, '');
    if(!r.page.decision || !/₹22,000/.test(r.page.summary) || !/Critical Illness/.test(r.page.summary)) throw new Error('the page: ' + JSON.stringify(r.page));
    if(r.stage !== 'insCif' || !r.consent.givenAt || !r.consent.online) throw new Error(JSON.stringify(r));
    return 'consent page showed the plan and ₹22,000; stage → ' + r.stage;
  });

  await t.step('CIF: Open Input Sheet | Send to Client | Not Required; a Life client is asked Basic Details + Life; the input sheet submits it', async () => {
    const r = await t.eval(async cid => {
      const c = DB.clients.find(x => x.id === cid);
      navigate('cms', c.id); await new Promise(z => setTimeout(z, 200));
      const buttons = [...document.querySelectorAll('button')].map(b => b.textContent.trim());
      const order = ['Open Input Sheet', 'Send to Client', 'Not Required'].map(l => buttons.indexOf(l));
      const keys = insCifAskedKeys(c);
      const health = insCifAskedKeys(Object.assign({}, c, {insCategory: 'General Insurance', insGeneralCategory: 'Health'}));
      const sections = formFields('INS_CIF').filter(f => f.t === 'section').map(f => f.l);
      insOpenCifSheet('CMS', c.id);
      const shown = [...document.querySelectorAll('#insCifSheet .form-section, #insCifSheet h3, #insCifSheet h4, #insCifSheet .section-title')].map(x => x.textContent.trim());
      const al = window.alert; const said = []; window.alert = m => said.push(m);
      await insSaveCifSheet(c.id, true);   // nothing filled: refused
      const held = stateOf('CMS', c);
      const set = (k, v) => { const el = document.getElementById('f_' + k); if(el){ el.value = v; el.dispatchEvent(new Event('change', {bubbles: true})); } };
      Object.entries({cif_name: 'ZZ Insured Changes', cif_dob: '1985-04-12', cif_gender: 'Male', cif_pan: 'ABCDE1234F', cif_mobile: '9800111444',
        cif_email: 'zzinc@example.com', cif_address: 'ZZ Street', cif_occupation: 'Engineer', ins_cif_annualIncome: '1500000', cif_politically: 'No',
        ins_life_height: '172', ins_life_weight: '70', ins_life_smoker: 'No', ins_life_alcohol: 'No', cif_declaration: 'I confirm'}).forEach(([k, v]) => set(k, v));
      await insSaveCifSheet(c.id, true);
      window.alert = al;
      return {order, keys, health, sections, shown, refused: said[0] || '', held, stage: stateOf('CMS', c), filled: c.cifFilledInternally, life: (c.formData.INS_CIF || {}).ins_life_height};
    }, CID);
    if(r.order.some(i => i < 0) || !(r.order[0] < r.order[1] && r.order[1] < r.order[2])) throw new Error('CIF buttons: ' + JSON.stringify(r.order));
    if(r.sections.join(' | ') !== '1. Basic Details | 2. Life Insurance | 3. Health Insurance | 4. General Insurance | Declaration') throw new Error('sections: ' + r.sections);
    if(r.keys.indexOf('ins_life_height') < 0 || r.keys.indexOf('ins_h_members') >= 0 || r.keys.indexOf('ins_g_type') >= 0 || r.keys.indexOf('cif_pan') < 0) throw new Error('life keys: ' + r.keys);
    if(r.health.indexOf('ins_h_members') < 0 || r.health.indexOf('ins_life_height') >= 0) throw new Error('health keys: ' + r.health);
    if(!/Date of Birth/.test(r.refused) || r.held !== 'insCif') throw new Error('an empty CIF was submitted: ' + JSON.stringify(r));
    if(r.stage !== 'insDocsCheck' || !r.filled || r.life !== '172') throw new Error(JSON.stringify(r));
    return 'Basic + Life asked of a Life client, Basic + Health of a Health one; input sheet → ' + r.stage;
  });

  await t.step('the insurance CIF sent to the client carries only Basic Details + Life; Not Required skips to Documents Verification', async () => {
    const r = await t.eval(async () => {
      const c = {id: 'CMS-ZINC2', cmsName: 'ZZ Second Changes', email: 'zzinc2@example.com', mobile: '9800111445', insCategory: 'Life Insurance',
        createdAt: new Date().toISOString(), assignedTo: me().id, rmName: me().id};
      initState('CMS', c); c.cmsStage = 'insCif'; DB.clients = DB.clients.filter(x => x.id !== c.id).concat([c]); await save('clients');
      openSendCifModal('CMS', c.id, 'insCifSend');
      const offered = [...document.querySelectorAll('#f_cifForm option')].map(o => o.value);
      await submitSendCif('CMS', c.id, 'insCifSend');
      const link = DB.docLinks.find(l => l.token === c.cifDocToken) || {};
      const al = window.alert; window.alert = () => {};
      openInsuranceStepModal('CMS', c.id, 'insCifNotRequired');
      document.getElementById('f_insCifSkipReason').value = 'Existing client, CIF on file';
      await submitInsuranceStep(c.id, 'insCifNotRequired');
      window.alert = al;
      return {offered, type: link.type, only: link.onlyFields || [], stage: stateOf('CMS', c), skipped: c.insCifNotRequired};
    });
    if(r.offered.join() !== 'INS_CIF' || r.type !== 'INS_CIF') throw new Error('offered ' + r.offered + ', sent ' + r.type);
    if(r.only.indexOf('ins_life_smoker') < 0 || r.only.indexOf('ins_g_value') >= 0) throw new Error('link asks ' + r.only);
    if(r.stage !== 'insDocsCheck' || !r.skipped) throw new Error(JSON.stringify(r));
    const inv = await t.eval(() => { const c = {id: 'x', cmsStage: 'cifStage'}; return activeFormsInCategory('CIF').filter(t => formQuestionCount(t) && !(formMeta(t) || {}).insurance); });
    if(inv.indexOf('INS_CIF') >= 0) throw new Error('the investment route would be offered the insurance CIF');
    return 'link asks ' + r.only.length + ' questions (Basic + Life); Not Required → ' + r.stage;
  });

  await t.step('Documents Verification checklist: grouped, numbered, with a progress bar and an Outstanding-only filter', async () => {
    const r = await t.eval(async cid => {
      const c = DB.clients.find(x => x.id === cid);
      navigate('cms', c.id); await new Promise(z => setTimeout(z, 200));
      const groups = [...document.querySelectorAll('#dvPanel .dv-group-head b')].map(b => b.textContent);
      const bar = !!document.querySelector('#dvPanel .dv-bar');
      const items = docsVerifyItems(c);
      await setDocsVerifyAnswer(c.id, items[0].id, 'v', 'Yes');
      window._dvOnlyOpen = true; render(); await new Promise(z => setTimeout(z, 100));
      const rows = document.querySelectorAll('#dvPanel .dv-row').length;
      window._dvOnlyOpen = false;
      for(const i of items) await setDocsVerifyAnswer(c.id, i.id, 'v', 'Yes');
      await submitDocsVerify(c.id);
      await doTransition('CMS', c.id, 'insDocsCheckedT');
      return {groups, bar, rows, total: items.length, stage: stateOf('CMS', c)};
    }, CID);
    if(r.groups.join() !== 'Documents,Insurance checks' || !r.bar || r.rows !== r.total - 1) throw new Error(JSON.stringify(r));
    if(r.stage !== 'insProposal') throw new Error('stage ' + r.stage);
    return r.total + ' checks in 2 groups; Outstanding only left ' + r.rows;
  });

  await t.step('Medical: Examination Mode / Date / Diagnostic Center Name required; Medical Status must be Medical Complete; no insurer portal', async () => {
    for(const [id, fill] of [['insProposalSubmitted', {insProposalNo: 'PRP-9'}], ['insProposalUpdated', {insProposalNo: 'PRP-9'}],
      ['insPremiumPaid', {insPaymentMode: 'UPI'}]]){ const x = await step(id, fill); if(x.said.length) throw new Error(id + ': ' + x.said); }
    const labels = await t.eval(cid => {
      openInsuranceStepModal('CMS', cid, 'insMedicalYes');
      const a = [...document.querySelectorAll('#insStepForm label')].map(l => l.textContent.trim()); closeModal();
      openInsuranceStepModal('CMS', cid, 'insMedicalDone');
      const b = [...document.querySelectorAll('#insStepForm label')].map(l => l.textContent.trim()); closeModal();
      return {a, b, all: JSON.stringify(CMS_FIELDS['Insurance Policy'])};
    }, CID);
    ['Examination Mode', 'Examination Date', 'Diagnostic Center Name'].forEach(l => { if(!labels.a.some(x => x.indexOf(l) === 0 && /\*/.test(x))) throw new Error('not asked as required: ' + l + ' in ' + labels.a); });
    if(!labels.b.some(x => /^Medical Status/.test(x)) || /insurer portal/i.test(labels.b.join() + labels.all)) throw new Error('medical completed asks ' + labels.b);
    const noCentre = await step('insMedicalYes', {insMedicalType: 'Tele-medical', insMedicalDate: '2026-12-20'});
    if(!/Diagnostic Center Name/.test(noCentre.said[0] || '')) throw new Error('went through without the center: ' + JSON.stringify(noCentre.said));
    await t.eval(() => closeModal());
    const a = await step('insMedicalYes', {insMedicalType: 'Tele-medical', insMedicalDate: '2026-12-20', insMedicalCentre: 'ZZ Diagnostics'});
    const pend = await step('insMedicalDone', {insMedicalStatus: 'Pending'});
    if(!/Medical Complete/.test(pend.said[0] || '') || pend.stage !== 'insMedicalCheckup') throw new Error('pending let through: ' + JSON.stringify(pend.said));
    await t.eval(() => closeModal());
    const b = await step('insMedicalDone', {insMedicalStatus: 'Medical Complete'});
    if(a.stage !== 'insMedicalCheckup' || b.stage !== 'insMedicalOutcome') throw new Error(a.stage + ' → ' + b.stage);
    return 'checkup → Medical Complete → ' + b.stage;
  });

  await t.step('after the medical: additional requirements raise a task with the remark; a loading adds premium and the client consents on their link', async () => {
    const offered = await t.eval(() => getBlueprint('CMS').transitions.filter(x => x.from === 'insMedicalOutcome' && x.kind === 'forward').map(x => x.label));
    ['Accepted — Without Loading (Same Premium)', 'Accepted — With Loading', 'Additional Requirements', 'Rejected'].forEach(l => {
      if(offered.indexOf(l) < 0) throw new Error('missing ' + l + ' in ' + offered); });
    const a = await step('insMedAddlReq', {insMedAddlRemark: 'Insurer wants a fresh ECG'});
    const task = await t.eval(cid => (DB.tasks.find(x => x.clientId === cid && x.taskType === INS_ADDL_REQ_TASK && x.overallStatus !== 'Completed') || {}).description || '', CID);
    if(a.stage !== 'insMedicalOutcome' || !/fresh ECG/.test(task)) throw new Error(a.stage + ' task: ' + task);
    const b = await step('insMedLoading', {insLoadingPremium: '3000', insLoadingReason: 'BMI'}, {mail: true});
    if(b.said.length || b.stage !== 'insLoadingConsent') throw new Error(JSON.stringify({said: b.said, stage: b.stage}));
    if(b.r.insTotalPremium !== '25000') throw new Error('total after the loading: ' + b.r.insTotalPremium);
    const closed = await t.eval(cid => DB.tasks.filter(x => x.clientId === cid && x.taskType === INS_ADDL_REQ_TASK).every(x => x.overallStatus === 'Completed'), CID);
    if(!closed) throw new Error('the additional-requirement task stayed open');
    const m = await waitForMail(t, /consent is needed/i);
    if(!m || !/₹25,000/.test(m.text || m.body) || !/\?doc=DOC/.test(m.text || m.body)) throw new Error('consent letter: ' + (m && (m.text || m.body)));
    const r = await consentOnLink(b.r.insConsent.token, true, '');
    if(!/Loading/.test(r.page.summary) || r.stage !== 'insPolicyIssuance') throw new Error(JSON.stringify(r));
    return 'task raised and closed; total ₹25,000; client consented → ' + r.stage;
  });

  await t.step('the other outcomes: without loading goes on at the same premium; rejected closes; asking for changes holds the case', async () => {
    const r = await t.eval(async () => {
      const mk = async (id) => { const c = {id, cmsName: 'ZZ ' + id, insCategory: 'Life Insurance', insPremium: '10000', createdAt: new Date().toISOString(), assignedTo: me().id, rmName: me().id};
        initState('CMS', c); c.cmsStage = 'insMedicalOutcome'; DB.clients = DB.clients.filter(x => x.id !== id).concat([c]); await save('clients'); return c; };
      const run = async (c, step, fill) => { openInsuranceStepModal('CMS', c.id, step);
        Object.entries(fill).forEach(([k, v]) => { const el = document.getElementById('f_' + k); el.value = v; el.dispatchEvent(new Event('change', {bubbles: true})); });
        await submitInsuranceStep(c.id, step); return stateOf('CMS', c); };
      const al = window.alert; window.alert = () => {};
      const a = await mk('CMS-ZINC3'), b = await mk('CMS-ZINC4');
      const sa = await run(a, 'insMedAccepted', {});
      const sb = await run(b, 'insMedRejected', {insRejectionReason: 'Declined on medical grounds'});
      window.alert = al;
      return {sa, prem: a.insTotalPremium, sb, status: b.insuranceStatus};
    });
    if(r.sa !== 'insPolicyIssuance' || r.prem !== '10000' || r.sb !== 'insClosed' || r.status !== 'Rejected') throw new Error(JSON.stringify(r));
    // Changes asked for on the illustration link: noted, and the case waits.
    const tok = await t.eval(async () => {
      const c = {id: 'CMS-ZINC5', cmsName: 'ZZ Five', insCategory: 'Life Insurance', insCompany: 'LIC', insLifeType: 'Term Insurance', insPlanName: 'Tech Term',
        insPremium: '9000', createdAt: new Date().toISOString(), assignedTo: me().id, rmName: me().id};
      initState('CMS', c); c.cmsStage = 'insIllustration'; DB.clients = DB.clients.filter(x => x.id !== c.id).concat([c]);
      const token = await insCreateConsentLink(c, 'illustration'); window._insConsentMade = null; await save('clients'); return token;
    });
    const back = await t.eval(cid => cid, 'CMS-ZINC5');
    const ctx = await t.page.context().browser().newContext(); const p = await ctx.newPage();
    p.on('dialog', d => d.accept());
    await p.goto(t.url('/?doc=' + encodeURIComponent(tok)), {waitUntil: 'domcontentloaded'}); await p.waitForTimeout(1800);
    await p.evaluate(async tk => { const el = document.getElementById('f_ins_consent'); el.value = INS_CONSENT_NO; el.dispatchEvent(new Event('change', {bubbles: true}));
      document.getElementById('f_ins_consentRemark').value = 'Lower the sum assured'; await submitDocForm(tk); }, tok);
    await p.waitForTimeout(1200); await ctx.close();
    const c5 = await t.eval(async cid => { await liveRefresh(['clients']); const c = DB.clients.find(x => x.id === cid);
      return {stage: stateOf('CMS', c), changes: !!(c.insConsent || {}).changesAt, last: (c.insHistory || []).slice(-1)[0] || {}}; }, back);
    if(c5.stage !== 'insIllustration' || !c5.changes || !/Lower the sum assured/.test(c5.last.note || '')) throw new Error(JSON.stringify(c5));
    return 'without loading → policy at ₹10,000; rejected → closed; changes asked → held, with the remark';
  });
});
