// In-memory registry of Game servers that registered over the internal
// channel. Ponytail: no persistence (entries are dropped when the game server's socket closes) - fine for
// a single dev game server, revisit if we ever run more than one.
const servers = new Map();
// Client 22 treats two ids specially in the server list (FUN_004754a0): 21 is listed first, as the trainee server, and
// 102 is not listed at all. An ever-growing counter reached 21 after enough game-server restarts and the list changed.
const RESERVED = new Set([21, 102]);

function registerServer(name, ip, type, socket) {
  let id = 1;
  while (servers.has(id) || RESERVED.has(id)) id++;
  servers.set(id, { id, name, ip, playerCount: 0, type, socket });
  return id;
}

function getAllAuthorized() {
  return [...servers.values()];
}

function unregisterServer(id) {
  servers.delete(id);
}

module.exports = { registerServer, unregisterServer, getAllAuthorized };
