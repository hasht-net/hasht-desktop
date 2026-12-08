// Mirrors hasht-app's picker (src/bootstrap.ts there), minus the default
// server: that only steers links, and desktop doesn't route links yet.
const HOSTED_URL = "chat.hasht.net";
const HOSTED_NAME = "Hasht";

const $ = (id) => document.getElementById(id);
const serversSection = $("servers-section");
const serversEl = $("servers");
const addSection = $("add-section");
const addToggle = $("add-toggle");
const headline = $("headline");
const tagline = $("tagline");
const addHeading = $("add-heading");
const errorEl = $("error");
const retryBtn = $("retry");
const loginToggle = $("login-toggle");
const openAtLoginInput = $("open-at-login");

const urlInput = $("url");
const nameInput = $("name");
const hostedBtn = $("hosted-connect");
const selfhostedBtn = $("selfhosted-connect");

// Only one choice card is expanded at a time.
function selectCard(card) {
  for (const c of document.querySelectorAll(".card")) {
    c.classList.toggle("selected", c === card);
    c.querySelector(".card-head").setAttribute("aria-expanded", String(c === card));
  }
}
for (const card of document.querySelectorAll(".card")) {
  card.addEventListener("click", (event) => {
    if (event.target.closest(".card-body")) return; // don't collapse while typing
    selectCard(card);
    if (card.dataset.choice === "selfhosted") urlInput.focus();
  });
}

// With servers saved, adding one is behind the "+" on "Your servers".
let adding = false;
function setAdding(open) {
  adding = open;
  addToggle.setAttribute("aria-expanded", String(open));
  addToggle.setAttribute("aria-label", open ? "Close" : "Add a server");
  addToggle.title = open ? "Close" : "Add a server";
  if (!serversSection.hidden) addSection.hidden = !open;
  if (!open) selectCard(null);
}
addToggle.onclick = () => setAdding(!adding);

// One action at a time across the picker: a second click would connect twice,
// or add another entry while the first probe is still out.
let busy = false;
let restoreLabel;

function setBusy(on) {
  busy = on;
  hostedBtn.disabled = on;
  selfhostedBtn.disabled = on;
}

function release() {
  restoreLabel?.();
  restoreLabel = undefined;
  setBusy(false);
}

// Shows `button` as working, in place of `label`'s content. Returns the undo.
function showConnecting(button, label) {
  const idle = [...label.childNodes];
  const ariaLabel = button.getAttribute("aria-label");
  label.replaceChildren("Connecting…");
  button.removeAttribute("aria-label");
  button.setAttribute("aria-busy", "true");
  return () => {
    label.replaceChildren(...idle);
    if (ariaLabel !== null) button.setAttribute("aria-label", ariaLabel);
    button.removeAttribute("aria-busy");
  };
}

// Electron prefixes a rejected invoke() with the channel name.
function message(error, fallback) {
  return error?.message?.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "") || fallback;
}

// Pass `connecting` for actions that end by opening a server. Main closes this
// window when they succeed, so success leaves the picker busy until it goes.
async function withBusy(fn, connecting) {
  if (busy) return;
  setBusy(true);
  errorEl.textContent = "";
  if (connecting) restoreLabel = showConnecting(connecting.button, connecting.label ?? connecting.button);
  try {
    await fn();
    // Main returns without closing this window when the entry is already gone.
    if (!connecting) release();
    else setTimeout(() => { release(); refresh(); }, 3000);
  } catch (error) {
    release();
    errorEl.textContent = message(error, connecting ? "Couldn't reach that server." : "Couldn't save that change.");
  }
}

// Rejects what no amount of guessing fixes. A bare host stays bare: main tries
// https, then offers http (resolveServerUrl).
function normalize(raw) {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Enter your server's address.");
  const invalid = "That doesn't look like a valid address.";
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed);
  let url;
  try {
    url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
  } catch {
    throw new Error(invalid);
  }
  // Chromium percent-encodes a space in a host instead of throwing.
  if (url.hostname.includes("%")) throw new Error(invalid);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Use an https:// or http:// address.");
  }
  // Only the origin is saved; dropping a path silently would load the wrong thing.
  if (!/^\/*$/.test(url.pathname)) {
    throw new Error("Enter just the server address. Addresses with a path aren’t supported.");
  }
  return hasScheme ? url.origin : url.host;
}

hostedBtn.onclick = () =>
  withBusy(() => window.picker.addServer(HOSTED_URL, HOSTED_NAME), { button: hostedBtn });

selfhostedBtn.onclick = () =>
  withBusy(async () => {
    await window.picker.addServer(normalize(urlInput.value), nameInput.value.trim());
    urlInput.value = "";
    nameInput.value = "";
  }, { button: selfhostedBtn });

function h(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, onClick) {
  const node = h("button", className, text);
  node.type = "button";
  node.onclick = onClick;
  return node;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// The row whose actions are showing; one at a time.
let openRow = null;

function renderServer(s) {
  const row = h("div", "server");
  const account = s.username ? `@${s.username}` : "Not signed in";

  const meta = h("button", "meta");
  meta.type = "button";
  meta.title = "Switch to this server";
  meta.append(h("div", "name", s.name));
  const sub = h("div", "sub");
  sub.append(h("span", s.username ? "account" : "account signed-out", account), h("span", "host", hostOf(s.url)));
  meta.append(sub);
  meta.setAttribute(
    "aria-label",
    `${s.name}, ${s.displayName ? `${s.displayName}, ` : ""}${account}, ${hostOf(s.url)}`,
  );
  meta.onclick = () =>
    withBusy(() => window.picker.connectExisting(s.id), { button: meta, label: sub });

  const more = button("icon-btn more", "", () => {
    // Re-rendering would drop the busy row's "Connecting…".
    if (busy) return;
    openRow = openRow === s.id ? null : s.id;
    refresh();
  });
  more.setAttribute("aria-label", `Options for ${s.name}`);
  more.title = "Options";
  more.setAttribute("aria-expanded", String(openRow === s.id));
  more.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';

  const head = h("div", "server-head");
  head.append(meta, more);
  row.append(head);
  if (openRow === s.id) row.append(renderActions(s));
  return row;
}

function renderActions(s) {
  const actions = h("div", "actions");
  const close = () => {
    openRow = null;
    return refresh();
  };

  const showMain = () => {
    actions.replaceChildren(
      button("chip", "Rename", showRename),
      button("chip danger", "Remove", showRemove),
    );
  };

  const showRename = () => {
    const form = h("form", "rename");
    const input = h("input", "");
    input.value = s.name;
    input.setAttribute("aria-label", "Name");
    const save = h("button", "chip primary-chip", "Save");
    save.type = "submit";
    form.append(input, save, button("chip", "Cancel", showMain));
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!input.value.trim()) return;
      withBusy(async () => {
        await window.picker.renameServer(s.id, input.value);
        await close();
      });
    };
    actions.replaceChildren(form);
    input.focus();
    input.select();
  };

  const showRemove = () => {
    actions.replaceChildren(
      h("p", "confirm", `Remove ${s.name} from this computer? You'll need to sign in again to add it back.`),
      button("chip danger-fill", "Remove", () =>
        withBusy(async () => {
          await window.picker.removeServer(s.id);
          await close();
        }),
      ),
      button("chip", "Cancel", showMain),
    );
  };

  showMain();
  return actions;
}

let listed = false;
async function refresh() {
  let servers;
  try {
    servers = await window.picker.listServers();
  } catch (error) {
    // The saved servers aren't gone, so no first-run cards: connecting from
    // those would look like starting over.
    if (!listed) {
      headline.textContent = "Hasht";
      tagline.textContent = "";
      serversSection.hidden = true;
      addSection.hidden = true;
    }
    errorEl.textContent = message(error, "Couldn't load your servers.");
    retryBtn.hidden = false;
    return;
  } finally {
    document.documentElement.classList.remove("loading");
  }
  listed = true;
  if (!retryBtn.hidden) {
    retryBtn.hidden = true;
    errorEl.textContent = "";
  }

  const hasServers = servers.length > 0;

  serversSection.hidden = !hasServers;
  // First run shows the connect cards straight away; after that they wait
  // behind "+".
  addSection.hidden = hasServers && !adding;
  headline.textContent = hasServers ? "Hasht" : "Welcome to Hasht";
  tagline.textContent = hasServers ? "Pick a server to open." : "Choose how you want to connect.";
  addHeading.textContent = hasServers ? "Add a server" : "Connect";

  // On first run, nudge toward the hosted option.
  if (!hasServers && !document.querySelector(".card.selected")) {
    selectCard($("card-hosted"));
  }

  if (openRow && !servers.some((s) => s.id === openRow)) openRow = null;
  serversEl.replaceChildren(...servers.map(renderServer));

  // Also changeable from the tray, so re-read it with the list.
  const openAtLogin = await window.picker.openAtLogin();
  loginToggle.hidden = openAtLogin === null;
  openAtLoginInput.checked = openAtLogin === true;
}

openAtLoginInput.onchange = async () => {
  openAtLoginInput.checked = (await window.picker.setOpenAtLogin(openAtLoginInput.checked)) === true;
};

retryBtn.onclick = () => {
  errorEl.textContent = "";
  refresh();
};

// A server window may have reported a sign-in or sign-out since this was drawn.
function refreshIfIdle() {
  // Not mid-action or mid-edit: re-rendering would drop the pending state or a
  // half-typed name.
  if (document.visibilityState !== "visible" || busy || serversEl.querySelector(".rename, .confirm")) return;
  refresh();
}
window.addEventListener("focus", refreshIfIdle);
document.addEventListener("visibilitychange", refreshIfIdle);
// History can bring this same document back, still busy from the connect that
// left it.
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  release();
  setAdding(false);
  refresh();
});

refresh();
