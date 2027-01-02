/* PORTFOLIO UPLOADS: NO DOUBLE COUNTING, THE LATEST REPLACES, AND THE DUPLICATE AUDIT (28-12-2026).

   - the same portfolio again is skipped ("This portfolio has already been uploaded…"), by its contents,
     under another file name too;
   - a changed portfolio replaces the older one: a holding written another way or no longer held is not
     added on top;
   - a hand entry / an import of ticked rows still changes only what it names;
   - the audit lists what the old rule added twice, the same portfolio uploaded twice, what is still counted
     twice (and removes one copy), and tells legitimate separate records apart.
   Synthetic ZZ data only. */
const {suite} = require('../lib/harness');

suite(async t => {
  let ids;
  const aum = (cid) => t.eval((cid)=>{ maInvalidate(); const s = maState();
    return s.holdings.filter(r=>r._c.clientId === cid && r.product !== MA_LOANS).reduce((n, r)=>n + (r.current_value || 0), 0); }, cid);
  const up = (body) => t.eval(async (b)=>{ const r = await maCreateUpload(b); return {skipped: !!r.skipped, duplicate: !!r.duplicate, message: r.message || '', version: r.version}; }, body);

  await t.step('two clients on file', async () => {
    ids = await t.eval(async ()=>{
      const mk = (name, pan) => { const c = {id: uid('CMS'), cmsName: name, pan, rmName: currentUser, createdAt: new Date().toISOString(), createdBy: currentUser};
        initState('CMS', c); DB.clients.push(c); return c.id; };
      const a = mk('ZZ Dup Alpha', 'ZZDUP1111A'), b = mk('ZZ Dup Beta', 'ZZDUP2222B');
      await save('clients');
      return {a, b};
    });
    return 'ZZ Dup Alpha, ZZ Dup Beta';
  });

  const base = () => ({uploadType: 'client', clientName: 'ZZ Dup Alpha', clientId: ids.a, platform: 'Finowise', product: 'MF', kind: 'aum'});
  const rowsV1 = [
    {security_name: 'ZZ Bluechip Fund Regular Growth', identifier: '1001', invested: 9000, current_value: 10000, quantity: 100},
    {security_name: 'ZZ Liquid Fund Regular Growth', identifier: '2002', invested: 4800, current_value: 5000, quantity: 5},
  ];

  t.section('Uploading');

  await t.step('first upload: AUM 15,000', async () => {
    const r = await up(Object.assign(base(), {file: 'alpha-nov.xlsx', sha256: 'zz-sha-1', rows: rowsV1}));
    const v = await aum(ids.a);
    if(r.skipped || v !== 15000) throw new Error(JSON.stringify(r) + ' AUM ' + v);
    return 'v' + r.version + ', AUM ' + v;
  });

  await t.step('exactly the same portfolio again — same file, then renamed — is skipped and nothing is added', async () => {
    const same = await up(Object.assign(base(), {file: 'alpha-nov.xlsx', sha256: 'zz-sha-1', rows: rowsV1}));
    const renamed = await up(Object.assign(base(), {file: 'alpha COPY (2).xlsx', sha256: 'zz-sha-other', rows: rowsV1.map(r=>Object.assign({}, r))}));
    const v = await aum(ids.a);
    const want = /This portfolio has already been uploaded\. No changes have been made\./;
    if(!same.skipped || !want.test(same.message)) throw new Error('same file: ' + JSON.stringify(same));
    if(!renamed.skipped || !want.test(renamed.message)) throw new Error('renamed: ' + JSON.stringify(renamed));
    if(v !== 15000) throw new Error('AUM became ' + v);
    return same.message + ' · renamed copy: skipped too · AUM still 15,000';
  });

  await t.step('a changed portfolio replaces the old one: folio written differently, one fund redeemed → AUM 12,000, not 27,000', async () => {
    const r = await up(Object.assign(base(), {file: 'alpha-dec.xlsx', sha256: 'zz-sha-2',
      rows: [{security_name: 'ZZ Bluechip Fund - Regular Plan - Growth Option', identifier: '0001001', invested: 9000, current_value: 12000, quantity: 100}]}));
    const v = await aum(ids.a);
    const old = await t.eval((cid)=>{ const s = maState(); const l = maCountRows(s.all, false);
      return l.holdings.filter(r=>r._c.clientId === cid).reduce((n, r)=>n + (r.current_value || 0), 0); }, ids.a);
    if(r.skipped || v !== 12000) throw new Error(JSON.stringify(r) + ' AUM ' + v);
    if(old !== 27000) throw new Error('the old rule would have given ' + old + ' (expected 27,000 to show the bug)');
    return 'v' + r.version + ': AUM 12,000 (the old rule added it up to 27,000)';
  });

  await t.step('a hand entry still changes only the holding it names', async () => {
    await t.eval(async (cid)=>{ await maSaveManual(cid, 'NJ', 'MF', 'aum', [{security_name: 'ZZ NJ Hand Fund', current_value: 3000}], 'typed in'); }, ids.a);
    const v = await aum(ids.a);
    if(v !== 15000) throw new Error('AUM ' + v);
    return 'NJ 3,000 by hand beside Finowise 12,000 → 15,000';
  });

  await t.step('SIPs: a changed SIP list replaces the old one (2 SIPs → 1 changed SIP = its amount, not the sum)', async () => {
    const sipBase = Object.assign(base(), {kind: 'sip'});
    const s1 = [{security_name: 'ZZ Bluechip Fund Regular Growth', identifier: '1001', sip_amount: 5000, monthly_amount: 5000, start_date: '2025-01-05', live: true},
      {security_name: 'ZZ Liquid Fund Regular Growth', identifier: '2002', sip_amount: 2000, monthly_amount: 2000, start_date: '2025-02-05', live: true}];
    await up(Object.assign({}, sipBase, {file: 'alpha-sip-nov.xlsx', sha256: 'zz-sip-1', rows: s1}));
    const again = await up(Object.assign({}, sipBase, {file: 'alpha-sip-nov-2.xlsx', sha256: 'zz-sip-1b', rows: s1}));
    await up(Object.assign({}, sipBase, {file: 'alpha-sip-dec.xlsx', sha256: 'zz-sip-2',
      rows: [{security_name: 'ZZ Bluechip Fund - Regular Plan - Growth', identifier: '01001', sip_amount: 6000, monthly_amount: 6000, start_date: '2025-01-05', live: true}]}));
    const m = await t.eval((cid)=>{ maInvalidate(); return maState().sips.filter(r=>r._c.clientId === cid && r.live).reduce((n, r)=>n + (r.monthly_amount || 0), 0); }, ids.a);
    if(!again.skipped || m !== 6000) throw new Error('again ' + JSON.stringify(again) + ', monthly SIP ' + m);
    return 'same SIP list again: skipped · changed list: ₹6,000 a month (the old rule: ₹13,000)';
  });

  t.section('The audit');

  await t.step('history: the same portfolio uploaded twice, a stock line repeated, and a separate record on purpose', async () => {
    await t.eval(async (ids)=>{
      const seq0 = (DB.assetUploads || []).reduce((n, u)=>Math.max(n, u.seq || 0), 0);
      const mkUp = async (i, extra, rows) => {
        const u = Object.assign({id: uid('MAU'), seq: seq0 + i, uploadType: 'client', clientName: 'ZZ Dup Beta', clientId: ids.b, platform: 'Motilal Oswal', product: 'Stocks',
          kind: 'aum', version: i, snapshotDate: '2026-11-30', batchId: 'ZZB' + i, file: 'beta-' + i + '.xlsx', format: 'xlsx', size: 1, sha256: 'zz-beta-' + i,
          status: 'Processed', notes: '', rowsCount: rows.length, clientsCount: 1, matchedClients: 1, unmatched: [], unchangedClients: 0, hasFile: false,
          at: new Date().toISOString(), by: currentUser}, extra);
        const clean = rows.map(r=>Object.assign({client_name: 'ZZ Dup Beta', pan: 'ZZDUP2222B', cid: ids.b, platform: 'Motilal Oswal', platform_key: 'motilal oswal', product: 'Stocks', asset_class: 'Equity'}, r));
        DB['assetRows.' + u.id] = clean; await sset('assetRows.' + u.id, clean);
        DB.assetUploads = DB.assetUploads.concat([u]); await save('assetUploads');
      };
      const stock = {security_name: 'ZZ Infra Ltd', isin: 'INE000ZZ0001', quantity: 10, current_value: 7000};
      /* uploaded before the duplicate check: the very same file twice, under two names */
      await mkUp(1, {}, [stock, {security_name: 'ZZ Bank Ltd', isin: 'INE000ZZ0002', quantity: 5, current_value: 4000}]);
      await mkUp(2, {file: 'beta-1 (copy).xlsx', sha256: 'zz-beta-1b'}, [stock, {security_name: 'ZZ Bank Ltd', isin: 'INE000ZZ0002', quantity: 5, current_value: 4000}]);
      /* on another platform: one line repeated in the file (no folio), and a separate copy imported on purpose */
      const pms = {security_name: 'ZZ PMS Strategy', quantity: 1, current_value: 50000};
      await mkUp(3, {platform: 'Philip Capital', product: 'Bonds', file: 'beta-bonds.xlsx'}, [
        Object.assign({}, pms, {platform: 'Philip Capital', platform_key: 'philip capital', product: 'Bonds'}),
        Object.assign({}, pms, {platform: 'Philip Capital', platform_key: 'philip capital', product: 'Bonds'}),
        {security_name: 'ZZ Tax Free Bond', quantity: 2, current_value: 20000, dup_ok: true, platform: 'Philip Capital', platform_key: 'philip capital', product: 'Bonds'},
        {security_name: 'ZZ Tax Free Bond', quantity: 2, current_value: 20000, dup_ok: true, platform: 'Philip Capital', platform_key: 'philip capital', product: 'Bonds'}]);
      maInvalidate();
    }, ids);
    const v = await aum(ids.b);
    /* stocks: 11,000 once (the copy replaces the first) · bonds: 50,000 ×2 (repeated line, still counted twice) + 20,000 ×2 (on purpose) */
    if(v !== 11000 + 100000 + 40000) throw new Error('Beta AUM ' + v);
    return 'Beta AUM ' + v + ' — 50,000 counted twice';
  });

  let scan;
  await t.step('the audit page: client, ID, folio, AUM and the suspected duplicate amount, by kind of finding', async () => {
    scan = await t.eval(async (ids)=>{
      window._impMapSection = 'dupaudit'; PDA.last = null; navigate('settings', 'importmaps'); await new Promise(z=>setTimeout(z, 400));
      const R = PDA.last;
      const of = (cid, type) => R.findings.filter(f=>f.client.clientId === cid && f.type === type).map(f=>({dup: f.dup, aum: f.aum, folio: f.folio, scheme: f.scheme, keep: f.keep, removable: f.removable}));
      return {tab: [...document.querySelectorAll('.tabs .tab.active')].some(x=>/Duplicate audit/.test(x.textContent)),
        table: (document.getElementById('pdaTable') || {}).innerText || '',
        aOlder: of(ids.a, 'older'), bTwice: of(ids.b, 'twice'), bCounted: of(ids.b, 'counted'), bLegit: of(ids.b, 'legit'), aCounted: of(ids.a, 'counted'), affected: R.affected};
    }, ids);
    const s = scan;
    if(!s.tab || !/ZZ Dup Alpha/.test(s.table) || !/ZZ Dup Beta/.test(s.table)) throw new Error('page: ' + JSON.stringify(s).slice(0, 1500));
    const olderDup = s.aOlder.reduce((n, f)=>n + f.aum, 0);
    if(olderDup !== 15000) throw new Error('Alpha older uploads added: ' + JSON.stringify(s.aOlder));
    /* identical rows share every holding key, so even the old rule counted them once: listed, amount 0 */
    if(s.bTwice.length !== 1 || s.bTwice[0].dup !== 0 || s.bTwice[0].aum !== 11000 || !s.bTwice[0].removable) throw new Error('Beta uploaded twice: ' + JSON.stringify(s.bTwice));
    const extra = s.bCounted.filter(f=>!f.keep);
    if(s.bCounted.length !== 2 || extra.length !== 1 || extra[0].dup !== 50000) throw new Error('Beta counted twice: ' + JSON.stringify(s.bCounted));
    if(s.bLegit.length !== 2 || s.bLegit.some(f=>f.dup)) throw new Error('Beta legitimate: ' + JSON.stringify(s.bLegit));
    if(s.aCounted.length) throw new Error('Alpha is not counted twice now: ' + JSON.stringify(s.aCounted));
    return 'Alpha: 15,000 added before by older uploads (fixed) · Beta: same portfolio twice (11,000, counted once), 50,000 counted twice now, 2 legitimate separate records';
  });

  await t.step('"Remove this record" takes one copy out; the other stays, the audit trail has it', async () => {
    const r = await t.eval(async (cid)=>{
      const i = PDA.last.findings.findIndex(f=>f.client.clientId === cid && f.type === 'counted' && !f.keep);
      await pdaRemoveRecord(i);
      maInvalidate();
      const s = maState();
      const pms = s.holdings.filter(h=>h._c.clientId === cid && h.security_name === 'ZZ PMS Strategy');
      const R = pdaScan();
      return {pms: pms.length, value: pms.reduce((n, h)=>n + h.current_value, 0), still: R.findings.filter(f=>f.client.clientId === cid && f.type === 'counted').length,
        audit: DB.auditLog.some(a=>a.recordId === cid && a.action === 'Portfolio duplicate removed'),
        legit: s.holdings.filter(h=>h._c.clientId === cid && h.security_name === 'ZZ Tax Free Bond').length};
    }, ids.b);
    const v = await aum(ids.b);
    if(r.pms !== 1 || r.value !== 50000 || r.still || !r.audit || r.legit !== 2) throw new Error(JSON.stringify(r));
    if(v !== 11000 + 50000 + 40000) throw new Error('Beta AUM ' + v);
    return 'one copy kept (50,000); Beta AUM ' + v + '; legitimate records untouched; on the audit trail';
  });

  await t.step('"Remove old copy" removes the redundant upload; the figures do not move', async () => {
    const r = await t.eval(async (cid)=>{
      const R = pdaScan();
      const i = R.findings.findIndex(f=>f.client.clientId === cid && f.type === 'twice');
      const before = DB.assetUploads.length;
      await pdaRemoveUpload(i);
      return {before, after: DB.assetUploads.length, left: pdaScan().findings.filter(f=>f.client.clientId === cid && f.type === 'twice').length};
    }, ids.b);
    const v = await aum(ids.b);
    if(r.after !== r.before - 1 || r.left || v !== 101000) throw new Error(JSON.stringify(r) + ' AUM ' + v);
    return 'one upload removed; Beta AUM still ' + v;
  });

  await t.step('"Apply corrected AUM & SIP" brings the client pages (platformHoldings) to the latest portfolio', async () => {
    const r = await t.eval(async (cid)=>{
      await pdaResync();
      const lines = (DB.platformHoldings || []).filter(h=>h.clientId === cid && !h.deletedAt);
      return lines.reduce((n, h)=>n + (Number(h.current) || 0), 0);
    }, ids.a);
    if(r !== 15000) throw new Error('Alpha platform lines total ' + r);
    return 'Alpha: 15,000 on the client page (12,000 Finowise + 3,000 NJ)';
  });

  await t.step('nothing went wrong on the page', async () => {
    if(t.errors.length) throw new Error(t.errors.join(' | '));
    return 'no page errors';
  });
});
