const http = require("http");
const fs = require("fs");
const path = require("path");

// ============================================================================
// CONFIGURATION (Edit these values or set matching environment variables)
// ============================================================================
const CONFIG = {
  HOST: process.env.LUDUS_HOST || process.env.HOST || "0.0.0.0", // Server IP to bind ("0.0.0.0" = all interfaces)
  PORT: Number(process.env.LUDUS_PORT || process.env.PORT) || 3456, // Server Port
  BASE_PATH: process.env.LUDUS_BASE_PATH || process.env.BASE_PATH || "", // e.g. "" or "/ludus"
  CHECK_INTERVAL_MINUTES: Number(process.env.LUDUS_CHECK_MINUTES) || 10, // Auto-check interval in minutes
  REQUEST_DELAY_MS: Number(process.env.LUDUS_REQUEST_DELAY_MS) || 350, // Delay between claims (ms)
  RATE_LIMIT_WAIT_MS: Number(process.env.LUDUS_RATE_LIMIT_WAIT_MS) || 5000, // Wait on status 9 (ms)
  DISCORD_CHANNEL_ID: process.env.LUDUS_DISCORD_CHANNEL_ID || "",
  DISCORD_BOT_TOKEN: process.env.LUDUS_DISCORD_BOT_TOKEN || "",
  POCKETGAMER_URL: "https://www.pocketgamer.com/ludus-merge-battle-arena/codes/",
  LUDUS_APPLY_URL: "https://game.ludus-app.com/site/promocodes/apply",
  DATABASE_DIR: path.join(__dirname, "database"),
  PUBLIC_DIR: path.join(__dirname, "public"),
};
// ============================================================================

const HOST = CONFIG.HOST;
const PORT = CONFIG.PORT;
const DEFAULT_BASE_PATH = normalizeBasePath(CONFIG.BASE_PATH);
const CHECK_INTERVAL_MS = CONFIG.CHECK_INTERVAL_MINUTES * 60 * 1000;
const BASE_REQUEST_DELAY_MS = CONFIG.REQUEST_DELAY_MS;
const RATE_LIMIT_WAIT_MS = CONFIG.RATE_LIMIT_WAIT_MS;
const POCKETGAMER_URL = CONFIG.POCKETGAMER_URL;
const LUDUS_APPLY_URL = CONFIG.LUDUS_APPLY_URL;

const DATA_DIR = CONFIG.DATABASE_DIR;
const LEGACY_DATA_FILE = path.join(__dirname, "data.json");
const DATA_FILE = path.join(DATA_DIR, "data.json");
const PUBLIC_DIR = CONFIG.PUBLIC_DIR;

function normalizeBasePath(p) {
  const s = String(p || "").trim().replace(/\/+$/, "");
  if (!s || s === "/") return "";
  return s.startsWith("/") ? s : `/${s}`;
}

const STATUS_MESSAGES = {
  0: "Claimed! Sent to in-game mailbox",
  1: "Wrong promo code",
  2: "Redeem limit reached",
  3: "Promo code expired",
  4: "Already redeemed",
  5: "Arena requirement not met ({arena})",
  6: "Arena requirement too high ({arena})",
  7: "Promo code restricted",
  8: "Player ID not found",
  9: "Rate limited (too many requests)",
};

// Statuses that should NOT be retried for a given (playerId, code)
const TERMINAL_STATUSES = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]);
// Statuses that mean the code itself is dead for ALL players
const GLOBAL_DEAD_STATUSES = new Set([1, 2, 3, 7]);

function defaultData() {
  return {
    players: [], // [{ id: "123456789", label: "Me", addedAt: "..." }]
    codes: {}, // { CODE: { code, source, addedAt, reward, globalStatus? } }
    deletedCodes: [], // Codes deleted by user so startup/auto-check won't re-add them
    claims: {}, // { `${playerId}:${code}`: { playerId, code, status, message, updatedAt } }
    history: [], // [{ id, playerId, playerName, code, status, message, source, claimedAt }]
    discord: {
      channelId: CONFIG.DISCORD_CHANNEL_ID,
      botToken: CONFIG.DISCORD_BOT_TOKEN,
      lastMessageId: "",
    },
    lastCheckAt: null,
    nextCheckAt: null,
  };
}

function loadData() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    // Migrate legacy root data.json -> database/data.json if present
    if (!fs.existsSync(DATA_FILE) && fs.existsSync(LEGACY_DATA_FILE)) {
      fs.copyFileSync(LEGACY_DATA_FILE, DATA_FILE);
    }
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, "utf-8");
      const parsed = JSON.parse(raw);
      return { ...defaultData(), ...parsed };
    }
  } catch (err) {
    console.error("Failed to load database/data.json:", err.message);
  }
  return defaultData();
}

function saveData(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), "utf-8");
}

let state = loadData();
let logs = [];
let isRunning = false;
let timerHandle = null;

function addLog(level, message) {
  const entry = {
    time: new Date().toISOString(),
    level,
    message,
  };
  logs.unshift(entry);
  if (logs.length > 200) logs.length = 200;
  console.log(`[${entry.time}] [${level.toUpperCase()}] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidPlayerId(id) {
  return /^[0-9]{1,9}$/.test(String(id || "").trim());
}

function isValidPromoCode(code) {
  return /^[A-Za-z0-9]{6,12}$/.test(String(code || "").trim());
}

function formatStatusMessage(status, data) {
  let msg = STATUS_MESSAGES[status] || `Unknown status (${status})`;
  if (data && typeof data === "object") {
    for (const key of Object.keys(data)) {
      msg = msg.replace(`{${key}}`, data[key]);
    }
  }
  return msg;
}

/**
 * Fetch active Ludus promo codes from PocketGamer.
 * Extracts only the Active section (before Expired).
 */
async function fetchPocketGamerCodes() {
  const res = await fetch(POCKETGAMER_URL, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) {
    throw new Error(`PocketGamer HTTP ${res.status} ${res.statusText}`);
  }
  const html = await res.text();

  // Narrow down to the Active section before Expired
  const activeMatch = html.match(/Active Ludus promo codes[\s\S]*?(?=<h3>\s*Expired|<h2[^>]*>\s*Expired|<h3>Expired)/i);
  const section = activeMatch ? activeMatch[0] : "";
  if (!section) {
    throw new Error("Could not locate 'Active Ludus promo codes' section on PocketGamer");
  }

  const found = [];
  const liRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let match;
  while ((match = liRegex.exec(section)) !== null) {
    const liHtml = match[1];
    // Strip tags & decode common entities
    const text = liHtml
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\s+/g, " ")
      .trim();

    // Code is usually at the start before "-" or "–"
    const codeMatch = text.match(/^([A-Za-z0-9]{6,12})\b/);
    if (codeMatch) {
      const code = codeMatch[1].toUpperCase();
      const reward = text.slice(codeMatch[0].length).replace(/^[\s\-–:]+/, "").trim();
      found.push({ code, reward });
    }
  }
  return found;
}

function upsertCodes(codeItems, source) {
  let newlyAdded = 0;
  const now = new Date().toISOString();
  const deletedSet = new Set(state.deletedCodes || []);

  for (const item of codeItems) {
    const code = item.code.trim().toUpperCase();
    if (!isValidPromoCode(code)) continue;

    // If manually pasted, allow re-adding even if previously deleted
    if (source === "manual" && deletedSet.has(code)) {
      state.deletedCodes = (state.deletedCodes || []).filter((c) => c !== code);
      deletedSet.delete(code);
    }

    // Never re-add user-deleted codes from PocketGamer auto-checks
    if (deletedSet.has(code)) continue;

    if (!state.codes[code]) {
      state.codes[code] = {
        code,
        source,
        reward: item.reward || "",
        addedAt: now,
      };
      newlyAdded++;
    } else if (item.reward && !state.codes[code].reward) {
      state.codes[code].reward = item.reward;
    }
  }
  if (newlyAdded > 0 || source === "manual") saveData(state);
  return newlyAdded;
}

async function claimOne(playerId, code) {
  const url = `${LUDUS_APPLY_URL}?id=${encodeURIComponent(playerId)}&code=${encodeURIComponent(code)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      Accept: "application/json, text/plain, */*",
      Referer: "https://game.ludus-app.com/static/promocodes/",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  const json = await res.json();
  return json;
}

async function processPendingClaims() {
  const players = state.players;
  const codes = Object.keys(state.codes);

  if (players.length === 0) {
    addLog("info", "No Player IDs configured yet. Add a Player ID to start claiming.");
    return;
  }
  if (codes.length === 0) {
    addLog("info", "No promo codes in queue.");
    return;
  }

  let attempted = 0;
  let currentDelay = BASE_REQUEST_DELAY_MS;

  for (const code of codes) {
    const codeObj = state.codes[code];
    if (codeObj && GLOBAL_DEAD_STATUSES.has(codeObj.globalStatus)) {
      continue;
    }

    for (const player of players) {
      if (codeObj && GLOBAL_DEAD_STATUSES.has(codeObj.globalStatus)) {
        break;
      }
      const key = `${player.id}:${code}`;
      const existing = state.claims[key];
      if (existing && TERMINAL_STATUSES.has(existing.status)) {
        continue;
      }

      if (attempted > 0) {
        await sleep(currentDelay);
      }
      attempted++;

      try {
        let result = await claimOne(player.id, code);
        let status = Number(result?.status);

        // If rate-limited (status 9), back off once and retry
        if (status === 9) {
          const label = player.label ? `${player.label} (${player.id})` : player.id;
          addLog("warn", `[${label}] ${code}: Rate limited — waiting 5s and retrying...`);
          await sleep(RATE_LIMIT_WAIT_MS);
          currentDelay = Math.min(currentDelay + 500, 3000);
          result = await claimOne(player.id, code);
          status = Number(result?.status);
        }

        const message = formatStatusMessage(status, result?.data);

        const nowIso = new Date().toISOString();
        state.claims[key] = {
          playerId: player.id,
          code,
          status: Number.isNaN(status) ? -1 : status,
          message,
          updatedAt: nowIso,
        };

        state.history = state.history || [];
        state.history.unshift({
          id: `${nowIso}-${player.id}-${code}`,
          playerId: player.id,
          playerName: player.label || "",
          code,
          status: Number.isNaN(status) ? -1 : status,
          message,
          source: codeObj?.source || "unknown",
          claimedAt: nowIso,
        });
        if (state.history.length > 2000) state.history.length = 2000;

        // If code is globally dead (expired/wrong/limit reached/restricted), mark for all players
        if (GLOBAL_DEAD_STATUSES.has(status) && codeObj) {
          codeObj.globalStatus = status;
          for (const other of players) {
            const otherKey = `${other.id}:${code}`;
            if (!state.claims[otherKey]) {
              state.claims[otherKey] = {
                playerId: other.id,
                code,
                status,
                message,
                updatedAt: nowIso,
              };
            }
          }
        }

        saveData(state);

        const label = player.label ? `${player.label} (${player.id})` : player.id;
        if (status === 0) {
          addLog("success", `[${label}] ${code}: ${message}`);
        } else if (status === 9) {
          addLog("warn", `[${label}] ${code}: ${message} — pausing cycle.`);
          return;
        } else {
          addLog("info", `[${label}] ${code}: ${message}`);
        }
      } catch (err) {
        addLog("error", `[${player.id}] ${code}: Request failed (${err.message})`);
      }
    }
  }

  if (attempted === 0) {
    addLog("info", "All known promo codes are already processed for all Player IDs.");
  }
}

/**
 * Extract promo codes from a Discord message text.
 * Handles formats like:
 * - "Promo code: HELLHOUND"
 * - "Use promo code IWD2000" / "Activate the promo code 3RDBDAY"
 * - Standalone uppercase 6-12 char code lines (e.g. "CARRION", "TW8I6JHO3MM1")
 */
function extractCodesFromDiscordText(text) {
  if (!text) return [];
  const found = new Set();
  const ignore = new Set(["SERVER", "ANDROID", "DISCORD", "GLOBAL", "EVENTS", "REWARD", "REWARDS", "UPDATE"]);

  // 1. Explicit "promo code: CODE" or "promo code CODE" (require uppercase code token)
  const explicitRegex = /(?:promo\s*code\s*:?\s*|use\s+promo\s*code\s+|activate\s+(?:the\s+)?promo\s*code\s+)([A-Z0-9]{6,12})\b/gi;
  let m;
  while ((m = explicitRegex.exec(text)) !== null) {
    const raw = m[1];
    // Skip lowercase English words like "before", "section", "right"
    if (raw !== raw.toUpperCase()) continue;
    if (!ignore.has(raw) && isValidPromoCode(raw)) found.add(raw);
  }

  // 2. Standalone uppercase code lines (e.g. "CARRION", "1STSEASON", "TW8I6JHO3MM1")
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^[A-Z0-9]{6,12}$/.test(line) && !ignore.has(line)) {
      found.add(line);
    }
  }

  return Array.from(found).map((code) => ({ code, reward: "Discord" }));
}

async function fetchDiscordCodes() {
  const dc = state.discord || {};
  const channelId = String(dc.channelId || "").trim();
  const botToken = String(dc.botToken || "").trim();
  if (!channelId || !botToken) return null;

  const qs = dc.lastMessageId ? `?after=${encodeURIComponent(dc.lastMessageId)}&limit=50` : "?limit=50";
  const url = `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages${qs}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bot ${botToken}`,
      "User-Agent": "LudusPromoAutoClaimer/1.0",
    },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Discord API HTTP ${res.status}: ${errText.slice(0, 150)}`);
  }

  const messages = await res.json();
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }

  // Discord returns newest first; track highest snowflake ID
  let newestId = dc.lastMessageId || "0";
  const extracted = [];
  for (const msg of messages) {
    if (msg.id && BigInt(msg.id) > BigInt(newestId || "0")) {
      newestId = msg.id;
    }
    const parts = [msg.content || ""];
    if (Array.isArray(msg.embeds)) {
      for (const emb of msg.embeds) {
        if (emb.title) parts.push(emb.title);
        if (emb.description) parts.push(emb.description);
      }
    }
    for (const item of extractCodesFromDiscordText(parts.join("\n"))) {
      extracted.push(item);
    }
  }

  state.discord.lastMessageId = newestId;
  saveData(state);
  return extracted;
}

async function runCheckAndClaim(reason = "scheduled") {
  if (isRunning) {
    addLog("warn", "A check & claim cycle is already running.");
    return { started: false };
  }
  isRunning = true;
  state.lastCheckAt = new Date().toISOString();
  state.nextCheckAt = new Date(Date.now() + CHECK_INTERVAL_MS).toISOString();
  saveData(state);

  addLog("info", `Starting check & claim (${reason})...`);
  try {
    try {
      const scraped = await fetchPocketGamerCodes();
      const added = upsertCodes(scraped, "pocketgamer");
      addLog(
        "info",
        `PocketGamer check complete: ${scraped.length} active code(s) found, ${added} new.`
      );
    } catch (err) {
      addLog("error", `PocketGamer fetch failed: ${err.message}`);
    }

    if (state.discord && state.discord.channelId && state.discord.botToken) {
      try {
        const dcCodes = await fetchDiscordCodes();
        if (dcCodes !== null) {
          const addedDc = upsertCodes(dcCodes, "discord");
          addLog(
            "info",
            `Discord check complete: ${dcCodes.length} code(s) matched, ${addedDc} new.`
          );
        }
      } catch (err) {
        addLog("error", `Discord fetch failed: ${err.message}`);
      }
    } else if (state.discord && (state.discord.channelId || state.discord.botToken)) {
      addLog(
        "warn",
        `Discord check skipped: missing ${!state.discord.channelId ? "Channel ID" : "Bot Token"}.`
      );
    } else {
      addLog("info", "Discord check skipped (not configured).");
    }

    await processPendingClaims();
  } finally {
    isRunning = false;
    saveData(state);
  }
  return { started: true };
}

function startScheduler() {
  if (timerHandle) clearInterval(timerHandle);
  state.nextCheckAt = new Date(Date.now() + CHECK_INTERVAL_MS).toISOString();
  saveData(state);
  timerHandle = setInterval(() => {
    runCheckAndClaim("10-min auto check");
  }, CHECK_INTERVAL_MS);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1e6) {
        reject(new Error("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function handleRequest(req, res, basePath = DEFAULT_BASE_PATH) {
  const cleanBase = normalizeBasePath(basePath);
  const urlObj = new URL(req.url, "http://localhost");
  let pathname = urlObj.pathname;

  // Redirect /ludus -> /ludus/ so relative api/... paths resolve under /ludus/
  if (cleanBase && pathname === cleanBase) {
    res.writeHead(302, { Location: `${cleanBase}/${urlObj.search}` });
    return res.end();
  }
  if (cleanBase && pathname.startsWith(`${cleanBase}/`)) {
    pathname = pathname.slice(cleanBase.length) || "/";
  }

  try {
    if (pathname === "/api/state" && req.method === "GET") {
      const safeDiscord = {
        channelId: state.discord?.channelId || "",
        hasToken: Boolean(state.discord?.botToken),
        lastMessageId: state.discord?.lastMessageId || "",
      };
      return sendJson(res, 200, {
        ...state,
        discord: safeDiscord,
        isRunning,
        logs,
      });
    }

    if (pathname === "/api/discord" && req.method === "POST") {
      const body = await readJsonBody(req);
      const channelId = String(body.channelId || "").trim();
      const botToken = String(body.botToken || "").trim();

      if (body.clearAll) {
        state.discord = { channelId: "", botToken: "", lastMessageId: "" };
        saveData(state);
        addLog("info", "Cleared Discord settings.");
        return sendJson(res, 200, { ok: true, cleared: true });
      }

      if (!channelId) {
        return sendJson(res, 400, { error: "Please enter a Discord Channel ID." });
      }
      if (!/^\d{15,22}$/.test(channelId)) {
        return sendJson(res, 400, { error: "Channel ID must be a 15-22 digit numeric Discord ID." });
      }

      state.discord = state.discord || {};
      if (!botToken && !state.discord.botToken) {
        return sendJson(res, 400, { error: "Please enter a Discord Bot Token." });
      }

      const channelChanged = state.discord.channelId !== channelId;
      state.discord.channelId = channelId;
      if (botToken) {
        state.discord.botToken = botToken;
      }
      if (channelChanged) {
        state.discord.lastMessageId = "";
      }
      saveData(state);
      addLog("info", `Saved Discord settings (Channel: ${channelId}).`);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/players" && req.method === "POST") {
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const label = String(body.label || "").trim().slice(0, 40);
      if (!isValidPlayerId(id)) {
        return sendJson(res, 400, { error: "Player ID must be 1 to 9 digits." });
      }
      if (state.players.some((p) => p.id === id)) {
        return sendJson(res, 409, { error: "Player ID already exists." });
      }
      state.players.push({ id, label, addedAt: new Date().toISOString() });
      saveData(state);
      addLog("info", `Added Player ID: ${label ? `${label} (${id})` : id}`);
      // Auto-claim existing codes for this new ID in the background
      if (!isRunning) {
        isRunning = true;
        processPendingClaims().finally(() => {
          isRunning = false;
          saveData(state);
        });
      }
      return sendJson(res, 201, { ok: true, players: state.players });
    }

    if (pathname.startsWith("/api/players/") && req.method === "DELETE") {
      const id = decodeURIComponent(pathname.slice("/api/players/".length));
      state.players = state.players.filter((p) => p.id !== id);
      saveData(state);
      addLog("info", `Removed Player ID: ${id}`);
      return sendJson(res, 200, { ok: true, players: state.players });
    }

    if (pathname === "/api/codes" && req.method === "POST") {
      const body = await readJsonBody(req);
      const raw = String(body.codes || "");
      const tokens = raw
        .split(/[\s,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const valid = tokens.filter(isValidPromoCode);
      const invalid = tokens.filter((t) => !isValidPromoCode(t));
      if (valid.length === 0) {
        return sendJson(res, 400, {
          error: "No valid promo codes found (must be 6-12 letters/numbers).",
        });
      }
      const added = upsertCodes(
        valid.map((code) => ({ code, reward: "Manual paste" })),
        "manual"
      );
      addLog("info", `Pasted ${valid.length} code(s) (${added} new). Starting claim...`);

      if (!isRunning) {
        isRunning = true;
        processPendingClaims().finally(() => {
          isRunning = false;
          saveData(state);
        });
      }
      return sendJson(res, 200, { ok: true, valid, invalid, added });
    }

    if (pathname === "/api/codes/clear-dead" && req.method === "POST") {
      state.deletedCodes = state.deletedCodes || [];
      const deletedSet = new Set(state.deletedCodes);
      let removedCount = 0;

      for (const code of Object.keys(state.codes)) {
        const c = state.codes[code];
        const hasDeadClaim = Object.values(state.claims).some(
          (cl) => cl.code === code && GLOBAL_DEAD_STATUSES.has(cl.status)
        );
        if (GLOBAL_DEAD_STATUSES.has(c.globalStatus) || hasDeadClaim) {
          delete state.codes[code];
          if (!deletedSet.has(code)) {
            state.deletedCodes.push(code);
            deletedSet.add(code);
          }
          for (const key of Object.keys(state.claims)) {
            if (key.endsWith(`:${code}`)) delete state.claims[key];
          }
          removedCount++;
        }
      }
      saveData(state);
      addLog("info", `Cleared ${removedCount} expired/invalid promo code(s) permanently.`);
      return sendJson(res, 200, { ok: true, removedCount });
    }

    if (pathname.startsWith("/api/codes/") && req.method === "DELETE") {
      const code = decodeURIComponent(pathname.slice("/api/codes/".length)).toUpperCase();
      delete state.codes[code];
      state.deletedCodes = state.deletedCodes || [];
      if (!state.deletedCodes.includes(code)) {
        state.deletedCodes.push(code);
      }
      for (const key of Object.keys(state.claims)) {
        if (key.endsWith(`:${code}`)) delete state.claims[key];
      }
      saveData(state);
      addLog("info", `Removed promo code (won't re-appear on startup): ${code}`);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/run-now" && req.method === "POST") {
      runCheckAndClaim("manual trigger");
      return sendJson(res, 200, { ok: true });
    }

    // Serve static files from public/
    const filePath =
      pathname === "/"
        ? path.join(PUBLIC_DIR, "index.html")
        : path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ""));

    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const mime =
        ext === ".html"
          ? "text/html; charset=utf-8"
          : ext === ".js"
          ? "application/javascript"
          : ext === ".css"
          ? "text/css"
          : "text/plain";
      res.writeHead(200, { "Content-Type": mime });
      return fs.createReadStream(filePath).pipe(res);
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

function startLudus(options = {}) {
  const host = options.host || HOST;
  const port = Number(options.port || PORT);
  const basePath = normalizeBasePath(options.basePath !== undefined ? options.basePath : DEFAULT_BASE_PATH);
  const listen = options.listen !== false;
  const deferStart = options.deferStart === true;

  let backgroundStarted = false;
  function startBackground() {
    if (backgroundStarted) return;
    backgroundStarted = true;
    addLog("info", `Ludus Promo Auto-Claimer ready (base path: ${basePath || "/"})`);
    startScheduler();
    runCheckAndClaim("startup");
  }

  if (!listen) {
    if (!deferStart) {
      startBackground();
    }
    return {
      handleRequest: (req, res) => handleRequest(req, res, basePath),
      startBackground,
      runCheckAndClaim,
    };
  }

  const server = http.createServer((req, res) => handleRequest(req, res, basePath));
  server.listen(port, host, () => {
    addLog("info", `Ludus Promo Auto-Claimer running at http://${host === "0.0.0.0" ? "localhost" : host}:${port}${basePath}/`);
    if (!deferStart) {
      startScheduler();
      runCheckAndClaim("startup");
    }
  });
  return { server, handleRequest: (req, res) => handleRequest(req, res, basePath), startBackground, runCheckAndClaim };
}

if (require.main === module) {
  startLudus();
}

module.exports = { startLudus, startScheduler, handleRequest, runCheckAndClaim };
