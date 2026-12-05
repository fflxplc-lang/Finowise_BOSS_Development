/* From FINOWISE_BOSS (01-12-2026): the DST column filters. Its RMS de-duplication steps belong
   to a feature not brought over. */
/* ONE REVIEW PER CLIENT, TYPE AND DATE; A FILTER UNDER EVERY DST HEADING (19-11-2026). */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  const srv = key => t.eval(async key=>JSON.parse((await (await fetch('/api/storage/' + key, {headers: apiHeaders()})).json()).value || '[]'), key);
  let ids;

  t.section('RMS — the same review on file several times is one review');

  await t.step('tasks of every kind', async () => {
    await t.eval(async ()=>{
      const today = new Date().toISOString().slice(0, 10), past = '2026-01-05';
      const c = DB.clients[0];
      const mk = (o)=>Object.assign({id: uid('DST'), taskType: 'ZZ Task', assignTo: currentUser, assignedBy: currentUser, assignedDate: today, dueDate: today, urgencyLevel: 'Medium', overallStatus: 'Assigned'}, o);
      const other = DB.team.find(x=>x.id !== currentUser && !x.deletedAt) || {id: currentUser};
      DB.tasks.push(mk({taskType: 'ZZ Nominee Update', description: 'zz update nominee in icici', clientId: c && c.id, urgencyLevel: 'High', overallStatus: 'In Progress'}),
        mk({taskType: 'ZZ Redemption Request', description: 'zz redeem 3 lakh', dueDate: past, urgencyLevel: 'Critical'}),
        mk({taskType: 'ZZ Query Resolution', overallStatus: 'Completed', taskTime: '16:00', assignTo: other.id}),
        mk({taskType: 'ZZ Statement', dueDate: ''}));
      /* on screen only: the server's own task rules (no past or missing due
         date) are not what this is about, and the filters read the screen */
      window._dstCol = {}; window._dstScope = 'all'; window._dstStatus = ''; window._dstDate = null;
      navigate('dst'); await new Promise(z=>setTimeout(z, 300));
    });
    return 'four ZZ tasks';
  });

  const rows = () => t.eval(()=>[...document.querySelectorAll('#dstTable tbody tr')].map(r=>r.innerText).filter(x=>/ZZ /.test(x)).map(x=>x.split('\n')[0].trim()));

  await t.step('every heading has its filter', async () => {
    const n = await t.eval(()=>[...document.querySelectorAll('#dstTable .dst-colf-row th')].filter(th=>th.querySelector('select, input[type=search]')).length);
    /* no Task Time column: a main task has no time of its own (FINOWISE_BOSS 03-12-2026) */
    if(n !== 9) throw new Error(n + ' columns with a filter');
    return '9 filters, one per column';
  });

  await t.step('typing in Task filters as you type, and the box keeps its focus', async () => {
    await t.page.click('#dstCol_task');
    await t.page.keyboard.type('redeem', {delay: 30});
    await t.wait(600);
    const r = await rows(), focus = await t.eval(()=>document.activeElement && document.activeElement.id);
    if(r.length !== 1 || !/Redemption/.test(r[0]) || focus !== 'dstCol_task') throw new Error(JSON.stringify({r, focus}));
    await t.eval(()=>{ window._dstCol = {}; render(); });
    return 'one row: ' + r[0];
  });

  await t.step('Status, Urgency and Due each narrow the list; together they combine; Clear brings everything back', async () => {
    const pick = async (k, v) => { await t.page.selectOption('#dstCol_' + k, v); await t.page.keyboard.press('Escape'); await t.wait(250); return rows(); };
    const status = await pick('status', 'Completed');
    await t.eval(()=>{ window._dstCol = {}; render(); });
    const urg = await pick('urg', 'Critical');
    await t.eval(()=>{ window._dstCol = {}; render(); });
    const overdue = await pick('due', 'overdue');
    await t.eval(()=>{ window._dstCol = {}; render(); });
    const nodue = await pick('due', 'none');
    await t.eval(()=>{ window._dstCol = {}; render(); });
    await pick('urg', 'Critical');
    const both = await pick('status', 'Completed');
    await t.eval(()=>document.getElementById('dstColClear').click()); await t.wait(250);
    const all = await rows();
    const bad = [];
    if(status.length !== 1 || !/Query/.test(status[0])) bad.push('status ' + status);
    if(urg.length !== 1 || !/Redemption/.test(urg[0])) bad.push('urgency ' + urg);
    if(overdue.length !== 1 || !/Redemption/.test(overdue[0])) bad.push('overdue ' + overdue);
    if(nodue.length !== 1 || !/Statement/.test(nodue[0])) bad.push('no due ' + nodue);
    if(both.length !== 0) bad.push('combined ' + both);
    if(all.length !== 4) bad.push('after clear ' + all.length);
    if(bad.length) throw new Error(bad.join(' | '));
    return 'Completed → Query; Critical → Redemption; Overdue → Redemption; No due date → Statement; Critical + Completed → none; cleared → all 4';
  });

  await t.step('nothing went wrong on the page', async () => {
    if(t.errors.length) throw new Error(t.errors.join(' | '));
    return 'no page errors';
  });
});
