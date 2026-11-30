/* =====================================================================
   BOSS CALLS — voice & video calls, group calls and meetings, in the page

   Built on the chat page (index.html: CHAT, chatApi, chatPerson, …) and on
   the server's calls.js. The call screen is drawn into an element of its
   own on <body>, outside the app's redraws, so moving around BOSS never
   interrupts a call; it can be shrunk to a corner.

   Media goes one of two ways, chosen by the server for each call:
     · mesh — browser to browser (RTCPeerConnection per person), for
       one-to-one calls and small groups;
     · sfu  — through LiveKit, when the firm runs one, for meetings and
       bigger groups (public/lib/livekit, loaded only when needed).
   Both feed the same tiles and the same controls.
   ===================================================================== */
(function(){
'use strict';
const CALL = window.CALL = {cur: null, tab: 'tab-' + Math.random().toString(36).slice(2, 10), ringing: new Map(),
  attached: null, history: null, meetings: null, tabView: 'chats', speakerOff: false, sinkId: '', micId: '', camId: '', lobbyWait: null};
const canShare = () => !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
const extras = () => ((typeof CHAT !== 'undefined' && CHAT.extras) || {}).calls || {};
const esc2 = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])));
const nameOf = id => (window.chatPerson ? chatPerson(id).name : id);
const callApi = (method, path, body) => chatApi(method, path, body);
function toast(text, tone){
  let el = document.getElementById('chatToasts');
  if(!el){ el = document.createElement('div'); el.id = 'chatToasts'; el.className = 'chat-toasts'; document.body.appendChild(el); }
  const t = document.createElement('div'); t.className = 'chat-toast' + (tone ? ' ' + tone : ''); t.innerHTML = esc2(text);
  t.onclick = () => t.remove(); el.appendChild(t); setTimeout(() => t.remove(), 6000);
}
function fmtClock(sec){ sec = Math.max(0, Math.floor(sec)); const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); }
function fmtDur(sec){ sec = Math.round(sec || 0); if(sec < 60) return sec + ' s'; const m = Math.round(sec / 60); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; }
function fmtWhen(iso){ const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString([], {weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit'}); }

/* ------------------------------------------------------- the stream */
window.bossCallsAttach = function(es){
  if(!es || CALL.attached === es) return;
  CALL.attached = es;
  const on = (name, fn) => es.addEventListener(name, e => { let d = null; try { d = JSON.parse(e.data); } catch(x){} if(d) fn(d); });
  on('call-ring', onRing);
  on('call-update', onUpdate);
  on('call-ended', onEnded);
  on('call-signal', onSignal);
  on('call-state', d => { const c = CALL.cur; if(!c || c.id !== d.id) return; c.states[d.member] = d.state; drawTiles(); drawSide(); });
  on('call-force-mute', d => { const c = CALL.cur; if(!c || c.id !== d.id) return; if(!c.muted){ setMic(false); toast('🔇 ' + (d.byName || 'The host') + ' muted you. Unmute when you need to speak.'); } });
  on('call-removed', d => { const c = CALL.cur; if(!c || c.id !== d.id) return; teardown(); toast('You were removed from the call by ' + (d.byName || 'the host') + '.'); });
  on('call-admitted', d => { if(CALL.lobbyWait && CALL.lobbyWait.id === d.id){ const w = CALL.lobbyWait; CALL.lobbyWait = null; closeWaiting(); w.retry(); } });
  on('call-lobby', d => { const c = CALL.cur; if(!c || c.id !== d.id) return; toast('🚪 ' + (d.name || 'Someone') + ' is waiting to join. Open People to let them in.'); refreshCall(); });
  on('call-replaced', d => { const c = CALL.cur; if(c && c.id === d.id && d.tab === CALL.tab){ teardown(true); toast('This call continued in another tab.'); } });
  on('meeting-live', d => { CALL.meetings = null; if(CALL.tabView === 'meetings') drawTabBody();
    if(!CALL.cur) meetingInvite(d.meeting, (d.by || 'Someone') + ' started the meeting'); });
  on('meeting-reminder', d => { CALL.meetings = null; if(CALL.tabView === 'meetings') drawTabBody();
    meetingInvite({title: d.title, token: d.token, id: d.id}, d.minutes ? 'Starts in ' + d.minutes + ' min' : 'Starting now'); });
  on('meeting-update', () => { CALL.meetings = null; if(CALL.tabView === 'meetings') drawTabBody(); });
  on('hello', () => resumeActive());
};
if(typeof CHAT !== 'undefined' && CHAT.es) bossCallsAttach(CHAT.es);
async function resumeActive(){
  try {
    const r = await callApi('GET', '/calls/active');
    (r.calls || []).forEach(c => { if(c.myState === 'ringing' && !CALL.ringing.has(c.id) && (!CALL.cur || CALL.cur.id !== c.id))
      onRing({call: c, from: {id: c.startedBy, name: nameOf(c.startedBy)}, convTitle: c.title}); });
  } catch(e){}
}

/* --------------------------------------------------------- ringing */
let ringAudio = null;
function ringTone(on){
  try {
    if(!on){ if(ringAudio){ clearInterval(ringAudio.t); ringAudio.ctx.close(); ringAudio = null; } return; }
    if(ringAudio) return;
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const beep = () => { [0, 0.25].forEach(off => { const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = off ? 660 : 880; g.gain.setValueAtTime(0.0001, ctx.currentTime + off);
      g.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + off + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + off + 0.22);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + off); o.stop(ctx.currentTime + off + 0.24); }); };
    beep(); ringAudio = {ctx, t: setInterval(beep, 2000)};
  } catch(e){}
}
function onRing(d){
  const call = d.call; if(!call || CALL.ringing.has(call.id)) return;
  if(CALL.cur && CALL.cur.id === call.id) return;
  CALL.ringing.set(call.id, d);
  drawRings();
  ringTone(true);
  const who = (d.from && d.from.name) || nameOf(call.startedBy);
  if(document.visibilityState !== 'visible' && typeof Notification !== 'undefined' && Notification.permission === 'granted'){
    try { const n = new Notification('Incoming ' + (call.media === 'video' ? 'video' : 'voice') + ' call', {body: who + (d.convTitle ? ' — ' + d.convTitle : ''), tag: 'call-' + call.id, requireInteraction: true});
      n.onclick = () => { window.focus(); n.close(); }; } catch(e){}
  }
}
function drawRings(){
  let el = document.getElementById('callRings');
  if(!el){ el = document.createElement('div'); el.id = 'callRings'; el.className = 'call-rings'; document.body.appendChild(el); }
  el.innerHTML = [...CALL.ringing.values()].map(d => {
    const c = d.call, who = (d.from && d.from.name) || nameOf(c.startedBy), p = window.chatPerson ? chatPerson(d.from && d.from.id) : {};
    return `<div class="call-ring" data-ring="${esc2(c.id)}">
      ${window.chatAvatar ? chatAvatar(p.photo, who, 46) : ''}
      <div style="flex:1;min-width:0"><b>${esc2(who)}</b>
        <div class="chat-sub">${c.media === 'video' ? '🎥 Video' : '📞 Voice'} call${d.convTitle ? ' · ' + esc2(d.convTitle) : ''}</div></div>
      <button class="call-btn ok" title="Accept with audio" onclick="callAccept('${esc2(c.id)}', 'audio')">📞</button>
      ${c.media === 'video' && extras().video !== false ? `<button class="call-btn ok" title="Accept with video" onclick="callAccept('${esc2(c.id)}', 'video')">🎥</button>` : ''}
      <button class="call-btn end" title="Decline" onclick="callDecline('${esc2(c.id)}')">✕</button></div>`;
  }).join('');
  if(!CALL.ringing.size) ringTone(false);
}
window.callAccept = function(id, media){ const d = CALL.ringing.get(id); CALL.ringing.delete(id); drawRings(); if(d) joinCall(id, media); };
window.callDecline = function(id){ CALL.ringing.delete(id); drawRings(); callApi('POST', '/calls/' + encodeURIComponent(id) + '/reject', {}).catch(()=>{}); };
function meetingInvite(m, line){
  if(!m || !m.token) return;
  let el = document.getElementById('callRings');
  if(!el){ el = document.createElement('div'); el.id = 'callRings'; el.className = 'call-rings'; document.body.appendChild(el); }
  const card = document.createElement('div'); card.className = 'call-ring';
  card.innerHTML = `<span style="font-size:30px">📅</span><div style="flex:1;min-width:0"><b>${esc2(m.title || 'Meeting')}</b><div class="chat-sub">${esc2(line)}</div></div>
    <button class="btn sm primary">Join</button><button class="call-btn end" title="Dismiss">✕</button>`;
  card.querySelector('.btn').onclick = () => { card.remove(); openMeeting(m.token); };
  card.querySelector('.call-btn').onclick = () => card.remove();
  el.appendChild(card);
  setTimeout(() => card.remove(), 60000);
}

/* ------------------------------------------------- starting/joining */
window.callStart = async function(convId, media){
  if(CALL.cur){ toast('You are already in a call. Leave it first.'); return; }
  try {
    const r = await callApi('POST', '/calls', {convId, media});
    await joinCall(r.call.id, media, {starting: !r.existing});
  } catch(e){ alert(e.message); }
};
async function getLocal(media){
  const want = {audio: CALL.micId ? {deviceId: {exact: CALL.micId}, echoCancellation: true, noiseSuppression: true} : {echoCancellation: true, noiseSuppression: true},
    video: media === 'video' && extras().video !== false ? (CALL.camId ? {deviceId: {exact: CALL.camId}, width: {ideal: 1280}, height: {ideal: 720}} : {width: {ideal: 1280}, height: {ideal: 720}}) : false};
  const notes = [];
  let stream = null;
  try { stream = await navigator.mediaDevices.getUserMedia(want); }
  catch(e){
    if(want.video){ try { stream = await navigator.mediaDevices.getUserMedia({audio: want.audio}); notes.push('The camera could not be used (' + (e.name === 'NotAllowedError' ? 'blocked in the browser' : e.message || e.name) + '). You joined with audio only.'); } catch(e2){} }
    if(!stream) notes.push('The microphone could not be used (' + (e.name === 'NotAllowedError' ? 'blocked — allow it in the browser’s site settings' : e.message || e.name) + '). You can still listen.');
  }
  return {stream: stream || new MediaStream(), notes};
}
function permissionHint(){
  let el = document.getElementById('callPermHint');
  if(!el){ el = document.createElement('div'); el.id = 'callPermHint'; el.className = 'call-perm'; document.body.appendChild(el); }
  el.textContent = '🎙 Your browser will ask to use your microphone' + ' and camera. Choose Allow to be heard and seen.';
  return () => el.remove();
}
async function joinCall(callId, media, opts){
  opts = opts || {};
  if(CALL.cur && CALL.cur.id !== callId){ toast('You are already in a call.'); return; }
  const hide = permissionHint();
  const local = opts.local || await getLocal(media);
  hide();
  let r;
  try {
    const path = opts.meetingKey ? '/meetings/' + encodeURIComponent(opts.meetingKey) + '/join' : '/calls/' + encodeURIComponent(callId) + '/join';
    r = await callApi('POST', path, {tab: CALL.tab, state: {muted: opts.muted || !local.stream.getAudioTracks().length, video: !!local.stream.getVideoTracks().length && !opts.camOff}});
  } catch(e){ local.stream.getTracks().forEach(t => t.stop()); alert(e.message); return; }
  if(r.waiting){
    local.stream.getTracks().forEach(t => t.stop());
    showWaiting(r.callId || callId, r.message, () => joinCall(r.callId || callId, media, opts));
    return;
  }
  if(opts.muted) local.stream.getAudioTracks().forEach(t => t.enabled = false);
  if(opts.camOff) { local.stream.getVideoTracks().forEach(t => { t.stop(); local.stream.removeTrack(t); }); }
  const call = r.call;
  CALL.cur = {id: call.id, call, mode: call.mode, media: call.media, host: !!r.host, ice: r.ice || [], sfu: r.sfu || null,
    stream: local.stream, screen: null, muted: !local.stream.getAudioTracks().some(t => t.enabled), camOn: local.stream.getVideoTracks().length > 0,
    peers: new Map(), states: {}, joinedAt: Date.now(), panel: null, min: false, speaker: null, levels: {}, tiles: new Map(), hand: false};
  // Everyone already in the call: their microphone / camera / screen as the server last heard it.
  (call.participants || []).forEach(p => { if(p.state === 'joined' && p.id !== CHAT.me) CALL.cur.states[p.id] = {muted: !!p.muted, video: !!p.video, screen: !!p.screen, hand: !!p.hand}; });
  (local.notes || []).forEach(n => toast(n));
  buildStage();
  try {
    if(CALL.cur.mode === 'sfu') await sfuStart();
    else meshSync(call);
  } catch(e){ toast('The call could not connect: ' + (e.message || e)); }
  sendState();
  startMeters();
}
function showWaiting(id, why, retry){
  CALL.lobbyWait = {id, retry};
  let el = document.getElementById('callWaiting');
  if(!el){ el = document.createElement('div'); el.id = 'callWaiting'; el.className = 'call-waiting'; document.body.appendChild(el); }
  el.innerHTML = `<div class="call-waiting-card"><div style="font-size:34px">🚪</div><b>Waiting to be let in</b>
    <div class="chat-sub" style="margin:6px 0 12px">${esc2(why || 'The host has been asked to let you in.')}</div>
    <button class="btn" onclick="callLeaveWaiting()">Cancel</button></div>`;
}
function closeWaiting(){ const el = document.getElementById('callWaiting'); if(el) el.remove(); }
window.callLeaveWaiting = function(){ const w = CALL.lobbyWait; CALL.lobbyWait = null; closeWaiting(); if(w) callApi('POST', '/calls/' + encodeURIComponent(w.id) + '/leave', {tab: CALL.tab}).catch(()=>{}); };

async function refreshCall(){
  const c = CALL.cur; if(!c) return;
  try { const r = await callApi('GET', '/calls/' + encodeURIComponent(c.id)); onUpdate({call: r.call}); } catch(e){}
}
function onUpdate(d){
  const call = d.call; if(!call) return;
  if(CALL.ringing.has(call.id)){
    const me = (call.participants || []).find(p => p.id === CHAT.me);
    if(!me || me.state !== 'ringing'){ CALL.ringing.delete(call.id); drawRings(); }
  }
  const c = CALL.cur; if(!c || c.id !== call.id) return;
  c.call = call;
  call.participants.forEach(p => { if(p.state === 'joined') c.states[p.id] = Object.assign({}, c.states[p.id], {muted: p.muted, video: p.video, screen: p.screen, hand: p.hand}); });
  c.host = (call.hosts || []).includes(CHAT.me);
  if(c.mode === 'mesh') meshSync(call);
  drawTiles(); drawSide(); drawBar(); drawHead();
}
function onEnded(d){
  if(CALL.ringing.has(d.id)){ CALL.ringing.delete(d.id); drawRings(); if(d.reason === 'missed') toast('📞 Missed call'); }
  if(CALL.lobbyWait && CALL.lobbyWait.id === d.id){ CALL.lobbyWait = null; closeWaiting(); toast(d.reason === 'denied' ? 'The host did not let you in.' : 'The call ended.'); }
  const c = CALL.cur; if(!c || c.id !== d.id) return;
  teardown(true);
  toast(d.reason === 'rejected' ? 'The call was declined.' : d.reason === 'missed' ? 'No answer.' : 'The call ended.');
  CALL.history = null; if(CALL.tabView === 'calls') drawTabBody();
}

/* ------------------------------------------------------------- mesh */
const keyOf = (member, tab) => member + '|' + tab;
const myKey = () => keyOf(CHAT.me, CALL.tab);
function meshSync(call){
  const c = CALL.cur; if(!c) return;
  const here = new Set();
  call.participants.filter(p => p.state === 'joined' && p.id !== CHAT.me && p.tab).forEach(p => {
    const k = keyOf(p.id, p.tab); here.add(k);
    // One side offers, decided the same way on both: no two offers cross.
    if(!c.peers.has(k) && myKey() < k) meshPeer(p.id, p.tab, true);
  });
  [...c.peers.keys()].forEach(k => { if(!here.has(k)) { const p = c.peers.get(k); try { p.pc.close(); } catch(e){} c.peers.delete(k); removeTile(p.member); } });
}
function videoTrackOut(){ const c = CALL.cur; return c.screen || c.stream.getVideoTracks()[0] || null; }
function meshPeer(member, tab, initiator){
  const c = CALL.cur;
  const pc = new RTCPeerConnection({iceServers: c.ice});
  const peer = {pc, member, tab, initiator, pending: [], stream: new MediaStream()};
  c.peers.set(keyOf(member, tab), peer);
  const signal = (kind, data) => callApi('POST', '/calls/' + encodeURIComponent(c.id) + '/signal', {to: member, kind, data}).catch(()=>{});
  pc.onicecandidate = e => { if(e.candidate) signal('ice', e.candidate.toJSON()); };
  pc.ontrack = e => {
    if(!peer.stream.getTracks().includes(e.track)) peer.stream.addTrack(e.track);
    e.track.onunmute = () => drawTiles();
    setTileMedia(member, peer.stream);
  };
  pc.onconnectionstatechange = async () => {
    if(pc.connectionState === 'failed' && peer.initiator){
      try { const o = await pc.createOffer({iceRestart: true}); await pc.setLocalDescription(o); signal('offer', pc.localDescription.toJSON()); } catch(e){}
    }
    drawTiles();
  };
  peer.signal = signal;
  if(initiator){
    const a = c.stream.getAudioTracks()[0];
    pc.addTransceiver(a || 'audio', {direction: 'sendrecv', streams: [c.stream]});
    pc.addTransceiver(videoTrackOut() || 'video', {direction: 'sendrecv', streams: [c.stream]});
    (async () => { try { const o = await pc.createOffer(); await pc.setLocalDescription(o); signal('offer', pc.localDescription.toJSON()); } catch(e){ console.error('offer', e); } })();
  }
  ensureTile(member);
  return peer;
}
async function onSignal(d){
  const c = CALL.cur; if(!c || c.id !== d.id || c.mode !== 'mesh') return;
  if(d.toTab && d.toTab !== CALL.tab) return;
  const k = keyOf(d.from, d.fromTab);
  let peer = c.peers.get(k);
  try {
    if(d.kind === 'offer'){
      if(!peer) peer = meshPeer(d.from, d.fromTab, false);
      const pc = peer.pc;
      await pc.setRemoteDescription(d.data);
      pc.getTransceivers().forEach(tx => {
        const kind = tx.receiver && tx.receiver.track && tx.receiver.track.kind;
        if(kind === 'audio') tx.sender.replaceTrack(c.stream.getAudioTracks()[0] || null);
        if(kind === 'video') tx.sender.replaceTrack(videoTrackOut());
        try { tx.direction = 'sendrecv'; if(tx.sender.setStreams) tx.sender.setStreams(c.stream); } catch(e){}
      });
      const a = await pc.createAnswer(); await pc.setLocalDescription(a);
      peer.signal('answer', pc.localDescription.toJSON());
      flushIce(peer);
    } else if(d.kind === 'answer' && peer){
      await peer.pc.setRemoteDescription(d.data); flushIce(peer);
    } else if(d.kind === 'ice'){
      if(!peer){ return; }
      if(peer.pc.remoteDescription) await peer.pc.addIceCandidate(d.data).catch(()=>{});
      else peer.pending.push(d.data);
    }
  } catch(e){ console.error('signal', d.kind, e); }
}
function flushIce(peer){ const list = peer.pending.splice(0); list.forEach(x => peer.pc.addIceCandidate(x).catch(()=>{})); }
function meshReplaceVideo(){
  const c = CALL.cur; if(!c) return;
  c.peers.forEach(p => p.pc.getTransceivers().forEach(tx => { if(tx.receiver.track && tx.receiver.track.kind === 'video') tx.sender.replaceTrack(videoTrackOut()).catch(()=>{}); }));
}
function meshReplaceAudio(){
  const c = CALL.cur; if(!c) return;
  c.peers.forEach(p => p.pc.getTransceivers().forEach(tx => { if(tx.receiver.track && tx.receiver.track.kind === 'audio') tx.sender.replaceTrack(c.stream.getAudioTracks()[0] || null).catch(()=>{}); }));
}

/* ------------------------------------------------------- SFU (LiveKit) */
function loadLiveKit(){
  if(window.LivekitClient) return Promise.resolve(window.LivekitClient);
  return new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/lib/livekit/livekit-client.umd.js';
    s.onload = () => window.LivekitClient ? res(window.LivekitClient) : rej(new Error('The meeting client did not load.'));
    s.onerror = () => rej(new Error('The meeting client could not be loaded.')); document.head.appendChild(s); });
}
async function sfuStart(){
  const c = CALL.cur, LK = await loadLiveKit();
  const room = new LK.Room({adaptiveStream: true, dynacast: true, audioCaptureDefaults: {echoCancellation: true, noiseSuppression: true}});
  c.room = room;
  const E = LK.RoomEvent;
  const refreshRemote = () => {
    room.remoteParticipants.forEach(p => {
      const cam = p.getTrackPublication(LK.Track.Source.Camera), mic = p.getTrackPublication(LK.Track.Source.Microphone), scr = p.getTrackPublication(LK.Track.Source.ScreenShare);
      const ms = new MediaStream();
      if(cam && cam.track && !cam.isMuted) ms.addTrack(cam.track.mediaStreamTrack);
      if(mic && mic.track) ms.addTrack(mic.track.mediaStreamTrack);
      ensureTile(p.identity); setTileMedia(p.identity, ms);
      if(scr && scr.track){ const ss = new MediaStream([scr.track.mediaStreamTrack]); ensureTile(p.identity + ':screen'); setTileMedia(p.identity + ':screen', ss); }
      else removeTile(p.identity + ':screen');
    });
    drawTiles();
  };
  room.on(E.TrackSubscribed, refreshRemote).on(E.TrackUnsubscribed, refreshRemote).on(E.TrackMuted, refreshRemote).on(E.TrackUnmuted, refreshRemote)
    .on(E.ParticipantConnected, refreshRemote)
    .on(E.ParticipantDisconnected, p => { removeTile(p.identity); removeTile(p.identity + ':screen'); drawTiles(); })
    .on(E.LocalTrackUnpublished, () => drawTiles())
    .on(E.Disconnected, () => { if(CALL.cur && CALL.cur.room === room && !CALL.cur.leaving){ toast('Disconnected from the meeting server.'); teardown(); } });
  await room.connect(c.sfu.url, c.sfu.token, {rtcConfig: c.ice && c.ice.length ? {iceServers: c.ice} : undefined});
  // Publish what was already captured, so the browser asks once.
  const a = c.stream.getAudioTracks()[0], v = c.stream.getVideoTracks()[0];
  if(a) c.lkMic = await room.localParticipant.publishTrack(a, {source: LK.Track.Source.Microphone});
  if(v) c.lkCam = await room.localParticipant.publishTrack(v, {source: LK.Track.Source.Camera, simulcast: true});
  if(c.lkMic && c.muted) await c.lkMic.mute();
  refreshRemote();
}
async function sfuSetVideo(track){
  const c = CALL.cur, LK = window.LivekitClient;
  if(c.lkCam){ await c.room.localParticipant.unpublishTrack(c.lkCam.track, false); c.lkCam = null; }
  if(track) c.lkCam = await c.room.localParticipant.publishTrack(track, {source: LK.Track.Source.Camera, simulcast: true});
}
async function sfuSetScreen(track){
  const c = CALL.cur, LK = window.LivekitClient;
  if(c.lkScreen){ await c.room.localParticipant.unpublishTrack(c.lkScreen.track, false); c.lkScreen = null; }
  if(track) c.lkScreen = await c.room.localParticipant.publishTrack(track, {source: LK.Track.Source.ScreenShare});
}

/* --------------------------------------------------------- controls */
function sendState(){
  const c = CALL.cur; if(!c) return;
  callApi('POST', '/calls/' + encodeURIComponent(c.id) + '/state', {muted: c.muted, video: c.camOn, screen: !!c.screen, hand: c.hand}).catch(()=>{});
  c.states[CHAT.me] = {muted: c.muted, video: c.camOn, screen: !!c.screen, hand: c.hand};
  drawTiles(); drawBar(); drawSide();
}
async function setMic(on){
  const c = CALL.cur; if(!c) return;
  let a = c.stream.getAudioTracks()[0];
  if(on && !a){
    try { const s = await navigator.mediaDevices.getUserMedia({audio: CALL.micId ? {deviceId: {exact: CALL.micId}} : true}); a = s.getAudioTracks()[0]; c.stream.addTrack(a);
      if(c.mode === 'mesh') meshReplaceAudio(); else c.lkMic = await c.room.localParticipant.publishTrack(a, {source: window.LivekitClient.Track.Source.Microphone}); }
    catch(e){ toast('The microphone could not be used: ' + (e.name === 'NotAllowedError' ? 'it is blocked in the browser’s site settings.' : e.message)); return; }
  }
  if(a) a.enabled = on;
  if(c.lkMic) { try { on ? await c.lkMic.unmute() : await c.lkMic.mute(); } catch(e){} }
  c.muted = !on;
  sendState();
}
window.callToggleMic = () => setMic(CALL.cur && CALL.cur.muted);
window.callToggleCam = async function(){
  const c = CALL.cur; if(!c) return;
  if(extras().video === false){ toast('Video is switched off for the firm.'); return; }
  if(c.camOn){
    c.stream.getVideoTracks().forEach(t => { t.stop(); c.stream.removeTrack(t); });
    c.camOn = false;
    if(c.mode === 'mesh') meshReplaceVideo(); else await sfuSetVideo(null);
  } else {
    try {
      const s = await navigator.mediaDevices.getUserMedia({video: CALL.camId ? {deviceId: {exact: CALL.camId}, width: {ideal: 1280}, height: {ideal: 720}} : {width: {ideal: 1280}, height: {ideal: 720}}});
      const v = s.getVideoTracks()[0]; c.stream.addTrack(v); c.camOn = true;
      if(c.mode === 'mesh') meshReplaceVideo(); else await sfuSetVideo(v);
    } catch(e){ toast('The camera could not be used: ' + (e.name === 'NotAllowedError' ? 'it is blocked in the browser’s site settings.' : e.message)); return; }
  }
  setTileMedia(CHAT.me, localPreview());
  sendState();
};
window.callToggleScreen = async function(){
  const c = CALL.cur; if(!c) return;
  if(extras().screenShare === false){ toast('Screen sharing is switched off for the firm.'); return; }
  if(c.screen){ stopScreen(); return; }
  if(!canShare()){ toast('This browser cannot share its screen (most phones cannot).'); return; }
  try {
    // The browser offers the whole screen, a window or a tab, as it supports.
    const s = await navigator.mediaDevices.getDisplayMedia({video: {frameRate: {ideal: 15}}, audio: false});
    const t = s.getVideoTracks()[0];
    t.onended = () => stopScreen();
    c.screen = t;
    if(c.mode === 'mesh') meshReplaceVideo(); else await sfuSetScreen(t);
    setTileMedia(CHAT.me, localPreview());
    sendState();
  } catch(e){ if(e.name !== 'NotAllowedError') toast('Screen sharing did not start: ' + e.message); }
};
async function stopScreen(){
  const c = CALL.cur; if(!c || !c.screen) return;
  try { c.screen.stop(); } catch(e){}
  c.screen = null;
  if(c.mode === 'mesh') meshReplaceVideo(); else await sfuSetScreen(null);
  setTileMedia(CHAT.me, localPreview());
  sendState();
}
window.callToggleSpeaker = function(){ CALL.speakerOff = !CALL.speakerOff; applyAudioOut(); drawBar(); };
window.callToggleHand = function(){ const c = CALL.cur; if(!c) return; c.hand = !c.hand; sendState(); };
function applyAudioOut(){
  document.querySelectorAll('#callStage audio').forEach(a => { a.muted = CALL.speakerOff; if(CALL.sinkId && a.setSinkId) a.setSinkId(CALL.sinkId).catch(()=>{}); });
}
window.callHangup = async function(){
  const c = CALL.cur; if(!c) return;
  c.leaving = true;
  await callApi('POST', '/calls/' + encodeURIComponent(c.id) + '/leave', {tab: CALL.tab}).catch(()=>{});
  teardown(true);
};
window.callEndForAll = async function(){
  const c = CALL.cur; if(!c) return;
  if(!confirm('End the call for everyone?')) return;
  await callApi('POST', '/calls/' + encodeURIComponent(c.id) + '/host', {action: 'end'}).catch(e => alert(e.message));
};
window.callHost = async function(action, member){
  const c = CALL.cur; if(!c) return;
  if(action === 'remove' && !confirm('Remove ' + nameOf(member) + ' from the call?')) return;
  try { await callApi('POST', '/calls/' + encodeURIComponent(c.id) + '/host', {action, member}); } catch(e){ alert(e.message); }
};
window.callMinimize = function(){ const c = CALL.cur; if(!c) return; c.min = !c.min; document.getElementById('callStage').classList.toggle('min', c.min); drawTiles(); };
window.callPanel = function(which){ const c = CALL.cur; if(!c) return; c.panel = c.panel === which ? null : which; drawSide(); drawBar();
  document.getElementById('callStage').classList.toggle('side-open', !!c.panel);
  if(which === 'chat' && c.panel && c.call.convId && !CHAT.msgs[c.call.convId]) chatLoadMessages(c.call.convId).then(drawSide).catch(()=>{}); };
window.callCopyLink = function(){
  const c = CALL.cur; const m = c && c.meeting;
  const link = location.origin + (m ? m.link : '/?view=chat&chat=' + (c ? c.call.convId : ''));
  (navigator.clipboard ? navigator.clipboard.writeText(link) : Promise.reject()).then(() => toast('Meeting link copied.'), () => prompt('Copy the link:', link));
};
window.callDevices = async function(){
  let list = [];
  try { list = await navigator.mediaDevices.enumerateDevices(); } catch(e){}
  const opt = (kind, cur) => list.filter(d => d.kind === kind).map((d, i) => `<option value="${esc2(d.deviceId)}" ${d.deviceId === cur ? 'selected' : ''}>${esc2(d.label || kind + ' ' + (i + 1))}</option>`).join('');
  openModal('Audio & video settings', `<div class="field"><label>Microphone</label><select id="callMicSel"><option value="">Default</option>${opt('audioinput', CALL.micId)}</select></div>
    <div class="field"><label>Camera</label><select id="callCamSel"><option value="">Default</option>${opt('videoinput', CALL.camId)}</select></div>
    <div class="field"><label>Speaker</label><select id="callSpkSel" ${'setSinkId' in HTMLMediaElement.prototype ? '' : 'disabled'}><option value="">Default</option>${opt('audiooutput', CALL.sinkId)}</select>
      ${'setSinkId' in HTMLMediaElement.prototype ? '' : '<div class="small-note">This browser plays calls on its default speaker.</div>'}</div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="callApplyDevices()">Apply</button>`);
};
window.callApplyDevices = async function(){
  const mic = document.getElementById('callMicSel').value, cam = document.getElementById('callCamSel').value, spk = document.getElementById('callSpkSel').value;
  closeModal();
  const c = CALL.cur;
  const micChanged = mic !== CALL.micId, camChanged = cam !== CALL.camId;
  CALL.micId = mic; CALL.camId = cam; CALL.sinkId = spk; applyAudioOut();
  if(!c) return;
  try {
    if(micChanged && c.stream.getAudioTracks().length){
      const s = await navigator.mediaDevices.getUserMedia({audio: mic ? {deviceId: {exact: mic}} : true});
      const old = c.stream.getAudioTracks()[0]; const nt = s.getAudioTracks()[0]; nt.enabled = !c.muted;
      c.stream.removeTrack(old); old.stop(); c.stream.addTrack(nt);
      if(c.mode === 'mesh') meshReplaceAudio(); else if(c.lkMic) await c.lkMic.replaceTrack(nt);
    }
    if(camChanged && c.camOn){ await callToggleCam(); await callToggleCam(); }
  } catch(e){ toast('That device could not be used: ' + e.message); }
};
function teardown(local){
  const c = CALL.cur; if(!c) return;
  c.leaving = true;
  try { c.stream.getTracks().forEach(t => t.stop()); } catch(e){}
  try { if(c.screen) c.screen.stop(); } catch(e){}
  c.peers.forEach(p => { try { p.pc.close(); } catch(e){} });
  if(c.room) { try { c.room.disconnect(); } catch(e){} }
  clearInterval(c.meterT); clearInterval(c.clockT);
  if(c.audioCtx) try { c.audioCtx.close(); } catch(e){}
  CALL.cur = null;
  const el = document.getElementById('callStage'); if(el) el.remove();
  CALL.history = null;
  if(window.render && currentView === 'chat') render();
}
window.addEventListener('pagehide', () => {
  const c = CALL.cur; if(!c) return;
  try { fetch('/api/chat/calls/' + encodeURIComponent(c.id) + '/leave', {method: 'POST', keepalive: true, headers: {'Content-Type': 'application/json'}, body: JSON.stringify({tab: CALL.tab})}); } catch(e){}
});

/* ------------------------------------------------- the call screen */
function localPreview(){ const c = CALL.cur; const v = c.screen || c.stream.getVideoTracks()[0]; return v ? new MediaStream([v]) : new MediaStream(); }
function buildStage(){
  const c = CALL.cur;
  let el = document.getElementById('callStage');
  if(el) el.remove();
  el = document.createElement('div'); el.id = 'callStage'; el.className = 'call-stage';
  el.innerHTML = `<div class="call-head" id="callHead"></div>
    <div class="call-body"><div class="call-grid" id="callGrid"></div><aside class="call-side" id="callSide"></aside></div>
    <div class="call-bar" id="callBar"></div><div id="callAudio" style="display:none"></div>`;
  document.body.appendChild(el);
  ensureTile(CHAT.me);
  setTileMedia(CHAT.me, localPreview());
  c.clockT = setInterval(() => { drawHead(); drawTiles(); }, 1000);
  if(c.call.meetingId) callApi('GET', '/meetings/' + encodeURIComponent(c.call.meetingId)).then(r => { if(CALL.cur === c){ c.meeting = r.meeting; drawHead(); drawBar(); } }).catch(()=>{});
  drawHead(); drawBar(); drawTiles(); drawSide();
}
function callLabel(c){
  if(c.call.title) return c.call.title;
  const others = c.call.participants.filter(p => p.id !== CHAT.me);
  return others.length === 1 ? nameOf(others[0].id) : others.map(p => nameOf(p.id).split(' ')[0]).join(', ');
}
function drawHead(){
  const c = CALL.cur, el = document.getElementById('callHead'); if(!c || !el) return;
  const joined = c.call.participants.filter(p => p.state === 'joined').length;
  const ringing = c.call.participants.filter(p => p.state === 'ringing').length;
  const status = c.call.status === 'ringing' && joined < 2 ? 'Ringing…' : joined < 2 && !c.peers.size && c.mode === 'mesh' ? 'Waiting for others…'
    : [...c.peers.values()].some(p => ['new', 'connecting', 'checking'].includes(p.pc.connectionState)) ? 'Connecting…' : 'On call · ' + fmtClock((Date.now() - c.joinedAt) / 1000);
  el.innerHTML = `<div style="min-width:0"><b>${esc2(callLabel(c))}</b>
      <div class="call-status" data-status="${esc2(status.split(' ')[0].replace('…', '').toLowerCase())}">${c.call.media === 'video' ? '🎥' : '📞'} ${esc2(status)}${ringing ? ' · ' + ringing + ' ringing' : ''}
      ${c.call.locked ? ' · 🔒 Locked' : ''}${c.mode === 'sfu' ? ' · via meeting server' : ''}</div></div>
    <div class="row" style="gap:6px"><button class="call-mini" title="${c.min ? 'Restore' : 'Shrink to a corner'}" onclick="callMinimize()">${c.min ? '⤢' : '⤡'}</button></div>`;
}
function drawBar(){
  const c = CALL.cur, el = document.getElementById('callBar'); if(!c || !el) return;
  const x = extras();
  const waiting = c.call.participants.filter(p => p.state === 'waiting').length;
  el.innerHTML = `
    <button class="call-btn ${c.muted ? 'off' : ''}" id="callMicBtn" title="${c.muted ? 'Unmute' : 'Mute'}" onclick="callToggleMic()">${c.muted ? '🔇' : '🎙'}</button>
    ${x.video !== false ? `<button class="call-btn ${c.camOn ? '' : 'off'}" id="callCamBtn" title="${c.camOn ? 'Turn camera off' : 'Turn camera on'}" onclick="callToggleCam()">${c.camOn ? '📹' : '🚫'}</button>` : ''}
    ${x.screenShare !== false && canShare() ? `<button class="call-btn ${c.screen ? 'on' : ''}" id="callShareBtn" title="${c.screen ? 'Stop sharing' : 'Share your screen, a window or a tab'}" onclick="callToggleScreen()">🖥</button>` : ''}
    <button class="call-btn ${CALL.speakerOff ? 'off' : ''}" id="callSpkBtn" title="${CALL.speakerOff ? 'Turn the speaker on' : 'Silence the speaker'}" onclick="callToggleSpeaker()">${CALL.speakerOff ? '🔈' : '🔊'}</button>
    <button class="call-btn ${c.hand ? 'on' : ''}" title="${c.hand ? 'Lower hand' : 'Raise hand'}" onclick="callToggleHand()">✋</button>
    <button class="call-btn ${c.panel === 'people' ? 'on' : ''}" id="callPeopleBtn" title="People" onclick="callPanel('people')">👥${waiting ? `<span class="count">${waiting}</span>` : ''}</button>
    ${c.call.convId ? `<button class="call-btn ${c.panel === 'chat' ? 'on' : ''}" id="callChatBtn" title="Chat" onclick="callPanel('chat')">💬</button>` : ''}
    <button class="call-btn" title="Audio & video settings" onclick="callDevices()">⚙</button>
    ${c.meeting ? `<button class="call-btn" title="Copy the meeting link" onclick="callCopyLink()">🔗</button>` : ''}
    <button class="call-btn end" id="callLeaveBtn" title="Leave" onclick="callHangup()">📞 Leave</button>
    ${c.host && c.call.kind !== 'direct' ? `<button class="call-btn end" title="End for everyone" onclick="callEndForAll()">End for all</button>` : ''}`;
}
function ensureTile(id){
  const c = CALL.cur; if(!c || c.tiles.has(id)) return;
  const grid = document.getElementById('callGrid'); if(!grid) return;
  const member = id.split(':')[0], isScreen = id.indexOf(':screen') > 0;
  const t = document.createElement('div'); t.className = 'call-tile'; t.dataset.tile = id;
  const p = window.chatPerson ? chatPerson(member) : {};
  t.innerHTML = `<video autoplay playsinline muted></video>
    <div class="call-face">${window.chatAvatar ? chatAvatar(p.photo, p.name, 72) : ''}</div>
    <div class="call-name"></div>`;
  grid.appendChild(t);
  let audio = null;
  if(member !== CHAT.me && !isScreen){ audio = document.createElement('audio'); audio.autoplay = true; audio.dataset.member = member; document.getElementById('callAudio').appendChild(audio); }
  c.tiles.set(id, {el: t, video: t.querySelector('video'), audio, stream: null});
}
function removeTile(id){
  const c = CALL.cur; if(!c) return;
  const t = c.tiles.get(id); if(!t) return;
  t.el.remove(); if(t.audio) t.audio.remove(); c.tiles.delete(id);
  delete c.levels[id];
}
function setTileMedia(id, stream){
  const c = CALL.cur; if(!c) return;
  ensureTile(id);
  const t = c.tiles.get(id); if(!t) return;
  t.stream = stream;
  const vids = stream.getVideoTracks(), auds = stream.getAudioTracks();
  const vs = vids.length ? new MediaStream(vids) : null;
  if(t.video.srcObject !== vs){ t.video.srcObject = vs; if(vs) t.video.play().catch(()=>{}); }
  if(t.audio){
    const as = auds.length ? new MediaStream(auds) : null;
    t.audio.srcObject = as; t.audio.muted = CALL.speakerOff;
    if(CALL.sinkId && t.audio.setSinkId) t.audio.setSinkId(CALL.sinkId).catch(()=>{});
    if(as) t.audio.play().catch(()=>{});
    watchLevel(id, as);
  }
  drawTiles();
}
function drawTiles(){
  const c = CALL.cur; if(!c) return;
  const grid = document.getElementById('callGrid'); if(!grid) return;
  let presenting = null;
  c.tiles.forEach((t, id) => {
    const member = id.split(':')[0], isScreen = id.indexOf(':screen') > 0;
    const st = c.states[member] || {};
    const live = !!(t.video.srcObject && t.video.srcObject.getVideoTracks().some(v => v.readyState === 'live' && !v.muted));
    const says = st.video === undefined && st.screen === undefined ? true : !!(st.video || st.screen);
    const hasVideo = live && (member === CHAT.me ? (c.camOn || !!c.screen) : (isScreen || says || c.mode === 'sfu'));
    t.el.classList.toggle('has-video', hasVideo);
    t.el.classList.toggle('speaking', c.speaker === id && !isScreen);
    t.el.classList.toggle('me', member === CHAT.me);
    if((isScreen || st.screen) && hasVideo) presenting = id;
    const peer = [...c.peers.values()].find(p => p.member === member);
    const conn = peer && ['new', 'connecting', 'checking'].includes(peer.pc.connectionState) ? ' · connecting…' : peer && peer.pc.connectionState === 'failed' ? ' · connection lost' : '';
    t.el.querySelector('.call-name').innerHTML = `${st.muted && !isScreen ? '🔇 ' : ''}${st.hand && !isScreen ? '✋ ' : ''}${esc2(member === CHAT.me ? 'You' : nameOf(member))}${isScreen || (st.screen && !isScreen) ? ' · presenting' : ''}${esc2(conn)}`;
    t.video.style.transform = member === CHAT.me && !c.screen && !isScreen ? 'scaleX(-1)' : '';
  });
  c.tiles.forEach((t, id) => t.el.classList.toggle('spot', id === presenting));
  grid.classList.toggle('presenting', !!presenting);
  grid.dataset.count = String(c.tiles.size);
}
function drawSide(){
  const c = CALL.cur, el = document.getElementById('callSide'); if(!c || !el) return;
  if(!c.panel){ el.innerHTML = ''; return; }
  if(c.panel === 'people'){
    const parts = c.call.participants.slice().sort((a, b) => ({joined: 0, waiting: 1, ringing: 2}[a.state] ?? 3) - ({joined: 0, waiting: 1, ringing: 2}[b.state] ?? 3));
    const label = {joined: 'In the call', ringing: 'Ringing', waiting: 'Waiting to join', invited: 'Invited', left: 'Left', missed: 'Missed', rejected: 'Declined', removed: 'Removed', denied: 'Not let in'};
    el.innerHTML = `<div class="between"><b>People</b><button class="call-mini" onclick="callPanel('people')">✕</button></div>
      ${c.host ? `<div class="row" style="gap:6px;margin:8px 0;flex-wrap:wrap">
        <button class="btn sm" onclick="callHost('mute-all')">🔇 Mute all</button>
        <button class="btn sm" onclick="callHost('${c.call.locked ? 'unlock' : 'lock'}')">${c.call.locked ? '🔓 Unlock' : '🔒 Lock'}</button>
        ${c.call.kind !== 'direct' ? `<button class="btn sm" onclick="callInvite()">+ Invite</button>` : ''}</div>` : ''}
      ${parts.map(p => { const st = c.states[p.id] || p;
        return `<div class="chat-member" data-cp="${esc2(p.id)}">${window.chatAvatar ? chatAvatar(chatPerson(p.id).photo, nameOf(p.id), 30) : ''}
          <div style="flex:1;min-width:0"><b>${esc2(p.id === CHAT.me ? 'You' : nameOf(p.id))}</b>${(c.call.hosts || []).includes(p.id) ? ' <span class="badge warn">Host</span>' : ''}
            <div class="chat-sub">${esc2(label[p.state] || p.state)}${p.state === 'joined' ? (st.muted ? ' · 🔇' : ' · 🎙') + (st.video ? ' · 📹' : '') + (st.screen ? ' · 🖥' : '') + (st.hand ? ' · ✋' : '') : ''}</div></div>
          ${c.host && p.state === 'waiting' ? `<button class="btn sm primary" data-admit="${esc2(p.id)}" onclick="callHost('admit', '${esc2(p.id)}')">Admit</button><button class="btn sm ghost" onclick="callHost('deny', '${esc2(p.id)}')">✕</button>` : ''}
          ${c.host && p.state === 'joined' && p.id !== CHAT.me ? `<button class="btn sm ghost" title="Mute" data-mute="${esc2(p.id)}" onclick="callHost('mute', '${esc2(p.id)}')">🔇</button>
            <button class="btn sm ghost" title="Remove from the call" data-kick="${esc2(p.id)}" onclick="callHost('remove', '${esc2(p.id)}')">✕</button>` : ''}</div>`; }).join('')}`;
    return;
  }
  // In-call chat: the conversation the call belongs to.
  const conv = CHAT.convs[c.call.convId];
  el.innerHTML = `<div class="between"><b>Chat</b><button class="call-mini" onclick="callPanel('chat')">✕</button></div>
    <div class="call-chat-msgs" id="callChatMsgs">${conv && window.chatMessagesHtml ? chatMessagesHtml(conv) : '<div class="chat-none">Loading…</div>'}</div>
    <div class="chat-tray" id="callChatTray">${callTrayHtml()}</div>
    <div class="chat-compose-row"><label class="btn sm ghost" style="margin:0;cursor:pointer" title="Share files">📎<input type="file" multiple style="display:none" onchange="callStage(this.files); this.value=''"></label>
      <textarea id="callChatInput" rows="1" placeholder="Message everyone" onkeydown="if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();callChatSend();}"></textarea>
      <button class="btn primary sm" onclick="callChatSend()">Send</button></div>`;
  const box = document.getElementById('callChatMsgs'); if(box) box.scrollTop = box.scrollHeight;
}
CALL.tray = [];
function callTrayHtml(){ return CALL.tray.map((f, i) => `<div class="chat-chip"><span class="chat-chip-ico">📄</span><span class="chat-chip-name"><b>${esc2(f.name)}</b></span><button onclick="CALL.tray.splice(${i},1); document.getElementById('callChatTray').innerHTML = ''">✕</button></div>`).join(''); }
window.callStage = function(files){
  Array.from(files || []).slice(0, 10).forEach(f => { const item = {name: f.name, size: f.size, data: ''}; CALL.tray.push(item);
    const rd = new FileReader(); rd.onload = () => { item.data = String(rd.result).split(',')[1] || ''; }; rd.readAsDataURL(f); });
  const t = document.getElementById('callChatTray'); if(t) t.innerHTML = callTrayHtml();
};
window.callChatSend = async function(){
  const c = CALL.cur; if(!c || !c.call.convId) return;
  const el = document.getElementById('callChatInput'); const text = (el.value || '').trim();
  const files = CALL.tray.splice(0);
  if(!text && !files.length) return;
  el.value = ''; document.getElementById('callChatTray').innerHTML = '';
  if(!files.length) await chatPost(c.call.convId, {body: text, clientId: chatClientId()});
  for(let i = 0; i < files.length; i++) await chatPost(c.call.convId, {body: i ? '' : text, clientId: chatClientId(), file: {name: files[i].name, size: files[i].size, data: files[i].data}});
  drawSide();
};
window.callInvite = async function(){
  let list = []; try { list = await chatDirectory(); } catch(e){ alert(e.message); return; }
  const c = CALL.cur; const have = new Set(c.call.participants.filter(p => ['joined', 'ringing'].includes(p.state)).map(p => p.id));
  openModal('Invite to the call', `<div class="chat-pick" id="callInviteList">${chatPeopleRows(list.filter(p => !have.has(p.id)), 'pick')}</div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" onclick="callInviteSend()">Ring them</button>`);
};
window.callInviteSend = async function(){
  const ids = [...document.querySelectorAll('#callInviteList input:checked')].map(x => x.value);
  if(!ids.length) return;
  try { await callApi('POST', '/calls/' + encodeURIComponent(CALL.cur.id) + '/invite', {memberIds: ids}); closeModal(); } catch(e){ alert(e.message); }
};
// Messages arriving for the call's conversation appear in the in-call chat too.
const _redraw = window.chatRedraw;
if(_redraw) window.chatRedraw = function(){ _redraw.apply(this, arguments); const c = CALL.cur; if(c && c.panel === 'chat') drawSide(); };

/* --------------------------------------------- who is speaking */
function startMeters(){
  const c = CALL.cur; if(!c) return;
  watchLevel(CHAT.me, c.stream.getAudioTracks().length ? new MediaStream(c.stream.getAudioTracks()) : null);
  c.meterT = setInterval(() => {
    let best = null, bestV = 0.02;
    Object.keys(c.levels).forEach(id => { const L = c.levels[id]; if(!L) return; L.an.getByteTimeDomainData(L.buf);
      let sum = 0; for(let i = 0; i < L.buf.length; i++){ const v = (L.buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / L.buf.length); const st = c.states[id] || {};
      if(id === CHAT.me && c.muted) return; if(st.muted) return;
      if(rms > bestV){ bestV = rms; best = id; } });
    if(best !== c.speaker){ c.speaker = best; drawTiles(); }
  }, 350);
}
function watchLevel(id, stream){
  const c = CALL.cur; if(!c) return;
  if(!stream || !stream.getAudioTracks().length){ delete c.levels[id]; return; }
  try {
    c.audioCtx = c.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if(c.audioCtx.state === 'suspended') c.audioCtx.resume().catch(()=>{});
    const src = c.audioCtx.createMediaStreamSource(stream), an = c.audioCtx.createAnalyser(); an.fftSize = 512;
    src.connect(an); c.levels[id] = {an, buf: new Uint8Array(an.fftSize)};
  } catch(e){}
}

/* ================================================================
   CALLS AND MEETINGS ON THE CHAT PAGE
   ================================================================ */
window.callHeadButtons = function(c){
  const x = extras();
  if(!x.available || !c) return '';
  const live = CALL.cur && CALL.cur.call.convId === c.id;
  return `<button class="btn sm ghost" id="callVoiceBtn" title="Voice call" onclick="callStart('${esc2(c.id)}', 'audio')" ${live ? 'disabled' : ''}>📞</button>
    ${x.video !== false ? `<button class="btn sm ghost" id="callVideoBtn" title="Video call" onclick="callStart('${esc2(c.id)}', 'video')" ${live ? 'disabled' : ''}>🎥</button>` : ''}`;
};
window.callTabsHtml = function(){
  const x = extras(); if(!x.available) return '';
  const t = CALL.tabView;
  return `<div class="chat-tabs" id="chatTabs">
    <button class="${t === 'chats' ? 'on' : ''}" onclick="callSetTab('chats')">💬 Chats</button>
    <button class="${t === 'calls' ? 'on' : ''}" id="chatTabCalls" onclick="callSetTab('calls')">📞 Calls</button>
    <button class="${t === 'meetings' ? 'on' : ''}" id="chatTabMeetings" onclick="callSetTab('meetings')">📅 Meetings</button></div>`;
};
window.callSetTab = function(t){ CALL.tabView = t; render(); };
window.callTabBody = function(){
  if(CALL.tabView === 'calls') return `<div class="chat-list" id="callTabBody">${callsListHtml()}</div>`;
  if(CALL.tabView === 'meetings') return `<div class="chat-list" id="callTabBody">${meetingsListHtml()}</div>`;
  return null;
};
function drawTabBody(){ const el = document.getElementById('callTabBody'); if(el) el.innerHTML = CALL.tabView === 'calls' ? callsListHtml() : meetingsListHtml(); }
function callsListHtml(){
  if(!CALL.history){ callApi('GET', '/calls/history').then(r => { CALL.history = r.calls || []; drawTabBody(); }).catch(e => { CALL.history = []; drawTabBody(); }); return '<div class="chat-none">Loading…</div>'; }
  if(!CALL.history.length) return '<div class="chat-none">No calls yet. Start one from any chat with 📞 or 🎥.</div>';
  return CALL.history.map(c => {
    const out = c.startedBy === CHAT.me;
    const missed = !out && ['missed', 'ringing'].includes(c.myState);
    const who = c.title || c.participants.filter(p => p.id !== CHAT.me).map(p => p.name).join(', ');
    const icon = missed ? '↙️' : out ? '↗️' : '↙️';
    const line = (c.status === 'missed' || missed ? (out ? 'No answer' : 'Missed') : c.status === 'rejected' ? 'Declined' : c.status === 'ongoing' || c.status === 'ringing' ? 'In progress' : fmtDur(c.mySeconds || 0));
    return `<div class="chat-item" data-call="${esc2(c.id)}">
      <span style="font-size:22px;width:40px;text-align:center">${c.kind === 'meeting' ? '📅' : c.media === 'video' ? '🎥' : '📞'}</span>
      <div class="chat-item-main"><div class="between"><b style="${missed ? 'color:var(--danger)' : ''}">${esc2(who || 'Call')}</b><span class="chat-when">${esc2(fmtWhen(c.createdAt))}</span></div>
        <div class="chat-prev">${icon} ${out ? 'Outgoing' : 'Incoming'} · ${esc2(line)}${c.participants.filter(p => p.firstJoinedAt).length > 2 ? ' · ' + c.participants.filter(p => p.firstJoinedAt).length + ' people' : ''}</div></div>
      ${c.convId && c.kind !== 'meeting' ? `<button class="btn sm ghost" title="Call back" onclick="event.stopPropagation(); callStart('${esc2(c.convId)}', '${c.media}')">${c.media === 'video' ? '🎥' : '📞'}</button>` : ''}</div>`;
  }).join('');
}
function meetingsListHtml(){
  if(!CALL.meetings){ callApi('GET', '/meetings').then(r => { CALL.meetings = r.meetings || []; CALL.canMeet = r.canCreate; drawTabBody(); }).catch(() => { CALL.meetings = []; drawTabBody(); }); return '<div class="chat-none">Loading…</div>'; }
  const groups = [['ongoing', 'Happening now'], ['upcoming', 'Upcoming'], ['completed', 'Completed'], ['cancelled', 'Cancelled']];
  const by = p => CALL.meetings.filter(m => m.phase === p).sort((a, b) => p === 'upcoming' ? a.scheduledAt.localeCompare(b.scheduledAt) : b.scheduledAt.localeCompare(a.scheduledAt));
  const head = (extras().canCreateMeetings || CALL.canMeet) ? `<div class="row" style="gap:6px;padding:8px 12px"><button class="btn sm primary" id="meetNowBtn" onclick="meetingNew(true)">🎥 Meet now</button>
    <button class="btn sm" id="meetScheduleBtn" onclick="meetingNew(false)">📅 Schedule</button></div>` : '';
  const body = groups.map(([p, label]) => { const list = by(p); if(!list.length) return '';
    return `<div class="chat-none" style="text-align:left;padding:8px 12px 2px"><b>${label}</b></div>` + list.map(m => `<div class="chat-item" data-meeting="${esc2(m.id)}" onclick="meetingOpen('${esc2(m.id)}')">
      <span style="font-size:22px;width:40px;text-align:center">${p === 'ongoing' ? '🟢' : '📅'}</span>
      <div class="chat-item-main"><div class="between"><b>${esc2(m.title)}</b><span class="chat-when">${esc2(fmtWhen(m.scheduledAt))}</span></div>
        <div class="chat-prev">${esc2(m.hostName)} · ${m.invitees.length + 1} invited${p === 'completed' && m.actualSeconds != null ? ' · ' + fmtDur(m.actualSeconds) + ' · ' + m.attended.length + ' attended' : ' · ' + m.durationMins + ' min'}</div></div>
      ${p === 'ongoing' || p === 'upcoming' ? `<button class="btn sm ${p === 'ongoing' ? 'primary' : ''}" onclick="event.stopPropagation(); openMeeting('${esc2(m.token)}')">Join</button>` : ''}</div>`).join(''); }).join('');
  return head + (body || '<div class="chat-none">No meetings yet.</div>');
}
window.meetingNew = async function(now){
  let list = []; try { list = await chatDirectory(); } catch(e){ alert(e.message); return; }
  const d = new Date(Date.now() + 3600000); d.setMinutes(0, 0, 0);
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  openModal(now ? 'Meet now' : 'Schedule a meeting', `<div class="field"><label>Title</label><input type="text" id="meetTitle" maxlength="120" placeholder="e.g. Weekly branch review"></div>
    ${now ? '' : `<div class="row" style="gap:10px;flex-wrap:wrap"><div class="field"><label>Date & time</label><input type="datetime-local" id="meetWhen" value="${local}"></div>
      <div class="field"><label>Duration (minutes)</label><input type="number" id="meetDur" value="30" min="5" max="600" step="5"></div></div>`}
    <div class="field"><label>Agenda (optional)</label><textarea id="meetAgenda" rows="2" maxlength="2000"></textarea></div>
    <div class="row" style="gap:10px;flex-wrap:wrap"><div class="field"><label>Who can join with the link</label><select id="meetAccess">
      <option value="invited">Only invited people (others wait for the host)</option><option value="firm">Anyone in the firm who can chat</option></select></div>
      ${extras().video !== false ? `<div class="field"><label>Type</label><select id="meetMedia"><option value="video">Video meeting</option><option value="audio">Voice only</option></select></div>` : ''}</div>
    <div class="field"><label>Invite</label><input type="search" class="chat-search" placeholder="Search" oninput="chatPickFilter(this.value)"></div>
    <div class="chat-pick" id="meetPeople">${chatPeopleRows(list, 'pick')}</div>`,
    `<button class="btn" onclick="closeModal()">Cancel</button><button class="btn primary" id="meetCreate" onclick="meetingCreate(${now ? 'true' : 'false'})">${now ? 'Start meeting' : 'Schedule'}</button>`);
};
window.meetingCreate = async function(now){
  const v = id => (document.getElementById(id) || {}).value;
  const title = (v('meetTitle') || '').trim() || (now ? 'Meeting' : '');
  if(!title){ alert('Give the meeting a title.'); return; }
  const invitees = [...document.querySelectorAll('#meetPeople input:checked')].map(x => x.value);
  const body = {title, agenda: v('meetAgenda') || '', invitees, access: v('meetAccess'), media: v('meetMedia') || 'video'};
  if(now) body.now = true; else { const w = v('meetWhen'); if(!w){ alert('Choose a date and time.'); return; } body.scheduledAt = new Date(w).toISOString(); body.durationMins = Number(v('meetDur')) || 30; }
  try {
    const r = await callApi('POST', '/meetings', body);
    closeModal(); CALL.meetings = null;
    if(now) openMeeting(r.meeting.token); else { meetingOpen(r.meeting.id); drawTabBody(); }
  } catch(e){ alert(e.message); }
};
window.meetingOpen = async function(id){
  let r; try { r = await callApi('GET', '/meetings/' + encodeURIComponent(id)); } catch(e){ alert(e.message); return; }
  const m = r.meeting;
  const link = location.origin + m.link;
  openModal(m.title, `<div id="meetingBox">
    <div class="chat-kv">
      <div><span>When</span><b>${esc2(fmtWhen(m.scheduledAt))} · ${m.durationMins} min</b></div>
      <div><span>Host</span><b>${esc2(m.hostName)}</b></div>
      <div><span>Status</span><b>${esc2({ongoing: 'Happening now', upcoming: 'Upcoming', completed: 'Completed', cancelled: 'Cancelled'}[m.phase])}</b></div>
      <div><span>Who can join</span><b>${m.access === 'firm' ? 'Anyone in the firm' : 'Invited people'}</b></div>
      ${m.agenda ? `<div><span>Agenda</span><b style="white-space:pre-wrap;text-align:right">${esc2(m.agenda)}</b></div>` : ''}</div>
    <div class="field" style="margin-top:10px"><label>Meeting link (opens in BOSS — people still sign in)</label>
      <div class="row" style="gap:6px"><input type="text" readonly value="${esc2(link)}" id="meetLink" style="flex:1"><button class="btn sm" onclick="navigator.clipboard&&navigator.clipboard.writeText(document.getElementById('meetLink').value); this.textContent='Copied'">Copy</button></div></div>
    <div class="section-title">Invited (${m.invitees.length + 1})</div>
    <div class="chat-sub">${esc2([m.hostName + ' (host)'].concat(m.invitees.map(i => i.name)).join(', '))}</div>
    ${m.attended && m.attended.length ? `<div class="section-title">Attended</div>${m.attended.map(a => `<div class="chat-sub">${esc2(a.name)} · ${fmtDur(a.seconds)}</div>`).join('')}` : ''}
    ${m.actualSeconds != null ? `<div class="chat-sub" style="margin-top:6px">Lasted ${fmtDur(m.actualSeconds)}</div>` : ''}</div>`,
    `<button class="btn" onclick="closeModal()">Close</button>
     ${m.isHost && m.phase === 'upcoming' ? `<button class="btn" onclick="meetingReschedule('${esc2(m.id)}')">Reschedule</button><button class="btn" style="color:var(--danger)" onclick="meetingCancel('${esc2(m.id)}')">Cancel meeting</button>` : ''}
     ${m.convId ? `<button class="btn" onclick="closeModal(); CALL.tabView='chats'; navigate('chat', '${esc2(m.convId)}')">💬 Meeting chat</button>` : ''}
     ${m.phase === 'ongoing' || m.phase === 'upcoming' ? `<button class="btn primary" id="meetJoinBtn" onclick="closeModal(); openMeeting('${esc2(m.token)}')">Join</button>` : ''}`);
};
window.meetingReschedule = async function(id){
  const w = prompt('New date and time (YYYY-MM-DD HH:MM, your local time):'); if(!w) return;
  const d = new Date(w.replace(' ', 'T')); if(isNaN(d)){ alert('That is not a date and time.'); return; }
  try { await callApi('PATCH', '/meetings/' + encodeURIComponent(id), {scheduledAt: d.toISOString()}); closeModal(); CALL.meetings = null; drawTabBody(); } catch(e){ alert(e.message); }
};
window.meetingCancel = async function(id){
  if(!confirm('Cancel this meeting? Everyone invited is told in the meeting chat.')) return;
  try { await callApi('PATCH', '/meetings/' + encodeURIComponent(id), {cancel: true}); closeModal(); CALL.meetings = null; drawTabBody(); } catch(e){ alert(e.message); }
};
/* Before joining: see yourself, choose microphone and camera. */
window.openMeeting = async function(token){
  if(CALL.cur){ toast('You are already in a call.'); return; }
  let r; try { r = await callApi('GET', '/meetings/' + encodeURIComponent(token)); } catch(e){ alert(e.message); return; }
  const m = r.meeting;
  if(m.phase === 'cancelled'){ alert('“' + m.title + '” was cancelled.'); return; }
  const media = m.media || 'video';
  const hide = permissionHint();
  const local = await getLocal(media);
  hide();
  CALL.pre = {token, local, muted: false, camOff: false, media};
  // A layer of its own: the page's own redraws (on load, on live updates) never close it.
  let el = document.getElementById('callPreLayer');
  if(!el){ el = document.createElement('div'); el.id = 'callPreLayer'; el.className = 'call-waiting'; document.body.appendChild(el); }
  el.innerHTML = `<div class="call-waiting-card" id="meetPrejoin" style="max-width:520px;width:calc(100vw - 32px);text-align:left">
    <b style="font-size:16px">${esc2(m.title)}</b>
    <div class="call-pre" style="margin-top:8px"><video id="callPreVideo" autoplay playsinline muted></video><div class="call-pre-off" id="callPreOff">Camera off</div></div>
    <div class="chat-sub" style="margin:6px 0">${esc2(fmtWhen(m.scheduledAt))} · hosted by ${esc2(m.hostName)}${r.outsider ? ' · you are not on the invite list — the host will be asked to let you in' : ''}</div>
    ${(local.notes || []).map(n => `<div class="small-note" style="color:var(--warn)">${esc2(n)}</div>`).join('')}
    <div class="between" style="margin-top:10px"><div class="row" style="gap:8px">
      <button class="call-btn" id="preMic" onclick="callPreToggle('mic')">🎙</button>
      ${local.stream.getVideoTracks().length ? `<button class="call-btn" id="preCam" onclick="callPreToggle('cam')">📹</button>` : ''}</div>
      <div class="row" style="gap:8px"><button class="btn" onclick="callPreCancel()">Cancel</button><button class="btn primary" id="meetJoinNow" onclick="callPreJoin()">Join now</button></div></div></div>`;
  const v = document.getElementById('callPreVideo'); if(v){ v.srcObject = local.stream; v.style.transform = 'scaleX(-1)'; }
  callPreDraw();
};
function callPreDraw(){ const p = CALL.pre; if(!p) return; const mic = document.getElementById('preMic'), cam = document.getElementById('preCam'), off = document.getElementById('callPreOff');
  if(mic){ mic.classList.toggle('off', p.muted); mic.textContent = p.muted ? '🔇' : '🎙'; } if(cam){ cam.classList.toggle('off', p.camOff); cam.textContent = p.camOff ? '🚫' : '📹'; }
  if(off) off.style.display = p.camOff || !p.local.stream.getVideoTracks().length ? '' : 'none'; }
window.callPreToggle = function(which){ const p = CALL.pre; if(!p) return; if(which === 'mic') p.muted = !p.muted; else p.camOff = !p.camOff; callPreDraw(); };
const closePre = () => { const el = document.getElementById('callPreLayer'); if(el) el.remove(); };
window.callPreCancel = function(){ const p = CALL.pre; CALL.pre = null; if(p) p.local.stream.getTracks().forEach(t => t.stop()); closePre(); };
window.callPreJoin = function(){ const p = CALL.pre; if(!p) return; CALL.pre = null; closePre();
  joinCall(null, p.media, {meetingKey: p.token, local: p.local, muted: p.muted, camOff: p.camOff}); };

/* A meeting link (?meeting=…) or a notification opens it. */
function openFromUrl(){
  const q = new URLSearchParams(location.search);
  const m = q.get('meeting'); if(m){ setTimeout(() => openMeeting(m), 300); }
  if(q.get('tab') === 'calls') CALL.tabView = 'calls';
}
let urlDone = false;
const waitChat = setInterval(() => { if(typeof CHAT !== 'undefined' && CHAT.available && CHAT.es){ bossCallsAttach(CHAT.es); if(!urlDone){ urlDone = true; openFromUrl(); resumeActive(); } clearInterval(waitChat); }
  else if(typeof CHAT !== 'undefined' && CHAT.started && !CHAT.available && CHAT.why){ clearInterval(waitChat); } }, 300);
})();
