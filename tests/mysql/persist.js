/* SAVES GO TO MYSQL AND NOTHING IS LOST (16-12-2026).
   Drives db/persist.js as the server does: random edits to stores of every kind (rows added, changed,
   removed, reordered; settings entries; files; stores created and deleted), schedule() after each,
   sometimes many before the save runs. Some rounds are made to fail (MySQL "away"), which must keep
   the changes and write them later. At the end MySQL, read fresh, must equal the server's stores
   byte for byte. Runs with the diff worker and inline.
   Needs a MySQL database it may write to.   node tests/mysql/persist.js [edits] */
const { makePool, inTransaction } = require('../../db/mysql');
const { migrate } = require('../../db/migrations');
const ST = require('../../db/stores');
const { makePersister } = require('../../db/persist');

let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const ri = (n) => Math.floor(rnd() * n);
const pick = (a) => a[ri(a.length)];
let uid = 0;
const row = () => (ri(8) === 0 ? { note: 'no id ' + uid++ } : { id: 'P' + uid++, clientId: 'C' + ri(5), assignTo: 'U' + ri(3), txt: 'é😀 ' + ri(1000) });
function mutate(text) {
  let v; try { v = JSON.parse(text); } catch (e) { return 'data:' + ri(1e6); }
  if (Array.isArray(v)) {
    const op = ri(7);
    if (op === 0 || !v.length) v.push(row());
    else if (op === 1) v.splice(ri(v.length + 1), 0, row());
    else if (op === 2) { const i = ri(v.length); v[i] = Object.assign({}, v[i], { txt: 'edited ' + ri(1e6) }); }
    else if (op === 3) v.splice(ri(v.length), 1);
    else if (op === 4) { const i = ri(v.length), j = ri(v.length); const t = v[i]; v[i] = v[j]; v[j] = t; }
    else if (op === 5) for (let k = 0; k < 20; k++) v.push(row());
    else v.unshift(row());
    return JSON.stringify(v);
  }
  if (v && typeof v === 'object') {
    const ks = Object.keys(v), op = ri(4);
    if (op === 0 || !ks.length) v['k' + ri(40)] = { n: ri(100) };
    else if (op === 1) v[pick(ks)] = ri(10);
    else if (op === 2) delete v[pick(ks)];
    else { const n = { ['front' + ri(9)]: 1 }; Object.assign(n, v); v = n; }
    return JSON.stringify(v);
  }
  return JSON.stringify([row()]);
}

async function run(pool, inline, edits) {
  const pfx = 'ptest' + (inline ? 'I' : 'W') + '.';
  const [old] = await pool.query('SELECT store_key FROM store_keys WHERE store_key LIKE ?', [pfx + '%']);
  for (const { store_key: k } of old) await inTransaction(pool, async (c) => { await ST.clearStore(c, k); await c.query('DELETE FROM store_keys WHERE store_key = ?', [k]); });
  // 'tasks'-like names use the generic tables; the entity tables are exercised by tests/mysql/store-diff.js.
  const store = {};
  const init = { list1: '[]', list2: JSON.stringify([row(), row()]), obj: '{"a":1}', file: 'data:x' };
  for (const k of Object.keys(init)) { store[pfx + k] = init[k]; await inTransaction(pool, (c) => ST.writeWholeStore(c, pfx + k, init[k])); }
  const { meta } = await ST.loadAll(pool);
  const mine = {}; Object.keys(store).forEach((k) => { mine[k] = meta[k]; });
  const logs = [];
  const p = makePersister({ pool: failing, store, meta: mine, inline, retryBaseMs: 5, log: (m) => logs.push(m) });
  let made = 0, bad = 0, checks = 0, ok = true;
  // MySQL, read fresh, against the server's stores (after everything in hand is written).
  async function check() {
    failNext = 0;
    ok = (await p.flushNow(120000)) && ok;
    const fresh = (await ST.loadAll(pool)).texts;
    const all = new Set(Object.keys(store).concat(Object.keys(fresh).filter((k) => k.startsWith(pfx))));
    for (const k of all) if (store[k] !== fresh[k]) { bad++; if (bad <= 5) console.log('  DIFFERS', k, String(store[k]).slice(0, 100), '|', String(fresh[k]).slice(0, 100)); }
    checks++;
    return all.size;
  }
  for (let e = 0; e < edits; e++) {
    const ks = Object.keys(store);
    const op = ri(40);
    if (op === 0) store[pfx + 'new' + ri(20)] = rnd() < 0.5 ? JSON.stringify([row()]) : '{"z":1}';
    else if (op === 1 && ks.length > 4) delete store[pick(ks)];
    else { const k = pick(ks); store[k] = mutate(store[k]); }
    if (ri(150) === 0) failNext = 1 + ri(2);           // MySQL away for the next round or two
    p.schedule(); made++;
    if (ri(3) === 0) await new Promise((r) => setTimeout(r, ri(4)));     // let a save run, or not
    if (ri(60) === 0) await new Promise((r) => setTimeout(r, 40));
    if (e % 250 === 249) await check();
  }
  // Last, small edits in place (no reorder), each saved on its own: these go record by record.
  for (let e = 0; e < 40; e++) {
    const k = pick(Object.keys(store));
    let v; try { v = JSON.parse(store[k]); } catch (x) { continue; }
    if (Array.isArray(v) && v.length) { const i = ri(v.length); v[i] = Object.assign({}, v[i], { txt: 'last ' + e }); v.push(row()); }
    else if (v && typeof v === 'object' && !Array.isArray(v)) { const ks = Object.keys(v); if (ks.length) v[ks[0]] = 'last ' + e; }
    store[k] = JSON.stringify(v);
    p.schedule();
    await p.flushNow(60000);
  }
  const n = await check();
  const st = p.status();
  console.log((inline ? 'inline' : 'worker') + ': ' + made + ' edits, ' + st.rounds + ' rounds, ' + st.records + ' records, ' + st.wholeRewrites + ' whole; failed rounds seen: ' +
    logs.filter((l) => /could not save/.test(l)).length + '; out of step: ' + logs.filter((l) => /out of step/.test(l)).length + '; flushed: ' + ok + '; ' + checks + ' checks of ' + n + ' stores, differing ' + bad);
  return bad === 0 && ok && st.unsavedStores === 0 && !logs.some((l) => /out of step/.test(l));
}

let failNext = 0;
let failing;
(async () => {
  const edits = Number(process.argv[2]) || 1500;
  const pool = makePool(process.env, { connectionLimit: 4 });
  await migrate(pool);
  failing = Object.create(pool);
  failing.getConnection = async function () {
    if (failNext > 0) { failNext--; throw Object.assign(new Error('test: MySQL is away'), { code: 'ECONNREFUSED' }); }
    return pool.getConnection();
  };
  const a = await run(pool, false, edits);
  const b = await run(pool, true, edits);
  await pool.end();
  console.log(a && b ? 'PASSED' : 'FAILED');
  process.exit(a && b ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
