// server/game/GameRoom.js — v6
'use strict';
const C      = require('../../shared/constants');
const db     = require('../db');
const Player = require('./Player');
const Bot    = require('./Bot');
const Vault  = require('./Vault');
const Pool   = require('./Pool');
const Job    = require('./Job');
const { buildWalls, zoneOf, isSafe } = require('./Worldgen');
const { bulletHitsWall, firstWallHit, resolveWalls } = require('./Collision');

class GameRoom {
  constructor(io) {
    this.io = io;
    this.players = new Map();
    this.bullets = [];
    this.walls = buildWalls();
    this.wallsHigh = this.walls.filter(w => !w.low); // grenades ignore low cover, not real walls
    this.chatLog = [];

    this.matches = {};
    for (const key in C.SPAR_ROOMS) {
      this.matches[key] = {
        key, state:'idle', fighters:[], queue:[],
        cdVal:C.COUNTDOWN, cdTimer:1.0,
        matchTimer:0, resultTimer:0,
        lastWinner:null,
        championName:'', championStreak:0,
      };
    }

    this.vehicles = C.VEHICLE.spawn.map((p,i) => ({id:'veh_'+i, x:p.x, y:p.y, homeX:p.x, homeY:p.y, riderId:null, vx:0, vy:0, angle:0, spawnedAt:Date.now()}));

    this.bots = new Map(); // botId -> Bot instance, lives inside a match

    // Hourly PK Arena event — first one starts after the warmup interval
    this.pkEvent = { active:false, endsAt:0, nextAt:Date.now() + (C.PK_EVENT?.intervalMin || 60)*60*1000, scores:{}, names:{} };

    this._spawnRangeDummies();

    this.lobbySeats = [
      ...C.LOBBY.BAR_STOOLS.map((s,i) => ({id:'stool_'+i,    x:s.x,y:s.y, occupant:null, type:'stool',  kind:'lobby'})),
      ...C.LOBBY.BOOTHS.map((s,i)     => ({id:'booth_'+i,    x:s.x,y:s.y, occupant:null, type:'booth',  kind:'lobby'})),
    ];
    this.specSeats = [];
    for (const k in C.SPAR_ROOMS) {
      const r = C.SPAR_ROOMS[k];
      r.specSeats.forEach((s,i) => {
        this.specSeats.push({id:'spec_'+k+'_'+i, x:s.x, y:s.y, occupant:null, sparKey:k, type:'spec', kind:'spec', side:s.side || null});
      });
    }
    this.loungeSeats = C.UPPER_LOUNGE.LOUNGE_SEATS.map((s,i) => ({id:'lounge_'+i, x:s.x, y:s.y, occupant:null, type:'lounge', kind:'lounge'}));

    this.vault = new Vault(io);
    this._vaultWall = [{ ...C.VAULT_ZONE.vault }];   // solid tower footprint for player collision
    this.chess = this._initChess();
    this.chessMoveTurn = 'w';
    this.pool = new Pool();
    this.poolSeats = [null, null];
    // Transit: two trains on the same loop — one runs it forward, the other in reverse.
    this.trains = [];
    if (C.TRAIN && C.TRAIN.route && C.TRAIN.route.length > 1) {
      const R = C.TRAIN.route, N = R.length;
      // Reverse train starts at the stop physically farthest from the forward train, and already
      // mid-track, so the two stay well spread around the loop instead of meeting in sync.
      const stopIdx = R.map((n, i) => (n.stop ? i : -1)).filter(i => i >= 0);
      let t2 = stopIdx[0], far = -1;
      for (const i of stopIdx) { const d = Math.hypot(R[i].x - R[0].x, R[i].y - R[0].y); if (d > far) { far = d; t2 = i; } }
      const t2next = (t2 - 1 + N) % N;
      this.trains = [
        { id:'T1', dir:1,  seg:0,  t:0,   state:'dwell',  dwellT:C.TRAIN.dwell, x:R[0].x, y:R[0].y, ang:0, passengers:[] },
        { id:'T2', dir:-1, seg:t2, t:0.5, state:'moving', dwellT:0, x:(R[t2].x + R[t2next].x) / 2, y:(R[t2].y + R[t2next].y) / 2, ang:0, passengers:[] },
      ];
    }
    this.raceMatch = { state:'idle', queue:[], racers:[], startTime:0, finishOrder:[] };

    // Vault coin reward tick
    this.vaultCoinAccum = 0;

    // ── Ambient bots use the fixed layout: 4 in PK corners, 2 flanking the start area ──
    this._spawnPkBots();
    this._spawnKzWanderers();
    if (C.WANDER_BOTS) {
      this._spawnVaultBots(C.WANDER_BOTS.VAULT_COUNT);
    }
    this._spawnExhibition();   // the elite lounge duel

    this.lastTick = Date.now();
    this.interval = setInterval(() => {
      try { this._tick(); }
      catch (e) { if (!this._tickErrLogged || Date.now() - this._tickErrLogged > 5000) { console.error('[tick] recovered from error:', e && e.stack || e); this._tickErrLogged = Date.now(); } }
    }, 1000 / C.TICK_RATE);
    this.flushInterval = setInterval(() => db.flushVaultHoldTime(), 60000);
  }

  destroy() { clearInterval(this.interval); clearInterval(this.flushInterval); }

  addPlayer(sid, profile) {
    if (this.players.size >= C.MAX_PLAYERS) return false;
    const p = new Player(sid, profile);
    this.players.set(sid, p);
    if (p.squadId) {
      const sq = db.getSquad(p.squadId);
      if (sq) p.squadName = sq.name;
    }
    this._broadcastRoom();
    // New client needs the full identity set + full world state (vehicles/vault stream on
    // change only, so a joiner must be given the current values once).
    this._broadcastIdentities(true);
    this._vehHash = new Map();   // force next snapshot to include every vehicle
    this._vaultHash = null;      // ...and the vault
    return true;
  }

  removePlayer(sid) {
    const p = this.players.get(sid); if (!p) return;
    this._idDirty = true;
    if (p.accountEmail) {
      // Persist final state
      const acc = db.getAccount(p.accountEmail);
      if (acc) {
        acc.coins = p.coins;
        acc.wins = p.wins;
        acc.losses = p.losses;
        acc.pkKills = p.pkKills;
        db.saveAccount(p.accountEmail);
      }
    }
    this._freeAnySeat(p);
    this.chessStand(sid);   // release any chess seat this player held
    if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; }
    // Remove from race queue / racers
    this.raceMatch.queue = this.raceMatch.queue.filter(id => id !== sid);
    if (this.raceMatch.racers.includes(sid)) {
      this.raceMatch.racers = this.raceMatch.racers.filter(id => id !== sid);
      if (this.raceMatch.racers.length === 0) {
        this.raceMatch.state = 'idle'; this.raceMatch.finishOrder = [];
      }
      this._broadcastRaceState();
    }
    if (p.matchKey) {
      const m = this.matches[p.matchKey];
      if (m) {
        m.fighters = m.fighters.filter(id => id !== sid);
        m.queue = m.queue.filter(id => id !== sid);
        if (m.state === 'fighting' || m.state === 'countdown') this._endMatchByDisconnect(m, sid);
      }
    }
    this.players.delete(sid);
    this._broadcastRoom();
  }

  receiveInput(sid, inp) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.rateCheck('input')) return;
    p.input = {
      dx: Math.max(-1, Math.min(1, Number(inp.dx) || 0)),
      dy: Math.max(-1, Math.min(1, Number(inp.dy) || 0)),
      angle: Number(inp.angle) || 0,
      shoot: !!inp.shoot, reload: !!inp.reload, dash: !!inp.dash,
      weapon: inp.weapon || null,
    };
  }

  receiveChat(sid, text) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.rateCheck('chat')) return;
    // Open-world chat works EVERYWHERE (lobby, PK, vault). Only mid-spar fighters are muted.
    if (p.zone.type === 'spar' && p.role === 'fighter') return;
    const safe = String(text).slice(0,60).replace(/[<>]/g,'').trim();
    if (!safe) return;
    if (safe.toLowerCase() === '2step') {
      p.dancing = true; p.danceTimer = 4;
      p.chatBubble = '*2-steps*'; p.chatTimer = 4;
    } else {
      p.chatBubble = safe; p.chatTimer = 4.5;
    }
    const msg = {name:p.name, text:safe, accentColor:p.accentColor, ts:Date.now()};
    this.chatLog.push(msg);
    if (this.chatLog.length > 60) this.chatLog.shift();
    this.io.emit('chatMsg', msg);
  }

  receiveEmote(sid, key) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    const e = C.EMOTES.find(x => x.key === key);
    if (!e) return;
    if (e.dance) { p.dancing = true; p.danceTimer = 4; }
    p.emote = e; p.emoteTimer = 3;
    p.chatBubble = e.text; p.chatTimer = 3;
  }

  receiveDM(sid, targetId, text) {
    const from = this.players.get(sid), to = this.players.get(targetId);
    if (!from || !to) return;
    if (!from.rateCheck('dm')) return;
    const safe = String(text).slice(0,200).replace(/[<>]/g,'').trim();
    if (!safe) return;
    const msg = {fromId:sid, fromName:from.name, toId:targetId, toName:to.name, text:safe, ts:Date.now()};
    this.io.to(sid).emit('dm', msg);
    this.io.to(targetId).emit('dm', msg);
  }

  updateBio(sid, bio) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    p.bio = String(bio).slice(0,120).replace(/[<>]/g,'');
    if (p.accountEmail) db.updateProfile(p.accountEmail, {bio:p.bio});
  }

  updateAppearance(sid, d) {
    this._idDirty = true;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    const updates = {};
    if (d.gear !== undefined) {
      const g = C.GEAR_LADDER.find(x => x.id === d.gear);
      const ok = g && (
        g.id === 'none' ||
        (g.wins !== undefined && (p.wins || 0) >= g.wins) ||           // win-unlocked
        (g.shopItem && (p.owned || []).includes(g.shopItem))           // shop-bought hat
      );
      if (ok) { p.gear = d.gear; updates.gear = d.gear; }
    }
    // Colors: accept any safe 6-digit hex. (Validating against the palette meant an older
    // cached client silently had every change dropped — the change just never appeared.)
    const hex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
    if (d.bodyType) {
      const bt = (C.BODY_TYPES || []).find(t => t.id === d.bodyType);
      // Locked bodies (Griffith's suit) require an unlock: earned in-session by killing him,
      // or persisted on the account.
      const unlocked = bt && bt.locked
        ? (p.unlockedGriffith || (p.accountEmail && (db.getAccount(p.accountEmail)?.unlockedBodies || []).includes(d.bodyType)))
        : !!bt;
      if (unlocked) { p.bodyType = d.bodyType; updates.bodyType = d.bodyType; }
    }
    if (d.headType && (C.HEAD_TYPES || []).some(t => t.id === d.headType)) { p.headType = d.headType; updates.headType = d.headType; }
    if (hex(d.skinColor))   { p.skinColor = d.skinColor;     updates.skinColor = d.skinColor; }
    if (hex(d.hairColor))   { p.hairColor = d.hairColor;     updates.hairColor = d.hairColor; }
    if (hex(d.lapelColor))  { p.lapelColor = d.lapelColor;   updates.lapelColor = d.lapelColor; }
    if (d.hairStyle && (C.HAIR_STYLES || []).some(h => h.id === d.hairStyle)) { p.hairStyle = d.hairStyle; updates.hairStyle = d.hairStyle; }
    if (hex(d.bodyColor))   { p.bodyColor = d.bodyColor;     updates.bodyColor = d.bodyColor; }
    if (hex(d.accentColor)) { p.accentColor = d.accentColor; updates.accentColor = d.accentColor; }
    if (p.accountEmail && Object.keys(updates).length) db.updateProfile(p.accountEmail, updates);
  }

  // ── 8-Ball Pool ──────────────────────────────────────────────
  _tickPool(dt) {
    const P = C.POOL; if (!P) return;
    // Leaving the LOUNGE (or disconnecting) frees the seat — and resigns if a game is live.
    let freed = false;
    for (let i = 0; i < 2; i++) {
      const id = this.poolSeats[i]; if (!id || id === '__poolbot__') continue;
      const p = this.players.get(id);
      if (!p || !p.zone || p.zone.type !== 'upper') {
        if (this._poolLive() && this.pool.winner === null) { this._poolForfeit(i); }
        this._poolRelease(i); freed = true;
      }
    }
    const humans = this.poolSeats.filter(s => s && s !== '__poolbot__').length;
    if (humans === 0 && this.poolSeats.includes('__poolbot__')) { this.poolSeats = [null, null]; freed = true; }
    if (freed && (this.poolSeats[0] === null || this.poolSeats[1] === null) && this.pool.winner === null) { this.pool.reset(); this._poolPot = 0; this._poolWagered = false; }
    if (this.pool.phase === 'sim') this.pool.step(dt);
    // Bot's turn: think for a beat, then play a decent shot.
    if (this.poolSeats[this.pool.turn] === '__poolbot__' && this.pool.phase === 'aim' && this.pool.winner === null) {
      this._poolBotT = (this._poolBotT || 0) + dt;
      if (this._poolBotT > 1.3) { this._poolBotT = 0; this._poolBotShot(); }
    } else this._poolBotT = 0;
    // Shot clock — a human on turn has a minute to shoot (they can wander off and come back), else forfeit.
    if (this.pool.phase === 'aim' && this.pool.winner === null && this._poolLive()) {
      const turnId = this.poolSeats[this.pool.turn];
      if (turnId && turnId !== '__poolbot__') {
        const key = this.pool.turn + ':' + turnId + ':' + (this.pool.rev || 0);
        if (this._poolTurnKey !== key) { this._poolTurnKey = key; this._poolShotClock = P.shotClock; }
        this._poolShotClock -= dt;
        if (this._poolShotClock <= 0) this._poolForfeit(this.pool.turn);
      } else { this._poolShotClock = P.shotClock; this._poolTurnKey = null; }
    } else { this._poolTurnKey = null; this._poolShotClock = P.shotClock; }
    // Settle the game exactly once when it ends.
    if (this.pool.phase === 'over' && !this._poolSettled) { this._poolSettle(); this._poolSettled = true; }
    if (this.pool.phase !== 'over') this._poolSettled = false;
    if (this.pool.phase === 'over') {
      this._poolOverT = (this._poolOverT || 0) + dt;
      if (this._poolOverT > 7) { this.pool.reset(); this._poolOverT = 0; this._poolPot = 0; this._poolWagered = false; }
    } else this._poolOverT = 0;
  }
  setTyping(sid) { const p = this.players.get(sid); if (p) p._typingUntil = Date.now() + 3500; }
  buyConsumable(sid, id) {
    const p = this.players.get(sid), def = C.CONSUMABLES[id];
    if (!p || !def || !p.alive) return;
    if (!(C.VENDING || []).some(v => Math.hypot(p.x - v.x, p.y - v.y) < 74)) return;   // must be at a machine
    if ((p.coins || 0) < def.price) return;
    this._giveCoins(p, -def.price);
    p.consumables[id] = (p.consumables[id] || 0) + 1;
    if (p.accountEmail) db.updateProfile(p.accountEmail, { consumables: p.consumables });
    this._idDirty = true;
  }
  useConsumable(sid, id) {
    const p = this.players.get(sid), def = C.CONSUMABLES[id];
    if (!p || !def || !p.alive || !(p.consumables[id] > 0)) return;
    if (def.dormant) return;                       // ammo — inert for now
    if (def.heal) p.hp = Math.min(p.maxHP, p.hp + Math.round(p.maxHP * def.heal));
    if (def.speed) { p.speedBoostUntil = Date.now() + (def.speedDur || 30) * 1000; p.speedBoostMult = 1 + def.speed; }
    p._consumeGlowUntil = Date.now() + 3000; p._consumeGlowType = id;   // 3s visual signal
    p.consumables[id]--;
    if (p.accountEmail) db.updateProfile(p.accountEmail, { consumables: p.consumables });
    this._idDirty = true;
  }
  _giveCoins(p, delta) {
    if (!p || !delta) return;
    if (p.accountEmail) { const c = db.adjustCoins(p.accountEmail, delta); p.coins = (c !== false) ? c : Math.max(0, (p.coins || 0) + delta); }
    else p.coins = Math.max(0, (p.coins || 0) + delta);   // guests earn session coins
    this._idDirty = true;
  }
  _poolLive() { return !!(this.poolSeats[0] && this.poolSeats[1]); }
  _poolCoins(p, delta) {
    if (!p) return;
    if (p.accountEmail) { const c = db.adjustCoins(p.accountEmail, delta); p.coins = (c !== false) ? c : Math.max(0, (p.coins || 0) + delta); }
    else p.coins = Math.max(0, (p.coins || 0) + delta);
    this._idDirty = true;
  }
  _poolRelease(i) {
    const id = this.poolSeats[i]; this.poolSeats[i] = null;
    const p = id && id !== '__poolbot__' && this.players.get(id);
    if (p) { if (p._poolPrevWeapon !== undefined) { p.weapon = p._poolPrevWeapon; p._poolPrevWeapon = undefined; } if (p.seatKind === 'pool') this._freeAnySeat(p); this._broadcastRoom(); }
  }
  _poolForfeit(loserSeat) {
    if (this.pool.winner !== null) return;
    this.pool.winner = 1 - loserSeat; this.pool.phase = 'over'; this.pool.msg = 'RESIGNED';
    this._poolForfeited = true;
  }
  _poolSettle() {
    const w = this.pool.winner; if (w == null) return;
    const winId = this.poolSeats[w], loseId = this.poolSeats[1 - w];
    const winP = (winId && winId !== '__poolbot__') ? this.players.get(winId) : null;
    const loseP = (loseId && loseId !== '__poolbot__') ? this.players.get(loseId) : null;
    let potToWinner = 0;
    if (this._poolWagered) { potToWinner = this._poolPot; if (winP) this._poolCoins(winP, potToWinner); }
    this._poolPot = 0; this._poolWagered = false;
    if (winP) { winP.poolWins = (winP.poolWins || 0) + 1; if (winP.accountEmail) db.updateProfile(winP.accountEmail, { poolWins: winP.poolWins }); }
    if (loseP) { loseP.poolLosses = (loseP.poolLosses || 0) + 1; if (loseP.accountEmail) db.updateProfile(loseP.accountEmail, { poolLosses: loseP.poolLosses }); }
    this._idDirty = true;
    const resign = this._poolForfeited; this._poolForfeited = false;
    if (winP) this.io.to(winId).emit('poolResult', { won: true, coins: potToWinner ? potToWinner - (potToWinner / 2) : 0, resign, opp: loseP ? loseP.name : 'CPU' });
    if (loseP) this.io.to(loseId).emit('poolResult', { won: false, coins: this._poolWagered ? -C.POOL.ante : 0, resign, opp: winP ? winP.name : 'CPU' });
  }
  _poolStartGame() {
    this._poolPot = 0; this._poolWagered = false; this._poolSettled = false; this._poolForfeited = false;
    this._poolTurnKey = null; this._poolShotClock = C.POOL.shotClock;
    const [a, b] = this.poolSeats;
    const humans = [a, b].filter(s => s && s !== '__poolbot__');
    if (humans.length === 2) {                     // human vs human → both ante, winner takes the pot
      const ante = C.POOL.ante, pa = this.players.get(a), pb = this.players.get(b);
      if (pa && pb && (pa.coins || 0) >= ante && (pb.coins || 0) >= ante) {
        this._poolCoins(pa, -ante); this._poolCoins(pb, -ante);
        this._poolPot = ante * 2; this._poolWagered = true;
      }
    }
    this.pool.reset();
  }
  poolAddBot(sid) {
    const seat = this.poolSeats[0] === sid ? 0 : this.poolSeats[1] === sid ? 1 : -1;
    if (seat < 0) return;                       // requester must be seated
    const other = 1 - seat;
    if (this.poolSeats[other]) return;          // other seat occupied
    this.poolSeats[other] = '__poolbot__';
    this._poolStartGame();                       // vs CPU → no wager
  }
  _poolBotShot() {
    const pool = this.pool, P = C.POOL, R = P.ballR;
    const cue = pool.balls.find(b => b.n === 0 && !b.pot); if (!cue) return;
    const seat = pool.turn, g = pool.groups[seat];
    const segDist = (ax, ay, bx, by, px, py) => {
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1;
      let t = ((px - ax) * dx + (py - ay) * dy) / L2; t = Math.max(0, Math.min(1, t));
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    };
    if (pool.ballInHand) pool.placeCue(P.W * 0.28, P.H * 0.5 + (Math.random() - 0.5) * 24);
    let targets = pool.balls.filter(b => !b.pot && b.n !== 0 && (
      g === 'solid' ? (b.n >= 1 && b.n <= 7) : g === 'stripe' ? (b.n >= 9 && b.n <= 15) : (b.n !== 8)));
    if (g && targets.length === 0) targets = pool.balls.filter(b => !b.pot && b.n === 8);   // group cleared → the 8
    if (targets.length === 0) targets = pool.balls.filter(b => !b.pot && b.n !== 0);
    let best = null;
    for (const T of targets) for (const pk of pool.pockets) {
      const dtp = Math.hypot(pk.x - T.x, pk.y - T.y); if (dtp < 1) continue;
      const dxp = (pk.x - T.x) / dtp, dyp = (pk.y - T.y) / dtp;
      const G = { x: T.x - dxp * 2 * R, y: T.y - dyp * 2 * R };
      const dcg = Math.hypot(G.x - cue.x, G.y - cue.y); if (dcg < 1) continue;
      const cgx = (G.x - cue.x) / dcg, cgy = (G.y - cue.y) / dcg;
      const cut = cgx * dxp + cgy * dyp; if (cut < 0.35) continue;                          // too thin
      let blocked = false;
      for (const o of pool.balls) { if (o.pot || o === T || o === cue) continue;
        if (segDist(cue.x, cue.y, G.x, G.y, o.x, o.y) < R * 1.85 || segDist(T.x, T.y, pk.x, pk.y, o.x, o.y) < R * 1.85) { blocked = true; break; } }
      if (blocked) continue;
      const score = cut * 2.2 - dtp / 220 - dcg / 320;
      if (!best || score > best.score) best = { ang: Math.atan2(G.y - cue.y, G.x - cue.x), pw: Math.min(1, 0.42 + (dcg + dtp) / 540), score };
    }
    let ang, power;
    if (best) { ang = best.ang; power = best.pw; }
    else { const T = targets[0]; ang = Math.atan2(T.y - cue.y, T.x - cue.x); power = 0.5; }  // no clean line → nudge
    ang += (Math.random() - 0.5) * 0.05;                                                     // human-ish error
    power = Math.max(0.22, Math.min(1, power + (Math.random() - 0.5) * 0.07));
    pool.shoot(ang, power);
  }
  poolSit(sid) {
    const p = this.players.get(sid); if (!p || !p.zone || p.zone.type !== 'upper') return;
    if (this.poolSeats[0] === sid || this.poolSeats[1] === sid) return;   // already seated
    let seat = -1;
    if (this.poolSeats[0] === null) seat = 0; else if (this.poolSeats[1] === null) seat = 1;
    if (seat < 0) return;                                                 // table full
    this.poolSeats[seat] = sid;
    // Auto-equip the cue and stand them at the post facing the table (they can still walk off).
    if (p._poolPrevWeapon === undefined) p._poolPrevWeapon = p.weapon;
    p.weapon = 'cue';
    const post = (C.POOL.seats || [])[seat];
    if (post) { const PT = C.UPPER_LOUNGE.POOL_TABLE; p.x = post.x; p.y = post.y; p.angle = Math.atan2((PT.y + PT.h / 2) - p.y, (PT.x + PT.w / 2) - p.x); }
    this._idDirty = true;
    if (this.poolSeats[0] && this.poolSeats[1]) this._poolStartGame();    // both in → ante + rack
    else this.pool.reset();
  }
  poolStand(sid) {                                    // LEAVE = resign if a game is live
    const seat = this.poolSeats[0] === sid ? 0 : this.poolSeats[1] === sid ? 1 : -1;
    if (seat < 0) return;
    if (this._poolLive() && this.pool.winner === null) { this._poolForfeit(seat); this._poolSettle(); this._poolSettled = true; }
    this._poolRelease(seat);
    if (this.poolSeats[0] === null || this.poolSeats[1] === null) { if (this.pool.winner === null) this.pool.reset(); this._poolPot = 0; this._poolWagered = false; }
  }
  poolShoot(sid, d) {
    if (!d || this.poolSeats[this.pool.turn] !== sid) return;
    const ang = +d.angle, pow = +d.power;
    if (!isFinite(ang) || !isFinite(pow)) return;
    const p = this.players.get(sid); if (p) { p.angle = ang; p._swingT = 0.18; }   // visible cue swing to onlookers
    this.pool.shoot(ang, pow);
  }
  poolPlace(sid, d) {
    if (!d || this.poolSeats[this.pool.turn] !== sid) return;
    this.pool.placeCue(+d.x, +d.y);
  }
  poolReset(sid) {
    if (this.poolSeats[0] === sid || this.poolSeats[1] === sid) { this.pool.reset(); this._poolOverT = 0; }
  }

  // ── VAULTZONE TRANSIT ──────────────────────────────────────────
  _tickTrains(dt) {
    const T = C.TRAIN; if (!T || !this.trains.length) return;
    const R = T.route, N = R.length;
    for (const tr of this.trains) {
      if (tr.state === 'dwell') {
        const st = R[tr.seg]; tr.x = st.x; tr.y = st.y;
        tr.dwellT -= dt;
        if (tr.dwellT <= 0) { tr.state = 'moving'; tr.t = 0; }
      } else {
        const dir = tr.dir || 1;
        const nextSeg = (tr.seg + dir + N) % N;
        const a = R[tr.seg], b = R[nextSeg];
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
        tr.ang = Math.atan2(dy, dx);
        tr.t += (T.speed * dt) / len;
        if (tr.t >= 1) {
          tr.seg = nextSeg; tr.x = b.x; tr.y = b.y;
          if (R[tr.seg].stop) { tr.state = 'dwell'; tr.dwellT = T.dwell; }  // stations dwell; bends pass through
          else tr.t = 0;
        } else { tr.x = a.x + dx * tr.t; tr.y = a.y + dy * tr.t; }
      }
      if (tr.passengers.length) {
        tr.passengers = tr.passengers.filter(id => { const p = this.players.get(id); return p && p.onTrain === tr.id; });
        for (const id of tr.passengers) { const p = this.players.get(id); if (p) { p.x = tr.x; p.y = tr.y; } }
      }
    }
  }
  trainBoard(sid) {
    const p = this.players.get(sid); if (!p || p.onTrain) return;
    if (p.matchKey || p.inSeat) return;
    const T = C.TRAIN; if (!T) return;
    for (const tr of this.trains) {
      if (tr.state !== 'dwell') continue;
      if (Math.hypot(p.x - tr.x, p.y - tr.y) > T.boardR) continue;
      p.onTrain = tr.id; p.x = tr.x; p.y = tr.y;
      if (!tr.passengers.includes(sid)) tr.passengers.push(sid);
      this._idDirty = true;
      return;
    }
  }
  trainExit(sid) {
    const p = this.players.get(sid); if (!p || !p.onTrain) return;
    const tr = this.trains.find(t => t.id === p.onTrain);
    if (!tr || tr.state !== 'dwell') return;
    const st = C.TRAIN.route[tr.seg];
    p.onTrain = null; p.x = st.x; p.y = st.y + 22;             // step onto the platform
    tr.passengers = tr.passengers.filter(id => id !== sid);
    this._idDirty = true;
  }
  _trainOf(sid) { return this.trains.find(t => t.id === (this.players.get(sid)?.onTrain)); }

  // ── Chess ────────────────────────────────────────────────────
  // Two players lock onto the board — one White, one Black. Each may only move their own
  // colour, and only on their turn. Seats free up when a player leaves or stands.
  _initChess() {
    // Standard starting position. board[row][col], row 0 = black back rank.
    const back = ['R','N','B','Q','K','B','N','R'];
    const board = [];
    board.push(back.map(p => 'b' + p));            // row 0 — black back rank
    board.push(Array(8).fill('bP'));               // row 1 — black pawns
    for (let r = 2; r < 6; r++) board.push(Array(8).fill(null));
    board.push(Array(8).fill('wP'));               // row 6 — white pawns
    board.push(back.map(p => 'w' + p));            // row 7 — white back rank
    return board;
  }
  _chessSeats() { return (this._chessPlayers = this._chessPlayers || { w: null, b: null }); }
  _chessBroadcast(last) {
    const s = this._chessSeats();
    const nameOf = c => { const p = s[c] && this.players.get(s[c]); return p ? p.name : null; };
    this.io.emit('chessState', {
      board: this.chess, turn: this.chessMoveTurn, last: last || null,
      seats: { w: s.w, b: s.b, wName: nameOf('w'), bName: nameOf('b') },
    });
  }
  // Sit down at the board: take an open colour (White first). Returns the assigned colour.
  chessSit(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.zone || p.zone.type !== 'upper') return;                      // must be in the lounge
    const s = this._chessSeats();
    if (s.w === sid || s.b === sid) { this._chessBroadcast(); return; }   // already seated
    let color = null;
    if (!s.w) { s.w = sid; color = 'w'; }
    else if (!s.b) { s.b = sid; color = 'b'; }
    else { this.io.to(sid).emit('chessFull'); return; }                  // both seats taken
    p._chessColor = color;
    // Pin the player into the chair across the board, facing it (so bystanders see a real match).
    const seats = C.LOBBY.CHESS_SEATS || [];
    const seatPos = color === 'w' ? seats[0] : seats[1];
    if (seatPos) {
      this._freeAnySeat(p);
      p.x = seatPos.x; p.y = seatPos.y;
      p.inSeat = true; p.seatKind = 'chess'; p.seatId = 'chess_' + color;
      p._chessFacing = color === 'w' ? 0 : Math.PI;   // white on the left faces right, black faces left
      p.angle = p._chessFacing;
      this._broadcastRoom();
    }
    this.io.to(sid).emit('chessSeated', { color });
    this._chessBroadcast();
  }
  chessStand(sid) {
    const s = this._chessSeats();
    let changed = false;
    if (s.w === sid) { s.w = null; changed = true; }
    if (s.b === sid) { s.b = null; changed = true; }
    const p = this.players.get(sid);
    if (p) { p._chessColor = null; if (p.seatKind === 'chess') { this._freeAnySeat(p); this._broadcastRoom(); } }
    if (changed) this._chessBroadcast();
  }
  chessReset(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    // only a seated player may reset
    const s = this._chessSeats();
    if (s.w !== sid && s.b !== sid) return;
    this.chess = this._initChess(); this.chessMoveTurn = 'w';
    this._chessBroadcast();
  }
  _chessLegal(b, fr, fc, tr, tc) {
    const piece = b[fr][fc]; if (!piece) return false;
    if (fr === tr && fc === tc) return false;
    const color = piece[0], type = piece[1];
    const tgt = b[tr][tc];
    if (tgt && tgt[0] === color) return false;               // no friendly capture
    const dr = tr - fr, dc = tc - fc, adr = Math.abs(dr), adc = Math.abs(dc);
    const clear = () => {                                     // path between, exclusive
      const sr = Math.sign(dr), sc = Math.sign(dc);
      let r = fr + sr, c = fc + sc;
      while (r !== tr || c !== tc) { if (b[r][c]) return false; r += sr; c += sc; }
      return true;
    };
    switch (type) {
      case 'P': {
        const dir = color === 'w' ? -1 : 1, start = color === 'w' ? 6 : 1;
        if (dc === 0 && dr === dir && !tgt) return true;                        // step
        if (dc === 0 && dr === 2 * dir && fr === start && !tgt && !b[fr + dir][fc]) return true; // double
        if (adc === 1 && dr === dir && tgt && tgt[0] !== color) return true;    // capture
        return false;
      }
      case 'N': return (adr === 2 && adc === 1) || (adr === 1 && adc === 2);
      case 'B': return adr === adc && clear();
      case 'R': return ((dr === 0) !== (dc === 0)) && clear();
      case 'Q': return ((adr === adc) || ((dr === 0) !== (dc === 0))) && clear();
      case 'K': return adr <= 1 && adc <= 1;
    }
    return false;
  }

  chessMove(sid, {fromR, fromC, toR, toC}) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (![fromR, fromC, toR, toC].every(v => Number.isInteger(v) && v >= 0 && v < 8)) return;
    const piece = this.chess[fromR][fromC]; if (!piece) return;
    const color = piece[0];
    // Seat enforcement: you must be seated on THIS colour to move it. (If nobody has
    // claimed seats yet — e.g. a solo player poking the board — allow open play.)
    const s = this._chessSeats();
    const seated = s.w || s.b;
    if (seated) {
      if (s[color] !== sid) return;                          // not your colour
    }
    if (color !== this.chessMoveTurn) return;                // must be your turn
    if (!this._chessLegal(this.chess, fromR, fromC, toR, toC)) return; // enforce real rules
    const captured = this.chess[toR][toC];               // piece being taken (if any)
    this.chess[toR][toC] = piece;
    this.chess[fromR][fromC] = null;
    // auto-promote pawn reaching the far rank
    if (piece[1] === 'P' && (toR === 0 || toR === 7)) this.chess[toR][toC] = color + 'Q';
    if (captured && captured[1] === 'K') { this._chessSettle(color, { fromR, fromC, toR, toC }); return; }  // king taken → game over
    this.chessMoveTurn = color === 'w' ? 'b' : 'w';
    this._chessBroadcast({fromR, fromC, toR, toC});
  }
  _chessSettle(winColor, last) {
    const s = this._chessSeats();
    const winId = winColor === 'w' ? s.w : s.b, loseId = winColor === 'w' ? s.b : s.w;
    const winP = winId && this.players.get(winId), loseP = loseId && this.players.get(loseId);
    if (winP && loseP) {   // only rank real 2-player games
      winP.chessWins = (winP.chessWins || 0) + 1; if (winP.accountEmail) db.updateProfile(winP.accountEmail, { chessWins: winP.chessWins });
      loseP.chessLosses = (loseP.chessLosses || 0) + 1; if (loseP.accountEmail) db.updateProfile(loseP.accountEmail, { chessLosses: loseP.chessLosses });
      this._idDirty = true;
      this.io.to(winId).emit('chessResult', { won: true, opp: loseP.name });
      this.io.to(loseId).emit('chessResult', { won: false, opp: winP.name });
    }
    this._chessBroadcast(last);
    // fresh board shortly after
    setTimeout(() => { this.chess = this._initChess(); this.chessMoveTurn = 'w'; this._chessBroadcast(); }, 4000);
  }




  _tickWarps() {
    if (!C.PK.vaultWarp || !C.VAULT_ZONE.spawns) return;
    const w = C.PK.vaultWarp;
    for (const [, p] of this.players) {
      if (!p.alive || p.vehicleId || p.matchKey || p.inSeat) continue;
      if (p.x >= w.x && p.x <= w.x + w.w && p.y >= w.y && p.y <= w.y + w.h) {
        // Teleport to vault zone (north entry side)
        const spawns = C.VAULT_ZONE.spawns;
        const sp = spawns[Math.floor(Math.random() * spawns.length)];
        p.x = sp.x; p.y = sp.y;
        p.velX = 0; p.velY = 0;
        this.io.to(p.id).emit('warpFlash');
      }
    }
  }

  // ── Water Race ────────────────────────────────────────────────
  joinRaceQueue(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!C.WATER_RACE) return;
    if (this.raceMatch.queue.includes(sid) || this.raceMatch.racers.includes(sid)) return;
    if (p.matchKey || p.vehicleId || p.inSeat) return;
    this.raceMatch.queue.push(sid);
    this._broadcastRaceState();
    this._tryStartRace();
  }
  leaveRaceQueue(sid) {
    this.raceMatch.queue = this.raceMatch.queue.filter(id => id !== sid);
    this._broadcastRaceState();
  }
  _tryStartRace() {
    if (!C.WATER_RACE) return;
    const R = C.WATER_RACE;
    if (this.raceMatch.state !== 'idle') return;
    const avail = this.raceMatch.queue.filter(sid => { const p = this.players.get(sid); return p; });
    if (avail.length < R.minPlayers) return;
    const take = Math.min(R.maxPlayers, avail.length);
    this.raceMatch.racers = avail.slice(0, take);
    this.raceMatch.queue = this.raceMatch.queue.filter(sid => !this.raceMatch.racers.includes(sid));
    this.raceMatch.racers.forEach((sid, idx) => {
      const p = this.players.get(sid); if (!p) return;
      const lane = R.lanes[idx % R.lanes.length];
      p.x = lane.x; p.y = lane.y;
      p.raceMode = true;
    });
    this.raceMatch.state = 'racing';
    this.raceMatch.startTime = Date.now();
    this.raceMatch.finishOrder = [];
    this._broadcastRaceState();
  }
  _broadcastRaceState() {
    this.io.emit('raceState', {
      state: this.raceMatch.state,
      queueIds: this.raceMatch.queue,
      racerIds: this.raceMatch.racers,
      finishOrder: this.raceMatch.finishOrder,
      timeLeft: this.raceMatch.state === 'racing' ? Math.max(0, C.WATER_RACE.duration - (Date.now() - this.raceMatch.startTime) / 1000) : 0,
    });
  }

  // ── Seats ────────────────────────────────────────────────────
  sitDown(sid, seatId) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    // Find seat in any pool
    let seat = this.lobbySeats.find(s => s.id === seatId)
            || this.specSeats.find(s => s.id === seatId)
            || this.loungeSeats.find(s => s.id === seatId);
    if (!seat || seat.occupant) return;
    // Validate zone
    if (seat.kind === 'lobby' && p.zone.type !== 'lobby') return;
    if (seat.kind === 'spec' && p.zone.type !== 'lobby') return; // spec seats are physically in lobby (south of spar rooms)
    if (seat.kind === 'lounge' && p.zone.type !== 'upper') return;
    this._freeAnySeat(p);
    seat.occupant = sid;
    p.inSeat = true; p.seatId = seatId; p.seatKind = seat.kind;
    p.spectatingSpar = (seat.kind === 'spec') ? seat.sparKey : null;
    p.x = seat.x; p.y = seat.y;
    this._broadcastRoom();
  }

  standUp(sid) { const p = this.players.get(sid); if (!p) return; this._freeAnySeat(p); this._broadcastRoom(); }

  _freeAnySeat(p) {
    if (!p.seatId) { p.inSeat = false; p.spectatingSpar = null; return; }
    for (const pool of [this.lobbySeats, this.specSeats, this.loungeSeats]) {
      const s = pool.find(x => x.id === p.seatId);
      if (s && s.occupant === p.id) { s.occupant = null; break; }
    }
    p.inSeat = false; p.seatId = null; p.seatKind = null; p.spectatingSpar = null;
  }

  // ── Vehicles ─────────────────────────────────────────────────
  _tickVehicles() {
    const now = Date.now();
    const TTL = (C.VEHICLE.ttlMin || 15) * 60 * 1000;
    for (const v of this.vehicles) {
      if (now - v.spawnedAt < TTL) continue;
      if (v.riderId) {
        const rp = this.players.get(v.riderId);
        if (rp) rp.vehicleId = null;
        v.riderId = null;
      }
      v.x = v.homeX; v.y = v.homeY; v.vx = 0; v.vy = 0; v.angle = 0;
      v.spawnedAt = now;
    }
  }

  mountVehicle(sid, vid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) return;
    const v = this.vehicles.find(v => v.id === vid);
    if (!v || v.riderId) return;
    if (Math.hypot(p.x - v.x, p.y - v.y) > 50) return;
    v.riderId = sid; p.vehicleId = vid;
  }
  dismountVehicle(sid) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.vehicleId) return;
    const v = this.vehicles.find(v => v.id === p.vehicleId);
    if (v) { v.riderId = null; v.vx = 0; v.vy = 0; }
    p.vehicleId = null;
  }

  // ── Spar queue ───────────────────────────────────────────────
  _spawnRangeDummies() {
    const gr = C.GUN_RANGE; if (!gr || !gr.targets) return;
    gr.targets.forEach((t, i) => {
      const bot = new Bot('lobby', {x:t.x, y:t.y}, 'easy');
      bot.role = 'range-dummy';
      bot.mode = 'dummy';
      bot.matchKey = null;
      bot.maxHP = 100; bot.hp = 100;
      bot.name = 'TARGET';
      bot.weapon = 'pistol';
      this.bots.set(bot.id, bot);
    });
  }
  // A player who is fair game in the open map (killzone) — not in a spar, not in the safe bubble.
  // Solid vault tower — push any entity fully out of its footprint, to the nearest edge.
  // Handles the "center inside the rect" case that the generic circle-rect resolve can't.
  _pushOutOfVault(e) {
    const v = C.VAULT_ZONE.vault, r = C.PLAYER.radius;
    if (e.x > v.x - r && e.x < v.x + v.w + r && e.y > v.y - r && e.y < v.y + v.h + r) {
      const dl = e.x - (v.x - r), dr = (v.x + v.w + r) - e.x;
      const dt = e.y - (v.y - r), db2 = (v.y + v.h + r) - e.y;
      const mn = Math.min(dl, dr, dt, db2);
      if (mn === dl) e.x = v.x - r; else if (mn === dr) e.x = v.x + v.w + r;
      else if (mn === dt) e.y = v.y - r; else e.y = v.y + v.h + r;
    }
  }

  _openWorld(p) {
    return !!p && p.alive && !p.matchKey && !p.inSeat && !p.spectatingSpar && p.zone && p.zone.type !== 'spar' && !isSafe(p.x, p.y);
  }

  // Grant XP and announce rank-ups.
  _awardXp(p, amount) {
    if (!p || !amount) return;
    const before = C.rankFor(p.xp).level;
    p.xp = (p.xp || 0) + amount;
    if (p.accountEmail) db.incrementStat(p.accountEmail, 'xp', amount);
    const after = C.rankFor(p.xp);
    if (after.level > before) {
      this.io.to(p.id).emit('rankUp', { rank: after });
      this.io.emit('chat', { system:true, text:`★ ${p.name} reached ${after.name}!`, color: after.color });
    }
  }

  // Cyber-shield (Aegis) and Dual-Saber deflection. Returns true if the victim deflects the
  // incoming bullet (no damage). Aegis: every 5th hit (a Peter Thiel counts as 2.5, so every
  // 2nd sniper shot). Saber: deflects any bullet arriving from the front arc.
  _deflectsBullet(p, b) {
    if (!p || !b) return false;
    if (p.weapon === 'aegis') {
      const w = C.WEAPONS.aegis;
      const need = w.shieldEvery || 5;
      // Peter Thiel rounds charge the shield faster (2 sniper shots trip it)
      p._shieldAccum = (p._shieldAccum || 0) + (b.weapon === 'sniper' ? need / 2 : 1);
      if (p._shieldAccum >= need) { p._shieldAccum = 0; return true; }
      return false;
    }
    if (p.weapon === 'saber') {
      // Deflect if the player is facing toward the incoming round (front arc).
      const toBullet = Math.atan2(b.y - p.y, b.x - p.x);
      const d = Math.atan2(Math.sin(p.angle - toBullet), Math.cos(p.angle - toBullet));
      return Math.abs(d) < 1.35;   // ~±77° front arc
    }
    return false;
  }

  // Vampire lifesteal — heal the shooter a subtle amount of the damage dealt.
  _lifesteal(b, dmg) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.lifesteal) return;
    const shooter = this.players.get(b.ownerId);
    if (!shooter || !shooter.alive) return;
    const heal = Math.round(dmg * w.lifesteal);
    shooter.hp = Math.min(shooter.maxHP, shooter.hp + heal);
    if (heal > 0) this.io.to(shooter.id).emit('lifesteal', { amount: heal });
  }

  // On a confirmed hit: Leech steals ammo back; Tempo builds its fire-rate streak.
  _onWeaponHit(b) {
    const w = C.WEAPONS[b.weapon];
    if (!w) return;
    const shooter = this.players.get(b.ownerId);
    if (!shooter) return;
    if (w.ammoSteal) {
      shooter.ammo = Math.min(w.magazine, (shooter.ammo || 0) + w.ammoSteal);
      this.io.to(shooter.id).emit('ammoLeech', { ammo: shooter.ammo });
    }
    if (w.tempo) {
      shooter._tempoStacks = Math.min(20, (shooter._tempoStacks || 0) + 1);
      shooter._tempoPending = Math.max(0, (shooter._tempoPending || 0) - 1);
      this.io.to(shooter.id).emit('tempo', { stacks: shooter._tempoStacks });
    }
    // SURGE — each landed hit ramps your move speed (capped); Player.tick decays it.
    if (w.speedOnHit) {
      shooter._surgeBoost = Math.min(w.surgeMax || 0.5, (shooter._surgeBoost || 0) + w.speedOnHit);
    }
    // JAMMER — every 3rd landed shot slams the victim's gun into an immediate reload.
    if (w.jam) {
      shooter._jamHits = (shooter._jamHits || 0) + 1;
      if (shooter._jamHits >= w.jam.every) {
        shooter._jamHits = 0;
        const v = this._lastHitVictim;
        const vw = v && C.WEAPONS[v.weapon];
        if (v && vw && vw.magazine > 0 && !v.reloading) {
          v.reloading = true;
          v.reloadTimer = vw.reloadTime;
          v.ammo = 0;
          if (v.id && this.players.has(v.id)) this.io.to(v.id).emit('jammed', {});
          this.io.emit('jamHit', { id: v.id, x: Math.round(v.x), y: Math.round(v.y) });
        }
      }
    }
  }

  // Scrambler — briefly invert the victim's movement input.
  _applyScramble(b, victim) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.scramble || !victim) return;
    victim._scrambleUntil = Date.now() + w.scramble * 1000;
    if (victim.id) this.io.to(victim.id).emit('scrambled', {});
  }

  // Shoulder turret — ALWAYS ON while the Sentinel is equipped. It independently acquires the
  // nearest valid enemy in range and fires on its own, so you fight with your hand gun while
  // it chips away. It cannot be aimed, has its own spread, and needs a brief warmup on a new
  // target, which is what keeps the combo strong rather than oppressive.
  _tickTurrets(dt) {
    for (const [, p] of this.players) {
      // Any weapon whose def carries an always-on turret (Sentinel, Siphon).
      const wdef = C.WEAPONS[p.weapon];
      if (!wdef?.turret?.alwaysOn || !p.alive || p.inSeat) { p._turretTarget = null; continue; }
      // Never fire before the bell — no shooting during a spar countdown / round break.
      if (p.matchKey) {
        const ms = this.matches[p.matchKey]?.state;
        if (ms !== 'fighting') { p._turretTarget = null; p._turretWarm = 0; continue; }
      }
      // The turret is a COMPANION, not an autopilot: it engages while you're actively firing
      // your own weapon, and keeps covering you for a trailing window after your last shot
      // (3s on Sentinel/Siphon via def.turret.linger) before going cold.
      const engaged = (p.input && p.input.shoot) || (Date.now() - (p._lastFireT || 0) < (wdef.turret.linger || 0.7) * 1000);
      if (!engaged) { p._turretTarget = null; p._turretWarm = 0; continue; }
      const T = wdef.turret;
      p._turretCd = (p._turretCd || 0) - dt;

      // acquire nearest valid enemy
      let best = null, bd = T.range * T.range;
      const consider = (e) => {
        if (!e || !e.alive || e.id === p.id) return;
        const dx = e.x - p.x, dy = e.y - p.y, d2 = dx*dx + dy*dy;
        if (d2 >= bd) return;
        // don't shoot through walls
        if (bulletHitsWall(p.x, p.y, e.x, e.y, this.walls) !== null) return;
        bd = d2; best = e;
      };
      for (const [, o] of this.players) { if (this._combatValid(p, o).ok) consider(o); }
      for (const [, bot] of this.bots) {
        const sameMatch = bot.matchKey && bot.matchKey === p.matchKey;
        const openWorld = !p.matchKey && (p.zone.type === 'pk' || p.zone.type === 'vault' || p.zone.type === 'lobby');
        if (sameMatch || (openWorld && this._openWorld(p))) consider(bot);
      }

      // warmup when switching targets — no instant snap onto a new face
      if (!best) { p._turretTarget = null; p._turretWarm = 0; continue; }
      if (p._turretTarget !== best.id) { p._turretTarget = best.id; p._turretWarm = T.warmup; }
      if (p._turretWarm > 0) { p._turretWarm -= dt; continue; }
      if (p._turretCd > 0) continue;

      p._turretCd = 1 / T.rate;
      const base = Math.atan2(best.y - p.y, best.x - p.x);
      const ang = base + (Math.random()*2 - 1) * T.spread;
      // muzzle sits on the shoulder, offset perpendicular to the aim
      const ox = Math.cos(base + Math.PI/2) * 7, oy = Math.sin(base + Math.PI/2) * 7;
      this.bullets.push({
        id: (this._turretBid = (this._turretBid || 0) + 1) + 900000, ownerId: p.id,
        x: p.x + ox + Math.cos(ang) * 10, y: p.y + oy + Math.sin(ang) * 10,
        vx: Math.cos(ang) * 1250, vy: Math.sin(ang) * 1250,
        damage: T.damage, lifetime: C.BULLET_LIFETIME, weapon: p.weapon === 'siphon' ? 'siphon_shot' : (p.weapon === 'mirage' ? 'mirage_shot' : 'turret_shot'),
        bouncesLeft: 0, ignoreRect: null, age: 0,
      });
      this.io.emit('turretFire', { id: p.id, x: Math.round(p.x + ox), y: Math.round(p.y + oy), a: Math.round(ang*100)/100, s: p.weapon === 'siphon' ? 1 : (p.weapon === 'mirage' ? 2 : 0) });
    }
    // ── GRIFFITH's shoulder turret — the only bot with one. Tracks his mark on its own. ──
    for (const [, bot] of this.bots) {
      if (bot.role !== 'griffith' || !bot.alive) continue;
      const T = C.WEAPONS[bot.weapon]?.turret;
      if (!T) continue;
      const mark = this.players.get(bot.huntId);
      if (!mark || !mark.alive) { bot._turretWarm = 0; continue; }
      const dx = mark.x - bot.x, dy = mark.y - bot.y;
      if (dx*dx + dy*dy > T.range * T.range) { bot._turretWarm = T.warmup; continue; }
      if (bulletHitsWall(bot.x, bot.y, mark.x, mark.y, this.walls) !== null) continue;
      if ((bot._turretWarm = (bot._turretWarm ?? T.warmup) - dt) > 0) continue;
      bot._turretCd = (bot._turretCd || 0) - dt;
      if (bot._turretCd > 0) continue;
      bot._turretCd = 1 / T.rate;
      const base = Math.atan2(dy, dx);
      const ang = base + (Math.random()*2 - 1) * T.spread;
      const ox = Math.cos(base + Math.PI/2) * 7, oy = Math.sin(base + Math.PI/2) * 7;
      this.bullets.push({
        id: (this._turretBid = (this._turretBid || 0) + 1) + 900000, ownerId: bot.id,
        x: bot.x + ox + Math.cos(ang) * 10, y: bot.y + oy + Math.sin(ang) * 10,
        vx: Math.cos(ang) * 1250, vy: Math.sin(ang) * 1250,
        damage: T.damage, lifetime: C.BULLET_LIFETIME, weapon: 'siphon_shot',
        bouncesLeft: 0, ignoreRect: null, age: 0,
      });
      this.io.emit('turretFire', { id: bot.id, x: Math.round(bot.x + ox), y: Math.round(bot.y + oy), a: Math.round(ang*100)/100, s: 1 });
    }
  }

  // A Tempo round that expired/hit a wall = a miss → reset the streak.
  _onWeaponMiss(b) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.tempo) return;
    const shooter = this.players.get(b.ownerId);
    if (!shooter) return;
    shooter._tempoPending = Math.max(0, (shooter._tempoPending || 0) - 1);
    if (shooter._tempoStacks) {
      shooter._tempoStacks = 0;
      this.io.to(shooter.id).emit('tempo', { stacks: 0 });
    }
  }

  // Cryo slow — briefly reduce the victim's move speed.
  _applySlow(b, victim) {
    const w = C.WEAPONS[b.weapon];
    if (!w || !w.slow || !victim) return;
    victim._slowUntil = Date.now() + w.slow.duration * 1000;
    victim._slowFactor = w.slow.factor;
    if (victim.id) this.io.to(victim.id).emit('slowed', {});
  }

  _inGunRange(x, y) {
    const gr = C.GUN_RANGE; if (!gr) return false;
    return x >= gr.x && x <= gr.x + gr.w && y >= gr.y && y <= gr.y + gr.h;
  }

  // Personal hover-quad (T) — stainless one-seater; off while seated/queued/fighting.
  toggleHover(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) return;                 // not while on a bike
    if (p.role === 'fighter' && p.matchKey) return;  // not mid-spar
    if (p.inSeat) this._freeAnySeat(p);
    p.hover = !p.hover;
  }

  joinQueue(sid, sparKey) {
    const m = this.matches[sparKey]; if (!m) return;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) this.dismountVehicle(sid);   // pulling up to a spar on a bike → ditch it
    p.hover = false;                              // hover-quad off when queueing
    const room0 = C.SPAR_ROOMS[sparKey];
    if (room0 && room0.wager) {
      // Everyone can wager — guests included. Guests stake their in-session coins;
      // signed-in players stake persistent coins. Just check they can cover the ante.
      const ante = C.WAGER.ante;
      if ((p.coins || 0) < ante) { this.io.to(sid).emit('queueBlocked', {msg:`need ${ante}⌬ to wager`}); return; }
    }
    if (m.queue.includes(sid) || m.fighters.includes(sid)) return;
    const room = C.SPAR_ROOMS[sparKey];
    if (room && room.autoBot && m.state === 'idle') {
      this.joinQueueBot(sid, sparKey, 'medium');
      return;
    }
    m.queue.push(sid);
    this._tryStartMatch(m);
    this._broadcastRoom();
  }
  leaveQueue(sid, sparKey) {
    if (sparKey) { const m = this.matches[sparKey]; if (m) m.queue = m.queue.filter(id => id !== sid); }
    else for (const k in this.matches) this.matches[k].queue = this.matches[k].queue.filter(id => id !== sid);
    this._broadcastRoom();
  }


  // ── EASTER EGG ────────────────────────────────────────────────────────────────
  // The President occasionally strolls the PK zone with a two-man detail. Killing him
  // summons an Agency dropship that deploys four agents to hunt his killer.
  _spawnPotus() {
    if (!C.POTUS) return;
    for (const [, b] of this.bots) if (b.role === 'potus') return;   // only ever one
    const sp = C.PK.spawns[Math.floor(Math.random() * C.PK.spawns.length)];
    const bot = new Bot('pk', { x: sp.x, y: sp.y }, 'medium');
    bot.matchKey = null; bot.mode = 'pk'; bot.role = 'potus';
    bot.name = C.POTUS.name;
    bot.maxHP = C.POTUS.hp; bot.hp = C.POTUS.hp;
    bot.weapon = 'pistol'; bot.ammo = C.WEAPONS.pistol.magazine;
    bot.gear = 'none';
    bot.bodyType = 'agent_m'; bot.headType = 'broad_m';   // POTUS in a suit too
    bot.profile = { body:'#1a1c26', accent:'#c0392b', head:'#e8c8a0', hair:'#c8c8cc' };
    this.bots.set(bot.id, bot);
    this.io.emit('potusArrived', { x: Math.round(bot.x), y: Math.round(bot.y) });
    this.io.emit('chat', { system:true, text:'⚑ THE PRESIDENT is walking the PK zone. Do not.', color:'#e0a040' });
  }

  // Killing the President triggers the drop.
  _onPotusKilled(victim, killer) {
    const kid = killer && killer.id;
    this.io.emit('potusDown', { x: Math.round(victim.x), y: Math.round(victim.y), killerName: killer?.name || '?' });
    this.io.emit('chat', { system:true, text:`☠ ${killer?.name || 'Someone'} killed THE PRESIDENT.`, color:'#e03a30' });
    this._potusRespawnT = C.POTUS.respawn;
    // dropship inbound
    this._drop = {
      t: C.AGENTS.dropTime,
      x: Math.round(victim.x),
      y: Math.round(victim.y),
      targetId: kid,
    };
    this.io.emit('yukonInbound', { x: this._drop.x, y: this._drop.y });
    setTimeout(() => {
      this.io.emit('chat', { system:true, text:'▮ BLACK SUV INBOUND. THEY KNOW WHAT YOU DID.', color:'#8a8f98' });
    }, 900);
  }

  _deployAgents(x, y, targetId) {
    const A = C.AGENTS;
    for (let i = 0; i < A.count; i++) {
      // Fan out on a wide ring so they have to close on you — no landing on your head.
      const ang = (i / A.count) * Math.PI * 2 + Math.PI / 4;
      const bot = new Bot('pk', { x: x + Math.cos(ang) * 165, y: y + Math.sin(ang) * 165 }, 'hard');
      bot.matchKey = null; bot.mode = 'pk'; bot.role = 'agent';
      bot.name = A.name + '-' + String(i + 1).padStart(2, '0');
      bot.maxHP = A.hp; bot.hp = A.hp;
      bot.homeX = x; bot.homeY = y;
      bot.weapon = ['pistol','jammer','pistol','breacher'][i];
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      bot.gear = 'mono_eye';                       // earpiece-look visor
      bot.bodyType = 'agent_m';   // they wear the Agency suit
      bot.headType = 'sharp_m';
      bot.profile = { body:'#0d0d11', accent:'#d8d8de', head:'#d8b48c', hair:'#141418' };
      bot.huntId = targetId;                        // they are coming for YOU
      bot.despawnT = A.despawnAfter;
      // Menacing, not an instant delete: they hit hard but you can fight or run.
      bot.diff = { ...bot.diff, aggression: 0.30, aimError: 0.10, reaction: 0.22, speed: 1.0, dodgeChance: 0.03 };
      bot._reactionT = 1.3;   // they disembark and acquire before opening fire
      this.bots.set(bot.id, bot);
    }
    // Track the wave: kill ALL of them (don't outlast them) and the Agency sends its cleaner.
    this._agentWave = { alive: A.count, killed: 0, targetId, voided: false };
    this.io.emit('agentsDeployed', { x: Math.round(x), y: Math.round(y) });
    this.io.emit('chat', { system:true, text:'▮ FOUR AGENTS DEPLOYED.', color:'#e03a30' });
  }

  // ── ELITE EXHIBITION — two top operators duel forever behind glass in the lounge. ──
  _spawnExhibition() {
    const E = C.LOBBY.EXHIBITION; if (!E || !E.duellists) return;
    for (const [, b] of this.bots) if (b.role === 'exhibit') return;   // only ever one pair
    const posts = [E.a, E.b];
    this._exhibitIds = [];
    E.duellists.forEach((d, i) => {
      const bot = new Bot('pk', { x: posts[i].x, y: posts[i].y }, 'hard');
      bot.matchKey = null; bot.mode = 'exhibit'; bot.role = 'exhibit';
      bot.name = d.name;
      bot.maxHP = 200; bot.hp = 200;
      bot.weapon = d.weapon; bot.ammo = C.WEAPONS[d.weapon]?.magazine || 20;
      bot.gear = d.gear; bot.bodyType = d.body; bot.headType = d.head;
      bot.profile = d.profile;
      bot._post = { x: posts[i].x, y: posts[i].y };
      bot.diff = { ...bot.diff, aggression: 0.9, aimError: 0.02, reaction: 0.05, speed: 1.08, dodgeChance: 0.35 };
      this.bots.set(bot.id, bot);
      this._exhibitIds.push(bot.id);
    });
    const [ia, ib] = this._exhibitIds;
    const ba = this.bots.get(ia), bb = this.bots.get(ib);
    if (ba && bb) { ba._rival = ib; bb._rival = ia; }
  }

  _tickExhibit(bot, dt) {
    const E = C.LOBBY.EXHIBITION; if (!E) return;
    if (!bot.alive) {
      // First KO of the round arms the reset; when it fires, BOTH duellists come back fresh.
      bot._resetT = (bot._resetT ?? (E.resetDelay || 2.2)) - dt;
      if (bot._resetT <= 0) {
        for (const id of (this._exhibitIds || [])) {
          const b = this.bots.get(id); if (!b) continue;
          b.hp = b.maxHP; b.alive = true; b.x = b._post.x; b.y = b._post.y;
          b.ammo = C.WEAPONS[b.weapon]?.magazine || 20; b.reloading = false; b._resetT = null;
        }
      }
      return;
    }
    const rival = this.bots.get(bot._rival);
    const nb = bot.tick(dt, this.walls, (rival && rival.alive) ? rival : null);
    // Keep them inside the glass — the cage walls also contain their fire.
    bot.x = Math.max(E.x + 14, Math.min(E.x + E.w - 14, bot.x));
    bot.y = Math.max(E.y + 14, Math.min(E.y + E.h - 14, bot.y));
    for (const b of nb) { if (b.melee) this._processMelee(b, bot); else this.bullets.push(b); }
  }

  // ── GRIFFITH — the Agency's cleaner. Arrives only when a full agent wave is put down. ──
  _deployGriffith(x, y, targetId) {
    const G = C.GRIFFITH; if (!G) return;
    for (const [, b] of this.bots) if (b.role === 'griffith') return;   // only ever one
    const bot = new Bot('pk', { x, y }, 'hard');
    bot.matchKey = null; bot.mode = 'pk'; bot.role = 'griffith';
    bot.name = G.name;
    bot.maxHP = G.hp; bot.hp = G.hp;
    bot.weapon = G.weapon; bot.ammo = C.WEAPONS[G.weapon].magazine;
    bot.gear = 'agent_shades';
    bot.bodyType = 'griffith_m'; bot.headType = 'sharp_m';   // the immaculate suit — his alone
    bot.profile = { body:'#e8e6df', accent:'#141418', head:'#e0c0a0', hair:'#d8d8dc' };
    bot.huntId = targetId;
    bot.despawnT = G.despawnAfter;
    bot.diff = { ...bot.diff, aggression: 0.82, aimError: 0.022, reaction: 0.05, speed: 1.18, dodgeChance: 0.30 };
    bot._reactionT = 0.9;   // he steps out, adjusts his cuffs, then goes to work — fast
    bot.dmgResist = 0.25;   // the suit is more than clean: 25% incoming damage reduction
    this.bots.set(bot.id, bot);
    this.io.emit('griffithDeployed', { x: Math.round(x), y: Math.round(y) });
    this.io.emit('chat', { system:true, text:'▮ GRIFFITH HAS ARRIVED. THE SUIT IS WHITE.', color:'#f0f0f4' });
    // Roll for his rival — sometimes a competing outfit sends a counter to take him out.
    // THE COUNTER is reserved for now — he no longer comes for Griffith.
    // const CT = C.COUNTER;
    // if (CT && Math.random() < CT.spawnChance) {
    //   this._counterDrop = { t: CT.spawnDelay, x, y, griffId: bot.id };
    // }
  }

  // THE COUNTER — a rival cleaner who hunts GRIFFITH directly (not the player).
  _deployCounter(x, y, griffId) {
    const CT = C.COUNTER; if (!CT) return;
    for (const [, b] of this.bots) if (b.role === 'counter') return;   // only ever one
    const griff = this.bots.get(griffId);
    if (!griff || !griff.alive) return;   // Griffith already gone — no need
    const bot = new Bot('pk', { x: x + 120, y }, 'hard');
    bot.matchKey = null; bot.mode = 'pk'; bot.role = 'counter';
    bot.name = CT.name;
    bot.maxHP = CT.hp; bot.hp = CT.hp;
    bot.weapon = CT.weapon; bot.ammo = C.WEAPONS[CT.weapon].magazine;
    bot.gear = 'agent_shades';
    bot.bodyType = 'agent_m'; bot.headType = 'sharp_m';
    bot.profile = { body:'#14141a', accent:'#e03a30', head:'#c8a880', hair:'#0a0a0c' };  // dark rival
    bot.huntId = griffId;                 // he hunts GRIFFITH, by bot id
    bot.huntBot = true;
    bot.despawnT = CT.despawnAfter;
    bot.diff = { ...bot.diff, aggression: 0.8, aimError: 0.03, reaction: 0.08, speed: 1.15, dodgeChance: 0.2 };
    bot.dmgResist = 0.15;
    bot._reactionT = 1.0;
    this.bots.set(bot.id, bot);
    this.io.emit('counterDeployed', { x: Math.round(x + 120), y: Math.round(y) });
    this.io.emit('chat', { system:true, text:'▮ A RIVAL CAR. THE COUNTER CAME FOR GRIFFITH — NOT YOU.', color:'#e03a30' });
  }

  _tickEasterEgg(dt) {
    if (!C.POTUS) return;
    // dropship arrival
    if (this._drop) {
      this._drop.t -= dt;
      if (this._drop.t <= 0) {
        this._deployAgents(this._drop.x, this._drop.y, this._drop.targetId);
        this._drop = null;
      }
    }
    // Griffith's car arrival
    if (this._griffDrop) {
      this._griffDrop.t -= dt;
      if (this._griffDrop.t <= 0) {
        this._deployGriffith(this._griffDrop.x, this._griffDrop.y, this._griffDrop.targetId);
        this._griffDrop = null;
      }
    }
    // The Counter's car arrival
    if (this._counterDrop) {
      this._counterDrop.t -= dt;
      if (this._counterDrop.t <= 0) {
        this._deployCounter(this._counterDrop.x, this._counterDrop.y, this._counterDrop.griffId);
        this._counterDrop = null;
      }
    }
    if (![...this.bots.values()].some(b => b.role === 'agent')) this._agentsLeaving = 0;
    // agents give up / expire — an agent WALKING AWAY voids the wave (you have to kill all 4)
    for (const [id, b] of this.bots) {
      if (b.role === 'agent') {
        b.despawnT -= dt;
        if (b.despawnT <= 0) {
          if (this._agentWave) this._agentWave.voided = true;
          this.bots.delete(id);
        }
        continue;
      }
      if (b.role === 'griffith') {
        b.despawnT -= dt;
        if (b.despawnT <= 0) {
          this.bots.delete(id);
          this.io.emit('chat', { system:true, text:'▮ GRIFFITH STRAIGHTENED HIS TIE AND LEFT.', color:'#8a8f98' });
        }
      }
      if (b.role === 'counter') {
        b.despawnT -= dt;
        // If Griffith is gone, the Counter's job is done — he withdraws.
        const g = this.bots.get(b.huntId);
        if (b.despawnT <= 0 || !g || !g.alive) {
          this.bots.delete(id);
          this.io.emit('chat', { system:true, text:'▮ THE COUNTER WITHDREW.', color:'#8a8f98' });
        }
      }
    }
    // President reappears after a while
    this._potusRespawnT = (this._potusRespawnT ?? 0) - dt;
    if (this._potusRespawnT <= 0) {
      this._potusRespawnT = C.POTUS.respawn;
      if (Math.random() < C.POTUS.spawnChance) this._spawnPotus();
    }
  }

  _spawnPkBots() {
    // One bot pinned to each corner of the PK zone (top-left/right, bottom-left/right).
    const homes = (C.BOT_LAYOUT && C.BOT_LAYOUT.PK) || [];
    for (let i = 0; i < homes.length; i++) {
      const sp = homes[i];
      const bot = new Bot('pk', sp, 'easy');
      bot.matchKey = null;
      bot.mode = 'pk';
      bot.role = 'pk-bot';
      bot.homeX = sp.x; bot.homeY = sp.y;
      bot.leash = 340;                      // patrols its corner, doesn't roam the whole zone
      bot.maxHP = 100; bot.hp = 100;
      bot.weapon = ['pistol','jammer'][i % 2];
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      this.bots.set(bot.id, bot);
    }
  }

  _spawnKzWanderers() {
    // Two bots flanking the start: one far-left, one far-right. Leashed to their anchor so
    // they hold the flanks instead of drifting into the spar row or the spawn safe zone.
    const spawns = (C.BOT_LAYOUT && C.BOT_LAYOUT.LOBBY) || [];
    for (let i = 0; i < spawns.length; i++) {
      const sp = spawns[i];
      const bot = new Bot('lobby', sp, 'easy'); // light — won't shred passers-by
      bot.matchKey = null;
      bot.mode = 'pk';
      bot.role = 'kz-bot';
      bot.homeX = sp.x; bot.homeY = sp.y;
      bot.leash = 300;
      bot.maxHP = 90; bot.hp = 90;
      bot.weapon = 'pistol';
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      this.bots.set(bot.id, bot);
    }
  }

  _spawnVaultBots(n) {
    for (let i = 0; i < n; i++) {
      const v = C.VAULT_ZONE;
      const sp = {x: v.x + 200 + i * 300, y: v.y + 160};
      const bot = new Bot('vault', sp, 'medium'); // guardians, firm but not oppressive
      bot.matchKey = null;
      bot.mode = 'pk';
      bot.role = 'vault-bot';
      bot.maxHP = 130; bot.hp = 130;
      bot.weapon = 'jammer';
      bot.ammo = C.WEAPONS[bot.weapon].magazine;
      this.bots.set(bot.id, bot);
    }
  }

  _respawnPkBot(bot) {
    // Back to its assigned corner — the layout must persist across kills.
    bot.x = bot.homeX ?? C.PK.spawns[0].x;
    bot.y = bot.homeY ?? C.PK.spawns[0].y;
    bot.hp = bot.maxHP; bot.alive = true;
    bot.ammo = C.WEAPONS[bot.weapon].magazine;
    bot.reloading = false;
    bot._aggroId = null; bot._aggroT = 0; bot._patrolTo = null;   // back to a calm patrol
  }

  // ALASTAIR — the Grand spar's recurring cleaner. Griffith's playbook (predictive aim,
  // kiting, flanking) run cold and precise — but he does it all with a plain HANDGUN.
  _makeAllister(bot) {
    bot.name = 'ALASTAIR';
    bot.role = 'allister';
    bot.weapon = 'pistol';
    bot.ammo = C.WEAPONS.pistol.magazine;
    bot.gear = 'agent_shades';
    bot.bodyType = 'agent_m';
    bot.headType = 'sharp_m';
    bot.profile = { body:'#141821', accent:'#a0e0ff', head:'#e8c8a0', hair:'#20242c' };
    // Razor accuracy + reactions so the pistol is genuinely deadly in his hands.
    bot.diff = { ...bot.diff, aimError: 0.012, reaction: 0.045, aggression: 0.72, dodgeChance: 0.34, speed: 1.08 };
  }

  _makeCas(bot) {
    bot.name = 'Cas';
    bot.role = 'cas';
    bot.weapon = 'sidearm2';
    bot.ammo = C.WEAPONS.sidearm2 ? C.WEAPONS.sidearm2.magazine : C.WEAPONS.pistol.magazine;
    if (!C.WEAPONS.sidearm2) bot.weapon = 'pistol';
    // Cas's own fit: a tactical beret over a charcoal suit with a stark bone accent and his
    // signature red lapel — editorial, high-contrast, distinct from Silas's black-on-gunmetal.
    bot.gear = 'tac_beret';
    bot.bodyType = 'agent_m';
    bot.headType = 'sharp_m';
    bot.hairStyle = 'sweep';
    bot.lapelColor = '#e03a30';
    bot.profile = { body:'#261019', accent:'#e8e2d2', head:'#d2ab82', hair:'#12100e' };   // deep oxblood suit, bright bone accent
    // A composed, lethal duelist — sharp aim, quick reactions, controlled aggression.
    bot.diff = { ...bot.diff, aimError: 0.014, reaction: 0.05, aggression: 0.7, dodgeChance: 0.32, speed: 1.06 };
  }

  _makeSilas(bot) {
    bot.name = 'SILAS';
    bot.role = 'silas';
    bot.weapon = 'pistol';
    bot.ammo = C.WEAPONS.pistol.magazine;
    // Dark tactical avant suit — Armani-coded: near-black structured silhouette, gunmetal accent,
    // a single thread of deep crimson at the lapel. Sharp, expensive, severe.
    bot.gear = 'avant_cap';
    bot.bodyType = 'agent_m';
    bot.headType = 'sharp_m';
    bot.hairStyle = 'sweep';
    bot.lapelColor = '#8c1f18';
    bot.profile = { body:'#08080c', accent:'#6f7680', head:'#cda884', hair:'#0a0a0e' };
    // Reads the grid — lines up on your axis fast and punishes you the instant you share it.
    bot.diff = { ...bot.diff, aimError: 0.008, reaction: 0.04, aggression: 0.92, dodgeChance: 0.32, speed: 1.12 };
  }

  joinQueueBot(sid, sparKey, difficulty='medium') {
    const m = this.matches[sparKey]; if (!m) return;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (p.vehicleId) this.dismountVehicle(sid);   // ditch the bike when starting a bot spar
    p.hover = false;
    if (m.state !== 'idle') return;
    if (p.matchKey || p.role === 'fighter') return;
    // Elite bot for the bigger/open arenas — pure skill
    if (sparKey === 'grand') difficulty = 'hard';
    if (sparKey === 'wager' || sparKey === 'showdown') difficulty = 'hard';
    if (sparKey === 'casduel') difficulty = 'hard';
    if (sparKey === 'classic3') difficulty = 'hard';
    const room = C.SPAR_ROOMS[sparKey];
    // Remove from any queues + free seat/vehicle, set up as fighter at spawn[0]
    for (const k in this.matches) this.matches[k].queue = this.matches[k].queue.filter(id => id !== sid);
    this._freeAnySeat(p);
    if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; p.vehicleId = null; }
    p.matchKey = sparKey;
    p.role = 'fighter';
    p.resetHealth(room.maxHP, true);
    p.x = room.spawn[0].x; p.y = room.spawn[0].y;

    // How many bots to fill, by mode
    let botCount = 1, fighters = [sid];
    if (sparKey === 'twos')          botCount = 3;   // you + 1 bot ally vs 2 bots
    else if (sparKey === 'showdown') botCount = 4;   // FFA: you + 4 bots
    for (let i = 0; i < botCount; i++) {
      const sp = room.spawn[(i + 1) % room.spawn.length];
      const bot = new Bot(sparKey, sp, difficulty);
      bot.maxHP = room.maxHP; bot.hp = room.maxHP;
      // GRAND SPAR: ALASTAIR is the appointed opponent — every time.
      if (sparKey === 'grand') { this._makeAllister(bot); bot.maxHP = room.maxHP; bot.hp = room.maxHP; }
      // CAS DUEL: Cas is the standing challenge — every time.
      if (sparKey === 'casduel') { this._makeCas(bot); bot.maxHP = room.maxHP; bot.hp = room.maxHP; }
      // CLASSIC + : Silas is the appointed opponent — every time.
      if (sparKey === 'classic3') { this._makeSilas(bot); bot.maxHP = room.maxHP; bot.hp = room.maxHP; }
      this.bots.set(bot.id, bot);
      fighters.push(bot.id);
    }
    m.fighters = fighters;
    m.isBot = true;   // practice match — no coins, no win/loss stats
    m.bestOf = room.bestOf || 1; m.roundNum = 1; m.rounds = {}; m.wager = false; m.pot = 0; m.ante = 0;
    m.fighters.forEach(id => { m.rounds[id] = 0; });
    this._startCountdown(m);
    this._broadcastRoom();
  }

  unstickMe(sid) {
    const p = this.players.get(sid); if (!p) return;
    if (!p.rateCheck('action')) return;
    if (p.matchKey || p.role === 'fighter') return; // can't unstick out of match
    if (p.vehicleId) {
      const v = this.vehicles.find(v => v.id === p.vehicleId);
      if (v) v.riderId = null;
      p.vehicleId = null;
    }
    this._freeAnySeat(p);
    // Always return to START (the lobby spawn), no matter where you are.
    const sa = C.LOBBY.SPAWN_AREA;
    p.x = sa.x + sa.w / 2; p.y = sa.y + sa.h / 2;
    p.velX = 0; p.velY = 0;
    if (p.hp <= 0) { p.hp = p.maxHP; p.alive = true; }
    this.io.to(sid).emit('chat', {system:true, text:'↩ Returned to start.', color:'#cfe6f0'});
    return;
  }

  _unstickOLD(sid) {
    const p = this.players.get(sid);
    // Teleport to nearest safe spot of current zone
    let target = null;
    if (p.zone.type === 'spar') {
      // push to just outside south of that spar room
      const r = p.zone.room;
      target = {x: r.x + r.w/2, y: r.y + r.h + 40};
    } else if (p.zone.type === 'pk') {
      const sp = C.PK.spawns[0]; target = {x:sp.x, y:sp.y};
    } else if (p.zone.type === 'vault') {
      const sp = C.VAULT_ZONE.spawns[0]; target = {x:sp.x, y:sp.y};
    } else if (p.zone.type === 'upper') {
      target = {x:C.UPPER_LOUNGE.SPAWN.x, y:C.UPPER_LOUNGE.SPAWN.y};
    } else {
      // lobby default: center of spawn area
      const a = C.LOBBY.SPAWN_AREA;
      target = {x:a.x + a.w/2, y:a.y + a.h/2};
    }
    p.x = target.x; p.y = target.y;
    p.hp = p.maxHP; // restore HP for safety in case stuck in unsafe spot
  }


  giftCoins(sid, targetId, amount) {
    const sender = this.players.get(sid);
    const target = this.players.get(targetId);
    if (!sender || !target || sender === target) return;
    if (!sender.rateCheck('action')) return;
    if (!sender.accountEmail || !target.accountEmail) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'both must be signed in'});
      return;
    }
    const amt = Math.max(1, Math.min(100000, Math.floor(amount)));
    if (sender.coins < amt) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'not enough coins'});
      return;
    }
    // Both must be in trade room
    const tr = C.TRADE_ROOM;
    if (!tr) { this.io.to(sid).emit('tradeResult', {ok:false, msg:'trade unavailable'}); return; }
    const inTrade = (p) => p.x >= tr.x && p.x <= tr.x + tr.w && p.y >= tr.y && p.y <= tr.y + tr.h;
    if (!inTrade(sender) || !inTrade(target)) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'both must be in the trade room'});
      return;
    }
    const sc = db.adjustCoins(sender.accountEmail, -amt);
    const tc = db.adjustCoins(target.accountEmail, +amt);
    if (sc === false || tc === false) {
      this.io.to(sid).emit('tradeResult', {ok:false, msg:'transfer failed'});
      return;
    }
    sender.coins = sc; target.coins = tc;
    this.io.to(sid).emit('tradeResult', {ok:true, msg:`sent ${amt} ⌬ to ${target.name}`});
    this.io.to(targetId).emit('tradeResult', {ok:true, msg:`received ${amt} ⌬ from ${sender.name}`});
  }

  // Fill a Showdown/Arena with the waiting humans + bots so nobody plays alone.
  // Mixed (bot-containing) matches are practice — no coin reward (prevents farming).
  // Player in a partial queue hits START → fill the rest with bots and go.
  // For 2v2 this splits queued humans across OPPOSITE teams (play each other),
  // while the existing VS BOTS button remains "you + bot ally vs bot team".
  sparForceStart(sid, sparKey) {
    const m = this.matches[sparKey]; if (!m || m.state !== 'idle') return;
    const room = C.SPAR_ROOMS[sparKey]; if (!room) return;
    if (!(room.showdown || sparKey === 'arena' || sparKey === 'twos')) return;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!m.queue.includes(sid)) return;               // only queued players can start it
    const humans = m.queue.filter(id => { const pl = this.players.get(id); return pl && !pl.matchKey; });
    if (humans.length < 1) return;
    const target = room.showdown ? 5 : 4;
    this._startArenaFill(m, humans, target);
  }

  _startArenaFill(m, humans, target) {
    if (m.state !== 'idle') return;
    const room = C.SPAR_ROOMS[m.key];
    // Slot order: for 2v2, seat humans across teams first (0,2 then 1,3) so two
    // queued humans face each other; elsewhere seat in order.
    const slotOrder = (m.key === 'twos') ? [0, 2, 1, 3] : [...Array(target).keys()];
    const slots = new Array(target).fill(null);
    humans.slice(0, target).forEach((sid, i) => { slots[slotOrder[i] % target] = sid; });
    const fighters = [];
    for (let idx = 0; idx < target; idx++) {
      let id = slots[idx];
      if (id) {
        const p = this.players.get(id);
        this._freeAnySeat(p);
        if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; p.vehicleId = null; }
        p.matchKey = m.key; p.role = 'fighter'; p.hover = false; p.resetHealth(room.maxHP, true);
        const sp = room.spawn[idx % room.spawn.length]; p.x = sp.x; p.y = sp.y;
      } else {
        const sp = room.spawn[idx % room.spawn.length];
        const bot = new Bot(m.key, sp, room.showdown ? 'hard' : 'medium');
        bot.maxHP = room.maxHP; bot.hp = room.maxHP;
        bot.matchKey = m.key; bot.role = 'fighter';   // bind to THIS match (targets only match fighters)
        bot.homeX = sp.x; bot.homeY = sp.y;
        this.bots.set(bot.id, bot);
        id = bot.id;
      }
      fighters.push(id);
    }
    m.fighters = fighters;
    m.isBot = true;        // mixed → practice, no reward
    m.queue = m.queue.filter(sid => !fighters.includes(sid));
    m.bestOf = room.bestOf || 1; m.roundNum = 1; m.rounds = {}; m.wager = false; m.pot = 0;
    m.fighters.forEach(id => { m.rounds[id] = 0; });
    this._startCountdown(m);
    this._broadcastRoom();
  }

  _tryStartMatch(m) {
    if (m.state !== 'idle') return;
    const room = C.SPAR_ROOMS[m.key];
    const isShowdown = room.showdown;
    let need;
    if (isShowdown) need = 5;           // full FFA auto-starts (real); fewer → use START (bots fill)
    else if (m.key === 'twos') need = 4;
    else if (m.key === 'arena') need = 4;
    else need = 2;
    const avail = m.queue.filter(sid => { const p = this.players.get(sid); return p && !p.matchKey; });
    if (avail.length >= need) {
      // Showdown: take everyone in queue up to maxPlayers
      const take = isShowdown ? Math.min(room.maxPlayers || 10, avail.length) : need;
      m.fighters = avail.slice(0, take);
      m.isBot = false;
      m.queue = m.queue.filter(sid => !m.fighters.includes(sid));
      // Best-of-3 + wager setup
      m.rounds = {}; m.roundNum = 1; m.bestOf = room.bestOf || 1;
      m.fighters.forEach(id => { m.rounds[id] = 0; });
      m.wager = !!room.wager; m.pot = 0; m.ante = 0;
      if (room.wager) {
        const ante = C.WAGER.ante;
        m.ante = ante;
        for (const sid of m.fighters) {
          const fp = this.players.get(sid);
          if (!fp) continue;
          if (fp.accountEmail) {
            const c = db.adjustCoins(fp.accountEmail, -ante);
            if (c !== false) { fp.coins = c; m.pot += ante; }
          } else if ((fp.coins || 0) >= ante) {
            // Guest — stake session coins directly.
            fp.coins -= ante; m.pot += ante;
          }
        }
        this.io.emit('wagerStart', {sparKey:m.key, ante, pot:m.pot});
      }
      m.queue = m.queue.filter(sid => !m.fighters.includes(sid));
      m.fighters.forEach((sid, idx) => {
        const p = this.players.get(sid); if (!p) return;
        this._freeAnySeat(p);
        if (p.vehicleId) { const v = this.vehicles.find(v => v.id === p.vehicleId); if (v) v.riderId = null; p.vehicleId = null; }
        p.hover = false;
        p.matchKey = m.key;
        p.role = 'fighter';
        p.resetHealth(room.maxHP, true);
        const sp = room.spawn[idx % room.spawn.length];
        p.x = sp.x; p.y = sp.y;
      });
      this._startCountdown(m);
    }
  }

  _startCountdown(m) {
    m.state = 'countdown';
    m.cdTimer = 2.5; // 2.5-second countdown before the fight begins
    this.io.emit('matchState', {sparKey:m.key, state:'countdown', val:Math.ceil(m.cdTimer)});
  }

  _startFight(m) {
    m.state = 'fighting';
    m.matchTimer = C.MATCH_TIMER;
    const rm = C.SPAR_ROOMS[m.key];
    if (rm && rm.pong) this._pongReset(m, Math.random() < 0.5 ? -1 : 1, true);
    this.io.emit('matchState', {sparKey:m.key, state:'fighting'});
  }
  _pongReset(m, dir, full) {
    const f = C.SPAR_ROOMS[m.key].floor;
    m.ball = { x: f.x + f.w / 2, y: f.y + f.h / 2, vx: 240 * (dir || 1), vy: (Math.random() * 200 - 100) };
    if (full) m.pscore = [0, 0];
    m.pongServe = 0.8;   // brief pause before it launches
  }
  _tickPong(m, dt) {
    const rm = C.SPAR_ROOMS[m.key], f = rm.floor;
    if (!m.ball) this._pongReset(m, 1, true);
    const b = m.ball, A = this.players.get(m.fighters[0]) || this.bots.get(m.fighters[0]);
    const B = this.players.get(m.fighters[1]) || this.bots.get(m.fighters[1]);
    if (m.pongServe > 0) { m.pongServe -= dt; return; }
    b.x += b.vx * dt; b.y += b.vy * dt;
    if (b.y < f.y + 8) { b.y = f.y + 8; b.vy = Math.abs(b.vy); }
    if (b.y > f.y + f.h - 8) { b.y = f.y + f.h - 8; b.vy = -Math.abs(b.vy); }
    for (const [ent, side] of [[A, 0], [B, 1]]) {
      if (!ent) continue;
      if (Math.hypot(b.x - ent.x, b.y - ent.y) < 19) {
        const toOpp = side === 0 ? 1 : -1;
        if (Math.sign(b.vx) !== toOpp) {
          const sp = Math.min(600, Math.hypot(b.vx, b.vy) * 1.06 + 14);
          const off = (b.y - ent.y) / 19;
          b.vx = toOpp * sp * 0.85; b.vy = off * sp * 0.72;
          b.x = ent.x + toOpp * 22;
        }
      }
    }
    let scorer = -1;
    if (b.x < f.x + 6) scorer = 1; else if (b.x > f.x + f.w - 6) scorer = 0;
    if (scorer >= 0) {
      m.pscore[scorer]++;
      this.io.emit('pongScore', { sparKey: m.key, score: m.pscore });
      if (m.pscore[scorer] >= 3) { this._endMatch(m, m.fighters[scorer], 'pong'); return; }
      this._pongReset(m, scorer === 0 ? -1 : 1, false);
    }
  }
  // Keep a pong fighter (human) inside their own half. Called from the movement loop.
  _pongConfine(p) {
    const rm = C.SPAR_ROOMS[p.matchKey]; if (!rm || !rm.pong) return false;
    const m = this.matches[p.matchKey]; if (!m || m.state !== 'fighting') return false;
    const f = rm.floor, midx = f.x + f.w / 2, side = m.fighters[1] === p.id ? 1 : 0, pad = 15;
    p.y = Math.max(f.y + pad, Math.min(f.y + f.h - pad, p.y));
    if (side === 0) p.x = Math.max(f.x + pad, Math.min(midx - 14, p.x));
    else p.x = Math.max(midx + 14, Math.min(f.x + f.w - pad, p.x));
    return true;
  }

  _endMatch(m, winnerSide, reason) {
    m.state = 'result';
    m.resultTimer = 2.2;
    let winnerName = '', winners = [], losers = [];
    const getName = (id) => this.players.get(id)?.name ?? this.bots.get(id)?.name ?? '?';
    if (Array.isArray(winnerSide)) {
      winners = winnerSide;
      losers = m.fighters.filter(id => !winnerSide.includes(id));
      winnerName = getName(winners[0]) + (winners[1] ? ' & ' + getName(winners[1]) : '');
    } else {
      winners = [winnerSide];
      losers = m.fighters.filter(id => id !== winnerSide);
      winnerName = getName(winnerSide);
    }
    const sparRoom = C.SPAR_ROOMS[m.key];
    const isPractice = !!m.isBot;
    const winReward = sparRoom?.showdown ? (sparRoom.prize || C.ECONOMY.SHOWDOWN_WIN) : C.ECONOMY.SPAR_WIN;
    for (const wid of winners) {
      const wp = this.players.get(wid);
      if (wp) {
        if (!isPractice) {
          wp.wins++; wp.streak++;
          if (wp.streak > m.championStreak) { m.championStreak = wp.streak; m.championName = wp.name; }
          if (wp.accountEmail) {
            if (!m.wager) {           // wager wins are paid via the pot, not the flat reward
              const c = db.adjustCoins(wp.accountEmail, winReward);
              if (c !== false) wp.coins = c;
            }
            db.incrementStat(wp.accountEmail, 'wins', 1);
          }
          this._questProgress(wp, 'spar_win', 1);
          if (sparRoom?.showdown) this._questProgress(wp, 'showdown_top3', 1);
          this._awardXp(wp, sparRoom?.showdown ? C.XP_AWARDS.SHOWDOWN_WIN : C.XP_AWARDS.SPAR_WIN);
        }
      }
    }
    for (const lid of losers) {
      const lp = this.players.get(lid);
      if (lp && !isPractice) {
        lp.losses++; lp.streak = 0;
        if (lp.accountEmail) db.incrementStat(lp.accountEmail, 'losses', 1);
      }
    }
    this.io.emit('matchResult', {sparKey:m.key, winnerName, winners, losers, reason, practice:isPractice, wager:!!m.wager, pot:m.pot||0});
    // Wager payout — winner takes the full pot (their ante was deducted at start)
    if (m.wager && !isPractice && (m.pot || 0) > 0) {
      const wid = winners[0];
      const wp = this.players.get(wid);
      if (wp) {
        if (wp.accountEmail) {
          const c = db.adjustCoins(wp.accountEmail, m.pot);
          if (c !== false) wp.coins = c;
        } else {
          wp.coins = (wp.coins || 0) + m.pot;   // guest keeps winnings for the session
        }
      }
      m.pot = 0;
    }
    if (!isPractice) this._resolveBets(m, winners);
    setTimeout(() => {
      for (const sid of m.fighters) {
        // Remove bot
        if (this.bots.has(sid)) { this.bots.delete(sid); continue; }
        const p = this.players.get(sid);
        // Only reposition players who are STILL in this match (survivors). Anyone who died
        // and was already ejected (matchKey cleared) is left where they are — no yanking back.
        if (p && p.matchKey === m.key) {
          p.matchKey = null; p.role = 'free';
          const r = C.SPAR_ROOMS[m.key];
          const qm = r.queueMarker;
          p.x = qm.x; p.y = qm.y + 24;
          p.hp = p.maxHP = C.PLAYER.maxHP;
          p.alive = true;
        }
      }
      m.fighters = []; m.state = 'idle'; m.isBot = false;
      m.wager = false; m.pot = 0; m.ante = 0; m.rounds = {}; m.roundNum = 1; m.bestOf = 1;
      this._tryStartMatch(m);
      this._broadcastRoom();
    }, 2200);
  }

  _endMatchByDisconnect(m, leaverId) {
    const remaining = m.fighters.filter(id => id !== leaverId);
    if (!remaining.length) { m.state = 'idle'; m.fighters = []; return; }
    // If only a bot remains, just clean up
    if (remaining.every(id => this.bots.has(id))) {
      for (const id of remaining) this.bots.delete(id);
      m.fighters = []; m.state = 'idle'; return;
    }
    if (m.key === 'twos') {
      const teamA = [m.fighters[0], m.fighters[1]];
      const leftA = teamA.includes(leaverId);
      const winners = leftA ? [m.fighters[2], m.fighters[3]].filter(Boolean) : teamA.filter(id => id !== leaverId);
      this._endMatch(m, winners.length ? winners : [remaining[0]], 'disconnect');
    } else {
      this._endMatch(m, remaining[0], 'disconnect');
    }
  }

  // ── Shop ─────────────────────────────────────────────────────
  purchaseItem(sid, itemId) {
    this._idDirty = true;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    const item = C.SHOP_ITEMS[itemId];
    if (!item) { this.io.to(sid).emit('shopResult',{ok:false, msg:'unknown item'}); return; }
    // Guests shop with session coins/inventory (not persisted).
    if (!p.accountEmail) {
      p.owned = p.owned || [];
      if (p.owned.includes(itemId)) { this.io.to(sid).emit('shopResult',{ok:true, itemId, coins:p.coins, owned:p.owned}); return; }
      if ((p.coins || 0) < item.price) { this.io.to(sid).emit('shopResult',{ok:false, msg:'not enough coins'}); return; }
      p.coins -= item.price;
      p.owned = [...p.owned, itemId];
      this.io.to(sid).emit('shopResult', {ok:true, itemId, coins:p.coins, owned:p.owned});
      return;
    }
    const res = db.purchaseItem(p.accountEmail, itemId, item);
    if (res.ok) {
      p.coins = res.coins;
      p.owned = res.owned;
      this.io.to(sid).emit('shopResult', {ok:true, itemId, coins:p.coins, owned:p.owned});
    } else {
      this.io.to(sid).emit('shopResult', {ok:false, msg:res.msg});
    }
  }

  equipItem(sid, slot, itemId) {
    this._idDirty = true;
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) {
      // guest: session equip
      p.equipped = p.equipped || {};
      p.equipped[slot] = itemId || null;
      this.io.to(sid).emit('equipped', {slot, itemId, equipped:p.equipped});
      return;
    }
    if (db.equipItem(p.accountEmail, itemId, slot)) {
      p.equipped[slot] = itemId || null;
      this.io.to(sid).emit('equipped', {slot, itemId, equipped:p.equipped});
    }
  }

  // ── Squads ───────────────────────────────────────────────────
  squadCreate(sid, name) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'sign in to create squad'}); return; }
    if (p.coins < C.ECONOMY.SQUAD_CREATE_COST) { this.io.to(sid).emit('squadResult',{ok:false, msg:'need 200 coins'}); return; }
    const res = db.createSquad(p.accountEmail, name);
    if (res.ok) {
      db.adjustCoins(p.accountEmail, -C.ECONOMY.SQUAD_CREATE_COST);
      p.coins -= C.ECONOMY.SQUAD_CREATE_COST;
      p.squadId = res.squad.id; p.squadName = res.squad.name;
      this.io.to(sid).emit('squadResult', {ok:true, squad:res.squad, coins:p.coins});
    } else {
      this.io.to(sid).emit('squadResult', {ok:false, msg:res.msg});
    }
  }

  // Squad owner invites an online player. Target must accept to join.
  squadInvite(sid, targetId) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail || !p.squadId) { this.io.to(sid).emit('squadResult',{ok:false, msg:'create or join a squad first'}); return; }
    const s = db.getSquad(p.squadId);
    if (!s) { this.io.to(sid).emit('squadResult',{ok:false, msg:'squad not found'}); return; }
    if (s.owner !== p.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'only the squad owner can invite'}); return; }
    if (s.members.length >= (C.SQUAD?.MAX_MEMBERS || 10)) { this.io.to(sid).emit('squadResult',{ok:false, msg:'squad is full (10)'}); return; }
    const t = this.players.get(targetId);
    if (!t || t === p) { this.io.to(sid).emit('squadResult',{ok:false, msg:'player not found'}); return; }
    if (!t.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'that player is a guest'}); return; }
    if (t.squadId) { this.io.to(sid).emit('squadResult',{ok:false, msg:'they are already in a squad'}); return; }
    if (!this._squadInvites) this._squadInvites = new Map();
    this._squadInvites.set(targetId, {squadId:p.squadId, at:Date.now()});
    this.io.to(targetId).emit('squadInvite', {squadId:p.squadId, squadName:s.name, fromName:p.name});
    this.io.to(sid).emit('squadResult', {ok:true, msg:`invite sent to ${t.name}`});
  }

  squadJoin(sid, squadId) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) { this.io.to(sid).emit('squadResult',{ok:false, msg:'sign in to join squad'}); return; }
    // must have a pending invite to that squad
    const inv = this._squadInvites && this._squadInvites.get(sid);
    if (!inv || inv.squadId !== squadId) { this.io.to(sid).emit('squadResult',{ok:false, msg:'you need an invite to join'}); return; }
    const res = db.joinSquad(p.accountEmail, squadId);
    if (res.ok) {
      this._squadInvites.delete(sid);
      p.squadId = squadId; p.squadName = res.squad.name;
      this.io.to(sid).emit('squadResult', {ok:true, squad:res.squad});
      // notify squad members
      for (const em of res.squad.members) { const mp = this._findPlayerByEmail(em); if (mp && mp.id !== sid) this.io.to(mp.id).emit('squadResult', {ok:true, refresh:true, msg:`${p.name} joined the squad`}); }
    } else {
      this.io.to(sid).emit('squadResult', {ok:false, msg:res.msg});
    }
  }

  squadLeave(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail || !p.squadId) return;
    db.leaveSquad(p.accountEmail);
    p.squadId = null; p.squadName = null;
    this.io.to(sid).emit('squadResult', {ok:true, left:true});
  }

  squadList(sid) {
    const p = this.players.get(sid); if (!p) return;
    const all = db.getAllSquads().map(s => ({id:s.id, name:s.name, memberCount:s.members.length, vaultHoldSec:s.vaultHoldSec, hatUnlocked:s.hatUnlocked}));
    let mySquad = null;
    if (p.squadId) {
      const s = db.getSquad(p.squadId);
      if (s) {
        mySquad = {
          id:s.id, name:s.name, owner:s.owner,
          members:s.members.map(em => {
            const acc = db.getAccount(em);
            return {email:em, name:acc?.name || '?', online:!!this._findPlayerByEmail(em)};
          }),
          vaultHoldSec:s.vaultHoldSec, hatUnlocked:s.hatUnlocked,
        };
      }
    }
    this.io.to(sid).emit('squadList', {all, mySquad});
  }

  _findPlayerByEmail(email) {
    for (const [,p] of this.players) if (p.accountEmail === email) return p;
    return null;
  }

  // ── Job ──────────────────────────────────────────────────────
  jobStart(sid) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    if (!p.accountEmail) { this.io.to(sid).emit('jobResult',{ok:false, msg:'sign in to work'}); return; }
    // Must be near job NPC
    const nx = C.LOBBY.JOB_NPC.x, ny = C.LOBBY.JOB_NPC.y;
    if (Math.hypot(p.x - nx, p.y - ny) > 60) { this.io.to(sid).emit('jobResult',{ok:false, msg:'go to bartender'}); return; }
    const res = Job.startShift(p);
    this.io.to(sid).emit('jobResult', res);
  }
  jobPour(sid, color) {
    const p = this.players.get(sid); if (!p || !p.rateCheck('action')) return;
    Job.pourBottle(p, color);
  }
  jobEnd(sid) {
    const p = this.players.get(sid); if (!p) return;
    Job.endShift(p);
  }

  // ── Tick ─────────────────────────────────────────────────────
  _tick() {
    const now = Date.now();
    const dt = Math.min((now - this.lastTick) / 1000, 0.05);
    this.lastTick = now;

    this._pkEventTick(now);

    // Coalesced roomInfo broadcast (≤5Hz)
    if (this._roomDirty && now - (this._lastRoomCast || 0) > 200) {
      this._roomDirty = false; this._lastRoomCast = now;
      this._broadcastRoomNow();
    }

    // Match timers
    for (const key in this.matches) {
      const m = this.matches[key];
      // Multi-arenas: a full queue starts automatically; a partial one waits for START.
      const rm = C.SPAR_ROOMS[key];
      if (m.state === 'idle' && (rm.showdown || key === 'arena' || key === 'twos')) {
        const humans = m.queue.filter(sid => { const pl = this.players.get(sid); return pl && !pl.matchKey; });
        const target = rm.showdown ? 5 : 4;
        if (humans.length >= target) this._tryStartMatch(m);
      }
      if (m.state === 'countdown') {
        const prevCeil = Math.ceil(m.cdTimer);
        m.cdTimer -= dt;
        const nowCeil = Math.ceil(m.cdTimer);
        if (m.cdTimer <= 0) {
          this._startFight(m);
        } else if (nowCeil !== prevCeil) {
          // emit each new whole-second tick (3 → 2 → 1)
          this.io.emit('matchState', {sparKey:m.key, state:'countdown', val:nowCeil});
        }
      }
      if (m.state === 'result') m.resultTimer -= dt;
      if (m.state === 'roundbreak') {
        m.breakTimer -= dt;
        if (m.breakTimer <= 0) this._startCountdown(m);
      }
      if (m.state === 'fighting') {
        if (rm.pong) { this._tickPong(m, dt); continue; }
        // ── FFA SAFETY NET (Showdown/Arena): if only one fighter is left standing —
        // human OR bot — the match ends NOW. This guarantees a final bot standing can
        // never keep the match running (the exact reported glitch), regardless of which
        // code path killed the second-to-last fighter.
        if (rm.showdown || key === 'arena') {
          const alive = this._aliveFighters(m);
          if (alive.length === 1 && m.fighters.length >= 1) {
            if (m.fighters.length > 1 || m.fighters[0] !== alive[0]) m.fighters = m.fighters.filter(id => { const p = this.players.get(id); const b = this.bots.get(id); return (p && p.matchKey === m.key) || b; });
            this._endMatch(m, alive[0], 'kill');
            continue;
          }
          if (alive.length === 0) {
            for (const id of m.fighters) if (this.bots.has(id)) this.bots.delete(id);
            m.fighters = []; m.state = 'idle'; m.isBot = false;
            this.io.emit('matchState', {sparKey:m.key, state:'idle'});
            continue;
          }
        }
        m.matchTimer -= dt;
        if (m.matchTimer <= 0) {
          if (m.key === 'twos') {
            const t1 = [m.fighters[0],m.fighters[1]].reduce((s,id) => s + (this.players.get(id)?.hp || 0), 0);
            const t2 = [m.fighters[2],m.fighters[3]].reduce((s,id) => s + (this.players.get(id)?.hp || 0), 0);
            this._endMatch(m, t1 >= t2 ? [m.fighters[0],m.fighters[1]] : [m.fighters[2],m.fighters[3]], 'timeout');
          } else if (rm.showdown || key === 'arena') {
            // FFA timeout — highest HP among ALL alive fighters wins (was only checking [0] vs [1])
            const getHP = (id) => this.players.get(id)?.hp ?? this.bots.get(id)?.hp ?? 0;
            const alive = this._aliveFighters(m);
            const pool = alive.length ? alive : m.fighters;
            let winnerId = pool[0];
            for (const id of pool) if (getHP(id) > getHP(winnerId)) winnerId = id;
            this._endMatch(m, winnerId, 'timeout');
          } else {
            const getHP = (id) => this.players.get(id)?.hp ?? this.bots.get(id)?.hp ?? 0;
            const a = getHP(m.fighters[0]);
            const b = getHP(m.fighters[1]);
            const winnerId = a >= b ? m.fighters[0] : m.fighters[1];
            if ((m.bestOf || 1) > 1) this._awardRound(m, winnerId, 'timeout');
            else this._endMatch(m, winnerId, 'timeout');
          }
        }
      }
    }

    // Vehicles
    for (const v of this.vehicles) {
      if (v.riderId) {
        const rider = this.players.get(v.riderId);
        if (!rider) { v.riderId = null; continue; }
        // Prevent vehicle into spar/pk/vault entry
        const inp = rider.input;
        let mvx = inp.dx, mvy = inp.dy;
        const ml = Math.hypot(mvx, mvy);
        if (ml > 1) { mvx /= ml; mvy /= ml; }
        v.vx = mvx * C.VEHICLE.speed; v.vy = mvy * C.VEHICLE.speed;
        v.x += v.vx * dt; v.y += v.vy * dt;
        // Vehicle angle tracks movement direction (smoothed)
        if (ml > 0.1) {
          const target = Math.atan2(mvy, mvx);
          let da = target - v.angle;
          while (da > Math.PI) da -= Math.PI*2;
          while (da < -Math.PI) da += Math.PI*2;
          v.angle += da * Math.min(1, dt * 8);
        }
        for (const w of this.walls) {
          const nx = Math.max(w.x, Math.min(v.x, w.x + w.w));
          const ny = Math.max(w.y, Math.min(v.y, w.y + w.h));
          const dx = v.x - nx, dy = v.y - ny, d2 = dx*dx + dy*dy, r = C.VEHICLE.radius;
          if (d2 < r * r) {
            const d = Math.sqrt(d2) || 0.001;
            v.x += (dx/d) * (r - d);
            v.y += (dy/d) * (r - d);
          }
        }
        v.x = Math.max(C.PERIMETER.x+20, Math.min(C.PERIMETER.x+C.PERIMETER.w-20, v.x));
        v.y = Math.max(C.PERIMETER.y+20, Math.min(C.PERIMETER.y+C.PERIMETER.h-20, v.y));
        rider.x = v.x; rider.y = v.y;
        rider.angle = inp.angle || rider.angle;
        const z = zoneOf(v.x, v.y);
        if (z.type === 'spar') this.dismountVehicle(v.riderId);
      }
    }

    // Players
    for (const [, p] of this.players) {
      // Job tick
      Job.tick(p, dt);

      // Died while riding → free the vehicle so respawn isn't stuck on it
      if (p.vehicleId && !p.alive) {
        const dv = this.vehicles.find(vv => vv.id === p.vehicleId);
        if (dv) { dv.riderId = null; dv.vx = 0; dv.vy = 0; }
        p.vehicleId = null;
      }

      // Auto-stand from seat on movement input
      if (p.inSeat && p.input && (p.input.dx || p.input.dy)) {
        if (p.seatKind === 'chess') this.chessStand(p.id);   // also free the colour + notify
        else if (p.seatKind === 'pool') this.poolStand(p.id);
        this._freeAnySeat(p);
        this._broadcastRoom();
      }
      // Keep seated chess/pool players squarely facing their board/table.
      if (p.inSeat && p.seatKind === 'chess' && p._chessFacing !== undefined) p.angle = p._chessFacing;
      if (p.inSeat && p.seatKind === 'pool' && p._poolFacing !== undefined) p.angle = p._poolFacing;

      // Auto-spectate: STANDING ON a spectator seat views that spar; slide off = stop. But
      // standing near a queue marker means you're trying to QUEUE — never sit there.
      if (!p.matchKey && !p.inSeat) {
        let atQueue = false;
        for (const k in C.SPAR_ROOMS) {
          const qm = C.SPAR_ROOMS[k].queueMarker;
          if (qm && Math.abs(p.x - qm.x) < 70 && Math.abs(p.y - qm.y) < 70) { atQueue = true; break; }
        }
        let onSpec = null;
        if (!atQueue) {
          for (const s of this.specSeats) {
            // Side seats (west/east, flush against a spar wall in high-traffic lanes) must NOT
            // auto-grab passers-by — only the seats in front of a room do. This is what made
            // people walking past Showdown suddenly snap into spectating it.
            if (s.side) continue;
            if (Math.abs(p.x - s.x) < 16 && Math.abs(p.y - s.y) < 16) { onSpec = s; break; }
          }
        }
        if (onSpec) { if (p.spectatingSpar !== onSpec.sparKey) { p.spectatingSpar = onSpec.sparKey; p._specAuto = true; } }
        else if (p._specAuto) { p.spectatingSpar = null; p._specAuto = false; }
      }


      if (p.vehicleId) {
        // Mounted: the vehicle loop already set p.x/p.y. Run the SAME tick() as everyone
        // else — it skips movement for riders (vehicleId) but handles shooting/reload/zone
        // through the single canonical code path. (Fixes double-fire from a duplicate path.)
        const v = this.vehicles.find(vv => vv.id === p.vehicleId);
        const newB = p.tick(dt, this.walls);
        // Re-sync rider to the vehicle so tick's wall-resolve can't drift them off the craft
        if (v) { p.x = v.x; p.y = v.y; }
        for (const b of newB) {
          if (b.melee) this._processMelee(b, p);
          else this.bullets.push(b);
        }
        continue;
      }
      const newB = p.tick(dt, this.walls);
      this._pongConfine(p);   // pong fighters are held to their side of the net
      // The vault is a solid tower — never allow standing inside its footprint (no camping
      // in the hitbox). Fight around it.
      if (!p.vehicleId) this._pushOutOfVault(p);
      // During a spar countdown / round break, fighters can move but not deal damage yet.
      const ms = this.matches[p.matchKey]?.state;
      const _mkRoom = p.matchKey && C.SPAR_ROOMS[p.matchKey];
      if (p.role === 'fighter' && p.matchKey && (ms === 'countdown' || ms === 'roundbreak' || (_mkRoom && _mkRoom.pong))) continue;
      for (const b of newB) {
        if (b.melee) this._processMelee(b, p);
        else this.bullets.push(b);
      }
    }

    // Bots — AI and combat (spar bots + PK bots)
    for (const [, bot] of this.bots) {
      // Pong paddle bot — track the ball vertically on its own half; no combat AI.
      { const bm = bot.matchKey && this.matches[bot.matchKey], brm = bot.matchKey && C.SPAR_ROOMS[bot.matchKey];
        if (bm && brm && brm.pong && bm.state === 'fighting' && bm.ball) {
          const f = brm.floor, midx = f.x + f.w / 2, side = bm.fighters[1] === bot.id ? 1 : 0;
          bot.alive = true; bot.hp = bot.maxHP;
          const step = C.PLAYER.speed * 0.82 * dt;
          bot.y += Math.max(-step, Math.min(step, bm.ball.y - bot.y));
          bot.y = Math.max(f.y + 16, Math.min(f.y + f.h - 16, bot.y));
          const homeX = side === 0 ? f.x + f.w * 0.16 : f.x + f.w * 0.84;
          bot.x += (homeX - bot.x) * 0.1;
          bot.x = side === 0 ? Math.max(f.x + 15, Math.min(midx - 14, bot.x)) : Math.max(midx + 14, Math.min(f.x + f.w - 15, bot.x));
          bot.angle = side === 0 ? 0 : Math.PI;
          continue;
        } }
      if (bot.mode === 'exhibit') { this._tickExhibit(bot, dt); continue; }   // the lounge duel
      if (bot.role === 'range-dummy') {
        // Stationary gun-range target — no AI; respawn shortly after being shot
        if (!bot.alive) {
          bot.respawnTimer = (bot.respawnTimer ?? 3) - dt;
          if (bot.respawnTimer <= 0) { bot.hp = bot.maxHP; bot.alive = true; bot.respawnTimer = 3; }
        }
        continue;
      }
      if (bot.mode === 'pk') {
        if (!bot.alive) {
          bot.respawnTimer = (bot.respawnTimer ?? 14) - dt;
          if (bot.respawnTimer <= 0) {
            if (bot.role === 'potus' || bot.role === 'agent' || bot.role === 'griffith' || bot.role === 'counter') { this.bots.delete(bot.id); continue; }
            if (bot.role === 'pk-bot') this._respawnPkBot(bot);
            else { bot.x = bot.homeX ?? bot.x; bot.y = bot.homeY ?? bot.y; bot.hp = bot.maxHP; bot.alive = true; }
            bot._aggroId = null; bot._aggroT = 0; bot._patrolTo = null;   // wake up calm + reset patrol
            // Ambient bots stay DOWN for a good while — a kill should feel like it cleared
            // the area, not spawn a fresh swarm. Staggered so they don't all pop at once.
            const RW = C.WANDER_BOTS || {};
            bot.respawnTimer = (RW.RESPAWN_MIN || 18) + Math.random() * ((RW.RESPAWN_MAX || 26) - (RW.RESPAWN_MIN || 18));
          }
          continue;
        }
        // THE COUNTER hunts GRIFFITH (a bot), not the player. Enemy of your enemy.
        if (bot.role === 'counter') {
          const griff = this.bots.get(bot.huntId);
          if (griff && griff.alive) {
            const nb = bot.tick(dt, this.walls, griff);
            this._pushOutOfVault(bot);
            // resolve the Counter's shots against Griffith directly (bot-vs-bot)
            for (const nbb of nb) {
              if (nbb.melee) { this._processMelee(nbb, bot); continue; }
              const gd = Math.hypot(nbb.x - griff.x, nbb.y - griff.y);
              if (gd < 220) {   // near enough to matter — cheap pre-check; real hit below
              }
              this.bullets.push(nbb);
            }
            continue;
          }
          bot.tick(dt, this.walls, null);
          continue;
        }
        // AGENTS (and GRIFFITH) lock onto their mark and pursue across the map — no leash.
        if ((bot.role === 'agent' || bot.role === 'griffith') && bot.huntId) {
          let mark = this.players.get(bot.huntId);
          // If the Counter is hunting Griffith, Griffith fights back — engaging whichever
          // threat (Counter or player mark) is closer.
          if (bot.role === 'griffith') {
            let counter = null;
            for (const [, o] of this.bots) if (o.role === 'counter' && o.alive) { counter = o; break; }
            if (counter) {
              const dm = mark && mark.alive ? Math.hypot(mark.x - bot.x, mark.y - bot.y) : Infinity;
              const dc = Math.hypot(counter.x - bot.x, counter.y - bot.y);
              if (dc < dm) mark = counter;
            }
          }
          if (mark && mark.alive) {
            const nb = bot.tick(dt, this.walls, mark);
            this._pushOutOfVault(bot);
            for (const nbb of nb) { if (nbb.melee) this._processMelee(nbb, bot); else this.bullets.push(nbb); }
            continue;
          }
          // Mark down (or gone) → confirm, then withdraw a few seconds later.
          if (bot.role === 'griffith') { bot.despawnT = Math.min(bot.despawnT, 5); bot.tick(dt, this.walls, null); continue; }
          if (!this._agentsLeaving) {
            this._agentsLeaving = 1;
            this.io.emit('chat', { system:true, text:'▮ TARGET NEUTRALISED. AGENTS WITHDRAWING.', color:'#8a8f98' });
            for (const [, o] of this.bots) if (o.role === 'agent') o.despawnT = Math.min(o.despawnT, 4);
          }
          bot.tick(dt, this.walls, null);
          continue;
        }
        // The President WALKS the platform and carries a sidearm. He never picks fights —
        // but shoot at him and he shoots back for a while before composing himself.
        if (bot.role === 'potus') {
          bot._angryT = Math.max(0, (bot._angryT || 0) - dt);
          let mark = null;
          if (bot._angryAt && bot._angryT > 0) {
            const a = this.players.get(bot._angryAt);
            if (a && a.alive && this._openWorld(a) && Math.hypot(a.x - bot.x, a.y - bot.y) < 520) mark = a;
          }
          const nb = bot.tick(dt, this.walls, mark);
          if (!mark) {
            // Presidential stroll — pick a point on the platform, walk to it, pause, repeat.
            bot._strollT = (bot._strollT ?? 0) - dt;
            if (bot._strollT <= 0 || bot._strollTo === undefined) {
              bot._strollT = 2.5 + Math.random() * 3.5;
              bot._strollTo = {
                x: C.PK.x + 120 + Math.random() * (C.PK.w - 240),
                y: C.PK.y + 80  + Math.random() * (C.PK.h - 160),
              };
            }
            const sdx = bot._strollTo.x - bot.x, sdy = bot._strollTo.y - bot.y;
            const sd = Math.hypot(sdx, sdy);
            if (sd > 14) {
              const sp = C.PLAYER.speed * 0.42 * dt;   // dignified pace
              bot.x += (sdx / sd) * sp; bot.y += (sdy / sd) * sp;
              bot.angle = Math.atan2(sdy, sdx);
              resolveWalls(bot, C.PLAYER.radius, this.walls);
            }
          }
          bot.x = Math.max(C.PK.x + 24, Math.min(C.PK.x + C.PK.w - 24, bot.x));
          bot.y = Math.max(C.PK.y + 24, Math.min(C.PK.y + C.PK.h - 24, bot.y));
          this._pushOutOfVault(bot);
          for (const b of nb) { if (b.melee) this._processMelee(b, bot); else this.bullets.push(b); }
          continue;
        }
        // Ambient bots are PEACEFUL until you engage them. They only fight the player who
        // shot/hit them (aggro), and only for a while — no auto-aggro on anyone who happens
        // to walk past. This is what stops the start flanks from plinking passers-by.
        bot._aggroT = Math.max(0, (bot._aggroT || 0) - dt);
        let target = null;
        if (bot._aggroId && bot._aggroT > 0) {
          const a = this.players.get(bot._aggroId);
          const reach = (bot.leash || 320) + 260;   // gives a little chase, then stands down
          if (a && a.alive && this._openWorld(a) && Math.hypot(a.x - bot.x, a.y - bot.y) < reach) target = a;
        }
        if (!target) bot._aggroId = null;
        bot.zone = { type: (bot.role === 'pk-bot' ? 'pk' : bot.role === 'vault-bot' ? 'vault' : 'lobby'), room: C.PK };
        const newB = bot.tick(dt, this.walls, target); this._pushOutOfVault(bot);
        // Not fighting anyone → stroll a slow patrol around the home anchor.
        if (!target) {
          bot._patrolT = (bot._patrolT ?? 0) - dt;
          if (bot._patrolT <= 0 || !bot._patrolTo) {
            bot._patrolT = 2.0 + Math.random() * 3.0;
            const R = (bot.leash || 300) * 0.6;
            const hx = bot.homeX ?? bot.x, hy = bot.homeY ?? bot.y;
            bot._patrolTo = { x: hx + (Math.random() * 2 - 1) * R, y: hy + (Math.random() * 2 - 1) * R };
          }
          const pdx = bot._patrolTo.x - bot.x, pdy = bot._patrolTo.y - bot.y;
          const pd = Math.hypot(pdx, pdy);
          if (pd > 12) {
            const spd = C.PLAYER.speed * ((C.WANDER_BOTS && C.WANDER_BOTS.PATROL_SPEED) || 0.34) * dt;
            bot.x += (pdx / pd) * spd; bot.y += (pdy / pd) * spd;
            bot.angle = Math.atan2(pdy, pdx);
            resolveWalls(bot, C.PLAYER.radius, this.walls);
          }
        }
        if (bot.role === 'pk-bot') {
          // Corner PK bots leash to their anchor so the 4-corner layout holds.
          const hx = bot.homeX ?? bot.x, hy = bot.homeY ?? bot.y, R = bot.leash || 340;
          const dh = Math.hypot(bot.x - hx, bot.y - hy);
          if (dh > R) { bot.x = hx + (bot.x - hx) / dh * R; bot.y = hy + (bot.y - hy) / dh * R; }
          // and never leave the PK rect
          bot.x = Math.max(C.PK.x + 20, Math.min(C.PK.x + C.PK.w - 20, bot.x));
          bot.y = Math.max(C.PK.y + 20, Math.min(C.PK.y + C.PK.h - 20, bot.y));
        } else {
          // prowlers/guardians roam near their home (don't migrate to PK)
          const hx = bot.homeX ?? bot.x, hy = bot.homeY ?? bot.y, R = bot.leash || 320;
          const dh = Math.hypot(bot.x - hx, bot.y - hy);
          if (dh > R) { bot.x = hx + (bot.x - hx) / dh * R; bot.y = hy + (bot.y - hy) / dh * R; }
          bot.x = Math.max(60, Math.min(C.WORLD.W - 60, bot.x));
          bot.y = Math.max(60, Math.min(C.WORLD.H - 60, bot.y));
          // Keep ambient bots OUT of every spar room AND a buffer around it — they shouldn't
          // hover at the edge trying to shoot into matches.
          const MG = 48;
          for (const k in C.SPAR_ROOMS) {
            const s = C.SPAR_ROOMS[k];
            if (bot.x > s.x - MG && bot.x < s.x + s.w + MG && bot.y > s.y - MG && bot.y < s.y + s.h + MG) {
              const left = bot.x - (s.x - MG), right = (s.x + s.w + MG) - bot.x;
              const top = bot.y - (s.y - MG), bottom = (s.y + s.h + MG) - bot.y;
              const mn = Math.min(left, right, top, bottom);
              if (mn === left) bot.x = s.x - MG - 1; else if (mn === right) bot.x = s.x + s.w + MG + 1;
              else if (mn === top) bot.y = s.y - MG - 1; else bot.y = s.y + s.h + MG + 1;
            }
          }
        }
        for (const b of newB) {
          if (b.melee) this._processMelee(b, bot);
          else this.bullets.push(b);
        }
        continue;
      }
      // Spar bot — target nearest living enemy fighter (player or bot)
      const m = this.matches[bot.matchKey];
      if (!m || m.state !== 'fighting') continue;
      const teamA = m.key === 'twos' ? [m.fighters[0], m.fighters[1]] : null;
      const botInA = teamA ? teamA.includes(bot.id) : false;
      let target = null, td = 1e9;
      for (const id of m.fighters) {
        if (id === bot.id) continue;
        if (teamA && (teamA.includes(id) === botInA)) continue; // skip teammates
        const ent = this.players.get(id) || this.bots.get(id);
        if (!ent || !ent.alive) continue;
        if (ent.matchKey !== m.key) continue;   // left/ejected the match → NOT a target (fixes outside-arena distraction)
        const d = Math.hypot(ent.x - bot.x, ent.y - bot.y);
        if (d < td) { td = d; target = ent; }
      }
      const newB = bot.tick(dt, this.walls, target);
      // Keep match bots INSIDE their arena — never let them drift toward people outside it.
      const rr = C.SPAR_ROOMS[bot.matchKey];
      if (rr) {
        bot.x = Math.max(rr.x + 18, Math.min(rr.x + rr.w - 18, bot.x));
        bot.y = Math.max(rr.y + 18, Math.min(rr.y + rr.h - 18, bot.y));
      }
      for (const b of newB) {
        if (b.melee) this._processMelee(b, bot);
        else this.bullets.push(b);
      }
    }

    // Vault
    this.vault.tick(dt);
    this._tickPool(dt);
    this._tickTrains(dt);
    this._tickTurrets(dt);
    this._tickEasterEgg(dt);
    this._tickWarps();
    this._tickVehicles();

    // Vault coin reward — squad owns? give each member +1 coin/min while in vault zone
    this.vaultCoinAccum += dt;
    if (this.vaultCoinAccum >= 60) {
      this.vaultCoinAccum = 0;
      const owner = db.getCurrentVaultOwner();
      if (owner) {
        for (const [, p] of this.players) {
          if (p.squadId === owner.id && p.zone.type === 'vault') {
            this._giveCoins(p, C.ECONOMY.VAULT_OWN_COIN_PER_MIN);
          }
        }
      }
    }

    // Bullets
    const dead = [];
    for (const b of this.bullets) {
      const px = b.x, py = b.y;
      // Path style — slight non-linear flavor for select weapons
      if (b.pathStyle && b.pathStyle !== 'straight') {
        b.age = (b.age || 0) + dt;
        const sp = Math.hypot(b.vx, b.vy) || 1;
        const dx = b.vx / sp, dy = b.vy / sp;     // forward unit
        const perpX = -dy, perpY = dx;             // perpendicular unit
        if (b.pathStyle === 'wave') {
          // Sine-modulated lateral velocity around base direction
          const phase = b.age * (b.pathFreq || 9);
          const w = Math.cos(phase) * (b.pathAmp || 5) * 8;
          b.vx = dx * sp + perpX * w * b.pathSide;
          b.vy = dy * sp + perpY * w * b.pathSide;
        } else if (b.pathStyle === 'drift') {
          // Constant lateral velocity (slight drift)
          b.vx = dx * sp + perpX * (b.pathAmp || 5) * b.pathSide;
          b.vy = dy * sp + perpY * (b.pathAmp || 5) * b.pathSide;
        } else if (b.pathStyle === 'curve') {
          // Gradual curve — accelerate perpendicular
          b.vx += perpX * (b.pathAmp || 0.8) * sp * dt * b.pathSide;
          b.vy += perpY * (b.pathAmp || 0.8) * sp * dt * b.pathSide;
        }
      }
      const bw = C.WEAPONS[b.weapon];
      // Magnet — gently curve toward the nearest enemy (assist, not auto-aim)
      if (bw && bw.homing) {
        let tx = null, ty = null, bd = bw.homing.radius * bw.homing.radius;
        for (const [, e] of this.players) { if (e.id === b.ownerId || !e.alive) continue; const dx=e.x-b.x, dy=e.y-b.y, d2=dx*dx+dy*dy; if (d2<bd){bd=d2;tx=e.x;ty=e.y;} }
        for (const [, e] of this.bots) { if (!e.alive) continue; const dx=e.x-b.x, dy=e.y-b.y, d2=dx*dx+dy*dy; if (d2<bd){bd=d2;tx=e.x;ty=e.y;} }
        if (tx !== null) {
          const ang = Math.atan2(ty - b.y, tx - b.x);
          const sp = Math.hypot(b.vx, b.vy) || 1;
          b.vx += Math.cos(ang) * bw.homing.strength * dt;
          b.vy += Math.sin(ang) * bw.homing.strength * dt;
          const ns = Math.hypot(b.vx, b.vy) || 1;   // preserve speed
          b.vx = b.vx / ns * sp; b.vy = b.vy / ns * sp;
        }
      }
      // Boomerang — decelerate, stop, then fly back to the thrower
      if (bw && bw.returns) {
        b.age = (b.age || 0) + dt;
        if (!b._returning && b.age >= bw.returns) {
          b._returning = true;
          const o = this.players.get(b.ownerId) || this.bots.get(b.ownerId);
          if (o) { const ang = Math.atan2(o.y - b.y, o.x - b.x); const sp = Math.hypot(b.vx, b.vy) || 1; b.vx = Math.cos(ang)*sp; b.vy = Math.sin(ang)*sp; }
        }
        if (b._returning) {
          const o = this.players.get(b.ownerId) || this.bots.get(b.ownerId);
          if (o) { const ang = Math.atan2(o.y - b.y, o.x - b.x); const sp = Math.hypot(b.vx, b.vy) || 1; b.vx = Math.cos(ang)*sp; b.vy = Math.sin(ang)*sp;
            if (Math.hypot(o.x-b.x, o.y-b.y) < 18) { dead.push(b); continue; } }
        }
      }
      b.x += b.vx * dt; b.y += b.vy * dt; b.lifetime -= dt;
      if (b.lifetime <= 0) { this._onWeaponMiss(b); dead.push(b); continue; }
      let wset = this.walls;
      if (b.ignoreRect) {
        const ir = b.ignoreRect;   // clears ONLY the cover you hung your gun over
        wset = this.walls.filter(w => !(w.x === ir.x && w.y === ir.y && w.w === ir.w && w.h === ir.h));
      } else if (C.WEAPONS[b.weapon]?.overObstacles) {
        wset = this.wallsHigh;
      }
      const _bw2 = C.WEAPONS[b.weapon];
      // ── MINE: already stuck? tick its arm timer + proximity trigger, skip movement ──
      if (b.stuck) {
        const S = _bw2.sticky;
        b.armT = (b.armT || 0) - dt;
        b.lifetime -= dt;
        if (b.lifetime <= 0) { dead.push(b); continue; }
        if (b.armT <= 0) {
          let trip = null;
          for (const [, e] of this.players) { if (e.id === b.ownerId || !e.alive) continue; if (Math.hypot(e.x-b.x, e.y-b.y) < S.trigger) { trip = e; break; } }
          if (!trip) for (const [, e] of this.bots) { if (!e.alive) continue; if (Math.hypot(e.x-b.x, e.y-b.y) < S.trigger) { trip = e; break; } }
          if (trip) {
            const owner = this.players.get(b.ownerId);
            this._blast(b.x, b.y, S.blast, S.damage, owner, 'mine', false);
            this.io.emit('explosion', { x: Math.round(b.x), y: Math.round(b.y), r: S.blast });
            dead.push(b); continue;
          }
        }
        continue;
      }
      const wallHit = firstWallHit(px, py, b.x, b.y, wset);
      if (wallHit !== null) {
        // MINE sticks to the surface instead of dying
        if (_bw2 && _bw2.sticky) {
          const hx = px + wallHit.t * (b.x - px), hy = py + wallHit.t * (b.y - py);
          b.stuck = 1; b.x = hx; b.y = hy; b.vx = 0; b.vy = 0;
          b.armT = _bw2.sticky.arm; b.lifetime = _bw2.sticky.life;
          this.io.emit('mineStick', { x: Math.round(hx), y: Math.round(hy) });
          continue;
        }
        if ((b.bouncesLeft || 0) > 0) {
          // Ricochet — reflect the bullet off the surface it struck (one bounce).
          const w = wallHit.wall;
          const hx = px + wallHit.t * (b.x - px), hy = py + wallHit.t * (b.y - py);
          const dLeft = Math.abs(hx - w.x), dRight = Math.abs(hx - (w.x + w.w));
          const dTop = Math.abs(hy - w.y), dBot = Math.abs(hy - (w.y + w.h));
          const minD = Math.min(dLeft, dRight, dTop, dBot);
          if (minD === dLeft || minD === dRight) b.vx = -b.vx; else b.vy = -b.vy;
          b.bouncesLeft--;
          const spd = Math.hypot(b.vx, b.vy) || 1;
          b.x = hx + (b.vx / spd) * 3; b.y = hy + (b.vy / spd) * 3;  // nudge off the wall
          this.io.emit('ricochet', { x: Math.round(hx), y: Math.round(hy) });
        } else {
          this._onWeaponMiss(b); dead.push(b); continue;
        }
      }
      // Check vault hit
      if (this.vault.testBulletHit(b)) {
        const shooter = this.players.get(b.ownerId);
        if (shooter && (shooter.zone.type === 'vault' || shooter.zone.type === 'pk')) {
          const owner = db.getCurrentVaultOwner();
          if (owner && shooter.squadId && shooter.squadId === owner.id) {
            this.vault.heal?.(b.damage, shooter);      // your squad owns it → repair it
          } else {
            this.vault.applyDamage(b.damage, shooter);  // enemy vault → damage it
          }
        }
        dead.push(b);
        continue;
      }
      // Player/bot hit on a bot
      let hitBot = false;
      for (const [, bot] of this.bots) {
        if (bot.id === b.ownerId || !bot.alive) continue;
        const shooterP = this.players.get(b.ownerId);
        const shooterB = this.bots.get(b.ownerId);
        let canHit = false;
        if (bot.role === 'range-dummy') {
          canHit = !!(shooterP && this._inGunRange(shooterP.x, shooterP.y));
        } else if (bot.mode === 'pk') {
          if (bot.role === 'potus') {
            canHit = !!shooterP && this._openWorld(shooterP);   // only a PLAYER can shoot the President
          } else if (shooterB && shooterB.role === 'counter') {
            canHit = (bot.role === 'griffith');                  // the Counter only shoots Griffith
          } else if (shooterB && (shooterB.role === 'agent' || shooterB.role === 'griffith')) {
            // agents shoot only their mark; Griffith also returns fire on the Counter
            canHit = (shooterB.role === 'griffith' && bot.role === 'counter');
          } else {
            // No friendly fire in the open world: only a PLAYER's rounds hurt an ambient bot.
            canHit = (!!shooterP && this._openWorld(shooterP));
          }
        } else if (bot.mode === 'exhibit') {
          // The lounge duel: only the rival duellist's rounds land (players are behind glass).
          canHit = !!(shooterB && shooterB.mode === 'exhibit' && shooterB.id !== bot.id);
        } else if (shooterP) {
          canHit = (shooterP.matchKey === bot.matchKey && shooterP.role === 'fighter');
        } else if (shooterB && shooterB.matchKey === bot.matchKey) {
          // bot vs bot in same spar — block teammates in 2v2
          const m = this.matches[bot.matchKey];
          if (m && m.key === 'twos') {
            const teamA = [m.fighters[0], m.fighters[1]];
            canHit = teamA.includes(shooterB.id) !== teamA.includes(bot.id);
          } else canHit = true; // FFA / 1v1
        }
        if (!canHit) continue;
        if (Math.hypot(b.x - bot.x, b.y - bot.y) <= C.PLAYER.radius + C.BULLET_RADIUS) {
          if (b.hitIds && b.hitIds.has(bot.id)) continue;
          const dmg = bot.takeDamage(b.damage);
          // Shoot the President and he shoots back — for a while.
          if (bot.role === 'potus' && this.players.has(b.ownerId)) { bot._angryAt = b.ownerId; bot._angryT = 9; }
          // Engage an ambient bot and it turns on YOU — otherwise it stays peaceful.
          if (shooterP && (bot.role === 'kz-bot' || bot.role === 'pk-bot' || bot.role === 'vault-bot')) {
            bot._aggroId = b.ownerId; bot._aggroT = (C.WANDER_BOTS && C.WANDER_BOTS.AGGRO_SEC) || 8;
          }
          this._lastHitVictim = bot;
          this.io.emit('hit', {targetId:bot.id, damage:dmg, bx:b.x, by:b.y, weapon:b.weapon});
          this._lifesteal(b, dmg);
          this._applySlow(b, bot); this._applyScramble(b, bot);
          this._onWeaponHit(b);
          if (C.WEAPONS[b.weapon]?.pierce) { (b.hitIds ??= new Set()).add(bot.id); continue; }
          dead.push(b); hitBot = true;
          if (!bot.alive) {
            if (bot.role === 'range-dummy') {
              bot.respawnTimer = 3; // pops back up shortly
            } else if (bot.role === 'potus' || bot.role === 'agent' || bot.role === 'griffith' || bot.role === 'counter') {
              // Special roles never respawn as ambient PK bots — they run the event chain.
              if (shooterP && bot.role !== 'griffith') {
                this._giveCoins(shooterP, C.ECONOMY.PK_KILL * (bot.role === 'potus' ? 5 : 2));
              }
              this._onBotKilled(bot, shooterP || shooterB);
            } else if (bot.mode === 'pk') {
              if (shooterP) {
                this._giveCoins(shooterP, C.ECONOMY.PK_KILL);
                this._pkEventScore(shooterP);
              }
              if (shooterP) this.io.emit('pkKill', {killerName:shooterP.name, victimName:bot.name, victimId:bot.id});
              { const RW = C.WANDER_BOTS || {}; bot.respawnTimer = (RW.RESPAWN_MIN || 18) + Math.random() * ((RW.RESPAWN_MAX || 26) - (RW.RESPAWN_MIN || 18)); }
            } else {
              this._onBotKilled(bot, shooterP || shooterB);
            }
          }
          if (C.WEAPONS[b.weapon]?.pierce) { (b.hitIds ??= new Set()).add(bot.id); hitBot = false; continue; }
          break;
        }
      }
      if (hitBot) continue;
      for (const [sid, p] of this.players) {
        if (sid === b.ownerId || !p.alive) continue;
        let shooter = this.players.get(b.ownerId);
        const botShooter = this.bots.get(b.ownerId);
        if (botShooter) {
          // PK/ambient bot — hit any open-world player
          if (botShooter.mode === 'pk') {
            if (!this._openWorld(p)) continue;
          } else {
            if (botShooter.matchKey !== p.matchKey || p.role !== 'fighter') continue;
            const m = this.matches[botShooter.matchKey];
            if (m && m.key === 'twos') {
              const teamA = [m.fighters[0], m.fighters[1]];
              if (teamA.includes(botShooter.id) === teamA.includes(p.id)) continue; // teammate
            }
          }
          if (Math.hypot(b.x - p.x, b.y - p.y) <= C.PLAYER.radius + C.BULLET_RADIUS) {
            if (this._deflectsBullet(p, b)) { this.io.emit('deflect', {targetId:sid, x:Math.round(b.x), y:Math.round(b.y)}); dead.push(b); break; }
            const dmg = p.takeDamage(b.damage);
            this.io.emit('hit', {targetId:sid, damage:dmg, bx:b.x, by:b.y, weapon:b.weapon});
            this._lastHitVictim = p;
        this._lifesteal(b, dmg);
            this._applySlow(b, p); this._applyScramble(b, p);
            this._onWeaponHit(b);
            dead.push(b);
            if (!p.alive) {
              if (botShooter.mode === 'pk') {
                p.losses++; p.streak = 0;
                p.respawnTimer = C.PK.respawn;
                this.io.emit('pkKill', {killerName:botShooter.name, victimName:p.name, victimId:p.id});
              } else {
                this._onPlayerKilledByBot(p, botShooter);
              }
            }
            break;
          }
          continue;
        }
        if (!shooter) continue;
        const inSameSpar = p.matchKey && p.matchKey === shooter.matchKey && p.role === 'fighter' && shooter.role === 'fighter';
        // PK + Vault are ONE combat unit — anyone in either zone can fight anyone else in either.
        const bothPKVault = (p.zone.type === 'pk' || p.zone.type === 'vault') && (shooter.zone.type === 'pk' || shooter.zone.type === 'vault');
        // Killzone: outside spar match, outside safe area, neither in spar
        const bothInKillzone = !p.matchKey && !shooter.matchKey
                              && !isSafe(p.x, p.y) && !isSafe(shooter.x, shooter.y)
                              && p.zone.type !== 'spar' && shooter.zone.type !== 'spar';
        if (!inSameSpar && !bothPKVault && !bothInKillzone) continue;
        // Friendly fire in 2v2
        if (inSameSpar && p.matchKey === 'twos') {
          const m = this.matches['twos'];
          if (m) {
            const teamA = [m.fighters[0],m.fighters[1]];
            if (teamA.includes(sid) === teamA.includes(b.ownerId)) continue;
          }
        }
        // Squadmates never damage each other inside the PK/Vault unit (fight as a unit)
        if (bothPKVault && p.squadId && shooter.squadId && p.squadId === shooter.squadId) continue;
        if (Math.hypot(b.x - p.x, b.y - p.y) <= C.PLAYER.radius + C.BULLET_RADIUS) {
          if (b.hitIds && b.hitIds.has(sid)) continue;          // pierce: only hit each target once
          if (this._deflectsBullet(p, b)) { this.io.emit('deflect', {targetId:sid, x:Math.round(b.x), y:Math.round(b.y)}); dead.push(b); break; }
          const dmg = p.takeDamage(b.damage);
          this.io.emit('hit', {targetId:sid, damage:dmg, bx:b.x, by:b.y, weapon:b.weapon});
          this._lastHitVictim = p;
          this._lifesteal(b, dmg);
          this._applySlow(b, p); this._applyScramble(b, p);
          this._onWeaponHit(b);
          if (!p.alive) this._onKill(p, shooter, inSameSpar);
          if (C.WEAPONS[b.weapon]?.pierce) { (b.hitIds ??= new Set()).add(sid); continue; }   // RAIL punches through
          dead.push(b);
          break;
        }
      }
    }
    // Explosive rounds (grenade launcher) detonate wherever they were removed (impact/wall/timeout)
    for (const b of dead) { const wd = C.WEAPONS[b.weapon]; if (wd && wd.explosive) this._explode(b); }
    this.bullets = this.bullets.filter(b => !dead.includes(b));

    this._broadcastSnap();
  }

  _processMelee(swing, owner) {
    const ownerIsBot = owner.isBot;
    // Bot swinger → only hit their player opponent
    if (ownerIsBot) {
      for (const [sid, p] of this.players) {
        if (!p.alive) continue;
        if (p.matchKey !== owner.matchKey || p.role !== 'fighter') continue;
        const dx = p.x - owner.x, dy = p.y - owner.y;
        const dist = Math.hypot(dx, dy);
        if (dist > swing.range + C.PLAYER.radius) continue;
        const tAng = Math.atan2(dy, dx);
        let diff = tAng - swing.angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) > 0.9) continue;
        const dmg = p.takeDamage(swing.damage);
        this.io.emit('hit', {targetId:sid, damage:dmg, bx:p.x, by:p.y, weapon:'blade'});
        if (!p.alive) this._onPlayerKilledByBot(p, owner);
      }
      this.io.emit('swing', {x:swing.x, y:swing.y, angle:swing.angle, range:swing.range, ownerId:swing.ownerId, weapon:swing.weapon});
      return;
    }
    // Player swinger → hit bots first, then players
    // Melee also cracks the vault (swing at the tower to breach / repair as owner)
    if (!ownerIsBot && owner.zone && (owner.zone.type === 'vault' || owner.zone.type === 'pk')) {
      const v = C.VAULT_ZONE.vault;
      const cxv = Math.max(v.x, Math.min(owner.x, v.x + v.w));
      const cyv = Math.max(v.y, Math.min(owner.y, v.y + v.h));
      if (Math.hypot(cxv - owner.x, cyv - owner.y) <= swing.range + C.PLAYER.radius) {
        const vOwner = db.getCurrentVaultOwner();
        if (vOwner && owner.squadId && owner.squadId === vOwner.id) this.vault.heal?.(swing.damage, owner);
        else this.vault.applyDamage(swing.damage, owner);
      }
    }
    for (const [, bot] of this.bots) {
      if (!bot.alive) continue;
      if (bot.matchKey !== owner.matchKey) continue;
      const dx = bot.x - owner.x, dy = bot.y - owner.y;
      const dist = Math.hypot(dx, dy);
      if (dist > swing.range + C.PLAYER.radius) continue;
      const tAng = Math.atan2(dy, dx);
      let diff = tAng - swing.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      if (Math.abs(diff) > 0.9) continue;
      const dmg = bot.takeDamage(swing.damage);
      if (bot.role === 'potus' && !owner.isBot) { bot._angryAt = owner.id; bot._angryT = 9; }
      if (!owner.isBot && (bot.role === 'kz-bot' || bot.role === 'pk-bot' || bot.role === 'vault-bot')) {
        bot._aggroId = owner.id; bot._aggroT = (C.WANDER_BOTS && C.WANDER_BOTS.AGGRO_SEC) || 8;
      }
      this.io.emit('hit', {targetId:bot.id, damage:dmg, bx:bot.x, by:bot.y, weapon:'blade'});
      if (!bot.alive) this._onBotKilled(bot, owner);
    }
    for (const [sid, p] of this.players) {
      if (sid === owner.id || !p.alive) continue;
      const inSameSpar = p.matchKey && p.matchKey === owner.matchKey && p.role === 'fighter' && owner.role === 'fighter';
      const bothPKVault = (p.zone.type === 'pk' || p.zone.type === 'vault') && (owner.zone.type === 'pk' || owner.zone.type === 'vault');
      const bothInKillzone = !p.matchKey && !owner.matchKey
                            && !isSafe(p.x, p.y) && !isSafe(owner.x, owner.y)
                            && p.zone.type !== 'spar' && owner.zone.type !== 'spar';
      if (!inSameSpar && !bothPKVault && !bothInKillzone) continue;
      if (inSameSpar && p.matchKey === 'twos') {
        const m = this.matches['twos'];
        if (m) { const teamA = [m.fighters[0],m.fighters[1]]; if (teamA.includes(sid) === teamA.includes(owner.id)) continue; }
      }
      if (bothPKVault && p.squadId && owner.squadId && p.squadId === owner.squadId) continue;
      const dx = p.x - owner.x, dy = p.y - owner.y;
      const dist = Math.hypot(dx, dy);
      if (dist > swing.range + C.PLAYER.radius) continue;
      const tAng = Math.atan2(dy, dx);
      let diff = tAng - swing.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      if (Math.abs(diff) > 0.9) continue;
      const dmg = p.takeDamage(swing.damage);
      this.io.emit('hit', {targetId:sid, damage:dmg, bx:p.x, by:p.y, weapon:'blade'});
      if (!p.alive) this._onKill(p, owner, inSameSpar);
    }
    // Melee works on the vault tower too — swing near it to breach (or repair, if your squad owns it)
    if (owner.zone && (owner.zone.type === 'vault' || owner.zone.type === 'pk')) {
      const v = C.VAULT_ZONE.vault;
      const nx = Math.max(v.x, Math.min(owner.x, v.x + v.w));
      const ny = Math.max(v.y, Math.min(owner.y, v.y + v.h));
      if (Math.hypot(owner.x - nx, owner.y - ny) <= swing.range + C.PLAYER.radius) {
        const tAng = Math.atan2(ny - owner.y, nx - owner.x);
        let diff = tAng - swing.angle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) <= 0.9) {
          const ownerSquad = db.getCurrentVaultOwner();
          if (ownerSquad && owner.squadId && owner.squadId === ownerSquad.id) this.vault.heal?.(swing.damage, owner);
          else this.vault.applyDamage(swing.damage, owner);
        }
      }
    }
    this.io.emit('swing', {x:swing.x, y:swing.y, angle:swing.angle, range:swing.range, ownerId:swing.ownerId, weapon:swing.weapon});
  }

  // ── Best-of-3 rounds ──
  _awardRound(m, winnerId, reason) {
    if (!m || (m.state !== 'fighting' && m.state !== 'countdown')) return;
    if (!winnerId) { this._endMatch(m, m.fighters[0], reason); return; }
    m.rounds[winnerId] = (m.rounds[winnerId] || 0) + 1;
    const target = Math.ceil((m.bestOf || 1) / 2);  // 2 for best-of-3
    this.io.emit('roundEnd', {sparKey:m.key, winnerId, rounds:m.rounds, roundNum:m.roundNum, target});
    if (m.rounds[winnerId] >= target) {
      this._endMatch(m, winnerId, reason);
    } else {
      this._nextRound(m);
    }
  }
  _nextRound(m) {
    m.roundNum = (m.roundNum || 1) + 1;
    const room = C.SPAR_ROOMS[m.key];
    m.fighters.forEach((id, idx) => {
      const sp = room.spawn[idx % room.spawn.length];
      const p = this.players.get(id);
      if (p) { p.x = sp.x; p.y = sp.y; p.hp = p.maxHP = room.maxHP; p.alive = true; }
      else { const b = this.bots.get(id); if (b) { b.x = sp.x; b.y = sp.y; b.hp = b.maxHP = room.maxHP; b.alive = true; } }
    });
    m.state = 'roundbreak'; m.breakTimer = 1.6;
    this.io.emit('matchState', {sparKey:m.key, state:'roundbreak', roundNum:m.roundNum});
  }

  // Alive fighters in a match — counts both human players and bots.
  _aliveFighters(m) {
    return m.fighters.filter(id => {
      const p = this.players.get(id); if (p) return p.matchKey === m.key && p.alive;
      const b = this.bots.get(id); if (b) return b.alive;
      return false;
    });
  }

  // A fighter (player or bot) died in a spar — resolve win/elimination for any mode.
  _eliminateFromSpar(m, deadId, reason) {
    if (!m || (m.state !== 'fighting' && m.state !== 'countdown')) return;
    const room = C.SPAR_ROOMS[m.key];
    const isBestOf = (m.bestOf || 1) > 1;

    // Release a dead fighter IMMEDIATELY, right beside that spar's queue board — free to walk
    // off the moment they die. Never held until the round ends, never flung to the lobby start.
    const releaseDead = (id) => {
      const dp = this.players.get(id);
      if (!dp) return;
      dp.matchKey = null; dp.role = 'free';
      dp.hp = dp.maxHP = C.PLAYER.maxHP; dp.alive = true;
      const qm = room && room.queueMarker;
      if (qm) { dp.x = qm.x + (Math.random() - 0.5) * 40; dp.y = qm.y + 30; }
    };

    // FFA (Showdown + Arena)
    if (room && (room.showdown || m.key === 'arena')) {
      releaseDead(deadId);
      m.fighters = m.fighters.filter(id => id !== deadId);   // out of the roster entirely
      const alive = this._aliveFighters(m);
      if (alive.length === 1) this._endMatch(m, alive[0], reason);
      else if (alive.length === 0) { m.state = 'idle'; m.fighters = []; m.isBot = false; this.io.emit('matchState', {sparKey:m.key, state:'idle'}); }
      return;
    }
    // 2v2
    if (m.key === 'twos') {
      releaseDead(deadId);
      const teamA = [m.fighters[0], m.fighters[1]];
      const alive = this._aliveFighters(m);
      const aliveA = alive.filter(id => teamA.includes(id));
      const aliveB = alive.filter(id => !teamA.includes(id));
      if (aliveA.length === 0) this._endMatch(m, m.fighters.filter(id => !teamA.includes(id)), reason);
      else if (aliveB.length === 0) this._endMatch(m, teamA, reason);
      return;
    }
    // 1v1
    const alive = this._aliveFighters(m);
    if (alive.length <= 1) {
      const winnerId = alive[0] || m.fighters.find(id => id !== deadId);
      // Best-of (wager) keeps the round system — the loser is respawned for the next round.
      if (isBestOf) this._awardRound(m, winnerId, reason);
      else { releaseDead(deadId); this._endMatch(m, winnerId, reason); }
    }
  }

  _onBotKilled(bot, killer) {
    if (bot.role === 'potus') { this._onPotusKilled(bot, killer); this.bots.delete(bot.id); return; }
    if (bot.role === 'agent') {
      this.bots.delete(bot.id);
      const w = this._agentWave;
      if (w && !w.voided) {
        w.alive--; w.killed++;
        if (killer && this.players.has(killer.id)) w.lastKillerId = killer.id;
        if (w.alive <= 0 && w.killed >= C.AGENTS.count) {
          // Full wave DOWN → a second, cleaner car pulls up. Griffith steps out.
          const tx = Math.round(bot.x), ty = Math.round(bot.y);
          this._griffDrop = { t: C.GRIFFITH?.dropTime || 2.4, x: tx, y: ty, targetId: w.lastKillerId || w.targetId };
          this._agentWave = null;
          this.io.emit('yukonInbound', { x: tx, y: ty });
          this.io.emit('chat', { system:true, text:'▮ ANOTHER CAR. CLEANER. QUIETER. HE ONLY COMES OUT FOR THIS.', color:'#f0f0f4' });
        }
      }
      return;
    }
    if (bot.role === 'counter') {
      this.bots.delete(bot.id);
      if (killer && this.players.has(killer.id)) {
        const bounty = C.COUNTER?.bounty || 900;
        if (killer.accountEmail) { const c = db.adjustCoins(killer.accountEmail, bounty); if (c !== false) killer.coins = c; }
        else killer.coins = (killer.coins || 0) + bounty;
        this.io.emit('chat', { system:true, text:`☠ ${killer.name} DROPPED THE COUNTER. (+⌬${bounty})`, color:'#e03a30' });
      }
      return;
    }
    if (bot.role === 'griffith') {
      this.bots.delete(bot.id);
      if (killer && this.players.has(killer.id)) {
        const bounty = C.GRIFFITH?.bounty || 1500;
        if (killer.accountEmail) {
          const c = db.adjustCoins(killer.accountEmail, bounty); if (c !== false) killer.coins = c;
          // Grant the immaculate suit permanently — it becomes selectable in customization.
          db.grantBody(killer.accountEmail, 'griffith_m');
        } else {
          killer.coins = (killer.coins || 0) + bounty;
        }
        // Auto-equip the trophy suit right now (session + persisted look).
        killer.bodyType = 'griffith_m';
        killer.unlockedGriffith = true;
        if (killer.accountEmail) db.updateProfile(killer.accountEmail, { bodyType: 'griffith_m' });
        this.io.to(killer.id).emit('updateAppearance', { bodyType: 'griffith_m' });
        this.io.to(killer.id).emit('suitUnlocked', { body: 'griffith_m', name: 'IMMACULATE SUIT' });
        this.io.emit('chat', { system:true, text:`☠ ${killer.name} KILLED GRIFFITH AND TOOK THE SUIT. (+⌬${bounty})`, color:'#f0f0f4' });
      }
      return;
    }
    this._eliminateFromSpar(this.matches[bot.matchKey], bot.id, 'kill');
  }

  _onPlayerKilledByBot(victim, bot) {
    this._eliminateFromSpar(this.matches[bot.matchKey], victim.id, 'kill');
  }

  // Shared target-validity check (mirrors the bullet loop) — used by AoE explosions.
  _combatValid(shooter, p) {
    if (!shooter || !p || p === shooter) return { ok:false };
    const inSameSpar = p.matchKey && p.matchKey === shooter.matchKey && p.role === 'fighter' && shooter.role === 'fighter';
    const bothPK    = p.zone && shooter.zone && p.zone.type === 'pk' && shooter.zone.type === 'pk';
    const bothVault = p.zone && shooter.zone && (p.zone.type === 'vault' || p.zone.type === 'pk') && (shooter.zone.type === 'vault' || shooter.zone.type === 'pk');
    const bothKz = !p.matchKey && !shooter.matchKey && !isSafe(p.x, p.y) && !isSafe(shooter.x, shooter.y)
                 && p.zone && shooter.zone && p.zone.type !== 'spar' && shooter.zone.type !== 'spar';
    if (!inSameSpar && !bothPK && !bothVault && !bothKz) return { ok:false };
    if (inSameSpar && p.matchKey === 'twos') {
      const m = this.matches['twos'];
      if (m) { const tA = [m.fighters[0], m.fighters[1]]; if (tA.includes(p.id) === tA.includes(shooter.id)) return { ok:false }; }
    }
    if (bothVault && p.squadId && shooter.squadId && p.squadId === shooter.squadId) return { ok:false };
    return { ok:true, inSameSpar };
  }

  // Grenade / explosive detonation: radial damage with linear falloff to valid targets.
  _explode(b) {
    const wdef = C.WEAPONS[b.weapon];
    if (!wdef || !wdef.explosive) return;
    const shooter = this.players.get(b.ownerId) || this.bots.get(b.ownerId);
    const R = wdef.splashRadius || 70, maxD = wdef.splashDamage || 30;
    if (!shooter) { this.io.emit('explosion', { x: Math.round(b.x), y: Math.round(b.y), r: R }); return; }
    this._blast(b.x, b.y, R, maxD, shooter, b.weapon, !!wdef.selfDamage);
    if (wdef.cluster) {
      // scatter satellite blasts — wider area coverage, weaker each (no self-damage)
      for (let i = 0; i < 3; i++) {
        const ang = (i / 3) * Math.PI * 2 + Math.random() * 1.2;
        const sx = b.x + Math.cos(ang) * R * 0.85, sy = b.y + Math.sin(ang) * R * 0.85;
        this._blast(sx, sy, R * 0.7, maxD * 0.5, shooter, b.weapon, false);
      }
    }
  }

  // One radial blast at (cx,cy). Extracted so cluster rounds can chain several.
  _blast(cx, cy, R, maxD, shooter, weapon, selfDamage) {
    this.io.emit('explosion', { x: Math.round(cx), y: Math.round(cy), r: Math.round(R) });
    const falloff = (dist) => Math.max(0.4, 1 - (dist / R) * 0.6);
    for (const [sid, p] of this.players) {
      if (!p.alive) continue;
      const dist = Math.hypot(p.x - cx, p.y - cy);
      if (dist > R) continue;
      const isSelf = (p === shooter);
      if (isSelf) { if (!selfDamage) continue; }
      else { const v = this._combatValid(shooter, p); if (!v.ok) continue; }
      const inSameSpar = p.matchKey && p.matchKey === shooter.matchKey && p.role === 'fighter';
      const dmg = p.takeDamage(Math.round(maxD * falloff(dist)));
      this.io.emit('hit', { targetId: sid, damage: dmg, bx: cx, by: cy, weapon });
      if (!p.alive) {
        if (isSelf) {
          this.io.emit('chat', {system:true, text:`💥 ${p.name} blew themselves up`, color:'#e08060'});
          if (p.matchKey) this._eliminateFromSpar(this.matches[p.matchKey], p.id, 'kill');
          else { p.respawnTimer = 3; p.losses++; p.streak = 0; p.combatStreak = 0; p.bountyValue = 0; }
        } else this._onKill(p, shooter, inSameSpar);
      }
    }
    for (const [, bot] of this.bots) {
      if (!bot.alive) continue;
      const dist = Math.hypot(bot.x - cx, bot.y - cy);
      if (dist > R) continue;
      let canHit = false;
      if (bot.role === 'range-dummy') canHit = this._inGunRange(shooter.x, shooter.y);
      else if (bot.mode === 'pk') canHit = this._openWorld(shooter) || (shooter.mode === 'pk');
      else canHit = shooter.matchKey && shooter.matchKey === bot.matchKey && shooter.role === 'fighter';
      if (!canHit) continue;
      const dmg = bot.takeDamage(Math.round(maxD * falloff(dist)));
      this.io.emit('hit', { targetId: bot.id, damage: dmg, bx: cx, by: cy, weapon });
      if (!bot.alive) {
        if (bot.role === 'range-dummy') bot.respawnTimer = 3;
        else if (bot.role === 'potus' || bot.role === 'agent' || bot.role === 'griffith' || bot.role === 'counter') {
          // Special roles run the event chain even when killed by explosives.
          if (!shooter.isBot && bot.role !== 'griffith') {
            this._giveCoins(shooter, C.ECONOMY.PK_KILL * (bot.role === 'potus' ? 5 : 2));
          }
          this._onBotKilled(bot, shooter);
        }
        else if (bot.mode === 'pk') {
          if (shooter.accountEmail) { const c = db.adjustCoins(shooter.accountEmail, C.ECONOMY.PK_KILL); if (c !== false) shooter.coins = c; this._pkEventScore(shooter); }
          this.io.emit('pkKill', { killerName: shooter.name, victimName: bot.name, victimId: bot.id });
          { const RW = C.WANDER_BOTS || {}; bot.respawnTimer = (RW.RESPAWN_MIN || 18) + Math.random() * ((RW.RESPAWN_MAX || 26) - (RW.RESPAWN_MIN || 18)); }
        } else this._onBotKilled(bot, shooter);
      }
    }
  }

  _onKill(victim, killer, inSameSpar) {
    // Glitch patch: free vehicle if rider dies
    if (victim.vehicleId) {
      const v = this.vehicles.find(v => v.id === victim.vehicleId);
      if (v) { v.riderId = null; v.vx = 0; v.vy = 0; }
      victim.vehicleId = null;
    }
    // Helper — handles bounty claim + combat streak escalation
    const handleCombatKill = (zoneType) => {
      // Claim victim's bounty if any
      if (victim.bountyValue > 0 && killer.accountEmail) {
        const claimed = victim.bountyValue;
        const c = db.adjustCoins(killer.accountEmail, claimed);
        if (c !== false) killer.coins = c;
        this.io.emit('chat', {system:true, text:`💀 ${killer.name} claimed the ⌬${claimed} bounty on ${victim.name}!`, color:'#ffc040'});
        victim.bountyValue = 0;
      }
      // Reset victim streak/bounty
      victim.combatStreak = 0;
      victim.bountyValue = 0;
      // Bump killer combat streak + check bounty thresholds
      killer.combatStreak++;
      for (const t of C.BOUNTY.THRESHOLDS) {
        if (killer.combatStreak === t.streak) {
          killer.bountyValue = t.amount;
          this.io.emit('chat', {system:true, text:`⚠ ${killer.name} is WANTED — ⌬${t.amount} bounty`, color:'#e03a30'});
          break;
        }
      }
      // Quest: streak5
      if (killer.combatStreak >= 5) this._questProgress(killer, 'streak5', 1);
      // Quest: zone-specific kills
      if (zoneType === 'pk') this._questProgress(killer, 'pk_kill', 1);
      else if (zoneType === 'kz') this._questProgress(killer, 'kz_kill', 1);
    };
    // Killzone (anywhere outside spar match + outside pk/vault)
    if (!inSameSpar && victim.zone.type !== 'pk' && victim.zone.type !== 'vault') {
      killer.streak++;
      victim.losses++; victim.streak = 0;
      victim.respawnTimer = 3;
      if (killer.accountEmail) {
        const c = db.adjustCoins(killer.accountEmail, C.ECONOMY.KILLZONE_KILL || 50);
        if (c !== false) killer.coins = c;
      }
      handleCombatKill('kz'); this._awardXp(killer, C.XP_AWARDS.KILL);
      this.io.emit('pkKill', {killerName:killer.name, victimName:victim.name, victimId:victim.id});
      return;
    }
    if (victim.zone.type === 'pk') {
      killer.pkKills = (killer.pkKills || 0) + 1;
      killer.streak++;
      victim.losses++; victim.streak = 0;
      victim.respawnTimer = C.PK.respawn;
      if (killer.accountEmail) {
        const c = db.adjustCoins(killer.accountEmail, C.ECONOMY.PK_KILL);
        if (c !== false) killer.coins = c;
        db.incrementStat(killer.accountEmail, 'pkKills', 1);
      }
      handleCombatKill('pk'); this._awardXp(killer, C.XP_AWARDS.PK_KILL);
      this._pkEventScore(killer);
      this.io.emit('pkKill', {killerName:killer.name, victimName:victim.name, victimId:victim.id});
    } else if (victim.zone.type === 'vault') {
      killer.streak++;
      victim.respawnTimer = C.VAULT_ZONE.respawn;
      if (killer.accountEmail) {
        const c = db.adjustCoins(killer.accountEmail, C.ECONOMY.VAULT_KILL);
        if (c !== false) killer.coins = c;
        db.incrementStat(killer.accountEmail, 'vaultKills', 1);
      }
      handleCombatKill('vault');
      this.io.emit('pkKill', {killerName:killer.name, victimName:victim.name, victimId:victim.id, vault:true});
    } else if (inSameSpar) {
      this._eliminateFromSpar(this.matches[victim.matchKey], victim.id, 'kill');
    }
  }

  // ── Hourly PK Arena event ─────────────────────────────────────
  _pkEventTick(now) {
    const cfg = C.PK_EVENT; if (!cfg) return;
    const ev = this.pkEvent;
    if (!ev.active && now >= ev.nextAt) this._startPkEvent(now);
    if (ev.active && now >= ev.endsAt) this._endPkEvent();
  }
  _startPkEvent(now) {
    const cfg = C.PK_EVENT;
    const ev = this.pkEvent;
    ev.active = true;
    ev.endsAt = now + cfg.durationMin * 60 * 1000;
    ev.nextAt = ev.endsAt + cfg.intervalMin * 60 * 1000;
    ev.scores = {}; ev.names = {};
    this.io.emit('pkEvent', {state:'start', endsAt:ev.endsAt, prize:cfg.prize, durationMin:cfg.durationMin});
    this.io.emit('pkFeed', {text:`⚔ PK ARENA EVENT LIVE — top squad wins ${cfg.prize}⌬ each · ${cfg.durationMin} min`, big:true});
  }
  _pkEventScore(player) {
    const ev = this.pkEvent;
    if (!ev.active || !player) return;
    const sqId = player.squadId;
    if (!sqId) return;           // only squad members score for the squad event
    ev.scores[sqId] = (ev.scores[sqId] || 0) + 1;
    ev.names[sqId] = player.squadName || sqId;
  }
  _endPkEvent() {
    const ev = this.pkEvent;
    ev.active = false;
    const cfg = C.PK_EVENT;
    // Find top squad by kills
    let topId = null, topKills = -1;
    for (const sqId in ev.scores) {
      if (ev.scores[sqId] > topKills) { topKills = ev.scores[sqId]; topId = sqId; }
    }
    if (topId && topKills > 0) {
      let paid = 0;
      for (const [, p] of this.players) {
        if (p.squadId === topId && p.accountEmail) {
          const c = db.adjustCoins(p.accountEmail, cfg.prize);
          if (c !== false) p.coins = c;
          paid++;
        }
      }
      const name = ev.names[topId] || 'a squad';
      this.io.emit('pkEvent', {state:'end', winnerSquad:name, kills:topKills, prize:cfg.prize});
      this.io.emit('pkFeed', {text:`🏆 ${name} won the PK Arena (${topKills} kills) — ${cfg.prize}⌬ to ${paid} member(s)`, big:true});
    } else {
      this.io.emit('pkEvent', {state:'end', winnerSquad:null});
      this.io.emit('pkFeed', {text:'PK Arena event ended — no squad scored', big:false});
    }
    ev.scores = {}; ev.names = {};
  }

  // ── Broadcast ────────────────────────────────────────────────
  // Coalesced: callers mark dirty; the tick emits at most every 200ms.
  // (Was rebuilt + emitted from ~11 call sites, incl. per-join/queue spam.)
  _broadcastRoom() { this._roomDirty = true; }
  _broadcastRoomNow() {
    const matches = {};
    for (const k in this.matches) {
      const m = this.matches[k];
      matches[k] = {
        state:m.state,
        fighters:m.fighters.map(id => {
          const p = this.players.get(id) || this.bots.get(id);
          return p ? {id, name:p.name, bot:!!p.isBot, alive:!!p.alive} : null;
        }).filter(Boolean),
        queue:m.queue.map(id => { const p = this.players.get(id); return p ? {id, name:p.name} : null; }).filter(Boolean),
        championName:m.championName, championStreak:m.championStreak,
        matchTimer:Math.ceil(m.matchTimer),
        aliveCount:this._aliveFighters ? this._aliveFighters(m).length : 0,
      };
    }
    const seats = [
      ...this.lobbySeats.map(s => ({id:s.id, x:s.x, y:s.y, type:s.type, occupied:!!s.occupant, kind:s.kind})),
      ...this.specSeats.map(s => ({id:s.id, x:s.x, y:s.y, type:s.type, occupied:!!s.occupant, kind:s.kind, sparKey:s.sparKey})),
      ...this.loungeSeats.map(s => ({id:s.id, x:s.x, y:s.y, type:s.type, occupied:!!s.occupant, kind:s.kind})),
    ];
    const online = [];
    for (const [id, p] of this.players) online.push({id, name:p.name, squadName:p.squadName});
    // Leaderboard: merge persistent account wins with live online players, dedupe by name.
    const board = {};
    for (const e of db.getTopByWins(8)) board[e.name] = e.wins;
    for (const [, p] of this.players) { if ((p.wins||0) > (board[p.name]||0)) board[p.name] = p.wins; }
    const leaderboard = Object.entries(board)
      .filter(([,w]) => w > 0)
      .sort((a,b) => b[1] - a[1]).slice(0, 3)
      .map(([name, wins]) => ({name, wins}));
    const pkEvent = this.pkEvent.active
      ? {active:true, endsAt:this.pkEvent.endsAt}
      : {active:false, nextAt:this.pkEvent.nextAt};
    this.io.emit('roomInfo', {total:this.players.size, max:C.MAX_PLAYERS, matches, seats, online, leaderboard, pkEvent});
  }

  // ─── Daily quests ─────────────────────────────────
  _questProgress(player, questType, amount) {
    if (!player || !player.accountEmail) return;
    const acc = db.getAccount(player.accountEmail);
    if (!acc) return;
    // Roll new daily quests if date changed
    const today = new Date().toISOString().slice(0, 10);
    if (!acc.dailyQuests || acc.dailyQuests.date !== today) {
      const pool = [...C.QUESTS.DAILY].sort(() => Math.random() - 0.5);
      acc.dailyQuests = {
        date: today,
        quests: pool.slice(0, C.QUESTS.DAILY_COUNT).map(q => ({...q, progress: 0, claimed: false})),
      };
    }
    for (const q of acc.dailyQuests.quests) {
      if (q.type === questType && !q.claimed) {
        q.progress = Math.min(q.target, q.progress + amount);
        if (q.progress >= q.target && !q.claimed) {
          q.claimed = true;
          const c = db.adjustCoins(player.accountEmail, q.reward);
          if (c !== false) player.coins = c;
          this.io.to(player.id).emit('chat', {system:true, text:`✓ Daily complete: ${q.name} (+⌬${q.reward})`, color:'#80e0c0'});
        }
      }
    }
    db.saveAccount(player.accountEmail);
  }

  // ─── Spectator betting ────────────────────────────
  _placeBet(sid, matchKey, fighterIdx, amount) {
    const p = this.players.get(sid);
    const m = this.matches[matchKey];
    if (!p || !m) return {ok:false, reason:'invalid'};
    if (m.state !== 'queued' && m.state !== 'countdown') return {ok:false, reason:'bets-closed'};
    if (p.coins < amount) return {ok:false, reason:'broke'};
    if (!m.bets) m.bets = {};
    if (m.bets[sid]) return {ok:false, reason:'already-bet'};
    const fighter = m.fighters[fighterIdx];
    if (!fighter) return {ok:false, reason:'bad-fighter'};
    // Deduct
    const c = db.adjustCoins(p.accountEmail, -amount);
    if (c === false) return {ok:false, reason:'broke'};
    p.coins = c;
    m.bets[sid] = {fighterIdx, amount, fighterId:fighter};
    this.io.to(sid).emit('chat', {system:true, text:`🎲 Bet ⌬${amount} placed`, color:'#80c0ff'});
    return {ok:true};
  }

  _resolveBets(m, winnerIds) {
    if (!m.bets) return;
    const winSet = new Set(winnerIds);
    let totalPool = 0, winnerPool = 0;
    for (const sid in m.bets) {
      const bet = m.bets[sid];
      totalPool += bet.amount;
      if (winSet.has(bet.fighterId)) winnerPool += bet.amount;
    }
    if (totalPool === 0) return;
    const houseCut = totalPool * C.BETTING.HOUSE_CUT;
    const payable = totalPool - houseCut;
    for (const sid in m.bets) {
      const bet = m.bets[sid];
      if (!winSet.has(bet.fighterId)) continue;
      const p = this.players.get(sid); if (!p) continue;
      const payout = winnerPool > 0 ? Math.floor(payable * (bet.amount / winnerPool)) : 0;
      if (p.accountEmail && payout > 0) {
        const c = db.adjustCoins(p.accountEmail, payout);
        if (c !== false) p.coins = c;
        this.io.to(sid).emit('chat', {system:true, text:`🎲 Bet won! +⌬${payout}`, color:'#80e0c0'});
      }
    }
  }

  // Emit identity (cold) payloads only for entities whose identity actually changed.
  // Cuts per-tick bandwidth by ~80% vs shipping every field 30x/sec.
  _broadcastIdentities(force) {
    this._idHashes ??= new Map();
    const changed = [];
    const seen = new Set();
    const check = (e) => {
      seen.add(e.id);
      const h = e.identityHash();
      if (force || this._idHashes.get(e.id) !== h) { this._idHashes.set(e.id, h); changed.push(e.toIdentity()); }
    };
    for (const [, p] of this.players) check(p);
    for (const [, b] of this.bots) check(b);
    // drop stale entries
    for (const id of this._idHashes.keys()) if (!seen.has(id)) this._idHashes.delete(id);
    if (changed.length) this.io.emit('identities', changed);
  }

  _broadcastSnap() {
    // Throttle to 30Hz — game logic stays at 60Hz, but snapshot every other tick
    this._snapCounter = (this._snapCounter || 0) + 1;
    if (this._snapCounter % 2 !== 0) return;

    // Identity deltas ride along at 6Hz (or immediately when someone joins/leaves).
    if (this._snapCounter % 10 === 0 || this._idDirty) { this._broadcastIdentities(false); this._idDirty = false; }

    // Vehicles: only send ones that actually moved / changed rider. Parked bikes are static
    // and were costing ~350 bytes every tick for nothing.
    const vehs = [];
    this._vehHash ??= new Map();
    for (const v of this.vehicles) {
      const rx = Math.round(v.x), ry = Math.round(v.y), ra = Math.round((v.angle||0)*1000)/1000;
      const h = rx + ',' + ry + ',' + ra + ',' + (v.riderId || '');
      if (this._vehHash.get(v.id) !== h) { this._vehHash.set(v.id, h); vehs.push({id:v.id, x:rx, y:ry, riderId:v.riderId, angle:ra}); }
    }
    const snapBullet = b => ({id:b.id, x:Math.round(b.x), y:Math.round(b.y), vx:Math.round(b.vx), vy:Math.round(b.vy), weapon:b.weapon});
    // Vault: only when it changes
    const vsnap = this.vault.snap();
    const vhash = JSON.stringify(vsnap);
    const vaultOut = (this._vaultHash !== vhash) ? (this._vaultHash = vhash, vsnap) : undefined;

    const players = [];
    for (const [, p] of this.players) players.push(p.toSnap());
    for (const [, b] of this.bots) players.push(b.toSnap());
    const out = { players, bullets: this.bullets.map(snapBullet) };
    if (vehs.length) out.vehicles = vehs;
    if (vaultOut) out.vault = vaultOut;
    // Pool always ships (small payload) so every client — including late joiners and
    // spectators — always sees the live table.
    // Pool ships only when it matters — a game is live, someone's seated, or anyone's in the
    // lounge to watch. Idle + empty lounge sends nothing (the client keeps its last rack).
    let poolRelevant = this.pool.phase === 'sim' || this.poolSeats[0] || this.poolSeats[1];
    if (!poolRelevant) { for (const p of this.players.values()) { if (p.zone && p.zone.type === 'upper') { poolRelevant = true; break; } } }
    if (poolRelevant) { const psnap = this.pool.snap(); psnap.seats = this.poolSeats.slice(); psnap.pot = this._poolWagered ? (this._poolPot || 0) : 0; psnap.clock = Math.max(0, Math.ceil(this._poolShotClock || 0)); out.pool = psnap; }
    if (this.trains.length) out.trains = this.trains.map(t => ({ id: t.id, x: Math.round(t.x), y: Math.round(t.y), ang: Math.round(t.ang * 100) / 100, state: t.state, seg: t.seg, dir: t.dir || 1, riders: t.passengers.length }));
    { const now = Date.now(); const typers = []; for (const [, p] of this.players) { if (p._typingUntil && p._typingUntil > now && p.name) { typers.push({ id: p.id, name: p.name }); if (typers.length >= 5) break; } } if (typers.length) out.typing = typers; }
    { for (const key in this.matches) { const m = this.matches[key]; if (C.SPAR_ROOMS[key].pong && m.state === 'fighting' && m.ball) { out.pong = { key, ball: { x: Math.round(m.ball.x), y: Math.round(m.ball.y) }, score: m.pscore, serve: m.pongServe > 0 }; break; } } }
    this.io.emit('snapshot', out);
  }

}

module.exports = GameRoom;
