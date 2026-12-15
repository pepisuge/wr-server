// Levels/XP and premium, from Core/LevelCalculator.cs, Game/Enums/Premium.cs, Game/Entities/{User,Player}.cs and the
// `gameconfig` table: one module because the XP formula depends on the premium rate.
const { ownsItem } = require('./inventory');

// EXPTable from Core/LevelCalculator.cs, verbatim (index = level-1, last
// entry is a sentinel so level caps at 100).
const EXP_TABLE = [
  0, 2250, 6750, 11250, 16650, 24750, 32850, 41625, 50400, 59175,
  67950, 76725, 94725, 112725, 130725, 148725, 166725, 189225, 211725, 234225,
  256725, 279225, 306225, 333225, 360225, 387225, 414225, 441225, 497475, 553725,
  609975, 666225, 722475, 778725, 857475, 936225, 1014975, 1093725, 1172475, 1251225,
  1363725, 1476225, 1588725, 1701225, 1813725, 1926225, 2038725, 2207475, 2376225, 2544975,
  2713725, 2882475, 3051225, 3219975, 3444975, 3669975, 3894975, 4119975, 4344975, 4569975,
  4794975, 5132475, 5469975, 5807475, 6144975, 6482475, 6819975, 7157475, 7494975, 7944975,
  8394975, 8844975, 9294975, 9744975, 10194975, 10644975, 11094975, 11657475, 12219975, 12782475,
  13344975, 13907475, 14469975, 15032475, 15932475, 17282475, 18632475, 19982475, 21332475, 22682475,
  24032475, 25382475, 26732475, 28307475, 29882475, 31457475, 33032475, 34607475, 36182475, 37757475,
  2147483647,
];

function levelForXp(xp) {
  for (let lvl = 0; lvl < 101; lvl++) {
    if (xp < EXP_TABLE[lvl]) return lvl;
  }
  return 100; // xp >= sentinel - practically unreachable, cap instead of overflowing to 101
}

// Inverse of levelForXp, ported from LevelCalculator.cs's GetExpForLevel.
function xpForLevel(level) {
  const lvl = Math.max(1, Math.min(100, Math.floor(level)));
  return EXP_TABLE[lvl - 1];
}

// Room level-limit codes, ported from RoomCreation.cs/RoomJoin.cs SuitableLevel.
function suitableLevel(levelLimit, playerLevel) {
  switch (Number(levelLimit)) {
    case 0: return true;
    case 1: return playerLevel >= 1 && playerLevel <= 10;
    case 2: return playerLevel >= 11;
    case 3: return playerLevel >= 21;
    case 4: return playerLevel >= 31;
    case 5: return playerLevel >= 41;
    default: return false;
  }
}

// Game/Enums/Premium.cs.
const PREMIUM = { FREE2PLAY: 0, BRONZE: 1, SILVER: 2, GOLD: 3, PLATINUM: 4 };

// Player.cs's PremiumBonus array, only defined for indices 0-3 in the
// reference (Platinum=4 would throw IndexOutOfRangeException there) -
// falling back to 0 instead of crashing until Platinum gets a real rate.
const PREMIUM_XP_BONUS = [0, 0.2, 0.3, 0.5];
function premiumXpBonus(premium) {
  return PREMIUM_XP_BONUS[premium] ?? 0;
}

// gameconfig, loaded once at boot and mutated in place so holders of this object see updates; GameConfig.cs's
// defaults when the row lacks a value.
const GameConfig = {
  expRate: 1,
  dinarRate: 1,
  levelUpMoneyReward: 25000,
  bombTime: 45000,
  explosiveRoundTime: 180000,
  allowStartAlone: false,
};
async function loadGameConfig(db) {
  const [rows] = await db.query(
    'SELECT exprate, dinarrate, levelup_base_reward, bombtime, explosivetime, allow_start_alone FROM gameconfig LIMIT 1'
  );
  if (rows[0]) {
    GameConfig.expRate = Number(rows[0].exprate) || 1;
    GameConfig.dinarRate = Number(rows[0].dinarrate) || 1;
    GameConfig.levelUpMoneyReward = Number(rows[0].levelup_base_reward) || 25000;
    GameConfig.bombTime = Number(rows[0].bombtime) || 45000;
    GameConfig.explosiveRoundTime = Number(rows[0].explosivetime) || 180000;
    GameConfig.allowStartAlone = !!rows[0].allow_start_alone;
  }
}

// Ported from Game/Entities/User.cs's Load(): one row per account, created
// with the reference's defaults (money=50000) on first game-server login.
async function loadUserDetails(db, userId) {
  const [rows] = await db.query(
    'SELECT xp, money, kills, deaths, premium, premium_expiredate, clanid, clanrank, is_gm, mutedexpire FROM user_details WHERE id = ?',
    [userId]
  );
  if (rows[0]) return rows[0];
  await db.query(
    'INSERT INTO user_details (id, kills, deaths, headshots, xp, money, premium, premium_expiredate, play_time, rounds_played, bombs_planted, bombs_defused, clanid, clanrank, flags_taken, wins, losses, vehicles_destroyed) VALUES (?, 0,0,0,0,50000,0,0,0,0,0,0,0,0,0,0,0,0)',
    [userId]
  );
  return loadUserDetails(db, userId);
}

// Ported from User.cs's UpdatePremiumState(): premium only counts while
// premium_expiredate is still in the future, otherwise it's Free2Play.
function effectivePremium(row, nowSeconds = Math.floor(Date.now() / 1000)) {
  const expireDate = Number(row.premium_expiredate);
  if (Number(row.premium) > 0 && expireDate > nowSeconds) {
    return { premium: Number(row.premium), expireDate, timeLeft: expireDate - nowSeconds };
  }
  return { premium: PREMIUM.FREE2PLAY, expireDate: 0, timeLeft: 0 };
}

// Live mid-session counterpart to effectivePremium() (which only runs once,
// at login): called periodically (see ping.js) so a premium that expires
// while a player is still connected actually stops applying instead of
// staying in effect until their next login. Returns true only on the
// transition to expired, so the caller notifies once, not every tick.
function checkPremiumExpiry(db, user, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (user.premium <= 0 || user.premiumExpireDate > nowSeconds) return false;

  user.premium = PREMIUM.FREE2PLAY;
  user.premiumExpireDate = 0;
  db.query('UPDATE user_details SET premium = 0, premium_expiredate = 0 WHERE id = ?', [user.id]).catch((err) =>
    console.error('checkPremiumExpiry: failed to persist:', err.message)
  );
  return true;
}

// Owned booster items: [xp bonus, dinar bonus], added up. CD01/CD02/CE01/CE02/CC05 are Player.cs's values (Chapter-1).
// CC03/CC04 (UP_EXP/UP_DINAR) are wired in neither reference; they use ToXiiC's unread gameserver.xml EXPBonus/DinarBonus 0.3.
const BOOSTERS = { CC03: [0.3, 0], CC04: [0, 0.3], CC05: [0.25, 0.25], CD01: [0.3, 0], CD02: [0.2, 0], CE01: [0, 0.2], CE02: [0, 0.3] };

function boosterBonus(inventory) {
  const bonus = [0, 0];
  for (const [code, [xp, dinar]] of Object.entries(BOOSTERS)) {
    if (ownsItem(inventory, code)) { bonus[0] += xp; bonus[1] += dinar; }
  }
  return bonus;
}

// Ported from Player.cs's scoring branch + User.cs's EndGame(). points
// defaults to 0 (a mid-match room-leave with no kills to show for it);
// roundtimer.js's endRound() passes real kill counts now that those exist
// (see gamesubs.js's PlayerDamage). Persists xp+money to DB (the reference
// only persists money from this path - persisting xp too is a deliberate
// fix, otherwise levels would never survive a restart).
// Kill/death/headshot/vehicle counts of the match, kept in memory and written with its xp/money: one UPDATE per player
// per match instead of up to 3 per kill. A leave, a disconnect and a clean stop all pass here; a crash loses the match.
function addStats(user, delta) {
  const s = user.matchStats || (user.matchStats = { kills: 0, deaths: 0, headshots: 0, vehicles: 0 });
  for (const k in delta) s[k] += delta[k];
}

function applyMatchEnd(db, user, points = 0, room = null) {
  const [xpBonus, dinarBonus] = boosterBonus(user.inventory);
  // Supermaster room (Player.cs): +5% XP for everyone, +10% dinar for its master if they own CC02.
  const sm = room?.supermaster ? [0.05, room.players.get(user.sessionId)?.slot === room.master && ownsItem(user.inventory, 'CC02') ? 0.1 : 0] : [0, 0];
  const expRate = 1 + premiumXpBonus(user.premium) + xpBonus + sm[0];
  const dinarRate = 1 + dinarBonus + sm[1];

  const xpEarned = Math.ceil((20 + points * 4 * expRate) * GameConfig.expRate);
  const moneyEarned = Math.ceil((50 + points * 3 * dinarRate) * GameConfig.dinarRate);

  const oldLevel = levelForXp(user.xp);
  user.xp += xpEarned;
  user.money += moneyEarned;
  const newLevel = levelForXp(user.xp);

  let levelUp = null;
  if (newLevel > oldLevel) {
    const bonusMoney = (newLevel - oldLevel) * GameConfig.levelUpMoneyReward;
    user.money += bonusMoney;
    levelUp = { newLevel, xp: user.xp, bonusMoney };
    // lazy: referral.js requires this file
    require('./referral').onLevelUp(db, user.id, newLevel).catch((err) => console.error('referral reward failed:', err.message));
  }

  // Relative, not absolute: absolute writes issued in sequence can land out of order and overwrite a newer balance.
  const moneyGained = moneyEarned + (levelUp ? levelUp.bonusMoney : 0);
  const s = user.matchStats || { kills: 0, deaths: 0, headshots: 0, vehicles: 0 };
  user.matchStats = null;
  db.query(
    'UPDATE user_details SET xp = xp + ?, money = money + ?, kills = GREATEST(0, CAST(kills AS SIGNED) + ?), deaths = deaths + ?, ' +
      'headshots = headshots + ?, vehicles_destroyed = vehicles_destroyed + ? WHERE id = ?',
    [xpEarned, moneyGained, s.kills, s.deaths, s.headshots, s.vehicles, user.id]
  ).catch((err) => console.error('applyMatchEnd: failed to persist xp/money/stats:', err.message));

  return { xpEarned, moneyEarned, levelUp };
}

module.exports = {
  PREMIUM,
  GameConfig,
  levelForXp,
  xpForLevel,
  suitableLevel,
  premiumXpBonus,
  loadGameConfig,
  loadUserDetails,
  effectivePremium,
  checkPremiumExpiry,
  applyMatchEnd,
  addStats,
};
