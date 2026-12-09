/**
 * Latest camera snapshot per site, held in memory only.
 *
 * Home Assistant (the Home Solar integration) pushes a still image with the same
 * per-site Bearer secret it already uses for snapshots. Browsers read it through
 * the normal approved-session + site checks. Nothing is written to disk.
 */
import express from "express";

export const CAMERA_MAX_BYTES = Number(process.env.CAMERA_MAX_BYTES || 3 * 1024 * 1024);
/** Seconds between pushes while someone has the dashboard open. */
export const CAMERA_ACTIVE_SECONDS = Number(process.env.CAMERA_ACTIVE_SECONDS || 5);
/** Seconds between pushes while nobody is watching (keeps the first view fresh enough). */
export const CAMERA_IDLE_SECONDS = Number(process.env.CAMERA_IDLE_SECONDS || 60);
/** A viewer counts as "watching" for this long after their last poll. */
const WATCH_WINDOW_MS = 45_000;

/** Identify the image from its bytes; never trust the client's Content-Type. */
export function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

export function createCameraStore({
  now = Date.now,
  activeSeconds = CAMERA_ACTIVE_SECONDS,
  idleSeconds = CAMERA_IDLE_SECONDS,
} = {}) {
  const frames = new Map();
  const watched = new Map();

  function put(slug, buf, contentType) {
    const receivedAt = now();
    frames.set(slug, { buf, contentType, receivedAt });
    return receivedAt;
  }

  function get(slug) {
    return frames.get(slug) || null;
  }

  function touchViewer(slug) {
    watched.set(slug, now());
  }

  function isWatched(slug) {
    const t = watched.get(slug);
    return t != null && now() - t < WATCH_WINDOW_MS;
  }

  /** Tell the pusher how long to wait before the next frame. */
  function nextSeconds(slug) {
    return isWatched(slug) ? activeSeconds : idleSeconds;
  }

  function meta(slug) {
    const frame = frames.get(slug);
    return {
      available: Boolean(frame),
      receivedAt: frame ? new Date(frame.receivedAt).toISOString() : null,
      ageSec: frame ? Math.max(0, Math.round((now() - frame.receivedAt) / 1000)) : null,
      bytes: frame ? frame.buf.length : 0,
      staleAfterSec: idleSeconds * 3,
    };
  }

  return { put, get, touchViewer, isWatched, nextSeconds, meta };
}

/**
 * @param app express app
 * @param opts.store createCameraStore()
 * @param opts.authorizeSiteIngest Bearer check that sets req.site (same as /api/ingest/:slug)
 * @param opts.requireApproved signed-in, approved account
 * @param opts.requireSite resolves req.site and checks the viewer may open it
 * @param opts.mayViewCamera (req) => boolean, applied after the two checks above
 * @param opts.isEnabled (site) => boolean, has this site ever sent a frame
 * @param opts.markEnabled (site) => void, remember that it has
 */
export function registerCameraRoutes(app, opts) {
  const { store, authorizeSiteIngest, requireApproved, requireSite } = opts;
  const mayViewCamera = opts.mayViewCamera || (() => false);
  const isEnabled = opts.isEnabled || (() => false);
  const markEnabled = opts.markEnabled || (() => {});

  // An empty site secret means "open" for snapshots; never allow that for images.
  function requireSecretConfigured(req, res, next) {
    if (!req.site?.secret) {
      return res.status(403).json({ error: "camera_requires_ingest_secret" });
    }
    return next();
  }

  const rawImage = express.raw({
    type: ["image/jpeg", "image/png", "image/webp"],
    limit: CAMERA_MAX_BYTES,
  });

  app.post(
    "/api/ingest/:slug/camera",
    authorizeSiteIngest,
    requireSecretConfigured,
    rawImage,
    (req, res) => {
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        return res.status(400).json({ error: "image_required" });
      }
      const type = sniffImage(body);
      if (!type) return res.status(415).json({ error: "unsupported_image" });
      const slug = req.site.slug;
      store.put(slug, body, type);
      markEnabled(req.site);
      return res.json({ ok: true, bytes: body.length, next: store.nextSeconds(slug) });
    },
  );

  // Turn the raw-body size limit error into JSON instead of Express's HTML page.
  app.use("/api/ingest/:slug/camera", (err, _req, res, next) => {
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "image_too_large", maxBytes: CAMERA_MAX_BYTES });
    }
    return next(err);
  });

  function gate(req, res, next) {
    if (!mayViewCamera(req)) return res.status(403).json({ error: "forbidden" });
    return next();
  }

  // Meta is polled by every dashboard: answer "not for you" with a quiet 200
  // instead of a 403 that shows up red in the browser console.
  app.get("/api/camera/meta", requireApproved, requireSite, (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!mayViewCamera(req)) return res.json({ enabled: false, allowed: false });
    const slug = req.site.slug;
    store.touchViewer(slug);
    res.set("Cache-Control", "no-store");
    res.json({ enabled: isEnabled(req.site) || store.get(slug) != null, ...store.meta(slug) });
  });

  app.get("/api/camera", requireApproved, requireSite, gate, (req, res) => {
    const slug = req.site.slug;
    store.touchViewer(slug);
    const frame = store.get(slug);
    res.set("Cache-Control", "private, no-store");
    if (!frame) return res.status(404).json({ error: "no_frame" });
    res.set("Content-Type", frame.contentType);
    res.set("Content-Disposition", "inline");
    return res.send(frame.buf);
  });
}
