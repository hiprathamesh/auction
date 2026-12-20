// Synchronize against server deadlines without depending on the device's
// wall clock. Prefer the least delayed sample from recent sync responses.
let samples = [];
let offset = null;
const listeners = new Set();
export function sampleClock(started, serverTime) {
  if (!Number.isFinite(serverTime)) return;
  const end = performance.now();
  const rtt = end - started;
  const estimate = serverTime - (started + end) / 2;
  if (offset !== null && Math.abs(offset - estimate) > 2000) samples = [];
  samples.push({ rtt, estimate });
  if (samples.length > 6) samples.shift();
  offset = samples.reduce((a, b) => (a.rtt < b.rtt ? a : b)).estimate;
  for (const notify of listeners) notify();
}

export const clockOffset = () => offset;
export function subscribeClock(notify) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}
