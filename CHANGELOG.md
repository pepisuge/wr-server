# Changelog

What changed between releases, for server operators. Each release is a git tag `vX.Y.Z`;
apply the new `sql/` patches it lists before starting the new code (`schema_version` tells you where your DB is).

## Unreleased

- Docker: `WR_RUNTIME=bun` in `docker/.env` runs both servers on Bun 1.4 instead of Node, same code. In a 16-player relay bench on real UDP sockets Bun used about half the CPU per frame (12-20 us vs 23-35 us); latency gain is microseconds, not the network's milliseconds. Default stays `node`; switching back is that one line plus `up -d`.
- Docker: container logs are rotated (3 files of 10 MB per service) instead of growing forever. Takes effect when the containers are recreated (`up -d`).
- New `sql/22-anticheat-reviews.sql` first (anticheat strikes are not stored without it). Anticheat: 3 strikes within a minute no longer kick the player. They are flagged for review instead, without being told, and the session's strikes go to the new `anticheat_reviews` table. GMs get a whisper and judge with `/reviews`, `/review <id>` and `/reviewed <id>`, then ban as usual. Hits are still checked at once.
- Kills, deaths, headshots and destroyed vehicles are written once per player at the end of the match (with its XP and money) instead of up to 3 queries per kill. Leaving, disconnecting and a clean stop still save them; a crash loses the stats of the running match.
- GM command `/setgm <player|id> <0|1>`: grants or removes GM at once. Only the account ids in the new `WR_GM_OWNERS` env var may use it (unset = nobody, as before).
- Game log: every 30 s during a match, one `[net]` line per player: TCP ping (last and max), UDP frames relayed in/out per second, KB/s and dropped frames. Few or no relayed frames means the clients are talking peer-to-peer. The UDP relay no longer makes a syscall per frame outside debug, and decodes each frame once.
- `[net]` line, more detail for "the opponent appeared late" reports: distinct movement frames per second, the longest gap between two of them as the server saw it (`gap max`), gaps over 250 ms (`stalls`), drops by reason and UDP sub-commands the relay does not forward (`unknown`, first sample logged once). The copy of a frame the client sends for each opponent is now decoded and checked once instead of once per opponent (~6x less CPU per frame).
- Passwords: new `sql/21-password-salt.sql` first (registration and the rehash fail without it). Hashes use scrypt at OWASP's minimum cost with a 128-bit salt; older hashes keep working and are rehashed at the next login, game or website. A wrong username gets the same answer and the same delay as a wrong password. Besides 5 failures per IP, 20 failures on one account from any IP lock that account for 5 minutes. New website passwords need 8-16 characters.
- The upstream submodule is gone: run `node node/tools/fetch-upstream-db.js` once (it downloads the two DB dumps, pinned and SHA-256 checked, into `sql/upstream/`) instead of `git submodule update --init`. Docker mounts them from there.
- Website: `GET /status` returns `{ name, online, players }` as JSON with CORS open, so a separate static site can show whether the server is up (online = Auth accepts it) and how many players are in game.

## v0.2.0 (2026-12-08)

The engine now targets an **unmodified client 22**: client mods are no longer part of this repository.

### Upgrading from v0.1.0
- Apply `sql/17-referral.sql`, `sql/18-ban-reason.sql` and `sql/20-maps-client22.sql`, in this order (15, 16 and 19 are unused).
- Docker: add `GAME_SERVER_KEY`, `AUTH_DB_PASSWORD` and `GAME_DB_PASSWORD` to `docker/.env` (see `.env.example`). The servers now connect as `wr_auth` / `wr_game` with only the grants they need (#88). `docker/db-users.sh` creates those accounts only on a new database volume: on an existing one, run it once by hand.
- The server name comes from `WR_SERVER_NAME` (default `My Server`). The hardcoded `Spain` is gone.
- The website goes behind an HTTPS reverse proxy: set `WR_TRUST_PROXY=1` there.

### Game
- Vehicles and artillery (Urban Ops / Battle Group, #5): enter, change seat, leave, repair, damage to and from vehicles. Destruction kills the crew, and vehicles respawn after their interval. Vehicles also take crash and water damage: ships are unharmed, and land and air vehicles are destroyed at once with their crew. A player run over by a vehicle counts as a kill for the driver, with no friendly fire. Data comes from the existing `vehicletypes`, `vehicleseats`, `vehicleweapons` and `map_vehicles` tables.
- Drowning: an empty breath bar costs 25% of the health per second.
- Conquest (mode 3, #4): 999 tickets per team, falling with time and slowed by the flags a team holds. The enemy base opens after 5 minutes, and a team with no flags loses. Flag captures (156) score 3 points for a first capture and show in the scoreboard and the end-of-match table.
- A client that loads its map late now gets the spawns, flags and vehicle seats it missed.
- Maps: ids 37-39 match client 22 (BlocHalloween, X-Velruf, Grendel). The dump's rows 40-43, maps the client lacks, are gone.
- Referral: players can enter "Invited by" at registration. Each level the invited player gains gives both players 3 days of Bronze premium, up to 3 rewarded invites per inviter and none for accounts that share an IP.
- Bans: `/ban` and `/tempban` store a reason. A ban drops the account's unused game session and website token at once.
- Only the clan master can rename the clan (CB02).
- `/giveitem` and `/giveroom` show the item at once, without a reconnect.
- Auth gives each game server the first free id. It skips 21, which client 22 shows as the trainee server, and 102, which it hides.

### Security
- Auth's internal channel (5012) listens on 127.0.0.1 unless `WR_INTERNAL_HOST` is set, and refuses any other address while `GAME_SERVER_KEY` is still the default.
- The website stops reading a request body over its limit. Behind a proxy with `WR_TRUST_PROXY=1`, it takes the client IP from `X-Forwarded-For` and marks the cookie `Secure` on HTTPS.
- A client packet with more than 128 fields, or with a field over 256 characters, disconnects the client. Game packets sent before Authorization are ignored, and so is a second Authorization on the same connection.
- A player can no longer create two clans at once, in game and on the website, for a single charge.
- 5 wrong coupon codes in 10 minutes, or 5 wrong room passwords in a minute, lock out codes or passwords until the window ends.
- Clan emblem uploads are fully decoded (PNG or uncompressed BMP; JPEG is no longer accepted) and rebuilt as a 32x32 BMP, so only pixels reach game clients. Emblems uploaded earlier are rebuilt at startup. Uploads can now be up to 1024 px per side.

### Website
- White-label: page titles, the logo and the home page show the server name.
- Banned accounts can still sign in, but only see an "account banned" page with the end date, reason, level and clan.

### Development
- `WR_HOTRELOAD=1` reloads the game logic when a file changes.
- New GM room commands: `/tickets`, `/flag`, `/sethp`.

## v0.1.0 (2026-11-16)

First tagged release: everything up to here.

### Database
- Patches `sql/03` to `sql/14`; `sql/12` adds `wres2.schema_version`, and the game server warns at boot when the DB is behind.

### Game
- Rooms: create/join/leave, teams and slots, master handover, kick, votekick (#50), autostart (#49), settings.
- Modes: Explosive, TDM, FFA with round timer, scoreboard and match-end rewards.
- Chat: lobby, room, team (#51), clan, whispers; no impersonation, limits, `/notice` popup (#35); English system messages (#45).
- Items: shop and coupons stored atomically (#32), XP/dinar boosters (#52), renewal and supermaster CC02 (#53),
  rename CB01 and kill/death reset CB03 (#54, #55), stamina and scopes buyable (#57), mines that spare their owner (#56).
- Bleeding under 300 HP unless owning CH01 (#58).
- Clans: website management, clan wars with results and ranking, emblems (#36, #37); client mod installer (#38).
- GM commands, anticheat alerts, `/strikes`, `/tempban`, room control (#40).

### Security
- Game login only for sessions the auth server announced; internal channel key; UDP handler that never throws (#13).
- Failed-login throttle, single-use sessions (#18); scrypt passwords, connection and packet limits (#29).
- UDP sessions tied to their network endpoint (#28); damage validation (#27); server-side anticheat (#39).

### Operations
- `LOG_LEVEL` (#30), graceful shutdown (#31), `WR_PATCH_VERSIONS` (#47), tests for rooms and shop in CI (#48).
- Supervisor `node tools/supervise.js` restarts a server that exits or stops answering; Docker `restart: unless-stopped` (#67).
- Code comments trimmed to the why; findings moved to `docs/protocol/` (#70-#74).
