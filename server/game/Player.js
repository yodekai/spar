// server/game/Player.js — v6 with accounts, coins, squads, skins
'use strict';
const C = require('../../shared/constants');
const { resolveWalls, peekClears } = require('./Collision');
const { zoneOf, isSafe } = require('./Worldgen');

let BID = 0;

class Player {
  constructor(socketId, profile) {
    this.id = socketId;
    this.accountEmail = profile.accountEmail || null;  // null = guest
    this.name = profile.name;
    this.gear = profile.gear || 'agent_shades'; // none | visor | skimask | bandana (unlocked by spar wins)
    // Character customization palette (validated in index.js)
    this.skinColor = profile.skinColor || C.HEAD_COLORS[0];
    this.bodyType = profile.bodyType || 'agent_m';
    this.headType = profile.headType || 'sharp_m';
    this.hairColor = profile.hairColor || C.HAIR_COLORS[0];
    this.lapelColor = profile.lapelColor || C.LAPEL_COLORS[0];
    this.hairStyle = profile.hairStyle || 'sweep';
    this.bodyColor = profile.bodyColor || C.BODY_COLORS[0];
    this.accentColor = profile.accentColor || C.ACCENT_COLORS[0];
    this.bio = profile.bio || '';
    this.equipped = profile.equipped || {gunSkin:null, head:null, body:null, cloak:null};
    this.owned = profile.owned || [];
    this.coins = profile.coins || 0;
    this.unlockedBodies = profile.unlockedBodies || [];
    if (this.unlockedBodies.includes('griffith_m')) this.unlockedGriffith = true;
    this.xp = profile.xp || 0;
    this.wins = profile.wins || 0;
    this.losses = profile.losses || 0;
    this.consumables = Object.assign({}, profile.consumables || {});   // {oi_ocha:2, ...}
    this.speedBoostUntil = 0;
    this.speedBoostMult = 1;
    this.poolWins = profile.poolWins || 0;
    this.poolLosses = profile.poolLosses || 0;
    this.chessWins = profile.chessWins || 0;
    this.chessLosses = profile.chessLosses || 0;
    this.pkKills = profile.pkKills || 0;
    this.squadId = profile.squadId || null;
    this.squadName = profile.squadName || null;

    const sa = C.LOBBY.SPAWN_AREA;
    this.x = sa.x + Math.random() * sa.w;
    this.y = sa.y + Math.random() * sa.h;
    this.angle = 0;
    this.hp = C.PLAYER.maxHP; this.maxHP = C.PLAYER.maxHP;
    this.alive = true;
    this.weapon = 'pistol'; this.ammo = C.WEAPONS.pistol.magazine;
    this.reloading = false; this.reloadTimer = 0;
    this.fireCooldown = 0; this.dashCooldown = 0;
    this.dashTimer = 0; this.dashVx = 0; this.dashVy = 0;
    this.dashing = false; this.dashInv = false;
    this.hover = false; // personal hover-quad (T)
    this.jetpackOn = false;
    this.jetpackFuel = 1.0;
    this.raceMode = false;
    this.velX = 0; this.velY = 0;
    this.streak = 0;
    this.combatStreak = 0;   // killstreak in combat zones (killzone/pk/vault) — drives bounty
    this.bountyValue = 0;    // when > 0, this player is wanted; killer claims it
    this.inSeat = false; this.seatId = null; this.seatKind = null; // 'lobby' | 'spec' | 'lounge'
    this.spectatingSpar = null;
    this.emote = null; this.emoteTimer = 0;
    this.chatBubble = null; this.chatTimer = 0;
    this.dancing = false; this.danceTimer = 0;
    this.joinedAt = Date.now();
    this.respawnTimer = 0;
    this.lastHitTime = 0;
    this.vehicleId = null;
    this.zone = {type:'lobby'};
    this.matchKey = null;
    this.role = 'free';

    // Job state
    this.onJob = false;
    this.jobOrder = null; // {target:{amber,blue,green,red}, progress:{...}, timeLeft, score}
    this.jobCooldown = 0;

    // Anti-cheat counters
    this._inputCount = 0;
    this._chatCount = 0;
    this._dmCount = 0;
    this._actionCount = 0;
    this._lastResetT = Date.now();

    this.input = {dx:0, dy:0, angle:0, shoot:false, reload:false, dash:false, weapon:null};
  }

  rateCheck(kind) {
    const now = Date.now();
    if (now - this._lastResetT >= 1000) {
      this._inputCount = 0; this._chatCount = 0; this._dmCount = 0; this._actionCount = 0;
      this._lastResetT = now;
    }
    const A = C.ANTICHEAT;
    if (kind === 'input')  return ++this._inputCount  <= A.MAX_INPUTS_PER_SEC;
    if (kind === 'chat')   return ++this._chatCount   <= A.MAX_CHAT_PER_SEC;
    if (kind === 'dm')     return ++this._dmCount     <= A.MAX_DM_PER_SEC;
    if (kind === 'action') return ++this._actionCount <= A.MAX_ACTION_PER_SEC;
    return true;
  }

  setWeapon(w) {
    const def = C.WEAPONS[w];
    if (!def || w === this.weapon) return;
    // Special shop guns require ownership.
    if (def.shop && !(this.owned || []).includes('gun_' + w)) return;
    this.weapon = w;
    this.ammo = def.magazine || 0;
    this.reloading = false;
    this.reloadTimer = 0;
  }

  resetHealth(maxHP, keepWeapon) {
    this.maxHP = maxHP;
    this.hp = maxHP;
    this.alive = true;
    // Keep the weapon the player walked in with (no reset to pistol) unless told otherwise.
    if (!keepWeapon || !C.WEAPONS[this.weapon]) this.weapon = 'pistol';
    this.ammo = C.WEAPONS[this.weapon].magazine;
    this.reloading = false;
    this.reloadTimer = 0;
    this.fireCooldown = 0;
    this.dashCooldown = 0;
    this.dashing = false;
  }

  takeDamage(n) {
    if (!this.alive || this.dashInv) return 0;
    const a = Math.min(n, this.hp);
    this.hp -= a;
    this.lastHitTime = Date.now();
    if (this.hp <= 0) { this.hp = 0; this.alive = false; this._deathTimerStart = this.respawnTimer || 3; this.diedAt = Date.now(); }
    return a;
  }

  tick(dt, walls) {
    // Track velocity (px/s) from frame-to-frame movement — used by smart bots (Griffith)
    // to lead their shots. Cheap: one subtraction per player per tick.
    if (this._lastX !== undefined && dt > 0) {
      this._vx = (this.x - this._lastX) / dt;
      this._vy = (this.y - this._lastY) / dt;
    }
    this._lastX = this.x; this._lastY = this.y;
    if (this.fireCooldown > 0) this.fireCooldown -= dt;
    if (this.dashCooldown > 0) this.dashCooldown -= dt;
    if (this.emoteTimer > 0) { this.emoteTimer -= dt; if (this.emoteTimer <= 0) this.emote = null; }
    if (this.chatTimer > 0) { this.chatTimer -= dt; if (this.chatTimer <= 0) this.chatBubble = null; }
    if (this.danceTimer > 0) { this.danceTimer -= dt; if (this.danceTimer <= 0) this.dancing = false; }
    if (this.jobCooldown > 0) this.jobCooldown -= dt;
    if (this.reloading) {
      this.reloadTimer -= dt;
      if (this.reloadTimer <= 0) { this.reloading = false; this.ammo = C.WEAPONS[this.weapon].magazine || 0; }
    }

    // Death respawn handling per zone
    if (!this.alive) {
      // Always release vehicle if dead (fixes stuck-on-bike-after-death glitch)
      if (this.vehicleId) this.vehicleId = null;
      // Spar deaths: stay down. The match-end logic ejects both fighters — do NOT self-revive.
      if (this.zone.type === 'spar' || this.matchKey) {
        return [];
      }
      if (this.zone.type === 'pk' || this.zone.type === 'vault') {
        this.respawnTimer -= dt;
        if (this.respawnTimer <= 0) {
          let sp;
          if (this.zone.type === 'vault') {
            // Vault deaths bounce out to right side of PK zone (push them back to fight in)
            const eastSpawns = (C.PK.spawns || []).filter(s => s.x > (C.PK.x + C.PK.w / 2));
            sp = eastSpawns[Math.floor(Math.random() * eastSpawns.length)] || C.PK.spawns[0];
          } else {
            sp = C.PK.spawns[Math.floor(Math.random() * C.PK.spawns.length)];
          }
          this.x = sp.x; this.y = sp.y;
          this.hp = this.maxHP = C.PLAYER.maxHP;
          this.alive = true;
          if (!C.WEAPONS[this.weapon]) this.weapon = 'pistol';
          this.ammo = C.WEAPONS[this.weapon].magazine;
        }
      } else {
        // Killzone (lobby/upper/trade) — death animation plays during a short forced pause,
        // THEN you can get up in place on input; auto-respawn at spawn area as fallback.
        this.respawnTimer -= dt;
        const DEATH_PAUSE = 1.2; // seconds of forced "downed" state before you can rise
        const elapsed = (this._deathTimerStart || 3) - this.respawnTimer;
        const wantsUp = this.input && (this.input.dx || this.input.dy || this.input.shoot || this.input.getUp);
        if (elapsed >= DEATH_PAUSE && wantsUp) {
          // get up right where you fell, full HP
          this.hp = this.maxHP = C.PLAYER.maxHP;
          this.alive = true;
        } else if (this.respawnTimer <= 0) {
          const sa = C.LOBBY.SPAWN_AREA;
          this.x = sa.x + sa.w/2 + (Math.random()-0.5)*40;
          this.y = sa.y + sa.h/2 + (Math.random()-0.5)*30;
          this.hp = this.maxHP = C.PLAYER.maxHP;
          this.alive = true;
        }
      }
      return [];
    }

    const inp = this.input;
    if (!inp.shoot && this._chargeT) this._chargeT = 0;   // let go = lose the RAIL charge

    // Weapon switch — allowed anywhere
    if (inp.weapon && C.WEAPONS[inp.weapon] && inp.weapon !== this.weapon) {
      this.setWeapon(inp.weapon);
    }

    // Jetpack toggle (only outside spar fights — keep arena combat clean)
    const jpAllowed = !(this.zone.type === 'spar' && this.role === 'fighter');
    if (inp.jetpackToggle && jpAllowed && !C.FEATURE.DISABLE_JET) {
      if (!this.jetpackOn && this.jetpackFuel >= C.JETPACK.minActivate) {
        this.jetpackOn = true;
      } else if (this.jetpackOn) {
        this.jetpackOn = false;
      }
    }
    if (!jpAllowed) this.jetpackOn = false;
    // Fuel drain/recharge
    if (this.jetpackOn) {
      this.jetpackFuel -= C.JETPACK.drainPerSec * dt;
      if (this.jetpackFuel <= 0) { this.jetpackFuel = 0; this.jetpackOn = false; }
    } else {
      this.jetpackFuel = Math.min(C.JETPACK.fuelMax, this.jetpackFuel + C.JETPACK.rechargePerSec * dt);
    }

    if (inp.dash && this.dashCooldown <= 0 && !this.dashing && !this.inSeat && !C.FEATURE.DISABLE_DASH) {
      let dvx = inp.dx || Math.cos(this.angle);
      let dvy = inp.dy || Math.sin(this.angle);
      const dl = Math.hypot(dvx,dvy) || 1;
      dvx /= dl; dvy /= dl;
      this.dashVx = dvx; this.dashVy = dvy;
      this.dashing = true; this.dashTimer = C.PLAYER.dashDuration;
      this.dashCooldown = C.PLAYER.dashCooldown;
      this.dashInv = true;
      setTimeout(() => { this.dashInv = false; }, C.PLAYER.dashInv * 1000);
    }

    let speedMult = 1;
    if (this.reloading) {
      const w = C.WEAPONS[this.weapon];
      speedMult = w?.reloadSlow ?? 1;
    }
    if (this.jetpackOn) speedMult *= C.JETPACK.speedMul;
    if (this.hover) speedMult *= (C.HOVER?.speedMult || 1.5);
    // Cryo slow debuff
    if (this._slowUntil && Date.now() < this._slowUntil) speedMult *= (this._slowFactor || 1);
    else if (this._slowUntil) { this._slowUntil = 0; }
    // Surge — momentum from landing hits (added in GameRoom._onWeaponHit); bleeds off over time.
    if (this._surgeBoost) {
      this._surgeBoost = Math.max(0, this._surgeBoost - dt * (C.WEAPONS.surge?.surgeDecay || 0.6));
      speedMult *= (1 + this._surgeBoost);
    }

    if (this.dashing) {
      this.dashTimer -= dt;
      this.x += this.dashVx * C.PLAYER.dashSpeed * dt;
      this.y += this.dashVy * C.PLAYER.dashSpeed * dt;
      if (this.dashTimer <= 0) this.dashing = false;
      this.velX = 0; this.velY = 0;
    } else if (!this.inSeat && !this.dancing && !this.vehicleId) {
      // v1-style direct movement — no acceleration ramp, snappy and responsive
      let mvx = inp.dx, mvy = inp.dy;
      // Scrambler — movement briefly inverted
      if (this._scrambleUntil && Date.now() < this._scrambleUntil) { mvx = -mvx; mvy = -mvy; }
      const ml = Math.hypot(mvx, mvy);
      if (ml > 1) { mvx /= ml; mvy /= ml; }
      const boost = (this.speedBoostUntil > Date.now()) ? this.speedBoostMult : 1;
      const speed = C.PLAYER.speed * speedMult * boost;
      this.velX = mvx * speed;
      this.velY = mvy * speed;
      this.x += this.velX * dt;
      this.y += this.velY * dt;
    } else {
      this.velX = 0; this.velY = 0;
    }
    this.angle = inp.angle;
    // Classic + : shooting is limited to up / down / left / right (movement stays free)
    if (this.matchKey && C.SPAR_ROOMS[this.matchKey] && C.SPAR_ROOMS[this.matchKey].fourDir) {
      const q = Math.PI / 2; this.angle = Math.round(this.angle / q) * q;
    }
    resolveWalls(this, C.PLAYER.radius, walls);

    this.x = Math.max(C.PERIMETER.x + 14, Math.min(C.PERIMETER.x + C.PERIMETER.w - 14, this.x));
    this.y = Math.max(C.PERIMETER.y + 14, Math.min(C.PERIMETER.y + C.PERIMETER.h - 14, this.y));

    this.zone = this.onTrain ? { type: 'train', safe: true } : zoneOf(this.x, this.y);

    if (inp.reload && !this.reloading) {
      const w = C.WEAPONS[this.weapon];
      if (w && w.magazine > 0 && this.ammo < w.magazine) {
        this.reloading = true;
        this.reloadTimer = w.reloadTime;
      }
    }

    // Combat allowed in: spar (as fighter), pk, vault, OR killzone (lobby outside safe + outside spar match)
    const canFight = !this.onTrain && ((this.zone.type === 'spar' && this.role === 'fighter')
                     || this.zone.type === 'pk'
                     || this.zone.type === 'vault'
                     || (this.zone.type !== 'spar' && !this.matchKey && !isSafe(this.x, this.y)));
    if (!canFight) return [];

    const bullets = [];
    const wdef = C.WEAPONS[this.weapon];
    if (inp.shoot && !this.reloading && this.fireCooldown <= 0) {
      if (wdef.type === 'melee') {
        this.fireCooldown = 1 / wdef.fireRate;
        bullets.push({melee:true, id:++BID, ownerId:this.id, x:this.x, y:this.y, angle:this.angle, range:wdef.range, damage:wdef.damage, weapon:this.weapon});
      } else if (this.ammo > 0) {
        this._lastFireT = Date.now();   // used to gate the shoulder turret
        // RAIL: hold fire to spin the coils up. Once charged it STAYS charged while you
        // hold — unloading at the full (high) fire rate. Releasing the trigger loses the
        // charge (reset at the top of tick when shoot goes false).
        if (wdef.charge) {
          this._chargeT = Math.min(wdef.charge, (this._chargeT || 0) + dt);
          if (this._chargeT < wdef.charge) return bullets;
        }
        this.ammo--;
        // Tempo — consecutive HITS ramp the fire rate; a miss resets it (see GameRoom).
        let effRate = wdef.fireRate;
        if (wdef.tempo) effRate = Math.min(wdef.tempo.max, wdef.fireRate + (this._tempoStacks || 0) * wdef.tempo.step);
        this.fireCooldown = 1 / effRate;
        // Havoc — glass cannon: damage scales up as your HP drops.
        let effDmg = wdef.damage;
        if (wdef.lowHpBonus) {
          const missing = 1 - (this.hp / this.maxHP);          // 0 at full, 1 at death's door
          effDmg = Math.round(wdef.damage * (1 + wdef.lowHpBonus * missing));
        }
        // Tempo shots are "in flight" — mark them so a miss can reset the streak.
        if (wdef.tempo) this._tempoPending = (this._tempoPending || 0) + 1;
        // When mounted, spawn the bullet ahead of the (wide) vehicle sprite so it doesn't
        // visually emerge from inside the hull and read as a double. On foot, spawn at body.
        const muzzleOff = this.vehicleId ? (C.VEHICLE.radius + 16) : (C.PLAYER.radius - 2);
        // Projectile velocity inheritance: bullets can never be slower than the shooter's
        // forward motion. Fixes the shotgun "double shot" — dashing (520px/s) used to
        // overtake the volley (330px/s), pass through it, and read as a second discharge.
        const svx = this.dashing ? this.dashVx * C.PLAYER.dashSpeed : this.velX;
        const svy = this.dashing ? this.dashVy * C.PLAYER.dashSpeed : this.velY;
        const fwd = Math.max(0, svx * Math.cos(this.angle) + svy * Math.sin(this.angle));
        const effSpeed = Math.max(wdef.bulletSpeed, fwd + wdef.bulletSpeed * 0.5) ;
        // "Peek over cover": if you're pressed against a standalone obstacle (low cover),
        // your shots clear it. Standing in the open, cover blocks you normally. Real zone
        // walls always block (so nobody shoots into a spar/PK from outside).
        const R = C.PLAYER.radius + 6;
        let coverRect = null;
        if (Array.isArray(walls)) {
          for (const w of walls) {
            if (!w.low) continue;
            if (this.x + R > w.x && this.x - R < w.x + w.w && this.y + R > w.y && this.y - R < w.y + w.h) {
              // Only clears if you're shooting across the THIN side (not down the long face).
              if (peekClears(w, this.angle)) coverRect = w;
              break;
            }
          }
        }
        for (let p = 0; p < wdef.pellets; p++) {
          const spr = (Math.random() - 0.5) * wdef.spread * 2;
          const a = this.angle + spr;
          bullets.push({
            id:++BID, ownerId:this.id,
            x:this.x + Math.cos(this.angle) * muzzleOff,
            y:this.y + Math.sin(this.angle) * muzzleOff,
            vx:Math.cos(a) * effSpeed,
            vy:Math.sin(a) * effSpeed,
            damage:effDmg,
            lifetime:C.BULLET_LIFETIME,
            weapon:this.weapon,
            pathStyle: wdef.pathStyle || 'straight',
            pathAmp:   wdef.pathAmp,
            pathFreq:  wdef.pathFreq,
            pathSide:  Math.random() < 0.5 ? -1 : 1, // random L/R per bullet for variety
            age: 0,
            ignoreRect: coverRect ? {x:coverRect.x, y:coverRect.y, w:coverRect.w, h:coverRect.h} : null,
            bouncesLeft: wdef.bounces || 0,
          });
        }
        if (this.ammo === 0) { this.reloading = true; this.reloadTimer = wdef.reloadTime; }
      }
    }
    return bullets;
  }

  // ── HOT snapshot: only what changes every tick. Sent 30x/sec to every client.
  // Everything static (name, colors, gear, bio, stats) lives in the COLD payload below and
  // is broadcast only when it actually changes. This is the single biggest bandwidth win.
  toSnap() {
    const s = {
      id:this.id, x:Math.round(this.x), y:Math.round(this.y), angle:Math.round(this.angle*1000)/1000,
      hp:Math.round(this.hp), alive:this.alive,
      weapon:this.weapon, ammo:this.ammo,
    };
    // Only include optional flags when actually set — undefined keys vanish in JSON.
    if (this.reloading) { s.reloading = 1; s.reloadTimer = Math.round(this.reloadTimer*100)/100; }
    if (this.dashing) s.dashing = 1;
    if (this.hover) s.hover = 1;
    if (this.jetpackOn) { s.jetpackOn = 1; s.jetpackFuel = Math.round(this.jetpackFuel); }
    if (this.inSeat) { s.inSeat = 1; s.seatId = this.seatId; s.seatKind = this.seatKind; }
    if (this.spectatingSpar) s.spectatingSpar = this.spectatingSpar;
    if (this.dancing) s.dancing = 1;
    if (this.emote) s.emote = this.emote;
    if (this.chatBubble) s.chatBubble = this.chatBubble;
    if (this.onTrain) { s.onTrain = this.onTrain; s.zone = 'train'; }
    if (this.speedBoostUntil > Date.now()) s.boosted = 1;
    if (this._consumeGlowUntil > Date.now()) s.glow = this._consumeGlowType;
    if (this.vehicleId) s.vehicleId = this.vehicleId;
    if (this.raceMode) s.raceMode = 1;
    if (this.matchKey) { s.matchKey = this.matchKey; s.role = this.role; }
    const _n = Date.now();
    if (this._chargeT) s.charge = Math.round((this._chargeT / (C.WEAPONS[this.weapon]?.charge || 1)) * 100) / 100;
    if (this._slowUntil && _n < this._slowUntil) s.slowed = 1;
    if (this._surgeBoost > 0.05) s.surge = Math.round(this._surgeBoost * 100) / 100;
    if (this._scrambleUntil && _n < this._scrambleUntil) s.scrambled = 1;
    const _tdef = C.WEAPONS[this.weapon]?.turret;
    if (_tdef?.alwaysOn) {
      s.turretOn = 1;
      const eng = (this.input && this.input.shoot) || (_n - (this._lastFireT || 0) < (_tdef.linger || 0.7) * 1000);
      if (eng && this._turretTarget) s.turretLock = 1;
    }
    if (this.lastHitTime) s.lastHitTime = this.lastHitTime;
    return s;
  }

  // ── COLD payload: identity + appearance + stats. Broadcast only on change.
  toIdentity() {
    return {
      id:this.id, name:this.name, maxHP:this.maxHP,
      gear:this.gear, skinColor:this.skinColor, hairColor:this.hairColor,
      lapelColor:this.lapelColor, hairStyle:this.hairStyle,
      bodyColor:this.bodyColor, accentColor:this.accentColor,
      bodyType:this.bodyType, headType:this.headType,
      equipped:this.equipped, bio:this.bio,
      xp:this.xp, streak:this.streak, combatStreak:this.combatStreak, bountyValue:this.bountyValue,
      wins:this.wins, losses:this.losses, pkKills:this.pkKills,
      poolWins:this.poolWins, poolLosses:this.poolLosses, chessWins:this.chessWins, chessLosses:this.chessLosses,
      consumables:this.consumables,
      coins:this.coins, squadId:this.squadId, squadName:this.squadName,
      unlockedGriffith: !!this.unlockedGriffith,
      zone:this.zone.type, sparKey:this.zone.key || null,
      onJob:this.onJob, jobOrder:this.jobOrder, jobCooldown:Math.ceil(this.jobCooldown),
      onlineTime:Math.floor((Date.now() - this.joinedAt) / 1000),
      isGuest:!this.accountEmail,
    };
  }

  // Cheap change-detector so we only re-broadcast identity when something really changed.
  identityHash() {
    return this.name + '|' + this.gear + '|' + this.skinColor + this.hairColor + this.bodyColor + this.accentColor
      + '|' + this.bodyType + '|' + this.headType + '|' + this.xp + '|' + this.coins + '|' + this.wins + '|' + this.losses
      + '|' + this.pkKills + '|' + this.squadName + '|' + this.zone.type + '|' + (this.zone.key||'') + '|' + this.maxHP
      + '|' + this.streak + '|' + this.combatStreak + '|' + this.bountyValue + '|' + this.bio + '|' + Math.ceil(this.jobCooldown)
      + '|' + this.onJob + '|' + this.role;
  }

  toSnapFull() {
    return { ...this.toIdentity(), ...this.toSnap() };
  }
}

module.exports = Player;
