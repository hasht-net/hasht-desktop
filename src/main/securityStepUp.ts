// Browser passkey step-ups for the app page: main opens the browser and waits
// for its `hasht://step-up` callback. Each owner can have one pending request.
// The code is useless without the page's own session, and the page must
// echo this step-up's random `state`, so a stray or forged callback is ignored.
const STEP_UP_TIMEOUT_MS = 3 * 60_000;

interface PendingStepUp {
  state: string;
  resolve: (code: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<number, PendingStepUp>();

function settle(owner: number, code: string | null): void {
  const current = pending.get(owner);
  if (!current) return;
  pending.delete(owner);
  clearTimeout(current.timer);
  current.resolve(code);
}

/** Resolves with the callback's code, or null on cancel, timeout or replacement. */
export function waitForStepUp(owner: number, state: string): Promise<string | null> {
  settle(owner, null);
  return new Promise((resolve) => {
    pending.set(owner, { state, resolve, timer: setTimeout(() => cancelStepUp(owner, state), STEP_UP_TIMEOUT_MS) });
  });
}

export function cancelStepUp(owner: number, state?: string): void {
  if (state === undefined || pending.get(owner)?.state === state) settle(owner, null);
}

/**
 * Handles a `hasht://step-up?code=…` or `?cancelled=1` link. Null when the
 * link isn't a step-up callback; otherwise the waiting page's webContents id
 * (null if nothing was waiting for this one), so main can bring its window forward.
 */
export function completeStepUp(link: string): { owner: number | null } | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "hasht:" || url.hostname !== "step-up") return null;
  const state = url.searchParams.get("state");
  const owner = [...pending].find(([, request]) => request.state === state)?.[0];
  if (owner === undefined) return { owner: null };
  const code = url.searchParams.get("code");
  if (code && /^[0-9a-f]{64}$/i.test(code)) settle(owner, code);
  else if (url.searchParams.get("cancelled") === "1") settle(owner, null);
  else return { owner: null };
  return { owner };
}
