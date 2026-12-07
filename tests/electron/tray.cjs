// Exercise real PNG decoding, Retina representations and template metadata.
const { app, nativeImage, Tray } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');

app.whenReady().then(() => {
  const images = [];
  for (const name of ['tray-icon-macTemplate', 'tray-icon-mac-unreadTemplate']) {
    const image = nativeImage.createFromPath(path.resolve(__dirname, `../../build/${name}.png`));
    assert.equal(image.isEmpty(), false);
    assert.deepEqual(image.getSize(), { width: 20, height: 18 });
    assert.ok(image.getScaleFactors().includes(2), 'Retina representation must load');
    const bitmap = image.toBitmap({ scaleFactor: 2 });
    let opaque = 0;
    let transparent = 0;
    for (let offset = 0; offset < bitmap.length; offset += 4) {
      assert.equal(bitmap[offset] + bitmap[offset + 1] + bitmap[offset + 2], 0,
        'template artwork must be monochrome black');
      if (bitmap[offset + 3] > 128) opaque++;
      if (bitmap[offset + 3] === 0) transparent++;
    }
    assert.ok(opaque > 250, 'mark must fill the menu bar canvas');
    assert.ok(transparent > 250, 'surrounding canvas must be transparent');
    if (process.platform === 'darwin') {
      image.setTemplateImage(true);
      assert.equal(image.isTemplateImage(), true);
    }
    images.push(image);
  }
  assert.notDeepEqual(images[0].toBitmap(), images[1].toBitmap());
  if (process.platform === 'darwin') {
    const tray = new Tray(images[0]);
    tray.setImage(images[1]);
    tray.setImage(images[0]);
    tray.destroy();
  }
  console.log(`Electron ${process.versions.electron}: tray artwork and Retina representations passed`);
  app.exit(0);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
