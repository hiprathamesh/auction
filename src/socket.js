import { io } from "socket.io-client";
import { ROOM_WIRE_VERSION } from "../shared/room-wire.mjs";

export const socket = io({
  autoConnect: true,
  auth: { roomWire: ROOM_WIRE_VERSION },
  query: { seatCookie: "1" },
  // Start with HTTP and upgrade when WebSocket is reachable on this network.
  transports: ["polling", "websocket"],
  tryAllTransports: true,
});

let browserSessions = false;
socket.on("app:connected", (info) => {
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
