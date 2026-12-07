// Privacy-default-off, read-only Home Assistant / Tesla status tools and
// narrow Streamer fullscreen intent validator for TeslaMon Gemini Live.
//
// Security invariants:
// - Disabled by default (master `enabled` + per-capability gates default false).
// - No live calls unless explicitly enabled AND authorized by an active,
//   signed-in, parked owner session whose entitlement remains valid end-to-end.
// - Home Assistant: ONLY exact `get_entity_state` via `callHA` (or DI),
//   strictly for owner-configured labels mapped to `light.*` or `climate.*`.
// - Tesla: ONLY exact `tesla_charging_status` with `{}` args over fixed
//   loopback `http://127.0.0.1:8092/<opaque-endpoint-path>/mcp` (or DI);
//   never `tesla_pull_over`, never unverified aliases, never redirect-steered.
// - Model can NEVER supply entity paths, URLs, HTTP methods, MCP tool names,
//   vehicle IDs, or arbitrary state queries.
// - Outputs contain ONLY whitelisted finite fields and verified freshness;
//   never names, addresses, coordinates, locks, cameras, garage controls,
//   tokens, raw errors, or raw MCP responses.
// - Fullscreen tool calls NEVER execute on the server and NEVER authorize on
//   model output alone; they require matching finalized owner-transcript intent
//   in the same turn and hand off only a narrow client intent descriptor.

import fs from "node:fs/promises";
import path from "node:path";
import { callHA as defaultCallHA } from "./teslamon-device-mcp.js";

export const TESLAMON_GEMINI_TOOL_NAMES = Object.freeze({
  GET_HOME_STATUS: "get_home_entity_status",
  GET_TESLA_CHARGING_STATUS: "get_tesla_charging_status",
  REQUEST_FULLSCREEN: "request_fullscreen",
  EXIT_FULLSCREEN: "exit_fullscreen",
});

export const ALLOWED_HA_DOMAINS = Object.freeze(new Set(["light", "climate"]));
export const HA_ALLOWED_MCP_TOOL = "get_entity_state";
export const TESLA_ALLOWED_MCP_TOOL = "tesla_charging_status";
export const TESLA_FIXED_LOOPBACK_HOST = "127.0.0.1";
export const TESLA_FIXED_LOOPBACK_PORT = 8092;
export const TESLA_ENDPOINT_PATH_FILENAME = "endpoint-path";

export const TESLAMON_GEMINI_TOOLS_LIMITS = Object.freeze({
  toolTimeoutMs: 4500,
  maxCallsPerSession: 12,
  maxCallsPerWindow: 6,
  rateWindowMs: 60_000,
  maxConcurrentCalls: 1,
  maxArgBytes: 256,
  maxResponseBytes: 32_768,
  maxToolResponseBytes: 1024,
  maxHaLabels: 64,
  maxSeenCallIds: 128,
});

const ENTITY_ID_PATTERN = /^(light|climate)\.[a-z0-9_]{1,100}$/;
const LABEL_PATTERN = /^[\p{L}\p{N} '\-]{2,60}$/u;
const CALL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const TURN_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const CAPABILITY_PATTERN = /^[A-Za-z0-9]{40,256}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const DISALLOWED_LABEL_TOKENS = /(?:https?:\/\/|www\.|\.|\/|\\|:|\b(?:get|post|put|patch|delete|head|options)\b|\b(?:lock|camera|garage|cover|alarm|unlock|vin|vehicle_id|entity_id)\b)/i;

const MIN_VERIFIED_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_FUTURE_SKEW_MS = 60_000;

const LIGHT_STATES = Object.freeze(new Set(["on", "off", "unavailable", "unknown"]));
const CLIMATE_MODES = Object.freeze(
  new Set(["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only", "unavailable", "unknown"]),
);
const CLIMATE_ACTIONS = Object.freeze(
  new Set(["heating", "cooling", "idle", "off", "drying", "fan", "preheating", "defrosting"]),
);
const TESLA_CHARGING_STATES = Object.freeze(
  new Map([
    ["charging", "charging"],
    ["complete", "complete"],
    ["completed", "complete"],
    ["disconnected", "disconnected"],
    ["stopped", "stopped"],
    ["starting", "starting"],
    ["nopower", "no_power"],
    ["no_power", "no_power"],
    ["no power", "no_power"],
    ["unknown", "unknown"],
  ]),
);

const FULLSCREEN_NEGATION_RE = /\b(?:don'?t|do not|not|never|no|cancel|abort|avoid|without)\b/i;
const FULLSCREEN_QUESTION_RE = /^(?:is|are|was|were|am|what|how|check|tell me|status)\b/i;
const FULLSCREEN_COMPOUND_RE = /(?:\b(?:and(?: then)?|then|also|plus)\b|[,;])\s*(?:play|watch|pause|resume|stop|turn|switch|set|open|close|unlock|lock|dim|check|start|find|search|navigate|drive|pull)/i;
const EXIT_FULLSCREEN_RE = /^(?:(?:please|can you|could you|would you)\s+)*(?:(?:exit|leave|close|quit|stop|turn off|disable|minimize|get out of|go out of|out of)\s+(?:the\s+|this\s+)?(?:(?:streamer|video|player)\s+)?full[\s-]?screen(?:\s+mode)?|unfullscreen)(?:\s+please)?$/i;
const ENTER_FULLSCREEN_RE = /^(?:(?:please|can you|could you|would you)\s+)*(?:(?:go|enter|turn on|enable|open|show|switch to|expand to|put(?:\s+(?:it|this|the\s+(?:video|player|streamer)))?\s+(?:in|into)|make(?:\s+(?:it|this|the\s+(?:video|player|streamer)))?)\s+)?(?:the\s+)?full[\s-]?screen(?:\s+mode)?(?:\s+please)?$/i;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(obj, sortedExpected) {
  const keys = Object.keys(obj).sort();
  return keys.length === sortedExpected.length && keys.every((k, i) => k === sortedExpected[i]);
}

function resolveLimits(overrides = {}) {
  if (!isPlainObject(overrides)) throw new TypeError("invalid_tool_limits");
  const merged = { ...TESLAMON_GEMINI_TOOLS_LIMITS };
  for (const key of Object.keys(overrides)) {
    if (!Object.prototype.hasOwnProperty.call(TESLAMON_GEMINI_TOOLS_LIMITS, key)) {
      throw new RangeError(`unknown_tool_limit:${key}`);
    }
    const value = overrides[key];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`invalid_tool_limit:${key}`);
    }
    merged[key] = value;
  }
  merged.toolTimeoutMs = Math.min(merged.toolTimeoutMs, 10_000);
  merged.maxArgBytes = Math.min(merged.maxArgBytes, 1024);
  merged.maxResponseBytes = Math.min(merged.maxResponseBytes, 131_072);
  merged.maxToolResponseBytes = Math.min(merged.maxToolResponseBytes, 2048);
  merged.maxHaLabels = Math.min(merged.maxHaLabels, 128);
  return Object.freeze(merged);
}

export function normalizeOwnerLabel(rawLabel) {
  if (typeof rawLabel !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(rawLabel)) return null;
  const collapsed = rawLabel.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!LABEL_PATTERN.test(collapsed)) return null;
  if (DISALLOWED_LABEL_TOKENS.test(collapsed)) return null;
  return collapsed.toLowerCase();
}

/**
 * Compile and validate an owner-configured mapping of human labels -> HA entity_id.
 * Only `light.*` and `climate.*` domains are permitted.
 * Accepts either a plain object `{ "Kitchen Light": "light.kitchen_main" }`
 * or an array of `{ label, entity_id }` entries.
 */
export function validateOwnerHaConfig(rawConfig, { maxEntries = TESLAMON_GEMINI_TOOLS_LIMITS.maxHaLabels } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("invalid_max_entries");
  }
  const byNormalizedLabel = new Map();
  const orderedEntries = [];

  if (rawConfig == null) {
    return Object.freeze({
      size: 0,
      resolve: () => null,
      listLabels: () => Object.freeze([]),
      entries: Object.freeze([]),
    });
  }

  let pairs;
  if (Array.isArray(rawConfig)) {
    pairs = rawConfig.map((entry) => {
      if (!isPlainObject(entry)) throw Object.assign(new Error("invalid_ha_config_entry"), { code: "invalid_ha_config" });
      if (!exactKeys(entry, ["entity_id", "label"])) {
        throw Object.assign(new Error("invalid_ha_config_keys"), { code: "invalid_ha_config" });
      }
      return [entry.label, entry.entity_id];
    });
  } else if (isPlainObject(rawConfig)) {
    pairs = Object.entries(rawConfig);
  } else {
    throw Object.assign(new Error("invalid_ha_config_type"), { code: "invalid_ha_config" });
  }

  if (pairs.length > maxEntries) {
    throw Object.assign(new Error("ha_config_too_many_entries"), { code: "invalid_ha_config" });
  }

  for (const [rawLabel, rawEntityId] of pairs) {
    if (typeof rawLabel !== "string" || FORBIDDEN_KEYS.has(rawLabel)) {
      throw Object.assign(new Error("invalid_ha_config_label"), { code: "invalid_ha_config" });
    }
    const normalizedLabel = normalizeOwnerLabel(rawLabel);
    if (!normalizedLabel) {
      throw Object.assign(new Error("invalid_ha_config_label"), { code: "invalid_ha_config" });
    }
    if (typeof rawEntityId !== "string") {
      throw Object.assign(new Error("invalid_ha_config_entity"), { code: "invalid_ha_config" });
    }
    const entityId = rawEntityId.trim();
    if (!ENTITY_ID_PATTERN.test(entityId)) {
      throw Object.assign(new Error("disallowed_ha_entity_domain"), { code: "invalid_ha_config" });
    }
    const domain = entityId.slice(0, entityId.indexOf("."));
    if (!ALLOWED_HA_DOMAINS.has(domain)) {
      throw Object.assign(new Error("disallowed_ha_entity_domain"), { code: "invalid_ha_config" });
    }
    if (byNormalizedLabel.has(normalizedLabel)) {
      throw Object.assign(new Error("duplicate_ha_config_label"), { code: "invalid_ha_config" });
    }
    const displayLabel = rawLabel.normalize("NFKC").trim().replace(/\s+/g, " ");
    const record = Object.freeze({
      label: displayLabel,
      normalizedLabel,
      entityId,
      domain,
    });
    byNormalizedLabel.set(normalizedLabel, record);
    orderedEntries.push(record);
  }

  const frozenLabels = Object.freeze(orderedEntries.map((entry) => entry.label));
  const frozenEntries = Object.freeze(orderedEntries);

  return Object.freeze({
    size: frozenEntries.length,
    resolve(label) {
      const normalized = normalizeOwnerLabel(label);
      if (!normalized) return null;
      return byNormalizedLabel.get(normalized) || null;
    },
    listLabels() {
      return frozenLabels;
    },
    entries: frozenEntries,
  });
}

/**
 * Pure explicit owner-transcript matcher for Streamer fullscreen intent.
 * Mirrors the browser controller so neither server nor browser executes on
 * ambiguous, negated, compound, or question utterances.
 */
export function matchOwnerFullscreenTranscript(text) {
  if (typeof text !== "string") return { matched: false, action: null, reason: "missing_transcript" };
  if (/[\x00-\x1f\x7f]/.test(text)) return { matched: false, action: null, reason: "invalid_transcript" };
  const cleaned = text.normalize("NFKC").trim().replace(/\s+/g, " ").replace(/[.!?]+$/g, "").trim();
  if (!cleaned || cleaned.length > 160) return { matched: false, action: null, reason: "invalid_transcript" };
  if (/(?:https?:\/\/|www\.)/i.test(cleaned)) return { matched: false, action: null, reason: "disallowed_content" };
  if (FULLSCREEN_NEGATION_RE.test(cleaned)) return { matched: false, action: null, reason: "negated_intent" };
  if (FULLSCREEN_QUESTION_RE.test(cleaned)) return { matched: false, action: null, reason: "question_not_command" };
  if (FULLSCREEN_COMPOUND_RE.test(cleaned)) return { matched: false, action: null, reason: "compound_request" };
  if (EXIT_FULLSCREEN_RE.test(cleaned)) {
    return { matched: true, action: TESLAMON_GEMINI_TOOL_NAMES.EXIT_FULLSCREEN, reason: "matched" };
  }
  if (ENTER_FULLSCREEN_RE.test(cleaned)) {
    return { matched: true, action: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN, reason: "matched" };
  }
  return { matched: false, action: null, reason: "no_fullscreen_intent" };
}

function parseVerifiedTimestamp(candidates, nowMs) {
  for (const raw of candidates) {
    if (raw == null) continue;
    let ms = NaN;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      // Accept Unix epoch in seconds (10 digits) or milliseconds (13 digits).
      if (raw >= 1e9 && raw < 1e11) ms = Math.round(raw * 1000);
      else if (raw >= 1e12 && raw < 1e14) ms = Math.round(raw);
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
        ms = Date.parse(trimmed);
      }
    }
    if (
      Number.isFinite(ms) &&
      ms >= MIN_VERIFIED_EPOCH_MS &&
      Number.isFinite(nowMs) &&
      ms <= nowMs + MAX_FUTURE_SKEW_MS
    ) {
      return {
        observedAt: new Date(ms).toISOString(),
        freshnessSeconds: Math.max(0, Math.round((nowMs - ms) / 1000)),
      };
    }
  }
  return null;
}

function finiteNumberInRange(value, min, max, decimals = 1) {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") return null;
  const num = typeof value === "number" ? value : typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isFinite(num) || num < min || num > max) return null;
  const factor = 10 ** decimals;
  return Math.round(num * factor) / factor;
}

function normalizeTempUnit(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toUpperCase();
  if (cleaned === "F" || cleaned === "°F") return "F";
  if (cleaned === "C" || cleaned === "°C") return "C";
  return null;
}

/**
 * Extract ONLY whitelisted finite bulb/climate fields and verified timestamp/freshness
 * from a Home Assistant `get_entity_state` payload.
 * Never returns friendly names, addresses, coordinates, entity lists, tokens, or raw attributes.
 */
export function sanitizeHaEntityState(rawPayload, { expectedEntityId, expectedDomain, label, now = Date.now } = {}) {
  if (!ALLOWED_HA_DOMAINS.has(expectedDomain)) {
    return { ok: false, code: "invalid_upstream_response" };
  }
  if (!isPlainObject(rawPayload)) {
    return { ok: false, code: "invalid_upstream_response" };
  }
  const entity = isPlainObject(rawPayload.entity) ? rawPayload.entity : rawPayload;
  if (!isPlainObject(entity)) {
    return { ok: false, code: "invalid_upstream_response" };
  }

  // Fail closed if upstream returns a different entity_id than requested.
  if (entity.entity_id !== undefined) {
    if (typeof entity.entity_id !== "string" || entity.entity_id.toLowerCase() !== expectedEntityId) {
      return { ok: false, code: "invalid_upstream_response" };
    }
  }

  const attributes = isPlainObject(entity.attributes) ? entity.attributes : {};
  const rawState = typeof entity.state === "string" ? entity.state.trim().toLowerCase() : "";
  const nowMs = Number(now());
  const verifiedTime = parseVerifiedTimestamp(
    [entity.last_updated, entity.last_changed, rawPayload.last_updated, rawPayload.observed_at],
    nowMs,
  );

  const base = {
    ok: true,
    domain: expectedDomain,
    label: String(label || ""),
  };
  if (verifiedTime) {
    base.observedAt = verifiedTime.observedAt;
    base.freshnessSeconds = verifiedTime.freshnessSeconds;
  }

  if (expectedDomain === "light") {
    const state = LIGHT_STATES.has(rawState) ? rawState : "unknown";
    const out = {
      ...base,
      state,
      isOn: state === "on" ? true : state === "off" ? false : null,
    };
    if (state === "on") {
      const pctDirect = finiteNumberInRange(attributes.brightness_pct ?? entity.brightness_pct, 0, 100, 0);
      const rawBrightness = finiteNumberInRange(attributes.brightness ?? entity.brightness, 0, 255, 0);
      if (pctDirect !== null) out.brightnessPct = pctDirect;
      else if (rawBrightness !== null) out.brightnessPct = Math.round((rawBrightness / 255) * 100);
      const kelvin = finiteNumberInRange(attributes.color_temp_kelvin ?? entity.color_temp_kelvin, 1000, 12_000, 0);
      if (kelvin !== null) out.colorTempKelvin = kelvin;
    }
    return Object.freeze(out);
  }

  // domain === "climate"
  const hvacMode = CLIMATE_MODES.has(rawState) ? rawState : "unknown";
  const rawAction = typeof attributes.hvac_action === "string" ? attributes.hvac_action.trim().toLowerCase() : "";
  const out = {
    ...base,
    hvacMode,
  };
  if (CLIMATE_ACTIONS.has(rawAction)) out.hvacAction = rawAction;

  const currentTemp = finiteNumberInRange(attributes.current_temperature ?? entity.current_temperature, -40, 150, 1);
  if (currentTemp !== null) out.currentTemperature = currentTemp;

  const targetTemp = finiteNumberInRange(attributes.temperature ?? entity.temperature, 5, 100, 1);
  if (targetTemp !== null) out.targetTemperature = targetTemp;

  const targetLow = finiteNumberInRange(attributes.target_temp_low, 5, 100, 1);
  if (targetLow !== null) out.targetTempLow = targetLow;

  const targetHigh = finiteNumberInRange(attributes.target_temp_high, 5, 100, 1);
  if (targetHigh !== null) out.targetTempHigh = targetHigh;

  const humidity = finiteNumberInRange(attributes.current_humidity ?? entity.current_humidity, 0, 100, 0);
  if (humidity !== null) out.currentHumidity = humidity;

  const unit = normalizeTempUnit(attributes.temperature_unit ?? entity.unit_of_measurement);
  if (unit !== null) out.temperatureUnit = unit;

  return Object.freeze(out);
}

/**
 * Extract ONLY whitelisted finite Tesla charging/battery status fields and
 * verified timestamp/freshness. Strips vehicle names, VINs, vehicle IDs,
 * coordinates, addresses, locks, cameras, garage controls, tokens, raw errors.
 */
export function sanitizeTeslaChargingStatus(rawPayload, { now = Date.now } = {}) {
  if (!isPlainObject(rawPayload)) {
    return { ok: false, code: "invalid_upstream_response" };
  }
  const dataWrapper = isPlainObject(rawPayload.data) ? rawPayload.data : null;
  const nested = isPlainObject(rawPayload.charge_state)
    ? rawPayload.charge_state
    : isPlainObject(rawPayload.charging)
      ? rawPayload.charging
      : isPlainObject(dataWrapper?.charge_state)
        ? dataWrapper.charge_state
        : isPlainObject(dataWrapper?.charging)
          ? dataWrapper.charging
          : dataWrapper;

  const pick = (...keys) => {
    for (const key of keys) {
      if (nested && Object.prototype.hasOwnProperty.call(nested, key) && nested[key] !== undefined) {
        return nested[key];
      }
      if (
        dataWrapper &&
        dataWrapper !== nested &&
        Object.prototype.hasOwnProperty.call(dataWrapper, key) &&
        dataWrapper[key] !== undefined
      ) {
        return dataWrapper[key];
      }
      if (Object.prototype.hasOwnProperty.call(rawPayload, key) && rawPayload[key] !== undefined) {
        return rawPayload[key];
      }
    }
    return undefined;
  };

  const rawState = pick("charging_state", "chargingState", "charge_state_name", "status");
  const normalizedStateKey = typeof rawState === "string" ? rawState.trim().toLowerCase() : "";
  const chargingState = TESLA_CHARGING_STATES.get(normalizedStateKey) || null;

  const batteryLevelPct = finiteNumberInRange(pick("battery_level", "battery_level_pct", "batteryLevelPct", "soc"), 0, 100, 0);
  const usableBatteryLevelPct = finiteNumberInRange(pick("usable_battery_level", "usableBatteryLevelPct"), 0, 100, 0);
  const chargeLimitPct = finiteNumberInRange(pick("charge_limit_soc", "charge_limit_pct", "chargeLimitPct"), 0, 100, 0);
  const batteryRangeMiles = finiteNumberInRange(pick("battery_range", "est_battery_range", "range_miles", "batteryRangeMiles"), 0, 1000, 1);

  let minutesToFullCharge = finiteNumberInRange(pick("minutes_to_full_charge", "minutesToFullCharge"), 0, 10_080, 0);
  if (minutesToFullCharge === null) {
    const hours = finiteNumberInRange(pick("time_to_full_charge", "timeToFullChargeHours"), 0, 168, 3);
    if (hours !== null) minutesToFullCharge = Math.round(hours * 60);
  }

  const chargerPowerKw = finiteNumberInRange(pick("charger_power", "charger_power_kw", "chargerPowerKw"), 0, 500, 1);
  const chargeRateMph = finiteNumberInRange(pick("charge_rate", "charge_rate_mph", "chargeRateMph"), 0, 2000, 1);

  const rawDoorOpen = pick("charge_port_door_open", "chargePortDoorOpen");
  const chargePortDoorOpen = typeof rawDoorOpen === "boolean" ? rawDoorOpen : null;

  const rawPluggedIn = pick("plugged_in", "pluggedIn");
  const rawLatch = pick("charge_port_latch", "chargePortLatch");
  let pluggedIn = null;
  if (typeof rawPluggedIn === "boolean") {
    pluggedIn = rawPluggedIn;
  } else if (typeof rawLatch === "string") {
    const latch = rawLatch.trim().toLowerCase();
    if (latch === "engaged") pluggedIn = true;
    else if (latch === "disengaged") pluggedIn = false;
  } else if (chargingState === "disconnected") {
    pluggedIn = false;
  } else if (chargingState === "charging" || chargingState === "complete" || chargingState === "starting" || chargingState === "stopped") {
    pluggedIn = true;
  }

  // Require at least one recognized finite charging/battery field to succeed.
  if (
    chargingState === null &&
    batteryLevelPct === null &&
    chargeLimitPct === null &&
    batteryRangeMiles === null
  ) {
    return { ok: false, code: "invalid_upstream_response" };
  }

  const out = {
    ok: true,
    chargingState: chargingState || "unknown",
  };
  if (batteryLevelPct !== null) out.batteryLevelPct = batteryLevelPct;
  if (usableBatteryLevelPct !== null) out.usableBatteryLevelPct = usableBatteryLevelPct;
  if (chargeLimitPct !== null) out.chargeLimitPct = chargeLimitPct;
  if (batteryRangeMiles !== null) out.batteryRangeMiles = batteryRangeMiles;
  if (minutesToFullCharge !== null) out.minutesToFullCharge = minutesToFullCharge;
  if (chargerPowerKw !== null) out.chargerPowerKw = chargerPowerKw;
  if (chargeRateMph !== null) out.chargeRateMph = chargeRateMph;
  if (chargePortDoorOpen !== null) out.chargePortDoorOpen = chargePortDoorOpen;
  if (pluggedIn !== null) out.pluggedIn = pluggedIn;

  const nowMs = Number(now());
  const verifiedTime = parseVerifiedTimestamp(
    [
      pick("timestamp", "observed_at", "observedAt", "updated_at", "updatedAt", "as_of"),
      dataWrapper?.timestamp,
      dataWrapper?.observed_at,
      rawPayload.timestamp,
      rawPayload.observed_at,
    ],
    nowMs,
  );
  if (verifiedTime) {
    out.observedAt = verifiedTime.observedAt;
    out.freshnessSeconds = verifiedTime.freshnessSeconds;
  }

  return Object.freeze(out);
}

async function readBoundedResponseText(response, maxBytes) {
  const contentLength = Number(response?.headers?.get?.("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw Object.assign(new Error("response_too_large"), { code: "response_too_large" });
  }
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw Object.assign(new Error("response_too_large"), { code: "response_too_large" });
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw Object.assign(new Error("response_too_large"), { code: "response_too_large" });
  }
  return text;
}

function parseMcpJsonRpcPayload(rawText, contentType) {
  let payload;
  if (typeof contentType === "string" && contentType.toLowerCase().includes("text/event-stream")) {
    const dataLine = rawText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: "))
      .at(-1)
      ?.slice(6);
    if (!dataLine) throw Object.assign(new Error("invalid_upstream_response"), { code: "invalid_upstream_response" });
    payload = JSON.parse(dataLine);
  } else {
    payload = JSON.parse(rawText);
  }
  if (!isPlainObject(payload) || payload.error) {
    throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
  }
  return payload.result;
}

function extractMcpToolPayload(result) {
  if (!isPlainObject(result) || result.isError === true) {
    throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
  }
  if (isPlainObject(result.structuredContent)) {
    return result.structuredContent;
  }
  const textPart = Array.isArray(result.content)
    ? result.content.find((part) => isPlainObject(part) && part.type === "text" && typeof part.text === "string")
    : null;
  if (!textPart) {
    throw Object.assign(new Error("invalid_upstream_response"), { code: "invalid_upstream_response" });
  }
  let parsed;
  try {
    parsed = JSON.parse(textPart.text);
  } catch {
    throw Object.assign(new Error("invalid_upstream_response"), { code: "invalid_upstream_response" });
  }
  if (!isPlainObject(parsed)) {
    throw Object.assign(new Error("invalid_upstream_response"), { code: "invalid_upstream_response" });
  }
  return parsed;
}

/**
 * Narrow, fixed-loopback Tesla MCP transport for `tesla_charging_status` ONLY.
 * - Fixed host `127.0.0.1` and port `8092` (cannot be steered by caller or model).
 * - Reads opaque capability from `path.join(configDir, "endpoint-path")`.
 * - Enforces `redirect: "error"`, hard timeout, and hard response byte limit.
 * - Calls ONLY `initialize` + `tools/call` for exact `tesla_charging_status` with `{}`.
 */
export function createTeslaChargingTransport({
  configDir = process.env.TESLA_PASSIVE_CONFIG ||
    path.join(process.env.HOME || "", ".config", "tesla-chatgpt-plugin"),
  readFileImpl = (filePath, encoding) => fs.readFile(filePath, encoding),
  fetchImpl = globalThis.fetch,
  timeoutMs = TESLAMON_GEMINI_TOOLS_LIMITS.toolTimeoutMs,
  maxResponseBytes = TESLAMON_GEMINI_TOOLS_LIMITS.maxResponseBytes,
} = {}) {
  if (typeof readFileImpl !== "function" || typeof fetchImpl !== "function") {
    throw new TypeError("invalid_tesla_transport_dependencies");
  }
  const boundedTimeoutMs = Math.min(10_000, Math.max(100, Number(timeoutMs) || TESLAMON_GEMINI_TOOLS_LIMITS.toolTimeoutMs));
  const boundedMaxBytes = Math.min(131_072, Math.max(256, Number(maxResponseBytes) || TESLAMON_GEMINI_TOOLS_LIMITS.maxResponseBytes));
  let rpcId = 0;

  async function readValidatedEndpoint() {
    if (typeof configDir !== "string" || !configDir.trim() || !path.isAbsolute(configDir)) {
      throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
    }
    let capability;
    try {
      const filePath = path.join(configDir, TESLA_ENDPOINT_PATH_FILENAME);
      capability = String(await readFileImpl(filePath, "utf8")).trim();
    } catch {
      throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
    }
    if (!CAPABILITY_PATTERN.test(capability)) {
      throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
    }
    const url = new URL(`http://${TESLA_FIXED_LOOPBACK_HOST}:${TESLA_FIXED_LOOPBACK_PORT}/${capability}/mcp`);
    if (
      url.protocol !== "http:" ||
      url.hostname !== TESLA_FIXED_LOOPBACK_HOST ||
      url.port !== String(TESLA_FIXED_LOOPBACK_PORT) ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== "" ||
      url.pathname !== `/${capability}/mcp`
    ) {
      throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
    }
    return url.toString();
  }

  async function rpcCall(endpoint, method, params, signal) {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method,
        params,
      }),
      signal,
    });
    if (!response || response.redirected === true || !response.ok) {
      throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
    }
    const text = await readBoundedResponseText(response, boundedMaxBytes);
    try {
      return parseMcpJsonRpcPayload(text, response.headers?.get?.("content-type") || "");
    } catch (error) {
      if (
        error?.code === "response_too_large" ||
        error?.code === "invalid_upstream_response" ||
        error?.code === "upstream_unavailable"
      ) {
        throw error;
      }
      throw Object.assign(new Error("invalid_upstream_response"), { code: "invalid_upstream_response" });
    }
  }

  return async function callTeslaChargingStatus({ signal } = {}) {
    if (signal?.aborted) {
      throw Object.assign(new Error("session_entitlement_lost"), { code: "session_entitlement_lost" });
    }
    const controller = new AbortController();
    let timedOut = false;
    const onParentAbort = () => controller.abort();
    signal?.addEventListener?.("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, boundedTimeoutMs);

    try {
      const endpoint = await readValidatedEndpoint();
      if (controller.signal.aborted) {
        throw Object.assign(
          new Error(timedOut ? "upstream_timeout" : "session_entitlement_lost"),
          { code: timedOut ? "upstream_timeout" : "session_entitlement_lost" },
        );
      }
      await rpcCall(
        endpoint,
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "teslamon-gemini-live-tools", version: "1.0" },
        },
        controller.signal,
      );
      const result = await rpcCall(
        endpoint,
        "tools/call",
        {
          name: TESLA_ALLOWED_MCP_TOOL,
          arguments: {},
        },
        controller.signal,
      );
      return extractMcpToolPayload(result);
    } catch (error) {
      if (timedOut) throw Object.assign(new Error("upstream_timeout"), { code: "upstream_timeout" });
      if (signal?.aborted) throw Object.assign(new Error("session_entitlement_lost"), { code: "session_entitlement_lost" });
      if (
        error?.code === "response_too_large" ||
        error?.code === "invalid_upstream_response" ||
        error?.code === "upstream_timeout" ||
        error?.code === "session_entitlement_lost"
      ) {
        throw error;
      }
      throw Object.assign(new Error("upstream_unavailable"), { code: "upstream_unavailable" });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onParentAbort);
    }
  };
}

/**
 * Verify owner/session entitlement before and after every tool execution.
 */
export function verifySessionEntitlement(
  session,
  { now = Date.now, allowedOwnerSubjects = null, allowedOwnerIssuers = null } = {},
) {
  if (!isPlainObject(session)) return { ok: false, code: "session_entitlement_lost" };
  if (typeof session.sessionId !== "string" || !SESSION_ID_PATTERN.test(session.sessionId)) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  if (session.parkedAcknowledged !== true || session.active === false) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  if (session.signal?.aborted) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  const principal = session.principal;
  if (
    !isPlainObject(principal) ||
    typeof principal.subject !== "string" || !principal.subject.trim() ||
    typeof principal.issuer !== "string" || !principal.issuer.trim()
  ) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  const currentNow = Number(now());
  const expiresAt = Number(session.accessExpiresAt ?? principal.expires_at);
  if (!Number.isFinite(currentNow) || !Number.isSafeInteger(expiresAt) || expiresAt <= currentNow) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  if (allowedOwnerSubjects && !allowedOwnerSubjects.has(principal.subject)) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  if (allowedOwnerIssuers && !allowedOwnerIssuers.has(principal.issuer)) {
    return { ok: false, code: "session_entitlement_lost" };
  }
  if (typeof session.isEntitled === "function") {
    let entitled = false;
    try { entitled = session.isEntitled() === true; } catch { entitled = false; }
    if (!entitled) return { ok: false, code: "session_entitlement_lost" };
  }
  return { ok: true, sessionId: session.sessionId };
}

/**
 * Strictly validate an incoming Gemini Live functionCall against the enabled
 * tool allowlist and owner HA label registry.
 */
export function parseToolCallRequest(
  call,
  {
    haRegistry,
    enabledTools,
    maxArgBytes = TESLAMON_GEMINI_TOOLS_LIMITS.maxArgBytes,
  } = {},
) {
  if (!isPlainObject(call)) return { ok: false, code: "invalid_tool_call" };
  const callId = call.id;
  const name = call.name;
  if (typeof callId !== "string" || !CALL_ID_PATTERN.test(callId)) {
    return { ok: false, code: "invalid_tool_call" };
  }
  if (typeof name !== "string" || !enabledTools?.has?.(name)) {
    return { ok: false, code: "tool_not_allowed", callId };
  }

  const rawArgs = call.args === undefined || call.args === null ? {} : call.args;
  if (!isPlainObject(rawArgs)) {
    return { ok: false, code: "invalid_arguments", callId, name };
  }
  let serializedArgs;
  try {
    serializedArgs = JSON.stringify(rawArgs);
  } catch {
    return { ok: false, code: "invalid_arguments", callId, name };
  }
  if (typeof serializedArgs !== "string" || Buffer.byteLength(serializedArgs, "utf8") > maxArgBytes) {
    return { ok: false, code: "invalid_arguments", callId, name };
  }

  for (const key of Object.keys(rawArgs)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return { ok: false, code: "invalid_arguments", callId, name };
    }
  }

  if (name === TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS) {
    if (!exactKeys(rawArgs, ["label"]) || typeof rawArgs.label !== "string") {
      return { ok: false, code: "invalid_arguments", callId, name };
    }
    const target = haRegistry?.resolve?.(rawArgs.label) || null;
    if (!target) {
      return { ok: false, code: "unknown_device_label", callId, name };
    }
    return {
      ok: true,
      callId,
      name,
      target,
    };
  }

  if (
    name === TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS ||
    name === TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN ||
    name === TESLAMON_GEMINI_TOOL_NAMES.EXIT_FULLSCREEN
  ) {
    if (!exactKeys(rawArgs, [])) {
      return { ok: false, code: "invalid_arguments", callId, name };
    }
    return {
      ok: true,
      callId,
      name,
      args: Object.freeze({}),
    };
  }

  return { ok: false, code: "tool_not_allowed", callId };
}

/**
 * Build Gemini Live `setup.tools` declarations for ONLY explicitly enabled,
 * properly configured tools. Returns `[]` when disabled (privacy default-off).
 */
export function buildGeminiLiveToolDeclarations({
  enabled = false,
  haEnabled = false,
  teslaEnabled = false,
  fullscreenEnabled = false,
  haRegistry = null,
} = {}) {
  if (!enabled) return [];
  const declarations = [];

  if (haEnabled && haRegistry && haRegistry.size > 0) {
    declarations.push({
      name: TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS,
      description:
        "Read the current on/off or climate status of one explicitly configured Home Assistant light or thermostat by its exact owner label. Read-only.",
      parameters: {
        type: "OBJECT",
        properties: {
          label: {
            type: "STRING",
            description: "Exact owner-configured light or climate label.",
            enum: [...haRegistry.listLabels()],
          },
        },
        required: ["label"],
      },
    });
  }

  if (teslaEnabled) {
    declarations.push({
      name: TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS,
      description:
        "Read the Tesla vehicle's current battery percentage, charging state, charge limit, and range. Read-only; takes no arguments.",
      parameters: {
        type: "OBJECT",
        properties: {},
      },
    });
  }

  if (fullscreenEnabled) {
    declarations.push({
      name: TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN,
      description:
        "Request fullscreen on the current signed-in Streamer player ONLY when the owner explicitly asked to enter fullscreen in this same turn.",
      parameters: {
        type: "OBJECT",
        properties: {},
      },
    });
    declarations.push({
      name: TESLAMON_GEMINI_TOOL_NAMES.EXIT_FULLSCREEN,
      description:
        "Exit fullscreen on the current signed-in Streamer player ONLY when the owner explicitly asked to exit fullscreen in this same turn.",
      parameters: {
        type: "OBJECT",
        properties: {},
      },
    });
  }

  if (!declarations.length) return [];
  return [{ functionDeclarations: declarations }];
}

/**
 * Format a bounded Gemini Live `toolResponse` frame. Never emits raw errors,
 * stack traces, tokens, or payloads exceeding `maxToolResponseBytes`.
 */
export function buildGeminiLiveToolResponse(
  { callId, name, result },
  { maxToolResponseBytes = TESLAMON_GEMINI_TOOLS_LIMITS.maxToolResponseBytes } = {},
) {
  const safeId = typeof callId === "string" && CALL_ID_PATTERN.test(callId) ? callId : "invalid";
  const safeName = typeof name === "string" && Object.values(TESLAMON_GEMINI_TOOL_NAMES).includes(name)
    ? name
    : "unknown";
  let safeResult = isPlainObject(result) ? result : { ok: false, code: "invalid_upstream_response" };
  let frame = {
    toolResponse: {
      functionResponses: [
        {
          id: safeId,
          name: safeName,
          response: safeResult,
        },
      ],
    },
  };
  let bytes;
  try {
    bytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
  } catch {
    bytes = Infinity;
  }
  if (bytes > maxToolResponseBytes) {
    safeResult = { ok: false, code: "response_too_large" };
    frame = {
      toolResponse: {
        functionResponses: [
          {
            id: safeId,
            name: safeName,
            response: safeResult,
          },
        ],
      },
    };
  }
  return frame;
}

function runWithTimeout(taskFn, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("session_entitlement_lost"), { code: "session_entitlement_lost" }));
      return;
    }
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      fn(value);
    };
    const onAbort = () => {
      finish(reject, Object.assign(new Error("session_entitlement_lost"), { code: "session_entitlement_lost" }));
    };
    const timer = setTimeout(() => {
      finish(reject, Object.assign(new Error("upstream_timeout"), { code: "upstream_timeout" }));
    }, timeoutMs);
    signal?.addEventListener?.("abort", onAbort, { once: true });

    Promise.resolve()
      .then(() => taskFn())
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
  });
}

function normalizeStringSet(values) {
  if (values == null) return null;
  const list = values instanceof Set ? [...values] : Array.isArray(values) ? values : null;
  if (!list) throw new TypeError("invalid_owner_allowlist");
  const set = new Set();
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) throw new TypeError("invalid_owner_allowlist");
    set.add(item.trim());
  }
  return Object.freeze(set);
}

/**
 * Create the server-side Gemini Live read-only tool executor.
 * Privacy default-off: every capability defaults to `false`.
 */
export function createTeslaMonGeminiToolExecutor({
  enabled = false,
  haEnabled = false,
  teslaEnabled = false,
  fullscreenEnabled = false,
  haConfig = null,
  allowedOwnerSubjects = null,
  allowedOwnerIssuers = null,
  callHA = defaultCallHA,
  callTeslaCharging = null,
  teslaConfigDir,
  readFileImpl,
  fetchImpl,
  limits: limitOverrides = {},
  now = Date.now,
} = {}) {
  const limits = resolveLimits(limitOverrides);
  const masterEnabled = enabled === true;
  const allowHa = masterEnabled && haEnabled === true;
  const allowTesla = masterEnabled && teslaEnabled === true;
  const allowFullscreen = masterEnabled && fullscreenEnabled === true;

  const ownerSubjects = normalizeStringSet(allowedOwnerSubjects);
  const ownerIssuers = normalizeStringSet(allowedOwnerIssuers);
  const haRegistry = validateOwnerHaConfig(haConfig, { maxEntries: limits.maxHaLabels });

  if (allowHa && typeof callHA !== "function") {
    throw new TypeError("invalid_ha_adapter");
  }

  let teslaTransport = null;
  if (allowTesla) {
    if (typeof callTeslaCharging === "function") {
      teslaTransport = callTeslaCharging;
    } else {
      teslaTransport = createTeslaChargingTransport({
        configDir: teslaConfigDir,
        readFileImpl,
        fetchImpl,
        timeoutMs: limits.toolTimeoutMs,
        maxResponseBytes: limits.maxResponseBytes,
      });
    }
  }

  const enabledTools = new Set();
  if (allowHa && haRegistry.size > 0) enabledTools.add(TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS);
  if (allowTesla) enabledTools.add(TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS);
  if (allowFullscreen) {
    enabledTools.add(TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN);
    enabledTools.add(TESLAMON_GEMINI_TOOL_NAMES.EXIT_FULLSCREEN);
  }
  const frozenEnabledTools = Object.freeze(new Set(enabledTools));

  const sessionTrackers = new Map();
  let inFlightCalls = 0;

  function getSessionTracker(sessionId) {
    let tracker = sessionTrackers.get(sessionId);
    if (!tracker) {
      tracker = {
        totalCalls: 0,
        windowTimestamps: [],
        seenCallIds: new Set(),
      };
      sessionTrackers.set(sessionId, tracker);
    }
    return tracker;
  }

  function clearSession(sessionId) {
    if (typeof sessionId === "string") sessionTrackers.delete(sessionId);
  }

  function getToolDeclarations() {
    return buildGeminiLiveToolDeclarations({
      enabled: masterEnabled,
      haEnabled: allowHa,
      teslaEnabled: allowTesla,
      fullscreenEnabled: allowFullscreen,
      haRegistry,
    });
  }

  async function executeToolCall(call, { session, turn = null } = {}) {
    if (!masterEnabled) {
      return Object.freeze({ ok: false, code: "tools_disabled" });
    }

    const entitlementBefore = verifySessionEntitlement(session, {
      now,
      allowedOwnerSubjects: ownerSubjects,
      allowedOwnerIssuers: ownerIssuers,
    });
    if (!entitlementBefore.ok) {
      return Object.freeze({ ok: false, code: "session_entitlement_lost" });
    }

    const parsed = parseToolCallRequest(call, {
      haRegistry,
      enabledTools: frozenEnabledTools,
      maxArgBytes: limits.maxArgBytes,
    });
    if (!parsed.ok) {
      return Object.freeze({ ok: false, code: parsed.code });
    }

    const tracker = getSessionTracker(entitlementBefore.sessionId);
    if (tracker.seenCallIds.has(parsed.callId)) {
      return Object.freeze({ ok: false, code: "duplicate_tool_call" });
    }

    const currentNow = Number(now());
    while (tracker.windowTimestamps.length && currentNow - tracker.windowTimestamps[0] >= limits.rateWindowMs) {
      tracker.windowTimestamps.shift();
    }
    if (
      tracker.totalCalls >= limits.maxCallsPerSession ||
      tracker.windowTimestamps.length >= limits.maxCallsPerWindow
    ) {
      return Object.freeze({ ok: false, code: "rate_limited" });
    }

    if (inFlightCalls >= limits.maxConcurrentCalls) {
      return Object.freeze({ ok: false, code: "tool_busy" });
    }

    // Fullscreen tool calls NEVER execute on the server and require matching
    // finalized owner transcript intent in the same turn.
    if (
      parsed.name === TESLAMON_GEMINI_TOOL_NAMES.REQUEST_FULLSCREEN ||
      parsed.name === TESLAMON_GEMINI_TOOL_NAMES.EXIT_FULLSCREEN
    ) {
      if (
        !isPlainObject(turn) ||
        typeof turn.turnId !== "string" || !TURN_ID_PATTERN.test(turn.turnId) ||
        turn.finalized !== true
      ) {
        return Object.freeze({ ok: false, code: "intent_not_confirmed" });
      }
      const match = matchOwnerFullscreenTranscript(turn.ownerTranscript);
      if (!match.matched || match.action !== parsed.name) {
        return Object.freeze({ ok: false, code: "intent_not_confirmed" });
      }
      tracker.seenCallIds.add(parsed.callId);
      if (tracker.seenCallIds.size > limits.maxSeenCallIds) {
        const oldest = tracker.seenCallIds.values().next().value;
        tracker.seenCallIds.delete(oldest);
      }
      tracker.totalCalls += 1;
      tracker.windowTimestamps.push(currentNow);
      return Object.freeze({
        ok: true,
        kind: "client_fullscreen_intent",
        action: parsed.name,
        callId: parsed.callId,
        turnId: turn.turnId,
        requiresClientVerification: true,
      });
    }

    tracker.seenCallIds.add(parsed.callId);
    if (tracker.seenCallIds.size > limits.maxSeenCallIds) {
      const oldest = tracker.seenCallIds.values().next().value;
      tracker.seenCallIds.delete(oldest);
    }
    tracker.totalCalls += 1;
    tracker.windowTimestamps.push(currentNow);

    inFlightCalls += 1;
    try {
      let rawResult;
      if (parsed.name === TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS) {
        // Strictly exact `get_entity_state` with validated owner entity_id only.
        rawResult = await runWithTimeout(
          () => callHA(HA_ALLOWED_MCP_TOOL, { entity_id: parsed.target.entityId }),
          limits.toolTimeoutMs,
          session.signal,
        );
      } else if (parsed.name === TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS) {
        rawResult = await runWithTimeout(
          () => teslaTransport({ signal: session.signal }),
          limits.toolTimeoutMs,
          session.signal,
        );
      } else {
        return Object.freeze({ ok: false, code: "tool_not_allowed" });
      }

      // Re-verify session entitlement after async resolution so late/revoked
      // sessions never leak upstream data.
      const entitlementAfter = verifySessionEntitlement(session, {
        now,
        allowedOwnerSubjects: ownerSubjects,
        allowedOwnerIssuers: ownerIssuers,
      });
      if (!entitlementAfter.ok) {
        return Object.freeze({ ok: false, code: "session_entitlement_lost" });
      }

      // Enforce hard serialized payload size cap on adapter output before sanitizing.
      let rawBytes;
      try {
        rawBytes = Buffer.byteLength(JSON.stringify(rawResult), "utf8");
      } catch {
        return Object.freeze({ ok: false, code: "invalid_upstream_response" });
      }
      if (rawBytes > limits.maxResponseBytes) {
        return Object.freeze({ ok: false, code: "response_too_large" });
      }

      const sanitized = parsed.name === TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS
        ? sanitizeHaEntityState(rawResult, {
            expectedEntityId: parsed.target.entityId,
            expectedDomain: parsed.target.domain,
            label: parsed.target.label,
            now,
          })
        : sanitizeTeslaChargingStatus(rawResult, { now });

      const finalBytes = Buffer.byteLength(JSON.stringify(sanitized), "utf8");
      if (finalBytes > limits.maxToolResponseBytes) {
        return Object.freeze({ ok: false, code: "response_too_large" });
      }
      return sanitized;
    } catch (error) {
      const code = error?.code;
      if (
        code === "session_entitlement_lost" ||
        code === "upstream_timeout" ||
        code === "response_too_large" ||
        code === "invalid_upstream_response"
      ) {
        return Object.freeze({ ok: false, code });
      }
      return Object.freeze({ ok: false, code: "upstream_unavailable" });
    } finally {
      inFlightCalls = Math.max(0, inFlightCalls - 1);
    }
  }

  return Object.freeze({
    get enabled() {
      return masterEnabled;
    },
    enabledTools: frozenEnabledTools,
    haRegistry,
    limits,
    getToolDeclarations,
    executeToolCall,
    buildToolResponse: (payload) =>
      buildGeminiLiveToolResponse(payload, { maxToolResponseBytes: limits.maxToolResponseBytes }),
    clearSession,
  });
}
