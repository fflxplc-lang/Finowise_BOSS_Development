/* 31-12-2026 — Leave on 1 January after the re-onboarding sign-out, and profiles left as they were. Synthetic ZZ data.
   Asked: "after everyone login after set log out the leave balance dynamically change according to the rule because
   tomorrow calendar change and leave balance fresh assign" and "ensure the data is not change their profile which are
   already present". */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const wait = ms => new Promise(z=>setTimeout(z, ms));
  const at = (y, mo, d, h, mi) => t.eval(([y, mo, d, h, mi])=>new Date(y, mo - 1, d, h, mi, 0).getTime(), [y, mo, d, h, mi]);
  let I;
  await t.step('four people on 31-12-2026: long-serving, probation ending 1 Jan, probation ending in March, no joining date yet', async () => {
    await t.page.clock.setFixedTime(await at(2026, 12, 31, 23, 58));
    I = await t.eval(async ()=>{
      if(hrToday() !== '2026-12-31') throw new Error('clock: ' + hrToday());
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE);
      const mk = (name, x) => Object.assign({id: uid('USR'), name, email: name.split(' ')[0].toLowerCase() + '.zzny@finowise.test', role, status: 'Active',
        adminFlags: {}, createdAt: new Date().toISOString(), documents: [], notes: [], branch: 'Varanasi', scope: 'own'}, x);
      const asha = mk('Asha ZZ', {dateOfJoining: '2019-06-10', probationMonths: 6});
      const bala = mk('Bala ZZ', {dateOfJoining: '2026-07-01', probationMonths: 6});
      const chen = mk('Chetan ZZ', {dateOfJoining: '2026-09-15', probationMonths: 6});
      const ravi = mk('Ravi ZZ', {phone: '9876511122', city: 'Varanasi', panNumber: 'ABCPZ1234Z', bankName: 'ZZ Bank', bankIfsc: 'ZZBK0001234',
        dob: '1992-03-04', gender: 'Male', onboardingDoneAt: '2026-11-01T10:00:00.000Z'});
      DB.team.push(asha, bala, chen, ravi); await save('team');
      const lv = (u, from, to) => ({id: uid('LV'), userId: u.id, type: 'Casual Leave', category: 'Paid', from, to, status: 'Approved', createdAt: new Date().toISOString()});
      DB.hrLeave = (DB.hrLeave || []).concat([lv(asha, '2026-12-01', '2026-12-03'), lv(ravi, '2026-11-10', '2026-11-11')]);
      await save('hrLeave');
      const b = u => { const x = hrLeaveBalances(u.id); return {year: x.year, ent: x.entitled, left: x.paidLeft, why: x.entitledWhy}; };
      return {ids: {asha: asha.id, bala: bala.id, chen: chen.id, ravi: ravi.id}, dec: {asha: b(asha), bala: b(bala), chen: b(chen), ravi: b(ravi)},
        raviBefore: JSON.parse(JSON.stringify(ravi))};
    });
    const d = I.dec;
    if(d.asha.year !== '2026' || d.asha.ent !== 12 || d.asha.left !== 9) throw new Error('Asha in 2026: ' + JSON.stringify(d.asha));
    if(d.bala.ent !== 0 || d.chen.ent !== 0) throw new Error('probation in 2026: ' + JSON.stringify([d.bala, d.chen]));
    return '31 Dec: Asha 9 of 12 left · Bala 0 (probation) · Chetan 0 (probation) · Ravi ' + d.ravi.left + ' of ' + d.ravi.ent;
  });
  const alerts = []; t.page.on('dialog', d=>alerts.push(d.message()));
  await t.step('the sign-out puts Ravi back on onboarding; his form shows his details filled and locked, and only the gaps open', async () => {
    const r = await t.eval(async (I)=>{
      const ravi = DB.team.find(x=>x.id === I.ids.ravi);
      Object.assign(ravi, {onboardingPending: true, reonboardRound: 'RON-ZZNY', reonboardAskedAt: new Date().toISOString(), onboardingPrevDoneAt: ravi.onboardingDoneAt});
      delete ravi.onboardingDoneAt; await save('team');
      const was = currentUser; currentUser = ravi.id; window._zzAlerts = []; const oldAlert = window.alert; window.alert = m => window._zzAlerts.push(String(m));
      try {
        hrOpenOnboarding(1);
        const el = k => document.getElementById('f_' + k);
        const out = {phone: el('phone').value, phoneLocked: el('phone').readOnly, panLocked: el('panNumber').readOnly,
          genderLocked: el('gender') ? el('gender').disabled || el('gender').readOnly : true,
          emptyOpen: ['personalEmail', 'addressLine1', 'pincode'].filter(k=>el(k) && !el(k).readOnly && !el(k).disabled).length,
          note: (document.querySelector('.hr-onb-held-note') || {}).innerText || ''};
        /* someone edits a locked box in the page by hand: it is still not saved */
        el('phone').value = '9000000000'; el('panNumber').value = '';
        /* fill whatever is still missing, the way the person would */
        profileMyGroups(ravi).forEach(([, fs])=>fs.forEach(f=>{ const e = el(f.k); if(!e || e.readOnly || e.disabled || !f.req) return;
          if(e.value) return;
          if(e.tagName === 'SELECT'){ const o = Array.from(e.options).find(o=>o.value); if(o) e.value = o.value; }
          else if(e.type === 'date') e.value = '2000-01-01';
          else if(e.type === 'number') e.value = '1';
          else if(e.type === 'email' || /email/i.test(f.k)) e.value = 'ravi.personal.zzny@example.com';
          else if(e.type !== 'checkbox' && e.type !== 'file') e.value = /pincode/i.test(f.k) ? '221001' : /ifsc/i.test(f.k) ? 'ZZBK0001234' : /phone|mobile/i.test(f.k) ? '9876500099' : /account(Number)?$/i.test(f.k) ? '123456789012' : 'ZZ ' + f.k; }));
        await hrOnbSaveProfile();
        await new Promise(z=>setTimeout(z, 200));
        const dojOpen = !!document.getElementById('f_onbDoj');
        if(!dojOpen) throw new Error('details step did not save; empty: ' + profileMyGroups(ravi).reduce((a, p)=>a.concat(p[1]), []).filter(f=>{ const e = el(f.k); return e && !e.value && e.type !== 'file'; }).map(f=>f.k + (f.req ? '*' : '') + ':' + (el(f.k).type || el(f.k).tagName)).join(', ') + ' | alert: ' + window._zzAlerts.join(' / '));
        document.getElementById('f_onbDoj').value = '2026-10-01'; document.getElementById('f_onbProb').value = '6';
        await hrOnbFinish();
        return Object.assign(out, {dojOpen});
      } finally { currentUser = was; window.alert = oldAlert; closeModal(); }
    }, I).catch(e=>{ throw new Error(e.message + ' | alerts: ' + alerts.join(' / ')); });
    if(r.phone !== '9876511122' || !r.phoneLocked || !r.panLocked || !r.genderLocked) throw new Error('held details not locked: ' + JSON.stringify(r));
    if(!r.emptyOpen) throw new Error('the empty details are not open to fill');
    if(!/will not be changed/.test(r.note)) throw new Error('note: ' + r.note);
    const after = await t.eval(async (id)=>JSON.parse((await (await fetch('/api/storage/team', {headers: apiHeaders()})).json()).value || '[]').find(x=>x.id === id), I.ids.ravi);
    const changed = Object.keys(I.raviBefore).filter(k=>!/^(onboarding|reonboard|onboardingPrev|updatedAt|_|dojEntered|probationEntered)/.test(k)
      && JSON.stringify(I.raviBefore[k]) !== JSON.stringify(after[k]));
    if(changed.length) throw new Error('profile details changed: ' + changed.map(k=>k + ' ' + JSON.stringify(I.raviBefore[k]) + '→' + JSON.stringify(after[k])).join('; '));
    if(!after.onboardingDoneAt || after.dateOfJoining !== '2026-10-01' || Number(after.probationMonths) !== 6) throw new Error('onboarding not finished: ' + JSON.stringify(after).slice(0, 300));
    if(!Object.keys(after).some(k=>!(k in I.raviBefore) && !/^(onboarding|reonboard|dojEntered|probationEntered|dateOfJoining|probationMonths|updatedAt|_)/.test(k))) throw new Error('the empty required details were not filled');
    return 'phone, PAN, bank, DOB, gender, city unchanged (even after editing a locked box by hand) · gaps filled · joined 01-10-2026, 6 months';
  });
  await t.step('midnight: an open page turns to 2027 by itself and every balance follows the rule', async () => {
    await t.eval(()=>{ navigate('dashboard'); });
    const chipBefore = await t.eval(()=>(document.querySelector('.hr-leave-chip, [class*="leave-chip"]') || document.querySelector('#topbar, header') || document.body).innerText);
    await wait(31000); /* the watch has noted today's date */
    await t.eval(()=>{ closeModal(); document.getElementById('content').insertAdjacentHTML('beforeend', '<i id="zzProbe"></i>'); });
    await t.page.clock.setFixedTime(await at(2027, 1, 1, 0, 0) + 30000);
    let today = '';
    for(let i = 0; i < 40 && today !== '2027-01-01'; i++){ await wait(1000); today = await t.eval(()=>hrToday()); }
    await wait(32000); /* the once-a-minute watch (30 s) redraws the page */
    const r = await t.eval((I)=>{
      const b = id => { const x = hrLeaveBalances(id); return {year: x.year, ent: x.entitled, left: x.paidLeft, used: x.paidUsed, why: x.entitledWhy}; };
      return {asha: b(I.ids.asha), bala: b(I.ids.bala), chen: b(I.ids.chen), ravi: b(I.ids.ravi), redrawn: !document.getElementById('zzProbe')};
    }, I);
    if(!r.redrawn) throw new Error('the open page was not redrawn after midnight');
    if(r.asha.year !== '2027' || r.asha.ent !== 12 || r.asha.left !== 12 || r.asha.used !== 0) throw new Error('Asha in 2027: ' + JSON.stringify(r.asha));
    if(r.bala.ent !== 12) throw new Error('Bala (probation ended 1 Jan): ' + JSON.stringify(r.bala));
    if(r.chen.ent !== 0 || !/probation until/i.test(r.chen.why)) throw new Error('Chetan still on probation: ' + JSON.stringify(r.chen));
    if(r.ravi.ent !== 0 || !/01\/04\/2027|1 Apr|2027/.test(r.ravi.why)) throw new Error('Ravi, joined 01-10-2026 with 6 months: ' + JSON.stringify(r.ravi));
    return 'page redrew itself after midnight · 1 Jan 2027: Asha 12 of 12 (December’s 3 days stay in 2026) · Bala 12 (probation over 01-01-2027) · Chetan 0 until 15-03-2027 · Ravi 0 until 01-04-2027';
  });
  await t.step('when probation ends during 2027 the leave turns on pro-rata by itself', async () => {
    await t.page.clock.setFixedTime(await at(2027, 3, 20, 10, 0));
    const r = await t.eval((I)=>({chen: hrLeaveBalances(I.ids.chen).entitled, ravi: hrLeaveBalances(I.ids.ravi).entitled}), I);
    if(r.chen !== 9) throw new Error('Chetan after 15-03-2027: ' + r.chen);
    if(r.ravi !== 0) throw new Error('Ravi before 01-04-2027: ' + r.ravi);
    await t.page.clock.setFixedTime(await at(2027, 4, 2, 10, 0));
    const r2 = await t.eval((I)=>hrLeaveBalances(I.ids.ravi).entitled, I);
    if(r2 !== 9) throw new Error('Ravi after 01-04-2027: ' + r2);
    return 'Chetan 9 days from 15-03-2027 (Apr–Dec) · Ravi 9 days from 01-04-2027 (Apr–Dec)';
  });
});
