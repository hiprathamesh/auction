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

test("bid checkpoints keep the latest receipt and invalidate cached rosters on a normal save", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "auction-bid-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = createCheckpointStore({ enabled: true, directory });
  const room = {
    code: "ABCDE",
    phase: "auction",
    users: [{ id: "a", name: 'A "}₹', squad: [], socketId: "private" }],
    currentLot: { id: "lot-1", currentBid: 1 },
    auctionQueue: [{ id: "next" }],
    recentBidActions: new Map(),
    publicVersion: 1,
  };
  await store.save(room);
  for (let i = 2; i <= 5; i++) {
    room.publicVersion = i;
    if (i === 4) {
      room.users.push({ id: "b", squad: [] });
      await store.save(room);
      continue;
    }
    room.currentLot.currentBid = i;
    room.recentBidActions.set("bid" + i, { ok: true, amount: i });
    assert.equal(await store.save(room, true), true);
    const saved = JSON.parse(
      fs.readFileSync(path.join(directory, "ABCDE.json"), "utf8"),
    );
    assert.equal(saved.version, 1);
    assert.equal(saved.room.currentLot.currentBid, i);
    assert.equal(saved.room.users[0].socketId, undefined);
    assert.equal(saved.room.users[0].name, room.users[0].name);
    assert.equal(saved.room.users.length, room.users.length);
    assert.deepEqual(saved.room.recentBidActions, [...room.recentBidActions]);
  }
});
