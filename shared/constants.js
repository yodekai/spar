// shared/constants.js — v6.8 (brutalist, varied spars, new weapons, trade room)
'use strict';

const SHARED = {
  TICK_RATE: 60,
  MAX_PLAYERS: 30,
  WORLD: { W: 4160, H: 3260 },
  CAMERA: { W: 800, H: 600 },

  // ── COMMUNITY SPAR COMPLEX — single centralized cluster ──
  SPAR_ROOMS: {
    wager: {
      name:'Wager Arena', label:'1v1 · BEST OF 3 · stake ⌬',
      x:80, y:140, w:460, h:340,
      floor:{x:108,y:168,w:404,h:284},
      spawn:[{x:200,y:310},{x:420,y:310}],
      maxHP:200,
      bestOf:3, wager:true,
      queueMarker:{x:310,y:520},
      neon:{x:310,y:158,text:'⌬ WAGER · BO3',color:'#e0a040',size:13},
      specSeats:[
        {x:150,y:520},{x:215,y:520},{x:405,y:520},{x:470,y:520},
      ],
      queueBoard:{x:160,y:558},
      obstacles:[
        {x:230, y:230, w:40, h:14}, {x:350, y:230, w:40, h:14},
        {x:230, y:390, w:40, h:14}, {x:350, y:390, w:40, h:14},
      ],
    },
    classicrect: {
      name:'Classic I', label:'1v1 · 200HP',
      x:600, y:140, w:440, h:340,
      floor:{x:628,y:168,w:384,h:284},
      spawn:[{x:712,y:310},{x:928,y:310}],
      maxHP:200,
      queueMarker:{x:820,y:520},
      neon:{x:820,y:158,text:'▭ CLASSIC I',color:'#d8d8d8',size:11},
      specSeats:[{x:664,y:520},{x:724,y:520},{x:916,y:520},{x:976,y:520}],
      queueBoard:{x:668,y:558},
    },
    classic2: {
      name:'Classic II', label:'1v1 · 200HP',
      x:1130, y:140, w:440, h:340,
      floor:{x:1158,y:168,w:384,h:284},
      spawn:[{x:1242,y:310},{x:1458,y:310}],
      maxHP:200,
      queueMarker:{x:1350,y:520},
      neon:{x:1350,y:158,text:'▭ CLASSIC II',color:'#d8d8d8',size:11},
      specSeats:[{x:1194,y:520},{x:1254,y:520},{x:1446,y:520},{x:1506,y:520}],
      queueBoard:{x:1198,y:558},
    },
    classic3: {
      name:'Classic +', label:'1v1 · 4-DIR FIRE · 200HP',
      x:1660, y:140, w:440, h:340,
      floor:{x:1688,y:168,w:384,h:284},
      spawn:[{x:1772,y:310},{x:1988,y:310}],
      maxHP:200,
      queueMarker:{x:1880,y:520},
      neon:{x:1880,y:158,text:'✛ CLASSIC +',color:'#e03a30',size:11},
      specSeats:[{x:1724,y:520},{x:1784,y:520},{x:1976,y:520},{x:2036,y:520}],
      queueBoard:{x:1728,y:558},
      fourDir:true,
    },
    // CAS PONG — a ping-pong duel beside Cas. You ARE the paddle: block the ball with your body,
    // it bounces back; if it gets past you to your wall, they score. First to 3.
    caspong: {
      name:'Cas Pong', label:'PING-PONG · first to 3',
      x:2760, y:2600, w:440, h:400,
      floor:{x:2788,y:2628,w:384,h:344},
      spawn:[{x:2856,y:2800},{x:3104,y:2800}],
      maxHP:100,
      queueMarker:{x:2980,y:3030},
      neon:{x:2980,y:2618,text:'◗ CAS · PONG ◖',color:'#e03a30',size:11},
      specSeats:[{x:2824,y:3030},{x:2884,y:3030},{x:3076,y:3030},{x:3136,y:3030}],
      queueBoard:{x:2828,y:3068},
      pong:true, botOnly:true,
    },
    // CAS — a standing challenge in the far south-east. Classic rules (1v1, 200HP) but a taller
    // arena so there's more room to move vertically. Challenging always pits you against Cas.
    casduel: {
      name:'Cas', label:'1v1 · CAS · 200HP',
      x:3300, y:2500, w:440, h:480,
      floor:{x:3328,y:2528,w:384,h:424},
      spawn:[{x:3412,y:2740},{x:3628,y:2740}],
      maxHP:200,
      queueMarker:{x:3520,y:3020},
      neon:{x:3520,y:2518,text:'▮ CAS · DUEL',color:'#e03a30',size:11},
      specSeats:[{x:3364,y:3020},{x:3424,y:3020},{x:3616,y:3020},{x:3676,y:3020}],
      queueBoard:{x:3368,y:3058},
      botOnly:true,
    },
    // The 2v2 lives in the former Arena footprint — big, open team arena. Same queue logic
    // as before (auto-starts at 4 queued; START fills with bots).
    twos: {
      name:'2v2', label:'2 vs 2 · TEAM ARENA',
      x:2300, y:140, w:600, h:440,
      floor:{x:2328,y:168,w:544,h:384},
      // teamA = spawn[0..1] (LEFT), teamB = spawn[2..3] (RIGHT)
      spawn:[
        {x:2396,y:262},{x:2396,y:458},
        {x:2804,y:262},{x:2804,y:458},
      ],
      maxHP:180,
      queueMarker:{x:2600,y:620},
      neon:{x:2600,y:158,text:'△ 2v2 · TEAM ARENA △',color:'#d8d8d8',size:14},
      specSeats:[
        {x:2400,y:620},{x:2490,y:620},{x:2710,y:620},{x:2800,y:620},
      ],
      queueBoard:{x:2452,y:658},
      // Mirror-symmetric cover (about x=2600, y=360): central plus pillar, diagonal slabs,
      // top/bottom mid barriers — clean sightline breaks, no dead corners.
      obstacles:[
        {x:2586, y:326, w:28, h:68},   {x:2552, y:346, w:96, h:16},        // centre plus
        {x:2442, y:250, w:16, h:70},   {x:2742, y:250, w:16, h:70},         // upper diagonal cover
        {x:2442, y:400, w:16, h:70},   {x:2742, y:400, w:16, h:70},         // lower diagonal cover
        {x:2560, y:206, w:80, h:14},   {x:2560, y:500, w:80, h:14},         // top/bottom barriers
      ],
    },
    grand: {
      name:'Grand', label:'1v1 · 320HP · OPEN',
      x:2920, y:168, w:520, h:512,
      floor:{x:2948,y:228,w:464,h:424},
      cityWindow:{x:2946, y:172, w:468, h:36, seed:7, feature:'beacon'},
      spawn:[{x:3060,y:360},{x:3300,y:360}],
      maxHP:320,
      queueMarker:{x:3180,y:720},
      neon:{x:3180,y:218,text:'◆ GRAND ◆',color:'#80e0c0',size:14},
      specSeats:[
        {x:2990,y:720},{x:3080,y:720},{x:3280,y:720},{x:3370,y:720},
      ],
      queueBoard:{x:3060,y:758},
      obstacles:[], // intentionally empty — clean open arena
    },
    showdown: {
      name:'Showdown', label:'2-10 player FFA · 2000⌬',
      x:740, y:760, w:1060, h:560,
      floor:{x:768,y:788,w:1004,h:504},
      spawn:[
        {x:820,y:840},{x:1080,y:840},{x:1390,y:840},{x:1700,y:840},
        {x:820,y:1240},{x:1080,y:1240},{x:1390,y:1240},{x:1700,y:1240},
        {x:1270,y:1050},{x:1020,y:1050},
      ],
      obstacles:[
        {x:920, y:940, w:60, h:14},   {x:1560,y:940, w:60, h:14},
        {x:920, y:1160,w:60, h:14},   {x:1560,y:1160,w:60, h:14},
        {x:1110,y:880, w:14, h:60},   {x:1410,y:880, w:14, h:60},
        {x:1110,y:1200,w:14, h:60},   {x:1410,y:1200,w:14, h:60},
        {x:1230,y:1030,w:60, h:30},
        {x:820, y:1030,w:24, h:80},
        {x:1740,y:1030,w:24, h:80},
      ],
      maxHP:200,
      queueMarker:{x:1270,y:1360},
      neon:{x:1280,y:598,text:'⚡ SHOWDOWN ⚡',color:'#e03a30',size:18},
      specSeats:[
        {x:1040,y:1360},{x:1120,y:1360},{x:1380,y:1360},{x:1460,y:1360},
        {x:740,y:880,side:'west'},{x:740,y:1000,side:'west'},{x:740,y:1120,side:'west'},
        {x:1800,y:880,side:'east'},{x:1800,y:1000,side:'east'},{x:1800,y:1120,side:'east'},
      ],
      queueBoard:{x:1100,y:1400},
      showdown:true,
      maxPlayers:10,
      minPlayers:2,
      prize:2000,
    },
  },

  // ── MAIN LOBBY — brutalist, decentered, accessible ────────────
  LOBBY: {
    x:80, y:1440, w:2960, h:540,
    SPAWN_AREA: { x:1505, y:1734, w:110, h:80 },
    // Vehicle parking station — organized, symmetric, right of start
    PARKING: { x:2140, y:1620, w:300, h:110, bays:2 },
    GUIDE_NPC:  { x:1340, y:1620 },
    SHOP_NPC:   { x:1450, y:1620 },
    SQUAD_NPC:  { x:1560, y:1620 },
    JOB_NPC:    { x:1670, y:1620 },
    PROFILE_NPC:{ x:1780, y:1620 },
    COINS_NPC:{ x:1660, y:1620 },
    GUNS_NPC:{ x:1880, y:1620 },
    // Ambient decorative NPCs — idle civilians filling empty space (purely visual, no interaction)
    AMBIENT_NPCS: [
      // Below the spar row, in the open band (y:680-1440)
      {x:900,  y:980,  color:'#8a8a92', name:''},
      {x:1240, y:1060, color:'#9a8a7a', name:''},
      {x:1880, y:1000, color:'#7a8a9a', name:''},
      {x:2240, y:1080, color:'#8a7a8a', name:''},
      // Near the casino / trade room (west)
      {x:480,  y:1300, color:'#9a9a8a', name:''},
      // Near the sky lounge (east-central)
      {x:2520, y:1320, color:'#8a9a9a', name:''},
      // Near the water race (far east)
      {x:3340, y:1620, color:'#7a9a8a', name:''},
      {x:3360, y:1820, color:'#9a8a8a', name:''},
    ],
    // Trade NPCs moved into TRADE_ROOM
    BAR_COUNTER: { x:0, y:0, w:0, h:0 }, // removed — replaced by CENTERPIECE
    CENTERPIECE: null, // removed
    BAR_STOOLS: [],
    BOOTHS: [],
    TABLES: [],
    TRADE_TABLES: [],
    WINDOWS: [], // removed (blue rods going across the top)
    NEON_SIGNS: [],   // removed — statues carry their own name plaques now
    NO_SMOKING_SIGNS: [],
    // Center plaza simplified — single brutalist monolith, NO holo cube
    KIOSKS: [],       // removed clutter
    BILLBOARDS: [],   // removed clutter
    PLAZA_BENCHES: [], // removed — lounge is now inside the safehouse
    PILLARS: [],       // removed clutter
    PK_OPENING: {x:860, y:1976, w:200, h:14},
    SAFE_ZONE: {x:1200, y:1470, w:720, h:460}, // the safehouse interior is the safe bubble
    SAFE_SEATS: [],    // removed — replaced by couches inside the safehouse
    PK_OPENING_2: {x:2060, y:1976, w:200, h:14},
    ESCALATORS: [], // removed (these were the blue rods going across above the chessboard)
    ESCALATOR: null, // legacy ref removed
    CHESS_TABLE: {x:2710, y:1260, w:120, h:120, casino:true}, // Sky Lounge — left half
    CHESS_SEATS: [{x:2686, y:1320}, {x:2854, y:1320}],
    CHESS_TABLE_SPAWN: null,
    CHESS_SEATS_SPAWN: [],
    // Glowing ATMs — decorative
    ATMS: [],         // removed clutter (inside the safehouse)
    // Spawn holograms — rotating glowing figures around spawn
    HOLOGRAMS: [], // removed (blue egg-looking glowing things)
    // Big chess sign pointing east toward Sky Lounge
    TOUR_NPC: { x:1460, y:1720, name:'Kade', radius:80 },
    // LED guide-strips on lobby floor — directional wayfinding (user kept these)
    PATH_STRIPS: [],  // removed — the revolving door + statues guide the eye now
    CHESS_ARROW: null,   // stale chess-lounge sign removed (chess moved to casino)
    // Glowing floor lamps — removed (off-brand yellow "egg" glows scattered through the map)
    FLOOR_LAMPS: [],
    PLANTERS: [], // removed (blue rod lamps)
    SHOP_DISPLAY: null, // removed (random weapon rack)
    MEGACITY: null, // removed (buildings looked slapped on)
    TRADE_OPENING: {x:180, y:1440, w:80, h:14}, // opening in north wall of lobby → trade room

    // ─── OPERATOR LOUNGE — full reset. Enclosed, mirror-symmetric about x=1560. One revolving
    //     door (south), a panoramic window set into the north wall, an ELITE EXHIBITION duel as
    //     the centerpiece, suited-statue stations lining the side walls, twin leaderboards by
    //     the door. Walls added in Worldgen + client _getWalls.
    SAFEHOUSE: {x:1200, y:1470, w:720, h:460},   // interior x[1212,1908] y[1482,1918], axis 1560
    REVOLVING_DOOR: {x:1494, y:1918, w:132, h:24, cx:1560, cy:1918, r:60},
    // Panoramic window set INTO the north wall (glass pane with sill + interior reveal).
    CITY_WINDOW: {x:1240, y:1476, w:640, h:46},   // spans nearly the full north wall
    // Elite EXHIBITION cage — two top operators duel here forever, behind glass, centre-north
    // directly in front of the window. Fully enclosed (its own walls); nobody enters.
    EXHIBITION: {
      x:1476, y:1532, w:168, h:150,           // cage rect (centred on 1560)
      a:{x:1512, y:1606}, b:{x:1608, y:1606},  // the two duellists' posts
      resetDelay: 2.2,                          // seconds after a KO before the next round
      // Two top operators in kit nobody else can get. They showcase the newest guns.
      duellists: [
        {name:'VESPER',  gear:'gilded_visor',   weapon:'mirage', body:'agent_m', head:'sharp_m',
          profile:{body:'#141018', accent:'#e6c25a', head:'#e8c8a0', hair:'#1a1620'}},   // gold
        {name:'KOROVA',  gear:'obsidian_crown', weapon:'cryo' ,  body:'agent_m', head:'sharp_m',
          profile:{body:'#101418', accent:'#7ad0ff', head:'#d8b48c', hair:'#0e1016'}},   // ice
      ],
    },
    LEADERBOARDS: [],   // removed per design
    // Two spectator benches flanking the cage (watching the duel) — symmetric.
    BENCHES: [
      {x:1316, y:1596, w:20, h:64, watcher:'#8a8f98'},
      {x:1804, y:1596, w:20, h:64, watcher:'#9a8a7a'},
    ],
    // Function statues — suited operators on plinths, named for the job. 4 per side wall,
    // evenly spaced, mirror-paired. role → panel wired client-side.
    STATIONS: [
      {x:1272, y:1572, gear:'agent_shades', name:'INSTRUCTOR',   role:'tour'},
      {x:1272, y:1668, gear:'nvg',          name:'ARMORER',      role:'shop',     caption:'buy hats and gear here!'},
      {x:1272, y:1764, gear:'half_cap',     name:'TAILOR',       role:'wardrobe', caption:'come here to get dressed'},
      {x:1272, y:1858, gear:'operator',     name:'QUARTERMASTER',role:'supply'},
      {x:1848, y:1572, gear:'comms',        name:'HANDLER',      role:'contracts'},
      {x:1848, y:1668, gear:'cyber_visor',  name:'GUNSMITH',     role:'arsenal'},
      {x:1848, y:1764, gear:'shemagh',      name:'COMMS',        role:'squad'},
      {x:1848, y:1858, gear:'agent_shades', name:'REGISTRAR',    role:'register', caption:'hey! sign up here to save your progress'},
    ],
  },

  // ── TRADE ROOM — 4 tables, west of lobby ──────────────────────
  // ── TRADE + CASINO HALL — enlarged, intentional layout: a slot bank along the north
  //    wall, a proper casino pit (roulette + blackjack felt) mid-room, and the trade
  //    tables clustered by the entry. West of the lobby. ────────────────────────────────
  TRADE_ROOM: {
    x:80, y:1048, w:440, h:392,
    floor:{x:108,y:1108,w:384,h:304},
    cityWindow:{x:100, y:1051, w:400, h:34, seed:11, feature:'billboard'},
    SPAWN: {x:220, y:1418},
    entry:{x:180, y:1432, w:80, h:14},
    // Trade tables — clustered near the entry (south band)
    TABLES: [
      {x:150, y:1330, w:56, h:44},
      {x:240, y:1330, w:56, h:44},
      {x:330, y:1330, w:56, h:44},
    ],
    TRADE_NPCS: [
      {x:178, y:1312},{x:268, y:1312},{x:358, y:1312},
    ],
    SAFE: true,
    neon:{x:300, y:1070, text:'■ TRADE · CASINO ■', color:'#e03a30', size:14},
    // Slot bank — a clean row against the north wall
    SLOTS: [
      {x:150, y:1132}, {x:215, y:1132}, {x:280, y:1132},
      {x:345, y:1132}, {x:410, y:1132}, {x:470, y:1132},
    ],
    // Casino pit — a recessed felt floor holding the wheel + a real blackjack table.
    CASINO: {
      PIT: {x:120, y:1172, w:384, h:122},
      ROULETTE: {x:196, y:1233, r:50},
      CARD_TABLE: {x:300, y:1196, w:170, h:84},
      SIGN: {x:300, y:1162, text:'♠ THE HOUSE ♠'},
    },
  },

  // ── UPPER LOUNGE ──────────────────────────────────────────────
  UPPER_LOUNGE: {
    x:2620, y:1080, w:680, h:440,           // expanded + spacious; centre axis x = 2960
    cityWindow:{x:2650, y:1084, w:620, h:44, seed:3, feature:'airship'},   // bigger, like the start window
    SPAWN: {x:2960, y:1490},
    // Symmetric games hall — chess board on the left, pool table on the right (mirrored about 2960).
    TABLES: [
      {x:2648,y:1444,w:38,h:26},{x:3234,y:1444,w:38,h:26},
    ],
    // Spectator lounge chairs — symmetric, along the lower half, clear of both tables.
    LOUNGE_SEATS: [
      {x:2748,y:1452},{x:2864,y:1452},{x:3056,y:1452},{x:3172,y:1452},
    ],
    WINDOWS: [],
    WEAPON_RACKS: [],
    NEON_SIGNS: [],
    ESCALATOR_OPENING: {x:2920, y:1512, w:80, h:14},
    SAFE: true,
    // Mirrored vertical neon on each side wall.
    CHESS_SIGN: {x:2632, y:1300, text:'CHESS', vertical:true},
    POOL_SIGN:  {x:3288, y:1300, text:'POOL',  vertical:true},
    LOUNGE_PROPS: [
      {kind:'coffee', x:2662, y:1444},
      {kind:'ashtray',x:3246, y:1444},
    ],
    // 8-BALL POOL — the table geometry lives in POOL below; this is where it renders.
    POOL_TABLE: {x:3040, y:1260, w:220, h:120},
  },

  // ── 8-BALL POOL — server-simulated, synced to spectators. Local table coords 0..W,0..H;
  //    rendered into UPPER_LOUNGE.POOL_TABLE. ──
  POOL: {
    W: 220, H: 120,           // play-surface local size (matches POOL_TABLE w/h)
    cushion: 9,               // rail inset
    ballR: 4.4,
    pocketR: 8.5,
    friction: 0.988,          // per-physics-step velocity retention
    stopV: 4,                 // below this speed a ball is parked
    maxPower: 1000,           // cue-ball launch speed at full pull
    ante: 100,                // vault-coin stake per player in a human-vs-human game
    shotClock: 60,            // seconds to take your shot before forfeiting
    seats: [{x:3022, y:1320}, {x:3278, y:1320}], // stand posts L/R of the table (world)
  },

  // ── PK ZONE — brutalist subway underground ────────────────────
  PK: {
    x:440, y:2000, w:2240, h:560,
    floor:{x:468,y:2028,w:2184,h:504},
    subway:true,
    spawns:[
      {x:580,y:2080},{x:2540,y:2080},{x:580,y:2260},{x:2540,y:2260},
      {x:1020,y:2120},{x:2100,y:2120},{x:1020,y:2360},{x:2100,y:2360},
      {x:1560,y:2200},{x:1340,y:2120},{x:1780,y:2280},
    ],
    entry:{x:860, y:1988, w:200, h:14},
    entry2:{x:2060, y:1988, w:200, h:14},
    vaultEntry:{x:1520, y:2548, w:80, h:14},
    vaultWarp:{x:540, y:2070, w:60, h:60}, // warp pad upper-left → vault
    respawn:3,
    neon:{x:1560,y:2030,text:'⊟ UNDERGROUND ⊟',color:'#e03a30',size:14},
    covers:[
      // Northern half — DECLUTTERED: two short barricades far apart, open sightlines.
      {x:640,y:2090,w:26,h:130},{x:2454,y:2090,w:26,h:130},   // outer flank bunkers only
      {x:1000,y:2140,w:110,h:16},{x:2050,y:2140,w:110,h:16},  // short, wide-spaced barricades
      // ── southern half keeps the fight structure ──
      {x:1140,y:2300,w:200,h:16},{x:1780,y:2300,w:200,h:16},
      // inner crate clusters guarding the vault mouth
      {x:1240,y:2420,w:56,h:56},{x:1824,y:2420,w:56,h:56},
      // ribs stepping down toward the tower
      {x:1380,y:2300,w:16,h:120},{x:1724,y:2300,w:16,h:120},
      // corner cover by the entrances
      {x:500,y:2250,w:48,h:52},{x:2572,y:2250,w:48,h:52},
      {x:640,y:2330,w:26,h:150},{x:2454,y:2330,w:26,h:150},
    ],
    TRACKS: [
      {x:468, y:2155, w:2184, h:14},
      {x:468, y:2295, w:2184, h:14},
    ],
    STATION_SIGNS: [
      {x:720, y:2030, text:'⊟ STATION 7'},
      {x:1560, y:2030, text:'⊟ CENTRAL'},
      {x:2420, y:2030, text:'⊟ EAST'},
    ],
  },

  VAULT_ZONE: {
    x:440, y:2580, w:2240, h:560,
    floor:{x:468,y:2608,w:2184,h:504},
    spawns:[
      {x:580,y:2680},{x:2540,y:2680},{x:580,y:3020},{x:2540,y:3020},
      {x:1020,y:2680},{x:2100,y:2680},{x:1020,y:3020},{x:2100,y:3020},
    ],
    entry:{x:1520, y:2568, w:80, h:14},
    vault:{x:1500, y:2510, w:120, h:120},
    vaultMaxHP: 3000,
    vaultRegenDelay: 10,
    vaultRegenRate: 2,
    respawn: 4,
    neon:{x:1320,y:2600,text:'■ VAULT ■',color:'#e0e0e0',size:18},
    covers:[
      // Southern approach — mirror of the PK spine, feeding UP into the vault (1560,2570)
      // inner ring flanking the tower (must still expose to breach)
      {x:1380,y:2620,w:16,h:130},{x:1724,y:2620,w:16,h:130},
      // crate clusters guarding the southern mouth
      {x:1240,y:2660,w:56,h:56},{x:1824,y:2660,w:56,h:56},
      // approach barricades
      {x:1140,y:2820,w:200,h:16},{x:1780,y:2820,w:200,h:16},
      {x:900,y:3000,w:240,h:16},{x:1980,y:3000,w:240,h:16},
      // central strongpoint, directly south of the vault
      {x:1500,y:2920,w:120,h:44},
      // outer flank bunkers
      {x:640,y:2660,w:26,h:150},{x:2454,y:2660,w:26,h:150},
      {x:640,y:2910,w:26,h:150},{x:2454,y:2910,w:26,h:150},
      // corners
      {x:500,y:2830,w:48,h:52},{x:2572,y:2830,w:48,h:52},
    ],
  },

  // WATER RACE — removed
  WATER_RACE: null,


  // Overhead lamp posts — cast warm pools onto the tile. Dark space, lit by fixtures.
  LAMPS: [
    // lobby
    {x:600,y:1560},{x:1100,y:1560},{x:2020,y:1560},{x:2500,y:1560},
    {x:600,y:1900},{x:1100,y:1900},{x:2020,y:1900},{x:2500,y:1900},
    // PK approach
    {x:760,y:2100},{x:1560,y:2060},{x:2360,y:2100},
    {x:760,y:2440},{x:2360,y:2440},
    // vault chamber — brightest, ringing the tower
    {x:1360,y:2440},{x:1760,y:2440},{x:1360,y:2700},{x:1760,y:2700},
    {x:760,y:2760},{x:2360,y:2760},{x:1560,y:3020},
  ],
  // ── EASTER EGG: the President walks the PK zone. Kill him and the Agency comes for you. ──
  POTUS: {
    name: 'THE PRESIDENT',
    hp: 260,
    spawnChance: 1.0,         // he always comes back
    respawn: 70,              // seconds before he reappears
  },
  AGENTS: {
    count: 4,
    hp: 150,
    name: 'AGENT',
    dropAltitude: 520,        // how far off-screen the ship starts
    dropTime: 2.2,            // seconds for the ship to arrive
    despawnAfter: 75,         // if they can't find you, they leave
    hunt: true,
  },
  // Kill all four agents and a second car arrives: GRIFFITH, the Agency's cleaner.
  // Immaculate white suit only he has access to. Siphon in hand, shoulder turret live.
  GRIFFITH: {
    name: 'GRIFFITH',
    hp: 420,
    weapon: 'siphon',
    dropTime: 2.4,
    despawnAfter: 110,
    bounty: 1500,             // coins for putting him down
  },
  // GRIFFITH's counter: a rival cleaner from a competing outfit. While Griffith is on the
  // board there's a chance a second car drops "THE COUNTER" — he hunts Griffith directly
  // (an enemy-of-my-enemy). If you help put Griffith down while the Counter is active you
  // still get the suit; if the Counter finishes Griffith, he leaves without a trophy.
  COUNTER: {
    name: 'Cas',
    hp: 360,
    weapon: 'rail',          // charged rail vs Griffith's siphon
    dropTime: 2.2,
    despawnAfter: 90,
    spawnChance: 0.5,        // rolled once, a few seconds after Griffith arrives
    spawnDelay: 4.0,
    bounty: 900,             // if a player drops the Counter instead
  },

  PERIMETER:{x:80, y:80, w:4060, h:3160},

  // Feature flags — toggle to re-enable dormant systems
  FEATURE: {
    DISABLE_DASH: true,
    DISABLE_JET:  true,
  },
  BOUNTY: {
    // Killstreak in combat zones → wanted status with escalating bounty
    THRESHOLDS: [
      {streak:5,  amount:100},
      {streak:8,  amount:250},
      {streak:12, amount:500},
      {streak:20, amount:1000},
    ],
  },
  QUESTS: {
    DAILY: [
      {id:'spar_wins',    name:'Win 3 spars',          target:3,  reward:200, type:'spar_win'},
      {id:'pk_kills',     name:'Score 50 PK kills',    target:50, reward:150, type:'pk_kill'},
      {id:'killzone',     name:'Score 10 KZ kills',    target:10, reward:120, type:'kz_kill'},
      {id:'showdown',     name:'Place top 3 Showdown', target:1,  reward:300, type:'showdown_top3'},
      {id:'streak5',      name:'Reach 5-kill streak',  target:1,  reward:200, type:'streak5'},
    ],
    DAILY_COUNT: 3,  // 3 random ones rotate per day
  },
  BETTING: {
    AMOUNTS: [50, 100, 250, 500],
    HOUSE_CUT: 0.05, // 5% house edge on payouts
  },
  PLAYER: {
    speed: 190, radius: 13, maxHP: 160,
    accelTime: 0.13, // 0.13s ramp from 0 to full speed (movement weight)
    dashSpeed: 520, dashDuration: 0.13, dashCooldown: 1.2, dashInv: 0.10,
  },

  WEAPONS: {
    // ── CORE KIT ── every weapon has a clear role. High fire-rate = low dmg or slow
    // (dodgeable) bullets. High dmg = slow fire (telegraphed). No OP spam.
    pistol:  {id:'pistol', name:'Sidearm', damage:22, fireRate:3.6, bulletSpeed:430, spread:0.035, magazine:14, reloadTime:1.0, pellets:1, color:'#d8d8d8', reloadSlow:0.92, type:'ranged', bulletStyle:'standard'},
    sidearm2:{id:'sidearm2', name:'Sidearm II', damage:30, fireRate:3.0, bulletSpeed:470, spread:0.028, magazine:9, reloadTime:1.15, pellets:1, color:'#e03a30', reloadSlow:0.9, type:'ranged', bulletStyle:'sidearm2'},
    breacher:{id:'breacher',name:'Breacher', damage:14, fireRate:1.5, bulletSpeed:430, spread:0.20, magazine:5, reloadTime:2.2, pellets:5, color:'#e0503a', reloadSlow:0.85, type:'ranged', bulletStyle:'breach'},
    laser:   {id:'laser',  name:'Laser',   damage:20, fireRate:9,   bulletSpeed:430, spread:0,     magazine:24, reloadTime:1.8, pellets:1, color:'#8a1425', reloadSlow:0.90, type:'ranged', bulletStyle:'laser'},
    sniper:  {id:'sniper', name:'Peter Thiel', damage:105, fireRate:1.35, bulletSpeed:1500, spread:0.003, magazine:6,  reloadTime:2.2, pellets:1, color:'#a0f0ff', reloadSlow:0.78, type:'ranged', bulletStyle:'sharp'},
    // ZUCKERBERG — the antithesis of Peter Thiel. Where Thiel is one slow, precise, lethal
    // round, Zuckerberg is an overwhelming firehose: tiny damage, absurd rate, huge magazine,
    // wide spread. It harvests targets by volume instead of picking them off.
    zuckerberg:{id:'zuckerberg', name:'Zuckerberg', damage:12, fireRate:10, bulletSpeed:430, spread:0.105, magazine:48, reloadTime:3.1, pellets:1, color:'#3a86e0', reloadSlow:0.66, type:'ranged', bulletStyle:'zuck'},
    // MINE — heavy contact rounds: solid direct damage + they detonate ON IMPACT (splash).
    mine:    {id:'mine', name:'Mine', damage:30, fireRate:2.2, bulletSpeed:430, spread:0.02, magazine:6, reloadTime:2.2, pellets:1, color:'#e0d040', reloadSlow:0.86, type:'ranged', bulletStyle:'mine', explosive:true, splashRadius:70, splashDamage:48},
    // RAIL — hold fire to spin the coils up (charge), then it unloads at a HIGH sustained rate.
    rail:    {id:'rail', name:'Rail', damage:24, fireRate:9, bulletSpeed:430, spread:0.014, magazine:28, reloadTime:2.4, pellets:1, color:'#a0e0ff', reloadSlow:0.78, type:'ranged', bulletStyle:'rail', charge:0.8},
    // JAMMER — every 3rd hit forces the victim's weapon into an immediate reload.
    jammer:  {id:'jammer', name:'Jammer', damage:26, fireRate:3.6, bulletSpeed:430, spread:0.03, magazine:12, reloadTime:2.0, pellets:1, color:'#ff60c0', reloadSlow:0.9, type:'ranged', bulletStyle:'jammer', jam:{every:3}},
    ricochet:{id:'ricochet', name:'Ricochet', damage:52, fireRate:2.7, bulletSpeed:430, spread:0.01, magazine:8, reloadTime:2.0, pellets:1, color:'#3ad6c0', reloadSlow:0.85, type:'ranged', bulletStyle:'ricochet', bounces:1},
    vampire: {id:'vampire', name:'Vampire', damage:52, fireRate:2.7, bulletSpeed:430, spread:0.01, magazine:8, reloadTime:2.0, pellets:1, color:'#b028b0', reloadSlow:0.85, type:'ranged', bulletStyle:'vampire', lifesteal:0.3},
    aegis:   {id:'aegis', name:'Aegis', damage:58, fireRate:3.2, bulletSpeed:430, spread:0.008, magazine:10, reloadTime:1.8, pellets:1, color:'#9a40e8', reloadSlow:0.92, type:'ranged', bulletStyle:'aegis', shield:true, shieldEvery:3},
    cryo:    {id:'cryo', name:'Cryo', damage:38, fireRate:2.6, bulletSpeed:430, spread:0.02, magazine:8, reloadTime:1.9, pellets:1, color:'#8cd8ff', reloadSlow:0.88, type:'ranged', bulletStyle:'cryo', slow:{factor:0.55, duration:1.4}},
    // Scrambler — briefly inverts the victim's movement input (they run the wrong way).
    scrambler:{id:'scrambler', name:'Scrambler', damage:40, fireRate:2.8, bulletSpeed:430, spread:0.02, magazine:8, reloadTime:2.0, pellets:1, color:'#c060ff', reloadSlow:0.88, type:'ranged', bulletStyle:'scrambler', scramble:1.1},
    // Magnet — rounds curve gently toward the nearest enemy (assist, never auto-aim).
    magnet:  {id:'magnet', name:'Magnet', damage:44, fireRate:2.9, bulletSpeed:430, spread:0.05, magazine:9, reloadTime:2.0, pellets:1, color:'#40e0a0', reloadSlow:0.88, type:'ranged', bulletStyle:'magnet', homing:{strength:285, radius:210}},
    // Turret — landing hits charges a shoulder turret that fires on its own for a while.
    // SENTINEL — a solid mid-tier rifle in your hands, PLUS an always-on shoulder turret that
    // independently tracks and fires at whoever you're fighting. The hand gun is deliberately
    // "one ok gun" so the combined output lands strong-but-fair, not oppressive.
    turret:  {id:'turret', name:'Sentinel', damage:34, fireRate:3.0, bulletSpeed:430, spread:0.035, magazine:10, reloadTime:2.1, pellets:1, color:'#ff9040', reloadSlow:0.9, type:'ranged', bulletStyle:'turret', turret:{alwaysOn:true, rate:2.4, damage:20, range:330, spread:0.05, warmup:0.35, linger:3.0}},
    // SIPHON — the Sentinel chassis running a Leech barrel. The hand gun is a weakened Leech
    // (still steals ammo on hit, so you rarely reload) paired with the same always-on shoulder
    // turret. Sustained pressure rather than burst: it never stops shooting.
    siphon:  {id:'siphon', name:'Siphon', damage:17, fireRate:5.4, bulletSpeed:430, spread:0.055, magazine:14, reloadTime:2.5, pellets:1, color:'#7ae05a', reloadSlow:0.9, type:'ranged', bulletStyle:'siphon', ammoSteal:1, turret:{alwaysOn:true, rate:2.4, damage:20, range:330, spread:0.05, warmup:0.35, linger:3.0}},
    // MIRAGE — Siphon's sister chassis. Same always-on shoulder emitter, but the barrel throws
    // shimmering rounds that WEAVE (heat-haze serpentine) and DRAIN life on hit instead of ammo.
    // Sustain by leeching HP rather than never reloading — a slippery, hard-to-read pressure gun.
    mirage:  {id:'mirage', name:'Mirage', damage:17, fireRate:4.5, bulletSpeed:430, spread:0.035, magazine:16, reloadTime:2.4, pellets:1, color:'#b48cff', reloadSlow:0.9, type:'ranged', bulletStyle:'mirage', lifesteal:0.15, pathStyle:'wave', pathAmp:3.5, pathFreq:9},
    // (up to +55%), and it bleeds back off when you stop connecting. Stay on your target and
    // you become impossible to pin; miss and you're just a fast peashooter.
    // ── UNIQUE IDENTITY GUNS — distinct stats + mechanics, not ricochet clones ──
    // Havoc: glass cannon — the lower your HP, the harder you hit (up to +120%).
    havoc:   {id:'havoc', name:'Havoc', damage:42, fireRate:2.1, bulletSpeed:430, spread:0.02, magazine:5, reloadTime:2.4, pellets:1, color:'#ff7a1a', reloadSlow:0.8, type:'ranged', bulletStyle:'havoc', lowHpBonus:1.2},
    nade:    {id:'nade', name:'Launcher', damage:25, fireRate:0.9, bulletSpeed:430, spread:0.02, magazine:3, reloadTime:2.6, pellets:1, color:'#e07030', reloadSlow:0.80, type:'ranged', bulletStyle:'nade', explosive:true, splashRadius:95, splashDamage:95, selfDamage:true},
    nade2:   {id:'nade2', name:'Cluster', damage:20, fireRate:0.9, bulletSpeed:430, spread:0.03, magazine:2, reloadTime:2.7, pellets:1, color:'#40b0e0', reloadSlow:0.80, type:'ranged', bulletStyle:'nade2', explosive:true, splashRadius:95, splashDamage:72, cluster:true},
    // Only melee.
    nunchaku:{id:'nunchaku',name:'Nunchaku',damage:80,fireRate:3.0,range:34, spread:0, magazine:0, reloadTime:0, pellets:0, color:'#d8d8d8', reloadSlow:1.0, type:'melee'},
    saber:   {id:'saber',   name:'Dual Saber',damage:80,fireRate:2.6,range:42, spread:0, magazine:0, reloadTime:0, pellets:0, color:'#e03030', reloadSlow:1.0, type:'melee', deflect:true},
    cue:     {id:'cue',     name:'Pool Cue',  damage:40,fireRate:2.0,range:40, spread:0, magazine:0, reloadTime:0, pellets:0, color:'#c8a860', reloadSlow:1.0, type:'melee'},
    // ── SPECIAL GUNS (Spar Shop, coins) — sidegrades, owned-gated, not in default menu ──
    vector:  {id:'vector', name:'Vector', shop:true, damage:12, fireRate:10, bulletSpeed:430, spread:0.07, magazine:30, reloadTime:1.5, pellets:1, color:'#e0e0e8', reloadSlow:0.90, type:'ranged', bulletStyle:'tracer'},
    phantom: {id:'phantom',name:'Phantom',shop:true, damage:46, fireRate:1.3, bulletSpeed:430, spread:0.01, magazine:7,  reloadTime:1.9, pellets:1, color:'#9a9aa8', reloadSlow:0.84, type:'ranged', bulletStyle:'sharp'},
  },
  WEAPON_ORDER:['pistol','sidearm2','breacher','laser','sniper','zuckerberg','mine','rail','jammer','ricochet','vampire','aegis','cryo','scrambler','magnet','turret','siphon','mirage','havoc','nade','nade2','nunchaku','saber','cue'],
  SHOP_GUNS:['vector','phantom'], // owned-gated; appended to the menu only when purchased

  JETPACK: {
    speedMul: 1.75,
    fuelMax: 1.0,
    drainPerSec: 0.10,   // 10s of full flight
    rechargePerSec: 0.07,  // ~14s to refill
    minActivate: 0.15,   // need at least 15% to start
  },

  // Player progression — XP accrues from combat; rank is derived from total XP.
  RANKS: [
    {name:'Rookie',   xp:0,    color:'#8a8f98'},
    {name:'Fighter',  xp:250,  color:'#7ac0e0'},
    {name:'Veteran',  xp:750,  color:'#7ae0a0'},
    {name:'Elite',    xp:1800, color:'#e0c060'},
    {name:'Master',   xp:4000, color:'#e08040'},
    {name:'Legend',   xp:9000, color:'#e03a30'},
    {name:'Mythic',   xp:20000,color:'#c060e0'},
  ],
  XP_AWARDS: { KILL:25, PK_KILL:30, SPAR_WIN:60, SHOWDOWN_WIN:150, VAULT_BREACH:200 },

  BULLET_RADIUS: 4,
  BULLET_LIFETIME: 2.4,
  MATCH_TIMER: 90,
  COUNTDOWN: 0,
  HPBAR_VISIBLE_DURATION: 1.8,

  VEHICLE: {
    speed: 360, radius: 18, ttlMin: 15,
    // Two personal hover-craft, centred in a 2-bay charging deck (PARKING x:2140 w:300).
    spawn:[
      {x:2215,y:1675},{x:2365,y:1675},
    ],
  },
  // Personal hover-quad (press T) — stainless angular one-seater, Cybertruck DNA.
  HOVER: { speedMult: 1.95 },

  // Ambient combat bots: killzone prowlers (incl. Showdown perimeter + vault approach),
  // PK-zone bots, and vault defenders.
  // Fixed ambient-bot layout (user-specified): one far-left and one far-right of the start
  // area, and one in each corner of the PK zone. Each bot leashes to its home anchor so the
  // arrangement holds instead of the whole group clumping.
  BOT_LAYOUT: {
    LOBBY: [
      {x:520,  y:1670, name:'far-left of start'},
      {x:2620, y:1670, name:'far-right of start'},
    ],
    PK: [
      {x:640,  y:2110, name:'PK top-left'},
      {x:2480, y:2110, name:'PK top-right'},
      {x:580,  y:3040, name:'vault bottom-left'},
      {x:2540, y:3040, name:'vault bottom-right'},
    ],
  },
  // Ambient bots patrol their area and are PEACEFUL until you engage them (shoot/hit them).
  // Once provoked they fight the attacker for AGGRO_SEC, then stand down and resume patrol.
  WANDER_BOTS: { KILLZONE_COUNT: 3, PK_COUNT: 3, VAULT_COUNT: 1,
    AGGRO_SEC: 8,          // how long a provoked bot stays hostile toward its attacker
    RESPAWN_MIN: 18, RESPAWN_MAX: 26,  // sensible downtime — a kill clears the area for a while
    PATROL_SPEED: 0.34,    // fraction of player speed while strolling
  },

  ECONOMY: {
    STARTING_COINS: 500,
    SPAR_WIN: 500,
    SHOWDOWN_WIN: 2000,
    PK_KILL: 100,
    KILLZONE_KILL: 50,
    VAULT_KILL: 100,
    VAULT_DAMAGE_REWARD_PER_HP: 0.5,
    SQUAD_CREATE_COST: 200,
    VAULT_OWN_COIN_PER_MIN: 1,
    JOB_DRINK_REWARD: 25,
    JOB_FAIL_PENALTY: 5,
    JOB_SHIFT_DURATION: 60,
    JOB_COOLDOWN: 30,
  },

  // ── SPAR SHOP — coins (earned from spar wins) buy hats + special guns ──
  SHOP_ITEMS: {
    // Hats / headwear (cosmetic → equip into the gear slot). On-brand drip.
    hat_sheisty:  {id:'hat_sheisty',  type:'hat', gear:'sheisty',     name:'Sheisty',        price:1400, tab:'hats'},
    hat_openshiesty:{id:'hat_openshiesty', type:'hat', gear:'open_shiesty', name:'Open Shiesty', price:1400, tab:'hats'},
    hat_techspecs: {id:'hat_techspecs', type:'hat', gear:'tech_specs', name:'Tech Specs + Comms', price:1700, tab:'hats'},
    hat_avantcap:  {id:'hat_avantcap',  type:'hat', gear:'avant_cap',  name:'Avant Cap',           price:1800, tab:'hats'},
    // ── New drop: tactical / street / eerie ──
    hat_hood:     {id:'hat_hood',     type:'hat', gear:'hood',        name:'Tactical Hood',  price:1700, tab:'hats'},
    hat_gasmask:  {id:'hat_gasmask',  type:'hat', gear:'gasmask',     name:'Gas Mask',       price:2000, tab:'hats'},
    hat_nvg:      {id:'hat_nvg',      type:'hat', gear:'nvg',         name:'NVG Helmet',     price:2600, tab:'hats'},
    hat_shemagh:  {id:'hat_shemagh',  type:'hat', gear:'shemagh',     name:'Shemagh',        price:1800, tab:'hats'},
    hat_widebrim: {id:'hat_widebrim', type:'hat', gear:'wide_brim',   name:'Wide-Brim Hat',  price:1900, tab:'hats'},
    hat_cybervisor:{id:'hat_cybervisor',type:'hat',gear:'cyber_visor',name:'Cyber Visor',    price:2400, tab:'hats'},
    hat_halo:     {id:'hat_halo',     type:'hat', gear:'broken_halo', name:'Broken Halo',    price:6000, tab:'hats'},
    hat_welder:   {id:'hat_welder',   type:'hat', gear:'welder',       name:'Welding Mask',   price:2100, tab:'hats'},
    hat_welderg:  {id:'hat_welderg',  type:'hat', gear:'welder_graf',  name:'Welder · Graffiti',price:3200, tab:'hats'},
    hat_monoeye:  {id:'hat_monoeye',  type:'hat', gear:'mono_eye',     name:'Mono Eye Visor', price:2300, tab:'hats'},
    hat_blindfold:{id:'hat_blindfold',type:'hat', gear:'blindfold',    name:'Blindfold',      price:900,  tab:'hats'},
    hat_tacberet: {id:'hat_tacberet', type:'hat', gear:'tac_beret',    name:'Tactical Beret', price:1300, tab:'hats'},
    hat_halfcap:  {id:'hat_halfcap',  type:'hat', gear:'half_cap',     name:'Half Mask + Cap',price:1900, tab:'hats'},
    hat_agent:    {id:'hat_agent',    type:'hat', gear:'agent_shades', name:'Agency Shades',  price:2400, tab:'hats'},
    // ── Comms drop: headsets, wires, antennas — operator drip ──
    hat_comms:    {id:'hat_comms',    type:'hat', gear:'comms',        name:'Comms Headset',  price:1600, tab:'hats'},
    hat_earwire:  {id:'hat_earwire',  type:'hat', gear:'ear_wire',     name:'Earpiece + Wire',price:1300, tab:'hats'},
    hat_operator: {id:'hat_operator', type:'hat', gear:'operator',     name:'Operator Cap',   price:2000, tab:'hats'},
    hat_throat:   {id:'hat_throat',   type:'hat', gear:'throat_mic',   name:'Throat Mic',     price:1500, tab:'hats'},
    // Special guns (sidegrades, not upgrades — unlocked with coins, selectable once owned)
    gun_vector: {id:'gun_vector', type:'gun', weapon:'vector', name:'Vector',  price:3000, tab:'guns'},
    gun_phantom:{id:'gun_phantom',type:'gun', weapon:'phantom',name:'Phantom', price:5000, tab:'guns'},
  },
  SHOP_TABS: [
    {id:'hats', name:'HATS'},
    {id:'guns', name:'SPECIAL GUNS'},
  ],
  // Accessory ladder. Win-gated items unlock by spar wins; shop items unlock via purchase.
  GEAR_LADDER: [
    {id:'none',    label:'NONE'},
    {id:'beanie',  label:'BEANIE',   wins:250},
    {id:'visor',   label:'VISOR',    wins:1000},
    {id:'skimask', label:'SKI MASK', wins:2500},
    {id:'bandana', label:'BANDANA',  wins:5000},
    {id:'sheisty', label:'SHEISTY',  shopItem:'hat_sheisty'},
    {id:'open_shiesty',label:'SHIESTY · OPEN',shopItem:'hat_openshiesty'},
    {id:'tech_specs',  label:'TECH SPECS · COMMS',shopItem:'hat_techspecs'},
    {id:'avant_cap',   label:'AVANT CAP',shopItem:'hat_avantcap'},
    {id:'hood',        label:'TACTICAL HOOD',shopItem:'hat_hood'},
    {id:'gasmask',     label:'GAS MASK',    shopItem:'hat_gasmask'},
    {id:'nvg',         label:'NVG HELMET',  shopItem:'hat_nvg'},
    {id:'shemagh',     label:'SHEMAGH',     shopItem:'hat_shemagh'},
    {id:'wide_brim',   label:'WIDE-BRIM',   shopItem:'hat_widebrim'},
    {id:'cyber_visor', label:'CYBER VISOR', shopItem:'hat_cybervisor'},
    {id:'broken_halo', label:'BROKEN HALO', shopItem:'hat_halo'},
    {id:'welder',      label:'WELDING MASK', shopItem:'hat_welder'},
    {id:'welder_graf', label:'WELDER · GRAFFITI', shopItem:'hat_welderg'},
    {id:'mono_eye',    label:'MONO EYE VISOR', shopItem:'hat_monoeye'},
    {id:'blindfold',   label:'BLINDFOLD',    shopItem:'hat_blindfold'},
    {id:'tac_beret',   label:'TACTICAL BERET',shopItem:'hat_tacberet'},
    {id:'half_cap',    label:'HALF MASK + CAP',shopItem:'hat_halfcap'},
    {id:'agent_shades',label:'AGENCY SHADES',shopItem:'hat_agent'},
    {id:'comms',       label:'COMMS HEADSET',shopItem:'hat_comms'},
    {id:'ear_wire',    label:'EARPIECE + WIRE',shopItem:'hat_earwire'},
    {id:'operator',    label:'OPERATOR CAP', shopItem:'hat_operator'},
    {id:'throat_mic',  label:'THROAT MIC',   shopItem:'hat_throat'},
  ],
  // Body silhouettes — build affects shoulder width, torso taper, and stance.
  BODY_TYPES: [
    {id:'lean_m',  label:'LEAN',            shoulder:8.0, waist:6.0, height:1.00, fem:false},
    {id:'heavy_m', label:'HEAVY',           shoulder:9.6, waist:7.4, height:1.04, fem:false},
    {id:'cloak_m', label:'AVANT CLOAK',     shoulder:8.6, waist:6.4, height:1.03, fem:false, cloak:true},
    {id:'agent_m', label:'AGENCY SUIT',     shoulder:8.2, waist:6.2, height:1.02, fem:false, suit:true},    // GRIFFITH's immaculate suit — locked: only the Agency's cleaner ever wears this.
    {id:'griffith_m', label:'IMMACULATE SUIT', shoulder:8.3, waist:6.1, height:1.03, fem:false, suit:true, locked:true},
  ],
  // Head silhouettes — jaw width and chin shape.
  HEAD_TYPES: [
    {id:'sharp_m', label:'SHARP · MASC', width:4.5, jaw:4.0, chin:6.6, soft:0},
    {id:'broad_m', label:'BROAD · MASC', width:5.1, jaw:4.6, chin:6.2, soft:0},
    {id:'sharp_f', label:'SHARP · FEM',  width:4.0, jaw:3.2, chin:6.8, soft:0.40, fem:true},
    {id:'soft_f',  label:'SOFT · FEM',   width:4.15, jaw:3.4, chin:6.5, soft:0.70, fem:true},
  ],
  EQUIP_SLOTS: ['gear'],

  // Standalone Spar Shop building — top-right, beside the Grand spar (symmetric facade).
  SPAR_SHOP: { x:3560, y:240, w:300, h:320, door:{x:3680, y:540, w:60} },

  // Gun Range — practice firing + hat preview, just below the Spar Shop.
  GUN_RANGE: null,
  _GUN_RANGE_DISABLED: {
    x:3500, y:640, w:400, h:300,
    // shootable static targets (stationary dummies, no rewards)
    targets:[ {x:3860,y:710}, {x:3860,y:790}, {x:3860,y:870} ],
    // reward displays — the ACTUAL character (true to size) wearing each unlockable piece
    mannequins:[
      {x:3560,y:730,gear:'nvg'},   {x:3680,y:730,gear:'sheisty'},    {x:3800,y:730,gear:'cap_front'},
      {x:3560,y:872,gear:'cap_side'}, {x:3680,y:872,gear:'beanie_red'}, {x:3800,y:872,gear:'visor'},
    ],
  },

  // Hourly PK Arena event — top squad by kills wins a coin prize for each member.
  PK_EVENT: { intervalMin:60, durationMin:5, prize:2500, warmupSec:20 },

  // Wager 1v1 (Best of 3) — both fighters stake the ante; winner takes the pot.
  WAGER: { ante:500 },

  // Geometric escalator — clean charcoal/red moving stair from start up to the spar row.
  ESCALATOR2: null, // removed — the transit line replaces it

  // ── VAULTZONE TRANSIT — a fast branded maglev looping the map on pillars. Two trains circle
  //    the stations forever; board at a stop, ride inside the car, exit at any station.
  // ── CONSUMABLES — bought at vending machines with vault coins, used from the J inventory ──
  CONSUMABLES: {
    oi_ocha:     { name:'Ocha',  jp:'お茶',   price:150, heal:0.35 },
    ocha_strong: { name:'Ocha+', jp:'濃い茶', price:250, heal:0.30, speed:0.10, speedDur:60 },
    ammo:        { name:'Ammo',  jp:'弾',     price:100, dormant:true },
  },
  VENDING: [
    { x:1690, y:1850 },   // safehouse / start lounge — the only dispenser for now
  ],

  TRAIN: {
    speed: 1150,          // px/sec — fast
    dwell: 3.2,           // seconds stopped at each station
    boardR: 82,
    // The route is an ordered loop of nodes. `stop:1` nodes are boardable stations; the others
    // are pass-through bends that path the elevated rail AROUND the lounge, safehouse, etc.
    route: [
      { name:'North-West', x:560,  y:560,  stop:1 },
      { name:'Spar Shop',  x:2160, y:560,  stop:1 },
      { x:3780, y:560 },
      { name:'Sky Lounge', x:3780, y:1300, stop:1 },
      { name:'Cas',        x:3780, y:2720, stop:1 },
      { x:3780, y:3080 },
      { x:360,  y:3080 },
      { x:360,  y:1958 },
      { name:'Start',      x:1560, y:1958, stop:1 },
      { x:360,  y:1958 },
      { name:'Showdown',   x:600,  y:1520, stop:1 },
    ],
  },

  SQUAD: { MAX_MEMBERS: 10, VAULT_HOLD_HOURS_FOR_HAT: 300 },

  DIFFICULTY: {
    easy:  {name:'Rookie', reaction:0.28,aimError:0.20,speed:0.78,dodgeChance:0.012,aggression:0.26},
    medium:{name:'Veteran',reaction:0.15,aimError:0.10,speed:0.92,dodgeChance:0.026,aggression:0.40},
    hard:  {name:'Elite',  reaction:0.07,aimError:0.035,speed:1.02,dodgeChance:0.045,aggression:0.62},
  },

  BODY_COLORS:['#26262c','#3a3a44','#4a3a3a','#0e0e10','#8a8a92'],
  ACCENT_COLORS:['#e03a30','#d8d8d8','#8a8f98','#f0f0f4','#141418'],
  HEAD_COLORS:['#e8c8a0','#c08858','#6b4226'],
  // Hair tint options (covers the anime cuts too: white for Gojo/Kaneki, browns for Eren).
  HAIR_COLORS:['#141418','#3a2818','#ececf2','#c8b088','#7a2a20'],
  // Lapel = the body accent stripe. Only gray or black.
  LAPEL_COLORS:['#8a8a90','#141418'],
  // Selectable hairstyles — all built off the original crop, sized to fit each head.
  HAIR_STYLES:[
    {id:'crop',     label:'CROP'},
    {id:'taper',    label:'TAPER'},
    {id:'sweep',    label:'SWEEP'},
    {id:'tousled',  label:'TOUSLED'},
    {id:'bob',      label:'BOB'},
    {id:'ponytail', label:'PONYTAIL'},
  ],

  EMOTES:[
    {key:'gg',text:'GG'},{key:'ez',text:'too easy.'},{key:'lets',text:"let's go!"},
    {key:'hi',text:'sup'},{key:'wow',text:'wow.'},{key:'2step',text:'*2-steps*',dance:true},
  ],

  NAME_BANK:['Cipher','Vex','Kade','Rune','Nox','Lyra','Zael','Sable','Omen','Flick','Dusk','Juno','Axe','Wren','Slate','Nova','Croft','Pixel','Echo','Blaze','Ghost','Riot','Vapor','Onyx','Quill','Talon','Mirage','Drift','Cobra','Saint'],

  GUIDE_LINES:[
    "Welcome to The Vault.",
    "Spars: Wager (BO3, stake ⌬), Classic Rect,",
    "2v2 (team arena), Showdown (FFA), Grand (320HP).",
    "Walk to a spar's queue pad — F to enter.",
    "Sit on spec seats around a spar to watch.",
    "North-center → TRADE ROOM (4 tables, gift coins).",
    "South openings → PK (subway killzone).",
    "PK → Vault (squad combat, 3000HP vault).",
    "East escalator → Sky Lounge.",
    "1-8 keys = pick weapon. Includes laser + rod gun.",
    "E mounts/dismounts vehicles. Reload + fire mounted.",
  ],

  ANTICHEAT: {
    MAX_INPUTS_PER_SEC: 120,
    MAX_CHAT_PER_SEC: 2,
    MAX_DM_PER_SEC: 4,
    MAX_ACTION_PER_SEC: 8,
    MAX_POS_DIVERGENCE: 80,
  },
};

// Derive rank tier + progress from total XP (used by server + client).
SHARED.rankFor = function(xp) {
  xp = xp || 0;
  const R = SHARED.RANKS;
  let idx = 0;
  for (let i = 0; i < R.length; i++) if (xp >= R[i].xp) idx = i;
  const cur = R[idx], next = R[idx + 1] || null;
  const into = xp - cur.xp;
  const span = next ? (next.xp - cur.xp) : 1;
  return { level: idx + 1, name: cur.name, color: cur.color, xp, next, progress: next ? Math.min(1, into / span) : 1 };
};

if (typeof module !== 'undefined') module.exports = SHARED;
