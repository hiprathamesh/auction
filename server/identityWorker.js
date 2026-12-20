const { isMainThread, parentPort, workerData } = require("node:worker_threads");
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

const { createWorkerClient } = require("./workerClient");
function createIdentityWorker(file) {
  return createWorkerClient(__filename, file);
}
module.exports = { createIdentityWorker };
