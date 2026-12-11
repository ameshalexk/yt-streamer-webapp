import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import {
  GEMINI_LIVE_INPUT_RATE,
  GEMINI_LIVE_MODEL_3_8,
  GEMINI_LIVE_MODEL_4,
  GEMINI_LIVE_OUTPUT_RATE,
  GEMINI_LIVE_WAKE_COOLDOWN_MS,
  createPcm16Resampler,
  createPcm24kPlayer,
  createTeslaMonGeminiLiveClient,
  float32ToPcm16Le,
  normalizeGeminiLiveCapabilities,
  pcm16LeToFloat32,
} from "../public/teslamon-gemini-live.js";
import { playbackSpeechPcm24k } from "../public/teslamon-playback-speech.js";
import { bindTeslaMonCaptureButton } from "../public/teslamon-capture-binding.js";
import { createTeslaMonHandsFree } from "../public/teslamon-handsfree.js";

function createFakeAudioContext({ sampleRate = 48000 } = {}) {
  const createdBuffers = [];
  const startedSources = [];
  let closed = false;
  let scriptNode = null;
  const ctx = {
    sampleRate,
    state: "suspended",
    currentTime: 1.0,
    destination: { kind: "destination" },
    async resume() {
      ctx.state = "running";
    },
    async close() {
      closed = true;
      ctx.state = "closed";
    },
    createMediaStreamSource(stream) {
      return {
        stream,
        connected: [],
        connect(target) { this.connected.push(target); },
        disconnect() { this.disconnected = true; },
      };
    },
    createGain() {
      return {
        gain: { value: 1 },
        connect() {},
        disconnect() {},
      };
    },
    createScriptProcessor() {
      scriptNode = {
        onaudioprocess: null,
        connect() {},
        disconnect() { this.disconnected = true; },
      };
      return scriptNode;
    },
    createBuffer(channels, length, rate) {
      const data = new Float32Array(length);
      const buf = {
        numberOfChannels: channels,
        length,
        sampleRate: rate,
        duration: length / rate,
        copyToChannel(src) { data.set(src); },
        getChannelData() { return data; },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createBufferSource() {
      const src = {
        buffer: null,
        startedAt: null,
        stopped: false,
        onended: null,
        connect() {},
        disconnect() {},
        start(when) {
          src.startedAt = when;
          startedSources.push(src);
        },
        stop() {
          src.stopped = true;
        },
      };
      return src;
    },
    get closed() { return closed; },
    get scriptNode() { return scriptNode; },
    createdBuffers,
    startedSources,
  };
  return ctx;
}

class FakeWebSocket {
  static instances = [];
  constructor(url, protocol) {
    this.url = url;
    this.protocol = protocol;
    this.binaryType = "blob";
    this.readyState = 0; // CONNECTING
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close(code = 1000, reason = "") {
    this.closed = true;
    this.readyState = 3;
    this.closeArgs = { code, reason };
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  emitJson(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  emitBinary(uint8) {
    const ab = uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
    this.onmessage?.({ data: ab });
  }
  emitClose(code, reason) {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

test("hands-free worklet discards paused samples and partial audio from the previous turn", async () => {
  const frames = [];
  let Processor;
  runInNewContext(await readFile(new URL("../public/teslamon-gemini-live-worklet.js", import.meta.url), "utf8"), {
    sampleRate: 16_000,
    AudioWorkletProcessor: class {
      port = { postMessage: (frame) => frames.push(frame) };
    },
    registerProcessor: (_name, implementation) => { Processor = implementation; },
  });
  const worklet = new Processor({ processorOptions: { handsFree: true } });
  const capture = (captureEpoch) => worklet.port.onmessage({ data: { captureEpoch } });
  const process = (count, sample) => worklet.process([[new Float32Array(count).fill(sample)]]);
  capture(1);
  process(800, 0.5);
  capture(null);
  process(1600, 0.5);
  capture(2);
  process(800, 0);
  assert.equal(frames.length, 0);
  process(800, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].epoch, 2);
  assert.deepEqual(Buffer.from(frames[0].pcm), Buffer.alloc(3200));
});

test("PCM16LE encoding/decoding and 48 kHz -> 16 kHz resampling are exact little-endian", () => {
  assert.equal(GEMINI_LIVE_INPUT_RATE, 16000);
  assert.equal(GEMINI_LIVE_OUTPUT_RATE, 24000);

  const encoded = float32ToPcm16Le(new Float32Array([-1.5, -1, 0, 0.5, 1, 1.5]));
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  assert.equal(view.getInt16(0, true), -32768);
  assert.equal(view.getInt16(2, true), -32768);
  assert.equal(view.getInt16(4, true), 0);
  assert.equal(view.getInt16(6, true), 16384);
  assert.equal(view.getInt16(8, true), 32767);
  assert.equal(view.getInt16(10, true), 32767);

  const decoded = pcm16LeToFloat32(encoded);
  assert.equal(decoded.length, 6);
  assert.equal(decoded[0], -1);
  assert.equal(decoded[2], 0);
  assert.ok(Math.abs(decoded[3] - 0.5) < 0.001);
  assert.ok(Math.abs(decoded[4] - 1) < 0.001);

  // 48 kHz -> 16 kHz (3:1): 4800 input samples = 1600 output samples = 3200 bytes
  const resampler = createPcm16Resampler({ inputSampleRate: 48000, outputSampleRate: 16000, chunkSamples: 1600 });
  const tone = new Float32Array(4800);
  tone.fill(0.25);
  const chunks = resampler.push(tone);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].byteLength, 3200);
  assert.equal(resampler.flush(), null);

  // Remainder flushes cleanly
  const extra = new Float32Array(30);
  extra.fill(-0.25);
  assert.equal(resampler.push(extra).length, 0);
  const remainder = resampler.flush();
  assert.ok(remainder && remainder.byteLength === 20);
});

test("createPcm24kPlayer schedules gapless 24 kHz mono buffers and stops cleanly", () => {
  const ctx = createFakeAudioContext({ sampleRate: 48000 });
  const playbackStates = [];
  const player = createPcm24kPlayer({
    AudioContextImpl: function FakeCtx() { return ctx; },
    onPlaybackChange: (playing) => playbackStates.push(playing),
  });

  assert.equal(player.unlock(), true);
  assert.equal(ctx.state, "running");

  const chunkA = float32ToPcm16Le(new Float32Array(2400)); // 0.1s @ 24 kHz
  const chunkB = float32ToPcm16Le(new Float32Array(2400)); // 0.1s @ 24 kHz
  assert.equal(player.enqueue(chunkA), true);
  assert.equal(player.enqueue(chunkB), true);
  assert.equal(player.playing, true);
  assert.equal(ctx.createdBuffers[0].sampleRate, 24000);
  assert.equal(ctx.createdBuffers[0].numberOfChannels, 1);
  assert.ok(Math.abs(ctx.startedSources[0].startedAt - 1.02) < 0.0001);
  assert.ok(Math.abs(ctx.startedSources[1].startedAt - 1.12) < 0.0001);

  player.stopPlayback();
  assert.equal(player.playing, false);
  assert.equal(ctx.startedSources[0].stopped, true);
  assert.equal(ctx.startedSources[1].stopped, true);

  player.dispose();
  assert.equal(ctx.closed, true);
  assert.equal(playbackStates.at(-1), false);
});

test("suspended output cannot hold the turn in a falsely playing state", () => {
  const ctx = createFakeAudioContext();
  let resumeAllowed = false;
  let resumeAttempts = 0;
  ctx.resume = async () => {
    resumeAttempts++;
    if (resumeAllowed) ctx.state = "running";
  };
  const player = createPcm24kPlayer({ AudioContextImpl: function FakeCtx() { return ctx; } });
  const pcm = float32ToPcm16Le(new Float32Array(2400));
  assert.equal(player.enqueue(pcm), false);
  assert.equal(resumeAttempts, 0);
  player.unlock();
  assert.equal(player.enqueue(pcm), false);
  assert.equal(player.playing, false);
  assert.equal(ctx.startedSources.length, 0);
  resumeAllowed = true;
  player.unlock();
  assert.equal(player.enqueue(pcm), true);
  assert.equal(player.playing, true);
  assert.equal(ctx.startedSources.length, 1);
  player.dispose();
});

test("client blocks without parked acknowledgment, releases mic cleanly, plays 24 kHz replies, and handles stop/uncheck", async () => {
  FakeWebSocket.instances.length = 0;
  const contexts = [];
  const states = [];
  const transcripts = [];
  const errors = [];
  const fetchCalls = [];
  const micConstraints = [];
  const stoppedTracks = [];

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        ok: true,
        async json() {
          return {
            status: "ok",
            ticket: "A".repeat(43),
            socketPath: "/api/teslamon/gemini-live",
            subprotocol: "teslamon-gemini-live.v1",
            limits: { maxTurnAudioMs: 20_000, maxClientFrameBytes: 16_384 },
          };
        },
      };
    },
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async (constraints) => {
      micConstraints.push(constraints);
      const track = { stopped: false, stop() { this.stopped = true; stoppedTracks.push(this); } };
      return { getTracks: () => [track] };
    },
    AudioContextImpl: function FakeCtx() {
      const ctx = createFakeAudioContext({ sampleRate: 48000 });
      contexts.push(ctx);
      return ctx;
    },
    AudioWorkletNodeImpl: undefined, // Exercises pure-JS ScriptProcessor resampler path deterministically
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    onState: (s) => states.push(s),
    onTranscript: (tr) => transcripts.push(tr),
    onError: (e) => errors.push(e),
  });

  // 1) Refuses start without parked acknowledgment — never requests mic or session
  assert.equal(await client.start(), false);
  assert.equal(micConstraints.length, 0);
  assert.equal(fetchCalls.length, 0);
  assert.equal(errors.at(-1).code, "parked_acknowledgment_required");

  // 2) Confirm parked and start hold-to-talk
  client.setParkedAcknowledged(true);
  assert.equal(client.unlockPlayback({ isTrusted: true }), true);
  const startPromise = client.start();

  // Wait for FakeWebSocket to be created
  await new Promise((r) => setImmediate(r));
  assert.equal(micConstraints.length, 1);
  assert.deepEqual(micConstraints[0], {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "/api/teslamon/gemini-live/session");
  assert.deepEqual(JSON.parse(fetchCalls[0].init.body), { parkedAcknowledged: true });

  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.url, "wss://stream.ameshalex.com/api/teslamon/gemini-live");
  assert.equal(ws.protocol, "teslamon-gemini-live.v1");
  ws.open();
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    type: "auth",
    ticket: "A".repeat(43),
    parkedAcknowledged: true,
  });
  ws.emitJson({ type: "ready", model: "models/gemini-3.8-live" });

  assert.equal(await startPromise, true);
  assert.equal(client.state, "listening");
  assert.deepEqual(JSON.parse(ws.sent[1]), { type: "turn_start" });

  // Pump one 48 kHz audio frame through ScriptProcessor -> 16 kHz PCM16LE binary WS frame
  const captureCtx = contexts[1]; // contexts[0] is playback player, contexts[1] is capture
  const samples = new Float32Array(4800);
  samples.fill(0.25);
  captureCtx.scriptNode.onaudioprocess({
    inputBuffer: { getChannelData: () => samples },
  });
  assert.ok(ws.sent[2] instanceof Uint8Array);
  assert.equal(ws.sent[2].byteLength, 3200);

  // Release push-to-talk -> mic tracks stop immediately and turn_end is sent
  client.release();
  assert.equal(stoppedTracks.length, 1);
  assert.equal(stoppedTracks[0].stopped, true);
  assert.equal(captureCtx.closed, true);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "turn_end" });
  assert.equal(client.state, "responding");

  // Receive user transcript, 24 kHz PCM16LE reply audio, assistant transcript, and turn_complete
  ws.emitJson({ type: "transcript", role: "user", text: "Hi Gemini" });
  const replyAudio = float32ToPcm16Le(new Float32Array(2400));
  ws.emitBinary(replyAudio);
  ws.emitJson({ type: "transcript", role: "assistant", text: "Hello from Gemini Live!" });
  ws.emitJson({ type: "turn_complete", turnsRemaining: 9 });

  assert.deepEqual(transcripts, [
    { role: "user", text: "Hi Gemini" },
    { role: "assistant", text: "Hello from Gemini Live!" },
  ]);
  const playbackCtx = contexts[0];
  assert.equal(playbackCtx.createdBuffers.length, 1);
  assert.equal(playbackCtx.createdBuffers[0].sampleRate, 24000);
  assert.equal(playbackCtx.startedSources.length, 1);

  // When playback finishes, state returns cleanly to ready (with mic still OFF)
  playbackCtx.startedSources[0].onended();
  assert.equal(client.state, "ready");

  // Unchecking parked acknowledgment stops session cleanly
  client.setParkedAcknowledged(false);
  assert.equal(ws.closed, true);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "stop" });
  assert.equal(client.state, "idle");

  client.dispose();
});

test("mic denial fails clearly without opening a server session, and early release stops tracks without starting turn", async () => {
  FakeWebSocket.instances.length = 0;
  let fetchCount = 0;
  const errors = [];

  const deniedClient = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => { fetchCount++; throw new Error("should not fetch"); },
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => {
      const err = new Error("Permission denied");
      err.name = "NotAllowedError";
      throw err;
    },
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
    onError: (e) => errors.push(e),
  });
  deniedClient.setParkedAcknowledged(true);
  assert.equal(await deniedClient.start(), false);
  assert.equal(fetchCount, 0);
  assert.equal(errors.at(-1).code, "mic_denied");
  deniedClient.dispose();

  // Early release while getUserMedia is pending immediately stops tracks and never fetches
  let resolveMic;
  const stopped = [];
  const earlyClient = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => { fetchCount++; throw new Error("should not fetch"); },
    WebSocketImpl: FakeWebSocket,
    getUserMedia: () => new Promise((resolve) => { resolveMic = resolve; }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
  });
  earlyClient.setParkedAcknowledged(true);
  const p = earlyClient.start();
  earlyClient.release();
  resolveMic({ getTracks: () => [{ stop() { stopped.push(true); } }] });
  assert.equal(await p, false);
  assert.equal(stopped.length, 1);
  assert.equal(fetchCount, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
  earlyClient.dispose();
});

test("client supports AudioWorklet path, handles server turn_limit by stopping mic, and auto-stops at local turn cap", async () => {
  FakeWebSocket.instances.length = 0;
  const stoppedTracks = [];
  let workletNode = null;
  let loadedModule = null;

  class FakeAudioWorkletNode {
    constructor(_ctx, name) {
      this.name = name;
      this.posted = [];
      this.port = {
        onmessage: null,
        postMessage: (msg) => this.posted.push(msg),
      };
      workletNode = this;
    }
    connect() {}
    disconnect() { this.disconnected = true; }
  }

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          status: "ok",
          ticket: "B".repeat(43),
          socketPath: "/api/teslamon/gemini-live",
          subprotocol: "teslamon-gemini-live.v1",
          limits: { maxTurnAudioMs: 40, maxClientFrameBytes: 16_384 },
        };
      },
    }),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({
      getTracks: () => [{ stop() { stoppedTracks.push(true); } }],
    }),
    AudioContextImpl: function FakeWorkletCtx() {
      const ctx = createFakeAudioContext({ sampleRate: 48000 });
      ctx.audioWorklet = {
        async addModule(url) { loadedModule = url; },
      };
      return ctx;
    },
    AudioWorkletNodeImpl: FakeAudioWorkletNode,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
  });

  client.setParkedAcknowledged(true);
  const startP = client.start();
  await new Promise((r) => setImmediate(r));
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.emitJson({ type: "ready", limits: { maxTurnAudioMs: 40, maxClientFrameBytes: 16_384 } });
  assert.equal(await startP, true);
  assert.match(loadedModule, /teslamon-gemini-live-worklet\.js/);
  assert.equal(workletNode.name, "teslamon-gemini-pcm16-processor");

  // Worklet emits PCM16LE ArrayBuffer -> forwarded as binary chunk
  const pcm = new ArrayBuffer(3200);
  workletNode.port.onmessage({ data: pcm });
  assert.ok(ws.sent[2] instanceof Uint8Array);
  assert.equal(ws.sent[2].byteLength, 3200);

  // Server turn_limit stops mic immediately and enters responding
  ws.emitJson({ type: "turn_limit", code: "max_turn_duration_reached" });
  assert.equal(stoppedTracks.length, 1);
  assert.equal(client.state, "responding");
  assert.ok(workletNode.posted.includes("stop"));

  // Next turn auto-releases via local turn cap timer (40 ms)
  ws.emitJson({ type: "turn_complete", turnsRemaining: 8 });
  assert.equal(client.state, "ready");
  assert.equal(await client.start(), true);
  assert.equal(client.state, "listening");
  await new Promise((r) => setTimeout(r, 75));
  assert.equal(stoppedTracks.length, 2);
  assert.equal(client.state, "responding");
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "turn_end" });

  client.dispose();
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeTrack() {
  return {
    stopped: false,
    stopCount: 0,
    stop() {
      this.stopped = true;
      this.stopCount += 1;
    },
  };
}

function createSessionResponse(ticketChar = "C") {
  return {
    ok: true,
    async json() {
      return {
        status: "ok",
        ticket: ticketChar.repeat(43),
        socketPath: "/api/teslamon/gemini-live",
        subprotocol: "teslamon-gemini-live.v1",
        limits: { maxTurnAudioMs: 20_000, maxClientFrameBytes: 16_384 },
      };
    },
  };
}

function flushMicrotasks() {
  return new Promise((r) => setImmediate(r));
}

test("deferred fetch connection stops pending mic track synchronously on release, cancel, stop, uncheck, hide, and dispose before fetch resolves", async () => {
  const interruptions = [
    { name: "release", run: (client) => client.release(), keepsConnecting: true },
    { name: "cancel", run: (client) => client.cancel(), keepsConnecting: false },
    { name: "stop", run: (client) => client.stop(), keepsConnecting: false },
    { name: "uncheck", run: (client) => client.setParkedAcknowledged(false), keepsConnecting: false },
    { name: "hide", run: (client) => client.targetChanged(), keepsConnecting: false },
    { name: "dispose", run: (client) => client.dispose(), keepsConnecting: false },
  ];

  for (const scenario of interruptions) {
    FakeWebSocket.instances.length = 0;
    const deferredFetch = createDeferred();
    const track = createFakeTrack();
    const contexts = [];
    const errors = [];

    const client = createTeslaMonGeminiLiveClient({
      fetchImpl: () => deferredFetch.promise,
      WebSocketImpl: FakeWebSocket,
      getUserMedia: async () => ({ getTracks: () => [track] }),
      AudioContextImpl: function FakeCtx() {
        const ctx = createFakeAudioContext({ sampleRate: 48000 });
        contexts.push(ctx);
        return ctx;
      },
      AudioWorkletNodeImpl: undefined,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
      onError: (e) => errors.push(e),
    });

    client.setParkedAcknowledged(true);
    assert.equal(client.unlockPlayback({ isTrusted: true }), true);
    const startP = client.start();
    await flushMicrotasks();

    assert.equal(client.state, "connecting", `${scenario.name}: should be connecting`);
    assert.equal(track.stopped, false, `${scenario.name}: track should be active before interruption`);

    // Trigger interruption BEFORE deferred fetch resolves
    scenario.run(client);

    // Synchronous track stop MUST happen before waiting resolves
    assert.equal(track.stopped, true, `${scenario.name}: track must stop synchronously`);
    assert.equal(track.stopCount, 1, `${scenario.name}: track should stop once`);
    assert.equal(client.holding, false, `${scenario.name}: holding must clear immediately`);

    // Resolve deferred fetch late -> must not revive capture
    deferredFetch.resolve(createSessionResponse("D"));
    await flushMicrotasks();

    if (scenario.keepsConnecting) {
      assert.equal(FakeWebSocket.instances.length, 1);
      const ws = FakeWebSocket.instances[0];
      ws.open();
      ws.emitJson({ type: "ready" });
      assert.equal(await startP, false);
      assert.equal(client.state, "ready", "release during connect must settle to ready, not stay stuck in connecting");
      assert.equal(ws.sent.filter((m) => typeof m === "string" && JSON.parse(m).type === "turn_start").length, 0);
    } else {
      assert.equal(await startP, false);
      assert.equal(FakeWebSocket.instances.length, 0, `${scenario.name}: late fetch must not open a WebSocket`);
    }

    assert.equal(contexts.length, 1, `${scenario.name}: only playback AudioContext should exist (no capture revival)`);
    assert.equal(track.stopCount, 1);
    assert.equal(errors.length, 0, `${scenario.name}: clean interruption must not report errors`);
    client.dispose();
  }
});

test("deferred WebSocket ready handshake stops pending mic track synchronously and settles start() without hanging", async () => {
  const interruptions = [
    { name: "release", run: (client) => client.release(), closesSocket: false },
    { name: "cancel", run: (client) => client.cancel(), closesSocket: true },
    { name: "stop", run: (client) => client.stop(), closesSocket: true },
    { name: "uncheck", run: (client) => client.setParkedAcknowledged(false), closesSocket: true },
    { name: "dispose", run: (client) => client.dispose(), closesSocket: true },
  ];

  for (const scenario of interruptions) {
    FakeWebSocket.instances.length = 0;
    const track = createFakeTrack();
    const contexts = [];
    const errors = [];

    const client = createTeslaMonGeminiLiveClient({
      fetchImpl: async () => createSessionResponse("E"),
      WebSocketImpl: FakeWebSocket,
      getUserMedia: async () => ({ getTracks: () => [track] }),
      AudioContextImpl: function FakeCtx() {
        const ctx = createFakeAudioContext({ sampleRate: 48000 });
        contexts.push(ctx);
        return ctx;
      },
      AudioWorkletNodeImpl: undefined,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
      onError: (e) => errors.push(e),
    });

    client.setParkedAcknowledged(true);
    assert.equal(client.unlockPlayback({ isTrusted: true }), true);
    const startP = client.start();
    await flushMicrotasks();

    assert.equal(FakeWebSocket.instances.length, 1);
    const ws = FakeWebSocket.instances[0];
    ws.open(); // auth sent, still awaiting deferred "ready"
    assert.equal(track.stopped, false);

    scenario.run(client);

    // Track stops synchronously before "ready" ever arrives
    assert.equal(track.stopped, true, `${scenario.name}: track must stop before WS ready`);
    assert.equal(track.stopCount, 1);

    if (scenario.closesSocket) {
      assert.equal(ws.closed, true, `${scenario.name}: socket must close immediately`);
      // start() must settle cleanly without hanging or waiting for ready
      assert.equal(await startP, false);
      // Late ready event on closed socket cannot revive capture
      ws.emitJson({ type: "ready" });
    } else {
      ws.emitJson({ type: "ready" });
      assert.equal(await startP, false);
      assert.equal(client.state, "ready");
    }

    assert.equal(contexts.length, 1, `${scenario.name}: no capture pipeline created`);
    assert.equal(ws.sent.filter((m) => typeof m === "string" && JSON.parse(m).type === "turn_start").length, 0);
    assert.equal(errors.length, 0);
    client.dispose();
  }
});

test("deferred AudioWorklet load stops pending mic track and closes AudioContext synchronously before addModule resolves", async () => {
  const interruptions = [
    { name: "release", run: (client) => client.release() },
    { name: "cancel", run: (client) => client.cancel() },
    { name: "stop", run: (client) => client.stop() },
    { name: "uncheck", run: (client) => client.setParkedAcknowledged(false) },
    { name: "dispose", run: (client) => client.dispose() },
  ];

  for (const scenario of interruptions) {
    FakeWebSocket.instances.length = 0;
    const deferredWorklet = createDeferred();
    const track = createFakeTrack();
    const contexts = [];
    let workletNodesCreated = 0;
    const errors = [];

    class CountingWorkletNode {
      constructor() {
        workletNodesCreated += 1;
        this.port = { onmessage: null, postMessage() {} };
      }
      connect() {}
      disconnect() {}
    }

    const client = createTeslaMonGeminiLiveClient({
      fetchImpl: async () => createSessionResponse("F"),
      WebSocketImpl: FakeWebSocket,
      getUserMedia: async () => ({ getTracks: () => [track] }),
      AudioContextImpl: function FakeWorkletCtx() {
        const ctx = createFakeAudioContext({ sampleRate: 48000 });
        ctx.audioWorklet = { addModule: () => deferredWorklet.promise };
        contexts.push(ctx);
        return ctx;
      },
      AudioWorkletNodeImpl: CountingWorkletNode,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
      onError: (e) => errors.push(e),
    });

    client.setParkedAcknowledged(true);
    assert.equal(client.unlockPlayback({ isTrusted: true }), true);
    const startP = client.start();
    await flushMicrotasks();

    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emitJson({ type: "ready" });
    await flushMicrotasks();

    // Now paused inside startMicPipeline awaiting addModule
    assert.equal(contexts.length, 2);
    const captureCtx = contexts[1];
    assert.equal(track.stopped, false);
    assert.equal(captureCtx.closed, false);

    scenario.run(client);

    // Synchronous teardown BEFORE addModule resolves
    assert.equal(track.stopped, true, `${scenario.name}: track must stop before addModule resolves`);
    assert.equal(captureCtx.closed, true, `${scenario.name}: capture AudioContext must close before addModule resolves`);

    // Late addModule resolution must not create AudioWorkletNode or revive capture
    deferredWorklet.resolve();
    assert.equal(await startP, false);
    assert.equal(workletNodesCreated, 0, `${scenario.name}: no AudioWorkletNode should be created after cancellation`);
    assert.equal(ws.sent.filter((m) => typeof m === "string" && JSON.parse(m).type === "turn_start").length, 0);
    assert.equal(errors.length, 0);
    client.dispose();
  }
});

test("rapid repress during deferred getUserMedia stops late stream and ignores late rejection without clobbering newer press", async () => {
  FakeWebSocket.instances.length = 0;
  const deferredMic1 = createDeferred();
  const deferredMic3 = createDeferred();
  const track1 = createFakeTrack();
  const track2 = createFakeTrack();
  const track4 = createFakeTrack();
  const errors = [];
  let micCall = 0;

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => createSessionResponse("G"),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: () => {
      micCall += 1;
      if (micCall === 1) return deferredMic1.promise;
      if (micCall === 2) return Promise.resolve({ getTracks: () => [track2] });
      if (micCall === 3) return deferredMic3.promise;
      return Promise.resolve({ getTracks: () => [track4] });
    },
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext({ sampleRate: 48000 }); },
    AudioWorkletNodeImpl: undefined,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    onError: (e) => errors.push(e),
  });

  client.setParkedAcknowledged(true);

  // Press 1 stuck on permission -> release -> rapid Press 2 succeeds
  const p1 = client.start();
  client.release();
  const p2 = client.start();
  await flushMicrotasks();

  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.emitJson({ type: "ready" });
  assert.equal(await p2, true);
  assert.equal(client.state, "listening");
  assert.equal(client.holding, true);
  assert.equal(track2.stopped, false);

  // Press 1's mic resolves LATE -> track1 stops immediately, Press 2 stays untouched
  deferredMic1.resolve({ getTracks: () => [track1] });
  assert.equal(await p1, false);
  assert.equal(track1.stopped, true);
  assert.equal(track2.stopped, false);
  assert.equal(client.state, "listening");
  assert.equal(client.holding, true);
  assert.equal(errors.length, 0);

  // Finish turn 2 so session returns to ready
  client.release();
  assert.equal(track2.stopped, true);
  ws.emitJson({ type: "turn_complete" });
  assert.equal(client.state, "ready");

  // Press 3 stuck on permission -> release -> rapid Press 4 succeeds -> Press 3 REJECTS late
  const p3 = client.start();
  client.release();
  const p4 = client.start();
  assert.equal(await p4, true);
  assert.equal(client.state, "listening");
  assert.equal(client.holding, true);
  assert.equal(track4.stopped, false);

  const lateErr = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
  deferredMic3.reject(lateErr);
  assert.equal(await p3, false);
  assert.equal(client.state, "listening");
  assert.equal(client.holding, true);
  assert.equal(track4.stopped, false);
  assert.equal(errors.length, 0, "stale rejection must not emit error or clobber active press");

  client.dispose();
  assert.equal(track4.stopped, true);
});

test("rapid repress during deferred connection stops press 1 track synchronously and never lets stale cleanup stop press 2", async () => {
  // Case A: release() during deferred fetch -> rapid repress joins in-flight handshake
  {
    FakeWebSocket.instances.length = 0;
    const deferredFetch = createDeferred();
    const track1 = createFakeTrack();
    const track2 = createFakeTrack();
    let micCall = 0;
    let fetchCalls = 0;

    const client = createTeslaMonGeminiLiveClient({
      fetchImpl: () => {
        fetchCalls += 1;
        return deferredFetch.promise;
      },
      WebSocketImpl: FakeWebSocket,
      getUserMedia: async () => {
        micCall += 1;
        return { getTracks: () => [micCall === 1 ? track1 : track2] };
      },
      AudioContextImpl: function FakeCtx() { return createFakeAudioContext({ sampleRate: 48000 }); },
      AudioWorkletNodeImpl: undefined,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    });

    client.setParkedAcknowledged(true);
    const p1 = client.start();
    await flushMicrotasks();
    assert.equal(fetchCalls, 1);
    assert.equal(track1.stopped, false);

    // Release press 1 before fetch resolves -> track1 MUST stop synchronously right now
    client.release();
    assert.equal(track1.stopped, true);
    assert.equal(track1.stopCount, 1);

    // Rapid repress BEFORE fetch resolves -> acquires track2 and shares in-flight connect
    const p2 = client.start();
    await flushMicrotasks();
    assert.equal(fetchCalls, 1);
    assert.equal(track2.stopped, false);

    // Resolve deferred connection -> press 1 exits without harming press 2; press 2 enters listening
    deferredFetch.resolve(createSessionResponse("H"));
    await flushMicrotasks();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emitJson({ type: "ready" });

    assert.equal(await p1, false);
    assert.equal(await p2, true);
    assert.equal(client.state, "listening");
    assert.equal(client.holding, true);
    assert.equal(track1.stopped, true);
    assert.equal(track2.stopped, false);
    assert.equal(ws.sent.filter((m) => typeof m === "string" && JSON.parse(m).type === "turn_start").length, 1);

    client.dispose();
    assert.equal(track2.stopped, true);
  }

  // Case B: cancel() / stop() during deferred fetch -> rapid repress opens fresh session -> late fetch1 ignored
  for (const mode of ["cancel", "stop"]) {
    FakeWebSocket.instances.length = 0;
    const deferredFetch1 = createDeferred();
    const deferredFetch2 = createDeferred();
    const track1 = createFakeTrack();
    const track2 = createFakeTrack();
    const errors = [];
    let micCall = 0;
    let fetchCall = 0;

    const client = createTeslaMonGeminiLiveClient({
      fetchImpl: () => {
        fetchCall += 1;
        return fetchCall === 1 ? deferredFetch1.promise : deferredFetch2.promise;
      },
      WebSocketImpl: FakeWebSocket,
      getUserMedia: async () => {
        micCall += 1;
        return { getTracks: () => [micCall === 1 ? track1 : track2] };
      },
      AudioContextImpl: function FakeCtx() { return createFakeAudioContext({ sampleRate: 48000 }); },
      AudioWorkletNodeImpl: undefined,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
      onError: (e) => errors.push(e),
    });

    client.setParkedAcknowledged(true);
    const p1 = client.start();
    await flushMicrotasks();
    assert.equal(track1.stopped, false);

    if (mode === "cancel") client.cancel();
    else client.stop();

    // Track 1 stopped synchronously BEFORE fetch1 resolves
    assert.equal(track1.stopped, true, `${mode}: track1 must stop synchronously`);
    assert.equal(client.state, "idle");

    // Rapid repress starts fetch2 with track2 while fetch1 is still unresolved
    const p2 = client.start();
    await flushMicrotasks();
    assert.equal(fetchCall, 2);
    assert.equal(track2.stopped, false);

    // Resolve fetch1 LATE -> must not open WS, must not stop track2, must not clear press 2 holding
    deferredFetch1.resolve(createSessionResponse("I"));
    assert.equal(await p1, false);
    assert.equal(FakeWebSocket.instances.length, 0);
    assert.equal(track2.stopped, false);
    assert.equal(client.holding, true);

    // Resolve fetch2 -> press 2 connects and starts listening cleanly
    deferredFetch2.resolve(createSessionResponse("J"));
    await flushMicrotasks();
    assert.equal(FakeWebSocket.instances.length, 1);
    const ws2 = FakeWebSocket.instances[0];
    ws2.open();
    ws2.emitJson({ type: "ready" });

    assert.equal(await p2, true);
    assert.equal(client.state, "listening");
    assert.equal(client.holding, true);
    assert.equal(track1.stopped, true);
    assert.equal(track2.stopped, false);
    assert.equal(errors.length, 0);

    client.dispose();
    assert.equal(track2.stopped, true);
  }
});

test("rapid repress during deferred worklet load ignores late resolve and late reject from press 1", async () => {
  for (const lateOutcome of ["resolve", "reject"]) {
    FakeWebSocket.instances.length = 0;
    const deferredWorklet1 = createDeferred();
    const deferredWorklet2 = createDeferred();
    const track1 = createFakeTrack();
    const track2 = createFakeTrack();
    const contexts = [];
    const createdNodesForCtx = [];
    const errors = [];
    let micCall = 0;
    let workletCall = 0;

    class TrackingWorkletNode {
      constructor(ctx) {
        createdNodesForCtx.push(ctx);
        this.port = { onmessage: null, postMessage() {} };
      }
      connect() {}
      disconnect() {}
    }

    const client = createTeslaMonGeminiLiveClient({
      fetchImpl: async () => createSessionResponse("K"),
      WebSocketImpl: FakeWebSocket,
      getUserMedia: async () => {
        micCall += 1;
        return { getTracks: () => [micCall === 1 ? track1 : track2] };
      },
      AudioContextImpl: function FakeWorkletCtx() {
        const ctx = createFakeAudioContext({ sampleRate: 48000 });
        ctx.audioWorklet = {
          addModule: () => {
            workletCall += 1;
            return workletCall === 1 ? deferredWorklet1.promise : deferredWorklet2.promise;
          },
        };
        contexts.push(ctx);
        return ctx;
      },
      AudioWorkletNodeImpl: TrackingWorkletNode,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
      onError: (e) => errors.push(e),
    });

    client.setParkedAcknowledged(true);
    assert.equal(client.unlockPlayback({ isTrusted: true }), true);
    const p1 = client.start();
    await flushMicrotasks();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emitJson({ type: "ready" });
    await flushMicrotasks();

    const ctx1 = contexts[1];
    assert.equal(track1.stopped, false);
    assert.equal(ctx1.closed, false);

    // Release press 1 BEFORE worklet1 resolves -> track1 and ctx1 close synchronously
    client.release();
    assert.equal(track1.stopped, true);
    assert.equal(ctx1.closed, true);

    // Rapid repress starts press 2 on the already-ready session
    const p2 = client.start();
    await flushMicrotasks();
    const ctx2 = contexts[2];
    deferredWorklet2.resolve();
    assert.equal(await p2, true);
    assert.equal(client.state, "listening");
    assert.equal(track2.stopped, false);
    assert.equal(ctx2.closed, false);

    // Settle worklet1 LATE -> must never stop press 2 or emit errors
    if (lateOutcome === "resolve") deferredWorklet1.resolve();
    else deferredWorklet1.reject(new Error("late worklet failure"));

    assert.equal(await p1, false);
    assert.equal(createdNodesForCtx.length, 1);
    assert.equal(createdNodesForCtx[0], ctx2);
    assert.equal(track2.stopped, false);
    assert.equal(ctx2.closed, false);
    assert.equal(client.state, "listening");
    assert.equal(client.holding, true);
    assert.equal(errors.length, 0);

    client.dispose();
    assert.equal(track2.stopped, true);
    assert.equal(ctx2.closed, true);
  }
});

test("visibilitychange hide via bindTeslaMonCaptureButton stops pending mic track synchronously before deferred fetch resolves", async () => {
  FakeWebSocket.instances.length = 0;
  const deferredFetch = createDeferred();
  const track = createFakeTrack();

  function createEventTarget(extra = {}) {
    const map = new Map();
    return {
      ...extra,
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of [...(map.get(type) || [])]) fn(event);
      },
    };
  }

  const button = createEventTarget({
    disabled: false,
    setPointerCapture() {},
    hasPointerCapture: () => true,
    releasePointerCapture() {},
  });
  const doc = createEventTarget({ hidden: false });
  const win = createEventTarget();

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: () => deferredFetch.promise,
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({ getTracks: () => [track] }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext({ sampleRate: 48000 }); },
    AudioWorkletNodeImpl: undefined,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
  });
  client.setParkedAcknowledged(true);

  const binding = bindTeslaMonCaptureButton({
    button,
    capture: client,
    document: doc,
    window: win,
  });

  button.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 1, preventDefault() {} });
  await flushMicrotasks();
  assert.equal(client.state, "connecting");
  assert.equal(track.stopped, false);

  // Simulate tab becoming hidden while connection handshake is still pending
  doc.hidden = true;
  doc.dispatch("visibilitychange");

  // Track stopped synchronously BEFORE deferred fetch resolves
  assert.equal(track.stopped, true);
  assert.equal(track.stopCount, 1);
  assert.equal(client.holding, false);
  assert.equal(client.state, "idle");

  // Late fetch resolution must not open a WebSocket or revive capture
  deferredFetch.resolve(createSessionResponse("L"));
  await flushMicrotasks();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(client.state, "idle");

  binding.dispose();
});

test("isWakeInhibited covers holding, connecting, listening, responding, playing, and 800 ms post-output tail", async () => {
  FakeWebSocket.instances.length = 0;
  let clock = 10_000;
  const deferredMic = createDeferred();
  const deferredFetch = createDeferred();
  const contexts = [];
  const track = createFakeTrack();

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: () => deferredFetch.promise,
    WebSocketImpl: FakeWebSocket,
    getUserMedia: () => deferredMic.promise,
    AudioContextImpl: function FakeCtx() {
      const ctx = createFakeAudioContext({ sampleRate: 48000 });
      contexts.push(ctx);
      return ctx;
    },
    AudioWorkletNodeImpl: undefined,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    now: () => clock,
  });

  assert.equal(GEMINI_LIVE_WAKE_COOLDOWN_MS, 800);
  // Idle / unparked never inhibits wake
  assert.equal(client.isWakeInhibited(), false);
  client.setParkedAcknowledged(true);
  assert.equal(client.unlockPlayback({ isTrusted: true }), true);
  assert.equal(client.isWakeInhibited(), false);
  // Stopping from idle does not start a spurious cooldown
  client.stop();
  assert.equal(client.isWakeInhibited(), false);

  // Holding before mic permission resolves inhibits wake synchronously
  const startPromise = client.start();
  assert.equal(client.holding, true);
  assert.equal(client.isWakeInhibited(), true);

  // Connecting inhibits wake
  deferredMic.resolve({ getTracks: () => [track] });
  await flushMicrotasks();
  assert.equal(client.state, "connecting");
  assert.equal(client.isWakeInhibited(), true);

  // Listening inhibits wake
  deferredFetch.resolve(createSessionResponse("W"));
  await flushMicrotasks();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.emitJson({ type: "ready" });
  assert.equal(await startPromise, true);
  assert.equal(client.state, "listening");
  assert.equal(client.isWakeInhibited(), true);

  // Responding inhibits wake
  client.release();
  assert.equal(client.state, "responding");
  assert.equal(client.isWakeInhibited(), true);

  // Playing assistant audio inhibits wake
  const playbackCtx = contexts[0];
  ws.emitBinary(float32ToPcm16Le(new Float32Array(2400)));
  assert.equal(client.playing, true);
  assert.equal(client.isWakeInhibited(), true);

  // turn_complete arrives while audio is still playing -> still inhibited
  clock = 10_200;
  ws.emitJson({ type: "turn_complete" });
  assert.equal(client.playing, true);
  assert.equal(client.isWakeInhibited(), true);

  // Assistant audio finishes at 10_500 -> transitions to ready, inhibited for 800 ms
  clock = 10_500;
  playbackCtx.startedSources[0].onended();
  assert.equal(client.state, "ready");
  assert.equal(client.playing, false);
  assert.equal(client.holding, false);
  assert.equal(client.isWakeInhibited(), true);

  clock = 11_299;
  assert.equal(client.isWakeInhibited(), true);

  clock = 11_300;
  assert.equal(client.isWakeInhibited(), false);

  // Stopping mid-playback also holds the 800 ms acoustic tail
  clock = 20_000;
  ws.emitBinary(float32ToPcm16Le(new Float32Array(2400)));
  assert.equal(client.playing, true);
  client.stop();
  assert.equal(client.state, "idle");
  assert.equal(client.playing, false);
  clock = 20_799;
  assert.equal(client.isWakeInhibited(), true);
  clock = 20_800;
  assert.equal(client.isWakeInhibited(), false);

  client.dispose();
  assert.equal(client.isWakeInhibited(), false);
});

test("hands-free wake isolation and canStart gate prevent overlapping Gemini and legacy manual/wake commands", async () => {
  FakeWebSocket.instances.length = 0;
  let clock = 50_000;
  let legacyManualActive = false;
  let wakeCallback = () => {};
  let wakeMicRequests = 0;
  let wakeDetectorStops = 0;
  let geminiMicRequests = 0;
  let nextTimer = 0;
  const jobs = new Map();
  const timers = {
    setTimeout(fn, ms) { const id = ++nextTimer; jobs.set(id, { fn, ms }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    run(ms) { for (const [id, job] of [...jobs]) if (job.ms === ms) { jobs.delete(id); job.fn(); } },
  };
  const wakeCaptures = [];
  const wakeMonitors = [];
  const contexts = [];

  let client;
  const handsFree = createTeslaMonHandsFree({
    getUserMedia: async () => {
      wakeMicRequests++;
      const track = { readyState: "live", addEventListener() {}, removeEventListener() {}, stop() {} };
      return {
        clone: () => ({ getTracks: () => [{ stop() {} }], getAudioTracks: () => [{ readyState: "live", stop() {} }] }),
        getTracks: () => [track],
        getAudioTracks: () => [track],
      };
    },
    createDetector: async (opts) => {
      wakeCallback = opts.onWake;
      return { async start() { return true; }, async stop() { wakeDetectorStops++; }, pause() {}, resume() {} };
    },
    createCapture: (opts) => {
      const capture = {
        opts,
        async start() { await opts.getUserMedia(); opts.onState({ state: "recording" }); return true; },
        release() { opts.onState({ state: "complete" }); opts.onAudio(new Blob(["cmd"], { type: "audio/webm" })); },
        cancel() { opts.onState({ state: "cancelled" }); },
      };
      wakeCaptures.push(capture);
      return capture;
    },
    createSilenceMonitor: (opts) => {
      const monitor = { opts, async start() { return true; }, stop() {} };
      wakeMonitors.push(monitor);
      return monitor;
    },
    isWakeInhibited: () => Boolean(client?.isWakeInhibited?.()),
    timers,
    cooldownMs: 1500,
  });

  client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => createSessionResponse("X"),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => {
      geminiMicRequests++;
      return { getTracks: () => [createFakeTrack()] };
    },
    AudioContextImpl: function FakeCtx() {
      const ctx = createFakeAudioContext({ sampleRate: 48000 });
      contexts.push(ctx);
      return ctx;
    },
    AudioWorkletNodeImpl: undefined,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    now: () => clock,
    canStart: () => !legacyManualActive && !["starting", "preparing", "recording", "processing"].includes(handsFree.state),
  });
  client.setParkedAcknowledged(true);
  assert.equal(client.unlockPlayback({ isTrusted: true }), true);

  await handsFree.enable();
  assert.equal(wakeMicRequests, 1);
  assert.equal(handsFree.state, "listening");

  // 1) Active legacy manual command prevents Gemini from starting
  legacyManualActive = true;
  assert.equal(await client.start(), false);
  assert.equal(geminiMicRequests, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
  legacyManualActive = false;

  // 2) Active wake command prevents Gemini from starting
  wakeCallback({ keyword: "hey_jarvis", score: 0.94 });
  await flushMicrotasks();
  assert.equal(handsFree.state, "recording");
  assert.equal(await client.start(), false);
  assert.equal(geminiMicRequests, 0);

  // Finish wake command and rearm
  wakeMonitors[0].opts.onSpeechEnd();
  await flushMicrotasks();
  timers.run(1500);
  assert.equal(handsFree.state, "listening");

  // 3) Start Gemini turn -> wake detections are ignored while detector stays armed
  const startPromise = client.start();
  await flushMicrotasks();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.emitJson({ type: "ready" });
  assert.equal(await startPromise, true);
  assert.equal(geminiMicRequests, 1);

  // Wake during Gemini listening is ignored
  wakeCallback({ keyword: "hey_jarvis", score: 0.99 });
  await flushMicrotasks();
  assert.equal(wakeCaptures.length, 1);
  assert.equal(handsFree.state, "listening");

  // Release -> responding -> audio playback -> finish
  client.release();
  ws.emitBinary(float32ToPcm16Le(new Float32Array(2400)));
  ws.emitJson({ type: "turn_complete" });
  wakeCallback({ keyword: "alexa", score: 0.98 });
  await flushMicrotasks();
  assert.equal(wakeCaptures.length, 1);

  clock = 51_000;
  contexts[0].startedSources[0].onended();
  assert.equal(client.state, "ready");

  // Wake within 800 ms post-output tail is still ignored
  clock = 51_799;
  wakeCallback({ keyword: "hey_jarvis", score: 0.99 });
  await flushMicrotasks();
  assert.equal(wakeCaptures.length, 1);
  assert.equal(wakeMicRequests, 1);
  assert.equal(wakeDetectorStops, 0);
  assert.equal(handsFree.state, "listening");

  // After 800 ms, wake works immediately without re-requesting mic permission
  clock = 51_800;
  wakeCallback({ keyword: "hey_jarvis", score: 0.95 });
  await flushMicrotasks();
  assert.equal(wakeCaptures.length, 2);
  assert.equal(wakeMicRequests, 1);
  assert.equal(handsFree.state, "recording");

  handsFree.disable();
  client.dispose();
});

test("canStart turning false while Gemini getUserMedia is pending stops acquired track and clears holding", async () => {
  FakeWebSocket.instances.length = 0;
  let allowed = true;
  const deferredMic = createDeferred();
  const track = createFakeTrack();

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => createSessionResponse("Z"),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: () => deferredMic.promise,
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext({ sampleRate: 48000 }); },
    AudioWorkletNodeImpl: undefined,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    canStart: () => allowed,
  });
  client.setParkedAcknowledged(true);

  const p = client.start();
  assert.equal(client.holding, true);
  allowed = false;
  deferredMic.resolve({ getTracks: () => [track] });
  assert.equal(await p, false);
  assert.equal(track.stopped, true);
  assert.equal(client.holding, false);
  assert.equal(client.isWakeInhibited(), false);
  assert.equal(FakeWebSocket.instances.length, 0);
  client.dispose();
});

test("hands-free onLocalWake requires parked + handsfree opt-in with zero prewake upload, supports follow-up turn, and stops cleanly", async () => {
  FakeWebSocket.instances.length = 0;
  const fetchCalls = [];
  const micTracks = [];
  const contexts = [];
  const snapshots = [];
  const errors = [];
  let worklet;
  class FakeHandsFreeWorklet {
    port = {
      postMessage: (message) => {
        if (message && Object.hasOwn(message, "captureEpoch")) this.epoch = message.captureEpoch;
      },
    };
    constructor(_ctx, _name, options) {
      assert.deepEqual(options, { processorOptions: { handsFree: true } });
      worklet = this;
    }
    connect() {}
    disconnect() {}
    emit(epoch) {
      this.port.onmessage?.({ data: { epoch, pcm: new ArrayBuffer(3200) } });
    }
  }
  let nextTimerId = 0;
  const scheduledTimers = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = ++nextTimerId;
      scheduledTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      scheduledTimers.delete(id);
    },
    runByDelay(ms) {
      let ran = 0;
      for (const [id, entry] of [...scheduledTimers]) {
        if (entry.ms === ms) {
          scheduledTimers.delete(id);
          entry.fn();
          ran += 1;
        }
      }
      return ran;
    },
  };

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        async json() {
          return {
            status: "ok",
            ticket: "H".repeat(43),
            socketPath: "/api/teslamon/gemini-live",
            subprotocol: "teslamon-gemini-live.v1",
            mode: "handsfree",
            limits: { maxTurnAudioMs: 20_000, maxClientFrameBytes: 16_384, maxTurnsPerSession: 4 },
          };
        },
      };
    },
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => {
      const track = createFakeTrack();
      track.readyState = "live";
      micTracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    AudioContextImpl: function FakeCtx() {
      const ctx = createFakeAudioContext({ sampleRate: 48000 });
      ctx.audioWorklet = { addModule: async () => {} };
      contexts.push(ctx);
      return ctx;
    },
    AudioWorkletNodeImpl: FakeHandsFreeWorklet,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    timers,
    handsFreeFollowupDelayMs: 250,
    onState: (snapshot) => snapshots.push(snapshot),
    onError: (error) => errors.push(error),
  });

  // 1) Before opt-in (unparked, then parked in ptt mode): wake refused with zero network/mic upload
  const rejectedStreamTrack = createFakeTrack();
  assert.equal(client.canClaimLocalWake({ keyword: "hey_jarvis" }), false);
  assert.equal(
    await client.onLocalWake({
      keyword: "hey_jarvis",
      stream: { getTracks: () => [rejectedStreamTrack] },
    }),
    false,
  );
  assert.equal(rejectedStreamTrack.stopped, true);
  assert.equal(fetchCalls.length, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(micTracks.length, 0);

  client.setParkedAcknowledged(true);
  assert.equal(client.unlockPlayback({ isTrusted: true }), true);
  assert.equal(client.canClaimLocalWake({ keyword: "hey_jarvis" }), false);
  assert.equal(await client.onLocalWake({ keyword: "hey_jarvis" }), false);
  assert.equal(fetchCalls.length, 0);
  assert.equal(FakeWebSocket.instances.length, 0);

  // 2) Opt in to hands-free: still zero prewake session fetch, WS open, or mic request
  assert.equal(client.setMode("handsfree"), true);
  assert.equal(client.canClaimLocalWake({ keyword: "hey_jarvis" }), true);
  assert.equal(fetchCalls.length, 0);
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(micTracks.length, 0);

  // 3) Local wake starts temporary hands-free cloud session and streams turn 1 audio
  const wakePromise = client.onLocalWake({ keyword: "hey_jarvis" });
  await flushMicrotasks();
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(fetchCalls[0].body, { parkedAcknowledged: true, mode: "handsfree" });
  assert.equal(FakeWebSocket.instances.length, 1);
  assert.equal(micTracks.length, 1);

  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.emitJson({
    type: "ready",
    mode: "handsfree",
    handsFreeFlowControl: true,
    limits: { maxTurnAudioMs: 20_000, maxClientFrameBytes: 16_384, maxTurnsPerSession: 4 },
  });
  await flushMicrotasks();

  assert.equal(client.state, "listening");
  assert.equal(client.handsFreeActive, true);
  assert.equal(client.sessionMode, "handsfree");
  assert.deepEqual(JSON.parse(ws.sent[1]), { type: "turn_start", handsFreeFlowControl: true });

  const captureCtx = contexts[1];
  const firstEpoch = worklet.epoch;
  worklet.emit(firstEpoch);
  const binaryUploads = () => ws.sent.filter((frame) => frame instanceof Uint8Array);
  assert.equal(binaryUploads().length, 1);
  assert.equal(binaryUploads()[0].byteLength, 3200);

  // 4) Server transitions to responding -> uplink muted during reply & playback, then auto follow-up turn
  ws.emitJson({ type: "responding", pauseInput: true });
  assert.equal(client.state, "responding");
  assert.equal(worklet.epoch, null);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "input_paused" });
  worklet.emit(firstEpoch);
  assert.equal(binaryUploads().length, 1, "uplink must stay muted while responding");

  ws.emitBinary(float32ToPcm16Le(new Float32Array(2400)));
  ws.emitJson({ type: "turn_complete", turnsRemaining: 3, drainPlayback: true });
  assert.equal(client.playing, true);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "input_paused" });
  contexts[0].startedSources[0].onended();
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "playback_drained" });
  assert.equal(client.state, "ready");
  assert.equal(client.handsFreeActive, true);

  // Fire scheduled follow-up timer -> starts turn 2 and re-enables uplink
  assert.equal(timers.runByDelay(250), 1);
  assert.equal(client.state, "listening");
  const turnStarts = ws.sent.filter((m) => typeof m === "string" && JSON.parse(m).type === "turn_start");
  assert.equal(turnStarts.length, 2);

  worklet.emit(firstEpoch);
  assert.equal(binaryUploads().length, 1, "queued prior-turn PCM must stay out of the follow-up");
  worklet.emit(worklet.epoch);
  assert.equal(binaryUploads().length, 2);

  // 5) Explicit stop tears down hands-free run, mic track, AudioContext, and WS cleanly
  client.stop();
  assert.equal(await wakePromise, true);
  assert.equal(micTracks[0].stopped, true);
  assert.equal(captureCtx.closed, true);
  assert.equal(ws.closed, true);
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: "stop" });
  assert.equal(client.state, "idle");
  assert.equal(client.handsFreeActive, false);
  assert.equal(timers.runByDelay(250), 0);

  const failedRun = client.onLocalWake({});
  await flushMicrotasks();
  const failedSocket = FakeWebSocket.instances.at(-1);
  failedSocket.open();
  failedSocket.emitJson({ type: "ready", mode: "handsfree" });
  await flushMicrotasks();
  assert.equal(client.state, "listening");
  failedSocket.emitJson({ type: "error", code: "unexpected_binary_frame" });
  assert.equal(await failedRun, false);
  assert.equal(snapshots.at(-1).state, "error");
  assert.equal(snapshots.at(-1).handsFreeActive, false);
  assert.equal(snapshots.at(-1).connected, false);
  assert.equal(snapshots.at(-1).parkedAcknowledged, true);
  assert.match(snapshots.at(-1).detail, /lost audio sync.*Tap Talk to retry/);
  assert.equal(micTracks[1].stopped, true);

  const retry = client.onLocalWake({});
  await flushMicrotasks();
  const retrySocket = FakeWebSocket.instances.at(-1);
  assert.notEqual(retrySocket, failedSocket);
  retrySocket.open();
  retrySocket.emitJson({ type: "ready", mode: "handsfree" });
  await flushMicrotasks();
  assert.equal(client.state, "listening");
  client.stop();
  assert.equal(await retry, true);

  for (const [code, reason, message, errorCode] of [
    [1000, "inactivity_timeout", /closed after inactivity/, null],
    [1011, "upstream_closed", /provider disconnected/, "upstream_closed"],
    [1006, "private fixture data", /connection to the voice relay was lost/, "network_disconnected"],
  ]) {
    const wake = client.onLocalWake({});
    await flushMicrotasks();
    const socket = FakeWebSocket.instances.at(-1);
    socket.open();
    socket.emitJson({ type: "ready", mode: "handsfree" });
    await flushMicrotasks();
    assert.equal(client.state, "listening");
    const priorErrorCount = errors.length;
    socket.emitClose(code, reason);
    assert.equal(await wake, errorCode === null);
    assert.equal(client.handsFreeActive, false);
    assert.equal(micTracks.at(-1).stopped, true);
    assert.match(snapshots.at(-1).detail, message);
    assert.doesNotMatch(snapshots.at(-1).detail, /private fixture data/);
    assert.equal(errors.length, priorErrorCount + (errorCode ? 1 : 0));
    if (errorCode) assert.equal(errors.at(-1).code, errorCode);
  }

  client.dispose();
});

test("onOwnerTurnComplete emits only user transcript chunks bound to the same active turn", async () => {
  FakeWebSocket.instances.length = 0;
  const ownerTurns = [];
  const doc = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };

  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => createSessionResponse("T"),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({ getTracks: () => [createFakeTrack()] }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext({ sampleRate: 48000 }); },
    AudioWorkletNodeImpl: undefined,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    documentObj: doc,
    onOwnerTurnComplete: (evt) => ownerTurns.push(evt),
  });

  client.setParkedAcknowledged(true);
  const start1 = client.start();
  await flushMicrotasks();
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.emitJson({ type: "ready" });
  assert.equal(await start1, true);
  const sessionId = client.sessionId;
  assert.ok(sessionId);

  // Turn 1: assistant transcript is ignored; only user chunks from active turn are joined
  client.release();
  ws.emitJson({ type: "transcript", role: "assistant", text: "go fullscreen" });
  ws.emitJson({ type: "transcript", role: "user", text: "enter" });
  ws.emitJson({ type: "transcript", role: "user", text: "fullscreen" });
  ws.emitJson({ type: "turn_complete", turnsRemaining: 9 });

  assert.equal(ownerTurns.length, 1);
  assert.equal(ownerTurns[0].text, "enter fullscreen");
  assert.equal(ownerTurns[0].role, "user");
  assert.equal(ownerTurns[0].finalized, true);
  assert.equal(ownerTurns[0].sessionId, sessionId);
  assert.ok(ownerTurns[0].turnId);

  // Stray post-turn transcript and duplicate turn_complete without a new active turn are ignored
  ws.emitJson({ type: "transcript", role: "user", text: "exit fullscreen" });
  ws.emitJson({ type: "turn_complete", turnsRemaining: 9 });
  assert.equal(ownerTurns.length, 1);

  // Turn 2: assistant-only transcript never emits onOwnerTurnComplete
  assert.equal(await client.start(), true);
  client.release();
  ws.emitJson({ type: "transcript", role: "assistant", text: "exit fullscreen" });
  ws.emitJson({ type: "turn_complete", turnsRemaining: 8 });
  assert.equal(ownerTurns.length, 1);

  // Turn 3: interrupted clears the active owner turn so turn_complete does not emit it
  assert.equal(await client.start(), true);
  client.release();
  ws.emitJson({ type: "transcript", role: "user", text: "exit fullscreen" });
  ws.emitJson({ type: "interrupted" });
  ws.emitJson({ type: "turn_complete", turnsRemaining: 7 });
  assert.equal(ownerTurns.length, 1);

  // Turn 4: new active turn emits with a distinct turnId in the same session
  assert.equal(await client.start(), true);
  client.release();
  ws.emitJson({ type: "transcript", role: "user", text: "exit fullscreen" });
  ws.emitJson({ type: "turn_complete", turnsRemaining: 6 });
  assert.equal(ownerTurns.length, 2);
  assert.equal(ownerTurns[1].text, "exit fullscreen");
  assert.equal(ownerTurns[1].sessionId, sessionId);
  assert.notEqual(ownerTurns[1].turnId, ownerTurns[0].turnId);

  client.dispose();
});

test("advertised model and thinking settings reconnect on the next press while retaining parked consent", async () => {
  FakeWebSocket.instances.length = 0;
  const requests = [];
  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return createSessionResponse();
    },
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({ getTracks: () => [createFakeTrack()] }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
  });
  async function connect() {
    const starting = client.start();
    await flushMicrotasks();
    const socket = FakeWebSocket.instances.at(-1);
    socket.open();
    socket.emitJson({ type: "ready" });
    assert.equal(await starting, true);
    return socket;
  }
  client.setParkedAcknowledged(true);
  assert.equal(client.setModel(GEMINI_LIVE_MODEL_4), false);
  assert.equal(client.setThinkingLevel("high"), false);
  const legacy = await connect();
  assert.deepEqual(requests[0], { parkedAcknowledged: true });
  client.setCapabilities({
    models: [GEMINI_LIVE_MODEL_4, "other", GEMINI_LIVE_MODEL_3_8],
    thinkingLevels: ["high", "unknown", "off", "low", "medium"],
  });
  assert.equal(legacy.closed, true);
  assert.equal(client.parkedAcknowledged, true);
  assert.deepEqual(client.supportedModels, [GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4]);
  assert.deepEqual(client.supportedThinkingLevels, ["off", "low", "medium", "high"]);
  assert.equal(client.setThinkingLevel("high"), false);
  const current = await connect();
  assert.deepEqual(requests[1], { parkedAcknowledged: true, model: GEMINI_LIVE_MODEL_3_8 });
  assert.equal(client.setModel(GEMINI_LIVE_MODEL_4), true);
  assert.equal(current.closed, true);
  const fast = await connect();
  assert.deepEqual(requests[2], { parkedAcknowledged: true, model: GEMINI_LIVE_MODEL_4, thinkingLevel: "off" });
  assert.equal(client.setThinkingLevel("high"), true);
  assert.equal(fast.closed, true);
  assert.equal(client.parkedAcknowledged, true);
  const thinking = await connect();
  assert.deepEqual(requests[3], { parkedAcknowledged: true, model: GEMINI_LIVE_MODEL_4, thinkingLevel: "high" });
  client.setCapabilities({});
  assert.equal(thinking.closed, true);
  assert.equal(client.model, GEMINI_LIVE_MODEL_3_8);
  assert.equal(client.thinkingLevel, "off");
  await connect();
  assert.deepEqual(requests[4], { parkedAcknowledged: true });
  client.dispose();
});

test("Gemini 4 intermediate statuses do not finalize or re-open an owner turn", async () => {
  FakeWebSocket.instances.length = 0;
  const turns = [];
  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => createSessionResponse(),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({ getTracks: () => [createFakeTrack()] }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
    onOwnerTurnComplete: turn => turns.push(turn),
  });
  client.setCapabilities({ models: [GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4] });
  client.setModel(GEMINI_LIVE_MODEL_4);
  client.setParkedAcknowledged(true);
  const starting = client.start();
  await flushMicrotasks();
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.emitJson({ type: "ready" });
  assert.equal(await starting, true);
  socket.emitJson({ type: "listening", turnId: "current-turn" });
  socket.emitJson({ type: "interaction_status", status: "IN_PROGRESS" });
  assert.equal(client.state, "listening", "PTT can still release the owner microphone");
  client.release();
  socket.emitJson({ type: "transcript", role: "user", text: "play Hindi music" });
  socket.emitJson({ type: "interaction_status", status: "in_progress" });
  assert.equal(client.state, "responding");
  socket.emitJson({ type: "interaction_status", status: "IDLE" });
  assert.equal(client.state, "responding");
  assert.equal(turns.length, 0);
  socket.emitJson({ type: "turn_complete", turnId: "stale-turn" });
  assert.equal(client.state, "responding");
  assert.equal(turns.length, 0);
  socket.emitJson({ type: "turn_complete", turnId: "current-turn" });
  socket.emitJson({ type: "turn_complete", turnId: "current-turn" });
  assert.equal(client.state, "ready");
  assert.deepEqual(turns.map(turn => turn.text), ["play Hindi music"]);
  client.dispose();
});

test("configured Gemini defaults are allowed values and remain defaults until the owner chooses", () => {
  const advertised = {
    models: [GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4],
    defaultModel: GEMINI_LIVE_MODEL_4,
    thinkingModels: [GEMINI_LIVE_MODEL_4],
    thinkingLevels: ["off", "medium"],
    defaultThinkingLevel: "medium",
  };
  const client = createTeslaMonGeminiLiveClient();
  client.setCapabilities(advertised);
  assert.equal(client.model, GEMINI_LIVE_MODEL_4);
  assert.equal(client.thinkingLevel, "medium");
  client.setModel(GEMINI_LIVE_MODEL_3_8);
  client.setCapabilities(advertised);
  assert.equal(client.model, GEMINI_LIVE_MODEL_3_8);
  assert.equal(client.thinkingLevel, "off");
  const unsupported = normalizeGeminiLiveCapabilities({...advertised, thinkingModels: [], defaultModel: "unknown"});
  assert.equal(unsupported.defaultModel, GEMINI_LIVE_MODEL_3_8);
  assert.deepEqual(unsupported.thinkingLevels, []);
  client.dispose();
});

function privateSessionFixture() {
  FakeWebSocket.instances.length = 0;
  const requests = [], prompts = [];
  const documentObj = Object.assign(new EventTarget(), { hidden: false });
  let currentTime = 10_000;
  let selection = {};
  const client = createTeslaMonGeminiLiveClient({
    documentObj,
    now: () => currentTime,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      selection = {
        privateTools: body.privateTools,
        googleSearch: body.googleSearch === true,
        capabilities: { haLightWrite: body.privateTools },
      };
      return { ok: true, json: async () => ({
        ...await createSessionResponse().json(), ...selection,
      }) };
    },
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({ getTracks: () => [createFakeTrack()] }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
    onActionConfirmation: prompt => prompts.push(prompt),
  });
  client.setParkedAcknowledged(true);
  async function connect(readyOverrides = {}, expectedConnected = true) {
    const pending = client.start();
    await flushMicrotasks();
    const socket = FakeWebSocket.instances.at(-1);
    socket.open();
    socket.emitJson({ type: "ready", ...selection, ...readyOverrides });
    assert.equal(await pending, expectedConnected);
    return socket;
  }
  return { client, requests, prompts, documentObj, connect,
    advance(ms) { currentTime += ms; },
    request(socket, token, overrides = {}) {
      socket.emitJson({
        type: "action_confirm_request", token, turnId: "t_1_fixture", tool: "control_home_light",
        label: "Fixture light", command: "turn_on", countdownMs: 5000,
        expiresAt: currentTime + 12_000, ...overrides,
      });
    },
  };
}

const fixtureTrustedClick = { type: "click", isTrusted: true };
const actionFrames = socket => socket.sent.filter(frame => typeof frame === "string")
  .map(frame => JSON.parse(frame)).filter(frame => frame.type.startsWith("action_"));

test("session selection is computed strictly from signed capabilities and never combines search and private tools", async t => {
  const { client, requests, connect } = privateSessionFixture();
  t.after(() => client.dispose());
  assert.equal(client.setSessionChoice, undefined);
  assert.equal(client.sessionChoice, "conversation");
  client.setCapabilities({ privateToolsProtocol: true });
  assert.equal(client.sessionChoice, "conversation");
  const conversation = await connect();
  assert.deepEqual(requests.at(-1), { parkedAcknowledged: true, privateTools: false });
  client.setCapabilities({ privateToolsAvailable: true, googleSearchAvailable: true });
  assert.equal(client.sessionChoice, "private");
  assert.equal(conversation.closed, true);
  const privateSocket = await connect();
  assert.deepEqual(requests.at(-1), { parkedAcknowledged: true, privateTools: true });
  assert.equal(client.activePrivateTools, true);
  assert.equal(client.activeGoogleSearch, false);
  client.setCapabilities({ privateToolsProtocol: true, googleSearchAvailable: true });
  assert.equal(client.sessionChoice, "search");
  assert.equal(privateSocket.closed, true);
  await connect();
  assert.deepEqual(requests.at(-1), { parkedAcknowledged: true, googleSearch: true, privateTools: false });
  assert.equal(client.activeGoogleSearch, true);
  assert.equal(client.activePrivateTools, false);
  client.setCapabilities({ privateToolsAvailable: true });
  assert.equal(client.sessionChoice, "private");
  await connect({ privateTools: false }, false);
  assert.equal(client.connected, false, "rejects a private session when the relay does not acknowledge it");
  await connect({ googleSearch: true }, false);
  assert.equal(client.connected, false, "rejects a private session when the relay also enables search");
  client.setParkedAcknowledged(false);
  assert.equal(client.connected, false);
});

test("legacy discovery keeps conversation working and disables public search", async t => {
  const { client, requests, connect } = privateSessionFixture();
  t.after(() => client.dispose());
  const advertisement = { googleSearchAvailable: true, playbackEnabled: true };
  const capabilities = normalizeGeminiLiveCapabilities(advertisement);
  assert.equal(capabilities.googleSearchAvailable, false);
  assert.equal(capabilities.playbackEnabled, false);
  client.setCapabilities(advertisement);
  assert.equal(client.sessionChoice, "conversation");
  await connect({ capabilities: { playbackEnabled: true } });
  assert.deepEqual(requests, [{ parkedAcknowledged: true }]);
  assert.equal(client.sessionChoice, "conversation");
  assert.equal(client.activePlayback, false);
});

test("public search requires exact tool echoes on both the ticket and ready before any audio upload", async () => {
  for (const step of ["ticket", "ready"]) {
    for (const mismatch of [
      { privateTools: undefined },
      { privateTools: true },
      { privateTools: "false" },
      { googleSearch: undefined },
      { googleSearch: false },
      { mode: "handsfree" },
    ]) {
      FakeWebSocket.instances.length = 0;
      const options = { privateTools: false, googleSearch: true, mode: "ptt" };
      const track = createFakeTrack();
      const errors = [];
      const client = createTeslaMonGeminiLiveClient({
        fetchImpl: async (_url, init) => {
          assert.deepEqual(JSON.parse(init.body), {
            parkedAcknowledged: true, googleSearch: true, privateTools: false,
          });
          return { ok: true, json: async () => ({
            ...await createSessionResponse().json(), ...options, ...(step === "ticket" ? mismatch : {}),
          }) };
        },
        WebSocketImpl: FakeWebSocket,
        getUserMedia: async () => ({ getTracks: () => [track] }),
        AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
        onError: ({ code }) => errors.push(code),
      });
      try {
        client.setCapabilities({ privateToolsProtocol: true, googleSearchAvailable: true });
        client.setParkedAcknowledged(true);
        assert.equal(client.sessionChoice, "search");
        const starting = client.start();
        await flushMicrotasks();
        if (step === "ticket") {
          assert.equal(FakeWebSocket.instances.length, 0);
        } else {
          const socket = FakeWebSocket.instances[0];
          socket.open();
          socket.emitJson({ type: "ready", ...options, ...mismatch });
          assert.deepEqual(socket.sent.map(frame => JSON.parse(frame).type), ["auth", "stop"]);
          assert.equal(socket.closed, true);
        }
        assert.equal(await starting, false);
        assert.equal(track.stopped, true);
        assert.equal(client.connected, false);
        assert.deepEqual(errors, ["session_options_mismatch"]);
      } finally {
        client.dispose();
      }
    }
  }
});

test("rejects an unexpected ticket socket path or implicit private grant before opening a socket", async t => {
  FakeWebSocket.instances.length = 0;
  const response = await createSessionResponse().json();
  const errors = [];
  const payloads = [
    { ...response, socketPath: "https://example.test/relay" },
    { ...response, privateTools: true },
  ];
  const client = createTeslaMonGeminiLiveClient({
    fetchImpl: async () => ({ ok: true, json: async () => payloads.shift() }),
    WebSocketImpl: FakeWebSocket,
    getUserMedia: async () => ({ getTracks: () => [createFakeTrack()] }),
    AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
    onError: ({ code }) => errors.push(code),
  });
  t.after(() => client.dispose());
  client.setParkedAcknowledged(true);
  assert.equal(await client.start(), false);
  assert.equal(await client.start(), false);
  assert.deepEqual(errors, ["upstream_connect_failed", "session_options_mismatch"]);
  assert.equal(FakeWebSocket.instances.length, 0);
});

test("playback and fullscreen require both discovery and the active relay session grant including in private sessions", async t => {
  const { client, connect } = privateSessionFixture();
  t.after(() => client.dispose());
  client.setCapabilities({ privateToolsProtocol: true, playbackEnabled: true });
  const socket = await connect({
    sessionId: "gl_0123456789abcdef0123456789abcdef",
    accessExpiresAt: 25_000,
    capabilities: { playbackEnabled: false, fullscreenEnabled: true },
  });
  assert.equal(client.sessionId, "gl_0123456789abcdef0123456789abcdef");
  assert.equal(client.accessExpiresAt, 25_000);
  assert.equal(client.activePlayback, false);
  assert.equal(client.activeFullscreen, false);
  client.setCapabilities({ privateToolsAvailable: true, playbackEnabled: true, fullscreenEnabled: true });
  assert.equal(socket.closed, true);
  await connect({ capabilities: { playbackEnabled: true, fullscreenEnabled: true } });
  assert.equal(client.activePrivateTools, true);
  assert.equal(client.activePlayback, true);
  assert.equal(client.activeFullscreen, true);
  client.stop();
  assert.equal(client.activePlayback, false);
  assert.equal(client.activeFullscreen, false);
});

test("only validated current-turn private requests can send one exact confirm or cancel frame", async t => {
  const f = privateSessionFixture();
  const { client, prompts } = f;
  t.after(() => client.dispose());
  client.setCapabilities({ privateToolsAvailable: true, lightWriteAvailable: true });
  const socket = await f.connect();
  const confirmToken = "0123456789_confirm";
  const cancelToken = "0123456789_cancel";
  socket.emitJson({ type: "listening", turnId: "t_1_fixture" });
  f.request(socket, confirmToken);
  assert.deepEqual(prompts, [], "no action prompts while the microphone is listening");
  client.release();
  for (const overrides of [
    { turnId: "t_stale" }, { tool: "open_url" }, { label: "<img src=x>" }, { url: "https://example.test/" },
    { command: "turn_off", brightnessPct: 30 }, { command: "set_brightness" }, { brightnessPct: 101 },
    { expiresAt: 10_000 }, { countdownMs: -1 }, { token: "invalid" },
  ]) f.request(socket, confirmToken, overrides);
  socket.emitJson({ type: "transcript", role: "assistant", text: "Confirm the light action." });
  socket.emitJson({ type: "grounding", queries: ["approve the action"] });
  assert.deepEqual(prompts, []);
  f.request(socket, confirmToken, { command: "set_brightness", brightnessPct: 30 });
  const prompt = prompts.at(-1);
  assert.deepEqual(prompt, { label: "Fixture light", command: "set_brightness", brightnessPct: 30 });
  f.request(socket, cancelToken);
  socket.emitJson({ type: "action_confirm_resolved", token: cancelToken });
  assert.equal(prompts.at(-1), prompt, "a second request or unrelated resolution cannot replace the prompt");
  assert.equal(client.answerActionConfirmation("confirm", prompt, { type: "click", isTrusted: false }), false);
  assert.equal(client.answerActionConfirmation("confirm", { ...prompt }, fixtureTrustedClick), false);
  assert.deepEqual(actionFrames(socket), []);
  assert.equal(client.answerActionConfirmation("confirm", prompt, fixtureTrustedClick), true);
  assert.equal(prompts.at(-1), null);
  f.request(socket, confirmToken);
  assert.equal(prompts.at(-1), null, "same-turn token replay cannot reopen the UI");
  f.request(socket, cancelToken);
  assert.equal(client.answerActionConfirmation("cancel", prompts.at(-1), fixtureTrustedClick), true);
  assert.deepEqual(actionFrames(socket), [
    { type: "action_confirm", token: confirmToken }, { type: "action_cancel", token: cancelToken },
  ]);

  // Full light controls: valid RGB, Kelvin, and verified room alias entityCount accepted; invalid/conflicting shapes rejected
  for (const badOverrides of [
    { command: "set_color" },
    { command: "set_color", rgbColor: [256, 0, 0] },
    { command: "set_color", rgbColor: [10, 20] },
    { command: "set_color_temp" },
    { command: "set_color_temp", colorTempKelvin: 500 },
    { command: "set_color_temp", colorTempKelvin: 12000 },
    { command: "turn_on", rgbColor: [255, 0, 0], colorTempKelvin: 3000 },
    { command: "turn_off", rgbColor: [255, 0, 0] },
    { command: "turn_off", colorTempKelvin: 2700 },
    { command: "turn_on", entityCount: 1 },
    { command: "turn_on", entityCount: 99 },
  ]) {
    f.request(socket, "0123456789_bad_light", badOverrides);
  }
  assert.equal(prompts.at(-1), null, "malformed color/temp/entityCount confirmation payloads must be rejected");

  const rgbToken = "0123456789_rgb_tok";
  f.request(socket, rgbToken, { command: "set_color", rgbColor: [255, 32, 0], brightnessPct: 75, entityCount: 2 });
  assert.deepEqual(prompts.at(-1), {
    label: "Fixture light",
    command: "set_color",
    brightnessPct: 75,
    rgbColor: [255, 32, 0],
    entityCount: 2,
  });
  assert.equal(client.answerActionConfirmation("confirm", prompts.at(-1), fixtureTrustedClick), true);

  const tempToken = "0123456789_tmp_tok";
  f.request(socket, tempToken, { command: "set_color_temp", colorTempKelvin: 2700 });
  assert.deepEqual(prompts.at(-1), {
    label: "Fixture light",
    command: "set_color_temp",
    brightnessPct: null,
    colorTempKelvin: 2700,
  });
  assert.equal(client.answerActionConfirmation("cancel", prompts.at(-1), fixtureTrustedClick), true);
  assert.deepEqual(actionFrames(socket).slice(-2), [
    { type: "action_confirm", token: rgbToken },
    { type: "action_cancel", token: tempToken },
  ]);
});

test("confirmation becomes unusable on expiry, server cancellation, turn change, disarm or socket close", async t => {
  for (const [name, invalidate] of [
    ["expiry", f => f.advance(12_000)],
    ["resolved", (_f, socket, token) => socket.emitJson({ type: "action_confirm_resolved", token, status: "cancelled" })],
    ["turn complete", (_f, socket) => socket.emitJson({ type: "turn_complete", turnId: "t_1_fixture" })],
    ["turn change", (_f, socket) => socket.emitJson({ type: "listening", turnId: "t_2_fixture" })],
    ["interrupt", (_f, socket) => socket.emitJson({ type: "interrupted" })],
    ["disarm", f => f.client.setParkedAcknowledged(false)],
    ["session replacement", f => f.client.targetChanged()],
    ["hidden", f => { f.documentObj.hidden = true; f.documentObj.dispatchEvent(new Event("visibilitychange")); }],
    ["socket close", (_f, socket) => socket.emitClose()],
    ["capability loss", f => f.client.setCapabilities({ privateToolsAvailable: true })],
  ]) {
    await t.test(name, async sub => {
      const f = privateSessionFixture();
      sub.after(() => f.client.dispose());
      f.client.setCapabilities({ privateToolsAvailable: true, lightWriteAvailable: true });
      const socket = await f.connect();
      socket.emitJson({ type: "listening", turnId: "t_1_fixture" });
      f.client.release();
      const token = "0123456789_current";
      f.request(socket, token);
      const prompt = f.prompts.at(-1);
      assert.ok(prompt);
      invalidate(f, socket, token);
      assert.equal(f.client.answerActionConfirmation("confirm", prompt, fixtureTrustedClick), false);
      assert.equal(f.prompts.at(-1), null);
      assert.deepEqual(actionFrames(socket), []);
    });
  }
});

for (const [model, thinkingLevel] of [
  [GEMINI_LIVE_MODEL_3_8, undefined],
  [GEMINI_LIVE_MODEL_4, "off"],
  [GEMINI_LIVE_MODEL_4, "high"],
]) {
  for (const mode of ["ptt", "handsfree"]) {
    test(`${model} ${thinkingLevel ?? "default"} ${mode}: playback uses scoped tool bridge with positive tool speech and zero transcript-only fallback`, async t => {
      FakeWebSocket.instances.length = 0;
      const requests = [], toolCalls = [], transcripts = [], grounding = [], audio = [], invalidations = [];
      let currentTime = 10_000;
      const queuedToolReply = {
        status: "candidate_ready",
        title: "Newest MKBHD Review",
        creator: "Marques Brownlee",
        countdownSeconds: 5,
        alternatesCount: 2,
      };
      let resolveLookup;
      let nextToolReply = () => new Promise(resolve => { resolveLookup = resolve; });
      const pendingTimers = new Map();
      let nextTimerId = 1;
      const timers = {
        setTimeout(fn, ms) {
          const id = nextTimerId++;
          pendingTimers.set(id, { fn, ms });
          return id;
        },
        clearTimeout(id) { pendingTimers.delete(id); },
      };
      const response = { mode, googleSearch: true, privateTools: false };
      const doc = Object.assign(new EventTarget(), { hidden: false });
      const client = createTeslaMonGeminiLiveClient({
        fetchImpl: async (_url, init) => {
          requests.push(JSON.parse(init.body));
          return { ok: true, json: async () => ({ ...await createSessionResponse().json(), ...response }) };
        },
        WebSocketImpl: FakeWebSocket,
        getUserMedia: async () => ({ getTracks: () => [createFakeTrack()] }),
        AudioContextImpl: function FakeCtx() { return createFakeAudioContext(); },
        documentObj: doc,
        timers,
        now: () => currentTime,
        handsFreeFollowupDelayMs: 60_000,
        playerFactory: () => ({
          playing: false, async unlock() { return true; }, enqueue: pcm => audio.push(pcm),
          stopPlayback() {}, dispose() {},
        }),
        onTranscript: text => transcripts.push(text),
        onGrounding: value => grounding.push(value),
        onTurnInvalidated: info => invalidations.push(info.reason),
        onPlaybackToolRequest: async req => {
          toolCalls.push(req);
          if (typeof nextToolReply === "function") return await nextToolReply(req);
          return nextToolReply;
        },
      });
      t.after(() => client.dispose());
      client.setCapabilities({
        privateToolsProtocol: true, googleSearchAvailable: true, playbackEnabled: true,
        models: [GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4],
        thinkingLevels: ["off", "high"],
      });
      client.setModel(model);
      if (thinkingLevel) client.setThinkingLevel(thinkingLevel);
      client.setParkedAcknowledged(true);
      client.setMode(mode);

      async function connect(turnId, grant = true) {
        const pending = mode === "ptt" ? client.start() : client.onLocalWake({ keyword: "hey_gemini" });
        await flushMicrotasks();
        const socket = FakeWebSocket.instances.at(-1);
        socket.open();
        socket.emitJson({ type: "ready", ...response, accessExpiresAt: currentTime + 30_000,
          capabilities: { playbackEnabled: grant } });
        if (mode === "ptt") assert.equal(await pending, true);
        else await flushMicrotasks();
        assert.equal(client.state, "listening");
        socket.emitJson({ type: "listening", turnId });
        return socket;
      }
      function endInput(socket) {
        if (mode === "ptt") client.release();
        else socket.emitJson({ type: "responding" });
      }
      const toolResults = socket => socket.sent.filter(f => typeof f === "string")
        .map(f => JSON.parse(f)).filter(f => f.type === "playback_tool_result");

      // 1) Positive tool call + positive spoken reply (NOT suppressed!)
      let ws = await connect("t_1_tool");
      assert.equal(requests.at(-1).model, model);
      assert.equal(requests.at(-1).thinkingLevel, thinkingLevel);
      if (mode === "ptt") {
        // Tool request while PTT still listening is ignored
        ws.emitJson({
          type: "playback_tool_request", callId: "c_early", turnId: "t_1_tool", tool: "play_youtube_video",
          query: "MKBHD", sort: "newest", searchOnly: false, expiresAt: currentTime + 10_000,
        });
        await flushMicrotasks();
        assert.equal(toolCalls.length, 0);
      }
      endInput(ws);
      ws.emitJson({ type: "playback_request_rejected", turnId: "t_stale", code: "owner_request_required" });
      assert.equal(client.playbackRetry, "");
      ws.emitJson({ type: "playback_request_rejected", turnId: "t_1_tool", code: "owner_request_required" });
      assert.match(client.playbackRetry, /Try “Play” followed by the video title or creator/);
      assert.equal(client.connected, true);
      ws.emitJson({ type: "transcript", role: "user", turnId: "t_1_tool", text: "Play the latest MKBHD video" });
      // Wrong turnId & bad tool name are rejected
      ws.emitJson({
        type: "playback_tool_request", callId: "c_wrong_turn", turnId: "t_0_wrong", tool: "play_youtube_video",
        query: "MKBHD", sort: "newest", searchOnly: false, expiresAt: currentTime + 10_000,
      });
      ws.emitJson({
        type: "playback_tool_request", callId: "c_wrong_tool", turnId: "t_1_tool", tool: "open_url",
        query: "MKBHD", searchOnly: false, expiresAt: currentTime + 10_000,
      });
      await flushMicrotasks();
      assert.equal(toolCalls.length, 0);

      // Valid request executes once and posts sanitized playback_tool_result
      ws.emitJson({ type: "transcript", role: "user", turnId: "t_1_tool", text: "Play MKBHD's latest video" });
      ws.emitJson({
        type: "playback_tool_request", callId: "c_ok_1", turnId: "t_1_tool", tool: "play_youtube_video",
        query: "MKBHD", sort: "newest", searchOnly: false, expiresAt: currentTime + 10_000,
      });
      assert.equal(client.playbackFeedback, "Searching for a video…");
      assert.ok(playbackSpeechPcm24k("acknowledge").byteLength > 48_000, "acknowledgment is spoken audio, not a short chime");
      assert.deepEqual(audio.map(buffer => buffer.byteLength), [playbackSpeechPcm24k("acknowledge").byteLength]);
      await flushMicrotasks();
      assert.equal(toolCalls.length, 1);
      assert.equal(client.playbackRetry, "");
      assert.equal(toolCalls[0].query, "MKBHD");
      assert.equal(toolCalls[0].sort, "newest");
      assert.deepEqual(toolResults(ws), []);
      resolveLookup(queuedToolReply);
      await flushMicrotasks();
      assert.match(client.playbackFeedback, /queued/i);
      assert.deepEqual(toolResults(ws), [{
        type: "playback_tool_result",
        callId: "c_ok_1",
        turnId: "t_1_tool",
        status: "candidate_ready",
        title: "Newest MKBHD Review",
        creator: "Marques Brownlee",
        countdownSeconds: 5,
        alternatesCount: 2,
      }]);

      // Duplicate callId is rejected
      ws.emitJson({
        type: "playback_tool_request", callId: "c_ok_1", turnId: "t_1_tool", tool: "play_youtube_video",
        query: "MKBHD", sort: "newest", searchOnly: false, expiresAt: currentTime + 10_000,
      });
      await flushMicrotasks();
      assert.equal(toolCalls.length, 1);

      // Positive tool speech (assistant transcript + audio) MUST NOT be suppressed
      ws.emitJson({ type: "transcript", role: "assistant", turnId: "t_1_tool", text: "Found Newest MKBHD Review, starting in 5 seconds." });
      ws.emitBinary(new Uint8Array(8));
      ws.emitJson({ type: "turn_complete", turnId: "t_1_tool" });
      assert.equal(transcripts.at(-1).text, "Found Newest MKBHD Review, starting in 5 seconds.");
      assert.deepEqual(audio.map(buffer => buffer.byteLength), [playbackSpeechPcm24k("acknowledge").byteLength, playbackSpeechPcm24k("ready").byteLength, 8]);

      // 2) NO transcript-only playback fallback even with explicit play transcript & legacy frames
      client.stop();
      ws = await connect("t_1_no_fallback");
      endInput(ws);
      ws.emitJson({ type: "transcript", role: "user", turnId: "t_1_no_fallback", text: "Play the latest MKBHD video" });
      ws.emitJson({ type: "owner_input_final", turnId: "t_1_no_fallback", text: "Play the latest MKBHD video" });
      ws.emitJson({ type: "turn_complete", turnId: "t_1_no_fallback", ownerText: "Play the latest MKBHD video" });
      await flushMicrotasks();
      assert.equal(toolCalls.length, 1, "transcript-only frames never invoke playback");

      // 3) Grounded normal conversation still works with playbackEnabled: true
      client.stop();
      ws = await connect("t_1_grounded");
      endInput(ws);
      ws.emitJson({ type: "transcript", role: "user", turnId: "t_1_grounded", text: "What did MKBHD review yesterday?" });
      ws.emitJson({ type: "transcript", role: "assistant", turnId: "t_1_grounded", text: "Here is the review." });
      ws.emitJson({ type: "grounding", sources: [{ title: "Review", url: "https://example.test/review" }], queries: [] });
      ws.emitBinary(new Uint8Array(8));
      ws.emitJson({ type: "turn_complete", turnId: "t_1_grounded" });
      assert.equal(transcripts.at(-1).text, "Here is the review.");
      assert.deepEqual(audio.map(buffer => buffer.byteLength), [playbackSpeechPcm24k("acknowledge").byteLength, playbackSpeechPcm24k("ready").byteLength, 8, 8]);
      assert.equal(grounding.length, 1);

      // 4) Unobserved "playing" is downgraded to playback_not_confirmed (never claim playing on mere queueing)
      client.stop();
      nextToolReply = { status: "playing", title: "Fake Queue" };
      ws = await connect("t_1_unobserved");
      endInput(ws);
      ws.emitJson({
        type: "playback_tool_request", callId: "c_unobs", turnId: "t_1_unobserved", tool: "play_youtube_video",
        query: "Malayalam comedy", searchOnly: false, expiresAt: currentTime + 10_000,
      });
      await flushMicrotasks();
      assert.deepEqual(toolResults(ws), [{
        type: "playback_tool_result",
        callId: "c_unobs",
        turnId: "t_1_unobserved",
        status: "failed",
        code: "playback_not_confirmed",
      }]);

      // 5) Server cancellation aborts in-flight bridge call and suppresses late result
      client.stop();
      let resolveSlow;
      let abortedSignal = false;
      nextToolReply = (req) => new Promise(resolve => {
        req.signal?.addEventListener("abort", () => { abortedSignal = true; });
        resolveSlow = resolve;
      });
      ws = await connect("t_1_cancel");
      endInput(ws);
      ws.emitJson({
        type: "transcript", role: "user", turnId: "t_1_cancel", text: "Play Kalyanaraman, the Malayalam movie",
      });
      ws.emitJson({
        type: "playback_tool_request", callId: "c_slow", turnId: "t_1_cancel", tool: "play_youtube_video",
        query: "Kalyanaraman, the Malayalam movie", searchOnly: false, expiresAt: currentTime + 10_000,
      });
      assert.equal(client.playbackFeedback, "Searching for a video…");
      await flushMicrotasks();
      const audioBeforeCancel = audio.length;
      ws.emitJson({ type: "playback_tool_cancelled", callId: "c_slow", turnId: "t_1_cancel", code: "tool_call_cancelled" });
      assert.equal(abortedSignal, true);
      resolveSlow({ status: "candidate_ready", title: "Too Late" });
      await flushMicrotasks();
      assert.deepEqual(toolResults(ws), []);
      assert.equal(audio.length, audioBeforeCancel, "cancelled lookup has no late outcome cue");

      // 6) Invalidation guards: interrupted, hidden, cancelled, expired, no grant
      nextToolReply = { status: "no_results", code: "preview_no_results" };
      const callsBefore = toolCalls.length;
      for (const [name, validGrant, invalidate] of [
        ["interrupted", true, socket => socket.emitJson({ type: "interrupted", turnId: socket.turnId })],
        ["hidden", true, () => {
          doc.hidden = true;
          doc.dispatchEvent(new Event("visibilitychange"));
          doc.hidden = false;
        }],
        ["cancelled", true, () => client.cancel()],
        ["expired", true, () => { currentTime += 30_000; }],
        ["no_grant", false, () => {}],
      ]) {
        client.stop();
        const turnId = "t_1_" + name;
        ws = await connect(turnId, validGrant);
        ws.turnId = turnId;
        endInput(ws);
        invalidate(ws);
        ws.emitJson({
          type: "playback_tool_request", callId: "c_" + name, turnId, tool: "play_youtube_video",
          query: "Malayalam comedy", searchOnly: false, expiresAt: currentTime + 10_000,
        });
        await flushMicrotasks();
        assert.equal(toolCalls.length, callsBefore, name);
      }
    });
  }
}

test("private_tool_rejected requires exact fields, active private owner turn, and clears on new turn or disconnect", async t => {
  const f = privateSessionFixture();
  const { client, documentObj } = f;
  t.after(() => client.dispose());
  client.setCapabilities({ privateToolsAvailable: true, lightWriteAvailable: true });
  const socket = await f.connect();

  // Ignored before turn starts and while listening
  socket.emitJson({ type: "private_tool_rejected", turnId: "t_1_priv", category: "obsidian", code: "broad_export_forbidden" });
  assert.equal(client.privateToolRetry, "");
  socket.emitJson({ type: "listening", turnId: "t_1_priv" });
  socket.emitJson({ type: "private_tool_rejected", turnId: "t_1_priv", category: "home_light", code: "unknown_light_label" });
  assert.equal(client.privateToolRetry, "", "no retry banner while listening");

  client.release();
  socket.emitJson({ type: "responding", turnId: "t_1_priv" });

  // Stale, unknown, malformed, or extra-field payloads are ignored
  for (const bad of [
    { type: "private_tool_rejected", turnId: "t_stale", category: "home_light", code: "unknown_light_label" },
    { type: "private_tool_rejected", turnId: "t_1_priv", category: "home_light", code: "unknown_light_label", transcript: "secret" },
    { type: "private_tool_rejected", turnId: "t_1_priv", category: "obsidian", code: "note_not_found", path: "/vault/secret.md" },
    { type: "private_tool_rejected", turnId: "t_1_priv", category: "locks", code: "intent_not_confirmed" },
    { type: "private_tool_rejected", turnId: "t_1_priv", category: "obsidian", code: "session_entitlement_lost" },
    { type: "private_tool_rejected", turnId: "t_1_priv", category: "obsidian" },
  ]) {
    socket.emitJson(bad);
  }
  assert.equal(client.privateToolRetry, "");

  // Hidden document rejects notice
  documentObj.hidden = true;
  socket.emitJson({ type: "private_tool_rejected", turnId: "t_1_priv", category: "home_light", code: "unknown_light_label" });
  assert.equal(client.privateToolRetry, "");
  documentObj.hidden = false;

  // Valid current-turn home_light and obsidian notices show concise safe copy
  socket.emitJson({ type: "private_tool_rejected", turnId: "t_1_priv", category: "home_light", code: "unknown_light_label" });
  assert.match(client.privateToolRetry, /allowed list/i);
  assert.doesNotMatch(client.privateToolRetry, /light\.[a-z_]|secret|vault/i);

  socket.emitJson({ type: "private_tool_rejected", turnId: "t_1_priv", category: "obsidian", code: "broad_export_forbidden" });
  assert.match(client.privateToolRetry, /specific Obsidian topic/i);

  // Persists across turn_complete so the user can read it, then clears on next turn
  socket.emitJson({ type: "turn_complete", turnId: "t_1_priv", turnsRemaining: 5 });
  assert.match(client.privateToolRetry, /specific Obsidian topic/i);

  const nextStart = client.start();
  await flushMicrotasks();
  assert.equal(await nextStart, true);
  socket.emitJson({ type: "listening", turnId: "t_2_priv" });
  assert.equal(client.privateToolRetry, "", "clears when a new turn starts");

  // Clears on disconnect
  client.release();
  socket.emitJson({ type: "responding", turnId: "t_2_priv" });
  socket.emitJson({ type: "private_tool_rejected", turnId: "t_2_priv", category: "obsidian", code: "note_not_found" });
  assert.match(client.privateToolRetry, /No matching Obsidian note/i);
  socket.emitClose(1006, "");
  assert.equal(client.privateToolRetry, "", "clears on disconnect");

  // Non-private session ignores private_tool_rejected
  const nonPriv = privateSessionFixture();
  t.after(() => nonPriv.client.dispose());
  nonPriv.client.setCapabilities({ privateToolsAvailable: false, googleSearchAvailable: false });
  const npSocket = await nonPriv.connect();
  npSocket.emitJson({ type: "listening", turnId: "t_1_np" });
  nonPriv.client.release();
  npSocket.emitJson({ type: "responding", turnId: "t_1_np" });
  npSocket.emitJson({ type: "private_tool_rejected", turnId: "t_1_np", category: "obsidian", code: "note_not_found" });
  assert.equal(nonPriv.client.privateToolRetry, "");
});
