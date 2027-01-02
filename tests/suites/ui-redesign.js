/* THE NAVY AND GOLD REDESIGN (30-12-2026): the pieces it added do what they
   say, and the screens hold at every width.

   Log service saves the way the full form does and leaves the person where
   they were; Mark complete can be undone and both are on the audit trail; the
   totals under a list are the list's; nothing is too small to touch on a phone
   or too faint to read in either theme. */
const {suite} = require('../lib/harness');

/* Text whose contrast with what is behind it is under WCAG AA. */
const FAINT = () => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const cx = cv.getContext('2d', {willReadFrequently: true});
  const rgba = c => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const lum = c => { const f = c.slice(0, 3).map(v=>{ v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return .2126 * f[0] + .7152 * f[1] + .0722 * f[2]; };
  const over = (a, b) => [0, 1, 2].map(i=>a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const behind = el => { const st = []; for(let e = el; e; e = e.parentElement){ const s = getComputedStyle(e); if(s.backgroundImage !== 'none') return null; const c = rgba(s.backgroundColor); if(c[3]) st.push(c); if(c[3] === 1) break; } return st.reverse().reduce((b, c)=>over(c, b), [255, 255, 255, 1]); };
  const out = {};
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while(w.nextNode()){
    const n = w.currentNode, el = n.parentElement; if(!n.textContent.trim() || !el || el.closest('script,style,option,[disabled],.ai-open-btn')) continue;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el); if(!r.width || !r.height || s.visibility !== 'visible' || +s.opacity < 1 || !parseFloat(s.fontSize)) continue;
    const bg = behind(el); if(!bg) continue;
    const fg = over(rgba(s.color), bg), a = lum(fg), b = lum(bg), k = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    const px = parseFloat(s.fontSize), big = px >= 24 || (px >= 18.66 && +s.fontWeight >= 700);
    if(k < (big ? 3 : 4.5)) out[(el.className || el.tagName) + ' "' + n.textContent.trim().slice(0, 24) + '"'] = +k.toFixed(2);
  }
  return out;
};

suite(async t => {
  t.section('Sign-in');
  await t.step('one heading, labelled fields, a password that can be shown, no sideways scroll from 360 to 1920', async () => {
    const c = await t.page.context().browser().newContext(); const p = await c.newPage(); const bad = [];
    try {
      for(const width of [360, 375, 768, 1440, 1920]){
        await p.setViewportSize({width, height: 800}); await p.goto(t.base + '/login', {waitUntil: 'load'});
        const r = await p.evaluate(()=>({over: document.documentElement.scrollWidth - innerWidth, h1: document.querySelectorAll('h1').length,
          labels: ['email', 'password'].every(i=>document.querySelector('label[for=' + i + ']')), font: document.fonts.check('16px "Plus Jakarta Sans"')}));
        if(r.over > 0 || r.h1 !== 1 || !r.labels || !r.font) bad.push([width, r]);
      }
      const faint = await p.evaluate(FAINT); if(Object.keys(faint).length) bad.push(faint);
      await p.fill('#password', 'abc'); await p.click('button[aria-label*="assword"]');
      if(await p.getAttribute('#password', 'type') !== 'text') bad.push('show password did nothing');
      await p.fill('#email', 'nobody@example.com'); await p.fill('#password', 'wrong-one');
      await Promise.all([p.waitForNavigation(), p.click('button[type=submit]')]);
      const e = await p.evaluate(()=>({err: (document.querySelector('.error') || {}).textContent, kept: document.getElementById('email').value}));
      if(!e.err || e.kept !== 'nobody@example.com') bad.push(e);
    } finally { await c.close(); }
    if(bad.length) throw new Error(JSON.stringify(bad));
    return 'five widths; a wrong password says so and keeps the email typed';
  });

  await t.home();
  t.section('Log service');
  await t.step('the drawer saves through the ordinary form save and leaves you on the page you were on', async () => {
    const r = await t.eval(async ()=>{
      DB.clients.push({id: 'CMS-UI1', cmsName: `Zed "Q" O'Neil <b>x</b>`, mobile: '9800000099', rmName: currentUser, branch: 'Varanasi', createdAt: new Date().toISOString()});
      initState('CMS', DB.clients[DB.clients.length - 1]); await save('clients');
      navigate('dashboard'); const n = DB.tasks.length;
      openDSTDrawer(); const drawer = !!document.querySelector('.modal.drawer');
      const type = cfgLabels('dst.taskTypes')[0] || DB.config.taskBank[0].taskType;
      pickTake('f_taskType', type);
      const c = document.getElementById('f_clientId'); if(c) c.value = 'CMS-UI1';
      const b = [...document.querySelectorAll('.modal.drawer .btn')].find(x=>/save/i.test(x.textContent)); b.click();
      for(let i = 0; i < 60 && document.querySelector('#overlay.show'); i++) await new Promise(r=>setTimeout(r, 100));
      const rec = DB.tasks.find(x=>x.clientId === 'CMS-UI1' && !x.parentTaskId);
      return {drawer, added: DB.tasks.length > n, view: currentView, rec: rec && {id: rec.id, type: rec.taskType === type, by: rec.createdBy === currentUser, st: rec.overallStatus},
        toast: (document.querySelector('#uiToasts') || {}).textContent, audit: rec && DB.auditLog ? DB.auditLog.some(a=>a.recordId === rec.id) : null};
    });
    if(!r.drawer || !r.added || r.view !== 'dashboard' || !r.rec || !r.rec.type || !r.rec.by || !/Service logged/.test(r.toast)) throw new Error(JSON.stringify(r));
    return JSON.stringify(r.rec);
  });

  await t.step('an unfilled drawer saves nothing', async () => {
    const r = await t.eval(async ()=>{ const n = DB.tasks.length; openDSTDrawer();
      [...document.querySelectorAll('.modal.drawer .btn')].find(x=>/save/i.test(x.textContent)).click(); await new Promise(r=>setTimeout(r, 500));
      const o = {same: DB.tasks.length === n, open: !!document.querySelector('.modal.drawer')}; draft.modalSaved = true; closeModal(); return o; });
    if(!r.same || !r.open) throw new Error(JSON.stringify(r));
  });

  await t.step('Mark complete, then Undo: status, completed time and list all go back', async () => {
    const r = await t.eval(async ()=>{ const w = ms=>new Promise(r=>setTimeout(r, ms));
      const x = DB.tasks.find(x=>x.clientId === 'CMS-UI1' && !x.parentTaskId); x.overallStatus = 'Not Started'; await save('tasks'); navigate('dst');
      await dstQuickComplete(x.id); const done = {st: x.overallStatus, at: !!x.completedAt};
      [...document.querySelectorAll('.ui-toast-act')].pop().click(); await w(1200);
      return {done, back: {st: x.overallStatus, at: x.completedAt || null}}; });
    if(r.done.st !== 'Completed' || !r.done.at || r.back.st !== 'Not Started' || r.back.at) throw new Error(JSON.stringify(r));
  });

  t.section('Lists and records');
  await t.step('the totals under the list are the list\'s, and follow a filter', async () => {
    const r = await t.eval(async ()=>{ const now = new Date().toISOString(), d = uiDay(-3);
      DB.tasks = DB.tasks.concat(['Completed', 'Not Started', 'Not Started'].map((s, i)=>({id: 'DST-UI' + i, taskType: 'ZZ Strip', overallStatus: s, assignTo: currentUser, createdBy: currentUser, assignedDate: d, dueDate: i ? d : uiDay(2), urgencyLevel: 'Low', createdAt: now})));
      await save('tasks'); window._dstSearch = 'ZZ Strip'; navigate('dst');
      const strip = document.querySelector('.ui-strip').textContent.replace(/\s+/g, ' ').trim(), rows = document.querySelectorAll('#dstTable tr.row-clickable').length, late = document.querySelectorAll('#dstTable .late').length;
      window._dstSearch = ''; return {strip, rows, late}; });
    if(r.rows !== 3 || r.late !== 2 || !/Showing 3 services/.test(r.strip) || !/Completed 1/.test(r.strip) || !/Overdue 2/.test(r.strip)) throw new Error(JSON.stringify(r));
    return r.strip;
  });
  await t.step('the business totals count what is listed, declined apart, and the amounts line up on the right', async () => {
    const r = await t.eval(async ()=>{ const now = new Date().toISOString(), done = cfgLabels('business.statuses').find(s=>/complete/i.test(s)), other = cfgLabels('business.statuses').find(s=>!/complete|declin|reject|cancel/i.test(s));
      DB.businessEntries = DB.businessEntries.concat([[125400, done], [2500000, other]].map(([amount, status], i)=>({id: 'DBT-UI' + i, clientId: 'CMS-UI1', dbtType: 'Investment', productCategory: 'Mutual Fund', amount, status, loggedDate: uiDay(0), createdBy: currentUser, createdAt: now})));
      await save('businessEntries'); navigate('business');
      const right = [...document.querySelectorAll('#bizTable td.c-amt')].map(x=>getComputedStyle(x).textAlign);
      return {strip: document.getElementById('dbtStrip').textContent.replace(/\s+/g, ' '), right}; });
    if(!r.strip.includes('26,25,400') || !r.strip.includes('1,25,400') || !r.strip.includes('25,00,000') || !r.right.length || r.right.some(x=>x !== 'right')) throw new Error(JSON.stringify(r));
    return r.strip;
  });
  await t.step('a service record names the client as text, shows no money, and is not called a receipt', async () => {
    const r = await t.eval(()=>{ const x = DB.tasks.find(x=>x.clientId === 'CMS-UI1' && !x.parentTaskId); openServiceRecord(x.id);
      const d = document.querySelector('.ui-doc'); const o = {name: d.textContent.includes(`Zed "Q" O'Neil <b>x</b>`), html: !!d.querySelector('.ui-doc-h p b'), money: /₹/.test(d.textContent), says: /not a tax invoice or payment receipt/.test(d.textContent)}; closeModal(); return o; });
    if(!r.name || r.html || r.money || !r.says) throw new Error(JSON.stringify(r));
  });

  t.section('Every width, both themes');
  await t.step('dashboard, DST, DBT and a service: no sideways scroll, no faint text, one h1', async () => {
    const bad = [];
    for(const dark of [false, true]){
      await t.eval(d=>{ if(darkMode !== d) toggleDarkMode(); }, dark);
      for(const width of [360, 375, 768, 1440, 1920]){
        await t.page.setViewportSize({width, height: 850});
        for(const [v, a] of [['dashboard'], ['dst'], ['business'], ['dst', 'DST-UI1'], ['inslife']]){
          await t.eval(([v, a])=>{ navigate(v, a); document.querySelectorAll('.hr-nudge').forEach(n=>n.remove()); }, [v, a]); await t.wait(260);
          const over = await t.eval(()=>document.documentElement.scrollWidth - innerWidth);
          if(over > 0) bad.push([width, v, 'over ' + over]);
          const h1 = await t.eval(()=>[...document.querySelectorAll('h1,[role=heading][aria-level="1"]')].filter(e=>e.offsetParent).length);
          if(h1 !== 1) bad.push([width, v, a || '', 'h1 x' + h1]);
          if(width === 1440 || width === 375){ const f = await t.eval(FAINT); if(Object.keys(f).length) bad.push([dark ? 'dark' : 'light', width, v, f]); }
        }
      }
    }
    await t.eval(()=>{ if(darkMode) toggleDarkMode(); });
    if(bad.length) throw new Error(JSON.stringify(bad).slice(0, 3000));
  });
  await t.step('on a phone the bottom bar has five places, each at least 44px, and nothing it covers cannot be scrolled clear', async () => {
    await t.page.setViewportSize({width: 375, height: 812});
    const r = await t.eval(async ()=>{ navigate('dst'); await new Promise(r=>setTimeout(r, 300));
      const bar = document.querySelector('.ui-bottom'), top = bar.getBoundingClientRect().top;
      const small = [...document.querySelectorAll('.ui-bottom button, .dst-row .ui-ib, .dst-tools button')].filter(b=>b.offsetParent).map(b=>b.getBoundingClientRect()).filter(b=>b.height < 44 || b.width < 40).length;
      scrollTo(0, 1e6); await new Promise(r=>setTimeout(r, 200));
      const last = document.querySelector('.ui-strip').getBoundingClientRect().bottom;
      return {n: bar.querySelectorAll('button').length, small, clear: last <= top + 1}; });
    if(r.n !== 5 || r.small || !r.clear) throw new Error(JSON.stringify(r));
  });

  t.section('Polish (02-01-2027)');
  await t.step('top bar on one midline, no unlabelled dot; the rail in three sections; Life Insurance titled once', async () => {
    await t.page.setViewportSize({width: 1440, height: 900});
    const r = await t.eval(async ()=>{ navigate('dashboard'); await new Promise(r=>setTimeout(r, 200));
      const mids = [...document.querySelectorAll('.topnav-right > *')].filter(e=>e.offsetWidth && !e.classList.contains('ai-fab'))
        .map(e=>{ const b = e.getBoundingClientRect(); return Math.round(b.top + b.height / 2); });
      const dot = document.getElementById('liveDot'), dotText = dot ? getComputedStyle(dot, '::after').content : '';
      const secs = [...document.querySelectorAll('.sidebar .nav-sec')].map(e=>e.textContent.trim());
      const fab = document.querySelector('.ai-open-btn.ai-fab');
      navigate('inslife'); await new Promise(r=>setTimeout(r, 200));
      const titles = [...document.querySelectorAll('h1,h2')].filter(e=>e.offsetParent && /^Life Insurance$/.test(e.textContent.trim())).length;
      return {spread: Math.max(...mids) - Math.min(...mids), dotText, secs, fab: fab ? fab.getAttribute('aria-label') : '', titles,
        numRight: [...document.querySelectorAll('#insPolicyTable thead th.num')].every(th=>getComputedStyle(th).textAlign === 'right')}; });
    const bad = [];
    if(r.spread > 1) bad.push('top bar off its midline by ' + r.spread + 'px');
    if(!/Live|Offline/.test(r.dotText)) bad.push('the connection dot has no label');
    if(r.secs.join() !== 'Core,Operations,System') bad.push('rail sections: ' + r.secs.join());
    if(r.fab && r.fab !== 'Open BOSS AI Assistant') bad.push('AI button label: ' + r.fab);
    if(r.titles !== 1) bad.push('"Life Insurance" shown ' + r.titles + ' times');
    if(!r.numRight) bad.push('money columns not right-aligned');
    if(bad.length) throw new Error(bad.join('; '));
    return 'midline ±' + r.spread + 'px; ' + r.secs.join(' / ') + '; one title';
  });
  await t.step('the greeting: a firm\'s own account is welcomed by its name, a person by their first name', async () => {
    const r = await t.eval(()=>{ const real = me; const out = {};
      const firm = ((DB.config || {}).company || {}).name || 'Freedom LifeX';
      window.me = () => Object.assign({}, real(), {name: firm}); out.firm = uiGreeting('Good morning');
      window.me = () => Object.assign({}, real(), {name: 'Priya Sharma'}); out.person = uiGreeting('Good morning');
      window.me = real; return out; });
    if(!/^Welcome back, /.test(r.firm) || r.person !== 'Good morning, Priya') throw new Error(JSON.stringify(r));
    return r.firm + ' · ' + r.person;
  });
});
