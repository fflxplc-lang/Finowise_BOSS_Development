/* DBT execution time (24-12-2026). Synthetic data only.
   Asked: "when we create a DBT and mark the execution date, ask start and end time, and the start and end time
   reflect the sub-task time". The Execute DBT sub-task the server makes on the execution date had no time:
   its row said "Start and end time required", and its Date of Action read "24/12/2026, 5:30 am" (a bare date
   read as midnight UTC). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  const ids = await t.eval(async () => {
    const now = new Date().toISOString();
    const c = {id: uid('CMS'), cmsName: 'ZZ Exec Time Client', pan: 'ZZEXT1234K', rmName: currentUser, createdAt: now, createdBy: currentUser};
    initState('CMS', c); DB.clients.push(c); await save('clients');
    window._zzAlerts = []; window.alert = m => window._zzAlerts.push(String(m));
    return {c: c.id};
  });

  await t.step('the Business form: start and end time appear once an execution date is chosen, and are then required', async () => {
    const r = await t.eval(async ({c}) => {
      openBusinessForm('', c); await new Promise(z=>setTimeout(z, 200));
      const wrap = id => { const el = document.getElementById(id); const w = el && el.closest('[data-conditional-field]'); return !!el && !(w && w.style.display === 'none'); };
      const before = wrap('f_executionStartTime__0') || wrap('f_executionEndTime__0');
      const d = document.getElementById('f_executionDate__0'); d.value = addInterval(localDateKey(), 2, 'Days'); d.dispatchEvent(new Event('change', {bubbles: true}));
      const after = wrap('f_executionStartTime__0') && wrap('f_executionEndTime__0');
      const data = {clientId: c, amount: '200000', executionDate: d.value, loggedDate: localDateKey()};
      const none = businessEntryProblem(Object.assign({}, data));
      const back = businessEntryProblem(Object.assign({}, data, {executionStartTime: '11:00', executionEndTime: '10:00'}));
      const ok = businessEntryProblem(Object.assign({}, data, {executionStartTime: '10:00', executionEndTime: '11:00'}));
      const noDate = businessEntryProblem({clientId: c, amount: '1000'});
      const old = {executionDate: data.executionDate};             // an entry from before the times, date untouched
      const oldOk = businessEntryProblem(Object.assign({}, data), old);
      const oldMoved = businessEntryProblem(Object.assign({}, data, {executionDate: addInterval(data.executionDate, 1, 'Days')}), old);
      closeModal();
      return {before, after, none, back, ok, noDate, oldOk, oldMoved};
    }, ids);
    if(r.before) throw new Error('times shown before a date');
    if(!r.after) throw new Error('times not shown after choosing a date');
    if(!/start and end time/.test(r.none) || !/after the start/.test(r.back) || r.ok || r.noDate) throw new Error(JSON.stringify(r));
    if(r.oldOk || !/start and end time/.test(r.oldMoved)) throw new Error('older entry: ' + JSON.stringify(r));
    return 'hidden → shown with the date; refused without times or with end before start; no date, no times asked; an older entry edited without moving its date is not stopped';
  });

  await t.step('the server books the Execute DBT sub-task at those times; Date of Action reads the day and the start', async () => {
    const r = await t.eval(async ({c}) => {
      const now = new Date().toISOString(), today = localDateKey(), exec = addInterval(today, 2, 'Days');
      const e = {id: uid('DBT'), clientId: c, productCategory: 'Mutual Fund', transactionType: 'Purchase', amount: '200000', status: 'Not Started',
        loggedDate: today, executionDate: exec, executionStartTime: '10:30', executionEndTime: '11:15', createdAt: now, createdBy: currentUser};
      DB.businessEntries.push(e); await save('businessEntries');
      await new Promise(z=>setTimeout(z, 300));
      DB.tasks = await sget('tasks', []);
      const s = DB.tasks.find(x=>x.id === 'DST-DBT-' + e.id + '-EX');
      const cell = s && dstActionCell(s);
      const timeCell = s && dstTaskTimeCell(s);
      return {e: e.id, exec, s: s && {taskTime: s.taskTime, taskEndTime: s.taskEndTime, day: s.assignedDate}, cell, needs: /Start and end time required/.test(timeCell || '')};
    }, ids);
    if(!r.s || r.s.taskTime !== '10:30' || r.s.taskEndTime !== '11:15' || r.s.day !== r.exec) throw new Error(JSON.stringify(r));
    const [y, m, d] = r.exec.split('-');
    if(r.cell !== d + '/' + m + '/' + y + ', 10:30 am' || /5:30/.test(r.cell)) throw new Error('Date of Action: ' + r.cell);
    if(r.needs) throw new Error('still says start and end time required');
    ids.e = r.e;
    return 'sub-task 10:30–11:15 on ' + r.exec + '; Date of Action "' + r.cell + '"';
  });

  await t.step('the DBT\'s time changes → the sub-task follows; a time set by hand on the sub-task stays until then', async () => {
    const r = await t.eval(async ({e}) => {
      const s0 = DB.tasks.find(x=>x.id === 'DST-DBT-' + e + '-EX');
      s0.taskTime = '15:00'; s0.taskEndTime = '15:30'; await save('tasks');
      const be = DB.businessEntries.find(x=>x.id === e);
      be.remarks = 'ZZ touched'; await save('businessEntries'); await new Promise(z=>setTimeout(z, 250));
      DB.tasks = await sget('tasks', []);
      const hand = DB.tasks.find(x=>x.id === 'DST-DBT-' + e + '-EX');
      const kept = hand.taskTime + '-' + hand.taskEndTime;
      be.executionStartTime = '16:00'; be.executionEndTime = '17:00'; await save('businessEntries'); await new Promise(z=>setTimeout(z, 250));
      DB.tasks = await sget('tasks', []);
      const s = DB.tasks.find(x=>x.id === 'DST-DBT-' + e + '-EX');
      return {kept, now: s.taskTime + '-' + s.taskEndTime};
    }, ids);
    if(r.kept !== '15:00-15:30') throw new Error('a hand-set time was overwritten: ' + r.kept);
    if(r.now !== '16:00-17:00') throw new Error('did not follow the DBT: ' + r.now);
    return 'hand-set 15:00–15:30 kept; DBT moved to 16:00–17:00 → sub-task too';
  });

  await t.step('a date saved with no time is not shown as 5:30 am', async () => {
    const r = await t.eval(() => dstActionCell({assignedDate: '2026-12-24'}));
    if(r !== '24/12/2026') throw new Error(r);
    return r;
  });
});
