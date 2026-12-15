const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash, generateKeyPairSync, sign, verify } = require("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");
const vm = require("node:vm");
const ts = require("typescript");

function load(module, mocks, overrides = {}) {
  const { outputText } = ts.transpileModule(readFileSync(`src/main/${module}.ts`, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, Buffer, URL, AbortSignal, process,
    require: (name) => name in mocks ? mocks[name] : require(name),
    ...overrides,
  });
  return exports;
}

test("AppImage authenticates the digest, release and architecture before staging", async () => {
  const signing = load("appImageSigning", {});
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const wrong = generateKeyPairSync("ed25519").privateKey;
  const version = "1.2.3-beta.1";
  const arch = "x64";
  const asset = `Hasht-${version}-123abcd-linux-x86_64.AppImage`;
  const sha512 = createHash("sha512").update("fixture").digest("base64");
  const payload = signing.appImageSigningPayload(version, arch, asset, sha512);
  const valid = sign(null, payload, privateKey);
  const url = new URL(`https://github.com/Hasht-net/hasht-desktop/releases/download/v${version}/${asset}`);
  const calls = [];
  let response;
  const { VerifiedAppImageUpdater } = load("appImageUpdater", {
    "./appImageSigning": signing,
    "electron": { net: { fetch: async (url) => { calls.push(url); return response; } } },
    "electron-updater": { AppImageUpdater: class {
      executeDownload(task) { calls.push("stage"); return task.fileInfo.info.sha512; }
    } },
  }, { process: { arch } });
  const updater = new VerifiedAppImageUpdater(publicKey);
  const download = (digest = sha512, candidateVersion = version) => updater.executeDownload({
    fileInfo: { url, info: { sha512: digest } },
    downloadUpdateOptions: { updateInfoAndProvider: { info: { version: candidateVersion } } },
  });

  response = new Response(valid);
  assert.equal(await download(), sha512);
  assert.deepEqual(calls, [url + ".sig", "stage"]);
  calls.length = 0;
  response = new Response(sign(null, payload, wrong));
  await assert.rejects(download(), /not signed by the Hasht publisher/);
  response = new Response(valid);
  const altered = createHash("sha512").update("altered fixture").digest("base64");
  await assert.rejects(download(altered), /not signed by the Hasht publisher/);
  response = new Response(valid);
  await assert.rejects(download(sha512, "1.2.4"), /not signed by the Hasht publisher/);
  response = new Response(null, { status: 404 });
  await assert.rejects(download(), /signature is missing/);
  assert.ok(!calls.includes("stage"));
  assert.throws(() => signing.appImageSigningPayload(version, "arm64", asset, sha512), /Invalid AppImage/);
});

test("AppImage release signs both architecture assets only if the on-disk digests match", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hasht-appimage-signing-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  mkdirSync(join(cwd, "build"));
  mkdirSync(join(cwd, "release"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(join(cwd, "build/update-signing-public.pem"), publicKey.export({ format: "pem", type: "spki" }));
  const version = "1.2.3-beta.1";
  const assets = [
    ["x64", "latest-linux.yml", `Hasht-${version}-123abcd-linux-x86_64.AppImage`],
    ["arm64", "latest-linux-arm64.yml", `Hasht-${version}-123abcd-linux-arm64.AppImage`],
  ];
  const digest = createHash("sha512").update("AppImage fixture").digest("base64");
  for (const [, metadata, url] of assets) {
    writeFileSync(join(cwd, "release", metadata), JSON.stringify({ version, files: [{ url, sha512: digest }] }));
    writeFileSync(join(cwd, "release", url), "AppImage fixture");
  }
  const run = () => spawnSync(process.execPath, [join(__dirname, "../scripts/sign-appimage-updates.cjs")], {
    cwd, encoding: "utf8", env: {
      ...process.env, BUILD_VERSION: version,
      APPIMAGE_SIGNING_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }),
    },
  });
  const armImage = join(cwd, "release", assets[1][2]);
  writeFileSync(armImage, "altered");
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /AppImage digest mismatch/);
  for (const [, , url] of assets) assert.ok(!existsSync(join(cwd, "release", url + ".sig")));
  writeFileSync(armImage, "AppImage fixture");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const { appImageSigningPayload } = load("appImageSigning", {});
  for (const [arch, , url] of assets) {
    const signature = readFileSync(join(cwd, "release", url + ".sig"));
    assert.ok(verify(null, appImageSigningPayload(version, arch, url, digest), publicKey, signature));
  }
});

test("Windows requires native signature validation and an exact trusted subject", async () => {
  const publisher = "CN=Hasht LLC, O=Hasht LLC, C=US";
  let output = { stdout: publisher + "\r\n" };
  const execFile = {
    [promisify.custom]: async (_executable, args, options) => {
      assert.match(args.at(-1), /Get-AuthenticodeSignature -LiteralPath \$env:HASHT_UPDATE_FILE/);
      assert.ok(options.env.HASHT_UPDATE_FILE.endsWith("fixture.exe"));
      if (output instanceof Error) throw output;
      return output;
    },
  };
  const { readWindowsPublishers, verifyWindowsInstaller } = load("windowsUpdateSigning", {
    "node:child_process": { execFile: Object.assign(() => {}, execFile) },
    "node:fs": { readFileSync: () => `publisherName: ['${publisher}']` },
  }, { process: { env: { SystemRoot: "C:\\Windows" } } });
  const trusted = readWindowsPublishers("app-update.yml");
  await verifyWindowsInstaller(trusted, "fixture.exe");
  output = { stdout: "CN=Hasht LLC, O=Other Company, C=US" };
  await assert.rejects(verifyWindowsInstaller(trusted, "fixture.exe"), /not signed by the Hasht publisher/);
  output = new Error("Authenticode invalid");
  await assert.rejects(verifyWindowsInstaller(trusted, "fixture.exe"), /Authenticode invalid/);
});

test("Windows cached installers are gated before ready or install", async () => {
  const candidate = "cached.exe";
  const options = { updateInfoAndProvider: { info: { version: "1.2.3" } } };
  const calls = [];
  let reject = true;
  const { VerifiedNsisUpdater } = load("windowsUpdater", {
    "electron-updater": { NsisUpdater: class {
      downloadedUpdateHelper = { clear: async () => calls.push("clear") };
      get installerPath() { return candidate; }
      dispatchUpdateDownloaded(event) { calls.push(event.downloadedFile); }
      async doDownloadUpdate() {
        this.dispatchUpdateDownloaded({ downloadedFile: candidate });
        assert.equal(this.installerPath, null);
        return { updateFile: candidate };
      }
    } },
    "./windowsUpdateSigning": {
      readWindowsPublishers: () => ["CN=Hasht LLC"],
      verifyWindowsInstaller: async (publishers, file) => {
        assert.deepEqual(publishers, ["CN=Hasht LLC"]);
        assert.equal(file, candidate);
        if (reject) throw new Error("wrong signer");
      },
    },
  }, { process: { resourcesPath: "resources" } });
  const updater = new VerifiedNsisUpdater();
  assert.equal(updater.disableWebInstaller, true);
  await assert.rejects(updater.doDownloadUpdate(options), /wrong signer/);
  assert.equal(updater.installerPath, null);
  assert.deepEqual(calls, ["clear"]);
  reject = false;
  await updater.doDownloadUpdate(options);
  assert.equal(updater.installerPath, candidate);
  assert.deepEqual(calls, ["clear", candidate]);
});
