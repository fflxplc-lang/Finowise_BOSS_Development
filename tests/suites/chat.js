/* INTERNAL CHAT — three people, three browsers, one server.

   A is the administrator account (the suite's own sign-in, linked to the
   firm's Admin member), B (Ravi) and C (Meera) are ordinary members with
   their own sign-ins. Each signs in in a browser of their own, so every
   check below is what that person's session can actually reach.

   What has to hold:
     · the directory is the live team: active members with a sign-in,
       nobody inactive, nobody the policy shuts out;
     · a message typed by A appears on B's page without a reload, with the
       unread count, and A sees it delivered and then read;
     · reply, edit, delete for everyone, delete for me, forward, files;
     · the same message sent twice (same client id) is one message;
     · groups: create, add, remove, roles, rename; a removed member loses
       the conversation; a member added later does not see what came before;
     · search finds only what the searcher may read;
     · nobody reaches a conversation, a message or a file they are not in;
     · an administrator manages access and sees usage, never content;
       a member is refused the admin routes;
     · everything is still there after a reload. */
const {suite} = require('../lib/harness');
const ready = require('../lib/ready');

suite(async t => {
  const PW = 'zzchatpass123';
  const ids = {};
  let B, C, ctxB, ctxC;
  const api = (page, method, path, body) => page.evaluate(async (a) => {
    const r = await fetch('/api/chat' + a.path, {method: a.method, headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()),
      body: a.body === undefined ? undefined : JSON.stringify(a.body)});
    let j = null; try { j = await r.json(); } catch(e){}
    return {status: r.status, j: j || {}};
  }, {method, path, body});
  const until = async (fn, ms) => { const end = Date.now() + (ms || 8000); let v; while(Date.now() < end){ v = await fn(); if(v) return v; await t.wait(150); } return v; };
  const signInAs = async (email) => {
    const ctx = await t.page.context().browser().newContext();
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept().catch(() => {}));
    await page.goto(t.base + '/login', {waitUntil: 'domcontentloaded'});
    await page.fill('#email', email); await page.fill('#password', PW);
    await Promise.all([page.waitForNavigation({waitUntil: 'domcontentloaded'}), page.click('button[type=submit]')]);
    await ready(page); await page.waitForTimeout(600);
    return {ctx, page};
  };

  await t.step('three team members, each with a sign-in of their own', async () => {
    const r = await t.eval(async (PW) => {
      const admin = DB.team[0];
      const mk = (id, name, extra) => Object.assign({id, name, email: id.toLowerCase() + '@zz.test', role: 'RM', status: 'Active', designation: 'Relationship Manager',
        branch: 'Varanasi', parentUserId: admin.id, scope: 'own', perms: {}, createdAt: new Date().toISOString()}, extra || {});
      DB.team = DB.team.filter(x => !/^ZZC/.test(x.id)).concat([mk('ZZCB', 'ZZ Ravi'), mk('ZZCC', 'ZZ Meera', {branch: 'Pune'}), mk('ZZCD', 'ZZ Gone', {status: 'Inactive'})]);
      await save('team');
      const sync = async (b) => (await fetch('/api/users/sync', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify(b)})).json();
      const a = await sync({memberId: admin.id, email: 'test@finowise.test', admin: true, crmRole: 'Admin'});
      const out = [a.ok];
      for(const id of ['ZZCB', 'ZZCC', 'ZZCD']) out.push((await sync({memberId: id, email: id.toLowerCase() + '@zz.test', password: PW, crmRole: 'RM'})).ok);
      return {out, admin: admin.id};
    }, PW);
    if(r.out.some(x => !x)) throw new Error(JSON.stringify(r));
    ids.A = r.admin; ids.B = 'ZZCB'; ids.C = 'ZZCC';
    await t.home();
    ({ctx: ctxB, page: B} = await signInAs('zzcb@zz.test'));
    ({ctx: ctxC, page: C} = await signInAs('zzcc@zz.test'));
    const me = await Promise.all([api(t.page, 'GET', '/me'), api(B, 'GET', '/me'), api(C, 'GET', '/me')]);
    if(me.some(x => !x.j.available) || me[0].j.meId !== ids.A || !me[0].j.admin || me[1].j.admin) throw new Error(JSON.stringify(me.map(x => x.j)));
    return 'A (admin), Ravi and Meera signed in, each in a browser of their own';
  });

  await t.step('the directory is the live team: active members with a sign-in, nobody inactive', async () => {
    const [a, b] = await Promise.all([api(t.page, 'GET', '/directory'), api(B, 'GET', '/directory')]);
    const names = x => x.j.people.map(p => p.id).sort();
    if(names(a).join() !== [ids.B, ids.C].sort().join()) throw new Error('A sees ' + names(a));
    if(names(b).join() !== [ids.A, ids.C].sort().join()) throw new Error('Ravi sees ' + names(b));
    const aOnline = b.j.people.find(p => p.id === ids.A);
    if(!aOnline.online) throw new Error('A does not show as online to Ravi');
    return 'A sees Ravi and Meera; Ravi sees A (online) and Meera; the inactive member is in nobody’s list';
  });

  let conv = '';
  await t.step('A types to Ravi: it appears on Ravi’s page without a reload, unread, then read', async () => {
    await t.eval(() => navigate('chat'));
    await t.page.waitForSelector('#chatNewBtn', {timeout: 8000});
    await t.eval(async (id) => { await chatStartDirect(id); }, ids.B);
    await t.page.waitForSelector('#chatInput');
    conv = await t.eval(() => CHAT.open);
    await t.page.fill('#chatInput', 'Hello Ravi 👋 the client file is ready');
    await t.page.press('#chatInput', 'Enter');
    // Ravi is on the Dashboard: the badge counts it, live.
    const badge = await until(() => B.evaluate(() => { const b = document.getElementById('chatTopBadge'); return b && b.style.display !== 'none' ? b.textContent : ''; }));
    if(badge !== '1') throw new Error('Ravi’s badge: ' + JSON.stringify(badge));
    const delivered = await until(() => t.page.evaluate(() => { const ticks = [...document.querySelectorAll('.chat-msg.mine .chat-tick')]; return ticks.length && ticks[ticks.length - 1].dataset.status; })
      .then(s => s === 'delivered' || s === 'read' ? s : ''));
    if(!delivered) throw new Error('never delivered');
    await B.evaluate((c) => navigate('chat', c), conv);
    const shown = await until(() => B.evaluate(() => document.querySelector('#chatMsgs') && /Hello Ravi/.test(document.querySelector('#chatMsgs').innerText)));
    if(!shown) throw new Error('Ravi does not see it in the thread');
    const read = await until(() => t.page.evaluate(() => { const ticks = [...document.querySelectorAll('.chat-msg.mine .chat-tick')]; return ticks.length && ticks[ticks.length - 1].dataset.status === 'read'; }));
    if(!read) throw new Error('A never saw it read');
    const badge2 = await B.evaluate(() => document.getElementById('chatTopBadge').style.display);
    if(badge2 !== 'none') throw new Error('the badge stayed after reading');
    return 'badge 1 on Ravi’s Dashboard → ✓✓ delivered → Ravi opens it → ✓✓ read on A’s screen; badge cleared';
  });

  await t.step('Ravi replies live; A’s screen shows the quote without a reload', async () => {
    const list = await api(B, 'GET', '/conversations/' + conv + '/messages');
    const first = list.j.messages.find(m => /Hello Ravi/.test(m.body || ''));
    await B.fill('#chatInput', 'Thanks, opening it now');
    await B.evaluate((id) => { CHAT.reply = chatFind(id); }, first.id);
    await B.press('#chatInput', 'Enter');
    const got = await until(() => t.page.evaluate(() => { const q = document.querySelector('#chatMsgs .chat-quote'); return q && /Hello Ravi/.test(q.innerText) && /opening it now/.test(document.querySelector('#chatMsgs').innerText); }));
    if(!got) throw new Error('the reply did not reach A');
    return 'the reply and its quote reached A by themselves';
  });

  await t.step('the same message sent twice (one client id) is one message', async () => {
    const a = await api(t.page, 'POST', '/conversations/' + conv + '/messages', {body: 'ZZ once only', clientId: 'zz-dup-1'});
    const b = await api(t.page, 'POST', '/conversations/' + conv + '/messages', {body: 'ZZ once only', clientId: 'zz-dup-1'});
    const list = await api(B, 'GET', '/conversations/' + conv + '/messages');
    const n = list.j.messages.filter(m => m.body === 'ZZ once only').length;
    if(a.j.message.id !== b.j.message.id || !b.j.duplicate || n !== 1) throw new Error(JSON.stringify({a: a.j, b: b.j, n}));
    return 'second send answered with the first message (id ' + a.j.message.id + '); one copy on Ravi’s side';
  });

  await t.step('edit and delete for everyone reach the other side live; Ravi cannot edit A’s message', async () => {
    const m = (await api(t.page, 'POST', '/conversations/' + conv + '/messages', {body: 'ZZ meeting at 4', clientId: 'zz-e1'})).j.message;
    await until(() => B.evaluate((id) => !!document.querySelector('[data-msg="' + id + '"]'), m.id));
    const e = await api(t.page, 'PATCH', '/messages/' + m.id, {body: 'ZZ meeting at 5'});
    const edited = await until(() => B.evaluate((id) => { const el = document.querySelector('[data-msg="' + id + '"]'); return el && /meeting at 5/.test(el.innerText) && /edited/.test(el.innerText); }, m.id));
    const notMine = await api(B, 'PATCH', '/messages/' + m.id, {body: 'hacked'});
    const d = await api(t.page, 'DELETE', '/messages/' + m.id);
    const gone = await until(() => B.evaluate((id) => { const el = document.querySelector('[data-msg="' + id + '"]'); return el && /was deleted/.test(el.innerText) && !/meeting/.test(el.innerText); }, m.id));
    const forMe = (await api(B, 'POST', '/conversations/' + conv + '/messages', {body: 'ZZ hide me', clientId: 'zz-h1'})).j.message;
    await api(t.page, 'DELETE', '/messages/' + forMe.id + '?for=me');
    const aList = (await api(t.page, 'GET', '/conversations/' + conv + '/messages')).j.messages.map(x => x.id);
    const bList = (await api(B, 'GET', '/conversations/' + conv + '/messages')).j.messages.map(x => x.id);
    if(e.status !== 200 || !edited || notMine.status !== 403 || d.status !== 200 || !gone) throw new Error(JSON.stringify({e: e.status, edited, notMine: notMine.status, d: d.status, gone}));
    if(aList.includes(forMe.id) || !bList.includes(forMe.id)) throw new Error('delete for me hid it from the wrong person');
    return 'edit shown as “edited” on Ravi’s page; Ravi refused (403) editing A’s; deleted for everyone live; delete-for-me hides it from A only';
  });

  let fileId = '';
  await t.step('files: an image and a PDF go through; an .exe does not; Meera cannot fetch them', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const img = await api(B, 'POST', '/conversations/' + conv + '/messages', {clientId: 'zz-f1', body: 'ZZ chart', file: {name: 'zz-chart.png', data: png}});
    const pdf = await api(B, 'POST', '/conversations/' + conv + '/messages', {clientId: 'zz-f2', file: {name: 'zz-report.pdf', data: Buffer.from('%PDF-1.4 zz').toString('base64')}});
    const exe = await api(B, 'POST', '/conversations/' + conv + '/messages', {clientId: 'zz-f3', file: {name: 'zz.exe', data: 'TVqQ'}});
    fileId = img.j.message.file.id;
    const fetchAs = (page, id, dl) => page.evaluate(async (a) => { const r = await fetch('/api/chat/files/' + a.id + (a.dl ? '?download=1' : '')); return {s: r.status, type: r.headers.get('content-type'), disp: r.headers.get('content-disposition') || '', nosniff: r.headers.get('x-content-type-options')}; }, {id, dl});
    const aImg = await fetchAs(t.page, fileId), aPdf = await fetchAs(t.page, pdf.j.message.file.id), cImg = await fetchAs(C, fileId);
    if(img.status !== 200 || pdf.status !== 200 || exe.status !== 400) throw new Error(JSON.stringify({img: img.status, pdf: pdf.status, exe: exe.status, why: exe.j.message}));
    if(aImg.s !== 200 || aImg.type !== 'image/png' || !/^inline/.test(aImg.disp) || aImg.nosniff !== 'nosniff') throw new Error('image: ' + JSON.stringify(aImg));
    if(aPdf.s !== 200 || !/^attachment/.test(aPdf.disp)) throw new Error('pdf: ' + JSON.stringify(aPdf));
    if(cImg.s !== 404) throw new Error('Meera fetched the file: ' + cImg.s);
    const onPage = await until(() => t.page.evaluate(() => !!document.querySelector('#chatMsgs .chat-img img') && /zz-report\.pdf/.test(document.querySelector('#chatMsgs').innerText)));
    if(!onPage) throw new Error('the files are not drawn on A’s page');
    // A file deleted with its message is gone from the server.
    const gone = (await api(B, 'POST', '/conversations/' + conv + '/messages', {clientId: 'zz-f4', file: {name: 'zz-delete-me.txt', data: Buffer.from('zz').toString('base64')}})).j.message;
    await api(B, 'DELETE', '/messages/' + gone.id);
    const after = await fetchAs(B, gone.file.id);
    if(after.s !== 404) throw new Error('the deleted file is still served: ' + after.s);
    return 'image inline, PDF as a download (nosniff), .exe refused — “' + exe.j.message.slice(0, 50) + '…”; Meera gets 404';
  });

  await t.step('attaching does not send: three files wait in the tray, one is taken out, then Send sends two with the caption', async () => {
    await t.eval((c) => navigate('chat', c), conv);
    await t.page.waitForSelector('#chatFile', {state: 'attached'});
    const before = (await api(B, 'GET', '/conversations/' + conv + '/messages')).j.messages.length;
    await t.page.setInputFiles('#chatFile', [
      {name: 'zz-sip-schemes.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from('PK zz xlsx')},
      {name: 'zz-photo.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')},
      {name: 'zz-notes.txt', mimeType: 'text/plain', buffer: Buffer.from('zz notes')}]);
    const chips = await until(() => t.page.evaluate(() => document.querySelectorAll('#chatTray [data-staged]').length).then(n => n === 3 ? n : 0));
    await t.wait(800);
    const stillSame = (await api(B, 'GET', '/conversations/' + conv + '/messages')).j.messages.length === before;
    const thumb = await t.eval(() => !!document.querySelector('#chatTray [data-staged] img'));
    await t.eval(() => { const c = [...document.querySelectorAll('#chatTray [data-staged]')].find(x => /zz-notes/.test(x.title)); c.querySelector('button').click(); });
    const left = await t.eval(() => [...document.querySelectorAll('#chatTray [data-staged]')].map(x => x.title).join(','));
    await t.page.fill('#chatInput', 'ZZ the two files you asked for');
    await t.page.press('#chatInput', 'Enter');
    const sent = await until(async () => {
      const m = (await api(B, 'GET', '/conversations/' + conv + '/messages')).j.messages.slice(before);
      return m.length === 2 ? m : null;
    });
    const tray = await t.eval(() => document.querySelectorAll('#chatTray [data-staged]').length);
    if(chips !== 3 || !stillSame || !thumb || left !== 'zz-sip-schemes.xlsx,zz-photo.png' || !sent || tray)
      throw new Error(JSON.stringify({chips, stillSame, thumb, left, sent: sent && sent.map(m => m.file && m.file.name), tray}));
    if(sent[0].file.name !== 'zz-sip-schemes.xlsx' || sent[0].body !== 'ZZ the two files you asked for' || sent[1].file.name !== 'zz-photo.png' || sent[1].body)
      throw new Error('sent: ' + JSON.stringify(sent.map(m => [m.file && m.file.name, m.body])));
    return '3 chips (image thumbnail), nothing sent; notes removed; Send → the spreadsheet with the caption, then the photo';
  });

  await t.step('Meera, not in A and Ravi’s chat, can read, write and find none of it', async () => {
    const r = await Promise.all([api(C, 'GET', '/conversations/' + conv), api(C, 'GET', '/conversations/' + conv + '/messages'),
      api(C, 'POST', '/conversations/' + conv + '/messages', {body: 'let me in', clientId: 'zz-x1'}), api(C, 'GET', '/search?q=Ravi'),
      api(C, 'POST', '/conversations/' + conv + '/read', {upTo: 999}), api(C, 'GET', '/conversations')]);
    const [g, m, p, s, rd, l] = r;
    if(g.status !== 404 || m.status !== 404 || p.status !== 404 || rd.status !== 404) throw new Error(JSON.stringify(r.map(x => x.status)));
    if(s.j.results.length || l.j.conversations.some(c => c.id === conv)) throw new Error('search or list leaked it');
    return 'every route answers “not found” — not even that the chat exists';
  });

  let group = '';
  await t.step('a group: created by A, Meera sees it arrive; Ravi (a member) cannot rename it', async () => {
    const r = await api(t.page, 'POST', '/groups', {name: 'ZZ Varanasi Team', memberIds: [ids.B, ids.C]});
    group = r.j.conversation.id;
    const arrived = await until(() => C.evaluate((g) => !!CHAT.convs[g], group));
    await api(t.page, 'POST', '/conversations/' + group + '/messages', {body: 'ZZ welcome everyone', clientId: 'zz-g1'});
    const unread = await until(() => C.evaluate((g) => (CHAT.convs[g] || {}).unread || 0, group));
    const rename = await api(B, 'PATCH', '/conversations/' + group, {name: 'ZZ hijack'});
    const roles = r.j.conversation.members.map(m => m.role).sort().join();
    if(r.status !== 200 || !arrived || unread < 1 || rename.status !== 403 || roles !== 'member,member,owner') throw new Error(JSON.stringify({s: r.status, arrived, unread, rename: rename.status, roles}));
    return 'owner A, members Ravi and Meera; it appeared on Meera’s page with 1 unread; Ravi refused renaming (403)';
  });

  await t.step('A makes Ravi a group admin; Ravi renames it and sets a picture; Ravi cannot remove the owner', async () => {
    await api(t.page, 'PATCH', '/conversations/' + group + '/members/' + ids.B, {role: 'admin'});
    const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const ren = await api(B, 'PATCH', '/conversations/' + group, {name: 'ZZ Varanasi Desk', photo});
    const owner = await api(B, 'DELETE', '/conversations/' + group + '/members/' + ids.A);
    const seen = await until(() => C.evaluate((g) => (CHAT.convs[g] || {}).name === 'ZZ Varanasi Desk' && !!(CHAT.convs[g] || {}).photo, group));
    if(ren.status !== 200 || owner.status !== 403 || !seen) throw new Error(JSON.stringify({ren: ren.status, owner: owner.status, seen}));
    return 'renamed with a picture (Meera’s page updated by itself); removing the owner refused';
  });

  await t.step('Meera is removed: the group leaves her page and her access; added back, she sees nothing from before', async () => {
    await api(t.page, 'POST', '/conversations/' + group + '/messages', {body: 'ZZ said while Meera is out', clientId: 'zz-g2'});
    const rm = await api(B, 'DELETE', '/conversations/' + group + '/members/' + ids.C);
    const left = await until(() => C.evaluate((g) => !CHAT.convs[g], group));
    const after = await api(C, 'GET', '/conversations/' + group + '/messages');
    await api(t.page, 'POST', '/conversations/' + group + '/messages', {body: 'ZZ while away', clientId: 'zz-g3'});
    const add = await api(t.page, 'POST', '/conversations/' + group + '/members', {memberIds: [ids.C]});
    await api(t.page, 'POST', '/conversations/' + group + '/messages', {body: 'ZZ welcome back Meera', clientId: 'zz-g4'});
    const back = (await api(C, 'GET', '/conversations/' + group + '/messages')).j.messages.filter(m => m.kind !== 'system').map(m => m.body);
    if(rm.status !== 200 || !left || after.status !== 404 || add.status !== 200) throw new Error(JSON.stringify({rm: rm.status, left, after: after.status, add: add.status}));
    if(back.join('|') !== 'ZZ welcome back Meera') throw new Error('Meera sees: ' + back.join(' | '));
    // A reply to something said before she came back does not show it to her.
    const old = (await api(t.page, 'GET', '/conversations/' + group + '/messages')).j.messages.find(m => m.body === 'ZZ while away');
    await api(t.page, 'POST', '/conversations/' + group + '/messages', {body: 'ZZ about that', replyTo: old.id, clientId: 'zz-g5'});
    const seen = (await api(C, 'GET', '/conversations/' + group + '/messages')).j.messages.find(m => m.body === 'ZZ about that');
    const bSeen = (await api(B, 'GET', '/conversations/' + group + '/messages')).j.messages.find(m => m.body === 'ZZ about that');
    if(!seen || !seen.replyTo || !seen.replyTo.earlier || seen.replyTo.body || !bSeen.replyTo || bSeen.replyTo.body !== 'ZZ while away')
      throw new Error('reply quote: Meera ' + JSON.stringify(seen && seen.replyTo) + ', Ravi ' + JSON.stringify(bSeen && bSeen.replyTo));
    return 'removed → gone from her list, 404; added back → sees only “ZZ welcome back Meera”';
  });

  await t.step('forward: A forwards Ravi’s chart into the group; Meera can open the file now', async () => {
    const m = (await api(t.page, 'GET', '/conversations/' + conv + '/messages')).j.messages.find(x => x.file && x.file.id === fileId);
    const f = await api(t.page, 'POST', '/messages/' + m.id + '/forward', {conversationIds: [group, 'CHT-not-mine']});
    const got = (await api(C, 'GET', '/conversations/' + group + '/messages')).j.messages.find(x => x.forwarded && x.file && x.file.id === fileId);
    const s = await C.evaluate(async (id) => (await fetch('/api/chat/files/' + id)).status, fileId);
    if(f.status !== 200 || f.j.forwardedTo.join() !== group || !got || s !== 200) throw new Error(JSON.stringify({f: f.j, got: !!got, s}));
    return 'forwarded (the conversation that is not A’s skipped); marked Forwarded; the file opens for Meera';
  });

  await t.step('search finds what the searcher may read, and nothing else', async () => {
    const a = await api(t.page, 'GET', '/search?q=opening');
    const c = await api(C, 'GET', '/search?q=opening');
    const cg = await api(C, 'GET', '/search?q=while');
    if(a.j.results.length !== 1 || c.j.results.length) throw new Error(JSON.stringify({a: a.j.results.length, c: c.j.results.length}));
    if(cg.j.results.some(m => /while Meera is out|while away/.test(m.body))) throw new Error('Meera found messages from before she rejoined');
    await t.eval(() => { const el = document.getElementById('chatSearch'); el.value = 'opening'; chatSearchInput('opening'); });
    const listed = await until(() => t.page.evaluate(() => document.querySelectorAll('#chatList [data-result]').length));
    if(listed !== 1) throw new Error('search list on the page: ' + listed);
    await t.eval(() => chatSearchInput(''));
    return 'A finds Ravi’s “opening it now”; Meera finds nothing of it, nor of the group before she came back';
  });

  await t.step('after a reload everything is still there, and the server holds no chat in data.json', async () => {
    await B.reload({waitUntil: 'domcontentloaded'}); await ready(B);
    await B.evaluate((c) => navigate('chat', c), conv);
    const ok = await until(() => B.evaluate(() => document.querySelector('#chatMsgs') && /Hello Ravi/.test(document.querySelector('#chatMsgs').innerText) && /zz-report\.pdf/.test(document.querySelector('#chatMsgs').innerText)));
    const inStore = await B.evaluate(() => /Hello Ravi|ZZ welcome/.test(JSON.stringify(DB)));   // everything the shared store handed this browser
    if(!ok) throw new Error('not there after reload');
    if(inStore) throw new Error('chat text is in the shared store');
    return 'Ravi’s reloaded page shows the thread; no chat text in anything the shared store hands a browser';
  });

  await t.step('administration: Ravi is refused; A sees usage with no message content and can switch Meera off', async () => {
    const refused = await Promise.all([api(B, 'GET', '/admin/settings'), api(B, 'GET', '/admin/usage'), api(B, 'PUT', '/admin/settings', {enabled: false})]);
    const usage = await api(t.page, 'GET', '/admin/usage');
    const text = JSON.stringify(usage.j);
    if(refused.some(x => x.status !== 403)) throw new Error('Ravi reached the admin routes: ' + refused.map(x => x.status));
    if(!(usage.j.usage.messages >= 8) || usage.j.usage.groups !== 1 || /Hello Ravi|welcome|opening|meeting/i.test(text)) throw new Error('usage: ' + text.slice(0, 300));
    await api(t.page, 'PUT', '/admin/settings', {blocked: [ids.C]});
    const cOff = await api(C, 'GET', '/me');
    const cPost = await api(C, 'POST', '/conversations/' + group + '/messages', {body: 'x', clientId: 'zz-b1'});
    const bDir = (await api(B, 'GET', '/directory')).j.people.map(p => p.id);
    await api(t.page, 'PUT', '/admin/settings', {blocked: []});
    const cOn = await api(C, 'GET', '/me');
    if(cOff.j.available || cPost.status !== 403 || bDir.includes(ids.C) || !cOn.j.available) throw new Error(JSON.stringify({off: cOff.j, post: cPost.status, bDir, on: cOn.j.available}));
    return 'usage: ' + usage.j.usage.messages + ' messages, 1 group, no text; Meera switched off (403, gone from Ravi’s directory) and back on';
  });

  await t.step('the directory follows the policy: by branch, Ravi (Varanasi) no longer reaches Meera (Pune), but still reaches A', async () => {
    await api(t.page, 'PUT', '/admin/settings', {directory: 'branch'});
    await t.eval(async () => { const m = DB.team.find(x => x.id === 'ZZCC'); m.parentUserId = null; await save('team'); });
    const b = (await api(B, 'GET', '/directory')).j.people.map(p => p.id);
    const start = await api(B, 'POST', '/direct', {memberId: ids.C});
    const still = await api(B, 'POST', '/conversations/' + group + '/messages', {body: 'ZZ group still works', clientId: 'zz-p1'});
    await api(t.page, 'PUT', '/admin/settings', {directory: 'all'});
    if(b.includes(ids.C) || !b.includes(ids.A) || start.status !== 403 || still.status !== 200) throw new Error(JSON.stringify({b, start: start.status, still: still.status}));
    return 'Ravi sees A only; a new chat with Meera refused (403); the group they share carries on';
  });

  await t.step('the admin panel opens from the chat page, shows usage and no message text, and saves', async () => {
    await t.eval(() => navigate('chat'));
    await t.page.waitForSelector('#chatAdminBtn', {timeout: 8000});
    await t.page.click('#chatAdminBtn');
    await t.page.waitForSelector('#chatAdminBox', {timeout: 8000});
    const box = await t.eval(() => document.getElementById('chatAdminBox').innerText);
    await t.eval(() => { document.getElementById('chatSetEdit').value = '30'; });
    await t.page.click('#chatSetSave');
    await t.wait(400);
    const s = await api(t.page, 'GET', '/admin/settings');
    const ravi = await B.evaluate(() => !!document.getElementById('chatAdminBtn'));
    await api(t.page, 'PUT', '/admin/settings', {editWindowMins: 15});
    if(!/usage/i.test(box) || !/messages/i.test(box) || /Hello Ravi|welcome|opening/i.test(box) || s.j.settings.editWindowMins !== 30 || ravi) throw new Error(JSON.stringify({box: box.slice(0, 200), edit: s.j.settings.editWindowMins, ravi}));
    return 'usage shown, no content; edit window saved as 30; Ravi has no settings button';
  });

  await ctxB.close(); await ctxC.close();
});
