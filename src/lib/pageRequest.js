// A matching URL alone never authorizes a cached response. Recheck the
// session, viewer, server release and database before displaying it.
const views = new Map();
let pending;
let generation = 0;
export function clearViews() {
  generation++;
  views.clear();
}
async function requestPage(url, signal) {
  if (url === "/api/identity")
    return fetch(url, { signal, headers: { "X-Arena-Rooms": "1" } });
  const cached = views.get(url);
  const revision = generation;
  const response = await fetch(url, {
    signal,
    headers: { "X-Arena-View": cached?.tag || "new" },
  });
  if (signal.aborted || revision !== generation)
    throw new DOMException("Navigation cancelled", "AbortError");
  if (
    cached &&
    response.status === 304 &&
    response.headers.get("X-Arena-View") === cached.tag
  )
    return cached;
  views.delete(url);
  if (!response.ok) return response;
  const data = await response.json();
  const tag = response.headers.get("X-Arena-View");
  const result = {
    ok: true,
    status: response.status,
    tag,
    data,
    json: () => Promise.resolve(data),
  };
  if (tag && revision === generation && !signal.aborted) {
    if (views.size >= 6) views.delete(views.keys().next().value);
    views.set(url, result);
  }
  return result;
}
export function startPageRequest(url) {
  pending?.controller.abort();
  pending = null;
  if (!url) return;
  const controller = new AbortController();
  const request = requestPage(url, controller.signal);
  const page = { url, controller, request };
  pending = page;
  return request.then(
    (response) => {
      page.data = response.data;
    },
    () => {},
  );
}
export function preparedPage(url) {
  return pending?.url === url ? pending.data : undefined;
}
export function pageRequest(url, { signal }) {
  if (pending?.url !== url) return requestPage(url, signal);
  const { controller, request } = pending;
  pending = null;
  signal.addEventListener("abort", () => controller.abort(), { once: true });
  return request;
}
