import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../tesla-remote-play/mic-worklet.js", import.meta.url), "utf8");
function fixture(sampleRate = 48000) {
  let Processor;
  const messages = [];
  class AudioWorkletProcessor {
    port = { postMessage: data => messages.push(data) };
  }
  vm.runInNewContext(source, {
    AudioWorkletProcessor, sampleRate,
    registerProcessor(name, ctor) {
      assert.equal(name, "remote-play-mic");
      Processor = ctor;
    },
  });
  return { mic: new Processor(), messages };
}

test("packages mono 48 kHz input into exact 10 ms PCM and averages channels", () => {
  const { mic, messages } = fixture();
  mic.port.onmessage({ data: "ready" });
  const left = new Float32Array(240).fill(1);
  const right = new Float32Array(240).fill(0);
  mic.process([[left, right]]);
  assert.equal(messages.length, 0);
  mic.process([[left, right]]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].length, 480);
  assert.equal(messages[0][0], 16384);
});

test("drops stale audio while the previous message is outstanding", () => {
  const { mic, messages } = fixture();
  mic.port.onmessage({ data: "ready" });
  mic.process([[new Float32Array(480).fill(1)]]);
  mic.process([[new Float32Array(480 * 8).fill(0.2)]]);
  assert.equal(messages.length, 1);
  mic.port.onmessage({ data: "ready" });
  mic.process([[new Float32Array(480).fill(-1)]]);
  assert.equal(messages.length, 2);
  assert.equal(messages[1][0], -32768);
});

test("does not send unclocked audio at an unsupported rate", () => {
  const { mic, messages } = fixture(44100);
  mic.port.onmessage({ data: "ready" });
  mic.process([[new Float32Array(480).fill(1)]]);
  assert.equal(messages.length, 0);
});
