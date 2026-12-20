const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createHash } = require("node:crypto");

// Checkpoints are optional and local. Only serializable game state is stored;
// timers, open sockets, and cached network snapshots are reconstructed on load.
function createCheckpointStore({
  enabled,
  directory,
  observeWrite = () => {},
}) {
  const pending = new Map();
  const savedMatches = new Map();
  const matchRecords = new WeakMap();
  function fileFor(code) {
    if (!/^[A-Z2-9]{5}$/.test(code))
      throw new Error("Invalid checkpoint room code");
    return path.join(directory, `${code}.json`);
  }

  function matchDirectory(code) {
    return path.join(directory, `${code}.matches`);
  }

  function matchRecord(match) {
    let record = matchRecords.get(match);
    if (!record) {
      const contents = JSON.stringify(match);
      record = {
        match,
        key: createHash("sha256").update(contents).digest("hex"),
      };
      matchRecords.set(match, record);
    }
    return record;
  }

  // A standing bid changes the live lot, timer, notices and receipts only.
  // Reuse the serialized rosters and queue for adjacent bids on that lot.
  // Keep writing the complete, atomic v1 document for restart and rollback.
  const auctionBase = new WeakMap();
  function encode(room, data, version, savedAt, standingBid) {
    if (version !== 1 || room.phase !== "auction" || !room.currentLot) {
      auctionBase.delete(room);
      return JSON.stringify({ version, savedAt, room: data });
    }
    const {
      users,
      auctionQueue,
      auctionReserve,
      sold,
      unsold,
      lotHistory,
      ...live
    } = data;
    let base = auctionBase.get(room);
    if (
      !standingBid ||
      !base ||
      base.lot !== room.currentLot ||
      base.version + 1 !== room.publicVersion
    ) {
      const stable = JSON.stringify({
        users,
        auctionQueue,
        auctionReserve,
        sold,
        unsold,
        lotHistory,
      });
      base = { lot: room.currentLot, suffix: "," + stable.slice(1) + "}" };
      auctionBase.set(room, base);
    }
    base.version = room.publicVersion;
    // Splice inside the room object. Both fragments are JSON.stringify output.
    return (
      JSON.stringify({ version, savedAt, room: live }).slice(0, -2) +
      base.suffix
    );
  }

  function save(room, standingBid = false) {
    if (!enabled || room.destroyed) return true;
    const savedAt = Date.now();
    const data = { ...room };
    for (const key of [
      "auctionTimeout",
      "nextLotTimeout",
      "tickInterval",
      "liveTimeouts",
      "saveCheckpoint",
      "checkpointWrite",
      "publicFieldVersions",
      "recentBidRejections",
    ])
      delete data[key];
    data.users = room.users.map(({ socketId, ...user }) => ({
      ...user,
      connected: false,
    }));
    data.recentBidActions = [...(room.recentBidActions || new Map())];
    data.publicVersion = 0;
    if (room.phase === "auction" && !room.auctionPaused && room.currentLot) {
      data.auctionRemainingMs = Math.max(
        0,
        (room.auctionEndsAt || savedAt) - savedAt,
      );
    }
    const matches = data.matchResults?.map(matchRecord) || [];
    const version = matches.length ? 2 : 1;
    if (version === 2) {
      data.matchResults = matches.map(({ key }) => key);
      data.fixtures = data.fixtures.map(
        ({ result: _result, ...fixture }) => fixture,
      );
    }
    return enqueue(room.code, {
      version,
      matches,
      contents: encode(room, data, version, savedAt, standingBid),
    });
  }

  function remove(code) {
    if (!enabled) return;
    return enqueue(code, null);
  }

  // A newer full snapshot can satisfy saves that are still queued.
  function enqueue(code, job) {
    let entry = pending.get(code);
    const start = !entry;
    if (start) {
      entry = { next: undefined, completed: null };
      pending.set(code, entry);
    }
    const done = entry.next?.done ?? Promise.withResolvers();
    entry.next = { job, done };
    if (start) entry.completed = drain(code, entry);
    return done.promise;
  }

  async function writeAtomically(target, contents) {
    const temporary = `${target}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporary, contents, {
      mode: 0o600,
      flush: true,
    });
    await fs.promises.rename(temporary, target);
  }

  async function saveMatches(code, matches) {
    let stored = savedMatches.get(code);
    if (!stored) {
      stored = new Set();
      await fs.promises.mkdir(matchDirectory(code), {
        recursive: true,
        mode: 0o700,
      });
      savedMatches.set(code, stored);
    }
    for (const { key, match } of matches) {
      if (stored.has(key)) continue;
      await writeAtomically(
        path.join(matchDirectory(code), key + ".json"),
        JSON.stringify(match),
      );
      stored.add(key);
    }
  }

  async function drain(code, entry) {
    while (entry.next) {
      const { job, done } = entry.next;
      entry.next = undefined;
      const started = performance.now();
      let saved = false;
      try {
        const target = fileFor(code);
        const compact = path.join(directory, `${code}.state.json`);
        if (!job) {
          await fs.promises.rm(compact, { force: true });
          await fs.promises.rm(target, { force: true });
          await fs.promises.rm(matchDirectory(code), {
            recursive: true,
            force: true,
          });
          savedMatches.delete(code);
        } else {
          await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
          if (job.version === 2) await saveMatches(code, job.matches);
          await writeAtomically(
            job.version === 2 ? compact : target,
            job.contents,
          );
        }
        saved = true;
      } catch (error) {
        console.error(
          "Room checkpoint operation failed:",
          error.code || error.name,
        );
      }
      if (job) observeWrite(performance.now() - started, saved);
      done.resolve(saved);
    }
    pending.delete(code);
  }

  function flush() {
    return Promise.all([...pending.values()].map((entry) => entry.completed));
  }

  function load(maxAgeMs) {
    if (!enabled || !fs.existsSync(directory)) return [];
    const checkpoints = new Map();
    for (const name of fs.readdirSync(directory)) {
      if (!/^[A-Z2-9]{5}(?:\.state)?\.json$/.test(name)) continue;
      const code = name.slice(0, 5);
      try {
        const saved = JSON.parse(
          fs.readFileSync(path.join(directory, name), "utf8"),
        );
        if (
          ![1, 2].includes(saved.version) ||
          !saved.room ||
          saved.room.code !== name.slice(0, 5) ||
          !Array.isArray(saved.room.users) ||
          !Number.isFinite(saved.savedAt)
        )
          throw new Error("Invalid checkpoint");
        const entries = checkpoints.get(code) || [];
        entries.push(saved);
        checkpoints.set(code, entries);
      } catch (error) {
        console.error(`Skipping checkpoint ${name}: ${error.message}`);
      }
    }
    const result = [];
    for (const [code, entries] of checkpoints) {
      entries.sort((a, b) => b.savedAt - a.savedAt || b.version - a.version);
      if (Date.now() - entries[0].savedAt > maxAgeMs) {
        remove(code);
        continue;
      }
      for (const saved of entries) {
        if (Date.now() - saved.savedAt > maxAgeMs) break;
        try {
          result.push(restore(saved));
          break;
        } catch (error) {
          console.error(`Skipping checkpoint for ${code}: ${error.message}`);
        }
      }
    }
    return result;
  }

  function restore(saved) {
    const room = saved.room;
    if (saved.version === 2) {
      const paths = room.matchResults;
      room.matchResults = paths.map((key) => {
        if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key))
          throw new Error("Invalid match checkpoint key");
        const contents = fs.readFileSync(
          path.join(matchDirectory(room.code), key + ".json"),
          "utf8",
        );
        if (createHash("sha256").update(contents).digest("hex") !== key)
          throw new Error("Invalid match checkpoint checksum");
        const match = JSON.parse(contents);
        matchRecords.set(match, { key, match });
        return match;
      });
      savedMatches.set(room.code, new Set(paths));
      const matches = new Map(
        room.matchResults.map((match) => [match.id, match]),
      );
      for (const fixture of room.fixtures) {
        const match = matches.get(fixture.id);
        if (match) fixture.result = match;
      }
    }
    room.users = room.users.map((user) => ({
      ...user,
      connected: false,
      socketId: null,
    }));
    room.recentBidActions = new Map(
      Array.isArray(room.recentBidActions) ? room.recentBidActions : [],
    );
    room.auctionTimeout = null;
    room.nextLotTimeout = null;
    room.tickInterval = null;
    room.liveTimeouts = [];
    room.publicVersion = 0;
    room.publicFieldVersions = null;
    room.emptySince = Date.now();
    room.destroyed = false;
    if (room.phase === "auction") {
      room.auctionPaused = true;
      room.auctionEndsAt = null;
      room.lastNotice = {
        kind: "recovered",
        text: "The auction was restored and paused. The host can resume it.",
      };
    }
    if (["league", "playoffs", "final"].includes(room.phase)) {
      room.simulationPaused = true;
      room.lastNotice = {
        kind: "recovered",
        text: "The tournament was restored. The host can resume the simulation.",
      };
    }
    return room;
  }
  return { enabled, save, remove, load, flush };
}

module.exports = { createCheckpointStore };
