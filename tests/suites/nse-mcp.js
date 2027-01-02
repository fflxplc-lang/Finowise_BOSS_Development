/* NSE MARKET DATA OVER MCP (24-12-2026). Synthetic data only.
   Asked: "integrate NSE MCP so that I get the data from it, add this in my setup connector, and also the market
   snapshot comes from here". NSE's servers (mcp.nseindia.in) are stood in for by a local MCP server that speaks
   the protocol the way NSE does: Streamable HTTP, a session id from initialize, answers as SSE, Accept must name
   both types, the result one text block of JSON, errors "soft" inside a successful result, a bare number from
   get_ltp_by_date, and a session that expires (404) and must be reopened.
   - Setup › Market Data has the NSE card; NSE's addresses are filled in; Save + Test lists both servers' tools
     and the index levels
   - enabled: the Market Snapshot's Nifty 50 and the board's Nifty 50 / Bank / IT / India VIX are NSE's, named so;
     Sensex stays on its feed
   - Try a tool: a tool's answer, a bare number, a soft error reported, not shown as data
   - an expired session is reopened without the caller noticing
   - NSE down: the cards keep their feed and the page says NSE was not used; disabled: NSE is not asked at all */
const http = require('http');
const {suite} = require('../lib/harness');

const BASE = Number(process.env.BOSS_PORT || 3000);
const FEED_PORT = BASE + 317, NSE_PORT = BASE + 337;

function chart(symbol, prev, last){
  const now = Date.now(), t = [], c = [];
  for(let i = 29; i >= 0; i--){ t.push(Math.floor((now - 60000 - i * 300000) / 1000)); c.push(i ? prev : last); }
  return {chart:{result:[{meta:{symbol, currency:'INR', regularMarketPrice:last, previousClose:prev, regularMarketTime:Math.floor(now / 1000)},
    timestamp:t, indicators:{quote:[{close:c}]}}], error:null}};
}
const CHARTS = {'^NSEI': chart('^NSEI', 22000, 22100), '^BSESN': chart('^BSESN', 74800, 74550), '^NSEBANK': chart('^NSEBANK', 50000, 50100),
  'GC=F': chart('GC=F', 2000, 2002), 'SI=F': chart('SI=F', 30, 30.3), 'CL=F': chart('CL=F', 80, 79), 'INR=X': chart('INR=X', 85, 85)};
const feed = http.createServer((req, res) => {
  const m = new URL(req.url, 'http://x').pathname.match(/^\/v8\/finance\/chart\/(.+)$/);
  const ch = m && CHARTS[decodeURIComponent(m[1])];
  res.setHeader('Content-Type', 'application/json');
  if(!ch){ res.statusCode = 404; return res.end('{"chart":{"result":null}}'); }
  res.end(JSON.stringify(ch));
});

/* ---- the stand-in NSE MCP server ---- */
const nse = {calls: [], down: false, sessions: new Set(), expireNext: false, n: 0};
const IST = (() => { const d = new Date(Date.now() + 330 * 60000 - 60000); return d.toISOString().slice(0, 19).replace('T', ' '); })();
const TOOLS = {
  rt: [
    {name: 'cm_get_live_indices', description: 'Live values of NSE indices.', inputSchema: {type: 'object', properties: {}, required: []}},
    {name: 'cm_get_stock_quote', description: 'Quote for one security. Unknown symbols return an error.', inputSchema: {type: 'object', properties: {symbol: {type: 'string', description: 'NSE symbol'}}, required: ['symbol']}},
    {name: 'nse_get_market_movers', description: 'Gainers and losers.', inputSchema: {type: 'object', properties: {index: {type: 'string'}, limit: {type: 'integer'}}, required: ['index', 'limit']}},
  ],
  hist: [
    {name: 'get_ltp_by_date', description: 'Closing price of a symbol on a date.', inputSchema: {type: 'object', properties: {symbol: {type: 'string'}, date: {type: 'string'}}, required: ['symbol', 'date']}},
    {name: 'get_52_week_high_low', description: '52-week range.', inputSchema: {type: 'object', properties: {symbol: {type: 'string'}}, required: ['symbol']}},
  ],
};
function toolAnswer(server, name, args){
  if(name === 'cm_get_live_indices') return JSON.stringify({updatedAt: IST, data: [
    {indexName: 'NIFTY 50', last: '24,512.40', variation: '130.50', percentChange: '0.54', previousClose: '24381.90', timeVal: IST},
    {indexName: 'NIFTY BANK', last: 52110.15, variation: -88.2, percentChange: -0.17, previousClose: 52198.35, timeVal: IST},
    {indexName: 'NIFTY IT', last: 41020, variation: 210, percentChange: 0.51, previousClose: 40810, timeVal: IST},
    {indexName: 'INDIA VIX', last: 13.42, variation: -0.31, percentChange: -2.26, previousClose: 13.73, timeVal: IST}]});
  if(name === 'cm_get_stock_quote') return args.symbol === 'ZZNOPE' ? JSON.stringify({error: 'Symbol not found: ZZNOPE', hint: 'Use search_symbols'})
    : JSON.stringify({symbol: args.symbol, lastPrice: 1234.5, change: 12.3, pChange: 1.01});
  if(name === 'nse_get_market_movers') return JSON.stringify({index: args.index, limit: args.limit, gainers: [{symbol: 'ZZGAIN', pChange: 4.2}]});
  if(name === 'get_ltp_by_date') return '1167.7';
  if(name === 'get_52_week_high_low') return JSON.stringify({symbol: args.symbol, high52: 1500, low52: 900});
  return null;
}
const nseSrv = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => body += d);
  req.on('end', () => {
    const server = /bhavcopy/.test(req.url) ? 'hist' : 'rt';
    if(nse.down){ res.statusCode = 502; return res.end('Bad Gateway'); }
    if(!/application\/json/.test(req.headers.accept || '') || !/text\/event-stream/.test(req.headers.accept || '')){ res.statusCode = 400; return res.end('Accept'); }
    let msg; try { msg = JSON.parse(body); } catch(e){ res.statusCode = 400; return res.end('json'); }
    nse.calls.push({server, method: msg.method, tool: msg.params && msg.params.name, args: msg.params && msg.params.arguments, sid: req.headers['mcp-session-id'] || '', ua: req.headers['user-agent'] || ''});
    if(msg.method === 'initialize'){
      const sid = 'ZZSID-' + (++nse.n); nse.sessions.add(sid);
      res.setHeader('Content-Type', 'application/json'); res.setHeader('Mcp-Session-Id', sid);
      return res.end(JSON.stringify({jsonrpc: '2.0', id: msg.id, result: {protocolVersion: '2025-06-18', capabilities: {tools: {}},
        serverInfo: {name: server === 'rt' ? 'cm-market-mcp' : 'nse-bhavcopy-redis-mcp', version: '1.0.0'}, instructions: 'ZZ synthetic NSE'}}));
    }
    const sid = req.headers['mcp-session-id'];
    if(!sid || !nse.sessions.has(sid)){ res.statusCode = 404; return res.end('java.lang.IllegalStateException: Session not found'); }
    if(msg.method === 'notifications/initialized'){ res.statusCode = 202; return res.end(); }
    if(nse.expireNext && msg.method === 'tools/call'){ nse.expireNext = false; nse.sessions.delete(sid); res.statusCode = 404; return res.end('Session not found'); }
    let result;
    if(msg.method === 'tools/list') result = {tools: TOOLS[server]};
    else if(msg.method === 'tools/call'){
      const text = toolAnswer(server, msg.params.name, msg.params.arguments || {});
      if(text == null){ res.setHeader('Content-Type', 'text/event-stream'); return res.end('event: message\ndata: ' + JSON.stringify({jsonrpc: '2.0', id: msg.id, error: {code: -32602, message: 'Unknown tool: ' + msg.params.name}}) + '\n\n'); }
      result = {content: [{type: 'text', text}], isError: false};
    } else result = {};
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('id: 1\nevent: message\ndata: ' + JSON.stringify({jsonrpc: '2.0', id: msg.id, result}) + '\n\n');
  });
});

suite(async t => {
  await new Promise(r => feed.listen(FEED_PORT, '127.0.0.1', r));
  await new Promise(r => nseSrv.listen(NSE_PORT, '127.0.0.1', r));
  try {
  await t.home();
  const RT = 'http://127.0.0.1:' + NSE_PORT + '/cmmkt/mcp', HIST = 'http://127.0.0.1:' + NSE_PORT + '/bhavcopy/cm/mcp';
  const put = (body) => t.eval(async (b) => (await fetch('/api/connections/nsemcp', {method: 'PUT', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify(b)})).json(), body);
  const get = (path) => t.eval(async (p) => (await fetch(p, {headers: apiHeaders(), cache: 'no-store'})).json(), path);
  const call = (b) => t.eval(async (b) => (await fetch('/api/nse/call', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify(b)})).json(), b);

  await t.step('Setup › Market Data has the NSE card, NSE\'s two addresses filled in, and a tool panel', async () => {
    const r = await t.eval(async () => {
      navigate('integrations'); await new Promise(z=>setTimeout(z, 600));
      const def = connectorDef('nsemcp');
      connState.openId = 'nsemcp'; connRedraw(); await new Promise(z=>setTimeout(z, 200));
      const val = k => (document.getElementById('conn_nsemcp_' + k) || {}).value;
      return {def: def && def.channel, kind: def && def.kind, rt: val('rtUrl'), hist: val('histUrl'), token: !!document.getElementById('conn_nsemcp_token'),
        panel: /What NSE serves/i.test(document.body.innerText) && /Try a tool/i.test(document.body.innerText)};
    });
    if(r.def !== 'Market Data' || r.kind !== 'mcp') throw new Error(JSON.stringify(r));
    if(r.rt !== 'https://mcp.nseindia.in/cmmkt/mcp' || r.hist !== 'https://mcp.nseindia.in/bhavcopy/cm/mcp' || !r.token || !r.panel) throw new Error(JSON.stringify(r));
    return 'in Market Data; ' + r.rt + ' and ' + r.hist;
  });

  await t.step('Test Connection: the handshake and the tools of both servers, and the index levels — a real MCP session', async () => {
    await put({config: {rtUrl: RT, histUrl: HIST}, enabled: false});
    const r = await t.eval(async () => (await fetch('/api/connections/nsemcp/test', {method: 'POST', headers: apiHeaders()})).json());
    if(!r.ok) throw new Error(r.message);
    if(!/cm-market-mcp, 3 tools/.test(r.message) || !/nse-bhavcopy-redis-mcp, 2 tools/.test(r.message) || !/NIFTY 50 24512\.4/.test(r.message) || !/INDIA VIX 13\.42/.test(r.message))
      throw new Error(r.message);
    if(!/Enable this channel/.test(r.message)) throw new Error('not told to enable: ' + r.message);
    const init = nse.calls.filter(c => c.method === 'initialize').length, withSid = nse.calls.filter(c => c.method === 'tools/list' && /^ZZSID-/.test(c.sid)).length;
    if(init < 2 || !withSid) throw new Error('no session: ' + JSON.stringify(nse.calls.slice(0, 6)));
    if(!/BOSS-CRM/.test(nse.calls[0].ua)) throw new Error('UA: ' + nse.calls[0].ua);
    return r.message.slice(0, 260);
  });

  await t.step('disabled: the Market Snapshot does not ask NSE', async () => {
    nse.calls = [];
    const s = await get('/api/market/snapshot?refresh=1');
    const n = s.items.find(i => i.key === 'nifty');
    if(nse.calls.length || s.nse || n.source) throw new Error('NSE asked while disabled: ' + JSON.stringify({calls: nse.calls.length, nse: s.nse, n}));
    return 'Nifty ' + n.price + ' from the feed; NSE not called';
  });

  await t.step('enabled: the Snapshot\'s Nifty 50 is NSE\'s, named so, with its trend; Sensex keeps its feed', async () => {
    await put({enabled: true});
    const s = await get('/api/market/snapshot?refresh=1');
    const n = s.items.find(i => i.key === 'nifty'), x = s.items.find(i => i.key === 'sensex');
    if(n.price !== 24512.4 || n.change !== 130.5 || n.changePct !== 0.54 || n.trend !== 'Positive' || !/NSE/.test(n.source || '')) throw new Error('nifty: ' + JSON.stringify(n));
    if(x.price !== 74550 || x.source) throw new Error('sensex: ' + JSON.stringify(x));
    if(!s.nse || !s.nse.ok) throw new Error('nse: ' + JSON.stringify(s.nse));
    const tm = Date.parse(n.time), age = (Date.now() - tm) / 60000;
    if(!(age > -1 && age < 5)) throw new Error('IST time read wrongly: ' + n.time);
    const html = await t.eval(async () => { await mktFill('piMarketZZ', {}); const d = document.createElement('div'); d.id = 'zzMkt'; document.body.appendChild(d);
      const j = await (await fetch('/api/market/snapshot', {headers: apiHeaders()})).json(); d.innerHTML = mktCardsHtml(j) + mktSourceHtml(j); const out = d.innerText; d.remove(); return out; });
    if(!/NSE \(official MCP/.test(html) || !/Indian indices: NSE/.test(html)) throw new Error('page: ' + html.slice(0, 500));
    return 'Nifty 24,512.4 (+0.54%, Positive) from NSE; Sensex 74,550 from the feed; the page names NSE';
  });

  await t.step('the Markets board: Nifty 50, Nifty Bank, Nifty IT and India VIX are NSE\'s', async () => {
    const b = await get('/api/market/board?refresh=1');
    const ind = b.sections.find(s => s.id === 'indian').items;
    const by = sym => ind.find(i => i.symbol === sym);
    const got = ['^NSEI', '^NSEBANK', '^CNXIT', '^INDIAVIX'].map(s => [s, by(s).price, by(s).note]);
    if(by('^NSEI').price !== 24512.4 || by('^NSEBANK').price !== 52110.15 || by('^CNXIT').price !== 41020 || by('^INDIAVIX').price !== 13.42) throw new Error(JSON.stringify(got));
    if(!got.every(g => /NSE \(official MCP\)/.test(g[2] || ''))) throw new Error('not named: ' + JSON.stringify(got));
    if(by('^BSESN').note || by('^BSESN').price !== 74550) throw new Error('sensex: ' + JSON.stringify(by('^BSESN')));
    if(!b.nse || b.nse.used !== 4) throw new Error(JSON.stringify(b.nse));
    return got.map(g => g[0] + ' ' + g[1]).join(' · ');
  });

  await t.step('Try a tool: answers, a bare number, defaults for inputs left out, and a soft error reported', async () => {
    const tools = await get('/api/nse/tools');
    if(tools.rt.tools.length !== 3 || tools.hist.tools.length !== 2) throw new Error(JSON.stringify(tools).slice(0, 300));
    const q = await call({server: 'rt', tool: 'cm_get_stock_quote', args: {symbol: 'ZZSTOCK'}});
    if(!q.ok || q.data.lastPrice !== 1234.5) throw new Error(JSON.stringify(q));
    const ltp = await call({server: 'hist', tool: 'get_ltp_by_date', args: {symbol: 'ZZSTOCK', date: '2026-12-01'}});
    if(!ltp.ok || ltp.data !== 1167.7) throw new Error(JSON.stringify(ltp));
    nse.calls = [];
    const mv = await call({server: 'rt', tool: 'nse_get_market_movers', args: {index: 'NIFTY'}});
    const sent = nse.calls.find(c => c.tool === 'nse_get_market_movers');
    if(!mv.ok || !sent || sent.args.limit !== 0) throw new Error('defaults: ' + JSON.stringify(sent));
    const bad = await call({server: 'rt', tool: 'cm_get_stock_quote', args: {symbol: 'ZZNOPE'}});
    if(bad.ok || !/Symbol not found: ZZNOPE/.test(bad.message) || !/search_symbols/.test(bad.message)) throw new Error(JSON.stringify(bad));
    const unknown = await call({server: 'rt', tool: 'zz_no_such_tool', args: {}});
    if(unknown.ok || !/Unknown tool/.test(unknown.message)) throw new Error(JSON.stringify(unknown));
    /* and through the Setup panel itself */
    const ui = await t.eval(async () => {
      await nseLoadTools(); nseTry.server = 'hist'; nseTry.tool = 'get_52_week_high_low'; connRedraw();
      document.getElementById('nseArg_symbol').value = 'ZZSTOCK'; await nseRunTool();
      return {list: document.querySelectorAll('.nse-tools li').length, out: (document.querySelector('.nse-result') || {}).innerText || ''};
    });
    if(ui.list !== 5 || !/"high52": 1500/.test(ui.out)) throw new Error(JSON.stringify(ui));
    return 'quote 1234.5; get_ltp_by_date 1167.7; limit defaulted to 0; soft error and unknown tool reported; Setup panel lists 5 tools and runs one';
  });

  await t.step('an expired session is reopened and the call still answers', async () => {
    nse.expireNext = true; nse.calls = [];
    const r = await call({server: 'rt', tool: 'cm_get_stock_quote', args: {symbol: 'ZZFRESH'}});
    if(!r.ok || r.data.symbol !== 'ZZFRESH') throw new Error(JSON.stringify(r));
    if(!nse.calls.some(c => c.method === 'initialize')) throw new Error('no new session');
    return 'session reopened; answered';
  });

  await t.step('NSE down: the cards keep their feed and the page says NSE was not used', async () => {
    nse.down = true;
    await put({config: {rtUrl: RT}});        // a save clears BOSS's NSE caches, as a real change would
    const s = await get('/api/market/snapshot?refresh=1');
    const n = s.items.find(i => i.key === 'nifty');
    if(n.price !== 22100 || n.source) throw new Error('nifty: ' + JSON.stringify(n));
    if(!s.nse || s.nse.ok || !/502/.test(s.nse.message)) throw new Error(JSON.stringify(s.nse));
    nse.down = false;
    return 'Nifty 22,100 from the feed; "' + s.nse.message + '"';
  });

  await t.step('a plain-http outside address is refused; nothing secret reaches the page', async () => {
    await put({config: {rtUrl: 'http://example.com/mcp', histUrl: HIST}, secrets: {token: 'ZZ-SECRET-TOKEN'}});
    const r = await t.eval(async () => (await fetch('/api/connections/nsemcp/test', {method: 'POST', headers: apiHeaders()})).json());
    if(r.ok || !/must start with https/.test(r.message)) throw new Error(r.message);
    const pub = await get('/api/connections');
    if(JSON.stringify(pub).indexOf('ZZ-SECRET-TOKEN') >= 0) throw new Error('the token reached the page');
    return r.message;
  });

  } finally {
    await t.eval(async () => { await fetch('/api/connections/nsemcp', {method: 'DELETE', headers: apiHeaders()}); });
    feed.close(); nseSrv.close();
  }
});
