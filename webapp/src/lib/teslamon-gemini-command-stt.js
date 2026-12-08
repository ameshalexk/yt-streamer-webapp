// Opt-in, same-origin, Cloudflare-Access-authenticated Gemini Live Transcribe
// (models/gemini-3.5-transcribe-live) relay for bounded TeslaMon voice commands.
//
// Security & privacy invariants:
// - Disabled by default (TESLAMON_GEMINI_COMMAND_STT_ENABLED=1 required).
// - Separate from the parked-only Gemini 3.8 Live conversation feature.
// - No public relay or token endpoint: session tickets require the existing
//   Cloudflare Access JWT + pinned same-origin POST verification.
// - API secret stays strictly on the server via the narrowly scoped runtime
//   loader (env override or macOS Keychain service "teslamon-gemini-live"),
//   loaded lazily at authenticated WebSocket session start only.
// - Never transmitted to browsers, URLs, logs, errors, or persistent storage.
// - One dedicated WebSocket per bounded command; never receives wake monitoring
//   or idle audio; zero tools or server actions; fails closed on toolCall.
// - Diagnostics emit only bounded metadata (never audio, transcripts, tokens,
//   tickets, API keys, or identities).
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import {
  TESLAMON_GEMINI_LIVE_KEYCHAIN_SERVICE,
  TESLAMON_GEMINI_LIVE_UPSTREAM_URL,
  loadGeminiLiveApiKey,
  parseGeminiLiveFrame,
} from "./teslamon-gemini-live.js";

export const TESLAMON_GEMINI_COMMAND_STT_SOCKET = "/api/teslamon/gemini-command-stt";
export const TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL = "teslamon-gemini-command-stt.v1";
export const TESLAMON_GEMINI_COMMAND_STT_MODEL = "models/gemini-3.5-transcribe-live";
export const TESLAMON_GEMINI_COMMAND_STT_UPSTREAM_URL = TESLAMON_GEMINI_LIVE_UPSTREAM_URL;
export const TESLAMON_GEMINI_COMMAND_STT_INPUT_RATE = 16000;

const DEFAULT_ORIGIN = "https://stream.ameshalex.com";
const TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const API_KEY_PATTERN = /^[\x21-\x7e]{10,512}$/;
const REJECT_TEXT = Object.freeze({
  401: "Unauthorized",
  403: "Forbidden",
  409: "Conflict",
  503: "Service Unavailable",
});

export const TESLAMON_GEMINI_COMMAND_STT_LIMITS = Object.freeze({
  ticketTtlMs: 15_000,
  maxPendingTickets: 8,
  maxTicketsPerWindow: 20,
  ticketWindowMs: 5 * 60_000,
  maxPendingHandshakes: 2,
  authTimeoutMs: 5_000,
  setupTimeoutMs: 10_000,
  maxCommandAudioMs: 20_000,
  maxWakeAudioMs: 60_000,
  finalizationTimeoutMs: 8_000,
  maxSessionDurationMs: 35_000,
  maxClientFrameBytes: 16_384,
  maxUpstreamFrameBytes: 256 * 1024,
  maxCommandAudioBytes: 640_000, // 20s @ 16 kHz mono PCM16LE
  maxBufferedBytes: 256 * 1024,
  maxTranscriptChars: 300,
  autoEndGraceMs: 750,
  autoEndMaxTrailingFrames: 8,
  alreadyCompletedDrainMs: 300,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

function exactKeys(obj, sortedExpected) {
  const keys = Object.keys(obj).sort();
  return keys.length === sortedExpected.length && keys.every((k, i) => k === sortedExpected[i]);
}

/**
 * Narrowly scoped runtime Gemini API key loader for command STT:
 * 1) TESLAMON_GEMINI_COMMAND_STT_API_KEY env override (if explicitly set)
 * 2) Existing loadGeminiLiveApiKey() (TESLAMON_GEMINI_LIVE_API_KEY or macOS Keychain)
 * Never reads broad env vars or arbitrary files, and never exposes secret values.
 */
export async function loadGeminiCommandSttApiKey({
  env = process.env,
  platform = process.platform,
  execFileFn,
  keychainService = TESLAMON_GEMINI_LIVE_KEYCHAIN_SERVICE,
  timeoutMs = 2500,
} = {}) {
  const dedicatedEnv = typeof env?.TESLAMON_GEMINI_COMMAND_STT_API_KEY === "string"
    ? env.TESLAMON_GEMINI_COMMAND_STT_API_KEY.trim()
    : "";
  if (dedicatedEnv) {
    if (!API_KEY_PATTERN.test(dedicatedEnv)) {
      throw Object.assign(new Error("api_key_invalid"), { code: "api_key_invalid" });
    }
    return { key: dedicatedEnv, source: "env" };
  }
  return loadGeminiLiveApiKey({
    env,
    platform,
    ...(execFileFn ? { execFileFn } : {}),
    keychainService,
    timeoutMs,
  });
}

/**
 * Build the Gemini Live BidiGenerateContent setup payload for streaming
 * speech-to-text with gemini-3.5-transcribe-live.
 * Automatic VAD stays enabled so realtimeInput.audioStreamEnd flushes the turn.
 * Zero tools or function declarations are included.
 */
export function buildGeminiCommandSttSetupMessage() {
  return {
    setup: {
      model: TESLAMON_GEMINI_COMMAND_STT_MODEL,
      generationConfig: {
        responseModalities: ["TEXT"],
      },
      inputAudioTranscription: {},
    },
  };
}

function sanitizeRawChunk(text, maxChars) {
  if (typeof text !== "string") return null;
  // Strip ASCII control characters while preserving ordinary word-boundary spaces.
  const cleaned = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

export function normalizeCommandTranscript(text, maxChars = TESLAMON_GEMINI_COMMAND_STT_LIMITS.maxTranscriptChars) {
  if (typeof text !== "string") return "";
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function appendCommittedChunk(current, chunk, { separateTurn = false, maxChars } = {}) {
  if (!chunk) return current;
  let next;
  if (!current) {
    next = chunk;
  } else if (separateTurn) {
    const left = current.replace(/\s+$/, "");
    const right = chunk.replace(/^\s+/, "");
    if (!right) return current;
    next = /^[.,!?;:'")\]]/.test(right) ? `${left}${right}` : `${left} ${right}`;
  } else {
    next = `${current}${chunk}`;
  }
  return next.slice(0, maxChars * 2);
}

function combinePreviewText(committed, interim, maxChars) {
  const left = normalizeCommandTranscript(committed, maxChars);
  const right = normalizeCommandTranscript(interim, maxChars);
  if (!left) return right;
  if (!right) return left;
  const joined = /^[.,!?;:'")\]]/.test(right) ? `${left}${right}` : `${left} ${right}`;
  return normalizeCommandTranscript(joined, maxChars);
}

/**
 * Extract validated transcription events from a parsed Gemini Live server frame.
 * Fails closed on toolCall/toolCallCancellation and ignores modelTurn/outputTranscription.
 */
export function extractGeminiCommandSttEvents(
  message,
  { maxTranscriptChars = TESLAMON_GEMINI_COMMAND_STT_LIMITS.maxTranscriptChars, wake = false } = {},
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

    if (isPlainObject(content.interimInputTranscription) && typeof content.interimInputTranscription.text === "string") {
      const text = sanitizeRawChunk(content.interimInputTranscription.text, maxTranscriptChars);
      events.push({ kind: "interim", text: text ?? "" });
    }

    if (isPlainObject(content.inputTranscription) && typeof content.inputTranscription.text === "string") {
      const text = sanitizeRawChunk(content.inputTranscription.text, maxTranscriptChars);
      if (text) events.push({ kind: wake&&content.inputTranscription.finished===false ? "interim" : "final_chunk", text });
    }

    if (content.turnComplete === true) {
      events.push({ kind: "turn_complete" });
    }
  }

  return events;
}

function resolveLimits(overrides = {}) {
  const merged = { ...TESLAMON_GEMINI_COMMAND_STT_LIMITS, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`Invalid Gemini command STT limit: ${key}`);
    }
  }
  return Object.freeze(merged);
}

function upstreamFailure(code, reason, fallback) {
  const hint=Buffer.isBuffer(reason)?reason.toString("utf8"):String(reason??"");
  if (code===429 || /RESOURCE_EXHAUSTED|quota exceeded|rate limit/i.test(hint))return "rate_limited";
  if (code===401 || code===403 || /API_KEY_INVALID|API key not valid/i.test(hint))return "api_key_invalid";
  return fallback;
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

export function createTeslaMonGeminiCommandSttRelay({
  enabled = process.env.TESLAMON_GEMINI_COMMAND_STT_ENABLED === "1",
  origin = DEFAULT_ORIGIN,
  upstreamUrl = TESLAMON_GEMINI_COMMAND_STT_UPSTREAM_URL,
  keyProvider = () => loadGeminiCommandSttApiKey(),
  webSocketFactory = (url, options) => new WebSocket(url, options),
  now = Date.now,
  limits: limitOverrides = {},
  onDiagnostic = (event) => console.info("[teslamon-gemini-command-stt]", JSON.stringify(event)),
} = {}) {
  const isEnabled = Boolean(enabled);
  const limits = resolveLimits(limitOverrides);
  const publicLimits = Object.freeze({
    maxCommandAudioMs: limits.maxCommandAudioMs,
    finalizationTimeoutMs: limits.finalizationTimeoutMs,
    maxSessionDurationMs: limits.maxSessionDurationMs,
    maxClientFrameBytes: limits.maxClientFrameBytes,
    maxCommandAudioBytes: limits.maxCommandAudioBytes,
    inputSampleRate: TESLAMON_GEMINI_COMMAND_STT_INPUT_RATE,
  });

  const wakeLimits = Object.freeze({...publicLimits,
    maxCommandAudioMs:limits.maxWakeAudioMs,
    maxCommandAudioBytes:Math.min(limits.maxWakeAudioMs*32,1_920_000),
    maxSessionDurationMs:Math.min(limits.maxWakeAudioMs+limits.setupTimeoutMs+limits.finalizationTimeoutMs,80_000),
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
      return protocols.has(TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL)
        ? TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL
        : false;
    },
  });

  function emitDiagnostic(event, extra = {}) {
    try {
      onDiagnostic({ event, ...extra });
    } catch { /* Diagnostics never disrupt command lifecycle. */ }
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
      return { status: 503, body: { status: "unavailable", code: "gemini_command_stt_disabled" } };
    }
    const wake=Boolean(isPlainObject(body)&&exactKeys(body,["mode","parked"])&&
      body.mode==="wake"&&body.parked===true);
    if (!isPlainObject(body) || (!exactKeys(body, []) && !wake)) {
      return { status: 400, body: { status: "failed", code: "invalid_session_request" } };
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
      wake,
    });
    ticketHistory.push(current);

    return {
      status: 200,
      body: {
        status: "ok",
        ticket,
        expiresAt,
        socketPath: TESLAMON_GEMINI_COMMAND_STT_SOCKET,
        subprotocol: TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL,
        model: TESLAMON_GEMINI_COMMAND_STT_MODEL,
        limits: wake?wakeLimits:publicLimits,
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
      wake: false,
      state: "authenticating", // authenticating | connecting | streaming | finalizing | closed
      startedAt: now(),
      accessExpiresAt: 0,
      inputBytes: 0,
      audioBytesSinceTurnComplete: 0,
      turnCompleteSeen: false,
      needsTurnSeparator: false,
      committedText: "",
      interimText: "",
      lastPreviewSent: "",
      interimCount: 0,
      finalChunkCount: 0,
      finalized: false,
      autoEndGraceUntil: 0,
      autoEndTrailingFrames: 0,
      closed: false,
      timers: {
        auth: null,
        setup: null,
        session: null,
        command: null,
        finalization: null,
        drain: null,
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

        if (errorCode && !session.finalized) {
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

        // Metadata only: never log audio, transcripts, tokens, tickets, or identities.
        emitDiagnostic("session_closed", {
          reason,
          errorCode,
          ms: Math.max(0, now() - session.startedAt),
          inputBytes: session.inputBytes,
          interimCount: session.interimCount,
          finalChunkCount: session.finalChunkCount,
          hasTranscript: normalizeCommandTranscript(session.committedText, limits.maxTranscriptChars).length > 0,
        });
      },
    };

    const clearTimer = (name) => {
      if (session.timers[name] !== null) {
        clearTimeout(session.timers[name]);
        session.timers[name] = null;
      }
    };

    const emitPreviewIfChanged = () => {
      if (session.closed || session.finalized || session.wake) return;
      const preview = combinePreviewText(session.committedText, session.interimText, limits.maxTranscriptChars);
      if (preview && preview !== session.lastPreviewSent) {
        session.lastPreviewSent = preview;
        sendJson(clientWs, { type: "interim", text: preview }, limits.maxBufferedBytes);
      }
    };

    const emitFinalAndClose = () => {
      if (session.closed || session.finalized) return;
      session.finalized = true;
      clearTimer("finalization");
      clearTimer("drain");
      // Strictly finalized inputTranscription only; speculative interim text never enters the pipeline.
      const finalText = normalizeCommandTranscript(session.committedText, limits.maxTranscriptChars);
      // Armed wake returns only the recognized phrase, never nearby conversation.
      const wakeMatch=/^hey\s+(gemini|mycroft)(?=$|[\s,.!?])/i.exec(finalText);
      const text=session.wake?(wakeMatch ? "hey "+wakeMatch[1].toLowerCase() : ""):finalText;
      sendJson(clientWs, { type: "final", text }, limits.maxBufferedBytes);
      session.terminate(1000, "command_complete");
    };

    const endAudioStream = (limitCode = null) => {
      if (session.closed || session.state !== "streaming") return;
      clearTimer("command");
      session.state = "finalizing";
      if (limitCode) {
        session.autoEndGraceUntil = now() + limits.autoEndGraceMs;
        session.autoEndTrailingFrames = 0;
      }
      if (!session.upstreamWs || session.upstreamWs.readyState !== WebSocket.OPEN) {
        session.terminate(1011, "upstream_unavailable", "upstream_unavailable");
        return;
      }
      try {
        session.upstreamWs.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      } catch {
        session.terminate(1011, "upstream_send_failed", "upstream_send_failed");
        return;
      }
      sendJson(
        clientWs,
        limitCode ? { type: "finalizing", code: limitCode } : { type: "finalizing" },
        limits.maxBufferedBytes,
      );

      // If Gemini already completed the turn and no new audio arrived since,
      // allow a brief drain for any trailing chunk, then finalize cleanly.
      if (session.turnCompleteSeen && session.audioBytesSinceTurnComplete === 0) {
        session.timers.drain = setTimeout(() => {
          emitFinalAndClose();
        }, limits.alreadyCompletedDrainMs);
        session.timers.drain.unref?.();
      }

      session.timers.finalization = setTimeout(() => {
        if (session.closed) return;
        session.terminate(1000, "finalization_timeout", "finalization_timeout");
      }, limits.finalizationTimeoutMs);
      session.timers.finalization.unref?.();
    };

    const connectUpstream = async () => {
      let apiKey;
      try {
        const loaded = await keyProvider();
        apiKey = typeof loaded === "string" ? loaded.trim() : String(loaded?.key || "").trim();
        if (!API_KEY_PATTERN.test(apiKey)) {
          throw Object.assign(new Error("api_key_invalid"), { code: "api_key_invalid" });
        }
      } catch (error) {
        const code = error?.code === "api_key_invalid" ? "api_key_invalid" : "api_key_unavailable";
        session.terminate(1011, code, code);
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
          upstream.send(JSON.stringify(buildGeminiCommandSttSetupMessage()));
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

        const events = extractGeminiCommandSttEvents(parsed, {
          maxTranscriptChars: limits.maxTranscriptChars, wake: session.wake,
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
            session.state = "streaming";
            sendJson(clientWs, {
              type: "ready",
              model: TESLAMON_GEMINI_COMMAND_STT_MODEL,
              limits: session.wake?wakeLimits:publicLimits,
            }, limits.maxBufferedBytes);
            session.timers.command = setTimeout(() => {
              endAudioStream("max_command_duration_reached");
            }, session.wake?wakeLimits.maxCommandAudioMs:limits.maxCommandAudioMs);
            session.timers.command.unref?.();
            continue;
          }
          if (event.kind === "go_away") {
            session.terminate(1001, "upstream_closing", "upstream_closing");
            return;
          }
          if (event.kind === "interim") {
            if (session.state !== "streaming" && session.state !== "finalizing") continue;
            session.interimCount += 1;
            session.interimText = event.text;
            emitPreviewIfChanged();
            continue;
          }
          if (event.kind === "final_chunk") {
            if (session.state !== "streaming" && session.state !== "finalizing") continue;
            session.finalChunkCount += 1;
            session.interimText = "";
            session.committedText = appendCommittedChunk(session.committedText, event.text, {
              separateTurn: session.needsTurnSeparator,
              maxChars: limits.maxTranscriptChars,
            });
            session.needsTurnSeparator = false;
            emitPreviewIfChanged();
            continue;
          }
          if (event.kind === "turn_complete") {
            if(session.wake&&session.state==="streaming"){
              const text=normalizeCommandTranscript(session.committedText,limits.maxTranscriptChars);
              if(/^hey\s+(gemini|mycroft)(?=$|[\s,.!?])/i.test(text)){
                emitFinalAndClose();return;
              }
              session.committedText=session.interimText="";
              session.needsTurnSeparator=false;
              session.turnCompleteSeen=true;
              session.audioBytesSinceTurnComplete=0;
              continue;
            }
            if (session.state === "streaming") {
              session.turnCompleteSeen = true;
              session.audioBytesSinceTurnComplete = 0;
              session.interimText = "";
              if (session.committedText) session.needsTurnSeparator = true;
              emitPreviewIfChanged();
              continue;
            }
            if (session.state === "finalizing") {
              emitFinalAndClose();
              return;
            }
          }
        }
      });

      upstream.on("unexpected-response", (_request,response) => {
        if(session.closed)return;
        const code=upstreamFailure(response?.statusCode,"","upstream_connect_failed");
        response?.resume?.();
        session.terminate(1011,code,code);
      });
      upstream.on("error", error => {
        if (session.closed)return;
        const code=upstreamFailure(null,error?.message,"upstream_error");
        session.terminate(1011,code,code);
      });

      upstream.on("close", (status,reason) => {
        if (session.closed)return;
        const code=upstreamFailure(status,reason,"upstream_closed");
        session.terminate(1011,code,code);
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
          !exactKeys(msg, ["ticket", "type"]) ||
          msg.type !== "auth" ||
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
        session.wake = claim.wake;
        session.state = "connecting";
        session.timers.session = setTimeout(() => {
          if (session.closed) return;
          session.terminate(1000, "max_session_duration_reached", "max_session_duration_reached");
        }, session.wake?wakeLimits.maxSessionDurationMs:limits.maxSessionDurationMs);
        session.timers.session.unref?.();

        emitDiagnostic("session_started", { model: TESLAMON_GEMINI_COMMAND_STT_MODEL });
        void connectUpstream();
        return;
      }

      if (now() >= session.accessExpiresAt) {
        session.terminate(1008, "access_expired", "access_expired");
        return;
      }

      if (isBinary) {
        if (session.state !== "streaming") {
          if (
            session.state === "finalizing" &&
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
        if (session.inputBytes + buf.byteLength > (session.wake?wakeLimits.maxCommandAudioBytes:limits.maxCommandAudioBytes)) {
          endAudioStream("max_command_audio_reached");
          return;
        }
        if (!session.upstreamWs || session.upstreamWs.readyState !== WebSocket.OPEN) {
          session.terminate(1011, "upstream_unavailable", "upstream_unavailable");
          return;
        }
        session.inputBytes += buf.byteLength;
        session.audioBytesSinceTurnComplete += buf.byteLength;
        try {
          session.upstreamWs.send(JSON.stringify({
            realtimeInput: {
              audio: {
                mimeType: `audio/pcm;rate=${TESLAMON_GEMINI_COMMAND_STT_INPUT_RATE}`,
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

      if (msg.type === "cancel") {
        session.terminate(1000, "cancelled");
        return;
      }

      if (msg.type === "audio_stream_end") {
        if (session.state === "finalizing" && now() <= session.autoEndGraceUntil) {
          session.autoEndGraceUntil = 0;
          return;
        }
        if (session.state !== "streaming") {
          session.terminate(1008, "invalid_command_state", "invalid_command_state");
          return;
        }
        endAudioStream(null);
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
    if (req.url !== TESLAMON_GEMINI_COMMAND_STT_SOCKET) return;
    const reject = (code) => {
      if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${code} ${REJECT_TEXT[code]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      }
    };
    if (!isEnabled) return reject(503);
    if (
      !sameOriginHeaders(req.headers) ||
      String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
      req.headers["sec-websocket-protocol"] !== TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL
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
