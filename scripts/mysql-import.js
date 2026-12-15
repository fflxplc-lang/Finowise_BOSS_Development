#!/usr/bin/env node
/* COPY data.json INTO MYSQL, AND PROVE THE COPY (15-12-2026).

     node scripts/mysql-import.js <path to data.json>              copy, then check
     node scripts/mysql-import.js <path to data.json> --check-only  check only

   data.json is opened read-only and never written, moved or deleted. The
   copy can be run any number of times: each run replaces what the last one
   put in MySQL, store by store, so the database always mirrors the file it
   was given.

   The check is the strongest one available: every store is rebuilt from
   MySQL — rows in their order, entries in their order — and compared with
   the store's text in data.json byte for byte. A store that matches has, by
   construction, the same records, the same IDs, the same mappings and the
   same totals. The run prints a line per store and ends PASSED or FAILED;
   it exits non-zero on FAILED, and the result is kept in import_runs.

   The MySQL settings come from the environment (app.env on the server). */
const fs = require('fs'), crypto = require('crypto'), path = require('path');
const { makePool, inTransaction } = require('../db/mysql');
const { migrate } = require('../db/migrations');
const S = require('../db/schema');

const BATCH_BYTES = 4 * 1024 * 1024;
const SEQ_STEP = 1024;   // gaps, so a record can later be placed between two without renumbering

function classify(key, value) {
  const fam = S.FAMILY_RE.exec(key);
  if (fam) return Array.isArray(value) ? { kind: 'family', table: 'family_rows' } : { kind: 'blob', table: 'blobs' };
  if (Array.isArray(value)) return S.ENTITIES[key] ? { kind: 'list', table: S.tableOf(key) } : { kind: 'list', table: 'list_rows' };
  if (value && typeof value === 'object') return { kind: 'object', table: 'object_entries' };
  return { kind: 'blob', table: 'blobs' };
}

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

async function maxPacket(pool) {
  const [[r]] = await pool.query("SELECT @@max_allowed_packet AS m");
  return Number(r.m);
}

/* Put one store into MySQL, replacing what an earlier run put there. */
async function importStore(pool, key, text) {
  let value, parsed = true;
  try { value = JSON.parse(text); } catch (e) { parsed = false; }
  const c = parsed ? classify(key, value) : { kind: 'blob', table: 'blobs' };
  const canonical = parsed && JSON.stringify(value) === text ? 1 : 0;
  let records = 0;
  await inTransaction(pool, async (conn) => {
    await clearStore(conn, key);
    if (c.kind === 'blob') {
      await conn.query('INSERT INTO blobs (store_key, body) VALUES (?, ?)', [key, text]);
      records = 1;
    } else if (c.kind === 'object') {
      const entries = Object.keys(value).map((k, i) => [key, k, i, JSON.stringify(value[k])]);
      await insertBatched(conn, 'INSERT INTO object_entries (store_key, entry_key, seq, body) VALUES ', entries,
        (e) => ({ sql: '(?,?,?,?)', params: e, size: e[3].length + e[1].length + 64 }));
      records = entries.length;
    } else {
      const rows = value.map((r, i) => [(i + 1) * SEQ_STEP, JSON.stringify(r === undefined ? null : r)]);
      if (c.table === 'list_rows' || c.table === 'family_rows') {
        await insertBatched(conn, 'INSERT INTO ' + c.table + ' (store_key, seq, body) VALUES ', rows,
          (r) => ({ sql: '(?,?,?)', params: [key, r[0], r[1]], size: r[1].length + 64 }));
      } else {
        await insertBatched(conn, 'INSERT INTO ' + S.q(c.table) + ' (seq, body) VALUES ', rows,
          (r) => ({ sql: '(?,?)', params: r, size: r[1].length + 32 }));
        const people = [];
        value.forEach((r, i) => S.peopleOf(key, r).forEach((p) => people.push([c.table, (i + 1) * SEQ_STEP, p])));
        await insertBatched(conn, 'INSERT IGNORE INTO record_people (tbl, seq, person) VALUES ', people,
          (p) => ({ sql: '(?,?,?)', params: p, size: p[2].length + 64 }));
      }
      records = rows.length;
    }
    await conn.query('INSERT INTO store_keys (store_key, kind, table_name, version, canonical) VALUES (?,?,?,1,?) ' +
      'ON DUPLICATE KEY UPDATE kind=VALUES(kind), table_name=VALUES(table_name), version=version+1, canonical=VALUES(canonical)',
      [key, c.kind, c.table, canonical]);
  });
  return { kind: c.kind, table: c.table, records, canonical };
}

/* Remove whatever an earlier run left for this store, wherever it was. */
async function clearStore(conn, key) {
  const [[sk]] = await conn.query('SELECT kind, table_name FROM store_keys WHERE store_key = ?', [key]);
  if (sk) {
    if (sk.kind === 'blob') await conn.query('DELETE FROM blobs WHERE store_key = ?', [key]);
    else if (sk.kind === 'object') await conn.query('DELETE FROM object_entries WHERE store_key = ?', [key]);
    else if (sk.table_name === 'list_rows' || sk.table_name === 'family_rows') await conn.query('DELETE FROM ' + sk.table_name + ' WHERE store_key = ?', [key]);
    else await conn.query('DELETE FROM ' + S.q(sk.table_name));
  }
  if (S.ENTITIES[key]) await conn.query('DELETE FROM record_people WHERE tbl = ?', [S.tableOf(key)]);
  // A store keeps its table across runs; this also clears an entity table a crashed run left half-filled.
  if (S.ENTITIES[key]) await conn.query('DELETE FROM ' + S.q(S.tableOf(key)));
}

/* Rebuild a store's text from MySQL, exactly as the CRM would hold it. */
async function rebuild(pool, key) {
  const [[sk]] = await pool.query('SELECT kind, table_name FROM store_keys WHERE store_key = ?', [key]);
  if (!sk) return undefined;
  if (sk.kind === 'blob') { const [[b]] = await pool.query('SELECT body FROM blobs WHERE store_key = ?', [key]); return b ? b.body : undefined; }
  if (sk.kind === 'object') {
    const [rows] = await pool.query('SELECT entry_key, body FROM object_entries WHERE store_key = ? ORDER BY seq', [key]);
    return '{' + rows.map((r) => JSON.stringify(r.entry_key) + ':' + r.body).join(',') + '}';
  }
  const [rows] = sk.table_name === 'list_rows' || sk.table_name === 'family_rows'
    ? await pool.query('SELECT body FROM ' + sk.table_name + ' WHERE store_key = ? ORDER BY seq', [key])
    : await pool.query('SELECT body FROM ' + S.q(sk.table_name) + ' ORDER BY seq');
  return '[' + rows.map((r) => r.body).join(',') + ']';
}

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

(async () => {
  const file = process.argv[2];
  const checkOnly = process.argv.includes('--check-only');
  if (!file) { console.error('usage: node scripts/mysql-import.js <data.json> [--check-only]'); process.exit(2); }
  const raw = fs.readFileSync(file);                          // read only; the file is never opened for writing
  const fileSha = sha(raw);
  const data = JSON.parse(raw.toString('utf8'));
  const keys = Object.keys(data);
  console.log('source  ' + path.resolve(file) + '\n        ' + (raw.length / 1e6).toFixed(1) + ' MB, ' + keys.length + ' stores, sha256 ' + fileSha);

  const pool = makePool(process.env, { connectionLimit: 4 });
  try {
    await migrate(pool, (m) => console.log(m));
    const packet = await maxPacket(pool);
    const tooBig = keys.filter((k) => typeof data[k] === 'string' && Buffer.byteLength(data[k]) + 1024 > packet);
    if (tooBig.length && !checkOnly) {
      // A single value has to fit in one MySQL packet. Say so plainly rather than fail halfway.
      throw new Error('MySQL max_allowed_packet is ' + Math.round(packet / 1e6) + ' MB and ' + tooBig.length + ' store(s) are larger (' +
        tooBig.slice(0, 5).join(', ') + '). Raise it in /etc/mysql/mysql.conf.d/mysqld.cnf (max_allowed_packet = 256M) and restart MySQL.');
    }
    const [run] = await pool.query('INSERT INTO import_runs (source_file, source_sha256, source_bytes, stores) VALUES (?,?,?,?)',
      [path.resolve(file), fileSha, raw.length, keys.length]);
    const runId = run.insertId;
    const t0 = Date.now();
    let records = 0;
    const kinds = {};
    if (!checkOnly) {
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const text = data[k];
        if (typeof text !== 'string') throw new Error('store ' + k + ' is not text in data.json — not a CRM data file?');
        const r = await importStore(pool, k, text);
        records += r.records;
        kinds[r.kind] = (kinds[r.kind] || 0) + 1;
        if ((i + 1) % 250 === 0 || i === keys.length - 1) process.stdout.write('\r        copied ' + (i + 1) + ' / ' + keys.length + ' stores, ' + records + ' records');
      }
      process.stdout.write('\n');
      // A store that was in an earlier file but is not in this one is not carried over.
      const [old] = await pool.query('SELECT store_key FROM store_keys');
      const here = new Set(keys);
      for (const o of old) if (!here.has(o.store_key)) await inTransaction(pool, async (conn) => { await clearStore(conn, o.store_key); await conn.query('DELETE FROM store_keys WHERE store_key = ?', [o.store_key]); });
      console.log('copied  ' + JSON.stringify(kinds) + ' in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
    }

    // ---- the check ----
    const report = { exact: 0, sameValue: 0, failed: [], missing: [], extra: [] };
    const lines = [];
    for (const k of keys) {
      const text = data[k];
      const back = await rebuild(pool, k);
      if (back === undefined) { report.missing.push(k); continue; }
      if (back === text) { report.exact++; continue; }
      let same = false;
      try { same = JSON.stringify(JSON.parse(text)) === JSON.stringify(JSON.parse(back)); } catch (e) { same = false; }
      if (same) { report.sameValue++; lines.push('  same values, different spacing: ' + k); }
      else report.failed.push(k);
    }
    const [inDb] = await pool.query('SELECT store_key FROM store_keys');
    const fileKeys = new Set(keys);
    report.extra = inDb.map((r) => r.store_key).filter((k) => !fileKeys.has(k));
    // Record counts per collection, for the people reading the report.
    const counts = {};
    for (const k of Object.keys(S.ENTITIES)) {
      if (!(k in data)) continue;
      let n = 0; try { const v = JSON.parse(data[k]); n = Array.isArray(v) ? v.length : 0; } catch (e) { /* counted as 0 */ }
      const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM ' + S.q(S.tableOf(k)));
      counts[k] = { file: n, mysql: Number(c.n) };
      if (n !== Number(c.n) && !report.failed.includes(k)) report.failed.push(k);
    }
    const ok = !report.failed.length && !report.missing.length && !report.extra.length;
    lines.forEach((l) => console.log(l));
    console.log('\ncollection            in data.json   in MySQL');
    Object.entries(counts).filter(([, c]) => c.file || c.mysql).sort((a, b) => b[1].file - a[1].file)
      .forEach(([k, c]) => console.log('  ' + k.padEnd(22) + String(c.file).padStart(10) + String(c.mysql).padStart(11) + (c.file === c.mysql ? '' : '   <-- DIFFERENT')));
    console.log('\nstores  ' + keys.length + ' in data.json: ' + report.exact + ' identical byte for byte, ' + report.sameValue + ' same values (spacing only), ' +
      report.failed.length + ' different, ' + report.missing.length + ' missing; ' + report.extra.length + ' in MySQL but not in the file');
    if (report.failed.length) console.log('DIFFERENT: ' + report.failed.slice(0, 50).join(', '));
    if (report.missing.length) console.log('MISSING: ' + report.missing.slice(0, 50).join(', '));
    if (report.extra.length) console.log('EXTRA: ' + report.extra.slice(0, 50).join(', '));
    await pool.query('UPDATE import_runs SET finished_at = CURRENT_TIMESTAMP(3), records = ?, ok = ?, report = ? WHERE id = ?',
      [records || null, ok ? 1 : 0, JSON.stringify({ report, counts, checkOnly }), runId]);
    console.log('\n' + (ok ? 'PASSED' : 'FAILED') + ' — import run ' + runId + '. data.json was only read (sha256 unchanged: ' + (sha(fs.readFileSync(file)) === fileSha ? 'yes' : 'NO — it changed while this ran') + ').');
    if (!ok) process.exitCode = 1;
  } finally { await pool.end(); }
})().catch((e) => { console.error('\nimport stopped: ' + e.message); process.exit(1); });
