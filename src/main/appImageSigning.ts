import { createHash, type KeyObject, verify } from "node:crypto";
import { createReadStream } from "node:fs";

export function appImageSigningPayload(version: string, arch: string, file: string, sha512: string): Buffer {
  const artifactArch = arch === "x64" ? "x86_64" : arch;
  if (!/^[A-Za-z0-9.+-]+$/.test(version) || !["x64", "arm64"].includes(arch) ||
      !file.endsWith(`-${artifactArch}.AppImage`) || !/^[A-Za-z0-9._+-]+$/.test(file) ||
      !/^[A-Za-z0-9+/]{86}==$/.test(sha512)) {
    throw new Error("Invalid AppImage publisher signature metadata");
  }
  return Buffer.from(JSON.stringify(["hasht-appimage-v1", version, arch, file, sha512]));
}

export function verifyAppImageSignature(key: KeyObject, signature: Uint8Array, payload: Buffer): void {
  if (key.asymmetricKeyType !== "ed25519" || signature.length !== 64 || !verify(null, payload, key, signature)) {
    throw new Error("AppImage update is not signed by the Hasht publisher");
  }
}

export async function appImageDigest(path: string): Promise<string> {
  const digest = createHash("sha512");
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest("base64");
}
