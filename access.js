/* =====================================================================
   RECORD-LEVEL ACCESS, ENFORCED BY THE SERVER (critical fix 16-11-2026)

   Until now the server handed every store, whole, to anybody signed in,
   and the role, scope and reporting hierarchy were applied only by the
   page — so whoever asked the API directly read every client in the
   firm, and could write any record. This module applies the same rules
   the page has always applied (index.html: visibleRecords, the record
   doors, can()), here, on every read and every write:

     · reads of the record stores return only the rows the person's
       scope reaches — own, team (the reporting tree), branch, all — plus
       an Operations person's branch;
     · a write may change only rows that person can see, with a write
       permission on the module; adding needs Create; a soft delete needs
       Delete and, for somebody whose deletes go to a manager, that
       manager's approval; anything else in the save is dropped, reported
       back, and left exactly as it was;
     · nobody raises their own role, scope, permissions, branch,
       departments or reporting line; only user managers and HR change
       somebody else's;
     · the role and module-access settings change only for those who may
       manage them.

   An Admin, an account with scope "all", and a signed-in admin account
   with no team member are not narrowed. Nothing is ever deleted here;
   rows somebody cannot see are kept untouched by their saves.

   CRM_RECORD_SCOPE=off switches all of it off (the old behaviour), for an
   emergency, without a deploy.
   ===================================================================== */
'use strict';

const ADMIN_ROLE = 'Admin';
const OPS_MODULES = ['LMS', 'CMS', 'RMS', 'DST', 'Queries', 'Recommendations', 'Meetings', 'Calls', 'Business', 'Transactions', 'Projects'];
/* Operational work only (18-11-2026): approving, assigning and reassigning
   are not part of it — those stay with the person's own permissions, so
   Operations never gains approval rights or moves a client off its RM. */
const OPS_ACTIONS = ['view', 'create', 'edit', 'delete', 'import', 'export', 'download', 'upload', 'changeStage', 'changeStatus', 'bulkUpdate'];
/* Who a record belongs to, and the money mapped through it. Operations
   working a record only through its branch leaves these as they are,
   unless their own permissions hold Reassign, or nobody is mapped yet. */
const OPS_KEEP = { clients: ['rmName', 'branch'], leads: ['assignedTo', 'branch'] };
const OPS_KEEP_RE = /commission|payout|brokerage|incentive/i;
const WRITE_ACTIONS = ['edit', 'changeStage', 'changeStatus', 'assign', 'reassign', 'approve', 'bulkUpdate', 'create'];
const PERM_DEFAULT_ON = { changeStage: 1 };
const QUIET = new Set(['_mt', 'updatedAt', 'updatedBy', 'modifiedAt', 'modifiedBy']);
/* The records a module's permissions govern directly. Everything hung off
   them (links, tasks, meetings, calls, communications…) is governed by
   scope: in your scope, yours to work. */
const PRIMARY = new Set(['leads', 'clients', 'reviews']);
/* The stores a client's Relationship Member and Operations Member see through that client. */
const CLIENT_MAPPED = new Set(['clients', 'reviews', 'businessEntries', 'transactions', 'platformHoldings', 'platformSips',
  'communications', 'recordNotes', 'docSubmissions', 'docLinks']);

const TASK_F = ['assignTo', 'createdBy'], MEET_F = ['assignTo', 'createdBy'], TXN_F = ['rmName', 'createdBy'],
  ALLOC_F = ['createdBy', 'assignTo'], CALL_F = ['loggedBy', 'createdBy'];

function make(opts) {
  const storeText = opts.storeText;          // key -> JSON text
  const parseCache = new Map();
  /* SPEED AT THE LIVE FIRM'S SIZE (04-12-2026). Each parse of a store gets a generation number, so what is
     worked out from a store (the lookups, a person's clients, the audit lines they may not see) is kept
     until that store changes, instead of being worked out again for each of the 1,100 stores one page
     load reads — that alone was 6 of the 10 seconds a non-admin's load cost the server. */
  let parseGen = 0;
  const NONE = Object.freeze([]);
  function list(key) {
    const t = storeText(key);
    if (t === undefined) return NONE;
    const c = parseCache.get(key);
    if (c && c.t === t) return c.v;
    let v; try { v = JSON.parse(t); } catch (e) { v = null; }
    parseCache.set(key, { t, v, g: ++parseGen });
    return v;
  }
  /* The generation of a store as it stands now (0: there is no such store). */
  function genOf(key) { list(key); const c = parseCache.get(key); return c && c.t === storeText(key) ? c.g : 0; }
  const arr = (key) => { const v = list(key); return Array.isArray(v) ? v : NONE; };
  const obj = (key) => { const v = list(key); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; };
  const off = () => String(process.env.CRM_RECORD_SCOPE || '').toLowerCase() === 'off';

  /* ---- who is asking --------------------------------------------------- */
  function memberOf(user) {
    if (!user) return null;
    const team = arr('team');
    const want = String(user.email || '').trim().toLowerCase();
    const live = team.filter((t) => t && !t.deletedAt);
    /* The official (sign-in) address first; a personal address only when it is one person's (as the page binds). */
    const personal = want ? live.filter((t) => String(t.personalEmail || '').trim().toLowerCase() === want) : [];
    return team.find((t) => t && t.id === user.member_id)
      || (want && live.find((t) => String(t.email || '').trim().toLowerCase() === want))
      || (personal.length === 1 ? personal[0] : null) || null;
  }
  function setting(key, def) {
    const s = obj('settings')[key];
    const v = s && s.value;
    return v === undefined || v === null || v === '' ? def : v;
  }
  function deptNames(m) {
    const all = (obj('config').departments) || [];
    const ids = Array.isArray(m.departments) ? m.departments : [];
    const names = ids.map((id) => (all.find((d) => d && d.id === id) || {}).name).filter(Boolean);
    if (!names.length && m.department) names.push(m.department);
    return names.map((n) => String(n).trim().toLowerCase());
  }
  function isOps(m) {
    if (!m || m.role === ADMIN_ROLE || !m.branch) return false;
    const sw = setting('access.opsBranchWide', true);
    if (sw === false || sw === 'false') return false;
    const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').map((w) => w.replace(/s$/, '')).join(' ');
    const want = String(setting('access.opsDepartments', 'Operations')).split(',').map(norm).filter(Boolean);
    return deptNames(m).some((n) => { const d = norm(n); return want.some((w) => d === w || (' ' + d + ' ').indexOf(' ' + w + ' ') >= 0); });
  }
  function descendants(id) {
    const team = arr('team');
    const out = new Set(), seen = new Set([id]), queue = team.filter((t) => t && t.parentUserId === id);
    while (queue.length) {
      const u = queue.shift();
      if (!u || seen.has(u.id)) continue;
      seen.add(u.id); out.add(u.id);
      team.forEach((t) => { if (t && t.parentUserId === u.id) queue.push(t); });
    }
    return out;
  }
  /* An account's scope may be several at once (01-12-2026): "team,branch" — own always, plus the team,
     plus the branch. "all" is everything. One scope reads as it always did. */
  const SCOPE_KEYS = ['own', 'team', 'branch', 'all'];
  function scopeParts(sc) {
    const p = String(sc || 'own').split(',').map((x) => x.trim()).filter((x) => SCOPE_KEYS.indexOf(x) >= 0);
    if (p.indexOf('all') >= 0) return ['all'];
    const rest = p.filter((x) => x !== 'own');
    return rest.length ? rest : ['own'];
  }
  /* Who is asking, worked out once per request (the same user object) and per version of what it is
     worked out from — not once for every store the request reads. */
  const viewerMemo = new WeakMap();
  function viewer(user) {
    if (user && typeof user === 'object') {
      const stamp = [genOf('team'), genOf('settings'), genOf('config'), genOf('dataAccess'), off(), user.member_id, user.email, user.role].join('|');
      const c = viewerMemo.get(user);
      if (c && c.stamp === stamp) return c.v;
      const v = viewerNow(user);
      viewerMemo.set(user, { stamp, v });
      return v;
    }
    return viewerNow(user);
  }
  /* Everything about a viewer that decides what they are sent — two people with the same are sent the same. */
  function viewerSig(v) {
    if (v.full) return 'full';
    if (v.none) return 'none';
    if (!v.sig) {
      const fl = ['manageUsers', 'managePermissions'].map((f) => (flag(v, f) ? 1 : 0)).concat(['admin', 'staff'].map((g) => (hrGrant(v, g) ? 1 : 0)));
      v.sig = [v.m.id, v.branch, v.branchScope ? 1 : 0, v.national ? 1 : 0, v.ops ? 1 : 0, fl.join(''), Array.from(v.mine).sort().join(','), Array.from(v.opsMine || []).sort().join(','),
        Array.from(v.granted || []).sort().join(',')].join('|');
    }
    return v.sig;
  }
  /* NATIONAL (11-12-2026): a person whose branch is "National" works across the firm — every branch's
     records, whatever their scope, in every module they hold. Their module permissions still apply. */
  const isNational = (b) => /^\s*national\s*$/i.test(String(b || ''));
  function viewerNow(user) {
    const m = memberOf(user);
    if (off()) return { full: true, user, m };
    if (!m) return user && user.role === 'admin' ? { full: true, user, m: null } : { none: true, user, m: null };
    const parts = scopeParts(m.scope);
    if (m.role === ADMIN_ROLE || parts.indexOf('all') >= 0) return { full: true, user, m };
    const team = parts.indexOf('team') >= 0, branchScope = parts.indexOf('branch') >= 0;
    const mine = new Set([m.id]);
    if (team) descendants(m.id).forEach((x) => mine.add(x));
    return { user, m, scope: parts.join(','), team, branchScope, branch: m.branch || '', national: isNational(m.branch), ops: isOps(m), mine,
      opsMine: new Set([m.id].concat(team ? Array.from(descendants(m.id)) : [])), granted: grantedTo(m.id, mine) };
  }
  /* TEAM MEMBER DATA ACCESS & VISIBILITY (22-12-2026, Setup › Users, public/data-access.js). An administrator
     (or whoever manages users or permissions) grants a person sight of chosen colleagues' DJT and
     performance data, and takes it away again. Rows: {viewerId, memberIds[]}. Read-only: what a grant
     opens is sent to the person to read (seesRead) — every write is still judged by their own scope. */
  const GRANT_READ = new Set(['leads', 'clients', 'reviews', 'tasks', 'meetings', 'callEntries', 'businessEntries', 'transactions',
    'platformHoldings', 'platformSips', 'queries', 'recommendations', 'hrLearning', 'sdcResults', 'projects']);
  function grantedTo(id, mine) {
    const out = new Set();
    arr('dataAccess').forEach((g) => {
      if (!g || g.deletedAt || g.viewerId !== id || !Array.isArray(g.memberIds)) return;
      g.memberIds.forEach((x) => { if (x && x !== id && !(mine && mine.has(x))) out.add(String(x)); });
    });
    return out;
  }
  function seesRead(v, key, r, L) {
    if (sees(v, key, r, L)) return true;
    if (!v.granted || !v.granted.size || !r || !GRANT_READ.has(key)) return false;
    const rule = RULES[key];
    if (v.granted.has(rule.owner(r, L))) return true;
    return !!(rule.people && rule.people(r, L).some((p) => p && v.granted.has(p)));
  }
  const mayGrant = (v) => flag(v, 'manageUsers') || flag(v, 'managePermissions');
  function moduleOpen(v, mod) {
    const roles = ((obj('config').moduleRoles) || {})[mod];
    return !Array.isArray(roles) || !roles.length || roles.indexOf(v.m.role) >= 0;
  }
  function permHas(m, mod, a) {
    const ticked = !!(m.perms && m.perms[mod] && m.perms[mod][a]);
    if (!PERM_DEFAULT_ON[a]) return ticked;
    return !(m.permsOff && m.permsOff[mod] && m.permsOff[mod][a]);
  }
  function can(v, mod, a) {
    if (v.full) return true;
    if (!v.m) return false;
    if (OPS_MODULES.indexOf(mod) >= 0 && OPS_ACTIONS.indexOf(a) >= 0 && v.ops) return true;
    if (!moduleOpen(v, mod)) return false;
    return permHas(v.m, mod, a);
  }
  const mayWrite = (v, mod) => WRITE_ACTIONS.some((a) => can(v, mod, a));
  const flag = (v, f) => v.full || !!(v.m && v.m.adminFlags && v.m.adminFlags[f]);
  const hrGrant = (v, g) => v.full || !!(v.m && v.m.hrAccess && v.m.hrAccess[g]);

  /* ---- whose a row is: the page's own rules, record type by record type */
  let lookCache = null;
  function lookups() {
    const c = arr('clients'), l = arr('leads'), t = arr('team');
    if (lookCache && lookCache.c === c && lookCache.l === l && lookCache.t === t) return lookCache.L;
    const byId = (list) => { const mp = new Map(); list.forEach((r) => { if (r && r.id) mp.set(r.id, r); }); return mp; };
    const L = { clients: byId(c), leads: byId(l), team: byId(t), memo: new Map() };   // memo: per-viewer results, gone with these lists
    lookCache = { c, l, t, L };
    return L;
  }
  /* the main task's current Assign To, by id — worked out once per version of the task list */
  function parentHolder(id, L) {
    const k = 'taskHolder|' + genOf('tasks');
    let m = L.memo.get(k);
    if (!m) {
      L.memo.forEach((_, x) => { if (x.indexOf('taskHolder|') === 0) L.memo.delete(x); });
      m = new Map(); arr('tasks').forEach((t) => { if (t && t.id && !t.parentTaskId && !t.deletedAt) m.set(t.id, t.assignTo || ''); });
      L.memo.set(k, m);
    }
    return m.get(id) || '';
  }
  /* the projects, by id — worked out once per version of the project list */
  function projectById(id, L) {
    const k = 'projectsById|' + genOf('projects');
    let m = L.memo.get(k);
    if (!m) {
      L.memo.forEach((_, x) => { if (x.indexOf('projectsById|') === 0) L.memo.delete(x); });
      m = new Map(); arr('projects').forEach((p) => { if (p && p.id) m.set(p.id, p); });
      L.memo.set(k, m);
    }
    return m.get(id) || null;
  }
  function projectMembers(p, L) {
    if (!p) return [];
    const mm = p.members || {}, out = [p.owner, p.assignTo];
    if (mm.mode === 'national') L.team.forEach((t, id) => { if (t && !t.deletedAt) out.push(id); });
    else if (mm.mode === 'branch') L.team.forEach((t, id) => { if (t && !t.deletedAt && (t.branch || '') === (mm.branch || '')) out.push(id); });
    else if (Array.isArray(mm.ids)) mm.ids.forEach((x) => out.push(x));
    return out.filter(Boolean);
  }
  function listOwner(r, f, L) {
    for (const k of f) if (r && r[k]) return r[k];
    const c = r && r.clientId ? L.clients.get(r.clientId) : null; if (c && c.rmName) return c.rmName;
    const l = r && r.leadId ? L.leads.get(r.leadId) : null; if (l && l.assignedTo) return l.assignedTo;
    return '';
  }
  function listBranch(r, f, L) {
    const c = r && r.clientId ? L.clients.get(r.clientId) : null; if (c && c.branch) return c.branch;
    const l = r && r.leadId ? L.leads.get(r.leadId) : null; if (l && l.branch) return l.branch;
    if (r && r.branch) return r.branch;
    const t = L.team.get(listOwner(r, f, L)); return (t && t.branch) || '';
  }
  const viaRecord = (r, L) => {
    const cid = r.clientId || (r.recordModule === 'CMS' ? r.recordId : null);
    const lid = r.leadId || (r.recordModule === 'LMS' ? r.recordId : null);
    return { c: cid ? L.clients.get(cid) : null, l: lid ? L.leads.get(lid) : null };
  };
  const RULES = {
    leads: { mod: 'LMS', owner: (r) => r.assignedTo, branch: (r) => r.branch },
    clients: { mod: 'CMS', owner: (r) => r.rmName, branch: (r) => r.branch },
    reviews: { mod: 'RMS', owner: (r, L) => r.assignTo || (L.clients.get(r.clientId) || {}).rmName, branch: (r, L) => r.branch || (L.clients.get(r.clientId) || {}).branch },
    tasks: { mod: 'DST', owner: (r, L) => listOwner(r, TASK_F, L), branch: (r, L) => listBranch(r, TASK_F, L),
      /* 05-12-2026: whoever holds the main task now sees and works its sub-tasks — a sub-task kept the
         Assign To its main task had when it was made, so a reassigned task's sub-tasks stayed out of
         the new holder's reach. */
      /* 22-12-2026: a task (or sub-task) waiting for somebody to approve it is theirs to read and to take */
      people: (r, L) => [r.assignTo, r.createdBy, r.assignedBy, r.originalAssignee, r.completedBy, r.parentTaskId ? parentHolder(r.parentTaskId, L) : '',
        r.pendingAssign && r.pendingAssign.to, r.lastRejection && r.lastRejection.by]
        .concat(...(r.assignHistory || []).map((h) => [h.by, h.from, h.to])) },
    /* Task Approvals (22-12-2026, public/task-approvals.js): a request is its recipient's, by their scope
       (team, branch), and always the assigner's and the recipient's own. */
    taskApprovals: { mod: 'DST', owner: (r) => r.to, branch: (r, L) => r.branch || ((L.team.get(r.to) || {}).branch) || '', people: (r) => [r.from, r.to, r.decidedBy] },
    /* (01-01-2027) whoever raised a query and its Approval Manager(s) reach it too (qms-approval.js) */
    queries: { mod: 'Queries', owner: (r, L) => r.assignTo || (L.clients.get(r.clientId) || {}).rmName, branch: (r, L) => r.branch || (L.clients.get(r.clientId) || {}).branch,
      people: (r) => [r.createdBy, r.assignedBy].concat(r.approval && Array.isArray(r.approval.approverIds) ? r.approval.approverIds : []) },
    recommendations: { mod: 'Recommendations', owner: (r, L) => listOwner(r, ALLOC_F, L), branch: (r, L) => listBranch(r, ALLOC_F, L) },
    /* (10-12-2026) Every BOSS person attending a meeting — mapped from their registered email onto
       attendeesInternal, or named at RMS Mode of Meeting (withTeam) — sees it too: it is on their DWT and DJT. */
    meetings: { mod: 'Meetings', owner: (r, L) => listOwner(r, MEET_F, L), branch: (r, L) => listBranch(r, MEET_F, L),
      people: (r) => [].concat(Array.isArray(r.attendeesInternal) ? r.attendeesInternal : [], Array.isArray(r.withTeam) ? r.withTeam : []) },
    callEntries: { mod: 'Calls', owner: (r) => r.loggedBy, branch: (r, L) => listBranch(r, CALL_F, L) },
    businessEntries: { mod: 'Business', owner: (r, L) => { const c = L.clients.get(r.clientId); if (c) return c.rmName; const l = L.leads.get(r.leadId); return l ? l.assignedTo : r.createdBy; },
      branch: (r, L) => { const c = L.clients.get(r.clientId); if (c) return c.branch || ''; const l = L.leads.get(r.leadId); return (l && l.branch) || ''; } },
    transactions: { mod: 'Transactions', owner: (r, L) => listOwner(r, TXN_F, L), branch: (r, L) => listBranch(r, TXN_F, L) },
    platformHoldings: { mod: 'Transactions', owner: (r, L) => (L.clients.get(r.clientId) || {}).rmName || r.importedBy, branch: (r, L) => (L.clients.get(r.clientId) || {}).branch || r.branch },
    /* CMS › Insurance policy register (12-12-2026, public/cms-audit.js): by its client's own scope. */
    insurancePolicies: { mod: 'CMS', owner: (r, L) => (L.clients.get(r.clientId) || {}).rmName || r.createdBy, branch: (r, L) => (L.clients.get(r.clientId) || {}).branch || r.branch || '', people: (r) => [r.createdBy] },
    platformSips: { mod: 'Transactions', owner: (r, L) => (L.clients.get(r.clientId) || {}).rmName || r.importedBy, branch: (r, L) => (L.clients.get(r.clientId) || {}).branch || r.branch },
    /* 31-12-2026 (public/project-dashboard.js): a project's members see it — National: everybody; Branch: that
       branch's people; Individuals: those picked — and its owner and Assign to, always. */
    projects: { mod: 'Projects', owner: (r) => r.owner, branch: (r) => r.branch, people: (r, L) => projectMembers(r, L) },
    /* the project dashboard's cells: by their project — its owner, branch and members — and whoever filled them */
    projectTracking: { mod: 'Projects', owner: (r, L) => (projectById(r.projectId, L) || {}).owner, branch: (r, L) => (projectById(r.projectId, L) || {}).branch || '',
      people: (r, L) => projectMembers(projectById(r.projectId, L), L).concat([r.by, r.createdBy]) },
    /* Compliance Center tasks (31-12-2026, public/compliance-center.js): whoever a task is assigned to, by their
       scope (team, branch); always its assignee, its reviewer and whoever raised it. */
    complianceTasks: { mod: 'Compliance', owner: (r) => r.assignTo, branch: (r, L) => r.branch || ((L.team.get(r.assignTo) || {}).branch) || '',
      people: (r) => [r.assignTo, r.reviewer, r.createdBy] },
    communications: { mod: 'CMS', owner: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.rmName) || (x.l && x.l.assignedTo) || r.by; },
      branch: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.branch) || (x.l && x.l.branch) || r.branch; }, people: (r) => [r.by] },
    /* Skill Development Center assignment results (01-12-2026): each person's own, their team's
       or branch's by their scope — never another learner's. Written only by the server. */
    sdcResults: { mod: 'Team', owner: (r) => r.userId, branch: (r) => r.branch || '' },
    /* Learning & Growth shared at punch-out (04-12-2026): each person's own, their team's or branch's by
       their scope. Added by the person themselves (their own record); never changed (server.js learningGuard). */
    hrLearning: { mod: 'Team', owner: (r) => r.userId, branch: (r) => r.branch || '' },
    /* Late-arrival notices (26-12-2026, server.js lateArrivalAlerts): each person's own, their team's or branch's
       by their scope. Written only by the server. */
    hrLateAlerts: { mod: 'Team', owner: (r) => r.userId, branch: (r) => r.branch || '' },
    /* Proposals saved from Resources › Calculator (17-12-2026, public/resources.js): by the client's or lead's
       own scope when made for one, and always to whoever made it; one made for a person not in BOSS is its
       maker's (their team's and branch's by scope). */
    proposals: { mod: 'CMS', owner: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.rmName) || (x.l && x.l.assignedTo) || r.createdBy; },
      branch: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.branch) || (x.l && x.l.branch) || r.branch || ''; }, people: (r) => [r.createdBy] },
    /* Funds and SIPs mapped to a client's goals (22-12-2026, public/goal-mapping.js): by the client's own scope. */
    /* editDelete (24-12-2026): unmapping a fund or SIP from a goal marks its mapping row deleted. That is an edit of
       the client's goals, not the deletion of a record: it needs CMS Edit, never Delete permission or the reporting
       manager's delete approval. With that approval asked of it, an unmap said "a delete needs your reporting
       manager's approval" and no request was ever raised — the goal window has no way to ask for one. */
    goalMappings: { mod: 'CMS', editDelete: true, owner: (r, L) => (L.clients.get(r.clientId) || {}).rmName || r.by, branch: (r, L) => (L.clients.get(r.clientId) || {}).branch || '', people: (r) => [r.by] },
    /* Previous review data uploaded on the review page (09-12-2026): by the client's own scope (a family's
       rows are kept under its head), and always to whoever uploaded them. */
    reviewHistory: { mod: 'CMS', owner: (r, L) => (L.clients.get(r.clientId) || {}).rmName || r.by, branch: (r, L) => (L.clients.get(r.clientId) || {}).branch || '', people: (r) => [r.by] },
    /* Notes on a client, lead or review page (record-notes.js, 01-12-2026): by the client's or lead's own scope. */
    recordNotes: { mod: 'CMS', owner: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.rmName) || (x.l && x.l.assignedTo) || r.by; },
      branch: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.branch) || (x.l && x.l.branch) || ''; }, people: (r) => [r.by] },
    docSubmissions: { mod: 'CMS', owner: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.rmName) || (x.l && x.l.assignedTo) || r.createdBy || r.by; },
      branch: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.branch) || (x.l && x.l.branch) || ''; }, people: (r) => [r.createdBy, r.by, r.sentBy] },
    docLinks: { mod: 'CMS', owner: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.rmName) || (x.l && x.l.assignedTo) || r.createdBy || r.by; },
      branch: (r, L) => { const x = viaRecord(r, L); return (x.c && x.c.branch) || (x.l && x.l.branch) || ''; }, people: (r) => [r.createdBy, r.by, r.sentBy] },
  };
  function sees(v, key, r, L) {
    if (v.full) return true;
    if (v.none || !r) return false;
    const rule = RULES[key];
    if (!rule) return true;
    if (v.national) return true;                    // every branch's records (isNational)
    const owner = rule.owner(r, L), branch = rule.branch(r, L);
      if (rule.people && rule.people(r, L).some((p) => p && v.mine.has(p))) return true;
      /* A client can name a Relationship Member and an Operations Member as well as its RM
         (the page's clientOwners): they, and their managers, see the client and what hangs off it. */
      if (CLIENT_MAPPED.has(key)) {
        const cl = key === 'clients' ? r : (r.clientId ? L.clients.get(r.clientId) : (r.recordModule === 'CMS' && r.recordId ? L.clients.get(r.recordId) : null));
        if (cl && [cl.relationshipMember, cl.operationsMember].some((p) => p && v.mine.has(p))) return true;
      }
    /* Operations first: its rule takes in everything the branch scope does,
       plus records whose own branch is blank but whose client is the branch's. */
    if (v.ops) {
      if (v.opsMine.has(owner) || branch === v.branch) return true;
      const c = r.clientId ? L.clients.get(r.clientId) : (r.recordModule === 'CMS' && r.recordId ? L.clients.get(r.recordId) : null);
      if (c && c.branch) return c.branch === v.branch;
      const l = r.leadId ? L.leads.get(r.leadId) : null;
      return !!(l && l.branch === v.branch);
    }
    /* own always (v.mine holds them), the team when team is a scope, the branch when branch is — added up */
    if (v.branchScope && branch === v.branch) return true;
    return v.mine.has(owner);
  }

  /* Seen only because this person is Operations of the record's branch —
     not their own, their team's, or their branch scope's. */
  function opsOnly(v, key, r, L) {
    if (!v.ops) return false;
    return !sees(Object.assign({}, v, { ops: false }), key, Object.assign({}, r, { deletedAt: null }), L);
  }

  /* ---- reads ------------------------------------------------------------ */
  const TEAM_PRIVATE = /salary|ctc|bank|aadhaar|aadhar|^pan|pannumber|uan$|pfuan|esic|emergency|personalemail|address|pincode|^dob$|dateofbirth|documents|incentive|appraisal|payroll|grosspay|netpay/i;
  /* Does what this person is sent of a store depend on anything but the store itself? Only these do. */
  const AUDIT_DEPS = ['leads', 'clients', 'reviews', 'tasks', 'queries', 'recommendations', 'transactions'];
  const filtered = (key) => !!RULES[key] || key === 'dataAccess' || /^assetRows\./.test(key) || /^cifFile\./.test(key) || key === 'notifications' || key === 'auditLog' || key === 'team';
  /* A stamp of everything besides the store's own text that what filterRead returns depends on: the
     same stamp and the same text give the same answer, so the server can tell "unchanged for this
     person" without filtering again. */
  function readStamp(user, key) {
    const v = viewer(user);
    if (v.full || !filtered(key)) return v.full ? 'full' : 'plain';
    if (v.none) return 'none';
    const deps = key === 'auditLog' ? AUDIT_DEPS.concat(['team']) : (key === 'notifications' || key === 'team' || key === 'dataAccess') ? [] : ['clients', 'leads', 'team'];
    return viewerSig(v) + '|' + deps.map(genOf).join('.');
  }
  /* WHAT A PERSON WAS LAST SENT OF A STORE, UNTIL IT CHANGES (15-12-2026). Measured at the live size (195 MB,
     tabs re-reading a store each time a colleague saves it): filterRead parsed the whole store again on every
     read — clients 6 MB, notifications 5, team 4.6, the audit log 17.7 — for every person, every time. That
     was the largest single cost on the server (9 of 45 s of a busy minute), and most of its garbage
     collection. Now the stored text is parsed once per version (list, as everything else here), and the
     filtered answer is kept against readStamp — this person's view and the versions of every store the
     answer depends on — so the next read of an unchanged store by the same person is not worked out again.
     A text that is not the stored one (an audit tail) is filtered as before. Kept within a budget. */
  const outCache = new Map();
  let outBytes = 0;
  const OUT_BUDGET = Math.max(0, Number(process.env.CRM_FILTER_CACHE_MB || 64)) * 1e6;
  function filterRead(user, key, text) {
    if (text === undefined) return text;
    const v = viewer(user);
    if (v.full) return text;
    if (!filtered(key)) return text;                    // passed through as it is: not even parsed
    if (!OUT_BUDGET || text !== storeText(key) || /^cifFile\./.test(key)) return filterReadNow(v, key, text);
    const ck = readStamp(user, key) + '\u0000' + key;
    const c = outCache.get(ck);
    if (c && c.t === text) { outCache.delete(ck); outCache.set(ck, c); return c.out; }
    const out = filterReadNow(v, key, text);
    if (c) { outBytes -= c.out.length; outCache.delete(ck); }
    if (typeof out === 'string' && out.length <= OUT_BUDGET / 4) {
      outCache.set(ck, { t: text, out }); outBytes += out.length;
      for (const [k2, e] of outCache) { if (outBytes <= OUT_BUDGET) break; outBytes -= e.out.length; outCache.delete(k2); }
    }
    return out;
  }
  function filterReadNow(v, key, text) {
    /* A document a client uploaded with their CIF (05-12-2026) is read only by those who see the client
       (or lead) it belongs to. Its record id is written near the start, so the file is not parsed. */
    if (/^cifFile\./.test(key)) {
      const m = /^\{"token":"[^"]*","recordId":"([^"]*)"/.exec(String(text).slice(0, 400));
      const id = m ? m[1] : '';
      if (!id) return text;
      const L = lookups();
      const c = arr('clients').find((x) => x && x.id === id), l = c ? null : arr('leads').find((x) => x && x.id === id);
      if (c ? sees(v, 'clients', c, L) : l ? sees(v, 'leads', l, L) : true) return text;
      return 'null';
    }
    /* the stored text's parse where one is already kept (clients, leads, team… — never changed here, every
       branch below builds new lists); any other store is parsed for this read and let go, not kept: keeping
       a parse of every store anybody reads (assetRows.*, communications, the audit log…) is several times
       the database in memory, and on the live server that is what memory ran out on (15-12-2026) */
    const pc = parseCache.get(key);
    let val; try { val = pc && pc.t === text ? pc.v : JSON.parse(text); } catch (e) { return text; }
    if (val === null) return text;
    if (RULES[key]) {
      if (!Array.isArray(val)) return text;
      const L = lookups();
      return JSON.stringify(val.filter((r) => seesRead(v, key, r, L)));
    }
    /* who may see whose data: a user manager reads every grant, anybody else only their own */
    if (key === 'dataAccess') {
      if (mayGrant(v)) return text;
      return JSON.stringify(Array.isArray(val) && v.m ? val.filter((g) => g && g.viewerId === v.m.id) : []);
    }
    if (/^assetRows\./.test(key) && Array.isArray(val)) {
      const L = lookups();
      /* this person's clients, worked out once (not once per portfolio file — there are a thousand) */
      const mk = 'asset|' + viewerSig(v);
      let got = L.memo.get(mk);
      if (!got) {
        got = { mine: new Map(), pans: new Set(), names: new Set() };
        arr('clients').forEach((c) => { if (c && seesRead(v, 'clients', c, L)) { got.mine.set(c.id, c); if (c.pan) got.pans.add(String(c.pan).toUpperCase()); if (c.cmsName) got.names.add(String(c.cmsName).trim().toLowerCase()); } });
        L.memo.set(mk, got);
      }
      const { mine, pans, names } = got;
      return JSON.stringify(val.filter((r) => r && ((r.cid && mine.has(r.cid)) || (r.pan && pans.has(String(r.pan).toUpperCase()))
        || (!r.cid && !r.pan && r.client_name && names.has(String(r.client_name).trim().toLowerCase())))));
    }
    if (key === 'notifications' && Array.isArray(val) && v.m) return JSON.stringify(val.filter((n) => n && (n.userId === v.m.id || n.by === v.m.id)));
    if (key === 'notifications') return '[]';
    if (key === 'auditLog' && Array.isArray(val)) {
      const L = lookups();
      const hk = 'audit|' + viewerSig(v) + '|' + AUDIT_DEPS.map(genOf).join('.');
      let hidden = L.memo.get(hk);
      if (!hidden) {
        hidden = new Set();
        AUDIT_DEPS.forEach((k) => arr(k).forEach((r) => { if (r && r.id && !sees(v, k, r, L)) hidden.add(r.id); }));
        L.memo.forEach((_, k) => { if (k.indexOf('audit|' + viewerSig(v) + '|') === 0) L.memo.delete(k); });   // only the latest per person
        L.memo.set(hk, hidden);
      }
      return JSON.stringify(val.filter((a) => a && (a.by === (v.m && v.m.id) || !hidden.has(a.recordId))));
    }
    if (key === 'team' && Array.isArray(val) && !(flag(v, 'manageUsers') || flag(v, 'managePermissions') || hrGrant(v, 'admin') || hrGrant(v, 'staff'))) {
      return JSON.stringify(val.map((t) => {
        if (!t || (v.m && t.id === v.m.id)) return t;
        const o = {};
        Object.keys(t).forEach((f) => { if (!TEAM_PRIVATE.test(f)) o[f] = t[f]; else if (Array.isArray(t[f])) o[f] = []; });
        return o;
      }));
    }
    return text;
  }

  /* ---- writes ----------------------------------------------------------- */
  const SELF_LOCKED = ['role', 'scope', 'perms', 'permsOff', 'adminFlags', 'pagePerms', 'stagePerms', 'hrAccess', 'branch',
    'departments', 'department', 'parentUserId', 'managerIds', 'status', 'deletedAt'];
  const GRANTS = ['role', 'scope', 'perms', 'permsOff', 'adminFlags', 'pagePerms', 'stagePerms', 'hrAccess'];
  const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
  function deleteApproved(recordId, memberId) {
    return arr('deleteRequests').some((q) => q && q.recordId === recordId && q.status === 'Approved' && q.decidedBy === memberId);
  }
  function needsApproval(v) {
    if (v.full || !v.m) return false;
    const team = arr('team');
    const ids = (Array.isArray(v.m.managerIds) && v.m.managerIds.length ? v.m.managerIds : [v.m.parentUserId]).filter(Boolean);
    return ids.some((id) => team.some((t) => t && t.id === id && !t.deletedAt && !/inactive|left|disabled|deactivated/i.test(String(t.status || 'Active'))));
  }
  /* One change to an existing row: allowed, trimmed, or refused (with why). */
  function judgeRow(v, key, cur, set, unset, L) {
    if (key === 'team') {
      const self = v.m && cur.id === v.m.id;
      const manager = flag(v, 'manageUsers') || flag(v, 'managePermissions');
      const hr = hrGrant(v, 'admin') || hrGrant(v, 'staff');
      if (!self && !manager && !hr) return { no: 'only user managers and HR change somebody else\'s account' };
      const locked = self && !manager ? SELF_LOCKED : (!manager ? GRANTS : []);
      const out = {}, dropped = [];
      /* (26-12-2026) The Date of Joining decides probation and leave: a person enters their own once, at
         onboarding, while it is blank; after that it is HR's or a user manager's to change. */
      /* (28-12-2026) The probation period in months, likewise: entered by the person at onboarding while blank. */
      const blank = (f) => cur[f] === undefined || cur[f] === null || String(cur[f]).trim() === '';
      const onceLocked = (f) => (f === 'dateOfJoining' || f === 'probationMonths') && self && !manager && !hr && !blank(f);
      Object.keys(set || {}).forEach((f) => { if ((locked.indexOf(f) >= 0 || onceLocked(f)) && !same(set[f], cur[f])) dropped.push(f); else out[f] = set[f]; });
      const outUnset = (unset || []).filter((f) => { if ((locked.indexOf(f) >= 0 || onceLocked(f)) && cur[f] !== undefined) { dropped.push(f); return false; } return true; });
      return { set: out, unset: outUnset, dropped };
    }
    const rule = RULES[key];
    if (!rule) return { set, unset };
    const fields = Object.keys(set || {}).concat(unset || []).filter((f) => !QUIET.has(f));
    if (!fields.length) return { set, unset };
    /* The manager deciding a delete they were asked to approve settles the
       record whatever their own scope: the request is the permission. */
    const DEL_F = ['deleteRequestId', 'deletedAt', 'deletedBy', 'deleteApprovedBy', 'deleteHiddenAt'];
    if (v.m && fields.every((f) => DEL_F.indexOf(f) >= 0) && arr('deleteRequests').some((q) => q && q.recordId === cur.id
      && (q.status === 'Approved' || q.status === 'Rejected') && q.decidedBy === v.m.id)) return { set, unset };
    /* Hidden while the delete waits (08-12-2026): the person whose request is waiting on this record may
       mark it deleted with the request, and take the mark off again once they withdraw it. Nothing else. */
    if (v.m && fields.every((f) => f === 'deleteRequestId' || f === 'deletedAt' || f === 'deletedBy' || f === 'deleteHiddenAt')) {
      const mine = (st) => arr('deleteRequests').some((q) => q && q.recordId === cur.id && q.requestedBy === v.m.id && q.status === st
        && (st !== 'Pending' || q.id === (set || {}).deleteRequestId));
      if (set && set.deleteRequestId && set.deleteHiddenAt && set.deletedAt && !cur.deletedAt && can(v, rule.mod, 'delete') && mine('Pending')
        && (!set.deletedBy || set.deletedBy === v.m.id)) return { set, unset };
      if (cur.deleteHiddenAt && !(set && set.deletedAt) && mine('Withdrawn')) return { set, unset };
    }
    /* while it waits, nobody but the approver brings it back: withdrawing the request is the way */
    if (cur.deleteHiddenAt && ((unset || []).indexOf('deletedAt') >= 0 || (set && 'deletedAt' in set && !set.deletedAt))
      && arr('deleteRequests').some((q) => q && q.recordId === cur.id && q.status === 'Pending'))
      return { no: 'a delete of this record is waiting for approval — withdraw the request to bring it back' };
    if (!sees(v, key, Object.assign({}, cur, { deletedAt: null }), L)) return { no: 'that record is not mapped to you' };
    /* MOVE TO LNG (29-12-2026, public/lng-move.js): a client with no AUM may be moved to the Lead Nurture Group by
       somebody who may edit it — the client is hidden from CMS (not deleted) and an LNG lead made from it. That
       needs no Delete permission, but only for exactly that: the LNG lead must already exist and name this client,
       and the client must hold nothing by the server's own reading (no platform holding with a value, no completed
       transaction). Anything with money goes to an admin, who is not narrowed here. */
    if (key === 'clients' && set && set.deletedAt && !cur.deletedAt && set.movedToLngAt && set.lngLeadId && mayWrite(v, 'CMS')) {
      const lead = arr('leads').find((l) => l && l.id === set.lngLeadId && l.fromClientId === cur.id && !l.deletedAt);
      const num = (x) => Number(String(x == null ? '' : x).replace(/[^0-9.-]/g, '')) || 0;
      const held = arr('platformHoldings').some((h) => h && !h.deletedAt && h.clientId === cur.id && num(h.current) > 0)
        || arr('transactions').some((t) => t && !t.deletedAt && t.clientId === cur.id && t.status === 'Completed' && num(t.amount) > 0);
      if (!lead) return { no: 'the LNG lead for this client is not on file yet' };
      if (held) return { no: 'this client has AUM — moving them to LNG needs an admin\'s approval' };
      return { set, unset };
    }
    /* Asking for a delete marks the record; Delete permission is enough for that. */
    if (fields.every((f) => f === 'deleteRequestId') && can(v, rule.mod, 'delete')) return { set, unset };
    /* (01-01-2027) the person who created a project (or owns it) deletes it themselves, without an approval */
    if (set && set.deletedAt && !cur.deletedAt && key === 'projects' && v.m && (cur.createdBy === v.m.id || cur.owner === v.m.id)) {
      /* allowed as it is */
    } else if (set && set.deletedAt && !cur.deletedAt && rule.editDelete) {
      if (!mayWrite(v, rule.mod)) return { no: 'you do not have permission to change ' + rule.mod + ' records' };
    } else if (set && set.deletedAt && !cur.deletedAt) {
      if (!can(v, rule.mod, 'delete')) return { no: 'you do not have Delete permission on ' + rule.mod };
      if (needsApproval(v) && !deleteApproved(cur.id, v.m.id)) return { no: 'a delete needs your reporting manager\'s approval — ask for it from the record' };
    } else if (PRIMARY.has(key) && !mayWrite(v, rule.mod)) return { no: 'you do not have permission to change ' + rule.mod + ' records' };
    /* Operations on a record reached only through its branch: the RM, the
       branch and the commission/payout mapping stay as they are. */
    if (v.ops && opsOnly(v, key, cur, L) && !permHas(v.m, rule.mod, 'reassign')) {
      const keep = (f) => (OPS_KEEP[key] || []).indexOf(f) >= 0 || OPS_KEEP_RE.test(f);
      const held = (f) => keep(f) && !(f !== 'branch' && (OPS_KEEP[key] || []).indexOf(f) >= 0 && !cur[f]);
      const out = {}, dropped = [];
      Object.keys(set || {}).forEach((f) => { if (held(f) && !same(set[f], cur[f])) dropped.push(f); else out[f] = set[f]; });
      const outUnset = (unset || []).filter((f) => { if (held(f) && cur[f] !== undefined) { dropped.push(f); return false; } return true; });
      return { set: out, unset: outUnset, dropped };
    }
    return { set, unset };
  }
  /* The save as asked, trimmed to what this person may do. Returns the
     patch / value to apply, and what was left out and why. */
  /* The field registry (config.customFields): Setup › Fields and a new field added from an upload
     (field-detect.js, 12-12-2026) — only an administrator or somebody holding Manage Fields changes it. */
  function mayManageFields(user) {
    if (isAdminUser(user)) return true;
    const m = memberOf(user);
    return !!(m && m.adminFlags && m.adminFlags.manageFields);
  }
  function guardFieldRegistry(user, beforeText, patch, value, denied) {
    if (mayManageFields(user)) return value;
    let before = {}; try { before = JSON.parse(beforeText || '{}') || {}; } catch (e) { before = {}; }
    const was = JSON.stringify(before.customFields === undefined ? null : before.customFields);
    if (patch && patch.kind === 'obj') {
      if (patch.set && 'customFields' in patch.set) {
        if (JSON.stringify(patch.set.customFields) !== was) denied.push({ id: 'customFields', why: 'only an administrator or Manage Fields adds or changes fields' });
        delete patch.set.customFields;
      }
      if (Array.isArray(patch.unset) && patch.unset.indexOf('customFields') >= 0) {
        patch.unset = patch.unset.filter((x) => x !== 'customFields'); denied.push({ id: 'customFields', why: 'only an administrator or Manage Fields removes fields' });
      }
    } else if (typeof value === 'string') {
      let next; try { next = JSON.parse(value); } catch (e) { return value; }
      if (next && typeof next === 'object' && JSON.stringify(next.customFields === undefined ? null : next.customFields) !== was) {
        if (before.customFields === undefined) delete next.customFields; else next.customFields = before.customFields;
        denied.push({ id: 'customFields', why: 'only an administrator or Manage Fields adds or changes fields' });
        return JSON.stringify(next);
      }
    }
    return value;
  }
  function guardWrite(user, key, beforeText, patch, value, removedIds) {
    const v = viewer(user);
    if (key === 'config') {
      const early = [];
      value = guardFieldRegistry(user, beforeText, patch, value, early);
      if (v.full) return { patch, value, denied: early };
      const r = guardWrite2(v, user, key, beforeText, patch, value, removedIds);
      r.denied = early.concat(r.denied || []);
      return r;
    }
    if (v.full) return { patch, value, denied: [] };
    return guardWrite2(v, user, key, beforeText, patch, value, removedIds);
  }
  function guardWrite2(v, user, key, beforeText, patch, value, removedIds) {
    const denied = [];
    const L = lookups();
    /* the firm's settings: who may see and do what is not anybody's to widen */
    if (key === 'config' && patch && patch.kind === 'obj') {
      const may = flag(v, 'managePermissions') || flag(v, 'manageUsers');
      if (!may) ['moduleRoles', 'roles', 'roleTemplates', 'rolePerms', 'roleDefaults', 'reonboard'].forEach((k) => {
        if (patch.set && k in patch.set) { delete patch.set[k]; denied.push({ id: k, why: 'only user managers change who may do what' }); }
        if (Array.isArray(patch.unset) && patch.unset.indexOf(k) >= 0) { patch.unset = patch.unset.filter((x) => x !== k); denied.push({ id: k, why: 'only user managers change who may do what' }); }
      });
      /* the dashboard's updates, quotes and reminders (31-12-2026): administrators and those who manage settings or users */
      if (!(may || flag(v, 'manageModuleSettings'))) ['dashHome'].forEach((k) => {
        if (patch.set && k in patch.set) { delete patch.set[k]; denied.push({ id: k, why: 'only those who manage module settings post dashboard updates' }); }
        if (Array.isArray(patch.unset) && patch.unset.indexOf(k) >= 0) { patch.unset = patch.unset.filter((x) => x !== k); denied.push({ id: k, why: 'only those who manage module settings post dashboard updates' }); }
      });
      return { patch, value, denied };
    }
    if (key === 'settings' && patch && patch.kind === 'obj' && !(flag(v, 'managePermissions') || flag(v, 'manageUsers'))) {
      Object.keys(patch.set || {}).filter((k) => /^access\./.test(k)).forEach((k) => { delete patch.set[k]; denied.push({ id: k, why: 'only user managers change access settings' }); });
      return { patch, value, denied };
    }
    /* who may see whose data is given only by somebody who manages users or permissions */
    if (key === 'dataAccess' && !mayGrant(v)) {
      const why = 'only an administrator or a user manager grants or takes away access to colleagues\' data';
      if (patch && patch.kind === 'rows') {
        (patch.adds || []).concat(patch.changes || []).forEach((r) => denied.push({ id: r && r.id, why }));
        (patch.removed || []).forEach((id) => denied.push({ id, why }));
        patch.adds = []; patch.changes = []; patch.removed = [];
        return { patch, value, denied };
      }
      if (typeof value === 'string') { denied.push({ id: 'dataAccess', why }); return { patch, value: beforeText === undefined ? '[]' : beforeText, removed: [], denied }; }
      return { patch, value, denied };
    }
    if (!RULES[key] && key !== 'team') return { patch, value, denied };
    const rule = RULES[key];
    /* The stored list as the lookups above already parsed it (15-12-2026): it is only read here, and
       parsing the 6 MB client list again was part of every client save's second on the live server. */
    let cur;
    if (beforeText !== undefined && beforeText === storeText(key)) cur = list(key);
    else { try { cur = JSON.parse(beforeText || '[]'); } catch (e) { cur = []; } }
    if (cur === null) cur = [];
    if (!Array.isArray(cur)) return { patch, value, denied };
    const byId = new Map(cur.filter((r) => r && r.id).map((r) => [String(r.id), r]));
    /* Adding: with the module's Create permission, or a record that is the
       person's own — within their scope, as a CIF link, a task or a meeting
       for their own client is (17-11-2026: CIF links an RM sent were refused
       for want of CMS Create, and the client's link said "not valid"). */
    const mayAddRow = (r) => key === 'team' ? (flag(v, 'manageUsers') || hrGrant(v, 'admin') || hrGrant(v, 'staff'))
      /* Operations' grant is for its own branch: a record it adds through that
         grant must be one it may see (18-11-2026: it let a CIF link onto
         another branch's client). Create ticked on the person stays as it was. */
      : (can(Object.assign({}, v, { ops: false }), rule.mod, 'create') || addable(r));
    /* A new record hung off a client or lead is judged by that client or lead —
       naming oneself its creator does not open somebody else's client. */
    const addable = (r) => {
      if (!r) return false;
      const x = viaRecord(r, L);
      if (x.c) return sees(v, 'clients', x.c, L);
      if (x.l) return sees(v, 'leads', x.l, L);
      return sees(v, key, Object.assign({}, r, { deletedAt: null }), L);
    };
    const mayRemove = (r) => key === 'team' ? flag(v, 'manageUsers') : (sees(v, key, Object.assign({}, r, { deletedAt: null }), L) && can(v, rule.mod, 'delete'));

    if (patch && patch.kind === 'rows') {
      patch.adds = (patch.adds || []).filter((r) => {
        if (r && r.id && byId.has(String(r.id))) { denied.push({ id: r.id, why: 'that record already exists' }); return false; }
        if (!mayAddRow(r)) { denied.push({ id: r && r.id, why: 'you do not have Create permission on ' + (rule ? rule.mod : 'Team') + ', and it is not your own record' }); return false; }
        return true;
      });
      patch.changes = (patch.changes || []).map((c) => {
        const row = byId.get(String(c.id));
        if (!row) return c;                      // applyStorePatch reports a change to a row that is gone
        const j = judgeRow(v, key, row, c.set, c.unset, L);
        if (j.no) { denied.push({ id: c.id, why: j.no }); return null; }
        if (j.dropped && j.dropped.length) denied.push({ id: c.id, why: 'not yours to change: ' + j.dropped.join(', ') });
        return Object.assign({}, c, { set: j.set, unset: j.unset });
      }).filter(Boolean);
      patch.removed = (patch.removed || []).filter((id) => {
        const row = byId.get(String(id));
        if (!row) return true;
        if (!mayRemove(row)) { denied.push({ id, why: 'you may not remove that record' }); return false; }
        return true;
      });
      return { patch, value, denied };
    }
    if (typeof value === 'string') {
      let next; try { next = JSON.parse(value); } catch (e) { return { patch, value, denied }; }
      if (!Array.isArray(next)) return { patch, value, denied };
      const out = next.map((r) => {
        if (!r || !r.id) return r;
        const was = byId.get(String(r.id));
        if (!was) {
          if (!mayAddRow(r)) { denied.push({ id: r.id, why: 'you do not have Create permission, and it is not your own record' }); return null; }
          return r;
        }
        const set = {}, unset = [];
        new Set(Object.keys(was).concat(Object.keys(r))).forEach((f) => {
          if (QUIET.has(f) || same(was[f], r[f])) return;
          if (r[f] === undefined) unset.push(f); else set[f] = r[f];
        });
        if (!Object.keys(set).length && !unset.length) return r;
        const j = judgeRow(v, key, was, set, unset, L);
        if (j.no) { denied.push({ id: r.id, why: j.no }); return was; }
        const keep = Object.assign({}, was, j.set); (j.unset || []).forEach((f) => delete keep[f]);
        if (j.dropped && j.dropped.length) denied.push({ id: r.id, why: 'not yours to change: ' + j.dropped.join(', ') });
        return keep;
      }).filter((r) => r !== null);
      const removed = (removedIds || []).filter((id) => {
        const row = byId.get(String(id));
        if (!row || mayRemove(row)) return true;
        denied.push({ id, why: 'you may not remove that record' }); return false;
      });
      /* A row this person never saw is not theirs to leave out: it stays. */
      const present = new Set(out.filter((r) => r && r.id).map((r) => String(r.id)));
      cur.forEach((r) => { if (r && r.id && !present.has(String(r.id)) && removed.indexOf(r.id) < 0 && removed.indexOf(String(r.id)) < 0 && !sees(v, key, Object.assign({}, r, { deletedAt: null }), L)) out.push(r); });
      return { patch, value: JSON.stringify(out), removed, denied };
    }
    return { patch, value, denied };
  }
  /* An administrator: the sign-in account's own role, or the team member it is linked to (Audit Mode). */
  function isAdminUser(user) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    const m = memberOf(user);
    return !!(m && m.role === ADMIN_ROLE);
  }
  function mayDeleteStore(user, key) {
    if (key === 'auditMode') return isAdminUser(user);
    const v = viewer(user);
    return v.full || (!RULES[key] && key !== 'team' && key !== 'config' && key !== 'settings' && key !== 'auditMode' && key !== 'dataAccess');
  }
    /* One record, one person: would they be sent it? The same rule filterRead applies to a whole store
       (used by the MySQL repository, db/repo.js, which narrows by SQL first and decides here). */
    function seesRow(user, key, r) { const v = viewer(user); return sees(v, key, r, lookups()); }
    return { viewer, filterRead, readStamp, guardWrite, mayDeleteStore, isAdminUser, sees, seesRead, seesRow, opsOnly, RULES, memberOf, CLIENT_MAPPED,
      // client-docs-server.js (08-12-2026): the same module permissions, record lookups and departments
      can, lookups, deptNames,
      /* a store as parsed now, shared: for code that only reads it (server.js storeRows, 15-12-2026) */
      parsed: list };
}
module.exports = { make };
