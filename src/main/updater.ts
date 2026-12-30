import { join } from "node:path";
import { app, dialog, net, powerMonitor, type BrowserWindow, type MessageBoxOptions } from "electron";
import Store from "electron-store";
import { autoUpdater as defaultUpdater, type AppUpdater } from "electron-updater";
import { VerifiedAppImageUpdater } from "./appImageUpdater";
import { loadUpdatePublisher } from "./updatePublisher";
import { getAllServerPageWindows, getAllServerWindows, setQuitting } from "./windows";
import { readWindowsPublishers } from "./windowsUpdateSigning";
import { VerifiedNsisUpdater } from "./windowsUpdater";

export type UpdateState = "none" | "available" | "queued" | "downloading" | "ready";

// Downloading, verifying and staging a ~130 MB update slows the machine
// noticeably (Windows especially), so automatic downloads wait until the user
// steps away. Explicit download requests start immediately. Launch always
// checks; after that, at most one check a day.
const LAUNCH_CHECK_DELAY_MS = 60 * 1000;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Downloads normally wait for the user to opt in from the window bar. One they
// have ignored this long downloads anyway, so nobody is stranded on an old build.
const UNASKED_DOWNLOAD_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
const RENDERER_CONFIRM_COOLDOWN_MS = 60_000;
const IDLE_SECONDS = 10 * 60;
// The away check only reads OS state; the jitter keeps clients from all
// hitting the feed together after a release.
const TICK_MIN_MS = 20 * 60 * 1000;
const TICK_JITTER_MS = 20 * 60 * 1000;

interface Persisted {
  lastCheckAt: number;
  /** First time any pending update was seen; kept across newer releases. */
  availableSince: number | null;
  queued: boolean;
  /** The user's explicit track; null follows the running build (see `defaultPrerelease`). */
  prerelease?: boolean | null;
}

const store = new Store<{ updater: Persisted }>({
  name: "updater",
  defaults: { updater: { lastCheckAt: 0, availableSince: null, queued: false, prerelease: null } },
});

let state: UpdateState = "none";
let version: string | null = null;
let onChange: () => void = () => {};
let autoUpdater: AppUpdater;
let updatePublisher: ReturnType<typeof loadUpdatePublisher> | undefined;
let confirmInFlight = false;
let rendererConfirmAfter = 0;

// Auto-updates against the GitHub releases the release workflow publishes.
// The feed URL comes from electron-builder.yml's `publish` block, baked into
// app-update.yml at package time — change the repo there, not here.
export function initAutoUpdater(onStateChange: () => void): void {
  // App Store and TestFlight own updates for sandboxed MAS builds.
  if (process.mas) return;
  if (!isUpdatable()) return;
  autoUpdater = !updatePublisher ? defaultUpdater
    : process.platform === "win32" ? new VerifiedNsisUpdater(updatePublisher)
    : new VerifiedAppImageUpdater(updatePublisher);
  onChange = onStateChange;

  // Signed macOS ZIP updates are staged by Squirrel.Mac, which validates the
  // app signature and replaces the installed app when it restarts.
  autoUpdater.autoDownload = false;
  // The update is staged on disk and swapped in on the next quit, so a user
  // who never restarts from the window bar still ends up current.
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = receivesPrereleases();

  autoUpdater.on("update-available", (info) => found(info.version));
  autoUpdater.on("update-not-available", () => {
    if (state === "downloading" || state === "ready") return;
    store.set("updater", { ...persisted(), availableSince: null, queued: false });
    setState("none", null);
  });
  autoUpdater.on("update-downloaded", (info) => setState("ready", info.version));

  // A failed check must never interrupt anyone — the cost is staying on the
  // current version until the next check, which is not worth a dialog.
  autoUpdater.on("error", (err) => {
    console.error("[updater]", err);
  });

  setTimeout(() => void check(), LAUNCH_CHECK_DELAY_MS);
  powerMonitor.on("lock-screen", () => void tick());
  scheduleTick();
}

export function getUpdateState(): { state: UpdateState; version: string | null } {
  return { state, version };
}

/** Whether checks include GitHub prereleases; null when this build doesn't self-update. */
export function prereleaseUpdates(): boolean | null {
  if (process.mas || !isUpdatable()) return null;
  return receivesPrereleases();
}

/**
 * Switches between the latest stable release and prereleases, then checks
 * again on the new track. Leaving prereleases never downgrades: a beta build
 * stays put until a stable release newer than it ships.
 */
export function setPrereleaseUpdates(enabled: boolean): void {
  if (process.mas || !isUpdatable()) return;
  // Stored even when it matches the build's default, so installing a beta
  // doesn't silently flip a user who chose stable (or the reverse).
  store.set("updater", { ...persisted(), prerelease: enabled });
  autoUpdater.allowPrerelease = enabled;
  // A pending offer came from the other track and may not exist on this one.
  // A download already underway or staged is kept.
  if (state === "available" || state === "queued") {
    store.set("updater", { ...persisted(), availableSince: null, queued: false });
    setState("none", null);
  } else {
    onChange();
  }
  void check();
}

// Without an explicit choice, keep users on the track their build came from:
// a 0.1.0-beta.1 build keeps seeing betas, a stable build is never pulled
// onto one.
function receivesPrereleases(): boolean {
  return persisted().prerelease ?? app.getVersion().includes("-");
}

/** Legacy bridge name: clicking the window bar requests an immediate download. */
export function queueUpdate(): void {
  if (state !== "available" && state !== "queued") return;
  download();
}

/** Only the explicit "Download When Away" menu choice defers a download. */
function queueUpdateWhenAway(): void {
  if (state !== "available") return;
  store.set("updater", { ...persisted(), queued: true });
  setState("queued");
}

export function installUpdate(): void {
  if (state !== "ready") return;
  // Server windows hide instead of closing, so without this their close
  // handler cancels the quit and the install never runs.
  setQuitting(true);
  autoUpdater.quitAndInstall();
}

export async function confirmInstallUpdate(win?: BrowserWindow): Promise<void> {
  if (state !== "ready" || confirmInFlight) return;
  if (win && Date.now() < rendererConfirmAfter) return;
  const options: MessageBoxOptions = {
    type: "info",
    buttons: ["Restart Now", "Later"],
    defaultId: win ? 1 : 0,
    cancelId: 1,
    message: `Hasht ${version} is ready to install.`,
    detail: "Restart to finish updating, or it will be applied the next time you quit.",
  };
  confirmInFlight = true;
  try {
    const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
    if (response === 0) {
      if (!win?.isDestroyed()) installUpdate();
    } else if (win) {
      rendererConfirmAfter = Date.now() + RENDERER_CONFIRM_COOLDOWN_MS;
    }
  } finally {
    confirmInFlight = false;
  }
}

/** Wired to a "Check for Updates…" menu item — always gives the user feedback,
 *  including "you're up to date" and errors, unlike the silent background run. */
export async function checkForUpdatesFromMenu(): Promise<void> {
  if (process.mas) {
    await dialog.showMessageBox({
      type: "info",
      message: "Updates are managed by the App Store or TestFlight.",
    });
    return;
  }
  if (!isUpdatable()) {
    if (process.platform === "win32" && app.isPackaged) {
      await dialog.showMessageBox({
        type: "info",
        message: "This Windows build cannot verify publisher signatures. Download an up-to-date installer from Hasht.",
      });
      return;
    }
    if (process.platform === "linux" && process.env.APPIMAGE && app.isPackaged) {
      await dialog.showMessageBox({
        type: "info",
        message: "This AppImage cannot verify publisher signatures. Download an up-to-date AppImage from Hasht.",
      });
      return;
    }
    await dialog.showMessageBox({
      type: "info",
      message: "This build updates through your package manager.",
      detail: "Use apt, dnf or your AUR helper to get the latest version.",
    });
    return;
  }
  if (state === "ready") {
    return confirmInstallUpdate();
  }
  if (state === "downloading") {
    await dialog.showMessageBox({ type: "info", message: `Hasht ${version} is downloading.` });
    return;
  }

  const cleanup = () => {
    autoUpdater.removeListener("update-not-available", onNotAvailable);
    autoUpdater.removeListener("update-available", onAvailable);
    autoUpdater.removeListener("error", onError);
  };
  const onNotAvailable = () => {
    cleanup();
    void dialog.showMessageBox({
      type: "info",
      message: "You're up to date.",
      detail: `Hasht ${app.getVersion()} is the latest version.`,
    });
  };
  const onAvailable = async (info: { version: string }) => {
    cleanup();
    const { response } = await dialog.showMessageBox({
      type: "info",
      buttons: ["Download When Away", "Download Now"],
      defaultId: 0,
      cancelId: 0,
      message: `Hasht ${info.version} is available.`,
      detail: "Downloading can slow your computer for a few minutes, so by default it waits until you step away.",
    });
    if (response === 1) download();
    else queueUpdateWhenAway();
  };
  const onError = (err: Error) => {
    cleanup();
    void dialog.showMessageBox({
      type: "warning",
      message: "Couldn't check for updates.",
      detail: err.message,
    });
  };

  autoUpdater.once("update-not-available", onNotAvailable);
  autoUpdater.once("update-available", onAvailable);
  autoUpdater.once("error", onError);
  await check();
}

function found(next: string): void {
  if (state === "downloading" || state === "ready") return;
  const saved = persisted();
  if (saved.availableSince === null) store.set("updater", { ...saved, availableSince: Date.now() });
  setState(saved.queued ? "queued" : "available", next);
}

function scheduleTick(): void {
  setTimeout(() => {
    void tick();
    scheduleTick();
  }, TICK_MIN_MS + Math.random() * TICK_JITTER_MS);
}

async function tick(): Promise<void> {
  if (state === "downloading" || state === "ready" || !isAway()) return;
  if (Date.now() - persisted().lastCheckAt >= CHECK_INTERVAL_MS) await check();
  const { availableSince } = persisted();
  const unaskedTooLong = availableSince !== null && Date.now() - availableSince >= UNASKED_DOWNLOAD_AFTER_MS;
  if (state === "queued" || (state === "available" && unaskedTooLong)) download();
}

// Idle or locked, online, plugged in, and not in a call: input-idle alone
// would also match someone listening to a voice channel.
function isAway(): boolean {
  if (!net.isOnline() || powerMonitor.isOnBatteryPower()) return false;
  if (powerMonitor.getSystemIdleState(IDLE_SECONDS) === "active") return false;
  return !getAllServerPageWindows().some((win) => !win.isDestroyed() && win.webContents.isCurrentlyAudible());
}

async function check(): Promise<void> {
  // checkForUpdates rejects on network/feed errors as well as emitting
  // "error"; without a catch that's an unhandled rejection.
  try {
    await autoUpdater.checkForUpdates();
    store.set("updater", { ...persisted(), lastCheckAt: Date.now() });
  } catch (err) {
    console.error("[updater] check failed", err);
  }
}

function download(): void {
  const previous = state;
  setState("downloading");
  autoUpdater.downloadUpdate().catch((err) => {
    console.error("[updater] download failed", err);
    if (state === "downloading") setState(previous);
  });
}

function persisted(): Persisted {
  return store.get("updater");
}

function setState(next: UpdateState, nextVersion?: string | null): void {
  state = next;
  if (nextVersion !== undefined) version = nextVersion;
  onChange();
  // The page asks for the state itself; contextBridge can't carry it in an event.
  for (const win of getAllServerWindows()) {
    if (!win.isDestroyed()) win.webContents.send("update-state");
  }
}

function isUpdatable(): boolean {
  // app-update.yml only exists inside a packaged build; in dev electron-updater
  // throws looking for it.
  if (!app.isPackaged) return false;

  // Linux is the awkward one. Only AppImage can replace itself — and APPIMAGE
  // in the environment is how electron-updater itself detects that. deb, rpm
  // and the AUR package are owned by apt/dnf/pacman, and swapping the binary
  // out from under a package manager leaves it describing files that no longer
  // match. Those users update through their distro instead.
  if (process.platform === "linux" && !process.env.APPIMAGE) return false;
  if (process.platform === "linux" || process.platform === "win32") {
    if (updatePublisher === undefined) {
      updatePublisher = loadUpdatePublisher();
      if (updatePublisher && process.platform === "win32") {
        try {
          readWindowsPublishers(join(process.resourcesPath, "app-update.yml"));
        } catch {
          console.error("[updater] Updates disabled: no trusted Windows publisher");
          updatePublisher = null;
        }
      }
    }
    return updatePublisher !== null;
  }

  return true;
}
