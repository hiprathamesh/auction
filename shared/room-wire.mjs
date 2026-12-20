export const ROOM_WIRE_VERSION = 2;

// Auction squads use a fixed field order. Other phases keep their full player
// views because lineup and simulation screens need additional data.
const auctionPlayerFields = [
  "id",
  "name",
  "role",
  "overseas",
  "legend",
  "ovr",
  "batting",
  "bowling",
  "fielding",
  "purchasePrice",
  "retained",
  "preferredBattingPositions",
];

export function packAuctionPlayer(player) {
  return auctionPlayerFields.map((field) => player[field] ?? null);
}

// A compact client can opt into deltas without changing the v2 fallback.
// Field positions are fixed. A mask distinguishes omitted values from null.
const bidFields = [
  "currentBid",
  "currentBidderId",
  "currentBidderName",
  "endsAt",
  "timerRemainingMs",
  "outUserIds",
  "rtmIsOn",
];
export function packBid(patch) {
  if (
    !patch.lot ||
    patch.users ||
    Object.keys(patch.changes).length ||
    patch.version !== patch.previousVersion + 1
  )
    return patch;
  let mask = 0;
  const values = [];
  for (let i = 0; i < bidFields.length; i++) {
    const key = bidFields[i];
    if (Object.hasOwn(patch.lot, key)) {
      mask |= 1 << i;
      values.push(patch.lot[key]);
    }
  }
  return values.length === Object.keys(patch.lot).length
    ? [patch.version, mask, ...values]
    : patch;
}
export function unpackPatch(packet) {
  if (!Array.isArray(packet)) return packet;
  const [version, mask] = packet;
  const lot = {};
  let offset = 2;
  for (let i = 0; i < bidFields.length; i++)
    if (mask & (1 << i)) lot[bidFields[i]] = packet[offset++];
  return { version, previousVersion: version - 1, changes: {}, lot };
}

function unpackUser(user) {
  if (!Array.isArray(user.squad[0])) return user;
  return {
    ...user,
    squad: user.squad.map((player) =>
      Object.fromEntries(
        auctionPlayerFields.map((field, index) => [field, player[index]]),
      ),
    ),
  };
}

export function unpackRoom(snapshot) {
  return { ...snapshot, users: snapshot.users.map(unpackUser) };
}

export function applyRoomPatch(room, patch) {
  const { changes, version, users, lot } = patch;
  const next = { ...room, ...changes, version };
  if (changes.users) next.users = changes.users.map(unpackUser);
  if (users) {
    next.users = room.users.slice(0, users.length);
    for (const [index, user, mode] of users.entries) {
      if (!mode) next.users[index] = unpackUser(user);
      else {
        const before = room.users[index];
        const merged = {
          ...before,
          ...unpackUser({ squad: before.squad, ...user }),
        };
        if (mode === 2) merged.squad = before.squad.concat(merged.squad);
        next.users[index] = merged;
      }
    }
  }
  if (patch.history)
    next.lotHistory = room.lotHistory
      .slice(patch.history[0])
      .concat([patch.history[1]]);
  if (lot) next.currentLot = { ...room.currentLot, ...lot };
  return next;
}

const ballFields = [
  "key",
  "legal",
  "outcome",
  "wicket",
  "runs",
  "extraType",
  "freeHit",
  "score",
  "wickets",
  "balls",
  "overs",
  "inningsIndex",
  "superOver",
  "superOverRound",
  "maxBalls",
  "target",
  "battingTeamId",
  "battingTeamName",
  "commentary",
];
const batterFields = ["name", "runs", "balls", "out"];
const bowlerFields = ["name", "wickets", "runs", "overs"];
const packFields = (value, fields) =>
  fields.map((field) => value[field] ?? null);
const unpackFields = (values, fields) =>
  Object.fromEntries(fields.map((field, index) => [field, values[index]]));

export function packBall(ball) {
  return [
    ...packFields(ball, ballFields),
    ball.batter1 && packFields(ball.batter1, batterFields),
    ball.batter2 && packFields(ball.batter2, batterFields),
    ball.bowler && packFields(ball.bowler, bowlerFields),
  ];
}

// The batting team travels in inningsStart and in every live-score snapshot.
// Keep the innings and Super Over number on each delivery to detect a missed
// boundary. A missing baseline requires a sync, never guessing who batted.
const deliveryFields = ballFields.filter(
  (field) =>
    ![
      "battingTeamId",
      "battingTeamName",
      "legal",
      "wicket",
      "freeHit",
      "superOver",
    ].includes(field),
);
export function packDelivery(ball) {
  const flags =
    (ball.legal ? 1 : 0) |
    (ball.wicket ? 2 : 0) |
    (ball.freeHit ? 4 : 0) |
    (ball.superOver ? 8 : 0);
  return [
    flags,
    ...packFields(ball, deliveryFields),
    ball.batter1 && packFields(ball.batter1, batterFields),
    ball.batter2 && packFields(ball.batter2, batterFields),
    ball.bowler && packFields(ball.bowler, bowlerFields),
  ];
}

export function unpackBall(packet, innings) {
  if (!Array.isArray(packet)) return packet;
  if (typeof packet[0] === "number") {
    const [flags, ...values] = packet;
    const ball = unpackFields(values, deliveryFields);
    if (
      !innings?.battingTeamId ||
      ball.inningsIndex !== innings.inningsIndex ||
      ball.superOverRound !== (innings.superOverRound ?? null)
    )
      return null;
    const [batter1, batter2, bowler] = values.slice(deliveryFields.length);
    return {
      ...ball,
      legal: Boolean(flags & 1),
      wicket: Boolean(flags & 2),
      freeHit: Boolean(flags & 4),
      superOver: Boolean(flags & 8),
      battingTeamId: innings.battingTeamId,
      battingTeamName: innings.battingTeamName,
      batter1: batter1 && unpackFields(batter1, batterFields),
      batter2: batter2 && unpackFields(batter2, batterFields),
      bowler: bowler && unpackFields(bowler, bowlerFields),
    };
  }
  const [batter1, batter2, bowler] = packet.slice(ballFields.length);
  return {
    ...unpackFields(packet, ballFields),
    batter1: batter1 && unpackFields(batter1, batterFields),
    batter2: batter2 && unpackFields(batter2, batterFields),
    bowler: bowler && unpackFields(bowler, bowlerFields),
  };
}
