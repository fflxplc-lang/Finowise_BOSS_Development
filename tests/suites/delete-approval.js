/* A DELETE GOES TO THE REPORTING MANAGER FIRST.

   Somebody with a reporting manager who deletes their task or work raises
   a request; the record stays as it is until the manager approves, then
   it goes to the Recycle Bin. A rejection keeps it. An Admin, and anybody
   with no manager, deletes as before. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.home();
  let ids;

  /* Act as somebody: the page's identity, and their permission to delete
     (which is not what is being tested here). */
  const asMember = `(function(id){ window._zzWas = window._zzWas || currentUser; currentUser = id;
     window._zzCan = window._zzCan || window.can; window.can = function(){ return true; };
     window._zzMay = window._zzMay || window.mayEditRecord; window.mayEditRecord = function(){ return true; }; })`;
  const asAdmin = `(function(){ if(window._zzWas){ currentUser = window._zzWas; window._zzWas = null; }
     if(window._zzCan){ window.can = window._zzCan; window._zzCan = null; } if(window._zzMay){ window.mayEditRecord = window._zzMay; window._zzMay = null; } })`;

  await t.step('an RM who reports to the Admin, with tasks of their own', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString(), today = now.slice(0, 10);
      const boss = DB.team[0];
      const rm = {id: uid('USR'), name: 'ZZ Reporting RM', email: 'zz.rm@finowise.test', role: (DB.config.roles||[]).map(r=>r.name||r).find(r=>r && r !== ADMIN_ROLE),
        status: 'Active', parentUserId: boss.id, managerIds: [boss.id], branch: boss.branch, perms: {}, adminFlags: {}, createdAt: now, documents: [], notes: []};
      const loner = {id: uid('USR'), name: 'ZZ No Manager', email: 'zz.loner@finowise.test', role: rm.role, status: 'Active', parentUserId: null, managerIds: [],
        branch: boss.branch, perms: {}, adminFlags: {}, createdAt: now, documents: [], notes: []};
      DB.team.push(rm, loner); await save('team');
      const task = (who, d)=>({id: uid('DST'), taskType: 'Follow-up Call', description: d, overallStatus: 'Not Started', assignTo: who, createdBy: who,
        createdAt: now, assignedDate: today, dueDate: today});
      const t1 = task(rm.id, 'ZZ task one'), t2 = task(rm.id, 'ZZ task two'), t3 = task(rm.id, 'ZZ task three'), t4 = task(loner.id, 'ZZ loner task');
      const sub = Object.assign(task(rm.id, 'ZZ sub row'), {parentTaskId: t1.id});
      DB.tasks.push(t1, t2, t3, t4, sub); await save('tasks');
      return {boss: boss.id, rm: rm.id, loner: loner.id, t1: t1.id, t2: t2.id, t3: t3.id, t4: t4.id, sub: sub.id};
    });
    return 'RM reports to ' + ids.boss;
  });

  await t.step('the RM deletes a task: it becomes a request, the task stays, the manager is told', async () => {
    const r = await t.eval(async ({ids, asMember, asAdmin})=>{
      eval(asMember)(ids.rm);
      try { await softDeleteRecord('DST', ids.t1); } finally { eval(asAdmin)(); }
      const task = DB.tasks.find(x=>x.id === ids.t1);
      const q = (DB.deleteRequests || []).find(x=>x.recordId === ids.t1);
      const told = DB.notifications.some(n=>n.userId === ids.boss && n.kind === 'deleteRequest');
      /* (08-12-2026) hidden from every screen while it waits — but not deleted: not in the Recycle Bin */
      return {deleted: !!task.deletedAt && !deleteHeldPending(task), hidden: deleteHeldPending(task), flagged: task.deleteRequestId === (q && q.id), q, told};
    }, {ids, asMember, asAdmin});
    if(r.deleted) throw new Error('the task was deleted without approval');
    if(!r.hidden) throw new Error('the task is not hidden while the delete waits');
    if(!r.q || r.q.status !== 'Pending' || r.q.approvers[0] !== ids.boss || r.q.requestedBy !== ids.rm) throw new Error('no proper request: ' + JSON.stringify(r.q));
    if(!r.flagged) throw new Error('the task is not marked as waiting');
    if(!r.told) throw new Error('the manager was not notified');
    if(!t.dialogs.some(d=>/for approval/.test(d))) throw new Error('the RM was not told it went for approval');
    return 'request pending with the manager; the task hidden (not in the Recycle Bin) and marked; manager notified';
  });

  await t.step('the manager approves it from Delete Requests: then, and only then, it goes to the Recycle Bin', async () => {
    const r = await t.eval(async (ids)=>{
      navigate('deleterequests');
      await new Promise(z=>setTimeout(z, 150));
      const page = document.getElementById('content').innerText;
      const btn = [...document.querySelectorAll('#content button')].find(b=>/Approve delete/.test(b.textContent));
      btn.click();
      const toldRm = ()=>DB.notifications.some(n=>n.userId === ids.rm && /approved/.test(n.title));
      for(let i = 0; i < 30 && !(DB.tasks.find(x=>x.id === ids.t1).deletedAt && toldRm()); i++) await new Promise(z=>setTimeout(z, 100));
      const task = DB.tasks.find(x=>x.id === ids.t1);
      const q = DB.deleteRequests.find(x=>x.recordId === ids.t1);
      return {page, deletedBy: task.deletedBy, approvedBy: task.deleteApprovedBy, status: q.status,
        audit: DB.auditLog.some(a=>a.recordId === ids.t1 && /approved by manager/.test(a.action)),
        toldRm: DB.notifications.some(n=>n.userId === ids.rm && /approved/.test(n.title))};
    }, ids);
    if(!/ZZ task one/.test(r.page) || !/ZZ Reporting RM/.test(r.page)) throw new Error('the request is not listed for the manager: ' + r.page.replace(/\s+/g, ' ').slice(0, 500));
    if(r.status !== 'Approved' || r.deletedBy !== ids.rm || r.approvedBy !== ids.boss) throw new Error('not deleted as approved: ' + JSON.stringify(r));
    if(!r.audit || !r.toldRm) throw new Error('the decision was not audited or the RM not told');
    return 'listed; approved; in the Recycle Bin, deleted by the RM, approved by the manager; audited; RM told';
  });

  await t.step('a rejected delete keeps the record, with the reason', async () => {
    const r = await t.eval(async ({ids, asMember, asAdmin})=>{
      eval(asMember)(ids.rm);
      try { await softDeleteRecord('DST', ids.t2); } finally { eval(asAdmin)(); }
      const q = DB.deleteRequests.find(x=>x.recordId === ids.t2);
      const realPrompt = window.prompt; window.prompt = ()=>'still needed for the audit';
      try { await decideDeleteRequest(q.id, false); } finally { window.prompt = realPrompt; }
      const task = DB.tasks.find(x=>x.id === ids.t2);
      return {deleted: !!task.deletedAt, flag: task.deleteRequestId || '', status: q.status, note: q.note};
    }, {ids, asMember, asAdmin});
    if(r.deleted || r.flag) throw new Error('a rejected delete changed the task: ' + JSON.stringify(r));
    if(r.status !== 'Rejected' || !/audit/.test(r.note)) throw new Error('the rejection was not recorded with its reason');
    return 'kept; rejection recorded with the reason';
  });

  await t.step('bulk delete and a sub-task row go the same way', async () => {
    const r = await t.eval(async ({ids, asMember, asAdmin})=>{
      eval(asMember)(ids.rm);
      try {
        bulkSelection.DST = new Set([ids.t3]);
        await bulkDelete('DST');
        await deleteSubTaskRow(ids.t1, ids.sub);
      } finally { eval(asAdmin)(); }
      const pend = DB.deleteRequests.filter(x=>x.status === 'Pending').map(x=>x.recordId + ':' + x.kind);
      const gone = r=>!!r.deletedAt && !deleteHeldPending(r);
      return {pend, t3: gone(DB.tasks.find(x=>x.id === ids.t3)), sub: gone(DB.tasks.find(x=>x.id === ids.sub)),
        hidden: deleteHeldPending(DB.tasks.find(x=>x.id === ids.t3)) && deleteHeldPending(DB.tasks.find(x=>x.id === ids.sub))};
    }, {ids, asMember, asAdmin});
    if(r.t3 || r.sub) throw new Error('bulk or sub-task delete went through without approval');
    if(!r.hidden) throw new Error('bulk or sub-task delete not hidden while it waits');
    if(!r.pend.includes(ids.t3 + ':record') || !r.pend.includes(ids.sub + ':subtask')) throw new Error('requests: ' + r.pend.join(', '));
    return 'both raised as requests';
  });

  await t.step('the RM can withdraw a request', async () => {
    const r = await t.eval(async ({ids, asMember, asAdmin})=>{
      const q = DB.deleteRequests.find(x=>x.recordId === ids.t3 && x.status === 'Pending');
      eval(asMember)(ids.rm);
      try { await withdrawDeleteRequest(q.id); } finally { eval(asAdmin)(); }
      return {status: q.status, flag: DB.tasks.find(x=>x.id === ids.t3).deleteRequestId || ''};
    }, {ids, asMember, asAdmin});
    if(r.status !== 'Withdrawn' || r.flag) throw new Error(JSON.stringify(r));
    return 'withdrawn; the task is no longer marked';
  });

  await t.step('an Admin, and somebody with no manager, delete straight away', async () => {
    const r = await t.eval(async ({ids, asMember, asAdmin})=>{
      eval(asMember)(ids.loner);
      try { await softDeleteRecord('DST', ids.t4); } finally { eval(asAdmin)(); }
      const loner = !!DB.tasks.find(x=>x.id === ids.t4).deletedAt;
      const fresh = {id: uid('DST'), taskType: 'Follow-up Call', description: 'ZZ admin task', overallStatus: 'Not Started', assignTo: currentUser,
        createdBy: currentUser, createdAt: new Date().toISOString(), assignedDate: new Date().toISOString().slice(0, 10), dueDate: new Date().toISOString().slice(0, 10)};
      DB.tasks.push(fresh); await save('tasks');
      await softDeleteRecord('DST', fresh.id);
      return {loner, admin: !!DB.tasks.find(x=>x.id === fresh.id).deletedAt};
    }, {ids, asMember, asAdmin});
    if(!r.loner) throw new Error('somebody with no manager was made to ask');
    if(!r.admin) throw new Error('the Admin was made to ask');
    return 'both deleted directly, as before';
  });

  await t.step('nothing went wrong on the page', async () => {
    if(t.errors.length) throw new Error(t.errors.join(' | '));
    return 'no page errors';
  });
});
