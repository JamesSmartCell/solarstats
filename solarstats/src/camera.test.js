import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createCameraStore, registerCameraRoutes, sniffImage } from "./camera.js";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 2),
]);

/** Tiny app with the same auth shape as server.js, but the "session" is a header. */
async function startApp({ secret = "s3cret", admin = true, clock } = {}) {
  const site = { slug: "home", secret, db: {} };
  const flags = new Set();
  const store = createCameraStore({ now: clock });
  const app = express();
  const requireApproved = (req, res, next) => {
    const who = req.get("x-test-user");
    if (!who) return res.status(401).json({ error: "unauthorized" });
    req.user = { email: who };
    return next();
  };
  const requireSite = (req, _res, next) => {
    req.site = site;
    return next();
  };
  const authorizeSiteIngest = (req, res, next) => {
    req.site = site;
    if (!site.secret) return next(); // same "open" behaviour as server.js
    return req.get("authorization") === `Bearer ${site.secret}`
      ? next()
      : res.status(401).json({ error: "unauthorized" });
  };
  app.use(express.json());
  registerCameraRoutes(app, {
    store,
    authorizeSiteIngest,
    requireApproved,
    requireSite,
    mayViewCamera: (req) => admin || req.user.email === "admin@example.com",
    isEnabled: () => flags.has("on"),
    markEnabled: () => flags.add("on"),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, store, close: () => server.close() };
}

const push = (base, body, headers = {}) =>
  fetch(`${base}/api/ingest/home/camera`, {
    method: "POST",
    headers: { Authorization: "Bearer s3cret", "Content-Type": "image/jpeg", ...headers },
    body,
  });

test("sniffImage trusts bytes, not the claimed type", () => {
  assert.equal(sniffImage(JPEG), "image/jpeg");
  assert.equal(sniffImage(PNG), "image/png");
  assert.equal(sniffImage(Buffer.from("<html>not an image at all</html>")), null);
  assert.equal(sniffImage(Buffer.alloc(4)), null);
});

test("push needs the site secret; viewing needs a session", async () => {
  const app = await startApp();
  try {
    const noAuth = await fetch(`${app.base}/api/ingest/home/camera`, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: JPEG,
    });
    assert.equal(noAuth.status, 401);
    assert.equal((await fetch(`${app.base}/api/camera`)).status, 401);
    assert.equal((await fetch(`${app.base}/api/camera/meta`)).status, 401);

    const ok = await push(app.base, JPEG);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.bytes, JPEG.length);

    // still no anonymous access after a frame exists
    assert.equal((await fetch(`${app.base}/api/camera`)).status, 401);
    const img = await fetch(`${app.base}/api/camera`, { headers: { "x-test-user": "a@b.c" } });
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/jpeg");
    assert.match(img.headers.get("cache-control"), /no-store/);
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), JPEG);
  } finally {
    app.close();
  }
});

test("rejects non-images, empty bodies and oversized frames", async () => {
  const app = await startApp();
  try {
    const fake = await push(app.base, Buffer.from("GIF89a-but-actually-text-content"));
    assert.equal(fake.status, 415);
    const empty = await push(app.base, Buffer.alloc(0));
    assert.equal(empty.status, 400);
    const wrongType = await push(app.base, JPEG, { "Content-Type": "text/plain" });
    assert.equal(wrongType.status, 400);
    const huge = await push(app.base, Buffer.concat([JPEG, Buffer.alloc(4 * 1024 * 1024)]));
    assert.equal(huge.status, 413);
    assert.equal((await huge.json()).error, "image_too_large");
  } finally {
    app.close();
  }
});

test("an open site (no secret) never accepts camera frames", async () => {
  const app = await startApp({ secret: "" });
  try {
    const res = await fetch(`${app.base}/api/ingest/home/camera`, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: JPEG,
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "camera_requires_ingest_secret");
  } finally {
    app.close();
  }
});

test("non-permitted viewers get 403 even with a session", async () => {
  const app = await startApp({ admin: false });
  try {
    await push(app.base, JPEG);
    const res = await fetch(`${app.base}/api/camera`, { headers: { "x-test-user": "x@y.z" } });
    assert.equal(res.status, 403);
    // meta stays quiet (200, hidden) so the dashboard poll doesn't log a 403
    const meta = await fetch(`${app.base}/api/camera/meta`, { headers: { "x-test-user": "x@y.z" } });
    assert.equal(meta.status, 200);
    const body = await meta.json();
    assert.deepEqual(body, { enabled: false, allowed: false });
  } finally {
    app.close();
  }
});

test("meta reports enabled/available/age; no frame gives 404 not a crash", async () => {
  let t = 1_000_000;
  const app = await startApp({ clock: () => t });
  const headers = { "x-test-user": "a@b.c" };
  try {
    let meta = await (await fetch(`${app.base}/api/camera/meta`, { headers })).json();
    assert.equal(meta.enabled, false);
    assert.equal(meta.available, false);
    assert.equal((await fetch(`${app.base}/api/camera`, { headers })).status, 404);

    await push(app.base, PNG, { "Content-Type": "image/png" });
    t += 7_000;
    meta = await (await fetch(`${app.base}/api/camera/meta`, { headers })).json();
    assert.equal(meta.enabled, true);
    assert.equal(meta.available, true);
    assert.equal(meta.ageSec, 7);
    assert.equal(meta.bytes, PNG.length);
  } finally {
    app.close();
  }
});

test("push interval is fast while someone watches and slow otherwise", async () => {
  let t = 5_000_000;
  const app = await startApp({ clock: () => t });
  const headers = { "x-test-user": "a@b.c" };
  try {
    assert.equal((await (await push(app.base, JPEG)).json()).next, 60);
    await fetch(`${app.base}/api/camera/meta`, { headers });
    assert.equal((await (await push(app.base, JPEG)).json()).next, 5);
    t += 46_000; // viewer went away
    assert.equal((await (await push(app.base, JPEG)).json()).next, 60);
  } finally {
    app.close();
  }
});
