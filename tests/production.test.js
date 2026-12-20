const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium, expect } = require("@playwright/test");
const { startServer, createRoom, joinRoom } = require("./helpers/server");

// A font can have status "loaded" yet never paint any glyphs (font-display:
// optional). Inspect Chromium's actual glyph runs, including brand text on
// direct archive visits where the game stylesheet is never requested.
async function checkRenderedFonts(page, selectors) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    await page.evaluate(async () => {
      await globalThis.document.fonts.ready;
    });
    const { root } = await cdp.send("DOM.getDocument");
    for (const [selector, family] of Object.entries(selectors)) {
      const { nodeId } = await cdp.send("DOM.querySelector", {
        nodeId: root.nodeId,
        selector,
      });
      assert.ok(nodeId, selector);
      const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", {
        nodeId,
      });
      assert.ok(
        fonts.some(
          (f) =>
            f.glyphCount && f.isCustomFont && f.familyName.startsWith(family),
        ),
        selector +
          " expected " +
          family +
          ", rendered " +
          JSON.stringify(fonts),
      );
    }
  } finally {
    await cdp.detach();
  }
}

test(
  "a production build serves current and prior assets and recovers from missing bundles",
  { timeout: 30000 },
  async (t) => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "auction-production-test-"),
    );
    t.after(() => {
      assert.ok(directory.startsWith(path.resolve(os.tmpdir()) + path.sep));
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const releases = path.join(directory, "releases");
    const dist = path.join(releases, "a".repeat(40), "dist");
    const previousAssets = path.join(
      releases,
      "b".repeat(40),
      "dist",
      "assets",
    );
    fs.mkdirSync(previousAssets, { recursive: true });
    fs.writeFileSync(path.join(previousAssets, "old-chunk.js"), "export {};");
    const { build } = await import("vite");
    await build({
      build: { outDir: dist, emptyOutDir: false },
      logLevel: "silent",
    });
    const server = await startServer(t, { DIST_DIR: dist });
    const index = await fetch(server.url);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("cache-control"), /no-cache/);
    const html = await index.text();
    assert.doesNotMatch(html, /Loading Auction Arena/);
    assert.match(html, /id="display-name"/);
    const icons = fs.readdirSync(path.join(dist, "logos", "small"));
    const bytes = icons.reduce(
      (sum, file) =>
        sum + fs.statSync(path.join(dist, "logos", "small", file)).size,
      0,
    );
    assert.ok(
      icons.length >= 11 && bytes < 65000,
      "small crests should stay under 65 KB combined",
    );
    const script = html.match(/src="([^"]+\.js)"/);
    assert.ok(script);
    const asset = await fetch(new URL(script[1], server.url));
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-encoding"), /gzip|br/);
    assert.match(asset.headers.get("vary"), /Accept-Encoding/i);
    const uncompressed = await fetch(new URL(script[1], server.url), {
      headers: { "Accept-Encoding": "identity" },
    });
    assert.equal(uncompressed.headers.get("content-encoding"), null);
    assert.equal(await asset.text(), await uncompressed.text());
    assert.match(asset.headers.get("cache-control"), /immutable/);
    const prior = await fetch(new URL("/assets/old-chunk.js", server.url));
    assert.equal(prior.status, 200);
    assert.match(prior.headers.get("content-type"), /javascript/);
    assert.match(prior.headers.get("cache-control"), /immutable/);
    assert.equal(await prior.text(), "export {};");
    const missing = await fetch(new URL("/assets/nonexistent.js", server.url));
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-type"), /text\/plain/);
    assert.equal(missing.headers.get("cache-control"), "no-store");
    const portrait = await fetch(
      server.url + "/player-portraits/rohit-sharma.webp",
    );
    assert.equal(portrait.status, 200);
    assert.equal(portrait.headers.get("content-type"), "image/webp");
    assert.match(portrait.headers.get("cache-control"), /max-age=86400/);
    assert.match(
      portrait.headers.get("cache-control"),
      /stale-while-revalidate/,
    );
    assert.equal(
      (await fetch(new URL("/favicon.ico", server.url))).status,
      404,
    );
    assert.equal((await fetch(new URL("/s/123", server.url))).status, 200);
    assert.equal((await fetch(`${server.url}/api/health`)).status, 200);

    const localChrome = "C:/Program Files/Google/Chrome/Application/chrome.exe";
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      (fs.existsSync(localChrome) ? localChrome : undefined);
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    await t.test(
      "the real home form accepts input before the game bundle arrives",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        let resume;
        const gate = new Promise((resolve) => {
          resume = resolve;
        });
        await page.route("https://fonts.**", (route) => route.abort());
        await page.route(/\/assets\/(index|main)-[^/]+\.js$/, async (route) => {
          await gate;
          await route.continue();
        });
        try {
          await page.goto(server.url, { waitUntil: "commit" });
          const name = page.getByLabel("YOUR DISPLAY NAME");
          await name.fill("Early input");
          await expect(name).toBeFocused();
          await checkRenderedFonts(page, {
            ".hero-copy h1": "Manrope",
            ".eyebrow": "DM Mono",
          });
          await expect(page.locator(".landing")).toHaveCSS("display", "grid");
          await page.getByRole("button", { name: "Join a room" }).click();
          resume();
          await expect(page.locator(".connection.online")).toBeVisible();
          await expect(name).toHaveValue("Early input");
          await expect(
            page.getByLabel("ROOM CODE", { exact: true }),
          ).toBeVisible();
          assert.deepEqual(errors, []);
        } finally {
          resume();
          await page.close();
        }
      },
    );
    await t.test(
      "directory history restores filters, revalidates the viewer and reuses unchanged results",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        });
        await page.route("https://fonts.**", (route) => route.abort());
        const login = await page.request.post(server.url + "/api/identity", {
          data: { id: "directory77", pin: "1234" },
        });
        assert.ok(login.ok());
        const reads = [];
        page.on("response", (res) => {
          if (res.url() === server.url + "/api/players")
            reads.push(res.status());
        });
        await page.goto(server.url + "/p");
        const search = page.getByRole("searchbox");
        await search.fill("kohli");
        await page.getByLabel("Sort by").selectOption("name");
        await page
          .locator(".hub-player-name")
          .filter({ hasText: /Kohli/ })
          .first()
          .click();
        await expect(page.locator(".hub-masthead h1")).toContainText(/Kohli/);
        await page.goBack();
        await expect(search).toHaveValue("kohli");
        await expect(page.getByLabel("Sort by")).toHaveValue("name");
        assert.deepEqual(reads, [200, 304]);
        await page.goForward();
        await expect(page.locator(".hub-masthead h1")).toContainText(/Kohli/);
        await page.request.delete(server.url + "/api/identity");
        await page.goBack();
        await expect(
          page.getByRole("heading", { name: "Sign in to the Arena" }),
        ).toBeVisible();
        assert.deepEqual(reads, [200, 304, 401]);
        await page.close();
      },
    );

    await t.test(
      "revisiting the current directory keeps the search and handles a shorter leaderboard",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        });
        try {
          let count = 32;
          await page.route("**/api/players", (route) =>
            route.fulfill({
              json: {
                players: Array.from({ length: count }, (_, i) => ({
                  id: "batter-" + i,
                  name: "Batter " + i,
                  role: "Batter",
                  runs: 100 - i,
                })),
              },
            }),
          );
          await page.goto(server.url + "/p");
          await page.getByRole("searchbox").fill("batter");
          await page
            .getByRole("button", { name: /Next/ })
            .click({ timeout: 4000 });
          await expect(page.locator(".hub-pagination span")).toHaveText(
            "26–32 of 32",
          );
          const historyLength = await page.evaluate(
            () => globalThis.history.length,
          );
          count = 8;
          await Promise.all([
            page.waitForResponse(server.url + "/api/players", {
              timeout: 4000,
            }),
            page
              .getByRole("link", { name: "PLAYERS", exact: true })
              .click({ timeout: 4000 }),
          ]);
          await expect(page.locator(".hub-pagination span")).toHaveText(
            "1–8 of 8",
          );
          await expect(page.getByRole("searchbox")).toHaveValue("batter");
          assert.equal(
            await page.evaluate(() => globalThis.history.length),
            historyLength,
          );
        } finally {
          await page.close();
        }
      },
    );
    await t.test(
      "slow fonts recover on cold Hub and directory visits and on return to play",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1366, height: 830 },
        });
        try {
          const login = await page.request.post(server.url + "/api/identity", {
            data: { id: "fontcheck", pin: "3961" },
          });
          assert.ok(login.ok());
          await page.route("**/*.woff2", async (route) => {
            await new Promise((resolve) => setTimeout(resolve, 320));
            await route.continue();
          });
          const archiveFonts = {
            ".hub-masthead h1": "Barlow Condensed",
            ".panel-title h2": "Barlow Condensed",
            ".archive-top nav a": "DM Sans",
            ".archive-top .brand-name": "Manrope",
            ".archive-top .brand-sub": "DM Mono",
          };
          for (const path of ["/s", "/p"]) {
            await page.goto(server.url + path);
            await expect(page.locator(".hub-masthead h1")).toBeVisible();
            await checkRenderedFonts(page, archiveFonts);
          }
          await page.setViewportSize({ width: 390, height: 844 });
          await checkRenderedFonts(page, {
            ".hub-player-name strong": "DM Sans",
            ".hub-masthead h1": "Barlow Condensed",
          });
          await page.getByRole("link", { name: "PLAY", exact: true }).click();
          await expect(page.locator(".connection.online")).toBeVisible();
          const gameFonts = {
            ".hero-copy h1": "Manrope",
            ".eyebrow": "DM Mono",
          };
          await checkRenderedFonts(page, gameFonts);
          await page.getByRole("link", { name: "Your Hub" }).click();
          await expect(page.locator(".hub-masthead h1")).toBeVisible();
          await checkRenderedFonts(page, {
            ".hub-masthead h1": "Barlow Condensed",
            ".hub-top nav a": "DM Sans",
          });
          await page.goBack();
          await expect(page.locator(".hero-copy h1")).toBeVisible();
          await checkRenderedFonts(page, gameFonts);
        } finally {
          await page.close();
        }
      },
    );
    await t.test(
      "a recovered player removed from the lobby no longer sees a stale Resume button",
      async () => {
        const page = await browser.newPage();
        try {
          const login = await page.request.post(server.url + "/api/identity", {
            data: { id: "oldseat", pin: "4726" },
          });
          const host = await server.connect();
          const { roomCode } = await createRoom(host);
          const laptop = await server.connect(
            login.headers()["set-cookie"].split(";")[0],
          );
          const { userId } = await joinRoom(laptop, roomCode);
          await page.goto(server.url + "/?identity=1");
          const resume = page.getByRole("button", {
            name: /Resume Mumbai Indians/,
          });
          await resume.click({ timeout: 5000 });
          await page
            .getByRole("button", { name: "Continue with my seat" })
            .click({ timeout: 5000 });
          await expect(page.locator(".lobby-grid")).toBeVisible();
          host.emit("host:kickUser", { userId });
          await expect(page.getByText(/The host removed Friend/)).toBeVisible();
          await expect(resume).toHaveCount(0, { timeout: 1000 });
        } finally {
          await page.close();
        }
      },
    );
    for (const [pattern, permanent] of [
      [/\/assets\/index-[^/]+\.js$/, false],
      [/\/assets\/main-[^/]+\.js$/, false],
      [/\/assets\/index-[^/]+\.js$/, true],
    ]) {
      const page = await browser.newPage();
      await page.route("https://fonts.googleapis.com/**", (route) =>
        route.fulfill({ contentType: "text/css", body: "" }),
      );
      let misses = 0;
      await page.route(pattern, async (route) => {
        const documentUrl = route.request().headers().referer || page.url();
        if (permanent || !documentUrl.includes("_arena_reload=")) {
          misses++;
          return route.fulfill({ status: 404, body: "Asset not found." });
        }
        return route.continue();
      });
      await page.goto(`${server.url}/?room=ABCDE`, {
        waitUntil: "domcontentloaded",
      });
      if (permanent) {
        await expect(
          page.getByRole("button", { name: "Reload page" }),
        ).toBeVisible();
        assert.equal(misses, 2);
      } else {
        await expect(
          page.getByRole("button", { name: "Join a room" }),
        ).toBeVisible();
        await expect(page).toHaveURL(`${server.url}/?room=ABCDE`);
        assert.ok(misses > 0);
      }
      await page.close();
    }
    const page = await browser.newPage();
    const requested = [];
    page.on("request", (request) =>
      requested.push(new URL(request.url()).pathname),
    );
    await page.route("https://analytics.example.invalid/**", (route) =>
      route.abort("namenotresolved"),
    );
    await page.addInitScript(() => {
      const { document } = globalThis;
      document.addEventListener("DOMContentLoaded", () => {
        const analytics = document.createElement("script");
        analytics.type = "module";
        analytics.src = "https://analytics.example.invalid/beacon.js";
        analytics.onerror = () => {
          document.documentElement.dataset.analyticsBlocked = "true";
        };
        document.head.appendChild(analytics);
      });
    });
    await page.goto(server.url);
    await expect(page.locator("html")).toHaveAttribute(
      "data-analytics-blocked",
      "true",
    );
    await expect(
      page.getByRole("button", { name: "Join a room" }),
    ).toBeVisible();
    await expect(page).toHaveURL(server.url + "/");
    assert.ok(
      !requested.some((pathname) =>
        /^\/assets\/(?:AuctionScreen|ResultsScreen|LineupScreen|SimulationScreen)-/.test(
          pathname,
        ),
      ),
    );
    await page.close();
  },
);
