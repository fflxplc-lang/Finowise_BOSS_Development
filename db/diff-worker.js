/* WORKING OUT WHAT CHANGED, OFF THE SERVER'S MAIN THREAD (16-12-2026).

   Before a save goes to MySQL, db/persist.js needs the records that changed
   in each store it touched (db/stores.js diffStore). That means reading the
   store's whole text and hashing every record: about a tenth of a second
   for a 5 MB client list, during which a server on one thread answers
   nobody. This worker does it instead, and holds what each store looked
   like when it was last written (its meta), so the server does not.

   Messages (one round at a time, in order — db/persist.js never overlaps):
     init   {meta}           what was loaded at start; without it, read from MySQL
     diff   {id, jobs}       jobs: [{k, text}]  →  {type:'diffs', id, results}
     commit {id, keys}       these stores are now in MySQL: their new meta counts
     abort  {id}             nothing of that round was written
     forget {keys}           MySQL was out of step for these: next save rewrites them whole
   If this worker stops, the next one reads the meta from MySQL, which holds
   exactly what was committed. */
const { parentPort, workerData } = require('worker_threads');
const ST = require('./stores');
const { makeDiffer } = require('./differ');

let differ = null;
const ready = (async () => {
  let meta = workerData && workerData.meta;
  if (!meta) {
    const pool = require('./mysql').makePool(process.env);
    try { meta = (await ST.loadAll(pool)).meta; } finally { await pool.end().catch(() => {}); }
  }
  differ = makeDiffer(meta);
  parentPort.postMessage({ type: 'ready' });
})().catch((e) => { parentPort.postMessage({ type: 'fatal', message: e.message }); process.exit(1); });

parentPort.on('message', async (m) => {
  await ready;
  if (m.type === 'diff') {
    try { parentPort.postMessage({ type: 'diffs', id: m.id, results: differ.diff(m.id, m.jobs) }); }
    catch (e) { differ.abort(m.id); parentPort.postMessage({ type: 'error', id: m.id, message: e.message }); }
  } else if (m.type === 'commit') differ.commit(m.id, m.keys);
  else if (m.type === 'abort') differ.abort(m.id);
  else if (m.type === 'forget') differ.forget(m.keys);
});
