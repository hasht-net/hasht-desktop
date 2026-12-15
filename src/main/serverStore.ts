import Store from "electron-store";
import { randomUUID } from "node:crypto";

export interface ServerEntry {
  id: string;
  url: string;
  name: string; // defaults to the hostname if not given
  /** Who the page last reported signed in here (`account:set`). Names only. */
  username?: string | null;
  displayName?: string | null;
  /** The user's one-time answer to this server reading the clipboard (Paste). */
  clipboardRead?: "granted" | "denied";
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface StoreShape {
  servers: ServerEntry[];
  activeServerId: string | null;
  windowBounds: Record<string, WindowBounds>;
  mediaAccess: Record<string, Partial<Record<MediaKind, "granted" | "denied">>>;
  /** Pages ask about Open at Login once per device, not once per server. */
  openAtLoginOffered: boolean;
}

// electron-store persists to userData/config.json — separate from the app's
// own IndexedDB/localStorage, which lives in each server's own session
// partition (see windows.ts). This only holds "which servers has the user
// added" — never credentials; auth stays in the per-server session cookie.
const store = new Store<StoreShape>({
  defaults: { servers: [], activeServerId: null, windowBounds: {}, mediaAccess: {}, openAtLoginOffered: false },
});

export type MediaKind = "audio" | "video";

export function getMediaAccess(url: string, kind: MediaKind): "granted" | "denied" | undefined {
  return store.get("mediaAccess")[new URL(url).origin]?.[kind];
}

export function setMediaAccess(url: string, kinds: MediaKind[], decision: "granted" | "denied"): void {
  const origin = new URL(url).origin;
  const all = store.get("mediaAccess");
  const updated = { ...all[origin] };
  for (const kind of kinds) updated[kind] = decision;
  store.set("mediaAccess", { ...all, [origin]: updated });
}

export function clearMediaAccess(url: string): void {
  const origin = new URL(url).origin;
  const { [origin]: _removed, ...remaining } = store.get("mediaAccess");
  store.set("mediaAccess", remaining);
}

export function threadWindowBoundsId(serverId: string): string {
  return `${serverId}/thread`;
}

export function getWindowBounds(id: string): WindowBounds | undefined {
  return store.get("windowBounds")[id];
}

export function setWindowBounds(id: string, bounds: WindowBounds): void {
  store.set("windowBounds", { ...store.get("windowBounds"), [id]: bounds });
}

export function getOpenAtLoginOffered(): boolean {
  return store.get("openAtLoginOffered");
}

export function setOpenAtLoginOffered(): void {
  store.set("openAtLoginOffered", true);
}

export function listServers(): ServerEntry[] {
  return store.get("servers");
}

export function getActiveServer(): ServerEntry | null {
  const id = store.get("activeServerId");
  if (!id) return null;
  return listServers().find((s) => s.id === id) ?? null;
}

export function addServer(rawUrl: string, name?: string): ServerEntry {
  const url = normalizeUrl(rawUrl);
  const entry: ServerEntry = {
    id: randomUUID(),
    url,
    name: name?.trim() || new URL(url).hostname,
  };
  const servers = [...listServers(), entry];
  store.set("servers", servers);
  store.set("activeServerId", entry.id);
  return entry;
}

export function removeServer(id: string): void {
  const before = listServers();
  const removed = before.find((s) => s.id === id);
  const servers = before.filter((s) => s.id !== id);
  store.set("servers", servers);
  if (removed && !servers.some((s) => new URL(s.url).origin === new URL(removed.url).origin)) {
    clearMediaAccess(removed.url);
  }
  if (store.get("activeServerId") === id) {
    store.set("activeServerId", servers[0]?.id ?? null);
  }
  const { [id]: _removed, [threadWindowBoundsId(id)]: _thread, ...bounds } = store.get("windowBounds");
  store.set("windowBounds", bounds);
}

/** Nulls clear it: signed out. */
export function setServerAccount(id: string, username: string | null, displayName: string | null): void {
  store.set(
    "servers",
    listServers().map((s) =>
      s.id === id ? { ...s, username, displayName: username ? displayName : null } : s,
    ),
  );
}

export function getClipboardRead(id: string): ServerEntry["clipboardRead"] {
  return listServers().find((s) => s.id === id)?.clipboardRead;
}

export function setClipboardRead(id: string, value: "granted" | "denied"): void {
  store.set("servers", listServers().map((s) => (s.id === id ? { ...s, clipboardRead: value } : s)));
}

export function setActiveServer(id: string): void {
  if (store.get("activeServerId") !== id && listServers().some((s) => s.id === id)) {
    store.set("activeServerId", id);
  }
}

export function renameServer(id: string, name: string): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  const servers = listServers().map((s) => (s.id === id ? { ...s, name: trimmed } : s));
  store.set("servers", servers);
}

export function hasScheme(input: string): boolean {
  return /^https?:\/\//i.test(input);
}

export function normalizeUrl(input: string, defaultScheme: "https" | "http" = "https"): string {
  const withScheme = hasScheme(input) ? input : `${defaultScheme}://${input}`;
  const url = new URL(withScheme); // throws on garbage input — caller should catch
  url.hash = "";
  url.search = "";
  url.pathname = "/";
  return url.toString();
}
