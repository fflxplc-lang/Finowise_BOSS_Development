/* The meta of every store and the diffs of one round (used in db/diff-worker.js, or in the server's own
   thread when that is asked for). A round's new meta counts only once it is committed. */
const ST = require('./stores');

function makeDiffer(meta) {
  const pending = new Map();                   // round id -> Map(key -> new meta, or null when removed)
  return {
    /* Returns, per store, what db/stores.js applyDiff needs, without the store's full meta. */
    diff(id, jobs) {
      const next = new Map();
      const results = jobs.map(({ k, text }) => {
        if (text === undefined) { next.set(k, null); return { k }; }
        const d = ST.diffStore(meta[k], k, text);
        next.set(k, d.meta);
        const m = { kind: d.meta.kind, table: d.meta.table, count: d.meta.count };
        // A store written whole needs its records; otherwise only what changed travels.
        const shape = d.whole ? d.shape : { canonical: d.shape.canonical };
        return { k, d: Object.assign({}, d, { meta: m, shape }) };
      });
      pending.set(id, next);
      return results;
    },
    commit(id, keys) {
      const next = pending.get(id); pending.delete(id);
      if (!next) return;
      keys.forEach((k) => { if (!next.has(k)) return; const m = next.get(k); if (m === null) delete meta[k]; else meta[k] = m; });
    },
    abort(id) { pending.delete(id); },
    /* MySQL turned out not to hold what this store's meta says: its next save rewrites it whole. */
    forget(keys) { keys.forEach((k) => { meta[k] = undefined; }); },
    meta: () => meta,
  };
}
module.exports = { makeDiffer };
