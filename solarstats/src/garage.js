/**
 * Garage door wallet: a passkey "account" on Base Sepolia that can open the
 * garage door, ported from SmartLayerWallet (wallet.percolate.one).
 *
 * How it matches the wallet:
 * - The passkey is a P-256 (ES256) WebAuthn credential on RP ID percolate.one
 *   (the wallet's RP ID), so a passkey made in SmartLayerWallet also works here.
 * - Key address = keccak256(x || y)[12:], the address the door recovers from a
 *   signature and checks for the Garage Door NFT (or its admin list).
 * - Account = the Coinbase Smart Wallet (v1.1) address for that passkey, exactly
 *   as the wallet derives it (viem toCoinbaseSmartAccount).
 * - Opening: WebAuthn challenge = base64url(EIP-191 hashMessage(deviceChallenge)).
 *   The door (firmware 1.2.14+) gets sig = r||s(low-s)||00, authData (hex) and
 *   clientDataJSON split around the challenge (cdPre/cdPost) with
 *   hashType=webauthn on checkGarageSigP256 (open, auto-close after 20 s). It
 *   inserts its own challenge and recomputes the digest — the challenge and a
 *   digest are never sent, so a captured request can't be replayed.
 *
 * The browser signs; this server checks the assertion against the stored key
 * and that it signs the current device challenge, then forwards it to
 * SmartLayerProxy and reports the device's "pass"/"fail".
 */
import crypto from "node:crypto";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { decodeCredentialPublicKey } from "@simplewebauthn/server/helpers";
import { p256 } from "@noble/curves/p256";
import { sha256 } from "@noble/hashes/sha256";
import { keccak_256 } from "@noble/hashes/sha3";

export const DEFAULT_GARAGE_DEVICE = "0xb1a6929c36c0ad999806a96dfe718777e650f395";
export const DEFAULT_GARAGE_API_BASE = "https://scriptproxy.percolate.one/api";
export const DEFAULT_GARAGE_NFT = "0x3158e836ec0e85A46f7a7208d91EA9837A0C6ccC";
export const DEFAULT_GARAGE_ADMINS =
  "0xC067A53c91258ba513059919E03B81CF93f57Ac7,0x7e4b1da13c4a2a73fd05e928a6ed81b0a5d3007b";
export const DEFAULT_WALLET_API = "https://wallet.percolate.one";
export const DEFAULT_BASE_SEPOLIA_RPC = "https://sepolia.base.org";
/** checkGarageSigP256 = open, then auto-close after 20 s (the wallet's "Open"). */
export const GARAGE_OPEN_ENDPOINT = "checkGarageSigP256";

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const FIRMWARE_VERSION_RE = /^\d+\.\d+\.\d+/;
const GARAGE_CHALLENGE_RE = /^[A-Za-z][A-Za-z0-9]*-[0-9a-fA-F]+$/;
const LINK_CHALLENGE_TTL_MS = 5 * 60 * 1000;

export function isAddress(value) {
  return ADDRESS_RE.test(String(value || ""));
}

export function isGarageChallenge(text) {
  const value = String(text || "").trim();
  if (!value || value.length > 64 || FIRMWARE_VERSION_RE.test(value)) return false;
  return GARAGE_CHALLENGE_RE.test(value);
}

/**
 * Same rule as SmartLayerWallet: any *.percolate.one page uses RP ID percolate.one
 * so the wallet's passkeys are offered here too. Elsewhere use the page's host.
 */
export function deriveGarageRpId(origin, override = "") {
  if (override) return override;
  let host = "localhost";
  try {
    host = new URL(origin).hostname || "localhost";
  } catch {
    // keep localhost
  }
  if (host === "percolate.one" || host.endsWith(".percolate.one")) return "percolate.one";
  return host;
}

export function garageConfigFromEnv(env = process.env) {
  const list = (v) =>
    String(v || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  return {
    apiBase: (env.GARAGE_API_BASE || DEFAULT_GARAGE_API_BASE).replace(/\/$/, ""),
    defaultDevice: isAddress(env.GARAGE_DEVICE_ADDRESS)
      ? env.GARAGE_DEVICE_ADDRESS
      : DEFAULT_GARAGE_DEVICE,
    rpIdOverride: env.GARAGE_RP_ID || "",
    nftAddress: isAddress(env.GARAGE_NFT_ADDRESS) ? env.GARAGE_NFT_ADDRESS : DEFAULT_GARAGE_NFT,
    adminAddresses: list(env.GARAGE_ADMIN_ADDRESSES || DEFAULT_GARAGE_ADMINS),
    rpcUrl: env.GARAGE_RPC_URL || DEFAULT_BASE_SEPOLIA_RPC,
    walletApi: env.GARAGE_WALLET_API === "off" ? "" : (env.GARAGE_WALLET_API || DEFAULT_WALLET_API).replace(/\/$/, ""),
  };
}

// ---- small byte helpers -----------------------------------------------------

const b64u = {
  decode: (s) => new Uint8Array(Buffer.from(String(s || ""), "base64url")),
  encode: (bytes) => Buffer.from(bytes).toString("base64url"),
};

function toHex(bytes) {
  return Buffer.from(bytes).toString("hex");
}

function fromHex(hex) {
  const h = String(hex || "").replace(/^0x/i, "");
  return new Uint8Array(Buffer.from(h, "hex"));
}

/** EIP-191 personal-message hash (viem hashMessage) of a UTF-8 string. */
export function hashMessage(text) {
  const msg = Buffer.from(String(text), "utf8");
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`, "utf8");
  return keccak_256(Buffer.concat([prefix, msg]));
}

/** The WebAuthn challenge (base64url) the wallet signs for a device challenge. */
export function webauthnChallengeFor(deviceChallenge) {
  return b64u.encode(hashMessage(deviceChallenge));
}

/** 0x04||x||y (or x||y) -> 0x-address the door recovers. */
export function keyAddressFromPublicKey(publicKeyHex) {
  let hex = String(publicKeyHex || "").replace(/^0x/i, "");
  if (hex.length === 130 && hex.startsWith("04")) hex = hex.slice(2);
  if (hex.length !== 128) throw new Error("Invalid P-256 public key length");
  const hash = keccak_256(fromHex(hex));
  return `0x${toHex(hash).slice(-40)}`;
}

/** COSE EC2 P-256 key from a registration -> 0x04||x||y hex. */
export function coseToUncompressedHex(coseBytes) {
  const key = decodeCredentialPublicKey(new Uint8Array(coseBytes));
  const kty = key.get(1);
  const alg = key.get(3);
  const crv = key.get(-1);
  const x = key.get(-2);
  const y = key.get(-3);
  if (kty !== 2 || crv !== 1 || (alg != null && alg !== -7) || !x || !y) {
    throw Object.assign(new Error("Passkey must be a P-256 (ES256) key"), { status: 400 });
  }
  return `0x04${toHex(x)}${toHex(y)}`;
}

/** sha256(authenticatorData || sha256(clientDataJSON)) — what WebAuthn signs. */
export function webauthnDigest(authData, clientDataJSON) {
  const msg = new Uint8Array(authData.length + 32);
  msg.set(authData, 0);
  msg.set(sha256(clientDataJSON), authData.length);
  return sha256(msg);
}

function parseLowS(derBytes) {
  let sig;
  try {
    sig = p256.Signature.fromDER(derBytes);
  } catch {
    throw Object.assign(new Error("Bad passkey signature"), { status: 400 });
  }
  return sig.hasHighS() ? sig.normalizeS() : sig;
}

/** DER signature -> the door's 65-byte hex: r || s (low-s) || recid 00. */
export function derToDeviceSig(derBytes) {
  const sig = parseLowS(derBytes);
  return `${sig.r.toString(16).padStart(64, "0")}${sig.s.toString(16).padStart(64, "0")}00`;
}

/** Candidate public keys (0x04||x||y hex) that verify this assertion. */
export function recoverPublicKeys(derBytes, digest) {
  const sig = parseLowS(derBytes);
  const out = [];
  for (const bit of [0, 1]) {
    try {
      const point = sig.addRecoveryBit(bit).recoverPublicKey(digest);
      const raw = point.toRawBytes(false);
      if (p256.verify(sig.toCompactRawBytes(), digest, raw)) {
        const hex = `0x${toHex(raw)}`;
        if (!out.includes(hex)) out.push(hex);
      }
    } catch {
      // that recovery bit has no point
    }
  }
  return out;
}

/**
 * Which of the door's recovery ids (0-3) turns this signature into `publicKey`.
 * Sent as `recid` so the door recovers once and makes ONE NFT RPC instead of
 * trying every candidate (each RPC costs the door 2.5-4.5 s). A wrong or
 * missing hint is harmless: the door still derives the address itself.
 */
export function findRecoveryId(derBytes, digest, publicKeyHex) {
  const want = String(publicKeyHex).toLowerCase().replace(/^0x/, "");
  const sig = parseLowS(derBytes);
  for (let bit = 0; bit < 4; bit++) {
    try {
      const raw = sig.addRecoveryBit(bit).recoverPublicKey(digest).toRawBytes(false);
      if (toHex(raw) === want) return bit;
    } catch {
      // that recovery bit has no point
    }
  }
  return null;
}

function fail(status, error) {
  return Object.assign(new Error(error), { status, code: error });
}

/**
 * Check a WebAuthn get() response: type, challenge, origin, RP ID hash, UP+UV.
 * Optionally verify the signature with a known public key.
 * Returns the decoded parts plus the door's sig/digest.
 */
export function checkAssertion(response, { expectedChallenge, origin, rpId, publicKey } = {}) {
  const r = response?.response;
  if (!response?.id || !r?.clientDataJSON || !r?.authenticatorData || !r?.signature) {
    throw fail(400, "bad_assertion");
  }
  const clientDataBytes = b64u.decode(r.clientDataJSON);
  const authData = b64u.decode(r.authenticatorData);
  const der = b64u.decode(r.signature);
  let clientData;
  try {
    clientData = JSON.parse(Buffer.from(clientDataBytes).toString("utf8"));
  } catch {
    throw fail(400, "bad_client_data");
  }
  if (clientData.type !== "webauthn.get") throw fail(400, "bad_client_data");
  if (!expectedChallenge || clientData.challenge !== expectedChallenge) {
    throw fail(400, "challenge_mismatch");
  }
  if (clientData.origin !== origin) throw fail(400, "origin_mismatch");
  if (authData.length < 37) throw fail(400, "bad_authenticator_data");
  const rpIdHash = sha256(Buffer.from(rpId, "utf8"));
  if (Buffer.compare(Buffer.from(authData.slice(0, 32)), Buffer.from(rpIdHash)) !== 0) {
    throw fail(400, "rp_id_mismatch");
  }
  const flags = authData[32];
  if (!(flags & 0x01) || !(flags & 0x04)) throw fail(400, "user_verification_required");
  const digest = webauthnDigest(authData, clientDataBytes);
  if (publicKey) {
    const sig = parseLowS(der);
    if (!p256.verify(sig.toCompactRawBytes(), digest, fromHex(publicKey))) {
      throw fail(400, "bad_signature");
    }
  }
  return {
    credentialId: response.id,
    der,
    digest,
    recid: publicKey ? findRecoveryId(der, digest, publicKey) : null,
    deviceSig: derToDeviceSig(der),
    authDataHex: toHex(authData),
    clientDataJSON: Buffer.from(clientDataBytes).toString("utf8"),
  };
}

const CHALLENGE_KEY = '"challenge":"';

/**
 * Split clientDataJSON around the challenge value (firmware 1.2.14+). The door
 * inserts base64url(hashMessage(its own challenge)) between the halves and
 * recomputes the digest; the challenge and a digest are never sent.
 */
export function splitClientDataJSON(clientDataJSON, expectedChallengeB64) {
  const at = clientDataJSON.indexOf(CHALLENGE_KEY);
  if (at < 0 || clientDataJSON.indexOf(CHALLENGE_KEY, at + 1) >= 0) throw fail(400, "bad_client_data");
  const start = at + CHALLENGE_KEY.length;
  const end = clientDataJSON.indexOf('"', start);
  if (end < 0 || clientDataJSON.slice(start, end) !== expectedChallengeB64) throw fail(400, "challenge_mismatch");
  return { cdPre: clientDataJSON.slice(0, start), cdPost: clientDataJSON.slice(end) };
}

/** Same reconstruction as the firmware (WebAuthnBinding.c); used by tests. */
export function rebuildDeviceDigest({ authData, cdPre, cdPost }, deviceChallenge) {
  const clientData = Buffer.from(cdPre + webauthnChallengeFor(deviceChallenge) + cdPost, "utf8");
  return toHex(webauthnDigest(fromHex(authData), new Uint8Array(clientData)));
}

/** checkGarageSigP256 query params: sig, authData, cdPre, cdPost, hashType (+ recid hint). */
export function deviceProofParams(signed, deviceChallenge) {
  const { cdPre, cdPost } = splitClientDataJSON(signed.clientDataJSON, webauthnChallengeFor(deviceChallenge));
  const params = new URLSearchParams({
    sig: signed.deviceSig,
    authData: signed.authDataHex,
    cdPre,
    cdPost,
    hashType: "webauthn",
  });
  // Firmware 1.2.16+ recovers only this id; older firmware ignores the key.
  if (Number.isInteger(signed.recid)) params.set("recid", String(signed.recid));
  return params;
}

// ---- storage ------------------------------------------------------------------

/** One garage passkey per site login, in the main solarstats database. */
export function createGarageWalletStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS garage_wallets (
      user_id INTEGER PRIMARY KEY,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      key_address TEXT NOT NULL,
      smart_account TEXT,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  const rowToWallet = (row) =>
    row && {
      userId: row.user_id,
      credentialId: row.credential_id,
      publicKey: row.public_key,
      keyAddress: row.key_address,
      smartAccount: row.smart_account,
      source: row.source,
      createdAt: row.created_at,
    };
  return {
    get: (userId) =>
      rowToWallet(db.prepare("SELECT * FROM garage_wallets WHERE user_id = ?").get(userId)),
    put: (w) =>
      db
        .prepare(
          `INSERT INTO garage_wallets (user_id, credential_id, public_key, key_address, smart_account, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET credential_id = excluded.credential_id,
             public_key = excluded.public_key, key_address = excluded.key_address,
             smart_account = excluded.smart_account, source = excluded.source,
             created_at = excluded.created_at`,
        )
        .run(
          w.userId,
          w.credentialId,
          w.publicKey,
          w.keyAddress,
          w.smartAccount || null,
          w.source,
          new Date().toISOString(),
        ),
    setSmartAccount: (userId, addr) =>
      db.prepare("UPDATE garage_wallets SET smart_account = ? WHERE user_id = ?").run(addr, userId),
    remove: (userId) => db.prepare("DELETE FROM garage_wallets WHERE user_id = ?").run(userId),
  };
}

/** In-memory store with the same shape (tests). */
export function createMemoryGarageWalletStore() {
  const rows = new Map();
  return {
    get: (userId) => rows.get(userId) || null,
    put: (w) => rows.set(w.userId, { ...w, createdAt: new Date().toISOString() }),
    setSmartAccount: (userId, addr) => {
      const w = rows.get(userId);
      if (w) w.smartAccount = addr;
    },
    remove: (userId) => rows.delete(userId),
  };
}

// ---- Base Sepolia reads ---------------------------------------------------------

/** Smart-account address and NFT balance, via viem (loaded lazily). */
export function createBaseSepoliaChain({ rpcUrl, nftAddress, rpId }) {
  let clientPromise;
  async function client() {
    if (!clientPromise) {
      clientPromise = (async () => {
        const { createPublicClient, http } = await import("viem");
        const { baseSepolia } = await import("viem/chains");
        return createPublicClient({ chain: baseSepolia, transport: http(rpcUrl, { timeout: 10_000 }) });
      })();
    }
    return clientPromise;
  }
  return {
    async smartAccountAddress(credentialId, publicKeyHex) {
      const { toCoinbaseSmartAccount, toWebAuthnAccount } = await import(
        "viem/account-abstraction"
      );
      const xy = `0x${String(publicKeyHex).replace(/^0x04/i, "").replace(/^0x/i, "")}`;
      const owner = toWebAuthnAccount({ credential: { id: credentialId, publicKey: xy }, rpId });
      const account = await toCoinbaseSmartAccount({
        client: await client(),
        owners: [owner],
        version: "1.1", // same as SmartLayerWallet
      });
      return account.address;
    },
    async nftBalance(address) {
      const c = await client();
      const result = await c.readContract({
        address: nftAddress,
        abi: [
          {
            name: "balanceOf",
            type: "function",
            stateMutability: "view",
            inputs: [{ name: "owner", type: "address" }],
            outputs: [{ type: "uint256" }],
          },
        ],
        functionName: "balanceOf",
        args: [address],
      });
      return BigInt(result);
    },
  };
}

// ---- routes ---------------------------------------------------------------------

/**
 * @param app express app
 * @param opts.store createGarageWalletStore(db)
 * @param opts.requireApproved / opts.requireSite / opts.requireSiteAdmin  same as server.js
 * @param opts.isSiteAdmin (req) => boolean
 * @param opts.getSettings (site) => { enabled, deviceAddress, users }
 * @param opts.saveSettings (site, patch) => void
 * @param opts.origin () => expected page origin (https://solarstats.percolate.one)
 * @param opts.config garageConfigFromEnv()
 * @param opts.chain createBaseSepoliaChain(...) (or a stub in tests)
 * @param opts.fetchImpl fetch (stub in tests)
 */
/**
 * Run device calls one at a time per door.
 *
 * SmartLayerProxy's TCP bridge has one slot per device: TCPClient.sendMessage
 * silently drops a request while an earlier one is still waiting, and
 * ASyncTCPService.getResponse then returns whatever reply the device sends
 * next. So an open sent while a getChallenge is in flight never reaches the
 * door, and the proxy answers it (HTTP 201) with the getChallenge reply — the
 * door's current challenge. Never overlap our own calls to the same door.
 */
export function createDeviceQueue() {
  const tails = new Map();
  return function withDevice(device, fn) {
    const key = String(device).toLowerCase();
    const run = (tails.get(key) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    tails.set(key, tail);
    tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
}

export function registerGarageRoutes(app, opts) {
  const { store, requireApproved, requireSite, requireSiteAdmin, config, chain } = opts;
  const fetchImpl = opts.fetchImpl || fetch;
  const isSiteAdmin = opts.isSiteAdmin || (() => false);
  const getSettings = opts.getSettings;
  const saveSettings = opts.saveSettings;
  const origin = () => opts.origin();
  const rpId = () => deriveGarageRpId(origin(), config.rpIdOverride);
  const lastOpen = new Map();
  const OPEN_GAP_MS = opts.openGapMs ?? 3000;
  const BUSY_RETRY_MS = opts.busyRetryMs ?? 400;
  const ATTEMPT_TTL_MS = 2 * 60 * 1000;
  const withDevice = createDeviceQueue();
  /** In-flight getChallenge per door, shared by every tab polling it. */
  const challengeReads = new Map();
  /** `${userId}:${challenge}` -> promise of the open result (retries reuse it). */
  const attempts = new Map();

  function mayUse(req, settings) {
    return settings.users === "site" || isSiteAdmin(req);
  }

  function gate(req, res, next) {
    const settings = getSettings(req.site);
    if (!settings.enabled) return res.status(404).json({ error: "garage_disabled" });
    if (!mayUse(req, settings)) return res.status(403).json({ error: "forbidden" });
    req.garage = settings;
    return next();
  }

  const guard = [requireApproved, requireSite, gate];

  async function deviceText(url, timeoutMs) {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = (await res.text()).trim();
    return { status: res.status, ok: res.ok, text };
  }

  async function readChallengeNow(device) {
    const url = `${config.apiBase}/${device}/getChallenge`;
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await deviceText(url, 10_000);
        if (r.ok && isGarageChallenge(r.text)) return r.text;
        last = new Error(r.ok ? "not_a_challenge" : `device_http_${r.status}`);
      } catch (err) {
        last = err;
      }
      // TcpBridge sometimes returns the previous reply (e.g. getVersion) once.
      await new Promise((r) => setTimeout(r, 250));
    }
    throw last;
  }

  function readChallenge(device) {
    const key = String(device).toLowerCase();
    let p = challengeReads.get(key);
    if (!p) {
      p = withDevice(device, () => readChallengeNow(device)).finally(() => challengeReads.delete(key));
      challengeReads.set(key, p);
    }
    return p;
  }

  async function ensureSmartAccount(wallet) {
    if (wallet.smartAccount || !chain) return wallet.smartAccount || null;
    try {
      const addr = await chain.smartAccountAddress(wallet.credentialId, wallet.publicKey);
      store.setSmartAccount(wallet.userId, addr);
      return addr;
    } catch (err) {
      console.warn("[garage] smart account lookup failed:", err?.message || err);
      return null;
    }
  }

  function walletView(wallet, smartAccount) {
    if (!wallet) return null;
    return {
      credentialId: wallet.credentialId,
      keyAddress: wallet.keyAddress,
      smartAccount: smartAccount ?? wallet.smartAccount ?? null,
      source: wallet.source,
      isAdminKey: config.adminAddresses.includes(wallet.keyAddress.toLowerCase()),
    };
  }

  async function saveWallet(req, { credentialId, publicKey, source }) {
    const keyAddress = keyAddressFromPublicKey(publicKey);
    const wallet = { userId: req.user.id, credentialId, publicKey, keyAddress, smartAccount: null, source };
    store.put(wallet);
    const smartAccount = await ensureSmartAccount(store.get(req.user.id) || wallet);
    return walletView(store.get(req.user.id) || wallet, smartAccount);
  }

  function sendError(res, err, fallback) {
    const status = err?.status || 500;
    if (status >= 500) console.warn("[garage]", fallback, err?.message || err);
    return res.status(status).json({ error: err?.code || (status < 500 ? err.message : fallback) });
  }

  // --- dashboard ---

  app.get("/api/garage", ...guard, async (req, res) => {
    const wallet = store.get(req.user.id);
    const smartAccount = wallet ? await ensureSmartAccount(wallet) : null;
    res.set("Cache-Control", "no-store");
    res.json({
      enabled: true,
      deviceAddress: req.garage.deviceAddress,
      rpId: rpId(),
      network: "Base Sepolia",
      wallet: walletView(wallet, smartAccount),
    });
  });

  app.get("/api/garage/challenge", ...guard, async (req, res) => {
    try {
      const challenge = await readChallenge(req.garage.deviceAddress);
      res.set("Cache-Control", "no-store");
      res.json({ challenge, webauthnChallenge: webauthnChallengeFor(challenge) });
    } catch (err) {
      res.status(502).json({ error: "device_unreachable", detail: String(err?.message || err) });
    }
  });

  app.get("/api/garage/access", ...guard, async (req, res) => {
    const wallet = store.get(req.user.id);
    if (!wallet) return res.status(404).json({ error: "no_wallet" });
    const isAdminKey = config.adminAddresses.includes(wallet.keyAddress.toLowerCase());
    try {
      const balance = chain ? await chain.nftBalance(wallet.keyAddress) : null;
      res.json({
        keyAddress: wallet.keyAddress,
        nftBalance: balance == null ? null : balance.toString(),
        isAdminKey,
        hasAccess: isAdminKey || (balance != null && balance > 0n),
      });
    } catch (err) {
      res.json({ keyAddress: wallet.keyAddress, nftBalance: null, isAdminKey, hasAccess: isAdminKey, error: "rpc_failed" });
    }
  });

  // --- create a new passkey account ---

  app.post("/api/garage/wallet/register/options", ...guard, async (req, res) => {
    try {
      const existing = store.get(req.user.id);
      const options = await generateRegistrationOptions({
        rpName: "SmartLayerWallet",
        rpID: rpId(),
        userName: `garage · ${req.user.email}`,
        userDisplayName: `Garage door (${req.user.email})`,
        // Random user handle so we never overwrite another passkey (the wallet
        // uses fixed handles such as "garage-user" on the same RP ID).
        userID: crypto.randomBytes(16),
        attestationType: "none",
        supportedAlgorithmIDs: [-7], // P-256 only: the door verifies secp256r1
        excludeCredentials: existing ? [{ id: existing.credentialId }] : [],
        authenticatorSelection: {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
      });
      req.session.garageReg = { challenge: options.challenge, at: Date.now() };
      res.json(options);
    } catch (err) {
      sendError(res, err, "register_options_failed");
    }
  });

  app.post("/api/garage/wallet/register/verify", ...guard, async (req, res) => {
    const pending = req.session.garageReg;
    req.session.garageReg = null;
    if (!pending || Date.now() - pending.at > LINK_CHALLENGE_TTL_MS) {
      return res.status(400).json({ error: "challenge_expired" });
    }
    try {
      const verification = await verifyRegistrationResponse({
        response: req.body,
        expectedChallenge: pending.challenge,
        expectedOrigin: origin(),
        expectedRPID: rpId(),
        requireUserVerification: true,
      });
      if (!verification.verified || !verification.registrationInfo) throw fail(400, "registration_failed");
      const { credential } = verification.registrationInfo;
      const publicKey = coseToUncompressedHex(credential.publicKey);
      res.json({ wallet: await saveWallet(req, { credentialId: credential.id, publicKey, source: "created" }) });
    } catch (err) {
      sendError(res, { status: err.status || 400, code: err.code, message: err.message }, "registration_failed");
    }
  });

  // --- use an existing SmartLayerWallet passkey (same RP ID) ---

  app.post("/api/garage/wallet/link/options", ...guard, (req, res) => {
    const challenge = b64u.encode(crypto.randomBytes(32));
    const challenge2 = b64u.encode(crypto.randomBytes(32));
    req.session.garageLink = { challenge, challenge2, at: Date.now() };
    res.json({ challenge, challenge2, rpId: rpId(), userVerification: "required", timeout: 60000 });
  });

  app.post("/api/garage/wallet/link/verify", ...guard, async (req, res) => {
    const pending = req.session.garageLink;
    if (!pending || Date.now() - pending.at > LINK_CHALLENGE_TTL_MS) {
      req.session.garageLink = null;
      return res.status(400).json({ error: "challenge_expired" });
    }
    try {
      const { response, response2 } = req.body || {};
      const first = checkAssertion(response, {
        expectedChallenge: pending.challenge,
        origin: origin(),
        rpId: rpId(),
      });

      // 1) Ask SmartLayerWallet for the stored public key, then verify with it.
      let publicKey = null;
      if (config.walletApi && !response2) {
        try {
          const r = await fetchImpl(
            `${config.walletApi}/api/passkey/${encodeURIComponent(first.credentialId)}`,
            { signal: AbortSignal.timeout(8000) },
          );
          if (r.ok) {
            const data = await r.json();
            if (
              /^(0x)?04[0-9a-fA-F]{128}$/.test(String(data?.publicKey || "")) &&
              (!data.rpId || data.rpId === rpId())
            ) {
              checkAssertion(response, {
                expectedChallenge: pending.challenge,
                origin: origin(),
                rpId: rpId(),
                publicKey: data.publicKey,
              });
              publicKey = data.publicKey.startsWith("0x") ? data.publicKey : `0x${data.publicKey}`;
            }
          }
        } catch (err) {
          if (err?.code === "bad_signature") throw err;
          // wallet API unreachable: fall back to recovery
        }
      }

      // 2) Otherwise recover the key from two assertions (same as the wallet's /recover).
      if (!publicKey) {
        if (!response2) {
          return res.json({ needSecond: true, credentialId: first.credentialId, challenge: pending.challenge2 });
        }
        if (response2.id !== first.credentialId) throw fail(400, "different_passkey");
        const second = checkAssertion(response2, {
          expectedChallenge: pending.challenge2,
          origin: origin(),
          rpId: rpId(),
        });
        const a = recoverPublicKeys(first.der, first.digest);
        const b = recoverPublicKeys(second.der, second.digest);
        publicKey = a.find((k) => b.includes(k)) || null;
        if (!publicKey) throw fail(400, "recovery_failed");
      }

      req.session.garageLink = null;
      res.json({
        wallet: await saveWallet(req, { credentialId: first.credentialId, publicKey, source: "linked" }),
      });
    } catch (err) {
      req.session.garageLink = null;
      sendError(res, err, "link_failed");
    }
  });

  app.delete("/api/garage/wallet", ...guard, (req, res) => {
    store.remove(req.user.id);
    res.json({ ok: true });
  });

  // --- open the door ---

  /** Send the proof to the door; returns the JSON body for the browser. */
  async function sendOpen({ req, wallet, challenge, url }) {
    const started = Date.now();
    const device = req.garage.deviceAddress;
    return withDevice(device, async () => {
      let r;
      for (let attempt = 1; ; attempt++) {
        try {
          r = await deviceText(url, 45_000);
        } catch (err) {
          console.warn(`[garage] open by ${req.user.email}: no reply from the proxy (${err?.name || "error"}: ${err?.message || err})`);
          return {
            ok: false,
            result: "",
            httpStatus: 0,
            elapsedMs: Date.now() - started,
            message: "No reply from the door (it may be offline). Try again in a moment.",
          };
        }
        console.log(
          `[garage] open by ${req.user.email} key ${wallet.keyAddress} -> HTTP ${r.status} "${r.text.slice(0, 40)}" in ${Date.now() - started} ms` +
            (attempt > 1 ? ` (attempt ${attempt})` : ""),
        );
        // The reply is the challenge we signed: the proxy dropped our request
        // (another call to this door was in flight) and handed us that call's
        // getChallenge reply. The door never saw the proof and its challenge is
        // unchanged, so the same proof is still good: send it once more.
        if (r.ok && r.text === challenge && attempt < 2) {
          await new Promise((done) => setTimeout(done, BUSY_RETRY_MS));
          continue;
        }
        break;
      }
      const result = r.text.toLowerCase();
      const ok = r.ok && result === "pass";
      const busy = r.ok && isGarageChallenge(r.text);
      return {
        ok,
        result: busy ? "busy" : r.text.slice(0, 200),
        httpStatus: r.status,
        elapsedMs: Date.now() - started,
        ...(busy ? { challenge: r.text, webauthnChallenge: webauthnChallengeFor(r.text) } : {}),
        message: ok
          ? "The door accepted your key and is opening. It closes again after about 20 seconds."
          : result === "fail"
            ? "The door refused this key. It needs a Garage Door NFT (or to be on the door's admin list)."
            : busy
              ? r.text === challenge
                ? "The door was busy answering another request and didn't get your key. Nothing was opened — press Open again."
                : "The door's challenge changed before your key reached it. Nothing was opened — press Open again."
              : r.ok
                ? `Unexpected reply from the door: ${r.text.slice(0, 80) || "(empty)"}`
                : `SmartLayerProxy error ${r.status}${r.text ? `: ${r.text.slice(0, 80)}` : ""}`,
      };
    });
  }

  app.post("/api/garage/open", ...guard, async (req, res) => {
    const received = Date.now();
    const wallet = store.get(req.user.id);
    if (!wallet) return res.status(400).json({ error: "no_wallet" });
    const { challenge, response } = req.body || {};
    if (!isGarageChallenge(challenge)) return res.status(400).json({ error: "bad_challenge" });
    if (response?.id !== wallet.credentialId) return res.status(400).json({ error: "wrong_passkey" });
    console.log(`[garage] open request by ${req.user.email} for ${challenge}`);
    res.on("close", () => {
      if (!res.writableFinished) {
        console.warn(`[garage] open by ${req.user.email}: connection closed before the reply (after ${Date.now() - received} ms)`);
      }
    });
    // A browser retry (after a 502 or a dropped connection) for the same
    // signed challenge gets the first attempt's result, never a second send.
    const attemptKey = `${req.user.id}:${challenge}`;
    const earlier = attempts.get(attemptKey);
    if (earlier) {
      console.log(`[garage] open by ${req.user.email}: retry for ${challenge}, reusing the first attempt`);
      return res.json({ ...(await earlier), repeated: true });
    }
    const now = Date.now();
    if (now - (lastOpen.get(req.user.id) || 0) < OPEN_GAP_MS) {
      return res.status(429).json({ error: "too_fast" });
    }
    let signed;
    try {
      signed = checkAssertion(response, {
        expectedChallenge: webauthnChallengeFor(challenge),
        origin: origin(),
        rpId: rpId(),
        publicKey: wallet.publicKey,
      });
    } catch (err) {
      return sendError(res, err, "bad_assertion");
    }
    let params;
    try {
      params = deviceProofParams(signed, challenge);
    } catch (err) {
      return sendError(res, err, "bad_assertion");
    }
    lastOpen.set(req.user.id, now);
    const url = `${config.apiBase}/${req.garage.deviceAddress}/${GARAGE_OPEN_ENDPOINT}?${params}`;
    const attempt = sendOpen({ req, wallet, challenge, url });
    attempts.set(attemptKey, attempt);
    // Keep a finished attempt only if the door answered it (pass/fail): a
    // "busy" or no-reply attempt never reached the door, so a fresh press
    // with the same challenge must be sent again.
    const forget = () => {
      if (attempts.get(attemptKey) === attempt) attempts.delete(attemptKey);
    };
    attempt.then((r) => {
      if (r.result === "busy" || !r.httpStatus || r.httpStatus >= 400) forget();
    }, forget);
    setTimeout(forget, ATTEMPT_TTL_MS).unref?.();
    try {
      return res.json(await attempt);
    } catch (err) {
      return sendError(res, err, "open_failed");
    }
  });

  // --- admin ---

  app.get("/api/admin/garage", requireSiteAdmin, (req, res) => {
    res.json({ ...getSettings(req.site), defaultDevice: config.defaultDevice, rpId: rpId() });
  });

  app.post("/api/admin/garage", requireSiteAdmin, (req, res) => {
    const body = req.body || {};
    const patch = {};
    if (body.enabled != null) patch.enabled = !!body.enabled;
    if (body.users != null) {
      if (body.users !== "admin" && body.users !== "site") return res.status(400).json({ error: "bad_users" });
      patch.users = body.users;
    }
    if (body.deviceAddress != null) {
      const addr = String(body.deviceAddress).trim();
      if (addr && !isAddress(addr)) return res.status(400).json({ error: "bad_device_address" });
      patch.deviceAddress = addr; // empty = back to the default
    }
    saveSettings(req.site, patch);
    res.json({ ...getSettings(req.site), defaultDevice: config.defaultDevice, rpId: rpId() });
  });
}

/** Per-site settings kept in the site's meta table. */
export function garageSettingsFromMeta(getMeta, setMeta, config) {
  return {
    getSettings(site) {
      const device = getMeta(site.db, "garage_device");
      return {
        enabled: getMeta(site.db, "garage_enabled") === "1",
        deviceAddress: isAddress(device) ? device : config.defaultDevice,
        deviceOverride: isAddress(device) ? device : "",
        users: getMeta(site.db, "garage_users") === "site" ? "site" : "admin",
      };
    },
    saveSettings(site, patch) {
      if (patch.enabled != null) setMeta(site.db, "garage_enabled", patch.enabled ? "1" : "0");
      if (patch.users != null) setMeta(site.db, "garage_users", patch.users);
      if (patch.deviceAddress != null) setMeta(site.db, "garage_device", patch.deviceAddress);
    },
  };
}
