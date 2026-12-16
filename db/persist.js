/* SAVING TO MYSQL, RECORD BY RECORD (16-12-2026).

   With CRM_STORAGE=mysql the server keeps working exactly as before — every
   rule it applies to a save is unchanged — but where it used to rewrite the
   whole of data.json after each change, it now calls schedule(), and this
   writes to MySQL only the records that changed:

     · it compares each store's text with the text it last wrote (the same
       string, so this costs nothing for the 3,000 stores that did not move);
     · for a store that changed, it works out which records were added,
       changed or removed (db/stores.js diffStore, run in db/diff-worker.js
       so that reading a large store does not hold the server up) and
       writes just those;
     · all of one round goes in one transaction, with the store's version
       moved and a line per record in change_log (who, what);
     · if MySQL refuses or is away, nothing is lost: the changes stay in hand
       and the round is tried again, sooner first, then every 30 seconds, and
       /api/health says how many stores are waiting.

   Rounds never overlap; changes arriving during one are written by the next. */
const path = require('path');
const { Worker } = require('worker_threads');
const ST = require('./stores');
const { inTransaction } = require('./mysql');
const { makeDiffer } = require('./differ');

/* Diffs worked out in db/diff-worker.js (inline: in this thread, for tests). */
function remoteDiffer(meta, log) {
  let worker = null, seed = meta, waiting = null;
  function start() {
    worker = new Worker(path.join(__dirname, 'diff-worker.js'), { workerData: { meta: seed } });
    seed = null;                                   // a worker started later reads MySQL instead
    worker.unref();
    worker.on('message', (m) => {
      if (m.type === 'fatal') log('mysql: diff worker could not start — ' + m.message);
      if ((m.type === 'diffs' || m.type === 'error') && waiting && waiting.id === m.id) {
        const w = waiting; waiting = null;
        if (m.type === 'diffs') w.resolve(m.results); else w.reject(new Error('diff: ' + m.message));
      }
    });
    const gone = (why) => {
      if (!worker) return;
      worker = null;
      log('mysql: diff worker stopped (' + why + '); a new one will read MySQL');
      if (waiting) { const w = waiting; waiting = null; w.reject(new Error('diff worker stopped')); }
    };
    worker.on('error', (e) => gone(e.message));
    worker.on('exit', (c) => gone('exit ' + c));
  }
  return {
    diff(id, jobs) {
      if (!worker) start();
      return new Promise((resolve, reject) => { waiting = { id, resolve, reject }; worker.postMessage({ type: 'diff', id, jobs }); });
    },
    commit(id, keys) { if (worker) worker.postMessage({ type: 'commit', id, keys }); },
    abort(id) { if (worker) worker.postMessage({ type: 'abort', id }); },
    forget(keys) { if (worker) worker.postMessage({ type: 'forget', keys }); },
  };
}
function localDiffer(meta) {
  const d = makeDiffer(meta);
  return { diff: async (id, jobs) => d.diff(id, jobs), commit: d.commit, abort: d.abort, forget: d.forget };
}

function makePersister({ pool, store, meta, log, inline, retryBaseMs }) {
  log = log || ((m) => console.log(m));
  const differ = inline ? localDiffer(meta) : remoteDiffer(meta, log);
  meta = null;                                    // held by the differ from here on
  let roundId = 0;
  const persisted = new Map(Object.keys(store).map((k) => [k, store[k]]));
  const writer = new Map();                 // store key -> who last saved it (for change_log)
  let queued = false, running = false, again = false, retryTimer = null, failures = 0;
  const stats = { rounds: 0, records: 0, wholeRewrites: 0, lastMs: 0, lastAt: null, lastError: null, lastErrorAt: null };

  function pendingKeys() {
    const out = [];
    for (const k of Object.keys(store)) if (store[k] !== persisted.get(k)) out.push(k);
    for (const k of persisted.keys()) if (!(k in store) || store[k] === undefined) out.push(k);
    return out;
  }
  function schedule() {
    if (running) { again = true; return; }
    if (queued || retryTimer) return;
    queued = true;
    setImmediate(round);
  }
  async function round() {
    queued = false;
    if (running) { again = true; return; }
    running = true; again = false;
    const t0 = Date.now();
    const keys = pendingKeys();
    const snap = keys.map((k) => ({ k, text: store[k] }));
    const id = ++roundId;
    let diffed = false;
    try {
      if (snap.length) {
        // Worked out before the transaction, from the text as it is at this moment.
        const ds = await differ.diff(id, snap);
        diffed = true;
        const work = snap.map(({ k, text }, i) => ({ k, text, d: ds[i].d || null }));
        /* One transaction for the round, as data.json was one file: all of it or none of it. If rounds keep
           failing, each store goes in its own, so one store MySQL refuses cannot hold up everybody else's. */
        const groups = failures >= 2 ? work.map((w) => [w]) : [work];
        const results = [];
        let firstError = null;
        for (const g of groups) {
          try { results.push(...await writeGroup(g)); }
          catch (e) {
            if (!firstError) firstError = e;
            if (groups.length === 1) throw e;
            if (e.storeKey && e !== firstError) differ.forget([e.storeKey]);
            log('mysql: ' + g[0].k + ' could not be saved — ' + e.message);
          }
        }
        applied(results);
        differ.commit(id, results.map((r) => r.k));
        diffed = false;
        if (firstError) throw firstError;
        stats.rounds++;
      }
      stats.lastMs = Date.now() - t0; stats.lastAt = new Date().toISOString();
      failures = 0;
    } catch (e) {
      if (diffed) differ.abort(id);
      if (e && e.storeKey) { differ.forget([e.storeKey]); log('mysql: ' + e.message + ' — it will be rewritten whole'); }
      failures++;
      stats.lastError = (e && (e.code || '') + ' ' + e.message) || String(e); stats.lastErrorAt = new Date().toISOString();
      const wait = Math.min(30000, (retryBaseMs || 500) * 2 ** Math.min(failures, 6));
      log('mysql: could not save ' + snap.length + ' store(s) (' + snap.slice(0, 5).map((s) => s.k).join(', ') + ') — ' + stats.lastError + '. Kept in memory; trying again in ' + Math.round(wait / 1000) + ' s.');
      retryTimer = setTimeout(() => { retryTimer = null; schedule(); }, wait);
    } finally {
      running = false;
      if (again && !retryTimer) schedule();
    }
  }
  function writeGroup(work) {
        return inTransaction(pool, async (conn) => {
          const out = [];
          const logRows = [];
          for (const w of work) {
            if (w.text === undefined) {                       // the store was removed
              await ST.clearStore(conn, w.k);
              await conn.query('DELETE FROM store_keys WHERE store_key = ?', [w.k]);
              logRows.push([w.k, null, 'replace', writer.get(w.k) || null, JSON.stringify({ removedStore: true })]);
              out.push({ k: w.k, removed: true });
              continue;
            }
            let r;
            try { r = await ST.applyDiff(conn, w.k, w.d); }
            catch (e) { if (e && (e.code === 'OUT_OF_STEP' || e.code === 'ER_DUP_ENTRY')) e.storeKey = w.k; throw e; }
            out.push({ k: w.k, text: w.text, meta: r.meta, whole: !!r.whole, records: r.records || 0 });
            const by = writer.get(w.k) || null;
            if (r.whole) logRows.push([w.k, null, 'replace', by, JSON.stringify({ records: r.meta.count })]);
            else if (w.d.rows) {
              w.d.rows.insert.forEach(([, , row]) => logRows.push([w.k, idOf(row), 'add', by, null]));
              w.d.rows.update.forEach(([, , row]) => logRows.push([w.k, idOf(row), 'change', by, null]));
              w.d.rows.remove.forEach(([, id]) => logRows.push([w.k, id == null ? null : String(id), 'remove', by, null]));
            } else if (w.d.object) {
              w.d.object.set.forEach(([e]) => logRows.push([w.k, String(e).slice(0, 191), 'change', by, null]));
              w.d.object.removed.forEach((e) => logRows.push([w.k, String(e).slice(0, 191), 'remove', by, null]));
            } else logRows.push([w.k, null, 'change', by, null]);
          }
          await ST.insertBatched(conn, 'INSERT INTO change_log (store_key, record_id, action, by_user, detail) VALUES ', logRows,
            (l) => ({ sql: '(?,?,?,?,?)', params: l, size: 256 + (l[4] ? l[4].length : 0) }));
          return out;
        });
  }
  /* Only once it is in MySQL is a store counted as saved. */
  function applied(results) {
    results.forEach((r) => {
      if (r.removed) { persisted.delete(r.k); return; }
      persisted.set(r.k, r.text);
      stats.records += r.records; if (r.whole) { stats.wholeRewrites++; if (r.meta.count > 2000) log('mysql: ' + r.k + ' rewritten whole (' + r.meta.count + ' records) — its order changed'); }
    });
  }
  /* Everything in hand written before the process ends (a deploy restarts the server). */
  async function flushNow(timeoutMs) {
    const until = Date.now() + (timeoutMs || 60000);
    while (Date.now() < until) {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (!running && !pendingKeys().length) return true;
      if (!running) await round(); else await new Promise((r) => setTimeout(r, 20));
    }
    return !pendingKeys().length;
  }
  function status() {
    return Object.assign({ mode: 'mysql', unsavedStores: pendingKeys().length, failing: failures > 0 }, stats);
  }
  return { schedule, flushNow, status, noteWriter: (k, by) => { if (by) writer.set(k, String(by).slice(0, 191)); }, pendingKeys };
}
const idOf = (r) => (r && typeof r === 'object' && r.id != null ? String(r.id).slice(0, 191) : null);

module.exports = { makePersister };
