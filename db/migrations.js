/* VERSIONED MIGRATIONS. Each has a number, a name and the SQL it runs;
   schema_migrations records which have run, with a checksum of their SQL, so
   a migration is never run twice and an edited one is noticed instead of
   silently skipped. Add new ones at the end; never change one that has run.

   Run:  node db/migrate.js            (applies what has not run)
         node db/migrate.js --status   (lists them) */
const crypto = require('crypto');
const S = require('./schema');

const COMMON_COLS = S.COMMON;
function genericRowTable(name, keyCol) {
  const lines = [
    '`' + keyCol + '` VARCHAR(191) NOT NULL',
    '`seq` BIGINT NOT NULL',
    '`body` LONGTEXT NOT NULL',
    '`row_version` INT NOT NULL DEFAULT 1',
    '`changed_at` TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)',
  ];
  COMMON_COLS.forEach(([col, field]) => lines.push(S.genCol(col, field)));
  lines.push('PRIMARY KEY (`' + keyCol + '`, `seq`)');
  COMMON_COLS.filter((c) => c[2]).forEach(([col]) => lines.push('KEY `ix_' + col + '` (`' + col + '`)'));
  return 'CREATE TABLE IF NOT EXISTS `' + name + '` (\n  ' + lines.join(',\n  ') + '\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci';
}

const MIGRATIONS = [
  {
    version: 1, name: 'core tables',
    sql: [
      `CREATE TABLE IF NOT EXISTS store_keys (
        store_key VARCHAR(191) NOT NULL PRIMARY KEY,
        kind ENUM('list','object','family','blob') NOT NULL,
        table_name VARCHAR(64) NOT NULL,
        version BIGINT NOT NULL DEFAULT 1,
        canonical TINYINT(1) NOT NULL DEFAULT 1,
        changed_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
      `CREATE TABLE IF NOT EXISTS object_entries (
        store_key VARCHAR(191) NOT NULL,
        entry_key VARCHAR(512) NOT NULL,
        seq INT NOT NULL,
        body LONGTEXT NOT NULL,
        row_version INT NOT NULL DEFAULT 1,
        changed_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (store_key, seq),
        KEY ix_entry (store_key, entry_key(191))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
      `CREATE TABLE IF NOT EXISTS blobs (
        store_key VARCHAR(191) NOT NULL PRIMARY KEY,
        body LONGTEXT NOT NULL,
        row_version INT NOT NULL DEFAULT 1,
        changed_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
      genericRowTable('list_rows', 'store_key'),
      genericRowTable('family_rows', 'store_key'),
      /* Every change, who made it and what it was: the audit trail the
         monthly history files keep today, queryable. */
      `CREATE TABLE IF NOT EXISTS change_log (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        store_key VARCHAR(191) NOT NULL,
        record_id VARCHAR(191) NULL,
        action ENUM('add','change','remove','replace') NOT NULL,
        by_user VARCHAR(191) NULL,
        origin VARCHAR(64) NULL,
        detail LONGTEXT NULL,
        KEY ix_store_at (store_key, at),
        KEY ix_record (record_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
      /* One row per import run: when, from which file, and whether it checked out. */
      `CREATE TABLE IF NOT EXISTS import_runs (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        started_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        finished_at TIMESTAMP(3) NULL,
        source_file VARCHAR(512) NOT NULL,
        source_sha256 CHAR(64) NOT NULL,
        source_bytes BIGINT NOT NULL,
        stores INT NULL, records BIGINT NULL,
        ok TINYINT(1) NULL,
        report LONGTEXT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ].concat(Object.keys(S.ENTITIES).map(S.entityTableSql)),
  },
  {
    /* What the access rules (access.js RULES) read a record's owner from, as indexed columns on the
       tables those rules cover; and record_people, the people a record names inside lists (a task's
       reassignment history), which a column cannot hold. */
    version: 2, name: 'owner columns and record_people',
    sql: [
      `CREATE TABLE IF NOT EXISTS record_people (
        tbl VARCHAR(64) NOT NULL,
        seq BIGINT NOT NULL,
        person VARCHAR(191) NOT NULL,
        PRIMARY KEY (tbl, person, seq),
        KEY ix_row (tbl, seq)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
    ].concat(...S.OWNER_TABLES.map((c) => {
      const t = S.q(S.tableOf(c));
      const add = S.OWNER_COLS.filter(([col]) => !S.columnsOf(c).some((x) => x.col === col));
      // One ALTER per table: the table is rebuilt once, not once per column.
      return add.length ? ['ALTER TABLE ' + t + ' ' + add.map(([col, field]) => 'ADD COLUMN ' + S.genCol(col, field)).join(', ') + ', ' +
        add.map(([col]) => 'ADD KEY ' + S.q('ix_' + col) + ' (' + S.q(col) + ')').join(', ')] : [];
    })),
  },
];

function checksum(m) { return crypto.createHash('sha256').update(m.sql.join('\n;\n')).digest('hex'); }

async function status(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INT NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, checksum CHAR(64) NOT NULL,
    applied_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  const [rows] = await pool.query('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version');
  const done = new Map(rows.map((r) => [Number(r.version), r]));
  return MIGRATIONS.map((m) => {
    const d = done.get(m.version);
    return { version: m.version, name: m.name, applied: d ? d.applied_at : null, edited: !!(d && d.checksum !== checksum(m)) };
  });
}

async function migrate(pool, log) {
  log = log || (() => {});
  const st = await status(pool);
  const edited = st.filter((s) => s.edited);
  if (edited.length) throw new Error('Migration ' + edited.map((s) => s.version).join(', ') + ' was changed after it ran. Add a new migration instead.');
  for (const m of MIGRATIONS) {
    if (st.find((s) => s.version === m.version).applied) continue;
    log('applying migration ' + m.version + ' — ' + m.name);
    // MySQL commits each CREATE TABLE by itself; every statement is IF NOT EXISTS, so a run cut short is simply run again.
    for (const sql of m.sql) await pool.query(sql);
    await pool.query('INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)', [m.version, m.name, checksum(m)]);
  }
  return status(pool);
}

module.exports = { MIGRATIONS, migrate, status, checksum };
