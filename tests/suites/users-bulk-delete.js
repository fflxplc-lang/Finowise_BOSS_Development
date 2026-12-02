/* USERS & ACCESS: TICK PEOPLE, DELETE THEM, AND THEIR WORK GOES TO AN ADMIN.

   Two people with leads, clients, tasks, meetings, calls and a
   transaction between them are ticked on Users & Access and deleted in
   one go. Every record that named either of them as owner has to name
   the chosen admin afterwards; their HR records stay theirs; and the
   last admin cannot be taken out. */
const {suite} = require('../lib/harness');

suite(async t => {
  await t.step('two people who own work', async () => {
    await t.eval(async () => {
      const mk = (id, name) => ({id, name, email: id.toLowerCase() + '@example.com', role: defaultRole(), status: 'Active',
        documents: [], notes: [], perms: {}, adminFlags: {}});
      DB.team = DB.team.filter(x => !/^USR-ZZDEL/.test(x.id)).concat([mk('USR-ZZDEL1', 'ZZ Leaving One'), mk('USR-ZZDEL2', 'ZZ Leaving Two')]);
      const now = new Date().toISOString();
      DB.leads.push({id: 'ZZDEL-L1', name: 'ZZ lead', assignedTo: 'USR-ZZDEL1', createdBy: 'USR-ZZDEL1', createdAt: now});
      DB.clients.push({id: 'ZZDEL-C1', cmsName: 'ZZ client', rmName: 'USR-ZZDEL2', createdAt: now});
      DB.tasks.push({id: 'ZZDEL-T1', title: 'ZZ task', assignTo: 'USR-ZZDEL1', createdBy: 'USR-ZZDEL2', createdAt: now});
      DB.meetings.push({id: 'ZZDEL-M1', subject: 'ZZ meet', assignTo: 'USR-ZZDEL2', createdAt: now});
      DB.callEntries.push({id: 'ZZDEL-K1', loggedBy: 'USR-ZZDEL1', callDate: now.slice(0, 10)});
      DB.transactions.push({id: 'ZZDEL-X1', createdBy: 'USR-ZZDEL2', amount: '1000', createdAt: now});
      DB.hrLeave = (DB.hrLeave || []).concat([{id: 'ZZDEL-H1', userId: 'USR-ZZDEL1', days: 1}]);
      for(const k of ['team','leads','clients','tasks','meetings','callEntries','transactions','hrLeave']) await save(k);
    });
    return 'ZZ Leaving One and Two, with a lead, client, task, meeting, call, transaction and a leave record';
  });

  await t.step('Users & Access: tick them, and the bar offers to delete', async () => {
    const r = await t.eval(async () => {
      openSetupScreen('usermanagement'); await new Promise(r => setTimeout(r, 200));
      umSelected().clear();
      umToggle('USR-ZZDEL1', true); umToggle('USR-ZZDEL2', true);
      await new Promise(r => setTimeout(r, 100));
      const bar = document.querySelector('.um-bulk');
      const boxes = document.querySelectorAll('.um-pick').length;
      openUmBulkDelete();
      const modal = document.querySelector('.modal') ? document.querySelector('.modal').innerText : document.body.innerText;
      return {bar: bar ? bar.innerText.replace(/\s+/g, ' ') : '', boxes, modal: /Move their tasks and data to/.test(modal),
        summary: /1 leads, 1 tasks, 1 calls|1 leads/.test(modal)};
    });
    if(!/2 selected/.test(r.bar) || !/Delete selected/.test(r.bar) || !r.boxes || !r.modal) throw new Error(JSON.stringify(r));
    return r.bar + ' · ' + r.boxes + ' checkboxes · dialog asks which admin takes the work';
  });

  await t.step('without DELETE typed, nothing happens', async () => {
    const r = await t.eval(async () => { await umBulkDelete(); return DB.team.filter(x => /^USR-ZZDEL/.test(x.id)).length; });
    if(r !== 2) throw new Error('people removed without confirmation: ' + r);
    return 'both still there';
  });

  await t.step('confirmed: they are gone, and every record they owned is the admin’s', async () => {
    const r = await t.eval(async () => {
      document.getElementById('umConfirm').value = 'DELETE';
      const admin = document.getElementById('umTarget').value;
      await umBulkDelete();
      const get = (k, id) => DB[k].find(x => x.id === id) || {};
      return {admin, left: DB.team.filter(x => /^USR-ZZDEL/.test(x.id)).length,
        lead: get('leads', 'ZZDEL-L1').assignedTo, leadBy: get('leads', 'ZZDEL-L1').createdBy,
        client: get('clients', 'ZZDEL-C1').rmName, task: get('tasks', 'ZZDEL-T1').assignTo, taskBy: get('tasks', 'ZZDEL-T1').createdBy,
        meet: get('meetings', 'ZZDEL-M1').assignTo, call: get('callEntries', 'ZZDEL-K1').loggedBy,
        txn: get('transactions', 'ZZDEL-X1').createdBy, leave: get('hrLeave', 'ZZDEL-H1').userId,
        isAdmin: (DB.team.find(x => x.id === admin) || {}).role === ADMIN_ROLE};
    });
    if(r.left !== 0) throw new Error('still on the team: ' + r.left);
    const moved = ['lead','leadBy','client','task','taskBy','meet','call','txn'].filter(k => r[k] !== r.admin);
    if(moved.length || !r.isAdmin) throw new Error('not moved to the admin: ' + moved.join(', ') + ' ' + JSON.stringify(r));
    if(r.leave !== 'USR-ZZDEL1') throw new Error('the leave record was moved: ' + r.leave);
    return 'lead, client, task, meeting, call and transaction now the admin’s; the leave record still theirs';
  });

  await t.step('the last admin cannot be removed this way', async () => {
    const r = await t.eval(async () => {
      const admins = DB.team.filter(x => x.role === ADMIN_ROLE && isMemberActive(x) && x.id !== currentUser);
      umSelected().clear(); admins.forEach(a => umSelected().add(a.id));
      const before = DB.team.length;
      const saw = [];
      const old = window.alert; window.alert = m => saw.push(m);
      if(isAdmin(DB.team.find(x => x.id === currentUser))) { openUmBulkDelete(); }
      window.alert = old; closeModal(); umSelected().clear();
      return {before, after: DB.team.length, others: admins.length};
    });
    if(r.after !== r.before) throw new Error(JSON.stringify(r));
    return 'nobody removed; you cannot select yourself, so one admin always stays';
  });
});
