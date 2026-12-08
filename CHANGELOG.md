# Changelog

What changed between releases, for server operators. Each release is a git tag `vX.Y.Z`;
apply the new `sql/` patches it lists before starting the new code (`schema_version` tells you where your DB is).

## Unreleased

- Website: white-label. Page titles, logo and home page show the server name (`WR_SERVER_NAME`) instead of "WarRock".
- Maps: new `sql/20-maps-client22.sql` first. Map ids 37-39 are now the ones client 22 has (BlocHalloween, X-Velruf, Grendel) and the dump's rows 40-43, maps the client lacks, are gone.
- The engine now targets an unmodified client 22: the client mod (`tools/client22-mod`) left this repository, and so did `sql/19` (weapons that need a modded items.bin; 15, 16 and 19 stay unused). The server name comes from `WR_SERVER_NAME` (default `My Server`, was `Spain`). `/giveitem` and `/giveroom` show the item at once, without a reconnect.
- Bans: new `sql/18-ban-reason.sql` first. `/ban` and `/tempban` store the reason; a banned player can still sign in on the website but only sees an "account banned" page (until when, reason, level, clan), and a ban drops the account's unused game session and website token at once. Only the clan master can rename the clan (CB02). 5 wrong coupon codes in 10 minutes, or 5 wrong room passwords in a minute, refuse every code/password until the window ends.
- Security: uploaded clan emblems are fully decoded (PNG, uncompressed BMP; JPEG no longer accepted) and rebuilt as a 32x32 BMP, so only pixels reach the game clients; emblems uploaded earlier are rebuilt at startup (or fall back to the gallery). Uploads may now be up to 1024 px per side.
- Security: Auth's internal channel (5012) listens on 127.0.0.1 unless `WR_INTERNAL_HOST` is set, and refuses any other address with the default `GAME_SERVER_KEY`. **Docker: add `GAME_SERVER_KEY` to `docker/.env`** (see `.env.example`). The website stops reading a request body over its limit (an endless body used to fill the game server's memory) and, with `WR_TRUST_PROXY=1` behind a reverse proxy, takes the client IP from `X-Forwarded-For` and sets a `Secure` cookie on HTTPS.
- Security: client packets with more than 128 fields or a field over 256 characters disconnect (some fields are relayed to other players' clients); game packets before Authorization and a second Authorization on one connection are ignored; a player can no longer create two clans at once (game + website) for one charge.
- Referral: "Invited by" at registration; every level the invited player gains gives both 3 days of Bronze premium (max 3 rewarded invites per inviter, none for accounts sharing an IP). New `sql/17-referral.sql` first.
- Vehicles and artillery (Urban Ops / Battle Group): enter, change seat, leave, repair, damage to and from vehicles, destruction kills the crew, respawn after the vehicle's interval (#5). Vehicles also take environment damage (crashes, by vehicle in water: ships unharmed, every land and air vehicle destroyed at once, the crew dies with it. Run over by a vehicle: the kill goes to the driver (found from the UDP vehicle frames), no friendly fire. A client that loads the map late is sent the Spawn of the players already in (their class), which it had dropped). Drowning: 25% of the health per second with an empty breath bar (the client sends a Heal tick, no damage of its own). Data from the existing `vehicletypes`, `vehicleseats`, `vehicleweapons`, `map_vehicles` tables.

- Auth gives each game server the first free id (21 and 102 skipped: client 22 shows 21 as the trainee server and hides 102), not an ever-growing counter.

- Conquest (mode 3, #4): 999 tickets per team falling with time, slowed by the flags held; the enemy base opens after 5 minutes; a team without flags loses. Flags: capture (156), 3 points for a first capture, flags and points in the scoreboard and the end-of-match table (#4, Conquest not finished). A client that loads its map late is now sent the spawns, flags and vehicle seats it missed.

- Development: `WR_HOTRELOAD=1` reloads the game logic on file change; GM room commands `/tickets`, `/flag`, `/sethp`.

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
