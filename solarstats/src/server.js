import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";
import cookieSession from "cookie-session";
import express from "express";
import helmet from "helmet";
import QRCode from "qrcode";
import webpush from "web-push";
import { WebSocketServer } from "ws";
import {
  authConfigured,
  authProviders,
  buildAuthUrl,
  handleAuthCallback,
  webauthnConfig,
} from "./auth.js";
import {
  getAdminEmail,
  isAdminEmail,
  getAuthSettings,
  getHistory,
  getLoadConfig,
  getShowPie,
  setShowPie,
  getTheme,
  setTheme,
  setDisplayTile,
  setSensorTops,
  tileViews,
  tilesMode,
  getChartConfig,
  setChartSeries,
  getChartHistory,
  getPieAdminRows,
  getPieSlots,
  setPieSlot,
  getLatestLoadsPower,
  setLoadSources,
  setPieExtra,
  setPieColor,
  addPieMerge,
  removePieMerge,
  getUserById,
  getUserByEmail,
  insertSample,
  listPasskeysForUser,
  listUsers,
  openDatabase,
  pruneOldSamples,
  repairDeadSamples,
  setAuthSettings,
  setUserStatus,
  upsertMicrosoftUser,
  ensureApprovedUser,
  deletePasskey,
  listDevicesForViewer,
  listAllDevices,
  setDeviceAcl,
  setDeviceDisplayName,
  setGroupExposure,
  getDevice,
  enqueueDeviceCommand,
  claimPendingCommands,
  completeDeviceCommand,
  getDeviceCommand,
  listTrackedEntityIds,
  countDevices,
  setDeviceAlert,
  getActiveAlerts,
  getMeta,
  setMeta,
  getVapidKeys,
  setVapidKeys,
  savePushSubscription,
  removePushSubscription,
  listPushSubscriptions,
  hasNotifiedAlert,
  markAlertNotified,
  pruneAlertNotifications,
} from "./db.js";
import {
  authenticationOptions,
  registrationOptions,
  verifyAuthentication,
  verifyRegistration,
} from "./passkeys.js";
import {
  addSiteViewer,
  allowSiteAccess,
  canViewSite,
  denySiteAccess,
  isSiteAdmin,
  listAccessRequests,
  requestSiteAccess,
  listPublicSites,
  listSiteViewers,
  loadSites,
  removeSiteViewer,
  resolveRootSite,
  setLinkedSiteAdmin,
} from "./sites.js";
import {
  enqueueZbgwRestart,
  listZbgwEvents,
  listZbgwGateways,
  openZbgwDiagDb,
  receiveZbgwDiag,
} from "./zbgw_diag.js";
import { listHaFields, setFieldBinding } from "./ha_fields.js";
import { createCameraStore, registerCameraRoutes } from "./camera.js";
import { apiJsonErrors, hardenServer } from "./http-hardening.js";
import {
  createBaseSepoliaChain,
  createGarageWalletStore,
  deriveGarageRpId,
  garageConfigFromEnv,
  garageSettingsFromMeta,
  registerGarageRoutes,
} from "./garage.js";
import {
  CODE_ALPHABET,
  checkSiteName,
  claimPairing,
  normalizeCode,
  pollPairing,
  slugFromName,
  startPairing,
  updateSiteProfile,
} from "./pairing.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const INGEST_SECRET = process.env.INGEST_SECRET || "";
const DB_PATH = process.env.DB_PATH || "./data/solarstats.db";
const HISTORY_RETENTION_DAYS = Number(process.env.HISTORY_RETENTION_DAYS || 2);
const SESSION_SECRET = process.env.SESSION_SECRET || "dev-insecure-session-secret";

/** ~4 months — stay signed in + login-method UX markers. */
const LONG_COOKIE_MS = 120 * 24 * 60 * 60 * 1000;
const HAS_PASSKEY_COOKIE = "solarstats_pk";
const HAS_MS_COOKIE = "solarstats_ms";

const ZBGW_DIAG_TOKEN = process.env.ZBGW_DIAG_TOKEN || "zbgw-anon-v1";
const ZBGW_DIAG_DB_PATH = process.env.ZBGW_DIAG_DB_PATH || "./data/zbgw_diag.db";
const ZBGW_FW_DIR = process.env.ZBGW_FW_DIR || path.join(__dirname, "..", "data", "fw");
const ZBGW_FW_FILE = "zigbee-gateway.bin";
const ZBGW_FW_PATH = path.join(ZBGW_FW_DIR, ZBGW_FW_FILE);
const ZBGW_FW_PUBLIC = "/fw/zigbee-gateway.bin";
const ORIGIN = process.env.ORIGIN || "";
const ESP_APP_DESC_MAGIC = Buffer.from([0x32, 0x54, 0xcd, 0xab]);

function parseEspFirmware(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 256 || buf[0] !== 0xe9) {
    return null;
  }
  let idx = 0;
  while (idx < buf.length - 80) {
    idx = buf.indexOf(ESP_APP_DESC_MAGIC, idx);
    if (idx < 0) {
      return null;
    }
    const version = buf.subarray(idx + 16, idx + 48).toString("utf8").replace(/\0+$/, "");
    const name = buf.subarray(idx + 48, idx + 80).toString("utf8").replace(/\0+$/, "");
    if (name === "zigbee-gateway" && version) {
      return { version, name };
    }
    idx += 1;
  }
  return null;
}

function zbgwFwMeta() {
  if (!fs.existsSync(ZBGW_FW_PATH)) {
    return { present: false, publicPath: ZBGW_FW_PUBLIC };
  }
  const st = fs.statSync(ZBGW_FW_PATH);
  const parsed = parseEspFirmware(fs.readFileSync(ZBGW_FW_PATH));
  return {
    present: true,
    size: st.size,
    mtime: st.mtime.toISOString(),
    version: parsed?.version || null,
    publicPath: ZBGW_FW_PUBLIC,
    publicUrl: ORIGIN ? `${ORIGIN}${ZBGW_FW_PUBLIC}` : ZBGW_FW_PUBLIC,
  };
}
const zbgwDiag = openZbgwDiagDb(ZBGW_DIAG_DB_PATH);
const diagHits = new Map();

const db = openDatabase(DB_PATH);

// Generate or load VAPID keys for Web Push
let vapidKeys = getVapidKeys(db);
if (!vapidKeys) {
  console.log("Generating VAPID keys for Web Push...");
  vapidKeys = webpush.generateVAPIDKeys();
  setVapidKeys(db, vapidKeys);
  console.log("VAPID keys generated and saved");
}
webpush.setVapidDetails(
  "mailto:" + (getAdminEmail() || "admin@example.com"),
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

const sites = loadSites({
  authDb: db,
  defaultDbPath: DB_PATH,
  defaultSecret: INGEST_SECRET,
});
const rootSite = resolveRootSite(sites, process.env.DEFAULT_SITE);
for (const site of sites.values()) {
  const repaired = repairDeadSamples(site.db);
  if (repaired.deleted) {
    console.warn(
      `startup ${site.slug}: removed ${repaired.deleted} zeroed/unavailable sample(s); latest=${repaired.latest?.ts || "none"}`,
    );
  }
  
  // Prune old samples at startup
  console.log(`startup ${site.slug}: pruning samples older than ${HISTORY_RETENTION_DAYS} days...`);
  const pruned = pruneOldSamples(site.db, HISTORY_RETENTION_DAYS);
  if (pruned > 0) {
    console.log(`startup ${site.slug}: pruned ${pruned} old samples`);
  }
}

function getSite(slug) {
  return sites.get(String(slug || "home").toLowerCase()) || null;
}

function siteFromRequest(req) {
  const raw = req.params.slug || req.query.site || "home";
  return getSite(raw);
}
const app = express();
const publicDir = path.join(__dirname, "..", "public");

app.set("trust proxy", 1);
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "script-src": [
          "'self'",
          "https://cdn.jsdelivr.net",
          "https://unpkg.com",
        ],
        "style-src": ["'self'", "https://fonts.googleapis.com", "'unsafe-inline'"],
        "font-src": ["'self'", "https://fonts.gstatic.com"],
        "connect-src": ["'self'", "ws:", "wss:", "https://unpkg.com", "https://cdn.jsdelivr.net"],
        "img-src": ["'self'", "data:"],
      },
    },
  }),
);
app.use(express.json({ limit: "2mb" }));

function cookieSecure() {
  return (
    process.env.COOKIE_SECURE === "1" || process.env.NODE_ENV === "production"
  );
}

const sessionMiddleware = cookieSession({
  name: "solarstats_session",
  keys: [SESSION_SECRET],
  maxAge: LONG_COOKIE_MS,
  httpOnly: true,
  sameSite: "lax",
  secure: cookieSecure(),
});
app.use(sessionMiddleware);

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function appendCookie(res, name, value, { maxAgeSec } = {}) {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    `Max-Age=${maxAgeSec ?? Math.floor(LONG_COOKIE_MS / 1000)}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (cookieSecure()) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

function hasPasskeyCookie(req) {
  return parseCookies(req)[HAS_PASSKEY_COOKIE] === "1";
}

function hasMsCookie(req) {
  return parseCookies(req)[HAS_MS_COOKIE] === "1";
}

/** First-party only: HttpOnly + SameSite=Lax (+ Secure on HTTPS). Other sites cannot read it. */
function setHasPasskeyCookie(res) {
  appendCookie(res, HAS_PASSKEY_COOKIE, "1");
}

function setHasMsCookie(res) {
  appendCookie(res, HAS_MS_COOKIE, "1");
}

function clearHasMsCookie(res) {
  appendCookie(res, HAS_MS_COOKIE, "0", { maxAgeSec: 0 });
}

function ensureHasPasskeyCookie(req, res, user) {
  if (!user) return;
  if (listPasskeysForUser(db, user.id).length > 0) {
    setHasPasskeyCookie(res);
  }
}

function currentUser(req) {
  if (!req.session?.userId) return null;
  return getUserById(db, req.session.userId);
}

function setSessionUser(req, user) {
  req.session.userId = user.id;
  req.session.email = user.email;
  req.session.role = user.role;
  req.session.status = user.status;
}

function clearSession(req) {
  req.session = null;
}

function requireApproved(req, res, next) {
  const user = currentUser(req);
  if (!user) {
    if (req.path.startsWith("/api/")) {
      return res.status(401).json({ error: "unauthorized" });
    }
    return res.redirect("/login");
  }
  if (user.status === "pending") {
    if (req.path.startsWith("/api/")) {
      return res.status(403).json({ error: "pending_approval" });
    }
    return res.redirect("/pending");
  }
  if (user.status !== "approved") {
    if (req.path.startsWith("/api/")) {
      return res.status(403).json({ error: "denied" });
    }
    return res.redirect("/login?error=denied");
  }
  req.user = user;
  return next();
}

function requireAdmin(req, res, next) {
  requireApproved(req, res, () => {
    if (!isAdminEmail(req.user.email)) {
      return res.status(403).json({ error: "admin_only" });
    }
    req.site = sites.get("home");
    return next();
  });
}

function requireSiteAdmin(req, res, next) {
  requireApproved(req, res, () => {
    const site = siteFromRequest(req);
    if (!site) return res.status(404).json({ error: "unknown_site" });
    if (!isSiteAdmin(site, req.user.email)) {
      return res.status(403).json({ error: "admin_only" });
    }
    req.site = site;
    return next();
  });
}

function authorizeBearer(secret, req, res, next) {
  if (!secret) {
    return next();
  }
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token !== secret) {
    return res.status(401).json({ error: "unauthorized" });
  }
  return next();
}

function authorizeIngest(req, res, next) {
  req.site = sites.get("home");
  return authorizeBearer(req.site.secret, req, res, next);
}

function authorizeSiteIngest(req, res, next) {
  const site = getSite(req.params.slug);
  if (!site) {
    return res.status(404).json({ error: "unknown_site" });
  }
  req.site = site;
  return authorizeBearer(site.secret, req, res, next);
}

function pairCode(raw) {
  const code = normalizeCode(raw);
  if (code.length !== 5 || [...code].some((ch) => !CODE_ALPHABET.includes(ch))) return "";
  return code;
}

function publicOrigin(req) {
  const proto = req.get("x-forwarded-proto") || req.protocol;
  const host = req.get("x-forwarded-host") || req.get("host");
  return `${proto}://${host}`;
}

async function sendQrPng(res, target) {
  try {
    const png = await QRCode.toBuffer(target, {
      margin: 1,
      width: 320,
      errorCorrectionLevel: "M",
    });
    res.set("Cache-Control", "no-store");
    res.type("png").send(png);
  } catch (err) {
    console.error("qr failed:", err);
    res.status(500).end();
  }
}

function connectNext(value) {
  if (value === "/connect") return "/connect";
  if (typeof value !== "string" || !value.startsWith("/connect")) return "";
  let url;
  try {
    url = new URL(value, "http://solarstats.local");
  } catch {
    return "";
  }
  if (url.pathname !== "/connect") return "";
  const code = pairCode(url.searchParams.get("code"));
  return code ? `/connect?code=${code}` : "/connect";
}

function safeNext(value) {
  const connect = connectNext(value);
  if (connect) return connect;
  if (typeof value === "string" && /^\/[a-z0-9-]+$/.test(value)) {
    const site = getSite(value.slice(1));
    if (site && !site.default) return `/${site.slug}`;
  }
  return "";
}

function takeAfterLogin(req) {
  const after = req.session?.afterLogin;
  delete req.session.afterLogin;
  if (after === "create_passkey") return "/setup-passkey";
  const connect = connectNext(after);
  if (connect) return connect;
  if (typeof after === "string" && after.startsWith("/")) {
    const site = getSite(after.slice(1));
    if (site && !site.default) return `/${site.slug}`;
  }
  return "/";
}

function redirectAfterLogin(req, res) {
  return res.redirect(takeAfterLogin(req));
}

const pairHits = new Map();

function allowPairHit(key, limit) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const hits = (pairHits.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    pairHits.set(key, hits);
    return false;
  }
  hits.push(now);
  pairHits.set(key, hits);
  return true;
}

function requireSite(req, res, next) {
  const site = siteFromRequest(req);
  if (!site) {
    return res.status(404).json({ error: "unknown_site" });
  }
  if (req.user && !canViewSite(db, site, req.user.email)) {
    return res.status(403).json({ error: "forbidden" });
  }
  req.site = site;
  return next();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sendAccessDenied(res, site, user) {
  const pending = listAccessRequests(db, site.slug).some(
    (row) => row.email.toLowerCase() === String(user.email).toLowerCase(),
  );
  const template = fs.readFileSync(path.join(publicDir, "access.html"), "utf8");
  const html = template
    .replaceAll("{{SITE_SLUG}}", escapeHtml(site.slug))
    .replaceAll("{{SITE_NAME}}", escapeHtml(site.name))
    .replaceAll("{{EMAIL}}", escapeHtml(user.email))
    .replaceAll("{{APPLIED}}", pending ? "1" : "0");
  res.status(403).type("html").send(html);
}

function siteByInstallationName(raw) {
  const name = String(Array.isArray(raw) ? raw[0] : raw || "").trim();
  if (!name || name.length > 80) return null;
  const lower = name.toLowerCase();
  for (const site of sites.values()) {
    if (!site || site.slug === "home") continue;
    if (String(site.name || "").trim().toLowerCase() === lower) return site;
  }
  const slug = slugFromName(name);
  const bySlug = slug ? getSite(slug) : null;
  if (bySlug && bySlug.slug !== "home") return bySlug;
  return null;
}

async function sendHelp(req, res) {
  const template = fs.readFileSync(path.join(publicDir, "help.html"), "utf8");
  const site = siteByInstallationName(req.query.name);
  if (!site) {
    const requested = String(Array.isArray(req.query.name) ? req.query.name[0] : req.query.name || "").trim();
    const message = requested
      ? `No installation named ${escapeHtml(requested)} was found.`
      : "That installation was not found.";
    const html = template
      .replaceAll("{{THEME_CLASS}}", "")
      .replaceAll("{{SITE_NAME}}", "Help")
      .replaceAll("{{HELP_BODY}}", `<article class="panel help-panel"><p>${message}</p></article>`);
    return res.status(404).type("html").send(html);
  }
  const theme = getTheme(site.db);
  const url = `${publicOrigin(req)}/${site.slug}`;
  const qr = await QRCode.toDataURL(url, {
    margin: 1,
    width: 320,
    errorCorrectionLevel: "M",
  });
  const body = `<article class="panel help-panel"><img src="${escapeHtml(qr)}" alt="QR code for ${escapeHtml(site.name)}" width="280" height="280" /><p>Scan the QR or <a href="${escapeHtml(url)}">click the link</a> for the display page for this installation.</p></article>`;
  const html = template
    .replaceAll("{{THEME_CLASS}}", theme === "standard" ? "" : `theme-${theme}`)
    .replaceAll("{{SITE_NAME}}", escapeHtml(site.name))
    .replaceAll("{{HELP_BODY}}", body);
  res.type("html").send(html);
}

function sendDashboard(res, site) {
  const template = fs.readFileSync(path.join(publicDir, "solarstats.html"), "utf8");
  const theme = getTheme(site.db);
  const html = template
    .replaceAll("{{SITE_SLUG}}", site.slug)
    .replaceAll("{{SITE_NAME}}", site.name)
    .replaceAll("{{THEME_CLASS}}", theme === "standard" ? "" : `theme-${theme}`);
  res.type("html").send(html);
}

// --- Public auth pages / routes ---

app.get("/login", (req, res) => {
  const user = currentUser(req);
  if (user?.status === "approved") return res.redirect("/");
  if (user?.status === "pending") return res.redirect("/pending");

  const hasPk = hasPasskeyCookie(req);
  const hasMs = hasMsCookie(req);
  const template = fs.readFileSync(path.join(publicDir, "login.html"), "utf8");
  const html = template
    .replaceAll("{{HAS_PASSKEY}}", hasPk ? "1" : "0")
    .replaceAll("{{HAS_MS}}", hasMs ? "1" : "0");
  res.type("html").send(html);
});

app.get("/pending", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect("/login");
  if (user.status === "approved") return res.redirect("/");
  if (user.status === "denied") return res.redirect("/login?error=denied");
  res.sendFile(path.join(publicDir, "pending.html"));
});

app.get("/admin", requireApproved, (req, res) => {
  const site = siteFromRequest(req);
  if (!site) return res.status(404).type("text").send("Unknown site");
  if (!isSiteAdmin(site, req.user.email)) {
    return res.status(403).type("text").send("Admin only for this home");
  }
  res.sendFile(path.join(publicDir, "admin.html"));
});

async function finishOidcLogin(provider, req, res) {
  try {
    const profile = await handleAuthCallback(provider, req, req.session);
    const { user, outcome } = upsertMicrosoftUser(db, {
      email: profile.email,
      displayName: profile.displayName,
    });

    if (outcome === "registration_closed") {
      clearSession(req);
      return res.redirect("/login?error=registration_closed");
    }
    if (!user || outcome === "denied") {
      clearSession(req);
      return res.redirect("/login?error=denied");
    }

    setSessionUser(req, user);
    if (provider === "microsoft") setHasMsCookie(res);
    if (user.status === "pending") return res.redirect("/pending");

    ensureHasPasskeyCookie(req, res, user);

    return redirectAfterLogin(req, res);
  } catch (err) {
    console.error(`${provider} callback failed:`, err);
    clearSession(req);
    return res.redirect("/login?error=auth_callback");
  }
}

// Callbacks before /auth/:provider so "/auth/callback" is not swallowed.
app.get("/auth/callback/microsoft", (req, res) => finishOidcLogin("microsoft", req, res));
app.get("/auth/callback/google", (req, res) => finishOidcLogin("google", req, res));
app.get("/auth/callback/apple", (req, res) => finishOidcLogin("apple", req, res));
app.post(
  "/auth/callback/apple",
  express.urlencoded({ extended: false }),
  (req, res) => {
    const q = new URLSearchParams({ ...req.query, ...req.body });
    req.url = `/auth/callback/apple?${q.toString()}`;
    return finishOidcLogin("apple", req, res);
  },
);
app.get("/auth/callback", (req, res) => finishOidcLogin("microsoft", req, res));

app.get("/auth/:provider", async (req, res) => {
  const provider = String(req.params.provider || "");
  if (!["microsoft", "google", "apple"].includes(provider)) {
    return res.status(404).send("Unknown provider");
  }
  try {
    const providers = authProviders();
    if (!providers[provider]) {
      return res
        .status(503)
        .send(`${provider} sign-in is not configured on the server.`);
    }
    if (req.query.intent === "create_passkey") {
      req.session.afterLogin = "create_passkey";
    }
    const next = safeNext(req.query.next);
    if (next) req.session.afterLogin = next;
    const url = await buildAuthUrl(provider, req.session);
    res.redirect(url.href);
  } catch (err) {
    console.error(`${provider} auth start failed:`, err);
    res.redirect("/login?error=auth_start");
  }
});

app.get("/create-passkey", (req, res) => {
  res.sendFile(path.join(publicDir, "create-passkey.html"));
});

app.get("/setup-passkey", requireApproved, (_req, res) => {
  res.sendFile(path.join(publicDir, "setup-passkey.html"));
});

app.get("/api/auth/providers", (_req, res) => {
  res.json({ configured: authConfigured(), providers: authProviders() });
});

app.post("/logout", (req, res) => {
  const next = safeNext(req.query.next || req.body?.next);
  clearSession(req);
  res.redirect(next ? `/login?next=${encodeURIComponent(next)}` : "/login");
});

app.get("/api/me", (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  const settings = getAuthSettings(db);
  // Existing users who already have a passkey but no marker cookie yet.
  if (!hasPasskeyCookie(req)) {
    ensureHasPasskeyCookie(req, res, user);
  } else if (listPasskeysForUser(db, user.id).length > 0) {
    // Refresh Max-Age while they use the site.
    setHasPasskeyCookie(res);
  }
  res.json({
    id: user.id,
    email: user.email,
    role: user.role,
    status: user.status,
    displayName: user.display_name,
    isAdmin: isSiteAdmin(siteFromRequest(req) || sites.get("home"), user.email),
    isHomeAdmin: isAdminEmail(user.email),
    hasPasskeyCookie: hasPasskeyCookie(req) || listPasskeysForUser(db, user.id).length > 0,
    settings: {
      allowPasskeyEnrollment: settings.allowPasskeyEnrollment,
    },
    passkeys: listPasskeysForUser(db, user.id).map((p) => ({
      id: p.id,
      createdAt: p.created_at,
    })),
    webauthn: webauthnConfig(),
    authConfigured: authConfigured(),
  });
});

// --- Passkeys ---

/** Public: email + device passkey (no Google/Apple OAuth). */
app.post("/auth/passkey/enroll/options", async (req, res) => {
  try {
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();
    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "Valid email required" });
    }

    const existing = getUserByEmail(db, email);
    // Don't let strangers attach a passkey to an approved account that already has one.
    // First passkey is allowed even when approved (bootstrap without OAuth).
    if (existing?.status === "approved") {
      const passkeys = listPasskeysForUser(db, existing.id);
      const loggedIn = currentUser(req);
      if (passkeys.length > 0 && (!loggedIn || loggedIn.id !== existing.id)) {
        return res.status(403).json({
          error:
            "This account already has a passkey. Sign in with passkey or MS Authenticator, then add another from the dashboard.",
        });
      }
    }

    const { user, outcome } = upsertMicrosoftUser(db, { email, displayName: null });
    if (outcome === "registration_closed" || !user) {
      return res.status(403).json({ error: "New account registration is closed" });
    }
    if (user.status === "denied") {
      return res.status(403).json({ error: "Account access denied" });
    }

    const options = await registrationOptions(db, user, { allowPending: true });
    req.session.passkeyChallenge = options.challenge;
    req.session.passkeyEnrollUserId = user.id;
    res.json({
      options,
      status: user.status,
      email: user.email,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/auth/passkey/enroll/verify", async (req, res) => {
  try {
    const challenge = req.session.passkeyChallenge;
    const userId = req.session.passkeyEnrollUserId;
    if (!challenge || !userId) {
      return res.status(400).json({ error: "missing enrollment session" });
    }
    const user = getUserById(db, userId);
    if (!user) return res.status(400).json({ error: "unknown user" });

    const result = await verifyRegistration(db, user, req.body, challenge, {
      allowPending: true,
    });
    delete req.session.passkeyChallenge;
    delete req.session.passkeyEnrollUserId;

    setSessionUser(req, user);
    setHasPasskeyCookie(res);
    res.json({
      ...result,
      status: user.status,
      email: user.email,
      redirect: user.status === "approved" ? "/" : "/pending",
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/auth/passkey/register/options", requireApproved, async (req, res) => {
  try {
    const options = await registrationOptions(db, req.user);
    req.session.passkeyChallenge = options.challenge;
    res.json(options);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/auth/passkey/register/verify", requireApproved, async (req, res) => {
  try {
    const challenge = req.session.passkeyChallenge;
    if (!challenge) {
      return res.status(400).json({ error: "missing challenge" });
    }
    const result = await verifyRegistration(db, req.user, req.body, challenge);
    delete req.session.passkeyChallenge;
    setHasPasskeyCookie(res);
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/auth/passkey/login/options", async (req, res) => {
  try {
    const options = await authenticationOptions(db);
    req.session.passkeyChallenge = options.challenge;
    const next = safeNext(req.body?.next || req.query.next);
    if (next) req.session.afterLogin = next;
    res.json(options);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post("/auth/passkey/login/verify", async (req, res) => {
  try {
    const challenge = req.session.passkeyChallenge;
    if (!challenge) {
      return res.status(400).json({ error: "missing challenge" });
    }
    const { user } = await verifyAuthentication(db, req.body, challenge);
    delete req.session.passkeyChallenge;
    setSessionUser(req, user);
    setHasPasskeyCookie(res);
    clearHasMsCookie(res);
    res.json({ ok: true, email: user.email, redirect: takeAfterLogin(req) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete("/auth/passkey/:id", requireApproved, (req, res) => {
  const id = Number(req.params.id);
  const changes = deletePasskey(db, id, req.user.id);
  if (!changes) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
});

// --- Admin API ---

app.get("/api/admin/sites", requireAdmin, (_req, res) => {
  res.json({
    sites: [...sites.values()]
      .filter((site) => !site.default)
      .map((site) => ({ slug: site.slug, name: site.name, adminEmail: site.adminEmail || "" })),
  });
});

app.post("/api/admin/sites/:slug/admin", requireAdmin, (req, res) => {
  try {
    const site = setLinkedSiteAdmin(db, sites, req.params.slug, req.body?.email);
    ensureApprovedUser(db, { email: site.adminEmail, displayName: site.name });
    res.json({ site });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "admin_failed" });
  }
});

app.get("/api/admin/users", requireSiteAdmin, (req, res) => {
  const sdb = req.site.db;
  const homeAdmin = req.site.default && isAdminEmail(req.user.email);
  res.json({
    users: homeAdmin ? listUsers(db) : [],
    settings: homeAdmin ? getAuthSettings(db) : null,
    isHomeAdmin: homeAdmin,
    site: { slug: req.site.slug, name: req.site.name },
    loadConfig: getLoadConfig(sdb),
    pieRows: getPieAdminRows(sdb),
    pieSlots: getPieSlots(sdb),
    ...boardOptions(sdb),
  });
});

app.post("/api/admin/users/:id/status", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || "");
  if (!["approved", "denied", "pending"].includes(status)) {
    return res.status(400).json({ error: "invalid_status" });
  }
  const target = getUserById(db, id);
  if (!target) return res.status(404).json({ error: "not_found" });
  if (target.role === "admin" && status !== "approved") {
    return res.status(400).json({ error: "cannot_demote_admin" });
  }
  const user = setUserStatus(db, id, status);
  res.json({ user });
});

app.post("/api/admin/settings", requireSiteAdmin, (req, res) => {
  const sdb = req.site.db;
  const slug = req.site.slug;
  let settings = getAuthSettings(db);
  if (
    isAdminEmail(req.user.email) &&
    (req.body?.allowNewAccounts != null || req.body?.allowPasskeyEnrollment != null)
  ) {
    settings = setAuthSettings(db, {
      allowNewAccounts: req.body?.allowNewAccounts,
      allowPasskeyEnrollment: req.body?.allowPasskeyEnrollment,
    });
  }
  let loadConfig = getLoadConfig(sdb);
  if (req.body?.showPie != null) {
    setShowPie(sdb, !!req.body.showPie);
    broadcast({ type: "board", ...boardOptions(sdb) }, slug);
  }
  if (req.body?.theme != null) {
    setTheme(sdb, req.body.theme);
    broadcast({ type: "board", ...boardOptions(sdb) }, slug);
  }
  if (req.body?.chart?.key) {
    try {
      setChartSeries(sdb, req.body.chart.key, req.body.chart);
      broadcast({ type: "board", ...boardOptions(sdb) }, slug);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "chart_failed" });
    }
  }
  if (req.body?.displayTile?.entityId) {
    try {
      setDisplayTile(sdb, req.body.displayTile.entityId, !!req.body.displayTile.on);
      broadcast({ type: "board", ...boardOptions(sdb) }, slug);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "tile_failed" });
    }
  }
  if (req.body?.pieSlot && req.body.pieSlot.index != null) {
    try {
      setPieSlot(sdb, req.body.pieSlot.index, req.body.pieSlot);
      loadConfig = getLoadConfig(sdb);
      broadcast({ type: "loadConfig", loadConfig }, slug);
      broadcast({ type: "loadsPower", loadsPowerW: getLatestLoadsPower(sdb) }, slug);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "pie_slot_failed" });
    }
  }
  if (req.body?.loadSources) {
    setLoadSources(sdb, req.body.loadSources);
    loadConfig = getLoadConfig(sdb);
    broadcast({ type: "loadConfig", loadConfig }, slug);
  }
  if (req.body?.pieExtra) {
    const entityId = String(req.body.pieExtra.entityId || req.body.pieExtra.key || "").trim();
    if (entityId) {
      setPieExtra(sdb, entityId, !!req.body.pieExtra.onPie);
      loadConfig = getLoadConfig(sdb);
      broadcast({ type: "loadConfig", loadConfig }, slug);
    }
  }
  if (req.body?.pieColor) {
    try {
      setPieColor(sdb, req.body.pieColor.key || req.body.pieColor.entityId, req.body.pieColor.color);
      loadConfig = getLoadConfig(sdb);
      broadcast({ type: "loadConfig", loadConfig }, slug);
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message || "colour_failed" });
    }
  }
  try {
    if (req.body?.pieMerge) {
      addPieMerge(sdb, req.body.pieMerge.parentKey, req.body.pieMerge.childKey);
      loadConfig = getLoadConfig(sdb);
      broadcast({ type: "loadConfig", loadConfig }, slug);
    }
    if (req.body?.pieUnmerge) {
      removePieMerge(sdb, req.body.pieUnmerge.childKey);
      loadConfig = getLoadConfig(sdb);
      broadcast({ type: "loadConfig", loadConfig }, slug);
    }
  } catch (err) {
    const status = err.status || 400;
    return res.status(status).json({ error: err.message || "merge_failed" });
  }
  res.json({
    settings,
    loadConfig,
    pieRows: getPieAdminRows(sdb),
    showPie: getShowPie(sdb),
    theme: getTheme(sdb),
    charts: getChartConfig(sdb),
    pieSlots: getPieSlots(sdb),
  });
});

app.get("/api/admin/devices", requireSiteAdmin, (req, res) => {
  res.json({ devices: listAllDevices(req.site.db) });
});

function boardOptions(db) {
  return {
    showPie: getShowPie(db),
    theme: getTheme(db),
    tiles: tileViews(db),
    tilesMode: tilesMode(db),
    charts: getChartConfig(db),
  };
}

function fieldsForAdmin(site) {
  const listed = listHaFields(site.db);
  if (site.default) return listed;
  listed.fields = listed.fields.filter((field) => field.entityId);
  listed.missing = listed.fields.filter((field) => field.status === "missing").map((field) => field.key);
  listed.found = listed.fields.filter((field) => field.status !== "missing").length;
  return listed;
}

app.get("/api/admin/fields", requireSiteAdmin, (req, res) => {
  res.json(fieldsForAdmin(req.site));
});

app.post("/api/admin/fields/:key", requireSiteAdmin, (req, res) => {
  try {
    setFieldBinding(req.site.db, req.params.key, req.body?.entityId || req.body?.entity_id);
    res.json(fieldsForAdmin(req.site));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "bind_failed" });
  }
});

app.get("/api/admin/zbgw", requireAdmin, (req, res) => {
  res.json({
    gateways: listZbgwGateways(zbgwDiag),
    events: listZbgwEvents(zbgwDiag, req.query.device, 40),
  });
});

app.post("/api/admin/zbgw/:deviceId/restart", requireAdmin, (req, res) => {
  try {
    const result = enqueueZbgwRestart(zbgwDiag, req.params.deviceId);
    res.json({ ok: true, ...result, gateways: listZbgwGateways(zbgwDiag) });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "restart_failed" });
  }
});

app.get("/api/admin/fw", requireAdmin, (_req, res) => {
  res.json(zbgwFwMeta());
});

app.put("/api/admin/fw/zigbee-gateway", requireAdmin, express.raw({ type: "*/*", limit: "2mb" }), (req, res) => {
  const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || []);
  const parsed = parseEspFirmware(buf);
  if (!parsed) {
    return res.status(400).json({ error: "not_a_zigbee_gateway_bin" });
  }
  fs.mkdirSync(ZBGW_FW_DIR, { recursive: true });
  const tmp = `${ZBGW_FW_PATH}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, ZBGW_FW_PATH);
  res.json({ ok: true, ...zbgwFwMeta() });
});

app.get(ZBGW_FW_PUBLIC, (_req, res) => {
  if (!fs.existsSync(ZBGW_FW_PATH)) {
    return res.status(404).type("text").send("firmware not published");
  }
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.resolve(ZBGW_FW_PATH));
});

function authorizeZbgwDiag(req, res, next) {
  if (!ZBGW_DIAG_TOKEN) {
    return next();
  }
  const token = req.get("x-zbgw-diag") || "";
  if (token !== ZBGW_DIAG_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }
  return next();
}

function rateLimitZbgwDiag(req, res, next) {
  const id = String(req.body?.device_id || req.ip || "?").toLowerCase();
  const now = Date.now();
  const prev = diagHits.get(id) || [];
  const recent = prev.filter((ts) => now - ts < 60_000);
  const kind = String(req.body?.kind || "");
  const max = kind === "error" ? 12 : kind === "device" ? 24 : 8;
  if (recent.length >= max) {
    return res.status(429).json({ error: "rate_limited" });
  }
  recent.push(now);
  diagHits.set(id, recent);
  return next();
}

app.post("/api/diag/zbgw", authorizeZbgwDiag, rateLimitZbgwDiag, (req, res) => {
  try {
    res.json(receiveZbgwDiag(zbgwDiag, req.body || {}));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "bad request" });
  }
});

app.get("/api/admin/viewers", requireSiteAdmin, (req, res) => {
  res.json({ viewers: listSiteViewers(db, req.site.slug) });
});

app.post("/api/admin/viewers", requireSiteAdmin, (req, res) => {
  try {
    const email = String(req.body?.email || "");
    const viewers = addSiteViewer(db, req.site.slug, email);
    ensureApprovedUser(db, { email, displayName: email });
    res.json({ viewers });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "viewer_failed" });
  }
});

app.delete("/api/admin/viewers", requireSiteAdmin, (req, res) => {
  try {
    const viewers = removeSiteViewer(db, req.site.slug, req.body?.email);
    res.json({ viewers });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "viewer_failed" });
  }
});

app.post("/api/access-requests", requireApproved, (req, res) => {
  const site = getSite(req.body?.slug);
  if (!site || site.default) {
    return res.status(400).json({ error: "not_requestable" });
  }
  if (canViewSite(db, site, req.user.email)) {
    return res.json({ already: true });
  }
  try {
    requestSiteAccess(db, site.slug, req.user.email);
    res.json({ pending: true });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "request_failed" });
  }
});

app.get("/api/admin/access-requests", requireSiteAdmin, (req, res) => {
  if (req.site.default) return res.json({ requests: [] });
  res.json({ requests: listAccessRequests(db, req.site.slug) });
});

app.post("/api/admin/access-requests/allow", requireSiteAdmin, (req, res) => {
  if (req.site.default) return res.status(400).json({ error: "not_requestable" });
  try {
    res.json(allowSiteAccess(db, req.site.slug, req.body?.email));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "request_failed" });
  }
});

app.post("/api/admin/access-requests/deny", requireSiteAdmin, (req, res) => {
  if (req.site.default) return res.status(400).json({ error: "not_requestable" });
  try {
    res.json({ requests: denySiteAccess(db, req.site.slug, req.body?.email) });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "request_failed" });
  }
});

app.post("/api/admin/devices/exposure", requireSiteAdmin, (req, res) => {
  try {
    const sdb = req.site.db;
    if (req.body?.column === "top") {
      if (req.body?.group !== "sensors") {
        return res.status(400).json({ error: "unknown_group" });
      }
      const { capped } = setSensorTops(sdb, req.body?.mode === "all");
      broadcast({ type: "board", ...boardOptions(sdb) }, req.site.slug);
      return res.json({ devices: listAllDevices(sdb), capped });
    }
    const devices = setGroupExposure(sdb, {
      group: req.body?.group,
      column: req.body?.column,
      mode: req.body?.mode,
    });
    broadcastDevices(req.site);
    res.json({ devices });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "exposure_failed" });
  }
});

app.post("/api/admin/devices/:entityId/name", requireSiteAdmin, (req, res) => {
  try {
    const entityId = decodeURIComponent(req.params.entityId);
    const device = setDeviceDisplayName(req.site.db, entityId, req.body?.name);
    if (!device) return res.status(404).json({ error: "not_found" });
    broadcastDevices(req.site);
    broadcast({ type: "loadConfig", loadConfig: getLoadConfig(req.site.db) }, req.site.slug);
    res.json({ device });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "name_failed" });
  }
});

app.post("/api/admin/devices/:entityId/acl", requireSiteAdmin, (req, res) => {
  const entityId = decodeURIComponent(req.params.entityId);
  const device = setDeviceAcl(req.site.db, entityId, {
    allowUsers: req.body?.allowUsers,
    allowAdmin: req.body?.allowAdmin,
  });
  if (!device) return res.status(404).json({ error: "not_found" });
  broadcastDevices(req.site);
  res.json({ device });
});

app.post("/api/admin/devices/:entityId/alert", requireSiteAdmin, (req, res) => {
  const entityId = decodeURIComponent(req.params.entityId);
  const device = setDeviceAlert(req.site.db, entityId, {
    isAlert: req.body?.isAlert,
    alertMessage: req.body?.alertMessage,
  });
  if (!device) return res.status(404).json({ error: "not_found" });
  broadcastAlerts(req.site);
  res.json({ device });
});

// --- Protected dashboard / data ---

app.get("/help", (req, res) => {
  sendHelp(req, res).catch((err) => {
    console.error("help page failed:", err);
    if (!res.headersSent) res.status(500).type("text").send("Help page failed");
  });
});

app.get("/connect", (req, res) => {
  const code = pairCode(req.query.code);
  const user = currentUser(req);
  if (!user || user.status !== "approved") {
    req.session.afterLogin = code ? `/connect?code=${code}` : "/connect";
    return res.redirect("/login");
  }
  res.sendFile(path.join(publicDir, "connect.html"));
});

app.get("/api/pair/qr.png", async (req, res) => {
  const ip = req.ip || "unknown";
  if (!allowPairHit(`qr:${ip}`, 60)) {
    return res.status(429).end();
  }
  const code = pairCode(req.query.code);
  if (!code) return res.status(400).end();
  await sendQrPng(res, `${publicOrigin(req)}/connect?code=${code}`);
});

app.post("/api/pair/name", (req, res) => {
  const ip = req.ip || "unknown";
  if (!allowPairHit(`name:${ip}`, 30)) {
    return res.status(429).json({ error: "rate_limited" });
  }
  try {
    res.json(checkSiteName(db, sites, req.body?.name));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "pair_failed" });
  }
});

app.post("/api/pair/start", (req, res) => {
  const ip = req.ip || "unknown";
  if (!allowPairHit(`start:${ip}`, 12)) {
    return res.status(429).json({ error: "rate_limited" });
  }
  try {
    res.json(startPairing(db, sites, req.body || {}));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "pair_failed" });
  }
});

app.get("/api/pair/poll", (req, res) => {
  const ip = req.ip || "unknown";
  if (!allowPairHit(`poll:${ip}`, 240)) {
    return res.status(429).json({ error: "rate_limited" });
  }
  try {
    res.json(pollPairing(db, { pollToken: req.query.token }));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "pair_failed" });
  }
});

app.post("/api/pair/claim", (req, res) => {
  const ip = req.ip || "unknown";
  if (!allowPairHit(`claim:${ip}`, 20)) {
    return res.status(429).json({ error: "rate_limited" });
  }
  try {
    const user = currentUser(req);
    if (!user || user.status !== "approved") {
      return res.status(401).json({ error: "sign_in_required" });
    }
    const claimed = claimPairing(db, sites, DB_PATH, {
      code: req.body?.code,
      claimerEmail: user.email,
    });
    req.session.afterLogin = claimed.path;
    res.json({
      ...claimed,
      signedIn: Boolean(user && user.status === "approved"),
    });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "pair_failed" });
  }
});

app.get("/", requireApproved, (req, res) => {
  if (!canViewSite(db, rootSite, req.user.email)) {
    return res.status(403).type("text").send("This dashboard has not been shared with you.");
  }
  return sendDashboard(res, rootSite);
});

app.get("/solarstats", (_req, res) => {
  res.redirect(301, "/");
});

app.get("/api/sites", requireApproved, (_req, res) => {
  res.json({ sites: listPublicSites(sites) });
});

app.get("/api/history", requireApproved, requireSite, (req, res) => {
  const range = String(req.query.range || "24h");
  const sdb = req.site.db;
  res.json({
    ...getHistory(sdb, range),
    loadConfig: getLoadConfig(sdb),
    ...boardOptions(sdb),
    charts: getChartHistory(sdb, range),
    site: { slug: req.site.slug, name: req.site.name },
  });
});

app.get("/api/devices", requireApproved, requireSite, (req, res) => {
  res.json({
    devices: listDevicesForViewer(req.site.db, { isAdmin: isSiteAdmin(req.site, req.user.email) }),
  });
});

function waitForDeviceCommand(db, id, timeoutMs = 25000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const row = getDeviceCommand(db, id);
      if (row && (row.status === "done" || row.status === "error")) {
        resolve(row);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(tick, 200);
    };
    tick();
  });
}

app.post("/api/devices/:entityId/toggle", requireApproved, requireSite, async (req, res) => {
  const entityId = decodeURIComponent(req.params.entityId);
  const sdb = req.site.db;
  const device = getDevice(sdb, entityId);
  if (!device) return res.status(404).json({ error: "unknown_device" });

  const domain = String(device.domain || entityId.split(".")[0] || "");
  if (domain !== "switch" && domain !== "light") {
    return res.status(400).json({ error: "not_toggleable" });
  }

  const admin = isSiteAdmin(req.site, req.user.email);
  const allowed =
    device.allow_users === 1 || (admin && device.allow_admin === 1);
  if (!allowed) return res.status(403).json({ error: "forbidden" });

  const commandId = enqueueDeviceCommand(sdb, {
    entityId,
    action: "toggle",
    userId: req.user.id,
  });
  const finished = await waitForDeviceCommand(sdb, commandId);
  const devices = listDevicesForViewer(sdb, { isAdmin: admin });
  if (!finished || finished.status !== "done") {
    return res.status(504).json({ error: "toggle_timeout", devices });
  }
  res.json({
    ok: true,
    entityId,
    state: finished.result_state,
    devices,
  });
});

function handleIngest(req, res) {
  try {
    const site = req.site;
    const sample = insertSample(site.db, req.body || {});
    if (!sample.skipped) {
      broadcast({ type: "sample", sample }, site.slug);
    }
    if (sample.chartPoints && (sample.chartPoints.battery || sample.chartPoints.inverter)) {
      broadcast({ type: "chartPoint", ...sample.chartPoints }, site.slug);
    }
    if (sample.loadsPowerW) {
      broadcast({ type: "loadsPower", loadsPowerW: sample.loadsPowerW }, site.slug);
    }
    broadcastDevices(site);
    broadcastAlerts(site);
    const fields = listHaFields(site.db);
    res.json({ ok: true, sample, site: site.slug, fields });
  } catch (err) {
    console.error(`ingest ${req.site?.slug || "?"} failed:`, err);
    res.status(400).json({ error: err.message || "bad request" });
  }
}

app.post("/api/ingest", authorizeIngest, handleIngest);
app.post("/api/ingest/:slug/profile", authorizeSiteIngest, (req, res) => {
  try {
    const updated = updateSiteProfile(db, sites, DB_PATH, {
      slug: req.site.slug,
      name: req.body?.name,
      adminEmail: req.body?.adminEmail,
    });
    res.json(updated);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "profile_failed" });
  }
});

app.post("/api/ingest/:slug", authorizeSiteIngest, handleIngest);

// Camera snapshots: Home Assistant pushes a still with the site's ingest secret;
// browsers read it only through an approved session. Admin-only unless
// CAMERA_VIEWERS=site (then anyone who may open the site can see it).
registerCameraRoutes(app, {
  store: createCameraStore(),
  authorizeSiteIngest,
  requireApproved,
  requireSite,
  mayViewCamera: (req) =>
    process.env.CAMERA_VIEWERS === "site" || isSiteAdmin(req.site, req.user.email),
  isEnabled: (site) => getMeta(site.db, "camera_enabled") === "1",
  markEnabled: (site) => setMeta(site.db, "camera_enabled", "1"),
});

// Garage door wallet (port of SmartLayerWallet): passkey account on Base Sepolia
// that signs the door's challenge. Off until a site admin enables it in /admin;
// site admins only unless the admin allows everyone who can view the site.
{
  const garageConfig = garageConfigFromEnv();
  const garageOrigin = () => webauthnConfig().origin;
  registerGarageRoutes(app, {
    store: createGarageWalletStore(db),
    requireApproved,
    requireSite,
    requireSiteAdmin,
    isSiteAdmin: (req) => isSiteAdmin(req.site, req.user.email),
    ...garageSettingsFromMeta(getMeta, setMeta, garageConfig),
    origin: garageOrigin,
    config: garageConfig,
    chain: createBaseSepoliaChain({
      rpcUrl: garageConfig.rpcUrl,
      nftAddress: garageConfig.nftAddress,
      rpId: deriveGarageRpId(garageOrigin(), garageConfig.rpIdOverride),
    }),
  });
}

app.get("/api/agent/commands", authorizeIngest, (req, res) => {
  res.json({
    commands: claimPendingCommands(req.site.db, 20),
    track: listTrackedEntityIds(req.site.db),
  });
});

app.get("/api/agent/commands/:slug", authorizeSiteIngest, (req, res) => {
  res.json({
    commands: claimPendingCommands(req.site.db, 20),
    track: listTrackedEntityIds(req.site.db),
  });
});

function finishDeviceCommand(req, res) {
  const id = Number(req.params.id);
  completeDeviceCommand(req.site.db, id, req.body?.ok !== false, req.body?.state);
  broadcastDevices(req.site);
  res.json({ ok: true });
}

app.post("/api/agent/commands/:id/complete", authorizeIngest, finishDeviceCommand);

app.post("/api/agent/:slug/commands/:id/complete", authorizeSiteIngest, finishDeviceCommand);

// Web Push endpoints
app.get("/api/push/vapid-public-key", (_req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.post("/api/push/subscribe", requireApproved, (req, res) => {
  try {
    const subscription = req.body?.subscription;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: "invalid_subscription" });
    }
    
    savePushSubscription(db, {
      userId: req.user.id,
      endpoint: subscription.endpoint,
      keys: subscription.keys,
    });
    
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to save push subscription:", err);
    res.status(500).json({ error: "subscription_failed" });
  }
});

app.post("/api/push/unsubscribe", requireApproved, (req, res) => {
  try {
    const endpoint = req.body?.endpoint;
    if (!endpoint) {
      return res.status(400).json({ error: "endpoint_required" });
    }
    
    removePushSubscription(db, endpoint);
    res.json({ ok: true });
  } catch (err) {
    console.error("Failed to remove push subscription:", err);
    res.status(500).json({ error: "unsubscribe_failed" });
  }
});

app.post("/api/push/test", requireApproved, async (req, res) => {
  try {
    const subscriptions = listPushSubscriptions(db);
    const userSubs = subscriptions.filter(sub => sub.user_id === req.user.id);
    
    if (userSubs.length === 0) {
      return res.status(400).json({ error: "no_subscriptions" });
    }
    
    const payload = JSON.stringify({
      title: "Test Notification",
      body: "This is a test notification from Solarstats",
      icon: "/android-chrome-192x192.png",
      tag: "test",
      url: "/",
    });
    
    let sent = 0;
    let failed = 0;
    
    for (const sub of userSubs) {
      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          payload
        );
        sent++;
      } catch (err) {
        console.error("Failed to send test notification:", err);
        
        // Remove dead subscriptions (404/410)
        if (err.statusCode === 404 || err.statusCode === 410 || err.statusCode === 403) {
          removePushSubscription(db, sub.endpoint);
        }
        
        failed++;
      }
    }
    
    res.json({ ok: true, sent, failed });
  } catch (err) {
    console.error("Test notification error:", err);
    res.status(500).json({ error: "test_failed" });
  }
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    authConfigured: authConfigured(),
  });
});

// Serve service worker with no-cache headers
app.get("/sw.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Service-Worker-Allowed", "/");
  res.sendFile(path.join(publicDir, "sw.js"));
});

app.use(express.static(publicDir));

const server = http.createServer(app);
hardenServer(server);
const wss = new WebSocketServer({ noServer: true });

function broadcast(message, siteSlug = "home") {
  const data = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === 1 && (client.siteSlug || "home") === siteSlug) {
      client.send(data);
    }
  }
}

function broadcastDevices(site) {
  const sdb = site?.db || db;
  const slug = site?.slug || "home";
  for (const client of wss.clients) {
    if (client.readyState !== 1 || !client.userId) continue;
    if ((client.siteSlug || "home") !== slug) continue;
    const user = getUserById(db, client.userId);
    if (!user || user.status !== "approved") continue;
    client.send(
      JSON.stringify({
        type: "devices",
        devices: listDevicesForViewer(sdb, {
          isAdmin: isSiteAdmin(site, user.email),
        }),
        ...boardOptions(sdb),
      }),
    );
  }
}

// Track alert states per site to detect activations
const alertStates = new Map(); // slug -> Set<entityId>

async function sendAlertPushNotifications(site, alert) {
  const sdb = site?.db || db;
  const now = Date.now();
  
  // Check if we already notified for this activation
  // Use a 10-minute window to avoid re-notifying on every ingest
  const activationTs = Math.floor(now / 600000) * 600000; // Round to 10-minute bucket
  if (hasNotifiedAlert(sdb, alert.entityId, activationTs)) {
    return;
  }
  
  const subscriptions = listPushSubscriptions(db);
  if (subscriptions.length === 0) {
    return;
  }
  
  // Extract event type from entity ID (e.g. "binary_sensor.garden_rainfall_rain_detected" -> "rain")
  const eventType = alert.entityId.includes("rain") ? "rain" : "alert";
  
  // Build target URL: homepage (/) or non-default site (/:slug) with event query param
  let targetUrl = "/";
  if (site && !site.default && site.slug) {
    targetUrl = `/${site.slug}`;
  }
  targetUrl += `?event=${encodeURIComponent(eventType)}`;
  
  const payload = JSON.stringify({
    title: alert.message,
    body: alert.stateLabel || alert.state,
    icon: "/android-chrome-192x192.png",
    tag: alert.entityId,
    renotify: true,
    url: targetUrl,
    eventType,
  });
  
  let sent = 0;
  for (const sub of subscriptions) {
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        },
        payload
      );
      sent++;
    } catch (err) {
      console.error(`Push notification failed for ${sub.endpoint}:`, err.message);
      
      // Remove dead subscriptions (404/410/403)
      if (err.statusCode === 404 || err.statusCode === 410 || err.statusCode === 403) {
        console.log(`Removing dead subscription: ${sub.endpoint}`);
        removePushSubscription(db, sub.endpoint);
      }
    }
  }
  
  if (sent > 0) {
    markAlertNotified(sdb, alert.entityId, activationTs);
    console.log(`Sent push notifications for alert ${alert.entityId} to ${sent} device(s)`);
  }
}

function broadcastAlerts(site) {
  const sdb = site?.db || db;
  const slug = site?.slug || "home";
  const alerts = getActiveAlerts(sdb);
  
  broadcast({ type: "alerts", alerts }, slug);
  
  // Detect new alert activations and send push notifications
  const previousAlerts = alertStates.get(slug) || new Set();
  const currentAlerts = new Set(alerts.map(a => a.entityId));
  
  for (const alert of alerts) {
    if (!previousAlerts.has(alert.entityId)) {
      // New activation - send push notification
      sendAlertPushNotifications(site, alert).catch(err => {
        console.error(`Failed to send push notifications for ${alert.entityId}:`, err);
      });
    }
  }
  
  alertStates.set(slug, currentAlerts);
}

function runSession(req, res, next) {
  sessionMiddleware(req, res, next);
}

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }

  const res = new http.ServerResponse(req);
  runSession(req, res, () => {
    const userId = req.session?.userId;
    const user = userId ? getUserById(db, userId) : null;
    if (!user || user.status !== "approved") {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const site = getSite(url.searchParams.get("site") || "home") || sites.get("home");
    if (!canViewSite(db, site, user.email)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.userId = user.id;
      ws.siteSlug = site.slug;
      wss.emit("connection", ws, req);
    });
  });
});

wss.on("connection", (socket) => {
  const site = getSite(socket.siteSlug) || sites.get("home");
  const sdb = site.db;
  const history = getHistory(sdb, "1h");
  const user = socket.userId ? getUserById(db, socket.userId) : null;
  socket.send(
    JSON.stringify({
      type: "hello",
      site: { slug: site.slug, name: site.name },
      energyKwhTotal: history.energyKwhTotal,
      latest: history.latest,
      loadsDailyKwh: history.loadsDailyKwh,
      loadsPowerW: history.loadsPowerW,
      loadConfig: getLoadConfig(sdb),
      ...boardOptions(sdb),
      devices: user
        ? listDevicesForViewer(sdb, { isAdmin: isSiteAdmin(site, user.email) })
        : [],
      alerts: getActiveAlerts(sdb),
    }),
  );
});

// Prune old samples hourly (instead of every 6 hours)
setInterval(() => {
  for (const site of sites.values()) {
    try {
      const pruned = pruneOldSamples(site.db, HISTORY_RETENTION_DAYS);
      if (pruned > 0) {
        console.log(`prune ${site.slug}: deleted ${pruned} old samples`);
      }
      
      // Also prune old alert notifications (keep 7 days)
      pruneAlertNotifications(site.db);
    } catch (err) {
      console.error(`prune ${site.slug} failed:`, err.message);
    }
  }
}, 3600000); // 1 hour

app.get("/:slug", (req, res, next) => {
  const site = getSite(req.params.slug);
  if (!site || site.default) return next();
  if (!currentUser(req)) {
    return res.redirect(`/login?next=/${encodeURIComponent(site.slug)}`);
  }
  requireApproved(req, res, () => {
    if (!canViewSite(db, site, req.user.email)) {
      return sendAccessDenied(res, site, req.user);
    }
    return sendDashboard(res, site);
  });
});

app.use(apiJsonErrors);

server.listen(PORT, () => {
  console.log(`solarstats listening on http://0.0.0.0:${PORT}`);
  console.log(`dashboard: http://127.0.0.1:${PORT}/ → ${rootSite.slug}`);
  for (const site of sites.values()) {
    if (site.default) continue;
    console.log(`site ${site.slug}: http://127.0.0.1:${PORT}/${site.slug}`);
  }
  console.log(
    authConfigured()
      ? "Microsoft auth: configured"
      : "Microsoft auth: NOT configured (set AZURE_* / AUTH_REDIRECT_URI / SESSION_SECRET)",
  );
  console.log(`WebAuthn RP: ${JSON.stringify(webauthnConfig())}`);
  console.log(
    getAdminEmail()
      ? `Admin email: ${getAdminEmail()}`
      : "Admin email: NOT set (ADMIN_EMAIL in .env)",
  );
  console.log(`HA devices in DB: ${countDevices(db)}`);
});
