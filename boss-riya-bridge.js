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

const ASSERTION_HEADER = 'x-riya-boss-assertion';
const MAX_SKEW_S = 60;
const seenNonces = new Map();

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
  if (seenNonces.size > 4096) {
    for (const [k, exp] of seenNonces.entries()) if (exp <= nowS) seenNonces.delete(k);
  }
  if ((seenNonces.get(nonce) || 0) > nowS) return { ok: false, error: 'Replay rejected.' };
  seenNonces.set(nonce, nowS + 300);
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
    bookAum, getServerPort,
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
    }).filter(x => x.kwScore > 0).sort((a, b) => b.rankScore - a.rankScore || b.kwScore - a.kwScore).slice(0, limit).map(x => ({
      id: x.s.id, doc_no: x.s.docNo || '', title: x.s.title || '', category: x.s.category || '',
      date: x.s.date || '', steps: Array.isArray(x.s.steps) ? x.s.steps.slice(0, 10) : [],
      pdf_available: x.pdfAvailable,
      pdf_url: x.pdfAvailable ? '/api/sops/pdf/' + encodeURIComponent(x.s.pdfFile) : '',
      pdf_note: x.pdfAvailable ? '' : (x.s.pdfFile ? 'PDF registered but not uploaded on disk yet' : 'Steps/metadata only — no PDF uploaded'),
    }));
    res.set('Cache-Control', 'no-store').json({ total_registry_sops: sops.length, matches: scored });
  });

  app.get('/api/internal/ria/reports', async (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const limit = Math.max(1, Math.min(Number(req.query.limit || 20), 100));
    const clients = scopedLiveClients(user);
    const reviews = getArr('reviewReports').filter(r => r && !r.deletedAt && clients.some(c => String(c.id) === String(r.clientId))).slice(-limit);
    const out = {
      accessible_clients: clients.length,
      review_reports_count: reviews.length,
      review_reports: reviews.map(r => ({
        id: r.id, client_id: r.clientId || '', title: r.title || r.name || 'Client Review', created_at: r.createdAt || '',
        report_url: r.id ? '/?view=rms&id=' + encodeURIComponent(String(r.id)) : '',
        client_url: r.clientId ? '/?view=cms&id=' + encodeURIComponent(String(r.clientId)) : '',
      })),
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

  app.post('/api/internal/ria/actions/update-family-mapping', (req, res) => {
    const user = resolveInternalUser(req, res); if (!user) return;
    const approvalId = String(req.headers['x-riya-approval-id'] || (req.body && req.body.approval_id) || '').trim();
    if (!approvalId) {
      return res.status(403).json({ error: 'Explicit approval receipt (X-RIYA-Approval-Id) is required.' });
    }
    const b = req.body || {};
    const headId = String(b.family_head_id || '').trim();
    const rawMembers = Array.isArray(b.members) ? b.members : (Array.isArray(b.member_ids) ? b.member_ids.map(id => ({ client_id: id })) : []);
    if (!headId || !rawMembers.length) {
      return res.status(400).json({ error: 'family_head_id and at least one member (member_ids or members) are required.' });
    }
    const scoped = scopedLiveClients(user);
    const scopedIds = new Set(scoped.map(c => String(c.id)));
    if (!scopedIds.has(headId)) {
      return res.status(403).json({ error: 'Forbidden: family_head_id is missing or outside your scope.' });
    }
    const memberSpecs = [];
    const seen = new Set([headId]);
    for (const item of rawMembers) {
      const cid = String((item && (item.client_id || item.id)) || item || '').trim();
      const rel = String((item && item.relationship) || '').trim();
      if (!cid || seen.has(cid)) continue;
      if (!scopedIds.has(cid)) {
        return res.status(403).json({ error: 'Forbidden: member client_id ' + cid + ' is missing or outside your scope.' });
      }
      seen.add(cid);
      memberSpecs.push({ client_id: cid, relationship: rel });
    }
    if (!memberSpecs.length) {
      return res.status(400).json({ error: 'No valid distinct family member client IDs provided.' });
    }
    const clients = getArr('clients');
    const nowIso = new Date().toISOString();
    const changes = [];
    const headObj = clients.find(c => String(c.id) === headId);
    if (!headObj) return res.status(404).json({ error: 'Family head client not found.' });
    const headBefore = Object.assign({}, headObj);
    headObj.familyMappingType = 'Family Head';
    headObj.familyOrIndividual = 'Family';
    headObj.familyHeadLookup = '';
    headObj.updatedAt = nowIso;
    headObj.lastMappingApprovalId = approvalId;
    changes.push({ op: 'update', id: headObj.id, before: headBefore, after: headObj });

    const mapped = [];
    for (const spec of memberSpecs) {
      const mObj = clients.find(c => String(c.id) === spec.client_id);
      if (!mObj) continue;
      const mBefore = Object.assign({}, mObj);
      mObj.familyMappingType = 'Family Member';
      mObj.familyOrIndividual = 'Family';
      mObj.familyHeadLookup = headObj.id;
      if (spec.relationship) mObj.familyRelationship = spec.relationship;
      mObj.updatedAt = nowIso;
      mObj.lastMappingApprovalId = approvalId;
      changes.push({ op: 'update', id: mObj.id, before: mBefore, after: mObj });
      mapped.push({ client_id: mObj.id, name: mObj.cmsName || mObj.name || '', relationship: mObj.familyRelationship || '' });
    }
    if (writeStoreArr) writeStoreArr('clients', clients);
    else store.clients = JSON.stringify(clients);
    if (writeHistory) { try { writeHistory('clients', changes, user); } catch (e) {} }
    if (publishChange) { try { publishChange('clients', 'riya_family_mapping_updated'); } catch (e) {} }
    res.set('Cache-Control', 'no-store').status(200).json({
      ok: true,
      family_head_id: headObj.id,
      family_head_name: headObj.cmsName || headObj.name || '',
      mapped_members: mapped,
      approval_id: approvalId,
      updated_at: nowIso,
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
  app.use('/api/ria/v1', checkApiKey, async (req, res) => {
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ error: 'not signed in' });
    if (ADMIN_ONLY_RIYA.test(req.path) && user.role !== 'admin') {
      return res.status(403).json({ error: 'Only a BOSS admin can use this part of RIYA.' });
    }
    /* Not set up on this server: say so plainly (200, not an error), so the page goes straight to RIA AI. */
    if (getBridgeSecret().length < 16) {
      return res.set('Cache-Control', 'no-store').json({ ok: false, status: 'NOT_CONFIGURED', error: 'RIYA_BOSS_BRIDGE_SECRET is not configured.' });
    }
    let assertion;
    try { assertion = signForSessionUser(user); } catch (e) { return res.status(503).json({ error: e.message }); }
    const targetUrl = getRiyaBaseUrl() + '/api/v1' + req.url;
    const isChatPost = req.method === 'POST' && req.path === '/chat/messages';
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? (req.body || {}) : undefined;
    const r = await httpJsonRequest(targetUrl, {
      method: req.method,
      headers: { [ASSERTION_HEADER]: assertion },
      body,
      timeout: isChatPost ? 120000 : 20000,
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
        reply: fallbackText,
        error: (r.body && r.body.error) || 'RIYA unreachable',
      });
    }
    res.set('Cache-Control', 'no-store').status(r.status).json(r.body);
  });

  return {
    filterAssetRowsForClients,
    buildScopedStoresForUser,
    signAssertion,
    verifyAssertion,
  };
}

module.exports = { mount, filterAssetRowsForClients, signAssertion, verifyAssertion };
