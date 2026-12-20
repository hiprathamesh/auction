import { useEffect, useState } from "react";
import { TeamLogo } from "../components/Brand";
import { AuctionTimer } from "../components/AuctionTimer";
import { playerPath, playerStrengths } from "../lib/format";
import rules from "../../shared/rules.json";

const squadRoles = [
  ["Batter", "Batters", "bat"],
  ["Wicketkeeper", "Wicketkeepers", "wk"],
  ["All-rounder", "All-rounders", "ar"],
  ["Bowler", "Bowlers", "bowl"],
];
const roleStyles = Object.fromEntries(
  squadRoles.map(([role, , style]) => [role, style]),
);

function RailPlayer({ player, role, price, next, positions, ratings }) {
  return (
    <li className={`auction-rail-player${next ? " is-next" : ""}`}>
      <span
        className="auction-rail-role"
        data-role={roleStyles[player.role]}
        title={player.role}
      >
        {role}
      </span>
      <div className="auction-rail-name">
        <strong>{player.name}</strong>
        <span className="auction-rail-meta">
          {player.overseas ? "Overseas" : "Indian"}
          {player.legend && <span className="auction-rail-legend">Legend</span>}
          {positions && <span>Bat {positions}</span>}
        </span>
      </div>
      <div className="auction-rail-value">
        {next && <span>Up next</span>}
        <strong>{price}</strong>
      </div>
      {ratings && (
        <dl className="auction-rail-ratings">
          {ratings.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value ?? "—"}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}

function AuctionSquad({
  players,
  money,
  roleShort,
  compare,
  empty,
  overall,
  positions,
}) {
  if (!players.length) return <p className="auction-rail-empty">{empty}</p>;
  return (
    <div className="auction-rail-squad">
      {squadRoles.map(([role, label]) => {
        const group = players
          .filter((player) => player.role === role)
          .sort(compare);
        if (!group.length) return null;
        return (
          <div className="auction-rail-group" key={role}>
            <h4>
              {label} <span>{group.length}</span>
            </h4>
            <ul className="auction-rail-list">
              {group.map((player) => (
                <RailPlayer
                  key={player.id}
                  player={player}
                  role={roleShort[role]}
                  price={
                    player.retained ? "Retained" : money(player.purchasePrice)
                  }
                  positions={positions?.(player)}
                  ratings={[
                    ["OVR", player.ovr ?? overall?.[player.id]],
                    ["BAT", player.batting],
                    ["BOWL", player.bowling],
                    ["FIELD", player.fielding],
                  ]}
                />
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

function PlayerPortrait({ player }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <>
      {player.photo && (
        <img
          className={`player-portrait-img${loaded ? " is-loaded" : ""}`}
          src={player.photo}
          alt={`Portrait of ${player.name}`}
          decoding="async"
          fetchpriority="high"
          onLoad={() => setLoaded(true)}
          onError={() => setLoaded(false)}
        />
      )}
      {!loaded && (
        <span className="player-avatar-fallback" aria-hidden="true">
          {player.name
            .split(" ")
            .map((part) => part[0])
            .slice(0, 2)
            .join("")
            .toUpperCase()}
        </span>
      )}
    </>
  );
}

export function AuctionScreen(props) {
  const {
    room,
    me,
    money,
    myOverseas,
    myKeepers,
    myLegendCount,
    legendLimitLabel,
    sortPlayer,
    roleShort,
    preferredPositions,
    formatPreferredPositions,
    ownSquadOvrs,
    currentLot,
    isMyBid,
    canBidAt,
    placeBid,
    bidFeedback,
    isMyOut,
    legendLimitReached,
    nextBid,
    bidPriceFor,
    configuredMultipliers,
    canMarkOut,
    autoSkip,
    isMyRtmArmed,
    emitAction,
    rtmIsOnForMe,
    isMyRtmHolder,
    appOnline,
    canArmRtm,
    myRtmRemaining,
    rtmHolder,
    notice,
    expandedBidderId,
    meId,
    setExpandedBidderId,
    isHost,
    kickUser,
    hostAction,
  } = props;
  useEffect(() => {
    if (!room.nextPortrait) return;
    const next = new Image();
    next.fetchPriority = "low";
    next.src = room.nextPortrait;
  }, [room.nextPortrait]);
  const profileHref = currentLot ? playerPath(currentLot.player.id) : null;
  const leadingTeam = room.users.find(
    (user) => user.id === currentLot?.currentBidderId,
  );
  const strengths =
    room.settings.showRatings && currentLot
      ? playerStrengths(currentLot.player)
      : [];
  const xiSpots = Math.max(0, 11 - (me?.squadCount || 0));
  const bowlingSpots = Math.max(
    0,
    5 - (me?.squad || []).filter((player) => player.bowling >= 60).length,
  );
  const squadNeeds = [
    xiSpots > 0 && `${xiSpots} to reach XI`,
    !myKeepers && "Keeper needed",
    bowlingSpots > 0 &&
      `${bowlingSpots} bowling option${bowlingSpots === 1 ? "" : "s"} to review`,
  ].filter(Boolean);
  const profileLabel = currentLot
    ? `View ${currentLot.player.name}'s profile`
    : "";
  return (
    <main className="wrap page-content auction-page">
      <div className="auction-toolbar">
        <div>
          <h2>Auction floor</h2>
        </div>
        <div className="auction-progress">
          <span>LOT {String(room.auctionLotsDone + 1).padStart(3, "0")}</span>
          <div className="progress-track">
            <i
              style={{
                width: `${Math.min(100, ((room.auctionLotsDone || 0) / Math.max(room.totalLots || 1, 1)) * 100)}%`,
              }}
            />
          </div>
          <span>
            {room.auctionLotsDone} / {room.totalLots}
          </span>
        </div>
      </div>
      <div className="auction-layout">
        <aside className="glass-card auction-myteam">
          <div className="myteam-heading">
            <TeamLogo
              teamKey={me?.teamShort}
              short={me?.teamShort}
              className="team-badge"
              title={me?.teamName}
            />
            <div>
              <span className="section-kicker">YOUR FRANCHISE</span>
              <h3>{me?.teamName}</h3>
              <p>Managed by {me?.name}</p>
            </div>
          </div>
          <div className="purse-display">
            <span>REMAINING PURSE</span>
            <strong>{money(me?.purse)}</strong>
            <div className="purse-bar">
              <i
                style={{
                  width: `${Math.max(0, Math.min(100, ((me?.purse || 0) / room.settings.startingPurse) * 100))}%`,
                }}
              />
            </div>
            <div className="purse-caption">
              <span>
                Spent {money(room.settings.startingPurse - (me?.purse || 0))}
              </span>
              <span>{me?.squadCount || 0} / 25 players</span>
            </div>
          </div>
          <div className="squad-mini-meta">
            <div>
              <strong>{me?.squadCount || 0}</strong>
              <span>SQUAD</span>
            </div>
            <div>
              <strong>{myOverseas}/8</strong>
              <span>OVERSEAS</span>
            </div>
            <div>
              <strong>{myKeepers}</strong>
              <span>KEEPERS</span>
            </div>
            <div>
              <strong>
                {myLegendCount}/{legendLimitLabel}
              </strong>
              <span>LEGENDS</span>
            </div>
          </div>
          {squadNeeds.length > 0 && (
            <p className="squad-needs">{squadNeeds.join(" · ")}</p>
          )}

          {!!room.upcomingLots?.length && (
            <details className="upcoming-auction auction-rail-panel">
              <summary className="arena-disclosure auction-rail-heading">
                <span>Next lots</span>
                <span className="auction-rail-count">
                  {room.upcomingLots.length}
                </span>
              </summary>
              <p className="auction-rail-caption">Base prices</p>
              <ol className="auction-rail-list">
                {room.upcomingLots.map((player, index) => (
                  <RailPlayer
                    key={player.id}
                    player={player}
                    role={roleShort[player.role]}
                    price={money(player.basePrice)}
                    next={index === 0}
                  />
                ))}
              </ol>
            </details>
          )}
          <section
            className="auction-rail-panel"
            aria-labelledby="auction-signings"
          >
            <h3 className="auction-rail-heading" id="auction-signings">
              Your signings{" "}
              <span className="auction-rail-count">
                {me?.squadCount || 0}/25
              </span>
            </h3>
            <AuctionSquad
              players={me?.squad || []}
              roleShort={roleShort}
              money={money}
              compare={(a, b) => sortPlayer(a, b, room.settings.showRatings)}
              empty="Players you buy or retain appear here."
              overall={ownSquadOvrs}
              positions={(player) => {
                const preferred = preferredPositions(player);
                return preferred.length
                  ? formatPreferredPositions(preferred)
                  : "";
              }}
            />
          </section>
        </aside>
        <section className="auction-center">
          <div className="current-set-label">
            <span className="set-icon">◇</span>
            <span>{currentLot?.set || room.currentSet}</span>
            <span className="set-sub">AUCTION SET</span>
          </div>
          {currentLot ? (
            <div className="glass-card player-auction-card">
              <div className="lot-meta">
                <span>PLAYER ON THE BLOCK</span>
                <span>#{String(currentLot.lotNumber).padStart(3, "0")}</span>
              </div>
              <div
                className="auction-player-feature"
                style={{
                  "--player-accent": currentLot.player.legend
                    ? "#cba4ff"
                    : leadingTeam?.teamColor || me?.teamColor,
                }}
              >
                <a
                  className="player-avatar-large"
                  href={profileHref}
                  aria-label={profileLabel}
                >
                  <PlayerPortrait
                    key={currentLot.player.id}
                    player={currentLot.player}
                  />
                  <i>
                    {currentLot.player.legend
                      ? "LEGEND"
                      : currentLot.player.nationality.toUpperCase()}
                  </i>
                </a>
                <div className="auction-player-details">
                  <h2 className="auction-player-name">
                    <a href={profileHref}>{currentLot.player.name}</a>
                  </h2>
                  <div className="player-tags">
                    <span>{currentLot.player.role}</span>
                    <span>
                      {currentLot.player.overseas ? "OVERSEAS" : "INDIAN"}
                    </span>
                    {currentLot.player.legend && (
                      <span className="legend-tag">IPL LEGEND</span>
                    )}
                    {preferredPositions(currentLot.player).length > 0 && (
                      <span className="preferred-position-tag">
                        PREFERRED BAT:{" "}
                        {formatPreferredPositions(
                          preferredPositions(currentLot.player),
                        )}
                      </span>
                    )}
                    <a
                      className="auction-profile-link"
                      href={profileHref}
                      aria-label={profileLabel}
                      title={profileLabel}
                    />
                  </div>
                  {room.settings.showRatings && (
                    <div className="ratings-strip">
                      <div className="ovr-rating">
                        <span>OVR</span>
                        <strong>{currentLot.player.ovr}</strong>
                      </div>
                      <div>
                        <span>BATTING</span>
                        <strong>{currentLot.player.batting}</strong>
                      </div>
                      <div>
                        <span>BOWLING</span>
                        <strong>{currentLot.player.bowling}</strong>
                      </div>
                      <div>
                        <span>FIELDING</span>
                        <strong>{currentLot.player.fielding}</strong>
                      </div>
                    </div>
                  )}
                  {strengths.length > 0 && (
                    <p className="auction-player-strengths">
                      {strengths.join(" · ")}
                    </p>
                  )}
                  <div className="base-price-line">
                    <span>BASE PRICE</span>
                    <strong>{money(currentLot.basePrice)}</strong>
                  </div>
                </div>
              </div>
              <div
                className="bid-console"
                style={{ "--bid-accent": leadingTeam?.teamColor }}
              >
                <p className="bid-console-player" aria-hidden="true">
                  {currentLot.player.name}
                </p>
                <AuctionTimer
                  lot={currentLot}
                  paused={room.auctionPaused}
                  bidSeconds={room.settings.bidSeconds}
                  leader={leadingTeam}
                />
                <button
                  className={`button bid-button ${isMyBid ? "leading" : ""}`}
                  disabled={!canBidAt(1)}
                  onClick={() => placeBid(1)}
                >
                  {bidFeedback?.kind === "pending" ? (
                    "BID PENDING…"
                  ) : !appOnline ? (
                    "RECONNECTING…"
                  ) : isMyOut ? (
                    "OUT FOR THIS PLAYER"
                  ) : isMyBid ? (
                    "YOU ARE THE HIGHEST BIDDER"
                  ) : legendLimitReached ? (
                    "LEGEND LIMIT REACHED"
                  ) : room.auctionPaused ? (
                    "BIDDING PAUSED"
                  ) : !canBidAt(1) ? (
                    me?.purse < nextBid(currentLot) ? (
                      "PURSE TOO LOW"
                    ) : (
                      "BID UNAVAILABLE"
                    )
                  ) : (
                    <>
                      BID {money(bidPriceFor(1))}
                      <span>↗</span>
                    </>
                  )}
                </button>
                {bidFeedback && (
                  <p
                    className="bid-feedback"
                    role="status"
                    data-kind={bidFeedback.kind}
                  >
                    {bidFeedback.message}
                  </p>
                )}
                {configuredMultipliers.length > 0 && (
                  <div
                    className="bid-multipliers"
                    role="group"
                    aria-label="Bid multipliers"
                  >
                    {configuredMultipliers.map((n) => (
                      <button
                        key={n}
                        type="button"
                        className="button bid-multiplier-button"
                        disabled={!canBidAt(n)}
                        onClick={() => placeBid(n)}
                        title={
                          currentLot.currentBidderId
                            ? `Bid ${n} increments: ${money(bidPriceFor(n))}`
                            : `Opening bid: ${money(bidPriceFor(n))} (base plus ${n - 1} increments)`
                        }
                        aria-label={
                          currentLot.currentBidderId
                            ? `Bid ${n} increments: ${money(bidPriceFor(n))}`
                            : `Opening bid: ${money(bidPriceFor(n))} (base plus ${n - 1} increments)`
                        }
                      >
                        ×{n}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button
                className={`button out-button ${isMyOut ? "marked-out" : ""}`}
                disabled={!canMarkOut}
                title={
                  isMyOut
                    ? "You are already out for this player."
                    : isMyRtmArmed
                      ? "Your RTM is ON. Turn it OFF before opting out."
                      : isMyBid
                        ? "Highest bidder cannot opt out."
                        : room.auctionPaused
                          ? "Resume the auction to opt out."
                          : "Stop bidding for this player."
                }
                onClick={() =>
                  emitAction("auction:out", { lotId: currentLot.id })
                }
              >
                {isMyOut ? "YOU’RE OUT" : "I’M OUT"}
              </button>
              {room.settings.rtmEnabled && currentLot.rtmHolderUserId && (
                <div className={`rtm-panel ${rtmIsOnForMe ? "armed" : ""}`}>
                  {isMyRtmHolder ? (
                    <>
                      <button
                        type="button"
                        className={`rtm-toggle ${rtmIsOnForMe ? "active" : ""}`}
                        disabled={!appOnline || (!rtmIsOnForMe && !canArmRtm)}
                        aria-pressed={Boolean(rtmIsOnForMe)}
                        onClick={() =>
                          emitAction("auction:rtmToggle", {
                            lotId: currentLot.id,
                            enabled: !rtmIsOnForMe,
                          })
                        }
                      >
                        <span>
                          <strong>RIGHT TO MATCH</strong>
                          <small>
                            {rtmIsOnForMe
                              ? "Armed: match the final winning bid"
                              : isMyOut
                                ? "You are OUT for this player"
                                : "Secure this player at the final winning price"}
                          </small>
                        </span>
                        <i>{rtmIsOnForMe ? "ON" : "OFF"}</i>
                      </button>
                      <div className="rtm-footnote">
                        {myRtmRemaining} RTM{" "}
                        {myRtmRemaining === 1 ? "use" : "uses"} remaining ·
                        Toggle can be changed until this lot closes.
                        {isMyOut
                          ? " You have opted out and cannot activate RTM for this player."
                          : !canArmRtm && !rtmIsOnForMe
                            ? " Your purse or squad limits currently prevent matching this bid."
                            : ""}
                      </div>
                    </>
                  ) : (
                    <div className="rtm-public-status">
                      <strong>
                        {room.settings.rtmPublicStatus === false
                          ? `RTM OPTION · ${rtmHolder?.name || ""}`
                          : rtmIsOnForMe
                            ? `RTM ARMED · ${rtmHolder?.name || rtmHolder?.teamShort}`
                            : `RTM AVAILABLE · ${rtmHolder?.name || ""}`}
                      </strong>
                      <small>
                        {room.settings.rtmPublicStatus === false
                          ? `${rtmHolder?.name} holds the option. Activation is hidden until the lot closes.`
                          : rtmIsOnForMe
                            ? `${rtmHolder?.name} can match the final bid.`
                            : `${rtmHolder?.name} has the option to match the final bid.`}
                      </small>
                    </div>
                  )}
                </div>
              )}
              <div className="bid-hint">
                {isHost && (
                  <button
                    type="button"
                    className="bid-hint-action"
                    disabled={!appOnline}
                    onClick={() =>
                      hostAction("host:skipPlayer", { lotId: currentLot.id })
                    }
                  >
                    Skip this player
                  </button>
                )}
                <span className="bid-hint-copy">
                  {room.auctionPaused
                    ? "Bidding is paused by the host."
                    : isMyOut
                      ? "You are OUT for this player."
                      : isMyRtmArmed
                        ? "Turn off Right to Match to opt out of this lot."
                        : isMyBid
                          ? "You cannot opt out while you are the highest bidder."
                          : currentLot.currentBidderId
                            ? "Every new bid resets the timer."
                            : "The player goes unsold when everyone opts out or the timer ends."}
                </span>
                <button
                  type="button"
                  className="bid-hint-action"
                  disabled={!appOnline}
                  aria-pressed={autoSkip}
                  onClick={() => emitAction("auction:autoSkip", !autoSkip)}
                >
                  Auto Skip {autoSkip ? "ON" : "OFF"}
                </button>
              </div>
            </div>
          ) : (
            <div className="glass-card player-auction-card">
              <div className="loading-ring" />
              <h3>Preparing next player…</h3>
              {bidFeedback && (
                <p className="bid-feedback" role="status">
                  {bidFeedback.message}
                </p>
              )}
            </div>
          )}
          {notice && (
            <div className="notice-line">
              <span>◆</span>
              {notice}
            </div>
          )}
        </section>
        <aside className="auction-right-rail">
          <section
            className="glass-card bids-panel"
            aria-labelledby="auction-bidders"
          >
            <div className="panel-header">
              <h3 id="auction-bidders">Teams bidding</h3>
              <span className="auction-rail-count">
                {room.users.length} teams
              </span>
            </div>
            {room.users.map((u) => {
              const expanded = expandedBidderId === u.id && u.id !== meId;
              const isSelf = u.id === meId;
              const state = !u.connected
                ? "idle"
                : u.id === currentLot?.currentBidderId
                  ? "leading"
                  : currentLot?.outUserIds?.includes(u.id)
                    ? "out"
                    : currentLot
                      ? "in"
                      : "idle";
              const status = !u.connected
                ? "Offline"
                : { leading: "Leading", out: "Out", in: "In", idle: "Waiting" }[
                    state
                  ];
              return (
                <div className="bidder-entry" key={u.id}>
                  <div
                    className={`bidder-row ${u.id === currentLot?.currentBidderId ? "top-bidder" : ""}`}
                    style={{ "--team-color": u.teamColor }}
                  >
                    <button
                      type="button"
                      className={`bidder-row-main ${u.id === meId ? "self" : ""}`}
                      disabled={u.id === meId}
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedBidderId(expanded ? null : u.id)
                      }
                      title={
                        u.id === meId
                          ? "Your squad is shown on the left."
                          : `${expanded ? "Hide" : "View"} ${u.name}'s squad`
                      }
                    >
                      <TeamLogo
                        teamKey={u.teamShort}
                        short={u.teamShort}
                        className="bidder-crest"
                        title={u.teamName}
                      />
                      <div>
                        <div className="bidder-name-line">
                          <strong>{u.name}</strong>
                          {isSelf && <span className="bidder-you">You</span>}
                        </div>
                        <span className="bidder-franchise">{u.teamName}</span>
                      </div>
                      <div className="bidder-bid-meta">
                        <b aria-label={`Remaining purse ${money(u.purse)}`}>
                          {money(u.purse)}
                        </b>
                        <span className={`bidder-state-chip ${state}`}>
                          {status}
                        </span>
                      </div>
                      {u.id !== meId && (
                        <span
                          className={`bidder-expand-chevron ${expanded ? "expanded" : ""}`}
                        >
                          ⌄
                        </span>
                      )}
                      <span className="bidder-squad-count">
                        {u.squadCount}/25 players · {u.overseasCount}/8 overseas
                        · {u.legendCount || 0}/{legendLimitLabel} legends
                      </span>
                    </button>
                    {isHost && u.id !== meId && (
                      <button
                        type="button"
                        className="kick-user-button"
                        title={`Remove ${u.name}`}
                        aria-label={`Remove ${u.name} from room`}
                        onClick={() => kickUser(u)}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    )}
                  </div>
                  {expanded && (
                    <section
                      className="bidder-squad-preview"
                      style={{ "--squad-accent": u.teamColor }}
                      aria-label={u.teamName + " squad"}
                    >
                      <h4 className="auction-rail-heading">
                        {u.teamName}
                        <span className="auction-rail-count">
                          {u.squadCount}/25
                        </span>
                      </h4>
                      <div className="auction-squad-summary">
                        <span>{u.overseasCount}/8 overseas</span>
                        <span>{u.legendCount || 0} legends</span>
                      </div>
                      <AuctionSquad
                        players={u.squad}
                        roleShort={roleShort}
                        money={money}
                        compare={(a, b) => a.name.localeCompare(b.name)}
                        empty="No players in this squad yet."
                      />
                    </section>
                  )}
                </div>
              );
            })}
          </section>
          <section
            className="glass-card recent-panel"
            aria-labelledby="auction-recent"
          >
            <div className="panel-header">
              <h3 id="auction-recent">Recent lots</h3>
              <span className="auction-rail-count">
                {room.soldCount ?? room.sold.length} sold
              </span>
            </div>
            {room.lotHistory.length ? (
              <ol className="recent-lot-list">
                {room.lotHistory
                  .slice(-5)
                  .reverse()
                  .map((lot) => {
                    const team = rules.franchises.find(
                      (franchise) => franchise.name === lot.teamName,
                    );
                    const unsold = lot.result === "UNSOLD";
                    return (
                      <li
                        className={`recent-lot${unsold ? " is-unsold" : ""}`}
                        key={`${lot.lotNumber}-${lot.playerId}`}
                        style={{ "--lot-accent": team?.color }}
                      >
                        {team ? (
                          <TeamLogo
                            teamKey={team.short}
                            short={team.short}
                            className="recent-lot-crest"
                            title={team.name}
                          />
                        ) : (
                          <span className="recent-lot-number">
                            #{lot.lotNumber}
                          </span>
                        )}
                        <div className="recent-lot-player">
                          <strong>{lot.playerName}</strong>
                          <span>{lot.teamName || lot.set}</span>
                        </div>
                        <div className="recent-lot-result">
                          <b>{unsold ? "Unsold" : money(lot.price)}</b>
                          {!unsold && (
                            <span>
                              {lot.result === "RTM" ? "RTM" : lot.set}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
              </ol>
            ) : (
              <p className="auction-rail-empty">Completed lots appear here.</p>
            )}
          </section>
          {isHost && (
            <div className="host-actions glass-card">
              <span className="section-kicker">HOST TOOLS</span>
              <div className="host-action-buttons">
                {room.auctionPaused ? (
                  <button
                    className="button small secondary"
                    onClick={() => hostAction("host:resumeAuction")}
                  >
                    ▶ Resume
                  </button>
                ) : (
                  <button
                    className="button small secondary"
                    onClick={() => hostAction("host:pauseAuction")}
                  >
                    Ⅱ Pause
                  </button>
                )}
                <button
                  className="button small danger"
                  onClick={() => {
                    if (
                      window.confirm(
                        "End the auction now? The current high bid will be sold.",
                      )
                    )
                      hostAction("host:endAuction");
                  }}
                >
                  ■ End auction
                </button>
              </div>
              <p>You can stop now, or resume later from the squad review.</p>
            </div>
          )}
        </aside>
      </div>
    </main>
  );
}
