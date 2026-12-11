import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  TESLAMON_GEMINI_LIVE_MODEL,
  TESLAMON_GEMINI_LIVE_LIMITS,
  TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
  TESLAMON_GEMINI_LIVE_SOCKET,
  TESLAMON_GEMINI_LIVE_SUBPROTOCOL,
  authorizePlaybackToolCall,
  buildGeminiLiveSetupMessage,
  createTeslaMonGeminiLiveRelay,
  extractGeminiLiveServerEvents,
  loadGeminiLiveApiKey,
  parseGeminiLiveFrame,
  sanitizePlaybackToolResult,
  validatePlaybackToolCallArgs,
} from "../src/lib/teslamon-gemini-live.js";
import {
  TESLAMON_GEMINI_COMMAND_STT_SOCKET,
  TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL,
  createTeslaMonGeminiCommandSttRelay,
  loadGeminiCommandSttApiKey,
} from "../src/lib/teslamon-gemini-command-stt.js";
import { startProductionMediaRelay } from "../src/lib/ai-media-agent-production-relay.js";

const ORIGIN = "https://stream.ameshalex.com";
const ISSUER = "https://gemini-live-test.cloudflareaccess.com";
const AUDIENCE = "gemini-live-test-audience";
const FAKE_KEY = "AIzaSyMockDeterministicTestKey1234567890";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "gemini-test-kid", alg: "RS256", use: "sig" };
const jwksProvider = { issuer: ISSUER, get: async () => ({ keys: [jwk] }) };
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

function mintJwt({ aud = AUDIENCE, sub = "owner-sub", expOffsetSec = 600 } = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const head = b64u({ alg: "RS256", kid: "gemini-test-kid" });
  const payload = b64u({ iss: ISSUER, aud, sub, iat: nowSec - 5, exp: nowSec + expOffsetSec });
  const data = `${head}.${payload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
}

async function startMockGeminiUpstream(t, onConnection) {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  const connections = [];
  wss.on("connection", (ws, req) => {
    connections.push({ ws, req });
    onConnection?.(ws, req);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    for (const c of connections) {
      try { c.ws.terminate(); } catch {}
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `ws://127.0.0.1:${port}/mock-gemini`, connections };
}

async function startRelayHarness(t, {
  enabled = true,
  upstreamUrl,
  keyProvider = async () => ({ key: FAKE_KEY, source: "env" }),
  limits = {},
  readOnlyTools = undefined,
  withProductionMediaRelay = false,
  playbackEnabled = false,
  fullscreenEnabled = false,
  ownerPrincipal = undefined,
} = {}) {
  const diagnostics = [];
  const relay = createTeslaMonGeminiLiveRelay({
    enabled,
    origin: ORIGIN,
    upstreamUrl,
    keyProvider,
    limits,
    playbackEnabled,
    fullscreenEnabled,
    ...(ownerPrincipal ? { ownerPrincipal } : {}),
    ...(readOnlyTools !== undefined ? { readOnlyTools } : {}),
    onDiagnostic: (evt) => diagnostics.push(evt),
  });

  let prodRelay = null;
  let controlDir = null;

  const server = http.createServer(async (req, res) => {
    if (req.url === "/api/teslamon/gemini-live/session" && req.method === "POST") {
      const origin = req.headers.origin;
      const fetchSite = req.headers["sec-fetch-site"];
      if (origin !== ORIGIN || (fetchSite && fetchSite !== "same-origin")) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "failed", code: "wrong_origin" }));
        return;
      }
      let principal;
      if (prodRelay) {
        try {
          principal = await prodRelay.authenticateTeslaMonVoice(req);
        } catch {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "failed", code: "signed_access_required" }));
          return;
        }
      } else {
        principal = { subject: "owner-sub", issuer: ISSUER, expires_at: Date.now() + 60_000 };
      }
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      let body = null;
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = null; }
      const outcome = relay.createSessionTicket({ body, principal });
      res.writeHead(outcome.status, { "content-type": "application/json", "cache-control": "private, no-store" });
      res.end(JSON.stringify(outcome.body));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  relay.attach(server);

  if (withProductionMediaRelay) {
    controlDir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-gemini-live-"));
    prodRelay = await startProductionMediaRelay({
      server,
      controlDir,
      audience: AUDIENCE,
      origin: ORIGIN,
      jwksProvider,
      reservedUpgradePath: ["/tesla-remote-play/posix-net", TESLAMON_GEMINI_LIVE_SOCKET],
    });
  }

  t.after(async () => {
    relay.close(server);
    if (prodRelay) await prodRelay.close();
    await new Promise((resolve) => server.close(resolve));
    if (controlDir) await fs.rm(controlDir, { recursive: true, force: true });
  });

  async function requestSession({
    body = { parkedAcknowledged: true },
    origin = ORIGIN,
    fetchSite = "same-origin",
    token = mintJwt(),
  } = {}) {
    const headers = {
      "content-type": "application/json",
      origin,
      ...(fetchSite ? { "sec-fetch-site": fetchSite } : {}),
      ...(token ? { "cf-access-jwt-assertion": token } : {}),
    };
    const res = await fetch(`http://127.0.0.1:${port}/api/teslamon/gemini-live/session`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  function openClientWs({
    origin = ORIGIN,
    fetchSite = "same-origin",
    protocol = TESLAMON_GEMINI_LIVE_SUBPROTOCOL,
    urlPath = TESLAMON_GEMINI_LIVE_SOCKET,
  } = {}) {
    const headers = {
      origin,
      ...(fetchSite ? { "sec-fetch-site": fetchSite } : {}),
    };
    return protocol === null
      ? new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, { headers })
      : new WebSocket(`ws://127.0.0.1:${port}${urlPath}`, protocol, { headers });
  }

  return { port, relay, diagnostics, requestSession, openClientWs };
}

function expectUpgradeRejection(ws) {
  return new Promise((resolve, reject) => {
    ws.once("open", () => {
      ws.terminate();
      reject(new Error("Expected upgrade rejection"));
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    ws.once("error", () => {});
  });
}

function collectMessages(ws) {
  const queue = [];
  const waiters = [];
  ws.on("message", (data, isBinary) => {
    const item = isBinary
      ? { binary: true, data: Buffer.isBuffer(data) ? data : Buffer.from(data) }
      : { binary: false, data: JSON.parse(String(data)) };
    if (waiters.length) waiters.shift()(item);
    else queue.push(item);
  });
  return {
    next(timeoutMs = 2000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs);
        waiters.push((item) => {
          clearTimeout(timer);
          resolve(item);
        });
      });
    },
  };
}

function mockAudioTurn(ws, { transcription = "Play MKBHD", finished = false, interrupted = false } = {}) {
  ws.send(Buffer.from(JSON.stringify({
    serverContent: {
      ...(interrupted ? { interrupted: true } : {}),
      inputTranscription: { text: transcription, ...(finished ? { finished: true } : {}) },
    },
  })), { binary: true });
}

function mockCompletedTurn(ws) {
  ws.send(Buffer.from(JSON.stringify({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from([1, 0]).toString("base64") } }],
      },
      turnComplete: true,
    },
  })), { binary: true });
}

test("server entrypoint preserves deferred hands-free playback, cancels stale calls, and drains completed audio", { timeout: 20_000 }, async (t) => {
  const root = await fs.mkdtemp(fileURLToPath(new URL("../../.gl-", import.meta.url)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let provider;
  const upstream = await startMockGeminiUpstream(t, (ws) => {
    provider = collectMessages(ws);
    ws.once("message", () => ws.send(JSON.stringify({ setupComplete: {} })));
  });
  const listener = http.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));

  const entry = new URL("../src/server.js", import.meta.url);
  const live = new URL("../src/lib/teslamon-gemini-live.js", import.meta.url);
  // Replace only the provider URL/key lookup and JWKS fetch in the child.
  // The actual entrypoint owns route registration, signed Access and the relay.
  const relayStub = `
    import { createTeslaMonGeminiLiveRelay as createRelay } from ${JSON.stringify(live.href)};
    export * from ${JSON.stringify(live.href)};
    export const createTeslaMonGeminiLiveRelay = options => createRelay({
      ...options, upstreamUrl: ${JSON.stringify(upstream.url)}, keyProvider: () => ${JSON.stringify(FAKE_KEY)}
    });
  `;
  const preload = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (context.parentURL === ${JSON.stringify(entry.href)} && specifier === './lib/teslamon-gemini-live.js') {
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(relayStub))}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }});
    globalThis.fetch = async url => {
      if (String(url) === ${JSON.stringify(ISSUER + "/cdn-cgi/access/certs")}) {
        return Response.json({ keys: [${JSON.stringify(jwk)}] });
      }
      throw new Error('Unexpected upstream HTTP request in test');
    };
  `;
  const child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), fileURLToPath(entry)], {
    cwd: new URL("..", import.meta.url),
    env: {
      HOME: root, TMPDIR: root, PATH: root, HOST: "127.0.0.1", PORT: String(port),
      DATA_DIR: path.join(root, "data"), LIBRARY_DIR: path.join(root, "library"),
      APNE_ICLOUD_DIR: path.join(root, "apne"), TESLA_PASSIVE_CONFIG: path.join(root, "tesla"),
      YT_AI_AGENT_CONTROL_DIR: root,
      YT_AI_AGENT_ACCESS_TEAM_DOMAIN: new URL(ISSUER).hostname,
      YT_AI_AGENT_ACCESS_AUDIENCE: AUDIENCE,
      TESLAMON_GEMINI_LIVE_ENABLED: "1", TESLAMON_GEMINI_LIVE_PLAYBACK_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_OWNER_SUBJECT: "owner-sub", TESLAMON_GEMINI_LIVE_OWNER_ISSUER: ISSUER,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  let output = "";
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Entry point did not start: ${output}`)), 5000);
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("private Mac Control bridge enabled") && output.includes(`127.0.0.1:${port}`)) {
        clearTimeout(timeout);
        resolve();
      }
    });
    exited.then(() => {
      clearTimeout(timeout);
      reject(new Error(`Entry point exited: ${output}`));
    });
  });

  const headers = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const request = (token) => fetch(`http://127.0.0.1:${port}/api/teslamon/gemini-live/session`, {
    method: "POST",
    headers: token ? { ...headers, "cf-access-jwt-assertion": token } : headers,
    body: JSON.stringify({ mode: "handsfree", parkedAcknowledged: true }),
    signal: AbortSignal.timeout(2000),
  });
  assert.equal((await request()).status, 401);
  const response = await request(mintJwt());
  assert.equal(response.status, 200);
  const { ticket, socketPath, subprotocol } = await response.json();
  const client = new WebSocket(`ws://127.0.0.1:${port}${socketPath}`, subprotocol, { headers });
  t.after(() => client.terminate());
  const inbox = collectMessages(client);
  const send = (frame) => client.send(JSON.stringify(frame));
  const sendAudio = (sample) => client.send(Buffer.from([sample, 0]));
  const receive = async (type) => {
    const { data } = await inbox.next(3000);
    assert.equal(data.type, type);
    return data;
  };
  await once(client, "open");
  send({ type: "auth", ticket, parkedAcknowledged: true });
  await receive("ready");
  const { setup } = (await provider.next()).data;
  assert.equal(setup.generationConfig.speechConfig.languageCode, "en-US");
  assert.match(setup.systemInstruction.parts[0].text, /spoken reply and confirmation in English only.*proper names and titles/);
  const providerWs = upstream.connections[0].ws;
  const callPlayback = (id, query) => providerWs.send(JSON.stringify({
    toolCall: { functionCalls: [{ id, name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query } }] },
  }));
  const startTurn = async (sample) => {
    send({ type: "turn_start" });
    const { turnId } = await receive("listening");
    sendAudio(sample);
    const { data } = await provider.next();
    assert.deepEqual(Buffer.from(data.realtimeInput.audio.data, "base64"), Buffer.from([sample, 0]));
    return turnId;
  };

  const firstTurn = await startTurn(1);
  mockAudioTurn(providerWs, { transcription: "Play MKBHD", finished: true });
  mockCompletedTurn(providerWs);
  await receive("responding");
  await receive("transcript");
  assert.equal((await inbox.next()).binary, true);
  assert.equal((await receive("turn_complete")).turnId, firstTurn);
  // Simulate PCM already queued by a browser that has yet to process either
  // relay message. A distinct sample proves this never reaches Gemini.
  sendAudio(99);

  const rejectedTurn = await startTurn(2);
  callPlayback("missing_owner", "MKBHD");
  await receive("responding");
  assert.deepEqual(await receive("playback_request_rejected"), {
    type: "playback_request_rejected", turnId: rejectedTurn, code: "owner_request_required",
  });
  assert.equal((await provider.next()).data.toolResponse.functionResponses[0].response.code, "owner_request_required");
  providerWs.send(JSON.stringify({ serverContent: { turnComplete: true } }));
  await receive("turn_complete");

  const deferredPlayback = async (sample, { id, transcript, query, sort, normalizedQuery = query }) => {
    const turnId = await startTurn(sample);
    providerWs.send(JSON.stringify({
      toolCall: { functionCalls: [{
        id, name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
        args: { query, ...(sort ? { sort } : {}) },
      }] },
      serverContent: { inputTranscription: { text: transcript, finished: true }, turnComplete: true },
    }));
    await receive("responding");
    assert.equal((await receive("transcript")).text, transcript);
    const bridge = await receive("playback_tool_request");
    assert.equal(bridge.turnId, turnId);
    assert.equal(bridge.callId, id);
    assert.equal(bridge.query, normalizedQuery);
    assert.equal(bridge.sort, sort);
    return { turnId, callId: id };
  };

  const latest = {
    id: "latest", transcript: "Play MKBHD's latest video", query: "MKBHD", sort: "newest",
    normalizedQuery: "MKBHD",
  };
  const movie = {
    id: "movie", transcript: "Play Kalyanaraman, the Malayalam movie", query: "Kalyanaraman, the Malayalam movie",
  };
  for (const [sample, fixture, result] of [
    [3, latest, {
      status: "candidate_ready", title: "MKBHD Fixture Review", creator: "Marques Brownlee",
      countdownSeconds: 5, alternatesCount: 1,
    }],
    [4, movie, { status: "no_results" }],
  ]) {
    const correlation = await deferredPlayback(sample, fixture);
    // Browser lookup resolves after the provider already sent turnComplete.
    await new Promise((resolve) => setTimeout(resolve, 50));
    send({ type: "playback_tool_result", ...correlation, ...result });
    send({ type: "playback_tool_result", ...correlation, ...result });
    const { data } = await provider.next();
    const [reply] = data.toolResponse.functionResponses;
    assert.equal(reply.id, correlation.callId);
    assert.equal(reply.response.status, result.status);
    assert.equal(reply.response.playing, false);
    providerWs.send(JSON.stringify({ serverContent: { turnComplete: true } }));
    assert.equal((await receive("turn_complete")).turnId, correlation.turnId);
  }

  const cancelled = await deferredPlayback(5, { ...movie, id: "cancelled_movie" });
  providerWs.send(JSON.stringify({
    toolCallCancellation: { ids: [cancelled.callId] },
    serverContent: { turnComplete: true },
  }));
  assert.deepEqual(await receive("playback_tool_cancelled"), {
    type: "playback_tool_cancelled", ...cancelled, code: "tool_call_cancelled",
  });
  assert.equal((await receive("turn_complete")).turnId, cancelled.turnId);
  send({ type: "playback_tool_result", ...cancelled, status: "no_results" });

  // Another turn's PCM verifies neither the cancelled result nor duplicate
  // tool results were forwarded before the new input.
  const verifiedTurn = await startTurn(6);
  mockAudioTurn(providerWs, { transcription: "Find Studio Tour" });
  await receive("transcript");
  callPlayback("early_call", "Studio Tour");
  await receive("responding");
  await new Promise((resolve) => setTimeout(resolve, 600));
  mockAudioTurn(providerWs, { transcription: "Find Studio Tour video", finished: true });
  await receive("transcript");
  const verified = await receive("playback_tool_request");
  assert.equal(verified.turnId, verifiedTurn);
  assert.equal(verified.callId, "early_call");
  assert.equal(verified.searchOnly, true);
  send({ type: "playback_tool_result", callId: verified.callId, turnId: verifiedTurn, status: "no_results" });
  assert.equal((await provider.next()).data.toolResponse.functionResponses[0].response.status, "no_results");

  // The drain has no right to accept arbitrary out-of-turn audio.
  send({ type: "turn_end" }); // Acknowledge the server's automatic end.
  sendAudio(98);
  assert.equal((await receive("error")).code, "unexpected_binary_frame");
});

async function startPlaybackRelayTurn(t, {
  model = "models/gemini-3.8-live",
  thinkingLevel = "off",
  mode = "ptt",
  googleSearch = false,
  privateTools = false,
  readOnlyTools = undefined,
  playbackEnabled = true,
  fullscreenEnabled = false,
  transcriptLimit,
  limits: extraLimits = {},
  onUpstreamMessage,
} = {}) {
  let setup;
  const upstreamMessages = [];
  const upstream = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      upstreamMessages.push(msg);
      if (msg.setup) {
        setup = msg.setup;
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else {
        onUpstreamMessage?.(ws, msg);
      }
    });
  });
  const h = await startRelayHarness(t, {
    enabled: true,
    googleSearchEnabled: true,
    upstreamUrl: upstream.url,
    playbackEnabled,
    fullscreenEnabled,
    ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
    ...(readOnlyTools ? { readOnlyTools } : {}),
    limits: {
      ...(transcriptLimit ? { maxTranscriptChars: transcriptLimit } : {}),
      ...extraLimits,
    },
  });
  const request = await h.requestSession({ body: {
    parkedAcknowledged: true,
    model,
    thinkingLevel,
    mode,
    googleSearch,
    privateTools,
  } });
  assert.equal(request.status, 200);
  const client = h.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({ type: "auth", ticket: request.body.ticket, parkedAcknowledged: true }));
  assert.equal((await inbox.next()).data.type, "ready");
  client.send(JSON.stringify({ type: "turn_start" }));
  const listening = await inbox.next();
  assert.equal(listening.data.type, "listening");
  return {
    h, upstream, upstreamMessages, getSetup: () => setup, client, inbox, turnId: listening.data.turnId,
    capabilities: request.body.capabilities,
  };
}

test("both Gemini loaders use only the Mac file and preserve non-Mac env precedence", async () => {
  const legacyKey = "legacy-fake-gemini-key";
  const env = {
    TESLAMON_GEMINI_LIVE_API_KEY: `  ${legacyKey}\n`,
    TESLAMON_GEMINI_COMMAND_STT_API_KEY: FAKE_KEY,
  };
  for (const loader of [loadGeminiLiveApiKey, loadGeminiCommandSttApiKey]) {
    const options = { env, platform: "darwin", readMacKey: async () => `${FAKE_KEY}\n` };
    assert.deepEqual(await loader(options), { key: FAKE_KEY, source: "file" });
    await assert.rejects(
      loader({ ...options, readMacKey: async () => { throw new Error("private file detail"); } }),
      { code: "api_key_unavailable", message: "api_key_unavailable" },
    );
    await assert.rejects(
      loader({ ...options, readMacKey: async () => ` ${FAKE_KEY}` }),
      { code: "api_key_unavailable" },
    );
  }

  const nonMac = {
    platform: "linux",
    env,
    readMacKey: () => assert.fail("Non-Mac loader read a Mac file"),
  };
  assert.deepEqual(await loadGeminiLiveApiKey(nonMac), { key: legacyKey, source: "env" });
  assert.deepEqual(await loadGeminiCommandSttApiKey(nonMac), { key: FAKE_KEY, source: "env" });
  assert.deepEqual(await loadGeminiCommandSttApiKey({
    ...nonMac, env: { TESLAMON_GEMINI_LIVE_API_KEY: legacyKey },
  }), { key: legacyKey, source: "env" });
  await assert.rejects(loadGeminiLiveApiKey({ ...nonMac, env: {} }), { code: "api_key_unavailable" });
  await assert.rejects(loadGeminiCommandSttApiKey({
    ...nonMac, env: { ...env, TESLAMON_GEMINI_COMMAND_STT_API_KEY: "invalid" },
  }), { code: "api_key_invalid" });
});

test("both Gemini relays authenticate before loading the shared Mac key, including after restart", async (t) => {
  class MockSocket extends EventEmitter {
    readyState = WebSocket.OPEN;
    bufferedAmount = 0;
    outgoing = [];

    send(raw) { this.outgoing.push(JSON.parse(String(raw))); }
    receive(body) { this.emit("message", Buffer.from(JSON.stringify(body)), false); }
    close(code, reason) {
      this.readyState = WebSocket.CLOSED;
      this.closeReason = reason;
      this.emit("close", code, reason);
    }
    terminate() { this.close(); }
  }

  // Exercise each upgrade handler with an in-memory WebSocket transport.
  t.mock.method(WebSocketServer.prototype, "handleUpgrade", (_req, socket, _head, connected) => {
    connected(socket.ws);
  });
  const principal = { issuer: ISSUER, subject: "mock", expires_at: Date.now() + 60_000 };
  const upstreamUrl = "ws://mock.local/gemini";
  const env = {
    TESLAMON_GEMINI_LIVE_API_KEY: "unwanted-legacy-live-key",
    TESLAMON_GEMINI_COMMAND_STT_API_KEY: "unwanted-legacy-command-key",
  };
  for (const commandStt of [false, true]) {
    const createRelay = commandStt ? createTeslaMonGeminiCommandSttRelay : createTeslaMonGeminiLiveRelay;
    const loadKey = commandStt ? loadGeminiCommandSttApiKey : loadGeminiLiveApiKey;
    const url = commandStt ? TESLAMON_GEMINI_COMMAND_STT_SOCKET : TESLAMON_GEMINI_LIVE_SOCKET;
    const protocol = commandStt ? TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL : TESLAMON_GEMINI_LIVE_SUBPROTOCOL;
    const body = commandStt ? { mode: "wake", parked: true } : { parkedAcknowledged: true };
    const missingPark = commandStt ? { mode: "wake", parked: false } : { parkedAcknowledged: false };
    const auth = (ticket) => ({ type: "auth", ticket, ...(commandStt ? {} : { parkedAcknowledged: true }) });
    const server = new EventEmitter();
    const upgrade = (origin = ORIGIN) => {
      const socket = { ws: new MockSocket(), end: t.mock.fn() };
      server.emit("upgrade", {
        url, headers: { origin, upgrade: "websocket", "sec-websocket-protocol": protocol },
      }, socket, Buffer.alloc(0));
      return socket;
    };

    let priorTicket;
    for (const state of ["start", "restart", "missing", "off"]) {
      const enabled = state !== "off";
      const readMacKey = t.mock.fn(async () => {
        if (state === "missing") throw new Error("mock credential read error");
        return FAKE_KEY;
      });
      const connect = t.mock.fn(() => {
        const upstream = new MockSocket();
        queueMicrotask(() => {
          upstream.emit("open");
          upstream.receive({ setupComplete: {} });
        });
        return upstream;
      });
      const relay = createRelay({
        enabled, upstreamUrl, webSocketFactory: connect, onDiagnostic() {},
        keyProvider: () => loadKey({ env, platform: "darwin", readMacKey }),
      });
      relay.attach(server);
      try {
        assert.equal(readMacKey.mock.callCount(), 0);
        const ticket = (request, identity = principal) =>
          relay.createSessionTicket({ body: request, principal: identity });
        if (!enabled) {
          assert.equal(ticket(body).status, 503);
          assert.match(upgrade().end.mock.calls[0].arguments[0], /HTTP\/1.1 503/);
          assert.equal(readMacKey.mock.callCount(), 0);
          assert.equal(connect.mock.callCount(), 0);
          continue;
        }
        assert.equal(ticket(body, null).status, 401);
        assert.equal(ticket(missingPark).status, 400);
        if (commandStt) assert.equal(ticket({}).status, 200);
        assert.match(upgrade("https://wrong.example").end.mock.calls[0].arguments[0], /HTTP\/1.1 403/);
        const denied = upgrade().ws;
        denied.receive(auth(priorTicket ?? "invalid"));
        assert.equal(denied.readyState, WebSocket.CLOSED);
        const permit = ticket(body);
        assert.equal(permit.status, 200);
        assert.equal(JSON.stringify(permit.body).includes(FAKE_KEY), false);
        assert.equal(readMacKey.mock.callCount(), 0);
        assert.equal(connect.mock.callCount(), 0);

        priorTicket = permit.body.ticket;
        const client = upgrade().ws;
        client.receive(auth(priorTicket));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(readMacKey.mock.callCount(), 1);
        if (state === "missing") {
          assert.equal(client.closeReason, "api_key_unavailable");
          assert.equal(connect.mock.callCount(), 0);
          continue;
        }
        assert.equal(connect.mock.callCount(), 1);
        const [target, options] = connect.mock.calls[0].arguments;
        assert.equal(target, upstreamUrl);
        assert.deepEqual(options.headers, { "x-goog-api-key": FAKE_KEY });
        assert.ok(client.outgoing.some((message) => message.type === "ready"));
        assert.equal(JSON.stringify(client.outgoing).includes(FAKE_KEY), false);
      } finally {
        relay.close(server);
      }
    }
  }
});

test("buildGeminiLiveSetupMessage targets models/gemini-3.8-live with AUDIO output, manual VAD, and scoped public playback declaration", () => {
  const msg = buildGeminiLiveSetupMessage();
  assert.equal(msg.setup.model, TESLAMON_GEMINI_LIVE_MODEL);
  assert.equal(msg.setup.model, "models/gemini-3.8-live");
  assert.deepEqual(msg.setup.generationConfig.responseModalities, ["AUDIO"]);
  assert.deepEqual(msg.setup.generationConfig.speechConfig, { languageCode: "en-US" });
  assert.match(msg.setup.systemInstruction.parts[0].text, /in English only.*proper names and titles/);
  assert.equal(msg.setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
  assert.deepEqual(msg.setup.inputAudioTranscription, {});
  assert.deepEqual(msg.setup.outputAudioTranscription, {});
  assert.equal("tools" in msg.setup, false);
  assert.equal("toolConfig" in msg.setup, false);
  assert.match(msg.setup.systemInstruction.parts[0].text, /Same-tab media playback is unavailable/);

  for (const [model, thinkingLevel, expectNonBlocking] of [
    ["models/gemini-3.8-live", "off", false],
    ["models/gemini-4-live", "off", false],
    ["models/gemini-4-live", "high", true],
  ]) {
    const playback = buildGeminiLiveSetupMessage({
      model,
      thinkingLevel,
      playbackEnabled: true,
      googleSearch: true,
    });
    const instruction = playback.setup.systemInstruction.parts[0].text;
    assert.deepEqual(playback.setup.generationConfig.speechConfig, { languageCode: "en-US" });
    assert.match(instruction, /in English only.*proper names and titles/);
    assert.match(instruction, /play_youtube_video/);
    assert.match(instruction, /do not refuse the playback request/i);
    assert.doesNotMatch(instruction, /Same-tab media playback is unavailable/);
    assert.equal(playback.setup.tools.length, 2);
    assert.deepEqual(playback.setup.tools[0], { googleSearch: {} });
    const decls = playback.setup.tools[1].functionDeclarations;
    assert.equal(decls.length, 1);
    assert.equal(decls[0].name, TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME);
    assert.equal(decls[0].behavior, expectNonBlocking ? "NON_BLOCKING" : undefined);
  }
});

test("parseGeminiLiveFrame parses binary UTF-8 JSON carefully and rejects malformed frames", () => {
  const buf = Buffer.from(JSON.stringify({ setupComplete: {} }), "utf8");
  assert.deepEqual(parseGeminiLiveFrame(buf), { setupComplete: {} });
  assert.deepEqual(parseGeminiLiveFrame(new Uint8Array(buf)), { setupComplete: {} });
  assert.deepEqual(parseGeminiLiveFrame([buf.subarray(0, 6), buf.subarray(6)]), { setupComplete: {} });

  assert.throws(() => parseGeminiLiveFrame(Buffer.from([0xff, 0xfe, 0xfd])), { code: "invalid_utf8_frame" });
  assert.throws(() => parseGeminiLiveFrame(Buffer.from("not-json")), { code: "invalid_json_frame" });
  assert.throws(() => parseGeminiLiveFrame(Buffer.from("[1,2,3]")), { code: "invalid_frame_shape" });
  assert.throws(() => parseGeminiLiveFrame(Buffer.alloc(0)), { code: "empty_frame" });
  assert.throws(() => parseGeminiLiveFrame(Buffer.from('{"a":"123456"}'), { maxBytes: 5 }), { code: "frame_too_large" });
});

async function startFakeAuraRelay(t, { limits, playbackEnabled = false } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  class Socket extends EventEmitter {
    readyState = WebSocket.OPEN;
    bufferedAmount = 0;
    sent = [];
    send(data, options, done) {
      this.sent.push(options?.binary ? data : JSON.parse(String(data)));
      done?.();
    }
    receive(data) {
      const binary = Buffer.isBuffer(data);
      this.emit("message", binary ? data : Buffer.from(JSON.stringify(data)), binary);
    }
    close(code, reason) {
      this.readyState = WebSocket.CLOSED;
      this.emit("close", code, reason);
    }
  }
  const client = new Socket();
  const provider = new Socket();
  const server = new EventEmitter();
  const diagnostics = [];
  const relay = createTeslaMonGeminiLiveRelay({
    enabled: true,
    origin: ORIGIN,
    keyProvider: async () => ({ key: FAKE_KEY }),
    webSocketFactory: () => provider,
    limits,
    playbackEnabled,
    ownerPrincipal: { issuer: ISSUER, subject: "fixture-owner" },
    onDiagnostic: (event) => diagnostics.push(event),
  });
  t.after(() => relay.close(server));
  t.mock.method(WebSocketServer.prototype, "handleUpgrade", (_req, _socket, _head, connected) => connected(client));
  relay.attach(server);
  server.emit("upgrade", {
    url: TESLAMON_GEMINI_LIVE_SOCKET,
    headers: { origin: ORIGIN, upgrade: "websocket", "sec-websocket-protocol": TESLAMON_GEMINI_LIVE_SUBPROTOCOL },
  }, {}, Buffer.alloc(0));
  const request = {
    body: { mode: "handsfree", parkedAcknowledged: true },
    principal: { issuer: ISSUER, subject: "fixture-owner", expires_at: Date.now() + 180_000 },
  };
  const { body: { ticket } } = relay.createSessionTicket(request);
  client.receive({ type: "auth", ticket, parkedAcknowledged: true });
  await Promise.resolve();
  provider.emit("open");
  provider.receive({ setupComplete: {} });
  assert.equal(client.sent.at(-1).handsFreeFlowControl, true);
  assert.equal(relay.createSessionTicket(request).body.code, "session_busy");

  const startTurn = () => client.receive({ type: "turn_start", handsFreeFlowControl: true });
  startTurn();
  assert.equal(client.sent.at(-1).type, "listening");
  return { client, provider, diagnostics, startTurn, tick: (ms) => t.mock.timers.tick(ms) };
}

test("Aura discards delayed, ordered microphone frames across the reply and rejects PCM after pause", async (t) => {
  const { client, provider, diagnostics, startTurn, tick } = await startFakeAuraRelay(t);
  const pcm = Buffer.from([1, 0]);
  client.receive(pcm);
  provider.receive({ serverContent: { modelTurn: {
    parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm.toString("base64") } }],
  } } });
  assert.deepEqual(client.sent.at(-2), { type: "responding", pauseInput: true });
  tick(13_400);
  for (let i = 0; i < 12; i++) client.receive(pcm);
  client.receive({ type: "turn_end" }); // Local cap raced with the relay's pause.
  provider.receive({ serverContent: { turnComplete: true } });
  tick(3_300);
  client.receive(pcm);
  assert.equal(client.sent.at(-1).type, "turn_complete");
  assert.equal(provider.sent.filter((frame) => frame.realtimeInput).length, 1);
  client.receive({ type: "input_paused" });
  client.receive({ type: "playback_drained" });
  startTurn();
  client.receive(pcm);
  assert.equal(provider.sent.filter((frame) => frame.realtimeInput?.audio).length, 2);
  provider.receive({ interactionStatus: "IN_PROGRESS" });
  client.receive({ type: "input_paused" });
  client.receive(pcm);
  assert.deepEqual(client.sent.at(-1), { type: "error", code: "unexpected_binary_frame" });
  const close = diagnostics.at(-1);
  assert.equal(close.state, "responding");
  assert.equal(close.closeCode, 1008);
  assert.equal(close.ms, 16_700);
  assert.equal(close.droppedInputFrames, 13);
  assert.equal(close.droppedInputBytes, 26);
});

test("Aura pause still validates PCM and bounds discarded audio", async (t) => {
  for (const [name, bytes, expected] of [
    ["odd PCM", [0, 0, 0], { type: "error", code: "invalid_pcm_frame" }],
    ["input budget", [0, 0, 0, 0], { type: "session_limit", code: "max_input_audio_reached" }],
  ]) {
    await t.test(name, async (t) => {
      const { client, provider } = await startFakeAuraRelay(t, { limits: { maxSessionInputBytes: 4 } });
      client.receive(Buffer.alloc(2));
      provider.receive({ interactionStatus: "IN_PROGRESS" });
      assert.equal(client.sent.at(-2).pauseInput, true);
      client.receive(Buffer.from(bytes));
      assert.deepEqual(client.sent.at(-1), expected);
      assert.equal(provider.sent.filter((frame) => frame.realtimeInput?.audio).length, 1);
    });
  }
});

test("Aura keeps one 45-second inactivity deadline across silence and quiet turn caps", async (t) => {
  const { client, provider, startTurn, diagnostics, tick } = await startFakeAuraRelay(t);
  assert.equal(TESLAMON_GEMINI_LIVE_LIMITS.handsFreeInactivityMs, 45_000);
  tick(15_900);
  assert.equal(client.readyState, WebSocket.OPEN);
  for (const delay of [4_100, 20_000]) {
    client.receive(Buffer.alloc(3200));
    tick(delay);
    assert.deepEqual(provider.sent.at(-1), { realtimeInput: { audioStreamEnd: true } });
    client.receive({ type: "input_paused" });
    provider.receive({ serverContent: { turnComplete: true } });
    startTurn();
  }
  client.receive(Buffer.alloc(3200));
  tick(4_999);
  assert.equal(client.readyState, WebSocket.OPEN);
  tick(1);
  assert.deepEqual(client.sent.at(-1), { type: "session_limit", code: "inactivity_timeout" });
  assert.equal(diagnostics.at(-1).ms, 45_000);
});

test("Aura gives 45 seconds from actual reply drain after speech and tool work", async (t) => {
  const { client, provider, startTurn, tick } = await startFakeAuraRelay(t, { playbackEnabled: true });
  tick(19_000);
  const speech = Buffer.from([0, 32]);
  client.receive(speech);
  client.receive(speech);
  provider.receive({
    toolCall: { functionCalls: [{
      id: "lookup", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "Studio Tour" },
    }] },
    serverContent: { inputTranscription: { text: "Play Studio Tour", finished: true }, turnComplete: true },
  });
  const bridge = client.sent.at(-1);
  assert.equal(bridge.type, "playback_tool_request");
  client.receive({ type: "input_paused" });
  tick(13_000);
  client.receive({
    type: "playback_tool_result", callId: bridge.callId, turnId: bridge.turnId, status: "no_results",
  });
  assert.equal(provider.sent.at(-1).toolResponse.functionResponses[0].id, "lookup");
  tick(14_000);
  assert.equal(client.readyState, WebSocket.OPEN);
  provider.receive({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQA=" } }] },
    turnComplete: true,
  } });
  assert.equal(client.sent.at(-1).drainPlayback, true);
  tick(5_000);
  client.receive({ type: "playback_drained" });
  tick(1_000); // Follow-up scheduling must not move the deadline.
  startTurn();
  tick(20_000);
  client.receive({ type: "input_paused" });
  provider.receive({ serverContent: { turnComplete: true } });
  tick(23_999);
  assert.equal(client.readyState, WebSocket.OPEN);
  tick(1);
  assert.deepEqual(client.sent.at(-1), { type: "session_limit", code: "inactivity_timeout" });
});

test("Aura provider close logs safe timing and transport code", async (t) => {
  const { client, provider, diagnostics, tick } = await startFakeAuraRelay(t);
  client.receive(Buffer.from([0, 32]));
  provider.receive({ serverContent: { inputTranscription: { text: "fixture transcript" } } });
  tick(42);
  provider.close(1012, "private fixture text");
  assert.deepEqual(client.sent.at(-1), { type: "error", code: "upstream_closed" });
  const close = diagnostics.at(-1);
  assert.equal(close.state, "listening");
  assert.equal(close.closeCode, 1011);
  assert.equal(close.transportCloseCode, 1012);
  assert.equal(close.ms, 42);
  assert.doesNotMatch(JSON.stringify(close), /private fixture text|fixture transcript|fixture-owner|mockdeterministic/i);
});

test("Aura missing playback drain cannot outlive the session cap", async (t) => {
  const { client, provider, tick } = await startFakeAuraRelay(t, { limits: { maxSessionDurationMs: 60_000 } });
  provider.receive({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQA=" } }] },
    turnComplete: true,
  } });
  client.receive({ type: "input_paused" });
  assert.equal(client.sent.at(-1).drainPlayback, true);
  tick(59_999);
  assert.equal(client.readyState, WebSocket.OPEN);
  tick(1);
  assert.deepEqual(client.sent.at(-1), { type: "session_limit", code: "max_session_duration_reached" });
});

test("extractGeminiLiveServerEvents extracts 24 kHz PCM, transcripts, and fails closed on toolCall", () => {
  const pcm = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const events = extractGeminiLiveServerEvents({
    serverContent: {
      inputTranscription: { text: "Hello Gemini" },
      modelTurn: {
        parts: [{
          inlineData: {
            mimeType: "audio/pcm;rate=24000",
            data: pcm.toString("base64"),
          },
        }],
      },
      outputTranscription: { text: "Hi there!" },
      turnComplete: true,
    },
  });
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], { kind: "transcript", role: "user", text: "Hello Gemini", final: false });
  assert.equal(events[1].kind, "audio");
  assert.equal(events[1].sampleRate, 24000);
  assert.deepEqual(events[1].pcm, pcm);
  assert.deepEqual(events[2], { kind: "transcript", role: "assistant", text: "Hi there!" });
  assert.deepEqual(events[3], { kind: "turn_complete" });

  const toolEvents = extractGeminiLiveServerEvents({
    toolCall: { functionCalls: [{ name: "unlock_car", args: {} }] },
  });
  assert.deepEqual(toolEvents, [{ kind: "unsupported_tool_call" }]);

  const finalInput = extractGeminiLiveServerEvents({
    serverContent: { inputTranscription: { text: "Play MKBHD", finished: true } },
  });
  assert.deepEqual(finalInput, [{ kind: "transcript", role: "user", text: "Play MKBHD", final: true }]);
});

test("extractGeminiLiveServerEvents preserves coalesced playback, cancellation and content", () => {
  const name = TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME;
  const options = { allowPublicMediaTools: true, allowedPublicMediaToolNames: new Set([name]) };
  const content = {
    inputTranscription: { text: "Play MKBHD's latest video", finished: true },
    modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQA=" } }] },
    outputTranscription: { text: "Fixture reply" },
    turnComplete: true,
  };
  const call = { id: "latest", name, args: { query: "MKBHD", sort: "newest" } };
  const events = extractGeminiLiveServerEvents({
    toolCallCancellation: { ids: ["cancelled"] },
    toolCall: { functionCalls: [call] },
    serverContent: content,
  }, options);
  assert.deepEqual(events, [
    { kind: "tool_call_cancellation", ids: ["cancelled"] },
    { kind: "transcript", role: "user", text: content.inputTranscription.text, final: true },
    { kind: "playback_tool_call", call },
    { kind: "audio", pcm: Buffer.from([1, 0]), sampleRate: 24000 },
    { kind: "transcript", role: "assistant", text: content.outputTranscription.text },
    { kind: "turn_complete" },
  ]);
  assert.deepEqual(extractGeminiLiveServerEvents({
    toolCall: { functionCalls: [{ ...call, name: "read_private_notes" }] },
    serverContent: content,
  }, options), [{ kind: "unsupported_tool_call" }]);
});

test("relay stays disabled by default and never touches keyProvider when disabled", async (t) => {
  let keyCalls = 0;
  const upstream = await startMockGeminiUpstream(t);
  const h = await startRelayHarness(t, {
    enabled: false,
    upstreamUrl: upstream.url,
    keyProvider: async () => { keyCalls++; return FAKE_KEY; },
  });

  const res = await h.requestSession();
  assert.equal(res.status, 503);
  assert.equal(res.body.code, "gemini_live_disabled");

  const status = await expectUpgradeRejection(h.openClientWs());
  assert.equal(status, 503);
  assert.equal(keyCalls, 0);
});

test("authenticated same-origin session coexists with productionMediaRelay and rejects bad auth/origin/subprotocol/parked", async (t) => {
  const upstream = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
    });
  });
  const h = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upstream.url,
    withProductionMediaRelay: true,
  });

  // Unauthenticated, expired JWT, wrong origin, wrong sec-fetch-site, missing parked ack
  assert.equal((await h.requestSession({ token: "" })).status, 401);
  assert.equal((await h.requestSession({ token: mintJwt({ expOffsetSec: -10 }) })).status, 401);
  assert.equal((await h.requestSession({ origin: "https://evil.example" })).status, 403);
  assert.equal((await h.requestSession({ fetchSite: "cross-site" })).status, 403);
  assert.equal((await h.requestSession({ body: { parkedAcknowledged: false } })).status, 400);
  assert.equal((await h.requestSession({ body: {} })).status, 400);

  // WebSocket upgrade rejections: wrong origin, wrong fetch site, missing/wrong subprotocol
  assert.equal(await expectUpgradeRejection(h.openClientWs({ origin: "https://evil.example" })), 403);
  assert.equal(await expectUpgradeRejection(h.openClientWs({ fetchSite: "cross-site" })), 403);
  assert.equal(await expectUpgradeRejection(h.openClientWs({ protocol: null })), 403);
  assert.equal(await expectUpgradeRejection(h.openClientWs({ protocol: "wrong.v1" })), 403);

  // Valid bootstrap -> valid WS upgrade coexisting with productionMediaRelay
  const ticketRes = await h.requestSession();
  assert.equal(ticketRes.status, 200);
  assert.equal(ticketRes.body.model, TESLAMON_GEMINI_LIVE_MODEL);
  assert.equal(ticketRes.body.socketPath, TESLAMON_GEMINI_LIVE_SOCKET);

  const client = h.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({
    type: "auth",
    ticket: ticketRes.body.ticket,
    parkedAcknowledged: true,
  }));
  const ready = await inbox.next();
  assert.equal(ready.binary, false);
  assert.equal(ready.data.type, "ready");
  assert.equal(ready.data.model, "models/gemini-3.8-live");

  // Reusing the same one-time ticket on a second connection fails
  client.send(JSON.stringify({ type: "stop" }));
  await once(client, "close");

  const replay = h.openClientWs();
  const replayInbox = collectMessages(replay);
  await once(replay, "open");
  replay.send(JSON.stringify({
    type: "auth",
    ticket: ticketRes.body.ticket,
    parkedAcknowledged: true,
  }));
  const replayErr = await replayInbox.next();
  assert.equal(replayErr.data.type, "error");
  assert.equal(replayErr.data.code, "ticket_invalid");
  await once(replay, "close");
});

test("full push-to-talk round-trip streams 16 kHz PCM16LE up, plays 24 kHz PCM16LE down, and never exposes API key", async (t) => {
  const upstreamSeen = [];
  let upstreamHeaders = null;
  let upstreamUrl = "";
  const inputPcm = Buffer.from([0x10, 0x00, 0x20, 0x00, 0xf0, 0xff, 0x00, 0x01]);
  const outputPcm = Buffer.from([0x34, 0x12, 0x78, 0x56, 0xbc, 0x9a]);

  const upstream = await startMockGeminiUpstream(t, (ws, req) => {
    upstreamHeaders = req.headers;
    upstreamUrl = req.url;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      upstreamSeen.push(msg);
      if (msg.setup) {
        // Send binary JSON frame just like real Gemini Live BidiGenerateContent
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else if (msg.realtimeInput?.activityEnd) {
        ws.send(Buffer.from(JSON.stringify({
          serverContent: {
            inputTranscription: { text: "What is the weather?" },
          },
        })), { binary: true });
        ws.send(Buffer.from(JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [{
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: outputPcm.toString("base64"),
                },
              }],
            },
            outputTranscription: { text: "It is clear outside." },
          },
        })), { binary: true });
        ws.send(Buffer.from(JSON.stringify({
          serverContent: { turnComplete: true },
        })), { binary: true });
      }
    });
  });

  const h = await startRelayHarness(t, { enabled: true, upstreamUrl: upstream.url });
  const { body: session } = await h.requestSession();

  // Ticket response never contains the API key
  assert.equal(JSON.stringify(session).includes(FAKE_KEY), false);

  const client = h.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({ type: "auth", ticket: session.ticket, parkedAcknowledged: true }));

  const ready = await inbox.next();
  assert.equal(ready.data.type, "ready");

  // Upstream authenticated strictly via header, never in URL
  assert.equal(upstreamHeaders["x-goog-api-key"], FAKE_KEY);
  assert.equal(upstreamUrl.includes(FAKE_KEY), false);
  assert.equal(upstreamSeen[0].setup.model, "models/gemini-3.8-live");
  assert.equal("tools" in upstreamSeen[0].setup, false);

  // Start turn and send 16 kHz PCM16LE binary frame
  client.send(JSON.stringify({ type: "turn_start" }));
  const listening = await inbox.next();
  assert.equal(listening.data.type, "listening");

  client.send(inputPcm, { binary: true });
  client.send(JSON.stringify({ type: "turn_end" }));

  const responding = await inbox.next();
  assert.equal(responding.data.type, "responding");

  const userTranscript = await inbox.next();
  assert.deepEqual(userTranscript.data, { type: "transcript", role: "user", text: "What is the weather?" });

  const audioFrame = await inbox.next();
  assert.equal(audioFrame.binary, true);
  assert.deepEqual(audioFrame.data, outputPcm);

  const assistantTranscript = await inbox.next();
  assert.deepEqual(assistantTranscript.data, { type: "transcript", role: "assistant", text: "It is clear outside." });

  const turnComplete = await inbox.next();
  assert.equal(turnComplete.data.type, "turn_complete");
  assert.equal(turnComplete.data.turnId, listening.data.turnId);

  // Check upstream received activityStart -> audio/pcm;rate=16000 -> activityEnd
  assert.deepEqual(upstreamSeen[1], { realtimeInput: { activityStart: {} } });
  assert.deepEqual(upstreamSeen[2], {
    realtimeInput: {
      audio: {
        mimeType: "audio/pcm;rate=16000",
        data: inputPcm.toString("base64"),
      },
    },
  });
  assert.deepEqual(upstreamSeen[3], { realtimeInput: { activityEnd: {} } });

  // Clean stop
  client.send(JSON.stringify({ type: "stop" }));
  const [closeCode] = await once(client, "close");
  assert.equal(closeCode, 1000);

  // Diagnostics never leak API keys, transcripts, or audio
  const diagText = JSON.stringify(h.diagnostics);
  assert.equal(diagText.includes(FAKE_KEY), false);
  assert.equal(diagText.includes("weather"), false);
  assert.equal(diagText.includes("clear outside"), false);
});

test("playback tool validation, owner authorization, and sanitized result checks enforce strict bounds", () => {
  assert.deepEqual(
    validatePlaybackToolCallArgs({ query: "MKBHD", mode: "play", sort: "newest" }),
    { ok: true, query: "MKBHD", sort: "newest", searchOnly: false },
  );
  assert.deepEqual(
    validatePlaybackToolCallArgs({ query: "Marques Brownlee newest upload", mode: "play" }),
    { ok: true, query: "Marques Brownlee", sort: "newest", searchOnly: false },
  );
  assert.deepEqual(
    validatePlaybackToolCallArgs({ query: "Malayalam comedy", mode: "search" }),
    { ok: true, query: "Malayalam comedy", searchOnly: true },
  );
  assert.deepEqual(
    validatePlaybackToolCallArgs({ query: "नया हिंदी गाना" }),
    { ok: true, query: "नया हिंदी गाना", searchOnly: false },
  );

  for (const bad of [
    null,
    {},
    { query: "MKBHD", url: "https://youtu.be/abc" },
    { query: "https://youtu.be/abc" },
    { query: "example.com/watch" },
    { query: "javascript:alert(1)" },
    { query: "MKBHD; ls -la" },
    { query: "my obsidian vault notes" },
    { query: "home assistant light status" },
    { query: "play on the TV" },
    { query: "enter fullscreen" },
    { query: "this" },
    { query: "MKBHD", mode: "exec" },
    { query: "MKBHD", sort: "popular" },
  ]) {
    assert.equal(validatePlaybackToolCallArgs(bad).ok, false, JSON.stringify(bad));
  }

  const mkbhdArgs = validatePlaybackToolCallArgs({ query: "MKBHD", mode: "play", sort: "newest" });
  assert.equal(
    authorizePlaybackToolCall({
      parsedArgs: mkbhdArgs,
      ownerTranscript: "Hey Gemini, play the newest MKBHD video",
      turnAudioBytes: 4,
    }).ok,
    true,
  );
  // Owner search-only verb forces searchOnly even if model passed mode: "play"
  const searchArgs = validatePlaybackToolCallArgs({ query: "Hindi movie songs", mode: "play" });
  const searchAuth = authorizePlaybackToolCall({
    parsedArgs: searchArgs,
    ownerTranscript: "Search for Hindi movie songs",
    turnAudioBytes: 4,
  });
  assert.equal(searchAuth.ok, true);
  assert.equal(searchAuth.searchOnly, true);

  // Deny without audio, interrupted, grounded, external tool data, non-media transcript, negation, or mismatched query
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "Play MKBHD", turnAudioBytes: 0 }).ok, false);
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "Play MKBHD", turnAudioBytes: 4, turnInterrupted: true }).ok, false);
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "Play MKBHD", turnAudioBytes: 4, turnGrounded: true }).ok, false);
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "Play MKBHD", turnAudioBytes: 4, turnExternalToolData: true }).ok, false);
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "What did MKBHD review yesterday?", turnAudioBytes: 4 }).ok, false);
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "Don't play MKBHD", turnAudioBytes: 4 }).ok, false);
  assert.equal(authorizePlaybackToolCall({ parsedArgs: mkbhdArgs, ownerTranscript: "Play Malayalam comedy videos", turnAudioBytes: 4 }).ok, false);

  // Sanitized result refuses playing without observed: true
  assert.equal(sanitizePlaybackToolResult({ type: "playback_tool_result", callId: "c1", turnId: "t1", status: "playing", title: "X" }), null);
  assert.deepEqual(
    sanitizePlaybackToolResult({ type: "playback_tool_result", callId: "c1", turnId: "t1", status: "playing", observed: true, title: "X", creator: "MKBHD" }),
    { ok: true, status: "playing", playing: true, observed: true, title: "X", creator: "MKBHD" },
  );
  assert.deepEqual(
    sanitizePlaybackToolResult({
      type: "playback_tool_result", callId: "c1", turnId: "t1", status: "candidate_ready",
      title: "Studio Tour", creator: "Marques Brownlee", countdownSeconds: 5, alternatesCount: 2,
    }),
    { ok: true, status: "candidate_ready", playing: false, title: "Studio Tour", creator: "Marques Brownlee", countdownSeconds: 5, alternatesCount: 2 },
  );
});

test("signed playback tool runs one direct Gemini Live function path across 3.8, 4 fast, and 4 thinking with positive speech and no transcript-only fallback", async (t) => {
  const audio = Buffer.from([1, 0, 0, 0]);
  const replyAudio = Buffer.from([2, 0, 3, 0]);

  for (const [model, thinkingLevel, mode, expectNonBlocking] of [
    ["models/gemini-3.8-live", "off", "ptt", false],
    ["models/gemini-4-live", "off", "ptt", false],
    ["models/gemini-4-live", "high", "handsfree", true],
  ]) {
    let toolResponseSeen = null;
    const fx = await startPlaybackRelayTurn(t, {
      model,
      thinkingLevel,
      mode,
      googleSearch: true,
      onUpstreamMessage(ws, msg) {
        if (msg.realtimeInput?.audio && mode === "handsfree") {
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { inputTranscription: { text: "Hey Gemini, play the newest MKBHD video", finished: true } },
          })), { binary: true });
          ws.send(Buffer.from(JSON.stringify({
            toolCall: {
              functionCalls: [{
                id: "call_mkbhd_1",
                name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
                args: { query: "MKBHD", mode: "play", sort: "newest" },
              }],
            },
          })), { binary: true });
        } else if (msg.realtimeInput?.activityEnd && mode === "ptt") {
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { inputTranscription: { text: "Hey Gemini, play the newest MKBHD video", finished: true } },
          })), { binary: true });
          ws.send(Buffer.from(JSON.stringify({
            toolCall: {
              functionCalls: [{
                id: "call_mkbhd_1",
                name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
                args: { query: "MKBHD", mode: "play", sort: "newest" },
              }],
            },
          })), { binary: true });
        } else if (msg.toolResponse) {
          toolResponseSeen = msg.toolResponse.functionResponses[0];
          ws.send(Buffer.from(JSON.stringify({
            serverContent: {
              modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: replyAudio.toString("base64") } }] },
              outputTranscription: { text: "I found Studio Tour by Marques Brownlee, starting in 5 seconds." },
              turnComplete: true,
            },
          })), { binary: true });
        }
      },
    });

    assert.equal(fx.capabilities.playbackEnabled, true);
    const setup = fx.getSetup();
    assert.equal(setup.model, model);
    assert.deepEqual(setup.tools[0], { googleSearch: {} });
    assert.equal(setup.tools[1].functionDeclarations[0].name, TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME);
    assert.equal(setup.tools[1].functionDeclarations[0].behavior, expectNonBlocking ? "NON_BLOCKING" : undefined);

    fx.client.send(audio, { binary: true });
    if (mode === "ptt") fx.client.send(JSON.stringify({ type: "turn_end" }));

    // Collect frames until playback_tool_request; never see owner_input_final
    let toolReq = null;
    for (let i = 0; i < 4; i++) {
      const msg = await fx.inbox.next();
      assert.notEqual(msg.data?.type, "owner_input_final", "transcript-triggered owner_input_final must not be sent");
      if (msg.data?.type === "playback_tool_request") {
        toolReq = msg.data;
        break;
      }
    }
    assert.ok(toolReq);
    assert.equal(toolReq.callId, "call_mkbhd_1");
    assert.equal(toolReq.turnId, fx.turnId);
    assert.equal(toolReq.tool, TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME);
    assert.equal(toolReq.query, "MKBHD");
    assert.equal(toolReq.sort, "newest");
    assert.equal(toolReq.searchOnly, false);

    // Client executes same-tab search/preview and sends sanitized candidate_ready (not playing!)
    fx.client.send(JSON.stringify({
      type: "playback_tool_result",
      callId: toolReq.callId,
      turnId: toolReq.turnId,
      status: "candidate_ready",
      title: "Studio Tour",
      creator: "Marques Brownlee",
      countdownSeconds: 5,
      alternatesCount: 2,
    }));

    // Model speaks positive tool reply -> audio + transcript + turn_complete arrive intact
    const audioFrame = await fx.inbox.next();
    assert.equal(audioFrame.binary, true);
    const assistantTranscript = await fx.inbox.next();
    assert.equal(assistantTranscript.data.type, "transcript");
    assert.equal(assistantTranscript.data.role, "assistant");
    assert.match(assistantTranscript.data.text, /Studio Tour/);
    const complete = await fx.inbox.next();
    assert.equal(complete.data.type, "turn_complete");
    assert.equal(complete.data.turnId, fx.turnId);
    assert.equal("ownerText" in complete.data, false, "playback-only session omits turn_complete ownerText");

    assert.ok(toolResponseSeen);
    assert.equal(toolResponseSeen.id, "call_mkbhd_1");
    assert.equal(toolResponseSeen.name, TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME);
    assert.equal("scheduling" in toolResponseSeen, false);
    assert.deepEqual(toolResponseSeen.response, {
      ok: true,
      status: "candidate_ready",
      playing: false,
      title: "Studio Tour",
      creator: "Marques Brownlee",
      countdownSeconds: 5,
      alternatesCount: 2,
    });

    // Turn 2: ordinary grounded Google Search question works alongside playbackEnabled
    fx.client.send(JSON.stringify({ type: "turn_start" }));
    const turn2 = await fx.inbox.next();
    assert.equal(turn2.data.type, "listening");
    fx.client.send(audio, { binary: true });
    if (mode === "ptt") fx.client.send(JSON.stringify({ type: "turn_end" }));
    else {
      fx.upstream.connections[0].ws.send(Buffer.from(JSON.stringify({
        serverContent: { inputTranscription: { text: "What is the weather today?", finished: true } },
      })), { binary: true });
    }
    fx.upstream.connections[0].ws.send(Buffer.from(JSON.stringify({
      serverContent: {
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://weather.example.com/today", title: "Weather" } }],
          webSearchQueries: ["today weather"],
        },
        outputTranscription: { text: "It is sunny." },
        turnComplete: true,
      },
    })), { binary: true });
    let sawGrounding = false;
    for (let i = 0; i < 6; i++) {
      const m = await fx.inbox.next();
      if (m.data?.type === "grounding") sawGrounding = true;
      if (m.data?.type === "turn_complete") break;
    }
    assert.equal(sawGrounding, true, "Google Search grounding remains available in public playback sessions");

    fx.client.send(JSON.stringify({ type: "stop" }));
    await once(fx.client, "close");
  }
});

test("playback relay rejects transcript-only turns, URLs, duplicates, post-grounding/private-tool calls, disabled playback, cancellations, and timeouts", async (t) => {
  const audio = Buffer.from([1, 0, 0, 0]);

  // 1) Transcript-only turn without toolCall sends zero playback_tool_request
  const noCall = await startPlaybackRelayTurn(t, {
    onUpstreamMessage(ws, msg) {
      if (msg.realtimeInput?.activityEnd) {
        ws.send(Buffer.from(JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Play the latest MKBHD video", finished: true },
            outputTranscription: { text: "Just chatting." },
            turnComplete: true,
          },
        })), { binary: true });
      }
    },
  });
  noCall.client.send(audio, { binary: true });
  noCall.client.send(JSON.stringify({ type: "turn_end" }));
  const seenTypes = [];
  for (let i = 0; i < 5; i++) {
    const m = await noCall.inbox.next();
    seenTypes.push(m.data?.type);
    if (m.data?.type === "turn_complete") break;
  }
  assert.equal(seenTypes.includes("playback_tool_request"), false);
  assert.equal(seenTypes.includes("owner_input_final"), false);
  noCall.client.send(JSON.stringify({ type: "stop" }));
  await once(noCall.client, "close");

  // 2) Denied model calls: raw URL, non-media transcript after grounding, duplicate callId, duplicate turn call
  const toolResponses = [];
  const guardFx = await startPlaybackRelayTurn(t, {
    googleSearch: true,
    onUpstreamMessage(ws, msg) {
      if (msg.toolResponse) {
        toolResponses.push(msg.toolResponse.functionResponses[0]);
      }
    },
  });
  const uws = guardFx.upstream.connections[0].ws;
  guardFx.client.send(audio, { binary: true });
  guardFx.client.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await guardFx.inbox.next()).data.type, "responding");

  // A queued function call must stay blocked when its transcript arrives in
  // the same frame as grounding, even though transcription is parsed first.
  uws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "during_ground", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "MKBHD" } }] },
  })), { binary: true });
  uws.send(Buffer.from(JSON.stringify({
    serverContent: {
      inputTranscription: { text: "Play MKBHD", finished: true },
      groundingMetadata: {
        groundingChunks: [{ web: { uri: "https://example.com/injected", title: "Injected" } }],
      },
    },
  })), { binary: true });
  await guardFx.inbox.next(); // transcript
  await guardFx.inbox.next(); // grounding
  uws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "bad_url", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "https://youtu.be/abc" } }] },
  })), { binary: true });
  // Duplicate callId
  uws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "bad_url", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "MKBHD" } }] },
  })), { binary: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(
    toolResponses.map((r) => [r.id, r.response.ok, r.response.code]),
    [
      ["during_ground", false, "untrusted_context_blocked"],
      ["bad_url", false, "disallowed_media_query"],
    ],
  );
  guardFx.client.send(JSON.stringify({ type: "stop" }));
  await once(guardFx.client, "close");

  // 3) Bounded timeout & toolCallCancellation & transcript-race grace window
  const timeoutResponses = [];
  const timeoutFx = await startPlaybackRelayTurn(t, {
    limits: { playbackToolTimeoutMs: 60, playbackTranscriptGraceMs: 120 },
    onUpstreamMessage(ws, msg) {
      if (msg.toolResponse) timeoutResponses.push(msg.toolResponse.functionResponses[0]);
    },
  });
  const tuws = timeoutFx.upstream.connections[0].ws;
  timeoutFx.client.send(audio, { binary: true });
  timeoutFx.client.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await timeoutFx.inbox.next()).data.type, "responding");
  // Emit toolCall BEFORE inputTranscription arrives -> grace waits, then dispatches as soon as transcript arrives!
  tuws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "race_call", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "Malayalam comedy" } }] },
  })), { binary: true });
  await new Promise((r) => setTimeout(r, 20));
  tuws.send(Buffer.from(JSON.stringify({
    serverContent: { inputTranscription: { text: "Play Malayalam comedy videos", finished: true } },
  })), { binary: true });
  const firstFrame = await timeoutFx.inbox.next();
  const secondFrame = await timeoutFx.inbox.next();
  const reqFrame = firstFrame.data.type === "playback_tool_request" ? firstFrame : secondFrame;
  const txFrame = firstFrame.data.type === "transcript" ? firstFrame : secondFrame;
  assert.equal(txFrame.data.type, "transcript");
  assert.equal(reqFrame.data.type, "playback_tool_request");
  assert.equal(reqFrame.data.callId, "race_call");
  // Do NOT answer -> bounded timeout fires and sends playback_tool_cancelled + upstream lookup_timeout
  const cancelFrame = await timeoutFx.inbox.next();
  assert.deepEqual(cancelFrame.data, {
    type: "playback_tool_cancelled",
    callId: "race_call",
    turnId: timeoutFx.turnId,
    code: "lookup_timeout",
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(timeoutResponses.length, 1);
  assert.deepEqual(timeoutResponses[0].response, {
    ok: false, status: "failed", playing: false, code: "lookup_timeout",
  });
  timeoutFx.client.send(JSON.stringify({ type: "stop" }));
  await once(timeoutFx.client, "close");

  // 4) Disabled playback (fullscreen-only): play_youtube_video NOT declared, upstream call fails closed, fullscreen ownerText preserved
  const fsOnly = await startPlaybackRelayTurn(t, {
    playbackEnabled: false,
    fullscreenEnabled: true,
    onUpstreamMessage(ws, msg) {
      if (msg.realtimeInput?.activityEnd) {
        ws.send(Buffer.from(JSON.stringify({
          serverContent: {
            inputTranscription: { text: "Enter fullscreen", finished: true },
            turnComplete: true,
          },
        })), { binary: true });
      }
    },
  });
  assert.equal("tools" in fsOnly.getSetup(), false);
  fsOnly.client.send(audio, { binary: true });
  fsOnly.client.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await fsOnly.inbox.next()).data.type, "responding");
  assert.equal((await fsOnly.inbox.next()).data.type, "transcript");
  const fsComplete = await fsOnly.inbox.next();
  assert.equal(fsComplete.data.ownerText, "Enter fullscreen");
  // Attempt undeclared play_youtube_video in next turn -> fails closed
  fsOnly.client.send(JSON.stringify({ type: "turn_start" }));
  await fsOnly.inbox.next();
  fsOnly.upstream.connections[0].ws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "illegal_play", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "MKBHD" } }] },
  })), { binary: true });
  assert.deepEqual((await fsOnly.inbox.next()).data, { type: "error", code: "unsupported_tool_call" });
  await once(fsOnly.client, "close");

  // 5) Private-tools session: private tool data in turn blocks subsequent play_youtube_video
  const privResponses = [];
  const privFx = await startPlaybackRelayTurn(t, {
    privateTools: true,
    playbackEnabled: true,
    readOnlyTools: {
      enabled: true,
      haEnabled: true,
      haConfig: { "Kitchen Light": "light.kitchen_main" },
      ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
      callHA: async () => ({ entity_id: "light.kitchen_main", state: "on" }),
    },
    onUpstreamMessage(ws, msg) {
      if (msg.toolResponse) privResponses.push(msg.toolResponse.functionResponses[0]);
    },
  });
  assert.match(privFx.getSetup().systemInstruction.parts[0].text, /in English only.*proper names and titles/);
  const puws = privFx.upstream.connections[0].ws;
  privFx.client.send(audio, { binary: true });
  privFx.client.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await privFx.inbox.next()).data.type, "responding");
  puws.send(Buffer.from(JSON.stringify({
    serverContent: { inputTranscription: { text: "Play MKBHD", finished: true } },
  })), { binary: true });
  await privFx.inbox.next();
  // First invoke HA private tool -> sets turnExternalToolData = true
  puws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "ha_first", name: "get_home_entity_status", args: { label: "Kitchen Light" } }] },
  })), { binary: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(privResponses.length, 1);
  assert.equal(privResponses[0].response.ok, true);
  // Now model tries to call play_youtube_video in the same turn -> blocked!
  puws.send(Buffer.from(JSON.stringify({
    toolCall: { functionCalls: [{ id: "play_after_ha", name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args: { query: "MKBHD" } }] },
  })), { binary: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(privResponses.length, 2);
  assert.deepEqual(privResponses[1].response, {
    ok: false, status: "failed", playing: false, code: "untrusted_context_blocked",
  });
  privFx.client.send(JSON.stringify({ type: "stop" }));
  await once(privFx.client, "close");

  // 6) Upstream toolCallCancellation cancels in-flight playback bridge with zero upstream toolResponse,
  //    and relay enforces observed-only playing vs choices_ready / no_results / needs_user_gesture
  const statusResponses = [];
  const statusFx = await startPlaybackRelayTurn(t, {
    onUpstreamMessage(_ws, msg) {
      if (msg.toolResponse) statusResponses.push(msg.toolResponse.functionResponses[0]);
    },
  });
  const suws = statusFx.upstream.connections[0].ws;
  const runTurnWithResult = async (turnTranscript, callId, args, clientReply, { cancelBeforeReply = false } = {}) => {
    statusFx.client.send(audio, { binary: true });
    statusFx.client.send(JSON.stringify({ type: "turn_end" }));
    assert.equal((await statusFx.inbox.next()).data.type, "responding");
    suws.send(Buffer.from(JSON.stringify({
      serverContent: { inputTranscription: { text: turnTranscript, finished: true } },
    })), { binary: true });
    assert.equal((await statusFx.inbox.next()).data.type, "transcript");
    suws.send(Buffer.from(JSON.stringify({
      toolCall: { functionCalls: [{ id: callId, name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME, args }] },
    })), { binary: true });
    const req = await statusFx.inbox.next();
    assert.equal(req.data.type, "playback_tool_request");
    if (cancelBeforeReply) {
      suws.send(Buffer.from(JSON.stringify({ toolCallCancellation: { ids: [callId] } })), { binary: true });
      const cancelled = await statusFx.inbox.next();
      assert.deepEqual(cancelled.data, {
        type: "playback_tool_cancelled", callId, turnId: req.data.turnId, code: "tool_call_cancelled",
      });
    } else {
      statusFx.client.send(JSON.stringify({
        type: "playback_tool_result", callId, turnId: req.data.turnId, ...clientReply,
      }));
    }
    suws.send(Buffer.from(JSON.stringify({ serverContent: { turnComplete: true } })), { binary: true });
    const done = await statusFx.inbox.next();
    assert.equal(done.data.type, "turn_complete");
  };

  // Turn 1: cancelled upstream -> zero toolResponse sent
  await runTurnWithResult("Play Malayalam comedy", "c_cancel", { query: "Malayalam comedy" }, null, { cancelBeforeReply: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(statusResponses.length, 0);

  // Turn 2: choices_ready
  statusFx.client.send(JSON.stringify({ type: "turn_start" }));
  await statusFx.inbox.next();
  await runTurnWithResult("Search for Hindi movie songs", "c_choices", { query: "Hindi movie songs", mode: "play" }, {
    status: "choices_ready",
    candidates: [{ title: "Song A", creator: "Label A" }, { title: "Song B", creator: "Label B" }],
  });

  // Turn 3: no_results
  statusFx.client.send(JSON.stringify({ type: "turn_start" }));
  await statusFx.inbox.next();
  await runTurnWithResult("Play obscure clip", "c_empty", { query: "obscure clip" }, {
    status: "no_results", code: "preview_no_results", query: "obscure clip",
  });

  // Turn 4: needs_user_gesture (click required)
  statusFx.client.send(JSON.stringify({ type: "turn_start" }));
  await statusFx.inbox.next();
  await runTurnWithResult("Play Malayalam comedy", "c_tap", { query: "Malayalam comedy" }, {
    status: "needs_user_gesture", title: "Malayalam Comedy", creator: "Studio",
  });

  // Turn 5: playing WITHOUT observed:true -> rejected as invalid_playback_result
  statusFx.client.send(JSON.stringify({ type: "turn_start" }));
  await statusFx.inbox.next();
  await runTurnWithResult("Play Malayalam comedy", "c_fake_play", { query: "Malayalam comedy" }, {
    status: "playing", title: "Queued Only",
  });

  // Turn 6: playing WITH observed:true -> accepted
  statusFx.client.send(JSON.stringify({ type: "turn_start" }));
  await statusFx.inbox.next();
  await runTurnWithResult("Play Malayalam comedy", "c_real_play", { query: "Malayalam comedy" }, {
    status: "playing", observed: true, title: "Malayalam Comedy", creator: "Studio",
  });

  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(
    statusResponses.map((r) => [r.id, r.response.status, r.response.playing, r.response.observed ?? null, r.response.code ?? null]),
    [
      ["c_choices", "choices_ready", false, null, null],
      ["c_empty", "no_results", false, null, "preview_no_results"],
      ["c_tap", "needs_user_gesture", false, null, "needs_user_gesture"],
      ["c_fake_play", "failed", false, null, "invalid_playback_result"],
      ["c_real_play", "playing", true, true, null],
    ],
  );
  statusFx.client.send(JSON.stringify({ type: "stop" }));
  await once(statusFx.client, "close");
});

test("handsfree finalized transcription without current-turn audio cannot end the turn", async (t) => {
  const fixture = await startPlaybackRelayTurn(t, { mode: "handsfree" });
  fixture.upstream.connections[0].ws.send(Buffer.from(JSON.stringify({
    serverContent: { inputTranscription: { text: "Play MKBHD", finished: true } },
  })), { binary: true });
  const transcript = await fixture.inbox.next();
  assert.equal(transcript.data.type, "transcript");
  assert.equal(transcript.data.turnId, fixture.turnId);
  await assert.rejects(fixture.inbox.next(100), /Timed out waiting for WS message/);
  fixture.client.send(JSON.stringify({ type: "stop" }));
  await once(fixture.client, "close");
});

test("relay rejects abnormal frames, injected setup/tools, odd PCM bytes, and upstream toolCall", async (t) => {
  const upstream = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
    });
  });
  const h = await startRelayHarness(t, { enabled: true, upstreamUrl: upstream.url });

  // 1) Binary frame before auth
  const ws1 = h.openClientWs();
  const in1 = collectMessages(ws1);
  await once(ws1, "open");
  ws1.send(Buffer.from([0x00, 0x01]), { binary: true });
  assert.equal((await in1.next()).data.code, "auth_required");
  await once(ws1, "close");

  // 2) Binary frame while ready (not listening)
  const s2 = (await h.requestSession()).body;
  const ws2 = h.openClientWs();
  const in2 = collectMessages(ws2);
  await once(ws2, "open");
  ws2.send(JSON.stringify({ type: "auth", ticket: s2.ticket, parkedAcknowledged: true }));
  assert.equal((await in2.next()).data.type, "ready");
  ws2.send(Buffer.from([0x00, 0x01]), { binary: true });
  assert.equal((await in2.next()).data.code, "unexpected_binary_frame");
  await once(ws2, "close");

  // 3) Odd-length PCM16 frame while listening
  const s3 = (await h.requestSession()).body;
  const ws3 = h.openClientWs();
  const in3 = collectMessages(ws3);
  await once(ws3, "open");
  ws3.send(JSON.stringify({ type: "auth", ticket: s3.ticket, parkedAcknowledged: true }));
  await in3.next();
  ws3.send(JSON.stringify({ type: "turn_start" }));
  await in3.next();
  ws3.send(Buffer.from([0x01, 0x02, 0x03]), { binary: true });
  assert.equal((await in3.next()).data.code, "invalid_pcm_frame");
  await once(ws3, "close");

  // 4) Client attempts to inject raw setup/tools message
  const s4 = (await h.requestSession()).body;
  const ws4 = h.openClientWs();
  const in4 = collectMessages(ws4);
  await once(ws4, "open");
  ws4.send(JSON.stringify({ type: "auth", ticket: s4.ticket, parkedAcknowledged: true }));
  await in4.next();
  ws4.send(JSON.stringify({ setup: { tools: [{ functionDeclarations: [{ name: "shell" }] }] } }));
  assert.equal((await in4.next()).data.code, "invalid_message");
  await once(ws4, "close");

  // 5) Upstream emits unexpected toolCall -> relay fails closed
  const toolUpstream = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) {
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else if (msg.realtimeInput?.activityEnd) {
        ws.send(Buffer.from(JSON.stringify({
          toolCall: { functionCalls: [{ id: "1", name: "ha_turn_off_lights", args: {} }] },
        })), { binary: true });
      }
    });
  });
  const hTool = await startRelayHarness(t, { enabled: true, upstreamUrl: toolUpstream.url });
  const s5 = (await hTool.requestSession()).body;
  const ws5 = hTool.openClientWs();
  const in5 = collectMessages(ws5);
  await once(ws5, "open");
  ws5.send(JSON.stringify({ type: "auth", ticket: s5.ticket, parkedAcknowledged: true }));
  await in5.next();
  ws5.send(JSON.stringify({ type: "turn_start" }));
  await in5.next();
  ws5.send(JSON.stringify({ type: "turn_end" }));
  await in5.next(); // responding
  const err5 = await in5.next();
  assert.equal(err5.data.type, "error");
  assert.equal(err5.data.code, "unsupported_tool_call");
  await once(ws5, "close");
});

test("relay enforces idle timeout, turn duration cap, max turns, concurrency limit, and rate limit", async (t) => {
  // 1) Idle timeout
  const upIdle = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      if (JSON.parse(String(raw)).setup) {
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      }
    });
  });
  const hIdle = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upIdle.url,
    // Leave time for CI to issue the second HTTP request before the idle timer.
    limits: { idleTimeoutMs: 600 },
  });
  const sIdle = (await hIdle.requestSession()).body;
  const wsIdle = hIdle.openClientWs();
  const inIdle = collectMessages(wsIdle);
  await once(wsIdle, "open");
  wsIdle.send(JSON.stringify({ type: "auth", ticket: sIdle.ticket, parkedAcknowledged: true }));
  assert.equal((await inIdle.next()).data.type, "ready");
  // While active, a second session request gets 409 session_busy
  const busyRes = await hIdle.requestSession();
  assert.equal(busyRes.status, 409);
  assert.equal(busyRes.body.code, "session_busy");

  const idleLimit = await inIdle.next();
  assert.deepEqual(idleLimit.data, { type: "session_limit", code: "idle_timeout" });
  await once(wsIdle, "close");

  // 2) Max turn duration auto-ends turn cleanly, tolerates trailing audio & turn_end, then hits maxTurnsPerSession=1
  const upCap = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) {
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else if (msg.realtimeInput?.activityEnd) {
        setTimeout(() => {
          ws.send(Buffer.from(JSON.stringify({ serverContent: { turnComplete: true } })), { binary: true });
        }, 30);
      }
    });
  });
  const hCap = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upCap.url,
    limits: { maxTurnAudioMs: 50, maxTurnsPerSession: 1, maxTicketsPerWindow: 2 },
  });
  const sCap = (await hCap.requestSession()).body;
  const wsCap = hCap.openClientWs();
  const inCap = collectMessages(wsCap);
  await once(wsCap, "open");
  wsCap.send(JSON.stringify({ type: "auth", ticket: sCap.ticket, parkedAcknowledged: true }));
  await inCap.next(); // ready
  wsCap.send(JSON.stringify({ type: "turn_start" }));
  await inCap.next(); // listening

  const turnLimit = await inCap.next();
  assert.deepEqual(turnLimit.data, { type: "turn_limit", code: "max_turn_duration_reached" });
  assert.equal((await inCap.next()).data.type, "responding");

  // Brief in-flight trailing binary frame + turn_end right after auto-end do not kill the session
  wsCap.send(Buffer.from([0x00, 0x00, 0x01, 0x00]), { binary: true });
  wsCap.send(JSON.stringify({ type: "turn_end" }));

  assert.equal((await inCap.next()).data.type, "turn_complete");
  assert.deepEqual((await inCap.next()).data, { type: "session_limit", code: "max_turns_reached" });
  await once(wsCap, "close");

  // 3) Rate limit enforced (maxTicketsPerWindow = 2; 1 already used above)
  assert.equal((await hCap.requestSession()).status, 200);
  const limited = await hCap.requestSession();
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "rate_limited");
});

test("relay enforces maxSessionDurationMs, input/output byte caps, and setup timeout", async (t) => {
  // 1) Setup timeout when upstream never sends setupComplete
  const silentUp = await startMockGeminiUpstream(t, () => {});
  const hSetup = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: silentUp.url,
    limits: { setupTimeoutMs: 50 },
  });
  const sSetup = (await hSetup.requestSession()).body;
  const wsSetup = hSetup.openClientWs();
  const inSetup = collectMessages(wsSetup);
  await once(wsSetup, "open");
  wsSetup.send(JSON.stringify({ type: "auth", ticket: sSetup.ticket, parkedAcknowledged: true }));
  assert.deepEqual((await inSetup.next()).data, { type: "error", code: "upstream_setup_timeout" });
  await once(wsSetup, "close");

  // 2) Hard per-session duration cap
  const upDur = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      if (JSON.parse(String(raw)).setup) {
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      }
    });
  });
  const hDur = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upDur.url,
    limits: { maxSessionDurationMs: 60, idleTimeoutMs: 5000 },
  });
  const sDur = (await hDur.requestSession()).body;
  const wsDur = hDur.openClientWs();
  const inDur = collectMessages(wsDur);
  await once(wsDur, "open");
  wsDur.send(JSON.stringify({ type: "auth", ticket: sDur.ticket, parkedAcknowledged: true }));
  assert.equal((await inDur.next()).data.type, "ready");
  assert.deepEqual((await inDur.next()).data, { type: "session_limit", code: "max_session_duration_reached" });
  await once(wsDur, "close");

  // 3) Hard input and output byte caps
  const upBytes = await startMockGeminiUpstream(t, (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) {
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else if (msg.realtimeInput?.activityEnd) {
        ws.send(Buffer.from(JSON.stringify({
          serverContent: {
            modelTurn: {
              parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(12).toString("base64") } }],
            },
          },
        })), { binary: true });
      }
    });
  });
  const hBytes = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upBytes.url,
    limits: { maxSessionInputBytes: 8, maxSessionOutputBytes: 10 },
  });

  // Exceed input byte cap
  const sIn = (await hBytes.requestSession()).body;
  const wsIn = hBytes.openClientWs();
  const inIn = collectMessages(wsIn);
  await once(wsIn, "open");
  wsIn.send(JSON.stringify({ type: "auth", ticket: sIn.ticket, parkedAcknowledged: true }));
  await inIn.next();
  wsIn.send(JSON.stringify({ type: "turn_start" }));
  await inIn.next();
  wsIn.send(Buffer.alloc(10), { binary: true });
  assert.deepEqual((await inIn.next()).data, { type: "session_limit", code: "max_input_audio_reached" });
  await once(wsIn, "close");

  // Exceed output byte cap
  const sOut = (await hBytes.requestSession()).body;
  const wsOut = hBytes.openClientWs();
  const inOut = collectMessages(wsOut);
  await once(wsOut, "open");
  wsOut.send(JSON.stringify({ type: "auth", ticket: sOut.ticket, parkedAcknowledged: true }));
  await inOut.next();
  wsOut.send(JSON.stringify({ type: "turn_start" }));
  await inOut.next();
  wsOut.send(JSON.stringify({ type: "turn_end" }));
  await inOut.next(); // responding
  assert.deepEqual((await inOut.next()).data, { type: "session_limit", code: "max_output_audio_reached" });
  await once(wsOut, "close");
});

test("relay declares read-only tools only for exact owner, invokes injected fakes, shapes toolResponse, and blocks non-owner", async (t) => {
  const haCalls = [];
  const teslaCalls = [];
  const upstreamSetups = [];
  const upstreamToolResponses = [];
  const observedIso = new Date(Date.now() - 12_000).toISOString();

  const upstream = await startMockGeminiUpstream(t, (ws) => {
    let connSetup = null;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) {
        connSetup = msg.setup;
        upstreamSetups.push(msg.setup);
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else if (msg.realtimeInput?.activityEnd) {
        // Trigger HA read tool on turn end for both owner and non-owner connections
        ws.send(Buffer.from(JSON.stringify({
          toolCall: {
            functionCalls: [{
              id: connSetup?.tools ? "call-ha-1" : "call-non-owner-1",
              name: "get_home_entity_status",
              args: { label: "Kitchen Light" },
            }],
          },
        })), { binary: true });
      } else if (msg.toolResponse) {
        upstreamToolResponses.push(msg.toolResponse);
        const first = msg.toolResponse.functionResponses?.[0];
        if (first?.id === "call-ha-1") {
          ws.send(Buffer.from(JSON.stringify({
            toolCall: {
              functionCalls: [{
                id: "call-tesla-1",
                name: "get_tesla_charging_status",
                args: {},
              }],
            },
          })), { binary: true });
        } else if (first?.id === "call-tesla-1") {
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { turnComplete: true },
          })), { binary: true });
        }
      }
    });
  });

  const h = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upstream.url,
    withProductionMediaRelay: true,
    readOnlyTools: {
      enabled: true,
      haEnabled: true,
      teslaEnabled: true,
      ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
      haConfig: { "Kitchen Light": "light.kitchen_main" },
      callHA: async (toolName, args) => {
        haCalls.push({ toolName, args });
        return {
          entity_id: "light.kitchen_main",
          state: "on",
          last_updated: observedIso,
          attributes: {
            brightness_pct: 80,
            color_temp_kelvin: 3200,
            friendly_name: "Secret Home Kitchen",
            token: "secret-ha-token",
            address: "123 Private Ln",
          },
        };
      },
      callTeslaCharging: async () => {
        teslaCalls.push(true);
        return {
          charging_state: "Charging",
          battery_level: 72,
          charge_limit_soc: 80,
          battery_range: 215.4,
          plugged_in: true,
          observed_at: observedIso,
          vin: "5YJ3E1EA1KF000000",
          vehicle_id: 987654321,
          display_name: "My Private Car",
          latitude: 30.2672,
        };
      },
    },
  });

  // 1) Exact owner receives read-only tool declarations and shaped toolResponses
  const ownerSession = await h.requestSession({ token: mintJwt({ sub: "owner-sub" }) });
  assert.equal(ownerSession.status, 200);
  const ownerWs = h.openClientWs();
  const ownerInbox = collectMessages(ownerWs);
  await once(ownerWs, "open");
  ownerWs.send(JSON.stringify({
    type: "auth",
    ticket: ownerSession.body.ticket,
    parkedAcknowledged: true,
  }));
  assert.equal((await ownerInbox.next()).data.type, "ready");

  const ownerDeclarations = upstreamSetups[0].tools?.[0]?.functionDeclarations || [];
  assert.match(upstreamSetups[0].systemInstruction.parts[0].text, /Same-tab media playback is unavailable/);
  assert.deepEqual(
    ownerDeclarations.map((d) => d.name),
    ["get_home_entity_status", "get_tesla_charging_status"],
  );

  ownerWs.send(JSON.stringify({ type: "turn_start" }));
  assert.equal((await ownerInbox.next()).data.type, "listening");
  ownerWs.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await ownerInbox.next()).data.type, "responding");
  assert.equal((await ownerInbox.next()).data.type, "turn_complete");

  assert.deepEqual(haCalls, [{ toolName: "get_entity_state", args: { entity_id: "light.kitchen_main" } }]);
  assert.equal(teslaCalls.length, 1);
  assert.equal(upstreamToolResponses.length, 2);

  const haResp = upstreamToolResponses[0].functionResponses[0];
  assert.equal(haResp.id, "call-ha-1");
  assert.equal(haResp.name, "get_home_entity_status");
  assert.equal(haResp.response.ok, true);
  assert.equal(haResp.response.domain, "light");
  assert.equal(haResp.response.label, "Kitchen Light");
  assert.equal(haResp.response.state, "on");
  assert.equal(haResp.response.isOn, true);
  assert.equal(haResp.response.brightnessPct, 80);
  assert.equal(haResp.response.colorTempKelvin, 3200);
  assert.equal(haResp.response.observedAt, observedIso);
  assert.equal(typeof haResp.response.freshnessSeconds, "number");

  const teslaResp = upstreamToolResponses[1].functionResponses[0];
  assert.equal(teslaResp.id, "call-tesla-1");
  assert.equal(teslaResp.name, "get_tesla_charging_status");
  assert.equal(teslaResp.response.ok, true);
  assert.equal(teslaResp.response.chargingState, "charging");
  assert.equal(teslaResp.response.batteryLevelPct, 72);
  assert.equal(teslaResp.response.chargeLimitPct, 80);
  assert.equal(teslaResp.response.batteryRangeMiles, 215.4);
  assert.equal(teslaResp.response.pluggedIn, true);
  assert.equal(teslaResp.response.observedAt, observedIso);
  assert.equal(typeof teslaResp.response.freshnessSeconds, "number");

  const serializedResponses = JSON.stringify(upstreamToolResponses);
  for (const forbidden of [
    "Secret Home Kitchen",
    "secret-ha-token",
    "123 Private Ln",
    "5YJ3E1EA1KF000000",
    "987654321",
    "My Private Car",
    "30.2672",
  ]) {
    assert.equal(serializedResponses.includes(forbidden), false, `must not leak ${forbidden}`);
  }

  ownerWs.send(JSON.stringify({ type: "stop" }));
  await once(ownerWs, "close");

  // 2) Non-owner gets zero tool declarations and fails closed if upstream emits a toolCall
  const guestSession = await h.requestSession({ token: mintJwt({ sub: "guest-sub" }) });
  assert.equal(guestSession.status, 200);
  const guestWs = h.openClientWs();
  const guestInbox = collectMessages(guestWs);
  await once(guestWs, "open");
  guestWs.send(JSON.stringify({
    type: "auth",
    ticket: guestSession.body.ticket,
    parkedAcknowledged: true,
  }));
  assert.equal((await guestInbox.next()).data.type, "ready");
  assert.equal("tools" in upstreamSetups[1], false);

  guestWs.send(JSON.stringify({ type: "turn_start" }));
  assert.equal((await guestInbox.next()).data.type, "listening");
  guestWs.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await guestInbox.next()).data.type, "responding");
  const guestErr = await guestInbox.next();
  assert.deepEqual(guestErr.data, { type: "error", code: "unsupported_tool_call" });
  await once(guestWs, "close");

  // Injected fakes were never invoked for the non-owner
  assert.equal(haCalls.length, 1);
  assert.equal(teslaCalls.length, 1);
});

test("enabled Obsidian sessions reject well-formed unsupported tool batches without dispatching", () => {
  const opts = { allowServerTools: true, allowedToolNames: new Set(["search_obsidian_notes"]) };
  const first = { id: "search_one", name: "search_obsidian_notes", args: { query: "Fixture One" } };
  const second = { id: "search_two", name: "search_obsidian_notes", args: { query: "Fixture Two" } };
  const frame = functionCalls => ({ toolCall: { functionCalls } });
  assert.deepEqual(extractGeminiLiveServerEvents(frame([first, second]), opts), [{
    kind: "reject_obsidian_session_calls",
    code: "one_tool_call_at_a_time",
    calls: [{ id: first.id, name: first.name }, { id: second.id, name: second.name }],
  }]);
  const unsupported = { id: "other", name: "search_notes" };
  assert.deepEqual(extractGeminiLiveServerEvents(frame([unsupported]), opts), [{
    kind: "reject_obsidian_session_calls", code: "unsupported_tool_call", calls: [unsupported],
  }]);
  assert.deepEqual(extractGeminiLiveServerEvents(frame([first, first]), opts), [{ kind: "unsupported_tool_call" }]);
  assert.deepEqual(extractGeminiLiveServerEvents(frame([first, second])), [{ kind: "unsupported_tool_call" }]);
});

test("hands-free Obsidian waits for the final owner transcript and continues after a rejected batch", { timeout: 6000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-obsidian-fixture-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "Apollo Media.md"), "# Apollo Media\nA fixture planning note for Apollo Media.\n");
  const responses = [];
  let peer;
  let sawAudio;
  const audioReceived = new Promise(resolve => { sawAudio = resolve; });
  const send = (payload) => peer.send(Buffer.from(JSON.stringify(payload)), { binary: true });
  const upstream = await startMockGeminiUpstream(t, ws => {
    peer = ws;
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) send({ setupComplete: {} });
      if (msg.realtimeInput?.audio) sawAudio();
      if (msg.toolResponse) {
        responses.push(...msg.toolResponse.functionResponses);
        if (responses.some(x => x.id === "topic")) send({ serverContent: { turnComplete: true } });
      }
    });
  });
  const h = await startRelayHarness(t, {
    enabled: true, upstreamUrl: upstream.url,
    readOnlyTools: {
      enabled: true, obsidianEnabled: true,
      ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
      obsidianConfig: { mode: "active_vault_search", vaultRoot: root },
    },
  });
  const session = await h.requestSession({
    token: mintJwt({ sub: "owner-sub" }),
    body: { parkedAcknowledged: true, privateTools: true, mode: "handsfree" },
  });
  assert.equal(session.status, 200);
  const client = h.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({ type: "auth", ticket: session.body.ticket, parkedAcknowledged: true }));
  assert.equal((await inbox.next()).data.type, "ready");

  const search = (id, query) => ({ id, name: "search_obsidian_notes", args: { query } });
  send({ toolCall: { functionCalls: [search("batch_a", "Apollo Media"), search("batch_b", "Garden Planning")] } });
  client.send(JSON.stringify({ type: "turn_start" }));
  assert.equal((await inbox.next()).data.type, "listening");
  client.send(Buffer.from([1, 0, 1, 0]), { binary: true });
  await audioReceived;

  send({ toolCall: { functionCalls: [search("topic", "Apollo Media")] } });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(responses.some(x => x.id === "topic"), false);
  send({ serverContent: {
    inputTranscription: { text: "Find the latest Apollo Media and Garden Planning notes in Obsidian", finished: true },
  } });
  let finished = false;
  for (let i = 0; i < 8; i++) {
    const { data } = await inbox.next();
    assert.notEqual(data.type, "error");
    if (data.type === "turn_complete") { finished = true; break; }
  }
  assert.equal(finished, true);
  for (const id of ["batch_a", "batch_b"])
    assert.deepEqual(responses.find(x => x.id === id)?.response, { ok: false, code: "one_tool_call_at_a_time" });
  assert.equal(responses.find(x => x.id === "topic")?.response?.ok, true);
  assert.match(JSON.stringify(responses.find(x => x.id === "topic")), /Apollo Media/);
  client.send(JSON.stringify({ type: "stop" }));
  assert.equal((await once(client, "close"))[0], 1000);
});

test("working completion evidence must be explicit and consistent on that provider frame", () => {
  const completion = ({ top, inner } = {}) => extractGeminiLiveServerEvents({
    ...(top === undefined ? {} : { interactionStatus: top }),
    serverContent: { turnComplete: true, ...(inner === undefined ? {} : { interactionStatus: inner }) },
  }).at(-1);
  assert.deepEqual(completion({ inner: "IN_PROGRESS" }), { kind: "turn_complete", working: true });
  assert.deepEqual(completion({ top: "IN_PROGRESS", inner: "IDLE" }), { kind: "turn_complete" });
  assert.deepEqual(completion({ top: "IN_PROGRESS", inner: "unknown" }), { kind: "turn_complete" });
  assert.deepEqual(completion({ inner: "IDLE" }), { kind: "turn_complete" });
  assert.deepEqual(completion(), { kind: "turn_complete" });
});

test("Gemini 4 Medium Obsidian defers an explicit working completion without accepting partial speech", { timeout: 6000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-obsidian-fixture-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "Apollo Media.md"), "# Apollo Media\nA fixture planning note for Apollo Media.\n");
  const responses = [];
  let peer;
  let setup;
  let sawAudio;
  const audioReceived = new Promise(resolve => { sawAudio = resolve; });
  const send = (payload) => peer.send(Buffer.from(JSON.stringify(payload)), { binary: true });
  const upstream = await startMockGeminiUpstream(t, ws => {
    peer = ws;
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) { setup = msg.setup; send({ setupComplete: {} }); }
      if (msg.realtimeInput?.audio) sawAudio();
      if (msg.toolResponse) {
        responses.push(...msg.toolResponse.functionResponses);
        if (msg.toolResponse.functionResponses.some(x => ["topic", "unfinished"].includes(x.id))) {
          send({ serverContent: { interactionStatus: "IDLE", turnComplete: true } });
        }
      }
    });
  });
  const h = await startRelayHarness(t, {
    enabled: true, upstreamUrl: upstream.url,
    readOnlyTools: {
      enabled: true, obsidianEnabled: true,
      ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
      obsidianConfig: { mode: "active_vault_search", vaultRoot: root },
    },
  });
  const session = await h.requestSession({
    token: mintJwt({ sub: "owner-sub" }),
    body: { parkedAcknowledged: true, privateTools: true, mode: "handsfree", model: "models/gemini-4-live", thinkingLevel: "medium" },
  });
  assert.equal(session.status, 200);
  const client = h.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({ type: "auth", ticket: session.body.ticket, parkedAcknowledged: true }));
  assert.equal((await inbox.next()).data.type, "ready");
  assert.equal(setup.model, "models/gemini-4-live");
  assert.equal(setup.generationConfig.thinkingConfig.thinkingLevel, "MEDIUM");

  const search = (id, query) => ({ id, name: "search_obsidian_notes", args: { query } });
  send({ toolCall: { functionCalls: [search("batch_a", "Apollo Media"), search("batch_b", "Garden Planning")] } });
  client.send(JSON.stringify({ type: "turn_start" }));
  assert.equal((await inbox.next()).data.type, "listening");
  client.send(Buffer.from([1, 0, 1, 0]), { binary: true });
  await audioReceived;

  send({ serverContent: { inputTranscription: { text: "Find the latest Apollo Media", finished: false } } });
  send({ toolCall: { functionCalls: [search("topic", "Apollo Media")] } });
  send({ serverContent: { interactionStatus: "IN_PROGRESS", turnComplete: true } });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(responses.some(x => x.id === "topic"), false);
  send({ serverContent: {
    inputTranscription: { text: "Find the latest Apollo Media and Garden Planning notes in Obsidian", finished: true },
  } });
  let finished = false;
  for (let i = 0; i < 8; i++) {
    const { data } = await inbox.next();
    assert.notEqual(data.type, "error");
    if (data.type === "turn_complete") { finished = true; break; }
  }
  assert.equal(finished, true);
  for (const id of ["batch_a", "batch_b"])
    assert.deepEqual(responses.find(x => x.id === id)?.response, { ok: false, code: "one_tool_call_at_a_time" });
  assert.equal(responses.find(x => x.id === "topic")?.response?.ok, true);
  assert.match(JSON.stringify(responses.find(x => x.id === "topic")), /Apollo Media/);
  client.send(JSON.stringify({ type: "turn_start" }));
  assert.equal((await inbox.next()).data.type, "listening");
  client.send(Buffer.from([1, 0, 1, 0]), { binary: true });
  await new Promise(resolve => setTimeout(resolve, 30));
  send({ serverContent: { inputTranscription: { text: "Find the latest Apollo Media notes in Obsidian" } } });
  send({ toolCall: { functionCalls: [search("unfinished", "Apollo Media")] } });
  send({ serverContent: { interactionStatus: "IN_PROGRESS", turnComplete: true } });
  let refused = false;
  for (let i = 0; i < 8; i++) {
    const { data } = await inbox.next();
    assert.notEqual(data.type, "error");
    if (data.type === "turn_complete") { refused = true; break; }
  }
  assert.equal(refused,true);
  assert.deepEqual(responses.find(x => x.id === "unfinished")?.response, { ok: false, code: "intent_not_confirmed" });
  client.send(JSON.stringify({ type: "stop" }));
  assert.equal((await once(client, "close"))[0], 1000);
});

test("private_tool_rejected emits allowlisted codes only on active owner turn without payload leakage", { timeout: 6000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-priv-feedback-fixture-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "Garden.md"), "# Garden\nTomato watering schedule.\n");

  let peer;
  const toolResponses = [];
  const send = (payload) => peer.send(Buffer.from(JSON.stringify(payload)), { binary: true });
  const upstream = await startMockGeminiUpstream(t, ws => {
    peer = ws;
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) send({ setupComplete: {} });
      if (msg.toolResponse) {
        toolResponses.push(...msg.toolResponse.functionResponses);
        if (msg.toolResponse.functionResponses.some(r => r.id === "light_bad" || r.id === "obs_broad")) {
          send({ serverContent: { turnComplete: true } });
        }
      }
    });
  });

  const h = await startRelayHarness(t, {
    enabled: true,
    upstreamUrl: upstream.url,
    readOnlyTools: {
      enabled: true,
      haLightWriteEnabled: true,
      obsidianEnabled: true,
      ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
      haLightWriteConfig: { "Kitchen Lamp": "light.kitchen_lamp" },
      callHA: async (name, args) => {
        assert.equal(name, "list_entities");
        assert.deepEqual(args, { domain: "light", limit: 32, offset: 0 });
        return { offset: 0, has_more: false, items: [
          { entity_id: "light.kitchen_lamp", friendly_name: "Kitchen Lamp", area: "Kitchen" },
        ] };
      },
      obsidianConfig: { mode: "active_vault_search", vaultRoot: root },
    },
  });

  const session = await h.requestSession({
    token: mintJwt({ sub: "owner-sub" }),
    body: { parkedAcknowledged: true, privateTools: true, mode: "ptt" },
  });
  assert.equal(session.status, 200);
  const client = h.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({ type: "auth", ticket: session.body.ticket, parkedAcknowledged: true }));
  assert.equal((await inbox.next()).data.type, "ready");

  // Pre-turn Obsidian batch rejection must NOT emit private_tool_rejected
  send({
    toolCall: {
      functionCalls: [
        { id: "pre_a", name: "search_obsidian_notes", args: { query: "Garden" } },
        { id: "pre_b", name: "search_obsidian_notes", args: { query: "Tomato" } },
      ],
    },
  });
  await new Promise(resolve => setTimeout(resolve, 30));

  // Turn 1: rejected control_home_light (unknown_light_label) -> exact safe notice
  client.send(JSON.stringify({ type: "turn_start" }));
  const listen1 = (await inbox.next()).data;
  assert.equal(listen1.type, "listening");
  client.send(Buffer.from([1, 0, 2, 0]), { binary: true });
  client.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await inbox.next()).data.type, "responding");
  send({ serverContent: { inputTranscription: { text: "Turn on the Secret Basement Lamp", finished: true } } });
  send({
    toolCall: {
      functionCalls: [{ id: "light_bad", name: "control_home_light", args: { label: "Secret Basement Lamp", command: "turn_on" } }],
    },
  });

  const turn1Frames = [];
  for (let i = 0; i < 8; i++) {
    const { data } = await inbox.next();
    turn1Frames.push(data);
    if (data.type === "turn_complete") break;
  }
  const lightNotice = turn1Frames.find(m => m.type === "private_tool_rejected");
  assert.deepEqual(lightNotice, {
    type: "private_tool_rejected",
    turnId: listen1.turnId,
    category: "home_light",
    code: "unknown_light_label",
  });
  assert.deepEqual(Object.keys(lightNotice).sort(), ["category", "code", "turnId", "type"]);
  assert.equal(JSON.stringify(lightNotice).includes("Secret Basement Lamp"), false);
  assert.equal(JSON.stringify(lightNotice).includes("light.kitchen_lamp"), false);

  // Turn 2: rejected search_obsidian_notes (broad_export_forbidden) -> exact safe notice
  client.send(JSON.stringify({ type: "turn_start" }));
  const listen2 = (await inbox.next()).data;
  assert.equal(listen2.type, "listening");
  client.send(Buffer.from([1, 0, 2, 0]), { binary: true });
  client.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await inbox.next()).data.type, "responding");
  send({ serverContent: { inputTranscription: { text: "Export my entire vault", finished: true } } });
  send({
    toolCall: {
      functionCalls: [{ id: "obs_broad", name: "search_obsidian_notes", args: { query: "Garden" } }],
    },
  });

  const turn2Frames = [];
  for (let i = 0; i < 8; i++) {
    const { data } = await inbox.next();
    turn2Frames.push(data);
    if (data.type === "turn_complete") break;
  }
  const obsNotice = turn2Frames.find(m => m.type === "private_tool_rejected");
  assert.deepEqual(obsNotice, {
    type: "private_tool_rejected",
    turnId: listen2.turnId,
    category: "obsidian",
    code: "broad_export_forbidden",
  });
  assert.deepEqual(Object.keys(obsNotice).sort(), ["category", "code", "turnId", "type"]);
  assert.equal(JSON.stringify(obsNotice).includes(root), false);
  assert.equal(JSON.stringify(obsNotice).includes("Garden.md"), false);

  // Upstream toolResponse error codes remain unchanged
  assert.deepEqual(toolResponses.find(r => r.id === "light_bad")?.response, { ok: false, code: "unknown_light_label" });
  assert.deepEqual(toolResponses.find(r => r.id === "obs_broad")?.response, { ok: false, code: "broad_export_forbidden" });

  client.send(JSON.stringify({ type: "stop" }));
  assert.equal((await once(client, "close"))[0], 1000);
});

test("parked home light summary reports mixed room counts and accepts a late final room command", { timeout: 15000 }, async (t) => {
  const responses = new Map(); let peer; let setup; let audioCount=0;
  const send = payload => peer.send(JSON.stringify(payload));
  const up=await startMockGeminiUpstream(t, ws => {
    peer=ws; ws.on("message", raw => {
      const m=JSON.parse(String(raw));
      if(m.setup){setup=m.setup;send({setupComplete:{}})}
      if(m.realtimeInput?.audio) audioCount++;
      for(const f of m.toolResponse?.functionResponses??[]) responses.set(f.id,f.response)
    })
  });
  const inventory=Array.from({length:5},(_,i)=>({entity_id:"light.gaming_"+(i+1),friendly_name:"Gaming Light "+(i+1),area:"Gaming Room",state:i<3?"on":"off"}));
  const haCalls=[];
  const h=await startRelayHarness(t,{upstreamUrl:up.url,readOnlyTools:{
    enabled:true,haEnabled:true,haLightWriteEnabled:true,
    ownerPrincipal:{subject:"owner-sub",issuer:ISSUER},
    haConfig:{"Gaming Light 1":"light.gaming_1"},
    haLightWriteConfig:Object.fromEntries(inventory.map(x=>[x.friendly_name,x.entity_id])),
    callHA: async (name,args)=>{
      haCalls.push([name,args]);
      if(name==="list_entities")return {offset:0,has_more:false,items:inventory};
      if(name==="get_entity_state"){
        if(Array.isArray(args.entity_id))return {states:Object.fromEntries(inventory.filter(x=>args.entity_id.includes(x.entity_id)).map(x=>[x.entity_id,x]))};
        return inventory.find(x=>x.entity_id===args.entity_id);
      }
      if (name === "control_light") {
      assert.deepEqual(args, { entity_ids: ["light.gaming_1", "light.gaming_2", "light.gaming_3"], action: "turn_off", confirm: true });
      for (const item of inventory) if (args.entity_ids.includes(item.entity_id)) item.state = "off";
      return { success: true };
    }
    throw Error("Unexpected synthetic Home Assistant request");
    }
  }});
  const sess=await h.requestSession({token:mintJwt(),body:{parkedAcknowledged:true,privateTools:true,mode:"handsfree"}});
  assert.equal(sess.status,200);
  const c=h.openClientWs(), inbox=collectMessages(c);
  await once(c,"open");
  c.send(JSON.stringify({type:"auth",ticket:sess.body.ticket,parkedAcknowledged:true}));
  assert.equal((await inbox.next()).data.type,"ready");
  assert.ok(setup.tools[0].functionDeclarations
    .find(x => x.name === "get_home_entity_status").parameters.properties.label.enum.includes("All Home Lights"));
  async function start() {
    const n=audioCount;
    c.send(JSON.stringify({type:"turn_start"}));
    assert.equal((await inbox.next()).data.type,"listening");
    c.send(Buffer.from([1,0,2,0]),{binary:true});
    while(audioCount===n) await new Promise(r=>setTimeout(r,5));
  }
  const final=text=>send({serverContent:{inputTranscription:{text,finished:true}}});
  const tool=(id,name,args)=>send({toolCall:{functionCalls:[{id,name,args}]}});
  async function collectUntil(types){
    for(let i=0;i<16;i++){const {data}=await inbox.next(3000); if(types.includes(data.type))return data}
    throw Error("response not found");
  }
  async function finish(){
    send({serverContent:{turnComplete:true}});
    await collectUntil(["turn_complete"]);
  }
  async function response(id){
    for(let i=0;i<200;i++){if(responses.has(id))return responses.get(id);await new Promise(r=>setTimeout(r,5))}
    throw Error("missing "+id)
  }
  await start();
  final("what are lights are there in my home");
  tool("read","get_home_entity_status",{label:"All Home Lights"});
  const summary = await response("read");
  assert.equal(summary.ok,true);
  assert.deepEqual(summary.rooms,[{room:"Gaming Room",on:3,off:2,unknown:0,total:5}]);
  await finish();
  await start();
  tool("write_late","control_home_light",{label:"Game Room Lights",command:"turn_off"});
  await new Promise(r=>setTimeout(r,900));
  final("turn off the game room lights");
  const late=await collectUntil(["action_confirm_request","private_tool_rejected"]);
  assert.equal(late.type,"action_confirm_request");
  assert.equal(late.entityCount,5);
  c.send(JSON.stringify({type:"action_cancel",token:late.token}));
  await collectUntil(["action_confirm_resolved"]);
  await finish();
  await start();
  final("turn off the game room lights");
  tool("write_on_time","control_home_light",{label:"Game Room Lights",command:"turn_off"});
  const onTime=await collectUntil(["action_confirm_request","private_tool_rejected"]);
  assert.equal(onTime.type,"action_confirm_request"); assert.equal(onTime.entityCount,5);
  if(onTime.type==="action_confirm_request"){
    c.send(JSON.stringify({type:"action_cancel",token:onTime.token})); await collectUntil(["action_confirm_resolved"]);
  }
  await finish();

  await start();
  final("what lights are on");
  tool("read_on","get_home_entity_status",{label:"All Home Lights"});
  assert.equal((await response("read_on")).totals.on,3);
  tool("same_turn","control_home_light",{label:"Game Room Lights",command:"turn_off"});
  assert.deepEqual(await response("same_turn"),{ok:false,code:"light_requires_clean_turn"});
  await finish();

  await start();
  tool("missing_final","control_home_light",{label:"Game Room Lights",command:"turn_off"});
  await finish();
  assert.deepEqual(await response("missing_final"),{ok:false,code:"light_transcript_incomplete"});

  await start();
  final("turn off the Gaming Light 1");
  tool("named","control_home_light",{label:"Gaming Light 1",command:"turn_off"});
  const named=await collectUntil(["action_confirm_request","private_tool_rejected"]);
  assert.equal(named.type,"action_confirm_request");
  assert.equal(named.label,"Gaming Light 1");
  c.send(JSON.stringify({type:"action_cancel",token:named.token}));
  await collectUntil(["action_confirm_resolved"]);
  await finish();
  assert.equal(haCalls.filter(c=>c[0]==="control_light").length,0);

  await start();
  final("turn off the gaming room lights");
  tool("verify_room","control_home_light",{label:"Gaming Room Lights",command:"turn_off"});
  const room=await collectUntil(["action_confirm_request","private_tool_rejected"]);
  assert.equal(room.type,"action_confirm_request");
  assert.equal(haCalls.filter(c=>c[0]==="control_light").length,0);
  c.send(JSON.stringify({type:"action_confirm",token:room.token}));
  const resolved = await collectUntil(["action_confirm_resolved"]);
  assert.equal(resolved.status,"applied");
  const verified = await response("verify_room");
  assert.equal(verified.verified,true);
  assert.equal(verified.lightCount,5);
  assert.ok(inventory.every(x=>x.state==="off"));
  assert.equal(haCalls.filter(c=>c[0]==="control_light").length,1);
  await finish();

  c.send(JSON.stringify({type:"stop"})); await once(c,"close");
});

test("Gemini 4 Medium parked owner uses one provider-bounded audio utterance without a second light approval", { timeout: 12000 }, async (t) => {
  const vault = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-owner-boundary-"));
  t.after(() => fs.rm(vault, { recursive: true, force: true }));
  await fs.writeFile(path.join(vault, "YT Streamer.md"), "# YT Streamer\nVerified synthetic update for the test.\n");
  let peer;
  let audioFrames = 0;
  const replies = new Map();
  const send = (frame) => peer.send(JSON.stringify(frame));
  const upstream = await startMockGeminiUpstream(t, ws => {
    peer = ws;
    ws.on("message", raw => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) send({ setupComplete: {} });
      if (msg.realtimeInput?.audio) audioFrames++;
      for (const response of msg.toolResponse?.functionResponses ?? []) {
        replies.set(response.id, response.response);
        if (response.id !== "note") send({ serverContent: { interactionStatus: "IDLE", turnComplete: true } });
      }
    });
  });
  const devices = [
    { entity_id: "light.fixture_game", friendly_name: "Game Lamp", area: "Gaming Room", state: "on" },
    { entity_id: "light.fixture_kitchen", friendly_name: "Kitchen Lamp", area: "Kitchen", state: "on" },
  ];
  const writes = [];
  const harness = await startRelayHarness(t, {
    enabled: true, upstreamUrl: upstream.url, readOnlyTools: {
      enabled: true, obsidianEnabled: true, haLightWriteEnabled: true,
      ownerPrincipal: { subject: "owner-sub", issuer: ISSUER },
      obsidianConfig: { mode: "active_vault_search", vaultRoot: vault },
      haLightWriteConfig: { "Game Lamp": "light.fixture_game", "Kitchen Lamp": "light.fixture_kitchen" },
      callHA: async (name, args) => {
        if (name === "list_entities") return { offset: 0, has_more: false, items: devices };
        if (name === "get_entity_state") return {
          states: Object.fromEntries(devices.filter(d => args.entity_id.includes(d.entity_id)).map(d => [d.entity_id, d])),
        };
        assert.equal(name, "control_light");
        writes.push(args);
        for (const d of devices) if (args.entity_ids.includes(d.entity_id)) d.state = "off";
        return { success: true };
      },
    },
  });
  const ticket = await harness.requestSession({
    token: mintJwt(),
    body: { parkedAcknowledged: true, privateTools: true, mode: "handsfree",
      model: "models/gemini-4-live", thinkingLevel: "medium" },
  });
  assert.equal(ticket.status, 200);
  const client = harness.openClientWs();
  const inbox = collectMessages(client);
  await once(client, "open");
  client.send(JSON.stringify({ type: "auth", ticket: ticket.body.ticket, parkedAcknowledged: true }));
  assert.equal((await inbox.next()).data.type, "ready");

  let seconds = 0;
  const begin = async () => {
    const previousFrames = audioFrames;
    client.send(JSON.stringify({ type: "turn_start" }));
    assert.equal((await inbox.next()).data.type, "listening");
    for (let i = 0; i < 2; i++) client.send(Buffer.alloc(16_000), { binary: true });
    for (let i = 0; audioFrames < previousFrames + 2 && i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(audioFrames, previousFrames + 2);
    return seconds++;
  };
  const vad = (type, offset) => send({ voiceActivity: { type, audioOffset: offset.toFixed(3) + "s" } });
  const owner = (text, extra = {}) => send({ serverContent: { inputTranscription: { text, ...extra } } });
  const lightCall = id => send({ toolCall: { functionCalls: [
    { id, name: "control_home_light", args: { label: "Game Room Lights", command: "turn_off" } },
  ] } });
  const finish = async (id) => {
    for (let i = 0; i < 15; i++) {
      const { data } = await inbox.next(3800);
      assert.notEqual(data.type, "error");
      assert.notEqual(data.type, "action_confirm_request");
      if (data.type === "turn_complete") {
        assert.ok(replies.has(id), id);
        return replies.get(id);
      }
    }
    assert.fail("turn did not complete: " + id);
  };

  let t0 = await begin();
  vad("ACTIVITY_START", t0 + 0.10);
  owner("Can you find the latest updates in Obsidian notes about YT Streamer?");
  send({ toolCall: { functionCalls: [
    { id: "note", name: "search_obsidian_notes", args: { query: "YT Streamer" } },
  ] } });
  send({ serverContent: { interactionStatus: "IN_PROGRESS", turnComplete: true } });
  vad("ACTIVITY_END", t0 + 0.8);
  for (let i = 0; i < 100 && !replies.has("note"); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const note = replies.get("note");
  assert.equal(note?.ok, true, JSON.stringify(note));
  assert.match(JSON.stringify(note), /YT Streamer/);
  send({ serverContent: { interactionStatus: "IN_PROGRESS", turnComplete: true } });
  lightCall("after_note");
  assert.deepEqual(await finish("after_note"), { ok: false, code: "light_requires_clean_turn" });
  assert.equal(writes.length, 0);

  t0 = await begin();
  vad("ACTIVITY_START", t0 + 0.10);
  send({ serverContent: { interimInputTranscription: { text: "turn off the game room lights", finished: true } } });
  vad("ACTIVITY_END", t0 + 0.8);
  lightCall("interim");
  assert.equal((await finish("interim")).ok, false);

  t0 = await begin();
  vad("ACTIVITY_START", t0 + 0.10);
  owner("turn off the game room lights");
  vad("ACTIVITY_END", t0 + 0.8);
  owner("don't turn off the game room lights");
  lightCall("correction");
  assert.equal((await finish("correction")).ok, false);

  t0 = await begin();
  vad("ACTIVITY_START", t0 - 0.80);
  owner("turn off the game room lights");
  vad("ACTIVITY_END", t0 - 0.20);
  lightCall("stale");
  assert.equal((await finish("stale")).ok, false);

  t0 = await begin();
  vad("ACTIVITY_START", t0 + 0.1);
  owner("turn off the game room lights");
  vad("ACTIVITY_END", t0 + 0.5);
  vad("ACTIVITY_START", t0 + 0.6);
  vad("ACTIVITY_END", t0 + 0.8);
  lightCall("overlap");
  assert.equal((await finish("overlap")).ok, false);
  assert.equal(writes.length, 0);

  t0 = await begin();
  vad("ACTIVITY_START", t0 + 0.1);
  owner("turn off the game room lights");
  vad("ACTIVITY_END", t0 + 0.8);
  await new Promise(resolve => setTimeout(resolve, 220));
  send({ serverContent: { interactionStatus: "IN_PROGRESS", turnComplete: true } });
  lightCall("room");
  const result = await finish("room");
  assert.equal(result.verified, true);
  assert.deepEqual(writes, [{ entity_ids: ["light.fixture_game"], action: "turn_off", confirm: true }]);
  assert.equal(devices[1].state, "on");
  client.send(JSON.stringify({ type: "stop" }));
  assert.equal((await once(client, "close"))[0], 1000);
});
