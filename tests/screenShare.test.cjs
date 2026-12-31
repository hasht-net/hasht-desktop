const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = { id: "screen:0:0", name: "Display" };

async function share({ platform = "win32", audioRequested = true, checkboxChecked = false,
  response = 0, sources = [source] } = {}) {
  let handler;
  let prompt;
  const exports = {};
  vm.runInNewContext(readFileSync(path.join(__dirname, "../dist/main/screenShare.js"), "utf8"), {
    exports, process: { platform },
    require: () => ({
      desktopCapturer: { getSources: async () => sources },
      dialog: { showMessageBox: async (options) => {
        prompt = options;
        return { response, checkboxChecked };
      } },
    }),
  });
  exports.enableScreenShare({
    setDisplayMediaRequestHandler(callback) { handler = callback; },
  });
  let streams;
  await handler({ audioRequested }, (result) => { streams = { ...result }; });
  return { prompt, streams };
}

test("Windows system audio is off by default and requires explicit consent", async () => {
  const unchecked = await share();
  assert.equal(unchecked.prompt.checkboxLabel, "Also share system audio");
  assert.equal(unchecked.prompt.checkboxChecked, false);
  assert.deepEqual(unchecked.streams, { video: source });
  assert.deepEqual((await share({ checkboxChecked: true })).streams, { video: source, audio: "loopback" });
});

test("the audio checkbox is shown only when Windows loopback audio was requested", async () => {
  for (const options of [{ audioRequested: false }, { platform: "linux" }]) {
    const { prompt, streams } = await share({ ...options, checkboxChecked: true });
    assert.equal(prompt.checkboxLabel, undefined);
    assert.equal(prompt.checkboxChecked, undefined);
    assert.deepEqual(streams, { video: source });
  }
});

test("cancelling screen sharing or finding no screens grants no streams", async () => {
  assert.deepEqual((await share({ response: 1, checkboxChecked: true })).streams, {});
  assert.deepEqual(await share({ sources: [] }), { prompt: undefined, streams: {} });
});
