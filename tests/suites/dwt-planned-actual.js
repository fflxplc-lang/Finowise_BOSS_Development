/* DWT: PLANNED AND ACTUAL ON ONE WEEK.

   The week had two tabs, Planned and Actual, showing the same blocks two
   ways. Now there is one view:
     · every block is the plan, at its planned time;
     · what happened is on the same block — ✓ and green when done, "Missed"
       when its time has gone by undone, the actual time inside it when it
       differed, and a thin green bar beside it for when it really ran;
     · ✓ on a block marks it done as planned;
     · a click opens one dialog that records what happened, with Edit plan
       beside it for changing the plan;
     · a line above the week counts planned, done and missed, and hours
       planned against hours done. */
const {suite} = require('../lib/harness');

suite(async t => {
  let y = '';
  await t.step('three slots yesterday, nothing recorded yet', async () => {
    y = await t.eval(async () => {
      const d = new Date(); d.setDate(d.getDate() - 1); const y = localDateKey(d), now = new Date().toISOString();
      const mk = (id, title, s, e) => ({id, userId: currentUser, date: y, days: [new Date(y + 'T00:00:00').getDay()], repeatWeekly: false, title,
        activityType: 'Admin', plannedStart: s, plannedEnd: e, status: 'Planned', createdAt: now, sourceType: 'manual'});
      DB.workActivities = (DB.workActivities || []).filter(a => !/^WA-ZZPA/.test(a.id)).concat([
        mk('WA-ZZPA1', 'ZZ missed slot', '10:00', '11:00'), mk('WA-ZZPA2', 'ZZ recorded slot', '12:00', '13:00'), mk('WA-ZZPA3', 'ZZ quick slot', '15:00', '15:30')]);
      await save('workActivities');
      window._dwt = {weekStart: weekStartOf(y), userId: currentUser, panel: 'week'};
      navigate('dwt'); await new Promise(r => setTimeout(r, 250));
      return y;
    });
    return 'slots on ' + y;
  });

  const block = (id) => t.eval((id) => { const el = document.querySelector('.dwt-block[data-block="' + id + '"]');
    return el ? {state: el.dataset.state, text: el.innerText.replace(/\s+/g, ' '), done: el.classList.contains('dwt-done'), missed: el.classList.contains('dwt-missed')} : null; }, id);

  await t.step('one view: no Planned / Actual tabs, a key and a summary instead', async () => {
    const r = await t.eval(() => ({tabs: [...document.querySelectorAll('.pill-tabs button')].map(b => b.textContent.trim()).filter(x => /^(Planned|Actual)$/.test(x)),
      key: (document.getElementById('dwtStatusKey') || {}).innerText || '', sum: (document.getElementById('dwtSummary') || {}).innerText || ''}));
    if(r.tabs.length || !/Planned/.test(r.key) || !/Done/.test(r.key) || !/Missed/.test(r.key) || !/Actual time/.test(r.key)) throw new Error(JSON.stringify(r));
    if(!/3\s*planned/.test(r.sum) || !/0\s*done/.test(r.sum) || !/3\s*missed/.test(r.sum)) throw new Error('summary: ' + r.sum);
    return 'key: ' + r.key.replace(/\s+/g, ' ') + ' · ' + r.sum.replace(/\s+/g, ' ').slice(0, 60);
  });

  await t.step('a slot whose time has passed undone says Missed', async () => {
    const b = await block('WA-ZZPA1');
    if(!b || !b.missed || b.state !== 'missed' || !/Missed/.test(b.text)) throw new Error(JSON.stringify(b));
    return b.text;
  });

  await t.step('✓ on a block marks it done as planned, on the same week', async () => {
    await t.eval(() => document.querySelector('.dwt-block[data-block="WA-ZZPA3"] .dwt-quickdone').click());
    await t.wait(400);
    const b = await block('WA-ZZPA3');
    const rec = await t.eval(() => { const a = DB.workActivities.find(x => x.id === 'WA-ZZPA3'); return {status: a.status, on: a.completedOn}; });
    if(!b || !b.done || b.state !== 'done' || !/✓/.test(b.text) || rec.status !== 'Completed' || rec.on !== y) throw new Error(JSON.stringify({b, rec}));
    return 'done, green, ✓ — ' + b.text;
  });

  await t.step('a click opens one dialog for both: what happened, and Edit plan', async () => {
    await t.eval(() => document.querySelector('.dwt-block[data-block="WA-ZZPA2"]').click());
    await t.page.waitForSelector('#dwtEditPlanBtn', {timeout: 5000});
    const head = await t.eval(() => (document.querySelector('.modal-head h3') || {}).textContent || '');
    await t.eval(() => { document.getElementById('f_acStart').value = '12:15'; document.getElementById('f_acEnd').value = '13:30'; document.getElementById('f_acNotes').value = 'ZZ ran over'; });
    await t.eval(() => dwtSaveActual(true));
    await t.wait(400);
    const b = await block('WA-ZZPA2');
    const bar = await t.eval(() => { const el = document.querySelector('.dwt-actualbar[data-actual="WA-ZZPA2"]'); return el ? {h: el.offsetHeight, top: el.offsetTop} : null; });
    const planBlock = await t.eval(() => { const el = document.querySelector('.dwt-block[data-block="WA-ZZPA2"]'); return {h: el.offsetHeight, top: el.offsetTop}; });
    if(!/planned & actual/.test(head) || !b || !b.done || !/Actual 12:15–13:30/.test(b.text) || !/12:00–13:00/.test(b.text)) throw new Error(JSON.stringify({head, b}));
    if(!bar || !(bar.top > planBlock.top) || !(bar.h > planBlock.h)) throw new Error('actual bar: ' + JSON.stringify({bar, planBlock}));
    return 'block keeps 12:00–13:00 and reads “Actual 12:15–13:30”; the green bar starts lower and runs longer';
  });

  await t.step('Edit plan in the dialog opens the slot editor; the summary adds up', async () => {
    await t.eval(() => document.querySelector('.dwt-block[data-block="WA-ZZPA1"]').click());
    await t.page.waitForSelector('#dwtEditPlanBtn', {timeout: 5000});
    await t.page.click('#dwtEditPlanBtn');
    await t.wait(300);
    const editor = await t.eval(() => (document.querySelector('.modal-head h3') || {}).textContent || '');
    await t.eval(() => closeModal());
    const sum = await t.eval(() => document.getElementById('dwtSummary').innerText.replace(/\s+/g, ' '));
    if(/actual/.test(editor) || !editor || !/2\s*done/.test(sum) || !/1\s*missed/.test(sum)) throw new Error(JSON.stringify({editor, sum}));
    return 'editor “' + editor.trim().slice(0, 40) + '”; ' + sum.slice(0, 70);
  });

  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'no page errors'; });
});
