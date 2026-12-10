import { io } from "socket.io-client";

export const socket = io({
  autoConnect: true,
  // Start with HTTP and upgrade when WebSocket is reachable on this network.
  transports: ["polling", "websocket"],
  tryAllTransports: true,
});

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
