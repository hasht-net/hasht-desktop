import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app, net } from "electron";
import type { DownloadExecutorTask } from "electron-updater/out/AppUpdater";
import { updateSigningPayload, verifyUpdateSignature, type UpdateKind } from "./updateSigning";

export function loadUpdatePublisher(): KeyObject | null {
  try {
    const key = createPublicKey(readFileSync(join(app.getAppPath(), "build", "update-signing-public.pem")));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 public key");
    return key;
  } catch {
    console.error("[updater] Updates disabled: no trusted publisher key");
    return null;
  }
}

export async function authenticateUpdate(
  publisher: KeyObject,
  currentVersion: { compare(other: string): number },
  kind: UpdateKind,
  task: DownloadExecutorTask,
): Promise<string> {
  const { url, info: { sha512 } } = task.fileInfo;
  const file = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  const { version } = task.downloadUpdateOptions.updateInfoAndProvider.info;
  const arch = kind === "nsis" && file.endsWith("-win.exe") ? "universal" : process.arch;
  const payload = updateSigningPayload(kind, version, arch, file, sha512);
  if (url.protocol !== "https:") throw new Error("Update publisher signature requires HTTPS");
  const signatureUrl = new URL(url);
  signatureUrl.pathname += ".sig";
  verifyUpdateSignature(publisher, await downloadSignature(signatureUrl), payload);
  if (currentVersion.compare(version) >= 0) throw new Error("Signed update version is not newer than the installed version");
  return sha512;
}

async function downloadSignature(url: URL): Promise<Uint8Array> {
  const response = await net.fetch(url.toString(), { signal: AbortSignal.timeout(15_000) });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Update publisher signature is missing");
  const signature = new Uint8Array(64);
  let offset = 0;
  try {
    if (!response.ok) throw new Error(`Update publisher signature unavailable (HTTP ${response.status})`);
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > signature.length) throw new Error("Invalid update signature size");
      signature.set(value, offset);
      offset += value.length;
    }
    return signature.subarray(0, offset);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
