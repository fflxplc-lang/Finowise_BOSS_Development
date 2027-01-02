/* HR POLICY (26-12-2026): first-login onboarding with the Date of Joining, probation and the leave it unlocks,
   past-dated Casual Leave, the regularisation date rule and the late-arrival policy with its emails.
   Synthetic data only (ZZ names). Run with CRM_REMINDERS=manual, CRM_BUSINESS_TZ=UTC. */
const {suite} = require('../lib/harness');

suite({mail: true}, async t => {
  const ids = await t.eval(async () => {
    const mk = (name, extra) => {
      const m = Object.assign({id: uid('TM'), name, role: roleList().slice(-1)[0], email: name.replace(/\s+/g, '.').toLowerCase() + '@example.com',
        status: 'Active', scope: 'own', branch: 'Varanasi', adminFlags: fullAdminFlags(false), perms: fullPerms(false, {view: 1}),
        documents: [], notes: [], createdAt: new Date().toISOString()}, extra || {});
      DB.team.push(m); return m.id;
    };
    const boss = mk('ZZ Late Boss'), hr = mk('ZZ Late HR', {hrAccess: {attendance: 1, staff: 1}});
    const late = mk('ZZ Late Comer', {managerIds: [boss], parentUserId: boss});
    const prob = mk('ZZ Probationer');
    await save('team');
    return {boss, hr, late, prob};
  });

  t.section('Probation and the leave it unlocks');

  await t.step('no joining date: the full 12, as before; on probation: 0; probation over in the year: pro-rata; over before the year: 12', async () => {
    const r = await t.eval(async (id) => {
      const real = window.hrToday; window.hrToday = () => '2026-12-26';
      const m = DB.team.find(x => x.id === id);
      const at = doj => { m.dateOfJoining = doj; const b = hrLeaveBalances(id, '2026'); return {e: b.entitled, why: b.entitledWhy, probation: b.probation}; };
      const out = {none: at(''), onProbation: at('2026-08-10'), endsFirst: at('2026-03-01'), endsMid: at('2026-03-20'), before: at('2025-01-05')};
      out.strip = (m.dateOfJoining = '2026-08-10', hrLeaveBalanceStripHtml(id));
      m.dateOfJoining = '';
      window.hrToday = real;
      return out;
    }, ids.prob);
    if(r.none.e !== 12 || r.none.why) throw new Error('none ' + JSON.stringify(r.none));
    if(r.onProbation.e !== 0 || !r.onProbation.probation || !/On probation until 10 Feb 2027/.test(r.onProbation.why)) throw new Error('probation ' + JSON.stringify(r.onProbation));
    if(r.endsFirst.e !== 4) throw new Error('ends 1 Sep: ' + JSON.stringify(r.endsFirst));      // Sep–Dec = 4 months × 1
    if(r.endsMid.e !== 3) throw new Error('ends 20 Sep: ' + JSON.stringify(r.endsMid));         // ends mid-September → Oct–Dec = 3
    if(r.before.e !== 12) throw new Error('before ' + JSON.stringify(r.before));
    if(!/hr-probation-note/.test(r.strip)) throw new Error('no note on the leave strip');
    return 'none 12 · probation 0 · ends 1 Sep → 4 · ends 20 Sep → 3 · before the year 12';
  });

  await t.step('the probation months come from HR Setup and apply at once', async () => {
    const r = await t.eval(async (id) => {
      const c = hrCfg(); c.policy = Object.assign({}, c.policy, {probationMonths: 3}); DB.hrConfig = c; await save('hrConfig');
      const real = window.hrToday; window.hrToday = () => '2026-12-26';
      const m = DB.team.find(x => x.id === id); m.dateOfJoining = '2026-08-10';
      const e = hrLeaveBalances(id, '2026').entitled;           // ends 10 Nov → Dec = 1 month
      m.dateOfJoining = ''; window.hrToday = real;
      c.policy.probationMonths = 6; DB.hrConfig = c; await save('hrConfig');
      return e;
    }, ids.prob);
    if(r !== 1) throw new Error('3-month probation gave ' + r);
    return '3 months: ends 10 Nov, 1 day for December';
  });

  t.section('First sign-in: the onboarding form');

  await t.step('arriving from Set Password (/?onboard=1) opens the form with every My Profile field', async () => {
    await t.eval(async () => { const u = me(); window._onbSaved = {doj: u.dateOfJoining || '', pending: u.onboardingPending, done: u.onboardingDoneAt};
      u.dateOfJoining = ''; u.onboardingPending = false; u.onboardingDoneAt = ''; await save('team'); });
    const saved = await t.eval(() => window._onbSaved);
    await t.page.goto(t.base + '/?onboard=1');
    await t.page.waitForFunction(() => typeof me === 'function' && me() && document.querySelector('#overlay.show #hrOnbForm'), null, {timeout: 20000});
    const r = await t.eval(() => ({pending: me().onboardingPending, url: location.search,
      fields: document.querySelectorAll('#hrOnbForm .field').length, want: profileMyGroups(me()).reduce((n, p) => n + p[1].length, 0)}));
    await t.eval(s => { window._onbSaved = s; }, saved);
    if(!r.pending || /onboard/.test(r.url) || r.fields < r.want || !r.want) throw new Error(JSON.stringify(r));
    return r.fields + ' profile fields; the address is cleaned';
  });

  await t.step('step 2 asks for the Date of Joining AND the probation months (no Later, no ×); finishing records both', async () => {
    const r = await t.eval(async () => {
      const u = me(); window._onbSaved.prob = u.probationMonths; delete u.probationMonths;
      hrOpenOnboarding(1);
      const step1 = {later: /Later/.test(document.querySelector('#modalBody .modal-foot').textContent), x: !!document.querySelector('#modalBody .modal-head .close')};
      hrOpenOnboardingDoj();
      const step2 = {later: /Later/.test(document.querySelector('#modalBody .modal-foot').textContent), x: !!document.querySelector('#modalBody .modal-head .close')};
      document.getElementById('f_onbDoj').value = hrToday(); hrOnbDojPreview();
      const askProb = document.getElementById('hrOnbPreview').textContent;
      await hrOnbFinish();                                     // no months yet: refused
      const refused = !me().onboardingDoneAt;
      document.getElementById('f_onbProb').value = '3'; hrOnbDojPreview();
      const preview = document.getElementById('hrOnbPreview').textContent;
      await hrOnbFinish();
      const out = {step1, step2, askProb, refused, preview, doj: u.dateOfJoining, months: u.probationMonths, done: !!u.onboardingDoneAt, pending: u.onboardingPending,
        audit: (DB.auditLog || []).filter(a => a.recordId === u.id && a.action === 'Onboarding Completed').length,
        ent: hrLeaveBalances(u.id).entitled, end: hrProbationOf(u.id).end, want: addInterval(hrToday(), 3, 'Months')};
      const s = window._onbSaved; Object.assign(u, {dateOfJoining: s.doj, onboardingPending: s.pending, onboardingDoneAt: s.done});
      if(s.prob === undefined) delete u.probationMonths; else u.probationMonths = s.prob;
      await save('team');
      return out;
    });
    if(r.step1.later || r.step1.x || r.step2.later || r.step2.x) throw new Error('Later or × still offered: ' + JSON.stringify(r));
    if(!/probation period in months/.test(r.askProb) || !r.refused) throw new Error('finished without the probation months: ' + JSON.stringify(r));
    if(!/Probation: 3 months, until/.test(r.preview) || r.months !== 3 || r.end !== r.want || !r.done || r.pending || r.audit !== 1 || r.ent !== 0)
      throw new Error(JSON.stringify(r));
    if(!t.dialogs.some(d => /Enter your probation period/.test(d))) throw new Error('no reason given for the refusal');
    return 'no Later / ×; months required; 3 entered (HR default 6 not used): ' + r.preview;
  });

  t.section('Casual Leave for a past date');

  await t.step('past-dated Casual Leave is not sent for approval: it is recorded as Unpaid Leave by the rule', async () => {
    const r = await t.eval(async (id) => {
      const d = new Date(); d.setDate(d.getDate() - 2); while(d.getDay() === 0) d.setDate(d.getDate() - 1);
      const day = hrDateKey(d);
      const was = currentUser; currentUser = id;
      const notesBefore = (DB.notifications || []).length;
      hrOpenLeaveRequest(day);
      document.getElementById('f_hrReqType').value = 'Casual Leave';
      document.getElementById('f_hrReqDuration').value = 'Full Day';
      document.getElementById('f_hrReqReason').value = 'ZZ past casual';
      await hrSubmitLeaveRequest();
      currentUser = was;
      const row = DB.hrLeave.find(l => l.reason === 'ZZ past casual');
      const fresh = JSON.parse((await (await fetch('/api/storage/hrLeave')).json()).value || '[]').find(l => l.reason === 'ZZ past casual');
      return {row: row && {status: row.status, category: row.category, autoRule: row.autoRule, approverId: row.approverId}, onServer: !!fresh,
        newNotes: (DB.notifications || []).slice(notesBefore).filter(n => n.kind === 'hr-leave-request').length};
    }, ids.prob);
    if(!r.row || r.row.status !== 'Approved' || r.row.category !== 'Unpaid' || r.row.autoRule !== 'pastCasual' || r.row.approverId || !r.onServer || r.newNotes)
      throw new Error(JSON.stringify(r));
    if(!t.dialogs.some(d => /not sent for approval/.test(d))) throw new Error('no explanation shown');
    return 'Approved as Unpaid Leave by the rule; no approver, no request notice';
  });

  await t.step('the server refuses a past-dated Casual Leave sent for approval', async () => {
    t.expectConsole(/status of 422/);
    const r = await t.eval(async (id) => {
      const d = new Date(); d.setDate(d.getDate() - 5); const day = hrDateKey(d);
      const before = DB.hrLeave;
      DB.hrLeave = before.concat([{id: uid('HRL'), userId: id, from: day, to: day, type: 'Casual Leave', category: 'Paid', status: 'Pending', reason: 'ZZ sneaky casual', approverId: currentUser}]);
      const ok = await save('hrLeave');
      const fresh = JSON.parse((await (await fetch('/api/storage/hrLeave')).json()).value || '[]');
      DB.hrLeave = fresh;
      return {ok, kept: fresh.some(l => l.reason === 'ZZ sneaky casual')};
    }, ids.prob);
    if(r.kept) throw new Error(JSON.stringify(r));
    return 'refused';
  });

  await t.step('with the policy set to Absent, it is closed as Absent and grants nothing', async () => {
    const r = await t.eval(async (id) => {
      const c = hrCfg(); c.policy = Object.assign({}, c.policy, {pastCasualAs: 'Absent'}); DB.hrConfig = c; await save('hrConfig');
      const d = new Date(); d.setDate(d.getDate() - 9); while(d.getDay() === 0) d.setDate(d.getDate() - 1);
      const was = currentUser; currentUser = id;
      hrOpenLeaveRequest(hrDateKey(d));
      document.getElementById('f_hrReqType').value = 'Casual Leave';
      document.getElementById('f_hrReqDuration').value = 'Full Day';
      document.getElementById('f_hrReqReason').value = 'ZZ past casual absent';
      await hrSubmitLeaveRequest();
      currentUser = was;
      c.policy.pastCasualAs = 'Unpaid'; DB.hrConfig = c; await save('hrConfig');
      const row = DB.hrLeave.find(l => l.reason === 'ZZ past casual absent');
      return row && {status: row.status, autoAs: row.autoAs, leaveOn: !!hrLeaveOn(id, row.from)};
    }, ids.prob);
    if(!r || r.status !== 'Rejected' || r.autoAs !== 'Absent' || r.leaveOn) throw new Error(JSON.stringify(r));
    return 'closed as Absent; the day is not leave';
  });

  t.section('Regularisation: yesterday or earlier');

  await t.step('today is refused on the page and by the server; yesterday is taken', async () => {
    const r = await t.eval(async (id) => {
      const was = currentUser; currentUser = id;
      const said = []; const al = window.alert; window.alert = m => said.push(String(m));
      hrOpenRegularize(hrToday());
      const opened = !!document.querySelector('#overlay.show #hrRegPeriods');
      window.alert = al; closeModal(); currentUser = was;
      const y = new Date(); y.setDate(y.getDate() - 1);
      const row = (date, why) => ({id: uid('HRG'), userId: id, date, periods: [{from: '09:00', to: '10:00'}], reason: why, status: 'Pending', requestedAt: new Date().toISOString(), requestedBy: id});
      DB.hrRegularizations = (DB.hrRegularizations || []).concat([row(hrToday(), 'ZZ reg today')]);
      await save('hrRegularizations');
      let fresh = JSON.parse((await (await fetch('/api/storage/hrRegularizations')).json()).value || '[]');
      const todayKept = fresh.some(x => x.reason === 'ZZ reg today');
      DB.hrRegularizations = fresh.concat([row(hrDateKey(y), 'ZZ reg yesterday')]);
      await save('hrRegularizations');
      fresh = JSON.parse((await (await fetch('/api/storage/hrRegularizations')).json()).value || '[]');
      DB.hrRegularizations = fresh.filter(x => !/^ZZ reg/.test(x.reason || '')); await save('hrRegularizations');
      return {said, opened, todayKept, yKept: fresh.some(x => x.reason === 'ZZ reg yesterday')};
    }, ids.prob);
    if(r.opened || !r.said.some(s => /only for yesterday or an earlier date/.test(s)) || r.todayKept || !r.yKept) throw new Error(JSON.stringify(r));
    return 'today: refused and nothing raised · yesterday: accepted';
  });

  t.section('Late arrivals');

  await t.step('the HR Setup card holds the policy, with 3 a month and 2 hours as the defaults', async () => {
    const r = await t.eval(async () => { navigate('settings', 'hrsettings'); await new Promise(r => setTimeout(r, 300));
      const g = id => (document.getElementById(id) || {}).value;
      return {card: !!document.getElementById('hrPolicySetup'), count: g('f_polLateCount'), total: g('f_polLateTotal'), prob: g('f_polProb')}; });
    if(!r.card || r.count !== '3' || r.total !== '120' || r.prob !== '6') throw new Error(JSON.stringify(r));
    return 'count 3 · total 120 min · probation 6 months';
  });

  await t.step('four late arrivals: the 4th passes the limit and the employee, manager and HR are emailed once', async () => {
    const month = await t.eval(async (id) => {
      const c = hrCfg(); c.day = Object.assign({}, c.day, {start: '09:30', graceMinutes: '0'}); DB.hrConfig = c; await save('hrConfig');
      const ym = hrToday().slice(0, 7);
      DB.hrAttendance = (DB.hrAttendance || []).filter(x => x.userId !== id).concat(['01', '02', '03', '04'].map((dd, i) => ({id: 'ATT-ZZLATE' + i, userId: id, date: ym + '-' + dd,
        sessions: [{in: ym + '-' + dd + 'T' + (i === 3 ? '10:10' : '10:00') + ':00.000Z', out: ym + '-' + dd + 'T18:00:00.000Z'}]})));
      await save('hrAttendance');
      return ym;
    }, ids.late);
    t.mail.clear();
    await t.eval(async () => fetch('/api/reminders/run', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({at: new Date().toISOString()})}));
    await t.wait(800);
    const got = t.mail.received.filter(m => /Late arrival policy: ZZ Late Comer/.test(m.subject));
    const to = got.map(m => m.to.join(',')).join(' ');
    if(!/zz\.late\.comer@/.test(to) || !/zz\.late\.boss@/.test(to) || !/zz\.late\.hr@/.test(to)) throw new Error('sent to: ' + to + ' / ' + t.mail.received.map(m => m.subject).join(' | '));
    const txt = got[0].text || got[0].body || '';
    if(!/4 late arrivals/.test(got[0].subject) || !/Total late time: 2h 10m/.test(txt) || !/more than the 3 allowed/.test(txt) || !/more than the 2h 00m allowed/.test(txt))
      throw new Error(got[0].subject + '\n' + txt.slice(0, 900));
    t.mail.clear();
    await t.eval(async () => fetch('/api/reminders/run', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({at: new Date().toISOString()})}));
    await t.wait(500);
    if(t.mail.received.some(m => /Late arrival policy/.test(m.subject))) throw new Error('sent twice');
    const alerts = await t.eval(async (id) => JSON.parse((await (await fetch('/api/storage/hrLateAlerts')).json()).value || '[]').filter(a => a.userId === id), ids.late);
    if(alerts.length !== 1 || alerts[0].count !== 4 || alerts[0].totalMinutes !== 130) throw new Error(JSON.stringify(alerts));
    return '"' + got[0].subject + '" to the employee, manager and HR; not repeated; kept in the history';
  });

  await t.step('the attendance page shows the month against the policy', async () => {
    const r = await t.eval(async (id) => {
      DB.hrLateAlerts = JSON.parse((await (await fetch('/api/storage/hrLateAlerts')).json()).value || '[]');
      const html = hrLateCardHtml(id), s = hrLateStatus(id, hrToday().slice(0, 7));
      return {count: s.count, total: s.total, over: s.over, html: /Over the limit/.test(html) && /Notices sent/.test(html)};
    }, ids.late);
    if(r.count !== 4 || r.total !== 130 || !r.over || !r.html) throw new Error(JSON.stringify(r));
    return '4 late, 2h 10m, over the limit';
  });

  await t.step('a Latest arrival time (9:30 AM) is the line: 9:16 every day is not late, and nobody is emailed', async () => {
    const r = await t.eval(async () => {
      const roles = roleList();
      const mk = name => ({id: uid('TM'), name, role: roles[roles.length - 1], email: name.replace(/\s+/g, '.').toLowerCase() + '@example.com',
        status: 'Active', scope: 'own', branch: 'Varanasi', adminFlags: fullAdminFlags(false), perms: fullPerms(false, {view: 1}), documents: [], notes: [], createdAt: new Date().toISOString()});
      const a = mk('ZZ Nine Sixteen'), b = mk('ZZ Nine Forty'); DB.team.push(a, b); await save('team');
      const ids = {prob: a.id, late: b.id};
      const c = hrCfg(); c.day = Object.assign({}, c.day, {start: '09:00', graceMinutes: '0'}); c.policy = Object.assign({}, c.policy, {lateLatestAt: '09:30'}); DB.hrConfig = c; await save('hrConfig');
      navigate('settings', 'hrsettings'); await new Promise(r => setTimeout(r, 300));
      const el = document.getElementById('f_polLateAt');
      const ym = hrToday().slice(0, 7);
      const day = (id, dd, hhmm) => ({id: 'ATT-ZZAT-' + id.slice(-4) + dd, userId: id, date: ym + '-' + dd,
        sessions: [{in: new Date(ym + '-' + dd + 'T' + hhmm + ':00').toISOString(), out: new Date(ym + '-' + dd + 'T18:00:00').toISOString()}]});
      /* the Probationer: in at 9:16 on six days (the email in question); the Late Comer: 9:40 ×4 and 9:20 */
      DB.hrAttendance = DB.hrAttendance
        .concat(['06', '07', '08', '09', '10', '11'].map(dd => day(ids.prob, dd, '09:16')))
        .concat([['06', '09:40'], ['07', '09:40'], ['08', '09:40'], ['09', '09:40'], ['10', '09:20']].map(([dd, h]) => day(ids.late, dd, h)));
      await save('hrAttendance');
      return {ids, type: el && el.type, value: el && el.value, prob: hrLateStatus(ids.prob, ym), late: hrLateStatus(ids.late, ym)};
    });
    ids.nine = r.ids;
    if(r.type !== 'time' || r.value !== '09:30') throw new Error('setup: ' + JSON.stringify(r));
    if(r.prob.count !== 0 || r.prob.over) throw new Error('9:16 counted late: ' + JSON.stringify(r.prob));
    if(r.late.count !== 4 || r.late.total !== 40 || !r.late.over || r.late.broken.length !== 1) throw new Error('9:40 ×4: ' + JSON.stringify(r.late));
    t.mail.clear();
    await t.eval(async () => fetch('/api/reminders/run', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({at: new Date().toISOString()})}));
    await t.wait(800);
    const subj = t.mail.received.map(m => m.subject);
    if(subj.some(x => /ZZ Nine Sixteen/.test(x))) throw new Error('9:16 was emailed: ' + subj.join(' | '));
    const got = t.mail.received.find(m => /Late arrival policy: ZZ Nine Forty — 4 late arrivals/.test(m.subject));
    const txt = got ? (got.text || got.body || '') : '';
    if(!got || !/arrived 9:40 AM — 0h 10m after 9:30 AM/.test(txt) || !/a punch in after 9:30 AM is late/.test(txt) || !/Total late time: 0h 40m/.test(txt)) throw new Error('mails: ' + subj.join(' | ') + '\n' + txt.slice(0, 700));
    await t.eval(async () => { const c = hrCfg(); c.policy.lateLatestAt = ''; DB.hrConfig = c; await save('hrConfig'); });
    return '9:16 ×6: not late, no email · 9:40 ×4: 4 late, 40 min from 9:30, emailed';
  });

  await t.step('tidy up', async () => {
    await t.eval(async (ids) => {
      /* attendance is append-only (the server refuses removals); the test database is thrown away */
      const c = hrCfg(); c.day = Object.assign({}, c.day, {start: '', graceMinutes: ''}); DB.hrConfig = c; await save('hrConfig');
    }, ids);
    return 'done';
  });
});
