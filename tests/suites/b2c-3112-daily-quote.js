/* 31-12-2026 — "how to change the quote in every day according to us" / "admin can set it". Synthetic data only. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  const shown = () => t.eval(()=>{ localStorage.setItem('boss.dashTab', 'home'); navigate('dashboard'); const b = document.querySelector('.dt-quote');
    return {text: b.querySelector('.dt-quote-t').textContent, by: (b.querySelector('.dt-quote-by') || {}).textContent || '', btn: !!b.querySelector('.dt-edit-quote')}; });
  await t.step('an admin sees Change quote on the banner', async () => {
    const r = await shown(); if(!r.btn) throw new Error(JSON.stringify(r)); return r.text;
  });
  await t.step('a quote set for today is shown today, to everybody', async () => {
    await t.eval(async ()=>{ await dtQuoteSaveDated({date: dtToday(), text: 'ZZ Today we serve the client first', by: 'ZZ Founder'}); });
    const r = await shown();
    if(r.text !== '“ZZ Today we serve the client first”' || !/ZZ Founder/.test(r.by)) throw new Error(JSON.stringify(r));
    return r.text + ' ' + r.by;
  });
  await t.step('setting the date again replaces it; removing it falls back to the list', async () => {
    const r = await t.eval(async ()=>{
      await dtQuoteSaveDated({date: dtToday(), text: 'ZZ Second', by: ''});
      const n = DB.config.dashHome.quotes.filter(q=>q.date === dtToday()).length;
      const a = dtQuote()[0];
      await dtQuoteRemoveDated(dtToday());
      return {n, a, after: dtQuote()[0]};
    });
    if(r.n !== 1 || r.a !== 'ZZ Second' || r.after === 'ZZ Second') throw new Error(JSON.stringify(r));
    return 'one per date · removed → ' + r.after;
  });
  await t.step('"only our quotes": every day of the year shows one from our list, and dated quotes are kept', async () => {
    const r = await t.eval(async ()=>{
      await dtQuoteSaveDated({date: '2099-01-01', text: 'ZZ Future', by: ''});
      await dtQuoteSaveList({lines: ['ZZ One — A', 'ZZ Two — B', 'ZZ Three'], only: true});
      const ours = new Set(['ZZ One', 'ZZ Two', 'ZZ Three']); const seen = new Set();
      const real = dtToday; let bad = 0;
      for(let i = 0; i < 40; i++){ const d = new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10); dtToday = () => d; const q = dtQuote()[0]; if(!ours.has(q)) bad++; seen.add(q); }
      dtToday = () => '2099-01-01'; const future = dtQuote()[0];
      dtToday = real;
      return {bad, seen: seen.size, future, kept: DB.config.dashHome.quotes.some(q=>q.date === '2099-01-01'), only: DB.config.dashHome.quotesOnly};
    });
    if(r.bad || r.seen !== 3 || r.future !== 'ZZ Future' || !r.kept || !r.only) throw new Error(JSON.stringify(r));
    return 'all 40 days from our 3, turning · a dated quote still wins on its day';
  });
  await t.step('not an admin: no button, and saving is refused', async () => {
    const r = await t.eval(async ()=>{
      const realAdmin = isAdmin; window.alert = () => {};
      isAdmin = () => false;
      try {
        localStorage.setItem('boss.dashTab', 'home'); navigate('dashboard');
        const btn = !!document.querySelector('.dt-quote .dt-edit-quote');
        const ok = await dtQuoteSaveDated({date: dtToday(), text: 'ZZ Not allowed', by: ''});
        return {btn, ok, there: DB.config.dashHome.quotes.some(q=>q.text === 'ZZ Not allowed')};
      } finally { isAdmin = realAdmin; }
    });
    if(r.btn || r.ok || r.there) throw new Error(JSON.stringify(r));
    return 'no button, save refused';
  });
});
