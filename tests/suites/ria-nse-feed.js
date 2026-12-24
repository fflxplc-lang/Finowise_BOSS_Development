/* NSE FEED — THE COOKIE NSE ASKS FOR, AND WHAT THE CHAT SHOWS (24-12-2026).

   NSE's API answers 401 / 403 (or sends an HTML page) to a visitor who has not
   opened the site first. The FII / DII read sent no cookie, so on a real
   server the Market Pulse could only ever say "FII / DII: not available — NSE
   answered 401". Both NSE reads now share nseGet(): on 401 / 403 / HTML it
   takes the cookies from the site's home page and asks once more.

   A local fake NSE (run.sh points CRM_NSE_FIIDII_URL at it) answers 401 until
   the request carries the cookie its home page sets — the way the real site
   does. No test reaches the internet.
     1. the admin feed check reads FII / DII through the cookie dance (home
        page visited once, the API twice);
     2. the engine's market pulse shows the table as gross purchases / gross
        sales / net, "As of <date> · Source: NSE", and no Buy / Sell;
     3. nothing about a client is in any request NSE received.
   Synthetic data only. */
const path = require('path');
const fs = require('fs');
const http = require('http');
const {spawn} = require('child_process');
const {suite} = require('../lib/harness');
const BASE = Number(process.env.BOSS_PORT || 3000);
const DATA_PORT = BASE + 311, ENGINE_PORT = BASE + 400;
const ROOT = path.join(__dirname, '..', '..');
const DBFILE = path.join(ROOT, 'tests', '.work', 'ria-nse-feed-' + BASE + '.sqlite');
const BAD = /\b(Buy|BUY|buy|Sell|SELL|sell)\b/;
const hits = [];
const nse = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), ck = String(req.headers.cookie || '');
  hits.push({path: u.pathname, cookie: ck, url: req.url});
  if(u.pathname === '/'){ res.setHeader('Set-Cookie', ['nsit=zz-test-cookie; Path=/; HttpOnly', 'nseappid=zz-app; Path=/']); res.setHeader('Content-Type', 'text/html'); return res.end('<html>NSE</html>'); }
  if(u.pathname === '/api/fiidiiTradeReact'){
    if(!/nsit=zz-test-cookie/.test(ck) || !/nseappid=zz-app/.test(ck)){ res.statusCode = 401; return res.end('{}'); }
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify([{buyValue: '18000.50', category: 'DII', date: '23-Dec-2026', netValue: '1500.25', sellValue: '16500.25'},
      {buyValue: '12000.00', category: 'FII/FPI', date: '23-Dec-2026', netValue: '-800.00', sellValue: '12800.00'}]));
  }
  res.statusCode = 404; res.end('{}');
});

suite(async t => {
  await new Promise(r => nse.listen(DATA_PORT, '127.0.0.1', r));
  let engine = null;
  try {
    await t.home();
    await t.step('1. the feed check reads FII / DII through the cookie NSE sets (home page once, then the API with the cookie)', async () => {
      const r = await t.eval(async () => (await fetch('/api/ria/research/feeds', {headers: apiHeaders()})).json());
      const f = (r.feeds || []).find(x => /NSE FII/.test(x.feed)) || {};
      const api = hits.filter(h => h.path === '/api/fiidiiTradeReact'), home = hits.filter(h => h.path === '/');
      if(!f.ok || !/DII 23-Dec-2026/.test(f.detail || '') || api.length !== 2 || home.length !== 1 || api[0].cookie || !/nsit=zz-test-cookie/.test(api[1].cookie)) throw new Error(JSON.stringify({f, hits}));
      return f.detail + ' — ' + api.length + ' API calls (401 without the cookie, 200 with it), home page ' + home.length + '×';
    });

    await t.step('2. the market pulse: FII / DII table, As of · Source: NSE, no Buy / Sell', async () => {
      try { fs.mkdirSync(path.dirname(DBFILE), {recursive: true}); fs.unlinkSync(DBFILE); } catch(e){}
      engine = spawn('python3', ['-m', 'ria_engine.server'], {cwd: ROOT, env: Object.assign({}, process.env, {RIA_ENGINE_PORT: String(ENGINE_PORT), RIA_ENGINE_DB: DBFILE, RIA_ENGINE_TOKEN: ''}), stdio: ['ignore', 'ignore', 'pipe']});
      let up = false;
      for(let i = 0; i < 50 && !up; i++){ up = await new Promise(res => http.get({host: '127.0.0.1', port: ENGINE_PORT, path: '/health'}, r => { r.resume(); res(r.statusCode === 200); }).on('error', () => res(false))); if(!up) await t.wait(200); }
      if(!up) throw new Error('engine did not start');
      const a = await t.eval(async () => { aiCloseP(); navigate('dashboard'); ai.turns = []; aiClearDesk(); aiTogglePanel(); aiClearTurns(); riaEng.up = null; await riaEngStatus(true);
        const el = document.getElementById('aiInput'); if(el){ el.disabled = false; el.value = 'FII DII data'; } ai.draft = 'FII DII data'; await aiSend();
        return String((ai.turns[ai.turns.length - 1] || {}).content || ''); });
      if(!/\*\*FII \/ DII cash flows \(₹ crore, 23-Dec-2026\)\*\*/.test(a) || !/\| Category \| Gross purchases \| Gross sales \| Net \|/.test(a) || !/\| FII\/FPI \| 12,000\.00 \| 12,800\.00 \| \*\*−800\.00\*\* \|/.test(a)
        || !/_As of 23-Dec-2026 · Source: NSE \(provisional FII \/ DII cash-market data\)_/.test(a) || BAD.test(a)) throw new Error(a.slice(0, 1500));
      return a.split('\n').find(l => /As of 23-Dec/.test(l));
    });

    await t.step('3. NSE received no client data: only the API path and its cookies', async () => {
      /* the same fake port also serves AMFI's NAVAll.txt / mfapi for the feed check: only NSE's paths are looked at */
      const mine = hits.filter(h => h.path === '/' || h.path.startsWith('/api/')), odd = mine.filter(h => h.url !== '/' && h.url !== '/api/fiidiiTradeReact');
      if(odd.length) throw new Error(JSON.stringify(odd));
      return mine.length + ' NSE requests, all to / or /api/fiidiiTradeReact with no query';
    });
  } finally { if(engine) engine.kill(); nse.close(); }
  if(t.errors && t.errors.length) throw new Error(t.errors.join('\n'));
});
