/* 01-01-2027 — remove_Auto.docx, QMS part: no Owner on Raise a Query; Send for approval → the Approval Manager
   approves / rejects / assigns; counts; notifications and email; automation settings; history. Synthetic ZZ data. */
const {suite} = require('../lib/harness');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  const base = t.base;
  let ids;
  await t.step('people: ZZ Meera (manager), ZZ Arjun (reports to her), ZZ Kiran (resolves queries), with accounts', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE) || 'Executive';
      const Q = {Queries: {view: 1, edit: 1, create: 1}};
      const mk = (name, extra)=>Object.assign({id: uid('USR'), name, email: name.toLowerCase().replace(/\W/g, '') + '.zzqf@finowise.test', role, status: 'Active',
        adminFlags: {}, createdAt: now, documents: [], notes: [], branch: 'Varanasi', scope: 'own', perms: Q}, extra);
      const meera = mk('ZZ QF Meera'), arjun = mk('ZZ QF Arjun', {parentUserId: meera.id, managerIds: [meera.id]}), kiran = mk('ZZ QF Kiran');
      DB.team.push(meera, arjun, kiran); await save('team');
      const pw = {};
      for(const m of [meera, arjun, kiran]){
        const r = await syncMemberAccount(m); if(!r.ok) throw new Error(r.message);
        pw[m.id] = (await (await fetch('/api/users/' + encodeURIComponent(m.id) + '/password', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: '{}'})).json()).password;
      }
      return {meera: meera.id, arjun: arjun.id, kiran: kiran.id, emails: {[meera.id]: meera.email, [arjun.id]: arjun.email, [kiran.id]: kiran.email}, pw, build: window.CRM_BUILD, admin: currentUser};
    });
    return 'Meera · Arjun → Meera · Kiran';
  });
  const as = (fn, who, arg) => t.eval(async ({who, arg, src})=>{ const me = currentUser; currentUser = who; try { return await (eval('(' + src + ')'))(arg); } finally { currentUser = me; } }, {who, arg, src: fn.toString()});
  await t.step('Raise a Query has no Owner; it offers Send for approval to the raiser’s manager, with the counts', async () => {
    const r = await as(async ()=>{
      openQueryForm(); await new Promise(z=>setTimeout(z, 80));
      const body = document.getElementById('modalBody');
      const labels = Array.from(body.querySelectorAll('label')).map(l=>l.textContent.trim());
      const send = document.getElementById('f_qSendApproval'), text = body.querySelector('.qf-form').textContent.replace(/\s+/g, ' ');
      document.getElementById('f_qSubject').value = 'ZZ QF Need the CAS statement';
      document.getElementById('f_qDescription').value = 'Client asked for the CAS of last year.';
      const res = {owner: labels.some(l=>/^Owner/.test(l)), send: !!(send && send.checked), text, counts: !!body.querySelector('#qfCountsForm')};
      await saveQuery('');
      const q = DB.queries.find(x=>x.subject === 'ZZ QF Need the CAS statement');
      res.q = q && {id: q.id, state: q.approval && q.approval.state, ap: q.approval && q.approval.approverIds, flow: (q.flow || []).map(f=>f.action), assignTo: q.assignTo || ''};
      return res;
    }, ids.arjun);
    if(r.owner || !r.send || !/ZZ QF Meera/.test(r.text) || !r.counts) throw new Error(JSON.stringify(r));
    if(!r.q || r.q.state !== 'Pending' || r.q.ap.join() !== ids.meera || r.q.flow.join() !== 'Raised,Sent for approval' || r.q.assignTo) throw new Error(JSON.stringify(r.q));
    ids.q1 = r.q.id;
    return 'no Owner · "Send for approval — to ZZ QF Meera" · ' + r.q.id + ' Pending with Meera';
  });
  await t.step('Meera is told (bell); on the server she can read Arjun’s query although it is not hers by scope', async () => {
    const notes = await t.eval(async m=>JSON.parse((await (await fetch('/api/storage/notifications', {headers: apiHeaders()})).json()).value || '[]').filter(n=>n.userId === m && /waits for your approval/.test(n.title)), ids.meera);
    const r = await fetch(base + '/login', {method: 'POST', redirect: 'manual', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: 'email=' + encodeURIComponent(ids.emails[ids.meera]) + '&password=' + encodeURIComponent(ids.pw[ids.meera])});
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    const own = 'Zz-qf-passw0rd!';
    await fetch(base + '/api/me/password', {method: 'POST', headers: {'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify({password: own, confirm: own})});
    const res = await fetch(base + '/api/storage/queries', {headers: {Cookie: cookie, 'X-CRM-Build': ids.build}});
    const j = await res.json(); const list = JSON.parse(j.value || '[]');
    if(notes.length !== 1 || !list.some(q=>q.id === ids.q1)) throw new Error(JSON.stringify({notes: notes.length, seen: list.map(q=>q.id)}));
    return 'bell: "' + notes[0].title + '" · Meera\'s own session reads ' + ids.q1;
  });
  await t.step('the Approval Manager sees it in her QMS with the counts and approves it, assigning Kiran', async () => {
    const r = await as(async I=>{
      window._qfFilter = ''; navigate('queries'); await new Promise(z=>setTimeout(z, 100));
      const card = document.getElementById('qfQueue'), row = card && card.querySelector('[data-qf-row="' + I.q1 + '"]');
      const counts = Array.from(card.querySelectorAll('.qf-chip')).map(c=>c.textContent.replace(/\s+/g, ' ').trim());
      const top = (document.getElementById('qTopN') || {}).textContent || '';
      document.getElementById('qfA_' + I.q1).value = I.kiran;
      await qfApprove(I.q1, I.kiran);
      const q = DB.queries.find(x=>x.id === I.q1);
      navigate('queries'); await new Promise(z=>setTimeout(z, 100));
      const after = Array.from(document.querySelectorAll('#qfQueue .qf-chip')).map(c=>c.textContent.replace(/\s+/g, ' ').trim());
      return {row: !!row, counts, top, after, state: q.approval.state, assignTo: q.assignTo, by: q.assignedBy, flow: q.flow.map(f=>f.action), status: q.status};
    }, ids.meera, ids);
    if(!r.row || r.counts[0] !== '1 Pending approval' || r.top !== '1') throw new Error(JSON.stringify(r));
    if(r.state !== 'Approved' || r.assignTo !== ids.kiran || r.by !== ids.meera || r.flow.join() !== 'Raised,Sent for approval,Approved,Assigned' || r.after.join('|') !== '0 Pending approval|1 Approved|0 Rejected|1 Assigned for resolution') throw new Error(JSON.stringify(r));
    return 'counts ' + r.counts.join(', ') + ' → ' + r.after.join(', ') + ' · status ' + r.status;
  });
  await t.step('Kiran is told and emailed with the query’s details; it is in his QMS', async () => {
    await t.wait(400);
    const notes = await t.eval(async k=>JSON.parse((await (await fetch('/api/storage/notifications', {headers: apiHeaders()})).json()).value || '[]').filter(n=>n.userId === k && /assigned to you/.test(n.title)), ids.kiran);
    /* the test server has no email connector: the mailer logs each email (Communications) with its result */
    const mail = await t.eval(async () => (DB.communications || []).filter(c=>c.channel === 'Email' && /assigned to you/.test(c.subject || '')).map(c=>({to: [c.address], body: c.body, status: c.status})));
    const mine = await as(async I=>{ navigate('queries'); return Array.from(document.querySelectorAll('#content tr')).some(tr=>(tr.getAttribute('onclick') || '').indexOf(I.q1) >= 0); }, ids.kiran, ids);
    const m = mail.find(x=>(x.to || []).some(a=>/zzqfkiran/.test(a)));
    if(notes.length !== 1 || !m || !/CAS of last year/.test(m.body || m.text || JSON.stringify(m)) || !mine) throw new Error(JSON.stringify({notes: notes.length, mail: mail.slice(0, 2), mine}));
    return 'bell + mail to ' + m.to.join(', ') + ' (' + m.status + ') · listed in Kiran\'s QMS';
  });
  await t.step('a second query is rejected with a reason: closed, the reason kept, the raiser told; Kiran resolving the first is logged', async () => {
    const r = await as(async ()=>{ openQueryForm(); await new Promise(z=>setTimeout(z, 50));
      document.getElementById('f_qSubject').value = 'ZZ QF Waive the exit load'; document.getElementById('f_qDescription').value = 'Please waive it.'; await saveQuery(''); return DB.queries.find(x=>x.subject === 'ZZ QF Waive the exit load').id; }, ids.arjun);
    ids.q2 = r;
    const x = await as(async I=>{ await qfReject(I.q2, 'ZZ not possible under the scheme rules'); const q = DB.queries.find(y=>y.id === I.q2);
      return {state: q.approval.state, reason: q.approval.reason, status: q.status, hist: q.approval.rejections.length, flow: q.flow.map(f=>f.action)}; }, ids.meera, ids);
    const res = await as(async I=>{ window.confirm = () => true; await setQueryStatus(I.q1, queryStatuses().find(s=>/resolved/i.test(s))); return DB.queries.find(y=>y.id === I.q1).flow.map(f=>f.action + (f.detail ? ':' + f.detail : '')).pop(); }, ids.kiran, ids);
    const told = await t.eval(async a=>JSON.parse((await (await fetch('/api/storage/notifications', {headers: apiHeaders()})).json()).value || '[]').filter(n=>n.userId === a && /rejected/.test(n.title)).length, ids.arjun);
    if(x.state !== 'Rejected' || !/scheme rules/.test(x.reason) || !/closed/i.test(x.status) || x.hist !== 1 || x.flow.join() !== 'Raised,Sent for approval,Rejected' || told !== 1 || !/^Resolved:.*ZZ QF Kiran/.test(res)) throw new Error(JSON.stringify({x, res, told}));
    return 'rejected → ' + x.status + ', reason kept · Arjun told · "' + res + '"';
  });
  await t.step('automation settings: each switch on its own — assignment email off still notifies; workflow off hides Send for approval', async () => {
    const r = await t.eval(async I=>{
      qfOpenSettings(); await new Promise(z=>setTimeout(z, 50));
      const sw = Array.from(document.querySelectorAll('#modalBody .qf-sw b')).map(b=>b.textContent);
      document.getElementById('qfS_emailAssignee').checked = false; await qfSaveSettings();
      const c = qfCfg();
      return {sw, email: c.emailAssignee, notify: c.notifyAssignee, enabled: c.enabled};
    }, ids);
    const res = await as(async I=>{
      openQueryForm(); await new Promise(z=>setTimeout(z, 50));
      document.getElementById('f_qSubject').value = 'ZZ QF Third'; document.getElementById('f_qDescription').value = 'x'; await saveQuery('');
      return DB.queries.find(x=>x.subject === 'ZZ QF Third').id; }, ids.arjun, ids);
    const sent = await as(async I=>qfApprove(I.q3, I.kiran), ids.meera, Object.assign({q3: res}, ids));
    await t.wait(300);
    const mails = await t.eval(async q3 => (DB.communications || []).filter(c=>c.channel === 'Email' && (c.subject || '').indexOf(q3) >= 0).length, res);
    const notes = await t.eval(async q3=>JSON.parse((await (await fetch('/api/storage/notifications', {headers: apiHeaders()})).json()).value || '[]').filter(n=>n.arg === q3 && /assigned to you/.test(n.title)).length, res);
    const off = await t.eval(async ()=>{ DB.config.qmsFlow = Object.assign(qfCfg(), {enabled: false}); await save('config'); openQueryForm(); await new Promise(z=>setTimeout(z, 50));
      const has = !!document.getElementById('f_qSendApproval'); closeModal(); DB.config.qmsFlow = Object.assign(qfCfg(), {enabled: true, emailAssignee: true}); await save('config'); return has; });
    if(r.sw.length < 7 || r.email !== false || r.notify !== true || mails !== 0 || notes !== 1 || off) throw new Error(JSON.stringify({r, mails, notes, off}));
    return r.sw.length + ' switches · email off → no mail, still a notification · workflow off → no Send for approval';
  });
  if(SHOT) await t.step('shots', async () => {
    await as(async ()=>{ openQueryForm(); await new Promise(z=>setTimeout(z, 100)); }, ids.arjun);
    await t.wait(400); const m = await t.page.$('.modal'); await m.screenshot({path: SHOT + '/q1-raise.png'});
    await t.eval(async I=>{ closeModal(); const me = currentUser; currentUser = I.meera;
      openQueryForm(); document.getElementById('f_qSubject').value = 'ZZ QF Update the nominee'; document.getElementById('f_qDescription').value = 'Nominee change for the client.';
      currentUser = I.arjun; await saveQuery(''); currentUser = I.meera; window._qfFilter = ''; navigate('queries'); window._qfMe = me; }, ids);
    await t.wait(500); const c = await t.page.$('#qfQueue'); await c.screenshot({path: SHOT + '/q2-queue.png'});
    await t.eval(async I=>{ navigate('queries', I.q1); }, ids); await t.wait(500);
    const tk = await t.page.$('#qfTicket'); if(!tk) throw new Error('no Approval & history card on the ticket'); await tk.screenshot({path: SHOT + '/q3-ticket.png'});
    await t.eval(()=>{ currentUser = window._qfMe; qfOpenSettings(); }); await t.wait(400);
    const s = await t.page.$('.modal'); await s.screenshot({path: SHOT + '/q4-settings.png'});
    await t.eval(()=>closeModal());
    return 'ok';
  });
});
