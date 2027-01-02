// Asked 22-12-2026: Transaction Type = Switch on an allocation line "is not working". Choosing Switch saved
// the type and did not redraw the line, so its To Scheme never appeared; nothing said which holding the money
// left. Now: From (the client's current holdings) and To (the funds it can move into) appear at once; both are
// required; the switch is recorded from → to. Also: an amount capped to the budget showed 105738.96999999999.
// Synthetic data only.
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const ids = await t.eval(async () => {
    const now = new Date().toISOString();
    const a1 = {id: uid('AMC'), name: 'ZZ Alpha Mutual Fund'}, a2 = {id: uid('AMC'), name: 'ZZ Beta Mutual Fund'};
    DB.amcs.push(a1, a2); await save('amcs');
    const sc = (n, amc, cat) => ({id: uid('SCH'), schemeName: n, amcId: amc, fundCategory: cat, riskLevel: 'High', plan: 'Regular Plan', fundObjective: 'ZZ objective of ' + n, fundManager: 'ZZ Manager ' + n});
    const sA = sc('ZZ Alpha Flexi Cap Fund', a1.id, 'Equity'), sB = sc('ZZ Alpha Short Duration Fund', a1.id, 'Debt'), sB2 = sc('ZZ Alpha Liquid Fund', a1.id, 'Debt');
    const sC = sc('ZZ Beta Midcap Fund', a2.id, 'Equity'), sD = sc('ZZ Beta Gilt Fund', a2.id, 'Debt');
    DB.schemes.push(sA, sB, sB2, sC, sD); await save('schemes');
    const c = {id: uid('CMS'), cmsName: 'ZZ SWITCH CLIENT', pan: 'ZZSWC1234K', rmName: currentUser, createdAt: now, createdBy: currentUser};
    initState('CMS', c); DB.clients.push(c); await save('clients');
    await maSaveManual(c.id, 'NJ', 'MF', 'aum', [{security_name: 'ZZ Alpha Flexi Cap Fund', identifier: 'F-77', invested: 200000, current_value: 250000}], 'typed in');
    DB.transactions.push({id: uid('TXN'), clientId: c.id, transactionType: 'Purchase', schemeId: sC.id, folioNumber: 'B-12', amount: '80000', status: 'Completed', initiatedDate: '2026-01-10', createdAt: now});
    await save('transactions');
    window.alert = m => { (window._zzAlerts = window._zzAlerts || []).push(String(m)); };
    return {c: c.id, sA: sA.id, sB: sB.id, sB2: sB2.id, sC: sC.id, sD: sD.id};
  });

  await t.step('choosing Switch redraws the line at once: From and To appear, Scheme / Strategy goes, To waits for From', async () => {
    const r = await t.eval(async c => {
      openRecommendationForm(null, c); await new Promise(z=>setTimeout(z, 200));
      const typeSel = [...document.querySelectorAll('.alloc-line select')].find(s=>[...s.options].some(o=>o.value === 'Switch'));
      typeSel.value = 'Switch'; typeSel.dispatchEvent(new Event('change'));
      await new Promise(z=>setTimeout(z, 100));
      const line = document.querySelector('.alloc-line');
      const labels = [...line.querySelectorAll('label')].map(l=>l.textContent.trim().split(/\s+\u2014|\s+\*/)[0].trim());
      const from = document.getElementById('f_alSwFrom0'), to = document.getElementById('f_alSwTo0');
      return {labels, from: from ? [...from.options].map(o=>o.textContent) : null, toDisabled: to && to.disabled};
    }, ids.c);
    if(!r.from) throw new Error('no From after choosing Switch: ' + r.labels.join(', '));
    if(r.labels.indexOf('Scheme / Strategy') >= 0) throw new Error('Scheme / Strategy still asked');
    if(!r.toDisabled) throw new Error('To is open before From');
    const f = r.from.join(' | ');
    if(!/ZZ Alpha Flexi Cap Fund · Folio F-77 — ₹2,50,000/.test(f) || !/ZZ Beta Midcap Fund · Folio B-12 — ₹80,000/.test(f)) throw new Error(f);
    return 'From offers ' + (r.from.length - 1) + ' holdings: ' + f;
  });

  await t.step('From = the Flexi Cap: To offers the same fund house\'s other funds; choosing it fills the fund details', async () => {
    const r = await t.eval(async ({sA, sB}) => {
      const from = document.getElementById('f_alSwFrom0');
      from.value = [...from.options].find(o=>/Alpha Flexi/.test(o.textContent)).value; from.dispatchEvent(new Event('change'));
      await new Promise(z=>setTimeout(z, 100));
      const to = document.getElementById('f_alSwTo0');
      const opts = [...to.options].filter(o=>o.value).map(o=>o.textContent.split(' \u2014 ')[0]);
      to.value = sB; to.dispatchEvent(new Event('change'));
      await new Promise(z=>setTimeout(z, 100));
      const l = window._allocDraft.schemes[0];
      return {opts, toDisabled: to.disabled, l: {schemeId: l.schemeId === sA, folio: l.folioNumber, to: l.toSchemeId === sB, obj: l.fundObjective, cat: l.fundCategory}};
    }, ids);
    if(r.opts.join() !== 'ZZ Alpha Liquid Fund,ZZ Alpha Short Duration Fund') throw new Error('To offers ' + r.opts.join(', '));
    if(!r.l.schemeId || r.l.folio !== 'F-77' || !r.l.to) throw new Error(JSON.stringify(r.l));
    if(r.l.obj !== 'ZZ objective of ZZ Alpha Short Duration Fund' || r.l.cat !== 'Debt') throw new Error('details ' + JSON.stringify(r.l));
    return 'To: ' + r.opts.join(', ') + '; line from Flexi Cap (F-77) to Short Duration, its details';
  });

  await t.step('both are required, and a switch cannot move more than the holding; then it saves', async () => {
    const r = await t.eval(async ({c, sB}) => {
      const d = window._allocDraft, l = d.schemes[0];
      const keep = l.toSchemeId;
      l.toSchemeId = ''; window._zzAlerts = []; await saveRecommendation('');
      const noTo = window._zzAlerts.slice();
      l.toSchemeId = keep; l.amount = '300000'; window._zzAlerts = []; await saveRecommendation('');
      const over = window._zzAlerts.slice();
      l.amount = '100000'; window._zzAlerts = []; await saveRecommendation('');
      const rec = (await sget('recommendations', [])).filter(x=>x.clientId === c).pop();
      const s = rec && rec.schemes[0];
      return {noTo, over, after: window._zzAlerts, id: rec && rec.id, s: s && {type: s.transactionType, from: s.schemeName, folio: s.folioNumber, to: s.toSchemeId === sB, toName: s.toSchemeName, key: !!s.switchFromKey, val: s.switchFromValue}};
    }, ids);
    if(!/moves into/.test(r.noTo.join())) throw new Error('saved without To: ' + JSON.stringify(r.noTo));
    if(!/cannot move more than the holding/.test(r.over.join())) throw new Error('saved ₹3 L out of ₹2.5 L: ' + JSON.stringify(r.over));
    if(!r.s || r.s.type !== 'Switch' || r.s.from !== 'ZZ Alpha Flexi Cap Fund' || r.s.folio !== 'F-77' || !r.s.to || r.s.toName !== 'ZZ Alpha Short Duration Fund' || !r.s.key || r.s.val !== 250000)
      throw new Error(JSON.stringify(r));
    ids.rec = r.id;
    return 'refused without To, refused above ₹2,50,000; saved From Flexi Cap (F-77) → Short Duration';
  });

  await t.step('without From it is refused too; choosing another type takes From and To away', async () => {
    const r = await t.eval(async ({c, sB}) => {
      closeModal();
      openRecommendationForm(null, c); await new Promise(z=>setTimeout(z, 150));
      const d = window._allocDraft;
      Object.assign(d.schemes[0], {transactionType: 'Switch', toSchemeId: sB, schemeName: 'ZZ typed fund', amount: '1000'});
      window._zzAlerts = []; await saveRecommendation('');
      const noFrom = window._zzAlerts.slice();
      allocLineChanged(0, 'transactionType', 'Purchase');
      const l = d.schemes[0];
      const back = {to: l.toSchemeId, scheme: !!document.querySelector('.alloc-line [id^="f_alScheme"]'), from: !!document.getElementById('f_alSwFrom0')};
      closeModal();
      return {noFrom, back};
    }, ids);
    if(!/which of the client\u2019s funds/.test(r.noFrom.join())) throw new Error('saved without From: ' + JSON.stringify(r.noFrom));
    if(r.back.to || r.back.from || !r.back.scheme) throw new Error(JSON.stringify(r.back));
    return 'refused without From; Purchase brings back Scheme / Strategy and drops From/To';
  });

  await t.step('the client\'s document and the transaction say from → to; a completed switch moves the money', async () => {
    const r = await t.eval(async ({c, rec, sA, sB, sC}) => {
      const R = DB.recommendations.find(x=>x.id === rec);
      const label = orderLineLabel(R.schemes[0]);
      const aum0 = clientAum(recById(DB.clients, c));
      await allocRaiseTransactions(R);
      const t = DB.transactions.find(x=>x.recommendationId === rec);
      const tl = txnSchemeLabel(t);
      t.status = 'Completed'; await save('transactions');
      /* the ledger now says the client holds ₹80,000 of Beta Midcap; add ₹1,00,000 of Flexi Cap bought earlier to switch out of */
      DB.transactions.push({id: uid('TXN'), clientId: c, transactionType: 'Purchase', schemeId: sA, folioNumber: 'F-77', amount: '250000', status: 'Completed', initiatedDate: '2026-01-01', createdAt: new Date().toISOString()});
      const folios = clientFolios(recById(DB.clients, c)).map(f=>f.scheme + '=' + f.amount).sort();
      const aum1 = clientAum(recById(DB.clients, c));
      return {label, tl, txn: {from: t.schemeId === sA, to: t.toSchemeId === sB, toName: t.toSchemeName, amount: t.amount, folio: t.folioNumber}, folios, aum0, aum1};
    }, ids);
    if(r.label !== 'ZZ Alpha Flexi Cap Fund \u2192 ZZ Alpha Short Duration Fund') throw new Error('order label ' + r.label);
    if(r.tl !== r.label) throw new Error('transaction label ' + r.tl);
    if(!r.txn.from || !r.txn.to || r.txn.amount !== '100000' || r.txn.folio !== 'F-77') throw new Error(JSON.stringify(r.txn));
    const want = ['ZZ Alpha Flexi Cap Fund=150000', 'ZZ Alpha Short Duration Fund=100000', 'ZZ Beta Midcap Fund=80000'];
    if(r.folios.join() !== want.join()) throw new Error('folios ' + r.folios.join(', '));
    if(r.aum1 - r.aum0 !== 250000) throw new Error('AUM moved by the switch: ' + r.aum0 + ' → ' + r.aum1);
    return 'labels "' + r.label + '"; ledger: ' + r.folios.join(', ') + '; the switch added nothing to AUM';
  });

  await t.step('a capped amount reads to the paisa, not 105738.96999999999', async () => {
    const r = await t.eval(() => {
      const html = allocSchemeLineHtml({schemeName: 'ZZ Fund', amount: '105738.96999999999', transactionType: 'Purchase'}, 0, ['Lumpsum']);
      return {html: /value="105738.97"/.test(html), paise: allocPaise(150000 - 44261.03)};
    });
    if(!r.html || r.paise !== 105738.97) throw new Error(JSON.stringify(r));
    return 'shows 105738.97';
  });
});
