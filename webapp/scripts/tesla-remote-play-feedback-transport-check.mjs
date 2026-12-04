// Real native feedback sender through the authenticated Node relay and a
// synthetic UDP peer. The adapter maps only the fixture address to loopback.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import express from "express";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { mountTeslaRemotePlay } from "../src/lib/tesla-remote-play.js";
import { feedbackHistoryEvents } from "../test/chiaki-feedback-packet.mjs";

const wasmDir = process.env.TESLA_REMOTE_PLAY_FEEDBACK_WASM_DIR;
const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!wasmDir) throw new Error("Set TESLA_REMOTE_PLAY_FEEDBACK_WASM_DIR to the isolated test WASM output directory");
const consoleIp = "192.168.42.23";
const audience = "remote-play-feedback-fixture";
const issuer = "https://fixture.cloudflareaccess.com";
const email = "owner@example.test";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuedAt = Math.floor(Date.now() / 1000);
const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture" }] };
const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const claims = { iss: issuer, aud: [audience], iat: issuedAt - 10, exp: issuedAt + 600, sub: "fixture-owner", email };
const assertion = encode({ alg: "RS256", kid: "fixture" }) + "." + encode(claims);
const token = assertion + "." + sign("RSA-SHA256", Buffer.from(assertion), privateKey).toString("base64url");

function videoFixture() {
  const result = spawnSync(process.env.FFMPEG_PATH || "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
    "-frames:v", "12", "-threads", "1", "-c:v", "libx264", "-profile:v", "baseline", "-preset", "ultrafast",
    "-tune", "zerolatency", "-x264-params", "aud=1:repeat-headers=1:keyint=8:scenecut=0", "-f", "h264", "-",
  ], { maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, "FFmpeg must generate the synthetic video load");
  const bytes = result.stdout;
  const units = [];
  let start = 0;
  for (let i = 0; i < bytes.length - 4; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1 &&
        (bytes[i + 4] & 31) === 9 && i > start) {
      units.push(bytes.subarray(start, i).toString("base64"));
      start = i;
    }
  }
  units.push(bytes.subarray(start).toString("base64"));
  assert.equal(units.length, 12);
  return units;
}
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "remote-play-feedback-"));
const dataDir = path.join(temp, "tesla-remote-play");
await fs.mkdir(dataDir, { mode: 0o700 });
await fs.writeFile(path.join(dataDir, "console-ip"), consoleIp, { mode: 0o600 });

const peer = dgram.createSocket("udp4");
const received = [];
peer.on("message", packet => received.push({ packet: Buffer.from(packet), at: Date.now() }));
try {
  peer.bind(9296, "127.0.0.1");
  await once(peer, "listening");
} catch (error) {
  try { peer.close(); } catch {}
  await fs.rm(temp, { recursive: true, force: true });
  throw error;
}

const originalCreateSocket = dgram.createSocket.bind(dgram);
let relaySocketCount = 0;
dgram.createSocket = (...args) => {
  const socket = originalCreateSocket(...args);
  relaySocketCount++;
  return new Proxy(socket, {
    get(target, key) {
      if (key === "on") return (event, listener) => event === "message"
        ? target.on(event, (packet, remote) => listener(packet, {
          ...remote,
          address: remote.address === "127.0.0.1" && remote.port === 9296 ? consoleIp : remote.address,
        }))
        : target.on(event, listener);
      if (key === "send") return (packet, port, address, callback) => {
        if (address !== consoleIp || port !== 9296) {
          const error = new Error("Fixture blocked an outbound destination outside loopback");
          if (typeof callback === "function") return callback(error);
          throw error;
        }
        return target.send(packet, port, "127.0.0.1", callback);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
};

const app = express();
const server = http.createServer(app);
const root = fileURLToPath(new URL("../", import.meta.url));
app.get("/teslamon-capture.js", (_req, res) => res.sendFile(path.join(root, "public", "teslamon-capture.js")));
const isolatedWasmAsset = file => (_req, res) => {
  res.set({
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  res.sendFile(path.join(wasmDir, file));
};
app.get("/tesla-remote-play/chiaki.js", isolatedWasmAsset("chiaki.js"));
app.get("/tesla-remote-play/chiaki.wasm", isolatedWasmAsset("chiaki.wasm"));
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
} catch (error) {
  dgram.createSocket = originalCreateSocket;
  try { peer.close(); } catch {}
  await fs.rm(temp, { recursive: true, force: true });
  throw error;
}
const origin = "http://127.0.0.1:" + server.address().port;
const feature = mountTeslaRemotePlay(app, {
  root, dataDir: temp, enabled: true, audience, ownerEmail: email, origin,
  provider: { issuer, get: async () => jwks },
  powerProbe: async () => "ready",
  wakeSender: async () => { throw new Error("Fixture must never request wake"); },
});
feature.attach(server);
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: chrome });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addCookies([{ name: "CF_Authorization", value: token, url: origin, httpOnly: true }]);
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.fixturePads = [];
    window.lastGamepadPollEpochMs = 0;
    window.firstPressedPollEpochMs = 0;
    window.firstCrossReleasePollEpochMs = 0;
    Object.defineProperty(navigator, "getGamepads", { value: () => {
      window.lastGamepadPollEpochMs = performance.timeOrigin + performance.now();
      const mark = window.feedbackPollMark;
      if (mark && mark.epoch === null &&
          window.fixturePads[0]?.buttons[0].pressed === mark.pressed) {
        mark.epoch = window.lastGamepadPollEpochMs;
      }
      if (!window.firstPressedPollEpochMs &&
          window.fixturePads[0]?.buttons?.[0]?.pressed)
        window.firstPressedPollEpochMs = window.lastGamepadPollEpochMs;
      if (!window.firstCrossReleasePollEpochMs &&
          window.fixturePads[0] && !window.fixturePads[0].buttons?.[0]?.pressed)
        window.firstCrossReleasePollEpochMs = window.lastGamepadPollEpochMs;
      return window.fixturePads;
    } });
  });
  const browserErrors = [];
  page.on("pageerror", error => browserErrors.push(error.message));
  if (process.env.TESLA_FEEDBACK_DEBUG === "1") {
    page.on("console", msg => console.error("browser", msg.type(), msg.text()));
    page.on("pageerror", error => console.error("pageerror", error));
    page.on("response", res => console.error("response", res.status(), new URL(res.url()).pathname));
    page.on("requestfailed", req => console.error("request failed", req.failure()?.errorText, req.url()));
  }
  await page.goto(origin + "/tesla-remote-play/?diagnostics=1");
  await page.evaluate(async () => {
    await loadRuntime();
    bindWasm();
    if (api.init("ws://" + location.host + "/tesla-remote-play/posix-net") !== 0)
      throw Error("WASM relay initialization failed");
    const deadline = Date.now() + 8000;
    while (api.netReady() !== 1 && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    if (api.netReady() !== 1) throw Error("Authenticated WebSocket relay did not become ready");
  });
  const hook = await page.evaluate(address => {
    window.feedbackTest = {
      start: Module.cwrap("chiaki_wasm_feedback_test_start", "number", ["string"]),
      status: Module.cwrap("chiaki_wasm_feedback_test_status", "number", []),
      stop: Module.cwrap("chiaki_wasm_feedback_test_stop", "number", []),
      stopStatus: Module.cwrap("chiaki_wasm_feedback_test_stop_status", "number", []),
      failures: Module.cwrap("chiaki_wasm_feedback_test_failures", "number", []),
      failSends: Module.cwrap("chiaki_wasm_net_feedback_test_fail_sends", null, ["number"]),
      failedSends: Module.cwrap("chiaki_wasm_net_feedback_test_failures_applied", "number", []),
    };
    return window.feedbackTest.start(address);
  }, consoleIp);
  assert.equal(hook, 0);
  await page.waitForFunction(() => window.feedbackTest.status() === 2);
  await page.evaluate(() => Module.onEvent("connected", 0, "synthetic test peer"));

  await page.evaluate(() => {
    window.fixturePads = [{
      id: "Synthetic controller", index: 0, connected: true, mapping: "standard",
      buttons: Array.from({ length: 18 }, (_, i) => ({ pressed: i === 0, value: i === 0 ? 1 : 0 })),
      axes: [0, 0, 0, 0],
    }];
  });
  await page.waitForFunction(() => window.firstPressedPollEpochMs > 0);
  for (let i = 0; i < 150 && !received.some(item =>
    item.packet[0] === 1 && feedbackHistoryEvents(item.packet).some(event =>
      event.code === 0x88 && event.state === 0xff)); i++) await delay(10);
  const pressPacket = received.find(item =>
    item.packet[0] === 1 && feedbackHistoryEvents(item.packet).some(event =>
      event.code === 0x88 && event.state === 0xff));
  assert.ok(pressPacket, "The first app button press reached the synthetic peer in native feedback history");

  const footage = videoFixture();
  const videoTask = page.evaluate(async units => {
    const counts = () => window.teslaRemotePlayDiagnostics().counts;
    const before = counts().drawn || 0;
    for (const unit of units) {
      const bytes = Uint8Array.from(atob(unit), char => char.charCodeAt(0));
      const ptr = Module._malloc(bytes.length);
      Module.HEAPU8.set(bytes, ptr);
      try { await Module.onVideo(ptr, bytes.length, 0); } finally { Module._free(ptr); }
      await new Promise(resolve => setTimeout(resolve, 34));
    }
    const deadline = performance.now() + 1000;
    while ((counts().drawn || 0) <= before && performance.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 10));
    return (counts().drawn || 0) - before;
  }, footage);
  await page.evaluate(() => {
    window.firstCrossReleasePollEpochMs = 0;
    window.feedbackTest.failSends(1);
    window.fixturePads[0].buttons[0] = { pressed: false, value: 0 };
  });
  for (let i = 0; i < 200 && !received.some(item => item.packet[0] === 1 &&
    feedbackHistoryEvents(item.packet).some(event => event.code === 0x88 && event.state === 0)); i++)
    await delay(10);
  const releasePacket = received.find(item => item.packet[0] === 1 &&
    feedbackHistoryEvents(item.packet).some(event => event.code === 0x88 && event.state === 0));
  assert.ok(releasePacket, "The Cross release reached the peer after an immediate send failure");
  assert.equal(await page.evaluate(() => window.feedbackTest.failedSends()), 1,
    "Exactly one immediate id-zero feedback history send was rejected");
  const releaseEvents = feedbackHistoryEvents(releasePacket.packet);
  assert.ok(releaseEvents.some(event => event.code === 0x88 && event.state === 0),
    "The authenticated packet decrypts to the retried Cross release edge");
  const initialSequence = pressPacket.packet.readUInt16BE(1);
  assert.equal(releasePacket.packet.readUInt16BE(1), (initialSequence + 1) & 0xffff,
    "One-shot retry kept the queued edge sequence");
  const pollToPeerMs = releasePacket.at - await page.evaluate(() => window.firstCrossReleasePollEpochMs);
  assert.ok(pollToPeerMs >= 0 && pollToPeerMs < 1000,
    "Poll-to-peer timing must start at the app poll while synthetic video callbacks are running");

  const historyBeforeTerminal = received.filter(item => item.packet[0] === 1).length;
  await page.evaluate(() => {
    window.fixturePads[0].buttons[0] = { pressed: true, value: 1 };
  });
  for (let i = 0; i < 150 && !received.filter(item => item.packet[0] === 1).slice(historyBeforeTerminal).some(item =>
    feedbackHistoryEvents(item.packet).some(event => event.code === 0x88 && event.state === 0xff)); i++)
    await delay(10);
  assert.ok(received.filter(item => item.packet[0] === 1).slice(historyBeforeTerminal).some(item =>
    feedbackHistoryEvents(item.packet).some(event => event.code === 0x88 && event.state === 0xff)),
    "A new Cross press is delivered before the terminal failure case");
  const historyBeforeFailedRelease = received.filter(item => item.packet[0] === 1).length;
  await page.evaluate(() => {
    window.feedbackTest.failSends(4);
    window.fixturePads[0].buttons[0] = { pressed: false, value: 0 };
  });
  await page.waitForFunction(() => window.feedbackTest.failures() === 1, undefined, { timeout: 5000 });
  await delay(80);
  const afterTerminal = received.filter(item => item.packet[0] === 1).slice(historyBeforeFailedRelease);
  for (const item of afterTerminal) {
    const events = feedbackHistoryEvents(item.packet);
    assert.ok(!events.some(event => event.code === 0x88 && event.state === 0),
      "A rejected release must not be replayed after the terminal failure");
  }

  const syntheticFramesDrawn = await videoTask;
  assert.ok(syntheticFramesDrawn > 0, "Synthetic H.264 frames decoded during the edge test");
  const historyBeforeReset = received.filter(item => item.packet[0] === 1).length;
  await page.evaluate(() => window.feedbackTest.stop());
  await page.waitForFunction(() => window.feedbackTest.stopStatus() === 2);
  await page.reload();
  await page.evaluate(async () => {
    await loadRuntime();
    bindWasm();
    if (api.init("ws://" + location.host + "/tesla-remote-play/posix-net") !== 0)
      throw Error("WASM relay reinitialization failed");
    const deadline = Date.now() + 8000;
    while (api.netReady() !== 1 && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    if (api.netReady() !== 1) throw Error("Relay did not reconnect after test reset");
    Module.cwrap("chiaki_wasm_feedback_test_start", "number", ["string"])( "192.168.42.23");
    window.feedbackTestStatus = Module.cwrap("chiaki_wasm_feedback_test_status", "number", []);
  });
  await page.waitForFunction(() => window.feedbackTestStatus() === 2);
  await page.evaluate(() => Module.onEvent("connected", 0, "fresh synthetic session"));
  await delay(100);
  assert.equal(received.filter(item => item.packet[0] === 1).length, historyBeforeReset,
    "A fresh test sender did not replay stale press or release events");

  await page.evaluate(() => {
    window.fixturePads = [{
      id: "Synthetic controller", index: 0, connected: true, mapping: "standard",
      buttons: Array.from({ length: 18 }, () => ({ pressed: false, value: 0 })),
      axes: [0, 0, 0, 0],
    }];
  });
  await delay(100);
  async function measureEdges(delayAfter, videoBursts) {
    const wire = [];
    const markedDraw = [];
    for (let index = 0; index < 12; index++) {
      const pressed = index % 2 === 0;
      const priorPacket = received.length;
      await page.evaluate(({ pressed, videoBursts, footage }) => {
        window.feedbackPollMark = { pressed, epoch: null };
        window.fixturePads[0].buttons[0] = { pressed, value: Number(pressed) };
        if (videoBursts) {
          for (const unit of footage.slice(0, 5)) {
            const bytes = Uint8Array.from(atob(unit), char => char.charCodeAt(0));
            const ptr = Module._malloc(bytes.length);
            Module.HEAPU8.set(bytes, ptr);
            try { void Module.onVideo(ptr, bytes.length, 0); } finally { Module._free(ptr); }
          }
        }
      }, { pressed, videoBursts, footage });
      const target = pressed ? 0xff : 0;
      const match = () => received.slice(priorPacket).find(item => {
        if (item.packet[0] !== 1) return false;
        const edge = feedbackHistoryEvents(item.packet)[0];
        return edge?.code === 0x88 && edge.state === target;
      });
      for (let j = 0; j < 100 && !match(); j++) await delay(5);
      const packet = match();
      assert.ok(packet, "Each measured gamepad edge must reach the native UDP peer");
      const timing = await page.evaluate(async idr => {
        const polled = window.feedbackPollMark?.epoch;
        const setupDeadline = performance.now() + 500;
        while (decoderSetup && performance.now() < setupDeadline)
          await new Promise(resolve => setTimeout(resolve, 4));
        const before = frameTime;
        const bytes = Uint8Array.from(atob(idr), char => char.charCodeAt(0));
        const ptr = Module._malloc(bytes.length);
        Module.HEAPU8.set(bytes, ptr);
        try { await onVideo(ptr, bytes.length, 0); } finally { Module._free(ptr); }
        const markedTimestamp = frameTime;
        if (markedTimestamp <= before) throw new Error("Marked IDR was not submitted");
        const deadline = performance.now() + 750;
        while (lastDrawTimestamp !== markedTimestamp && performance.now() < deadline)
          await new Promise(resolve => setTimeout(resolve, 4));
        if (lastDrawTimestamp !== markedTimestamp)
          throw new Error("Mock peer receipt did not produce its marked draw");
        return { polled, drawn: performance.timeOrigin + lastDrawAt };
      }, footage[0]);
      assert.ok(timing.polled && timing.drawn >= timing.polled);
      const spent = packet.at - timing.polled;
      assert.ok(spent >= -1 && spent < 1000, "Measured time must start at the sampled app edge");
      wire.push(Math.max(0, spent));
      markedDraw.push(timing.drawn - timing.polled);
      await delay(delayAfter);
    }
    const percentiles = values => {
      const sorted = values.toSorted((a, b) => a - b);
      const at = ratio => Number(sorted[Math.ceil(sorted.length * ratio) - 1].toFixed(1));
      return { samples: sorted.length, p50: at(0.5), p95: at(0.95) };
    };
    return { pollToUdpPeerMs: percentiles(wire), pollToMockReceiptTriggeredDrawMs: percentiles(markedDraw) };
  }
  const steady = await measureEdges(90, false);
  const burst = await measureEdges(8, true);

  console.log(JSON.stringify({
    result: "passed",
    relay: "authenticated browser WebSocket to Node relay",
    peer: "synthetic UDP socket on 127.0.0.1:9296",
    nativePackets: received.filter(item => item.packet[0] === 1).length,
    syntheticFramesDrawn,
    pressSequence: initialSequence,
    appPollToPeerMs: pollToPeerMs,
    timing: { steady, burst },
    relayUdpSockets: relaySocketCount,
    physicalInputToDisplay: "not measured",
    syntheticVideoLoad: "H.264 frames decoded in the browser",
  }, null, 2));
  await page.evaluate(() => {
    window.feedbackTest = {
      stop: Module.cwrap("chiaki_wasm_feedback_test_stop", "number", []),
      stopStatus: Module.cwrap("chiaki_wasm_feedback_test_stop_status", "number", []),
    };
    window.feedbackTest.stop();
  });
  await page.waitForFunction(() => window.feedbackTest.stopStatus() === 2);
  assert.equal(browserErrors.length, 0, browserErrors.join("\n"));
} finally {
  if (browser) await browser.close();
  dgram.createSocket = originalCreateSocket;
  peer.close();
  await new Promise(resolve => server.close(resolve));
  await fs.rm(temp, { recursive: true, force: true });
}
