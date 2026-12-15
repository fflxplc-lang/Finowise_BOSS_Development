/* RECORD-LEVEL WRITES (15-12-2026). Runs on the database scope-equivalence.js filled.
   node tests/mysql/repo-writes.js */
const { makePool } = require('../../db/mysql');
const { makeRepo } = require('../../db/repo');

let fails = 0;
const ok = (cond, what) => { console.log((cond ? 'ok   ' : 'FAIL ') + what); if (!cond) fails++; };
const err = async (p) => { try { await p; return null; } catch (e) { return e; } };

const W = 'W-' + Date.now();
(async () => {
  const pool = makePool(process.env, { connectionLimit: 20 });
  const repo = makeRepo(pool);
  const team = JSON.parse(await repo.readStore('team'));
  const rmT = team.find((t) => t.id === 'USR-P030');                    // scope own, an RM
  const rm = { email: rmT.email, role: 'user', member_id: rmT.id };
  const other = { email: team[31].email, role: 'user', member_id: team[31].id };
  const admin = { email: 'admin@perf.test', role: 'admin', member_id: '' };
  const [[v0]] = await pool.query("SELECT version FROM store_keys WHERE store_key='tasks'");

  // 1. add a record of one's own; it is there for its owner and not for a colleague
  const a = await repo.insert(rm, 'tasks', { id: W, assignTo: rm.member_id, description: 'call back', overallStatus: 'Open' }, { origin: 'test' });
  ok(a.seq > 0 && a.rowVersion === 1, 'an RM adds their own task (seq ' + a.seq + ')');
  ok((await repo.list(rm, 'tasks', { where: { id: W } })).total === 1, 'the RM sees it');
  ok((await repo.list(other, 'tasks', { where: { id: W } })).total === 0, 'a colleague with "own" scope does not');

  // 2. change one field; the rest of the record is kept
  const b = await repo.update(rm, 'tasks', a.seq, { set: { overallStatus: 'In Progress' } }, 1);
  ok(b.rowVersion === 2 && b.record.description === 'call back' && b.record.overallStatus === 'In Progress', 'a change moves one field and keeps the rest');

  // 3. a stale save is refused and handed the record as it is now
  const e3 = await err(repo.update(rm, 'tasks', a.seq, { set: { overallStatus: 'Done' } }, 1));
  ok(e3 && e3.status === 409 && e3.current && e3.current.record.overallStatus === 'In Progress', 'a save from an out-of-date copy is refused (409) with the current record');

  // 4. two saves from the same version at the same moment: exactly one lands
  const r4 = await Promise.allSettled([
    repo.update(rm, 'tasks', a.seq, { set: { note: 'first' } }, 2),
    repo.update(rm, 'tasks', a.seq, { set: { note: 'second' } }, 2)]);
  const won = r4.filter((r) => r.status === 'fulfilled');
  ok(won.length === 1 && r4.filter((r) => r.status === 'rejected' && r.reason.status === 409).length === 1, 'two simultaneous saves of one record: one lands, the other is told (no silent overwrite)');

  // 5. people changing different fields one after another both keep theirs
  const cur = await repo.get(rm, 'tasks', a.seq);
  const c1 = await repo.update(rm, 'tasks', a.seq, { set: { priority: 'High' } }, cur.rowVersion);
  const c2 = await repo.update(admin, 'tasks', a.seq, { set: { dueDate: '2026-12-31' } }, c1.rowVersion);
  ok(c2.record.priority === 'High' && c2.record.dueDate === '2026-12-31', 'two people\'s changes to different fields are both kept');

  // 6. a record outside one's scope cannot be read or changed
  const foreign = (await repo.list(admin, 'tasks', { where: { assign_to: other.member_id }, limit: 1 })).rows[0];
  ok(!!foreign, 'found a colleague\'s task');
  const e6 = await err(repo.update(rm, 'tasks', foreign.seq, { set: { overallStatus: 'Cancelled' } }, foreign.rowVersion));
  ok(e6 && e6.status === 404, 'an RM cannot change a task outside their scope (404, not even told it exists)');
  const e6b = await err(repo.get(rm, 'tasks', foreign.seq));
  ok(e6b && e6b.status === 404, '…or read it');

  // 7. the store's version moved; every change is in change_log
  const [[v1]] = await pool.query("SELECT version FROM store_keys WHERE store_key='tasks'");
  ok(Number(v1.version) > Number(v0.version), 'the tasks store version moved (' + v0.version + ' -> ' + v1.version + ')');
  const [log] = await pool.query("SELECT action, by_user FROM change_log WHERE store_key='tasks' AND record_id=? ORDER BY id", [W]);
  ok(log.length === 5 && log[0].action === 'add' && log[0].by_user === rm.email, 'change_log has every change to one record with who made it (' + log.map((l) => l.action).join(',') + ')');

  // 8. 200 people adding at once: 200 records, no two in the same place, nothing lost
  const before = (await repo.list(admin, 'tasks', { limit: 1 })).total;
  const t0 = Date.now();
  const many = await Promise.allSettled(Array.from({ length: 200 }, (_, i) => repo.insert(admin, 'tasks', { id: W + '-P' + i, assignTo: team[i % 60].id, overallStatus: 'Open' })));
  const after = (await repo.list(admin, 'tasks', { limit: 1 })).total;
  const seqs = new Set(many.filter((r) => r.status === 'fulfilled').map((r) => r.value.seq));
  const failed = many.filter((r) => r.status === 'rejected');
  ok(!failed.length && seqs.size === 200 && after - before === 200, '200 simultaneous adds: ' + seqs.size + ' distinct records, ' + (after - before) + ' more in the table, ' + failed.length + ' failed (' + (Date.now() - t0) + ' ms)' + (failed[0] ? ' — ' + failed[0].reason.message : ''));

  // 9. 200 simultaneous changes to 200 different records all land
  const ps = many.map((r) => r.value);
  const t9 = Date.now();
  const upd = await Promise.allSettled(ps.map((p) => repo.update(admin, 'tasks', p.seq, { set: { overallStatus: 'Completed' } }, 1)));
  ok(upd.every((r) => r.status === 'fulfilled'), '200 simultaneous changes to different records all land (' + (Date.now() - t9) + ' ms)' + (upd.find((r) => r.status === 'rejected') ? ' — ' + upd.find((r) => r.status === 'rejected').reason.message : ''));

  // 10. remove
  const e10 = await err(repo.remove(rm, 'tasks', a.seq, null));
  ok(e10 && e10.status === 403, 'an RM without Delete permission on DST cannot remove even their own task, as today (' + (e10 && e10.message) + ')');
  const rmv = await repo.remove(admin, 'tasks', a.seq, null);
  ok(rmv.removed && (await repo.list(admin, 'tasks', { where: { id: W } })).total === 0, 'an admin removes it, and only it');
  for (const p of ps) await repo.remove(admin, 'tasks', p.seq, null);

  // 11. someone with no permission for a module is refused by the same rule as today
  const noPerm = team.find((t) => t.id === 'USR-P035');
  await repo.update(admin, 'team', (await repo.list(admin, 'team', { where: { id: noPerm.id } })).rows[0].seq, { set: { perms: {} } }, null);
  const e11 = await err(repo.insert({ email: noPerm.email, role: 'user', member_id: noPerm.id }, 'clients', { id: W + '-C', rmName: team[31].id, cmsName: 'X' }));
  ok(e11 && e11.status === 403, 'someone without CMS Create permission cannot add a client for a colleague, as today (403: ' + (e11 && e11.message) + ')');

  await pool.end();
  console.log(fails ? 'FAILED — ' + fails : 'PASSED');
  if (fails) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exit(1); });
