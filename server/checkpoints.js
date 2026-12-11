const fs = require("node:fs");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

// Checkpoints are optional and local. Only serializable game state is stored;
// timers, open sockets, and cached network snapshots are reconstructed on load.
function createCheckpointStore({
  enabled,
  directory,
  observeWrite = () => {},
}) {
  const pending = new Map();
  function fileFor(code) {
    if (!/^[A-Z2-9]{5}$/.test(code))
      throw new Error("Invalid checkpoint room code");
    return path.join(directory, `${code}.json`);
  }

  function save(room) {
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
    return enqueue(
      room.code,
      JSON.stringify({ version: 1, savedAt, room: data }),
    );
  }

  function remove(code) {
    if (!enabled) return;
    return enqueue(code, null);
  }

  // A newer full snapshot can satisfy saves that are still queued.
  function enqueue(code, contents) {
    let entry = pending.get(code);
    const start = !entry;
    if (start) {
      entry = { next: undefined, completed: null };
      pending.set(code, entry);
    }
    const done = entry.next?.done ?? Promise.withResolvers();
    entry.next = { contents, done };
    if (start) entry.completed = drain(code, entry);
    return done.promise;
  }

  async function drain(code, entry) {
    while (entry.next) {
      const { contents, done } = entry.next;
      entry.next = undefined;
      const started = performance.now();
      let saved = false;
      try {
        const target = fileFor(code);
        if (contents === null) {
          await fs.promises.rm(target, { force: true });
        } else {
          await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
          const temporary = `${target}.${process.pid}.tmp`;
          await fs.promises.writeFile(temporary, contents, {
            mode: 0o600,
            flush: true,
          });
          await fs.promises.rename(temporary, target);
        }
        saved = true;
      } catch (error) {
        console.error(
          "Room checkpoint operation failed:",
          error.code || error.name,
        );
      }
      if (contents !== null) observeWrite(performance.now() - started, saved);
      done.resolve(saved);
    }
    pending.delete(code);
  }

  function flush() {
    return Promise.all([...pending.values()].map((entry) => entry.completed));
  }

  function load(maxAgeMs) {
    if (!enabled || !fs.existsSync(directory)) return [];
    const result = [];
    for (const name of fs.readdirSync(directory)) {
      if (!/^[A-Z2-9]{5}\.json$/.test(name)) continue;
      try {
        const saved = JSON.parse(
          fs.readFileSync(path.join(directory, name), "utf8"),
        );
        if (
          saved.version !== 1 ||
          !saved.room ||
          saved.room.code !== name.slice(0, 5) ||
          !Array.isArray(saved.room.users)
        )
          throw new Error("Invalid checkpoint");
        if (
          !Number.isFinite(saved.savedAt) ||
          Date.now() - saved.savedAt > maxAgeMs
        ) {
          remove(saved.room.code);
          continue;
        }
        const room = saved.room;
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
        result.push(room);
      } catch (error) {
        console.error(`Skipping checkpoint ${name}: ${error.message}`);
      }
    }
    return result;
  }
  return { enabled, save, remove, load, flush };
}

module.exports = { createCheckpointStore };
