const { createHmac, randomBytes } = require("node:crypto");
const { monitorEventLoopDelay } = require("node:perf_hooks");

function createAuctionMetrics(enabled) {
  if (!enabled) return { event() {}, checkpoint() {} };

  const key = randomBytes(32);
  const alias = (id) =>
    createHmac("sha256", key).update(id).digest("hex").slice(0, 12);
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const events = new Map();
  let checkpointCount = 0;
  let checkpointMaxMs = 0;
  let checkpointFailures = 0;
  const milliseconds = (ns) => Math.round(ns / 1e5) / 10;

  setInterval(() => {
    const eventLoopMaxMs = milliseconds(loop.max);
    if (events.size || checkpointCount || eventLoopMaxMs > 100) {
      console.log(
        JSON.stringify({
          type: "auction-reliability",
          endedAt: new Date().toISOString(),
          intervalSeconds: 60,
          eventLoopP95Ms: milliseconds(loop.percentile(95)),
          eventLoopMaxMs,
          checkpointCount,
          checkpointMaxMs: Math.round(checkpointMaxMs * 10) / 10,
          checkpointFailures,
          events: [...events.values()],
        }),
      );
    }
    loop.reset();
    events.clear();
    checkpointCount = 0;
    checkpointMaxMs = 0;
    checkpointFailures = 0;
  }, 60_000).unref();

  return {
    event(type, socket, room, user, result) {
      const transport = socket.conn.transport?.name ?? "unknown";
      const eventKey = JSON.stringify([
        type,
        room.code,
        user.id,
        transport,
        result,
      ]);
      const existing = events.get(eventKey);
      if (existing) {
        existing.count++;
      } else if (events.size < 1000) {
        events.set(eventKey, {
          type,
          room: alias(room.code),
          seat: alias(user.id),
          transport,
          result,
          count: 1,
        });
      }
    },
    checkpoint(duration, saved) {
      checkpointCount++;
      checkpointMaxMs = Math.max(checkpointMaxMs, duration);
      if (!saved) checkpointFailures++;
    },
  };
}

module.exports = { createAuctionMetrics };
