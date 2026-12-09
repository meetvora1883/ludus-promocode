/**
 * Example root start.js for running Family Manager (24/7) + Ludus Promo Auto-Claimer together.
 *
 * Folder structure on your server:
 *   /your-server-root/
 *     ├── start.js              (copy this file there)
 *     ├── family-manager/       (your existing Family Manager bot + web app)
 *     └── ludus/                (all files from this ludus-promocode repo)
 *
 * Separate Discord Bot env vars (so Ludus never conflicts with Family Manager's DISCORD_TOKEN):
 *   LUDUS_DISCORD_BOT_TOKEN=your_ludus_bot_token
 *   LUDUS_DISCORD_CHANNEL_ID=your_ludus_channel_id
 *
 * ---------------------------------------------------------------------------
 * OPTION A: Your Family Manager exports an Express `app` (recommended)
 * ---------------------------------------------------------------------------
 *   const familyApp = require("./family-manager/app"); // your existing Express app
 *   const { startLudus } = require("./ludus/server");
 *
 *   const ludus = startLudus({ listen: false, basePath: "/ludus" });
 *
 *   // Redirect /ludus -> /ludus/ and mount Ludus without changing any Family Manager routes
 *   familyApp.use((req, res, next) => {
 *     if (req.url === "/ludus" || req.url.startsWith("/ludus/") || req.url.startsWith("/ludus?")) {
 *       return ludus.handleRequest(req, res);
 *     }
 *     next();
 *   });
 *
 * ---------------------------------------------------------------------------
 * OPTION B: Family Manager runs its own HTTP server on an internal port (e.g. 3000)
 *           and start.js routes public traffic: /ludus* -> Ludus (3456), * -> Family Manager (3000)
 * ---------------------------------------------------------------------------
 */
const http = require("http");
const { startLudus } = require("./ludus/server");

const PUBLIC_PORT = Number(process.env.PORT) || 8080;
const FAMILY_PORT = Number(process.env.FAMILY_PORT) || 3000;
const LUDUS_PORT = Number(process.env.LUDUS_PORT) || 3456;

// 1. Start Family Manager first (keep its own URLs & Discord bot unchanged)
// Adjust this path to your Family Manager's main file:
require("./family-manager/index.js");

// 2. Start Ludus on internal port 3456 mounted at /ludus
startLudus({ port: LUDUS_PORT, basePath: "/ludus" });

// 3. Public router on PUBLIC_PORT:
//    - /ludus and /ludus/* -> Ludus (127.0.0.1:3456)
//    - everything else      -> Family Manager (127.0.0.1:3000)
function proxyTo(targetPort, req, res) {
  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port: targetPort,
      path: req.url,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on("error", (err) => {
    res.writeHead(502);
    res.end(`Upstream error: ${err.message}`);
  });
  req.pipe(proxyReq);
}

http
  .createServer((req, res) => {
    if (req.url === "/ludus" || req.url.startsWith("/ludus/") || req.url.startsWith("/ludus?")) {
      return proxyTo(LUDUS_PORT, req, res);
    }
    return proxyTo(FAMILY_PORT, req, res);
  })
  .listen(PUBLIC_PORT, () => {
    console.log(`Router listening on http://0.0.0.0:${PUBLIC_PORT}`);
    console.log(`- Family Manager -> http://0.0.0.0:${PUBLIC_PORT}/`);
    console.log(`- Ludus Promo    -> http://0.0.0.0:${PUBLIC_PORT}/ludus/`);
  });
