const {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} = require("node:worker_threads");
const { createIdentityStore } = require("./identity");

// Keep PIN hashing and the surrounding SQLite transactions on one worker so
// concurrent sign-ins preserve the existing PIN lockout and update semantics.
if (!isMainThread) {
  const store = createIdentityStore(workerData);
  parentPort.on("message", ({ id, operation, args }) => {
    try {
      parentPort.postMessage({ id, result: store[operation](...args) });
    } catch (error) {
      parentPort.postMessage({ id, error: error.message });
    }
  });
}

function createIdentityWorker(file) {
  let worker = null;
  let nextId = 0;
  const pending = new Map();

  function start() {
    const current = new Worker(__filename, { workerData: file });
    current.on("message", ({ id, result, error }) => {
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (error) request.reject(new Error(error));
      else request.resolve(result);
    });
    const fail = (error) => {
      if (worker !== current) return;
      worker = null;
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    };
    current.on("error", fail);
    current.on("exit", () => fail(new Error("Identity worker stopped.")));
    current.unref();
    return current;
  }

  return (operation, ...args) => {
    worker ??= start();
    const id = ++nextId;
    const request = Promise.withResolvers();
    pending.set(id, request);
    try {
      worker.postMessage({ id, operation, args });
    } catch (error) {
      pending.delete(id);
      request.reject(error);
    }
    return request.promise;
  };
}

module.exports = { createIdentityWorker };
