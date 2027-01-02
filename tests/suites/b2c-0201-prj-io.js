/* 02-01-2027 — Projects: the template, the import and the export follow the current project form (members,
   client selection, automatic status, checklist columns), not the old one (Plan, Scope, Reference, Owner,
   Assign To, Category, Type). Synthetic ZZ data. */
const {suite} = require('../lib/harness');
suite(async t => {
  await t.home();
  let I;
  await t.step('seed: two ZZ team members, three ZZ clients (two in category ZZ-CAT)', async () => {
    I = await t.eval(async ()=>{
      const now = new Date().toISOString(), br = (DB.config.branches || [])[0] || 'Varanasi';
      const role = (DB.config.roles || []).map(r=>r.name || r).find(r=>r && r !== ADMIN_ROLE) || 'Executive';
      const mk = n => ({id: uid('USR'), name: n, email: n.toLowerCase().replace(/\W/g, '') + '@zzpio.test', role, status: 'Active', adminFlags: {}, createdAt: now, documents: [], notes: [], branch: br, scope: 'own'});
      const a = mk('ZZ PIO Asha'), b = mk('ZZ PIO Bala'); DB.team.push(a, b); await save('team');
      const c = n => ({id: uid('CMS'), cmsName: n, rmName: currentUser, branch: br, createdAt: now});
      const c1 = Object.assign(c('ZZ PIO Client One'), {clientCategory: 'ZZ-CAT'}), c2 = Object.assign(c('ZZ PIO Client Two'), {clientCategory: 'ZZ-CAT'}), c3 = c('ZZ PIO Client Three');
      [c1, c2, c3].forEach(x=>{ initState('CMS', x); DB.clients.push(x); }); await save('clients');
      return {br, a: a.id, b: b.id, c1: c1.id, c2: c2.id, c3: c3.id, before: (DB.projects || []).length};
    });
    return 'branch ' + I.br;
  });
  await t.step('the template is the current form: members, clients, conditions, automatic status, checklist columns — no old fields', async () => {
    const r = await t.eval(()=>{ const s = mapImpTemplateSheets('projects'); return {h: s[0].rows[0], guide: s[1].rows.map(x=>x.join(' | ')).join('\n')}; });
    const want = ['Project No', 'Title', 'Start Date', 'End Date', 'Branch', 'Status', 'Assigned Members', 'Member Names', 'Clients', 'Client List', 'Client Conditions', 'Condition Match', 'Dynamic Clients', 'Automatic Status', 'Checklist Columns'];
    const old = ['Plan (detailed)', 'Scope', 'Reference', 'Owner', 'Assign To', 'Category', 'Type'];
    const miss = want.filter(h=>r.h.indexOf(h) < 0), stale = old.filter(h=>r.h.indexOf(h) >= 0);
    if(miss.length || stale.length) throw new Error('missing ' + miss.join(', ') + ' · still there ' + stale.join(', ') + ' · headers ' + r.h.join(', '));
    if(!/National level \(everybody\), Branch level, Individuals/.test(r.guide) || !/separated by ;/.test(r.guide)) throw new Error('the guide does not explain the new columns:\n' + r.guide.slice(0, 600));
    return r.h.length + ' columns: ' + r.h.join(', ');
  });
  await t.step('a filled-in sheet creates three projects the way the form does', async () => {
    const r = await t.eval(async I=>{
      const rows = [['Title', 'Description', 'Start Date', 'End Date', 'Branch', 'Assigned Members', 'Members Branch', 'Member Names', 'Clients', 'Clients Branch', 'Client List', 'Client Conditions', 'Condition Match', 'Dynamic Clients', 'Automatic Status', 'Checklist Columns'],
        ['ZZ PIO Picked', 'two clients by hand', '2027-01-05', '2027-02-05', I.br, 'Individuals', '', 'ZZ PIO Asha; zzpiobala@zzpio.test', 'Individuals', '', I.c1 + '; ZZ PIO Client Three', '', '', '', 'Yes', 'AUM; Called'],
        ['ZZ PIO Conditional', '', '2027-01-05', '2027-03-05', '', 'Branch level', I.br, '', 'Conditional', '', '', 'Client Category is ZZ-CAT', 'ALL (AND)', 'Yes', 'Yes', 'Nominee'],
        ['ZZ PIO Branch', '', '2027-01-05', '2027-03-05', '', 'National level (everybody)', '', '', 'Branch specific', I.br, '', '', '', 'No', 'No', '']];
      const file = new File([xlsxWrite([{name: 'Projects', rows}])], 'ZZ_projects.xlsx', {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
      await mapImpLoad(file, 'projects');
      const plan = mapImpBuild();
      await mapImpApply(); await new Promise(z=>setTimeout(z, 400));
      const P = n => DB.projects.find(p=>p.name === n && !p.deletedAt) || {};
      const a = P('ZZ PIO Picked'), b = P('ZZ PIO Conditional'), c = P('ZZ PIO Branch');
      const onList = p => (DB.projectClients || []).filter(x=>x.projectId === p.id && !x.deletedAt).map(x=>x.clientId).sort();
      const flat = [a, b, c].some(p=>Object.keys(p).some(k=>/^prj[A-Z]/.test(k)));
      return {add: plan.add, a: {no: a.projectNo, owner: a.owner, by: a.createdBy, members: a.members, sel: a.clientSel, auto: a.autoStatus, status: a.status, cols: (a.trackCols || []).map(x=>x.source + ':' + (x.field || x.label)), list: onList(a)},
        b: {no: b.projectNo, members: b.members, sel: b.clientSel, cols: (b.trackCols || []).map(x=>x.label), list: onList(b)},
        c: {no: c.projectNo, members: c.members, sel: c.clientSel, auto: c.autoStatus, list: onList(c).length},
        flat, me: currentUser, total: DB.projects.length};
    }, I);
    const bad = [];
    if(r.add !== 3 || r.total !== I.before + 3) bad.push('added ' + r.add);
    if(!r.a.no || r.a.no === r.b.no || r.b.no === r.c.no || r.a.no === r.c.no) bad.push('project numbers ' + [r.a.no, r.b.no, r.c.no]);
    if(r.a.owner !== r.me || r.a.by !== r.me) bad.push('owner/creator ' + r.a.owner + '/' + r.a.by);
    if(r.a.members.mode !== 'individuals' || r.a.members.ids.slice().sort().join() !== [I.a, I.b].sort().join()) bad.push('members a ' + JSON.stringify(r.a.members));
    if(r.a.sel.mode !== 'individuals' || r.a.list.join() !== [I.c1, I.c3].sort().join()) bad.push('clients a ' + JSON.stringify(r.a.sel) + ' ' + r.a.list);
    if(!r.a.auto || r.a.cols.length !== 2 || !/^client:__aum$/.test(r.a.cols[0]) || r.a.cols[1] !== 'manual:Called') bad.push('columns a ' + r.a.cols);
    if(r.b.members.mode !== 'branch' || r.b.members.branch !== I.br) bad.push('members b ' + JSON.stringify(r.b.members));
    if(r.b.sel.mode !== 'conditional' || !r.b.sel.dynamic || JSON.stringify(r.b.sel.conditions) !== JSON.stringify({op: 'AND', rules: [{field: 'clientCategory', cmp: 'eq', value: 'ZZ-CAT'}]})) bad.push('selection b ' + JSON.stringify(r.b.sel));
    if(r.b.list.join() !== [I.c1, I.c2].sort().join()) bad.push('clients b ' + r.b.list);
    if(r.c.members.mode !== 'national' || r.c.sel.mode !== 'branch' || r.c.sel.branch !== I.br || r.c.auto !== false || r.c.list < 3) bad.push('c ' + JSON.stringify(r.c));
    if(r.flat) bad.push('sheet-only columns left on the record');
    if(bad.length) throw new Error(bad.join(' | '));
    return r.a.no + ' (2 members, 2 picked clients, AUM + Called) · ' + r.b.no + ' (branch members, ZZ-CAT clients, dynamic) · ' + r.c.no + ' (everybody, branch clients)';
  });
  await t.step('a name BOSS does not know is reported on the row before anything is written', async () => {
    const r = await t.eval(async I=>{
      const rows = [['Title', 'Start Date', 'End Date', 'Assigned Members', 'Member Names', 'Client Conditions'], ['ZZ PIO Wrong', '2027-01-05', '2027-02-05', 'Individuals', 'ZZ Nobody Here', 'Shoe size is 9']];
      await mapImpLoad(new File([xlsxWrite([{name: 'Projects', rows}])], 'ZZ_bad.xlsx'), 'projects');
      const plan = mapImpBuild(); const text = JSON.stringify(plan.rows.map(x=>x.issues || x.problems || x.note || ''));
      mapImpClear(); closeModal();
      return {text};
    }, I);
    if(!/ZZ Nobody Here/.test(r.text) || !/Shoe size is 9/.test(r.text)) throw new Error(r.text.slice(0, 500));
    return 'both reported';
  });
  await t.step('the export carries the same columns, readable, and no old fields', async () => {
    const r = await t.eval(()=>{
      const src = exportSource('projects'), rows = exportRows(src), cols = exportColumns(rows, 'Projects');
      return {cols, a: rows.find(x=>x.name === 'ZZ PIO Picked'), b: rows.find(x=>x.name === 'ZZ PIO Conditional')};
    });
    const bad = [];
    ['plan', 'scope', 'reference', 'assignTo', 'members', 'clientSel', 'trackCols'].forEach(k=>{ if(r.cols.indexOf(k) >= 0) bad.push('column ' + k); });
    if(r.a.prjMembersMode !== 'Individuals' || !/ZZ PIO Asha/.test(r.a.prjMemberNames) || !/ZZ PIO Bala/.test(r.a.prjMemberNames)) bad.push('a members ' + r.a.prjMemberNames);
    if(r.a.prjClientsMode !== 'Individuals' || r.a.prjClientList.split('; ').length !== 2 || r.a.prjColumns !== 'AUM; Called' || r.a.prjAutoStatus !== 'Yes') bad.push('a ' + JSON.stringify(r.a));
    if(r.b.prjClientsMode !== 'Conditional' || r.b.prjConditions !== 'Client Category is ZZ-CAT' || r.b.prjDynamic !== 'Yes' || r.b.prjMembersBranch !== I.br) bad.push('b ' + JSON.stringify(r.b));
    if(bad.length) throw new Error(bad.join(' | '));
    return r.cols.length + ' columns';
  });
  await t.step('a sheet with the Project No updates that project: title changed, a column added, the rest untouched', async () => {
    const r = await t.eval(async ()=>{
      const a = DB.projects.find(p=>p.name === 'ZZ PIO Picked');
      const before = {members: JSON.stringify(a.members), sel: JSON.stringify(a.clientSel), n: DB.projects.length};
      const rows = [['Project No', 'Title', 'Start Date', 'End Date', 'Checklist Columns'], [a.projectNo, 'ZZ PIO Picked (renamed)', a.startDate, a.dueDate, 'AUM; Called; Nominee']];
      await mapImpLoad(new File([xlsxWrite([{name: 'Projects', rows}])], 'ZZ_upd.xlsx'), 'projects');
      mapImpSetKey('projectNo'); mapImpSetMode && mapImpSetMode('update');
      const plan = mapImpBuild();
      await mapImpApply(); await new Promise(z=>setTimeout(z, 300));
      const p = DB.projects.find(x=>x.id === a.id);
      return {update: plan.update, add: plan.add, name: p.name, cols: p.trackCols.map(c=>c.label), same: JSON.stringify(p.members) === before.members && JSON.stringify(p.clientSel) === before.sel, n: DB.projects.length - before.n, owner: p.owner === currentUser};
    });
    if(r.update !== 1 || r.add !== 0 || r.n !== 0 || r.name !== 'ZZ PIO Picked (renamed)' || r.cols.join() !== 'AUM,Called,Nominee' || !r.same || !r.owner) throw new Error(JSON.stringify(r));
    return 'updated in place; columns ' + r.cols.join(', ');
  });
});
