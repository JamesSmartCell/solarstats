// Garage door wallet panel (port of SmartLayerWallet's garage page).
// The browser only talks to this server: it fetches the door's challenge,
// asks the passkey to sign it, and posts the assertion to /api/garage/open,
// which checks it and forwards it to SmartLayerProxy.
import {
  startAuthentication,
  startRegistration,
} from "https://unpkg.com/@simplewebauthn/browser@13.1.0/esm/index.js";

const SITE = document.querySelector('meta[name="solarstats-site"]')?.content || "home";
const CHALLENGE_REFRESH_MS = 60_000;

function withSite(path) {
  const u = new URL(path, location.origin);
  if (SITE && SITE !== "home") u.searchParams.set("site", SITE);
  return `${u.pathname}${u.search}`;
}

const $ = (id) => document.getElementById(id);
const ui = {
  section: $("garageSection"),
  setup: $("garageSetup"),
  createBtn: $("garageCreateBtn"),
  linkBtn: $("garageLinkBtn"),
  setupNote: $("garageSetupNote"),
  account: $("garageAccount"),
  smartAddr: $("garageSmartAddr"),
  keyAddr: $("garageKeyAddr"),
  access: $("garageAccess"),
  challenge: $("garageChallenge"),
  refreshBtn: $("garageRefreshBtn"),
  unlinkBtn: $("garageUnlinkBtn"),
  openBtn: $("garageOpenBtn"),
  busy: $("garageBusy"),
  busyText: $("garageBusyText"),
  modal: $("garageModal"),
  modalTitle: $("garageModalTitle"),
  modalText: $("garageModalText"),
  modalClose: $("garageModalClose"),
};

/** No JSON from our server: the request was lost on the way (Caddy 502/503/504 or network). */
const GATEWAY_RETRY = new Set([0, 502, 503, 504]);

const state = { info: null, challenge: null, webauthnChallenge: null, hasAccess: null, busy: false };

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(withSite(path), {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

function short(addr) {
  return addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "—";
}

function setBusy(on, text = "Waiting for your passkey…") {
  state.busy = on;
  ui.busy.hidden = !on;
  ui.busyText.textContent = text;
  paintButton();
}

function popup(ok, title, text) {
  ui.modal.classList.toggle("ok", ok);
  ui.modal.classList.toggle("fail", !ok);
  ui.modalTitle.textContent = title;
  ui.modalText.textContent = text;
  ui.modal.hidden = false;
  ui.modalClose.focus();
}

ui.modalClose?.addEventListener("click", () => {
  ui.modal.hidden = true;
});

function passkeyError(err) {
  if (err?.name === "NotAllowedError") return "The passkey request was cancelled or timed out.";
  if (err?.name === "InvalidStateError") return "This passkey is already set up here.";
  if (err?.name === "SecurityError") return "This page cannot use passkeys for percolate.one.";
  return err?.message || String(err);
}

function paintButton() {
  const ready = Boolean(state.info?.wallet && state.challenge);
  ui.openBtn.disabled = state.busy || !ready || state.hasAccess === false;
  ui.openBtn.title =
    state.hasAccess === false
      ? "This key has no Garage Door NFT"
      : !state.challenge
        ? "Waiting for the door's challenge"
        : "";
}

function paintCopy(el, value) {
  el.textContent = value || "—";
  el.dataset.full = value || "";
}

function paint() {
  const info = state.info;
  if (!info) {
    ui.section.hidden = true;
    return;
  }
  ui.section.hidden = false;
  const w = info.wallet;
  ui.setup.hidden = Boolean(w);
  ui.account.hidden = !w;
  if (w) {
    paintCopy(ui.smartAddr, w.smartAccount || "");
    if (!w.smartAccount) ui.smartAddr.textContent = "(could not read from Base Sepolia — try again later)";
    paintCopy(ui.keyAddr, w.keyAddress);
  }
  ui.challenge.textContent = state.challenge || "Fetching from the door…";
  paintButton();
}

async function loadChallenge() {
  if (!state.info) return;
  const { res, data } = await api("/api/garage/challenge");
  if (res.ok) {
    state.challenge = data.challenge;
    state.webauthnChallenge = data.webauthnChallenge;
  } else {
    state.challenge = null;
    state.webauthnChallenge = null;
    ui.challenge.textContent = "Door not reachable — tap refresh to try again";
    paintButton();
    return;
  }
  paint();
}

async function loadAccess() {
  if (!state.info?.wallet) return;
  const { res, data } = await api("/api/garage/access");
  if (!res.ok) return;
  if (data.isAdminKey) {
    state.hasAccess = true;
    ui.access.textContent = "Door access: admin key";
  } else if (data.nftBalance == null) {
    state.hasAccess = null; // unknown: let the door decide
    ui.access.textContent = "Door access: couldn't check the Garage Door NFT just now";
  } else {
    const n = Number(data.nftBalance);
    state.hasAccess = n > 0;
    ui.access.textContent =
      n > 0
        ? `Door access: ${n} Garage Door key${n === 1 ? "" : "s"} (NFT)`
        : "Door access: none yet — send a Garage Door NFT to the key address above";
  }
  ui.access.classList.toggle("bad", state.hasAccess === false);
  paintButton();
}

async function loadInfo() {
  const { res, data } = await api("/api/garage");
  if (!res.ok) {
    state.info = null; // disabled, or not allowed for this login
    paint();
    return false;
  }
  state.info = data;
  paint();
  return true;
}

async function createAccount() {
  ui.setupNote.textContent = "";
  setBusy(true, "Creating your passkey…");
  try {
    const { res, data: optionsJSON } = await api("/api/garage/wallet/register/options", { method: "POST" });
    if (!res.ok) throw new Error(optionsJSON.error || `HTTP ${res.status}`);
    const attestation = await startRegistration({ optionsJSON });
    const { res: vres, data } = await api("/api/garage/wallet/register/verify", {
      method: "POST",
      body: attestation,
    });
    if (!vres.ok) throw new Error(data.error || `HTTP ${vres.status}`);
    state.info.wallet = data.wallet;
    paint();
    loadAccess();
  } catch (err) {
    ui.setupNote.textContent = `Could not create the passkey: ${passkeyError(err)}`;
  } finally {
    setBusy(false);
  }
}

async function linkWallet() {
  ui.setupNote.textContent = "";
  setBusy(true, "Choose your SmartLayerWallet passkey…");
  try {
    const { res, data: opts } = await api("/api/garage/wallet/link/options", { method: "POST" });
    if (!res.ok) throw new Error(opts.error || `HTTP ${res.status}`);
    const response = await startAuthentication({
      optionsJSON: {
        challenge: opts.challenge,
        rpId: opts.rpId,
        userVerification: "required",
        timeout: opts.timeout,
      },
    });
    let { res: vres, data } = await api("/api/garage/wallet/link/verify", {
      method: "POST",
      body: { response },
    });
    if (vres.ok && data.needSecond) {
      setBusy(true, "One more passkey check to confirm your key…");
      const response2 = await startAuthentication({
        optionsJSON: {
          challenge: data.challenge,
          rpId: opts.rpId,
          allowCredentials: [{ id: data.credentialId, type: "public-key" }],
          userVerification: "required",
          timeout: opts.timeout,
        },
      });
      ({ res: vres, data } = await api("/api/garage/wallet/link/verify", {
        method: "POST",
        body: { response, response2 },
      }));
    }
    if (!vres.ok || !data.wallet) throw new Error(data.error || `HTTP ${vres.status}`);
    state.info.wallet = data.wallet;
    paint();
    loadAccess();
  } catch (err) {
    ui.setupNote.textContent = `Could not use that passkey: ${passkeyError(err)}`;
  } finally {
    setBusy(false);
  }
}

async function openDoor() {
  const wallet = state.info?.wallet;
  if (!wallet || !state.challenge || state.busy) return;
  const challenge = state.challenge;
  setBusy(true, "Waiting for your passkey…");
  try {
    const response = await startAuthentication({
      optionsJSON: {
        challenge: state.webauthnChallenge,
        rpId: state.info.rpId,
        allowCredentials: [{ id: wallet.credentialId, type: "public-key" }],
        userVerification: "required",
        timeout: 60000,
      },
    });
    setBusy(true, "Sending to the garage door…");
    const send = () =>
      api("/api/garage/open", { method: "POST", body: { challenge, response } }).catch(() => ({
        res: { ok: false, status: 0 },
        data: {},
      }));
    let { res, data } = await send();
    if (GATEWAY_RETRY.has(res.status)) {
      // Lost between Caddy and the server (e.g. HTTP 502). Safe to resend: the
      // server returns the first attempt's result for the same challenge, and
      // the door never accepts a challenge twice.
      setBusy(true, "Retrying…");
      await new Promise((r) => setTimeout(r, 800));
      ({ res, data } = await send());
    }
    if (res.ok && data.ok) {
      popup(true, "Garage door opening", data.message || "The door accepted your key.");
    } else if (res.ok && data.result === "busy" && data.challenge) {
      // The door never saw the proof; use the challenge the proxy just gave us.
      state.challenge = data.challenge;
      state.webauthnChallenge = data.webauthnChallenge;
      paint();
      popup(false, "Door was busy", data.message || "Press Open again.");
    } else {
      popup(
        false,
        "Door did not open",
        data.message ||
          data.error ||
          (GATEWAY_RETRY.has(res.status)
            ? `The server didn't answer${res.status ? ` (HTTP ${res.status})` : ""}. Check the door, then press Open again.`
            : `HTTP ${res.status}`),
      );
    }
  } catch (err) {
    popup(false, "Door did not open", passkeyError(err));
  } finally {
    setBusy(false);
    // The door makes a new challenge after every real attempt; after "busy" the
    // current one is already in state (and the server queue will wait).
    loadChallenge();
  }
}

async function unlink() {
  if (!confirm("Forget this passkey on this site? The passkey itself stays on your device.")) return;
  await api("/api/garage/wallet", { method: "DELETE" });
  state.info.wallet = null;
  state.hasAccess = null;
  ui.access.textContent = "";
  paint();
}

async function copy(el, btn) {
  const text = el.dataset.full;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const old = btn.textContent;
  btn.textContent = "Copied";
  setTimeout(() => {
    btn.textContent = old;
  }, 1500);
}

if (ui.section) {
  ui.createBtn.addEventListener("click", createAccount);
  ui.linkBtn.addEventListener("click", linkWallet);
  ui.openBtn.addEventListener("click", openDoor);
  ui.refreshBtn.addEventListener("click", () => {
    loadChallenge();
    loadAccess();
  });
  ui.unlinkBtn.addEventListener("click", unlink);
  document.querySelectorAll("[data-garage-copy]").forEach((btn) => {
    btn.addEventListener("click", () => copy($(btn.dataset.garageCopy), btn));
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.info && !state.busy) loadChallenge();
  });
  setInterval(() => {
    if (!document.hidden && state.info && !state.busy) loadChallenge();
  }, CHALLENGE_REFRESH_MS);
  loadInfo()
    .then((on) => {
      if (on) {
        loadChallenge();
        loadAccess();
      }
    })
    .catch(() => {});
}
