/* =====================================================================
   NSE MARKET DATA OVER MCP (24-12-2026)

   NSE runs two free, public MCP servers (https://www.nseindia.com/nse-mcp):
     near real-time  https://mcp.nseindia.in/cmmkt/mcp          (1-3 min behind the market)
     historical      https://mcp.nseindia.in/bhavcopy/cm/mcp    (end-of-day bhavcopy, ~5-6 years)
   This is the small MCP client BOSS's server uses to read them. A browser cannot
   call them itself (NSE's CORS admits only NSE's own sites), so the page asks
   BOSS and BOSS asks NSE.

   The protocol, as NSE serves it (MCP "Streamable HTTP", protocol 2025-06-18):
   - every message is a JSON-RPC 2.0 POST; Accept must name both
     application/json and text/event-stream (NSE answers 400 otherwise);
   - initialize answers with an Mcp-Session-Id header, which every later
     request carries; an unknown or expired session answers 404, and the
     client then starts a new session and asks once more;
   - answers come back as JSON or as one SSE "message" event;
   - a tool's result is one text block, usually JSON, sometimes a bare number;
     NSE reports most errors INSIDE a successful result ({"error": "..."}).
   NSE asks for no key. If it ever does, the token stored in Setup is sent as a
   bearer token. Requests are kept polite: answers are cached for a minute,
   the tool list for ten, one honest User-Agent, a 12-second deadline.

   Data use: NSE provides this data for information and education, not for
   commercial redistribution or for training AI models.
   ===================================================================== */
'use strict';

const NSE_MCP_DEFAULTS = {
  rtUrl: 'https://mcp.nseindia.in/cmmkt/mcp',
  histUrl: 'https://mcp.nseindia.in/bhavcopy/cm/mcp',
};
const PROTOCOL = '2025-06-18';
const UA = 'BOSS-CRM/1.0 (MCP client)';
const TIMEOUT_MS = Number(process.env.CRM_NSE_MCP_TIMEOUT_MS) || 12000;

let seq = 0;
const sessions = new Map();        // url -> session id ('' when the server gave none)
const toolCache = new Map();       // url -> { at, tools }
const callCache = new Map();       // url|tool|args -> { at, value }
const inflight = new Map();

/* An address BOSS may call: https anywhere, plain http only to this machine (a test or a local relay). */
function urlProblem(url) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return 'is not a web address'; }
  if (u.protocol === 'https:') return '';
  if (u.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname)) return '';
  return 'must start with https://';
}

/* One SSE body → the JSON-RPC message answering request `id` (or the last one). */
function fromSse(text, id) {
  const events = String(text).split(/\r?\n\r?\n/);
  let last = null;
  for (const ev of events) {
    const data = ev.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    try { const m = JSON.parse(data); last = m; if (m && m.id === id) return m; } catch (e) { /* a keep-alive or a comment */ }
  }
  return last;
}

async function post(url, token, msg, sid) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': PROTOCOL,
    'User-Agent': UA,
  };
  if (sid) headers['Mcp-Session-Id'] = sid;
  if (token) headers.Authorization = 'Bearer ' + token;
  let r;
  try {
    r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'did not answer within ' + Math.round(TIMEOUT_MS / 1000) + ' seconds'
      : 'could not be reached (' + ((e && e.cause && e.cause.code) || (e && e.message) || e) + ')';
    throw Object.assign(new Error('NSE ' + why + '.'), { transient: true });
  }
  const text = await r.text();
  if (r.status === 404 && sid) throw Object.assign(new Error('session expired'), { sessionGone: true });
  if (r.status === 401 || r.status === 403) throw new Error('NSE refused the request (HTTP ' + r.status + ')' + (token ? ' — check the access token.' : '. If NSE now asks for a token, paste it in Setup.'));
  if (r.status === 202 && msg.id == null) return { msg: null, sid: r.headers.get('mcp-session-id') || '' };
  if (!r.ok) throw Object.assign(new Error('NSE answered HTTP ' + r.status + (r.status >= 500 ? ' — its server is having trouble; try again in a minute.' : '.')), { transient: r.status >= 500 });
  const type = String(r.headers.get('content-type') || '');
  let m = null;
  if (/event-stream/.test(type)) m = fromSse(text, msg.id);
  else if (text.trim()) { try { m = JSON.parse(text); } catch (e) { m = fromSse(text, msg.id); } }
  return { msg: m, sid: r.headers.get('mcp-session-id') || '' };
}

async function openSession(url, token) {
  const init = await post(url, token, { jsonrpc: '2.0', id: ++seq, method: 'initialize',
    params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'BOSS', version: '1.0' } } }, '');
  if (!init.msg || init.msg.error) throw new Error('NSE did not accept the MCP handshake' + (init.msg && init.msg.error ? ': ' + init.msg.error.message : '.'));
  const sid = init.sid || '';
  try { await post(url, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, sid); } catch (e) { /* not answered by every server */ }
  sessions.set(url, sid);
  return { sid, server: (init.msg.result || {}).serverInfo || {}, instructions: (init.msg.result || {}).instructions || '' };
}

/* A JSON-RPC request in a session, opened on first use and reopened once if NSE has dropped it. */
async function request(url, token, method, params) {
  const bad = urlProblem(url);
  if (bad) throw new Error('The NSE server address ' + bad + '.');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!sessions.has(url)) await openSession(url, token);
    try {
      const r = await post(url, token, { jsonrpc: '2.0', id: ++seq, method, params: params || {} }, sessions.get(url));
      if (!r.msg) throw new Error('NSE sent back nothing.');
      if (r.msg.error) throw new Error('NSE: ' + (r.msg.error.message || 'error ' + r.msg.error.code));
      return r.msg.result;
    } catch (e) {
      if (e.sessionGone && attempt === 0) { sessions.delete(url); continue; }
      throw e;
    }
  }
  throw new Error('NSE kept refusing the session.');
}

async function listTools(url, token, force) {
  const hit = toolCache.get(url);
  if (!force && hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.tools;
  const res = await request(url, token, 'tools/list', {});
  const tools = ((res && res.tools) || []).map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 600),
    inputSchema: t.inputSchema || { type: 'object', properties: {} } }));
  toolCache.set(url, { at: Date.now(), tools });
  return tools;
}

/* NSE marks every input as required and says in words that 0 or "" means "the default". */
function withDefaults(schema, args) {
  const out = Object.assign({}, args || {});
  const props = (schema && schema.properties) || {};
  Object.keys(props).forEach((k) => {
    if (out[k] !== undefined) return;
    const t = props[k] && props[k].type;
    if (props[k] && props[k].default !== undefined) out[k] = props[k].default;
    else if (t === 'number' || t === 'integer') out[k] = 0;
    else if (t === 'boolean') out[k] = false;
    else if (t === 'array') out[k] = [];
    else if (t === 'string') out[k] = '';
  });
  return out;
}

/* A tool's answer: the JSON (or number, or text) inside its first text block. A soft error is thrown. */
function readResult(res) {
  const blocks = (res && res.content) || [];
  const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
  let data = text;
  const t = text.trim();
  if (t && /^[[{]/.test(t)) { try { data = JSON.parse(t); } catch (e) { /* plain text after all */ } }
  else if (t && isFinite(Number(t))) data = Number(t);
  if (res && res.isError) throw new Error('NSE: ' + (typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 300));
  if (data && typeof data === 'object' && !Array.isArray(data) && data.error)
    throw new Error('NSE: ' + String(data.error).slice(0, 300) + (data.hint ? ' (' + String(data.hint).slice(0, 200) + ')' : ''));
  return data;
}

async function callTool(url, token, name, args, opts) {
  opts = opts || {};
  const key = url + '|' + name + '|' + JSON.stringify(args || {});
  const ttl = opts.ttl == null ? 60 * 1000 : opts.ttl;
  const hit = callCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const work = (async () => {
    let schema = null;
    try { schema = ((await listTools(url, token)).find((t) => t.name === name) || {}).inputSchema; } catch (e) { /* call it anyway */ }
    const value = readResult(await request(url, token, 'tools/call', { name, arguments: withDefaults(schema, args) }));
    callCache.set(key, { at: Date.now(), value });
    if (callCache.size > 500) callCache.delete(callCache.keys().next().value);
    return value;
  })();
  inflight.set(key, work);
  try { return await work; } finally { inflight.delete(key); }
}

/* ---- index levels ---------------------------------------------------- */
const pickNum = (o, keys) => {
  for (const k of keys) {
    if (o[k] == null || o[k] === '') continue;
    const n = Number(String(o[k]).replace(/[,\s%₹]/g, ''));
    if (isFinite(n)) return n;
  }
  return null;
};
const NAME_KEYS = ['index', 'indexName', 'indexSymbol', 'name', 'symbol', 'key'];
const LAST_KEYS = ['last', 'lastPrice', 'ltp', 'currentValue', 'indexValue', 'value', 'lastValue', 'close'];
const CHG_KEYS = ['variation', 'change', 'netChange', 'pointChange', 'chng'];
const PCT_KEYS = ['percentChange', 'pChange', 'perChange', 'changePercent', 'pctChange', 'percChange', 'changePct'];
const PREV_KEYS = ['previousClose', 'prevClose', 'previousDayClose', 'prev_close', 'yesterdayClose'];
const TIME_KEYS = ['timestamp', 'lastUpdateTime', 'updatedAt', 'time', 'latestTimestamp', 'asOf'];
function normName(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim(); }

/* Every row in an answer that names an index and gives its level, however NSE shapes the answer. */
function indexRows(data) {
  const out = [];
  const seen = new Set();
  (function walk(x, depth) {
    if (!x || typeof x !== 'object' || depth > 6) return;
    if (Array.isArray(x)) { x.forEach((y) => walk(y, depth + 1)); return; }
    const nk = NAME_KEYS.find((k) => typeof x[k] === 'string' && x[k].trim());
    const last = pickNum(x, LAST_KEYS.filter((k) => k !== 'close' || x.last == null));
    if (nk && last != null && !seen.has(x)) {
      seen.add(x);
      const prev = pickNum(x, PREV_KEYS);
      let change = pickNum(x, CHG_KEYS), pct = pickNum(x, PCT_KEYS);
      if (change == null && prev) change = last - prev;
      if (pct == null && prev) pct = (last / prev - 1) * 100;
      const tk = TIME_KEYS.find((k) => x[k]);
      out.push({ name: normName(x[nk]), price: last, prevClose: prev, change, changePct: pct, time: tk ? String(x[tk]) : '' });
    }
    Object.keys(x).forEach((k) => { if (x[k] && typeof x[k] === 'object') walk(x[k], depth + 1); });
  })(data, 0);
  return out;
}

const INDEX_ALIASES = {
  'NIFTY 50': ['NIFTY 50', 'NIFTY', 'NIFTY50'],
  'NIFTY BANK': ['NIFTY BANK', 'BANKNIFTY', 'BANK NIFTY', 'NIFTYBANK'],
  'NIFTY IT': ['NIFTY IT', 'NIFTYIT', 'CNX IT'],
  'INDIA VIX': ['INDIA VIX', 'INDIAVIX', 'VIX'],
};
function findIndex(rows, want) {
  const names = (INDEX_ALIASES[want] || [want]).map(normName);
  return rows.find((r) => names.indexOf(r.name) >= 0) || null;
}

/* The levels of the indices asked for, from the near real-time server. Which tool serves them is read
   from the server's own tool list: the live-indices tool when there is one, else a quote per index. */
async function indexLevels(url, token, wanted) {
  const tools = await listTools(url, token);
  const has = (n) => tools.find((t) => t.name === n);
  const got = {};
  const errors = [];
  const bulk = has('cm_get_live_indices') || tools.find((t) => /live.*indic|indices/i.test(t.name) && !/history|valuation|movers|performance/i.test(t.name));
  if (bulk) {
    try {
      const rows = indexRows(await callTool(url, token, bulk.name, {}));
      wanted.forEach((w) => { const r = findIndex(rows, w); if (r) got[w] = Object.assign({}, r, { tool: bulk.name }); });
    } catch (e) { errors.push(bulk.name + ': ' + e.message); }
  }
  const single = has('cm_get_index_quote') || tools.find((t) => /index.*quote/i.test(t.name));
  if (single) {
    const props = Object.keys(((single.inputSchema || {}).properties) || {});
    const argName = props.find((p) => /index|symbol|name/i.test(p)) || props[0] || 'index';
    for (const w of wanted.filter((x) => !got[x])) {
      try {
        const rows = indexRows(await callTool(url, token, single.name, { [argName]: w }));
        const r = findIndex(rows, w) || (rows.length === 1 ? rows[0] : null);
        if (r) got[w] = Object.assign({}, r, { tool: single.name });
      } catch (e) { errors.push(single.name + ' ' + w + ': ' + e.message); }
    }
  }
  if (!bulk && !single) errors.push('this NSE server lists no tool that gives index levels');
  return { got, errors, tools: tools.map((t) => t.name) };
}

/* For Test Connection: the handshake and the tool list of one server. */
async function probe(url, token) {
  sessions.delete(url);
  const s = await openSession(url, token);
  const tools = await listTools(url, token, true);
  return { server: s.server, instructions: String(s.instructions || '').slice(0, 800), tools };
}

function reset() { sessions.clear(); toolCache.clear(); callCache.clear(); }

module.exports = { NSE_MCP_DEFAULTS, urlProblem, listTools, callTool, indexLevels, indexRows, probe, reset, withDefaults, readResult };
