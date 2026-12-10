// Ported from Game/Packets/Ping.cs. The reference sends this periodically to
// every connected user (a server-initiated push, not a reply) mainly so the
// client can show its premium-time countdown; it also carries a round-trip
// ping value, which we skip tracking - see the ponytail note below.
const { users } = require('./state');
const { GameConfig, checkPremiumExpiry } = require('./progression');
const { checkClock } = require('./anticheat');

const PING = 0x6400;
const CHAT = 0x7400;
const NOTICE = 1; // Game/Enums/ChatType.cs Notice1 - see gm.js for why this is the "system message" type
const INTERVAL_MS = 5000;
// 4 missed pings (20 s) before the connection counts as dead: absorbs a short client lag/freeze.
const PONG_TIMEOUT_MS = Number(process.env.WR_PONG_TIMEOUT_MS) || INTERVAL_MS * 4; // WR_PONG_TIMEOUT_MS: raise while a debugger freezes the client

function premiumTimeLeft(u) {
  if (!u.premium || !u.premiumExpireDate) return -1;
  const left = u.premiumExpireDate - Math.floor(Date.now() / 1000);
  return left > 0 ? left : -1;
}

// The client already replies to every Ping with its own PING-id packet
// (seen in the logs as incoming `id=25600`), registered in handlers.js's dispatch map.
function handlePingReply(socket, pkt) {
  if (!socket.user) return;
  const u = socket.user;
  u.lastPong = Date.now();
  // TCP round trip of our Ping, for the [net] match lines in udp-handlers.js.
  if (u.pingSentAt) {
    const rtt = u.lastPong - u.pingSentAt;
    u.pingSentAt = 0;
    u.rttLast = rtt;
    u.rttMax = Math.max(u.rttMax || 0, rtt);
  }
  checkClock(socket.user, Number(pkt.tick));
}

// ponytail: no real RTT tracking (the reference's pingOk lock) - just a
// liveness timestamp, enough to catch a connection that never fires the
// socket 'close'/'error' event on its own (cable pulled, NAT silently
// dropped it). Add real RTT if the client ever needs it for something
// beyond display.
function startPingLoop(db) {
  setInterval(() => {
    const now = Date.now();
    for (const u of users.values()) {
      if (now - u.lastPong > PONG_TIMEOUT_MS) {
        u.socket.destroy(); // triggers the existing 'close' handler cleanup (handlers.js)
        continue;
      }
      // Same spot the reference calls UpdatePremiumState() - right before
      // building the Ping packet. Notify-only (per the user's own choice):
      // no forced reconnect, so the 5th-slot display can stay stale until
      // their next natural relogin - same known limit as GM level/money
      // changes (see gm.js).
      if (checkPremiumExpiry(db, u)) {
        u.socket.sendPacket(CHAT, [1, 0, 'GM', NOTICE, 0, 'NULL', 'GM>> Your premium has expired.']);
      }
      u.pingSentAt = now;
      u.socket.sendPacket(PING, [INTERVAL_MS, 0, 0, -1, 4, GameConfig.expRate, GameConfig.dinarRate, premiumTimeLeft(u)]);
    }
  }, INTERVAL_MS);
}

module.exports = { startPingLoop, handlePingReply, PING };
