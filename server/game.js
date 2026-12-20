const crypto = require("crypto");
const zlib = require("node:zlib");
const { shuffle, simulateMatch, createSeededRandom } = require("./cricket");
const rules = require("../shared/rules.json");
const { suggestMatchPlan, buildCompactAuction } = require("./matchPlan");
const {
  packAuctionPlayer,
  packBall,
  packDelivery,
} = require("../shared/room-wire.mjs");
const {
  supportsCompactRoom,
  seedCompact,
  compactPatch,
  emitPatch,
  compactBidPatch,
  replayRoom,
  roomRecipients,
} = require("./roomWire");
const ENGINE_VERSION = 2;
const TOSS_DECISION_MS = 3000;

const FRANCHISES = rules.franchises;
const DEFAULT_SETTINGS = {
  bidSeconds: 10,
  includeLegends: false,
  showRatings: false,
  startingPurse: 120,
  ballIntervalMs: 95,
  compactAuction: true,
  legendAuctionLimit: 6,
  rtmEnabled: false,
  rtmUses: 1,
  rtmPublicStatus: true,
  retentionEnabled: false,
  retentionLimit: 1,
  bidMultipliers: [2, 5, 10],
  tradesEnabled: false,
  tradeLimit: 2,
  recordSeason: false,
  identifiedOnly: false,
};
const MAX_SQUAD = rules.maxSquad;
const MAX_OVERSEAS = rules.maxSquadOverseas;
const MAX_LEGENDS_AUCTION = rules.defaultLegendAuctionLimit;
const MAX_LEGENDS_XI = rules.maxPlayingXILegends;
const AVAILABLE_BID_MULTIPLIERS = Object.freeze(rules.availableBidMultipliers);
// Backwards-compatible alias: MAX_LEGENDS now means the auction purchase cap.
const MAX_LEGENDS = MAX_LEGENDS_AUCTION;
const DEFAULT_TACTICS = Object.freeze(rules.defaultTactics);

const safeInt = (n, fallback, min, max) => {
  const v = Number.parseInt(n, 10);
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
};

function getLegendAuctionLimit(settings = {}) {
  const value =
    settings.legendAuctionLimit ?? DEFAULT_SETTINGS.legendAuctionLimit;
  if (value === "unlimited" || value === 0 || value === null) return Infinity;
  const number = Number(value);
  return [4, 5, 6, 7, 8].includes(number)
    ? number
    : DEFAULT_SETTINGS.legendAuctionLimit;
}

function canUserAcquirePlayer(user, player, price, settings = {}) {
  if (!user || !player) return false;
  if ((user.squad || []).length >= MAX_SQUAD) return false;
  if (Number(user.purse) + 1e-6 < Number(price || 0)) return false;
  if (
    player.overseas &&
    (user.squad || []).filter((p) => p.overseas).length >= MAX_OVERSEAS
  )
    return false;
  if (
    player.legend &&
    (user.squad || []).filter((p) => p.legend).length >=
      getLegendAuctionLimit(settings)
  )
    return false;
  return true;
}

function createRoom(code, owner, playerDB) {
  const room = {
    code,
    ratingVersion: playerDB.ratingVersion ?? 1,
    seasonKey: crypto.randomUUID(),
    createdAt: Date.now(),
    hostId: owner.id,
    recordingOwnerIdentityId: null,
    phase: "lobby",
    settings: { ...DEFAULT_SETTINGS },
    users: [owner],
    ready: false,
    currentLot: null,
    auctionQueue: [],
    setOrder: [...playerDB.setOrder],
    currentSetIndex: 0,
    trades: [],
    tradeOffers: [],
    sold: [],
    unsold: [],
    lotHistory: [],
    auctionPaused: false,
    auctionEndsAt: null,
    auctionRemainingMs: null,
    auctionTimeout: null,
    nextLotTimeout: null,
    tickInterval: null,
    fixtures: [],
    currentMatch: null,
    liveTimeouts: [],
    liveEvents: [],
    liveEventIndex: 0,
    liveResult: null,
    simulationPaused: false,
    standings: [],
    playerStats: {},
    matchResults: [],
    playoff: {
      round: null,
      q1WinnerId: null,
      q1LoserId: null,
      eliminatorWinnerId: null,
      finalists: [],
    },
    championId: null,
    lastNotice: null,
    destroyed: false,
  };
  owner.isHost = true;
  owner.ready = false;
  owner.purse = room.settings.startingPurse;
  owner.squad = [];
  owner.lineup = [];
  owner.bowlerIds = [];
  owner.tactics = { ...DEFAULT_TACTICS };
  owner.xiReady = false;
  owner.rtmUsesUsed = 0;
  owner.tradesUsed = 0;
  owner.connected = true;
  return room;
}

function addUser(room, user) {
  if (room.users.length >= 10)
    return { error: "This room already has 10 players." };
  if (!["lobby", "auction"].includes(room.phase)) {
    return {
      error: "Joining is only open in the lobby or during the auction.",
    };
  }
  if (!FRANCHISES.some((t) => t.id === user.teamId))
    return { error: "Choose a valid IPL franchise." };
  if (room.users.some((u) => u.teamId === user.teamId && u.id !== user.id))
    return { error: "That franchise has already been selected in this room." };
  if (
    room.users.some(
      (u) =>
        u.name.toLowerCase() === user.name.toLowerCase() && u.id !== user.id,
    )
  )
    return { error: "That display name is already in use." };
  user.isHost = false;
  user.ready = false;
  user.purse = room.settings.startingPurse;
  user.squad = [];
  user.lineup = [];
  user.bowlerIds = [];
  user.tactics = { ...DEFAULT_TACTICS };
  user.xiReady = false;
  user.rtmUsesUsed = 0;
  user.tradesUsed = 0;
  user.connected = true;
  user.joinedAt = Date.now();
  room.users.push(user);
  return { user };
}

function assignUser(socket, room, user) {
  socket.data.roomCode = room.code;
  socket.data.userId = user.id;
  // Keep the active socket on the private server-side user object so the RTM
  // holder alone can receive their armed/disarmed state when public visibility is off.
  user.socketId = socket.id;
}

function cleanupTimers(room) {
  if (room.auctionTimeout) clearTimeout(room.auctionTimeout);
  if (room.nextLotTimeout) clearTimeout(room.nextLotTimeout);
  if (room.tickInterval) clearInterval(room.tickInterval);
  room.liveTimeouts.forEach(clearTimeout);
  room.auctionTimeout = null;
  room.nextLotTimeout = null;
  room.tickInterval = null;
  room.liveTimeouts = [];
}

function calculateTeamRatings(squad = []) {
  const topEleven = [...(Array.isArray(squad) ? squad : [])]
    .sort(
      (a, b) =>
        (Number(b.ovr) || 0) - (Number(a.ovr) || 0) ||
        String(a.name || "").localeCompare(String(b.name || "")),
    )
    .slice(0, 11);
  if (topEleven.length < 11) return null;
  const adjustedAverage = (key) => {
    const values = topEleven.map((player) => Number(player[key]) || 0);
    const rawAverage = values.reduce((sum, value) => sum + value, 0) / 11;
    const correctionFactor = values.reduce(
      (sum, value) => sum + Math.max(0, value - rawAverage),
      0,
    );
    return Math.floor(rawAverage + correctionFactor / 11);
  };
  return {
    playersUsed: 11,
    ovr: adjustedAverage("ovr"),
    batting: adjustedAverage("batting"),
    bowling: adjustedAverage("bowling"),
    fielding: adjustedAverage("fielding"),
  };
}

// Pick the strongest possible starting XI while respecting both IPL limits:
// at most four overseas players and at most four legends. Dynamic programming
// avoids a greedy selection that could consume both limits too early.
function findBestLegalXI(
  squad = [],
  score = (player) => Number(player.ovr) || 0,
) {
  const players = Array.isArray(squad) ? squad : [];
  const dp = Array.from({ length: 12 }, () =>
    Array.from({ length: 5 }, () => Array(5).fill(null)),
  );
  dp[0][0][0] = { rating: 0, players: [] };

  for (const player of players) {
    const points = score(player);
    const overseasCost = player?.overseas ? 1 : 0;
    const legendCost = player?.legend ? 1 : 0;
    for (let count = 10; count >= 0; count--) {
      for (let overseas = 4; overseas >= 0; overseas--) {
        for (let legends = 4; legends >= 0; legends--) {
          const state = dp[count][overseas][legends];
          if (!state) continue;
          const nextOverseas = overseas + overseasCost;
          const nextLegends = legends + legendCost;
          if (nextOverseas > 4 || nextLegends > MAX_LEGENDS_XI) continue;
          const nextRating = state.rating + points;
          const existing = dp[count + 1][nextOverseas][nextLegends];
          if (!existing || nextRating > existing.rating) {
            dp[count + 1][nextOverseas][nextLegends] = {
              rating: nextRating,
              players: [...state.players, player],
            };
          }
        }
      }
    }
  }

  let best = null;
  for (let overseas = 0; overseas <= 4; overseas++) {
    for (let legends = 0; legends <= MAX_LEGENDS_XI; legends++) {
      const candidate = dp[11][overseas][legends];
      if (candidate && (!best || candidate.rating > best.rating))
        best = candidate;
    }
  }
  return best ? best.players : null;
}

function roomRtmUsesRemaining(user, settings = {}) {
  if (!settings.rtmEnabled) return 0;
  return Math.max(
    0,
    Number(settings.rtmUses || 1) - (Number(user.rtmUsesUsed) || 0),
  );
}

function retentionLimit(room) {
  return room.settings.retentionLimit ?? DEFAULT_SETTINGS.retentionLimit;
}

function canRetainPlayer(room, user, player) {
  if (
    !room.settings.retentionEnabled ||
    room.previousSeasonUnavailable ||
    !user.identityId ||
    !player
  )
    return false;
  const previous = room.previousSeason?.players[player.id];
  return (
    previous?.identityId === user.identityId &&
    !previous.retained &&
    (!player.legend || room.settings.includeLegends)
  );
}

function selectedRetentions(room, user, findPlayer = room.findPlayer) {
  return (user.retentionPlayerIds || [])
    .map((id) => findPlayer(id))
    .filter((player) => canRetainPlayer(room, user, player))
    .slice(0, retentionLimit(room));
}

function setRetention(room, user, playerId, selected) {
  if (!room.settings.retentionEnabled || room.phase !== "lobby")
    return {
      error: "Player Retain is only available in the lobby when enabled.",
    };
  if (user.ready) return { error: "Undo ready to change your retentions." };
  const player = room.findPlayer(playerId);
  if (!canRetainPlayer(room, user, player))
    return { error: "You cannot retain this player from the previous season." };
  const picks = new Set(selectedRetentions(room, user).map((pick) => pick.id));
  if (selected) picks.add(playerId);
  else picks.delete(playerId);
  if (picks.size > retentionLimit(room))
    return { error: `You can retain up to ${retentionLimit(room)} players.` };
  user.retentionPlayerIds = [...picks];
  return { ok: true };
}

function resetRetentionReadiness(room) {
  for (const user of room.users) {
    user.retentionPlayerIds = selectedRetentions(room, user).map(
      (player) => player.id,
    );
    user.ready = false;
  }
}

function updatePreviousSeason(room, previousSeason) {
  const retentionSourceChanged =
    room.settings.retentionEnabled &&
    (room.previousSeasonUnavailable ||
      JSON.stringify(room.previousSeason ?? null) !==
        JSON.stringify(previousSeason));
  room.previousSeason = previousSeason;
  room.previousSeasonUnavailable = false;
  if (retentionSourceChanged) {
    resetRetentionReadiness(room);
    room.lastNotice = {
      kind: "settings",
      text: "The latest recorded season changed. Review your retentions and ready up again.",
    };
  }
  return retentionSourceChanged;
}

function privateRetention(room, user) {
  if (
    room.phase !== "lobby" ||
    !room.settings.retentionEnabled ||
    room.previousSeasonUnavailable ||
    !room.previousSeason ||
    !room.verifySeatIdentity?.(user)
  )
    return null;
  const candidates = Object.keys(room.previousSeason.players)
    .map(room.findPlayer)
    .filter((player) => canRetainPlayer(room, user, player))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ id, name, role, overseas, legend }) => ({
      id,
      name,
      role,
      overseas,
      legend,
    }));
  return {
    candidates,
    selected: selectedRetentions(room, user).map((player) => player.id),
  };
}

// Suggestion search is independent of readiness, tactics, and other managers.
// Include all inputs used by the solver, even for in-place roster edits.
const suggestions = new WeakMap();
function suggestedPlan(squad) {
  const signature = JSON.stringify(
    squad.map((p) => [
      p.id,
      p.role,
      p.overseas,
      p.legend,
      p.ovr,
      p.batting,
      p.bowling,
      p.preferredBattingPositions,
      p.skills?.hitting,
    ]),
  );
  const cached = suggestions.get(squad);
  if (cached?.signature === signature) return cached.plan;
  const plan = suggestMatchPlan(squad, findBestLegalXI);
  suggestions.set(squad, { signature, plan });
  return plan;
}
function publicUser(
  user,
  settings,
  includeBowlingRanks = false,
  packSquad = false,
) {
  const bowlingRank = includeBowlingRanks
    ? new Map(
        [...user.squad]
          .sort(
            (a, b) =>
              (b.bowling || 0) - (a.bowling || 0) ||
              (b.ovr || 0) - (a.ovr || 0) ||
              a.name.localeCompare(b.name),
          )
          .map((player, index) => [player.id, index + 1]),
      )
    : null;
  const squad = packSquad
    ? user.squad.map(packAuctionPlayer)
    : user.squad.map(({ ratingPrior: _prior, ...p }) => ({
        ...p,
        ...(includeBowlingRanks ? { bowlingRank: bowlingRank.get(p.id) } : {}),
        // Purchased squad ratings are visible in squad panels/previews. The host's
        // showRatings setting still controls ratings on the live auction player card.
      }));
  return {
    id: user.id,
    name: user.name,
    teamId: user.teamId,
    teamName: user.teamName,
    teamShort: user.teamShort,
    teamColor: user.teamColor,
    isHost: user.isHost,
    ready: user.ready,
    connected: user.connected,
    purse: user.purse,
    squad,
    lineup: user.lineup,
    bowlerIds: user.bowlerIds || [],
    bowlingPlan: user.bowlingPlan,
    superOverPlan: user.superOverPlan,
    ...(includeBowlingRanks
      ? { suggestedPlan: suggestedPlan(user.squad) }
      : {}),
    tactics: { ...DEFAULT_TACTICS, ...(user.tactics || {}) },
    teamRatings: calculateTeamRatings(user.squad),
    xiReady: user.xiReady,
    rtmUsesUsed: Number(user.rtmUsesUsed) || 0,
    tradesUsed: Number(user.tradesUsed) || 0,
    rtmUsesRemaining: roomRtmUsesRemaining(user, settings),
    overseasCount: user.squad.filter((p) => p.overseas).length,
    legendCount: user.squad.filter((p) => p.legend).length,
    squadCount: user.squad.length,
  };
}

function visibleArchivedSeasonId(room) {
  const { archivedSeasonId } = room;
  return archivedSeasonId && !room.isArchivedSeasonHidden?.()
    ? archivedSeasonId
    : null;
}

// Only these lot fields can change on a standing bid, including automatic skips.
function publicBid(room) {
  return {
    id: room.currentLot.id,
    currentBid: room.currentLot.currentBid,
    currentBidderId: room.currentLot.currentBidderId,
    currentBidderName:
      room.users.find((u) => u.id === room.currentLot.currentBidderId)?.name ||
      null,
    timerRemainingMs: room.auctionPaused
      ? room.auctionRemainingMs
      : Math.max(0, (room.auctionEndsAt || Date.now()) - Date.now()),
    endsAt: room.auctionEndsAt,
    outUserIds: [...(room.currentLot.outUserIds || [])],
    // When activation privacy is enabled, the shared room snapshot never reveals
    // the holder's live toggle state. The holder receives a private socket event.
    rtmIsOn: Boolean(
      room.settings.rtmPublicStatus !== false &&
      room.currentLot.rtmHolderUserId &&
      room.currentLot.rtmOptInUserId === room.currentLot.rtmHolderUserId,
    ),
  };
}
function publicLot(room) {
  return room.currentLot
    ? {
        player: room.settings.showRatings
          ? room.currentLot.player
          : {
              ...room.currentLot.player,
              ovr: undefined,
              batting: undefined,
              bowling: undefined,
              fielding: undefined,
              skills: undefined,
              ratingPrior: undefined,
            },
        set: room.currentLot.set,
        basePrice: room.currentLot.basePrice,
        ...publicBid(room),
        rtmHolderUserId: room.currentLot.rtmHolderUserId || null,
        rtmHolderName:
          room.users.find((u) => u.id === room.currentLot.rtmHolderUserId)
            ?.name || null,
        rtmUsesRemaining: room.users.find(
          (u) => u.id === room.currentLot.rtmHolderUserId,
        )
          ? roomRtmUsesRemaining(
              room.users.find((u) => u.id === room.currentLot.rtmHolderUserId),
              room.settings,
            )
          : 0,
        lotNumber: room.currentLot.lotNumber,
        totalLots: room.currentLot.totalLots,
      }
    : null;
}

function publicRoom(room, viewerId, compact = false) {
  const rosterHidden =
    compact && ["league", "playoffs", "final", "complete"].includes(room.phase);
  const archivedSeasonId = visibleArchivedSeasonId(room);
  const lastNotice =
    !archivedSeasonId && room.lastNotice?.kind === "seasonRecorded"
      ? null
      : room.lastNotice;
  const lot = publicLot(room);
  return {
    code: room.code,
    phase: room.phase,
    hostId: room.hostId,
    viewerId,
    settings:
      room.archivedSeasonId && !archivedSeasonId
        ? { ...room.settings, recordSeason: false }
        : room.settings,
    previousSeasonId: room.previousSeasonUnavailable
      ? null
      : (room.previousSeason?.id ?? null),
    users: room.users.map((u) =>
      rosterHidden
        ? { ...teamSummary(u), squad: [], lineup: [], bowlerIds: [] }
        : publicUser(
            u,
            room.settings,
            ["lineup", "leagueComplete", "finalReady"].includes(room.phase),
            compact && room.phase === "auction",
          ),
    ),
    tradeOffers:
      room.phase === "auctionResults"
        ? room.tradeOffers.filter((o) => o.status === "pending")
        : [],
    tradeHistory: room.phase === "auctionResults" ? room.trades.slice(-12) : [],
    ...(!compact && { franchises: FRANCHISES }),
    currentLot: lot,
    currentSet:
      room.currentLot?.set ||
      (room.phase === "auction" ? room.setOrder[room.currentSetIndex] : null),
    currentSetIndex: room.currentSetIndex,
    setOrder: room.setOrder,
    totalLots:
      room.totalLots ||
      room.auctionQueue.length +
        room.lotHistory.length +
        (room.currentLot ? 1 : 0),
    lotsRemaining: room.auctionQueue.length,
    reserveLots: room.auctionReserve?.length || 0,
    upcomingLots:
      room.phase === "auction"
        ? room.auctionQueue
            .slice(0, 6)
            .map(({ id, name, role, overseas, basePrice }) => ({
              id,
              name,
              role,
              overseas,
              basePrice,
            }))
        : [],
    nextPortrait:
      room.phase === "auction" ? (room.auctionQueue[0]?.photo ?? null) : null,
    auctionLotsDone: room.lotHistory.length,
    auctionPaused: room.auctionPaused,
    simulationPaused: Boolean(room.simulationPaused),
    ...(compact
      ? { soldCount: room.sold.length, unsoldCount: room.unsold.length }
      : {
          sold: room.sold.map((x) => ({
            playerId: x.player.id,
            playerName: x.player.name,
            price: x.price,
            userId: x.userId,
            teamName: x.teamName,
            lotNumber: x.lotNumber,
          })),
          unsold: room.unsold.map((x) => ({
            playerId: x.player.id,
            playerName: x.player.name,
            basePrice: x.basePrice,
            lotNumber: x.lotNumber,
          })),
          latestLotResult: lastNotice,
          lastNotice,
        }),
    lotHistory: room.lotHistory.slice(-18),
    // Send a compact fixture index only. Full scorecards are already exposed
    // separately through the bounded matchResults list; serializing each
    // fixture's result here would retransmit every ball event for every match.
    ...(!compact && {
      fixtures: room.fixtures.map((f) => ({
        id: f.id,
        type: f.type,
        round: f.round || null,
        played: Boolean(f.played),
        homeId: f.homeId,
        awayId: f.awayId,
        winnerId: f.winnerId || f.result?.winnerId || null,
        margin: f.result?.margin || null,
        tied: Boolean(f.result?.tied),
        result: f.result
          ? {
              id: f.result.id,
              type: f.result.type,
              round: f.result.round || null,
              homeId: f.result.homeId,
              awayId: f.result.awayId,
              winnerId: f.result.winnerId || null,
              margin: f.result.margin || null,
              tied: Boolean(f.result.tied),
              played: Boolean(f.result.played),
              live: Boolean(f.result.live),
            }
          : undefined,
      })),
    }),
    currentMatch: room.currentMatch
      ? publicMatch(room.currentMatch, room, compact)
      : null,
    standings: room.standings,
    matchCount: room.matchResults.length,
    totalLeagueMatches: room.fixtures.filter((f) => f.type === "league").length,
    playerLeaders: getLeaders(room),
    matchResults: compact
      ? room.matchResults.slice(-4).map(({ id, round, winnerId, margin }) => ({
          id,
          round,
          winnerId,
          margin,
        }))
      : room.matchResults.slice(-10).map((match) => publicMatchResult(match)),
    playoff: room.playoff,
    championId: room.championId,
    archivedSeasonId,
  };
}

function teamSummary({
  id,
  name,
  teamId,
  teamName,
  teamShort,
  teamColor,
  connected,
}) {
  return { id, name, teamId, teamName, teamShort, teamColor, connected };
}

function publicMatch(match, room, compact) {
  const { toss } = match;
  const home = room.users.find((u) => u.id === match.homeId);
  const away = room.users.find((u) => u.id === match.awayId);
  return {
    id: match.id,
    type: match.type,
    round: match.round,
    homeId: match.homeId,
    awayId: match.awayId,
    home: compact ? teamSummary(home) : publicUser(home, room.settings),
    away: compact ? teamSummary(away) : publicUser(away, room.settings),
    inningsIndex: match.inningsIndex || 0,
    live: Boolean(match.live),
    toss:
      !toss || toss.decision
        ? toss
        : {
            winnerId: toss.winnerId,
            remainingMs: room.simulationPaused
              ? TOSS_DECISION_MS
              : Math.max(0, toss.endsAt - Date.now()),
          },
    target: match.target || null,
    liveScore: match.liveScore || null,
    recentBalls: match.recentBalls || [],
    result: match.innings ? publicMatchResult(match, compact) : null,
  };
}
function publicMatchResult(match, compact = false) {
  if (!match) return null;
  if (!match.innings)
    return {
      id: match.id,
      type: match.type,
      round: match.round,
      homeId: match.homeId,
      awayId: match.awayId,
      winnerId: match.winnerId,
      margin: match.margin,
      tied: match.tied,
      simulationSeed: match.simulationSeed,
    };
  return {
    id: match.id,
    type: match.type,
    round: match.round,
    homeId: match.homeId,
    awayId: match.awayId,
    winnerId: match.winnerId,
    margin: match.margin,
    tied: match.tied,
    simulationSeed: match.simulationSeed,
    engineVersion: match.engineVersion,
    ratingVersion: match.ratingVersion,
    innings: match.innings.map(compact ? finalScore : summarizeInnings),
    superOver: (match.superOver || []).map(
      compact ? finalScore : summarizeInnings,
    ),
  };
}

function finalScore({ battingTeamId, battingTeamName, runs, wickets, overs }) {
  return { battingTeamId, battingTeamName, runs, wickets, overs };
}
function summarizeInnings(inn) {
  return {
    battingTeamId: inn.battingTeamId,
    battingTeamName: inn.battingTeamName,
    battingUserName: inn.battingUserName,
    bowlingTeamId: inn.bowlingTeamId,
    bowlingTeamName: inn.bowlingTeamName,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: inn.overs,
    allOut: inn.allOut,
    nrrOvers: inn.nrrOvers,
    maxBalls: inn.maxBalls,
    target: inn.target,
    extras: inn.extras,
    batters: inn.batters.map((b) => ({
      playerId: b.player.id,
      name: b.player.name,
      runs: b.runs,
      balls: b.balls,
      fours: b.fours,
      sixes: b.sixes,
      out: b.out,
      dismissal: b.dismissal,
      strikeRate: b.strikeRate,
    })),
    bowlers: inn.bowlers.map((b) => ({
      playerId: b.player.id,
      name: b.player.name,
      runs: b.runs,
      wickets: b.wickets,
      balls: b.legalBalls,
      overs: b.overs,
      economy: b.economy,
      maidens: b.maidens,
    })),
  };
}

function basePriceIncrement(price) {
  return rules.bidLadder.find(
    (step) => step.below === null || price < step.below,
  ).increment;
}

// The opening base price is the first bid step; after that, each step advances
// the price ladder. Once a bid exists, every step is an additional increment.
function calculateBidAmount(lot, multiplier = 1) {
  if (!lot) return 0;
  const factor = Number(multiplier);
  if (![1, ...AVAILABLE_BID_MULTIPLIERS].includes(factor))
    throw new RangeError("Unsupported bid multiplier.");
  const current = lot.currentBidderId
    ? Number(lot.currentBid)
    : Number(lot.basePrice);
  // Count true bid-ladder steps. Re-evaluate the increment after each step
  // because the ladder can change at price thresholds (for example ₹1 Cr).
  let bid = current;
  const increments = lot.currentBidderId ? factor : factor - 1;
  for (let step = 0; step < increments; step++) {
    bid = Number((bid + basePriceIncrement(bid)).toFixed(2));
  }
  return bid;
}

function getLeaders(room) {
  const rows = Object.values(room.playerStats).map((s) => ({
    ...s,
    strikeRate: s.balls ? (s.runs * 100) / s.balls : 0,
    economy: s.bowlerBalls ? s.bowlerRuns / (s.bowlerBalls / 6) : 0,
  }));
  const top = (sortFn, take = 5, minBalls = 0) =>
    rows
      .filter((r) => (r.balls || 0) >= minBalls)
      .sort(sortFn)
      .slice(0, take);
  return {
    orangeCap: top((a, b) => b.runs - a.runs || b.sixes - a.sixes),
    purpleCap: top((a, b) => b.wickets - a.wickets || a.economy - b.economy),
    mvp: top((a, b) => b.mvpScore - a.mvpScore),
    mostSixes: top((a, b) => b.sixes - a.sixes),
    mostFours: top((a, b) => b.fours - a.fours),
    bestStrikeRate: top((a, b) => b.strikeRate - a.strikeRate, 5, 12),
    bestEconomy: [...rows]
      .filter((r) => r.bowlerBalls >= 12)
      .sort((a, b) => a.economy - b.economy)
      .slice(0, 5),
    bestFigures: [...rows]
      .filter((r) => r.bowlerBalls >= 6)
      .sort((a, b) => {
        const [aWickets, aRuns] = (a.bestBowling || "0/0")
          .split("/")
          .map(Number);
        const [bWickets, bRuns] = (b.bestBowling || "0/0")
          .split("/")
          .map(Number);
        return bWickets - aWickets || aRuns - bRuns;
      })
      .slice(0, 5),
    mostFifties: top((a, b) => b.fifties - a.fifties),
    mostHundreds: top((a, b) => b.hundreds - a.hundreds),
  };
}

function updatePlayerStats(room, match) {
  for (const inn of match.innings || []) {
    for (const b of inn.batters) {
      const id = b.player.id;
      if (!room.playerStats[id])
        room.playerStats[id] = {
          playerId: id,
          name: b.player.name,
          teamId: inn.battingTeamId,
          teamName: inn.battingTeamName,
          runs: 0,
          balls: 0,
          fours: 0,
          sixes: 0,
          wickets: 0,
          bowlerBalls: 0,
          bowlerRuns: 0,
          fifties: 0,
          hundreds: 0,
          bestBowling: null,
          mvpScore: 0,
        };
      const s = room.playerStats[id];
      s.runs += b.runs;
      s.balls += b.balls;
      s.fours += b.fours;
      s.sixes += b.sixes;
      if (b.runs >= 100) s.hundreds += 1;
      else if (b.runs >= 50) s.fifties += 1;
      s.mvpScore =
        s.runs +
        25 * s.wickets +
        3 * s.sixes +
        s.fours +
        s.fifties * 10 +
        s.hundreds * 25;
    }
    for (const bw of inn.bowlers) {
      const id = bw.player.id;
      if (!room.playerStats[id])
        room.playerStats[id] = {
          playerId: id,
          name: bw.player.name,
          teamId: inn.bowlingTeamId,
          teamName: inn.bowlingTeamName,
          runs: 0,
          balls: 0,
          fours: 0,
          sixes: 0,
          wickets: 0,
          bowlerBalls: 0,
          bowlerRuns: 0,
          fifties: 0,
          hundreds: 0,
          bestBowling: null,
          mvpScore: 0,
        };
      const s = room.playerStats[id];
      s.wickets += bw.wickets;
      s.bowlerBalls += bw.legalBalls;
      s.bowlerRuns += bw.runs;
      const [oldW, oldR] = (s.bestBowling || "0/0").split("/").map(Number);
      if (
        bw.legalBalls > 0 &&
        (!s.bestBowling ||
          bw.wickets > oldW ||
          (bw.wickets === oldW && bw.runs < oldR))
      )
        s.bestBowling = `${bw.wickets}/${bw.runs}`;
      s.mvpScore =
        s.runs +
        25 * s.wickets +
        3 * s.sixes +
        s.fours +
        s.fifties * 10 +
        s.hundreds * 25;
    }
  }
}

function calculateStandings(room) {
  const teams = room.users.map((u) => ({
    userId: u.id,
    teamId: u.teamId,
    teamName: u.teamName,
    teamShort: u.teamShort,
    userName: u.name,
    played: 0,
    won: 0,
    lost: 0,
    tied: 0,
    points: 0,
    runsFor: 0,
    runsAgainst: 0,
    oversFor: 0,
    oversAgainst: 0,
    nrr: 0,
  }));
  const byId = new Map(teams.map((t) => [t.userId, t]));
  for (const match of room.matchResults) {
    if (match.type !== "league" || !match.innings || match.innings.length < 2)
      continue;
    const home = byId.get(match.homeId);
    const away = byId.get(match.awayId);
    if (!home || !away) continue;
    home.played += 1;
    away.played += 1;
    const inn1 = match.innings[0];
    const inn2 = match.innings[1];
    const t1 = byId.get(inn1.battingTeamId);
    const t2 = byId.get(inn2.battingTeamId);
    t1.runsFor += inn1.runs;
    t1.oversFor += inn1.nrrOvers;
    t1.runsAgainst += inn2.runs;
    t1.oversAgainst += inn2.nrrOvers;
    t2.runsFor += inn2.runs;
    t2.oversFor += inn2.nrrOvers;
    t2.runsAgainst += inn1.runs;
    t2.oversAgainst += inn1.nrrOvers;
    if (match.tied || !match.winnerId) {
      home.tied += 1;
      away.tied += 1;
      home.points += 1;
      away.points += 1;
    } else {
      const winner = byId.get(match.winnerId);
      const loser = match.winnerId === home.userId ? away : home;
      winner.won += 1;
      winner.points += 2;
      loser.lost += 1;
    }
  }
  for (const t of teams)
    t.nrr =
      (t.oversFor > 0 ? t.runsFor / t.oversFor : 0) -
      (t.oversAgainst > 0 ? t.runsAgainst / t.oversAgainst : 0);
  teams.sort(
    (a, b) =>
      b.points - a.points ||
      b.won - a.won ||
      b.nrr - a.nrr ||
      b.runsFor - a.runsFor,
  );
  return teams.map((t, i) => ({
    ...t,
    position: i + 1,
    nrr: Number(t.nrr.toFixed(3)),
  }));
}

function makePlayerSquadView(user) {
  return {
    batters: user.squad.filter((p) => p.role === "Batter"),
    wicketkeepers: user.squad.filter((p) => p.role === "Wicketkeeper"),
    allRounders: user.squad.filter((p) => p.role === "All-rounder"),
    bowlers: user.squad.filter((p) => p.role === "Bowler"),
  };
}

function startAuction(io, room, playerDB, latestRoster) {
  if (room.phase !== "lobby")
    return { error: "The auction has already been started." };
  if (room.users.length < 2)
    return {
      error: "At least two players must join before the auction starts.",
    };
  if (room.users.some((u) => !u.ready))
    return { error: "Everyone must be ready before the auction starts." };
  room.ratingVersion = playerDB.ratingVersion ?? 1;
  const previousSeason =
    room.settings.rtmEnabled || room.settings.retentionEnabled
      ? (latestRoster?.() ?? null)
      : null;
  if (updatePreviousSeason(room, previousSeason)) {
    broadcast(io, room);
    return { ok: false };
  }
  const players = new Map(
    playerDB.players.map((player) => [player.id, player]),
  );
  const retainedIds = new Set();
  room.phase = "auction";
  room.currentSetIndex = 0;
  room.sold = [];
  room.unsold = [];
  room.lotHistory = [];
  for (const u of room.users) {
    u.purse = room.settings.startingPurse;
    u.squad = selectedRetentions(room, u, (id) => players.get(id)).map(
      (player) => {
        retainedIds.add(player.id);
        return { ...player, purchasePrice: 0, retained: true };
      },
    );
    delete u.retentionPlayerIds;
    u.lineup = [];
    u.bowlerIds = [];
    delete u.bowlingPlan;
    delete u.superOverPlan;
    u.tactics = { ...DEFAULT_TACTICS };
    u.xiReady = false;
    u.rtmUsesUsed = 0;
  }
  const bySet = new Map();
  for (const s of room.setOrder) bySet.set(s, []);
  for (const p of playerDB.players) {
    if (retainedIds.has(p.id) || (!room.settings.includeLegends && p.legend))
      continue;
    if (!bySet.has(p.set)) bySet.set(p.set, []);
    bySet.get(p.set).push(p);
  }
  const fullQueue = room.setOrder.flatMap((s) => shuffle(bySet.get(s) || []));
  const compact = room.settings.compactAuction
    ? buildCompactAuction(fullQueue, room.users.length, room.users)
    : { queue: fullQueue, reserve: [] };
  room.auctionQueue = compact.queue;
  room.auctionReserve = compact.reserve;
  room.totalLots = room.auctionQueue.length;
  room.nextLotNumber = 0;
  openNextLot(io, room);
  return { ok: true };
}

function allTeamsAtLegendLimit(room) {
  const limit = getLegendAuctionLimit(room.settings);
  return (
    Number.isFinite(limit) &&
    Array.isArray(room.users) &&
    room.users.length > 0 &&
    room.users.every(
      (user) =>
        (Array.isArray(user.squad) ? user.squad : []).filter(
          (player) => player && player.legend,
        ).length >= limit,
    )
  );
}

function skipLegendLotsWhenFull(room) {
  if (
    !allTeamsAtLegendLimit(room) ||
    !Array.isArray(room.auctionQueue) ||
    !room.auctionQueue.length
  )
    return 0;

  const queueLengthBefore = room.auctionQueue.length;
  room.auctionQueue = room.auctionQueue.filter((player) => !player?.legend);
  const skippedCount = queueLengthBefore - room.auctionQueue.length;

  if (skippedCount > 0) {
    const recordedLots = Array.isArray(room.lotHistory)
      ? room.lotHistory.length
      : 0;
    const existingTotal = Number.isFinite(Number(room.totalLots))
      ? Number(room.totalLots)
      : recordedLots + queueLengthBefore + (room.currentLot ? 1 : 0);
    const minimumTotal =
      recordedLots + room.auctionQueue.length + (room.currentLot ? 1 : 0);
    // Keep auction progress consistent with lots that can still actually be auctioned.
    room.totalLots = Math.max(minimumTotal, existingTotal - skippedCount);
  }

  return skippedCount;
}

function hasRtmRight(room, user, player) {
  // Auctions already in progress before season-based rights keep their rules.
  if (room.previousSeason === undefined)
    return user.teamId === player.rtmTeamId;
  return Boolean(
    user.identityId &&
    room.previousSeason?.players[player.id]?.identityId === user.identityId,
  );
}

function refreshCurrentLotRtmHolder(room) {
  const lot = room?.currentLot;
  if (!lot) return null;
  if (!room.settings?.rtmEnabled) {
    lot.rtmHolderUserId = null;
    lot.rtmOptInUserId = null;
    return null;
  }
  const holder = room.users.find(
    (user) =>
      hasRtmRight(room, user, lot.player) &&
      roomRtmUsesRemaining(user, room.settings) > 0 &&
      canUserAcquirePlayer(
        user,
        lot.player,
        lot.currentBid || lot.basePrice,
        room.settings,
      ),
  );
  const nextHolderId = holder?.id || null;
  if (lot.rtmHolderUserId !== nextHolderId) lot.rtmOptInUserId = null;
  lot.rtmHolderUserId = nextHolderId;
  return holder || null;
}

function openNextLot(io, room, { whilePaused = false } = {}) {
  if (
    room.destroyed ||
    room.phase !== "auction" ||
    (room.auctionPaused && !whilePaused) ||
    room.currentLot
  )
    return;
  if (room.nextLotTimeout) clearTimeout(room.nextLotTimeout);
  room.nextLotTimeout = null;

  // Once every remaining team has reached the host-configured auction legend limit, remove
  // remaining legends from the queue before selecting a lot. This also handles re-auctioned
  // unsold players, since they are placed back into the same queue.
  const skippedLegendCount = skipLegendLotsWhenFull(room);

  if (!room.auctionQueue.length) {
    room.currentLot = null;
    room.auctionPaused = false;
    room.phase = "auctionResults";
    room.lastNotice = {
      kind: "auctionComplete",
      text:
        skippedLegendCount > 0
          ? `The auction is complete. ${skippedLegendCount} remaining legend lot${skippedLegendCount === 1 ? " was" : "s were"} skipped because every team reached the ${getLegendAuctionLimit(room.settings)}-legend purchase limit.`
          : room.auctionReserve?.length
            ? "The main auction is complete. The host can open a supplementary round."
            : "The auction is complete.",
    };
    broadcast(io, room);
    return;
  }
  const player = room.auctionQueue.shift();
  const lotNumber = room.lotHistory.length + 1;
  room.currentSetIndex = Math.max(0, room.setOrder.indexOf(player.set));
  room.currentLot = {
    id: crypto.randomUUID(),
    player,
    set: player.set,
    basePrice: player.basePrice,
    currentBid: player.basePrice,
    currentBidderId: null,
    outUserIds: [],
    lotNumber,
    totalLots: room.totalLots,
    rtmHolderUserId: null,
    rtmOptInUserId: null,
  };
  refreshCurrentLotRtmHolder(room);
  room.auctionRemainingMs = room.settings.bidSeconds * 1000;
  room.auctionEndsAt = room.auctionPaused
    ? null
    : Date.now() + room.auctionRemainingMs;
  room.lastNotice =
    skippedLegendCount > 0
      ? {
          kind: "legendLotsSkipped",
          text: `Skipped ${skippedLegendCount} remaining legend lot${skippedLegendCount === 1 ? "" : "s"} because every team has filled all ${getLegendAuctionLimit(room.settings)} legend purchase slots.`,
        }
      : null;
  applyAutoSkips(room);
  if (settleUncontestedLot(io, room)) return;
  if (!room.auctionPaused) {
    room.auctionTimeout = setTimeout(
      () => settleLot(io, room),
      room.auctionRemainingMs,
    );
  }
  broadcast(io, room);
}

function applyAutoSkips(room) {
  const lot = room.currentLot;
  if (!lot) return;
  lot.outUserIds ||= [];
  for (const user of room.users) {
    if (
      user.autoSkip &&
      user.id !== lot.currentBidderId &&
      user.id !== lot.rtmOptInUserId &&
      !lot.outUserIds.includes(user.id)
    ) {
      lot.outUserIds.push(user.id);
    }
  }
}

function settleUncontestedLot(io, room) {
  const lot = room.currentLot;
  if (room.phase !== "auction" || room.auctionPaused || !lot) return false;
  if (shouldFastSettleLot(room)) {
    settleLot(io, room, false, true);
    return true;
  }
  if (
    lot.currentBidderId ||
    !room.users.length ||
    !room.users.every((user) => lot.outUserIds?.includes(user.id))
  )
    return false;
  settleLot(io, room);
  return true;
}

function skipCurrentPlayer(io, room) {
  // The host awards the standing bid. Ordinary lot closures can exercise RTM.
  room.currentLot.rtmOptInUserId = null;
  settleLot(io, room, true);
  openNextLot(io, room, { whilePaused: true });
}

function hasEligibleNextBidder(room, lot, highestBidder) {
  if (!room || !lot || !highestBidder) return false;
  const nextBid = calculateBidAmount(lot, 1);
  return room.users.some((candidate) => {
    if (!candidate || candidate.id === highestBidder.id) return false;
    if ((lot.outUserIds || []).includes(candidate.id)) return false;
    return canUserAcquirePlayer(candidate, lot.player, nextBid, room.settings);
  });
}

function canRtmHolderStillChangeDecision(room, lot, highestBidder) {
  if (!room?.settings?.rtmEnabled || !lot?.rtmHolderUserId) return false;
  const holder = room.users.find(
    (candidate) => candidate.id === lot.rtmHolderUserId,
  );
  if (!holder || holder.id === highestBidder?.id) return false;
  if ((lot.outUserIds || []).includes(holder.id)) return false;
  if (!hasRtmRight(room, holder, lot.player)) return false;
  // An eligible holder keeps the bid window even during a brief disconnect,
  // giving them a chance to reconnect before the authoritative deadline.
  return (
    roomRtmUsesRemaining(holder, room.settings) > 0 &&
    canUserAcquirePlayer(holder, lot.player, lot.currentBid, room.settings)
  );
}

function shouldFastSettleLot(room) {
  if (
    !room ||
    room.phase !== "auction" ||
    room.auctionPaused ||
    !room.currentLot?.currentBidderId
  )
    return false;
  const lot = room.currentLot;
  const highestBidder = room.users.find(
    (candidate) => candidate.id === lot.currentBidderId,
  );
  if (!highestBidder) return false;
  if (hasEligibleNextBidder(room, lot, highestBidder)) return false;
  if (canRtmHolderStillChangeDecision(room, lot, highestBidder)) return false;
  return true;
}

function settleLot(io, room, forced = false, fastClosed = false) {
  if (!room.currentLot || room.phase !== "auction") return;
  if (room.auctionTimeout) clearTimeout(room.auctionTimeout);
  if (room.nextLotTimeout) clearTimeout(room.nextLotTimeout);
  if (room.tickInterval) clearInterval(room.tickInterval);
  room.auctionTimeout = null;
  room.nextLotTimeout = null;
  room.tickInterval = null;
  const lot = room.currentLot;
  let sold = false;
  let exercisedRtm = false;
  const highestBidder = lot.currentBidderId
    ? room.users.find((u) => u.id === lot.currentBidderId)
    : null;
  let winner = highestBidder;
  const rtmHolder =
    lot.rtmOptInUserId &&
    lot.rtmOptInUserId === lot.rtmHolderUserId &&
    !(lot.outUserIds || []).includes(lot.rtmOptInUserId)
      ? room.users.find((u) => u.id === lot.rtmHolderUserId)
      : null;
  if (
    highestBidder &&
    rtmHolder &&
    rtmHolder.id !== highestBidder.id &&
    room.settings.rtmEnabled &&
    roomRtmUsesRemaining(rtmHolder, room.settings) > 0 &&
    hasRtmRight(room, rtmHolder, lot.player) &&
    canUserAcquirePlayer(rtmHolder, lot.player, lot.currentBid, room.settings)
  ) {
    winner = rtmHolder;
    exercisedRtm = true;
  }
  if (
    winner &&
    canUserAcquirePlayer(winner, lot.player, lot.currentBid, room.settings)
  ) {
    winner.purse = Number((winner.purse - lot.currentBid).toFixed(2));
    winner.squad.push({ ...lot.player, purchasePrice: lot.currentBid });
    if (exercisedRtm)
      winner.rtmUsesUsed = (Number(winner.rtmUsesUsed) || 0) + 1;
    room.sold.push({
      player: lot.player,
      price: lot.currentBid,
      userId: winner.id,
      teamName: winner.teamName,
      lotNumber: lot.lotNumber,
      rtm: exercisedRtm,
      originalBidderId: highestBidder?.id || null,
    });
    sold = true;
    if (exercisedRtm) {
      room.lastNotice = {
        kind: "rtm",
        playerName: lot.player.name,
        teamName: winner.teamName,
        price: lot.currentBid,
        text: `${winner.teamName} activated Right to Match for ${lot.player.name} at ₹${lot.currentBid.toFixed(2)} Cr and acquired the player.${fastClosed ? " The lot closed early because no other team could submit a valid bid." : ""}`,
      };
    } else {
      room.lastNotice = {
        kind: "sold",
        text: `${lot.player.name} SOLD to ${winner.teamName} for ₹${lot.currentBid.toFixed(2)} Cr${fastClosed ? " — no other team could submit a valid bid, so the lot closed early." : ""}`,
        playerName: lot.player.name,
        teamName: winner.teamName,
        price: lot.currentBid,
      };
    }
  }
  if (!sold) {
    room.unsold.push({
      player: lot.player,
      basePrice: lot.basePrice,
      lotNumber: lot.lotNumber,
    });
    room.lastNotice = {
      kind: "unsold",
      text: `${lot.player.name} goes UNSOLD`,
      playerName: lot.player.name,
    };
  }
  room.lotHistory.push({
    lotNumber: lot.lotNumber,
    playerId: lot.player.id,
    playerName: lot.player.name,
    set: lot.set,
    result: sold ? (exercisedRtm ? "RTM" : "SOLD") : "UNSOLD",
    teamName: sold ? winner.teamName : null,
    price: sold ? lot.currentBid : null,
    rtm: exercisedRtm,
  });
  room.currentLot = null;
  room.auctionEndsAt = null;
  room.auctionRemainingMs = null;
  broadcast(io, room);
  if (forced) return;
  room.nextLotTimeout = setTimeout(() => openNextLot(io, room), 1250);
}

function updateStandingsAndStats(room, match) {
  // Retain compact delivery records for an optional season archive, then release
  // the much larger transient event arrays used by live playback.
  const compress = (innings) =>
    innings.events
      ? zlib.deflateSync(JSON.stringify(innings.events)).toString("base64")
      : null;
  match.ballByBall = {
    encoding: "deflate-base64",
    innings: (match.innings || []).map(compress),
    superOver: (match.superOver || []).map(compress),
  };
  for (const innings of match.innings || []) delete innings.events;
  for (const innings of match.superOver || []) delete innings.events;
  room.matchResults.push(match);
  updatePlayerStats(room, match);
  room.standings = calculateStandings(room);
  const fixture = room.fixtures.find((f) => f.id === match.id);
  if (fixture) {
    fixture.played = true;
    fixture.result = match;
    fixture.winnerId = match.winnerId;
  }
}

function createLiveEvents(
  home,
  away,
  seed = crypto.randomBytes(4).readUInt32LE(0),
) {
  const random = createSeededRandom(seed);
  const result = simulateMatch(home, away, { random });
  result.simulationSeed = seed;
  const events = [];
  const appendInnings = (inn, inningsIndex, superOverRound = 0) => {
    const meta = {
      inningsIndex,
      superOver: superOverRound > 0,
      superOverRound,
      maxBalls: inn.maxBalls,
    };
    events.push({
      ...meta,
      type: "inningsStart",
      teamId: inn.battingTeamId,
      teamName: inn.battingTeamName,
      target: inn.target,
    });
    for (const ball of inn.events) {
      events.push({
        ...meta,
        type: "ball",
        battingTeamId: inn.battingTeamId,
        battingTeamName: inn.battingTeamName,
        bowlingTeamId: inn.bowlingTeamId,
        bowlingTeamName: inn.bowlingTeamName,
        ...ball,
      });
    }
    events.push({
      ...meta,
      type: "inningsEnd",
      teamId: inn.battingTeamId,
      teamName: inn.battingTeamName,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: inn.overs,
      target: inn.target,
    });
  };
  result.engineVersion = ENGINE_VERSION;
  result.innings.forEach((inn, index) => appendInnings(inn, index));

  if (result.tied) {
    result.superOver = [];
    let first = away;
    let second = home;
    const dismissed = new Map([
      [home.userId, new Set()],
      [away.userId, new Set()],
    ]);
    const previousBowler = new Map();
    const optionsFor = (team) => {
      const eligibleBatters = team.lineup.filter(
        (id) => !dismissed.get(team.userId).has(id),
      );
      // Keep an XI usable in an exceptionally long series of tied overs.
      if (eligibleBatters.length < 3) {
        eligibleBatters.push(
          ...team.lineup.filter((id) => !eligibleBatters.includes(id)),
        );
      }
      const byRating = (key) =>
        [...team.squad]
          .filter((player) => team.lineup.includes(player.id))
          .sort((a, b) => (b[key] || 0) - (a[key] || 0))
          .map((player) => player.id);
      const battingRanking = [
        ...new Set([
          ...(team.superOverPlan?.batters || []),
          ...byRating("batting"),
        ]),
      ];
      const eligible = battingRanking.filter(
        (id) => !dismissed.get(team.userId).has(id),
      );
      const batters = [...new Set([...eligible, ...battingRanking])]
        .filter((id) => eligibleBatters.includes(id))
        .slice(0, 3);
      const bowler = [team.superOverPlan?.bowler, ...byRating("bowling")].find(
        (id) =>
          team.lineup.includes(id) && id !== previousBowler.get(team.userId),
      );
      return { batters, bowler };
    };
    for (let round = 1; result.tied; round++) {
      const firstPlan = optionsFor(first);
      const secondPlan = optionsFor(second);
      const next = simulateMatch(first, second, {
        maxOvers: 1,
        superOver: true,
        conditions: result.conditions,
        homeBatters: firstPlan.batters,
        awayBatters: secondPlan.batters,
        homeBowler: firstPlan.bowler,
        awayBowler: secondPlan.bowler,
        random,
      });
      events.push({ type: "superOverStart", superOverRound: round });
      next.innings.forEach((inn, index) => {
        result.superOver.push(inn);
        appendInnings(inn, round * 2 + index, round);
        for (const batter of inn.batters) {
          if (batter.out)
            dismissed.get(inn.battingTeamId).add(batter.player.id);
        }
      });
      previousBowler.set(first.userId, firstPlan.bowler);
      previousBowler.set(second.userId, secondPlan.bowler);
      events.push({ type: "superOverEnd", superOverRound: round });
      result.winnerId = next.winnerId;
      result.tied = next.tied;
      if (!next.tied) {
        const scores = next.innings.map((inn) => inn.runs).join("–");
        result.margin = `Super over${round > 1 ? ` ${round}` : ""} (${scores})`;
      }
      [first, second] = [second, first];
    }
  }
  return { result, events };
}

function startLiveMatch(io, room, match) {
  if (!room.fixtures.some((f) => f.id === match.id))
    room.fixtures.push({ ...match, played: false });
  const home = room.users.find((u) => u.id === match.homeId);
  const away = room.users.find((u) => u.id === match.awayId);
  if (!home || !away) {
    // Never fail silently into the endless “Preparing the next match” screen.
    room.currentMatch = null;
    room.lastNotice = {
      kind: "simulationError",
      text: `Could not start ${match.round || "the match"}: a team ID does not match any player in this room. Restart the room after updating the game files.`,
    };
    broadcast(io, room);
    return;
  }
  room.currentMatch = {
    ...match,
    live: false,
    toss: { winnerId: crypto.randomInt(2) === 0 ? match.homeId : match.awayId },
  };
  room.simulationPaused = false;
  room.liveTimeouts.forEach(clearTimeout);
  room.liveTimeouts = [];
  const { compact, legacy } = roomRecipients(io, room.code);
  compact?.emit("simulation:matchStart", {
    match: { id: match.id, type: match.type, round: match.round },
  });
  legacy?.emit("simulation:matchStart", {
    match: {
      id: match.id,
      type: match.type,
      round: match.round,
      home: publicUser(home, room.settings),
      away: publicUser(away, room.settings),
    },
  });
  openMatchToss(io, room);
}

function openMatchToss(io, room) {
  const match = room.currentMatch;
  match.toss.endsAt = Date.now() + TOSS_DECISION_MS;
  room.liveTimeouts.push(
    setTimeout(() => {
      if (
        room.currentMatch === match &&
        !room.simulationPaused &&
        !match.toss.decision
      )
        resolveMatchToss(
          io,
          room,
          crypto.randomInt(2) === 0 ? "bat" : "bowl",
          true,
        );
    }, TOSS_DECISION_MS),
  );
  broadcast(io, room, false);
}

function chooseMatchToss(io, room, userId, matchId, decision) {
  const match = room?.currentMatch;
  if (
    room?.simulationPaused ||
    !match?.toss ||
    match.id !== matchId ||
    match.toss.decision
  )
    return "This toss is no longer open.";
  if (match.toss.winnerId !== userId) return "Only the toss winner can choose.";
  if (Date.now() >= match.toss.endsAt) return "The toss timer has expired.";
  if (decision !== "bat" && decision !== "bowl")
    return "Choose to bat or bowl.";
  resolveMatchToss(io, room, decision, false);
}

function resolveMatchToss(io, room, decision, automatic) {
  const match = room.currentMatch;
  const { winnerId } = match.toss;
  const storedHome = room.users.find((u) => u.id === match.homeId);
  const storedAway = room.users.find((u) => u.id === match.awayId);
  // Cricket simulation routines use `userId`; room/lobby records use `id`.
  // Add the alias to simulation-only copies so event and winner IDs stay valid.
  const home = { ...storedHome, userId: storedHome.id };
  const away = { ...storedAway, userId: storedAway.id };
  const homeBatsFirst = (winnerId === home.userId) === (decision === "bat");
  const built = homeBatsFirst
    ? createLiveEvents(home, away)
    : createLiveEvents(away, home);
  built.result.ratingVersion = room.ratingVersion ?? 1;
  built.result.teamPlans = [home, away].map((team) => ({
    userId: team.userId,
    lineup: [...team.lineup],
    bowlerIds: [...(team.bowlerIds || [])],
    tactics: team.tactics,
    bowlingPlan: team.bowlingPlan,
    superOverPlan: team.superOverPlan,
  }));
  match.toss = { winnerId, decision, automatic };
  match.live = true;
  room.liveResult = built.result;
  room.liveEvents = built.events;
  room.liveEventIndex = 0;
  room.liveTimeouts.forEach(clearTimeout);
  room.liveTimeouts = [];
  broadcast(io, room, false);
  playNextEvent(io, room);
}

function playNextEvent(io, room) {
  if (
    !room.currentMatch ||
    !room.liveResult ||
    room.simulationPaused ||
    room.phase === "complete"
  )
    return;
  const event = room.liveEvents[room.liveEventIndex];
  if (!event) {
    finishLiveMatch(io, room);
    return;
  }
  room.liveEventIndex += 1;
  if (event.type === "inningsStart") {
    room.currentMatch.inningsIndex = event.inningsIndex;
    room.currentMatch.target = event.target;
    room.currentMatch.liveScore = {
      runs: 0,
      wickets: 0,
      balls: 0,
      overs: "0.0",
      inningsIndex: event.inningsIndex,
      battingTeamId: event.teamId,
      battingTeamName: event.teamName,
      target: event.target,
      superOver: Boolean(event.superOver),
      superOverRound: event.superOverRound,
      maxBalls: event.maxBalls ?? (event.superOver ? 6 : 120),
    };
    room.currentMatch.recentBalls = [];
    io.to(room.code).emit("simulation:inningsStart", event);
    broadcast(io, room, false);
    const timer = setTimeout(
      () => playNextEvent(io, room),
      event.inningsIndex === 0 ? 500 : 1350,
    );
    room.liveTimeouts.push(timer);
    return;
  }
  if (event.type === "inningsEnd") {
    if (room.currentMatch.liveScore)
      room.currentMatch.liveScore.inningsEnded = true;
    io.to(room.code).emit("simulation:inningsEnd", event);
    const timer = setTimeout(() => playNextEvent(io, room), 350);
    room.liveTimeouts.push(timer);
    return;
  }
  if (event.type === "superOverStart" || event.type === "superOverEnd") {
    io.to(room.code).emit(`simulation:${event.type}`, event);
    const timer = setTimeout(() => playNextEvent(io, room), 300);
    room.liveTimeouts.push(timer);
    return;
  }
  if (event.type === "ball") {
    room.currentMatch.inningsIndex = event.inningsIndex;
    room.currentMatch.target = event.target || room.currentMatch.target;
    room.currentMatch.liveScore = {
      runs: event.score,
      wickets: event.wickets,
      balls: event.balls,
      overs: event.overs,
      inningsIndex: event.inningsIndex,
      battingTeamId: event.battingTeamId,
      battingTeamName: event.battingTeamName,
      target: event.target || room.currentMatch.target,
      superOver: Boolean(event.superOver),
      superOverRound: event.superOverRound,
      maxBalls: event.maxBalls ?? (event.superOver ? 6 : 120),
      batter1: event.batter1,
      batter2: event.batter2,
      bowler: event.bowler,
      outcome: event.outcome,
      commentary: event.commentary,
      freeHit: event.freeHit,
      inningsEnded: false,
      completedOver: room.currentMatch.liveScore?.completedOver,
    };
    const overEnd = event.legal && event.balls % 6 === 0;
    if (overEnd) {
      const { completedOver: _previous, ...score } =
        room.currentMatch.liveScore;
      room.currentMatch.liveScore.completedOver = {
        ...score,
        score: score.runs,
        commentary: `End of over ${event.overs} · ${event.score}/${event.wickets}`,
      };
    }
    room.currentMatch.recentBalls = [
      ...(room.currentMatch.recentBalls || []).slice(-9),
      {
        key: event.key,
        outcome: event.outcome,
        runs: event.runs,
        wicket: event.wicket,
        extraType: event.extraType,
        overEnd,
      },
    ];
    if (room.liveEventIndex % 20 === 0) room.saveCheckpoint?.(room);
    const { v2, deltas, legacy } = roomRecipients(io, room.code);
    v2?.emit("simulation:ball", packBall(event));
    deltas?.emit("simulation:ball", packDelivery(event));
    if (legacy) legacy.emit("simulation:ball", event);
    if (event.wicket) {
      const timer = setTimeout(() => playNextEvent(io, room), 520);
      room.liveTimeouts.push(timer);
    } else {
      const speed = room.settings.ballIntervalMs;
      const timer = setTimeout(() => playNextEvent(io, room), speed);
      room.liveTimeouts.push(timer);
    }
    return;
  }
  playNextEvent(io, room);
}

function finishLeaguePhase(io, room) {
  room.currentMatch = null;
  room.standings = calculateStandings(room);

  // Rooms with fewer than four teams are useful for local testing, but cannot
  // run the standard four-team playoff bracket. In that case, finish on the
  // league table and declare its top team champion.
  if (room.users.length < 4) {
    room.phase = "complete";
    room.completedAt = Date.now();
    room.championId = room.standings[0]?.userId || null;
    const champion = room.users.find((u) => u.id === room.championId);
    room.lastNotice = {
      kind: "champion",
      winnerId: room.championId,
      text: champion
        ? `${champion.teamName} wins the league-only season!`
        : "The league-only season is complete.",
    };
    broadcast(io, room);
    if (champion) {
      io.to(room.code).emit("simulation:champion", {
        winnerId: champion.id,
        name: champion.teamName,
      });
    }
    return;
  }

  room.phase = "leagueComplete";
  room.lastNotice = {
    kind: "leagueComplete",
    text: "League phase complete. Playoffs are ready.",
  };
  broadcast(io, room);
}

function advanceAfterMatch(io, room, match) {
  room.currentMatch = null;
  if (room.phase === "league") {
    const remaining = room.fixtures.find(
      (f) => f.type === "league" && !f.played,
    );
    if (remaining) startLiveMatch(io, room, remaining);
    else finishLeaguePhase(io, room);
  } else if (room.phase === "playoffs") {
    advancePlayoffs(io, room, match);
  } else if (room.phase === "final") {
    room.phase = "complete";
    room.completedAt = Date.now();
    room.championId = match.winnerId;
    room.lastNotice = {
      kind: "champion",
      winnerId: match.winnerId,
      text: `${room.users.find((u) => u.id === match.winnerId)?.teamName || "Champion"} wins the IPL Auction League!`,
    };
    broadcast(io, room);
    io.to(room.code).emit("simulation:champion", {
      winnerId: room.championId,
      name: room.users.find((u) => u.id === room.championId)?.teamName,
    });
  }
}

function finishLiveMatch(io, room, delay = 1700) {
  if (!room.currentMatch || !room.liveResult) return;
  room.liveTimeouts.forEach(clearTimeout);
  room.liveTimeouts = [];
  const result = room.liveResult;
  const match = { ...room.currentMatch, ...result, played: true, live: false };
  delete match.liveScore;
  delete match.recentBalls;
  delete match.inningsIndex;
  delete match.target;
  updateStandingsAndStats(room, match);
  room.currentMatch = { ...match, live: false };
  room.lastNotice = {
    kind: "matchEnd",
    winnerId: result.winnerId,
    margin: result.margin,
    tied: result.tied,
  };
  const { compact, legacy } = roomRecipients(io, room.code);
  if (compact)
    compact.emit("simulation:matchEnd", publicMatchResult(match, true));
  if (legacy) legacy.emit("simulation:matchEnd", publicMatchResult(match));
  room.liveResult = null;
  room.liveEvents = [];
  room.liveEventIndex = 0;
  broadcast(io, room);
  const timer = setTimeout(() => advanceAfterMatch(io, room, match), delay);
  room.liveTimeouts.push(timer);
}

function resumeSimulation(io, room) {
  if (
    !room.simulationPaused ||
    !["league", "playoffs", "final"].includes(room.phase)
  )
    return false;
  room.simulationPaused = false;
  room.lastNotice = {
    kind: "resume",
    text: "The tournament simulation resumed.",
  };
  if (room.currentMatch?.toss && !room.currentMatch.toss.decision) {
    openMatchToss(io, room);
    return true;
  }
  broadcast(io, room);
  if (room.currentMatch && room.liveResult) playNextEvent(io, room);
  else if (room.currentMatch) advanceAfterMatch(io, room, room.currentMatch);
  else if (room.phase === "league") {
    const remaining = room.fixtures.find(
      (fixture) => fixture.type === "league" && !fixture.played,
    );
    if (remaining) startLiveMatch(io, room, remaining);
    else finishLeaguePhase(io, room);
  } else if (room.phase === "final") {
    const [homeId, awayId] = room.playoff.finalists || [];
    if (homeId && awayId) {
      startLiveMatch(io, room, {
        id: "final",
        type: "final",
        round: "Final",
        homeId,
        awayId,
        played: false,
      });
    } else {
      room.simulationPaused = true;
      broadcast(io, room);
      return false;
    }
  } else if (room.phase === "playoffs") {
    const round = room.playoff.round;
    const fixture =
      round === "Qualifier 1"
        ? {
            id: "playoff-q1",
            homeId: room.standings[0]?.userId,
            awayId: room.standings[1]?.userId,
          }
        : round === "Eliminator"
          ? {
              id: "playoff-eliminator",
              homeId: room.standings[2]?.userId,
              awayId: room.standings[3]?.userId,
            }
          : round === "Qualifier 2"
            ? {
                id: "playoff-q2",
                homeId: room.playoff.q1LoserId,
                awayId: room.playoff.eliminatorWinnerId,
              }
            : null;
    if (!fixture?.homeId || !fixture.awayId) {
      room.simulationPaused = true;
      broadcast(io, room);
      return false;
    }
    startLiveMatch(io, room, {
      ...fixture,
      type: "playoff",
      round,
      played: false,
    });
  }
  return true;
}

function advancePlayoffs(io, room, match) {
  const round = match.round || room.playoff.round;
  if (round === "Qualifier 1") {
    room.playoff.q1WinnerId = match.winnerId;
    room.playoff.q1LoserId =
      match.homeId === match.winnerId ? match.awayId : match.homeId;
    room.playoff.round = "Eliminator";
    const third = room.standings[2]?.userId;
    const fourth = room.standings[3]?.userId;
    startLiveMatch(io, room, {
      id: "playoff-eliminator",
      type: "playoff",
      round: "Eliminator",
      homeId: third,
      awayId: fourth,
      played: false,
    });
  } else if (round === "Eliminator") {
    room.playoff.eliminatorWinnerId = match.winnerId;
    room.playoff.round = "Qualifier 2";
    startLiveMatch(io, room, {
      id: "playoff-q2",
      type: "playoff",
      round: "Qualifier 2",
      homeId: room.playoff.q1LoserId,
      awayId: room.playoff.eliminatorWinnerId,
      played: false,
    });
  } else if (round === "Qualifier 2") {
    room.playoff.finalists = [room.playoff.q1WinnerId, match.winnerId];
    room.phase = "finalReady";
    room.playoff.round = "Finalists confirmed";
    room.currentMatch = null;
    room.lastNotice = {
      kind: "finalists",
      text: "The finalists are confirmed.",
    };
    broadcast(io, room);
  }
}

function startPlayoffs(io, room) {
  if (room.phase !== "leagueComplete")
    return { error: "Finish the league phase first." };
  if (room.standings.length < 4)
    return { error: "At least four teams are required for playoffs." };
  const top4 = room.standings.slice(0, 4);
  room.phase = "playoffs";
  room.playoff = {
    round: "Qualifier 1",
    q1WinnerId: null,
    q1LoserId: null,
    eliminatorWinnerId: null,
    finalists: [],
  };
  startLiveMatch(io, room, {
    id: "playoff-q1",
    type: "playoff",
    round: "Qualifier 1",
    homeId: top4[0].userId,
    awayId: top4[1].userId,
    played: false,
  });
  return { ok: true };
}

function privateState(room, user) {
  const lot = room.currentLot;
  const isRtmHolder = Boolean(
    lot?.rtmHolderUserId &&
    lot.rtmHolderUserId === user.id &&
    (room.previousSeason === undefined || room.verifySeatIdentity?.(user)),
  );
  return {
    autoSkip: Boolean(user.autoSkip),
    rtmPlayerId: lot?.player?.id || null,
    isRtmHolder,
    rtmIsOn: Boolean(isRtmHolder && lot.rtmOptInUserId === user.id),
    retention: privateRetention(room, user),
    ownSquadOvrs: room.settings.showRatings
      ? null
      : Object.fromEntries(
          (user.squad || []).map((player) => [
            player.id,
            Number(player.ovr) || 0,
          ]),
        ),
  };
}

function sendPrivate(socket, room, user, force = false) {
  const payload = privateState(room, user);
  if (supportsCompactRoom(socket)) {
    const encoded = JSON.stringify(payload);
    if (!force && socket.data.lastPrivateRoomState === encoded) return;
    socket.data.lastPrivateRoomState = encoded;
  }
  socket.emit("room:privateState", payload);
}

function sendSnapshot(socket, room, user) {
  const compact = supportsCompactRoom(socket);
  const version = room.publicVersion || 0;
  const snapshot = publicRoom(room, null, compact);
  if (compact) seedCompact(room, snapshot, version);
  socket.emit("room:update", { ...snapshot, version });
  if (user) sendPrivate(socket, room, user, true);
}

function synchronizeRoom(
  socket,
  room,
  user,
  previousVersion,
  snapshotRequired,
) {
  if (!snapshotRequired && replayRoom(socket, room, previousVersion)) {
    sendPrivate(socket, room, user, true);
    return "replay";
  }
  sendSnapshot(socket, room, user);
  return "snapshot";
}

function broadcastBid(io, room, rtmInvalidated) {
  broadcast(io, room, true, rtmInvalidated, true);
}

function broadcast(
  io,
  room,
  announce = true,
  syncPrivateState = announce,
  standingBid = false,
) {
  if (
    room.phase === "complete" &&
    room.settings.recordSeason &&
    !room.archivedSeasonId
  )
    room.recordCompletedSeason?.();
  const previousVersion = room.publicVersion || 0;
  const nextVersion = previousVersion + 1;
  room.publicVersion = nextVersion;
  if (room.saveCheckpoint) {
    const write = room.saveCheckpoint(room, standingBid);
    if (room.checkpointWrite !== write) {
      room.checkpointWrite = write;
      Promise.resolve(write).then((saved) => {
        if (room.destroyed || Boolean(room.checkpointWarning) === !saved)
          return;
        room.checkpointWarning = !saved;
        if (!saved)
          io.to(room.code).emit("app:error", {
            message:
              "The local checkpoint could not be saved. Play can continue, but restart recovery may be incomplete.",
          });
      });
    }
  }
  const recipients = roomRecipients(io, room.code);
  const { compact, legacy } = recipients;
  if (compact) {
    let patch =
      standingBid &&
      compactBidPatch(room, publicBid(room), previousVersion, nextVersion);
    let snapshot;
    if (!patch) {
      snapshot = publicRoom(room, null, true);
      patch = compactPatch(room, snapshot, previousVersion, nextVersion);
    }
    if (patch) emitPatch(recipients, patch, room);
    else compact.emit("room:update", { ...snapshot, version: nextVersion });
  }
  if (legacy) {
    const snapshot = publicRoom(room, null);
    const previousFields = room.publicFieldVersions;
    const fields = {};
    const changes = {};
    for (const [key, value] of Object.entries(snapshot)) {
      fields[key] = JSON.stringify(value);
      if (!previousFields || fields[key] !== previousFields[key])
        changes[key] = value;
    }
    room.publicFieldVersions = fields;
    if (!previousFields)
      legacy.emit("room:update", { ...snapshot, version: nextVersion });
    else
      legacy.emit("room:patch", {
        previousVersion,
        version: nextVersion,
        changes,
      });
  } else room.publicFieldVersions = null;

  if (syncPrivateState) {
    for (const user of room.users) {
      if (!user.socketId) continue;
      const socket = io.sockets?.sockets?.get(user.socketId);
      if (socket) sendPrivate(socket, room, user);
      else if (!io.sockets?.adapter)
        io.to(user.socketId).emit(
          "room:privateState",
          privateState(room, user),
        );
    }
  }

  if (
    announce &&
    room.lastNotice &&
    (room.lastNotice.kind !== "seasonRecorded" || visibleArchivedSeasonId(room))
  ) {
    // The compact client already shows the price and leading bidder.
    // Retain exceptional notices and the original legacy event stream.
    if (
      room.lastNotice.kind === "bid" &&
      !(
        standingBid &&
        syncPrivateState &&
        room.settings.rtmPublicStatus !== false
      )
    )
      legacy?.emit("room:notice", room.lastNotice);
    else io.to(room.code).emit("room:notice", room.lastNotice);
  }
}

function hostCheck(room, userId) {
  return room.hostId === userId;
}

module.exports = {
  FRANCHISES,
  DEFAULT_SETTINGS,
  MAX_SQUAD,
  MAX_OVERSEAS,
  MAX_LEGENDS_AUCTION,
  MAX_LEGENDS_XI,
  MAX_LEGENDS,
  DEFAULT_TACTICS,
  calculateTeamRatings,
  findBestLegalXI,
  createRoom,
  addUser,
  assignUser,
  cleanupTimers,
  publicRoom,
  publicUser,
  basePriceIncrement,
  calculateBidAmount,
  getLeaders,
  calculateStandings,
  makePlayerSquadView,
  startAuction,
  openNextLot,
  applyAutoSkips,
  settleUncontestedLot,
  skipCurrentPlayer,
  settleLot,
  broadcast,
  broadcastBid,
  sendSnapshot,
  synchronizeRoom,
  hostCheck,
  createLiveEvents,
  startLiveMatch,
  chooseMatchToss,
  finishLiveMatch,
  resumeSimulation,
  startPlayoffs,
  finishLeaguePhase,
  updateStandingsAndStats,
  safeInt,
  AVAILABLE_BID_MULTIPLIERS,
  getLegendAuctionLimit,
  canUserAcquirePlayer,
  roomRtmUsesRemaining,
  hasRtmRight,
  setRetention,
  resetRetentionReadiness,
  updatePreviousSeason,
  refreshCurrentLotRtmHolder,
  hasEligibleNextBidder,
  canRtmHolderStillChangeDecision,
  shouldFastSettleLot,
};
