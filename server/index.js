// server/index.js — v6 with accounts
'use strict';
const express    = require('express');
const http       = require('http');
const { Server } = require('socket.io');
const path       = require('path');
const GameRoom   = require('./game/GameRoom');
const db         = require('./db');
const C          = require('../shared/constants');

const PORT = process.env.PORT || 3000;

// A single stray error must never take the whole server down (which would reconnect every player).
process.on('uncaughtException',  (e) => console.error('[uncaughtException]', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack || e));

const app  = express();
const srv  = http.createServer(app);
const io   = new Server(srv, {
  cors: { origin: '*' },
  maxHttpBufferSize: 1e6,
  pingInterval: 25000,
  pingTimeout: 60000,                       // tolerate mobile/proxy hiccups before declaring a drop
  connectionStateRecovery: { maxDisconnectionDuration: 120000, skipMiddlewares: true }, // resume brief drops instead of full reconnect
});

// Never let the browser cache the game code. A stale constants.js against a fresh server
// silently rejects everything (e.g. colors no longer in the palette) and looks like "nothing works".
const noCache = { etag:false, lastModified:false, setHeaders(res){ res.setHeader('Cache-Control','no-store, must-revalidate'); } };
app.use(express.static(path.join(__dirname, '../client'), noCache));
app.use('/shared', express.static(path.join(__dirname, '../shared'), noCache));
app.get('/', (_, res) => res.sendFile(path.join(__dirname, '../client/index.html')));

const room = new GameRoom(io);

io.on('connection', socket => {
  console.log(`[+] ${socket.id}`);

  // ── Login / Account ──────────────────────────────────────────
  socket.on('login', ({email, pin}) => {
    if (!email) { socket.emit('loginResult', {ok:false, msg:'email required'}); return; }
    const e = String(email).toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { socket.emit('loginResult', {ok:false, msg:'invalid email'}); return; }
    const acc = db.getAccount(e);
    if (!acc) { socket.emit('loginResult', {ok:false, msg:'no account — sign up first'}); return; }
    if (db.hasPin(e)) {
      if (!/^\d{4}$/.test(String(pin || ''))) { socket.emit('loginResult', {ok:false, msg:'enter your 4-digit PIN'}); return; }
      if (!db.checkPin(e, String(pin))) { socket.emit('loginResult', {ok:false, msg:'wrong PIN'}); return; }
    }
    socket.emit('loginResult', {ok:true, account:_publicAcc(acc)});
  });

  socket.on('signup', ({email, name, pin, profile}) => {
    if (!email || !name) { socket.emit('loginResult', {ok:false, msg:'email and name required'}); return; }
    const e = String(email).toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { socket.emit('loginResult', {ok:false, msg:'invalid email'}); return; }
    if (!/^\d{4}$/.test(String(pin || ''))) { socket.emit('loginResult', {ok:false, msg:'choose a 4-digit PIN'}); return; }
    if (db.getAccount(e)) { socket.emit('loginResult', {ok:false, msg:'email already used — login instead'}); return; }
    const hexc = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined;
    const acc = db.getOrCreateAccount(e, {
      name: String(name).slice(0,16).replace(/[<>]/g,''),
      bio: profile?.bio || '',
      pinHash: db.hashPin(String(pin)),
      skinColor: hexc(profile?.skinColor), hairColor: hexc(profile?.hairColor),
      bodyColor: hexc(profile?.bodyColor), accentColor: hexc(profile?.accentColor),
    });
    db.flushNow(); // persist the new account (with PIN) immediately
    socket.emit('loginResult', {ok:true, account:_publicAcc(acc)});
  });

  socket.on('join', payload => {
    if (room.players.size >= 30) { socket.emit('roomFull'); return; }
    // payload = { email (or null), name, bodyColor, accentColor, headColor, hairColor, bio }
    let profile;
    if (payload.email) {
      const acc = db.getAccount(payload.email);
      if (!acc) { socket.emit('roomFull'); return; }
      const _bt = (C.BODY_TYPES || []).find(t => t.id === acc.profile.bodyType);
      const bodyOk = _bt && (!_bt.locked || (acc.unlockedBodies || []).includes(acc.profile.bodyType));
      const headOk = (C.HEAD_TYPES || []).some(t => t.id === acc.profile.headType);
      profile = {
        accountEmail: acc.email,
        name: acc.name,
        gear: (C.GEAR_LADDER || []).some(g => g.id === acc.profile.gear) ? acc.profile.gear : 'none',
        bodyType: bodyOk ? acc.profile.bodyType : 'lean_m',
        headType: headOk ? acc.profile.headType : 'sharp_m',
        unlockedBodies: acc.unlockedBodies || [],
        bio: acc.profile.bio,
        skinColor: acc.profile.skinColor, hairColor: acc.profile.hairColor,
        bodyColor: acc.profile.bodyColor, accentColor: acc.profile.accentColor,
        lapelColor: acc.profile.lapelColor, hairStyle: acc.profile.hairStyle,
        equipped: acc.equipped,
        owned: acc.owned,
        coins: acc.coins, xp: acc.xp || 0,
        wins: acc.wins, losses: acc.losses, pkKills: acc.pkKills,
        squadId: acc.squadId,
      };
    } else {
      // guest
      const hex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : undefined;
      const oneOf = (v, list) => (list || []).some(t => t.id === v) ? v : undefined;
      const gearOk = (v) => (C.GEAR_LADDER || []).some(g => g.id === v && (g.id === 'none' || g.wins === 0)) ? v : undefined;
      profile = {
        accountEmail: null,
        name: String(payload.name || 'Guest').slice(0,16).replace(/[<>]/g,''),
        gear: gearOk(payload.gear) || 'none',
        bodyType: oneOf(payload.bodyType, C.BODY_TYPES) || 'agent_m',   // guests deploy in the agency suit
        headType: oneOf(payload.headType, C.HEAD_TYPES) || 'sharp_m',
        bio: String(payload.bio || '').slice(0,120).replace(/[<>]/g,''),
        skinColor: hex(payload.skinColor), hairColor: hex(payload.hairColor),
        bodyColor: hex(payload.bodyColor), accentColor: hex(payload.accentColor),
        lapelColor: hex(payload.lapelColor), hairStyle: oneOf(payload.hairStyle, C.HAIR_STYLES),
        equipped: {gunSkin:null, head:null, body:null},
        owned: [],
        coins: 500,
      };
    }
    room.addPlayer(socket.id, profile);
    socket.emit('joined', {id:socket.id, name:profile.name, chatLog:room.chatLog, isGuest:!profile.accountEmail});
    socket.emit('chessState', {board:room.chess, turn:room.chessMoveTurn});
    io.emit('playerJoined', {name:profile.name});
  });

  socket.on('input',           d => room.receiveInput(socket.id, d));
  socket.on('toggleHover',     () => room.toggleHover(socket.id));
  socket.on('sparStart',       ({sparKey}) => room.sparForceStart(socket.id, sparKey));
  socket.on('chat',     ({text}) => room.receiveChat(socket.id, text));
  socket.on('emote',     ({key}) => room.receiveEmote(socket.id, key));
  socket.on('dm', ({targetId, text}) => room.receiveDM(socket.id, targetId, text));
  socket.on('updateBio', ({bio}) => room.updateBio(socket.id, bio));
  socket.on('updateAppearance', (d) => room.updateAppearance(socket.id, d));
  socket.on('chessMove', (d) => room.chessMove(socket.id, d));
  socket.on('chessReset', () => room.chessReset(socket.id));
  socket.on('chessSit', () => room.chessSit(socket.id));
  socket.on('chessStand', () => room.chessStand(socket.id));
  socket.on('poolShoot', (d) => room.poolShoot(socket.id, d));
  socket.on('poolPlace', (d) => room.poolPlace(socket.id, d));
  socket.on('poolReset', () => room.poolReset(socket.id));
  socket.on('poolSit', () => room.poolSit(socket.id));
  socket.on('trainBoard', () => room.trainBoard(socket.id));
  socket.on('trainExit', () => room.trainExit(socket.id));
  socket.on('chatTyping', () => room.setTyping(socket.id));
  socket.on('buyConsumable', ({id}) => room.buyConsumable(socket.id, id));
  socket.on('useConsumable', ({id}) => room.useConsumable(socket.id, id));
  socket.on('poolStand', () => room.poolStand(socket.id));
  socket.on('poolAddBot', () => room.poolAddBot(socket.id));
  socket.on('sitDown', ({seatId}) => room.sitDown(socket.id, seatId));
  socket.on('standUp',        () => room.standUp(socket.id));
  socket.on('mountVehicle', ({vehicleId}) => room.mountVehicle(socket.id, vehicleId));
  socket.on('dismountVehicle', () => room.dismountVehicle(socket.id));
  socket.on('joinQueue', ({sparKey}) => room.joinQueue(socket.id, sparKey));
  socket.on('leaveQueue',({sparKey}) => room.leaveQueue(socket.id, sparKey));
  socket.on('joinQueueBot', ({sparKey, difficulty}) => room.joinQueueBot(socket.id, sparKey, difficulty));
  socket.on('unstickMe',   () => room.unstickMe(socket.id));
  socket.on('giftCoins',   ({targetId, amount}) => room.giftCoins(socket.id, targetId, amount));
  socket.on('placeBet', ({matchKey, fighterIdx, amount}) => {
    const r = room._placeBet(socket.id, matchKey, fighterIdx, amount);
    socket.emit('betResult', r);
  });
  socket.on('getQuests', () => {
    const p = room.players.get(socket.id); if (!p || !p.accountEmail) { socket.emit('questsData', {quests:[]}); return; }
    const acc = require('./db').getAccount(p.accountEmail);
    const today = new Date().toISOString().slice(0, 10);
    if (!acc) { socket.emit('questsData', {quests:[]}); return; }
    if (!acc.dailyQuests || acc.dailyQuests.date !== today) {

      const pool = [...C.QUESTS.DAILY].sort(() => Math.random() - 0.5);
      acc.dailyQuests = {
        date: today,
        quests: pool.slice(0, C.QUESTS.DAILY_COUNT).map(q => ({...q, progress:0, claimed:false})),
      };
      require('./db').saveAccount(p.accountEmail);
    }
    socket.emit('questsData', {quests: acc.dailyQuests.quests});
  });

  // Shop
  socket.on('shopBuy',    ({itemId})       => room.purchaseItem(socket.id, itemId));
  socket.on('shopEquip',  ({slot, itemId}) => room.equipItem(socket.id, slot, itemId));

  // Squad
  socket.on('squadCreate', ({name})    => room.squadCreate(socket.id, name));
  socket.on('squadInvite', ({targetId})=> room.squadInvite(socket.id, targetId));
  socket.on('squadJoin',   ({squadId}) => room.squadJoin(socket.id, squadId));
  socket.on('squadLeave',  ()          => room.squadLeave(socket.id));
  socket.on('squadList',   ()          => room.squadList(socket.id));

  // Job
  socket.on('jobStart',  ()        => room.jobStart(socket.id));
  socket.on('jobPour',   ({color}) => room.jobPour(socket.id, color));
  socket.on('jobEnd',    ()        => room.jobEnd(socket.id));

  socket.on('disconnect', () => {
    const p = room.players.get(socket.id);
    if (p) {
      console.log(`[-] ${p.name}`);
      io.emit('playerLeft', {name:p.name});
      room.removePlayer(socket.id);
    }
  });
});

function _publicAcc(acc) {
  return {
    email:acc.email, name:acc.name, profile:acc.profile,
    equipped:acc.equipped, owned:acc.owned, coins:acc.coins, xp:acc.xp||0,
    wins:acc.wins, losses:acc.losses, pkKills:acc.pkKills,
    squadId:acc.squadId,
  };
}

db.init().then(() => {
  srv.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  ╔══════════════════════════════════╗`);
    console.log(`  ║   VAULTZONE  v7.57                ║`);
    console.log(`  ║   http://localhost:${PORT}          ║`);
    console.log(`  ╚══════════════════════════════════╝\n`);
  });
}).catch(err => {
  console.error('[fatal] db.init failed — refusing to start so we don\'t serve without persistence:', err);
  process.exit(1);
});

// Graceful shutdown: flush accounts + vault hold time so nothing pending is lost
async function shutdown() {
  try { db.flushVaultHoldTime(); } catch(e){}
  try { await db.flushNow(); } catch(e){ console.error('shutdown flush err', e); }
  process.exit(0);
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
