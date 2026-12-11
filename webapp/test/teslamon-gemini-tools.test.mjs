import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_HA_DOMAINS,
  HA_ALLOWED_MCP_TOOL,
  TESLA_ALLOWED_MCP_TOOL,
  TESLA_FIXED_LOOPBACK_HOST,
  TESLA_FIXED_LOOPBACK_PORT,
  TESLAMON_GEMINI_TOOL_NAMES,
  buildGeminiLiveToolDeclarations,
  buildGeminiLiveToolResponse,
  createTeslaChargingTransport,
  createTeslaMonGeminiToolExecutor,
  matchOwnerFullscreenTranscript,
  obsidianQueryEntailedByTranscript,
  parseToolCallRequest,
  sanitizeHaEntityState,
  sanitizeTeslaChargingStatus,
  validateOwnerHaConfig,
  verifySessionEntitlement,
} from "../src/lib/teslamon-gemini-tools.js";

const VALID_CAPABILITY = "A".repeat(48);
const BASE_NOW = Date.UTC(2026, 11, 7, 15, 30, 0);

function makeSession(overrides = {}) {
  return {
    sessionId: "sess-12345678-abcd",
    parkedAcknowledged: true,
    active: true,
    accessExpiresAt: BASE_NOW + 120_000,
    principal: {
      subject: "owner-amesh",
      issuer: "https://access.ameshalex.com",
      expires_at: BASE_NOW + 120_000,
    },
    isEntitled: () => true,
    ...overrides,
  };
}

function makeJsonResponse(body, { status = 200, contentType = "application/json", redirected = false, streamed = false } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const bytes = Buffer.from(text, "utf8");
  return {
    ok: status >= 200 && status < 300,
    status,
    redirected,
    headers: {
      get(name) {
        const lower = name.toLowerCase();
        if (lower === "content-type") return contentType;
        if (lower === "content-length" && !streamed) return String(bytes.byteLength);
        return null;
      },
    },
    body: streamed
      ? {
          getReader() {
            let offset = 0;
            const chunkSize = 16;
            return {
              async read() {
                if (offset >= bytes.byteLength) return { done: true, value: undefined };
                const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
                offset += slice.byteLength;
                return { done: false, value: slice };
              },
              async cancel() {},
              releaseLock() {},
            };
          },
        }
      : null,
    async text() {
      return text;
    },
  };
}

test("privacy default-off: default executor exposes no tools and makes zero calls", async () => {
  let haCalled = false;
  let teslaCalled = false;
  const executor = createTeslaMonGeminiToolExecutor({
    haConfig: { "Kitchen Light": "light.kitchen_main" },
    callHA: async () => { haCalled = true; return {}; },
    callTeslaCharging: async () => { teslaCalled = true; return {}; },
    now: () => BASE_NOW,
  });

  assert.equal(executor.enabled, false);
  assert.deepEqual(executor.getToolDeclarations(), []);

  const haRes = await executor.executeToolCall(
    { id: "call-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: makeSession() },
  );
  assert.deepEqual(haRes, { ok: false, code: "tools_disabled" });

  const teslaRes = await executor.executeToolCall(
    { id: "call-2", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: makeSession() },
  );
  assert.deepEqual(teslaRes, { ok: false, code: "tools_disabled" });
  assert.equal(haCalled, false);
  assert.equal(teslaCalled, false);
});

test("validateOwnerHaConfig allows only light and climate domains and rejects sensitive/malformed entries", () => {
  assert.deepEqual([...ALLOWED_HA_DOMAINS].sort(), ["climate", "light"]);

  const compiled = validateOwnerHaConfig({
    "Kitchen Light": "light.kitchen_main",
    "Living Room Thermostat": "climate.living_room",
  });
  assert.equal(compiled.size, 2);
  assert.deepEqual(compiled.listLabels(), ["Kitchen Light", "Living Room Thermostat"]);
  assert.equal(compiled.resolve("  kitchen   light ")?.entityId, "light.kitchen_main");
  assert.equal(compiled.resolve("LIVING ROOM THERMOSTAT")?.domain, "climate");

  const fromArray = validateOwnerHaConfig([
    { label: "Office Lamp", entity_id: "light.office_lamp" },
  ]);
  assert.equal(fromArray.resolve("office lamp")?.entityId, "light.office_lamp");

  const forbiddenConfigs = [
    { "Front Door": "lock.front_door" },
    { "Driveway Feed": "camera.driveway" },
    { "Bay Opener": "cover.garage_door" },
    { "Porch Switch": "switch.porch" },
    { "Temp Sensor": "sensor.office_temp" },
    { "Home Alarm": "alarm_control_panel.home" },
    { "Owner Tracker": "person.amesh" },
    { "Bad Path": "light.kitchen/../secrets" },
    { "light.kitchen": "light.kitchen" },
    { "Garage Light": "light.garage_main" },
    { "https://evil.test": "light.kitchen" },
    { "GET kitchen": "light.kitchen" },
    JSON.parse('{"__proto__":"light.kitchen"}'),
    [
      { label: "Kitchen Light", entity_id: "light.one" },
      { label: "kitchen  light", entity_id: "light.two" },
    ],
  ];
  for (const bad of forbiddenConfigs) {
    assert.throws(() => validateOwnerHaConfig(bad), { code: "invalid_ha_config" });
  }
});

test("buildGeminiLiveToolDeclarations exposes only enabled configured tools with strict schemas", () => {
  const haRegistry = validateOwnerHaConfig({
    "Kitchen Light": "light.kitchen_main",
    "Upstairs Thermostat": "climate.upstairs",
  });

  // Enabled HA with empty registry must omit HA tool.
  const emptyHa = buildGeminiLiveToolDeclarations({
    enabled: true,
    haEnabled: true,
    haRegistry: validateOwnerHaConfig(null),
  });
  assert.deepEqual(emptyHa, []);

  const decls = buildGeminiLiveToolDeclarations({
    enabled: true,
    haEnabled: true,
    teslaEnabled: true,
    fullscreenEnabled: true,
    haRegistry,
  });
  assert.equal(decls.length, 1);
  const fns = decls[0].functionDeclarations;
  assert.deepEqual(fns.map((f) => f.name), [
    TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS,
    TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS,
    TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN,
    TESLAMON_GEMINI_TOOL_NAMES.EXIT_FULLSCREEN,
  ]);

  // HA declaration exposes ONLY owner labels, NEVER raw entity_ids.
  assert.deepEqual(fns[0].parameters.properties.label.enum, ["Kitchen Light", "Upstairs Thermostat"]);
  assert.equal(JSON.stringify(fns).includes("light.kitchen_main"), false);
  assert.equal(JSON.stringify(fns).includes("climate.upstairs"), false);

  // Tesla and fullscreen declarations accept zero parameters.
  assert.deepEqual(fns[1].parameters.properties, {});
  assert.deepEqual(fns[2].parameters.properties, {});
  assert.deepEqual(fns[3].parameters.properties, {});
});

test("parseToolCallRequest rejects entity paths, URLs, methods, tool forwarding, vehicle IDs, and oversized args", () => {
  const haRegistry = validateOwnerHaConfig({ "Kitchen Light": "light.kitchen_main" });
  const enabledTools = new Set(Object.values(TESLAMON_GEMINI_TOOL_NAMES));

  const rejectedCalls = [
    { id: "c1", name: "control_light", args: { entity_id: "light.kitchen_main" } },
    { id: "c2", name: "search_entities", args: { query: "kitchen" } },
    { id: "c3", name: "tesla_pull_over", args: {} },
    { id: "c4", name: "tesla_status", args: {} },
    { id: "c5", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "light.kitchen_main" } },
    { id: "c6", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light", entity_id: "lock.front" } },
    { id: "c7", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "http://127.0.0.1:3848/mcp" } },
    { id: "c8", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light", method: "POST" } },
    { id: "c9", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: { vehicle_id: "5YJ3E1EA1LF000001" } },
    { id: "c10", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: { url: "http://127.0.0.1:8092" } },
    { id: "c11", name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, args: { selector: "#video" } },
    { id: "c12", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "A".repeat(300) } },
    { id: "bad id with spaces", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
  ];

  for (const call of rejectedCalls) {
    const parsed = parseToolCallRequest(call, { haRegistry, enabledTools, maxArgBytes: 256 });
    assert.equal(parsed.ok, false, `expected reject for ${JSON.stringify(call)}`);
  }

  const validHa = parseToolCallRequest(
    { id: "call_ok_1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "kitchen light" } },
    { haRegistry, enabledTools },
  );
  assert.equal(validHa.ok, true);
  assert.equal(validHa.target.entityId, "light.kitchen_main");
  assert.equal(validHa.target.domain, "light");
});

test("HA executor calls exact get_entity_state and returns only whitelisted bulb/climate fields + verified freshness", async () => {
  const haCalls = [];
  const executor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    haEnabled: true,
    haConfig: {
      "Kitchen Light": "light.kitchen_main",
      "Living Room Thermostat": "climate.living_room",
    },
    callHA: async (toolName, args) => {
      haCalls.push({ toolName, args });
      if (args.entity_id === "light.kitchen_main") {
        return {
          success: true,
          entity: {
            entity_id: "light.kitchen_main",
            state: "on",
            friendly_name: "Amesh Secret House Kitchen",
            last_updated: "2026-12-07T15:29:45.000Z",
            attributes: {
              brightness: 128,
              color_temp_kelvin: 3000,
              friendly_name: "123 Main St Kitchen",
              latitude: 30.2672,
              longitude: -97.7431,
              access_token: "super-secret-token",
            },
          },
        };
      }
      return {
        entity_id: "climate.living_room",
        state: "cool",
        last_updated: "2026-12-07T15:28:00.000Z",
        attributes: {
          hvac_action: "cooling",
          current_temperature: 73.44,
          temperature: 71,
          current_humidity: 48,
          temperature_unit: "°F",
          friendly_name: "Owner Home Address HVAC",
          preset_mode: "Amesh Private Schedule",
          token: "leaked-secret",
        },
      };
    },
    now: () => BASE_NOW,
  });

  const lightRes = await executor.executeToolCall(
    { id: "ha-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: makeSession() },
  );
  assert.deepEqual(haCalls[0], { toolName: HA_ALLOWED_MCP_TOOL, args: { entity_id: "light.kitchen_main" } });
  assert.deepEqual(lightRes, {
    ok: true,
    domain: "light",
    label: "Kitchen Light",
    state: "on",
    isOn: true,
    brightnessPct: 50,
    colorTempKelvin: 3000,
    observedAt: "2026-12-07T15:29:45.000Z",
    freshnessSeconds: 15,
  });
  const lightJson = JSON.stringify(lightRes);
  for (const forbidden of ["Amesh", "Main St", "30.2672", "super-secret", "light.kitchen_main"]) {
    assert.equal(lightJson.includes(forbidden), false, `must not leak ${forbidden}`);
  }

  const climateRes = await executor.executeToolCall(
    { id: "ha-2", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Living Room Thermostat" } },
    { session: makeSession() },
  );
  assert.deepEqual(haCalls[1], { toolName: HA_ALLOWED_MCP_TOOL, args: { entity_id: "climate.living_room" } });
  assert.deepEqual(climateRes, {
    ok: true,
    domain: "climate",
    label: "Living Room Thermostat",
    hvacMode: "cool",
    hvacAction: "cooling",
    currentTemperature: 73.4,
    targetTemperature: 71,
    currentHumidity: 48,
    temperatureUnit: "F",
    observedAt: "2026-12-07T15:28:00.000Z",
    freshnessSeconds: 120,
  });
  const climateJson = JSON.stringify(climateRes);
  for (const forbidden of ["Address", "Private Schedule", "leaked-secret", "climate.living_room"]) {
    assert.equal(climateJson.includes(forbidden), false, `must not leak ${forbidden}`);
  }
});

test("sanitizeHaEntityState fails closed on entity_id mismatch and omits unverified timestamps", () => {
  const mismatch = sanitizeHaEntityState(
    { entity_id: "lock.front_door", state: "unlocked" },
    { expectedEntityId: "light.kitchen_main", expectedDomain: "light", label: "Kitchen Light", now: () => BASE_NOW },
  );
  assert.deepEqual(mismatch, { ok: false, code: "invalid_upstream_response" });

  const unverifiedTime = sanitizeHaEntityState(
    { entity_id: "light.kitchen_main", state: "off", last_updated: "2099-01-01T00:00:00Z" },
    { expectedEntityId: "light.kitchen_main", expectedDomain: "light", label: "Kitchen Light", now: () => BASE_NOW },
  );
  assert.deepEqual(unverifiedTime, {
    ok: true,
    domain: "light",
    label: "Kitchen Light",
    state: "off",
    isOn: false,
  });
  assert.equal("observedAt" in unverifiedTime, false);
  assert.equal("freshnessSeconds" in unverifiedTime, false);
});

test("Tesla transport uses fixed 127.0.0.1:8092 + opaque endpoint-path + exact tesla_charging_status with {} args and strips sensitive fields", async () => {
  const fetchCalls = [];
  const readPaths = [];

  const transport = createTeslaChargingTransport({
    configDir: "/mock/tesla-config",
    readFileImpl: async (filePath) => {
      readPaths.push(filePath);
      return `${VALID_CAPABILITY}\n`;
    },
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init, body: JSON.parse(init.body) });
      if (fetchCalls.length === 1) {
        return makeJsonResponse({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } });
      }
      // Exercise text/event-stream response format as used by server.js Tesla MCP bridge.
      const ssePayload = `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: {
          structuredContent: {
            display_name: "Amesh Model Y",
            vin: "5YJYGDEE1MF123456",
            vehicle_id: 987654321,
            latitude: 30.2672,
            longitude: -97.7431,
            address: "123 Secret Home Ln",
            supercharger_name: "Austin Supercharger",
            locked: false,
            sentry_mode: true,
            homelink_nearby: true,
            access_token: "secret-tesla-token",
            charge_state: {
              charging_state: "Charging",
              battery_level: 78,
              usable_battery_level: 77,
              charge_limit_soc: 80,
              battery_range: 241.36,
              minutes_to_full_charge: 18,
              charger_power: 11.2,
              charge_rate: 44.5,
              charge_port_door_open: true,
              charge_port_latch: "Engaged",
              timestamp: BASE_NOW - 30_000,
            },
          },
        },
      })}\n\n`;
      return makeJsonResponse(ssePayload, { contentType: "text/event-stream" });
    },
  });

  const executor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    teslaEnabled: true,
    callTeslaCharging: transport,
    now: () => BASE_NOW,
  });

  const result = await executor.executeToolCall(
    { id: "tesla-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: makeSession() },
  );

  assert.deepEqual(readPaths, ["/mock/tesla-config/endpoint-path"]);
  assert.equal(fetchCalls.length, 2);
  const expectedUrl = `http://${TESLA_FIXED_LOOPBACK_HOST}:${TESLA_FIXED_LOOPBACK_PORT}/${VALID_CAPABILITY}/mcp`;
  assert.equal(fetchCalls[0].url, expectedUrl);
  assert.equal(fetchCalls[0].init.redirect, "error");
  assert.equal(fetchCalls[0].body.method, "initialize");
  assert.equal(fetchCalls[1].url, expectedUrl);
  assert.equal(fetchCalls[1].init.redirect, "error");
  assert.equal(fetchCalls[1].body.method, "tools/call");
  assert.deepEqual(fetchCalls[1].body.params, { name: TESLA_ALLOWED_MCP_TOOL, arguments: {} });

  assert.deepEqual(result, {
    ok: true,
    chargingState: "charging",
    batteryLevelPct: 78,
    usableBatteryLevelPct: 77,
    chargeLimitPct: 80,
    batteryRangeMiles: 241.4,
    minutesToFullCharge: 18,
    chargerPowerKw: 11.2,
    chargeRateMph: 44.5,
    chargePortDoorOpen: true,
    pluggedIn: true,
    observedAt: new Date(BASE_NOW - 30_000).toISOString(),
    freshnessSeconds: 30,
  });

  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "Amesh",
    "Model Y",
    "5YJYGDEE1MF123456",
    "987654321",
    "30.2672",
    "Secret Home",
    "Austin",
    "locked",
    "sentry",
    "homelink",
    "secret-tesla-token",
    VALID_CAPABILITY,
  ]) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
  }
});

test("Tesla transport blocks endpoint steering, redirects, invalid capabilities, relative paths, oversized responses, and timeouts", async () => {
  // Invalid capability (traversal/slash/query/short)
  for (const badCap of ["short", `${VALID_CAPABILITY}/../other`, `${VALID_CAPABILITY}?host=evil`, "http://evil.com/" + VALID_CAPABILITY]) {
    const transport = createTeslaChargingTransport({
      configDir: "/mock/config",
      readFileImpl: async () => badCap,
      fetchImpl: async () => { throw new Error("should not fetch"); },
    });
    await assert.rejects(() => transport(), (err) => {
      assert.equal(err.code, "upstream_unavailable");
      assert.equal(err.message.includes(badCap), false);
      return true;
    });
  }

  // Relative configDir rejected
  const relTransport = createTeslaChargingTransport({
    configDir: "relative/config",
    readFileImpl: async () => VALID_CAPABILITY,
    fetchImpl: async () => { throw new Error("should not fetch"); },
  });
  await assert.rejects(() => relTransport(), { code: "upstream_unavailable" });

  // Redirected response rejected
  const redirectTransport = createTeslaChargingTransport({
    configDir: "/mock/config",
    readFileImpl: async () => VALID_CAPABILITY,
    fetchImpl: async () => makeJsonResponse({ jsonrpc: "2.0", id: 1, result: {} }, { redirected: true }),
  });
  await assert.rejects(() => redirectTransport(), { code: "upstream_unavailable" });

  // Streamed response exceeding maxResponseBytes rejected
  const bigTransport = createTeslaChargingTransport({
    configDir: "/mock/config",
    maxResponseBytes: 256,
    readFileImpl: async () => VALID_CAPABILITY,
    fetchImpl: async () =>
      makeJsonResponse({ jsonrpc: "2.0", id: 1, result: { padding: "x".repeat(600) } }, { streamed: true }),
  });
  await assert.rejects(() => bigTransport(), { code: "response_too_large" });

  // Hard timeout aborts hung fetch
  const timeoutTransport = createTeslaChargingTransport({
    configDir: "/mock/config",
    timeoutMs: 100,
    readFileImpl: async () => VALID_CAPABILITY,
    fetchImpl: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
  await assert.rejects(() => timeoutTransport(), { code: "upstream_timeout" });
});

test("owner/session constraints, mid-flight entitlement loss, raw error suppression, dedupe, concurrency, and rate limits", async () => {
  let currentNow = BASE_NOW;
  let entitled = true;
  let releasePending;

  const executor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    haEnabled: true,
    teslaEnabled: true,
    haConfig: { "Kitchen Light": "light.kitchen_main" },
    allowedOwnerSubjects: ["owner-amesh"],
    allowedOwnerIssuers: ["https://access.ameshalex.com"],
    callHA: async () => {
      if (releasePending === "hang") {
        return new Promise((resolve) => {
          releasePending = () => resolve({ entity_id: "light.kitchen_main", state: "on" });
        });
      }
      if (releasePending === "throw_secret") {
        throw new Error("ECONNREFUSED http://127.0.0.1:3848 token=SUPER_SECRET_RAW_ERROR");
      }
      return { entity_id: "light.kitchen_main", state: "off", last_updated: new Date(currentNow - 5000).toISOString() };
    },
    callTeslaCharging: async () => ({ charging_state: "Disconnected", battery_level: 62 }),
    limits: {
      toolTimeoutMs: 150,
      maxCallsPerWindow: 2,
      maxCallsPerSession: 3,
      rateWindowMs: 10_000,
      maxConcurrentCalls: 1,
    },
    now: () => currentNow,
  });

  // Wrong owner subject / issuer / unparked / expired rejected
  assert.equal(verifySessionEntitlement(makeSession({ parkedAcknowledged: false }), { now: () => currentNow }).ok, false);
  const wrongOwner = await executor.executeToolCall(
    { id: "c-owner", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: makeSession({ principal: { subject: "intruder", issuer: "https://access.ameshalex.com", expires_at: BASE_NOW + 60_000 } }) },
  );
  assert.deepEqual(wrongOwner, { ok: false, code: "session_entitlement_lost" });

  // Raw error never leaked
  releasePending = "throw_secret";
  const errRes = await executor.executeToolCall(
    { id: "c-err", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: makeSession({ sessionId: "sess-error-check-1" }) },
  );
  assert.deepEqual(errRes, { ok: false, code: "upstream_unavailable" });
  assert.equal(JSON.stringify(errRes).includes("SUPER_SECRET"), false);
  releasePending = null;

  // Mid-flight entitlement loss discards upstream result
  const midFlightSession = makeSession({ sessionId: "sess-midflight-1", isEntitled: () => entitled });
  releasePending = "hang";
  const inFlightPromise = executor.executeToolCall(
    { id: "c-mid", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: midFlightSession },
  );
  // Concurrent second call rejected as tool_busy
  const concurrentRes = await executor.executeToolCall(
    { id: "c-busy", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: makeSession({ sessionId: "sess-other-1234" }) },
  );
  assert.deepEqual(concurrentRes, { ok: false, code: "tool_busy" });

  entitled = false;
  releasePending();
  const midRes = await inFlightPromise;
  assert.deepEqual(midRes, { ok: false, code: "session_entitlement_lost" });
  entitled = true;
  releasePending = null;

  // Dedupe + sliding rate window + session cap
  const rateSession = makeSession({ sessionId: "sess-rate-123456" });
  const r1 = await executor.executeToolCall(
    { id: "dup-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: rateSession },
  );
  assert.equal(r1.ok, true);
  const dup = await executor.executeToolCall(
    { id: "dup-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: rateSession },
  );
  assert.deepEqual(dup, { ok: false, code: "duplicate_tool_call" });

  const r2 = await executor.executeToolCall(
    { id: "rate-2", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: rateSession },
  );
  assert.equal(r2.ok, true);

  // Third call in same 10s window is rate-limited
  const limited = await executor.executeToolCall(
    { id: "rate-3", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: rateSession },
  );
  assert.deepEqual(limited, { ok: false, code: "rate_limited" });

  // Advance clock past window; 3rd session call succeeds, 4th hits maxCallsPerSession
  currentNow += 11_000;
  const r3 = await executor.executeToolCall(
    { id: "rate-3", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: rateSession },
  );
  assert.equal(r3.ok, true);
  currentNow += 11_000;
  const sessionCapped = await executor.executeToolCall(
    { id: "rate-4", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: rateSession },
  );
  assert.deepEqual(sessionCapped, { ok: false, code: "rate_limited" });
});

test("fullscreen server tool validation refuses model-only calls and requires matching finalized owner transcript", async () => {
  const executor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    fullscreenEnabled: true,
    now: () => BASE_NOW,
  });
  const session = makeSession({ sessionId: "sess-fullscreen-1" });

  // No turn/transcript
  const noTurn = await executor.executeToolCall(
    { id: "fs-1", name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, args: {} },
    { session },
  );
  assert.deepEqual(noTurn, { ok: false, code: "intent_not_confirmed" });

  // Unfinalized transcript rejected
  const unfinalized = await executor.executeToolCall(
    { id: "fs-2", name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, args: {} },
    { session, turn: { turnId: "t-1", finalized: false, ownerTranscript: "go fullscreen" } },
  );
  assert.deepEqual(unfinalized, { ok: false, code: "intent_not_confirmed" });

  // Direction mismatch rejected
  const mismatch = await executor.executeToolCall(
    { id: "fs-3", name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, args: {} },
    { session, turn: { turnId: "t-1", finalized: true, ownerTranscript: "exit fullscreen" } },
  );
  assert.deepEqual(mismatch, { ok: false, code: "intent_not_confirmed" });

  // Negated or compound rejected
  assert.equal(matchOwnerFullscreenTranscript("don't go fullscreen").matched, false);
  assert.equal(matchOwnerFullscreenTranscript("go fullscreen and turn on kitchen light").matched, false);

  // Matching finalized transcript produces narrow client intent descriptor (never executes server-side)
  const confirmed = await executor.executeToolCall(
    { id: "fs-4", name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, args: {} },
    { session, turn: { turnId: "t-2", finalized: true, ownerTranscript: "please go fullscreen" } },
  );
  assert.deepEqual(confirmed, {
    ok: true,
    kind: "client_fullscreen_intent",
    action: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN,
    callId: "fs-4",
    turnId: "t-2",
    requiresClientVerification: true,
  });

  // Tool response byte limit enforced
  const oversized = buildGeminiLiveToolResponse(
    { callId: "fs-4", name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, result: { ok: true, blob: "z".repeat(2000) } },
    { maxToolResponseBytes: 256 },
  );
  assert.deepEqual(oversized.toolResponse.functionResponses[0].response, { ok: false, code: "response_too_large" });
});

test("sanitizeTeslaChargingStatus fails closed on empty/non-charging payloads", () => {
  assert.deepEqual(sanitizeTeslaChargingStatus({ vin: "5YJ", latitude: 30.2 }), {
    ok: false,
    code: "invalid_upstream_response",
  });
  assert.deepEqual(
    sanitizeTeslaChargingStatus({
      observed_at: new Date(BASE_NOW - 5_000).toISOString(),
      source: "Tesla Fleet API live request",
      data: { charge_state: { vin: "private" }, vin: "private" },
    }),
    { ok: false, code: "invalid_upstream_response" },
  );
});

test("Tesla Fleet live wrapper data.charge_state returns only sanitized fields, verified provider/observed timestamp, no VIN/leaks, and no extra MCP actions", async () => {
  const fetchCalls = [];
  const providerTimestampMs = BASE_NOW - 25_000;
  const wrapperObservedAt = new Date(BASE_NOW - 5_000).toISOString();
  const verifiedWrapperPayload = {
    observed_at: wrapperObservedAt,
    source: "Tesla Fleet API live request",
    data: {
      charge_state: {
        battery_level: 62,
        charging_state: "Charging",
        timestamp: providerTimestampMs,
      },
      vin: "private",
    },
  };

  const transport = createTeslaChargingTransport({
    configDir: "/mock/tesla-config",
    readFileImpl: async () => `${VALID_CAPABILITY}\n`,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      fetchCalls.push({ url, init, body });
      if (fetchCalls.length === 1) {
        return makeJsonResponse({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } });
      }
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: 2,
        result: {
          content: [{ type: "text", text: JSON.stringify(verifiedWrapperPayload) }],
        },
      });
    },
  });

  const executor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    teslaEnabled: true,
    callTeslaCharging: transport,
    now: () => BASE_NOW,
  });

  const result = await executor.executeToolCall(
    { id: "tesla-wrapper-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: makeSession({ sessionId: "sess-tesla-wrapper-1" }) },
  );

  // Only initialize + exact tesla_charging_status with {} args; no extra MCP actions.
  assert.equal(fetchCalls.length, 2);
  assert.deepEqual(fetchCalls.map((c) => c.body.method), ["initialize", "tools/call"]);
  assert.deepEqual(fetchCalls[1].body.params, { name: TESLA_ALLOWED_MCP_TOOL, arguments: {} });
  assert.equal(
    fetchCalls[1].url,
    `http://${TESLA_FIXED_LOOPBACK_HOST}:${TESLA_FIXED_LOOPBACK_PORT}/${VALID_CAPABILITY}/mcp`,
  );
  assert.equal(fetchCalls[1].init.redirect, "error");

  // Only whitelisted sanitized fields + provider timestamp.
  assert.deepEqual(result, {
    ok: true,
    chargingState: "charging",
    batteryLevelPct: 62,
    pluggedIn: true,
    observedAt: new Date(providerTimestampMs).toISOString(),
    freshnessSeconds: 25,
  });

  const serialized = JSON.stringify(result);
  for (const forbidden of ["vin", "private", "Tesla Fleet API", "source", "charge_state", "data", VALID_CAPABILITY]) {
    assert.equal(serialized.includes(forbidden), false, `must not leak ${forbidden}`);
  }

  // Fallback to wrapper observed_at when provider charge_state.timestamp is omitted or unverified.
  const withoutProviderTs = sanitizeTeslaChargingStatus(
    {
      observed_at: wrapperObservedAt,
      source: "Tesla Fleet API live request",
      data: {
        charge_state: {
          battery_level: 62,
          charging_state: "Charging",
        },
        vin: "private",
      },
    },
    { now: () => BASE_NOW },
  );
  assert.deepEqual(withoutProviderTs, {
    ok: true,
    chargingState: "charging",
    batteryLevelPct: 62,
    pluggedIn: true,
    observedAt: wrapperObservedAt,
    freshnessSeconds: 5,
  });

  const invalidProviderTs = sanitizeTeslaChargingStatus(
    {
      observed_at: wrapperObservedAt,
      source: "Tesla Fleet API live request",
      data: {
        charge_state: {
          battery_level: 62,
          charging_state: "Charging",
          timestamp: BASE_NOW + 600_000,
        },
        vin: "private",
      },
    },
    { now: () => BASE_NOW },
  );
  assert.deepEqual(invalidProviderTs, {
    ok: true,
    chargingState: "charging",
    batteryLevelPct: 62,
    pluggedIn: true,
    observedAt: wrapperObservedAt,
    freshnessSeconds: 5,
  });

  // Existing aliases remain supported (flat data wrapper and charging wrapper).
  const flatDataAlias = sanitizeTeslaChargingStatus(
    {
      observed_at: wrapperObservedAt,
      data: {
        battery_level: 71,
        charging_state: "Stopped",
        vin: "private",
      },
    },
    { now: () => BASE_NOW },
  );
  assert.deepEqual(flatDataAlias, {
    ok: true,
    chargingState: "stopped",
    batteryLevelPct: 71,
    pluggedIn: true,
    observedAt: wrapperObservedAt,
    freshnessSeconds: 5,
  });

  const chargingAlias = sanitizeTeslaChargingStatus(
    {
      charging: {
        battery_level: 55,
        charging_state: "Disconnected",
        timestamp: BASE_NOW - 12_000,
      },
      vin: "private",
    },
    { now: () => BASE_NOW },
  );
  assert.deepEqual(chargingAlias, {
    ok: true,
    chargingState: "disconnected",
    batteryLevelPct: 55,
    pluggedIn: false,
    observedAt: new Date(BASE_NOW - 12_000).toISOString(),
    freshnessSeconds: 12,
  });
});

test("HA hard timeout, oversized adapter payload, Tesla JSON text content, MCP error suppression, and clearSession", async () => {
  // HA hard timeout
  const timeoutExecutor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    haEnabled: true,
    haConfig: { "Kitchen Light": "light.kitchen_main" },
    callHA: () => new Promise(() => {}),
    limits: { toolTimeoutMs: 60 },
    now: () => BASE_NOW,
  });
  const timedOut = await timeoutExecutor.executeToolCall(
    { id: "ha-to-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: makeSession({ sessionId: "sess-ha-timeout-1" }) },
  );
  assert.deepEqual(timedOut, { ok: false, code: "upstream_timeout" });

  // Oversized HA adapter payload rejected
  const bigHaExecutor = createTeslaMonGeminiToolExecutor({
    enabled: true,
    haEnabled: true,
    haConfig: { "Kitchen Light": "light.kitchen_main" },
    callHA: async () => ({ entity_id: "light.kitchen_main", state: "on", attributes: { dump: "x".repeat(4000) } }),
    limits: { maxResponseBytes: 512 },
    now: () => BASE_NOW,
  });
  const tooBig = await bigHaExecutor.executeToolCall(
    { id: "ha-big-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS, args: { label: "Kitchen Light" } },
    { session: makeSession({ sessionId: "sess-ha-big-1" }) },
  );
  assert.deepEqual(tooBig, { ok: false, code: "response_too_large" });

  // Tesla JSON text content part + hours-to-minutes conversion + clearSession
  let rpcCount = 0;
  const textTransport = createTeslaChargingTransport({
    configDir: "/mock/config",
    readFileImpl: async () => VALID_CAPABILITY,
    fetchImpl: async () => {
      rpcCount += 1;
      if (rpcCount % 2 === 1) {
        return makeJsonResponse({ jsonrpc: "2.0", id: rpcCount, result: { protocolVersion: "2025-03-26" } });
      }
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: rpcCount,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                charging_state: "Complete",
                battery_level: 80,
                time_to_full_charge: 1.5,
                observed_at: "2026-12-07T15:29:00Z",
              }),
            },
          ],
        },
      });
    },
  });

  const teslaExec = createTeslaMonGeminiToolExecutor({
    enabled: true,
    teslaEnabled: true,
    callTeslaCharging: textTransport,
    limits: { maxCallsPerSession: 1 },
    now: () => BASE_NOW,
  });
  const sess = makeSession({ sessionId: "sess-clear-12345" });
  const ok1 = await teslaExec.executeToolCall(
    { id: "t-json-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: sess },
  );
  assert.equal(ok1.ok, true);
  assert.equal(ok1.chargingState, "complete");
  assert.equal(ok1.minutesToFullCharge, 90);
  assert.equal(ok1.pluggedIn, true);
  assert.equal(ok1.freshnessSeconds, 60);

  // clearSession clears per-session limits and seenCallIds
  teslaExec.clearSession(sess.sessionId);
  const ok2 = await teslaExec.executeToolCall(
    { id: "t-json-1", name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS, args: {} },
    { session: sess },
  );
  assert.equal(ok2.ok, true);

  // Tesla JSON-RPC error suppresses raw upstream error message
  let errStep = 0;
  const errTransport = createTeslaChargingTransport({
    configDir: "/mock/config",
    readFileImpl: async () => VALID_CAPABILITY,
    fetchImpl: async () => {
      errStep += 1;
      if (errStep === 1) return makeJsonResponse({ jsonrpc: "2.0", id: 1, result: {} });
      return makeJsonResponse({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32000, message: "SECRET_TOKEN_12345 internal stack" },
      });
    },
  });
  await assert.rejects(() => errTransport(), (err) => {
    assert.equal(err.code, "upstream_unavailable");
    assert.equal(err.message.includes("SECRET_TOKEN"), false);
    return true;
  });

  // Server fullscreen transcript matcher aligns with browser matcher
  assert.deepEqual(matchOwnerFullscreenTranscript("can you make it fullscreen"), {
    matched: true,
    action: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN,
    reason: "matched",
  });
});

test("Obsidian searches can select one complete topic in a finalized lookup", () => {
  const transcript = "Find the latest Apollo Media and Garden Planning notes in Obsidian";
  assert.equal(obsidianQueryEntailedByTranscript("Apollo Media", transcript), true);
  assert.equal(obsidianQueryEntailedByTranscript("Garden Planning", transcript), true);
  assert.equal(obsidianQueryEntailedByTranscript("Apollo Media Garden Planning", transcript), true);
  assert.equal(obsidianQueryEntailedByTranscript("Planning", transcript), false);
  assert.equal(obsidianQueryEntailedByTranscript("Apollo Media", "Look up recent notes about Apollo Media"), true);
});

test("Obsidian authorization excludes unrelated clauses and preserves private lookup limits", () => {
  const candidates = [
    ["Video Catalog", "Find Apollo Media notes in Obsidian and please play Video Catalog"],
    ["School Schedule", "Find Apollo Media notes in Obsidian. What is the School Schedule?"],
    ["Apollo Media", "Find Apollo Media"],
    ["Apollo Media", ""],
    ["Apollo Media", "Do not find Apollo Media notes in Obsidian"],
    ["Apollo Media", "Show all my notes in the Obsidian vault about Apollo Media"],
    ["Apollo Media passwords", "Find Apollo Media passwords in Obsidian"],
  ];
  for (const [query, transcript] of candidates)
    assert.equal(obsidianQueryEntailedByTranscript(query, transcript), false);
});

test("Obsidian update lookup preserves exact topic and refuses corrected requests", () => {
  const spoken = "Can you find the latest updates in Obsidian notes about YT Streamer?";
  assert.equal(obsidianQueryEntailedByTranscript("YT Streamer", spoken), true);
  assert.equal(obsidianQueryEntailedByTranscript("latest updates YT Streamer", spoken), true);
  assert.equal(obsidianQueryEntailedByTranscript("Streamer", spoken), false);
  assert.equal(obsidianQueryEntailedByTranscript("YT Streamer and Orion", spoken), false);
  assert.equal(obsidianQueryEntailedByTranscript("YT Streamer", spoken + " Actually, find Orion notes instead."), false);
});

test("Obsidian natural lookup uses only the explicitly spoken topic", () => {
  const valid = [
    "Can you look for the latest notes on Apollo Media in Obsidian?",
    "What are my latest notes about Apollo Media in Obsidian?",
    "What did I write about Apollo Media in my Obsidian notes?",
    "Can you search my Obsidian vault for anything related to Apollo Media?",
    "Could you see if there’s anything in my Obsidian vault about Apollo Media?",
  ];
  for (const text of valid) {
    assert.equal(obsidianQueryEntailedByTranscript("Apollo Media", text), true, text);
    assert.equal(obsidianQueryEntailedByTranscript("Apollo", text), false, text);
    assert.equal(obsidianQueryEntailedByTranscript("Video Catalog", text + " Then play Video Catalog."), false, text);
  }
  assert.equal(obsidianQueryEntailedByTranscript("passwords", "Look for my notes about passwords in Obsidian"), false);
  assert.equal(obsidianQueryEntailedByTranscript("Apollo Media", "Don't look for notes about Apollo Media in Obsidian"), false);
  assert.equal(obsidianQueryEntailedByTranscript("Apollo Media", "What did I write about Apollo Media?"), false);
});

test("live light scopes dispatch one exact named bulb, a discovered room, or the bounded home set", async () => {
  const active = {
    "Game Room Bulb 1": "light.bulb_1",
    "Screen Accent 2": "light.hue_bar",
    "Kitchen Lamp": "light.kitchen_lamp",
    ...Object.fromEntries(Array.from({ length: 79 }, (_, i) => ["Upstairs Fixture " + i, "light.fixture_" + i])),
  };
  const knownIds = Object.values(active);
  const current = Object.fromEntries(knownIds.map(id => [id, "on"]));
  current["light.fixture_78"] = "unavailable";
  const commands = [];
  let roomMembers = ["light.bulb_1", "light.hue_bar", "light.not_authorized"];
  const executor = createTeslaMonGeminiToolExecutor({
    enabled: true, haLightWriteEnabled: true, haLightScopesEnabled: true,
    haLightWriteConfig: active, now: () => BASE_NOW,
    authorizePrincipal: principal => principal?.subject === "owner-amesh",
    callHA: async (name, args) => {
      if (name === "list_entities") return {
        offset: args.offset, has_more: false,
        items: [
          { entity_id: "light.room_group", friendly_name: "Gaming Room" },
          { entity_id: "light.hue_bar", friendly_name: "Screen Accent Two", area: null },
          { entity_id: "light.kitchen_lamp", friendly_name: "Kitchen Lamp", area: "Kitchen" },
        ],
      };
      if (name === "get_entity_state") {
        const row = id => id === "light.room_group"
          ? { entity_id: id, state: "on", attributes: { entity_id: roomMembers } }
          : { entity_id: id, state: current[id], attributes: {} };
        if (!Array.isArray(args.entity_id)) return { data: row(args.entity_id) };
        return { data: { states: Object.fromEntries(args.entity_id.map(id => [id, row(id)])) } };
      }
      assert.equal(name, "control_light");
      assert.equal(args.confirm, true);
      assert.ok(args.entity_ids.length <= 10);
      assert.ok(args.entity_ids.every(id => knownIds.includes(id)));
      commands.push(args);
      for (const id of args.entity_ids) current[id] = args.action === "turn_off" ? "off" : "on";
      return { success: true };
    },
  });
  const session = makeSession();
  const call = (id, label, command = "turn_off") => ({
    id, name: TESLAMON_GEMINI_TOOL_NAMES.CONTROL_HOME_LIGHT, args: { label, command },
  });
  const owner = (id, ownerTranscript) => ({ turnId: id, ownerTranscript });
  const run = async (request, turn, signature) => executor.executeToolCall(request, {
    session, turn, ...(signature ? { confirmation: { confirmed: true, scopeSignature: signature } } : {}),
  });

  const single = call("single", "Screen Accent 2");
  const singleTurn = owner("t1", "Hey Gemini, turn off Screen Accent Two");
  const singlePending = await run(single, singleTurn);
  assert.equal(singlePending.kind, "ha_light_write_confirmation_required");
  assert.equal(commands.length, 0);
  assert.equal((await run(single, singleTurn, singlePending.scopeSignature)).verified, true);
  assert.deepEqual(commands[0].entity_ids, ["light.hue_bar"]);

  const room = call("room", "Gaming Room Lights");
  const roomTurn = owner("t2", "Turn off all the game room lights");
  const roomPending = await run(room, roomTurn);
  assert.equal(roomPending.entityCount, 2);
  // Changed room membership cannot inherit an existing confirmation.
  roomMembers = ["light.kitchen_lamp"];
  assert.equal((await run(room, roomTurn, roomPending.scopeSignature)).ok, false);
  assert.equal(commands.length, 1);
  roomMembers = ["light.bulb_1", "light.hue_bar", "light.not_authorized"];
  assert.equal((await run(room, roomTurn, roomPending.scopeSignature)).lightCount, 2);
  assert.deepEqual(commands[1].entity_ids, ["light.bulb_1"]);

  const home = call("home", "All Home Lights");
  const homeTurn = owner("t3", "Turn off all the lights");
  const homePending = await run(home, homeTurn);
  assert.equal(homePending.entityCount, 82);
  assert.equal(commands.length, 2);
  const result = await run(home, homeTurn, homePending.scopeSignature);
  assert.deepEqual(result, { ok: false, code: "lights_partially_applied", unavailableCount: 1, verifiedCount: 81 });
  assert.equal(current["light.fixture_78"], "unavailable");
  assert.ok(commands.slice(2).every(c => c.action === "turn_off"));
  assert.ok(Object.entries(current).filter(([id]) => id !== "light.fixture_78").every(([, state]) => state === "off"));

  for (const [id, label, transcript, action] of [
    ["unsafe1", "Game Room Lights", "Turn off all the lights", "turn_off"],
    ["unsafe2", "All Home Lights", "Turn off all the lights and unlock the door", "turn_off"],
    ["unsafe3", "All Home Lights", "Turn on all the lights", "turn_on"],
    ["unsafe4", "Kitchen Lamp", "Is the kitchen lamp off?", "turn_off"],
  ]) {
    assert.equal((await run(call(id, label, action), owner(id, transcript))).ok, false, id);
  }
});
