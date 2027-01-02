/* 02-01-2027 — Punch Out punches out directly (no Learning & Growth form). Learning & Growth is added, if
   wanted, from the DJT (Today) or the HR page, and saving it does not punch. Synthetic data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const setup = () => t.eval(async ()=>{
    DB.hrConfig = Object.assign({}, DB.hrConfig, {location: {required: false, note: ''}, weeklyOff: [], holidays: [],
      day: Object.assign({}, (DB.hrConfig || {}).day, {punchInFrom: '00:00', punchOutUntil: '23:59'})});
    window.hrClosedDayWhy = () => ''; window.hrIsSunday = () => false;
    DB.hrAttendance = []; await save('hrConfig'); await save('hrAttendance');
    await hrPunchIn(); document.getElementById('piDone') && document.getElementById('piDone').remove();
  });
  const day = () => t.eval(async ()=>{ const a = (await sget('hrAttendance', [])).find(r=>r.userId === me().id && r.date === hrToday());
    return {sessions: a ? a.sessions.length : 0, out: !!(a && a.sessions.every(s=>s.out)), form: !!document.getElementById('lgAsk'), shared: !!hrLearningOf(me().id, hrToday())}; });
  await t.step('clicking Punch Out on the page punches out at once — no form, and it is on the server', async () => {
    await setup();
    await t.eval(()=>{ navigate('dashboard'); });
    await t.wait(400);
    const btn = await t.eval(()=>{ const b = [...document.querySelectorAll('button')].find(x=>/Punch Out/.test(x.textContent) && x.offsetParent); if(b) b.id = b.id || 'zzPunchOutBtn'; return b ? b.id : ''; });
    if(!btn) throw new Error('no Punch Out button on the page');
    await t.page.click('#' + btn);
    await t.page.waitForSelector('#poDone', {timeout: 15000});
    const r = await day();
    if(!r.out || r.form || r.shared) throw new Error(JSON.stringify(r));
    return 'punched out (' + r.sessions + ' session), no Learning form';
  });
  await t.step('punching in and out again the same day also goes straight through', async () => {
    await t.eval(async ()=>{ document.getElementById('poDone') && document.getElementById('poDone').remove();
      await hrPunchIn(); document.getElementById('piDone') && document.getElementById('piDone').remove(); await hrPunchOut(); await new Promise(z=>setTimeout(z, 800)); });
    const r = await day();
    if(!r.out || r.form) throw new Error(JSON.stringify(r));
    return r.sessions + ' sessions, all out';
  });
  await t.step('DJT › Today has + Add Learning & Growth; saving it does not punch, and the DJT shows it', async () => {
    await setup();
    await t.eval(async ()=>{ DB.hrLearning = hrLearningAll().filter(x=>!(x.userId === me().id && x.date === hrToday())); window._djt = null; navigate('djt'); await new Promise(z=>setTimeout(z, 500)); });
    await t.page.waitForSelector('#djtAddLearning');
    if(process.env.LG_SHOT) await (await t.page.$('#djtLearningToday')).screenshot({path: process.env.LG_SHOT.replace('.png', '-djt.png')});
    await t.page.click('#djtAddLearning');
    await t.page.waitForSelector('#lgAsk');
    const txt = await t.eval(()=>({skip: !!document.getElementById('lgSkip'), btn: document.getElementById('lgSubmit').textContent}));
    if(txt.skip || txt.btn !== 'Save') throw new Error('form buttons: ' + JSON.stringify(txt));
    await t.page.click('#lgAsk .lg-pick[data-type="learning"]');
    await t.page.selectOption('#lgSource', 'Team');
    await t.page.click('#lgAsk .lg-star[data-n="4"]');
    await t.page.fill('#lgRemark', 'ZZ learned the new DJT learning button');
    await t.page.click('#lgSaveEntry');
    if(process.env.LG_SHOT) await (await t.page.$('#lgAsk .lg-card')).screenshot({path: process.env.LG_SHOT});
    await t.page.click('#lgSubmit');
    await t.page.waitForSelector('#djtLearningToday .djt-reflect-val', {timeout: 15000});
    await t.wait(500);
    const r = await t.eval(async ()=>{ const l = hrLearningOf(me().id, hrToday()); const srv = (await sget('hrLearning', [])).some(x=>l && x.id === l.id);
      const a = hrAttendanceOf(me().id, hrToday());
      return {l: l && {impact: l.impact, source: l.source}, srv, out: a.sessions.some(s=>s.out), djt: (document.getElementById('djtLearningToday') || {}).innerText || '', form: !!document.getElementById('lgAsk')}; });
    if(!r.l || r.l.impact !== 4 || !r.srv) throw new Error('not saved: ' + JSON.stringify(r));
    if(r.out) throw new Error('saving the learning punched out');
    if(r.form || !/new DJT learning button/.test(r.djt) || !/Edit/.test(r.djt)) throw new Error('DJT: ' + r.djt);
    return 'saved (4★, Team), still punched in, shown on the DJT with Edit';
  });
  await t.step('Punch Out after a share still punches out directly', async () => {
    await t.eval(async ()=>{ await hrPunchOut(); await new Promise(z=>setTimeout(z, 800)); });
    const r = await day();
    if(!r.out || r.form || !r.shared) throw new Error(JSON.stringify(r));
    return 'out';
  });
});
