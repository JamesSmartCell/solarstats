import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import cookieSession from "cookie-session";
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha256";
import { keccak_256 } from "@noble/hashes/sha3";
import {
  checkAssertion,
  createMemoryGarageWalletStore,
  derToDeviceSig,
  garageConfigFromEnv,
  garageSettingsFromMeta,
  hashMessage,
  isGarageChallenge,
  keyAddressFromPublicKey,
  recoverPublicKeys,
  rebuildDeviceDigest,
  registerGarageRoutes,
  webauthnChallengeFor,
  webauthnDigest,
} from "./garage.js";

const PRIV = p256.utils.randomPrivateKey();
const PUB = p256.getPublicKey(PRIV, false); // uncompressed 0x04||x||y
const PUB_HEX = `0x${Buffer.from(PUB).toString("hex")}`;
const KEY_ADDR = keyAddressFromPublicKey(PUB_HEX);

function b64u(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function makeAssertion({ challengeB64u, origin, rpId, credentialId = "cred-1" }) {
  const clientData = Buffer.from(
    JSON.stringify({ type: "webauthn.get", challenge: challengeB64u, origin }),
    "utf8",
  );
  const rpIdHash = sha256(Buffer.from(rpId, "utf8"));
  const flags = 0x05; // UP + UV
  const counter = Buffer.alloc(4);
  const authData = Buffer.concat([Buffer.from(rpIdHash), Buffer.from([flags]), counter]);
  const digest = webauthnDigest(new Uint8Array(authData), new Uint8Array(clientData));
  const sig = p256.sign(digest, PRIV);
  return {
    id: credentialId,
    response: {
      clientDataJSON: b64u(clientData),
      authenticatorData: b64u(authData),
      signature: b64u(sig.toDERRawBytes()),
    },
  };
}

test("isGarageChallenge accepts Oranges-… and rejects firmware", () => {
  assert.equal(isGarageChallenge("Oranges-7204ea0b"), true);
  assert.equal(isGarageChallenge("1.2.12"), false);
  assert.equal(isGarageChallenge(""), false);
});

test("keyAddressFromPublicKey matches keccak256(x||y)[12:]", () => {
  const xy = PUB_HEX.slice(4);
  const expected = `0x${Buffer.from(keccak_256(Buffer.from(xy, "hex")))
    .toString("hex")
    .slice(-40)}`;
  assert.equal(KEY_ADDR, expected);
});

test("checkAssertion + derToDeviceSig round-trip", () => {
  const challenge = "Apples-deadbeef";
  const origin = "https://solarstats.percolate.one";
  const rpId = "percolate.one";
  const response = makeAssertion({
    challengeB64u: webauthnChallengeFor(challenge),
    origin,
    rpId,
  });
  const signed = checkAssertion(response, {
    expectedChallenge: webauthnChallengeFor(challenge),
    origin,
    rpId,
    publicKey: PUB_HEX,
  });
  assert.equal(signed.deviceSig.length, 130);
  assert.match(signed.deviceSig, /^[0-9a-f]{130}$/);
  assert.equal(signed.deviceSig.slice(-2), "00");
  const recovered = recoverPublicKeys(signed.der, signed.digest);
  assert.ok(recovered.includes(PUB_HEX));
});

test("hashMessage matches EIP-191 length prefix", () => {
  const msg = Buffer.from("hello", "utf8");
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, "utf8");
  assert.deepEqual(Buffer.from(hashMessage("hello")), Buffer.from(keccak_256(Buffer.concat([prefix, msg]))));
});

test("garageConfigFromEnv defaults and overrides", () => {
  const d = garageConfigFromEnv({});
  assert.equal(d.defaultDevice, "0xb1a6929c36c0ad999806a96dfe718777e650f395");
  assert.equal(d.apiBase, "https://scriptproxy.percolate.one/api");
  const o = garageConfigFromEnv({
    GARAGE_DEVICE_ADDRESS: "0xE12BD4B71A1731FA95F38044F2289A09B164B8CF",
    GARAGE_WALLET_API: "off",
  });
  assert.equal(o.defaultDevice, "0xE12BD4B71A1731FA95F38044F2289A09B164B8CF");
  assert.equal(o.walletApi, "");
});

/** Mini app that mirrors the auth shape of server.js. */
async function startApp({
  enabled = true,
  users = "admin",
  device = "0xb1a6929c36c0ad999806a96dfe718777e650f395",
  admin = true,
  fetchImpl,
  chain,
} = {}) {
  const site = { slug: "home", db: {}, secret: "s" };
  const meta = new Map([
    ["garage_enabled", enabled ? "1" : "0"],
    ["garage_users", users],
    ["garage_device", device],
  ]);
  const getMeta = (_db, k) => meta.get(k) ?? null;
  const setMeta = (_db, k, v) => meta.set(k, String(v));
  const config = garageConfigFromEnv({ GARAGE_WALLET_API: "off" });
  const store = createMemoryGarageWalletStore();
  const app = express();
  app.use(
    cookieSession({ name: "t", keys: ["test-secret-key-xx"], maxAge: 60_000 }),
  );
  app.use(express.json());
  const requireApproved = (req, res, next) => {
    const who = req.get("x-test-user");
    if (!who) return res.status(401).json({ error: "unauthorized" });
    req.user = { id: who === "admin@example.com" ? 1 : 2, email: who };
    return next();
  };
  const requireSite = (req, _res, next) => {
    req.site = site;
    return next();
  };
  const requireSiteAdmin = (req, res, next) =>
    requireApproved(req, res, () => {
      if (req.user.email !== "admin@example.com") return res.status(403).json({ error: "admin_only" });
      req.site = site;
      return next();
    });
  registerGarageRoutes(app, {
    store,
    requireApproved,
    requireSite,
    requireSiteAdmin,
    isSiteAdmin: () => admin,
    ...garageSettingsFromMeta(getMeta, setMeta, config),
    origin: () => "https://solarstats.percolate.one",
    config: { ...config, rpIdOverride: "percolate.one" },
    chain: chain || {
      smartAccountAddress: async () => "0x1111111111111111111111111111111111111111",
      nftBalance: async () => 1n,
    },
    fetchImpl:
      fetchImpl ||
      (async (url) => {
        if (String(url).includes("/getChallenge")) {
          return { ok: true, status: 200, text: async () => "Oranges-7204ea0b" };
        }
        if (String(url).includes("/checkGarageSigP256")) {
          return { ok: true, status: 200, text: async () => "pass" };
        }
        return { ok: false, status: 404, text: async () => "missing" };
      }),
    openGapMs: 0,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    store,
    meta,
    close: () => server.close(),
    hdr: { "x-test-user": "admin@example.com", "Content-Type": "application/json" },
  };
}

test("GET /api/garage/challenge returns the device challenge", async () => {
  const { base, close, hdr } = await startApp();
  try {
    const res = await fetch(`${base}/api/garage/challenge`, { headers: hdr });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.challenge, "Oranges-7204ea0b");
    assert.equal(body.webauthnChallenge, webauthnChallengeFor("Oranges-7204ea0b"));
  } finally {
    close();
  }
});

test("garage panel is hidden when disabled", async () => {
  const { base, close, hdr } = await startApp({ enabled: false });
  try {
    const res = await fetch(`${base}/api/garage`, { headers: hdr });
    assert.equal(res.status, 404);
  } finally {
    close();
  }
});

test("admin can toggle the panel and set the device", async () => {
  const { base, close, hdr, meta } = await startApp({ enabled: false });
  try {
    let res = await fetch(`${base}/api/admin/garage`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({
        enabled: true,
        users: "site",
        deviceAddress: "0xE12BD4B71A1731FA95F38044F2289A09B164B8CF",
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.enabled, true);
    assert.equal(body.users, "site");
    assert.equal(body.deviceAddress, "0xE12BD4B71A1731FA95F38044F2289A09B164B8CF");
    assert.equal(meta.get("garage_enabled"), "1");
  } finally {
    close();
  }
});

test("POST /api/garage/open verifies the passkey then forwards the door reply", async () => {
  const calls = [];
  const { base, close, hdr, store } = await startApp({
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes("/getChallenge")) {
        return { ok: true, status: 200, text: async () => "Oranges-7204ea0b" };
      }
      if (String(url).includes("/checkGarageSigP256")) {
        return { ok: true, status: 200, text: async () => "pass" };
      }
      return { ok: false, status: 404, text: async () => "no" };
    },
  });
  try {
    store.put({
      userId: 1,
      credentialId: "cred-1",
      publicKey: PUB_HEX,
      keyAddress: KEY_ADDR,
      smartAccount: null,
      source: "created",
    });
    const challenge = "Oranges-7204ea0b";
    const response = makeAssertion({
      challengeB64u: webauthnChallengeFor(challenge),
      origin: "https://solarstats.percolate.one",
      rpId: "percolate.one",
      credentialId: "cred-1",
    });
    const res = await fetch(`${base}/api/garage/open`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ challenge, response }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.match(body.message, /opening/i);
    const openUrl = new URL(calls.find((u) => u.includes("/checkGarageSigP256")));
    assert.deepEqual([...openUrl.searchParams.keys()], ["sig", "authData", "cdPre", "cdPost", "hashType", "recid"]);
    assert.equal(openUrl.searchParams.get("hashType"), "webauthn");
    assert.ok(!openUrl.searchParams.has("digest"));
    assert.ok(!openUrl.href.includes(challenge));
    assert.ok(!openUrl.href.includes(webauthnChallengeFor(challenge)));
    // What the door rebuilds from its own challenge is what the passkey signed
    const fromUrl = Object.fromEntries(openUrl.searchParams);
    const signedDigest = Buffer.from(
      webauthnDigest(
        new Uint8Array(Buffer.from(response.response.authenticatorData, "base64url")),
        new Uint8Array(Buffer.from(response.response.clientDataJSON, "base64url")),
      ),
    ).toString("hex");
    assert.equal(rebuildDeviceDigest(fromUrl, challenge), signedDigest);
    assert.notEqual(rebuildDeviceDigest(fromUrl, "Apples-1234abcd"), signedDigest);
  } finally {
    close();
  }
});

test("open fails when the signature is for a different challenge", async () => {
  const { base, close, hdr, store } = await startApp();
  try {
    store.put({
      userId: 1,
      credentialId: "cred-1",
      publicKey: PUB_HEX,
      keyAddress: KEY_ADDR,
      smartAccount: null,
      source: "created",
    });
    const response = makeAssertion({
      challengeB64u: webauthnChallengeFor("Wrong-1"),
      origin: "https://solarstats.percolate.one",
      rpId: "percolate.one",
      credentialId: "cred-1",
    });
    const res = await fetch(`${base}/api/garage/open`, {
      method: "POST",
      headers: hdr,
      body: JSON.stringify({ challenge: "Oranges-7204ea0b", response }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "challenge_mismatch");
  } finally {
    close();
  }
});

test("link an existing wallet passkey by recovering its key from two assertions", async () => {
  const { base, close, hdr, store } = await startApp();
  try {
    // cookie-session: carry the cookie between calls
    let res = await fetch(`${base}/api/garage/wallet/link/options`, { method: "POST", headers: hdr });
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const opts = await res.json();
    assert.equal(opts.rpId, "percolate.one");
    const origin = "https://solarstats.percolate.one";
    const response = makeAssertion({ challengeB64u: opts.challenge, origin, rpId: "percolate.one", credentialId: "wallet-cred" });
    res = await fetch(`${base}/api/garage/wallet/link/verify`, {
      method: "POST",
      headers: { ...hdr, cookie },
      body: JSON.stringify({ response }),
    });
    let body = await res.json();
    assert.equal(body.needSecond, true);
    assert.equal(body.challenge, opts.challenge2);
    const response2 = makeAssertion({ challengeB64u: body.challenge, origin, rpId: "percolate.one", credentialId: "wallet-cred" });
    res = await fetch(`${base}/api/garage/wallet/link/verify`, {
      method: "POST",
      headers: { ...hdr, cookie },
      body: JSON.stringify({ response, response2 }),
    });
    body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.wallet.keyAddress, KEY_ADDR);
    assert.equal(store.get(1).publicKey, PUB_HEX);
  } finally {
    close();
  }
});

test("challenge encoding matches viem hashMessage and the firmware vector", async () => {
  const { hashMessage: viemHash } = await import("viem");
  const viemB64 = Buffer.from(viemHash("Oranges-7204ea0b").slice(2), "hex").toString("base64url");
  assert.equal(webauthnChallengeFor("Oranges-7204ea0b"), viemB64);
  // same value as NFT-Gated-ESP-Control test/webauthn_binding/vectors.h V_CH_B64
  assert.equal(viemB64, "krU_xp4Df9DHOnWiedurOykNKygFkOOE0ulruQ7R45E");
});

// --- SmartLayerProxy single-slot race (open answered with the challenge) ---

/**
 * Fake SmartLayerProxy with the TCP bridge's real semantics
 * (ASyncTCPService.getResponse + TCPClient.sendMessage):
 * - each HTTP call clears the device's reply list, then "sends";
 * - a send while another call is still waiting is silently dropped;
 * - every caller returns the first reply the device sends after that.
 * The device answers getChallenge after `challengeMs` and a P256 check after
 * `checkMs`; it rotates its challenge after every check.
 */
function fakeSmartLayerProxy({ challengeMs = 200, checkMs = 300, verdict = "pass", startChallenge = "Oranges-7204ea0b" } = {}) {
  const device = { challenge: startChallenge, seen: [] };
  let waiting = false;
  let replies = [];
  let n = 0;
  async function call(url) {
    const method = new URL(url).pathname.split("/").pop();
    replies = [];
    if (!waiting) {
      waiting = true;
      device.seen.push(method);
      setTimeout(
        () => {
          let reply;
          if (method === "getChallenge") reply = device.challenge;
          else {
            reply = verdict;
            device.challenge = `Apples-${(++n).toString(16).padStart(8, "0")}`;
          }
          waiting = false;
          replies.push(reply);
        },
        method === "getChallenge" ? challengeMs : checkMs,
      );
    }
    for (;;) {
      await new Promise((r) => setTimeout(r, 10));
      if (replies.length) {
        const text = replies[0];
        return { ok: true, status: 201, text: async () => text };
      }
    }
  }
  return { device, fetchImpl: call };
}

function openBody(challenge, credentialId = "cred-1") {
  return JSON.stringify({
    challenge,
    response: makeAssertion({
      challengeB64u: webauthnChallengeFor(challenge),
      origin: "https://solarstats.percolate.one",
      rpId: "percolate.one",
      credentialId,
    }),
  });
}

function putWallet(store) {
  store.put({ userId: 1, credentialId: "cred-1", publicKey: PUB_HEX, keyAddress: KEY_ADDR, smartAccount: null, source: "created" });
}

test("fake proxy reproduces the live bug: open during a getChallenge gets the challenge back", async () => {
  // Same as COM18 on 9 Dec 2026: getChallenge, then checkGarageSigP256 300 ms
  // later -> both got "Cryptokitty-7fde13b5" and the challenge did not change.
  const proxy = fakeSmartLayerProxy();
  const base = "https://scriptproxy.example/api/0xb1a6929c36c0ad999806a96dfe718777e650f395";
  const ch = proxy.fetchImpl(`${base}/getChallenge`);
  await new Promise((r) => setTimeout(r, 50));
  const open = await (await proxy.fetchImpl(`${base}/checkGarageSigP256?sig=00`)).text();
  assert.equal(await (await ch).text(), "Oranges-7204ea0b");
  assert.equal(open, "Oranges-7204ea0b");
  assert.deepEqual(proxy.device.seen, ["getChallenge"]); // the door never got the open
});

test("open while the panel polls the challenge still reaches the door (calls are queued)", async () => {
  const proxy = fakeSmartLayerProxy();
  const { base, close, hdr, store } = await startApp({ fetchImpl: proxy.fetchImpl });
  try {
    putWallet(store);
    const poll = fetch(`${base}/api/garage/challenge`, { headers: hdr });
    await new Promise((r) => setTimeout(r, 50));
    const res = await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body: openBody("Oranges-7204ea0b") });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true, body.message);
    assert.equal((await (await poll).json()).challenge, "Oranges-7204ea0b");
    assert.deepEqual(proxy.device.seen, ["getChallenge", "checkGarageSigP256"]);
  } finally {
    close();
  }
});

test("open that collides with someone else's getChallenge is re-sent once", async () => {
  const proxy = fakeSmartLayerProxy();
  const { base, close, hdr, store } = await startApp({ fetchImpl: proxy.fetchImpl });
  try {
    putWallet(store);
    // e.g. SmartLayerWallet or another tab, not going through solarstats
    proxy.fetchImpl("https://x/api/0xb1a6929c36c0ad999806a96dfe718777e650f395/getChallenge");
    await new Promise((r) => setTimeout(r, 20));
    const res = await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body: openBody("Oranges-7204ea0b") });
    const body = await res.json();
    assert.equal(body.ok, true, body.message);
    assert.deepEqual(proxy.device.seen, ["getChallenge", "checkGarageSigP256"]);
  } finally {
    close();
  }
});

test("open answered with a challenge twice reports busy (JSON) with the current challenge", async () => {
  const { base, close, hdr, store } = await startApp({
    fetchImpl: async () => ({ ok: true, status: 201, text: async () => "Oranges-7204ea0b" }),
  });
  try {
    putWallet(store);
    const res = await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body: openBody("Oranges-7204ea0b") });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.result, "busy");
    assert.equal(body.challenge, "Oranges-7204ea0b");
    assert.match(body.message, /busy/i);
    // busy never reached the door, so pressing Open again sends again
    const again = await (await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body: openBody("Oranges-7204ea0b") })).json();
    assert.equal(again.result, "busy");
    assert.notEqual(again.repeated, true);
  } finally {
    close();
  }
});

test("a browser retry for the same challenge reuses the first attempt (one send to the door)", async () => {
  const proxy = fakeSmartLayerProxy({ checkMs: 400 });
  const { base, close, hdr, store } = await startApp({ fetchImpl: proxy.fetchImpl });
  try {
    putWallet(store);
    const body = openBody("Oranges-7204ea0b");
    const first = fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body });
    await new Promise((r) => setTimeout(r, 100));
    const second = await (await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body })).json();
    const firstBody = await (await first).json();
    assert.equal(firstBody.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.repeated, true);
    assert.deepEqual(proxy.device.seen, ["checkGarageSigP256"]);
  } finally {
    close();
  }
});

test("every open failure path answers JSON", async () => {
  const { base, close, hdr, store } = await startApp({
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  try {
    putWallet(store);
    let res = await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body: openBody("Oranges-7204ea0b") });
    assert.equal(res.status, 200);
    assert.match((await res.json()).message, /No reply/);
    for (const body of ["{}", JSON.stringify({ challenge: "Oranges-7204ea0b", response: { id: "other" } }), JSON.stringify({ challenge: "Oranges-7204ea0b", response: { id: "cred-1", response: {} } })]) {
      res = await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body });
      assert.ok(res.status >= 400 && res.status < 500, `status ${res.status}`);
      assert.equal(typeof (await res.json()).error, "string");
    }
  } finally {
    close();
  }
});

test("open sends the recovery id of the stored key so the door makes one RPC", async () => {
  let openUrl;
  const { base, close, hdr, store } = await startApp({
    fetchImpl: async (url) => {
      if (String(url).includes("/checkGarageSigP256")) openUrl = new URL(String(url));
      const text = String(url).includes("/getChallenge") ? "Oranges-7204ea0b" : "pass";
      return { ok: true, status: 200, text: async () => text };
    },
  });
  try {
    // many signatures: the hint must always be the id that recovers OUR key
    for (let i = 0; i < 12; i++) {
      store.put({ userId: 1, credentialId: "cred-1", publicKey: PUB_HEX, keyAddress: KEY_ADDR, smartAccount: null, source: "created" });
      const challenge = `Oranges-${(0x7204ea00 + i).toString(16)}`;
      const response = makeAssertion({
        challengeB64u: webauthnChallengeFor(challenge),
        origin: "https://solarstats.percolate.one",
        rpId: "percolate.one",
        credentialId: "cred-1",
      });
      const res = await fetch(`${base}/api/garage/open`, { method: "POST", headers: hdr, body: JSON.stringify({ challenge, response }) });
      assert.equal((await res.json()).ok, true);
      const q = Object.fromEntries(openUrl.searchParams);
      const recid = Number(q.recid);
      assert.ok([0, 1, 2, 3].includes(recid), `recid ${q.recid}`);
      // recompute what the door does: recover with that id, check it is this key
      const sigBytes = Buffer.from(q.sig.slice(0, 128), "hex");
      const digest = Buffer.from(rebuildDeviceDigest(q, challenge), "hex");
      const sig = p256.Signature.fromCompact(sigBytes.toString("hex")).addRecoveryBit(recid);
      const got = Buffer.from(sig.recoverPublicKey(digest).toRawBytes(false)).toString("hex");
      assert.equal(`0x${got}`, PUB_HEX);
      assert.equal(keyAddressFromPublicKey(`0x${got}`), KEY_ADDR);
      await new Promise((r) => setTimeout(r, 1)); // openGapMs is 0 in tests
    }
  } finally {
    close();
  }
});
