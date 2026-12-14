const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { readFile, readdir, stat } = require("node:fs/promises");
const path = require("node:path");
const { parseUpdateInfo } = require("electron-updater/out/providers/Provider");

async function verifyMacUpdate(directory, version) {
  const names = await readdir(directory);
  const expected = ["dmg", "zip"].flatMap((ext) => ["x64", "arm64"].map((arch) => {
    const matches = names.filter((name) => name.endsWith(`-${arch}.${ext}`));
    assert.equal(matches.length, 1, `Expected one ${arch} ${ext}`);
    return matches[0];
  }));
  assert.deepEqual(names.filter((name) => /\.(dmg|zip)$/.test(name)).sort(), expected.toSorted());

  const channel = "latest-mac.yml";
  const info = parseUpdateInfo(await readFile(path.join(directory, channel), "utf8"), channel, directory);
  assert.equal(info.version, version);
  assert.deepEqual(info.files.map(({ url }) => url).sort(), expected.toSorted());
  assert.ok(info.path.endsWith(".zip"), "Legacy updater path must point to a ZIP");
  assert.equal(info.sha512, info.files.find(({ url }) => url === info.path)?.sha512);

  for (const { url, size, sha512 } of info.files) {
    const file = path.join(directory, url);
    assert.equal((await stat(file)).size, size, `Incorrect update size for ${url}`);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    assert.equal(hash.digest("base64"), sha512, `Incorrect update digest for ${url}`);
    assert.ok((await stat(`${file}.blockmap`)).size > 0, `Empty blockmap for ${url}`);
  }
}

module.exports = { verifyMacUpdate };
if (require.main === module) {
  verifyMacUpdate(...process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
