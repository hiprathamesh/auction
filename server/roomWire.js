const { ROOM_WIRE_VERSION } = require("../shared/room-wire.mjs");

const stateByRoom = new WeakMap();
const compactChannel = (code) => `compact:${code}`;
const supportsCompactRoom = (socket) =>
  socket.handshake?.auth?.roomWire === ROOM_WIRE_VERSION;
function roomRecipients(io, code) {
  const members = io.sockets?.adapter?.rooms;
  const channel = compactChannel(code);
  const compactMembers = members?.get(channel)?.size || 0;
  const legacyMembers =
    !members || (members.get(code)?.size || 0) > compactMembers;
  return {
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
    state = { recent: [], bytes: 0 };
    stateByRoom.set(room, state);
  }
  return state;
}

function seedCompact(room, snapshot, version) {
  if (!stateFor(room).compact) compactPatch(room, snapshot, version, version);
}

function clearRoomReplay(room) {
  const state = stateByRoom.get(room);
  if (!state) return;
  state.recent = [];
  state.bytes = 0;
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
  state.compact = { fields, encodedUsers, lotFields, lotId: currentLot?.id };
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
  compactChannel,
  supportsCompactRoom,
  seedCompact,
  clearRoomReplay,
  compactPatch,
  replayRoom,
  roomRecipients,
};
