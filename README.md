# wr-server

[![CI](https://github.com/pepisuge/wr-server/actions/workflows/ci.yml/badge.svg)](https://github.com/pepisuge/wr-server/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/pepisuge/wr-server)](https://github.com/pepisuge/wr-server/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Open-source private server for **WarRock** (2008 FPS), written in plain Node.js (CommonJS, no build step).
Two processes: `auth-server.js` (login / server list) and `game-server.js` (rooms, shop, clans, matches).

> **Not affiliated with, endorsed by or connected to the owners of WarRock or its publishers.**
> All trademarks belong to their respective owners. This repository contains **no game client, assets or
> game data files** and never will; you need your own legitimate copy of the client. Educational / preservation project.

## Project status

> [!IMPORTANT]
> Estimated completion per area, measured against the real client (**client 22 (20081102)**). Last update: **2026-12-08**.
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
| **Clan system** | `████████▌░` 85% | create, join/leave, ranks and clan rename (master-only), members, clan chat, emblems in lobby and rooms (gallery or upload), clan wars declared from the site (challenge, then accept or decline) with results, points and ranking | clan cycle in the real client's windows, native client dialogs ([#12](https://github.com/pepisuge/wr-server/issues/12)) |
| **Shop & inventory** | `█████████░` 90% | buy (atomic, prices equal the client), renewal, equipment and loadouts, coupons (5 wrong codes per 10 minutes), item use (nickname change, K/D reset), PX items (stamina, scopes, extra clips, bandage, boosters, supermaster) | random/gift boxes and packages (no client data) |
| **Progression** | `█████████░` 90% | XP, levels, level-up rewards, premium, all XP/dinar boosters, supermaster bonus | |
| **Anti-cheat (server side)** | `████████▌░` 85% | loadout, hit rate, knife range, attacker slot, connection/packet limits; speedhack (client clock and speed), teleport, superjump, no fall damage, OPK, hits ignored after a teleport until respawn; strikes, auto-kick, GM alerts | ammo, per-weapon fire rate, aim statistics, vehicles ([#41](https://github.com/pepisuge/wr-server/issues/41)); wallhack needs map geometry |
| **GM tools** | `█████████░` 90% | moderation (kick, mute, ban, temporary ban, warn), economy and items, room control (take/set master, unlock start, close, end, extend), match control (tickets, flags, health), info, anticheat strikes; development hot reload | |
| **Website** | `███████▌░░` 75% | registration with "invited by" referral (premium days on level-up), login, sign-on from the game, clan management, emblem gallery and upload (decoded and rebuilt server-side, only images get through), "account banned" page with reason and end date, clan war declaration, clan ranking, `/status` JSON (online, players) for an external site | HTTPS setup, final design |

**Overall: ~85%.** Open work is tracked in the [issues](https://github.com/pepisuge/wr-server/issues); protocol findings go to [`docs/protocol`](docs/protocol/index.md).

## Quick start
```bash
cd node && npm install
# MariaDB with two databases: masterserver (login) and wres2 (game); schemas come from the upstream reference + ./sql
node auth-server.js
node game-server.js
```
First download the upstream dumps (schema and reference data, not redistributed here): `node node/tools/fetch-upstream-db.js` puts them in `sql/upstream/`.
Without Docker: load `sql/upstream/LoginServer.SQL` and `GameServer.SQL`, then every `sql/*.sql` into `wres2`, in numeric order (15, 16 and 19 are unused).
**Warning:** the upstream dumps contain `USE` + `DROP TABLE`, so they wipe an existing `masterserver`/`wres2`; back up first.

With Docker (from the repo root, after the download above and `cp docker/.env.example docker/.env`):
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
| `WR_SERVER_NAME` | name shown in the server list (default `My Server`) |
| `WR_GM_OWNERS` | account ids (comma-separated) allowed to grant or remove GM with `/setgm`; unset = nobody, `is_gm` only from the DB |
| `GAME_SERVER_IP` | IP announced when Game registers (the server list itself uses the address the client reached Auth on) |
| `GAME_SERVER_KEY` | shared Auth/Game key for the internal channel: **change it** on any reachable host (required by Docker) |
| `WR_INTERNAL_HOST` | address Auth's internal channel (5012) listens on (default `127.0.0.1`); any other value needs a non-default `GAME_SERVER_KEY` |
| `WR_PATCH_URL` | patch base URL sent to the launcher (default `http://<auth address>/wr/`); the server only answers the patch check, serving the files there (`version.txt`, patch zips) is up to you, with any static HTTP server |
| `WR_PATCH_VERSIONS` | version.cfg values echoed to the launcher, `Format,Launcher,Updater,Client,Sub,Option` (default `0,10,15,22,0,0` = client 22) |
| `WR_SERVER_TYPE` | server type sent in the list (client 22 test: 65..70) |
| `WR_RUNTIME` | Docker only: `node` (default) or `bun` to run both servers on Bun with the same code (about half the CPU per relayed UDP frame in our bench); CI tests both |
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

## Client

Players use their own unmodified client 22 (20081102: the build to look for), pointed at the server through the hosts file (`login.warrock.net`). Client mods are not part of this repository.

## Contributing
Humans and AI agents are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md). Use the issue templates for bugs and ideas.

## Credits
The protocol and gameplay logic were ported from community emulators, used as a *specification*:
[sweetriverfish/WarRock-Chapter-1-Server](https://github.com/sweetriverfish/WarRock-Chapter-1-Server) (its DB dumps are downloaded at setup, pinned to one commit and checked; not modified, not redistributed)
and ToXiiC Core by ToXiiC (<https://toxiicdev.net>, not included here). Thanks to their authors.

## Supporting the project
Donations are voluntary gifts toward hosting and development costs; nothing is sold. As a thank-you, supporters may receive
in-game **Premium** (XP / dinar bonus only: no weapons, no combat advantage). See [SUPPORT.md](SUPPORT.md).

## License
[MIT](LICENSE). Third-party code keeps its own licenses.
