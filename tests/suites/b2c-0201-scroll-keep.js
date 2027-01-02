/* 02-01-2027 — A box that scrolls on its own keeps its place when the page is redrawn: the Projects client
   checklist scrolled sideways, and a CMS client's Activity Timeline scrolled down. Before the fix each redraw
   (a live update, a Yes / No click) put them back to the left / the top. Synthetic ZZ data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let ids;
  await t.step('a ZZ client with a long history, and a ZZ project with many checklist columns', async () => {
    ids = await t.eval(async ()=>{
      const now = new Date().toISOString();
      const c = {id: uid('CLI'), cmsName: 'ZZ SK Client', mobile: '9000000911', pan: 'ZZSKP1234K', rmName: currentUser, branch: 'Varanasi', stage: 'Active', createdAt: now, createdBy: currentUser};
      DB.clients.push(c); await save('clients');
      // On this page only (not saved): sixty audit lines, so the timeline has something to scroll.
      for(let i = 0; i < 60; i++) DB.auditLog.push({id: 'ZZSK' + i, recordId: c.id, at: new Date(Date.now() - i * 3600e3).toISOString(), by: currentUser, action: 'ZZ note ' + i, details: []});
      const p = {id: uid('PRJ'), projectNo: 'PRJ-ZZSK', name: 'ZZ SK Project', type: projectTypeLabel('clients'), status: 'Not Started', owner: currentUser, createdBy: currentUser, createdAt: now,
        members: {mode: 'individuals', ids: [currentUser]}, clientSel: {mode: 'individuals', ids: [c.id]}, trackCols: []};
      DB.projects.push(p); await save('projects');
      await prjSyncClients(p, 'test');
      for(const f of ['rmName', 'branch', 'pan', 'mobile', 'cmsName', 'stage']) await prjAddColumn(p.id, {source: 'client', field: f, label: 'ZZ ' + f, subs: ['value', 'yesno']});
      return {c: c.id, p: p.id};
    });
    return 'client ' + ids.c + ' · project ' + ids.p;
  });
  await t.step('Projects: the checklist scrolled to the right stays there through a redraw and a Yes click', async () => {
    const r = await t.eval(async I=>{
      projectDetailId = I.p; navigate('projects'); await new Promise(z=>setTimeout(z, 300));
      const box = ()=>document.getElementById('prjCheckTable').closest('.table-wrap');
      const b = box(); const max = b.scrollWidth - b.clientWidth;
      if(max < 50) return {err: 'table not wide', max};
      b.scrollLeft = Math.round(max * 0.7); const want = b.scrollLeft;
      render(); await new Promise(z=>setTimeout(z, 120));
      const afterRender = box().scrollLeft;
      const col = DB.projects.find(p=>p.id === I.p).trackCols[0].id;
      await prjSetCell(I.p, I.c, col, 'yes', 'Yes').then(()=>render()); await new Promise(z=>setTimeout(z, 120));
      return {want, afterRender, afterYes: box().scrollLeft};
    }, ids);
    if(r.err || Math.abs(r.afterRender - r.want) > 2 || Math.abs(r.afterYes - r.want) > 2) throw new Error(JSON.stringify(r));
    return 'scrolled to ' + r.want + 'px; after redraw ' + r.afterRender + ', after Yes ' + r.afterYes;
  });
  await t.step('CMS: the Activity Timeline scrolled down stays there through a redraw', async () => {
    const r = await t.eval(async I=>{
      navigate('cms', I.c); await new Promise(z=>setTimeout(z, 400));
      const box = ()=>document.querySelector('.prof-timeline .tl-scroll');
      const b = box(); if(!b) return {err: 'no timeline'};
      const max = b.scrollHeight - b.clientHeight; if(max < 50) return {err: 'timeline not long', max};
      b.scrollTop = Math.round(max * 0.6); const want = b.scrollTop;
      render(); await new Promise(z=>setTimeout(z, 120));
      const one = box().scrollTop;
      render(); await new Promise(z=>setTimeout(z, 120));
      return {want, one, two: box().scrollTop};
    }, ids);
    if(r.err || Math.abs(r.one - r.want) > 2 || Math.abs(r.two - r.want) > 2) throw new Error(JSON.stringify(r));
    return 'timeline at ' + r.want + 'px; after two redraws ' + r.one + ' / ' + r.two;
  });
  await t.step('moving to another screen still opens it at its start', async () => {
    const r = await t.eval(async I=>{
      projectDetailId = I.p; navigate('projects'); await new Promise(z=>setTimeout(z, 300));
      const b = document.getElementById('prjCheckTable').closest('.table-wrap'); b.scrollLeft = 200;
      navigate('cms', I.c); await new Promise(z=>setTimeout(z, 300));
      projectDetailId = I.p; navigate('projects'); await new Promise(z=>setTimeout(z, 300));
      return document.getElementById('prjCheckTable').closest('.table-wrap').scrollLeft;
    }, ids);
    if(r !== 0) throw new Error('a fresh visit opened at ' + r);
    return 'fresh visit opens at 0';
  });
  await t.step('clean up the ZZ records', async () => {
    await t.eval(async I=>{ DB.auditLog = DB.auditLog.filter(e=>String(e.id).indexOf('ZZSK') !== 0); DB.projects = DB.projects.filter(p=>p.id !== I.p); await save('projects'); DB.clients = DB.clients.filter(c=>c.id !== I.c); await save('clients'); }, ids);
    return 'removed';
  });
});
