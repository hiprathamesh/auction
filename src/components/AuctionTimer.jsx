import { useEffect, useState } from "react";
import { money } from "../lib/format";
import { TeamLogo } from "./Brand";

export function AuctionTimer({ lot, paused, bidSeconds, leader }) {
  const [remaining, setRemaining] = useState(lot.timerRemainingMs || 0);
  useEffect(() => {
    const initial = Math.max(0, lot.timerRemainingMs || 0);
    const started = performance.now();
    const update = () =>
      setRemaining(
        Math.max(0, initial - (paused ? 0 : performance.now() - started)),
      );
    update();
    if (paused) return undefined;
    const timer = window.setInterval(update, 200);
    return () => window.clearInterval(timer);
  }, [lot.id, lot.endsAt, lot.timerRemainingMs, paused]);
  return (
    <>
      <div className="bid-price-line">
        <div>
          <span>
            {lot.currentBidderId ? "CURRENT BID" : "FIRST BID AT BASE PRICE"}
          </span>
          <strong>
            {money(lot.currentBidderId ? lot.currentBid : lot.basePrice)}
          </strong>
          {lot.currentBidderName && (
            <small className="bid-leader">
              {leader && (
                <TeamLogo
                  teamKey={leader.teamShort}
                  short={leader.teamShort}
                  className="bid-leader-crest"
                  title={leader.teamName}
                />
              )}
              {leader
                ? `${leader.teamShort} · ${lot.currentBidderName}`
                : lot.currentBidderName}
            </small>
          )}
        </div>
        <div className={`timer-orb ${paused ? "paused" : ""}`}>
          <strong>{paused ? "Ⅱ" : Math.ceil(remaining / 1000)}</strong>
          <span>{paused ? "PAUSED" : "SECONDS"}</span>
        </div>
      </div>
      <div className="bid-timer-track">
        <i
          style={{
            width: `${Math.max(0, Math.min(100, (remaining / (bidSeconds * 1000)) * 100))}%`,
          }}
        />
      </div>
    </>
  );
}
