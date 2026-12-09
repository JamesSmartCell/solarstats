import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import express from "express";
import { apiJsonErrors, hardenServer, KEEP_ALIVE_TIMEOUT_MS } from "./http-hardening.js";

test("server outlives Caddy's 2 min idle upstream timeout", () => {
  const server = hardenServer(http.createServer(), { warn() {} });
  assert.ok(server.keepAliveTimeout > 120_000);
  assert.ok(server.headersTimeout > server.keepAliveTimeout);
  assert.equal(server.keepAliveTimeout, KEEP_ALIVE_TIMEOUT_MS);
});

test("bad JSON on an /api route gets a JSON 400, not Express's HTML", async () => {
  const app = express();
  app.use(express.json());
  app.post("/api/x", (_req, res) => res.json({ ok: true }));
  app.use(apiJsonErrors);
  const server = hardenServer(http.createServer(app), { warn() {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/x`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
    assert.equal(res.status, 400);
    assert.match(res.headers.get("content-type"), /json/);
    assert.deepEqual(await res.json(), { error: "bad_json" });
    // malformed HTTP gets a JSON 400 too (clientError), not a bare reset
    const raw = await new Promise((resolve) => {
      const s = net.connect(server.address().port, "127.0.0.1", () => s.write("GARBAGE\r\n\r\n"));
      let buf = "";
      s.on("data", (d) => (buf += d));
      s.on("close", () => resolve(buf));
    });
    assert.match(raw, /^HTTP\/1\.1 400/);
    assert.match(raw, /"bad_request"/);
  } finally {
    server.close();
  }
});
