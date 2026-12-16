/* RECORD-LEVEL SAVES REBUILD EXACTLY (16-12-2026).
   Random edits to stores of every kind; after each, only the changes are written (db/stores.js
   diffStore + applyDiff) and the store rebuilt from MySQL must equal the edited text byte for byte.
   Needs a MySQL database it may empty.   node tests/mysql/store-diff.js [rounds] */
const { makePool, inTransaction } = require('../../db/mysql');
const { migrate } = require('../../db/migrations');
const ST = require('../../db/stores');

let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const ri = (n) => Math.floor(rnd() * n);
const pick = (a) => a[ri(a.length)];
let uid = 0;
const row = () => {
  const k = ri(10);
  if (k === 0) return { note: 'no id ' + (uid++) };                       // a record without an id
  if (k === 1) return null;
  if (k === 2) return { id: 'DUP', v: uid++ };                             // ids that repeat
  return { id: 'R' + (uid++), clientId: 'C' + ri(5), assignTo: 'U' + ri(3), txt: 'é😀"\\ ' + ri(1000),
    assignHistory: rnd() < 0.3 ? [{ by: 'U' + ri(3), from: 'U' + ri(3), to: 'U' + ri(3) }] : undefined };
};
function mutateList(a) {
  a = a.slice();
  const op = ri(9);
  if (op === 0 || !a.length) a.push(row());
  else if (op === 1) a.unshift(row());
  else if (op === 2) a.splice(ri(a.length + 1), 0, row(), row());
  else if (op === 3) { const i = ri(a.length); if (a[i] && typeof a[i] === 'object') a[i] = Object.assign({}, a[i], { txt: 'edited ' + ri(1e6) }); }
  else if (op === 4) a.splice(ri(a.length), 1);
  else if (op === 5) { const i = ri(a.length), j = ri(a.length); const t = a[i]; a[i] = a[j]; a[j] = t; }   // reorder
  else if (op === 6) { for (let k = 0; k < 30; k++) a.push(row()); }      // a burst of appends
  else if (op === 7) a.reverse();
  else { const i = ri(a.length); if (a[i] && typeof a[i] === 'object') { const c = Object.assign({}, a[i]); delete c.clientId; a[i] = c; } }
  return a;
}
function mutateObj(o) {
  o = Object.assign({}, o);
  const op = ri(5), ks = Object.keys(o);
  if (op === 0 || !ks.length) o['k' + ri(50)] = { v: ri(100) };
  else if (op === 1) o[pick(ks)] = [ri(10), 'x'];
  else if (op === 2) delete o[pick(ks)];
  else if (op === 3) { const k = pick(ks); const v = o[k]; delete o[k]; o[k] = v; }       // moved to the end
  else { const n = {}; n['first' + ri(9)] = 1; Object.assign(n, o); o = n; }             // one at the front
  return o;
}

(async () => {
  const rounds = Number(process.argv[2]) || 400;
  const pool = makePool(process.env, { connectionLimit: 4 });
  await migrate(pool);
  const keys = ['tasks', 'clients', 'customList', 'assetRows.U9', 'config', 'settings', 'assetFile.U9', 'shifty'];
  for (const k of keys) await inTransaction(pool, async (c) => { await ST.clearStore(c, k); await c.query('DELETE FROM store_keys WHERE store_key = ?', [k]); });
  const state = {}, meta = {};
  const init = { tasks: [row(), row(), row()], clients: [], customList: [row()], 'assetRows.U9': [row()], config: { a: 1, b: { c: 2 } }, settings: {}, 'assetFile.U9': 'data:abc', shifty: [row()] };
  for (const k of keys) {
    state[k] = JSON.stringify(init[k]);
    meta[k] = await inTransaction(pool, (c) => ST.writeWholeStore(c, k, state[k]));
  }
  let bad = 0, written = 0, wholes = 0;
  for (let r = 0; r < rounds; r++) {
    const k = pick(keys);
    let v = JSON.parse(state[k]);
    if (k === 'assetFile.U9') v = 'data:' + ri(1e9);
    else if (k === 'shifty') v = rnd() < 0.15 ? (Array.isArray(v) ? { now: 'an object' } : [row()]) : Array.isArray(v) ? mutateList(v) : mutateObj(v);   // changes kind
    else if (Array.isArray(v)) v = mutateList(v);
    else v = mutateObj(v);
    const text = JSON.stringify(v);
    const d = ST.diffStore(meta[k], k, text);
    const out = await inTransaction(pool, (c) => ST.applyDiff(c, k, d));
    meta[k] = out.meta; state[k] = text;
    if (out.whole) wholes++; else written += out.records;
    const back = await ST.rebuild(pool, k);
    if (back !== text) { bad++; if (bad < 5) console.log('DIFFERENT after round ' + r + ' on ' + k + '\n  want ' + text.slice(0, 300) + '\n  got  ' + String(back).slice(0, 300)); }
  }
  // the meta kept in memory must also agree with what a fresh load reads
  const all = await ST.loadAll(pool);
  let metaBad = 0;
  for (const k of keys) {
    if (all.texts[k] !== state[k]) metaBad++;
    const a = all.meta[k], b = meta[k];
    if (JSON.stringify([a.kind, a.table, a.seqs, a.hashes, a.ids, a.entries]) !== JSON.stringify([b.kind, b.table, b.seqs, b.hashes, b.ids, b.entries])) { metaBad++; console.log('meta differs for ' + k); }
  }
  // record_people follows the tasks
  const [pp] = await pool.query("SELECT seq, person FROM record_people WHERE tbl = 'c_tasks' ORDER BY seq, person");
  const want = [];
  meta.tasks.seqs.forEach((s, i) => { const r0 = JSON.parse(state.tasks)[i]; require('../../db/schema').peopleOf('tasks', r0).sort().forEach((p) => want.push(s + ':' + p)); });
  const got = pp.map((p) => p.seq + ':' + p.person);
  const pBad = JSON.stringify(want.sort()) !== JSON.stringify(got.sort());
  await pool.end();
  console.log(rounds + ' random edits: ' + (rounds - bad) + ' rebuilt exactly; ' + written + ' records written one by one, ' + wholes + ' whole rewrites (reorders, kind changes); fresh load ' + (metaBad ? 'DIFFERS' : 'agrees') + '; record_people ' + (pBad ? 'DIFFERS' : 'agrees'));
  console.log(bad || metaBad || pBad ? 'FAILED' : 'PASSED');
  if (bad || metaBad || pBad) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exit(1); });
