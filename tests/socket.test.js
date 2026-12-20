const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const {
  wait,
  nextEvent,
  nextRoom,
  startServer,
  createRoom,
  joinRoom,
} = require("./helpers/server");

test("a public user ID is insufficient to reclaim the host seat", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const attacker = await server.connect();
  const rejected = nextEvent(attacker, "app:error");
  attacker.emit("room:rejoin", { code: seat.roomCode, userId: seat.userId });
  assert.match((await rejected).message, /session|credential|invalid/i);
  assert.ok(seat.reconnectToken, "a private reconnect token must be issued");
});

test("an interrupted guest join can resume the same seat on a new socket", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const { roomCode: code } = await createRoom(host);
  const guest = await server.connect();
  const joinToken = randomBytes(32).toString("base64url");
  const payload = { code, name: "Guest", teamId: "MI", joinToken };
  const added = nextRoom(host, (room) => room.users.length === 2);
  guest.emit("room:join", payload);
  const original = (await added).users.find((user) => user.teamId === "MI");
  guest.disconnect();
  const stranger = await server.connect();
  const lookup = (socket, token) =>
    socket
      .timeout(2000)
      .emitWithAck("room:findSeat", { code, joinToken: token });
  assert.deepEqual(
    await lookup(stranger, randomBytes(32).toString("base64url")),
    {
      ok: true,
      seat: null,
    },
  );
  const retry = await server.connect();
  const retried = nextEvent(retry, "room:joined");
  assert.equal(
    (await retry.timeout(2000).emitWithAck("room:join", payload)).ok,
    true,
  );
  assert.equal((await retried).userId, original.id);
  retry.disconnect();
  const refreshed = await server.connect();
  const restored = nextEvent(refreshed, "room:joined");
  assert.equal((await lookup(refreshed, joinToken)).joined, true);
  assert.equal((await restored).userId, original.id);
  assert.equal(refreshed.testRoom.users.length, 2);
  assert.ok(!JSON.stringify(refreshed.testRoom).includes(joinToken));
});

test("optional origin restrictions reject untrusted browser origins", async (t) => {
  const server = await startServer(t, {
    ALLOWED_ORIGINS: "https://game.example.com",
  });
  const url = `${server.url}/socket.io/?EIO=4&transport=polling`;
  const blocked = await fetch(url, {
    headers: { Origin: "https://other.example.com" },
  });
  assert.equal(blocked.status, 403);
  const allowed = await fetch(url, {
    headers: { Origin: "https://game.example.com" },
  });
  assert.equal(allowed.status, 200);
});

test("room updates do not disclose private session or recovery credentials", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect();
  await joinRoom(peer, seat.roomCode);
  await wait(100);
  const snapshot = JSON.stringify(peer.testRoom);
  assert.ok(!snapshot.includes(seat.reconnectToken));
  assert.ok(!snapshot.includes(seat.hostRecoveryToken));
  assert.ok(!snapshot.includes("credentialHash"));
  assert.ok(!snapshot.includes("hostRecoveryHash"));
});

test("null socket payloads do not crash the server", async (t) => {
  const server = await startServer(t);
  const client = await server.connect();
  client.emit("room:create", null);
  client.emit("host:kickUser", { userId: { toString: null } });
  client.emit("auction:bid", {
    lotId: "x",
    actionId: "test-action",
    expectedBid: 1,
    multiplier: { valueOf: null },
  });
  await wait(250);
  assert.equal(server.child.exitCode, null, server.stderr());
  assert.equal((await fetch(`${server.url}/api/health`)).status, 200);
});

test("idle auction countdown does not repeatedly send room snapshots", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect();
  await joinRoom(peer, seat.roomCode);
  let update = nextRoom(host, (room) => room.users.every((user) => user.ready));
  host.emit("lobby:ready", true);
  peer.emit("lobby:ready", true);
  await update;
  update = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:startAuction");
  const lot = (await update).currentLot;
  let snapshots = 0;
  let patches = 0;
  host.on("room:update", () => {
    snapshots += 1;
  });
  host.on("room:patch", () => {
    patches += 1;
  });
  await wait(1100);
  assert.equal(snapshots, 0);
  assert.equal(patches, 0);
  assert.ok(lot.timerRemainingMs > 0);
  const version = host.testRoom.version;
  const sync = (previous) =>
    host.timeout(2000).emitWithAck("room:sync", { version: previous });
  assert.deepEqual(await sync(version), { ok: true, version, repaired: false });
  assert.equal(snapshots, 0);
  assert.deepEqual(await sync(version - 1), {
    ok: true,
    version,
    repaired: true,
  });
  assert.equal(snapshots, 1);
});

test("duplicate bid action IDs are idempotent and changed prices are rejected", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect();
  await joinRoom(peer, seat.roomCode);
  let update = nextRoom(host, (room) => room.users.every((user) => user.ready));
  host.emit("lobby:ready", true);
  peer.emit("lobby:ready", true);
  await update;
  update = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:startAuction");
  const lot = (await update).currentLot;
  const bid = {
    lotId: lot.id,
    multiplier: 1,
    expectedBid: lot.basePrice,
    actionId: "duplicate-bid-test",
  };
  const submit = () =>
    new Promise((resolve) => host.emit("auction:bid", bid, resolve));
  const accepted = await submit();
  assert.equal(accepted.ok, true);
  assert.deepEqual(await submit(), accepted);
  const receipt = (socket, actionId) =>
    socket.timeout(2000).emitWithAck("auction:bidStatus", { actionId });
  assert.deepEqual((await receipt(host, bid.actionId)).receipt, accepted);
  assert.equal((await receipt(peer, bid.actionId)).receipt, null);
  const stale = { ...bid, actionId: "stale-price-test" };
  const rejected = await peer.timeout(2000).emitWithAck("auction:bid", stale);
  assert.equal(rejected.code, "STALE_PRICE");
  assert.match(rejected.message, /price changed/i);
  assert.deepEqual((await receipt(peer, stale.actionId)).receipt, rejected);
});

test("compact clients receive buyer and lot deltas alongside legacy clients", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect(undefined, { auth: { roomWire: 2 } });
  await joinRoom(peer, seat.roomCode);
  const packed = await server.connect(undefined, {
    auth: { roomWire: 2, deltas: 1 },
  });
  await joinRoom(packed, seat.roomCode, "Tablet", "RCB");
  packed.emit("lobby:ready", true);
  const ready = nextRoom(host, (room) =>
    room.users.every((user) => user.ready),
  );
  host.emit("lobby:ready", true);
  peer.emit("lobby:ready", true);
  await ready;
  const starting = nextRoom(peer, (room) => room.phase === "auction");
  host.emit("host:startAuction");
  const before = await starting;
  const packedBid = nextEvent(packed, "room:patch", Array.isArray);
  const bidPatch = nextEvent(
    peer,
    "room:patch",
    (patch) => patch.lot?.currentBidderId === seat.userId,
  );
  const legacyBid = nextEvent(
    host,
    "room:patch",
    (patch) => patch.changes.currentLot?.currentBidderId === seat.userId,
  );
  const receipt = await host.timeout(2000).emitWithAck("auction:bid", {
    lotId: before.currentLot.id,
    expectedBid: before.currentLot.basePrice,
    actionId: "compact-bid-test",
  });
  assert.equal(receipt.ok, true);
  const sent = await bidPatch;
  assert.deepEqual(
    require("../shared/room-wire.mjs").unpackPatch(await packedBid),
    sent,
  );
  assert.equal(packed.testRoom.currentLot.currentBidderId, seat.userId);
  assert.equal(sent.changes.currentLot, undefined);
  assert.equal(sent.users, undefined);
  assert.equal((await legacyBid).changes.currentLot.id, before.currentLot.id);

  const salePatch = nextEvent(
    peer,
    "room:patch",
    (patch) => patch.changes.soldCount === 1,
  );
  const packedSale = nextRoom(packed, (room) => room.soldCount === 1);
  const legacySale = nextRoom(host, (room) => room.sold.length === 1);
  host.emit("host:skipPlayer", { lotId: before.currentLot.id });
  const sale = await salePatch;
  assert.deepEqual((await packedSale).users, peer.testRoom.users);
  assert.equal(sale.changes.sold, undefined);
  assert.equal(sale.users.entries.length, 1);
  assert.equal(
    (await legacySale).sold[0].playerId,
    before.currentLot.player.id,
  );
  assert.equal(peer.testRoom.users[0].squad[0].id, before.currentLot.player.id);
  const replay = nextEvent(peer, "room:replay");
  const repair = await peer
    .timeout(2000)
    .emitWithAck("room:sync", { version: before.version });
  assert.equal(repair.repaired, true);
  const missed = await replay;
  assert.equal(missed[0].previousVersion, before.version);
  assert.equal(missed.at(-1).version, repair.version);
});

test("a temporarily disconnected eligible bidder retains the remaining bid window", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect();
  const friend = await joinRoom(peer, seat.roomCode);
  let update = nextRoom(host, (room) => room.users.every((user) => user.ready));
  host.emit("lobby:ready", true);
  peer.emit("lobby:ready", true);
  await update;
  update = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:startAuction");
  const lot = (await update).currentLot;
  const offline = nextRoom(
    host,
    (room) => !room.users.find((user) => user.id === friend.userId).connected,
  );
  peer.disconnect();
  await offline;
  update = nextRoom(
    host,
    (room) => room.currentLot?.currentBidderId === seat.userId,
  );
  host.emit("auction:bid", {
    lotId: lot.id,
    multiplier: 1,
    expectedBid: lot.basePrice,
    actionId: "offline-friend-bid",
  });
  const current = await update;
  assert.equal(current.currentLot.id, lot.id);
  const reconnect = await server.connect();
  const joined = nextEvent(reconnect, "room:joined");
  const snapshot = nextEvent(reconnect, "room:update");
  reconnect.emit("room:rejoin", {
    code: seat.roomCode,
    userId: friend.userId,
    reconnectToken: friend.reconnectToken,
  });
  await joined;
  assert.equal((await snapshot).currentLot.id, lot.id);
});

test("one socket leaving a room no longer receives its updates", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const original = await createRoom(host);
  const peer = await server.connect();
  await joinRoom(peer, original.roomCode);
  const second = await createRoom(host, "Other Host", "RCB");
  assert.notEqual(second.roomCode, original.roomCode);
  const received = [];
  host.testRoomEvents.on("state", (room) => received.push(room.code));
  peer.emit("lobby:ready", true);
  await wait(200);
  assert.ok(!received.includes(original.roomCode));
});

test("a valid reconnect credential replaces the older connection without marking the seat offline", async (t) => {
  const server = await startServer(t);
  const first = await server.connect();
  const seat = await createRoom(first);
  const peer = await server.connect();
  await joinRoom(peer, seat.roomCode);
  const second = await server.connect();
  const joined = nextEvent(second, "room:joined");
  second.emit("room:rejoin", {
    code: seat.roomCode,
    userId: seat.userId,
    reconnectToken: seat.reconnectToken,
  });
  assert.equal((await joined).userId, seat.userId);
  await wait(150);
  const snapshot = nextEvent(second, "room:update");
  second.emit("room:sync");
  const room = await snapshot;
  assert.equal(
    room.users.find((user) => user.id === seat.userId).connected,
    true,
  );
  assert.equal(first.connected, false);
});

test("host recovery uses a private one-time recovery code and rotates seat credentials", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  assert.ok(seat.hostRecoveryToken);
  const attacker = await server.connect();
  const rejected = nextEvent(attacker, "app:error");
  attacker.emit("room:recoverHost", {
    code: seat.roomCode,
    recoveryToken: "not-the-secret",
  });
  assert.match((await rejected).message, /recovery/i);
  const replacement = await server.connect();
  const joined = nextEvent(replacement, "room:joined");
  replacement.emit("room:recoverHost", {
    code: seat.roomCode,
    recoveryToken: seat.hostRecoveryToken,
  });
  const recovered = await joined;
  assert.equal(recovered.userId, seat.userId);
  assert.notEqual(recovered.reconnectToken, seat.reconnectToken);
  assert.notEqual(recovered.hostRecoveryToken, seat.hostRecoveryToken);
  const oldTokenRejected = nextEvent(attacker, "app:error");
  attacker.emit("room:rejoin", {
    code: seat.roomCode,
    userId: seat.userId,
    reconnectToken: seat.reconnectToken,
  });
  assert.match((await oldTokenRejected).message, /session|credential/i);
});

test("host transfer grants control only to the selected connected player", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect();
  const friend = await joinRoom(peer, seat.roomCode);
  const token = nextEvent(peer, "host:recoveryToken");
  const changed = nextRoom(peer, (room) => room.hostId === friend.userId);
  host.emit("host:transfer", { userId: friend.userId });
  assert.ok((await token).hostRecoveryToken);
  await changed;
  const forbidden = nextEvent(host, "app:error");
  host.emit("host:settings", { startingPurse: 200 });
  assert.match((await forbidden).message, /host/i);
  const settings = nextRoom(
    peer,
    (room) => room.settings.startingPurse === 200,
  );
  peer.emit("host:settings", { startingPurse: 200 });
  await settings;
});

test("pause and resume between lots does not discard a player; stale bids are rejected", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const seat = await createRoom(host);
  const peer = await server.connect();
  await joinRoom(peer, seat.roomCode);
  let update = nextRoom(host, (room) => room.users.every((user) => user.ready));
  host.emit("lobby:ready", true);
  peer.emit("lobby:ready", true);
  await update;
  update = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:startAuction");
  const first = (await update).currentLot;
  update = nextRoom(host, (room) => room.currentLot?.outUserIds.length === 1);
  peer.emit("auction:out", { lotId: first.id });
  await update;
  update = nextRoom(host, (room) => !room.currentLot && room.sold.length === 1);
  host.emit("auction:bid", {
    lotId: first.id,
    multiplier: 1,
    expectedBid: first.basePrice,
    actionId: "test-first-bid",
  });
  await update;
  update = nextRoom(host, (room) => room.auctionPaused);
  host.emit("host:pauseAuction");
  await update;
  update = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:resumeAuction");
  const next = (await update).currentLot;
  await wait(1500);
  update = nextEvent(host, "room:update");
  host.emit("room:sync");
  const after = await update;
  assert.equal(after.currentLot.id, next.id);
  assert.ok(next.id && next.id !== first.id);
  const rejected = nextEvent(peer, "app:error");
  peer.emit("auction:bid", {
    lotId: first.id,
    multiplier: 1,
    expectedBid: first.basePrice,
    actionId: "test-stale-bid",
  });
  assert.match((await rejected).message, /lot|player|changed/i);
});

test("Auto Skip follows each seat and the host settles only the displayed lot", async (t) => {
  const server = await startServer(t);
  const host = await server.connect();
  const owner = await createRoom(host);
  const peer = await server.connect();
  const seat = await joinRoom(peer, owner.roomCode);
  const third = await server.connect();
  const bidder = await joinRoom(third, owner.roomCode, "Third", "RCB");
  const ready = nextRoom(host, (room) =>
    room.users.every((user) => user.ready),
  );
  for (const socket of [host, peer, third]) socket.emit("lobby:ready", true);
  await ready;
  let changed = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:startAuction");
  const first = (await changed).currentLot;

  const denied = nextEvent(peer, "app:error");
  peer.emit("host:skipPlayer", { lotId: first.id });
  assert.match((await denied).message, /only the host/i);
  const preference = nextEvent(
    peer,
    "room:privateState",
    (state) => state.autoSkip,
  );
  changed = nextRoom(host, (room) =>
    room.currentLot?.outUserIds.includes(seat.userId),
  );
  peer.emit("auction:autoSkip", true);
  await preference;
  assert.deepEqual((await changed).currentLot.outUserIds, [seat.userId]);

  changed = nextRoom(
    host,
    (room) => room.currentLot && room.currentLot.id !== first.id,
  );
  host.emit("host:skipPlayer", { lotId: first.id });
  const afterSkip = await changed;
  const second = afterSkip.currentLot;
  assert.deepEqual(second.outUserIds, [seat.userId]);
  assert.equal(afterSkip.unsold[0].playerId, first.player.id);

  const stale = nextEvent(host, "app:error");
  host.emit("host:skipPlayer", { lotId: first.id });
  assert.match((await stale).message, /lot has changed/i);

  const returning = await server.connect();
  const restoredPreference = nextEvent(returning, "room:privateState");
  returning.emit("room:rejoin", {
    code: owner.roomCode,
    userId: seat.userId,
    reconnectToken: seat.reconnectToken,
  });
  assert.equal((await restoredPreference).autoSkip, true);
  const turnedOff = nextEvent(
    returning,
    "room:privateState",
    (state) => !state.autoSkip,
  );
  returning.emit("auction:autoSkip", false);
  await turnedOff;
  assert.deepEqual(returning.testRoom.currentLot.outUserIds, [seat.userId]);

  const bid = (socket, lot, actionId, expectedBid = lot.basePrice) =>
    socket
      .timeout(2000)
      .emitWithAck("auction:bid", { lotId: lot.id, actionId, expectedBid });
  assert.equal((await bid(third, second, "skip-test-standing-bid")).ok, true);
  changed = nextRoom(
    host,
    (room) => room.currentLot && room.currentLot.id !== second.id,
  );
  host.emit("host:skipPlayer", { lotId: second.id });
  const afterSale = await changed;
  const thirdLot = afterSale.currentLot;
  assert.deepEqual(thirdLot.outUserIds, []);
  assert.equal(afterSale.sold[0].playerId, second.player.id);
  assert.equal(afterSale.sold[0].userId, bidder.userId);
  assert.equal(afterSale.sold[0].price, second.basePrice);
  assert.equal(
    afterSale.users.find((user) => user.id === bidder.userId).squadCount,
    1,
  );

  assert.equal(
    (await bid(returning, thirdLot, "skip-test-leading-bid")).ok,
    true,
  );
  const turnedOn = nextEvent(
    returning,
    "room:privateState",
    (state) => state.autoSkip,
  );
  returning.emit("auction:autoSkip", true);
  await turnedOn;
  assert.equal(returning.testRoom.currentLot.currentBidderId, seat.userId);
  assert.deepEqual(returning.testRoom.currentLot.outUserIds, []);
  const { calculateBidAmount } = require("../server/game");
  assert.equal(
    (
      await bid(
        host,
        thirdLot,
        "skip-test-outbid",
        calculateBidAmount(returning.testRoom.currentLot, 1),
      )
    ).ok,
    true,
  );
  assert.deepEqual(host.testRoom.currentLot.outUserIds, [seat.userId]);

  changed = nextRoom(host, (room) => room.auctionPaused);
  host.emit("host:pauseAuction");
  await changed;
  changed = nextRoom(
    host,
    (room) => room.currentLot && room.currentLot.id !== thirdLot.id,
  );
  host.emit("host:skipPlayer", { lotId: thirdLot.id });
  const whilePaused = await changed;
  assert.equal(whilePaused.auctionPaused, true);
  assert.equal(whilePaused.currentLot.endsAt, null);
  assert.deepEqual(whilePaused.currentLot.outUserIds, [seat.userId]);
  const fourth = whilePaused.currentLot;
  changed = nextRoom(host, (room) => room.currentLot?.outUserIds.length === 3);
  host.emit("auction:autoSkip", true);
  third.emit("auction:autoSkip", true);
  await changed;
  changed = nextRoom(host, (room) =>
    room.unsold.some((lot) => lot.playerId === fourth.player.id),
  );
  host.emit("host:resumeAuction");
  await changed;
  await nextRoom(host, (room) => room.unsold.length === 3);
});

test("an optional checkpoint restores an auction paused with its private seat credentials", async (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "auction-checkpoint-test-"),
  );
  const env = { ROOM_CHECKPOINTS: "1", ROOM_DATA_DIR: directory };
  const firstServer = await startServer(t, env);
  const host = await firstServer.connect();
  const seat = await createRoom(host);
  const peer = await firstServer.connect();
  await joinRoom(peer, seat.roomCode);
  let update = nextRoom(host, (room) => room.users.every((user) => user.ready));
  host.emit("lobby:ready", true);
  peer.emit("lobby:ready", true);
  await update;
  update = nextRoom(host, (room) => Boolean(room.currentLot));
  host.emit("host:startAuction");
  const before = await update;
  const actionId = "bid-before-restart";
  const accepted = await host.timeout(2000).emitWithAck("auction:bid", {
    lotId: before.currentLot.id,
    expectedBid: before.currentLot.basePrice,
    actionId,
  });
  assert.equal(accepted.ok, true);
  const exited = once(firstServer.child, "exit");
  firstServer.child.kill();
  await exited;
  const restarted = await startServer(t, env);
  t.after(() => {
    assert.ok(directory.startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const recoveredHost = await restarted.connect();
  const joined = nextEvent(recoveredHost, "room:joined");
  const restored = nextEvent(recoveredHost, "room:update");
  recoveredHost.emit("room:rejoin", {
    code: seat.roomCode,
    userId: seat.userId,
    reconnectToken: seat.reconnectToken,
  });
  await joined;
  const room = await restored;
  assert.equal(room.phase, "auction");
  assert.equal(room.auctionPaused, true);
  assert.equal(room.currentLot.id, before.currentLot.id);
  assert.equal(room.currentLot.currentBidderId, seat.userId);
  const result = await recoveredHost
    .timeout(2000)
    .emitWithAck("auction:bidStatus", { actionId });
  assert.deepEqual(result.receipt, accepted);
  assert.ok(!JSON.stringify(room).includes(seat.reconnectToken));
});

test("a short compact reconnect replays only missed changes and rejects a different stream", async (t) => {
  const server = await startServer(t);
  const options = {
    auth: { roomWire: require("../shared/room-wire.mjs").ROOM_WIRE_VERSION },
  };
  const first = await server.connect(null, options);
  const seat = await createRoom(first);
  const peer = await server.connect(null, options);
  const joined = nextRoom(first, (room) => room.users.length === 2);
  await joinRoom(peer, seat.roomCode);
  const before = await joined;
  const left = nextRoom(peer, (room) => !room.users[0].connected);
  first.disconnect();
  await left;
  const ready = nextRoom(peer, (room) => room.users[1].ready);
  peer.emit("lobby:ready", true);
  await ready;
  const second = await server.connect(null, options);
  second.testRoom = before;
  const payload = {
    code: seat.roomCode,
    userId: seat.userId,
    reconnectToken: seat.reconnectToken,
    resume: { streamId: seat.streamId, version: before.version },
  };
  const replay = nextEvent(second, "room:replay");
  let snapshots = 0;
  second.on("room:update", () => snapshots++);
  const current = nextRoom(
    second,
    (room) => room.users.every((u) => u.connected) && room.users[1].ready,
  );
  second.emit("room:rejoin", payload);
  assert.equal((await replay)[0].previousVersion, before.version);
  await current;
  assert.equal(snapshots, 0);
  const third = await server.connect(null, options);
  const full = nextEvent(third, "room:update");
  third.emit("room:rejoin", {
    ...payload,
    resume: { ...payload.resume, streamId: "expired" },
  });
  assert.equal((await full).users[1].ready, true);
});
