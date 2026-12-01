'use strict';
/* =====================================================================
   INTERNAL CHAT — one-to-one and group conversations between team members

   Where things live, and why:

   · Messages, conversations and attachments are kept in chat.db (SQLite,
     node:sqlite — built into Node, nothing compiled at install). They are
     NOT in data.json: data.json is handed whole to every signed-in browser,
     and a private conversation must reach only the people in it.

   · Every route here answers for the signed-in person only. Who they are
     comes from their session (users.db → the team member the account is
     linked to), never from anything the browser says. A conversation is
     readable, writable and searchable only by its current members; an
     attachment only by the members of a conversation it was posted in.

   · Who may chat, and with whom, is read live from the Team Members store
     and the sign-in accounts: a member added, deactivated, moved branch or
     given a new manager is reflected in the directory at the next request,
     with nothing to re-sync. The policy (who may use chat, how wide each
     person's directory is, who may create groups, edit/delete windows,
     attachment limits, blocked members) is kept in chat.db and changed only
     by an administrator ACCOUNT (users.role = 'admin') — not by anything in
     data.json, which any signed-in browser can write.

   · Real time is Server-Sent Events: one stream per open tab, addressed to
     the person, carrying only what that person may see. SSE rather than
     WebSockets because it goes through the existing nginx proxy as it is
     configured (the BOSS live-sync stream already does), where a WebSocket
     upgrade would need the proxy reconfigured on the server.

   · Administrators manage access and see usage figures — counts, dates,
     storage — never message content.
   ===================================================================== */
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_SETTINGS = {
  enabled: true,
  directory: 'all',            // all | branch | hierarchy
  allowRoles: [],              // empty: every role may use chat
  groupCreators: 'all',        // all | admins | roles
  groupCreatorRoles: [],
  editWindowMins: 15,          // 0: no limit
  deleteWindowMins: 60,        // 0: no limit (delete for everyone)
  maxFileMb: 10,
  pushPreview: false,          // show message text in device notifications
  blocked: [],                 // member ids whose chat is switched off
};
const ALLOWED_TYPES = {
  // extension → served content type
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', mp3: 'audio/mpeg', mp4: 'video/mp4', m4a: 'audio/mp4',
};
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_BODY = 4000;
const PAGE = 50;

function mountChat(app, deps) {
  const { checkApiKey, signedInUser, memberOfUser, storeList, listUsers, dataDir, pushTo, log } = deps;
  const file = process.env.CRM_CHAT_DB || require('path').join(dataDir, 'chat.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, photo TEXT, direct_key TEXT UNIQUE,
      created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_msg_id INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS members (
      conv_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, member_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member', added_by TEXT, joined_at TEXT NOT NULL, left_at TEXT,
      from_id INTEGER NOT NULL DEFAULT 0, read_id INTEGER NOT NULL DEFAULT 0, delivered_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (conv_id, member_id));
    CREATE INDEX IF NOT EXISTS members_by_member ON members(member_id, left_at);
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conv_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT NOT NULL, client_id TEXT, kind TEXT NOT NULL DEFAULT 'text', body TEXT, reply_to INTEGER,
      forwarded INTEGER NOT NULL DEFAULT 0, file_id TEXT, created_at TEXT NOT NULL, edited_at TEXT, deleted_at TEXT, deleted_by TEXT,
      UNIQUE (sender_id, client_id));
    CREATE INDEX IF NOT EXISTS messages_by_conv ON messages(conv_id, id);
    CREATE INDEX IF NOT EXISTS messages_by_file ON messages(file_id);
    CREATE TABLE IF NOT EXISTS hidden (member_id TEXT NOT NULL, msg_id INTEGER NOT NULL, PRIMARY KEY (member_id, msg_id));
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, conv_id TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
      data BLOB NOT NULL, uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS presence (member_id TEXT PRIMARY KEY, last_seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by TEXT NOT NULL, action TEXT NOT NULL, detail TEXT);
  `);
  const q = (sql) => db.prepare(sql);
  const S = {
    conv: q('SELECT * FROM conversations WHERE id = ?'),
    convByKey: q('SELECT * FROM conversations WHERE direct_key = ?'),
    insConv: q('INSERT INTO conversations (id, kind, name, photo, direct_key, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    touchConv: q('UPDATE conversations SET updated_at = ?, last_msg_id = MAX(last_msg_id, ?) WHERE id = ?'),
    renameConv: q('UPDATE conversations SET name = ?, photo = ?, updated_at = ? WHERE id = ?'),
    member: q('SELECT * FROM members WHERE conv_id = ? AND member_id = ?'),
    activeMember: q('SELECT * FROM members WHERE conv_id = ? AND member_id = ? AND left_at IS NULL'),
    members: q('SELECT * FROM members WHERE conv_id = ? AND left_at IS NULL ORDER BY joined_at'),
    insMember: q(`INSERT INTO members (conv_id, member_id, role, added_by, joined_at, from_id, read_id, delivered_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conv_id, member_id) DO UPDATE SET role = excluded.role, added_by = excluded.added_by, joined_at = excluded.joined_at,
      left_at = NULL, from_id = excluded.from_id, read_id = excluded.read_id, delivered_id = excluded.delivered_id`),
    leave: q('UPDATE members SET left_at = ? WHERE conv_id = ? AND member_id = ?'),
    setRole: q('UPDATE members SET role = ? WHERE conv_id = ? AND member_id = ?'),
    setRead: q('UPDATE members SET read_id = MAX(read_id, ?), delivered_id = MAX(delivered_id, ?) WHERE conv_id = ? AND member_id = ?'),
    setDelivered: q('UPDATE members SET delivered_id = MAX(delivered_id, ?) WHERE conv_id = ? AND member_id = ?'),
    myConvs: q(`SELECT c.*, m.role AS my_role, m.from_id, m.read_id, m.delivered_id FROM members m JOIN conversations c ON c.id = m.conv_id
      WHERE m.member_id = ? AND m.left_at IS NULL ORDER BY c.updated_at DESC`),
    msg: q('SELECT * FROM messages WHERE id = ?'),
    msgByClient: q('SELECT * FROM messages WHERE sender_id = ? AND client_id = ?'),
    insMsg: q('INSERT INTO messages (conv_id, sender_id, client_id, kind, body, reply_to, forwarded, file_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    editMsg: q('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?'),
    delMsg: q('UPDATE messages SET body = NULL, deleted_at = ?, deleted_by = ? WHERE id = ?'),
    page: q(`SELECT * FROM messages WHERE conv_id = ? AND id > ? AND id < ? AND id NOT IN (SELECT msg_id FROM hidden WHERE member_id = ?)
      ORDER BY id DESC LIMIT ?`),
    lastVisible: q(`SELECT * FROM messages WHERE conv_id = ? AND id > ? AND id NOT IN (SELECT msg_id FROM hidden WHERE member_id = ?)
      ORDER BY id DESC LIMIT 1`),
    unread: q(`SELECT COUNT(*) AS n FROM messages WHERE conv_id = ? AND id > ? AND sender_id <> ? AND kind <> 'system' AND deleted_at IS NULL
      AND id NOT IN (SELECT msg_id FROM hidden WHERE member_id = ?)`),
    hide: q('INSERT OR IGNORE INTO hidden (member_id, msg_id) VALUES (?, ?)'),
    insFile: q('INSERT INTO files (id, conv_id, name, mime, size, data, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    fileMeta: q('SELECT id, conv_id, name, mime, size, uploaded_by, created_at FROM files WHERE id = ?'),
    fileData: q('SELECT * FROM files WHERE id = ?'),
    fileAccess: q(`SELECT 1 FROM messages g JOIN members m ON m.conv_id = g.conv_id AND m.member_id = ? AND m.left_at IS NULL AND g.id > m.from_id
      WHERE g.file_id = ? AND g.deleted_at IS NULL LIMIT 1`),
    search: q(`SELECT g.*, m.from_id AS viewer_from FROM messages g JOIN members m ON m.conv_id = g.conv_id AND m.member_id = ? AND m.left_at IS NULL AND g.id > m.from_id
      LEFT JOIN files f ON f.id = g.file_id
      WHERE g.deleted_at IS NULL AND g.kind <> 'system' AND (g.body LIKE ? ESCAPE '\\' OR f.name LIKE ? ESCAPE '\\')
      AND (? = '' OR g.conv_id = ?) AND g.id NOT IN (SELECT msg_id FROM hidden WHERE member_id = ?)
      ORDER BY g.id DESC LIMIT 60`),
    lastSeen: q('SELECT last_seen FROM presence WHERE member_id = ?'),
    seen: q('INSERT INTO presence (member_id, last_seen) VALUES (?, ?) ON CONFLICT(member_id) DO UPDATE SET last_seen = excluded.last_seen'),
    getSetting: q('SELECT v FROM settings WHERE k = ?'),
    putSetting: q('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
    adminLog: q('INSERT INTO admin_log (at, by, action, detail) VALUES (?, ?, ?, ?)'),
  };
  const now = () => new Date().toISOString();
  const rid = (p, n) => p + crypto.randomBytes(n || 6).toString('hex');

  /* ------------------------------------------------------------ policy */
  function settings() {
    let v = {};
    try { v = JSON.parse((S.getSetting.get('chat') || {}).v || '{}'); } catch (e) { v = {}; }
    return Object.assign({}, DEFAULT_SETTINGS, v);
  }
  function cleanSettings(input, base) {
    const s = Object.assign({}, base);
    const i = input || {};
    if ('enabled' in i) s.enabled = !!i.enabled;
    if (['all', 'branch', 'hierarchy'].includes(i.directory)) s.directory = i.directory;
    if (Array.isArray(i.allowRoles)) s.allowRoles = i.allowRoles.map(String).filter(Boolean).slice(0, 100);
    if (['all', 'admins', 'roles'].includes(i.groupCreators)) s.groupCreators = i.groupCreators;
    if (Array.isArray(i.groupCreatorRoles)) s.groupCreatorRoles = i.groupCreatorRoles.map(String).filter(Boolean).slice(0, 100);
    const n = (v, lo, hi, d) => { const x = Math.round(Number(v)); return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
    if ('editWindowMins' in i) s.editWindowMins = n(i.editWindowMins, 0, 10080, s.editWindowMins);
    if ('deleteWindowMins' in i) s.deleteWindowMins = n(i.deleteWindowMins, 0, 10080, s.deleteWindowMins);
    if ('maxFileMb' in i) s.maxFileMb = n(i.maxFileMb, 1, 15, s.maxFileMb);
    if ('pushPreview' in i) s.pushPreview = !!i.pushPreview;
    if (Array.isArray(i.blocked)) s.blocked = [...new Set(i.blocked.map(String).filter(Boolean))].slice(0, 2000);
    return s;
  }

  /* ------------------------------------------------- who is who, live */
  let peopleCache = null, peopleAt = 0;
  function people() {
    // Read live, but not on every keystroke: a change to Team Members shows within two seconds.
    if (peopleCache && Date.now() - peopleAt < 2000) return peopleCache;
    peopleAt = Date.now();
    return (peopleCache = readPeople());
  }
  function readPeople() {
    const team = storeList('team').filter((t) => t && t.id);
    const accounts = listUsers.all();
    const byMember = new Map(), byEmail = new Map();
    accounts.forEach((u) => {
      if (u.member_id) byMember.set(u.member_id, u);
      if (u.email) byEmail.set(String(u.email).toLowerCase(), u);
    });
    const accountOf = (t) => byMember.get(t.id) || (t.email && byEmail.get(String(t.email).toLowerCase())) || null;
    return { team, accountOf, byId: new Map(team.map((t) => [t.id, t])) };
  }
  const isActive = (t) => !!t && (t.status || 'Active') === 'Active';
  function eligible(t, P, s) {
    if (!isActive(t)) return false;
    const acc = P.accountOf(t);
    if (!acc || acc.active === 0) return false;
    if (acc.role === 'admin') return true;          // an administrator account always has chat
    if (s.blocked.includes(t.id)) return false;
    if (s.allowRoles.length && !s.allowRoles.includes(String(t.role || ''))) return false;
    return true;
  }
  function chain(P, id) {                           // everyone above
    const out = new Set(); let cur = P.byId.get(id), guard = 0;
    while (cur && cur.parentUserId && !out.has(cur.parentUserId) && guard++ < 50) { out.add(cur.parentUserId); cur = P.byId.get(cur.parentUserId); }
    return out;
  }
  function below(P, id) {                           // everyone below
    const out = new Set(); const queue = [id];
    while (queue.length) {
      const x = queue.shift();
      P.team.forEach((t) => { if (t.parentUserId === x && !out.has(t.id) && t.id !== id) { out.add(t.id); queue.push(t.id); } });
    }
    return out;
  }
  /* The people this person can start a conversation with or add to a
     group, by the firm's directory rule. An administrator account sees
     everybody, and everybody can always reach an administrator. */
  function directoryOf(ctx) {
    const { P, s, me, admin } = ctx;
    const all = P.team.filter((t) => t.id !== me.id && eligible(t, P, s));
    if (admin || s.directory === 'all') return all;
    const isAdminAcc = (t) => { const a = P.accountOf(t); return !!a && a.role === 'admin'; };
    const line = new Set([...chain(P, me.id), ...below(P, me.id)]);
    if (s.directory === 'branch')
      return all.filter((t) => isAdminAcc(t) || line.has(t.id) || (me.branch && t.branch === me.branch));
    // hierarchy: up and down the reporting line, and the people sharing my manager
    return all.filter((t) => isAdminAcc(t) || line.has(t.id) || (me.parentUserId && t.parentUserId === me.parentUserId));
  }
  function canCreateGroups(ctx) {
    const { s, me, admin } = ctx;
    if (admin || s.groupCreators === 'all') return true;
    if (s.groupCreators === 'roles') return s.groupCreatorRoles.includes(String(me.role || ''));
    return false;
  }

  /* Every route starts here: the session, the member behind it, and
     whether chat is open to them. */
  function context(req, res, opts) {
    const user = signedInUser(req);
    if (!user) { res.status(401).json({ ok: false, message: 'Sign in first.' }); return null; }
    const admin = user.role === 'admin';
    const me = memberOfUser(user);
    const s = settings();
    if (opts && opts.adminOnly) {
      if (!admin) { res.status(403).json({ ok: false, message: 'Only an administrator account can do this.' }); return null; }
      return { user, admin, me, s, P: people() };
    }
    if (!me) { res.status(403).json({ ok: false, code: 'no_member', message: 'This sign-in is not linked to a team member, so it has no place in chat. An administrator can link it from Team Members.' }); return null; }
    const P = people();
    if (!s.enabled && !admin) { res.status(403).json({ ok: false, code: 'off', message: 'Chat is switched off for the firm.' }); return null; }
    const meNow = P.byId.get(me.id) || me;
    if (!eligible(meNow, P, s)) { res.status(403).json({ ok: false, code: 'no_access', message: 'Chat is not open to your account. Ask an administrator if you need it.' }); return null; }
    return { user, admin, me: meNow, s, P };
  }

  /* -------------------------------------------------- live delivery */
  const streams = new Map();        // member id → Set of responses
  const meExtras = [], offlineHooks = [];
  const offlineTimers = new Map();
  function send(memberIds, event, payload) {
    const data = 'event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n';
    new Set(memberIds).forEach((id) => (streams.get(id) || new Set()).forEach((res) => { try { res.write(data); } catch (e) {} }));
  }
  const online = (id) => (streams.get(id) || new Set()).size > 0;
  function presenceOf(id) {
    return { id, online: online(id), lastSeen: online(id) ? null : ((S.lastSeen.get(id) || {}).last_seen || null) };
  }
  /* Who should hear that this person came or went: whoever has them in
     their directory or shares a conversation with them. */
  function announcePresence(id) {
    const P = people(), s = settings();
    const shared = new Set(db.prepare(`SELECT DISTINCT b.member_id FROM members a JOIN members b ON a.conv_id = b.conv_id
      WHERE a.member_id = ? AND a.left_at IS NULL AND b.left_at IS NULL`).all(id).map((r) => r.member_id));
    const to = [];
    streams.forEach((set, other) => {
      if (other === id || !set.size) return;
      if (shared.has(other)) return to.push(other);
      const me = P.byId.get(other); if (!me) return;
      const acc = P.accountOf(me);
      if (directoryOf({ P, s, me, admin: !!acc && acc.role === 'admin' }).some((t) => t.id === id)) to.push(other);
    });
    send(to, 'presence', presenceOf(id));
  }

  /* --------------------------------------------------- shapes out */
  function fileJson(id) {
    if (!id) return null;
    const f = S.fileMeta.get(id);
    return f ? { id: f.id, name: f.name, mime: f.mime, size: f.size } : null;
  }
  function msgJson(m) {
    if (!m) return null;
    const out = { id: m.id, conv: m.conv_id, from: m.sender_id, kind: m.kind, body: m.deleted_at ? null : m.body,
      forwarded: !!m.forwarded, clientId: m.client_id || undefined, at: m.created_at, editedAt: m.edited_at || null, deleted: !!m.deleted_at,
      file: m.deleted_at ? null : fileJson(m.file_id), replyTo: null };
    if (m.reply_to) {
      const r = S.msg.get(m.reply_to);
      if (r && r.conv_id === m.conv_id)
        out.replyTo = { id: r.id, from: r.sender_id, deleted: !!r.deleted_at, body: r.deleted_at ? null : String(r.body || '').slice(0, 200),
          file: r.deleted_at ? null : (fileJson(r.file_id) || null) };
    }
    return out;
  }
  /* A reply quotes the message it answers. Somebody who joined after that
     message never had it, so for them the quote says only that it answers
     an earlier message. */
  function forViewer(json, fromId) {
    if (json && json.replyTo && fromId && json.replyTo.id <= fromId) json.replyTo = { id: json.replyTo.id, earlier: true };
    return json;
  }
  function sendMessage(convId, event, m) {
    S.members.all(convId).forEach((x) => send([x.member_id], event, forViewer(msgJson(m), x.from_id)));
  }
  function membersJson(convId) {
    return S.members.all(convId).map((m) => Object.assign({ role: m.role, readId: m.read_id, deliveredId: m.delivered_id, joinedAt: m.joined_at }, presenceOf(m.member_id)));
  }
  function convJson(c, meId, mine) {
    const my = mine || S.activeMember.get(c.id, meId);
    const last = S.lastVisible.get(c.id, my ? my.from_id : 0, meId);
    return { id: c.id, kind: c.kind, name: c.name || '', photo: c.photo || '', createdBy: c.created_by, createdAt: c.created_at,
      updatedAt: c.updated_at, myRole: my ? my.role : '', fromId: my ? my.from_id : 0, readId: my ? my.read_id : 0,
      unread: my ? S.unread.get(c.id, Math.max(my.read_id, my.from_id), meId, meId).n : 0,
      members: membersJson(c.id), last: forViewer(msgJson(last), my ? my.from_id : 0) };
  }
  function personJson(t, P) {
    const acc = P.accountOf(t);
    return Object.assign({ name: t.name || '', designation: t.designation || '', department: t.department || '', branch: t.branch || '',
      role: t.role || '', photo: typeof t.photo === 'string' && t.photo.length < 400000 ? t.photo : '', isAdmin: !!acc && acc.role === 'admin' }, presenceOf(t.id));
  }

  /* ------------------------------------------------------ helpers */
  function membership(ctx, res, convId) {
    const c = S.conv.get(String(convId || ''));
    const m = c && S.activeMember.get(c.id, ctx.me.id);
    // Not a member reads the same as not there: no confirming that a
    // conversation by that id exists.
    if (!c || !m) { res.status(404).json({ ok: false, message: 'Conversation not found.' }); return null; }
    return { c, m };
  }
  const memberIds = (convId) => S.members.all(convId).map((m) => m.member_id);
  const nameOf = (P, id) => ((P.byId.get(id) || {}).name || 'Someone');
  function systemMessage(convId, actor, text) {
    const at = now();
    const r = S.insMsg.run(convId, actor, null, 'system', text, null, 0, null, at);
    S.touchConv.run(at, Number(r.lastInsertRowid), convId);
    const m = S.msg.get(Number(r.lastInsertRowid));
    sendMessage(convId, 'message', m);
    return m;
  }
  const rate = new Map();
  function tooFast(id) {
    const t = Date.now(); const list = (rate.get(id) || []).filter((x) => t - x < 10000);
    list.push(t); rate.set(id, list);
    return list.length > 40;
  }
  function decodeFile(f, s) {
    if (!f || typeof f !== 'object') return { error: 'No file.' };
    const name = String(f.name || 'file').replace(/[\\/\r\n"]/g, '_').slice(0, 180) || 'file';
    const ext = (name.match(/\.([a-z0-9]{1,5})$/i) || [])[1];
    const mime = ext && ALLOWED_TYPES[ext.toLowerCase()];
    if (!mime) return { error: 'That kind of file cannot be shared in chat. Images, PDF, Word, Excel, PowerPoint, text, CSV, ZIP, MP3 and MP4 can.' };
    const data = Buffer.from(String(f.data || '').replace(/^data:[^,]*,/, ''), 'base64');
    if (!data.length) return { error: 'The file is empty.' };
    if (data.length > s.maxFileMb * 1024 * 1024) return { error: 'The file is larger than ' + s.maxFileMb + ' MB, the limit set for chat.' };
    return { name, mime, data };
  }
  function cleanPhoto(p) {
    if (!p) return '';
    const v = String(p);
    if (!/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v) || v.length > 400000) return null;
    return v;
  }
  function deliver(ctx, c, m) {
    const ids = memberIds(c.id);
    sendMessage(c.id, 'message', m);
    // Nobody with the page open: tell their devices, if they allowed it.
    if (pushTo) ids.filter((id) => id !== ctx.me.id && !online(id)).forEach((id) => {
      const title = c.kind !== 'direct' ? (c.name || 'Group') + ' — ' + ctx.me.name : (ctx.me.name || 'New message');
      const body = ctx.s.pushPreview && m.body ? String(m.body).slice(0, 120) : (m.file_id ? 'Sent you a file' : 'New message in BOSS chat');
      Promise.resolve(pushTo(id, { title, body, url: '/?view=chat&chat=' + c.id, tag: 'chat-' + c.id })).catch(() => {});
    });
  }

  /* =================================================================
     ROUTES
     ================================================================= */
  const api = (path) => '/api/chat' + path;
  const noStore = (res) => res.set('Cache-Control', 'no-store');

  app.get(api('/me'), checkApiKey, (req, res) => {
    noStore(res);
    const user = signedInUser(req);
    if (!user) return res.status(401).json({ ok: false });
    const ctx = context(req, { status: () => ({ json: () => {} }) });
    const s = settings();
    if (!ctx) {
      const me = memberOfUser(user);
      return res.json({ ok: true, available: false, admin: user.role === 'admin', meId: me ? me.id : '',
        why: !me ? 'This sign-in is not linked to a team member.' : !s.enabled ? 'Chat is switched off for the firm.' : 'Chat is not open to your account.' });
    }
    res.json({ ok: true, available: true, admin: ctx.admin, meId: ctx.me.id, canCreateGroups: canCreateGroups(ctx),
      extras: Object.assign({}, ...meExtras.map((f) => f(ctx))),
      limits: { editWindowMins: s.editWindowMins, deleteWindowMins: s.deleteWindowMins, maxFileMb: s.maxFileMb, maxBody: MAX_BODY,
        types: Object.keys(ALLOWED_TYPES) } });
  });

  app.get(api('/directory'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    noStore(res).json({ ok: true, people: directoryOf(ctx).map((t) => Object.assign({ id: t.id }, personJson(t, ctx.P))) });
  });

  /* People a conversation names, whether or not they are still in my
     directory: names and photos for the members I already share it with. */
  function peopleFor(ctx, convs) {
    const ids = new Set(); convs.forEach((c) => c.members.forEach((m) => ids.add(m.id)));
    ids.add(ctx.me.id);
    const out = {};
    ids.forEach((id) => { const t = ctx.P.byId.get(id); out[id] = t ? personJson(t, ctx.P) : Object.assign({ name: 'Former member' }, presenceOf(id)); });
    return out;
  }

  app.get(api('/conversations'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const rows = S.myConvs.all(ctx.me.id);
    const list = [];
    for (const r of rows) {
      const c = convJson(r, ctx.me.id, { role: r.my_role, from_id: r.from_id, read_id: r.read_id, delivered_id: r.delivered_id });
      // An empty one-to-one only shows to the person who opened it.
      if (c.kind === 'direct' && !c.last && r.created_by !== ctx.me.id) continue;
      // Listing them is receiving them: everything up to the last message is delivered.
      if (c.last && c.last.id > r.delivered_id) {
        S.setDelivered.run(c.last.id, r.id, ctx.me.id);
        send(memberIds(r.id), 'receipt', { conv: r.id, member: ctx.me.id, deliveredId: c.last.id, readId: r.read_id });
      }
      list.push(c);
    }
    noStore(res).json({ ok: true, conversations: list, people: peopleFor(ctx, list) });
  });

  app.get(api('/conversations/:id'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    const c = convJson(mm.c, ctx.me.id, mm.m);
    noStore(res).json({ ok: true, conversation: c, people: peopleFor(ctx, [c]) });
  });

  /* Start (or find) the one-to-one with somebody. */
  app.post(api('/direct'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const other = String((req.body || {}).memberId || '');
    if (!directoryOf(ctx).some((t) => t.id === other))
      return res.status(403).json({ ok: false, message: 'You cannot start a chat with that person.' });
    const key = [ctx.me.id, other].sort().join('|');
    let c = S.convByKey.get(key);
    if (!c) {
      const at = now(), id = rid('CHT-');
      db.exec('BEGIN');
      try {
        S.insConv.run(id, 'direct', null, null, key, ctx.me.id, at, at);
        S.insMember.run(id, ctx.me.id, 'member', ctx.me.id, at, 0, 0, 0);
        S.insMember.run(id, other, 'member', ctx.me.id, at, 0, 0, 0);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        c = S.convByKey.get(key);              // two people opened it at once: the other won
        if (!c) throw e;
      }
      c = c || S.conv.get(id);
    } else {
      // Both always belong to their own one-to-one, even after a long gap.
      [ctx.me.id, other].forEach((x) => { if (!S.activeMember.get(c.id, x)) S.insMember.run(c.id, x, 'member', ctx.me.id, now(), 0, 0, 0); });
    }
    const conv = convJson(c, ctx.me.id);
    noStore(res).json({ ok: true, conversation: conv, people: peopleFor(ctx, [conv]) });
  });

  app.post(api('/groups'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    if (!canCreateGroups(ctx)) return res.status(403).json({ ok: false, message: 'Creating groups is not open to your account.' });
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ ok: false, message: 'Give the group a name.' });
    const photo = cleanPhoto(b.photo);
    if (photo === null) return res.status(400).json({ ok: false, message: 'The group picture must be a PNG, JPEG, WebP or GIF under 300 KB.' });
    const reach = new Set(directoryOf(ctx).map((t) => t.id));
    const ids = [...new Set((Array.isArray(b.memberIds) ? b.memberIds : []).map(String))].filter((x) => x !== ctx.me.id);
    const refused = ids.filter((x) => !reach.has(x));
    if (refused.length) return res.status(403).json({ ok: false, message: 'Some of those people cannot be added by you.' });
    if (!ids.length) return res.status(400).json({ ok: false, message: 'Add at least one other person.' });
    if (ids.length > 500) return res.status(400).json({ ok: false, message: 'A group can hold up to 500 people.' });
    const at = now(), id = rid('CHT-');
    db.exec('BEGIN');
    try {
      S.insConv.run(id, 'group', name, photo || null, null, ctx.me.id, at, at);
      S.insMember.run(id, ctx.me.id, 'owner', ctx.me.id, at, 0, 0, 0);
      ids.forEach((x) => S.insMember.run(id, x, 'member', ctx.me.id, at, 0, 0, 0));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    systemMessage(id, ctx.me.id, ctx.me.name + ' created the group “' + name + '”');
    const conv = convJson(S.conv.get(id), ctx.me.id);
    send(ids, 'conversation', { id, reason: 'added' });
    noStore(res).json({ ok: true, conversation: conv, people: peopleFor(ctx, [conv]) });
  });

  const canManage = (mm) => mm.c.kind !== 'direct' && (mm.m.role === 'owner' || mm.m.role === 'admin');

  app.patch(api('/conversations/:id'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    if (!canManage(mm)) return res.status(403).json({ ok: false, message: 'Only the group’s owner or admins can change it.' });
    const b = req.body || {};
    const name = 'name' in b ? String(b.name || '').trim().slice(0, 80) : mm.c.name;
    if (!name) return res.status(400).json({ ok: false, message: 'Give the group a name.' });
    const photo = 'photo' in b ? cleanPhoto(b.photo) : mm.c.photo;
    if (photo === null) return res.status(400).json({ ok: false, message: 'The group picture must be a PNG, JPEG, WebP or GIF under 300 KB.' });
    S.renameConv.run(name, photo || null, now(), mm.c.id);
    if (name !== mm.c.name) systemMessage(mm.c.id, ctx.me.id, ctx.me.name + ' renamed the group to “' + name + '”');
    else if ((photo || '') !== (mm.c.photo || '')) systemMessage(mm.c.id, ctx.me.id, ctx.me.name + ' changed the group picture');
    send(memberIds(mm.c.id), 'conversation', { id: mm.c.id, reason: 'updated' });
    noStore(res).json({ ok: true, conversation: convJson(S.conv.get(mm.c.id), ctx.me.id) });
  });

  app.post(api('/conversations/:id/members'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    if (!canManage(mm)) return res.status(403).json({ ok: false, message: 'Only the group’s owner or admins can add people.' });
    const reach = new Set(directoryOf(ctx).map((t) => t.id));
    const current = new Set(memberIds(mm.c.id));
    const ids = [...new Set(((req.body || {}).memberIds || []).map(String))].filter((x) => !current.has(x));
    if (ids.some((x) => !reach.has(x))) return res.status(403).json({ ok: false, message: 'Some of those people cannot be added by you.' });
    if (current.size + ids.length > 500) return res.status(400).json({ ok: false, message: 'A group can hold up to 500 people.' });
    const at = now(), from = S.conv.get(mm.c.id).last_msg_id;
    // A new member starts from now: the history before they joined stays with the people who were there.
    ids.forEach((x) => S.insMember.run(mm.c.id, x, 'member', ctx.me.id, at, from, from, from));
    if (ids.length) systemMessage(mm.c.id, ctx.me.id, ctx.me.name + ' added ' + ids.map((x) => nameOf(ctx.P, x)).join(', '));
    send(ids, 'conversation', { id: mm.c.id, reason: 'added' });
    send([...current], 'conversation', { id: mm.c.id, reason: 'updated' });
    noStore(res).json({ ok: true, conversation: convJson(S.conv.get(mm.c.id), ctx.me.id) });
  });

  /* Remove somebody (owner/admin), or leave (anyone, about themselves). */
  app.delete(api('/conversations/:id/members/:member'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    if (mm.c.kind === 'direct') return res.status(400).json({ ok: false, message: 'People are only added to and removed from groups.' });
    const who = String(req.params.member);
    const target = S.activeMember.get(mm.c.id, who);
    if (!target) return res.status(404).json({ ok: false, message: 'That person is not in the group.' });
    const self = who === ctx.me.id;
    if (!self) {
      if (!canManage(mm)) return res.status(403).json({ ok: false, message: 'Only the group’s owner or admins can remove people.' });
      if (target.role === 'owner') return res.status(403).json({ ok: false, message: 'The group’s owner cannot be removed.' });
      if (target.role === 'admin' && mm.m.role !== 'owner') return res.status(403).json({ ok: false, message: 'Only the owner can remove an admin.' });
    }
    const before = memberIds(mm.c.id);
    systemMessage(mm.c.id, ctx.me.id, self ? ctx.me.name + ' left' : ctx.me.name + ' removed ' + nameOf(ctx.P, who));
    S.leave.run(now(), mm.c.id, who);
    // The owner leaving hands the group to its longest-standing admin, else member.
    if (target.role === 'owner') {
      const rest = S.members.all(mm.c.id);
      const next = rest.find((m) => m.role === 'admin') || rest[0];
      if (next) S.setRole.run('owner', mm.c.id, next.member_id);
    }
    send([who], 'conversation', { id: mm.c.id, reason: 'removed' });
    send(before.filter((x) => x !== who), 'conversation', { id: mm.c.id, reason: 'updated' });
    noStore(res).json({ ok: true });
  });

  app.patch(api('/conversations/:id/members/:member'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    if (mm.c.kind === 'direct' || mm.m.role !== 'owner') return res.status(403).json({ ok: false, message: 'Only the group’s owner can make or unmake admins.' });
    const who = String(req.params.member), role = (req.body || {}).role;
    const target = S.activeMember.get(mm.c.id, who);
    if (!target || target.role === 'owner' || !['admin', 'member'].includes(role)) return res.status(400).json({ ok: false, message: 'That change cannot be made.' });
    S.setRole.run(role, mm.c.id, who);
    systemMessage(mm.c.id, ctx.me.id, ctx.me.name + (role === 'admin' ? ' made ' + nameOf(ctx.P, who) + ' a group admin' : ' removed ' + nameOf(ctx.P, who) + ' as a group admin'));
    send(memberIds(mm.c.id), 'conversation', { id: mm.c.id, reason: 'updated' });
    noStore(res).json({ ok: true });
  });

  app.get(api('/conversations/:id/messages'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    const before = Number(req.query.before) > 0 ? Number(req.query.before) : Number.MAX_SAFE_INTEGER;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || PAGE));
    const rows = S.page.all(mm.c.id, mm.m.from_id, before, ctx.me.id, limit + 1);
    const more = rows.length > limit;
    noStore(res).json({ ok: true, messages: rows.slice(0, limit).reverse().map((r) => forViewer(msgJson(r), mm.m.from_id)), more });
  });

  app.post(api('/conversations/:id/messages'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    const b = req.body || {};
    const clientId = String(b.clientId || '').slice(0, 64) || null;
    // The same message sent twice (a retry, a double click) is one message.
    if (clientId) {
      const had = S.msgByClient.get(ctx.me.id, clientId);
      if (had) return noStore(res).json({ ok: true, message: msgJson(had), duplicate: true });
    }
    if (tooFast(ctx.me.id)) return res.status(429).json({ ok: false, message: 'That is a lot of messages at once. Wait a moment.' });
    const body = String(b.body || '').replace(/\r\n/g, '\n').trim();
    if (body.length > MAX_BODY) return res.status(400).json({ ok: false, message: 'A message can be up to ' + MAX_BODY + ' characters.' });
    let fileId = null, f = null;
    if (b.file) {
      f = decodeFile(b.file, ctx.s);
      if (f.error) return res.status(400).json({ ok: false, message: f.error });
    }
    if (!body && !f) return res.status(400).json({ ok: false, message: 'Nothing to send.' });
    let replyTo = null;
    if (b.replyTo) {
      const r = S.msg.get(Number(b.replyTo));
      if (!r || r.conv_id !== mm.c.id || r.id <= mm.m.from_id) return res.status(400).json({ ok: false, message: 'The message being replied to is not in this conversation.' });
      replyTo = r.id;
    }
    const at = now();
    db.exec('BEGIN');
    let id;
    try {
      if (f) { fileId = rid('CF-', 9); S.insFile.run(fileId, mm.c.id, f.name, f.mime, f.data.length, f.data, ctx.me.id, at); }
      const r = S.insMsg.run(mm.c.id, ctx.me.id, clientId, f ? 'file' : 'text', body || null, replyTo, 0, fileId, at);
      id = Number(r.lastInsertRowid);
      S.touchConv.run(at, id, mm.c.id);
      S.setRead.run(id, id, mm.c.id, ctx.me.id);       // what I send, I have read
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      const had = clientId && S.msgByClient.get(ctx.me.id, clientId);
      if (had) return noStore(res).json({ ok: true, message: msgJson(had), duplicate: true });
      throw e;
    }
    const m = S.msg.get(id);
    deliver(ctx, mm.c, m);
    noStore(res).json({ ok: true, message: msgJson(m) });
  });

  function ownMessage(ctx, res, id) {
    const m = S.msg.get(Number(id));
    const mm = m && S.activeMember.get(m.conv_id, ctx.me.id);
    if (!m || !mm || m.id <= mm.from_id) { res.status(404).json({ ok: false, message: 'Message not found.' }); return null; }
    return { m, mm, c: S.conv.get(m.conv_id) };
  }
  const within = (at, mins) => !mins || (Date.now() - Date.parse(at)) <= mins * 60000;

  app.patch(api('/messages/:id'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const x = ownMessage(ctx, res, req.params.id); if (!x) return;
    if (x.m.sender_id !== ctx.me.id) return res.status(403).json({ ok: false, message: 'You can only edit your own messages.' });
    if (x.m.deleted_at || x.m.kind === 'system') return res.status(400).json({ ok: false, message: 'This message cannot be edited.' });
    if (!within(x.m.created_at, ctx.s.editWindowMins)) return res.status(403).json({ ok: false, message: 'Messages can be edited for ' + ctx.s.editWindowMins + ' minutes after sending.' });
    const body = String((req.body || {}).body || '').replace(/\r\n/g, '\n').trim();
    if (!body && !x.m.file_id) return res.status(400).json({ ok: false, message: 'A message cannot be edited to nothing. Delete it instead.' });
    if (body.length > MAX_BODY) return res.status(400).json({ ok: false, message: 'A message can be up to ' + MAX_BODY + ' characters.' });
    S.editMsg.run(body || null, now(), x.m.id);
    sendMessage(x.m.conv_id, 'message-updated', S.msg.get(x.m.id));
    noStore(res).json({ ok: true, message: forViewer(msgJson(S.msg.get(x.m.id)), x.mm.from_id) });
  });

  /* ?for=me hides it from me alone; otherwise it is deleted for everyone —
     by its sender within the window, or by a group's owner or admin. */
  app.delete(api('/messages/:id'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const x = ownMessage(ctx, res, req.params.id); if (!x) return;
    if (req.query.for === 'me') {
      S.hide.run(ctx.me.id, x.m.id);
      send([ctx.me.id], 'message-hidden', { id: x.m.id, conv: x.m.conv_id });
      return noStore(res).json({ ok: true });
    }
    if (x.m.deleted_at) return noStore(res).json({ ok: true });
    const mine = x.m.sender_id === ctx.me.id;
    const moderator = x.c.kind !== 'direct' && (x.mm.role === 'owner' || x.mm.role === 'admin');
    if (x.m.kind === 'system') return res.status(400).json({ ok: false, message: 'Group notices cannot be deleted.' });
    if (!(mine && within(x.m.created_at, ctx.s.deleteWindowMins)) && !moderator)
      return res.status(403).json({ ok: false, message: mine ? 'Messages can be deleted for everyone for ' + ctx.s.deleteWindowMins + ' minutes after sending. You can still delete it for yourself.' : 'You can only delete your own messages for everyone.' });
    S.delMsg.run(now(), ctx.me.id, x.m.id);
    // A file nobody can reach any more leaves the server with its message.
    if (x.m.file_id && !db.prepare('SELECT 1 FROM messages WHERE file_id = ? AND deleted_at IS NULL LIMIT 1').get(x.m.file_id))
      db.prepare('DELETE FROM files WHERE id = ?').run(x.m.file_id);
    sendMessage(x.m.conv_id, 'message-updated', S.msg.get(x.m.id));
    noStore(res).json({ ok: true, message: msgJson(S.msg.get(x.m.id)) });
  });

  app.post(api('/messages/:id/forward'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const x = ownMessage(ctx, res, req.params.id); if (!x) return;
    if (x.m.deleted_at || x.m.kind === 'system') return res.status(400).json({ ok: false, message: 'This message cannot be forwarded.' });
    const targets = [...new Set(((req.body || {}).conversationIds || []).map(String))].slice(0, 20);
    if (!targets.length) return res.status(400).json({ ok: false, message: 'Choose where to forward it.' });
    const ok = [];
    for (const t of targets) {
      const c = S.conv.get(t), m = c && S.activeMember.get(t, ctx.me.id);
      if (!c || !m) continue;                       // not mine: skipped, never revealed
      const at = now();
      const r = S.insMsg.run(t, ctx.me.id, null, x.m.kind, x.m.body, null, 1, x.m.file_id, at);
      const id = Number(r.lastInsertRowid);
      S.touchConv.run(at, id, t); S.setRead.run(id, id, t, ctx.me.id);
      deliver(ctx, c, S.msg.get(id));
      ok.push(t);
    }
    if (!ok.length) return res.status(404).json({ ok: false, message: 'None of those conversations are yours.' });
    noStore(res).json({ ok: true, forwardedTo: ok });
  });

  app.post(api('/conversations/:id/read'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    const upTo = Math.min(Number((req.body || {}).upTo) || 0, mm.c.last_msg_id);
    if (upTo > mm.m.read_id) {
      S.setRead.run(upTo, upTo, mm.c.id, ctx.me.id);
      const m = S.activeMember.get(mm.c.id, ctx.me.id);
      send(memberIds(mm.c.id), 'receipt', { conv: mm.c.id, member: ctx.me.id, readId: m.read_id, deliveredId: m.delivered_id });
    }
    noStore(res).json({ ok: true });
  });

  app.post(api('/delivered'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const upTo = (req.body || {}).upTo || {};
    Object.keys(upTo).slice(0, 200).forEach((convId) => {
      const c = S.conv.get(convId), m = c && S.activeMember.get(convId, ctx.me.id);
      const v = Math.min(Number(upTo[convId]) || 0, c ? c.last_msg_id : 0);
      if (!m || v <= m.delivered_id) return;
      S.setDelivered.run(v, convId, ctx.me.id);
      send(memberIds(convId), 'receipt', { conv: convId, member: ctx.me.id, deliveredId: v, readId: m.read_id });
    });
    noStore(res).json({ ok: true });
  });

  const typingAt = new Map();
  app.post(api('/conversations/:id/typing'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const mm = membership(ctx, res, req.params.id); if (!mm) return;
    const k = mm.c.id + '|' + ctx.me.id;
    if (Date.now() - (typingAt.get(k) || 0) > 2500) {
      typingAt.set(k, Date.now());
      send(memberIds(mm.c.id).filter((x) => x !== ctx.me.id), 'typing', { conv: mm.c.id, member: ctx.me.id });
    }
    noStore(res).json({ ok: true });
  });

  app.get(api('/files/:id'), (req, res) => {   // an <img> cannot send the API key: the session is the key
    const ctx = context(req, res); if (!ctx) return;
    const id = String(req.params.id);
    if (!S.fileAccess.get(ctx.me.id, id)) return res.status(404).json({ ok: false, message: 'File not found.' });
    const f = S.fileData.get(id);
    if (!f) return res.status(404).json({ ok: false, message: 'File not found.' });
    const inline = INLINE_TYPES.has(f.mime) && req.query.download !== '1';
    res.set({ 'Content-Type': f.mime, 'Content-Length': String(f.size), 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; sandbox",
      'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="' + f.name.replace(/[^\x20-\x7e]/g, '_') + '"; filename*=UTF-8\'\'' + encodeURIComponent(f.name) });
    res.end(Buffer.from(f.data));
  });

  app.get(api('/search'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const text = String(req.query.q || '').trim().slice(0, 100);
    if (text.length < 2) return noStore(res).json({ ok: true, results: [] });
    const like = '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const conv = String(req.query.conv || '');
    noStore(res).json({ ok: true, results: S.search.all(ctx.me.id, like, like, conv, conv, ctx.me.id).map((r) => forViewer(msgJson(r), r.viewer_from)) });
  });

  /* Which members of a group have received and read a message. */
  app.get(api('/messages/:id/receipts'), checkApiKey, (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    const x = ownMessage(ctx, res, req.params.id); if (!x) return;
    const list = S.members.all(x.m.conv_id).filter((m) => m.member_id !== x.m.sender_id)
      .map((m) => ({ id: m.member_id, name: nameOf(ctx.P, m.member_id), read: m.read_id >= x.m.id, delivered: m.delivered_id >= x.m.id }));
    noStore(res).json({ ok: true, receipts: list });
  });

  /* ---------------------------------------------------- the stream */
  app.get(api('/stream'), (req, res) => {
    const ctx = context(req, res); if (!ctx) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    const id = ctx.me.id;
    const wasOnline = online(id);
    if (!streams.has(id)) streams.set(id, new Set());
    streams.get(id).add(res);
    clearTimeout(offlineTimers.get(id)); offlineTimers.delete(id);
    res.write('event: hello\ndata: ' + JSON.stringify({ me: id, at: now() }) + '\n\n');
    if (!wasOnline) announcePresence(id);
    const beat = setInterval(() => { try { res.write(': beat\n\n'); } catch (e) {} }, 25000);
    const stop = () => {
      clearInterval(beat);
      const set = streams.get(id); if (!set || !set.delete(res)) return;
      if (set.size) return;
      S.seen.run(id, now());
      // A reload is not going offline: wait a moment before saying so.
      offlineTimers.set(id, setTimeout(() => {
        offlineTimers.delete(id);
        if (online(id)) return;
        announcePresence(id);
        offlineHooks.forEach((f) => { try { f(id); } catch (e) { if (log) log('chat offline hook: ' + e.message); } });
      }, 4000));
    };
    req.on('close', stop); req.on('error', stop);
  });

  /* ------------------------------------------------ administration */
  app.get(api('/admin/settings'), checkApiKey, (req, res) => {
    const ctx = context(req, res, { adminOnly: true }); if (!ctx) return;
    const roles = [...new Set(ctx.P.team.map((t) => String(t.role || '')).filter(Boolean))].sort();
    const members = ctx.P.team.filter(isActive).map((t) => ({ id: t.id, name: t.name || '', role: t.role || '', branch: t.branch || '',
      hasAccount: !!ctx.P.accountOf(t), canChat: eligible(t, ctx.P, ctx.s) }));
    noStore(res).json({ ok: true, settings: ctx.s, roles, members, types: Object.keys(ALLOWED_TYPES) });
  });
  app.put(api('/admin/settings'), checkApiKey, (req, res) => {
    const ctx = context(req, res, { adminOnly: true }); if (!ctx) return;
    const next = cleanSettings(req.body || {}, ctx.s);
    S.putSetting.run('chat', JSON.stringify(next));
    const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(ctx.s[k]));
    if (changed.length) S.adminLog.run(now(), (ctx.me && ctx.me.id) || ctx.user.email, 'settings', changed.map((k) => k + ' → ' + JSON.stringify(next[k])).join('; ').slice(0, 2000));
    // Anyone whose access just changed finds out at their next request; tell open pages to ask.
    send([...streams.keys()], 'policy', { at: now() });
    noStore(res).json({ ok: true, settings: next });
  });
  /* Usage, never content: how many, how often, how much space. */
  app.get(api('/admin/usage'), checkApiKey, (req, res) => {
    const ctx = context(req, res, { adminOnly: true }); if (!ctx) return;
    const one = (sql, ...a) => db.prepare(sql).get(...a);
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const days = db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM messages WHERE kind <> 'system' AND created_at >= ?
      GROUP BY day ORDER BY day`).all(new Date(Date.now() - 14 * 86400000).toISOString());
    const senders = db.prepare(`SELECT sender_id, COUNT(*) AS n FROM messages WHERE kind <> 'system' AND created_at >= ? GROUP BY sender_id ORDER BY n DESC LIMIT 10`).all(since)
      .map((r) => ({ id: r.sender_id, name: nameOf(ctx.P, r.sender_id), messages: r.n }));
    noStore(res).json({ ok: true, usage: {
      conversations: one(`SELECT COUNT(*) AS n FROM conversations WHERE kind = 'direct'`).n,
      groups: one(`SELECT COUNT(*) AS n FROM conversations WHERE kind = 'group'`).n,
      messages: one(`SELECT COUNT(*) AS n FROM messages WHERE kind <> 'system'`).n,
      messages7d: one(`SELECT COUNT(*) AS n FROM messages WHERE kind <> 'system' AND created_at >= ?`, since).n,
      activeSenders7d: one(`SELECT COUNT(DISTINCT sender_id) AS n FROM messages WHERE kind <> 'system' AND created_at >= ?`, since).n,
      files: one('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files'),
      onlineNow: [...streams.values()].filter((x) => x.size).length,
      perDay: days, topSenders7d: senders,
    }, log: db.prepare('SELECT at, by, action, detail FROM admin_log ORDER BY id DESC LIMIT 30').all()
      .map((r) => Object.assign(r, { byName: ctx.P.byId.get(r.by) ? ctx.P.byId.get(r.by).name : r.by })) });
  });

  if (log) log('Chat: ' + file);
  /* What the calls module (calls.js) builds on: the same people, the same
     rules, the same stream and the same conversations. */
  return { db, streams, S, send, online, context, directoryOf, eligible, people, settings, convJson, peopleFor, memberIds, nameOf,
    systemMessage, membership, rid, now, isActive, meExtras, offlineHooks, msgJson, presenceOf, personJson };
}

module.exports = { mountChat };
