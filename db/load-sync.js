#!/usr/bin/env node
/* Prints every store, from MySQL, as JSON on stdout: { texts: {key: text}, meta: {key: …} }.
   The server runs this once as it starts (CRM_STORAGE=mysql), as a child process, so that it can
   start the way it always has — with every store in hand before the first line that uses one —
   without being rewritten around waiting for the database. Migrations are applied first. */
const { makePool } = require('./mysql');
const { migrate } = require('./migrations');
const { loadAll } = require('./stores');

(async () => {
  const pool = makePool(process.env, { connectionLimit: 2 });
  try {
    await migrate(pool, (m) => process.stderr.write(m + '\n'));
    const all = await loadAll(pool);
    const out = JSON.stringify(all);
    await new Promise((resolve, reject) => process.stdout.write(out, (e) => (e ? reject(e) : resolve())));
  } finally { await pool.end(); }
})().catch((e) => { process.stderr.write('Could not load the stores from MySQL: ' + (e && e.message || e) + '\n'); process.exit(1); });
