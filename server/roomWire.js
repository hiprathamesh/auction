const { ROOM_WIRE_VERSION, packBid } = require("../shared/room-wire.mjs");

const { randomUUID } = require("node:crypto");
const stateByRoom = new WeakMap();
const deltaChannel = (code) => "deltas:" + code;
const compactChannel = (code) => `compact:${code}`;
const supportsCompactRoom = (socket) =>
  socket.handshake?.auth?.roomWire === ROOM_WIRE_VERSION;
function roomRecipients(io, code) {
  const members = io.sockets?.adapter?.rooms;
  const channel = compactChannel(code);
  const compactMembers = members?.get(channel)?.size || 0;
  const deltaMembers = members?.get(deltaChannel(code))?.size || 0;
  const legacyMembers =
    !members || (members.get(code)?.size || 0) > compactMembers;
  return {
    get deltas() {
      return deltaMembers ? io.to(deltaChannel(code)) : null;
    },
    get v2() {
      return compactMembers > deltaMembers
        ? deltaMembers
          ? io.to(channel).except(deltaChannel(code))
          : io.to(channel)
        : null;
    },
    compact: compactMembers ? io.to(channel) : null,
    legacy: legacyMembers
      ? compactMembers
        ? io.to(code).except(channel)
        : io.to(code)
      : null,
  };
}

function stateFor(room) {
  let state = stateByRoom.get(room);
  if (!state) {
    state = { recent: [], bytes: 0, streamId: randomUUID() };
    stateByRoom.set(room, state);
  }
  return state;
}

function seedCompact(room, snapshot, version) {
  const state = stateFor(room);
  if (state.compact?.version === version) return;
  // No compact listeners during a gap. Seed from the actual join snapshot.
  state.compact = null;
  clearRoomReplay(room);
  compactPatch(room, snapshot, version, version);
}

function clearRoomReplay(room) {
  const state = stateByRoom.get(room);
  if (!state) return;
  state.recent = [];
  state.bytes = 0;
}

// A standing bid changes only the lot. Fall back to a full diff after
// membership gaps or a lot change so the replay baseline always matches.
function compactBidPatch(room, currentLot, previousVersion, version) {
  const state = stateFor(room);
  const previous = state.compact;
  if (
    !previous ||
    previous.version !== previousVersion ||
    previous.lotId !== currentLot.id
  )
    return null;
  const lot = {};
  for (const [key, value] of Object.entries(currentLot)) {
    const encoded = JSON.stringify(value);
    if (previous.lotFields[key] !== encoded) {
      previous.lotFields[key] = encoded;
      lot[key] = value;
    }
  }
  previous.version = version;
  return rememberPatch(room, state, {
    previousVersion,
    version,
    changes: {},
    lot,
  });
}

// Only merge fields when the same user still occupies the slot. Removal,
// replacement, reordering and changing roster formats fall back to full data.
function userDelta([index, user], previous) {
  const encoded = previous.encodedUsers[index];
  if (!encoded) return [index, user];
  const before = JSON.parse(encoded);
  if (
    before.id !== user.id ||
    Object.keys(before).some((key) => user[key] === undefined)
  )
    return [index, user];
  const changes = {};
  let mode = 1;
  for (const [key, value] of Object.entries(user)) {
    if (JSON.stringify(value) === JSON.stringify(before[key])) continue;
    if (
      key === "squad" &&
      value.length === before.squad.length + 1 &&
      JSON.stringify(value.slice(0, -1)) === JSON.stringify(before.squad)
    ) {
      changes.squad = value.slice(-1);
      mode = 2;
    } else changes[key] = value;
  }
  return [index, changes, mode];
}

function packChanges(patch, previous) {
  const result = { ...patch };
  if (patch.users)
    result.users = {
      ...patch.users,
      entries: patch.users.entries.map((entry) => userDelta(entry, previous)),
    };
  const history = patch.changes.lotHistory;
  if (history?.length && previous.fields.lotHistory) {
    const before = JSON.parse(previous.fields.lotHistory);
    const drop = before.length + 1 - history.length;
    if (
      drop >= 0 &&
      JSON.stringify(before.slice(drop)) ===
        JSON.stringify(history.slice(0, -1))
    ) {
      result.changes = { ...result.changes };
      delete result.changes.lotHistory;
      result.history = [drop, history.at(-1)];
    }
  }
  return result;
}

function emitPatch(recipients, patch, room) {
  const state = stateFor(room);
  const previous = state.deltaBase;
  state.deltaBase = null;
  recipients.v2?.emit("room:patch", patch);
  const { deltas } = recipients;
  if (deltas) {
    const payload =
      patch.users || patch.changes.lotHistory
        ? packChanges(patch, previous)
        : packBid(patch);
    deltas.emit("room:patch", payload);
  }
}

function compactPatch(room, snapshot, previousVersion, version) {
  const state = stateFor(room);
  const { users, currentLot, ...publicFields } = snapshot;
  const fields = Object.fromEntries(
    Object.entries(publicFields).map(([key, value]) => [
      key,
      JSON.stringify(value),
    ]),
  );
  const encodedUsers = users.map((user) => JSON.stringify(user));
  const lotFields = Object.fromEntries(
    Object.entries(currentLot || {}).map(([key, value]) => [
      key,
      JSON.stringify(value),
    ]),
  );
  const previous = state.compact;
  state.compact = {
    version,
    fields,
    encodedUsers,
    lotFields,
    lotId: currentLot?.id,
  };
  if (!previous) return null;

  const changes = Object.fromEntries(
    Object.entries(publicFields).filter(
      ([key]) => fields[key] !== previous.fields[key],
    ),
  );
  const patch = { previousVersion, version, changes };
  const changedUsers = users.flatMap((user, index) =>
    encodedUsers[index] === previous.encodedUsers[index] ? [] : [[index, user]],
  );
  if (changedUsers.length || users.length !== previous.encodedUsers.length) {
    patch.users = { length: users.length, entries: changedUsers };
  }
  if (currentLot?.id !== previous.lotId) changes.currentLot = currentLot;
  else if (currentLot) {
    const changedLot = Object.fromEntries(
      Object.entries(currentLot).filter(
        ([key]) => lotFields[key] !== previous.lotFields[key],
      ),
    );
    if (Object.keys(changedLot).length) patch.lot = changedLot;
  }

  if (patch.users || patch.changes.lotHistory) state.deltaBase = previous;
  return rememberPatch(room, state, patch);
}

function rememberPatch(room, state, patch) {
  const { previousVersion, version } = patch;
  if (room.phase === "auction" || room.phase === "lobby") {
    if (
      state.recent.length &&
      state.recent.at(-1).version !== previousVersion
    ) {
      state.recent = [];
      state.bytes = 0;
    }
    const encoded = JSON.stringify(patch);
    const bytes = Buffer.byteLength(encoded);
    state.recent.push({ previousVersion, version, encoded, bytes });
    state.bytes += bytes;
    while (state.recent.length > 32 || state.bytes > 8192) {
      state.bytes -= state.recent.shift().bytes;
    }
  } else {
    state.recent = [];
    state.bytes = 0;
  }
  return patch;
}

function replayRoom(socket, room, version) {
  if (!supportsCompactRoom(socket) || !Number.isSafeInteger(version))
    return false;
  const { recent } = stateFor(room);
  const start = recent.findIndex((entry) => entry.previousVersion === version);
  if (start < 0 || recent.at(-1).version !== room.publicVersion) return false;
  const patches = recent.slice(start).map(({ encoded }) => JSON.parse(encoded));
  socket.emit("room:replay", patches);
  return true;
}

module.exports = {
  roomStream: (room) => stateFor(room).streamId,
  compactChannel,
  deltaChannel,
  emitPatch,
  supportsCompactRoom,
  seedCompact,
  clearRoomReplay,
  compactPatch,
  compactBidPatch,
  replayRoom,
  roomRecipients,
};
