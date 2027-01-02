/* b2c_Changes (31-12-2026) §3: a client's Meeting Frequency (1–6 months) comes before the category; the next ARC
   meeting is set from the profile; a completed review meeting books the next one from the frequency. Synthetic (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let id;
  await t.step('the client profile has Meeting Frequency beside Send Form', async () => {
    const r = await t.eval(async ()=>{
      const c = {id: uid('CMS'), cmsName: 'ZZ Freq Client', rmName: currentUser, branch: (DB.config.branches || [])[0], clientCategory: (cfgList('arc.rules')[0] || {}).category || 'A', createdAt: new Date().toISOString()};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      navigate('cms', c.id); await new Promise(z=>setTimeout(z, 200));
      const btns = [...document.querySelectorAll('#content button')].map(b=>b.textContent.trim());
      const iSend = btns.findIndex(x=>/Send Form/.test(x)), iMf = btns.findIndex(x=>/Meeting Frequency/.test(x));
      return {id: c.id, iSend, iMf};
    });
    id = r.id;
    if(r.iMf < 0 || r.iMf !== r.iSend + 1) throw new Error(JSON.stringify(r));
    return 'button right after Send Form';
  });
  await t.step('set every 3 months and a next meeting date: saved, the ARC review booked, audited', async () => {
    const r = await t.eval(async id=>{
      mfOpen(id); await new Promise(z=>setTimeout(z, 100));
      document.getElementById('f_mfMonths').value = '3'; document.getElementById('f_mfNext').value = '2027-02-10';
      await mfSave(id); await new Promise(z=>setTimeout(z, 100));
      const c = recById(DB.clients, id), m = arcFindFutureReview(id);
      const label = [...document.querySelectorAll('#content button')].map(b=>b.textContent.trim()).find(x=>/Meeting Frequency/.test(x));
      return {months: c.meetingFrequencyMonths, next: c.nextReviewDate, booked: m && m.scheduledDate, label, audit: DB.auditLog.some(a=>a.recordId === id && a.action === 'Meeting Frequency Updated')};
    }, id);
    if(r.months !== 3 || r.next !== '2027-02-10' || r.booked !== '2027-02-10' || !/3 mo/.test(r.label || '') || !r.audit) throw new Error(JSON.stringify(r));
    return 'frequency 3 months; ARC review booked 10 Feb 2027; button reads "' + r.label + '"';
  });
  await t.step('changing the date moves the booked review (history kept), not a second one', async () => {
    const r = await t.eval(async id=>{ await mfSave(id, {months: '3', next: '2027-02-20'});
      const list = arcMeetings().filter(m=>m.clientId === id && !m.deletedAt); return {n: list.length, d: list[0].scheduledDate, hist: (list[0].rescheduleHistory || []).length}; }, id);
    if(r.n !== 1 || r.d !== '2027-02-20' || r.hist !== 1) throw new Error(JSON.stringify(r));
    return 'one review, moved; history kept';
  });
  await t.step('the frequency comes first: closed 15 Jan → next 15 Apr (3 months), whatever the category says; by category again when cleared', async () => {
    const r = await t.eval(async id=>{
      const c = recById(DB.clients, id);
      const own = nextReviewDateFrom(c.clientCategory, '2027-01-15', c), arc = arcNextDate('2027-01-15', c.clientCategory, c);
      const saved = c.meetingFrequencyMonths; delete c.meetingFrequencyMonths;
      const cat = nextReviewDateFrom(c.clientCategory, '2027-01-15', c);
      c.meetingFrequencyMonths = 5; const five = nextReviewDateFrom(c.clientCategory, '2027-01-15', c);
      c.meetingFrequencyMonths = saved;
      return {own, arc, cat, five};
    }, id);
    if(r.own !== '2027-04-15' || r.arc !== '2027-04-15' || r.five !== '2027-06-15') throw new Error(JSON.stringify(r));
    return '15 Jan → ' + r.own + ' at 3 months, ' + r.five + ' at 5 (category alone: ' + r.cat + ')';
  });
  await t.step('a review meeting completed in the ARC books the next one from the frequency', async () => {
    const r = await t.eval(async id=>{
      const m = arcFindFutureReview(id); m.status = 'Completed'; m.completedDate = m.scheduledDate; await save('meetings');
      const res = await runArcCycle(m, {force: true});
      const nxt = arcMeetings().filter(x=>x.clientId === id && !x.deletedAt && x.id !== m.id).map(x=>x.scheduledDate);
      return {res, nxt};
    }, id);
    if(r.nxt.indexOf('2027-05-20') < 0) throw new Error(JSON.stringify(r));
    return 'held 20 Feb 2027 → next booked 20 May 2027';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
