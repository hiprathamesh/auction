# IPL Auction Arena

A self-hosted multiplayer IPL auction and T20 league game. One person runs the Node.js server and friends join from their browsers using a room code or invite link. The server controls bids, squads, timers, match results, and tournament progression.

## Requirements

- Node.js 22.13 or newer; Node.js 24 LTS is recommended.
- npm.
- Python 3 for regenerating the player database and running the full test suite.
- A stable host connection. Friends need a browser and access to the host's local network or HTTPS tunnel.

## Run the production build

From the project directory:

```powershell
npm ci
npm run build
npm start
```

Open `http://localhost:4173`. Create a room, choose a franchise, and share the invite link or five-character room code. The host is a player and must also mark themselves ready.

The server listens on `0.0.0.0:4173` by default. For a Cloudflare Tunnel, point the tunnel at `http://localhost:4173` and share your HTTPS subdomain. Your existing tunnel does not need to change. You may set `PORT` and `HOST` before starting the server; for example, `HOST=127.0.0.1` restricts the listener to the host machine while still allowing a local tunnel.

The room code controls entry to the game; anyone with the code can try to join. Seat and host recovery credentials are separate private secrets. Socket origin restrictions can be enabled with `ALLOWED_ORIGINS`, a comma-separated list of full origins such as `https://your-game.example.com,http://localhost:5173`. If this variable is not set, origins are unrestricted to keep local and tunnel setups simple. Apply any Cloudflare access restrictions separately if desired.

## Reconnect, host recovery, and saved rooms

The server binds a seat to an opaque HttpOnly browser cookie. Refreshing or reconnecting restores the seat while the room exists. Taking over the seat in another tab or device replaces the older connection. An invite link and public user ID do not grant control of another seat. The app can recover older browser-stored credentials during the upgrade and clears them after attaching the seat to the cookie.

If you joined with an identity, sign in with the same ID and PIN on another device. Under **Your active rooms**, choose your franchise and confirm **Continue with my seat**. The server restores your existing squad, purse, and progress. This does not require the original invite link, browser storage, or a host recovery code. Guests can reconnect in their original browser using the room link and cookie.

The host can open **Host recovery and transfer** in the game, save the private recovery code, generate a new code, or transfer host control to a connected player. Anyone who has both the room code and recovery code can reclaim the host seat, so keep the recovery code private. After recovery or transfer, the old recovery code is invalidated.

Rooms are held in memory by default. A server restart therefore ends existing games unless optional checkpoints are enabled. In PowerShell:

```powershell
$env:ROOM_CHECKPOINTS = '1'
npm start
```

Checkpoints are written locally to `.local/rooms/`, which is ignored by Git. Set `ROOM_DATA_DIR` to use another directory. Checkpoints contain game state and credential verifiers, so keep that directory private. When restored, auctions and active tournament simulations are paused for the host to resume. A restored live match may replay some animation from the most recent checkpoint; completed results are not counted twice. Checkpoint write failures are logged, and local checkpointing cannot guarantee recovery from every disk or power failure.

Checkpoint files are written in the background and replaced atomically. The service finishes queued writes on a normal shutdown. With checkpointing enabled, the bid acknowledgement waits for the checkpoint write. If the write fails, the live room reports that restart recovery may be incomplete.

Once a room has completed matches, its current state file references scorecards that are written once to a room-specific directory. Back up the whole room data directory together. The server can still load the original single-file checkpoints. A rollback to a release that predates compact checkpoints can load the last original file for that room, if present.

Completely disconnected rooms expire after 24 hours by default. Set `ROOM_IDLE_HOURS` to a value from 1 to 168 to change the grace period. `MAX_ROOMS` controls the room limit (default 100, maximum 1000). Expiring a room also removes its checkpoint.

The first restart after upgrading from the previous in-memory version ends any currently active game. Start the upgraded server between sessions; old browser sessions do not contain the new private reconnect credentials and will need to join a new room.

## Identity, Hub, and recorded seasons

The **Identity** tab lets a person register or return with a unique ID (4–32 lowercase letters and digits, starting with a letter) and a four-digit PIN. A persistent, HttpOnly browser cookie keeps them signed in for 30 days. The PIN is stored as a salted scrypt hash, and repeated wrong attempts lock the ID for 15 minutes. A four-digit PIN is convenient for friends but has limited entropy; do not reuse a sensitive PIN. People can still play anonymously. Display names remain flexible from room to room, while the ID links the same person across seasons.

An identified host can enable **Record this season** in the lobby settings. When the season completes, the server saves it automatically; test seasons with the toggle off remain temporary. Identified participants find their own seasons at `/s`, and the host who recorded a season can delete it from its detail page. Anonymous participants stay in the scorecards under their display names, without a profile link. The Hub also links to people previously played with and to player profiles. `/p` lists all players; `/p/<player-id>` aggregates their performance across **all** recorded seasons; `/u/<user-id>` shows a registered manager's linked seasons and squads. Signed-in users can open profiles and season details by direct URL, even for seasons outside their Hub. The season page at `/s/<number>` includes XIs, standings, scorecards, auction results, and season statistics. Batting averages count outs in regular match innings; super-over numbers are excluded.

Opening an existing season archive builds the manager profile and player match log indexes one season at a time. This can add time to the first release check and uses extra SQLite space. The original season snapshots stay intact. Profile and log reads check season visibility at query time.

The archive and identities live on the server in separate SQLite databases: `.local/seasons.sqlite` and `.local/identities.sqlite` by default. Both persist across restarts and are ignored by Git. `SEASONS_DB_PATH` sets the season database path; the identity database lives beside it. Room checkpoints can be stored separately with `ROOM_DATA_DIR`. Back up both SQLite databases using a consistent online backup or while the service is stopped. The VM release process makes a backup before each code deployment, but independent off-VM backups are still advisable.

Older season snapshots have display names but no verified identity IDs. After a person registers, the server owner can link an exact historical display name with `node scripts/link_season_identity.js <season-id> <display-name> <registered-id>` while using the same `SEASONS_DB_PATH` as the running server. Do this only with the person's consent or a reliable match; the command updates both the snapshot and indexed statistics. `scripts/season_portability.js` exports or imports one season without copying a live database. The legacy server owner key is still accepted by the deletion API for server administration, but ordinary hosts delete their newly recorded seasons through their own signed-in session.

## Oracle VM deployment

The VM uses `ops/auction-arena.service` with data and releases under `/home/ubuntu/projects/auction-arena`. Its `current` symlink selects the active release, `runtime/` contains Node.js, and `data/` holds persistent state. Cloudflare Tunnel serves `https://auction-vm.nik.am.in` from the loopback listener on port 4173. A successful **Quality checks** workflow on a push to `main` triggers **Deploy to Oracle VM**. GitHub builds the production bundle and dependencies on its runner, then streams the release over SSH. The VM deploy key is restricted to the fixed `ops/receive-release.sh` command. That command backs up the databases, switches releases, restarts the service, and checks health. If a release fails, it restores the previous release and database backups. Persistent archives, identities, owner keys, room checkpoints, and the tunnel token are outside the release directory and are never shipped to GitHub.

GitHub Actions uses the `VM_DEPLOY_HOST` repository variable and the `VM_DEPLOY_PRIVATE_KEY` and `VM_A1_KNOWN_HOSTS` secrets. The corresponding public key is installed in the VM's `ubuntu` authorized keys with `/usr/local/bin/auction-receive-release` as its forced command. Pushes may briefly restart live rooms. Checkpointing lets the host resume after a restart.

The production journal includes minute-by-minute `auction-reliability` summaries when there is room activity or elevated event-loop delay. They include checkpoint timings, room resyncs, seat connections, and bid outcomes by transport. Room and seat aliases are pseudonymous and reset when the process restarts.
## Development and checks

Start the development client and game server together in one terminal.

```powershell
npm run dev
```

Open `http://localhost:5173`. Vite starts the game server on loopback port 4173 by default. To run the backend independently, start `npm run dev:server` first and Vite will reuse it. Restart the process running the backend after editing server code. For remote play, use the production build on port 4173.

```powershell
npm run check
npm run lint
npm run format:check
npm test
npm run build
npm audit
npm run analyze:simulation -- 5000
```

Run `npm run benchmark` for local performance comparisons. It builds the production client, times compact bid broadcasts and profile queries with synthetic data, then runs three cold loads against a temporary loopback server. Chromium uses a 390 × 844 viewport, 4× CPU slowdown, 140 ms emulated latency and 200 KB/s download. The app serves its own font files. Form time marks when the display-name input enters the DOM. Online time marks when the connection indicator changes. HTML, game bundles, fonts and logos are reported separately as encoded body bytes. The synthetic bid uses short user IDs, so production bytes vary with names and IDs. Run `node --test tests/performance.test.js` to check packet sizes and decoded snapshots, including late purchases and innings boundaries. These numbers exclude real tunnel routing and geographic latency.

The tests use isolated loopback servers, simulated seasons, and a headless browser. If a local Chromium/Chrome installation is unavailable, install Playwright's browser with `npx playwright install chromium`. The simulation analysis compares identical teams using repeatable seeds and reports pre-super-over ties. GitHub Actions runs the checks on Windows and Linux. The scoped `ws` override in `package.json` supplies a patched WebSocket release to Engine.IO Client while its dependency range remains on `~8.21.0`.

## Game rules

- Up to ten people can manage unique franchises. There are no bot teams.
- The database contains 287 active-pool players and 68 optional legends. Settings include the purse, timer, rating visibility, legend purchase limit, bid multipliers, Right to Match, Player Retain, and trades.
- Right to Match follows the identified manager who held the player in the latest recorded season's final squad, even if the manager changes franchise. The option expires after one season and costs the final winning bid when exercised.
- With Player Retain enabled, managers can select up to the host's limit of one to three eligible players in the lobby. Those players join their squads for free and skip the auction. Retaining a player makes them ineligible for retention in the next recorded season. They remain eligible for RTM.
- On an opening bid, the base price counts as the first step: for example, ×2 bids the base plus one increment. After bidding begins, ×2 adds two increments to the current bid. Increments follow the price ladder and may change at its thresholds.
- Squads hold at most 25 players, including at most eight overseas players. A starting XI has at most four overseas players and four legends. Managers choose five to seven bowlers, a batting order, tactics, bowling priorities, and an optional Super Over lineup. Qualifiers can update their plans before the playoffs and finalists can update theirs before the final.
- Two or three teams play a league-only season; four or more teams also play the four-team IPL-style playoff bracket. Each league pairing meets twice.
- A fair toss gives the winning manager three seconds to choose whether to bat or bowl first. If time expires, the server makes a random choice.
- The simulation uses phase-specific delivery probabilities, player skills, and chase pressure. Both teams share the fixture's scoring conditions. Tied matches play Super Overs until a winner emerges. The match remains seedable, and recorded results include the toss, engine and rating versions, and match plans.
- Compact auctions are the default for new rooms. They scale to the number of teams and draw from repeat demand in the three recorded auctions and role coverage. The host can select the full pool or open supplementary rounds after the main auction.
- The host can pause or end the auction, resume remaining or unsold lots, and skip match animation without changing the generated result.

## Player data

`data/auction_players_list.txt` defines the active pool and auction-set order. `data/players.json` is the runtime database. Ratings, base prices, roles, and nationality flags are game-balancing estimates. Franchise RTM associations are used for in-progress auctions saved before season-based RTM.

Manual role, price, preferred position, RTM, and portrait changes belong in `data/player-overrides.json`, keyed by player ID. The batting and bowling ratings there serve as starting estimates. After applying the simulation profile, `battingBoost` adds points to survival, rotation, and hitting, and `bowlingBoost` adds points to prevention, wickets, and control. The simulation profiles use [Cricsheet IPL delivery data](https://cricsheet.org/downloads/) and [Cricsheet player identifiers](https://cricsheet.org/register/) under the Open Data Commons Attribution License. Active estimates use 2023–25 IPL data where available, and legends use a three-season IPL peak. Players with sparse data rely more on role estimates. To regenerate the profile file, run `python scripts/build_simulation_ratings.py <IPL JSON zip> <People CSV>`. After updating the source list, profiles, or overrides, regenerate the runtime database:

```powershell
python scripts/build_player_db.py
```

The generator reports classifications that rely on heuristics and players without RTM assignments. Review newly added players, especially their role and overseas status. Restart the server after changing player data. The portrait fetcher stores attribution and updates the overrides file so downloaded portrait metadata survives regeneration.

## Project layout

```text
server/index.js             HTTP, socket connection, and room sessions
server/handlers/            Auction, trade, lineup, and tournament actions
server/game.js              Room state, auction lifecycle, standings, and playback
server/roomWire.js          Compact room updates and recent update replay
server/cricket.js           Seedable ball-by-ball simulation and fixtures
server/checkpoints.js       Optional local room recovery
server/seasons.js           Persistent season snapshots and indexed statistics
server/identity.js          ID, PIN, and browser-session storage
server/playerDatabase.js    Runtime data validation
src/screens/                Lobby, auction, squads, lineup, and simulation screens
src/archive/                Season history and scorecards
src/hub/                    Hub and player/manager profiles
src/components/             Shared interface components
shared/rules.json           Shared franchises, limits, and bid ladder
data/                       Player source, overrides, and runtime database
scripts/                    Database and portrait tools
tests/                      Engine, socket, recovery, browser, and season checks
```
