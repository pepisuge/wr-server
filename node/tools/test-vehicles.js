// node tools/test-vehicles.js - vehicles without a DB: enter, change seat, gunner hit, artillery guard, destroy, respawn.
const assert = require('assert');
const V = require('../game/vehicles');
const { loadItems } = require('../game/items');
const { HANDLERS, SUB } = require('../game/gamesubs');
const { users } = require('../game/state');

const rows = {
  item_weapons: [{ id: 1, code: 'DJ01', active: 1, name: 'RPG', is_weapon: 1, power: 1200, surface: '100,100,100', air: '60,50,35', ship: '80,20,20' }],
  item_extra: [],
  vehicletypes: [{ code: 'EB01', health: 3500, spawninterval: 50, type: 1 }, { code: 'EC01', health: 2500, spawninterval: 5000, type: 1 }, { code: 'EK01', health: 3500, spawninterval: 50, type: 2 }, { code: 'EL01', health: 3500, spawninterval: 50, type: 3 }],
  vehicleseats: [
    { vehiclecode: 'EB01', seatid: 0, mainweapon: '""', secondweapon: '""', mainweaponclip: 0, mainweaponmagazine: 0, secondweaponclip: 0, secondweaponmagazine: 0 },
    { vehiclecode: 'EB01', seatid: 1, mainweapon: 'FB01', secondweapon: '""', mainweaponclip: 30000, mainweaponmagazine: 0, secondweaponclip: 0, secondweaponmagazine: 0 },
    { vehiclecode: 'EC01', seatid: 0, mainweapon: '""', secondweapon: '""', mainweaponclip: 0, mainweaponmagazine: 0, secondweaponclip: 0, secondweaponmagazine: 0 },
    { vehiclecode: 'EK01', seatid: 0, mainweapon: '""', secondweapon: '""', mainweaponclip: 0, mainweaponmagazine: 0, secondweaponclip: 0, secondweaponmagazine: 0 },
    { vehiclecode: 'EL01', seatid: 0, mainweapon: '""', secondweapon: '""', mainweaponclip: 0, mainweaponmagazine: 0, secondweaponclip: 0, secondweaponmagazine: 0 },
  ],
  vehicleweapons: [{ code: 'FB01', damage: 650, hitbox: '55,17,8,10' }],
  map_vehicles: [{ MapID: 7, VehicleMapID: 3, VehicleCode: 'EB01' }, { MapID: 7, VehicleMapID: 4, VehicleCode: 'EC01' }, { MapID: 7, VehicleMapID: 5, VehicleCode: 'EK01' }, { MapID: 7, VehicleMapID: 6, VehicleCode: 'EL01' }],
};
const db = { query: async (sql) => [rows[Object.keys(rows).find((t) => sql.includes(`FROM ${t}`))] || {}] };

(async () => {
  await loadItems(db);
  await V.loadVehicles(db);
  const mk = (slot, team, sessionId) => ({ slot, team, sessionId, alive: true, health: 1000, kills: 0, deaths: 0, class: 3, userId: slot });
  const a = mk(0, 0, 'a'), b = mk(1, 1, 'b');
  const room = { id: 1, state: 2, mode: 2, channel: 2, map: 7, players: new Map([['a', a], ['b', b]]), tickets: [30, 30] };
  room.vehicles = V.createRoomVehicles(7);
  const user = (s) => ({ sessionId: s, kills: 0, deaths: 0, inventory: new Map(), equipment: { 3: ['DJ01'] } });
  const ua = user('a'), ub = user('b');
  const run = (sub, p, payload, u) => HANDLERS[sub](room, p, payload, u, db);
  const pkt = (src, target, named) => Object.assign(Array(23).fill(0), { 2: src, 3: target, 22: named });

  let r = run(SUB.ENTER_VEHICLE, b, [0, 0, 3, 0, 0, 0, 0, 0, 0, 0], ub);
  assert.deepStrictEqual(r.payload.slice(2, 6), [3, 0, 3500, 3500]);
  assert.strictEqual(run(SUB.ENTER_VEHICLE, a, [0, 0, 3], ua), null, 'enemy team cannot board');
  r = run(SUB.CHANGE_SEAT, b, [0, 0, 3, 1, 0, 0, 0, 0], ub);
  assert.deepStrictEqual(r.payload.slice(3, 6), [1, 0, 30000]);

  // gunner (seat 1, FB01) hits a player: 650 x personal 55% = 358
  r = run(SUB.PLAYER_DAMAGE, b, pkt(0, 0, 'EB01'), ub);
  assert.strictEqual(r.payload[12], 1000 - 358);
  // on foot, no DX01: a "vehicle/artillery" hit is refused
  assert.strictEqual(run(SUB.OBJECT_DAMAGE, a, pkt(0, 3, 'FB01'), ua), null);

  // RPG on the vehicle: 1200 x surface 100%
  r = run(SUB.OBJECT_DAMAGE, a, pkt(1, 3, 'DJ01'), ua);
  assert.deepStrictEqual(r.payload.slice(12, 14), [2300, 3500]);
  r = run(SUB.OBJECT_DAMAGE, a, pkt(1, 3, 'DJ01'), ua);
  r = run(SUB.OBJECT_DAMAGE, a, pkt(1, 3, 'DJ01'), ua); // destroyed
  const v = room.vehicles.get(3);
  assert.strictEqual(v.health, 0);
  assert.strictEqual(b.alive, false, 'occupant killed');
  assert.strictEqual(a.kills, 1);
  await new Promise((ok) => setTimeout(ok, 80));
  assert.strictEqual(v.health, 3500, 'respawned after its interval');
  assert.ok(v.seats.every((s) => !s.player));

  // environment damage: b (alive again, back in the respawned vehicle) sinks it: 60% then dead
  Object.assign(b, { alive: true, health: 1000, vehicle: null }); // what a respawn does
  run(SUB.ENTER_VEHICLE, b, [0, 0, 3, 0, 0, 0, 0, 0, 0, 0], ub);
  const sink = [0, 0, 0, 0, 3, 0, 1, 0, 0];
  r = run(SUB.ENVIRONMENT_DAMAGE, b, sink, ub);
  assert.strictEqual(r.payload[8], 3500 - 175, 'sunk: 5% of max health a tick');
  assert.strictEqual(run(SUB.ENVIRONMENT_DAMAGE, a, sink, ua), null, 'only someone inside reports it');
  for (let i = 0; i < 19; i++) run(SUB.ENVIRONMENT_DAMAGE, b, sink, ub);
  assert.strictEqual(v.health, 0);
  assert.strictEqual(b.alive, false, 'crew dies with the sunk vehicle');
  // water by vehicle: ship ignores it, aircraft die at once, the bike explodes with the rider
  const sinkOf = (id) => [0, 0, 0, 0, id, 0, 1, 0, 0];
  const board = (p, id, u) => { Object.assign(p, { alive: true, health: 1000, vehicle: null }); run(SUB.ENTER_VEHICLE, p, [0, 0, id, 0, 0, 0, 0, 0, 0, 0], u); };
  board(b, 6, ub);
  assert.strictEqual(run(SUB.ENVIRONMENT_DAMAGE, b, sinkOf(6), ub), null);
  assert.strictEqual(room.vehicles.get(6).health, 3500, 'ships are not hurt by water');
  run(SUB.LEAVE_VEHICLE, b, [0, 0, 6, 0, 0, 0, 0, 0], ub);
  board(b, 5, ub);
  run(SUB.ENVIRONMENT_DAMAGE, b, sinkOf(5), ub);
  assert.strictEqual(room.vehicles.get(5).health, 0, 'aircraft explode in water');
  assert.strictEqual(b.alive, false);
  board(a, 4, ua);
  run(SUB.ENVIRONMENT_DAMAGE, a, sinkOf(4), ua);
  assert.strictEqual(room.vehicles.get(4).health, 0, 'bikes explode in water too');
  assert.strictEqual(a.alive, false, 'the rider dies with the bike');

  // a tank is destroyed at once, like aircraft (hard to get out of)
  rows.vehicletypes.push({ code: 'EE01', health: 4500, spawninterval: 5000, type: 1 });
  rows.vehicleseats.push({ vehiclecode: 'EE01', seatid: 0, mainweapon: '""', secondweapon: '""', mainweaponclip: 0, mainweaponmagazine: 0, secondweaponclip: 0, secondweaponmagazine: 0 });
  rows.map_vehicles.push({ MapID: 7, VehicleMapID: 7, VehicleCode: 'EE01' });
  await V.loadVehicles(db);
  room.vehicles = V.createRoomVehicles(7);
  board(b, 7, ub);
  run(SUB.ENVIRONMENT_DAMAGE, b, sinkOf(7), ub);
  assert.strictEqual(room.vehicles.get(7).health, 0, 'tanks explode in water');

  // run over: the victim reports a shock (EnvironmentDamage [3] = 4); the driver is the nearest vehicle seen over UDP
  users.set('a', ua);
  users.set('b', ub);
  Object.assign(a, { alive: true, health: 1000, vehicle: null, team: 0, kills: 0 });
  Object.assign(b, { alive: true, health: 1000, vehicle: null, team: 1, deaths: 0 });
  board(a, 3, ua);
  ua.vframe = { x: 10, z: 10, t: Date.now() };
  ub.pos = { x: 210, h: 0, z: 190, t: Date.now() }; // 10 m x 20 = 200 units: about 14 units from the vehicle
  const shock = (dmg) => Object.assign(Array(26).fill(0), { 2: 1, 3: 4, 4: b.slot, 5: dmg });
  r = run(SUB.ENVIRONMENT_DAMAGE, b, shock(300), ub);
  assert.strictEqual(b.health, 700, 'a shock hurts');
  assert.strictEqual(run(SUB.ENVIRONMENT_DAMAGE, b, shock(900), ub), null);
  assert.strictEqual(b.alive, false);
  assert.strictEqual(a.kills, 1, 'the kill goes to the driver');
  Object.assign(b, { alive: true, health: 1000, team: 0 });
  run(SUB.ENVIRONMENT_DAMAGE, b, shock(900), ub);
  assert.strictEqual(b.health, 1000, 'no friendly fire');
  assert.strictEqual(b.alive, true);
  ub.pos.x = 5000; // too far from any vehicle: a plain shock again
  b.team = 1;
  run(SUB.ENVIRONMENT_DAMAGE, b, shock(1500), ub);
  assert.strictEqual(a.kills, 1, 'no driver nearby: a suicide, no kill');
  assert.strictEqual(b.alive, false);
  users.delete('a');
  users.delete('b');

  // a late loader (402) gets the Spawn of the players already in, with their class (client 22 drops earlier ones)
  const sent = [];
  ua.socket = { write: (buf) => sent.push(buf) };
  users.set('a', ua);
  Object.assign(b, { alive: true, lastSpawnPayload: [0, 0, 0, 1, 1, 0, 0, 0, 0, 0] });
  Object.assign(a, { alive: true, lastSpawnPayload: null });
  HANDLERS[SUB.GET_MISSION](room, a, [0, 0, 0, 0, 0, 0], ua, db);
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(sent.length, 1, 'only the other spawned player is replayed, to the asker alone');
  sent.length = 0;
  board(b, 6, ub); // now seated: its Spawn and its seat are both replayed
  HANDLERS[SUB.GET_MISSION](room, a, [0, 0, 0, 0, 0, 0], ua, db);
  await new Promise((r) => setTimeout(r, 400));
  assert.strictEqual(sent.length, 2, 'spawn + seat');
  users.delete('a');

  // drowning: the client sends Heal [0,0,0,0,1] a second with an empty breath bar; 250 a tick, dead at 0
  Object.assign(a, { alive: true, health: 1000, vehicle: null, weapon: 0 });
  const breath = [0, 0, a.slot, 0, 1, 0, 0, 0, 0, 0];
  assert.strictEqual(run(SUB.HEAL, a, breath, ua), null);
  assert.strictEqual(a.health, 750);
  for (let i = 0; i < 3; i++) run(SUB.HEAL, a, breath, ua);
  assert.strictEqual(a.alive, false, 'drowned after 4 ticks');
  console.log('test-vehicles: ok');
  process.exit(0); // respawn timers
})();
