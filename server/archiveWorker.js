// Large scorecards and delivery decompression must not block a live bid.
const { parentPort, workerData } = require("node:worker_threads");
const zlib = require("node:zlib");
const { createSeasonStore } = require("./seasons");
const store = createSeasonStore(workerData);

function readArchive(operation, id, viewerId, matchId) {
  const season = store.getForViewer(id, viewerId);
  if (!season) return null;
  if (operation === "season") {
    season.matches = season.matches.map(({ ballByBall, ...match }) => ({
      ...match,
      hasBallByBall: Boolean(ballByBall),
    }));
    return JSON.stringify(season);
  }
  const match = season.matches.find((entry) => entry.id === matchId);
  if (!match) return null;
  const expand = (entries) =>
    (entries || []).map((data) =>
      data
        ? JSON.parse(
            zlib.inflateSync(Buffer.from(data, "base64")).toString("utf8"),
          )
        : [],
    );
  return JSON.stringify(
    match.ballByBall
      ? {
          innings: expand(match.ballByBall.innings),
          superOver: expand(match.ballByBall.superOver),
        }
      : { innings: [], superOver: [] },
  );
}

parentPort.on("message", ({ id, operation, args }) => {
  try {
    parentPort.postMessage({ id, result: readArchive(operation, ...args) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
