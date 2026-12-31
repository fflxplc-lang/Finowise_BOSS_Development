/**
 * boss-riya-bridge.js — Option C+ Integration Module for BOSS (Finowise CRM) <-> RIYA.
 *
 * Implements:
 *  1. Loopback HMAC-SHA256 assertion signing/verification (`X-RIYA-Boss-Assertion`).
 *  2. Unified `access.js` scoped direct business data APIs (`/api/internal/ria/*`):
 *     - CRM clients, profiles, relationships, notes, activity
 *     - Portfolio holdings, allocation, SIPs, transactions (+ optional ria_engine analysis)
 *     - Financial goals & planning (+ optional ria_engine 14-section plan)
 *     - Pending follow-ups / tasks (+ approval-gated create-task)
 *     - Internal SOP registry search (all 108 SOPs)
 *     - Reports & book AUM summary (+ optional ria_engine book report)
 *     - SDC/LMS courses & caller progress
 *     - Finowise House View advisory knowledge
 *  3. Authenticated BOSS -> RIYA Master Gateway proxy (`/api/ria/v1/*` + `/api/ria/browser/artifacts/:file`)
 *     with honest graceful fallback to `ria-builtin.js` when RIYA is offline.
 *  4. Fixed `POST /api/clients/pan-match` scoped endpoint (previously missing in server.js).
 *
 * SECURITY:
 *  - Zero bulk DB copy into RIYA.
 *  - Never exposes raw PAN/Aadhaar/bank/full mobile/email on AI read endpoints.
 *  - Enforces `access.js` on every read and write.
 *  - Fails closed if `RIYA_BOSS_BRIDGE_SECRET` is missing (< 16 chars).
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const RiyaGuard = require('./public/riya-guard');

const ASSERTION_HEADER = 'x-riya-boss-assertion';
const MAX_SKEW_S = 60;
const seenNonces = new Map();
let _nonceDb = null;
let _nonceDbPath = null;
let _nonceOpCount = 0;

function _getNonceDb() {
  /* beside data.json (outside git on the server); *.sqlite is gitignored either way */
  const dataDir = process.env.CRM_DB_FILE ? path.dirname(process.env.CRM_DB_FILE) : __dirname;
  const wantPath = String(process.env.RIYA_BRIDGE_NONCE_DB || path.join(dataDir, 'bridge-nonces.sqlite')).trim();
  if (_nonceDb && _nonceDbPath === wantPath) return _nonceDb;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(wantPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS bridge_nonces (nonce TEXT PRIMARY KEY, exp INTEGER NOT NULL);');
    _nonceDb = db;
    _nonceDbPath = wantPath;
    return db;
  } catch (e) {
    return null; // Fallback to in-memory Map on older runtimes without node:sqlite
  }
}

function recordNonceOnce(nonce, nowS, ttlS) {
  const exp = nowS + (ttlS || 300);
  const db = _getNonceDb();
  if (db) {
    if ((++_nonceOpCount % 256) === 0) {
      try { db.prepare('DELETE FROM bridge_nonces WHERE exp <= ?').run(nowS); } catch (e) {}
    }
    try {
      db.prepare('INSERT INTO bridge_nonces (nonce, exp) VALUES (?, ?)').run(nonce, exp);
      return true;
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (msg.includes('UNIQUE') || msg.includes('PRIMARY KEY') || msg.includes('constraint')) return false;
      // Check if existing row is expired (rare nonce collision after TTL)
      try {
        const row = db.prepare('SELECT exp FROM bridge_nonces WHERE nonce = ?').get(nonce);
        if (row && Number(row.exp) > nowS) return false;
      } catch (e2) {}
      return false;
    }
  }
  if (seenNonces.size > 4096) {
    for (const [k, e] of seenNonces.entries()) if (e <= nowS) seenNonces.delete(k);
  }
  if ((seenNonces.get(nonce) || 0) > nowS) return false;
  seenNonces.set(nonce, exp);
  return true;
}

function getBridgeSecret() {
  return String(process.env.RIYA_BOSS_BRIDGE_SECRET || '').trim();
}

function getRiyaBaseUrl() {
  return String(process.env.RIYA_INTERNAL_URL || 'http://127.0.0.1:8000').trim().replace(/\/+$/, '');
}

function getBossSelfUrl(port) {
  return String(process.env.BOSS_INTERNAL_URL || `http://127.0.0.1:${port || process.env.PORT || 3000}`).trim().replace(/\/+$/, '');
}

function signAssertion(claims, secret) {
  const key = String(secret || getBridgeSecret()).trim();
  if (key.length < 16) throw new Error('RIYA_BOSS_BRIDGE_SECRET must be at least 16 characters.');
  const payload = Object.assign({}, claims, {
    ts: Math.floor(Date.now() / 1000),
    nonce: crypto.randomBytes(12).toString('hex'),
  });
  const sorted = {};
  Object.keys(payload).sort().forEach(k => { sorted[k] = payload[k]; });
  const b64 = Buffer.from(JSON.stringify(sorted), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(b64).digest('hex');
  return `${b64}.${sig}`;
}

function verifyAssertion(token) {
  const key = getBridgeSecret();
  if (key.length < 16) return { ok: false, error: 'Bridge secret not configured.' };
  const raw = String(token || '').trim();
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return { ok: false, error: 'Malformed assertion.' };
  const b64 = raw.slice(0, dot);
  const sig = raw.slice(dot + 1).toLowerCase();
  const expected = crypto.createHmac('sha256', key).update(b64).digest('hex');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { ok: false, error: 'Invalid assertion signature.' };
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
  } catch (e) {
    return { ok: false, error: 'Corrupted assertion payload.' };
  }
  if (!claims || typeof claims !== 'object' || !claims.boss_user_id) {
    return { ok: false, error: 'Missing boss_user_id.' };
  }
  if (claims.active === false) return { ok: false, error: 'Account deactivated.' };
  const nowS = Math.floor(Date.now() / 1000);
  if (Math.abs(nowS - Number(claims.ts || 0)) > MAX_SKEW_S) {
    return { ok: false, error: 'Assertion expired.' };
  }
  const nonce = String(claims.nonce || '').trim();
  if (!nonce) return { ok: false, error: 'Missing nonce.' };
  if (!recordNonceOnce(nonce, nowS, 300)) return { ok: false, error: 'Replay rejected.' };
  return { ok: true, claims };
}

function maskPan(pan) {
  const s = String(pan || '').trim().toUpperCase();
  return s.length >= 4 ? '******' + s.slice(-4) : '';
}
function maskMobile(m) {
  const d = String(m || '').replace(/\D/g, '');
  return d.length >= 4 ? '******' + d.slice(-4) : '';
}
function maskEmail(e) {
  const s = String(e || '').trim();
  const at = s.indexOf('@');
  if (at <= 0) return '';
  return s[0] + '***' + s.slice(at);
}
function safeClientView(c) {
  const idStr = String(c.id || '').trim();
  const rawAcc = String(c.accNo || c.bankAccNo || '').replace(/\D/g, '');
  const stageHist = Array.isArray(c.blueprintHistory)
    ? c.blueprintHistory.slice(-6).map(h => ({ state: (h && h.state) || '', at: (h && h.at) || '' })).filter(h => h.state)
    : [];
  const mandateEntry = stageHist.slice().reverse().find(h => /mandate/i.test(h.state));
  return {
    id: c.id,
    name: c.cmsName || c.name || '',
    salutation: c.salutation || '',
    stage: c.cmsStage || c.stage || '',
    status: c.status || '',
    branch: c.branch || c.branchName || '',
    rm_name: c.rmName || c.assignedTo || '',
    relationship_member: c.relationshipMember || '',
    operations_member: c.operationsMember || '',
    risk_profile: c.riskProfile || '',
    kyc_status: c.kycStatus || '',
    account_activated: c.accountActivated || '',
    date_of_onboarding: c.dateOfOnboarding || '',
    investments_status: c.investmentsStatus || '',
    ucc_no: c.uccNo || '',
    can_iin_no: c.canIinNo || '',
    mandate_status: c.mandateStatus || '',
    mandate_type: c.mandateType || '',
    mandate_date: c.mandateDate || c.mandateApprovedDate || (mandateEntry ? mandateEntry.at : ''),
    mandate_bank: c.bankName || '',
    mandate_ifsc: c.ifsc || c.ifscCode || '',
    mandate_acc_last4: rawAcc.length >= 4 ? '****' + rawAcc.slice(-4) : '',
    nominee_registered: Boolean(c.firstNomineeName || (Array.isArray(c.cif_nominees) && c.cif_nominees.length)),
    next_meeting_date: c.nextMeetingDate || '',
    next_review_date: c.nextReviewDate || '',
    stage_history: stageHist,
    family_mapping: c.familyMappingType || c.familyOrIndividual || '',
    family_head_id: c.familyHeadLookup || '',
    pan_masked: maskPan(c.pan),
    mobile_masked: maskMobile(c.mobile),
    email_masked: maskEmail(c.email),
    updated_at: c.updatedAt || c.createdAt || '',
    links: idStr ? {
      profile_url: '/?view=cms&id=' + encodeURIComponent(idStr),
      aum_url: '/?view=cms&id=' + encodeURIComponent(idStr) + '&drill=aum',
      sip_url: '/?view=cms&id=' + encodeURIComponent(idStr) + '&drill=sip',
      review_url: '/?view=cms&id=' + encodeURIComponent(idStr) + '&drill=review',
    } : {},
  };
}

function httpJsonRequest(urlStr, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { return resolve({ status: 500, body: { error: 'Invalid RIYA URL' } }); }
    const mod = parsed.protocol === 'https:' ? https : http;
    const bodyBuf = opts.body !== undefined && opts.body !== null ? Buffer.from(JSON.stringify(opts.body), 'utf8') : null;
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }
    const req = mod.request(parsed, {
      method: opts.method || 'GET',
      headers,
      timeout: opts.timeout || 30000,
    }, (res) => {
      const chunks = [];
      res.on('data', ch => chunks.push(ch));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (opts.raw) {
          return resolve({ status: res.statusCode || 502, contentType: res.headers['content-type'] || 'application/octet-stream', buf: raw });
        }
        try {
          resolve({ status: res.statusCode || 502, body: JSON.parse(raw.toString('utf8') || '{}') });
        } catch (e) {
          resolve({ status: res.statusCode || 502, body: { raw: raw.toString('utf8').slice(0, 1000) } });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 504, body: { error: 'RIYA service timed out.' } }); });
    req.on('error', (err) => { resolve({ status: 503, body: { error: 'RIYA service unavailable: ' + err.message } }); });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function num(v) {
  const n = Number(String(v == null ? '0' : v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Filter `assetRows.*` strictly to the caller's authorized client IDs/PANs/names
 * so no cross-scope multi-asset rows ever leak to Python or RIYA.
 */
function filterAssetRowsForClients(rows, clients) {
  if (!Array.isArray(rows)) return [];
  const ids = new Set(clients.map(c => String(c.id || '')));
  const pans = new Set(clients.map(c => String(c.pan || '').trim().toUpperCase()).filter(Boolean));
  const names = new Set(clients.map(c => String(c.cmsName || c.name || '').trim().toLowerCase()).filter(Boolean));
  return rows.filter(r => {
    if (!r || typeof r !== 'object') return false;
    const rid = String(r.clientId || r.client_id || (r._c && r._c.clientId) || '');
    if (rid) return ids.has(rid);
    const rp = String(r.pan || r.PAN || '').trim().toUpperCase();
    if (rp && pans.has(rp)) return true;
    const rn = String(r.clientName || r.name || r.investor || '').trim().toLowerCase();
    if (rn && names.has(rn)) return true;
    return false;
  });
}

function mount(app, deps) {
  const {
    store, access, findUserById, signedInUser, checkApiKey,
    riaEngineCall, RiaBuiltin, sdcServer, baseDir,
    writeHistory, publishChange, readStoreArr, writeStoreArr,
    bookAum, attendanceGuard, attendanceRulesGuard, bizNow, hrConfigNow, getServerPort,
  } = deps;

  const getArr = readStoreArr || ((k) => {
    try { const v = JSON.parse(store[k] || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  });

  function scopedLiveClients(user) {
    const all = getArr('clients').filter(c => c && !c.deletedAt);
    return all.filter(c => access.seesRow(user, 'clients', c));
  }

  /* RIYA calls BOSS straight on the loopback port. Anything that came through nginx carries
     X-Forwarded-For / X-Real-IP, and anything from another machine has a non-loopback address:
     both are refused before the assertion is even read. */
  function isDirectLoopback(req) {
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) return false;
    const a = String((req.socket && req.socket.remoteAddress) || '');
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  }

  function resolveInternalUser(req, res) {
    if (!isDirectLoopback(req)) {
      res.status(403).json({ error: 'Internal RIYA routes answer loopback calls only.' });
      return null;
    }
    const token = req.headers[ASSERTION_HEADER];
    const v = verifyAssertion(token);
    if (!v.ok) {
      res.status(401).json({ error: 'Unauthorized internal RIYA request: ' + v.error });
      return null;
    }
    const uid = v.claims.boss_user_id;
    let user = null;
    try { user = findUserById && findUserById.get ? findUserById.get(uid) : null; } catch (e) { user = null; }
    if (user && user.active === 0) {
      res.status(401).json({ error: 'BOSS user is deactivated.' });
      return null;
    }
    // Support isolated test harnesses where synthetic claims carry verified role/member_id
    if (!user && process.env.BOSS_BRIDGE_ALLOW_TEST_USERS === '1') {
      user = {
        id: uid,
        email: v.claims.email || '',
        name: v.claims.name || '',
        role: v.claims.boss_is_admin ? 'admin' : 'user',
        member_id: v.claims.member_id || '',
        crm_role: v.claims.crm_role || '',
        active: 1,
      };
    }
    if (!user) {
      res.status(401).json({ error: 'Unknown BOSS user.' });
      return null;
    }
    return user;
  }

  function signForSessionUser(user) {
    return signAssertion({
      boss_user_id: String(user.id),
      member_id: String(user.member_id || ''),
      email: String(user.email || ''),
      name: String(user.name || user.email || ''),
      crm_role: String(user.crm_role || ''),
      boss_is_admin: user.role === 'admin',
      active: user.active !== 0,
      boss_base_url: getBossSelfUrl(getServerPort && getServerPort()),
    });
  }

  function buildScopedStoresForUser(user, clients) {
    const ids = new Set(clients.map(c => String(c.id)));
    const out = { clients };
    const keys = ['team', 'platformHoldings', 'platformSips', 'transactions', 'schemes', 'assetUploads', 'clientGoals'];
    const clientOf = (r) => (r && (r.clientId || (r._c && r._c.clientId) || r.client_id)) || null;
    keys.forEach(k => {
      if (store[k] === undefined) return;
      let v; try { v = JSON.parse(store[k]); } catch (e) { return; }
      if (Array.isArray(v)) {
        if (k === 'team') {
          v = v.map(t => ({ id: t && t.id, name: t && (t.name || t.fullName || ''), branch: t && (t.branch || '') }));
        } else if (k === 'schemes' || k === 'assetUploads') {
          v = v.filter(r => r && !r.deletedAt);
        } else {
          v = v.filter(r => { const cid = clientOf(r); return cid && ids.has(String(cid)); });
        }
      }
      out[k] = v;
    });
    // Pre-filter assetRows.* strictly to authorized clients (fixes P0 #2 over-sharing)
    Object.keys(store).filter(k => k.startsWith('assetRows.')).forEach(k => {
      let v; try { v = JSON.parse(store[k]); } catch (e) { return; }
      if (Array.isArray(v)) out[k] = filterAssetRowsForClients(v, clients);
    });
    return out;
  }

  const SOP_FILE_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()&+-]{0,150}\.pdf$/;
  function sopPdfExistsOnDisk(file) {
    const name = String(file || '').trim();
    if (!name || !SOP_FILE_SAFE_RE.test(name) || name.indexOf('..') >= 0) return false;
    const dirs = [
      process.env.CRM_SOP_DIR || path.join(baseDir, 'sops-pdf'),
      path.join(baseDir, 'sops-pdf'),
    ];
    for (const d of dirs) {
      const base = path.resolve(d);
      const full = path.resolve(base, name);
      if (full.startsWith(base + path.sep)) {
        try { if (fs.existsSync(full) && fs.statSync(full).isFile()) return true; } catch (e) {}
      }
    }
    return false;
  }

  function loadSopRegistry() {
    try {
      const p = path.join(baseDir, 'sop-registry.json');
      if (!fs.existsSync(p)) return [];
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      return Array.isArray(data) ? data : (Array.isArray(data.sops) ? data.sops : Object.values(data.sops || {}));
    } catch (e) {
      return [];
    }
  }

  // ── 1. Fixed missing POST /api/clients/pan-match (scoped, returns no raw PAN) ──
  app.post('/api/clients/pan-match', checkApiKey, (req, res) => {
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ error: 'not signed in' });
    const rawPan = String((req.body && req.body.pan) || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (rawPan.length < 4) return res.json({ matches: [] });
    const clients = scopedLiveClients(user);
    const matches = clients
      .filter(c => {
        const cp = String(c.pan || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        return cp && (cp === rawPan || (rawPan.length === 4 && cp.endsWith(rawPan)));
      })
      .slice(0, 20)
      .map(c => ({ id: c.id, name: c.cmsName || c.name || '', pan_masked: maskPan(c.pan) }));
    res.set('Cache-Control', 'no-store').json({ matches });
  });

  // ── 2. Direct Authorized Internal BOSS Business APIs for RIYA Option C+ ──────
  app.get('/api/internal/ria/clients', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const q = String(req.query.q || '').trim().toLowerCase();
    const cid = String(req.query.client_id || '').trim();
    const limit = Math.max(1, Math.min(Number(req.query.limit || 20), 100));
    let clients = scopedLiveClients(user);
    if (cid) clients = clients.filter(c => String(c.id) === cid);
    else if (q) clients = clients.filter(c => JSON.stringify([c.cmsName, c.name, c.branch, c.rmName, c.id]).toLowerCase().includes(q));
    const notesAll = getArr('recordNotes').filter(n => n && !n.removed && access.seesRow(user, 'recordNotes', n));
    const items = clients.slice(0, limit).map(c => {
      const notes = notesAll.filter(n => String(n.clientId || '') === String(c.id)).slice(-5).map(n => ({ text: n.text || '', by: n.by || '', at: n.at || '' }));
      const family = clients.filter(x => x.id !== c.id && (x.familyHeadLookup === c.id || (c.familyHeadLookup && x.id === c.familyHeadLookup))).map(x => ({
        id: x.id,
        name: x.cmsName || x.name || '',
        profile_url: x.id ? '/?view=cms&id=' + encodeURIComponent(String(x.id)) : '',
      }));
      return Object.assign(safeClientView(c), { recent_notes: notes, family_members: family });
    });
    res.set('Cache-Control', 'no-store').json({ count: items.length, total_accessible: clients.length, clients: items });
  });

  app.get('/api/internal/ria/portfolio', async (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const q = String(req.query.q || '').trim().toLowerCase();
    const cid = String(req.query.client_id || '').trim();
    const wantAnalyze = req.query.analyze === '1';
    const clients = scopedLiveClients(user);
    let target = cid ? clients.find(c => String(c.id) === cid) : (q ? clients.find(c => String(c.cmsName || c.name || '').toLowerCase().includes(q)) : clients[0]);
    if (!target) {
      return res.set('Cache-Control', 'no-store').json({
        status: 'NO_HOLDINGS_FOUND',
        message: 'No matching authorized client found.',
        stocks: [], mutual_funds: [], sips: [],
      });
    }
    const tid = String(target.id);
    const holdings = getArr('platformHoldings').filter(h => h && !h.deletedAt && String(h.clientId) === tid);
    const sips = getArr('platformSips').filter(s => s && !s.deletedAt && String(s.clientId) === tid);
    const txns = getArr('transactions').filter(t => t && !t.deletedAt && String(t.clientId) === tid);
    const totalCurrent = holdings.reduce((sum, h) => sum + num(h.current || h.currentValue), 0);
    const totalInvested = holdings.reduce((sum, h) => sum + num(h.invested || h.cost || h.amount), 0);
    const byClass = {};
    holdings.forEach(h => {
      const cls = String(h.assetClass || h.category || 'Other');
      byClass[cls] = (byClass[cls] || 0) + num(h.current || h.currentValue);
    });
    const out = {
      status: holdings.length || sips.length || txns.length ? 'DATA_RETRIEVED' : 'NO_HOLDINGS_FOUND',
      client: safeClientView(target),
      summary: {
        holdings_count: holdings.length,
        sips_count: sips.length,
        transactions_count: txns.length,
        total_current: Math.round(totalCurrent * 100) / 100,
        total_invested: Math.round(totalInvested * 100) / 100,
        unrealized_gain: Math.round((totalCurrent - totalInvested) * 100) / 100,
        allocation_by_class: byClass,
      },
      holdings: holdings.slice(0, 100).map(h => ({
        scheme: h.schemeName || h.scheme || h.name || '',
        folio: h.folio ? '****' + String(h.folio).slice(-4) : '',
        category: h.category || h.assetClass || '',
        units: num(h.units),
        nav: num(h.nav),
        invested: num(h.invested || h.cost || h.amount),
        current: num(h.current || h.currentValue),
        as_of: h.asOf || h.updatedAt || '',
      })),
      sips: sips.slice(0, 50).map(s => ({
        fund_name: s.schemeName || s.scheme || s.fundName || '',
        amount: num(s.amount || s.sipAmount),
        frequency: s.frequency || 'Monthly',
        status: s.status || 'Active',
        next_date: s.nextDueDate || s.sipDate || '',
      })),
      transactions_recent: txns.slice(-20).map(t => ({
        date: t.date || t.createdAt || '',
        type: t.transactionType || t.type || '',
        scheme: t.schemeName || t.scheme || '',
        amount: num(t.amount),
        status: t.status || '',
      })),
      mutual_funds: holdings.map(h => ({
        scheme_name: h.schemeName || h.scheme || h.name || '',
        units: num(h.units),
        nav: num(h.nav),
        invested_value: num(h.invested || h.cost || h.amount),
      })),
      stocks: [],
      ria_analysis: null,
    };
    if (wantAnalyze && riaEngineCall) {
      const r = await riaEngineCall('POST', '/client/analyze', {
        client_id: target.id,
        stores: buildScopedStoresForUser(user, [target]),
        user: { id: user.id, name: user.name || '', email: user.email || '', role: user.role || '' },
      }, 25000);
      if (r.status === 200) out.ria_analysis = r.body;
      else out.ria_analysis_note = 'Optional ria_engine unavailable; direct structured holdings returned.';
    }
    res.set('Cache-Control', 'no-store').json(out);
  });

  app.get('/api/internal/ria/financial-plan', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const cid = String(req.query.client_id || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();
    const clients = scopedLiveClients(user);
    const target = cid ? clients.find(c => String(c.id) === cid) : (q ? clients.find(c => String(c.cmsName || c.name || '').toLowerCase().includes(q)) : null);
    const goals = getArr('clientGoals').filter(g => g && !g.deletedAt && (!target || String(g.clientId) === String(target.id)) && clients.some(c => String(c.id) === String(g.clientId)));
    res.set('Cache-Control', 'no-store').json({
      client: target ? safeClientView(target) : null,
      goals_count: goals.length,
      goals: goals.slice(0, 50).map(g => ({
        id: g.id, client_id: g.clientId, name: g.name || g.goalName || '', target_year: g.targetYear || g.year || '',
        target_amount: num(g.targetAmount || g.amount), current_corpus: num(g.currentCorpus), priority: g.priority || '',
      })),
    });
  });

  app.post('/api/internal/ria/financial-plan', async (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const b = req.body || {};
    const clients = scopedLiveClients(user);
    const target = clients.find(c => String(c.id) === String(b.client_id || ''));
    if (!target) return res.status(404).json({ error: 'Authorized client not found.' });
    if (!riaEngineCall) return res.status(503).json({ error: 'ria_engine not available.' });
    const family = clients.filter(c => c.id === target.id || c.familyHeadLookup === target.id);
    const r = await riaEngineCall('POST', '/financial-plan', Object.assign({}, b, {
      client_ids: family.map(c => c.id),
      stores: buildScopedStoresForUser(user, family),
      user: { id: user.id, name: user.name || '', email: user.email || '', role: user.role || '' },
    }), 60000);
    res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
  });

  app.get('/api/internal/ria/tasks/pending', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const cid = String(req.query.client_id || '').trim();
    const limit = Math.max(1, Math.min(Number(req.query.limit || 25), 100));
    const tasks = getArr('tasks')
      .filter(t => t && !t.deletedAt && access.seesRow(user, 'tasks', t))
      .filter(t => !/^completed|done|cancelled$/i.test(String(t.overallStatus || t.status || '')))
      .filter(t => !cid || String(t.clientId || '') === cid)
      .slice(0, limit)
      .map(t => ({
        id: t.id, title: t.title || t.taskName || t.subject || '',
        client_id: t.clientId || '', due_date: t.dueDate || '',
        status: t.overallStatus || t.status || 'Pending', priority: t.priority || '',
        assigned_to: t.assignedTo || '',
        task_url: t.id ? '/?view=dst&id=' + encodeURIComponent(String(t.id)) : '',
        client_url: t.clientId ? '/?view=cms&id=' + encodeURIComponent(String(t.clientId)) : '',
      }));
    res.set('Cache-Control', 'no-store').json({ count: tasks.length, tasks });
  });

  app.get('/api/internal/ria/sops/search', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(req.query.limit || 8), 30));
    const sops = loadSopRegistry();
    const terms = q.split(/\s+/).filter(Boolean);
    const scored = sops.map(s => {
      const hay = JSON.stringify([s.id, s.title, s.category, s.docNo, s.aliases, s.keywords, s.steps]).toLowerCase();
      const titleLow = String(s.title || '').toLowerCase();
      const kwScore = terms.length ? terms.reduce((n, t) => n + (hay.includes(t) ? (titleLow.includes(t) ? 1.5 : 1) : 0), 0) : 1;
      const pdfAvailable = Boolean(s.pdfFile && sopPdfExistsOnDisk(s.pdfFile));
      const rankScore = kwScore > 0 ? (kwScore + (pdfAvailable ? 2.5 : 0)) : 0;
      return { s, kwScore, pdfAvailable, rankScore };
    }).filter(x => x.kwScore > 0).sort((a, b) => b.rankScore - a.rankScore || b.kwScore - a.kwScore).slice(0, limit).map(x => {
      const genUrl = x.s.id ? '/api/sops/pdf-generated/' + encodeURIComponent(String(x.s.id)) + '.pdf' : '';
      const isZipDraft = /^ZIP-/i.test(String(x.s.docNo || '')) || /^zip-/i.test(String(x.s.id || ''));
      const isCurated = x.s.curated === true || (Boolean(x.s.owner && String(x.s.owner).trim()) && !isZipDraft && !(Array.isArray(x.s.withholdSlides) && x.s.withholdSlides.length) && !x.s.reviewNote);
      const approvalStatus = x.pdfAvailable ? 'official_pdf' : (isCurated ? 'curated_registry_only' : 'draft_verify_required');
      return {
        id: x.s.id,
        doc_no: x.s.docNo || '',
        title: x.s.title || '',
        category: x.s.category || '',
        date: x.s.date || '',
        owner: x.s.owner || '',
        steps: Array.isArray(x.s.steps) ? x.s.steps.slice(0, 12) : [],
        pdf_available: x.pdfAvailable,
        pdf_source: x.pdfAvailable ? 'official_uploaded' : 'generated_from_registry',
        approval_status: approvalStatus,
        pdf_url: x.pdfAvailable ? '/api/sops/pdf/' + encodeURIComponent(x.s.pdfFile) : genUrl,
        download_url: (x.pdfAvailable ? '/api/sops/pdf/' + encodeURIComponent(x.s.pdfFile) : genUrl) + '?download=1',
        generated_pdf_url: genUrl,
        pdf_note: x.pdfAvailable
          ? 'Official uploaded PDF'
          : (isCurated
            ? 'Generated branded PDF from curated registry steps (no original PDF uploaded yet)'
            : 'DRAFT PDF generated from registry extract — verify Ops/Compliance approval before circulation'),
      };
    });
    res.set('Cache-Control', 'no-store').json({ total_registry_sops: sops.length, matches: scored });
  });

  app.get('/api/internal/ria/reports', async (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const limit = Math.max(1, Math.min(Number(req.query.limit || 20), 100));
    const clients = scopedLiveClients(user);
    const clientById = new Map(clients.map(c => [String(c.id), c]));
    const allReviews = getArr('reviewReports').filter(r => r && !r.deletedAt && clientById.has(String(r.clientId)));
    const byClient = new Map();
    allReviews.forEach(r => {
      const cid = String(r.clientId);
      if (!byClient.has(cid)) byClient.set(cid, []);
      byClient.get(cid).push(r);
    });
    const toClientSummary = (c) => {
      const cid = String(c.id);
      const list = byClient.get(cid) || [];
      const sorted = list.slice().sort((a, b) => String(b.at || b.createdAt || '').localeCompare(String(a.at || a.createdAt || '')));
      const latest = sorted[0] || null;
      const headId = String(c.familyHeadLookup || '').trim();
      const head = headId ? clientById.get(headId) : null;
      return {
        id: cid,
        name: c.cmsName || c.name || cid,
        stage: c.cmsStage || c.stage || '',
        family_mapping: c.familyMappingType || c.familyOrIndividual || '',
        family_head_id: headId,
        family_head_name: head ? (head.cmsName || head.name || headId) : '',
        family_head_has_report: Boolean(headId && (byClient.get(headId) || []).length > 0),
        reports_count: list.length,
        latest_review_date: latest ? (latest.reviewDate || '') : '',
        profile_url: '/?view=cms&id=' + encodeURIComponent(cid),
        review_url: '/?view=cms&id=' + encodeURIComponent(cid) + '&drill=review',
      };
    };
    const clientsWithReports = clients.filter(c => (byClient.get(String(c.id)) || []).length > 0).map(toClientSummary);
    const clientsWithoutReports = clients.filter(c => (byClient.get(String(c.id)) || []).length === 0).map(toClientSummary);
    const recentClients = clients
      .slice()
      .sort((a, b) => {
        const la = (byClient.get(String(a.id)) || []).map(x => String(x.at || x.createdAt || '')).sort().pop() || '';
        const lb = (byClient.get(String(b.id)) || []).map(x => String(x.at || x.createdAt || '')).sort().pop() || '';
        const ta = la || String(a.updatedAt || a.createdAt || '');
        const tb = lb || String(b.updatedAt || b.createdAt || '');
        return tb.localeCompare(ta);
      })
      .slice(0, 5)
      .map(toClientSummary);
    const reviews = allReviews.slice().sort((a, b) => String(b.at || b.createdAt || '').localeCompare(String(a.at || a.createdAt || ''))).slice(0, limit);
    const out = {
      accessible_clients: clients.length,
      review_reports_count: allReviews.length,
      clients_with_reports_count: clientsWithReports.length,
      clients_without_reports_count: clientsWithoutReports.length,
      clients_with_reports: clientsWithReports,
      clients_without_reports: clientsWithoutReports,
      recent_clients: recentClients,
      review_reports: reviews.map(r => {
        const cid = String(r.clientId || '');
        const c = clientById.get(cid);
        return {
          id: r.id,
          client_id: cid,
          client_name: r.clientName || (c ? (c.cmsName || c.name || '') : ''),
          title: r.title || r.name || r.file || 'Client Review Report',
          file: r.file || '',
          review_date: r.reviewDate || '',
          created_at: r.at || r.createdAt || '',
          review_url: cid ? '/?view=cms&id=' + encodeURIComponent(cid) + '&drill=review' : '',
          report_url: (cid && r.id) ? '/?view=cms&id=' + encodeURIComponent(cid) + '&drill=review&report_id=' + encodeURIComponent(String(r.id)) : '',
          client_url: cid ? '/?view=cms&id=' + encodeURIComponent(cid) : '',
        };
      }),
      server_side_generate_supported: false,
      note: 'Review reports are generated client-side in BOSS via ReviewReport.open(clientId) (open review_url directly). RIYA cannot generate/save new .xlsx review reports server-side yet.',
      book_aum_summary: null,
      ria_book_report: null,
    };
    try {
      if (bookAum && typeof bookAum.summarize === 'function') {
        out.book_aum_summary = bookAum.summarize(clients, getArr('platformHoldings'), getArr('transactions'));
      } else {
        const cids = new Set(clients.map(c => String(c.id)));
        const tot = getArr('platformHoldings').filter(h => h && !h.deletedAt && cids.has(String(h.clientId))).reduce((n, h) => n + num(h.current || h.currentValue), 0);
        out.book_aum_summary = { clients: clients.length, reported_aum: Math.round(tot * 100) / 100 };
      }
    } catch (e) {}
    if (req.query.include_book === '1' && riaEngineCall) {
      const r = await riaEngineCall('POST', '/book/report', {
        stores: buildScopedStoresForUser(user, clients),
        user: { id: user.id, name: user.name || '', email: user.email || '', role: user.role || '' },
      }, 60000);
      if (r.status === 200) out.ria_book_report = r.body;
    }
    res.set('Cache-Control', 'no-store').json(out);
  });

  app.get('/api/internal/ria/sdc', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(req.query.limit || 15), 50));
    let courses = getArr('sdcCourses').filter(c => c && !c.deletedAt);
    try {
      if (sdcServer && typeof sdcServer.filterCourses === 'function') {
        courses = JSON.parse(sdcServer.filterCourses(JSON.stringify(courses), user));
      }
    } catch (e) {}
    if (q) courses = courses.filter(c => JSON.stringify([c.title, c.category, c.description]).toLowerCase().includes(q));
    const progress = getArr('sdcProgress').filter(p => p && String(p.userId) === String(user.id));
    const videos = getArr('lmsVideos').filter(v => v && !v.deletedAt && (!q || String(v.title || '').toLowerCase().includes(q)));
    res.set('Cache-Control', 'no-store').json({
      courses: courses.slice(0, limit).map(c => ({ id: c.id, title: c.title || '', category: c.category || '', lessons_count: Array.isArray(c.lessons) ? c.lessons.length : 0 })),
      own_progress_count: progress.length,
      videos: videos.slice(0, limit).map(v => ({ id: v.id, title: v.title || '', kind: v.kind || 'video' })),
    });
  });

  app.get('/api/internal/ria/knowledge', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const q = String(req.query.q || '').trim();
    const hv = RiaBuiltin && typeof RiaBuiltin.knowledgeFor === 'function' ? RiaBuiltin.knowledgeFor(q) : '';
    res.set('Cache-Control', 'no-store').json({ query: q, house_view: hv || '' });
  });

  app.post('/api/internal/ria/actions/create-task', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const approvalId = String(req.headers['x-riya-approval-id'] || (req.body && req.body.approval_id) || '').trim();
    if (!approvalId) {
      return res.status(403).json({ error: 'Explicit approval receipt (X-RIYA-Approval-Id) is required.' });
    }
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const dueDate = String(b.due_date || '').trim();
    if (!title || !dueDate) return res.status(400).json({ error: 'title and due_date are required.' });
    const nowIso = new Date().toISOString();
    const today = nowIso.slice(0, 10);
    if (dueDate < today) {
      return res.status(400).json({ error: 'due_date cannot be earlier than assigned date (' + today + ').' });
    }
    if (b.client_id) {
      const okClient = scopedLiveClients(user).some(c => String(c.id) === String(b.client_id));
      if (!okClient) return res.status(403).json({ error: 'Forbidden: target client is outside your scope.' });
    }
    const task = {
      id: 'TSK-RIYA-' + crypto.randomBytes(6).toString('hex').toUpperCase(),
      title,
      clientId: b.client_id || '',
      notes: String(b.notes || ''),
      priority: String(b.priority || 'Normal'),
      dueDate,
      assignedDate: today,
      overallStatus: 'Pending',
      createdBy: user.member_id || user.email || String(user.id),
      assignedTo: user.member_id || user.email || String(user.id),
      createdAt: nowIso,
      source: 'riya_approved_action',
      approvalId,
    };
    const tasks = getArr('tasks');
    tasks.push(task);
    if (writeStoreArr) writeStoreArr('tasks', tasks);
    else store.tasks = JSON.stringify(tasks);
    if (writeHistory) { try { writeHistory('tasks', [{ op: 'insert', id: task.id, after: task }], user); } catch (e) {} }
    if (publishChange) { try { publishChange('tasks', 'riya_task_created'); } catch (e) {} }
    res.set('Cache-Control', 'no-store').status(201).json({ ok: true, task_id: task.id, task });
  });

  // ── Unified Family Mapping Planner (shared by preview & approved write) ────
  function _clientAumMap(holdings) {
    const map = new Map();
    (holdings || []).forEach(h => {
      if (!h || h.deletedAt || !h.clientId) return;
      const cid = String(h.clientId);
      map.set(cid, (map.get(cid) || 0) + num(h.current || h.currentValue));
    });
    return map;
  }

  function _normalizeMemberSpecs(body) {
    const raw = Array.isArray(body.members)
      ? body.members
      : (Array.isArray(body.member_ids) ? body.member_ids.map(id => ({ client_id: id })) : []);
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      const cid = String((item && (item.client_id || item.id)) || item || '').trim();
      const rel = String((item && item.relationship) || body.relationship || '').trim();
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      out.push({ client_id: cid, relationship: rel });
    }
    return out;
  }

  function _familySnapshot(clientList, aumMap, focusHeadId) {
    const head = focusHeadId ? clientList.find(c => c && !c.deletedAt && String(c.id) === String(focusHeadId)) : null;
    if (!head) return null;
    const members = clientList.filter(c => c && !c.deletedAt && String(c.id) !== String(head.id) && String(c.familyHeadLookup || '') === String(head.id));
    const toNode = (c, roleLabel) => ({
      id: String(c.id),
      name: c.cmsName || c.name || String(c.id),
      role: roleLabel,
      relationship: roleLabel === 'Head' ? 'Head' : (c.familyRelationship || 'Member'),
      branch: c.branch || c.branchName || '',
      individual_aum: Math.round((aumMap.get(String(c.id)) || 0) * 100) / 100,
    });
    const nodes = [toNode(head, 'Head')].concat(members.map(m => toNode(m, 'Member')));
    const combinedAum = Math.round(nodes.reduce((s, n) => s + n.individual_aum, 0) * 100) / 100;
    return {
      family_head_id: String(head.id),
      family_head_name: head.cmsName || head.name || String(head.id),
      member_count: nodes.length,
      combined_aum: combinedAum,
      family_review_clients: nodes.map(n => ({ id: n.id, name: n.name, role: n.role, relationship: n.relationship })),
      tree: nodes,
    };
  }

  function planFamilyMapping(allClients, holdings, scopedIds, body) {
    const b = body || {};
    const opRaw = String(b.operation || 'link_members').trim().toLowerCase();
    const ALLOWED_OPS = new Set(['link_members', 'unlink_member', 'change_head', 'update_relationship']);
    if (!ALLOWED_OPS.has(opRaw)) {
      return { status: 400, error: 'Unsupported operation. Use: link_members, unlink_member, change_head, or update_relationship.' };
    }
    const aumMap = _clientAumMap(holdings);
    const cloned = allClients.map(c => (c ? Object.assign({}, c) : c));
    const live = cloned.filter(c => c && !c.deletedAt);
    const byId = new Map(live.map(c => [String(c.id), c]));
    const warnings = [];
    const patches = [];
    const touchedIds = new Set();

    const ensureScoped = (cid, label) => {
      if (!cid || !scopedIds.has(cid) || !byId.has(cid)) {
        return { error: `Forbidden: ${label} (${cid || 'empty'}) is missing or outside your scope.`, status: 403 };
      }
      return null;
    };

    let headId = String(b.family_head_id || '').trim();
    const newHeadId = String(b.new_head_id || '').trim();
    const memberSpecs = _normalizeMemberSpecs(b);

    if (!headId && opRaw !== 'link_members' && memberSpecs.length) {
      const first = byId.get(memberSpecs[0].client_id);
      if (first) {
        headId = String(first.familyHeadLookup || (first.familyMappingType === 'Family Head' ? first.id : '')).trim();
      }
    }

    let beforeHeadId = headId;
    let afterHeadId = headId;

    if (opRaw === 'link_members') {
      if (!headId || !memberSpecs.length) {
        return { status: 400, error: 'family_head_id and at least one member (member_ids or members) are required.' };
      }
      const errH = ensureScoped(headId, 'family_head_id');
      if (errH) return errH;
      const filtered = memberSpecs.filter(s => s.client_id !== headId);
      if (!filtered.length) return { status: 400, error: 'No valid distinct family member client IDs provided.' };
      for (const spec of filtered) {
        const errM = ensureScoped(spec.client_id, 'member client_id');
        if (errM) return errM;
        const mObj = byId.get(spec.client_id);
        const prevHead = String(mObj.familyHeadLookup || '').trim();
        if (prevHead && prevHead !== headId) {
          warnings.push(`${mObj.cmsName || mObj.id} is currently linked under another Family Head (${prevHead}) and will be moved.`);
        }
        if (mObj.familyMappingType === 'Family Head') {
          const ownKids = live.filter(x => String(x.familyHeadLookup || '') === String(mObj.id));
          if (ownKids.length) warnings.push(`${mObj.cmsName || mObj.id} is currently a Family Head with ${ownKids.length} linked member(s); reassign those members separately if needed.`);
        }
        touchedIds.add(spec.client_id);
        patches.push({
          id: spec.client_id,
          apply: (obj, nowIso, approvalId) => {
            obj.familyMappingType = 'Family Member';
            obj.familyOrIndividual = 'Family';
            obj.familyHeadLookup = headId;
            if (spec.relationship) obj.familyRelationship = spec.relationship;
            obj.updatedAt = nowIso;
            obj.lastMappingApprovalId = approvalId;
          },
        });
      }
      touchedIds.add(headId);
      patches.push({
        id: headId,
        apply: (obj, nowIso, approvalId) => {
          obj.familyMappingType = 'Family Head';
          obj.familyOrIndividual = 'Family';
          obj.familyHeadLookup = '';
          obj.updatedAt = nowIso;
          obj.lastMappingApprovalId = approvalId;
        },
      });
    } else if (opRaw === 'unlink_member') {
      if (!memberSpecs.length) {
        return { status: 400, error: 'At least one member (member_ids or members) is required for unlink_member.' };
      }
      for (const spec of memberSpecs) {
        const errM = ensureScoped(spec.client_id, 'member client_id');
        if (errM) return errM;
        const mObj = byId.get(spec.client_id);
        if (mObj.familyMappingType === 'Family Head') {
          return { status: 400, error: `${mObj.cmsName || mObj.id} is a Family Head. Use change_head first before unlinking.` };
        }
        if (!mObj.familyHeadLookup) {
          warnings.push(`${mObj.cmsName || mObj.id} is not currently linked to a family head.`);
        }
        touchedIds.add(spec.client_id);
        patches.push({
          id: spec.client_id,
          apply: (obj, nowIso, approvalId) => {
            obj.familyMappingType = 'Individual';
            obj.familyOrIndividual = 'Individual';
            obj.familyHeadLookup = '';
            obj.familyRelationship = '';
            obj.updatedAt = nowIso;
            obj.lastMappingApprovalId = approvalId;
          },
        });
      }
      if (headId && byId.has(headId)) {
        const removedSet = new Set(memberSpecs.map(s => s.client_id));
        const remaining = live.filter(x => String(x.familyHeadLookup || '') === headId && !removedSet.has(String(x.id)));
        if (remaining.length === 0) {
          warnings.push(`Family Head (${(byId.get(headId).cmsName || headId)}) will have 0 linked members and will revert to Individual.`);
          touchedIds.add(headId);
          patches.push({
            id: headId,
            apply: (obj, nowIso, approvalId) => {
              obj.familyMappingType = 'Individual';
              obj.familyOrIndividual = 'Individual';
              obj.familyHeadLookup = '';
              obj.familyRelationship = '';
              obj.updatedAt = nowIso;
              obj.lastMappingApprovalId = approvalId;
            },
          });
        }
      }
    } else if (opRaw === 'change_head') {
      if (!newHeadId) {
        return { status: 400, error: 'new_head_id is required for change_head.' };
      }
      const errNH = ensureScoped(newHeadId, 'new_head_id');
      if (errNH) return errNH;
      const newHeadObj = byId.get(newHeadId);
      const oldHeadId = headId || String(newHeadObj.familyHeadLookup || '').trim();
      if (!oldHeadId) {
        return { status: 400, error: 'family_head_id (current head) could not be determined for change_head.' };
      }
      if (oldHeadId === newHeadId) {
        return { status: 400, error: 'new_head_id must be different from current family_head_id.' };
      }
      const errOH = ensureScoped(oldHeadId, 'current family_head_id');
      if (errOH) return errOH;
      if (String(newHeadObj.familyHeadLookup || '') !== oldHeadId) {
        warnings.push(`${newHeadObj.cmsName || newHeadId} was not previously listed under ${oldHeadId} — verify actual client records before approving.`);
      }
      beforeHeadId = oldHeadId;
      afterHeadId = newHeadId;
      const oldHeadRel = String(b.old_head_relationship || (memberSpecs.find(s => s.client_id === oldHeadId) || {}).relationship || '').trim();
      touchedIds.add(newHeadId);
      patches.push({
        id: newHeadId,
        apply: (obj, nowIso, approvalId) => {
          obj.familyMappingType = 'Family Head';
          obj.familyOrIndividual = 'Family';
          obj.familyHeadLookup = '';
          obj.familyRelationship = '';
          obj.updatedAt = nowIso;
          obj.lastMappingApprovalId = approvalId;
        },
      });
      touchedIds.add(oldHeadId);
      patches.push({
        id: oldHeadId,
        apply: (obj, nowIso, approvalId) => {
          obj.familyMappingType = 'Family Member';
          obj.familyOrIndividual = 'Family';
          obj.familyHeadLookup = newHeadId;
          if (oldHeadRel) obj.familyRelationship = oldHeadRel;
          obj.updatedAt = nowIso;
          obj.lastMappingApprovalId = approvalId;
        },
      });
      for (const m of live) {
        const mid = String(m.id);
        if (mid === newHeadId || mid === oldHeadId) continue;
        if (String(m.familyHeadLookup || '') === oldHeadId) {
          touchedIds.add(mid);
          patches.push({
            id: mid,
            apply: (obj, nowIso, approvalId) => {
              obj.familyMappingType = 'Family Member';
              obj.familyOrIndividual = 'Family';
              obj.familyHeadLookup = newHeadId;
              obj.updatedAt = nowIso;
              obj.lastMappingApprovalId = approvalId;
            },
          });
        }
      }
    } else if (opRaw === 'update_relationship') {
      if (!memberSpecs.length) {
        return { status: 400, error: 'At least one member with { client_id, relationship } is required for update_relationship.' };
      }
      for (const spec of memberSpecs) {
        const errM = ensureScoped(spec.client_id, 'member client_id');
        if (errM) return errM;
        if (!spec.relationship) {
          return { status: 400, error: `relationship is required for client_id ${spec.client_id}.` };
        }
        const mObj = byId.get(spec.client_id);
        if (mObj.familyMappingType === 'Family Head' || !mObj.familyHeadLookup) {
          return { status: 400, error: `${mObj.cmsName || mObj.id} is not a linked Family Member. Link them first or use change_head.` };
        }
        touchedIds.add(spec.client_id);
        patches.push({
          id: spec.client_id,
          apply: (obj, nowIso, approvalId) => {
            obj.familyRelationship = spec.relationship;
            obj.updatedAt = nowIso;
            obj.lastMappingApprovalId = approvalId;
          },
        });
      }
    }

    const beforeSnap = _familySnapshot(cloned, aumMap, beforeHeadId);
    const nowPreview = new Date().toISOString();
    for (const p of patches) {
      const target = cloned.find(c => c && String(c.id) === p.id);
      if (target) p.apply(target, nowPreview, 'preview');
    }
    const afterSnap = _familySnapshot(cloned, aumMap, afterHeadId);
    const beforeAum = beforeSnap ? beforeSnap.combined_aum : 0;
    const afterAum = afterSnap ? afterSnap.combined_aum : 0;

    return {
      status: 200,
      operation: opRaw,
      approval_required: true,
      before: beforeSnap,
      after: afterSnap,
      aum_delta: Math.round((afterAum - beforeAum) * 100) / 100,
      affected_clients: Array.from(touchedIds).map(id => {
        const o = byId.get(id);
        return o ? { id, name: o.cmsName || o.name || id } : { id, name: id };
      }),
      warnings,
      patches,
    };
  }

  // Read-only Before/After preview endpoint (call BEFORE approval!)
  app.post('/api/internal/ria/actions/preview-family-mapping', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const scoped = scopedLiveClients(user);
    const scopedIds = new Set(scoped.map(c => String(c.id)));
    const plan = planFamilyMapping(getArr('clients'), getArr('platformHoldings'), scopedIds, req.body || {});
    if (plan.status !== 200) {
      return res.set('Cache-Control', 'no-store').status(plan.status).json({ error: plan.error });
    }
    res.set('Cache-Control', 'no-store').status(200).json({
      ok: true,
      preview_only: true,
      operation: plan.operation,
      approval_required: true,
      before: plan.before,
      after: plan.after,
      aum_delta: plan.aum_delta,
      affected_clients: plan.affected_clients,
      warnings: plan.warnings,
      note: 'Verify client identities and relationships carefully before approving boss_update_family_mapping.',
    });
  });

  // Strictly approval-gated write endpoint (all 4 operations via shared planner)
  app.post('/api/internal/ria/actions/update-family-mapping', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const approvalId = String(req.headers['x-riya-approval-id'] || (req.body && req.body.approval_id) || '').trim();
    if (!approvalId) {
      return res.status(403).json({ error: 'Explicit approval receipt (X-RIYA-Approval-Id) is required.' });
    }
    const scoped = scopedLiveClients(user);
    const scopedIds = new Set(scoped.map(c => String(c.id)));
    const clients = getArr('clients');
    const plan = planFamilyMapping(clients, getArr('platformHoldings'), scopedIds, req.body || {});
    if (plan.status !== 200) {
      return res.set('Cache-Control', 'no-store').status(plan.status).json({ error: plan.error });
    }
    const nowIso = new Date().toISOString();
    const changes = [];
    for (const patch of plan.patches) {
      const obj = clients.find(c => c && String(c.id) === patch.id);
      if (!obj) continue;
      const beforeCopy = Object.assign({}, obj);
      patch.apply(obj, nowIso, approvalId);
      changes.push({ op: 'update', id: obj.id, before: beforeCopy, after: obj });
    }
    if (writeStoreArr) writeStoreArr('clients', clients);
    else store.clients = JSON.stringify(clients);
    if (writeHistory) { try { writeHistory('clients', changes, user); } catch (e) {} }
    if (publishChange) { try { publishChange('clients', 'riya_family_mapping_updated'); } catch (e) {} }
    const afterHead = plan.after ? plan.after.family_head_id : '';
    const afterName = plan.after ? plan.after.family_head_name : '';
    res.set('Cache-Control', 'no-store').status(200).json({
      ok: true,
      operation: plan.operation,
      family_head_id: afterHead,
      family_head_name: afterName,
      before: plan.before,
      after: plan.after,
      aum_delta: plan.aum_delta,
      mapped_members: plan.after ? plan.after.family_review_clients.filter(x => x.role === 'Member').map(x => ({ client_id: x.id, name: x.name, relationship: x.relationship })) : [],
      affected_clients: plan.affected_clients,
      warnings: plan.warnings,
      approval_id: approvalId,
      updated_at: nowIso,
    });
  });

  // ── HR Attendance (Option B — real BOSS attendanceGuard + attendanceRulesGuard) ──
  /* attendance is kept per team member (the page writes userId = the member's id) */
  function _attUserIdOf(user) {
    return String(user.member_id || '');
  }
  function _attTodayDate() {
    if (typeof bizNow === 'function') {
      try { return bizNow().date; } catch (e) {}
    }
    return new Date().toISOString().slice(0, 10);
  }
  function _attSummary(rec, date, attUid) {
    const sessions = rec && Array.isArray(rec.sessions) ? rec.sessions.filter(Boolean) : [];
    const open = sessions.find(s => s && s.in && !s.out) || null;
    const last = sessions.length ? sessions[sessions.length - 1] : null;
    return {
      user_id: attUid,
      date,
      punched_in: sessions.length > 0,
      currently_in: Boolean(open),
      session_count: sessions.length,
      last_in: last ? (last.in || null) : null,
      last_out: last ? (last.out || null) : null,
      sessions: sessions.map(s => ({
        in: s.in || null,
        out: s.out || null,
        source: s.inLoc && s.inLoc.why ? s.inLoc.why : (s.inLoc && s.inLoc.ok ? 'gps' : 'not_captured'),
      })),
      attendance_url: '/?view=hr_att',
      location_note: 'Browser GPS is not captured via RIYA chat; punch records state this honestly.',
    };
  }

  app.get('/api/internal/ria/attendance/status', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const attUid = _attUserIdOf(user);
    const date = _attTodayDate();
    const all = getArr('hrAttendance');
    const rec = all.find(r => r && String(r.userId) === attUid && String(r.date) === date) || null;
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      attendance: _attSummary(rec, date, attUid),
      note: 'Scheduled unattended auto-punch is intentionally NOT supported — employees must explicitly confirm each punch-in/out (daily 9:00 AM / 6:00 PM reminders can be used instead).',
    });
  });

  app.post('/api/internal/ria/actions/attendance-punch', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const approvalId = String(req.headers['x-riya-approval-id'] || (req.body && req.body.approval_id) || '').trim();
    if (!approvalId) {
      return res.status(403).json({ error: 'Explicit approval receipt (X-RIYA-Approval-Id) is required for attendance punch.' });
    }
    if (!_attUserIdOf(user)) {
      return res.status(403).json({ error: 'This sign-in is not linked to a team member, and attendance is kept per team member.' });
    }
    /* where the firm requires a location for a punch, a chat cannot give one: punch on the HR page */
    try {
      const cfg = typeof hrConfigNow === 'function' ? hrConfigNow() : null;
      if (cfg && cfg.location && cfg.location.required) {
        return res.status(409).json({ error: 'Your firm requires your location for a punch, which a chat cannot give. Punch in on the HR > Attendance page.', attendance_url: '/?view=hr_att' });
      }
    } catch (e) { /* no HR config: the guards below still apply */ }
    const action = String((req.body && req.body.action) || '').trim().toLowerCase();
    if (action !== 'punch_in' && action !== 'punch_out') {
      return res.status(400).json({ error: "action must be 'punch_in' or 'punch_out'." });
    }

    const attUid = _attUserIdOf(user);
    const date = _attTodayDate();
    const nowIso = new Date().toISOString();
    const beforeList = getArr('hrAttendance');
    const beforeStr = JSON.stringify(beforeList);
    const nextList = beforeList.map(r => (r ? JSON.parse(JSON.stringify(r)) : r));
    let rec = nextList.find(r => r && String(r.userId) === attUid && String(r.date) === date);
    const beforeRec = rec ? JSON.parse(JSON.stringify(rec)) : null;
    const locStamp = {
      ok: false,
      status: 'unavailable',
      why: 'Recorded via RIYA chat (explicit user approval ' + approvalId + '; browser GPS not captured)',
    };

    if (action === 'punch_in') {
      if (!rec) {
        rec = { id: 'HRA-' + Date.now().toString(36).toUpperCase(), userId: attUid, date, sessions: [], createdAt: nowIso, createdBy: attUid };
        nextList.push(rec);
      }
      rec.sessions = (Array.isArray(rec.sessions) ? rec.sessions : []).concat([{
        in: nowIso, out: null, inBy: attUid, inLoc: locStamp,
      }]);
      rec.updatedAt = nowIso;
    } else {
      if (!rec || !Array.isArray(rec.sessions) || !rec.sessions.some(s => s && s.in)) {
        return res.status(400).json({ error: 'You have not punched in today — punch in first before punching out.' });
      }
      const open = rec.sessions.find(s => s && s.in && !s.out) || rec.sessions.filter(s => s && s.in).slice(-1)[0];
      if (!open) return res.status(400).json({ error: 'No attendance session found to punch out.' });
      if (open.out) {
        open.outHistory = (Array.isArray(open.outHistory) ? open.outHistory : []).concat([{
          out: open.out, outBy: open.outBy, outLoc: open.outLoc,
        }]);
      }
      open.out = nowIso;
      open.outBy = attUid;
      open.outLoc = locStamp;
      rec.updatedAt = nowIso;
    }

    const afterStr = JSON.stringify(nextList);
    if (typeof attendanceGuard === 'function') {
      const g1 = attendanceGuard(beforeStr, afterStr);   /* null, or the reason as a string */
      if (g1) {
        return res.set('Cache-Control', 'no-store').status(400).json({ error: typeof g1 === 'string' ? g1 : ((g1.problems || []).join(' ') || 'Refused by the attendance rules.') });
      }
    }
    if (typeof attendanceRulesGuard === 'function') {
      const g2 = attendanceRulesGuard(beforeStr, afterStr);
      if (g2) {
        return res.set('Cache-Control', 'no-store').status(400).json({ error: String(g2) });
      }
    }

    if (writeStoreArr) writeStoreArr('hrAttendance', nextList);
    else store.hrAttendance = afterStr;
    if (writeHistory) {
      try {
        writeHistory('hrAttendance', [{ op: beforeRec ? 'update' : 'insert', id: rec.id, before: beforeRec, after: rec }], user);
      } catch (e) {}
    }
    if (publishChange) {
      try { publishChange('hrAttendance', action === 'punch_in' ? 'riya_punch_in' : 'riya_punch_out'); } catch (e) {}
    }
    return res.set('Cache-Control', 'no-store').status(200).json({
      ok: true,
      action,
      record_id: rec.id,
      at: nowIso,
      attendance: _attSummary(rec, date, attUid),
    });
  });

  // ── Feature #1: Client Meeting Prep Briefing Card (read-only, strictly scoped) ──
  app.get('/api/internal/ria/client-briefing', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const cid = String(req.query.client_id || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();
    if (!cid && !q) {
      return res.status(400).json({ error: 'Provide client_id or q (client name) for meeting briefing.' });
    }
    const scoped = scopedLiveClients(user);
    const client = cid
      ? scoped.find(c => String(c.id) === cid)
      : scoped.find(c => String(c.cmsName || c.name || '').toLowerCase().includes(q) || String(c.id || '').toLowerCase() === q);
    if (!client) {
      return res.status(404).json({ error: 'Client not found or outside your authorized scope.' });
    }
    const targetId = String(client.id);
    const holdings = getArr('platformHoldings').filter(h => h && !h.deletedAt);
    const aumMap = _clientAumMap(holdings);
    const clientHoldings = holdings.filter(h => String(h.clientId || '') === targetId);
    const topHoldings = clientHoldings
      .slice()
      .sort((a, b) => num(b.currentValue || b.value || b.aum) - num(a.currentValue || a.value || a.aum))
      .slice(0, 5)
      .map(h => ({
        scheme: h.schemeName || h.scheme || h.category || 'Holding',
        category: h.category || '',
        invested: Math.round(num(h.investedValue || h.invested)),
        current_value: Math.round(num(h.currentValue || h.value || h.aum)),
        xirr: h.xirr != null ? String(h.xirr) : null,
      }));
    const totalAum = Math.round(aumMap.get(targetId) || 0);
    const totalSip = Math.round(num(client.sipAmount || client.liveSip || client.monthlySip));

    // Family group (scoped only!)
    const headId = client.familyMappingType === 'Family Head' ? targetId : String(client.familyHeadLookup || '').trim();
    const familyRows = headId
      ? scoped.filter(c => String(c.id) === headId || String(c.familyHeadLookup || '') === headId)
      : [client];
    const familyAum = Math.round(familyRows.reduce((s, c) => s + (aumMap.get(String(c.id)) || 0), 0));

    // Tasks for this client
    const tasks = getArr('tasks').filter(t => t && !t.deletedAt && String(t.clientId || '') === targetId);
    const pendingTasks = tasks.filter(t => !/done|complete|closed|cancel/i.test(String(t.status || ''))).map(t => ({
      id: t.id, title: t.title || t.taskType || 'Task', status: t.status || 'Open', due_date: t.dueDate || '',
      task_url: '/?view=dst&id=' + encodeURIComponent(String(t.id)),
    }));

    // Detect real compliance / onboarding gaps (zero hallucination!)
    const gaps = [];
    const kycLow = String(client.kycStatus || '').toLowerCase();
    if (!kycLow || /hold|reject|pend|not/i.test(kycLow)) gaps.push('KYC: ' + (client.kycStatus || 'Not recorded'));
    const mandLow = String(client.mandateStatus || '').toLowerCase();
    if (!mandLow || /reject|pend|fail|not/i.test(mandLow)) gaps.push('Mandate: ' + (client.mandateStatus || 'Not recorded'));
    if (client.familyMappingType === 'Individual' || (!client.familyHeadLookup && client.familyMappingType !== 'Family Head')) {
      gaps.push('Family mapping: Independent (unlinked)');
    }
    if (!totalAum) gaps.push('No active holdings recorded yet');

    return res.set('Cache-Control', 'no-store').json({
      ok: true,
      briefing: {
        client_id: targetId,
        name: client.cmsName || client.name || targetId,
        stage: client.cmsStage || client.stage || '',
        kyc_status: client.kycStatus || '',
        mandate_status: client.mandateStatus || '',
        mandate_date: client.mandateDate || '',
        risk_profile: client.riskProfile || '',
        onboarding_date: client.dateOfOnboarding || client.onboardingDate || '',
        live_aum: totalAum,
        live_sip: totalSip,
        holdings_count: clientHoldings.length,
        top_holdings: topHoldings,
        family: {
          head_id: headId || '',
          member_count: familyRows.length,
          combined_aum: familyAum,
          members: familyRows.map(m => ({ id: m.id, name: m.cmsName || m.name || m.id, role: m.familyMappingType || 'Individual', relationship: m.familyRelationship || '' })),
        },
        pending_tasks: pendingTasks,
        gaps,
        links: {
          profile_url: '/?view=cms&id=' + encodeURIComponent(targetId),
          aum_url: '/?view=cms&id=' + encodeURIComponent(targetId) + '&drill=aum',
          sip_url: '/?view=cms&id=' + encodeURIComponent(targetId) + '&drill=sip',
          review_url: '/?view=cms&id=' + encodeURIComponent(targetId) + '&drill=review',
        },
      },
      source: 'BOSS CRM live records (read-only meeting prep briefing)',
    });
  });

  // ── Feature #2: Daily Morning RM Digest (read-only, strictly scoped) ──
  app.get('/api/internal/ria/morning-digest', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const today = _attTodayDate();
    const scoped = scopedLiveClients(user);
    const scopedIds = new Set(scoped.map(c => String(c.id)));
    const clientNameMap = new Map(scoped.map(c => [String(c.id), c.cmsName || c.name || String(c.id)]));

    const tasks = getArr('tasks').filter(t => t && !t.deletedAt && (!t.clientId || scopedIds.has(String(t.clientId))));
    const openTasks = tasks.filter(t => !/done|complete|closed|cancel/i.test(String(t.status || '')));
    const overdueTasks = openTasks.filter(t => t.dueDate && String(t.dueDate).slice(0, 10) < today);
    const dueTodayTasks = openTasks.filter(t => t.dueDate && String(t.dueDate).slice(0, 10) === today);

    const meetings = getArr('meetings').filter(m => m && !m.deletedAt && String(m.date || m.start || '').slice(0, 10) === today);
    const mandateWatch = scoped.filter(c => /pend|reject|init|fail|await/i.test(String(c.mandateStatus || ''))).map(c => ({
      client_id: c.id, name: c.cmsName || c.name || c.id, mandate_status: c.mandateStatus,
      profile_url: '/?view=cms&id=' + encodeURIComponent(String(c.id)),
    }));
    const kycWatch = scoped.filter(c => /hold|reject|pend|not/i.test(String(c.kycStatus || ''))).map(c => ({
      client_id: c.id, name: c.cmsName || c.name || c.id, kyc_status: c.kycStatus,
      profile_url: '/?view=cms&id=' + encodeURIComponent(String(c.id)),
    }));

    const attUid = _attUserIdOf(user);
    const attRec = getArr('hrAttendance').find(r => r && String(r.userId) === attUid && String(r.date) === today) || null;
    const fmtTask = t => ({
      id: t.id, title: t.title || t.taskType || 'Task', due_date: t.dueDate || '',
      client_name: t.clientId ? (clientNameMap.get(String(t.clientId)) || t.clientId) : '',
      task_url: '/?view=dst&id=' + encodeURIComponent(String(t.id)),
    });

    return res.set('Cache-Control', 'no-store').json({
      ok: true,
      date: today,
      digest: {
        accessible_clients: scoped.length,
        attendance: _attSummary(attRec, today, attUid),
        meetings_today_count: meetings.length,
        meetings_today: meetings.slice(0, 10).map(m => ({ id: m.id, title: m.title || m.subject || 'Meeting', time: m.time || m.start || '' })),
        overdue_tasks_count: overdueTasks.length,
        overdue_tasks: overdueTasks.slice(0, 10).map(fmtTask),
        due_today_tasks_count: dueTodayTasks.length,
        due_today_tasks: dueTodayTasks.slice(0, 10).map(fmtTask),
        mandate_watchlist_count: mandateWatch.length,
        mandate_watchlist: mandateWatch.slice(0, 10),
        kyc_watchlist_count: kycWatch.length,
        kyc_watchlist: kycWatch.slice(0, 10),
      },
      source: 'BOSS CRM live records (read-only morning RM digest)',
    });
  });

  // ── Feature #3: Dashboard LIVE AUM & LIVE SIP Book Summary (exact BookAum parity, strictly scoped) ──
  const BookAumBridge = require(path.join(__dirname, 'public', 'book-aum.js'));
  function _groupBookRows(rows, keyOf, valOf) {
    const by = {};
    for (const r of rows) {
      const k = String(keyOf(r) || '').trim() || '—';
      by[k] = (by[k] || 0) + (Number(valOf(r)) || 0);
    }
    return Object.keys(by)
      .map(label => ({ label, value: Math.round(by[label]) }))
      .filter(x => x.value > 0)
      .sort((a, b) => b.value - a.value);
  }
  function _bookCuts(rows, valOf) {
    return {
      product: _groupBookRows(rows, r => r.product, valOf),
      asset: _groupBookRows(rows, r => r.asset, valOf),
      platform: _groupBookRows(rows, r => r.platform, valOf),
      branch: _groupBookRows(rows, r => r.branch, valOf),
      rm: _groupBookRows(rows, r => r.rm, valOf),
      source: _groupBookRows(rows, r => r.source, valOf),
    };
  }
  app.get('/api/internal/ria/book-summary', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const scoped = scopedLiveClients(user);
    const scopedIds = new Set(scoped.map(c => String(c.id)));
    const holdings = getArr('platformHoldings').filter(h => h && !h.deletedAt && scopedIds.has(String(h.clientId)));
    const sips = getArr('platformSips').filter(s => s && !s.deletedAt && scopedIds.has(String(s.clientId)));
    const txns = BookAumBridge.eligibleTxns(getArr('transactions')).filter(t => t && scopedIds.has(String(t.clientId)));
    const input = { clients: scoped, holdings, sips, txns };
    const book = BookAumBridge.bookRows(input);
    const sum = BookAumBridge.aumSummary(book, input);
    const aumRows = book.filter(r => r.aum > 0);
    const sipRows = book.filter(r => r.sip > 0);
    const liveSipTotal = Math.round(sipRows.reduce((acc, r) => acc + (Number(r.sip) || 0), 0));
    const clientsWithSip = new Set(sipRows.map(r => String(r.clientId || r.id || ''))).size;
    return res.set('Cache-Control', 'no-store').json({
      ok: true,
      scope_role: user.role,
      clients_in_scope: scoped.length,
      live_aum_total: Math.round(sum.total || 0),
      live_sip_total: liveSipTotal,
      clients_with_aum: sum.clientsWithAum || 0,
      clients_with_sip: clientsWithSip,
      platform_as_on: sum.platformAsOn || null,
      aum_by: _bookCuts(aumRows, r => r.aum),
      sip_by: _bookCuts(sipRows, r => r.sip),
      links: { dashboard_url: '/?view=dashboard' },
      source: 'BOSS Dashboard Live AUM & Live SIP (book-aum.js exact parity, role-scoped)',
    });
  });

  // ── 3. Authenticated BOSS -> RIYA Master Gateway Proxy (/api/ria/v1/*) ────────
  app.get('/api/ria/v1/health', checkApiKey, async (req, res) => {
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ error: 'not signed in' });
    if (getBridgeSecret().length < 16) {
      return res.set('Cache-Control', 'no-store').json({ ok: false, status: 'NOT_CONFIGURED', error: 'RIYA_BOSS_BRIDGE_SECRET is not set.' });
    }
    const r = await httpJsonRequest(getRiyaBaseUrl() + '/api/v1/health', { timeout: 15000 });
    if (r.status !== 200) {
      return res.set('Cache-Control', 'no-store').json({ ok: false, status: 'UNAVAILABLE', error: (r.body && r.body.error) || 'RIYA not reachable' });
    }
    res.set('Cache-Control', 'no-store').json(Object.assign({ ok: true }, r.body));
  });

  app.get('/api/ria/browser/artifacts/:filename', checkApiKey, async (req, res) => {
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ error: 'not signed in' });
    let assertion;
    try { assertion = signForSessionUser(user); } catch (e) { return res.status(503).json({ error: e.message }); }
    const fn = encodeURIComponent(req.params.filename);
    const r = await httpJsonRequest(getRiyaBaseUrl() + '/api/v1/browser/artifacts/' + fn, {
      raw: true,
      headers: { [ASSERTION_HEADER]: assertion },
      timeout: 15000,
    });
    res.set('Cache-Control', 'no-store').set('X-Content-Type-Options', 'nosniff').type(r.contentType || 'application/octet-stream').status(r.status).send(r.buf || Buffer.alloc(0));
  });

  // Generic authenticated proxy for /api/ria/v1/* (chat, sessions, approvals, agents, skills, tools, plugins, memory, goals, monitors, devices, intelligence)
  /* RIYA's own admin surface (its API keys, MCP server configs, paired devices, files, system
     and runtime controls) is for a BOSS admin only; everyone else gets chat, approvals and memory. */
  const ADMIN_ONLY_RIYA = /^\/(credentials|mcp\/configs|devices|files|system|runtime|monitors)(\/|$)/;
  /* Everyone else reaches only what the assistant panel uses. RIYA's lists of its tools, agents,
     skills, plugins, MCPs and its intelligence/debug routes describe how it is built: admin only. */
  const MEMBER_RIYA = /^\/(chat|approvals|voice\/tts|health|memory|goals)(\/|$)/;
  /* A chat answer from RIYA, checked on the way out: a reply that quotes its instructions or our
     code is withheld, keys / paths / local addresses / model names are blanked. Debug detail
     (tool trace, agents, engine) is dropped for everyone but an admin. */
  function scrubRiyaBody(body, user, isChat) {
    if (!isChat || !body || typeof body !== 'object') return body;
    const out = Object.assign({}, body);
    const clean = (t) => (typeof t === 'string' ? RiyaGuard.scrubReply(t).text : t);
    if (typeof out.reply === 'string') out.reply = clean(out.reply);
    if (typeof out.text === 'string') out.text = clean(out.text);
    if (out.assistant_message && typeof out.assistant_message === 'object') {
      out.assistant_message = Object.assign({}, out.assistant_message, { content: clean(out.assistant_message.content) });
      if (user.role !== 'admin') out.assistant_message.metadata = {};
    }
    if (out.message && typeof out.message === 'object' && typeof out.message.content === 'string') {
      out.message = Object.assign({}, out.message, { content: clean(out.message.content) });
    }
    if (user.role !== 'admin') {
      for (const k of ['engine_used', 'active_agents', 'tool_trace', 'skills_matched', 'model', 'provider', 'debug', 'trace', 'system_prompt']) delete out[k];
    }
    return out;
  }
  app.use('/api/ria/v1', checkApiKey, async (req, res) => {
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ error: 'not signed in' });
    /* Voice Mode is locked by the owner for now (the page's tab is greyed): its route answers no one. */
    if (/^\/voice(\/|$)/.test(req.path)) return res.status(403).json({ error: 'Voice Mode is locked for now.' });
    if ((ADMIN_ONLY_RIYA.test(req.path) || !MEMBER_RIYA.test(req.path)) && user.role !== 'admin') {
      return res.status(403).json({ error: 'Only a BOSS admin can use this part of RIYA.' });
    }
    /* Not set up on this server: say so plainly (200, not an error), so the page goes straight to RIA AI. */
    if (getBridgeSecret().length < 16) {
      return res.set('Cache-Control', 'no-store').json({ ok: false, status: 'NOT_CONFIGURED', error: 'RIYA_BOSS_BRIDGE_SECRET is not configured.' });
    }
    let assertion;
    try { assertion = signForSessionUser(user); } catch (e) { return res.status(503).json({ error: e.message }); }
    /* Security first: a chat question about RIYA's / BOSS's own code, prompt, keys, models, servers
       or files is answered with a refusal here and never reaches RIYA or a model. */
    const isChatAsk = req.method === 'POST' && req.path === '/chat/messages';
    const askText = isChatAsk && req.body ? String(req.body.message || req.body.content || '') : '';
    if (askText && RiyaGuard.asksForInternals(askText)) {
      return res.set('Cache-Control', 'no-store').json({
        ok: true, status: 'LIVE', via: 'boss_guard', guarded: true,
        reply: RiyaGuard.REFUSAL,
        assistant_message: { role: 'assistant', content: RiyaGuard.REFUSAL, metadata: {} },
      });
    }
    const targetUrl = getRiyaBaseUrl() + '/api/v1' + req.url;
    const isChatPost = req.method === 'POST' && req.path === '/chat/messages';
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? (req.body || {}) : undefined;
    const r = await httpJsonRequest(targetUrl, {
      method: req.method,
      headers: { [ASSERTION_HEADER]: assertion },
      body,
      timeout: isChatPost ? 120000 : (req.path === '/guardian/repair' ? 310000 : 20000), /* a Guardian repair installs a package */
    });
    // Graceful fallback to BOSS ria-builtin.js ONLY when RIYA gateway itself is unreachable
    if (isChatPost && (r.status === 503 || r.status === 504)) {
      let fallbackText = 'RIYA assistant service is currently unavailable.';
      try {
        if (RiaBuiltin && typeof RiaBuiltin.answer === 'function' && body && body.message) {
          fallbackText = RiaBuiltin.answer({
            system: 'BOSS local fallback',
            messages: [{ role: 'user', content: String(body.message) }],
          });
        }
      } catch (e) {}
      return res.set('Cache-Control', 'no-store').status(200).json({
        ok: true,
        status: 'DEGRADED',
        via: 'boss_builtin_fallback',
        reply: RiyaGuard.scrubReply(fallbackText).text,
        error: (r.body && r.body.error) || 'RIYA unreachable',
      });
    }
    res.set('Cache-Control', 'no-store').status(r.status).json(scrubRiyaBody(r.body, user, isChatPost));
  });

  return {
    filterAssetRowsForClients,
    buildScopedStoresForUser,
    signAssertion,
    verifyAssertion,
  };
}

module.exports = { mount, filterAssetRowsForClients, signAssertion, verifyAssertion };
