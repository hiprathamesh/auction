import { useCallback, useEffect, useRef, useState } from "react";
import { socket } from "../socket";
import { money } from "./format";

const staleView = new Set([
  "BIDDING_CLOSED",
  "STALE_LOT",
  "STALE_PRICE",
  "LOT_CLOSED",
  "ROOM_SEAT_INVALID",
]);

export function useAuctionBid({
  code,
  userId,
  online,
  connectionId,
  syncRoom,
}) {
  const pending = useRef(null);
  const [feedback, setFeedback] = useState(null);

  const finish = useCallback(
    (intent, receipt) => {
      if (pending.current !== intent) return;
      pending.current = null;
      const message = receipt?.ok
        ? `Bid of ${money(receipt.amount)} accepted for ${intent.player}.`
        : receipt?.message ||
          `Couldn’t confirm your bid for ${intent.player}. Check the current bid before trying again.`;
      setFeedback({ kind: receipt?.ok ? "accepted" : "notice", message });
      if (!receipt || staleView.has(receipt.code)) syncRoom.current(true);
    },
    [syncRoom],
  );

  const checkReceipt = useCallback(
    async (intent) => {
      if (intent.checking || !socket.connected) return;
      intent.checking = true;
      const socketId = socket.id;
      try {
        const result = await socket
          .timeout(2500)
          .emitWithAck("auction:bidStatus", {
            actionId: intent.actionId,
          });
        if (result?.ok) finish(intent, result.receipt);
        else if (socket.id === socketId) finish(intent, null);
      } catch {
        if (socket.id === socketId) finish(intent, null);
      } finally {
        intent.checking = false;
      }
    },
    [finish],
  );

  useEffect(() => {
    const intent = pending.current;
    if (!intent || !online || !userId) return;
    if (intent.code !== code || intent.userId !== userId) {
      pending.current = null;
      setFeedback(null);
    } else if (intent.socketId !== connectionId) {
      checkReceipt(intent);
    }
  }, [code, userId, online, connectionId, checkReceipt]);

  useEffect(() => {
    if (!feedback || feedback.kind === "pending") return;
    const timer = window.setTimeout(() => setFeedback(null), 6500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const sendBid = async (lot, multiplier, expectedBid) => {
    if (!online || !socket.connected || pending.current) return;
    const actionId =
      globalThis.crypto?.randomUUID?.() ||
      `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const intent = {
      actionId,
      code,
      userId,
      socketId: socket.id,
      player: lot.player.name,
    };
    pending.current = intent;
    setFeedback({
      kind: "pending",
      message: `Sending bid of ${money(expectedBid)}…`,
    });
    const payload = { actionId, lotId: lot.id, multiplier, expectedBid };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (socket.id !== intent.socketId || pending.current !== intent) return;
      try {
        const receipt = await socket
          .timeout(1800)
          .emitWithAck("auction:bid", payload);
        return finish(intent, receipt);
      } catch {
        // Retry only the original lot, price, and action ID on this connection.
        // After a disconnect, the new connection checks for a receipt instead.
      }
    }
    if (socket.id === intent.socketId) await checkReceipt(intent);
  };
  return { sendBid, bidFeedback: feedback };
}
