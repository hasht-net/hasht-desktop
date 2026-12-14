const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

const entry = { id: "server", url: "https://chat.example.com/", name: "Chat" };

async function setup({ dialogResponse = 1, probeRedirects = {}, failedProbes = [], windowsDir } = {}) {
  const timeline = [];
  const windows = [];
  const writes = [];
  const handlers = new Map();
  const appEvents = new Map();
  const servers = [entry];
  let enabled = false;
  let offered = false;

  class BrowserWindow {
    constructor() {
      this.webContents = {
        id: windows.length + 1, mainFrame: {}, on() {}, setWindowOpenHandler() {}, reload() {},
      };
      windows.push(this);
    }
    loadURL(url) { Object.assign(this.webContents.mainFrame, { url, origin: new URL(url).origin }); }
    loadFile(file) { this.loadURL(pathToFileURL(file).href); }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    close() {}
    focus() {}
    show() {}
    on() {}
    setMenuBarVisibility() {}
  }

  const electron = {
    app: {
      requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), getVersion: () => "test",
      setAppUserModelId() {}, setAsDefaultProtocolClient() {},
      on(name, handler) { appEvents.set(name, handler); },
    },
    BrowserWindow, nativeTheme: { shouldUseDarkColors: true },
    dialog: {
      async showMessageBox(win, options) {
        if (!options) options = win;
        timeline.push(["confirm", options.message, options === win ? null : win]);
        return { response: dialogResponse };
      },
      showErrorBox(title, message) { assert.fail(`${title}: ${message}`); },
    },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} },
    net: {
      async fetch(url, options) {
        timeline.push(["fetch", url, options?.redirect]);
        return {
          ok: true,
          json: async () => url.endsWith("/instance-settings")
            ? { app_name: "Other" }
            : { request_id: "test-request", match_code: "TEST" },
        };
      },
      request({ url }) {
        const request = new EventEmitter();
        request.end = () => {
          timeline.push(["probe", url]);
          if (failedProbes.includes(url)) {
            request.emit("error", new Error("Probe failed"));
            return;
          }
          const redirects = (probeRedirects[url] ?? []).values();
          request.followRedirect = () => {
            const { done, value } = redirects.next();
            if (done) request.emit("response", Object.assign(new EventEmitter(), { statusCode: 200 }));
            else request.emit("redirect", 302, "GET", value);
          };
          request.followRedirect();
        };
        request.abort = () => {};
        return request;
      },
    },
    session: { fromPartition: () => ({ setPermissionRequestHandler() {}, setPermissionCheckHandler() {} }) },
    shell: { async openExternal(url) { timeline.push(["external", url]); } },
  };
  const mocks = {
    electron,
    "./appImageProtocol": { registerAppImageProtocol() {} },
    "./serverStore": {
      getActiveServer: () => entry, listServers: () => servers, getWindowBounds() {},
      normalizeUrl: (url, scheme = "https") => new URL(url.includes("://") ? url : `${scheme}://${url}`).origin + "/",
      hasScheme: (url) => /^https?:\/\//i.test(url), setActiveServer() {},
      addServer(url, name) {
        const server = { id: "added", url, name };
        servers.push(server);
        writes.push([url, name]);
        return server;
      },
      getOpenAtLoginOffered: () => offered,
      setOpenAtLoginOffered() { offered = true; },
    },
    "./appMenu": { buildAppMenu() {} },
    "./tray": { initTray() {}, refreshTrayMenu() {} },
    "./updater": { initAutoUpdater() {} },
    "./screenShare": { enableScreenShare() {} },
    "./spelling": { enableSpelling() {} },
    "./loginItem": {
      canOpenAtLogin: () => true, isOpenAtLogin: () => enabled, launchedAtLogin: () => false,
      refreshOpenAtLogin() {}, loginItemNeedsApproval: () => false,
      setOpenAtLogin(value) { enabled = value; writes.push(value); },
    },
  };
  function load(file) {
    const dir = path.join(__dirname, "../dist/main");
    const exports = {};
    vm.runInNewContext(readFileSync(path.join(dir, `${file}.js`), "utf8"), {
      exports, URL, URLSearchParams, console,
      __dirname: file === "windows" && windowsDir ? windowsDir : dir,
      process: { platform: "linux", argv: [] },
      require: (name) => mocks[name] ?? require(name.startsWith(".") ? path.join(dir, name) : name),
    });
    return exports;
  }
  mocks["./windows"] = load("windows");
  const auth = { session: "test-session" };
  mocks["./nativeAuth"] = {
    ...load("nativeAuth"),
    completeBrowserSignIn: async () => ({ serverId: entry.id, auth }),
  };
  load("main");
  await Promise.resolve();

  const server = windows[0];
  const event = (sender = server.webContents, senderFrame = sender.mainFrame) => ({ sender, senderFrame });
  const invoke = (name, ...args) => handlers.get(name)(...args);
  const deepLink = async (url) => {
    appEvents.get("open-url")({ preventDefault() {} }, url);
    await new Promise(setImmediate);
  };
  return { auth, deepLink, event, invoke, server, timeline, windows, writes, openPicker: mocks["./windows"].openPickerWindow };
}

test("native auth is consumed only by the registered server's configured top-frame origin", async () => {
  const { auth, deepLink, event, invoke, server } = await setup();
  await deepLink("hasht://auth");

  const { webContents } = server;
  assert.equal(invoke("native-auth:take", event(webContents, { ...webContents.mainFrame })), null);
  assert.equal(invoke("native-auth:take", event(webContents, null)), null);
  for (const origin of ["https://other.example.com", "http://chat.example.com", "https://chat.example.com:8443", "null"]) {
    webContents.mainFrame.origin = origin;
    assert.equal(invoke("native-auth:take", event()), null);
  }
  webContents.mainFrame.origin = new URL(entry.url).origin;
  assert.equal(invoke("native-auth:take", event()), auth);
  assert.equal(invoke("native-auth:take", event()), null);
});

test("the picker bridge requires the local picker document and top frame", async () => {
  const { event, invoke, openPicker, timeline, writes } = await setup();
  const { webContents } = openPicker();
  assert.equal(invoke("picker:set-open-at-login", event(), true), null);
  assert.equal(invoke("picker:set-open-at-login", event(webContents, { ...webContents.mainFrame }), true), null);
  const pickerUrl = webContents.mainFrame.url;
  webContents.mainFrame.url = "file:///elsewhere/picker.html";
  assert.equal(invoke("picker:set-open-at-login", event(webContents), true), null);
  assert.deepEqual(writes, []);
  webContents.mainFrame.url = pickerUrl;
  assert.equal(invoke("picker:set-open-at-login", event(webContents), true), true);
  assert.deepEqual(writes, [true]);
  assert.deepEqual(timeline, []);
});

test("picker IPC accepts Chromium's spelling of a bundled path containing brackets", async () => {
  const windowsDir = path.resolve(__dirname, "../Hasht [Test]/dist/main");
  const { event, invoke, openPicker } = await setup({ windowsDir });
  const { webContents } = openPicker();
  const encoded = webContents.mainFrame.url;
  assert.match(encoded, /%5BTest%5D/);
  webContents.mainFrame.url = encoded.replace("%5BTest%5D", "[Test]");
  assert.equal(invoke("picker:open-at-login", event(webContents)), false);
});

test("Open at Login from a server confirms a device-wide change and remembers a canceled offer", async () => {
  const canceled = await setup();
  assert.equal(canceled.invoke("login-item:state", canceled.event()), false);
  assert.equal(canceled.invoke("login-item:should-offer", canceled.event()), true);
  assert.equal(await canceled.invoke("login-item:set", canceled.event(), true), false);
  assert.deepEqual(canceled.timeline, [["confirm", "Enable Open at Login for Hasht?", canceled.server]]);
  assert.deepEqual(canceled.writes, []);
  assert.equal(canceled.invoke("login-item:should-offer", canceled.event()), false);

  const approved = await setup({ dialogResponse: 0 });
  assert.equal(await approved.invoke("login-item:set", approved.event(), true), true);
  assert.equal(await approved.invoke("login-item:set", approved.event(), true), true);
  assert.equal(await approved.invoke("login-item:set", approved.event(), false), false);
  assert.deepEqual(approved.timeline, [
    ["confirm", "Enable Open at Login for Hasht?", approved.server],
    ["confirm", "Disable Open at Login for Hasht?", approved.server],
  ]);
  assert.deepEqual(approved.writes, [true, false]);
});

test("canceling a browser sign-in for either a known or new host makes no request or browser launch", async () => {
  for (const host of ["chat.example.com", "other.example.com"]) {
    const { deepLink, timeline, windows, writes } = await setup();
    await deepLink(`hasht://signin?server=https://${host}`);
    assert.deepEqual(timeline, [["confirm", `Sign in to ${host}?`, null]]);
    assert.equal(windows.length, 1);
    assert.deepEqual(writes, []);
  }
});

test("approved browser sign-in fetches metadata and starts auth only after confirming the host", async () => {
  const { deepLink, timeline, writes } = await setup({ dialogResponse: 0 });
  await deepLink("hasht://signin?server=https://other.example.com");
  assert.deepEqual(timeline, [
    ["confirm", "Sign in to other.example.com?", null],
    ["fetch", "https://other.example.com/api/instance-settings", "error"],
    ["fetch", "https://other.example.com/api/auth/native/start", "error"],
    ["external", "https://other.example.com/?native_auth=test-request"],
  ]);
  assert.deepEqual(writes, []);
});

test("picker onboarding stores the page's final origin, not the manifest CDN", async () => {
  const { event, invoke, openPicker, timeline, windows, writes } = await setup({
    probeRedirects: {
      "https://alias.example.com/": ["https://alias.example.com/home", "https://canonical.example.com:8443/chat"],
      "https://canonical.example.com:8443/manifest.webmanifest": ["https://cdn.example.com/assets/manifest.webmanifest"],
    },
  });
  const { webContents } = openPicker();
  const added = await invoke("picker:add-server", event(webContents), "https://alias.example.com/", "New");
  assert.equal(added.url, "https://canonical.example.com:8443/");
  assert.equal(windows.at(-1).webContents.mainFrame.url, added.url);
  assert.deepEqual(writes, [[added.url, "New"]]);
  assert.deepEqual(timeline, [
    ["probe", "https://alias.example.com/"],
    ["probe", "https://canonical.example.com:8443/manifest.webmanifest"],
  ]);
});

test("picker onboarding requires consent before saving an HTTP redirect destination", async () => {
  for (const dialogResponse of [0, 1]) {
    const { event, invoke, openPicker, timeline, writes } = await setup({
      probeRedirects: { "https://alias.example.com/": ["http://canonical.example.com/"] },
      dialogResponse,
    });
    const { webContents } = openPicker();
    const add = invoke("picker:add-server", event(webContents), "https://alias.example.com/", "New");
    if (dialogResponse === 0) await assert.rejects(add, /Cancelled/);
    else assert.equal((await add).url, "http://canonical.example.com/");
    assert.deepEqual(timeline, [
      ["probe", "https://alias.example.com/"],
      ["probe", "http://canonical.example.com/manifest.webmanifest"],
      ["confirm", "HTTP was used to reach canonical.example.com.", null],
    ]);
    assert.deepEqual(writes, dialogResponse === 0 ? [] : [["http://canonical.example.com/", "New"]]);
  }
});

test("picker onboarding requires consent even when an HTTP fallback redirects to HTTPS", async () => {
  const { event, invoke, openPicker, timeline, writes } = await setup({
    probeRedirects: { "http://alias.example.com/": ["https://canonical.example.com/"] },
    failedProbes: ["https://alias.example.com/"],
    dialogResponse: 0,
  });
  const { webContents } = openPicker();
  await assert.rejects(invoke("picker:add-server", event(webContents), "alias.example.com", "New"), /Cancelled/);
  assert.deepEqual(timeline, [
    ["probe", "https://alias.example.com/"],
    ["probe", "http://alias.example.com/"],
    ["probe", "https://canonical.example.com/manifest.webmanifest"],
    ["confirm", "HTTP was used to reach alias.example.com.", null],
  ]);
  assert.deepEqual(writes, []);
});

test("picker onboarding requires consent for an intermediate HTTP hop", async () => {
  const { event, invoke, openPicker, timeline, writes } = await setup({
    probeRedirects: {
      "https://alias.example.com/": ["http://intermediate.example.com/", "https://canonical.example.com/"],
    },
    dialogResponse: 0,
  });
  const { webContents } = openPicker();
  await assert.rejects(invoke("picker:add-server", event(webContents), "https://alias.example.com/", "New"), /Cancelled/);
  assert.deepEqual(timeline, [
    ["probe", "https://alias.example.com/"],
    ["probe", "https://canonical.example.com/manifest.webmanifest"],
    ["confirm", "HTTP was used to reach intermediate.example.com.", null],
  ]);
  assert.deepEqual(writes, []);
});

test("an HTTP manifest hop requires consent but doesn't change the saved HTTPS page origin", async () => {
  for (const dialogResponse of [0, 1]) {
    const { event, invoke, openPicker, timeline, writes } = await setup({
      probeRedirects: {
        "https://alias.example.com/manifest.webmanifest": [
          "http://intermediate.example.com/manifest.webmanifest",
          "https://cdn.example.com/manifest.webmanifest",
        ],
      },
      dialogResponse,
    });
    const { webContents } = openPicker();
    const add = invoke("picker:add-server", event(webContents), "https://alias.example.com/", "New");
    if (dialogResponse === 0) await assert.rejects(add, /Cancelled/);
    else assert.equal((await add).url, "https://alias.example.com/");
    assert.deepEqual(timeline, [
      ["probe", "https://alias.example.com/"],
      ["probe", "https://alias.example.com/manifest.webmanifest"],
      ["confirm", "HTTP was used to reach intermediate.example.com.", null],
    ]);
    assert.deepEqual(writes, dialogResponse === 0 ? [] : [["https://alias.example.com/", "New"]]);
  }
});
