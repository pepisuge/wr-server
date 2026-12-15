// Runnable check for the trust-boundary guards, no DB needed: node tools/test-hardening.js
const assert = require('assert');
const { EventEmitter } = require('events');
const { handleUdpPacket } = require('../game/udp-handlers');
const { wrapSocket, admitConnection, MAX_PACKETS_PER_SEC } = require('../lib/xor-socket');
const { takeSession, pendingSessions } = require('../game/internal-client');
const { createHandlers: createLoginHandlers, hashPassword } = require('../auth/handlers');
const internalHandlers = require('../auth/internal-handlers');
const config = require('../lib/config');

console.log = () => {}; // the handlers are chatty

// UDP: short or garbage datagrams are dropped, never thrown
const udp = { send() {}, address: () => ({ port: 5350 }) };
for (const msg of [Buffer.alloc(0), Buffer.from([1]), Buffer.alloc(15, 0x10), Buffer.from('1010000000000000000000000000002100', 'hex')]) {
  assert.doesNotThrow(() => handleUdpPacket(udp, msg, { address: '1.2.3.4', port: 1 }, 5350));
}

// UDP relay: a handshake must come from the player's TCP IP, frames from its handshake endpoint
{
  const { users: u2, getChannel } = require('../game/state');
  const sent = [];
  const sock = { send: (m, port, address) => sent.push(`${address}:${port}`), address: () => ({ port: 5350 }) };
  const mkUser = (sid, ip) => ({ sessionId: sid, channel: 1, roomId: 7, socket: { remoteAddress: `::ffff:${ip}` } });
  const a = mkUser(201, '10.0.0.1');
  const b = mkUser(202, '10.0.0.2');
  u2.set(201, a).set(202, b);
  getChannel(1).rooms.set(7, { state: 2, players: new Map() });
  const handshake = (sid) => { const m = Buffer.alloc(65); m.writeUInt16BE(0x1010, 0); m.writeUInt16BE(sid, 4); m[14] = 0x21; return m; };
  const frame = (sid, target) => { const m = Buffer.alloc(126); m.writeUInt16BE(0x1010, 0); m.writeUInt16BE(sid, 4); m.writeUInt16BE(7, 6); m.writeUInt16BE(target, 22); m[14] = 0x31; return m; };

  handleUdpPacket(sock, handshake(201), { address: '6.6.6.6', port: 9 }, 5350);
  assert.strictEqual(a.udpEndpoint, undefined, 'handshake from another IP refused');
  handleUdpPacket(sock, handshake(201), { address: '10.0.0.1', port: 4000 }, 5350);
  handleUdpPacket(sock, handshake(202), { address: '10.0.0.2', port: 5000 }, 5350);
  assert.deepStrictEqual(a.udpEndpoint, { address: '10.0.0.1', port: 4000 });

  sent.length = 0;
  handleUdpPacket(sock, frame(201, 202), { address: '10.0.0.1', port: 4000 }, 5350);
  assert.deepStrictEqual(sent, ['10.0.0.2:5000'], 'legit frame relayed');
  assert.ok(a.pos, 'position recorded');
  sent.length = 0;
  delete a.pos;
  handleUdpPacket(sock, frame(201, 202), { address: '6.6.6.6', port: 4000 }, 5350);
  handleUdpPacket(sock, frame(201, 202), { address: '10.0.0.1', port: 4001 }, 5350);
  assert.deepStrictEqual(sent, [], 'frames as another player dropped');
  assert.strictEqual(a.pos, undefined, 'spoofed frame does not move the position');
  // [net] monitor: 3 frames in from a (1 relayed, 2 dropped), 1 out to b; the report line resets the counters
  assert.deepStrictEqual([a.net.in, a.net.drops, b.net.out, b.net.outB], [3, { 'wrong-source': 2 }, 1, 126]);
  // the copy of the same frame for another opponent is relayed but decoded/counted once; an unknown sub is counted
  handleUdpPacket(sock, frame(201, 202), { address: '10.0.0.1', port: 4000 }, 5350);
  const unk = frame(201, 202);
  unk[14] = 0x33;
  handleUdpPacket(sock, unk, { address: '10.0.0.1', port: 4000 }, 5350);
  assert.deepStrictEqual([a.net.frames, b.net.out, a.net.unknown], [1, 2, 1]);
  a.displayname = 'A';
  b.displayname = 'B';
  a.rttLast = 42;
  const logged = [];
  const log = console.log;
  console.log = (line) => logged.push(line);
  require('../game/udp-handlers').netReport();
  console.log = log;
  assert.ok(logged.some((l) => l.startsWith('[net] room 7 A: ping 42ms') && l.includes('drop 2 (wrong-source 2) unknown 1')), logged.join('\n'));
  assert.strictEqual(a.net, null);
  u2.delete(201);
  u2.delete(202);
  getChannel(1).rooms.delete(7);
}

// TCP: a peer that never sends '\n' is cut off instead of growing the buffer forever
const sock = Object.assign(new EventEmitter(), { destroyed: false, write() {}, destroy() { this.destroyed = true; } });
wrapSocket(sock, { send: 0, receive: 0 }, () => {});
sock.emit('data', Buffer.alloc(65 * 1024, 0x41));
assert.ok(sock.destroyed, 'oversized line must destroy the socket');

// TCP: packets sent to one socket in the same tick leave in one flush (cork), the next tick starts a new one
{
  const { broadcastPacket } = require('../lib/xor-socket');
  const flushes = [];
  let pending = [];
  const s = { writableCorked: 0, cork() { this.writableCorked++; }, uncork() { this.writableCorked--; flushes.push(pending.length); pending = []; }, write(b) { pending.push(b); } };
  for (let i = 0; i < 3; i++) broadcastPacket([s], { send: 0 }, 0x7d00, [i]);
  assert.deepStrictEqual([flushes, pending.length], [[], 3], 'held until the tick ends');
  process.nextTick(() => {
    assert.deepStrictEqual(flushes, [3], 'one flush for the 3 packets');
    broadcastPacket([s], { send: 0 }, 0x7d00, [9]);
    process.nextTick(() => assert.deepStrictEqual(flushes, [3, 1], 'next tick, new batch'));
  });
}

// Game authorization: only a session Auth announced, for that user, once
pendingSessions.set(7, { userId: 42, username: 'WRUser', displayname: 'WRUser', at: Date.now() });
assert.strictEqual(takeSession(7, 43, 'wruser'), null, 'other userId');
assert.strictEqual(takeSession(8, 42, 'wruser'), null, 'unknown session');
assert.strictEqual(takeSession(7, 42, 'someoneelse'), null, 'other username');
assert.ok(takeSession(7, 42, 'wruser'));
assert.strictEqual(takeSession(7, 42, 'wruser'), null, 'single-use');

// Internal channel: a game server with the wrong key is not registered
const internal = Object.assign(new EventEmitter(), { ended: false, remoteAddress: 'x', end() { this.ended = true; }, sendPacket() { throw new Error('must not reply'); } });
internalHandlers[0x1000](internal, { blocks: ['1', 'wrong-key', 'Evil ', '1.2.3.4', '5340', '0'] });
assert.ok(internal.ended);
const good = Object.assign(new EventEmitter(), { replies: [], end() {}, sendPacket(id, f) { this.replies.push([id, f]); } });
internalHandlers[0x1000](good, { blocks: ['1', config.game.serverKey, 'My Server ', '127.0.0.1', '5340', '0'] });
assert.strictEqual(good.replies[0][1][0], 1);

// PlayerDamage: weapon must be in the loadout, hits are rate-capped, knife needs range
const { HANDLERS, SUB } = require('../game/gamesubs');
const { users } = require('../game/state');
{
  const loadout = ['DA02', 'DB01', 'DF01', 'DR01', '^', '^', '^', '^'];
  const attackerUser = { sessionId: 100, displayname: 'A', equipment: [loadout, loadout, loadout, loadout, loadout], kills: 0, deaths: 0 };
  const victimUser = { sessionId: 101, displayname: 'V', kills: 0, deaths: 0 };
  users.set(100, attackerUser);
  users.set(101, victimUser);
  const mk = (slot, team, sessionId) => ({ slot, team, sessionId, class: 0, health: 1000, alive: true, kills: 0, deaths: 0, userId: sessionId });
  const room = { state: 2, mode: 2, friendlyFire: false, tickets: [30, 30], players: new Map() };
  const att = mk(0, 0, 100);
  const vic = mk(1, 1, 101);
  room.players.set(100, att).set(101, vic);
  const hit = (weapon) => {
    const p = Array(23).fill(0);
    p[2] = 1; p[3] = 1; p[11] = 100 + 1239; p[22] = weapon;
    vic.health = 1000; vic.alive = true;
    return HANDLERS[SUB.PLAYER_DAMAGE](room, att, p, attackerUser, { query: async () => [] });
  };
  att.slot = 3;
  assert.strictEqual(hit('DF01').payload[4], 3, 'attacker slot comes from the server');
  att.slot = 0;
  assert.ok(hit('DF01'), 'own weapon');
  assert.strictEqual(hit('DL01'), null, 'rocket not in the loadout');
  att.hitTimes = [];
  for (let i = 0; i < 20; i++) hit('DF01');
  assert.strictEqual(hit('DF01'), null, '21st hit within a second');
  att.hitTimes = [];
  attackerUser.pos = { x: 0, h: 0, z: 0, t: Date.now() };
  victimUser.pos = { x: 5000, h: 0, z: 0, t: Date.now() };
  assert.strictEqual(hit('DA02'), null, 'knife across the map');
  victimUser.pos = { x: 60, h: 0, z: 0, t: Date.now() };
  assert.ok(hit('DA02'), 'knife in range');
  victimUser.pos.t -= 5000;
  victimUser.pos.x = 5000;
  assert.ok(hit('DA02'), 'stale position: not judged');
  users.delete(100);
  users.delete(101);
}

// Login throttle: 5 failures from one IP lock it out, even with the right password afterwards
(async () => {
  const crypto = require('crypto');
  const row = { id: 1, status: 1, displayname: 'U', passwordsalt: 's', password: crypto.createHash('sha256').update('goodpw' + 's').digest('hex') };
  const login = createLoginHandlers({ query: async () => [[row]] })[0x1100];
  const attempt = async (ip, pw) => {
    const s = { remoteAddress: ip, localAddress: '127.0.0.1', end() {}, sendPacket(id, f) { this.reply = f[0]; } };
    await login(s, { blocks: ['0', '0', 'user', pw] });
    return s.reply;
  };
  assert.strictEqual(await attempt('9.9.9.9', 'goodpw'), 1);
  for (let i = 0; i < 5; i++) assert.strictEqual(await attempt('9.9.9.9', 'bad'), 72020);
  assert.strictEqual(await attempt('9.9.9.9', 'goodpw'), 72020, 'locked out');
  assert.strictEqual(await attempt('8.8.8.8', 'goodpw'), 1, 'other IPs unaffected');

  // Password storage: a legacy SHA-256 account logs in and is upgraded to scrypt; the scrypt hash then works
  {
    const queries = [];
    const legacy = { ...row };
    const db = { query: async (sql, args) => (queries.push([sql, args]), [[legacy]]) };
    const s = { remoteAddress: '5.5.5.5', localAddress: '127.0.0.1', end() {}, sendPacket(id, f) { this.reply = f[0]; } };
    await createLoginHandlers(db)[0x1100](s, { blocks: ['0', '0', 'user', 'goodpw'] });
    assert.strictEqual(s.reply, 1, 'legacy hash still accepted');
    // The upgrade is fire-and-forget and scrypt's cost varies by machine: wait for it (up to 5 s), not a fixed delay.
    const findUpd = () => queries.find(([sql]) => sql.startsWith('UPDATE users SET password'));
    for (let i = 0; i < 100 && !findUpd(); i++) await new Promise((r) => setTimeout(r, 50));
    const upd = findUpd();
    assert.ok(upd && upd[1][1].startsWith('$s1$') && upd[1][1].length === 26, 'upgraded to the current scrypt scheme');
    assert.strictEqual(upd[1][0], await hashPassword('goodpw', upd[1][1]));
    const upgraded = { ...row, password: upd[1][0], passwordsalt: upd[1][1] };
    const login2 = createLoginHandlers({ query: async () => [[upgraded]] })[0x1100];
    const t = { remoteAddress: '5.5.5.6', localAddress: '127.0.0.1', end() {}, sendPacket(id, f) { this.reply = f[0]; } };
    await login2(t, { blocks: ['0', '0', 'user', 'goodpw'] });
    assert.strictEqual(t.reply, 1, 'scrypt hash accepted');
    await login2(t, { blocks: ['0', '0', 'user', 'wrongpw'] });
    assert.strictEqual(t.reply, 72020, 'scrypt hash rejects a wrong password');

    // The intermediate scheme ('$' + 9 chars, Node's default scrypt cost) still logs in and is rehashed too
    const oldSalt = '$abcdefghi';
    const mid = { ...row, passwordsalt: oldSalt, password: (await require('util').promisify(crypto.scrypt)('goodpw', oldSalt, 32)).toString('hex') };
    const q2 = [];
    const u = { remoteAddress: '5.5.5.7', localAddress: '127.0.0.1', end() {}, sendPacket(id, f) { this.reply = f[0]; } };
    await createLoginHandlers({ query: async (sql, args) => (q2.push([sql, args]), [[mid]]) })[0x1100](u, { blocks: ['0', '0', 'user', 'goodpw'] });
    assert.strictEqual(u.reply, 1, 'old scrypt scheme accepted');
    const rehashed = () => q2.some(([sql, args]) => sql.startsWith('UPDATE users SET password') && args[1].startsWith('$s1$'));
    for (let i = 0; i < 100 && !rehashed(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(rehashed(), 'old scrypt scheme rehashed');
  }

  // No account probing: an unknown username gets the wrong-password answer (72020), not "no such user" (72010)
  {
    const s = { remoteAddress: '6.6.6.6', localAddress: '127.0.0.1', end() {}, sendPacket(id, f) { this.reply = f[0]; } };
    await createLoginHandlers({ query: async () => [[]] })[0x1100](s, { blocks: ['0', '0', 'nobody', 'whatever'] });
    assert.strictEqual(s.reply, 72020, 'unknown user answered like a wrong password');
  }

  // Per-account limit: 20 failures on one username from 20 IPs lock it, even for the right password from a new IP
  {
    const target = { ...row };
    const acc = createLoginHandlers({ query: async () => [[target]] })[0x1100];
    const tryAs = async (ip, user, pw) => {
      const s = { remoteAddress: ip, localAddress: '127.0.0.1', end() {}, sendPacket(id, f) { this.reply = f[0]; } };
      await acc(s, { blocks: ['0', '0', user, pw] });
      return s.reply;
    };
    for (let i = 0; i < 20; i++) await tryAs(`10.0.0.${i}`, 'victim', 'bad');
    assert.strictEqual(await tryAs('10.0.1.1', 'victim', 'goodpw'), 72020, 'account locked after 20 failures from many IPs');
    assert.strictEqual(await tryAs('10.0.1.1', 'someoneelse', 'goodpw'), 1, 'other accounts unaffected');
  }

  // Duplicate login race: two sessions of the same account authorizing at the same time -> only one gets in
  {
    const { createHandlers: createGameHandlers } = require('../game/handlers');
    const anyRow = { xp: 0, money: 0, premium: 0, premium_expiredate: 0, kills: 0, deaths: 0, clanid: -1, clanrank: 0, is_gm: 0, mutedexpire: 0,
      code: 'DA02', startdate: 0, length: 0, retail: 0, class1: 'DA02', class2: 'DA02', class3: 'DA02', class4: 'DA02', class5: 'DA02', coupon_id: 1 };
    const slowDb = { query: () => new Promise((r) => setTimeout(() => r([[anyRow]]), 30)) };
    const auth = createGameHandlers(slowDb)[0x6200];
    for (const sid of [301, 302]) pendingSessions.set(sid, { userId: 77, username: 'racer', displayname: 'Racer', at: Date.now() });
    const sock = () => ({ destroyed: false, end() {}, on() {}, write() {}, sendPacket(id, f) { this.reply = f[0]; } });
    const s1 = sock();
    const s2 = sock();
    await Promise.all([auth(s1, { blocks: ['77', '0', 'racer', 'x', '301'] }), auth(s2, { blocks: ['77', '0', 'racer', 'x', '302'] })]);
    assert.deepStrictEqual([s1.reply, s2.reply].sort(), [1, 92040], 'exactly one login wins');
    users.delete(301);
    users.delete(302);
  }

  // Client-facing limits: packets per second per connection, connections per IP
  {
    const flood = Object.assign(new EventEmitter(), { destroyed: false, write() {}, destroy() { this.destroyed = true; } });
    let handled = 0;
    wrapSocket(flood, { send: 0, receive: 0 }, () => handled++, MAX_PACKETS_PER_SEC);
    flood.emit('data', Buffer.from('1 2 x \n'.repeat(MAX_PACKETS_PER_SEC + 1)));
    assert.ok(flood.destroyed, 'packet flood disconnected');
    assert.strictEqual(handled, MAX_PACKETS_PER_SEC);

    // oversized fields never reach a handler (they would be relayed to other players' clients)
    for (const line of [`1 2 ${'x'.repeat(257)} 
`, `1 2 ${'1 '.repeat(129)}
`]) {
      const big = Object.assign(new EventEmitter(), { destroyed: false, write() {}, destroy() { this.destroyed = true; } });
      let got = 0;
      wrapSocket(big, { send: 0, receive: 0 }, () => got++, MAX_PACKETS_PER_SEC);
      big.emit('data', Buffer.from(`1 2 ${'x'.repeat(256)} 
` + line));
      assert.ok(big.destroyed && got === 1, 'oversized packet disconnected, normal one handled');
    }

    const conn = () => Object.assign(new EventEmitter(), { remoteAddress: '7.7.7.7', destroyed: false, destroy() { this.destroyed = true; } });
    const open = Array.from({ length: 10 }, conn);
    assert.ok(open.every((c) => admitConnection(c)), '10 connections from one IP allowed');
    const extra = conn();
    assert.strictEqual(admitConnection(extra), false);
    assert.ok(extra.destroyed, '11th connection refused');
    open[0].emit('close');
    assert.ok(admitConnection(conn()), 'a slot frees up when one closes');
  }

  // Shutdown: pool.close() waits for queries still in flight instead of failing them
  {
    const { createPool } = require('../lib/db');
    const pool = createPool({ host: '127.0.0.1', port: 1, user: 'x', connectTimeout: 2000 });
    let settled = false;
    pool.query('SELECT 1').catch(() => { settled = true; });
    await pool.close();
    assert.ok(settled, 'close waited for the in-flight query');
  }

  // Economy: a purchase / coupon is answered only once stored, and undone in memory when the DB refuses it
  {
    const { loadItems } = require('../game/items');
    const { handleItemshop } = require('../game/shop');
    const { loadCoupons, handleCoupon } = require('../game/coupon');
    let call = 0;
    await loadItems({ query: async () => (call++ === 0 ? [[{ id: 1, code: 'DF03', active: 1, name: 'x', is_weapon: 1, buyable: 1, req_level: 1, req_premium: 0, cost: '100,200,300,400,500', class1: '0', class2: '0', class3: '0', class4: '0', class5: '0', power: 100 }]] : [[]]) });
    await loadCoupons({ query: async () => [[{ id: 9, code: 'FREE', uses: 1, dinarreward: 1000, itemreward: '' }]] });

    const dbWith = (affectedRows) => ({ transaction: async (fn) => fn({ query: async () => [{ affectedRows }] }) });
    const player = () => ({ id: 1, xp: 0, premium: 0, money: 500, inventory: new Map(), redeemedCoupons: new Set() });
    const sock = (u) => ({ user: u, replies: [], end() {}, sendPacket(id, f) { this.replies.push(f[0]); } });
    const buy = { blocks: [String(0x456), 'DF03', '0', '0', '0'] };

    let u = player();
    let s = sock(u);
    await handleItemshop(dbWith(1))(s, buy);
    assert.deepStrictEqual([s.replies, u.money, u.inventory.has('DF03')], [[1], 400, true], 'purchase stored and confirmed');

    u = player();
    s = sock(u);
    await handleItemshop(dbWith(0))(s, buy);
    assert.deepStrictEqual([s.replies, u.money, u.inventory.has('DF03')], [[97020], 500, false], 'refused by the DB: undone');

    u = player();
    s = sock(u);
    await handleCoupon({ transaction: async () => { throw new Error('db down'); } })(s, { blocks: ['FREE'] });
    assert.deepStrictEqual([s.replies, u.money, u.redeemedCoupons.size], [[-2], 500, 0], 'coupon not stored: undone');
    await handleCoupon(dbWith(1))(s, { blocks: ['FREE'] });
    assert.deepStrictEqual([s.replies.at(-1), u.money, u.redeemedCoupons.size], [0, 1500, 1], 'coupon stored (uses were restored)');
  }

  // Chat: prefix rebuilt from the real nickname, malformed/oversized messages dropped, per-player rate limit
  {
    const { handleChat } = require('../game/chat');
    const { xorBuffer } = require('../lib/packet');
    const seen = [];
    const mk = (sid, name) => ({ id: sid, sessionId: sid, displayname: name, channel: 1, roomId: null, clanId: 0, mutedexpire: 0, isGm: false,
      socket: { whispers: [], write: (b) => sid === 402 && seen.push(xorBuffer(b, 0x96).toString('utf8')), sendPacket(id, f) { this.whispers.push(f.at(-1)); } } });
    const alice = mk(401, 'Alice');
    const bob = mk(402, 'Bob');
    alice.socket.user = alice;
    users.set(401, alice).set(402, bob);
    const say = (raw) => handleChat(alice.socket, { blocks: ['3', '0', 'NULL', raw] }, null);

    say('System>>\x1Dhello');
    assert.ok(seen.length === 1 && seen[0].includes('Alice>>\x1Dhello') && !seen[0].includes('System>>'), 'prefix rebuilt from the nickname');
    say('x'.repeat(5000));
    say('Alice>>\x1D' + 'y'.repeat(61));
    assert.strictEqual(seen.length, 1, 'no marker / text over 60: dropped');
    for (let i = 0; i < 6; i++) say('Alice>>\x1Dspam');
    assert.strictEqual(seen.length, 5, 'five messages per window');
    assert.ok(alice.socket.whispers.at(-1).includes('Slow down'), 'sixth one gets a warning instead');
    users.delete(401);
    users.delete(402);
  }

  // Clan actions (game and website): targets are checked against their real clan/rank, online or not
  {
    const clan = require('../game/clan');
    const rows = { 501: { id: 501, money: 0, clanid: 77, clanrank: 2 }, 502: { id: 502, money: 0, clanid: 77, clanrank: 0 },
      503: { id: 503, money: 0, clanid: 88, clanrank: 9 }, 504: { id: 504, money: 0, clanid: 77, clanrank: 9 } };
    const writes = [];
    const db = { query: async (sql, p) => (sql.startsWith('SELECT') ? [[rows[p[0]]].filter(Boolean)] : (writes.push(sql), [{}])) };
    clan.clans.set(77, { id: 77, name: 'Alpha', master: 501, members: 2, wins: 0, losses: 0 });
    const officer = { id: 500, displayname: 'Off', clanId: 77, clanRank: clan.RANK.OFFICER };

    assert.ok(await clan.joinAction(db, officer, 0, 503), 'applicant of another clan: refused');
    assert.ok(await clan.joinAction(db, officer, 1, 502), 'a member is not an applicant');
    assert.ok(await clan.rankAction(db, officer, 2, 501), 'the master cannot be kicked');
    assert.ok(await clan.rankAction(db, officer, 2, 503), 'outsider cannot be kicked');
    assert.ok(await clan.promote(db, officer, 502), 'only the master hands the clan over');
    assert.strictEqual(writes.length, 0, 'refused actions write nothing');
    assert.strictEqual(await clan.joinAction(db, officer, 0, 504), undefined, 'real applicant accepted');
    assert.strictEqual(clan.clans.get(77).members, 3);

    // ranks are the master's: an officer can kick a plain member, nothing else
    rows[505] = { id: 505, money: 0, clanid: 77, clanrank: 1 };
    assert.ok(await clan.rankAction(db, officer, 0, 502), 'officer cannot promote');
    assert.ok(await clan.rankAction(db, officer, 1, 505), 'officer cannot demote an officer');
    assert.ok(await clan.rankAction(db, officer, 2, 505), 'officer cannot kick an officer');
    assert.strictEqual(await clan.rankAction(db, officer, 2, 502), undefined, 'officer kicks a member');
    const master = { id: 501, displayname: 'Boss', clanId: 77, clanRank: clan.RANK.MASTER };
    assert.strictEqual(await clan.rankAction(db, master, 1, 505), undefined, 'master demotes an officer');
    clan.clans.delete(77);

    // two creates at once for one player (game + website): one clan, one charge
    const inserts = [];
    const slowDb = { query: (sql) => (sql.startsWith('INSERT') && inserts.push(sql), new Promise((r) => setTimeout(() => r([{ insertId: 90 + inserts.length }]), 20))) };
    const buyer = { id: 600, displayname: 'Rich', money: 1e9, clanId: 0, clanRank: 0 };
    const results = await Promise.all([clan.createClan(slowDb, buyer, 'Twins1'), clan.createClan(slowDb, buyer, 'Twins2')]);
    assert.strictEqual(inserts.length, 1, 'second create refused while the first is stored');
    assert.ok(results[1], 'with a message');
    for (const id of [91, 92]) clan.clans.delete(id);

    // clan war result: only with both clans present at the start; tickets decide TDM, equal = draw
    const { settleWar } = require('../game/roundtimer');
    const mk = (id) => ({ id, name: `c${id}`, wins: 0, losses: 0, draws: 0 });
    clan.clans.set(81, mk(81)).set(82, mk(82));
    const war = (warTeams, teams, tickets) => settleWar({ isClanWar: 1, clan1: 81, clan2: 82, mode: 2, tickets, warTeams }, db, teams.map((team) => ({ team })), [0, 0]);
    war([1, 0], [0], [30, 30]);
    assert.strictEqual(clan.clans.get(81).wins, 0, 'war against an empty side does not count');
    war([1, 1], [0, 1], [12, 0]);
    war([1, 1], [0, 1], [5, 5]);
    war([1, 1], [0], [3, 9]);
    const [c1, c2] = [clan.clans.get(81), clan.clans.get(82)];
    assert.deepStrictEqual([c1.wins, c1.draws, c1.losses, c2.wins, c2.draws, c2.losses], [2, 1, 0, 0, 1, 2], 'tickets win, draw, leaver loses');
    assert.strictEqual(clan.clanExp(c1), 2500);

    // clan war challenge (#42): the other clan's leader accepts (room created for them) or declines
    const leader = (id, clanId, rank = clan.RANK.MASTER) => ({ id, sessionId: id, displayname: `p${id}`, clanId, clanRank: rank, channel: null, roomId: null });
    const [boss81, boss82] = [leader(601, 81), leader(602, 82)];
    assert.ok(clan.declareWar(leader(603, 82, clan.RANK.MEMBER), 81).error, 'members cannot declare');
    assert.deepStrictEqual(clan.declareWar(boss81, 82), {}, 'challenge sent');
    assert.ok(clan.declareWar(boss81, 82).error, 'one open challenge per pair');
    assert.deepStrictEqual(clan.warChallengesTo(82).map((x) => x.id), [81]);
    assert.ok(clan.acceptWar(boss81, 82).error, 'the challenger cannot accept its own challenge');
    assert.deepStrictEqual(clan.declineWar(boss82, 81), {}, 'declined');
    assert.ok(clan.declineWar(boss82, 81).error, 'nothing left to decline');
    clan.declareWar(boss81, 82);
    assert.ok(clan.acceptWar(boss82, 81).error, 'accepting needs a lobby');
    Object.assign(boss82, { channel: 1, socket: { destroyed: false, sendPacket() {}, write() {} } });
    const { room: warRoom } = clan.declareWar(boss82, 81); // declaring back = accepting
    assert.ok(warRoom && warRoom.isClanWar === 1 && warRoom.clan1 === 82 && warRoom.clan2 === 81, 'war room for the accepter');
    assert.strictEqual(clan.warChallengesTo(82).length, 0, 'challenge used up');
    require('../game/state').getChannel(1).rooms.delete(warRoom.id);
    clan.clans.delete(81);
    clan.clans.delete(82);
  }

  // Referral (#34): same IP pays nothing, one reward per level gained, cap of 3 rewarded invites, no tier downgrade
  {
    const ref = require('../game/referral');
    assert.ok(ref.sameIp({ register_ip: '1.1.1.1', last_login_ip: '2.2.2.2' }, { register_ip: '3.3.3.3', last_login_ip: '2.2.2.2' }));
    assert.ok(!ref.sameIp({ register_ip: '1.1.1.1', last_login_ip: null }, { register_ip: '3.3.3.3', last_login_ip: null }));
    const r = (paidLevel, newLevel, inviterRewarded = 0, shareIp = false) => ref.rewardLevels({ paidLevel, newLevel, inviterRewarded, shareIp });
    assert.deepStrictEqual(r(1, 4), { levels: 3, advance: true }, 'a jump of 3 levels pays 3 times');
    assert.deepStrictEqual(r(4, 4), { levels: 0, advance: false }, 'a level already paid does not pay again');
    assert.deepStrictEqual(r(1, 2, 0, true), { levels: 0, advance: true }, 'same IP: burnt, not paid');
    assert.deepStrictEqual(r(1, 2, 3), { levels: 0, advance: false }, 'fourth invite earns nothing');
    assert.deepStrictEqual(r(5, 6, 3), { levels: 1, advance: true }, 'an invite already rewarded keeps paying');
    const now = 1000000;
    assert.deepStrictEqual(ref.extendPremium({ premium: 0, premium_expiredate: 0 }, 3, now), { premium: 1, premium_expiredate: now + 3 * 86400 });
    assert.deepStrictEqual(ref.extendPremium({ premium: 3, premium_expiredate: now + 100 }, 3, now), { premium: 3, premium_expiredate: now + 100 + 3 * 86400 }, 'Gold kept');
    assert.deepStrictEqual(ref.extendPremium({ premium: 3, premium_expiredate: now - 1 }, 3, now), { premium: 1, premium_expiredate: now + 3 * 86400 }, 'expired Gold -> Bronze from now');
  }

  // Emblem uploads: fully decoded (PNG, BMP) and rebuilt as our own 32x32 BMP; anything else refused
  {
    const zlib = require('zlib');
    const { prepareUpload } = require('../game/emblems');
    const chunk = (type, d) => {
      const b = Buffer.alloc(12 + d.length);
      b.writeUInt32BE(d.length, 0);
      b.write(type, 4, 'latin1');
      d.copy(b, 8);
      b.writeUInt32BE(zlib.crc32(b.subarray(4, 8 + d.length)), 8 + d.length);
      return b;
    };
    // rows: Buffers of packed pixels; filter cycles 0..4 so every unfilter path runs (filter applied for real below)
    const png = (w, h, depth, color, rows, extra = []) => {
      const bpp = Math.max(1, (({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[color] * depth) / 8);
      const lines = rows.map((r, y) => {
        const f = y % 5;
        const prev = rows[y - 1] || Buffer.alloc(r.length);
        const out = Buffer.alloc(r.length + 1);
        out[0] = f;
        for (let i = 0; i < r.length; i++) {
          const a = i >= bpp ? r[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
          out[i + 1] = (r[i] - pred) & 0xff;
        }
        return out;
      });
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = color;
      return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...extra,
        chunk('IDAT', zlib.deflateSync(Buffer.concat(lines))), chunk('IEND', Buffer.alloc(0))]);
    };
    const pixel = (bmp, x, y) => { const o = 54 + (31 - y) * 96 + x * 3; return [bmp[o + 2], bmp[o + 1], bmp[o]]; };

    // 64x64 RGBA: left half red, right half fully transparent (-> background 40,41,42)
    const rgba = Array.from({ length: 64 }, () => Buffer.concat(Array.from({ length: 64 }, (_, x) => Buffer.from(x < 32 ? [200, 10, 20, 255] : [0, 255, 0, 0]))));
    const a = prepareUpload(png(64, 64, 8, 6, rgba));
    assert.ok(a.data && a.data.length === 54 + 96 * 32 && a.data.toString('latin1', 0, 2) === 'BM', 'PNG rebuilt as a 32x32 BMP');
    assert.deepStrictEqual(pixel(a.data, 3, 5), [200, 10, 20]);
    assert.deepStrictEqual(pixel(a.data, 30, 20), [40, 41, 42], 'transparent -> background');

    // 16x16 palette, 4 bits per pixel: index 1 (blue) on even columns, 0 (white) on odd
    const pal = chunk('PLTE', Buffer.from([255, 255, 255, 0, 0, 255]));
    const idx = Array.from({ length: 16 }, () => Buffer.alloc(8, 0x10));
    const b = prepareUpload(png(16, 16, 4, 3, idx, [pal]));
    assert.deepStrictEqual(pixel(b.data, 0, 0), [0, 0, 255], 'palette 4-bit');
    assert.deepStrictEqual(pixel(b.data, 2, 0), [255, 255, 255]);

    // 24-bit BMP, bottom-up, 10x10 green
    const bm = Buffer.alloc(54 + 32 * 10);
    bm.write('BM', 0); bm.writeUInt32LE(bm.length, 2); bm.writeUInt32LE(54, 10); bm.writeUInt32LE(40, 14);
    bm.writeInt32LE(10, 18); bm.writeInt32LE(10, 22); bm.writeUInt16LE(1, 26); bm.writeUInt16LE(24, 28);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) bm.set([0, 180, 0], 54 + y * 32 + x * 3);
    assert.deepStrictEqual(pixel(prepareUpload(bm).data, 31, 31), [0, 180, 0], 'BMP decoded');

    // refused: not an image, a bad CRC, truncated, a zip bomb, too big, JPEG; a polyglot keeps none of its tail
    const good = png(64, 64, 8, 6, rgba);
    const badCrc = Buffer.from(good); badCrc[40] ^= 1;
    const bomb = Buffer.concat([good.subarray(0, 33), chunk('IDAT', zlib.deflateSync(Buffer.alloc(5e6))), chunk('IEND', Buffer.alloc(0))]);
    for (const [bad, why] of [[Buffer.from('<svg onload=alert(1)>'), 'svg'], [badCrc, 'bad CRC'], [good.subarray(0, good.length - 20), 'truncated'],
      [bomb, 'inflates past the image size'], [png(1100, 16, 8, 6, Array.from({ length: 16 }, () => Buffer.alloc(4400))), 'too wide'],
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), 'JPEG'], [Buffer.alloc(70 * 1024, 0x42), 'too large']]) {
      assert.ok(prepareUpload(bad).error, `refused: ${why}`);
    }
    const poly = prepareUpload(Buffer.concat([good, Buffer.from('<script>alert(1)</script>')]));
    assert.ok(!poly.data.includes('<script>'), 'only pixels survive');
  }

  // Website sign-on tokens: well-formed only, one per account (a new login replaces the old one)
  {
    const { webTokenUser, addWebToken } = require('../game/internal-client');
    const a = 'a'.repeat(32), b = 'b'.repeat(32);
    addWebToken('NULL', { userId: 1 });
    assert.strictEqual(webTokenUser('NULL'), null, 'malformed token ignored');
    addWebToken(a, { userId: 1, username: 'u' });
    assert.strictEqual(webTokenUser(a).userId, 1);
    addWebToken(b, { userId: 1, username: 'u' });
    assert.strictEqual(webTokenUser(a), null, 'old token gone after a new login');
    assert.strictEqual(webTokenUser(b).userId, 1);
  }

  // Movement anticheat: normal running passes, 2x speed and a teleport are flagged, respawns are not
  {
    const { checkMovement, markSpawn } = require('../game/anticheat');
    const flags = [];
    const onStrike = (u, kind) => (flags.push(kind), kind);
    const run = (u, speed, from, ms = 3000) => {
      for (let t = 0; t <= ms; t += 110) checkMovement(u, { x: from + (speed * t) / 1000, h: 0, z: 0, t: 100000 + t }, onStrike);
    };
    const honest = { channel: 1 };
    run(honest, 340, 0);
    assert.deepStrictEqual(flags, [], 'sprinting at 340 u/s is fine');
    run({ channel: 1 }, 700, 0);
    assert.ok(flags.includes('speed'), '700 u/s is a speedhack');
    flags.length = 0;
    const jumper = { channel: 1 };
    checkMovement(jumper, { x: 0, h: 0, z: 0, t: 200000 }, onStrike);
    checkMovement(jumper, { x: 4000, h: 0, z: 0, t: 200110 }, onStrike);
    assert.deepStrictEqual(flags, ['teleport'], '4000 units in one frame');
    flags.length = 0;
    markSpawn(jumper); // respawn: the next big jump is legitimate
    checkMovement(jumper, { x: 9000, h: 0, z: 0, t: Date.now() + 100 }, onStrike);
    assert.deepStrictEqual(flags, [], 'no teleport right after a respawn');
    run({ channel: 2 }, 900, 0);
    assert.deepStrictEqual(flags, [], 'Urban Ops not checked (vehicles)');

    // client clock: honest replies (with one 2.4 s late, as seen live) pass, a 2x clock is caught within ~10 s
    const { checkClock } = require('../game/anticheat');
    const pings = (u, deltas) => {
      let tick = 1e6, now = 0;
      deltas.forEach((d, i) => { tick += d; now += i === 5 ? 7408 : i === 6 ? 2596 : 5000; checkClock(u, tick, now, onStrike); });
    };
    pings({}, Array(20).fill(5010));
    assert.deepStrictEqual(flags, [], 'normal clock, one late reply');
    pings({}, [...Array(5).fill(5000), ...Array(4).fill(10200)]);
    assert.ok(flags.length && flags.every((k) => k === 'speed'), '2x clock');

    // superjump: 800 units up in one frame, while a normal 60-unit jump passes
    flags.length = 0;
    const hopper = { channel: 1 };
    [0, 60, 0].forEach((h, i) => checkMovement(hopper, { x: 0, h, z: 0, t: 300000 + i * 110 }, onStrike));
    assert.deepStrictEqual(flags, [], 'normal jump');
    checkMovement(hopper, { x: 0, h: 800, z: 0, t: 300440 }, onStrike);
    assert.deepStrictEqual(flags, ['superjump'], 'superjump');

    // no fall damage: a long fall that lands needs the client's fall-damage report within 1.5 s
    const { fallDamaged } = require('../game/anticheat');
    const fall = (u, report) => {
      flags.length = 0;
      const hs = [700, 650, 500, 300, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      hs.forEach((h, i) => {
        if (report && i === 7) fallDamaged(u);
        checkMovement(u, { x: 0, h, z: 0, t: 400000 + i * 110 }, onStrike);
      });
    };
    fall({ channel: 1 }, true);
    assert.deepStrictEqual(flags, [], 'fall with damage reported');
    fall({ channel: 1 }, false);
    assert.deepStrictEqual(flags, ['nofall'], 'fall without damage');

    // teleport straight down under the map (OPK hiding) counts too
    flags.length = 0;
    const diver = { channel: 1 };
    checkMovement(diver, { x: 0, h: 0, z: 0, t: 500000 }, onStrike);
    checkMovement(diver, { x: 0, h: -3000, z: 0, t: 500110 }, onStrike);
    assert.deepStrictEqual(flags, ['teleport'], 'under the map');
  }

  // OPK: a hit whose impact point is far from where the victim says it is gets dropped
  {
    const { HANDLERS, SUB } = require('../game/gamesubs');
    const a = { id: 601, sessionId: 601, displayname: 'Opk', socket: { sendPacket() {}, destroy() {} }, equipment: { 3: ['DB01'] } };
    const v = { id: 602, sessionId: 602, pos: { x: 5000, h: 0, z: 5000, t: Date.now() } };
    a.socket.user = a;
    users.set(601, a).set(602, v);
    const victim = { sessionId: 602, slot: 4, team: 1, alive: true, health: 1000 };
    const room = { state: 2, mode: 2, friendlyFire: false, players: new Map([[601, { slot: 0, team: 0, class: 3, alive: true }], [602, victim]]) };
    const hit = (x, z) => HANDLERS[SUB.PLAYER_DAMAGE](room, room.players.get(601),
      ['0', '1', '1', '4', '0', '1', '0', '4', '0', '0', '0', '1240', '0', '0', String(x), '20', String(z), '4', '0', '9', '5', '0', 'DB01'], a, null);
    assert.strictEqual(hit(200, 300), null, 'impact 6000 units from the victim: dropped');
    assert.strictEqual(victim.health, 1000);

    // after a teleport the attacker's hits are ignored until they respawn, even when they land on the victim
    const { strike, markSpawn } = require('../game/anticheat');
    strike(a, 'teleport', 'test');
    assert.strictEqual(hit(5000, 5000), null, 'teleported: on-target hit dropped');
    assert.strictEqual(victim.health, 1000);
    markSpawn(a);
    assert.ok(hit(5000, 5000), 'after respawn the hit counts');
    users.delete(601);
    users.delete(602);
  }

  // GM /takemaster, /setmaster: master moves, announced as a "leave" of an empty slot; impossible in a full room
  {
    const { setMaster } = require('../game/rooms');
    const { xorBuffer } = require('../lib/packet');
    const sent = [];
    const mk = (sid) => ({ id: sid, sessionId: sid, socket: { write: (b) => sent.push(xorBuffer(b, 0x96).toString('utf8')) } });
    users.set(801, mk(801)).set(802, mk(802));
    const room = { id: 9, maxPlayers: 4, master: 0, players: new Map([[801, { sessionId: 801, slot: 0 }], [802, { sessionId: 802, slot: 2, ready: false }]]) };
    assert.ok(setMaster(room, room.players.get(802)));
    assert.strictEqual(room.master, 2);
    assert.ok(room.players.get(802).ready, 'new master is ready');
    assert.ok(sent.length === 2 && sent[0].includes(' 29504 1 -1 3 2 2 '), 'leave of empty slot 3 with master 2');
    room.maxPlayers = 3;
    room.players.set(803, { sessionId: 803, slot: 1 });
    room.players.set(804, { sessionId: 804, slot: 2 });
    assert.strictEqual(setMaster(room, room.players.get(801)), false, 'full room');
    users.delete(801);
    users.delete(802);
  }

  // Bans: a temporary one is lifted after ban_until, a running or permanent one holds
  {
    const { isBanned } = require('../auth/handlers');
    const lifted = [];
    const db = { query: async (sql, p) => (lifted.push(p[0]), [{}]) };
    const now = Date.now() / 1000;
    assert.strictEqual(await isBanned(db, { id: 1, status: 1, ban_until: 0 }), false, 'not banned');
    assert.strictEqual(await isBanned(db, { id: 2, status: 0, ban_until: 0 }), true, 'permanent');
    assert.strictEqual(await isBanned(db, { id: 3, status: 0, ban_until: now + 3600 }), true, 'tempban running');
    assert.strictEqual(await isBanned(db, { id: 4, status: 0, ban_until: now - 1 }), false, 'tempban over');
    assert.deepStrictEqual(lifted, [4], 'only the expired one is lifted');
  }

  // Anticheat strikes are kept for /strikes and whispered to online GMs
  {
    const { strike } = require('../game/anticheat');
    const seen = [];
    const mk = (sid, name, isGm) => {
      const u = { id: sid, sessionId: sid, displayname: name, isGm, socket: { sendPacket: (id, f) => seen.push([name, f.at(-1)]), destroy() {} } };
      u.socket.user = u;
      return u;
    };
    const cheat = mk(701, 'Cheat', false);
    const gm = mk(702, 'Boss', true);
    users.set(701, cheat).set(702, gm);
    strike(cheat, 'speed', 'client clock 2.00x');
    assert.strictEqual(cheat.ac.history[0].kind, 'speed');
    assert.ok(seen.some(([to, text]) => to === 'Boss' && text.includes('AC Cheat: speed')), 'GM alerted');
    // the 3rd strike in a minute opens a review (one row per session, rewritten) instead of a kick; the player is not told
    const { setDb } = require('../game/anticheat');
    const saved = [];
    setDb({ query: async (sql, p) => (saved.push(p), [{}]) });
    let kicked = false;
    cheat.socket.destroy = () => (kicked = true);
    strike(cheat, 'teleport', 'test');
    assert.strictEqual(saved.length, 0, 'no review before the 3rd strike');
    strike(cheat, 'superjump', 'test');
    strike(cheat, 'nofall', 'test');
    assert.ok(!kicked, 'no kick');
    assert.deepStrictEqual(saved.map((p) => [p[0], JSON.parse(p[3]).length]), [[701, 3], [701, 4]]);
    assert.strictEqual(saved[0][2], saved[1][2], 'same review row');
    assert.ok(seen.some(([to, text]) => to === 'Boss' && text.includes('flagged for review')), 'GM told');
    assert.ok(!seen.some(([to]) => to === 'Cheat'), 'the player is not told');
    setDb(null);
    users.delete(701);
    users.delete(702);
  }

  // /setgm: only WR_GM_OWNERS may grant GM, and the target's session changes at once
  {
    const { handleGmCommand } = require('../game/gm');
    const said = [];
    const mk = (id, name, isGm) => {
      const u = { id, sessionId: id, displayname: name, isGm, socket: { sendPacket: (pid, f) => said.push([name, f.at(-1)]) } };
      u.socket.user = u;
      return u;
    };
    const owner = mk(801, 'Owner', true);
    const gm = mk(802, 'Mod', true);
    const pal = mk(803, 'Pal', false);
    users.set(801, owner).set(802, gm).set(803, pal);
    const queries = [];
    const db = { query: async (sql, params) => (queries.push(params), [{ affectedRows: 1 }]) };
    const run = async (who, text) => { handleGmCommand(who.socket, db, text); await new Promise((r) => setImmediate(r)); };
    process.env.WR_GM_OWNERS = '801';
    await run(gm, '/setgm Pal 1');
    assert.strictEqual(pal.isGm, false, 'a plain GM cannot promote');
    assert.strictEqual(queries.length, 0);
    await run(owner, '/setgm Pal 1');
    assert.strictEqual(pal.isGm, true, 'owner promotes');
    assert.deepStrictEqual(queries.at(-1), [1, 803]);
    await run(owner, '/setgm Owner 0');
    assert.strictEqual(owner.isGm, true, 'owner cannot be demoted');
    await run(owner, '/setgm Pal 0');
    assert.strictEqual(pal.isGm, false, 'owner demotes');
    delete process.env.WR_GM_OWNERS;
    await run(owner, '/setgm Pal 1');
    assert.strictEqual(pal.isGm, false, 'no owners configured = nobody');
    [801, 802, 803].forEach((id) => users.delete(id));
  }

  // Website: an oversized body is cut off (the connection closes) instead of being read into memory
  {
    const { startWeb } = require('../game/web');
    const web = startWeb(null, null, 0);
    await new Promise((r) => web.once('listening', r));
    const sent = await new Promise((resolve) => {
      const s = require('net').connect(web.address().port, '127.0.0.1', () => {
        s.write('POST /login HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n');
        const chunk = Buffer.concat([Buffer.from('10000\r\n'), Buffer.alloc(0x10000, 'a'), Buffer.from('\r\n')]);
        let n = 0;
        const write = () => { while (!s.destroyed && n < 2000 && s.write(chunk)) n++; };
        s.on('drain', write);
        s.on('error', () => {});
        s.on('close', () => resolve(n));
        write();
      });
    });
    web.close();
    assert.ok(sent < 2000, `server kept reading a ${sent * 64} KB body`);
  }

  // Website /status: public JSON for a static site (CORS), offline until Auth accepts this server
  {
    const { startWeb } = require('../game/web');
    const web = startWeb(null, null, 0);
    await new Promise((r) => web.once('listening', r));
    const r = await fetch(`http://127.0.0.1:${web.address().port}/status`);
    web.close();
    assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
    const st = await r.json();
    assert.strictEqual(st.online, false);
    assert.strictEqual(typeof st.players, 'number');
  }

  // Bans: the banned account's unused game session and website token stop working
  {
    const { addWebToken, webTokenUser, forgetUser } = require('../game/internal-client');
    const tok = 'b'.repeat(32);
    addWebToken(tok, { userId: 801, username: 'banme', displayname: 'BanMe' });
    pendingSessions.set(4801, { userId: 801, username: 'banme', displayname: 'BanMe', at: Date.now() });
    forgetUser(801);
    assert.strictEqual(webTokenUser(tok), null, 'web token dropped');
    assert.ok(!pendingSessions.has(4801), 'game session dropped');
  }

  // Guess limits: coupon codes and room passwords; clan rename (CB02) is the master's
  {
    const sent = [];
    const mkSock = (u) => { const s = { sendPacket: (id, f) => sent.push([id, ...f]), end() {}, user: u }; u.socket = s; return s; };
    const { loadCoupons, handleCoupon } = require('../game/coupon');
    await loadCoupons({ query: async () => [[{ id: 1, code: 'GOOD', uses: -1, dinarreward: 0, itemreward: '' }]] });
    const cu = { id: 802, money: 0, inventory: new Map(), redeemedCoupons: new Set() };
    const cs = mkSock(cu);
    for (let i = 0; i < 5; i++) handleCoupon(null)(cs, { blocks: [`BAD${i}`] });
    sent.length = 0;
    handleCoupon(null)(cs, { blocks: ['GOOD'] });
    assert.deepStrictEqual(sent[0].slice(1), [-2, 0, 0], 'after 5 wrong codes even a valid one is refused');

    const { handleRoomJoin } = require('../game/rooms');
    const { getChannel } = require('../game/state');
    getChannel(3).rooms.set(40, { id: 40, hasPassword: true, password: 'pw', players: new Map(), maxPlayers: 8, levelLimit: 0 });
    const ru = { id: 803, sessionId: 4803, channel: 3, roomId: null, xp: 0 };
    const rs = mkSock(ru);
    for (let i = 0; i < 5; i++) handleRoomJoin(rs, { blocks: ['40', `x${i}`] });
    sent.length = 0;
    handleRoomJoin(rs, { blocks: ['40', 'pw'] });
    assert.deepStrictEqual(sent[0].slice(1), [94030], 'after 5 wrong passwords the right one is refused too');
    assert.strictEqual(ru.roomId, null);
    getChannel(3).rooms.delete(40);

    const clan = require('../game/clan');
    clan.clans.set(78, { id: 78, name: 'Beta1', master: 1, members: 2 });
    const member = { id: 804, displayname: 'Mem', clanId: 78, clanRank: clan.RANK.MEMBER, inventory: new Map([['CB02', { expireDate: Infinity }]]) };
    clan.handleClanSystem({ query: async () => [{}] })(mkSock(member), { blocks: [String(clan.SUB.NICK_CHANGE), 'Hijack'] });
    assert.strictEqual(clan.clans.get(78).name, 'Beta1', 'a member cannot rename the clan');
    clan.clans.delete(78);
  }

  process.stdout.write('test-hardening: ok\n');
})().catch((err) => {
  process.stderr.write(err.stack + '\n');
  process.exit(1);
});
