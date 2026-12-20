const { test } = require("node:test");
const assert = require("node:assert/strict");
const game = require("../server/game");
const database = require("../data/players.json");

test("an ordinary bid update is much smaller than a late-auction snapshot", (t) => {
  const room = game.createRoom(
    "TEST1",
    { id: "u0", name: "Host", teamId: "CSK" },
    database,
  );
  room.users = game.FRANCHISES.map((team, index) => ({
    id: `u${index}`,
    name: `User ${index}`,
    teamId: team.id,
    teamName: team.name,
    teamShort: team.short,
    teamColor: team.color,
    squad: database.players.slice(index * 25, index * 25 + 25),
    purse: 10,
    lineup: [],
    bowlerIds: [],
    connected: true,
  }));
  room.phase = "auction";
  room.auctionEndsAt = Date.now() + 10000;
  room.currentLot = {
    id: "lot-1",
    player: database.players[300],
    set: database.players[300].set,
    basePrice: 1,
    currentBid: 1,
    currentBidderId: null,
    lotNumber: 251,
    totalLots: 340,
  };
  room.sold = room.users.flatMap((manager) =>
    manager.squad.map((player, index) => ({
      player,
      price: 1,
      userId: manager.id,
      teamName: manager.teamName,
      lotNumber: index + 1,
    })),
  );
  const events = [];
  const io = {
    to: () => ({ emit: (name, value) => events.push({ name, value }) }),
  };
  game.broadcast(io, room, false);
  const full = events.find((event) => event.name === "room:update");
  room.currentLot.currentBidderId = "u0";
  room.currentLot.currentBid = 1.5;
  game.broadcast(io, room, false);
  const patch = events.find((event) => event.name === "room:patch");
  const fullBytes = Buffer.byteLength(JSON.stringify(full.value));
  const patchBytes = Buffer.byteLength(JSON.stringify(patch.value));
  t.diagnostic(
    `Synthetic ten-team snapshot: ${fullBytes} bytes; bid patch: ${patchBytes} bytes.`,
  );
  assert.ok(
    patchBytes < fullBytes / 10,
    `snapshot ${fullBytes} bytes, patch ${patchBytes} bytes`,
  );
  const compactBytes = Buffer.byteLength(
    JSON.stringify(game.publicRoom(room, null, true)),
  );
  t.diagnostic(`Compact snapshot: ${compactBytes} bytes.`);
  assert.ok(compactBytes < fullBytes / 3);
});

const {
  packBid,
  unpackPatch,
  unpackRoom,
  applyRoomPatch,
} = require("../shared/room-wire.mjs");
const { compactPatch, emitPatch } = require("../server/roomWire");
const wireCopy = (value) => JSON.parse(JSON.stringify(value));
const eventBytes = (packet) =>
  Buffer.byteLength(JSON.stringify(["room:patch", packet]));

test("bid packets preserve omitted, null and zero fields and keep version gaps detectable", () => {
  const fields = {
    currentBid: 0,
    currentBidderId: null,
    currentBidderName: "Asha",
    timerRemainingMs: 0,
    endsAt: 1234567890123,
    rtmIsOn: false,
    outUserIds: ["id"],
  };
  for (let mask = 0; mask < 128; mask++) {
    const lot = Object.fromEntries(
      Object.entries(fields).filter((_, i) => mask & (1 << i)),
    );
    const patch = { version: 70, previousVersion: 69, changes: {}, lot };
    const packet = packBid(patch);
    assert.ok(Array.isArray(packet));
    assert.deepEqual(unpackPatch(wireCopy(packet)), patch);
    assert.ok(eventBytes(packet) < 80);
  }
  for (const extra of [
    { previousVersion: 68 },
    { changes: { auctionPaused: true } },
    { lot: { player: { name: "New player" } } },
  ]) {
    const patch = {
      version: 70,
      previousVersion: 69,
      changes: {},
      lot: fields,
      ...extra,
    };
    assert.equal(packBid(patch), patch);
  }
});

test("late sales, history rollover, reconnects and seat replacement match full snapshots", (t) => {
  const room = game.createRoom(
    "ABCDE",
    { id: "owner", name: "Host", teamId: "CSK" },
    database,
  );
  room.phase = "auction";
  room.users[0].squad = database.players.slice(0, 23);
  room.lotHistory = room.users[0].squad.map((p, i) => ({
    playerId: p.id,
    playerName: p.name,
    lotNumber: i + 1,
    price: 1,
    result: "SOLD",
    teamName: "Chennai Super Kings",
  }));
  let version = 1;
  const snapshot = () => game.publicRoom(room, null, true);
  const first = snapshot();
  compactPatch(room, first, 0, version);
  let state = unpackRoom(wireCopy({ ...first, version }));
  function check(label) {
    const next = snapshot();
    const patch = compactPatch(room, next, version, ++version);
    let packet, original;
    emitPatch(
      {
        deltas: {
          emit: (n, p) => {
            packet = wireCopy(p);
          },
        },
        v2: {
          emit: (n, p) => {
            original = wireCopy(p);
          },
        },
      },
      patch,
      room,
    );
    assert.deepEqual(original, wireCopy(patch));
    const updated = applyRoomPatch(state, unpackPatch(packet));
    assert.deepEqual(updated, unpackRoom(wireCopy({ ...next, version })));
    state = updated;
    t.diagnostic(
      label +
        " event JSON bytes " +
        eventBytes(original) +
        " -> " +
        eventBytes(packet),
    );
    return { packet, original };
  }
  const buyer = room.users[0];
  buyer.squad.push(database.players[23]);
  buyer.purse -= 1;
  room.lotHistory.push({
    ...room.lotHistory.at(-1),
    lotNumber: 24,
    playerId: database.players[23].id,
    playerName: database.players[23].name,
  });
  const sale = check("Sale");
  assert.equal(sale.packet.users.entries[0][2], 2);
  assert.equal(sale.packet.users.entries[0][1].squad.length, 1);
  assert.ok(eventBytes(sale.packet) < eventBytes(sale.original) / 4);
  buyer.connected = !buyer.connected;
  assert.ok(eventBytes(check("Presence").packet) < 150);
  buyer.id = "replacement";
  assert.equal(check("Replacement").packet.users.entries[0].length, 2);
  room.phase = "lineup";
  check("Lineup");
  const initial = snapshot().users[0].suggestedPlan;
  assert.equal(snapshot().users[0].suggestedPlan, initial);
  buyer.squad = [];
  assert.equal(snapshot().users[0].suggestedPlan, null);
  check("Clear roster");
});

test("delivery compression preserves the score and rejects stale innings", (t) => {
  const {
    packBall,
    packDelivery,
    unpackBall,
  } = require("../shared/room-wire.mjs");
  const event = {
    key: "a1e445e2-7562-4272-b1fa-1af520d8f150",
    legal: false,
    wicket: true,
    outcome: "WICKET",
    runs: 1,
    extraType: "noBall",
    freeHit: true,
    score: 17,
    wickets: 1,
    balls: 4,
    overs: "0.4",
    inningsIndex: 1,
    superOver: true,
    superOverRound: 2,
    maxBalls: 6,
    target: 18,
    battingTeamId: "12b0a7ef-d275-40f3-a491-f5b68f9eba3e",
    battingTeamName: "Chennai Super Kings",
    commentary: "Run out.",
    batter1: { name: "A. Player", runs: 10, balls: 3, out: true },
    batter2: null,
    bowler: { name: "B. Player", wickets: 0, runs: 17, overs: "0.4" },
  };
  const old = packBall(event);
  const packet = wireCopy(packDelivery(event));
  assert.deepEqual(unpackBall(packet, event), unpackBall(old));
  assert.equal(unpackBall(packet, { ...event, superOverRound: 1 }), null);
  assert.equal(unpackBall(packet, { ...event, inningsIndex: 0 }), null);
  const size = (data) =>
    Buffer.byteLength(JSON.stringify(["simulation:ball", data]));
  t.diagnostic(
    "Delivery event JSON bytes " + size(old) + " -> " + size(packet),
  );
  assert.ok(size(packet) < size(old) * 0.8);
});
