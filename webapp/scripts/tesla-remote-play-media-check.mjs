// Browser fixture for the shipped WASM and player. A deterministic peer replies
// at the packet relay boundary. It never opens a socket to a PS5.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomInt, sign } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import express from "express";
import { chromium } from "playwright-core";
import { mountTeslaRemotePlay, TESLA_REMOTE_PLAY_SOCKET } from "../src/lib/tesla-remote-play.js";
import { chiakiRelayProtocol as wire } from "../src/lib/tesla-remote-play-relay.mjs";

const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const baselineRoot = process.env.TESLA_REMOTE_PLAY_FIXTURE_BASELINE_ROOT;
const benchmark = process.env.TESLA_REMOTE_PLAY_BENCHMARK === "1";
const recoveryReplay = process.env.TESLA_REMOTE_PLAY_RECOVERY === "1";
const playerPath = "/tesla-remote-play/" + (benchmark || recoveryReplay ? "?diagnostics=1" : "");
const evidenceDir = process.env.TESLA_REMOTE_PLAY_EVIDENCE_DIR
  ? path.resolve(process.env.TESLA_REMOTE_PLAY_EVIDENCE_DIR) : null;
const host = "192.168.42.23";
const audience = "remote-play-media-fixture";
const issuer = "https://fixture.cloudflareaccess.com";
const email = "owner@example.test";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const at = Math.floor(Date.now() / 1000);
const keys = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture" }] };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const claims = { iss: issuer, aud: [audience], iat: at - 20, exp: at + 600, sub: "the-fixture-owner", email };
const assertion = `${encode({ alg: "RS256", kid: "fixture" })}.${encode(claims)}`;
const token = `${assertion}.${sign("RSA-SHA256", Buffer.from(assertion), privateKey).toString("base64url")}`;
const generatedRegistration = {
  registKey: Buffer.from(randomBytes(4).toString("hex").padEnd(16, "\0")).toString("hex"),
  morning: randomBytes(16).toString("hex"),
};
const operations = [];
let powerState = "ready";
let wakeRequests = 0;
const { TYPES } = wire;

function fixturePeer({ send }) {
  return {
    async handle(buffer) {
      const request = wire.readHeader(buffer);
      if (!request) throw Error("invalid fixture packet");
      const { type, fd, id, b, length } = request;
      operations.push({ type, port: b });
      let result = type === TYPES.SEND || type === TYPES.SENDTO ? length : 0;
      let payload;
      if (type === TYPES.GETADDRINFO) {
        payload = Buffer.from(host.split(".").map(Number));
        result = payload.readUInt32LE();
      }
      if (type === TYPES.CONNECT) send(wire.encode(TYPES.PUSH_CONNECTED, 0, fd));
      if (type === TYPES.SENDTO && b === 9295 && request.payload.toString("ascii") === "SRC3\0") {
        const source = Buffer.from(host.split(".").map(Number)).readUInt32LE();
        send(wire.encode(TYPES.PUSH_DATA, 0, fd, 0, b, source, Buffer.from("RES3\0")));
      }
      if (id) send(wire.encode(TYPES.REPLY, id, fd, result, 0, 0, payload));
    },
    closeAll() {},
  };
}

function videoFixture({ size = "320x180", rate = 30, gop = 8 } = {}) {
  const ffmpeg = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}`,
    "-frames:v", "16", "-threads", "1", "-c:v", "libx264", "-profile:v", "baseline", "-preset", "ultrafast",
    "-tune", "zerolatency", "-x264-params", `aud=1:repeat-headers=1:keyint=${gop}:scenecut=0`, "-f", "h264", "-",
  ], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(ffmpeg.status, 0, "FFmpeg could not generate the H.264 fixture");
  const bytes = ffmpeg.stdout;
  const units = [];
  let start = 0;
  for (let n = 0; n < bytes.length - 4; n++) {
    if (bytes[n] === 0 && bytes[n + 1] === 0 && bytes[n + 2] === 0 && bytes[n + 3] === 1 &&
        (bytes[n + 4] & 31) === 9 && n > start) {
      units.push(bytes.subarray(start, n).toString("base64"));
      start = n;
    }
  }
  units.push(bytes.subarray(start).toString("base64"));
  assert.equal(units.length, 16);
  return units;
}

async function see(predicate, message) {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(message);
}

async function assertLiveDecoderRecovery(page, encodedIdr, profile) {
  const result = await page.evaluate(async unit => {
    const data = Uint8Array.from(atob(unit), char => char.charCodeAt(0));
    const ptr = Module._malloc(data.length);
    Module.HEAPU8.set(data, ptr);
    const decode = VideoDecoder.prototype.decode;
    const requestIdr = api.requestIdr;
    const requests = [];
    const counts = () => window.teslaRemotePlayDiagnostics().counts;
    async function waitForDraw(previous) {
      const deadline = performance.now() + 500;
      while ((counts().drawn || 0) <= previous && performance.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 10));
      return (counts().drawn || 0) > previous;
    }
    api.requestIdr = () => { requests.push(performance.now()); return 0; };
    try {
      const before = counts().drawn || 0;
      await onVideo(ptr, data.length, 0);
      if (!await waitForDraw(before)) throw Error("fixture could not draw its first keyframe");
      const drawn = counts().drawn;
      const errors = counts().decoderErrors || 0;
      const audioBefore = audioNode;
      VideoDecoder.prototype.decode = () => { throw Error("fixture decoder failure"); };
      await onVideo(ptr, data.length, 0);
      VideoDecoder.prototype.decode = decode;
      await onVideo(ptr, data.length, 0);
      return {
        recovered: await waitForDraw(drawn),
        requests: requests.length,
        errors: (counts().decoderErrors || 0) - errors,
        audioRetained: audioBefore === audioNode,
        ready: api.netReady() === 1,
      };
    } finally {
      VideoDecoder.prototype.decode = decode;
      api.requestIdr = requestIdr;
      Module._free(ptr);
    }
  }, encodedIdr);
  assert.deepEqual(result, {
    recovered: true, requests: 1, errors: 1, audioRetained: true, ready: true,
  }, "A valid keyframe must recover " + profile + " without replacing audio or reconnecting");
}

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "remote-play-media-"));
const dir = path.join(temp, "tesla-remote-play");
await fs.mkdir(dir, { mode: 0o700 });
await fs.writeFile(path.join(dir, "console-ip"), host, { mode: 0o600 });
const app = express();
const server = createServer(app);
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const feature = mountTeslaRemotePlay(app, {
  root: baselineRoot || fileURLToPath(new URL("../", import.meta.url)), dataDir: temp, origin, enabled: true,
  audience, ownerEmail: email, provider: { issuer, get: async () => keys }, relayFactory: fixturePeer,
  powerProbe: async () => powerState,
  wakeSender: async (target, packet) => {
    assert.equal(target, host);
    assert.ok(Buffer.isBuffer(packet));
    wakeRequests++;
  },
});
feature.attach(server);
let relaySocket;
server.prependListener("upgrade", (request, socket) => {
  if (request.url === TESLA_REMOTE_PLAY_SOCKET) relaySocket = socket;
});
let browser;
try {
  if (evidenceDir) await fs.mkdir(evidenceDir, { recursive: true });
  browser = await chromium.launch({ headless: true, executablePath: CHROME });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addCookies([{ name: "CF_Authorization", value: token, url: origin, httpOnly: true }]);
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.fixturePads = [];
    Object.defineProperty(navigator, "getGamepads", { value: () => window.fixturePads });
  });
  const errors = [];
  page.on("pageerror", () => errors.push("unhandled browser error"));
  await page.goto(`${origin}${playerPath}`);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  assert.equal(await page.locator("#qualityBefore").inputValue(), "720");
  await page.locator("#pairing summary").click();
  await page.locator("#pin").fill(String(randomInt(10_000_000, 100_000_000)));
  await page.locator("#accountId").fill(randomBytes(8).toString("base64"));
  await page.locator("#pair").click();
  await see(() => operations.some(event => event.type === TYPES.SENDTO && event.port === 9295),
    "Pinned WASM did not send a unicast registration probe through the relay");
  await page.evaluate(keys => Module.onRegist({ ok: true, ...keys }), generatedRegistration);
  await see(async () => {
    const response = await fetch(`${origin}/api/tesla-remote-play/console`, { headers: { "cf-access-jwt-assertion": token } });
    const result = await response.json();
    return result.registration?.registKey === generatedRegistration.registKey;
  }, "The registration result did not reach the private owner store");
  assert.equal(await page.locator("#pin").inputValue(), "");
  assert.equal(await page.locator("#accountId").inputValue(), "");
  await see(() => !feature.active, "The pairing socket did not close");

  await page.goto(`${origin}${playerPath}`);
  const priorWakeRequests = wakeRequests;
  await page.locator("#wake").click();
  await see(() => wakeRequests === priorWakeRequests + 1,
    "Wake did not send exactly one native PS5 wake request");
  assert.equal(feature.active, false, "Wake must not acquire a Remote Play relay lease");

  // Model a PS5 in rest mode. The primary action must issue exactly one
  // explicit wake packet and defer sessionStart until discovery says ready.
  powerState = "standby";
  // Expire one-second server-side power probe cache before reloading.
  await delay(1100);
  await page.goto(`${origin}${playerPath}`);
  await page.locator("#qualityBefore").selectOption("1080");
  await page.getByRole("button", { name: "Wake PS5 and connect" }).waitFor();
  if (evidenceDir) {
    await page.screenshot({ path: path.join(evidenceDir, "tesla-standby-wake-connect-fixture.png"), fullPage: true });
  }
  await page.evaluate(async () => {
    await loadRuntime();
    window.sessionStartCalls = [];
    const cwrap = Module.cwrap.bind(Module);
    Module.cwrap = (name, ...args) => {
      const fn = cwrap(name, ...args);
      if (name !== "chiaki_wasm_session_start") return fn;
      return (...values) => { window.sessionStartCalls.push(values); return fn(...values); };
    };
  });
  const priorConnectRequests = wakeRequests;
  let wakeSessionCount = operations.filter(event => event.type === TYPES.CONNECT && event.port === 9295).length;
  await page.getByRole("button", { name: "Wake PS5 and connect" }).click();
  await see(() => wakeRequests === priorConnectRequests + 1,
    "Wake and connect did not send exactly one native PS5 wake request");
  await delay(1100);
  assert.equal(await page.evaluate(() => window.sessionStartCalls.length), 0,
    "The player started a session before the PS5 left standby");
  assert.equal(operations.filter(event => event.type === TYPES.CONNECT && event.port === 9295).length,
    wakeSessionCount, "The player opened a relay connection while the PS5 was still in standby");
  assert.equal(feature.active, false, "The player held a relay lease while the PS5 was still waking");
  powerState = "ready";
  await see(() => page.evaluate(() => window.sessionStartCalls.length > 0),
    "The player did not start after the PS5 became ready");
  assert.deepEqual(await page.evaluate(() => window.sessionStartCalls[0].slice(3)),
    [1, 4, 60, 0, 15000], "Wake and connect must preserve the requested 1080p60 profile");
  await page.evaluate(() => Module.onEvent("quit", 1, "fixture console quit"));
  await page.locator("#retry").waitFor({ state: "visible" });
  assert.match(await page.locator("#state").innerText(), /session ended|connection failed|quit/i);
  assert.equal(await page.locator("#player").isVisible(), true,
    "Unexpected PS5 quit should keep the failure and retry controls in view");
  await see(() => !feature.active, "Unexpected PS5 quit did not release the authenticated relay");

  // A user can cancel while the PS5 is still waking. A late ready reply must
  // never launch a session after cancellation.
  powerState = "standby";
  // Expire one-second server-side power probe cache before reloading.
  await delay(1100);
  await page.goto(`${origin}${playerPath}`);
  await page.locator("#qualityBefore").selectOption("1080");
  await page.evaluate(async () => {
    await loadRuntime();
    window.sessionStartCalls = [];
    const cwrap = Module.cwrap.bind(Module);
    Module.cwrap = (name, ...args) => {
      const fn = cwrap(name, ...args);
      if (name !== "chiaki_wasm_session_start") return fn;
      return (...values) => { window.sessionStartCalls.push(values); return fn(...values); };
    };
  });
  await page.getByRole("button", { name: "Wake PS5 and connect" }).waitFor();
  const beforeCancelConnectRequests = wakeRequests;
  await page.getByRole("button", { name: "Wake PS5 and connect" }).click();
  await see(() => wakeRequests === beforeCancelConnectRequests + 1,
    "The second wake and connect action did not issue one native wake request");
  wakeSessionCount = operations.filter(event => event.type === TYPES.CONNECT && event.port === 9295).length;
  await page.locator("#liveDisconnect").click();
  await page.getByText("Connection cancelled.", { exact: true }).waitFor();
  powerState = "ready";
  await delay(2300);
  assert.equal(operations.filter(event => event.type === TYPES.CONNECT && event.port === 9295).length,
    wakeSessionCount, "Cancellation opened a Remote Play session after the user cancelled");

  await page.goto(`${origin}${playerPath}`);
  const initialProfile = benchmark ? (baselineRoot ? "720" : "720-latency") : "540";
  await page.locator("#qualityBefore").selectOption(initialProfile);
  await page.evaluate(async () => {
    await loadRuntime();
    window.sessionStartCalls = [];
    const cwrap = Module.cwrap.bind(Module);
    Module.cwrap = (name, ...args) => {
      const fn = cwrap(name, ...args);
      if (name !== "chiaki_wasm_session_start") return fn;
      return (...values) => {
        window.sessionStartCalls.push(values);
        return fn(...values);
      };
    };
  });
  const connectionCount = () => operations.filter(event => event.type === TYPES.CONNECT && event.port === 9295).length;
  let priorConnections = connectionCount();
  await page.locator("#connect").click();
  assert.equal(await page.locator("#quality").inputValue(), initialProfile);
  await page.waitForFunction(() => window.__chiakiWasmReady === 1);
  await see(() => connectionCount() > priorConnections,
    "Pinned WASM did not attempt a session through the authenticated WebSocket");
  await see(() => page.evaluate(() => window.sessionStartCalls.length > 0),
    "Player did not invoke the pinned Chiaki session start function");
  const initialArguments = {
    "540": [1, 2, 30, 0, 4500], "720": [1, 3, 60, 0, 8000], "720-latency": [1, 3, 60, 0, 5500],
  };
  assert.deepEqual(await page.evaluate(() => window.sessionStartCalls[0].slice(3)),
    initialArguments[initialProfile], "Start must request the chosen profile");
  await page.evaluate(benchmark => {
    const original = api.sessionSetController;
    if (benchmark) {
      // The peer verifies the real relay and session-start boundaries, but
      // deliberately never completes native AV negotiation. The sender below
      // owns the synthetic media lifetime, so ignore its native quit timeout.
      const onEvent = Module.onEvent;
      window.restoreFixtureEvents = () => { Module.onEvent = onEvent; };
      Module.onEvent = (type, ...args) => { if (type !== "quit") onEvent(type, ...args); };
    }
    window.fixtureInput = [];
    api.sessionSetController = (...values) => {
      window.fixtureInput.push(values);
      original(...values);
      // The fixture does not negotiate the console feedback channel. Model its
      // accepted state while still exercising the real WASM call boundary.
      return 0;
    };
    Module.onEvent("connected", 0, "");
    const buttons = Array.from({ length: 18 }, () => ({ pressed: false, value: 0 }));
    buttons[0] = { pressed: true, value: 1 };
    buttons[6] = { pressed: true, value: 0.5 };
    buttons[17] = { pressed: true, value: 1 };
    window.fixturePads = [{ id: "Synthetic controller", index: 0, connected: true, mapping: "standard", buttons, axes: [.5, -.7, 0, .3] }];
  }, benchmark);
  await page.waitForFunction(() => window.fixtureInput.some(values => values[0] === (1 | 16_384) && values[1] === 128 && values[3] > 0));
  const beforeBlur = await page.evaluate(() => window.fixtureInput.length);
  await page.evaluate(() => {
    Document.prototype.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
  });
  await page.waitForFunction(from => window.fixtureInput.slice(from).some(values => values.every(value => value === 0)), beforeBlur);
  await page.evaluate(() => { Document.prototype.hasFocus = () => true; });
  await page.waitForFunction(from => window.fixtureInput.slice(from).some(values => values[0] === (1 | 16_384)), beforeBlur);
  const before = await page.evaluate(() => window.fixtureInput.length);
  await page.evaluate(() => { window.fixturePads = []; });
  await page.waitForFunction(from => window.fixtureInput.slice(from).some(values => values.every(value => value === 0)), before);

  assert.equal(await page.evaluate(() => typeof window.teslaRemotePlayDiagnostics), benchmark || recoveryReplay ? "function" : "undefined");
  const [fixtureWidth, fixtureHeight] = benchmark ? [1280, 720] : [320, 180];
  const footage = videoFixture({ size: `${fixtureWidth}x${fixtureHeight}`, rate: benchmark ? 60 : 30 });
  await page.evaluate(async units => {
    for (const unit of units) {
      const data = Uint8Array.from(atob(unit), char => char.charCodeAt(0));
      const ptr = Module._malloc(data.length);
      Module.HEAPU8.set(data, ptr);
      try { await Module.onVideo(ptr, data.length, 0, 0); } finally { Module._free(ptr); }
      await new Promise(resolve => setTimeout(resolve, 34));
    }
  }, footage);
  await page.waitForFunction(([width, height]) => document.getElementById("screen").width === width &&
    document.getElementById("screen").height === height &&
    document.getElementById("observed").textContent.includes(`${width}×${height}`), [fixtureWidth, fixtureHeight]);
  if (!baselineRoot) {
    // Deny capture without using a real microphone. A fullscreen tap is not playback control.
    await page.evaluate(() => {
      micCaptureRequest = () => Promise.reject(new DOMException("fixture", "NotAllowedError"));
      document.querySelector(".video-stage").requestFullscreen = () => Promise.reject(Error("fixture fallback"));
    });
    await page.locator("#fullscreen").click();
    await page.locator("#player.expanded-player").waitFor();
    const canDraw = await page.evaluate(() => ({ firstPictureAt, active, stopping, decoderGeneration }));
    await page.locator("#screen").dispatchEvent("pointerdown");
    assert.deepEqual(await page.evaluate(() => ({ firstPictureAt, active, stopping, decoderGeneration })), canDraw);
    await page.locator("#micToggle").click();
    await page.locator("#micStatus").filter({ hasText: "Check browser permissions" }).waitFor();
    assert.ok(await page.locator("#audioToggle").isVisible());
    await page.locator("#fullscreen").click();
    await page.evaluate(() => { delete document.querySelector(".video-stage").requestFullscreen; });
  }
  if (evidenceDir) {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => {
      for (const [side, value] of Object.entries({ top: "12px", right: "8px", bottom: "20px", left: "8px" })) {
        document.documentElement.style.setProperty(`--safe-${side}`, value);
      }
      document.querySelector(".video-stage").requestFullscreen = () => Promise.reject(Error("fixture fullscreen fallback"));
    });
    await page.locator("#fullscreen").click();
    await page.locator("#player.expanded-player").waitFor({ state: "attached" });
    await page.screenshot({ path: path.join(evidenceDir, "tesla-expanded-landscape-h264-fixture.png") });
    await page.locator("#fullscreen").click();
    await page.locator("#player:not(.expanded-player)").waitFor({ state: "attached" });
  }
  const peak = await page.evaluate(async () => {
    const meter = audioContext.createAnalyser();
    audioNode.connect(meter);
    const samples = new Float32Array(meter.fftSize);
    Module.onAudioSettings(2, 48000);
    const frames = 960;
    const ptr = Module._malloc(frames * 4);
    let peak = 0;
    try {
      for (let i = 0; i < 28; i++) {
        const pcm = Module.HEAP16.subarray(ptr / 2, ptr / 2 + frames * 2);
        for (let p = 0; p < pcm.length; p++) pcm[p] = Math.sin(p / 13) * 4096;
        Module.onAudio(ptr, frames);
        await new Promise(resolve => setTimeout(resolve, 20));
        meter.getFloatTimeDomainData(samples);
        for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      }
      return peak;
    } finally {
      Module._free(ptr);
      audioNode.disconnect(meter);
    }
  });
  assert.ok(peak > 0.01, "The player AudioWorklet did not output the injected waveform");
  if (recoveryReplay) await assertLiveDecoderRecovery(page, footage[8], initialProfile);
  if (benchmark) {
    const result = await page.evaluate(async units => {
      const decoded = units.map(unit => Uint8Array.from(atob(unit), char => char.charCodeAt(0)));
      const ptr = Module._malloc(Math.max(...decoded.map(unit => unit.length)));
      const pcm = Module._malloc(3840);
      const controller = { id: "Fixture", index: 0, connected: true, mapping: "standard",
        buttons: Array.from({ length: 18 }, () => ({ pressed: false, value: 0 })),
        axes: [0, 0, 0, 0] };
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const push = (index, lost = 0) => {
        const bytes = decoded[index];
        Module.HEAPU8.set(bytes, ptr);
        Module.onVideo(ptr, bytes.length, lost, 0);
      };
      window.fixturePads = [controller];
      let edgeAt;
      let expectedMask = 0;
      const inputAges = [];
      const setter = api.sessionSetController;
      api.sessionSetController = (...values) => {
        const result = setter(...values);
        if (result === 0 && edgeAt !== undefined && values[0] === expectedMask) {
          inputAges.push(performance.now() - edgeAt);
          edgeAt = undefined;
        }
        return result;
      };
      const setPressed = pressed => {
        expectedMask = pressed ? 1 : 0;
        edgeAt = performance.now();
        controller.buttons[0].pressed = pressed;
      };
      let audioDueAt = performance.now();
      const audio = setInterval(() => {
        const now = performance.now();
        for (let sent = 0; sent < 4 && audioDueAt <= now; sent++, audioDueAt += 20)
          Module.onAudio(pcm, 960);
      }, 5);
      try {
        Module.HEAP16.fill(1000, pcm / 2, pcm / 2 + 1920);
        // Repeatable upstream lead-in at the synthetic sender, with app audio
        // capacity and buffering unchanged on both revisions.
        for (let index = 0; index < 3; index++) Module.onAudio(pcm, 960);
        for (let index = 0; index < 16; index++) {
          push(index);
          await wait(17);
        }
        const before = window.teslaRemotePlayDiagnostics();
        const startedAt = performance.now();
        const inputStart = window.fixtureInput.length;
        const canvas = document.getElementById("screen");
        let stableDomWrites = 0;
        const controllerStatus = new MutationObserver(records => stableDomWrites += records.length);
        controllerStatus.observe(document.getElementById("controller"), { childList: true });
        const burstRounds = 10;
        for (let round = 0; round < burstRounds; round++) {
          setPressed(true);
          // A delayed browser task services several ready video callbacks in a burst.
          for (let index = 0; index < 10; index++) push(index);
          await wait(34);
          setPressed(false);
          for (let index = 10; index < 16; index++) {
            push(index);
            await wait(17);
          }
          if (round === 2) {
            push(5, 1);
            push(6);
            await wait(34);
          }
        }
        // Continue nominal cadence long enough to measure post-burst recovery.
        // Drive more than 512 successful samples to wrap the diagnostic ring.
        const nominalStart = performance.now();
        for (let index = 0; index < 544; index++) {
          push(index % 16);
          await wait(Math.max(0, nominalStart + (index + 1) * 17 - performance.now()));
        }
        controllerStatus.disconnect();
        const beforeRecovery = window.teslaRemotePlayDiagnostics();
        push(5, 1);
        push(6);
        await wait(34);
        const duringRecovery = window.teslaRemotePlayDiagnostics();
        const recoveryStarted = performance.now();
        push(8);
        for (let index = 9; index < 16; index++) {
          await wait(17);
          push(index);
        }
        await wait(34);
        const afterRecovery = window.teslaRemotePlayDiagnostics();
        return {
          before, after: afterRecovery,
          recovery: { before: beforeRecovery.counts.drawn, during: duringRecovery.counts.drawn,
            after: afterRecovery.counts.drawn, observationMs: Math.round(performance.now() - recoveryStarted) },
          canvas: [canvas.width, canvas.height],
          stableDomWrites,
          inputAges,
          audioEmptyMs: (afterRecovery.audio.emptyFrames - before.audio.emptyFrames) * 1000 /
            afterRecovery.audio.outputRate,
          controllerMasks: window.fixtureInput.slice(inputStart).map(values => values[0]),
          durationMs: Math.round(performance.now() - startedAt),
        };
      } finally {
        clearInterval(audio);
        api.sessionSetController = setter;
        window.fixturePads = [];
        Module._free(ptr);
        Module._free(pcm);
      }
    }, footage);
    assert.ok(result.after.counts.drawn > result.before.counts.drawn);
    assert.ok(result.after.counts.inputAccepted > result.before.counts.inputAccepted);
    assert.ok(result.after.audio.outputFrames > result.before.audio.outputFrames);
    assert.deepEqual(result.canvas, [1280, 720]);
    assert.deepEqual(result.controllerMasks, Array.from({ length: 20 }, (_, i) => i % 2 ? 0 : 1));
    assert.equal(result.inputAges.length, 20);
    const sortedInputAges = [...result.inputAges].sort((left, right) => left - right);
    result.inputAgeP95Ms = Math.round(sortedInputAges[18] * 100) / 100;
    delete result.inputAges;
    assert.ok(result.inputAgeP95Ms < 45, "Sampled fixture input must reach WASM within its p95 budget");
    assert.equal(result.audioEmptyMs, 0, "The steady fixture must sustain AudioWorklet output");
    assert.equal(result.recovery.before, result.recovery.during, "Loss must block new output from dependent deltas");
    assert.ok(result.recovery.after > result.recovery.during && result.recovery.observationMs < 500,
      "A new decodable IDR must restore drawing within 500 ms");
    assert.ok(result.after.measurements.receiveToDrawMs.count > 512, "Fixture must wrap the diagnostics sample ring");
    if (!baselineRoot) {
      assert.equal(result.stableDomWrites, 0, "An unchanged controller label must avoid DOM writes");
      assert.ok(result.after.measurements.videoPending.max <= 6);
      assert.ok(result.after.measurements.receiveToDrawMs.p95 < 25,
        "Admitted frames must drain without sustained local age");
      assert.ok(result.after.counts.decodeOverload > 0 && result.after.counts.waitingForIdrDrops > 0);
      assert.ok((result.after.counts.freezesOver1s || 0) - (result.before.counts.freezesOver1s || 0) === 0);
      const decoderRecovery = await page.evaluate(async unit => {
        const payload = Uint8Array.from(atob(unit), char => char.charCodeAt(0));
        const ptr = Module._malloc(payload.length);
        Module.HEAPU8.set(payload, ptr);
        const decode = VideoDecoder.prototype.decode;
        const requestIdr = api.requestIdr;
        const requests = [];
        api.requestIdr = () => { requests.push(performance.now()); return 0; };
        const before = window.teslaRemotePlayDiagnostics().counts;
        try {
          VideoDecoder.prototype.decode = () => { throw Error("fixture decoder interruption"); };
          await onVideo(ptr, payload.length, 0);
          VideoDecoder.prototype.decode = decode;
          // Wait through the retry period with no inbound video callbacks.
          const retryDeadline = performance.now() + 1200;
          while (requests.length < 2 && performance.now() < retryDeadline)
            await new Promise(resolve => setTimeout(resolve, 10));
          await onVideo(ptr, payload.length, 0);
          const deadline = performance.now() + 500;
          while (window.teslaRemotePlayDiagnostics().counts.drawn === before.drawn &&
                 performance.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 16));
          const after = window.teslaRemotePlayDiagnostics().counts;
          await new Promise(resolve => setTimeout(resolve, 525));
          return { errors: after.decoderErrors - (before.decoderErrors || 0),
            drew: after.drawn > before.drawn, requests: requests.length,
            retryGap: requests[1] - requests[0] };
        } finally {
          VideoDecoder.prototype.decode = decode;
          api.requestIdr = requestIdr;
          Module._free(ptr);
        }
      }, footage[8]);
      assert.equal(decoderRecovery.errors, 1);
      assert.ok(decoderRecovery.drew);
      assert.equal(decoderRecovery.requests, 2);
      assert.ok(decoderRecovery.retryGap >= 490, "IDR retries must be rate limited");
      const inputBackpressure = await page.evaluate(() => {
        const calls = [];
        const setter = api.sessionSetController;
        const pad = { id: "Pressure fixture", index: 0, connected: true, buttons:
          Array.from({ length: 18 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] };
        let accept = false;
        let now = performance.now();
        const poll = (step = 16) => pollInput(now += step);
        window.fixturePads = [pad];
        api.sessionSetController = (...values) => {
          if (!accept) return -1;
          calls.push(values);
          return 0;
        };
        try {
          pad.buttons[0].pressed = true;
          poll();
          pad.buttons[0].pressed = false;
          poll();
          accept = true;
          pad.axes[0] = .5;
          poll();
          poll();
          const freshSticks = calls[0]?.[3] === 16384 && calls[1]?.[3] === 16384;
          pad.axes[0] = 0;
          pad.buttons[0].pressed = true;
          poll();
          accept = false;
          pad.buttons[0].pressed = false;
          poll();
          now += 110;
          poll();
          const contained = inputSuppressed && pendingEdges.length === 0 &&
            document.getElementById("controller").textContent.includes("input was delayed");
          accept = true;
          poll();
          poll();
          // A removed controller must be neutral even while a button is held.
          pad.buttons[0].pressed = true;
          poll();
          window.fixturePads = [];
          neutralInput();
          window.fixturePads = [pad];
          poll();
          accept = false;
          let maxDepth = 0;
          for (let i = 0; i < 9; i++) {
            pad.buttons[0].pressed = i % 2 === 1;
            poll(1);
            maxDepth = Math.max(maxDepth, pendingEdges.length);
          }
          const saturated = inputSuppressed && pendingEdges.length === 0;
          accept = true;
          poll();
          poll();
          return { acceptedMasks: calls.map(values => values[0]), contained, saturated, maxDepth, freshSticks };
        } finally {
          window.fixturePads = [];
          api.sessionSetController = setter;
        }
      });
      assert.deepEqual(inputBackpressure, {
        acceptedMasks: [1, 0, 1, 0, 1, 0, 1, 0], contained: true, saturated: true, maxDepth: 8, freshSticks: true,
      });
    }
    console.log(JSON.stringify({ fixture: "tesla-remote-play", profile: initialProfile, ...result }));
    await page.evaluate(() => window.restoreFixtureEvents());
  }
  await page.locator("#liveDisconnect").click();
  await see(() => !feature.active, "Disconnect did not release the authenticated relay");
  priorConnections = connectionCount();
  await page.locator("#connect").click();
  await see(() => connectionCount() > priorConnections,
    "The browser did not create a fresh session after Disconnect");
  if (!baselineRoot) {
    await page.locator("#fullscreen").click();
    await page.locator("#player.expanded-player").waitFor();
  }
  relaySocket.destroy();
  await page.locator("#retry").waitFor({ state: "visible", timeout: 12000 });
  if (!baselineRoot) {
    assert.ok(await page.locator(".video-stage #retry").isVisible());
    assert.match(await page.locator("#overlay").innerText(), /Connection lost|PS5 session ended/i);
    assert.ok(await page.locator("#player.expanded-player").isVisible(),
      "Network loss must keep Retry inside fullscreen");
  }
  await see(() => !feature.active, "Dropped WebSocket retained the previous lease");
  await page.locator("#retry").click();
  priorConnections = connectionCount();
  await page.locator("#connect").click();
  await see(() => connectionCount() > priorConnections,
    "Explicit Retry did not restore the authenticated relay");
  await page.locator("#liveDisconnect").click();
  await see(() => !feature.active, "The retried session did not release the relay");
  const expectedProfiles = {
    "1080": [1, 4, 60, 0, 15000],
    "720": [1, 3, 60, 0, 8000],
    "720-latency": [1, 3, 60, 0, 5500],
  };
  if (baselineRoot) delete expectedProfiles["720-latency"];
  for (const [profile, expected] of Object.entries(expectedProfiles)) {
    await page.goto(`${origin}${playerPath}`);
    await page.locator("#qualityBefore").selectOption(profile);
    await page.evaluate(async () => {
      await loadRuntime();
      window.sessionStartCalls = [];
      const cwrap = Module.cwrap.bind(Module);
      Module.cwrap = (name, ...args) => {
        const fn = cwrap(name, ...args);
        if (name !== "chiaki_wasm_session_start") return fn;
        return (...values) => {
          window.sessionStartCalls.push(values);
          return fn(...values);
        };
      };
    });
    priorConnections = connectionCount();
    await page.locator("#connect").click();
    await see(() => connectionCount() > priorConnections,
      `${profile}p did not establish its Chiaki session`);
    await see(() => page.evaluate(() => window.sessionStartCalls.length > 0),
      `${profile}p did not call the pinned Chiaki session start function`);
    assert.deepEqual(await page.evaluate(() => window.sessionStartCalls.at(-1).slice(3)), expected,
      `${profile}p60 must request its Chiaki resolution preset, frame rate, codec and bitrate`);
    await page.evaluate(() => Module.onEvent("connected", 0, ""));
    if (recoveryReplay) await assertLiveDecoderRecovery(page, footage[8], profile);
    if (!baselineRoot && profile === "720") {
      await page.locator("#quality").selectOption("720-latency");
      assert.equal(await page.locator("#qualityBefore").inputValue(), "720-latency");
      assert.equal(await page.evaluate(() => window.sessionStartCalls.length), 1,
        "Changing quality during playback must not restart the session");
    }
    await page.locator("#liveDisconnect").click();
    await see(() => !feature.active, `${profile}p disconnect did not release the authenticated relay`);
  }
  assert.deepEqual(errors, []);
  console.log(`PASS pinned WASM registration, explicit Wake, requested profiles (${[initialProfile, ...Object.keys(expectedProfiles)].join(", ")}), controller neutral, H.264 ${fixtureWidth}×${fixtureHeight}, AudioWorklet peak ${peak.toFixed(3)}, disconnect, transport loss, and retry.`);
} finally {
  await browser?.close();
  feature.close(server);
  await new Promise(resolve => server.close(resolve));
  await fs.rm(temp, { recursive: true, force: true });
}
