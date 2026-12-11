const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { chromium, expect } = require("@playwright/test");
const { startServer } = require("./helpers/server");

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
    const script = html.match(/src="([^"]+\.js)"/);
    assert.ok(script);
    const asset = await fetch(new URL(script[1], server.url));
    assert.equal(asset.status, 200);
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
