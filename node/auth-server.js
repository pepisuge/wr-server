const net = require('net');
const config = require('./lib/config');
const { createPool, onShutdown } = require('./lib/db');
const { wrapSocket, sendGreeting, admitConnection, MAX_PACKETS_PER_SEC } = require('./lib/xor-socket');
const { PORTS, XOR } = require('./lib/constants');
const { DEBUG } = require('./lib/log');
const { createHandlers } = require('./auth/handlers');
const internalHandlers = require('./auth/internal-handlers');

// blocks[3] of a login (0x1100) is the plaintext password: never write it to the log.
function logPacket(label, pkt) {
  if (!DEBUG) return;
  const blocks = pkt.id === 0x1100 ? pkt.blocks.map((b, i) => (i === 3 ? '***' : b)) : pkt.blocks;
  console.log(`${label} tick=${pkt.tick} id=${pkt.id} blocks=[${blocks.join(', ')}]`);
}

// clientFacing: per-IP connection cap and packet budget (lib/xor-socket.js); the internal channel has neither.
function startListener(port, keys, label, handlers = {}, clientFacing = false, host = undefined) {
  const server = net.createServer((socket) => {
    console.log(`${label}: connection from ${socket.remoteAddress}:${socket.remotePort}`);
    if (clientFacing && !admitConnection(socket)) return;
    wrapSocket(socket, keys, (pkt) => {
      logPacket(`${label} IN`, pkt);
      const handler = handlers[pkt.id];
      // Same fix as game-server.js: Promise.resolve(handler(...)) only
      // catches a rejected promise, not a handler that throws synchronously
      // before returning one - the try/catch is what actually stops a bad
      // packet from taking down the whole process.
      if (handler) {
        try {
          Promise.resolve(handler(socket, pkt)).catch((err) => console.error(`${label} handler id=${pkt.id} failed:`, err.message));
        } catch (err) {
          console.error(`${label} handler id=${pkt.id} failed:`, err.message);
        }
      }
    }, clientFacing ? MAX_PACKETS_PER_SEC : Infinity);
    sendGreeting(socket);
    socket.on('close', () => console.log(`${label}: disconnected`));
    socket.on('error', (err) => console.log(`${label}: socket error: ${err.message}`));
  });
  server.listen(port, host, () => console.log(`${label}: listening on ${host || ''}:${port}`));
  return server;
}

// The internal channel hands every login's session and website token to whoever registers with the key, so it stays on
// loopback unless WR_INTERNAL_HOST says otherwise (Docker), and never with the key published in config.json.
const INTERNAL_HOST = process.env.WR_INTERNAL_HOST || '127.0.0.1';
const DEFAULT_KEY = 'AlterEmuV5.0.1';

async function main() {
  if (!/^(127\.|::1$|localhost$)/.test(INTERNAL_HOST) && config.game.serverKey === DEFAULT_KEY) {
    throw new Error(`WR_INTERNAL_HOST=${INTERNAL_HOST} needs a private GAME_SERVER_KEY (the default one is public)`);
  }
  const db = createPool(config.auth.db);
  await db.query('SELECT 1');
  console.log('Authorization server: DB ok.');

  const login = startListener(PORTS.login, XOR.external, 'Login', createHandlers(db), true);
  const internal = startListener(PORTS.internal, XOR.internalAuth, 'Internal', internalHandlers, false, INTERNAL_HOST);

  onShutdown('Authorization server', async () => {
    login.close();
    internal.close();
    await db.close(); // e.g. a password hash upgrade still being written
  });
}

main().catch((err) => {
  console.error('Authorization server failed to start:', err.message);
  process.exit(1);
});
