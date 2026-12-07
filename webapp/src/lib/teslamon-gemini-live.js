// Opt-in, same-origin, Cloudflare-Access-authenticated Gemini 3.8 Live
// voice relay (push-to-talk and local-wake hands-free) for parked use in TeslaMon.
//
// Security invariants:
// - Disabled by default (TESLAMON_GEMINI_LIVE_ENABLED=1 required).
// - No public relay or token endpoint: session tickets require the existing
//   Cloudflare Access JWT + pinned same-origin POST verification.
// - API secret stays strictly on the Mac server (env override or macOS Keychain
//   service "teslamon-gemini-live" loaded lazily at session start only).
// - Never transmitted to browsers, URLs, logs, errors, or persistent storage.
// - No write/control/fullscreen/media/browser/shell tools.
//   Optional built-in Google Search grounding is strictly opt-in, capped, and
//   public-web-only. Optional read-only Home Assistant (configured light/climate
//   labels via exact `get_entity_state`) and fixed-loopback Tesla charging status
//   queries are disabled by default and require explicit opt-in + exact configured
//   normalized owner principal; all other tools (including fullscreen) fail closed.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import {
  TESLAMON_GEMINI_TOOL_NAMES,
  createTeslaMonGeminiToolExecutor,
  verifySessionEntitlement,
} from "./teslamon-gemini-tools.js";

export const TESLAMON_GEMINI_LIVE_SOCKET = "/api/teslamon/gemini-live";
export const TESLAMON_GEMINI_LIVE_SUBPROTOCOL = "teslamon-gemini-live.v1";
export const TESLAMON_GEMINI_LIVE_MODEL = "models/gemini-3.8-live";
export const TESLAMON_GEMINI_LIVE_KEYCHAIN_SERVICE = "teslamon-gemini-live";
export const TESLAMON_GEMINI_LIVE_MODES = Object.freeze(["ptt", "handsfree"]);
export const TESLAMON_GEMINI_LIVE_UPSTREAM_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES = Object.freeze(
  new Set([
    TESLAMON_GEMINI_TOOL_NAMES.GET_HOME_STATUS,
    TESLAMON_GEMINI_TOOL_NAMES.GET_TESLA_CHARGING_STATUS,
  ]),
);

const DEFAULT_ORIGIN = "https://stream.ameshalex.com";
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CALL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_HANDLED_TOOL_CALL_IDS = 128;
const API_KEY_PATTERN = /^[\x21-\x7e]{10,512}$/;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const REJECT_TEXT = Object.freeze({
  401: "Unauthorized",
  403: "Forbidden",
  409: "Conflict",
  503: "Service Unavailable",
});

export const TESLAMON_GEMINI_LIVE_LIMITS = Object.freeze({
  ticketTtlMs: 15_000,
  maxPendingTickets: 8,
  maxTicketsPerWindow: 10,
  ticketWindowMs: 5 * 60_000,
  maxPendingHandshakes: 2,
  authTimeoutMs: 5_000,
  setupTimeoutMs: 10_000,
  idleTimeoutMs: 45_000,
  handsFreeInactivityMs: 15_000,
  handsFreeSpeechRmsThresholdMilli: 15, // 0.015 normalized PCM16 RMS
  handsFreeSpeechFrames: 2,
  handsFreeVadSilenceMs: 1_000,
  maxPlaybackGraceMs: 45_000,
  maxSessionDurationMs: 180_000,
  maxTurnAudioMs: 20_000,
  responseTimeoutMs: 25_000,
  maxTurnsPerSession: 10,
  maxGroundedTurnsPerSession: 5,
  maxGroundingSources: 5,
  maxSearchQueries: 3,
  maxSourceTitleChars: 120,
  maxSourceUrlChars: 512,
  maxClientFrameBytes: 16_384,
  maxUpstreamFrameBytes: 1024 * 1024,
  maxTurnAudioBytes: 640_000, // 20s @ 16 kHz mono PCM16LE
  maxSessionInputBytes: 2_560_000, // 80s total input audio per session
  maxSessionOutputBytes: 8_000_000, // ~166s @ 24 kHz mono PCM16LE
  maxBufferedBytes: 1024 * 1024,
  maxTranscriptChars: 500,
  autoEndGraceMs: 750,
  autoEndMaxTrailingFrames: 8,
});

const SYSTEM_INSTRUCTION_TEXT = [
  "You are a concise, helpful voice assistant for parked use in TeslaMon.",
  "Keep replies clear and conversational for in-car audio playback.",
  "You have no tools and cannot control the car, home devices, media playback, shell, or external services.",
  "If asked to control any device, vehicle feature, media player, or external system, briefly explain that this parked voice assistant is conversation-only.",
].join(" ");

const SYSTEM_INSTRUCTION_WITH_SEARCH_TEXT = [
  "You are a concise, helpful voice assistant for parked use in TeslaMon.",
  "Keep replies clear and conversational for in-car audio playback.",
  "You may use built-in Google Search only for public general-knowledge web queries.",
  "Never include private vehicle status, home status, personal information, credentials, or local device state in web search queries.",
  "Never invent or guess URLs or sources; cite only facts returned by Google Search grounding.",
  "You have no device, car, Home Assistant, Tesla, media playback, fullscreen, or shell controls.",
  "If asked to control any device, vehicle feature, media player, or external system, briefly explain that those controls are not enabled here.",
].join(" ");

const SYSTEM_INSTRUCTION_WITH_READONLY_TOOLS_TEXT = [
  "You are a concise, helpful voice assistant for parked use in TeslaMon.",
  "Keep replies clear and conversational for in-car audio playback.",
  "You have access ONLY to the declared read-only status tools for explicitly configured Home Assistant lights/climate entities and Tesla charging status.",
  "Report ONLY observed values and freshness metadata returned by those tools; never guess, fabricate, or extrapolate missing fields or timestamps.",
  "You have no device controls, car controls, fullscreen controls, media playback controls, browser commands, or shell controls.",
  "If asked to change, control, unlock, open, close, set, or trigger any device, vehicle feature, fullscreen mode, media player, or external system, briefly explain that only read-only status checks are enabled here.",
].join(" ");

const SYSTEM_INSTRUCTION_WITH_SEARCH_AND_READONLY_TOOLS_TEXT = [
  "You are a concise, helpful voice assistant for parked use in TeslaMon.",
  "Keep replies clear and conversational for in-car audio playback.",
  "You may use built-in Google Search only for public general-knowledge web queries.",
  "Never include private vehicle status, home status, personal information, credentials, or local device state in web search queries.",
  "Never invent or guess URLs or sources; cite only facts returned by Google Search grounding.",
  "You also have access ONLY to the declared read-only status tools for explicitly configured Home Assistant lights/climate entities and Tesla charging status.",
  "Report ONLY observed values and freshness metadata returned by those tools; never guess, fabricate, or extrapolate missing fields or timestamps.",
  "You have no device controls, car controls, fullscreen controls, media playback controls, browser commands, or shell controls.",
  "If asked to change, control, unlock, open, close, set, or trigger any device, vehicle feature, fullscreen mode, media player, or external system, briefly explain that only read-only status checks are enabled here.",
].join(" ");

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(obj, sortedExpected) {
  const keys = Object.keys(obj).sort();
  return keys.length === sortedExpected.length && keys.every((k, i) => k === sortedExpected[i]);
}

function onlyAllowedKeys(obj, allowedSet) {
  return Object.keys(obj).every((k) => allowedSet.has(k));
}

export function computePcm16LeRms(buf) {
  const bytes = Buffer.isBuffer(buf)
    ? buf
    : ArrayBuffer.isView(buf)
      ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)
      : buf instanceof ArrayBuffer
        ? Buffer.from(buf)
        : null;
  if (!bytes || bytes.byteLength < 2) return 0;
  const sampleCount = Math.floor(bytes.byteLength / 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = bytes.readInt16LE(i * 2) / 32768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

function isPrivateOrLocalHostname(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (!host || !host.includes(".")) return true;
  if (host.startsWith("[") || host.includes(":")) return true; // Reject raw IPv6 literals
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const parts = ipv4.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return true;
    const [a, b] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeGroundingUrl(rawUrl, maxChars = TESLAMON_GEMINI_LIVE_LIMITS.maxSourceUrlChars) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  const href = parsed.href;
  return href.length <= maxChars ? href : null;
}

function sanitizeLabel(text, maxChars) {
  if (typeof text !== "string") return null;
  const cleaned = text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

function extractGroundingMetadata(metadata, {
  maxSources = TESLAMON_GEMINI_LIVE_LIMITS.maxGroundingSources,
  maxQueries = TESLAMON_GEMINI_LIVE_LIMITS.maxSearchQueries,
  maxTitleChars = TESLAMON_GEMINI_LIVE_LIMITS.maxSourceTitleChars,
  maxUrlChars = TESLAMON_GEMINI_LIVE_LIMITS.maxSourceUrlChars,
} = {}) {
  if (!isPlainObject(metadata)) return null;
  const sources = [];
  const seenUrls = new Set();
  if (Array.isArray(metadata.groundingChunks)) {
    for (const chunk of metadata.groundingChunks.slice(0, 32)) {
      if (sources.length >= maxSources) break;
      if (!isPlainObject(chunk) || !isPlainObject(chunk.web)) continue;
      const url = sanitizeGroundingUrl(chunk.web.uri, maxUrlChars);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      let fallbackTitle = "";
      try { fallbackTitle = new URL(url).hostname; } catch {}
      const title = sanitizeLabel(chunk.web.title, maxTitleChars) || fallbackTitle;
      sources.push({ url, title });
    }
  }

  const queries = [];
  const seenQueries = new Set();
  if (Array.isArray(metadata.webSearchQueries)) {
    for (const rawQuery of metadata.webSearchQueries.slice(0, 12)) {
      if (queries.length >= maxQueries) break;
      const query = sanitizeLabel(rawQuery, maxTitleChars);
      if (!query) continue;
      const key = query.toLowerCase();
      if (seenQueries.has(key)) continue;
      seenQueries.add(key);
      queries.push(query);
    }
  }

  if (sources.length === 0 && queries.length === 0) return null;
  return { kind: "grounding", sources, queries };
}

function rawToUint8Array(raw, maxBytes) {
  if (typeof raw === "string") {
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength > maxBytes) throw Object.assign(new Error("frame_too_large"), { code: "frame_too_large" });
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (Buffer.isBuffer(raw)) {
    if (raw.byteLength > maxBytes) throw Object.assign(new Error("frame_too_large"), { code: "frame_too_large" });
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    let total = 0;
    for (const part of raw) {
      if (!Buffer.isBuffer(part)) throw Object.assign(new Error("invalid_frame_type"), { code: "invalid_frame_type" });
      total += part.byteLength;
      if (total > maxBytes) throw Object.assign(new Error("frame_too_large"), { code: "frame_too_large" });
    }
    const merged = Buffer.concat(raw, total);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength > maxBytes) throw Object.assign(new Error("frame_too_large"), { code: "frame_too_large" });
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    if (raw.byteLength > maxBytes) throw Object.assign(new Error("frame_too_large"), { code: "frame_too_large" });
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  throw Object.assign(new Error("invalid_frame_type"), { code: "invalid_frame_type" });
}

/**
 * Gemini Live WebSocket sends JSON inside binary (or text) frames.
 * Decode strictly as UTF-8 and require a plain JSON object within maxBytes.
 */
export function parseGeminiLiveFrame(raw, { maxBytes = TESLAMON_GEMINI_LIVE_LIMITS.maxUpstreamFrameBytes } = {}) {
  const bytes = rawToUint8Array(raw, maxBytes);
  if (bytes.byteLength === 0) throw Object.assign(new Error("empty_frame"), { code: "empty_frame" });
  let text;
  try {
    text = UTF8_FATAL.decode(bytes);
  } catch {
    throw Object.assign(new Error("invalid_utf8_frame"), { code: "invalid_utf8_frame" });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("invalid_json_frame"), { code: "invalid_json_frame" });
  }
  if (!isPlainObject(parsed)) {
    throw Object.assign(new Error("invalid_frame_shape"), { code: "invalid_frame_shape" });
  }
  return parsed;
}

export function normalizeOwnerSubject(raw) {
  if (typeof raw !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || /\s/.test(trimmed)) return null;
  return trimmed;
}

export function normalizeOwnerIssuer(raw) {
  if (typeof raw !== "string") return null;
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.pathname !== "" && parsed.pathname !== "/") return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.origin;
}

export function normalizeOwnerPrincipal(principal) {
  if (!isPlainObject(principal)) return null;
  const subject = normalizeOwnerSubject(principal.subject);
  const issuer = normalizeOwnerIssuer(principal.issuer);
  if (!subject || !issuer) return null;
  return Object.freeze({ subject, issuer });
}

export function resolveReadOnlyToolsConfigFromEnv(env = process.env) {
  const enabled = env?.TESLAMON_GEMINI_LIVE_READONLY_TOOLS_ENABLED === "1";
  const haEnabled = env?.TESLAMON_GEMINI_LIVE_HA_READ_ENABLED === "1";
  const teslaEnabled = env?.TESLAMON_GEMINI_LIVE_TESLA_READ_ENABLED === "1";
  const rawSubject = typeof env?.TESLAMON_GEMINI_LIVE_OWNER_SUBJECT === "string"
    ? env.TESLAMON_GEMINI_LIVE_OWNER_SUBJECT
    : "";
  const rawIssuer = typeof env?.TESLAMON_GEMINI_LIVE_OWNER_ISSUER === "string"
    ? env.TESLAMON_GEMINI_LIVE_OWNER_ISSUER
    : "";
  const ownerPrincipal = rawSubject && rawIssuer
    ? normalizeOwnerPrincipal({ subject: rawSubject, issuer: rawIssuer })
    : null;
  let haConfig = null;
  let haConfigInvalid = false;
  if (
    typeof env?.TESLAMON_GEMINI_LIVE_HA_LABELS_JSON === "string" &&
    env.TESLAMON_GEMINI_LIVE_HA_LABELS_JSON.trim()
  ) {
    try {
      haConfig = JSON.parse(env.TESLAMON_GEMINI_LIVE_HA_LABELS_JSON);
    } catch {
      haConfig = null;
      haConfigInvalid = true;
    }
  }
  return {
    enabled: enabled && !haConfigInvalid,
    haEnabled,
    teslaEnabled,
    ownerPrincipal,
    haConfig,
  };
}

function normalizeOwnerAllowlist(rawValues, normalizer) {
  const list = rawValues instanceof Set ? [...rawValues] : Array.isArray(rawValues) ? rawValues : null;
  if (!list || list.length === 0) return null;
  const out = new Set();
  for (const item of list) {
    const normalized = normalizer(item);
    if (!normalized) return null;
    out.add(normalized);
  }
  return out.size > 0 ? Object.freeze(out) : null;
}

function resolveConfiguredOwnerPrincipal(rawConfig) {
  if (!isPlainObject(rawConfig)) return null;
  if (rawConfig.ownerPrincipal !== undefined) {
    if (!isPlainObject(rawConfig.ownerPrincipal) || !exactKeys(rawConfig.ownerPrincipal, ["issuer", "subject"])) {
      return null;
    }
    const normalized = normalizeOwnerPrincipal(rawConfig.ownerPrincipal);
    if (!normalized) return null;
    return Object.freeze({
      subjects: Object.freeze(new Set([normalized.subject])),
      issuers: Object.freeze(new Set([normalized.issuer])),
    });
  }
  if (rawConfig.allowedOwnerSubjects !== undefined || rawConfig.allowedOwnerIssuers !== undefined) {
    const subjects = normalizeOwnerAllowlist(rawConfig.allowedOwnerSubjects, normalizeOwnerSubject);
    const issuers = normalizeOwnerAllowlist(rawConfig.allowedOwnerIssuers, normalizeOwnerIssuer);
    if (!subjects || !issuers) return null;
    return Object.freeze({ subjects, issuers });
  }
  return null;
}

function createDisabledReadOnlyTools(now) {
  const executor = createTeslaMonGeminiToolExecutor({ enabled: false, now });
  return Object.freeze({
    executor,
    ownerSubjects: null,
    ownerIssuers: null,
    enabled: false,
    isAuthorizedPrincipal: () => false,
  });
}

function createRelayReadOnlyTools(rawConfig, { now }) {
  if (!isPlainObject(rawConfig) || rawConfig.enabled !== true) {
    return createDisabledReadOnlyTools(now);
  }
  const owner = resolveConfiguredOwnerPrincipal(rawConfig);
  if (!owner) {
    return createDisabledReadOnlyTools(now);
  }
  const haEnabled = rawConfig.haEnabled === true;
  const teslaEnabled = rawConfig.teslaEnabled === true;
  if (!haEnabled && !teslaEnabled) {
    return createDisabledReadOnlyTools(now);
  }
  if (rawConfig.callHA !== undefined && typeof rawConfig.callHA !== "function") {
    return createDisabledReadOnlyTools(now);
  }
  if (
    rawConfig.callTeslaCharging !== undefined &&
    rawConfig.callTeslaCharging !== null &&
    typeof rawConfig.callTeslaCharging !== "function"
  ) {
    return createDisabledReadOnlyTools(now);
  }

  try {
    const executorOptions = {
      enabled: true,
      haEnabled,
      teslaEnabled,
      // Fail-closed for this pass: never enable fullscreen or browser commands.
      fullscreenEnabled: false,
      haConfig: haEnabled ? rawConfig.haConfig : null,
      allowedOwnerSubjects: owner.subjects,
      allowedOwnerIssuers: owner.issuers,
      now,
    };
    if (rawConfig.callHA !== undefined) executorOptions.callHA = rawConfig.callHA;
    if (rawConfig.callTeslaCharging !== undefined) executorOptions.callTeslaCharging = rawConfig.callTeslaCharging;
    if (rawConfig.teslaConfigDir !== undefined) executorOptions.teslaConfigDir = rawConfig.teslaConfigDir;
    if (rawConfig.readFileImpl !== undefined) executorOptions.readFileImpl = rawConfig.readFileImpl;
    if (rawConfig.fetchImpl !== undefined) executorOptions.fetchImpl = rawConfig.fetchImpl;
    if (rawConfig.limits !== undefined) executorOptions.limits = rawConfig.limits;

    const executor = createTeslaMonGeminiToolExecutor(executorOptions);
    const validToolNames = [...executor.enabledTools].filter((name) =>
      TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES.has(name),
    );
    const safeDeclarations = sanitizeReadOnlyToolDeclarations(executor.getToolDeclarations());
    if (
      !executor.enabled ||
      validToolNames.length === 0 ||
      validToolNames.length !== executor.enabledTools.size ||
      safeDeclarations.length === 0
    ) {
      return createDisabledReadOnlyTools(now);
    }

    return Object.freeze({
      executor,
      ownerSubjects: owner.subjects,
      ownerIssuers: owner.issuers,
      enabled: true,
      isAuthorizedPrincipal(normalizedPrincipal) {
        if (!normalizedPrincipal) return false;
        return (
          owner.subjects.has(normalizedPrincipal.subject) &&
          owner.issuers.has(normalizedPrincipal.issuer)
        );
      },
    });
  } catch {
    return createDisabledReadOnlyTools(now);
  }
}

function sanitizeReadOnlyToolDeclarations(rawToolDeclarations) {
  if (!Array.isArray(rawToolDeclarations) || rawToolDeclarations.length === 0) return [];
  const filtered = [];
  const seenNames = new Set();
  for (const group of rawToolDeclarations) {
    if (!isPlainObject(group) || !Array.isArray(group.functionDeclarations)) continue;
    for (const decl of group.functionDeclarations) {
      if (!isPlainObject(decl) || typeof decl.name !== "string") continue;
      if (!TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES.has(decl.name)) continue;
      if (seenNames.has(decl.name)) continue;
      seenNames.add(decl.name);
      filtered.push(decl);
    }
  }
  return filtered;
}

export function buildGeminiLiveSetupMessage({
  mode = "ptt",
  googleSearch = false,
  toolDeclarations = [],
  vadSilenceMs = TESLAMON_GEMINI_LIVE_LIMITS.handsFreeVadSilenceMs,
} = {}) {
  const isHandsFree = mode === "handsfree";
  const allowSearch = Boolean(googleSearch);
  const safeReadOnlyDeclarations = sanitizeReadOnlyToolDeclarations(toolDeclarations);
  const hasReadOnlyTools = safeReadOnlyDeclarations.length > 0;
  const systemText = allowSearch && hasReadOnlyTools
    ? SYSTEM_INSTRUCTION_WITH_SEARCH_AND_READONLY_TOOLS_TEXT
    : hasReadOnlyTools
      ? SYSTEM_INSTRUCTION_WITH_READONLY_TOOLS_TEXT
      : allowSearch
        ? SYSTEM_INSTRUCTION_WITH_SEARCH_TEXT
        : SYSTEM_INSTRUCTION_TEXT;
  const setup = {
    model: TESLAMON_GEMINI_LIVE_MODEL,
    generationConfig: {
      responseModalities: ["AUDIO"],
    },
    systemInstruction: {
      parts: [{ text: systemText }],
    },
    realtimeInputConfig: {
      automaticActivityDetection: isHandsFree
        ? {
            disabled: false,
            silenceDurationMs: vadSilenceMs,
          }
        : {
            disabled: true,
          },
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
  const tools = [];
  if (allowSearch) {
    tools.push({ googleSearch: {} });
  }
  if (hasReadOnlyTools) {
    tools.push({ functionDeclarations: safeReadOnlyDeclarations });
  }
  if (tools.length > 0) {
    setup.tools = tools;
  }
  return { setup };
}

function parsePcmRate(mimeType) {
  const raw = String(mimeType || "").trim().toLowerCase();
  if (!raw.startsWith("audio/pcm")) return null;
  const match = /(?:^|;)\s*rate=(\d{4,6})(?:$|;)/.exec(raw);
  if (!match) return 24000;
  const rate = Number(match[1]);
  return Number.isSafeInteger(rate) && rate >= 8000 && rate <= 48000 ? rate : null;
}

function sanitizeTranscript(text, maxChars) {
  if (typeof text !== "string") return null;
  const cleaned = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

/**
 * Extract validated events from a parsed Gemini Live server frame.
 * Fails closed on any unexpected/disallowed toolCall or toolCallCancellation messages.
 * Read-only tool calls are only emitted when allowReadOnlyTools is true AND the
 * tool name is strictly in both TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES and
 * the session's declared allowedToolNames set.
 * Grounding metadata is only extracted when allowGrounding is true and only
 * emits validated public HTTPS URLs (never raw HTML or invented sources).
 */
export function extractGeminiLiveServerEvents(
  message,
  {
    maxAudioBytes = 512 * 1024,
    maxTranscriptChars = TESLAMON_GEMINI_LIVE_LIMITS.maxTranscriptChars,
    allowGrounding = false,
    allowReadOnlyTools = false,
    allowedToolNames = null,
    maxGroundingSources = TESLAMON_GEMINI_LIVE_LIMITS.maxGroundingSources,
    maxSearchQueries = TESLAMON_GEMINI_LIVE_LIMITS.maxSearchQueries,
    maxSourceTitleChars = TESLAMON_GEMINI_LIVE_LIMITS.maxSourceTitleChars,
    maxSourceUrlChars = TESLAMON_GEMINI_LIVE_LIMITS.maxSourceUrlChars,
  } = {},
) {
  if (!isPlainObject(message)) return [];
  const events = [];

  if (message.toolCallCancellation != null) {
    if (
      !allowReadOnlyTools ||
      !isPlainObject(message.toolCallCancellation) ||
      !Array.isArray(message.toolCallCancellation.ids) ||
      message.toolCallCancellation.ids.length === 0 ||
      message.toolCallCancellation.ids.length > 16 ||
      !message.toolCallCancellation.ids.every((id) => typeof id === "string" && CALL_ID_PATTERN.test(id))
    ) {
      events.push({ kind: "unsupported_tool_call" });
      return events;
    }
    events.push({ kind: "tool_call_cancellation", ids: [...message.toolCallCancellation.ids] });
    return events;
  }

  if (message.toolCall != null) {
    if (
      !allowReadOnlyTools ||
      !(allowedToolNames instanceof Set) ||
      allowedToolNames.size === 0 ||
      !isPlainObject(message.toolCall) ||
      !Array.isArray(message.toolCall.functionCalls) ||
      message.toolCall.functionCalls.length !== 1
    ) {
      events.push({ kind: "unsupported_tool_call" });
      return events;
    }
    const call = message.toolCall.functionCalls[0];
    if (
      !isPlainObject(call) ||
      typeof call.id !== "string" ||
      !CALL_ID_PATTERN.test(call.id) ||
      typeof call.name !== "string" ||
      !TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES.has(call.name) ||
      !allowedToolNames.has(call.name)
    ) {
      events.push({ kind: "unsupported_tool_call" });
      return events;
    }
    events.push({
      kind: "tool_call",
      call: {
        id: call.id,
        name: call.name,
        args: call.args === undefined ? {} : call.args,
      },
    });
    return events;
  }

  if (message.setupComplete != null && isPlainObject(message.setupComplete)) {
    events.push({ kind: "setup_complete" });
  }

  if (message.goAway != null && isPlainObject(message.goAway)) {
    events.push({ kind: "go_away" });
  }

  if (isPlainObject(message.serverContent)) {
    const content = message.serverContent;

    if (content.interrupted === true) {
      events.push({ kind: "interrupted" });
    }

    if (isPlainObject(content.inputTranscription)) {
      const text = sanitizeTranscript(content.inputTranscription.text, maxTranscriptChars);
      if (text) events.push({ kind: "transcript", role: "user", text });
    }

    if (isPlainObject(content.modelTurn) && Array.isArray(content.modelTurn.parts)) {
      const parts = content.modelTurn.parts.slice(0, 16);
      for (const part of parts) {
        if (!isPlainObject(part)) continue;
        if (isPlainObject(part.inlineData)) {
          const sampleRate = parsePcmRate(part.inlineData.mimeType);
          const encoded = part.inlineData.data;
          if (sampleRate && typeof encoded === "string" && encoded.length > 0 && encoded.length <= Math.ceil(maxAudioBytes * 4 / 3) + 8) {
            const pcm = Buffer.from(encoded, "base64");
            if (pcm.byteLength >= 2 && pcm.byteLength <= maxAudioBytes && pcm.byteLength % 2 === 0) {
              events.push({ kind: "audio", pcm, sampleRate });
            }
          }
        }
      }
    }

    if (isPlainObject(content.outputTranscription)) {
      const text = sanitizeTranscript(content.outputTranscription.text, maxTranscriptChars);
      if (text) events.push({ kind: "transcript", role: "assistant", text });
    }

    if (allowGrounding && isPlainObject(content.groundingMetadata)) {
      const grounding = extractGroundingMetadata(content.groundingMetadata, {
        maxSources: maxGroundingSources,
        maxQueries: maxSearchQueries,
        maxTitleChars: maxSourceTitleChars,
        maxUrlChars: maxSourceUrlChars,
      });
      if (grounding) events.push(grounding);
    }

    if (content.turnComplete === true) {
      events.push({ kind: "turn_complete" });
    }
  }

  return events;
}

function defaultExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/**
 * Runtime-only secret lookup strictly on the server:
 * 1) TESLAMON_GEMINI_LIVE_API_KEY env override
 * 2) macOS Keychain generic-password service "teslamon-gemini-live"
 * Never logs or exposes the key in error messages.
 */
export async function loadGeminiLiveApiKey({
  env = process.env,
  platform = process.platform,
  execFileFn = defaultExecFile,
  keychainService = TESLAMON_GEMINI_LIVE_KEYCHAIN_SERVICE,
  timeoutMs = 2500,
} = {}) {
  const fromEnv = typeof env?.TESLAMON_GEMINI_LIVE_API_KEY === "string"
    ? env.TESLAMON_GEMINI_LIVE_API_KEY.trim()
    : "";
  if (fromEnv) {
    if (!API_KEY_PATTERN.test(fromEnv)) {
      throw Object.assign(new Error("api_key_invalid"), { code: "api_key_invalid" });
    }
    return { key: fromEnv, source: "env" };
  }

  if (platform !== "darwin") {
    throw Object.assign(new Error("api_key_unavailable"), { code: "api_key_unavailable" });
  }

  let raw;
  try {
    raw = await execFileFn(
      "/usr/bin/security",
      ["find-generic-password", "-s", keychainService, "-w"],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2048,
        windowsHide: true,
      },
    );
  } catch {
    throw Object.assign(new Error("api_key_unavailable"), { code: "api_key_unavailable" });
  }

  const fromKeychain = String(raw || "").trim();
  if (!API_KEY_PATTERN.test(fromKeychain)) {
    throw Object.assign(new Error("api_key_unavailable"), { code: "api_key_unavailable" });
  }
  return { key: fromKeychain, source: "keychain" };
}

function resolveLimits(overrides = {}) {
  const merged = { ...TESLAMON_GEMINI_LIVE_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`Invalid Gemini Live limit: ${key}`);
    }
  }
  return Object.freeze(merged);
}

function sendJson(ws, payload, maxBufferedBytes) {
  if (ws.readyState !== WebSocket.OPEN) return false;
  if (ws.bufferedAmount > maxBufferedBytes) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

const ALLOWED_SESSION_KEYS = new Set(["parkedAcknowledged", "mode", "googleSearch"]);

export function createTeslaMonGeminiLiveRelay({
  enabled = process.env.TESLAMON_GEMINI_LIVE_ENABLED === "1",
  googleSearchEnabled = process.env.TESLAMON_GEMINI_LIVE_GOOGLE_SEARCH !== "0",
  readOnlyTools = resolveReadOnlyToolsConfigFromEnv(process.env),
  origin = DEFAULT_ORIGIN,
  upstreamUrl = TESLAMON_GEMINI_LIVE_UPSTREAM_URL,
  keyProvider = () => loadGeminiLiveApiKey(),
  webSocketFactory = (url, options) => new WebSocket(url, options),
  now = Date.now,
  limits: limitOverrides = {},
  onDiagnostic = (event) => console.info("[teslamon-gemini-live]", JSON.stringify(event)),
} = {}) {
  const isEnabled = Boolean(enabled);
  const isGoogleSearchEnabled = Boolean(googleSearchEnabled);
  const readOnlyToolsRuntime = createRelayReadOnlyTools(readOnlyTools, { now });
  const limits = resolveLimits(limitOverrides);
  const publicLimits = Object.freeze({
    maxSessionDurationMs: limits.maxSessionDurationMs,
    maxTurnAudioMs: limits.maxTurnAudioMs,
    idleTimeoutMs: limits.idleTimeoutMs,
    handsFreeInactivityMs: limits.handsFreeInactivityMs,
    responseTimeoutMs: limits.responseTimeoutMs,
    maxTurnsPerSession: limits.maxTurnsPerSession,
    maxGroundedTurnsPerSession: limits.maxGroundedTurnsPerSession,
    maxClientFrameBytes: limits.maxClientFrameBytes,
    inputSampleRate: 16000,
    outputSampleRate: 24000,
  });

  const tickets = new Map();
  const ticketHistory = [];
  let activeSession = null;
  let pendingHandshakes = 0;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: limits.maxClientFrameBytes,
    perMessageDeflate: false,
    handleProtocols(protocols) {
      return protocols.has(TESLAMON_GEMINI_LIVE_SUBPROTOCOL)
        ? TESLAMON_GEMINI_LIVE_SUBPROTOCOL
        : false;
    },
  });

  function emitDiagnostic(event, extra = {}) {
    try {
      onDiagnostic({ event, ...extra });
    } catch { /* Diagnostics never disrupt session lifecycle. */ }
  }

  function purgeExpired() {
    const current = now();
    for (const [token, claim] of tickets) {
      if (current >= claim.expiresAt) tickets.delete(token);
    }
    while (ticketHistory.length && current - ticketHistory[0] >= limits.ticketWindowMs) {
      ticketHistory.shift();
    }
  }

  function sameOriginHeaders(headers) {
    const reqOrigin = headers?.origin;
    const fetchSite = headers?.["sec-fetch-site"];
    return reqOrigin === origin && (!fetchSite || fetchSite === "same-origin");
  }

  function createSessionTicket({ body, principal } = {}) {
    if (!isEnabled) {
      return { status: 503, body: { status: "unavailable", code: "gemini_live_disabled" } };
    }
    if (!isPlainObject(body) || !onlyAllowedKeys(body, ALLOWED_SESSION_KEYS) || body.parkedAcknowledged !== true) {
      return { status: 400, body: { status: "failed", code: "parked_acknowledgment_required" } };
    }
    const mode = body.mode === undefined ? "ptt" : body.mode;
    if (typeof mode !== "string" || !TESLAMON_GEMINI_LIVE_MODES.includes(mode)) {
      return { status: 400, body: { status: "failed", code: "invalid_session_options" } };
    }
    const googleSearch = body.googleSearch === undefined ? false : body.googleSearch;
    if (typeof googleSearch !== "boolean") {
      return { status: 400, body: { status: "failed", code: "invalid_session_options" } };
    }
    if (googleSearch && !isGoogleSearchEnabled) {
      return { status: 403, body: { status: "failed", code: "google_search_disabled" } };
    }
    if (
      typeof principal?.subject !== "string" || !principal.subject ||
      typeof principal?.issuer !== "string" || !principal.issuer ||
      !Number.isSafeInteger(principal.expires_at) || principal.expires_at <= now()
    ) {
      return { status: 401, body: { status: "failed", code: "signed_access_required" } };
    }

    purgeExpired();
    if (activeSession) {
      return { status: 409, body: { status: "failed", code: "session_busy" } };
    }
    if (ticketHistory.length >= limits.maxTicketsPerWindow || tickets.size >= limits.maxPendingTickets) {
      return { status: 429, body: { status: "failed", code: "rate_limited" } };
    }

    const current = now();
    const expiresAt = Math.min(current + limits.ticketTtlMs, principal.expires_at);
    if (expiresAt <= current) {
      return { status: 401, body: { status: "failed", code: "access_expired" } };
    }

    const ticket = randomBytes(32).toString("base64url");
    tickets.set(ticket, {
      subject: principal.subject,
      issuer: principal.issuer,
      expiresAt,
      accessExpiresAt: principal.expires_at,
      mode,
      googleSearch,
      parkedAcknowledged: true,
    });
    ticketHistory.push(current);

    return {
      status: 200,
      body: {
        status: "ok",
        ticket,
        expiresAt,
        socketPath: TESLAMON_GEMINI_LIVE_SOCKET,
        subprotocol: TESLAMON_GEMINI_LIVE_SUBPROTOCOL,
        model: TESLAMON_GEMINI_LIVE_MODEL,
        mode,
        googleSearch,
        limits: publicLimits,
      },
    };
  }

  function attachSession(clientWs) {
    pendingHandshakes++;
    let handshakeCounted = true;
    const releaseHandshake = () => {
      if (handshakeCounted) {
        handshakeCounted = false;
        pendingHandshakes = Math.max(0, pendingHandshakes - 1);
      }
    };

    const session = {
      clientWs,
      upstreamWs: null,
      state: "authenticating", // authenticating | connecting | ready | listening | responding | closed
      mode: "ptt",
      googleSearch: false,
      parkedAcknowledged: false,
      readOnlyToolsEnabled: false,
      toolContext: null,
      startedAt: now(),
      accessExpiresAt: 0,
      turnsStarted: 0,
      turnsCompleted: 0,
      groundedTurns: 0,
      turnGrounded: false,
      turnAudioBytes: 0,
      turnOutputBytes: 0,
      turnSpeechDetected: false,
      turnVoicedFrames: 0,
      idleDeadlineAt: 0,
      sessionInputBytes: 0,
      sessionOutputBytes: 0,
      autoEndGraceUntil: 0,
      autoEndTrailingFrames: 0,
      closed: false,
      timers: {
        auth: null,
        setup: null,
        session: null,
        idle: null,
        turn: null,
        response: null,
      },
      terminate(code = 1000, reason = "closed", errorCode = null) {
        if (session.closed) return;
        session.closed = true;
        session.state = "closed";
        releaseHandshake();
        if (session.toolContext) {
          const ctx = session.toolContext;
          session.toolContext = null;
          try { ctx.abortController.abort(); } catch {}
          for (const entry of ctx.inFlightCalls.values()) {
            entry.cancelled = true;
            try { entry.controller.abort(); } catch {}
          }
          ctx.inFlightCalls.clear();
          ctx.handledCallIds.clear();
          ctx.cancelledCallIds.clear();
          try { readOnlyToolsRuntime.executor.clearSession(ctx.sessionId); } catch {}
        }
        for (const key of Object.keys(session.timers)) {
          if (session.timers[key] !== null) {
            clearTimeout(session.timers[key]);
            session.timers[key] = null;
          }
        }
        if (activeSession === session) activeSession = null;

        if (errorCode) {
          sendJson(clientWs, { type: "error", code: errorCode }, limits.maxBufferedBytes);
        }
        try {
          if (session.upstreamWs && session.upstreamWs.readyState <= WebSocket.OPEN) {
            session.upstreamWs.close(1000, "session_closed");
          }
        } catch {
          try { session.upstreamWs?.terminate?.(); } catch {}
        }
        session.upstreamWs = null;

        try {
          if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
            clientWs.close(code, reason);
          }
        } catch {
          try { clientWs.terminate(); } catch {}
        }

        emitDiagnostic("session_closed", {
          reason,
          errorCode,
          mode: session.mode,
          googleSearch: session.googleSearch,
          readOnlyTools: session.readOnlyToolsEnabled,
          ms: Math.max(0, now() - session.startedAt),
          turnsStarted: session.turnsStarted,
          turnsCompleted: session.turnsCompleted,
          groundedTurns: session.groundedTurns,
          inputBytes: session.sessionInputBytes,
          outputBytes: session.sessionOutputBytes,
        });
      },
    };

    const clearTimer = (name) => {
      if (session.timers[name] !== null) {
        clearTimeout(session.timers[name]);
        session.timers[name] = null;
      }
      if (name === "idle") session.idleDeadlineAt = 0;
    };

    const resetIdleTimer = (
      delayMs = session.mode === "handsfree" ? limits.handsFreeInactivityMs : limits.idleTimeoutMs,
      code = session.mode === "handsfree" ? "inactivity_timeout" : "idle_timeout",
    ) => {
      clearTimer("idle");
      const boundedDelay = Math.max(1, delayMs);
      session.idleDeadlineAt = now() + boundedDelay;
      session.timers.idle = setTimeout(() => {
        if (session.closed) return;
        sendJson(clientWs, { type: "session_limit", code }, limits.maxBufferedBytes);
        session.terminate(1000, code);
      }, boundedDelay);
      session.timers.idle.unref?.();
    };

    const resetResponseTimer = () => {
      clearTimer("response");
      session.timers.response = setTimeout(() => {
        if (session.closed) return;
        session.terminate(1000, "response_timeout", "response_timeout");
      }, limits.responseTimeoutMs);
      session.timers.response.unref?.();
    };

    const enterHandsFreeResponding = () => {
      if (session.closed || session.mode !== "handsfree" || session.state !== "listening") return;
      clearTimer("turn");
      clearTimer("idle");
      session.state = "responding";
      session.autoEndGraceUntil = now() + limits.autoEndGraceMs;
      session.autoEndTrailingFrames = 0;
      sendJson(clientWs, { type: "responding" }, limits.maxBufferedBytes);
      resetResponseTimer();
    };

    const finishListeningTurn = (limitCode = null) => {
      if (session.closed || session.state !== "listening") return;
      clearTimer("turn");
      clearTimer("idle");
      session.state = "responding";
      if (limitCode) {
        session.autoEndGraceUntil = now() + limits.autoEndGraceMs;
        session.autoEndTrailingFrames = 0;
        sendJson(clientWs, { type: "turn_limit", code: limitCode }, limits.maxBufferedBytes);
      }
      if (!session.upstreamWs || session.upstreamWs.readyState !== WebSocket.OPEN) {
        session.terminate(1011, "upstream_unavailable", "upstream_unavailable");
        return;
      }
      try {
        const endSignal = session.mode === "handsfree"
          ? { realtimeInput: { audioStreamEnd: true } }
          : { realtimeInput: { activityEnd: {} } };
        session.upstreamWs.send(JSON.stringify(endSignal));
      } catch {
        session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
        return;
      }
      sendJson(clientWs, { type: "responding" }, limits.maxBufferedBytes);
      resetResponseTimer();
    };

    const trackBoundedId = (set, id) => {
      set.add(id);
      if (set.size > MAX_HANDLED_TOOL_CALL_IDS) {
        const oldest = set.values().next().value;
        set.delete(oldest);
      }
    };

    const sendToolResponse = (callId, name, result) => {
      if (session.closed) return false;
      if (!session.upstreamWs || session.upstreamWs.readyState !== WebSocket.OPEN) {
        session.terminate(1011, "upstream_unavailable", "upstream_unavailable");
        return false;
      }
      const frame = readOnlyToolsRuntime.executor.buildToolResponse({
        callId,
        name,
        result,
      });
      try {
        session.upstreamWs.send(JSON.stringify(frame));
        if (session.state === "responding") resetResponseTimer();
        return true;
      } catch {
        session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
        return false;
      }
    };

    const handleToolCallCancellation = (ids) => {
      const ctx = session.toolContext;
      if (!ctx) {
        session.terminate(1008, "unsupported_tool_call", "unsupported_tool_call");
        return;
      }
      for (const id of ids) {
        trackBoundedId(ctx.cancelledCallIds, id);
        const entry = ctx.inFlightCalls.get(id);
        if (entry) {
          entry.cancelled = true;
          ctx.inFlightCalls.delete(id);
          try { entry.controller.abort(); } catch {}
        }
      }
      emitDiagnostic("tool_call_cancelled", { count: ids.length });
    };

    const dispatchReadOnlyToolCall = (call) => {
      const ctx = session.toolContext;
      if (
        !ctx ||
        !TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES.has(call.name) ||
        !ctx.allowedToolNames.has(call.name)
      ) {
        session.terminate(1008, "unsupported_tool_call", "unsupported_tool_call");
        return;
      }
      if (session.mode === "handsfree" && session.state === "listening") {
        enterHandsFreeResponding();
      }
      if (session.state !== "responding") {
        session.terminate(1008, "unsupported_tool_call", "unsupported_tool_call");
        return;
      }
      if (now() >= session.accessExpiresAt) {
        session.terminate(1008, "access_expired", "access_expired");
        return;
      }
      if (ctx.cancelledCallIds.has(call.id)) {
        return;
      }
      if (ctx.inFlightCalls.has(call.id) || ctx.handledCallIds.has(call.id)) {
        sendToolResponse(call.id, call.name, { ok: false, code: "duplicate_tool_call" });
        emitDiagnostic("tool_call", { tool: call.name, ok: false, code: "duplicate_tool_call" });
        return;
      }

      const callController = new AbortController();
      const onSessionAbort = () => callController.abort();
      if (ctx.abortController.signal.aborted) {
        callController.abort();
      } else {
        ctx.abortController.signal.addEventListener("abort", onSessionAbort, { once: true });
      }

      const callSession = ctx.createCallSession(callController.signal);
      const preCheck = verifySessionEntitlement(callSession, {
        now,
        allowedOwnerSubjects: readOnlyToolsRuntime.ownerSubjects,
        allowedOwnerIssuers: readOnlyToolsRuntime.ownerIssuers,
      });
      if (!preCheck.ok) {
        ctx.abortController.signal.removeEventListener("abort", onSessionAbort);
        session.terminate(1008, "session_entitlement_lost", "session_entitlement_lost");
        return;
      }

      const entry = {
        id: call.id,
        name: call.name,
        controller: callController,
        cancelled: false,
      };
      ctx.inFlightCalls.set(call.id, entry);
      resetResponseTimer();

      void (async () => {
        let safeResult = { ok: false, code: "upstream_unavailable" };
        try {
          const rawResult = await readOnlyToolsRuntime.executor.executeToolCall(call, {
            session: callSession,
          });
          if (
            isPlainObject(rawResult) &&
            typeof rawResult.ok === "boolean" &&
            rawResult.kind !== "client_fullscreen_intent"
          ) {
            safeResult = rawResult.ok === true
              ? rawResult
              : {
                  ok: false,
                  code: typeof rawResult.code === "string" && rawResult.code
                    ? rawResult.code
                    : "upstream_unavailable",
                };
          } else {
            safeResult = { ok: false, code: "invalid_upstream_response" };
          }
        } catch {
          safeResult = { ok: false, code: "upstream_unavailable" };
        } finally {
          ctx.abortController.signal.removeEventListener("abort", onSessionAbort);
          if (ctx.inFlightCalls.get(call.id) === entry) {
            ctx.inFlightCalls.delete(call.id);
          }
        }

        if (
          session.closed ||
          session.toolContext !== ctx ||
          entry.cancelled ||
          callController.signal.aborted ||
          ctx.cancelledCallIds.has(call.id)
        ) {
          return;
        }
        if (now() >= session.accessExpiresAt) {
          session.terminate(1008, "access_expired", "access_expired");
          return;
        }
        if (safeResult.ok === false && safeResult.code === "session_entitlement_lost") {
          session.terminate(1008, "session_entitlement_lost", "session_entitlement_lost");
          return;
        }
        const postCheck = verifySessionEntitlement(callSession, {
          now,
          allowedOwnerSubjects: readOnlyToolsRuntime.ownerSubjects,
          allowedOwnerIssuers: readOnlyToolsRuntime.ownerIssuers,
        });
        if (!postCheck.ok) {
          session.terminate(1008, "session_entitlement_lost", "session_entitlement_lost");
          return;
        }

        trackBoundedId(ctx.handledCallIds, call.id);
        sendToolResponse(call.id, call.name, safeResult);
        emitDiagnostic("tool_call", {
          tool: call.name,
          ok: safeResult.ok === true,
          code: safeResult.ok === true ? null : safeResult.code,
        });
      })();
    };

    const connectUpstream = async () => {
      let apiKey;
      try {
        const loaded = await keyProvider();
        apiKey = typeof loaded === "string" ? loaded.trim() : String(loaded?.key || "").trim();
        if (!API_KEY_PATTERN.test(apiKey)) {
          throw Object.assign(new Error("api_key_invalid"), { code: "api_key_invalid" });
        }
      } catch {
        session.terminate(1011, "api_key_unavailable", "api_key_unavailable");
        return;
      }

      if (session.closed) return;

      let upstream;
      try {
        // Authenticate strictly via header — never put the API key in any URL.
        upstream = webSocketFactory(upstreamUrl, {
          headers: { "x-goog-api-key": apiKey },
          maxPayload: limits.maxUpstreamFrameBytes,
          perMessageDeflate: false,
        });
      } catch {
        apiKey = "";
        session.terminate(1011, "upstream_connect_failed", "upstream_connect_failed");
        return;
      }
      apiKey = "";
      session.upstreamWs = upstream;

      session.timers.setup = setTimeout(() => {
        if (session.closed) return;
        session.terminate(1011, "upstream_setup_timeout", "upstream_setup_timeout");
      }, limits.setupTimeoutMs);
      session.timers.setup.unref?.();

      upstream.on("open", () => {
        if (session.closed) return;
        try {
          upstream.send(JSON.stringify(buildGeminiLiveSetupMessage({
            mode: session.mode,
            googleSearch: session.googleSearch,
            toolDeclarations: session.toolContext
              ? [{ functionDeclarations: session.toolContext.safeDeclarations }]
              : [],
            vadSilenceMs: limits.handsFreeVadSilenceMs,
          })));
        } catch {
          session.terminate(1011, "upstream_setup_failed", "upstream_setup_failed");
        }
      });

      upstream.on("message", (raw) => {
        if (session.closed) return;
        let parsed;
        try {
          parsed = parseGeminiLiveFrame(raw, { maxBytes: limits.maxUpstreamFrameBytes });
        } catch {
          session.terminate(1011, "invalid_upstream_frame", "invalid_upstream_frame");
          return;
        }

        const events = extractGeminiLiveServerEvents(parsed, {
          maxTranscriptChars: limits.maxTranscriptChars,
          allowGrounding: session.googleSearch,
          allowReadOnlyTools: Boolean(session.toolContext),
          allowedToolNames: session.toolContext?.allowedToolNames || null,
          maxGroundingSources: limits.maxGroundingSources,
          maxSearchQueries: limits.maxSearchQueries,
          maxSourceTitleChars: limits.maxSourceTitleChars,
          maxSourceUrlChars: limits.maxSourceUrlChars,
        });

        for (const event of events) {
          if (session.closed) return;
          if (event.kind === "unsupported_tool_call") {
            session.terminate(1008, "unsupported_tool_call", "unsupported_tool_call");
            return;
          }
          if (event.kind === "tool_call") {
            dispatchReadOnlyToolCall(event.call);
            continue;
          }
          if (event.kind === "tool_call_cancellation") {
            handleToolCallCancellation(event.ids);
            continue;
          }
          if (event.kind === "setup_complete") {
            if (session.state !== "connecting") continue;
            clearTimer("setup");
            session.state = "ready";
            resetIdleTimer();
            sendJson(clientWs, {
              type: "ready",
              model: TESLAMON_GEMINI_LIVE_MODEL,
              mode: session.mode,
              googleSearch: session.googleSearch,
              limits: publicLimits,
            }, limits.maxBufferedBytes);
            continue;
          }
          if (event.kind === "go_away") {
            session.terminate(1001, "upstream_closing", "upstream_closing");
            return;
          }
          if (event.kind === "interrupted") {
            sendJson(clientWs, { type: "interrupted" }, limits.maxBufferedBytes);
            continue;
          }
          if (event.kind === "transcript") {
            if (event.role === "user" && session.mode === "handsfree" && session.state === "listening") {
              session.turnSpeechDetected = true;
              clearTimer("idle");
            } else if (event.role === "assistant" && session.mode === "handsfree" && session.state === "listening") {
              enterHandsFreeResponding();
            }
            sendJson(clientWs, {
              type: "transcript",
              role: event.role,
              text: event.text,
            }, limits.maxBufferedBytes);
            continue;
          }
          if (event.kind === "grounding") {
            if (!session.googleSearch) continue;
            if (session.mode === "handsfree" && session.state === "listening") {
              enterHandsFreeResponding();
            }
            if (!session.turnGrounded && event.sources.length > 0) {
              session.turnGrounded = true;
              session.groundedTurns += 1;
            }
            sendJson(clientWs, {
              type: "grounding",
              sources: event.sources,
              queries: event.queries,
            }, limits.maxBufferedBytes);
            continue;
          }
          if (event.kind === "audio") {
            if (session.mode === "handsfree" && session.state === "listening") {
              enterHandsFreeResponding();
            }
            if (session.state !== "responding" && session.state !== "ready") continue;
            if (session.sessionOutputBytes + event.pcm.byteLength > limits.maxSessionOutputBytes) {
              sendJson(clientWs, { type: "session_limit", code: "max_output_audio_reached" }, limits.maxBufferedBytes);
              session.terminate(1000, "max_output_audio_reached");
              return;
            }
            if (clientWs.readyState !== WebSocket.OPEN || clientWs.bufferedAmount > limits.maxBufferedBytes) {
              session.terminate(1008, "client_backpressure", "client_backpressure");
              return;
            }
            session.turnOutputBytes += event.pcm.byteLength;
            session.sessionOutputBytes += event.pcm.byteLength;
            if (session.state === "responding") resetResponseTimer();
            clientWs.send(event.pcm, { binary: true }, (error) => {
              if (error && !session.closed) session.terminate(1011, "client_send_failed");
            });
            continue;
          }
          if (event.kind === "turn_complete") {
            if (session.state !== "responding") continue;
            clearTimer("response");
            session.turnsCompleted += 1;
            session.state = "ready";
            const turnsRemaining = Math.max(0, limits.maxTurnsPerSession - session.turnsStarted);
            sendJson(clientWs, { type: "turn_complete", turnsRemaining }, limits.maxBufferedBytes);
            if (session.turnsStarted >= limits.maxTurnsPerSession) {
              sendJson(clientWs, { type: "session_limit", code: "max_turns_reached" }, limits.maxBufferedBytes);
              session.terminate(1000, "max_turns_reached");
              return;
            }
            if (session.googleSearch && session.groundedTurns >= limits.maxGroundedTurnsPerSession) {
              sendJson(clientWs, { type: "session_limit", code: "max_search_turns_reached" }, limits.maxBufferedBytes);
              session.terminate(1000, "max_search_turns_reached");
              return;
            }
            if (session.mode === "handsfree") {
              const turnAudioMs = Math.min(
                Math.ceil((session.turnOutputBytes / 48_000) * 1000),
                limits.maxPlaybackGraceMs,
              );
              resetIdleTimer(turnAudioMs + limits.handsFreeInactivityMs, "inactivity_timeout");
            } else {
              resetIdleTimer();
            }
          }
        }
      });

      upstream.on("error", () => {
        if (!session.closed) session.terminate(1011, "upstream_error", "upstream_error");
      });

      upstream.on("close", () => {
        if (!session.closed) session.terminate(1011, "upstream_closed", "upstream_closed");
      });
    };

    session.timers.auth = setTimeout(() => {
      if (!session.closed && session.state === "authenticating") {
        session.terminate(1008, "auth_timeout", "auth_timeout");
      }
    }, limits.authTimeoutMs);
    session.timers.auth.unref?.();

    clientWs.on("message", (data, isBinary) => {
      if (session.closed) return;

      if (session.state === "authenticating") {
        if (isBinary) {
          session.terminate(1008, "auth_required", "auth_required");
          return;
        }
        let msg;
        try {
          msg = parseGeminiLiveFrame(data, { maxBytes: 512 });
        } catch {
          session.terminate(1008, "invalid_auth_frame", "invalid_auth_frame");
          return;
        }
        if (
          !exactKeys(msg, ["parkedAcknowledged", "ticket", "type"]) ||
          msg.type !== "auth" ||
          msg.parkedAcknowledged !== true ||
          typeof msg.ticket !== "string" ||
          !TICKET_PATTERN.test(msg.ticket)
        ) {
          session.terminate(1008, "auth_required", "auth_required");
          return;
        }
        const claim = tickets.get(msg.ticket);
        tickets.delete(msg.ticket); // Single-use even on failure.
        const current = now();
        if (
          !claim ||
          claim.parkedAcknowledged !== true ||
          current >= claim.expiresAt ||
          current >= claim.accessExpiresAt
        ) {
          session.terminate(1008, "ticket_invalid", "ticket_invalid");
          return;
        }
        if (activeSession) {
          session.terminate(1008, "session_busy", "session_busy");
          return;
        }

        clearTimer("auth");
        releaseHandshake();
        activeSession = session;
        session.accessExpiresAt = claim.accessExpiresAt;
        session.parkedAcknowledged = claim.parkedAcknowledged === true && msg.parkedAcknowledged === true;
        session.mode = claim.mode;
        session.googleSearch = claim.googleSearch;
        session.state = "connecting";

        // Create per-session authorized read-only tool executor context ONLY
        // after verified Cloudflare principal + parked acknowledgment on ticket promote.
        const normalizedPrincipal = normalizeOwnerPrincipal({
          subject: claim.subject,
          issuer: claim.issuer,
        });
        if (
          readOnlyToolsRuntime.enabled &&
          session.parkedAcknowledged === true &&
          normalizedPrincipal &&
          readOnlyToolsRuntime.isAuthorizedPrincipal(normalizedPrincipal)
        ) {
          const rawDeclarations = readOnlyToolsRuntime.executor.getToolDeclarations();
          const safeDeclarations = sanitizeReadOnlyToolDeclarations(rawDeclarations);
          const allowedToolNames = new Set(
            safeDeclarations
              .map((decl) => decl.name)
              .filter(
                (name) =>
                  TESLAMON_GEMINI_LIVE_READONLY_TOOL_NAMES.has(name) &&
                  readOnlyToolsRuntime.executor.enabledTools.has(name),
              ),
          );
          if (safeDeclarations.length > 0 && allowedToolNames.size > 0) {
            const sessionId = `gl_${randomBytes(16).toString("hex")}`;
            const abortController = new AbortController();
            const createCallSession = (callSignal) => ({
              sessionId,
              parkedAcknowledged: session.parkedAcknowledged === true,
              get active() {
                return !session.closed && activeSession === session;
              },
              principal: normalizedPrincipal,
              accessExpiresAt: session.accessExpiresAt,
              signal: callSignal,
              isEntitled() {
                return (
                  !session.closed &&
                  activeSession === session &&
                  session.parkedAcknowledged === true &&
                  now() < session.accessExpiresAt &&
                  readOnlyToolsRuntime.isAuthorizedPrincipal(normalizedPrincipal)
                );
              },
            });
            const initialEntitlement = verifySessionEntitlement(
              createCallSession(abortController.signal),
              {
                now,
                allowedOwnerSubjects: readOnlyToolsRuntime.ownerSubjects,
                allowedOwnerIssuers: readOnlyToolsRuntime.ownerIssuers,
              },
            );
            if (initialEntitlement.ok) {
              session.toolContext = {
                sessionId,
                principal: normalizedPrincipal,
                abortController,
                safeDeclarations: Object.freeze(safeDeclarations),
                allowedToolNames: Object.freeze(allowedToolNames),
                inFlightCalls: new Map(),
                handledCallIds: new Set(),
                cancelledCallIds: new Set(),
                createCallSession,
              };
            }
          }
        }
        session.readOnlyToolsEnabled = Boolean(session.toolContext);

        session.timers.session = setTimeout(() => {
          if (session.closed) return;
          sendJson(clientWs, { type: "session_limit", code: "max_session_duration_reached" }, limits.maxBufferedBytes);
          session.terminate(1000, "max_session_duration_reached");
        }, limits.maxSessionDurationMs);
        session.timers.session.unref?.();

        emitDiagnostic("session_started", {
          model: TESLAMON_GEMINI_LIVE_MODEL,
          mode: session.mode,
          googleSearch: session.googleSearch,
          readOnlyTools: session.readOnlyToolsEnabled,
        });
        void connectUpstream();
        return;
      }

      if (now() >= session.accessExpiresAt) {
        session.terminate(1008, "access_expired", "access_expired");
        return;
      }

      if (isBinary) {
        if (session.state !== "listening") {
          if (
            session.state === "responding" &&
            now() <= session.autoEndGraceUntil &&
            session.autoEndTrailingFrames < limits.autoEndMaxTrailingFrames
          ) {
            session.autoEndTrailingFrames += 1;
            return;
          }
          session.terminate(1008, "unexpected_binary_frame", "unexpected_binary_frame");
          return;
        }
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.byteLength < 2 || buf.byteLength > limits.maxClientFrameBytes || buf.byteLength % 2 !== 0) {
          session.terminate(1008, "invalid_pcm_frame", "invalid_pcm_frame");
          return;
        }
        if (session.sessionInputBytes + buf.byteLength > limits.maxSessionInputBytes) {
          sendJson(clientWs, { type: "session_limit", code: "max_input_audio_reached" }, limits.maxBufferedBytes);
          session.terminate(1000, "max_input_audio_reached");
          return;
        }
        if (session.turnAudioBytes + buf.byteLength > limits.maxTurnAudioBytes) {
          finishListeningTurn("max_turn_audio_reached");
          return;
        }
        if (!session.upstreamWs || session.upstreamWs.readyState !== WebSocket.OPEN) {
          session.terminate(1011, "upstream_unavailable", "upstream_unavailable");
          return;
        }
        session.turnAudioBytes += buf.byteLength;
        session.sessionInputBytes += buf.byteLength;
        if (session.mode === "handsfree" && !session.turnSpeechDetected) {
          const rms = computePcm16LeRms(buf);
          const threshold = limits.handsFreeSpeechRmsThresholdMilli / 1000;
          if (rms >= threshold) {
            session.turnVoicedFrames += 1;
            if (session.turnVoicedFrames >= limits.handsFreeSpeechFrames) {
              session.turnSpeechDetected = true;
              clearTimer("idle");
            }
          } else {
            // Silence never resets or extends the genuine inactivity timer.
            session.turnVoicedFrames = 0;
          }
        }
        try {
          session.upstreamWs.send(JSON.stringify({
            realtimeInput: {
              audio: {
                mimeType: "audio/pcm;rate=16000",
                data: buf.toString("base64"),
              },
            },
          }));
        } catch {
          session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
        }
        return;
      }

      let msg;
      try {
        msg = parseGeminiLiveFrame(data, { maxBytes: 512 });
      } catch {
        session.terminate(1008, "invalid_message", "invalid_message");
        return;
      }

      if (!exactKeys(msg, ["type"]) || typeof msg.type !== "string") {
        session.terminate(1008, "invalid_message", "invalid_message");
        return;
      }

      if (msg.type === "stop") {
        session.terminate(1000, "stopped");
        return;
      }

      if (msg.type === "turn_start") {
        if (session.state !== "ready") {
          session.terminate(1008, "invalid_turn_state", "invalid_turn_state");
          return;
        }
        if (session.turnsStarted >= limits.maxTurnsPerSession) {
          sendJson(clientWs, { type: "session_limit", code: "max_turns_reached" }, limits.maxBufferedBytes);
          session.terminate(1000, "max_turns_reached");
          return;
        }
        if (!session.upstreamWs || session.upstreamWs.readyState !== WebSocket.OPEN) {
          session.terminate(1011, "upstream_unavailable", "upstream_unavailable");
          return;
        }
        const isFirstTurn = session.turnsStarted === 0;
        const remainingInitialIdle = isFirstTurn && session.idleDeadlineAt > 0
          ? Math.max(1, session.idleDeadlineAt - now())
          : limits.handsFreeInactivityMs;
        clearTimer("idle");
        session.state = "listening";
        session.turnsStarted += 1;
        session.turnAudioBytes = 0;
        session.turnOutputBytes = 0;
        session.turnGrounded = false;
        session.turnSpeechDetected = false;
        session.turnVoicedFrames = 0;
        session.autoEndGraceUntil = 0;
        session.autoEndTrailingFrames = 0;
        if (session.mode === "ptt") {
          try {
            session.upstreamWs.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
          } catch {
            session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
            return;
          }
        } else {
          // Genuine inactivity timer for hands-free listening: cannot be extended
          // by silence frames or heartbeats, and on turn 1 never stretches past
          // the initial post-setup inactivity deadline.
          const listenInactivityMs = isFirstTurn
            ? Math.min(remainingInitialIdle, limits.handsFreeInactivityMs)
            : limits.handsFreeInactivityMs;
          resetIdleTimer(listenInactivityMs, "inactivity_timeout");
        }
        sendJson(clientWs, {
          type: "listening",
          maxTurnAudioMs: limits.maxTurnAudioMs,
          turnsRemaining: Math.max(0, limits.maxTurnsPerSession - session.turnsStarted),
        }, limits.maxBufferedBytes);
        session.timers.turn = setTimeout(() => {
          finishListeningTurn("max_turn_duration_reached");
        }, limits.maxTurnAudioMs);
        session.timers.turn.unref?.();
        return;
      }

      if (msg.type === "turn_end") {
        if (session.state === "responding" && now() <= session.autoEndGraceUntil) {
          session.autoEndGraceUntil = 0;
          return;
        }
        if (session.state !== "listening") {
          session.terminate(1008, "invalid_turn_state", "invalid_turn_state");
          return;
        }
        finishListeningTurn(null);
        return;
      }

      session.terminate(1008, "invalid_message", "invalid_message");
    });

    clientWs.on("close", () => {
      session.terminate(1000, "client_closed");
    });

    clientWs.on("error", () => {
      session.terminate(1011, "client_error");
    });
  }

  function onUpgrade(req, socket, head) {
    if (req.url !== TESLAMON_GEMINI_LIVE_SOCKET) return;
    const reject = (code) => {
      if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${code} ${REJECT_TEXT[code]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      }
    };
    if (!isEnabled) return reject(503);
    if (
      !sameOriginHeaders(req.headers) ||
      String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
      req.headers["sec-websocket-protocol"] !== TESLAMON_GEMINI_LIVE_SUBPROTOCOL
    ) {
      return reject(403);
    }
    purgeExpired();
    if (activeSession || pendingHandshakes >= limits.maxPendingHandshakes) {
      return reject(409);
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachSession(ws));
  }

  return {
    get enabled() { return isEnabled; },
    get googleSearchEnabled() { return isGoogleSearchEnabled; },
    get active() { return activeSession !== null; },
    limits: publicLimits,
    createSessionTicket,
    attach(server) {
      server.on("upgrade", onUpgrade);
    },
    close(server) {
      server?.off?.("upgrade", onUpgrade);
      tickets.clear();
      activeSession?.terminate(1001, "server_shutdown");
      try { wss.close(); } catch {}
    },
  };
}
