const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const code = ts.transpileModule(fs.readFileSync('src/main/tray.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function load(platform, callbacks = {}) {
  let tray;
  const overlays = [];
  const badges = [];
  const image = (file = '') => ({
    file, template: false,
    isEmpty: () => !file,
    setTemplateImage(value) { this.template = value; },
    resize() { return this; },
  });
  const exports = {};
  vm.runInNewContext(code, {
    exports, process: { platform }, __dirname: path.resolve('dist/main'),
    require(name) {
      if (name === 'electron') return {
        Tray: class {
          constructor(image) { tray = this; this.image = image; }
          setImage(image) { this.image = image; }
          setToolTip(text) { this.tooltip = text; }
          setContextMenu(menu) { this.menu = menu; }
          on() {}
        },
        Menu: { buildFromTemplate: (items) => items },
        nativeImage: { createEmpty: image, createFromPath: image },
        app: { getVersion: () => 'test', setBadgeCount: (count) => badges.push(count) },
      };
      if (name === './serverStore') return { listServers: () => [] };
      if (name === './windows') return {
        getAllServerWindows: () => [{
          isDestroyed: () => false,
          setOverlayIcon: (icon) => overlays.push(icon),
        }],
      };
      return require(name);
    },
  });
  exports.initTray({
    openAtLogin: () => null,
    readyUpdateVersion: () => null,
    prereleaseUpdates: () => null,
    ...callbacks,
  });
  return { ...exports, tray, overlays, badges };
}

const betaItem = (tray) => tray.menu.find((entry) => entry.label === 'Include Beta Updates');

test('Include Beta Updates is hidden when the build does not update itself', () => {
  assert.equal(betaItem(load('darwin').tray), undefined);
});

test('Include Beta Updates reflects and toggles the prerelease track', () => {
  const toggles = [];
  const { tray } = load('darwin', {
    prereleaseUpdates: () => true,
    onTogglePrereleaseUpdates: (enabled) => toggles.push(enabled),
  });
  const entry = betaItem(tray);
  assert.equal(entry.type, 'checkbox');
  assert.equal(entry.checked, true);
  entry.click({ checked: false });
  assert.deepEqual(toggles, [false]);
});

test('macOS uses template images for normal, unread and cleared states', () => {
  const item = load('darwin');
  const normal = item.tray.image;
  assert.equal(path.basename(normal.file), 'tray-icon-macTemplate.png');
  assert.equal(normal.template, true);
  item.setUnreadCount('first', 2);
  const unread = item.tray.image;
  assert.equal(path.basename(unread.file), 'tray-icon-mac-unreadTemplate.png');
  assert.equal(unread.template, true);
  assert.equal(item.tray.tooltip, 'Hasht — 2 unread');
  item.setUnreadCount('second', 1);
  item.clearUnread('first');
  assert.equal(item.tray.image, unread);
  item.clearUnread('second');
  assert.equal(item.tray.image, normal);
  assert.deepEqual(item.badges, [2, 3, 1, 0]);
});

for (const platform of ['win32', 'linux']) {
  test(`${platform} retains its existing non-template icons and badges`, () => {
    const item = load(platform);
    assert.equal(path.basename(item.tray.image.file), 'tray-icon.png');
    assert.equal(item.tray.image.template, false);
    item.setUnreadCount('server', 1);
    assert.equal(path.basename(item.tray.image.file), 'tray-icon-unread.png');
    assert.equal(item.tray.image.template, false);
    item.clearUnread('server');
    assert.equal(path.basename(item.tray.image.file), 'tray-icon.png');
    assert.equal(item.overlays.length, platform === 'win32' ? 2 : 0);
    if (platform === 'win32') {
      assert.equal(path.basename(item.overlays[0].file), 'overlay-badge.png');
      assert.equal(item.overlays[1], null);
    }
  });
}

test('both macOS states ship same-size transparent standard and Retina PNGs', () => {
  for (const name of ['tray-icon-macTemplate', 'tray-icon-mac-unreadTemplate']) {
    for (const scale of [1, 2]) {
      const file = `build/${name}${scale === 2 ? '@2x' : ''}.png`;
      const png = fs.readFileSync(file);
      assert.equal(png.subarray(1, 4).toString(), 'PNG', file);
      assert.equal(png.readUInt32BE(16), 20 * scale, file);
      assert.equal(png.readUInt32BE(20), 18 * scale, file);
      assert.equal(png[25], 6, `${file} must have RGBA transparency`);
    }
  }
});
