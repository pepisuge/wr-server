const crypto = require('crypto');
const { promisify } = require('util');
const { getAllAuthorized } = require('./server-manager');
const { PORTS } = require('../lib/constants');

const LAUNCHER = 0x1010; // aka LPATCH: client asking "am I on the latest patch?"
const SERVER_LIST = 0x1100; // request = login attempt, reply = server list (or an error code)
const PLAYER_AUTHORIZATION = 0x1300; // internal, Auth -> Game: [sessionId, userId, username, displayname]

const ERROR_CODES = {
  wrongUser: 72010,
  wrongPassword: 72020,
  banned: 73050,
  enterIdError: 74010,
  enterPasswordError: 74020,
};

function isAlphaNumeric(s) {
  return /^[a-zA-Z0-9]+$/.test(s);
}

// The address a game server config.json ships with is meaningless once
// clients connect from more than one network (localhost test, LAN, a VM's
// virtual switch, ...): whatever address the client used to reach *this*
// socket is, by definition, an address that reaches this host - auth and
// game listen on all interfaces of the same machine, so it reaches game too.
function localIp(socket) {
  const addr = socket.localAddress || '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'ascii').digest('hex');
}

// Password storage: users.password char(64) holds a 32-byte hash as hex; users.passwordsalt names the scheme:
// - '$s1$' + 22 chars: scrypt N=2^14 r=8 p=5 (OWASP's minimum at 16 MB per hash), 128-bit salt. Current.
// - '$' + 9 chars: scrypt with Node's defaults (p=1), 54-bit salt.
// - anything else: the upstream SHA-256(password + salt).
// The older two are rehashed to the current scheme at the next successful login (game or website).
const scrypt = promisify(crypto.scrypt);
const CURRENT = '$s1$';

async function hashPassword(password, salt) {
  if (salt.startsWith(CURRENT)) return (await scrypt(password, salt, 32, { N: 16384, r: 8, p: 5 })).toString('hex');
  return salt.startsWith('$') ? (await scrypt(password, salt, 32)).toString('hex') : sha256(password + salt);
}

function newScryptSalt() {
  return CURRENT + crypto.randomBytes(16).toString('base64url'); // 26 chars (sql/21 widened the column)
}

// An unknown username still costs one hash, so the reply time does not tell which accounts exist.
const DUMMY_SALT = newScryptSalt();
const hashForUnknownUser = (password) => hashPassword(password, DUMMY_SALT);

async function rehashIfOld(db, user, password) {
  if (user.passwordsalt.startsWith(CURRENT)) return;
  const salt = newScryptSalt();
  await db.query('UPDATE users SET password = ?, passwordsalt = ? WHERE id = ?', [await hashPassword(password, salt), salt, user.id]);
}

function sameHash(a, b) {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(String(b).toLowerCase(), 'hex');
  return x.length === 32 && y.length === 32 && crypto.timingSafeEqual(x, y);
}

// status <= 0 = banned. A temporary ban (GM /tempban) ends at the first login after ban_until (lifted here); a permanent
// one has ban_until = 0. `user` needs id, status, ban_until. Shared with the website login.
async function isBanned(db, user) {
  if (user.status > 0) return false;
  if (!(Number(user.ban_until) > 0 && Date.now() / 1000 >= Number(user.ban_until))) return true;
  await db.query('UPDATE users SET status = 1, ban_until = 0 WHERE id = ?', [user.id]);
  return false;
}

// Same order as the client's version.cfg: Format, Launcher, Updater, Client, Sub, Option.
// Echoing the installed versions (client 22: 0/10/15/22/0/0) = "already up to date" and
// the launcher leaves version.cfg alone; the C# reference sends all 0, which made client 22
// rewrite Updater=0. Request carries no version, so this must match the client in use: WR_PATCH_VERSIONS overrides it.
const PATCH_VERSIONS = (process.env.WR_PATCH_VERSIONS || '0,10,15,22,0,0').split(',').map(Number);
if (PATCH_VERSIONS.length !== 6 || !PATCH_VERSIONS.every((v) => Number.isInteger(v) && v >= 0)) {
  throw new Error('WR_PATCH_VERSIONS must be 6 comma-separated integers (Format,Launcher,Updater,Client,Sub,Option)');
}

function handleLauncher(socket) {
  // Patch base URL: the address this client used to reach us (works from a VM / LAN, same trick as the game server IP)
  // on port 80, where the operator serves the patch files (any static HTTP server); WR_PATCH_URL overrides it.
  socket.sendPacket(LAUNCHER, [...PATCH_VERSIONS, process.env.WR_PATCH_URL || `http://${localIp(socket)}/wr/`]);
  socket.end();
}

function sendLoginError(socket, code) {
  socket.sendPacket(SERVER_LIST, [code]);
  socket.end();
}

// Capped at 15 bits (max 0x7ffe=32766): the client stores/echoes this as a
// *signed* 16-bit int, so anything from 32768-65535 wraps negative when it
// comes back (observed: sent 39574, got back -25962 = 39574-65536).
// Sequential instead of random: random collided (birthday paradox - already
// 46% likely with 200 concurrent logins) and a collision silently overwrote
// another player's entry in game/state.js's `users` map with no error. A
// wrapping counter can't collide until 0x7ffe players are online at once,
// which handleAuthorization's users.has() guard (game/handlers.js) rejects
// with IdInUse same as it already does for a duplicate account.
let nextSessionId = 1;
function allocSessionId() {
  const id = nextSessionId;
  nextSessionId = (nextSessionId % 0x7ffe) + 1;
  return id;
}

// Failed-login throttle: within FAIL_WINDOW_MS, MAX_FAILS wrong user/password from one IP lock that IP out, and
// ACCOUNT_MAX_FAILS on one username (from any IP) lock that account out, which slows a guess spread over many IPs.
// The account limit is high on purpose: a victim is locked out of their own account only by a sustained attack.
const MAX_FAILS = 5;
const ACCOUNT_MAX_FAILS = 20;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const fails = new Map(); // 'ip:<ip>' | 'u:<username>' -> { n, since }

function over(key, max, now) {
  const f = fails.get(key);
  if (f && now - f.since > FAIL_WINDOW_MS) fails.delete(key);
  return (fails.get(key)?.n ?? 0) >= max;
}

function isLockedOut(ip, username, now = Date.now()) {
  return over(`ip:${ip}`, MAX_FAILS, now) || over(`u:${username.toLowerCase()}`, ACCOUNT_MAX_FAILS, now);
}

function noteFailedLogin(ip, username, now = Date.now()) {
  if (fails.size > 10000) for (const [k, f] of fails) if (now - f.since > FAIL_WINDOW_MS) fails.delete(k);
  for (const key of [`ip:${ip}`, `u:${username.toLowerCase()}`]) {
    const f = fails.get(key) ?? { n: 0, since: now };
    f.n++;
    fails.set(key, f);
  }
}

function createHandlers(db) {
  // Ported from Authorization/Handlers/PlayerLogin.cs + Packets/ServerList.cs.
  // Field indices (blocks[2]=username, blocks[3]=password) come straight
  // from the C# GetString(2)/GetString(3) calls - not yet confirmed against
  // a real capture, adjust if the real client sends something different.
  async function handlePlayerLogin(socket, pkt) {
    const username = pkt.blocks[2] || '';
    const password = pkt.blocks[3] || '';

    if (username.length < 3 || !isAlphaNumeric(username)) return sendLoginError(socket, ERROR_CODES.enterIdError);
    if (password.length < 3) return sendLoginError(socket, ERROR_CODES.enterPasswordError);

    const ip = socket.remoteAddress;
    if (isLockedOut(ip, username)) return sendLoginError(socket, ERROR_CODES.wrongPassword); // same answer as a wrong password

    const [rows] = await db.query(
      'SELECT id, status, displayname, password, passwordsalt, ban_until FROM users WHERE username = ?',
      [username]
    );
    if (rows.length === 0) {
      await hashForUnknownUser(password);
      noteFailedLogin(ip, username);
      return sendLoginError(socket, ERROR_CODES.wrongPassword); // same answer: no probing which accounts exist
    }

    const user = rows[0];
    if (!sameHash(await hashPassword(password, user.passwordsalt), user.password)) {
      noteFailedLogin(ip, username);
      return sendLoginError(socket, ERROR_CODES.wrongPassword);
    }
    fails.delete(`ip:${ip}`);
    rehashIfOld(db, user, password).catch((err) => console.error('login: password rehash failed:', err.message));
    if (await isBanned(db, user)) return sendLoginError(socket, ERROR_CODES.banned);
    // referral.js: no reward between accounts that share an IP
    db.query('UPDATE users SET last_login_ip = ? WHERE id = ?', [ip, user.id]).catch((err) => console.error('login: last_login_ip:', err.message));

    const sessionId = allocSessionId();
    // Website single sign-on: a secret only this client gets. Client 22 stores the field it replaces ('NULL' upstream)
    // at 0x935028 and never sends it back; the clan UI DLL reads it from there and opens /clan?t=<token>.
    const webToken = crypto.randomBytes(16).toString('hex');
    const servers = getAllAuthorized();
    // Tell every game server which account owns this session before the client can reach them: game/handlers.js
    // accepts an Authorization only for a session announced here (the client's own userId/sessionId are spoofable).
    for (const s of servers) s.socket.sendPacket(PLAYER_AUTHORIZATION, [sessionId, user.id, username, user.displayname, webToken]);

    // Client 22 expects the C# reference's "1.11025 // PF_20" version field here (client 17 didn't).
    const fields = [1, user.id, 0, username, webToken, user.displayname, sessionId, 1, 0, user.status, 1.11025, servers.length];
    // The game server's own GAME_SERVER_IP wins: in Docker the auth socket's local address is the container's
    // (172.x), unreachable for players. Unset or loopback (local dev): the address this client connected to.
    const gameIp = (s) => (s.ip && !/^(127\.|localhost$|0\.0\.0\.0$)/.test(s.ip) ? s.ip : localIp(socket));
    for (const s of servers) fields.push(s.id, s.name, gameIp(s), PORTS.game, s.playerCount, s.type);
    fields.push(-1, -1, -1, -1, 0, 0);

    socket.sendPacket(SERVER_LIST, fields);
    socket.end();
  }

  return { [LAUNCHER]: handleLauncher, [SERVER_LIST]: handlePlayerLogin };
}

module.exports = { createHandlers, hashPassword, newScryptSalt, sameHash, isBanned, hashForUnknownUser, rehashIfOld };
