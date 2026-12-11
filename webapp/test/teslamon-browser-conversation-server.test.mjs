import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { WebSocket } from "ws";
import {
  TESLAMON_GEMINI_LIVE_SOCKET,
  TESLAMON_GEMINI_LIVE_SUBPROTOCOL,
  TESLAMON_GEMINI_LIVE_SESSION_SCOPES,
  TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
  createTeslaMonGeminiLiveRelay,
} from "../src/lib/teslamon-gemini-live.js";

const ORIGIN = "https://stream.ameshalex.com";
const ISSUER = "https://unit-test-access.example.invalid";
const OWNER_SUB = "owner-sub-123";
const GUEST_SUB = "guest-sub-999";

function makePrincipal(subject = OWNER_SUB, { expiresOffsetMs = 60_000 } = {}) {
  return Object.freeze({
    subject,
    issuer: ISSUER,
    expires_at: Date.now() + expiresOffsetMs,
  });
}

class FakeUpstreamSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = WebSocket.OPEN;
    this.sent = [];
    this.closed = false;
  }

  send(raw) {
    const parsed = JSON.parse(raw);
    this.sent.push(parsed);
    if (parsed.setup) {
      queueMicrotask(() => {
        this.emit("message", Buffer.from(JSON.stringify({ setupComplete: {} })));
      });
    }
  }

  close() {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }

  terminate() {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }

  emitUpstream(payload) {
    this.emit("message", Buffer.from(JSON.stringify(payload)));
  }
}

async function startHarness(t, options = {}) {
  const upstreams = [];
  const diagnostics = [];
  let haCalls = 0;
  let teslaCalls = 0;

  const relay = createTeslaMonGeminiLiveRelay({
    enabled: true,
    googleSearchEnabled: options.googleSearchEnabled ?? true,
    playbackEnabled: options.playbackEnabled ?? true,
    fullscreenEnabled: options.fullscreenEnabled ?? true,
    ownerPrincipal: options.ownerPrincipal !== undefined
      ? options.ownerPrincipal
      : { issuer: ISSUER, subject: OWNER_SUB },
    readOnlyTools: options.readOnlyTools !== undefined
      ? options.readOnlyTools
      : {
          enabled: true,
          ownerPrincipal: { issuer: ISSUER, subject: OWNER_SUB },
          haEnabled: true,
          haLightWriteEnabled: true,
          haLightWriteConfig: { "Kitchen Light": "light.kitchen_main" },
          callHA: async () => { haCalls++; return { ok: true }; },
          teslaEnabled: true,
          callTeslaCharging: async () => { teslaCalls++; return { battery_level: 80 }; },
        },
    keyProvider: async () => ({ key: "synthetic-unit-test-key" }),
    webSocketFactory: () => {
      const ws = new FakeUpstreamSocket();
      upstreams.push(ws);
      queueMicrotask(() => ws.emit("open"));
      return ws;
    },
    onDiagnostic: (event) => diagnostics.push(event),
  });

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  relay.attach(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const openClients = new Set();
  t.after(async () => {
    for (const ws of openClients) {
      try { ws.terminate(); } catch {}
    }
    relay.close(server);
    await new Promise((resolve) => server.close(resolve));
  });

  function connectClient() {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}${TESLAMON_GEMINI_LIVE_SOCKET}`,
      TESLAMON_GEMINI_LIVE_SUBPROTOCOL,
      { headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" } },
    );
    openClients.add(ws);
    const messages = [];
    const waiters = [];
    let closeInfo = null;
    let closeResolve = null;
    const closed = new Promise((resolve) => { closeResolve = resolve; });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      messages.push(msg);
      while (waiters.length) {
        const waiter = waiters.shift();
        waiter(msg);
      }
    });
    ws.on("close", (code, reason) => {
      closeInfo = { code, reason: reason.toString() };
      closeResolve(closeInfo);
    });

    return {
      ws,
      messages,
      closed,
      get closeInfo() { return closeInfo; },
      async open() {
        await new Promise((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
      },
      send(frame) {
        ws.send(JSON.stringify(frame));
      },
      async nextMessage(timeoutMs = 2000) {
        if (messages.length) return messages.shift();
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs);
          waiters.push((msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
        });
      },
    };
  }

  return {
    relay,
    upstreams,
    diagnostics,
    connectClient,
    get haCalls() { return haCalls; },
    get teslaCalls() { return teslaCalls; },
  };
}

test("browser_conversation scope issues owner-only low-privilege ticket without parkedAcknowledged", async (t) => {
  assert.deepEqual(TESLAMON_GEMINI_LIVE_SESSION_SCOPES, ["parked", "browser_conversation"]);
  const h = await startHarness(t);

  // Capabilities advertise browserConversationAvailable only to the verified owner
  assert.equal(h.relay.getCapabilitiesForPrincipal(makePrincipal(OWNER_SUB)).browserConversationAvailable, true);
  assert.equal(h.relay.getCapabilitiesForPrincipal(makePrincipal(GUEST_SUB)).browserConversationAvailable, false);

  // Owner gets browser_conversation ticket with zero private/vehicle/playback/fullscreen capabilities
  const res = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation", mode: "handsfree" },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.sessionScope, "browser_conversation");
  assert.equal(res.body.mode, "handsfree");
  assert.equal(res.body.privateTools, false);
  assert.equal(res.body.googleSearch, false);
  assert.deepEqual(res.body.capabilities, {
    haRead: false,
    haLightWrite: false,
    teslaRead: false,
    obsidianRead: false,
    playbackEnabled: false,
    fullscreenEnabled: false,
    privateTools: {
      enabled: false,
      googleSearchCompatible: false,
      requiresConfirmation: false,
      haRead: false,
      haLightWrite: false,
      teslaRead: false,
      obsidianRead: false,
    },
  });

  // Connect WS with browser_conversation auth frame
  const client = h.connectClient();
  await client.open();
  client.send({
    type: "auth",
    ticket: res.body.ticket,
    sessionScope: "browser_conversation",
  });
  const ready = await client.nextMessage();
  assert.equal(ready.type, "ready");
  assert.equal(ready.sessionScope, "browser_conversation");
  assert.equal(ready.privateTools, false);
  assert.deepEqual(ready.capabilities, {
    haRead: false,
    haLightWrite: false,
    teslaRead: false,
    obsidianRead: false,
    playbackEnabled: false,
    fullscreenEnabled: false,
    privateTools: {
      enabled: false,
      googleSearchCompatible: false,
      requiresConfirmation: false,
      haRead: false,
      haLightWrite: false,
      teslaRead: false,
      obsidianRead: false,
    },
  });

  // Upstream setup declares zero tools and disables playback
  assert.equal(h.upstreams.length, 1);
  const setup = h.upstreams[0].sent[0]?.setup;
  assert.ok(setup);
  assert.equal(setup.tools, undefined);
  assert.match(setup.systemInstruction.parts[0].text, /playback is not enabled/i);

  // Diagnostic logs distinct scope and zero private/playback capabilities
  const started = h.diagnostics.find((e) => e.event === "session_started");
  assert.equal(started.sessionScope, "browser_conversation");
  assert.equal(started.privateTools, false);
  assert.equal(started.playbackEnabled, false);
  assert.equal(started.fullscreenEnabled, false);
});

test("browser_conversation rejects non-owner, unauthenticated, unconfigured-owner, parked mixing, and privateTools", async (t) => {
  const h = await startHarness(t);

  // Non-owner / guest principal rejected
  const guest = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation" },
    principal: makePrincipal(GUEST_SUB),
  });
  assert.equal(guest.status, 403);
  assert.equal(guest.body.code, "owner_authorization_required");

  // Missing or expired principal rejected
  const unauth = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation" },
    principal: null,
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.body.code, "signed_access_required");

  const expired = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation" },
    principal: makePrincipal(OWNER_SUB, { expiresOffsetMs: -1000 }),
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.code, "signed_access_required");

  // Mixing parkedAcknowledged: true with browser_conversation rejected
  const mixed = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation", parkedAcknowledged: true },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.code, "invalid_session_options");

  // Requesting privateTools: true in browser_conversation rejected
  const priv = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation", privateTools: true },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(priv.status, 403);
  assert.equal(priv.body.code, "private_tools_forbidden_in_browser_scope");

  // Unknown scope rejected
  const badScope = h.relay.createSessionTicket({
    body: { sessionScope: "ordinary_trusted" },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(badScope.status, 400);
  assert.equal(badScope.body.code, "invalid_session_options");

  // Default (omitted) scope still requires parkedAcknowledged: true
  const defaultMissingPark = h.relay.createSessionTicket({
    body: { mode: "handsfree" },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(defaultMissingPark.status, 400);
  assert.equal(defaultMissingPark.body.code, "parked_acknowledgment_required");

  // Relay with no configured owner principal fails closed for browser_conversation
  const noOwner = await startHarness(t, { ownerPrincipal: null, readOnlyTools: { enabled: false } });
  assert.equal(noOwner.relay.getCapabilitiesForPrincipal(makePrincipal(OWNER_SUB)).browserConversationAvailable, false);
  const deniedNoOwner = noOwner.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation" },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(deniedNoOwner.status, 403);
  assert.equal(deniedNoOwner.body.code, "owner_authorization_required");
});

test("WS auth enforces strict scope binding and prevents cross-scope ticket replay", async (t) => {
  const h = await startHarness(t);

  // 1) browser_conversation ticket cannot be used with parked auth frame
  const browserTicket = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation" },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(browserTicket.status, 200);
  const ws1 = h.connectClient();
  await ws1.open();
  ws1.send({ type: "auth", ticket: browserTicket.body.ticket, parkedAcknowledged: true });
  const close1 = await ws1.closed;
  assert.equal(close1.code, 1008);
  assert.equal(close1.reason, "ticket_invalid");

  // 2) parked ticket cannot be used with browser_conversation auth frame
  const parkedTicket = h.relay.createSessionTicket({
    body: { parkedAcknowledged: true, privateTools: true },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(parkedTicket.status, 200);
  const ws2 = h.connectClient();
  await ws2.open();
  ws2.send({ type: "auth", ticket: parkedTicket.body.ticket, sessionScope: "browser_conversation" });
  const close2 = await ws2.closed;
  assert.equal(close2.code, 1008);
  assert.equal(close2.reason, "ticket_invalid");

  // 3) Auth frame mixing parkedAcknowledged and sessionScope is rejected
  const browserTicket2 = h.relay.createSessionTicket({
    body: { sessionScope: "browser_conversation" },
    principal: makePrincipal(OWNER_SUB),
  });
  const ws3 = h.connectClient();
  await ws3.open();
  ws3.send({
    type: "auth",
    ticket: browserTicket2.body.ticket,
    sessionScope: "browser_conversation",
    parkedAcknowledged: true,
  });
  const close3 = await ws3.closed;
  assert.equal(close3.code, 1008);
  assert.equal(close3.reason, "auth_required");
});

test("browser_conversation rejects upstream private, vehicle, and playback tool calls even if triggered", async (t) => {
  const toolNames = [
    "get_tesla_charging_status",
    "control_home_light",
    "search_obsidian_notes",
    TESLAMON_GEMINI_LIVE_PLAYBACK_TOOL_NAME,
  ];

  for (const toolName of toolNames) {
    const h = await startHarness(t);
    const ticket = h.relay.createSessionTicket({
      body: { sessionScope: "browser_conversation" },
      principal: makePrincipal(OWNER_SUB),
    });
    assert.equal(ticket.status, 200);

    const client = h.connectClient();
    await client.open();
    client.send({ type: "auth", ticket: ticket.body.ticket, sessionScope: "browser_conversation" });
    const ready = await client.nextMessage();
    assert.equal(ready.type, "ready");

    // Simulate upstream attempting to invoke a disallowed tool in browser_conversation scope
    h.upstreams[0].emitUpstream({
      toolCall: {
        functionCalls: [{ id: `call_${toolName}`, name: toolName, args: {} }],
      },
    });

    const closeInfo = await client.closed;
    assert.equal(closeInfo.code, 1008, toolName);
    assert.equal(closeInfo.reason, "unsupported_tool_call", toolName);
    assert.equal(h.haCalls, 0, toolName);
    assert.equal(h.teslaCalls, 0, toolName);
    assert.equal(
      client.messages.some((m) => m.type === "playback_tool_request" || m.type === "action_confirm_request"),
      false,
      toolName,
    );
  }
});

test("existing parked flow remains unchanged with private tools, playback, and fullscreen", async (t) => {
  const h = await startHarness(t);
  const res = h.relay.createSessionTicket({
    body: { parkedAcknowledged: true, privateTools: true },
    principal: makePrincipal(OWNER_SUB),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.sessionScope, "parked");
  assert.equal(res.body.privateTools, true);
  assert.equal(res.body.capabilities.haLightWrite, true);
  assert.equal(res.body.capabilities.teslaRead, true);
  assert.equal(res.body.capabilities.playbackEnabled, true);
  assert.equal(res.body.capabilities.fullscreenEnabled, true);

  const client = h.connectClient();
  await client.open();
  client.send({ type: "auth", ticket: res.body.ticket, parkedAcknowledged: true });
  const ready = await client.nextMessage();
  assert.equal(ready.type, "ready");
  assert.equal(ready.sessionScope, "parked");
  assert.equal(ready.privateTools, true);
  assert.equal(ready.capabilities.playbackEnabled, true);
  assert.equal(ready.capabilities.fullscreenEnabled, true);
});
