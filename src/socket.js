import { io } from "socket.io-client";
import { ROOM_WIRE_VERSION } from "../shared/room-wire.mjs";

export const socket = io({
  autoConnect: !import.meta.env.SSR,
  auth: { roomWire: ROOM_WIRE_VERSION, deltas: 1 },
  query: { seatCookie: "1" },
  // Start with HTTP and upgrade when WebSocket is reachable on this network.
  transports: ["polling", "websocket"],
  tryAllTransports: true,
  reconnectionDelay: 350,
  reconnectionDelayMax: 4000,
  timeout: 8000,
});

// After an established WebSocket drops, skip the HTTP upgrade round trip.
// Keep both transports available when a phone changes networks.
socket.on("disconnect", () => {
  socket.io.opts.transports =
    socket.io.engine.transport.name === "websocket"
      ? ["websocket", "polling"]
      : ["polling", "websocket"];
});
socket.on("connect_error", () => {
  socket.io.opts.transports = ["polling", "websocket"];
});

let pool = null;
export const connectedPool = () => pool;
let browserSessions = false;
socket.on("app:connected", (info) => {
  pool = info.pool || null;
  browserSessions = info.browserSessions === true;
});
export const hasBrowserSessions = () => browserSessions;

export function waitForConnection() {
  if (socket.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const connected = () => {
      window.clearTimeout(timeout);
      resolve();
    };
    const timeout = window.setTimeout(() => {
      socket.off("connect", connected);
      reject(new Error("Connection timed out."));
    }, 8000);
    socket.once("connect", connected);
    socket.connect();
  });
}
