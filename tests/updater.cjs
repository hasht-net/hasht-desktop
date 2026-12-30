const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const code = ts.transpileModule(fs.readFileSync('src/main/updater.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const DAY = 24 * 60 * 60 * 1000;

function load({
  platform = 'darwin', mas = false, packaged = true, version = '0.1.15-beta.4', response = 0, appImage = false,
  idle = 'idle', online = true, battery = false, audible = false, saved, trustedPublisher = true, windowsPublisher = true,
} = {}) {
  const calls = [];
  const timers = [];
  const env = { idle, online, battery, audible, now: 10 * DAY };
  const updater = new EventEmitter();
  updater.checkForUpdates = async () => calls.push('check');
  updater.downloadUpdate = async () => calls.push('download');
  updater.quitAndInstall = () => calls.push('install');
  const power = new EventEmitter();
  power.getSystemIdleState = () => env.idle;
  power.isOnBatteryPower = () => env.battery;
  const sent = [];
  const win = {
    isDestroyed: () => false,
    webContents: { isCurrentlyAudible: () => env.audible, send: (channel) => sent.push(channel) },
  };
  let data = { updater: saved ?? { lastCheckAt: 0, availableSince: null, queued: false } };
  const exported = {};
  vm.runInNewContext(code, {
    exports: exported,
    process: { platform, mas, resourcesPath: 'resources', env: appImage ? { APPIMAGE: '/app/Hasht.AppImage' } : {} },
    console: { error() {} },
    Date: { now: () => env.now },
    Math,
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
    require(name) {
      if (name === 'node:path') return path;
      if (name === 'electron') return {
        app: { isPackaged: packaged, getVersion: () => version },
        dialog: { showMessageBox: async (parent, options) => {
          if (options) {
            assert.equal(parent, win);
            assert.equal(options.defaultId, options.cancelId);
          }
          calls.push((options ?? parent).message);
          return { response };
        } },
        net: { isOnline: () => env.online },
        powerMonitor: power,
      };
      if (name === 'electron-store') return { default: class {
        get(key) { return data[key]; }
        set(key, value) { data = { ...data, [key]: value }; }
      } };
      if (name === 'electron-updater') return { autoUpdater: updater };
      if (name === './updatePublisher') return { loadUpdatePublisher: () => trustedPublisher ? {} : null };
      if (name === './appImageUpdater') return {
        VerifiedAppImageUpdater: class { constructor() { return updater; } },
      };
      if (name === './windowsUpdater') return {
        VerifiedNsisUpdater: class { constructor() { return updater; } },
      };
      if (name === './windowsUpdateSigning') return {
        readWindowsPublishers(config) {
          if (config !== path.join('resources', 'app-update.yml') || !windowsPublisher) throw Error('No Windows publisher');
          return ['CN=Hasht LLC'];
        },
      };
      if (name === './windows') return {
        setQuitting: value => calls.push(`quitting:${value}`),
        getAllServerWindows: () => [win],
        getAllServerPageWindows: () => [win],
      };
      throw Error(`Unexpected dependency ${name}`);
    },
  });
  let changes = 0;
  const init = () => exported.initAutoUpdater(() => changes++);
  return {
    ...exported, init, updater, power, calls, timers, env, sent, win,
    saved: () => data.updater,
    changes: () => changes,
    state: () => exported.getUpdateState().state,
    // The launch check is the first timer; ticks are the rest.
    launch: async () => { await timers[0].fn(); await settle(); },
    tick: async () => { await timers.at(-1).fn(); await settle(); },
  };
}
// Objects built inside the vm context have that context's prototypes.
const plain = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));

test('launch checks after a delay and never downloads on its own', async () => {
  const app = load();
  app.init();
  assert.equal(app.updater.autoDownload, false);
  assert.equal(app.updater.autoInstallOnAppQuit, true);
  assert.equal(app.updater.allowPrerelease, true);
  assert.deepEqual(app.calls, []);
  assert.equal(app.timers[0].ms, 60 * 1000);
  await app.launch();
  app.updater.emit('update-available', { version: '0.1.15-beta.5' });
  assert.deepEqual(app.calls, ['check']);
  assert.deepEqual(plain(app.getUpdateState()), { state: 'available', version: '0.1.15-beta.5' });
  assert.ok(app.sent.includes('update-state'));
});

test('idle ticks are fuzzy and between 20 and 40 minutes apart', () => {
  const app = load();
  app.init();
  const tick = app.timers[1].ms;
  assert.ok(tick >= 20 * 60 * 1000 && tick <= 40 * 60 * 1000);
});

test('a queued update downloads only once the user is away', async () => {
  const app = load({ idle: 'active' });
  app.init();
  await app.launch();
  app.updater.emit('update-available', { version: '0.1.16' });
  await app.checkForUpdatesFromMenu();
  app.updater.emit('update-available', { version: '0.1.16' });
  await settle();
  assert.equal(app.state(), 'queued');
  assert.equal(app.saved().queued, true);

  await app.tick();
  assert.equal(app.calls.includes('download'), false);

  app.env.idle = 'locked';
  await app.tick();
  assert.equal(app.calls.filter(call => call === 'download').length, 1);
  assert.equal(app.state(), 'downloading');
  app.updater.emit('update-downloaded', { version: '0.1.16' });
  assert.equal(app.state(), 'ready');
});

test('locking the screen runs the same away check immediately', async () => {
  const app = load();
  app.init();
  await app.launch();
  app.updater.emit('update-available', { version: '0.1.16' });
  await app.checkForUpdatesFromMenu();
  app.updater.emit('update-available', { version: '0.1.16' });
  await settle();
  app.power.emit('lock-screen');
  await settle();
  assert.ok(app.calls.includes('download'));
});

test('offline, battery or audible windows hold the download', async () => {
  for (const blocker of [{ online: false }, { battery: true }, { audible: true }]) {
    const app = load(blocker);
    app.init();
    await app.launch();
    app.updater.emit('update-available', { version: '0.1.16' });
    await app.checkForUpdatesFromMenu();
    app.updater.emit('update-available', { version: '0.1.16' });
    await settle();
    await app.tick();
    assert.equal(app.calls.includes('download'), false, JSON.stringify(blocker));
  }
});

test('idle ticks check the feed at most once a day', async () => {
  const app = load();
  app.init();
  await app.launch();
  await app.tick();
  assert.deepEqual(app.calls, ['check']);
  app.env.now += DAY;
  await app.tick();
  assert.deepEqual(app.calls, ['check', 'check']);
});

test('an unqueued update downloads when idle after three days', async () => {
  const app = load();
  app.init();
  await app.launch();
  app.updater.emit('update-available', { version: '0.1.16' });
  await app.tick();
  assert.equal(app.calls.includes('download'), false);
  app.env.now += 3 * DAY;
  await app.tick();
  assert.ok(app.calls.includes('download'));
});

test('the opt-in survives a relaunch', async () => {
  const app = load({ saved: { lastCheckAt: 0, availableSince: 1, queued: true } });
  app.init();
  await app.launch();
  app.updater.emit('update-available', { version: '0.1.16' });
  assert.equal(app.state(), 'queued');
});

test('being current clears a stale opt-in', async () => {
  const app = load({ saved: { lastCheckAt: 0, availableSince: 1, queued: true } });
  app.init();
  await app.launch();
  app.updater.emit('update-not-available');
  assert.deepEqual(plain(app.saved()), { lastCheckAt: 10 * DAY, availableSince: null, queued: false });
  assert.equal(app.state(), 'none');
});

test('install restarts only once an update is staged, with close handlers released', async () => {
  const app = load();
  app.init();
  app.installUpdate();
  assert.deepEqual(app.calls, []);
  app.updater.emit('update-downloaded', { version: '0.1.16' });
  app.installUpdate();
  assert.deepEqual(app.calls, ['quitting:true', 'install']);
});

test('a renderer-requested restart requires accepting native confirmation', async () => {
  for (const response of [0, 1]) {
    const app = load({ response });
    app.init();
    await app.confirmInstallUpdate(app.win);
    assert.deepEqual(app.calls, []);
    app.updater.emit('update-downloaded', { version: '0.1.16' });
    await app.confirmInstallUpdate(app.win);
    assert.deepEqual(app.calls, [
      'Hasht 0.1.16 is ready to install.',
      ...(response === 0 ? ['quitting:true', 'install'] : []),
    ]);
  }
});

test('only one restart confirmation can be open across renderer and native requests', async () => {
  const app = load({ response: 1 });
  app.init();
  app.updater.emit('update-downloaded', { version: '0.1.16' });
  await Promise.all([
    app.confirmInstallUpdate(app.win),
    app.confirmInstallUpdate(app.win),
    app.confirmInstallUpdate(),
  ]);
  assert.deepEqual(app.calls, ['Hasht 0.1.16 is ready to install.']);
});

test('Later throttles renderer restart prompts but not native menu prompts', async () => {
  const app = load({ response: 1 });
  app.init();
  app.updater.emit('update-downloaded', { version: '0.1.16' });
  const prompt = 'Hasht 0.1.16 is ready to install.';
  await app.confirmInstallUpdate(app.win);
  await app.confirmInstallUpdate(app.win);
  assert.deepEqual(app.calls, [prompt]);
  await app.confirmInstallUpdate();
  app.env.now += 59_999;
  await app.confirmInstallUpdate(app.win);
  assert.deepEqual(app.calls, [prompt, prompt]);
  app.env.now++;
  await app.confirmInstallUpdate(app.win);
  assert.deepEqual(app.calls, [prompt, prompt, prompt]);
});

test('a downloaded update never raises a dialog by itself', async () => {
  const app = load();
  app.init();
  app.updater.emit('update-downloaded', { version: '0.1.16' });
  await settle();
  assert.deepEqual(app.calls, []);
  assert.ok(app.changes() > 0);
});

test('MAS and TestFlight never check the GitHub feed', async () => {
  const app = load({ mas: true });
  app.init();
  assert.deepEqual(app.timers, []);
  await app.checkForUpdatesFromMenu();
  assert.deepEqual(app.calls, ['Updates are managed by the App Store or TestFlight.']);
});

test('stable builds on macOS and Windows reject prereleases', () => {
  for (const platform of ['darwin', 'win32']) {
    const app = load({ platform, version: '0.1.15' });
    app.init();
    assert.equal(app.updater.allowPrerelease, false);
  }
});

test('manual check offers to wait for idle and cleans up temporary listeners', async () => {
  const app = load({ idle: 'active' });
  app.init();
  const pending = app.checkForUpdatesFromMenu();
  await pending;
  app.updater.emit('update-available', { version: '0.1.16' });
  await settle();
  assert.deepEqual(app.calls, ['check', 'Hasht 0.1.16 is available.']);
  assert.equal(app.state(), 'queued');
  assert.equal(app.updater.listenerCount('update-not-available'), 1);
  assert.equal(app.updater.listenerCount('error'), 1);
});

test('manual check can download right away', async () => {
  const app = load({ idle: 'active', response: 1 });
  app.init();
  await app.checkForUpdatesFromMenu();
  app.updater.emit('update-available', { version: '0.1.16' });
  await settle();
  assert.ok(app.calls.includes('download'));
});

test('development and package-manager installs do not auto-update; AppImage does', () => {
  for (const options of [{ packaged: false }, { platform: 'linux' }]) {
    const app = load(options);
    app.init();
    assert.deepEqual(app.timers, []);
  }
  const app = load({ platform: 'linux', appImage: true });
  app.init();
  assert.equal(app.timers.length, 2);
});

test('AppImage without a trusted publisher key does not check or install updates', async () => {
  const app = load({ platform: 'linux', appImage: true, trustedPublisher: false });
  app.init();
  assert.equal(app.prereleaseUpdates(), null);
  assert.deepEqual(app.timers, []);
  await app.checkForUpdatesFromMenu();
  app.installUpdate();
  assert.deepEqual(app.calls, [
    'This AppImage cannot verify publisher signatures. Download an up-to-date AppImage from Hasht.',
  ]);
});

test('AppImage download rejected by publisher verification restores the offer', async () => {
  const app = load({ platform: 'linux', appImage: true });
  app.init();
  app.updater.downloadUpdate = async () => { throw new Error('AppImage publisher mismatch'); };
  app.updater.emit('update-available', { version: '0.1.16' });
  app.queueUpdate();
  assert.equal(app.state(), 'downloading');
  await settle();
  assert.equal(app.state(), 'available');
  app.installUpdate();
  assert.deepEqual(app.calls, []);
});

test('Windows with a detached-signature key but no Authenticode publisher does not offer updates', async () => {
  const app = load({ platform: 'win32', trustedPublisher: true, windowsPublisher: false });
  app.init();
  assert.equal(app.prereleaseUpdates(), null);
  assert.deepEqual(app.timers, []);
  await app.checkForUpdatesFromMenu();
  app.updater.emit('update-available', { version: '0.1.16' });
  app.queueUpdate();
  app.installUpdate();
  assert.equal(app.state(), 'none');
  assert.deepEqual(app.calls, [
    'This Windows build cannot verify publisher signatures. Download an up-to-date installer from Hasht.',
  ]);
});

test('Windows download rejected as a rollback restores the offer and cannot install', async () => {
  const app = load({ platform: 'win32' });
  app.init();
  app.updater.downloadUpdate = async () => { throw new Error('Signed update version is not newer'); };
  app.updater.emit('update-available', { version: '0.1.16' });
  app.queueUpdate();
  assert.equal(app.state(), 'downloading');
  await settle();
  assert.equal(app.state(), 'available');
  app.installUpdate();
  assert.deepEqual(app.calls, []);
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform}: window bar downloads immediately while active, on battery and audible`, async () => {
    const app = load({ platform, idle: 'active', battery: true, audible: true });
    app.init();
    app.queueUpdate();
    assert.deepEqual(app.calls, []);
    app.updater.emit('update-available', { version: '0.1.16' });
    app.queueUpdate();
    app.queueUpdate();
    assert.equal(app.state(), 'downloading');
    assert.deepEqual(app.calls, ['download']);
    app.updater.emit('update-downloaded', { version: '0.1.16' });
    assert.equal(app.state(), 'ready');
  });
}

test('window bar starts an already queued update and permits retry after failure', async () => {
  const app = load({ idle: 'active', saved: { lastCheckAt: 0, availableSince: 1, queued: true } });
  app.init();
  app.updater.emit('update-available', { version: '0.1.16' });
  app.updater.downloadUpdate = async () => { throw Error('network'); };
  app.queueUpdate();
  await settle();
  assert.equal(app.state(), 'queued');
  app.updater.downloadUpdate = async () => app.calls.push('download');
  app.queueUpdate();
  assert.equal(app.state(), 'downloading');
  assert.deepEqual(app.calls, ['download']);
});
