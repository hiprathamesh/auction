import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { clockOffset, subscribeClock } from "../lib/auctionClock";
import { money } from "../lib/format";

export function AuctionTimer({ lot, paused, bidSeconds }) {
  const [seconds, setSeconds] = useState(0);
  const track = useRef(null);
  const offset = useSyncExternalStore(subscribeClock, clockOffset);
  useLayoutEffect(() => {
    const duration = bidSeconds * 1000;
    const remaining = Math.max(
      0,
      Math.min(
        duration,
        !paused && lot.endsAt && offset !== null
          ? lot.endsAt - offset - performance.now()
          : lot.timerRemainingMs || 0,
      ),
    );
    const deadline = performance.now() + remaining;
    let timeout;
    const update = () => {
      const left = paused
        ? remaining
        : Math.max(0, deadline - performance.now());
      const whole = Math.ceil(left / 1000);
      setSeconds(whole);
      if (!paused && whole > 0)
        timeout = window.setTimeout(
          update,
          Math.ceil(left - (whole - 1) * 1000),
        );
    };
    update();
    const start = "scaleX(" + remaining / duration + ")";
    track.current.style.transform = start;
    const animation =
      !paused &&
      track.current.animate?.(
        [{ transform: start }, { transform: "scaleX(0)" }],
        { duration: remaining, fill: "forwards" },
      );
    return () => {
      window.clearTimeout(timeout);
      if (animation) animation.cancel();
    };
  }, [lot.id, lot.endsAt, lot.timerRemainingMs, paused, bidSeconds, offset]);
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
          <small>
            {lot.currentBidderName && `by ${lot.currentBidderName}`}
          </small>
        </div>
        <div className={`timer-orb ${paused ? "paused" : ""}`}>
          <strong>{paused ? "Ⅱ" : seconds}</strong>
          <span>{paused ? "PAUSED" : "SECONDS"}</span>
        </div>
      </div>
      <div className="bid-timer-track">
        <i ref={track} />
      </div>
    </>
  );
}
