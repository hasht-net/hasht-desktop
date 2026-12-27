const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const code = ts.transpileModule(fs.readFileSync('src/main/audioRecovery.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;

const AUDIO = 'audio.mojom.AudioService';

// Each tick() runs one scheduled check, five seconds after the last.
function load({ platform = 'linux', pulse = true, devices = 2, server = true } = {}) {
  const state = { pid: 100, pulse, devices, server, now: 1_000_000, killed: [], scheduled: null };
  const timers = {
    setTimeout: (fn, ms, ...args) => {
      if (ms === 5_000) state.scheduled = fn;
      return { fn, args };
    },
    clearTimeout: () => {},
  };
  const req = (name) => {
    if (name === 'electron') {
      return { app: { getAppMetrics: () => [
        { pid: 1, type: 'Browser' },
        ...(state.pid ? [{ pid: state.pid, serviceName: AUDIO }] : []),
      ] } };
    }
    if (name === 'node:fs') {
      return {
        readdirSync: () => ['1', '2'],
        readFileSync: (file) => (state.pulse && file.endsWith('/2/comm') ? 'threaded-ml\n' : 'electron\n'),
      };
    }
    if (name === 'node:net') {
      return { connect: () => {
        const socket = { setTimeout() {}, destroy() {}, once(event, fn) {
          if (event === (state.server ? 'connect' : 'error')) queueMicrotask(fn);
        } };
        return socket;
      } };
    }
    return require(name);
  };
  const exports = {};
  vm.runInNewContext(code, {
    exports, require: req, ...timers,
    console: { warn() {}, error: (...args) => { throw new Error(args.join(' ')); } },
    Date: { now: () => state.now },
    process: { platform, env: { XDG_RUNTIME_DIR: '/run/user/1' }, kill: (pid) => {
      state.killed.push(pid);
      state.pid = pid + 1;
    } },
  });
  const page = { executeJavaScriptInIsolatedWorld: async () => state.devices };
  exports.startAudioRecovery(() => [page]);
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      const check = state.scheduled;
      state.scheduled = null;
      state.now += 5_000;
      check();
      await new Promise(setImmediate);
    }
  };
  return { state, tick, pulseSocketPath: exports.pulseSocketPath };
}

test('a working audio process is left alone', async () => {
  const { state, tick } = load();
  await tick(5);
  assert.deepEqual(state.killed, []);
});

test('losing the sound server restarts the audio process once it is back', async () => {
  const { state, tick } = load({ devices: 0, server: false });
  await tick(3);
  assert.deepEqual(state.killed, [], 'a new process would only fall back to ALSA');
  state.server = true;
  await tick();
  assert.deepEqual(state.killed, [100]);
  state.devices = 2;
  await tick(3);
  assert.deepEqual(state.killed, [100]);
});

test('restarts back off while no devices appear', async () => {
  const { state, tick } = load({ devices: 0 });
  await tick(60);
  assert.ok(state.killed.length >= 5 && state.killed.length <= 10, `${state.killed.length} restarts in 5 minutes`);
});

test('an audio process stuck on ALSA restarts, but not one still starting', async () => {
  const { state, tick } = load({ pulse: false });
  await tick();
  assert.deepEqual(state.killed, []);
  await tick();
  assert.deepEqual(state.killed, [100]);
});

test('a system where only ALSA works is not interrupted forever', async () => {
  const { state, tick } = load({ pulse: false });
  await tick(100);
  assert.equal(state.killed.length, 3);
});

test('nothing happens without an audio process, a page answer, or Linux', async () => {
  const idle = load({ devices: 0 });
  idle.state.pid = 0;
  await idle.tick(3);
  assert.deepEqual(idle.state.killed, []);

  const unknown = load({ devices: null });
  await unknown.tick(3);
  assert.deepEqual(unknown.state.killed, []);

  assert.equal(load({ platform: 'darwin' }).state.scheduled, null);
});

test('the sound server socket follows PulseAudio settings', () => {
  const { pulseSocketPath } = load();
  assert.equal(pulseSocketPath({ XDG_RUNTIME_DIR: '/run/user/1000' }), '/run/user/1000/pulse/native');
  assert.equal(pulseSocketPath({ PULSE_RUNTIME_PATH: '/p', XDG_RUNTIME_DIR: '/r' }), '/p/native');
  assert.equal(pulseSocketPath({ PULSE_SERVER: 'unix:/tmp/pulse' }), '/tmp/pulse');
  assert.equal(pulseSocketPath({ PULSE_SERVER: '{abc}unix:/tmp/pulse tcp:host' }), '/tmp/pulse');
  assert.equal(pulseSocketPath({ PULSE_SERVER: 'tcp:host:4713', XDG_RUNTIME_DIR: '/r' }), null);
  assert.equal(pulseSocketPath({}), null);
});
