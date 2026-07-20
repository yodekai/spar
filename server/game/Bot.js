// server/game/Bot.js — simple AI fighter for spar practice
'use strict';
const C = require('../../shared/constants');
const { resolveWalls, peekClears, bulletHitsWall, firstWallHit } = require('./Collision');

let BBID = 1;
let BOT_BID = 1;

const NAMES = ['Sentinel','Argus','Helios','Raze','Kira','Volt','Pyre','Spike','Nyx','Hex'];

class Bot {
  constructor(sparKey, spawn, difficulty='medium') {
    this.id        = 'bot_' + (BBID++);
    this.botBaseId = this.id;
    this.name      = NAMES[Math.floor(Math.random()*NAMES.length)] + ' [BOT]';
    this.isBot     = true;
    this.accountEmail = null;

    this.x = spawn.x; this.y = spawn.y;
    this.angle = 0;
    this.sparKey = sparKey;
    // Melee-only enforcement
    const room = C.SPAR_ROOMS && C.SPAR_ROOMS[sparKey];
    this.meleeOnly = !!(room && room.meleeOnly);

    this.alive = true;
    this.hp = 140; this.maxHP = 140;
    this.respawnTimer = 0;
    if (this.meleeOnly) {
      this.weapon = 'nunchaku';
    } else {
      // Full arsenal, weighted toward the varied specials so fights feel different every time.
      const pool = ['pistol','breacher','laser','sniper','ricochet','vampire',
                    'aegis','cryo','scrambler','magnet','turret','siphon','mirage',
                    'havoc','zuckerberg','mine','rail','jammer'];
      this.weapon = pool[Math.floor(Math.random() * pool.length)];
    }
    this.ammo  = C.WEAPONS[this.weapon].magazine || 0;
    this.reloading = false; this.reloadTimer = 0;
    this.fireCooldown = 0;
    this.dashCooldown = 0; this.dashing = false; this.dashTimer = 0;
    this.dashVx = 0; this.dashVy = 0; this.dashInv = false;

    this.zone = { type:'spar', key:sparKey };
    this.role = 'fighter';
    this.matchKey = sparKey;

    this.coins = 0;
    this.equipped = {};
    // Varied builds/faces and palettes. Female bodies were removed; bots use the masc
    // frames (never the locked Griffith suit) with masc faces so nothing looks mismatched.
    const BT = (C.BODY_TYPES || []).filter(b => !b.fem && !b.locked), HT = (C.HEAD_TYPES || []).filter(h => !h.fem);
    const body = BT[Math.floor(Math.random() * BT.length)] || {id:'lean_m', fem:false};
    const head = HT[Math.floor(Math.random() * HT.length)] || {id:'sharp_m'};
    this.bodyType = body.id;
    this.headType = head.id;
    const pick = a => a[Math.floor(Math.random()*a.length)];
    const GEAR = ['none','beanie','visor','cap','cap_side','skimask','bandana','sheisty',
                  'helmet','hood','gasmask','nvg','shemagh','riot','black_bucket','cyber_visor'];
    this.gear = pick(GEAR);
    this.profile = {
      body:   pick(C.BODY_COLORS   || ['#26262c']),
      accent: pick(C.ACCENT_COLORS || ['#e03a30']),
      head:   pick(C.HEAD_COLORS   || ['#d8b48c']),
      hair:   pick(C.HAIR_COLORS   || ['#141418']),
    };
    this.squadId = null; this.squadName = null;
    this.inSeat = false; this.seatId = null; this.seatKind = null;
    this.spectatingSpar = null;
    this.vehicleId = null;
    this.streak = 0;
    this.bio = 'auto-fighter';

    this.dancing = false; this.chatBubble = null; this.chatTimer = 0;
    this.dashDir = null;
    this.input = { dx:0, dy:0, angle:0, shoot:false };

    const d = C.DIFFICULTY[difficulty] || C.DIFFICULTY.medium;
    this.diff = d;
    this.targetId = null;
    this._reactionT = 0;
    this._dodgeT = 0;
    this._wanderT = 0;
    this._wanderDx = 0; this._wanderDy = 0;
  }

  resetHealth(hp) { this.hp = hp; this.maxHP = hp; this.alive = true; }
  takeDamage(n) {
    if (!this.alive) return 0;
    if (this.dmgResist) n = n * (1 - this.dmgResist);   // the immaculate suit shrugs off hits
    const before = this.hp;
    this.hp = Math.max(0, this.hp - n);
    this.lastHitTime = Date.now();
    if (this.hp <= 0) this.alive = false;
    return before - this.hp;
  }

  rateCheck() { return true; }

  // Public snap (must match Player.toSnap shape)
  // HOT: per-tick state only (see Player.toSnap)
  toSnap() {
    const s = {
      id:this.id, x:Math.round(this.x), y:Math.round(this.y), angle:Math.round(this.angle*1000)/1000,
      hp:Math.round(this.hp), alive:this.alive,
      weapon:this.weapon, ammo:this.ammo,
    };
    if (this.reloading) s.reloading = 1;
    if (this.chatBubble) s.chatBubble = this.chatBubble;
    if (this.matchKey) { s.matchKey = this.matchKey; s.role = this.role; }
    return s;
  }

  // COLD: identity/appearance — broadcast once, then only on change.
  toIdentity() {
    return {
      id:this.id, name:this.name, maxHP:this.maxHP,
      bodyColor:this.profile.body, accentColor:this.profile.accent,
      headColor:this.profile.head, hairColor:this.profile.hair, skinColor:this.profile.head,
      profile:this.profile, equipped:this.equipped, squadName:this.squadName,
      streak:this.streak, gear:this.gear || 'none',
      bodyType:this.bodyType, headType:this.headType,
      role:this.role, zone:'spar', sparKey:this.matchKey,
      coins:0, onJob:false, jobOrder:null,
      isBot:true, dancing:false, vehicleId:null, inSeat:false,
    };
  }

  identityHash() {
    return this.name + '|' + this.role + '|' + this.matchKey + '|' + this.maxHP + '|' + this.streak + '|' + (this.gear||'') + '|' + this.bodyType + '|' + this.headType + '|' + this.weapon;
  }

  toSnapFull() { return { ...this.toIdentity(), ...this.toSnap() }; }

  // AI tick — returns array of bullets to add
  tick(dt, walls, opponent) {
    if (!this.alive) return [];
    if (this.fireCooldown > 0) this.fireCooldown -= dt;
    if (this.reloading) {
      this.reloadTimer -= dt;
      if (this.reloadTimer <= 0) {
        this.reloading = false;
        this.ammo = C.WEAPONS[this.weapon].magazine || 0;
      }
    }
    if (this.dashCooldown > 0) this.dashCooldown -= dt;
    if (!opponent || !opponent.alive) {
      // Idle — no movement
      this.input.dx = 0; this.input.dy = 0;
      return [];
    }

    const d = this.diff;
    const dx = opponent.x - this.x, dy = opponent.y - this.y;
    const dist = Math.hypot(dx, dy) || 1;
    const desiredAngle = Math.atan2(dy, dx);
    // ALLISTER plays the same cerebral game as Griffith — leads his shots, kites, flanks —
    // but colder and more measured (the intellectual cleaner).
    const griffLike = this.role === 'griffith' || this.role === 'allister';

    // Line of sight. A shot is blocked if any wall/obstacle sits between the bot and its
    // target — EXCEPT a low cover it's hugging and can legitimately peek across. Blocked bots
    // reposition instead of plinking the wall. Raycast is throttled + range-gated for perf
    // (LoS changes slowly; no need to recompute every single tick or for far targets).
    this._losTick = (this._losTick || 0) + 1;
    if (dist < 560) {
      if (this._losTick % 4 === 0 || this._losCache === undefined) {
        let blocked = false;
        const hit = firstWallHit(this.x, this.y, opponent.x, opponent.y, walls);
        if (hit) {
          const w = hit.wall;
          const R = C.PLAYER.radius + 6;
          const hugging = w.low
            && this.x + R > w.x && this.x - R < w.x + w.w
            && this.y + R > w.y && this.y - R < w.y + w.h
            && peekClears(w, desiredAngle);
          if (!hugging) blocked = true;
        }
        this._losCache = blocked;
      }
    } else {
      this._losCache = false;   // out of engagement range — treat as clear (won't fire anyway)
    }
    let losBlockedByWall = this._losCache;

    // Reaction delay before aiming/shooting
    this._reactionT -= dt;
    if (this._reactionT < 0) this._reactionT = 0;

    // Aim with error
    const err = (Math.random() - 0.5) * d.aimError * 2;
    let aimX = opponent.x, aimY = opponent.y;
    // GRIFFITH leads his shots: he aims where you're GOING, not where you are. Running in a
    // straight line to bait him into your bullets no longer works — he tracks your velocity
    // and puts rounds ahead of you.
    if (griffLike) {
      const bs = C.WEAPONS[this.weapon]?.bulletSpeed || 900;
      // Allister reads a touch further ahead than Griffith — he plans two moves out.
      const tt = Math.min(this.role === 'allister' ? 0.62 : 0.5, dist / bs);
      const ovx = opponent.vx || opponent._vx || 0, ovy = opponent.vy || opponent._vy || 0;
      aimX = opponent.x + ovx * tt;
      aimY = opponent.y + ovy * tt;
    }
    const aimAng = Math.atan2(aimY - this.y, aimX - this.x);
    const targetAngle = aimAng + err;
    // Smoothly turn (Griffith snaps on target much faster — hard to juke out of his aim)
    let diff = targetAngle - this.angle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const turnRate = this.role === 'griffith' ? 13 : (this.role === 'allister' ? 10 : 7);
    this.angle += diff * Math.min(1, turnRate * dt);
    // Classic + : aim locks to the nearest cardinal to the TARGET. (Snapping the smoothly-turned
    // angle instead would fight the turn and freeze the bot facing the wrong way — so it never
    // fired.) He shoots only when actually on-axis, gated by _fdAligned below.
    if (this.matchKey && C.SPAR_ROOMS[this.matchKey] && C.SPAR_ROOMS[this.matchKey].fourDir) {
      const q = Math.PI / 2;
      this.angle = Math.round(targetAngle / q) * q;
      diff = targetAngle - this.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
    }
    // Per-bot personality (set once) — makes each bot feel different + less predictable
    if (this._rangeBias === undefined) {
      this._rangeBias = (Math.random() - 0.5) * 70;   // some push in, some kite
      this._strafeSmooth = 0.10 + Math.random() * 0.10;
      this._holdT = 0;
    }

    // Movement: keep mid-range, sometimes strafe (dodge)
    this._wanderT -= dt;
    if (this._wanderT <= 0) {
      // varied rhythm + occasional sharp juke (reverse) and brief holds — harder to read
      this._wanderT = 0.28 + Math.random() * 0.85;
      let sgn = Math.random() < 0.5 ? -1 : 1;
      if (Math.random() < 0.22) this._holdT = 0.12 + Math.random() * 0.22;   // occasional pause
      if (Math.random() < 0.30 && this._lastSgn) sgn = -this._lastSgn;        // juke: cut back
      this._lastSgn = sgn;
      this._tWanderDx = -Math.sin(desiredAngle) * sgn;
      this._tWanderDy =  Math.cos(desiredAngle) * sgn;
    }
    // Smoothly ease strafe toward target direction (fluid, not robotic snapping)
    this._wanderDx += ((this._tWanderDx ?? 0) - this._wanderDx) * this._strafeSmooth;
    this._wanderDy += ((this._tWanderDy ?? 0) - this._wanderDy) * this._strafeSmooth;
    if (this._holdT > 0) this._holdT -= dt;

    // Range preference (with per-bot bias)
    let towardSign = 0;
    const ideal = ((this.weapon === 'breacher') ? 95 : (this.weapon === 'laser' ? 230 : 160)) + this._rangeBias;
    if (dist > ideal + 30) towardSign = 1;
    else if (dist < ideal - 40) towardSign = -1;
    // A real wall is in the way → advance to flank around it (sliding along it toward an opening)
    // instead of parking at the wall shooting into it.
    if (losBlockedByWall) towardSign = 1;

    // ── GRIFFITH / ALLISTER tactical brain ──
    if (griffLike) {
      // 1) He KITES: prefers a controlled mid-long range so charging him into your own fire,
      //    or backpedalling to bait him, both fail. If you close, he backs off while firing.
      //    Allister keeps you at arm's length a bit more — he wants the clean angle.
      const gIdeal = this.role === 'allister' ? 340 : 300;
      if (dist < gIdeal - 30) towardSign = -1;        // you're too close → he retreats, still shooting
      else if (dist > gIdeal + 60) towardSign = 1;    // too far → close the gap
      else towardSign = 0;                            // holds the pocket
      // 2) Wall between you? He doesn't tunnel head-on into it — he commits to a FLANK,
      //    circling hard around one side toward your last-known position (turret covers him).
      if (losBlockedByWall) {
        towardSign = 1;
        if (this._flankSide === undefined || (this._flankT = (this._flankT || 0) - dt) <= 0) {
          this._flankSide = Math.random() < 0.5 ? -1 : 1;
          this._flankT = 1.0 + Math.random() * 0.8;
        }
        // heavy strafe component around the obstacle instead of a straight push
        this._wanderDx = -Math.sin(desiredAngle) * this._flankSide * 1.6;
        this._wanderDy =  Math.cos(desiredAngle) * this._flankSide * 1.6;
      }
      // 3) Smooth dodge (NOT a teleport): a brief lateral burst when pressured.
      if (this.dashCooldown <= 0 && dist < 280 && Math.random() < 0.02) {
        this._dodgeT = 0.32; this._dodgeSide = Math.random() < 0.5 ? -1 : 1;
        this.dashCooldown = 2.0;
      }
      if (this._dodgeT > 0) {
        this._dodgeT -= dt;
        this._wanderDx += -Math.sin(desiredAngle) * this._dodgeSide * 2.2;
        this._wanderDy +=  Math.cos(desiredAngle) * this._dodgeSide * 2.2;
      }
      // 4) Never hug walls or camp corners — pull toward the open arena centre near the rim.
      const _room = this.matchKey && C.SPAR_ROOMS[this.matchKey];
      if (_room && _room.floor) {
        const fl = _room.floor, m = 76;
        const nearEdge = this.x < fl.x + m || this.x > fl.x + fl.w - m || this.y < fl.y + m || this.y > fl.y + fl.h - m;
        if (nearEdge) {
          const tcx = (fl.x + fl.w / 2) - this.x, tcy = (fl.y + fl.h / 2) - this.y, cl = Math.hypot(tcx, tcy) || 1;
          this._wanderDx += (tcx / cl) * 1.8;
          this._wanderDy += (tcy / cl) * 1.8;
        }
      }
    }

    let towardX = Math.cos(desiredAngle) * towardSign;
    let towardY = Math.sin(desiredAngle) * towardSign;

    // Use the environment: when reloading (vulnerable), break toward the nearest cover
    if (this.reloading && Array.isArray(walls)) {
      let best = null, bd = 260 * 260;
      for (const w of walls) {
        if (!w.low) continue;
        const cx = w.x + w.w / 2, cy = w.y + w.h / 2;
        const dd = (cx - this.x) ** 2 + (cy - this.y) ** 2;
        if (dd < bd) { bd = dd; best = { cx, cy }; }
      }
      if (best) {
        const cl = Math.hypot(best.cx - this.x, best.cy - this.y) || 1;
        towardX = (best.cx - this.x) / cl; towardY = (best.cy - this.y) / cl;
        towardSign = 1;
      }
    }

    const holding = this._holdT > 0 ? 0.15 : 1;   // near-freeze during a hold
    // ── Classic + : line up on a cardinal axis, then PLANT and pour fire down it ──
    const _fdRoom = this.matchKey && C.SPAR_ROOMS[this.matchKey];
    if (_fdRoom && _fdRoom.fourDir && opponent) {
      const adx = Math.abs(dx), ady = Math.abs(dy), perp = Math.min(adx, ady);
      const ideal = 168 + this._rangeBias * 0.3;
      let tx, ty;
      if (adx >= ady) { ty = opponent.y; tx = opponent.x - Math.sign(dx || 1) * ideal; }   // fire L/R → share the row
      else { tx = opponent.x; ty = opponent.y - Math.sign(dy || 1) * ideal; }               // fire U/D → share the column
      const mdx = tx - this.x, mdy = ty - this.y, ml2 = Math.hypot(mdx, mdy) || 1;
      towardX = mdx / ml2; towardY = mdy / ml2; towardSign = 1;
      if (perp < 22) { towardX *= 0.12; towardY *= 0.12; this._wanderDx = 0; this._wanderDy = 0; }   // aligned → hold the line
      else { this._wanderDx *= 0.2; this._wanderDy *= 0.2; }
    }
    const mvx = (towardX * 0.7 + this._wanderDx * 0.6) * holding;
    const mvy = (towardY * 0.7 + this._wanderDy * 0.6) * holding;
    const ml = Math.hypot(mvx, mvy) || 1;
    let speedMult = d.speed * (this.reloading ? (C.WEAPONS[this.weapon]?.reloadSlow ?? 1) : 1);
    if (this._slowUntil && Date.now() < this._slowUntil) speedMult *= (this._slowFactor || 1);

    const scr = (this._scrambleUntil && Date.now() < this._scrambleUntil) ? -1 : 1;
    // Low-pass the applied movement so composite steering (flank + dodge + centre-seek) reads as
    // fluid motion instead of frame-to-frame jitter; magnitude eases so sharp turns decelerate.
    const tX = mvx / ml, tY = mvy / ml, SM = 0.2;
    this._mvSmoothX = (this._mvSmoothX ?? tX) + (tX - (this._mvSmoothX ?? tX)) * SM;
    this._mvSmoothY = (this._mvSmoothY ?? tY) + (tY - (this._mvSmoothY ?? tY)) * SM;
    this.x += scr * this._mvSmoothX * C.PLAYER.speed * speedMult * dt;
    this.y += scr * this._mvSmoothY * C.PLAYER.speed * speedMult * dt;

    resolveWalls(this, C.PLAYER.radius, walls);

    // Reload if out
    const wdef = C.WEAPONS[this.weapon];
    if (!this.reloading && wdef.magazine > 0 && this.ammo === 0) {
      this.reloading = true;
      this.reloadTimer = wdef.reloadTime;
    }

    // Fire if can. Ranged shots are suppressed when a real wall blocks LoS — the bot
    // moves to flank instead of wasting rounds on the wall. (Melee is contact-range, unaffected.)
    const bullets = [];
    const canShoot = wdef.type === 'melee' ? true : !losBlockedByWall;
    const _fdAligned = !(_fdRoom && _fdRoom.fourDir) || Math.min(Math.abs(dx), Math.abs(dy)) < 32;
    if (!this.reloading && this.fireCooldown <= 0 && Math.abs(diff) < 0.35 && _fdAligned && canShoot && Math.random() < d.aggression) {
      if (wdef.type === 'melee') {
        if (dist < wdef.range + 10) {
          this.fireCooldown = 1 / wdef.fireRate;
          bullets.push({melee:true, id:++BOT_BID, ownerId:this.id, x:this.x, y:this.y, angle:this.angle, range:wdef.range, damage:wdef.damage, weapon:this.weapon});
        }
      } else if (this.ammo > 0) {
        this.ammo--;
        this.fireCooldown = 1 / wdef.fireRate;
        // Same peek rule as players: if hugging a standalone cover block, clear that one.
        const R = C.PLAYER.radius + 6;
        let coverRect = null;
        if (Array.isArray(walls)) {
          for (const w of walls) {
            if (!w.low) continue;
            if (this.x + R > w.x && this.x - R < w.x + w.w && this.y + R > w.y && this.y - R < w.y + w.h) {
              if (peekClears(w, this.angle)) coverRect = w;
              break;
            }
          }
        }
        const ignoreRect = coverRect ? {x:coverRect.x, y:coverRect.y, w:coverRect.w, h:coverRect.h} : null;
        const n = wdef.pellets || 1;
        for (let i = 0; i < n; i++) {
          const sp = (Math.random()*2 - 1) * wdef.spread;
          const ang = this.angle + sp;
          bullets.push({
            id:++BOT_BID, ownerId:this.id, x:this.x, y:this.y,
            vx:Math.cos(ang)*wdef.bulletSpeed, vy:Math.sin(ang)*wdef.bulletSpeed,
            damage:wdef.damage, lifetime:C.BULLET_LIFETIME, weapon:this.weapon,
            ignoreRect,
            bouncesLeft: wdef.bounces || 0,
          });
        }
      }
    }

    return bullets;
  }
}

module.exports = Bot;
