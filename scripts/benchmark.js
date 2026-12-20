const { chromium } = require("@playwright/test");
const { startServer } = require("../tests/helpers/server");
async function benchmarkBrowser() {
  const clean = [];
  try {
    const rows = [];
    const { url } = await startServer({ after: (f) => clean.push(f) });
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    clean.unshift(() => browser.close());
    for (let i = 0; i < 3; i++) {
      const p = await browser.newPage({
        viewport: { width: 390, height: 844 },
      });
      await p.route("https://fonts.**", (r) => r.abort());
      const c = await p.context().newCDPSession(p);
      await c.send("Network.enable");
      await c.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 140,
        downloadThroughput: 200000,
        uploadThroughput: 100000,
      });
      await c.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await p.addInitScript(() => {
        globalThis.cls = 0;
        new PerformanceObserver((l) => {
          globalThis.lcp = l.getEntries().at(-1).startTime;
        }).observe({ type: "largest-contentful-paint", buffered: true });
        new PerformanceObserver((l) =>
          l.getEntries().forEach((e) => {
            if (!e.hadRecentInput) globalThis.cls += e.value;
          }),
        ).observe({ type: "layout-shift", buffered: true });
        new globalThis.MutationObserver(() => {
          if (
            !globalThis.formAt &&
            globalThis.document.querySelector("#display-name")
          )
            globalThis.formAt = performance.now();
          if (
            !globalThis.readyAt &&
            globalThis.document.querySelector(".connection.online")
          )
            globalThis.readyAt = performance.now();
        }).observe(globalThis.document, {
          subtree: true,
          childList: true,
          attributes: true,
        });
      });
      await p.goto(url);
      await p.locator(".connection.online").waitFor({ timeout: 12000 });
      await p.waitForTimeout(800);
      rows.push(
        await p.evaluate(() => ({
          formMs: globalThis.formAt,
          lcpMs: globalThis.lcp,
          htmlBytes:
            performance.getEntriesByType("navigation")[0].encodedBodySize,
          layoutShiftSum: globalThis.cls,
          onlineMs: globalThis.readyAt,
          logoBytes: performance
            .getEntriesByType("resource")
            .filter((e) => e.name.includes("/logos/"))
            .reduce((sum, e) => sum + e.encodedBodySize, 0),
          fontBytes: performance
            .getEntriesByType("resource")
            .filter((e) => e.name.endsWith(".woff2"))
            .reduce((sum, e) => sum + e.encodedBodySize, 0),
          bundleBytes: performance
            .getEntriesByType("resource")
            .filter(
              (e) => e.name.includes("/assets/") && !e.name.endsWith(".woff2"),
            )
            .reduce((s, e) => s + e.encodedBodySize, 0),
        })),
      );
      await p.close();
    }
    console.table(rows);
  } finally {
    for (const f of clean) await f();
  }
}

const game = require("../server/game"),
  db = require("../data/players.json"),
  { createSeasonStore } = require("../server/seasons");
const { ROOM_WIRE_VERSION } = require("../shared/room-wire.mjs");
// 240 purchases, compact clients, then twelve ~1 MB in-memory seasons.
// Padding stands in for the archived delivery stream, never used in profiles.
function benchmarkServer() {
  const room = game.createRoom(
    "ABCDE",
    { id: "u0", name: "Host", teamId: "CSK" },
    db,
  );
  room.users = game.FRANCHISES.map((t, i) => ({
    ...room.users[0],
    id: "u" + i,
    teamId: t.id,
    teamName: t.name,
    identityId: "user" + i,
    squad: db.players.slice(i * 24, i * 24 + 24),
    socketId: "s" + i,
  }));
  room.phase = "auction";
  room.currentLot = {
    id: "lot",
    player: db.players[300],
    currentBid: 1,
    currentBidderId: null,
    lotNumber: 241,
    totalLots: 340,
  };
  room.auctionEndsAt = Date.now() + 10000;
  const channel = new Set(room.users.map((u) => u.socketId)),
    sockets = new Map(
      [...channel].map((id) => [
        id,
        {
          data: {},
          handshake: { auth: { roomWire: ROOM_WIRE_VERSION } },
          emit() {},
        },
      ]),
    );
  let bytes = 0;
  const io = {
    sockets: {
      adapter: {
        rooms: new Map([
          ["ABCDE", channel],
          ["compact:ABCDE", channel],
          ["deltas:ABCDE", channel],
        ]),
      },
      sockets,
    },
    to: () => ({
      emit: (n, d) => {
        bytes += Buffer.byteLength(JSON.stringify([n, d]));
      },
    }),
  };
  function bench(name, n, f) {
    for (let i = 0; i < 5; i++) f(i);
    const samples = [];
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      f(i);
      samples.push(performance.now() - t);
    }
    samples.sort((a, b) => a - b);
    console.log(name, {
      medianMs: +samples[n / 2].toFixed(4),
      p95Ms: +samples[Math.floor(n * 0.95)].toFixed(4),
    });
  }
  game.broadcast(io, room);
  bench("Standing bid broadcast (no disk or network)", 1000, (i) => {
    bytes = 0;
    room.currentLot.currentBid++;
    room.currentLot.currentBidderId = "u" + (i % 10);
    room.auctionEndsAt += 1000;
    room.lastNotice = {
      kind: "bid",
      text: "Chennai Super Kings bid ₹3.00 Cr for Virat Kohli.",
      playerName: "Virat Kohli",
      teamName: "Chennai Super Kings",
      price: 3,
    };
    game.broadcastBid(io, room, false);
  });
  console.log("bid event bytes", bytes);
  room.phase = "lineup";
  bench("Unchanged ten-team lineup snapshot", 40, () =>
    game.publicRoom(room, null, true),
  );
  const store = createSeasonStore(":memory:");
  const snap = {
    teams: room.users.map((u) => ({
      ...u,
      lineup: u.squad.slice(0, 11).map((p) => p.id),
    })),
    completedAt: 123456,
    matches: Array.from({ length: 30 }, (_, i) => ({
      id: "m" + i,
      homeId: "u0",
      awayId: "u1",
      type: "league",
      innings: [
        {
          batters: room.users[0].squad
            .slice(0, 11)
            .map((p) => ({ player: { id: p.id }, runs: 12, balls: 8 })),
        },
      ],
      events: "x".repeat(30000),
    })),
  };
  console.log("season bytes", Buffer.byteLength(JSON.stringify(snap)));
  for (let i = 0; i < 12; i++) store.save("s" + i, snap);
  bench("Manager profile", 20, () => store.userSeasons("user0"));
  bench("Player match log", 20, () => store.playerMatchLog(db.players[0].id));
  store.close();
}

benchmarkServer();
benchmarkBrowser().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
