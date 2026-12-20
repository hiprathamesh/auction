const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { chromium, expect } = require("@playwright/test");
const { startServer } = require("./helpers/server");
const game = require("../server/game");
const database = require("../data/players.json");
const { createCheckpointStore } = require("../server/checkpoints");

test(
  "two browsers can create a room, bid, and reconnect",
  { timeout: 45000 },
  async (t) => {
    const dataDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "auction-seat-browser-"),
    );
    const backend = await startServer(t, {
      SEASONS_DB_PATH: path.join(dataDir, "seasons.sqlite"),
    });
    t.after(async () => {
      if (backend.child.exitCode === null && backend.child.signalCode === null)
        await once(backend.child, "exit");
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const { createServer } = await import("vite");
    const react = (await import("@vitejs/plugin-react")).default;
    const vite = await createServer({
      configFile: false,
      plugins: [react()],
      server: {
        host: "127.0.0.1",
        port: 0,
        proxy: {
          "/socket.io": { target: backend.url, ws: true },
          "/api": { target: backend.url },
        },
      },
      logLevel: "error",
    });
    await vite.listen();
    t.after(() => vite.close());
    const localChrome =
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      (fs.existsSync(localChrome) ? localChrome : undefined);
    const browser = await chromium.launch(
      executablePath ? { executablePath, headless: true } : { headless: true },
    );
    t.after(() => browser.close());
    const hostContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const friendContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const host = await hostContext.newPage();
    const friend = await friendContext.newPage();
    let hostUpgraded = false;
    let interruptedBid = false;
    let queriedReceipt = false;
    host.on("request", (request) => {
      if (
        request.url().includes("/socket.io/") &&
        request.postData()?.includes('["auction:bidStatus",')
      )
        queriedReceipt = true;
    });
    await host.routeWebSocket("**/socket.io/**", (client) => {
      const backendSocket = client.connectToServer();
      let bidAck;
      client.onMessage((message) => {
        if (message === "5") hostUpgraded = true;
        if (typeof message === "string") {
          const bid = /^42(\d+)\["auction:bid",/.exec(message);
          if (bid) bidAck = `43${bid[1]}[`;
          if (/^42\d+\["auction:bidStatus",/.test(message))
            queriedReceipt = true;
        }
        backendSocket.send(message);
      });
      backendSocket.onMessage((message) => {
        if (
          !interruptedBid &&
          bidAck &&
          typeof message === "string" &&
          message.startsWith(bidAck)
        ) {
          interruptedBid = true;
          void client.close({
            code: 1012,
            reason: "Test disconnect after acceptance",
          });
          void backendSocket.close();
          return;
        }
        client.send(message);
      });
    });
    const bidAttempts = [];
    let droppedBidAck = false;
    let friendUpgraded = false;
    let friendTransports = 0;
    await friend.routeWebSocket("**/socket.io/**", (client) => {
      friendTransports++;
      const backendSocket = client.connectToServer();
      const acknowledgements = new Set();
      client.onMessage((message) => {
        if (message === "5") friendUpgraded = true;
        const bid =
          typeof message === "string" &&
          /^42(\d+)\["auction:bid",(.+)\]$/.exec(message);
        if (bid) {
          acknowledgements.add(bid[1]);
          bidAttempts.push(JSON.parse(bid[2]).actionId);
        }
        backendSocket.send(message);
      });
      backendSocket.onMessage((message) => {
        const ack = typeof message === "string" && /^43(\d+)\[/.exec(message);
        if (ack && acknowledgements.has(ack[1]) && !droppedBidAck) {
          droppedBidAck = true;
          return;
        }
        client.send(message);
      });
    });
    const errors = [];
    host.on("pageerror", (error) => errors.push(error.message));
    friend.on("pageerror", (error) => errors.push(error.message));
    const url = `http://127.0.0.1:${vite.httpServer.address().port}`;
    await host.goto(`${url}/?room=STALE`);
    await host
      .getByRole("button", { name: "Create room", exact: true })
      .click();
    await host.getByLabel("YOUR DISPLAY NAME").fill("Audit Host");
    await host.getByRole("button", { name: "Chennai Super Kings" }).click();
    await host.getByRole("button", { name: "Create private room" }).click();
    await expect(host.getByText("Host recovery and transfer")).toBeVisible();
    const legendCount = database.players.filter(
      (player) => player.legend,
    ).length;
    await expect(
      host.getByText(`Add ${legendCount} optional players in Marquee Set 1`),
    ).toBeVisible();
    await expect(
      host.getByRole("button", { name: "Only allow identified users" }),
    ).toHaveCount(0);
    const roomCode = new URL(host.url()).searchParams.get("room");
    assert.equal(roomCode.length, 5);
    const browserCookie = (await hostContext.cookies()).find(
      (cookie) => cookie.name === "arena_browser",
    );
    assert.equal(browserCookie?.httpOnly, true);
    assert.equal(
      await host.evaluate(() => localStorage.getItem("iplRoomCode")),
      null,
    );
    await expect(host).toHaveURL(`${url}/?room=${roomCode}`);
    await host.reload();
    await expect(host.getByText("Host recovery and transfer")).toBeVisible();
    const identifyFriend = async (context) => {
      const response = await context.request.post(`${url}/api/identity`, {
        data: { id: "auditfriend", pin: "8642" },
      });
      assert.equal(response.status(), 200);
    };
    await identifyFriend(friendContext);
    let allowConnection;
    const connectionGate = new Promise((resolve) => {
      allowConnection = resolve;
    });
    t.after(allowConnection);
    await friend.route("**/socket.io/**", async (route) => {
      await connectionGate;
      await route.continue();
    });
    await friend.goto(`${url}/?room=${roomCode}`);
    await friend.getByLabel("YOUR DISPLAY NAME").fill("Audit Friend");
    await friend.getByRole("button", { name: "Join auction room" }).click();
    await expect(
      friend
        .getByRole("status")
        .filter({ hasText: "Connecting to the server." }),
    ).toBeVisible();
    allowConnection();
    await expect(host.getByText("Audit Friend", { exact: true })).toBeVisible();
    await host.getByRole("button", { name: "I'm ready" }).click();
    await friend.getByRole("button", { name: "I'm ready" }).click();
    await host.getByRole("button", { name: "Start auction" }).click();
    await expect(host.locator(".auction-player-name")).toBeVisible();
    await expect(friend.locator(".auction-player-name")).toHaveText(
      await host.locator(".auction-player-name").textContent(),
    );
    const base = Number(
      (await host.locator(".base-price-line strong").textContent()).replace(
        /[^\d.]/g,
        "",
      ),
    );
    const openingAmount = (multiplier) => {
      let amount = base;
      for (let step = 1; step < multiplier; step += 1) {
        const increment =
          amount < 1
            ? 0.05
            : amount < 2
              ? 0.1
              : amount < 5
                ? 0.2
                : amount < 10
                  ? 0.25
                  : 0.5;
        amount = Number((amount + increment).toFixed(2));
      }
      return amount;
    };
    for (const multiplier of [2, 5, 10]) {
      const amount = openingAmount(multiplier).toFixed(2).replace(/\.00$/, "");
      await expect(
        host
          .locator(".bid-multiplier-button")
          .filter({ hasText: `×${multiplier}` }),
      ).toHaveAttribute(
        "aria-label",
        `Opening bid: ₹${amount} Cr (base plus ${multiplier - 1} increments)`,
      );
    }
    await expect(host.locator(".timer-orb strong")).toHaveText(/^[1-6]$/, {
      timeout: 7000,
    });
    const outButtonTop = () =>
      friend
        .locator(".out-button")
        .evaluate(
          (button) =>
            button.offsetTop - button.closest(".player-auction-card").offsetTop,
        );
    const initialTop = await outButtonTop();
    await expect.poll(() => hostUpgraded).toBe(true);
    await host
      .locator(".bid-multiplier-button")
      .filter({ hasText: "×10" })
      .click();
    await expect(friend.locator(".timer-orb strong")).toHaveText(/^(9|10)$/);
    await expect.poll(() => queriedReceipt).toBe(true);
    await expect(host.locator(".bid-feedback")).toHaveCount(0);
    assert.equal(interruptedBid, true);
    assert.equal(queriedReceipt, true);
    await expect(host.locator(".bid-button")).toContainText("HIGHEST BIDDER");
    await expect(
      friend.locator(".bid-price-line > div:first-child strong"),
    ).toHaveText(`₹${openingAmount(10).toFixed(2).replace(/\.00$/, "")} Cr`);
    const accepted = Number(
      (
        await friend
          .locator(".bid-price-line > div:first-child strong")
          .textContent()
      ).replace(/[^\d.]/g, ""),
    );
    assert.equal(accepted, openingAmount(10));
    await expect(friend.locator(".timer-orb strong")).toHaveText(/^[1-6]$/, {
      timeout: 7000,
    });
    await expect.poll(() => friendUpgraded).toBe(true);
    await friend.locator(".bid-button").click();
    await Promise.all([
      expect(friend.locator(".bid-button")).toHaveText("BID PENDING…"),
      expect(host.locator(".timer-orb strong")).toHaveText(/^(9|10)$/),
      expect(friend.locator(".timer-orb strong")).toHaveText(/^(9|10)$/),
    ]);
    await expect.poll(() => bidAttempts.length).toBe(2);
    await expect(friend.locator(".bid-feedback")).toHaveCount(0);
    assert.equal(await outButtonTop(), initialTop);
    assert.equal(droppedBidAck, true);
    assert.equal(bidAttempts.length, 2);
    assert.equal(bidAttempts[1], bidAttempts[0]);
    await expect(friend.locator(".bid-button")).toContainText("HIGHEST BIDDER");
    if (process.env.AUCTION_TEST_SCREENSHOTS) {
      fs.mkdirSync(process.env.AUCTION_TEST_SCREENSHOTS, { recursive: true });
      await host.screenshot({
        path: path.join(
          process.env.AUCTION_TEST_SCREENSHOTS,
          "auction-desktop.png",
        ),
        fullPage: true,
      });
      await friend.screenshot({
        path: path.join(
          process.env.AUCTION_TEST_SCREENSHOTS,
          "auction-mobile.png",
        ),
        fullPage: true,
      });
    }
    await host.routeWebSocket(/\/socket\.io\//, (ws) => ws.close());
    await host.reload();
    await expect(host.locator(".auction-player-name")).toBeVisible();
    await expect(friend.locator(".bid-button")).toContainText("HIGHEST BIDDER");
    await expect(friend.locator(".connection")).toBeVisible();
    await friend.setViewportSize({ width: 320, height: 740 });
    const headerFits = await friend.evaluate(() => {
      const brand = document.querySelector(".brand").getBoundingClientRect();
      const controls = document
        .querySelector(".topbar-right")
        .getBoundingClientRect();
      return (
        brand.right <= controls.left && controls.right <= window.innerWidth
      );
    });
    assert.equal(
      headerFits,
      true,
      "mobile header controls should not overlap or be clipped",
    );
    const transportCount = friendTransports;
    const loadTime = await friend.evaluate(() => performance.timeOrigin);
    await friend.getByRole("link", { name: "Your Hub" }).click();
    await expect(
      friend.getByRole("heading", { name: /Welcome back/i }),
    ).toBeVisible();
    await host.getByRole("button", { name: /pause/i }).click();
    // Pause must reach the mounted game even while the Hub is visible.
    await expect(friend.locator(".timer-orb")).toHaveClass(/paused/);
    await friend.goBack();
    await expect(friend).toHaveURL(url + "/?room=" + roomCode);
    await expect(friend.locator(".auction-player-name")).toBeVisible();
    await expect(friend.locator(".room-reconnect")).toHaveCount(0);
    await expect(friend.locator(".connection.online")).toBeVisible();
    await friend.goForward();
    await friend.getByRole("link", { name: "PLAY", exact: true }).click();
    await expect(friend.locator(".timer-orb.paused")).toBeVisible();
    assert.equal(await friend.evaluate(() => performance.timeOrigin), loadTime);
    assert.equal(friendTransports, transportCount);
    await expect(host.getByRole("button", { name: /resume/i })).toBeVisible();
    const name = await friend.locator(".auction-player-name").textContent();
    const profile = await friend
      .locator(".auction-profile-link")
      .getAttribute("href");
    assert.match(profile, /^\/p\/[a-z0-9-]+$/);
    for (const selector of [
      ".player-avatar-large",
      ".auction-player-name a",
      ".auction-profile-link",
    ]) {
      const link = friend.locator(selector);
      await expect(link).toHaveAttribute("href", profile);
      await link.click();
      await expect(friend).toHaveURL(url + profile);
      await expect(
        friend.getByRole("heading", { name, exact: true }),
      ).toBeVisible();
      await friend.getByRole("link", { name: "PLAY", exact: true }).click();
      await expect(friend.locator(".auction-player-name")).toHaveText(name);
      await expect(friend.locator(".bid-button")).toContainText(
        "HIGHEST BIDDER",
      );
    }
    const freshContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const returning = await freshContext.newPage();
    let returningUpgraded = false;
    let dropPatches = false;
    let droppedPatches = 0;
    let replayed = false;
    await returning.routeWebSocket("**/socket.io/**", (client) => {
      const backendSocket = client.connectToServer();
      client.onMessage((message) => {
        if (message === "5") returningUpgraded = true;
        backendSocket.send(message);
      });
      backendSocket.onMessage((message) => {
        if (
          typeof message === "string" &&
          message.startsWith('42["room:replay",')
        )
          replayed = true;
        if (
          dropPatches &&
          typeof message === "string" &&
          message.startsWith('42["room:patch",')
        ) {
          droppedPatches++;
          return;
        }
        client.send(message);
      });
    });
    await returning.addInitScript((code) => {
      localStorage.setItem(
        `iplRoomSession:${code}`,
        JSON.stringify({
          userId: { broken: true },
          reconnectToken: "incomplete",
        }),
      );
    }, roomCode);
    const extraLookups = [];
    returning.on("request", (request) => {
      if (
        request.url().endsWith("/api/identity/rooms") ||
        request.postData()?.includes("room:findSeat")
      )
        extraLookups.push(request.url());
    });
    returning.on("websocket", (ws) =>
      ws.on("framesent", (frame) => {
        if (String(frame.payload).includes("room:findSeat"))
          extraLookups.push("room:findSeat");
      }),
    );
    await returning.goto(`${url}/?identity=1`);
    await returning.getByLabel("YOUR ID").fill("auditfriend");
    await returning.getByLabel("FOUR-DIGIT PIN").fill("8642");
    await returning.getByRole("button", { name: /^Identify me/ }).click();
    await returning
      .getByRole("button", { name: /Resume Mumbai Indians/ })
      .click();
    await expect(
      returning.getByRole("heading", {
        name: "Continue with your saved seat?",
      }),
    ).toBeVisible();
    assert.deepEqual(extraLookups, []);
    await expect(friend.locator(".bid-button")).toContainText("HIGHEST BIDDER");
    await returning
      .getByRole("button", { name: "Continue with my seat" })
      .click();
    await expect(returning.locator(".bid-button")).toContainText(
      "HIGHEST BIDDER",
    );
    assert.equal(
      await returning
        .evaluate(() =>
          [localStorage, sessionStorage].flatMap((storage) =>
            Object.keys(storage).filter((key) => key.startsWith("ipl")),
          ),
        )
        .then((keys) => keys.length),
      0,
    );
    await expect(
      friend.getByText(/This seat was opened in another tab/),
    ).toBeVisible();
    await friend.reload();
    await expect(returning.locator(".bid-button")).toContainText(
      "HIGHEST BIDDER",
    );
    const hostSkip = host.getByRole("button", { name: "Skip this player" });
    const toggle = returning.getByRole("button", { name: "Auto Skip OFF" });
    await expect(hostSkip).toBeVisible();
    await expect(
      returning.getByRole("button", { name: "Skip this player" }),
    ).toHaveCount(0);
    await expect(toggle).toHaveCSS("text-decoration-line", "underline");
    await toggle.click();
    await expect(
      returning.getByRole("button", { name: "Auto Skip ON" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => returningUpgraded).toBe(true);
    dropPatches = true;
    await hostSkip.click();
    await expect(returning.locator(".auction-player-name")).not.toHaveText(
      name,
      { timeout: 8500 },
    );
    assert.ok(droppedPatches > 0);
    assert.equal(replayed, true);
    dropPatches = false;
    await expect(returning.locator(".out-button")).toHaveText("YOU’RE OUT");
    await expect(
      returning.getByText("Bidding is paused by the host."),
    ).toBeVisible();
    const mobileHint = await returning.locator(".bid-hint").boundingBox();
    assert.ok(mobileHint.x >= 0 && mobileHint.x + mobileHint.width <= 390);
    await freshContext.close();
    assert.deepEqual(errors, []);
    await hostContext.close();
    await friendContext.close();
    await browser.close();
    await vite.close();
  },
);

test(
  "statistics dialog supports keyboard dismissal and focus restoration",
  { timeout: 30000 },
  async (t) => {
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "auction-dialog-test-"),
    );
    const token = "A".repeat(43);
    const team = game.FRANCHISES[0];
    const host = {
      id: "dialog-host",
      name: "Host",
      teamId: team.id,
      teamName: team.name,
      teamShort: team.short,
      teamColor: team.color,
      credentialHash: crypto.createHash("sha256").update(token).digest("hex"),
    };
    const room = game.createRoom("ABCDE", host, database);
    room.phase = "leagueComplete";
    await createCheckpointStore({ enabled: true, directory }).save(room);
    const backend = await startServer(t, {
      ROOM_CHECKPOINTS: "1",
      ROOM_DATA_DIR: directory,
    });
    t.after(() => {
      assert.ok(directory.startsWith(path.resolve(os.tmpdir()) + path.sep));
      fs.rmSync(directory, { recursive: true, force: true });
    });
    const { createServer } = await import("vite");
    const react = (await import("@vitejs/plugin-react")).default;
    const vite = await createServer({
      configFile: false,
      plugins: [react()],
      server: {
        host: "127.0.0.1",
        port: 0,
        proxy: {
          "/socket.io": { target: backend.url, ws: true },
          "/api": { target: backend.url },
        },
      },
      logLevel: "error",
    });
    await vite.listen();
    t.after(() => vite.close());
    const localChrome =
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const executablePath =
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      (fs.existsSync(localChrome) ? localChrome : undefined);
    const browser = await chromium.launch(
      executablePath ? { executablePath, headless: true } : { headless: true },
    );
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addInitScript(
      ({ code, userId, reconnectToken }) => {
        localStorage.setItem("iplRoomCode", code);
        localStorage.setItem("iplUserId", userId);
        localStorage.setItem("iplReconnectToken", reconnectToken);
      },
      { code: room.code, userId: host.id, reconnectToken: token },
    );
    await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`);
    const open = page.getByRole("button", { name: /more stats/i });
    await open.click();
    await expect(
      page.getByRole("dialog", { name: /leaderboards/i }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(open).toBeFocused();
    await page.close();
    await browser.close();
    await vite.close();
  },
);
