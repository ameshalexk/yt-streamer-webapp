// Opt-in, same-origin, Cloudflare-Access-authenticated Gemini 3.8 Live
// push-to-talk relay for parked use in TeslaMon.
//
// Security invariants:
// - Disabled by default (TESLAMON_GEMINI_LIVE_ENABLED=1 required).
// - No public relay or token endpoint: session tickets require the existing
//   Cloudflare Access JWT + pinned same-origin POST verification.
// - API secret stays strictly on the Mac server (env override or macOS Keychain
//   service "teslamon-gemini-live" loaded lazily at session start only).
// - Never transmitted to browsers, URLs, logs, errors, or persistent storage.
// - Strictly conversation-only: no tools, function calls, or commands for car,
//   home, media playback, shell, or external content.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

export const TESLAMON_GEMINI_LIVE_SOCKET = "/api/teslamon/gemini-live";
export const TESLAMON_GEMINI_LIVE_SUBPROTOCOL = "teslamon-gemini-live.v1";
export const TESLAMON_GEMINI_LIVE_MODEL = "models/gemini-3.8-live";
export const TESLAMON_GEMINI_LIVE_KEYCHAIN_SERVICE = "teslamon-gemini-live";
export const TESLAMON_GEMINI_LIVE_UPSTREAM_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const DEFAULT_ORIGIN = "https://stream.ameshalex.com";
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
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
  maxSessionDurationMs: 180_000,
  maxTurnAudioMs: 20_000,
  responseTimeoutMs: 25_000,
  maxTurnsPerSession: 10,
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(obj, sortedExpected) {
  const keys = Object.keys(obj).sort();
  return keys.length === sortedExpected.length && keys.every((k, i) => k === sortedExpected[i]);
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

export function buildGeminiLiveSetupMessage() {
  return {
    setup: {
      model: TESLAMON_GEMINI_LIVE_MODEL,
      generationConfig: {
        responseModalities: ["AUDIO"],
      },
      systemInstruction: {
        parts: [{ text: SYSTEM_INSTRUCTION_TEXT }],
      },
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: true,
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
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
 * Extract validated, conversation-only events from a parsed Gemini Live server frame.
 * Fails closed on unexpected toolCall messages.
 */
export function extractGeminiLiveServerEvents(
  message,
  {
    maxAudioBytes = 512 * 1024,
    maxTranscriptChars = TESLAMON_GEMINI_LIVE_LIMITS.maxTranscriptChars,
  } = {},
) {
  if (!isPlainObject(message)) return [];
  const events = [];

  if (message.toolCall != null || message.toolCallCancellation != null) {
    events.push({ kind: "unsupported_tool_call" });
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

export function createTeslaMonGeminiLiveRelay({
  enabled = process.env.TESLAMON_GEMINI_LIVE_ENABLED === "1",
  origin = DEFAULT_ORIGIN,
  upstreamUrl = TESLAMON_GEMINI_LIVE_UPSTREAM_URL,
  keyProvider = () => loadGeminiLiveApiKey(),
  webSocketFactory = (url, options) => new WebSocket(url, options),
  now = Date.now,
  limits: limitOverrides = {},
  onDiagnostic = (event) => console.info("[teslamon-gemini-live]", JSON.stringify(event)),
} = {}) {
  const isEnabled = Boolean(enabled);
  const limits = resolveLimits(limitOverrides);
  const publicLimits = Object.freeze({
    maxSessionDurationMs: limits.maxSessionDurationMs,
    maxTurnAudioMs: limits.maxTurnAudioMs,
    idleTimeoutMs: limits.idleTimeoutMs,
    responseTimeoutMs: limits.responseTimeoutMs,
    maxTurnsPerSession: limits.maxTurnsPerSession,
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
    if (!isPlainObject(body) || !exactKeys(body, ["parkedAcknowledged"]) || body.parkedAcknowledged !== true) {
      return { status: 400, body: { status: "failed", code: "parked_acknowledgment_required" } };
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
      startedAt: now(),
      accessExpiresAt: 0,
      turnsStarted: 0,
      turnsCompleted: 0,
      turnAudioBytes: 0,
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
          ms: Math.max(0, now() - session.startedAt),
          turnsStarted: session.turnsStarted,
          turnsCompleted: session.turnsCompleted,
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
    };

    const resetIdleTimer = () => {
      clearTimer("idle");
      session.timers.idle = setTimeout(() => {
        if (session.closed) return;
        sendJson(clientWs, { type: "session_limit", code: "idle_timeout" }, limits.maxBufferedBytes);
        session.terminate(1000, "idle_timeout");
      }, limits.idleTimeoutMs);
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

    const finishListeningTurn = (limitCode = null) => {
      if (session.closed || session.state !== "listening") return;
      clearTimer("turn");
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
        session.upstreamWs.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
      } catch {
        session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
        return;
      }
      sendJson(clientWs, { type: "responding" }, limits.maxBufferedBytes);
      resetResponseTimer();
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
          upstream.send(JSON.stringify(buildGeminiLiveSetupMessage()));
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
        });

        for (const event of events) {
          if (session.closed) return;
          if (event.kind === "unsupported_tool_call") {
            session.terminate(1008, "unsupported_tool_call", "unsupported_tool_call");
            return;
          }
          if (event.kind === "setup_complete") {
            if (session.state !== "connecting") continue;
            clearTimer("setup");
            session.state = "ready";
            resetIdleTimer();
            sendJson(clientWs, {
              type: "ready",
              model: TESLAMON_GEMINI_LIVE_MODEL,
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
            sendJson(clientWs, {
              type: "transcript",
              role: event.role,
              text: event.text,
            }, limits.maxBufferedBytes);
            continue;
          }
          if (event.kind === "audio") {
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
            resetIdleTimer();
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
        if (!claim || current >= claim.expiresAt || current >= claim.accessExpiresAt) {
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
        session.state = "connecting";
        session.timers.session = setTimeout(() => {
          if (session.closed) return;
          sendJson(clientWs, { type: "session_limit", code: "max_session_duration_reached" }, limits.maxBufferedBytes);
          session.terminate(1000, "max_session_duration_reached");
        }, limits.maxSessionDurationMs);
        session.timers.session.unref?.();

        emitDiagnostic("session_started", { model: TESLAMON_GEMINI_LIVE_MODEL });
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
        clearTimer("idle");
        session.state = "listening";
        session.turnsStarted += 1;
        session.turnAudioBytes = 0;
        session.autoEndGraceUntil = 0;
        session.autoEndTrailingFrames = 0;
        try {
          session.upstreamWs.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
        } catch {
          session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
          return;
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
