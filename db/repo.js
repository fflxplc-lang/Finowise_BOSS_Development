/* THE RECORD REPOSITORY (15-12-2026).

   Everything the CRM reads or writes in MySQL goes through here, a record
   at a time:

     list(user, collection, opts)   the records this person may see, with
                                    filters, search, sorting and paging done
                                    by MySQL
     get(user, collection, seq)     one record
     insert(user, collection, row)  a new record
     update(user, collection, seq, { set, unset }, rowVersion)
                                    a change to one record — refused (409)
                                    if somebody else changed that record
                                    since this person read it
     remove(user, collection, seq, rowVersion)
     readStore / writeStore         a whole store as text, for what still
                                    works on whole stores (settings, files)

   WHO SEES WHAT is decided by the same rules as today (access.js), never by
   the browser. MySQL first narrows a collection to the records that could
   possibly be this person's — by owner, client, lead, branch and the people
   a record names, all indexed — and access.js then decides each of those.
   So nobody is sent a record access.js would not send them, and the
   database does the searching.

   Every write is one transaction: the record, its store's version, the
   people it names and a line in change_log land together or not at all. */
const S = require('./schema');
const { inTransaction } = require('./mysql');

const SEQ_STEP = 1024;
/* The fields a record's owner can come from (access.js RULES): a record whose
   owner is one of "mine" has one of these naming them. */
const OWNER_SQL_COLS = ['assign_to', 'created_by', 'assigned_to', 'rm_name', 'user_id', 'logged_by', 'owner', 'imported_by', 'by_user', 'sent_by',
  'assigned_by', 'original_assignee', 'completed_by'];

class RepoError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; Object.assign(this, extra || {}); } }

function makeRepo(pool, opts) {
  opts = opts || {};
  const accessMod = opts.access || require('../access');
  const cache = new Map();          // store key -> { version, text } for what the access rules read
  let accessObj = null, accessStamp = '';

  /* ---- what access.js reads: the team, settings, config, and of clients and leads only the fields
     that decide who sees what (a few hundred KB, not the stores themselves) ---- */
  const LOOKUP_FIELDS = {
    clients: ['id', 'rm_name', 'branch', 'relationship_member', 'operations_member', 'pan', 'cms_name'],
    leads: ['id', 'assigned_to', 'branch'],
  };
  const CAMEL = { rm_name: 'rmName', relationship_member: 'relationshipMember', operations_member: 'operationsMember', cms_name: 'cmsName', assigned_to: 'assignedTo' };
  async function versions(keys) {
    const [rows] = await pool.query('SELECT store_key, version FROM store_keys WHERE store_key IN (?)', [keys]);
    const out = {}; keys.forEach((k) => { out[k] = 0; });
    rows.forEach((r) => { out[r.store_key] = Number(r.version); });
    return out;
  }
  async function loadLookupText(key) {
    if (LOOKUP_FIELDS[key]) {
      const cols = LOOKUP_FIELDS[key];
      const [rows] = await pool.query('SELECT ' + cols.map(S.q).join(',') + ' FROM ' + S.q(S.tableOf(key)) + ' ORDER BY seq');
      return JSON.stringify(rows.map((r) => { const o = {}; cols.forEach((c) => { if (r[c] !== null) o[CAMEL[c] || c] = r[c]; }); return o; }));
    }
    return readStore(key);
  }
  /* access.js, fed from MySQL, brought up to date when any of what it reads has changed. */
  async function access() {
    const keys = ['team', 'settings', 'config', 'clients', 'leads'];
    const v = await versions(keys);
    const stamp = keys.map((k) => v[k]).join('.');
    if (accessObj && stamp === accessStamp) return accessObj;
    for (const k of keys) {
      const c = cache.get(k);
      if (!c || c.version !== v[k]) cache.set(k, { version: v[k], text: v[k] ? await loadLookupText(k) : undefined });
    }
    accessObj = accessMod.make({ storeText: (k) => (cache.get(k) || {}).text });
    accessStamp = stamp;
    return accessObj;
  }

  /* ---- whole stores ---- */
  async function storeInfo(key, conn) {
    const [[sk]] = await (conn || pool).query('SELECT store_key, kind, table_name, version FROM store_keys WHERE store_key = ?', [key]);
    return sk || null;
  }
  async function readStore(key) {
    const sk = await storeInfo(key);
    if (!sk) return undefined;
    if (sk.kind === 'blob') { const [[b]] = await pool.query('SELECT body FROM blobs WHERE store_key = ?', [key]); return b ? b.body : undefined; }
    if (sk.kind === 'object') {
      const [rows] = await pool.query('SELECT entry_key, body FROM object_entries WHERE store_key = ? ORDER BY seq', [key]);
      return '{' + rows.map((r) => JSON.stringify(r.entry_key) + ':' + r.body).join(',') + '}';
    }
    const [rows] = isGeneric(sk.table_name)
      ? await pool.query('SELECT body FROM ' + sk.table_name + ' WHERE store_key = ? ORDER BY seq', [key])
      : await pool.query('SELECT body FROM ' + S.q(sk.table_name) + ' ORDER BY seq');
    return '[' + rows.map((r) => r.body).join(',') + ']';
  }
  const isGeneric = (t) => t === 'list_rows' || t === 'family_rows';

  /* ---- one collection ---- */
  function tableFor(collection) {
    if (!S.ENTITIES[collection]) throw new RepoError(404, 'There is no collection called ' + collection + '.');
    return S.tableOf(collection);
  }
  const hasCol = (collection, col) => S.columnsOf(collection).some((c) => c.col === col)
    || (S.OWNER_TABLES.includes(collection) && S.OWNER_COLS.some(([c]) => c === col));

  /* The records that could be this person's, as a WHERE clause. Always a superset of what access.js
     lets them see; access.js then decides each one. null: no narrowing (they may see everything). */
  async function scopeWhere(user, collection, ax) {
    const v = ax.viewer(user);
    if (v.full) return { sql: null, v };
    if (v.none) return { sql: '1=0', params: [], v };
    if (!ax.RULES[collection]) return { sql: null, v };                 // not a scoped collection: access.js passes it whole
    const mine = new Set(Array.from(v.mine || []).concat(Array.from(v.opsMine || [])));
    const B = (v.branchScope || v.ops) ? v.branch : null;
    const team = JSON.parse((cache.get('team') || {}).text || '[]');
    const people = new Set(mine);
    if (B) team.forEach((t) => { if (t && t.branch === B && t.id) people.add(t.id); });   // an owner's own branch is a way in
    const P = Array.from(people);
    const conds = [], params = [];
    const has = (c) => hasCol(collection, c);
    const own = OWNER_SQL_COLS.filter(has);
    if (P.length) own.forEach((c) => { conds.push(S.q(c) + ' IN (?)'); params.push(P); });
    if (B && has('branch')) { conds.push('`branch` = ?'); params.push(B); }
    // The clients and leads that could pull a record in: by their owner, their branch, or the people they name.
    const clientCond = [], clientParams = [];
    if (P.length) ['rm_name', 'relationship_member', 'operations_member'].forEach((c) => { clientCond.push(S.q(c) + ' IN (?)'); clientParams.push(P); });
    if (B) { clientCond.push('`branch` = ?'); clientParams.push(B); }
    const leadCond = [], leadParams = [];
    if (P.length) { leadCond.push('`assigned_to` IN (?)'); leadParams.push(P); }
    if (B) { leadCond.push('`branch` = ?'); leadParams.push(B); }
    if (collection === 'clients') { if (clientCond.length) { conds.push(...clientCond); params.push(...clientParams); } }
    else if (collection === 'leads') { if (leadCond.length) { conds.push(...leadCond); params.push(...leadParams); } }
    else {
      if (clientCond.length && has('client_id')) {
        const sub = 'SELECT `id` FROM `c_clients` WHERE ' + clientCond.join(' OR ');
        conds.push('`client_id` IN (' + sub + ')'); params.push(...clientParams);
        if (has('record_id')) { conds.push('`record_id` IN (' + sub + ')'); params.push(...clientParams); }
      }
      if (leadCond.length && has('lead_id')) {
        const sub = 'SELECT `id` FROM `c_leads` WHERE ' + leadCond.join(' OR ');
        conds.push('`lead_id` IN (' + sub + ')'); params.push(...leadParams);
        if (has('record_id')) { conds.push('`record_id` IN (' + sub + ')'); params.push(...leadParams); }
      }
    }
    if (P.length && collection === 'tasks') {
      conds.push('`seq` IN (SELECT `seq` FROM `record_people` WHERE `tbl` = ? AND `person` IN (?))'); params.push(tableFor(collection), P);
    }
    if (!conds.length) return { sql: '1=0', params: [], v };
    return { sql: '(' + conds.join(' OR ') + ')', params, v };
  }

  const SORTABLE = (collection) => new Set(['seq'].concat(S.columnsOf(collection).map((c) => c.col)).concat(S.OWNER_TABLES.includes(collection) ? S.OWNER_COLS.map(([c]) => c) : []));
  const rowOut = (r) => { const o = JSON.parse(r.body); return { seq: Number(r.seq), rowVersion: Number(r.row_version), record: o }; };

  /* opts: { where: {column: value | [values]}, search: text, searchCols: [..], sort: column, desc, limit, offset, includeDeleted } */
  async function list(user, collection, o) {
    o = o || {};
    const table = tableFor(collection);
    const ax = await access();
    const sc = await scopeWhere(user, collection, ax);
    const where = [], params = [];
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    const sortable = SORTABLE(collection);
    Object.entries(o.where || {}).forEach(([col, val]) => {
      if (!sortable.has(col)) throw new RepoError(400, 'Cannot filter ' + collection + ' by ' + col + '.');
      if (Array.isArray(val)) { where.push(S.q(col) + ' IN (?)'); params.push(val.length ? val : ['\u0000']); }
      else if (val === null) where.push(S.q(col) + ' IS NULL');
      else { where.push(S.q(col) + ' = ?'); params.push(String(val)); }
    });
    if (!o.includeDeleted && hasCol(collection, 'deleted_at')) where.push('`deleted_at` IS NULL');
    if (o.search) {
      const cols = (o.searchCols || []).filter((c) => sortable.has(c));
      const like = '%' + String(o.search).replace(/[\\%_]/g, (m) => '\\' + m) + '%';
      if (cols.length) { where.push('(' + cols.map((c) => S.q(c) + ' LIKE ?').join(' OR ') + ')'); cols.forEach(() => params.push(like)); }
      else { where.push('`body` LIKE ?'); params.push(like); }
    }
    const sort = sortable.has(o.sort) ? o.sort : 'seq';
    const limit = Math.max(1, Math.min(1000, Number(o.limit) || 100)), offset = Math.max(0, Number(o.offset) || 0);
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const order = ' ORDER BY ' + S.q(sort) + (o.desc ? ' DESC' : '') + (sort !== 'seq' ? ', `seq`' : '');
    if (!sc.sql || sc.v.full) {
      // Nothing for access.js to decide record by record: MySQL counts and pages.
      const [[cnt]] = await pool.query('SELECT COUNT(*) AS n FROM ' + S.q(table) + whereSql, params);
      const [rows] = await pool.query('SELECT seq, row_version, body FROM ' + S.q(table) + whereSql + order + ' LIMIT ? OFFSET ?', params.concat([limit, offset]));
      return { total: Number(cnt.n), rows: rows.map(rowOut), limit, offset };
    }
    // Candidates by SQL, then each decided by access.js; the page is cut from what is left.
    const [rows] = await pool.query('SELECT seq, row_version, body FROM ' + S.q(table) + whereSql + order, params);
    const seen = rows.map(rowOut).filter((r) => ax.seesRow(user, collection, r.record));
    return { total: seen.length, rows: seen.slice(offset, offset + limit), limit, offset };
  }

  async function getRow(conn, table, seq, forUpdate) {
    const [[r]] = await conn.query('SELECT seq, row_version, body FROM ' + S.q(table) + ' WHERE seq = ?' + (forUpdate ? ' FOR UPDATE' : ''), [seq]);
    return r ? rowOut(r) : null;
  }
  async function get(user, collection, seq) {
    const table = tableFor(collection);
    const r = await getRow(pool, table, Number(seq));
    if (!r) throw new RepoError(404, 'That record is not there.');
    const ax = await access();
    if (!ax.seesRow(user, collection, r.record)) throw new RepoError(404, 'That record is not there.');
    return r;
  }

  /* Every write to a collection starts here. Moving the store's version takes the lock on its
     store_keys row, so writes to one collection queue in one order — no two can wait on each other
     (deadlock) — and the version moves exactly once per change, inside the change's transaction. */
  async function bump(conn, collection, table) {
    await conn.query("INSERT INTO store_keys (store_key, kind, table_name, version) VALUES (?, 'list', ?, 1) ON DUPLICATE KEY UPDATE version = version + 1", [collection, table]);
  }
  async function logChange(conn, collection, recordId, action, user, origin, detail) {
    await conn.query('INSERT INTO change_log (store_key, record_id, action, by_user, origin, detail) VALUES (?,?,?,?,?,?)',
      [collection, recordId == null ? null : String(recordId).slice(0, 191), action, user && user.email ? String(user.email).slice(0, 191) : null,
        origin ? String(origin).slice(0, 64) : null, detail === undefined ? null : JSON.stringify(detail)]);
  }
  async function setPeople(conn, collection, table, seq, record) {
    if (!S.OWNER_TABLES.includes(collection) && collection !== 'tasks') return;
    await conn.query('DELETE FROM record_people WHERE tbl = ? AND seq = ?', [table, seq]);
    const ppl = S.peopleOf(collection, record);
    if (ppl.length) await conn.query('INSERT IGNORE INTO record_people (tbl, seq, person) VALUES ' + ppl.map(() => '(?,?,?)').join(','), [].concat(...ppl.map((p) => [table, seq, p])));
  }

  /* A write is allowed by the same rule access.js applies to a save today (guardWrite), given just this record. */
  /* Synchronous on purpose: it runs inside a write's transaction, which must not wait for a second
     connection from the pool (with every connection in a transaction, that wait never ends). */
  function mayWrite(ax, user, collection, before, after) {
    const v = ax.viewer(user);
    if (v.full) return { ok: true };
    if (v.none) return { ok: false, why: 'You are not signed in as a member of the team.' };
    if (before && !ax.seesRow(user, collection, before)) return { ok: false, why: 'That record is not yours to change.', status: 404 };
    // guardWrite works on a list and a patch; hand it this one record as both.
    const beforeText = JSON.stringify(before ? [before] : []);
    let patch;
    if (!before) patch = { kind: 'rows', adds: [after], changes: [], removed: [] };
    else if (!after) patch = { kind: 'rows', adds: [], changes: [], removed: [before.id] };
    else {
      const set = {}, unset = [];
      new Set(Object.keys(before).concat(Object.keys(after))).forEach((f) => {
        if (JSON.stringify(before[f]) === JSON.stringify(after[f])) return;
        if (after[f] === undefined) unset.push(f); else set[f] = after[f];
      });
      patch = { kind: 'rows', adds: [], changes: [{ id: before.id, set, unset }], removed: [] };
    }
    const g = ax.guardWrite(user, collection, beforeText, patch, null, null);
    if (g.denied && g.denied.length) return { ok: false, why: g.denied.map((d) => d.why).join('; '), status: 403, denied: g.denied };
    return { ok: true };
  }

  async function insert(user, collection, record, meta) {
    const table = tableFor(collection);
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new RepoError(400, 'A record is an object.');
    const ax = await access();
    const w = mayWrite(ax, user, collection, null, record);
    if (!w.ok) throw new RepoError(w.status || 403, w.why, { denied: w.denied });
    return inTransaction(pool, async (conn) => {
      await bump(conn, collection, table);       // first: it is the lock every write to this collection queues on
      const [[m]] = await conn.query('SELECT COALESCE(MAX(seq), 0) AS s FROM ' + S.q(table));
      const seq = Number(m.s) + SEQ_STEP;
      await conn.query('INSERT INTO ' + S.q(table) + ' (seq, body) VALUES (?, ?)', [seq, JSON.stringify(record)]);
      await setPeople(conn, collection, table, seq, record);
      await logChange(conn, collection, record.id, 'add', user, meta && meta.origin, { after: record });
      return { seq, rowVersion: 1, record };
    });
  }

  /* change: { set: {field: value}, unset: [field] } — only these fields move; the rest of the record is
     as it is in MySQL now, so two people changing different fields of one record both keep theirs. */
  async function update(user, collection, seq, change, rowVersion, meta) {
    const table = tableFor(collection);
    seq = Number(seq);
    const set = (change && change.set) || {}, unset = (change && change.unset) || [];
    const ax = await access();
    return inTransaction(pool, async (conn) => {
      await bump(conn, collection, table);
      const cur = await getRow(conn, table, seq, true);
      if (!cur) throw new RepoError(404, 'That record is not there.');
      if (rowVersion != null && Number(rowVersion) !== cur.rowVersion) {
        throw new RepoError(409, 'Somebody else changed this record after you opened it. Your change was not saved; here is the record as it is now.', { current: cur });
      }
      const next = Object.assign({}, cur.record, set);
      unset.forEach((f) => { delete next[f]; });
      const w = mayWrite(ax, user, collection, cur.record, next);
      if (!w.ok) throw new RepoError(w.status || 403, w.why, { denied: w.denied });
      const [res] = await conn.query('UPDATE ' + S.q(table) + ' SET body = ?, row_version = row_version + 1 WHERE seq = ? AND row_version = ?', [JSON.stringify(next), seq, cur.rowVersion]);
      if (!res.affectedRows) throw new RepoError(409, 'Somebody else changed this record at the same moment. Your change was not saved.');
      await setPeople(conn, collection, table, seq, next);
      await logChange(conn, collection, next.id, 'change', user, meta && meta.origin, { set, unset });
      return { seq, rowVersion: cur.rowVersion + 1, record: next };
    });
  }

  async function remove(user, collection, seq, rowVersion, meta) {
    const table = tableFor(collection);
    seq = Number(seq);
    const ax = await access();
    return inTransaction(pool, async (conn) => {
      await bump(conn, collection, table);
      const cur = await getRow(conn, table, seq, true);
      if (!cur) throw new RepoError(404, 'That record is not there.');
      if (rowVersion != null && Number(rowVersion) !== cur.rowVersion) throw new RepoError(409, 'Somebody else changed this record after you opened it.', { current: cur });
      const w = mayWrite(ax, user, collection, cur.record, null);
      if (!w.ok) throw new RepoError(w.status || 403, w.why, { denied: w.denied });
      await conn.query('DELETE FROM ' + S.q(table) + ' WHERE seq = ?', [seq]);
      await conn.query('DELETE FROM record_people WHERE tbl = ? AND seq = ?', [table, seq]);
      await logChange(conn, collection, cur.record.id, 'remove', user, meta && meta.origin, { before: cur.record });
      return { seq, removed: true };
    });
  }

  return { list, get, insert, update, remove, readStore, access, scopeWhere, versions, RepoError };
}

module.exports = { makeRepo, RepoError };
