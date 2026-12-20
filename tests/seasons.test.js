const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const game = require("../server/game");
const database = require("../data/players.json");
const { createSeasonStore, makeSeasonSnapshot } = require("../server/seasons");
const { createCheckpointStore } = require("../server/checkpoints");
const { startServer, nextEvent, nextRoom } = require("./helpers/server");

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "auction-seasons-"));
  t.after(() => {
    assert.ok(directory.startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function sampleRoom() {
  const token = "A".repeat(43);
  const teams = game.FRANCHISES.slice(0, 2).map((team, i) => ({
    id: `user${i}`,
    name: i ? "Friend" : "Host",
    teamId: team.id,
    teamName: team.name,
    teamShort: team.short,
    teamColor: team.color,
    identityId: i ? "friend44" : "host44",
    credentialHash: crypto
      .createHash("sha256")
      .update(i ? "B".repeat(43) : token)
      .digest("hex"),
  }));
  const room = game.createRoom("ABCDE", teams[0], database);
  game.addUser(room, teams[1]);
  let pool = [...database.players];
  for (const user of room.users) {
    user.squad = game.findBestLegalXI(pool);
    pool = pool.filter(
      (player) => !user.squad.some((chosen) => chosen.id === player.id),
    );
    user.lineup = user.squad.map((player) => player.id);
    user.bowlerIds = user.lineup.slice(0, 5);
  }
  const signing = room.users[0].squad[0];
  room.sold.push({
    player: signing,
    price: 7,
    userId: room.users[0].id,
    teamName: room.users[0].teamName,
    lotNumber: 1,
  });
  room.lotHistory.push({
    lotNumber: 1,
    playerId: signing.id,
    playerName: signing.name,
    set: signing.set,
    result: "SOLD",
    teamName: room.users[1].teamName,
    price: 7,
  });
  const fixture = {
    id: "league-1",
    type: "league",
    round: "League 1",
    homeId: teams[0].id,
    awayId: teams[1].id,
  };
  room.fixtures = [fixture];
  const [home, away] = room.users.map((user) => ({ ...user, userId: user.id }));
  const { result } = game.createLiveEvents(home, away, 1234);
  game.updateStandingsAndStats(room, { ...fixture, ...result });
  room.standings = game.calculateStandings(room);
  room.phase = "complete";
  room.championId = result.winnerId;
  room.completedAt = Date.now();
  return { room, token };
}

async function identify(url, id, pin = "1234") {
  const response = await fetch(`${url}/api/identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, pin }),
  });
  return {
    response,
    cookie: response.headers.get("set-cookie")?.split(";")[0],
  };
}

test("season snapshots persist scorecards and indexed profiles without private room credentials", (t) => {
  const file = path.join(temporary(t), "seasons.sqlite");
  const { room } = sampleRoom();
  const retained = room.users[0].squad[1];
  retained.retained = true;
  retained.purchasePrice = 0;
  const snapshot = makeSeasonSnapshot(room);
  assert.equal(snapshot.matches.length, 1);
  assert.equal(snapshot.teams[0].identityId, "host44");
  assert.equal(snapshot.teams[0].squad[1].retained, true);
  room.recordingOwnerIdentityId = "host44";
  room.hostId = "user1";
  assert.equal(makeSeasonSnapshot(room).ownerIdentityId, "host44");
  assert.ok(snapshot.playerStats.length);
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /credentialHash|hostRecoveryHash|socketId/,
  );
  const store = createSeasonStore(file);
  assert.deepEqual(store.playerLeaders(), []);
  assert.deepEqual(store.save(room.seasonKey, snapshot), {
    id: 1,
    created: true,
  });
  assert.deepEqual(store.save(room.seasonKey, snapshot), {
    id: 1,
    created: false,
  });
  assert.equal(store.listForUser("host44").length, 1);
  assert.equal(store.listForUser("stranger").length, 0);
  assert.deepEqual(
    store.coPlayers("host44").map((row) => row.id),
    ["friend44"],
  );
  const playerId = snapshot.teams[0].squad[0].id;
  assert.equal(store.playerSeasons(playerId).length, 1);
  assert.equal(store.playerSeasons(playerId)[0].matches, 1);
  assert.equal(store.playerSeasons(retained.id)[0].price, null);
  assert.deepEqual(store.latestRoster().players[retained.id], {
    identityId: "host44",
    retained: true,
  });
  assert.equal(
    store.playerLeaders().find((row) => row.id === playerId).auctionSpend,
    7,
  );
  assert.equal(store.ownerOf(1), "host44");
  const snapshotBefore = store.get(1);
  const leadsBefore = store.playerLeaders();
  const rosterBefore = store.latestRoster();
  const writer = createSeasonStore(file);
  assert.equal(writer.setHidden(1, "host44", true), true);
  writer.close();
  assert.equal(writer.isVisible(1), false);
  assert.deepEqual(store.playerLeaders(), []);
  assert.deepEqual(store.playerLeaders(1000, "host44"), leadsBefore);
  assert.equal(store.latestRoster(), null);
  assert.deepEqual(writer.get(1), { ...snapshotBefore, hidden: true });
  assert.deepEqual(writer.save(room.seasonKey, snapshot), {
    id: 1,
    created: false,
  });
  assert.equal(writer.isVisible(1), false);
  assert.equal(writer.setHidden(1, "host44", false), true);
  assert.deepEqual(store.playerLeaders(), leadsBefore);
  assert.deepEqual(store.latestRoster(), rosterBefore);
  assert.equal(writer.remove(1), true);
  writer.close();
  assert.deepEqual(store.playerLeaders(), []);
  assert.equal(store.listForUser("host44").length, 0);
  assert.equal(store.playerSeasons(playerId).length, 0);
  store.close();
});

test("season portability keeps hidden snapshots private and reads legacy exports", (t) => {
  const directory = temporary(t);
  const file = path.join(directory, "seasons.sqlite");
  const { room } = sampleRoom();
  const store = createSeasonStore(file);
  try {
    store.save(room.seasonKey, makeSeasonSnapshot(room), { hidden: true });
    const cli = (...args) =>
      spawnSync(
        process.execPath,
        [path.join(__dirname, "../scripts/season_portability.js"), ...args],
        { env: { ...process.env, SEASONS_DB_PATH: file }, encoding: "utf8" },
      );
    const output = path.join(directory, "season.json");
    const exported = cli("export", "1", output);
    assert.equal(exported.status, 0, exported.stderr);
    const backup = JSON.parse(fs.readFileSync(output, "utf8"));
    assert.equal(backup.season, undefined);
    assert.equal(backup.hiddenSeason.hidden, undefined);
    const imported = cli("import", output);
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(store.getForViewer(2, "friend44"), null);
    assert.deepEqual(store.get(2), { ...store.get(1), id: 2 });
    assert.match(cli("import", output).stdout, /Already imported season as #2/);

    const legacy = path.join(directory, "legacy.json");
    const legacySourceKey = backup.sourceKey.replace("season:1:", "season:10:");
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        sourceKey: legacySourceKey,
        season: backup.hiddenSeason,
      }),
    );
    const legacyImport = cli("import", legacy);
    assert.equal(legacyImport.status, 0, legacyImport.stderr);
    assert.equal(store.getForViewer(3, "friend44").hidden, false);

    const conflict = path.join(directory, "conflict.json");
    fs.writeFileSync(
      conflict,
      JSON.stringify({
        ...backup,
        sourceKey: legacySourceKey,
      }),
    );
    const conflictImport = cli("import", conflict);
    assert.equal(conflictImport.status, 1);
    assert.match(conflictImport.stderr, /already exists as visible/);
    assert.equal(store.getForViewer(3, "friend44").hidden, false);
    assert.equal(store.get(4), null);
  } finally {
    store.close();
  }
});

test(
  "identity sessions protect season visibility and restore the original archive for others",
  { timeout: 20000 },
  async (t) => {
    const file = path.join(temporary(t), "seasons.sqlite");
    const { room } = sampleRoom();
    const store = createSeasonStore(file);
    store.save(room.seasonKey, makeSeasonSnapshot(room));
    store.close();
    const server = await startServer(t, { SEASONS_DB_PATH: file });
    try {
      const host = await identify(server.url, "host44");
      const friend = await identify(server.url, "friend44");
      const stranger = await identify(server.url, "newuser7");
      assert.equal(host.response.status, 200);
      assert.equal((await fetch(`${server.url}/api/seasons`)).status, 401);
      assert.equal((await fetch(`${server.url}/api/seasons/1`)).status, 401);
      const hostList = await (
        await fetch(`${server.url}/api/seasons`, {
          headers: { Cookie: host.cookie },
        })
      ).json();
      assert.equal(hostList.seasons.length, 1);
      assert.equal(hostList.seasons[0].yourTeam, room.users[0].teamName);
      assert.equal(
        (
          await (
            await fetch(`${server.url}/api/seasons`, {
              headers: { Cookie: stranger.cookie },
            })
          ).json()
        ).seasons.length,
        0,
      );
      assert.equal(
        (
          await (
            await fetch(`${server.url}/api/seasons`, {
              headers: { Cookie: friend.cookie },
            })
          ).json()
        ).seasons.length,
        1,
      );
      const profile = await (
        await fetch(`${server.url}/api/users/host44`, {
          headers: { Cookie: friend.cookie },
        })
      ).json();
      assert.equal(profile.totals.seasons, 1);
      assert.ok(profile.seasons[0].squad.length >= 11);
      const player = room.users[0].squad[0];
      const publicPlayer = await (
        await fetch(`${server.url}/api/players/${player.id}`)
      ).json();
      assert.deepEqual(Object.keys(publicPlayer), ["player"]);
      assert.equal(publicPlayer.player.id, player.id);
      assert.equal(
        (await fetch(`${server.url}/api/players/${player.id}/matches`)).status,
        401,
      );
      assert.equal(
        (await fetch(`${server.url}/api/identity/pin`, { method: "PATCH" }))
          .status,
        401,
      );
      const playerProfile = await (
        await fetch(`${server.url}/api/players/${player.id}`, {
          headers: { Cookie: host.cookie },
        })
      ).json();
      assert.equal(playerProfile.seasons.length, 1);
      assert.equal(playerProfile.seasons[0].squadOwnerId, "host44");
      assert.deepEqual(playerProfile.ranks.averagePrice, { rank: 1, of: 1 });
      const matchLog = await (
        await fetch(`${server.url}/api/players/${player.id}/matches`, {
          headers: { Cookie: host.cookie },
        })
      ).json();
      assert.equal(matchLog.matches[0].matchId, "league-1");
      assert.equal(matchLog.matches[0].opponent, room.users[1].teamName);
      assert.equal(profile.seasons[0].results[0].opponentId, "friend44");
      const seasonPath = "/api/seasons/1";
      const ballsPath = seasonPath + "/matches/league-1/balls";
      const playerPath = `/api/players/${player.id}`;
      const read = (route, cookie) =>
        fetch(server.url + route, { headers: { Cookie: cookie } });
      const visibility = (hidden, cookie) =>
        fetch(server.url + seasonPath + "/visibility", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            ...(cookie ? { Cookie: cookie } : {}),
          },
          body: JSON.stringify({ hidden }),
        });
      const archiveViews = [
        seasonPath,
        ballsPath,
        "/api/seasons",
        "/api/hub",
        "/api/users/host44",
        "/api/players",
        playerPath,
        playerPath + "/matches",
      ];
      const friendViews = () =>
        Promise.all(
          archiveViews.map(async (route) =>
            (await read(route, friend.cookie)).json(),
          ),
        );
      const directoryRead = (cookie, tag = "new") =>
        fetch(server.url + "/api/players", {
          headers: { Cookie: cookie, "X-Arena-View": tag },
        });
      const firstRead = await directoryRead(friend.cookie);
      const tag = firstRead.headers.get("X-Arena-View");
      assert.ok(tag);
      assert.equal((await directoryRead(friend.cookie, tag)).status, 304);
      assert.equal((await directoryRead(host.cookie, tag)).status, 200);
      const beforeHide = await friendViews();
      assert.equal((await visibility(true)).status, 401);
      assert.equal((await visibility(true, friend.cookie)).status, 404);
      assert.equal((await visibility(true, host.cookie)).status, 200);
      const refreshed = await directoryRead(friend.cookie, tag);
      assert.equal(refreshed.status, 200);
      assert.notEqual(refreshed.headers.get("X-Arena-View"), tag);
      assert.equal((await visibility(false, friend.cookie)).status, 404);
      assert.equal((await read(seasonPath, friend.cookie)).status, 404);
      assert.equal((await read(ballsPath, friend.cookie)).status, 404);
      const [, , list, hub, manager, directory, career, log] =
        await friendViews();
      assert.deepEqual(list.seasons, []);
      assert.deepEqual(hub, {
        id: "friend44",
        seasons: [],
        people: [],
        leaders: [],
      });
      assert.deepEqual(manager.totals, {
        seasons: 0,
        trophies: 0,
        wins: 0,
        losses: 0,
        teams: 0,
      });
      assert.equal(
        directory.players.find((entry) => entry.id === player.id).seasons,
        undefined,
      );
      assert.deepEqual(career.seasons, []);
      assert.equal(career.totals.runs, 0);
      assert.deepEqual(log.matches, []);
      const hidden = await (await read(seasonPath, host.cookie)).json();
      assert.deepEqual(hidden, {
        ...beforeHide[0],
        hidden: true,
        canManage: true,
      });
      assert.deepEqual(
        await (await read(ballsPath, host.cookie)).json(),
        beforeHide[1],
      );
      assert.deepEqual(
        await (await read(playerPath, host.cookie)).json(),
        beforeHide[6],
      );
      assert.equal(
        (await (await read("/api/seasons", host.cookie)).json()).seasons[0]
          .hidden,
        true,
      );
      assert.equal((await visibility(false, host.cookie)).status, 200);
      assert.deepEqual(await friendViews(), beforeHide);

      assert.equal(
        (
          await fetch(`${server.url}/api/seasons/1`, {
            method: "DELETE",
            headers: { Cookie: friend.cookie },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(`${server.url}/api/seasons/1`, {
            method: "DELETE",
            headers: { Cookie: host.cookie },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${server.url}/api/seasons/1`, {
            headers: { Cookie: host.cookie },
          })
        ).status,
        404,
      );
      const logout = await fetch(`${server.url}/api/identity`, {
        method: "DELETE",
        headers: { Cookie: host.cookie },
      });
      assert.equal(logout.status, 200);
      assert.equal(
        (
          await fetch(`${server.url}/api/seasons`, {
            headers: { Cookie: host.cookie },
          })
        ).status,
        401,
      );
    } finally {
      server.child.kill();
      await new Promise((resolve) => server.child.once("exit", resolve));
    }
  },
);

test(
  "a completed room with recording enabled archives automatically after restart",
  { timeout: 15000 },
  async (t) => {
    const directory = temporary(t);
    const { room, token } = sampleRoom();
    room.settings.recordSeason = true;
    const roomDir = path.join(directory, "rooms");
    await createCheckpointStore({ enabled: true, directory: roomDir }).save(
      room,
    );
    const server = await startServer(t, {
      ROOM_CHECKPOINTS: "1",
      ROOM_DATA_DIR: roomDir,
      SEASONS_DB_PATH: path.join(directory, "seasons.sqlite"),
    });
    try {
      const host = await identify(server.url, "host44");
      const socket = await server.connect(host.cookie);
      const joined = nextEvent(socket, "room:joined");
      socket.emit("room:rejoin", {
        code: room.code,
        userId: room.hostId,
        reconnectToken: token,
      });
      await joined;
      const listed = await (
        await fetch(`${server.url}/api/seasons`, {
          headers: { Cookie: host.cookie },
        })
      ).json();
      assert.equal(listed.seasons.length, 1);
      // Large snapshots may still be compressing when the independent HTTP call returns.
      if (socket.testRoom?.archivedSeasonId !== 1)
        await nextRoom(socket, (state) => state.archivedSeasonId === 1);
      assert.equal(socket.testRoom.archivedSeasonId, 1);
      const setVisibility = (hidden) =>
        fetch(`${server.url}/api/seasons/1/visibility`, {
          method: "PATCH",
          headers: { Cookie: host.cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ hidden }),
        });
      const hiddenRoom = nextRoom(
        socket,
        (state) => state.archivedSeasonId === null,
      );
      assert.equal((await setVisibility(true)).status, 200);
      assert.equal((await hiddenRoom).settings.recordSeason, false);
      const restoredRoom = nextRoom(
        socket,
        (state) => state.archivedSeasonId === 1,
      );
      assert.equal((await setVisibility(false)).status, 200);
      assert.equal((await restoredRoom).settings.recordSeason, true);
      socket.disconnect();
    } finally {
      server.child.kill();
      await new Promise((resolve) => server.child.once("exit", resolve));
    }
  },
);

test("restored rooms with an unavailable archive keep playing without exposing its references", async (t) => {
  const directory = temporary(t);
  const file = path.join(directory, "seasons.sqlite");
  fs.writeFileSync(file, "unavailable archive");
  const { room: completed, token } = sampleRoom();
  completed.archivedSeasonId = 2;
  completed.settings.recordSeason = true;
  const lobby = game.createRoom("FGHJK", { ...completed.users[0] }, database);
  const candidate = completed.users[0].squad[0].id;
  lobby.settings.retentionEnabled = true;
  lobby.previousSeason = {
    id: 1,
    players: { [candidate]: { identityId: "host44", retained: false } },
  };
  const checkpoint = createCheckpointStore({ enabled: true, directory });
  checkpoint.save(lobby);
  checkpoint.save(completed);
  const server = await startServer(t, {
    ROOM_CHECKPOINTS: "1",
    ROOM_DATA_DIR: directory,
    SEASONS_DB_PATH: file,
  });
  try {
    const { cookie } = await identify(server.url, "host44");
    const reconnect = async (room) => {
      const socket = await server.connect(cookie);
      const snapshot = nextRoom(socket);
      const privateState = nextEvent(socket, "room:privateState");
      socket.emit("room:rejoin", {
        code: room.code,
        userId: room.hostId,
        reconnectToken: token,
      });
      return {
        socket,
        snapshot: await snapshot,
        privateState: await privateState,
      };
    };
    const lobbyState = await reconnect(lobby);
    assert.equal(lobbyState.snapshot.previousSeasonId, null);
    assert.equal(lobbyState.privateState.retention, null);
    const rejected = nextEvent(lobbyState.socket, "app:error");
    lobbyState.socket.emit("lobby:retain", {
      playerId: candidate,
      selected: true,
    });
    assert.match((await rejected).message, /cannot retain/);
    const completedState = await reconnect(completed);
    assert.equal(completedState.snapshot.phase, "complete");
    assert.equal(completedState.snapshot.archivedSeasonId, null);
  } finally {
    server.child.kill();
    await new Promise((resolve) => server.child.once("exit", resolve));
  }
});

test(
  "Hub, profiles, and season scorecards fit a mobile browser and link together",
  { timeout: 30000 },
  async (t) => {
    const directory = temporary(t);
    const { room } = sampleRoom();
    const file = path.join(directory, "seasons.sqlite");
    const store = createSeasonStore(file);
    const previouslyRetained = room.users[1].squad.find(
      (player) => !player.legend,
    );
    previouslyRetained.retained = true;
    previouslyRetained.purchasePrice = 0;
    store.save(room.seasonKey, makeSeasonSnapshot(room));
    store.close();
    const backend = await startServer(t, { SEASONS_DB_PATH: file });
    const { createServer } = await import("vite");
    const react = (await import("@vitejs/plugin-react")).default;
    const vite = await createServer({
      configFile: false,
      plugins: [react()],
      server: {
        host: "127.0.0.1",
        port: 0,
        proxy: {
          "/socket.io": { target: backend.url, ws: true },
          "/api": { target: backend.url },
        },
      },
      logLevel: "error",
    });
    await vite.listen();
    const { chromium, expect } = require("@playwright/test");
    const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const browser = await chromium.launch(
      fs.existsSync(chrome)
        ? { executablePath: chrome, headless: true }
        : { headless: true },
    );
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const url = `http://127.0.0.1:${vite.httpServer.address().port}`;
    try {
      await context.request.post(`${url}/api/identity`, {
        data: { id: "host44", pin: "1234" },
      });
      await page.goto(`${url}/s`);
      await expect(
        page.getByRole("heading", { name: /welcome back/i }),
      ).toBeVisible();
      const navigation = () =>
        page
          .getByRole("navigation", { name: "Arena navigation" })
          .getByRole("link");
      await expect(navigation()).toHaveText([
        "HUB",
        "SEASONS",
        "PLAYERS",
        "PLAY",
      ]);
      await page.getByRole("tab", { name: "Player leaders" }).click();
      await page.getByRole("button", { name: "Bowling", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Economy." }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Auction", exact: true }).click();
      await expect(
        page.getByRole("region", { name: "Average auction price leaders" }),
      ).toContainText("₹7 Cr");
      await page.getByRole("link", { name: "Your manager profile ↗" }).click();
      await expect(
        page.getByRole("heading", { name: room.users[0].name, exact: true }),
      ).toBeVisible();
      await page.getByRole("tab", { name: "Match records" }).click();
      await expect(
        page.getByRole("region", { name: "Manager head-to-head record" }),
      ).toContainText("Friend");
      await page.getByRole("tab", { name: "Squads" }).click();
      await page
        .getByRole("region", { name: "Squad and playing XI" })
        .getByRole("link")
        .first()
        .click();
      await expect(
        page.getByRole("heading", { name: /career scoreboard/i }),
      ).toBeVisible();
      await page.getByRole("tab", { name: "Match log" }).click();
      await expect(
        page.getByRole("region", { name: "Player match log" }),
      ).toContainText(room.users[1].teamName);
      const scorecardUrl = await page
        .getByRole("region", { name: "Player match log" })
        .getByRole("link")
        .first()
        .getAttribute("href");
      const batting = page.getByRole("tab", { name: "Batting" });
      await batting.click();
      await expect(
        page.getByRole("region", { name: "Batting by season" }),
      ).toBeVisible();
      assert.equal(
        await page.evaluate(
          "document.documentElement.scrollWidth <= window.innerWidth",
        ),
        true,
      );
      await batting.press("ArrowRight");
      await expect(page.getByRole("tab", { name: "Bowling" })).toBeFocused();
      await page
        .getByRole("region", { name: "Bowling by season" })
        .getByRole("link", { name: "S01" })
        .click();
      await expect(
        page.getByRole("heading", { name: /take the crown/i }),
      ).toBeVisible();
      assert.equal(
        await page.evaluate(
          "document.documentElement.scrollWidth <= window.innerWidth",
        ),
        true,
      );
      await page.getByRole("tab", { name: "Fixtures" }).click();
      await page.getByRole("button", { name: /full scorecard/i }).click();
      await page.getByRole("button", { name: /score progression/i }).click();
      await expect(
        page.getByRole("img", { name: "Score progression" }),
      ).toBeVisible();
      await page.setViewportSize({ width: 320, height: 740 });
      await expect(navigation()).toHaveText([
        "HUB",
        "SEASONS",
        "PLAYERS",
        "PLAY",
      ]);
      assert.equal(
        await page.evaluate(
          "document.documentElement.scrollWidth <= window.innerWidth",
        ),
        true,
      );
      await page.getByRole("tab", { name: "Auction" }).click();
      const retentionRow = page.getByRole("row", {
        name: new RegExp(previouslyRetained.name),
      });
      await expect(retentionRow).toContainText("RETAINED");
      await expect(retentionRow).toContainText("Free");
      await expect(
        page.getByRole("row", {
          name: new RegExp(room.users[0].squad[0].name),
        }),
      ).toContainText(room.users[1].teamName);
      await expect(
        page.getByRole("row", {
          name: new RegExp(room.users[0].squad[0].name),
        }),
      ).toContainText(room.users[0].teamName);
      await page.goto(url + scorecardUrl);
      await expect(page.getByRole("tab", { name: "Fixtures" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(
        page.getByRole("button", { name: /show brief scorecard/i }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Delete this season" }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Hide this season" }).click();
      await page
        .getByRole("button", { name: "Hide season", exact: true })
        .click();
      await expect(page.getByRole("status")).toContainText(
        "hidden from other people",
      );
      await page.goto(`${url}/s/all`);
      await page.getByRole("link", { name: /S01.*Hidden/i }).click();
      await page.getByRole("button", { name: "Restore this season" }).click();
      await page
        .getByRole("button", { name: "Restore season", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Hide this season" }),
      ).toBeVisible();
      const fresh = await browser.newPage({
        viewport: { width: 1280, height: 800 },
      });
      await fresh.goto(`${url}/?identity=1`);
      await fresh.getByLabel("YOUR ID").fill("newmanager");
      const pin = fresh.getByLabel("FOUR-DIGIT PIN");
      await pin.fill("23x45");
      await expect(pin).toHaveValue("2345");
      await expect(fresh.locator(".pin-slots span")).toHaveCount(4);
      await fresh.route(
        "**/api/identity",
        (route) => route.fulfill({ status: 502, body: "" }),
        { times: 1 },
      );
      await fresh.getByRole("button", { name: /identify me/i }).click();
      await expect(fresh.getByRole("alert")).toContainText(
        "Can’t reach the game server",
      );
      await fresh.getByRole("button", { name: /identify me/i }).click();
      await expect(
        fresh.getByRole("link", { name: /your hub/i }),
      ).toBeVisible();
      await fresh.getByRole("button", { name: "Change PIN" }).click();
      await expect(fresh.locator(".pin-slots span")).toHaveCount(8);
      const currentPin = fresh.getByLabel("CURRENT PIN");
      const newPin = fresh.getByLabel("NEW PIN");
      await expect(currentPin).toBeFocused();
      await currentPin.fill("0000");
      await newPin.fill("0567");
      await fresh.getByRole("button", { name: "Confirm" }).click();
      await expect(fresh.getByRole("alert")).toHaveText(
        "Current PIN is incorrect.",
      );
      await currentPin.fill("2345");
      await newPin.press("Enter");
      await expect(fresh.getByRole("status")).toHaveText(
        "Your PIN has been changed.",
      );
      await fresh.getByRole("button", { name: "Sign out" }).click();
      await pin.fill("2345");
      await pin.press("Enter");
      await expect(fresh.getByRole("alert")).toHaveText(
        "ID or PIN is incorrect.",
      );
      await pin.fill("0567");
      await pin.press("Enter");
      await expect(
        fresh.getByRole("button", { name: "Change PIN" }),
      ).toBeVisible();
      await fresh
        .getByRole("button", { name: "Create room", exact: true })
        .click();
      await expect(fresh.getByText("Creating as newmanager")).toBeVisible();
      await expect(
        fresh.getByRole("link", { name: "newmanager" }),
      ).toHaveAttribute("href", "/u/newmanager");
      await fresh.setViewportSize({ width: 320, height: 740 });
      assert.equal(
        await fresh
          .locator(".mode-tabs")
          .evaluate(
            (tabs) =>
              tabs.scrollHeight <= tabs.clientHeight &&
              tabs.scrollWidth <= tabs.clientWidth,
          ),
        true,
      );
      await fresh.getByLabel("YOUR DISPLAY NAME").fill("New Manager");
      await fresh.getByRole("button", { name: /create private room/i }).click();
      await expect(
        fresh.getByRole("button", { name: "Toggle season recording" }),
      ).toBeVisible();
      await fresh
        .getByRole("button", { name: "Toggle season recording" })
        .click();
      await expect(
        fresh.getByRole("button", { name: "Toggle season recording" }),
      ).toHaveAttribute("aria-pressed", "true");
      const access = fresh.getByRole("button", {
        name: "Only allow identified users",
      });
      await expect(access).toHaveAttribute("aria-pressed", "false");
      await access.click();
      await expect(access).toHaveAttribute("aria-pressed", "true");
      const code = new URL(fresh.url()).searchParams.get("room");
      const guest = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      await guest.goto(`${url}/?room=${code}`);
      await guest.getByLabel("YOUR DISPLAY NAME").fill("Guest Friend");
      await guest.getByRole("button", { name: "Chennai Super Kings" }).click();
      await guest.getByRole("button", { name: "Join auction room" }).click();
      await expect(guest.getByRole("alert")).toHaveText(
        "Identify yourself before joining this room.",
      );
      await guest.getByLabel("YOUR ID").fill("friend44");
      await guest.getByLabel("FOUR-DIGIT PIN").fill("5678");
      await guest.getByRole("button", { name: /identify me/i }).click();
      await guest.getByRole("button", { name: "Join auction room" }).click();
      await expect(
        fresh.getByText("Guest Friend", { exact: true }),
      ).toBeVisible();
      await fresh.getByRole("button", { name: "Toggle Player Retain" }).click();
      const options = guest.getByRole("group", { name: "Player Retain" });
      const eligible = options.getByRole("checkbox");
      const pick = room.users[1].squad.find(
        (player) => !player.legend && !player.retained,
      );
      const checkbox = options.getByRole("checkbox", {
        name: new RegExp(pick.name),
      });
      await fresh
        .getByRole("combobox", { name: "Retentions per manager" })
        .selectOption("2");
      await expect(options).toContainText("0/2 selected from S01");
      await expect(
        options.getByRole("checkbox", {
          name: new RegExp(previouslyRetained.name),
        }),
      ).toHaveCount(0);
      await checkbox.click();
      await expect(checkbox).toBeChecked();
      await expect(options).toContainText("1/2 selected from S01");
      await fresh
        .getByRole("combobox", { name: "Retentions per manager" })
        .selectOption("1");
      await expect(options).toContainText("1/1 selected from S01");
      await expect(
        eligible.and(guest.locator(":not(:checked)")).first(),
      ).toBeDisabled();
      await guest.getByRole("button", { name: "I'm ready" }).click();
      await expect(checkbox).toBeDisabled();
      await fresh.getByRole("button", { name: "I'm ready" }).click();
      await fresh.getByRole("button", { name: "Start auction" }).click();
      await expect(guest.locator(".auction-player-name")).toBeVisible();
      const mySquad = guest
        .locator(".mini-player")
        .filter({ hasText: pick.name });
      await expect(mySquad).toContainText("Retained");
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await vite.close();
      backend.child.kill();
      await new Promise((resolve) => backend.child.once("exit", resolve));
    }
  },
);

test("older season archives backfill profiles and refresh them after relinking", (t) => {
  const file = path.join(temporary(t), "seasons.sqlite");
  const { room } = sampleRoom();
  const store = createSeasonStore(file);
  const snapshot = makeSeasonSnapshot(room);
  store.save(room.seasonKey, snapshot);
  const id = snapshot.teams[0].squad[0].id;
  const profile = store.userSeasons("host44");
  const log = store.playerMatchLog(id);
  assert.equal(log.length, 1);
  store.close();
  const db = new (require("node:sqlite").DatabaseSync)(file);
  db.exec("DROP TABLE member_profiles; DROP TABLE player_logs");
  db.close();
  assert.deepEqual(store.userSeasons("host44"), profile);
  assert.deepEqual(store.playerMatchLog(id), log);
  store.linkMember(1, "user1", "newfriend");
  assert.equal(
    store.userSeasons("host44")[0].results[0].opponentId,
    "newfriend",
  );
  assert.deepEqual(store.userSeasons("friend44"), []);
  store.setHidden(1, "host44", true);
  assert.deepEqual(store.userSeasons("newfriend"), []);
  assert.deepEqual(store.playerMatchLog(id), []);
  assert.deepEqual(store.playerMatchLog(id, "host44"), log);
  store.close();
});
