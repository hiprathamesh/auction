import { rememberScroll, selectEntry } from "./lib/pageState";
import { startPageRequest } from "./lib/pageRequest";
import { playUrl } from "./lib/roomSession";

const game = document.getElementById("root");
const archive = document.createElement("div");
game.after(archive);
const loadHub = () => import("./hub/Hub.jsx");
const loadSeason = () => import("./archive/SeasonArchive.jsx");
let archiveRoot;
let navigation = 0;
let gameScroll = 0;
let playing = false;
let activePath;
history.scrollRestoration = "manual";

function archiveRoute(path) {
  const season = path.match(/^\/s\/?([1-9]\d*)\/?$/i);
  if (season)
    return [
      loadSeason,
      "SeasonArchive",
      "/api/seasons/" + season[1],
      Number(season[1]),
    ];
  const player = path.match(/^\/p\/([a-z][a-z0-9-]*)\/?$/i);
  if (player)
    return [loadHub, "PlayerProfile", "/api/players/" + player[1], player[1]];
  const user = path.match(/^\/u\/([a-z][a-z0-9]{3,31})\/?$/i);
  if (user) return [loadHub, "UserProfile", "/api/users/" + user[1], user[1]];
  if (/^\/p\/?$/i.test(path)) return [loadHub, "PlayersIndex", "/api/players"];
  if (/^\/s\/all\/?$/i.test(path))
    return [loadHub, "HubSeasons", "/api/seasons"];
  if (/^\/(?:s|seasons)\/?$/i.test(path))
    return [loadHub, "HubHome", "/api/hub"];
}

async function renderPage() {
  rememberScroll();
  const ticket = ++navigation;
  document.documentElement.classList.remove("navigating");
  const url = new URL(window.location.href);
  activePath = url.pathname + url.search;
  const route = archiveRoute(url.pathname);
  if (!route) {
    startPageRequest(playing ? null : "/api/identity");
    document.documentElement.classList.remove("archive-mode");
    archive.hidden = true;
    archiveRoot?.render(null);
    game.hidden = false;
    if (playing) {
      history.replaceState(history.state, "", playUrl());
      window.scrollTo(0, gameScroll);
      return;
    }
    playing = true;
    // Open the transport without waiting for React or the game stylesheet.
    await Promise.all([import("./socket"), import("./main.jsx")]);
    return;
  }
  const [load, name, endpoint, id] = route;
  const ready = startPageRequest(endpoint);
  if (playing && !game.hidden) gameScroll = window.scrollY;
  document.documentElement.classList.add("navigating");
  function reveal() {
    game.hidden = true;
    archive.hidden = false;
    document.documentElement.classList.remove("navigating");
    document.documentElement.classList.add("archive-mode");
    selectEntry();
    window.scrollTo(0, 0);
  }

  let modules;
  try {
    modules = await Promise.all([load(), import("react-dom/client"), ready]);
  } catch (error) {
    if (ticket !== navigation) return;
    if (!playing) throw error;
    // Don't reload a live room when an optional page can't load.
    reveal();
    startPageRequest(null);
    const message = (
      <p role="alert">
        This page couldn't load. <a href="/">Return to play</a>
      </p>
    );
    if (archiveRoot) archiveRoot.render(message);
    else {
      const link = document.createElement("a");
      link.href = "/";
      link.textContent = "Return to play";
      archive.replaceChildren("This page couldn't load. ", link);
    }
    return;
  }
  const [module, { createRoot }] = modules;
  if (ticket !== navigation) return;
  reveal();
  archiveRoot ??= createRoot(archive);
  const Page = module[name];
  archiveRoot.render(<Page key={ticket} id={id} />);
}

function showPage() {
  renderPage()
    .then(() => {
      const url = new URL(location.href);
      if (url.searchParams.has("_arena_reload")) {
        url.searchParams.delete("_arena_reload");
        history.replaceState(history.state, "", url);
      }
    })
    .catch(() => window.dispatchEvent(new Event("arena:load-error")));
}
// Warm only the page code on intent. Fetch private data on navigation.
function warmLink(event) {
  const link = event.target.closest?.("a[href]");
  if (
    !link ||
    link.target ||
    link.origin !== location.origin ||
    navigator.connection?.saveData
  )
    return;
  const route = archiveRoute(link.pathname);
  if (route) route[0]().catch(() => {});
}
document.addEventListener("pointerover", warmLink);
document.addEventListener("focusin", warmLink);

document.addEventListener("click", (event) => {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  const link = event.target.closest("a[href]");
  if (!link || link.target || link.hasAttribute("download")) return;
  const url = new URL(link.href);
  if (url.origin !== location.origin || url.hash) return;
  const returning = url.pathname === "/" && !url.search && playing;
  if (!returning && !archiveRoute(url.pathname)) return;
  event.preventDefault();
  const destination = returning ? playUrl() : url;
  // Preserve the entry's filters on repeat clicks, and keep Back useful.
  if (destination.href !== location.href)
    history.pushState(null, "", destination);
  showPage();
});
window.addEventListener("popstate", () => {
  if (activePath !== location.pathname + location.search) showPage();
});
showPage();
