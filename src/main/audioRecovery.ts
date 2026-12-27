import { app, type WebContents } from "electron";
import { readdirSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

// Chromium's audio process connects to PulseAudio (usually PipeWire's) once.
// If the sound server restarts, the process keeps the dead connection: every
// device disappears until the app restarts. If it starts before the sound
// server, as it can at login, it uses raw ALSA for good, listing devices that
// the sound server then holds. Ending the process fixes both, since Chromium
// starts a new one on the next use.

const CHECK_MS = 5_000;
const PROBE_TIMEOUT_MS = 3_000;
const MAX_BACKOFF_MS = 60_000;
// ALSA may be all that works here, so don't keep interrupting it.
const MAX_FALLBACK_RESTARTS = 3;
// Electron's preload uses 999; the page can't reach into this world.
const PROBE_WORLD = 1001;
// Counts only. Without microphone permission Chromium still returns one
// unnamed entry per kind. Enumerating also makes Chromium notice a hotplug
// and send the page its devicechange, which it otherwise often doesn't.
const PROBE = `navigator.mediaDevices
  ? navigator.mediaDevices.enumerateDevices().then((all) => all.filter((d) => d.kind !== "videoinput").length)
  : null`;

/** Null when the sound server isn't a local socket we can check. */
export function pulseSocketPath(env: NodeJS.ProcessEnv): string | null {
  const server = env.PULSE_SERVER?.trim().split(/\s+/)[0];
  if (server) return server.match(/^(?:\{[^}]*\})?(?:unix:)?(\/.+)$/)?.[1] ?? null;
  if (env.PULSE_RUNTIME_PATH) return path.join(env.PULSE_RUNTIME_PATH, "native");
  return env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, "pulse", "native") : null;
}

function soundServerAccepts(): Promise<boolean> {
  const socketPath = pulseSocketPath(process.env);
  if (!socketPath) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    const done = (accepts: boolean) => {
      socket.destroy();
      resolve(accepts);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function audioServicePid(): number | null {
  return app.getAppMetrics().find((p) => p.serviceName === "audio.mojom.AudioService")?.pid ?? null;
}

/** libpulse's own thread runs only while Chromium uses PulseAudio. */
function usesPulse(pid: number): boolean {
  try {
    return readdirSync(`/proc/${pid}/task`).some((task) => {
      try { return readFileSync(`/proc/${pid}/task/${task}/comm`, "utf8").trim() === "threaded-ml"; }
      catch { return false; } // The thread just ended.
    });
  } catch {
    return true; // Unreadable: leave the process alone.
  }
}

async function countAudioDevices(pages: WebContents[]): Promise<number | null> {
  for (const contents of pages) {
    const count = await countFrom(contents);
    if (count !== null) return count;
  }
  return null;
}

async function countFrom(contents: WebContents): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const count: unknown = await Promise.race([
      contents.executeJavaScriptInIsolatedWorld(PROBE_WORLD, [{ code: PROBE }]),
      new Promise((resolve) => { timer = setTimeout(resolve, PROBE_TIMEOUT_MS, null); }),
    ]);
    return typeof count === "number" ? count : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** `pages` lists loaded server pages; plain-HTTP ones can't count devices. */
export function startAudioRecovery(pages: () => WebContents[]): void {
  if (process.platform !== "linux") return;
  let restarts = 0;
  let waitUntil = 0;
  let fallbackPid: number | null = null;

  const check = async () => {
    const pid = audioServicePid();
    if (pid === null) return;

    let problem: string | null = null;
    if (!usesPulse(pid)) {
      // A process seen once may still be connecting.
      if (fallbackPid !== pid) {
        fallbackPid = pid;
        return;
      }
      if (restarts >= MAX_FALLBACK_RESTARTS) return;
      problem = "it isn't using the sound server";
    } else {
      fallbackPid = null;
      const count = await countAudioDevices(pages());
      if (count === null) return;
      // A working sound server always lists an output, if only a dummy one.
      if (count === 0) problem = "it lost the sound server";
    }
    if (!problem) {
      restarts = 0;
      waitUntil = 0;
      return;
    }

    if (Date.now() < waitUntil || !(await soundServerAccepts()) || audioServicePid() !== pid) return;
    waitUntil = Date.now() + Math.min(CHECK_MS * 2 ** restarts, MAX_BACKOFF_MS);
    restarts++;
    console.warn(`[audio] Restarting the audio process: ${problem}`);
    try { process.kill(pid); }
    catch { /* Already gone. */ }
  };

  const loop = () => {
    void check()
      .catch((error) => console.error("[audio] Check failed:", error))
      .finally(() => setTimeout(loop, CHECK_MS));
  };
  setTimeout(loop, CHECK_MS);
}
