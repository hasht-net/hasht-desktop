const { createPrivateKey, createPublicKey, sign } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { parseUpdateInfo } = require("electron-updater/out/providers/Provider");
const { appImageDigest, appImageSigningPayload } = require("../dist/main/appImageSigning.js");

async function main() {
  if (!process.env.APPIMAGE_SIGNING_PRIVATE_KEY) throw new Error("Missing APPIMAGE_SIGNING_PRIVATE_KEY");
  const privateKey = createPrivateKey(process.env.APPIMAGE_SIGNING_PRIVATE_KEY);
  const publicKey = createPublicKey(readFileSync("build/update-signing-public.pem"));
  if (publicKey.asymmetricKeyType !== "ed25519" || !createPublicKey(privateKey).equals(publicKey)) {
    throw new Error("AppImage signing secret does not match the embedded Ed25519 publisher key");
  }

  const outputs = [];
  for (const arch of ["x64", "arm64"]) {
    const metadata = arch === "x64" ? "latest-linux.yml" : "latest-linux-arm64.yml";
    const path = join("release", metadata);
    const info = parseUpdateInfo(readFileSync(path, "utf8"), metadata, pathToFileURL(path));
    const images = info.files.filter(({ url }) => url.endsWith(".AppImage"));
    if (info.version !== process.env.BUILD_VERSION || images.length !== 1) {
      throw new Error(`Expected one AppImage for the release version in ${metadata}`);
    }
    const [{ url, sha512 }] = images;
    const payload = appImageSigningPayload(info.version, arch, url, sha512);
    const image = join("release", url);
    if (await appImageDigest(image) !== sha512) throw new Error(`AppImage digest mismatch in ${metadata}`);
    outputs.push([image + ".sig", sign(null, payload, privateKey)]);
  }
  for (const [path, signature] of outputs) writeFileSync(path, signature);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
