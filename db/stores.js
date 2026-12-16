/* STORES IN MYSQL: put a whole store in, take it out, and write only what changed (16-12-2026).

   The CRM's server holds each store as JSON text (the browser's API is built
   on that). In MySQL a store is records: a list's rows in its collection's
   table, a settings object's entries in object_entries, files in blobs (see
   db/schema.js). This file is the one place that turns one into the other:

     writeWholeStore(conn, key, text)  replace a store (the import; and a save
                                       that reorders a list)
     rebuild(pool, key)                a store's text, from MySQL
     loadAll(pool)                     every store's text, and what is needed
                                       to tell later which records changed
     diffStore(meta, key, text)        the record-level changes between what
                                       MySQL has and the store's new text
     applyChanges(conn, changes)       write them

   What a store looked like when it was last written (its meta) is kept as a
   hash of each record, not the record: a few bytes a record. */
const crypto = require('crypto');
const S = require('./schema');

const SEQ_STEP = 1024;
const BATCH_BYTES = 4 * 1024 * 1024;
const hash = (t) => crypto.createHash('sha1').update(t).digest('base64');
const isGeneric = (t) => t === 'list_rows' || t === 'family_rows';

function classify(key, value) {
  const fam = S.FAMILY_RE.exec(key);
  if (fam) return Array.isArray(value) ? { kind: 'family', table: 'family_rows' } : { kind: 'blob', table: 'blobs' };
  if (Array.isArray(value)) return S.ENTITIES[key] ? { kind: 'list', table: S.tableOf(key) } : { kind: 'list', table: 'list_rows' };
  if (value && typeof value === 'object') return { kind: 'object', table: 'object_entries' };
  return { kind: 'blob', table: 'blobs' };
}
/* How a store's text goes into MySQL: its kind, table, and records (or entries). */
function shape(key, text) {
  let value, parsed = true;
  try { value = JSON.parse(text); } catch (e) { parsed = false; }
  const c = parsed ? classify(key, value) : { kind: 'blob', table: 'blobs' };
  const canonical = parsed && JSON.stringify(value) === text ? 1 : 0;
  if (c.kind === 'object') {
    const keys = Object.keys(value);
    return Object.assign(c, { canonical, entries: keys, bodies: keys.map((k) => JSON.stringify(value[k])) });
  }
  if (c.kind === 'list' || c.kind === 'family') {
    return Object.assign(c, { canonical, rows: value, bodies: value.map((r) => JSON.stringify(r === undefined ? null : r)) });
  }
  return Object.assign(c, { canonical, text });
}
const idOf = (r) => (r && typeof r === 'object' && r.id != null ? String(r.id).slice(0, 191) : null);

async function insertBatched(conn, sqlHead, rows, rowSql) {
  let batch = [], vals = [], bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    await conn.query(sqlHead + batch.join(','), vals);
    batch = []; vals = []; bytes = 0;
  };
  for (const r of rows) {
    const { sql, params, size } = rowSql(r);
    if (bytes + size > BATCH_BYTES) await flush();
    batch.push(sql); vals.push(...params); bytes += size;
  }
  await flush();
}

/* Remove whatever MySQL holds for this store, wherever it was. */
async function clearStore(conn, key) {
  const [[sk]] = await conn.query('SELECT kind, table_name FROM store_keys WHERE store_key = ?', [key]);
  if (sk && sk.kind === 'list' && !isGeneric(sk.table_name)) await conn.query('DELETE FROM ' + S.q(sk.table_name));
  // The shared tables are cleared whatever store_keys says, so nothing left behind can stand in the way.
  for (const t of ['blobs', 'object_entries', 'list_rows', 'family_rows']) await conn.query('DELETE FROM ' + t + ' WHERE store_key = ?', [key]);
  // A collection keeps its table whatever happened before; this also clears one a crashed run left half-filled.
  if (S.ENTITIES[key]) {
    await conn.query('DELETE FROM ' + S.q(S.tableOf(key)));
    await conn.query('DELETE FROM record_people WHERE tbl = ?', [S.tableOf(key)]);
  }
}

async function setStoreKey(conn, key, kind, table, canonical) {
  await conn.query('INSERT INTO store_keys (store_key, kind, table_name, version, canonical) VALUES (?,?,?,1,?) ' +
    'ON DUPLICATE KEY UPDATE kind=VALUES(kind), table_name=VALUES(table_name), version=version+1, canonical=VALUES(canonical)',
    [key, kind, table, canonical]);
}

async function insertRows(conn, key, table, seqs, bodies, rows) {
  const list = bodies.map((b, i) => [seqs[i], b]);
  if (isGeneric(table)) {
    await insertBatched(conn, 'INSERT INTO ' + table + ' (store_key, seq, body) VALUES ', list,
      (r) => ({ sql: '(?,?,?)', params: [key, r[0], r[1]], size: r[1].length + 64 }));
    return;
  }
  await insertBatched(conn, 'INSERT INTO ' + S.q(table) + ' (seq, body) VALUES ', list,
    (r) => ({ sql: '(?,?)', params: r, size: r[1].length + 32 }));
  const people = [];
  rows.forEach((r, i) => S.peopleOf(key, r).forEach((p) => people.push([table, seqs[i], p])));
  await insertBatched(conn, 'INSERT IGNORE INTO record_people (tbl, seq, person) VALUES ', people,
    (p) => ({ sql: '(?,?,?)', params: p, size: p[2].length + 64 }));
}

/* Replace a store. Returns its meta. */
async function writeWholeStore(conn, key, text, sh, meta) {
  sh = sh || shape(key, text);
  await clearStore(conn, key);
  if (sh.kind === 'blob') {
    await conn.query('INSERT INTO blobs (store_key, body) VALUES (?, ?)', [key, sh.text]);
  } else if (sh.kind === 'object') {
    const rows = sh.entries.map((k, i) => [key, k, i, sh.bodies[i]]);
    await insertBatched(conn, 'INSERT INTO object_entries (store_key, entry_key, seq, body) VALUES ', rows,
      (e) => ({ sql: '(?,?,?,?)', params: e, size: e[3].length + e[1].length + 64 }));
  } else {
    await insertRows(conn, key, sh.table, wholeSeqs(sh.bodies.length), sh.bodies, sh.rows);
  }
  await setStoreKey(conn, key, sh.kind, sh.table, sh.canonical);
  return meta || wholeMeta(sh);
}
/* A store written whole gets the same sequence numbers every time, so its meta can be worked out
   without writing it (db/diff-worker.js does, off the server's main thread). */
const wholeSeqs = (n) => Array.from({ length: n }, (_, i) => (i + 1) * SEQ_STEP);
function wholeMeta(sh) {
  if (sh.kind === 'blob') return { kind: 'blob', table: 'blobs', count: 1 };
  if (sh.kind === 'object') return { kind: 'object', table: 'object_entries', entries: sh.entries.slice(), hashes: sh.bodies.map(hash), count: sh.entries.length };
  return { kind: sh.kind, table: sh.table, seqs: wholeSeqs(sh.bodies.length), hashes: sh.bodies.map(hash), ids: sh.rows.map(idOf), count: sh.bodies.length };
}

async function rebuild(pool, key) {
  const [[sk]] = await pool.query('SELECT kind, table_name FROM store_keys WHERE store_key = ?', [key]);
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

/* Every store, as text, with its meta — what the server starts from. Each table is read once. */
async function loadAll(pool) {
  const [keys] = await pool.query('SELECT store_key, kind, table_name FROM store_keys');
  const texts = {}, meta = {};
  const byKey = new Map(keys.map((k) => [k.store_key, k]));
  const lists = new Map();      // key -> {seqs, hashes, ids, bodies}
  const take = (key) => { let l = lists.get(key); if (!l) { l = { seqs: [], hashes: [], ids: [], bodies: [] }; lists.set(key, l); } return l; };
  const tables = new Set(keys.filter((k) => k.kind === 'list' || k.kind === 'family').map((k) => k.table_name));
  for (const t of tables) {
    // Streamed a table at a time, in store order.
    const sql = isGeneric(t) ? 'SELECT store_key, seq, id, body FROM ' + t + ' ORDER BY store_key, seq' : 'SELECT seq, id, body FROM ' + S.q(t) + ' ORDER BY seq';
    const [rows] = await pool.query({ sql, rowsAsArray: false });
    const own = isGeneric(t) ? null : keys.find((k) => k.table_name === t && k.kind === 'list');
    for (const r of rows) {
      const key = isGeneric(t) ? r.store_key : own && own.store_key;
      if (!key || !byKey.has(key)) continue;
      const l = take(key);
      l.seqs.push(Number(r.seq)); l.ids.push(r.id); l.bodies.push(r.body); l.hashes.push(hash(r.body));
    }
  }
  keys.filter((k) => k.kind === 'list' || k.kind === 'family').forEach((k) => {
    const l = lists.get(k.store_key) || { seqs: [], hashes: [], ids: [], bodies: [] };
    texts[k.store_key] = '[' + l.bodies.join(',') + ']';
    meta[k.store_key] = { kind: k.kind, table: k.table_name, seqs: l.seqs, hashes: l.hashes, ids: l.ids, count: l.seqs.length };
  });
  const [ents] = await pool.query('SELECT store_key, entry_key, body FROM object_entries ORDER BY store_key, seq');
  const objs = new Map();
  ents.forEach((e) => { let o = objs.get(e.store_key); if (!o) { o = { entries: [], bodies: [] }; objs.set(e.store_key, o); } o.entries.push(e.entry_key); o.bodies.push(e.body); });
  keys.filter((k) => k.kind === 'object').forEach((k) => {
    const o = objs.get(k.store_key) || { entries: [], bodies: [] };
    texts[k.store_key] = '{' + o.entries.map((e, i) => JSON.stringify(e) + ':' + o.bodies[i]).join(',') + '}';
    meta[k.store_key] = { kind: 'object', table: 'object_entries', entries: o.entries, hashes: o.bodies.map(hash), count: o.entries.length };
  });
  const [blobs] = await pool.query('SELECT store_key, body FROM blobs');
  blobs.forEach((b) => { if (byKey.has(b.store_key)) { texts[b.store_key] = b.body; meta[b.store_key] = { kind: 'blob', table: 'blobs', count: 1 }; } });
  // The order the stores were in (store_keys has no order; the CRM does not depend on it, but keep it steady).
  const ordered = {}; Object.keys(texts).sort().forEach((k) => { ordered[k] = texts[k]; });
  return { texts: ordered, meta };
}

/* What changed in a store, record by record. Returns
     { whole: true }                         when it is simplest and safe to replace it (its kind changed,
                                             a list was reordered, or there is no room between two records)
     { blob: text }                          a file
     { object: {set: [[entry, body]], removed: [entry]}, meta }
     { rows: {insert: [[seq, body, row]], update: [[seq, body, row]], remove: [seq]}, meta }
   and the meta the store will have once these are written. */
const whole = (sh) => ({ whole: true, shape: sh, meta: wholeMeta(sh) });
function diffStore(meta, key, text) {
  const sh = shape(key, text);
  if (!meta || meta.kind !== sh.kind || meta.table !== sh.table) return whole(sh);
  if (sh.kind === 'blob') return { blob: sh.text, meta: { kind: 'blob', table: 'blobs', count: 1 }, shape: sh };
  if (sh.kind === 'object') {
    const newHashes = sh.bodies.map(hash);
    // Same entries in the same order: only bodies may differ. Anything else (an entry added in the middle,
    // a reorder) is rewritten whole — these stores are small.
    const sameOrder = meta.entries.length <= sh.entries.length && meta.entries.every((e, i) => sh.entries[i] === e);
    if (!sameOrder) {
      const old = new Set(meta.entries), now = new Set(sh.entries);
      const removedOnly = sh.entries.every((e) => old.has(e)) && meta.entries.filter((e) => now.has(e)).every((e, i) => sh.entries[i] === e);
      if (!removedOnly) return whole(sh);
    }
    const oldIdx = new Map(meta.entries.map((e, i) => [e, i]));
    const set = [], removed = meta.entries.filter((e) => !sh.entries.includes(e));
    sh.entries.forEach((e, i) => {
      const j = oldIdx.get(e);
      if (j === undefined || meta.hashes[j] !== newHashes[i]) set.push([e, sh.bodies[i], j === undefined ? i : null]);
    });
    return { object: { set, removed }, meta: { kind: 'object', table: 'object_entries', entries: sh.entries.slice(), hashes: newHashes, count: sh.entries.length }, shape: sh };
  }
  // A list: each new record is matched to an old one with the same text (unchanged), else to an old one with
  // the same id (changed), else it is new; old records not matched are gone.
  const newHashes = sh.bodies.map(hash), newIds = sh.rows.map(idOf);
  const byHash = new Map();
  meta.hashes.forEach((h, i) => { let q = byHash.get(h); if (!q) { q = []; byHash.set(h, q); } q.push(i); });
  const usedOld = new Uint8Array(meta.hashes.length);
  const match = new Array(sh.bodies.length).fill(-1), changed = new Uint8Array(sh.bodies.length);
  newHashes.forEach((h, i) => {
    const q = byHash.get(h);
    while (q && q.length) { const j = q.shift(); if (!usedOld[j]) { usedOld[j] = 1; match[i] = j; break; } }
  });
  const byId = new Map();
  meta.ids.forEach((id, j) => { if (id !== null && id !== undefined && !usedOld[j]) { let q = byId.get(id); if (!q) { q = []; byId.set(id, q); } q.push(j); } });
  match.forEach((m, i) => {
    if (m >= 0 || newIds[i] === null) return;
    const q = byId.get(newIds[i]);
    while (q && q.length) { const j = q.shift(); if (!usedOld[j]) { usedOld[j] = 1; match[i] = j; changed[i] = 1; break; } }
  });
  // Sequence numbers: kept records keep theirs; they must still be in order, and new ones must fit between.
  const seqs = new Array(sh.bodies.length);
  let prev = 0;
  for (let i = 0; i < match.length; i++) {
    if (match[i] < 0) continue;
    const s = meta.seqs[match[i]];
    if (s <= prev) return whole(sh);              // reordered
    seqs[i] = s; prev = s;
  }
  for (let i = 0; i < seqs.length;) {
    if (seqs[i] !== undefined) { i++; continue; }
    let j = i; while (j < seqs.length && seqs[j] === undefined) j++;   // new records i..j-1
    const lo = i ? seqs[i - 1] : 0;
    const hi = j < seqs.length ? seqs[j] : lo + (j - i + 1) * SEQ_STEP;
    const step = Math.floor((hi - lo) / (j - i + 1));
    if (step < 1) return whole(sh);               // no room between them
    for (let k = i; k < j; k++) seqs[k] = lo + step * (k - i + 1);
    i = j;
  }
  const insert = [], update = [], remove = [];
  match.forEach((m, i) => {
    if (m < 0) insert.push([seqs[i], sh.bodies[i], sh.rows[i]]);
    else if (changed[i]) update.push([seqs[i], sh.bodies[i], sh.rows[i]]);
  });
  meta.seqs.forEach((s, j) => { if (!usedOld[j]) remove.push([s, meta.ids[j]]); });
  return { rows: { insert, update, remove }, meta: { kind: sh.kind, table: sh.table, seqs, hashes: newHashes, ids: newIds, count: seqs.length }, shape: sh };
}

/* A record-level write must touch exactly the rows it expects. If it does not, what this server last
   wrote and what MySQL holds are out of step (which should not happen): the transaction is undone and
   the caller rewrites the store whole, which is always right. */
class OutOfStep extends Error {
  constructor(key, want, got) { super(key + ': MySQL is out of step with this server (' + got + ' rows where ' + want + ' expected)'); this.code = 'OUT_OF_STEP'; this.storeKey = key; }
}
const expect = (n, key) => ([r]) => { if (r.affectedRows !== n) throw new OutOfStep(key, n, r.affectedRows); };

/* Write one store's changes. Returns the number of records written. */
async function applyDiff(conn, key, d) {
  if (d.whole) return { meta: await writeWholeStore(conn, key, d.shape.text !== undefined ? d.shape.text : null, d.shape, d.meta), whole: true };
  let n = 0;
  if (d.blob !== undefined) {
    await conn.query('UPDATE blobs SET body = ?, row_version = row_version + 1 WHERE store_key = ?', [d.blob, key]).then(expect(1, key));
    n = 1;
  } else if (d.object) {
    for (const k of d.object.removed) await conn.query('DELETE FROM object_entries WHERE store_key = ? AND entry_key = ?', [key, k]).then(expect(1, key));
    for (const [k, body, newPos] of d.object.set) {
      if (newPos === null) await conn.query('UPDATE object_entries SET body = ?, row_version = row_version + 1 WHERE store_key = ? AND entry_key = ?', [body, key, k]).then(expect(1, key));
      else {
        const [[m]] = await conn.query('SELECT COALESCE(MAX(seq), -1) AS s FROM object_entries WHERE store_key = ?', [key]);
        await conn.query('INSERT INTO object_entries (store_key, entry_key, seq, body) VALUES (?,?,?,?)', [key, k, Number(m.s) + 1, body]);
      }
    }
    n = d.object.set.length + d.object.removed.length;
  } else if (d.rows) {
    const t = d.meta.table, gen = isGeneric(t), T = gen ? t : S.q(t);
    const where = gen ? ' AND store_key = ?' : '';
    const kp = gen ? [key] : [];
    const { insert, update, remove } = d.rows;
    for (let i = 0; i < remove.length; i += 1000) {
      const part = remove.slice(i, i + 1000).map((r) => r[0]);
      await conn.query('DELETE FROM ' + T + ' WHERE seq IN (?)' + where, [part].concat(kp)).then(expect(part.length, key));
      if (!gen) await conn.query('DELETE FROM record_people WHERE tbl = ? AND seq IN (?)', [t, part]);
    }
    for (const [seq, body, row] of update) {
      await conn.query('UPDATE ' + T + ' SET body = ?, row_version = row_version + 1 WHERE seq = ?' + where, [body, seq].concat(kp)).then(expect(1, key));
      if (!gen) {
        await conn.query('DELETE FROM record_people WHERE tbl = ? AND seq = ?', [t, seq]);
        const ppl = S.peopleOf(key, row);
        if (ppl.length) await conn.query('INSERT IGNORE INTO record_people (tbl, seq, person) VALUES ' + ppl.map(() => '(?,?,?)').join(','), [].concat(...ppl.map((p) => [t, seq, p])));
      }
    }
    if (insert.length) await insertRows(conn, key, t, insert.map((r) => r[0]), insert.map((r) => r[1]), insert.map((r) => r[2]));
    n = insert.length + update.length + remove.length;
  }
  await conn.query('UPDATE store_keys SET version = version + 1, canonical = ? WHERE store_key = ? AND kind = ? AND table_name = ?', [d.shape.canonical, key, d.meta.kind, d.meta.table]).then(expect(1, key));
  return { meta: d.meta, records: n };
}

module.exports = { SEQ_STEP, hash, wholeMeta, classify, shape, insertBatched, clearStore, writeWholeStore, rebuild, loadAll, diffStore, applyDiff, isGeneric };
