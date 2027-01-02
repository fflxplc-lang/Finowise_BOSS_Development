/* "The learning is recorded but Punch-Out Missing" (23-12-2026). Synthetic data only.
   Cause: a page opened before BOSS was updated has its saves refused as "outdated". The Learning & Growth
   share was kept in the browser and sent after the reload, so it was recorded; the punch-out was not kept
   anywhere and never happened. An attendance write refused that way was also put through as a rule
   refusal — an alert reading "outdated", the punch dropped.
   Now the punch is kept and completed after the reload, at the time it was pressed. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  t.expectConsole(/status of 409/);   // the refusals of the outdated page, on purpose
  const setup = async () => t.eval(async ()=>{
    DB.hrConfig = Object.assign({}, DB.hrConfig, {learningAtPunchOut: true, location: {required: false, note: ''}, weeklyOff: [], holidays: [],
      day: Object.assign({}, (DB.hrConfig || {}).day, {punchInFrom: '00:00', punchOutUntil: '23:59'})});
    window.hrClosedDayWhy = () => ''; window.hrIsSunday = () => false;
  });
  const booted = async () => {
    await t.page.waitForFunction(()=>typeof appBooted !== 'undefined' && appBooted && typeof me === 'function' && me(), null, {timeout: 30000});
    await t.wait(2500);
  };

  await t.step('punched in; BOSS is updated under the open page; Learning & Growth + Punch Out', async () => {
    await setup();
    const r = await t.eval(async ()=>{
      DB.hrAttendance = []; DB.hrLearning = []; await save('hrConfig'); await save('hrAttendance'); await save('hrLearning');
      await hrPunchIn(); document.getElementById('piDone') && document.getElementById('piDone').remove();
      window.__hrReload = () => { window.__reloadAsked = true; };      // the test reloads by itself, below
      window.CRM_BUILD = 'zz-old-build';                                 // what a page opened before the update carries
      await hrPunchOut();
      await new Promise(z=>setTimeout(z, 200));
      hrLgOpen('learning');
      const src = document.getElementById('lgSource'); src.value = 'Team'; src.dispatchEvent(new Event('change'));
      document.querySelector('#lgAsk .lg-star[data-n="3"]').click();
      const rm = document.getElementById('lgRemark'); rm.value = 'ZZ process of how to do e-KYC through CAMS'; rm.dispatchEvent(new Event('input'));
      hrLgSaveEntry();
      await hrLearningSubmit();
      return {pending: hrPunchPendingGet(), reload: !!window.__reloadAsked, form: !!document.getElementById('lgAsk')};
    });
    if(!r.pending || r.pending.kind !== 'out' || !r.pending.at) throw new Error('the punch-out was not kept: ' + JSON.stringify(r));
    if(!r.reload) throw new Error('the page was not reloaded');
    if(r.form) throw new Error('the form was left open');
    return 'refused as outdated: the punch-out pressed at ' + r.pending.at.slice(11, 16) + ' is kept, the page reloads';
  });

  await t.step('after the reload: the learning is on file AND the punch-out is made, at the time it was pressed', async () => {
    const pressed = await t.eval(()=>hrPunchPendingGet().at);
    await t.page.reload({waitUntil: 'domcontentloaded'});
    await booted();
    await setup();
    await t.page.waitForSelector('#poDone', {timeout: 20000});
    const r = await t.eval(async ()=>{
      const a = (await sget('hrAttendance', [])).find(x=>x.userId === me().id && x.date === hrToday());
      const l = (await sget('hrLearning', [])).find(x=>x.userId === me().id && x.date === hrToday());
      return {out: a && a.sessions[0].out, learning: !!l, pending: hrPunchPendingGet(), card: document.getElementById('poDone').innerText,
        resumed: !!document.querySelector('[data-po-resumed]')};
    });
    if(!r.learning) throw new Error('learning not on file');
    if(r.out !== pressed) throw new Error('punch-out ' + r.out + ', pressed ' + pressed);
    if(r.pending) throw new Error('still pending');
    if(!r.resumed) throw new Error('the card does not say it was completed after the reload');
    return 'learning on file, punched out at ' + r.out.slice(11, 16) + ' (as pressed); card says so';
  });

  await t.step('an attendance write from an outdated page is kept, not alerted as "outdated" and dropped', async () => {
    await t.eval(()=>{ document.getElementById('poDone') && document.getElementById('poDone').remove(); });
    t.dialogs.length = 0;
    const r = await t.eval(async ()=>{
      window.__hrReload = () => { window.__reloadAsked = true; };
      window.CRM_BUILD = 'zz-old-build';
      await hrPunchOut();                    // learning already shared today: straight to the punch (a second punch-out)
      const a = (await sget('hrAttendance', [])).find(x=>x.userId === me().id && x.date === hrToday());
      const local = hrAttendanceOf(me().id, hrToday()).sessions[0];
      return {pending: hrPunchPendingGet(), reload: !!window.__reloadAsked, serverOut: a.sessions[0].out, localOut: local.out, hist: (local.outHistory || []).length};
    });
    if(t.dialogs.some(d=>/^outdated$/i.test(d.trim()))) throw new Error('alerted "outdated"');
    if(!r.pending || r.pending.kind !== 'out' || !r.reload) throw new Error(JSON.stringify(r));
    if(r.localOut !== r.serverOut || r.hist) throw new Error('the page shows a punch-out the server does not have: ' + JSON.stringify(r));
    await t.page.reload({waitUntil: 'domcontentloaded'});
    await booted(); await setup();
    await t.page.waitForSelector('#poDone', {timeout: 20000});
    const after = await t.eval(async ()=>{
      const a = (await sget('hrAttendance', [])).find(x=>x.userId === me().id && x.date === hrToday());
      return {out: a.sessions[0].out, hist: (a.sessions[0].outHistory || []).length};
    });
    if(after.out !== r.pending.at || after.hist !== 1) throw new Error(JSON.stringify(after));
    return 'kept and completed after the reload: punch-out moved to ' + after.out.slice(11, 16) + ', the earlier one kept in its history';
  });

  await t.step('a past day left open with its learning shared says when Punch Out was pressed, for the regularization', async () => {
    const r = await t.eval(async ()=>{
      const d = {date: '2026-12-01', rec: {id: 'HRA-ZZ', userId: me().id, date: '2026-12-01', sessions: [{in: '2026-12-01T03:32:00.000Z', out: null}]}};
      DB.hrLearning = hrLearningAll().concat([{id: 'HRL-ZZ', userId: me().id, date: '2026-12-01', at: '2026-12-01T12:41:00.000Z', source: 'Team', impact: 3, remark: 'ZZ'}]);
      const hint = hrOutMissedHintHtml(me().id, d);
      const none = hrOutMissedHintHtml(me().id, {date: '2026-12-01', rec: {sessions: [{in: 'x', out: 'y'}]}});
      DB.hrLearning = hrLearningAll().filter(x=>x.id !== 'HRL-ZZ');
      return {hint, none};
    });
    if(!/Pressed Punch Out at .*Regularize/.test(r.hint) || r.none) throw new Error(JSON.stringify(r));
    return r.hint.replace(/<[^>]+>/g, '').trim();
  });

  await t.step('a kept punch for a day gone by, or another person\'s, is not made', async () => {
    const r = await t.eval(async ()=>{
      const a0 = JSON.stringify((await sget('hrAttendance', [])).find(x=>x.userId === me().id && x.date === hrToday()));
      localStorage.setItem(HR_PUNCH_PENDING, JSON.stringify({userId: me().id, date: '2026-01-02', kind: 'out', at: '2026-01-02T12:30:00.000Z'}));
      await hrPunchResume();
      const gone = hrPunchPendingGet();
      localStorage.setItem(HR_PUNCH_PENDING, JSON.stringify({userId: 'USR-ZZ-OTHER', date: hrToday(), kind: 'out', at: new Date().toISOString()}));
      await hrPunchResume();
      const other = hrPunchPendingGet();
      hrPunchPendingClear();
      const a1 = JSON.stringify((await sget('hrAttendance', [])).find(x=>x.userId === me().id && x.date === hrToday()));
      return {gone, other: !!other, same: a0 === a1};
    });
    if(r.gone || !r.other || !r.same) throw new Error(JSON.stringify(r));
    return 'yesterday\'s dropped; another person\'s left for them; attendance untouched';
  });
});
