/* 31-12-2026 — Setup › Users › Sign-out & Re-onboarding (public/reonboard.js, server.js reonboardSignsOut /
   reonboardApply). Everyone not ticked is signed out once at the chosen moment and put back on the first
   sign-in onboarding; what is on file is shown filled in; those ticked stay signed in and are not asked.
   Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const base = t.base;
  let ids;
  const wait = ms => new Promise(z=>setTimeout(z, ms));
  await t.step('three team members with accounts: Arjun (part of a profile, no joining date), Kiran (to stay signed in), Meera', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE) || 'Executive';
      const mk = (name, extra)=>Object.assign({id: uid('USR'), name, email: name.toLowerCase().split(' ')[0] + '.zz3112r@finowise.test', role, status: 'Active',
        adminFlags: {}, createdAt: now, documents: [], notes: [], branch: 'Varanasi', scope: 'own'}, extra);
      const arjun = mk('Arjun ZZ', {phone: '9876500011', city: 'Varanasi', onboardingDoneAt: '2026-12-20T10:00:00.000Z'});
      const kiran = mk('Kiran ZZ', {dateOfJoining: '2024-04-01', probationMonths: 6});
      const meera = mk('Meera ZZ', {dateOfJoining: '2025-02-10', probationMonths: 3});
      DB.team.push(arjun, kiran, meera); await save('team');
      const pw = {};
      for(const m of [arjun, kiran, meera]){
        const r = await syncMemberAccount(m); if(!r.ok) throw new Error(r.message);
        pw[m.id] = (await (await fetch('/api/users/' + encodeURIComponent(m.id) + '/password', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: '{}'})).json()).password;
      }
      return {arjun: arjun.id, kiran: kiran.id, meera: meera.id, emails: {[arjun.id]: arjun.email, [kiran.id]: kiran.email, [meera.id]: meera.email}, pw, admin: currentUser};
    });
    return 'Arjun · Kiran · Meera';
  });
  const cookies = {};
  async function signIn(who, fresh){
    if(cookies[who] && !fresh) return cookies[who];
    const pw = ids.pwOwn && ids.pwOwn[who] || ids.pw[who];
    const r = await fetch(base + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'email=' + encodeURIComponent(ids.emails[who]) + '&password=' + encodeURIComponent(pw)});
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    if(!cookie) throw new Error('could not sign in (' + r.status + ')');
    if(!ids.pwOwn || !ids.pwOwn[who]){
      const own = 'Zz-' + who.slice(-6) + '-passw0rd!';
      await fetch(base + '/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify({password: own, confirm: own})});
      ids.pwOwn = Object.assign(ids.pwOwn || {}, {[who]: own});
    }
    return (cookies[who] = cookie);
  }
  const check = async who => (await fetch(base + '/api/session-check', {headers: {Cookie: cookies[who]}})).status;
  await t.step('all three signed in; a sign-out set for later changes nothing yet', async () => {
    for(const w of [ids.arjun, ids.kiran, ids.meera]) await signIn(w);
    await t.eval(async (I)=>{
      const later = new Date(Date.now() + 3 * 3600e3);
      const p = n => String(n).padStart(2, '0');
      const ok = await reonSchedule({date: later.getFullYear() + '-' + p(later.getMonth() + 1) + '-' + p(later.getDate()), time: p(later.getHours()) + ':' + p(later.getMinutes()), keep: [I.admin, I.kiran]});
      if(!ok) throw new Error('not scheduled');
    }, ids);
    await wait(1500);
    const s = [await check(ids.arjun), await check(ids.kiran), await check(ids.meera)];
    if(s.some(x=>x !== 200)) throw new Error('signed out before the time: ' + s);
    const st = await t.eval(()=>({c: DB.config.reonboard, html: (navigate('settings', 'reonboard'), document.getElementById('content').innerText)}));
    if(!/Set for/.test(st.html)) throw new Error('the scheduled state is not shown: ' + st.html.slice(0, 300));
    return 'scheduled; all three still signed in';
  });
  /* (01-01-2027) "sign out working stay sign in": Meera and Kiran have BOSS open in their own browser when the moment
     comes. Meera's page must go to the sign-in page by itself; Kiran's stays. */
  const open = {};
  await t.step('Meera and Kiran have BOSS open in their own browsers', async () => {
    const browser = t.page.context().browser();
    for(const w of [ids.meera, ids.kiran]){
      const [name, ...v] = cookies[w].split('=');
      const ctx = await browser.newContext();
      await ctx.addCookies([{name, value: v.join('='), url: base}]);
      const pg = await ctx.newPage();
      await pg.goto(base + '/', {waitUntil: 'domcontentloaded'});
      await pg.waitForFunction(()=>typeof DB !== 'undefined' && DB.config && DB.config.reonboard && typeof navigate === 'function', null, {timeout: 60000});
      open[w] = {ctx, pg};
    }
    return 'both pages open on ' + new URL(open[ids.meera].pg.url()).pathname;
  });
  await t.step('the moment comes: Arjun and Meera signed out (once), Kiran stays; both put back on onboarding', async () => {
    await t.eval(async ()=>{ DB.config.reonboard.at = new Date(Date.now() - 1000).toISOString(); await save('config'); });
    let team;
    for(let i = 0; i < 45; i++){
      await wait(1000);
      team = await t.eval(async ()=>JSON.parse((await (await fetch('/api/storage/team', {headers: apiHeaders()})).json()).value || '[]'));
      if((team.find(x=>x.id === ids.arjun) || {}).onboardingPending) break;
    }
    const g = id => team.find(x=>x.id === id) || {};
    const a = g(ids.arjun), k = g(ids.kiran), m = g(ids.meera);
    if(!a.onboardingPending || a.onboardingDoneAt || !a.reonboardRound || a.onboardingPrevDoneAt !== '2026-12-20T10:00:00.000Z') throw new Error('Arjun not put back: ' + JSON.stringify(a));
    if(!m.onboardingPending) throw new Error('Meera not put back');
    if(k.onboardingPending || k.reonboardRound) throw new Error('Kiran was asked');
    const s = {arjun: await check(ids.arjun), kiran: await check(ids.kiran), meera: await check(ids.meera)};
    if(s.arjun !== 401 || s.meera !== 401 || s.kiran !== 200) throw new Error('sessions: ' + JSON.stringify(s));
    await signIn(ids.arjun, true);
    const again = await check(ids.arjun);
    if(again !== 200) throw new Error('Arjun\'s new sign-in was ended too: ' + again);
    const page = await t.eval(()=>document.body.innerText.length > 0);
    /* the open pages: Meera's goes to sign-in by itself, Kiran's stays */
    let mUrl = '';
    for(let i = 0; i < 40; i++){ mUrl = open[ids.meera].pg.url(); if(/\/login/.test(mUrl)) break; await wait(1000); }
    if(!/\/login/.test(mUrl)) throw new Error('Meera\'s open page stayed on ' + mUrl);
    const kUrl = open[ids.kiran].pg.url(), kGone = await open[ids.kiran].pg.evaluate(()=>!!window._reonGone).catch(()=>true);
    if(/\/login/.test(kUrl) || kGone) throw new Error('Kiran\'s page was signed out: ' + kUrl);
    for(const w in open) await open[w].ctx.close();
    return 'Arjun 401 · Meera 401 · Kiran 200 · Arjun signs in again: 200 (one time) · this admin page still works: ' + page + ' · Meera\'s open page went to sign-in by itself, Kiran\'s stayed';
  });
  await t.step('Arjun\'s onboarding form: what is on file is filled in, the missing details are named, then the joining date', async () => {
    const r = await t.eval(async (I)=>{
      const fresh = JSON.parse((await (await fetch('/api/storage/team', {headers: apiHeaders()})).json()).value || '[]');
      const a = DB.team.find(x=>x.id === I.arjun); Object.assign(a, fresh.find(x=>x.id === I.arjun));
      const was = currentUser; currentUser = I.arjun;
      try {
        const needed = hrOnbNeeded();
        hrOpenOnboarding(1);
        const mob = document.querySelector('#hrOnbForm #f_phone');
        const note = (document.querySelector('.hr-reonb-note') || {}).innerText || '';
        closeModal();
        hrOpenOnboardingDoj();
        const doj = document.getElementById('f_onbDoj');
        const out = {needed, mobile: mob ? mob.value : null, note, dojBlank: doj && !doj.value && !doj.readOnly};
        closeModal();
        return out;
      } finally { currentUser = was; }
    }, ids);
    if(!r.needed) throw new Error('the form would not open for Arjun');
    if(r.mobile !== '9876500011') throw new Error('the phone on file is not filled in: ' + r.mobile);
    if(!/filled in/.test(r.note) || !/still to fill/.test(r.note)) throw new Error('note: ' + r.note);
    if(!r.dojBlank) throw new Error('the joining date step is not asked');
    return 'phone prefilled · ' + r.note.replace(/\s+/g, ' ').slice(0, 90) + '… · Date of Joining asked';
  });
  await t.step('Setup shows who has completed; a non-manager cannot set it (server)', async () => {
    const r = await t.eval(async (I)=>{
      navigate('settings', 'reonboard'); await new Promise(z=>setTimeout(z, 200));
      return {txt: document.getElementById('content').innerText};
    }, ids);
    if(!/still to complete/.test(r.txt) || !/Arjun ZZ/.test(r.txt) || /Kiran ZZ[^\n]*Pending/.test(r.txt)) throw new Error(r.txt.slice(0, 500));
    const cookie = cookies[ids.kiran];
    const res = await fetch(base + '/api/storage/config', {method: 'PUT', headers: {'Content-Type': 'application/json', Cookie: cookie, 'X-CRM-Stamped': '1'},
      body: JSON.stringify({patch: {kind: 'obj', set: {reonboard: {id: 'RON-ZZEVIL', at: new Date().toISOString(), date: '2026-12-31', time: '00:00', excluded: []}}, unset: []}})});
    const after = await t.eval(async ()=>JSON.parse((await (await fetch('/api/storage/config', {headers: apiHeaders()})).json()).value || '{}').reonboard);
    if(after && after.id === 'RON-ZZEVIL') throw new Error('Kiran set a sign-out');
    return 'status listed · Kiran\'s attempt refused (' + res.status + ')';
  });
}, {expectConsole: [/401|403/]});
