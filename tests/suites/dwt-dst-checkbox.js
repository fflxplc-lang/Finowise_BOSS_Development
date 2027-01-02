/* DWT SLOT: "ADD TO DAILY SERVICE TRACKER".
   29-12-2026 (later): asked — "I don't create DST tasks from here." A slot can no longer raise a service task: the box
   is disabled on a slot with no live task, and saving with it forced on raises nothing. A slot already linked to a
   task (from before) keeps the box ticked and editable, so unticking still cancels that task (kept, not deleted)
   unless work on it has begun. Synthetic data only (ZZ). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  const day = await t.eval(() => localDateKey());
  let id;
  const openSlot = () => t.eval(async ([day, id]) => { dwtPointAt(day); navigate('dwt'); openDwtSlotEditor(day, '13:00', id); await new Promise(z => setTimeout(z, 100));
    const b = document.getElementById('f_slotDst'); const n = document.getElementById('dwtDstNote');
    return {checked: b.checked, disabled: b.disabled, note: n ? n.textContent : ''}; }, [day, id]);

  await t.step('a new slot: the box is disabled, and even forced on, saving raises no service task', async () => {
    const r = await t.eval(async day => {
      dwtPointAt(day); navigate('dwt'); openDwtSlotEditor(day, '13:00');
      const b = document.getElementById('f_slotDst');
      const disabled = b.disabled, note = (document.getElementById('dwtDstNote') || {}).textContent || '';
      if(!window._dwtSlot.category) window._dwtSlot.category = (cfgList('dwt.categories')[0] || {}).id || 'client';
      document.getElementById('f_slotLabel').value = 'ZZ working on kyc';
      document.getElementById('f_slotFrom').value = '13:00'; document.getElementById('f_slotTo').value = '14:00';
      b.disabled = false; b.checked = true;
      const before = DB.tasks.length;
      await dwtSaveSlotNow();
      const a = DB.workActivities.filter(x => x.title === 'ZZ working on kyc').slice(-1)[0];
      return {disabled, note, id: a && a.id, link: a && a.dstTaskId, made: DB.tasks.length - before};
    }, day);
    if(!r.disabled || !/not created from DWT/.test(r.note)) throw new Error(JSON.stringify(r));
    if(!r.id || r.link || r.made) throw new Error('a task was raised: ' + JSON.stringify(r));
    id = r.id;
    const o = await openSlot();
    if(o.checked || !o.disabled) throw new Error(JSON.stringify(o));
    return 'disabled; ' + r.note;
  });

  await t.step('a slot linked to a task from before: ticked and editable; unticked, the task is cancelled (kept) and the box disabled', async () => {
    await t.eval(async id => { await dwtCreateServiceTask(DB.workActivities.find(x => x.id === id)); }, id);
    const o = await openSlot();
    if(!o.checked || o.disabled || !/Untick to cancel/.test(o.note)) throw new Error(JSON.stringify(o));
    const r = await t.eval(async id => {
      const tid = DB.workActivities.find(x => x.id === id).dstTaskId;
      document.getElementById('f_slotDst').checked = false;
      await dwtSaveSlotNow();
      const tk = DB.tasks.find(x => x.id === tid);
      return {status: tk && tk.overallStatus, kept: !!tk && !tk.deletedAt, reason: tk && tk.cancelReason, link: DB.workActivities.find(x => x.id === id).dstTaskId};
    }, id);
    if(r.status !== 'Cancelled' || !r.kept || !r.reason || r.link) throw new Error(JSON.stringify(r));
    const o2 = await openSlot();
    if(o2.checked || !o2.disabled) throw new Error(JSON.stringify(o2));
    return 'cancelled, slot unlinked, box disabled';
  });

  await t.step('a linked task already In Progress is not cancelled by unticking', async () => {
    const r = await t.eval(async id => {
      const a = DB.workActivities.find(x => x.id === id);
      await dwtCreateServiceTask(a);
      const tk = DB.tasks.find(x => x.id === a.dstTaskId);
      tk.overallStatus = 'In Progress'; await save('tasks');
      dwtPointAt(localDateKey()); openDwtSlotEditor(localDateKey(), '13:00', id); await new Promise(z => setTimeout(z, 100));
      document.getElementById('f_slotDst').checked = false; await dwtSaveSlotNow();
      return {status: tk.overallStatus, link: DB.workActivities.find(x => x.id === id).dstTaskId === tk.id};
    }, id);
    if(r.status !== 'In Progress' || !r.link) throw new Error(JSON.stringify(r));
    if(!t.dialogs.some(d => /already In Progress/.test(d))) throw new Error('not told');
    return 'left In Progress and linked; told to change it in the DST';
  });

  await t.step('tidy up', async () => {
    await t.eval(async () => {
      const ids = DB.workActivities.filter(x => x.title === 'ZZ working on kyc').map(x => x.id);
      DB.tasks = DB.tasks.filter(x => ids.indexOf(x.sourceId) < 0); await save('tasks');
      DB.workActivities = DB.workActivities.filter(x => ids.indexOf(x.id) < 0); await save('workActivities');
    });
    return 'done';
  });
});
