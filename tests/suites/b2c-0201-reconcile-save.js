/* 02-01-2027 — a save made while BOSS re-reads everything (liveReconcile: after a missed live update) is
   not undone by that re-read. Found as "attendance-reminders / attendance-rules fail only under load": the
   suites saved HR settings while a re-read fetched the older copy, and the older copy won. Synthetic data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  for(const round of [1, 2, 3]){
    await t.step('round ' + round + ': HR settings saved during a re-read keep the change (screen and server)', async () => {
      const r = await t.eval(async (round)=>{
        const mark = 'zz-' + round + '-' + Date.now();
        const p = liveReconcile('test');                          // its fetch goes out first…
        DB.hrConfig = Object.assign({}, DB.hrConfig, {zzMark: mark});   // …then a change is saved while it is out
        await save('hrConfig');
        await p; await new Promise(z=>setTimeout(z, 1500));       // and the queued single-store re-read
        const srv = await sget('hrConfig', {});
        return {mark, screen: DB.hrConfig.zzMark, server: srv.zzMark};
      }, round);
      if(r.screen !== r.mark || r.server !== r.mark) throw new Error(JSON.stringify(r));
      return 'kept';
    });
  }
  await t.step('a re-read still brings in a change someone else saved meanwhile', async () => {
    const r = await t.eval(async ()=>{
      const cur = await sget('hrConfig', {}); cur.zzOther = 'from-elsewhere';
      const res = await fetch('/api/storage/hrConfig', {method: 'PUT', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify({value: JSON.stringify(cur)})});
      await liveReconcile('test'); await new Promise(z=>setTimeout(z, 800));
      return {status: res.status, other: DB.hrConfig.zzOther};
    });
    if(r.other !== 'from-elsewhere') throw new Error(JSON.stringify(r));
    return 'the other change arrived';
  });
});
