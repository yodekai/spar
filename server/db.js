// server/db.js — simple file-backed JSON store for accounts + squads.
// In-memory model for synchronous reads (the game loop never awaits); debounced
// writes to data/*.json. This is the original, dependency-free persistence method.
'use strict';
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── PIN hashing (salted scrypt) ──
function _hashPin(pin, salt) {
  salt = salt || crypto.randomBytes(8).toString('hex');
  const h = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return salt + ':' + h;
}
function _verifyPin(pin, stored) {
  if (!stored || stored.indexOf(':') < 0) return false;
  const salt = stored.split(':')[0];
  return _hashPin(pin, salt) === stored;
}

// Persist to a durable location. On Railway, attach a Volume and this automatically writes to
// it (RAILWAY_VOLUME_MOUNT_PATH), so accounts survive every deploy. Locally it stays in ./data.
// You can also force a path with VZ_DATA_DIR.
const DATA_DIR = process.env.VZ_DATA_DIR
  || process.env.RAILWAY_VOLUME_MOUNT_PATH
  || path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
console.log('[db] data dir →', DATA_DIR);
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SQUADS_FILE   = path.join(DATA_DIR, 'squads.json');

function _load(file, def) {
  try {
    if (!fs.existsSync(file)) return def;
    return JSON.parse(fs.readFileSync(file, 'utf8') || JSON.stringify(def));
  } catch (e) { console.error('db load error', file, e); return def; }
}

let accounts = _load(ACCOUNTS_FILE, {});
let squads   = _load(SQUADS_FILE, {});

// init() kept for API compatibility with the server boot (no-op beyond a log here).
async function init() {
  console.log(`[db] JSON store — ${Object.keys(accounts).length} accounts, ${Object.keys(squads).length} squads`);
}

let saveTimer = null, _writing = false, _dirty = false;
function _scheduleSave() {
  _dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; _flush(); }, 2000);
}
function _flush() {
  // Async so a save never stalls the game loop; skip if nothing changed or a write is in flight.
  if (_writing || !_dirty) return;
  _dirty = false; _writing = true;
  const aData = JSON.stringify(accounts), sData = JSON.stringify(squads);
  let done = 0; const fin = () => { if (++done === 2) { _writing = false; if (_dirty) _scheduleSave(); } };
  fs.writeFile(ACCOUNTS_FILE, aData, (e) => { if (e) console.error('save accounts', e); fin(); });
  fs.writeFile(SQUADS_FILE, sData, (e) => { if (e) console.error('save squads', e); fin(); });
}
async function flushNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try { fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts)); fs.writeFileSync(SQUADS_FILE, JSON.stringify(squads)); _dirty = false; } catch (e) { console.error('flush', e); }
}

function _validEmail(e) {
  return typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length < 100;
}

function getOrCreateAccount(email, defaults) {
  if (!_validEmail(email)) return null;
  email = email.toLowerCase().trim();
  if (!accounts[email]) {
    accounts[email] = {
      email,
      name: defaults.name || 'Player',
      pinHash: defaults.pinHash || null,
      profile: { gear: defaults.gear || 'none', bio: defaults.bio || '',
        skinColor: defaults.skinColor || '#e8c8a0',
        hairColor: defaults.hairColor || '#1a1a1a',
        bodyColor: defaults.bodyColor || '#3a3a44',
        accentColor: defaults.accentColor || '#e03a30' },
      equipped: { gunSkin: null, head: null, body: null, cloak: null },
      owned: [], coins: 500, xp: 0, wins: 0, losses: 0, pkKills: 0, pkDeaths: 0, vaultKills: 0,
      unlockedBodies: [],   // special/trophy body types (e.g. Griffith's suit)
      squadId: null, createdAt: Date.now(), lastSeen: Date.now(), totalPlaySec: 0,
    };
    _scheduleSave();
  }
  return accounts[email];
}

function grantBody(email, bodyId) {
  const a = getAccount(email); if (!a) return false;
  if (!a.unlockedBodies) a.unlockedBodies = [];
  if (!a.unlockedBodies.includes(bodyId)) { a.unlockedBodies.push(bodyId); _scheduleSave(); }
  return true;
}

function getAccount(email) {
  if (!_validEmail(email)) return null;
  return accounts[email.toLowerCase().trim()] || null;
}

function hashPin(pin) { return _hashPin(pin); }
function setPin(email, pin) { const a = getAccount(email); if (!a) return false; a.pinHash = _hashPin(pin); _scheduleSave(); return true; }
function checkPin(email, pin) { const a = getAccount(email); if (!a) return false; if (!a.pinHash) return true; return _verifyPin(pin, a.pinHash); }
function hasPin(email) { const a = getAccount(email); return !!(a && a.pinHash); }

function saveAccount(email) { const a = accounts[email]; if (a) { a.lastSeen = Date.now(); _scheduleSave(); } }

function adjustCoins(email, delta) {
  const a = accounts[email]; if (!a) return false;
  a.coins = Math.max(0, (a.coins || 0) + delta);
  _scheduleSave();
  return a.coins;
}

const C = require('../shared/constants');

function updateProfile(email, patch) {
  const a = accounts[email]; if (!a) return false;
  if (patch.name) a.name = String(patch.name).slice(0,16).replace(/[<>]/g,'');
  for (const k of ['poolWins','poolLosses','chessWins','chessLosses']) {
    if (typeof patch[k] === 'number' && patch[k] >= 0) a.profile[k] = patch[k] | 0;
  }
  if (patch.consumables && typeof patch.consumables === 'object') a.profile.consumables = patch.consumables;
  if (patch.bio !== undefined) a.profile.bio = String(patch.bio).slice(0,120).replace(/[<>]/g,'');
  // Persist the WHOLE look — any gear on the ladder plus build/face — so a player who logs
  // out and comes back is wearing exactly what they had on. (Ownership/unlock is enforced
  // upstream in GameRoom.updateAppearance before this is ever called.)
  if (patch.gear && (C.GEAR_LADDER || []).some(g => g.id === patch.gear)) a.profile.gear = patch.gear;
  if (patch.bodyType) {
    const bt = (C.BODY_TYPES || []).find(t => t.id === patch.bodyType);
    const ok = bt && (!bt.locked || (a.unlockedBodies || []).includes(patch.bodyType));
    if (ok) a.profile.bodyType = patch.bodyType;
  }
  if (patch.headType && (C.HEAD_TYPES || []).some(t => t.id === patch.headType)) a.profile.headType = patch.headType;
  const hex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
  if (hex(patch.skinColor))   a.profile.skinColor = patch.skinColor;
  if (hex(patch.hairColor))   a.profile.hairColor = patch.hairColor;
  if (hex(patch.lapelColor))  a.profile.lapelColor = patch.lapelColor;
  if (patch.hairStyle && (C.HAIR_STYLES || []).some(h => h.id === patch.hairStyle)) a.profile.hairStyle = patch.hairStyle;
  if (hex(patch.bodyColor))   a.profile.bodyColor = patch.bodyColor;
  if (hex(patch.accentColor)) a.profile.accentColor = patch.accentColor;
  _scheduleSave();
  return true;
}

function purchaseItem(email, itemId, item) {
  const a = accounts[email]; if (!a) return {ok:false, msg:'no account'};
  if (a.owned.includes(itemId)) return {ok:false, msg:'already owned'};
  if (item.unlockOnly) return {ok:false, msg:'not for sale'};
  if (a.coins < item.price) return {ok:false, msg:'not enough coins'};
  a.coins -= item.price; a.owned.push(itemId);
  _scheduleSave();
  return {ok:true, coins:a.coins, owned:a.owned};
}

function equipItem(email, itemId, slot) {
  const a = accounts[email]; if (!a) return false;
  if (itemId && !a.owned.includes(itemId)) return false;
  if (!['gunSkin','head','body','cloak'].includes(slot)) return false;
  a.equipped[slot] = itemId || null;
  _scheduleSave();
  return true;
}

function unlockItem(email, itemId) {
  const a = accounts[email]; if (!a) return false;
  if (!a.owned.includes(itemId)) { a.owned.push(itemId); _scheduleSave(); }
  return true;
}

function incrementStat(email, key, n) {
  const a = accounts[email]; if (!a) return;
  a[key] = (a[key] || 0) + n;
  _scheduleSave();
}

function getTopByWins(limit) {
  return Object.values(accounts)
    .filter(a => (a.wins || 0) > 0 && a.name)
    .sort((x, y) => (y.wins || 0) - (x.wins || 0))
    .slice(0, limit || 3)
    .map(a => ({ name: a.name, wins: a.wins || 0 }));
}

function createSquad(ownerEmail, name) {
  const a = accounts[ownerEmail]; if (!a) return {ok:false, msg:'no account'};
  if (a.squadId) return {ok:false, msg:'already in a squad'};
  const safe = String(name||'').slice(0,16).replace(/[<>]/g,'').trim();
  if (!safe) return {ok:false, msg:'name required'};
  const taken = Object.values(squads).some(s => s.name.toLowerCase() === safe.toLowerCase());
  if (taken) return {ok:false, msg:'that squad name is taken'};
  const id = 'sq_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2,6);
  squads[id] = { id, name: safe, owner: ownerEmail, members: [ownerEmail],
    vaultHoldSec: 0, vaultOwnedSince: null, hatUnlocked: false, createdAt: Date.now() };
  a.squadId = id;
  _scheduleSave();
  return {ok:true, squad: squads[id]};
}

function joinSquad(email, squadId) {
  const a = accounts[email]; if (!a) return {ok:false, msg:'no account'};
  if (a.squadId) return {ok:false, msg:'already in a squad'};
  const s = squads[squadId]; if (!s) return {ok:false, msg:'squad not found'};
  if (s.members.length >= 10) return {ok:false, msg:'squad full'};
  s.members.push(email); a.squadId = squadId;
  _scheduleSave();
  return {ok:true, squad:s};
}

function leaveSquad(email) {
  const a = accounts[email]; if (!a || !a.squadId) return false;
  const s = squads[a.squadId];
  if (s) {
    s.members = s.members.filter(m => m !== email);
    if (s.members.length === 0) delete squads[a.squadId];
    else if (s.owner === email) s.owner = s.members[0];
  }
  a.squadId = null;
  _scheduleSave();
  return true;
}

function getSquad(squadId) { return squads[squadId] || null; }
function getAllSquads() { return Object.values(squads); }

function addVaultHoldTime(squadId, seconds) {
  const s = squads[squadId]; if (!s) return;
  s.vaultHoldSec += seconds;
  if (!s.hatUnlocked && s.vaultHoldSec >= 300 * 3600) {
    s.hatUnlocked = true;
    for (const memEmail of s.members) unlockItem(memEmail, 'hat_vault');
  }
  _scheduleSave();
}

function setVaultOwner(squadId) {
  for (const id in squads) {
    if (squads[id].vaultOwnedSince) {
      const sec = (Date.now() - squads[id].vaultOwnedSince) / 1000;
      addVaultHoldTime(id, sec);
      squads[id].vaultOwnedSince = null;
    }
  }
  if (squadId && squads[squadId]) squads[squadId].vaultOwnedSince = Date.now();
  _scheduleSave();
}

function getCurrentVaultOwner() {
  for (const id in squads) if (squads[id].vaultOwnedSince) return squads[id];
  return null;
}

function flushVaultHoldTime() {
  for (const id in squads) {
    if (squads[id].vaultOwnedSince) {
      const sec = (Date.now() - squads[id].vaultOwnedSince) / 1000;
      if (sec >= 30) { addVaultHoldTime(id, sec); squads[id].vaultOwnedSince = Date.now(); }
    }
  }
}

module.exports = {
  init,
  getOrCreateAccount, getAccount, saveAccount,
  setPin, checkPin, hasPin, hashPin,
  adjustCoins, updateProfile, grantBody,
  purchaseItem, equipItem, unlockItem, incrementStat, getTopByWins, flushNow,
  createSquad, joinSquad, leaveSquad, getSquad, getAllSquads,
  setVaultOwner, getCurrentVaultOwner, addVaultHoldTime, flushVaultHoldTime,
};
