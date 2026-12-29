/**
 * boss-riya-chat.js — Option C+ Frontend Adapter for BOSS AI Chat -> RIYA Master Gateway.
 *
 * Keeps BOSS Employee Chat (chat.js), Calls (boss-calls.js), CRM, LMS, and instant
 * navigation untouched. Routes AI Chat messages through BOSS's authenticated server proxy
 * `/api/ria/v1/chat/messages` with:
 *  - Persistent session_id continuity across reloads
 *  - Real agent & tool trace reporting (never fake completion)
 *  - Interactive Approval Card callbacks (`/api/ria/v1/approvals/:id/decide`)
 *  - Inline screenshot rendering (`/api/ria/browser/artifacts/:file`)
 *  - Honest graceful fallback to existing BOSS aiSend / ria-builtin.js if RIYA is offline
 */
(function (root) {
  'use strict';

  var STATUS_CACHE = { ok: false, checkedAt: 0, status: 'UNKNOWN' };
  var SESSION_STORAGE_KEY = 'boss_riya_active_session_id';
  var MODE_STORAGE_KEY = 'boss_riya_workspace_mode';

  function getMode() {
    try {
      var m = root.localStorage.getItem(MODE_STORAGE_KEY);
      return m === 'task' ? 'task' : 'chat';
    } catch (e) { return 'chat'; }
  }
  function setMode(m) {
    var clean = m === 'task' ? 'task' : 'chat';
    try { root.localStorage.setItem(MODE_STORAGE_KEY, clean); } catch (e) {}
    return clean;
  }

  function headers() {
    var h = { 'Content-Type': 'application/json' };
    try {
      if (typeof root.apiHeaders === 'function') Object.assign(h, root.apiHeaders());
    } catch (e) {}
    return h;
  }

  function getSessionId() {
    try { return root.localStorage.getItem(SESSION_STORAGE_KEY) || null; } catch (e) { return null; }
  }
  function setSessionId(id) {
    try {
      if (id) root.localStorage.setItem(SESSION_STORAGE_KEY, String(id));
      else root.localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch (e) {}
  }

  function checkHealth(force) {
    var now = Date.now();
    // Only cache healthy results; NEVER lock out the chat UI for 15s on a transient failure.
    if (!force && STATUS_CACHE.ok && (now - STATUS_CACHE.checkedAt) < 15000) return Promise.resolve(STATUS_CACHE);
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 20000) : null;
    return fetch('/api/ria/v1/health', { headers: headers(), credentials: 'same-origin', cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (timer) clearTimeout(timer);
        if (!r.ok) return { ok: false, status: r.status === 401 ? 'UNAUTHENTICATED' : 'HTTP_' + r.status };
        return r.json().catch(function () { return { ok: false, status: 'UNAVAILABLE' }; });
      })
      .then(function (d) {
        STATUS_CACHE = { ok: !!d.ok, checkedAt: Date.now(), status: d.status || (d.ok ? 'LIVE' : 'UNAVAILABLE'), raw: d };
        return STATUS_CACHE;
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        STATUS_CACHE = { ok: false, checkedAt: Date.now(), status: 'UNAVAILABLE' };
        return STATUS_CACHE;
      });
  }

  function sendMessage(message, opts) {
    opts = opts || {};
    var activeMode = opts.mode || (getMode() === 'task' ? 'task' : 'auto');
    var body = {
      message: String(message || ''),
      session_id: opts.session_id || getSessionId() || undefined,
      mode: activeMode,
      desktop: 'BOSS-WEB',
      workspace: 'boss-crm',
    };
    return fetch('/api/ria/v1/chat/messages', {
      method: 'POST',
      headers: headers(),
      credentials: 'same-origin',
      signal: opts.signal || undefined,
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, status: 'ERROR', error: 'Invalid JSON from RIYA proxy' }; })
        .then(function (d) {
          var sid = d && (d.session_id || (d.session && d.session.session_id) || (d.assistant_message && d.assistant_message.session_id));
          if (sid) setSessionId(sid);
          return { httpStatus: r.status, data: d };
        });
    });
  }

  function decideApproval(requestId, decision, reason) {
    return fetch('/api/ria/v1/approvals/' + encodeURIComponent(requestId) + '/decide', {
      method: 'POST',
      headers: headers(),
      credentials: 'same-origin',
      body: JSON.stringify({ decision: decision, reason: reason || '' }),
    }).then(function (r) { return r.json(); });
  }

  function listSessions() {
    return fetch('/api/ria/v1/chat/sessions', { headers: headers(), credentials: 'same-origin' })
      .then(function (r) { return r.json(); });
  }

  function formatRiyaReply(d) {
    if (!d) return 'RIYA did not return a response.';
    var text = String(d.reply || (d.assistant_message && d.assistant_message.content) || (d.message && d.message.content) || d.text || '');
    /* checked again in the page: the server already did, this is the second lock */
    if (root && root.RiyaGuard) text = root.RiyaGuard.scrubReply(text).text;
    var metaObj = (d.assistant_message && d.assistant_message.metadata) || {};
    var meta = [];
    // Hide Engine / Agents / Tools / Verify technical debug footer from normal chat bubbles.
    // All metadata stays intact in the API JSON & DB; enable only via window.RIYA_SHOW_DEBUG_FOOTER = true.
    if (root && root.RIYA_SHOW_DEBUG_FOOTER === true) {
      if (d.status && d.status !== 'LIVE') meta.push('Status: ' + d.status);
      if (d.engine_used) meta.push('Engine: ' + d.engine_used);
      var agents = d.active_agents || metaObj.active_agents || [];
      if (Array.isArray(agents) && agents.length) {
        meta.push('Agents: ' + agents.map(function (a) { return String(a).replace(/Agent$/, ''); }).join(', '));
      }
      var trace = d.tool_trace || metaObj.tool_trace || [];
      if (Array.isArray(trace) && trace.length) {
        var names = trace.map(function (t) { return (t.tool || t.name || '?') + ' (' + (t.status || 'ok') + ')'; });
        meta.push('Tools executed: ' + names.join(', '));
      }
      var ver = d.verification || metaObj.verification || null;
      if (ver && ver.status) {
        var pct = typeof ver.confidence === 'number' ? ' ' + Math.round(ver.confidence * 100) + '%' : '';
        meta.push('Verify: ' + ver.status + pct + (ver.freshness_utc ? ' @ ' + ver.freshness_utc : ''));
      }
    }
    var citations = d.citations || metaObj.citations || [];
    if (Array.isArray(citations) && citations.length) {
      text += '\n\nSources:\n' + citations.slice(0, 5).map(function (c) {
        return '- [' + (c.title || c.url) + '](' + c.url + ')';
      }).join('\n');
    }
    if (d.approval_required && d.approval_request && d.approval_request.request_id) {
      meta.push('Approval Required (ID: ' + d.approval_request.request_id + '): ' + (d.approval_request.title || 'Confirm action'));
    }
    // Rewrite any direct RIYA browser artifact paths to BOSS authenticated proxy URL
    text = text.replace(/\/api\/v1\/browser\/artifacts\//g, '/api/ria/browser/artifacts/');
    if (meta.length) text += '\n\n_' + meta.join(' · ') + '_';
    return text;
  }

  /**
   * Optional hook invoked from aiSend() in public/index.html.
   * Returns a string response if handled by RIYA Master Gateway, or null to let BOSS legacy path handle it.
   */
  async function tryHandleChat(q, opts) {
    // Call RIYA directly instead of gating on a fragile pre-flight health check that
    // could falsely drop live market/advisory questions into BOSS's legacy SOP fallback.
    // The one exception: a server that has no RIYA set up says so, and is not asked again for 5 minutes.
    if (STATUS_CACHE.status === 'NOT_CONFIGURED' && Date.now() - STATUS_CACHE.checkedAt < 300000) return null;
    try {
      var resp = await sendMessage(q, opts);
      if (resp.data && resp.data.status === 'NOT_CONFIGURED') {
        STATUS_CACHE = { ok: false, checkedAt: Date.now(), status: 'NOT_CONFIGURED' };
        return null;
      }
      if (resp.httpStatus >= 500 || !resp.data) return null;
      if (resp.data.via === 'boss_builtin_fallback') return formatRiyaReply(resp.data);
      if (resp.httpStatus === 401 || resp.httpStatus === 403 || resp.httpStatus === 503) return null;
      STATUS_CACHE = { ok: true, checkedAt: Date.now(), status: 'LIVE' };
      return formatRiyaReply(resp.data);
    } catch (e) {
      return null;
    }
  }

  root.bossRiyaChat = {
    checkHealth: checkHealth,
    sendMessage: sendMessage,
    decideApproval: decideApproval,
    listSessions: listSessions,
    getSessionId: getSessionId,
    getMode: getMode,
    setMode: setMode,
    resetSession: function () { setSessionId(null); },
    tryHandleChat: tryHandleChat,
    formatRiyaReply: formatRiyaReply,
  };
})(typeof window !== 'undefined' ? window : globalThis);
