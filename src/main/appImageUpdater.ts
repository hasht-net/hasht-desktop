import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { app, net } from "electron";
import { AppImageUpdater } from "electron-updater";
import type { DownloadExecutorTask } from "electron-updater/out/AppUpdater";
import { appImageSigningPayload, verifyAppImageSignature } from "./appImageSigning";

export function loadAppImagePublisher(): KeyObject | null {
  try {
    const key = createPublicKey(readFileSync(join(app.getAppPath(), "build", "update-signing-public.pem")));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 public key");
    return key;
  } catch {
    console.error("[updater] AppImage updates disabled: no trusted publisher key");
    return null;
  }
}

export class VerifiedAppImageUpdater extends AppImageUpdater {
  constructor(private readonly publisher: KeyObject) {
    super();
  }

  protected override async executeDownload(task: DownloadExecutorTask) {
    const { url, info } = task.fileInfo;
    const file = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    const { version } = task.downloadUpdateOptions.updateInfoAndProvider.info;
    const payload = appImageSigningPayload(version, process.arch, file, info.sha512);
    if (url.protocol !== "https:") throw new Error("AppImage publisher signature requires HTTPS");
    const signatureUrl = new URL(url);
    signatureUrl.pathname += ".sig";
    const signature = await downloadSignature(signatureUrl);
    verifyAppImageSignature(this.publisher, signature, payload);

    // electron-updater checks the authenticated SHA-512 for fresh, differential and cached downloads.
    return super.executeDownload(task);
  }
}

async function downloadSignature(url: URL): Promise<Uint8Array> {
  const response = await net.fetch(url.toString(), { signal: AbortSignal.timeout(15_000) });
  const reader = response.body?.getReader();
  if (!reader) throw new Error("AppImage publisher signature is missing");
  const signature = new Uint8Array(64);
  let offset = 0;
  try {
    if (!response.ok) throw new Error(`AppImage publisher signature unavailable (HTTP ${response.status})`);
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > signature.length) throw new Error("Invalid AppImage signature size");
      signature.set(value, offset);
      offset += value.length;
    }
    return signature.subarray(0, offset);
  } finally {
    await reader.cancel().catch(() => {});
  }
}
