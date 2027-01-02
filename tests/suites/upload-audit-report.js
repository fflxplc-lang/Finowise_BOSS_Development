/* REPORTS › AUM & SIP UPLOAD AUDIT (30-12-2026).
   Client by client: AUM / SIP file uploaded or not, how many different files and on which platforms, the
   values they give; filters; an Excel download of the rows shown. Synthetic clients only (ZZ UA …). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  await t.step('three clients: one with a client-wise AUM file and a bulk file on two platforms plus a SIP file; one with an AUM file only; one with nothing', async () => {
    await t.eval(async ()=>{
      const now = new Date().toISOString();
      const mk = (name, pan)=>{ const c = {id: uid('CMS'), cmsName: name, pan, rmName: currentUser, branch: 'ZZ Branch', createdAt: now}; initState('CMS', c); DB.clients.push(c); return c; };
      const a = mk('ZZ UA Asha', 'ZZUAA1234A'), b = mk('ZZ UA Bala', 'ZZUAB1234B'), n = mk('ZZ UA None', 'ZZUAN1234N');
      await save('clients');
      await maCreateUpload({uploadType: 'client', clientName: a.cmsName, clientId: a.id, platform: 'NJ', product: 'MF', kind: 'aum', batchId: uid('CWI'), file: 'NJ_ASHA.xls', status: 'Processed',
        rows: [{client_name: a.cmsName, cid: a.id, security_name: 'ZZ Flexi', invested: 100000, current_value: 120000}]});
      await maCreateUpload({uploadType: 'platform', platform: 'Finowise', product: 'MF', kind: 'aum', batchId: uid('PW'), file: 'FINOWISE_BULK.xlsx', status: 'Processed',
        rows: [{client_name: a.cmsName, pan: a.pan, security_name: 'ZZ Midcap', invested: 50000, current_value: 60000},
               {client_name: b.cmsName, pan: b.pan, security_name: 'ZZ Bluechip', invested: 70000, current_value: 80000},
               {client_name: 'ZZ UA Nobody', pan: 'ZZUAX1234X', security_name: 'ZZ Orphan', invested: 1, current_value: 1}]});
      await maCreateUpload({uploadType: 'client', clientName: a.cmsName, clientId: a.id, platform: 'NJ', product: 'MF', kind: 'sip', batchId: uid('CWI'), file: 'NJ_SIP_ASHA.xls', status: 'Processed',
        rows: [{client_name: a.cmsName, cid: a.id, security_name: 'ZZ Flexi', identifier: 'F1', sip_amount: 5000, monthly_amount: 5000, live: true, status: 'Active'}]});
      maInvalidate(); await maSyncCrm();
      window._uaIds = {a: a.id, b: b.id, n: n.id};
    });
    return 'made';
  });

  const open = () => t.eval(async ()=>{ window._ua = {q: 'ZZ UA', show: '', platform: ''}; navigate('reports'); openReport('uploadAudit'); await new Promise(z=>setTimeout(z, 300));
    const row = id => { const tr = document.querySelector('#uaTable tr[data-ua="' + id + '"]'); return tr ? [...tr.children].map(td=>td.textContent.replace(/\s+/g, ' ').trim()) : null; };
    return {a: row(window._uaIds.a), b: row(window._uaIds.b), n: row(window._uaIds.n), note: (document.getElementById('repOpen') || {}).textContent || ''}; });

  await t.step('on the Reports shelf, and each client\'s row says what was uploaded, how many files, and the values', async () => {
    const card = await t.eval(async ()=>{ navigate('reports'); openReport(''); await new Promise(z=>setTimeout(z, 200)); return /AUM & SIP Upload Audit/.test(document.getElementById('content').textContent); });
    if(!card) throw new Error('not on the Reports shelf');
    const r = await open();
    if(!r.a || !r.b || !r.n) throw new Error('rows: ' + JSON.stringify(r).slice(0, 300));
    const [, , aAum, aVal, aSip, aSipVal, aFiles] = r.a;
    if(!/2 files/.test(aAum) || !/Finowise/.test(aAum) || !/NJ/.test(aAum) || !/1,80,000/.test(aVal) || !/1 file/.test(aSip) || !/5,000/.test(aSipVal) || aFiles !== '3')
      throw new Error('Asha: ' + JSON.stringify(r.a));
    if(!/1 file/.test(r.b[2]) || !/No SIP file/.test(r.b[4]) || !/80,000/.test(r.b[3]) || r.b[6] !== '1') throw new Error('Bala: ' + JSON.stringify(r.b));
    if(!/No AUM file/.test(r.n[2]) || !/No SIP file/.test(r.n[4]) || r.n[6] !== '0') throw new Error('None: ' + JSON.stringify(r.n));
    if(!/match no client/.test(r.note)) throw new Error('the unmatched row is not reported');
    return 'Asha: 2 AUM files (Finowise, NJ) ₹1,80,000 + 1 SIP file ₹5,000 = 3 files; Bala: 1 AUM, no SIP; None: neither; unmatched rows reported';
  });

  await t.step('the filters: no SIP file, neither file, by platform', async () => {
    const r = await t.eval(async ()=>{
      const ids = () => [...document.querySelectorAll('#uaTable tr[data-ua]')].map(tr=>tr.getAttribute('data-ua'));
      const out = {};
      for(const [k, v] of [['show', 'noSip'], ['show', 'none'], ['show', 'multi']]){ window._ua = {q: 'ZZ UA', show: v, platform: ''}; render(); await new Promise(z=>setTimeout(z, 100)); out[v] = ids(); }
      window._ua = {q: 'ZZ UA', show: '', platform: 'NJ'}; render(); await new Promise(z=>setTimeout(z, 100)); out.nj = ids();
      return {out, I: window._uaIds};
    });
    const {out, I} = r;
    const same = (x, y) => x.slice().sort().join() === y.slice().sort().join();
    if(!same(out.noSip, [I.b, I.n]) || !same(out.none, [I.n]) || !same(out.multi, [I.a]) || !same(out.nj, [I.a])) throw new Error(JSON.stringify(r));
    return 'no SIP → Bala, None; neither → None; more than one AUM file → Asha; NJ → Asha';
  });

  await t.step('the download is the rows shown, one sheet with every column', async () => {
    const r = await t.eval(async ()=>{
      window._ua = {q: 'ZZ UA', show: '', platform: ''}; render(); await new Promise(z=>setTimeout(z, 100));
      let got = null; const real = downloadXlsx; downloadXlsx = (s, name)=>{ got = {s, name}; return 1; };
      try { document.getElementById('uaDownload').click(); } finally { downloadXlsx = real; }
      return got && {name: got.name, head: got.s[0].rows[0], rows: got.s[0].rows.slice(1).map(x=>[x[0], x[5], x[6], x[9], x[10], x[14], x[16]])};
    });
    if(!r || !/AUM_SIP_upload_audit/.test(r.name) || r.rows.length !== 3 || r.head.length !== 17) throw new Error(JSON.stringify(r));
    const asha = r.rows.find(x=>x[0] === 'ZZ UA Asha');
    if(JSON.stringify(asha) !== JSON.stringify(['ZZ UA Asha', 'Yes', 2, 180000, 'Yes', 5000, 3])) throw new Error(JSON.stringify(asha));
    return r.name + ' · ' + r.rows.length + ' rows × ' + r.head.length + ' columns';
  });

  if(process.env.UA_SHOT) await t.step('shot', async () => { await t.eval(async ()=>{ window._ua = {q: 'ZZ UA', show: '', platform: ''}; render(); await new Promise(z=>setTimeout(z, 200)); });
    await t.page.setViewportSize({width: 1400, height: 820}); await t.page.screenshot({path: process.env.UA_SHOT}); return 'saved'; });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
