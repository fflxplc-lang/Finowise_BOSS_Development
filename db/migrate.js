#!/usr/bin/env node
/* Apply the database migrations.  node db/migrate.js [--status]
   Reads the MySQL settings from the environment (app.env on the server). */
const { makePool } = require('./mysql');
const { migrate, status } = require('./migrations');

(async () => {
  const pool = makePool(process.env);
  try {
    const st = process.argv.includes('--status') ? await status(pool) : await migrate(pool, (m) => console.log(m));
    st.forEach((s) => console.log(String(s.version).padStart(3) + '  ' + (s.applied ? 'applied ' + s.applied : 'NOT APPLIED') + (s.edited ? '  (EDITED SINCE IT RAN)' : '') + '  ' + s.name));
  } finally { await pool.end(); }
})().catch((e) => { console.error('migrate:', e.message); process.exit(1); });
