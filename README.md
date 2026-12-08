# wr-server

Open-source private server for **WarRock** (2008 FPS), written in plain Node.js (CommonJS, no build step).
Two processes: `auth-server.js` (login / server list) and `game-server.js` (rooms, shop, clans, matches).

> **Not affiliated with, endorsed by or connected to the owners of WarRock or its publishers.**
> All trademarks belong to their respective owners. This repository contains **no game client, assets or
> game data files** and never will; you need your own legitimate copy of the client. Educational / preservation project.

## Project status

> [!IMPORTANT]
> Estimated completion per area, measured against the real client (**Client 22**). Last update: **2026-12-08**.
> "Done" means tested live with the real client, not only ported. Gaps link to their issue.

| Area | Progress | Works | Missing |
|---|---|---|---|
| **Login server** | `█████████▌` 95% | login, server list (first free server id, skipping the client's special ids 21 and 102), launcher patch check, session handoff to Game, brute-force throttle, scrypt passwords, bans and temporary bans with a reason, website sign-on token, configurable patch versions | |
| **Game server core** | `█████████▌` 95% | authorization, channels, ping/liveness, UDP relay with endpoint checks, packet size limits, no game packets before authorization, graceful shutdown, supervisor with a port liveness check, late map loaders (state replayed when the map is loaded) | |
| **Lobby system** | `████████▌░` 85% | channel select, room list and paging, user list, invites, quick join | |
| **Room system** | `██████████` 100% | create/join/leave, teams and slots, master handover (also by GM), kick, votekick, autostart, settings (map, mode, rounds, ping), room password (5 wrong tries a minute), GM spectator, GM-unlocked start, own clan emblem | |
| **CQC** (infantry) | `████████▌░` 85% | Explosive, Free-for-All, Team Deathmatch, per-weapon damage, heal, adrenaline, stamina, mines and flash mines (enemies only), medic/ammo boxes, bleeding under 300 HP and bandages, artillery, scoreboard, XP/dinar | damage falloff ([#9](https://github.com/pepisuge/wr-server/issues/9)) |
| **Urban Ops** | `████████▌░` 85% | everything in CQC; vehicles (enter, seats, vehicle weapons, damage, destruction and respawn, repair, crashes, water, run over), fixed guns and artillery; flags with capture; Conquest (tickets falling with time and flags) | Conquest end of match and 5-minute base lock not tried live, tick countdown fields; a rider cannot leave a destroyed vehicle alive; some map vehicles are missing from `vehicletypes` |
| **Battle Group** | `████████░░` 80% | everything in Urban Ops on the Battle Group maps | as Urban Ops; Total War (no Siege War map in client 22) |
| **Chat system** | `██████████` 100% | lobby, room, team, whisper, clan chat, mute, notice popup, English system messages, impersonation/length/rate limits | |
| **Clan system** | `████████▌░` 85% | create, join/leave, ranks and clan rename (master-only), members, clan chat, emblems in lobby and rooms (gallery or upload), clan wars declared from the site (challenge, then accept or decline) with results, points and ranking; in game through the CLAN button (client mod) | accept/decline not tried live, native client dialogs ([#12](https://github.com/pepisuge/wr-server/issues/12)) |
| **Shop & inventory** | `█████████░` 90% | buy (atomic, prices equal the client), renewal, equipment and loadouts, coupons (5 wrong codes per 10 minutes), item use (nickname change, K/D reset), PX items (stamina, scopes, extra clips, bandage, boosters, supermaster), weapons client 22 ships locked (MAC10 in the shop; Javelin, medic kits, Flash Bang 2 by GM or site) | the unlocked weapons not tried live ([#60](https://github.com/pepisuge/wr-server/issues/60)), random/gift boxes and packages (no client data) |
| **Progression** | `█████████░` 90% | XP, levels, level-up rewards, premium, all XP/dinar boosters, supermaster bonus | |
| **Anti-cheat (server side)** | `████████▌░` 85% | loadout, hit rate, knife range, attacker slot, connection/packet limits; speedhack (client clock and speed), teleport, superjump, no fall damage, OPK, hits ignored after a teleport until respawn; strikes, auto-kick, GM alerts | ammo, per-weapon fire rate, aim statistics, vehicles ([#41](https://github.com/pepisuge/wr-server/issues/41)); wallhack needs map geometry |
| **GM tools** | `█████████░` 90% | moderation (kick, mute, ban, temporary ban, warn), economy and items, room control (take/set master, unlock start, close, end, extend), match control (tickets, flags, health), info, anticheat strikes; development hot reload | |
| **Website** | `███████▌░░` 75% | registration with "invited by" referral (premium days on level-up), login, sign-on from the game, clan management, emblem gallery and upload (decoded and rebuilt server-side, only images get through), "account banned" page with reason and end date, clan war declaration, clan ranking | HTTPS setup, final design |
| **Client mod** (client 22) | `████████░░` 80% | CLAN button with the site in a game-style window, sign-on, clan emblems from the server (live refresh), installer/uninstaller with checked patches, map ids 37-39 enabled (BlocHalloween, X-Velruf, Grendel) | missing English texts (shop, item use, stamina) and first release ([#43](https://github.com/pepisuge/wr-server/issues/43)); maps 37-39 not tried live ([#61](https://github.com/pepisuge/wr-server/issues/61)) |

**Overall: ~85%.** Open work is tracked in the [issues](https://github.com/pepisuge/wr-server/issues); protocol findings go to [`docs/protocol`](docs/protocol/index.md).

## Quick start
```bash
cd node && npm install
# MariaDB with two databases: masterserver (login) and wres2 (game); schemas come from the upstream reference + ./sql
node auth-server.js
node game-server.js
```
Without Docker: load `WarRock-Chapter-1-Server/Databases/*.SQL` (`git submodule update --init`), then every `sql/*.sql` into `wres2`, in numeric order (15 and 16 are unused).
**Warning:** the upstream dumps contain `USE` + `DROP TABLE`, so they wipe an existing `masterserver`/`wres2`; back up first.

With Docker (from the repo root, after `git submodule update --init` and `cp docker/.env.example docker/.env`):
`docker compose -f docker/docker-compose.yml up -d --build`. Set `SERVER_IP` in `docker/.env` for LAN clients.

Keeping it up: Docker restarts a crashed container and starts the stack again after a reboot (`restart: unless-stopped`); `docker ps` shows `unhealthy` when a port stops answering (Docker does not restart those by itself).
On bare metal run each server under the supervisor, which restarts it when it exits and kills + restarts it when its port stops answering for 3 checks (30 s apart):
`node tools/supervise.js auth-server.js 5330` and `node tools/supervise.js game-server.js 5340` (from `node/`). To start them at boot on Windows, add both commands to a Task Scheduler task "At startup".
Protocol reference: [`docs/protocol`](docs/protocol/index.md), also published at <https://pepisuge.github.io/wr-server/>.

### Configuration
`node/config.json`, overridden by environment variables:

| variable | what |
|---|---|
| `DB_HOST` / `DB_USER` / `DB_PASSWORD` | MariaDB account of this server (Docker: `wr_auth` / `wr_game` from `docker/db-users.sh`; bare metal: create them the same way, see that file for the grants) |
| `GAME_AUTH_HOST` | where Game finds Auth's internal channel (5012) |
| `GAME_SERVER_IP` | IP announced when Game registers (the server list itself uses the address the client reached Auth on) |
| `GAME_SERVER_KEY` | shared Auth/Game key for the internal channel: **change it** on any reachable host (required by Docker) |
| `WR_INTERNAL_HOST` | address Auth's internal channel (5012) listens on (default `127.0.0.1`); any other value needs a non-default `GAME_SERVER_KEY` |
| `WR_PATCH_URL` | patch base URL sent to the launcher (default `http://<auth address>/wr/`) |
| `WR_PATCH_VERSIONS` | version.cfg values echoed to the launcher, `Format,Launcher,Updater,Client,Sub,Option` (default `0,10,15,22,0,0` = client 22) |
| `WR_SERVER_TYPE` | server type sent in the list (client 22 test: 65..70) |
| `WR_MAX_CONN_PER_IP` | open connections allowed per client IP (default 10); raise it behind Docker Desktop or a proxy, where every client shares one IP |
| `WR_WEB_PORT` | website port inside the game server (default 8080, `0` = off); put an HTTPS reverse proxy in front of it on the internet |
| `WR_TRUST_PROXY` | `1` behind that reverse proxy: client IP from the last `X-Forwarded-For` entry (rate limits, referrals), `Secure` cookie on HTTPS; publish the web port on 127.0.0.1 only then |
| `WR_PONG_TIMEOUT_MS` | liveness timeout (raise it while a debugger pauses the client) |
| `LOG_LEVEL` | `debug` logs every packet (chat included) and UDP relay detail; default: connections, errors and warnings only |
| `WR_UDP_DUMP` / `WR_RECORD` | append raw UDP tunnel packets / decoded movement+hit events to a JSONL file |
| `WR_HOTRELOAD` | development: a change in `node/game/` swaps the game logic without restarting (players stay in their rooms; modules holding loaded data or connections, and timers already running, keep the old code) |

Ports: 5330 (login) and 5340 (game) TCP, 5350-5351 UDP, 8080 website (HTTP). **Never expose 5012** (internal channel).

### Checks
`cd node && node tools/test-hardening.js`, `node tools/test-rooms-shop.js`, `node tools/test-vehicles.js` (no DB). With the servers running: `node tools/smoke-login.js <user> <password>`
and `node tools/test-gamesubs.js`. CI runs all of them (the last two against the Docker stack).

## Client mod

Players use the client 22 they already have plus [`tools/client22-mod`](tools/client22-mod/README.md): an installer that turns TRAINING into a CLAN button (the clan website in a game window, signed in from the game login), loads clan emblems from this server and points the client at it. Only our code and a checked recipe of changes are distributed, never game files.

## Contributing
Humans and AI agents are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Use the issue templates for bugs and ideas.

## Credits
The protocol and gameplay logic were ported from community emulators, used as a *specification*:
[sweetriverfish/WarRock-Chapter-1-Server](https://github.com/sweetriverfish/WarRock-Chapter-1-Server) (git submodule, not modified)
and ToXiiC Core by ToXiiC (<https://toxiicdev.net>, not included here). Thanks to their authors.

## Supporting the project
Donations are voluntary gifts toward hosting and development costs; nothing is sold. As a thank-you, supporters may receive
in-game **Premium** (XP / dinar bonus only: no weapons, no combat advantage). See [SUPPORT.md](SUPPORT.md).

## License
[MIT](LICENSE). Third-party code keeps its own licenses.
