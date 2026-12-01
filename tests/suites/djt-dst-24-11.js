/* From FINOWISE_BOSS (01-12-2026), DWT / DJT / DST steps only: the PAN column and
   picker-eye steps belong to features not brought over. */
/* CHANGES 24-11-2026 — DJT CARRY ALL FORWARD, DST SUB-TASK SLOTS, NO DOUBLE ENTRIES.

   1. "7 jobs did not get finished → Carry all forward" did nothing: the count took in DWT slots,
      which could not be carried. Every open job it counts now moves, and the person is told so.
   2. A sub-task has a start and an end time, and with a start time it is booked in DWT and DJT
      on its Date of Action.
   3. A DWT slot that raised a DST task showed twice in DJT and DWT; a double click on Save wrote
      a task (or sub-task, or slot) twice. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const setup = await t.eval(async ()=>{
    window._alerts = []; window.alert = m => window._alerts.push(String(m)); window.confirm = () => true;
    const today = new Date().toISOString().slice(0, 10);
    const y = addInterval(today, -1, 'Days');
    const now = new Date(Date.now() - 86400000 * 3).toISOString();
    DB.workActivities.push(
      {id: 'WA-ZZ1', userId: currentUser, date: y, days: [new Date(y + 'T00:00:00').getDay()], repeatWeekly: false, title: 'ZZ one-off slot', activityType: 'Admin', plannedStart: '10:00', plannedEnd: '11:00', addToDjt: true, status: 'Planned', createdAt: now, sourceType: 'manual'},
      {id: 'WA-ZZ2', userId: currentUser, date: addInterval(y, -14, 'Days'), days: [0,1,2,3,4,5,6], repeatWeekly: true, title: 'ZZ daily slot', activityType: 'Admin', plannedStart: '09:00', plannedEnd: '09:30', addToDjt: true, status: 'Planned', createdAt: now, sourceType: 'manual'});
    await save('workActivities');
    DB.tasks.push({id: 'DST-ZZC1', taskType: 'Other', description: 'ZZ task due yesterday', assignTo: currentUser, assignedBy: currentUser, assignedDate: y, dueDate: y, overallStatus: 'Not Started', urgencyLevel: 'Medium', createdAt: now});
    await save('tasks');
    window._djt = {date: today, userId: currentUser};
    navigate('djt');
    await new Promise(z=>setTimeout(z, 200));
    const bar = (document.querySelector('.djt-carryall') || {}).textContent || '';
    return {today, y, bar};
  });

  await t.step('the carry bar counts what can move — the DST task and both DWT slots', async () => {
    if(!/3 jobs did not get finished/.test(setup.bar)) throw new Error('bar: ' + setup.bar);
    return setup.bar.replace(/\s+/g, ' ').trim();
  });

  await t.step('Carry all forward moves all three, keeps the daily slot repeating, and says so', async () => {
    const r = await t.eval(async ({today, y})=>{
      await djtCarryAll(y, today);
      const ys = djtWork(y, currentUser).filter(w=>!w.done && !w.cancelled).map(w=>w.title);
      const ts = djtWork(today, currentUser).map(w=>w.title);
      const daily = DB.workActivities.find(a=>a.id === 'WA-ZZ2');
      const dayBefore = addInterval(y, -1, 'Days');
      return {ys, ts, msg: window._alerts.slice(-1)[0] || '', task: DB.tasks.find(x=>x.id === 'DST-ZZC1').dueDate,
        skip: daily.skipDates, stillBefore: dwtOccursOn(daily, dayBefore) && !(daily.skipDates || []).includes(dayBefore)};
    }, setup);
    if(r.ys.some(x=>/^ZZ/.test(x))) throw new Error('still open yesterday: ' + r.ys.join(', '));
    const todayZZ = r.ts.filter(x=>/^ZZ/.test(x));
    if(r.task !== setup.today) throw new Error('task due ' + r.task);
    if(todayZZ.filter(x=>x === 'ZZ one-off slot').length !== 1) throw new Error('one-off slot today: ' + todayZZ.join(', '));
    if(todayZZ.filter(x=>x === 'ZZ daily slot').length !== 1) throw new Error('daily slot today should be there once, not copied onto a day it repeats on: ' + todayZZ.join(', '));
    if(!/3 jobs carried forward/.test(r.msg)) throw new Error('message: ' + r.msg);
    if(!r.stillBefore) throw new Error('the daily slot stopped repeating');
    return r.msg.split('\n')[0] + ' · today: ' + todayZZ.join(', ');
  });

  await t.step('a second click on Carry all while it runs does nothing twice', async () => {
    const r = await t.eval(async ({today, y})=>{
      const before = DB.workActivities.length;
      DB.workActivities.push({id: 'WA-ZZ3', userId: currentUser, date: y, days: [new Date(y + 'T00:00:00').getDay()], repeatWeekly: false, title: 'ZZ twice slot', activityType: 'Admin', addToDjt: true, status: 'Planned', createdAt: new Date().toISOString(), sourceType: 'manual'});
      await save('workActivities');
      await Promise.all([djtCarryAll(y, today), djtCarryAll(y, today)]);
      return DB.workActivities.filter(a=>a.title === 'ZZ twice slot' && a.date === today).length;
    }, setup);
    if(r !== 1) throw new Error(r + ' copies');
    return 'one copy';
  });

  await t.step('a sub-task saved with 10:00–11:30 is booked in DWT and DJT on its date', async () => {
    const r = await t.eval(async ({today})=>{
      DB.tasks.push({id: 'DST-ZZP1', taskType: 'Other', description: 'ZZ parent', assignTo: currentUser, assignedBy: currentUser, assignedDate: today, dueDate: addInterval(today, 5, 'Days'), overallStatus: 'Not Started', urgencyLevel: 'Medium', createdAt: new Date().toISOString()});
      await save('tasks');
      openSubTaskModal('DST-ZZP1');
      const labels = [...document.querySelectorAll('#modalBody label, .modal label')].map(l=>l.textContent.trim());
      document.getElementById('f_subDate').value = today;
      document.getElementById('f_subDesc').value = 'ZZ call the CA';
      document.getElementById('f_subTime').value = '11:30';
      document.getElementById('f_subEnd').value = '10:00';
      window._alerts = [];
      await saveSubTaskRow('DST-ZZP1');
      const refused = window._alerts.slice(-1)[0] || '';
      document.getElementById('f_subTime').value = '10:00';
      document.getElementById('f_subEnd').value = '11:30';
      await Promise.all([saveSubTaskRow('DST-ZZP1'), saveSubTaskRow('DST-ZZP1')]);
      const subs = DB.tasks.filter(x=>x.parentTaskId === 'DST-ZZP1' && !x.deletedAt);
      const blk = dwtBlocks(currentUser, weekDates(today)).filter(b=>b.id === 'src-dsts-' + (subs[0] || {}).id);
      const dj = djtWork(today, currentUser).filter(w=>w.title === 'ZZ call the CA');
      return {labels, refused, n: subs.length, sub: subs[0], blk, dj};
    }, setup);
    if(!r.labels.includes('Start Time') || !r.labels.includes('End Time')) throw new Error('labels: ' + r.labels.join(', '));
    if(!/end time must be after/.test(r.refused)) throw new Error('end before start was not refused: ' + r.refused);
    if(r.n !== 1) throw new Error(r.n + ' sub-tasks from a double click');
    if(r.sub.taskTime !== '10:00' || r.sub.taskEndTime !== '11:30') throw new Error('saved ' + r.sub.taskTime + '–' + r.sub.taskEndTime);
    if(r.blk.length !== 1 || r.blk[0].durationMin !== 90 || r.blk[0].plannedStart !== '10:00') throw new Error('DWT: ' + JSON.stringify(r.blk));
    if(r.dj.length !== 1 || r.dj[0].time !== '10:00–11:30') throw new Error('DJT: ' + JSON.stringify(r.dj));
    return 'DWT block 10:00 for 90 min · DJT ' + r.dj[0].time + ' · one sub-task from a double click';
  });

  await t.step('the sub-task table shows Start – End with both pickers', async () => {
    const r = await t.eval(async ()=>{
      navigate('dst', 'DST-ZZP1'); await new Promise(z=>setTimeout(z, 250));
      const sub = DB.tasks.find(x=>x.parentTaskId === 'DST-ZZP1');
      return {head: [...document.querySelectorAll('th')].some(th=>/Start – End/.test(th.textContent)),
        s: (document.getElementById('tt_' + sub.id) || {}).value, e: (document.getElementById('te_' + sub.id) || {}).value};
    });
    if(!r.head || r.s !== '10:00' || r.e !== '11:30') throw new Error(JSON.stringify(r));
    return 'Start – End · ' + r.s + ' – ' + r.e;
  });

  await t.step('a DWT slot that raised a DST task shows once in DJT and once in DWT', async () => {
    const r = await t.eval(async ({today})=>{
      const act = {id: 'WA-ZZD', userId: currentUser, date: today, days: [new Date(today + 'T00:00:00').getDay()], repeatWeekly: false, title: 'ZZ slot with task', activityType: 'Admin', plannedStart: '15:00', plannedEnd: '16:00', addToDjt: true, status: 'Planned', createdAt: new Date().toISOString(), sourceType: 'manual'};
      DB.workActivities.push(act);
      await save('workActivities');
      await dwtCreateServiceTask(act);
      const dj = djtWork(today, currentUser).filter(w=>w.title === 'ZZ slot with task').length;
      const dw = dwtBlocks(currentUser, weekDates(today)).filter(b=>b.title === 'ZZ slot with task' || (b.sourceId === act.dstTaskId)).length;
      return {dj, dw, task: !!act.dstTaskId};
    }, setup);
    if(!r.task) throw new Error('no task raised');
    if(r.dj !== 1 || r.dw !== 1) throw new Error('DJT ' + r.dj + ', DWT ' + r.dw);
    return 'DJT 1 · DWT 1';
  });

  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
