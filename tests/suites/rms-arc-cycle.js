/* RMS ⇄ ARC REVIEW CYCLE (26-12-2026). Asked: closing an RMS review moves its data to ARC and does NOT open
   another RMS review; ARC shows Previous Review Done and Next Review dates and the client's review history;
   "Save & Move to RMS" on the ARC saves the details and creates (or updates) the RMS review for the new date —
   never a duplicate; and the same again every cycle. Also: RMS counts clients, not reviews.
   29-12-2026: one client = one RMS entry — moving from ARC to RMS archives the entry's last review cycle into
   RMS History and restarts it at the first step. Synthetic data (ZZ names). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  let ids;
  await t.step('a client with an open review whose meeting was held', async () => {
    ids = await t.eval(async () => {
      const c = {id: uid('CMS'), cmsName: 'ZZ Arc Cycle', pan: 'ZZARC' + Math.floor(1000 + Math.random() * 8999) + 'C', rmName: currentUser,
        clientCategory: cfgLabels('arc.categories')[0] || 'Alpha', branch: (DB.config.branches || [])[0] || '', createdAt: new Date().toISOString(), createdBy: currentUser};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const r = {id: uid('RMS'), clientId: c.id, reviewType: 'Portfolio Review', meetingDate: '2026-12-10', createdAt: new Date().toISOString()};
      initState('RMS', r); r.state = 'nextMeetingDate'; r.nextMeetingConfirmedDate = '2027-03-10';
      DB.reviews.push(r); await save('reviews');
      const m = {id: uid('MTG'), subject: 'Review — ZZ Arc Cycle', clientId: c.id, meetingType: 'Review Meeting', scheduledDate: '2026-12-10', scheduledTime: '10:00',
        assignTo: currentUser, status: 'Scheduled', linkedModule: 'RMS', linkedRecordId: r.id, createdAt: new Date().toISOString(), createdBy: currentUser};
      DB.meetings.push(m); await save('meetings');
      return {c: c.id, r: r.id, m: m.id};
    });
    return ids.r;
  });

  const reviewsOf = () => t.eval(c => DB.reviews.filter(r => r.clientId === c && !r.deletedAt).map(r => ({id: r.id, date: r.meetingDate, closed: reviewIsClosed(r)})), ids.c);

  await t.step('closing the review moves it to ARC: no second RMS review, its meeting Completed, the next date waiting on ARC', async () => {
    const r = await t.eval(async ids => {
      const rec = DB.reviews.find(x => x.id === ids.r);
      await handleBlueprintSideEffect('RMS', rec, {id: 'nextMeetingConfirmed'});
      rec.state = 'closed'; rec.closedAt = new Date().toISOString(); await save('reviews');
      const c = DB.clients.find(x => x.id === ids.c);
      const entry = DB.meetings.find(m => m.isArc && m.clientId === ids.c && !m.deletedAt);
      return {meeting: DB.meetings.find(m => m.id === ids.m).status, last: c.lastReviewDate, next: c.nextReviewDate,
        entry: entry && {date: entry.scheduledDate, waiting: entry.arcAwaitingRms, from: entry.arcFromReviewId, id: entry.id}, dates: arcClientDates(ids.c), done: rec.reviewDoneDate};
    }, ids);
    const revs = await reviewsOf();
    if(revs.length !== 1) throw new Error('a second RMS review was opened: ' + JSON.stringify(revs));
    if(r.meeting !== 'Completed' || r.last !== '2026-12-10' || r.next !== '2027-03-10' || !r.entry || r.entry.date !== '2027-03-10' || !r.entry.waiting
       || r.entry.from !== ids.r || r.dates.prev !== '2026-12-10' || r.dates.next !== '2027-03-10' || r.done !== '2026-12-10') throw new Error(JSON.stringify(r));
    ids.e = r.entry.id;
    return 'one RMS review; ARC: previous done 10-12-2026, next 10-03-2027, waiting to move to RMS';
  });

  await t.step('ARC shows Previous Review Done, Next Review and the RMS history, with Save & Move to RMS', async () => {
    await t.eval(ids => { window._arcFilters = null; navigate('arc'); openArcMeeting(ids.e); }, ids);
    await t.page.waitForSelector('#arcMoveBtn');
    const r = await t.eval(() => ({prev: document.getElementById('arcPrevDone').textContent, next: document.getElementById('arcNextDate').textContent,
      hist: [...document.querySelectorAll('.arc-hist tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' ')), modal: document.querySelector('.modal').innerText}));
    if(!/2026|Dec/.test(r.prev) || !/2027|Mar/.test(r.next) || r.hist.length !== 1 || !/Waiting to move to RMS/.test(r.modal)) throw new Error(JSON.stringify(r).slice(0, 600));
    const head = await t.eval(() => [...document.querySelectorAll('#arcTable thead th')].map(th => th.textContent));
    if(head.indexOf('Previous Review Done') < 0 || head.indexOf('Next Review') < 0) throw new Error('ARC columns: ' + head.join('|'));
    return 'prev ' + r.prev + ', next ' + r.next + ', 1 review in history';
  });

  await t.step('Save & Move to RMS (date changed to 15-03-2027): the SAME RMS entry, its last review archived to RMS History, restarted at the first step', async () => {
    const tasksBefore = await t.eval(c => DB.tasks.filter(x => x.clientId === c && x.taskType === 'Prepare Review Form').length, ids.c);
    await t.eval(() => { document.getElementById('f_arcNewDate').value = '2027-03-15'; });
    await t.eval(ids => saveArcMeeting(ids.e, {moveToRms: true}), ids);
    const revs = await reviewsOf();
    const r = await t.eval(ids => { const e = DB.meetings.find(m => m.id === ids.e); const rv = DB.reviews.find(x => x.id === e.arcRmsReviewId) || {};
      const c1 = (rv.rmsCycles || [])[0] || {};
      return {link: e.arcRmsReviewId, waiting: e.arcAwaitingRms, prev: rv.previousReviewId, arc: rv.arcMeetingId, stage: stateOf('RMS', rv), start: getBlueprint('RMS').startState,
        cycles: (rv.rmsCycles || []).length, no: rmsCycleNoOf(rv), c1: {done: c1.reviewDoneDate, date: c1.meetingDate, meetings: c1.meetingIds, closedAt: !!(c1.data || {}).closedAt},
        oldMeeting: DB.meetings.find(m => m.id === ids.m).rmsArchivedCycle, lastDone: lastCompletedMeetingFor('RMS', rv.id),
        tasks: DB.tasks.filter(x => x.clientId === ids.c && x.taskType === 'Prepare Review Form').length}; }, ids);
    if(revs.length !== 1 || revs[0].id !== ids.r || revs[0].closed || revs[0].date !== '2027-03-15' || r.link !== ids.r || r.waiting || r.arc !== ids.e)
      throw new Error('entries: ' + JSON.stringify({revs, r}));
    if(r.stage !== r.start || r.cycles !== 1 || r.no !== 2 || r.c1.done !== '2026-12-10' || r.c1.date !== '2026-12-10' || !r.c1.closedAt
       || (r.c1.meetings || []).indexOf(ids.m) < 0 || r.oldMeeting !== 1 || r.lastDone || r.prev !== ids.r + '#cycle1')
      throw new Error('cycle: ' + JSON.stringify(r));
    if(!(r.tasks > tasksBefore)) throw new Error('no Prepare Review Form task for the new cycle');
    if(!t.dialogs.some(d => /moved to RMS/.test(d) && /archived to RMS History/.test(d))) throw new Error('no confirmation: ' + t.dialogs.slice(-1));
    return ids.r + ' (same entry): cycle 1 archived with its meeting; cycle 2 at the first step, dated 15-03-2027, Prepare Review Form raised';
  });

  await t.step('pressed again, or with the date moved: the same RMS entry is updated — never a duplicate, no extra cycle', async () => {
    await t.eval(ids => { openArcMeeting(ids.e); }, ids);
    await t.page.waitForSelector('#arcMoveBtn');
    await t.eval(ids => { document.getElementById('f_arcNewDate').value = '2027-03-20'; return saveArcMeeting(ids.e, {moveToRms: true}); }, ids);
    const revs = await reviewsOf();
    const cyc = await t.eval(id => (DB.reviews.find(x => x.id === id).rmsCycles || []).length, ids.r);
    if(revs.length !== 1 || revs[0].id !== ids.r || revs[0].date !== '2027-03-20' || cyc !== 1) throw new Error(JSON.stringify({revs, cyc}));
    return ids.r + ' moved to 20-03-2027; still one entry, one archived cycle';
  });

  await t.step('RMS books its own meeting: the ARC shows the review once', async () => {
    const r = await t.eval(async ids => {
      DB.meetings.push({id: uid('MTG'), subject: 'Review 2 — ZZ Arc Cycle', clientId: ids.c, meetingType: 'Review Meeting', scheduledDate: '2027-03-20', scheduledTime: '11:00',
        assignTo: currentUser, status: 'Scheduled', linkedModule: 'RMS', linkedRecordId: ids.r, createdAt: new Date().toISOString(), createdBy: currentUser});
      await save('meetings');
      return arcCalendarMeetings().filter(m => m.clientId === ids.c && m.scheduledDate === '2027-03-20').length;
    }, ids);
    if(r !== 1) throw new Error('rows for the review: ' + r);
    return 'one row';
  });

  await t.step('the next cycle closes into the ARC: its meeting completed there, the next date waiting; still one RMS entry', async () => {
    const r = await t.eval(async ids => {
      const rec = DB.reviews.find(x => x.id === ids.r);
      rec.meetingSummary = 'ZZ cycle two minutes';
      rec.state = 'nextMeetingDate'; rec.nextMeetingConfirmedDate = '2027-06-20';
      await handleBlueprintSideEffect('RMS', rec, {id: 'nextMeetingConfirmed'});
      rec.state = 'closed'; rec.closedAt = new Date().toISOString(); await save('reviews');
      const c = DB.clients.find(x => x.id === ids.c);
      const waiting = DB.meetings.filter(m => m.isArc && m.clientId === ids.c && !m.deletedAt && m.arcAwaitingRms && !m.arcRmsReviewId);
      return {last: c.lastReviewDate, next: c.nextReviewDate, first: DB.meetings.find(m => m.id === ids.e).status, waiting: waiting.map(m => ({d: m.scheduledDate, id: m.id})),
        dates: arcClientDates(ids.c), oldStill: DB.meetings.find(m => m.id === ids.m).status};
    }, ids);
    const revs = await reviewsOf();
    if(revs.length !== 1 || !revs[0].closed) throw new Error('reviews: ' + JSON.stringify(revs));
    if(r.last !== '2027-03-20' || r.next !== '2027-06-20' || r.first !== 'Completed' || r.waiting.map(w => w.d).join() !== '2027-06-20' || r.dates.prev !== '2027-03-20' || r.dates.next !== '2027-06-20')
      throw new Error(JSON.stringify(r));
    ids.e2 = r.waiting[0].id;
    return 'previous done 20-03-2027, next 20-06-2027 waiting on ARC; one entry';
  });

  await t.step('moved again: cycle 2 joins cycle 1 in RMS History; the entry starts cycle 3; RMS lists the client once', async () => {
    await t.eval(ids => { openArcMeeting(ids.e2); }, ids);
    await t.page.waitForSelector('#arcMoveBtn');
    await t.eval(ids => saveArcMeeting(ids.e2, {moveToRms: true}), ids);
    const revs = await reviewsOf();
    const r = await t.eval(id => { const rv = DB.reviews.find(x => x.id === id);
      return {cycles: (rv.rmsCycles || []).map(c => ({no: c.no, done: c.reviewDoneDate, sum: (c.data || {}).meetingSummary})), no: rmsCycleNoOf(rv), summary: rv.meetingSummary || ''}; }, ids.r);
    if(revs.length !== 1 || revs[0].closed || r.no !== 3 || r.cycles.length !== 2 || r.cycles[1].sum !== 'ZZ cycle two minutes' || r.cycles[1].done !== '2027-03-20' || r.summary)
      throw new Error(JSON.stringify({revs, r}));
    await t.eval(() => { window._rmsSearch = 'ZZ Arc Cycle'; reviewDetailId = null; navigate('rms'); });
    await t.page.waitForSelector('#rmsTable');
    const page = await t.eval(() => ({rows: [...document.querySelectorAll('#rmsTable tbody tr')].filter(tr => /ZZ Arc Cycle/.test(tr.innerText)).length,
      head: document.body.innerText.match(/\d[\d,]* clients? · \d[\d,]* reviews?/)}));
    if(page.rows !== 1 || !page.head) throw new Error(JSON.stringify(page).slice(0, 400));
    await t.eval(() => { window._rmsSearch = ''; });
    return 'cycles 1 and 2 in history (cycle 2 minutes kept); cycle 3 is fresh; one row in RMS';
  });

  await t.step('RMS History shows every cycle while working on the current one; a cycle opens read-only with its minutes and meetings', async () => {
    const r = await t.eval(async ids => {
      reviewDetailId = ids.r; window._rmsTab = 'history'; navigate('rms', ids.r); await new Promise(z => setTimeout(z, 200));
      const rows = [...document.querySelectorAll('#rmsCycles tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' '));
      rmsOpenCycle(ids.r, 2);
      const modal = document.querySelector('#overlay.show .modal').innerText;
      closeModal();
      rmsOpenCycle(ids.r, 1);
      const modal1 = document.querySelector('#overlay.show .modal').innerText;
      closeModal();
      return {rows, modal, modal1};
    }, ids);
    if(r.rows.length !== 3 || !/Cycle 3.*Current/.test(r.rows[0]) || !/Cycle 2/.test(r.rows[1]) || !/Cycle 1/.test(r.rows[2])) throw new Error(JSON.stringify(r.rows));
    if(!/ZZ cycle two minutes/.test(r.modal) || !/Review 2 — ZZ Arc Cycle/.test(r.modal) || !/Review — ZZ Arc Cycle/.test(r.modal1)) throw new Error(r.modal.slice(0, 600) + '\n--\n' + r.modal1.slice(0, 400));
    return '3 rows (current + 2 archived); cycle 2 shows its minutes and meeting; cycle 1 its meeting';
  });

  await t.step('Add Review for a client already in RMS opens their entry instead of making a second', async () => {
    const r = await t.eval(async ids => {
      const before = DB.reviews.filter(x => x.clientId === ids.c).length;
      openReviewForm(null, ids.c);
      const sel = document.getElementById('f_clientId'); if(sel) sel.value = ids.c;
      const rt = document.getElementById('f_reviewType');
      const opt = (cfgLabels('arc.reviewTypes') || [])[0] || 'Portfolio Review';
      if(rt){ if(rt.options && ![...rt.options].some(o => o.value === opt)) rt.add(new Option(opt, opt)); rt.value = opt; }
      window._zzRt = {tag: rt && rt.tagName, type: rt && rt.type, opt};
      const filled = readFields(moduleFieldsVisible('RMS'));
      await saveReview('');
      return {before, after: DB.reviews.filter(x => x.clientId === ids.c).length, at: reviewDetailId, filled: {c: filled.clientId, t: filled.reviewType, rt: window._zzRt}, may: mayEditRecord('RMS', '')};
    }, ids);
    if(r.after !== r.before || r.at !== ids.r) throw new Error(JSON.stringify(r));
    if(!t.dialogs.some(d => /already has an RMS entry/.test(d))) throw new Error('not told: ' + JSON.stringify(r) + ' ' + t.dialogs.slice(-2).join(' | '));
    return 'no second entry; ' + ids.r + ' opened';
  });

  await t.step('a client with earlier separate review records (before this change): listed once; the earlier ones are in RMS History', async () => {
    const r = await t.eval(async () => {
      const c = {id: uid('CMS'), cmsName: 'ZZ Legacy Reviews', rmName: currentUser, createdAt: new Date().toISOString(), createdBy: currentUser};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const old = {id: uid('RMS'), clientId: c.id, reviewType: 'Portfolio Review', meetingDate: '2026-06-01', createdAt: '2026-05-01T00:00:00Z', closedAt: '2026-06-02T00:00:00Z', reviewDoneDate: '2026-06-01'};
      initState('RMS', old); old.closedAt = '2026-06-02T00:00:00Z';
      const cur = {id: uid('RMS'), clientId: c.id, reviewType: 'Portfolio Review', meetingDate: '2027-01-15', createdAt: '2026-12-01T00:00:00Z'};
      initState('RMS', cur);
      DB.reviews.push(old, cur); await save('reviews');
      window._rmsSearch = 'ZZ Legacy Reviews'; reviewDetailId = null; navigate('rms'); await new Promise(z => setTimeout(z, 200));
      const rows = [...document.querySelectorAll('#rmsTable tbody tr')].filter(tr => /ZZ Legacy Reviews/.test(tr.innerText)).length;
      window._rmsSearch = '';
      reviewDetailId = cur.id; window._rmsTab = 'history'; navigate('rms', cur.id); await new Promise(z => setTimeout(z, 200));
      const hist = (document.getElementById('rmsCycles') || {}).innerText || '';
      return {rows, hist, old: old.id, entry: rmsEntryOf(c.id).id === cur.id, kept: !!DB.reviews.find(x => x.id === old.id && !x.deletedAt)};
    });
    if(r.rows !== 1 || !r.entry || !r.kept || r.hist.indexOf(r.old) < 0) throw new Error(JSON.stringify(r).slice(0, 600));
    return 'one row; ' + r.old + ' kept as it was and shown under Review Cycles as an earlier record';
  });

  await t.step('a past review opens as a view-only summary pop-up; a completed meeting opens view only; a scheduled one still opens its form', async () => {
    const r = await t.eval(async () => {
      const c = DB.clients.find(x => x.cmsName === 'ZZ Legacy Reviews');
      const old = DB.reviews.find(x => x.clientId === c.id && reviewIsClosed(x));
      old.meetingSummary = 'ZZ legacy summary text';
      await save('reviews');
      const done = {id: uid('MTG'), subject: 'ZZ Done Review', clientId: c.id, meetingType: 'Review Meeting', scheduledDate: '2026-06-01', scheduledTime: '10:00', status: 'Completed',
        completedDate: '2026-06-01', momText: 'ZZ minutes of the done meeting', linkedModule: 'RMS', linkedRecordId: old.id, assignTo: currentUser, createdAt: new Date().toISOString(), createdBy: currentUser};
      const open = {id: uid('MTG'), subject: 'ZZ Next Review', clientId: c.id, meetingType: 'Review Meeting', scheduledDate: '2027-01-15', scheduledTime: '10:00', status: 'Scheduled',
        assignTo: currentUser, createdAt: new Date().toISOString(), createdBy: currentUser};
      DB.meetings.push(done, open); await save('meetings');
      const before = JSON.stringify([old, done]);
      const entry = rmsEntryOf(c.id);
      reviewDetailId = entry.id; window._rmsTab = 'history'; navigate('rms', entry.id); await new Promise(z => setTimeout(z, 150));
      const editable = () => { const b = document.querySelector('#overlay.show .modal'); return b ? b.querySelectorAll('input:not([type=hidden]), textarea, select').length : -1; };
      const saveBtn = () => [...document.querySelectorAll('#overlay.show .modal button')].some(x => /save/i.test(x.textContent));
      const text = () => (document.querySelector('#overlay.show .modal') || {}).innerText || '';
      const rows = [...document.querySelectorAll('tr[data-past-review="' + old.id + '"]')];
      rows[rows.length - 1].click();                         // the Earlier Review Records table
      const past = {ro: !!document.querySelector('#overlay.show [data-readonly]'), inputs: editable(), save: saveBtn(), sum: /ZZ legacy summary text/.test(text()), mtg: /ZZ Done Review/.test(text())};
      document.querySelector('#overlay.show tr[data-meeting="' + done.id + '"]').click();   // its meeting, from inside the pop-up
      const fromPast = {inputs: editable(), minutes: /ZZ minutes of the done meeting/.test(text())};
      closeModal();
      document.querySelector('#rmsCycles tr[data-past-review="' + old.id + '"] button').click();   // the Open button in Review Cycles
      const viaOpen = !!document.querySelector('#overlay.show [data-readonly]') && editable() === 0;
      closeModal();
      document.querySelector('tr[data-meeting="' + done.id + '"]').click();
      const comp = {inputs: editable(), save: saveBtn(), minutes: /ZZ minutes of the done meeting/.test(text())};
      closeModal();
      document.querySelector('tr[data-meeting="' + open.id + '"]').click();
      const sched = editable();
      closeModal();
      return {past, fromPast, viaOpen, comp, sched, unchanged: JSON.stringify([DB.reviews.find(x => x.id === old.id), DB.meetings.find(x => x.id === done.id)]) === before};
    });
    if(!r.past.ro || r.past.inputs !== 0 || r.past.save || !r.past.sum || !r.past.mtg) throw new Error('past review: ' + JSON.stringify(r.past));
    if(r.fromPast.inputs !== 0 || !r.fromPast.minutes || !r.viaOpen) throw new Error('from past: ' + JSON.stringify(r));
    if(r.comp.inputs !== 0 || r.comp.save || !r.comp.minutes) throw new Error('completed meeting: ' + JSON.stringify(r.comp));
    if(!(r.sched > 0)) throw new Error('the scheduled meeting no longer opens its form');
    if(!r.unchanged) throw new Error('viewing changed a record');
    return 'past review: summary + minutes + meetings, no inputs, no Save; completed meeting: view only with minutes; scheduled: form as before; nothing written';
  });

  await t.step('admin merge: the earlier records become cycles of the entry, in date order; records kept, their meetings untouched', async () => {
    const r = await t.eval(async () => {
      const c = {id: uid('CMS'), cmsName: 'ZZ Merge Reviews', rmName: currentUser, createdAt: new Date().toISOString(), createdBy: currentUser};
      initState('CMS', c); DB.clients.push(c); await save('clients');
      const mk = (date, closed, extra) => { const r = Object.assign({id: uid('RMS'), clientId: c.id, reviewType: 'Portfolio Review', meetingDate: date, createdAt: date + 'T00:00:00Z'}, extra || {});
        initState('RMS', r); if(closed){ r.closedAt = date + 'T12:00:00Z'; r.reviewDoneDate = date; } DB.reviews.push(r); return r; };
      const a = mk('2026-03-01', true, {meetingSummary: 'ZZ March minutes'});
      const b = mk('2026-06-01', true, {meetingSummary: 'ZZ June minutes'});
      const cur = mk('2026-12-20', false);
      await save('reviews');
      const mt = {id: uid('MTG'), subject: 'ZZ March meeting', clientId: c.id, meetingType: 'Review Meeting', scheduledDate: '2026-03-01', status: 'Completed',
        linkedModule: 'RMS', linkedRecordId: a.id, createdAt: new Date().toISOString(), createdBy: currentUser};
      DB.meetings.push(mt); await save('meetings');
      const mtBefore = JSON.stringify(mt);
      const plan = rmsLegacyPlan().clients.find(p => p.clientId === c.id);
      navigate('rms'); await new Promise(z => setTimeout(z, 100));
      const btn = [...document.querySelectorAll('button, a')].some(x => /Merge earlier reviews/.test(x.textContent));
      rmsOpenLegacyMerge();
      const preview = !!document.querySelector('#rmsLegacyTable tr[data-client="' + c.id + '"]');
      closeModal();
      const done = await rmsMergeLegacyAll([c.id]);
      const e = DB.reviews.find(x => x.id === cur.id), ra = DB.reviews.find(x => x.id === a.id), rb = DB.reviews.find(x => x.id === b.id);
      const again = rmsLegacyPlan().clients.find(p => p.clientId === c.id);
      window._rmsSearch = 'ZZ Merge Reviews'; reviewDetailId = null; navigate('rms'); await new Promise(z => setTimeout(z, 100));
      const rows = [...document.querySelectorAll('#rmsTable tbody tr')].filter(tr => /ZZ Merge Reviews/.test(tr.innerText)).length;
      window._rmsSearch = '';
      reviewDetailId = cur.id; window._rmsTab = 'history'; navigate('rms', cur.id); await new Promise(z => setTimeout(z, 100));
      const hist = [...document.querySelectorAll('#rmsCycles tbody tr')].map(tr => tr.innerText.replace(/\s+/g, ' '));
      rmsOpenCycle(cur.id, 1); const m1 = document.querySelector('#overlay.show .modal').innerText; closeModal();
      return {plan: plan && {older: plan.older.length, entry: plan.entry.id === cur.id}, btn, preview, done,
        cycles: (e.rmsCycles || []).map(x => ({no: x.no, src: x.sourceReviewId, sum: (x.data || {}).meetingSummary})), no: rmsCycleNoOf(e), stage: stateOf('RMS', e),
        kept: !!ra && !ra.deletedAt && !!rb && !rb.deletedAt && ra.meetingSummary === 'ZZ March minutes' && ra.rmsCycleOf === cur.id && rb.rmsCycleNoInEntry === 2,
        meetingSame: JSON.stringify(DB.meetings.find(m => m.id === mt.id)) === mtBefore, again: again ? again.older.length : 0, rows, hist, m1, a: a.id, b: b.id};
    });
    if(!r.plan || r.plan.older !== 2 || !r.plan.entry || !r.btn || !r.preview || r.done.records !== 2) throw new Error('plan: ' + JSON.stringify(r).slice(0, 500));
    if(r.cycles.length !== 2 || r.cycles[0].src !== r.a || r.cycles[1].src !== r.b || r.cycles[0].sum !== 'ZZ March minutes' || r.no !== 3) throw new Error('cycles: ' + JSON.stringify(r.cycles));
    if(!r.kept || !r.meetingSame || r.again || r.rows !== 1) throw new Error('kept: ' + JSON.stringify(r).slice(0, 500));
    if(r.hist.length !== 3 || !/Cycle 3.*Current/.test(r.hist[0]) || !/Cycle 2/.test(r.hist[1]) || !/Cycle 1/.test(r.hist[2]) || !/ZZ March minutes/.test(r.m1) || !/ZZ March meeting/.test(r.m1))
      throw new Error('history: ' + JSON.stringify(r.hist) + ' ' + r.m1.slice(0, 300));
    return '2 records → cycles 1-2 (with minutes and meeting); entry at cycle 3; records and meeting unchanged; a second run finds nothing; one list row';
  });

  await t.step('a merged entry still restarts properly: ARC → RMS archives cycle 3 as cycle 3, the next is 4', async () => {
    const r = await t.eval(async () => {
      const c = DB.clients.find(x => x.cmsName === 'ZZ Merge Reviews');
      const e = rmsEntryOf(c.id); e.closedAt = new Date().toISOString(); e.reviewDoneDate = '2026-12-20';
      const res = await rmsEnsureEntry(c.id, 'Portfolio Review', '2027-03-20', 'ZZ test');
      return {same: res.review.id === e.id, how: res.how, nos: (e.rmsCycles || []).map(x => x.no).join(), no: rmsCycleNoOf(e), cid: c.id};
    });
    if(!r.same || r.how !== 'restarted' || r.nos !== '1,2,3' || r.no !== 4) throw new Error(JSON.stringify(r));
    ids.merge = r.cid;
    return 'cycles 1,2,3 in history; cycle 4 current';
  });

  await t.step('tidy up', async () => {
    await t.eval(async ids => {
      DB.meetings = DB.meetings.filter(m => m.clientId !== ids.c); await save('meetings');
      DB.reviews = DB.reviews.filter(r => r.clientId !== ids.c); await save('reviews');
      DB.tasks = DB.tasks.filter(x => x.clientId !== ids.c); await save('tasks');
      const zz = DB.clients.filter(c => /^ZZ (Legacy|Merge) Reviews$/.test(c.cmsName || '')).map(c => c.id).concat([ids.c]);
      DB.meetings = DB.meetings.filter(m => zz.indexOf(m.clientId) < 0); await save('meetings');
      DB.reviews = DB.reviews.filter(r => zz.indexOf(r.clientId) < 0); await save('reviews');
      DB.tasks = DB.tasks.filter(x => zz.indexOf(x.clientId) < 0); await save('tasks');
      DB.clients = DB.clients.filter(c => zz.indexOf(c.id) < 0); await save('clients');
      window._rmsTab = ''; reviewDetailId = null;
    }, ids);
    return 'done';
  });
});
