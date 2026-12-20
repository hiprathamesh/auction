import sharp from "sharp";
import { readFileSync, readdirSync } from "node:fs";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer, defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { once } from "node:events";

// The original crests can be ~1000px across. Keep tiny, transparent
// high-DPI variants out of the server request path in production.
const logos = readdirSync("public/logos").filter((name) =>
  /^[a-z0-9]+\.avif$/.test(name),
);
const thumbnail = (name) =>
  sharp("public/logos/" + name)
    .resize(96, 96, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 83 })
    .toBuffer();
const logoPath = (name) => "logos/small/" + name.replace(".avif", ".webp");
const backend = `http://127.0.0.1:${process.env.PORT || 4173}`;

// Keep the game in the Vite process so leaving dev mode stops both servers.
// A separately started game server can still be used for backend development.
async function ensureGameServer() {
  let response;
  try {
    response = await fetch(backend + "/api/health", {
      signal: AbortSignal.timeout(3000),
      redirect: "error",
    });
  } catch (error) {
    if (error.cause?.code !== "ECONNREFUSED") throw error;
    const load = createRequire(import.meta.url);
    const server = load("./server/index.js");
    if (!server.listening) await once(server, "listening");
    return;
  }
  const health = await response.json().catch(() => null);
  if (!response.ok || !health?.ok || health.app !== "IPL Auction Arena")
    throw new Error(
      `Expected the Auction Arena server at ${backend}. Check PORT.`,
    );
}

// Render the anonymous home screen once per build. No production SSR process,
// user data or extra request is required to display the form.
async function renderHome(server) {
  const renderer =
    server ||
    (await createServer({
      configFile: false,
      appType: "custom",
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    }));
  try {
    const { App } = await renderer.ssrLoadModule("/src/main.jsx");
    return renderToString(createElement(App));
  } finally {
    if (!server) await renderer.close();
  }
}

async function firstScreen(html, { server, bundle }) {
  const markup = await renderHome(server);
  const early = Object.keys(bundle || {}).filter((file) =>
    /^assets\/(socket|main|client|format)-[\w-]+\.(js|css)$/.test(file),
  );
  return html
    .replace("<!--first-screen-->", () => markup)
    .replace(
      "let recoveringPage",
      () => `if(location.pathname === "/") for(const file of ${JSON.stringify(early)}) {
 if(file.startsWith("assets/socket-")) { import("/"+file).catch(()=>{});continue; }
 const link=document.createElement("link");
 link.rel=file.endsWith(".js")?"modulepreload":"preload";
 if(link.rel==="preload") link.as="style";
 link.crossOrigin="anonymous";
 link.href="/"+file;
 document.head.append(link);
 }
 let recoveringPage`,
    );
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: "arena-logo-build",
      apply: "build",
      async buildStart() {
        for (const font of [
          "@fontsource-variable/manrope",
          "@fontsource-variable/dm-sans",
          "@fontsource/dm-mono",
          "@fontsource/barlow-condensed",
        ]) {
          this.emitFile({
            type: "asset",
            fileName: "fonts/" + font.split("/")[1] + "-LICENSE.txt",
            source: readFileSync("node_modules/" + font + "/LICENSE"),
          });
        }
        await Promise.all(
          logos.map(async (name) =>
            this.emitFile({
              type: "asset",
              fileName: logoPath(name),
              source: await thumbnail(name),
            }),
          ),
        );
      },
    },
    {
      name: "arena-logo-dev",
      configureServer(server) {
        const cache = new Map();
        server.middlewares.use((req, res, next) => {
          const file = logos.find((name) => "/" + logoPath(name) === req.url);
          if (!file) return next();
          if (!cache.has(file)) cache.set(file, thumbnail(file));
          cache.get(file).then((data) => {
            res.setHeader("Content-Type", "image/webp");
            res.end(data);
          }, next);
        });
      },
    },
    {
      name: "arena-first-paint",
      enforce: "pre",
      transformIndexHtml: {
        order: "pre",
        handler(html) {
          const css = ["src/landing.css", "src/components/brand.css"]
            .map((file) => readFileSync(file, "utf8"))
            .join("\n");
          return html.replace("/* first-paint */", () => css);
        },
      },
      // Bare Vite test servers still get the styles via the regular import.
      transform(code, id) {
        if (id.endsWith("/src/styles.css"))
          return code.replace('@import "./landing.css";', "");
      },
    },
    {
      name: "arena-home",
      transformIndexHtml: { order: "post", handler: firstScreen },
    },
    { name: "arena-dev-server", configureServer: ensureGameServer },
  ],
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/socket.io": { target: backend, ws: true },
      "/api": { target: backend },
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
