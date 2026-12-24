/* RIA AI — RESULT FIRST, DRILL-DOWN PILLS, ONE FIELD, PRONOUN LOCK, GUIDED FORMS (24-12-2026).

   Live testing on TEST found these, each checked here:
     1. a one-field question ("<client> ka DOB batao") dumped the whole
        profile card (AUM, SIP, PAN, KYC…); it is now the name and that field;
     2. "iska pan no do" after a "which client?" list answered for the client
        before the list; a list now clears the client in hand, the pronoun asks
        "Which client?" again with the same pills, and the pick answers it;
     3. with no client at all, "iska pan no do" asks — no PAN is shown;
     4. a role Setup › Field security keeps PAN from is told so, not shown it;
     5. "details" still gives the full card;
     6. result first: the AUM total comes without its method; "kaise nikala"
        gives the method;
     7. "transmission process documentation" stops at Demat / Non-Demat, then
        the holder pills, then only that branch's checklist; a typed answer and
        a question that already names the branch go straight down;
     8. KYC, nomination, mandate, redemption, account opening and bank change
        are trees too; the nomination branch ends on the registry guide;
     9. every leaf of every tree renders, and none says Buy or Sell;
    10. "DBT create karna hai": Fresh / Existing; Fresh opens the real DBT
        sheet; for a named client the sheet is on that client; Existing opens
        the client's DBT; leads and leave open their forms too;
    11. the AI brief and the answer rules carry the result-first rule.
   Synthetic ZZ data only. */
const {suite} = require('../lib/harness');
const BAD = /\b(Buy|BUY|buy|Sell|SELL|sell)\b/;

suite(async t => {
  await t.home();
  const ask = async (q) => {
    await t.eval(async (q) => { ai.forceClient = null; const el = document.getElementById('aiInput'); if(el){ el.disabled = false; el.value = q; } ai.draft = q; await aiSend(); }, q);
    for(let i = 0; i < 40 && (await t.eval(() => (ai.turns[ai.turns.length - 1] || {}).role)) === 'user'; i++) await t.wait(250);
    return last();
  };
  const last = () => t.eval(() => { const x = ai.turns[ai.turns.length - 1] || {};
    return {content: String(x.content || ''), private: !!x.private, items: ((x.ui || {}).items || []).map(i => i.label), actions: (x.actions || []).map(a => a.label),
      sopDoc: x.sopDoc || null, tree: x.tree || null, explain: x.explain || null, table: !!x.table}; });
  const pick = async (label) => {
    await t.eval(async (label) => { const ti = ai.turns.length - 1, t = ai.turns[ti]; const k = ((t.ui || {}).items || []).findIndex(i => i.label.includes(label));
      if(k < 0) throw new Error('no pill "' + label + '" in ' + JSON.stringify((t.ui || {}).items)); await riaAct(ti, k); }, label);
    return last();
  };
  const fresh = () => t.eval(() => { closeModal(); aiCloseP(); navigate('dashboard'); ai.turns = []; aiClearDesk(); ai.activeClient = null; ai.lastPick = null; aiTogglePanel(); aiClearTurns(); });
  const modal = () => t.eval(() => { const o = document.getElementById('overlay'), h = document.querySelector('#modalBody .modal-head h3');
    return {open: !!(o && o.classList.contains('show')), title: h ? h.textContent.trim() : ''}; });
  let ids = {};

  await t.step('0. setup: ZZ clients (one Rohanlal, two Priyankas), holdings, a DBT entry', async () => {
    ids = await t.eval(async () => {
      const now = new Date().toISOString(), br = (DB.config.branches || ['Varanasi'])[0];
      const cl = (name, extra) => { const c = Object.assign({id: uid('CMS'), cmsName: name, branch: br, createdAt: now, createdBy: currentUser}, extra || {}); initState('CMS', c); DB.clients.push(c); return c; };
      const a = cl('Zzgf Rohanlal Kulkarni', {dob: '1987-08-30', pan: 'ZZGPK1234K', mobile: '9800001111', email: 'zzgf.rohan@zz.in', kycStatus: 'Validated', riskProfile: 'Moderate'});
      const b = cl('Zzgf Priyanka Shahji', {pan: 'ZZGPS2222S', mobile: '9800002222', dob: '1990-01-05'});
      const c = cl('Zzgf Priyanka Raoji', {pan: 'ZZGPR3333R', mobile: '9800003333', dob: '1992-02-06'});
      DB.platformHoldings.push({id: uid('PFH'), clientId: a.id, platform: 'nj', schemeName: 'ZZ Flexi Cap Fund Regular Growth', invested: 80000, current: 100000});
      DB.businessEntries.push({id: uid('BIZ'), clientId: a.id, dbtType: 'Investment', productCategory: 'Mutual Fund', amount: 50000, status: 'Logged', loggedDate: now.slice(0, 10), createdAt: now});
      await save('clients'); await save('platformHoldings'); await save('businessEntries');
      return {a: a.id, b: b.id, c: c.id};
    });
    await fresh();
    return 'clients ' + Object.values(ids).join(', ');
  });

  await t.step('1. "<client> ka DOB batao": the name and the DOB — no AUM, SIP, PAN, KYC or profile card', async () => {
    const a = await ask('Zzgf Rohanlal Kulkarni ka DOB batao');
    if(a.content !== '**Zzgf Rohanlal Kulkarni — DOB:** 30 Aug 1987' || !a.private || a.table || a.actions.some(l => /pdf|download/i.test(l))) throw new Error(JSON.stringify(a));
    const b = await ask('Zzgf Rohanlal Kulkarni ka AUM kitna hai');
    if(!/^\*\*Zzgf Rohanlal Kulkarni — AUM:\*\* ₹1,00,000$/.test(b.content)) throw new Error(JSON.stringify(b));
    return a.content.replace(/\*\*/g, '') + ' | ' + b.content.replace(/\*\*/g, '');
  });

  await t.step('2. multi-turn: "iska pan no do", "iski umar kitni hai", "iska mobile no kya hai" stay on the same client', async () => {
    const p = await ask('iska pan no do');
    if(p.content !== '**Zzgf Rohanlal Kulkarni — PAN:** ZZGPK1234K') throw new Error(JSON.stringify(p));
    const g = await ask('iski umar kitni hai');
    const age = await t.eval(() => calcAge('1987-08-30'));
    if(g.content !== '**Zzgf Rohanlal Kulkarni — Age:** ' + age + ' yrs') throw new Error(JSON.stringify(g));
    const m = await ask('iska mobile no kya hai');
    if(m.content !== '**Zzgf Rohanlal Kulkarni — Mobile:** 9800001111') throw new Error(JSON.stringify(m));
    return [p, g, m].map(x => x.content.replace(/\*\*/g, '')).join(' | ');
  });

  await t.step('3. after a two-client list, "iska pan no do" asks which client (never the earlier one); the pick answers with that PAN only', async () => {
    const l = await ask('Zzgf Priyanka ka mobile number');
    if(l.items.length !== 2 || !/Found \*\*2 clients\*\*/.test(l.content)) throw new Error(JSON.stringify(l));
    const w = await ask('iska pan no do');
    if(!/^Which client\? Pick one/.test(w.content) || w.items.length !== 2 || /ZZGPK1234K|Rohanlal/.test(JSON.stringify(w))) throw new Error(JSON.stringify(w));
    const a = await pick('Zzgf Priyanka Raoji');
    if(a.content !== '**Zzgf Priyanka Raoji — PAN:** ZZGPR3333R') throw new Error(JSON.stringify(a));
    const d = await ask('iski DOB batao');
    if(d.content !== '**Zzgf Priyanka Raoji — DOB:** 06 Feb 1992') throw new Error(JSON.stringify(d));
    return 'list → "Which client?" (2 pills, no PAN) → ' + a.content.replace(/\*\*/g, '') + ' → ' + d.content.replace(/\*\*/g, '');
  });

  await t.step('4. a fresh conversation: "iska pan no do" asks for the client, shows no PAN; the typed name answers it', async () => {
    await fresh();
    const w = await ask('iska pan no do');
    if(!/^Which client\? No single client is selected/.test(w.content) || /ZZG[A-Z0-9]{7}/.test(JSON.stringify(w))) throw new Error(JSON.stringify(w));
    const a = await ask('Zzgf Rohanlal Kulkarni');
    if(a.content !== '**Zzgf Rohanlal Kulkarni — PAN:** ZZGPK1234K') throw new Error(JSON.stringify(a));
    return '"Which client?" → name typed → ' + a.content.replace(/\*\*/g, '');
  });

  await t.step('5. Setup › Field security keeps PAN from a role: that role is told why, and sees no PAN', async () => {
    const r = await t.eval(async () => {
      const keep = DB.config.fieldSecurity, admin = window.isAdmin;
      DB.config.fieldSecurity = Object.assign({}, keep || {}, {'CMS.pan': ['ZZ No Such Role']}); window.isAdmin = () => false;
      try { ai.forceClient = null; const el = document.getElementById('aiInput'); if(el){ el.disabled = false; el.value = 'Zzgf Rohanlal Kulkarni ka PAN'; } ai.draft = 'Zzgf Rohanlal Kulkarni ka PAN'; await aiSend(); return ai.turns[ai.turns.length - 1].content; }
      finally { DB.config.fieldSecurity = keep; window.isAdmin = admin; }
    });
    if(!/^\*\*Zzgf Rohanlal Kulkarni — PAN:\*\* _not shown — Setup › Field security hides PAN from the .+ role_$/.test(r) || /ZZGPK1234K/.test(r)) throw new Error(r);
    return r.replace(/\*\*|_/g, '');
  });

  await t.step('6. "<client> ki details" still gives the full profile card', async () => {
    const a = await ask('Zzgf Rohanlal Kulkarni ki details');
    if(!/\*\*Client Personal & KYC Profile\*\*/.test(a.content) || !a.table) throw new Error(a.content.slice(0, 300));
    return 'profile card with ' + a.content.split('\n').length + ' lines';
  });

  await t.step('7. result first: "total AUM kitna hai" gives the total without its method; "kaise nikala" gives the method', async () => {
    await fresh();
    const a = await ask('total AUM kitna hai');
    if(!/^AUM in your scope: |^Total firm AUM: /.test(a.content) || /Made of|Clients: /.test(a.content) || !a.explain) throw new Error(JSON.stringify(a));
    const b = await ask('kaise nikala');
    if(!/^\*\*How this AUM was calculated\*\*/.test(b.content) || !/Made of: /.test(b.content)) throw new Error(JSON.stringify(b));
    return a.content.split('\n')[0] + ' → "kaise nikala" → ' + b.content.split('\n')[1];
  });

  await t.step('8. "transmission process documentation": Demat / Non-Demat → holder → only that branch\'s checklist', async () => {
    await fresh();
    const a = await ask('transmission process documentation');
    if(a.items.join('|') !== '1. Demat Account|2. Non-Demat (SOA / Mutual Fund)' || /Death certificate/i.test(a.content)) throw new Error(JSON.stringify(a));
    const b = await pick('Non-Demat');
    if(b.items.length !== 5 || !/Who is claiming/.test(b.content)) throw new Error(JSON.stringify(b));
    const c = await pick('no nominee (legal heir');
    const want = ['Death certificate', 'Annexure-2 indemnity bond', 'Annexure-4 NOC', 'Fill it as form T3 (legal heir)', 'TAT:'];
    const miss = want.filter(w => !c.content.includes(w));
    if(miss.length || /Karta|T2|T1 |T4|T5|Demat|Client Master/.test(c.content) || c.items.length) throw new Error(JSON.stringify({miss, c}));
    /* typed answers at the forks */
    await ask('transmission documents');
    const d = await ask('1');
    if(!/How was the demat account held/.test(d.content) || d.items.length !== 3) throw new Error(JSON.stringify(d));
    const e = await ask('joint');
    if(!/^\*\*📘 Demat transmission — joint account, surviving holder\(s\)\*\*/.test(e.content) || /legal heir|Succession/i.test(e.content)) throw new Error(JSON.stringify(e));
    /* the branch named in the question: no pills at all */
    const f = await ask('demat transmission sole holder with nominee documents');
    if(!/^\*\*📘 Demat transmission — sole holder, nominee registered\*\*/.test(f.content) || f.items.length) throw new Error(JSON.stringify(f));
    return 'pills → ' + c.content.split('\n')[0].replace(/\*\*/g, '') + ' (' + c.content.split('\n').filter(l => /^- /.test(l)).length + ' documents); typed "1" → "joint" and a named branch go straight down';
  });

  await t.step('9. KYC, nomination, mandate, redemption, account opening, bank change open at their fork; nomination ends on its registry guide', async () => {
    const out = [];
    for(const [q, n] of [['KYC process kya hai', 4], ['nomination ka process kya hai', 3], ['mandate registration process steps', 4], ['redemption process kya hai', 3],
      ['account opening process kya hai', 5], ['bank change kaise kare', 3]]){
      const a = await ask(q);
      if(a.items.length !== n || !a.tree && !/^\*\*📘 /.test(a.content)) throw new Error(q + ': ' + JSON.stringify(a));
      out.push(q + ' → ' + a.items.length);
    }
    await ask('nomination ka process kya hai');
    const o = await pick('offline form');
    if(o.sopDoc !== 'nomination-sop' || !/^\*\*📘 SOP: Nominee updation \/ addition \(CAMS nomination form\)\*\*/.test(o.content)) throw new Error(JSON.stringify(o).slice(0, 500));
    const k = await ask('fresh eKYC process steps documents');
    if(!/^\*\*📘 Fresh eKYC on Freedom LifeX \(Digilocker\)\*\*/.test(k.content) || !/\*\*Documents\*\*\n- PAN card/.test(k.content)) throw new Error(JSON.stringify(k));
    return out.join('; ') + '; nomination › offline form → ' + o.sopDoc + '; "fresh eKYC…" → its checklist directly';
  });

  await t.step('10. every leaf of every tree renders a checklist or a guide, and none says Buy or Sell', async () => {
    const r = await t.eval(async () => {
      const paths = [];
      const walk = (id, n, p) => { if(n.opts) n.opts.forEach((o, i) => walk(id, o, p.concat([i]))); else paths.push([id, p]); };
      Object.entries(RIA_TREES).forEach(([id, tr]) => walk(id, tr, []));
      const bad = [];
      for(const [id, p] of paths){
        const before = ai.turns.length;
        await riaTreeGo(id, p);
        const tt = ai.turns[ai.turns.length - 1];
        const txt = String(tt && tt.content || '');
        if(ai.turns.length === before || !(tt.sopDoc || /\*\*(Steps|Documents)\*\*/.test(txt))) bad.push(id + ' ' + p.join('.') + ': ' + txt.slice(0, 120));
        if(/\b(Buy|BUY|buy|Sell|SELL|sell)\b/.test(txt)) bad.push(id + ' ' + p.join('.') + ' says buy/sell');
      }
      return {n: paths.length, bad};
    });
    if(r.bad.length) throw new Error(JSON.stringify(r.bad));
    return r.n + ' leaves across ' + 7 + ' trees';
  });

  await t.step('11. "DBT create karna hai": Fresh / Existing; Fresh opens the real DBT sheet', async () => {
    await fresh();
    const a = await ask('DBT create karna hai');
    if(a.items.join('|') !== '1. Fresh DBT (New)|2. Existing DBT / Existing Client') throw new Error(JSON.stringify(a));
    await pick('Fresh DBT');
    const m = await modal();
    if(!m.open || m.title !== 'Create DBT') throw new Error(JSON.stringify(m));
    await t.eval(() => closeModal());
    return 'pills: ' + a.items.join(' / ') + ' → modal "' + m.title + '"';
  });

  await t.step('12. "<client> ka DBT banao": Fresh opens the sheet on that client; Existing opens their DBT entry', async () => {
    const a = await ask('Zzgf Rohanlal Kulkarni ka DBT banao');
    if(!a.items[0].includes('— for Zzgf Rohanlal Kulkarni') || !a.items[1].includes('Zzgf Rohanlal Kulkarni')) throw new Error(JSON.stringify(a));
    await pick('Fresh DBT');
    const s = await t.eval(() => ({row: (window._dbtBatch.rows[0] || {}).clientId, open: document.getElementById('overlay').classList.contains('show')}));
    if(s.row !== ids.a || !s.open) throw new Error(JSON.stringify(s));
    await t.eval(() => closeModal());
    await ask('Zzgf Rohanlal Kulkarni ka DBT banao');
    const e = await pick('Existing');
    const m = await modal();
    if(!m.open || m.title !== 'Edit Business Entry' || !/^Opened \*\*Zzgf Rohanlal Kulkarni\*\*'s DBT/.test(e.content)) throw new Error(JSON.stringify({m, e}));
    await t.eval(() => closeModal());
    /* no client named: Existing asks which, and the typed name opens it */
    await ask('DBT create karna hai');
    const w = await pick('Existing');
    if(!/^Which client\?/.test(w.content)) throw new Error(JSON.stringify(w));
    await ask('Zzgf Rohanlal Kulkarni');
    const m2 = await modal();
    if(!m2.open || m2.title !== 'Edit Business Entry') throw new Error(JSON.stringify(m2));
    await t.eval(() => closeModal());
    return 'Fresh → sheet on ' + s.row + '; Existing → "' + m.title + '"; no name → "Which client?" → typed → "' + m2.title + '"';
  });

  await t.step('13. other forms: a new lead, a transaction for a client, a leave request open their own forms; "DBT dikhao" stays the page', async () => {
    const l = await ask('new lead add karna hai');
    if(l.items[0] !== '1. New lead') throw new Error(JSON.stringify(l));
    await pick('New lead'); const lm = await modal(); await t.eval(() => closeModal());
    await ask('Zzgf Rohanlal Kulkarni ka new transaction entry karna hai');
    await pick('New Transaction'); const tm = await modal();
    const tc = await t.eval(() => (document.getElementById('f_clientId') || {}).value || ''); await t.eval(() => closeModal());
    await ask('leave apply karna hai'); const hm = await modal(); await t.eval(() => closeModal());
    const p = await ask('DBT dikhao');
    const view = await t.eval(() => currentView);
    if(!lm.open || !tm.open || tm.title !== 'New Transaction' || tc !== ids.a || !hm.open || view !== 'business' || p.items.length) throw new Error(JSON.stringify({lm, tm, tc, hm, view, p}));
    return 'lead "' + lm.title + '", "' + tm.title + '" on the client, leave "' + hm.title + '"; "DBT dikhao" → page ' + view;
  });

  await t.step('14. the brief and the answer rules carry RESULT FIRST and one-field rules', async () => {
    const r = await t.eval(() => ({brief: aiSystemBrief(), rules: BOSS_ANSWER_RULES}));
    if(!/RESULT FIRST/.test(r.brief) || !/JO MAANGA WAHI DO/.test(r.brief) || !/RESULT FIRST/.test(r.rules) || !/kaise nikala/.test(r.rules)) throw new Error('rule missing');
    return 'both carry the rule';
  });

  if(t.errors && t.errors.length) throw new Error(t.errors.join('\n'));
});
