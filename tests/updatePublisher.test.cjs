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
const { SemVer } = require(require.resolve("semver", { paths: [require.resolve("electron-updater")] }));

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
  const signing = load("updateSigning", {});
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const wrong = generateKeyPairSync("ed25519").privateKey;
  const version = "1.2.3-beta.1";
  const arch = "x64";
  const asset = `Hasht-${version}-123abcd-linux-x86_64.AppImage`;
  const sha512 = createHash("sha512").update("fixture").digest("base64");
  const payload = signing.updateSigningPayload("appimage", version, arch, asset, sha512);
  const valid = sign(null, payload, privateKey);
  const url = new URL(`https://github.com/Hasht-net/hasht-desktop/releases/download/v${version}/${asset}`);
  const calls = [];
  let response;
  const publisher = load("updatePublisher", {
    "./updateSigning": signing,
    "electron": { net: { fetch: async (url) => { calls.push(url); return response; } } },
  }, { process: { arch } });
  const { VerifiedAppImageUpdater } = load("appImageUpdater", {
    "./updatePublisher": publisher,
    "electron-updater": { AppImageUpdater: class {
      currentVersion = new SemVer("1.2.3-beta.0");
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
  for (const version of ["1.2.2", "1.2.3-beta.0"]) {
    const rollback = signing.updateSigningPayload("appimage", version, arch, asset, sha512);
    response = new Response(sign(null, rollback, privateKey));
    await assert.rejects(download(sha512, version), /not newer than the installed version/);
  }
  response = new Response(null, { status: 404 });
  await assert.rejects(download(), /signature is missing/);
  assert.ok(!calls.includes("stage"));
  assert.throws(() => signing.updateSigningPayload("appimage", version, "arm64", asset, sha512), /Invalid appimage/);
});

test("release skips detached signing only with the checked-in placeholder and no secret", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hasht-update-signing-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  mkdirSync(join(cwd, "build"));
  const publicPem = join(cwd, "build/update-signing-public.pem");
  const placeholder = "Replace this file with the Ed25519 public key before publishing desktop updates.\r\n" +
    "See docs/desktop-update-signing.md.\r\n";
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" });
  const run = (platform, secret) => spawnSync(process.execPath, [
    join(__dirname, "../scripts/sign-desktop-updates.cjs"), platform,
  ], { cwd, encoding: "utf8", env: { ...process.env, APPIMAGE_SIGNING_PRIVATE_KEY: secret } });

  writeFileSync(publicPem, placeholder);
  for (const platform of ["linux", "win"]) {
    const unsigned = run(platform, "");
    assert.equal(unsigned.status, 0, unsigned.stderr);
    assert.match(unsigned.stdout, /::warning::.*skipping detached signatures/);
  }
  const missingPublic = run("linux", privatePem);
  assert.equal(missingPublic.status, 1);
  assert.match(missingPublic.stderr, /placeholder before signing/);

  writeFileSync(publicPem, publicKey.export({ format: "pem", type: "spki" }));
  const missingSecret = run("win", "");
  assert.equal(missingSecret.status, 1);
  assert.match(missingSecret.stderr, /Missing APPIMAGE_SIGNING_PRIVATE_KEY/);

  writeFileSync(publicPem, "invalid public key");
  assert.equal(run("linux", "").status, 1);
});

for (const [platform, kind] of [["linux", "appimage"], ["win", "nsis"]]) {
  test(`${kind} release signs both architecture assets only if the on-disk digests match`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "hasht-update-signing-"));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    mkdirSync(join(cwd, "build"));
    mkdirSync(join(cwd, "release"));
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    writeFileSync(join(cwd, "build/update-signing-public.pem"), publicKey.export({ format: "pem", type: "spki" }));
    const version = "1.2.3-beta.1";
    const assets = platform === "linux" ? [
      ["x64", "latest-linux.yml", `Hasht-${version}-123abcd-linux-x86_64.AppImage`],
      ["arm64", "latest-linux-arm64.yml", `Hasht-${version}-123abcd-linux-arm64.AppImage`],
    ] : [
      ["x64", "latest.yml", `Hasht-${version}-123abcd-win-x64.exe`],
      ["arm64", "latest.yml", `Hasht-${version}-123abcd-win-arm64.exe`],
      ["universal", "latest.yml", `Hasht-${version}-123abcd-win.exe`],
    ];
    const digest = createHash("sha512").update("installer fixture").digest("base64");
    for (const metadata of new Set(assets.map(([, metadata]) => metadata))) {
      const files = assets.filter(([, channel]) => channel === metadata).map(([, , url]) => ({ url, sha512: digest }));
      writeFileSync(join(cwd, "release", metadata), JSON.stringify({ version, files }));
    }
    for (const [, , url] of assets) {
      writeFileSync(join(cwd, "release", url), "installer fixture");
    }
    const run = () => spawnSync(process.execPath, [join(__dirname, "../scripts/sign-desktop-updates.cjs"), platform], {
      cwd, encoding: "utf8", env: {
        ...process.env, BUILD_VERSION: version,
        APPIMAGE_SIGNING_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }),
      },
    });
    const armInstaller = join(cwd, "release", assets[1][2]);
    writeFileSync(armInstaller, "altered");
    const rejected = run();
    assert.equal(rejected.status, 1);
    assert.ok(rejected.stderr.includes(`${kind} digest mismatch`), rejected.stderr);
    for (const [, , url] of assets) assert.ok(!existsSync(join(cwd, "release", url + ".sig")));
    writeFileSync(armInstaller, "installer fixture");
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const { updateSigningPayload } = load("updateSigning", {});
    for (const [arch, , url] of assets) {
      const signature = readFileSync(join(cwd, "release", url + ".sig"));
      assert.ok(verify(null, updateSigningPayload(kind, version, arch, url, digest), publicKey, signature));
    }
  });
}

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

test("Windows cached installers are gated before ready or install", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hasht-nsis-update-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const candidate = join(cwd, "cached.exe");
  writeFileSync(candidate, "fixture");
  const sha512 = createHash("sha512").update("fixture").digest("base64");
  const arch = "x64";
  const version = "1.2.3-beta.1";
  const asset = `Hasht-${version}-123abcd-win-${arch}.exe`;
  const url = new URL(`https://github.com/Hasht-net/hasht-desktop/releases/download/v${version}/${asset}`);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signing = load("updateSigning", {});
  const signVersion = (version, key = privateKey) =>
    sign(null, signing.updateSigningPayload("nsis", version, arch, asset, sha512), key);
  let signature = signVersion(version);
  const publisher = load("updatePublisher", {
    "./updateSigning": signing,
    "electron": { net: { fetch: async () => new Response(signature) } },
  }, { process: { arch } });
  const calls = [];
  let reject = true;
  const { VerifiedNsisUpdater } = load("windowsUpdater", {
    "./updatePublisher": publisher,
    "./updateSigning": signing,
    "electron-updater": { NsisUpdater: class {
      currentVersion = new SemVer("1.2.3-beta.0");
      downloadedUpdateHelper = { clear: async () => calls.push("clear") };
      get installerPath() { return candidate; }
      dispatchUpdateDownloaded(event) { calls.push(event.downloadedFile); }
      async executeDownload() {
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
  const updater = new VerifiedNsisUpdater(publicKey);
  const download = (version, digest = sha512) => updater.executeDownload({
    fileInfo: { url, info: { sha512: digest } },
    downloadUpdateOptions: { updateInfoAndProvider: { info: { version } } },
  });
  assert.equal(updater.disableWebInstaller, true);
  await assert.rejects(download(version), /wrong signer/);
  assert.equal(updater.installerPath, null);
  assert.deepEqual(calls, ["clear"]);
  reject = false;
  for (const version of ["1.2.2", "1.2.3-beta.0"]) {
    signature = signVersion(version);
    await assert.rejects(download(version), /not newer than the installed version/);
  }
  signature = signVersion(version, generateKeyPairSync("ed25519").privateKey);
  await assert.rejects(download(version), /not signed by the Hasht publisher/);
  signature = signVersion(version);
  await assert.rejects(download("1.2.4"), /not signed by the Hasht publisher/);
  const altered = createHash("sha512").update("altered fixture").digest("base64");
  await assert.rejects(download(version, altered), /not signed by the Hasht publisher/);
  assert.equal(updater.installerPath, null);
  assert.deepEqual(calls, ["clear"]);
  writeFileSync(candidate, "altered fixture");
  await assert.rejects(download(version), /does not match the signed update digest/);
  assert.equal(updater.installerPath, null);
  writeFileSync(candidate, "fixture");
  await download(version);
  assert.equal(updater.installerPath, candidate);
  assert.deepEqual(calls, ["clear", "clear", candidate]);
});
