/* CREATE DBT: SOURCE OF BUSINESS = RMS OPENS THE CLIENT'S RMS RECORDS.

   Business that came out of a review names the review. Picking RMS as
   the source shows "RMS Record", listing only that client's reviews,
   newest first; it has to be answered when the client has any; the
   entry keeps it; and the incentive sheet reads who was in the room
   from that review. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.step('a client with two reviews, and another client with one', async () => {
    await t.eval(async () => {
      DB.clients = DB.clients.filter(c => !/^ZZRMS-/.test(c.id)).concat([
        {id: 'ZZRMS-C1', cmsName: 'ZZ Rms Client', rmName: currentUser, createdAt: new Date().toISOString()},
        {id: 'ZZRMS-C2', cmsName: 'ZZ Other Client', rmName: currentUser, createdAt: new Date().toISOString()}]);
      DB.reviews = DB.reviews.filter(r => !/^ZZRMS-/.test(r.id)).concat([
        {id: 'ZZRMS-R1', clientId: 'ZZRMS-C1', meetingDate: '2026-10-05', reviewType: 'Portfolio Review', meetingMode: 'Individual Meeting', status: 'Completed'},
        {id: 'ZZRMS-R2', clientId: 'ZZRMS-C1', meetingDate: '2026-11-20', reviewType: 'Annual Review', meetingMode: 'Meeting along with Senior', status: 'Completed'},
        {id: 'ZZRMS-R3', clientId: 'ZZRMS-C2', meetingDate: '2026-11-01', reviewType: 'Annual Review', status: 'Completed'}]);
      await save('clients'); await save('reviews');
    });
    return 'ZZ Rms Client (2 reviews), ZZ Other Client (1)';
  });

  const state = () => t.eval(() => {
    const wrap = document.getElementById('f_reviewId__0');
    const box = wrap && wrap.closest('[data-conditional-field]');
    const rows = (window._pickRows || {})['f_reviewId__0'];
    const sel = wrap && wrap.tagName === 'SELECT' ? [...wrap.options].map(o => o.value).filter(Boolean) : null;
    return {exists: !!wrap, shown: !!box && box.style.display !== 'none',
      opts: rows ? rows.map(r => r.value) : sel, label: box ? box.innerText.split('\n')[0] : ''};
  });

  await t.step('Create DBT: the RMS Record box is hidden until RMS is the source', async () => {
    await t.eval(() => { openDbtBatchForm('ZZRMS-C1'); });
    await t.wait(150);
    const before = await state();
    await t.eval(() => { const el = document.getElementById('f_sourceOfBusiness__0'); el.value = 'CMS'; applyConditionalFields(); });
    const cms = await state();
    await t.eval(() => { const el = document.getElementById('f_sourceOfBusiness__0'); el.value = 'RMS'; applyConditionalFields(); });
    const rms = await state();
    if(!before.exists || cms.shown || !rms.shown) throw new Error(JSON.stringify({before, cms, rms}));
    if((rms.opts || []).join(',') !== 'ZZRMS-R2,ZZRMS-R1') throw new Error('options: ' + JSON.stringify(rms.opts));
    return 'CMS → hidden; RMS → "' + rms.label + '" with this client’s two reviews, newest first';
  });

  await t.step('RMS with no record picked is refused', async () => {
    const r = await t.eval(async () => {
      const set = (k, v) => { const el = document.getElementById('f_' + k + '__0'); el.value = v; };
      set('productCategory', cfgLabels('business.productCategories')[0]);
      set('transactionType', cfgLabels('business.transactionTypes')[0]);
      set('amount', '50000');
      const saw = []; const old = window.alert; window.alert = m => saw.push(m);
      const before = DB.businessEntries.length;
      await saveDbtBatch();
      window.alert = old;
      return {saw, made: DB.businessEntries.length - before};
    });
    if(r.made || !/RMS record/.test(r.saw.join(' '))) throw new Error(JSON.stringify(r));
    return r.saw[0];
  });

  await t.step('picked and saved: the DBT entry names the review', async () => {
    const r = await t.eval(async () => {
      document.getElementById('f_reviewId__0').value = 'ZZRMS-R2';
      const old = window.alert; window.alert = () => {};
      await saveDbtBatch();
      window.alert = old; closeModal();
      const e = DB.businessEntries.filter(x => x.clientId === 'ZZRMS-C1').slice(-1)[0] || {};
      return {id: e.id, reviewId: e.reviewId, src: e.sourceOfBusiness};
    });
    if(r.reviewId !== 'ZZRMS-R2' || r.src !== 'RMS') throw new Error(JSON.stringify(r));
    return r.id + ' → RMS record ZZRMS-R2';
  });

  await t.step('choosing another client lists that client’s records instead', async () => {
    const r = await t.eval(async () => {
      openDbtBatchForm('ZZRMS-C1');
      await new Promise(r => setTimeout(r, 100));
      document.getElementById('f_sourceOfBusiness__0').value = 'RMS';
      document.getElementById('f_clientId__0').value = 'ZZRMS-C2';
      pickChanged('f_clientId__0');
      await new Promise(r => setTimeout(r, 100));
      const rows = (window._pickRows || {})['f_reviewId__0'];
      const el = document.getElementById('f_reviewId__0');
      const opts = rows ? rows.map(x => x.value) : [...el.options].map(o => o.value).filter(Boolean);
      closeModal();
      return opts;
    });
    if(r.join(',') !== 'ZZRMS-R3') throw new Error(JSON.stringify(r));
    return 'ZZ Other Client → ZZRMS-R3 only';
  });

  await t.step('the incentive sheet reads the meeting from the named review', async () => {
    const r = await t.eval(() => {
      const e = DB.businessEntries.filter(x => x.clientId === 'ZZRMS-C1' && x.reviewId).slice(-1)[0];
      return incMeetingFor(incFeed(), 'ZZRMS-C1', '2026-12-01', e.reviewId);
    });
    if(r.value !== 'Joint Meeting alongwith Senior' || r.ref !== 'ZZRMS-R2') throw new Error(JSON.stringify(r));
    return 'ZZRMS-R2 (with a senior) → Joint Meeting alongwith Senior';
  });

  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'no page errors'; });
});
