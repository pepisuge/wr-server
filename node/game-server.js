const fs = require('fs');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const config = require('./lib/config');
const { createPool, onShutdown } = require('./lib/db');
const { users } = require('./game/state');
const { wrapSocket, sendGreeting, admitConnection, MAX_PACKETS_PER_SEC } = require('./lib/xor-socket');
const { PORTS, XOR } = require('./lib/constants');
const { DEBUG } = require('./lib/log');
const { connectToAuthServer } = require('./game/internal-client');
const { createHandlers } = require('./game/handlers');
const { handleUdpPacket, startUdpKeepalive, startNetReport } = require('./game/udp-handlers');
const { loadGameConfig } = require('./game/progression');
const { startPingLoop } = require('./game/ping');
const { loadClans, setAuthDb: setClanAuthDb } = require('./game/clan');
const { loadItems } = require('./game/items');
const { loadCoupons } = require('./game/coupon');
const { loadMaps } = require('./game/maps');
const { loadVehicles } = require('./game/vehicles');
const { setAuthDb } = require('./game/gm');
const { setDb: setAnticheatDb } = require('./game/anticheat');
const { setAuthDb: setShopAuthDb } = require('./game/shop');
const { setAuthDb: setReferralAuthDb } = require('./game/referral');
const { startWeb } = require('./game/web');

function logPacket(label, pkt) {
  if (DEBUG) console.log(`${label} tick=${pkt.tick} id=${pkt.id} blocks=[${pkt.blocks.join(', ')}]`);
}

// Highest sql/ patch this code needs (sql/12 records them in wres2.schema_version). Bump with every new patch.
const SCHEMA_VERSION = 22;
async function checkSchema(db) {
  const [rows] = await db.query('SELECT MAX(version) AS v FROM schema_version').catch(() => [[{ v: null }]]);
  const v = rows[0].v;
  if (v === null) console.warn('Game server: no schema_version table: apply the sql/ patches up to sql/12-schema-version.sql.');
  else if (v < SCHEMA_VERSION) console.warn(`Game server: DB schema is at sql/${v}, this code needs sql/${SCHEMA_VERSION}: apply the missing sql/ patches.`);
}

async function main() {
  const db = createPool(config.game.db);
  await db.query('SELECT 1');
  console.log('Game server: DB ok.');
  await checkSchema(db);

  // /ban and /unban (gm.js) mutate the auth DB's users.status - the same
  // column auth/handlers.js already checks at login - so the game process
  // needs its own small connection there too, separate from the `db` pool
  // above (which only ever points at the game DB, wres2). clan.js reuses the
  // same pool to resolve displaynames for member/pending/search lists, and
  // shop.js to rename one (CB01, login-DB-only data in both cases).
  // Same login DB as Auth, but with the game server's own account (it also inserts users at registration).
  const authDb = createPool({ ...config.auth.db, user: config.game.db.user, password: config.game.db.password });
  await authDb.query('SELECT 1');
  setAuthDb(authDb);
  setClanAuthDb(authDb);
  setShopAuthDb(authDb); // shop.js's CB01 rename also touches masterserver.users.displayname
  setReferralAuthDb(authDb); // registration / last-login IPs
  setAnticheatDb(db); // review queue (sql/22)
  await loadGameConfig(db);
  await loadClans(db);
  await loadItems(db);
  await loadCoupons(db);
  await loadMaps(db);
  await loadVehicles(db);

  let handlers = createHandlers(db);
  let udpHandler = handleUdpPacket;
  const gameListener = net.createServer((socket) => {
    console.log(`Game: connection from ${socket.remoteAddress}:${socket.remotePort}`);
    if (!admitConnection(socket)) return;
    socket.setNoDelay(true); // avoid Nagle batching consecutive sends (room join, gunfire) into a laggy single flush
    wrapSocket(socket, XOR.external, (pkt) => {
      logPacket('Game IN', pkt);
      // Before Authorization only the pre-login packets: every other handler assumes socket.user.
      if (!socket.user && pkt.id !== 0x6100 && pkt.id !== 0x6200) return;
      const handler = handlers[pkt.id];
      // A rejected/thrown handler must never crash the whole process over
      // one bad packet - it did exactly that twice: once from an async DB
      // error in a GM command, and once from a handler throwing
      // synchronously (Promise.resolve(handler(...)) only wraps the call
      // *after* it returns, so a sync throw escapes the .catch() below
      // entirely - the try/catch is what actually closes that gap).
      if (handler) {
        try {
          Promise.resolve(handler(socket, pkt)).catch((err) => console.error(`Game handler id=${pkt.id} failed:`, err.message));
        } catch (err) {
          console.error(`Game handler id=${pkt.id} failed:`, err.message);
        }
      }
    }, MAX_PACKETS_PER_SEC);
    sendGreeting(socket);
    socket.on('close', () => console.log('Game: disconnected'));
    socket.on('error', (err) => console.log(`Game: socket error: ${err.message}`));
  });
  gameListener.listen(PORTS.game, () => console.log(`Game: listening on ${PORTS.game}`));

  const udpSockets = [];
  for (const port of [PORTS.udp1, PORTS.udp2]) {
    const udp = dgram.createSocket('udp4');
    udpSockets.push(udp);
    // Same crash the TCP socket.on('error', ...) above already guards against:
    // sending to a peer that just disconnected raises ECONNRESET here too,
    // and dgram sockets have no default handler for it either.
    udp.on('error', (err) => console.log(`UDP:${port} socket error: ${err.message}`));
    udp.on('message', (msg, rinfo) => udpHandler(udp, msg, rinfo, port));
    udp.bind(port, () => console.log(`UDP: listening on ${port}`));
  }

  // Development only (WR_HOTRELOAD=1): a change in game/ swaps the game logic in place, so players stay connected in
  // their rooms. The modules that hold loaded data or live connections (KEEP) stay, the rest is required again. Timers
  // already running (round tick, bleeding) keep the old code until the next match.
  if (process.env.WR_HOTRELOAD) {
    const KEEP = /[\\/](state|internal-client|clan|coupon|items|maps|progression|userlist|web|shop|ping|emblems|referral)\.js$/;
    const gameDir = path.join(__dirname, 'game') + path.sep;
    let pending;
    fs.watch(gameDir, (ev, file) => {
      if (!file?.endsWith('.js')) return;
      clearTimeout(pending);
      pending = setTimeout(async () => {
        try {
          for (const k of Object.keys(require.cache)) if (k.startsWith(gameDir) && !KEEP.test(k)) delete require.cache[k];
          const next = require('./game/handlers').createHandlers(db);
          const udp = require('./game/udp-handlers').handleUdpPacket;
          require('./game/gm').setAuthDb(authDb);
          await require('./game/vehicles').loadVehicles(db);
          handlers = next;
          udpHandler = udp;
          console.log(`Hot reload: ${file} ok`);
        } catch (err) {
          console.error(`Hot reload failed, still running the old code: ${err.message}`);
        }
      }, 300);
    });
    console.log('Hot reload: watching game/');
  }

  connectToAuthServer(config.game);
  startPingLoop(db);
  startUdpKeepalive();
  startNetReport();
  // Website (registration, clan management); WR_WEB_PORT=0 turns it off.
  const webPort = Number(process.env.WR_WEB_PORT ?? 8080);
  const web = webPort ? startWeb(db, authDb, webPort) : null;

  onShutdown('Game server', async () => {
    gameListener.close();
    if (web) web.close();
    for (const udp of udpSockets) udp.close();
    // Each player's normal 'close' cleanup runs (room leave, match rewards), queuing its DB writes.
    for (const u of users.values()) u.socket.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all([db.close(), authDb.close()]);
  });
}

main().catch((err) => {
  console.error('Game server failed to start:', err.message);
  process.exit(1);
});
