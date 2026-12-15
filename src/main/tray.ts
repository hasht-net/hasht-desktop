import { Tray, Menu, nativeImage, app, NativeImage } from "electron";
import path from "node:path";
import { clearMediaAccess, getActiveServer, listServers, ServerEntry } from "./serverStore";
import { getAllServerWindows, getServerWindow } from "./windows";

interface TrayCallbacks {
  onSwitchServer: (id: string) => void;
  onAddServer: () => void;
  onCheckForUpdates: () => void;
  readyUpdateVersion: () => string | null;
  onInstallUpdate: () => void;
  /** null when this build doesn't update itself. */
  prereleaseUpdates: () => boolean | null;
  onTogglePrereleaseUpdates: (enabled: boolean) => void;
  /** null when this build can't register a login item. */
  openAtLogin: () => boolean | null;
  onToggleOpenAtLogin: (enabled: boolean) => void;
  onQuit: () => void;
}

let tray: Tray | null = null;
let unreadTotal = 0;
const unreadByServer = new Map<string, number>();

// Windows-only taskbar button badge (macOS/Linux use app.setBadgeCount's dock
// badge instead). Loaded once and reused rather than re-decoded per update.
let overlayBadge: NativeImage | null = null;
function getOverlayBadge(): NativeImage | null {
  if (overlayBadge) return overlayBadge;
  const img = nativeImage.createFromPath(
    path.join(__dirname, "../../build/overlay-badge.png"),
  );
  overlayBadge = img.isEmpty() ? null : img;
  return overlayBadge;
}

// Small version of the same dot, next to a server's name in the tray menu.
let menuDot: NativeImage | null = null;
function getMenuDot(): NativeImage | undefined {
  if (menuDot) return menuDot;
  const badge = getOverlayBadge();
  if (!badge) return undefined;
  menuDot = badge.resize({ width: 10, height: 10 });
  return menuDot;
}

// macOS uses monochrome template images so AppKit supplies the right contrast
// for the actual menu bar background (including selection), not just app theme.
// Its unread dot is monochrome too; Windows/Linux keep the existing red dot.
let trayIcon = nativeImage.createEmpty();
let trayIconUnread = nativeImage.createEmpty();
function loadTrayIcon(name: string): NativeImage {
  const img = nativeImage.createFromPath(path.join(__dirname, `../../build/${name}.png`));
  if (process.platform === "darwin") img.setTemplateImage(true);
  return img.isEmpty() ? nativeImage.createEmpty() : img;
}

export function initTray(opts: TrayCallbacks): void {
  const mac = process.platform === "darwin";
  trayIcon = loadTrayIcon(mac ? "tray-icon-macTemplate" : "tray-icon");
  trayIconUnread = loadTrayIcon(mac ? "tray-icon-mac-unreadTemplate" : "tray-icon-unread");
  tray = new Tray(trayIcon);
  tray.setToolTip("Hasht");
  rebuildMenu(opts);

  tray.on("click", () => {
    // The active server's window, not getAllWindows()[0] — that is often the
    // picker, which isn't what a tray click means.
    const active = getActiveServer();
    const win = active ? getServerWindow(active.id) : undefined;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

export function setUnreadCount(serverId: string, count: number): void {
  unreadByServer.set(serverId, count);
  applyUnreadTotal();
}

// A server whose window is gone would otherwise keep inflating the badge.
export function clearUnread(serverId: string): void {
  if (unreadByServer.delete(serverId)) applyUnreadTotal();
}

function applyUnreadTotal(): void {
  unreadTotal = [...unreadByServer.values()].reduce((a, b) => a + b, 0);

  // macOS/Linux (some DEs) dock badge; Windows doesn't have an app.setBadgeCount
  // equivalent, so the taskbar overlay icon below covers it there instead.
  app.setBadgeCount?.(unreadTotal);
  if (tray) {
    tray.setToolTip(unreadTotal > 0 ? `Hasht — ${unreadTotal} unread` : "Hasht");
    tray.setImage(unreadTotal > 0 ? trayIconUnread : trayIcon);
  }

  if (process.platform === "win32") {
    const badge = unreadTotal > 0 ? getOverlayBadge() : null;
    const description = unreadTotal > 0 ? `${unreadTotal} unread` : "";
    for (const win of getAllServerWindows()) {
      if (!win.isDestroyed()) win.setOverlayIcon(badge, description);
    }
  }
}

export function refreshTrayMenu(opts: TrayCallbacks): void {
  rebuildMenu(opts);
}

function openAtLoginItems(opts: TrayCallbacks) {
  const checked = opts.openAtLogin();
  if (checked === null) return [];
  return [{
    label: "Open at Login",
    type: "checkbox" as const,
    checked,
    click: (item: Electron.MenuItem) => opts.onToggleOpenAtLogin(item.checked),
  }];
}

function prereleaseItems(opts: TrayCallbacks) {
  const checked = opts.prereleaseUpdates();
  if (checked === null) return [];
  return [{
    label: "Include Beta Updates",
    type: "checkbox" as const,
    checked,
    click: (item: Electron.MenuItem) => opts.onTogglePrereleaseUpdates(item.checked),
  }];
}

function rebuildMenu(opts: TrayCallbacks): void {
  if (!tray) return;
  const servers: ServerEntry[] = listServers();
  const backends = [...new Set(servers.map((s) => new URL(s.url).origin))];
  const menu = Menu.buildFromTemplate([
    // No About dialog reachable from the login screen — this is the only way
    // to check which build is actually running.
    { label: `Hasht ${app.getVersion()}`, enabled: false },
    { type: "separator" as const },
    ...servers.map((s) => {
      const unread = unreadByServer.get(s.id) ?? 0;
      return {
        label: unread > 0 ? `${s.name} (${unread})` : s.name,
        icon: unread > 0 ? getMenuDot() : undefined,
        click: () => opts.onSwitchServer(s.id),
      };
    }),
    { type: "separator" as const },
    { label: "Manage Servers…", click: opts.onAddServer },
    {
      label: "Reset Camera & Microphone Access",
      enabled: backends.length > 0,
      submenu: backends.map((origin) => ({
        label: origin,
        click: () => clearMediaAccess(origin),
      })),
    },
    { type: "separator" as const },
    ...openAtLoginItems(opts),
    { label: "Check for Updates…", click: opts.onCheckForUpdates },
    ...prereleaseItems(opts),
    ...(opts.readyUpdateVersion()
      ? [{ label: "Restart to Install Update", click: opts.onInstallUpdate }]
      : []),
    { label: "Quit", click: opts.onQuit },
  ]);
  tray.setContextMenu(menu);
}
