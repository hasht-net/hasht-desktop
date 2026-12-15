const { createPrivateKey, createPublicKey, sign } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { parseUpdateInfo } = require("electron-updater/out/providers/Provider");
const { updateDigest, updateSigningPayload } = require("../dist/main/updateSigning.js");

const placeholder = "Replace this file with the Ed25519 public key before publishing desktop updates.\n" +
  "See docs/desktop-update-signing.md.";

async function main() {
  const platform = process.argv[2];
  if (platform !== "linux" && platform !== "win") throw new Error("Expected linux or win");
  const privatePem = process.env.APPIMAGE_SIGNING_PRIVATE_KEY;
  const publicPem = readFileSync("build/update-signing-public.pem", "utf8");
  if (publicPem.trim().replace(/\r\n/g, "\n") === placeholder) {
    if (privatePem) throw new Error("Replace the update-signing-public.pem placeholder before signing");
    console.log("::warning::Desktop update signing is not configured; skipping detached signatures.");
    return;
  }
  if (!privatePem) throw new Error("Missing APPIMAGE_SIGNING_PRIVATE_KEY");
  const privateKey = createPrivateKey(privatePem);
  const publicKey = createPublicKey(publicPem);
  if (publicKey.asymmetricKeyType !== "ed25519" || !createPublicKey(privateKey).equals(publicKey)) {
    throw new Error("Signing secret does not match the embedded Ed25519 publisher key");
  }

  const kind = platform === "linux" ? "appimage" : "nsis";
  const channels = platform === "linux" ? [
    ["latest-linux.yml", [["x64", "-x86_64.AppImage"]]],
    ["latest-linux-arm64.yml", [["arm64", "-arm64.AppImage"]]],
  ] : [
    ["latest.yml", [["x64", "-win-x64.exe"], ["arm64", "-win-arm64.exe"], ["universal", "-win.exe"]]],
  ];
  const outputs = new Map();
  for (const [metadata, arches] of channels) {
    const path = join("release", metadata);
    const info = parseUpdateInfo(readFileSync(path, "utf8"), metadata, pathToFileURL(path));
    if (info.version !== process.env.BUILD_VERSION) throw new Error(`Version mismatch in ${metadata}`);
    for (const [arch, suffix] of arches) {
      const files = info.files.filter(({ url }) => url.endsWith(suffix));
      if (arch === "universal" && files.length === 0) continue;
      if (files.length !== 1) throw new Error(`Expected one ${arch} ${kind} update in ${metadata}`);
      const [{ url, sha512 }] = files;
      const payload = updateSigningPayload(kind, info.version, arch, url, sha512);
      const file = join("release", url);
      if (await updateDigest(file) !== sha512) throw new Error(`${kind} digest mismatch in ${metadata}`);
      outputs.set(file + ".sig", sign(null, payload, privateKey));
    }
  }
  for (const [path, signature] of outputs) writeFileSync(path, signature);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
