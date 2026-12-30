import { registerAppImageProtocol } from "./appImageProtocol";
import { startAudioRecovery } from "./audioRecovery";
import { browserSignInOptions, continuationPath } from "./authContinuation";
import { app, BrowserWindow, dialog, ipcMain, net, powerMonitor, shell, webContents } from "electron";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import {
  addServer,
  getActiveServer,
  getOpenAtLoginOffered,
  hasScheme,
  listServers,
  normalizeUrl,
  removeServer,
  renameServer,
  setActiveServer,
  setOpenAtLoginOffered,
  setServerAccount,
  type ServerEntry,
} from "./serverStore";
import { buildAppMenu } from "./appMenu";
import {
  openServerWindow,
  activateServerWindows,
  openPickerWindow,
  closePickerWindow,
  forgetServerAccount,
  openThreadWindow,
  fromPicker,
  loadedServerPages,
  serverPageForIpc,
  setQuitting,
  showServerWindowForThread,
  TITLEBAR_HEIGHT,
} from "./windows";
import { clearUnread, initTray, refreshTrayMenu, setUnreadCount } from "./tray";
import {
  PROTOCOL,
  beginBrowserSignIn,
  cancelBrowserSignIn,
  completeBrowserSignIn,
  deepLinkFromArgv,
  signInLinkOrigin,
} from "./nativeAuth";
import { getServerWindow } from "./windows";
import {
  checkForUpdatesFromMenu,
  confirmInstallUpdate,
  getUpdateState,
  initAutoUpdater,
  installUpdate,
  prereleaseUpdates,
  queueUpdate,
  setPrereleaseUpdates,
} from "./updater";
import { openScreenCaptureSettings, screenCaptureStatus } from "./screenShare";
import { getDateTimePreferences } from "./dateTimePreferences";
import { cancelStepUp, completeStepUp, waitForStepUp } from "./securityStepUp";
import {
  canOpenAtLogin,
  isOpenAtLogin,
  launchedAtLogin,
  loginItemNeedsApproval,
  refreshOpenAtLogin,
  setOpenAtLogin,
} from "./loginItem";

// App Sandbox does not support Electron’s single-instance lock.
if (!process.mas && !app.requestSingleInstanceLock()) {
  // app.quit() only schedules a quit; evaluation would continue and whenReady
  // would still fire, opening a duplicate window.
  app.exit(0);
}

// Windows shows this ID's registered Display Name on notification toasts;
// without it Electron falls back to "electron.app.<name>" instead of "Hasht".
// Must match electron-builder's `appId`, which is what the NSIS installer
// registers as the Start Menu shortcut's AppUserModelID. No-op elsewhere.
app.setAppUserModelId("net.hasht.app");

// Windows and Linux deliver the deep link as an argv entry on the instance
// that already holds the lock; macOS uses open-url below.
app.on("second-instance", (_event, argv) => {
  const link = deepLinkFromArgv(argv);
  if (link) void handleDeepLink(link);

  void app.whenReady().then(() => activateServerWindows());
});

app.on("before-quit", () => setQuitting(true));

app.on("open-url", (event, url) => {
  event.preventDefault();
  void handleDeepLink(url);
});

// Auth handed back by the browser, keyed by server: the window reloads and the
// page collects it through the preload rather than main writing into the app's
// own storage keys.
const pendingAuth = new Map<string, unknown>();

// Servers named by a `hasht://signin` link that aren't in the list yet. Added
// only once sign-in succeeds, so a link the user backs out of leaves nothing.
const provisionalServers = new Map<string, ServerEntry>();

async function handleDeepLink(link: string): Promise<void> {
  try {
    // open-url can fire before ready on a cold start.
    await app.whenReady();
    const stepUp = completeStepUp(link);
    if (stepUp) {
      const contents = stepUp.owner === null ? undefined : webContents.fromId(stepUp.owner);
      const win = contents && BrowserWindow.fromWebContents(contents);
      if (win) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      return;
    }
    const origin = signInLinkOrigin(link);
    if (origin) return await signInFromLink(origin, continuationPath(new URL(link).searchParams.get("path")) ?? "/");

    const result = await completeBrowserSignIn(link);
    if (!result) return;

    let entry = listServers().find((s) => s.id === result.serverId);
    const provisional = provisionalServers.get(result.serverId);
    if (!entry && provisional) {
      provisionalServers.delete(result.serverId);
      entry = addServer(provisional.url, provisional.name);
      closePickerWindow();
      refreshMenus();
    }
    if (!entry) return;
    pendingAuth.set(entry.id, result.auth);

    const win = openServerWindow(entry);
    win.webContents.reload();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } catch (err) {
    dialog.showErrorBox("Sign-in failed", (err as Error).message);
  }
}

/**
 * "Sign in to the App" in a browser's settings: runs the usual browser handoff
 * for that server. The link can come from any page naming any host, so the
 * dialog confirms the destination host before opening browser authorization.
 */
async function signInFromLink(origin: string, path: string): Promise<void> {
  const host = new URL(origin).host;
  const { response } = await dialog.showMessageBox({
    type: "question",
    buttons: ["Continue", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: `Sign in to ${host}?`,
    detail: "Your browser will open so you can choose an account and approve sign-in.",
  });
  if (response !== 0) return;

  const existing = listServers().find((s) => new URL(s.url).origin === origin);
  const entry = existing ?? {
    id: randomUUID(),
    url: normalizeUrl(origin),
    name: (await fetchInstanceName(origin)) ?? host,
  };
  if (!existing) provisionalServers.set(entry.id, entry);

  await beginBrowserSignIn(entry, { path, invite: path.match(/^\/invite\/([A-Za-z0-9]+)$/)?.[1] });
}

/** Best-effort: a server whose name can't be read is still fine to add. */
async function fetchInstanceName(origin: string): Promise<string | null> {
  try {
    const res = await net.fetch(new URL("/api/instance-settings", origin).toString(), { redirect: "error" });
    const name = res.ok ? ((await res.json()) as { app_name?: unknown }).app_name : null;
    return typeof name === "string" && name ? name : null;
  } catch {
    return null;
  }
}

function connectToServer(id: string) {
  const entry = listServers().find((s) => s.id === id);
  if (!entry) return;
  setActiveServer(id);
  closePickerWindow();
  openServerWindow(entry);
  refreshMenus();
}

// Pushes to the page instead of Electron's role: "about" panel.
function showAbout(): void {
  const active = getActiveServer();
  if (!active) return;
  const win = openServerWindow(active);
  win.webContents.send("show-about");
}

// Tray and the app menu both list the same servers, so any change to the
// list (add/remove/rename) has to refresh both or one goes stale.
function refreshMenus(): void {
  refreshTrayMenu(trayCallbacks);
  buildAppMenu(appMenuCallbacks);
}

function toggleOpenAtLogin(enabled: boolean): void {
  // Any explicit choice answers the page's one-time question too.
  setOpenAtLoginOffered();
  try { setOpenAtLogin(enabled); }
  catch (err) { dialog.showErrorBox("Couldn't change Open at Login", (err as Error).message); }
  if (enabled && loginItemNeedsApproval()) {
    void dialog.showMessageBox({
      type: "info",
      message: "Allow Hasht to open at login",
      detail: "Turn on Hasht in System Settings > General > Login Items.",
    });
  }
  refreshMenus();
}

const openAtLogin = () => (canOpenAtLogin() ? isOpenAtLogin() : null);

const readyUpdateVersion = () => {
  const { state, version } = getUpdateState();
  return state === "ready" ? version : null;
};

const trayCallbacks = {
  onSwitchServer: connectToServer,
  onAddServer: () => openPickerWindow(),
  onCheckForUpdates: () => void checkForUpdatesFromMenu(),
  readyUpdateVersion,
  onInstallUpdate: installUpdate,
  prereleaseUpdates,
  onTogglePrereleaseUpdates: setPrereleaseUpdates,
  openAtLogin,
  onToggleOpenAtLogin: toggleOpenAtLogin,
  onQuit: () => app.quit(),
};

const appMenuCallbacks = {
  onSwitchServer: connectToServer,
  onManageBackends: () => openPickerWindow(),
  onAbout: showAbout,
  onCheckForUpdates: () => void checkForUpdatesFromMenu(),
  readyUpdateVersion,
  onInstallUpdate: installUpdate,
  prereleaseUpdates,
  onTogglePrereleaseUpdates: setPrereleaseUpdates,
  openAtLogin,
  onToggleOpenAtLogin: toggleOpenAtLogin,
  onQuit: () => app.quit(),
};

app.whenReady().then(() => {
  try { registerProtocol(); }
  catch (error) { console.error("Could not register browser callback handler:", error); }
  initTray(trayCallbacks);
  buildAppMenu(appMenuCallbacks);
  initAutoUpdater(refreshMenus);
  refreshOpenAtLogin();
  startAudioRecovery(loadedServerPages);

  ipcMain.handle("date-time:preferences", (event) => {
    if (!serverPageForIpc(event)) {
      throw new Error("Date/time preferences are only available to server windows");
    }
    return getDateTimePreferences();
  });

  // A login launch stays in the tray; the window still connects for notifications.
  const active = getActiveServer();
  if (active) {
    openServerWindow(active, { show: !launchedAtLogin() });
  } else {
    openPickerWindow();
  }

  // Windows and Linux hand a cold-start deep link to this instance as argv.
  const startupLink = deepLinkFromArgv(process.argv);
  if (startupLink) void handleDeepLink(startupLink);

  ipcMain.handle("picker:list-servers", (event) => fromPicker(event) ? listServers() : []);
  ipcMain.handle("picker:open-at-login", (event) => fromPicker(event) ? openAtLogin() : null);
  ipcMain.handle("picker:set-open-at-login", (event, enabled: unknown) => {
    if (!fromPicker(event)) return null;
    if (typeof enabled === "boolean" && canOpenAtLogin()) toggleOpenAtLogin(enabled);
    return openAtLogin();
  });

  ipcMain.handle(
    "picker:add-server",
    async (event, rawUrl: string, name: string) => {
      if (!fromPicker(event)) throw new Error("Only the server picker can add servers.");
      const url = await resolveServerUrl(rawUrl); // throws with a friendly message
      // Adding a server that's already in the list (common with the one-click
      // hosted option) just switches to it rather than making a duplicate.
      const existing = listServers().find(
        (s) => new URL(s.url).origin === new URL(url).origin,
      );
      const entry = existing ?? addServer(url, name);
      connectToServer(entry.id);
      return entry;
    },
  );

  ipcMain.handle("picker:connect-existing", (event, id: string) =>
    fromPicker(event) ? connectToServer(id) : undefined,
  );

  ipcMain.handle("picker:remove-server", async (event, id: string) => {
    if (!fromPicker(event)) return;
    const entry = listServers().find(s => s.id === id);
    if (!entry) return;
    cancelBrowserSignIn(id);
    pendingAuth.delete(id);
    removeServer(id);
    clearUnread(id);
    refreshMenus();
    await forgetServerAccount(entry);
  });

  ipcMain.handle("picker:rename-server", (event, id: string, name: string) => {
    if (!fromPicker(event)) return;
    renameServer(id, name);
    refreshMenus();
    const win = getServerWindow(id);
    if (win) win.setTitle(name.trim() || win.getTitle());
  });

  // Started from the app's own login screen: hands off to the system browser.
  ipcMain.handle("native-auth:start", async (event, options: unknown) => {
    const serverId = serverPageForIpc(event)?.entry.id;
    const entry = listServers().find((s) => s.id === serverId);
    if (!entry) throw new Error("Unknown server.");
    cancelBrowserSignIn(entry.id);
    return beginBrowserSignIn(entry, browserSignInOptions(options));
  });

  const securityManagementUrl = (event: Electron.IpcMainInvokeEvent, ticket: unknown, state?: string): string => {
    const serverId = serverPageForIpc(event)?.entry.id;
    const entry = listServers().find(s => s.id === serverId);
    if (!entry || typeof ticket !== "string" || !/^[0-9a-f]{64}$/i.test(ticket))
      throw new Error("Unknown server or invalid management ticket.");
    const target = new URL("/", entry.url);
    if (target.protocol !== "https:") throw new Error("A secure server is required.");
    target.searchParams.set("security_management", "1");
    target.hash = new URLSearchParams(state ? { ticket, state } : { ticket }).toString();
    return target.toString();
  };

  ipcMain.handle("account:open-security-management", async (event, ticket: unknown) => {
    await shell.openExternal(securityManagementUrl(event, ticket));
  });

  // The browser checks the passkey and returns over hasht://step-up; the page
  // gets the code and confirms it with its own session. The browser page
  // echoes `state`, which ties the callback to this step-up.
  ipcMain.handle("account:run-security-step-up", async (event, ticket: unknown) => {
    const state = randomBytes(32).toString("hex");
    const target = securityManagementUrl(event, ticket, state);
    try { registerAppImageProtocol(); }
    catch (error) { throw new Error(`Could not register Hasht to receive the browser's reply. ${(error as Error).message} Then try again.`); }
    const owner = event.sender.id;
    const result = waitForStepUp(owner, state);
    try { await shell.openExternal(target); }
    catch (err) { cancelStepUp(owner, state); throw err; }
    return result;
  });

  ipcMain.handle("account:cancel-security-step-up", (event) => {
    if (serverPageForIpc(event)) cancelStepUp(event.sender.id);
  });

  ipcMain.handle("account:open-security", async (event, userId: unknown) => {
    const serverId = serverPageForIpc(event)?.entry.id;
    const entry = listServers().find(s => s.id === serverId);
    if (!entry || typeof userId !== "string" || !/^[0-9a-fA-F-]{36}$/.test(userId))
      throw new Error("Unknown server or account.");
    const target = new URL("/", entry.url);
    if (target.protocol !== "https:") throw new Error("A secure server is required.");
    target.searchParams.set("manage_security", userId);
    await shell.openExternal(target.toString());
  });

  // The page reports who is signed in, for the picker. Names only; anything
  // that isn't a short string is dropped, since the page may be untrusted.
  ipcMain.handle("account:set", (event, account: unknown) => {
    const serverId = serverPageForIpc(event)?.entry.id;
    if (!serverId) return;
    const field = (key: string) => {
      const value = (account as Record<string, unknown> | null)?.[key];
      return typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;
    };
    setServerAccount(serverId, field("username"), field("displayName"));
  });

  ipcMain.handle("native-auth:cancel", event => {
    const serverId = serverPageForIpc(event)?.entry.id;
    if (serverId) cancelBrowserSignIn(serverId);
  });

  ipcMain.handle("native-auth:take", (event) => {
    const serverId = serverPageForIpc(event)?.entry.id;
    if (!serverId) return null;
    const auth = pendingAuth.get(serverId) ?? null;
    pendingAuth.delete(serverId);
    return auth;
  });

  // The window bar's update button. A page can at most download the published,
  // signed update or restart into one that's already staged.
  ipcMain.handle("update:state", (event) =>
    serverPageForIpc(event) ? getUpdateState() : null,
  );
  ipcMain.handle("update:queue", (event) => {
    if (serverPageForIpc(event)) queueUpdate();
  });
  ipcMain.handle("update:install", (event) => {
    const page = serverPageForIpc(event);
    if (page) return confirmInstallUpdate(page.win);
  });

  // Only Hasht itself can be added, so a server page can do no more than the tray.
  ipcMain.handle("thread-window:open", (event, path: unknown) => {
    const serverId = serverPageForIpc(event)?.entry.id;
    const entry = listServers().find((s) => s.id === serverId);
    if (!entry || typeof path !== "string") return false;
    return openThreadWindow(entry, path);
  });
  ipcMain.handle("thread-window:show-main", (event) => {
    const serverId = serverPageForIpc(event)?.entry.id;
    if (!serverId || !listServers().some((s) => s.id === serverId)) return false;
    return showServerWindowForThread(event.sender.id);
  });
  ipcMain.handle("login-item:state", (event) => (serverPageForIpc(event) ? openAtLogin() : null));
  ipcMain.handle("login-item:should-offer", (event) =>
    !!serverPageForIpc(event) && canOpenAtLogin() && !getOpenAtLoginOffered() && !isOpenAtLogin());
  ipcMain.handle("login-item:offered", (event) => {
    if (serverPageForIpc(event)) setOpenAtLoginOffered();
  });
  ipcMain.handle("login-item:set", async (event, enabled: unknown) => {
    const page = serverPageForIpc(event);
    if (!page) return null;
    if (typeof enabled !== "boolean" || !canOpenAtLogin()) return openAtLogin();
    if (enabled === isOpenAtLogin()) {
      setOpenAtLoginOffered();
      return openAtLogin();
    }
    const action = enabled ? "Enable" : "Disable";
    const { response } = await dialog.showMessageBox(page.win, {
      type: "question",
      buttons: [action, "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `${action} Open at Login for Hasht?`,
      detail: `Requested by ${new URL(page.entry.url).host}. This setting applies to all servers.`,
    });
    if (!serverPageForIpc(event)) return null;
    if (response === 0) toggleOpenAtLogin(enabled);
    else setOpenAtLoginOffered();
    return openAtLogin();
  });

  // Screen recording is granted to the app by the OS, not to the page, so the
  // renderer can neither read the status nor raise the prompt. It asks us.
  ipcMain.handle("screen-capture:status", (event) => serverPageForIpc(event) ? screenCaptureStatus() : null);
  ipcMain.handle("screen-capture:open-settings", (event) => {
    if (serverPageForIpc(event)) return openScreenCaptureSettings();
  });

  // Expose only the activity verdict needed for presence, never exact idle
  // time or raw input. The threshold matches the web client's five minutes.
  ipcMain.handle("system-activity:state", (event) => {
    if (!serverPageForIpc(event)) return null;
    const state = powerMonitor.getSystemIdleState(5 * 60);
    if (state === "active") return true;
    if (state === "idle" || state === "locked") return false;
    return null;
  });

  // A page notification was clicked (see serverPreload.ts). The page then
  // navigates to the message itself, but can't show a hidden window.
  ipcMain.on("notification-clicked", (event) => {
    const page = serverPageForIpc(event);
    if (page?.role !== "server") return;
    const { win } = page;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  // The page's window bar is --bg-rail, which depends on the theme. The
  // caption overlay is a native rectangle we paint separately; leave it at
  // the first-paint guess and it reads as a patch behind the buttons.
  ipcMain.on("desktop-theme", (event, payload: unknown) => {
    if (process.platform === "darwin") return;
    const page = serverPageForIpc(event);
    if (!page) return;
    const colors = payload as { color?: unknown; symbolColor?: unknown };
    const hex = /^#[0-9a-fA-F]{6}$/;
    if (typeof colors?.color !== "string" || !hex.test(colors.color)) return;
    if (typeof colors?.symbolColor !== "string" || !hex.test(colors.symbolColor)) return;
    page.win.setTitleBarOverlay({
      color: colors.color,
      symbolColor: colors.symbolColor,
      height: TITLEBAR_HEIGHT,
    });
  });

  ipcMain.on("unread-count-changed", (event, count: number) => {
    const page = serverPageForIpc(event);
    if (page?.role === "server") {
      setUnreadCount(page.entry.id, count);
      refreshTrayMenu(trayCallbacks);
    }
  });

  // Dock activation and second-instance launches share the same window policy.
  app.on("activate", activateServerWindows);
});

// Registering this at all suppresses Electron's default quit-on-last-window-close;
// quitting stays explicit, via the tray menu or Cmd/Ctrl+Q.
app.on("window-all-closed", () => {});

// A bare host ("192.168.1.5:3000") is the first thing a self-hoster types and
// is usually plain HTTP, so probe TLS first and fall back rather than failing.
async function resolveServerUrl(rawUrl: string): Promise<string> {
  const candidates = hasScheme(rawUrl)
    ? [normalizeUrl(rawUrl)]
    : [normalizeUrl(rawUrl, "https"), normalizeUrl(rawUrl, "http")];

  let lastError: Error | undefined;
  for (const url of candidates) {
    try {
      await verifyReachable(url);
    } catch (err) {
      lastError = err as Error;
      continue;
    }
    await verifyRootOrigin(url);
    if (url.startsWith("http://") && !(await confirmInsecure(url))) {
      throw new Error("Cancelled — that server isn't serving HTTPS.");
    }
    return url;
  }
  throw lastError ?? new Error("Couldn't reach that server.");
}

// Unpackaged builds run through the electron binary, so the scheme has to be
// registered against it explicitly or the OS has nothing to hand the link to.
function registerProtocol(): void {
  if (process.platform === "linux" && process.env.APPIMAGE) {
    registerAppImageProtocol();
    return;
  }
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}

async function confirmInsecure(url: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: "warning",
    buttons: ["Cancel", "Connect anyway"],
    defaultId: 0,
    cancelId: 0,
    message: `${new URL(url).host} isn't serving HTTPS.`,
    detail:
      "Your messages and login token would travel unencrypted, readable by anyone on the network path. Only continue on a network you trust.",
  });
  return response === 1;
}

async function verifyReachable(url: string): Promise<void> {
  let res: Response;
  try {
    res = await net.fetch(new URL("/manifest.webmanifest", url).toString(), {
      method: "GET",
    });
  } catch (err) {
    throw new Error(describeFetchFailure(url, err));
  }
  if (!res.ok) {
    throw new Error(`Server responded with ${res.status} — check the URL.`);
  }
}

async function verifyRootOrigin(url: string): Promise<void> {
  let location: string | undefined;
  try {
    location = await new Promise<string | undefined>((resolve, reject) => {
      const request = net.request({ url, redirect: "manual", credentials: "omit" });
      request.on("redirect", (_status, _method, location) => {
        resolve(location);
        request.abort();
      });
      request.on("response", (response) => {
        response.on("error", reject);
        const { statusCode, headers } = response;
        const location = statusCode >= 300 && statusCode < 400 ? headers.location : undefined;
        resolve(Array.isArray(location) ? location[0] : location);
        request.abort();
      });
      request.on("error", reject);
      request.end();
    });
  } catch (err) {
    throw new Error(describeFetchFailure(url, err));
  }
  if (!location) return;
  const server = new URL(url);
  const destination = new URL(location, server);
  if (destination.origin === server.origin) return;
  if (destination.protocol !== "http:" && destination.protocol !== "https:") {
    throw new Error(`${server.host} redirects to a non-HTTP(S) address. Add the server's HTTP(S) address instead.`);
  }
  throw new Error(`${server.host} redirects to ${destination.host}. Add ${destination.origin} instead.`);
}

// Electron surfaces TLS problems as an opaque ERR_CERT_* string; spell out
// what a self-signed cert means so the user has something to act on.
function describeFetchFailure(url: string, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  const host = new URL(url).host;
  if (/ERR_CERT|ERR_SSL|CERT_AUTHORITY/i.test(detail)) {
    return `${host} presented a certificate this machine doesn't trust (${detail}). Install the server's CA certificate, or use http:// if it isn't serving TLS.`;
  }
  return `Couldn't reach ${host} (${detail}).`;
}

const reportedCertHosts = new Set<string>();

// Never blanket-accept a bad certificate — reject it, but say so instead of
// leaving the window blank.
app.on("certificate-error", (event, _contents, url, error, _cert, callback) => {
  event.preventDefault();
  callback(false);

  const host = new URL(url).host;
  if (reportedCertHosts.has(host)) return;
  reportedCertHosts.add(host);
  dialog.showErrorBox(
    "Certificate error",
    `${host} presented a certificate this machine doesn't trust (${error}). Install the server's CA certificate, or connect over http:// if it isn't serving TLS.`,
  );
});
