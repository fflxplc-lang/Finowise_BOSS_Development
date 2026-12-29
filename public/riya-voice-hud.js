/**
 * riya-voice-hud.js — Option A (Safe Hybrid) Drawer-Embedded Circular RIYA Voice Mode HUD.
 *
 * Fits cleanly INSIDE BOSS's existing 440px right-hand assistant drawer (`aside.ai-panel`) —
 * NEVER expands to full screen, keeping the `Chat Mode | Task Mode | Voice Mode` tabs visible.
 *
 * Zero new dependencies. Zero server OS execution. 100% browser-native per-user mic.
 * Reuses BOSS's authenticated `window.bossRiyaChat` proxy (`/api/ria/v1/*`) —
 * preserving Single Door, RBAC, Gemini default, Approval Gate, and Employee Chat isolation.
 */
(function (root) {
  'use strict';

  var STORAGE_PREFS = 'boss_riya_voice_hud_prefs_v2';
  var GREET_KEY = 'boss_riya_voice_greeted_v1';
  var DEFAULT_PREFS = {
    lang: 'en-IN',
    voice: 'neerja_expr',
    handsFree: true,
    speakReplies: true,
    showCaption: true,
  };
  var VOICE_OPTIONS = [
    { id: 'neerja_expr', label: 'Neerja Expressive — Fast (~1.8s)' },
    { id: 'swara', label: 'Swara — Hindi/Hinglish (~2.5s)' },
    { id: 'kore', label: 'Kore — Mark-LIV Studio (~8s)' },
    { id: 'ava', label: 'Ava — Warm EN (Fast)' },
    { id: 'emma', label: 'Emma — Clear EN (Fast)' },
    { id: 'sapna', label: 'Sapna — Kannada' },
  ];

  var state = {
    open: false,       // true while drawer HUD is visibly mounted
    bgActive: false,   // true when detached into background while still speaking/thinking/listening
    phase: 'idle', // 'idle' | 'listening' | 'thinking' | 'speaking' | 'approval'
    micWanted: false,
    micRunning: false,
    settingsOpen: false,
    abortCtl: null,
    rec: null,
    audioCtx: null,
    analyser: null,
    mediaStream: null,
    rafId: 0,
    clockTimer: 0,
    metricsTimer: 0,
    pendingRestartTimer: 0,
    speakSimPhase: 0,
    speakTimer: 0,
    speakKeepTimer: 0,
    ttsUnlocked: false,
    ttsAudio: null,
    ttsAbortCtl: null,
    lastCaption: '',
    lastLatencyMs: null,
    health: { ok: false, status: 'CHECKING' },
    metrics: null,
    devicesCount: null,
    pendingApprovals: [],
    logs: [],
    prefs: loadPrefs(),
  };

  function loadPrefs() {
    try {
      var raw = root.localStorage.getItem(STORAGE_PREFS);
      if (!raw) return Object.assign({}, DEFAULT_PREFS);
      return Object.assign({}, DEFAULT_PREFS, JSON.parse(raw) || {});
    } catch (e) {
      return Object.assign({}, DEFAULT_PREFS);
    }
  }
  function savePrefs() {
    try { root.localStorage.setItem(STORAGE_PREFS, JSON.stringify(state.prefs)); } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function userIsAdmin() {
    try { if (typeof root.isAdmin === 'function') return !!root.isAdmin(); } catch (e) {}
    return false;
  }

  function currentUserLabel() {
    try {
      if (typeof root.me === 'function') {
        var u = root.me();
        if (u && (u.name || u.username || u.email)) return String(u.name || u.username || u.email);
      }
    } catch (e) {}
    return 'BOSS User';
  }

  function apiHeaders() {
    var h = { 'Content-Type': 'application/json' };
    try { if (typeof root.apiHeaders === 'function') Object.assign(h, root.apiHeaders()); } catch (e) {}
    return h;
  }

  function timeStamp() {
    var d = new Date();
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map(function (n) { return String(n).padStart(2, '0'); }).join(':');
  }

  function addLog(tag, text, cls) {
    var msg = String(text || '').trim();
    if (!msg) return;
    state.logs.push({ ts: timeStamp(), tag: String(tag || 'SYS'), text: msg, cls: cls || '' });
    if (state.logs.length > 80) state.logs.splice(0, state.logs.length - 80);
    renderLogs();
  }

  function setPhase(next) {
    state.phase = next;
    var rootEl = document.getElementById('riyaVoiceHud');
    if (rootEl) rootEl.setAttribute('data-phase', next);
    var lbl = document.getElementById('rvhStateLabel');
    if (lbl) {
      var map = {
        idle: 'STANDBY',
        listening: 'LISTENING',
        thinking: 'THINKING',
        speaking: 'SPEAKING',
        approval: 'APPROVAL NEEDED',
      };
      lbl.textContent = map[next] || String(next).toUpperCase();
    }
    renderMicButton();
    renderFloatPill();
  }

  function renderFloatPill() {
    var existing = document.getElementById('rvhFloatPill');
    var shouldShow = !state.open && (state.phase !== 'idle' || state.micWanted || state.pendingApprovals.length > 0);
    if (!shouldShow) {
      if (existing) existing.remove();
      return;
    }
    if (!existing) {
      existing = document.createElement('div');
      existing.id = 'rvhFloatPill';
      existing.style.cssText = 'position:fixed;right:20px;bottom:84px;z-index:9950;display:flex;align-items:center;gap:8px;background:#031522;color:#d6f7ff;border:1px solid #00d8ff;border-radius:999px;padding:6px 10px 6px 12px;font-family:ui-monospace,Consolas,monospace;font-size:11px;font-weight:700;letter-spacing:.08em;box-shadow:0 8px 24px rgba(0,20,34,.55);cursor:pointer';
      existing.innerHTML = '<span id="rvhFpDot" style="width:8px;height:8px;border-radius:50%;background:#35f59c;display:inline-block"></span><span id="rvhFpTxt">RIYA ACTIVE</span><button type="button" id="rvhFpStop" title="Stop Voice Mode" style="margin-left:4px;border:1px solid rgba(255,77,90,.65);background:rgba(72,10,18,.78);color:#ff949e;border-radius:999px;width:20px;height:20px;line-height:1;cursor:pointer;font-size:10px;padding:0">✕</button>';
      document.body.appendChild(existing);
      existing.onclick = function (ev) {
        if (ev.target && ev.target.id === 'rvhFpStop') return;
        if (typeof root.aiOpenP === 'function') root.aiOpenP();
        if (typeof root.aiSwitchMode === 'function') root.aiSwitchMode('voice');
      };
      document.getElementById('rvhFpStop').onclick = function (ev) {
        ev.stopPropagation();
        state.micWanted = false;
        stopMicStream();
        interrupt('Stopped from background pill');
        renderFloatPill();
      };
    }
    var colors = { idle: '#49d8f5', listening: '#35f59c', thinking: '#f5b82e', speaking: '#00f0ff', approval: '#ff9447' };
    var labels = { idle: 'MIC ON', listening: 'LISTENING', thinking: 'THINKING', speaking: 'SPEAKING', approval: 'APPROVAL' };
    var dot = document.getElementById('rvhFpDot');
    var txt = document.getElementById('rvhFpTxt');
    if (dot) dot.style.background = colors[state.phase] || '#35f59c';
    if (txt) txt.textContent = 'RIYA · ' + (labels[state.phase] || state.phase.toUpperCase());
  }

  function cleanDisplayText(text) {
    return String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
      .replace(/#{1,6}\s*/g, '')
      .replace(/[*_`>|~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /* ── Styles (compact drawer-embedded HUD, never full-screen) ────────────── */
  function ensureStyles() {
    var existing = document.getElementById('riyaVoiceHudStyles');
    if (existing) existing.remove();
    var style = document.createElement('style');
    style.id = 'riyaVoiceHudStyles';
    style.textContent = [
      '.ai-turns.rvh-mode-active{padding:0!important;gap:0!important;overflow:hidden!important;background:#020c14!important}',
      '#riyaVoiceHudSlot{display:flex;flex:1;min-height:0;width:100%;height:100%}',
      '#riyaVoiceHud{position:relative;flex:1;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;background:radial-gradient(circle at 50% 34%,#062435 0%,#03111b 55%,#01070d 100%);color:#bfefff;font-family:"JetBrains Mono","Cascadia Code","Consolas",ui-monospace,monospace;overflow:hidden;padding:8px 10px 9px;gap:7px;user-select:none}',
      '#riyaVoiceHud *{box-sizing:border-box}',
      '#riyaVoiceHud::before{content:"";position:absolute;inset:0;pointer-events:none;background:repeating-linear-gradient(0deg,rgba(0,224,255,.02) 0px,rgba(0,224,255,.02) 1px,transparent 1px,transparent 3px)}',
      '#riyaVoiceHud.rvh-drag{outline:2px dashed #35f59c;outline-offset:-3px}',
      '.rvh-top{position:relative;z-index:2;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;padding-bottom:6px;border-bottom:1px solid rgba(0,210,255,.26)}',
      '.rvh-top-l{display:flex;align-items:center;gap:6px;min-width:0}',
      '.rvh-brand{font-size:9.5px;color:#5fcbe0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:108px}',
      '.rvh-icon-btn{background:rgba(0,48,68,.58);border:1px solid rgba(0,210,255,.4);color:#aef2ff;width:24px;height:24px;border-radius:5px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:12px;flex:none}',
      '.rvh-icon-btn:hover{border-color:#00e5ff;color:#fff;background:rgba(0,180,220,.26)}',
      '.rvh-title{text-align:center;font-size:14px;font-weight:800;letter-spacing:.26em;color:#54ebff;text-shadow:0 0 12px rgba(0,229,255,.62);padding-left:.26em}',
      '.rvh-clock{text-align:right;font-size:11.5px;font-weight:700;letter-spacing:.06em;color:#4be8ff;text-shadow:0 0 8px rgba(0,229,255,.4)}',
      '.rvh-stats{position:relative;z-index:2;display:grid;grid-template-columns:repeat(4,1fr);gap:5px}',
      '.rvh-stat{background:rgba(2,18,28,.75);border:1px solid rgba(0,190,225,.26);border-radius:4px;padding:4px 5px;min-width:0}',
      '.rvh-stat-top{display:flex;justify-content:space-between;align-items:center;font-size:9px;gap:3px}',
      '.rvh-stat-l{color:#5ca3b8;letter-spacing:.05em}',
      '.rvh-stat-v{color:#45e9ff;font-weight:700;white-space:nowrap}',
      '.rvh-stat-v.ok{color:#35f59c}.rvh-stat-v.warn{color:#f5b82e}.rvh-stat-v.na{color:#ff7e8a}',
      '.rvh-bar{height:3px;background:rgba(0,180,220,.15);border-radius:2px;margin-top:3px;overflow:hidden}',
      '.rvh-bar>i{display:block;height:100%;background:linear-gradient(90deg,#00c7e8,#35f59c);transition:width .35s ease}',
      '.rvh-bar.warn>i{background:linear-gradient(90deg,#f5b82e,#ff8c2e)}',
      '.rvh-pills{position:relative;z-index:2;display:flex;gap:5px}',
      '.rvh-pill{flex:1;border:1px solid rgba(0,210,255,.32);background:rgba(2,20,30,.78);border-radius:4px;padding:3px 4px;text-align:center;font-size:8.5px;font-weight:700;letter-spacing:.07em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rvh-pill.ok{border-color:rgba(53,245,156,.45);color:#35f59c}',
      '.rvh-pill.cyan{border-color:rgba(0,220,255,.42);color:#4eeaff}',
      '.rvh-pill.warn{border-color:rgba(245,184,46,.45);color:#f5b82e}',
      '.rvh-pill.err{border-color:rgba(255,77,90,.55);color:#ff6a78}',
      '.rvh-stage{position:relative;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:2px 0}',
      '.rvh-reticle{position:relative;width:166px;height:166px;display:flex;align-items:center;justify-content:center}',
      '.rvh-corner{position:absolute;width:13px;height:13px;border-color:rgba(0,220,255,.48);border-style:solid;pointer-events:none}',
      '.rvh-corner.tl{top:0;left:0;border-width:1.5px 0 0 1.5px}.rvh-corner.tr{top:0;right:0;border-width:1.5px 1.5px 0 0}',
      '.rvh-corner.bl{bottom:0;left:0;border-width:0 0 1.5px 1.5px}.rvh-corner.br{bottom:0;right:0;border-width:0 1.5px 1.5px 0}',
      '.rvh-svg{width:100%;height:100%;overflow:visible}',
      '.rvh-spin-slow{transform-origin:200px 200px;animation:rvhSpin 26s linear infinite}',
      '.rvh-spin-rev{transform-origin:200px 200px;animation:rvhSpinRev 18s linear infinite}',
      '.rvh-spin-fast{transform-origin:200px 200px;animation:rvhSpin 9s linear infinite}',
      '#riyaVoiceHud[data-phase="thinking"] .rvh-spin-slow{animation-duration:6s}',
      '#riyaVoiceHud[data-phase="thinking"] .rvh-spin-rev{animation-duration:4s}',
      '#riyaVoiceHud[data-phase="speaking"] .rvh-spin-fast{animation-duration:3.5s}',
      '@keyframes rvhSpin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}',
      '@keyframes rvhSpinRev{from{transform:rotate(360deg)}to{transform:rotate(0deg)}}',
      '@keyframes rvhPulse{0%,100%{transform:scale(1);box-shadow:0 0 20px rgba(0,220,255,.35),inset 0 0 24px rgba(0,220,255,.26)}50%{transform:scale(1.055);box-shadow:0 0 32px rgba(53,245,156,.52),inset 0 0 28px rgba(0,229,255,.45)}}',
      '.rvh-orb{position:absolute;width:40%;height:40%;border-radius:50%;border:1.8px solid rgba(0,229,255,.78);background:radial-gradient(circle at 50% 42%,#0c3d52 0%,#031622 68%,#010a10 100%);box-shadow:0 0 20px rgba(0,220,255,.35),inset 0 0 22px rgba(0,220,255,.24);display:flex;align-items:center;justify-content:center;cursor:pointer;transition:all .2s ease}',
      '.rvh-orb:hover{transform:scale(1.05);border-color:#4ef2ff}',
      '.rvh-orb-label{font-size:13px;font-weight:800;letter-spacing:.2em;color:#e8fbff;text-shadow:0 0 12px rgba(0,229,255,.85);padding-left:.2em}',
      '#riyaVoiceHud[data-phase="listening"] .rvh-orb{border-color:#35f59c;animation:rvhPulse 2s ease-in-out infinite}',
      '#riyaVoiceHud[data-phase="thinking"] .rvh-orb{border-color:#f5b82e;box-shadow:0 0 24px rgba(245,184,46,.46),inset 0 0 22px rgba(245,184,46,.22)}',
      '#riyaVoiceHud[data-phase="speaking"] .rvh-orb{border-color:#00e5ff;animation:rvhPulse 1.1s ease-in-out infinite}',
      '#riyaVoiceHud[data-phase="approval"] .rvh-orb{border-color:#ff9447;box-shadow:0 0 24px rgba(255,148,71,.5),inset 0 0 20px rgba(255,148,71,.24)}',
      '.rvh-state-line{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:10.5px;font-weight:700;letter-spacing:.2em;color:#49d8f5}',
      '.rvh-state-dot{width:7px;height:7px;border-radius:50%;border:1.8px solid currentColor;display:inline-block}',
      '#riyaVoiceHud[data-phase="listening"] .rvh-state-line{color:#35f59c}',
      '#riyaVoiceHud[data-phase="thinking"] .rvh-state-line{color:#f5b82e}',
      '#riyaVoiceHud[data-phase="speaking"] .rvh-state-line{color:#00f0ff}',
      '#riyaVoiceHud[data-phase="approval"] .rvh-state-line{color:#ff9447}',
      '.rvh-wave{margin-top:6px;height:24px;display:flex;align-items:center;justify-content:center;gap:3px;width:90%;max-width:290px}',
      '.rvh-wave i{display:block;width:5px;height:3px;border-radius:2px;background:#2b8fb0;transition:height .06s linear}',
      '#riyaVoiceHud[data-phase="listening"] .rvh-wave i{background:#35f59c}',
      '#riyaVoiceHud[data-phase="speaking"] .rvh-wave i{background:#00e5ff}',
      '#riyaVoiceHud[data-phase="thinking"] .rvh-wave i{background:#f5b82e}',
      '.rvh-caption{margin-top:5px;width:100%;max-height:46px;overflow:auto;font-size:10px;line-height:1.4;color:#d8f6ff;text-align:center;padding:4px 7px;border-radius:4px;background:rgba(2,22,33,.72);border:1px solid rgba(0,200,240,.22);user-select:text}',
      '.rvh-caption:empty{display:none}',
      '.rvh-quick{position:relative;z-index:2;display:grid;grid-template-columns:repeat(4,1fr);gap:4px}',
      '.rvh-qbtn{background:rgba(0,40,56,.62);border:1px solid rgba(0,210,255,.3);color:#9eeaff;font-family:inherit;font-size:9.2px;padding:4px 3px;border-radius:4px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.rvh-qbtn:hover{border-color:#00e5ff;color:#fff;background:rgba(0,180,220,.26)}',
      '.rvh-ctl-row{position:relative;z-index:2;display:grid;grid-template-columns:1fr 1.15fr;gap:6px}',
      '.rvh-btn-int{border:1px solid rgba(255,77,90,.75);background:rgba(72,10,18,.72);color:#ff949e;font-family:inherit;font-size:10px;font-weight:700;letter-spacing:.08em;padding:7px 6px;border-radius:5px;cursor:pointer;white-space:nowrap}',
      '.rvh-btn-int:hover{background:rgba(130,20,30,.78);color:#fff}',
      '.rvh-btn-mic{border:1px solid rgba(53,245,156,.75);background:rgba(4,54,32,.75);color:#35f59c;font-family:inherit;font-size:10px;font-weight:700;letter-spacing:.08em;padding:7px 6px;border-radius:5px;cursor:pointer;white-space:nowrap}',
      '.rvh-btn-mic.off{border-color:rgba(0,200,240,.5);background:rgba(4,34,48,.75);color:#7fdff5}',
      '.rvh-log-box{position:relative;z-index:2;flex:1;min-height:86px;background:rgba(2,18,28,.72);border:1px solid rgba(0,196,230,.3);border-radius:5px;padding:6px 8px;display:flex;flex-direction:column;overflow:hidden}',
      '.rvh-box-h{font-size:9.5px;font-weight:700;letter-spacing:.12em;color:#45d9f5;margin:0 0 4px;display:flex;align-items:center;justify-content:space-between}',
      '.rvh-clear-mini{background:transparent;border:1px solid rgba(0,200,240,.28);color:#79cbe0;font-family:inherit;font-size:8.5px;padding:1px 6px;border-radius:3px;cursor:pointer}',
      '.rvh-clear-mini:hover{border-color:#00e5ff;color:#fff}',
      '.rvh-log-list{flex:1;overflow:auto;font-size:10px;line-height:1.45;user-select:text;padding-right:2px}',
      '.rvh-log-item{margin-bottom:4px;word-break:break-word;color:#c8f0fb}',
      '.rvh-log-item .t{color:#498da3;margin-right:4px;font-size:9px}',
      '.rvh-log-item .g{font-weight:700;color:#45e9ff;margin-right:3px}',
      '.rvh-log-item.you .g{color:#35f59c}.rvh-log-item.err .g,.rvh-log-item.err{color:#ff7e8a}.rvh-log-item.warn .g{color:#f5b82e}',
      '.rvh-appr{border:1px solid rgba(255,148,71,.65);background:rgba(48,22,6,.62);border-radius:4px;padding:5px 7px;margin-top:4px;font-size:9.5px}',
      '.rvh-appr-btns{display:flex;gap:5px;margin-top:4px}',
      '.rvh-appr-btns button{flex:1;border:1px solid rgba(53,245,156,.6);background:rgba(5,60,36,.78);color:#35f59c;font-family:inherit;font-size:9.5px;font-weight:700;padding:3px 5px;border-radius:4px;cursor:pointer}',
      '.rvh-appr-btns button.rej{border-color:rgba(255,77,90,.65);background:rgba(68,14,20,.78);color:#ff7e8a}',
      '.rvh-cmd-row{position:relative;z-index:2;display:flex;gap:5px;align-items:center}',
      '.rvh-up-ico{width:30px;height:30px;border:1px dashed rgba(0,210,255,.48);background:rgba(0,24,36,.7);color:#5eeaff;border-radius:4px;cursor:pointer;font-size:13px;display:inline-flex;align-items:center;justify-content:center;flex:none}',
      '.rvh-up-ico:hover{border-color:#35f59c;color:#35f59c}',
      '.rvh-cmd-in{flex:1;min-width:0;height:30px;background:rgba(0,12,20,.9);border:1px solid rgba(0,200,240,.38);border-radius:4px;color:#dff8ff;font-family:inherit;font-size:11px;padding:0 8px;outline:none}',
      '.rvh-cmd-in:focus{border-color:#00e5ff}',
      '.rvh-cmd-send{width:30px;height:30px;border:1px solid rgba(0,210,255,.55);background:rgba(0,70,96,.72);color:#6ef0ff;border-radius:4px;cursor:pointer;font-size:12px;font-weight:700;flex:none}',
      '.rvh-cmd-send:hover{background:rgba(0,190,230,.38);color:#fff}',
      '.rvh-settings{position:absolute;top:38px;left:10px;right:10px;z-index:12;background:rgba(3,20,32,.97);border:1px solid rgba(0,220,255,.5);border-radius:6px;padding:10px;box-shadow:0 10px 28px rgba(0,0,0,.65);font-size:10.5px}',
      '.rvh-settings label{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;color:#bdeeff;cursor:pointer}',
      '.rvh-settings select{background:#02101a;border:1px solid rgba(0,210,255,.4);color:#dff8ff;border-radius:4px;padding:2px 5px;font-family:inherit;font-size:10.5px}',
      '@media (prefers-reduced-motion:reduce){.rvh-spin-slow,.rvh-spin-rev,.rvh-spin-fast,.rvh-orb{animation:none!important}}',
    ].join('\n');
    document.head.appendChild(style);
  }

  function buildSvgReticle() {
    var ticks = '';
    for (var i = 0; i < 60; i++) {
      var a = i * 6;
      var big = i % 5 === 0;
      ticks += '<line x1="200" y1="56" x2="200" y2="' + (big ? 68 : 63) + '" stroke="rgba(0,224,255,' + (big ? '0.66' : '0.3') + ')" stroke-width="' + (big ? '2.2' : '1.2') + '" transform="rotate(' + a + ' 200 200)"/>';
    }
    return [
      '<svg class="rvh-svg" viewBox="0 0 400 400" aria-hidden="true">',
      '<line x1="24" y1="200" x2="376" y2="200" stroke="rgba(0,210,255,.14)" stroke-width="1.5"/>',
      '<line x1="200" y1="24" x2="200" y2="376" stroke="rgba(0,210,255,.14)" stroke-width="1.5"/>',
      '<circle cx="200" cy="200" r="184" fill="none" stroke="rgba(0,210,255,.26)" stroke-width="2"/>',
      '<g class="rvh-spin-slow">',
      '<circle cx="200" cy="200" r="175" fill="none" stroke="rgba(53,245,156,.62)" stroke-width="3.2" stroke-dasharray="180 120 95 220"/>',
      '<circle cx="200" cy="200" r="163" fill="none" stroke="rgba(0,224,255,.5)" stroke-width="2.4" stroke-dasharray="230 90 140 160"/>',
      '</g>',
      '<g class="rvh-spin-rev">',
      '<circle cx="200" cy="200" r="151" fill="none" stroke="rgba(0,224,255,.45)" stroke-width="2.8" stroke-dasharray="85 60 190 140 50 90"/>',
      '<circle cx="200" cy="200" r="118" fill="none" stroke="rgba(53,245,156,.46)" stroke-width="2.4" stroke-dasharray="120 75 60 120"/>',
      '</g>',
      '<g>' + ticks + '</g>',
      '<g class="rvh-spin-fast">',
      '<circle cx="200" cy="200" r="102" fill="none" stroke="rgba(0,229,255,.58)" stroke-width="2" stroke-dasharray="60 40 140 80"/>',
      '</g>',
      '</svg>',
    ].join('');
  }

  function mountInsideSlot() {
    var slot = document.getElementById('riyaVoiceHudSlot');
    if (!slot) return false;
    var turnsBox = document.getElementById('aiTurns');
    if (turnsBox) turnsBox.classList.add('rvh-mode-active');

    var waveBars = '';
    for (var i = 0; i < 24; i++) waveBars += '<i></i>';

    slot.innerHTML = [
      '<div id="riyaVoiceHud" data-phase="' + esc(state.phase) + '" aria-label="RIYA Voice Mode HUD">',
      '  <div class="rvh-top">',
      '    <div class="rvh-top-l">',
      '      <button type="button" class="rvh-icon-btn" id="rvhSettingsBtn" title="Voice Settings">⚙</button>',
      '      <span class="rvh-brand">@' + esc(currentUserLabel()) + '</span>',
      '    </div>',
      '    <div class="rvh-title">RIYA</div>',
      '    <div class="rvh-clock-wrap" style="display:flex;align-items:center;justify-content:flex-end;gap:5px">',
      '      <button type="button" class="rvh-icon-btn" id="rvhMuteBtn" title="Toggle spoken voice (TTS)">' + (state.prefs.speakReplies ? '🔊' : '🔇') + '</button>',
      '      <div class="rvh-clock" id="rvhClock">--:--:--</div>',
      '    </div>',
      '  </div>',
      '  <div id="rvhSettingsPopover" class="rvh-settings" hidden></div>',
      '  <div class="rvh-stats" id="rvhMonitorBody"></div>',
      '  <div class="rvh-pills" id="rvhPills"></div>',
      '  <div class="rvh-stage">',
      '    <div class="rvh-reticle">',
      '      <span class="rvh-corner tl"></span><span class="rvh-corner tr"></span><span class="rvh-corner bl"></span><span class="rvh-corner br"></span>',
      buildSvgReticle(),
      '      <button type="button" class="rvh-orb" id="rvhOrbBtn" title="Click to toggle mic / interrupt"><span class="rvh-orb-label">RIYA</span></button>',
      '    </div>',
      '    <div class="rvh-state-line"><span class="rvh-state-dot"></span><span id="rvhStateLabel">STANDBY</span></div>',
      '    <div class="rvh-wave" id="rvhWave">' + waveBars + '</div>',
      '    <div class="rvh-caption" id="rvhCaption"></div>',
      '  </div>',
      '  <div class="rvh-quick">',
      '    <button type="button" class="rvh-qbtn" data-q="aaj ka digest hinglish mein batao">☀ Digest</button>',
      '    <button type="button" class="rvh-qbtn" data-q="mere pending tasks short mein batao">📋 Tasks</button>',
      '    <button type="button" class="rvh-qbtn" data-q="aaj ka attendance status batao">🕘 Attend.</button>',
      '    <button type="button" class="rvh-qbtn" data-q="aaj market kaisa hai short mein batao">📈 Market</button>',
      '  </div>',
      '  <div class="rvh-ctl-row">',
      '    <button type="button" class="rvh-btn-int" id="rvhInterruptBtn">✋ INTERRUPT [ESC]</button>',
      '    <button type="button" class="rvh-btn-mic off" id="rvhMicBtn">🎙️ START MIC</button>',
      '  </div>',
      '  <div class="rvh-log-box">',
      '    <div class="rvh-box-h"><span>▸ ACTIVITY LOG</span><button type="button" class="rvh-clear-mini" id="rvhClearLogBtn">Clear</button></div>',
      '    <div class="rvh-log-list" id="rvhLogList"></div>',
      '  </div>',
      '  <div class="rvh-cmd-row">',
      '    <button type="button" class="rvh-up-ico" id="rvhUpBtn" title="Upload PDF / XLSX / CSV">⬆</button>',
      '    <input type="file" id="rvhFileInput" accept=".xlsx,.xls,.csv,.pdf,application/pdf,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>',
      '    <input type="text" class="rvh-cmd-in" id="rvhCmdInput" placeholder="Speak or type a command..." autocomplete="off">',
      '    <button type="button" class="rvh-cmd-send" id="rvhCmdSend" title="Send command">▶</button>',
      '  </div>',
      '</div>',
    ].join('\n');

    bindHudEvents(slot);
    return true;
  }

  function bindHudEvents(slot) {
    var hud = document.getElementById('riyaVoiceHud');
    document.getElementById('rvhSettingsBtn').onclick = toggleSettings;
    var muteBtn = document.getElementById('rvhMuteBtn');
    if (muteBtn) {
      muteBtn.onclick = function () {
        state.prefs.speakReplies = !state.prefs.speakReplies;
        savePrefs();
        muteBtn.textContent = state.prefs.speakReplies ? '🔊' : '🔇';
        if (state.prefs.speakReplies) { unlockSpeech(); addLog('TTS', 'Voice output ON', 'you'); }
        else { stopSpeaking(); addLog('TTS', 'Voice output muted', 'warn'); }
      };
    }
    document.getElementById('rvhClearLogBtn').onclick = function () {
      state.logs = [];
      state.pendingApprovals = [];
      renderLogs();
    };
    document.getElementById('rvhInterruptBtn').onclick = function () { interrupt('Interrupted [ESC]'); };
    document.getElementById('rvhMicBtn').onclick = function () { unlockSpeech(); toggleMic(); };
    document.getElementById('rvhOrbBtn').onclick = function () {
      unlockSpeech();
      if (state.phase === 'speaking' || state.phase === 'thinking') interrupt('Interrupted via orb');
      else toggleMic();
    };
    var cmdIn = document.getElementById('rvhCmdInput');
    document.getElementById('rvhCmdSend').onclick = function () { unlockSpeech(); submitTextCommand(); };
    cmdIn.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); unlockSpeech(); submitTextCommand(); }
    });
    slot.querySelectorAll('.rvh-qbtn[data-q]').forEach(function (btn) {
      btn.onclick = function () { unlockSpeech(); runCommand(btn.getAttribute('data-q'), 'quick'); };
    });

    var fileIn = document.getElementById('rvhFileInput');
    document.getElementById('rvhUpBtn').onclick = function () { fileIn.value = ''; fileIn.click(); };
    fileIn.onchange = function () { if (fileIn.files && fileIn.files[0]) handleFileUpload(fileIn.files[0]); };
    if (hud) {
      hud.addEventListener('dragover', function (ev) { ev.preventDefault(); hud.classList.add('rvh-drag'); });
      hud.addEventListener('dragleave', function () { hud.classList.remove('rvh-drag'); });
      hud.addEventListener('drop', function (ev) {
        ev.preventDefault();
        hud.classList.remove('rvh-drag');
        if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0]) handleFileUpload(ev.dataTransfer.files[0]);
      });
    }
  }

  /* ── Render Helpers ──────────────────────────────────────────────────────── */
  function updateClock() {
    var d = new Date();
    var t = document.getElementById('rvhClock');
    if (t) t.textContent = [d.getHours(), d.getMinutes(), d.getSeconds()].map(function (n) { return String(n).padStart(2, '0'); }).join(':');
  }

  function miniStat(label, val, pct, cls, title) {
    var w = typeof pct === 'number' && isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null;
    return '<div class="rvh-stat" title="' + esc(title || '') + '"><div class="rvh-stat-top"><span class="rvh-stat-l">' + esc(label) + '</span><span class="rvh-stat-v ' + (cls || '') + '">' + esc(val) + '</span></div>' +
      (w == null ? '' : '<div class="rvh-bar ' + (cls === 'warn' ? 'warn' : '') + '"><i style="width:' + w + '%"></i></div>') + '</div>';
  }

  function renderMonitor() {
    var body = document.getElementById('rvhMonitorBody');
    if (!body) return;
    if (userIsAdmin() && state.metrics) {
      var m = state.metrics;
      var cpu = typeof m.cpu_percent === 'number' ? m.cpu_percent : null;
      var ram = typeof m.ram_percent === 'number' ? m.ram_percent : null;
      var upShort = m.uptime ? String(m.uptime).slice(0, 5) : '--:--';
      body.innerHTML = [
        miniStat('CPU', cpu == null ? 'N/A' : Math.round(cpu) + '%', cpu, cpu > 80 ? 'warn' : '', 'Server CPU'),
        miniStat('MEM', ram == null ? 'N/A' : Math.round(ram) + '%', ram, ram > 80 ? 'warn' : '', 'Server Memory'),
        miniStat('LAT', state.lastLatencyMs == null ? 'RDY' : state.lastLatencyMs + 'ms', null, state.lastLatencyMs > 3000 ? 'warn' : 'ok', 'Last AI Latency'),
        miniStat('UP', upShort, null, '', 'Uptime: ' + (m.uptime || '--') + ' · PROC: ' + (m.process_count || 'N/A') + ' · SESS: ' + (m.active_chat_sessions || 0)),
      ].join('');
    } else {
      body.innerHTML = [
        miniStat('MIC', state.micRunning ? 'LIVE' : 'OFF', null, state.micRunning ? 'ok' : '', 'Browser microphone'),
        miniStat('LANG', state.prefs.lang, null, '', 'Speech language'),
        miniStat('LAT', state.lastLatencyMs == null ? 'RDY' : state.lastLatencyMs + 'ms', null, state.lastLatencyMs > 3000 ? 'warn' : 'ok', 'Last reply latency'),
        miniStat('PC', state.devicesCount == null ? '—' : String(state.devicesCount), null, state.devicesCount > 0 ? 'ok' : '', 'Paired local devices'),
      ].join('');
    }
    renderPills();
  }

  function renderPills() {
    var el = document.getElementById('rvhPills');
    if (!el) return;
    var ok = !!state.health.ok;
    el.innerHTML = [
      '<div class="rvh-pill ' + (ok ? 'ok' : 'err') + '">' + (ok ? 'AI CORE ACTIVE' : esc(state.health.status || 'OFFLINE')) + '</div>',
      '<div class="rvh-pill cyan">SEC CLEARED</div>',
      '<div class="rvh-pill warn">OPTION C+</div>',
    ].join('');
  }

  function renderLogs() {
    var box = document.getElementById('rvhLogList');
    if (!box) return;
    var html = state.logs.map(function (item) {
      return '<div class="rvh-log-item ' + esc(item.cls) + '"><span class="t">' + esc(item.ts) + '</span><span class="g">' + esc(item.tag) + ':</span>' + esc(item.text) + '</div>';
    }).join('');
    if (state.pendingApprovals.length) {
      html += state.pendingApprovals.map(function (ap) {
        return '<div class="rvh-appr" data-req="' + esc(ap.request_id) + '">' +
          '<b>⚠ Approval:</b> ' + esc(ap.title || 'Confirm action') +
          '<div class="rvh-appr-btns">' +
          '<button type="button" data-dec="approved" data-id="' + esc(ap.request_id) + '">✓ Approve</button>' +
          '<button type="button" class="rej" data-dec="rejected" data-id="' + esc(ap.request_id) + '">✕ Reject</button>' +
          '</div></div>';
      }).join('');
    }
    box.innerHTML = html || '<div class="rvh-log-item"><span class="g">SYS:</span>Ready. Click START MIC or type below.</div>';
    box.querySelectorAll('button[data-dec]').forEach(function (b) {
      b.onclick = function () { decidePendingApproval(b.getAttribute('data-id'), b.getAttribute('data-dec')); };
    });
    box.scrollTop = box.scrollHeight;
  }

  function renderCaption(text) {
    state.lastCaption = cleanDisplayText(text);
    var el = document.getElementById('rvhCaption');
    if (!el) return;
    if (!state.prefs.showCaption || !state.lastCaption) { el.textContent = ''; return; }
    el.textContent = state.lastCaption.slice(0, 240) + (state.lastCaption.length > 240 ? '…' : '');
  }

  function renderMicButton() {
    var b = document.getElementById('rvhMicBtn');
    if (!b) return;
    if (state.micWanted && state.micRunning) {
      b.classList.remove('off');
      b.textContent = '🎙️ MIC ACTIVE';
    } else if (state.micWanted) {
      b.classList.remove('off');
      b.textContent = '🎙️ MIC AUTO';
    } else {
      b.classList.add('off');
      b.textContent = '🎙️ START MIC';
    }
  }

  function toggleSettings() {
    state.settingsOpen = !state.settingsOpen;
    var pop = document.getElementById('rvhSettingsPopover');
    if (!pop) return;
    pop.hidden = !state.settingsOpen;
    if (!state.settingsOpen) return;
    pop.innerHTML = [
      '<div style="font-weight:700;color:#45e9ff;margin-bottom:6px;letter-spacing:.1em">VOICE SETTINGS</div>',
      '<label><span>Voice</span><select id="rvhSetVoice" style="max-width:190px">' +
        VOICE_OPTIONS.map(function (vo) {
          return '<option value="' + vo.id + '"' + ((state.prefs.voice || 'kore') === vo.id ? ' selected' : '') + '>' + esc(vo.label) + '</option>';
        }).join('') + '</select></label>',
      '<label><span>Language</span><select id="rvhSetLang">' +
        ['en-IN', 'hi-IN', 'kn-IN', 'en-US'].map(function (l) {
          return '<option value="' + l + '"' + (state.prefs.lang === l ? ' selected' : '') + '>' + l + '</option>';
        }).join('') + '</select></label>',
      '<label><span>Auto Re-listen</span><input type="checkbox" id="rvhSetHF"' + (state.prefs.handsFree ? ' checked' : '') + '></label>',
      '<label><span>Speak Replies (TTS)</span><input type="checkbox" id="rvhSetTTS"' + (state.prefs.speakReplies ? ' checked' : '') + '></label>',
      '<label><span>Show Caption</span><input type="checkbox" id="rvhSetCap"' + (state.prefs.showCaption ? ' checked' : '') + '></label>',
      '<button type="button" class="rvh-qbtn" id="rvhTestVoiceBtn" style="width:100%;padding:5px 8px;margin-top:4px;font-size:10px">🔊 Test Voice Output</button>',
      '<div style="font-size:9px;color:#5a9db0;margin-top:5px">Per-user browser mic &amp; speaker only. Server OS control blocked.</div>',
    ].join('');
    document.getElementById('rvhSetVoice').onchange = function (e) {
      state.prefs.voice = e.target.value; savePrefs();
      addLog('TTS', 'Voice switched → ' + e.target.options[e.target.selectedIndex].text, 'you');
    };
    document.getElementById('rvhSetLang').onchange = function (e) { state.prefs.lang = e.target.value; savePrefs(); renderMonitor(); };
    document.getElementById('rvhSetHF').onchange = function (e) { state.prefs.handsFree = !!e.target.checked; savePrefs(); };
    document.getElementById('rvhSetTTS').onchange = function (e) {
      state.prefs.speakReplies = !!e.target.checked; savePrefs();
      var mb = document.getElementById('rvhMuteBtn'); if (mb) mb.textContent = state.prefs.speakReplies ? '🔊' : '🔇';
    };
    document.getElementById('rvhSetCap').onchange = function (e) { state.prefs.showCaption = !!e.target.checked; savePrefs(); renderCaption(state.lastCaption); };
    document.getElementById('rvhTestVoiceBtn').onclick = function () {
      unlockSpeech();
      var hr = new Date().getHours();
      var gr = hr < 12 ? 'Good morning' : (hr < 17 ? 'Good afternoon' : 'Good evening');
      speakPlain(gr + ', Boss. RIYA voice output is working properly.', true);
    };
  }

  /* ── Telemetry (Real, Role-Gated) ────────────────────────────────────────── */
  async function refreshTelemetry() {
    if (!state.open || !document.getElementById('riyaVoiceHud')) return;
    if (root.bossRiyaChat && typeof root.bossRiyaChat.checkHealth === 'function') {
      try {
        var h = await root.bossRiyaChat.checkHealth(true);
        state.health = { ok: !!h.ok, status: h.status || (h.ok ? 'LIVE' : 'OFFLINE') };
      } catch (e) {
        state.health = { ok: false, status: 'OFFLINE' };
      }
    }
    if (userIsAdmin()) {
      try {
        var r = await fetch('/api/ria/v1/system/metrics', { headers: apiHeaders(), credentials: 'same-origin', cache: 'no-store' });
        if (r.ok) state.metrics = await r.json();
      } catch (e) {}
    } else {
      try {
        var rd = await fetch('/api/ria/v1/devices', { headers: apiHeaders(), credentials: 'same-origin', cache: 'no-store' });
        if (rd.ok) {
          var dd = await rd.json();
          state.devicesCount = Array.isArray(dd && dd.devices) ? dd.devices.length : 0;
        }
      } catch (e) {}
    }
    renderMonitor();
  }

  /* ── Real Audio Waveform (Web Audio API AnalyserNode) ────────────────────── */
  async function startMicStream() {
    if (state.mediaStream || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    try {
      var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      state.mediaStream = stream;
      var AC = root.AudioContext || root.webkitAudioContext;
      if (AC) {
        state.audioCtx = new AC();
        var src = state.audioCtx.createMediaStreamSource(stream);
        state.analyser = state.audioCtx.createAnalyser();
        state.analyser.fftSize = 64;
        src.connect(state.analyser);
      }
    } catch (e) {
      addLog('MIC', 'Waveform fallback (mic stream unavailable)', 'warn');
    }
  }

  function stopMicStream() {
    if (state.mediaStream) {
      try { state.mediaStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      state.mediaStream = null;
    }
    if (state.audioCtx) {
      try { state.audioCtx.close(); } catch (e) {}
      state.audioCtx = null;
      state.analyser = null;
    }
  }

  function startWaveformLoop() {
    if (state.rafId) return;
    var buf = new Uint8Array(32);
    function tick() {
      if (!state.open) { state.rafId = 0; return; }
      var wave = document.getElementById('rvhWave');
      if (wave) {
        var bars = wave.children;
        var len = bars.length;
        if (state.analyser && state.phase === 'listening') {
          state.analyser.getByteFrequencyData(buf);
          for (var i = 0; i < len; i++) {
            var v = buf[Math.floor((i / len) * 20)] || 0;
            bars[i].style.height = (3 + Math.round((v / 255) * 20)) + 'px';
          }
        } else if (state.phase === 'speaking') {
          state.speakSimPhase += 0.24;
          for (var j = 0; j < len; j++) {
            var env = Math.sin((j / (len - 1)) * Math.PI);
            var h = 4 + Math.abs(Math.sin(state.speakSimPhase + j * 0.55)) * 18 * (0.4 + env * 0.6);
            bars[j].style.height = Math.round(h) + 'px';
          }
        } else if (state.phase === 'thinking') {
          state.speakSimPhase += 0.14;
          for (var k = 0; k < len; k++) {
            var pulse = 3 + Math.max(0, Math.sin(state.speakSimPhase - k * 0.45)) * 9;
            bars[k].style.height = Math.round(pulse) + 'px';
          }
        } else {
          for (var m = 0; m < len; m++) bars[m].style.height = '3px';
        }
      }
      state.rafId = requestAnimationFrame(tick);
    }
    state.rafId = requestAnimationFrame(tick);
  }

  /* ── Speech Recognition (Browser Native, Multi-User Safe) ────────────────── */
  function startRecognition() {
    var SR = root.SpeechRecognition || root.webkitSpeechRecognition;
    if (!SR) {
      addLog('MIC', 'Use Chrome/Edge for mic — type below.', 'err');
      state.micWanted = false;
      renderMicButton();
      return;
    }
    if (state.micRunning) return;
    stopRecognitionOnly();
    try {
      var rec = new SR();
      rec.lang = state.prefs.lang || 'en-IN';
      rec.interimResults = true;
      rec.continuous = false;
      var finalText = '';
      rec.onstart = function () { state.micRunning = true; setPhase('listening'); };
      rec.onresult = function (ev) {
        var interim = '';
        for (var i = ev.resultIndex; i < ev.results.length; i++) {
          var tr = ev.results[i][0].transcript;
          if (ev.results[i].isFinal) finalText += tr;
          else interim += tr;
        }
        renderCaption((finalText + ' ' + interim).trim());
      };
      rec.onerror = function (ev) {
        state.micRunning = false;
        var err = ev && ev.error ? ev.error : 'unknown';
        if (err !== 'no-speech' && err !== 'aborted') {
          addLog('MIC', 'Error: ' + err, 'warn');
          if (err === 'not-allowed' || err === 'service-not-allowed') state.micWanted = false;
        }
      };
      rec.onend = function () {
        state.micRunning = false;
        state.rec = null;
        var spoken = finalText.trim();
        var liveSession = state.open || state.bgActive;
        if (spoken && liveSession) {
          runCommand(spoken, 'voice');
        } else if (liveSession && state.micWanted && state.phase !== 'thinking' && state.phase !== 'speaking') {
          setPhase('idle');
          scheduleRelisten(650);
        } else if (state.phase === 'listening') {
          setPhase('idle');
        }
        renderMicButton();
      };
      state.rec = rec;
      rec.start();
    } catch (e) {
      state.micRunning = false;
      addLog('MIC', 'Mic start error: ' + (e.message || e), 'err');
      setPhase('idle');
    }
  }

  function stopRecognitionOnly() {
    if (state.pendingRestartTimer) { clearTimeout(state.pendingRestartTimer); state.pendingRestartTimer = 0; }
    if (state.rec) {
      try { state.rec.onend = null; state.rec.stop(); } catch (e) {}
      state.rec = null;
    }
    state.micRunning = false;
  }

  function scheduleRelisten(delayMs) {
    if (state.pendingRestartTimer) clearTimeout(state.pendingRestartTimer);
    if ((!state.open && !state.bgActive) || !state.micWanted || !state.prefs.handsFree) return;
    state.pendingRestartTimer = setTimeout(function () {
      state.pendingRestartTimer = 0;
      if ((state.open || state.bgActive) && state.micWanted && state.phase === 'idle') startRecognition();
    }, delayMs || 500);
  }

  function toggleMic() {
    if (state.micWanted) {
      state.micWanted = false;
      stopRecognitionOnly();
      stopMicStream();
      addLog('MIC', 'Paused', '');
      setPhase('idle');
      return;
    }
    state.micWanted = true;
    addLog('MIC', 'Active (' + state.prefs.lang + ')', 'you');
    startMicStream();
    startRecognition();
  }

  function unlockSpeech() {
    if (typeof root.speechSynthesis !== 'undefined') {
      try {
        if (root.speechSynthesis.paused) root.speechSynthesis.resume();
        if (!state.ttsUnlocked) root.speechSynthesis.getVoices();
      } catch (e) {}
    }
    if (!state.ttsUnlocked) {
      state.ttsUnlocked = true;
      try {
        // Unlock HTML5 Audio autoplay on first user gesture (safe tiny silent WAV)
        var a = new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA');
        a.volume = 0;
        var pr = a.play();
        if (pr && typeof pr.catch === 'function') pr.catch(function () {});
      } catch (e) {}
    }
  }

  function stopSpeaking() {
    if (state.speakTimer) { clearTimeout(state.speakTimer); state.speakTimer = 0; }
    if (state.speakKeepTimer) { clearInterval(state.speakKeepTimer); state.speakKeepTimer = 0; }
    if (state.ttsAbortCtl) { try { state.ttsAbortCtl.abort(); } catch (e) {} state.ttsAbortCtl = null; }
    if (state.ttsAudio) {
      try { state.ttsAudio.pause(); state.ttsAudio.currentTime = 0; state.ttsAudio.src = ''; } catch (e) {}
      state.ttsAudio = null;
    }
    try { if (typeof root.speechSynthesis !== 'undefined') root.speechSynthesis.cancel(); } catch (e) {}
  }

  function pickVoice(targetLang) {
    if (typeof root.speechSynthesis === 'undefined' || !root.speechSynthesis.getVoices) return null;
    var voices = root.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    var langLow = String(targetLang || 'en-IN').toLowerCase();
    var base = langLow.split('-')[0];
    // Prefer local OS voices first — online/remote voices silently fail in some Chromium setups.
    var exactLocal = voices.find(function (v) { return v.localService && v.lang && v.lang.toLowerCase() === langLow; });
    var baseLocal = voices.find(function (v) { return v.localService && v.lang && v.lang.toLowerCase().indexOf(base) === 0; });
    var enInLocal = voices.find(function (v) { return v.localService && /en[-_]IN/i.test(v.lang || ''); });
    var enLocal = voices.find(function (v) { return v.localService && /^en/i.test(v.lang || ''); });
    var exactAny = voices.find(function (v) { return v.lang && v.lang.toLowerCase() === langLow; });
    var baseAny = voices.find(function (v) { return v.lang && v.lang.toLowerCase().indexOf(base) === 0; });
    return exactLocal || baseLocal || enInLocal || enLocal || exactAny || baseAny || null;
  }

  function finishSpeaking() {
    setPhase(state.pendingApprovals.length ? 'approval' : 'idle');
    if ((state.open || state.bgActive) && state.micWanted && state.prefs.handsFree && !state.pendingApprovals.length) scheduleRelisten(450);
  }

  function speakBrowserFallback(clean, isRetry) {
    if (typeof root.speechSynthesis === 'undefined') {
      addLog('TTS', 'No voice engine available in this browser.', 'err');
      finishSpeaking();
      return;
    }
    state.speakTimer = setTimeout(function () {
      state.speakTimer = 0;
      if (!state.open) return;
      try {
        if (root.speechSynthesis.paused) root.speechSynthesis.resume();
        var u = new SpeechSynthesisUtterance(clean);
        u.lang = state.prefs.lang || 'en-IN';
        u.volume = 1;
        u.rate = 1.02;
        u.pitch = 1;
        if (!isRetry) {
          var v = pickVoice(u.lang);
          if (v) u.voice = v;
        }
        u.onstart = function () {
          if (state.open) setPhase('speaking');
          if (state.speakKeepTimer) clearInterval(state.speakKeepTimer);
          state.speakKeepTimer = setInterval(function () {
            try {
              if (root.speechSynthesis.speaking && root.speechSynthesis.paused) root.speechSynthesis.resume();
            } catch (e) {}
          }, 5000);
        };
        u.onend = function () {
          if (state.speakKeepTimer) { clearInterval(state.speakKeepTimer); state.speakKeepTimer = 0; }
          finishSpeaking();
        };
        u.onerror = function (ev) {
          if (state.speakKeepTimer) { clearInterval(state.speakKeepTimer); state.speakKeepTimer = 0; }
          var err = ev && ev.error ? ev.error : 'unknown';
          if (err === 'canceled' || err === 'interrupted') return;
          if (!isRetry) { speakBrowserFallback(clean, true); return; }
          addLog('TTS', 'Browser voice error: ' + err, 'err');
          finishSpeaking();
        };
        root.speechSynthesis.speak(u);
      } catch (e) {
        addLog('TTS', 'Speak failed: ' + (e.message || e), 'err');
        finishSpeaking();
      }
    }, 90);
  }

  function speakPlain(text, forceSpeak) {
    if (!forceSpeak && !state.prefs.speakReplies) return false;
    var clean = String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
      .replace(/[*_#`>|~•]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Fast start: cap spoken snippet to ~260 chars at sentence boundary so voice starts fast
    if (clean.length > 260) {
      var cut = clean.slice(0, 260);
      var dot = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('। '));
      clean = (dot > 90 ? cut.slice(0, dot + 1) : cut).trim();
    }
    if (!clean) return false;
    stopSpeaking();
    setPhase('speaking');

    // PRIMARY: Server neural TTS via /api/ria/v1/voice/tts (works reliably in EVERY browser!)
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    state.ttsAbortCtl = ctl;
    fetch('/api/ria/v1/voice/tts', {
      method: 'POST',
      headers: apiHeaders(),
      credentials: 'same-origin',
      signal: ctl ? ctl.signal : undefined,
      body: JSON.stringify({ text: clean, lang: state.prefs.lang || 'en-IN', voice: state.prefs.voice || 'neerja_expr' }),
    })
      .then(function (r) {
        if (!r.ok) return r.json().catch(function () { return {}; }).then(function (d) { throw new Error(d.detail || ('HTTP ' + r.status)); });
        return r.json();
      })
      .then(function (d) {
        if (state.ttsAbortCtl !== ctl) return;
        state.ttsAbortCtl = null;
        if (!d || !d.audio_base64) throw new Error('No audio data returned');
        var audio = new Audio('data:' + (d.mime || 'audio/mpeg') + ';base64,' + d.audio_base64);
        audio.volume = 1;
        state.ttsAudio = audio;
        audio.onplay = function () { setPhase('speaking'); };
        audio.onended = function () { if (state.ttsAudio === audio) state.ttsAudio = null; finishSpeaking(); };
        audio.onerror = function () {
          if (state.ttsAudio === audio) state.ttsAudio = null;
          addLog('TTS', 'Audio decode error — falling back to browser voice', 'warn');
          speakBrowserFallback(clean, false);
        };
        addLog('TTS', 'Playing ' + (d.voice || 'neural voice') + (d.fallback_from ? ' [fallback]' : '') + ' (' + Math.round((d.bytes || 0) / 1024) + ' KB)', d.fallback_from ? 'warn' : '');
        var pr = audio.play();
        if (pr && typeof pr.catch === 'function') {
          pr.catch(function (err) {
            addLog('TTS', 'Autoplay blocked: ' + (err && err.message ? err.message : 'click Test Voice'), 'warn');
            finishSpeaking();
          });
        }
      })
      .catch(function (err) {
        if (err && err.name === 'AbortError') return;
        if (state.ttsAbortCtl === ctl) state.ttsAbortCtl = null;
        addLog('TTS', 'Neural TTS fallback (' + (err && err.message ? err.message : 'offline') + ')', 'warn');
        speakBrowserFallback(clean, false);
      });
    return true;
  }

  function interrupt(reason) {
    if (state.abortCtl) {
      try { state.abortCtl.abort(); } catch (e) {}
      state.abortCtl = null;
    }
    stopSpeaking();
    stopRecognitionOnly();
    addLog('SYS', reason || 'Interrupted', 'warn');
    setPhase(state.pendingApprovals.length ? 'approval' : 'idle');
  }

  function submitTextCommand() {
    var el = document.getElementById('rvhCmdInput');
    if (!el) return;
    var q = String(el.value || '').trim();
    if (!q) return;
    el.value = '';
    runCommand(q, 'text');
  }

  async function runCommand(q, src) {
    var text = String(q || '').trim();
    if (!text) return;
    stopRecognitionOnly();
    stopSpeaking();
    if (state.abortCtl) { try { state.abortCtl.abort(); } catch (e) {} }

    addLog(src === 'voice' ? 'YOU(🎙)' : 'YOU', text, 'you');

    // Instant BOSS screen navigation directly from Voice Mode (connected to main BOSS!)
    if (typeof root.bossPageOpenIntent === 'function' && typeof root.bossOpenNow === 'function') {
      try {
        var navFast = root.bossPageOpenIntent(text);
        if (navFast) {
          root.bossOpenNow(text, navFast);
          var navMsg = 'Ji Boss, ' + String(navFast.label || navFast.view || 'screen') + ' khol diya hai.';
          addLog('BOSS', 'Opened ' + (navFast.label || navFast.view || 'page'), '');
          renderCaption(navMsg);
          speakPlain(navMsg);
          return;
        }
      } catch (e) {}
    }

    setPhase('thinking');
    renderCaption('Soch rahi hoon…');

    var started = Date.now();
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    state.abortCtl = ctl;

    try {
      if (!root.bossRiyaChat || typeof root.bossRiyaChat.sendMessage !== 'function') {
        throw new Error('RIYA Single Door client not ready.');
      }
      var resp = await root.bossRiyaChat.sendMessage(text, { mode: 'voice', signal: ctl ? ctl.signal : undefined });
      if (state.abortCtl !== ctl) return;
      state.abortCtl = null;
      state.lastLatencyMs = Date.now() - started;

      var d = (resp && resp.data) || {};
      var trace = d.tool_trace || (d.assistant_message && d.assistant_message.metadata && d.assistant_message.metadata.tool_trace) || [];
      if (Array.isArray(trace) && trace.length) {
        trace.forEach(function (t) {
          addLog('TOOL', (t.tool || t.name || '?') + ' → ' + (t.status || 'ok'), '');
        });
      }
      if (d.approval_required && d.approval_request && d.approval_request.request_id) {
        var req = d.approval_request;
        if (!state.pendingApprovals.some(function (a) { return a.request_id === req.request_id; })) {
          state.pendingApprovals.push(req);
        }
        addLog('APPROVAL', (req.title || 'Confirm action'), 'warn');
      }

      var reply = root.bossRiyaChat.formatRiyaReply(d) || 'Done.';
      addLog('RIYA', cleanDisplayText(reply).slice(0, 240), '');
      renderCaption(reply);
      // Sync with MAIN BOSS RIYA Chat + Voice history so switching modes preserves everything!
      if (root.ai) {
        root.ai.voiceTurns = root.ai.voiceTurns || [];
        root.ai.voiceTurns.push({ role: 'user', content: text });
        root.ai.voiceTurns.push({ role: 'assistant', content: reply, via: 'riya_option_c_plus' });
        root.ai.chatTurns = root.ai.chatTurns || [];
        root.ai.chatTurns.push({ role: 'user', content: text });
        root.ai.chatTurns.push({ role: 'assistant', content: reply, via: 'riya_option_c_plus' });
      }
      renderMonitor();

      var spoke = speakPlain(reply);
      if (!spoke) {
        finishSpeaking();
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      state.abortCtl = null;
      addLog('ERR', (e && e.message) ? e.message : String(e), 'err');
      renderCaption('Error: ' + ((e && e.message) ? e.message : 'Request failed'));
      setPhase('idle');
    }
  }

  async function decidePendingApproval(requestId, decision) {
    if (!root.bossRiyaChat || typeof root.bossRiyaChat.decideApproval !== 'function') return;
    addLog('APPROVAL', decision.toUpperCase() + ' → ' + requestId, decision === 'approved' ? 'you' : 'warn');
    try {
      var res = await root.bossRiyaChat.decideApproval(requestId, decision, 'Voice Mode HUD');
      state.pendingApprovals = state.pendingApprovals.filter(function (a) { return a.request_id !== requestId; });
      addLog('SYS', (res && (res.status || res.message)) || ('Saved: ' + decision), '');
      setPhase(state.pendingApprovals.length ? 'approval' : 'idle');
      renderLogs();
    } catch (e) {
      addLog('ERR', 'Approval error: ' + (e.message || e), 'err');
    }
  }

  function handleFileUpload(file) {
    if (typeof root.riaUpStage === 'function') {
      try {
        root.riaUpStage(file);
        addLog('FILE', 'Staged ' + file.name + ' (' + Math.round(file.size / 1024) + ' KB)', '');
        return;
      } catch (e) {}
    }
    addLog('FILE', 'Selected: ' + file.name, 'warn');
  }

  function onKeyDown(ev) {
    if (!state.open) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (state.settingsOpen) { toggleSettings(); return; }
      interrupt('Interrupted [ESC]');
    }
  }

  function markLivStartupGreeting() {
    var hr = new Date().getHours();
    if (hr >= 5 && hr < 12) return 'Good Morning Boss! Shubh Prabhat Boss! Riya online. Sab systems up hain.';
    if (hr >= 12 && hr < 17) return 'Good Afternoon Boss! Namaste Boss! Riya online. Sab systems up hain.';
    return 'Good Evening Boss! Shubh Sandhya Boss! Riya online. Sab systems up hain.';
  }

  function maybeSpeakStartupGreeting() {
    try {
      if (root.sessionStorage && root.sessionStorage.getItem(GREET_KEY) === '1') return;
      if (root.sessionStorage) root.sessionStorage.setItem(GREET_KEY, '1');
    } catch (e) {}
    var msg = markLivStartupGreeting();
    addLog('RIYA', msg, 'you');
    renderCaption(msg);
    if (state.prefs.speakReplies) {
      unlockSpeech();
      speakPlain(msg);
    }
  }

  function mountIfVisible() {
    if (!document.getElementById('riyaVoiceHudSlot')) return;
    ensureStyles();
    if (!mountInsideSlot()) return;
    state.open = true;
    state.bgActive = true;
    document.addEventListener('keydown', onKeyDown, true);
    updateClock();
    if (state.clockTimer) clearInterval(state.clockTimer);
    state.clockTimer = setInterval(updateClock, 1000);
    if (state.metricsTimer) clearInterval(state.metricsTimer);
    state.metricsTimer = setInterval(refreshTelemetry, 5000);
    if (!state.logs.length) {
      addLog('NET', 'Connected to Main BOSS + RIYA Option C+', '');
      addLog('SYS', userIsAdmin() ? 'Admin SYS MONITOR active' : 'RBAC safe session active', '');
    }
    renderMonitor();
    renderLogs();
    renderCaption(state.lastCaption);
    renderMicButton();
    renderFloatPill();
    startWaveformLoop();
    refreshTelemetry();
    maybeSpeakStartupGreeting();
  }

  function detachUi() {
    // Keep voice audio, in-flight RIYA requests, and hands-free mic ALIVE in the background!
    state.open = false;
    state.settingsOpen = false;
    state.bgActive = (state.phase !== 'idle' || state.micWanted || state.pendingApprovals.length > 0);
    if (state.clockTimer) { clearInterval(state.clockTimer); state.clockTimer = 0; }
    if (state.metricsTimer) { clearInterval(state.metricsTimer); state.metricsTimer = 0; }
    if (state.rafId) { cancelAnimationFrame(state.rafId); state.rafId = 0; }
    document.removeEventListener('keydown', onKeyDown, true);
    var turnsBox = document.getElementById('aiTurns');
    if (turnsBox) turnsBox.classList.remove('rvh-mode-active');
    renderFloatPill();
  }

  function openHud() {
    mountIfVisible();
  }

  function closeHud() {
    state.open = false;
    state.bgActive = false;
    state.micWanted = false;
    state.settingsOpen = false;
    interrupt('Voice Mode stopped');
    stopMicStream();
    if (state.clockTimer) { clearInterval(state.clockTimer); state.clockTimer = 0; }
    if (state.metricsTimer) { clearInterval(state.metricsTimer); state.metricsTimer = 0; }
    if (state.rafId) { cancelAnimationFrame(state.rafId); state.rafId = 0; }
    document.removeEventListener('keydown', onKeyDown, true);
    var turnsBox = document.getElementById('aiTurns');
    if (turnsBox) turnsBox.classList.remove('rvh-mode-active');
    renderFloatPill();
  }

  function clearHud() {
    state.logs = [];
    state.lastCaption = '';
    state.pendingApprovals = [];
    renderLogs();
    renderCaption('');
  }

  root.riyaVoiceHud = {
    open: openHud,
    mount: mountIfVisible,
    detach: detachUi,
    close: closeHud,
    clear: clearHud,
    interrupt: interrupt,
    isOpen: function () { return state.open; },
  };
})(typeof window !== 'undefined' ? window : globalThis);
