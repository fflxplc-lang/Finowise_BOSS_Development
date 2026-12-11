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

  /* The layouts of real registrar files (CAMS R4 / R9 / R49 .xls, KFintech MFSD201 / 203 / 211 / 243 .csv),
     column for column, with synthetic rows. */
  await t.step('real layouts: CAMS R4 (foliochk, product, rep_date, inv_dob) and KFintech MFSD203 (Balance, AUM, To Date, Agent Code)', async () => {
    const r = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const c = {id: 'CMS-ZZR9', cmsName: 'ZZ Rta Nine', pan: 'ZZRPN9999N', rmName: currentUser, createdAt: now}; initState('CMS', c); DB.clients.push(c); await save('clients');
      const r4 = [['foliochk', 'inv_name', 'address1', 'product', 'sch_name', 'rep_date', 'clos_bal', 'rupee_bal', 'subbrok', 'email', 'broker_code', 'pan_no', 'inv_dob', 'mobile_no', 'amc_code'],
        ['91919191/11', 'ZZ RTA NINE  ', 'ZZ Street', 'ZP123', 'ZZ Prudent Value Fund - Growth', '2026-12-08', '123.456', '24691.2', '', 'zz9@example.com', 'ARN-22222', 'ZZRPN9999N', '1980-05-17', '+919800000099', 'P'],
        ['91919191/11', 'ZZ RTA NINE  ', 'ZZ Street', 'ZP124', 'ZZ Prudent Liquid Fund - Growth', '2026-12-08', '0', '0', '', 'zz9@example.com', 'ARN-22222', 'ZZRPN9999N', '1980-05-17', '+919800000099', 'P']];
      const k203 = [['Product Code', 'Fund', 'Folio Number', 'Scheme Code', 'Fund Description', 'Balance', 'Pledged', 'Transaction Date', 'Transaction Type', 'Hold Mode',
          'Agent Code', 'Broker Code', 'Investor Name', 'Email', 'AUM', 'NAV', 'Report Date', 'Dividend Option', 'PAN', 'Plan', 'SchemeISIN', 'To Date', 'Mobile No'],
        ['117ZZGP', '117', '19191919191', 'ZZ', 'ZZ Mirae Large Cap Fund - Growth', '200.000', '0.000', '07/12/2026', '', '1', 'ARN-22222', '', 'ZZ RTA NINE', '', '20000.00', '100.000', '09/12/2026', 'G', 'ZZRPN9999N', 'GP', 'INF000ZZ9001', '08/12/2026', '9800000099']];
      const a = await window._zzRun({'aum:freedomlifex:cams': window._zzX(r4, 'X_233706557R4.xls.xlsx'), 'aum:freedomlifex:kfin': window._zzT(k203, 'MFSD203_WBCUM.csv', ',')});
      const h = maState().holdings.filter(x=>x._c.clientId === 'CMS-ZZR9');
      const cl = DB.clients.find(x=>x.id === 'CMS-ZZR9');
      return {a, h: h.map(x=>[x._u.rta, x.identifier, x.security_name, x.quantity, x.current_value, x.current_price, x.as_of, x.isin, x.src && x.src.arn]), dob: cl.dob, mobile: cl.mobile};
    });
    const cams = r.h.find(x=>x[0] === 'CAMS'), kf = r.h.find(x=>x[0] === 'KFintech');
    if(r.a.some(x=>!x.ok) || r.a[0].zero !== 1 || !cams || cams[1] !== '91919191/11' || cams[4] !== 24691.2 || cams[5] !== 200 || cams[6] !== '2026-12-08') throw new Error(JSON.stringify(r));
    if(!kf || kf[2] !== 'ZZ Mirae Large Cap Fund - Growth' || kf[4] !== 20000 || kf[6] !== '2026-12-08' || kf[7] !== 'INF000ZZ9001' || kf[8] !== 'ARN-22222') throw new Error(JSON.stringify(r));
    if(r.dob !== '1980-05-17' || r.mobile !== '9800000099') throw new Error(JSON.stringify(r));
    return 'R4: folio ' + cams[1] + ', NAV worked out ' + cams[5] + ' · MFSD203: valued To Date ' + kf[6] + ', ARN from Agent Code · DOB and mobile filled';
  });

  await t.step('real layouts: CAMS R49 (aut_trntyp, periodicity codes) and KFintech MFSD243 (Scheme code vs Scheme Name, Trtype, TerminateDate)', async () => {
    const r = await t.eval(async ()=>{
      const r49 = [['product', 'scheme', 'folio_no', 'inv_name', 'aut_trntyp', 'auto_trno', 'auto_amount', 'from_date', 'to_date', 'cease_date', 'periodicity', 'period_day',
          'inv_iin', 'payment_mode', 'target_scheme', 'reg_date', 'subbroker', 'remarks', 'pan', 'euin', 'sub_arn_code', 'scheme_code', 'amc_code', 'subtrxndesc'],
        ['ZP123', 'ZZ Prudent Value Fund - Growth', '91919191/11', 'ZZ RTA NINE', 'P', '5550001', '1000', '2025-01-07', '2040-12-07', '', 'OW', '07', '0', 'TC', '', '2025-01-01', '', '', 'ZZRPN9999N', 'E000001', 'ARN-99999', '123', 'P', 'Systematic P/W/S'],
        ['ZP123', 'ZZ Prudent Value Fund - Growth', '91919191/11', 'ZZ RTA NINE', 'P', '5550002', '1000', '2025-01-07', '2040-12-07', '2026-06-01', 'OM', '07', '0', 'TC', '', '2025-01-01', '', 'Goal Achieved', 'ZZRPN9999N', 'E000001', 'ARN-99999', '123', 'P', 'Systematic P/W/S'],
        ['ZP123', 'ZZ Prudent Value Fund - Growth', '91919191/11', 'ZZ RTA NINE', 'SO', '5550003', '5000', '2025-01-07', '2040-12-07', '', 'OM', '07', '0', 'TC', 'ZZ Prudent Liquid Fund', '2025-01-01', '', '', 'ZZRPN9999N', 'E000001', 'ARN-99999', '123', 'P', 'Systematic P/W/S']];
      const k243 = [['Zone', 'Branch', 'Location', 'Ihno', 'Folio', 'Investor Name', 'RegistrationDate', 'Start Date', 'End Date', 'No Of Installments', 'Amount', 'Scheme', 'Plan',
          'AgentCode', 'AgentName', 'Subbroker', 'Scheme Name', 'PAN', 'SipType', 'SIP Mode', 'Fund Code', 'Product Code', 'Frequency', 'Trtype', 'To Scheme', 'To Plan', 'TerminateDate', 'Status'],
        ['ZZ', 'ZZ01', 'ZZ', '700000001', '19191919191', 'ZZ RTA NINE', '20/10/2025', '25/11/2025', '25/12/2035', '120', '3000', 'ZZ', 'GP', 'ARN-22222', '', '', 'ZZ Mirae Large Cap Fund - Growth', 'ZZRPN9999N', 'New Purchase with SIP', 'Normal SIP', '117', '117ZZGP', 'Monthly', 'SIP', '', '', '', 'Live SIP'],
        ['ZZ', 'ZZ01', 'ZZ', '700000002', '19191919191', 'ZZ RTA NINE', '20/10/2025', '25/11/2025', '25/12/2035', '120', '9000', 'ZZ', 'GP', 'ARN-22222', '', '', 'ZZ Mirae Large Cap Fund - Growth', 'ZZRPN9999N', '', '', '117', '117ZZGP', 'Monthly', 'STP', 'YY', 'GP', '', 'Live STP'],
        ['ZZ', 'ZZ01', 'ZZ', '700000003', '19191919191', 'ZZ RTA NINE', '20/10/2024', '25/11/2024', '25/12/2034', '120', '2000', 'ZZ', 'GP', 'ARN-22222', '', '', 'ZZ Mirae Large Cap Fund - Growth', 'ZZRPN9999N', '', '', '117', '117ZZGP', 'Monthly', 'SIP', '', '', '13/05/2026', 'Terminated']];
      const a = await window._zzRun({'sip:freedomlifex:cams': window._zzX(r49, 'X_233706451R49.xlsx'), 'sip:freedomlifex:kfin': window._zzT(k243, 'MFSD243_WSREG.csv', ',')});
      const s = maState().sips.filter(x=>x._c.clientId === 'CMS-ZZR9');
      return {a, s: s.map(x=>[x._u.rta, x.security_name, x.sip_amount, x.frequency, x.live, x.monthly_amount])};
    });
    const cams = r.s.filter(x=>x[0] === 'CAMS'), kf = r.s.filter(x=>x[0] === 'KFintech');
    const weekly = cams.find(x=>x[3] === 'Weekly');
    if(r.a.some(x=>!x.ok) || cams.length !== 2 || !weekly || weekly[4] !== true || Math.round(weekly[5]) !== 4333 || cams.find(x=>x[3] === 'Monthly')[4] !== false) throw new Error(JSON.stringify(r));
    if(kf.length !== 2 || kf.some(x=>x[1] !== 'ZZ Mirae Large Cap Fund - Growth') || kf.find(x=>x[2] === 2000)[4] !== false || kf.find(x=>x[2] === 3000)[4] !== true) throw new Error(JSON.stringify(r));
    if(!r.a.every(x=>x.notes.some(n=>/STP \/ SWP registration/.test(n)))) throw new Error(JSON.stringify(r.a));
    return 'R49: OW = weekly (₹1,000 → ₹' + Math.round(weekly[5]) + ' a month), ceased one not live, SO left out · MFSD243: scheme name not the code, STP left out, terminated not live';
  });

  await t.step('real layouts: KFintech MFSD211 (investor master) fills client details only; MFSD201 (transactions) is refused', async () => {
    const r = await t.eval(async ()=>{
      const m211 = [['Product Code', 'Fund', 'Folio', 'Fund Description', 'Investor Name', 'Joint Name 1', 'City', 'Date of Birth', 'Email', 'Broker Code', 'Report Date', 'PAN Number', 'Mobile Number', 'Nominee DOB'],
        ['117ZZGP', '117', '19191919191', 'ZZ Mirae Large Cap Fund - Growth', 'ZZ RTA TWO', '', 'ZZ', '23/04/1975', 'zz2@example.com', 'ARN-11111', '09/12/2026', 'ZZRPB2222B', '9800000022', '01/01/2001']];
      const m201 = [['Product Code', 'Fund', 'Folio Number', 'Scheme Code', 'Fund Description', 'Transaction Head', 'Transaction Number', 'Investor Name', 'Transaction Mode', 'Transaction Status',
          'Transaction Date', 'Process Date', 'Price', 'Units', 'Amount', 'Agent Code', 'Report Date', 'Transaction Type', 'PAN1', 'SIP Regn Date'],
        ['117ZZGP', '117', '19191919191', 'ZZ', 'ZZ Mirae Large Cap Fund - Growth', 'S', '1', 'ZZ RTA TWO', 'N', 'P', '01/12/2026', '01/12/2026', '100', '10', '1000', 'ARN-11111', '09/12/2026', 'SIN', 'ZZRPB2222B', '01/01/2026']];
      const before = maUploads().length;
      const a = await window._zzRun({'aum:finowise:kfin': window._zzT(m211, 'MFSD211_WBMST.csv', ','), 'sip:finowise:kfin': window._zzT(m201, 'MFSD201_WBTRN.csv', ',')});
      const c = DB.clients.find(x=>x.id === 'CMS-ZZR2');
      return {a, dob: c.dob, mobile: c.mobile, uploads: maUploads().length - before,
        hist: DB.importHistory.filter(h=>/Client details/.test(h.module || '')).length};
    });
    const d = r.a.find(x=>x.key === 'aum:finowise:kfin'), x = r.a.find(x=>x.key === 'sip:finowise:kfin');
    if(!d.ok || d.kind !== 'details' || r.dob !== '1975-04-23' || r.mobile !== '9800000022' || r.uploads !== 0 || !r.hist) throw new Error(JSON.stringify(r));
    if(!/transaction feed/.test(x.error)) throw new Error(JSON.stringify(r));
    return 'MFSD211 → date of birth and mobile filled, no holdings written · MFSD201 → refused as a transaction feed';
  });

  await t.step('the .xls reader: a shared string whose characters start in the next CONTINUE record carries a fresh flag byte', async () => {
    const r = await t.eval(()=>{
      /* header (cch 3, flag 1 = two-byte) in one chunk; the CONTINUE starts with flag 0 (one byte each) then "abc" */
      const c = biffCursor([new Uint8Array([3, 0, 1]), new Uint8Array([0, 97, 98, 99])]);
      const one = biffStr16(c);
      const c2 = biffCursor([new Uint8Array([3, 0, 0, 97]), new Uint8Array([1, 98, 0, 99, 0])]);
      return [one, biffStr16(c2)];
    });
    if(r[0] !== 'abc' || r[1] !== 'abc') throw new Error(JSON.stringify(r));
    return 'split before the first character and in the middle both read "abc"';
  });
});
