// client/game.js — VaultZone v6
'use strict';
const C = SHARED;
let socket = null;
let _avgFrameMs = 0, _lowFX = false;
let myId = null, myName = '—', isGuest = true, myEmail = null;
let _lastJoin = null, _reconnecting = false;
const _identities = new Map();   // id -> cold identity payload
let _lastVaultStep;
const _vehCache = new Map();     // vehicles only stream on change
let _lastClickT = 0, _lastClickX = 0, _lastClickY = 0;
let _vaultCache = null;
let snapshot = {players:[], bullets:[], vehicles:[], vault:{hp:2500,maxHP:2500,ownerSquadId:null}};
let _poolCache = null;
let _trainCache = null;
let _typingCache = null, _lastTypingSent = 0, _trainBtn = null, _pongCache = null;
function _notifyTyping() { const now = Date.now(); if (socket && now - _lastTypingSent > 1000) { _lastTypingSent = now; socket.emit('chatTyping'); } }
window._notifyTyping = _notifyTyping;
let _poolAim = { aiming: false };
let _prevSnap = null, _curSnap = null;
const INTERP_DELAY_MS = 100; // render slightly behind for smoothness
// Client-side prediction state for local player
let _localPX = null, _localPY = null;

// Interpolation runs every frame. It used to allocate 2 Maps + a clone per entity per frame
// (heavy GC churn → stutter). Now it reuses persistent buffers and index maps, and only
// rebuilds the prev-index when the snapshot actually changes.
const _interpBuf = { bullets: [], vehicles: [], vault: null, players: [] };
let _prevIdx = new Map(), _prevIdxFor = null;
let _prevVIdx = new Map(), _prevVIdxFor = null;
function _interpolatedSnapshot() {
  if (!_curSnap || !_prevSnap) return snapshot;
  const renderT = performance.now() - INTERP_DELAY_MS;
  const dt = _curSnap._t - _prevSnap._t || 1;
  let alpha = (renderT - _prevSnap._t) / dt;
  if (alpha < 0) alpha = 0;
  if (alpha > 1) alpha = 1;

  // Rebuild the prev-frame index only when the buffered snapshot changes (not every frame)
  if (_prevIdxFor !== _prevSnap) {
    _prevIdx.clear();
    for (const p of _prevSnap.players) _prevIdx.set(p.id, p);
    _prevIdxFor = _prevSnap;
  }
  if (_prevVIdxFor !== _prevSnap) {
    _prevVIdx.clear();
    for (const v of (_prevSnap.vehicles || [])) _prevVIdx.set(v.id, v);
    _prevVIdxFor = _prevSnap;
  }

  const out = _interpBuf;
  out.bullets = _curSnap.bullets || [];
  out.vault = _curSnap.vault;
  out.players.length = 0;
  out.vehicles.length = 0;

  for (const cp of _curSnap.players) {
    const pp = _prevIdx.get(cp.id);
    // Local player + brand-new entities: use the authoritative values directly (no interp lag)
    if (!pp || cp.id === myId) {
      if (cp.id === myId) { _localPX = cp.x; _localPY = cp.y; }
      out.players.push(cp);
      continue;
    }
    // Reuse a per-entity render object instead of cloning every frame
    let ip = cp._ip;
    if (!ip) ip = cp._ip = {};
    for (const k in cp) if (k !== '_ip') ip[k] = cp[k];
    ip.x = pp.x + (cp.x - pp.x) * alpha;
    ip.y = pp.y + (cp.y - pp.y) * alpha;
    let da = cp.angle - pp.angle;
    if (da > Math.PI) da -= Math.PI*2; else if (da < -Math.PI) da += Math.PI*2;
    ip.angle = pp.angle + da * alpha;
    out.players.push(ip);
  }
  for (const cv of (_curSnap.vehicles || [])) {
    const pv = _prevVIdx.get(cv.id);
    if (!pv) { out.vehicles.push(cv); continue; }
    let iv = cv._ip; if (!iv) iv = cv._ip = {};
    for (const k in cv) if (k !== '_ip') iv[k] = cv[k];
    let da = (cv.angle||0) - (pv.angle||0);
    if (da > Math.PI) da -= Math.PI*2; else if (da < -Math.PI) da += Math.PI*2;
    iv.x = pv.x + (cv.x - pv.x) * alpha;
    iv.y = pv.y + (cv.y - pv.y) * alpha;
    iv.angle = (pv.angle||0) + da * alpha;
    out.vehicles.push(iv);
  }
  return out;
}
let roomInfo = {total:0, max:30, matches:{}, seats:[], online:[], leaderboard:[]};
let effects = []; let floats = []; let swings = [];
let chatLog = []; let dmThreads = {}; let dmActiveTid = null;

// ─── Sound (Web Audio, procedurally synthesized) ──────────────
let _audioCtx = null, _audioMuted = false, _audioReady = false;
let _prevHp = null, _prevAmmo = null, _prevCoins = null, _prevAlive = null;
function _initAudio() {
  if (_audioCtx) return;
  try {
    _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    _audioReady = true;
    // Resume on first interaction (browser autoplay policy)
    const resume = () => _audioCtx.state === 'suspended' && _audioCtx.resume();
    document.addEventListener('click', resume, {once:false, capture:true});
    document.addEventListener('touchstart', resume, {once:false, capture:true});
  } catch (e) { _audioReady = false; }
  _audioMuted = localStorage.getItem('vz_muted') === '1';
}
function _setMuted(b) { _audioMuted = b; localStorage.setItem('vz_muted', b ? '1' : '0'); }
window._setMuted = _setMuted;
function _sfx(opts) {
  if (!_audioReady || _audioMuted || _audioCtx.state !== 'running') return;
  const now = _audioCtx.currentTime;
  const osc = _audioCtx.createOscillator();
  const gain = _audioCtx.createGain();
  osc.type = opts.type || 'sine';
  osc.connect(gain); gain.connect(_audioCtx.destination);
  osc.frequency.setValueAtTime(opts.f1, now);
  if (opts.f2) osc.frequency.exponentialRampToValueAtTime(Math.max(1, opts.f2), now + opts.dur);
  gain.gain.setValueAtTime(opts.vol || 0.10, now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + opts.dur);
  osc.start(now); osc.stop(now + opts.dur + 0.01);
}
function _sfxNoise(dur, vol) {
  if (!_audioReady || _audioMuted || _audioCtx.state !== 'running') return;
  const now = _audioCtx.currentTime;
  const bufSize = Math.floor(_audioCtx.sampleRate * dur);
  const buf = _audioCtx.createBuffer(1, bufSize, _audioCtx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < bufSize; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / bufSize);
  const src = _audioCtx.createBufferSource(); src.buffer = buf;
  const gain = _audioCtx.createGain();
  gain.gain.setValueAtTime(vol || 0.12, now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  src.connect(gain); gain.connect(_audioCtx.destination);
  src.start(now);
}
function _playShot()   { _sfxNoise(0.06, 0.08); _sfx({type:'sawtooth', f1:340, f2:90,  dur:0.07, vol:0.07}); }
function _playMelee()  { _sfx({type:'triangle', f1:800, f2:200, dur:0.10, vol:0.10}); }
function _playHit()    { _sfx({type:'square', f1:140, f2:60, dur:0.12, vol:0.13}); }
function _playReload() { _sfx({type:'triangle', f1:600, f2:300, dur:0.08, vol:0.06}); setTimeout(()=>_sfx({type:'triangle', f1:300, f2:600, dur:0.06, vol:0.06}), 90); }
function _playDeath()  { _sfx({type:'sawtooth', f1:300, f2:60,  dur:0.45, vol:0.14}); }

// ── Smooth jazz (Cowboy-Bebop-ish) — walking bass + soft sax-like lead, filtered + enveloped,
//    only near a lounge musician. Every note has attack/release so nothing plucks or clicks. ──
function _jazzVoice(freq, dur, vol, type, cutoff, vibrato) {
  if (!_audioReady || _audioMuted || !_audioCtx || _audioCtx.state !== 'running') return;
  const now = _audioCtx.currentTime;
  const osc = _audioCtx.createOscillator(); osc.type = type || 'sine'; osc.frequency.setValueAtTime(freq, now);
  const lp = _audioCtx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(cutoff || 1200, now); lp.Q.value = 0.7;
  const g = _audioCtx.createGain();
  g.gain.setValueAtTime(0.0001, now);
  g.gain.exponentialRampToValueAtTime(vol, now + 0.07);           // soft attack
  g.gain.exponentialRampToValueAtTime(vol * 0.6, now + dur * 0.5);
  g.gain.exponentialRampToValueAtTime(0.0001, now + dur);          // gentle release
  osc.connect(lp); lp.connect(g); g.connect(_audioCtx.destination);
  let lfo, lg;
  if (vibrato) { lfo = _audioCtx.createOscillator(); lfo.frequency.value = 5.5; lg = _audioCtx.createGain(); lg.gain.value = freq * 0.006; lfo.connect(lg); lg.connect(osc.frequency); lfo.start(now); lfo.stop(now + dur + 0.05); }
  osc.start(now); osc.stop(now + dur + 0.06);
}
let _jazzBeat = 0, _jazzNextAt = 0;
const _JAZZ_BASS = [73.42, 87.31, 98.00, 110.00, 116.54, 110.00, 98.00, 82.41];   // Dm walking-ish
const _JAZZ_LEAD = [293.66, 349.23, 392.00, 440.00, 466.16, 523.25, 587.33, 440.00, 392.00]; // Dm blues-ish
function _updateJazz(me) {
  if (!_audioReady || _audioMuted || !_audioCtx || _audioCtx.state !== 'running' || !me) return;
  let near = false;
  const spots = [];
  if (C.TRADE_ROOM && C.TRADE_ROOM.MUSICIAN) spots.push(C.TRADE_ROOM.MUSICIAN);
  if (C.UPPER_LOUNGE && C.UPPER_LOUNGE.MUSICIAN) spots.push(C.UPPER_LOUNGE.MUSICIAN);
  for (const s of spots) if (Math.hypot(me.x - s.x, me.y - s.y) < 340) { near = true; break; }
  if (!near) { _jazzBeat = 0; return; }
  const now = performance.now();
  if (now < _jazzNextAt) return;
  _jazzBeat++;
  const swing = (_jazzBeat % 2) ? 560 : 360;                       // laid-back swing
  _jazzNextAt = now + swing;
  _jazzVoice(_JAZZ_BASS[_jazzBeat % _JAZZ_BASS.length], 0.62, 0.05, 'sine', 480);          // upright bass
  if (_jazzBeat % 4 === 2) _jazzVoice(_JAZZ_BASS[_jazzBeat % _JAZZ_BASS.length] * 1.5, 0.3, 0.02, 'sine', 500); // ghost note
  if (Math.random() < 0.5) {                                       // soft sax lead, swung + vibrato
    const f = _JAZZ_LEAD[Math.floor(Math.random() * _JAZZ_LEAD.length)];
    setTimeout(() => _jazzVoice(f, 0.6, 0.03, 'triangle', 1500, true), (_jazzBeat % 2) ? 120 : 0);
  }
}
function _playCoin()   { _sfx({type:'sine', f1:880, f2:1320, dur:0.06, vol:0.09}); setTimeout(()=>_sfx({type:'sine', f1:1320, f2:1760, dur:0.05, vol:0.07}), 50); }
function _playQueue()  { _sfx({type:'sine', f1:660, f2:990, dur:0.10, vol:0.08}); }
_initAudio();
let cam = {x:0, y:0, tx:0, ty:0, scale:1.0, tScale:1.0, focus:false};
let _focusRoom = null; // current spar room when camera is locked to a spar (for clip)
let _lastInSpar = false;
// Pinch zoom state (mobile)
let userZoom = 1.0, targetUserZoom = 1.0;
let _pinchActive = false, _pinchStartDist = 0, _pinchStartZoom = 1.0;
const KEY = {}; let mouse = {x:0, y:0, down:false};
let inp = {dx:0, dy:0, angle:0, shoot:false, reload:false, dash:false, weapon:null, jetpackToggle:false};
let lastInputT = 0;
let myShopTab = 'hats';
let lastNpcType = null;
let mySquadCache = null;
let _ownedCache = [];

const canvas = document.getElementById('gc');
const ctx = canvas.getContext('2d');
// ── PERF: shadowBlur is the single most expensive canvas op (offscreen blur pass), used ~180×
// per frame across entity glows/nameplates/health. When frames drop (_lowFX), transparently force
// every shadowBlur assignment to 0 — recovering most of the frame budget with zero code churn and
// zero visual change while the device is healthy. Full quality returns the moment fps recovers.
(function () {
  const proto = CanvasRenderingContext2D.prototype;
  const d = Object.getOwnPropertyDescriptor(proto, 'shadowBlur');
  if (d && d.get && d.set) {
    Object.defineProperty(ctx, 'shadowBlur', {
      configurable: true,
      get() { return d.get.call(this); },
      set(v) { d.set.call(this, _lowFX ? 0 : v); },
    });
  }
})();
if (!ctx.roundRect) {
  CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h, r) {
    if (typeof r === 'number') r = { tl: r, tr: r, br: r, bl: r }; else r = r || { tl: 0, tr: 0, br: 0, bl: 0 };
    const rr = typeof r === 'number' ? r : Math.min(r.tl || 0, w / 2, h / 2);
    this.beginPath();
    this.moveTo(x + rr, y); this.arcTo(x + w, y, x + w, y + h, rr); this.arcTo(x + w, y + h, x, y + h, rr);
    this.arcTo(x, y + h, x, y, rr); this.arcTo(x, y, x + w, y, rr); this.closePath();
    return this;
  };
}
ctx.imageSmoothingEnabled = false; // crisp pixel art + slight perf gain
// ── VZ-104: mobile glow gate ──
// shadowBlur is the single most expensive Canvas2D op on phone rasterizers. On mobile
// we swallow all blur at one choke point (keeps offset drop-shadows, kills the GPU tax)
// instead of editing 64 call-sites. Desktop keeps full glow.
const _IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  || (window.matchMedia && window.matchMedia('(pointer:coarse)').matches);
if (_IS_MOBILE) {
  let _sb = 0;
  try {
    Object.defineProperty(ctx, 'shadowBlur', { get(){ return _sb; }, set(){ _sb = 0; }, configurable: true });
  } catch (e) { /* fall back to full glow if the engine forbids the override */ }
}
function resize() {
  const wrap = document.getElementById('canvas-wrap');
  const vv = window.visualViewport;
  const w = wrap.clientWidth  || (vv && vv.width)  || window.innerWidth;
  const h = wrap.clientHeight || (vv && vv.height) || window.innerHeight;
  if (w > 0 && h > 0) {
    if (canvas.width !== Math.round(w) || canvas.height !== Math.round(h)) {
      canvas.width = Math.round(w);
      canvas.height = Math.round(h);
    }
  }
}
// Re-sync after orientation flips or returning from AFK — layout can shift while we're
// backgrounded / mid-rotate, leaving the canvas at a stale size (the glitched crop).
// The delayed calls catch the size AFTER the browser finishes settling the layout.
function _resyncView() { resize(); setTimeout(resize, 150); setTimeout(resize, 450); requestAnimationFrame(resize); }
window.addEventListener('resize', resize);
window.addEventListener('pageshow', _resyncView);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', _resyncView);
  window.visualViewport.addEventListener('scroll', resize);
}

// ─── Login screen ───────────────────────────────────────────
const swatchesData = {body:C.BODY_COLORS, accent:C.ACCENT_COLORS, head:C.HEAD_COLORS, hair:C.HAIR_COLORS, lapel:C.LAPEL_COLORS};
let suSel = {body:C.BODY_COLORS[0], accent:C.ACCENT_COLORS[0], head:C.HEAD_COLORS[0], hair:C.HAIR_COLORS[0], lapel:C.LAPEL_COLORS[0], hairStyle:'sweep'};

function _buildSwatches() {
  for (const k of ['body','accent','head','hair','lapel']) {
    const el = document.getElementById('su-sw-'+k); if (!el) continue;
    el.innerHTML = '';
    for (const c of swatchesData[k]) {
      const s = document.createElement('div');
      s.className = 'swatch' + (c === suSel[k] ? ' sel' : '');
      s.style.background = c;
      s.onclick = () => { suSel[k] = c; _buildSwatches(); _drawPreview(); };
      el.appendChild(s);
    }
  }
}
function _drawPreview() {
  const pc = document.getElementById('preview-canvas'); if (!pc) return;
  const c = pc.getContext('2d');
  c.clearRect(0,0,90,110);
  c.save(); c.translate(45,60);
  c.fillStyle = suSel.body;   c.fillRect(-10,0,20,28);
  c.fillStyle = suSel.lapel;  c.fillRect(-10,8,20,3);   // lapel stripe (gray/black)
  c.fillStyle = suSel.head;   c.beginPath(); c.arc(0,-8,10,0,Math.PI*2); c.fill();
  c.fillStyle = suSel.hair;   c.fillRect(-10,-18,20,5);
  c.restore();
}
_buildSwatches(); _drawPreview();

function loginTab(t) {
  document.querySelectorAll('.tab').forEach(el => el.classList.toggle('active', el.dataset.tab === t));
  document.querySelectorAll('.tab-content').forEach(el => el.classList.toggle('active', el.id === 'tab-'+t));
}
window.loginTab = loginTab;

function _connectSocket() {
  if (socket) return socket;
  socket = io({transports:['websocket','polling']});
  _wireSocket();
  return socket;
}

// Force + hold landscape on mobile. Tries the Screen Orientation API (needs
// fullscreen on most browsers); the #rotate-prompt overlay is the fallback for
// iOS Safari, which ignores orientation.lock. Re-asserts on visibility regain.
let _landscapeWanted = false;
function _lockLandscape() {
  _landscapeWanted = true;
  _assertLandscape();
}
function _assertLandscape() {
  if (!_landscapeWanted) return;
  try {
    const el = document.documentElement;
    const goFs = el.requestFullscreen || el.webkitRequestFullscreen;
    const lock = () => { try { screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape'); } catch(e){} };
    if (screen.orientation && screen.orientation.lock) {
      // try direct lock; if it needs fullscreen, enter it first
      Promise.resolve(screen.orientation.lock('landscape')).catch(() => {
        if (goFs) { try { Promise.resolve(goFs.call(el)).then(lock).catch(()=>{}); } catch(e){} }
      });
    } else if (goFs) {
      try { Promise.resolve(goFs.call(el)).then(lock).catch(()=>{}); } catch(e){}
    }
  } catch(e){}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { _assertLandscape(); _resyncView(); } });
window.addEventListener('orientationchange', () => { _assertLandscape(); _resyncView(); });
window.addEventListener('focus', () => { _assertLandscape(); _resyncView(); });

function doLogin() {
  const email = document.getElementById('login-email').value.trim();
  const pin = document.getElementById('login-pin').value.trim();
  const err = document.getElementById('login-err'); err.textContent = '';
  if (!email) { err.textContent = 'Enter your email.'; return; }
  if (!/^\d{4}$/.test(pin)) { err.textContent = 'Enter your 4-digit PIN.'; return; }
  _connectSocket();
  socket.emit('login', {email, pin});
}
function doSignup() {
  const email = document.getElementById('signup-email').value.trim();
  const name  = document.getElementById('signup-name').value.trim();
  const pin   = document.getElementById('signup-pin').value.trim();
  const err = document.getElementById('signup-err'); err.textContent = '';
  if (!email || !name) { err.textContent = 'Email and callsign required.'; return; }
  if (!/^\d{4}$/.test(pin)) { err.textContent = 'Choose a 4-digit PIN.'; return; }
  _connectSocket();
  socket.emit('signup', {email, name, pin, profile:{
    skinColor:suSel.head, hairColor:suSel.hair, bodyColor:suSel.body, accentColor:suSel.accent, lapelColor:suSel.lapel, hairStyle:suSel.hairStyle
  }});
}

// Remember appearance locally so it survives logout / reload (guests especially).
// Apply a look change immediately: patch the identity cache so the very next rendered
// frame shows it (no waiting for the server round-trip), and patch the live entity.
function _applyLookLocal(o) {
  const idn = _identities.get(myId);
  if (idn) Object.assign(idn, o);
  const me = snapshot?.players?.find(p => p.id === myId);
  if (me) Object.assign(me, o);
}
function _saveLook(o) { try { const cur = _loadLook(); localStorage.setItem('vz_look', JSON.stringify({...cur, ...o})); } catch(e){} }
function _loadLook() { try { return JSON.parse(localStorage.getItem('vz_look') || '{}'); } catch(e){ return {}; } }
function doGuest() {
  const name = (document.getElementById('guest-name').value.trim()) || ('Guest_'+Math.floor(Math.random()*9999));
  myName = name; myEmail = null; isGuest = true;
  _connectSocket();
  // Colors come from the signup picker; gear/build start at the defaults.
  socket.emit('join', {email:null, name,
    skinColor:suSel.head, hairColor:suSel.hair, bodyColor:suSel.body, accentColor:suSel.accent, lapelColor:suSel.lapel, hairStyle:suSel.hairStyle,
    gear:'agent_shades', bodyType:'agent_m', headType:'sharp_m'});
}
window.doLogin = doLogin; window.doSignup = doSignup; window.doGuest = doGuest;
function quickGuest() {
  // Guests always spawn with the DEFAULT look — no inherited gear/colors from a past session.
  const name = 'Guest_' + Math.floor(1000 + Math.random() * 9000);
  myName = name; myEmail = null; isGuest = true;
  _connectSocket();
  socket.emit('join', {
    email:null, name,
    skinColor:C.HEAD_COLORS[0], hairColor:C.HAIR_COLORS[0], lapelColor:C.LAPEL_COLORS[0], hairStyle:'sweep',
    bodyColor:C.BODY_COLORS[0], accentColor:C.ACCENT_COLORS[0],
    gear:'agent_shades', bodyType:'agent_m', headType:'sharp_m',   // spawn in the agency suit
  });
}
window.quickGuest = quickGuest;

// In-world Secure Terminal: open the register/login card as a mid-game modal (with a back button).
function openRegister() {
  const s = document.getElementById('screen-login'); if (!s) return;
  s.classList.add('active');
  const g = document.getElementById('screen-login-guestbtn'); if (g) g.style.display = 'none';   // already in-world
  const bk = document.getElementById('screen-login-back'); if (bk) bk.style.display = myId ? 'block' : 'none';
  try { loginTab(localStorage.getItem('vz_email') ? 'login' : 'signup'); } catch (e) {}
}
function closeRegister() {
  const s = document.getElementById('screen-login'); if (s && myId) s.classList.remove('active');
}
window.openRegister = openRegister; window.closeRegister = closeRegister;

// No login gate: spawn straight into the safehouse as a guest. Sign-up lives on the in-world terminal.
window.addEventListener('load', () => {
  const saved = localStorage.getItem('vz_email');
  if (saved) { const el = document.getElementById('login-email'); if (el) el.value = saved; }
  try { quickGuest(); } catch (e) {}
});

// ─── Socket wiring ─────────────────────────────────────────
function _wireSocket() {
  _wireSocketChessAndRace();
  socket.on('loginResult', ({ok, account, msg}) => {
    if (!ok) {
      const tab = document.querySelector('.tab.active')?.dataset.tab;
      const id = tab === 'signup' ? 'signup-err' : 'login-err';
      document.getElementById(id).textContent = msg;
      return;
    }
    myEmail = account.email; myName = account.name; isGuest = false;
    localStorage.setItem('vz_email', myEmail);
    _ownedCache = account.owned || [];
    socket.emit('join', {email:myEmail});
  });
  socket.on('joined', ({id, name, chatLog:cl, isGuest:g}) => {
    myId = id; myName = name; isGuest = g;
    _lastJoin = isGuest ? {name} : {email:myEmail};   // remember how to rejoin after a drop
    _reconnecting = false;
    document.getElementById('screen-login').classList.remove('active');
    document.getElementById('game-screen').classList.add('active');
    const ov = document.getElementById('reconnect-overlay'); if (ov) ov.style.display = 'none';
    document.getElementById('tb-myname').textContent = name + (g ? ' (guest)' : '');
    _lockLandscape();
    _resyncView();
    chatLog = cl || [];
    _renderChat();
    if (!isGuest) socket.emit('squadList');
    // First-run onboarding — show Kade's welcome/tour once (skippable, remembered)
    try { if (!localStorage.getItem('vz_tour_seen')) setTimeout(() => { try { _openTour(); } catch(e){} }, 600); } catch(e){}
  });
  // AFK / network drop — show a reconnect overlay instead of a frozen black screen.
  socket.on('disconnect', () => {
    if (!myId) return;                 // still on login screen; ignore
    _reconnecting = true;
    const ov = document.getElementById('reconnect-overlay');
    if (ov) { ov.style.display = 'flex'; document.getElementById('reconnect-msg').textContent = 'Connection lost — reconnecting…'; }
  });
  socket.on('connect', () => {
    if (_reconnecting && _lastJoin) {
      const ov = document.getElementById('reconnect-overlay');
      if (ov) document.getElementById('reconnect-msg').textContent = 'Reconnected — rejoining…';
      socket.emit('join', _lastJoin);   // re-enter with the same identity
    }
  });
  socket.on('roomFull', () => alert('Server full — try again later.'));
  socket.on('rankUp', ({rank}) => { _cue('★ RANK UP — ' + rank.name.toUpperCase(), 'good'); });
  socket.on('roomInfo', d => { roomInfo = d; document.getElementById('tb-players').textContent = `${d.total} online`; _updateMatchHud(); _updatePkEventHud(d.pkEvent); });
  // Identity (cold) cache — appearance/stats arrive only when they change, then get merged
  // onto each hot snapshot entity. Keeps per-tick payloads tiny.
  socket.on('identities', list => {
    for (const idn of list) _identities.set(idn.id, idn);
  });
  socket.on('snapshot', s => {
    // Vehicles / vault are only sent when they change — carry the last known state forward.
    if (s.vehicles) { for (const v of s.vehicles) _vehCache.set(v.id, v); }
    s.vehicles = [..._vehCache.values()];
    if (s.vault) _vaultCache = s.vault; else s.vault = _vaultCache;
    if (s.pool) _poolCache = s.pool; s.pool = _poolCache;
    if (s.trains) _trainCache = s.trains; s.trains = _trainCache;
    _typingCache = s.typing || null;
    _pongCache = s.pong || null;
    // Merge identity into each hot entity. Only copy cold keys the hot payload lacks, so
    // hot state always wins and we avoid a full double-assign per entity.
    for (const p of s.players) {
      const idn = _identities.get(p.id);
      if (!idn) continue;
      for (const k in idn) if (p[k] === undefined) p[k] = idn[k];
    }
    // Buffer previous + new for interpolation
    _prevSnap = _curSnap;
    _curSnap = {...s, _t: performance.now()};
    if (!_prevSnap) _prevSnap = _curSnap;
    snapshot = s; // raw current still available for stat/HUD code
    _updateHudFromSnap();
  });
  socket.on('matchState', d => _onMatchState(d));
  socket.on('matchResult', d => _onMatchResult(d));
  socket.on('poolResult', d => {
    _poolFocus = false;
    const coins = d.coins ? (d.coins > 0 ? ' · +' + d.coins + ' ⌬' : ' · ' + d.coins + ' ⌬') : '';
    if (d.won) _cue((d.resign ? '★ POOL WON (opponent resigned)' : '★ POOL WON · beat ' + (d.opp || 'CPU')) + coins, 'good');
    else _cue((d.resign ? '✕ POOL RESIGNED' : '✕ POOL LOST · to ' + (d.opp || 'CPU')) + coins, 'warn');
  });
  socket.on('chessResult', d => {
    if (d.won) _cue('♛ CHESS WON · beat ' + (d.opp || '—'), 'good');
    else _cue('♛ CHESS LOST · to ' + (d.opp || '—'), 'warn');
  });
  socket.on('chatMsg', m => {
    chatLog.push(m); if (chatLog.length>80) chatLog.shift();
    _renderChat(); _miniChat(m);
    const dock = document.getElementById('m-chat-dock');
    if (dock && !dock.classList.contains('show')) {
      const b = document.getElementById('m-chat-badge');
      if (b && m.name !== (snapshot.players.find(p=>p.id===myId)?.name)) {
        b.style.display = 'block'; b.style.color = '#e03a30';
      }
    }
  });
  socket.on('dm', _onDM);
  socket.on('hit', _onHit);
  socket.on('explosion', ({x, y, r}) => {
    effects.push({ x, y, t:0.5, tMax:0.5, r: r || 70, type:'boom' });
  });
  socket.on('ricochet', ({x, y}) => {
    effects.push({ x, y, t:0.22, tMax:0.22, r:16, type:'spark', color:'#3ad6c0' });
  });
  socket.on('deflect', ({x, y, targetId}) => {
    // shield/saber deflect flash — a bright ring where the round was turned away
    effects.push({ x, y, t:0.32, tMax:0.32, r:22, type:'shield', color:'#8ce0ff' });
  });
  socket.on('lifesteal', ({amount}) => {
    // subtle drain tick on yourself
    const me = snapshot.players?.find(p => p.id === myId);
    if (me) effects.push({ x: me.x, y: me.y - 16, t:0.5, tMax:0.5, r:8, type:'heal', color:'#c030c0', amount });
  });
  socket.on('scrambled', () => {
    const me = snapshot.players?.find(p => p.id === myId);
    if (me) effects.push({ x: me.x, y: me.y, t:0.4, tMax:0.4, r:20, type:'shield', color:'#c060ff' });
  });
  socket.on('turretFire', ({x, y, s}) => {
    effects.push({ x, y, t:0.09, tMax:0.09, r:5, color: s === 2 ? '#b48cff' : (s ? '#9af07a' : '#ffb070') });   // shoulder muzzle flash
  });
  socket.on('jammed', () => {
    const me = snapshot.players?.find(p => p.id === myId);
    if (me) effects.push({ x: me.x, y: me.y, t:0.4, tMax:0.4, r:20, type:'shield', color:'#ff60c0' });
  });
  socket.on('jamHit', ({x, y}) => { effects.push({ x, y, t:0.3, tMax:0.3, r:14, color:'#ff60c0' }); });
  socket.on('mineStick', ({x, y}) => { effects.push({ x, y, t:0.2, tMax:0.2, r:6, color:'#e0d040' }); });
  socket.on('potusDown', ({x, y}) => {
    effects.push({ x, y, t:0.9, tMax:0.9, r:60, type:'boom', color:'#c0392b' });
    _cue('☠ THE PRESIDENT IS DOWN', 'alert');
  });
  socket.on('yukonInbound', ({x, y}) => {
    _yukon = { x, y, t: 0 };
    _cue('▮ BLACK SUV INBOUND', 'alert');
  });
  socket.on('potusArrived', ({x, y}) => { _cue('⚑ THE PRESIDENT IS IN THE PK ZONE', 'warn'); });
  socket.on('agentsDeployed', ({x, y}) => {
    for (let i = 0; i < 4; i++) {
      const ang = (i/4) * Math.PI * 2;
      effects.push({ x: x + Math.cos(ang)*46, y: y + Math.sin(ang)*46, t:0.4, tMax:0.4, r:16, type:'shield', color:'#d8d8de' });
    }
  });
  socket.on('griffithDeployed', ({x, y}) => {
    effects.push({ x, y, t:0.7, tMax:0.7, r:40, type:'shield', color:'#f0f0f4' });
    _cue('▮ GRIFFITH — THE CLEANER — IS HERE', 'alert');
  });
  socket.on('suitUnlocked', ({name}) => {
    _cue('✦ ' + (name || 'IMMACULATE SUIT') + ' UNLOCKED', 'alert');
    _saveLook({bodyType:'griffith_m'}); _applyLookLocal({bodyType:'griffith_m'});
  });
  socket.on('counterDeployed', ({x, y}) => {
    effects.push({ x, y, t:0.7, tMax:0.7, r:38, type:'shield', color:'#e03a30' });
    _cue('▮ THE COUNTER CAME FOR GRIFFITH', 'alert');
  });
  socket.on('slowed', () => {
    const me = snapshot.players?.find(p => p.id === myId);
    if (me) effects.push({ x: me.x, y: me.y, t:0.4, tMax:0.4, r:22, type:'shield', color:'#8cd8ff' });
  });
  socket.on('swing', _onSwing);
  socket.on('pkKill', _onPkKill);
  socket.on('playerJoined', ({name}) => _elog(`${name} joined`));
  socket.on('playerLeft', ({name}) => _elog(`${name} left`));
  socket.on('vaultBreach', d => _pkFeed(`💥 ${d.newOwnerName || 'no one'} claims the VAULT (${d.killerName})`, true));
  socket.on('shopResult', d => _onShopResult(d));
  socket.on('queueBlocked', d => _pkFeed(`⚠ ${d?.msg || 'cannot queue right now'}`, false));
  socket.on('pkFeed', d => _pkFeed(d.text, d.big));
  socket.on('pkEvent', d => {
    if (d.state === 'start') _pkFeed(`⚔ PK ARENA EVENT — top squad wins ${d.prize}⌬ each!`, true);
    else if (d.state === 'end' && d.winnerSquad) _pkFeed(`🏆 ${d.winnerSquad} took the PK Arena (${d.kills} kills)`, true);
  });
  socket.on('wagerStart', d => {
    const me = snapshot.players.find(p => p.id === myId);
    _wagerHud = {sparKey:d.sparKey, ante:d.ante, pot:d.pot, rounds:{}, target:2};
    if (me && me.matchKey === d.sparKey) _pkFeed(`⌬ WAGER ON — ${d.ante} staked · pot ${d.pot}⌬ · best of 3`, true);
  });
  socket.on('roundEnd', d => {
    if (_wagerHud && _wagerHud.sparKey === d.sparKey) { _wagerHud.rounds = d.rounds; _wagerHud.target = d.target; }
    const me = snapshot.players.find(p => p.id === myId);
    if (!me || me.matchKey !== d.sparKey) return;
    const fs = (roomInfo.matches[d.sparKey]?.fighters) || [];
    const a = fs[0]?.id, b = fs[1]?.id;
    const sa = d.rounds[a] || 0, sb = d.rounds[b] || 0;
    const wonRound = d.winnerId === myId;
    _cue(`ROUND ${d.roundNum} ${wonRound ? 'WON' : 'LOST'} · ${sa}–${sb}`, wonRound ? 'good' : 'warn');
  });
  socket.on('equipped', d => _renderShop());
  socket.on('squadResult', d => _onSquadResult(d));
  socket.on('squadList', d => _onSquadList(d));
  socket.on('squadInvite', d => _onSquadInvite(d));
  socket.on('jobResult', d => _onJobResult(d));
  socket.on('tradeResult', d => _onTradeResult(d));
  socket.on('teleported', d => { _elog(`✦ teleported to ${d.zone}`); });
}

// ─── Match HUD ─────────────────────────────────────────────
function _updatePkEventHud(ev) {
  const el = document.getElementById('pk-event-hud');
  if (el) el.style.display = 'none';   // popup removed per design
}
function _updateMatchHud() {
  const mh = document.getElementById('match-hud');
  const me = snapshot.players.find(p => p.id === myId);
  // Spar view toggle removed — focus is automatic, zoom flows through. Keep the button hidden
  // and reset the user zoom to default when leaving a spar.
  const svt = document.getElementById('spar-view-toggle');
  if (svt) svt.style.display = 'none';
  {
    const inSpar = !!(me && ((me.role === 'fighter' && me.matchKey) || me.spectatingSpar));
    // Snap back to the auto-fit view whenever you ENTER or LEAVE a spar, so a stale overworld
    // zoom can't crop the arena (this is what broke auto-focus on mobile).
    if (inSpar !== _lastInSpar) { userZoom = 1.0; targetUserZoom = 1.0; }
    _lastInSpar = inSpar;
  }
  if (!me || !me.matchKey) { mh.style.display = 'none'; return; }
  const m = roomInfo.matches[me.matchKey]; if (!m || m.state !== 'fighting') { mh.style.display = 'none'; return; }
  mh.style.display = "none"; return;   // fixed timer removed — the arena board shows the live clock
  let title = C.SPAR_ROOMS[me.matchKey].label;
  // Best-of-3 / wager: show round score + pot
  const room = C.SPAR_ROOMS[me.matchKey];
  if (room && room.bestOf > 1 && _wagerHud && _wagerHud.sparKey === me.matchKey) {
    const fs0 = m.fighters;
    const sa = _wagerHud.rounds[fs0[0]?.id] || 0, sb = _wagerHud.rounds[fs0[1]?.id] || 0;
    title = `BO3  ${sa}–${sb}` + (room.wager ? `  ·  pot ${_wagerHud.pot}⌬` : '  · practice');
  }
  document.getElementById('match-title').textContent = title;
  const fs = m.fighters;
  if (me.matchKey === 'twos') {
    const a1 = snapshot.players.find(p => p.id === fs[0]?.id), a2 = snapshot.players.find(p => p.id === fs[1]?.id);
    const b1 = snapshot.players.find(p => p.id === fs[2]?.id), b2 = snapshot.players.find(p => p.id === fs[3]?.id);
    const ahp = ((a1?.hp||0) + (a2?.hp||0)), bhp = ((b1?.hp||0) + (b2?.hp||0));
    const amx = ((a1?.maxHP||1) + (a2?.maxHP||1)), bmx = ((b1?.maxHP||1) + (b2?.maxHP||1));
    document.getElementById('mh-na').textContent = `${fs[0]?.name||'?'}+${fs[1]?.name||'?'}`;
    document.getElementById('mh-nb').textContent = `${fs[2]?.name||'?'}+${fs[3]?.name||'?'}`;
    document.getElementById('mh-fa').style.width = (ahp/amx*100)+'%';
    document.getElementById('mh-fb').style.width = (bhp/bmx*100)+'%';
  } else {
    const a = snapshot.players.find(p => p.id === fs[0]?.id), b = snapshot.players.find(p => p.id === fs[1]?.id);
    document.getElementById('mh-na').textContent = a?.name || '?';
    document.getElementById('mh-nb').textContent = b?.name || '?';
    document.getElementById('mh-fa').style.width = ((a?.hp||0)/(a?.maxHP||1)*100)+'%';
    document.getElementById('mh-fb').style.width = ((b?.hp||0)/(b?.maxHP||1)*100)+'%';
  }
  const t = document.getElementById('mh-timer');
  t.textContent = m.matchTimer + 's';
  t.classList.toggle('danger', m.matchTimer < 15);
}

function _onMatchState(d) {
  const me = snapshot.players.find(p => p.id === myId);
  if (!me || me.matchKey !== d.sparKey) return;
  if (d.state === 'countdown' && d.val) {
    _showCountdown(d.val);
  } else if (d.state === 'fighting') {
    _showCountdown('FIGHT', true);
  } else if (d.state === 'roundbreak') {
    _cue('ROUND ' + (d.roundNum || '') + ' — RESET', 'info');
  }
}
let _wagerHud = null;
function _showRoundBanner(text, good) {
  let el = document.getElementById('round-banner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'round-banner';
    el.style.cssText = 'position:fixed;top:22%;left:50%;transform:translateX(-50%);z-index:118;font:bold 12px "Courier New";letter-spacing:.22em;pointer-events:none;background:rgba(8,8,11,.86);border:1px solid #26262c;border-left:2px solid #e03a30;padding:8px 16px;border-radius:1px;white-space:nowrap';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.color = good ? '#d8dce4' : '#e08080';
  el.style.borderLeftColor = good ? '#e03a30' : '#5a2424';
  el.style.opacity = '1';
  clearTimeout(el._t);
  el.style.transition = 'none';
  requestAnimationFrame(() => { el.style.transition = 'opacity 0.5s'; });
  el._t = setTimeout(() => { el.style.opacity = '0'; }, 1500);
}
function _showCountdown(val, isGo) {
  let el = document.getElementById('spar-countdown');
  if (!el) {
    el = document.createElement('div');
    el.id = 'spar-countdown';
    el.style.cssText = 'position:fixed;top:42%;left:50%;transform:translate(-50%,-50%);z-index:120;font:bold 88px Courier New;color:#e8e8e8;text-shadow:0 0 24px rgba(224,58,48,0.7),0 0 4px #000;pointer-events:none;letter-spacing:.05em';
    document.body.appendChild(el);
  }
  el.textContent = val;
  el.style.color = isGo ? '#80ffa0' : '#e8e8e8';
  el.style.opacity = '1';
  el.style.transform = 'translate(-50%,-50%) scale(1.25)';
  // pop animation
  requestAnimationFrame(() => {
    el.style.transition = 'transform 0.18s ease-out, opacity 0.5s';
    el.style.transform = 'translate(-50%,-50%) scale(1)';
  });
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.transition = 'opacity 0.4s'; el.style.opacity = '0'; }, isGo ? 600 : 850);
}
function _onMatchResult(d) {
  const me = snapshot.players.find(p => p.id === myId);
  if (!me || me.matchKey !== d.sparKey) return;
  const iWon = d.winners?.includes(myId);
  let reward = '';
  if (d.practice) reward = ' · practice';
  else if (d.wager) reward = iWon ? ` · +${d.pot || 0} ⌬` : ` · −${C.WAGER.ante} ⌬`;
  else if (iWon) reward = ' · +500 ⌬';
  _cue((iWon ? '★ SPAR WON' : '✕ SPAR LOST') + reward, iWon ? 'good' : 'warn');
  _wagerHud = null;
}

// ─── HUD updates from snapshot ─────────────────────────────
function _ensureCoinChip() {
  let mc = document.getElementById('m-coins');
  if (!mc) {
    mc = document.createElement('div');
    mc.id = 'm-coins';
    // Sits under the shop panel's own top edge; respects the notch.
    mc.style.cssText = 'position:fixed;top:max(6px,env(safe-area-inset-top));right:max(8px,env(safe-area-inset-right));z-index:61;'
      + 'font:bold 9px "Courier New";letter-spacing:.1em;color:#e0a040;background:rgba(8,8,11,.94);'
      + 'border:1px solid #26262c;border-left:2px solid #e0a040;border-radius:1px;padding:5px 10px;pointer-events:none;display:none';
    document.body.appendChild(mc);
  }
  return mc;
}
function _updateHudFromSnap() {
  // Mini-map render (every snapshot)
  _renderMiniMap();
  const me = snapshot.players.find(p => p.id === myId); if (!me) return;
  // Rank chip (top-left id block)
  const rk = C.rankFor ? C.rankFor(me.xp || 0) : null;
  const rankEl = document.getElementById('tb-rank');
  if (rankEl && rk && rankEl._lastXp !== me.xp) {
    rankEl._lastXp = me.xp;
    rankEl.innerHTML = `<span style="color:${rk.color}">◈ ${rk.name}</span>` +
      (rk.next ? ` <span style="opacity:.5">${Math.round(rk.progress*100)}%→${rk.next.name}</span>` : '');
  }
  const coinEl = document.getElementById('tb-coins');
  // Only write to DOM when value changed (avoid forced reflow every frame)
  if (coinEl._lastCoins !== me.coins) {
    coinEl.textContent = me.coins;
    coinEl._lastCoins = me.coins;
    if (isMobile) {
      const mc = _ensureCoinChip();
      mc.textContent = me.coins + ' ⌬';
    }
  }
  // Coin chip only shows while the shop is open — no permanent float in the corner.
  if (isMobile) {
    const mc = document.getElementById('m-coins');
    if (mc) {
      const shopOpen = document.getElementById('shop-panel')?.style.display === 'flex';
      const want = shopOpen ? 'block' : 'none';
      if (mc.style.display !== want) mc.style.display = want;
    }
  }
  // Sound triggers (detect state transitions)
  if (_prevAmmo !== null && me.ammo < _prevAmmo) {
    const w = C.WEAPONS[me.weapon];
    if (w && w.type === 'melee') _playMelee(); else _playShot();
  }
  if (_prevHp !== null && me.hp < _prevHp && me.alive) _playHit();
  if (_prevAlive === true && !me.alive) _playDeath();
  if (_prevCoins !== null && me.coins > _prevCoins) _playCoin();
  _prevAmmo = me.ammo; _prevHp = me.hp; _prevCoins = me.coins; _prevAlive = me.alive;
  const sq = document.getElementById('tb-squad');
  if (me.squadName) { sq.style.display = ''; sq.textContent = '◆ ' + me.squadName; } else sq.style.display = 'none';
  // Local safe-zone detection for HUD label
  const C_ = C;
  const isInSafe = (() => {
    const sz = C_.LOBBY.SAFE_ZONE;
    if (sz && me.x >= sz.x && me.x <= sz.x + sz.w && me.y >= sz.y && me.y <= sz.y + sz.h) return true;
    if (C_.TRADE_ROOM?.SAFE && me.x >= C_.TRADE_ROOM.x && me.x <= C_.TRADE_ROOM.x + C_.TRADE_ROOM.w
        && me.y >= C_.TRADE_ROOM.y && me.y <= C_.TRADE_ROOM.y + C_.TRADE_ROOM.h) return true;
    if (C_.UPPER_LOUNGE?.SAFE && me.x >= C_.UPPER_LOUNGE.x && me.x <= C_.UPPER_LOUNGE.x + C_.UPPER_LOUNGE.w
        && me.y >= C_.UPPER_LOUNGE.y && me.y <= C_.UPPER_LOUNGE.y + C_.UPPER_LOUNGE.h) return true;
    return false;
  })();
  const zlabels = {lobby:isInSafe?'◇ SAFE ZONE':'⚠ KILLZONE', spar:'SPAR', pk:'PK ZONE', vault:'VAULT ZONE', upper:'★ SKY LOUNGE', trade:'■ TRADE ROOM'};
  const zoneEl = document.getElementById('tb-zone');
  const _zoneKey = me.zone || 'lobby';
  {
    zoneEl.textContent = me.raceMode ? '〰 RACING' : (zlabels[_zoneKey] || String(_zoneKey).toUpperCase());
    zoneEl.style.color = (_zoneKey === 'lobby' && !isInSafe && !me.matchKey) ? '#e08060' : (isInSafe ? '#80c0a0' : '');
  }

  // Jetpack fuel HUD
  const jpEl = document.getElementById('jetpack-fuel');
  const jpFill = document.getElementById('jp-fill');
  if (jpEl && jpFill) {
    const f = (me.jetpackFuel ?? 1.0);
    // Show only when fuel < 100% or when active (i.e., when meaningful)
    if (f < 0.999 || me.jetpackOn) {
      jpEl.style.display = 'flex';
      jpFill.style.width = (f * 100) + '%';
      jpFill.classList.toggle('low', f < 0.4 && !me.jetpackOn);
      jpFill.classList.toggle('empty', f < 0.05);
    } else jpEl.style.display = 'none';
  }
  const vh = document.getElementById('vault-hud');
  if (vh) vh.style.display = 'none';   // vault HP + owner now shown in-world on the bullseye

  const fh = document.getElementById('fighter-hud');
  if (me.role === 'fighter' || me.zone === 'pk' || me.zone === 'vault') {
    fh.style.display = 'flex';
    document.getElementById('fh-hpfill').style.width = (me.hp / me.maxHP * 100) + '%';
    document.getElementById('fh-hpnum').textContent = Math.ceil(me.hp);
    const wd = C.WEAPONS[me.weapon];
    document.getElementById('fh-weapon').textContent = wd?.name || '—';
    document.getElementById('fh-ammo').textContent = wd?.magazine ? `${me.ammo}/${wd.magazine}` : 'melee';
    document.getElementById('fh-streak').textContent = '✦ ' + me.streak;
    document.getElementById('fh-streak').style.display = me.streak ? 'inline' : 'none';
  } else fh.style.display = 'none';

  _updateWeaponSel(me);
  _checkZonePrompt(me);
  _checkNpcProximity(me);
  _updateMatchHud();
  _refreshProfileIfMine(me);
  _updateJobUI(me);
}

// ─── Weapon selector ───────────────────────────────────────
// Weapons hidden from quick-access menus (still equippable via keyboard 1-9)
const HIDDEN_WEAPONS = new Set([]);

function _updateWeaponSel(me) {
  const ws = document.getElementById('weapon-selector');
  const key = me.weapon + '|' + (me.hover ? 1 : 0);
  if (ws.dataset.weapon === key) return;
  ws.dataset.weapon = key;
  ws.innerHTML = '';
  // Toggle button at top — collapsed shows only current weapon name
  const curName = (C.WEAPONS[me.weapon] && C.WEAPONS[me.weapon].name) || 'Weapons';
  const toggle = document.createElement('div');
  toggle.id = 'ws-toggle';
  const isCollapsed = ws.classList.contains('collapsed') || !ws.dataset.expanded;
  toggle.innerHTML = `<span>▸ ${curName}</span><span style="opacity:0.6">${isCollapsed ? '▲' : '▼'}</span>`;
  toggle.onclick = () => {
    ws.classList.toggle('collapsed');
    ws.dataset.expanded = ws.classList.contains('collapsed') ? '' : '1';
    ws.dataset.weapon = ''; // force re-render to flip arrow
    _updateWeaponSel(me);
  };
  ws.appendChild(toggle);
  C.WEAPON_ORDER.forEach((id, i) => {
    if (HIDDEN_WEAPONS.has(id)) return;
    const w = C.WEAPONS[id];
    const b = document.createElement('div');
    b.className = 'ws-btn' + (me.weapon === id ? ' active' : '');
    b.innerHTML = `<span class="key">${i+1}</span>${w.name}`;
    b.onclick = () => { inp.weapon = id; };
    ws.appendChild(b);
  });
  // Owned special guns (Spar Shop) — appended after the base roster
  (C.SHOP_GUNS || []).forEach(id => {
    if (!_ownedCache.includes('gun_' + id)) return;
    const w = C.WEAPONS[id]; if (!w) return;
    const b = document.createElement('div');
    b.className = 'ws-btn' + (me.weapon === id ? ' active' : '');
    b.innerHTML = `<span class="key">★</span>${w.name}`;
    b.onclick = () => { inp.weapon = id; };
    ws.appendChild(b);
  });
  // Quad hover-vehicle — a VEHICLE control, not a weapon (won't change your gun)
  const q = document.createElement('div');
  q.className = 'ws-btn ws-vehicle' + (me.hover ? ' active' : '');
  q.innerHTML = `<span class="key">T</span>⬢ QUAD`;
  q.onclick = () => { socket.emit('toggleHover'); };
  ws.appendChild(q);
  // Collapsed by default until user expands once
  if (!ws.dataset.expanded) ws.classList.add('collapsed');
}

// ─── Zone & NPC prompts ────────────────────────────────────
function _checkZonePrompt(me) {
  // In spar fight, hide non-essentials (dash/jet/menu) — keep weapon, grab, dpads
  const inSparFight = me.role === 'fighter' && !!me.matchKey;
  const hide = (id, h) => { const e = document.getElementById(id); if (e) e.style.display = h ? 'none' : ''; };
  hide('m-jet',  inSparFight);
  hide('m-menu', inSparFight);
  hide('m-chat', inSparFight);
  hide('m-grab', inSparFight);
  const zp = document.getElementById('zone-prompt');
  // Near water race queue?
  let nearSpar = null;
  for (const k in C.SPAR_ROOMS) {
    const r = C.SPAR_ROOMS[k];
    const qm = r.queueMarker; if (!qm) continue;
    if (Math.hypot(me.x - qm.x, me.y - qm.y) < 112) { nearSpar = k; break; }
  }
  if (nearSpar && (me.zone === 'lobby' || (C.SPAR_ROOMS[nearSpar] && C.SPAR_ROOMS[nearSpar].botOnly)) && !me.matchKey) {
    const room = C.SPAR_ROOMS[nearSpar];
    zp.style.display = 'flex';
    const botOnly = !!room.botOnly;
    const m = roomInfo.matches[nearSpar];
    const inQ = m?.queue.some(q => q.id === myId);
    document.getElementById('zp-label').textContent = (room.showdown ? '⚡ ' : '') + room.name.toUpperCase() + (botOnly ? (room.pong ? ' · PING-PONG' : ' · CHALLENGE') : (room.showdown ? ' · 2000⌬' : (room.wager ? ' · BO3' : ' SPAR')));
    if (botOnly) {
      document.getElementById('zp-sub').textContent = room.pong
        ? `first to 3 · queue a player or play the bot · ${m?.queue.length||0} queued`
        : `1v1 · 200HP · queue a player or challenge Cas · ${m?.queue.length||0} queued`;
    } else if (room.showdown) {
      document.getElementById('zp-sub').textContent = `${m?.fighters.length||0} fighting · ${m?.queue.length||0} queued · last alive wins`;
    } else if (room.wager) {
      document.getElementById('zp-sub').textContent = `stake ${C.WAGER.ante}⌬ · best of 3 · winner takes ${C.WAGER.ante*2}⌬ · ${m?.queue.length||0} queued`;
    } else {
      document.getElementById('zp-sub').textContent = `${m?.fighters.length||0} fighting · ${m?.queue.length||0} in queue`;
    }
    const btn = document.getElementById('zp-btn');
    const mounted = !!me.vehicleId;
    btn.textContent = inQ ? 'LEAVE QUEUE (F)' : (mounted ? 'PARK & QUEUE (F)' : 'QUEUE UP (F)');
    btn.classList.toggle('inq', !!inQ);
    btn.dataset.spar = nearSpar; btn.dataset.inq = inQ ? '1' : '';
    btn.style.display = '';
    const botBtn = document.getElementById('zp-bot-btn');
    const multi = (nearSpar === 'twos' || nearSpar === 'arena' || room.showdown);
    botBtn.textContent = botOnly ? (room.pong ? '▸ PLAY BOT (G)' : '⚔ CHALLENGE CAS (G)') : (multi ? 'VS BOTS (G)' : 'VS BOT (G)');
    botBtn.style.display = (m?.state !== 'idle' || inQ) ? 'none' : '';
    botBtn.dataset.spar = nearSpar;
    // START — you're queued in a multi-arena that isn't full: launch now, bots fill the rest.
    const startBtn = document.getElementById('zp-start');
    const target = room.showdown ? 5 : 4;
    const qlen = m?.queue?.length || 0;
    if (multi && inQ && m?.state === 'idle' && qlen >= 1 && qlen < target) {
      startBtn.style.display = '';
      startBtn.textContent = `▶ START ${qlen}/${target} — bots fill`;
      startBtn.dataset.spar = nearSpar;
    } else startBtn.style.display = 'none';
  } else zp.style.display = 'none';
}
function sparStart() {
  const k = document.getElementById('zp-start').dataset.spar; if (!k) return;
  socket.emit('sparStart', {sparKey:k});
}
window.sparStart = sparStart;
function toggleQueue() {
  const btn = document.getElementById('zp-btn');
  if (btn.dataset.race) {
    if (btn.dataset.inq) socket.emit('leaveRaceQueue');
    else socket.emit('joinRaceQueue');
    return;
  }
  const k = btn.dataset.spar; if (!k) return;
  if (btn.dataset.inq) socket.emit('leaveQueue', {sparKey:k});
  else socket.emit('joinQueue', {sparKey:k});
}
window.toggleQueue = toggleQueue;
function vsBot() {
  const k = document.getElementById('zp-bot-btn').dataset.spar; if (!k) return;
  socket.emit('joinQueueBot', {sparKey:k, difficulty:'medium'});
}
window.vsBot = vsBot;
function doUnstick() {
  if (socket) socket.emit('unstickMe');
}
window.doUnstick = doUnstick;

function _checkNpcProximity(me) {
  const np = document.getElementById('npc-prompt');
  if (me.zone === 'trade') {
    // Any of the trade NPCs in the room
    const trs = C.TRADE_ROOM?.TRADE_NPCS || [];
    for (const t of trs) {
      if (Math.hypot(me.x - t.x, me.y - t.y) < 44) {
        np.style.display = 'flex';
        document.getElementById('npc-label').textContent = 'TRADE TABLE';
        document.getElementById('npc-sub').textContent = 'press F to open';
        const action = () => openTrade();
        document.getElementById('npc-btn').onclick = action;
        lastNpcType = {action};
        return;
      }
    }
    np.style.display = 'none'; lastNpcType = null; return;
  }
  if (me.zone !== 'lobby' && me.zone !== 'upper' && me.zone !== 'trade') { np.style.display = 'none'; lastNpcType = null; return; }
  const _stationAct = {
    tour:      () => _openTour(),
    shop:      () => toggleShop(),
    arsenal:   () => _openGunPanel(),
    contracts: () => _openQuests(),
    wardrobe:  () => openProfile(myId),
    supply:    () => _openEarnPanel(),
    squad:     () => toggleSquad(),
    register:  () => openRegister(),
  };
  const npcs = [];
  // Function statues — each an interaction point (walk up + F).
  for (const st of (C.LOBBY.STATIONS || [])) {
    if (st.role === 'register' && !isGuest) continue;
    const act = _stationAct[st.role]; if (!act) continue;
    npcs.push({ pos:{x:st.x, y:st.y + 18}, label:st.name, action:act, proxR:44 });
  }
  // Twin leaderboards by the door — inspect the roster.
  for (const b of (C.LOBBY.LEADERBOARDS || [])) {
    npcs.push({ pos:{x:b.x + b.w/2, y:b.y + b.h + 8}, label:'▮ ' + b.title, action:() => openProfile(myId), proxR:46 });
  }
  // Spar Shop building entrance (top-right, beside the Grand spar)
  if (C.SPAR_SHOP) {
    const d = C.SPAR_SHOP.door;
    npcs.push({ pos:{x:d.x + d.w/2, y:C.SPAR_SHOP.y + C.SPAR_SHOP.h - 2}, label:'▣ SPAR SHOP', action:() => toggleShop(), proxR:54 });
  }
  // Chess table proximity
  if (C.LOBBY.CHESS_TABLE) {
    const ct = C.LOBBY.CHESS_TABLE;
    npcs.push({ pos:{x:ct.x + ct.w/2, y:ct.y + ct.h/2}, label:'♛ CHESS BOARD', action:() => toggleChess(), proxR:64 });
  }
  if (C.LOBBY.CHESS_TABLE_SPAWN) {
    const ct = C.LOBBY.CHESS_TABLE_SPAWN;
    npcs.push({ pos:{x:ct.x + ct.w/2, y:ct.y + ct.h/2}, label:'♛ CHESS BOARD', action:() => toggleChess(), proxR:64 });
  }
  let near = null;
  for (const n of npcs) {
    const r = n.proxR || 50;
    if (n.pos && Math.hypot(me.x - n.pos.x, me.y - n.pos.y) < r) { near = n; break; }
  }
  if (near) {
    np.style.display = 'flex';
    document.getElementById('npc-label').textContent = near.label;
    document.getElementById('npc-sub').textContent = 'press F to interact';
    document.getElementById('npc-btn').onclick = near.action;
    lastNpcType = near;
  } else { np.style.display = 'none'; lastNpcType = null; }
}
function _nearBoardableTrain(me) {
  const T = C.TRAIN; if (!T || !_trainCache || !me) return false;
  for (const tr of _trainCache) if (tr.state === 'dwell' && Math.hypot(me.x - tr.x, me.y - tr.y) <= T.boardR) return true;
  return false;
}
function tryInteractNPC() {
  const me = snapshot.players.find(p => p.id === myId);
  if (me && me.onTrain) { socket.emit('trainExit'); return; }
  if (_nearBoardableTrain(me)) { socket.emit('trainBoard'); return; }
  if (lastNpcType) lastNpcType.action();
  else if (document.getElementById('zone-prompt').style.display === 'flex') toggleQueue();
}
window.tryInteractNPC = tryInteractNPC;

// ─── Camera ────────────────────────────────────────────────
function _updateCamera(me) {
  let focusX, focusY, targetScale;
  // Determine focus + scale
  const sparKey = (me.role === 'fighter' && me.matchKey) ? me.matchKey
                : me.spectatingSpar ? me.spectatingSpar
                : null;
  if (sparKey && C.SPAR_ROOMS[sparKey]) {
    const r = C.SPAR_ROOMS[sparKey];
    _focusRoom = r;
    // AUTO-FOCUS: always fit the whole spar room in view, on every device. Big arenas
    // (Showdown, Grand) simply zoom out further rather than being cropped — the whole fight
    // stays on screen. userZoom then scales from that fitted baseline.
    const padding = 0.94;
    const scaleX = (canvas.width * padding) / r.w;
    const scaleY = (canvas.height * padding) / r.h;
    const fitScale = Math.min(Math.min(scaleX, scaleY), 2.6);   // no floor — never crop
    targetScale = Math.max(0.28, Math.min(fitScale * userZoom, 3.2));
    // Centred on the arena. Only a FIGHTER who has deliberately zoomed past the fit follows
    // themselves; spectators are always locked to the arena centre.
    const amFighter = me.role === 'fighter' && me.matchKey === sparKey;
    if (amFighter && userZoom > 1.05) { focusX = me.x; focusY = me.y; }
    else { focusX = r.x + r.w/2; focusY = r.y + r.h/2; }
    cam.focus = true;
  } else {
    // Free view: follow the player with user pinch-zoom (works in spar too when toggled on)
    focusX = (_localPX !== null) ? _localPX : me.x;
    focusY = (_localPY !== null) ? _localPY : me.y;
    targetScale = (isMobile ? 0.82 : 1.0) * userZoom;
    targetScale = Math.max(0.30, Math.min(targetScale, 2.6));
    cam.focus = false;
    _focusRoom = null;
  }
  // Target camera top-left so the focus point is centered
  const vw = canvas.width / targetScale;
  const vh = canvas.height / targetScale;
  cam.tx = focusX - vw / 2;
  cam.ty = focusY - vh / 2;
  cam.tScale = targetScale;
  // Smooth user zoom interp
  userZoom += (targetUserZoom - userZoom) * 0.22;
  // Smooth interp
  const lerp = cam.focus ? 0.10 : 0.18;
  cam.scale += (cam.tScale - cam.scale) * lerp;
  cam.x += (cam.tx - cam.x) * lerp;
  cam.y += (cam.ty - cam.y) * lerp;
  // Clamp camera to the world — but never while auto-focused on a spar, or the clamp would
  // shove the arena off-centre when the fitted view is wider than the room.
  if (!cam.focus) {
    const vw2 = canvas.width / cam.scale, vh2 = canvas.height / cam.scale;
    cam.x = Math.max(0, Math.min(Math.max(0, C.WORLD.W - vw2), cam.x));
    cam.y = Math.max(0, Math.min(Math.max(0, C.WORLD.H - vh2), cam.y));
  }
}
function worldToScreen(x, y) { return {x:x - cam.x, y:y - cam.y}; }
// Shade a hex color lighter (amt>0) or darker (amt<0), amt in -1..1. Cached per color+amt.
const _shadeCache = {};
function _shade(hex, amt) {
  const key = hex + '|' + amt;
  if (_shadeCache[key]) return _shadeCache[key];
  let h = hex.replace('#','');
  if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
  let r = parseInt(h.slice(0,2),16), g = parseInt(h.slice(2,4),16), b = parseInt(h.slice(4,6),16);
  if (amt >= 0) { r += (255-r)*amt; g += (255-g)*amt; b += (255-b)*amt; }
  else { r *= (1+amt); g *= (1+amt); b *= (1+amt); }
  const out = `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
  _shadeCache[key] = out;
  return out;
}
// ─── GLOBAL LIGHTING MODEL ────────────────────────────────────
// One light source, top-left. Everything shadows to the bottom-right consistently.
// This is what makes the scene read as "lit" instead of "drawn".
const LIGHT = { dx: 0.55, dy: 0.78 }; // direction shadows fall (toward bottom-right)
// Spill colored light onto the floor beneath an emitter (radial glow pool).
function _lightSpill(sx, sy, radius, color, intensity) {
  const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, radius);
  const a = Math.round((intensity != null ? intensity : 0.3) * 255).toString(16).padStart(2,'0');
  g.addColorStop(0, color + a);
  g.addColorStop(1, color + '00');
  ctx.fillStyle = g;
  ctx.fillRect(sx - radius, sy - radius, radius * 2, radius * 2);
}
// Viewport culling — true if world point/rect intersects camera view (with padding for sprite extent)
function _visible(wx, wy, pad) {
  pad = pad || 40;
  const viewW = canvas.width / cam.scale, viewH = canvas.height / cam.scale;
  return wx + pad >= cam.x && wx - pad <= cam.x + viewW && wy + pad >= cam.y && wy - pad <= cam.y + viewH;
}
function _visibleRect(wx, wy, ww, wh, pad) {
  pad = pad || 20;
  const viewW = canvas.width / cam.scale, viewH = canvas.height / cam.scale;
  return wx + ww + pad >= cam.x && wx - pad <= cam.x + viewW && wy + wh + pad >= cam.y && wy - pad <= cam.y + viewH;
}
function screenToWorld(x, y) { return {x:x / cam.scale + cam.x, y:y / cam.scale + cam.y}; }

// ─── Drawing helpers ───────────────────────────────────────

// ─── Tile pattern cache (per-zone) ────────────────────────
const TILE = 28;
const _patternCache = {};
function _makeTilePattern(baseHex, lineHex, accentHex, speckHex, seed=1) {
  const oc = document.createElement('canvas');
  oc.width = TILE; oc.height = TILE;
  const c = oc.getContext('2d');
  c.fillStyle = baseHex; c.fillRect(0,0,TILE,TILE);
  // grid lines
  c.fillStyle = lineHex;
  c.fillRect(0,0,TILE,1);
  c.fillRect(0,0,1,TILE);
  // inner highlight (top-left lighter)
  c.fillStyle = accentHex;
  c.fillRect(1,1,2,1); c.fillRect(1,1,1,2);
  // bottom-right shadow speck
  c.fillStyle = speckHex;
  c.fillRect(TILE-3, TILE-3, 2, 2);
  // pseudo-random polish (deterministic per pattern)
  const s = seed * 9301 + 49297;
  const px = (s % 13) + 6;
  const py = ((s >> 3) % 13) + 6;
  c.fillStyle = accentHex;
  c.fillRect(px, py, 1, 1);
  return ctx.createPattern(oc, 'repeat');
}
function _getPattern(zoneKey) {
  if (_patternCache[zoneKey]) return _patternCache[zoneKey];
  let p;
  switch(zoneKey) {
    case 'lobby':   p = _makeTilePattern('#1c1c20','#101013','#30303a','#0d0d0f', 1); break;
    case 'spar':    p = _makeTilePattern('#1a1a1e','#0f0f12','#2e2e36','#0c0c0e', 2); break;
    case 'pk':      p = _makeTilePattern('#1b1b20','#101014','#30303a','#0d0d10', 3); break;
    case 'vault':   p = _makeTilePattern('#1b1b20','#101014','#30303a','#0d0d10', 3); break;
    case 'upper':   p = _makeTilePattern('#1d1b1b','#111010','#332f2f','#0e0d0d', 5); break;
    case 'arena':   p = _makeTilePattern('#1c1c21','#101014','#34343e','#0d0d10', 6); break;
    case 'trade':   p = _makeTilePattern('#1a1a1e','#0f0f12','#2e2e36','#0c0c0e', 7); break;
    default:        p = _makeTilePattern('#1a1a1d','#0f0f11','#2e2e34','#0c0c0e', 99);
  }
  _patternCache[zoneKey] = p;
  return p;
}

function _drawFloor(rect, zoneKey) {
  const a = worldToScreen(rect.x, rect.y);
  ctx.save();
  // align pattern to world coords so it doesn't slide under camera
  ctx.translate(a.x - (rect.x % TILE), a.y - (rect.y % TILE));
  ctx.fillStyle = _getPattern(zoneKey);
  ctx.fillRect(rect.x % TILE, rect.y % TILE, rect.w, rect.h);
  ctx.restore();
  // soft inner vignette (depth)
  const grd = ctx.createLinearGradient(a.x, a.y, a.x, a.y + rect.h);
  grd.addColorStop(0, 'rgba(0,0,0,0.16)');
  grd.addColorStop(0.15, 'rgba(0,0,0,0)');
  grd.addColorStop(0.85, 'rgba(0,0,0,0)');
  grd.addColorStop(1, 'rgba(0,0,0,0.16)');
  ctx.fillStyle = grd;
  ctx.fillRect(a.x, a.y, rect.w, rect.h);
}

function _drawWalls(walls) {
  // shadow pass
  ctx.fillStyle = 'rgba(0,0,0,0.7)';
  for (const w of walls) {
    if (w.vault) continue;   // vault tower drawn by its own renderer
    if (!_visibleRect(w.x, w.y, w.w, w.h, 12)) continue;   // cull off-screen
    const a = worldToScreen(w.x, w.y);
    ctx.fillRect(a.x + 3, a.y + 5, w.w, w.h);
  }
  // body pass (solid; gradient replaced with cheap 3-layer fill — visually identical, ~3x faster)
  for (const w of walls) {
    if (w.vault) continue;
    if (!_visibleRect(w.x, w.y, w.w, w.h, 12)) continue;   // cull off-screen
    const a = worldToScreen(w.x, w.y);
    ctx.fillStyle = '#181818';
    ctx.fillRect(a.x, a.y, w.w, w.h);
    ctx.fillStyle = '#2a2a2a';
    ctx.fillRect(a.x, a.y, w.w, Math.max(2, w.h * 0.25));
    ctx.fillStyle = '#080808';
    ctx.fillRect(a.x, a.y + w.h - Math.max(2, w.h * 0.2), w.w, Math.max(2, w.h * 0.2));
    // brutalist top edge — sharp highlight
    ctx.fillStyle = '#4a4a4a';
    ctx.fillRect(a.x, a.y, w.w, 1);
    // bottom dark edge
    ctx.fillStyle = '#000';
    ctx.fillRect(a.x, a.y + w.h - 1, w.w, 1);
    // occasional red rust streak (deterministic per wall)
    if ((w.x + w.y) % 137 === 0 && w.w > 30) {
      ctx.fillStyle = 'rgba(160,40,40,0.4)';
      ctx.fillRect(a.x + (w.w/3 | 0), a.y, 1, w.h);
    }
  }
}

function _drawNeon(n) {
  const a = worldToScreen(n.x, n.y);
  ctx.save();
  // glow pool on floor beneath
  const pool = ctx.createRadialGradient(a.x, a.y + 10, 0, a.x, a.y + 10, 60);
  pool.addColorStop(0, n.color + '40');
  pool.addColorStop(1, n.color + '00');
  ctx.fillStyle = pool;
  ctx.fillRect(a.x - 70, a.y - 10, 140, 80);
  // text
  ctx.font = `bold ${n.size||12}px Courier New`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = n.color; ctx.shadowBlur = 18;
  ctx.fillStyle = n.color;
  ctx.fillText(n.text, a.x, a.y);
  // sharper inner
  ctx.shadowBlur = 4;
  ctx.fillStyle = '#fff';
  ctx.globalAlpha = 0.6;
  ctx.fillText(n.text, a.x, a.y);
  ctx.restore();
}

function _drawWindows(arr) {
  for (const w of arr) {
    const a = worldToScreen(w.x, w.y);
    // frame
    ctx.fillStyle = '#0a0e14'; ctx.fillRect(a.x-3, a.y-3, w.w+6, w.h+6);
    // glass with night-sky gradient
    const grd = ctx.createLinearGradient(0, a.y, 0, a.y+w.h);
    grd.addColorStop(0, '#1a2848'); grd.addColorStop(0.5, '#2a3a5a'); grd.addColorStop(1, '#4a5a78');
    ctx.fillStyle = grd; ctx.fillRect(a.x, a.y, w.w, w.h);
    // sparkle
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.fillRect(a.x + 5, a.y + 2, 2, 1);
    ctx.fillRect(a.x + w.w - 14, a.y + 6, 1, 1);
    // light spill on floor below
    const spill = ctx.createLinearGradient(0, a.y + w.h, 0, a.y + w.h + 24);
    spill.addColorStop(0, 'rgba(120,150,200,0.18)');
    spill.addColorStop(1, 'rgba(120,150,200,0)');
    ctx.fillStyle = spill;
    ctx.fillRect(a.x - 4, a.y + w.h, w.w + 8, 24);
  }
}

function _drawNoSmokingSign(s) {
  const a = worldToScreen(s.x, s.y);
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.beginPath(); ctx.arc(a.x+1, a.y+2, 10, 0, Math.PI*2); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(a.x, a.y, 9, 0, Math.PI*2); ctx.fill();
  ctx.strokeStyle = '#e02020'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(a.x, a.y, 8, 0, Math.PI*2); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(a.x-6, a.y-6); ctx.lineTo(a.x+6, a.y+6); ctx.stroke();
  ctx.fillStyle = '#000'; ctx.fillRect(a.x-4, a.y-1, 8, 2);
  ctx.restore();
}

// Cached walls for client rendering — mirrors server Worldgen
let WALLS_CACHE = null;
function _getWalls() {
  if (WALLS_CACHE) return WALLS_CACHE;
  const walls = [];
  const T = 12, P = C.PERIMETER;
  walls.push({x:P.x, y:P.y, w:P.w, h:T});
  walls.push({x:P.x, y:P.y+P.h-T, w:P.w, h:T});
  walls.push({x:P.x, y:P.y, w:T, h:P.h});
  walls.push({x:P.x+P.w-T, y:P.y, w:T, h:P.h});

  function addRoom(r, openings) {
    const sides = [
      {x:r.x, y:r.y, w:r.w, h:T, axis:'h'},
      {x:r.x, y:r.y+r.h-T, w:r.w, h:T, axis:'h'},
      {x:r.x, y:r.y, w:T, h:r.h, axis:'v'},
      {x:r.x+r.w-T, y:r.y, w:T, h:r.h, axis:'v'},
    ];
    for (const s of sides) {
      let segs = [{x:s.x, y:s.y, w:s.w, h:s.h, axis:s.axis}];
      for (const o of openings) {
        const next = [];
        for (const seg of segs) {
          const overlap = !(o.x+o.w<seg.x || o.x>seg.x+seg.w || o.y+o.h<seg.y || o.y>seg.y+seg.h);
          if (!overlap) { next.push(seg); continue; }
          if (seg.axis==='h') {
            const lft = {x:seg.x, y:seg.y, w:Math.max(0, o.x-seg.x), h:seg.h, axis:'h'};
            const rgt = {x:o.x+o.w, y:seg.y, w:Math.max(0,(seg.x+seg.w)-(o.x+o.w)), h:seg.h, axis:'h'};
            if (lft.w > 4) next.push(lft); if (rgt.w > 4) next.push(rgt);
          } else {
            const top = {x:seg.x, y:seg.y, w:seg.w, h:Math.max(0, o.y-seg.y), axis:'v'};
            const bot = {x:seg.x, y:o.y+o.h, w:seg.w, h:Math.max(0,(seg.y+seg.h)-(o.y+o.h)), axis:'v'};
            if (top.h > 4) next.push(top); if (bot.h > 4) next.push(bot);
          }
        }
        segs = next;
      }
      for (const seg of segs) walls.push({x:seg.x, y:seg.y, w:seg.w, h:seg.h});
    }
  }
  for (const k in C.SPAR_ROOMS) {
    addRoom(C.SPAR_ROOMS[k], []);
    if (C.SPAR_ROOMS[k].obstacles) for (const o of C.SPAR_ROOMS[k].obstacles) walls.push({...o});
  }
  addRoom(C.PK, [C.PK.entry, C.PK.entry2, {x:C.PK.x, y:C.PK.y+C.PK.h-14, w:C.PK.w, h:24}]);
  for (const c of C.PK.covers) walls.push({...c});
  addRoom(C.VAULT_ZONE, [{x:C.VAULT_ZONE.x, y:C.VAULT_ZONE.y-8, w:C.VAULT_ZONE.w, h:24}]);
  for (const c of C.VAULT_ZONE.covers) walls.push({...c});
  addRoom(C.UPPER_LOUNGE, [C.UPPER_LOUNGE.ESCALATOR_OPENING]);
  const bc = C.LOBBY.BAR_COUNTER; walls.push({x:bc.x, y:bc.y, w:bc.w, h:6});
  if (C.LOBBY.SAFEHOUSE) addRoom(C.LOBBY.SAFEHOUSE, [C.LOBBY.REVOLVING_DOOR]);
  if (C.LOBBY.EXHIBITION) addRoom(C.LOBBY.EXHIBITION, []);
  for (const t of C.LOBBY.TABLES) walls.push({x:t.x, y:t.y, w:t.w, h:t.h});
  if (C.LOBBY.TRADE_TABLES) for (const t of C.LOBBY.TRADE_TABLES) walls.push({x:t.x, y:t.y, w:t.w, h:t.h});
  for (const t of C.UPPER_LOUNGE.TABLES) walls.push({x:t.x, y:t.y, w:t.w, h:t.h});
  const ub = C.UPPER_LOUNGE.BAR; if (ub) walls.push({x:ub.x, y:ub.y, w:ub.w, h:6});
  if (C.TRADE_ROOM) {
    addRoom(C.TRADE_ROOM, [C.TRADE_ROOM.entry]);
    for (const t of C.TRADE_ROOM.TABLES || []) walls.push({x:t.x, y:t.y, w:t.w, h:t.h});
  }
  if (C.SPAR_SHOP) {
    const s = C.SPAR_SHOP;
    addRoom(s, [{x:s.door.x, y:s.y + s.h - 16, w:s.door.w, h:20}]);
  }
  // (CTF banked — no CTF walls built client-side either.)
  walls.push({...C.VAULT_ZONE.vault, vault:true});   // solid vault tower (prediction only; drawn separately)
  WALLS_CACHE = walls; return walls;
}



// Overhead lamp fixtures — a warm pool on the floor plus the fixture itself. Cheap: one
// radial gradient per visible lamp, culled off-screen.
function _drawLamps() {
  const L = C.LAMPS; if (!L) return;
  const t = Date.now() / 1000;
  for (let i = 0; i < L.length; i++) {
    const l = L[i];
    if (!_visible(l.x, l.y, 190)) continue;
    const a = worldToScreen(l.x, l.y);
    const flick = 0.94 + 0.06 * Math.sin(t * 2.3 + i * 1.7);
    // floor pool
    const g = ctx.createRadialGradient(a.x, a.y + 6, 0, a.x, a.y + 6, 165);
    g.addColorStop(0,   `rgba(255,246,228,${0.15 * flick})`);
    g.addColorStop(0.45,`rgba(255,242,220,${0.055 * flick})`);
    g.addColorStop(1,   'rgba(255,240,215,0)');
    ctx.fillStyle = g;
    ctx.fillRect(a.x - 165, a.y - 159, 330, 330);
  }
}
// Lamp fixtures draw ABOVE the floor but below players.
function _drawLampFixtures() {
  const L = C.LAMPS; if (!L) return;
  const t = Date.now() / 1000;
  for (let i = 0; i < L.length; i++) {
    const l = L[i];
    if (!_visible(l.x, l.y, 40)) continue;
    const a = worldToScreen(l.x, l.y);
    const flick = 0.9 + 0.1 * Math.sin(t * 2.3 + i * 1.7);
    // mast + housing
    ctx.fillStyle = '#0e0e10'; ctx.fillRect(a.x - 1.5, a.y - 16, 3, 16);
    ctx.fillStyle = '#1e1e24'; ctx.fillRect(a.x - 8, a.y - 21, 16, 5);
    ctx.fillStyle = '#2a2a32'; ctx.fillRect(a.x - 8, a.y - 21, 16, 1);
    // tube
    ctx.shadowColor = '#fff2d8'; ctx.shadowBlur = 10 * flick;
    ctx.fillStyle = `rgba(255,246,224,${0.85 * flick})`;
    ctx.fillRect(a.x - 6.5, a.y - 17.5, 13, 1.8);
    ctx.shadowBlur = 0;
  }
}

// ── AGENCY YUKON — a blacked-out SUV skids in, four doors fly open, agents pile out ──
let _yukon = null;
function _drawYukon(dt) {
  if (!_yukon) return;
  const Y = _yukon;
  Y.t += dt;
  const arrive = 1.6, doors = 1.4, idle = 2.4, leave = 1.8;
  if (Y.t > arrive + doors + idle + leave) { _yukon = null; return; }

  // approach from the left, brake to a stop, then peel away
  let ox, open = 0;
  if (Y.t < arrive) { const k = Y.t / arrive; const e = 1 - Math.pow(1 - k, 3); ox = -520 * (1 - e); }
  else if (Y.t < arrive + doors + idle) { ox = 0; open = Math.min(1, (Y.t - arrive) / doors); }
  else { const k = (Y.t - arrive - doors - idle) / leave; ox = 620 * k * k; open = 1 - Math.min(1, k * 3); }

  const a = worldToScreen(Y.x - 110 + ox, Y.y);

  // tyre smoke on the skid
  if (Y.t < arrive + 0.35) {
    for (let i = 0; i < 3; i++) {
      const sp = (arrive + 0.35 - Y.t) / 0.35;
      ctx.fillStyle = `rgba(160,160,168,${0.12 * sp})`;
      ctx.beginPath(); ctx.arc(a.x - 28 - i * 12, a.y + 9 + Math.sin(i) * 2, 5 + i * 2.5, 0, Math.PI*2); ctx.fill();
    }
  }
  // ground shadow
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.beginPath(); ctx.ellipse(a.x, a.y + 10, 44, 8, 0, 0, Math.PI*2); ctx.fill();

  ctx.save(); ctx.translate(a.x, a.y);
  // body — big blacked-out SUV
  ctx.fillStyle = '#08080b';
  ctx.beginPath();
  ctx.moveTo(-42, 4); ctx.lineTo(-42, -5); ctx.lineTo(-30, -12);
  ctx.lineTo(20, -12); ctx.lineTo(38, -4); ctx.lineTo(42, 4); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = '#1c1c22'; ctx.lineWidth = 1; ctx.stroke();
  // roof rack + antenna
  ctx.fillStyle = '#14141a'; ctx.fillRect(-26, -14, 42, 2);
  ctx.fillStyle = '#22222a'; ctx.fillRect(-4, -19, 1.2, 6);
  // tinted glass
  ctx.fillStyle = 'rgba(30,36,46,0.9)';
  ctx.fillRect(-27, -10.5, 20, 6); ctx.fillRect(-5, -10.5, 22, 6);
  // doors flying open
  if (open > 0) {
    ctx.strokeStyle = '#0c0c10'; ctx.lineWidth = 3;
    for (const dx of [-22, 4]) {
      for (const dir of [-1, 1]) {
        ctx.beginPath(); ctx.moveTo(dx, dir * 4);
        ctx.lineTo(dx - 10 * open, dir * (4 + 13 * open)); ctx.stroke();
      }
    }
  }
  // wheels
  ctx.fillStyle = '#0a0a0c';
  for (const wx of [-28, 26]) { ctx.beginPath(); ctx.arc(wx, 5, 6.5, 0, Math.PI*2); ctx.fill(); }
  ctx.fillStyle = '#2a2a32';
  for (const wx of [-28, 26]) { ctx.beginPath(); ctx.arc(wx, 5, 2.4, 0, Math.PI*2); ctx.fill(); }
  // hidden strobes in the grille — the only colour on it
  const blink = (Math.floor(Date.now() / 220) % 2) === 0;
  ctx.fillStyle = blink ? '#e03a30' : '#2040c0';
  ctx.shadowColor = ctx.fillStyle; ctx.shadowBlur = 7;
  ctx.fillRect(36, -3, 4, 2); ctx.fillRect(-41, -3, 4, 2);
  ctx.shadowBlur = 0;
  // headlight wash forward
  ctx.fillStyle = 'rgba(255,250,235,0.05)';
  ctx.beginPath(); ctx.moveTo(42, -2); ctx.lineTo(42, 4); ctx.lineTo(120, 22); ctx.lineTo(120, -20); ctx.closePath(); ctx.fill();
  ctx.restore();
}
// ── OPERATOR LOUNGE — enclosed, mirror-symmetric hall. Window set into the north wall, an
//    elite EXHIBITION duel behind glass as the centrepiece, suited-statue stations on the
//    side walls, twin leaderboards by the revolving door. First-principles: symmetry, 0 clunk.
// ── 8-BALL POOL — render the server-simulated table (everyone sees the live sim) ──
const _POOL_BALLCOL = { 1:'#e6c020', 2:'#2050c0', 3:'#d02020', 4:'#7028a0', 5:'#e08020', 6:'#209030', 7:'#7a1818' };
function _poolTableGeom() {
  const PT = C.UPPER_LOUNGE.POOL_TABLE, P = C.POOL;
  return { PT, P, sx: PT.w / P.W, sy: PT.h / P.H };
}
function _poolToWorld(lx, ly) { const { PT, P } = _poolTableGeom(); return { x: PT.x + lx / P.W * PT.w, y: PT.y + ly / P.H * PT.h }; }
function _poolToScreen(lx, ly) { const w = _poolToWorld(lx, ly); return worldToScreen(w.x, w.y); }
function _amPoolShooter() {
  const pool = _poolCache; if (!pool || pool.phase !== 'aim' || pool.winner !== null) return false;
  return pool.seats && pool.seats[pool.turn] === myId;
}
function _drawPool() {
  const pool = _poolCache; const { PT, P, sx } = _poolTableGeom();
  if (!_visibleRect(PT.x - 20, PT.y - 20, PT.w + 40, PT.h + 40, 60)) return;
  if (!pool || !pool.balls) return;   // pool state hasn't arrived yet — skip cleanly
  const o = worldToScreen(PT.x, PT.y);
  const scale = cam.scale, W = PT.w * scale, H = PT.h * scale, r = P.ballR * sx * scale;
  ctx.fillStyle = '#2b1e13'; ctx.fillRect(o.x - 9, o.y - 9, W + 18, H + 18);
  ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(o.x - 9, o.y - 9, W + 18, 2);
  ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1; ctx.strokeRect(o.x - 8, o.y - 8, W + 16, H + 16);
  const felt = ctx.createRadialGradient(o.x + W / 2, o.y + H / 2, 6, o.x + W / 2, o.y + H / 2, W * 0.62); felt.addColorStop(0, '#16392b'); felt.addColorStop(1, '#0b1e16');
  ctx.fillStyle = felt; ctx.fillRect(o.x, o.y, W, H);
  ctx.fillStyle = '#0c2c20'; const cu = P.cushion * sx * scale;
  ctx.fillRect(o.x, o.y, W, cu); ctx.fillRect(o.x, o.y + H - cu, W, cu);
  ctx.fillRect(o.x, o.y, cu, H); ctx.fillRect(o.x + W - cu, o.y, cu, H);
  ctx.fillStyle = '#040404';
  const pkList = [{x:P.cushion*0.62,y:P.cushion*0.62},{x:P.W/2,y:P.cushion*0.22},{x:P.W-P.cushion*0.62,y:P.cushion*0.62},{x:P.cushion*0.62,y:P.H-P.cushion*0.62},{x:P.W/2,y:P.H-P.cushion*0.22},{x:P.W-P.cushion*0.62,y:P.H-P.cushion*0.62}];
  for (const pk of pkList) { const s = _poolToScreen(pk.x, pk.y); ctx.beginPath(); ctx.arc(s.x, s.y, P.pocketR * sx * scale * 0.9, 0, Math.PI * 2); ctx.fill(); }
  if (!pool) return;
  const cue = pool.balls.find(b => b.n === 0);
  if (_amPoolShooter() && pool.ballInHand) {
    const mw = screenToWorld(mouse.x, mouse.y);
    if (mw.x > PT.x && mw.x < PT.x + PT.w && mw.y > PT.y && mw.y < PT.y + PT.h) { const gs = worldToScreen(mw.x, mw.y); ctx.fillStyle = 'rgba(255,255,255,0.4)'; ctx.beginPath(); ctx.arc(gs.x, gs.y, r, 0, Math.PI * 2); ctx.fill(); }
  }
  for (const b of pool.balls) {
    if (b.pot) continue;
    const s = _poolToScreen(b.x, b.y);
    ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.beginPath(); ctx.arc(s.x + 0.8, s.y + 1, r, 0, Math.PI * 2); ctx.fill();
    let col = '#f2f2f2';
    if (b.n === 8) col = '#101014'; else if (b.n >= 1 && b.n <= 7) col = _POOL_BALLCOL[b.n];
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2); ctx.fill();
    if (b.n >= 9) { ctx.fillStyle = _POOL_BALLCOL[b.n - 8]; ctx.beginPath(); ctx.arc(s.x, s.y, r, -0.6, 0.6); ctx.fill(); ctx.beginPath(); ctx.arc(s.x, s.y, r, Math.PI - 0.6, Math.PI + 0.6); ctx.fill(); }
    ctx.fillStyle = 'rgba(255,255,255,0.5)'; ctx.beginPath(); ctx.arc(s.x - r * 0.3, s.y - r * 0.35, r * 0.28, 0, Math.PI * 2); ctx.fill();
    if (b.n > 0 && r > 3.4) { ctx.fillStyle = (b.n === 8 || (b.n >= 1 && b.n <= 7)) ? '#fff' : '#111'; ctx.font = `${Math.max(4, r * 0.9) | 0}px 'Courier New'`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(b.n, s.x, s.y + 0.3); ctx.textBaseline = 'alphabetic'; }
  }
  // (seated players hold the auto-equipped Pool Cue and swing it on a shot — no drawn stick here)
  const hs = worldToScreen(PT.x + PT.w / 2, PT.y - 16);
  ctx.font = "bold 8px 'Courier New'"; ctx.textAlign = 'center';
  const you = pool.seats ? (pool.seats[0] === myId ? 0 : pool.seats[1] === myId ? 1 : -1) : -1;
  const head = pool.winner !== null ? (pool.winner === you ? '★ YOU WIN' : (you < 0 ? `P${pool.winner + 1} WINS` : 'YOU LOSE')) : (pool.msg || '');
  ctx.fillStyle = pool.winner !== null ? '#ffd040' : '#e8e8ee'; ctx.fillText(head, hs.x, hs.y);
  if (pool.winner === null) {
    const grp = pool.groups[pool.turn];
    ctx.font = "7px 'Courier New'"; ctx.fillStyle = _amPoolShooter() ? '#5ae078' : '#8a8f98';
    ctx.fillText((_amPoolShooter() ? '▸ YOUR SHOT' : `P${pool.turn + 1} TO SHOOT`) + (grp ? ' · ' + grp.toUpperCase() : ' · OPEN'), hs.x, hs.y + 9);
  }
}


// ── POOL FOCUS MODE — a clear, framed shooting interface (VaultZone-branded). ──
let _poolFocus = false;
function _amPoolSeated() { const p=_poolCache; if(!p||!p.seats) return -1; return p.seats[0]===myId?0:p.seats[1]===myId?1:-1; }
function _poolFocusGeom() {
  const cw = canvas.width, ch = canvas.height;
  // Reserve enough for the header (names/trays/buttons) and footer (slider/SHOOT/status) even on
  // short landscape phones — floors keep the controls fully on-screen; the table takes the rest.
  const headerH = Math.min(92, Math.max(66, ch * 0.16));
  const footerH = Math.min(98, Math.max(86, ch * 0.16));
  const availH = ch - headerH - footerH, availW = cw * 0.86;
  let tw = availW, th = tw * (120 / 220);
  if (th > availH) { th = availH; tw = th * (220 / 120); }
  const tx = (cw - tw) / 2, ty = headerH + (availH - th) / 2;
  return { tx, ty, tw, th, sx: tw / 220, cw, ch, headerH, footerH };
}
function _pfLocalToScreen(lx, ly) { const g = _poolFocusGeom(); return { x: g.tx + lx / 220 * g.tw, y: g.ty + ly / 120 * g.th }; }
function _pfScreenToLocal(mx, my) { const g = _poolFocusGeom(); return { x: (mx - g.tx) / g.tw * 220, y: (my - g.ty) / g.th * 120 }; }
function _drawPoolCueButton() {
  _poolBtn = null; _poolLeaveBtn = null; _poolBotBtn = null;
  if (_poolFocus) return;
  const pool = _poolCache; if (!pool) return;
  const me = snapshot.players && snapshot.players.find(p => p.id === myId);
  if (!me || me.zone !== 'upper') return;
  const PT = C.UPPER_LOUNGE.POOL_TABLE;
  if (Math.hypot(me.x - (PT.x + PT.w / 2), me.y - (PT.y + PT.h / 2)) > 240) return;
  const seat = _amPoolSeated();
  const seats = pool.seats || [null, null];
  const seatFree = seats[0] === null || seats[1] === null;
  const aloneWaiting = seat >= 0 && !seats[1 - seat];

  // Build a centered horizontal action bar (like the spar prompt), not a corner stack.
  const items = [];
  if (seat < 0) items.push(seatFree ? ['🎱 JOIN', '#5ae078', 'join'] : ['👁 WATCH', '#8a8f98', 'focus']);
  else {
    items.push(_amPoolShooter() ? ['🎱 TAKE SHOT', '#e03a30', 'focus'] : ['👁 WATCH', '#8a8f98', 'focus']);
    if (aloneWaiting) items.push(['🤖 VS CPU', '#e0a040', 'bot']);
    items.push((seats[0] && seats[1]) ? ['⚑ RESIGN', '#8a4a44', 'leave'] : ['← LEAVE', '#5a5f68', 'leave']);
  }
  const gap = 8;
  const bw = Math.min(118, Math.floor((canvas.width - 32 - (items.length - 1) * gap) / items.length));
  const bh = 34;
  const totalW = items.length * bw + (items.length - 1) * gap;
  let x = (canvas.width - totalW) / 2;
  const y = canvas.height - bh - Math.max(20, canvas.height * 0.06) - (isMobile ? 44 : 0);
  ctx.save();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  // label strip above
  ctx.fillStyle = 'rgba(200,204,212,0.55)'; ctx.font = "7px 'Courier New'";
  ctx.fillText(seat < 0 ? 'POOL TABLE' : (aloneWaiting ? 'WAITING FOR OPPONENT' : ''), canvas.width / 2, y - 9);
  for (const [label, col, act] of items) {
    const rect = { x, y, w: bw, h: bh };
    ctx.fillStyle = 'rgba(12,13,18,0.95)'; ctx.strokeStyle = col; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.roundRect(x, y, bw, bh, 8); ctx.fill(); ctx.stroke();
    ctx.fillStyle = col; ctx.font = "bold 10px 'Courier New'"; ctx.fillText(label, x + bw / 2, y + bh / 2 + 0.5);
    if (act === 'join' || act === 'focus') _poolBtn = Object.assign(rect, { act });
    else if (act === 'bot') _poolBotBtn = rect;
    else if (act === 'leave') _poolLeaveBtn = rect;
    x += bw + gap;
  }
  ctx.textBaseline = 'alphabetic';
  ctx.restore();
}
let _poolBtn = null, _poolCloseBtn = null, _poolLeaveBtn = null, _poolFocusLeaveBtn = null, _poolBotBtn = null;
let _poolShootBtn = null, _poolSlider = null, _poolSliderDrag = false, _poolPower = 0.55, _poolAimAngle = 0, _poolAimDrag = false;
function _drawBallDot(x, y, r, n) {
  let col = '#f2f2f2';
  if (n === 8) col = '#101014'; else if (n >= 1 && n <= 7) col = _POOL_BALLCOL[n];
  ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  if (n >= 9) { ctx.fillStyle = _POOL_BALLCOL[n - 8]; ctx.beginPath(); ctx.arc(x, y, r, -0.62, 0.62); ctx.fill(); ctx.beginPath(); ctx.arc(x, y, r, Math.PI - 0.62, Math.PI + 0.62); ctx.fill(); }
  ctx.fillStyle = 'rgba(255,255,255,0.55)'; ctx.beginPath(); ctx.arc(x - r * 0.3, y - r * 0.35, r * 0.28, 0, Math.PI * 2); ctx.fill();
  if (n > 0 && r > 4) { ctx.fillStyle = (n === 8 || (n >= 1 && n <= 7)) ? '#fff' : '#111'; ctx.font = `bold ${Math.max(5, r) | 0}px 'Courier New'`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(n, x, y + 0.4); ctx.textBaseline = 'alphabetic'; }
}
function _drawPoolFocus() {
  if (!_poolFocus) return;
  const pool = _poolCache; if (!pool) { _poolFocus = false; return; }
  const g = _poolFocusGeom(), o = { x: g.tx, y: g.ty }, W = g.tw, H = g.th, r = 4.4 / 220 * g.tw;
  const seatIdx = _amPoolSeated();
  ctx.save();
  const bg = ctx.createLinearGradient(0, 0, 0, g.ch);
  bg.addColorStop(0, 'rgba(9,10,14,0.9)'); bg.addColorStop(0.5, 'rgba(13,14,19,0.85)'); bg.addColorStop(1, 'rgba(7,8,11,0.93)');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, g.cw, g.ch);
  ctx.strokeStyle = 'rgba(224,58,48,0.5)'; ctx.lineWidth = 2; ctx.strokeRect(6, 6, g.cw - 12, g.ch - 12);
  ctx.strokeStyle = 'rgba(224,58,48,0.14)'; ctx.lineWidth = 1; ctx.strokeRect(10, 10, g.cw - 20, g.ch - 20);

  // ── HEADER BAR ──
  ctx.fillStyle = 'rgba(14,15,20,0.94)'; ctx.fillRect(0, 0, g.cw, g.headerH);
  ctx.fillStyle = '#e03a30'; ctx.fillRect(0, g.headerH - 2, g.cw, 2);
  const botName = (id) => id === '__poolbot__' ? 'CPU' : null;
  const nameFor = (i) => { const id = pool.seats[i]; if (!id) return '—'; if (botName(id)) return botName(id); const idn = _identities.get(id); return id === myId ? 'YOU' : (idn && idn.name ? idn.name : 'P' + (i + 1)); };
  const recFor = (i) => { const id = pool.seats[i]; if (!id || id === '__poolbot__') return null; const idn = _identities.get(id); return idn ? ((idn.poolWins || 0) + '–' + (idn.poolLosses || 0)) : null; };
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.font = "bold 13px 'Courier New'";
  ctx.fillStyle = pool.turn === 0 ? '#e03a30' : '#c8ccd4'; ctx.fillText((pool.turn === 0 ? '▸ ' : '') + nameFor(0), g.cw * 0.30, 19);
  ctx.fillStyle = pool.turn === 1 ? '#e03a30' : '#c8ccd4'; ctx.fillText(nameFor(1) + (pool.turn === 1 ? ' ◂' : ''), g.cw * 0.70, 19);
  ctx.font = "8px 'Courier New'"; ctx.fillStyle = '#6a7078';
  if (recFor(0)) ctx.fillText('POOL ' + recFor(0), g.cw * 0.30, 32);
  if (recFor(1)) ctx.fillText('POOL ' + recFor(1), g.cw * 0.70, 32);
  // centre: VS + pot + shot clock
  ctx.fillStyle = '#5a6068'; ctx.font = "bold 11px 'Courier New'"; ctx.fillText('VS', g.cw * 0.5, 16);
  if (pool.pot) { ctx.fillStyle = '#e0a040'; ctx.font = "bold 9px 'Courier New'"; ctx.fillText('◈ ' + pool.pot + ' ⌬', g.cw * 0.5, 29); }
  if (pool.winner === null && pool.clock !== undefined && pool.seats[0] && pool.seats[1]) {
    const lc = pool.clock; ctx.fillStyle = lc <= 10 ? '#e03a30' : '#7a8088'; ctx.font = "bold 8px 'Courier New'"; ctx.fillText('⏱ ' + lc + 's', g.cw * 0.5, pool.pot ? 40 : 30);
  }
  // spectator count (people in the lounge who aren't seated)
  let specs = 0; for (const pp of (snapshot.players || [])) { if (pp.zone === 'upper' && pp.id !== pool.seats[0] && pp.id !== pool.seats[1]) specs++; }
  if (specs > 0) { ctx.fillStyle = '#5a6068'; ctx.font = "7px 'Courier New'"; ctx.textAlign = 'right'; ctx.fillText('👁 ' + specs + ' watching', g.cw - 48, 14); ctx.textAlign = 'center'; }
  // trays: solids left, stripes right, potted dimmed
  const inPlay = new Set(pool.balls.filter(b => !b.pot).map(b => b.n));
  const trayY = g.headerH - 13;
  for (let n = 1; n <= 7; n++) { const bx = g.cw * 0.30 - 7 * 10 + (n - 1) * 20; ctx.globalAlpha = inPlay.has(n) ? 1 : 0.2; _drawBallDot(bx, trayY, 7.5, n); }
  for (let n = 9; n <= 15; n++) { const bx = g.cw * 0.70 - 3.5 * 20 + (n - 9) * 20; ctx.globalAlpha = inPlay.has(n) ? 1 : 0.2; _drawBallDot(bx, trayY, 7.5, n); }
  ctx.globalAlpha = 1;
  // LEAVE (left) + close (right), vertically centered in header
  const btnY = (g.headerH - 28) / 2;
  _poolFocusLeaveBtn = null;
  if (seatIdx >= 0) {
    const lw = 80, lh = 28, lx = 14, ly = btnY; _poolFocusLeaveBtn = { x: lx, y: ly, w: lw, h: lh };
    ctx.fillStyle = 'rgba(30,16,16,0.95)'; ctx.strokeStyle = '#8a4a44'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.roundRect(lx, ly, lw, lh, 6); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#e08078'; ctx.font = "bold 9px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('⚑ RESIGN', lx + lw / 2, ly + lh / 2 + 0.5);
  }
  const cbs = 28, cbx = g.cw - cbs - 14, cby = btnY; _poolCloseBtn = { x: cbx, y: cby, w: cbs, h: cbs };
  ctx.fillStyle = 'rgba(18,19,26,0.95)'; ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.roundRect(cbx, cby, cbs, cbs, 6); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#e8e8ee'; ctx.font = "bold 14px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('✕', cbx + cbs / 2, cby + cbs / 2 + 1);

  // ── TABLE ──
  const rail = Math.max(11, 15 * (W / (canvas.width * 0.82)));
  const wood = ctx.createLinearGradient(0, o.y - rail, 0, o.y + H + rail);
  wood.addColorStop(0, '#2b1e13'); wood.addColorStop(0.5, '#1b120a'); wood.addColorStop(1, '#241811');
  ctx.fillStyle = wood; ctx.fillRect(o.x - rail, o.y - rail, W + rail * 2, H + rail * 2);
  ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(o.x - rail, o.y - rail, W + rail * 2, 2);        // top sheen
  ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 2; ctx.strokeRect(o.x - rail + 2, o.y - rail + 2, W + rail * 2 - 4, H + rail * 2 - 4);
  ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 1; ctx.strokeRect(o.x - 1, o.y - 1, W + 2, H + 2);
  const felt = ctx.createRadialGradient(o.x + W / 2, o.y + H / 2, 8, o.x + W / 2, o.y + H / 2, W * 0.62);
  felt.addColorStop(0, '#16392b'); felt.addColorStop(1, '#0b1e16');
  ctx.fillStyle = felt; ctx.fillRect(o.x, o.y, W, H);
  ctx.fillStyle = '#0c2c20'; const cush = 9 / 220 * g.tw;
  ctx.fillRect(o.x, o.y, W, cush); ctx.fillRect(o.x, o.y + H - cush, W, cush); ctx.fillRect(o.x, o.y, cush, H); ctx.fillRect(o.x + W - cush, o.y, cush, H);
  ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(o.x + cush, o.y + cush, W - cush * 2, 1);            // inner cushion shadow
  ctx.fillStyle = '#040404';
  const P = C.POOL, pk = [[P.cushion*0.62,P.cushion*0.62],[P.W/2,P.cushion*0.22],[P.W-P.cushion*0.62,P.cushion*0.62],[P.cushion*0.62,P.H-P.cushion*0.62],[P.W/2,P.H-P.cushion*0.22],[P.W-P.cushion*0.62,P.H-P.cushion*0.62]];
  for (const p of pk) { const s = _pfLocalToScreen(p[0], p[1]); const pr = P.pocketR / 220 * g.tw * 0.98; ctx.fillStyle = '#040404'; ctx.beginPath(); ctx.arc(s.x, s.y, pr, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(s.x, s.y, pr, 0, Math.PI * 2); ctx.stroke(); }
  const cue = pool.balls.find(b => b.n === 0);
  if (_amPoolShooter() && cue && !cue.pot && !pool.ballInHand) {
    const cs = _pfLocalToScreen(cue.x, cue.y);
    const ang = _poolAimAngle;   // set by clicking/tapping the felt
    ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1.5; ctx.setLineDash([6, 6]);
    ctx.beginPath(); ctx.moveTo(cs.x, cs.y); ctx.lineTo(cs.x + Math.cos(ang) * (W * 0.9), cs.y + Math.sin(ang) * (W * 0.9)); ctx.stroke(); ctx.setLineDash([]);
    // cue sits behind the ball, pulled back in proportion to the slider power
    const back = 12 + _poolPower * 74, bx = cs.x - Math.cos(ang) * back, by = cs.y - Math.sin(ang) * back;
    ctx.strokeStyle = '#c8a860'; ctx.lineWidth = 5; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx - Math.cos(ang) * (W * 0.42), by - Math.sin(ang) * (W * 0.42)); ctx.stroke();
    ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx - Math.cos(ang) * 10, by - Math.sin(ang) * 10); ctx.stroke(); ctx.lineCap = 'butt';
  }
  if (_amPoolShooter() && pool.ballInHand) {
    const ml = _pfScreenToLocal(mouse.x, mouse.y);
    if (ml.x > 0 && ml.x < 220 && ml.y > 0 && ml.y < 120) { const s = _pfLocalToScreen(ml.x, ml.y); ctx.fillStyle = 'rgba(255,255,255,0.45)'; ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2); ctx.fill(); }
  }
  for (const b of pool.balls) { if (b.pot) continue; const s = _pfLocalToScreen(b.x, b.y); ctx.fillStyle = 'rgba(0,0,0,0.32)'; ctx.beginPath(); ctx.ellipse(s.x + 0.6, s.y + 2, r * 1.02, r * 0.8, 0, 0, Math.PI * 2); ctx.fill(); _drawBallDot(s.x, s.y, r, b.n); }

  // ── FOOTER: power SLIDER (left) + SHOOT toggle (right) — aim first, pull the slider, tap SHOOT ──
  const footY = o.y + H + rail + 12;
  _poolShootBtn = null; _poolSlider = null;
  if (_amPoolShooter() && pool.winner === null && !pool.ballInHand) {
    const sh = 26, shW = 92;
    const maxGroup = g.cw - 24;                                   // keep 12px leeway each edge
    let slW = Math.min(210, Math.max(120, W - shW - 40));
    if (slW + 12 + shW > maxGroup) slW = Math.max(90, maxGroup - 12 - shW);
    const slH = 12;
    const groupW = slW + 12 + shW, gx0 = (g.cw - groupW) / 2;
    const slX = gx0, slY = footY + (sh - slH) / 2;
    _poolSlider = { x: slX - 6, y: slY - 10, w: slW + 12, h: slH + 20, tx: slX, tw: slW };   // padded hit area
    ctx.fillStyle = '#12141a'; ctx.beginPath(); ctx.roundRect(slX, slY, slW, slH, 4); ctx.fill();
    ctx.fillStyle = _poolPower > 0.82 ? '#ff5a30' : '#e03a30'; ctx.beginPath(); ctx.roundRect(slX, slY, slW * _poolPower, slH, 4); ctx.fill();
    ctx.strokeStyle = '#3a3e48'; ctx.lineWidth = 1; ctx.beginPath(); ctx.roundRect(slX, slY, slW, slH, 4); ctx.stroke();
    const hx = slX + slW * _poolPower;
    ctx.fillStyle = '#f2f2f6'; ctx.beginPath(); ctx.roundRect(hx - 4, slY - 4, 8, slH + 8, 3); ctx.fill();   // handle
    ctx.fillStyle = '#7a8088'; ctx.font = "6px 'Courier New'"; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText('POWER', slX, slY - 9);
    ctx.fillStyle = '#c8ccd4'; ctx.textAlign = 'right'; ctx.fillText((_poolPower * 100 | 0) + '%', slX + slW, slY - 9);
    const btX = slX + slW + 12, btY = footY;
    _poolShootBtn = { x: btX, y: btY, w: shW, h: sh };
    ctx.fillStyle = 'rgba(224,58,48,0.18)'; ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.roundRect(btX, btY, shW, sh, 7); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#e03a30'; ctx.font = "bold 11px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('▸ SHOOT', btX + shW / 2, btY + sh / 2 + 0.5);
    ctx.textBaseline = 'alphabetic';
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = pool.winner !== null ? '#ffd040' : (_amPoolShooter() ? '#5ae078' : '#c8ccd4'); ctx.font = "bold 11px 'Courier New'";
  const msg = pool.winner !== null ? (pool.winner === seatIdx ? '★ YOU WIN' : (seatIdx < 0 ? 'GAME OVER' : 'YOU LOSE')) : (_amPoolShooter() ? (pool.ballInHand ? 'BALL IN HAND — tap the felt to place' : 'aim on the felt · set power · SHOOT') : (pool.msg || 'opponent shooting…'));
  ctx.fillText(msg, g.cw / 2, footY + 40);
  ctx.fillStyle = '#4a4f57'; ctx.font = "7px 'Courier New'"; ctx.fillText('VAULTZONE · 8-BALL', g.cw / 2, footY + 52);
  ctx.textBaseline = 'alphabetic';
  // On-brand aim cursor (OS cursor is hidden on canvas) — a red reticle so you can see where you'll click.
  if (!isMobile) {
    const mx = mouse.x, my = mouse.y;
    ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.arc(mx, my, 6, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(mx - 10, my); ctx.lineTo(mx - 3, my); ctx.moveTo(mx + 3, my); ctx.lineTo(mx + 10, my);
    ctx.moveTo(mx, my - 10); ctx.lineTo(mx, my - 3); ctx.moveTo(mx, my + 3); ctx.lineTo(mx, my + 10); ctx.stroke();
    ctx.fillStyle = '#e03a30'; ctx.beginPath(); ctx.arc(mx, my, 1, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}


// ── Shared city window — a seeded night skyline (unique per room) with a signature feature,
//    so every room looks onto the same world through its own glass. ──
function _drawCityWindow(wx, wy, ww, wh, seed, feature) {
  if (!_visibleRect(wx - 6, wy - 6, ww + 12, wh + 12, 60)) return;
  const a = worldToScreen(wx, wy), tt = Date.now() / 1000;
  const R = (n) => { const x = Math.sin(seed * 99.7 + n * 12.3) * 43758.5453; return x - Math.floor(x); };
  ctx.fillStyle = '#05060a'; ctx.fillRect(a.x - 6, a.y - 4, ww + 12, wh + 12);   // interior reveal
  ctx.save();
  const sky = ctx.createLinearGradient(0, a.y, 0, a.y + wh); sky.addColorStop(0, '#0b0e18'); sky.addColorStop(1, '#141826');
  ctx.fillStyle = sky; ctx.fillRect(a.x, a.y, ww, wh);
  ctx.beginPath(); ctx.rect(a.x, a.y, ww, wh); ctx.clip();
  // far parallax silhouette
  ctx.fillStyle = '#0a0c14';
  for (let i = 0, nF = Math.ceil(ww / 24) + 2; i < nF; i++) { const fbw = 20 + R(i) * 16, fbx = a.x + i * 24 - 12, fbh = 8 + R(i + 40) * 14; ctx.fillRect(fbx, a.y + wh - fbh, fbw, fbh); }
  // main skyline (seeded → unique per room)
  const nB = Math.ceil(ww / 30) + 2;
  for (let i = 0; i < nB; i++) {
    const bw = 15 + R(i + 7) * 20, bx = a.x + i * 30 - 6;
    const bh = 14 + R(i + 3) * (wh * 0.55), by = a.y + wh - bh;
    ctx.fillStyle = '#0a0d16'; ctx.fillRect(bx, by, bw, bh);
    ctx.fillStyle = 'rgba(224,200,120,0.5)';
    for (let wy2 = by + 4; wy2 < a.y + wh - 2; wy2 += 6) for (let wx2 = bx + 3; wx2 < bx + bw - 2; wx2 += 6) if (((wx2 + wy2 + i) % 13) < 4) ctx.fillRect(wx2, wy2, 1.4, 2);
    if (bh > wh * 0.5) { const on = Math.sin(tt * 2 + i) > 0.4; ctx.fillStyle = on ? 'rgba(255,70,60,0.9)' : 'rgba(120,30,26,0.5)'; ctx.fillRect(bx + bw / 2 - 0.6, by - 1.5, 1.2, 1.2); }
  }
  // ── signature feature (what makes each window unique) ──
  if (feature === 'airship') {
    const ax = a.x + ((tt * 8) % (ww + 80)) - 40, ay = a.y + wh * 0.26;
    ctx.fillStyle = '#12151c'; ctx.beginPath(); ctx.ellipse(ax, ay, 14, 4.2, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(224,58,48,0.7)'; ctx.fillRect(ax - 6, ay - 0.5, 12, 1);
    ctx.fillStyle = `rgba(255,220,150,${0.5 + 0.4 * Math.sin(tt * 4)})`; ctx.fillRect(ax + 13, ay - 0.5, 1.5, 1.5);
  } else if (feature === 'billboard') {
    const bx = a.x + ww * 0.56, by = a.y + wh * 0.22, bw = 26, bh = 15;
    ctx.fillStyle = '#0a0d16'; ctx.fillRect(bx - 2, by - 2, bw + 4, bh + 4);
    ctx.fillStyle = `hsla(${(tt * 55) % 360},70%,55%,0.55)`; ctx.fillRect(bx, by, bw, bh);
    ctx.fillStyle = 'rgba(255,255,255,0.5)'; for (let s = 0; s < 3; s++) ctx.fillRect(bx + 4, by + 3 + s * 4, Math.max(3, (bw - 8) * Math.abs(Math.sin(tt + s))), 2);
  } else if (feature === 'beacon') {
    for (const sx of [a.x + ww * 0.3, a.x + ww * 0.72]) {
      const ang = -Math.PI / 2 + Math.sin(tt * 0.5 + sx) * 0.55;
      const g = ctx.createLinearGradient(sx, a.y + wh, sx + Math.cos(ang) * wh, a.y + wh + Math.sin(ang) * wh);
      g.addColorStop(0, 'rgba(180,200,230,0.16)'); g.addColorStop(1, 'rgba(180,200,230,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(sx, a.y + wh);
      ctx.lineTo(sx + Math.cos(ang - 0.09) * wh, a.y + wh + Math.sin(ang - 0.09) * wh);
      ctx.lineTo(sx + Math.cos(ang + 0.09) * wh, a.y + wh + Math.sin(ang + 0.09) * wh); ctx.closePath(); ctx.fill();
    }
  }
  // ground traffic + rain
  for (let i = 0; i < 6; i++) { const txp = a.x + ((tt * 24 + i * 70) % (ww + 40)) - 20; ctx.fillStyle = i % 2 ? 'rgba(224,58,48,0.7)' : 'rgba(255,220,150,0.7)'; ctx.fillRect(txp, a.y + wh - 5, 3, 1.4); }
  ctx.strokeStyle = 'rgba(150,170,200,0.26)'; ctx.lineWidth = 0.7;
  for (let i = 0, nr = Math.floor(ww / 22); i < nr; i++) { const rx = a.x + ((i * 61 + tt * 220) % ww), ry = a.y + ((i * 43 + tt * 260) % wh); ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx - 1.4, ry + 5); ctx.stroke(); }
  ctx.restore();
  // frame + mullions + sill
  ctx.strokeStyle = '#2a2e38'; ctx.lineWidth = 2; ctx.strokeRect(a.x, a.y, ww, wh);
  ctx.lineWidth = 1; for (let mx = a.x + ww / 4; mx < a.x + ww; mx += ww / 4) { ctx.beginPath(); ctx.moveTo(mx, a.y); ctx.lineTo(mx, a.y + wh); ctx.stroke(); }
  ctx.beginPath(); ctx.moveTo(a.x, a.y + wh / 2); ctx.lineTo(a.x + ww, a.y + wh / 2); ctx.stroke();
  ctx.fillStyle = '#1a1d24'; ctx.fillRect(a.x - 4, a.y + wh, ww + 8, 4);
}

function _drawSafehouse(L) {
  const tt = Date.now() / 1000;
  const SH = L.SAFEHOUSE; if (!SH) return;
  if (!_visibleRect(SH.x - 40, SH.y - 40, SH.w + 80, SH.h + 80, 80)) return;
  const AXIS = SH.x + SH.w / 2;

  // Interior floor — dark polished concrete, faint mirrored sheen down the central axis.
  const fa = worldToScreen(SH.x + 12, SH.y + 12);
  const fg = ctx.createLinearGradient(0, fa.y, 0, fa.y + SH.h - 24);
  fg.addColorStop(0, 'rgba(22,24,30,0.6)'); fg.addColorStop(1, 'rgba(11,12,16,0.6)');
  ctx.fillStyle = fg; ctx.fillRect(fa.x, fa.y, SH.w - 24, SH.h - 24);
  const axa = worldToScreen(AXIS, SH.y + 12);
  ctx.globalAlpha = 0.05; ctx.fillStyle = '#9aa4b4'; ctx.fillRect(axa.x - 1, fa.y, 2, SH.h - 24); ctx.globalAlpha = 1;
  ctx.strokeStyle = 'rgba(120,130,150,0.10)'; ctx.lineWidth = 2; ctx.strokeRect(fa.x + 1, fa.y + 1, SH.w - 26, SH.h - 26);

  // ── City window, set INTO the north wall (glass pane + sill + interior reveal) ──
  if (L.CITY_WINDOW) {
    const w = L.CITY_WINDOW, a = worldToScreen(w.x, w.y);
    // interior reveal frame around the opening so it reads as a window in a wall
    ctx.fillStyle = '#05060a'; ctx.fillRect(a.x - 6, a.y - 4, w.w + 12, w.h + 12);
    ctx.save();
    const sky = ctx.createLinearGradient(0, a.y, 0, a.y + w.h);
    sky.addColorStop(0, '#0b0e18'); sky.addColorStop(1, '#141826');
    ctx.fillStyle = sky; ctx.fillRect(a.x, a.y, w.w, w.h);
    ctx.beginPath(); ctx.rect(a.x, a.y, w.w, w.h); ctx.clip();
    // dimensions + feature indices
    const nB = Math.ceil(w.w / 30) + 2;
    const skipIdx = 2;                       // left building removed → reveals a winding highway
    const pulseIdx = Math.min(nB - 3, 6);    // one tower breathes with a light pattern

    // far parallax layer — dim low silhouette + haze, for depth (kept very subtle)
    ctx.fillStyle = '#0a0c14';
    for (let i = 0; i < nB + 2; i++) { const fbw = 22 + ((i * 29) % 18), fbx = a.x + i * 24 - 12, fbh = 9 + ((i * 41) % 14); ctx.fillRect(fbx, a.y + w.h - fbh, fbw, fbh); }
    ctx.fillStyle = 'rgba(90,110,150,0.05)'; ctx.fillRect(a.x, a.y + w.h * 0.45, w.w, w.h * 0.55);

    // main skyline
    for (let i = 0; i < nB; i++) {
      if (i === skipIdx) continue;
      let bw = 16 + ((i * 37) % 20), bx = a.x + i * 30 - 6;
      let bh = 16 + ((i * 53) % 22), by = a.y + w.h - bh;
      if (i === pulseIdx) { bw = 22; bh = 46; by = a.y + w.h - bh; }
      ctx.fillStyle = '#0a0d16'; ctx.fillRect(bx, by, bw, bh);
      if (i === pulseIdx) {
        // pulsating cyan LED facade — a wave of lit windows scrolling up the tech tower
        for (let wy = by + 3; wy < a.y + w.h - 2; wy += 4)
          for (let wx = bx + 3; wx < bx + bw - 2; wx += 5) {
            const lit = 0.14 + 0.5 * Math.max(0, Math.sin(tt * 3 - wy * 0.26 + wx * 0.1));
            ctx.fillStyle = `rgba(90,200,235,${lit})`; ctx.fillRect(wx, wy, 1.6, 2);
          }
        const bp = 0.4 + 0.6 * Math.abs(Math.sin(tt * 2));
        ctx.fillStyle = `rgba(90,200,235,${bp})`; ctx.fillRect(bx + bw / 2 - 1, by - 3, 2, 3);
      } else {
        ctx.fillStyle = 'rgba(224,200,120,0.5)';
        for (let wy = by + 4; wy < a.y + w.h - 2; wy += 6)
          for (let wx = bx + 3; wx < bx + bw - 2; wx += 6)
            if (((wx + wy + i) % 13) < 4) ctx.fillRect(wx, wy, 1.4, 2);
        if (bh > 32) { const on = Math.sin(tt * 2 + i) > 0.4; ctx.fillStyle = on ? 'rgba(255,70,60,0.9)' : 'rgba(120,30,26,0.5)'; ctx.fillRect(bx + bw / 2 - 0.6, by - 1.5, 1.2, 1.2); }
      }
    }

    // ── Winding elevated highway in the cleared gap (subtle, distant) ──
    const hwX = a.x + skipIdx * 30 - 8, hwW = 58;
    ctx.save(); ctx.beginPath(); ctx.rect(hwX - 8, a.y, hwW + 16, w.h); ctx.clip();
    const baseY = a.y + w.h * 0.6;
    const road = (sx) => baseY + Math.sin(sx * 0.1 + 1) * 9;
    ctx.fillStyle = 'rgba(16,18,24,0.85)';
    for (let sx = 4; sx < hwW; sx += 15) { const yy = road(sx); ctx.fillRect(hwX + sx - 0.6, yy + 2, 1.2, (a.y + w.h) - (yy + 2)); }   // pylons
    ctx.strokeStyle = 'rgba(22,26,34,0.9)'; ctx.lineWidth = 4; ctx.beginPath();
    for (let sx = -10; sx <= hwW + 10; sx += 4) { const yy = road(sx); sx === -10 ? ctx.moveTo(hwX + sx, yy) : ctx.lineTo(hwX + sx, yy); }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(60,66,78,0.4)'; ctx.lineWidth = 0.6; ctx.stroke();   // deck edge highlight
    for (let k = 0; k < 6; k++) {
      const t2 = (tt * (0.1 + 0.02 * k) + k * 0.17) % 1, sx = t2 * (hwW + 20) - 10, yy = road(sx);
      ctx.fillStyle = k % 2 ? 'rgba(255,240,200,0.9)' : 'rgba(224,70,60,0.9)';
      ctx.fillRect(hwX + sx, yy - 1.4, 1.4, 1.1);
    }
    ctx.restore();
    // distant slow searchlight sweeping the sky
    const sweep = a.x + w.w * (0.5 + 0.45 * Math.sin(tt * 0.35));
    const sl = ctx.createLinearGradient(sweep, a.y + w.h, sweep + Math.sin(tt * 0.35) * 20, a.y);
    sl.addColorStop(0, 'rgba(150,180,210,0.10)'); sl.addColorStop(1, 'rgba(150,180,210,0)');
    ctx.fillStyle = sl; ctx.beginPath(); ctx.moveTo(sweep - 2, a.y + w.h); ctx.lineTo(sweep + 14, a.y); ctx.lineTo(sweep + 22, a.y); ctx.lineTo(sweep + 6, a.y + w.h); ctx.closePath(); ctx.fill();
    // ground traffic ribbon
    for (let i = 0; i < 8; i++) { const txp = a.x + ((tt * 24 + i * 78) % (w.w + 40)) - 20; ctx.fillStyle = i % 2 ? 'rgba(224,58,48,0.7)' : 'rgba(255,220,150,0.7)'; ctx.fillRect(txp, a.y + w.h - 5, 3, 1.4); }
    // FLYING CARS — small dark hulls with red/white running lights, different lanes + speeds
    for (let i = 0; i < 3; i++) {
      const dir = i % 2 ? 1 : -1;
      const span = w.w + 60;
      const raw = (tt * (10 + i * 6) + i * 140) % span;
      const fx = dir > 0 ? a.x - 30 + raw : a.x + w.w + 30 - raw;
      const fy = a.y + 6 + i * 9;
      ctx.fillStyle = '#05070c'; ctx.fillRect(fx - 3 * dir, fy - 1, 6, 2);      // hull
      ctx.fillStyle = 'rgba(180,200,220,0.6)'; ctx.fillRect(fx + 2 * dir, fy - 0.6, 1.2, 1.2); // canopy glint
      ctx.fillStyle = 'rgba(255,70,60,0.9)'; ctx.fillRect(fx - 3 * dir, fy - 0.5, 1, 1);       // tail light
      ctx.fillStyle = 'rgba(150,180,210,0.14)'; ctx.fillRect(fx - 8 * dir, fy - 0.3, 6, 0.6);  // faint jet trail
    }
    // rain
    ctx.strokeStyle = 'rgba(150,170,200,0.28)'; ctx.lineWidth = 0.7;
    for (let i = 0; i < 30; i++) { const rx = a.x + ((i * 61 + tt * 220) % w.w), ry = a.y + ((i * 43 + tt * 260) % w.h); ctx.beginPath(); ctx.moveTo(rx, ry); ctx.lineTo(rx - 1.4, ry + 5); ctx.stroke(); }
    ctx.restore();
    // mullions + frame + interior sill (with a soft light spill onto the floor)
    ctx.strokeStyle = '#2a2e38'; ctx.lineWidth = 2; ctx.strokeRect(a.x, a.y, w.w, w.h);
    ctx.lineWidth = 1; for (let mx = a.x + w.w / 4; mx < a.x + w.w; mx += w.w / 4) { ctx.beginPath(); ctx.moveTo(mx, a.y); ctx.lineTo(mx, a.y + w.h); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(a.x, a.y + w.h / 2); ctx.lineTo(a.x + w.w, a.y + w.h / 2); ctx.stroke();
    ctx.fillStyle = '#1a1d24'; ctx.fillRect(a.x - 4, a.y + w.h, w.w + 8, 5);        // sill
    ctx.fillStyle = 'rgba(150,170,200,0.06)'; ctx.beginPath(); ctx.moveTo(a.x, a.y + w.h + 5); ctx.lineTo(a.x + w.w, a.y + w.h + 5); ctx.lineTo(a.x + w.w + 18, a.y + w.h + 26); ctx.lineTo(a.x - 18, a.y + w.h + 26); ctx.closePath(); ctx.fill();
  }

  // ── Spectator benches flanking the cage (mirror pair) ──
  if (L.BENCHES) for (const bn of L.BENCHES) {
    const a = worldToScreen(bn.x, bn.y);
    ctx.fillStyle = '#181b21'; ctx.fillRect(a.x, a.y, bn.w, bn.h);
    ctx.fillStyle = '#22252d'; ctx.fillRect(a.x - 2, a.y, 3, bn.h);
    if (bn.watcher) _drawLoungeNpc(bn.x + (bn.x < AXIS ? 12 : -12), bn.y + bn.h / 2, bn.watcher, false);
  }

  // ── EXHIBITION cage — glass drum housing the elite duel; the duellists render as bots ──
  if (L.EXHIBITION) {
    const E = L.EXHIBITION, a = worldToScreen(E.x, E.y);
    // glass walls (semi-transparent) + steel frame
    ctx.fillStyle = 'rgba(120,150,180,0.06)'; ctx.fillRect(a.x, a.y, E.w, E.h);
    ctx.strokeStyle = '#3a3f4a'; ctx.lineWidth = 3; ctx.strokeRect(a.x + 1.5, a.y + 1.5, E.w - 3, E.h - 3);
    ctx.strokeStyle = 'rgba(180,200,225,0.18)'; ctx.lineWidth = 1;
    for (let gx = a.x + E.w / 4; gx < a.x + E.w; gx += E.w / 4) { ctx.beginPath(); ctx.moveTo(gx, a.y); ctx.lineTo(gx, a.y + E.h); ctx.stroke(); }
    // floor ring inside the cage
    ctx.strokeStyle = 'rgba(224,58,48,0.25)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.ellipse(a.x + E.w / 2, a.y + E.h * 0.62, E.w * 0.34, E.h * 0.22, 0, 0, Math.PI * 2); ctx.stroke();
    // header sign
    if (E.sign) {
      const s = worldToScreen(E.sign.x, E.sign.y);
      ctx.fillStyle = 'rgba(6,8,12,0.95)'; const sw = 92;
      ctx.fillRect(s.x - sw / 2, s.y - 9, sw, 16);
      ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1; ctx.strokeRect(s.x - sw / 2 + 0.5, s.y - 8.5, sw - 1, 15);
      ctx.save(); ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 6;
      ctx.fillStyle = '#fff'; ctx.font = "bold 8px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(E.sign.text, s.x, s.y); ctx.restore();
      // pulsing LIVE dot
      const on = Math.sin(tt * 3) > 0;
      ctx.fillStyle = on ? '#5ae078' : '#1a3a24'; ctx.beginPath(); ctx.arc(s.x + sw / 2 - 4, s.y, 2, 0, Math.PI * 2); ctx.fill();
      ctx.textBaseline = 'alphabetic';
    }
    // top glass glare
    ctx.fillStyle = 'rgba(200,215,235,0.05)'; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(a.x + E.w, a.y); ctx.lineTo(a.x + E.w - 20, a.y + 18); ctx.lineTo(a.x + 20, a.y + 18); ctx.closePath(); ctx.fill();
  }

  // ── Twin leaderboards flanking the door (mirror pair) ──
  if (L.LEADERBOARDS) {
    const ops = [];
    _identities.forEach(v => { if (v && !v.isBot && v.name) ops.push(v); });
    ops.sort((p, q) => (q.streak || 0) - (p.streak || 0));
    for (const b of L.LEADERBOARDS) {
      const a = worldToScreen(b.x, b.y);
      ctx.fillStyle = '#070a10'; ctx.fillRect(a.x, a.y, b.w, b.h);
      ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1.5; ctx.strokeRect(a.x + 0.5, a.y + 0.5, b.w - 1, b.h - 1);
      ctx.save(); ctx.shadowColor = 'rgba(224,58,48,0.5)'; ctx.shadowBlur = 5;
      ctx.fillStyle = '#e03a30'; ctx.font = "bold 6px 'Courier New'"; ctx.textAlign = 'center';
      ctx.fillText(b.title, a.x + b.w / 2, a.y + 10); ctx.restore();
      ctx.strokeStyle = 'rgba(224,58,48,0.3)'; ctx.beginPath(); ctx.moveTo(a.x + 6, a.y + 14); ctx.lineTo(a.x + b.w - 6, a.y + 14); ctx.stroke();
      if (b.kind === 'kills') {
        // featured elite duellists (exclusive)
        ctx.font = "6px 'Courier New'"; ctx.textAlign = 'left';
        const d = (C.LOBBY.EXHIBITION && C.LOBBY.EXHIBITION.duellists) || [];
        for (let i = 0; i < d.length; i++) { ctx.fillStyle = i ? '#7ad0ff' : '#e6c25a'; ctx.fillText('\u2726 ' + d[i].name, a.x + 8, a.y + 28 + i * 12); }
        ctx.fillStyle = '#5a6270'; ctx.fillText('exhibition · live', a.x + 8, a.y + b.h - 6);
      } else {
        ctx.font = "6px 'Courier New'";
        for (let i = 0; i < 4; i++) {
          const y = a.y + 26 + i * 9.4, r = ops[i];
          ctx.textAlign = 'left'; ctx.fillStyle = i === 0 ? '#ffd040' : '#9aa0aa'; ctx.fillText((i + 1) + '.', a.x + 7, y);
          ctx.fillStyle = r ? (i === 0 ? '#fff' : '#c8ccd4') : '#33333a'; ctx.fillText(r ? String(r.name).slice(0, 9) : '\u2014', a.x + 17, y);
          if (r) { ctx.textAlign = 'right'; ctx.fillStyle = '#8a8f98'; ctx.fillText((r.streak || 0) + '\u2691', a.x + b.w - 7, y); }
        }
      }
    }
  }

  // ── Function statues — suited operators on plinths (mirror-paired on the side walls) ──
  if (L.STATIONS) for (const st of L.STATIONS) {
    if (st.role === 'register' && !isGuest) continue;
    _drawStatue(st.x, st.y, st.gear, st.name, st.caption);
  }

  // ── Revolving door — rotating cross in a glass drum at the south gap ──
  if (L.REVOLVING_DOOR) {
    // plain open doorway (revolving door removed) — just a threshold with side posts
    const d = L.REVOLVING_DOOR, a = worldToScreen(d.x, d.y);
    ctx.fillStyle = '#2a2e36'; ctx.fillRect(a.x - 3, a.y - 2, 4, d.h + 4); ctx.fillRect(a.x + d.w - 1, a.y - 2, 4, d.h + 4);
    ctx.fillStyle = 'rgba(224,58,48,0.25)'; ctx.fillRect(a.x, a.y + d.h / 2 - 1, d.w, 2);
  }
}

// A function station rendered as a carved, suited operator statue on a lit plinth.
function _drawStatue(x, y, gear, name, caption) {
  // Render an ACTUAL in-game character (true to size, same model as everyone) at the post,
  // suited up, facing into the room — then a clean name plaque beneath.
  const glow = 0.5 + 0.3 * Math.sin(Date.now() / 600 + x);
  const face = x < 1560 ? 0.42 : Math.PI - 0.42;   // angle inward, slightly downward
  const pseudo = {
    id: '__station_' + name, x, y, angle: face, alive: true, hp: 100, maxHP: 100,
    bodyType: 'agent_m', headType: 'sharp_m', gear,
    skinColor: '#d8b48c', hairColor: '#141418', bodyColor: '#08080b', accentColor: '#e03a30',
    weapon: 'pistol', ammo: 12, role: 'station', name: null, streak: 0, coins: 0, vehicleId: null,
  };
  try { _drawPlayer(pseudo); } catch (e) {}

  const a = worldToScreen(x, y);
  ctx.font = "7px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const tw = ctx.measureText(name).width + 8;
  ctx.fillStyle = 'rgba(6,7,10,0.94)'; ctx.fillRect(a.x - tw / 2, a.y + 17, tw, 11);
  ctx.fillStyle = '#e03a30'; ctx.fillRect(a.x - tw / 2, a.y + 17, 1.6, 11);   // brand tab
  ctx.fillStyle = '#eef0f4'; ctx.fillText(name, a.x + 0.8, a.y + 22.8);
  ctx.textBaseline = 'alphabetic';
  if (caption) {
    const pulse = 0.72 + 0.28 * Math.sin(Date.now() / 700 + x);
    ctx.font = "bold 7px 'Courier New'"; ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillText(caption, a.x + 0.6, a.y - 25.4);
    ctx.fillStyle = `rgba(255,255,255,${pulse})`; ctx.fillText(caption, a.x, a.y - 26);
  }
}

// A suited musician (piano or saxophone) with drifting notes — light live music.
function _drawMusician(x, y, instrument, accent) {
  accent = accent || '#e03a30';
  const tt = Date.now() / 1000, a = worldToScreen(x, y);
  ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.beginPath(); ctx.ellipse(a.x, a.y + 8, 8, 3, 0, 0, Math.PI * 2); ctx.fill();
  if (instrument === 'piano') {
    ctx.fillStyle = '#0a0a0c'; ctx.fillRect(a.x + 6, a.y - 6, 26, 16);
    ctx.fillStyle = '#141418'; ctx.fillRect(a.x + 4, a.y - 8, 30, 5);
    ctx.fillStyle = '#e8e6de'; ctx.fillRect(a.x + 8, a.y + 8, 22, 4);
    ctx.fillStyle = '#111'; for (let i = 0; i < 9; i++) ctx.fillRect(a.x + 9 + i * 2.4, a.y + 8, 1, 2.6);
    ctx.strokeStyle = '#26262c'; ctx.lineWidth = 1; ctx.strokeRect(a.x + 6.5, a.y - 6.5, 25, 16.5);
  }
  const SUIT = '#24262c', SKIN = '#d8b48c';
  ctx.fillStyle = SUIT; ctx.fillRect(a.x - 4, a.y - 4, 7, 10);
  ctx.fillStyle = '#e8e8ee'; ctx.fillRect(a.x - 1, a.y - 4, 1.4, 6);
  ctx.fillStyle = accent; ctx.fillRect(a.x - 0.6, a.y - 4, 0.9, 4);
  ctx.fillStyle = SKIN; ctx.beginPath(); ctx.arc(a.x - 0.5, a.y - 7, 2.8, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#141418'; ctx.fillRect(a.x - 3, a.y - 9.4, 5.4, 2);
  if (instrument === 'sax') {
    ctx.strokeStyle = '#e6c25a'; ctx.lineWidth = 2; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(a.x + 1, a.y - 6); ctx.quadraticCurveTo(a.x + 7, a.y - 2, a.x + 6, a.y + 4); ctx.stroke();
    ctx.fillStyle = '#e6c25a'; ctx.beginPath(); ctx.arc(a.x + 6, a.y + 5, 2.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#8a6a1e'; ctx.beginPath(); ctx.arc(a.x + 6, a.y + 5, 1.1, 0, Math.PI * 2); ctx.fill();
    ctx.lineCap = 'butt';
  } else {
    ctx.fillStyle = SKIN; ctx.fillRect(a.x + 2, a.y + 6, 2, 2); ctx.fillRect(a.x + 5, a.y + 6, 2, 2);
  }
  ctx.textAlign = 'center'; ctx.font = '7px serif';
  for (let i = 0; i < 3; i++) { const ph = (tt * 0.7 + i * 0.4) % 1; ctx.globalAlpha = 0.6 * (1 - ph); ctx.fillStyle = accent; ctx.fillText(i % 2 ? '\u266a' : '\u266b', a.x + (instrument === 'sax' ? 9 : 19) + Math.sin(ph * 6 + i) * 5, a.y - 8 - ph * 20); }
  ctx.globalAlpha = 1;
}

function _drawLoungeNpc(x, y, color, seated) {
  const sway = Math.sin(Date.now() / 700 + x) * 1.0;
  const a = worldToScreen(x, y + sway);
  ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.beginPath(); ctx.ellipse(a.x, a.y + 7, 6, 2.4, 0, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = color || '#8a8f98'; ctx.fillRect(a.x - 3.4, a.y - 2, 6.8, seated ? 7 : 9);
  ctx.fillStyle = '#d8b48c'; ctx.beginPath(); ctx.arc(a.x, a.y - 5, 2.6, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#141418'; ctx.fillRect(a.x - 2.6, a.y - 7.4, 5.2, 2);
}

function _drawWorld(walls) {
  // Scene isolation: when in CTF, draw ONLY the CTF world (never the overworld) and vice
  // versa. Prevents any overlap/bleed between the two scenes.
  // (background cleared by loop before scale transform)

  // Base world floor (covers all walkable areas inside perimeter)
  const P = C.PERIMETER;
  _drawFloor({x:P.x, y:P.y, w:P.w, h:P.h}, 'lobby');

  // Lobby region — overlay slightly warmer tone with carpet accents
  const lobby = C.LOBBY;
  // Performance: skip lobby/megacity decor entirely when in spar fight
  const _meSnap = snapshot.players.find(p => p.id === myId);
  const _inSparFight = !!(_meSnap && _meSnap.matchKey && _meSnap.role === 'fighter');
  _drawFloor({x:lobby.x, y:lobby.y, w:lobby.w, h:lobby.h}, 'lobby');
  if (!_inSparFight) _drawSafehouse(lobby);

  // ── MEGACITY SKYLINE (decorative background) ──
  if (lobby.MEGACITY && !_inSparFight && _visibleRect(lobby.x, lobby.y - 140, lobby.w, 160, 60)) {
    const mc = lobby.MEGACITY;
    const tt = Date.now() / 1000;
    // Skyline (drawn UPWARD from y baseline = top edge of lobby; renders OUTSIDE lobby into spar gap)
    if (mc.SKYLINE) {
      // Faux-3D extrusion — buildings rise toward the viewer using oblique projection.
      // Each building: a front face (tall, lit windows), a roof parallelogram (top), and a
      // right-side face (darker, depth). Depth offset scales with height so taller = more lean.
      for (const b of mc.SKYLINE) {
        if (!b._cache) {
          const cols = Math.max(3, Math.floor(b.w / 9));
          const rows = b.windows;
          const lits = [];
          for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
              const seed = (col * 3 + row * 7 + b.x) % 13;
              if (seed > 6) lits.push({col, row});
            }
          }
          b._cache = { cols, rows, lits, cellW: b.w / cols, cellH: b.h / rows };
        }
        const bc = b._cache;
        // Depth offset — oblique lean up-right. Taller buildings lean more (parallax cue).
        const depth = Math.round(b.h * 0.16);
        // a = top-left of the FRONT face (building base is at b.y, rises to b.y - b.h)
        const front = worldToScreen(b.x, b.y - b.h);
        const baseY = front.y + b.h;

        // ---- 1. Ground shadow (long, toward viewer-left) ----
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        ctx.beginPath();
        ctx.moveTo(front.x - 3, baseY);
        ctx.lineTo(front.x + b.w - 3, baseY);
        ctx.lineTo(front.x + b.w + depth - 3, baseY + 5);
        ctx.lineTo(front.x + depth - 3, baseY + 5);
        ctx.closePath(); ctx.fill();

        // ---- 2. Right side face (extruded depth — darkest) ----
        ctx.fillStyle = _shade(b.color, -0.45);
        ctx.beginPath();
        ctx.moveTo(front.x + b.w, front.y);               // front top-right
        ctx.lineTo(front.x + b.w + depth, front.y - depth); // back top-right
        ctx.lineTo(front.x + b.w + depth, baseY - depth);   // back bottom-right
        ctx.lineTo(front.x + b.w, baseY);                   // front bottom-right
        ctx.closePath(); ctx.fill();

        // ---- 3. Roof parallelogram (top face — lit by "sky", lightest) ----
        ctx.fillStyle = _shade(b.color, 0.35);
        ctx.beginPath();
        ctx.moveTo(front.x, front.y);                       // front top-left
        ctx.lineTo(front.x + depth, front.y - depth);       // back top-left
        ctx.lineTo(front.x + b.w + depth, front.y - depth); // back top-right
        ctx.lineTo(front.x + b.w, front.y);                 // front top-right
        ctx.closePath(); ctx.fill();
        // roof edge highlight
        ctx.strokeStyle = 'rgba(150,160,190,0.3)'; ctx.lineWidth = 1;
        ctx.stroke();

        // ---- 4. Front face (main, with vertical light falloff) ----
        ctx.fillStyle = b.color;
        ctx.fillRect(front.x, front.y, b.w, b.h);
        // vertical gradient bands (cheap, no createGradient) — lighter top → darker base
        ctx.fillStyle = 'rgba(255,255,255,0.05)';
        ctx.fillRect(front.x, front.y, b.w, b.h * 0.18);
        ctx.fillStyle = 'rgba(0,0,0,0.45)';
        ctx.fillRect(front.x, front.y + b.h * 0.62, b.w, b.h * 0.38);
        // left vertical edge highlight (catches light)
        ctx.fillStyle = 'rgba(150,160,190,0.22)';
        ctx.fillRect(front.x, front.y, 1, b.h);
        // right vertical edge shadow (meets the depth face)
        ctx.fillStyle = 'rgba(0,0,0,0.4)';
        ctx.fillRect(front.x + b.w - 1, front.y, 1, b.h);

        // ---- 5. Lit windows on front face ----
        const flicker = (Math.sin(tt * 1.2 + b.x * 0.01) + 1) / 2;
        ctx.fillStyle = `rgba(255, 205, 110, ${0.32 + flicker * 0.4})`;
        for (let i = 0; i < bc.lits.length; i++) {
          const w = bc.lits[i];
          ctx.fillRect(front.x + w.col * bc.cellW + 1.5, front.y + w.row * bc.cellH + 1.5, bc.cellW - 3, bc.cellH - 3);
        }
        // a few windows on the depth face too (sells the 3D)
        ctx.fillStyle = `rgba(255, 195, 100, ${0.18 + flicker * 0.2})`;
        for (let row = 1; row < bc.rows; row += 2) {
          const wy = front.y + row * bc.cellH - depth * (row / bc.rows);
          ctx.fillRect(front.x + b.w + 2, wy, depth - 3, bc.cellH - 4);
        }

        // ---- 6. Rooftop antenna + blinking aviation light ----
        const cxRoof = front.x + b.w/2 + depth/2;
        const cyRoof = front.y - depth/2;
        ctx.strokeStyle = '#0a0a0a'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(cxRoof, cyRoof); ctx.lineTo(cxRoof, cyRoof - 8); ctx.stroke();
        ctx.fillStyle = `rgba(224, 58, 48, ${0.4 + 0.6 * Math.sin(tt * 4 + b.x)})`;
        ctx.fillRect(cxRoof - 1, cyRoof - 10, 2, 2);

        // ---- 7. GROUND-LEVEL STOREFRONT BASE (anchors the tower to the street) ----
        // A lit ground floor with a recessed entrance — makes the building grow FROM the floor.
        const groundY = front.y + b.h;
        // Storefront facade strip (slightly wider than the tower, darker concrete)
        ctx.fillStyle = '#0c0c10';
        ctx.fillRect(front.x - 2, groundY - 16, b.w + 4, 16);
        // lit storefront windows at street level (warm interior glow)
        const storeGlow = 0.4 + 0.3 * ((Math.sin(tt * 0.8 + b.x * 0.02) + 1) / 2);
        ctx.fillStyle = `rgba(255, 200, 120, ${storeGlow})`;
        const bays = Math.max(2, Math.floor(b.w / 22));
        const bayW = (b.w - 8) / bays;
        for (let s = 0; s < bays; s++) {
          ctx.fillRect(front.x + 4 + s * bayW + 2, groundY - 13, bayW - 6, 9);
        }
        // entrance recess (center, dark)
        ctx.fillStyle = '#050507';
        ctx.fillRect(front.x + b.w/2 - 7, groundY - 16, 14, 16);
        ctx.fillStyle = `rgba(224,58,48,${0.5 + 0.3 * Math.sin(tt*2 + b.x)})`;
        ctx.fillRect(front.x + b.w/2 - 7, groundY - 16, 14, 1); // red lintel light
        // sill ledge catching top-left light
        ctx.fillStyle = 'rgba(150,160,190,0.18)';
        ctx.fillRect(front.x - 2, groundY - 16, b.w + 4, 1);
        // ---- light spill from storefront onto the street floor below ----
        _lightSpill(front.x + b.w/2, groundY + 6, b.w * 0.7, '#ffb060', 0.10 + storeGlow * 0.06);
      }
    }
    // Billboards (cycling text frames)
    if (mc.BILLBOARDS) {
      for (const bb of mc.BILLBOARDS) {
        const ba = worldToScreen(bb.x, bb.y - bb.h);
        // dark frame
        ctx.fillStyle = '#000';
        ctx.fillRect(ba.x - 2, ba.y - 2, bb.w + 4, bb.h + 4);
        // screen
        ctx.fillStyle = 'rgba(10,10,16,0.96)';
        ctx.fillRect(ba.x, ba.y, bb.w, bb.h);
        // pulsing color glow border
        const glow = 0.65 + 0.35 * Math.sin(tt * 1.5 + bb.x);
        ctx.strokeStyle = bb.color;
        ctx.globalAlpha = glow;
        ctx.lineWidth = 2;
        ctx.strokeRect(ba.x + 0.5, ba.y + 0.5, bb.w - 1, bb.h - 1);
        ctx.globalAlpha = 1;
        // animated text frame
        const frameIdx = Math.floor(tt / 2.5) % bb.frames.length;
        const text = bb.frames[frameIdx];
        ctx.fillStyle = bb.color;
        ctx.font = 'bold 11px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(text, ba.x + bb.w/2, ba.y + bb.h/2);
        // scan lines
        ctx.fillStyle = `rgba(0,0,0,0.18)`;
        for (let sy = 0; sy < bb.h; sy += 4) {
          ctx.fillRect(ba.x, ba.y + sy, bb.w, 1);
        }
        // support pole
        ctx.fillStyle = '#1a1a1a';
        ctx.fillRect(ba.x + bb.w/2 - 1, ba.y + bb.h, 2, 18);
      }
    }
    // Drones DISABLED for perf (heavy per-frame anim, low gameplay value)
    if (false && mc.DRONES) {
      for (let i = 0; i < mc.DRONES.length; i++) {
        const dr = mc.DRONES[i];
        const dx = (dr.x + tt * dr.speed) % 3040;
        const actualX = dx < 0 ? dx + 3040 : dx;
        const da = worldToScreen(actualX, dr.y - dr.alt + Math.sin(tt * 2 + i) * 4);
        // body
        ctx.fillStyle = '#1a1a1a';
        ctx.fillRect(da.x - 5, da.y - 1, 10, 3);
        // wings/propellers (rotating)
        ctx.fillStyle = '#3a3a3a';
        const w = 1 + Math.abs(Math.sin(tt * 30 + i)) * 3;
        ctx.fillRect(da.x - 7, da.y - 0.5, w, 1);
        ctx.fillRect(da.x + 7 - w, da.y - 0.5, w, 1);
        // red beacon
        ctx.fillStyle = `rgba(224, 58, 48, ${0.6 + 0.4 * Math.sin(tt * 5 + i)})`;
        ctx.fillRect(da.x - 0.5, da.y - 0.5, 1, 1);
        // headlight beam
        ctx.fillStyle = 'rgba(255, 240, 200, 0.12)';
        ctx.beginPath();
        ctx.moveTo(da.x + (dr.speed > 0 ? 4 : -4), da.y);
        ctx.lineTo(da.x + (dr.speed > 0 ? 18 : -18), da.y - 6);
        ctx.lineTo(da.x + (dr.speed > 0 ? 18 : -18), da.y + 6);
        ctx.closePath();
        ctx.fill();
      }
    }
    // Steam vents (animated rising smoke)
    if (mc.VENTS) {
      for (let i = 0; i < mc.VENTS.length; i++) {
        const v = mc.VENTS[i];
        const va = worldToScreen(v.x, v.y);
        // grate
        ctx.fillStyle = '#0a0a0a';
        ctx.fillRect(va.x - 6, va.y - 1, 12, 3);
        ctx.fillStyle = '#1a1a1a';
        ctx.fillRect(va.x - 5, va.y - 1, 10, 1);
        // steam billow (3 puffs)
        for (let p = 0; p < 3; p++) {
          const ph = (tt * 0.5 + p * 0.4 + i * 0.2) % 1;
          const sx = va.x + Math.sin(tt + p) * 4;
          const sy = va.y - ph * 30;
          const r = 4 + ph * 8;
          ctx.fillStyle = `rgba(180, 180, 200, ${(1 - ph) * 0.18})`;
          ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI*2); ctx.fill();
        }
      }
    }
    // Grid lines (subtle horizontal city-grid texture)
    if (mc.GRID_LINES) {
      for (const g of mc.GRID_LINES) {
        const ga = worldToScreen(g.x, g.y);
        ctx.fillStyle = 'rgba(80, 100, 140, 0.12)';
        ctx.fillRect(ga.x, ga.y, g.w, g.h);
      }
    }
  }

  // Spar rooms — futuristic arena tiles + center medallion
  for (const k in C.SPAR_ROOMS) {
    const r = C.SPAR_ROOMS[k];
    if (!_visibleRect(r.x, r.y - 40, r.w, r.h + 120, 80)) continue; // skip off-screen arenas
    _drawFloor(r.floor, 'arena');
    if (r.cityWindow) { const cw = r.cityWindow; _drawCityWindow(cw.x, cw.y, cw.w, cw.h, cw.seed, cw.feature); }
    // Spar obstacles — brutalist concrete cover blocks
    if (r.obstacles) {
      for (const o of r.obstacles) {
        const oa = worldToScreen(o.x, o.y);
        ctx.fillStyle = 'rgba(0,0,0,0.7)';
        ctx.fillRect(oa.x + 2, oa.y + 4, o.w, o.h);
        const og = ctx.createLinearGradient(0, oa.y, 0, oa.y + o.h);
        og.addColorStop(0, '#2a2a2a'); og.addColorStop(0.5, '#1a1a1a'); og.addColorStop(1, '#080808');
        ctx.fillStyle = og;
        ctx.fillRect(oa.x, oa.y, o.w, o.h);
        ctx.fillStyle = '#3a3a3a';
        ctx.fillRect(oa.x, oa.y, o.w, 1);
        ctx.fillStyle = '#e03a30';
        ctx.fillRect(oa.x + (o.w/2 | 0), oa.y + 1, 1, o.h - 2);
      }
    }
    // Queue marker pad — futuristic neon hex pad just outside the south wall
    if (r.queueMarker) {
      const qm = worldToScreen(r.queueMarker.x, r.queueMarker.y);
      const pulse = 0.65 + 0.35 * Math.sin(Date.now()/300);
      // floor glow pool
      const ppool = ctx.createRadialGradient(qm.x, qm.y, 0, qm.x, qm.y, 38);
      ppool.addColorStop(0, r.neon.color + (Math.floor(pulse*0xa0).toString(16).padStart(2,'0')));
      ppool.addColorStop(1, r.neon.color + '00');
      ctx.fillStyle = ppool;
      ctx.fillRect(qm.x - 40, qm.y - 40, 80, 80);
      // hex pad
      ctx.save();
      ctx.translate(qm.x, qm.y);
      ctx.strokeStyle = r.neon.color; ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = i * Math.PI/3;
        const px = Math.cos(a) * 18, py = Math.sin(a) * 18;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath(); ctx.stroke();
      // inner symbol
      ctx.fillStyle = r.neon.color;
      ctx.font = 'bold 14px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('▲', 0, 0);
      ctx.restore();
    }
    // center arena medallion (concentric rings + faint room name)
    const cx = r.floor.x + r.floor.w/2, cy = r.floor.y + r.floor.h/2;
    const cs = worldToScreen(cx, cy);
    ctx.save();
    const pool = ctx.createRadialGradient(cs.x, cs.y, 0, cs.x, cs.y, 90);
    pool.addColorStop(0, r.neon.color + '20');
    pool.addColorStop(1, r.neon.color + '00');
    ctx.fillStyle = pool;
    ctx.fillRect(cs.x - 90, cs.y - 90, 180, 180);
    ctx.strokeStyle = r.neon.color + '50'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cs.x, cs.y, 50, 0, Math.PI*2); ctx.stroke();
    ctx.strokeStyle = r.neon.color + '28';
    ctx.beginPath(); ctx.arc(cs.x, cs.y, 72, 0, Math.PI*2); ctx.stroke();
    ctx.fillStyle = r.neon.color + '22';
    ctx.font = 'bold 26px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    if (!r.showdown) ctx.fillText(r.name.toUpperCase(), cs.x, cs.y);  // showdown is huge/open — the floating center name reads oddly
    ctx.restore();
    // (spar name / HP / description banners removed — no on-arena labels)

    // ── Sparrers Up Next queue board (futuristic LED panel) ──
    _drawQueueBoard(r, k);
  }

  // ── SAFE ZONE bubble (around spawn) ──
  // (no red safe-zone box — the safehouse walls + revolving door define the space now)

  // ── CENTRAL MONUMENT — tall faux-3D extruded landmark tower (rises behind spawn) ──
  if (lobby.CENTERPIECE) {
    const cp = lobby.CENTERPIECE;
    const tt = Date.now() / 1000;
    // The monument is a single imposing tower. cp.y = base, rises upward (north/off-screen-top).
    const towerW = 64;
    const towerH = 200;          // very tall — the city's centerpiece
    const depth = 28;            // strong oblique lean for dramatic height
    const baseCx = cp.x + cp.w/2;
    const front = worldToScreen(baseCx - towerW/2, cp.y - towerH);
    const baseY = front.y + towerH;

    // 1. Long ground shadow
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.beginPath();
    ctx.moveTo(front.x - 4, baseY);
    ctx.lineTo(front.x + towerW - 4, baseY);
    ctx.lineTo(front.x + towerW + depth + 6, baseY + 8);
    ctx.lineTo(front.x + depth - 2, baseY + 8);
    ctx.closePath(); ctx.fill();

    // 2. Right depth face (darkest)
    ctx.fillStyle = '#0a0a0c';
    ctx.beginPath();
    ctx.moveTo(front.x + towerW, front.y);
    ctx.lineTo(front.x + towerW + depth, front.y - depth);
    ctx.lineTo(front.x + towerW + depth, baseY - depth);
    ctx.lineTo(front.x + towerW, baseY);
    ctx.closePath(); ctx.fill();
    // red neon accent running up the depth-face corner
    const dp = 0.6 + 0.4 * Math.sin(tt * 2);
    ctx.fillStyle = `rgba(224,58,48,${dp * 0.5})`;
    ctx.fillRect(front.x + towerW + depth - 1, front.y - depth, 1.5, towerH);

    // 3. Roof (top face) — angled parallelogram, lighter
    ctx.fillStyle = '#26262e';
    ctx.beginPath();
    ctx.moveTo(front.x, front.y);
    ctx.lineTo(front.x + depth, front.y - depth);
    ctx.lineTo(front.x + towerW + depth, front.y - depth);
    ctx.lineTo(front.x + towerW, front.y);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(224,58,48,0.4)'; ctx.lineWidth = 1; ctx.stroke();

    // 4. Front face — near-black with vertical falloff
    ctx.fillStyle = '#141418';
    ctx.fillRect(front.x, front.y, towerW, towerH);
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.fillRect(front.x, front.y, towerW, towerH * 0.2);
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillRect(front.x, front.y + towerH * 0.65, towerW, towerH * 0.35);
    // left edge highlight
    ctx.fillStyle = 'rgba(160,170,200,0.2)';
    ctx.fillRect(front.x, front.y, 1, towerH);

    // 5. Central red neon spine + horizontal rib lights (the brand glow)
    const spinePulse = 0.6 + 0.4 * Math.sin(tt * 2);
    ctx.fillStyle = `rgba(224,58,48,${spinePulse})`;
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 10;
    ctx.fillRect(front.x + towerW/2 - 1.5, front.y + 8, 3, towerH - 16);
    ctx.shadowBlur = 0;
    // horizontal rib lights climbing the tower
    ctx.fillStyle = `rgba(224,58,48,${spinePulse * 0.5})`;
    for (let r = 0; r < 14; r++) {
      const ry = front.y + 14 + r * (towerH - 28) / 13;
      ctx.fillRect(front.x + 4, ry, towerW - 8, 1);
    }
    // small lit windows flanking the spine
    const wf = (Math.sin(tt * 1.5) + 1) / 2;
    ctx.fillStyle = `rgba(255,200,100,${0.25 + wf * 0.3})`;
    for (let r = 0; r < 13; r++) {
      const ry = front.y + 18 + r * (towerH - 32) / 12;
      ctx.fillRect(front.x + 10, ry, 8, 4);
      ctx.fillRect(front.x + towerW - 18, ry, 8, 4);
    }

    // 6. Crown — antenna mast with beacon + halo
    const crownX = front.x + towerW/2 + depth/2;
    const crownY = front.y - depth;
    ctx.strokeStyle = '#1a1a1a'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(crownX, crownY); ctx.lineTo(crownX, crownY - 22); ctx.stroke();
    const beacon = 0.4 + 0.6 * Math.abs(Math.sin(tt * 2.5));
    ctx.fillStyle = `rgba(224,58,48,${beacon})`;
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 14;
    ctx.beginPath(); ctx.arc(crownX, crownY - 24, 3, 0, Math.PI*2); ctx.fill();
    ctx.shadowBlur = 0;
    // beacon halo ring
    ctx.strokeStyle = `rgba(224,58,48,${beacon * 0.4})`; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(crownX, crownY - 24, 8 + beacon * 4, 0, Math.PI*2); ctx.stroke();

    // 7. Base plinth (grounds the tower)
    ctx.fillStyle = '#0a0a0c';
    ctx.fillRect(front.x - 6, baseY - 4, towerW + depth + 10, 8);
    ctx.fillStyle = `rgba(224,58,48,${spinePulse * 0.6})`;
    ctx.fillRect(front.x - 6, baseY - 4, towerW + depth + 10, 1);

    // 8. Light spill onto the plaza floor + wet-floor reflection of the red spine
    _lightSpill(front.x + towerW/2, baseY + 10, 140, '#e03a30', 0.10 + spinePulse * 0.05);
    // vertical reflection streak descending into the "wet" floor below the spine
    const reflG = ctx.createLinearGradient(0, baseY, 0, baseY + 70);
    reflG.addColorStop(0, `rgba(224,58,48,${spinePulse * 0.32})`);
    reflG.addColorStop(1, 'rgba(224,58,48,0)');
    ctx.fillStyle = reflG;
    ctx.fillRect(front.x + towerW/2 - 2, baseY, 4, 70);
  }

  // ── WET-FLOOR REFLECTION pass — major neon emitters streak down into the floor ──
  // (cheap, lobby-only; sells the "polished wet concrete" cyberpunk-brutalist surface)
  if (!_inSparFight && lobby.NEON_SIGNS) {
    const tt = Date.now() / 1000;
    for (const n of lobby.NEON_SIGNS) {
      if (!_visible(n.x, n.y, 60)) continue;
      const a = worldToScreen(n.x, n.y);
      const pulse = 0.5 + 0.3 * Math.sin(tt * 2 + n.x * 0.01);
      const rg = ctx.createLinearGradient(0, a.y + 4, 0, a.y + 44);
      rg.addColorStop(0, `rgba(216,216,216,${pulse * 0.14})`);
      rg.addColorStop(1, 'rgba(216,216,216,0)');
      ctx.fillStyle = rg;
      ctx.fillRect(a.x - 16, a.y + 4, 32, 40);
    }
  }

  // Chess tables (interactive — both lounge + spawn)
  const _drawChessTable = (ct, seats, opts) => {
    const tt2 = Date.now() / 1000;
    const cta = worldToScreen(ct.x, ct.y);
    if (ct.casino) {
      // A real-looking board: charcoal frame with a red inlay, coordinates, live pieces,
      // whose-turn + player names — so a match reads clearly from across the lounge.
      const bx0 = cta.x, by0 = cta.y, bs = ct.w, cell = bs / 8;
      const fr = 9;   // frame thickness
      ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(bx0 - fr + 3, by0 - fr + 4, bs + fr * 2, bs + fr * 2);
      // frame
      const fg = ctx.createLinearGradient(0, by0 - fr, 0, by0 + bs + fr);
      fg.addColorStop(0, '#2a2028'); fg.addColorStop(1, '#160f14');
      ctx.fillStyle = fg; ctx.fillRect(bx0 - fr, by0 - fr, bs + fr * 2, bs + fr * 2);
      ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1.4; ctx.strokeRect(bx0 - 2.5, by0 - 2.5, bs + 5, bs + 5);   // red inlay
      ctx.strokeStyle = '#3a2c34'; ctx.lineWidth = 1; ctx.strokeRect(bx0 - fr + 1, by0 - fr + 1, bs + fr * 2 - 2, bs + fr * 2 - 2);
      // squares
      for (let r = 0; r < 8; r++) for (let col = 0; col < 8; col++) {
        ctx.fillStyle = ((r + col) % 2) ? '#3c3c46' : '#d6d2c3';
        ctx.fillRect(bx0 + col * cell, by0 + r * cell, cell, cell);
      }
      // coordinates on the frame
      ctx.fillStyle = 'rgba(180,184,192,0.7)'; ctx.font = `${Math.max(4, cell * 0.34) | 0}px 'Courier New'`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (let i = 0; i < 8; i++) {
        ctx.fillText('abcdefgh'[i], bx0 + i * cell + cell / 2, by0 + bs + fr * 0.5);   // files (bottom)
        ctx.fillText(String(8 - i), bx0 - fr * 0.5, by0 + i * cell + cell / 2);        // ranks (left)
      }
      if (typeof chessState !== 'undefined' && chessState.board) {
        if (chessState.last) { const { fromR, fromC, toR, toC } = chessState.last; ctx.fillStyle = 'rgba(224,58,48,0.18)'; ctx.fillRect(bx0 + fromC * cell, by0 + fromR * cell, cell, cell); ctx.fillRect(bx0 + toC * cell, by0 + toR * cell, cell, cell); }
        for (let r = 0; r < 8; r++) for (let col = 0; col < 8; col++) {
          const pc = chessState.board[r][col]; if (!pc) continue;
          _drawChessPiece(bx0 + col * cell + cell / 2, by0 + r * cell + cell / 2, pc, cell);
        }
        if (chessState.last) { const { toR, toC } = chessState.last; ctx.strokeStyle = 'rgba(224,58,48,0.9)'; ctx.lineWidth = 1.4; ctx.strokeRect(bx0 + toC * cell + 0.7, by0 + toR * cell + 0.7, cell - 1.4, cell - 1.4); }
      }
      // player name plates on each side + whose-turn glow
      const seatsArr = seats || [];
      const nm = (typeof chessState !== 'undefined' && chessState.seats) ? chessState.seats : {};
      const plate = (sx, sy, label, active) => {
        const a = worldToScreen(sx, sy);
        ctx.font = "bold 6px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const tw = ctx.measureText(label).width + 8;
        ctx.fillStyle = 'rgba(8,9,13,0.92)'; ctx.fillRect(a.x - tw / 2, a.y - 20, tw, 11);
        ctx.strokeStyle = active ? '#e03a30' : '#3a3a44'; ctx.lineWidth = 1; ctx.strokeRect(a.x - tw / 2 + 0.5, a.y - 19.5, tw - 1, 10);
        ctx.fillStyle = active ? '#f0f0f4' : '#9aa0a8'; ctx.fillText(label, a.x, a.y - 14.5);
      };
      if (seatsArr[0]) plate(seatsArr[0].x, seatsArr[0].y, '♙ ' + (nm.wName || 'WHITE'), chessState && chessState.turn === 'w');
      if (seatsArr[1]) plate(seatsArr[1].x, seatsArr[1].y, '♟ ' + (nm.bName || 'BLACK'), chessState && chessState.turn === 'b');
      ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = 'rgba(210,214,222,0.85)'; ctx.font = "bold 7px 'Courier New'";
      ctx.fillText('♛ CHESS', bx0 + bs / 2, by0 - fr - 4);
      return;
    }
    if (ct.hologram) {
      // Hovering hologram chess — small floating board, no table
      const cx = cta.x + ct.w/2, cy = cta.y + ct.h/2;
      const lift = 2 * Math.sin(tt2 * 1.6);
      // Raised dais base — a squared brutalist plinth with a red lip (intentional design).
      const daisW = ct.w * 1.06, daisH = 10, daisY = cy + ct.h/2 + 2;
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(cx - daisW/2 + 3, daisY + 3, daisW, daisH);
      const dg = ctx.createLinearGradient(0, daisY, 0, daisY + daisH);
      dg.addColorStop(0, '#22232a'); dg.addColorStop(1, '#0c0c10');
      ctx.fillStyle = dg; ctx.fillRect(cx - daisW/2, daisY, daisW, daisH);
      ctx.fillStyle = '#e03a30'; ctx.fillRect(cx - daisW/2, daisY, daisW, 1.5);
      ctx.fillStyle = `rgba(150, 150, 160, ${0.4 + 0.2 * Math.sin(tt2 * 3)})`;
      ctx.fillRect(cx - ct.w * 0.42, daisY - 1, ct.w * 0.84, 1);
      // Holographic projection cone (subtle)
      const grad = ctx.createLinearGradient(cx, cy + ct.h/2 + 3, cx, cy - ct.h/2 - 2);
      grad.addColorStop(0, 'rgba(224, 58, 48, 0.14)');
      grad.addColorStop(1, 'rgba(224, 58, 48, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(cx - ct.w * 0.4, cy + ct.h/2 + 3);
      ctx.lineTo(cx + ct.w * 0.4, cy + ct.h/2 + 3);
      ctx.lineTo(cx + ct.w * 0.5, cy - ct.h/2);
      ctx.lineTo(cx - ct.w * 0.5, cy - ct.h/2);
      ctx.closePath(); ctx.fill();
      // Floating chess board (8x8 mini)
      const boardSz = ct.w * 0.9;
      const cellSz = boardSz / 8;
      const bx = cx - boardSz/2, by = cy - boardSz/2 + lift;
      ctx.globalAlpha = 0.9;
      for (let r = 0; r < 8; r++) for (let col = 0; col < 8; col++) {
        const dark = (r + col) % 2 === 1;
        ctx.fillStyle = dark ? 'rgba(14, 14, 18, 0.92)' : 'rgba(236, 236, 240, 0.85)';
        ctx.fillRect(bx + col * cellSz, by + r * cellSz, cellSz, cellSz);
      }
      ctx.globalAlpha = 1;
      // Live pieces on the floating board — so onlookers can watch the game in-world
      if (typeof chessState !== 'undefined' && chessState.board) {
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = `${Math.max(5, cellSz * 0.82) | 0}px serif`;
        for (let r = 0; r < 8; r++) for (let col = 0; col < 8; col++) {
          const pc = chessState.board[r][col]; if (!pc) continue;
          const g = (typeof CHESS_GLYPHS !== 'undefined' && CHESS_GLYPHS[pc]) || '';
          ctx.fillStyle = pc[0] === 'w' ? 'rgba(235,248,255,0.95)' : 'rgba(10,10,13,0.95)';
          ctx.fillText(g, bx + col * cellSz + cellSz/2, by + r * cellSz + cellSz/2);
        }
        // highlight last move
        if (chessState.last) {
          const { toR, toC } = chessState.last;
          ctx.strokeStyle = 'rgba(224,58,48,0.8)'; ctx.lineWidth = 1;
          ctx.strokeRect(bx + toC * cellSz, by + toR * cellSz, cellSz, cellSz);
        }
      }
      // Brand red border pulse + corner ticks (framed, intentional)
      ctx.strokeStyle = `rgba(224, 58, 48, ${0.5 + 0.3 * Math.sin(tt2 * 4)})`;
      ctx.lineWidth = 1;
      ctx.strokeRect(bx, by, boardSz, boardSz);
      ctx.strokeStyle = 'rgba(200,204,212,0.5)';
      const tk = Math.max(6, boardSz * 0.09);
      for (const [ox, oy, sx, sy] of [[0,0,1,1],[boardSz,0,-1,1],[0,boardSz,1,-1],[boardSz,boardSz,-1,-1]]) {
        ctx.beginPath();
        ctx.moveTo(bx + ox, by + oy + sy * tk); ctx.lineTo(bx + ox, by + oy); ctx.lineTo(bx + ox + sx * tk, by + oy);
        ctx.stroke();
      }
      // Title + live turn indicator below the dais
      ctx.textAlign = 'center';
      ctx.fillStyle = '#e8ecf2';
      ctx.font = "bold 11px 'Courier New'";
      ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 5;
      ctx.fillText('♛ CHESS ROOM', cx, daisY + daisH + 14);
      ctx.shadowBlur = 0;
      if (typeof chessState !== 'undefined' && chessState && chessState.board) {
        ctx.fillStyle = 'rgba(200,204,212,0.7)';
        ctx.font = "8px 'Courier New'";
        ctx.fillText((chessState.turn === 'w' ? 'WHITE' : 'BLACK') + ' TO MOVE', cx, daisY + daisH + 26);
      }
      // seats (small)
      if (seats) for (const s of seats) {
        const sa = worldToScreen(s.x, s.y);
        ctx.fillStyle = '#2a2a2a';
        ctx.beginPath(); ctx.arc(sa.x, sa.y, 4, 0, Math.PI*2); ctx.fill();
      }
      return;
    }
    // Old wood-table style fallback (unused now)
    ctx.fillStyle = `rgba(224, 58, 48, ${0.18 + 0.08 * Math.sin(tt2 * 2)})`;
    ctx.beginPath(); ctx.arc(cta.x + ct.w/2, cta.y + ct.h/2, ct.w * 0.85, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(cta.x, cta.y, ct.w, ct.h);
    if (seats) for (const s of seats) {
      const sa = worldToScreen(s.x, s.y);
      ctx.fillStyle = '#3a3a3a';
      ctx.beginPath(); ctx.arc(sa.x, sa.y, 6, 0, Math.PI*2); ctx.fill();
    }
  };
  // (chess table renders inside the Sky Lounge block below, on top of the lounge floor)

  // ── Glowing ATMs ──
  if (lobby.ATMS) {
    const tt = Date.now() / 1000;
    for (const atm of lobby.ATMS) {
      const a = worldToScreen(atm.x, atm.y);
      // shadow
      ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(a.x - 13, a.y - 13, 30, 36);
      // body
      const g = ctx.createLinearGradient(a.x - 15, a.y, a.x + 15, a.y);
      g.addColorStop(0, '#1a1a1a'); g.addColorStop(0.5, '#3a3a3a'); g.addColorStop(1, '#1a1a1a');
      ctx.fillStyle = g; ctx.fillRect(a.x - 15, a.y - 16, 30, 34);
      // screen glow
      const pulse = 0.7 + 0.3 * Math.sin(tt * 2);
      ctx.fillStyle = `rgba(80, 220, 255, ${pulse * 0.5})`;
      ctx.fillRect(a.x - 14, a.y - 15, 28, 14);
      // screen text
      ctx.fillStyle = '#a0e0ff'; ctx.font = 'bold 5px Courier New'; ctx.textAlign = 'center';
      ctx.fillText('ATM', a.x, a.y - 10);
      ctx.fillText('⌬⌬⌬', a.x, a.y - 4);
      // keypad
      ctx.fillStyle = '#0a0a0a'; ctx.fillRect(a.x - 12, a.y, 24, 14);
      ctx.fillStyle = '#3a3a3a';
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
        ctx.fillRect(a.x - 11 + c * 8, a.y + 1 + r * 4, 6, 3);
      }
      // led indicator
      ctx.fillStyle = `rgba(120, 220, 60, ${pulse})`;
      ctx.beginPath(); ctx.arc(a.x + 10, a.y - 14, 2, 0, Math.PI*2); ctx.fill();
    }
  }

  // ── Holograms (around spawn) ──
  if (lobby.HOLOGRAMS) {
    const tt = Date.now() / 1000;
    for (let i = 0; i < lobby.HOLOGRAMS.length; i++) {
      const h = lobby.HOLOGRAMS[i];
      const a = worldToScreen(h.x, h.y);
      const float = Math.sin(tt * 1.5 + i) * 3;
      const rot = tt * 0.6 + i * 1.2;
      ctx.save();
      ctx.translate(a.x, a.y + float);
      // Holo base disc (pulsing)
      const basePulse = 0.5 + 0.4 * Math.sin(tt * 3 + i);
      ctx.fillStyle = `rgba(150, 150, 160, ${basePulse * 0.30})`;
      ctx.beginPath(); ctx.ellipse(0, 16, 14, 4, 0, 0, Math.PI*2); ctx.fill();
      ctx.strokeStyle = `rgba(170, 170, 180, ${basePulse * 0.8})`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(0, 16, 14, 4, 0, 0, Math.PI*2); ctx.stroke();
      // Holo figure
      ctx.strokeStyle = `rgba(190, 190, 200, ${0.45 + 0.25 * Math.sin(tt * 4)})`;
      ctx.lineWidth = 1.5;
      ctx.rotate(rot);
      if (h.kind === 'fighter') {
        // Boxy combat figure
        ctx.beginPath();
        ctx.moveTo(-6, -10); ctx.lineTo(6, -10); ctx.lineTo(6, 4); ctx.lineTo(-6, 4); ctx.closePath();
        ctx.stroke();
        ctx.beginPath(); ctx.arc(0, -16, 5, 0, Math.PI*2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(-6, -2); ctx.lineTo(-12, 6); ctx.moveTo(6, -2); ctx.lineTo(12, 6); ctx.stroke();
      } else if (h.kind === 'vault') {
        // Vault box icon
        ctx.beginPath();
        ctx.rect(-8, -10, 16, 16);
        ctx.stroke();
        ctx.beginPath(); ctx.arc(0, -2, 4, 0, Math.PI*2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, -6); ctx.lineTo(0, 2); ctx.moveTo(-4, -2); ctx.lineTo(4, -2); ctx.stroke();
      } else if (h.kind === 'logo') {
        // VZ logo
        ctx.font = 'bold 16px Courier New'; ctx.textAlign = 'center';
        ctx.fillStyle = `rgba(170, 170, 180, ${0.7 + 0.3 * Math.sin(tt * 4)})`;
        ctx.fillText('VZ', 0, 0);
      }
      // Scan lines
      ctx.strokeStyle = `rgba(170, 170, 180, 0.25)`;
      ctx.lineWidth = 0.5;
      for (let sy = -16; sy < 8; sy += 3) {
        ctx.beginPath(); ctx.moveTo(-12, sy); ctx.lineTo(12, sy); ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ── Chess sign arrow (big, points east toward Sky Lounge) ──
  if (lobby.CHESS_ARROW) {
    const ca = lobby.CHESS_ARROW;
    const tt = Date.now() / 1000;
    const aa = worldToScreen(ca.x, ca.y);
    const pulse = 0.6 + 0.4 * Math.sin(tt * 2);
    // Background
    ctx.fillStyle = 'rgba(20, 20, 28, 0.92)';
    ctx.fillRect(aa.x - 80, aa.y - 14, 160, 28);
    ctx.strokeStyle = `rgba(224, 58, 48, ${pulse})`;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(aa.x - 79.5, aa.y - 13.5, 159, 27);
    ctx.fillStyle = '#e03a30'; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('♛ CHESS LOUNGE →', aa.x, aa.y);
  }

  // ── Glowing floor lamps (warm yellow halo on dark tiles) ──
  // LED guide strips on lobby floor — animated flow toward destination
  if (lobby.PATH_STRIPS) {
    const tt = Date.now() / 1000;
    for (const ps of lobby.PATH_STRIPS) {
      if (!_visibleRect(ps.x, ps.y, ps.w, ps.h, 30)) continue;
      const pa = worldToScreen(ps.x, ps.y);
      // Base strip (dim)
      ctx.fillStyle = ps.color + '40'; // ~25% alpha
      ctx.fillRect(pa.x, pa.y, ps.w, ps.h);
      // Animated flow segment that slides along the strip
      const isV = ps.h > ps.w;
      const len = isV ? ps.h : ps.w;
      const segLen = Math.min(30, len * 0.25);
      const t = (tt * 0.4) % 1;
      const off = t * len;
      ctx.fillStyle = ps.color;
      ctx.shadowColor = ps.color; ctx.shadowBlur = 4;
      if (isV) {
        const sy = Math.min(ps.h - segLen, off);
        ctx.fillRect(pa.x, pa.y + sy, ps.w, segLen);
      } else {
        const sx = Math.min(ps.w - segLen, off);
        ctx.fillRect(pa.x + sx, pa.y, segLen, ps.h);
      }
      ctx.shadowBlur = 0;
      // Label at endpoint
      if (ps.label) {
        ctx.fillStyle = ps.color;
        ctx.font = 'bold 7px Courier New';
        ctx.textAlign = 'center';
        if (isV) {
          ctx.fillText(ps.label, pa.x + ps.w/2, pa.y + (ps.label.includes('↑') ? -4 : ps.h + 10));
        } else {
          ctx.fillText(ps.label, pa.x + (ps.label.includes('◀') ? -4 : ps.w + 4), pa.y + ps.h/2 + 3);
          ctx.textAlign = ps.label.includes('◀') ? 'right' : 'left';
          ctx.fillText(ps.label, pa.x + (ps.label.includes('◀') ? -4 : ps.w + 4), pa.y + ps.h/2 + 3);
        }
        ctx.textAlign = 'center';
      }
    }
  }

  // MAGLEV TRAIN — a single sleek future-liner glides above the skyline on a lit rail.
  const _mega = lobby.MEGACITY;
  if (_mega && _mega.MONORAIL && !_inSparFight && _visibleRect(80, _mega.MONORAIL.trackY - 20, C.WORLD.W - 160, 50, 60)) {
    const trackY = _mega.MONORAIL.trackY;
    const trackA = worldToScreen(80, trackY);
    const trackLen = C.WORLD.W - 160;
    // Elevated guide-rail — thin, dark, with a faint red powered edge (brand).
    ctx.fillStyle = '#202028';
    ctx.fillRect(trackA.x, trackA.y, trackLen, 3);
    ctx.fillStyle = 'rgba(224,58,48,0.22)';
    ctx.fillRect(trackA.x, trackA.y + 3, trackLen, 1);
    // Minimal support pylons (thin, tapered) every 260px — less clutter than before.
    ctx.fillStyle = '#16161c';
    for (let px = 220; px < C.WORLD.W - 100; px += 260) {
      const pa = worldToScreen(px, trackY);
      ctx.fillRect(pa.x - 1, pa.y + 4, 2, 120);
      ctx.fillStyle = 'rgba(224,58,48,0.10)'; ctx.fillRect(pa.x - 1, pa.y + 4, 2, 3); ctx.fillStyle = '#16161c';
    }

    const trainW = 168, trainH = 15;
    const phase = ((Date.now() / 1000) * _mega.MONORAIL.speed) % (trackLen + trainW * 2);
    const trainX = 80 - trainW + phase;
    const ta = worldToScreen(trainX, trackY - trainH + 1);
    const x = ta.x, y = ta.y, W = trainW, H = trainH, nose = 26;

    // Soft maglev underglow (floats on light, not wheels).
    const ug = ctx.createLinearGradient(0, y + H, 0, y + H + 14);
    ug.addColorStop(0, 'rgba(120,190,255,0.30)');
    ug.addColorStop(1, 'rgba(120,190,255,0)');
    ctx.fillStyle = ug;
    ctx.fillRect(x + 6, y + H, W - nose, 12);

    // One continuous fuselage with a drawn-out aerodynamic nose (right-facing).
    ctx.beginPath();
    ctx.moveTo(x, y + 3);
    ctx.lineTo(x + W - nose, y);
    ctx.quadraticCurveTo(x + W - 4, y + 1, x + W, y + H / 2);   // nose tip
    ctx.quadraticCurveTo(x + W - 4, y + H - 1, x + W - nose, y + H);
    ctx.lineTo(x, y + H - 2);
    ctx.quadraticCurveTo(x - 5, y + H / 2, x, y + 3);            // tail cap
    ctx.closePath();
    const body = ctx.createLinearGradient(0, y, 0, y + H);
    body.addColorStop(0, '#3a3a44');
    body.addColorStop(0.5, '#22222a');
    body.addColorStop(1, '#141419');
    ctx.fillStyle = body; ctx.fill();

    // Brushed top highlight.
    ctx.fillStyle = 'rgba(200,210,230,0.10)';
    ctx.fillRect(x + 4, y + 1, W - nose - 6, 1.5);

    // Full-length red brand racing stripe.
    ctx.fillStyle = '#e03a30';
    ctx.fillRect(x + 4, y + H - 4, W - nose - 2, 1.6);

    // Continuous cyan LED window band with fine mullions — reads clean + high-tech.
    const winA = 0.55 + 0.35 * Math.sin(Date.now() / 500);
    const wx = x + 8, ww = W - nose - 12;
    ctx.fillStyle = `rgba(150,225,255,${winA})`;
    ctx.fillRect(wx, y + 4, ww, 5);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillRect(wx, y + 4, ww, 1);            // top gleam
    ctx.fillStyle = '#0d0f16';
    for (let m = wx + 9; m < wx + ww; m += 9) ctx.fillRect(m, y + 4, 1, 5);   // mullions

    // Nose forward light + projected beam.
    ctx.fillStyle = 'rgba(220,245,255,0.95)';
    ctx.beginPath(); ctx.arc(x + W - 4, y + H / 2, 1.6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(190,235,255,0.20)';
    ctx.beginPath();
    ctx.moveTo(x + W, y + H / 2 - 2);
    ctx.lineTo(x + W + 46, y + H / 2 - 5);
    ctx.lineTo(x + W + 46, y + H / 2 + 5);
    ctx.lineTo(x + W, y + H / 2 + 2);
    ctx.closePath(); ctx.fill();
  }

  // ── Glowing floor lamps (warm yellow halo on dark tiles) ──
  if (lobby.FLOOR_LAMPS) {
    const tt = Date.now() / 1000;
    for (let i = 0; i < lobby.FLOOR_LAMPS.length; i++) {
      const fl = lobby.FLOOR_LAMPS[i];
      if (!_visible(fl.x, fl.y, 50)) continue;
      const a = worldToScreen(fl.x, fl.y);
      const pulse = 0.78 + 0.18 * Math.sin(tt * 1.4 + i);
      // outer halo
      const grad = ctx.createRadialGradient(a.x, a.y, 0, a.x, a.y, 40);
      grad.addColorStop(0, `rgba(255, 200, 80, ${pulse * 0.55})`);
      grad.addColorStop(0.4, `rgba(255, 180, 60, ${pulse * 0.20})`);
      grad.addColorStop(1, 'rgba(255, 160, 40, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(a.x - 40, a.y - 40, 80, 80);
      // lamp tile (square inset in floor)
      ctx.fillStyle = '#000';
      ctx.fillRect(a.x - 7, a.y - 7, 14, 14);
      ctx.fillStyle = `rgba(255, 220, 130, ${pulse})`;
      ctx.fillRect(a.x - 5, a.y - 5, 10, 10);
      // tile edge highlight
      ctx.fillStyle = '#3a3026';
      ctx.fillRect(a.x - 7, a.y - 7, 14, 1);
      ctx.fillRect(a.x - 7, a.y + 6, 14, 1);
    }
  }

  // ── Cyberpunk planters (glowing teal at base) ──
  if (lobby.PLANTERS) {
    const tt = Date.now() / 1000;
    for (let i = 0; i < lobby.PLANTERS.length; i++) {
      const pl = lobby.PLANTERS[i];
      if (!_visible(pl.x, pl.y, 40)) continue;
      const a = worldToScreen(pl.x, pl.y);
      const pulse = 0.6 + 0.3 * Math.sin(tt * 1.8 + i);
      // glow halo
      const grad = ctx.createRadialGradient(a.x, a.y + 8, 0, a.x, a.y + 8, 24);
      grad.addColorStop(0, `rgba(60, 200, 240, ${pulse * 0.45})`);
      grad.addColorStop(1, 'rgba(60, 200, 240, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(a.x - 24, a.y - 16, 48, 48);
      // pot (white-ish)
      ctx.fillStyle = '#0a0a0a';
      ctx.fillRect(a.x - 8, a.y + 4, 16, 10);
      ctx.fillStyle = '#d8d8d8';
      ctx.fillRect(a.x - 7, a.y + 5, 14, 8);
      ctx.fillStyle = `rgba(170, 170, 180, ${pulse})`;
      ctx.fillRect(a.x - 6, a.y + 11, 12, 1);
      // plant fronds (animated sway)
      ctx.strokeStyle = '#3a6a4a';
      ctx.lineWidth = 1.5;
      const sway = Math.sin(tt + i) * 1.5;
      for (let f = 0; f < 5; f++) {
        const ang = -Math.PI/2 + (f - 2) * 0.4 + sway * 0.1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y + 4);
        ctx.quadraticCurveTo(
          a.x + Math.cos(ang) * 6, a.y + 4 + Math.sin(ang) * 6,
          a.x + Math.cos(ang) * 12 + sway, a.y + 4 + Math.sin(ang) * 12
        );
        ctx.stroke();
      }
    }
  }

  // ── Shop display table (price tags inspired by screenshots) ──
  if (lobby.SHOP_DISPLAY) {
    const sd = lobby.SHOP_DISPLAY;
    if (_visibleRect(sd.x, sd.y, sd.w, sd.h, 30)) {
      const tt = Date.now() / 1000;
      const a = worldToScreen(sd.x, sd.y);
      // table surface
      ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(a.x + 3, a.y + 4, sd.w, sd.h);
      const tg = ctx.createLinearGradient(0, a.y, 0, a.y + sd.h);
      tg.addColorStop(0, '#2a2030'); tg.addColorStop(1, '#0e0814');
      ctx.fillStyle = tg; ctx.fillRect(a.x, a.y, sd.w, sd.h);
      ctx.fillStyle = '#5a4a6a'; ctx.fillRect(a.x, a.y, sd.w, 2);
      // glowing border
      ctx.strokeStyle = `rgba(224, 58, 48, ${0.6 + 0.2 * Math.sin(tt * 2)})`;
      ctx.lineWidth = 1;
      ctx.strokeRect(a.x + 0.5, a.y + 0.5, sd.w - 1, sd.h - 1);
      // items + price tags
      for (const it of sd.items) {
        const ia = worldToScreen(it.x, it.y);
        // item silhouette (small weapon icon)
        ctx.fillStyle = '#3a3a44';
        ctx.fillRect(ia.x - 10, ia.y - 6, 20, 12);
        ctx.fillStyle = (C.WEAPONS[it.wpn] && C.WEAPONS[it.wpn].color) || '#c0c0c0';
        ctx.fillRect(ia.x - 7, ia.y - 1, 14, 2);
        ctx.fillStyle = '#181a20';
        ctx.fillRect(ia.x - 8, ia.y - 4, 4, 6);
        // price tag below
        ctx.fillStyle = '#e0e0e0';
        ctx.font = 'bold 7px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        ctx.fillText('⌬' + it.price, ia.x, ia.y + 8);
      }
      // small "SHOP" label
      ctx.fillStyle = '#e03a30'; ctx.font = 'bold 8px Courier New'; ctx.textAlign = 'center';
      ctx.fillText('▸ SHOP DISPLAY', a.x + sd.w/2, a.y - 8);
    }
  }

  // Tables with depth
  for (const t of lobby.TABLES) {
    const a = worldToScreen(t.x, t.y);
    ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(a.x + 2, a.y + 4, t.w, t.h);
    const tg = ctx.createLinearGradient(0, a.y, 0, a.y + t.h);
    tg.addColorStop(0, '#2a2a2a'); tg.addColorStop(1, '#0a0a0a');
    ctx.fillStyle = tg; ctx.fillRect(a.x, a.y, t.w, t.h);
    ctx.fillStyle = '#3a3a3a'; ctx.fillRect(a.x, a.y, t.w, 2);
  }

  _drawWindows(lobby.WINDOWS);
  for (const n of lobby.NEON_SIGNS) _drawNeon(n);
  for (const s of lobby.NO_SMOKING_SIGNS) _drawNoSmokingSign(s);

  // Escalators — chrome rails + animated steps, directional. Network across the map.
  function _drawEscalator(es) {
    const esa = worldToScreen(es.x, es.y);
    const vertical = es.h >= es.w;
    const stepFlow = (Date.now() / 50) % 20;
    // Housing
    ctx.fillStyle = '#1a1e28'; ctx.fillRect(esa.x - 4, esa.y - 4, es.w + 8, es.h + 8);
    if (vertical) {
      // side rails
      ctx.fillStyle = '#5a6478'; ctx.fillRect(esa.x, esa.y, 6, es.h);
      ctx.fillStyle = '#5a6478'; ctx.fillRect(esa.x + es.w - 6, esa.y, 6, es.h);
      // moving steps
      for (let yy = -20; yy < es.h; yy += 20) {
        const fy = ((yy + (es.dir === 'down' ? -stepFlow : stepFlow)) % (es.h + 20) + (es.h + 20)) % (es.h + 20);
        ctx.fillStyle = '#2a3245';
        ctx.fillRect(esa.x + 8, esa.y + fy, es.w - 16, 14);
        ctx.fillStyle = '#5a6478'; ctx.fillRect(esa.x + 8, esa.y + fy, es.w - 16, 1);
        ctx.fillStyle = '#10141c'; ctx.fillRect(esa.x + 8, esa.y + fy + 13, es.w - 16, 1);
      }
    } else {
      // horizontal escalator (travelator)
      ctx.fillStyle = '#5a6478'; ctx.fillRect(esa.x, esa.y, es.w, 6);
      ctx.fillStyle = '#5a6478'; ctx.fillRect(esa.x, esa.y + es.h - 6, es.w, 6);
      for (let xx = -20; xx < es.w; xx += 20) {
        const fx = ((xx + (es.dir === 'left' ? -stepFlow : stepFlow)) % (es.w + 20) + (es.w + 20)) % (es.w + 20);
        ctx.fillStyle = '#2a3245';
        ctx.fillRect(esa.x + fx, esa.y + 8, 14, es.h - 16);
        ctx.fillStyle = '#5a6478'; ctx.fillRect(esa.x + fx, esa.y + 8, 1, es.h - 16);
      }
    }
    // Direction arrow chevrons (animated)
    const chevT = Math.floor((Date.now() / 300) % 3);
    ctx.fillStyle = '#e03a30';
    ctx.font = 'bold 8px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 5;
    const lx = vertical ? esa.x + es.w/2 : (es.dir === 'left' ? esa.x - 4 : esa.x + es.w + 4);
    const ly = vertical ? (es.dir === 'up' ? esa.y - 8 : esa.y + es.h + 8) : esa.y + es.h/2;
    if (es.label) ctx.fillText(es.label, lx, ly);
    ctx.shadowBlur = 0;
  }
  if (lobby.ESCALATORS) for (const es of lobby.ESCALATORS) _drawEscalator(es);
  else if (lobby.ESCALATOR) _drawEscalator({...lobby.ESCALATOR, dir:'right', label:'→ LOUNGE'});

  // NPCs
  function _drawNpc(pos, label, color) {
    const a = worldToScreen(pos.x, pos.y);
    ctx.save();
    const pulse = 0.7 + 0.3 * Math.sin(Date.now()/400);
    const pool = ctx.createRadialGradient(a.x, a.y + 6, 0, a.x, a.y + 6, 36);
    pool.addColorStop(0, color + '60');
    pool.addColorStop(1, color + '00');
    ctx.fillStyle = pool; ctx.fillRect(a.x - 40, a.y - 20, 80, 60);
    ctx.strokeStyle = color + (Math.floor(pulse * 96).toString(16).padStart(2,'0'));
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(a.x, a.y, 22 * pulse, 0, Math.PI*2); ctx.stroke();
    ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.beginPath(); ctx.ellipse(a.x + 1, a.y + 4, 10, 3, 0, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(a.x, a.y, 9, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.beginPath(); ctx.arc(a.x - 2, a.y - 2, 3, 0, Math.PI*2); ctx.fill();
    ctx.font = 'bold 7px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const tw = ctx.measureText(label).width + 8;
    ctx.fillStyle = 'rgba(10,12,18,0.92)';
    ctx.fillRect(a.x - tw/2, a.y + 14, tw, 11);
    ctx.strokeStyle = color; ctx.lineWidth = 1;
    ctx.strokeRect(a.x - tw/2 + 0.5, a.y + 14.5, tw - 1, 10);
    ctx.fillStyle = color;
    ctx.fillText(label, a.x, a.y + 20);
    ctx.restore();
  }
  // (function stations are drawn as suited statues in _drawSafehouse now)
  // Ambient decorative NPCs — idle civilians (simple, no label, gentle sway)
  if (lobby.AMBIENT_NPCS) {
    const tt = Date.now() / 1000;
    for (let i = 0; i < lobby.AMBIENT_NPCS.length; i++) {
      const an = lobby.AMBIENT_NPCS[i];
      if (!_visible(an.x, an.y, 30)) continue;
      const sway = Math.sin(tt * 0.8 + i * 1.3) * 1.2; // gentle idle sway
      const a = worldToScreen(an.x, an.y + sway);
      // shadow
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath(); ctx.ellipse(a.x, a.y + 9, 7, 2.5, 0, 0, Math.PI*2); ctx.fill();
      // body
      ctx.fillStyle = an.color;
      ctx.beginPath(); ctx.arc(a.x, a.y, 6, 0, Math.PI*2); ctx.fill();
      // head
      ctx.fillStyle = _shade(an.color, 0.2);
      ctx.beginPath(); ctx.arc(a.x, a.y - 4, 3, 0, Math.PI*2); ctx.fill();
      // subtle highlight (top-left light)
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      ctx.beginPath(); ctx.arc(a.x - 2, a.y - 2, 1.5, 0, Math.PI*2); ctx.fill();
    }
  }

  // Tour NPC — friendly greeter for new players
  // (onboarding is the INSTRUCTOR statue now — no floating Kade orb at spawn)

  // ── BRUTALIST CENTRAL MONOLITH (decentered, minimal) ──
  if (lobby.MONOLITH) {
    const m = lobby.MONOLITH;
    const ma = worldToScreen(m.x, m.y);
    const tt = Date.now() / 1000;
    // shadow
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.fillRect(ma.x + 4, ma.y + 8, m.w, m.h);
    // monolith body — vertical brushed concrete slab
    const mg = ctx.createLinearGradient(ma.x, 0, ma.x + m.w, 0);
    mg.addColorStop(0, '#1a1a1a'); mg.addColorStop(0.5, '#2c2c2c'); mg.addColorStop(1, '#0a0a0a');
    ctx.fillStyle = mg;
    ctx.fillRect(ma.x, ma.y, m.w, m.h);
    // brushed vertical lines
    ctx.fillStyle = 'rgba(80,80,80,0.3)';
    for (let i = 4; i < m.w; i += 6) ctx.fillRect(ma.x + i, ma.y, 1, m.h);
    // red etched mark mid-slab
    ctx.fillStyle = '#e03a30';
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 6;
    ctx.fillRect(ma.x + m.w/2 - 1, ma.y + 30, 2, m.h - 60);
    ctx.shadowBlur = 0;
    // top notch
    ctx.fillStyle = '#000';
    ctx.fillRect(ma.x + m.w/2 - 8, ma.y - 2, 16, 4);
    // base plinth
    ctx.fillStyle = '#0a0a0a'; ctx.fillRect(ma.x - 6, ma.y + m.h - 4, m.w + 12, 8);
    // ambient red floor wash beneath
    const wash = ctx.createRadialGradient(ma.x + m.w/2, ma.y + m.h + 8, 0, ma.x + m.w/2, ma.y + m.h + 8, 90);
    wash.addColorStop(0, 'rgba(224,58,48,0.18)');
    wash.addColorStop(1, 'rgba(224,58,48,0)');
    ctx.fillStyle = wash;
    ctx.fillRect(ma.x - 80, ma.y + m.h - 30, m.w + 160, 100);

    // Plaza benches
    for (const bn of (lobby.PLAZA_BENCHES || [])) {
      const bna = worldToScreen(bn.x, bn.y);
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(bna.x + 2, bna.y + 4, bn.w, bn.h);
      ctx.fillStyle = '#1a1a1a'; ctx.fillRect(bna.x, bna.y, bn.w, bn.h);
      ctx.fillStyle = '#3a3a3a'; ctx.fillRect(bna.x, bna.y, bn.w, 1);
    }
  }

  // Brutalist pillars at the starting plaza (decor only)
  for (const p of (lobby.PILLARS || [])) {
    const pa = worldToScreen(p.x, p.y);
    // shadow
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.fillRect(pa.x + 3, pa.y + 5, p.w, p.h);
    // concrete column body
    const pg = ctx.createLinearGradient(pa.x, 0, pa.x + p.w, 0);
    pg.addColorStop(0, '#0a0a0a'); pg.addColorStop(0.5, '#2a2a2a'); pg.addColorStop(1, '#0a0a0a');
    ctx.fillStyle = pg; ctx.fillRect(pa.x, pa.y, p.w, p.h);
    // top cap (steel)
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(pa.x - 2, pa.y - 2, p.w + 4, 4);
    // brushed vertical lines
    ctx.fillStyle = 'rgba(70,70,70,0.4)';
    ctx.fillRect(pa.x + p.w/2 - 0.5, pa.y, 1, p.h);
    // red rust streak
    ctx.fillStyle = 'rgba(224,58,48,0.5)';
    ctx.fillRect(pa.x + 4, pa.y + p.h * 0.3, 1, p.h * 0.5);
  }

  // Trade tables (physical surfaces)
  if (lobby.TRADE_TABLES) for (const t of lobby.TRADE_TABLES) {
    const ta = worldToScreen(t.x, t.y);
    ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(ta.x + 2, ta.y + 4, t.w, t.h);
    const tg = ctx.createLinearGradient(0, ta.y, 0, ta.y + t.h);
    tg.addColorStop(0, '#3a1828'); tg.addColorStop(0.5, '#2a1018'); tg.addColorStop(1, '#1a0810');
    ctx.fillStyle = tg; ctx.fillRect(ta.x, ta.y, t.w, t.h);
    ctx.fillStyle = '#ff90c0'; ctx.fillRect(ta.x, ta.y, t.w, 2);
    // glow lines
    ctx.strokeStyle = '#ff90c044'; ctx.lineWidth = 1;
    ctx.strokeRect(ta.x + 6, ta.y + 6, t.w - 12, t.h - 12);
  }

  // Event Hall removed in v6.6 — see Showdown spar instead

  // Trade room — brutalist red-tinted (SAFE)
  if (C.TRADE_ROOM) {
    const tr = C.TRADE_ROOM;
    _drawFloor(tr.floor, 'trade');
    // Safe overlay
    if (tr.SAFE) {
      const tt = Date.now() / 1000;
      const sa = worldToScreen(tr.x, tr.y);
      ctx.fillStyle = 'rgba(224, 58, 48, 0.035)';
      ctx.fillRect(sa.x, sa.y, tr.w, tr.h);
      ctx.save();
      ctx.strokeStyle = `rgba(200, 204, 212, ${0.28 + 0.10 * Math.sin(tt * 2)})`;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([6, 5]); ctx.lineDashOffset = -tt * 10;
      ctx.strokeRect(sa.x + 1, sa.y + 1, tr.w - 2, tr.h - 2);
      ctx.restore();
      const la = worldToScreen(tr.x + tr.w/2, tr.y + 24);
      ctx.fillStyle = 'rgba(200, 204, 212, 0.8)'; ctx.font = 'bold 8px Courier New'; ctx.letterSpacing = '2px'; ctx.textAlign = 'center';
      ctx.fillText('◇ SAFE ZONE ◇', la.x, la.y);
      ctx.letterSpacing = '0px';
    }
    _drawNeon(tr.neon);
    if (tr.cityWindow) { const cw = tr.cityWindow; _drawCityWindow(cw.x, cw.y, cw.w, cw.h, cw.seed, cw.feature); }
    // ── Slot machines (decorative) ──
    if (tr.SLOTS) {
      const tt2 = Date.now() / 1000;
      const symbols = ['7','★','◆','♠','♣','⌬','♛','◐'];
      for (let i = 0; i < tr.SLOTS.length; i++) {
        const sm = tr.SLOTS[i];
        const a = worldToScreen(sm.x, sm.y);
        // cabinet shadow
        ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(a.x - 13, a.y - 20, 28, 48);
        // cabinet body — brushed charcoal with a subtle vertical sheen
        const sg = ctx.createLinearGradient(a.x - 13, 0, a.x + 15, 0);
        sg.addColorStop(0, '#0c0c10'); sg.addColorStop(0.5, '#22232b'); sg.addColorStop(1, '#0c0c10');
        ctx.fillStyle = sg; ctx.fillRect(a.x - 13, a.y - 22, 28, 48);
        // hairline red edge (brand)
        ctx.fillStyle = '#e03a30'; ctx.fillRect(a.x - 13, a.y - 22, 1, 48);
        // marquee crown — glowing red header with a thin white lip
        const pulse = 0.6 + 0.4 * Math.sin(tt2 * 2 + i);
        ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 7;
        ctx.fillStyle = `rgba(224, 58, 48, ${pulse})`;
        ctx.fillRect(a.x - 12, a.y - 21, 26, 4);
        ctx.shadowBlur = 0;
        ctx.fillStyle = 'rgba(255,255,255,0.5)'; ctx.fillRect(a.x - 12, a.y - 21, 26, 1);
        // reel bay — recessed black panel
        ctx.fillStyle = '#050506'; ctx.fillRect(a.x - 12, a.y - 13, 26, 15);
        for (let r = 0; r < 3; r++) {
          ctx.fillStyle = '#0d0d10';
          ctx.fillRect(a.x - 11 + r * 8.4, a.y - 12, 7.4, 13);
          const sym = symbols[Math.floor(tt2 * (1 + r * 0.3) + i + r * 2) % symbols.length];
          ctx.fillStyle = ['#f0f2f6','#e03a30','#9a9fa8'][r];
          ctx.font = 'bold 8px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(sym, a.x - 7.3 + r * 8.4, a.y - 5.5);
        }
        // payline
        ctx.fillStyle = 'rgba(224,58,48,0.5)'; ctx.fillRect(a.x - 12, a.y - 6, 26, 0.8);
        // control deck + lever
        ctx.fillStyle = '#141419'; ctx.fillRect(a.x - 12, a.y + 3, 26, 6);
        ctx.fillStyle = '#3a3a42'; ctx.fillRect(a.x + 13, a.y - 9, 2.4, 12);
        ctx.fillStyle = '#e03a30'; ctx.beginPath(); ctx.arc(a.x + 14.2, a.y - 10, 2, 0, Math.PI*2); ctx.fill();
        // coin slot + base plinth
        ctx.fillStyle = '#050506'; ctx.fillRect(a.x - 5, a.y + 5, 10, 1.6);
        ctx.fillStyle = '#08080a'; ctx.fillRect(a.x - 13, a.y + 18, 28, 10);
      }
    }
    // ── Casino pit: recessed floor holding the wheel + a blackjack felt ──
    if (tr.CASINO) {
      const tt3 = Date.now() / 1000;
      // Recessed pit floor — dark marble with a red hairline frame (intentional, framed).
      if (tr.CASINO.PIT) {
        const P = tr.CASINO.PIT, a = worldToScreen(P.x, P.y);
        const pg = ctx.createLinearGradient(0, a.y, 0, a.y + P.h);
        pg.addColorStop(0, '#0f1014'); pg.addColorStop(1, '#08080b');
        ctx.fillStyle = pg; ctx.fillRect(a.x, a.y, P.w, P.h);
        ctx.strokeStyle = 'rgba(224,58,48,0.35)'; ctx.lineWidth = 1;
        ctx.strokeRect(a.x + 1.5, a.y + 1.5, P.w - 3, P.h - 3);
        ctx.strokeStyle = 'rgba(200,204,212,0.10)';
        ctx.strokeRect(a.x + 5, a.y + 5, P.w - 10, P.h - 10);
      }
      // Roulette wheel — concentric charcoal rings with alternating red/black pockets.
      if (tr.CASINO.ROULETTE) {
        const R = tr.CASINO.ROULETTE, a = worldToScreen(R.x, R.y);
        ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.beginPath(); ctx.ellipse(a.x, a.y + 3, R.r, R.r * 0.5, 0, 0, Math.PI*2); ctx.fill();
        // outer rim
        ctx.fillStyle = '#1a1a20'; ctx.beginPath(); ctx.arc(a.x, a.y, R.r, 0, Math.PI*2); ctx.fill();
        ctx.strokeStyle = '#3a3a44'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(a.x, a.y, R.r, 0, Math.PI*2); ctx.stroke();
        // pockets (rotating)
        const spin = tt3 * 0.6;
        const N = 18;
        for (let k = 0; k < N; k++) {
          const a0 = spin + (k / N) * Math.PI * 2, a1 = spin + ((k + 1) / N) * Math.PI * 2;
          ctx.beginPath(); ctx.moveTo(a.x, a.y);
          ctx.arc(a.x, a.y, R.r - 3, a0, a1); ctx.closePath();
          ctx.fillStyle = k % 2 === 0 ? '#0a0a0c' : '#c0281f';
          ctx.fill();
        }
        // hub
        ctx.fillStyle = '#2a2a32'; ctx.beginPath(); ctx.arc(a.x, a.y, R.r * 0.28, 0, Math.PI*2); ctx.fill();
        ctx.fillStyle = '#e03a30'; ctx.beginPath(); ctx.arc(a.x, a.y, 2.4, 0, Math.PI*2); ctx.fill();
        // ball
        const ba = -spin * 2.3;
        ctx.fillStyle = '#f0f2f6';
        ctx.beginPath(); ctx.arc(a.x + Math.cos(ba) * (R.r - 6), a.y + Math.sin(ba) * (R.r - 6), 1.8, 0, Math.PI*2); ctx.fill();
      }
      // Felt card table — deep charcoal felt with a red betting arc.
      if (tr.CASINO.CARD_TABLE) {
        const T = tr.CASINO.CARD_TABLE, a = worldToScreen(T.x, T.y);
        ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(a.x + 2, a.y + 3, T.w, T.h);
        // felt
        const fg = ctx.createLinearGradient(0, a.y, 0, a.y + T.h);
        fg.addColorStop(0, '#181a1f'); fg.addColorStop(1, '#0e0f13');
        ctx.fillStyle = fg;
        ctx.beginPath();
        ctx.moveTo(a.x + 10, a.y); ctx.lineTo(a.x + T.w - 10, a.y);
        ctx.quadraticCurveTo(a.x + T.w, a.y, a.x + T.w, a.y + 10);
        ctx.lineTo(a.x + T.w, a.y + T.h - 10);
        ctx.quadraticCurveTo(a.x + T.w, a.y + T.h, a.x + T.w - 10, a.y + T.h);
        ctx.lineTo(a.x + 10, a.y + T.h);
        ctx.quadraticCurveTo(a.x, a.y + T.h, a.x, a.y + T.h - 10);
        ctx.lineTo(a.x, a.y + 10);
        ctx.quadraticCurveTo(a.x, a.y, a.x + 10, a.y);
        ctx.closePath(); ctx.fill();
        // red betting arc
        ctx.strokeStyle = 'rgba(224,58,48,0.55)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(a.x + T.w/2, a.y + T.h + 6, T.w * 0.42, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
        // dealer chip stacks
        for (let s = 0; s < 3; s++) {
          const cx = a.x + 16 + s * 20, cy = a.y + T.h/2;
          for (let h = 0; h < 3; h++) {
            ctx.fillStyle = ['#e03a30','#f0f2f6','#2a2a32'][s];
            ctx.beginPath(); ctx.ellipse(cx, cy - h * 1.6, 4, 2, 0, 0, Math.PI*2); ctx.fill();
          }
        }
      }
      // Casino sign
      if (tr.CASINO.SIGN) {
        const a = worldToScreen(tr.CASINO.SIGN.x, tr.CASINO.SIGN.y);
        ctx.fillStyle = '#e03a30'; ctx.font = "bold 8px 'Courier New'"; ctx.textAlign = 'center';
        ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 5;
        ctx.fillText(tr.CASINO.SIGN.text, a.x, a.y);
        ctx.shadowBlur = 0;
      }
    }
    // Tables
    for (const t of tr.TABLES) {
      const ta = worldToScreen(t.x, t.y);
      ctx.fillStyle = 'rgba(0,0,0,0.65)'; ctx.fillRect(ta.x + 3, ta.y + 5, t.w, t.h);
      const tg = ctx.createLinearGradient(0, ta.y, 0, ta.y + t.h);
      tg.addColorStop(0, '#1e1e24'); tg.addColorStop(0.5, '#141418'); tg.addColorStop(1, '#0a0a0c');
      ctx.fillStyle = tg; ctx.fillRect(ta.x, ta.y, t.w, t.h);
      ctx.fillStyle = '#e03a30'; ctx.fillRect(ta.x, ta.y, t.w, 2);
      ctx.strokeStyle = 'rgba(224,58,48,0.4)'; ctx.lineWidth = 1;
      ctx.strokeRect(ta.x + 4, ta.y + 4, t.w - 8, t.h - 8);
    }
    // NPCs at each table
    for (const n of tr.TRADE_NPCS) _drawNpc(n, 'TRADE', '#e03a30');
    // Label above entry on lobby side
    const eL = worldToScreen(tr.x + tr.w/2, tr.y + tr.h + 18);
    ctx.fillStyle = '#e03a30'; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center';
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 6;
    ctx.fillText('▲ TRADE ROOM ▲', eL.x, eL.y);
    ctx.shadowBlur = 0;
  }

  // ── Water race pool ──

  // Upper lounge (SAFE)
  // ── SKY LOUNGE — rebuilt to match the casino: dark trade floor, red safe glow + neon, slot
  //    cabinets, drink tables, the chess board as the centrepiece, and a saxophonist. ──
  if (_visibleRect(C.UPPER_LOUNGE.x, C.UPPER_LOUNGE.y, C.UPPER_LOUNGE.w, C.UPPER_LOUNGE.h, 120)) {
    const U = C.UPPER_LOUNGE, tt = Date.now() / 1000;
    _drawFloor({x:U.x, y:U.y, w:U.w, h:U.h}, 'trade');
    if (U.SAFE) {
      const sa = worldToScreen(U.x, U.y);
      ctx.fillStyle = 'rgba(224,58,48,0.045)'; ctx.fillRect(sa.x, sa.y, U.w, U.h);
      ctx.save(); ctx.strokeStyle = `rgba(224,58,48,${0.3 + 0.12 * Math.sin(tt*2)})`; ctx.lineWidth = 1.2;
      ctx.setLineDash([6,5]); ctx.lineDashOffset = -tt*10; ctx.strokeRect(sa.x+1, sa.y+1, U.w-2, U.h-2); ctx.restore();
    }
    // (bar removed — the top of the lounge is just the city window now)
    const slots = [{x:U.x+40,y:U.y+72},{x:U.x+U.w-52,y:U.y+72}];
    for (const s of slots){ const a=worldToScreen(s.x,s.y);
      ctx.fillStyle='#0d0f14'; ctx.fillRect(a.x,a.y,12,26);
      ctx.strokeStyle='#2a2e38'; ctx.lineWidth=1; ctx.strokeRect(a.x+0.5,a.y+0.5,11,25);
      ctx.fillStyle='#1a0a0c'; ctx.fillRect(a.x+2,a.y+3,8,7);
      const reel=['7','\u2666','\u2605']; ctx.fillStyle='#e0b040'; ctx.font="5px 'Courier New'"; ctx.textAlign='center';
      ctx.fillText(reel[Math.floor(tt+s.x)%3], a.x+6, a.y+9);
      ctx.fillStyle=`rgba(224,58,48,${0.5+0.4*Math.sin(tt*3+s.x)})`; ctx.fillRect(a.x+2,a.y+12,8,1.4);
      ctx.fillStyle='#e03a30'; ctx.fillRect(a.x+4,a.y+16,4,5);
    }
    if (U.TABLES) for (const t of U.TABLES){ const a=worldToScreen(t.x,t.y);
      ctx.fillStyle='rgba(0,0,0,0.5)'; ctx.fillRect(a.x+2,a.y+3,t.w,t.h);
      ctx.fillStyle='#171a20'; ctx.fillRect(a.x,a.y,t.w,t.h); ctx.fillStyle='#2a2e38'; ctx.fillRect(a.x,a.y,t.w,1.4);
    }
    if (U.cityWindow) { const cw = U.cityWindow; _drawCityWindow(cw.x, cw.y, cw.w, cw.h, cw.seed, cw.feature); }
    if (C.LOBBY.CHESS_TABLE) _drawChessTable(C.LOBBY.CHESS_TABLE, C.LOBBY.CHESS_SEATS, {});
    _drawPool();
    for (const cs of [U.CHESS_SIGN, U.POOL_SIGN]) {
      if (!cs) continue;
      const a = worldToScreen(cs.x, cs.y), pulse = 0.65 + 0.35 * Math.sin(tt * 2), txt = cs.text;
      if (cs.vertical) {
        const ch = 11, bh = txt.length * ch + 10;
        ctx.fillStyle = 'rgba(10,10,16,0.92)'; ctx.fillRect(a.x - 9, a.y - bh / 2, 18, bh);
        ctx.strokeStyle = `rgba(224,58,48,${pulse})`; ctx.lineWidth = 1.4; ctx.strokeRect(a.x - 8.5, a.y - bh / 2 + 0.5, 17, bh - 1);
        ctx.save(); ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 7; ctx.fillStyle = '#e03a30'; ctx.font = "bold 9px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        for (let i = 0; i < txt.length; i++) ctx.fillText(txt[i], a.x, a.y - bh / 2 + 9 + i * ch);
        ctx.restore(); ctx.textBaseline = 'alphabetic';
      } else {
        ctx.fillStyle = 'rgba(10,10,16,0.92)'; ctx.fillRect(a.x - 64, a.y - 10, 128, 20);
        ctx.strokeStyle = `rgba(224,58,48,${pulse})`; ctx.lineWidth = 1.4; ctx.strokeRect(a.x - 63.5, a.y - 9.5, 127, 19);
        ctx.save(); ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 8; ctx.fillStyle = '#e03a30'; ctx.font = "bold 10px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(cs.text, a.x, a.y); ctx.restore(); ctx.textBaseline = 'alphabetic';
      }
    }
  }


  // PK zone — subway underground killzone (skip entirely if off-screen)
  if (_visibleRect(C.PK.x, C.PK.y, C.PK.w, C.PK.h, 80)) {
  _drawFloor(C.PK.floor, 'pk');
  // Atmosphere — a single design-only train drifts slowly left→right across the PK zone.
  {
    const railY = C.PK.floor.y + C.PK.floor.h * 0.5;
    const railL = C.PK.floor.x + 20, railR = C.PK.floor.x + C.PK.floor.w - 20;
    const rl = worldToScreen(railL, railY), rr = worldToScreen(railR, railY);
    ctx.strokeStyle = 'rgba(48,56,74,0.35)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(rl.x, rl.y); ctx.lineTo(rr.x, rr.y); ctx.stroke();
    const trackLen = railR - railL, trainW = 240, trainH = 20, nose = 26;
    const period = trackLen + trainW * 2 + 800;
    const phase = ((Date.now() / 1000) * 42) % period;   // slow drift
    const trainX = railL - trainW + phase;
    if (trainX < railR + 40) {
      const tya = worldToScreen(trainX, railY - trainH + 4);
      const x = tya.x, y = tya.y, W = trainW, H = trainH;
      ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.beginPath(); ctx.ellipse(x + W / 2, y + H + 3, W / 2 - 8, 3, 0, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(x + 6, y); ctx.lineTo(x + W - nose, y); ctx.lineTo(x + W, y + H * 0.5); ctx.lineTo(x + W - nose, y + H);
      ctx.lineTo(x + 6, y + H); ctx.lineTo(x, y + H - 4); ctx.lineTo(x, y + 4); ctx.closePath();
      const g = ctx.createLinearGradient(0, y, 0, y + H); g.addColorStop(0, '#2b2f37'); g.addColorStop(0.5, '#191c22'); g.addColorStop(1, '#0e1116');
      ctx.fillStyle = g; ctx.fill();
      ctx.strokeStyle = '#0a0c10'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = '#e03a30'; ctx.fillRect(x + 8, y + H * 0.5 - 1, W - nose - 12, 2);
      ctx.fillStyle = 'rgba(150,200,230,0.3)'; for (let wx = x + 14; wx < x + W - nose; wx += 30) ctx.fillRect(wx, y + 4, 12, 4);
      ctx.fillStyle = 'rgba(255,120,110,0.85)'; ctx.beginPath(); ctx.arc(x + W - 4, y + H * 0.5, 2.5, 0, Math.PI * 2); ctx.fill();
    }
  }
  // ── Vault warp portal (upper-left PK)
  if (C.PK.vaultWarp) {
    const w = C.PK.vaultWarp;
    const tt = Date.now() / 1000;
    const pa = worldToScreen(w.x, w.y);
    // Deep dark pit
    ctx.fillStyle = '#000';
    ctx.fillRect(pa.x, pa.y, w.w, w.h);
    // Pulsing red rings
    const cx = pa.x + w.w/2, cy = pa.y + w.h/2;
    for (let r = 0; r < 4; r++) {
      const off = ((tt * 1.4) + r * 0.25) % 1;
      const radius = off * (w.w / 2 - 4);
      ctx.strokeStyle = `rgba(224, 58, 48, ${(1 - off) * 0.8})`;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI*2); ctx.stroke();
    }
    // Core
    ctx.fillStyle = `rgba(255, 80, 60, ${0.6 + 0.3 * Math.sin(tt * 4)})`;
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 10;
    ctx.beginPath(); ctx.arc(cx, cy, 6, 0, Math.PI*2); ctx.fill();
    ctx.shadowBlur = 0;
    // Border + corner marks
    ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 2;
    ctx.strokeRect(pa.x + 0.5, pa.y + 0.5, w.w - 1, w.h - 1);
    // Label
    const la = worldToScreen(w.x + w.w/2, w.y - 14);
    ctx.fillStyle = '#ff8060'; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center';
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 5;
    ctx.fillText('⊕ WARP → VAULT', la.x, la.y);
    ctx.shadowBlur = 0;
  }
  // Station signs
  if (C.PK.STATION_SIGNS) {
    for (const s of C.PK.STATION_SIGNS) {
      const sa = worldToScreen(s.x, s.y);
      ctx.fillStyle = 'rgba(10,12,18,0.92)';
      const tw = 180;
      ctx.fillRect(sa.x - tw/2, sa.y - 9, tw, 18);
      ctx.strokeStyle = '#ff2040'; ctx.lineWidth = 1;
      ctx.strokeRect(sa.x - tw/2 + 0.5, sa.y - 8.5, tw - 1, 17);
      ctx.fillStyle = '#ff8090'; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.shadowColor = '#ff2040'; ctx.shadowBlur = 5;
      ctx.fillText(s.text, sa.x, sa.y);
      ctx.shadowBlur = 0;
    }
  }
  for (const c of C.PK.covers) {
    const a = worldToScreen(c.x, c.y);
    ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(a.x + 2, a.y + 4, c.w, c.h);
    const cg = ctx.createLinearGradient(0, a.y, 0, a.y + c.h);
    // Subway-style: concrete columns + steel benches
    if (c.h > c.w * 1.8) {
      // pillar — concrete column
      cg.addColorStop(0, '#605860'); cg.addColorStop(0.5, '#403038'); cg.addColorStop(1, '#1a1218');
    } else if (c.h < 24) {
      // bench
      cg.addColorStop(0, '#3a3a48'); cg.addColorStop(1, '#1a1a24');
    } else {
      cg.addColorStop(0, '#403038'); cg.addColorStop(1, '#1a1218');
    }
    ctx.fillStyle = cg; ctx.fillRect(a.x, a.y, c.w, c.h);
    ctx.fillStyle = '#6a5258'; ctx.fillRect(a.x, a.y, c.w, 1);
  }
  _drawNeon(C.PK.neon);
  } // end PK visibility block

  // ── CTF scene (far-off region) + the overworld entrance portal ──

  if (_visibleRect(C.VAULT_ZONE.x, C.VAULT_ZONE.y, C.VAULT_ZONE.w, C.VAULT_ZONE.h, 80)) {
  _drawFloor(C.VAULT_ZONE.floor, 'vault');
  for (const c of C.VAULT_ZONE.covers) {
    const a = worldToScreen(c.x, c.y);
    ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(a.x + 2, a.y + 4, c.w, c.h);
    const cg = ctx.createLinearGradient(0, a.y, 0, a.y + c.h);
    cg.addColorStop(0, '#403828'); cg.addColorStop(1, '#1a1408');
    ctx.fillStyle = cg; ctx.fillRect(a.x, a.y, c.w, c.h);
    ctx.fillStyle = '#5a4830'; ctx.fillRect(a.x, a.y, c.w, 1);
  }
  _drawNeon(C.VAULT_ZONE.neon);
  _drawVault();
  } // end vault visibility block

  _drawLamps();          // warm floor pools
  _drawLampFixtures();   // the fixtures themselves
  _drawWalls(walls);
  _drawSparShop();
  _drawParkingStation();
  _drawSparEscalator();
  _drawVending();
  _drawPong();
  _drawTransit();
  _drawSeats();
  _drawLeaderboardStatue();

  // ── ATMOSPHERE: drifting embers (brand-red ambient particles) ──
  // Only in lobby band, only when not in a spar fight (keeps combat clean + cheap).
  if (!_inSparFight && _visibleRect(lobby.x, lobby.y - 200, lobby.w, lobby.h + 400, 100)) {
    _drawEmbers(lobby);
  }
  // (vignette removed — it was drawn in world-space and created a visible moving "vision box")
}

// A low-key high-end lounge stool/seat for the start speakeasy
function _drawSpeakeasySeat(wx, wy) {
  if (!_visible(wx, wy, 24)) return;
  const a = worldToScreen(wx, wy);
  ctx.fillStyle = 'rgba(0,0,0,0.4)';
  ctx.beginPath(); ctx.ellipse(a.x, a.y + 6, 9, 3, 0, 0, Math.PI*2); ctx.fill();
  // charcoal cushion
  ctx.fillStyle = '#1a1a20'; ctx.beginPath(); ctx.arc(a.x, a.y, 8, 0, Math.PI*2); ctx.fill();
  ctx.fillStyle = '#26262e'; ctx.beginPath(); ctx.arc(a.x, a.y - 1, 6, 0, Math.PI*2); ctx.fill();
  // thin red piping
  ctx.strokeStyle = 'rgba(224,58,48,0.55)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(a.x, a.y, 8, 0, Math.PI*2); ctx.stroke();
  // brass stud
  ctx.fillStyle = '#3a3a44'; ctx.beginPath(); ctx.arc(a.x, a.y - 1, 1.4, 0, Math.PI*2); ctx.fill();
}

// ── VAULTZONE TRANSIT — track, stations, trains, and the ride-inside cars ──
function _drawTrainHud(me) {
  _trainBtn = null;
  const T = C.TRAIN; if (!T || !me) return;
  const R = T.route, N = R.length;
  const nextStop = (seg, dir) => { for (let k = 1; k <= N; k++) { const n = R[((seg + dir * k) % N + N) % N]; if (n.stop) return n.name; } return '—'; };
  const cw = canvas.width, ch = canvas.height;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const btn = (txt, action) => {
    const bw = 138, bh = 24, bx = cw / 2 - bw / 2, by = ch - 68;
    _trainBtn = { x: bx, y: by, w: bw, h: bh, action };
    ctx.fillStyle = 'rgba(224,58,48,0.16)'; ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 6); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#e03a30'; ctx.font = "bold 9px 'Courier New'"; ctx.fillText(txt, cw / 2, by + bh / 2 + 0.5);
  };
  if (me.onTrain) {
    const tr = (_trainCache || []).find(t => t.id === me.onTrain);
    const dwelling = tr && tr.state === 'dwell';
    const label = tr ? (dwelling ? 'AT ' + (R[tr.seg].name || '').toUpperCase() : 'NEXT · ' + nextStop(tr.seg, tr.dir || 1).toUpperCase()) : '';
    ctx.font = "bold 9px 'Courier New'";
    const pw = Math.max(130, ctx.measureText(label).width + 34);
    ctx.fillStyle = 'rgba(11,12,16,0.85)'; ctx.beginPath(); ctx.roundRect(cw / 2 - pw / 2, 12, pw, 18, 9); ctx.fill();
    ctx.fillStyle = dwelling ? '#5ae078' : '#e03a30'; ctx.beginPath(); ctx.arc(cw / 2 - pw / 2 + 11, 21, 2.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = dwelling ? '#8ae0a0' : '#c8ccd4'; ctx.fillText(label, cw / 2 + 6, 21);
    if (dwelling) btn('EXIT (' + (isMobile ? 'tap' : 'F') + ')', 'exit');
  } else if (_nearBoardableTrain(me)) {
    btn('▮ BOARD (' + (isMobile ? 'tap' : 'F') + ')', 'board');
  }
  ctx.textBaseline = 'alphabetic';
}
let _vendBtns = null, _consumeBtns = null, _consumeOpen = false;
function _drawVending() {
  for (const v of (C.VENDING || [])) {
    if (!_visible(v.x, v.y, 60)) continue;
    const a = worldToScreen(v.x, v.y);
    // small understated machine — charcoal cabinet, faint red trim, お茶 marking
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(a.x - 12, a.y - 16, 26, 36);
    ctx.fillStyle = '#15161b'; ctx.fillRect(a.x - 13, a.y - 18, 26, 36);
    ctx.strokeStyle = 'rgba(224,58,48,0.35)'; ctx.lineWidth = 1; ctx.strokeRect(a.x - 12.5, a.y - 17.5, 25, 35);
    ctx.fillStyle = '#0c0d11'; ctx.fillRect(a.x - 9, a.y - 14, 19, 16);   // glass
    ctx.fillStyle = 'rgba(120,200,150,0.5)'; ctx.fillRect(a.x - 7, a.y - 12, 4, 6);   // green ocha bottle
    ctx.fillStyle = 'rgba(200,80,70,0.5)'; ctx.fillRect(a.x - 1, a.y - 12, 4, 6);     // strong (red)
    ctx.fillStyle = 'rgba(200,200,90,0.4)'; ctx.fillRect(a.x + 5, a.y - 12, 4, 6);    // ammo
    ctx.fillStyle = '#4a5a4e'; ctx.font = "6px 'Courier New'"; ctx.textAlign = 'center'; ctx.fillText('お茶', a.x, a.y + 10);
  }
}
function _nearVending(me) { return me && (C.VENDING || []).some(v => Math.hypot(me.x - v.x, me.y - v.y) < 74); }
function _drawVendUI(me) {
  _vendBtns = null;
  if (!me || me.onTrain || me.matchKey || !_nearVending(me)) return;
  const ids = Object.keys(C.CONSUMABLES);
  const w = 150, rh = 22, x = 12, y = canvas.height - 150;
  ctx.fillStyle = 'rgba(9,10,13,0.92)'; ctx.fillRect(x, y, w, 14 + ids.length * rh);
  ctx.strokeStyle = 'rgba(224,58,48,0.5)'; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, w - 1, 13 + ids.length * rh);
  ctx.fillStyle = '#e03a30'; ctx.font = "bold 7px 'Courier New'"; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText('▮ VENDING', x + 6, y + 8);
  _vendBtns = [];
  ids.forEach((id, i) => {
    const d = C.CONSUMABLES[id], ry = y + 14 + i * rh;
    const afford = (me.coins || 0) >= d.price;
    _vendBtns.push({ x, y: ry, w, h: rh, id });
    ctx.fillStyle = 'rgba(255,255,255,0.03)'; ctx.fillRect(x + 2, ry + 1, w - 4, rh - 2);
    ctx.fillStyle = '#c8ccd4'; ctx.font = "9px 'Courier New'"; ctx.textAlign = 'left';
    ctx.fillText(d.jp, x + 7, ry + rh / 2 - 4);
    ctx.fillStyle = '#9098a0'; ctx.font = "6px 'Courier New'";
    ctx.fillText(d.name + (d.dormant ? '' : (d.heal ? ' · ' + (d.heal * 100 | 0) + '%' + (d.speed ? '+spd' : '') : '')), x + 7, ry + rh / 2 + 5);
    ctx.fillStyle = afford ? '#e0a040' : '#5a5058'; ctx.font = "bold 7px 'Courier New'"; ctx.textAlign = 'right';
    ctx.fillText(d.price + ' ⌬', x + w - 7, ry + rh / 2);
  });
  ctx.textBaseline = 'alphabetic';
}
function _drawConsumeUI(me) {
  _consumeBtns = null;
  if (!_consumeOpen || !me) return;
  const inv = me.consumables || {};
  const owned = Object.keys(C.CONSUMABLES).filter(id => inv[id] > 0);
  const cw = canvas.width, ch = canvas.height;
  const w = 168, rh = 26, hh = 16, h = hh + Math.max(1, owned.length) * rh + 6;
  const x = cw / 2 - w / 2, y = ch / 2 - h / 2;
  ctx.fillStyle = 'rgba(9,10,13,0.95)'; ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1.5; ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  ctx.fillStyle = '#e03a30'; ctx.font = "bold 8px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('▮ INVENTORY · tap to use', cw / 2, y + 9);
  _consumeBtns = [];
  if (!owned.length) { ctx.fillStyle = '#5a6068'; ctx.font = "7px 'Courier New'"; ctx.fillText('empty — buy at a vending machine', cw / 2, y + hh + 12); }
  owned.forEach((id, i) => {
    const d = C.CONSUMABLES[id], ry = y + hh + i * rh;
    _consumeBtns.push({ x: x + 4, y: ry, w: w - 8, h: rh - 2, id });
    ctx.fillStyle = 'rgba(224,58,48,0.1)'; ctx.fillRect(x + 4, ry, w - 8, rh - 2);
    ctx.strokeStyle = 'rgba(224,58,48,0.3)'; ctx.strokeRect(x + 4.5, ry + 0.5, w - 9, rh - 3);
    ctx.fillStyle = '#e8eaf0'; ctx.font = "10px 'Courier New'"; ctx.textAlign = 'left';
    ctx.fillText(d.jp + '  ' + d.name, x + 10, ry + (rh - 2) / 2);
    ctx.fillStyle = '#8a9098'; ctx.font = "bold 8px 'Courier New'"; ctx.textAlign = 'right';
    ctx.fillText('×' + inv[id], x + w - 10, ry + (rh - 2) / 2);
  });
  ctx.textBaseline = 'alphabetic';
}
function _drawPong() {
  const rm = C.SPAR_ROOMS.caspong; if (!rm) return;
  const f = rm.floor;
  if (!_visibleRect(f.x - 20, f.y - 40, f.w + 40, f.h + 80, 60)) return;
  // centre net — geometric dashed posts
  const midx = f.x + f.w / 2;
  for (let y = f.y + 6; y < f.y + f.h - 6; y += 18) { const a = worldToScreen(midx, y); ctx.fillStyle = 'rgba(224,58,48,0.5)'; ctx.fillRect(a.x - 1.5, a.y, 3, 10); }
  // ball
  if (_pongCache && _pongCache.key === 'caspong') {
    const b = worldToScreen(_pongCache.ball.x, _pongCache.ball.y);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.beginPath(); ctx.ellipse(b.x + 1, b.y + 3, 6, 4, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = _pongCache.serve ? '#e0a040' : '#f2f2f6'; ctx.beginPath(); ctx.arc(b.x, b.y, 5.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#e03a30'; ctx.beginPath(); ctx.arc(b.x, b.y, 2.4, 0, Math.PI * 2); ctx.fill();
    // score above the room
    const s = _pongCache.score || [0, 0];
    const h = worldToScreen(midx, f.y - 24);
    ctx.font = "bold 15px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#c8ccd4'; ctx.fillText(s[0] + '  ·  ' + s[1], h.x, h.y);
    ctx.font = "6px 'Courier New'"; ctx.fillStyle = '#6a7078'; ctx.fillText('FIRST TO 3', h.x, h.y + 11);
    ctx.textBaseline = 'alphabetic';
  }
}
function _drawTransit() {
  const T = C.TRAIN; if (!T) return;
  const R = T.route, N = R.length;
  // Rails — dark, low-opacity, geometric (twin thin lines + square ties)
  for (let i = 0; i < N; i++) {
    const a = R[i], b = R[(i + 1) % N];
    if (!_visible((a.x + b.x) / 2, (a.y + b.y) / 2, Math.hypot(b.x - a.x, b.y - a.y) / 2 + 80)) continue;
    const pa = worldToScreen(a.x, a.y), pb = worldToScreen(b.x, b.y);
    const dist = Math.hypot(b.x - a.x, b.y - a.y), nx = (b.x - a.x) / dist, ny = (b.y - a.y) / dist, px = -ny, py = nx;
    ctx.strokeStyle = 'rgba(18,19,24,0.5)'; ctx.lineWidth = 1.5;
    for (const off of [-2.5, 2.5]) { ctx.beginPath(); ctx.moveTo(pa.x + px * off, pa.y + py * off); ctx.lineTo(pb.x + px * off, pb.y + py * off); ctx.stroke(); }
    for (let d = 12; d < dist; d += 30) { const s = worldToScreen(a.x + nx * d, a.y + ny * d); ctx.fillStyle = 'rgba(26,28,34,0.45)'; ctx.fillRect(s.x - 3, s.y - 3, 6, 6); }
  }
  // Trains pass UNDER the domes → draw trains first, domes last
  for (const tr of (_trainCache || [])) _drawTrain(tr);
  for (const st of R) if (st.stop) {
    if (st.noDome) {
      if (!_visible(st.x, st.y, 90)) continue;
      const p = worldToScreen(st.x, st.y);
      ctx.fillStyle = '#9aa2aa'; ctx.font = "bold 7px 'Courier New'"; ctx.textAlign = 'center';
      ctx.fillText('▮ ' + st.name.toUpperCase(), p.x, p.y - 14);
    } else _drawTransitDome(st);
  }
}
function _drawTransitDome(st) {
  if (!_visible(st.x, st.y, 100)) return;
  const p = worldToScreen(st.x, st.y);
  const Rr = 38, n = 13;
  ctx.fillStyle = 'rgba(30,33,41,0.92)';
  for (let i = 0; i <= n; i++) { const ang = Math.PI + (i / n) * Math.PI; const sx = p.x + Math.cos(ang) * Rr, sy = p.y - 6 + Math.sin(ang) * Rr * 0.66; ctx.fillRect(sx - 1.8, sy - 1.8, 3.6, 3.6); }
  ctx.strokeStyle = 'rgba(224,58,48,0.3)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(p.x, p.y - 6, Rr, Math.PI, 0); ctx.stroke();
  ctx.fillStyle = '#e03a30'; ctx.fillRect(p.x - 1.5, p.y - 6 - Rr, 3, 3);
  ctx.fillStyle = '#9aa2aa'; ctx.font = "7px 'Courier New'"; ctx.textAlign = 'center'; ctx.fillText(st.name.toUpperCase(), p.x, p.y + 15);
}
function _drawTrain(tr) {
  if (!_visible(tr.x, tr.y, 130)) return;
  const a = worldToScreen(tr.x, tr.y);
  ctx.save(); ctx.translate(a.x, a.y); ctx.rotate(tr.ang || 0);
  const L = 80, W = 22;
  ctx.fillStyle = 'rgba(224,58,48,0.1)'; ctx.beginPath(); ctx.ellipse(0, 0, L * 0.55, W * 0.7, 0, 0, Math.PI * 2); ctx.fill();     // underglow
  // sharp black body with a pointed nose (+x)
  const body = (ox, oy, fill) => { ctx.fillStyle = fill; ctx.beginPath(); ctx.moveTo(L / 2 + ox, oy); ctx.lineTo(L / 2 - 15 + ox, -W / 2 + oy); ctx.lineTo(-L / 2 + 5 + ox, -W / 2 + oy); ctx.lineTo(-L / 2 + ox, -W / 2 + 5 + oy); ctx.lineTo(-L / 2 + ox, W / 2 - 5 + oy); ctx.lineTo(-L / 2 + 5 + ox, W / 2 + oy); ctx.lineTo(L / 2 - 15 + ox, W / 2 + oy); ctx.closePath(); ctx.fill(); };
  body(3, 3, 'rgba(0,0,0,0.35)');           // shadow
  body(0, 0, '#08090c');                     // blacker body
  ctx.fillStyle = '#181a20'; ctx.fillRect(-L / 2 + 7, -W / 2 + 1.5, L - 26, 1.6);   // top edge sheen
  ctx.fillStyle = '#e03a30'; ctx.beginPath(); ctx.moveTo(L / 2 - 5, 0); ctx.lineTo(L / 2 - 17, -2.2); ctx.lineTo(-L / 2 + 7, -2.2); ctx.lineTo(-L / 2 + 7, 2.2); ctx.lineTo(L / 2 - 17, 2.2); ctx.closePath(); ctx.fill();   // sharp stripe
  ctx.fillStyle = 'rgba(255,120,110,0.95)'; ctx.beginPath(); ctx.moveTo(L / 2, 0); ctx.lineTo(L / 2 - 9, -2.6); ctx.lineTo(L / 2 - 9, 2.6); ctx.closePath(); ctx.fill();   // nose light
  ctx.fillStyle = 'rgba(150,200,230,0.32)'; for (let i = -1; i <= 1; i++) { ctx.fillRect(i * 18 - 18, -W / 2 + 3.5, 11, 2.4); ctx.fillRect(i * 18 - 18, W / 2 - 6, 11, 2.4); }
  ctx.strokeStyle = 'rgba(0,0,0,0.55)'; ctx.lineWidth = 1; for (const sx of [-12, -36]) { ctx.beginPath(); ctx.moveTo(sx, -W / 2 + 3); ctx.lineTo(sx, W / 2 - 3); ctx.stroke(); }
  ctx.restore();
  if (tr.state === 'dwell') { ctx.strokeStyle = 'rgba(224,58,48,' + (0.32 + 0.28 * Math.sin(Date.now() / 300)) + ')'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(a.x, a.y, C.TRAIN.boardR, 0, Math.PI * 2); ctx.stroke(); }
}
// ── ESCALATOR — clean geometric moving stair, start → spar row ──
function _drawSparEscalator() {
  const E = C.ESCALATOR2; if (!E) return;
  if (!_visibleRect(E.x - 20, E.y - 20, E.w + 40, E.h + 40, 80)) return;
  const a = worldToScreen(E.x, E.y);
  const tt = Date.now() / 1000;
  // recessed track
  ctx.fillStyle = '#0c0c10'; ctx.fillRect(a.x, a.y, E.w, E.h);
  // side rails (charcoal, lit inner edge)
  ctx.fillStyle = '#1a1a20'; ctx.fillRect(a.x, a.y, 10, E.h); ctx.fillRect(a.x + E.w - 10, a.y, 10, E.h);
  ctx.fillStyle = '#2c2c34'; ctx.fillRect(a.x + 9, a.y, 1.5, E.h); ctx.fillStyle = '#2c2c34'; ctx.fillRect(a.x + E.w - 10.5, a.y, 1.5, E.h);
  // moving steps (scroll upward, dir -1), clipped to the track
  ctx.save();
  ctx.beginPath(); ctx.rect(a.x + 10, a.y, E.w - 20, E.h); ctx.clip();
  const stepH = 26, span = E.w - 24;
  const scroll = ((tt * 34) % stepH) * (E.dir || -1);
  for (let y = -stepH; y < E.h + stepH; y += stepH) {
    const sy = a.y + y + scroll;
    ctx.fillStyle = '#15151b'; ctx.fillRect(a.x + 12, sy, span, stepH - 4);
    ctx.fillStyle = '#26262e'; ctx.fillRect(a.x + 12, sy, span, 2);          // step lip
    ctx.fillStyle = 'rgba(0,0,0,0.4)'; ctx.fillRect(a.x + 12, sy + stepH - 5, span, 2);
  }
  // upward red chevrons (direction cue), also scrolling
  const cScroll = ((tt * 60) % 90);
  ctx.strokeStyle = 'rgba(224,58,48,0.5)'; ctx.lineWidth = 2.5; ctx.lineCap = 'round';
  for (let y = E.h; y > -90; y -= 90) {
    const cy = a.y + y - cScroll;
    const cx = a.x + E.w / 2;
    ctx.beginPath();
    ctx.moveTo(cx - 12, cy + 8); ctx.lineTo(cx, cy - 6); ctx.lineTo(cx + 12, cy + 8);
    ctx.stroke();
  }
  ctx.restore();
  // top + bottom caps
  ctx.fillStyle = '#1c1c22'; ctx.fillRect(a.x, a.y - 6, E.w, 8); ctx.fillRect(a.x, a.y + E.h - 2, E.w, 8);
  ctx.fillStyle = 'rgba(224,58,48,0.6)'; ctx.fillRect(a.x, a.y - 6, E.w, 1.5);
  // label
  ctx.fillStyle = '#5a6070'; ctx.font = '7px Courier New'; ctx.textAlign = 'center';
  const lb = worldToScreen(E.x + E.w/2, E.y + E.h + 14);
  ctx.fillText('↑ TO SPARS', lb.x, lb.y);
  ctx.textAlign = 'left';
}

// ── VEHICLE PARKING STATION — organized symmetric rack, right of start ──
function _drawParkingStation() {
  const P = C.LOBBY.PARKING; if (!P) return;
  if (!_visibleRect(P.x - 30, P.y - 44, P.w + 60, P.h + 90, 80)) return;
  const a = worldToScreen(P.x, P.y);
  const tt = Date.now() / 1000;
  const bays = P.bays || 6, bw = P.w / bays;

  // ── CHARGING PAD — dark deck with an energised grid ──
  ctx.fillStyle = '#0a0a0d'; ctx.fillRect(a.x, a.y, P.w, P.h);
  ctx.strokeStyle = 'rgba(224,58,48,0.10)'; ctx.lineWidth = 1;
  for (let gx = 0; gx <= P.w; gx += 20) { ctx.beginPath(); ctx.moveTo(a.x+gx, a.y+8); ctx.lineTo(a.x+gx, a.y+P.h-4); ctx.stroke(); }
  for (let gy = 8; gy <= P.h - 4; gy += 20) { ctx.beginPath(); ctx.moveTo(a.x, a.y+gy); ctx.lineTo(a.x+P.w, a.y+gy); ctx.stroke(); }
  ctx.strokeStyle = '#22242a'; ctx.lineWidth = 2; ctx.strokeRect(a.x + 1, a.y + 1, P.w - 2, P.h - 2);

  // power rail along the top, current pulsing left→right
  ctx.fillStyle = '#101216'; ctx.fillRect(a.x, a.y, P.w, 6);
  const flow = (tt * 90) % (P.w + 60);
  const rg = ctx.createLinearGradient(a.x + flow - 60, 0, a.x + flow, 0);
  rg.addColorStop(0, 'rgba(224,58,48,0)'); rg.addColorStop(1, 'rgba(224,58,48,0.85)');
  ctx.fillStyle = rg; ctx.fillRect(a.x, a.y + 2, P.w, 2);

  // ── BAYS: charging post + arm + floor coil per bay ──
  for (let i = 0; i < bays; i++) {
    const bx = a.x + i * bw, cx = bx + bw / 2;
    const occupied = (snapshot.vehicles || []).some(v => !v.riderId && Math.abs(worldToScreen(v.x, v.y).x - cx) < bw * 0.45);
    const ph = 0.55 + 0.45 * Math.sin(tt * 2.2 + i * 0.9);
    const col = occupied ? [224, 58, 48] : [110, 118, 132];
    const [r, g, b] = col;

    // bay divider
    if (i > 0) { ctx.strokeStyle = 'rgba(80,86,98,0.30)'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(bx, a.y + 12); ctx.lineTo(bx, a.y + P.h - 6); ctx.stroke(); }

    // inductive floor coil
    ctx.strokeStyle = `rgba(${r},${g},${b},${occupied ? 0.30 * ph : 0.12})`;
    ctx.lineWidth = 1.2;
    for (const rr of [9, 14]) { ctx.beginPath(); ctx.ellipse(cx, a.y + P.h - 26, rr, rr * 0.42, 0, 0, Math.PI*2); ctx.stroke(); }

    // charging post + articulated arm
    ctx.fillStyle = '#15161a'; ctx.fillRect(cx - 2.5, a.y + 10, 5, 20);
    ctx.fillStyle = '#1e2026'; ctx.fillRect(cx - 5, a.y + 8, 10, 5);
    ctx.fillStyle = `rgba(${r},${g},${b},${occupied ? 0.95 * ph : 0.35})`;
    if (occupied) { ctx.shadowColor = 'rgba(224,58,48,0.9)'; ctx.shadowBlur = 7 * ph; }
    ctx.fillRect(cx - 3.5, a.y + 9.5, 7, 1.6);                       // status bar
    ctx.shadowBlur = 0;
    // cable drooping to the pad
    ctx.strokeStyle = `rgba(${r},${g},${b},${occupied ? 0.55 : 0.20})`;
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(cx, a.y + 30);
    ctx.quadraticCurveTo(cx + 7, a.y + 40, cx + 1, a.y + P.h - 30); ctx.stroke();

    // bay index
    ctx.fillStyle = 'rgba(150,156,172,0.30)'; ctx.font = '6px Courier New'; ctx.textAlign = 'center';
    ctx.fillText(String(i + 1).padStart(2, '0'), cx, a.y + P.h - 6);
  }

  // ── SIGN ──
  const sgn = worldToScreen(P.x + P.w/2, P.y - 16);
  const pulse = 0.6 + 0.4 * Math.sin(tt * 2);
  ctx.fillStyle = 'rgba(7,7,10,0.96)'; ctx.fillRect(sgn.x - 62, sgn.y - 11, 124, 22);
  ctx.strokeStyle = `rgba(224,58,48,${0.35 + pulse * 0.35})`; ctx.lineWidth = 1;
  ctx.strokeRect(sgn.x - 61.5, sgn.y - 10.5, 123, 21);
  ctx.fillStyle = '#e03a30'; ctx.fillRect(sgn.x - 62, sgn.y - 11, 2, 22);   // brand tab
  ctx.fillStyle = '#e8e8ee'; ctx.font = 'bold 10px Courier New'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('⌁ CHARGING DECK', sgn.x + 2, sgn.y);
  ctx.fillStyle = '#e0665a'; ctx.font = '7px Courier New';
  ctx.fillText('personal craft · press E', sgn.x, sgn.y + 17);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
}

// ── GUN RANGE — practice firing + hat-preview mannequins, below the Spar Shop ──

// Unlock requirement string for a gear id (wins milestone or shop price)

// A hype reward statue: spotlit carved hero figure wearing the gear, on a plinth with a plaque.
// Shared headgear renderer — used by the in-game avatar AND the reward/shop displays so the
// gear looks identical everywhere. (cx, hy) = head centre; accent = brand red.
function _drawGear(gx, cx, hy, gear, accent) {
  accent = accent || '#e03a30';
  const eyes = () => {
    // subtle brows — a touch of definition
    gx.fillStyle = 'rgba(0,0,0,0.28)';
    gx.fillRect(cx - 3.0, hy - 1.7, 2.1, 0.5); gx.fillRect(cx + 0.9, hy - 1.7, 2.1, 0.5);
    // sharp almond eyes, slight inward tilt
    gx.fillStyle = '#141418';
    gx.beginPath(); gx.moveTo(cx - 2.9, hy - 0.6); gx.lineTo(cx - 1.0, hy - 0.2); gx.lineTo(cx - 1.0, hy + 1.0); gx.lineTo(cx - 2.9, hy + 0.7); gx.closePath(); gx.fill();
    gx.beginPath(); gx.moveTo(cx + 2.9, hy - 0.6); gx.lineTo(cx + 1.0, hy - 0.2); gx.lineTo(cx + 1.0, hy + 1.0); gx.lineTo(cx + 2.9, hy + 0.7); gx.closePath(); gx.fill();
    // catchlight
    gx.fillStyle = 'rgba(255,255,255,0.4)';
    gx.fillRect(cx - 2.4, hy - 0.3, 0.5, 0.5); gx.fillRect(cx + 1.5, hy - 0.3, 0.5, 0.5);
  };
  const beanie = (crown, brim, rib) => {
    gx.fillStyle=crown; gx.beginPath(); gx.moveTo(cx-4.8,hy-2.2); gx.quadraticCurveTo(cx,hy-8.2,cx+4.8,hy-2.2); gx.closePath(); gx.fill();
    gx.strokeStyle=rib; gx.lineWidth=0.5;
    for(let i=-3;i<=3;i+=1.5){ gx.beginPath(); gx.moveTo(cx+i,hy-2.4); gx.lineTo(cx+i*0.7,hy-6.4); gx.stroke(); }
    gx.fillStyle=brim; gx.fillRect(cx-5,hy-3,10,1.8);
  };
  const g = gear;
  if (g==='visor'){ eyes(); gx.fillStyle='#0a0a0d'; gx.fillRect(cx-4.2,hy-0.6,8.4,2.5); gx.shadowColor=accent; gx.shadowBlur=4; gx.fillStyle=accent; gx.fillRect(cx-3.6,hy+0.1,7.2,0.9); gx.shadowBlur=0; }
  else if (g==='skimask'){ gx.fillStyle='#1c1c22'; gx.beginPath(); gx.moveTo(cx-4.5,hy-4); gx.lineTo(cx+4.5,hy-4); gx.lineTo(cx+4,hy+2); gx.lineTo(cx+1.6,hy+6.6); gx.lineTo(cx-1.6,hy+6.6); gx.lineTo(cx-4,hy+2); gx.closePath(); gx.fill(); gx.fillStyle='#d8d8d8'; gx.fillRect(cx-3,hy-0.4,2.1,1.3); gx.fillRect(cx+0.9,hy-0.4,2.1,1.3); }
  else if (g==='bandana'){ gx.fillStyle='#141418'; gx.fillRect(cx-2.6,hy-0.8,1.6,1.5); gx.fillRect(cx+1,hy-0.8,1.6,1.5); gx.fillStyle='#1c1c22'; gx.beginPath(); gx.moveTo(cx-4,hy+1.6); gx.lineTo(cx+4,hy+1.6); gx.lineTo(cx+1.6,hy+6.6); gx.lineTo(cx-1.6,hy+6.6); gx.closePath(); gx.fill(); gx.fillStyle=accent; gx.fillRect(cx-4,hy+2,8,0.8); }
  else if (g==='beanie'){ eyes(); beanie('#121216','#1c1c22','#26262c'); gx.fillStyle='#2a2a30'; gx.fillRect(cx-5,hy-3,10,0.5); }
  else if (g==='beanie_red'){ eyes(); beanie('#5a1414','#6e1a1a','#7a2424'); }
  else if (g==='beanie_olive'){ eyes(); beanie('#33331e','#3e3e26','#4a4a2c'); }
  else if (g==='avant_cap'){ eyes();
    // Avant structured cap — low sleek crown, crisp red seam, sharp flat forward brim.
    gx.fillStyle='#16161c'; gx.beginPath(); gx.moveTo(cx-4.4,hy-3.0); gx.lineTo(cx-3.6,hy-6.6); gx.lineTo(cx+3.6,hy-6.6); gx.lineTo(cx+4.4,hy-3.0); gx.closePath(); gx.fill();
    gx.fillStyle='#24242c'; gx.fillRect(cx-3.6,hy-6.6,7.2,0.9);            // crown top panel
    gx.fillStyle=accent; gx.fillRect(cx-4.3,hy-3.8,8.6,0.7);              // crisp accent seam
    gx.fillStyle='#0c0c10'; gx.beginPath(); gx.moveTo(cx-5.2,hy-3.0); gx.lineTo(cx+6.4,hy-3.5); gx.lineTo(cx+5.8,hy-1.9); gx.lineTo(cx-5.0,hy-1.7); gx.closePath(); gx.fill();  // forward brim
    gx.fillStyle='#20202a'; gx.fillRect(cx-5.2,hy-3.05,11.6,0.5);         // brim edge highlight
  }
  else if (g==='cap'){ eyes(); gx.fillStyle='#1a1a20'; gx.fillRect(cx-4.6,hy-5.4,9.2,3.2); gx.fillStyle='#26262c'; gx.fillRect(cx-4.6,hy-5.4,9.2,0.7); gx.fillStyle='#101014'; gx.fillRect(cx+3.5,hy-3,4,1.3); }
  else if (g==='cap_front'){ eyes(); gx.fillStyle='#1a1a20'; gx.fillRect(cx-4.6,hy-5.4,9.2,3); gx.fillStyle=accent; gx.fillRect(cx-4.6,hy-5.4,9.2,0.8); gx.fillStyle='#0d0d11'; gx.fillRect(cx-5,hy-2.7,10,1.5); }
  else if (g==='cap_side'){ eyes(); gx.fillStyle='#1a1a20'; gx.fillRect(cx-4.2,hy-5.4,8.4,3); gx.fillStyle=accent; gx.fillRect(cx-4.2,hy-5.4,8.4,0.8); gx.fillStyle='#0d0d11'; gx.fillRect(cx-6.6,hy-4.2,3.4,1.5); }
  else if (g==='beret'){ eyes(); gx.fillStyle='#15151a'; gx.beginPath(); gx.ellipse(cx-0.5,hy-4.4,5.4,2.6,-0.18,0,Math.PI*2); gx.fill(); gx.fillStyle='#26262c'; gx.fillRect(cx+2.6,hy-7,1.2,1.2); }
  else if (g==='bucket'){ eyes(); gx.fillStyle='#1a1a20'; gx.fillRect(cx-3.8,hy-6,7.6,3.4); gx.fillStyle='#141418'; gx.beginPath(); gx.moveTo(cx-6,hy-2.4); gx.lineTo(cx+6,hy-2.4); gx.lineTo(cx+4.4,hy-0.6); gx.lineTo(cx-4.4,hy-0.6); gx.closePath(); gx.fill(); }
  else if (g==='brim'){ eyes(); gx.fillStyle='#101014'; gx.fillRect(cx-7,hy-2.8,14,1.4); gx.fillStyle='#1a1a20'; gx.fillRect(cx-3.6,hy-6.4,7.2,4); gx.fillStyle=accent; gx.fillRect(cx-3.6,hy-3.6,7.2,0.7); }
  else if (g==='sheisty'){ gx.fillStyle='#16161a'; gx.beginPath(); gx.moveTo(cx-4.6,hy-4.4); gx.lineTo(cx+4.6,hy-4.4); gx.lineTo(cx+4.2,hy+2.2); gx.lineTo(cx+1.8,hy+6.8); gx.lineTo(cx-1.8,hy+6.8); gx.lineTo(cx-4.2,hy+2.2); gx.closePath(); gx.fill(); gx.fillStyle='#0a0a0c'; gx.fillRect(cx-3.2,hy-0.6,6.4,1.9); gx.fillStyle=accent; gx.fillRect(cx-3.2,hy-0.9,6.4,0.5); gx.fillStyle='#0a0a0c'; gx.fillRect(cx-1.4,hy+3,2.8,1.1); }
  else if (g==='helmet'){ eyes(); gx.fillStyle='#22242a'; gx.beginPath(); gx.moveTo(cx-5,hy-1.6); gx.quadraticCurveTo(cx,hy-8.8,cx+5,hy-1.6); gx.closePath(); gx.fill(); gx.fillStyle='#2e3038'; gx.fillRect(cx-5,hy-2.2,10,1.2); gx.fillStyle=accent; gx.fillRect(cx-0.7,hy-8,1.4,6.2); gx.fillStyle='#14151a'; gx.fillRect(cx+3.4,hy-5,1.6,3.2); }
  else if (g==='dark_shiesty'){ gx.fillStyle='#0b0b0d'; gx.beginPath(); gx.moveTo(cx-4.6,hy-4.6); gx.lineTo(cx+4.6,hy-4.6); gx.lineTo(cx+4.2,hy+2.2); gx.lineTo(cx+1.8,hy+6.8); gx.lineTo(cx-1.8,hy+6.8); gx.lineTo(cx-4.2,hy+2.2); gx.closePath(); gx.fill(); gx.fillStyle='#e8e8ec'; gx.fillRect(cx-3,hy-0.6,2.2,1.4); gx.fillRect(cx+0.8,hy-0.6,2.2,1.4); gx.fillStyle='#17171b'; gx.fillRect(cx-4.6,hy-4.6,9.2,0.7); }
  else if (g==='hood'){ gx.fillStyle='#15151a'; gx.beginPath(); gx.moveTo(cx-6,hy+3); gx.quadraticCurveTo(cx-6.4,hy-8,cx,hy-8.4); gx.quadraticCurveTo(cx+6.4,hy-8,cx+6,hy+3); gx.lineTo(cx+3.4,hy+1.4); gx.quadraticCurveTo(cx,hy-1.2,cx-3.4,hy+1.4); gx.closePath(); gx.fill(); gx.fillStyle='#000'; gx.beginPath(); gx.ellipse(cx,hy+0.4,3.4,3.2,0,0,Math.PI*2); gx.fill(); gx.fillStyle='#6a6a76'; gx.fillRect(cx-2.4,hy-0.2,1.5,1.2); gx.fillRect(cx+0.9,hy-0.2,1.5,1.2); gx.fillStyle=accent; gx.fillRect(cx-6,hy+2.4,12,0.6); }
  else if (g==='gasmask'){
    // Redesigned respirator — matte hood, twin ported eye lenses, ribbed filter canister.
    gx.beginPath(); gx.moveTo(cx-4.6,hy-4.4); gx.lineTo(cx+4.6,hy-4.4); gx.lineTo(cx+4.2,hy+2.6); gx.lineTo(cx+2,hy+6.8); gx.lineTo(cx-2,hy+6.8); gx.lineTo(cx-4.2,hy+2.6); gx.closePath();
    const gmg=gx.createLinearGradient(cx,hy-4.4,cx,hy+6.8); gmg.addColorStop(0,'#26292f'); gmg.addColorStop(1,'#0e1014');
    gx.fillStyle=gmg; gx.fill();
    gx.fillStyle='#33373e'; gx.fillRect(cx-4.6,hy-4.4,9.2,0.8);        // brow band
    // twin round lenses with steel rims + glass glare
    for (const ex of [-2.3, 2.3]) {
      gx.fillStyle='#4a4f57'; gx.beginPath(); gx.arc(cx+ex,hy-0.3,2.1,0,Math.PI*2); gx.fill();
      gx.fillStyle='#05060a'; gx.beginPath(); gx.arc(cx+ex,hy-0.3,1.5,0,Math.PI*2); gx.fill();
      gx.fillStyle='rgba(150,190,215,0.4)'; gx.beginPath(); gx.arc(cx+ex-0.5,hy-0.8,0.6,0,Math.PI*2); gx.fill();
    }
    gx.fillStyle=accent; gx.fillRect(cx-4.6,hy-4.4,9.2,0.5);           // brand accent line
    // ribbed filter canister on the cheek
    gx.fillStyle='#2a2e35'; gx.beginPath(); gx.arc(cx,hy+4,2.5,0,Math.PI*2); gx.fill();
    gx.fillStyle='#14161a'; gx.beginPath(); gx.arc(cx,hy+4,1.5,0,Math.PI*2); gx.fill();
    gx.strokeStyle='rgba(90,96,104,0.7)'; gx.lineWidth=0.5;
    for (const rr of [1.9,2.4]){ gx.beginPath(); gx.arc(cx,hy+4,rr,0,Math.PI*2); gx.stroke(); }
    // exhale ports
    gx.fillStyle='#05060a'; gx.fillRect(cx-3.4,hy+3.2,1.2,0.7); gx.fillRect(cx+2.2,hy+3.2,1.2,0.7);
  }
  else if (g==='nvg'){ eyes(); gx.fillStyle='#23262c'; gx.beginPath(); gx.moveTo(cx-5,hy-1.8); gx.quadraticCurveTo(cx,hy-8.8,cx+5,hy-1.8); gx.closePath(); gx.fill(); gx.fillStyle='#2e323a'; gx.fillRect(cx-5,hy-2.4,10,1.2); gx.fillStyle='#14161a'; gx.fillRect(cx-3.4,hy-4.2,6.8,1.6); gx.fillStyle='#2a7a3a'; gx.shadowColor='#3ad65a'; gx.shadowBlur=5; gx.fillRect(cx-3,hy-1.6,2.4,2.6); gx.fillRect(cx+0.6,hy-1.6,2.4,2.6); gx.shadowBlur=0; gx.fillStyle='#7affa0'; gx.fillRect(cx-2.6,hy-1.2,1.6,0.8); gx.fillRect(cx+1,hy-1.2,1.6,0.8); }
  else if (g==='black_bucket'){ eyes(); gx.fillStyle='#0d0d10'; gx.fillRect(cx-3.8,hy-6,7.6,3.4); gx.fillStyle='#08080a'; gx.beginPath(); gx.moveTo(cx-6.2,hy-2.4); gx.lineTo(cx+6.2,hy-2.4); gx.lineTo(cx+4.4,hy-0.4); gx.lineTo(cx-4.4,hy-0.4); gx.closePath(); gx.fill(); gx.fillStyle='#1e1e24'; gx.fillRect(cx-3.8,hy-3.2,7.6,0.6); }
  else if (g==='shemagh'){ gx.fillStyle='#2a2a22'; gx.beginPath(); gx.moveTo(cx-5,hy-4.4); gx.lineTo(cx+5,hy-4.4); gx.lineTo(cx+4.6,hy+2); gx.lineTo(cx+2.2,hy+7.4); gx.lineTo(cx-2.2,hy+7.4); gx.lineTo(cx-4.6,hy+2); gx.closePath(); gx.fill(); gx.strokeStyle='#4a4a3c'; gx.lineWidth=0.4; for(let i=-4;i<=4;i+=2){ gx.beginPath(); gx.moveTo(cx+i,hy-4); gx.lineTo(cx+i*0.6,hy+6.6); gx.stroke(); } gx.fillStyle='#141418'; gx.fillRect(cx-3,hy-0.6,2.2,1.5); gx.fillRect(cx+0.8,hy-0.6,2.2,1.5); gx.fillStyle='#33332a'; gx.beginPath(); gx.moveTo(cx+4.6,hy+1); gx.lineTo(cx+7.4,hy+5.4); gx.lineTo(cx+3.6,hy+4); gx.closePath(); gx.fill(); }
  else if (g==='riot'){ gx.fillStyle='#2a2d34'; gx.beginPath(); gx.moveTo(cx-5.4,hy-1.4); gx.quadraticCurveTo(cx,hy-9.4,cx+5.4,hy-1.4); gx.closePath(); gx.fill(); gx.fillStyle='#373b44'; gx.fillRect(cx-5.4,hy-2,10.8,1.4); gx.fillStyle='rgba(150,190,215,0.34)'; gx.beginPath(); gx.moveTo(cx-4.8,hy-1); gx.lineTo(cx+4.8,hy-1); gx.lineTo(cx+4.2,hy+4.2); gx.lineTo(cx-4.2,hy+4.2); gx.closePath(); gx.fill(); gx.strokeStyle='#8ab4cc'; gx.lineWidth=0.6; gx.stroke(); gx.fillStyle=accent; gx.fillRect(cx-0.8,hy-8.6,1.6,7); gx.fillStyle='#1a1c20'; gx.fillRect(cx-5.4,hy+4,10.8,1.2); }
  else if (g==='wide_brim'){ eyes(); gx.fillStyle='#0c0c0f'; gx.beginPath(); gx.ellipse(cx,hy-2.4,8.6,2.1,0,0,Math.PI*2); gx.fill(); gx.fillStyle='#16161a'; gx.beginPath(); gx.moveTo(cx-3.6,hy-2.6); gx.lineTo(cx-2.8,hy-7.4); gx.lineTo(cx+2.8,hy-7.4); gx.lineTo(cx+3.6,hy-2.6); gx.closePath(); gx.fill(); gx.fillStyle=accent; gx.fillRect(cx-3.4,hy-3.6,6.8,0.8); }
  else if (g==='cyber_visor'){ gx.fillStyle='#101014'; gx.beginPath(); gx.moveTo(cx-5,hy-3.4); gx.lineTo(cx+5,hy-3.4); gx.lineTo(cx+4.6,hy+0.4); gx.lineTo(cx-4.6,hy+0.4); gx.closePath(); gx.fill(); gx.shadowColor=accent; gx.shadowBlur=7; gx.fillStyle=accent; gx.fillRect(cx-4.2,hy-1.6,8.4,0.9); gx.shadowBlur=0; gx.fillStyle='#2a2a32'; gx.fillRect(cx-5,hy-3.4,10,0.7); gx.fillStyle='#d8b48c'; gx.beginPath(); gx.moveTo(cx-3.6,hy+0.6); gx.lineTo(cx+3.6,hy+0.6); gx.lineTo(cx+1.6,hy+6.6); gx.lineTo(cx-1.6,hy+6.6); gx.closePath(); gx.fill(); }
  else if (g==='broken_halo'){ eyes(); gx.save(); gx.shadowColor='#ffe9a8'; gx.shadowBlur=9; gx.strokeStyle='#ffe9a8'; gx.lineWidth=1.2; gx.beginPath(); gx.ellipse(cx,hy-7.6,4.8,1.6,0,0.35,Math.PI*0.86); gx.stroke(); gx.beginPath(); gx.ellipse(cx,hy-7.6,4.8,1.6,0,Math.PI*1.12,Math.PI*1.86); gx.stroke(); gx.restore(); gx.fillStyle='rgba(255,233,168,0.55)'; gx.fillRect(cx+3.2,hy-6.6,0.8,1.4); gx.fillRect(cx-4.1,hy-8.2,0.7,1.2); }
  else if (g==='welder'){ gx.fillStyle='#20222a'; gx.beginPath(); gx.moveTo(cx-4.8,hy-5); gx.lineTo(cx+4.8,hy-5); gx.lineTo(cx+4.4,hy+3.4); gx.lineTo(cx+2,hy+7.2); gx.lineTo(cx-2,hy+7.2); gx.lineTo(cx-4.4,hy+3.4); gx.closePath(); gx.fill(); gx.fillStyle='#2c2f38'; gx.fillRect(cx-4.8,hy-5,9.6,1.2); gx.fillStyle='#07070a'; gx.fillRect(cx-3.4,hy-1.2,6.8,2.6); gx.fillStyle='#3a3f4a'; gx.fillRect(cx-3.4,hy-1.2,6.8,0.5); gx.fillStyle='#16181e'; gx.fillRect(cx-4.4,hy+3.6,8.8,1.1); }
  else if (g==='welder_graf'){
    // GRAFFITI WELDER — glossy black shell with a magenta-into-black airbrush fade + drips.
    gx.beginPath(); gx.moveTo(cx-4.9,hy-5.2); gx.lineTo(cx+4.9,hy-5.2); gx.lineTo(cx+4.5,hy+3.4); gx.lineTo(cx+2,hy+7.4); gx.lineTo(cx-2,hy+7.4); gx.lineTo(cx-4.5,hy+3.4); gx.closePath();
    const wgg = gx.createLinearGradient(cx-5,hy-5,cx+5,hy+7);
    wgg.addColorStop(0,'#07060a'); wgg.addColorStop(0.5,'#5a0a3a'); wgg.addColorStop(0.72,'#c81e7a'); wgg.addColorStop(1,'#0a060c');
    gx.fillStyle=wgg; gx.fill();
    gx.save(); gx.clip();
    // magenta spray highlight
    gx.shadowColor='#ff3aa0'; gx.shadowBlur=6; gx.fillStyle='rgba(255,58,160,0.55)';
    gx.beginPath(); gx.ellipse(cx+1,hy+1,4.4,3.2,-0.5,0,Math.PI*2); gx.fill(); gx.shadowBlur=0;
    // drips
    gx.fillStyle='#ff3aa0'; gx.fillRect(cx-2.6,hy+2,0.7,3.2); gx.fillRect(cx+2.2,hy+1,0.7,4); gx.fillRect(cx-0.2,hy+3,0.6,2.4);
    // white tag scrawl
    gx.strokeStyle='rgba(240,240,246,0.85)'; gx.lineWidth=0.8; gx.beginPath(); gx.moveTo(cx-3.4,hy-3.4); gx.lineTo(cx-1,hy-2.2); gx.lineTo(cx-2.6,hy-1.2); gx.lineTo(cx+0.8,hy-0.2); gx.stroke();
    gx.restore();
    // glossy visor slit + rim
    gx.fillStyle='#050408'; gx.fillRect(cx-3.4,hy-1.4,6.8,2.6);
    gx.fillStyle='#ff3aa0'; gx.fillRect(cx-3.4,hy-1.4,6.8,0.5);
    gx.fillStyle='rgba(255,120,200,0.5)'; gx.fillRect(cx-3,hy-1,1.6,0.7);
    gx.fillStyle='#0a0810'; gx.fillRect(cx-4.5,hy+3.6,9,1.2);
    // chrome edge catch
    gx.fillStyle='rgba(220,180,210,0.35)'; gx.fillRect(cx-4.9,hy-5.2,9.8,0.7);
  }
  else if (g==='mono_eye'){ gx.fillStyle='#141418'; gx.fillRect(cx-4.6,hy-1.4,9.2,2.2); gx.shadowColor=accent; gx.shadowBlur=6; gx.fillStyle=accent; gx.beginPath(); gx.arc(cx+1.6,hy-0.3,1.5,0,Math.PI*2); gx.fill(); gx.shadowBlur=0; gx.fillStyle='#2a2a32'; gx.fillRect(cx-4.6,hy-1.4,9.2,0.5); gx.fillStyle='#0a0a0c'; gx.fillRect(cx-5.2,hy-1.2,0.8,1.8); gx.fillRect(cx+4.4,hy-1.2,0.8,1.8); }
  else if (g==='blindfold'){ gx.fillStyle='#17171b'; gx.fillRect(cx-4.8,hy-1.2,9.6,2.4); gx.fillStyle='#101014'; gx.fillRect(cx-4.8,hy+0.6,9.6,0.6); gx.fillStyle='#22222a'; gx.beginPath(); gx.moveTo(cx+4.6,hy+0.4); gx.lineTo(cx+6.6,hy+3.6); gx.lineTo(cx+4.2,hy+2.2); gx.closePath(); gx.fill(); }
  else if (g==='samurai'){ gx.fillStyle='#16121a'; gx.beginPath(); gx.moveTo(cx-4.8,hy-4.6); gx.lineTo(cx+4.8,hy-4.6); gx.lineTo(cx+4.4,hy+2.6); gx.lineTo(cx+1.8,hy+7.4); gx.lineTo(cx-1.8,hy+7.4); gx.lineTo(cx-4.4,hy+2.6); gx.closePath(); gx.fill(); gx.fillStyle='#2a1a22'; gx.beginPath(); gx.moveTo(cx-4.4,hy+1.2); gx.lineTo(cx+4.4,hy+1.2); gx.lineTo(cx+1.8,hy+7.4); gx.lineTo(cx-1.8,hy+7.4); gx.closePath(); gx.fill(); gx.strokeStyle='#c8ccd4'; gx.lineWidth=0.5; for(let i=-3;i<=3;i+=1.5){ gx.beginPath(); gx.moveTo(cx+i,hy+2); gx.lineTo(cx+i*0.5,hy+7); gx.stroke(); } gx.shadowColor=accent; gx.shadowBlur=6; gx.fillStyle=accent; gx.fillRect(cx-3.4,hy-1.4,2.4,1.5); gx.fillRect(cx+1,hy-1.4,2.4,1.5); gx.shadowBlur=0; gx.fillStyle='#3a2a1a'; gx.beginPath(); gx.moveTo(cx-5.4,hy-4.4); gx.lineTo(cx-2.6,hy-8.6); gx.lineTo(cx-1.6,hy-4.6); gx.closePath(); gx.fill(); gx.beginPath(); gx.moveTo(cx+5.4,hy-4.4); gx.lineTo(cx+2.6,hy-8.6); gx.lineTo(cx+1.6,hy-4.6); gx.closePath(); gx.fill(); }
  else if (g==='pilot'){ gx.fillStyle='#20242a'; gx.beginPath(); gx.moveTo(cx-5,hy-1.4); gx.quadraticCurveTo(cx,hy-9,cx+5,hy-1.4); gx.closePath(); gx.fill(); gx.fillStyle='#2c3038'; gx.fillRect(cx-5,hy-2.2,10,1.2); gx.fillStyle='#0a0c10'; gx.beginPath(); gx.moveTo(cx-4.6,hy-1.2); gx.lineTo(cx+4.6,hy-1.2); gx.lineTo(cx+4,hy+2.6); gx.lineTo(cx-4,hy+2.6); gx.closePath(); gx.fill(); gx.fillStyle='rgba(160,200,225,0.28)'; gx.beginPath(); gx.moveTo(cx-4.2,hy-0.8); gx.lineTo(cx+1.2,hy-0.8); gx.lineTo(cx-1.4,hy+2.2); gx.lineTo(cx-3.8,hy+2.2); gx.closePath(); gx.fill(); gx.fillStyle='#1a1e24'; gx.beginPath(); gx.arc(cx+0.4,hy+4.6,2.4,0,Math.PI*2); gx.fill(); gx.fillStyle='#3a4048'; gx.fillRect(cx+2.4,hy+3.8,2.6,1.6); gx.fillStyle=accent; gx.fillRect(cx-0.7,hy-8.4,1.4,2.4); }
  else if (g==='tac_beret'){ eyes(); gx.fillStyle='#1a1e1a'; gx.beginPath(); gx.ellipse(cx-0.6,hy-4.6,5.6,2.8,-0.2,0,Math.PI*2); gx.fill(); gx.fillStyle='#0f120f'; gx.beginPath(); gx.ellipse(cx-0.6,hy-3.6,5.4,2.2,-0.2,0,Math.PI*2); gx.fill(); gx.fillStyle='#2a2f2a'; gx.fillRect(cx-4.6,hy-3.2,9.2,1); gx.fillStyle=accent; gx.beginPath(); gx.arc(cx+2.8,hy-5.6,1.2,0,Math.PI*2); gx.fill(); gx.fillStyle='#0a0a0c'; gx.fillRect(cx+2.4,hy-6,0.8,0.8); }
  else if (g==='half_cap'){ gx.fillStyle='#17171b'; gx.beginPath(); gx.moveTo(cx-4.2,hy+0.8); gx.lineTo(cx+4.2,hy+0.8); gx.lineTo(cx+3.6,hy+3.4); gx.lineTo(cx+1.6,hy+7); gx.lineTo(cx-1.6,hy+7); gx.lineTo(cx-3.6,hy+3.4); gx.closePath(); gx.fill(); gx.fillStyle='#22222a'; gx.fillRect(cx-3.4,hy+2.6,6.8,0.6); gx.fillStyle='#141418'; gx.fillRect(cx-2.4,hy+1.2,1.4,1.2); gx.fillRect(cx+1,hy+1.2,1.4,1.2); gx.fillStyle='#141418'; gx.fillRect(cx-2.6,hy-0.8,1.6,1.4); gx.fillRect(cx+1,hy-0.8,1.6,1.4); gx.fillStyle='#1a1a20'; gx.fillRect(cx-4.6,hy-5.4,9.2,3.1); gx.fillStyle=accent; gx.fillRect(cx-4.6,hy-5.4,9.2,0.8); gx.fillStyle='#0d0d11'; gx.fillRect(cx+3.5,hy-2.6,4.2,1.4); }
  else if (g==='agent_shades'){ gx.fillStyle='#0a0a0c'; gx.fillRect(cx-4.6,hy-1.5,9.2,2.4); gx.fillStyle='#16161c'; gx.fillRect(cx-4.6,hy-1.5,9.2,0.6); gx.fillStyle='rgba(200,210,225,0.20)'; gx.fillRect(cx-4,hy-1.1,1.6,0.9); gx.fillRect(cx+1.2,hy-1.1,1.6,0.9); gx.fillStyle='#0a0a0c'; gx.fillRect(cx-5.4,hy-1.3,0.9,1.6); gx.fillRect(cx+4.5,hy-1.3,0.9,1.6); gx.strokeStyle='rgba(220,220,228,0.6)'; gx.lineWidth=0.6; gx.beginPath(); gx.moveTo(cx+4.8,hy-0.2); gx.quadraticCurveTo(cx+6.2,hy+2.6,cx+4.6,hy+5.4); gx.stroke(); gx.fillStyle='#d8d8de'; gx.beginPath(); gx.arc(cx+4.8,hy-0.4,0.8,0,Math.PI*2); gx.fill(); }
  else if (g==='comms'){ eyes(); gx.fillStyle='#1a1a20'; gx.fillRect(cx-4.6,hy-5.2,9.2,3); gx.fillStyle='#26262c'; gx.fillRect(cx-4.6,hy-5.2,9.2,0.7); gx.fillStyle='#0d0d11'; gx.fillRect(cx+3.4,hy-3,4,1.3); /* headset band */ gx.strokeStyle='#2a2a32'; gx.lineWidth=1.4; gx.beginPath(); gx.arc(cx,hy-1.6,5.4,Math.PI*1.08,Math.PI*1.92); gx.stroke(); /* earcup */ gx.fillStyle='#141418'; gx.fillRect(cx-6.4,hy-1.8,2.2,3.4); gx.fillStyle=accent; gx.fillRect(cx-6.2,hy-1.4,1.8,0.8); /* boom mic */ gx.strokeStyle='#3a3a42'; gx.lineWidth=0.8; gx.beginPath(); gx.moveTo(cx-5.2,hy+1); gx.quadraticCurveTo(cx-3,hy+3.4,cx-0.6,hy+2.4); gx.stroke(); gx.fillStyle='#0a0a0c'; gx.beginPath(); gx.arc(cx-0.4,hy+2.4,1,0,Math.PI*2); gx.fill(); }
  else if (g==='ear_wire'){ eyes(); /* clear earpiece + coiled wire down the neck */ gx.fillStyle='#d8d8de'; gx.beginPath(); gx.arc(cx+4.4,hy+0.2,1.3,0,Math.PI*2); gx.fill(); gx.fillStyle='#0a0a0c'; gx.beginPath(); gx.arc(cx+4.4,hy+0.2,0.5,0,Math.PI*2); gx.fill(); gx.strokeStyle='rgba(220,220,228,0.7)'; gx.lineWidth=0.7; gx.beginPath(); gx.moveTo(cx+4.6,hy+1.2); gx.bezierCurveTo(cx+6.2,hy+3,cx+4.4,hy+4.4,cx+5.6,hy+6.2); gx.stroke(); gx.fillStyle=accent; gx.fillRect(cx+4,hy-0.4,0.9,0.9); }
  else if (g==='antenna'){ eyes(); gx.fillStyle='#16161c'; gx.fillRect(cx-4.6,hy-5,9.2,2.8); gx.fillStyle='#26262c'; gx.fillRect(cx-4.6,hy-5,9.2,0.7); /* two whip antennas */ gx.strokeStyle='#3a3a44'; gx.lineWidth=0.8; gx.beginPath(); gx.moveTo(cx-2.4,hy-4.6); gx.lineTo(cx-3.6,hy-11); gx.stroke(); gx.beginPath(); gx.moveTo(cx+2.4,hy-4.6); gx.lineTo(cx+3.4,hy-9.4); gx.stroke(); gx.shadowColor=accent; gx.shadowBlur=5; gx.fillStyle=accent; gx.beginPath(); gx.arc(cx-3.6,hy-11,0.9,0,Math.PI*2); gx.fill(); gx.beginPath(); gx.arc(cx+3.4,hy-9.4,0.9,0,Math.PI*2); gx.fill(); gx.shadowBlur=0; }
  else if (g==='operator'){ eyes(); /* low-pro cap + folded headset over one ear */ gx.fillStyle='#15151a'; gx.fillRect(cx-4.6,hy-5.2,9.2,3); gx.fillStyle='#22222a'; gx.fillRect(cx-4.6,hy-5.2,9.2,0.7); gx.fillStyle='#0d0d11'; gx.fillRect(cx+3.4,hy-3.1,4,1.3); gx.fillStyle='#141418'; gx.fillRect(cx+4.2,hy-1.6,2,3.4); /* single earcup */ gx.fillStyle=accent; gx.fillRect(cx+4.4,hy-1.2,1.6,0.7); gx.strokeStyle='#2a2a32'; gx.lineWidth=1.2; gx.beginPath(); gx.arc(cx+1.4,hy-2.2,4.4,Math.PI*1.7,Math.PI*2.25); gx.stroke(); }
  else if (g==='throat_mic'){ eyes(); /* throat mic band + wire */ gx.fillStyle='#141418'; gx.fillRect(cx-4.4,hy+4.4,8.8,1.6); gx.fillStyle='#2a2a32'; gx.fillRect(cx-1.4,hy+4.2,2.8,2); gx.fillStyle=accent; gx.fillRect(cx-0.5,hy+4.6,1,1); gx.strokeStyle='rgba(200,200,210,0.6)'; gx.lineWidth=0.6; gx.beginPath(); gx.moveTo(cx+2.4,hy+5.2); gx.quadraticCurveTo(cx+5,hy+3.4,cx+4.2,hy+0.6); gx.stroke(); }
  else if (g==='segment_visor'){
    // Pale segmented helm — rounded crown + stacked visor bands fully covering the eyes,
    // defined nose bridge, lower face exposed.
    gx.fillStyle='#e6e3da'; gx.beginPath(); gx.moveTo(cx-5,hy-1.2); gx.quadraticCurveTo(cx,hy-9.4,cx+5,hy-1.2); gx.closePath(); gx.fill();
    gx.fillStyle='#f3f1ea'; gx.beginPath(); gx.moveTo(cx-4.2,hy-2.2); gx.quadraticCurveTo(cx,hy-8.6,cx+4.2,hy-2.2); gx.closePath(); gx.fill(); // crown highlight
    // stacked visor slats (3 bands) over the eyes
    for(let i=0;i<3;i++){ const yy=hy-1.4+i*1.5; gx.fillStyle = i===1 ? '#e2dfd6' : '#eeece4'; gx.fillRect(cx-4.6, yy, 9.2, 1.25); }
    gx.strokeStyle='rgba(38,38,44,0.5)'; gx.lineWidth=0.4;
    for(let i=0;i<4;i++){ const yy=hy-1.5+i*1.5; gx.beginPath(); gx.moveTo(cx-4.6,yy); gx.lineTo(cx+4.6,yy); gx.stroke(); }
    // nose bridge notch dropping out of the visor
    gx.fillStyle='#cfccc2'; gx.beginPath(); gx.moveTo(cx-1,hy+3.1); gx.lineTo(cx+1,hy+3.1); gx.lineTo(cx,hy+5.2); gx.closePath(); gx.fill();
    // soft right-side shadow for form
    gx.fillStyle='rgba(58,56,66,0.16)'; gx.fillRect(cx+3.4,hy-1.2,1.3,4.4);
  }
  else if (g==='gilded_visor'){
    // VESPER — a ceremonial gold visor-helm nobody else wears: crowned ridge, mirrored gold band.
    gx.fillStyle='#3a2e12'; gx.beginPath(); gx.moveTo(cx-5,hy-1.4); gx.quadraticCurveTo(cx,hy-9.6,cx+5,hy-1.4); gx.closePath(); gx.fill();
    gx.save(); gx.shadowColor='#e6c25a'; gx.shadowBlur=6;
    gx.fillStyle='#e6c25a'; gx.beginPath(); gx.moveTo(cx-4.4,hy-2); gx.quadraticCurveTo(cx,hy-8.8,cx+4.4,hy-2); gx.closePath(); gx.fill();
    gx.restore();
    gx.fillStyle='#8a6a1e'; gx.beginPath(); gx.moveTo(cx-4.4,hy-2); gx.quadraticCurveTo(cx,hy-5.6,cx+4.4,hy-2); gx.closePath(); gx.fill(); // inner shade
    // crown ridge spikes
    gx.fillStyle='#f0d88a'; for(let i=-2;i<=2;i++){ gx.beginPath(); gx.moveTo(cx+i*1.8-0.8,hy-6.6); gx.lineTo(cx+i*1.8,hy-9.2); gx.lineTo(cx+i*1.8+0.8,hy-6.6); gx.closePath(); gx.fill(); }
    // mirrored visor band over the eyes
    gx.fillStyle='#0a0a0c'; gx.fillRect(cx-4.4,hy-1.2,8.8,2.4);
    gx.shadowColor='#ffe9a8'; gx.shadowBlur=5; gx.fillStyle='#ffe9a8'; gx.fillRect(cx-4,hy-0.4,8,0.7); gx.shadowBlur=0;
  }
  else if (g==='obsidian_crown'){
    // KOROVA — a black faceted crown-helm with a single ice-blue sight slit. Exclusive.
    gx.fillStyle='#0b0d12'; gx.beginPath(); gx.moveTo(cx-5,hy-1.2); gx.lineTo(cx-3.4,hy-8.4); gx.lineTo(cx,hy-9.6); gx.lineTo(cx+3.4,hy-8.4); gx.lineTo(cx+5,hy-1.2); gx.closePath(); gx.fill();
    gx.fillStyle='#171b22'; gx.beginPath(); gx.moveTo(cx-3.6,hy-2); gx.lineTo(cx,hy-8.6); gx.lineTo(cx+3.6,hy-2); gx.closePath(); gx.fill(); // facet highlight
    // crown points
    gx.fillStyle='#0b0d12'; for(let i=-1;i<=1;i++){ gx.beginPath(); gx.moveTo(cx+i*3-1,hy-8); gx.lineTo(cx+i*3,hy-11); gx.lineTo(cx+i*3+1,hy-8); gx.closePath(); gx.fill(); }
    // ice sight slit
    gx.fillStyle='#05070a'; gx.fillRect(cx-4.2,hy-1,8.4,2.2);
    gx.save(); gx.shadowColor='#7ad0ff'; gx.shadowBlur=7; gx.fillStyle='#7ad0ff'; gx.fillRect(cx-3.6,hy-0.3,7.2,0.9); gx.restore();
    gx.fillStyle='#cfeeff'; gx.fillRect(cx-3.6,hy-0.3,1.6,0.9);
  }
  else if (g==='open_shiesty'){
    // A shiesty cut open at the brow — a sliver of the wearer's actual head (skin + eyes) shows.
    gx.fillStyle='#141418'; gx.beginPath(); gx.moveTo(cx-4.7,hy-1.4); gx.quadraticCurveTo(cx,hy-8.6,cx+4.7,hy-1.4); gx.closePath(); gx.fill();   // crown cap
    gx.fillStyle=accent; gx.fillRect(cx-4.4,hy-1.9,8.8,0.6);                                                                                   // accent trim
    // gap (hy-1.4 .. hy+1.2) leaves the head beneath exposed — draw the eyes into that sliver
    gx.fillStyle='#141418'; gx.fillRect(cx-2.6,hy-0.5,1.6,1.5); gx.fillRect(cx+1,hy-0.5,1.6,1.5);
    // lower mask over nose/mouth/chin
    gx.fillStyle='#16161a'; gx.beginPath(); gx.moveTo(cx-4.4,hy+1.2); gx.lineTo(cx+4.4,hy+1.2); gx.lineTo(cx+4,hy+3); gx.lineTo(cx+1.8,hy+6.9); gx.lineTo(cx-1.8,hy+6.9); gx.lineTo(cx-4,hy+3); gx.closePath(); gx.fill();
    gx.fillStyle='#0a0a0c'; gx.fillRect(cx-4.4,hy+1.2,8.8,0.7);
    gx.fillStyle=accent; gx.fillRect(cx-1.2,hy+4.6,2.4,0.7);   // small brand mark on the mask
  }
  else if (g==='tech_specs'){
    // Black tech glasses + a discreet in-ear comms piece on a thin wire (no headset band).
    gx.fillStyle='#0a0a0d'; gx.fillRect(cx-3.8,hy-1.5,3.4,2.6); gx.fillRect(cx+0.4,hy-1.5,3.4,2.6);   // black lenses/frame
    gx.fillStyle='#141418'; gx.fillRect(cx-0.5,hy-1,1,0.8);                                            // bridge
    gx.fillStyle='rgba(120,150,180,0.22)'; gx.fillRect(cx-3.4,hy-1.2,1,0.6); gx.fillRect(cx+0.8,hy-1.2,1,0.6); // faint glass glint
    gx.fillStyle='#0a0a0d'; gx.fillRect(cx-4.4,hy-1.2,0.8,0.8); gx.fillRect(cx+3.6,hy-1.2,0.8,0.8);    // temple arms
    // comms earpiece + wire (no band)
    gx.fillStyle='#1a1c22'; gx.beginPath(); gx.arc(cx+4.7,hy+0.4,1.2,0,Math.PI*2); gx.fill();
    gx.fillStyle=accent; gx.beginPath(); gx.arc(cx+4.7,hy+0.4,0.5,0,Math.PI*2); gx.fill();             // live LED
    gx.strokeStyle='rgba(44,46,54,0.85)'; gx.lineWidth=0.7; gx.beginPath(); gx.moveTo(cx+4.7,hy+1.5); gx.quadraticCurveTo(cx+4,hy+4,cx+2.6,hy+5.4); gx.stroke();  // wire down the jaw
  }
  else { eyes(); }
}

// A reward/preview display: the ACTUAL in-game character, true to size, wearing the gear,
// on a lit plinth with a plaque. Same model the players use — no more tiny statues.


// ── SPAR SHOP — standalone symmetric brutalist building (top-right, beside Grand spar) ──
function _drawSparShop() {
  const s = C.SPAR_SHOP; if (!s) return;
  if (!_visibleRect(s.x - 20, s.y - 40, s.w + 40, s.h + 80, 80)) return;
  const tt = Date.now() / 1000;
  const a = worldToScreen(s.x, s.y);
  const cx = a.x + s.w / 2;               // facade is mirror-symmetric about cx
  const pulse = 0.6 + 0.4 * Math.sin(tt * 2);

  // 1. Ground shadow
  ctx.fillStyle = 'rgba(0,0,0,0.6)';
  ctx.fillRect(a.x + 5, a.y + 8, s.w, s.h);

  // 2. Main facade — charcoal slab, lit from top-left
  const fg = ctx.createLinearGradient(a.x, 0, a.x + s.w, 0);
  fg.addColorStop(0, '#0e0e12'); fg.addColorStop(0.5, '#24242b'); fg.addColorStop(1, '#0a0a0e');
  ctx.fillStyle = fg;
  ctx.fillRect(a.x, a.y, s.w, s.h);
  // brushed vertical concrete lines
  ctx.fillStyle = 'rgba(70,70,78,0.25)';
  for (let i = 8; i < s.w; i += 10) ctx.fillRect(a.x + i, a.y + 10, 1, s.h - 20);
  // sharp top highlight + dark base
  ctx.fillStyle = '#3a3a44'; ctx.fillRect(a.x, a.y, s.w, 2);
  ctx.fillStyle = '#000';    ctx.fillRect(a.x, a.y + s.h - 2, s.w, 2);

  // 3. Stepped roofline (3 symmetric tiers) — poise
  const tiers = [{w:s.w,      h:0},  {w:s.w*0.62, h:-10}, {w:s.w*0.30, h:-22}];
  for (let i = 1; i < tiers.length; i++) {
    const t = tiers[i];
    ctx.fillStyle = i === 1 ? '#16161c' : '#1c1c24';
    ctx.fillRect(cx - t.w/2, a.y + t.h, t.w, -t.h + 2);
    ctx.fillStyle = '#3a3a44';
    ctx.fillRect(cx - t.w/2, a.y + t.h, t.w, 1.5);
  }
  // crown marker — red beacon at apex
  ctx.fillStyle = `rgba(224,58,48,${pulse})`;
  ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 8;
  ctx.fillRect(cx - 1.5, a.y - 26, 3, 6);
  ctx.shadowBlur = 0;

  // 4. Symmetric flanking window slits (2 each side) with faint interior glow
  const winY = a.y + 60, winH = 120, winW = 16;
  const offs = [54, 92];
  for (const ox of offs) {
    for (const sgn of [-1, 1]) {
      const wx = cx + sgn * ox - winW/2;
      ctx.fillStyle = '#05060a'; ctx.fillRect(wx - 2, winY - 2, winW + 4, winH + 4); // frame
      const wg = ctx.createLinearGradient(0, winY, 0, winY + winH);
      wg.addColorStop(0, `rgba(224,58,48,${0.10 + pulse*0.05})`);
      wg.addColorStop(1, 'rgba(10,12,18,0.95)');
      ctx.fillStyle = wg; ctx.fillRect(wx, winY, winW, winH);
      ctx.fillStyle = 'rgba(150,160,190,0.12)'; ctx.fillRect(wx, winY, 1, winH); // edge catch
    }
  }

  // 5. Recessed central entrance with red lintel glow
  const dA = worldToScreen(s.door.x, s.y + s.h - 70);
  const dW = s.door.w, dH = 70;
  ctx.fillStyle = '#050507'; ctx.fillRect(dA.x - 6, dA.y, dW + 12, dH);  // recess
  ctx.fillStyle = '#0a0a0e'; ctx.fillRect(dA.x, dA.y + 4, dW, dH - 4);   // doorway dark
  // red lintel
  ctx.fillStyle = `rgba(224,58,48,${0.5 + pulse*0.4})`;
  ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 10;
  ctx.fillRect(dA.x - 6, dA.y, dW + 12, 3);
  ctx.shadowBlur = 0;
  // door floor light spill
  _lightSpill(cx, dA.y + dH + 6, 70, '#e03a30', 0.10 + pulse * 0.06);

  // 6. Sign plate — "▣ SPAR SHOP" centered above entrance
  const sgnA = worldToScreen(cx, s.y + s.h - 92);
  ctx.fillStyle = 'rgba(8,8,12,0.95)';
  ctx.fillRect(sgnA.x - 70, sgnA.y - 11, 140, 22);
  ctx.strokeStyle = `rgba(224,58,48,${pulse})`; ctx.lineWidth = 1.5;
  ctx.strokeRect(sgnA.x - 69.5, sgnA.y - 10.5, 139, 21);
  ctx.fillStyle = '#e8e8ee'; ctx.font = 'bold 11px Courier New';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 6;
  ctx.fillText('▣ SPAR SHOP', sgnA.x, sgnA.y);
  ctx.shadowBlur = 0;

  // 7. Base plinth
  ctx.fillStyle = '#08080b';
  ctx.fillRect(a.x - 6, a.y + s.h - 4, s.w + 12, 8);
  ctx.fillStyle = `rgba(224,58,48,${pulse*0.5})`;
  ctx.fillRect(a.x - 6, a.y + s.h - 4, s.w + 12, 1);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
}

// ── LEADERBOARD STATUE — top 3 spar legends on a podium near the spar complex ──
function _drawLeaderboardStatue() {
  const lb = roomInfo.leaderboard;
  const cx = 1560, baseY = 1396; // top-center of lobby, just under the spar complex
  if (!_visibleRect(cx - 130, baseY - 130, 260, 170, 80)) return;
  // plinth slab
  ctx.fillStyle = '#15151a'; ctx.fillRect(cx - 120, baseY, 240, 12);
  ctx.fillStyle = '#0c0c10'; ctx.fillRect(cx - 120, baseY + 12, 240, 5);
  // title
  ctx.fillStyle = '#5a5a64'; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center';
  ctx.fillText('◆ SPAR LEGENDS', cx, baseY - 104);
  // podium order: #2 left, #1 center, #3 right
  const slots = [
    {rank:2, dx:-74, h:34, accent:'#c8c8c8'},
    {rank:1, dx:0,   h:52, accent:'#e0b040'},
    {rank:3, dx:62,  h:24, accent:'#b07840'},
  ];
  for (const s of slots) {
    const px = cx + s.dx, top = baseY - s.h;
    // pedestal block
    ctx.fillStyle = '#1c1c22'; ctx.fillRect(px - 22, top, 44, s.h);
    ctx.fillStyle = '#26262c'; ctx.fillRect(px - 22, top, 44, 3);
    ctx.fillStyle = s.accent; ctx.fillRect(px - 22, top, 3, s.h); // accent edge
    ctx.fillStyle = '#0c0c10'; ctx.font = 'bold 8px Courier New';
    ctx.fillText('#' + s.rank, px, baseY - 4);
    const entry = lb && lb[s.rank - 1];
    // stone statue figure (sleek tactical silhouette) standing on the pedestal
    const fy = top - 4;
    const stone = entry ? '#5a5a64' : '#2a2a30';
    ctx.fillStyle = stone;
    // torso
    ctx.beginPath();
    ctx.moveTo(px - 6, fy - 12); ctx.lineTo(px + 6, fy - 12);
    ctx.lineTo(px + 5, fy); ctx.lineTo(px - 5, fy); ctx.closePath(); ctx.fill();
    // head (sharp jaw)
    ctx.beginPath();
    ctx.moveTo(px - 3.5, fy - 22); ctx.lineTo(px + 3.5, fy - 22);
    ctx.lineTo(px + 3, fy - 16); ctx.lineTo(px + 1.2, fy - 12.5);
    ctx.lineTo(px - 1.2, fy - 12.5); ctx.lineTo(px - 3, fy - 16); ctx.closePath(); ctx.fill();
    // accent visor line on the champ
    if (s.rank === 1 && entry) { ctx.fillStyle = s.accent; ctx.fillRect(px - 3, fy - 18, 6, 1.4); }
    // name + wins
    if (entry) {
      ctx.fillStyle = s.accent; ctx.font = 'bold 8px Courier New';
      ctx.fillText(entry.name.slice(0, 10), px, fy - 27);
      ctx.fillStyle = '#7a7a84'; ctx.font = '7px Courier New';
      ctx.fillText(entry.wins + 'W', px, fy - 19);
    } else {
      ctx.fillStyle = '#3a3a42'; ctx.font = '7px Courier New';
      ctx.fillText('—', px, fy - 26);
    }
  }
  ctx.textAlign = 'left';
}

// Ambient ember/dust particles — persistent, drift upward slowly with sway.
let _embers = null;
function _drawEmbers(lobby) {
  if (_lowFX) return;                    // ambient decoration — first thing to shed when frames drop
  if (!_embers) {
    _embers = [];
    const emberCount = isMobile ? 14 : 36;
    for (let i = 0; i < emberCount; i++) {
      _embers.push({
        x: lobby.x + Math.random() * lobby.w,
        y: lobby.y - 150 + Math.random() * (lobby.h + 300),
        spd: 4 + Math.random() * 10,
        sway: 0.3 + Math.random() * 0.7,
        phase: Math.random() * Math.PI * 2,
        size: Math.random() < 0.2 ? 2 : 1,
        warm: Math.random() < 0.35, // some warm (orange), most red
      });
    }
    _embers._lastT = Date.now();
  }
  const now = Date.now();
  const dt = Math.min((now - _embers._lastT) / 1000, 0.05);
  _embers._lastT = now;
  const tt = now / 1000;
  for (const e of _embers) {
    e.y -= e.spd * dt;                          // drift up
    e.x += Math.sin(tt * e.sway + e.phase) * 0.3; // gentle sway
    // recycle when off the top of the band
    if (e.y < lobby.y - 160) { e.y = lobby.y + lobby.h + 40; e.x = lobby.x + Math.random() * lobby.w; }
    if (!_visible(e.x, e.y, 10)) continue;
    const a = worldToScreen(e.x, e.y);
    const tw = 0.3 + 0.5 * ((Math.sin(tt * 2 + e.phase) + 1) / 2); // twinkle
    ctx.fillStyle = e.warm ? `rgba(255,150,80,${tw * 0.5})` : `rgba(224,58,48,${tw * 0.45})`;
    ctx.fillRect(a.x, a.y, e.size, e.size);
  }
}

// Futuristic "Sparrers Up Next" LED queue board outside each spar
function _drawQueueBoard(r, key) {
  // Square, downsized version of the old spar queue panel — tucked below the queue hologram.
  if (!r.queueMarker) return;
  const m = roomInfo.matches?.[key];
  const live = m && m.state === 'fighting';
  const RED = '#e03a30';
  const w = 108, h = 82;
  const s = worldToScreen(r.queueMarker.x, r.queueMarker.y + 26);
  const x = s.x - w / 2, y = s.y;
  // panel
  ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(x + 2, y + 3, w, h);
  const pg = ctx.createLinearGradient(0, y, 0, y + h); pg.addColorStop(0, '#15151a'); pg.addColorStop(1, '#08080b');
  ctx.fillStyle = pg; ctx.fillRect(x, y, w, h);
  const pulse = live ? (0.55 + 0.45 * Math.sin(Date.now() / 260)) : 1;
  ctx.strokeStyle = live ? RED : '#2a2a32'; ctx.lineWidth = live ? 1.4 : 1;
  ctx.shadowColor = live ? RED : '#000'; ctx.shadowBlur = live ? 9 * pulse : 3;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1); ctx.shadowBlur = 0;
  // title bar
  ctx.fillStyle = live ? 'rgba(224,58,48,0.16)' : 'rgba(255,255,255,0.04)'; ctx.fillRect(x + 1, y + 1, w - 2, 13);
  ctx.fillStyle = live ? RED : '#8a8f98'; ctx.font = "bold 7px 'Courier New'"; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(live ? '\u25cf MATCH LIVE' : '\u25b8 QUEUE', x + w / 2, y + 7);
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  if (!m) { ctx.fillStyle = '#5a5a62'; ctx.font = "8px 'Courier New'"; ctx.fillText('\u2014 idle \u2014', x + 8, y + 34); }
  else if (live) {
    ctx.globalAlpha = pulse; ctx.fillStyle = RED; ctx.beginPath(); ctx.arc(x + 11, y + 28, 2.6, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
    ctx.fillStyle = RED; ctx.font = "bold 8px 'Courier New'"; ctx.fillText('LIVE', x + 18, y + 31);
    const secs = Math.max(0, m.matchTimer | 0);
    ctx.textAlign = 'right'; ctx.fillStyle = secs < 15 ? RED : '#e8eaf0'; ctx.font = "bold 10px 'Courier New'";
    ctx.fillText(String(Math.floor(secs / 60)).padStart(2, '0') + ':' + String(secs % 60).padStart(2, '0'), x + w - 8, y + 31);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#c8ccd4'; ctx.font = "7px 'Courier New'";
    const names = m.fighters.map(fp => fp.name + (fp.bot ? '\u00b7B' : '')).join(' vs ');
    ctx.fillText(names.length > 20 ? names.slice(0, 18) + '\u2026' : names, x + 8, y + 50);
    ctx.fillStyle = '#8a8f98'; ctx.font = "7px 'Courier New'";
    ctx.fillText('alive ' + (m.aliveCount ?? '-') + '  \u00b7  q ' + m.queue.length, x + 8, y + 64);
  } else {
    ctx.fillStyle = '#70b060'; ctx.font = "bold 8px 'Courier New'"; ctx.fillText('\u25ef OPEN', x + 8, y + 32);
    ctx.fillStyle = m.queue.length ? '#c8ccd4' : '#5a5a62'; ctx.font = "7px 'Courier New'";
    if (m.queue.length) { const nxt = m.queue.slice(0, 2).map(q => q.name).join(', '); ctx.fillText('next: ' + (nxt.length > 16 ? nxt.slice(0, 15) + '\u2026' : nxt), x + 8, y + 48); }
    else ctx.fillText('queue empty', x + 8, y + 48);
    if (m.championName) { ctx.fillStyle = '#ffe060'; ctx.font = "7px 'Courier New'"; ctx.fillText('\u2605 ' + m.championName + ' \u00d7' + m.championStreak, x + 8, y + 64); }
  }
  const sy = y + 14 + ((Date.now() / 24) % (h - 14));
  ctx.fillStyle = (r.neon.color || RED) + '12'; ctx.fillRect(x, sy, w, 1);
}

function _drawVault() {
  const v = C.VAULT_ZONE.vault;
  const a = worldToScreen(v.x, v.y);
  const cx = a.x + v.w/2, cy = a.y + v.h/2;
  const R = Math.min(v.w, v.h) / 2;
  const hpPct = snapshot.vault.hp / snapshot.vault.maxHP;
  const redC = hpPct > 0.5 ? '#e03a30' : (hpPct > 0.2 ? '#c03030' : '#801818');
  ctx.save();

  // Floor wash — soft red, intensifies as damaged
  const wash = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 2.4);
  wash.addColorStop(0, `rgba(224,58,48,${0.12 + (1 - hpPct) * 0.3})`);
  wash.addColorStop(1, 'rgba(224,58,48,0)');
  ctx.fillStyle = wash; ctx.fillRect(cx - R * 2.4, cy - R * 2.4, R * 4.8, R * 4.8);

  // Drop shadow disc
  ctx.fillStyle = 'rgba(0,0,0,0.72)'; ctx.beginPath(); ctx.arc(cx + 4, cy + 6, R, 0, Math.PI * 2); ctx.fill();

  // Steel base disc (brushed, lit top-left)
  const bg = ctx.createRadialGradient(cx - R * 0.3, cy - R * 0.3, R * 0.1, cx, cy, R);
  bg.addColorStop(0, '#3a3d44'); bg.addColorStop(1, '#0e1014');
  ctx.fillStyle = bg; ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#4a4e56'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(cx, cy, R - 1.5, 0, Math.PI * 2); ctx.stroke();

  // ── BULLSEYE rings — alternating brushed steel / brand red ──
  const rings = 4;
  for (let i = rings; i >= 1; i--) {
    const rr = R * (i / (rings + 0.4));
    ctx.fillStyle = (i % 2 === 0) ? '#16181d' : redC;
    ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI * 2); ctx.fill();
  }
  // thin steel separators between rings
  ctx.strokeStyle = 'rgba(18,20,26,0.85)'; ctx.lineWidth = 1;
  for (let i = 1; i <= rings; i++) { const rr = R * (i / (rings + 0.4)); ctx.beginPath(); ctx.arc(cx, cy, rr, 0, Math.PI * 2); ctx.stroke(); }

  // Center bullseye — glowing red core, darker pip
  ctx.save(); ctx.shadowColor = redC; ctx.shadowBlur = 10 + (1 - hpPct) * 16;
  ctx.fillStyle = redC; ctx.beginPath(); ctx.arc(cx, cy, R * 0.17, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  ctx.fillStyle = '#1a1c22'; ctx.beginPath(); ctx.arc(cx, cy, R * 0.075, 0, Math.PI * 2); ctx.fill();

  // Steel rivets around the rim
  for (let k = 0; k < 8; k++) {
    const ang = k * Math.PI / 4, bx = cx + Math.cos(ang) * (R - 4.5), by = cy + Math.sin(ang) * (R - 4.5);
    ctx.fillStyle = '#0a0a0c'; ctx.beginPath(); ctx.arc(bx, by, 2.4, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#5a5f68'; ctx.beginPath(); ctx.arc(bx, by, 1.4, 0, Math.PI * 2); ctx.fill();
  }

  // Low-HP fissures across the face
  if (hpPct < 0.5) {
    ctx.strokeStyle = `rgba(224,58,48,${0.5 + (1 - hpPct) * 0.4 + Math.sin(Date.now() / 120) * 0.15})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(cx - R * 0.6, cy - R * 0.3); ctx.lineTo(cx - R * 0.1, cy + R * 0.05); ctx.lineTo(cx + R * 0.4, cy + R * 0.5); ctx.stroke();
  }

  // HP bar above (kept)
  const barW = v.w, barX = cx - barW / 2, barY = a.y - 16, barH = 6;
  ctx.fillStyle = '#000'; ctx.fillRect(barX - 1, barY - 1, barW + 2, barH + 2);
  ctx.fillStyle = '#1a1a1a'; ctx.fillRect(barX, barY, barW, barH);
  ctx.fillStyle = hpPct > 0.4 ? '#e03a30' : '#801818'; ctx.fillRect(barX + 1, barY + 1, (barW - 2) * hpPct, barH - 2);
  ctx.fillStyle = '#e8e8e8'; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center';
  ctx.shadowColor = '#000'; ctx.shadowBlur = 3;
  ctx.fillText(Math.ceil(snapshot.vault.hp) + '/' + snapshot.vault.maxHP, cx, barY - 5);
  ctx.shadowBlur = 0;

  // Owner line below — "OWNED BY: <squad>"
  const owner = snapshot.vault.ownerSquadName || (snapshot.vault.ownerSquadId ? '—' : null);
  ctx.font = '7px Courier New'; ctx.fillStyle = 'rgba(200,204,212,0.75)'; ctx.textAlign = 'center';
  ctx.fillText('OWNED BY: ' + (owner ? String(owner).toUpperCase().slice(0, 16) : 'UNCLAIMED'), cx, a.y + v.h + 12);

  ctx.restore();
}

function _drawSeats() {
  for (const s of (roomInfo.seats || [])) {
    const a = worldToScreen(s.x, s.y);
    if (s.kind === 'spec') {
      // theater chair — shadow + back + seat cushion
      ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(a.x - 9, a.y - 6, 18, 16);
      const bgrd = ctx.createLinearGradient(0, a.y - 10, 0, a.y + 10);
      bgrd.addColorStop(0, s.occupied ? '#5a4030' : '#2a1820'); bgrd.addColorStop(1, s.occupied ? '#2a1818' : '#100810');
      ctx.fillStyle = bgrd; ctx.fillRect(a.x - 8, a.y - 9, 16, 18);
      ctx.fillStyle = s.occupied ? '#7a5040' : '#3a2828'; ctx.fillRect(a.x - 8, a.y - 9, 16, 3);
      ctx.fillStyle = s.occupied ? '#9a6050' : '#4a3030'; ctx.fillRect(a.x - 7, a.y + 2, 14, 6);
    } else if (s.kind === 'lounge') {
      // lounge sofa chunk
      ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillRect(a.x - 10, a.y - 6, 20, 18);
      const lg = ctx.createLinearGradient(0, a.y - 10, 0, a.y + 10);
      lg.addColorStop(0, s.occupied ? '#9a7040' : '#6a4828'); lg.addColorStop(1, s.occupied ? '#5a3018' : '#2a1808');
      ctx.fillStyle = lg; ctx.fillRect(a.x - 9, a.y - 9, 18, 20);
      ctx.fillStyle = s.occupied ? '#c08850' : '#806040'; ctx.fillRect(a.x - 9, a.y - 9, 18, 3);
    } else {
      // bar stool — circular cushion
      ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.beginPath(); ctx.arc(a.x + 1, a.y + 2, 7, 0, Math.PI*2); ctx.fill();
      ctx.fillStyle = s.occupied ? '#7a4030' : '#3a2020';
      ctx.beginPath(); ctx.arc(a.x, a.y, 6, 0, Math.PI*2); ctx.fill();
      ctx.fillStyle = s.occupied ? '#a06040' : '#502828';
      ctx.beginPath(); ctx.arc(a.x - 1, a.y - 1, 3, 0, Math.PI*2); ctx.fill();
    }
  }
}

// ─── Players & equipped skins ──────────────────────────────
function _equippedColor(p, slot, fallback) {
  const id = p.equipped?.[slot];
  if (id && C.SHOP_ITEMS[id]) return C.SHOP_ITEMS[id].color;
  return fallback;
}

function _drawPlayer(p) {
  if (!p) return;
  const isBot = p.role === 'pk-bot' || p.role === 'kz-bot' || p.role === 'vault-bot' || p.role === 'range-dummy' || p.botMatch;
  const a = worldToScreen(p.x, p.y);
  // Scale-aware edge cull. Bots cull tight; REAL players keep a big margin so they never
  // vanish "within reason" — they stay drawn well past the visible edge.
  const _vw = canvas.width / cam.scale, _vh = canvas.height / cam.scale;
  const m = isBot ? 60 : 500;
  if (isBot && !_visible(p.x, p.y, 60)) return;
  if (a.x < -m || a.y < -m || a.x > _vw + m || a.y > _vh + m) return;
  // Consumable glow — a soft 3s aura, coloured by which drink was used.
  if (p.glow) {
    const gc = p.glow === 'ocha_strong' ? '224,140,60' : (p.glow === 'oi_ocha' ? '90,224,130' : '150,160,172');
    const pulse = 0.5 + 0.5 * Math.sin(Date.now() / 180);
    const rg = ctx.createRadialGradient(a.x, a.y, 2, a.x, a.y, 22);
    rg.addColorStop(0, `rgba(${gc},${0.35 * pulse + 0.15})`); rg.addColorStop(1, `rgba(${gc},0)`);
    ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(a.x, a.y, 22, 0, Math.PI * 2); ctx.fill();
  }

  // Scrambled — inverted-arrows swirl above the head (tiny, tells you why you're drifting wrong)
  if (p.scrambled && p.alive) {
    ctx.save(); ctx.globalAlpha = 0.75;
    ctx.strokeStyle = '#c060ff'; ctx.lineWidth = 1.2;
    const t = Date.now()/220;
    for (let i=0;i<2;i++){ const ang=t+i*Math.PI; ctx.beginPath();
      ctx.arc(a.x, a.y-24, 5, ang, ang+1.5); ctx.stroke(); }
    ctx.restore();
  }
  // ── SHOULDER TURRET (Sentinel) — a real articulated pod mounted on the shoulder ──
  if (p.turretOn && p.alive) {
    const ta = p._turAim ?? (p._turAim = p.angle || 0);
    const want = p.angle || 0;
    let d = want - ta; while (d > Math.PI) d -= Math.PI*2; while (d < -Math.PI) d += Math.PI*2;
    p._turAim = ta + d * 0.18;                    // pod swivels smoothly, lags the body
    const ox = Math.cos((p.angle||0) + Math.PI/2) * 7;
    const oy = Math.sin((p.angle||0) + Math.PI/2) * 7;
    ctx.save();
    ctx.translate(a.x + ox, a.y + oy - 7);
    // mount arm bolted to the shoulder plate
    ctx.fillStyle = '#1a1a1e'; ctx.fillRect(-1.6, 0, 3.2, 5);
    ctx.fillStyle = '#2c2c34'; ctx.fillRect(-2.6, 4, 5.2, 1.6);
    ctx.rotate(p._turAim);
    // housing
    ctx.fillStyle = '#22242a';
    ctx.beginPath(); ctx.moveTo(-3.4,-3); ctx.lineTo(2.6,-3.4); ctx.lineTo(3.6,0); ctx.lineTo(2.6,3.4); ctx.lineTo(-3.4,3); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#33363e'; ctx.fillRect(-3.4,-3, 7, 1);       // top plate highlight
    // twin barrels
    ctx.fillStyle = '#14151a';
    ctx.fillRect(3, -1.9, 7, 1.4); ctx.fillRect(3, 0.5, 7, 1.4);
    // charged core + muzzle glow, brighter when locked on (tinted per weapon)
    const hot = p.turretLock ? 1 : 0.18;   // cold pod sits dark until you open fire
    const tc = p.weapon === 'siphon' ? '#7ae05a' : (p.weapon === 'mirage' ? '#b48cff' : '#ff9040');
    const trgb = p.weapon === 'siphon' ? '122,224,90' : (p.weapon === 'mirage' ? '180,140,255' : '255,144,64');
    ctx.shadowColor = tc; ctx.shadowBlur = 6 * hot;
    ctx.fillStyle = `rgba(${trgb},${0.55 + 0.45*hot})`;
    ctx.fillRect(-1.6, -1, 3.2, 2);
    ctx.fillRect(9.4, -1.6, 1.3, 0.9); ctx.fillRect(9.4, 0.8, 1.3, 0.9);
    ctx.shadowBlur = 0;
    // sensor eye
    ctx.fillStyle = p.turretLock ? (p.weapon === 'siphon' ? '#d8ffc8' : (p.weapon === 'mirage' ? '#e8dcff' : '#ffd0a0')) : '#5a4030';
    ctx.beginPath(); ctx.arc(-1.2, 0, 0.9, 0, Math.PI*2); ctx.fill();
    ctx.restore();
  }
  // Cryo slow — frost aura + drifting ice crystals
  if (p.slowed && p.alive) {
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.strokeStyle = '#8cd8ff'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.ellipse(a.x, a.y + 11, 14, 5, 0, 0, Math.PI*2); ctx.stroke();
    ctx.fillStyle = '#dff2ff';
    const t = Date.now() / 400;
    for (let i = 0; i < 3; i++) { const ang = t + i * 2.1; ctx.fillRect(a.x + Math.cos(ang)*10 - 0.7, a.y - 4 + Math.sin(ang)*8, 1.4, 1.4); }
    ctx.restore();
  }

  // Surge — kinetic aura + trailing speed lines that intensify as your ramp climbs
  if (p.surge && p.alive) {
    const s = Math.min(1, p.surge / 0.55);
    ctx.save();
    ctx.globalAlpha = 0.35 + 0.4 * s;
    ctx.strokeStyle = '#ff5a30'; ctx.lineWidth = 1 + s;
    ctx.shadowColor = '#ff5a30'; ctx.shadowBlur = 6 * s;
    ctx.beginPath(); ctx.ellipse(a.x, a.y + 11, 13, 4.5, 0, 0, Math.PI*2); ctx.stroke();
    // streaks fanning backward from the aim
    const ang = (p.angle || 0) + Math.PI;
    ctx.lineWidth = 1;
    for (let i = -1; i <= 1; i++) {
      const o = i * 3.4;
      const sx = a.x + Math.cos(ang + Math.PI/2) * o, sy = a.y - 3 + Math.sin(ang + Math.PI/2) * o;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx + Math.cos(ang) * (7 + 9 * s), sy + Math.sin(ang) * (7 + 9 * s));
      ctx.stroke();
    }
    ctx.restore();
  }

  // ── DEATH STATE — collapsed body, fading, no weapon/outfit detail ──
  if (!p.alive) {
    ctx.save();
    // dark blood pool / shadow spreading
    ctx.fillStyle = 'rgba(80,8,8,0.35)';
    ctx.beginPath(); ctx.ellipse(a.x, a.y + 8, 16, 6, 0, 0, Math.PI*2); ctx.fill();
    // crumpled body — flattened ellipse on the ground
    ctx.globalAlpha = 0.7;
    ctx.fillStyle = _shade('#26262c', -0.2);
    ctx.beginPath(); ctx.ellipse(a.x, a.y + 6, 11, 5, 0.3, 0, Math.PI*2); ctx.fill();
    // head fallen to the side
    ctx.fillStyle = _shade('#d8b48c', -0.2);
    ctx.beginPath(); ctx.arc(a.x - 9, a.y + 7, 4, 0, Math.PI*2); ctx.fill();
    // X eyes (downed marker)
    ctx.globalAlpha = 0.9;
    ctx.strokeStyle = '#e03a30'; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(a.x - 11, a.y + 5); ctx.lineTo(a.x - 8, a.y + 8);
    ctx.moveTo(a.x - 8, a.y + 5);  ctx.lineTo(a.x - 11, a.y + 8);
    ctx.stroke();
    ctx.globalAlpha = 1;
    // name tag (dimmed) for real players
    if (!isBot && p.name) {
      ctx.fillStyle = 'rgba(200,120,120,0.6)'; ctx.font = '7px Courier New'; ctx.textAlign = 'center';
      ctx.fillText(p.name, a.x, a.y - 8);
    }
    ctx.restore();
    return;
  }

  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.3)';
  ctx.beginPath(); ctx.ellipse(a.x, a.y + 13, 11, 4, 0, 0, Math.PI*2); ctx.fill();

  const bob = p.dancing ? Math.sin(Date.now()/180) * 2 : 0;

  // Spectating: sit into a small seat square (legs curl in). Others see the seated pose.
  const _seated = !!(p.spectatingSpar || p.seatKind === 'spec');
  if (_seated && p.alive) {
    // seat block
    ctx.fillStyle = '#15151a';
    ctx.fillRect(a.x - 8, a.y - 2, 16, 12);
    ctx.fillStyle = '#22222a'; ctx.fillRect(a.x - 8, a.y - 2, 16, 2);
    ctx.strokeStyle = 'rgba(224,58,48,0.35)'; ctx.lineWidth = 1; ctx.strokeRect(a.x - 8, a.y - 2, 16, 12);
    // curled legs (folded knees) in the character's body color
    ctx.fillStyle = p.bodyColor || '#26262c';
    ctx.fillRect(a.x - 6, a.y + 2, 4, 6);
    ctx.fillRect(a.x + 2, a.y + 2, 4, 6);
    ctx.fillStyle = p.skinColor || '#d8b48c';
    ctx.fillRect(a.x - 6, a.y + 7, 4, 2);
    ctx.fillRect(a.x + 2, a.y + 7, 4, 2);
  }

  // ── HOVER-QUAD (T) — sleek avant-garde stainless slab, low + angular ──
  if (p.hover) {
    const hbob = Math.sin(Date.now()/300) * 1.2;
    ctx.save();
    ctx.translate(a.x, a.y + 11 + hbob);
    ctx.rotate(p.angle);
    // floating shadow + brand under-glow
    ctx.fillStyle = 'rgba(0,0,0,0.30)';
    ctx.beginPath(); ctx.ellipse(0, 6, 22, 6, 0, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = 'rgba(224,58,48,0.12)';
    ctx.beginPath(); ctx.ellipse(0, 4, 24, 7, 0, 0, Math.PI*2); ctx.fill();

    // ── Matches the parked sled: dark chassis, twin ski runners, red accents ──
    // twin runners
    ctx.fillStyle = '#0a0a0c';
    ctx.fillRect(2, -11, 16, 4);
    ctx.fillRect(2, 7, 16, 4);
    ctx.beginPath(); ctx.moveTo(18, -11); ctx.lineTo(24, -12.5); ctx.lineTo(24, -7); ctx.lineTo(18, -7); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(18, 7); ctx.lineTo(24, 5.5); ctx.lineTo(24, 11); ctx.lineTo(18, 11); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#242428';
    ctx.fillRect(4, -10, 13, 1); ctx.fillRect(4, 9, 13, 1);
    // rear track block
    ctx.fillStyle = '#050506'; ctx.fillRect(-18, -8, 14, 16);
    ctx.fillStyle = '#18181c'; ctx.fillRect(-16, -6, 10, 12);
    ctx.fillStyle = '#141414';
    for (let s = -5; s <= 5; s += 3) ctx.fillRect(-16, s, 10, 1);
    // chassis deck (dark, angular — same family as the sled body)
    ctx.fillStyle = '#08080a';                       // jet black chassis
    ctx.beginPath();
    ctx.moveTo(20, 0); ctx.lineTo(8, -7.5); ctx.lineTo(-14, -6.5); ctx.lineTo(-14, 6.5); ctx.lineTo(8, 7.5);
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#141418';
    ctx.beginPath();
    ctx.moveTo(20, 0); ctx.lineTo(8, -7.5); ctx.lineTo(-14, -6.5); ctx.lineTo(-14, 0);
    ctx.closePath(); ctx.fill();
    // crisp edge
    ctx.strokeStyle = 'rgba(10,10,12,0.9)'; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(20, 0); ctx.lineTo(8, -7.5); ctx.lineTo(-14, -6.5); ctx.lineTo(-14, 6.5); ctx.lineTo(8, 7.5);
    ctx.closePath(); ctx.stroke();
    // red accent slash + nose light (brand)
    ctx.fillStyle = '#e03a30';
    ctx.fillRect(-2, -5.4, 1.6, 10.8);
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 5;
    ctx.fillRect(17, -1, 3, 2);
    ctx.shadowBlur = 0;
    // vents
    ctx.fillStyle = '#141418';
    ctx.fillRect(-10, -3.4, 6, 1.4); ctx.fillRect(-10, 2, 6, 1.4);
    ctx.restore();
  }

  // ── SLEEK TACTICAL AVATAR — same skeleton; colors from the player's customization ──
  const _BODY = p.bodyColor || '#26262c', _PANEL = '#34343d',
        _EDGE = p.lapelColor || '#8a8a90', _RED = p.accentColor || '#e03a30',
        _SKIN = p.skinColor || '#d8b48c';
  // Body + head silhouette from the player's chosen types
  const _BT = (C.BODY_TYPES || []).find(t => t.id === p.bodyType) || (C.BODY_TYPES || [])[0] || {shoulder:8, waist:6, height:1, fem:false};
  const _HT = (C.HEAD_TYPES || []).find(t => t.id === p.headType) || (C.HEAD_TYPES || [])[0] || {width:4.5, jaw:4.0, chin:6.6, soft:0};
  const SH = _BT.shoulder, WA = _BT.waist, TH = 14 * _BT.height;
  const headY = a.y - 13 * _BT.height + bob;

  // Torso — angular tactical vest, tapered shoulders → waist (build-driven)
  ctx.fillStyle = _BODY;
  ctx.beginPath();
  ctx.moveTo(a.x - SH, a.y - 3 + bob);
  ctx.lineTo(a.x + SH, a.y - 3 + bob);
  if (_BT.fem) {
    // Athletic hourglass: shoulders and hips roughly level, a gentle waist cinch between
    // them. Subtle — the silhouette should read as a fit fighter, not a caricature.
    // Gentle taper in, gentle taper out. Shallow control points keep it a fit silhouette
    // instead of a bulging hourglass.
    const HIP = _BT.hip || WA + 1.2;
    const wy = a.y - 3 + TH * 0.58 + bob;      // waist a touch below mid-torso
    const by = a.y - 3 + TH + bob;             // hip line
    ctx.quadraticCurveTo(a.x + SH - 0.2, wy - 5, a.x + WA, wy);
    ctx.quadraticCurveTo(a.x + HIP - 0.5, by - 3, a.x + HIP, by);
    ctx.lineTo(a.x - HIP, by);
    ctx.quadraticCurveTo(a.x - HIP + 0.5, by - 3, a.x - WA, wy);
    ctx.quadraticCurveTo(a.x - SH + 0.2, wy - 5, a.x - SH, a.y - 3 + bob);
  } else {
    ctx.lineTo(a.x + WA, a.y - 3 + TH + bob);
    ctx.lineTo(a.x - WA, a.y - 3 + TH + bob);
  }
  ctx.closePath(); ctx.fill();
  // center seam + red shoulder tab (brand accent)
  ctx.fillStyle = _EDGE; ctx.fillRect(a.x - 0.6, a.y - 3 + bob, 1.2, TH);
  ctx.fillStyle = _RED;  ctx.fillRect(a.x - (WA - 1), a.y - 1 + bob, 2.4, 4.5);
  // shoulder plates
  ctx.fillStyle = _PANEL;
  ctx.fillRect(a.x - SH, a.y - 3 + bob, 3, 5);
  ctx.fillRect(a.x + SH - 3, a.y - 3 + bob, 3, 5);

  // The President wears a beacon — you will not miss him.
  if (p.role === 'potus' && p.alive) {
    const t = Date.now() / 1000;
    const pl = 0.55 + 0.45 * Math.sin(t * 2.4);
    ctx.save();
    ctx.strokeStyle = `rgba(224,160,64,${0.35 + pl * 0.4})`; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.ellipse(a.x, a.y + 12, 17 + pl * 3, 6, 0, 0, Math.PI*2); ctx.stroke();
    ctx.fillStyle = `rgba(224,160,64,${0.7 + pl * 0.3})`;
    ctx.font = 'bold 7px Courier New'; ctx.textAlign = 'center';
    ctx.fillText('⚑ THE PRESIDENT', a.x, a.y - 30);
    // two-man detail marker
    ctx.fillStyle = `rgba(224,160,64,${0.5 * pl})`;
    ctx.beginPath(); ctx.moveTo(a.x, a.y - 36); ctx.lineTo(a.x - 3, a.y - 41); ctx.lineTo(a.x + 3, a.y - 41); ctx.closePath(); ctx.fill();
    ctx.restore();
  }

  // The Counter — a rival cleaner, red-accented dark suit.
  if (p.role === 'counter' && p.alive) {
    ctx.save();
    ctx.fillStyle = 'rgba(224,58,48,0.95)';
    ctx.font = 'bold 7px Courier New'; ctx.textAlign = 'center';
    ctx.fillText('▮ THE COUNTER', a.x, a.y - 30);
    ctx.restore();
  }

  // Griffith — the cleaner. A stark label; you'll want to know he's on you.
  if (p.role === 'griffith' && p.alive) {
    ctx.save();
    ctx.fillStyle = 'rgba(240,240,244,0.92)';
    ctx.font = 'bold 7px Courier New'; ctx.textAlign = 'center';
    ctx.fillText('▮ GRIFFITH', a.x, a.y - 30);
    ctx.restore();
  }

  // ── AGENCY SUIT — black jacket (agents), red-accented (POTUS), or immaculate WHITE (Griffith) ──
  if (p.role === 'agent' || p.role === 'potus' || p.role === 'griffith' || p.role === 'counter' || _BT.suit) {
    const isP = p.role === 'potus';
    const isG = p.role === 'griffith' || p.bodyType === 'griffith_m';
    const isC = p.role === 'counter';
    const isStation = p.role === 'station';
    const WA2 = WA, TH2 = TH;
    ctx.fillStyle = isG ? '#eceae3' : (isP ? '#171a24' : '#08080b');
    ctx.beginPath();
    ctx.moveTo(a.x - SH + 0.4, a.y - 3 + bob); ctx.lineTo(a.x + SH - 0.4, a.y - 3 + bob);
    ctx.lineTo(a.x + WA, a.y - 3 + TH + bob); ctx.lineTo(a.x - WA, a.y - 3 + TH + bob);
    ctx.closePath(); ctx.fill();
    // shirt V (white suit → charcoal shirt for contrast; stations wear all-black)
    ctx.fillStyle = isG ? '#1a1a20' : (isStation ? '#0a0a0e' : '#e8e8ee');
    ctx.beginPath();
    ctx.moveTo(a.x - 2.6, a.y - 3 + bob); ctx.lineTo(a.x + 2.6, a.y - 3 + bob);
    ctx.lineTo(a.x, a.y + 4 + bob); ctx.closePath(); ctx.fill();
    // lapels
    ctx.fillStyle = isG ? '#dcdad3' : (isP ? '#0f1118' : '#111116');
    ctx.beginPath(); ctx.moveTo(a.x - 3.2, a.y - 3 + bob); ctx.lineTo(a.x - 0.4, a.y + 4 + bob); ctx.lineTo(a.x - 4.6, a.y + 1 + bob); ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.moveTo(a.x + 3.2, a.y - 3 + bob); ctx.lineTo(a.x + 0.4, a.y + 4 + bob); ctx.lineTo(a.x + 4.6, a.y + 1 + bob); ctx.closePath(); ctx.fill();
    // tie
    ctx.fillStyle = isG ? '#0a0a0c' : (isP ? '#c0392b' : (isC ? '#e03a30' : '#14141a'));
    ctx.fillRect(a.x - 0.7, a.y - 2.4 + bob, 1.4, 6.5);
    // badge / flag pin
    ctx.fillStyle = isG ? '#141418' : (isP ? '#d8d8de' : (isC ? '#e03a30' : '#c8a840'));
    ctx.fillRect(a.x + 3.4, a.y - 1.4 + bob, 1.4, 1.8);
    // coiled earpiece wire down the neck
    ctx.strokeStyle = isG ? 'rgba(40,40,48,0.6)' : 'rgba(220,220,228,0.55)'; ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(a.x + 3.2, headY + 2);
    ctx.quadraticCurveTo(a.x + 5, a.y - 5 + bob, a.x + 3.6, a.y - 2 + bob);
    ctx.stroke();
  }

  // ── AVANT CLOAK — long asymmetric drape behind the shoulders ──
  if (_BT.cloak) {
    const sway = Math.sin(Date.now() / 420) * 1.4;
    ctx.fillStyle = 'rgba(8,8,11,0.92)';
    ctx.beginPath();
    ctx.moveTo(a.x - SH + 0.5, a.y - 3 + bob);
    ctx.quadraticCurveTo(a.x - SH - 4 + sway, a.y + 8 + bob, a.x - SH - 2 + sway, a.y + 19 + bob);
    ctx.lineTo(a.x + SH + 1 - sway, a.y + 16 + bob);
    ctx.quadraticCurveTo(a.x + SH + 2, a.y + 5 + bob, a.x + SH - 0.5, a.y - 3 + bob);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(224,58,48,0.35)'; ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(a.x - SH - 1 + sway, a.y + 17 + bob);
    ctx.lineTo(a.x + SH - sway, a.y + 14.5 + bob); ctx.stroke();
    ctx.fillStyle = '#14141a';                                   // high collar
    ctx.fillRect(a.x - 4.5, a.y - 6 + bob, 9, 4);
  }

  // ── TACTICAL RIG (feminine tactical build) — plate carrier, belt, thigh holster ──
  if (_BT.rig === 'tactical') {
    ctx.fillStyle = '#14141a';
    ctx.fillRect(a.x - WA - 0.6, a.y - 1 + bob, (WA + 0.6) * 2, 7);      // chest plate
    ctx.fillStyle = '#22222a';
    ctx.fillRect(a.x - WA - 0.6, a.y - 1 + bob, (WA + 0.6) * 2, 0.9);
    ctx.fillStyle = _RED; ctx.fillRect(a.x - 1.4, a.y + 0.4 + bob, 2.8, 1.2);   // buckle
    // mag pouches
    ctx.fillStyle = '#1c1c22';
    ctx.fillRect(a.x - WA + 0.4, a.y + 2.6 + bob, 2.2, 2.8);
    ctx.fillRect(a.x - 1.1, a.y + 2.6 + bob, 2.2, 2.8);
    ctx.fillRect(a.x + WA - 2.6, a.y + 2.6 + bob, 2.2, 2.8);
    // shoulder straps
    ctx.strokeStyle = '#1a1a20'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(a.x - SH + 2, a.y - 2.5 + bob); ctx.lineTo(a.x - 1.5, a.y - 1 + bob);
    ctx.moveTo(a.x + SH - 2, a.y - 2.5 + bob); ctx.lineTo(a.x + 1.5, a.y - 1 + bob); ctx.stroke();
    // belt + thigh holster
    ctx.fillStyle = '#101014';
    ctx.fillRect(a.x - (_BT.hip || WA) - 0.4, a.y + 7.4 + bob, ((_BT.hip || WA) + 0.4) * 2, 1.8);
    ctx.fillStyle = '#1a1a20'; ctx.fillRect(a.x + (_BT.hip || WA) - 2.8, a.y + 9 + bob, 2.6, 3.4);
  }

  // ── HEAD — silhouette from head type (crown width, jaw, chin) ──
  const HW = _HT.width, HJ = _HT.jaw, HC = _HT.chin;
  // Long hair (feminine builds) — falls behind the shoulders, drawn under the head
  if (_BT.hair === 'long' && p.gear !== 'helmet' && p.gear !== 'riot' && p.gear !== 'nvg') {
    const HAIR = p.hairColor || '#141418';
    ctx.fillStyle = HAIR;
    // One continuous mass: crown → past the jaw → spills onto the shoulders/upper back.
    ctx.beginPath();
    ctx.moveTo(a.x - HW - 1.2, headY - 4.6);
    ctx.quadraticCurveTo(a.x - HW - 3.4, headY + 2, a.x - SH - 0.8, a.y + 1 + bob);   // outer fall
    ctx.quadraticCurveTo(a.x - SH * 0.5, a.y + 5 + bob, a.x, a.y + 4.5 + bob);        // across the back
    ctx.quadraticCurveTo(a.x + SH * 0.5, a.y + 5 + bob, a.x + SH + 0.8, a.y + 1 + bob);
    ctx.quadraticCurveTo(a.x + HW + 3.4, headY + 2, a.x + HW + 1.2, headY - 4.6);
    ctx.quadraticCurveTo(a.x, headY - 7.4, a.x - HW - 1.2, headY - 4.6);             // crown
    ctx.closePath(); ctx.fill();
    // subtle strand definition
    ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = 0.6;
    for (const sg of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(a.x + sg * (HW + 0.4), headY - 3);
      ctx.quadraticCurveTo(a.x + sg * (HW + 2.2), headY + 3, a.x + sg * (SH * 0.7), a.y + 2 + bob);
      ctx.stroke();
    }
  }
  ctx.fillStyle = _SKIN;
  ctx.beginPath();
  ctx.moveTo(a.x - HW, headY - 4);
  ctx.lineTo(a.x + HW, headY - 4);
  ctx.lineTo(a.x + HJ, headY + 2);
  if (_HT.soft > 0) {
    ctx.quadraticCurveTo(a.x + HJ * 0.7, headY + HC - 0.6, a.x, headY + HC);
    ctx.quadraticCurveTo(a.x - HJ * 0.7, headY + HC - 0.6, a.x - HJ, headY + 2);
  } else {
    ctx.lineTo(a.x + 1.6, headY + HC);
    ctx.lineTo(a.x - 1.6, headY + HC);
    ctx.lineTo(a.x - HJ, headY + 2);
  }
  ctx.closePath(); ctx.fill();
  // jaw shadow for definition
  ctx.fillStyle = 'rgba(0,0,0,0.16)';
  ctx.beginPath();
  ctx.moveTo(a.x - HJ, headY + 2); ctx.lineTo(a.x + HJ, headY + 2);
  ctx.lineTo(a.x + 1.6, headY + HC); ctx.lineTo(a.x - 1.6, headY + HC);
  ctx.closePath(); ctx.fill();
  // understated facial form — cheek/brow light + a soft nose shadow (clean, not busy)
  ctx.fillStyle = 'rgba(255,255,255,0.07)';
  ctx.beginPath(); ctx.moveTo(a.x - HW + 0.6, headY - 3.4); ctx.lineTo(a.x, headY - 3.8); ctx.lineTo(a.x, headY - 1.2); ctx.lineTo(a.x - HJ + 0.8, headY - 0.4); ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(0,0,0,0.10)';
  ctx.fillRect(a.x - 0.35, headY - 0.4, 0.7, HC * 0.42);   // nose bridge
  ctx.fillStyle = 'rgba(0,0,0,0.12)';
  ctx.beginPath(); ctx.moveTo(a.x + HJ - 0.4, headY + 1); ctx.lineTo(a.x + HJ, headY + 2); ctx.lineTo(a.x + 1.4, headY + HC * 0.9); ctx.closePath(); ctx.fill();  // far-cheek plane

  // ── HAIRSTYLE (tinted by hairColor) — avant, sharp clean lines, all scaled to the head (HW/HJ/HC) ──
  const _HAIR_HIDE = { skimask:1, gasmask:1, welder:1, welder_graf:1, riot:1, obsidian_crown:1, gilded_visor:1, avant_cap:1, cap:1, cap_front:1, cap_side:1, bucket:1, brim:1, beret:1 };
  if (!_HAIR_HIDE[p.gear]) {
    const HAIR = p.hairColor || '#141418';
    const style = p.hairStyle || 'crop';
    ctx.fillStyle = HAIR;
    if (style === 'taper') {
      // clean asymmetric side-part, swept to one side
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 0.3, headY - 3.2);
      ctx.lineTo(a.x - HW, headY - 6.2);
      ctx.lineTo(a.x - HW * 0.2, headY - 7.6);
      ctx.lineTo(a.x + HW + 0.4, headY - 6.2);
      ctx.lineTo(a.x + HW + 0.4, headY - 3.0);
      ctx.lineTo(a.x + HW * 0.25, headY - 2.6);
      ctx.lineTo(a.x - HW - 0.1, headY - 1.4);
      ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.25)'; ctx.lineWidth = 0.7;
      ctx.beginPath(); ctx.moveTo(a.x - HW * 0.2, headY - 7.2); ctx.lineTo(a.x - HW * 0.55, headY - 4.0); ctx.stroke();
    } else if (style === 'sweep') {
      // bold avant diagonal sweep with a sharp fringe point
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 0.4, headY - 3.0);
      ctx.lineTo(a.x - HW - 0.2, headY - 6.4);
      ctx.lineTo(a.x + HW * 0.2, headY - 7.9);
      ctx.lineTo(a.x + HW + 0.5, headY - 5.4);
      ctx.lineTo(a.x + HW + 0.2, headY - 2.6);
      ctx.lineTo(a.x - HW - 0.9, headY + 0.2);
      ctx.lineTo(a.x - HW - 0.4, headY - 2.2);
      ctx.closePath(); ctx.fill();
    } else if (style === 'tousled') {
      // sharp textured spikes — clean, deliberate
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 0.3, headY - 3.0);
      ctx.lineTo(a.x - HW * 0.72, headY - 6.9); ctx.lineTo(a.x - HW * 0.4, headY - 4.6);
      ctx.lineTo(a.x - HW * 0.04, headY - 7.9); ctx.lineTo(a.x + HW * 0.3, headY - 4.8);
      ctx.lineTo(a.x + HW * 0.62, headY - 7.3); ctx.lineTo(a.x + HW * 0.86, headY - 4.8);
      ctx.lineTo(a.x + HW + 0.3, headY - 3.0);
      ctx.lineTo(a.x + HW * 0.5, headY - 2.4); ctx.lineTo(a.x - HW * 0.5, headY - 2.4);
      ctx.closePath(); ctx.fill();
    } else if (style === 'bob') {
      // sharp angled bob — blunt crown, clean side panels to the jaw
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 1.2, headY - 3.2);
      ctx.lineTo(a.x - HW * 0.32, headY - 7.5);
      ctx.lineTo(a.x + HW * 0.32, headY - 7.5);
      ctx.lineTo(a.x + HW + 1.2, headY - 3.2);
      ctx.lineTo(a.x + HW + 1.5, headY + HC - 1.5);
      ctx.lineTo(a.x + HJ - 0.4, headY + HC + 0.8);      // sharp front point (right)
      ctx.lineTo(a.x + HJ - 1.3, headY - 0.4);
      ctx.quadraticCurveTo(a.x, headY - 2.4, a.x - HJ + 1.3, headY - 0.4);
      ctx.lineTo(a.x - HJ + 0.4, headY + HC + 0.8);      // sharp front point (left)
      ctx.lineTo(a.x - HW - 1.5, headY + HC - 1.5);
      ctx.closePath(); ctx.fill();
      // blunt fringe
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 0.4, headY - 4.0); ctx.lineTo(a.x + HW + 0.4, headY - 4.0);
      ctx.lineTo(a.x + HW * 0.55, headY - 2.2); ctx.lineTo(a.x - HW * 0.55, headY - 2.2);
      ctx.closePath(); ctx.fill();
    } else if (style === 'ponytail') {
      // sleek slicked-back crown + a sharp tail, accent tie
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 0.3, headY - 3.0);
      ctx.lineTo(a.x - HW * 0.5, headY - 6.9);
      ctx.lineTo(a.x + HW * 0.5, headY - 6.9);
      ctx.lineTo(a.x + HW + 0.3, headY - 3.0);
      ctx.lineTo(a.x + HW - 0.2, headY - 4.4);
      ctx.lineTo(a.x - HW + 0.2, headY - 4.4);
      ctx.closePath(); ctx.fill();
      ctx.beginPath();
      ctx.moveTo(a.x - 1.4, headY - 5.6); ctx.lineTo(a.x - 0.6, headY - 11.8);
      ctx.lineTo(a.x + 0.6, headY - 11.8); ctx.lineTo(a.x + 1.4, headY - 5.6);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = p.accentColor || '#e03a30'; ctx.fillRect(a.x - 1.4, headY - 6.0, 2.8, 0.9);
    } else {
      // crop — sharp clean crop: flat crown, crisp angular fringe
      ctx.beginPath();
      ctx.moveTo(a.x - HW - 0.3, headY - 3.4);
      ctx.lineTo(a.x - HW + 0.2, headY - 6.0);
      ctx.lineTo(a.x - HW * 0.35, headY - 7.6);
      ctx.lineTo(a.x + HW * 0.35, headY - 7.6);
      ctx.lineTo(a.x + HW - 0.2, headY - 6.0);
      ctx.lineTo(a.x + HW + 0.3, headY - 3.4);
      ctx.lineTo(a.x + HW * 0.72, headY - 2.3);
      ctx.lineTo(a.x + HW * 0.28, headY - 3.8);
      ctx.lineTo(a.x - HW * 0.02, headY - 2.1);
      ctx.lineTo(a.x - HW * 0.5, headY - 3.9);
      ctx.lineTo(a.x - HW * 0.76, headY - 2.3);
      ctx.closePath(); ctx.fill();
    }
    // clean sheen line across the crown (subtle, for form)
    ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.lineWidth = 0.6;
    ctx.beginPath(); ctx.moveTo(a.x - HW * 0.5, headY - 5.6); ctx.quadraticCurveTo(a.x, headY - 6.8, a.x + HW * 0.5, headY - 5.6); ctx.stroke();
  }

  // ── GEAR / HATS ──
  const _drawEyes = () => {
    ctx.fillStyle = '#141418';
    ctx.fillRect(a.x - 2.6, headY - 0.6, 1.5, 1.6);
    ctx.fillRect(a.x + 1.1, headY - 0.6, 1.5, 1.6);
  };
  _drawGear(ctx, a.x, headY, p.gear, _RED);

  // Weapon — drawn distinctively per type (scaled smaller, closer to body for cleaner sprite)
  const wd = C.WEAPONS[p.weapon] || C.WEAPONS.pistol;
  const wColor = _equippedColor(p, 'gunSkin', wd.color);
  ctx.save();
  ctx.translate(a.x, a.y + bob);
  ctx.rotate(p.angle);
  ctx.scale(0.72, 0.78); // shrink weapon overall — closer to body, less obstructive
  if (p.weapon === 'pistol') {
    // compact sidearm
    ctx.fillStyle = '#181a20';
    ctx.fillRect(6, -2, 4, 6);          // grip
    ctx.fillStyle = wColor;
    ctx.fillRect(8, -2, 10, 3);         // slide
    ctx.fillStyle = 'rgba(255,255,255,0.4)';
    ctx.fillRect(8, -2, 10, 0.5);       // highlight
  } else if (p.weapon === 'smg' || p.weapon === 'vector') {
    // stubby SMG with magazine
    ctx.fillStyle = '#1a1c22';
    ctx.fillRect(5, -2, 4, 7);          // grip
    ctx.fillStyle = wColor;
    ctx.fillRect(8, -3, 14, 3);         // body
    ctx.fillStyle = '#202428';
    ctx.fillRect(10, 0, 4, 5);          // magazine
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.fillRect(8, -3, 14, 0.5);
  } else if (p.weapon === 'breacher') {
    // Breacher — stubby heavy breach-gun: thick body, vented shroud, red-hot muzzle
    ctx.fillStyle = '#1a1416'; ctx.fillRect(1, -3.5, 9, 7);        // heavy receiver
    ctx.fillStyle = '#241a1c'; ctx.fillRect(10, -3, 12, 6);        // barrel shroud
    // cooling vents
    ctx.fillStyle = '#0a0708';
    ctx.fillRect(13, -3, 1.4, 6); ctx.fillRect(16, -3, 1.4, 6); ctx.fillRect(19, -3, 1.4, 6);
    // wide muzzle, glowing hot
    ctx.fillStyle = '#e0503a'; ctx.shadowColor = '#e0503a'; ctx.shadowBlur = 5;
    ctx.fillRect(22, -3, 2.5, 6);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#3a2a2c'; ctx.fillRect(4, 3, 3, 3);           // grip
  } else if (p.weapon === 'burst') {
    // Burst — tri-barrel rifle, blue accents
    ctx.fillStyle = '#101820';
    ctx.fillRect(2, -3, 5, 6);          // stock
    ctx.fillStyle = '#1a1a22';
    ctx.fillRect(7, -3, 16, 6);         // receiver body
    // three thin barrels
    ctx.fillStyle = wColor;
    ctx.fillRect(7, -3, 20, 1);         // top barrel
    ctx.fillRect(7, -0.5, 20, 1);       // mid barrel
    ctx.fillRect(7, 2, 20, 1);          // bottom barrel
    // glowing muzzles
    ctx.fillStyle = wColor;
    ctx.shadowColor = wColor; ctx.shadowBlur = 3;
    ctx.fillRect(26, -3, 2, 1);
    ctx.fillRect(26, -0.5, 2, 1);
    ctx.fillRect(26, 2, 2, 1);
    ctx.shadowBlur = 0;
    // top sight
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(11, -4, 6, 1);
  } else if (p.weapon === 'phantom') {
    // long precision rifle with scope
    ctx.fillStyle = '#181a20';
    ctx.fillRect(2, -2, 6, 5);
    ctx.fillStyle = wColor;
    ctx.fillRect(8, -1, 22, 2);
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(10, -4, 6, 2);
    ctx.fillStyle = '#80c0ff';
    ctx.fillRect(11, -3.5, 4, 0.5);
  } else if (p.weapon === 'laser') {
    // Laser emitter — dark housing, blue-lit rail + focusing tip
    ctx.fillStyle = '#14161c'; ctx.fillRect(1, -3, 8, 6);       // body
    ctx.fillStyle = '#1c2028'; ctx.fillRect(8, -2, 16, 4);      // rail
    ctx.fillStyle = '#8a1425'; ctx.fillRect(8, -0.6, 16, 1.2);  // charged velvet line
    ctx.shadowColor = '#8a1425'; ctx.shadowBlur = 5;
    ctx.fillStyle = '#d84858'; ctx.fillRect(23, -1, 3, 2);      // emitter tip
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#2a3038'; ctx.fillRect(4, 2, 3, 3);        // grip
  } else if (p.weapon === 'nade') {
    // Grenade launcher — stubby wide-bore tube with a drum
    ctx.fillStyle = '#16161a'; ctx.fillRect(1, -3.5, 7, 7);      // receiver
    ctx.fillStyle = '#22242a'; ctx.fillRect(7, -3, 15, 6);       // fat barrel
    ctx.fillStyle = '#0a0a0c'; ctx.beginPath(); ctx.arc(22, 0, 3.4, 0, Math.PI*2); ctx.fill(); // bore
    ctx.fillStyle = '#e07030'; ctx.fillRect(3, -1, 2, 5);        // orange loaded round
    ctx.fillStyle = '#2a2e34'; ctx.fillRect(4, 3, 3, 3);         // grip
  } else if (p.weapon === 'nade2') {
    // Cluster launcher — twin-tube, blue accents
    ctx.fillStyle = '#16161a'; ctx.fillRect(1, -3.5, 7, 7);
    ctx.fillStyle = '#20242a'; ctx.fillRect(7, -3.5, 14, 3);
    ctx.fillStyle = '#20242a'; ctx.fillRect(7, 0.5, 14, 3);
    ctx.fillStyle = '#40b0e0'; ctx.fillRect(3, -1, 2, 5);
    ctx.fillStyle = '#0a0a0c'; ctx.fillRect(20, -3, 2, 6.5);     // muzzle
    ctx.fillStyle = '#2a2e34'; ctx.fillRect(4, 3.5, 3, 3);
  } else if (p.weapon === 'ripper') {
    // Ripper — fast-firing rifle with red barrel vents
    ctx.fillStyle = '#181a20';
    ctx.fillRect(2, -2, 6, 5);
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(8, -2, 18, 4);
    ctx.fillStyle = wColor;
    ctx.fillRect(8, -1, 18, 2);
    // vented barrel slots
    ctx.fillStyle = '#000';
    ctx.fillRect(12, -1.5, 1, 3);
    ctx.fillRect(15, -1.5, 1, 3);
    ctx.fillRect(18, -1.5, 1, 3);
    ctx.fillRect(21, -1.5, 1, 3);
    // muzzle break
    ctx.fillStyle = wColor;
    ctx.fillRect(26, -2, 4, 4);
  } else if (p.weapon === 'laser2') {
    // Pulse laser — wider emitter, chunkier
    ctx.fillStyle = '#181818';
    ctx.fillRect(2, -3, 6, 6);
    ctx.fillStyle = '#2a2a2a';
    ctx.fillRect(8, -3, 14, 6);
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(8, -1, 14, 0.5);
    ctx.fillRect(8, 0.5, 14, 0.5);
    // wide emitter ring
    ctx.fillStyle = wColor;
    ctx.shadowColor = wColor; ctx.shadowBlur = 4;
    ctx.fillRect(22, -2, 3, 4);
    ctx.shadowBlur = 0;
    // top vent
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(10, -4, 8, 1);
  } else if (p.weapon === 'blade') {
    // slim blade with hilt
    ctx.fillStyle = '#3a3028';
    ctx.fillRect(2, -2, 6, 4);          // hilt
    ctx.fillStyle = '#5a4830';
    ctx.fillRect(7, -3, 2, 6);          // crossguard
    ctx.fillStyle = wColor;
    ctx.fillRect(9, -1, 22, 2);         // blade
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillRect(9, -1, 22, 0.5);       // edge gleam
  } else if (p.weapon === 'katana') {
    // long curved blade
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(2, -2, 7, 4);          // wrapped hilt
    ctx.fillStyle = '#e03a30';
    ctx.fillRect(2, -1.5, 7, 0.5);
    ctx.fillRect(2, 1, 7, 0.5);
    ctx.fillStyle = '#2a0810';
    ctx.fillRect(8, -3, 2, 6);          // tsuba
    ctx.fillStyle = wColor;
    ctx.fillRect(10, -1, 26, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.fillRect(10, -1, 26, 0.5);
  } else if (p.weapon === 'vortex') {
    // Vortex — sleek teal high-RPM AR, vented barrel
    ctx.fillStyle = '#101820';
    ctx.fillRect(2, -2, 5, 5);          // stock
    ctx.fillStyle = '#1a2228';
    ctx.fillRect(7, -3, 16, 6);         // receiver
    ctx.fillStyle = wColor;
    ctx.fillRect(7, -1, 22, 2);         // barrel
    // cooling vents (3)
    ctx.fillStyle = '#000';
    ctx.fillRect(11, -2, 1, 4);
    ctx.fillRect(15, -2, 1, 4);
    ctx.fillRect(19, -2, 1, 4);
    // glowing muzzle tip
    ctx.fillStyle = wColor;
    ctx.fillRect(27, -1, 3, 2);
    // top rail
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(10, -4, 10, 1);
  } else if (p.weapon === 'shredder') {
    ctx.fillStyle = '#181a20';
    ctx.fillRect(2, -3, 6, 6);
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(8, -3, 16, 6);
    ctx.fillStyle = wColor;
    ctx.fillRect(8, -2, 22, 1);
    ctx.fillRect(8, 1, 22, 1);
    ctx.fillStyle = '#000';
    ctx.fillRect(8, -1, 22, 2);
    ctx.fillStyle = wColor;
    ctx.fillRect(28, -3, 4, 6);
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(10, -4, 12, 1);
  } else if (p.weapon === 'stinger') {
    // Stinger — purple precision rifle, sleek + slim
    ctx.fillStyle = '#181020';
    ctx.fillRect(2, -2, 5, 4);          // stock
    ctx.fillStyle = '#1a1a22';
    ctx.fillRect(7, -2, 18, 4);         // body
    ctx.fillStyle = wColor;
    ctx.fillRect(7, -1, 22, 2);         // barrel (purple line)
    ctx.shadowColor = wColor; ctx.shadowBlur = 3;
    ctx.fillRect(25, -0.5, 4, 1);       // glowing muzzle
    ctx.shadowBlur = 0;
    // scope
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(10, -4, 5, 2);
    ctx.fillStyle = '#a040e0';
    ctx.fillRect(11, -3.5, 3, 0.5);     // scope lens (purple)
  } else if (p.weapon === 'siphon') {
    // Sentinel chassis, Leech barrel: pod rail + green siphon tank
    ctx.fillStyle='#101a0e'; ctx.fillRect(1,-3,9,6);
    ctx.fillStyle='#7ae05a'; ctx.shadowColor='#7ae05a'; ctx.shadowBlur=4;
    ctx.beginPath(); ctx.arc(6,-4.6,2.2,0,Math.PI*2); ctx.fill();      // siphon tank
    ctx.shadowBlur=0;
    ctx.fillStyle='#1a2c16'; ctx.fillRect(10,-1.6,14,3.2);
    ctx.fillStyle='#7ae05a'; ctx.fillRect(12,-0.5,12,1);
    ctx.fillStyle='#ff9040'; ctx.fillRect(2,-5.4,5,1.5);               // sentinel pod rail
    ctx.fillStyle='#2a3a26'; ctx.fillRect(4,3,3,3);
  } else if (p.weapon === 'mirage') {
    // Mirage — Sentinel chassis, violet prism barrel that throws a shimmering haze.
    ctx.fillStyle='#160e20'; ctx.fillRect(1,-3,9,6);
    ctx.fillStyle='#b48cff'; ctx.shadowColor='#b48cff'; ctx.shadowBlur=5;
    ctx.beginPath(); ctx.arc(6,-4.6,2.2,0,Math.PI*2); ctx.fill();      // haze prism
    ctx.shadowBlur=0;
    ctx.fillStyle='#241634'; ctx.fillRect(10,-1.6,14,3.2);
    ctx.fillStyle='#b48cff'; ctx.fillRect(12,-0.5,12,1);
    ctx.fillStyle='#e8dcff'; ctx.fillRect(20,-0.4,4,0.8);              // bright emitter tip
    ctx.fillStyle='#ff9040'; ctx.fillRect(2,-5.4,5,1.5);              // sentinel pod rail
    ctx.fillStyle='#2a2438'; ctx.fillRect(4,3,3,3);
  } else if (p.weapon === 'surge') {
    // Surge — compact rushdown SMG with a kinetic vent that glows hotter as you ramp.
    const heat = Math.min(1, (p.surge || 0) / 0.55);
    ctx.fillStyle='#1e0f08'; ctx.fillRect(1,-2.4,8,4.8);
    ctx.fillStyle='#26140a'; ctx.fillRect(9,-1.5,15,3);
    ctx.fillStyle='#ff5a30'; ctx.shadowColor='#ff5a30'; ctx.shadowBlur=3+5*heat;
    ctx.fillRect(11,-0.5,13,1);                                    // barrel line
    ctx.fillRect(3,-3.6, 4, 1.3 + 1.4*heat);                       // kinetic vent (grows w/ ramp)
    ctx.shadowBlur=0;
    ctx.fillStyle='#ffd0a0'; ctx.fillRect(20,-0.4,4,0.8);
    ctx.fillStyle='#2a1a10'; ctx.fillRect(4,2.4,3,3.4);            // stubby mag
  } else if (p.weapon === 'leech') {
    // Leech — spindly siphon rifle with a green fluid tank
    ctx.fillStyle = '#0e1a0c'; ctx.fillRect(1, -2.2, 7, 4.4);
    ctx.fillStyle = '#7ae05a'; ctx.shadowColor='#7ae05a'; ctx.shadowBlur=4;
    ctx.beginPath(); ctx.arc(5, -3.4, 2.2, 0, Math.PI*2); ctx.fill();     // tank
    ctx.shadowBlur=0;
    ctx.fillStyle = '#16281a'; ctx.fillRect(8, -1.2, 17, 2.4);
    ctx.fillStyle = '#7ae05a'; ctx.fillRect(10, -0.4, 14, 0.8);
    ctx.fillStyle = '#2a3a2a'; ctx.fillRect(4, 2.2, 3, 3);
  } else if (p.weapon === 'tempo') {
    // Tempo — sleek gold marksman rifle, metronome fin
    ctx.fillStyle = '#1a1608'; ctx.fillRect(1, -2.2, 8, 4.4);
    ctx.fillStyle = '#2a2410'; ctx.fillRect(9, -1.4, 17, 2.8);
    ctx.fillStyle = '#e0c040'; ctx.shadowColor='#e0c040'; ctx.shadowBlur=4;
    ctx.fillRect(11, -0.4, 15, 0.8);
    ctx.beginPath(); ctx.moveTo(9,-1.6); ctx.lineTo(13,-5); ctx.lineTo(13,-1.6); ctx.closePath(); ctx.fill(); // fin
    ctx.shadowBlur=0;
    ctx.fillStyle = '#3a3018'; ctx.fillRect(4, 2.2, 3, 3);
  } else if (p.weapon === 'havoc') {
    // Havoc — brutal short cannon, exposed orange core
    ctx.fillStyle = '#1c0e04'; ctx.fillRect(1, -3.2, 9, 6.4);
    ctx.fillStyle = '#ff7a1a'; ctx.shadowColor='#ff7a1a'; ctx.shadowBlur=6;
    ctx.fillRect(3, -1, 4, 2);                                   // core
    ctx.shadowBlur=0;
    ctx.fillStyle = '#2a1408'; ctx.fillRect(10, -2.4, 13, 4.8);  // heavy barrel
    ctx.fillStyle = '#ff7a1a'; ctx.fillRect(22, -2.4, 2.4, 4.8); // hot muzzle
    ctx.fillStyle = '#3a2010'; ctx.fillRect(4, 3.2, 3, 3);
  } else if (p.weapon === 'mine') {
    ctx.fillStyle='#1c1a0a'; ctx.fillRect(1,-2.6,8,5.2);
    ctx.fillStyle='#2a2610'; ctx.fillRect(9,-2,13,4);
    ctx.fillStyle='#e0d040'; ctx.shadowColor='#e0d040'; ctx.shadowBlur=4;
    ctx.beginPath(); ctx.arc(6,-4.4,2,0,Math.PI*2); ctx.fill();
    ctx.fillRect(21,-1.6,2.4,3.2);
    ctx.shadowBlur=0; ctx.fillStyle='#2a2a20'; ctx.fillRect(4,2.6,3,3);
  } else if (p.weapon === 'rail') {
    ctx.fillStyle='#0c1418'; ctx.fillRect(1,-2.4,7,4.8);
    ctx.fillStyle='#14242c'; ctx.fillRect(8,-1.6,20,3.2);
    ctx.fillStyle='#0a1216'; ctx.fillRect(10,-4,3,8); ctx.fillRect(20,-4,3,8);   // rail fins
    const ch = p.charge || 0;
    ctx.fillStyle='#a0e0ff'; ctx.shadowColor='#a0e0ff'; ctx.shadowBlur=3+ch*8;
    ctx.fillRect(11,-0.5,16,1);
    if (ch>0.05){ ctx.beginPath(); ctx.arc(28,0,1.5+ch*2.6,0,Math.PI*2); ctx.fill(); }
    ctx.shadowBlur=0; ctx.fillStyle='#1a2a30'; ctx.fillRect(4,2.4,3,3);
  } else if (p.weapon === 'jammer') {
    ctx.fillStyle='#1a0c18'; ctx.fillRect(1,-2.4,8,4.8);
    ctx.fillStyle='#2a1226'; ctx.fillRect(9,-1.5,14,3);
    ctx.fillStyle='#ff60c0'; ctx.shadowColor='#ff60c0'; ctx.shadowBlur=4;
    ctx.fillRect(11,-0.5,12,1);
    ctx.beginPath(); ctx.arc(24,0,2.4,-Math.PI/2,Math.PI/2); ctx.fill();   // dish
    ctx.shadowBlur=0; ctx.fillStyle='#2a1a28'; ctx.fillRect(4,2.4,3,3);
  } else if (p.weapon === 'zuckerberg') {
    // Zuckerberg — wide, cold, over-fed spray gun with a drum feed
    ctx.fillStyle='#0c141c'; ctx.fillRect(1,-3,8,6);
    ctx.fillStyle='#16222e'; ctx.fillRect(9,-2,16,4);
    ctx.fillStyle='#3a86e0'; ctx.shadowColor='#3a86e0'; ctx.shadowBlur=4;
    ctx.beginPath(); ctx.arc(6,4,3.4,0,Math.PI*2); ctx.fill();   // drum
    ctx.fillRect(11,-0.6,14,1.2);
    ctx.shadowBlur=0;
    ctx.fillStyle='#0a0a0c'; ctx.fillRect(24,-1.6,2.4,3.2);
    ctx.fillStyle='#1a2630'; ctx.fillRect(4,2.6,3,3);
  } else if (p.weapon === 'scrambler') {
    ctx.fillStyle='#180a20'; ctx.fillRect(1,-2.4,8,4.8);
    ctx.fillStyle='#2a1236'; ctx.fillRect(9,-1.5,15,3);
    ctx.strokeStyle='#c060ff'; ctx.lineWidth=1; ctx.shadowColor='#c060ff'; ctx.shadowBlur=4;
    ctx.beginPath(); for(let x=11;x<24;x+=2) ctx.lineTo(x, Math.sin(x*0.9)*1.1); ctx.stroke();
    ctx.shadowBlur=0; ctx.fillStyle='#2a1a30'; ctx.fillRect(4,2.4,3,3);
  } else if (p.weapon === 'magnet') {
    ctx.fillStyle='#0a1a14'; ctx.fillRect(1,-2.4,8,4.8);
    ctx.fillStyle='#123024'; ctx.fillRect(9,-1.6,13,3.2);
    ctx.strokeStyle='#40e0a0'; ctx.lineWidth=1.6; ctx.shadowColor='#40e0a0'; ctx.shadowBlur=4;
    ctx.beginPath(); ctx.arc(23,0,3.2,-Math.PI/2,Math.PI/2); ctx.stroke();   // horseshoe emitter
    ctx.shadowBlur=0; ctx.fillStyle='#1a2a24'; ctx.fillRect(4,2.4,3,3);
  } else if (p.weapon === 'boomerang') {
    ctx.fillStyle='#1c1408'; ctx.fillRect(1,-2.4,8,4.8);
    ctx.fillStyle='#2c2010'; ctx.fillRect(9,-1.4,11,2.8);
    ctx.strokeStyle='#e0a040'; ctx.lineWidth=2; ctx.lineCap='round'; ctx.shadowColor='#e0a040'; ctx.shadowBlur=4;
    ctx.beginPath(); ctx.moveTo(19,3); ctx.quadraticCurveTo(24,-4,29,3); ctx.stroke();
    ctx.shadowBlur=0; ctx.fillStyle='#3a2c18'; ctx.fillRect(4,2.4,3,3);
  } else if (p.weapon === 'turret') {
    // Sentinel — heavy support rifle with a shoulder-pod rail
    ctx.fillStyle='#1c1206'; ctx.fillRect(1,-3,9,6);
    ctx.fillStyle='#2c1e0c'; ctx.fillRect(10,-1.8,15,3.6);
    ctx.fillStyle='#ff9040'; ctx.shadowColor='#ff9040'; ctx.shadowBlur=5;
    ctx.fillRect(12,-0.6,13,1.2); ctx.fillRect(23,-2.2,2.4,4.4);
    ctx.fillRect(2,-5,5,1.6);                                   // pod rail
    ctx.shadowBlur=0; ctx.fillStyle='#3a2410'; ctx.fillRect(4,3,3,3);
  } else if (p.weapon === 'cryo') {
    // Cryo — chunky frost projector with an icy emitter
    ctx.fillStyle = '#0e1a20'; ctx.fillRect(1, -2.5, 8, 5);
    ctx.fillStyle = '#16303a'; ctx.fillRect(9, -1.8, 15, 3.6);
    ctx.fillStyle = '#8cd8ff'; ctx.shadowColor = '#8cd8ff'; ctx.shadowBlur = 5;
    ctx.fillRect(11, -0.6, 12, 1.2);                             // frost rail
    ctx.beginPath(); ctx.arc(24, 0, 2.6, 0, Math.PI*2); ctx.fill(); // icy muzzle orb
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#1a2a30'; ctx.fillRect(4, 2.5, 3, 3);
  } else if (p.weapon === 'vampire') {
    // Vampire — dark energy rifle, magenta rail + fanged muzzle
    ctx.fillStyle = '#160a16'; ctx.fillRect(1, -2.5, 8, 5);
    ctx.fillStyle = '#241024'; ctx.fillRect(9, -1.5, 16, 3);
    ctx.fillStyle = '#c030c0'; ctx.shadowColor = '#c030c0'; ctx.shadowBlur = 4;
    ctx.fillRect(11, -0.5, 14, 1);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#c030c0'; ctx.beginPath(); ctx.moveTo(25,-2); ctx.lineTo(27,0); ctx.lineTo(25,2); ctx.closePath(); ctx.fill(); // fang muzzle
    ctx.fillStyle = '#2a1a2a'; ctx.fillRect(4, 2.5, 3, 3);
  } else if (p.weapon === 'aegis') {
    // Aegis — energy rifle with a violet shield emitter dish
    ctx.fillStyle = '#120a1a'; ctx.fillRect(1, -2.5, 8, 5);
    ctx.fillStyle = '#1e1030'; ctx.fillRect(9, -1.5, 16, 3);
    ctx.fillStyle = '#9a40e8'; ctx.shadowColor = '#9a40e8'; ctx.shadowBlur = 4;
    ctx.fillRect(11, -0.5, 14, 1);
    ctx.beginPath(); ctx.arc(7, 0, 3.2, -Math.PI/2, Math.PI/2); ctx.fill();  // shield dish
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#0a0a0c'; ctx.fillRect(24, -1.2, 2, 2.4);
    ctx.fillStyle = '#241a30'; ctx.fillRect(4, 2.5, 3, 3);
  } else if (p.weapon === 'saber') {
    // Dual Saber — two glowing energy blades from a central grip
    ctx.fillStyle = '#1a1a1e'; ctx.fillRect(2, -1.5, 6, 3);       // hilt
    ctx.shadowColor = '#e03030'; ctx.shadowBlur = 6;
    ctx.fillStyle = '#e03030';
    ctx.fillRect(8, -0.8, 22, 1.6);                                // forward blade
    ctx.fillRect(-14, -0.8, 16, 1.6);                             // rear blade
    ctx.fillStyle = '#ffd0d0';
    ctx.fillRect(8, -0.3, 22, 0.6); ctx.fillRect(-14, -0.3, 16, 0.6); // hot cores
    ctx.shadowBlur = 0;
  } else if (p.weapon === 'ricochet') {
    // Ricochet — compact energy rifle, teal accents + angled deflector fin
    ctx.fillStyle = '#0c1412'; ctx.fillRect(1, -2.5, 8, 5);      // body
    ctx.fillStyle = '#16221f'; ctx.fillRect(9, -1.5, 16, 3);     // barrel housing
    ctx.fillStyle = '#3ad6c0'; ctx.shadowColor = '#3ad6c0'; ctx.shadowBlur = 4;
    ctx.fillRect(11, -0.5, 14, 1);                                // charged rail
    ctx.beginPath(); ctx.moveTo(9, -2.5); ctx.lineTo(15, -5); ctx.lineTo(15, -2.5); ctx.closePath(); ctx.fill(); // deflector fin
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#0a0a0c'; ctx.fillRect(24, -1.2, 2, 2.4);   // muzzle
    ctx.fillStyle = '#2a2e34'; ctx.fillRect(4, 2.5, 3, 3);       // grip
  } else if (p.weapon === 'sniper' || p.weapon === 'sniperx') {
    // Sniper / Sniper X — long barrel, big scope, teal/cyan accents (wColor differs per variant)
    ctx.fillStyle = '#0a1014';
    ctx.fillRect(0, -2, 6, 4);          // stock (longer)
    ctx.fillStyle = '#1a1e26';
    ctx.fillRect(6, -2, 10, 4);         // receiver
    ctx.fillStyle = wColor;
    ctx.fillRect(14, -0.5, 22, 1);      // very long barrel
    // Big scope
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(9, -5, 10, 3);
    ctx.fillStyle = wColor;
    ctx.shadowColor = wColor; ctx.shadowBlur = 3;
    ctx.fillRect(11, -4, 6, 1);          // scope lens
    ctx.shadowBlur = 0;
    // Bipod
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(22, 1, 1, 3);
    ctx.fillRect(26, 1, 1, 3);
    // Muzzle break
    ctx.fillStyle = '#2a2a2a';
    ctx.fillRect(34, -2, 4, 4);
  } else if (p.weapon === 'nunchaku') {
    // Nunchaku — twin sticks linked by chain
    ctx.fillStyle = '#5a2818';
    ctx.fillRect(2, -1, 9, 3);          // grip stick
    ctx.fillStyle = '#3a1810';
    ctx.fillRect(2, -1, 9, 0.5);
    // chain links
    ctx.fillStyle = '#9a9a9a';
    for (let i = 0; i < 6; i++) ctx.fillRect(12 + i * 2, -0.5, 1, 1);
    // swung stick
    ctx.fillStyle = '#5a2818';
    ctx.fillRect(24, -1, 9, 3);
    ctx.fillStyle = '#e03a30';
    ctx.fillRect(33, -0.5, 1, 2);       // red tip cap
  } else if (p.weapon === 'cue') {
    // Pool cue — tapered maple shaft, dark butt wrap, chalked blue tip
    ctx.fillStyle = '#3a2416'; ctx.fillRect(1, -1.4, 8, 2.8);        // butt (dark)
    ctx.fillStyle = '#1a1008'; ctx.fillRect(1, -1.4, 8, 0.6);
    const cg = ctx.createLinearGradient(9, 0, 34, 0); cg.addColorStop(0, '#c8a860'); cg.addColorStop(1, '#e6d2a0');
    ctx.fillStyle = cg;
    ctx.beginPath(); ctx.moveTo(9, -1.3); ctx.lineTo(33, -0.6); ctx.lineTo(33, 0.6); ctx.lineTo(9, 1.3); ctx.closePath(); ctx.fill();  // tapered shaft
    ctx.fillStyle = '#f4e6c0'; ctx.fillRect(9, -1.3, 0.6, 2.6);      // grip ring
    ctx.fillStyle = '#2a70c0'; ctx.fillRect(33, -0.6, 1.4, 1.3);     // chalk tip
  } else if (p.weapon === 'mace') {
    // Mace — heavy spiked head on shaft
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(2, -1, 6, 3);          // wrapped grip
    ctx.fillStyle = '#9a9a9a';
    ctx.fillRect(8, -0.5, 18, 2);       // shaft
    ctx.fillStyle = '#5a5a5a';
    ctx.fillRect(8, -0.5, 18, 0.5);
    // head (spiked ball)
    ctx.fillStyle = '#7a7a7a';
    ctx.beginPath(); ctx.arc(30, 0.5, 6, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = '#5a5a5a';
    ctx.beginPath(); ctx.arc(30, 0.5, 6, 0, Math.PI*2); ctx.stroke();
    // spikes
    ctx.fillStyle = '#c0c0c0';
    for (let i = 0; i < 6; i++) {
      const ang = (i / 6) * Math.PI * 2;
      const sx = 30 + Math.cos(ang) * 6;
      const sy = 0.5 + Math.sin(ang) * 6;
      ctx.fillRect(sx - 0.5, sy - 0.5, 1.5, 1.5);
    }
  } else if (p.weapon === 'laser') {
    // Laser rifle — slim, red emitter, twin prongs
    ctx.fillStyle = '#181818';
    ctx.fillRect(2, -2, 6, 5);          // grip
    ctx.fillStyle = '#2a2a2a';
    ctx.fillRect(8, -2, 18, 4);         // body
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(8, -1, 18, 0.5);
    ctx.fillRect(8, 2, 18, 0.5);
    // emitter prongs
    ctx.fillStyle = '#e03a30';
    ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 6;
    ctx.fillRect(26, -2, 2, 1);
    ctx.fillRect(26, 1, 2, 1);
    ctx.shadowBlur = 0;
  } else if (p.weapon === 'rodgun') {
    // Rod gun — heavy boxy launcher
    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, -3, 6, 7);          // shoulder stock
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(6, -4, 16, 8);         // bulky body
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(6, -4, 16, 1);
    ctx.fillRect(6, 3, 16, 1);
    // barrel
    ctx.fillStyle = '#5a5a5a';
    ctx.fillRect(22, -2, 8, 4);
    // exposed rod tip
    ctx.fillStyle = '#c8c8c8';
    ctx.fillRect(30, -1, 4, 2);
  } else if (p.weapon === 'flak') {
    // Shuriken thrower — forearm bracer holding a steel star
    ctx.fillStyle = '#1a1a20'; ctx.fillRect(0, -3, 11, 6);       // bracer
    ctx.fillStyle = '#2c2c34'; ctx.fillRect(2, -2, 7, 4);        // strap detail
    ctx.fillStyle = '#e03a30'; ctx.fillRect(2, -2, 1.5, 4);      // red accent
    // held star at the hand
    ctx.save(); ctx.translate(14, 0); ctx.rotate((Date.now()/220)%(Math.PI*2));
    ctx.fillStyle = '#c8c8d0';
    ctx.beginPath();
    const R=5,r=1.7;
    for (let i=0;i<4;i++){ const oa=i*Math.PI/2, ia=oa+Math.PI/4;
      if(i===0) ctx.moveTo(Math.cos(oa)*R,Math.sin(oa)*R); else ctx.lineTo(Math.cos(oa)*R,Math.sin(oa)*R);
      ctx.lineTo(Math.cos(ia)*r,Math.sin(ia)*r); }
    ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#2a2a30'; ctx.beginPath(); ctx.arc(0,0,1,0,Math.PI*2); ctx.fill();
    ctx.restore();
  } else {
    // generic sidearm fallback (any weapon without a dedicated sprite)
    ctx.fillStyle = '#2a2a2a'; ctx.fillRect(0, -2, 18, 4);
    ctx.fillStyle = '#5a5a5a'; ctx.fillRect(14, -1.5, 8, 3);
  }
  ctx.restore();

  ctx.fillStyle = p.id === myId ? 'rgba(255,224,96,0.6)' : 'rgba(190,200,214,0.4)';
  ctx.font = '7px Courier New'; ctx.textAlign = 'center';
  if (p.name) ctx.fillText(p.name, a.x, a.y - 24);
  // squad marker — a touch smaller and dimmer than the name (present, but subordinate to it)
  if (p.squadName) {
    ctx.fillStyle = 'rgba(128,192,255,0.5)'; ctx.font = '6px Courier New';
    ctx.fillText('◆ ' + p.squadName, a.x, a.y - 31);
  }
  // small, quick "typing…" above the head while composing world chat
  if (_typingCache && p.id !== myId && _typingCache.some(t => t.id === p.id)) {
    ctx.font = 'italic 6px Courier New'; ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(0,0,0,0.5)'; ctx.fillText('typing' + '.'.repeat(1 + (Math.floor(Date.now() / 350) % 3)), a.x + 0.5, a.y - 40.5);
    ctx.fillStyle = 'rgba(150,160,172,0.85)'; ctx.fillText('typing' + '.'.repeat(1 + (Math.floor(Date.now() / 350) % 3)), a.x, a.y - 41);
  }
  // Bounty indicator — red WANTED badge with amount above wanted players
  if (p.bountyValue > 0) {
    const pulse = 0.7 + 0.3 * Math.sin(Date.now() / 200);
    ctx.fillStyle = `rgba(224, 58, 48, ${pulse})`;
    ctx.font = 'bold 9px Courier New';
    ctx.fillText(`⚠ ⌬${p.bountyValue}`, a.x, a.y - 40);
  }

  const showHP = (Date.now() - p.lastHitTime) < C.HPBAR_VISIBLE_DURATION * 1000 || (p.role === 'fighter');
  if (showHP && p.alive) {
    ctx.fillStyle = '#000'; ctx.fillRect(a.x - 12, a.y + 16, 24, 3);
    ctx.fillStyle = p.hp / p.maxHP > 0.5 ? '#80c060' : (p.hp / p.maxHP > 0.25 ? '#d8a040' : '#d04040');
    ctx.fillRect(a.x - 11, a.y + 17, 22 * (p.hp / p.maxHP), 1);
  }

  if (p.chatBubble) {
    ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillText(p.chatBubble, a.x + 0.6, a.y - 37.4);   // subtle shadow for legibility
    ctx.fillStyle = '#ffffff'; ctx.fillText(p.chatBubble, a.x, a.y - 38);
  }
  if (!p.alive) {
    ctx.fillStyle = 'rgba(120,20,20,0.4)';
    ctx.beginPath(); ctx.arc(a.x, a.y, 16, 0, Math.PI*2); ctx.fill();
  }
  ctx.restore();
}

function _drawVehicle(v) {
  const a = worldToScreen(v.x, v.y);
  const t = Date.now() / 100;
  // Vehicle angle = its own (movement-direction-based), not rider's aim
  const ang = v.angle || 0;
  const rider = v.riderId ? snapshot.players.find(pp => pp.id === v.riderId) : null;
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.beginPath(); ctx.ellipse(a.x, a.y + 22, 24, 6, 0, 0, Math.PI*2); ctx.fill();

  ctx.translate(a.x, a.y);
  ctx.rotate(ang);

  // ── HOVER GLOW PAD (red, breathes when ridden) ──
  ctx.save();
  const hv = rider ? (0.6 + 0.4 * Math.sin(t * 0.6)) : 0.4;
  ctx.shadowColor = 'rgba(224,58,48,0.9)'; ctx.shadowBlur = 12 * hv;
  ctx.fillStyle = `rgba(224,58,48,${0.16 * hv})`;
  ctx.beginPath(); ctx.ellipse(0, 0, 30, 15, 0, 0, Math.PI * 2); ctx.fill();
  ctx.restore();

  // ── ANGULAR HULL — stainless wedge (Cybertruck DNA), charcoal + red accents ──
  ctx.beginPath();
  ctx.moveTo(26, 0); ctx.lineTo(10, -13); ctx.lineTo(-18, -12); ctx.lineTo(-24, -5);
  ctx.lineTo(-24, 5); ctx.lineTo(-18, 12); ctx.lineTo(10, 13); ctx.closePath();
  const hull = ctx.createLinearGradient(0, -13, 0, 13);
  hull.addColorStop(0, '#4a4e56'); hull.addColorStop(0.5, '#2a2d33'); hull.addColorStop(1, '#12141a');
  ctx.fillStyle = hull; ctx.fill();
  ctx.strokeStyle = '#0a0c10'; ctx.lineWidth = 1; ctx.stroke();

  // facet creases
  ctx.strokeStyle = 'rgba(150,158,168,0.32)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(26, 0); ctx.lineTo(-24, 0); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(10, -13); ctx.lineTo(-4, -4); ctx.lineTo(-18, -12); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(10, 13); ctx.lineTo(-4, 4); ctx.lineTo(-18, 12); ctx.stroke();

  // red accent light strip along the flank
  ctx.fillStyle = '#e03a30'; ctx.shadowColor = '#e03a30'; ctx.shadowBlur = rider ? 6 : 2;
  ctx.fillRect(-16, -1, 30, 2); ctx.shadowBlur = 0;

  // cockpit canopy — tinted glass with a highlight
  ctx.fillStyle = 'rgba(18,24,32,0.95)';
  ctx.beginPath(); ctx.moveTo(6, -7); ctx.lineTo(-8, -6); ctx.lineTo(-8, 6); ctx.lineTo(6, 7); ctx.closePath(); ctx.fill();
  ctx.fillStyle = 'rgba(140,170,200,0.18)';
  ctx.beginPath(); ctx.moveTo(4, -5); ctx.lineTo(-6, -4); ctx.lineTo(-2, -1); ctx.closePath(); ctx.fill();

  // front splitter + twin headlamps
  ctx.fillStyle = '#0a0c10'; ctx.fillRect(18, -6, 4, 12);
  ctx.fillStyle = rider ? '#ffffff' : '#5a5f68';
  if (rider) { ctx.shadowColor = '#fff'; ctx.shadowBlur = 5; }
  ctx.fillRect(22, -4, 2, 2); ctx.fillRect(22, 2, 2, 2); ctx.shadowBlur = 0;

  // rear thrusters — red glow while ridden
  ctx.fillStyle = '#0a0c10'; ctx.fillRect(-25, -6, 3, 4); ctx.fillRect(-25, 2, 3, 4);
  const th = rider ? (0.7 + 0.3 * Math.sin(t * 1.4)) : 0.3;
  ctx.fillStyle = `rgba(224,58,48,${th})`;
  if (rider) { ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 6 * th; }
  ctx.fillRect(-24, -5, 1.6, 2); ctx.fillRect(-24, 3, 1.6, 2); ctx.shadowBlur = 0;
  if (rider) {
    ctx.fillStyle = 'rgba(224,58,48,0.35)'; const tr = Math.random() * 4 + 5;
    ctx.beginPath(); ctx.moveTo(-25, -4); ctx.lineTo(-25 - tr, -2); ctx.lineTo(-25 - tr, 6); ctx.lineTo(-25, 4); ctx.closePath(); ctx.fill();
  }

  ctx.restore();

  if (rider) {
    ctx.fillStyle = '#e0e0e0'; ctx.font = 'bold 7px Courier New'; ctx.textAlign = 'center';
    ctx.fillText('▲ ' + rider.name, a.x, a.y - 22);
  } else {
    ctx.fillStyle = '#a0a0a0'; ctx.font = '7px Courier New'; ctx.textAlign = 'center';
    ctx.fillText('press E', a.x, a.y - 22);
  }
}

function _drawBullets() {
  const fast = _lowFX || snapshot.bullets.length > 26;   // simplify only under real load — never hides bullets
  for (const b of snapshot.bullets) {
    if (!_visible(b.x, b.y, 30)) continue;
    const a = worldToScreen(b.x, b.y);
    const w = C.WEAPONS[b.weapon];
    const color = w?.color || '#e0e0e0';
    if (fast) {
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.save(); ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.fillStyle = color; ctx.fillRect(-4, -1.7, 9, 3.4);                 // bright coloured slug (still clearly visible)
      ctx.fillStyle = 'rgba(255,255,255,0.6)'; ctx.fillRect(1.5, -0.8, 3.5, 1.6); // hot tip
      ctx.restore();
      continue;
    }
    const style = w?.bulletStyle || 'standard';
    const ang = Math.atan2(b.vy || 0, b.vx || 1);
    ctx.save();
    if (style === 'beam') {
      // Laser — long thin red beam with bright core + glow
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      ctx.shadowColor = '#ff4040'; ctx.shadowBlur = 12;
      ctx.fillStyle = '#ff4040'; ctx.fillRect(-14, -1, 28, 2);
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#fff'; ctx.fillRect(-14, -0.5, 28, 1);
    } else if (style === 'rod') {
      // Rod gun — long metal rod
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      ctx.fillStyle = '#0a0a0a'; ctx.fillRect(-12, -2, 24, 4); // outline
      const g = ctx.createLinearGradient(0, -2, 0, 2);
      g.addColorStop(0, '#c8c8c8'); g.addColorStop(0.5, '#888'); g.addColorStop(1, '#3a3a3a');
      ctx.fillStyle = g; ctx.fillRect(-11, -1.5, 22, 3);
      ctx.fillStyle = '#e0e0e0'; ctx.fillRect(-11, -1.5, 22, 0.5);
    } else if (style === 'shuriken') {
      // Shuriken — spinning 4-point steel star with gray glow
      ctx.translate(a.x, a.y);
      ctx.rotate((Date.now() / 90) % (Math.PI * 2));   // continuous spin
      ctx.shadowColor = '#c8c8d0'; ctx.shadowBlur = 8;
      const R = 5.2, r = 1.8;
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const oa = i * Math.PI / 2, ia = oa + Math.PI / 4;
        if (i === 0) ctx.moveTo(Math.cos(oa) * R, Math.sin(oa) * R);
        else ctx.lineTo(Math.cos(oa) * R, Math.sin(oa) * R);
        ctx.lineTo(Math.cos(ia) * r, Math.sin(ia) * r);
      }
      ctx.closePath();
      ctx.fillStyle = '#d0d0d8'; ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = '#6a6a74'; ctx.lineWidth = 0.6; ctx.stroke();
      // center hub
      ctx.fillStyle = '#2a2a30'; ctx.beginPath(); ctx.arc(0, 0, 1.1, 0, Math.PI*2); ctx.fill();
    } else if (style === 'pulse') {
      // Pulse laser — round energy ball with bright core + dual trail
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      // outer glow
      ctx.shadowColor = color; ctx.shadowBlur = 10;
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(0, 0, 5, 0, Math.PI*2); ctx.fill();
      ctx.shadowBlur = 0;
      // bright core
      ctx.fillStyle = '#fff';
      ctx.beginPath(); ctx.arc(0, 0, 2, 0, Math.PI*2); ctx.fill();
      // trail
      ctx.fillStyle = `${color}80`;
      ctx.fillRect(-8, -1, 8, 2);
    } else if (style === 'surge') {
      // Surge — a short hot tracer with a kinetic streak wake (reads as pure momentum).
      const ang = Math.atan2(b.vy||0, b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.fillStyle='rgba(255,90,48,0.22)'; ctx.fillRect(-13,-0.7,11,1.4);   // wake
      ctx.shadowColor='#ff5a30'; ctx.shadowBlur=6;
      ctx.fillStyle='#ff5a30'; ctx.fillRect(-3,-0.9,9,1.8);
      ctx.fillStyle='#ffe0b0'; ctx.fillRect(2,-0.4,4,0.8);
      ctx.shadowBlur=0;
    } else if (style === 'mirage') {
      // Mirage — a violet dart split by a shimmering double afterimage (heat-haze illusion).
      const ang = Math.atan2(b.vy||0, b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      const shim = Math.sin(Date.now() / 45 + (b.id||0)) * 1.9;   // ghost offset weaves with the round
      ctx.shadowColor='#b48cff'; ctx.shadowBlur=6;
      // twin ghost images fanned off the true round
      ctx.fillStyle='rgba(180,140,255,0.28)';
      ctx.beginPath(); ctx.moveTo(4,shim); ctx.lineTo(-2.4,shim-1.6); ctx.lineTo(-2.4,shim+1.6); ctx.closePath(); ctx.fill();
      ctx.beginPath(); ctx.moveTo(4,-shim); ctx.lineTo(-2.4,-shim-1.6); ctx.lineTo(-2.4,-shim+1.6); ctx.closePath(); ctx.fill();
      // true round
      ctx.fillStyle='#b48cff';
      ctx.beginPath(); ctx.moveTo(4.6,0); ctx.lineTo(-2,-1.9); ctx.lineTo(-0.6,0); ctx.lineTo(-2,1.9); ctx.closePath(); ctx.fill();
      ctx.shadowBlur=0;
      ctx.fillStyle='#e8dcff'; ctx.fillRect(-1.2,-0.35,2.4,0.7);
    } else if (style === 'siphon') {
      // hybrid: leech's green barb with a sentinel-orange tracer wake
      const ang = Math.atan2(b.vy||0, b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.fillStyle='rgba(255,144,64,0.18)'; ctx.fillRect(-10,-1,8,2);
      ctx.shadowColor='#7ae05a'; ctx.shadowBlur=5;
      ctx.fillStyle='#7ae05a';
      ctx.beginPath(); ctx.moveTo(4.5,0); ctx.lineTo(-2,-1.9); ctx.lineTo(-0.6,0); ctx.lineTo(-2,1.9); ctx.closePath(); ctx.fill();
      ctx.shadowBlur=0;
      ctx.fillStyle='#ffcf9a'; ctx.fillRect(-1.4,-0.35,2.2,0.7);
    } else if (style === 'leech') {
      // Leech — small green barbed dart, siphon wisp behind
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.fillStyle = 'rgba(122,224,90,0.22)'; ctx.fillRect(-9, -1, 7, 2);
      ctx.shadowColor = '#7ae05a'; ctx.shadowBlur = 5;
      ctx.fillStyle = '#7ae05a';
      ctx.beginPath(); ctx.moveTo(4,0); ctx.lineTo(-2,-1.8); ctx.lineTo(-0.6,0); ctx.lineTo(-2,1.8); ctx.closePath(); ctx.fill();
      ctx.shadowBlur = 0;
    } else if (style === 'tempo') {
      // Tempo — thin gold tracer; longer/brighter as the streak builds
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.shadowColor = '#e0c040'; ctx.shadowBlur = 5;
      ctx.fillStyle = '#e0c040'; ctx.fillRect(-7, -0.7, 14, 1.4);
      ctx.fillStyle = '#fff4c0'; ctx.fillRect(2, -0.4, 5, 0.8);
      ctx.shadowBlur = 0;
    } else if (style === 'havoc') {
      // Havoc — heavy orange slug wrapped in unstable flame
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      const flick = 0.7 + 0.3 * Math.sin(Date.now() / 40);
      ctx.globalAlpha = flick;
      ctx.fillStyle = 'rgba(255,122,26,0.35)'; ctx.fillRect(-12, -2.4, 10, 4.8);
      ctx.globalAlpha = 1;
      ctx.shadowColor = '#ff7a1a'; ctx.shadowBlur = 9;
      ctx.fillStyle = '#4a1e04'; ctx.fillRect(-4, -2.6, 10, 5.2);
      ctx.fillStyle = '#ff7a1a'; ctx.fillRect(-2, -1.7, 8, 3.4);
      ctx.fillStyle = '#ffe0a0'; ctx.fillRect(2, -0.8, 4, 1.6);
      ctx.shadowBlur = 0;
    } else if (style === 'mine') {
      // Live warhead — armed shell with a blinking tip; detonates on impact.
      const ang=Math.atan2(b.vy||0,b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.fillStyle='rgba(224,208,64,0.20)'; ctx.fillRect(-11,-1.2,9,2.4);   // wake
      ctx.fillStyle='#2a2610'; ctx.fillRect(-4.5,-2.6,9,5.2);                 // casing
      ctx.fillStyle='#4a4420'; ctx.fillRect(-4.5,-2.6,9,1);                   // top edge
      const bl=0.5+0.5*Math.sin(Date.now()/70);
      ctx.shadowColor='#ffcf40'; ctx.shadowBlur=6;
      ctx.fillStyle=`rgba(255,207,64,${0.6+bl*0.4})`; ctx.beginPath(); ctx.arc(3.4,0,1.6,0,Math.PI*2); ctx.fill();  // blinking nose
      ctx.shadowBlur=0;
      ctx.fillStyle='#e0d040'; ctx.fillRect(-2,-1,3,2);                       // core stripe
    } else if (style === 'rail') {
      const ang=Math.atan2(b.vy||0,b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.shadowColor='#a0e0ff'; ctx.shadowBlur=10;
      ctx.fillStyle='rgba(160,224,255,0.30)'; ctx.fillRect(-26,-1.6,26,3.2);
      ctx.fillStyle='#a0e0ff'; ctx.fillRect(-16,-1,26,2);
      ctx.fillStyle='#ffffff'; ctx.fillRect(-2,-0.6,12,1.2);
      ctx.shadowBlur=0;
    } else if (style === 'jammer') {
      const ang=Math.atan2(b.vy||0,b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.shadowColor='#ff60c0'; ctx.shadowBlur=6;
      ctx.strokeStyle='#ff60c0'; ctx.lineWidth=1.3;
      const w3=(Date.now()/60)%7;
      ctx.beginPath(); for(let x=-7;x<7;x+=1.4) ctx.lineTo(x, Math.sin((x+w3)*1.5)*1.9); ctx.stroke();
      ctx.shadowBlur=0; ctx.fillStyle='#ffd0f0'; ctx.fillRect(5,-0.6,3,1.2);
    } else if (style === 'zuck') {
      // swarm of tiny data packets — reads as volume, not precision
      const ang = Math.atan2(b.vy||0, b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.shadowColor='#3a86e0'; ctx.shadowBlur=4;
      ctx.fillStyle='#3a86e0'; ctx.fillRect(-2.4,-1.2,4.8,2.4);
      ctx.fillStyle='#cfe4ff'; ctx.fillRect(-0.6,-0.6,1.8,1.2);
      ctx.shadowBlur=0;
      ctx.fillStyle='rgba(58,134,224,0.30)'; ctx.fillRect(-7,-0.5,4,1);
    } else if (style === 'scrambler') {
      const ang = Math.atan2(b.vy||0, b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.shadowColor='#c060ff'; ctx.shadowBlur=6;
      ctx.strokeStyle='#c060ff'; ctx.lineWidth=1.4;
      const w2=(Date.now()/40)%6;
      ctx.beginPath(); for(let x=-8;x<8;x+=2) ctx.lineTo(x, Math.sin((x+w2)*0.9)*2.1); ctx.stroke();
      ctx.shadowBlur=0; ctx.fillStyle='#f0d8ff'; ctx.fillRect(6,-0.7,3,1.4);
    } else if (style === 'magnet') {
      const ang = Math.atan2(b.vy||0, b.vx||1);
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.shadowColor='#40e0a0'; ctx.shadowBlur=6;
      ctx.fillStyle='#40e0a0'; ctx.fillRect(-6,-1,12,2);
      ctx.strokeStyle='rgba(64,224,160,0.5)'; ctx.lineWidth=1;
      ctx.beginPath(); ctx.arc(0,0,4.5+Math.sin(Date.now()/110)*1.2,0,Math.PI*2); ctx.stroke();
      ctx.shadowBlur=0; ctx.fillStyle='#d8fff0'; ctx.fillRect(3,-0.5,3,1);
    } else if (style === 'boomerang') {
      ctx.translate(a.x,a.y); ctx.rotate((Date.now()/45)%(Math.PI*2));
      ctx.shadowColor='#e0a040'; ctx.shadowBlur=6;
      ctx.strokeStyle='#e0a040'; ctx.lineWidth=2.2; ctx.lineCap='round';
      ctx.beginPath(); ctx.moveTo(-5,3); ctx.quadraticCurveTo(0,-5,5,3); ctx.stroke();
      ctx.shadowBlur=0;
    } else if (style === 'turret' || b.weapon === 'turret_shot' || b.weapon === 'siphon_shot' || b.weapon === 'mirage_shot') {
      const ang = Math.atan2(b.vy||0, b.vx||1);
      const small = b.weapon === 'turret_shot' || b.weapon === 'siphon_shot' || b.weapon === 'mirage_shot';
      const tcol = b.weapon === 'siphon_shot' ? '#7ae05a' : (b.weapon === 'mirage_shot' ? '#b48cff' : '#ff9040');
      const tlite = b.weapon === 'siphon_shot' ? '#d8ffc8' : (b.weapon === 'mirage_shot' ? '#e8dcff' : '#ffe0c0');
      ctx.translate(a.x,a.y); ctx.rotate(ang);
      ctx.shadowColor=tcol; ctx.shadowBlur=small?4:7;
      if (small) { ctx.fillStyle=tcol; ctx.fillRect(-4,-0.7,8,1.4); ctx.fillStyle=tlite; ctx.fillRect(1,-0.35,3,0.7); }
      else {
        // Sentinel round: armored slug with cross-hair fins
        ctx.fillStyle='#4a2408'; ctx.fillRect(-6,-2,12,4);
        ctx.fillStyle='#ff9040'; ctx.fillRect(-4,-1.2,10,2.4);
        ctx.fillStyle='#ffe6c8'; ctx.fillRect(3,-0.6,4,1.2);
        ctx.fillStyle='#ff9040'; ctx.fillRect(-1,-3.4,1.4,1.6); ctx.fillRect(-1,1.8,1.4,1.6);
      }
      ctx.shadowBlur=0;
    } else if (style === 'cryo') {
      // Cryo — a spinning six-point frost crystal (clearly distinct from any bolt/slug)
      const spin = (b.id * 0.7) + Date.now() / 90;
      ctx.translate(a.x, a.y); ctx.rotate(spin);
      ctx.shadowColor = '#8cd8ff'; ctx.shadowBlur = 8;
      ctx.strokeStyle = '#dff2ff'; ctx.lineWidth = 1.3; ctx.lineCap = 'round';
      for (let s = 0; s < 3; s++) {
        const ang = s * Math.PI / 3;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * -4.6, Math.sin(ang) * -4.6);
        ctx.lineTo(Math.cos(ang) * 4.6, Math.sin(ang) * 4.6);
        ctx.stroke();
      }
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#8cd8ff';
      ctx.beginPath(); ctx.arc(0, 0, 1.7, 0, Math.PI*2); ctx.fill();
    } else if (style === 'vampire') {
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.shadowColor = '#c030c0'; ctx.shadowBlur = 7;
      ctx.fillStyle = 'rgba(60,10,60,0.9)'; ctx.fillRect(-9, -1.8, 18, 3.6);
      ctx.fillStyle = '#c030c0'; ctx.fillRect(-9, -1, 18, 2);
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#ffd0ff'; ctx.fillRect(4, -0.7, 5, 1.4);
    } else if (style === 'aegis') {
      // Aegis — a spinning purple shield-plate round (hex disc, not a bolt)
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y);
      ctx.save(); ctx.rotate(ang);
      ctx.fillStyle = 'rgba(154,64,232,0.20)'; ctx.fillRect(-11, -2, 8, 4);
      ctx.restore();
      ctx.rotate((Date.now() / 70) % (Math.PI * 2));
      ctx.shadowColor = '#9a40e8'; ctx.shadowBlur = 9;
      ctx.fillStyle = '#2a0a44';
      ctx.beginPath();
      for (let s = 0; s < 6; s++) { const aa = s * Math.PI/3; const px = Math.cos(aa)*4.4, py = Math.sin(aa)*4.4; s ? ctx.lineTo(px,py) : ctx.moveTo(px,py); }
      ctx.closePath(); ctx.fill();
      ctx.strokeStyle = '#9a40e8'; ctx.lineWidth = 1.4; ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#e8d0ff'; ctx.beginPath(); ctx.arc(0, 0, 1.5, 0, Math.PI*2); ctx.fill();
    } else if (style === 'ricochet') {
      // teal energy bolt with a bright core — reads as a bouncy round
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.shadowColor = '#3ad6c0'; ctx.shadowBlur = 7;
      ctx.fillStyle = 'rgba(20,70,64,0.9)'; ctx.fillRect(-9, -1.8, 18, 3.6);
      ctx.fillStyle = '#3ad6c0'; ctx.fillRect(-9, -1, 18, 2);
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#e8fff8'; ctx.fillRect(4, -0.7, 5, 1.4);
    } else if (style === 'nade2') {
      // Cluster round — blue-tech canister, faceted, faint spark
      ctx.translate(a.x, a.y);
      ctx.rotate((Date.now() / 100) % (Math.PI * 2));
      ctx.fillStyle = '#12222c';
      ctx.beginPath(); ctx.arc(0, 0, 4.2, 0, Math.PI*2); ctx.fill();
      ctx.strokeStyle = '#2a4a58'; ctx.lineWidth = 0.8; ctx.stroke();
      ctx.fillStyle = '#40b0e0'; ctx.fillRect(-4.2, -0.7, 8.4, 1.4);
      ctx.shadowColor = '#40b0e0'; ctx.shadowBlur = 5;
      ctx.fillStyle = '#a0e0ff'; ctx.beginPath(); ctx.arc(0, -4.4, 1.2, 0, Math.PI*2); ctx.fill();
      ctx.shadowBlur = 0;
    } else if (style === 'nade') {
      // Grenade — dark tumbling shell with a red-hot fuse glow
      ctx.translate(a.x, a.y);
      ctx.rotate((Date.now() / 120) % (Math.PI * 2));
      ctx.fillStyle = '#1a1a1e';
      ctx.beginPath(); ctx.arc(0, 0, 4.2, 0, Math.PI*2); ctx.fill();
      ctx.strokeStyle = '#2e2e34'; ctx.lineWidth = 0.8; ctx.stroke();
      ctx.fillStyle = '#3a3a40'; ctx.fillRect(-4.2, -0.6, 8.4, 1.2);   // seam
      ctx.shadowColor = '#ff6020'; ctx.shadowBlur = 6;
      ctx.fillStyle = '#ff7a30'; ctx.beginPath(); ctx.arc(0, -4.4, 1.3, 0, Math.PI*2); ctx.fill(); // fuse spark
      ctx.shadowBlur = 0;
    } else if (style === 'laser') {
      // Laser — long, dark, menacing bolt with a hot core (easier to land, reads as a lance)
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      ctx.shadowColor = '#6a0a18'; ctx.shadowBlur = 6;
      ctx.fillStyle = 'rgba(30,4,9,0.95)';
      ctx.fillRect(-16, -2.1, 32, 4.2);          // long near-black velvet bolt
      ctx.fillStyle = 'rgba(112,12,28,0.92)';
      ctx.fillRect(-16, -1.1, 32, 2.2);          // deep velvet red
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#d84858';
      ctx.fillRect(-16, -0.5, 32, 1.0);          // smoldering core
    } else if (style === 'sharp') {
      // Rifle — sharp pointed bullet with trail
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      ctx.fillStyle = 'rgba(208,208,208,0.4)';
      ctx.fillRect(-10, -0.5, 6, 1);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(-4, -1.5); ctx.lineTo(3, 0); ctx.lineTo(-4, 1.5);
      ctx.closePath(); ctx.fill();
    } else if (style === 'tracer') {
      // SMG — small with subtle trail
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      ctx.fillStyle = 'rgba(184,184,184,0.35)';
      ctx.fillRect(-6, -0.5, 4, 1);
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(0, 0, 2.5, 0, Math.PI*2); ctx.fill();
    } else if (style === 'breach') {
      // Breacher — short red-hot slug with a fading ember trail
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.fillStyle = 'rgba(224,80,58,0.25)'; ctx.fillRect(-10, -1.5, 8, 3);   // ember trail
      ctx.shadowColor = '#e0503a'; ctx.shadowBlur = 6;
      ctx.fillStyle = '#3a1410'; ctx.fillRect(-3, -2.4, 8, 4.8);               // slug body
      ctx.fillStyle = '#e0503a'; ctx.fillRect(-1, -1.6, 6, 3.2);              // hot core
      ctx.fillStyle = '#ffd0b0'; ctx.fillRect(2, -0.8, 3, 1.6);              // white-hot tip
      ctx.shadowBlur = 0;
    } else if (style === 'pellet') {
      // Shotgun — small dark pellet
      ctx.fillStyle = '#1a1a1a';
      ctx.beginPath(); ctx.arc(a.x, a.y, 3, 0, Math.PI*2); ctx.fill();
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(a.x, a.y, 2, 0, Math.PI*2); ctx.fill();
    } else if (style === 'sidearm2') {
      // Sidearm II — a heavy, daunting slug: sharp near-black head, red-hot core, ember tail
      const ang = Math.atan2(b.vy || 0, b.vx || 1);
      ctx.translate(a.x, a.y); ctx.rotate(ang);
      ctx.fillStyle = 'rgba(224,58,48,0.4)'; ctx.fillRect(-11, -1.0, 8, 2.0);            // ember tail
      ctx.shadowColor = '#e03a30'; ctx.shadowBlur = 8;
      ctx.fillStyle = '#0c0c10';                                                          // sharp dark head
      ctx.beginPath(); ctx.moveTo(7, 0); ctx.lineTo(-3, -3.0); ctx.lineTo(-5, 0); ctx.lineTo(-3, 3.0); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#e03a30';                                                          // red-hot core
      ctx.beginPath(); ctx.moveTo(4.5, 0); ctx.lineTo(-2, -1.5); ctx.lineTo(-3, 0); ctx.lineTo(-2, 1.5); ctx.closePath(); ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#ffd0c4'; ctx.fillRect(1.5, -0.55, 3.5, 1.1);                       // white-hot tip
    } else {
      // standard — pistol round
      ctx.fillStyle = '#1a1a1a';
      ctx.beginPath(); ctx.arc(a.x, a.y, C.BULLET_RADIUS + 0.5, 0, Math.PI*2); ctx.fill();
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(a.x, a.y, C.BULLET_RADIUS - 0.5, 0, Math.PI*2); ctx.fill();
    }
    ctx.restore();
  }
}
function _drawEffects(dt) {
  for (let i = effects.length-1; i >= 0; i--) {
    const e = effects[i]; e.t -= dt;
    if (e.t <= 0) { effects.splice(i,1); continue; }
    const a = worldToScreen(e.x, e.y);
    const k = 1 - e.t / e.tMax;               // 0→1 progress
    if (e.type === 'boom') {
      // expanding shock ring + hot flash core
      const rr = e.r * (0.3 + k * 0.9);
      ctx.globalAlpha = Math.max(0, e.t / e.tMax);
      ctx.shadowColor = '#ff6020'; ctx.shadowBlur = 14;
      ctx.strokeStyle = '#ff8030'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(a.x, a.y, rr, 0, Math.PI*2); ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.globalAlpha = Math.max(0, (e.t / e.tMax) * 0.7);
      const fl = ctx.createRadialGradient(a.x, a.y, 0, a.x, a.y, rr*0.8);
      fl.addColorStop(0, 'rgba(255,230,180,0.9)'); fl.addColorStop(0.5, 'rgba(255,110,40,0.5)'); fl.addColorStop(1, 'rgba(224,58,48,0)');
      ctx.fillStyle = fl; ctx.beginPath(); ctx.arc(a.x, a.y, rr*0.8, 0, Math.PI*2); ctx.fill();
      ctx.globalAlpha = 1;
      continue;
    }
    if (e.type === 'shield') {
      const rr = e.r * (0.5 + k * 0.7);
      ctx.globalAlpha = Math.max(0, e.t / e.tMax);
      ctx.shadowColor = e.color; ctx.shadowBlur = 10;
      ctx.strokeStyle = e.color; ctx.lineWidth = 2;
      ctx.beginPath();
      for (let s = 0; s < 6; s++) { const ang = s * Math.PI/3; const px = a.x + Math.cos(ang)*rr, py = a.y + Math.sin(ang)*rr; s ? ctx.lineTo(px,py) : ctx.moveTo(px,py); }
      ctx.closePath(); ctx.stroke();
      ctx.shadowBlur = 0; ctx.globalAlpha = 1;
      continue;
    }
    if (e.type === 'heal') {
      ctx.globalAlpha = Math.max(0, e.t / e.tMax);
      ctx.fillStyle = e.color; ctx.font = 'bold 9px Courier New'; ctx.textAlign = 'center';
      ctx.fillText('+' + (e.amount || ''), a.x, a.y - k * 12);
      ctx.textAlign = 'left'; ctx.globalAlpha = 1;
      continue;
    }
    ctx.globalAlpha = Math.max(0, e.t / e.tMax);
    ctx.fillStyle = e.color || '#ff8040';
    ctx.beginPath(); ctx.arc(a.x, a.y, (e.r || 8) * (1 + k*0.6), 0, Math.PI*2); ctx.fill();
    ctx.globalAlpha = 1;
  }
}
// Melee needs no flying-weapon animation — the blade is already in the player's hand. We
// just tick the swing list (used for timing) and draw a brief, faint contact flash.
function _drawSwings(dt) {
  for (let i = swings.length - 1; i >= 0; i--) {
    const s = swings[i];
    s.t -= dt;
    if (s.t <= 0) { swings.splice(i, 1); continue; }
    const k = s.t / s.tMax;
    if (k < 0.55) continue;                       // only the first instant registers
    const a = worldToScreen(s.x, s.y);
    ctx.save();
    ctx.globalAlpha = (k - 0.55) * 1.4;
    ctx.translate(a.x, a.y); ctx.rotate(s.angle);
    ctx.strokeStyle = s.weapon === 'saber' ? '#e03030' : '#d8d8e0';
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.arc(0, 0, s.range * 0.85, -0.35, 0.35); ctx.stroke();
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}
function _drawFloats(dt) {
  for (let i = floats.length-1; i >= 0; i--) {
    const f = floats[i]; f.t -= dt; f.y -= 30 * dt;
    if (f.t <= 0) { floats.splice(i,1); continue; }
    const a = worldToScreen(f.x, f.y);
    ctx.save();
    ctx.globalAlpha = f.t;
    ctx.fillStyle = f.color || '#fff'; ctx.font = 'bold 11px Courier New'; ctx.textAlign = 'center';
    ctx.fillText(f.text, a.x, a.y);
    ctx.restore();
  }
}
function _drawCursor() {
  if (!mouse.x && !mouse.y) return;
  ctx.strokeStyle = '#ffe06080'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(mouse.x-8, mouse.y); ctx.lineTo(mouse.x+8, mouse.y);
  ctx.moveTo(mouse.x, mouse.y-8); ctx.lineTo(mouse.x, mouse.y+8); ctx.stroke();
}

// ─── Event handlers ────────────────────────────────────────
function _onHit({targetId, damage, bx, by, weapon}) {
  effects.push({x:bx, y:by, t:0.3, tMax:0.3, r:8, color:'#ff8040'});
  floats.push({x:bx, y:by, t:1, text:'-'+damage, color: targetId === myId ? '#ff6060' : '#ffd040'});
}
function _onSwing({x, y, angle, range, ownerId, weapon}) {
  const dur = weapon === 'saber' ? 0.22 : 0.20;
  swings.push({x, y, angle, range, weapon, t:dur, tMax:dur});
}
function _onPkKill({killerName, victimName, victimId, vault}) {
  _pkFeed(`☠ ${killerName} killed ${victimName}`, vault);
  // If the local player is the victim, show a small "got owned" banner at top of screen
  if (victimId === myId || victimName === myName) {
    _showOwnedBanner(killerName);
  }
}
function _showOwnedBanner(killerName) {
  let b = document.getElementById('owned-banner');
  if (!b) {
    b = document.createElement('div');
    b.id = 'owned-banner';
    b.style.cssText = 'position:fixed;top:44px;left:50%;transform:translateX(-50%);z-index:60;font:8px "Courier New";letter-spacing:.18em;color:#8a8f98;background:rgba(8,8,11,.8);border-left:2px solid #e03a30;padding:4px 10px;pointer-events:none';
    document.body.appendChild(b);
  }
  b.textContent = `OWNED BY ${killerName.toUpperCase()}`;
  b.style.opacity = '1';
  clearTimeout(b._t);
  b._t = setTimeout(() => { b.style.transition = 'opacity 0.6s'; b.style.opacity = '0'; }, 2600);
}
function _pkFeed(text, vault) {
  const el = document.createElement('div'); el.className = 'pkf' + (vault ? ' vault' : ''); el.textContent = text;
  const feed = document.getElementById('pk-feed');
  feed.appendChild(el);
  while (feed.children.length > 6) feed.firstChild.remove();
  setTimeout(() => { el.style.opacity = 0; setTimeout(() => el.remove(), 500); }, 4000);
}
// A small cue in the killfeed — for state changes that used to slam a bar across the screen.
// `tone`: 'info' | 'warn' | 'good' | 'alert'
function _cue(text, tone) {
  const el = document.createElement('div');
  el.className = 'pkf';
  const col = tone === 'alert' ? '#e03a30' : tone === 'good' ? '#7ae05a' : tone === 'warn' ? '#e0a040' : '#8a8f98';
  el.style.cssText = `border-left:2px solid ${col};color:${col};padding-left:6px;opacity:.95`;
  el.textContent = text;
  const feed = document.getElementById('pk-feed');
  feed.appendChild(el);
  while (feed.children.length > 6) feed.firstChild.remove();
  setTimeout(() => { el.style.transition = 'opacity .5s'; el.style.opacity = 0; setTimeout(() => el.remove(), 500); }, 3800);
}
function _elog(text) {
  const el = document.createElement('div'); el.className = 'el'; el.textContent = '· ' + text;
  document.getElementById('elog').appendChild(el);
  setTimeout(() => { el.style.opacity = 0; setTimeout(() => el.remove(), 500); }, 4000);
}
function _miniChat(m) {
  if (m.fromId) return;
  const el = document.createElement('div'); el.className = 'mc';
  el.innerHTML = `<b style="color:${m.accentColor}">${m.name}</b>: ${m.text}`;
  const mc = document.getElementById('mini-chat'); mc.appendChild(el);
  while (mc.children.length > 4) mc.firstChild.remove();
  // Open chat is ephemeral — clears fast (~6s). DMs live in their own panel and linger longer.
  const isDm = !!(m.pm || m.to);
  const ttl = isDm ? 30000 : 6000;
  setTimeout(() => { el.style.transition = 'opacity .6s'; el.style.opacity = 0; setTimeout(() => el.remove(), 600); }, ttl);
}

// ─── Chat ─────────────────────────────────────────────────
function _renderChat() {
  const el = document.getElementById('chat-log'); el.innerHTML = '';
  for (const m of chatLog) {
    const d = document.createElement('div'); d.className = 'chat-line';
    d.innerHTML = `<span class="cn" style="color:${m.accentColor||'#aab'}">${m.name}</span>: ${m.text}`;
    el.appendChild(d);
  }
  el.scrollTop = el.scrollHeight;
}
function toggleChat() { const d = document.getElementById('chat-drawer'); const open = d.classList.toggle('open'); if (open) { const i = document.getElementById('chat-inp'); if (i) setTimeout(() => i.focus(), 0); } }
window.toggleChat = toggleChat;
function _amInSparFight() {
  const me = snapshot.players.find(p => p.id === myId);
  return me && me.role === 'fighter' && me.matchKey;
}
function sendChat() {
  if (_amInSparFight()) { _elog('chat disabled in spar'); return; }
  const i = document.getElementById('chat-inp'); const t = i.value.trim();
  if (t) socket.emit('chat', {text:t});
  i.value = '';
}
function sendQuickChat() {
  if (_amInSparFight()) { _elog('chat disabled in spar'); return; }
  const i = document.getElementById('qc-input'); const t = i.value.trim();
  if (t) socket.emit('chat', {text:t});
  i.value = ''; document.getElementById('quick-chat').style.display = 'none';
}
window.sendChat = sendChat; window.sendQuickChat = sendQuickChat;

document.getElementById('chat-inp').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });
document.getElementById('qc-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') sendQuickChat();
  else if (e.key === 'Escape') document.getElementById('quick-chat').style.display = 'none';
});

// ─── Guide panel ──────────────────────────────────────────
// Top-right quick actions — collapsible; toggle sits next to the gun button.
function toggleHudCtrl() { document.getElementById('hud-ctrl')?.classList.toggle('collapsed'); }
// Top-center settings menu — collapsed by default, subtle.
function toggleHudSettings() { document.getElementById('hud-settings')?.classList.toggle('collapsed'); }
function _hudSens(dir) {
  MOUSE_SENSITIVITY = Math.max(0.4, Math.min(2.5, MOUSE_SENSITIVITY + dir * 0.1));
  try { localStorage.setItem('vz_sens', MOUSE_SENSITIVITY); } catch(e){}
  if (typeof _flashSensToast === 'function') _flashSensToast();
}
window.toggleHudCtrl = toggleHudCtrl;
window.toggleHudSettings = toggleHudSettings;
window._hudSens = _hudSens;
function toggleGuide() {
  const p = document.getElementById('guide-panel');
  p.style.display = p.style.display === 'block' ? 'none' : 'block';
  if (p.style.display === 'block') {
    const el = document.getElementById('guide-lines'); el.innerHTML = '';
    for (const line of C.GUIDE_LINES) {
      const d = document.createElement('div'); d.className = 'gp-line'; d.textContent = '› ' + line;
      el.appendChild(d);
    }
  }
}
window.toggleGuide = toggleGuide;

// ─── Profile ──────────────────────────────────────────────
let profileTargetId = null;
function openProfile(playerId) {
  if (_amInSparFight()) return;
  profileTargetId = playerId;
  const p = snapshot.players.find(x => x.id === playerId); if (!p) return;
  document.getElementById('profile-panel').style.display = 'block';
  setTimeout(() => { document.addEventListener('mousedown', _profileOutside, true); document.addEventListener('touchstart', _profileOutside, true); }, 0);
  _refreshProfile(p);
  document.getElementById('pp-dm-btn').style.display = (playerId !== myId) ? 'block' : 'none';
  document.getElementById('pp-dm-btn').onclick = () => { toggleDM(); _openDmThread(playerId, p.name); };
  const isMe = playerId === myId;
  document.getElementById('pp-bio-edit').style.display = isMe ? 'block' : 'none';
  document.getElementById('pp-customize').style.display = isMe ? 'block' : 'none';
  if (isMe) _buildCustomizeSwatches(p);
}
function _buildColorSwatches(p) {
  const rows = [
    ['pp-sw-skin',   C.HEAD_COLORS,   'skinColor', p.skinColor || '#d8b48c'],
    ['pp-sw-hair',   C.HAIR_COLORS,   'hairColor', p.hairColor || '#141418'],
    ['pp-sw-lapel',  C.LAPEL_COLORS,  'lapelColor', p.lapelColor || '#8a8a90'],
    ['pp-sw-body',   C.BODY_COLORS,   'bodyColor', p.bodyColor || '#26262c'],
    ['pp-sw-accent', C.ACCENT_COLORS, 'accentColor', p.accentColor || '#e03a30'],
  ];
  for (const [elId, palette, key, current] of rows) {
    const row = document.getElementById(elId); if (!row) continue;
    row.innerHTML = '';
    for (const col of palette) {
      const sel = col.toLowerCase() === String(current).toLowerCase();
      const sw = document.createElement('div');
      sw.style.cssText = `width:26px;height:26px;border-radius:3px;background:${col};cursor:pointer;border:2px solid ${sel?'#e03a30':'rgba(255,255,255,0.12)'};box-shadow:${sel?'0 0 5px rgba(224,58,48,.6)':'none'};touch-action:manipulation;-webkit-tap-highlight-color:transparent`;
      sw.onpointerdown = (e) => {
        e.preventDefault(); e.stopPropagation();
        socket.emit('updateAppearance', {[key]: col});
        _saveLook({[key]: col});
        _applyLookLocal({[key]: col});
        const me = snapshot.players.find(pp => pp.id === myId);
        if (me) { _buildColorSwatches(me); _refreshProfile(me); }
      };
      row.appendChild(sw);
    }
  }
}
function _buildCustomizeSwatches(p) {
  _buildColorSwatches(p);
  // Body + head silhouette pickers
  const typeRow = (containerId, list, current, key) => {
    const el = document.getElementById(containerId);
    if (!el) return;
    el.innerHTML = '';
    for (const t of list) {
      const isEq = current === t.id;
      const b = document.createElement('div');
      b.style.cssText = `padding:4px 7px;background:rgba(14,14,18,.9);border:1.5px solid ${isEq?'#e03a30':'#3a3a44'};border-radius:2px;font:bold 7px 'Courier New';color:${isEq?'#fff':'#c8c8d0'};cursor:pointer;letter-spacing:.06em;touch-action:manipulation`;
      b.textContent = t.label;
      b.onpointerdown = (e) => {
        e.preventDefault(); e.stopPropagation();
        socket.emit('updateAppearance', {[key]: t.id});
        _saveLook({[key]: t.id});
        _applyLookLocal({[key]: t.id});
        const meSnap = snapshot.players.find(pp => pp.id === myId);
        if (meSnap) { _buildCustomizeSwatches(meSnap); _refreshProfile(meSnap); }
      };
      el.appendChild(b);
    }
  };
  const _bodyList = (C.BODY_TYPES || []).filter(t => !t.locked || (p.unlockedGriffith && t.id === 'griffith_m'));
  typeRow('pp-body-types', _bodyList, p.bodyType || 'lean_m', 'bodyType');
  typeRow('pp-head-types', C.HEAD_TYPES || [], p.headType || 'sharp_m', 'headType');
  typeRow('pp-hair-styles', C.HAIR_STYLES || [], p.hairStyle || 'crop', 'hairStyle');
  const oc = document.getElementById('pp-gear-swatches') || document.getElementById('pp-outfit-swatches');
  if (!oc) return;
  oc.innerHTML = '';
  const wins = p.wins || 0;
  const owned = _ownedCache || [];
  for (const g of C.GEAR_LADDER) {
    // availability: none, win-threshold met, or shop hat owned
    let unlocked = false, lockLabel = '';
    if (g.id === 'none') unlocked = true;
    else if (g.wins !== undefined) { unlocked = wins >= g.wins; lockLabel = g.wins + 'W'; }
    else if (g.shopItem) { unlocked = owned.includes(g.shopItem); lockLabel = 'SHOP'; }
    const isEq = (p.gear || 'none') === g.id;
    const btn = document.createElement('div');
    btn.style.cssText = `padding:4px 8px;background:rgba(14,14,18,.9);border:1.5px solid ${isEq?'#e03a30':unlocked?'#3a3a44':'#1e1e24'};border-radius:3px;font:bold 8px 'Courier New';color:${isEq?'#fff':unlocked?'#c8c8d0':'#4a4a52'};cursor:${unlocked?'pointer':'default'};letter-spacing:.08em;touch-action:manipulation;-webkit-tap-highlight-color:transparent`;
    btn.textContent = unlocked ? g.label : `${g.label} · ${lockLabel}`;
    if (unlocked) btn.onpointerdown = (e) => {
      e.preventDefault(); e.stopPropagation();
      socket.emit('updateAppearance', {gear:g.id});
      _saveLook({gear:g.id});
      _applyLookLocal({gear:g.id});
      const meSnap = snapshot.players.find(pp => pp.id === myId);
      if (meSnap) { _buildCustomizeSwatches(meSnap); _refreshProfile(meSnap); }
    };
    oc.appendChild(btn);
  }
}
function _profileOutside(e) {
  const panel = document.getElementById('profile-panel');
  if (!panel || panel.style.display === 'none') { closeProfile(); return; }
  // clicks inside the profile (or an open DM thread) keep it open; anything else closes it
  if (e.target.closest && (e.target.closest('#profile-panel') || e.target.closest('#dm-panel') || e.target.closest('#dm-thread'))) return;
  closeProfile();
}
function closeProfile() {
  document.getElementById('profile-panel').style.display = 'none'; profileTargetId = null;
  document.removeEventListener('mousedown', _profileOutside, true); document.removeEventListener('touchstart', _profileOutside, true);
}
window.closeProfile = closeProfile; window.openProfile = openProfile;
window._toggleAppearance = function () {
  const body = document.getElementById('pp-app-body'), chev = document.getElementById('pp-app-chev');
  if (!body) return;
  const hidden = body.style.display === 'none';
  body.style.display = hidden ? 'block' : 'none';
  if (chev) chev.textContent = hidden ? '▾' : '▸';
};
window.openMyProfile = () => openProfile(myId);   // inline onclick handlers can't see module-scoped myId

function _refreshProfile(p) {
  document.getElementById('pp-name').textContent = p.name;
  document.getElementById('pp-wins').textContent = p.wins;
  document.getElementById('pp-losses').textContent = p.losses;
  document.getElementById('pp-pkkills').textContent = p.pkKills;
  { const pe = document.getElementById('pp-pool'); if (pe) pe.textContent = (p.poolWins || 0) + '–' + (p.poolLosses || 0); }
  { const ce = document.getElementById('pp-chess'); if (ce) ce.textContent = (p.chessWins || 0) + '–' + (p.chessLosses || 0); }
  document.getElementById('pp-streak').textContent = p.streak;
  document.getElementById('pp-coins').textContent = p.coins;
  document.getElementById('pp-squad').textContent = p.squadName || '—';
  const m = Math.floor(p.onlineTime / 60), s = p.onlineTime % 60;
  document.getElementById('pp-online').textContent = `${m}m ${s}s`;
  document.getElementById('pp-bio').textContent = p.bio || '— no bio —';
  if (p.id === myId) document.getElementById('pp-bio-edit').value = p.bio || '';
  // Live avatar preview — uses the SAME renderers as the in-game character so every
  // gear piece, build, face and color shows exactly as it will look in the world.
  const cv = document.getElementById('pp-canvas');
  const c = cv.getContext('2d');
  c.clearRect(0, 0, cv.width, cv.height);
  c.save();
  c.translate(cv.width / 2, cv.height * 0.62);
  c.scale(1.5, 1.5);
  const BT = (C.BODY_TYPES || []).find(t => t.id === p.bodyType) || (C.BODY_TYPES || [])[0];
  const HT = (C.HEAD_TYPES || []).find(t => t.id === p.headType) || (C.HEAD_TYPES || [])[0];
  const SH = BT.shoulder, WA = BT.waist, TH = 14 * BT.height;
  const hy = -13 * BT.height;
  const RED = p.accentColor || '#e03a30';
  // torso (build-aware)
  c.fillStyle = p.bodyColor || '#26262c';
  c.beginPath();
  c.moveTo(-SH, -3); c.lineTo(SH, -3);
  if (BT.fem) {
    const HIP = BT.hip || WA + 1.2, wy = -3 + TH * 0.58, by = -3 + TH;
    c.quadraticCurveTo(SH - 0.2, wy - 5, WA, wy);
    c.quadraticCurveTo(HIP - 0.5, by - 3, HIP, by);
    c.lineTo(-HIP, by);
    c.quadraticCurveTo(-HIP + 0.5, by - 3, -WA, wy);
    c.quadraticCurveTo(-SH + 0.2, wy - 5, -SH, -3);
  } else { c.lineTo(WA, -3 + TH); c.lineTo(-WA, -3 + TH); }
  c.closePath(); c.fill();
  c.fillStyle = p.lapelColor || '#8a8a90'; c.fillRect(-0.6, -3, 1.2, TH);   // lapel stripe
  c.fillStyle = RED; c.fillRect(-(WA - 1), -1, 2.4, 4.5);
  c.fillStyle = '#34343d'; c.fillRect(-SH, -3, 3, 5); c.fillRect(SH - 3, -3, 3, 5);
  // head (face-aware)
  const HW = HT.width, HJ = HT.jaw, HC = HT.chin;
  if (BT.hair === 'long' && p.gear !== 'helmet' && p.gear !== 'riot' && p.gear !== 'nvg') {
    c.fillStyle = p.hairColor || '#141418';
    c.beginPath();
    c.moveTo(-HW - 1.2, hy - 4.6);
    c.quadraticCurveTo(-HW - 3.4, hy + 2, -SH - 0.8, 1);
    c.quadraticCurveTo(-SH * 0.5, 5, 0, 4.5);
    c.quadraticCurveTo(SH * 0.5, 5, SH + 0.8, 1);
    c.quadraticCurveTo(HW + 3.4, hy + 2, HW + 1.2, hy - 4.6);
    c.quadraticCurveTo(0, hy - 7.4, -HW - 1.2, hy - 4.6);
    c.closePath(); c.fill();
  }
  c.fillStyle = p.skinColor || '#d8b48c';
  c.beginPath();
  c.moveTo(-HW, hy - 4); c.lineTo(HW, hy - 4); c.lineTo(HJ, hy + 2);
  if (HT.soft > 0) {
    c.quadraticCurveTo(HJ * 0.7, hy + HC - 0.6, 0, hy + HC);
    c.quadraticCurveTo(-HJ * 0.7, hy + HC - 0.6, -HJ, hy + 2);
  } else { c.lineTo(1.6, hy + HC); c.lineTo(-1.6, hy + HC); c.lineTo(-HJ, hy + 2); }
  c.closePath(); c.fill();
  if (p.gear !== 'skimask' && p.gear !== 'sheisty' && p.gear !== 'dark_shiesty') {
    c.fillStyle = p.hairColor || '#141418';
    c.fillRect(-HW - 0.2, hy - 4.6, HW * 2 + 0.4, 1.6);
  }
  // the real gear renderer
  _drawGear(c, 0, hy, p.gear, RED);
  c.restore();
}
// The profile refreshes on every snapshot (30x/sec). Rebuilding the swatch DOM that often
// destroyed the element mid-click (mousedown on one node, mouseup on its replacement), so
// clicks never registered. Now the canvas repaints freely but the swatches are only rebuilt
// when the look actually changed.
let _lastLookKey = null;
function _lookKey(p) {
  return [p.skinColor, p.hairColor, p.lapelColor, p.hairStyle, p.bodyColor, p.accentColor, p.gear, p.bodyType, p.headType, p.wins, (_ownedCache||[]).length].join('|');
}
function _refreshProfileIfMine(me) {
  if (profileTargetId !== myId) { _lastLookKey = null; return; }
  _refreshProfile(me);
  const key = _lookKey(me);
  if (key !== _lastLookKey) { _lastLookKey = key; _buildCustomizeSwatches(me); }
}
document.getElementById('pp-bio-edit').addEventListener('blur', e => {
  socket.emit('updateBio', {bio: e.target.value});
});

// ─── DM ───────────────────────────────────────────────────
function toggleDM() {
  const p = document.getElementById('dm-panel');
  p.style.display = p.style.display === 'flex' ? 'none' : 'flex';
  if (p.style.display === 'flex') {
    document.getElementById('dm-ico').classList.remove('alert');
    document.getElementById('m-dm')?.classList.remove('alert');
    _renderDmTabs();
  }
}
window.toggleDM = toggleDM;
function _openDmThread(otherId, otherName) {
  dmActiveTid = otherId;
  if (!dmThreads[otherId]) dmThreads[otherId] = {name:otherName, msgs:[], unread:false};
  dmThreads[otherId].unread = false;
  _renderDmTabs(); _renderDmThread();
}
function _renderDmTabs() {
  const el = document.getElementById('dm-tabs'); el.innerHTML = '';
  for (const tid in dmThreads) {
    const t = dmThreads[tid];
    const d = document.createElement('div'); d.className = 'dm-tab' + (tid === dmActiveTid ? ' active' : '');
    d.textContent = t.name; if (t.unread) d.innerHTML += '<span class="dmt-dot"></span>';
    d.onclick = () => { dmActiveTid = tid; t.unread = false; _renderDmTabs(); _renderDmThread(); };
    el.appendChild(d);
  }
}
function _renderDmThread() {
  const el = document.getElementById('dm-thread'); el.innerHTML = '';
  if (!dmActiveTid || !dmThreads[dmActiveTid]) { el.innerHTML = '<div class="dm-empty">Click a player to start a conversation.</div>'; return; }
  for (const m of dmThreads[dmActiveTid].msgs) {
    const d = document.createElement('div'); d.className = 'dm-msg ' + (m.fromId === myId ? 'mine' : 'theirs');
    d.textContent = m.text;
    el.appendChild(d);
  }
  el.scrollTop = el.scrollHeight;
}
function _onDM(m) {
  const otherId = m.fromId === myId ? m.toId : m.fromId;
  const otherName = m.fromId === myId ? m.toName : m.fromName;
  if (!dmThreads[otherId]) dmThreads[otherId] = {name:otherName, msgs:[], unread:false};
  dmThreads[otherId].msgs.push(m);
  const panelOpen = document.getElementById('dm-panel').style.display === 'flex';
  if (!panelOpen || dmActiveTid !== otherId) {
    if (m.fromId !== myId) {
      dmThreads[otherId].unread = true;
      document.getElementById('dm-ico').classList.add('alert');
      document.getElementById('m-dm')?.classList.add('alert');
    }
  }
  if (panelOpen) { _renderDmTabs(); if (dmActiveTid === otherId) _renderDmThread(); }
}
function sendDM() {
  if (!dmActiveTid) return;
  const i = document.getElementById('dm-input'); const t = i.value.trim();
  if (t) socket.emit('dm', {targetId:dmActiveTid, text:t});
  i.value = '';
}
window.sendDM = sendDM;
document.getElementById('dm-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendDM(); });

// ─── Shop ─────────────────────────────────────────────────
function toggleShop() {
  const p = document.getElementById('shop-panel');
  p.style.display = p.style.display === 'flex' ? 'none' : 'flex';
  if (p.style.display === 'flex') _renderShop();
}
window.toggleShop = toggleShop;
function setShopTab(tab) {
  myShopTab = tab;
  document.querySelectorAll('.shop-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  _renderShop();
}
window.setShopTab = setShopTab;
// Shop preview for a GUN: a small character actually holding the weapon.
function _drawGunThumb(cv, weaponId) {
  const g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  const wd = C.WEAPONS[weaponId] || C.WEAPONS.pistol;
  const col = wd.color || '#9a9aa8';
  g.save();
  g.translate(cv.width * 0.34, cv.height * 0.52);
  g.scale(1.55, 1.55);
  // body (side-on, facing right)
  g.fillStyle = '#26262c';
  g.beginPath(); g.moveTo(-6, -3); g.lineTo(6, -3); g.lineTo(4.5, 10); g.lineTo(-4.5, 10); g.closePath(); g.fill();
  g.fillStyle = '#e03a30'; g.fillRect(-4, -1, 2, 4);
  // head
  g.fillStyle = '#d8b48c';
  g.beginPath(); g.moveTo(-4, -13); g.lineTo(4, -13); g.lineTo(3.6, -8); g.lineTo(1.4, -4); g.lineTo(-1.4, -4); g.lineTo(-3.6, -8); g.closePath(); g.fill();
  g.fillStyle = '#141418'; g.fillRect(-4.2, -13.6, 8.4, 1.6);
  // arm + weapon barrel, sized/colored per weapon
  g.fillStyle = '#2a2a30'; g.fillRect(2, -1, 5, 2.6);
  g.fillStyle = '#16161a'; g.fillRect(6, -1.8, 5, 4);
  g.shadowColor = col; g.shadowBlur = 5;
  g.fillStyle = col;
  const len = wd.type === 'melee' ? 12 : 14;
  g.fillRect(10, -0.7, len, 1.6);
  if (wd.type === 'melee') g.fillRect(-6, -0.7, 6, 1.6);   // rear blade for saber-likes
  g.shadowBlur = 0;
  g.restore();
  // weapon name tag
  g.fillStyle = col; g.font = "bold 7px 'Courier New'"; g.textAlign = 'center';
  g.fillText((wd.name || weaponId).toUpperCase().slice(0, 12), cv.width / 2, cv.height - 4);
}
function _drawGearThumb(cv, gear) {
  const g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  g.save();
  g.translate(cv.width / 2, cv.height * 0.60);
  g.scale(2.15, 2.15);
  const headY = 0;
  // shoulders hint
  g.fillStyle = '#26262c'; g.fillRect(-6.5, headY + 6.6, 13, 4);
  g.fillStyle = '#e03a30'; g.fillRect(-4.5, headY + 7, 1.6, 3);
  // head
  g.fillStyle = '#d8b48c'; g.beginPath();
  g.moveTo(-4.5, headY - 4); g.lineTo(4.5, headY - 4); g.lineTo(4, headY + 2);
  g.lineTo(1.6, headY + 6.6); g.lineTo(-1.6, headY + 6.6); g.lineTo(-4, headY + 2); g.closePath(); g.fill();
  if (gear !== 'skimask' && gear !== 'sheisty') { g.fillStyle = '#141418'; g.fillRect(-4.7, headY - 4.6, 9.4, 1.6); }
  _drawGear(g, 0, headY, gear, '#e03a30');
  g.restore();
}

// ── Coin earning guide (shown once at start, and foldable under the shop) ──
function _earnRows() {
  const E = C.ECONOMY;
  return [
    ['Showdown win',   E.SHOWDOWN_WIN],
    ['Spar win',       E.SPAR_WIN],
    ['PK / vault kill',E.PK_KILL],
    ['Killzone kill',  E.KILLZONE_KILL],
    ['Vault damage',   E.VAULT_DAMAGE_REWARD_PER_HP + ' / hp'],
    ['Own the vault',  E.VAULT_OWN_COIN_PER_MIN + ' / min'],
    ['Bar job',        E.JOB_DRINK_REWARD],
  ];
}
function _earnHTML() {
  return _earnRows().map(([k, v]) =>
    `<div style="display:flex;justify-content:space-between;font:9px 'Courier New';color:#8a8f98;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.045)">
       <span>${k}</span><span style="color:#e0a040;font-weight:600">⌬ ${v}</span></div>`).join('');
}
function _initEarnUI() {
  const body = document.getElementById('earn-body');
  const tog = document.getElementById('earn-toggle');
  if (body && tog && !tog._wired) {
    tog._wired = true;
    body.innerHTML = _earnHTML();
    tog.onpointerdown = () => {
      const open = body.style.display !== 'none';
      body.style.display = open ? 'none' : 'block';
      document.getElementById('earn-caret').textContent = open ? '▸' : '▾';
    };
  }
}
// Both info panels open ONLY by walking up to their node and interacting (like the tour).
function _openEarnPanel() {
  const intro = document.getElementById('earn-intro');
  if (!intro) return;
  document.getElementById('earn-intro-title').textContent = '⌬ MAKING COINS';
  document.getElementById('earn-intro-sub').textContent = 'Coins buy hats and special guns. Nothing pay-to-win.';
  document.getElementById('earn-intro-body').innerHTML = _earnHTML();
  intro.style.display = 'flex';
}
function _gunHTML() {
  const rows = [
    ['Peter Thiel', 'one slow, precise, lethal round'],
    ['Zuckerberg',  'firehose of tiny rounds — volume over aim'],
    ['Ricochet',    'bounces off the first wall it hits'],
    ['Sentinel',    'shoulder turret fires on its own while you shoot'],
    ['Siphon',      'shoulder turret + a barrel that steals ammo back'],
    ['Mirage',      'shoulder turret + weaving rounds that drain HP on hit'],
    ['Surge',       'landing hits ramps your move speed — stay on target'],
    ['Vampire',     'hits restore a little health'],
    ['Aegis',       'blocks every 3rd bullet that hits you'],
    ['Cryo',        'slows whoever you hit'],
    ['Scrambler',   'briefly reverses their movement'],
    ['Magnet',      'rounds curve toward enemies'],
    ['Boomerang',   'the round returns and can hit twice'],
    ['Tempo',       'hits ramp fire rate — a miss resets it'],
    ['Havoc',       'hits harder the lower your health'],
    ['Leech',       'hits steal ammo back'],
  ];
  return rows.map(([n, d]) => {
    const w = Object.values(C.WEAPONS).find(x => x.name === n);
    const col = w ? w.color : '#8a8f98';
    return `<div style="display:flex;justify-content:space-between;gap:10px;font:9px 'Courier New';color:#8a8f98;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.045)">
      <span style="color:${col};font-weight:600;white-space:nowrap">${n}</span><span style="text-align:right">${d}</span></div>`;
  }).join('');
}
function _openGunPanel() {
  const intro = document.getElementById('earn-intro');
  if (!intro) return;
  document.getElementById('earn-intro-title').textContent = '⌖ THE ARSENAL';
  document.getElementById('earn-intro-sub').textContent = 'Every gun is a sidegrade. Pick a role, not a tier.';
  document.getElementById('earn-intro-body').innerHTML = _gunHTML();
  intro.style.display = 'flex';
}
window._openEarnPanel = _openEarnPanel; window._openGunPanel = _openGunPanel;
function _renderShop() {
  _initEarnUI();
  const me = snapshot.players.find(p => p.id === myId);
  document.getElementById('shop-coins').textContent = me?.coins || 0;
  const el = document.getElementById('shop-items'); el.innerHTML = '';
  const wantType = myShopTab === 'guns' ? 'gun' : 'hat';
  for (const id in C.SHOP_ITEMS) {
    const it = C.SHOP_ITEMS[id];
    if (it.type !== wantType) continue;
    const have = _ownedCache.includes(id);
    const guest = false;   // guests can shop with session coins now
    const isHat = it.type === 'hat';
    const equipped = isHat ? (me?.gear === it.gear) : (me?.weapon === it.weapon);
    const item = document.createElement('div'); item.className = 'shop-item';
    const icon = isHat ? '◍' : '▸';
    const swatch = isHat ? '#1a1a20' : (C.WEAPONS[it.weapon]?.color || '#9a9aa8');
    let label, cls = '';
    if (guest)         { label = 'SIGN UP'; }
    else if (equipped) { label = isHat ? 'UNEQUIP' : 'EQUIPPED'; cls = 'equipped'; }
    else if (have)     { label = 'EQUIP';  cls = 'owned'; }
    else               { label = '⌬ ' + it.price; }
    const iconHtml = isHat
      ? `<canvas class="icon gear-thumb" width="60" height="60" data-gear="${it.gear}"></canvas>`
      : `<canvas class="icon gun-thumb" width="60" height="60" data-weapon="${it.weapon}"></canvas>`;
    item.innerHTML = `
      ${iconHtml}
      <div class="name">${it.name}</div>
      <div class="price">${have ? (isHat ? 'HAT' : C.WEAPONS[it.weapon]?.name || 'GUN') : '⌬' + it.price}</div>
      <button class="${cls}" ${guest ? 'disabled' : ''}>${label}</button>`;
    item.querySelector('button').onclick = () => {
      if (guest) return;
      if (!have) { socket.emit('shopBuy', {itemId:id}); return; }
      if (isHat) {
        // toggle gear equip
        const g = equipped ? 'none' : it.gear;
        socket.emit('updateAppearance', {gear: g});
        _saveLook({gear: g});
        _applyLookLocal({gear: g});
        setTimeout(_renderShop, 60);
      } else {
        inp.weapon = it.weapon;   // select the owned special gun
        setTimeout(_renderShop, 120);
      }
    };
    el.appendChild(item);
  }
  // Paint the character previews — hats on a head, guns held by a body
  for (const cv of el.querySelectorAll('canvas.gear-thumb')) {
    try { _drawGearThumb(cv, cv.getAttribute('data-gear')); } catch (e) {}
  }
  for (const cv of el.querySelectorAll('canvas.gun-thumb')) {
    try { _drawGunThumb(cv, cv.getAttribute('data-weapon')); } catch (e) {}
  }
}
function _onShopResult(d) {
  if (d.ok) {
    _ownedCache = d.owned;
    _renderShop();
    _elog(`Purchased ${C.SHOP_ITEMS[d.itemId]?.name || 'item'}!`);
  } else {
    alert(d.msg || 'Purchase failed');
  }
}

// ─── Trade table ──────────────────────────────────────────
function openTrade() {
  if (isGuest) { alert('sign up to use trade tables'); return; }
  const p = document.getElementById('trade-panel');
  if (!p) return;
  // populate recipient dropdown from online players (excluding self & bots)
  const sel = document.getElementById('trade-target');
  sel.innerHTML = '';
  const others = (roomInfo.online || []).filter(o => o.id !== myId);
  if (!others.length) {
    const opt = document.createElement('option');
    opt.value = ''; opt.textContent = '— no other players online —';
    sel.appendChild(opt);
  } else {
    for (const o of others) {
      const opt = document.createElement('option');
      opt.value = o.id; opt.textContent = o.name + (o.squadName ? ' ◆ ' + o.squadName : '');
      sel.appendChild(opt);
    }
  }
  document.getElementById('trade-result').textContent = '';
  p.style.display = 'flex';
}
function closeTrade() {
  const p = document.getElementById('trade-panel');
  if (p) p.style.display = 'none';
}
function doTrade() {
  const targetId = document.getElementById('trade-target').value;
  const amount = parseInt(document.getElementById('trade-amount').value, 10);
  if (!targetId) { document.getElementById('trade-result').textContent = 'pick a recipient'; return; }
  if (!amount || amount < 1) { document.getElementById('trade-result').textContent = 'invalid amount'; return; }
  socket.emit('giftCoins', {targetId, amount});
}
function _onTradeResult(d) {
  const el = document.getElementById('trade-result');
  if (el) {
    el.style.color = d.ok ? '#90c0a0' : '#e08060';
    el.textContent = d.msg || (d.ok ? 'sent' : 'failed');
  }
  _elog((d.ok ? '✓ ' : '✗ ') + (d.msg || ''));
}
window.openTrade = openTrade;
window.closeTrade = closeTrade;
window.doTrade = doTrade;

// ─── Squad ────────────────────────────────────────────────
function toggleSquad() {
  const p = document.getElementById('squad-panel');
  p.style.display = p.style.display === 'flex' ? 'none' : 'flex';
  if (p.style.display === 'flex') {
    if (isGuest) {
      document.getElementById('squad-mine').innerHTML = '<div class="squad-section" style="font-size:9px;color:#8a90a0;text-align:center;padding:18px">Sign up to create or join a squad.</div>';
      document.getElementById('squad-list-wrap').innerHTML = '';
    } else socket.emit('squadList');
  }
}
window.toggleSquad = toggleSquad;
function _onSquadList({all, mySquad}) {
  mySquadCache = mySquad;
  const mine = document.getElementById('squad-mine');
  const list = document.getElementById('squad-list-wrap');
  if (mySquad) {
    const holdH = Math.floor(mySquad.vaultHoldSec / 3600);
    const holdM = Math.floor((mySquad.vaultHoldSec % 3600) / 60);
    const full = mySquad.members.length >= C.SQUAD.MAX_MEMBERS;
    // online players not already in this squad — invite candidates
    const memberNames = new Set(mySquad.members.map(m => m.name));
    const candidates = (snapshot.players || []).filter(p =>
      p.id !== myId && !p.isBot && !p.role?.includes("bot") && p.role !== "range-dummy" && !p.botMatch && !memberNames.has(p.name)
    ).slice(0, 12);
    mine.innerHTML = `
      <div class="squad-section">
        <div style="font-size:11px;color:#80c0ff;letter-spacing:.1em;margin-bottom:7px">◆ ${mySquad.name}</div>
        <div class="sq-row"><span>Members</span><span class="sq-val">${mySquad.members.length} / ${C.SQUAD.MAX_MEMBERS}</span></div>
        <div class="sq-row"><span>Vault Hold</span><span class="sq-val">${holdH}h ${holdM}m / 300h</span></div>
        <div class="sq-row"><span>Hat Unlocked</span><span class="sq-val">${mySquad.hatUnlocked ? 'YES ✦' : 'no'}</span></div>
        <div class="sq-list" style="margin-top:6px">
          ${mySquad.members.map(m => `<div class="sq-member"><span>${m.name}</span><span class="${m.online?'online':'offline'}">${m.online?'● online':'○ offline'}</span></div>`).join('')}
        </div>
        <div style="font-size:9px;color:#80b0d0;letter-spacing:.1em;margin:10px 0 5px">INVITE PLAYERS ${full?'(squad full)':''}</div>
        <div class="sq-list">
          ${full ? '' : (candidates.length === 0
            ? '<div style="font-size:8px;color:#5a6478;font-style:italic;padding:8px;text-align:center">no players nearby to invite</div>'
            : candidates.map(p => `<div class="sq-item"><span>${p.name}</span><button onclick="invitePlayer('${p.id}')">INVITE</button></div>`).join(''))}
        </div>
        <button style="margin-top:8px;width:100%;background:#2a1818;border:1px solid #6a2424;color:#e08080;font:8px 'Courier New';padding:6px;border-radius:2px;cursor:pointer" onclick="leaveSquad()">LEAVE SQUAD</button>
      </div>`;
    list.innerHTML = '';
  } else {
    mine.innerHTML = `
      <div class="squad-section">
        <div style="font-size:9px;color:#80b0d0;letter-spacing:.1em;margin-bottom:6px">CREATE SQUAD (200 ⌬)</div>
        <div class="sq-form">
          <input id="sq-name-input" type="text" maxlength="16" placeholder="Squad name…">
          <button onclick="createSquad()">CREATE</button>
        </div>
        <div style="font-size:8px;color:#7a8090;margin-top:8px;line-height:1.5">Squads are invite-only. Create your own, or have a squad owner invite you to theirs.</div>
      </div>`;
    list.innerHTML = `
      <div class="squad-section">
        <div style="font-size:9px;color:#80b0d0;letter-spacing:.1em;margin-bottom:8px">ACTIVE SQUADS</div>
        <div class="sq-list">
          ${all.length === 0 ? '<div style="font-size:8px;color:#5a6478;font-style:italic;padding:12px;text-align:center">No squads yet. Be the first.</div>' :
            all.map(s => `<div class="sq-item"><span>${s.name} (${s.memberCount}/10)${s.hatUnlocked?' ✦':''}</span></div>`).join('')}
        </div>
      </div>`;
  }
}
function createSquad() {
  const i = document.getElementById('sq-name-input'); const n = i.value.trim();
  if (n) socket.emit('squadCreate', {name:n});
}
function joinSquad(id) { socket.emit('squadJoin', {squadId:id}); }
function invitePlayer(targetId) { socket.emit('squadInvite', {targetId}); }
function leaveSquad() { if (confirm('Leave your squad?')) socket.emit('squadLeave'); }
window.createSquad = createSquad; window.joinSquad = joinSquad; window.leaveSquad = leaveSquad; window.invitePlayer = invitePlayer;
function _onSquadInvite(d) {
  // Clickable accept banner
  let el = document.getElementById('squad-invite-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'squad-invite-toast';
    el.style.cssText = 'position:fixed;top:60px;left:50%;transform:translateX(-50%);z-index:130;background:rgba(12,16,24,0.97);border:1px solid #80c0ff;border-radius:6px;padding:10px 14px;font:9px "Courier New";color:#cfe0f0;text-align:center;pointer-events:all;box-shadow:0 4px 20px rgba(0,0,0,0.6)';
    document.body.appendChild(el);
  }
  el.innerHTML = `<div style="margin-bottom:8px"><b style="color:#80c0ff">${d.fromName}</b> invited you to <b>${d.squadName}</b></div>
    <button id="sqi-yes" style="background:#16301c;border:1px solid #3a8a4a;color:#9fe0a8;font:8px 'Courier New';padding:5px 14px;border-radius:3px;cursor:pointer;margin-right:6px">JOIN</button>
    <button id="sqi-no" style="background:#2a1818;border:1px solid #6a2424;color:#e08080;font:8px 'Courier New';padding:5px 14px;border-radius:3px;cursor:pointer">DISMISS</button>`;
  el.style.display = 'block';
  document.getElementById('sqi-yes').onclick = () => { socket.emit('squadJoin', {squadId:d.squadId}); el.style.display='none'; };
  document.getElementById('sqi-no').onclick = () => { el.style.display='none'; };
  clearTimeout(el._t); el._t = setTimeout(() => { el.style.display='none'; }, 15000);
}
function _onSquadResult(d) {
  if (d.ok) socket.emit('squadList');
  else alert(d.msg || 'Squad action failed');
}

// ─── Job ──────────────────────────────────────────────────
function startJob() {
  document.getElementById('job-panel').style.display = 'flex';
  socket.emit('jobStart');
}
function closeJob() { document.getElementById('job-panel').style.display = 'none'; }
function endJob() { socket.emit('jobEnd'); closeJob(); }
function jobPour(color) { socket.emit('jobPour', {color}); }
window.startJob = startJob; window.closeJob = closeJob; window.endJob = endJob; window.jobPour = jobPour;
function _onJobResult(d) { if (!d.ok && d.msg) { alert(d.msg); closeJob(); } }
function _updateJobUI(me) {
  if (!me.onJob || !me.jobOrder) {
    const open = document.getElementById('job-panel').style.display === 'flex';
    if (open) closeJob();
    return;
  }
  document.getElementById('job-time').textContent = Math.ceil(me.jobOrder.timeLeft);
  document.getElementById('job-earned').textContent = me.jobOrder.coinsEarned || 0;
  const t = me.jobOrder.target, p = me.jobOrder.progress;
  const parts = [];
  for (const c of ['amber','blue','green','red']) {
    if ((t[c]||0) > 0) parts.push(`${p[c]||0}/${t[c]} ${c}`);
  }
  document.getElementById('job-order').textContent = 'Pour: ' + parts.join(', ');
}

// ─── Emote bar ────────────────────────────────────────────
function _buildEmoteBar() {
  const bar = document.getElementById('emote-bar'); bar.innerHTML = '';
  for (const e of C.EMOTES) {
    const b = document.createElement('div'); b.className = 'em-btn';
    b.textContent = e.text;
    b.onclick = () => { socket.emit('emote', {key:e.key}); bar.style.display = 'none'; };
    bar.appendChild(b);
  }
}
_buildEmoteBar();

// ─── Input ────────────────────────────────────────────────
window.addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  KEY[e.key.toLowerCase()] = true;
  const k = e.key.toLowerCase();
  if (k === 'q') { e.preventDefault(); _buildQuickPhrases(); document.getElementById('quick-chat').style.display = 'flex'; document.getElementById('qc-input').focus(); }
  else if (k === 'y') { e.preventDefault(); const eb = document.getElementById('emote-bar'); eb.style.display = eb.style.display === 'flex' ? 'none' : 'flex'; }
  else if (k === 'r') inp.reload = true;
  else if (k === ' ') { e.preventDefault(); inp.dash = true; }
  else if (k === 'e') { e.preventDefault(); toggleMount(); }
  else if (k === 't') { e.preventDefault(); socket.emit('toggleHover'); }
  else if (k === 'f') { e.preventDefault(); tryInteractNPC(); }
  else if (k === 'j') { e.preventDefault(); _consumeOpen = true; }
  else if (k === 'j') { e.preventDefault(); inp.jetpackToggle = true; }
  else if ((k >= '1' && k <= '9') || k === '0') {
    const i = k === '0' ? 9 : (parseInt(k) - 1);
    const w = C.WEAPON_ORDER[i]; if (w) inp.weapon = w;
  }
  else if (k === 'escape') {
    document.querySelectorAll('.panel').forEach(p => p.style.display = 'none');
    document.getElementById('chat-drawer').classList.remove('open');
    document.getElementById('emote-bar').style.display = 'none';
  }
});
window.addEventListener('keyup', e => {
  KEY[e.key.toLowerCase()] = false;
  if (e.key.toLowerCase() === 'r') inp.reload = false;
  if (e.key.toLowerCase() === 'j') _consumeOpen = false;
  if (e.key === ' ') inp.dash = false;
});

// Map a client-space point into CANVAS BACKING pixels. The canvas is CSS-stretched to fill
// its wrap, so if the backing store is momentarily stale (AFK / orientation flip) the two
// sizes differ — scale the point so aiming never desyncs.
function _canvasPt(clientX, clientY) {
  const r = canvas.getBoundingClientRect();
  const sx = r.width ? canvas.width / r.width : 1;
  const sy = r.height ? canvas.height / r.height : 1;
  return { x: (clientX - r.left) * sx, y: (clientY - r.top) * sy };
}
canvas.addEventListener('mousemove', e => { const p = _canvasPt(e.clientX, e.clientY); mouse.x = p.x; mouse.y = p.y; if (_poolSliderDrag && _poolSlider) _poolPower = Math.max(0.05, Math.min(1, (mouse.x - _poolSlider.tx) / _poolSlider.tw)); if (_poolAimDrag && _poolFocus && _poolCache) { const c = _poolCache.balls.find(b => b.n === 0); if (c && !c.pot) { const cs = _pfLocalToScreen(c.x, c.y); _poolAimAngle = Math.atan2(mouse.y - cs.y, mouse.x - cs.x); } } });
canvas.addEventListener('mousedown', e => {
  // Side mouse buttons (back/forward) → dash
  if (e.button === 3 || e.button === 4) { e.preventDefault(); inp.dash = true; return; }
  if (e.button !== 0) return;              // only left click interacts below
  mouse.down = true;
  const _p = _canvasPt(e.clientX, e.clientY);
  const sx = _p.x, sy = _p.y;
  const _hit = (b) => b && sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h;
  if (_consumeBtns) { for (const b of _consumeBtns) if (_hit(b)) { socket.emit('useConsumable', { id: b.id }); return; } }
  if (_vendBtns) { for (const b of _vendBtns) if (_hit(b)) { socket.emit('buyConsumable', { id: b.id }); return; } }
  if (_hit(_trainBtn)) { socket.emit(_trainBtn.action === 'exit' ? 'trainExit' : 'trainBoard'); return; }
  // ── Pool focus UI (screen-space) ──
  if (_poolFocus) {
    if (_hit(_poolCloseBtn)) { _poolFocus = false; _poolAim.aiming = false; return; }
    if (_hit(_poolFocusLeaveBtn)) { socket.emit('poolStand'); _poolFocus = false; _poolAim.aiming = false; return; }
    const pool = _poolCache;
    if (_amPoolShooter() && pool) {
      if (pool.ballInHand) { const ml = _pfScreenToLocal(sx, sy); if (ml.x > 4 && ml.x < 216 && ml.y > 4 && ml.y < 116) socket.emit('poolPlace', ml); return; }
      if (_hit(_poolShootBtn)) { socket.emit('poolShoot', { angle: _poolAimAngle, power: _poolPower }); return; }
      if (_hit(_poolSlider)) { _poolSliderDrag = true; _poolPower = Math.max(0.05, Math.min(1, (sx - _poolSlider.tx) / _poolSlider.tw)); return; }
      const fg = _poolFocusGeom();
      if (sx > fg.tx && sx < fg.tx + fg.tw && sy > fg.ty && sy < fg.ty + fg.th) {   // grab the felt → slide to aim
        const c = pool.balls.find(b => b.n === 0); if (c && !c.pot) { const cs = _pfLocalToScreen(c.x, c.y); _poolAimAngle = Math.atan2(sy - cs.y, sx - cs.x); _poolAimDrag = true; }
      }
    }
    return;
  }
  if (_hit(_poolLeaveBtn)) { socket.emit('poolStand'); return; }
  if (_hit(_poolBotBtn)) { socket.emit('poolAddBot'); return; }
  if (_hit(_poolBtn)) { if (_poolBtn.act === 'join') socket.emit('poolSit'); else _poolFocus = true; return; }
  if (_amInSparFight()) return;
  const w = screenToWorld(sx, sy);
  // (pool is played from the focus view now — no world-space aiming)
  // Profiles open on DOUBLE-click only — a single click must never steal a shot in combat.
  const now = Date.now();
  const dbl = (now - (_lastClickT || 0) < 320) && Math.hypot(sx - (_lastClickX||0), sy - (_lastClickY||0)) < 18;
  _lastClickT = now; _lastClickX = sx; _lastClickY = sy;
  if (dbl) {
    for (const p of snapshot.players) {
      const isBot = p.isBot || p.role === 'pk-bot' || p.role === 'kz-bot' || p.role === 'vault-bot' || p.role === 'range-dummy' || p.botMatch;
      if (isBot) continue;   // bots are not people — no profile
      if (Math.hypot(w.x - p.x, w.y - p.y) < 16 && p.id !== myId) { openProfile(p.id); return; }
    }
  }
  for (const s of (roomInfo.seats || [])) {
    if (Math.hypot(w.x - s.x, w.y - s.y) < 14 && !s.occupied) { socket.emit('sitDown', {seatId:s.id}); return; }
  }
  for (const v of (snapshot.vehicles || [])) {
    if (Math.hypot(w.x - v.x, w.y - v.y) < 22 && !v.riderId) { socket.emit('mountVehicle', {vehicleId:v.id}); return; }
  }
});
canvas.addEventListener('mouseup', (e) => {
  _poolSliderDrag = false; _poolAimDrag = false;
  if (e.button === 3 || e.button === 4) inp.dash = false; else mouse.down = false;
});
canvas.addEventListener('contextmenu', e => e.preventDefault());

// ── Pool touch (mobile/tablet) — only intercepts when the pool UI is relevant ──
function _poolTouchActive(sx, sy) {
  if (_poolFocus) return true;
  const inb = (b) => b && sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h;
  if (_consumeBtns && _consumeBtns.some(inb)) return true;
  if (_vendBtns && _vendBtns.some(inb)) return true;
  return inb(_poolBtn) || inb(_poolLeaveBtn) || inb(_poolBotBtn) || inb(_trainBtn);
}
canvas.addEventListener('touchstart', e => {
  const t = e.changedTouches[0]; if (!t) return;
  const p = _canvasPt(t.clientX, t.clientY);
  if (!_poolTouchActive(p.x, p.y)) return;   // let normal controls handle it
  e.preventDefault(); mouse.x = p.x; mouse.y = p.y; _poolTouchId = t.identifier;
  const _hit = (b) => b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
  if (_consumeBtns) { for (const b of _consumeBtns) if (_hit(b)) { socket.emit('useConsumable', { id: b.id }); return; } }
  if (_vendBtns) { for (const b of _vendBtns) if (_hit(b)) { socket.emit('buyConsumable', { id: b.id }); return; } }
  if (_hit(_trainBtn)) { socket.emit(_trainBtn.action === 'exit' ? 'trainExit' : 'trainBoard'); return; }
  if (_poolFocus) {
    if (_hit(_poolCloseBtn)) { _poolFocus = false; _poolAim.aiming = false; return; }
    if (_hit(_poolFocusLeaveBtn)) { socket.emit('poolStand'); _poolFocus = false; _poolAim.aiming = false; return; }
    const pool = _poolCache;
    if (_amPoolShooter() && pool) {
      if (pool.ballInHand) { const ml = _pfScreenToLocal(p.x, p.y); if (ml.x > 4 && ml.x < 216 && ml.y > 4 && ml.y < 116) socket.emit('poolPlace', ml); return; }
      if (_hit(_poolShootBtn)) { socket.emit('poolShoot', { angle: _poolAimAngle, power: _poolPower }); return; }
      if (_hit(_poolSlider)) { _poolSliderDrag = true; _poolPower = Math.max(0.05, Math.min(1, (p.x - _poolSlider.tx) / _poolSlider.tw)); return; }
      const fg = _poolFocusGeom();
      if (p.x > fg.tx && p.x < fg.tx + fg.tw && p.y > fg.ty && p.y < fg.ty + fg.th) {   // grab the felt → slide to aim
        const c = pool.balls.find(b => b.n === 0); if (c && !c.pot) { const cs = _pfLocalToScreen(c.x, c.y); _poolAimAngle = Math.atan2(p.y - cs.y, p.x - cs.x); _poolAimDrag = true; }
      }
    }
    return;
  }
  if (_hit(_poolLeaveBtn)) { socket.emit('poolStand'); return; }
  if (_hit(_poolBotBtn)) { socket.emit('poolAddBot'); return; }
  if (_hit(_poolBtn)) { if (_poolBtn.act === 'join') socket.emit('poolSit'); else _poolFocus = true; }
}, { passive: false });
canvas.addEventListener('touchmove', e => {
  if (_poolTouchId == null) return;
  for (const t of e.changedTouches) if (t.identifier === _poolTouchId) { const p = _canvasPt(t.clientX, t.clientY); mouse.x = p.x; mouse.y = p.y; if (_poolSliderDrag && _poolSlider) _poolPower = Math.max(0.05, Math.min(1, (mouse.x - _poolSlider.tx) / _poolSlider.tw)); if (_poolAimDrag && _poolFocus && _poolCache) { const c = _poolCache.balls.find(b => b.n === 0); if (c && !c.pot) { const cs = _pfLocalToScreen(c.x, c.y); _poolAimAngle = Math.atan2(mouse.y - cs.y, mouse.x - cs.x); } } e.preventDefault(); break; }
}, { passive: false });
function _poolTouchEnd(e) {
  if (_poolTouchId == null) return;
  let ended = false;
  for (const t of e.changedTouches) if (t.identifier === _poolTouchId) { ended = true; break; }
  if (!ended) return;
  _poolTouchId = null;
  _poolSliderDrag = false;
  _poolAimDrag = false;
  _poolAim.aiming = false;
}
let _poolTouchId = null;
canvas.addEventListener('touchend', _poolTouchEnd, { passive: false });
canvas.addEventListener('touchcancel', _poolTouchEnd, { passive: false });

function toggleMount() {
  const me = snapshot.players.find(p => p.id === myId); if (!me) return;
  if (me.vehicleId) { socket.emit('dismountVehicle'); return; }
  let near = null, nd = 60;
  for (const v of snapshot.vehicles || []) {
    if (v.riderId) continue;
    const d = Math.hypot(v.x - me.x, v.y - me.y); if (d < nd) { nd = d; near = v; }
  }
  if (near) socket.emit('mountVehicle', {vehicleId:near.id});
  if (me.inSeat) socket.emit('standUp');
}
window.toggleMount = toggleMount;

// ─── Mobile UI v2 ─────────────────────────────────────────
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (window.matchMedia && window.matchMedia('(pointer:coarse)').matches);
let mDir = {dx:0, dy:0}, mFire = {dx:0, dy:0, on:false};

function bindAnalogStick(dpadId, thumbId, target, isFire) {
  const pad = document.getElementById(dpadId);
  const thumb = document.getElementById(thumbId);
  if (!pad) return;
  let touchId = null;
  // Geometry derived from the live element so CSS can resize/clamp the pad freely.
  const geom = () => {
    const r = pad.getBoundingClientRect();
    const size = r.width || 96;
    const th = (thumb && thumb.offsetWidth) || 30;
    const rest = size/2 - th/2;          // thumb top-left at rest (centered)
    const travel = size/2 - th/2 - 2;    // max thumb travel from center
    return { r, rest, travel };
  };
  const reset = () => {
    target.dx = 0; target.dy = 0;
    if (isFire) target.on = false;
    const { rest } = geom();
    thumb.style.left = rest + 'px'; thumb.style.top = rest + 'px';
  };
  const update = (t) => {
    const { r, rest, travel } = geom();
    const cx = r.left + r.width/2, cy = r.top + r.height/2;
    let dx = t.clientX - cx, dy = t.clientY - cy;
    const m = Math.hypot(dx, dy);
    if (m > travel) { dx = dx * travel / m; dy = dy * travel / m; }
    if (isFire) {
      const nm = Math.hypot(dx, dy);
      if (nm < 3) { target.dx = 0; target.dy = 0; target.on = false; }
      else { target.dx = dx / nm; target.dy = dy / nm; target.on = true; }
    } else {
      const nm = Math.hypot(dx, dy);
      target.dx = nm < 4 ? 0 : dx / travel;
      target.dy = nm < 4 ? 0 : dy / travel;
    }
    thumb.style.left = (rest + dx) + 'px';
    thumb.style.top = (rest + dy) + 'px';
  };
  pad.addEventListener('touchstart', e => {
    e.preventDefault();
    if (touchId !== null) return;
    const t = e.changedTouches[0]; touchId = t.identifier; update(t);
  }, {passive:false});
  pad.addEventListener('touchmove', e => {
    e.preventDefault();
    for (const t of e.changedTouches) if (t.identifier === touchId) { update(t); break; }
  }, {passive:false});
  const end = e => {
    if (e) e.preventDefault();
    for (const t of (e?.changedTouches || [])) {
      if (t.identifier === touchId) { touchId = null; reset(); return; }
    }
    touchId = null; reset();
  };
  pad.addEventListener('touchend', end, {passive:false});
  pad.addEventListener('touchcancel', end);
}

// Weapon button: tap = reload. Swipe outward = show fan picker (4 hotkey weapons).
const HOTKEY_WEAPONS = ['pistol', 'laser', 'breacher', 'nunchaku'];
function setupWeaponSquare() {
  const sq = document.getElementById('m-weapon');
  if (!sq) return;
  let fan = document.getElementById('m-wpfan');
  if (!fan) { fan = document.createElement('div'); fan.id = 'm-wpfan'; document.body.appendChild(fan); }
  // Build fan items — ALL visible weapons (filters HIDDEN_WEAPONS) + owned special guns
  fan.innerHTML = '';
  const fanIds = [...C.WEAPON_ORDER, ...((C.SHOP_GUNS || []).filter(id => _ownedCache.includes('gun_' + id)))];
  for (const wId of fanIds) {
    if (HIDDEN_WEAPONS.has(wId)) continue;
    const w = C.WEAPONS[wId]; if (!w) continue;
    const item = document.createElement('div');
    item.className = 'm-wpfan-item';
    item.dataset.weapon = wId;
    const isMelee = w.type === 'melee';
    // Icon — colored bar (horizontal for ranged, vertical thin for melee), varies width by weapon
    const widths = {pistol:14, smg:18, breacher:22, rifle:24, ripper:22, shredder:22, vortex:22, stinger:24, sniper:28, laser:22, katana:0, nunchaku:0};
    const w_px = widths[wId] !== undefined ? widths[wId] : 18;
    const ico = document.createElement('div');
    ico.className = 'ico' + (isMelee ? ' melee' : '');
    ico.style.background = w.color;
    ico.style.boxShadow = `0 0 4px ${w.color}`;
    if (!isMelee) ico.style.width = w_px + 'px';
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.textContent = w.name.toUpperCase().slice(0, 4);
    item.appendChild(ico); item.appendChild(nm);
    fan.appendChild(item);
  }
  // Position fan grid below the icon (extending down/left so it fits)
  function positionFan() {
    const r = sq.getBoundingClientRect();
    fan.style.top = (r.bottom + 4) + 'px';
    fan.style.right = (window.innerWidth - r.right) + 'px';
  }
  function markEquipped() {
    const me = snapshot.players.find(p => p.id === myId);
    const cur = me ? me.weapon : 'pistol';
    for (const it of fan.children) it.classList.toggle('equipped', it.dataset.weapon === cur);
  }
  function findItemAt(x, y) {
    for (const it of fan.children) {
      const r = it.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return it;
    }
    return null;
  }
  function clearOver() { for (const it of fan.children) it.classList.remove('over'); }
  function closeFan() { fan.classList.remove('show'); clearOver(); }

  let active = false, picking = false, startX = 0, startY = 0, overItem = null, pointerId = null;
  const SWIPE_THRESHOLD = 18;

  const onDown = (e, x, y, id) => {
    if (active) return;
    e.preventDefault();
    active = true; picking = false; overItem = null; pointerId = id;
    startX = x; startY = y;
    sq.classList.add('active');
  };
  const onMove = (e, x, y, id) => {
    if (!active || id !== pointerId) return;
    e.preventDefault();
    const dx = x - startX, dy = y - startY;
    const dist = Math.hypot(dx, dy);
    if (!picking && dist > SWIPE_THRESHOLD) {
      picking = true;
      positionFan();
      markEquipped();
      fan.classList.add('show');
    }
    if (picking) {
      const hit = findItemAt(x, y);
      if (hit !== overItem) {
        clearOver();
        if (hit) hit.classList.add('over');
        overItem = hit;
      }
    }
  };
  const onUp = (e, id) => {
    if (!active || id !== pointerId) return;
    e.preventDefault();
    if (!picking) {
      // pure tap = reload
      inp.reload = true; setTimeout(() => inp.reload = false, 130);
    } else if (overItem) {
      inp.weapon = overItem.dataset.weapon;
    }
    closeFan();
    sq.classList.remove('active');
    active = false; picking = false; overItem = null; pointerId = null;
  };

  // Touch
  sq.addEventListener('touchstart', e => {
    const t = e.changedTouches[0];
    onDown(e, t.clientX, t.clientY, t.identifier);
  }, {passive:false});
  sq.addEventListener('touchmove', e => {
    for (const t of e.changedTouches) {
      if (t.identifier === pointerId) { onMove(e, t.clientX, t.clientY, t.identifier); break; }
    }
  }, {passive:false});
  const touchEnd = e => {
    for (const t of e.changedTouches) {
      if (t.identifier === pointerId) { onUp(e, t.identifier); break; }
    }
  };
  sq.addEventListener('touchend', touchEnd, {passive:false});
  sq.addEventListener('touchcancel', touchEnd);

  // Mouse (desktop)
  sq.addEventListener('mousedown', e => onDown(e, e.clientX, e.clientY, 'mouse'));
  window.addEventListener('mousemove', e => { if (active && pointerId === 'mouse') onMove(e, e.clientX, e.clientY, 'mouse'); });
  window.addEventListener('mouseup',   e => { if (active && pointerId === 'mouse') onUp(e, 'mouse'); });
}

// Grab/interact button: vehicle if near, else NPC interact
function mobileGrab() {
  const me = snapshot.players.find(p => p.id === myId); if (!me) return;
  // Already on vehicle? dismount.
  if (me.vehicleId) { socket.emit('dismountVehicle'); return; }
  // Near vehicle? mount.
  let near = null, nd = 60;
  for (const v of snapshot.vehicles || []) {
    if (v.riderId) continue;
    const d = Math.hypot(v.x - me.x, v.y - me.y);
    if (d < nd) { nd = d; near = v; }
  }
  if (near) { socket.emit('mountVehicle', {vehicleId:near.id}); return; }
  // Else: interact NPC / queue / use whatever proximity prompt is showing
  tryInteractNPC();
}
function mobileDash() { inp.dash = true; setTimeout(() => inp.dash = false, 120); }
function mobileJetpack() { inp.jetpackToggle = true; }
function cycleWeapon() {
  const me = snapshot.players.find(p => p.id === myId); if (!me) return;
  const i = C.WEAPON_ORDER.indexOf(me.weapon);
  inp.weapon = C.WEAPON_ORDER[(i+1) % C.WEAPON_ORDER.length];
}
window.mobileGrab = mobileGrab; window.mobileDash = mobileDash;
window.mobileJetpack = mobileJetpack; window.cycleWeapon = cycleWeapon;

// Chat dock (top-left)
function _buildQuickPhrases() {
  const wrap = document.getElementById('qc-phrases'); if (!wrap || wrap._built) return;
  wrap._built = true;
  for (const ph of ['gg', 'lol', 'Ez', 'Come']) {
    const b = document.createElement('button');
    b.textContent = ph;
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (_amInSparFight()) { _elog('chat disabled in spar'); return; } socket.emit('chat', { text: ph }); });
    wrap.appendChild(b);
  }
}
function _openQuickChat() {
  _buildQuickPhrases();
  document.getElementById('quick-chat').style.display = 'flex';
  const i = document.getElementById('qc-input'); if (i) { try { i.focus({ preventScroll: true }); } catch (_) { i.focus(); } }
}
function toggleChatDock() {
  const qc = document.getElementById('quick-chat');
  const dock = document.getElementById('m-chat-dock');
  const btn = document.getElementById('m-chat');
  const qcOpen = qc.style.display === 'flex';
  const dockOpen = dock.classList.contains('show');
  // thread open → close everything
  if (dockOpen) { dock.classList.remove('show'); qc.style.display = 'none'; btn?.classList.remove('active'); return; }
  document.getElementById('m-menu-pop')?.classList.remove('show');
  document.getElementById('m-menu')?.classList.remove('active');
  // nothing open → quick chat (phrase buttons + input). DON'T open the thread yet.
  if (!qcOpen) { _openQuickChat(); btn?.classList.add('active'); return; }
  // quick chat already open → a second tap opens the full thread
  qc.style.display = 'none';
  dock.classList.add('show'); btn?.classList.add('active');
  refreshChatDock();
  const inp = document.getElementById('m-chat-inp'); if (inp) { try { inp.focus({ preventScroll: true }); } catch (_) { inp.focus(); } }
  const b = document.getElementById('m-chat-badge'); if (b) b.style.display = 'none';
  if (!dock._swipeWired) {
    dock._swipeWired = true; let sy0 = 0;
    dock.addEventListener('touchstart', e => { sy0 = e.touches[0].clientY; }, { passive: true });
    dock.addEventListener('touchend', e => { if (e.changedTouches[0].clientY - sy0 < -40) { dock.classList.remove('show'); btn?.classList.remove('active'); } }, { passive: true });
  }
}
function refreshChatDock() {
  const list = document.getElementById('m-chat-list'); if (!list) return;
  const recent = chatLog.slice(-20);
  list.innerHTML = recent.map(m => {
    const isPm = m.pm || m.to;
    return `<div class="ml${isPm?' pm':''}"><span style="color:${m.accentColor||'#aab'}">${m.name}</span>: ${m.text}</div>`;
  }).join('');
  list.scrollTop = list.scrollHeight;
}
function sendDockChat() {
  const inp_ = document.getElementById('m-chat-inp'); const t = inp_.value.trim();
  if (t) socket.emit('chat', {text:t});
  inp_.value = '';
  setTimeout(refreshChatDock, 80);
}
window.toggleChatDock = toggleChatDock;
window.sendDockChat = sendDockChat;

// Menu pop (top-left) — tap ☰ to open, tap ☰ again (or outside, or swipe up/left) to close.
function toggleMenuPop() {
  const m = document.getElementById('m-menu-pop');
  const open = m.classList.toggle('show');
  const btn = document.getElementById('m-menu');
  if (btn) btn.classList.toggle('active', open);
  if (open) {
    const reg = document.getElementById('mm-register'); if (reg) reg.style.display = isGuest ? '' : 'none';
    document.getElementById('m-chat-dock').classList.remove('show');
    // Swipe up or left anywhere on the menu collapses it (matches "sliding out of it").
    if (!m._swipeWired) {
      m._swipeWired = true;
      let sy0 = 0, sx0 = 0;
      m.addEventListener('touchstart', e => { const t = e.touches[0]; sy0 = t.clientY; sx0 = t.clientX; }, {passive:true});
      m.addEventListener('touchend', e => {
        const t = e.changedTouches[0];
        if (t.clientY - sy0 < -40 || t.clientX - sx0 < -50) closeMenuPop();
      }, {passive:true});
    }
  }
}
function closeMenuPop() {
  document.getElementById('m-menu-pop').classList.remove('show');
  const btn = document.getElementById('m-menu'); if (btn) btn.classList.remove('active');
}
window.toggleMenuPop = toggleMenuPop; window.closeMenuPop = closeMenuPop;

// Desktop also gets the fan gesture (mouse drag on m-weapon)
if (!isMobile) {
  document.getElementById('m-ui').classList.add('desktop-fan');
  setupWeaponSquare();
  document.getElementById('hud-ctrl')?.classList.add('collapsed');       // quick actions start collapsed
  document.getElementById('hud-settings')?.classList.add('collapsed');   // settings start collapsed
}

if (isMobile) {
  document.getElementById('m-ui').classList.add('show');
  bindAnalogStick('m-move', 'm-move-thumb', mDir, false);
  bindAnalogStick('m-fire', 'm-fire-thumb', mFire, true);
  setupWeaponSquare();
  // Pinch-to-zoom on canvas
  // True if a touch point falls over any on-screen control (dpads, corner buttons),
  // OR anywhere in the bottom band where the dpads live. The dpads are large and their
  // active drag radius extends well beyond the element box, so we treat the whole lower
  // corners as no-pinch territory to fully kill accidental zoom while steering.
  const _overControl = (touch) => {
    // Bottom ~42% of the screen in the left and right thirds = dpad zones → never pinch.
    const bandTop = window.innerHeight * 0.58;
    if (touch.clientY >= bandTop) {
      const leftZone = touch.clientX <= window.innerWidth * 0.42;
      const rightZone = touch.clientX >= window.innerWidth * 0.58;
      if (leftZone || rightZone) return true;
    }
    const ids = ['m-move', 'm-fire', 'm-weapon', 'm-grab', 'm-chat', 'm-menu', 'm-dash', 'm-jet'];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el || el.style.display === 'none') continue;
      const r = el.getBoundingClientRect();
      const m = 60; // generous margin so the dpad's active drag radius is covered
      if (touch.clientX >= r.left - m && touch.clientX <= r.right + m &&
          touch.clientY >= r.top - m && touch.clientY <= r.bottom + m) return true;
    }
    return false;
  };
  canvas.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      // If either finger is on a control (dpad/button), this is dpad use, NOT a pinch.
      if (_overControl(e.touches[0]) || _overControl(e.touches[1])) { _pinchActive = false; return; }
      e.preventDefault();
      _pinchActive = true;
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      _pinchStartDist = Math.hypot(dx, dy);
      _pinchStartZoom = targetUserZoom;
    }
  }, {passive:false});
  canvas.addEventListener('touchmove', e => {
    if (_pinchActive && e.touches.length === 2) {
      // abort if a finger drifted onto a control
      if (_overControl(e.touches[0]) || _overControl(e.touches[1])) { _pinchActive = false; return; }
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      targetUserZoom = Math.max(0.32, Math.min(2.6, _pinchStartZoom * dist / _pinchStartDist));
    }
  }, {passive:false});
  const _endPinch = e => { if (!e.touches || e.touches.length < 2) _pinchActive = false; };
  canvas.addEventListener('touchend', _endPinch, {passive:true});
  canvas.addEventListener('touchcancel', _endPinch, {passive:true});
  // Bind small squares
  const bindTap = (id, fn) => {
    const el = document.getElementById(id); if (!el) return;
    el.addEventListener('click', e => { e.preventDefault(); fn(); });
  };
  bindTap('m-chat', toggleChatDock);
  bindTap('m-menu', toggleMenuPop);
  bindTap('m-grab', mobileGrab);
  bindTap('m-dash', mobileDash);
  bindTap('m-jet',  mobileJetpack);
  bindTap('m-hover', () => socket.emit('toggleHover'));
  // Menu items
  bindTap('mm-shop',    () => { toggleShop();    closeMenuPop(); });
  bindTap('mm-squad',   () => { toggleSquad();   closeMenuPop(); });
  bindTap('mm-dm',      () => { toggleDM();      closeMenuPop(); });
  bindTap('mm-trade',   () => { openTrade();     closeMenuPop(); });
  bindTap('mm-quests',   () => { _openQuests();   closeMenuPop(); });
  bindTap('mm-weapons', () => { _openWeaponPicker(); closeMenuPop(); });
  bindTap('mm-profile', () => { openProfile(myId); closeMenuPop(); });
  bindTap('mm-guide',   () => { toggleGuide();   closeMenuPop(); });
  bindTap('mm-unstick', () => { doUnstick();     closeMenuPop(); });
  bindTap('mm-mute', () => {
    _setMuted(!_audioMuted);
    document.getElementById('mm-mute').textContent = _audioMuted ? '🔇 SOUND: OFF' : '🔊 SOUND: ON';
    if (!_audioMuted) _playCoin();
  });
  // Init label
  const mmMute = document.getElementById('mm-mute');
  if (mmMute) mmMute.textContent = _audioMuted ? '🔇 SOUND: OFF' : '🔊 SOUND: ON';
  bindTap('mm-sens-up', () => {
    MOUSE_SENSITIVITY = Math.min(2.5, MOUSE_SENSITIVITY + 0.1);
    localStorage.setItem('vz_sens', MOUSE_SENSITIVITY);
    _flashSensToast();
  });
  bindTap('mm-sens-down', () => {
    MOUSE_SENSITIVITY = Math.max(0.4, MOUSE_SENSITIVITY - 0.1);
    localStorage.setItem('vz_sens', MOUSE_SENSITIVITY);
    _flashSensToast();
  });
  // Chat dock send
  const ci = document.getElementById('m-chat-inp');
  if (ci) ci.addEventListener('keydown', e => { if (e.key === 'Enter') sendDockChat(); });
  const cs = document.getElementById('m-chat-send'); if (cs) cs.addEventListener('click', sendDockChat);
  // Spar focus is now automatic (default fit, user can zoom through it) — hide the old toggle.
  const svtBtn = document.getElementById('spar-view-toggle');
  if (svtBtn) svtBtn.style.display = 'none';
  // Tap outside dock/menu closes them
  document.addEventListener('click', e => {
    if (!e.target.closest('#m-chat-dock') && !e.target.closest('#m-chat')) {
      document.getElementById('m-chat-dock').classList.remove('show');
    }
    if (!e.target.closest('#m-menu-pop') && !e.target.closest('#m-menu')) {
      document.getElementById('m-menu-pop').classList.remove('show');
    }
  });
  // Refresh chat dock when new messages arrive
  setInterval(() => {
    const d = document.getElementById('m-chat-dock');
    if (d && d.classList.contains('show')) refreshChatDock();
  }, 800);
}
function _openQuests() {
  socket.emit('getQuests');
  let p = document.getElementById('m-quests');
  if (p) { p.remove(); return; }
  p = document.createElement('div');
  p.id = 'm-quests';
  p.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:80;display:flex;align-items:center;justify-content:center;padding:30px';
  const box = document.createElement('div');
  box.style.cssText = 'background:rgba(12,16,24,0.98);border:1px solid #3a4458;border-radius:6px;padding:18px;width:100%;max-width:340px;color:#c0d0e0';
  box.innerHTML = `<div style="font:bold 13px Courier New;color:#e0c050;letter-spacing:.1em;margin-bottom:12px">📋 DAILY QUESTS</div><div id="quests-list" style="font:10px Courier New;color:#a0b4c8">Loading…</div><div onclick="document.getElementById('m-quests').remove()" style="margin-top:14px;cursor:pointer;color:#e03a30;font:bold 10px Courier New;text-align:center;letter-spacing:.1em;padding:6px;border:1px solid #3a4458;border-radius:3px">CLOSE</div>`;
  p.appendChild(box);
  document.body.appendChild(p);
}
window._openQuests = _openQuests;

socket && socket.on && socket.on('questsData', d => {
  const list = document.getElementById('quests-list'); if (!list) return;
  if (!d.quests || !d.quests.length) { list.innerHTML = '<div style="opacity:0.6">Sign in to track daily quests (guests excluded).</div>'; return; }
  list.innerHTML = d.quests.map(q => {
    const pct = Math.min(100, Math.round((q.progress / q.target) * 100));
    const done = q.claimed;
    return `<div style="margin-bottom:14px;padding:10px;border:1px solid ${done?'#80e0c0':'#3a4458'};border-radius:4px;background:rgba(20,28,42,0.6)">
      <div style="display:flex;justify-content:space-between;margin-bottom:6px">
        <span style="color:${done?'#80e0c0':'#c0d0e0'};font-weight:bold">${done?'✓ ':''}${q.name}</span>
        <span style="color:#e0c050">+⌬${q.reward}</span>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:9px;opacity:0.75">
        <span>${q.progress} / ${q.target}</span>
        <span>${pct}%</span>
      </div>
      <div style="height:4px;background:#1a2030;border-radius:2px;margin-top:4px;overflow:hidden"><div style="height:100%;width:${pct}%;background:${done?'#80e0c0':'#e03a30'}"></div></div>
    </div>`;
  }).join('');
});

function _openWeaponPicker() {
  let p = document.getElementById('m-wpopup');
  if (p) { p.remove(); return; }
  p = document.createElement('div');
  p.id = 'm-wpopup';
  p.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:80;display:flex;align-items:center;justify-content:center;padding:30px';
  const grid = document.createElement('div');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(3,1fr);gap:6px;width:100%;max-width:280px';
  const me = snapshot.players.find(pp => pp.id === myId);
  const cur = me ? me.weapon : 'pistol';
  const menuIds = [...C.WEAPON_ORDER, ...((C.SHOP_GUNS || []).filter(id => _ownedCache.includes('gun_' + id)))];
  for (const wId of menuIds) {
    if (HIDDEN_WEAPONS.has(wId)) continue;
    const w = C.WEAPONS[wId]; if (!w) continue;
    const item = document.createElement('div');
    const isEq = wId === cur;
    const special = w.shop;
    item.style.cssText = `background:${isEq?'rgba(224,58,48,0.4)':'rgba(20,28,42,0.92)'};border:1.5px solid ${isEq?'#e03a30':special?'#6a5a2a':'#3a4458'};border-radius:5px;padding:10px 4px;color:#c0d0e0;font:bold 9px 'Courier New';text-align:center;letter-spacing:.06em;cursor:pointer`;
    item.textContent = (special ? '★ ' : '') + w.name.toUpperCase();
    item.addEventListener('click', () => { inp.weapon = wId; p.remove(); });
    grid.appendChild(item);
  }
  // Close button
  const close = document.createElement('div');
  close.style.cssText = 'position:absolute;top:14px;right:14px;color:#a0b4c8;font:14px Courier New;background:rgba(20,28,42,0.92);border:1px solid #3a4458;border-radius:4px;padding:6px 10px;cursor:pointer';
  close.textContent = '✕';
  close.addEventListener('click', () => p.remove());
  p.appendChild(grid);
  p.appendChild(close);
  document.body.appendChild(p);
}
window._openWeaponPicker = _openWeaponPicker;

function _openTour() {
  if (document.getElementById('tour-overlay')) return;
  const o = document.createElement('div');
  o.id = 'tour-overlay';
  o.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.92);z-index:90;display:flex;align-items:center;justify-content:center;padding:24px';
  o.innerHTML = `<div style="background:rgba(12,16,24,0.98);border:1.5px solid #c8ccd4;border-radius:6px;padding:22px;width:100%;max-width:380px;color:#c0d0e0">
    <div style="font:bold 14px Courier New;color:#c8ccd4;letter-spacing:.12em;margin-bottom:12px">◆ KADE</div>
    <div style="font:11px Courier New;line-height:1.6;margin-bottom:14px;opacity:0.95">
      Oi! New here? Hop on — I'll show you around. Or read the quick version:<br><br>
      <span style="color:#e03a30">● SPAR</span> — queue at the boards up top. 1v1, 2v2, FFA. Winner gets coins.<br><br>
      <span style="color:#e03a30">● PK ZONE</span> — south corridor. Kills earn ⌬100 each.<br><br>
      <span style="color:#e03a30">● VAULT</span> — deep south. Squad up to crack it.<br><br>
      <span style="color:#e03a30">● CONTROLS</span> — WASD move, click shoot, 1-9 weapons, E interact, Space dance, Q chat.<br><br>
      <span style="color:#e03a30">● MOBILE</span> — d-pads bottom corners, tap weapon to reload, swipe-out for weapon picker.
    </div>
    <div onclick="_startVehicleTour()" style="cursor:pointer;background:#e03a30;color:#fff;font:bold 11px Courier New;text-align:center;padding:9px;border-radius:3px;letter-spacing:.1em;margin-bottom:8px">▶ TAKE THE TOUR (ride along)</div>
    <div onclick="_dismissTour()" style="cursor:pointer;background:#c8ccd4;color:#000;font:bold 11px Courier New;text-align:center;padding:8px;border-radius:3px;letter-spacing:.12em">SKIP — LET ME PLAY</div>
  </div>`;
  document.body.appendChild(o);
}
function _dismissTour() {
  const el = document.getElementById('tour-overlay'); if (el) el.remove();
  localStorage.setItem('vz_tour_seen','1');
}
window._openTour = _openTour;
window._dismissTour = _dismissTour;

// ── GUIDED VEHICLE TOUR — camera glides through key zones with Kade narrating ──
let _tourState = null;
function _startVehicleTour() {
  _dismissTour();
  const L = C.LOBBY;
  // Waypoints: name, world target, caption. Camera eases between them.
  _tourState = {
    i: 0,
    started: Date.now(),
    stops: [
      {x: L.SPAWN_AREA.x + L.SPAWN_AREA.w/2, y: L.SPAWN_AREA.y, cap: "This is spawn — your safe home base. Nobody can hit you in the green zone."},
      {x: (C.SPAR_ROOMS.arena ? C.SPAR_ROOMS.arena.x + C.SPAR_ROOMS.arena.w/2 : 1560), y: 320, cap: "Up top: the SPAR arenas. Queue at a board, fight, win coins. Skill only."},
      {x: 1560, y: (C.PK ? C.PK.y + C.PK.h/2 : 2200), cap: "South: the PK ZONE. Open combat — every kill pays ⌬100. Watch your streak, it puts a bounty on you."},
      {x: 1560, y: (C.VAULT_ZONE ? C.VAULT_ZONE.y + 120 : 2600), cap: "Deepest south: the VAULT. Squad up, crack it, get paid. High risk."},
      {x: L.SPAWN_AREA.x + L.SPAWN_AREA.w/2, y: L.SPAWN_AREA.y, cap: "That's the loop. Go win. — Kade"},
    ],
    holdMs: 2600,
    stopStart: Date.now(),
  };
  _renderTourCaption();
}
window._startVehicleTour = _startVehicleTour;

function _renderTourCaption() {
  let cap = document.getElementById('tour-caption');
  if (!cap) {
    cap = document.createElement('div');
    cap.id = 'tour-caption';
    cap.style.cssText = 'position:fixed;left:50%;bottom:80px;transform:translateX(-50%);z-index:91;background:rgba(8,10,16,0.95);border:1px solid #c8ccd4;border-radius:5px;padding:12px 18px;max-width:480px;width:90%;color:#c0d0e0;font:12px Courier New;line-height:1.5;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,0.6)';
    document.body.appendChild(cap);
    const skip = document.createElement('div');
    skip.id = 'tour-skip-btn';
    skip.textContent = 'SKIP TOUR ✕';
    skip.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:91;background:rgba(8,10,16,0.95);border:1px solid #3a4458;border-radius:4px;padding:8px 12px;color:#c8ccd4;font:bold 10px Courier New;cursor:pointer;letter-spacing:.08em';
    skip.onclick = _endVehicleTour;
    document.body.appendChild(skip);
  }
}
function _endVehicleTour() {
  _tourState = null;
  const cap = document.getElementById('tour-caption'); if (cap) cap.remove();
  const skip = document.getElementById('tour-skip-btn'); if (skip) skip.remove();
  localStorage.setItem('vz_tour_seen','1');
}
window._endVehicleTour = _endVehicleTour;

// Advance the tour camera each frame (called from the main loop)
function _updateTour() {
  if (!_tourState) return false;
  const now = Date.now();
  const stop = _tourState.stops[_tourState.i];
  if (!stop) { _endVehicleTour(); return false; }
  // ease camera toward this stop
  const targetCx = stop.x - (canvas.width / cam.scale) / 2;
  const targetCy = stop.y - (canvas.height / cam.scale) / 2;
  cam.x += (targetCx - cam.x) * 0.06;
  cam.y += (targetCy - cam.y) * 0.06;
  // caption
  const cap = document.getElementById('tour-caption');
  if (cap) cap.innerHTML = `<span style="color:#c8ccd4;font-weight:bold">KADE</span> — ${stop.cap}`;
  // advance after hold
  if (now - _tourState.stopStart > _tourState.holdMs) {
    _tourState.i++;
    _tourState.stopStart = now;
    if (_tourState.i >= _tourState.stops.length) { _endVehicleTour(); }
  }
  return true; // tour is controlling the camera
}

// Auto-show tour on first session (skip if seen before)
setTimeout(() => {
  if (!localStorage.getItem('vz_tour_seen') && snapshot.players.find(p => p.id === myId)) {
    _openTour();
  }
}, 3500);

// Mini-map — players as dots on a tiny world overview
let _mmCollapsed = false;
let _mmCtx = null;
function _renderMiniMap() {
  const mm = document.getElementById('mini-map');
  if (!_mmCtx) {
    const cv = document.getElementById('mini-map-canvas');
    if (!cv) return;
    _mmCtx = cv.getContext('2d');
    const header = document.getElementById('mini-map-header');
    const _mmToggle = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      _mmCollapsed = !_mmCollapsed;
      cv.style.display = _mmCollapsed ? 'none' : 'block';
      document.getElementById('mini-map-toggle').textContent = _mmCollapsed ? '▸' : '▾';
    };
    header.addEventListener('click', _mmToggle);
    header.addEventListener('touchend', _mmToggle, {passive:false});   // reliable on mobile
    header.style.touchAction = 'manipulation';
    cv.style.display = _mmCollapsed ? 'none' : 'block';   // start collapsed
  }
  // Always update count (even when collapsed) — real players only, never bots
  const playerCount = snapshot.players.filter(p => !p.isBot && !p.botMatch && p.role !== 'range-dummy').length;
  document.getElementById('mini-map-count').textContent = playerCount;
  if (_mmCollapsed) return;
  const c = _mmCtx, w = _mmCtx.canvas.width, h = _mmCtx.canvas.height;
  c.clearRect(0, 0, w, h);
  // BG
  c.fillStyle = '#08080b';
  c.fillRect(0, 0, w, h);
  // World scale
  const sx = w / C.WORLD.W, sy = h / C.WORLD.H;
  // Sketch major zones
  const L = C.LOBBY;
  c.fillStyle = 'rgba(120,120,130,0.12)';
  c.fillRect(L.x * sx, L.y * sy, L.w * sx, L.h * sy);
  // Spar row hint (top)
  c.fillStyle = 'rgba(224,58,48,0.14)';
  for (const k in C.SPAR_ROOMS) {
    const r = C.SPAR_ROOMS[k];
    c.fillRect(r.x * sx, r.y * sy, r.w * sx, r.h * sy);
  }
  // PK
  if (C.PK) { c.fillStyle = 'rgba(224,58,48,0.13)'; c.fillRect(C.PK.x * sx, C.PK.y * sy, C.PK.w * sx, C.PK.h * sy); }
  // Vault
  if (C.VAULT_ZONE) { c.fillStyle = 'rgba(255,200,80,0.15)'; c.fillRect(C.VAULT_ZONE.x * sx, C.VAULT_ZONE.y * sy, C.VAULT_ZONE.w * sx, C.VAULT_ZONE.h * sy); }
  // Players (me teal, real players red, bots/NPCs gray). The president + world NPCs read gray.
  for (const p of snapshot.players) {
    if (!p.alive || p.onTrain) continue;
    const isMe = p.id === myId;
    const isBot = p.role && (p.role === 'pk-bot' || p.role === 'kz-bot' || p.role === 'vault-bot' || p.role === 'range-dummy' || p.botMatch);
    const isNpc = p.role === 'potus' || p.role === 'cas' || p.role === 'griffith' || p.role === 'allister' || p.isNpc;
    c.fillStyle = isMe ? '#80e0c0' : (isNpc ? 'rgba(150,150,156,0.85)' : (isBot ? 'rgba(150,150,156,0.5)' : '#e03a30'));
    const px = p.x * sx, py = p.y * sy;
    c.fillRect(px - 1, py - 1, 3, 3);
    if (isMe) {
      c.strokeStyle = '#80e0c0'; c.lineWidth = 1;
      c.strokeRect(px - 3, py - 3, 6, 6);
    }
  }
  // Middle NPCs — the lobby stations (armorer, tailor, registrar, etc.) as gray markers
  for (const st of (C.LOBBY.STATIONS || [])) {
    c.fillStyle = 'rgba(150,150,156,0.8)';
    c.fillRect(st.x * sx - 1, st.y * sy - 1, 2.5, 2.5);
  }
}

function _flashSensToast() {
  let t = document.getElementById('sens-toast');
  if (!t) {
    t = document.createElement('div'); t.id = 'sens-toast';
    t.style.cssText = 'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(10,14,22,.95);border:1px solid #e03a30;color:#fff;font:11px Courier New;padding:8px 16px;border-radius:4px;z-index:80;pointer-events:none;letter-spacing:.1em';
    document.body.appendChild(t);
  }
  t.textContent = 'SENSITIVITY ' + MOUSE_SENSITIVITY.toFixed(2);
  t.style.opacity = '1';
  clearTimeout(_flashSensToast._h);
  _flashSensToast._h = setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity 0.3s'; }, 800);
}

// ─── Settings panel ───────────────────────────────────────
let MOUSE_SENSITIVITY = parseFloat(localStorage.getItem('vz_sens') || '1.0');
function toggleSettingsPanel() {
  const p = document.getElementById('settings-panel');
  p.style.display = p.style.display === 'block' ? 'none' : 'block';
  if (p.style.display === 'block') {
    const slider = document.getElementById('sens-slider');
    slider.value = MOUSE_SENSITIVITY;
    document.getElementById('sens-val').textContent = MOUSE_SENSITIVITY.toFixed(2);
    slider.oninput = (e) => {
      MOUSE_SENSITIVITY = parseFloat(e.target.value);
      document.getElementById('sens-val').textContent = MOUSE_SENSITIVITY.toFixed(2);
      localStorage.setItem('vz_sens', MOUSE_SENSITIVITY);
    };
  }
}
window.toggleSettingsPanel = toggleSettingsPanel;

// ─── Chess ────────────────────────────────────────────────
let chessState = {board:null, turn:'w', last:null, seats:{w:null,b:null}};
let chessSelected = null; // {r, c}
let chessMyColor = null;  // 'w' | 'b' | null (spectator)
function _wireSocketChessAndRace() {
  if (!socket) return;
  socket.on('chessState', s => { chessState = s; chessSelected = null; _renderChess(); });
  socket.on('chessSeated', ({color}) => { chessMyColor = color; _renderChess(); });
  socket.on('chessFull', () => { chessMyColor = null; _cue && _cue('♛ BOTH SEATS TAKEN — SPECTATING', 'info'); _renderChess(); });
  socket.on('warpFlash', () => {
    _localPX = null; _localPY = null;
    const flash = document.createElement('div');
    flash.style.cssText = 'position:fixed;inset:0;background:radial-gradient(circle,rgba(224,58,48,0.6),rgba(0,0,0,0));z-index:90;pointer-events:none;transition:opacity 0.6s';
    document.body.appendChild(flash);
    setTimeout(() => flash.style.opacity = '0', 30);
    setTimeout(() => flash.remove(), 700);
  });
}
function toggleChess() {
  const p = document.getElementById('chess-panel');
  const opening = p.style.display !== 'block';
  p.style.display = opening ? 'block' : 'none';
  if (opening) { if (socket) socket.emit('chessSit'); _renderChess(); }
  else { if (socket) socket.emit('chessStand'); chessMyColor = null; chessSelected = null; }
}
window.toggleChess = toggleChess;
function chessReset() { if (confirm('Reset the board?')) socket.emit('chessReset'); }
window.chessReset = chessReset;
const CHESS_GLYPHS = {
  'wK':'♔','wQ':'♕','wR':'♖','wB':'♗','wN':'♘','wP':'♙',
  'bK':'♚','bQ':'♛','bR':'♜','bB':'♝','bN':'♞','bP':'♟',
};
// Solid silhouettes used for BOTH colours — colour is conveyed by fill + a contrasting outline,
// so a white piece (white body / black edge) and a black piece (black body / white edge) never mix up.
const CHESS_SHAPE = { K:'♚', Q:'♛', R:'♜', B:'♝', N:'♞', P:'♟' };
function _drawChessPiece(cx, cy, pc, cell) {
  const g = CHESS_SHAPE[pc[1]] || ''; if (!g) return;
  const white = pc[0] === 'w';
  ctx.font = `${Math.max(6, cell * 0.8) | 0}px serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round';
  // soft drop shadow so the piece sits on the square
  ctx.fillStyle = 'rgba(0,0,0,0.28)'; ctx.fillText(g, cx + 0.6, cy + 0.8);
  ctx.lineWidth = Math.max(1.6, cell * 0.12);
  ctx.strokeStyle = white ? '#07070a' : '#eef1f6';
  ctx.strokeText(g, cx, cy);
  ctx.fillStyle = white ? '#f7f9ff' : '#0e0e15';
  ctx.fillText(g, cx, cy);
}
// Flip mapping — the Black player sees the board from their own side (rank 8 nearest).
function _chessFlip() { return chessMyColor === 'b'; }
function _viewToBoard(vr, vc) { return _chessFlip() ? {r:7-vr, c:7-vc} : {r:vr, c:vc}; }
function _boardToView(r, c) { return _chessFlip() ? {vr:7-r, vc:7-c} : {vr:r, vc:c}; }
function _renderChess() {
  const canvas = document.getElementById('chess-canvas'); if (!canvas) return;
  const c = canvas.getContext('2d');
  const N = 40; // internal cell size, 8x40 = 320
  c.clearRect(0, 0, 320, 320);
  if (!chessState.board) return;
  const flip = _chessFlip();
  // Squares — TRUE high-contrast black & white (user spec: keep the board simple).
  for (let vr = 0; vr < 8; vr++) for (let vc = 0; vc < 8; vc++) {
    const {r, col} = (() => { const b = _viewToBoard(vr, vc); return {r:b.r, col:b.c}; })();
    const dark = (r + col) % 2 === 1;
    c.fillStyle = dark ? '#111114' : '#ececf0';
    c.fillRect(vc * N, vr * N, N, N);
  }
  // Hairline separators only (no neon grid — keep it clean)
  c.strokeStyle = 'rgba(128,128,136,0.14)'; c.lineWidth = 1;
  for (let i = 0; i <= 8; i++) {
    c.beginPath(); c.moveTo(i*N, 0); c.lineTo(i*N, 320); c.stroke();
    c.beginPath(); c.moveTo(0, i*N); c.lineTo(320, i*N); c.stroke();
  }
  // Last move — red frame (reads on both black & white squares)
  if (chessState.last) {
    const { fromR, fromC, toR, toC } = chessState.last;
    const f = _boardToView(fromR, fromC), t = _boardToView(toR, toC);
    c.strokeStyle = 'rgba(224,58,48,0.55)'; c.lineWidth = 2;
    c.strokeRect(f.vc * N + 1, f.vr * N + 1, N - 2, N - 2);
    c.strokeStyle = 'rgba(224,58,48,0.9)'; c.lineWidth = 2;
    c.strokeRect(t.vc * N + 1, t.vr * N + 1, N - 2, N - 2);
  }
  // Selection — red target frame with corner ticks (chessSelected stored in BOARD coords)
  if (chessSelected) {
    const v = _boardToView(chessSelected.r, chessSelected.c);
    const sx = v.vc * N, sy = v.vr * N;
    c.fillStyle = 'rgba(224,58,48,0.14)'; c.fillRect(sx, sy, N, N);
    c.strokeStyle = '#e03a30'; c.lineWidth = 2;
    const t = 9;
    for (const [ox,oy,dx,dy] of [[sx,sy,1,1],[sx+N,sy,-1,1],[sx,sy+N,1,-1],[sx+N,sy+N,-1,-1]]) {
      c.beginPath(); c.moveTo(ox, oy+dy*t); c.lineTo(ox, oy); c.lineTo(ox+dx*t, oy); c.stroke();
    }
  }
  // Coordinates oriented to the viewer (mid-gray reads on both black & white squares)
  c.fillStyle = 'rgba(150,150,158,0.7)'; c.font = '7px Courier New'; c.textAlign = 'left'; c.textBaseline = 'top';
  for (let i = 0; i < 8; i++) {
    const file = flip ? 'hgfedcba'[i] : 'abcdefgh'[i];
    const rank = flip ? String(i + 1) : String(8 - i);
    c.fillText(file, i*N+2, 311); c.fillText(rank, 2, i*N+2);
  }
  // Pieces — classic black & white with a contrasting outline (drawn in view space)
  for (let vr = 0; vr < 8; vr++) for (let vc = 0; vc < 8; vc++) {
    const b = _viewToBoard(vr, vc);
    const piece = chessState.board[b.r][b.c]; if (!piece) continue;
    const isWhite = piece[0] === 'w';
    const g = CHESS_SHAPE[piece[1]] || '?';
    const cxp = vc * N + N/2, cyp = vr * N + N/2 + 2;
    c.font = '30px serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.shadowBlur = 0;
    c.fillStyle = 'rgba(0,0,0,0.3)'; c.fillText(g, cxp + 1, cyp + 1.2);   // drop shadow
    c.lineWidth = 3.4; c.lineJoin = 'round';
    c.strokeStyle = isWhite ? '#08080c' : '#f2f4f8';
    c.strokeText(g, cxp, cyp);
    c.fillStyle = isWhite ? '#f6f8ff' : '#101018';
    c.fillText(g, cxp, cyp);
  }
  // Seat + turn HUD
  const ti = document.getElementById('chess-turn');
  if (ti) {
    const myTurn = chessMyColor && chessState.turn === chessMyColor;
    const youAre = chessMyColor === 'w' ? 'YOU: WHITE' : chessMyColor === 'b' ? 'YOU: BLACK' : 'SPECTATING';
    ti.textContent = (chessState.turn === 'w' ? 'WHITE' : 'BLACK') + ' TO MOVE' + (myTurn ? ' · YOUR MOVE' : '') + '   |   ' + youAre;
  }
  const seatEl = document.getElementById('chess-seats');
  if (seatEl && chessState.seats) {
    const w = chessState.seats.wName || '—', b = chessState.seats.bName || '—';
    seatEl.textContent = '♙ ' + w + '   vs   ♟ ' + b;
  }
}
{
  const canvas = document.getElementById('chess-canvas');
  if (canvas) {
    canvas.addEventListener('click', e => {
      if (!chessState.board) return;
      const rect = canvas.getBoundingClientRect();
      const vc = Math.floor(((e.clientX - rect.left) / rect.width) * 8);
      const vr = Math.floor(((e.clientY - rect.top) / rect.height) * 8);
      if (vc < 0 || vc > 7 || vr < 0 || vr > 7) return;
      const {r, c:col} = (() => { const b = _viewToBoard(vr, vc); return {r:b.r, c:b.c}; })();
      // Spectators can't move. Seated players may only move on their turn.
      const canPlay = chessMyColor && chessState.turn === chessMyColor;
      if (!chessSelected) {
        const piece = chessState.board[r][col];
        // Only select YOUR OWN colour (and only when it's your move).
        if (canPlay && piece && piece[0] === chessMyColor) chessSelected = {r, c:col};
      } else {
        if (r === chessSelected.r && col === chessSelected.c) { chessSelected = null; }
        else {
          socket.emit('chessMove', { fromR:chessSelected.r, fromC:chessSelected.c, toR:r, toC:col });
          chessSelected = null;
        }
      }
      _renderChess();
    });
  }
}

// ─── Send input ──────────────────────────────────────────
function _sendInput() {
  const me = snapshot.players.find(p => p.id === myId);
  if (!me) return;
  let dx = 0, dy = 0;
  if (isMobile) { dx = mDir.dx; dy = mDir.dy; }
  else {
    if (KEY['w'] || KEY['arrowup'])    dy -= 1;
    if (KEY['s'] || KEY['arrowdown'])  dy += 1;
    if (KEY['a'] || KEY['arrowleft'])  dx -= 1;
    if (KEY['d'] || KEY['arrowright']) dx += 1;
  }
  const ml = Math.hypot(dx, dy); if (ml > 1) { dx /= ml; dy /= ml; }
  let angle = 0;
  if (isMobile && (mFire.dx || mFire.dy)) angle = Math.atan2(mFire.dy, mFire.dx);
  else {
    // Apply sensitivity: amplify the cursor's offset from screen center before converting to world
    const cx = canvas.width / 2, cy = canvas.height / 2;
    const sx = cx + (mouse.x - cx) * MOUSE_SENSITIVITY;
    const sy = cy + (mouse.y - cy) * MOUSE_SENSITIVITY;
    const w = screenToWorld(sx, sy);
    angle = Math.atan2(w.y - me.y, w.x - me.x);
  }
  let shoot = mouse.down || (isMobile && (mFire.on || mFire.dx || mFire.dy));
  inp.dx = dx; inp.dy = dy; inp.angle = angle; inp.shoot = shoot;
  const now = Date.now();
  if (now - lastInputT > 16) {
    socket.emit('input', inp);
    lastInputT = now;
    inp.weapon = null;
    inp.jetpackToggle = false;
  }
}

// Client-side prediction — local player moves instantly, reconciles with server
function _updateLocalPrediction(me, dt) {
  if (!me) return;
  if (_localPX === null) { _localPX = me.x; _localPY = me.y; return; }
  // If respawned / teleported (big snap shift), reset
  const errX = me.x - _localPX, errY = me.y - _localPY;
  const err = Math.hypot(errX, errY);
  if (err > 60) { _localPX = me.x; _localPY = me.y; return; }
  // Apply input movement client-side (mirror server logic, simplified)
  if (me.alive && !me.inSeat && !me.dancing && !me.vehicleId && !me.dashing && !me.matchKey) {
    let mvx = inp.dx, mvy = inp.dy;
    const ml = Math.hypot(mvx, mvy);
    if (ml > 1) { mvx /= ml; mvy /= ml; }
    let speed = C.PLAYER.speed;
    if (me.jetpackOn) speed *= C.JETPACK.speedMul;
    if (me.raceMode && C.WATER_RACE?.speedMul) speed *= C.WATER_RACE.speedMul;
    _localPX += mvx * speed * dt;
    _localPY += mvy * speed * dt;
  } else if (me.vehicleId || me.dashing || me.matchKey) {
    // Defer to server pos
    _localPX = me.x; _localPY = me.y; return;
  }
  // Smooth reconciliation toward server
  _localPX += errX * 0.20;
  _localPY += errY * 0.20;
}

// ─── Main loop ───────────────────────────────────────────
let lastT = Date.now();
function loop() {
  requestAnimationFrame(loop);              // schedule next frame FIRST — a draw error can never freeze the game
  try {
    if (ctx.setTransform) ctx.setTransform(1, 0, 0, 1, 0, 0);   // clean base transform every frame (recovers from any mid-frame error)
  } catch (_) {}
  const now = Date.now();
  const dt = Math.min((now - lastT) / 1000, 0.05);
  const _frameMs = now - lastT;
  lastT = now;
  // Rolling average frame time drives an adaptive low-FX mode on weak devices / heavy scenes.
  _avgFrameMs = _avgFrameMs ? _avgFrameMs * 0.9 + _frameMs * 0.1 : _frameMs;
  // Adaptive low-FX with hysteresis: shed effects above 24ms (~42fps), only restore below 18ms
  // (~55fps), so shadows/effects don't flicker on/off right at the boundary.
  _lowFX = _lowFX ? (_avgFrameMs > 18) : (_avgFrameMs > 24);
  const me = snapshot.players.find(p => p.id === myId);

  if (!socket || !socket.connected || !myId || !me) return;

  let saved = false;
  try {
    _sendInput();
    // Guided tour takes over the camera if running; otherwise normal follow-cam
    if (!_updateTour()) _updateCamera(me);

    // Clear background first (unscaled)
    ctx.fillStyle = '#121215';   // world ground — lit concrete, not a tunnel
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Build interpolated draw snapshot
    const drawSnap = _interpolatedSnapshot();
    const walls = _getWalls();

    // Apply world-scale transform — spar zoom-in for fighters/spectators
    ctx.save(); saved = true;
    ctx.scale(cam.scale, cam.scale);

    // In a spar, clip everything to the spar room rect — a clean fixed frame, less overdraw.
    if (cam.focus && _focusRoom) {
      const r = _focusRoom;
      const cl = worldToScreen(r.x, r.y);
      ctx.beginPath();
      ctx.rect(cl.x, cl.y, r.w, r.h);
      ctx.clip();
    }

    _drawWorld(walls);
    for (const v of drawSnap.vehicles || []) {
      if (_visible(v.x, v.y, 50)) _drawVehicle(v);
    }
    // Real players are ALWAYS drawn (never lazy-loaded); only offscreen bots are culled.
    const drawList = [];
    for (const p of drawSnap.players) {
      if (p.onTrain) continue; // riding inside the train — hidden from the world
      const isBot = p.role === 'pk-bot' || p.role === 'kz-bot' || p.role === 'vault-bot' || p.role === 'range-dummy' || p.botMatch;
      if (isBot && !_visible(p.x, p.y, 60)) continue; // cull offscreen bots only
      drawList.push(p);
    }
    drawList.sort((a, b) => a.y - b.y);
    for (const p of drawList) _drawPlayer(p);
    _drawYukon(dt);
    _drawBullets();
    _drawSwings(dt);
    _drawEffects(dt);
    _drawFloats(dt);

    ctx.restore(); saved = false;

    // Cursor stays in screen space (no scale)
    if (!isMobile) _drawCursor();
    _drawPoolCueButton();
    _drawPoolFocus();
    _drawTrainHud(me);
    _drawVendUI(me);
    _drawConsumeUI(me);
  } catch (e) {
    if (saved) { try { ctx.restore(); } catch (_) {} }
    if (!window._loopErrLogged) { console.error('[render] recovered from error:', e); window._loopErrLogged = true; }
  }
}
loop();
