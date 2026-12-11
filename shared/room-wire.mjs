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
    for (const [index, user] of users.entries)
      next.users[index] = unpackUser(user);
  }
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

export function unpackBall(packet) {
  if (!Array.isArray(packet)) return packet;
  const [batter1, batter2, bowler] = packet.slice(ballFields.length);
  return {
    ...unpackFields(packet, ballFields),
    batter1: batter1 && unpackFields(batter1, batterFields),
    batter2: batter2 && unpackFields(batter2, batterFields),
    bowler: bowler && unpackFields(bowler, bowlerFields),
  };
}
