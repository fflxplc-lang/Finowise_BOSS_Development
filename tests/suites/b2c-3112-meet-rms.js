/* b2c_Changes (31-12-2026) §1 Meetings branch filter, §2 RMS duplicate clients (Name + PAN) merged. Synthetic data (ZZ). */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  await t.step('§1 Meetings: branch tabs filter the list (by the client\'s branch)', async () => {
    const r = await t.eval(async ()=>{
      const br = (DB.config.branches || [])[0], br2 = (DB.config.branches || [])[1] || 'ZZ Elsewhere';
      const now = new Date().toISOString(), today = now.slice(0, 10);
      const c1 = {id: uid('CMS'), cmsName: 'ZZ Meet A', rmName: currentUser, branch: br, createdAt: now}, c2 = {id: uid('CMS'), cmsName: 'ZZ Meet B', rmName: currentUser, branch: br2, createdAt: now};
      [c1, c2].forEach(c=>{ initState('CMS', c); DB.clients.push(c); }); await save('clients');
      const m1 = {id: uid('MTG'), subject: 'ZZ meet one', clientId: c1.id, meetingType: 'Intro Meeting', scheduledDate: today, status: 'Scheduled', assignTo: currentUser, createdBy: currentUser, createdAt: now};
      const m2 = Object.assign({}, m1, {id: uid('MTG'), subject: 'ZZ meet two', clientId: c2.id});
      DB.meetings.push(m1, m2); await save('meetings');
      window._meetView = 'list'; window._mtgQ = 'ZZ meet'; window._mtgBranch = br; navigate('meetings'); await new Promise(z=>setTimeout(z, 150));
      const ids = () => [...document.querySelectorAll('#meetingTable tbody tr')].map(tr=>tr.textContent).join('|');
      const one = ids(); const tabs = document.querySelectorAll('.branch-tab').length;
      window._mtgBranch = ''; render(); await new Promise(z=>setTimeout(z, 100));
      const both = ids();
      return {br, tabs, one: [/ZZ meet one/.test(one), /ZZ meet two/.test(one)], both: [/ZZ meet one/.test(both), /ZZ meet two/.test(both)], af: document.querySelectorAll('#content .af-bar, #content [data-af]').length};
    });
    if(r.tabs < 2 || JSON.stringify(r.one) !== '[true,false]' || JSON.stringify(r.both) !== '[true,true]') throw new Error(JSON.stringify(r));
    return 'branch "' + r.br + '": only its meeting; All: both';
  });
  let ids;
  await t.step('§2 three RMS records for "Sheetal Raut" with the same PAN (two client records), one for a different PAN', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const mk = (name, pan)=>{ const c = {id: uid('CMS'), cmsName: name, pan, rmName: currentUser, branch: (DB.config.branches || [])[0], clientCategory: 'Alpha', createdAt: now}; initState('CMS', c); DB.clients.push(c); return c; };
      const a = mk('ZZ SHEETAL RAUT', 'ZZPJR2591K'.replace('ZZ', 'EH')), b = mk('ZZ Sheetal  Raut.', 'EHPJR2591K'), o = mk('ZZ SHEETAL RAUT', 'ABCDE1234F');
      await save('clients');
      const rv = (c, d)=>{ const r = {id: uid('RMS'), clientId: c.id, reviewType: 'Portfolio Review', meetingDate: d, assignTo: currentUser, createdAt: now}; initState('RMS', r); DB.reviews.push(r); return r; };
      const r1 = rv(a, '2027-02-19'), r2 = rv(a, '2027-03-09'), r3 = rv(b, '2027-12-22'), r4 = rv(o, '2027-05-01');
      const m = {id: uid('MTG'), subject: 'ZZ arc', clientId: b.id, arcRmsReviewId: r3.id, status: 'Scheduled', scheduledDate: '2027-12-22', createdAt: now};
      const done = {id: uid('MTG'), subject: 'ZZ held', clientId: a.id, linkedModule: 'RMS', linkedRecordId: r2.id, status: 'Completed', scheduledDate: '2026-12-01', createdAt: now};
      DB.meetings.push(m, done);
      await save('reviews'); await save('meetings');
      return {a: a.id, b: b.id, o: o.id, r1: r1.id, r2: r2.id, r3: r3.id, r4: r4.id, m: m.id, done: done.id};
    });
    return 'made';
  });
  await t.step('RMS shows the duplicate notice; the check lists the 3 same-PAN records together (not the other PAN), with their details', async () => {
    const r = await t.eval(async I=>{
      window._rmsSearch = ''; window._rmsBranch = ''; reviewDetailId = null; navigate('rms'); await new Promise(z=>setTimeout(z, 200));
      const banner = !!document.getElementById('rdupBanner');
      rdupOpen(); await new Promise(z=>setTimeout(z, 100));
      const g = (window._rdupGroups || []).find(x=>x.reviews.some(r=>r.id === I.r1));
      const txt = document.getElementById('modalBody').textContent;
      return {banner, ids: g ? g.reviews.map(r=>r.id).sort() : [], clients: g ? g.clientIds.length : 0, other: (window._rdupGroups || []).some(x=>x.reviews.some(r=>r.id === I.r4)), pan: /EHPJR2591K/.test(txt), stage: /Meeting/.test(txt)};
    }, ids);
    if(!r.banner || JSON.stringify(r.ids) !== JSON.stringify([ids.r1, ids.r2, ids.r3].sort()) || r.clients !== 2 || r.other || !r.pan) throw new Error(JSON.stringify(r));
    return '3 records, 2 client records, shown with PAN and stage; the other-PAN namesake not grouped';
  });
  await t.step('merge into the first: one RMS entry, the others in its RMS History, the second client merged, nothing deleted, audited', async () => {
    const r = await t.eval(async I=>{
      await rdupMerge(I.r1, [I.r1, I.r2, I.r3]);
      const rv = id => DB.reviews.find(x=>x.id === id);
      const p = rv(I.r1);
      const entries = rmsEntriesOf(I.a).map(x=>x.id);
      return {entries, cycles: (p.rmsCycles || []).map(c=>c.sourceReviewId).filter(Boolean).sort(), kept: [rv(I.r2), rv(I.r3)].every(x=>x && !x.deletedAt && x.rmsCycleOf === I.r1),
        r3client: rv(I.r3).clientId, bGone: !DB.clients.some(c=>c.id === I.b && !c.deletedAt), mergeLog: (DB.clientMerges || []).some(m=>m.masterId === I.a && m.mergedIds.indexOf(I.b) >= 0),
        arc: DB.meetings.find(m=>m.id === I.m).arcRmsReviewId, arcWas: DB.meetings.find(m=>m.id === I.m).arcRmsReviewIdWas, held: DB.meetings.find(m=>m.id === I.done).linkedRecordId,
        audit: DB.auditLog.some(a=>a.recordId === I.r1 && /Duplicate Clients Merged/.test(a.action)) && DB.auditLog.some(a=>a.recordId === I.r2 && /Merged Into/.test(a.action)),
        stillGroup: rdupGroups(rdupAllEntries()).some(g=>g.reviews.some(r=>r.id === I.r1))};
    }, ids);
    if(JSON.stringify(r.entries) !== JSON.stringify([ids.r1]) || JSON.stringify(r.cycles) !== JSON.stringify([ids.r2, ids.r3].sort()) || !r.kept || r.r3client !== ids.a || !r.bGone || !r.mergeLog
      || r.arc !== ids.r1 || r.arcWas !== ids.r3 || r.held !== ids.r2 || !r.audit || r.stillGroup) throw new Error(JSON.stringify(r));
    return 'one entry; 2 cycles in RMS History; records kept (tagged); 2nd client merged (merge record kept); ARC meeting moved; held meeting untouched; audited';
  });
  await t.step('nothing went wrong on the page', async () => { if(t.errors.length) throw new Error(t.errors.join(' | ')); return 'ok'; });
});
