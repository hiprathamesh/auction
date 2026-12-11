export {};

const path = window.location.pathname;
const match = path.match(/^\/s(?:\/|)([1-9]\d*)\/?$/i);
const player = path.match(/^\/p\/([a-z][a-z0-9-]*)\/?$/i);
const user = path.match(/^\/u\/([a-z][a-z0-9]{3,31})\/?$/i);
let page;
if (match) {
  page = Promise.all([
    import("./archive/SeasonArchive.jsx"),
    import("react-dom/client"),
  ]).then(([{ SeasonArchive }, { createRoot }]) => {
    createRoot(document.getElementById("root")).render(
      <SeasonArchive id={Number(match[1])} />,
    );
  });
} else if (
  /^\/(?:s|seasons)\/?$/i.test(path) ||
  /^\/s\/all\/?$/i.test(path) ||
  /^\/p\/?$/i.test(path) ||
  player ||
  user
) {
  page = Promise.all([
    import("./hub/Hub.jsx"),
    import("react-dom/client"),
  ]).then(
    ([
      { HubHome, HubSeasons, PlayersIndex, PlayerProfile, UserProfile },
      { createRoot },
    ]) => {
      const page = player ? (
        <PlayerProfile id={player[1]} />
      ) : user ? (
        <UserProfile id={user[1]} />
      ) : /^\/p\/?$/i.test(path) ? (
        <PlayersIndex />
      ) : /^\/s\/all\/?$/i.test(path) ? (
        <HubSeasons />
      ) : (
        <HubHome />
      );
      createRoot(document.getElementById("root")).render(page);
    },
  );
} else {
  page = import("./main.jsx");
}

page
  .then(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("_arena_reload")) {
      url.searchParams.delete("_arena_reload");
      window.history.replaceState(window.history.state, "", url);
    }
  })
  .catch(() => window.dispatchEvent(new Event("arena:load-error")));
