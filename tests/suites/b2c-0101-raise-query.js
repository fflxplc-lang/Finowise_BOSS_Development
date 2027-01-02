/* 01-01-2027 — "a raise a query option beside the KYC … option to upload files and after submit it comes inside our
   qms". Synthetic ZZ data only; the files are made up here. */
const {suite} = require('../lib/harness');
const fs = require('fs'), path = require('path'), os = require('os');
const SHOT = process.env.BOSS_SHOTS || '';
suite(async t => {
  await t.home();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zzq-'));
  const pdf = path.join(dir, 'ZZ statement.pdf'), png = path.join(dir, 'zz-screen.png'), bad = path.join(dir, 'zz-page.html'), exe = path.join(dir, 'zz-tool.exe');
  const pdfBytes = Buffer.from('%PDF-1.4\n% ZZ test statement\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
  fs.writeFileSync(pdf, pdfBytes);
  fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  fs.writeFileSync(bad, '<script>alert(1)</script>'); fs.writeFileSync(exe, 'MZ');
  let id;
  await t.step('the top bar has Raise a Query right after KYC', async () => {
    const r = await t.eval(()=>{ navigate('dashboard'); const k = document.getElementById('kycTopBtn'); const q = document.getElementById('qTopBtn');
      return {q: !!q, next: k && k.nextElementSibling && k.nextElementSibling.id, label: q && q.innerText.trim()}; });
    if(!r.q || r.next !== 'qTopBtn') throw new Error(JSON.stringify(r));
    return r.label + ' — beside KYC';
  });
  await t.step('it opens the QMS ticket form; a PDF and a picture go on, an .html and an .exe are refused', async () => {
    await t.eval(()=>{ window._zzAlerts = []; window._zzAlert = window.alert; window.alert = m => window._zzAlerts.push(String(m)); });
    await t.page.click('#qTopBtn');
    await t.page.waitForSelector('#f_qSubject');
    await t.page.setInputFiles('#f_qImages', [pdf, png, bad, exe]);
    await t.page.waitForFunction(()=>qForm && qForm.add.length === 2);
    await t.page.fill('#f_qSubject', 'ZZ Statement does not match the portal');
    await t.page.fill('#f_qDescription', 'ZZ The December statement shows a different NAV from the AMC portal. Statement and screenshot attached.');
    const alerts = await t.eval(()=>{ window.alert = window._zzAlert; return window._zzAlerts; });
    const r = await t.eval(()=>({names: qForm.add.map(a=>a.name), tiles: document.querySelectorAll('#qAttachList .q-img').length, accept: document.getElementById('f_qImages').accept}));
    if(r.names.join('|') !== 'ZZ statement.pdf|zz-screen.png' || r.tiles !== 2 || alerts.length !== 2 || !/cannot go on a ticket/.test(alerts[0])) throw new Error(JSON.stringify({r, alerts}));
    if(SHOT) await t.page.screenshot({path: SHOT + '/q1-form.png'});
    return 'on: ' + r.names.join(', ') + ' · refused: zz-page.html, zz-tool.exe';
  });
  await t.step('Save: the query is in the QMS with both files, on the server', async () => {
    await t.page.click('#modalBody .btn.primary');
    await t.page.waitForFunction(()=>currentView === 'queries');
    const r = await t.eval(async ()=>{
      const q = DB.queries.filter(x=>x.subject === 'ZZ Statement does not match the portal').pop();
      const files = [];
      for(const a of q.attachments){ const f = await (await fetch('/api/storage/' + encodeURIComponent('queryFile.' + a.id), {headers: apiHeaders()})).json(); files.push(!!(f && f.value)); }
      const onServer = JSON.parse((await (await fetch('/api/storage/queries', {headers: apiHeaders()})).json()).value || '[]').some(x=>x.id === q.id);
      return {id: q.id, raisedBy: q.raisedBy, n: q.attachments.length, files, onServer, status: q.status, text: document.getElementById('content').innerText};
    });
    if(r.n !== 2 || r.files.some(x=>!x) || !r.onServer || r.raisedBy !== 'Team' || r.text.indexOf('ZZ statement.pdf') < 0) throw new Error(JSON.stringify(Object.assign(r, {text: r.text.slice(0, 200)})));
    id = r.id;
    if(SHOT){ await new Promise(z=>setTimeout(z, 600)); await t.page.screenshot({path: SHOT + '/q2-qms.png'}); }
    return r.id + ' · ' + r.status + ' · 2 files stored · shown in the QMS';
  });
  await t.step('the PDF downloads under its name, byte for byte (not opened as a page)', async () => {
    const aid = await t.eval(id=>DB.queries.find(q=>q.id === id).attachments.find(a=>/\.pdf$/.test(a.name)).id, id);
    const [dl] = await Promise.all([t.page.waitForEvent('download', {timeout: 15000}), t.eval(aid=>{ qOpenImage(aid); }, aid)]);
    const got = fs.readFileSync(await dl.path());
    if(dl.suggestedFilename() !== 'ZZ statement.pdf' || !got.equals(pdfBytes)) throw new Error(dl.suggestedFilename() + ' ' + got.length);
    return dl.suggestedFilename() + ' · ' + got.length + ' bytes, identical';
  });
  await t.step('someone who may not create a query does not see the button', async () => {
    const r = await t.eval(()=>{ const real = can; can = (m, a) => m === 'Queries' && a === 'create' ? false : real(m, a);
      try { return qTopButtonHtml(); } finally { can = real; } });
    if(r) throw new Error(r);
    return 'hidden';
  });
  if(SHOT) await t.step('top bar shot', async () => {
    await t.eval(()=>navigate('dashboard')); await new Promise(z=>setTimeout(z, 400));
    await t.page.screenshot({path: SHOT + '/q0-topbar.png', clip: {x: 600, y: 0, width: 900, height: 50}});
    return 'ok';
  });
});
