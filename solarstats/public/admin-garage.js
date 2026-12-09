// Garage door panel settings (per site): on/off, who may use it, device address.
const SITE = new URLSearchParams(location.search).get("site") || "home";

function adminPath(path) {
  const u = new URL(path, location.origin);
  if (SITE && SITE !== "home") u.searchParams.set("site", SITE);
  return `${u.pathname}${u.search}`;
}

const $ = (id) => document.getElementById(id);
const panel = $("garageAdmin");

function render(data) {
  $("garageEnabled").checked = !!data.enabled;
  $("garageEveryone").checked = data.users === "site";
  $("garageDevice").value = data.deviceOverride || "";
  $("garageDefaultDevice").textContent = data.defaultDevice || "—";
  $("garageRpId").textContent = data.rpId || "—";
}

function flash() {
  const note = $("garageSaved");
  note.hidden = false;
  setTimeout(() => {
    note.hidden = true;
  }, 1500);
}

async function save(body) {
  const res = await fetch(adminPath("/api/admin/garage"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    alert(data.error === "bad_device_address" ? "That is not a 0x… device address." : data.error || "Update failed");
  } else {
    flash();
  }
  load();
}

async function load() {
  const res = await fetch(adminPath("/api/admin/garage"));
  if (!res.ok) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  render(await res.json());
}

if (panel) {
  $("garageEnabled").onchange = (e) => save({ enabled: e.target.checked });
  $("garageEveryone").onchange = (e) => save({ users: e.target.checked ? "site" : "admin" });
  $("garageDeviceSave").onclick = () => save({ deviceAddress: $("garageDevice").value.trim() });
  load().catch(() => {
    panel.hidden = true;
  });
}
