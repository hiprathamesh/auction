const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createCheckpointStore } = require("../server/checkpoints");

test("checkpoint rewrites reference completed scorecards and keep the legacy rollback file", async (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "auction-scorecards-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const createStore = () => createCheckpointStore({ enabled: true, directory });
  const store = createStore();
  const room = {
    code: "ABCDE",
    phase: "lobby",
    users: [],
    fixtures: [{ id: "match-1" }],
    matchResults: [],
  };
  assert.equal(await store.save(room), true);
  const legacy = path.join(directory, "ABCDE.json");
  const legacyContents = fs.readFileSync(legacy, "utf8");
  const scorecard = {
    id: "match-1",
    winnerId: "team-1",
    ballByBall: "x".repeat(50000),
  };
  room.phase = "league";
  room.fixtures[0].result = scorecard;
  room.matchResults.push(scorecard);
  room.liveEventIndex = 50;
  assert.equal(await store.save(room), true);
  const matchDir = path.join(directory, "ABCDE.matches");
  const files = fs.readdirSync(matchDir);
  assert.equal(files.length, 1);
  room.liveEventIndex = 54;
  assert.equal(await store.save(room), true);
  assert.deepEqual(fs.readdirSync(matchDir), files);
  assert.equal(fs.readFileSync(legacy, "utf8"), legacyContents);
  assert.ok(fs.statSync(path.join(directory, "ABCDE.state.json")).size < 1000);

  const restored = createStore().load(60000)[0];
  assert.equal(restored.liveEventIndex, 54);
  assert.equal(restored.simulationPaused, true);
  assert.deepEqual(restored.matchResults, [scorecard]);
  assert.equal(restored.fixtures[0].result, restored.matchResults[0]);
});
