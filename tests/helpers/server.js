const { spawn } = require("node:child_process");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { io } = require("socket.io-client");
const {
  applyRoomPatch,
  unpackPatch,
  unpackRoom,
} = require("../../shared/room-wire.mjs");

const SERVER_START_TIMEOUT_MS = 15_000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nextEvent(socket, name, predicate = () => true, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off(name, listener);
      reject(new Error(`Timed out waiting for ${name}`));
    }, timeoutMs);
    const listener = (value) => {
      if (!predicate(value)) return;
      clearTimeout(timeout);
      socket.off(name, listener);
      resolve(value);
    };
    socket.on(name, listener);
  });
}

async function startServer(t, extraEnv = {}) {
  // Bind a child process to an OS-assigned loopback port, without touching a running game.
  const bootstrap = `
    const http = require('node:http');
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (_port, _host, callback) {
      return listen.call(this, 0, '127.0.0.1', () => {
        console.log('TEST_PORT:' + this.address().port);
        if (callback) callback();
      });
    };
    require('./server/index');
  `;
  const temporaryRoot = path.resolve(os.tmpdir());
  const dataDir = extraEnv.SEASONS_DB_PATH
    ? null
    : fs.mkdtempSync(path.join(temporaryRoot, "auction-server-test-"));
  const child = spawn(process.execPath, ["-e", bootstrap], {
    cwd: path.resolve(__dirname, "../.."),
    env: {
      ...process.env,
      PORT: "0",
      ROOM_CHECKPOINTS: "0",
      SEASONS_DB_PATH:
        extraEnv.SEASONS_DB_PATH || path.join(dataDir, "seasons.sqlite"),
      ARCHIVE_OWNER_KEY: "test-only-owner-key-0123456789abcdef",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const sockets = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    sockets.forEach((socket) => socket.disconnect());
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    if (dataDir && path.dirname(dataDir) === temporaryRoot)
      fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => {
      reject(
        new Error(
          `Test server did not report a port within ${SERVER_START_TIMEOUT_MS} ms.\n${output}${stderr}`,
        ),
      );
    }, SERVER_START_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const match = output.match(/^TEST_PORT:(\d+)\r?\n/m);
      if (match) {
        clearTimeout(timeout);
        resolve(Number(match[1]));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      reject(
        new Error(
          `Test server exited (${signal ?? code}).\n${output}${stderr}`,
        ),
      );
    });
  });
  const url = `http://127.0.0.1:${port}`;
  return {
    child,
    url,
    stderr: () => stderr,
    async connect(cookie, options) {
      const socket = io(url, {
        transports: ["websocket"],
        reconnection: false,
        extraHeaders: cookie ? { Cookie: cookie } : undefined,
        ...options,
      });
      socket.testRoomEvents = new EventEmitter();
      socket.testRoom = null;
      socket.on("room:update", (room) => {
        socket.testRoom = unpackRoom(room);
        socket.testRoomEvents.emit("state", socket.testRoom);
      });
      const applyPatch = (packet) => {
        const patch = unpackPatch(packet);
        if (socket.testRoom?.version >= patch.version) return;
        if (
          !socket.testRoom ||
          socket.testRoom.version !== patch.previousVersion
        ) {
          socket.emit("room:sync");
          return;
        }
        socket.testRoom = applyRoomPatch(socket.testRoom, patch);
        socket.testRoomEvents.emit("state", socket.testRoom);
      };
      socket.on("room:patch", applyPatch);
      socket.on("room:replay", (patches) => patches.forEach(applyPatch));
      sockets.push(socket);
      await nextEvent(socket, "connect");
      return socket;
    },
  };
}

function nextRoom(socket, predicate = () => true, timeoutMs) {
  return nextEvent(socket.testRoomEvents, "state", predicate, timeoutMs);
}

async function createRoom(socket, name = "Host", teamId = "CSK") {
  const joined = nextEvent(socket, "room:joined");
  socket.emit("room:create", { name, teamId });
  return joined;
}

async function joinRoom(socket, code, name = "Friend", teamId = "MI") {
  const joined = nextEvent(socket, "room:joined");
  socket.emit("room:join", { code, name, teamId });
  return joined;
}

module.exports = {
  wait,
  nextEvent,
  nextRoom,
  startServer,
  createRoom,
  joinRoom,
};
