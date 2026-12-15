const { readFileSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { parseUpdateInfo } = require("electron-updater/out/providers/Provider");
const { readWindowsPublishers, verifyWindowsInstaller } = require("../dist/main/windowsUpdateSigning.js");

async function main() {
  const unsigned = process.argv[2] === "--unsigned";
  const expected = process.env.WIN_PUBLISHER_NAME;
  if (unsigned && expected) throw new Error("Cannot skip Authenticode with WIN_PUBLISHER_NAME set");
  if (!unsigned && !expected) throw new Error("Missing WIN_PUBLISHER_NAME");
  const version = process.env.BUILD_VERSION;
  const metadata = join("release", "latest.yml");
  const info = parseUpdateInfo(readFileSync(metadata, "utf8"), "latest.yml", pathToFileURL(metadata));
  const filenames = readdirSync("release");
  if (info.version !== version) throw new Error("NSIS update metadata version mismatch");
  const expectedDirs = ["win-unpacked", "win-arm64-unpacked"];
  for (const [index, arch] of ["x64", "arm64"].entries()) {
    if (!unsigned) {
      const config = join("release", expectedDirs[index], "resources", "app-update.yml");
      const names = readWindowsPublishers(config);
      if (names.length !== 1 || names[0] !== expected) throw new Error(`Wrong publisher in ${config}`);
    }
    const installers = filenames.filter((filename) => filename.endsWith(`-win-${arch}.exe`));
    if (installers.length !== 1 || !info.files.some(({ url }) => url === installers[0])) {
      throw new Error(`Expected one NSIS ${arch} installer in latest.yml`);
    }
  }
  if (unsigned) return;
  for (const file of filenames.filter((filename) => filename.endsWith(".exe"))) {
    await verifyWindowsInstaller([expected], join("release", file));
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
