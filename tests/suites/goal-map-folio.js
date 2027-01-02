// Asked 22-12-2026: "Map Goal to Folio" beside each goal's Edit — Goal Details: select a fund (AUM), map
// Full or Partial, link a SIP; what is mapped comes off the unmapped corpus and cannot be mapped twice.
// The client's portfolio is from platform files (as the reported client's was: AUM ₹28.8 L, Mapped ₹0,
// Untagged ₹0 — the tracker only knew completed transactions). Synthetic data only.
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const ids = await t.eval(async () => {
    const now = new Date().toISOString();
    const c = {id: uid('CMS'), cmsName: 'ZZ GOALMAP KISMAT', pan: 'ZZGMP1234K', rmName: currentUser, createdAt: now, createdBy: currentUser};
    initState('CMS', c); DB.clients.push(c); await save('clients');
    await maSaveManual(c.id, 'NJ', 'MF', 'aum', [
      {security_name: 'ZZ Flexi Cap Fund - Regular Growth', identifier: '1001', invested: 900000, current_value: 1000000},
      {security_name: 'ZZ Midcap Fund - Regular Growth', identifier: '1002', invested: 450000, current_value: 500000},
      {security_name: 'ZZ Liquid Fund - Regular Growth', identifier: '1003', invested: 300000, current_value: 300000}], 'typed in');
    await maSaveManual(c.id, 'NJ', 'MF', 'sip', [{security_name: 'ZZ Flexi Cap Fund - Regular Growth', identifier: '1001', sip_amount: 10000, monthly_amount: 10000, frequency: 'Monthly', start_date: '2025-01-05', sip_day: 5, status: 'Active', live: true},
      {security_name: 'ZZ Midcap Fund - Regular Growth', identifier: '1002', sip_amount: 5000, monthly_amount: 5000, frequency: 'Monthly', start_date: '2025-01-10', sip_day: 10, status: 'Active', live: true}], 'typed in');
    const g1 = {id: uid('GOL'), clientId: c.id, name: 'ZZ Higher education', target: '1600000', targetDate: '2030-07-01', priority: 'High', createdAt: now, createdBy: currentUser};
    const g2 = {id: uid('GOL'), clientId: c.id, name: 'ZZ Retirement', target: '13000000', targetDate: '2040-12-22', priority: 'Medium', createdAt: now, createdBy: currentUser};
    DB.clientGoals.push(g1, g2); await save('clientGoals');
    window.alert = m => { (window._zzAlerts = window._zzAlerts || []).push(String(m)); };
    window.confirm = () => true;
    return {c: c.id, g1: g1.id, g2: g2.id};
  });
  const open = () => t.eval(async cid => { window._clientTab = 'goals'; navigate('cms', cid); await new Promise(z=>setTimeout(z, 300)); }, ids.c);
  const card = () => t.eval(() => { const x = [...document.querySelectorAll('.cp-cov1')].map(e=>e.innerText.replace(/\s+/g, ' ')); return x.join(' | '); });

  await t.step('the tracker counts the uploaded holdings: ₹18 L, all of it unmapped; Map Goal to Folio is beside Edit', async () => {
    await open();
    const r = await t.eval(g1 => {
      const b = document.querySelector('[data-goal-map="' + g1 + '"]');
      return {btn: b && b.textContent, prev: b && b.previousElementSibling && b.previousElementSibling.textContent.trim(), funds: document.querySelectorAll('#gmFunds tbody tr').length};
    }, ids.g1);
    const k = await card();
    if(!/Unmapped ₹18,00,000/.test(k) || !/Mapped to goals ₹0/.test(k)) throw new Error(k);
    if(r.btn !== 'Map Goal to Folio' || r.prev !== 'Edit') throw new Error(JSON.stringify(r));
    if(r.funds !== 4) throw new Error('fund rows ' + r.funds);
    return k;
  });

  await t.step('Partial: ₹4,00,000 of the Flexi Cap to Higher education — refused above what is available', async () => {
    const r = await t.eval(async ({c, g1}) => {
      openGoalMap(g1, c);
      const key = gmFunds(recById(DB.clients, c)).find(f=>/Flexi/.test(f.label)).key;
      gmSet('fund', key); gmSet('mode', 'partial');
      document.getElementById('gmAmount').value = '1200000'; gmState().amount = '1200000';
      window._zzAlerts = []; await gmMapFund();
      const refused = window._zzAlerts.slice();
      document.getElementById('gmAmount').value = '400000'; gmState().amount = '400000';
      await gmMapFund();
      const srv = (await sget('goalMappings', [])).filter(m=>m.clientId === c);
      return {refused, srv: srv.map(m=>[m.goalId === g1, m.mode, m.amount]), mapped: document.getElementById('gmMapped').innerText, key};
    }, ids);
    if(!/Only ₹10,00,000/.test(r.refused.join())) throw new Error('not refused: ' + JSON.stringify(r.refused));
    if(r.srv.length !== 1 || r.srv[0].join() !== 'true,partial,400000') throw new Error(JSON.stringify(r.srv));
    if(r.mapped.indexOf('4,00,000') < 0) throw new Error(r.mapped);
    ids.flexi = r.key;
    return 'refused ₹12 L (only ₹10 L); ₹4 L saved';
  });

  await t.step('Full: the Midcap to Higher education takes all ₹5,00,000; a SIP is linked', async () => {
    const r = await t.eval(async ({c}) => {
      const key = gmFunds(recById(DB.clients, c)).find(f=>/Midcap/.test(f.label)).key;
      gmSet('fund', key); gmSet('mode', 'full'); await gmMapFund();
      const sip = gmSips(recById(DB.clients, c)).find(s=>/Flexi/.test(s.label));
      gmState().sip = sip.key; document.getElementById('gmSip').value = sip.key; await gmMapSip();
      return {body: document.getElementById('gmBody').innerText.replace(/\s+/g, ' '), mid: key};
    }, ids);
    if(!/Mapped corpus ₹9,00,000/.test(r.body)) throw new Error(r.body.slice(0, 400));
    if(!/SIP mapped ₹10,000\/mo/.test(r.body)) throw new Error('SIP ' + r.body.slice(0, 400));
    if(!/Unmapped corpus ₹9,00,000/.test(r.body)) throw new Error('unmapped ' + r.body.slice(0, 400));
    ids.mid = r.mid;
    return 'mapped ₹9 L, SIP ₹10,000/mo, ₹9 L left unmapped';
  });

  await t.step('no double mapping: for Retirement the Midcap is fully mapped, the Flexi Cap offers ₹6 L, the linked SIP is taken', async () => {
    const r = await t.eval(async ({c, g2, flexi, mid}) => {
      closeModal(); openGoalMap(g2, c);
      /* 24-12-2026: a fully mapped fund is not offered at all; the others say what is mapped and what is left */
      const opt = k => { const o = [...document.querySelectorAll('#gmFund option')].find(x=>x.value === k); return o ? {dis: o.disabled, t: o.textContent} : null; };
      const fullNote = (document.getElementById('gmFullNote') || {}).textContent || '';
      const sipOpts = [...document.querySelectorAll('#gmSip option')].filter(o=>o.value).map(o=>({dis: o.disabled, t: o.textContent}));
      const before = {mid: opt(mid), flexi: opt(flexi)};
      gmSet('fund', flexi); gmSet('mode', 'full'); await gmMapFund();
      /* asking for the Midcap anyway is refused */
      window._zzAlerts = []; gmState().fund = mid; gmState().mode = 'partial'; gmState().amount = '1000'; await gmMapFund();
      const srv = (await sget('goalMappings', [])).filter(m=>m.clientId === c && m.goalId === g2);
      return {mid: before.mid, flexi: before.flexi, sipOpts, fullNote, alerts: window._zzAlerts, srv: srv.map(m=>m.mode + ':' + m.key.slice(0, 6)),
        body: document.getElementById('gmBody').innerText.replace(/\s+/g, ' ')};
    }, ids);
    if(r.mid || !/1 fund is fully mapped and not listed/.test(r.fullNote)) throw new Error('midcap ' + JSON.stringify(r.mid) + ' ' + r.fullNote);
    if(r.flexi.dis || !/₹4,00,000 mapped · ₹6,00,000 available/.test(r.flexi.t)) throw new Error('flexi ' + JSON.stringify(r.flexi));
    if(!r.sipOpts.some(o=>o.dis && /linked to ZZ Higher education/.test(o.t)) || !r.sipOpts.some(o=>!o.dis)) throw new Error('sips ' + JSON.stringify(r.sipOpts));
    if(!/Nothing of this fund is left/.test(r.alerts.join())) throw new Error('midcap not refused ' + JSON.stringify(r.alerts));
    if(r.srv.length !== 1 || !/^full/.test(r.srv[0])) throw new Error(JSON.stringify(r.srv));
    if(!/Mapped corpus ₹6,00,000/.test(r.body)) throw new Error(r.body.slice(0, 300));
    return 'Midcap not listed (fully mapped), Flexi "₹4 L mapped · ₹6 L available", linked SIP disabled; Midcap refused; ₹6 L mapped';
  });

  await t.step('a fund this goal holds in full is not offered again to it; a part is added to, never beyond what is left', async () => {
    const r = await t.eval(async ({c, g1, flexi, mid}) => {
      closeModal(); openGoalMap(g1, c);
      const keys = [...document.querySelectorAll('#gmFund option')].map(o=>o.value).filter(Boolean);
      /* Higher education holds ₹4 L of the Flexi Cap; Retirement the other ₹6 L in full → the Flexi Cap is full too */
      return {keys, midListed: keys.indexOf(mid) >= 0, flexiListed: keys.indexOf(flexi) >= 0};
    }, ids);
    if(r.midListed || r.flexiListed) throw new Error('a fully mapped fund is offered again: ' + JSON.stringify(r));
    return 'neither the Midcap (full to this goal) nor the Flexi Cap (₹4 L here, ₹6 L Retirement) is offered; ' + r.keys.length + ' fund(s) with a balance';
  });

  await t.step('the tracker: mapped ₹15 L, unmapped ₹3 L (the Liquid fund); each goal its own; the summary counts the SIP', async () => {
    await t.eval(() => closeModal());
    await open();
    const k = await card();
    const r = await t.eval(() => ({goals: [...document.querySelectorAll('.cp-goal .between')].map(e=>e.innerText.replace(/\s+/g, ' ')),
      funds: document.getElementById('gmFunds').innerText.replace(/\s+/g, ' '), sum: (document.querySelector('.goal-sum') || {}).innerText || ''}));
    if(!/Mapped to goals ₹15,00,000/.test(k) || !/Unmapped ₹3,00,000/.test(k)) throw new Error(k);
    if(!r.goals.some(x=>/Higher education ₹9,00,000/.test(x)) || !r.goals.some(x=>/Retirement ₹6,00,000/.test(x))) throw new Error(JSON.stringify(r.goals));
    if(!/All holdings ₹18,00,000 ₹15,00,000 mapped ₹3,00,000/.test(r.funds)) throw new Error(r.funds);
    if(r.sum.indexOf('₹10,000/mo') < 0) throw new Error('summary has no SIP');
    return k;
  });

  await t.step('unmapping frees the corpus (a Full mapping on the same fund takes it up); deleting a goal frees what it held', async () => {
    const r = await t.eval(async ({c, g1, g2}) => {
      const m = DB.goalMappings.find(x=>!x.deletedAt && x.goalId === g1 && x.mode === 'partial');
      openGoalMap(g1, c); await gmRemove(m.id); closeModal();
      const a1 = gmAllocation(recById(DB.clients, c));
      const ret = (a1.byGoal.get(g2) || {}).amount;
      await deleteGoal(g2);
      const a2 = gmAllocation(recById(DB.clients, c));
      return {u1: a1.unmapped, ret, u2: a2.unmapped, left: (await sget('goalMappings', [])).filter(x=>x.clientId === c && !x.deletedAt).map(x=>x.goalId === g1)};
    }, ids);
    /* Retirement holds the Flexi Cap in full: what the unmapped ₹4 L frees is its now */
    if(r.u1 !== 300000 || r.ret !== 1000000) throw new Error('after unmap ' + r.u1 + ' / Retirement ' + r.ret);
    if(r.u2 !== 1300000) throw new Error('after delete ' + r.u2);
    if(r.left.length !== 2 || r.left.some(x=>!x)) throw new Error(JSON.stringify(r.left));
    return 'Retirement grows to the whole ₹10 L Flexi Cap; after deleting it ₹13 L unmapped; only Higher education\'s Midcap and SIP remain';
  });

  await t.step('mapping more of a fund this goal holds part of adds to it, and never beyond what is left', async () => {
    const r = await t.eval(async ({c, g1}) => {
      closeModal(); openGoalMap(g1, c);
      const liq = gmAllocation(recById(DB.clients, c)).funds.find(f=>/Liquid/.test(f.label)).key;
      window._zzAlerts = []; window.alert = m => window._zzAlerts.push(String(m));
      gmSet('fund', liq); gmSet('mode', 'partial'); gmState().amount = '100000'; await gmMapFund();
      gmSet('fund', liq); gmSet('mode', 'partial'); gmState().amount = '150000'; await gmMapFund();
      const opt = [...document.querySelectorAll('#gmFund option')].find(o=>o.value === liq);
      gmSet('fund', liq); gmSet('mode', 'partial'); gmState().amount = '60000'; await gmMapFund();
      const rows = (await sget('goalMappings', [])).filter(m=>m.clientId === c && m.goalId === g1 && !m.deletedAt && m.key === liq);
      return {opt: opt && opt.textContent, alerts: window._zzAlerts, rows: rows.map(m=>m.mode + ':' + m.amount)};
    }, ids);
    if(r.rows.join() !== 'partial:250000') throw new Error('rows ' + r.rows.join());
    if(!/₹2,50,000 mapped · ₹50,000 available/.test(r.opt || '')) throw new Error('option ' + r.opt);
    if(!/Only ₹50,000 of this fund is available/.test(r.alerts.join())) throw new Error('not refused ' + JSON.stringify(r.alerts));
    return '₹1 L + ₹1.5 L → one ₹2.5 L mapping; offered as "₹2,50,000 mapped · ₹50,000 available"; ₹60,000 refused';
  });

  await t.step('a member with a reporting manager unmaps directly — no delete approval asked', async () => {
    const who = await t.eval(async ({c}) => {
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE);
      const now = new Date().toISOString();
      const m = {id: uid('USR'), name: 'ZZ Goal Rm', email: 'zz.goal.rm@finowise.test', role, status: 'Active', designation: 'RM', department: 'Sales', team: 'Sales',
        parentUserId: DB.team[0].id, branch: DB.team[0].branch, scope: 'own', perms: {CMS: {view: 1, create: 1, edit: 1}},
        employeeId: nextEmployeeId(), joinedAt: now, createdAt: now, documents: [], notes: []};
      DB.team.push(m); await save('team');
      const cl = recById(DB.clients, c); cl.rmName = m.id; await save('clients');
      const r = await syncMemberAccount(m, {});
      return {email: m.email, password: r.password};
    }, ids);
    const ctx = await t.page.context().browser().newContext();
    const p = await ctx.newPage();
    const said = []; p.on('dialog', d=>{ said.push(d.message()); d.accept(); });
    await p.goto(t.url('/login'), {waitUntil: 'domcontentloaded'});
    await p.fill('#email', who.email); await p.fill('#password', who.password);
    await Promise.all([p.waitForNavigation({waitUntil: 'domcontentloaded'}), p.click('button[type=submit]')]);
    if(new URL(p.url()).pathname === '/set-password'){
      /* (26-12-2026) a first sign-in opens the Employee Onboarding form; this suite is about something else, so it is put off (Later) */
      await p.addInitScript(() => { window._onbLater = true; });
      await p.fill('#password', 'Chosen#Pass1'); await p.fill('#confirm', 'Chosen#Pass1');
      await Promise.all([p.waitForNavigation({waitUntil: 'domcontentloaded'}), p.click('button[type=submit]')]);
    }
    await p.waitForFunction(()=>typeof DB !== 'undefined' && Array.isArray(DB.goalMappings) && typeof me === 'function' && me(), null, {timeout: 30000});
    await p.waitForTimeout(1500);
    const r = await p.evaluate(async ({c, g1}) => {
      const m = DB.goalMappings.find(x=>!x.deletedAt && x.goalId === g1 && x.kind === 'fund');
      openGoalMap(g1, c); await gmRemove(m.id);
      await new Promise(z=>setTimeout(z, 800));
      const srv = (await sget('goalMappings', [])).find(x=>x.id === m.id);
      return {deleted: !!(srv && srv.deletedAt), label: m.label, msg: (document.getElementById('gmMsg') || {}).textContent || ''};
    }, ids);
    await ctx.close();
    if(said.some(x=>/approval/i.test(x))) throw new Error('asked for approval: ' + said.join(' | '));
    if(!r.deleted) throw new Error('not unmapped on the server: ' + JSON.stringify(r) + ' ' + said.join(' | '));
    return r.label + ' unmapped by the RM, on the server, no approval message';
  });
});
