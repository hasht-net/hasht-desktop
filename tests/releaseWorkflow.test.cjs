const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { verifyMacUpdate } = require("../scripts/verify-macos-update.cjs");
const yaml = require(require.resolve("js-yaml", { paths: [require.resolve("electron-updater")] }));
const release = yaml.load(readFileSync(path.join(__dirname, "../.github/workflows/release.yaml"), "utf8"));

function workspace(t) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "hasht-release-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test("Windows build accepts no Authenticode configuration or a complete one", (t) => {
  const cwd = workspace(t);
  writeFileSync(path.join(cwd, "npx"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const { run } = release.jobs.build.steps.find(({ name }) => name === "Build Windows NSIS installers");
  const build = (link, password, publisher) => spawnSync("bash", ["-e", "-o", "pipefail", "-c", run], {
    cwd, encoding: "utf8", env: {
      ...process.env, PATH: `${cwd}:${process.env.PATH}`, SHORT_SHA: "123abcd", COMMIT: "fixture",
      WIN_CSC_LINK: link, WIN_CSC_KEY_PASSWORD: password, WIN_PUBLISHER_NAME: publisher,
    },
  });
  const unsigned = build("", "", "");
  assert.equal(unsigned.status, 0, unsigned.stderr);
  assert.match(unsigned.stdout, /::warning::.*unsigned Windows installers/);
  assert.doesNotMatch(unsigned.stdout, /forceCodeSigning|publisherName/);
  for (const values of [["link", "", "CN=Hasht"], ["", "password", "CN=Hasht"], ["link", "password", ""]]) {
    const partial = build(...values);
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /Missing WIN_/);
    assert.equal(partial.stdout, "");
  }
  const signed = build("link", "password", "CN=Hasht LLC");
  assert.equal(signed.status, 0, signed.stderr);
  assert.ok(signed.stdout.split("\n").includes("--config.forceCodeSigning=true"));
  assert.ok(signed.stdout.split("\n").includes("--config.win.signtoolOptions.publisherName=CN=Hasht LLC"));
});

test("unsigned Windows release still checks NSIS version and architecture metadata", (t) => {
  const cwd = workspace(t);
  const dir = path.join(cwd, "release");
  mkdirSync(dir);
  const version = "1.2.3-beta.1";
  const files = ["x64", "arm64"].map((arch) => {
    const url = `Hasht-${version}-123abcd-win-${arch}.exe`;
    writeFileSync(path.join(dir, url), "fixture");
    return { url };
  });
  const manifest = path.join(dir, "latest.yml");
  const verify = (publisher, ...args) => spawnSync(process.execPath, [
    path.join(__dirname, "../scripts/verify-windows-release.cjs"), ...args,
  ], { cwd, encoding: "utf8", env: { ...process.env, BUILD_VERSION: version, WIN_PUBLISHER_NAME: publisher } });
  writeFileSync(manifest, JSON.stringify({ version, files }));
  const unsigned = verify("", "--unsigned");
  assert.equal(unsigned.status, 0, unsigned.stderr);
  assert.match(verify("CN=Hasht", "--unsigned").stderr, /Cannot skip Authenticode/);
  assert.match(verify("").stderr, /Missing WIN_PUBLISHER_NAME/);
  writeFileSync(manifest, JSON.stringify({ version, files: files.slice(0, 1) }));
  assert.match(verify("", "--unsigned").stderr, /Expected one NSIS arm64 installer/);
});

test("release uploads beta installers before manifests with or without configured signatures", (t) => {
  const cwd = workspace(t);
  writeFileSync(path.join(cwd, "gh"), `#!/bin/sh
if [ "$1" = api ]; then printf 'commit\\tfixture\\n'; else printf '%s\\n' "$*"; fi
`, { mode: 0o755 });
  const { run } = release.jobs.publish.steps.find(({ name }) => name === "Attach installers before updater metadata");
  const fixtures = {
    mac: ["Hasht-x64.zip", "latest-mac.yml"],
    win: ["Hasht-win-x64.exe", "Hasht-win-arm64.exe", "latest.yml"],
    linux: ["Hasht-linux-x86_64.AppImage", "Hasht-linux-arm64.AppImage", "latest-linux.yml", "latest-linux-arm64.yml"],
  };
  const signatures = [];
  for (const [platform, files] of Object.entries(fixtures)) {
    const dir = path.join(cwd, "installers", `installers-${platform}`);
    mkdirSync(dir, { recursive: true });
    for (const file of files) {
      writeFileSync(path.join(dir, file), "fixture");
      if (/\.(exe|AppImage)$/.test(file)) signatures.push(path.join(dir, file + ".sig"));
    }
  }
  const publish = (linux, win) => spawnSync("bash", ["-c", run], {
    cwd, encoding: "utf8", env: {
      ...process.env, PATH: `${cwd}:${process.env.PATH}`, GH_REPO: "fixture", RELEASE_TAG: "v1.2.3-beta.1",
      COMMIT: "fixture", LINUX_UPDATES_SIGNED: linux, WIN_UPDATES_SIGNED: win,
    },
  });
  const unsigned = publish("false", "false");
  assert.equal(unsigned.status, 0, unsigned.stderr);
  const [installers, metadata] = unsigned.stdout.trim().split("\n");
  assert.match(installers, /^release upload --clobber -- v1\.2\.3-beta\.1 /);
  for (const file of Object.values(fixtures).flat()) assert.ok((file.endsWith(".yml") ? metadata : installers).includes(file));
  assert.equal(publish("", "").status, 1);
  assert.equal(publish("true", "false").status, 1);
  assert.equal(publish("true", "true").status, 1);
  for (const file of signatures) writeFileSync(file, "fixture");
  const signed = publish("true", "true");
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.stdout.split("\n")[0], /\.exe\.sig/);
  assert.match(signed.stdout.split("\n")[0], /\.AppImage\.sig/);
  rmSync(signatures[0]);
  assert.equal(publish("true", "true").status, 1);
});

test("TestFlight app permission check rejects unreadable files and inaccessible directories", (t) => {
  const cwd = workspace(t);
  const app = path.join(cwd, "Hasht.app");
  const contents = path.join(app, "Contents");
  const profile = path.join(contents, "embedded.provisionprofile");
  mkdirSync(contents, { recursive: true });
  for (const directory of [app, contents]) chmodSync(directory, 0o755);
  writeFileSync(profile, "fixture");
  const script = path.resolve(__dirname, "../scripts/verify-mas-permissions.sh");
  const verify = () => spawnSync("bash", [script, app], { encoding: "utf8" });

  chmodSync(profile, 0o600);
  const badFile = verify();
  assert.equal(badFile.status, 1);
  assert.match(badFile.stderr, /embedded\.provisionprofile/);
  chmodSync(profile, 0o644);
  chmodSync(contents, 0o744);
  const badDirectory = verify();
  assert.equal(badDirectory.status, 1);
  assert.match(badDirectory.stderr, /Hasht\.app\/Contents/);
  chmodSync(contents, 0o755);
  const pass = verify();
  assert.equal(pass.status, 0, pass.stderr);
});

test("macOS signing protects the notarization key without restricting build output", (t) => {
  const cwd = workspace(t);
  writeFileSync(path.join(cwd, "npx"), `#!/bin/sh
exec node -e 'const fs = require("node:fs");
console.log((fs.statSync(process.env.APPLE_API_KEY).mode & 0o777).toString(8));
fs.writeFileSync("app.asar", "fixture");'
`, { mode: 0o755 });
  const helper = path.resolve(__dirname, "../scripts/build-signed-macos.sh");
  const result = spawnSync("bash", ["-c", 'umask 022; exec bash "$1"', "signing-test", helper], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${cwd}:${path.dirname(process.execPath)}:${process.env.PATH}`,
      RUNNER_TEMP: cwd,
      CSC_LINK: "fixture",
      CSC_KEY_PASSWORD: "fixture",
      ASC_API_KEY_P8: "fixture",
      ASC_KEY_ID: "fixture",
      ASC_ISSUER_ID: "fixture",
      BUILD_VERSION: "1.2.3",
      GITHUB_RUN_NUMBER: "1",
      GITHUB_RUN_ATTEMPT: "1",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "600");
  assert.equal(statSync(path.join(cwd, "app.asar")).mode & 0o777, 0o644);
});

test("macOS signing sets an explicit architecture suffix even for older tags", (t) => {
  const cwd = workspace(t);
  writeFileSync(path.join(cwd, "npx"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const helper = path.resolve(__dirname, "../scripts/build-signed-macos.sh");
  const result = spawnSync("bash", [helper], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${cwd}:${process.env.PATH}`,
      RUNNER_TEMP: cwd,
      CSC_LINK: "fixture",
      CSC_KEY_PASSWORD: "fixture",
      ASC_API_KEY_P8: "fixture",
      ASC_KEY_ID: "fixture",
      ASC_ISSUER_ID: "fixture",
      BUILD_VERSION: "0.1.1",
      GITHUB_RUN_NUMBER: "1",
      GITHUB_RUN_ATTEMPT: "1",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split("\n").includes("--config.mac.artifactName=${productName}-${version}-${arch}.${ext}"));
});

test("release tag must have a valid name and match a commit reachable from main", (t) => {
  const cwd = workspace(t);
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Release Test", "-c", "user.email=release-test@example.invalid", ...args,
  ], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "-qm", "reviewed", "--allow-empty");
  git("tag", "-am", "release", "v1.2.3-beta.4");
  const reviewed = git("rev-parse", "HEAD");
  git("commit", "-qm", "newer main", "--allow-empty");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("commit", "-qm", "unreviewed", "--allow-empty");
  git("tag", "v1.2.4");
  const unreviewed = git("rev-parse", "HEAD");
  const resolve = (...args) => spawnSync("bash", [
    path.resolve(__dirname, "../scripts/resolve-release-tag.sh"), ...args,
  ], { cwd, encoding: "utf8" });

  const valid = resolve("v1.2.3-beta.4", reviewed);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout.trim(), reviewed);
  assert.match(resolve("v1.2.3-beta.4", unreviewed).stderr, /no longer points/);
  assert.match(resolve("v1.2.4").stderr, /reachable from origin\/main/);
  assert.match(resolve("v1.2.3-beta..4").stderr, /Expected a release tag/);
  for (const args of [["v1.2.3-beta.4", unreviewed], ["v1.2.4"], ["v1.2.3-beta..4"], ["v9.9.9"]]) {
    assert.notEqual(resolve(...args).status, 0, args.join(" "));
  }
});

test("macOS updater metadata must cover both formats and architectures with matching hashes", async (t) => {
  const cwd = workspace(t);
  const files = ["x64.zip", "arm64.zip", "x64.dmg", "arm64.dmg"].map((suffix) => {
    const url = `Hasht-1.2.3-${suffix}`;
    writeFileSync(path.join(cwd, url), url);
    writeFileSync(path.join(cwd, `${url}.blockmap`), "map");
    return { url, size: url.length, sha512: createHash("sha512").update(url).digest("base64") };
  });
  const [first] = files;
  const metadata = { version: "1.2.3", files, path: first.url, sha512: first.sha512 };
  const writeMetadata = (info) => writeFileSync(path.join(cwd, "latest-mac.yml"), JSON.stringify(info));

  writeMetadata(metadata);
  await verifyMacUpdate(cwd, metadata.version);
  writeMetadata({ ...metadata, files: files.slice(0, -1) });
  await assert.rejects(verifyMacUpdate(cwd, metadata.version));
  writeMetadata(metadata);
  const last = files.at(-1);
  writeFileSync(path.join(cwd, last.url), "x".repeat(last.size));
  await assert.rejects(verifyMacUpdate(cwd, metadata.version), /Incorrect update digest/);
});
