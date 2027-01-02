/* 02-01-2027 — Create / Edit DST: a Product / Area that was picked is not blanked by a redraw of the page
   (a live update, the draft check, a sub-task row added), nor is the Task Type it filled in. Clone copies it.
   Synthetic ZZ data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const state = () => t.eval(()=>({a: (document.getElementById('f_productArea') || {}).value, t: (document.getElementById('f_taskType') || {}).value,
    d: (document.getElementById('f_description') || {}).value, shown: ((document.querySelector('#pickwrap_f_productArea') || {}).textContent || '')}));
  let area, task;
  await t.step('Create DST: pick a Product / Area with the picker, then a Task Type', async () => {
    await t.eval(async ()=>{ openDSTCreateForm(); await new Promise(z=>setTimeout(z, 500)); });
    area = await t.eval(()=>opsAreas()[1] || opsAreas()[0]);
    if(!area) throw new Error('no areas set up');
    await t.page.click('#pickwrap_f_productArea');
    await t.page.click('.pick-list.open .pick-row >> text="' + area + '"');
    await t.wait(300);
    task = await t.eval(()=>{ const s = document.getElementById('f_taskType'); s.value = s.options[1].value; s.dispatchEvent(new Event('change', {bubbles: true}));
      const d = document.getElementById('f_description'); d.value = 'ZZ area keep'; return s.value; });
    const r = await state();
    if(r.a !== area || r.t !== task) throw new Error(JSON.stringify(r));
    return area + ' → ' + task;
  });
  await t.step('a redraw of the page (as a live update does) keeps the area, the task type and the description', async () => {
    await t.eval(async ()=>{ render(); await new Promise(z=>setTimeout(z, 300)); render(); await new Promise(z=>setTimeout(z, 300)); });
    const r = await state();
    if(r.a !== area || r.t !== task || r.d !== 'ZZ area keep' || r.shown.indexOf(area) < 0) throw new Error(JSON.stringify(r));
    return 'still ' + r.a + ' / ' + r.t;
  });
  await t.step('adding a Sub Task row keeps them too; Save stores the area', async () => {
    await t.eval(async ()=>{ addPendingSubTaskRow(); await new Promise(z=>setTimeout(z, 400)); });
    const r = await state();
    if(r.a !== area || r.t !== task) throw new Error('after a row: ' + JSON.stringify(r));
    const saved = await t.eval(async (area)=>{
      document.querySelectorAll('[id^="pend_desc_"]').forEach(e=>e.value = 'ZZ sub');
      document.querySelectorAll('[id^="pend_time_"]').forEach(e=>e.value = '10:00'); document.querySelectorAll('[id^="pend_end_"]').forEach(e=>e.value = '11:00');
      const at = document.getElementById('f_assignTo'); if(at && !at.value){ at.value = currentUser; }
      const dd = document.getElementById('f_dueDate'); if(dd && !dd.value) dd.value = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
      const os = document.getElementById('f_overallStatus'); if(os && !os.value){ const o = os.options ? [...os.options].map(x=>x.value).filter(Boolean) : []; os.value = o.indexOf('Not Started') >= 0 ? 'Not Started' : (o[0] || 'Not Started'); }
      const n = DB.tasks.length; const said = []; const was = window.alert; window.alert = m=>said.push(String(m));
      await saveTaskForm('new', false); await new Promise(z=>setTimeout(z, 600)); window.alert = was;
      const tk = DB.tasks.slice(n).find(x=>x.description === 'ZZ area keep');
      return tk ? {id: tk.id, area: tk.productArea, type: tk.taskType} : {n: DB.tasks.length - n, view: currentView + '/' + dstDetailId, said};
    }, area);
    if(saved.area !== area || saved.type !== task) throw new Error(JSON.stringify(saved));
    t.savedId = saved.id;
    return 'saved with ' + saved.area;
  });
  await t.step('Edit DST: a changed area survives a redraw; Clone carries the area', async () => {
    const other = await t.eval(async (id)=>{ navigate('dst', 'edit:' + id); await new Promise(z=>setTimeout(z, 500));
      const s = document.getElementById('f_productArea'), o = opsAreas().find(x=>x !== s.value); s.value = o; s.dispatchEvent(new Event('change', {bubbles: true}));
      await new Promise(z=>setTimeout(z, 200)); render(); await new Promise(z=>setTimeout(z, 300)); return o; }, t.savedId);
    const r = await state();
    if(r.a !== other) throw new Error('edit redraw: ' + JSON.stringify(r) + ' wanted ' + other);
    const c = await t.eval(async (id)=>{ openDSTClone(id); await new Promise(z=>setTimeout(z, 500)); return {a: document.getElementById('f_productArea').value, t: document.getElementById('f_taskType').value}; }, t.savedId);
    if(c.a !== area || c.t !== task) throw new Error('clone: ' + JSON.stringify(c));
    const leftEdit = await t.eval(async (id)=>{ navigate('dst'); await new Promise(z=>setTimeout(z, 300)); navigate('dst', 'edit:' + id); await new Promise(z=>setTimeout(z, 400)); return document.getElementById('f_productArea').value; }, t.savedId);
    if(leftEdit !== area) throw new Error('an abandoned edit came back: ' + leftEdit);
    return 'edit kept ' + other + ' through a redraw; clone ' + c.a + '; reopening shows the saved ' + leftEdit;
  });
});
