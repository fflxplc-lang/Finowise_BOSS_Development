/* RIA AI — A CLIENT'S VALUE MATRIX REPORT (04-12-2026).

   Setup → Value Matrix Data: an administrator uploads the firm's monthly
   workbook (Schemes, Sectors, Themes, Returns, Framework). "value matrix
   report <client>" then builds the client's review from their holdings in
   BOSS, matched scheme by scheme to the sheet: portfolio summary, look-through
   asset and market-cap split, sector / theme tilt against the broader market,
   the equity and market-cap review against the framework for the client's
   risk profile, quartiles, returns — in chat and in a PDF drawn like the
   firm's other RIA AI PDFs.

   Steps:
     1. nothing uploaded: the report says so and estimates nothing.
     2. Setup tab: the template, then a synthetic workbook through the tab's
        own reader; counts and the preview.
     3. the report: every figure checked against hand-worked numbers (the
        market-cap split reproduces the 59.5 / 21.7 / 18.8 of the layout the
        firm sent), the unmatched holding flagged, the framework verdicts.
     4. routing: Hinglish asks, no client named → which client, "what is
        value matrix" stays out, a portfolio review still goes to its own
        report.
     5. the PDF: every section, house cover, disclaimer, approval note.
     6. no order words; an empty workbook is refused and the saved one kept.

   Synthetic data only (ZZ names). */
const path = require('path');
const fs = require('fs');
const {suite} = require('../lib/harness');
const {xlsxBook} = require('../lib/xlsx-write');
const BAD = /\b(Buy|BUY|buy|Sell|SELL|sell)\b/;

const SEED = async () => {
  const br = (DB.config.branches || ['Varanasi'])[0];
  const mk = (name, risk) => {
    const c = {id: uid('CMS'), cmsName: name, rmName: currentUser, branch: br, riskProfile: risk, createdAt: new Date().toISOString(), createdBy: currentUser};
    initState('CMS', c); DB.clients.push(c); return c;
  };
  const a = mk('Zzvm Rameshwar', 'Aggressive');
  const h = (cl, schemeName, current, isin) => DB.platformHoldings.push({id: uid('PFH'), clientId: cl.id, platform: 'finowise', schemeName, invested: current * 0.8, current, isin: isin || ''});
  h(a, 'ZZ Flexicap Fund - Regular Plan - Growth', 70000, 'INF000ZZ0001');
  h(a, 'ZZ Large & Mid Cap Fund Direct Growth', 30000);
  h(a, 'ZZ Unlisted Opportunities Fund', 10000);
  await save('clients'); await save('platformHoldings');
  return a.id;
};

const SCHEME_HEAD = ['Scheme Name', 'ISIN', 'AMC', 'SEBI Category', 'MF Type', 'Equity %', 'Foreign Equity %', 'Gold/Commodities %', 'InvITs %', 'Debt & Others %',
  'Large Cap %', 'Mid Cap %', 'Small Cap %', 'Net Equity Latest %', 'Net Equity 24M Avg %', 'Quartile 1Y', 'Quartile 3Y', 'Quartile 5Y', 'Framework Score (0-10)', 'Remarks', 'Comments'];
const fw = [['Section', 'Item', 'Risk Profile', 'Value', 'Upper tolerance', 'Lower tolerance'],
  ['Equity Allocation', 'Equity %', 'Aggressive', 82, 5, 5], ['Equity Allocation', 'Equity %', 'Moderate', 60, 5, 5],
  ['Market Cap', 'Large', 'Aggressive', 84, '', ''], ['Market Cap', 'Mid', 'Aggressive', 5, '', ''], ['Market Cap', 'Small', 'Aggressive', 11, '', ''],
  ['Market Cap', 'Small & Mid', 'Aggressive', 16, 15, 7.5],
  ['Market Cap', 'Large', 'Broader Market', 70, '', ''], ['Market Cap', 'Mid', 'Broader Market', 18, '', ''], ['Market Cap', 'Small', 'Broader Market', 12, '', ''],
  ['Theme Stance', 'FMCG', '', 'OW', '', ''], ['Theme Stance', 'IT', '', 'OW', '', ''], ['Theme Stance', 'Metal', '', 'UW', '', ''], ['Theme Stance', 'Energy', '', 'UW', '', ''],
  ['Setting', 'Stance threshold pp', '', 2, '', ''], ['Setting', 'Single AMC limit %', '', 40, '', '']];
const BOOK = xlsxBook([
  {name: 'About', rows: [['Field', 'Value'], ['Source', 'ZZ Value Research'], ['As of', {d: '2026-11-30'}]]},
  {name: 'Schemes', rows: [SCHEME_HEAD,
    ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 'ZZ AMC One', 'Flexi Cap', 'Equity', 97, '', '', '', 3, 65.1, 14.8, 20.1, '', '', 'Q4', 'Q4', '', 5.5, 'In-line', ''],
    ['ZZ Large & Mid Cap Fund - Regular Plan - Growth Option', '', 'ZZ AMC Two', 'Large & Mid Cap', 'Equity', 95, '', '', 2, 3, 46.2, 38.0, 15.8, '', '', 'Q3', 'Q1', 'Q2', 7, 'In-line', ''],
    ['ZZ Balanced Advantage Fund', '', 'ZZ AMC Two', 'Balanced Advantage', 'Hybrid', 60, '', 5, '', 35, 80, 12, 8, 42, 48, 'Q2', 'Q2', 'Q3', 6, 'In-line', '']]},
  {name: 'Sectors', rows: [['Scheme Name', 'ISIN', 'Energy', 'Financial Services', 'Information Technology'],
    ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 5, 30, 8], ['ZZ Large & Mid Cap Fund - Regular Plan - Growth Option', '', 6, 32, 7], ['Broader Market', '', 7.1, 29.3, 5.6]]},
  {name: 'Themes', rows: [['Scheme Name', 'ISIN', 'FMCG', 'IT', 'Metal', 'Energy'],
    ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 5, 8, 1, 12], ['ZZ Large & Mid Cap Fund - Regular Plan - Growth Option', '', 4, 7, 0.5, 13], ['Broader Market', '', 5.5, 6.2, 3.3, 8]]},
  {name: 'Returns', rows: [['Scheme Name', 'ISIN', 'Row', '1M', '1Y', '3Y', '5Y', 'CY2025'],
    ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 'Scheme', 0.5, 2, 12, 11, 4], ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 'Benchmark', 0.6, 5, 13, 12, 6],
    ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 'Category Average', 0.4, 3, 12.5, 11.5, 5], ['ZZ Flexicap Fund Regular Growth', 'INF000ZZ0001', 'Rank', 30, 40, 35, 28, 22],
    ['ZZ Large & Mid Cap Fund - Regular Plan - Growth Option', '', 'Scheme', 0.2, 1.8, 12.5, 10.5, 3], ['ZZ Large & Mid Cap Fund - Regular Plan - Growth Option', '', 'Benchmark', 0.3, 5.4, 13.9, 12.8, 5],
    ['Broader Market', '', 'Benchmark', 0.5, 5.16, 13.48, 12.43, 5.5]]},
  {name: 'Framework', rows: fw},
]);

suite(async t => {
  const ask = async (q) => { await t.eval(async (q) => { const el = document.getElementById('aiInput'); if(el){ el.disabled = false; el.value = q; } ai.draft = q; await aiSend(); }, q);
    return t.eval(() => { const x = ai.turns[ai.turns.length - 1] || {}; return {content: x.content || '', engine: x.engine || null, actions: (x.actions || []).map(a => a.label),
      list: ((x.ui || {}).items || []).map(i => i.label)}; }); };
  const fresh = () => t.eval(() => { aiCloseP(); navigate('dashboard'); ai.turns = []; aiClearDesk(); aiTogglePanel(); aiClearTurns(); ai.context = null; });
  const has = (a, s) => { if(a.content.indexOf(s) < 0) throw new Error('"' + s + '" not in\n' + a.content.slice(0, 2500)); };
  let cid;

  await t.home();
  await t.step('seed: an Aggressive ZZ client with three holdings (one by ISIN, one by name only, one not in the sheet)', async () => {
    cid = await t.eval(SEED);
    await fresh();
    return 'client ' + cid;
  });

  await t.step('1. nothing uploaded: the report says the workbook is missing and estimates nothing', async () => {
    const g = await t.eval(async () => (await fetch('/api/ria/value-matrix', {headers: apiHeaders()})).json());
    if(g.meta) throw new Error('a workbook is already there');
    const a = await ask('value matrix report Zzvm Rameshwar');
    if(a.engine !== 'valuematrix') throw new Error('engine ' + a.engine + ': ' + a.content.slice(0, 500));
    has(a, 'has not been uploaded yet'); has(a, 'Setup → Value Matrix Data (RIA AI)');
    if(/%/.test(a.content)) throw new Error('a figure was given without the workbook');
    return a.content.split('\n')[0];
  });

  await t.step('2. Setup tab: the template, then a synthetic workbook through the tab’s own reader', async () => {
    const tpl = await t.eval(() => { const real = downloadXlsx; let got = null; downloadXlsx = (sheets, name) => { got = {name, sheets: sheets.map(s => ({name: s.name, rows: s.rows}))}; return 1; };
      try { riaVmTemplate(); } finally { downloadXlsx = real; } return got; });
    const names = tpl.sheets.map(s => s.name).join();
    if(names !== 'About,Schemes,Sectors,Themes,Returns,Framework' || tpl.name !== 'Value_Matrix_Data_Template.xlsx') throw new Error(names);
    const f = tpl.sheets.find(s => s.name === 'Framework').rows;
    if(f.length !== 1 + 5 + 15 + 5 + 3 + 10 + 2 || f.slice(1, 31).some(r => r[3] !== '')) throw new Error('framework template: ' + JSON.stringify(f.slice(0, 4)));
    const r = await t.eval(async (bytes) => { const j = await riaVmUpload(new File([new Uint8Array(bytes)], 'ZZ value matrix.xlsx', {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
      navigate('settings', 'valuematrix'); await new Promise(r => setTimeout(r, 200));
      return {meta: j && j.meta, msg: riaVm.msg, table: (document.getElementById('vmSheets') || {}).innerText || '', schemes: (document.getElementById('vmSchemes') || {}).innerText || ''}; }, Array.from(BOOK));
    const c = (r.meta || {}).counts || {};
    if(!r.meta || r.meta.source !== 'ZZ Value Research' || r.meta.asOf !== '2026-11-30' || c.schemes !== 3 || c.sectors !== 3 || c.themes !== 3 || c.returns !== 7 || c.framework !== fw.length - 1
      || /Not in the uploaded sheet/.test(r.table) || !/ZZ Balanced Advantage Fund/.test(r.schemes) || !/65\.1 \/ 14\.8 \/ 20\.1/.test(r.schemes) || !/^✅ Loaded/.test(r.msg))
      throw new Error(JSON.stringify(r).slice(0, 1500));
    return 'template: 6 sheets, framework rows listed with no values; upload: ' + JSON.stringify(c);
  });

  t.section('the report');
  let rep;
  await t.step('3. "value matrix report <client>": summary, look-through, framework review — each figure worked by hand', async () => {
    await fresh();
    rep = await ask('value matrix report Zzvm Rameshwar');
    const a = rep;
    if(a.engine !== 'valuematrix') throw new Error('engine ' + a.engine + ': ' + a.content.slice(0, 600));
    has(a, '## Value Matrix report — Zzvm Rameshwar');
    has(a, 'Risk profile: **Aggressive**'); has(a, 'across 3 holdings'); has(a, '90.9% of the value matched');
    has(a, '| ZZ Unlisted Opportunities Fund ⚠ |');
    has(a, '| ZZ Flexicap Fund - Regular Plan - Growth | Equity | Flexi Cap |');
    has(a, '| ZZ Large & Mid Cap Fund Direct Growth | Equity | Large & Mid Cap |');
    /* 0.7 × 97 + 0.3 × 95; invits 0.3 × 2; debt 3 */
    has(a, 'Equity 96.4% · Foreign equity 0.0% · Gold/Commodities 0.0% · InvITs 0.6% · Debt & others 3.0%');
    /* equity-weighted: (67,900 × 65.1 + 28,500 × 46.2) / 96,400 … */
    has(a, '**Market cap (equity):** Large 59.5% · Mid 21.7% · Small 18.8% — broader market 70.0% / 18.0% / 12.0%');
    has(a, '| Equity Allocation | Overweight in Equity | Reduce allocation to equity |');
    has(a, '| Market Cap Review | Overweight in Small and Midcap | Reduce incremental allocation to Small and Midcaps |');
    has(a, 'appears higher than the valuation-based allocation of 82.0%');
    has(a, 'Small & Mid 40.5% vs framework 16.0% (band 8.5%–31.0%): appears high');
    /* themes: FMCG 4.7 vs 5.5 → NW vs OW; IT 7.7 vs 6.2 → NW vs OW; Metal 0.9 vs 3.3 → UW = UW; Energy 12.3 vs 8 → OW vs UW */
    has(a, '| FMCG | 4.7% | 5.5% | NW | OW | Marginal Deviation |');
    has(a, '| IT | 7.7% | 6.2% | NW | OW | Marginal Deviation |');
    has(a, '| Metal | 0.9% | 3.3% | UW | UW | In-line |');
    has(a, '| Energy | 12.3% | 8.0% | OW | UW | Subject to review |');
    has(a, '| Sectoral Review | 1 theme opposite to the valuation framework | Review the opposing themes |');
    has(a, 'Single AMC exposure above 40% (ZZ AMC One 63.6%)');
    has(a, 'No holding in foreign equities'); has(a, 'No allocation to gold');
    has(a, '1 holding (9.1% of value) not in the uploaded Value Matrix sheet');
    if(a.actions[0] !== '📄 Value Matrix report (PDF)') throw new Error('actions ' + a.actions.join());
    return 'look-through 96.4% equity; mcap 59.5 / 21.7 / 18.8; 4 theme verdicts; 3 summary rows';
  });

  t.section('routing');
  await t.step('4. Hinglish, no client, "what is", and the portfolio review route', async () => {
    const out = [];
    for(const q of ['Zzvm Rameshwar ka value matrix bana do', 'Zzvm Rameshwar value matrix pdf', 'valuematrix report for Zzvm Rameshwar']){
      await fresh(); const a = await ask(q);
      if(a.engine !== 'valuematrix' || a.content.indexOf('## Value Matrix report — Zzvm Rameshwar') < 0) throw new Error(q + ' → ' + a.engine + ': ' + a.content.slice(0, 300));
      out.push(q);
    }
    await fresh();
    const n = await ask('value matrix report');
    if(n.engine !== 'valuematrix' || n.content.indexOf('Which client’s **Value Matrix report**') < 0) throw new Error('no client: ' + n.content.slice(0, 300));
    await fresh();
    const w = await ask('what is value matrix?');
    if(w.engine === 'valuematrix') throw new Error('"what is value matrix?" was taken: ' + w.content.slice(0, 300));
    await fresh();
    const d = await ask('portfolio review Zzvm Rameshwar');
    if(d.engine === 'valuematrix' || /Value Matrix report/.test(d.content)) throw new Error('portfolio review was taken over');
    return out.length + ' asks → the report; no client → "which client"; "what is" and "portfolio review" left alone';
  });

  await t.step('5. the PDF: house cover, every section, disclaimer and approval', async () => {
    await fresh();
    await ask('value matrix report Zzvm Rameshwar');
    const r = await t.eval(async () => {
      const ti = ai.turns.map((x, i) => x.vm ? i : -1).filter(i => i >= 0).pop();
      const real = downloadPdf; let got = null;
      downloadPdf = (blocks, file, opts) => { got = {file, blocks, raw: pdfRender(blocks, opts)}; };
      try { await riaVmPdf(ti); } finally { downloadPdf = real; }
      const text = (got.raw.match(/\((?:\\.|[^\\)])*\) Tj/g) || []).map(s => s.slice(1, -4).replace(/\\([0-7]{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\(.)/g, '$1')).join(' ');
      window.__vmPdf = got.raw;
      return {file: got.file, types: got.blocks.map(b => b.t), pages: (got.raw.match(/\/Type \/Page\b/g) || []).length, text};
    });
    const want = [/Value Matrix Portfolio Review/, /Zzvm Rameshwar/, /Risk profile: Aggressive/, /Review summary/, /Portfolio summary/, /Mutual fund category wise allocation/, /AMC wise allocation/,
      /Asset allocation and market cap break-up \(scheme wise\)/, /portfolio level/, /Macro-economic sector allocation/, /Portfolio market cap allocation/, /1\. Portfolio.s equity allocation review/,
      /2\. Portfolio.s market cap tilt review/, /3\. Portfolio.s sectoral tilt review/, /Subject to review/, /Scheme quartile ranking/, /Important points to remember/, /Portfolio returns/,
      /Portfolio \(weighted\)/, /1\.94%/, /5\.16%/, /Trailing returns/, /Disclaimer · Advisor approval/, /human advisor/, /Trim \/ Reduce/, /59\.5%/, /40\.5%/];
    const miss = want.filter(x => !x.test(r.text));
    if(!/^Value_Matrix_Zzvm_Rameshwar_\d{4}-\d{2}-\d{2}\.pdf$/.test(r.file) || r.types[0] !== 'cover' || r.pages < 4 || miss.length)
      throw new Error('missing ' + miss.join(' ') + ' ' + JSON.stringify({file: r.file, pages: r.pages, types: r.types}) + '\n' + r.text.slice(0, 1500));
    if(process.env.VM_SHOTS){ const raw = await t.eval(() => Array.from(window.__vmPdf, c => c.charCodeAt(0) & 0xFF)); fs.writeFileSync(path.join(process.env.VM_SHOTS, 'value-matrix.pdf'), Buffer.from(raw)); }
    if(BAD.test(r.text)) throw new Error('order word in the PDF: ' + r.text.match(new RegExp('.{60}' + BAD.source + '.{60}'))[0]);
    if(/[A-Z]{5}[0-9]{4}[A-Z]/.test(r.text)) throw new Error('a PAN-shaped value in the PDF');
    return r.file + ': ' + r.pages + ' pages, ' + r.types.length + ' blocks';
  });

  await t.step('6. no order words in the chat answer; an empty workbook is refused and the saved one kept', async () => {
    t.expectConsole(/status of 400/);
    if(BAD.test(rep.content)) throw new Error('order word: ' + rep.content.match(new RegExp('.{40}' + BAD.source + '.{40}'))[0]);
    const r = await t.eval(async () => {
      const p = await fetch('/api/ria/value-matrix', {method: 'PUT', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify({file: 'empty.xlsx', schemes: []})});
      const g = await (await fetch('/api/ria/value-matrix', {headers: apiHeaders()})).json();
      return {status: p.status, kept: g.meta && g.meta.counts.schemes};
    });
    if(r.status !== 400 || r.kept !== 3) throw new Error(JSON.stringify(r));
    return 'empty upload → 400; the saved workbook still has 3 schemes';
  });
});
