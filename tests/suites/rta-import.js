/* RTA FILES — CAMS AND KFINTECH (11-12-2026).

   Setup › Platform Import Mapping › RTA files: a CAMS and a KFintech slot for
   each of Finowise and Freedom LifeX, on the AUM side and the SIP side. The
   registrar and the report are told from the columns; rows are validated,
   duplicates reported, other-entity rows refused by ARN; AUM rows become
   holdings and SIP rows SIPs, under each entity's own platform, never mixed.
   Synthetic data only. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  await t.eval(async ()=>{
    window.confirm = () => true; window._alerts = []; window.alert = m => window._alerts.push(String(m));
    window._zzX = (rows, name) => new File([xlsxWrite([{name: 'Sheet0', rows}])], name);
    window._zzT = (rows, name, d) => new File([rows.map(r=>r.join(d)).join('\r\n')], name, {type: 'text/plain'});
    /* a dBase III file, as CAMS mails them */
    window._zzDbf = (fields, rows, name) => {
      const hlen = 32 + fields.length * 32 + 1, rlen = 1 + fields.reduce((n, f)=>n + f[2], 0);
      const buf = new Uint8Array(hlen + rows.length * rlen + 1); const dv = new DataView(buf.buffer);
      buf[0] = 0x03; buf[1] = 126; buf[2] = 12; buf[3] = 11; dv.setUint32(4, rows.length, true); dv.setUint16(8, hlen, true); dv.setUint16(10, rlen, true);
      fields.forEach(([n, type, len], i)=>{ const p = 32 + i * 32; for(let j = 0; j < n.length; j++) buf[p + j] = n.charCodeAt(j); buf[p + 11] = type.charCodeAt(0); buf[p + 16] = len; });
      buf[hlen - 1] = 0x0D;
      rows.forEach((r, i)=>{ let p = hlen + i * rlen; buf[p++] = 0x20;
        fields.forEach(([, type, len], j)=>{ let s = String(r[j] == null ? '' : r[j]); s = type === 'N' ? s.padStart(len).slice(-len) : s.padEnd(len).slice(0, len);
          for(let k = 0; k < len; k++) buf[p + k] = s.charCodeAt(k); p += len; }); });
      buf[buf.length - 1] = 0x1A;
      return new File([buf], name);
    };
    const now = new Date().toISOString();
    for(const [id, nm, pan] of [['CMS-ZZR1', 'ZZ Rta One', 'ZZRPA1111A'], ['CMS-ZZR2', 'ZZ Rta Two', 'ZZRPB2222B'], ['CMS-ZZR3', 'ZZ Rta Three', 'ZZRPC3333C']]){
      const c = {id, cmsName: nm, pan, rmName: currentUser, createdAt: now}; initState('CMS', c); DB.clients.push(c);
    }
    await save('clients');
    window._zzRun = async (files) => {
      RTA.picked = {}; RTA.result = null;
      Object.keys(files).forEach(k=>{ RTA.picked[k] = files[k]; });
      await rtaUploadAll();
      closeModal && closeModal();
      return RTA.result.results.map(r=>({key: r.job.key, kind: r.kind || '', ok: !!r.ok, skipped: !!r.skipped, error: r.error || '',
        rows: (r.created || []).filter(c=>!c.skipped).reduce((n, c)=>n + c.rowsCount, 0), notes: r.notes || [],
        refused: r.read ? r.read.errors.length : 0, dups: r.read ? r.read.dups.length : 0, other: r.read ? r.read.other.length : 0,
        zero: r.read ? r.read.zero.length : 0, why: r.read ? r.read.errors.map(e=>e.why) : [], histId: r.histId}));
    };
    window._zzCams = [
      ['CAMS Investor Services — folio balance', 'As on 25-11-2026'], [],
      ['AMC_CODE', 'FOLIO_NO', 'PRODCODE', 'SCHEME', 'INV_NAME', 'PAN_NO', 'CLOS_BAL', 'NAV', 'ASON_DATE', 'RUPEE_BAL', 'BROKCODE'],
      ['ZZ', '1234567/89', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ RTA ONE', 'ZZRPA1111A', '1000.000', '50.25', '11/25/2026', '50250.00', 'ARN-11111'],
      ['ZZ', '1234567/89', 'ZZL1', 'ZZ Liquid Fund - Regular Growth', 'ZZ RTA ONE', 'ZZRPA1111A', '10.5', '3000', '11/25/2026', '', 'ARN-11111'],
      ['ZZ', '1234567/89', 'ZZL1', 'ZZ Liquid Fund - Regular Growth', 'ZZ RTA ONE', 'ZZRPA1111A', '10.5', '3000', '11/25/2026', '', 'ARN-11111'],
      ['ZZ', '7654321', 'ZZT1', 'ZZ Tax Saver (ELSS) - Regular Growth', 'ZZ RTA TWO', 'ZZRPB2222B', '100', '80', '11/25/2026', '8000', 'ARN-11111'],
      ['ZZ', '7654321', 'ZZT1', 'ZZ Tax Saver (ELSS) - Regular Growth', 'ZZ RTA TWO', 'ZZRPB2222B', '50', '80', '11/25/2026', '4000', 'ARN-11111'],
      ['ZZ', '5550001', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ RTA THREE', 'ZZRPC3333C', '200', '50.25', '11/25/2026', '10050', 'ARN-22222'],
      ['ZZ', '', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ NO FOLIO', '', '5', '50.25', '11/25/2026', '251.25', 'ARN-11111'],
      ['ZZ', '9990001', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ NO UNITS', '', '', '', '11/25/2026', '', 'ARN-11111'],
      ['ZZ', '8880001', 'ZZM1', 'ZZ Midcap Fund - Regular Growth', 'ZZ RTA TWO', 'ZZRPB2222B', '0', '120', '11/25/2026', '0', 'ARN-11111'],
      ['', '', '', 'Grand Total', '', '', '', '', '', '72550', ''],
    ];
  });

  await t.step('Setup › Platform Import Mapping has an RTA files tab: CAMS and KFintech for each entity, AUM and SIP', async () => {
    const r = await t.eval(async ()=>{
      window._impMapSection = 'rta'; navigate('settings', 'importmaps'); await new Promise(z=>setTimeout(z, 250));
      return {tab: [...document.querySelectorAll('.tab')].some(x=>/RTA files/.test(x.textContent) && x.classList.contains('active')),
        slots: [...document.querySelectorAll('#rtaSection input[type=file][data-rta]')].map(i=>i.getAttribute('data-rta')),
        aum: !!document.getElementById('rtaGrid_aum'), sip: !!document.getElementById('rtaGrid_sip')};
    });
    const want = ['aum:finowise:cams', 'aum:finowise:kfin', 'aum:freedomlifex:cams', 'aum:freedomlifex:kfin',
      'sip:finowise:cams', 'sip:finowise:kfin', 'sip:freedomlifex:cams', 'sip:freedomlifex:kfin'];
    if(!r.tab || !r.aum || !r.sip || want.some(w=>!r.slots.includes(w))) throw new Error(JSON.stringify(r));
    return r.slots.length + ' slots';
  });

  await t.step('ARN codes are saved per entity; one ARN on both is refused', async () => {
    const r = await t.eval(async ()=>{
      document.getElementById('rtaArn_finowise').value = 'ARN-11111'; document.getElementById('rtaArn_freedomlifex').value = 'ARN-11111';
      window._alerts = []; await rtaSaveArns(); const clash = window._alerts.slice();
      await new Promise(z=>setTimeout(z, 100));
      document.getElementById('rtaArn_finowise').value = 'ARN-11111'; document.getElementById('rtaArn_freedomlifex').value = 'arn 22222';
      await rtaSaveArns();
      return {clash, cfg: DB.config.rtaEntities, f: rtaArns('finowise'), l: rtaArns('freedomlifex')};
    });
    if(!/both/.test(r.clash.join(' ')) || r.f.join() !== '11111' || r.l.join() !== '22222' || r.cfg.freedomlifex.arns !== 'ARN-22222') throw new Error(JSON.stringify(r));
    return 'Finowise ' + r.cfg.finowise.arns + ' · Freedom LifeX ' + r.cfg.freedomlifex.arns;
  });

  await t.step('a CAMS AUM file for Finowise: validated, duplicates and other-entity rows left out, lots added, MM/DD dates read', async () => {
    const r = await t.eval(async ()=>{
      const res = await window._zzRun({'aum:finowise:cams': window._zzX(window._zzCams, 'WBR9_folio_balance.xlsx')});
      const st = maState();
      const h = st.holdings.filter(x=>x._u.rta === 'CAMS' && x.platform === 'Finowise');
      return {res: res[0], lines: h.map(x=>[x._c.clientId, x.identifier, x.security_name, x.quantity, x.current_value, x.as_of]),
        up: maUploads().filter(u=>u.rta === 'CAMS').map(u=>[u.platform, u.kind, u.version, u.snapshotDate])};
    });
    const x = r.res;
    if(!x.ok || x.kind !== 'aum' || x.rows !== 3 || x.dups !== 1 || x.other !== 1 || x.refused !== 2 || x.zero !== 1) throw new Error(JSON.stringify(r));
    if(!x.why.some(w=>/No folio/.test(w)) || !x.why.some(w=>/No units or value/.test(w))) throw new Error(JSON.stringify(x.why));
    const liquid = r.lines.find(l=>/Liquid/.test(l[2])), elss = r.lines.find(l=>/Tax Saver/.test(l[2]));
    if(!liquid || liquid[4] !== 31500 || liquid[5] !== '2026-11-25' || liquid[0] !== 'CMS-ZZR1') throw new Error('liquid ' + JSON.stringify(r.lines));
    if(!elss || elss[3] !== 150 || elss[4] !== 12000 || elss[0] !== 'CMS-ZZR2') throw new Error('elss lots ' + JSON.stringify(r.lines));
    if(r.up.length !== 1 || r.up[0][0] !== 'Finowise' || r.up[0][3] !== '2026-11-25') throw new Error(JSON.stringify(r.up));
    return x.rows + ' saved · ' + x.refused + ' refused · ' + x.dups + ' duplicate · ' + x.other + ' Freedom LifeX row · value from units × NAV';
  });

  await t.step('the error report is kept with the import history', async () => {
    const r = await t.eval(async ()=>{
      const h = DB.importHistory.filter(x=>/RTA · Finowise · CAMS/.test(x.module)).pop();
      const f = h && DB[imFailedKey(h.id)];
      return {module: h && h.module, failed: h && h.failedRows, kind: h && imKindOf(h), verdicts: f ? f.rows.map(x=>x.verdict) : [], cells: f ? f.rows[0].cells.length : 0};
    });
    if(r.failed !== 4 || r.kind !== 'platform' || !r.verdicts.includes('Duplicate') || !r.verdicts.includes('Other entity') || !r.verdicts.includes('Refused') || r.cells < 10)
      throw new Error(JSON.stringify(r));
    return r.module + ' · ' + r.verdicts.join(', ');
  });

  await t.step('the same file again is not saved twice', async () => {
    const r = await t.eval(async ()=>(await window._zzRun({'aum:finowise:cams': window._zzX(window._zzCams, 'WBR9_folio_balance.xlsx')}))[0]);
    if(r.ok || !r.skipped) throw new Error(JSON.stringify(r));
    return 'skipped';
  });

  await t.step('a KFintech SIP file (~ delimited) chosen under AUM is filed under SIP, for Freedom LifeX only', async () => {
    const r = await t.eval(async ()=>{
      const rows = [['Fund', 'Folio Number', 'Scheme Code', 'Fund Description', 'Investor Name', 'PAN', 'SIP Regn No', 'SIP Regn Date', 'Start Date', 'End Date', 'Amount', 'Frequency', 'Status', 'Agent Code', 'Cease Date'],
        ['ZZK', '4440001', 'ZZK1', 'ZZ Flexi Cap Fund - Growth', 'ZZ RTA THREE', 'ZZRPC3333C', 'SIP0001', '01/10/2025', '05/11/2025', '05/12/2035', '5000', 'Monthly', 'Active', 'ARN-22222', ''],
        ['ZZK', '4440001', 'ZZK2', 'ZZ Gilt Fund - Growth', 'ZZ RTA THREE', 'ZZRPC3333C', 'SIP0002', '01/10/2025', '10/11/2025', '10/12/2035', '9000', 'Quarterly', 'Active', 'ARN-22222', ''],
        ['ZZK', '4440001', 'ZZK2', 'ZZ Gilt Fund - Growth', 'ZZ RTA THREE', 'ZZRPC3333C', 'SIP0002', '01/10/2025', '10/11/2025', '10/12/2035', '9000', 'Quarterly', 'Active', 'ARN-22222', ''],
        ['ZZK', '4440002', 'ZZK1', 'ZZ Flexi Cap Fund - Growth', 'ZZ RTA THREE', 'ZZRPC3333C', 'SIP0003', '01/10/2024', '05/11/2024', '05/12/2034', '2000', 'Monthly', 'Ceased', 'ARN-22222', '05/06/2026'],
        ['ZZK', '4440003', 'ZZK1', 'ZZ Flexi Cap Fund - Growth', 'ZZ RTA THREE', 'ZZRPC3333C', 'SIP0004', '01/10/2024', '05/11/2024', '05/12/2034', '-1', 'Monthly', 'Active', 'ARN-22222', '']];
      const res = (await window._zzRun({'aum:freedomlifex:kfin': window._zzT(rows, 'MFSD243_sip.txt', '~')}))[0];
      const sips = maState().sips.filter(s=>s._u.rta === 'KFintech');
      return {res, sips: sips.map(s=>[s.platform, s.identifier, s.sip_amount, s.monthly_amount, s.live, s.frequency, s.sip_day, s._c.clientId]),
        hold: maState().holdings.filter(h=>h._u.rta === 'KFintech').length};
    });
    const x = r.res;
    if(!x.ok || x.kind !== 'sip' || x.rows !== 3 || x.dups !== 1 || x.refused !== 1 || !x.notes.some(n=>/filed under SIP/.test(n)) || r.hold) throw new Error(JSON.stringify(r));
    const q = r.sips.find(s=>s[2] === 9000), ceased = r.sips.find(s=>s[2] === 2000);
    if(!q || q[0] !== 'Freedomlifex' || q[3] !== 3000 || q[5] !== 'Quarterly' || q[6] !== 10 || q[7] !== 'CMS-ZZR3') throw new Error('quarterly ' + JSON.stringify(r.sips));
    if(!ceased || ceased[4] !== false) throw new Error('ceased ' + JSON.stringify(r.sips));
    return x.rows + ' SIPs under Freedomlifex · quarterly ₹9,000 = ₹3,000 a month · ceased one not live · nothing in AUM';
  });

  await t.step('a KFintech file in a CAMS slot, a transaction feed, and a file wholly the other entity’s are refused with the reason', async () => {
    const r = await t.eval(async ()=>{
      const kf = [['Fund', 'Folio Number', 'Product Code', 'Fund Description', 'Investor Name', 'PAN', 'Balance Units', 'NAV', 'NAV Date', 'Market Value', 'Agent Code'],
        ['ZZK', '4440009', 'ZZK1', 'ZZ Flexi Cap Fund - Growth', 'ZZ RTA ONE', 'ZZRPA1111A', '10', '100', '25-11-2026', '1000', 'ARN-11111']];
      const tx = [['AMC_CODE', 'FOLIO_NO', 'PRODCODE', 'SCHEME', 'INV_NAME', 'TRXNTYPE', 'TRXNNO', 'TRADDATE', 'PURPRICE', 'UNITS', 'AMOUNT', 'BROKCODE'],
        ['ZZ', '1234567/89', 'ZZB1', 'ZZ Bluechip Fund', 'ZZ RTA ONE', 'P', '1', '11/01/2026', '50', '10', '500', 'ARN-11111']];
      const other = [['FOLIO_NO', 'PRODCODE', 'SCHEME', 'INV_NAME', 'PAN_NO', 'CLOS_BAL', 'NAV', 'RUPEE_BAL', 'BROKCODE'],
        ['5550002', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ RTA THREE', 'ZZRPC3333C', '1', '50', '50', 'ARN-22222']];
      const first = await window._zzRun({'aum:finowise:cams': window._zzX(kf, 'kfin_aum.xlsx'), 'sip:finowise:cams': window._zzX(tx, 'WBR2_txn.xlsx')});
      return first.concat(await window._zzRun({'aum:finowise:cams': window._zzX(other, 'cams_other.xlsx')}).then(x=>x.map(y=>Object.assign(y, {key: 'other'}))));
    });
    const by = k => r.find(x=>x.key === k) || {};
    if(!/looks like a KFintech file/.test(by('aum:finowise:cams').error)) throw new Error(JSON.stringify(r));
    if(!/transaction feed/.test(by('sip:finowise:cams').error)) throw new Error(JSON.stringify(r));
    if(!/Every row in this file is Freedom LifeX/.test(by('other').error) || r.some(x=>x.ok)) throw new Error(JSON.stringify(r));
    return 'wrong registrar · transaction feed · other entity — none saved';
  });

  await t.step('a Freedom LifeX CAMS AUM file as .dbf: read, kept apart from Finowise, and a zero balance closes the folio', async () => {
    const r = await t.eval(async ()=>{
      const F = [['FOLIO_NO', 'C', 12], ['PRODCODE', 'C', 6], ['SCHEME', 'C', 40], ['INV_NAME', 'C', 20], ['PAN_NO', 'C', 10], ['CLOS_BAL', 'N', 12], ['NAV', 'N', 10], ['NAV_DATE', 'D', 8], ['BROKCODE', 'C', 10]];
      const first = window._zzDbf(F, [['5550001', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ RTA THREE', 'ZZRPC3333C', '200.000', '50.25', '20261125', 'ARN-22222'],
        ['5550003', 'ZZM1', 'ZZ Midcap Fund - Regular Growth', 'ZZ RTA THREE', 'ZZRPC3333C', '10.000', '120', '20261125', 'ARN-22222']], 'WBR22_flx.dbf');
      const a = (await window._zzRun({'aum:freedomlifex:cams': first}))[0];
      const flx1 = maState().holdings.filter(h=>h.platform === 'Freedomlifex' && h._u.rta === 'CAMS').map(h=>[h.identifier, h.current_value]);
      const second = window._zzDbf(F, [['5550001', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ RTA THREE', 'ZZRPC3333C', '200.000', '51.00', '20261126', 'ARN-22222'],
        ['5550003', 'ZZM1', 'ZZ Midcap Fund - Regular Growth', 'ZZ RTA THREE', 'ZZRPC3333C', '0.000', '121', '20261126', 'ARN-22222']], 'WBR22_flx_2.dbf');
      const b = (await window._zzRun({'aum:freedomlifex:cams': second}))[0];
      const st = maState();
      return {a, b, flx1, flx2: st.holdings.filter(h=>h.platform === 'Freedomlifex' && h._u.rta === 'CAMS').map(h=>[h.identifier, h.current_value]),
        fino: st.holdings.filter(h=>h.platform === 'Finowise' && h._u.rta === 'CAMS').length,
        versions: maUploads().filter(u=>u.rta === 'CAMS').map(u=>u.platform + ' v' + u.version)};
    });
    if(!r.a.ok || r.a.rows !== 2 || r.flx1.length !== 2) throw new Error(JSON.stringify(r));
    if(!r.b.ok || r.flx2.length !== 1 || r.flx2[0][0] !== '5550001' || r.flx2[0][1] !== 10200 || !r.b.notes.some(n=>/zero balance closed/.test(n))) throw new Error(JSON.stringify(r));
    if(r.fino !== 3 || !r.versions.includes('Freedomlifex v2') || !r.versions.includes('Finowise v1')) throw new Error(JSON.stringify(r));
    return 'dbf read · midcap folio closed · Finowise still ' + r.fino + ' holdings · ' + r.versions.join(', ');
  });

  await t.step('full book: a folio not in the next file is closed only when asked', async () => {
    const r = await t.eval(async ()=>{
      const rows = [['FOLIO_NO', 'PRODCODE', 'SCHEME', 'INV_NAME', 'PAN_NO', 'CLOS_BAL', 'NAV', 'ASON_DATE', 'BROKCODE'],
        ['1234567/89', 'ZZB1', 'ZZ Bluechip Fund - Regular Growth', 'ZZ RTA ONE', 'ZZRPA1111A', '1000', '52', '27-11-2026', 'ARN-11111']];
      const count = () => maState().holdings.filter(h=>h.platform === 'Finowise' && h._u.rta === 'CAMS').length;
      RTA.fullBook = false;
      await window._zzRun({'aum:finowise:cams': window._zzX(rows, 'part.xlsx')});
      const partial = count();
      RTA.fullBook = true;
      rows[1][6] = '53';
      await window._zzRun({'aum:finowise:cams': window._zzX(rows, 'full.xlsx')});
      RTA.fullBook = false;
      return {partial, full: count()};
    });
    if(r.partial !== 3 || r.full !== 1) throw new Error(JSON.stringify(r));
    return 'partial file kept 3 · full book left 1';
  });

  await t.step('the uploads reach BOSS: Live AUM and Live SIP of the clients', async () => {
    const r = await t.eval(async ()=>({
      one: (DB.platformHoldings || []).filter(h=>h.clientId === 'CMS-ZZR1' && !h.deletedAt).map(h=>Number(h.current || h.currentValue || h.value || 0)),
      threeSips: (DB.platformSips || []).filter(s=>s.clientId === 'CMS-ZZR3' && !s.deletedAt).length}));
    if(!r.one.length || r.threeSips < 2) throw new Error(JSON.stringify(r));
    return r.one.length + ' holding record(s) for ZZ Rta One · ' + r.threeSips + ' SIP record(s) for ZZ Rta Three';
  });

  await t.step('the upload page links to the RTA tab, and the platform matrix does not show RTA uploads as its own', async () => {
    const r = await t.eval(async ()=>{
      window._impMapSection = 'upload'; navigate('settings', 'importmaps'); await new Promise(z=>setTimeout(z, 250));
      const link = [...document.querySelectorAll('a')].some(a=>/RTA files \(CAMS \/ KFintech\)/.test(a.textContent));
      MA.uploadType = 'platform';
      const p = maPlatforms().find(x=>x.product === 'MF' && x.name === 'Finowise');
      return {link, last: maLastUpload(p, 'aum')};
    });
    if(!r.link || (r.last && r.last.rta)) throw new Error(JSON.stringify(r));
    return 'linked; matrix unaffected';
  });
});
