/* The connection pool. Settings come from the environment, which on the
   server is app.env (CRM_MYSQL_HOST, _PORT, _DATABASE, _USER, _PASSWORD);
   nothing here, or anywhere in the repo, holds a password. mysql2 is plain
   JavaScript: no native build at install time. */
const mysql = require('mysql2/promise');

function settings(env) {
  env = env || process.env;
  const s = {
    host: env.CRM_MYSQL_HOST || '127.0.0.1',
    port: Number(env.CRM_MYSQL_PORT) || 3306,
    database: env.CRM_MYSQL_DATABASE || '',
    user: env.CRM_MYSQL_USER || '',
    password: env.CRM_MYSQL_PASSWORD || '',
    socket: env.CRM_MYSQL_SOCKET || '',
  };
  /* MySQL on the same machine is reached through its local socket, never the network. The socket is
     also what lets MySQL 8.4's default sign-in (caching_sha2_password) complete without TLS. */
  if (!s.socket && /^(127\.0\.0\.1|localhost)$/.test(s.host)) {
    const fs = require('fs');
    const found = ['/var/run/mysqld/mysqld.sock', '/run/mysqld/mysqld.sock', '/tmp/mysql.sock'].find((f) => { try { return fs.statSync(f).isSocket(); } catch (e) { return false; } });
    if (found) s.socket = found;
  }
  return s;
}
function configured(env) { const s = settings(env); return !!(s.database && s.user); }

function makePool(env, extra) {
  const s = settings(env);
  if (!s.database || !s.user) throw new Error('MySQL is not configured: set CRM_MYSQL_DATABASE and CRM_MYSQL_USER (and _PASSWORD) in app.env.');
  return mysql.createPool(Object.assign({
    ...(s.socket ? { socketPath: s.socket } : { host: s.host, port: s.port }), database: s.database, user: s.user, password: s.password,
    connectionLimit: Number(env && env.CRM_MYSQL_POOL || process.env.CRM_MYSQL_POOL) || 10,
    waitForConnections: true, queueLimit: 0,
    charset: 'utf8mb4_0900_ai_ci',
    supportBigNumbers: true, bigNumberStrings: true,
    dateStrings: true,
    timezone: 'Z',
    enableKeepAlive: true,
  }, extra || {}));
}

/* Run fn(conn) inside one transaction: all of it lands, or none of it. */
/* MySQL can still give up on a transaction that waited on another (deadlock, or a lock wait that ran
   out of time). Nothing of it was written, so it is simply run again, a few times. */
const RETRY = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
async function inTransaction(pool, fn) {
  for (let attempt = 1; ; attempt++) {
    try { return await inTransactionOnce(pool, fn); }
    catch (e) {
      if (!RETRY.has(e && e.code) || attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 5 * attempt + Math.floor(Math.random() * 10)));
    }
  }
}
async function inTransactionOnce(pool, fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try { await conn.rollback(); } catch (e2) { /* the connection may be gone; the error that matters is e */ }
    throw e;
  } finally { conn.release(); }
}

module.exports = { settings, configured, makePool, inTransaction };
