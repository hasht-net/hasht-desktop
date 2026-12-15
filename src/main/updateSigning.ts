import { createHash, type KeyObject, verify } from "node:crypto";
import { createReadStream } from "node:fs";

export type UpdateKind = "appimage" | "nsis";

export function updateSigningPayload(kind: UpdateKind, version: string, arch: string, file: string, sha512: string): Buffer {
  const suffix = kind === "appimage" ? `-${arch === "x64" ? "x86_64" : arch}.AppImage`
    : arch === "universal" ? "-win.exe" : `-win-${arch}.exe`;
  if (!/^[A-Za-z0-9.+-]+$/.test(version) ||
      !(arch === "x64" || arch === "arm64" || (kind === "nsis" && arch === "universal")) ||
      !file.endsWith(suffix) || !/^[A-Za-z0-9._+-]+$/.test(file) ||
      typeof sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(sha512)) {
    throw new Error(`Invalid ${kind} publisher signature metadata`);
  }
  return Buffer.from(JSON.stringify([`hasht-${kind}-v1`, version, arch, file, sha512]));
}

export function verifyUpdateSignature(key: KeyObject, signature: Uint8Array, payload: Buffer): void {
  if (key.asymmetricKeyType !== "ed25519" || signature.length !== 64 || !verify(null, payload, key, signature)) {
    throw new Error("Update is not signed by the Hasht publisher for the advertised version and artifact");
  }
}

export async function updateDigest(path: string): Promise<string> {
  const digest = createHash("sha512");
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest("base64");
}
