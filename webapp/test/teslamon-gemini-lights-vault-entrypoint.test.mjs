// End-to-end entry-point verification for Home Assistant full lights control +
// read-only whole-vault Obsidian integration through:
// 1) Spawning the real `webapp/src/server.js` process with synthetic temp storage,
//    synthetic temp Obsidian vault, and synthetic HA light labels (never touching
//    real notes, credentials, HA, Obsidian, live audio, or external devices).
// 2) Full signed Cloudflare Access JWT + productionMediaRelay + Gemini Live relay
//    HTTP/WS session exercising fake upstream attacks (denied domains, vault escapes,
//    cross-identity attempts, private/search boundary blur, and #208 playback).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  TESLAMON_GEMINI_LIVE_MODEL_4,
  TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
  TESLAMON_GEMINI_LIVE_SOCKET,
  TESLAMON_GEMINI_LIVE_SUBPROTOCOL,
  createTeslaMonGeminiLiveRelay,
  resolveGeminiLiveClientCapabilitiesConfigFromEnv,
  resolveReadOnlyToolsConfigFromEnv,
} from "../src/lib/teslamon-gemini-live.js";
import {
  HA_ALLOWED_MCP_TOOL,
  HA_ALLOWED_WRITE_MCP_TOOL,
  OBSIDIAN_MODES,
  TESLAMON_GEMINI_TOOL_NAMES,
} from "../src/lib/teslamon-gemini-tools.js";
import { startProductionMediaRelay } from "../src/lib/ai-media-agent-production-relay.js";

const WEBAPP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://stream.ameshalex.com";
const ISSUER = "https://entry-test.cloudflareaccess.com";
const AUDIENCE = "entry-test-audience";
const OWNER_EMAIL = "owner@example.com";
const OWNER_SUB = "11111111-2222-4333-8444-555555555555";
const GUEST_EMAIL = "guest@example.com";
const GUEST_SUB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const FAKE_KEY = "AIza" + "x".repeat(35); // synthetic format only, never sent to Google

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "entry-kid", alg: "RS256", use: "sig" };
const jwksProvider = { issuer: ISSUER, get: async () => ({ keys: [jwk] }) };
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

function mintAccessJwt({ sub = OWNER_SUB, email = OWNER_EMAIL, aud = AUDIENCE, iss = ISSUER, expOffsetSec = 600 } = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const head = b64u({ alg: "RS256", kid: "entry-kid" });
  const payload = b64u({
    iss,
    aud,
    sub,
    type: "app",
    email,
    iat: nowSec - 5,
    exp: nowSec + expOffsetSec,
  });
  const data = `${head}.${payload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function collectWs(ws) {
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
    next(timeoutMs = 3000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WS message timeout")), timeoutMs);
        waiters.push((item) => {
          clearTimeout(timer);
          resolve(item);
        });
      });
    },
  };
}

test("real webapp/src/server.js entry point boots with synthetic HA lights + whole-vault Obsidian config, enforces auth/origin, and leaks zero private config", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "yt-server-entry-"));
  const synthVault = path.join(tmpRoot, "synthetic-obsidian-vault");
  await fs.mkdir(path.join(synthVault, ".obsidian"), { recursive: true });
  await fs.writeFile(path.join(synthVault, "roadtrip.md"), "# Roadtrip\nSYNTHETIC_SERVER_NOTE_MARKER\n", "utf8");
  const port = await getFreePort();
  const stderrChunks = [];

  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: WEBAPP_DIR,
    env: {
      PATH: process.env.PATH,
      HOME: tmpRoot,
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: path.join(tmpRoot, "data"),
      LIBRARY_DIR: path.join(tmpRoot, "library"),
      APNE_ICLOUD_DIR: path.join(tmpRoot, "apne"),
      YOUTUBE_OAUTH_TOKEN_FILE: path.join(tmpRoot, "oauth.json"),
      VIDEO_ENCODER: "libx264",
      CATALOG_COUNTRIES_URL: "http://127.0.0.1:1/disabled",
      TESLAMON_GEMINI_LIVE_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_TOOLS_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_PLAYBACK_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_OWNER_EMAIL: OWNER_EMAIL,
      TESLAMON_GEMINI_LIVE_OWNER_ISSUER: ISSUER,
      TESLAMON_GEMINI_LIVE_HA_READ_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_HA_LABELS_JSON: JSON.stringify({ "Kitchen Light": "light.kitchen_main" }),
      TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_LABELS_JSON: JSON.stringify({
        "Kitchen Light": "light.kitchen_main",
        "Living Lamp": "light.living_lamp",
        "Living Floor": "light.living_floor",
        "Living Room Lights": ["light.living_lamp", "light.living_floor"],
      }),
      TESLAMON_GEMINI_LIVE_OBSIDIAN_READ_ENABLED: "1",
      TESLAMON_GEMINI_LIVE_OBSIDIAN_MODE: OBSIDIAN_MODES.ACTIVE_VAULT_SEARCH,
      TESLAMON_GEMINI_LIVE_OBSIDIAN_VAULT_ROOT: synthVault,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => stderrChunks.push(String(d)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      await Promise.race([
        once(child, "exit"),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  // Wait for real server /api/health
  let healthRes = null;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        healthRes = await r.json();
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(healthRes, `server.js did not become healthy; stderr=${stderrChunks.join("")}`);
  assert.equal(healthRes.ok, true);

  // Health & static assets never leak vault root, notes, owner email, or entity IDs
  const indexHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.match(indexHtml, /teslamon-pet\.js\?v=20261211-aura-light-scopes/);
  const leakedCheck = JSON.stringify(healthRes) + indexHtml;
  for (const secret of [OWNER_EMAIL, synthVault, "SYNTHETIC_SERVER_NOTE_MARKER", "light.kitchen_main"]) {
    assert.equal(leakedCheck.includes(secret), false, `must not expose ${secret}`);
  }

  // Wrong origin rejected 403 on capabilities and session endpoints
  const badOrigin = await fetch(`http://127.0.0.1:${port}/api/teslamon/capabilities`, {
    method: "POST",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(badOrigin.status, 403);

  // Same origin without Access auth relay fails closed (503 voice_auth_unavailable)
  const unauthCaps = await fetch(`http://127.0.0.1:${port}/api/teslamon/capabilities`, {
    method: "POST",
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(unauthCaps.status, 503);
  const unauthSession = await fetch(`http://127.0.0.1:${port}/api/teslamon/gemini-live/session`, {
    method: "POST",
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ parkedAcknowledged: true, privateTools: true }),
  });
  assert.equal(unauthSession.status, 503);

  // Wrong origin WebSocket upgrade rejected 403
  await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${TESLAMON_GEMINI_LIVE_SOCKET}`, TESLAMON_GEMINI_LIVE_SUBPROTOCOL, {
      headers: { origin: "https://evil.example" },
    });
    ws.on("unexpected-response", (_req, res) => {
      assert.equal(res.statusCode, 403);
      res.resume();
      resolve();
    });
  });
});

test("entry-point HTTP/WS + signed Access JWT flow blocks denied domains, vault escapes, cross-identity access, and private/search blur while keeping #208 playback intact", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "yt-entry-flow-"));
  const synthVault = path.join(tmpRoot, "vault");
  const outsideDir = path.join(tmpRoot, "outside");
  const controlDir = path.join(tmpRoot, "control");
  await fs.mkdir(path.join(synthVault, ".obsidian"), { recursive: true });
  await fs.mkdir(path.join(synthVault, "notes"), { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  await fs.mkdir(controlDir, { recursive: true, mode: 0o700 });

  await fs.writeFile(path.join(synthVault, ".obsidian", "app.json"), '{"secret":"INTERNAL_OBSIDIAN_META"}', "utf8");
  await fs.writeFile(path.join(synthVault, "notes", "charging-plan.md"), "# Charging Plan\nSet limit to 80 percent before Austin trip.\nUnrelated itinerary details.\n", "utf8");
  await fs.writeFile(path.join(outsideDir, "outside.md"), "# Secret\nOUTSIDE_VAULT_SECRET", "utf8");
  await fs.symlink(path.join(outsideDir, "outside.md"), path.join(synthVault, "notes", "escape.md"));

  // Mock Gemini Live upstream server
  const upstreamSetups = [];
  const upstreamToolResponses = [];
  let scenario = "owner_full";
  const upstreamHttp = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const upstreamWss = new WebSocketServer({ server: upstreamHttp });
  const upstreamConns = [];
  upstreamWss.on("connection", (ws) => {
    upstreamConns.push(ws);
    let step = 0;
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.setup) {
        upstreamSetups.push(msg.setup);
        ws.send(Buffer.from(JSON.stringify({ setupComplete: {} })), { binary: true });
      } else if (msg.realtimeInput?.activityEnd) {
        step += 1;
        if (scenario === "owner_full" && step === 1) {
          // Turn 1: owner asks to search whole vault -> model tries symlink escape first, then valid search
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { inputTranscription: { text: "Could you see if there’s anything in my Obsidian vault about Austin charging?", finished: true } },
          })), { binary: true });
          ws.send(Buffer.from(JSON.stringify({
            toolCall: { functionCalls: [{ id: "c-escape", name: TESLAMON_GEMINI_TOOL_NAMES.READ_OBSIDIAN_NOTE, args: { note_path: "notes/escape.md" } }] },
          })), { binary: true });
        } else if (scenario === "owner_full" && step === 2) {
          // Provider may propose the tool before final speech. Wait surely; never authorize from a partial.
          ws.send(Buffer.from(JSON.stringify({
            toolCall: {
              functionCalls: [{
                id: "c-lights-room",
                name: TESLAMON_GEMINI_TOOL_NAMES.CONTROL_HOME_LIGHT,
                args: { label: "Living Room Lights", command: "set_color_temp", color_temp_kelvin: 2700, brightness_pct: 70 },
              }],
            },
          })), { binary: true });
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { inputTranscription: { text: "Set living room lights to warm white at 70%", finished: true } },
          })), { binary: true });
        } else if (scenario === "owner_full" && step === 3) {
          // Turn 3: #208 single direct play_youtube_video path in same private session
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { inputTranscription: { text: "Play the latest video from Sample Creator", finished: true } },
          })), { binary: true });
          ws.send(Buffer.from(JSON.stringify({
            toolCall: {
              functionCalls: [{
                id: "c-yt-1",
                name: TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
                args: { query: "Sample Creator", mode: "play", sort: "newest" },
              }],
            },
          })), { binary: true });
        } else if (scenario === "denied_domain") {
          // Fake upstream attempts an undeclared/denied lock control tool -> must terminate session
          ws.send(Buffer.from(JSON.stringify({
            toolCall: { functionCalls: [{ id: "c-lock", name: "unlock_front_door", args: { entity_id: "lock.front_door" } }] },
          })), { binary: true });
        } else if (scenario === "search_boundary") {
          // Fake upstream attempts private Obsidian tool inside a Google Search session -> must terminate
          ws.send(Buffer.from(JSON.stringify({
            toolCall: { functionCalls: [{ id: "c-blur", name: TESLAMON_GEMINI_TOOL_NAMES.SEARCH_OBSIDIAN_NOTES, args: { query: "Austin" } }] },
          })), { binary: true });
        }
      } else if (msg.toolResponse) {
        const resp = msg.toolResponse.functionResponses[0];
        upstreamToolResponses.push(resp);
        if (resp.id === "c-escape") {
          ws.send(Buffer.from(JSON.stringify({
            toolCall: { functionCalls: [{ id: "c-search", name: TESLAMON_GEMINI_TOOL_NAMES.SEARCH_OBSIDIAN_NOTES, args: { query: "Austin charging" } }] },
          })), { binary: true });
        } else if (resp.id === "c-search") {
          // Also try reading .obsidian/app.json -> denied
          ws.send(Buffer.from(JSON.stringify({
            toolCall: { functionCalls: [{ id: "c-dotobs", name: TESLAMON_GEMINI_TOOL_NAMES.READ_OBSIDIAN_NOTE, args: { note_path: ".obsidian/app.json" } }] },
          })), { binary: true });
        } else {
          ws.send(Buffer.from(JSON.stringify({
            serverContent: { outputTranscription: { text: "Done." }, turnComplete: true },
          })), { binary: true });
        }
      }
    });
  });
  await new Promise((r) => upstreamHttp.listen(0, "127.0.0.1", r));
  const upstreamUrl = `ws://127.0.0.1:${upstreamHttp.address().port}/mock`;

  // App env built exactly like config.js / server.js
  const env = {
    TESLAMON_GEMINI_LIVE_OWNER_EMAIL: OWNER_EMAIL,
    TESLAMON_GEMINI_LIVE_OWNER_ISSUER: ISSUER,
    TESLAMON_GEMINI_LIVE_PLAYBACK_ENABLED: "1",
    TESLAMON_GEMINI_LIVE_TOOLS_ENABLED: "1",
    TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_ENABLED: "1",
    TESLAMON_GEMINI_LIVE_HA_LIGHT_WRITE_LABELS_JSON: JSON.stringify({
      "Living Lamp": "light.living_lamp",
      "Living Floor": "light.living_floor",
      "Living Room Lights": ["light.living_lamp", "light.living_floor"],
    }),
    TESLAMON_GEMINI_LIVE_OBSIDIAN_READ_ENABLED: "1",
    TESLAMON_GEMINI_LIVE_OBSIDIAN_MODE: OBSIDIAN_MODES.ACTIVE_VAULT_SEARCH,
    TESLAMON_GEMINI_LIVE_OBSIDIAN_VAULT_ROOT: synthVault,
  };

  const haState = new Map([
    ["light.living_lamp", { state: "off", attributes: { supported_color_modes: ["color_temp"], min_color_temp_kelvin: 2200, max_color_temp_kelvin: 6500 } }],
    ["light.living_floor", { state: "off", attributes: { supported_color_modes: ["color_temp"], min_color_temp_kelvin: 2200, max_color_temp_kelvin: 6500 } }],
  ]);
  const haCalls = [];
  const diagnostics = [];

  const relay = createTeslaMonGeminiLiveRelay({
    enabled: true,
    googleSearchEnabled: true,
    defaultModel: TESLAMON_GEMINI_LIVE_MODEL_4,
    ...resolveGeminiLiveClientCapabilitiesConfigFromEnv(env),
    origin: ORIGIN,
    upstreamUrl,
    keyProvider: async () => ({ key: FAKE_KEY, source: "test" }),
    onDiagnostic: (evt) => diagnostics.push(evt),
    readOnlyTools: {
      ...resolveReadOnlyToolsConfigFromEnv(env),
      callHA: async (toolName, args) => {
        haCalls.push({ toolName, args });
        if (toolName === HA_ALLOWED_MCP_TOOL) {
          const cur = haState.get(args.entity_id);
          return { data: { entity_id: args.entity_id, state: cur.state, attributes: { ...cur.attributes } }, metadata: {} };
        }
        assert.deepEqual(args.entity_ids, ["light.living_lamp", "light.living_floor"]);
        for (const id of args.entity_ids) {
          const cur = haState.get(id);
          cur.state = "on";
          cur.attributes.brightness_pct = args.brightness_pct;
          cur.attributes.color_temp_kelvin = args.color_temp_kelvin;
        }
        return { success: true };
      },
    },
  });

  // HTTP server mirroring server.js routes + productionMediaRelay
  let prodRelay;
  const appServer = http.createServer(async (req, res) => {
    const reqOrigin = req.headers.origin;
    const fetchSite = req.headers["sec-fetch-site"];
    if (reqOrigin !== ORIGIN || (fetchSite && fetchSite !== "same-origin")) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "failed", code: "wrong_origin" }));
      return;
    }
    let principal;
    try {
      principal = await prodRelay.authenticateTeslaMonVoice(req);
    } catch {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "failed", code: "signed_access_required" }));
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === "/api/teslamon/capabilities" && req.method === "POST") {
      const caps = relay.getCapabilitiesForPrincipal(principal);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", geminiLiveToolsAvailable: caps.toolsAvailable, geminiLiveCapabilities: caps.capabilities }));
      return;
    }
    if (req.url === "/api/teslamon/gemini-live/session" && req.method === "POST") {
      const outcome = relay.createSessionTicket({ body, principal });
      res.writeHead(outcome.status, { "content-type": "application/json" });
      res.end(JSON.stringify(outcome.body));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
  const port = appServer.address().port;
  relay.attach(appServer);
  t.after(async () => {
    relay.close(appServer);
    if (prodRelay) await prodRelay.close();
    await new Promise((r) => appServer.close(r));
    for (const c of upstreamConns) try { c.terminate(); } catch {}
    await new Promise((r) => upstreamWss.close(r));
    await new Promise((r) => upstreamHttp.close(r));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  prodRelay = await startProductionMediaRelay({
    server: appServer,
    controlDir,
    audience: AUDIENCE,
    origin: ORIGIN,
    jwksProvider,
    reservedUpgradePath: [TESLAMON_GEMINI_LIVE_SOCKET],
  });



  const post = async (urlPath, body, token) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "cf-access-jwt-assertion": token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  const ownerJwt = mintAccessJwt({ sub: OWNER_SUB, email: OWNER_EMAIL });
  const guestJwt = mintAccessJwt({ sub: GUEST_SUB, email: GUEST_EMAIL });

  // 1) Cross-identity guard: guest gets zero private tools & 403 on privateTools: true
  const guestCaps = await post("/api/teslamon/capabilities", {}, guestJwt);
  assert.equal(guestCaps.status, 200);
  assert.equal(guestCaps.body.geminiLiveToolsAvailable, false);
  assert.equal(guestCaps.body.geminiLiveCapabilities.haLightWrite, false);
  assert.equal(guestCaps.body.geminiLiveCapabilities.obsidianRead, false);
  const guestPrivate = await post("/api/teslamon/gemini-live/session", { parkedAcknowledged: true, privateTools: true }, guestJwt);
  assert.equal(guestPrivate.status, 403);
  assert.equal(guestPrivate.body.code, "private_tools_unavailable");

  // 2) Private/search boundary: owner cannot enable both simultaneously
  const conflict = await post("/api/teslamon/gemini-live/session", { parkedAcknowledged: true, privateTools: true, googleSearch: true }, ownerJwt);
  assert.equal(conflict.status, 400);
  assert.equal(conflict.body.code, "private_tools_web_search_conflict");

  // 3) Owner full flow: Obsidian escape blocked + search works + .obsidian blocked + room lights confirmed & verified + #208 playback intact
  scenario = "owner_full";
  const ownerTicket = await post("/api/teslamon/gemini-live/session", { parkedAcknowledged: true, privateTools: true }, ownerJwt);
  assert.equal(ownerTicket.status, 200);
  assert.equal(ownerTicket.body.googleSearch, false);
  assert.equal(ownerTicket.body.privateTools, true);

  const ws = new WebSocket(`ws://127.0.0.1:${port}${TESLAMON_GEMINI_LIVE_SOCKET}`, TESLAMON_GEMINI_LIVE_SUBPROTOCOL, {
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
  });
  const inbox = collectWs(ws);
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "auth", ticket: ownerTicket.body.ticket, parkedAcknowledged: true }));
  const ready = await inbox.next();
  assert.equal(ready.data.type, "ready");
  assert.equal(upstreamSetups[0].tools.some((g) => "googleSearch" in g), false);

  // Turn 1: Obsidian escape + search + .obsidian block
  ws.send(JSON.stringify({ type: "turn_start" }));
  const listen1 = await inbox.next();
  assert.equal(listen1.data.type, "listening");
  ws.send(Buffer.alloc(640, 1), { binary: true });
  ws.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await inbox.next()).data.type, "responding");
  assert.equal((await inbox.next()).data.type, "transcript"); // user
  assert.deepEqual((await inbox.next()).data, {
    type: "private_tool_rejected",
    turnId: listen1.data.turnId,
    category: "obsidian",
    code: "intent_not_confirmed",
  });
  assert.deepEqual((await inbox.next()).data, {
    type: "private_tool_rejected",
    turnId: listen1.data.turnId,
    category: "obsidian",
    code: "path_not_allowed",
  });
  assert.equal((await inbox.next()).data.type, "transcript"); // assistant
  assert.equal((await inbox.next()).data.type, "turn_complete");

  assert.deepEqual(upstreamToolResponses[0], {
    id: "c-escape",
    name: TESLAMON_GEMINI_TOOL_NAMES.READ_OBSIDIAN_NOTE,
    response: { ok: false, code: "intent_not_confirmed" },
  });
  assert.equal(upstreamToolResponses[1].id, "c-search");
  assert.equal(upstreamToolResponses[1].response.ok, true);
  assert.equal(upstreamToolResponses[1].response.results[0].notePath, "notes/charging-plan.md");
  assert.deepEqual(upstreamToolResponses[2], {
    id: "c-dotobs",
    name: TESLAMON_GEMINI_TOOL_NAMES.READ_OBSIDIAN_NOTE,
    response: { ok: false, code: "path_not_allowed" },
  });

  // Turn 2: Verified room alias light control with confirmation + readback
  ws.send(JSON.stringify({ type: "turn_start" }));
  const listen2 = await inbox.next();
  ws.send(Buffer.alloc(640, 1), { binary: true });
  ws.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await inbox.next()).data.type, "responding");
  assert.equal((await inbox.next()).data.type, "transcript"); // user
  const confirmReq = await inbox.next();
  assert.equal(confirmReq.data.type, "action_confirm_request");
  assert.equal(confirmReq.data.label, "Living Room Lights");
  assert.equal(confirmReq.data.command, "set_color_temp");
  assert.equal(confirmReq.data.colorTempKelvin, 2700);
  assert.equal(confirmReq.data.brightnessPct, 70);
  assert.equal(confirmReq.data.entityCount, 2);
  ws.send(JSON.stringify({ type: "action_confirm", token: confirmReq.data.token }));
  const resolved = await inbox.next();
  assert.equal(resolved.data.type, "action_confirm_resolved");
  assert.equal(resolved.data.status, "applied");
  assert.equal((await inbox.next()).data.type, "transcript");
  assert.equal((await inbox.next()).data.type, "turn_complete");
  assert.equal(upstreamToolResponses[3].response.ok, true);
  assert.equal(upstreamToolResponses[3].response.verified, true);
  assert.equal(upstreamToolResponses[3].response.lightCount, 2);

  // Turn 3: #208 direct play_youtube_video path stays intact (with PCM audio)
  ws.send(JSON.stringify({ type: "turn_start" }));
  const listen3 = await inbox.next();
  ws.send(Buffer.alloc(640, 1), { binary: true });
  ws.send(JSON.stringify({ type: "turn_end" }));
  assert.equal((await inbox.next()).data.type, "responding");
  assert.equal((await inbox.next()).data.type, "transcript"); // user
  const ytReq = await inbox.next();
  assert.equal(ytReq.data.type, "playback_tool_request");
  assert.equal(ytReq.data.query, "Sample Creator");
  assert.equal(ytReq.data.sort, "newest");
  ws.send(JSON.stringify({
    type: "playback_tool_result",
    callId: ytReq.data.callId,
    turnId: listen3.data.turnId,
    status: "confirmation_required",
    query: ytReq.data.query,
  }));
  assert.equal((await inbox.next()).data.type, "transcript");
  assert.equal((await inbox.next()).data.type, "turn_complete");
  assert.equal(upstreamToolResponses[4].response.status, "confirmation_required");

  ws.send(JSON.stringify({ type: "stop" }));
  await once(ws, "close");

  // 4) Fake upstream requesting denied domain tool terminates session
  scenario = "denied_domain";
  const deniedTicket = await post("/api/teslamon/gemini-live/session", { parkedAcknowledged: true, privateTools: true }, ownerJwt);
  const wsDenied = new WebSocket(`ws://127.0.0.1:${port}${TESLAMON_GEMINI_LIVE_SOCKET}`, TESLAMON_GEMINI_LIVE_SUBPROTOCOL, {
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
  });
  const inDenied = collectWs(wsDenied);
  await once(wsDenied, "open");
  wsDenied.send(JSON.stringify({ type: "auth", ticket: deniedTicket.body.ticket, parkedAcknowledged: true }));
  await inDenied.next(); // ready
  wsDenied.send(JSON.stringify({ type: "turn_start" }));
  await inDenied.next(); // listening
  wsDenied.send(JSON.stringify({ type: "turn_end" }));
  await inDenied.next(); // responding
  assert.deepEqual((await inDenied.next()).data, { type: "error", code: "unsupported_tool_call" });
  await once(wsDenied, "close");

  // 5) Fake upstream attempting private Obsidian tool in Google Search session terminates session
  scenario = "search_boundary";
  const searchTicket = await post("/api/teslamon/gemini-live/session", { parkedAcknowledged: true, googleSearch: true }, ownerJwt);
  assert.equal(searchTicket.body.googleSearch, true);
  assert.equal(searchTicket.body.privateTools, false);
  const wsSearch = new WebSocket(`ws://127.0.0.1:${port}${TESLAMON_GEMINI_LIVE_SOCKET}`, TESLAMON_GEMINI_LIVE_SUBPROTOCOL, {
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" },
  });
  const inSearch = collectWs(wsSearch);
  await once(wsSearch, "open");
  wsSearch.send(JSON.stringify({ type: "auth", ticket: searchTicket.body.ticket, parkedAcknowledged: true }));
  await inSearch.next(); // ready
  wsSearch.send(JSON.stringify({ type: "turn_start" }));
  await inSearch.next(); // listening
  wsSearch.send(JSON.stringify({ type: "turn_end" }));
  await inSearch.next(); // responding
  assert.deepEqual((await inSearch.next()).data, { type: "error", code: "unsupported_tool_call" });
  await once(wsSearch, "close");

  // Zero note text, secrets, or vault paths leaked in diagnostics
  const diagText = JSON.stringify(diagnostics);
  for (const forbidden of ["Austin trip", "charging-plan", "OUTSIDE_VAULT_SECRET", "INTERNAL_OBSIDIAN_META", synthVault, OWNER_EMAIL]) {
    assert.equal(diagText.includes(forbidden), false, `diagnostics must never leak ${forbidden}`);
  }
});
