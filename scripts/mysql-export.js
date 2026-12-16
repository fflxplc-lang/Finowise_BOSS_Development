#!/usr/bin/env node
/* MYSQL BACK TO data.json — the way back (16-12-2026).

     node scripts/mysql-export.js <new file>

   Writes every store MySQL holds into a new file in data.json's format, then
   reads the file back and checks it store by store against MySQL. It will
   not write over a file that is already there: give it a new name, check it,
   and only then put it in place (see docs/MYSQL-CUTOVER.md). Run it with the
   server stopped, so nothing changes while it is written. */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { makePool } = require('../db/mysql');
const { loadAll } = require('../db/stores');

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('usage: node scripts/mysql-export.js <new file>'); process.exit(2); }
  if (fs.existsSync(file)) { console.error(file + ' is already there. Give a new file name; nothing was written.'); process.exit(2); }
  const pool = makePool(process.env, { connectionLimit: 2 });
  try {
    const { texts } = await loadAll(pool);
    const keys = Object.keys(texts);
    const tmp = file + '.part';
    fs.writeFileSync(tmp, JSON.stringify(texts));
    // Read back what was written and compare it with MySQL, store by store.
    const back = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    const bad = keys.filter((k) => back[k] !== texts[k]).concat(Object.keys(back).filter((k) => !(k in texts)));
    if (bad.length) { fs.unlinkSync(tmp); throw new Error(bad.length + ' store(s) did not read back the same: ' + bad.slice(0, 10).join(', ')); }
    fs.renameSync(tmp, file);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    console.log('wrote ' + path.resolve(file) + ': ' + keys.length + ' stores, ' + (fs.statSync(file).size / 1e6).toFixed(1) + ' MB, sha256 ' + sha);
    console.log('PASSED — every store read back identical to MySQL');
  } finally { await pool.end(); }
})().catch((e) => { console.error('export stopped: ' + e.message); process.exit(1); });
