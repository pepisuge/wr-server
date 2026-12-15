// Runnable check for rooms.js (join/leave/master/kick), votekick, team chat, boosters and shop.js (price, lease, money, double buy). No DB needed:
// node tools/test-rooms-shop.js
const assert = require('assert');
const { users } = require('../game/state');
const { loadItems } = require('../game/items');
const rooms = require('../game/rooms');
const { handleItemshop, handleCashItem, setAuthDb, ITEMSHOP, CASH_ITEM } = require('../game/shop');

let nextSession = 1;
function mkUser(o = {}) {
  const socket = {
    out: [], raw: 0, ended: false, destroyed: false,
    sendPacket(id, fields) { this.out.push({ id, fields }); },
    write(buf) { this.raw++; this.lastBuf = buf; },
    end() { this.ended = true; },
    last(id) { return [...this.out].reverse().find((p) => p.id === id)?.fields; },
  };
  const sessionId = nextSession++;
  const u = { id: 100 + sessionId, sessionId, displayname: `p${sessionId}`, channel: 1, roomId: null, xp: 0, money: 0, premium: 0,
    clanId: -1, kills: 0, deaths: 0, inventory: new Map(), socket, ...o };
  socket.user = u;
  users.set(sessionId, u);
  return u;
}
const noDb = { query: () => Promise.resolve([{ affectedRows: 1 }]) };

function testRooms() {
  const host = mkUser();
  rooms.handleRoomCreation(host.socket, { blocks: ['test', 0, '', 1, 0, 0, 0, 0, 0, 0, 0] });
  assert.strictEqual(host.socket.last(rooms.ROOM_CREATION)[0], 1);
  const roomId = host.roomId;
  const room = require('../game/state').getChannel(1).rooms.get(roomId);
  assert.strictEqual(room.master, 0);
  const half = room.maxPlayers / 2;

  // Auto-balance: the second player goes to the other team's half, the third back to team 0.
  const a = mkUser(), b = mkUser({ premium: 2 });
  rooms.handleRoomJoin(a.socket, { blocks: [roomId, ''] });
  rooms.handleRoomJoin(b.socket, { blocks: [roomId, ''] });
  assert.deepStrictEqual([room.players.get(a.sessionId).slot, room.players.get(a.sessionId).team], [half, 1]);
  assert.deepStrictEqual([room.players.get(b.sessionId).slot, room.players.get(b.sessionId).team], [1, 0]);

  // Rejections: password, host lock, full room.
  const c = mkUser();
  room.hasPassword = true; room.password = 'pw';
  rooms.handleRoomJoin(c.socket, { blocks: [roomId, 'nope'] });
  assert.strictEqual(c.socket.last(rooms.ROOM_JOIN)[0], 94030);
  room.hasPassword = false; room.userLimit = true;
  rooms.handleRoomJoin(c.socket, { blocks: [roomId, ''] });
  assert.strictEqual(c.socket.last(rooms.ROOM_JOIN)[0], 94060);
  room.userLimit = false; const realMax = room.maxPlayers; room.maxPlayers = room.players.size;
  rooms.handleRoomJoin(c.socket, { blocks: [roomId, ''] });
  assert.strictEqual(c.socket.last(rooms.ROOM_JOIN)[0], 94120);
  room.maxPlayers = realMax;
  assert.strictEqual(c.roomId, null);

  // Kick: only the master; the target is only notified, its own RoomLeave removes it (removing here crashed the client).
  rooms.handleRoomKick(a.socket, { blocks: [1] });
  assert.strictEqual(b.socket.last(rooms.ROOM_KICK), undefined, 'non-master cannot kick');
  rooms.handleRoomKick(host.socket, { blocks: [1] });
  assert.deepStrictEqual(b.socket.last(rooms.ROOM_KICK), [1, 1]);
  assert.ok(room.players.has(b.sessionId), 'kick does not remove by itself');

  // Master leaves: the premium player wins over the lower slot; the others get the leave broadcast.
  const rawBefore = a.socket.raw;
  rooms.handleRoomLeave(host.socket, noDb);
  assert.strictEqual(host.roomId, null);
  assert.deepStrictEqual(host.socket.last(rooms.ROOM_LEAVE).slice(0, 5), [1, host.sessionId, 0, 2, 1]);
  assert.strictEqual(room.master, 1, 'premium b becomes master');
  assert.ok(a.socket.raw > rawBefore, 'remaining players get ROOM_LEAVE');

  // Without premium the lowest slot wins; the last one out deletes the room.
  rooms.handleRoomLeave(b.socket, noDb);
  assert.strictEqual(room.master, half);
  rooms.handleRoomLeave(a.socket, noDb);
  assert.strictEqual(require('../game/state').getChannel(1).rooms.has(roomId), false);
  console.log('OK: rooms');
}

async function testShop() {
  // Catalog: GA01 normal (index 4 not for sale), GB01 premium only, GC01 level 10, GD01 not buyable.
  const row = (code, o = {}) => ({ code, active: 1, name: code, is_weapon: 0, buyable: 1, req_level: 1, req_premium: 0, cost: '100,200,300,400,-1', ...o });
  const rows = [row('GA01'), row('GB01', { req_premium: 1 }), row('GC01', { req_level: 10 }), row('GD01', { buyable: 0 })];
  await loadItems({ query: (sql) => Promise.resolve([sql.includes('item_weapons') ? [] : rows]) });

  let commit = Promise.resolve();
  const queries = [];
  const db = {
    transaction: (fn) => commit.then(() => fn({ query: (sql, p) => (queries.push([sql, p]), Promise.resolve([{ affectedRows: 1 }])) })),
  };
  const shop = handleItemshop(db);
  const buy = (u, code, idx) => shop(u.socket, { blocks: [0x456, code, 0, 0, idx] });

  // Price follows the lease index; memory and DB are charged the same amount.
  const u = mkUser({ money: 1000 });
  await buy(u, 'GA01', 1);
  assert.strictEqual(u.money, 800);
  assert.ok(u.inventory.has('GA01'));
  const ok = u.socket.last(ITEMSHOP);
  assert.deepStrictEqual([ok[0], ok[6]], [1, 800]);
  assert.deepStrictEqual(queries[0][1], [200, u.id, 200]);

  // Renewal: buying an owned item extends the existing row from the current expiry, no new row.
  const before = u.inventory.get('GA01').expireDate;
  queries.length = 0;
  await buy(u, 'GA01', 0);
  assert.strictEqual(u.money, 700);
  assert.strictEqual(u.inventory.get('GA01').expireDate, before + 3 * 86400);
  assert.ok(queries[1][0].startsWith('UPDATE user_inventory SET length = length + ?'), 'extends, does not insert');
  assert.deepStrictEqual(queries[1][1], [3 * 86400, u.id, 'GA01']);
  // A failed renewal puts the old expiry back; a retail item cannot be renewed.
  commit = Promise.reject(new Error('db down')); commit.catch(() => {});
  await buy(u, 'GA01', 0);
  assert.deepStrictEqual([u.money, u.inventory.get('GA01').expireDate, u.inventory.get('GA01').busy], [700, before + 3 * 86400, undefined]);
  commit = Promise.resolve();
  u.inventory.get('GA01').retail = true;
  await buy(u, 'GA01', 0);
  assert.deepStrictEqual([u.socket.last(ITEMSHOP)[0], u.money], [97020, 700]);

  // Double buy: the second packet arrives while the first is still in its transaction.
  let release; commit = new Promise((r) => (release = r));
  const v = mkUser({ money: 1000 });
  const first = buy(v, 'GA01', 0), second = buy(v, 'GA01', 0);
  assert.strictEqual(v.socket.last(ITEMSHOP)[0], 97020, 'second buy rejected');
  release(); await first; await second;
  assert.strictEqual(v.money, 900, 'charged once');

  // Rejections leave money alone.
  const w = mkUser({ money: 150 });
  await buy(w, 'GA01', 1); assert.strictEqual(w.socket.last(ITEMSHOP)[0], 97040);
  await buy(w, 'GB01', 0); assert.strictEqual(w.socket.last(ITEMSHOP)[0], 98010);
  await buy(w, 'GC01', 0); assert.strictEqual(w.socket.last(ITEMSHOP)[0], 97060);
  await buy(w, 'GD01', 0); assert.strictEqual(w.socket.last(ITEMSHOP)[0], 97020);
  assert.strictEqual(w.money, 150);
  await buy(w, 'GA01', 4); assert.ok(w.socket.ended, 'lease not for sale = disconnect');
  const x = mkUser({ money: 150 });
  await buy(x, 'ZZ99', 0); assert.ok(x.socket.ended, 'unknown item = disconnect');
  const y = mkUser({ money: 150 });
  await buy(y, 'GA01', 9); assert.ok(y.socket.ended, 'bad lease index = disconnect');

  // DB failure: memory rolled back, client told it failed, money never negative.
  commit = Promise.reject(new Error('db down')); commit.catch(() => {});
  const z = mkUser({ money: 100 });
  await buy(z, 'GA01', 0);
  assert.strictEqual(z.money, 100);
  assert.ok(!z.inventory.has('GA01'));
  assert.strictEqual(z.socket.last(ITEMSHOP)[0], 97020);
  console.log('OK: shop');
}

async function testCashItemUse() {
  // Client 22 uses items through 0x7800 [1111, ?, ?, code, param] (live capture).
  let taken = false;
  // The unique index answers: a taken name (any case) is ER_DUP_ENTRY.
  setAuthDb({ query: () => (taken ? Promise.reject(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' })) : Promise.resolve([{}])) });
  const own = (codes) => new Map(codes.map((c) => [c, { expireDate: Number.MAX_SAFE_INTEGER, retail: false }]));
  const use = (u, code, param = '') => handleCashItem(noDb)(u.socket, { blocks: [1111, 4, 6, code, param] });
  const u = mkUser({ inventory: own(['CB01', 'CB03']), kills: 5, deaths: 7 });

  taken = true;
  await use(u, 'CB01', 'newnick');
  assert.ok(u.inventory.has('CB01') && u.displayname !== 'newnick', 'taken name: nothing spent');
  assert.deepStrictEqual(u.socket.last(CASH_ITEM).slice(0, 3), [1111, 74070, 'CB01'], 'client shows "already taken"');
  taken = false;
  for (const bad of ['no!', 'System', 'SYSTEMx', 'GM_Bob', 'gmbob', 'Notice', 'Admin1']) await use(u, 'CB01', bad);
  assert.ok(u.inventory.has('CB01') && u.displayname.startsWith('p'), 'invalid or reserved name: nothing spent');
  assert.strictEqual(u.socket.last(CASH_ITEM)[1], 74070, 'reserved (last tried: Admin1) shows "already taken"');
  await Promise.all([use(u, 'CB01', 'newnick'), use(u, 'CB01', 'other')]);
  assert.strictEqual(u.displayname, 'newnick', 'one item, one rename');
  assert.ok(!u.inventory.has('CB01'));
  const r = u.socket.last(CASH_ITEM);
  assert.deepStrictEqual([r[0], r[1], r[2], r[5]], [1111, 1, 'CB01', 'newnick']);

  await use(u, 'CB03');
  assert.deepStrictEqual([u.kills, u.deaths, u.inventory.has('CB03')], [0, 0, false]);
  const sent = u.socket.out.length;
  await use(u, 'CB03');
  assert.strictEqual(u.socket.out.length, sent, 'not owned any more: ignored');

  // CB03 comes on ITEMSHOP instead (live: [1111, CB03, 6, 7, -1]); the reply is the buy shape with action 1111.
  const shop = handleItemshop(noDb);
  const w = mkUser({ inventory: own(['CB03']), kills: 5, deaths: 7, money: 42 });
  shop(w.socket, { blocks: [1111, 'CB03', 6, 7, -1] });
  assert.deepStrictEqual([w.kills, w.deaths, w.inventory.has('CB03')], [0, 0, false]);
  assert.deepStrictEqual(w.socket.last(ITEMSHOP).slice(0, 4), [1, 1111, -1, 3]);
  shop(w.socket, { blocks: [1111, 'CB03', 6, 7, -1] });
  assert.deepStrictEqual(w.socket.last(ITEMSHOP), [97010], 'not owned any more');
  console.log('OK: cash item use');
}

function testVoteKick() {
  const { handleVoteKick } = require('../game/votekick');
  const { getChannel } = require('../game/state');
  const room = { id: 7, channel: 1, mode: 2, state: 2, enableVoteKick: true, levelLimit: 0, maxPlayers: 16, players: new Map() };
  getChannel(1).rooms.set(7, room);
  const add = (slot, team) => { const u = mkUser({ roomId: 7 }); room.players.set(u.sessionId, { sessionId: u.sessionId, userId: u.id, slot, team }); return u; };
  const [a, b, c, d] = [0, 1, 2, 3].map((s) => add(s, 0));
  const e = add(8, 1);
  const vote = (u, type, target) => handleVoteKick(room, room.players.get(u.sessionId), [0, 0, type, target], u);
  const err = (u) => u.socket.last(0x7530)?.[0];

  vote(a, 0, 8); assert.strictEqual(err(a), 96153, 'opposing team');
  vote(a, 0, 0); assert.strictEqual(err(a), 96152, 'self');
  const rawE = e.socket.raw;
  vote(a, 0, 1); assert.ok(room.vote, 'vote opened');
  assert.strictEqual(e.socket.raw, rawE, 'other team does not see it');
  vote(c, 0, 3); assert.strictEqual(err(c), 96150, 'one vote at a time');
  vote(e, 1, 1); vote(a, 1, 1); assert.strictEqual(room.vote.yes.size, 1, 'other team and repeated votes ignored');
  vote(c, 1, 1); assert.ok(room.vote, '2 of 4 is not a majority');
  vote(d, 1, 1); assert.strictEqual(room.vote, null, '3 of 4 kicks');
  assert.deepStrictEqual(b.socket.last(rooms.ROOM_KICK), [1, 1]);
  vote(a, 0, 2); assert.strictEqual(err(a), 96151, 'cooldown after a vote');

  // The kicked player's client leaves; it cannot come back for 5 minutes.
  rooms.handleRoomLeave(b.socket, noDb);
  rooms.handleRoomJoin(b.socket, { blocks: [7, ''] });
  assert.strictEqual(b.socket.last(rooms.ROOM_JOIN)[0], 94010);

  room.voteCooldownUntil = 0;
  vote(a, 0, 2); assert.strictEqual(err(a), 96154, 'three players left on the team');
  clearTimeout(room.vote?.timer);
  console.log('OK: votekick');
}

function testTeamChat() {
  const { handleChat } = require('../game/chat');
  const room = { id: 8, channel: 1, mode: 2, state: 2, maxPlayers: 16, players: new Map(), spectators: new Map() };
  require('../game/state').getChannel(1).rooms.set(8, room);
  const add = (slot, team) => { const u = mkUser({ roomId: 8 }); room.players.set(u.sessionId, { sessionId: u.sessionId, slot, team }); return u; };
  const [a, b, e] = [add(0, 0), add(1, 0), add(8, 1)];
  const spec = mkUser({ roomId: 8 }); room.spectators.set(spec.sessionId, 1);
  const raw = () => [a, b, e, spec].map((u) => u.socket.raw);
  const say = () => handleChat(a.socket, { blocks: [5, 0, 'NULL', 'x>>hi'] });
  let before = raw(); say();
  assert.deepStrictEqual(raw().map((n, i) => n - before[i]), [1, 1, 0, 1], 'team + spectators only');
  room.mode = 1; before = raw(); say();
  assert.deepStrictEqual(raw(), before, 'no team chat in FFA');

  // Clan chat: the server stamps the sender's clan id as targetId, whatever the sender put there.
  a.clanId = 14; b.clanId = 14;
  handleChat(a.socket, { blocks: [10, 0, 'NULL', 'x>>hi'] });
  const { xorBuffer, parsePacket } = require('../lib/packet');
  const line = parsePacket(xorBuffer(b.socket.lastBuf, require('../lib/constants').XOR.external.send));
  assert.deepStrictEqual([line.blocks[3], line.blocks[4]], ['10', '14'], 'clan line carries the clan id');
  console.log('OK: team chat');
}

function testBoosters() {
  const { applyMatchEnd } = require('../game/progression');
  const now = Math.floor(Date.now() / 1000);
  const own = (codes, expireDate = now + 3600) => new Map(codes.map((c) => [c, { expireDate, retail: false }]));
  // No boosters: 20 + 10*4 xp, 50 + 10*3 dinar.
  assert.deepStrictEqual(applyMatchEnd(noDb, { xp: 0, money: 0, premium: 0, inventory: own([]) }, 10), { xpEarned: 60, moneyEarned: 80, levelUp: null });
  // CD01 (+30% xp) + CC05 (+25% both) add up; an expired CE01 counts for nothing.
  const inventory = own(['CD01', 'CC05']);
  inventory.set('CE01', { expireDate: now - 1, retail: false });
  const r = applyMatchEnd(noDb, { xp: 0, money: 0, premium: 0, inventory }, 10);
  assert.deepStrictEqual([r.xpEarned, r.moneyEarned], [82, 88]);
  // Supermaster room: +5% XP for everyone, +10% dinar only for a master who owns CC02.
  const room = { supermaster: true, master: 0, players: new Map([[1, { slot: 0 }], [2, { slot: 1 }]]) };
  const sm = (sessionId, codes) => applyMatchEnd(noDb, { sessionId, xp: 0, money: 0, premium: 0, inventory: own(codes) }, 100, room);
  assert.deepStrictEqual([sm(1, ['CC02']).xpEarned, sm(1, ['CC02']).moneyEarned], [440, 380]);
  assert.deepStrictEqual([sm(2, ['CC02']).xpEarned, sm(2, ['CC02']).moneyEarned], [440, 350]);
  // Kill/death stats of the match ride on the same match-end UPDATE, then reset
  const { addStats } = require('../game/progression');
  const params = [];
  const u = { id: 9, xp: 0, money: 0, premium: 0, inventory: own([]) };
  addStats(u, { kills: 1, headshots: 1 });
  addStats(u, { kills: -1, deaths: 1 }); // friendly fire
  addStats(u, { vehicles: 1 });
  applyMatchEnd({ query: async (sql, p) => (params.push(p), [{}]) }, u, 0);
  assert.deepStrictEqual(params.map((p) => p.slice(2)), [[0, 1, 1, 1, 9]]);
  assert.strictEqual(u.matchStats, null);
  console.log('OK: boosters');
}

testRooms();
testBoosters();
testVoteKick();
testTeamChat();
testShop().then(testCashItemUse).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
