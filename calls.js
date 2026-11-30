'use strict';
/* =====================================================================
   VOICE & VIDEO CALLS AND MEETINGS — built on the internal chat (chat.js)

   Who may call whom is chat's answer: the same session, the same team
   member, the same directory and conversations. A call belongs to a
   conversation (a one-to-one or a group) or to a meeting, and only the
   people that conversation or meeting lets in can join it.

   Media is WebRTC, always encrypted between browsers (DTLS-SRTP). How it
   travels depends on the call:

   · one-to-one: browser to browser (peer-to-peer). STUN finds the route;
     a TURN server, when the firm configures one, relays it when no direct
     route exists (strict office firewalls, some mobile networks). TURN
     credentials are minted per person and expire.

   · groups and meetings: through an SFU when one is configured — LiveKit,
     a separate server the firm runs beside BOSS. Each browser sends its
     audio and video once and the SFU forwards it, which is what lets a
     meeting grow past a handful of people. BOSS only mints the short-lived
     LiveKit access token for a person who is allowed into that room.
     Without an SFU, small group calls still work browser-to-browser (a
     mesh), up to a size the admin sets.

     mediasoup was the other candidate. It compiles a C++ worker when it
     is installed, which this deployment rules out (no native dependencies
     on the VPS), so LiveKit it is: it runs as its own process and BOSS
     needs nothing installed to talk to it.

   Signalling — the offers, answers and network candidates browsers swap to
   set a call up, and the ring / join / leave / mute notices — goes over
   the person's existing chat stream (SSE) and small POSTs, so it passes the
   current nginx proxy exactly as chat does.
   ===================================================================== */
const crypto = require('crypto');

const DEFAULT_CALLS = {
  enabled: true,
  video: true,
  screenShare: true,
  meetingCreators: 'all',        // all | admins | roles
  meetingCreatorRoles: [],
  meshMax: 6,                    // largest browser-to-browser group call without an SFU
  ringSeconds: 45,
  stunUrls: ['stun:stun.l.google.com:19302'],
  turnUrls: [],                  // e.g. turn:turn.example.com:3478?transport=udp
  turnMode: 'secret',            // secret (coturn use-auth-secret) | static
  turnUser: '',
  sfu: 'none',                   // none | livekit
  sfuUrl: '',                    // wss://livekit.example.com
  sfuApiKey: '',
  sfuFrom: 3,                    // calls that can have this many people or more go through the SFU
};
const SECRET_KEYS = ['turnSecret', 'turnPass', 'sfuApiSecret'];

function mountCalls(app, chat, deps) {
  const { checkApiKey, pushTo, log } = deps;
  const { db, S, send, online, context, directoryOf, people, systemMessage, rid, now, meExtras, offlineHooks, nameOf } = chat;
  db.exec(`
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, conv_id TEXT, meeting_id TEXT, media TEXT NOT NULL, mode TEXT NOT NULL,
      started_by TEXT NOT NULL, created_at TEXT NOT NULL, answered_at TEXT, ended_at TEXT,
      status TEXT NOT NULL, locked INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS calls_by_conv ON calls(conv_id, status);
    CREATE TABLE IF NOT EXISTS call_members (
      call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE, member_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'participant', invited INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL,
      tab TEXT, joined_at TEXT, left_at TEXT, first_joined_at TEXT, seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (call_id, member_id));
    CREATE INDEX IF NOT EXISTS call_members_by_member ON call_members(member_id, state);
    CREATE TABLE IF NOT EXISTS meetings (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, agenda TEXT, host_id TEXT NOT NULL, scheduled_at TEXT NOT NULL,
      duration_mins INTEGER NOT NULL DEFAULT 30, conv_id TEXT, token TEXT NOT NULL UNIQUE, access TEXT NOT NULL DEFAULT 'invited',
      media TEXT NOT NULL DEFAULT 'video', status TEXT NOT NULL DEFAULT 'scheduled', call_id TEXT, created_at TEXT NOT NULL,
      reminded_at TEXT, start_note_at TEXT, ended_at TEXT);
    CREATE TABLE IF NOT EXISTS meeting_invites (meeting_id TEXT NOT NULL, member_id TEXT NOT NULL, added_at TEXT NOT NULL,
      PRIMARY KEY (meeting_id, member_id));
  `);
  const q = (sql) => db.prepare(sql);
  const C = {
    call: q('SELECT * FROM calls WHERE id = ?'),
    liveInConv: q(`SELECT * FROM calls WHERE conv_id = ? AND status IN ('ringing', 'ongoing') ORDER BY created_at DESC LIMIT 1`),
    insCall: q('INSERT INTO calls (id, conv_id, meeting_id, media, mode, started_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    setStatus: q('UPDATE calls SET status = ? WHERE id = ?'),
    answered: q(`UPDATE calls SET status = 'ongoing', answered_at = COALESCE(answered_at, ?) WHERE id = ?`),
    endCall: q('UPDATE calls SET status = ?, ended_at = ? WHERE id = ?'),
    lock: q('UPDATE calls SET locked = ? WHERE id = ?'),
    member: q('SELECT * FROM call_members WHERE call_id = ? AND member_id = ?'),
    members: q('SELECT * FROM call_members WHERE call_id = ? ORDER BY COALESCE(first_joined_at, joined_at, \'9\')'),
    joinedMembers: q(`SELECT * FROM call_members WHERE call_id = ? AND state = 'joined'`),
    insMember: q(`INSERT INTO call_members (call_id, member_id, role, invited, state) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(call_id, member_id) DO UPDATE SET state = excluded.state, invited = MAX(invited, excluded.invited)`),
    join: q(`UPDATE call_members SET state = 'joined', tab = ?, joined_at = ?, left_at = NULL, first_joined_at = COALESCE(first_joined_at, ?) WHERE call_id = ? AND member_id = ?`),
    leave: q(`UPDATE call_members SET state = ?, left_at = ?, tab = NULL,
      seconds = seconds + CASE WHEN joined_at IS NULL THEN 0 ELSE MAX(0, CAST((julianday(?) - julianday(joined_at)) * 86400 AS INTEGER)) END,
      joined_at = NULL WHERE call_id = ? AND member_id = ?`),
    setState: q('UPDATE call_members SET state = ? WHERE call_id = ? AND member_id = ?'),
    setRole: q('UPDATE call_members SET role = ? WHERE call_id = ? AND member_id = ?'),
    ringing: q(`SELECT * FROM call_members WHERE call_id = ? AND state = 'ringing'`),
    myLive: q(`SELECT c.* FROM call_members m JOIN calls c ON c.id = m.call_id WHERE m.member_id = ? AND c.status IN ('ringing', 'ongoing')
      AND m.state IN ('ringing', 'joined', 'waiting')`),
    myJoined: q(`SELECT c.* FROM call_members m JOIN calls c ON c.id = m.call_id WHERE m.member_id = ? AND m.state = 'joined' AND c.status IN ('ringing', 'ongoing')`),
    history: q(`SELECT c.*, m.state AS my_state, m.seconds AS my_seconds FROM call_members m JOIN calls c ON c.id = m.call_id
      WHERE m.member_id = ? ORDER BY c.created_at DESC LIMIT ?`),
    meeting: q('SELECT * FROM meetings WHERE id = ?'),
    meetingByToken: q('SELECT * FROM meetings WHERE token = ?'),
    insMeeting: q(`INSERT INTO meetings (id, title, agenda, host_id, scheduled_at, duration_mins, conv_id, token, access, media, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    invites: q('SELECT member_id FROM meeting_invites WHERE meeting_id = ?'),
    invited: q('SELECT 1 FROM meeting_invites WHERE meeting_id = ? AND member_id = ?'),
    invite: q('INSERT OR IGNORE INTO meeting_invites (meeting_id, member_id, added_at) VALUES (?, ?, ?)'),
    uninvite: q('DELETE FROM meeting_invites WHERE meeting_id = ? AND member_id = ?'),
    myMeetings: q(`SELECT DISTINCT g.* FROM meetings g LEFT JOIN meeting_invites i ON i.meeting_id = g.id
      LEFT JOIN calls c ON c.id = g.call_id LEFT JOIN call_members cm ON cm.call_id = c.id AND cm.member_id = ?
      WHERE g.host_id = ? OR i.member_id = ? OR cm.member_id IS NOT NULL ORDER BY g.scheduled_at DESC LIMIT 300`),
  };

  /* ------------------------------------------------------- policy */
  const getKey = (k) => { try { return JSON.parse((S.getSetting.get(k) || {}).v || '{}'); } catch (e) { return {}; } };
  const callSettings = () => Object.assign({}, DEFAULT_CALLS, getKey('calls'));
  const secrets = () => getKey('calls-secrets');
  function cleanCalls(i, base) {
    const s = Object.assign({}, base);
    const n = (v, lo, hi, d) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
    ['enabled', 'video', 'screenShare'].forEach((k) => { if (k in i) s[k] = !!i[k]; });
    if (['all', 'admins', 'roles'].includes(i.meetingCreators)) s.meetingCreators = i.meetingCreators;
    if (Array.isArray(i.meetingCreatorRoles)) s.meetingCreatorRoles = i.meetingCreatorRoles.map(String).filter(Boolean).slice(0, 100);
    if ('meshMax' in i) s.meshMax = n(i.meshMax, 2, 8, s.meshMax);
    if ('ringSeconds' in i) s.ringSeconds = n(i.ringSeconds, 15, 120, s.ringSeconds);
    if ('sfuFrom' in i) s.sfuFrom = n(i.sfuFrom, 2, 50, s.sfuFrom);
    const urls = (v, re) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter((x) => re.test(x)).slice(0, 10);
    if ('stunUrls' in i) s.stunUrls = urls(i.stunUrls, /^stuns?:[^\s]+$/i);
    if ('turnUrls' in i) s.turnUrls = urls(i.turnUrls, /^turns?:[^\s]+$/i);
    if (['secret', 'static'].includes(i.turnMode)) s.turnMode = i.turnMode;
    if ('turnUser' in i) s.turnUser = String(i.turnUser || '').slice(0, 200);
    if (['none', 'livekit'].includes(i.sfu)) s.sfu = i.sfu;
    if ('sfuUrl' in i) { const u = String(i.sfuUrl || '').trim(); s.sfuUrl = /^(wss?|https?):\/\/[^\s]+$/i.test(u) ? u.replace(/\/+$/, '') : ''; }
    if ('sfuApiKey' in i) s.sfuApiKey = String(i.sfuApiKey || '').trim().slice(0, 200);
    return s;
  }
  const sfuReady = (cs) => cs.sfu === 'livekit' && !!cs.sfuUrl && !!cs.sfuApiKey && !!secrets().sfuApiSecret;
  function canCall(ctx) { return ctx.admin || callSettings().enabled; }
  function canCreateMeetings(ctx) {
    const cs = callSettings();
    if (ctx.admin) return true;
    if (!cs.enabled) return false;
    if (cs.meetingCreators === 'all') return true;
    if (cs.meetingCreators === 'roles') return cs.meetingCreatorRoles.includes(String(ctx.me.role || ''));
    return false;
  }
  meExtras.push((ctx) => {
    const cs = callSettings();
    return { calls: { available: canCall(ctx), video: cs.video, screenShare: cs.screenShare, canCreateMeetings: canCreateMeetings(ctx), sfu: sfuReady(cs) } };
  });
  function callCtx(req, res) {
    const ctx = context(req, res); if (!ctx) return null;
    if (!canCall(ctx)) { res.status(403).json({ ok: false, code: 'calls_off', message: 'Calling is switched off for the firm.' }); return null; }
    return ctx;
  }

  /* ICE servers for this person: the STUN list, and TURN with a
     credential that expires (coturn's shared-secret scheme), or the
     static one the admin set. */
  function iceFor(memberId) {
    const cs = callSettings(), sec = secrets();
    const out = [];
    if (cs.stunUrls.length) out.push({ urls: cs.stunUrls });
    if (cs.turnUrls.length) {
      if (cs.turnMode === 'secret' && sec.turnSecret) {
        const username = Math.floor(Date.now() / 1000 + 8 * 3600) + ':' + memberId;
        const credential = crypto.createHmac('sha1', sec.turnSecret).update(username).digest('base64');
        out.push({ urls: cs.turnUrls, username, credential });
      } else if (cs.turnMode === 'static' && cs.turnUser && sec.turnPass) {
        out.push({ urls: cs.turnUrls, username: cs.turnUser, credential: sec.turnPass });
      }
    }
    return out;
  }
  /* A LiveKit access token: a JWT (HS256) signed with the API secret,
     naming one person and one room, valid for a few hours. */
  const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  function jwt(claims, secret) {
    const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), body = b64url(JSON.stringify(claims));
    return head + '.' + body + '.' + b64url(crypto.createHmac('sha256', secret).update(head + '.' + body).digest());
  }
  function sfuToken(call, ctx, host) {
    const cs = callSettings(), t = Math.floor(Date.now() / 1000);
    return jwt({ iss: cs.sfuApiKey, sub: ctx.me.id, name: ctx.me.name || ctx.me.id, nbf: t - 10, exp: t + 6 * 3600,
      metadata: JSON.stringify({ host: !!host }),
      video: { room: call.id, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: true,
        canPublishSources: callSources(cs) } }, secrets().sfuApiSecret);
  }
  function callSources(cs) {
    const s = ['microphone'];
    if (cs.video) s.push('camera');
    if (cs.screenShare) s.push('screen_share', 'screen_share_audio');
    return s;
  }
  /* The SFU's own API, for what must hold even if a browser misbehaves:
     taking somebody out of the room. */
  async function sfuAdmin(method, body) {
    const cs = callSettings();
    if (!sfuReady(cs)) return null;
    const t = Math.floor(Date.now() / 1000);
    const token = jwt({ iss: cs.sfuApiKey, nbf: t - 10, exp: t + 120, video: { roomAdmin: true, room: body.room, roomCreate: true, roomList: true } }, secrets().sfuApiSecret);
    const base = cs.sfuUrl.replace(/^ws/i, 'http');
    try {
      const r = await fetch(base + '/twirp/livekit.RoomService/' + method, { method: 'POST', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
    } catch (e) { return { ok: false, status: 0, message: e.message }; }
  }

  /* --------------------------------------------------- shapes */
  function hostsOf(call) {
    const hosts = new Set([call.started_by]);
    if (call.meeting_id) { const m = C.meeting.get(call.meeting_id); if (m) hosts.add(m.host_id); }
    if (call.conv_id) S.members.all(call.conv_id).forEach((m) => { if (m.role === 'owner' || m.role === 'admin') hosts.add(m.member_id); });
    C.members.all(call.id).forEach((m) => { if (m.role === 'host') hosts.add(m.member_id); });
    return hosts;
  }
  const live = new Map();   // call id → member id → {muted, video, screen, speaking}
  function liveOf(callId) { if (!live.has(callId)) live.set(callId, new Map()); return live.get(callId); }
  function callTitle(call, P) {
    if (call.meeting_id) { const m = C.meeting.get(call.meeting_id); return m ? m.title : 'Meeting'; }
    const c = call.conv_id && S.conv.get(call.conv_id);
    if (c && c.kind !== 'direct') return c.name || 'Group call';
    return '';
  }
  function callJson(call, P) {
    if (!call) return null;
    const hosts = hostsOf(call), st = liveOf(call.id);
    return { id: call.id, convId: call.conv_id, meetingId: call.meeting_id, media: call.media, mode: call.mode, status: call.status,
      startedBy: call.started_by, createdAt: call.created_at, answeredAt: call.answered_at, endedAt: call.ended_at, locked: !!call.locked,
      title: callTitle(call, P), kind: call.meeting_id ? 'meeting' : (S.conv.get(call.conv_id) || {}).kind || 'direct', hosts: [...hosts],
      participants: C.members.all(call.id).map((m) => Object.assign({ id: m.member_id, name: nameOf(P, m.member_id), state: m.state, role: hosts.has(m.member_id) ? 'host' : 'participant',
        invited: !!m.invited, tab: m.state === 'joined' ? m.tab : undefined, joinedAt: m.joined_at, firstJoinedAt: m.first_joined_at, seconds: m.seconds },
        st.get(m.member_id) || {})) };
  }
  const joinedIds = (callId) => C.joinedMembers.all(callId).map((m) => m.member_id);
  const everyoneIn = (callId) => C.members.all(callId).map((m) => m.member_id);
  function broadcast(call, extra) {
    const P = people();
    const j = callJson(C.call.get(call.id), P);
    send(everyoneIn(call.id).filter((id) => { const m = C.member.get(call.id, id); return m && ['joined', 'ringing', 'waiting'].includes(m.state); }),
      'call-update', Object.assign({ call: j }, extra || {}));
  }
  function fmtDur(s) {
    s = Math.max(0, Math.round(s));
    if (s < 60) return s + ' s';
    const m = Math.floor(s / 60), h = Math.floor(m / 60);
    return h ? h + ' h ' + (m % 60) + ' min' : m + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '');
  }

  /* ------------------------------------------------- lifecycle */
  const ringTimers = new Map();
  function armRing(call) {
    clearTimeout(ringTimers.get(call.id));
    ringTimers.set(call.id, setTimeout(() => ringTimeout(call.id), callSettings().ringSeconds * 1000));
  }
  function ringTimeout(callId) {
    ringTimers.delete(callId);
    const call = C.call.get(callId); if (!call || !['ringing', 'ongoing'].includes(call.status)) return;
    const missed = C.ringing.all(callId);
    missed.forEach((m) => C.setState.run('missed', callId, m.member_id));
    if (missed.length) {
      send(missed.map((m) => m.member_id), 'call-ended', { id: callId, reason: 'missed' });
      const P = people();
      missed.forEach((m) => notifyMissed(call, m.member_id, P));
    }
    // Nobody but the caller ever came: the call was missed.
    if (call.status === 'ringing') finish(call, 'missed');
    else broadcast(call);
  }
  function notifyMissed(call, memberId, P) {
    if (!pushTo || online(memberId)) return;
    Promise.resolve(pushTo(memberId, { title: 'Missed ' + (call.media === 'video' ? 'video' : 'voice') + ' call',
      body: nameOf(P, call.started_by) + (callTitle(call, P) ? ' — ' + callTitle(call, P) : ''), url: '/?view=chat&tab=calls', tag: 'call-' + call.id })).catch(() => {});
  }
  function finish(call, status) {
    call = C.call.get(call.id);
    if (!call || ['ended', 'missed', 'rejected'].includes(call.status)) return;
    const at = now();
    C.joinedMembers.all(call.id).forEach((m) => C.leave.run('left', at, at, call.id, m.member_id));
    C.ringing.all(call.id).forEach((m) => C.setState.run('missed', call.id, m.member_id));
    C.endCall.run(status, at, call.id);
    clearTimeout(ringTimers.get(call.id)); ringTimers.delete(call.id);
    live.delete(call.id);
    const after = C.call.get(call.id);
    const kind = call.media === 'video' ? 'video' : 'voice';
    const dur = after.answered_at ? (Date.parse(at) - Date.parse(after.answered_at)) / 1000 : 0;
    const people_ = C.members.all(call.id).filter((m) => m.first_joined_at).length;
    if (call.conv_id) {
      const text = status === 'missed' ? '📞 Missed ' + kind + ' call'
        : status === 'rejected' ? '📞 ' + kind[0].toUpperCase() + kind.slice(1) + ' call declined'
        : (call.meeting_id ? '📅 Meeting ended · ' : '📞 ' + kind[0].toUpperCase() + kind.slice(1) + ' call · ') + fmtDur(dur) + (people_ > 2 ? ' · ' + people_ + ' people' : '');
      try { systemMessage(call.conv_id, call.started_by, text); } catch (e) {}
    }
    if (call.meeting_id) db.prepare(`UPDATE meetings SET status = 'ended', ended_at = ? WHERE id = ? AND status = 'live'`).run(at, call.meeting_id);
    send(everyoneIn(call.id), 'call-ended', { id: call.id, reason: status, call: callJson(after, people()) });
    if (call.mode === 'sfu') sfuAdmin('DeleteRoom', { room: call.id });
  }
  function leaveCall(call, memberId, state) {
    const m = C.member.get(call.id, memberId);
    if (!m || m.state !== 'joined') { if (m && m.state === 'ringing') C.setState.run(state === 'removed' ? 'removed' : 'left', call.id, memberId); return; }
    C.leave.run(state || 'left', now(), now(), call.id, memberId);
    liveOf(call.id).delete(memberId);
    const left = joinedIds(call.id);
    const conv = call.conv_id && S.conv.get(call.conv_id);
    // A one-to-one ends when either hangs up; any call ends when the last person leaves.
    if (!left.length || (conv && conv.kind === 'direct' && !call.meeting_id)) return finish(call, 'ended');
    broadcast(call, { left: memberId });
  }
  // The page closed without saying goodbye: out of every call after a short grace.
  offlineHooks.push((memberId) => C.myJoined.all(memberId).forEach((call) => leaveCall(call, memberId, 'left')));

  /* Who may join a call, and how. */
  function admission(call, ctx) {
    const m = C.member.get(call.id, ctx.me.id);
    if (m && m.state === 'removed') return { refuse: 'You were removed from this call. The host can let you back in.' };
    if (call.meeting_id) {
      const mt = C.meeting.get(call.meeting_id);
      if (!mt || mt.status === 'cancelled') return { refuse: 'This meeting was cancelled.' };
      const invited = mt.host_id === ctx.me.id || !!C.invited.get(mt.id, ctx.me.id) || (m && m.invited);
      if (invited) return { ok: true };
      if (call.locked) return { wait: true, why: 'The meeting is locked. The host has been asked to let you in.' };
      if (mt.access === 'firm') return { ok: true };
      return { wait: true, why: 'You are not on the invite list. The host has been asked to let you in.' };
    }
    const c = S.conv.get(call.conv_id);
    if (!c || !S.activeMember.get(c.id, ctx.me.id)) return { refuse: 'This call is not one you are part of.' };
    if (call.locked && !(m && m.invited)) return { wait: true, why: 'The call is locked. The host has been asked to let you in.' };
    return { ok: true };
  }
  function joinPayload(call, ctx) {
    const P = people(), hosts = hostsOf(call);
    const out = { ok: true, call: callJson(call, P), ice: iceFor(ctx.me.id), host: hosts.has(ctx.me.id) };
    if (call.mode === 'sfu') {
      const cs = callSettings();
      out.sfu = { provider: 'livekit', url: cs.sfuUrl, token: sfuToken(call, ctx, hosts.has(ctx.me.id)) };
    }
    return out;
  }
  function chooseMode(kind, size) {
    const cs = callSettings();
    if (kind === 'direct') return 'mesh';
    return sfuReady(cs) && size >= cs.sfuFrom ? 'sfu' : 'mesh';
  }

  /* =================================================================
     ROUTES — calls
     ================================================================= */
  const api = (p) => '/api/chat' + p;
  const noStore = (res) => res.set('Cache-Control', 'no-store');
  function getCall(ctx, res, id, needJoined) {
    const call = C.call.get(String(id || ''));
    const m = call && C.member.get(call.id, ctx.me.id);
    let allowed = !!m;
    if (call && !allowed && call.conv_id) allowed = !!S.activeMember.get(call.conv_id, ctx.me.id);
    if (call && !allowed && call.meeting_id) { const mt = C.meeting.get(call.meeting_id); allowed = !!mt && (mt.host_id === ctx.me.id || !!C.invited.get(mt.id, ctx.me.id) || mt.access === 'firm'); }
    if (!call || !allowed) { res.status(404).json({ ok: false, message: 'Call not found.' }); return null; }
    if (needJoined && (!m || m.state !== 'joined')) { res.status(409).json({ ok: false, message: 'You are not in this call.' }); return null; }
    return { call, m };
  }

  /* Start a call in a conversation, or join the one already running there. */
  app.post(api('/calls'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const b = req.body || {}, cs = callSettings();
    const mm = chat.membership(ctx, res, b.convId); if (!mm) return;
    const media = b.media === 'video' && cs.video ? 'video' : 'audio';
    const running = C.liveInConv.get(mm.c.id);
    if (running) return noStore(res).json({ ok: true, existing: true, call: callJson(running, people()) });
    const members = S.members.all(mm.c.id).map((m) => m.member_id);
    if (members.length < 2) return res.status(400).json({ ok: false, message: 'There is nobody else in this conversation to call.' });
    const mode = chooseMode(mm.c.kind, members.length);
    if (mode === 'mesh' && mm.c.kind !== 'direct' && members.length > cs.meshMax)
      return res.status(400).json({ ok: false, code: 'too_big', message: 'Group calls of more than ' + cs.meshMax + ' people need the meeting server (SFU), which is not set up yet. An administrator can set it up in Chat settings › Calls.' });
    const id = rid('CALL-'), at = now();
    db.exec('BEGIN');
    try {
      C.insCall.run(id, mm.c.id, null, media, mode, ctx.me.id, at, 'ringing');
      members.forEach((x) => C.insMember.run(id, x, x === ctx.me.id ? 'host' : 'participant', 1, x === ctx.me.id ? 'invited' : 'ringing'));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const call = C.call.get(id), P = people();
    const ring = { call: callJson(call, P), from: { id: ctx.me.id, name: ctx.me.name || '' }, convTitle: mm.c.kind === 'direct' ? '' : (mm.c.name || '') };
    send(members.filter((x) => x !== ctx.me.id), 'call-ring', ring);
    if (pushTo) members.filter((x) => x !== ctx.me.id && !online(x)).forEach((x) => Promise.resolve(pushTo(x, {
      title: 'Incoming ' + (media === 'video' ? 'video' : 'voice') + ' call', body: (ctx.me.name || 'A colleague') + (ring.convTitle ? ' — ' + ring.convTitle : ''),
      url: '/?view=chat&chat=' + mm.c.id, tag: 'call-' + id })).catch(() => {}));
    armRing(call);
    noStore(res).json({ ok: true, call: callJson(call, P) });
  });

  app.post(api('/calls/:id/join'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id); if (!g) return;
    const call = g.call;
    if (!['ringing', 'ongoing'].includes(call.status)) return res.status(410).json({ ok: false, message: 'This call has ended.' });
    const a = admission(call, ctx);
    if (a.refuse) return res.status(403).json({ ok: false, message: a.refuse });
    if (a.wait) {
      C.insMember.run(call.id, ctx.me.id, 'participant', 0, 'waiting');
      const hosts = [...hostsOf(call)].filter((h) => (C.member.get(call.id, h) || {}).state === 'joined');
      send(hosts, 'call-lobby', { id: call.id, member: ctx.me.id, name: ctx.me.name || '' });
      broadcast(call);
      return noStore(res).json({ ok: true, waiting: true, message: a.why });
    }
    const cs = callSettings();
    if (call.mode === 'mesh' && !g.m?.state?.match(/joined/) && joinedIds(call.id).length >= cs.meshMax)
      return res.status(400).json({ ok: false, code: 'full', message: 'This call is full (' + cs.meshMax + ' people) without the meeting server (SFU).' });
    const tab = String((req.body || {}).tab || '').slice(0, 64) || rid('t');
    if (g.m && g.m.state === 'joined' && g.m.tab && g.m.tab !== tab) send([ctx.me.id], 'call-replaced', { id: call.id, tab: g.m.tab });
    if (!g.m) C.insMember.run(call.id, ctx.me.id, 'participant', 0, 'invited');
    const at = now();
    C.join.run(tab, at, at, call.id, ctx.me.id);
    const st = (req.body || {}).state || {};
    liveOf(call.id).set(ctx.me.id, { muted: !!st.muted, video: !!st.video, screen: false });
    if (ctx.me.id !== call.started_by || joinedIds(call.id).length > 1) C.answered.run(at, call.id);
    const fresh = C.call.get(call.id);
    broadcast(fresh, { joined: ctx.me.id, tab });
    if (!C.ringing.all(call.id).length && fresh.status === 'ongoing') { clearTimeout(ringTimers.get(call.id)); ringTimers.delete(call.id); }
    noStore(res).json(joinPayload(fresh, ctx));
  });

  app.post(api('/calls/:id/reject'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id); if (!g) return;
    if (!g.m || g.m.state !== 'ringing') return noStore(res).json({ ok: true });
    C.setState.run('rejected', g.call.id, ctx.me.id);
    const conv = g.call.conv_id && S.conv.get(g.call.conv_id);
    send([ctx.me.id], 'call-ended', { id: g.call.id, reason: 'rejected-here' });
    if (conv && conv.kind === 'direct' && g.call.status === 'ringing') finish(g.call, 'rejected');
    else { if (!C.ringing.all(g.call.id).length && g.call.status === 'ringing' && joinedIds(g.call.id).length <= 1) finish(g.call, 'missed'); else broadcast(g.call, { rejected: ctx.me.id }); }
    noStore(res).json({ ok: true });
  });

  /* Leave. Session-only (no API key) so a closing page can send it with keepalive. */
  app.post(api('/calls/:id/leave'), (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id); if (!g) return;
    const tab = String((req.body || {}).tab || '');
    // A tab that was replaced by another of the same person's tabs leaves nothing.
    if (g.m && g.m.state === 'joined' && (!tab || !g.m.tab || g.m.tab === tab)) leaveCall(g.call, ctx.me.id, 'left');
    else if (g.m && g.m.state === 'waiting') { C.setState.run('left', g.call.id, ctx.me.id); broadcast(g.call); }
    noStore(res).json({ ok: true });
  });

  app.post(api('/calls/:id/signal'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id, true); if (!g) return;
    const b = req.body || {};
    const to = C.member.get(g.call.id, String(b.to || ''));
    if (!to || to.state !== 'joined') return res.status(409).json({ ok: false, message: 'That person is not in the call.' });
    const data = b.data === undefined ? null : b.data;
    if (JSON.stringify(data).length > 200000) return res.status(413).json({ ok: false, message: 'Too large.' });
    if (!['offer', 'answer', 'ice', 'restart'].includes(b.kind)) return res.status(400).json({ ok: false, message: 'Unknown signal.' });
    send([to.member_id], 'call-signal', { id: g.call.id, from: ctx.me.id, fromTab: g.m.tab, toTab: to.tab, kind: b.kind, data });
    noStore(res).json({ ok: true });
  });

  /* My microphone / camera / screen, for everybody's tiles. */
  app.post(api('/calls/:id/state'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id, true); if (!g) return;
    const b = req.body || {}, cs = callSettings();
    const st = Object.assign({}, liveOf(g.call.id).get(ctx.me.id));
    if ('muted' in b) st.muted = !!b.muted;
    if ('video' in b) st.video = !!b.video && cs.video;
    if ('screen' in b) {
      if (b.screen && !cs.screenShare && !ctx.admin) return res.status(403).json({ ok: false, message: 'Screen sharing is switched off for the firm.' });
      st.screen = !!b.screen;
    }
    if ('hand' in b) st.hand = !!b.hand;
    liveOf(g.call.id).set(ctx.me.id, st);
    send(joinedIds(g.call.id), 'call-state', { id: g.call.id, member: ctx.me.id, state: st });
    noStore(res).json({ ok: true });
  });

  /* Host controls. */
  function hostCheck(ctx, res, call) {
    if (hostsOf(call).has(ctx.me.id) || ctx.admin && call.meeting_id) return true;
    res.status(403).json({ ok: false, message: 'Only the host can do that.' });
    return false;
  }
  app.post(api('/calls/:id/host'), checkApiKey, async (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id, true); if (!g) return;
    if (!hostCheck(ctx, res, g.call)) return;
    const b = req.body || {}, who = String(b.member || '');
    const P = people();
    if (b.action === 'mute') {
      if (!C.member.get(g.call.id, who) || C.member.get(g.call.id, who).state !== 'joined') return res.status(404).json({ ok: false, message: 'Not in the call.' });
      send([who], 'call-force-mute', { id: g.call.id, by: ctx.me.id, byName: ctx.me.name || '' });
    } else if (b.action === 'mute-all') {
      send(joinedIds(g.call.id).filter((x) => !hostsOf(g.call).has(x)), 'call-force-mute', { id: g.call.id, by: ctx.me.id, byName: ctx.me.name || '' });
    } else if (b.action === 'remove') {
      if (hostsOf(g.call).has(who) && g.call.started_by === who) return res.status(403).json({ ok: false, message: 'The call’s organiser cannot be removed.' });
      const m = C.member.get(g.call.id, who); if (!m) return res.status(404).json({ ok: false, message: 'Not in the call.' });
      send([who], 'call-removed', { id: g.call.id, by: ctx.me.id, byName: ctx.me.name || '' });
      leaveCall(g.call, who, 'removed');
      if (g.call.mode === 'sfu') sfuAdmin('RemoveParticipant', { room: g.call.id, identity: who });
    } else if (b.action === 'admit' || b.action === 'deny') {
      const m = C.member.get(g.call.id, who);
      if (!m || !['waiting', 'removed'].includes(m.state)) return res.status(404).json({ ok: false, message: 'Nobody waiting by that name.' });
      if (b.action === 'admit') { C.insMember.run(g.call.id, who, 'participant', 1, 'invited'); send([who], 'call-admitted', { id: g.call.id }); }
      else { C.setState.run('denied', g.call.id, who); send([who], 'call-ended', { id: g.call.id, reason: 'denied' }); }
      broadcast(g.call);
    } else if (b.action === 'lock' || b.action === 'unlock') {
      C.lock.run(b.action === 'lock' ? 1 : 0, g.call.id); broadcast(g.call);
    } else if (b.action === 'make-host') {
      if (!C.member.get(g.call.id, who)) return res.status(404).json({ ok: false, message: 'Not in the call.' });
      C.setRole.run('host', g.call.id, who); broadcast(g.call);
    } else if (b.action === 'end') {
      finish(g.call, 'ended');
    } else return res.status(400).json({ ok: false, message: 'Unknown action.' });
    noStore(res).json({ ok: true, call: callJson(C.call.get(g.call.id), P) });
  });

  /* Invite more people into a running call (from the people the inviter can reach). */
  app.post(api('/calls/:id/invite'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id, true); if (!g) return;
    const reach = new Set(directoryOf(ctx).map((t) => t.id));
    const ids = [...new Set(((req.body || {}).memberIds || []).map(String))].filter((x) => reach.has(x));
    if (!ids.length) return res.status(400).json({ ok: false, message: 'Choose people you can reach.' });
    if (g.call.conv_id && !g.call.meeting_id && S.conv.get(g.call.conv_id).kind === 'direct')
      return res.status(400).json({ ok: false, message: 'A one-to-one call stays one-to-one. Start a meeting to bring more people in.' });
    ids.forEach((x) => { const m = C.member.get(g.call.id, x); if (!m || m.state !== 'joined') C.insMember.run(g.call.id, x, 'participant', 1, 'ringing'); });
    if (g.call.meeting_id) ids.forEach((x) => C.invite.run(g.call.meeting_id, x, now()));
    const P = people();
    send(ids, 'call-ring', { call: callJson(g.call, P), from: { id: ctx.me.id, name: ctx.me.name || '' }, convTitle: callTitle(g.call, P) });
    armRing(C.call.get(g.call.id));
    broadcast(g.call);
    noStore(res).json({ ok: true });
  });

  app.get(api('/calls/active'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const P = people();
    noStore(res).json({ ok: true, calls: C.myLive.all(ctx.me.id).map((c) => Object.assign(callJson(c, P), { myState: C.member.get(c.id, ctx.me.id).state })) });
  });
  app.get(api('/calls/history'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const P = people();
    noStore(res).json({ ok: true, calls: C.history.all(ctx.me.id, 100).map((c) => Object.assign(callJson(c, P), { myState: c.my_state, mySeconds: c.my_seconds })) });
  });
  app.get(api('/calls/:id'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const g = getCall(ctx, res, req.params.id); if (!g) return;
    noStore(res).json({ ok: true, call: callJson(g.call, people()) });
  });

  /* =================================================================
     ROUTES — meetings
     ================================================================= */
  function meetingAllowed(mt, ctx) {
    if (!mt) return false;
    if (mt.host_id === ctx.me.id || C.invited.get(mt.id, ctx.me.id) || ctx.admin) return true;
    if (mt.access === 'firm') return true;
    const call = mt.call_id && C.member.get(mt.call_id, ctx.me.id);
    return !!call;
  }
  function meetingJson(mt, ctx, P) {
    const start = Date.parse(mt.scheduled_at), end = start + mt.duration_mins * 60000;
    const call = mt.call_id ? C.call.get(mt.call_id) : null;
    const liveNow = mt.status === 'live' && call && ['ringing', 'ongoing'].includes(call.status);
    const phase = mt.status === 'cancelled' ? 'cancelled' : liveNow ? 'ongoing' : mt.status === 'ended' || (!liveNow && end < Date.now() - 3600000 && mt.status !== 'live') ? 'completed' : 'upcoming';
    const parts = call ? C.members.all(call.id).filter((m) => m.first_joined_at).map((m) => ({ id: m.member_id, name: nameOf(P, m.member_id), seconds: m.seconds, state: m.state })) : [];
    return { id: mt.id, title: mt.title, agenda: mt.agenda || '', host: mt.host_id, hostName: nameOf(P, mt.host_id), scheduledAt: mt.scheduled_at,
      durationMins: mt.duration_mins, convId: mt.conv_id, access: mt.access, media: mt.media, status: mt.status, phase,
      link: '/?view=chat&meeting=' + mt.token, token: mt.token, callId: liveNow ? call.id : null, createdAt: mt.created_at, endedAt: mt.ended_at,
      startedAt: call ? call.answered_at || call.created_at : null,
      actualSeconds: call && call.ended_at && (call.answered_at || call.created_at) ? Math.round((Date.parse(call.ended_at) - Date.parse(call.answered_at || call.created_at)) / 1000) : null,
      invitees: C.invites.all(mt.id).map((r) => ({ id: r.member_id, name: nameOf(P, r.member_id) })), attended: parts,
      isHost: mt.host_id === ctx.me.id || !!ctx.admin, invited: !!C.invited.get(mt.id, ctx.me.id) || mt.host_id === ctx.me.id };
  }
  function findMeeting(ctx, res, key) {
    key = String(key || '');
    const mt = C.meeting.get(key) || C.meetingByToken.get(key);
    if (!mt || !meetingAllowed(mt, ctx)) {
      // A link to a private meeting reads the same as no meeting at all.
      if (mt && !meetingAllowed(mt, ctx)) return { mt, outsider: true };
      res.status(404).json({ ok: false, message: 'Meeting not found.' }); return null;
    }
    return { mt };
  }
  const fmtWhen = (iso) => { const d = new Date(iso); return isNaN(d) ? iso : d.toISOString(); };

  app.post(api('/meetings'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    if (!canCreateMeetings(ctx)) return res.status(403).json({ ok: false, message: 'Creating meetings is not open to your account.' });
    const b = req.body || {}, cs = callSettings();
    const title = String(b.title || '').trim().slice(0, 120);
    if (!title) return res.status(400).json({ ok: false, message: 'Give the meeting a title.' });
    const when = b.now ? new Date() : new Date(b.scheduledAt);
    if (isNaN(when)) return res.status(400).json({ ok: false, message: 'Choose a date and time.' });
    if (!b.now && when.getTime() < Date.now() - 5 * 60000) return res.status(400).json({ ok: false, message: 'That time has already passed.' });
    const duration = Math.min(600, Math.max(5, Math.round(Number(b.durationMins) || 30)));
    const reach = new Set(directoryOf(ctx).map((t) => t.id));
    const ids = [...new Set((Array.isArray(b.invitees) ? b.invitees : []).map(String))].filter((x) => x !== ctx.me.id);
    if (ids.some((x) => !reach.has(x))) return res.status(403).json({ ok: false, message: 'Some of those people cannot be invited by you.' });
    if (ids.length > 300) return res.status(400).json({ ok: false, message: 'Up to 300 people can be invited.' });
    const access = b.access === 'firm' ? 'firm' : 'invited';
    const media = b.media === 'audio' || !cs.video ? 'audio' : 'video';
    const id = rid('MEET-'), convId = rid('CHT-'), token = crypto.randomBytes(18).toString('base64url'), at = now();
    db.exec('BEGIN');
    try {
      S.insConv.run(convId, 'meeting', title, null, null, ctx.me.id, at, at);
      S.insMember.run(convId, ctx.me.id, 'owner', ctx.me.id, at, 0, 0, 0);
      ids.forEach((x) => S.insMember.run(convId, x, 'member', ctx.me.id, at, 0, 0, 0));
      C.insMeeting.run(id, title, String(b.agenda || '').slice(0, 2000), ctx.me.id, fmtWhen(when), duration, convId, token, access, media, at);
      ids.forEach((x) => C.invite.run(id, x, at));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    systemMessage(convId, ctx.me.id, '📅 ' + (ctx.me.name || 'Someone') + ' scheduled “' + title + '” for ' + fmtWhen(when) + ' (' + duration + ' min). Join from this chat or the meeting link.');
    send(ids, 'conversation', { id: convId, reason: 'added' });
    send(ids.concat([ctx.me.id]), 'meeting-update', { id, reason: 'created' });
    if (pushTo) ids.filter((x) => !online(x)).forEach((x) => Promise.resolve(pushTo(x, { title: 'Meeting invitation: ' + title,
      body: (ctx.me.name || 'A colleague') + ' · ' + when.toUTCString(), url: '/?view=chat&meeting=' + token, tag: 'meet-' + id })).catch(() => {}));
    noStore(res).json({ ok: true, meeting: meetingJson(C.meeting.get(id), ctx, people()) });
  });

  app.get(api('/meetings'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const P = people();
    const list = C.myMeetings.all(ctx.me.id, ctx.me.id, ctx.me.id).map((mt) => meetingJson(mt, ctx, P));
    noStore(res).json({ ok: true, meetings: list, canCreate: canCreateMeetings(ctx) });
  });

  app.get(api('/meetings/:key'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const f = findMeeting(ctx, res, req.params.key); if (!f) return;
    const P = people();
    if (f.outsider) return noStore(res).json({ ok: true, outsider: true, meeting: { id: f.mt.id, title: f.mt.title, hostName: nameOf(P, f.mt.host_id),
      scheduledAt: f.mt.scheduled_at, phase: f.mt.status === 'cancelled' ? 'cancelled' : f.mt.status === 'ended' ? 'completed' : 'upcoming', token: f.mt.token } });
    noStore(res).json({ ok: true, meeting: meetingJson(f.mt, ctx, P) });
  });

  app.patch(api('/meetings/:id'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const f = findMeeting(ctx, res, req.params.id); if (!f) return;
    if (f.outsider || (f.mt.host_id !== ctx.me.id && !ctx.admin)) return res.status(403).json({ ok: false, message: 'Only the meeting’s host can change it.' });
    const b = req.body || {}, mt = f.mt, at = now();
    if (b.cancel) {
      db.prepare(`UPDATE meetings SET status = 'cancelled' WHERE id = ?`).run(mt.id);
      if (mt.call_id) { const call = C.call.get(mt.call_id); if (call) finish(call, 'ended'); }
      if (mt.conv_id) systemMessage(mt.conv_id, ctx.me.id, '📅 “' + mt.title + '” was cancelled.');
    } else {
      const title = 'title' in b ? String(b.title || '').trim().slice(0, 120) || mt.title : mt.title;
      const when = 'scheduledAt' in b ? new Date(b.scheduledAt) : new Date(mt.scheduled_at);
      if (isNaN(when)) return res.status(400).json({ ok: false, message: 'Choose a date and time.' });
      const duration = 'durationMins' in b ? Math.min(600, Math.max(5, Math.round(Number(b.durationMins) || 30))) : mt.duration_mins;
      const access = b.access === 'firm' || b.access === 'invited' ? b.access : mt.access;
      db.prepare('UPDATE meetings SET title = ?, scheduled_at = ?, duration_mins = ?, access = ?, agenda = ?, reminded_at = CASE WHEN ? <> scheduled_at THEN NULL ELSE reminded_at END, start_note_at = CASE WHEN ? <> scheduled_at THEN NULL ELSE start_note_at END WHERE id = ?')
        .run(title, fmtWhen(when), duration, access, 'agenda' in b ? String(b.agenda || '').slice(0, 2000) : (mt.agenda || ''), fmtWhen(when), fmtWhen(when), mt.id);
      if (mt.conv_id && title !== mt.title) S.renameConv.run(title, null, at, mt.conv_id);
      const reach = new Set(directoryOf(ctx).map((t) => t.id));
      const add = [...new Set((b.addInvitees || []).map(String))].filter((x) => reach.has(x) && x !== mt.host_id);
      add.forEach((x) => { C.invite.run(mt.id, x, at); if (mt.conv_id && !S.activeMember.get(mt.conv_id, x)) S.insMember.run(mt.conv_id, x, 'member', ctx.me.id, at, 0, 0, 0); });
      (b.removeInvitees || []).map(String).filter((x) => x !== mt.host_id).forEach((x) => {
        C.uninvite.run(mt.id, x);
        if (mt.conv_id) { S.leave.run(at, mt.conv_id, x); send([x], 'conversation', { id: mt.conv_id, reason: 'removed' }); }
      });
      if (add.length) send(add, 'conversation', { id: mt.conv_id, reason: 'added' });
      if (mt.conv_id && fmtWhen(when) !== mt.scheduled_at) systemMessage(mt.conv_id, ctx.me.id, '📅 “' + title + '” moved to ' + fmtWhen(when) + ' (' + duration + ' min).');
    }
    const after = C.meeting.get(mt.id);
    send([after.host_id].concat(C.invites.all(mt.id).map((r) => r.member_id)), 'meeting-update', { id: mt.id, reason: 'updated' });
    noStore(res).json({ ok: true, meeting: meetingJson(after, ctx, people()) });
  });

  /* Start the meeting (first one in) or join it. */
  app.post(api('/meetings/:key/join'), checkApiKey, (req, res) => {
    const ctx = callCtx(req, res); if (!ctx) return;
    const f = findMeeting(ctx, res, req.params.key); if (!f) return;
    const mt = f.mt;
    if (mt.status === 'cancelled') return res.status(410).json({ ok: false, message: 'This meeting was cancelled.' });
    let call = mt.call_id ? C.call.get(mt.call_id) : null;
    if (!call || !['ringing', 'ongoing'].includes(call.status)) {
      // A private meeting is opened by its host or an invitee, never by someone holding only the link.
      if (f.outsider) return res.status(403).json({ ok: false, waiting: false, message: 'The meeting has not started. Only the host or an invited person can start it.' });
      const id = rid('CALL-'), at = now();
      const size = C.invites.all(mt.id).length + 1;
      C.insCall.run(id, mt.conv_id, mt.id, mt.media, chooseMode('meeting', Math.max(size, callSettings().sfuFrom)), ctx.me.id, at, 'ongoing');
      C.insMember.run(id, mt.host_id, 'host', 1, 'invited');
      C.invites.all(mt.id).forEach((r) => C.insMember.run(id, r.member_id, 'participant', 1, 'invited'));
      db.prepare(`UPDATE meetings SET status = 'live', call_id = ? WHERE id = ?`).run(id, mt.id);
      call = C.call.get(id);
      const P = people();
      const others = [mt.host_id].concat(C.invites.all(mt.id).map((r) => r.member_id)).filter((x) => x !== ctx.me.id);
      send(others, 'meeting-live', { meeting: meetingJson(C.meeting.get(mt.id), ctx, P), by: ctx.me.name || '' });
      if (mt.conv_id) systemMessage(mt.conv_id, ctx.me.id, '📅 “' + mt.title + '” has started. Join now.');
    }
    // Somebody holding the link but not on the list reaches admission (the waiting room), not a 404.
    const a = admission(call, ctx);
    if (a.refuse) return res.status(403).json({ ok: false, message: a.refuse });
    if (a.wait) {
      C.insMember.run(call.id, ctx.me.id, 'participant', 0, 'waiting');
      const hosts = [...hostsOf(call)].filter((h) => (C.member.get(call.id, h) || {}).state === 'joined');
      send(hosts, 'call-lobby', { id: call.id, member: ctx.me.id, name: ctx.me.name || '' });
      broadcast(call);
      return noStore(res).json({ ok: true, waiting: true, callId: call.id, message: a.why });
    }
    const cs = callSettings();
    if (call.mode === 'mesh' && joinedIds(call.id).filter((x) => x !== ctx.me.id).length >= cs.meshMax)
      return res.status(400).json({ ok: false, code: 'full', message: 'This meeting is full (' + cs.meshMax + ' people) without the meeting server (SFU). An administrator can set it up in Chat settings › Calls.' });
    const tab = String((req.body || {}).tab || '').slice(0, 64) || rid('t');
    const before = C.member.get(call.id, ctx.me.id);
    if (before && before.state === 'joined' && before.tab && before.tab !== tab) send([ctx.me.id], 'call-replaced', { id: call.id, tab: before.tab });
    if (!before) C.insMember.run(call.id, ctx.me.id, 'participant', 0, 'invited');
    const at = now();
    C.join.run(tab, at, at, call.id, ctx.me.id);
    const st = (req.body || {}).state || {};
    liveOf(call.id).set(ctx.me.id, { muted: !!st.muted, video: !!st.video, screen: false });
    C.answered.run(at, call.id);
    const fresh = C.call.get(call.id);
    broadcast(fresh, { joined: ctx.me.id, tab });
    noStore(res).json(joinPayload(fresh, ctx));
  });

  /* Reminders: ten minutes before, and at the start. */
  const remind = setInterval(() => {
    try {
      const t = Date.now(), soon = new Date(t + 10 * 60000).toISOString(), nowIso = new Date(t).toISOString();
      const P = people();
      db.prepare(`SELECT * FROM meetings WHERE status = 'scheduled' AND reminded_at IS NULL AND scheduled_at <= ? AND scheduled_at > ?`).all(soon, nowIso).forEach((mt) => {
        db.prepare('UPDATE meetings SET reminded_at = ? WHERE id = ?').run(nowIso, mt.id);
        const who = [mt.host_id].concat(C.invites.all(mt.id).map((r) => r.member_id));
        const mins = Math.max(1, Math.round((Date.parse(mt.scheduled_at) - t) / 60000));
        send(who, 'meeting-reminder', { id: mt.id, title: mt.title, minutes: mins, token: mt.token, scheduledAt: mt.scheduled_at });
        if (pushTo) who.filter((x) => !online(x)).forEach((x) => Promise.resolve(pushTo(x, { title: '“' + mt.title + '” in ' + mins + ' min',
          body: 'Hosted by ' + nameOf(P, mt.host_id), url: '/?view=chat&meeting=' + mt.token, tag: 'meet-' + mt.id })).catch(() => {}));
      });
      db.prepare(`SELECT * FROM meetings WHERE status = 'scheduled' AND start_note_at IS NULL AND scheduled_at <= ? AND scheduled_at > ?`)
        .all(nowIso, new Date(t - 30 * 60000).toISOString()).forEach((mt) => {
          db.prepare('UPDATE meetings SET start_note_at = ? WHERE id = ?').run(nowIso, mt.id);
          const who = [mt.host_id].concat(C.invites.all(mt.id).map((r) => r.member_id));
          send(who, 'meeting-reminder', { id: mt.id, title: mt.title, minutes: 0, token: mt.token, scheduledAt: mt.scheduled_at });
          if (pushTo) who.filter((x) => !online(x)).forEach((x) => Promise.resolve(pushTo(x, { title: '“' + mt.title + '” is starting',
            body: 'Hosted by ' + nameOf(P, mt.host_id), url: '/?view=chat&meeting=' + mt.token, tag: 'meet-' + mt.id })).catch(() => {}));
        });
    } catch (e) { if (log) log('meeting reminders: ' + e.message); }
  }, 30000);
  if (remind.unref) remind.unref();

  /* ------------------------------------------------ administration */
  app.get(api('/admin/calls'), checkApiKey, (req, res) => {
    const ctx = context(req, res, { adminOnly: true }); if (!ctx) return;
    const cs = callSettings(), sec = secrets();
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    noStore(res).json({ ok: true, settings: cs, secretsSet: { turnSecret: !!sec.turnSecret, turnPass: !!sec.turnPass, sfuApiSecret: !!sec.sfuApiSecret },
      sfuReady: sfuReady(cs), usage: {
        calls7d: one(`SELECT COUNT(*) AS n FROM calls WHERE created_at >= ? AND meeting_id IS NULL`, since).n,
        missed7d: one(`SELECT COUNT(*) AS n FROM calls WHERE created_at >= ? AND status = 'missed'`, since).n,
        meetings7d: one(`SELECT COUNT(*) AS n FROM calls WHERE created_at >= ? AND meeting_id IS NOT NULL`, since).n,
        minutes7d: Math.round(one(`SELECT COALESCE(SUM(seconds), 0) AS s FROM call_members m JOIN calls c ON c.id = m.call_id WHERE c.created_at >= ?`, since).s / 60),
        liveNow: one(`SELECT COUNT(*) AS n FROM calls WHERE status IN ('ringing', 'ongoing')`).n,
        scheduled: one(`SELECT COUNT(*) AS n FROM meetings WHERE status = 'scheduled' AND scheduled_at >= ?`, new Date().toISOString()).n } });
  });
  app.put(api('/admin/calls'), checkApiKey, async (req, res) => {
    const ctx = context(req, res, { adminOnly: true }); if (!ctx) return;
    const b = req.body || {};
    const next = cleanCalls(b, callSettings());
    S.putSetting.run('calls', JSON.stringify(next));
    const sec = secrets();
    // A secret is written when given, kept when left blank, and cleared only when asked.
    SECRET_KEYS.forEach((k) => { if (b['clear_' + k]) delete sec[k]; else if (typeof b[k] === 'string' && b[k].trim()) sec[k] = b[k].trim(); });
    S.putSetting.run('calls-secrets', JSON.stringify(sec));
    S.adminLog.run(now(), (ctx.me && ctx.me.id) || ctx.user.email, 'calls', 'Call settings saved' + (SECRET_KEYS.some((k) => b[k] || b['clear_' + k]) ? ' (secrets changed)' : ''));
    send([...chat.streams.keys()], 'policy', { at: now() });
    let sfuCheck = null;
    if (sfuReady(next) && b.testSfu) sfuCheck = await sfuAdmin('ListRooms', {});
    noStore(res).json({ ok: true, settings: next, sfuReady: sfuReady(next), sfuCheck });
  });

  if (log) log('Calls: ready (' + (sfuReady(callSettings()) ? 'SFU ' + callSettings().sfuUrl : 'peer-to-peer; no SFU configured') + ')');
  return { callSettings };
}

module.exports = { mountCalls };
