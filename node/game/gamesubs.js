const { broadcastPacket } = require('../lib/xor-socket');
const { XOR } = require('../lib/constants');
const { DEBUG } = require('../lib/log');
const { getChannel, users, roomSockets } = require('./state');
const { sendRoomUpdateToLobby, findFreeSlot } = require('./rooms');
const { startRoundTimer, checkWinCondition, endRound, scoreboardValues } = require('./roundtimer');
const { getMap } = require('./maps');
const { initExplosiveMatch } = require('./explosive');
const { broadcastSystemMessage } = require('./chat');
const { getItem, codeById, DEFAULT_ITEMS } = require('./items');
const { ownsItem } = require('./inventory');
const { markSpawn, fallDamaged, strike, isTainted } = require('./anticheat');
const { record } = require('./record');
const { handleVoteKick, VOTE_KICK } = require('./votekick');
const V = require('./vehicles');

const GAME_PACKET = 0x7530;
const SCOREBOARD = 0x7550;
// Dead code in the reference; the autostart countdown below uses it for the client's "Game starts in N" lines.
const GAME_COUNTDOWN = 0x7531;

// Game/Enums/Mode.cs - only the three modes actually implemented here.
const EXPLOSIVE_MODE = 0;
const FFA_MODE = 1;
const TDM_MODE = 2;
const CONQUEST_MODE = 3; // client 22 sends it in MODE_UPDATE (live capture); the rules are not implemented yet

// Modes/TeamDeathMatch.cs's Constants.TDMTickets, indexed by room.setting.
const TDM_TICKETS = [30, 50, 100, 150, 200, 300];

// GameConfig.MaxTeamDifference's compiled-in default (Game/GameConfig.cs) -
// how unbalanced the two teams may be for a team-based mode to start. FFA
// has no teams so it's exempt (matches Start.cs's `Room.Mode == Free_For_All`
// escape hatch).
const MAX_TEAM_DIFFERENCE = 1;

// GameSubs ids, ported from Game/Enums/GameSubs.cs - the numbers that live
// inside a GamePacket, not top-level packet ids.
const SUB = {
  START: 1,
  START_REPLY: 4,
  CONFIRM_SPAWN: 100,
  MAP_UPDATE: 51,
  MODE_UPDATE: 52,
  CHANGE_ROUNDS: 53,
  CHANGE_KILLS: 55,
  READY: 50,
  SIDE_UPDATE: 56,
  USER_LIMIT: 58,
  AUTO_START: 62,
  PING_LIMIT: 59,
  SPAWN: 150,
  FLAG: 156,
  GET_MISSION: 402,
  START_MISSION: 403,
  PLAYER_DAMAGE: 103,
  PLAYER_DEATH: 152,
  HEAL: 101,
  ENVIRONMENT_DAMAGE: 500,
  ARTILLERY: 159,
  PLACE_ITEM: 400,
  USE_ITEM: 401,
  CONFIRM_DEATH: 154,
  BACK_TO_LOBBY: 9,
  AMMO_RECHARGE: 105,
  WEAPON_SWITCH: 155,
  SUICIDE: 157,
  ROUND_END_CONFIRM: 7,
  REPAIR: 102,
  OBJECT_DAMAGE: 104,
  VEHICLE_SPAWN: 151,
  OBJECT_DESTROY: 153,
  ENTER_VEHICLE: 200,
  CHANGE_SEAT: 201,
  LEAVE_VEHICLE: 202,
};

// A payload shorter than the highest index a handler writes would otherwise
// leave holes that serialize as the literal string "undefined" on the wire -
// pad with zeros instead of trusting the client sent enough fields.
function padded(payload, minLen) {
  const out = [...payload];
  while (out.length < minLen) out.push(0);
  return out;
}

// Ported from Game/Handlers/Game/Lobby/ToggleReady.cs. Reference disconnects
// the master for trying this (it's meant to be un-clickable client-side for
// them) - we just ignore it instead, less harsh for our own test client.
function handleReady(room, player, payload) {
  if (player.slot === room.master) return null;
  player.ready = !player.ready;
  const out = [...payload];
  out[2] = player.ready ? 1 : 0;
  return { payload: out, checkAutoStart: true };
}

// Ported from Game/Handlers/Game/Lobby/ChangeSide.cs + Room.SwitchSide.
// Each team owns half the room's slot numbers (team 0: low half, team 1:
// high half) - switching teams isn't just a flag flip, it moves the player
// to the first free slot in the *other* half, and reassigns Master if that
// slot was theirs. Skips the 200ms spam-guard from the reference.
function handleSideUpdate(room, player, payload) {
  if (room.isClanWar > 0) return null; // Room.SwitchSide: !isClanWar guards free team-swap
  const targetTeam = Number(payload[2]);
  if (!(targetTeam === 0 || targetTeam === 1) || targetTeam === player.team) return null;

  const newSlot = findFreeSlot(room, targetTeam, player);
  if (newSlot === null) return null; // target team full

  if (player.slot === room.master) room.master = newSlot;
  player.slot = newSlot;
  player.team = targetTeam;

  const out = [...payload];
  out[2] = player.team;
  out[3] = player.slot; // the *new* slot - the header still carries the old one
  out[4] = room.master;
  return { payload: out, checkAutoStart: true };
}

// Same "can this room start a match right now" check Start.cs gates on:
// everyone ready, at least 2 players, teams balanced within
// MAX_TEAM_DIFFERENCE for team-based modes (a room where every player sits
// on the same team, e.g. Explosive/TDM, is exactly what this blocks - FFA
// has no teams and is exempt). Shared by the manual Start handler and the
// autostart trigger below.
function canStart(room) {
  const players = [...room.players.values()];
  if (!players.every((p) => p.ready) || players.length < 2) return false;
  if (room.mode !== FFA_MODE) {
    const team0 = players.filter((p) => p.team === 0).length;
    const team1 = players.filter((p) => p.team === 1).length;
    if (Math.abs(team0 - team1) > MAX_TEAM_DIFFERENCE) return false;
  }
  return true;
}

// The state mutation that actually begins a match, shared by the manual
// Start handler and the autostart trigger - ported from Room.Start()/
// TeamDeathMatch.Initilize. Doesn't actually load a map (no MapManager yet)
// - just flips the room to Playing so the client moves on.
function beginMatch(room, db) {
  const players = [...room.players.values()];
  // Fresh round: clear last round's health/kills/deaths (Player.Reset/RoundStart).
  for (const p of players) {
    p.health = 1000;
    p.alive = true;
    p.kills = 0;
    p.deaths = 0;
    p.inLobby = false;
  }
  room.spawnPoint = undefined;
  room.groundItems = new Map();
  for (const v of room.vehicles?.values() || []) clearTimeout(v.respawnTimer);
  room.vehicles = V.createRoomVehicles(room.map);
  for (const p of players) p.vehicle = null;
  for (const p of players) p.itemsPlanted = 0;

  // Room.Start()'s flags: the map's flag count and its two team spawn flags (map_data), logged; no capture logic yet.
  const map = getMap(room.map);
  if (map) {
    room.flags = new Array(map.flagCount).fill(-1);
    room.flags[map.spawnFlags[0]] = 0;
    room.flags[map.spawnFlags[1]] = 1;
    console.log(
      `Room ${room.id}: map ${room.map} (${map.name}), ${map.flagCount} flags, spawn flags [${map.spawnFlags.join(', ')}]`
    );
  }
  // TeamDeathMatch.Initilize's ticket pools - one per team, both start full.
  // Not meaningful for other modes, but harmless to set regardless.
  const pool = room.mode === CONQUEST_MODE ? 999 : (TDM_TICKETS[room.setting] ?? 30);
  room.tickets = [pool, pool];
  room.slow = [0, 0];
  room.state = 2; // Playing
  startRoundTimer(room, db);
  // After startRoundTimer, which stamps a generic downTick that Explosive replaces with its per-round time.
  if (room.mode === EXPLOSIVE_MODE) initExplosiveMatch(room);
}

// Ported from Game/Handlers/Game/Lobby/Start.cs. Skips the AccessLevel/
// AllowStartAlone override.
function handleStart(room, player, payload, u, db) {
  if (player.slot !== room.master || room.state !== 1) return null;
  if (!room.forceStart && !canStart(room)) return null; // forceStart: a GM unlocked it (gm.js /start)
  room.forceStart = false;
  beginMatch(room, db);
  const out = [...payload];
  out[2] = room.map;
  return { newType: SUB.START_REPLY, payload: out, updateLobby: true };
}

// Not in either C# reference (both only store the flag). The client's GameCountDown handler (FUN_005f2790) only prints:
// "Game starts in 20 seconds" at 20, a reminder every 5 s, "Starting the game N !" each tick; it never starts anything.
// The server starts the match at 0 with the same START_REPLY a real Start gets. Its header type must be 1 (room):
// the client routes type 2 to the in-match handler, which is why earlier attempts with type 2 left a "ghost" match.
const AUTOSTART_COUNTDOWN_SECONDS = 20;

// Re-checks canStart() every tick: un-readying, unbalancing the teams or the room emptying cancels the countdown.
function tryAutoStart(room, db) {
  if (room.autoStartCountdown) return; // already counting down
  if (!room.autoStart || room.state !== 1 || !canStart(room)) return;

  const countdown = (seconds) => broadcastPacket(roomSockets(room), XOR.external, GAME_COUNTDOWN, [seconds]);
  let remaining = AUTOSTART_COUNTDOWN_SECONDS;
  countdown(remaining);
  room.autoStartCountdown = setInterval(() => {
    const ok = room.autoStart && room.state === 1 && canStart(room);
    if (ok && --remaining > 0) return countdown(remaining);
    clearInterval(room.autoStartCountdown);
    room.autoStartCountdown = null;
    if (room.state !== 1) return; // started by hand meanwhile
    countdown(0);
    if (!ok) return broadcastSystemMessage(room, 'Auto start cancelled.');
    beginMatch(room, db);
    // Same fields as the reply to a real Start (captured): [1, master, room, type 1, START_REPLY, 1, 0, map, 0 x 7].
    broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, room.master, room.id, 1, SUB.START_REPLY, 1, 0, room.map, 0, 0, 0, 0, 0, 0, 0]);
    sendRoomUpdateToLobby(room, true);
  }, 1000);
}

// Ported from Handlers/Game/Lobby/ToggleAutostart.cs (GameSubs.Autostart=62,
// WarRock-Chapter-1-Server - the only one of the two references where this
// toggle actually works; WarRock-ToXiiC-Core registers the same opcode but
// its handler never touches the field). Host-only, only while Waiting, flips
// room.autoStart and echoes the new state in payload[2]. checkAutoStart
// covers turning it on when the room already meets the start conditions.
function handleAutoStart(room, player, payload) {
  if (player.slot !== room.master || room.state !== 1) return null;
  room.autoStart = !room.autoStart;
  const out = padded(payload, 3);
  out[2] = room.autoStart ? 1 : 0; // switching it off cancels a running countdown at its next tick
  return { payload: out, updateLobby: true, checkAutoStart: true };
}

// Ported from Game/Handlers/Game/{ChangeMap,ChangeSubMode,ChangePinglimit}.cs.
// All three are the same shape: master-only, room still Waiting, apply
// payload[2] to one room field, echo it back as the ack. Real map/mode
// rotation validity (does this map exist for this mode?) isn't checked -
// this just records whatever the client's own UI already validated.
function settingHandler(field) {
  return (room, player, payload) => {
    if (player.slot !== room.master || room.state !== 1) return null;
    room[field] = Number(payload[2]);
    return { payload, updateLobby: true };
  };
}

// Lobby/ChangeMode.cs, but the client sends the mode in payload[0], not payload[2] as the reference reads (live capture).
function handleModeUpdate(room, player, payload) {
  if (player.slot !== room.master || room.state !== 1) return null;
  const mode = Number(payload[2]); // client 22: payload[0] is always 1, the chosen mode is at [2] (live: Explosive sent [1,0,0], FFA [1,0,1])
  if (![EXPLOSIVE_MODE, FFA_MODE, TDM_MODE, CONQUEST_MODE].includes(mode)) return null;
  // Clan wars are team modes only: in FFA clanmates shoot each other and those kills still counted for the clan.
  if (room.isClanWar > 0 && mode === FFA_MODE) return null;
  room.mode = mode;
  return { payload, updateLobby: true };
}

// Ported from Handlers/Game/Lobby/ToggleUserlimit.cs: host-only, only while
// Waiting, flips Room.UserLimit and echoes the new state back in payload[2].
// Unlike settingHandler above, this doesn't read the value from the client -
// it's a toggle the server owns, not a value the client sets.
function handleUserLimit(room, player, payload) {
  if (player.slot !== room.master || room.state !== 1) return null;
  room.userLimit = !room.userLimit;
  const out = padded(payload, 3);
  out[2] = room.userLimit ? 1 : 0;
  return { payload: out, updateLobby: true };
}

// Late-loader snapshot. Client 22 drops any game packet that reaches it before its map has loaded (a slow loader, a phone
// under Winlator, live), so whatever happened meanwhile is replayed to it alone once it asks for the state (402), 300 ms
// after the StartMission reply. Every piece of match state a newcomer must see gets ONE entry here: (room, asker) ->
// [[senderSlot, sub, ...payload]] - the packets that would have told it. A new feature or mode adds its entry, nothing else.
const SNAPSHOT = [
  // players already in: their last Spawn (carries the class)
  (room, me) => alive(room, me).map((p) => [p.slot, SUB.SPAWN, ...p.lastSpawnPayload]),
  // flags already taken (not the two spawn anchors)
  (room, me) => (room.flags || []).flatMap((st, i) =>
    st === startFlag(room, i) ? [] : [[me.slot, SUB.FLAG, 0, 0, i, st, -1, i, 0, 0, 0, 0]]),
  // players already in a vehicle: the seat (the bike showed no rider)
  (room, me) => alive(room, me).flatMap((p) => {
    const v = p.vehicle && room.vehicles?.get(p.vehicle.id);
    return v ? [[p.slot, SUB.ENTER_VEHICLE, 0, 0, v.id, v.seats[p.vehicle.seat].id, v.health, v.maxHealth, ...v.seats[p.vehicle.seat].ammo]] : [];
  }),
];
// a spawn flag starts as its team's, every other flag neutral
const startFlag = (room, i) => getMap(room.map)?.spawnFlags.indexOf(i) ?? -1;
const alive = (room, me) => [...room.players.values()].filter((p) => p !== me && p.alive && p.lastSpawnPayload);

function sendSnapshot(room, player) {
  const sock = users.get(player.sessionId)?.socket;
  if (!sock) return;
  const packets = SNAPSHOT.flatMap((f) => f(room, player));
  if (!packets.length) return;
  setTimeout(() => {
    for (const [slot, sub, ...fields] of packets) broadcastPacket([sock], XOR.external, GAME_PACKET, [1, slot, room.id, 2, sub, ...fields]);
  }, 300);
}

// Ported from Game/Handlers/Game/Ingame/Setup.cs. The reference's own
// comments read "Set(2, 3); // ?" - these four values are magic constants
// nobody fully documented even in the original, so they're copied as-is
// rather than guessed at. Reply goes only to the asker (selfTarget), not
// broadcast - matches the reference. Skips starting a Room.Process() tick
// loop (round timers, win conditions) - out of scope until real combat is.
function handleGetMission(room, player, payload) {
  if (room.state !== 2) return null;
  const out = padded(payload, 6);
  out[2] = 3;
  out[3] = 500;
  out[4] = 0;
  out[5] = 1;
  sendSnapshot(room, player);
  return { newType: SUB.START_MISSION, payload: out, selfTarget: true };
}

// FreeForAll.cs SpawnSlot(): a round-robin over 20 spawn points per room, reset each round (room.spawnPoint), so FFA
// players do not all appear on one spot. Other modes return 0 like the reference: in TDM the client picks the point
// itself, no value sent here changes it (docs/protocol/match.md, Spawn).
function nextSpawnSlot(room) {
  if (room.mode !== FFA_MODE) return 0;
  room.spawnPoint = room.spawnPoint === undefined ? 0 : (room.spawnPoint + 1) % 20;
  return room.spawnPoint;
}


// Ported from Game/Handlers/Game/Ingame/Spawn.cs. Skips any alive/dead/
// CanSpawn state beyond what handlePlayerDamage already tracks - always
// allows (re)spawning while the room is Playing.
function handleSpawn(room, player, payload) {
  if (room.state !== 2) return null;
  clearAutoRespawn(player); // the client made it here on its own, no need for the safety net
  player.health = 1000; // covers first spawn and every respawn after a death - Entities/Player.cs's Health=1000, not 100 (confirmed in both references, not Explosive-specific)
  player.alive = true;
  player.vehicle = null;
  player.itemsPlanted = 0;
  // Spawn.cs's GetByte(3): the class the client just spawned as (Engineer=0,
  // Medic=1, Sniper=2, Assault=3, Heavy=4). Only used for the room roster's
  // class field for now - a player who joins mid-match otherwise shows as
  // Engineer to everyone until they spawn once.
  player.class = Number(payload[3]) || 0;
  record({ e: 'spawn', slot: player.slot });
  const spawned = users.get(player.sessionId);
  if (spawned) markSpawn(spawned);
  const out = padded(payload, 10);
  const slot = nextSpawnSlot(room);
  out[7] = slot;
  out[8] = slot;
  out[9] = slot;
  player.lastSpawnPayload = out; // see scheduleAutoRespawn - the client's own payload carries context (team/class?) we can't reconstruct from scratch
  return { payload: out };
}

// Ported from Game/Handlers/Game/Ingame/ConfirmSpawn.cs - a fire-and-forget
// ack from the client once it's finished spawning in; the reference never
// sets respond=true for it either, so no reply is expected.
function handleConfirmSpawn() {
  return null;
}

// GameMode.cs OnDamage/DamagePlayer: item_target_info.power x the hitbox multiplier (damage_multipliers table).
// No distance field in the payload, so the nearest falloff tier is used: PERSONAL_FALLOFF lists the weapons where it
// is not 100% (docs/protocol/match.md, Damage).
const PERSONAL_FALLOFF = {
  DJ01: 0.75, DJ02: 0.9, DJ03: 0.75, DJ04: 0.9, DK01: 0.7, DK02: 0.9,
  DL01: 0.5, DL02: 0, DO01: 0, DO02: 0, DO03: 0, DP02: 0, DQ01: 0, DQ02: 0,
  DQ03: 0, DR01: 0, DR02: 0, DS01: 0, DS02: 0, DS03: 0, DS05: 0, DU01: 0,
  DV01: 0, DW02: 0, DW03: 0, DW04: 0, DX01: 0, DX02: 0, FA01: 0, FB01: 0.55,
  FB03: 0.9, FB04: 0.9, FC01: 0.55, FC02: 0.5, FC03: 0.5, FD01: 0.7, FI02: 0.7,
};
//
// Only the true head zone (1237) counts as a real headshot (icon/stat) -
// the reference excludes knives/rockets even on a head hit (`GameMode.cs`:
// weapon code not DA/DJ/DK), and the sniper zone (1243) does the same x1.5
// damage as a headshot without being flagged as one at all.
const HITBOX_MULTIPLIER = {
  1237: 1.5, // head/neck
  1239: 0.75, // torso/limbs
  1241: 0.33, // lower limbs
  1243: 1.5, // sniper-only bone, same multiplier as a headshot but not one
};
const FALLBACK_POWER = 25; // unknown/uncatalogued weapon code - old flat baseline
const NO_HEADSHOT_WEAPON = /^(DA|DJ|DK)/; // knives, rockets - never credited as a headshot

// The client decides what it hit and with what, so check what we can (docs/protocol/match.md, "Hit validation"):
// the weapon must be in the attacker's loadout for the class it spawned as; at most MAX_HITS_PER_SEC hits (no fire-rate
// data in the DB; fastest real gun seen ~1 hit/85 ms, shotgun pellets arrive together); a knife hit needs both players
// close, using their last 0x31 positions (skipped when either is missing or stale).
const MAX_HITS_PER_SEC = 20;
// World units. Frame positions lag what the client draws: real knife hits on a moving bot were recorded up to 860 apart
// (maps span ~20000), so this only stops a knife from across the map.
const MELEE_RANGE = 1500;
const POS_MAX_AGE_MS = 1000;

// OPK ("one position kill") cheats draw enemies where the cheater wants them and hit them there: the impact point the
// client reports (payload[14..16]) is then far from where the victim itself says it is. Real hits land on the victim,
// up to frame lag (live: 10-350 units on a fast bot); (0,0,0) = no impact point (the test bot) is skipped,
// tighten once the bot sends real ones.
const OPK_RANGE = 700; // live honest hits on a fast, collision-free bot: up to ~350

function rejectHit(player, u, weapon, victim, now = Date.now(), impact = null) {
  if (!u.equipment?.[player.class]?.includes(weapon)) return 'weapon not in loadout';
  if (isTainted(u)) return 'teleported or superjumped, hits ignored until respawn';
  const vp = users.get(victim.sessionId)?.pos;
  if (impact && (impact.x || impact.h || impact.z) && vp && now - vp.t < POS_MAX_AGE_MS) {
    const off = Math.hypot(impact.x - vp.x, impact.h - vp.h, impact.z - vp.z);
    if (DEBUG) console.log(`[anticheat] hit ${u.displayname} -> slot ${victim.slot}: impact ${Math.round(off)} units from the victim`);
    if (off > OPK_RANGE) {
      strike(u, 'opk', `hit ${Math.round(off)} units away from the victim`);
      return 'impact far from the victim';
    }
  }
  player.hitTimes = (player.hitTimes ?? []).filter((t) => now - t < 1000);
  if (player.hitTimes.length >= MAX_HITS_PER_SEC) return 'hit rate';
  player.hitTimes.push(now);
  if (weapon.startsWith('DA')) {
    const a = u.pos;
    const b = users.get(victim.sessionId)?.pos;
    const fresh = a && b && now - a.t < POS_MAX_AGE_MS && now - b.t < POS_MAX_AGE_MS;
    if (fresh && Math.hypot(a.x - b.x, a.h - b.h, a.z - b.z) > MELEE_RANGE) return 'melee out of range';
  }
  return null;
}

function handlePlayerDamage(room, player, payload, u, db) {
  const source = Number(payload[2]); // 1 = a personal weapon, 0 = a vehicle weapon or artillery
  if (room.state !== 2 || payload.length !== 23 || (source !== 1 && source !== 0)) return null;

  const targetSlot = Number(payload[3]);
  const victim = [...room.players.values()].find((p) => p.slot === targetSlot);
  if (!victim || victim === player || !victim.alive) return null;

  // Ported from CanInFlictDamageTo/isFriendlyFire: FFA ignores team entirely
  // (Attacker.Team != Victim.Team || Room.FriendlyFire || Mode == FFA). Same
  // team, non-FFA, friendlyFire off -> the hit doesn't happen at all.
  const sameTeam = player.team === victim.team;
  const friendlyFire = room.mode !== FFA_MODE && sameTeam && room.friendlyFire;
  if (room.mode !== FFA_MODE && sameTeam && !room.friendlyFire) return null;

  const weapon = String(payload[22] || '').toUpperCase();
  let damage, hsCalc = 0, headshot = false;
  if (source === 0) {
    damage = vehicleWeaponDamage(room, player, u, payload, 0);
    if (damage === null) {
      console.log(`[anticheat] hit dropped: slot ${player.slot} (${u.displayname}) -> ${victim.slot}, ${weapon}: not their vehicle weapon or artillery`);
      return null;
    }
  } else {
    const impact = { x: Number(payload[14]) || 0, h: Number(payload[15]) || 0, z: Number(payload[16]) || 0 };
    const rejected = rejectHit(player, u, weapon, victim, Date.now(), impact);
    if (rejected) {
      console.log(`[anticheat] hit dropped: slot ${player.slot} (${u.displayname}) -> ${victim.slot}, ${weapon}: ${rejected}`);
      return null;
    }
    // boneId (payload[11]) - sessionId = the reference's Hitbox enum: 1237 head, 1239 torso, 1241 lower limbs, 1243 sniper.
    hsCalc = Number(payload[11]) - u.sessionId;
    headshot = hsCalc === 1237 && !NO_HEADSHOT_WEAPON.test(weapon);
    const basePower = getItem(weapon)?.power || FALLBACK_POWER;
    const falloff = PERSONAL_FALLOFF[weapon] ?? 1;
    damage = Math.round(basePower * falloff * (HITBOX_MULTIPLIER[hsCalc] ?? 0.75));
  }

  const previousHealth = victim.health;
  victim.health = Math.max(0, victim.health - damage);
  record({ e: 'hit', from: player.slot, to: victim.slot, bone: hsCalc, weapon, dmg: damage, hs: headshot, hp: victim.health });

  const out = [...payload];
  out[4] = player.slot; // attacker slot: the kill feed names this one (real captures: slot 0 -> 0, slot 4 -> 4); never the client's word
  out[12] = victim.health;
  out[13] = previousHealth;
  // shootenPart (headshot marker) is at offset 17 for these clients, 18 only for the Nexon client (Damage.cs note).
  if (headshot) out[17] = '99.0000';

  if (victim.health > 0) return { payload: out };
  killPlayer(room, player, u, victim, db, headshot, friendlyFire);
  return { newType: SUB.PLAYER_DEATH, payload: out };
}

// A kill's bookkeeping (stats, tickets, win check); the caller sends the death packet.
function killPlayer(room, player, u, victim, db, headshot, friendlyFire) {
  victim.alive = false;

  if (friendlyFire) {
    // DamagePlayer's FF branch: no AddDeaths/AddKill/OnDeath - the attacker
    // is penalized instead (AddFakeDeath + SubtractKill), and no ticket
    // pool is touched. No win-condition check either - killing a teammate
    // can't end the round.
    player.kills = Math.max(0, player.kills - 1);
    player.deaths += 1;
    u.kills = Math.max(0, u.kills - 1);
    u.deaths += 1;
    db.query('UPDATE user_details SET deaths = deaths + 1, kills = GREATEST(0, CAST(kills AS SIGNED) - 1) WHERE id = ?', [
      player.userId,
    ]).catch((err) => console.error('PlayerDamage: failed to persist friendly-fire penalty:', err.message));
    return;
  }

  victim.deaths += 1;
  player.kills += 1;
  // RoomPlayers.cs's roster field is the ACCOUNT's lifetime kills/deaths
  // (User.Kills), not this room's match tally - mirror the same increment
  // onto the account object kept in `users` so the lobby tooltip (which
  // reads this, not `player.kills`/`player.deaths`) doesn't sit at 0 until
  // the next login re-reads the DB.
  const victimUser = users.get(victim.sessionId);
  if (victimUser) victimUser.deaths += 1;
  u.kills += 1;
  db.query('UPDATE user_details SET deaths = deaths + 1 WHERE id = ?', [victim.userId]).catch((err) =>
    console.error('PlayerDamage: failed to persist death:', err.message)
  );
  db.query('UPDATE user_details SET kills = kills + 1 WHERE id = ?', [player.userId]).catch((err) =>
    console.error('PlayerDamage: failed to persist kill:', err.message)
  );
  if (headshot) {
    db.query('UPDATE user_details SET headshots = headshots + 1 WHERE id = ?', [player.userId]).catch((err) =>
      console.error('PlayerDamage: failed to persist headshot:', err.message)
    );
  }
  // A kill drains the victim's team tickets, in every mode: ToXiiC's OnDie() does, and EndGame sends them for FFA too.
  room.tickets[victim.team] -= 1;

  // Win check right on the kill, as FreeForAll.OnDeath does: the once-a-second round timer is too late.
  if (checkWinCondition(room)) {
    endRound(room, db);
    sendRoomUpdateToLobby(room, true);
  }
}

// No ConfirmDeath handler in the reference, but the client must get the echo or it leaves the room a few seconds later.
function handleConfirmDeath(room, player, payload) {
  scheduleAutoRespawn(room, player);
  return { payload, selfTarget: true };
}

// Safety net: the client asks to respawn ~19 s after its death (live); 25 s leaves it room to do so itself.
const AUTO_RESPAWN_MS = 25000;

function clearAutoRespawn(player) {
  if (player.respawnTimer) {
    clearTimeout(player.respawnTimer);
    player.respawnTimer = null;
  }
}

function scheduleAutoRespawn(room, player) {
  clearAutoRespawn(player);
  if (room.mode === EXPLOSIVE_MODE) return; // Explosive: the dead spectate until the next round starts, no mid-round respawn
  player.respawnTimer = setTimeout(() => {
    player.respawnTimer = null;
    // Re-checked here, not just at schedule time: by the time this fires,
    // the round may have ended, the player may have left, or (the normal
    // case) they may have already respawned on their own.
    if (room.state !== 2 || player.alive || !room.players.has(player.sessionId)) return;

    player.health = 1000;
    player.alive = true;
    player.vehicle = null;
  player.vehicle = null;
    const slot = nextSpawnSlot(room);
    // The client's own last Spawn payload: fields 0-6 are not decoded, and zeros spawned team 1 at team 0's flag.
    const payload = player.lastSpawnPayload ? [...player.lastSpawnPayload] : padded([], 10);
    payload[7] = slot;
    payload[8] = slot;
    payload[9] = slot;

    const sockets = roomSockets(room);
    broadcastPacket(sockets, XOR.external, GAME_PACKET, [1, player.slot, room.id, 2, SUB.SPAWN, ...payload]);
  }, AUTO_RESPAWN_MS);
}

// Ported from Handlers/Game/Ingame/WeaponSwitch.cs - records which weapon
// the player is currently holding (payload[2], a weapon id) and echoes it
// to the room so everyone's client shows the right model in the player's
// hands. No validation against the player's actual loadout (the reference
// doesn't either - it's client-authoritative same as movement/aim).
function handleWeaponSwitch(room, player, payload) {
  if (room.state !== 2) return null;
  player.weapon = Number(payload[2]) || 0;
  return { payload };
}

// Ported from Handlers/Game/Ingame/AmmoRecharge.cs - a reload ack, no state
// to update (no per-weapon ammo counts tracked here).
function handleAmmoRecharge(room, player) {
  if (room.state !== 2 || !player.alive) return null;
  return {};
}

// Ported from Handlers/Game/Ingame/Suicide.cs. The reference disables this
// outright in FFA/Explosive rooms (Room.Mode checks). A suicide is a death
// with no killer - no kill credited to anyone and no ticket pool touched
// (TeamDeathMatch.OnPlayerSuicide is a separate hook from OnDeath), so it
// can't trigger checkWinCondition on its own.
// A death with no killer (also what lethal environment damage ends in): deaths+1, persisted.
function suicideDeath(player, u, db) {
  player.health = 0;
  player.alive = false;
  player.deaths += 1;
  u.deaths += 1;
  db.query('UPDATE user_details SET deaths = deaths + 1 WHERE id = ?', [player.userId]).catch((err) =>
    console.error('Suicide: failed to persist death:', err.message)
  );
}

// Bleeding, ported from ToXiiC Room.cs's room thread (neither client 22 nor Chapter-1 does it, live): every 10 s an alive
// player under 300 HP loses 5 (25 on channel 2) unless they own the compressed bandage CH01. The new health goes out
// silently in ROOM_HEALTH (0x7541, ToXiiC's SP_RoomInitializeUsers), client 22 layout (FUN_005f3cc0): [n, (slot, health,
// vehicle, seat) x n, vehicles, vehicle health x vehicles]. Environment damage (sub 500) also sets health but prints
// "N% damage from falling/shock/(ASSERT)" (live). Bleeding out is a Suicide with type 1 ("killed by not having heal
// treatment" in ToXiiC's SP_EntitySuicide). Called once a second by the round timer.
const ROOM_HEALTH = 0x7541;
const BLEED_BELOW = 300;
const BLEED_EVERY = 10;
function bleed(room, db) {
  let changed = false;
  for (const p of room.players.values()) {
    if (!p.alive || !(p.health > 0 && p.health < BLEED_BELOW)) { p.bleedTicks = 0; continue; }
    p.bleedTicks = (p.bleedTicks || 0) + 1;
    if (p.bleedTicks < BLEED_EVERY) continue;
    p.bleedTicks = 0;
    changed = true; // sent even to a bandaged player: the client then shows m986_6 "You are using compressed bandage."
    const u = users.get(p.sessionId);
    if (!u || ownsItem(u.inventory, 'CH01')) continue;
    const dmg = room.channel === 2 ? 25 : 5;
    if (p.health > dmg) {
      p.health -= dmg;
      continue;
    }
    suicideDeath(p, u, db);
    broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, p.slot, room.id, 2, SUB.SUICIDE, 0, 1, p.slot, 0, 0, dmg, 0, dmg, 0]);
  }
  if (changed) sendRoomHealth(room);
}

function sendRoomHealth(room) {
  const players = [...room.players.values()];
  const vehicles = [...(room.vehicles?.values() || [])].sort((a, b) => a.id - b.id);
  broadcastPacket(roomSockets(room), XOR.external, ROOM_HEALTH, [
    players.length,
    ...players.flatMap((p) => [p.slot, p.health, p.vehicle?.id ?? -1, p.vehicle?.seat ?? -1]),
    vehicles.length,
    ...vehicles.map((v) => v.health),
  ]);
}

function handleSuicide(room, player, payload, u, db) {
  if (room.state !== 2 || !player.alive || room.mode === FFA_MODE || room.mode === 0) return null;

  suicideDeath(player, u, db);
  const out = [...payload];
  out[2] = player.slot;
  out[3] = 0;
  return { payload: out };
}

// Ported from Handlers/Game/Ingame/EnvironmentDamage.cs: damage from world physics (falls, water, leaving the playable
// zone), reported by the client itself. payload[2] entity type (1 = player, 0 = vehicle), [5] damage. A lethal hit is
// broadcast as a Suicide (157) with the slot in [2], like the reference. Vehicle damage is skipped: no vehicles yet.
function handleEnvironmentDamage(room, player, payload, u, db) {
  record({ e: 'env', slot: player.slot, p: payload }); // dataset only (WR_RECORD)
  if (room.state !== 2 || !player.alive) return null;
  if (Number(payload[2]) !== 1) return vehicleEnvironmentDamage(room, player, payload, db);
  fallDamaged(u);
  const damage = Number(payload[5]);
  if (!(damage > 0)) return null;

  const driver = Number(payload[3]) === SHOCK ? runOverDriver(room, player, u) : null;
  if (driver && room.mode !== FFA_MODE && driver.team === player.team) {
    sendRoomHealth(room); // no friendly fire: the victim's own client already took the hit, put its health back
    return null;
  }
  const out = [...payload];
  out[7] = damage;
  if (player.health > damage) {
    player.health -= damage;
    out[8] = player.health;
    return { payload: out };
  }
  if (driver) return runOverKill(room, driver, player, u, db);
  suicideDeath(player, u, db);
  out[2] = player.slot;
  out[8] = 0;
  return { newType: SUB.SUICIDE, payload: out };
}

// Run over by a vehicle (live, client 22): the VICTIM's client reports its own EnvironmentDamage with [3] = 4 (shock),
// damage = 12 x the impact speed ([17]), and no attacker. The driver is found from the UDP: a vehicle sends 0x32 frames
// whose body has x/z in metres at offsets 15/23 (user.vframe); the victim's 0x31 position is in units, 20 per metre.
// The nearest vehicle within RUNOVER_RANGE of the victim, seen in the last RUNOVER_FRESH_MS, is the culprit; its driver is
// the lowest seat. Distances live: 9-22 units, 111 once at top speed.
const SHOCK = 4;
const UNITS_PER_METRE = 20;
const RUNOVER_RANGE = 400;
const RUNOVER_FRESH_MS = 1500;
function runOverDriver(room, victim, vu) {
  const now = Date.now();
  if (!vu.pos || now - vu.pos.t > RUNOVER_FRESH_MS) return null;
  let best = null;
  let bestDist = RUNOVER_RANGE;
  for (const p of room.players.values()) {
    const f = p !== victim && p.alive && p.vehicle ? users.get(p.sessionId)?.vframe : null;
    if (!f || now - f.t > RUNOVER_FRESH_MS) continue;
    const d = Math.hypot(f.x * UNITS_PER_METRE - vu.pos.x, f.z * UNITS_PER_METRE - vu.pos.z);
    if (d < bestDist) { bestDist = d; best = p; }
  }
  if (!best) return null;
  const v = room.vehicles?.get(best.vehicle.id);
  return (v && V.occupants(room, v)[0]) || best;
}

// Lethal run-over: the kill goes to the driver (kill feed with the vehicle's code), laid out like the PlayerDeath a
// vehicle weapon produces (live: [5] = 4, [7] = 7, [8] = 2 and [17] = 4.0 there; with those zero client 22 ignored the
// death and the victim kept playing). Sent here, not returned: the header slot must be the driver's.
function runOverKill(room, driver, victim, vu, db) {
  const previous = victim.health;
  victim.health = 0;
  killPlayer(room, driver, users.get(driver.sessionId) ?? { kills: 0, deaths: 0 }, victim, db, false, false);
  const death = Array(23).fill(0);
  Object.assign(death, { 1: 1, 3: victim.slot, 4: driver.slot, 5: 4, 7: 7, 8: 2, 12: 0, 13: previous, 17: '4.0000', 14: vu.pos.x.toFixed(4), 15: vu.pos.h.toFixed(4), 16: vu.pos.z.toFixed(4), 22: room.vehicles?.get(driver.vehicle.id)?.code ?? '' });
  broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, driver.slot, room.id, 2, SUB.PLAYER_DEATH, ...death]);
  return null;
}

// Ported from Handlers/Game/Ingame/PlaceItemOnGround.cs, UseItemsOnGround.cs and Artillery.cs. Positions are the
// reference's (client 22 not captured yet: the first payload of each is logged so they can be checked). The reference
// disconnects on a cheating attempt; here the request is just ignored. Ground items get a stable per-room id (the
// reference uses list indices, which shift when one is removed).
const MAX_PLANTED = 7; // per life, any mode but FFA
const ownsCode = (u, code) => DEFAULT_ITEMS.has(code) || ownsItem(u.inventory, code);
const loggedOnce = new Set();
function logFirst(name, payload) {
  if (!loggedOnce.has(name)) { loggedOnce.add(name); console.log(`[game] first ${name} payload=[${payload.join(', ')}]`); }
}

function handlePlaceItem(room, player, payload, u) {
  if (room.state !== 2 || !player.alive) return null;
  logFirst('PlaceItemOnGround', payload);
  const code = String(payload[payload.length - 1] || '').toUpperCase(); // client 22: payload[22] (the reference reads [27]); the code is the last field either way
  if (!ownsCode(u, code) || (room.mode !== FFA_MODE && (player.itemsPlanted || 0) >= MAX_PLANTED)) return null;
  player.itemsPlanted = (player.itemsPlanted || 0) + 1;
  room.groundItems ??= new Map();
  room.groundNext = (room.groundNext || 0) + 1;
  const id = room.groundNext - 1;
  room.groundItems.set(id, { code, owner: player.slot, team: player.team });
  const out = [...payload];
  out[3] = player.slot; // payload[3] = acting player's slot (decompiled FUN_00469a90 / FUN_004630d0); a client that does not set it correctly would be taken for another player
  out[4] = id;
  return { payload: out };
}

function handleUseItem(room, player, payload) {
  if (room.state !== 2 || !player.alive) return null;
  logFirst('UseItemOnGround', payload);
  const id = Number(payload[4]);
  const item = room.groundItems?.get(id);
  // The client sets a "waiting for the answer" flag when it sends a medic box / ammo box use (decompiled FUN_004b0bc0:
  // DAT_00b71b7e / 7f) and ignores further boxes until a reply arrives, so even an unknown item gets an answer (to the
  // sender only, nothing applied) or that client never uses a box again.
  if (!item) return { payload: padded(payload, 7), selfTarget: true };
  const code = String(payload[payload.length - 1] || '').toUpperCase();
  // Mines (land DU02, flash DS05) only go off for enemies: not their owner, and not teammates outside FFA (the item stays
  // where it is). The reference treats the flash mine like an ammo box, so it blinded its own planter (live).
  const mine = code === 'DU02' || code === 'DS05';
  if (mine && (item.owner === player.slot || (room.mode !== FFA_MODE && item.team === player.team))) return null;
  room.groundItems.delete(id);
  const out = padded(payload, 7);
  out[3] = player.slot; // the receiving clients apply this packet to the player in payload[3] (found live: the health of slot 0 was overwritten)
  let others;
  switch (code) {
    case 'DS05': // flash mine (the client blinds whoever is in payload[3]), ammo box
    case 'DU01':
      break;
    case 'DU02': // land mine
      player.health = player.health >= 500 ? player.health - 300 : 200;
      out[6] = player.health;
      others = [...out]; others[6] = 0; // observed live: another client lost health when the stepper's value arrived in field 6
      break;
    case 'DV01': // medic box
      player.health = Math.min(1000, player.health + 400);
      out[6] = player.health;
      others = [...out]; others[6] = 0;
      break;
    default:
      return null;
  }
  return { payload: out, othersPayload: others };
}

function handleArtillery(room, player, payload, u) {
  if (room.state !== 2 || !player.alive) return null;
  logFirst('Artillery', payload);
  if (!ownsCode(u, 'DX01')) return null;
  const out = padded(payload, 4);
  out[3] = 1;
  return { payload: out };
}

// Ported from Handlers/Game/Ingame/Heal.cs. payload[2] target slot, [3] 1 = healing tower. Amount by the healer's
// weapon: medic kits 300/450/600, HP kit 200, adrenaline tops up to 400 (else +100), tower 400. Same team only; the
// reference's assist counter is not tracked here. Items are matched by code (their numeric ids differ between patches).
// Drowning (live, client 22): with the breath bar empty the client sends one Heal (101) a second, always
// [0,0,0,0,1,...] (own slot, no tower flag, payload[4] = 1), and applies no damage itself. Real heals never carry it
// with a kit in hand. ponytail: a player holding a medic kit while drowning is read as a heal; 250 per tick (25%) was picked by the owner.
const DROWN_DAMAGE = 250;
const isDrownTick = (player, payload) =>
  Number(payload[4]) === 1 && Number(payload[2]) === player.slot && Number(payload[3]) !== 1 &&
  !(HEAL_KIT[codeById(player.weapon)] || codeById(player.weapon) === 'DS01');
function drown(room, player, u, db) {
  player.health -= DROWN_DAMAGE;
  if (player.health > 0) {
    sendRoomHealth(room);
    return null;
  }
  player.health = 0;
  suicideDeath(player, u, db);
  sendRoomHealth(room);
  broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, player.slot, room.id, 2, SUB.SUICIDE, 0, 1, player.slot, 0, 0, DROWN_DAMAGE, 0, DROWN_DAMAGE, 0]);
  return null;
}
const HEAL_KIT = { DQ01: 300, DQ02: 450, DQ03: 600, DS10: 200 };
function handleHeal(room, player, payload, u, db) {
  if (room.state !== 2 || !player.alive) return null;
  if (isDrownTick(player, payload)) return drown(room, player, u, db);
  let target = [...room.players.values()].find((p) => p.slot === Number(payload[2]));
  if (!target || target.health >= 1000 || target.team !== player.team) return null;
  if (room.mode === FFA_MODE) target = player;

  const code = codeById(player.weapon);
  let amount;
  if (Number(payload[3]) === 1) amount = 400;
  else if (code === 'DS01') amount = target.health < 400 ? 400 - target.health : 100;
  else amount = HEAL_KIT[code] ?? 0;

  target.health = Math.min(1000, target.health + amount);
  const out = [...payload];
  out[3] = target.health;
  return { payload: out };
}

// Ported from Handlers/Game/Ingame/BackToLobby.cs. The client waits for this
// echo before dismissing the end-game results screen - returning null here
// (as if it were fire-and-forget like ConfirmSpawn/ConfirmDeath) left both
// players stuck staring at the results screen even though the round had
// already ended correctly server-side. ponytail: skips the reference's
// "refresh the lobby's room/user list once *everyone* is back" step -
// endRound() already did that the moment the round ended.
function handleBackToLobby(room, player, payload) {
  if (room.state !== 1 || player.inLobby) return null;
  player.inLobby = true;
  const u = users.get(player.sessionId);
  if (u?.pendingNotice) {
    // After the echo below: the client draws chat only once it has left the results screen (live: sent before the echo, never seen).
    const { socket, pendingNotice } = u;
    u.pendingNotice = null;
    setTimeout(() => require('./chat').sendSystemWhisper(socket, pendingNotice), 1500); // lazy: chat.js requires this module's callers
  }
  return { payload, selfTarget: true };
}

// Ported from Handlers/Scoreboard.cs + Packets/Scoreboard.cs. A top-level
// packet (not a GameSub - the client sends it directly, empty, whenever the
// in-match scoreboard is opened/refreshed - e.g. holding Tab), which is why
// it lived outside handleGamePacket's dispatch and got silently dropped
// until now (real capture: `id=30032 blocks=[]` firing repeatedly while Tab
// was held, never answered). Answered only while actually in a Playing
// room, matching the reference's guard.
//
// `Assists + Points` (position 5 of each player row) was sent as 0 - live
// test showed the client rendering a negative "assist" from that. Neither
// reference actually sends a hardcoded 0 there either (old: `Assists +
// Points` combined; ToXiiC-Core: separate Points then a literal 1 for
// Assist) - ponytail: no real assist tracking here, same "points ≈ kills"
// simplification EndGame already uses.
//
// Confirmed via 3 live data points the displayed value is `-4×kills -
// 1×deaths`, computed by the client from the kills/deaths it already gets
// correctly (not from this field, which stayed 0 throughout, or
// distinguishably from Points either). Client-side UI placeholder, not
// something any packet field can turn off - kept the Points=kills value
// anyway since it's still more faithful than a bare 0, but this isn't
// server-fixable.
function handleScoreboardRequest(socket) {
  const u = socket.user;
  if (!u || u.roomId === null) return;
  const room = getChannel(u.channel).rooms.get(u.roomId);
  if (!room || room.state !== 2) return;

  const [scoreA, scoreB] = scoreboardValues(room);
  const players = [...room.players.values()];
  const fields = [1, 0, 0, scoreA, scoreB, players.length];
  for (const p of players) fields.push(p.slot, p.kills, p.deaths, p.flags || 0, p.kills + (p.flagPoints || 0), 0);
  socket.sendPacket(SCOREBOARD, fields);
}

// Ported from Handlers/Game/Ingame/RoundReady.cs - Explosive's per-round
// readiness ack (the Tab-key "get ready for the next round" ack, not the
// lobby Ready toggle). Clears the round-transition gate explosive.js's
// prepareRound() waits on (all players !roundWait). Fire-and-forget in the
// reference, no reply expected.
function handleRoundEndConfirm(room, player) {
  if (room.state !== 2) return null;
  player.roundWait = false;
  return null;
}

// --- Vehicles (UO/BG). Payload layouts: ToXiiC's G1 handlers (its block n = payload[n - 4]) and one real client-22
// EnterVehicle ([0, 0, 26, 0 x7]); the Chapter-1 reference's checks. The client drives, aims and reports hits itself.
const vehicleOf = (room, id) => room.vehicles?.get(Number(id));
const canHitTeam = (room, player, team) => team === null || team !== player.team || room.friendlyFire || room.mode === FFA_MODE;

// Damage from the seat the player sits in (payload[9]: 0 main, 1 sub weapon) or, on foot, from artillery (DX01 owners).
// payload[22] names the attacker's vehicle (Chapter-1) or the weapon itself; anything else is not trusted.
// targetKind: 0 player, 1 surface, 2 air, 3 ship.
function vehicleWeaponDamage(room, player, u, payload, targetKind) {
  const named = String(payload[22] || '').toUpperCase();
  const pv = player.vehicle && vehicleOf(room, player.vehicle.id);
  if (pv) {
    const seat = pv.seats[player.vehicle.seat];
    const code = Number(payload[9]) === 1 ? seat?.sub : seat?.main;
    const w = code && V.getWeapon(code);
    if (!w || pv.health <= 0 || (named !== pv.code && named !== code)) return null;
    return V.damageOf(w.damage, w.vs[targetKind] ?? 0, V.radiusOf(payload));
  }
  const art = V.getWeapon(named);
  if (!art || !ownsCode(u, 'DX01')) return null;
  return V.damageOf(art.damage, art.vs[targetKind] ?? 0, V.radiusOf(payload));
}

function handleEnterVehicle(room, player, payload) {
  const v = vehicleOf(room, payload[2]);
  if (room.state !== 2 || !player.alive || player.vehicle || !v || v.health <= 0) return null;
  const team = V.vehicleTeam(room, v);
  if (team !== null && team !== player.team) return null;
  const seat = v.seats.find((s) => !V.occupant(room, v, s));
  if (!seat) return null;
  seat.player = player;
  player.vehicle = { id: v.id, seat: seat.id };
  const out = padded(payload, 10);
  out[2] = v.id;
  out[3] = seat.id;
  out[4] = v.health;
  out[5] = v.maxHealth;
  [out[6], out[7], out[8], out[9]] = seat.ammo;
  return { payload: out };
}

// The client reports its ammo when it leaves a seat ([4..7]); the next one to sit there gets it back.
const keepAmmo = (seat, payload) => { seat.ammo = [4, 5, 6, 7].map((i) => Number(payload[i]) || 0); };

function handleChangeSeat(room, player, payload) {
  const v = vehicleOf(room, payload[2]);
  if (room.state !== 2 || !player.alive || !v || player.vehicle?.id !== v.id) return null;
  const from = v.seats[player.vehicle.seat];
  const to = v.seats[Number(payload[3])];
  if (!to || to === from || V.occupant(room, v, to)) return null;
  keepAmmo(from, payload);
  from.player = null;
  to.player = player;
  player.vehicle = { id: v.id, seat: to.id };
  const out = padded(payload, 9);
  out[3] = to.id;
  out[4] = from.id;
  [out[5], out[6], out[7], out[8]] = to.ammo;
  return { payload: out };
}

function handleLeaveVehicle(room, player, payload) {
  const v = vehicleOf(room, payload[2]);
  if (room.state !== 2 || !v || player.vehicle?.id !== v.id) return null;
  const seat = v.seats[player.vehicle.seat];
  keepAmmo(seat, payload);
  seat.player = null;
  player.vehicle = null;
  const out = padded(payload, 4);
  out[3] = seat.id;
  return { payload: out };
}

// Repair: spanner DR01 10%, pipe wrench DR02 15%, repair tower ([3] = 1) 20% of the vehicle's health; one every 2 s.
const REPAIR_RATE = { DR01: 0.1, DR02: 0.15 };
function handleRepair(room, player, payload) {
  const v = vehicleOf(room, payload[2]);
  if (room.state !== 2 || !player.alive || !v || v.health <= 0 || v.health >= v.maxHealth) return null;
  const team = V.vehicleTeam(room, v);
  if (team !== null && team !== player.team) return null;
  const now = Date.now();
  if (now - (player.repairAt || 0) < 2000) return null;
  const rate = Number(payload[3]) === 1 ? 0.2 : REPAIR_RATE[codeById(player.weapon)];
  if (!rate) return null;
  player.repairAt = now;
  v.health = Math.min(v.maxHealth, v.health + Math.round(v.maxHealth * rate));
  const out = padded(payload, 5);
  out[3] = v.health;
  out[4] = v.maxHealth;
  return { payload: out };
}

// ObjectDamage: [2] 1 = personal weapon / 0 = vehicle weapon or artillery, [3] vehicle id, [9] main/sub, [10]/[11]
// radius, [22] weapon. A destroyed vehicle kills whoever is inside and comes back after its spawn interval.
function handleObjectDamage(room, player, payload, u, db) {
  const v = vehicleOf(room, payload[3]);
  if (room.state !== 2 || !player.alive || payload.length !== 23 || !v || v.health <= 0) return null;
  if (!canHitTeam(room, player, V.vehicleTeam(room, v))) return null;
  const weapon = String(payload[22] || '').toUpperCase();
  let damage;
  if (Number(payload[2]) === 1) {
    if (!u.equipment?.[player.class]?.includes(weapon) || isTainted(u)) return null;
    damage = V.damageOf(getItem(weapon)?.power || 0, getItem(weapon)?.vs[v.kind] ?? 0, V.radiusOf(payload));
  } else damage = vehicleWeaponDamage(room, player, u, payload, v.kind);
  if (!damage) return null;

  const previous = v.health;
  v.health = Math.max(0, v.health - damage);
  const out = [...payload];
  out[4] = player.slot;
  out[12] = v.health;
  out[13] = previous;
  if (v.health > 0) return { payload: out };

  const sockets = roomSockets(room);
  const team = V.vehicleTeam(room, v);
  for (const victim of V.occupants(room, v)) {
    if (room.state !== 2) break;
    const ff = room.mode !== FFA_MODE && victim.team === player.team;
    const hp = victim.health;
    victim.health = 0;
    killPlayer(room, player, u, victim, db, false, ff);
    const death = [...out];
    death[2] = 1;
    death[3] = victim.slot;
    death[12] = 0;
    death[13] = hp;
    broadcastPacket(sockets, XOR.external, GAME_PACKET, [1, player.slot, room.id, 2, SUB.PLAYER_DEATH, ...death]);
  }
  if (team !== player.team) {
    db.query('UPDATE user_details SET vehicles_destroyed = vehicles_destroyed + 1 WHERE id = ?', [player.userId]).catch((err) =>
      console.error('ObjectDamage: failed to persist vehicles_destroyed:', err.message)
    );
  }
  explodeVehicle(room, v, player.slot);
  return null;
}

// ToXiiC's SP_RoomVehicleExplode / SP_RoomRespawnVehicle, without the Nexon-only field.
function explodeVehicle(room, v, bySlot) {
  broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, bySlot, room.id, 2, SUB.OBJECT_DESTROY,
    0, 1, 0, v.id, bySlot, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 'FFFF']);
  v.respawnTimer = setTimeout(() => {
    v.respawnTimer = null;
    if (room.state !== 2 || room.vehicles?.get(v.id) !== v) return;
    V.resetVehicle(v);
    broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, -1, room.id, 2, SUB.VEHICLE_SPAWN,
      0, 1, v.id, 0, 0, 0, 20, 1, 0, 0, 1200000, -1036745, 1200000, '0.0000', '0.0000', '0.0000', '0.0000', '0.0000', '0.0000', 0, 0, 'DV01']);
  }, v.spawnMs);
}

// Environment damage to a vehicle (ToXiiC WorldDamage, [2] != 1), reported by someone inside it: [4] vehicle id,
// [5]/[6] damage percent of max health (integer division, as ToXiiC), [6] = 1 sunk in water: the client repeats that
// packet every second while under water, and ToXiiC's flat 60% a packet blew a bike up in two seconds (live), so water
// is by vehicle (owner's design): ships ignore it; aircraft, tanks and trucks (hard to get out of) are destroyed at
// once, bikes and cars too; anything else (fixed guns) 5% a tick. The crew always dies
// with the vehicle: a rider kept alive stays "seated" in the client, which stops sending frames and is put back on the
// seat when the vehicle respawns (live; a server-made 202 is ignored). Classes by catalog code: EC01 bike,
// ED01-ED09 cars and truck, EE/EF/EG/EI tanks.
const WATER_PCT = 5;
const INSTANT = /^(EC01|ED0\d|E[EFGI]\d\d)$/;
function vehicleEnvironmentDamage(room, player, payload, db) {
  const v = vehicleOf(room, payload[4]);
  const per = Number(payload[6]);
  if (!v || v.health <= 0 || player.vehicle?.id !== v.id || !(per > 0)) return null;
  const sunk = per === 1;
  if (sunk && v.kind === 3) return null;
  let pct = Math.trunc(Number(payload[5]) / per);
  if (sunk) pct = v.kind === 2 || INSTANT.test(v.code) ? 100 : WATER_PCT;
  if (!(pct > 0)) return null;
  const damage = Math.ceil((v.maxHealth * pct) / 100);
  v.health = Math.max(0, v.health - damage);
  const out = padded(payload, 9);
  out[5] = damage;
  out[7] = damage;
  out[8] = v.health;
  if (v.health > 0) return { payload: out };
  for (const p of V.occupants(room, v)) {
    suicideDeath(p, users.get(p.sessionId) ?? { deaths: 0 }, db); // dies even if its session is already gone
    broadcastPacket(roomSockets(room), XOR.external, GAME_PACKET, [1, p.slot, room.id, 2, SUB.SUICIDE, 0, 1, p.slot, 0, 0, 0, 0, 0, 0]);
  }
  explodeVehicle(room, v, player.slot);
  return null;
}

// Ported from Handlers/Game/Ingame/Flag.cs (client 22 live: the client stands on a flag and sends 156 with the flag
// index at payload[2], again every ~10 s while it gets no answer). A neutral flag goes to the taker's team, an enemy
// flag goes neutral first (so taking one takes two rounds of the 10 s tick), your own is ignored. The two team spawn
// flags too, except in Conquest once the match is 5 minutes old (Chapter-1 Conquest.cs). Reply to the whole room: [2]
// flag, [3] new state (-1 neutral, 0/1 team), [4] old state, [5] flag again. A first capture of a neutral flag is worth
// 3 points (FLAG_POINTS, at most 30 flags a match, they count like kills in the end-of-match xp/money). What a flag
// does to the score is Conquest's tick (roundtimer.js); a team that loses its last flag loses the match.
const SPAWN_FLAG_LOCK_MS = 300000;
const FLAG_POINTS = 3;
const MAX_FLAGS = 30;
function handleFlag(room, player, payload, u, db) {
  const map = getMap(room.map);
  const id = Number(payload[2]);
  if (room.state !== 2 || !player.alive || !room.flags || !map || !(id >= 0 && id < room.flags.length)) return null;
  if (map.spawnFlags.includes(id) && !(room.mode === CONQUEST_MODE && room.upTick >= SPAWN_FLAG_LOCK_MS)) return null;
  const old = room.flags[id];
  if (old === player.team) return null;
  room.flags[id] = old === -1 ? player.team : -1;
  if (old === -1 && (player.flags = (player.flags || 0) + 1) <= MAX_FLAGS) player.flagPoints = (player.flagPoints || 0) + FLAG_POINTS;
  if (db && room.mode === CONQUEST_MODE && checkWinCondition(room)) {
    endRound(room, db);
    sendRoomUpdateToLobby(room, true);
  }
  const out = padded(payload, 8);
  out[2] = id;
  out[3] = room.flags[id];
  out[4] = old;
  out[5] = id;
  return { payload: out };
}

const HANDLERS = {
  [VOTE_KICK]: handleVoteKick,
  [SUB.READY]: handleReady,
  [SUB.SIDE_UPDATE]: handleSideUpdate,
  [SUB.USER_LIMIT]: handleUserLimit,
  [SUB.AUTO_START]: handleAutoStart,
  [SUB.START]: handleStart,
  [SUB.MAP_UPDATE]: settingHandler('map'),
  [SUB.MODE_UPDATE]: handleModeUpdate,
  [SUB.CHANGE_ROUNDS]: settingHandler('setting'),
  [SUB.CHANGE_KILLS]: settingHandler('setting'),
  [SUB.PING_LIMIT]: settingHandler('pingLimit'),
  [SUB.GET_MISSION]: handleGetMission,
  [SUB.SPAWN]: handleSpawn,
  [SUB.FLAG]: handleFlag,
  [SUB.CONFIRM_SPAWN]: handleConfirmSpawn,
  [SUB.PLAYER_DAMAGE]: handlePlayerDamage,
  [SUB.CONFIRM_DEATH]: handleConfirmDeath,
  [SUB.BACK_TO_LOBBY]: handleBackToLobby,
  [SUB.WEAPON_SWITCH]: handleWeaponSwitch,
  [SUB.AMMO_RECHARGE]: handleAmmoRecharge,
  [SUB.SUICIDE]: handleSuicide,
  [SUB.HEAL]: handleHeal,
  [SUB.PLACE_ITEM]: handlePlaceItem,
  [SUB.USE_ITEM]: handleUseItem,
  [SUB.ARTILLERY]: handleArtillery,
  [SUB.ENVIRONMENT_DAMAGE]: handleEnvironmentDamage,
  [SUB.ROUND_END_CONFIRM]: handleRoundEndConfirm,
  [SUB.ENTER_VEHICLE]: handleEnterVehicle,
  [SUB.CHANGE_SEAT]: handleChangeSeat,
  [SUB.LEAVE_VEHICLE]: handleLeaveVehicle,
  [SUB.REPAIR]: handleRepair,
  [SUB.OBJECT_DAMAGE]: handleObjectDamage,
};

// Ported from Game/Networking/GameDataHandler.cs' shared envelope: every
// in-room action rides inside one packet id (GamePacket), with a 4-field
// header (sender slot, room id, an unidentified passthrough field, sub-type)
// followed by a sub-type-specific payload. The reply mirrors that shape and
// is normally broadcast to the whole room, sender included.
const unhandledSeen = new Set();
function handleGamePacket(socket, pkt, db) {
  const u = socket.user;
  if (!u || u.roomId === null) return;

  const roomSlot = Number(pkt.blocks[0]);
  const roomId = Number(pkt.blocks[1]);
  const unknown = pkt.blocks[2];
  const subType = Number(pkt.blocks[3]);
  const payload = pkt.blocks.slice(4);

  const room = getChannel(u.channel).rooms.get(u.roomId);
  if (!room || room.id !== roomId) return;

  // A spectator's client asks for the mission data like a player does when its scene loads; without the reply it crashes.
  if (room.spectators?.has(u.sessionId)) {
    if (subType === SUB.GET_MISSION) {
      const m = handleGetMission(room, null, payload);
      if (m) socket.sendPacket(GAME_PACKET, [1, roomSlot, room.id, unknown, m.newType, ...m.payload]);
    }
    return;
  }

  const player = room.players.get(u.sessionId);
  if (!player || player.slot !== roomSlot) return;

  const handler = HANDLERS[subType];
  if (!handler) {
    // unrecognized/out-of-scope sub-type: ignored (Fase 4's GamePacket note), but logged once so its real format is visible
    if (!unhandledSeen.has(subType)) { unhandledSeen.add(subType); console.log(`[game] unhandled sub ${subType} payload=[${payload.join(', ')}]`); }
    return;
  }

  // The header's slot reflects who sent the packet (their slot *before* the
  // handler runs) - SideUpdate moves the player to a new slot as a side
  // effect, but that new slot only shows up in the payload, not the header.
  // Getting this backwards was the original bug: the client couldn't find
  // the row to update and rendered it blank.
  const originalSlot = player.slot;
  const result = handler(room, player, payload, u, db);
  if (!result) return;

  const fields = [1, originalSlot, room.id, unknown, result.newType ?? subType, ...(result.payload ?? payload)];
  const sockets = result.selfTarget
    ? [socket]
    : roomSockets(room);
  if (result.othersPayload) {
    // the sender gets the full reply, everyone else a variant (e.g. without the sender's health, which another client may apply to itself)
    broadcastPacket([socket], XOR.external, GAME_PACKET, fields);
    broadcastPacket(sockets.filter((x) => x !== socket), XOR.external, GAME_PACKET, [...fields.slice(0, 5), ...result.othersPayload]);
  } else {
    broadcastPacket(sockets, XOR.external, GAME_PACKET, fields);
  }

  if (result.updateLobby) sendRoomUpdateToLobby(room, true);
  if (result.checkAutoStart) tryAutoStart(room, db);
}

module.exports = { sendRoomHealth, bleed, handleGamePacket, GAME_PACKET, handleScoreboardRequest, SCOREBOARD, HANDLERS, SUB };
