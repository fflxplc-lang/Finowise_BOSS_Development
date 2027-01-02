/* THE REVIEW REPORT'S EQUITY / HYBRID / DEBT / OTHERS SPLIT (29-12-2026).

   The values were right but schemes sat under the wrong type: the type was
   guessed from words anywhere in the category and the scheme name, so the
   statement's own category lost to the name (an "Equity: Sectoral"
   Commodities fund went to Others, a multi-asset fund that holds gold to
   Others, an "Others: Index Funds" scheme to Equity). The class the
   statement names now decides. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.step('the statement\'s category decides the type', async () => {
    const bad = await t.eval(() => {
      const cases = [
        ['ICICI Prudential Commodities Fund - Growth', 'Equity: Sectoral', 'Equity'],
        ['ICICI Prudential Multi-Asset Fund', 'Hybrid - Multi Asset Allocation (Equity, Debt, Gold)', 'Hybrid'],
        ['ICICI Prudential Equity & Debt Fund - Growth', 'Hybrid: Aggressive Hybrid', 'Hybrid'],
        ['UTI Nifty 50 Index Fund', 'Others: Index Funds', 'Others'],
        ['Motilal Oswal Nasdaq 100 FOF', 'Other - FoF Overseas', 'Others'],
        ['Kotak Equity Arbitrage Fund', 'Hybrid: Arbitrage', 'Hybrid'],
        ['SBI Equity Hybrid Fund', 'Hybrid Scheme - Aggressive Hybrid Fund', 'Hybrid'],
        ['HDFC Corporate Bond Fund', 'Debt - Corporate Bond', 'Debt'],
        ['Parag Parikh Flexi Cap Fund', 'Equity - Flexi Cap', 'Equity'],
        ['Mirae Asset Banking and Financial Services', 'Equity: Sectoral - Banking', 'Equity'],
        ['ICICI Prudential Retirement Fund - Pure Equity Plan', 'Solution Oriented: Retirement Fund', 'Equity'],
        ['HDFC Retirement Savings Fund - Hybrid Debt Plan', 'Solution Oriented: Retirement Fund', 'Debt'],
        // no class word in the category (NJ's Sub Type): the category, then the name
        ['ICICI Prudential Equity & Debt Fund', 'Aggressive Hybrid', 'Hybrid'],
        ['Axis Liquid Fund', 'Liquid', 'Debt'],
        ['Nippon India Gold Savings Fund', 'FoF Domestic', 'Others'],
        // no category at all: the name
        ['ICICI Prudential Equity & Debt Fund', '', 'Hybrid'],
        ['ICICI Prudential Commodities Fund', '', 'Equity'],
        ['Quant Multi Asset Fund (gold)', '', 'Hybrid'],
        ['Kotak Silver ETF FoF', '', 'Others'],
        ['Axis Bluechip Fund', 'Mutual Fund', 'Equity'],
      ];
      return cases.map(([n, c, want]) => ({n, c, want, got: ReviewReport._review.mfType(n, c)})).filter(x => x.got !== x.want);
    });
    if(bad.length) throw new Error(bad.map(x => x.n + ' [' + x.c + '] → ' + x.got + ', want ' + x.want).join('\n'));
    return '20 schemes, each in its statement\'s type';
  });

  await t.step('the report\'s totals follow the category, and a reviewer\'s choice still wins', async () => {
    const r = await t.eval(() => {
      const row = (name, cat, cur) => ({platform: 'Finowise', platform_key: 'finowise', product: 'MF', security_name: name, category: cat, current_value: cur, invested: cur / 2});
      const hs = [row('ZZ Commodities Fund', 'Equity: Sectoral', 100), row('ZZ Multi Asset Gold', 'Hybrid - Multi Asset', 200),
        row('ZZ Nifty Index', 'Others: Index Funds', 300), row('ZZ Corporate Bond', 'Debt - Corporate Bond', 400),
        Object.assign(row('ZZ Flexi Cap', 'Equity - Flexi Cap', 50), {_type: 'Others'})];
      const f = ReviewReport._review.figures(hs, []);
      const p = f.mf instanceof Map ? f.mf.get('Finowise') : (f.mf || {}).Finowise || Object.values(f.mf || {})[0];
      return p ? p.value : JSON.stringify(Object.keys(f));
    });
    if(typeof r === 'string') throw new Error('no MF figures: ' + r);
    if(r.Equity !== 100 || r.Hybrid !== 200 || r.Others !== 350 || r.Debt !== 400) throw new Error(JSON.stringify(r));
    return JSON.stringify(r);
  });
});
