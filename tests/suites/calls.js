/* VOICE & VIDEO CALLS AND MEETINGS — three people, three browsers, real media.

   Chromium's fake devices give each browser a camera (a test pattern) and a
   microphone (a tone), already allowed, so everything below is real WebRTC:
   frames and audio actually cross between the browsers.

   One-to-one and small groups go browser to browser. Meetings go through a
   LiveKit server when the suite can start one (LIVEKIT_BIN, or
   livekit-server on the PATH); without one, that part says so and is
   skipped — the rest still runs.

   What has to hold:
     · a video call rings, is accepted, and both sides see and hear each other;
     · mute, camera off/on, voice→video and screen sharing reach the other side;
     · declined and unanswered calls end as such, in the history and the chat;
     · nobody outside a call can join it, signal into it or read it;
     · a group call connects everyone to everyone; the active speaker is marked;
     · the host mutes and removes people, and a removed person cannot rejoin;
     · meetings: scheduled with a link, a reminder, invited people join,
       an outsider waits for the host, history keeps who came and for how long;
     · an administrator configures calls; nobody else can, and secrets never
       come back out. */
const {suite} = require('../lib/harness');
const ready = require('../lib/ready');
const {spawn, execFileSync} = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');

function findLiveKit(){
  if(process.env.LIVEKIT_BIN && fs.existsSync(process.env.LIVEKIT_BIN)) return process.env.LIVEKIT_BIN;
  try { return execFileSync('which', ['livekit-server']).toString().trim() || null; } catch(e){ return null; }
}

suite({media: true}, async t => {
  const PW = 'zzcallpass123';
  const ids = {A: '', B: 'ZZKB', C: 'ZZKC'};
  let B, C, ctxB, ctxC, lk = null;
  const api = (page, method, p, body) => page.evaluate(async (a) => {
    const r = await fetch('/api/chat' + a.p, {method: a.method, headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()),
      body: a.body === undefined ? undefined : JSON.stringify(a.body)});
    let j = null; try { j = await r.json(); } catch(e){}
    return {status: r.status, j: j || {}};
  }, {method, p, body});
  const until = async (fn, ms) => { const end = Date.now() + (ms || 12000); let v; while(Date.now() < end){ v = await fn(); if(v) return v; await t.wait(200); } return v; };
  const signInAs = async (email) => {
    const ctx = await t.page.context().browser().newContext({permissions: ['camera', 'microphone']});
    const page = await ctx.newPage();
    page.on('dialog', d => d.accept().catch(() => {}));
    await page.goto(t.base + '/login', {waitUntil: 'domcontentloaded'});
    await page.fill('#email', email); await page.fill('#password', PW);
    await Promise.all([page.waitForNavigation({waitUntil: 'domcontentloaded'}), page.click('button[type=submit]')]);
    await ready(page); await page.waitForTimeout(800);
    return {ctx, page};
  };
  /* What a person's call screen shows: tiles, and whether each plays real video. */
  const stage = (page) => page.evaluate(() => {
    const st = document.getElementById('callStage');
    if(!st) return null;
    return {status: (st.querySelector('.call-status') || {}).textContent || '',
      tiles: [...st.querySelectorAll('.call-tile')].map(t => { const v = t.querySelector('video');
        return {id: t.dataset.tile, video: t.classList.contains('has-video'), w: v ? v.videoWidth : 0, name: t.querySelector('.call-name').textContent, speaking: t.classList.contains('speaking')}; }),
      audio: [...st.querySelectorAll('audio')].map(a => ({m: a.dataset.member, live: !!(a.srcObject && a.srcObject.getAudioTracks().some(x => x.readyState === 'live'))})),
      mic: (document.getElementById('callMicBtn') || {}).className || ''};
  });
  const tileOf = (s, id) => s && s.tiles.find(x => x.id === id);
  const ringOn = (page) => until(() => page.evaluate(() => { const r = document.querySelector('#callRings [data-ring]'); return r ? r.dataset.ring : ''; }));
  const hangupAll = async () => { for(const p of [t.page, B, C]) await p.evaluate(() => CALL.cur ? callHangup() : null).catch(() => {}); await t.wait(800); };

  await t.step('three people with sign-ins, chat and calling open to them', async () => {
    const r = await t.eval(async (PW) => {
      const admin = DB.team[0];
      const mk = (id, name, extra) => Object.assign({id, name, email: id.toLowerCase() + '@zz.test', role: 'RM', status: 'Active', designation: 'RM',
        branch: 'Varanasi', parentUserId: admin.id, perms: {}, createdAt: new Date().toISOString()}, extra || {});
      DB.team = DB.team.filter(x => !/^ZZK/.test(x.id)).concat([mk('ZZKB', 'ZZ Kiran'), mk('ZZKC', 'ZZ Kavya')]);
      await save('team');
      const sync = async (b) => (await fetch('/api/users/sync', {method: 'POST', headers: Object.assign({'Content-Type': 'application/json'}, apiHeaders()), body: JSON.stringify(b)})).json();
      const out = [(await sync({memberId: admin.id, email: 'test@finowise.test', admin: true})).ok];
      for(const id of ['ZZKB', 'ZZKC']) out.push((await sync({memberId: id, email: id.toLowerCase() + '@zz.test', password: PW})).ok);
      return {out, admin: admin.id};
    }, PW);
    if(r.out.some(x => !x)) throw new Error(JSON.stringify(r));
    ids.A = r.admin;
    await t.home();
    ({ctx: ctxB, page: B} = await signInAs('zzkb@zz.test'));
    ({ctx: ctxC, page: C} = await signInAs('zzkc@zz.test'));
    // Ring quickly in this suite, and use the local network only (no outside STUN).
    await api(t.page, 'PUT', '/admin/calls', {ringSeconds: 15, stunUrls: []});
    const me = await api(B, 'GET', '/me');
    if(!me.j.extras || !me.j.extras.calls || !me.j.extras.calls.available) throw new Error(JSON.stringify(me.j));
    return 'calling open to Kiran and Kavya; ring 15 s for the test';
  });

  let direct = '';
  await t.step('A video-calls Kiran from their chat: it rings, Kiran accepts, both see and hear each other', async () => {
    direct = (await api(t.page, 'POST', '/direct', {memberId: ids.B})).j.conversation.id;
    await t.eval((c) => navigate('chat', c), direct);
    await t.page.waitForSelector('#callVideoBtn', {timeout: 10000});
    await t.page.click('#callVideoBtn');
    const ringing = await until(() => stage(t.page).then(s => s && /Ringing/.test(s.status)));
    const ringId = await ringOn(B);
    if(!ringing || !ringId) throw new Error('no ring: A ' + ringing + ', Kiran ' + ringId);
    await B.evaluate((id) => callAccept(id, 'video'), ringId);
    const aSees = await until(async () => { const s = await stage(t.page); const x = tileOf(s, ids.B); return x && x.video && x.w > 0 ? s : null; }, 20000);
    const bSees = await until(async () => { const s = await stage(B); const x = tileOf(s, ids.A); return x && x.video && x.w > 0 ? s : null; }, 20000);
    if(!aSees || !bSees) throw new Error('video: A ' + JSON.stringify(await stage(t.page)) + ' / Kiran ' + JSON.stringify(await stage(B)));
    const heard = await until(() => B.evaluate((a) => { const el = document.querySelector('#callStage audio[data-member="' + a + '"]'); return !!(el && el.srcObject && el.srcObject.getAudioTracks().some(x => x.readyState === 'live')); }, ids.A));
    const onCall = await until(() => stage(t.page).then(s => s && /On call/.test(s.status)));
    if(!heard || !onCall) throw new Error('audio ' + heard + ', status ' + JSON.stringify((await stage(t.page)).status));
    return 'ringing → accepted → each sees the other’s camera (' + tileOf(aSees, ids.B).w + 'px wide) and hears their microphone; “On call” with a timer';
  });

  await t.step('mute, camera off and on, and screen sharing reach the other side', async () => {
    await t.page.click('#callMicBtn');
    const muted = await until(() => stage(B).then(s => /🔇/.test((tileOf(s, ids.A) || {}).name || '')));
    await t.page.click('#callCamBtn');
    const camOff = await until(() => stage(B).then(s => tileOf(s, ids.A) && !tileOf(s, ids.A).video));
    await t.page.click('#callCamBtn');
    const camOn = await until(() => stage(B).then(s => { const x = tileOf(s, ids.A); return x && x.video && x.w > 0; }), 15000);
    // The screen picker is the browser's own; here a drawn canvas stands in for the chosen screen.
    await t.eval(() => { navigator.mediaDevices.getDisplayMedia = async () => { const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
      const g = cv.getContext('2d'); setInterval(() => { g.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); g.fillRect(0, 0, 640, 360); }, 100);
      return cv.captureStream(10); }; });
    await t.page.click('#callShareBtn');
    const presenting = await until(() => stage(B).then(s => { const x = tileOf(s, ids.A); return x && /presenting/.test(x.name) && x.video && x.w === 640; }), 15000);
    await t.page.click('#callShareBtn');
    const back = await until(() => stage(B).then(s => { const x = tileOf(s, ids.A); return x && !/presenting/.test(x.name) && x.w > 0 && x.w !== 640; }), 15000);
    await t.page.click('#callMicBtn');
    if(!muted || !camOff || !camOn || !presenting || !back) throw new Error(JSON.stringify({muted, camOff, camOn, presenting, back}));
    return '🔇 shown on Kiran’s tile of A; camera off → avatar, on → video; sharing → Kiran sees the 640px screen marked “presenting”, then the camera again';
  });

  await t.step('Kiran hangs up: the call ends for both, with its length in the chat and the history', async () => {
    await B.evaluate(() => callHangup());
    const gone = await until(() => t.page.evaluate(() => !document.getElementById('callStage')));
    const msg = await until(async () => (await api(t.page, 'GET', '/conversations/' + direct + '/messages')).j.messages.reverse().find(m => m.kind === 'system' && /Video call ·/.test(m.body)));
    const h = (await api(B, 'GET', '/calls/history')).j.calls[0];
    if(!gone || !msg || h.status !== 'ended' || !(h.mySeconds >= 1)) throw new Error(JSON.stringify({gone, msg: msg && msg.body, h}));
    return 'A’s screen closed by itself; chat says “' + msg.body + '”; history: ended, ' + h.mySeconds + ' s';
  });

  await t.step('a voice call becomes a video call: Kavya answers with audio, A turns the camera on', async () => {
    const d2 = (await api(t.page, 'POST', '/direct', {memberId: ids.C})).j.conversation.id;
    await t.eval((c) => callStart(c, 'audio'), d2);
    const ringId = await ringOn(C);
    await C.evaluate((id) => callAccept(id, 'audio'), ringId);
    const audioOnly = await until(() => stage(C).then(s => { const x = tileOf(s, ids.A); return x && !x.video && s.audio.some(a => a.m === ids.A && a.live); }), 15000);
    await t.page.click('#callCamBtn');
    const video = await until(() => stage(C).then(s => { const x = tileOf(s, ids.A); return x && x.video && x.w > 0; }), 15000);
    await hangupAll();
    if(!audioOnly || !video) throw new Error(JSON.stringify({audioOnly, video, s: await stage(C)}));
    return 'Kavya hears A with no picture; A’s camera on → Kavya sees A, no reconnecting';
  });

  await t.step('declined and unanswered: Kiran declines, Kavya never answers (missed after the ring time)', async () => {
    await t.eval((c) => callStart(c, 'video'), direct);
    const r1 = await ringOn(B);
    await B.evaluate((id) => callDecline(id), r1);
    const declined = await until(() => t.page.evaluate(() => !document.getElementById('callStage')));
    const d2 = (await api(t.page, 'POST', '/direct', {memberId: ids.C})).j.conversation.id;
    await t.eval((c) => callStart(c, 'audio'), d2);
    await ringOn(C);
    const missed = await until(() => t.page.evaluate(() => !document.getElementById('callStage')), 25000);
    const ringGone = await until(() => C.evaluate(() => !document.querySelector('#callRings [data-ring]')));
    const hc = (await api(C, 'GET', '/calls/history')).j.calls[0];
    const msgs = (await api(t.page, 'GET', '/conversations/' + direct + '/messages')).j.messages.filter(m => m.kind === 'system').map(m => m.body);
    if(!declined || !missed || !ringGone || hc.status !== 'missed' || hc.myState !== 'missed' || !msgs.some(b => /declined/.test(b))) throw new Error(JSON.stringify({declined, missed, ringGone, hc: hc && [hc.status, hc.myState], msgs}));
    return 'declined → A’s screen closed, “Video call declined” in the chat; Kavya’s ring stopped after 15 s, her history says missed';
  });

  await t.step('outsiders cannot join, signal into or read a call', async () => {
    await t.eval((c) => callStart(c, 'audio'), direct);
    const ringId = await ringOn(B);
    const j = await api(C, 'POST', '/calls/' + ringId + '/join', {tab: 'x'});
    const s = await api(C, 'POST', '/calls/' + ringId + '/signal', {to: ids.A, kind: 'offer', data: {}});
    const g = await api(C, 'GET', '/calls/' + ringId);
    const h = await api(C, 'POST', '/calls/' + ringId + '/host', {action: 'end'});
    await B.evaluate((id) => callDecline(id), ringId);
    await t.wait(600);
    if([j.status, s.status, g.status, h.status].some(x => x !== 404)) throw new Error(JSON.stringify([j.status, s.status, g.status, h.status]));
    return 'join, signal, read and end all answer 404 to Kavya';
  });

  let group = '';
  await t.step('a group video call: everyone sees everyone, and the active speaker is marked', async () => {
    group = (await api(t.page, 'POST', '/groups', {name: 'ZZ Call Group', memberIds: [ids.B, ids.C]})).j.conversation.id;
    await t.eval((c) => callStart(c, 'video'), group);
    const rb = await ringOn(B), rc = await ringOn(C);
    await B.evaluate((id) => callAccept(id, 'video'), rb);
    await C.evaluate((id) => callAccept(id, 'video'), rc);
    const full = async (page, others) => until(async () => { const s = await stage(page); return s && others.every(o => { const x = tileOf(s, o); return x && x.video && x.w > 0; }) ? s : null; }, 25000);
    const a = await full(t.page, [ids.B, ids.C]), b = await full(B, [ids.A, ids.C]), c = await full(C, [ids.A, ids.B]);
    if(!a || !b || !c) throw new Error('grid: ' + JSON.stringify({a: await stage(t.page), b: await stage(B), c: await stage(C)}));
    const speaker = await until(() => stage(t.page).then(s => s.tiles.some(x => x.speaking)), 10000);
    if(!speaker) throw new Error('no active speaker marked');
    return 'three tiles with live video on each screen; a speaking tile is outlined';
  });

  await t.step('the host mutes Kiran and removes Kavya, who cannot rejoin', async () => {
    const callId = await t.eval(() => CALL.cur.id);
    await t.eval(() => callPanel('people'));
    await t.page.waitForSelector('[data-mute="' + ids.B + '"]');
    await t.page.click('[data-mute="' + ids.B + '"]');
    const bMuted = await until(() => stage(B).then(s => /off/.test(s.mic)));
    const notHost = await api(B, 'POST', '/calls/' + callId + '/host', {action: 'remove', member: ids.C});
    await t.page.click('[data-kick="' + ids.C + '"]');
    const cOut = await until(() => C.evaluate(() => !document.getElementById('callStage')));
    const again = await api(C, 'POST', '/calls/' + callId + '/join', {tab: 'y'});
    const aDropped = await until(() => stage(t.page).then(s => !tileOf(s, ids.C)));
    await hangupAll();
    if(!bMuted || notHost.status !== 403 || !cOut || again.status !== 403 || !aDropped) throw new Error(JSON.stringify({bMuted, notHost: notHost.status, cOut, again: again.status, aDropped}));
    return 'Kiran’s microphone turned off by the host; Kiran (not host) refused; Kavya removed, her rejoin refused (403)';
  });

  await t.step('settings: only an administrator, and secrets never come back out', async () => {
    const refused = await api(B, 'GET', '/admin/calls');
    await api(t.page, 'PUT', '/admin/calls', {turnUrls: 'turn:turn.zz.test:3478', turnMode: 'secret', turnSecret: 'zz-very-secret'});
    const back = await api(t.page, 'GET', '/admin/calls');
    const text = JSON.stringify(back.j);
    const d2 = (await api(t.page, 'POST', '/direct', {memberId: ids.B})).j.conversation.id;
    const call = (await api(t.page, 'POST', '/calls', {convId: d2, media: 'audio'})).j.call;
    const join = await api(t.page, 'POST', '/calls/' + call.id + '/join', {tab: 'zz'});
    const turn = (join.j.ice || []).find(s => /turn:/.test([].concat(s.urls).join()));
    await api(t.page, 'POST', '/calls/' + call.id + '/leave', {tab: 'zz'});
    await api(t.page, 'PUT', '/admin/calls', {turnUrls: [], clear_turnSecret: true});
    if(refused.status !== 403 || /zz-very-secret/.test(text) || !back.j.secretsSet.turnSecret || !turn || !/^\d+:/.test(turn.username) || !turn.credential) throw new Error(JSON.stringify({refused: refused.status, secretsSet: back.j.secretsSet, turn}));
    return 'Kiran refused (403); the TURN secret shows only as “set”; a caller gets an expiring TURN login (' + turn.username.split(':')[0] + ':…)';
  });

  /* ------------------------------------------------------- meetings */
  const bin = findLiveKit();
  if(bin){
    const port = Number(process.env.BOSS_PORT || 3000) + 500;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosslk-'));
    fs.writeFileSync(path.join(dir, 'lk.yaml'), [`port: ${port}`, 'bind_addresses: ["127.0.0.1"]', 'rtc:', `  tcp_port: ${port + 1}`, `  udp_port: ${port + 2}`,
      '  use_external_ip: false', '  node_ip: 127.0.0.1', 'keys:', '  bosstestkey: bosstestsecret-0123456789abcdefghijklmnop', 'logging:', '  level: warn'].join('\n'));
    lk = spawn(bin, ['--config', path.join(dir, 'lk.yaml')], {stdio: 'ignore'});
    await t.wait(2500);
    await t.step('the LiveKit meeting server is set up by the administrator and answers the test', async () => {
      const r = await api(t.page, 'PUT', '/admin/calls', {sfu: 'livekit', sfuUrl: 'ws://127.0.0.1:' + port, sfuApiKey: 'bosstestkey',
        sfuApiSecret: 'bosstestsecret-0123456789abcdefghijklmnop', sfuFrom: 2, testSfu: true});
      if(!r.j.sfuReady || !r.j.sfuCheck || !r.j.sfuCheck.ok) throw new Error(JSON.stringify(r.j));
      return 'configured; the server answered BOSS’s admin call';
    });
  } else {
    t.section('meetings through the SFU skipped — no livekit-server here (set LIVEKIT_BIN to run them)');
  }

  let meeting = null;
  await t.step('a meeting is scheduled with Kiran: a link, the meeting chat, and a reminder before it starts', async () => {
    const at = new Date(Date.now() + 5 * 60000).toISOString();
    const r = await api(t.page, 'POST', '/meetings', {title: 'ZZ Weekly Review', scheduledAt: at, durationMins: 30, invitees: [ids.B], access: 'invited', media: 'video'});
    meeting = r.j.meeting;
    const listB = (await api(B, 'GET', '/meetings')).j.meetings.find(m => m.id === meeting.id);
    const listC = (await api(C, 'GET', '/meetings')).j.meetings.find(m => m.id === meeting.id);
    const chatB = await until(() => B.evaluate((c) => !!CHAT.convs[c], meeting.convId));
    const reminder = await until(() => B.evaluate(() => [...document.querySelectorAll('#callRings .call-ring')].some(x => /ZZ Weekly Review/.test(x.innerText) && /Starts in/.test(x.innerText))), 40000);
    if(r.status !== 200 || !/meeting=/.test(meeting.link) || !listB || listB.phase !== 'upcoming' || listC || !chatB || !reminder) throw new Error(JSON.stringify({s: r.status, link: meeting && meeting.link, listB: !!listB, listC: !!listC, chatB, reminder}));
    return 'link ' + meeting.link.slice(0, 32) + '…; upcoming for Kiran, invisible to Kavya; meeting chat on Kiran’s page; “Starts in 5 min” reminder arrived';
  });

  await t.step('A starts it, Kiran joins from the link, Kavya (not invited) waits until A lets her in', async () => {
    await t.eval((tok) => openMeeting(tok), meeting.token);
    await t.page.waitForSelector('#meetJoinNow', {timeout: 10000});
    await t.page.click('#meetJoinNow');
    await until(() => stage(t.page));
    await B.goto(t.base + meeting.link, {waitUntil: 'domcontentloaded'}); await ready(B);
    const pre = await until(() => B.evaluate(() => !!document.getElementById('meetJoinNow')), 20000);
    if(!pre) throw new Error('no prejoin on Kiran: ' + JSON.stringify(await B.evaluate(() => ({search: location.search, call: typeof CALL, pre: !!(window.CALL && CALL.pre),
      avail: typeof CHAT !== 'undefined' && CHAT.available, es: typeof CHAT !== 'undefined' && !!CHAT.es, layer: !!document.getElementById('callPreLayer'), modal: (document.querySelector('.modal-head h3') || {}).textContent}))));
    await B.click('#meetJoinNow');
    const both = await until(async () => { const a = await stage(t.page), b = await stage(B);
      const x = tileOf(a, ids.B), y = tileOf(b, ids.A); return x && x.video && x.w > 0 && y && y.video && y.w > 0; }, 30000);
    if(!both) throw new Error('meeting video: ' + JSON.stringify({a: await stage(t.page), b: await stage(B)}));
    const mode = await t.eval(() => CALL.cur.mode);
    await C.evaluate((tok) => openMeeting(tok), meeting.token);
    await C.waitForSelector('#meetJoinNow', {timeout: 10000});
    await C.click('#meetJoinNow');
    const waiting = await until(() => C.evaluate(() => !!document.getElementById('callWaiting')));
    await t.eval(() => { if(!CALL.cur.panel) callPanel('people'); });
    await t.page.waitForSelector('[data-admit="' + ids.C + '"]', {timeout: 15000});
    await t.page.click('[data-admit="' + ids.C + '"]');
    const cIn = await until(async () => { const s = await stage(C); const x = tileOf(s, ids.A); return x && x.video && x.w > 0; }, 30000);
    if(!waiting || !cIn) throw new Error(JSON.stringify({waiting, cIn, c: await stage(C)}));
    return (mode === 'sfu' ? 'through LiveKit' : 'browser to browser') + ': A and Kiran see each other; Kavya waited, was admitted by A, and sees the meeting';
  });

  await t.step('in-meeting chat, then A ends it for everyone; the history keeps who came and for how long', async () => {
    await B.evaluate(() => callPanel('chat'));
    await B.waitForSelector('#callChatInput');
    await B.fill('#callChatInput', 'ZZ notes from the meeting');
    await B.press('#callChatInput', 'Enter');
    const seen = await until(() => t.page.evaluate(() => { if(CALL.cur.panel !== 'chat') callPanel('chat'); const el = document.getElementById('callChatMsgs'); return el && /ZZ notes from the meeting/.test(el.innerText); }));
    await t.wait(1500);
    await t.page.evaluate(() => { window.confirm = () => true; return callEndForAll(); });
    const allOut = await until(async () => !(await stage(t.page)) && !(await stage(B)) && !(await stage(C)), 15000);
    const m = await until(async () => { const x = (await api(t.page, 'GET', '/meetings/' + meeting.id)).j.meeting; return x.phase === 'completed' ? x : null; });
    if(!seen || !allOut || !m || m.attended.length !== 3 || !(m.actualSeconds >= 1)) throw new Error(JSON.stringify({seen, allOut, m}));
    return 'Kiran’s note reached A’s in-meeting chat; everyone’s screen closed; completed, ' + m.attended.length + ' attended, ' + m.actualSeconds + ' s';
  });

  if(lk){ lk.kill(); await api(t.page, 'PUT', '/admin/calls', {sfu: 'none', clear_sfuApiSecret: true}); }
  await ctxB.close(); await ctxC.close();
});
