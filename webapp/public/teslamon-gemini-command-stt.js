// Opt-in bounded Gemini 3.5 Live Transcribe command STT client for TeslaMon.
// Reuses TeslaMon's microphone constraints and 16 kHz mono PCM16LE worklet/resampler.
// Runs strictly per bounded command after explicit hold/retry or wake activation:
// never uploads wake monitoring or idle audio, never stores audio/transcripts
// persistently, and never holds an API key in the browser.
import { requestTeslaMicrophone } from './teslamon-capture.js?v=20261204-command-preview';
import { createPcm16Resampler } from './teslamon-gemini-live.js?v=20261210-aura-private-tool-feedback';

export const GEMINI_COMMAND_STT_MODEL_ID = 'gemini-3.5-transcribe-live';
export const GEMINI_COMMAND_STT_LABEL = 'Gemini transcription · sends spoken commands to Google';
export const GEMINI_COMMAND_STT_SESSION_ENDPOINT = '/api/teslamon/gemini-command-stt/session';
export const GEMINI_COMMAND_STT_SUBPROTOCOL = 'teslamon-gemini-command-stt.v1';
export const GEMINI_COMMAND_STT_INPUT_RATE = 16000;

const DEFAULT_WORKLET_URL = '/teslamon-gemini-live-worklet.js?v=20261207-gemini-live1';
const DEFAULT_MAX_DURATION_MS = 20_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_FINALIZATION_TIMEOUT_MS = 10_000;
const DEFAULT_WORKLET_FLUSH_WAIT_MS = 35;
const DEFAULT_MAX_CLIENT_FRAME_BYTES = 16_384;
const DEFAULT_MAX_PRE_READY_BUFFER_BYTES = 160_000; // 5s @ 16 kHz mono PCM16LE

const ERROR_MESSAGES = Object.freeze({
  gemini_command_stt_disabled: 'Gemini transcription is not enabled on this server.',
  signed_access_required: 'Sign in with Cloudflare Access before using Gemini transcription.',
  session_busy: 'Another Gemini transcription is already running. Try again.',
  rate_limited: 'Too many Gemini transcription requests. Wait a moment or switch to local transcription.',
  access_expired: 'Your session expired. Reload the page to sign in again.',
  api_key_unavailable: 'Gemini API key is not configured on the server.',
  api_key_invalid: 'Gemini API key on the server is invalid.',
  upstream_setup_timeout: 'Gemini transcription did not start in time.',
  upstream_connect_failed: 'Could not connect to Gemini transcription.',
  upstream_error: 'Gemini transcription connection failed.',
  upstream_closed: 'Gemini transcription disconnected before finishing.',
  upstream_closing: 'Gemini transcription ended the connection early.',
  upstream_unavailable: 'Gemini transcription connection is no longer open.',
  finalization_timeout: 'Gemini transcription did not finish in time.',
  max_session_duration_reached: 'Gemini transcription timed out before finishing.',
  unsupported_tool_call: 'Gemini transcription returned an unexpected tool event and was stopped.',
  connect_timeout: 'Timed out connecting to Gemini transcription.',
  recording_timeout: 'Recording timed out before release. Hold to talk again.',
  mic_unavailable: 'Microphone capture is unavailable in this browser.',
  mic_denied: 'Microphone permission was denied.',
  mic_disconnected: 'Microphone disconnected during recording.',
  audio_unavailable: 'Web Audio capture is unavailable in this browser.',
});

export function formatGeminiCommandSttError(code, fallback = 'Gemini transcription failed.') {
  if (typeof code === 'string' && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  return fallback;
}

function makeError(code, { message, name, recoverable = true } = {}) {
  const error = new Error(message || formatGeminiCommandSttError(code));
  if (name) error.name = name;
  error.code = code || 'upstream_error';
  error.recoverable = Boolean(recoverable);
  error.provider = 'gemini';
  return error;
}

function stopMediaStream(stream) {
  let tracks = [];
  try { tracks = stream?.getTracks?.() ?? []; } catch { return; }
  for (const track of tracks) {
    try { track.stop(); } catch {}
  }
}

export function createTeslaMonGeminiCommandSttCapture({
  getUserMedia = globalThis.navigator?.mediaDevices?.getUserMedia?.bind(globalThis.navigator.mediaDevices),
  fetchImpl = globalThis.fetch?.bind(globalThis),
  WebSocketImpl = globalThis.WebSocket,
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext,
  AudioWorkletNodeImpl = globalThis.AudioWorkletNode,
  workletUrl = DEFAULT_WORKLET_URL,
  locationObj = globalThis.location,
  timers = globalThis,
  maxDurationMs = DEFAULT_MAX_DURATION_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  finalizationTimeoutMs = DEFAULT_FINALIZATION_TIMEOUT_MS,
  workletFlushWaitMs = DEFAULT_WORKLET_FLUSH_WAIT_MS,
  maxPreReadyBufferBytes = DEFAULT_MAX_PRE_READY_BUFFER_BYTES,
  onState = () => {},
  onRecording = () => {},
  onReady = () => {},
  wakeListening = false,
  onInterim = () => {},
  onTranscript = () => {},
  onError = () => {},
} = {}) {
  let active = null;
  let generation = 0;
  let disposed = false;

  function safeCallback(callback, value) {
    try { callback(value); } catch {}
  }

  function clearTimer(session, key) {
    if (session.timers[key] !== null) {
      try { timers.clearTimeout(session.timers[key]); } catch {}
      session.timers[key] = null;
    }
  }

  function clearAllTimers(session) {
    for (const key of Object.keys(session.timers)) {
      clearTimer(session, key);
    }
  }

  function removeTrackListeners(session) {
    for (const [track, handler] of session.trackListeners) {
      try { track.removeEventListener?.('ended', handler); } catch {}
    }
    session.trackListeners = [];
  }

  function stopMicTracks(session) {
    removeTrackListeners(session);
    const stream = session.stream;
    session.stream = null;
    stopMediaStream(stream);
  }

  function teardownAudioGraph(session) {
    session.resamplerFlush = null;
    session.workletFlush = false;
    try {
      if (session.node?.port) {
        session.node.port.onmessage = null;
        if (!session.workletStopSent) {
          session.workletStopSent = true;
          session.node.port.postMessage('stop');
        }
      }
    } catch {}
    try { if (session.node) session.node.onaudioprocess = null; } catch {}
    try { session.source?.disconnect?.(); } catch {}
    try { session.node?.disconnect?.(); } catch {}
    try { session.sink?.disconnect?.(); } catch {}
    session.source = null;
    session.node = null;
    session.sink = null;
    const ctx = session.ctx;
    session.ctx = null;
    if (ctx && typeof ctx.close === 'function') {
      try { void Promise.resolve(ctx.close()).catch(() => {}); } catch {}
    }
  }

  function closeSocket(session, { sendCancel = false } = {}) {
    try { session.fetchController?.abort?.(); } catch {}
    session.wsReady = false;
    const socket = session.ws;
    session.ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (sendCancel && socket.readyState === 1) {
        try { socket.send(JSON.stringify({ type: 'cancel' })); } catch {}
      }
      try { socket.close(1000, sendCancel ? 'cancelled' : 'closed'); } catch {}
    }
  }

  function emitState(session, state, detail) {
    if (active !== session) return;
    safeCallback(onState, { state, ...(detail ? { detail } : {}) });
  }

  function finish(session, outcome, { detail, transcript } = {}) {
    if (active !== session || session.finished) return;
    session.finished = true;
    session.phase = 'done';
    active = null;
    clearAllTimers(session);
    stopMicTracks(session);
    teardownAudioGraph(session);
    session.pendingChunks.length = 0;
    session.pendingBytes = 0;
    closeSocket(session, { sendCancel: outcome === 'cancelled' || outcome === 'empty' });

    safeCallback(onState, { state: outcome, ...(detail ? { detail } : {}) });

    if (outcome === 'complete' && !disposed && generation === session.id && !session.transcriptDelivered) {
      session.transcriptDelivered = true;
      safeCallback(onTranscript, transcript);
      return;
    }
    if (outcome === 'error' && detail) {
      safeCallback(onError, detail);
    }
  }

  function sendChunkOrBuffer(session, rawChunk) {
    if (active !== session || session.finished || session.audioEndSent) return;
    const bytes = rawChunk instanceof Uint8Array
      ? rawChunk
      : rawChunk instanceof ArrayBuffer
        ? new Uint8Array(rawChunk)
        : ArrayBuffer.isView(rawChunk)
          ? new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
          : null;
    if (!bytes || bytes.byteLength < 2 || bytes.byteLength % 2 !== 0) return;

    const maxBytes = session.maxClientFrameBytes || DEFAULT_MAX_CLIENT_FRAME_BYTES;
    for (let offset = 0; offset < bytes.byteLength; offset += maxBytes) {
      let end = Math.min(offset + maxBytes, bytes.byteLength);
      if ((end - offset) % 2 !== 0) end -= 1;
      if (end - offset < 2) break;
      const slice = bytes.slice(offset, end);
      session.totalAudioBytes += slice.byteLength;
      if (session.ws && session.wsReady && session.ws.readyState === 1) {
        try {
          session.ws.send(slice);
        } catch {
          finish(session, 'error', { detail: makeError('upstream_closed') });
          return;
        }
      } else {
        // Bounded pre-ready buffer prevents clipping the first syllables while
        // the per-command WebSocket completes setup. Never captures before start().
        while (session.pendingBytes + slice.byteLength > maxPreReadyBufferBytes && session.pendingChunks.length) {
          const dropped = session.pendingChunks.shift();
          session.pendingBytes -= dropped.byteLength;
        }
        if (slice.byteLength <= maxPreReadyBufferBytes) {
          session.pendingChunks.push(slice);
          session.pendingBytes += slice.byteLength;
        }
      }
    }
  }

  function sendAudioStreamEnd(session) {
    if (active !== session || session.finished || session.audioEndSent) return;
    if (!session.ws || !session.wsReady || session.ws.readyState !== 1) return;
    session.audioEndSent = true;
    try {
      session.ws.send(JSON.stringify({ type: 'audio_stream_end' }));
    } catch {
      finish(session, 'error', { detail: makeError('upstream_closed') });
      return;
    }
    clearTimer(session, 'finalization');
    session.timers.finalization = timers.setTimeout(() => {
      if (active === session && !session.finished) {
        finish(session, 'error', { detail: makeError('finalization_timeout') });
      }
    }, session.finalizationTimeoutMs);
  }

  function completeFlush(session) {
    if (active !== session || session.finished || !session.flushPending) return;
    session.flushPending = false;
    clearTimer(session, 'flush');
    teardownAudioGraph(session);
    if (session.totalAudioBytes === 0) {
      finish(session, 'empty');
      return;
    }
    if (session.wsReady) {
      sendAudioStreamEnd(session);
    }
  }

  function beginFinalize(session) {
    if (active !== session || session.finished || session.released) return;
    session.released = true;
    session.phase = 'stopping';
    clearTimer(session, 'duration');
    emitState(session, 'stopping');
    if (active !== session || session.finished) return;

    // Stop microphone tracks synchronously so browser mic indicators turn off immediately.
    stopMicTracks(session);

    if (typeof session.resamplerFlush === 'function') {
      try { session.resamplerFlush(); } catch {}
      teardownAudioGraph(session);
      if (session.totalAudioBytes === 0) {
        finish(session, 'empty');
        return;
      }
      if (session.wsReady) sendAudioStreamEnd(session);
      return;
    }

    if (session.workletFlush && session.node?.port) {
      session.flushPending = true;
      session.workletStopSent = true;
      try { session.node.port.postMessage('stop'); } catch {}
      session.timers.flush = timers.setTimeout(() => {
        completeFlush(session);
      }, workletFlushWaitMs);
      return;
    }

    teardownAudioGraph(session);
    if (session.totalAudioBytes === 0) {
      finish(session, 'empty');
      return;
    }
    if (session.wsReady) sendAudioStreamEnd(session);
  }

  async function openSocket(session) {
    let response;
    let payload;
    try {
      response = await fetchImpl(GEMINI_COMMAND_STT_SESSION_ENDPOINT, {
        method: 'POST',
        credentials: 'same-origin',
        mode: 'same-origin',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: wakeListening?JSON.stringify({mode:'wake',parked:true}):'{}',
        signal: session.fetchController.signal,
      });
      payload = await response.json().catch(() => ({}));
    } catch {
      if (active === session && !session.finished) {
        finish(session, 'error', { detail: makeError('upstream_connect_failed') });
      }
      return;
    }

    if (active !== session || session.finished) return;
    if (
      !response?.ok ||
      payload?.status !== 'ok' ||
      typeof payload?.ticket !== 'string' ||
      typeof payload?.socketPath !== 'string'
    ) {
      const code = payload?.code || (
        response?.status === 401 || response?.status === 403
          ? 'signed_access_required'
          : response?.status === 429
            ? 'rate_limited'
            : response?.status === 409
              ? 'session_busy'
              : 'upstream_connect_failed'
      );
      finish(session, 'error', { detail: makeError(code) });
      return;
    }

    if (payload.limits && typeof payload.limits === 'object') {
      if (Number.isSafeInteger(payload.limits.maxClientFrameBytes) && payload.limits.maxClientFrameBytes >= 2) {
        session.maxClientFrameBytes = payload.limits.maxClientFrameBytes;
      }
      if (Number.isSafeInteger(payload.limits.finalizationTimeoutMs) && payload.limits.finalizationTimeoutMs >= 100) {
        session.finalizationTimeoutMs = payload.limits.finalizationTimeoutMs + 2000;
      }
    }

    const proto = locationObj?.protocol === 'http:' ? 'ws:' : 'wss:';
    const host = locationObj?.host || 'stream.ameshalex.com';
    const wsUrl = `${proto}//${host}${payload.socketPath}`;

    let socket;
    try {
      socket = new WebSocketImpl(wsUrl, payload.subprotocol || GEMINI_COMMAND_STT_SUBPROTOCOL);
      socket.binaryType = 'arraybuffer';
    } catch {
      finish(session, 'error', { detail: makeError('upstream_connect_failed') });
      return;
    }

    if (active !== session || session.finished) {
      try { socket.close(1000, 'cancelled'); } catch {}
      return;
    }

    session.ws = socket;
    session.timers.connect = timers.setTimeout(() => {
      if (active === session && !session.finished && !session.wsReady) {
        finish(session, 'error', { detail: makeError('connect_timeout') });
      }
    }, connectTimeoutMs);

    socket.onopen = () => {
      if (active !== session || session.ws !== socket || session.finished) return;
      try {
        socket.send(JSON.stringify({ type: 'auth', ticket: payload.ticket }));
      } catch {
        finish(session, 'error', { detail: makeError('upstream_connect_failed') });
      }
    };

    socket.onmessage = (event) => {
      if (active !== session || session.ws !== socket || session.finished) return;
      if (typeof event?.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ready') {
        clearTimer(session, 'connect');
        session.wsReady = true;
        safeCallback(onReady);
        if (active!==session||session.finished)return;
        if (msg.limits && typeof msg.limits === 'object') {
          if (Number.isSafeInteger(msg.limits.maxClientFrameBytes) && msg.limits.maxClientFrameBytes >= 2) {
            session.maxClientFrameBytes = msg.limits.maxClientFrameBytes;
          }
        }
        const queued = session.pendingChunks.splice(0, session.pendingChunks.length);
        session.pendingBytes = 0;
        for (const chunk of queued) {
          if (active !== session || session.finished) return;
          try {
            socket.send(chunk);
          } catch {
            finish(session, 'error', { detail: makeError('upstream_closed') });
            return;
          }
        }
        if (session.released && !session.flushPending && !session.audioEndSent) {
          if (session.totalAudioBytes === 0) {
            finish(session, 'empty');
            return;
          }
          sendAudioStreamEnd(session);
        }
        return;
      }

      if (msg.type === 'interim') {
        if (typeof msg.text === 'string' && msg.text.trim()) {
          safeCallback(onInterim, msg.text);
        }
        return;
      }

      if (msg.type === 'finalizing') {
        // Server reached its own audio/time bound: stop mic immediately and wait for final.
        session.released = true;
        session.audioEndSent = true;
        session.phase = 'stopping';
        clearTimer(session, 'duration');
        stopMicTracks(session);
        teardownAudioGraph(session);
        emitState(session, 'stopping');
        clearTimer(session, 'finalization');
        session.timers.finalization = timers.setTimeout(() => {
          if (active === session && !session.finished) {
            finish(session, 'error', { detail: makeError('finalization_timeout') });
          }
        }, session.finalizationTimeoutMs);
        return;
      }

      if (msg.type === 'final') {
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        finish(session, 'complete', {
          transcript: {
            text,
            provider: 'gemini',
            model: GEMINI_COMMAND_STT_MODEL_ID,
          },
        });
        return;
      }

      if (msg.type === 'error') {
        finish(session, 'error', { detail: makeError(msg.code || 'upstream_error') });
      }
    };

    socket.onerror = () => {
      if (active !== session || session.ws !== socket || session.finished) return;
      finish(session, 'error', { detail: makeError('upstream_error') });
    };

    socket.onclose = () => {
      if (active !== session || session.ws !== socket || session.finished) return;
      finish(session, 'error', { detail: makeError('upstream_closed') });
    };
  }

  async function startAudioPipeline(session) {
    const ctx = new AudioContextImpl();
    session.ctx = ctx;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await Promise.resolve(ctx.resume()).catch(() => {});
    }
    if (active !== session || session.finished || session.released) return false;

    const source = ctx.createMediaStreamSource(session.stream);
    session.source = source;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    session.sink = sink;

    let node = null;
    let workletOk = false;
    if (typeof AudioWorkletNodeImpl === 'function' && ctx.audioWorklet?.addModule) {
      try {
        await ctx.audioWorklet.addModule(workletUrl);
        if (active !== session || session.finished || session.released) return false;
        node = new AudioWorkletNodeImpl(ctx, 'teslamon-gemini-pcm16-processor');
        session.node = node;
        session.workletFlush = true;
        node.port.onmessage = (event) => {
          if (active !== session || session.finished) return;
          if (event?.data instanceof ArrayBuffer || ArrayBuffer.isView(event?.data)) {
            sendChunkOrBuffer(session, event.data);
            if (session.flushPending) completeFlush(session);
          }
        };
        workletOk = true;
      } catch {
        if (active !== session || session.finished || session.released) return false;
        workletOk = false;
      }
    }

    if (!workletOk) {
      if (typeof ctx.createScriptProcessor !== 'function') {
        throw makeError('audio_unavailable', { recoverable: false });
      }
      const resampler = createPcm16Resampler({
        inputSampleRate: ctx.sampleRate || 48000,
        outputSampleRate: GEMINI_COMMAND_STT_INPUT_RATE,
      });
      node = ctx.createScriptProcessor(4096, 1, 1);
      session.node = node;
      node.onaudioprocess = (event) => {
        if (active !== session || session.finished || session.released) return;
        const channel = event?.inputBuffer?.getChannelData?.(0);
        if (!channel) return;
        for (const chunk of resampler.push(channel)) sendChunkOrBuffer(session, chunk);
      };
      session.resamplerFlush = () => {
        const remainder = resampler.flush();
        if (remainder) sendChunkOrBuffer(session, remainder);
      };
    }

    if (active !== session || session.finished || session.released) return false;
    source.connect(node);
    node.connect(sink);
    return true;
  }

  async function start({ submitAtDurationLimit = true } = {}) {
    if (disposed || active) return false;
    if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > (wakeListening?60_000:DEFAULT_MAX_DURATION_MS)) {
      safeCallback(onError, makeError('audio_unavailable', { recoverable: false }));
      return false;
    }
    if (typeof getUserMedia !== 'function') {
      safeCallback(onError, makeError('mic_unavailable', { recoverable: false }));
      return false;
    }
    if (typeof AudioContextImpl !== 'function') {
      safeCallback(onError, makeError('audio_unavailable', { recoverable: false }));
      return false;
    }
    if (typeof fetchImpl !== 'function' || typeof WebSocketImpl !== 'function') {
      safeCallback(onError, makeError('upstream_connect_failed', { recoverable: true }));
      return false;
    }

    const session = {
      id: ++generation,
      phase: 'requesting',
      stream: null,
      trackListeners: [],
      ctx: null,
      source: null,
      node: null,
      sink: null,
      workletFlush: false,
      workletStopSent: false,
      flushPending: false,
      resamplerFlush: null,
      ws: null,
      wsReady: false,
      fetchController: new AbortController(),
      pendingChunks: [],
      pendingBytes: 0,
      totalAudioBytes: 0,
      maxClientFrameBytes: DEFAULT_MAX_CLIENT_FRAME_BYTES,
      finalizationTimeoutMs,
      submitAtDurationLimit: Boolean(submitAtDurationLimit),
      released: false,
      audioEndSent: false,
      transcriptDelivered: false,
      finished: false,
      timers: {
        duration: null,
        connect: null,
        finalization: null,
        flush: null,
      },
    };
    active = session;
    emitState(session, 'requesting');
    if (active !== session || session.finished) return false;

    let stream;
    try {
      stream = await requestTeslaMicrophone(getUserMedia);
    } catch (error) {
      if (active === session && !session.finished) {
        const denied = error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError' || error?.name === 'SecurityError';
        finish(session, 'error', {
          detail: makeError(denied ? 'mic_denied' : 'mic_unavailable', {
            name: error?.name,
            recoverable: false,
          }),
        });
      }
      return false;
    }

    if (active !== session || session.finished || disposed) {
      stopMediaStream(stream);
      return false;
    }

    const audioTracks = typeof stream?.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
    if (audioTracks.length && audioTracks.every((track) => track.readyState === 'ended')) {
      stopMediaStream(stream);
      finish(session, 'error', { detail: makeError('mic_disconnected', { recoverable: false }) });
      return false;
    }

    session.stream = stream;
    for (const track of audioTracks) {
      const handler = () => {
        if (active === session && !session.finished && !session.released) {
          finish(session, 'error', { detail: makeError('mic_disconnected', { recoverable: false }) });
        }
      };
      track.addEventListener?.('ended', handler);
      session.trackListeners.push([track, handler]);
    }

    // Start bounded per-command Gemini socket right after mic grant while audio
    // graph initializes so connection latency overlaps with capture setup.
    void openSocket(session);

    try {
      const ready = await startAudioPipeline(session);
      if (!ready) {
        if (active === session && !session.finished) {
          finish(session, session.released ? 'empty' : 'cancelled');
        }
        return false;
      }
    } catch (error) {
      if (active === session && !session.finished) {
        finish(session, 'error', {
          detail: error?.code ? error : makeError('audio_unavailable', { recoverable: false }),
        });
      }
      return false;
    }

    if (active !== session || session.finished || session.released) {
      if (active === session && !session.finished) {
        finish(session, session.released ? 'empty' : 'cancelled');
      }
      return false;
    }

    session.phase = 'recording';
    emitState(session, 'recording');
    if (active !== session || session.finished) return false;
    safeCallback(onRecording, stream);
    if (active !== session || session.finished) return false;

    session.timers.duration = timers.setTimeout(() => {
      if (active !== session || session.finished || session.released) return;
      if (session.submitAtDurationLimit) {
        beginFinalize(session);
      } else {
        finish(session, 'error', {
          detail: makeError('recording_timeout', { recoverable: true }),
        });
      }
    }, maxDurationMs);

    return true;
  }

  function release() {
    const session = active;
    if (!session || session.finished || session.released) return;
    if (!session.stream) {
      finish(session, 'cancelled');
      return;
    }
    beginFinalize(session);
  }

  function cancel() {
    generation++;
    const session = active;
    if (!session || session.finished) return;
    finish(session, 'cancelled');
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancel();
  }

  return Object.freeze({
    start,
    release,
    cancel,
    pointerCancel: () => cancel(),
    lostPointerCapture: () => cancel(),
    pageHide: () => cancel(),
    targetChanged: () => cancel(),
    dispose,
    get state() {
      return active ? active.phase : 'idle';
    },
  });
}
