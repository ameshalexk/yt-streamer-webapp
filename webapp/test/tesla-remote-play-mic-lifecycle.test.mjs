import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const player = readFileSync(new URL("../tesla-remote-play/player.js", import.meta.url), "utf8");
const lifecycle = player.slice(player.indexOf('const micToggle ='), player.indexOf('const videoStage ='));
function fixture() {
  let permission, requested = 0, stopped = 0, closed = 0, listener;
  const badge = { hidden: true };
  const status = {};
  const states = [];
  const diagnostics = [];
  const track = {
    readyState: "live",
    stop() { stopped++; },
    addEventListener() {},
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const button = {
    hidden: true,
    addEventListener(_event, callback) { listener = callback; },
    setAttribute() {},
  };
  class Context {
    sampleRate = 48000;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    async resume() {}
    async close() { closed++; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  }
  class AudioWorkletNode {
    port = { postMessage() {}, close() {} };
    disconnect() {}
    connect() {}
  }
  const native = { micSetEnabled(n) { states.push(n); return 0; }, micStatus() { return 2; }, micWritePcm() { return 0; } };
  const realm = vm.createContext({
    $: id => ({ micToggle: button, micLive: badge, micStatus: status }[id]),
    window: { AudioContext: Context }, AudioWorkletNode, api: native, stopping: false, performance, setTimeout, clearTimeout,
    fetch: async (_url, options) => diagnostics.push(JSON.parse(options.body).event),
    navigator: { mediaDevices: { getUserMedia() {
      requested++;
      return new Promise((resolve, reject) => { permission = { resolve, reject }; });
    } } },
  });
  vm.runInContext(lifecycle, realm);
  return {
    states, diagnostics, button, badge, status, click: () => listener(),
    attach: () => vm.runInContext('micConnected = true; micCaptureRequest = capture => capture(); refreshMic()', realm),
    stop: () => vm.runInContext('stopMic()', realm),
    disconnect: () => vm.runInContext('micConnected = false; stopMic(); refreshMic()', realm),
    grant: () => permission.resolve(stream),
    deny: () => permission.reject(Object.assign(new Error("not allowed"), { name: "NotAllowedError" })),
    requested: () => requested, stopped: () => stopped, closed: () => closed,
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("never opens the microphone by default and gates it on connected capability", async () => {
  const f = fixture();
  f.click();
  assert.equal(f.requested(), 0);
  f.attach();
  assert.equal(f.button.hidden, false);
  assert.equal(f.badge.hidden, true);
  assert.equal(f.requested(), 0);
  f.click();
  assert.equal(f.requested(), 1);
  assert.equal(f.status.hidden, false);
  assert.match(f.status.textContent, /Waiting for microphone permission/);
  f.grant();
  await settle();
  assert.deepEqual(f.states, [1]);
  assert.deepEqual(f.diagnostics, ["mic_requested", "mic_enabled"]);
  assert.equal(f.status.hidden, true);
  assert.equal(f.badge.hidden, false);
  f.disconnect();
  assert.deepEqual(f.states, [1, 0]);
  assert.equal(f.stopped(), 1);
  assert.equal(f.closed(), 1);
  assert.equal(f.button.hidden, true);
  assert.equal(f.badge.hidden, true);
});

test("stops a permission grant that arrives after the user canceled", async () => {
  const f = fixture();
  f.attach();
  f.click();
  f.click();
  f.grant();
  await settle();
  assert.deepEqual(f.states, []);
  assert.equal(f.stopped(), 1);
  assert.equal(f.badge.hidden, true);
});

test("permission denial leaves the console muted and releases the context", async () => {
  const f = fixture();
  f.attach();
  f.click();
  f.deny();
  await settle();
  assert.deepEqual(f.states, []);
  assert.equal(f.badge.hidden, true);
  assert.equal(f.closed(), 1);
  assert.match(f.status.textContent, /Check browser permissions/);
  assert.equal(f.status.hidden, false);
  assert.deepEqual(f.diagnostics, ["mic_requested", "mic_permission_denied"]);
});
