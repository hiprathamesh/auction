const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");
const net = require("node:net");
const express = require("express");
const { Server } = require("socket.io");
const game = require("./game");
const registerAuctionHandlers = require("./handlers/auction");
const registerTradeHandlers = require("./handlers/trades");
const registerLineupHandlers = require("./handlers/lineups");
const registerTournamentHandlers = require("./handlers/tournament");
const { createCheckpointStore } = require("./checkpoints");
const { validatePlayerDatabase } = require("./playerDatabase");
const { expireInactiveRooms } = require("./roomLifecycle");
const { safeOn } = require("./safeEvents");
const { createSeasonStore, makeSeasonSnapshot } = require("./seasons");
const { createIdentityStore, COOKIE, SESSION_MS } = require("./identity");
const { createIdentityWorker } = require("./identityWorker");
const { createAuctionMetrics } = require("./auctionMetrics");
const {
  roomStream,
  clearRoomReplay,
  compactChannel,
  deltaChannel,
  supportsCompactRoom,
} = require("./roomWire");
const { createWorkerClient } = require("./workerClient");

const PORT = Number(process.env.PORT || 4173);
const ROOT = path.join(__dirname, "..");
const DIST = process.env.DIST_DIR
  ? path.resolve(process.env.DIST_DIR)
  : path.join(ROOT, "dist");
const DB = JSON.parse(
  fs.readFileSync(path.join(ROOT, "data", "players.json"), "utf8"),
);
const playersById = new Map(DB.players.map((player) => [player.id, player]));
const careerMetrics = require("../shared/career-metrics.json");
const databaseErrors = validatePlayerDatabase(DB, {
  publicDirectory: path.join(ROOT, "public"),
  franchiseIds: game.FRANCHISES.map((team) => team.id),
});
if (databaseErrors.length)
  throw new Error(`Invalid player database:\n${databaseErrors.join("\n")}`);
const app = express();
const server = http.createServer(app);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const io = new Server(server, {
  cors: {
    origin: allowedOrigins.length ? allowedOrigins : true,
    credentials: true,
  },
  // Compress large snapshots independently. Keep small live updates off zlib.
  perMessageDeflate: {
    threshold: 2048,
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    zlibDeflateOptions: { level: 3 },
  },
  maxHttpBufferSize: 64 * 1024,
  allowRequest: (req, callback) => {
    const origin = req.headers.origin;
    callback(
      null,
      !origin || !allowedOrigins.length || allowedOrigins.includes(origin),
    );
  },
});
const rooms = new Map();
const socketByUser = new Map();
let shuttingDown = false;
const seatRecoveryKey = crypto.randomBytes(32);
const browserCookieName = "arena_browser";
const seasonDatabasePath = process.env.SEASONS_DB_PATH
  ? path.resolve(process.env.SEASONS_DB_PATH)
  : path.join(ROOT, ".local", "seasons.sqlite");
const seasonStore = createSeasonStore(seasonDatabasePath);
const readArchive = createWorkerClient(
  require.resolve("./archiveWorker"),
  seasonDatabasePath,
);
const identityDatabasePath = path.join(
  path.dirname(seasonDatabasePath),
  "identities.sqlite",
);
const identities = createIdentityStore(identityDatabasePath, {
  cleanupOnRead: false,
});
const writeIdentity = createIdentityWorker(identityDatabasePath);
const identityAttempts = new Map();
const signedIn = (req) => identities.session(req.headers.cookie);
const socketIdentity = (socket) =>
  identities.session(socket.request.headers.cookie);
const secureCookie = (req) =>
  req.secure || req.get("x-forwarded-proto") === "https";
const sessionCookie = (req, token, maxAge) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; ${secureCookie(req) ? "Secure; " : ""}Priority=High`;
function browserCredential(cookie = "") {
  const token = cookie
    .split(";")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(browserCookieName + "="))
    ?.slice(browserCookieName.length + 1);
  return isCredential(token) ? token : null;
}
io.engine.on("initial_headers", (headers, request) => {
  if (request._query.seatCookie !== "1") return;
  let token = browserCredential(request.headers.cookie);
  if (!token) {
    token = newCredential();
    const secure =
      request.socket.encrypted ||
      request.headers["x-forwarded-proto"] === "https";
    headers["Set-Cookie"] =
      `${browserCookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure ? "; Secure" : ""}`;
  }
  request.arenaBrowserHash = credentialHash(token);
});
function sameOrigin(req, res, next) {
  const origin = req.get("Origin");
  const host = req.get("Host");
  if (
    origin &&
    !allowedOrigins.includes(origin) &&
    origin !== `http://${host}` &&
    origin !== `https://${host}`
  )
    return res.status(403).json({ error: "Invalid request origin." });
  next();
}
function requireIdentity(req, res, next) {
  req.identityId = signedIn(req);
  if (!req.identityId)
    return res.status(401).json({ error: "Identify yourself to continue." });
  next();
}
function recordCompletedSeason(room) {
  try {
    const saved = seasonStore.save(room.seasonKey, makeSeasonSnapshot(room));
    room.archivedSeasonId = saved.id;
  } catch (error) {
    console.error("Could not automatically record season:", error);
    io.to(room.code).emit("app:error", {
      message:
        "The season could not be recorded. The host can retry from host options.",
    });
  }
}
const ownerKeyPath = path.join(
  path.dirname(seasonDatabasePath),
  "archive-owner-key",
);
let ownerKey = process.env.ARCHIVE_OWNER_KEY;
if (!ownerKey) {
  try {
    fs.mkdirSync(path.dirname(ownerKeyPath), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(
        ownerKeyPath,
        `${crypto.randomBytes(32).toString("base64url")}\n`,
        { mode: 0o600, flag: "wx" },
      );
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    ownerKey = fs.readFileSync(ownerKeyPath, "utf8").trim();
  } catch (error) {
    console.error(
      `Archive deletion disabled: could not load owner key: ${error.message}`,
    );
  }
}
if (ownerKey && (ownerKey.length < 32 || ownerKey.length > 256)) {
  console.error(
    "Archive deletion disabled: owner key must be 32 to 256 characters.",
  );
  ownerKey = null;
}
const ownerKeyHash = ownerKey
  ? crypto.createHash("sha256").update(ownerKey).digest()
  : null;
let failedOwnerAttempts = 0;
let ownerLockUntil = 0;
const idleHours = Math.max(
  1,
  Math.min(168, Number(process.env.ROOM_IDLE_HOURS) || 24),
);
const maxRooms = Math.max(
  1,
  Math.min(1000, Number(process.env.MAX_ROOMS) || 100),
);
const metrics = createAuctionMetrics(process.env.NODE_ENV === "production");
const checkpoints = createCheckpointStore({
  enabled: process.env.ROOM_CHECKPOINTS === "1",
  directory: process.env.ROOM_DATA_DIR
    ? path.resolve(process.env.ROOM_DATA_DIR)
    : path.join(ROOT, ".local", "rooms"),
  observeWrite: metrics.checkpoint,
});
function registerRoom(room) {
  if (checkpoints.enabled) room.saveCheckpoint = checkpoints.save;
  room.recordCompletedSeason = () => recordCompletedSeason(room);
  room.isArchivedSeasonHidden = () => {
    try {
      return !seasonStore.isVisible(room.archivedSeasonId);
    } catch (error) {
      console.error("Could not verify a room's archived season:", error);
      return true;
    }
  };
  room.findPlayer = (id) => playersById.get(id);
  room.verifySeatIdentity = (user) => {
    const socket = io.sockets.sockets.get(user.socketId);
    return Boolean(socket && hasSeatIdentity(socket, user));
  };
  room.previousSeasonUnavailable = Boolean(room.previousSeason);
  if (room.previousSeason) {
    try {
      room.previousSeasonUnavailable = !seasonStore.isVisible(
        room.previousSeason.id,
      );
      if (room.previousSeasonUnavailable && room.phase === "lobby")
        game.updatePreviousSeason(room, seasonStore.latestRoster());
    } catch (error) {
      console.error(
        "Could not verify a restored room's season reference:",
        error,
      );
    }
  }
  rooms.set(room.code, room);
}
for (const restored of checkpoints.load(idleHours * 60 * 60 * 1000))
  registerRoom(restored);
const cleanupInterval = setInterval(() => {
  const expired = expireInactiveRooms(rooms, {
    now: Date.now(),
    idleMs: idleHours * 60 * 60 * 1000,
    cleanupTimers: game.cleanupTimers,
    removeCheckpoint: checkpoints.remove,
  });
  expired.forEach((code) => console.log(`Expired inactive room ${code}`));
}, 60 * 1000);
cleanupInterval.unref();

app.disable("x-powered-by");
// Compress text over the tunnel and for direct LAN clients. Keep credentials
// and the small, latency-sensitive identity responses out of the compressor.
const compression = require("compression");
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) =>
      !req.path.startsWith("/api/identity") && compression.filter(req, res),
  }),
);
app.get("/api/health", (_req, res) =>
  res.json({
    ok: true,
    app: "IPL Auction Arena",
    playerCount: DB.players.length,
  }),
);
app.get("/api/teams", (_req, res) => res.json(game.FRANCHISES));
const playerPool = {
  count: DB.players.length,
  legends: DB.players.filter((p) => p.legend).length,
  sets: DB.setOrder.length,
};
app.get("/api/players/count", (_req, res) => res.json(playerPool));
app.get("/api/identity", (req, res) => {
  const id = signedIn(req);
  const token = browserCredential(req.headers.cookie);
  const hash = token && credentialHash(token);
  let lastRoom;
  let lastUsed = 0;
  if (hash) {
    for (const room of rooms.values()) {
      if (room.phase === "complete") continue;
      const user = seatForBrowser(room, hash, id);
      if (user && user.browserSessionUsedAt >= lastUsed) {
        lastRoom = room.code;
        lastUsed = user.browserSessionUsedAt;
      }
    }
  }
  res
    .set("Cache-Control", "no-store")
    .json({ id, room: lastRoom, ...initialRooms(req, id) });
});
app.get("/api/identity/rooms", (req, res) => {
  res.set("Cache-Control", "no-store");
  const identityId = signedIn(req);
  if (!identityId)
    return res.status(401).json({ error: "Sign in to see your rooms." });
  return res.json({ rooms: activeRooms(identityId) });
});
function initialRooms(req, id) {
  return id && req.get("X-Arena-Rooms") === "1"
    ? { rooms: activeRooms(id, true) }
    : {};
}
function activeRooms(identityId, offers = false) {
  const seats = [];
  for (const room of rooms.values()) {
    if (room.phase === "complete") continue;
    const user = room.users.find(
      (candidate) => candidate.identityId === identityId,
    );
    if (user) {
      seats.push({
        code: room.code,
        teamName: user.teamName,
        phase: room.phase,
        ...(offers ? offerSeatRecovery(room, user) : {}),
      });
    }
  }
  return seats.reverse();
}
app.post(
  "/api/identity",
  sameOrigin,
  express.json({ limit: "1kb" }),
  async (req, res) => {
    const forwarded = req.get("CF-Connecting-IP");
    const loopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
      req.socket.remoteAddress,
    );
    const key = loopback && net.isIP(forwarded || "") ? forwarded : req.ip;
    const now = Date.now();
    if (identityAttempts.size > 10000)
      for (const [address, attempts] of identityAttempts)
        if (now - attempts.at(-1) > 15 * 60 * 1000)
          identityAttempts.delete(address);
    const recent = (identityAttempts.get(key) || []).filter(
      (time) => now - time < 15 * 60 * 1000,
    );
    recent.push(now);
    identityAttempts.set(key, recent);
    if (recent.length > 60)
      return res
        .status(429)
        .json({ error: "Too many sign-in attempts. Try later." });
    try {
      const result = await writeIdentity(
        "identify",
        req.body?.id,
        req.body?.pin,
      );
      if (result.error)
        return res.status(result.status).json({ error: result.error });
      res.set(
        "Set-Cookie",
        sessionCookie(req, result.token, SESSION_MS / 1000),
      );
      res
        .set("Cache-Control", "no-store")
        .json({ id: result.id, ...initialRooms(req, result.id) });
    } catch (error) {
      console.error("Could not identify user:", error);
      res.status(500).json({ error: "Identity service is unavailable." });
    }
  },
);
app.delete("/api/identity", sameOrigin, async (req, res) => {
  try {
    await writeIdentity("logout", req.headers.cookie);
    res.set("Set-Cookie", sessionCookie(req, "", 0));
    res.set("Cache-Control", "no-store").json({ ok: true });
  } catch (error) {
    console.error("Could not sign out:", error);
    res.status(500).json({ error: "Identity service is unavailable." });
  }
});
app.patch(
  "/api/identity/pin",
  sameOrigin,
  requireIdentity,
  express.json({ limit: "1kb" }),
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const result = await writeIdentity(
        "changePin",
        req.identityId,
        req.body?.currentPin,
        req.body?.newPin,
      );
      if (result.error)
        return res.status(result.status).json({ error: result.error });
      res.json(result);
    } catch (error) {
      console.error("Could not change PIN:", error);
      res.status(500).json({ error: "Identity service is unavailable." });
    }
  },
);
app.get("/api/seasons", (req, res) => {
  const identityId = signedIn(req);
  if (!identityId)
    return res
      .status(401)
      .json({ error: "Identify yourself to view your seasons." });
  const before = Number(req.query.before || Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(before) || before < 1)
    return res.status(400).json({ error: "Invalid page." });
  try {
    res
      .set("Cache-Control", "no-store")
      .json({ seasons: seasonStore.listForUser(identityId, before) });
  } catch (error) {
    console.error("Could not list seasons:", error);
    res.status(500).json({ error: "Season archive is unavailable." });
  }
});
// Only reuse an in-tab response after checking both identity and SQLite.
const releaseId = crypto.randomUUID();
function unchanged(req, res, viewer) {
  if (!viewer || !req.get("X-Arena-View")) return false;
  const tag = crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        releaseId,
        viewer,
        req.originalUrl,
        seasonStore.revision(),
      ]),
    )
    .digest("base64url");
  res.set("Cache-Control", "no-store").set("X-Arena-View", tag);
  if (req.get("X-Arena-View") !== tag) return false;
  res.status(304).end();
  return true;
}
app.get("/api/hub", requireIdentity, (req, res) => {
  try {
    if (unchanged(req, res, req.identityId)) return;
    res.set("Cache-Control", "no-store").json({
      id: req.identityId,
      seasons: seasonStore.listForUser(
        req.identityId,
        Number.MAX_SAFE_INTEGER,
        6,
      ),
      people: seasonStore.coPlayers(req.identityId),
      leaders: seasonStore.playerLeaders(6, req.identityId),
    });
  } catch (error) {
    console.error("Could not load hub:", error);
    res.status(500).json({ error: "Hub is unavailable." });
  }
});
app.get("/api/users/:id", requireIdentity, (req, res) => {
  const id = req.params.id;
  if (!/^[a-z][a-z0-9]{3,31}$/.test(id) || !identities.exists(id))
    return res.status(404).json({ error: "User not found." });
  try {
    if (unchanged(req, res, req.identityId)) return;
    const seasons = seasonStore.userSeasons(id, req.identityId);
    res.set("Cache-Control", "no-store").json({
      id,
      seasons,
      totals: {
        seasons: seasons.length,
        trophies: seasons.filter((item) => item.champion).length,
        wins: seasons.reduce((sum, item) => sum + item.wins, 0),
        losses: seasons.reduce((sum, item) => sum + item.losses, 0),
        teams: [...new Set(seasons.map((item) => item.teamName))].length,
      },
    });
  } catch (error) {
    console.error("Could not load user profile:", error);
    res.status(500).json({ error: "User profile is unavailable." });
  }
});
app.get("/api/players", requireIdentity, (req, res) => {
  try {
    if (unchanged(req, res, req.identityId)) return;
    const leaders = new Map(
      seasonStore
        .playerLeaders(10000, req.identityId)
        .map((item) => [item.id, item]),
    );
    const statsFor = (id) => {
      const { id: _id, name: _name, ...stats } = leaders.get(id) || {};
      return stats;
    };
    const players = DB.players.map((player) => ({
      id: player.id,
      name: player.name,
      role: player.role,
      nationality: player.nationality,
      photo: player.photo,
      legend: player.legend,
      ...statsFor(player.id),
    }));
    for (const [id, leader] of leaders)
      if (!playersById.has(id)) {
        const latest = seasonStore.playerSeasons(id, req.identityId)[0];
        players.push({
          id,
          name: leader.name,
          role: latest?.role,
          nationality: latest?.nationality,
          photo: latest?.photo,
          legend: latest?.legend,
          ...statsFor(id),
        });
      }
    res.set("Cache-Control", "no-store").json({
      players,
    });
  } catch (error) {
    console.error("Could not list players:", error);
    res.status(500).json({ error: "Players are unavailable." });
  }
});
app.get("/api/players/:id/matches", requireIdentity, (req, res) => {
  const id = req.params.id;
  if (!/^[a-z][a-z0-9-]*$/.test(id))
    return res.status(404).json({ error: "Player not found." });
  try {
    if (unchanged(req, res, req.identityId)) return;
    res
      .set("Cache-Control", "no-store")
      .json({ matches: seasonStore.playerMatchLog(id, req.identityId) });
  } catch (error) {
    console.error("Could not load player matches:", error);
    res.status(500).json({ error: "Player match log is unavailable." });
  }
});
function profilePlayer(player) {
  return {
    id: player.id,
    name: player.name,
    role: player.role,
    nationality: player.nationality,
    photo: player.photo,
    photoAttribution: player.photoAttribution,
    legend: player.legend,
  };
}
app.get("/api/players/:id", (req, res) => {
  try {
    const catalogPlayer = playersById.get(req.params.id);
    res.set("Cache-Control", "no-store");
    const identityId = signedIn(req);
    if (!identityId) {
      if (!catalogPlayer)
        return res
          .status(401)
          .json({ error: "Identify yourself to continue." });
      return res.json({ player: profilePlayer(catalogPlayer) });
    }
    if (unchanged(req, res, identityId)) return;
    const seasons = seasonStore.playerSeasons(req.params.id, identityId);
    const player =
      catalogPlayer ||
      (seasons[0] ? { id: req.params.id, ...seasons[0] } : null);
    if (!player) return res.status(404).json({ error: "Player not found." });
    const sum = (key) =>
      seasons.reduce((total, row) => total + (Number(row[key]) || 0), 0);
    const leaders = seasonStore.playerLeaders(10000, identityId);
    const own = leaders.find((row) => row.id === player.id);
    const ranks = Object.fromEntries(
      Object.entries(careerMetrics).map(([key, metric]) => {
        const value = (row) => {
          if (!row || (metric.sample && row[metric.sample] < metric.career))
            return null;
          if (!metric.bottom) return row[key] > 0 ? row[key] : null;
          return row[metric.bottom] > 0
            ? (row[metric.top] * (metric.scale || 1)) / row[metric.bottom]
            : null;
        };
        const score = value(own);
        const qualified = leaders.map(value).filter((entry) => entry !== null);
        return [
          key,
          score === null
            ? null
            : {
                rank:
                  1 +
                  qualified.filter((entry) =>
                    metric.low ? entry < score : entry > score,
                  ).length,
                of: qualified.length,
              },
        ];
      }),
    );
    const priced = seasons.filter((row) => row.price != null);
    const bestBowling =
      seasons
        .map((row) => row.bestBowling)
        .filter((figure) => /^\d+\/\d+$/.test(figure || ""))
        .sort((a, b) => {
          const [aw, ar] = a.split("/").map(Number);
          const [bw, br] = b.split("/").map(Number);
          return bw - aw || ar - br;
        })[0] || null;
    res.json({
      player: profilePlayer(player),
      seasons,
      totals: {
        seasons: seasons.length,
        seasonsPlayed: seasons.filter((row) => row.matches > 0).length,
        matches: sum("matches"),
        innings: sum("innings"),
        runs: sum("runs"),
        bestScore: Math.max(
          0,
          ...seasons.map((row) => Number(row.bestScore) || 0),
        ),
        balls: sum("balls"),
        outs: sum("outs"),
        fours: sum("fours"),
        sixes: sum("sixes"),
        fifties: sum("fifties"),
        hundreds: sum("hundreds"),
        wickets: sum("wickets"),
        bestBowling,
        bowlerBalls: sum("bowlerBalls"),
        bowlerRuns: sum("bowlerRuns"),
        mvpScore: sum("mvpScore"),
        trophies: sum("champion"),
        orangeCaps: sum("orangeCap"),
        purpleCaps: sum("purpleCap"),
        mvpAwards: sum("mvpAward"),
        averagePrice: priced.length
          ? priced.reduce((total, row) => total + row.price, 0) / priced.length
          : null,
      },
      ranks,
    });
  } catch (error) {
    console.error("Could not load player profile:", error);
    res.status(500).json({ error: "Player profile is unavailable." });
  }
});
app.get(
  "/api/seasons/:id/matches/:matchId/balls",
  requireIdentity,
  async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1)
      return res.status(404).json({ error: "Season not found." });
    try {
      seasonStore.initialize();
      const result = await readArchive(
        "balls",
        id,
        req.identityId,
        req.params.matchId,
      );
      if (!result) return res.status(404).json({ error: "Match not found." });
      res.set("Cache-Control", "no-store").type("json").send(result);
    } catch (error) {
      console.error("Could not read match deliveries:", error);
      res.status(500).json({ error: "Match deliveries are unavailable." });
    }
  },
);
app.get("/api/seasons/:id", requireIdentity, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1)
    return res.status(404).json({ error: "Season not found." });
  try {
    seasonStore.initialize();
    if (unchanged(req, res, req.identityId)) return;
    const result = await readArchive("season", id, req.identityId);
    if (!result) return res.status(404).json({ error: "Season not found." });
    res.set("Cache-Control", "no-store").type("json").send(result);
  } catch (error) {
    console.error("Could not read season:", error);
    res.status(500).json({ error: "Season archive is unavailable." });
  }
});
function updateRoomsForSeason(id, { visible, deleted = false }) {
  let latestRoster;
  for (const room of rooms.values()) {
    try {
      if (!visible) clearRoomReplay(room);
      const roomArchiveChanged = room.archivedSeasonId === id;
      const usesSeason = room.previousSeason?.id === id;
      let retentionChanged = false;
      let needsRetentionReview = false;
      if (room.phase === "lobby") {
        if (usesSeason || (visible && room.settings.retentionEnabled)) {
          if (latestRoster === undefined)
            latestRoster = seasonStore.latestRoster();
          if (
            (usesSeason || latestRoster?.id === id) &&
            (room.previousSeasonUnavailable ||
              (room.previousSeason?.id ?? null) !== (latestRoster?.id ?? null))
          ) {
            needsRetentionReview = game.updatePreviousSeason(
              room,
              latestRoster,
            );
            retentionChanged = true;
          }
        }
      } else if (usesSeason) {
        // Keep the source used to start the auction for RTM, while removing its archive reference.
        room.previousSeasonUnavailable = !visible;
      }
      if (roomArchiveChanged && deleted) {
        room.archivedSeasonId = null;
        room.settings.recordSeason = false;
        room.lastNotice = {
          kind: "seasonDeleted",
          text: `Season ${id} was deleted from the archive.`,
        };
      }
      if (roomArchiveChanged || usesSeason || retentionChanged)
        game.broadcast(
          io,
          room,
          needsRetentionReview || (roomArchiveChanged && deleted),
        );
    } catch (error) {
      console.error("Could not update a room's season references:", error);
    }
  }
}
app.patch(
  "/api/seasons/:id/visibility",
  sameOrigin,
  requireIdentity,
  express.json({ limit: "1kb" }),
  (req, res) => {
    res.set("Cache-Control", "no-store");
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1)
      return res.status(404).json({ error: "Season not found." });
    const hidden = req.body?.hidden;
    if (typeof hidden !== "boolean")
      return res.status(400).json({ error: "Invalid season visibility." });
    try {
      if (!seasonStore.setHidden(id, req.identityId, hidden))
        return res.status(404).json({ error: "Season not found." });
      updateRoomsForSeason(id, { visible: !hidden });
      return res.json({ hidden });
    } catch (error) {
      console.error("Could not change season visibility:", error);
      return res
        .status(500)
        .json({ error: "Could not change season visibility." });
    }
  },
);
app.delete("/api/seasons/:id", sameOrigin, (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1)
    return res.status(404).json({ error: "Season not found." });
  const byIdentity = Boolean(
    signedIn(req) && signedIn(req) === seasonStore.ownerOf(id),
  );
  if (!ownerKeyHash && !byIdentity)
    return res
      .status(503)
      .json({ error: "Season deletion is not configured on this server." });
  if (!byIdentity && Date.now() < ownerLockUntil)
    return res
      .status(429)
      .json({ error: "Too many attempts. Try again later." });
  const supplied = req.get("Authorization") || "";
  const candidate = crypto
    .createHash("sha256")
    .update(supplied.startsWith("Bearer ") ? supplied.slice(7) : "")
    .digest();
  if (!byIdentity && !crypto.timingSafeEqual(candidate, ownerKeyHash)) {
    if (++failedOwnerAttempts >= 8) {
      ownerLockUntil = Date.now() + 15 * 60 * 1000;
      failedOwnerAttempts = 0;
    }
    return res.status(401).json({ error: "Incorrect owner key." });
  }
  failedOwnerAttempts = 0;
  try {
    if (!seasonStore.remove(id))
      return res.status(404).json({ error: "Season not found." });
    updateRoomsForSeason(id, { visible: false, deleted: true });
    return res.json({ ok: true });
  } catch (error) {
    console.error("Could not delete season:", error);
    return res.status(500).json({ error: "The season could not be deleted." });
  }
});
app.use(
  express.static(DIST, {
    maxAge: "1h",
    etag: true,
    setHeaders(res, file) {
      if (path.basename(file) === "index.html")
        res.setHeader("Cache-Control", "no-cache");
      else if (file.includes(`${path.sep}assets${path.sep}`))
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      else if (path.dirname(file) === path.join(DIST, "player-portraits"))
        res.setHeader(
          "Cache-Control",
          "public, max-age=86400, stale-while-revalidate=86400",
        );
    },
  }),
);
// The VM keeps each release in releases/<commit>/dist. Existing tabs may
// still request a lazy-loaded chunk from one of the previous releases.
const releaseDirectory = path.dirname(DIST);
const releasesDirectory = path.dirname(releaseDirectory);
if (
  path.basename(releasesDirectory) === "releases" &&
  /^[a-f0-9]{40}$/.test(path.basename(releaseDirectory))
) {
  const recentAssets = fs
    .readdirSync(releasesDirectory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^[a-f0-9]{40}$/.test(entry.name) &&
        entry.name !== path.basename(releaseDirectory),
    )
    .map((entry) => {
      const release = path.join(releasesDirectory, entry.name);
      return {
        directory: path.join(release, "dist", "assets"),
        modified: fs.statSync(release, { throwIfNoEntry: false })?.mtimeMs ?? 0,
      };
    })
    .filter(({ directory }) => fs.existsSync(directory))
    .sort((a, b) => b.modified - a.modified)
    .slice(0, 3);
  for (const { directory } of recentAssets) {
    app.use(
      "/assets",
      express.static(directory, {
        maxAge: "1y",
        immutable: true,
        index: false,
      }),
    );
  }
}
app.use("/assets", (_req, res) =>
  res
    .set("Cache-Control", "no-store")
    .status(404)
    .type("text/plain")
    .send("Asset not found."),
);
// Saved seasons and room checkpoints can still contain the old image URLs.
app.get(
  /^\/player-portraits\/([a-z0-9-]+)\.(?:jpe?g|png|avif)$/,
  (req, res) => {
    const photo = playersById.get(req.params[0])?.photo;
    if (photo?.endsWith(".webp")) return res.redirect(photo);
    return res.sendStatus(404);
  },
);
app.use("/player-portraits", (_req, res) => res.sendStatus(404));
app.get("*", (req, res, next) => {
  if (/^\/api(?:\/|$)/i.test(req.path) || path.posix.extname(req.path))
    return next();
  res.sendFile(path.join(DIST, "index.html"), {
    headers: { "Cache-Control": "no-cache" },
  });
});

function makeCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  do {
    code = Array.from(
      { length: 5 },
      () => alphabet[crypto.randomInt(alphabet.length)],
    ).join("");
  } while (rooms.has(code));
  return code;
}
function getRoomAndUser(socket) {
  const code = socket.data.roomCode;
  const room = code && rooms.get(code);
  const user =
    room &&
    room.users.find(
      (u) => u.id === socket.data.userId && u.socketId === socket.id,
    );
  return { room, user };
}
function emitError(socket, message, code) {
  socket.emit("app:error", { message, code });
}
function hasSeatIdentity(socket, user) {
  return Boolean(user.identityId && socketIdentity(socket) === user.identityId);
}
function seatForBrowser(room, hash, identity) {
  if (!hash) return null;
  return room.users.find(
    (user) =>
      user.browserSessionHash === hash &&
      (user.identityId
        ? user.identityId === identity
        : !room.settings.identifiedOnly),
  );
}
function rejectRoomIdentity(socket, user, acknowledge) {
  const message = user
    ? "Identify yourself with the ID you used for this seat to continue."
    : "Identify yourself before joining this room.";
  emitError(socket, message, "ROOM_IDENTITY_REQUIRED");
  if (typeof acknowledge === "function") acknowledge({ ok: false, message });
}
function roomFailure(socket, acknowledge, code, message) {
  if (typeof acknowledge === "function")
    acknowledge({ ok: false, code, message });
  else emitError(socket, message, code);
}
function verifyHost(socket, room, user) {
  if (!room || !user) {
    emitError(
      socket,
      "Your room session was not found. Rejoin with the room code.",
    );
    return false;
  }
  if (!game.hostCheck(room, user.id)) {
    emitError(socket, "Only the host can do that.");
    return false;
  }
  return true;
}
function newCredential() {
  return crypto.randomBytes(32).toString("base64url");
}
function credentialHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
function isCredential(token) {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}
function validCredential(user, token) {
  if (!user?.credentialHash || !isCredential(token)) return false;
  const actual = Buffer.from(credentialHash(token), "hex");
  const expected = Buffer.from(user.credentialHash, "hex");
  return (
    actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected)
  );
}
function offerSeatRecovery(room, user) {
  return {
    recoveryId: recoveryProof(room, user, Date.now() + 5 * 60 * 1000),
    code: room.code,
    name: user.name,
    teamName: user.teamName,
  };
}

function recoveryProof(room, user, expiresAt) {
  const proof = crypto
    .createHmac("sha256", seatRecoveryKey)
    .update(
      JSON.stringify([
        room.code,
        user.id,
        user.identityId,
        user.credentialHash,
        expiresAt,
      ]),
    )
    .digest("base64url");
  return `${expiresAt}.${proof}`;
}
function resumePendingJoin(socket, room, joinToken, acknowledge) {
  if (!room || !isCredential(joinToken)) return false;
  const user = room.users.find((candidate) =>
    validCredential(candidate, joinToken),
  );
  if (!user) return false;
  if (
    (user.identityId || room.settings.identifiedOnly) &&
    !hasSeatIdentity(socket, user)
  ) {
    roomFailure(
      socket,
      acknowledge,
      "ROOM_IDENTITY_REQUIRED",
      "Identify yourself with the ID you used for this seat to continue.",
    );
    return true;
  }
  joinSocket(socket, room, user, joinToken);
  if (typeof acknowledge === "function")
    acknowledge({ ok: true, joined: true });
  return true;
}
function leaveCurrentRoom(socket) {
  const { room, user } = getRoomAndUser(socket);
  if (!room || !user) return;
  socket.leave(room.code);
  socket.leave(compactChannel(room.code));
  socket.leave(deltaChannel(room.code));
  if (socketByUser.get(user.id) === socket.id) socketByUser.delete(user.id);
  user.connected = false;
  user.socketId = null;
  if (room.users.every((candidate) => !candidate.connected))
    room.emptySince = Date.now();
  socket.data.roomCode = null;
  socket.data.userId = null;
  game.broadcast(io, room, false);
}
function joinSocket(
  socket,
  room,
  user,
  reconnectToken,
  hostRecoveryToken,
  resume,
) {
  if (
    socket.data.roomCode &&
    (socket.data.roomCode !== room.code || socket.data.userId !== user.id)
  ) {
    leaveCurrentRoom(socket);
  }
  const previousSocket =
    user.socketId && user.socketId !== socket.id
      ? io.sockets.sockets.get(user.socketId)
      : null;
  if (previousSocket) {
    previousSocket.emit("room:replaced", {
      message: "This seat was opened in another tab or browser.",
    });
    previousSocket.leave(room.code);
    previousSocket.data.roomCode = null;
    previousSocket.data.userId = null;
    previousSocket.disconnect(true);
  }
  user.connected = true;
  const browserHash = socket.request.arenaBrowserHash;
  const browserSession = Boolean(
    browserHash && (!user.identityId || hasSeatIdentity(socket, user)),
  );
  if (browserSession) {
    for (const other of room.users) {
      if (other !== user && other.browserSessionHash === browserHash) {
        delete other.browserSessionHash;
        delete other.browserSessionUsedAt;
      }
    }
    user.browserSessionHash = browserHash;
    user.browserSessionUsedAt = Date.now();
  } else if (reconnectToken) {
    // An explicit legacy takeover must also revoke the previous device binding.
    delete user.browserSessionHash;
    delete user.browserSessionUsedAt;
  }
  room.emptySince = null;
  game.assignUser(socket, room, user);
  socket.join(room.code);
  if (supportsCompactRoom(socket)) {
    socket.join(compactChannel(room.code));
    if (socket.handshake.auth.deltas === 1)
      socket.join(deltaChannel(room.code));
  }
  socketByUser.set(user.id, socket.id);
  metrics.event(
    "seat",
    socket,
    room,
    user,
    previousSocket ? "replaced" : "attached",
  );
  // Version numbers start over after a restart. Only reuse an in-memory
  // baseline from the same room instance, after all seat checks have passed.
  const streamId = supportsCompactRoom(socket) ? roomStream(room) : null;
  const resumeVersion =
    streamId &&
    resume?.streamId === streamId &&
    Number.isSafeInteger(resume.version) &&
    ["auction", "lobby"].includes(room.phase)
      ? resume.version
      : null;
  socket.emit("room:joined", {
    ...(streamId && { streamId, resumeVersion }),
    roomCode: room.code,
    userId: user.id,
    hostId: room.hostId,
    isHost: user.id === room.hostId,
    identified: hasSeatIdentity(socket, user),
    browserSession,
    ...(reconnectToken ? { reconnectToken } : {}),
    ...(hostRecoveryToken ? { hostRecoveryToken } : {}),
  });
  if (resumeVersion !== null) {
    const method = game.synchronizeRoom(
      socket,
      room,
      user,
      resumeVersion,
      false,
    );
    metrics.event("sync", socket, room, user, method);
  } else game.sendSnapshot(socket, room, user);
  game.broadcast(io, room);
}
function normalizeName(name) {
  if (typeof name !== "string") return "";
  return name.trim().replace(/\s+/g, " ").slice(0, 22);
}
function buildUser(name, teamId) {
  const franchise = game.FRANCHISES.find((f) => f.id === teamId);
  if (!franchise) return null;
  return {
    id: crypto.randomUUID(),
    name,
    teamId: franchise.id,
    teamName: franchise.name,
    teamShort: franchise.short,
    teamColor: franchise.color,
  };
}
function setNotice(room, notice) {
  room.lastNotice = notice;
}

io.on("connection", (socket) => {
  if (io.engine.clientsCount > 500) {
    socket.disconnect(true);
    return;
  }
  socket.emit("app:connected", {
    ok: true,
    browserSessions: Boolean(socket.request.arenaBrowserHash),
    pool: playerPool,
  });
  const onAction = (event, handler) => safeOn(socket, event, handler);

  const objectEvents = new Set([
    "room:create",
    "room:join",
    "room:rejoin",
    "room:findSeat",
    "room:recoverSeat",
    "room:recoverHost",
    "host:transfer",
    "host:kickUser",
    "host:settings",
    "host:skipPlayer",
    "lobby:retain",
    "auction:bid",
    "auction:bidStatus",
    "auction:rtmToggle",
    "auction:out",
    "trade:propose",
    "trade:respond",
    "simulation:chooseToss",
  ]);
  const booleanEvents = new Set([
    "lobby:ready",
    "lineup:ready",
    "auction:autoSkip",
  ]);
  let eventWindow = Date.now();
  let eventCount = 0;
  socket.use((packet, next) => {
    if (shuttingDown) return;
    const [event, payload] = packet;
    const now = Date.now();
    if (now - eventWindow >= 1000) {
      eventWindow = now;
      eventCount = 0;
    }
    eventCount += 1;
    if (eventCount > 50) {
      socket.disconnect(true);
      return;
    }
    const { room, user } = getRoomAndUser(socket);
    if (
      room?.settings.identifiedOnly &&
      user &&
      !hasSeatIdentity(socket, user)
    ) {
      leaveCurrentRoom(socket);
      return rejectRoomIdentity(socket, user, packet.at(-1));
    }
    if (
      objectEvents.has(event) &&
      (!payload || typeof payload !== "object" || Array.isArray(payload))
    ) {
      roomFailure(
        socket,
        packet.at(-1),
        "INVALID_ACTION",
        "Invalid action data.",
      );
      return;
    }
    if (booleanEvents.has(event) && typeof payload !== "boolean") {
      emitError(socket, "Invalid action data.");
      return;
    }
    if (event === "lineup:set" && (!payload || typeof payload !== "object")) {
      emitError(socket, "Invalid playing XI.");
      if (typeof packet[packet.length - 1] === "function")
        packet[packet.length - 1]({
          ok: false,
          message: "Invalid playing XI.",
        });
      return;
    }
    const stringField = (key, max = 128) =>
      typeof payload[key] === "string" && payload[key].length <= max;
    const invalid =
      (event === "host:kickUser" && !stringField("userId")) ||
      (event === "host:transfer" && !stringField("userId")) ||
      (event === "room:recoverHost" &&
        (!stringField("code", 32) || !stringField("recoveryToken"))) ||
      (event === "room:rejoin" &&
        (!stringField("code", 32) ||
          !stringField("userId") ||
          !stringField("reconnectToken"))) ||
      (["room:join", "room:findSeat"].includes(event) &&
        (!stringField("code", 32) ||
          (payload.joinToken !== undefined &&
            !isCredential(payload.joinToken)))) ||
      (event === "room:recoverSeat" &&
        (!stringField("code", 32) || !stringField("recoveryId"))) ||
      (event === "lobby:retain" &&
        (!stringField("playerId") || typeof payload.selected !== "boolean")) ||
      (event === "auction:bid" &&
        (!stringField("lotId") ||
          !stringField("actionId") ||
          typeof payload.expectedBid !== "number" ||
          !Number.isFinite(payload.expectedBid) ||
          (payload.multiplier !== undefined &&
            typeof payload.multiplier !== "number"))) ||
      (event === "auction:bidStatus" && !stringField("actionId")) ||
      (event === "auction:rtmToggle" &&
        (!stringField("lotId") || typeof payload.enabled !== "boolean")) ||
      (event === "auction:out" && !stringField("lotId")) ||
      (event === "host:skipPlayer" && !stringField("lotId")) ||
      (event === "simulation:chooseToss" &&
        (!stringField("matchId") || !stringField("decision", 4))) ||
      (event === "trade:propose" &&
        !["toUserId", "myPlayerId", "theirPlayerId"].every((key) =>
          stringField(key),
        )) ||
      (event === "trade:respond" &&
        (!stringField("offerId") || typeof payload.accept !== "boolean"));
    if (invalid) {
      roomFailure(
        socket,
        packet.at(-1),
        "INVALID_ACTION",
        "Invalid action data.",
      );
      return;
    }
    if (event === "lineup:set") {
      const ids = Array.isArray(payload) ? payload : payload.playerIds;
      const bowlers = Array.isArray(payload) ? undefined : payload.bowlerIds;
      if (
        !Array.isArray(ids) ||
        ids.length > 11 ||
        ids.some((id) => typeof id !== "string" || id.length > 128) ||
        (bowlers !== undefined &&
          (!Array.isArray(bowlers) ||
            bowlers.length > 7 ||
            bowlers.some((id) => typeof id !== "string" || id.length > 128)))
      ) {
        emitError(socket, "Invalid playing XI.");
        if (typeof packet[packet.length - 1] === "function")
          packet[packet.length - 1]({
            ok: false,
            message: "Invalid playing XI.",
          });
        return;
      }
    }
    next();
  });

  onAction("room:create", ({ name: rawName, teamId } = {}) => {
    if (rooms.size >= maxRooms)
      return emitError(
        socket,
        "The server has reached its room limit. Try again later.",
      );
    const name = normalizeName(rawName);
    if (name.length < 2)
      return emitError(
        socket,
        "Choose a display name with at least 2 characters.",
      );
    const user = buildUser(name, teamId);
    if (!user) return emitError(socket, "Choose an IPL franchise first.");
    user.identityId = socketIdentity(socket);
    const reconnectToken = newCredential();
    user.credentialHash = credentialHash(reconnectToken);
    const hostRecoveryToken = newCredential();
    const code = makeCode();
    const room = game.createRoom(code, user, DB);
    room.hostRecoveryHash = credentialHash(hostRecoveryToken);
    room.emptySince = null;
    registerRoom(room);
    joinSocket(socket, room, user, reconnectToken, hostRecoveryToken);
  });

  const seatForIdentity = (room, identityId) =>
    identityId
      ? room.users.find((user) => user.identityId === identityId)
      : null;

  onAction("room:findSeat", ({ code, joinToken }, acknowledge) => {
    if (typeof acknowledge !== "function") return;
    const room = rooms.get(code.trim().toUpperCase());
    if (resumePendingJoin(socket, room, joinToken, acknowledge)) return;
    const identityId = socketIdentity(socket);
    const browserSeat =
      room && seatForBrowser(room, socket.request.arenaBrowserHash, identityId);
    if (
      browserSeat &&
      (!browserSeat.connected || browserSeat.socketId === socket.id)
    ) {
      const token = newCredential();
      browserSeat.credentialHash = credentialHash(token);
      joinSocket(socket, room, browserSeat, token);
      return acknowledge({ ok: true, joined: true });
    }
    const user = room && (seatForIdentity(room, identityId) || browserSeat);
    acknowledge({
      ok: true,
      seat: user ? offerSeatRecovery(room, user) : null,
    });
  });

  onAction("room:recoverSeat", ({ code, recoveryId }, acknowledge) => {
    const room = rooms.get(code.trim().toUpperCase());
    const identityId = socketIdentity(socket);
    const user =
      room &&
      (seatForIdentity(room, identityId) ||
        seatForBrowser(room, socket.request.arenaBrowserHash, identityId));
    const match = /^(\d{13})\.[A-Za-z0-9_-]{43}$/.exec(recoveryId);
    const expiresAt = Number(match?.[1]);
    if (
      !user ||
      !match ||
      Date.now() >= expiresAt ||
      !crypto.timingSafeEqual(
        Buffer.from(recoveryId),
        Buffer.from(recoveryProof(room, user, expiresAt)),
      )
    ) {
      return roomFailure(
        socket,
        acknowledge,
        "ROOM_RECOVERY_EXPIRED",
        "Check for your saved seat again, then confirm to continue.",
      );
    }
    const reconnectToken = newCredential();
    user.credentialHash = credentialHash(reconnectToken);
    const hostRecoveryToken =
      user.id === room.hostId ? newCredential() : undefined;
    if (hostRecoveryToken)
      room.hostRecoveryHash = credentialHash(hostRecoveryToken);
    joinSocket(socket, room, user, reconnectToken, hostRecoveryToken);
    if (typeof acknowledge === "function") acknowledge({ ok: true });
  });

  onAction(
    "room:join",
    (
      { code: rawCode, name: rawName, teamId, resumeUserId, joinToken } = {},
      acknowledge,
    ) => {
      const fail = (code, message) =>
        roomFailure(socket, acknowledge, code, message);
      const code = rawCode
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
      const room = rooms.get(code);
      if (!room)
        return fail(
          "ROOM_NOT_FOUND",
          "Room not found. Check the code and make sure the host server is running.",
        );
      if (resumeUserId)
        return fail(
          "ROOM_SEAT_INVALID",
          "Use your saved session credentials to rejoin.",
        );
      if (resumePendingJoin(socket, room, joinToken, acknowledge)) return;
      const identityId = socketIdentity(socket);
      const existing =
        seatForIdentity(room, identityId) ||
        seatForBrowser(room, socket.request.arenaBrowserHash, identityId);
      if (existing) {
        if (typeof acknowledge === "function")
          return acknowledge({
            ok: true,
            seat: offerSeatRecovery(room, existing),
          });
        return emitError(
          socket,
          "This identity already has a seat. Update the page to recover it.",
          "ROOM_SEAT_EXISTS",
        );
      }
      const name = normalizeName(rawName) || identityId || "";
      if (name.length < 2)
        return fail(
          "ROOM_JOIN_INVALID",
          "Choose a display name with at least 2 characters.",
        );
      const user = buildUser(name, teamId);
      if (!user)
        return fail("ROOM_JOIN_INVALID", "Choose an IPL franchise first.");
      user.identityId = identityId;
      if (room.settings.identifiedOnly && !user.identityId)
        return fail(
          "ROOM_IDENTITY_REQUIRED",
          "Identify yourself before joining this room.",
        );
      const reconnectToken = joinToken || newCredential();
      user.credentialHash = credentialHash(reconnectToken);
      const result = game.addUser(room, user);
      if (result.error) return fail("ROOM_JOIN_INVALID", result.error);
      if (room.phase === "auction") {
        game.refreshCurrentLotRtmHolder(room);
        setNotice(room, {
          kind: "join",
          text: `${user.name} joined the room mid-auction.`,
        });
      }
      joinSocket(socket, room, user, reconnectToken);
      if (typeof acknowledge === "function") acknowledge({ ok: true });
    },
  );

  onAction(
    "room:rejoin",
    ({ code, userId, reconnectToken, resume }, acknowledge) => {
      const room = rooms.get(code.trim().toUpperCase());
      if (!room)
        return roomFailure(
          socket,
          acknowledge,
          "ROOM_NOT_FOUND",
          "This room is no longer available. Check the room code with the host.",
        );
      const user = room && room.users.find((u) => u.id === userId);
      if (!validCredential(user, reconnectToken))
        return roomFailure(
          socket,
          acknowledge,
          "ROOM_SEAT_INVALID",
          "Your saved seat credentials could not be verified. Identify yourself to recover it.",
        );
      if (
        (user.identityId || room.settings.identifiedOnly) &&
        !hasSeatIdentity(socket, user)
      )
        return roomFailure(
          socket,
          acknowledge,
          "ROOM_IDENTITY_REQUIRED",
          "Identify yourself with the ID you used for this seat to continue.",
        );
      joinSocket(socket, room, user, reconnectToken, undefined, resume);
      if (typeof acknowledge === "function") acknowledge({ ok: true });
    },
  );

  onAction("room:sync", (payload, acknowledge) => {
    const { room, user } = getRoomAndUser(socket);
    if (!room || !user) {
      return roomFailure(
        socket,
        acknowledge,
        "ROOM_SEAT_INVALID",
        "Rejoin the room to synchronize.",
      );
    }
    const version = room.publicVersion || 0;
    const latestBall =
      room.currentMatch?.live && room.currentMatch.recentBalls?.at(-1)?.key;
    const snapshotRequired =
      supportsCompactRoom(socket) && latestBall && latestBall !== payload?.ball;
    const repaired = payload?.version !== version || Boolean(snapshotRequired);
    if (repaired) {
      const method = game.synchronizeRoom(
        socket,
        room,
        user,
        payload?.version,
        snapshotRequired,
      );
      metrics.event("sync", socket, room, user, method);
    }
    if (typeof acknowledge === "function")
      acknowledge({
        ok: true,
        version,
        repaired,
        ...(payload?.clock === true && { serverTime: Date.now() }),
      });
  });

  onAction("host:recordSeason", (acknowledgement) => {
    const { room, user } = getRoomAndUser(socket);
    const fail = (message) => {
      emitError(socket, message);
      if (typeof acknowledgement === "function")
        acknowledgement({ ok: false, message });
    };
    if (!room || !user || !game.hostCheck(room, user.id))
      return fail("Only the host can record this season.");
    if (!hasSeatIdentity(socket, user))
      return fail("Identify yourself as the host to record this season.");
    if (!room.settings.recordSeason)
      return fail("Season recording was not enabled in host options.");
    if (room.phase !== "complete")
      return fail("Only a completed season can be recorded.");
    try {
      room.seasonKey ||= crypto
        .createHash("sha256")
        .update(`${room.code}:${room.createdAt}:${room.hostId}`)
        .digest("hex");
      const saved = seasonStore.save(room.seasonKey, makeSeasonSnapshot(room));
      room.archivedSeasonId = saved.id;
      if (room.isArchivedSeasonHidden())
        return fail("This season is unavailable in the archive.");
      room.lastNotice = {
        kind: "seasonRecorded",
        text: `Season ${saved.id} was recorded.`,
      };
      game.broadcast(io, room);
      if (typeof acknowledgement === "function")
        acknowledgement({
          ok: true,
          id: saved.id,
          path: `/s/${saved.id}`,
          created: saved.created,
        });
    } catch (error) {
      console.error("Could not record season:", error);
      fail(
        "Could not record the season. Check the server logs and storage, then try again.",
      );
    }
  });

  onAction("room:recoverHost", ({ code, recoveryToken } = {}) => {
    const room = rooms.get(code.trim().toUpperCase());
    const host =
      room && room.users.find((candidate) => candidate.id === room.hostId);
    if (
      !host ||
      !validCredential({ credentialHash: room.hostRecoveryHash }, recoveryToken)
    )
      return emitError(socket, "Host recovery code or room not found.");
    if (room.settings.identifiedOnly && !hasSeatIdentity(socket, host))
      return rejectRoomIdentity(socket, host);
    const reconnectToken = newCredential();
    const hostRecoveryToken = newCredential();
    host.credentialHash = credentialHash(reconnectToken);
    room.hostRecoveryHash = credentialHash(hostRecoveryToken);
    joinSocket(socket, room, host, reconnectToken, hostRecoveryToken);
  });

  onAction("host:rotateRecovery", async () => {
    const { room, user } = getRoomAndUser(socket);
    if (!verifyHost(socket, room, user)) return;
    const hostRecoveryToken = newCredential();
    room.hostRecoveryHash = credentialHash(hostRecoveryToken);
    await room.saveCheckpoint?.(room);
    socket.emit("host:recoveryToken", { hostRecoveryToken });
  });

  onAction("host:transfer", ({ userId } = {}) => {
    const { room, user } = getRoomAndUser(socket);
    if (!verifyHost(socket, room, user)) return;
    const target = room.users.find(
      (candidate) => candidate.id === userId && candidate.id !== user.id,
    );
    const targetSocket =
      target?.socketId && io.sockets.sockets.get(target.socketId);
    if (!target || !target.connected || !targetSocket)
      return emitError(socket, "Choose a connected player to become host.");
    const hostRecoveryToken = newCredential();
    room.hostRecoveryHash = credentialHash(hostRecoveryToken);
    room.hostId = target.id;
    user.isHost = false;
    target.isHost = true;
    room.lastNotice = {
      kind: "hostTransfer",
      text: `${target.name} is now the host.`,
    };
    targetSocket.emit("host:recoveryToken", { hostRecoveryToken });
    game.broadcast(io, room);
  });

  onAction("host:kickUser", ({ userId } = {}) => {
    const { room, user: host } = getRoomAndUser(socket);
    if (!verifyHost(socket, room, host)) return;
    if (
      !["lobby", "auction", "auctionResults", "lineup"].includes(room.phase)
    ) {
      return emitError(
        socket,
        "Players can only be removed before the league simulation starts.",
      );
    }

    const target = room.users.find((u) => u.id === String(userId || ""));
    if (!target)
      return emitError(socket, "That player is no longer in this room.");
    if (target.id === host.id || target.id === room.hostId)
      return emitError(socket, "The host cannot remove themselves.");

    // Return any players bought by this user to the unsold pool so the group can auction them again.
    const recoveredSales = room.sold.filter(
      (sale) => sale.userId === target.id,
    );
    for (const sale of recoveredSales) {
      if (!room.unsold.some((entry) => entry.player?.id === sale.player.id)) {
        room.unsold.push({
          player: sale.player,
          basePrice: sale.player.basePrice,
          lotNumber: sale.lotNumber,
        });
      }
      const history = room.lotHistory.find(
        (entry) =>
          entry.lotNumber === sale.lotNumber &&
          entry.playerId === sale.player.id,
      );
      if (history) {
        history.result = "UNSOLD";
        history.teamName = null;
        history.price = null;
      }
    }
    room.sold = room.sold.filter((sale) => sale.userId !== target.id);
    const releasedRetentions = target.squad
      .filter((player) => player.retained)
      .map(
        ({ retained: _retained, purchasePrice: _price, ...player }) => player,
      );
    if (releasedRetentions.length) {
      room.auctionQueue.push(...releasedRetentions);
      room.totalLots += releasedRetentions.length;
      if (room.currentLot) room.currentLot.totalLots = room.totalLots;
    }

    // If the removed user was leading the current lot, cancel their bid and restart the clock.
    if (
      room.phase === "auction" &&
      room.currentLot?.currentBidderId === target.id
    ) {
      room.currentLot.currentBidderId = null;
      room.currentLot.currentBid = room.currentLot.basePrice;
      if (room.auctionTimeout) clearTimeout(room.auctionTimeout);
      room.auctionTimeout = null;
      if (room.auctionPaused) {
        room.auctionRemainingMs = Math.max(
          1000,
          room.auctionRemainingMs || room.settings.bidSeconds * 1000,
        );
        room.auctionEndsAt = null;
      } else {
        room.auctionRemainingMs = room.settings.bidSeconds * 1000;
        room.auctionEndsAt = Date.now() + room.auctionRemainingMs;
        room.auctionTimeout = setTimeout(
          () => game.settleLot(io, room, false),
          room.auctionRemainingMs,
        );
      }
    }

    const removedSocketId = socketByUser.get(target.id);
    const removedSocket = removedSocketId
      ? io.sockets.sockets.get(removedSocketId)
      : null;
    if (removedSocket) {
      removedSocket.emit("room:kicked", {
        message: `The host removed ${target.name} from the room.`,
      });
      removedSocket.leave(room.code);
      removedSocket.leave(compactChannel(room.code));
      removedSocket.leave(deltaChannel(room.code));
      removedSocket.data.roomCode = null;
      removedSocket.data.userId = null;
    }
    socketByUser.delete(target.id);

    const recoveredCount = recoveredSales.length + releasedRetentions.length;
    const wasLineupPhase = room.phase === "lineup";
    room.tradeOffers = (room.tradeOffers || []).filter(
      (offer) => offer.fromId !== target.id && offer.toId !== target.id,
    );
    room.users = room.users.filter((u) => u.id !== target.id);
    if (room.currentLot) game.refreshCurrentLotRtmHolder(room);
    if (room.currentLot?.outUserIds) {
      room.currentLot.outUserIds = room.currentLot.outUserIds.filter(
        (id) => id !== target.id,
      );
    }
    target.squad = [];
    target.lineup = [];
    target.bowlerIds = [];
    target.xiReady = false;

    // Removing a team during XI selection invalidates the previous readiness checks.
    // Return everyone to auction results, where the recovered players can be re-auctioned.
    if (room.phase === "lineup") {
      room.phase = "auctionResults";
      for (const remainingUser of room.users) {
        remainingUser.lineup = [];
        remainingUser.bowlerIds = [];
        remainingUser.xiReady = false;
      }
    }

    const recoveredMessage = recoveredCount
      ? ` ${recoveredCount} squad player${recoveredCount === 1 ? "" : "s"} returned to the auction pool.`
      : "";
    const lineupMessage = wasLineupPhase
      ? " The room returned to Auction Results and all remaining teams must select their XIs again."
      : "";
    room.lastNotice = {
      kind: "userRemoved",
      text: `${target.name} (${target.teamShort}) was removed by the host.${recoveredMessage}${lineupMessage}`,
    };
    if (
      room.phase === "auction" &&
      room.currentLot &&
      !room.currentLot.currentBidderId &&
      room.users.length > 0 &&
      room.users.every((roomUser) =>
        (room.currentLot.outUserIds || []).includes(roomUser.id),
      )
    ) {
      game.settleLot(io, room, false);
      return;
    }
    if (game.shouldFastSettleLot(room)) {
      game.settleLot(io, room, false, true);
      return;
    }
    game.broadcast(io, room);
  });

  onAction("lobby:ready", (ready) => {
    const { room, user } = getRoomAndUser(socket);
    if (!room || !user || room.phase !== "lobby") return;
    user.ready = Boolean(ready);
    setNotice(room, {
      kind: "ready",
      text: `${user.name} ${user.ready ? "is ready" : "is not ready"}.`,
    });
    game.broadcast(io, room);
  });

  onAction("lobby:retain", ({ playerId, selected }) => {
    const { room, user } = getRoomAndUser(socket);
    if (!room || !user || !hasSeatIdentity(socket, user))
      return emitError(socket, "Identify yourself to select retained players.");
    const result = game.setRetention(room, user, playerId, selected);
    if (result.error) return emitError(socket, result.error);
    game.broadcast(io, room, false, true);
  });

  onAction("host:settings", (patch = {}) => {
    const { room, user } = getRoomAndUser(socket);
    if (!verifyHost(socket, room, user) || room.phase !== "lobby") return;
    if (typeof patch.identifiedOnly === "boolean") {
      if (!hasSeatIdentity(socket, user))
        return emitError(
          socket,
          "Identify yourself as the host to change room access.",
        );
      if (patch.identifiedOnly && room.users.some((entry) => !entry.identityId))
        return emitError(
          socket,
          "Remove guest seats before turning on identified-only access.",
        );
    }
    if (
      patch.retentionEnabled === true &&
      (!room.settings.retentionEnabled || room.previousSeason === undefined)
    ) {
      room.previousSeason = seasonStore.latestRoster();
      room.previousSeasonUnavailable = false;
    }
    if (typeof patch.identifiedOnly === "boolean")
      room.settings.identifiedOnly = patch.identifiedOnly;
    const { retentionEnabled, retentionLimit, includeLegends } = room.settings;
    if (Object.prototype.hasOwnProperty.call(patch, "recordSeason")) {
      if (patch.recordSeason === false) {
        room.settings.recordSeason = false;
        room.recordingOwnerIdentityId = null;
      } else if (patch.recordSeason === true && hasSeatIdentity(socket, user)) {
        room.settings.recordSeason = true;
        room.recordingOwnerIdentityId = user.identityId;
      }
    }
    const allowed = {
      bidSeconds: [5, 10, 15, 20, 30],
      startingPurse: [60, 80, 100, 120, 150, 200],
      includeLegends: [true, false],
      compactAuction: [true, false],
      showRatings: [true, false],
      legendAuctionLimit: [4, 5, 6, 7, 8, "unlimited"],
      rtmEnabled: [true, false],
      rtmUses: [1, 2, 3, 4],
      rtmPublicStatus: [true, false],
      retentionEnabled: [true, false],
      retentionLimit: [1, 2, 3],
      tradesEnabled: [true, false],
      tradeLimit: [1, 2, 3, 4, 5, 6, 8, 10],
    };
    for (const [key, choices] of Object.entries(allowed)) {
      if (
        Object.prototype.hasOwnProperty.call(patch, key) &&
        choices.includes(patch[key])
      )
        room.settings[key] = patch[key];
    }
    if (Object.prototype.hasOwnProperty.call(patch, "bidMultipliers")) {
      const values = patch.bidMultipliers;
      if (
        Array.isArray(values) &&
        values.length <= 5 &&
        values.every((v) => game.AVAILABLE_BID_MULTIPLIERS.includes(v)) &&
        new Set(values).size === values.length
      ) {
        room.settings.bidMultipliers = game.AVAILABLE_BID_MULTIPLIERS.filter(
          (v) => values.includes(v),
        );
      }
    }
    if (
      Boolean(retentionEnabled) !== Boolean(room.settings.retentionEnabled) ||
      (room.settings.retentionEnabled &&
        (retentionLimit !== room.settings.retentionLimit ||
          includeLegends !== room.settings.includeLegends))
    )
      game.resetRetentionReadiness(room);
    for (const u of room.users) u.purse = room.settings.startingPurse;
    setNotice(room, { kind: "settings", text: "Auction settings updated." });
    game.broadcast(io, room);
  });

  onAction("host:startAuction", () => {
    const { room, user } = getRoomAndUser(socket);
    if (!verifyHost(socket, room, user)) return;
    const result = game.startAuction(io, room, DB, seasonStore.latestRoster);
    if (result.error) return emitError(socket, result.error);
  });

  const handlerContext = {
    socket,
    onAction,
    io,
    game,
    getRoomAndUser,
    hasSeatIdentity,
    verifyHost,
    emitError,
    setNotice,
    metrics,
  };
  registerAuctionHandlers(handlerContext);
  registerTradeHandlers(handlerContext);
  registerLineupHandlers(handlerContext);
  registerTournamentHandlers(handlerContext);

  onAction("disconnect", (reason) => {
    if (shuttingDown) return;
    const { room, user } = getRoomAndUser(socket);
    if (socketByUser.get(socket.data.userId) === socket.id)
      socketByUser.delete(socket.data.userId);
    if (room && user && user.socketId === socket.id) {
      metrics.event("seat", socket, room, user, reason);
      // A refresh or Wi-Fi drop should not delete a player's team.
      user.connected = false;
      if (user.socketId === socket.id) user.socketId = null;
      if (room.users.every((candidate) => !candidate.connected))
        room.emptySince = Date.now();
      if (game.shouldFastSettleLot(room)) {
        game.settleLot(io, room, false, true);
        return;
      }
      game.broadcast(io, room, false);
    }
  });
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(cleanupInterval);
  for (const room of rooms.values()) {
    if (room.phase === "auction" && room.currentLot) checkpoints.save(room);
    game.cleanupTimers(room);
  }
  await Promise.all([io.close(), checkpoints.flush()]);
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

const defaultHost = require.main === module ? "0.0.0.0" : "127.0.0.1";
server.listen(PORT, process.env.HOST || defaultHost, () => {
  console.log(`IPL Auction Arena running on http://localhost:${PORT}`);
  console.log(
    `Player database loaded: ${DB.players.length} players (${DB.players.filter((p) => p.legend).length} optional legends)`,
  );
});
module.exports = server;
