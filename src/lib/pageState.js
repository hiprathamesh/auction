import { useState, useLayoutEffect } from "react";

// Keep filters and scroll per history entry. No credentials or data in
// history, and typing never writes to storage.
const entries = new Map();
let current;
export function rememberScroll() {
  if (current) current.scroll = window.scrollY;
  current = null;
}
export function selectEntry() {
  let key = history.state?.arenaEntry;
  if (!key) {
    key = performance.timeOrigin + ":" + performance.now();
    history.replaceState({ ...history.state, arenaEntry: key }, "");
  }
  current = entries.get(key) || {};
  entries.delete(key);
  if (entries.size >= 24) entries.delete(entries.keys().next().value);
  entries.set(key, current);
}
export function usePageState(key, initial) {
  const [entry] = useState(() => current || {});
  const [value, setValue] = useState(() => entry[key] ?? initial);
  useLayoutEffect(() => {
    entry[key] = value;
  }, [entry, key, value]);
  return [value, setValue];
}
export function usePageScroll(ready) {
  const [entry] = useState(() => current);
  useLayoutEffect(() => {
    if (ready && entry && entry === current)
      window.scrollTo(0, entry.scroll || 0);
  }, [ready, entry]);
}
