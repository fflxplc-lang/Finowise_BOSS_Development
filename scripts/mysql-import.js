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

const ST = require('../db/stores');
async function maxPacket(pool) {
  const [[r]] = await pool.query("SELECT @@max_allowed_packet AS m");
  return Number(r.m);
}

/* Put one store into MySQL, replacing what an earlier run put there. */
async function importStore(pool, key, text) {
  return inTransaction(pool, async (conn) => {
    const m = await ST.writeWholeStore(conn, key, text);
    return { kind: m.kind, table: m.table, records: m.count };
  });
}
const clearStore = ST.clearStore, rebuild = ST.rebuild;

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
