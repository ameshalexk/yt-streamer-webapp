// Parked-only Gemini 3.8 Live voice client (push-to-talk and local-wake hands-free) for TeslaMon.
// Reuses TeslaMon's microphone constraints, streams 16 kHz mono PCM16LE only
// during active turns, plays 24 kHz mono PCM16LE replies, and stores nothing
// persistently (no audio logs, no localStorage history, no API keys in browser).
import { requestTeslaMicrophone } from './teslamon-capture.js?v=20261204-command-preview';

export const GEMINI_LIVE_INPUT_RATE = 16000;
export const GEMINI_LIVE_OUTPUT_RATE = 24000;
export const GEMINI_LIVE_SESSION_ENDPOINT = '/api/teslamon/gemini-live/session';
export const GEMINI_LIVE_WAKE_COOLDOWN_MS = 800;
export const GEMINI_LIVE_HANDSFREE_FOLLOWUP_DELAY_MS = 250;
const DEFAULT_WORKLET_URL = '/teslamon-gemini-live-worklet.js?v=20261207-gemini-live1';
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_TURN_AUDIO_MS = 20_000;
const DEFAULT_MAX_SESSION_DURATION_MS = 180_000;
const DEFAULT_MAX_TURNS_PER_SESSION = 10;
const DEFAULT_MAX_CLIENT_FRAME_BYTES = 16_384;
const MAX_TRANSCRIPT_CHARS = 500;
const MAX_GROUNDING_SOURCES = 5;
const MAX_SEARCH_QUERIES = 3;
const MAX_SOURCE_TITLE_CHARS = 120;
const MAX_SOURCE_URL_CHARS = 512;

const ERROR_MESSAGES = Object.freeze({
  gemini_live_disabled: 'Gemini Live is not enabled on this server.',
  parked_acknowledgment_required: 'Confirm you are parked before using Gemini Live.',
  invalid_session_options: 'Invalid Gemini Live session options.',
  google_search_disabled: 'Google Search grounding is disabled on this server.',
  signed_access_required: 'Sign in with Cloudflare Access before using Gemini Live.',
  session_busy: 'Another Gemini Live session is already active.',
  rate_limited: 'Too many Gemini Live requests. Wait a moment and try again.',
  access_expired: 'Your session expired. Reload the page to sign in again.',
  api_key_unavailable: 'Gemini Live API key is not configured on the Mac server.',
  api_key_invalid: 'Gemini Live API key on the Mac server is invalid.',
  upstream_setup_timeout: 'Gemini Live did not finish starting in time.',
  upstream_setup_failed: 'Could not initialize Gemini Live session.',
  upstream_connect_failed: 'Could not connect to Gemini Live.',
  upstream_error: 'Gemini Live connection failed.',
  upstream_closed: 'Gemini Live disconnected.',
  upstream_closing: 'Gemini Live ended the session.',
  upstream_unavailable: 'Gemini Live connection is no longer open.',
  response_timeout: 'Gemini Live did not respond in time.',
  unsupported_tool_call: 'Gemini Live attempted an unsupported action and was stopped.',
  idle_timeout: 'Session closed after inactivity.',
  inactivity_timeout: 'Hands-free session closed after inactivity.',
  max_session_duration_reached: 'Session reached the time limit and closed.',
  max_turns_reached: 'Session reached the turn limit and closed.',
  max_search_turns_reached: 'Session reached the Google Search turn limit and closed.',
  max_input_audio_reached: 'Session reached the audio limit and closed.',
  max_output_audio_reached: 'Session reached the reply audio limit and closed.',
  max_turn_duration_reached: 'Reached the 20-second turn limit; waiting for reply…',
  max_turn_audio_reached: 'Reached the turn audio limit; waiting for reply…',
  connect_timeout: 'Timed out connecting to Gemini Live.',
  mic_unavailable: 'Microphone capture is unavailable in this browser.',
  mic_denied: 'Microphone permission was denied.',
  mic_disconnected: 'Microphone disconnected. Session stopped.',
  audio_unavailable: 'Web Audio playback is unavailable in this browser.',
});

export function formatGeminiLiveMessage(code, fallback = 'Gemini Live request failed.') {
  if (typeof code === 'string' && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  return fallback;
}

function isPrivateOrLocalHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host || !host.includes('.')) return true;
  if (host.startsWith('[') || host.includes(':')) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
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

export function sanitizeGeminiGroundingUrl(rawUrl, maxChars = MAX_SOURCE_URL_CHARS) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxChars) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (isPrivateOrLocalHostname(parsed.hostname)) return null;
  return parsed.href.length <= maxChars ? parsed.href : null;
}

function sanitizeGroundingText(text, maxChars = MAX_SOURCE_TITLE_CHARS) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxChars);
}

export function sanitizeGeminiGrounding(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const sources = [];
  const seenUrls = new Set();
  if (Array.isArray(payload.sources)) {
    for (const item of payload.sources.slice(0, 16)) {
      if (sources.length >= MAX_GROUNDING_SOURCES) break;
      if (!item || typeof item !== 'object') continue;
      const url = sanitizeGeminiGroundingUrl(item.url);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      let host = '';
      try { host = new URL(url).hostname; } catch {}
      const title = sanitizeGroundingText(item.title, MAX_SOURCE_TITLE_CHARS) || host;
      sources.push({ url, title, host });
    }
  }
  const queries = [];
  const seenQueries = new Set();
  if (Array.isArray(payload.queries)) {
    for (const rawQuery of payload.queries.slice(0, 12)) {
      if (queries.length >= MAX_SEARCH_QUERIES) break;
      const query = sanitizeGroundingText(rawQuery, MAX_SOURCE_TITLE_CHARS);
      if (!query) continue;
      const key = query.toLowerCase();
      if (seenQueries.has(key)) continue;
      seenQueries.add(key);
      queries.push(query);
    }
  }
  if (sources.length === 0 && queries.length === 0) return null;
  return { sources, queries };
}

export function float32ToPcm16Le(samples) {
  const count = samples?.length || 0;
  const out = new ArrayBuffer(count * 2);
  const view = new DataView(out);
  for (let i = 0; i < count; i++) {
    const s = Math.max(-1, Math.min(1, Number(samples[i]) || 0));
    const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    view.setInt16(i * 2, int16, true);
  }
  return new Uint8Array(out);
}

export function pcm16LeToFloat32(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(0);
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function createPcm16Resampler({
  inputSampleRate,
  outputSampleRate = GEMINI_LIVE_INPUT_RATE,
  chunkSamples = 1600,
} = {}) {
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    throw new RangeError('inputSampleRate must be positive');
  }
  const stride = inputSampleRate / outputSampleRate;
  let buffer = new ArrayBuffer(chunkSamples * 2);
  let view = new DataView(buffer);
  let position = 0;
  let sampleIndex = 0;
  let nextOutputAt = 0;
  let previous = 0;

  return {
    push(floatSamples) {
      const chunks = [];
      for (let i = 0; i < floatSamples.length; i++) {
        const current = floatSamples[i];
        const index = sampleIndex++;
        while (nextOutputAt <= index) {
          const alpha = Math.max(0, Math.min(1, nextOutputAt - (index - 1)));
          const interpolated = previous + (current - previous) * alpha;
          const clamped = Math.max(-1, Math.min(1, interpolated));
          const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
          view.setInt16(position * 2, int16, true);
          position += 1;
          nextOutputAt += stride;
          if (position === chunkSamples) {
            chunks.push(new Uint8Array(buffer));
            buffer = new ArrayBuffer(chunkSamples * 2);
            view = new DataView(buffer);
            position = 0;
          }
        }
        previous = current;
      }
      return chunks;
    },
    flush() {
      if (position <= 0) return null;
      const partial = new Uint8Array(buffer.slice(0, position * 2));
      position = 0;
      return partial;
    },
  };
}

export function createPcm24kPlayer({
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext,
  sampleRate = GEMINI_LIVE_OUTPUT_RATE,
  onPlaybackChange = () => {},
} = {}) {
  let ctx = null;
  let nextStartTime = 0;
  const activeSources = new Set();

  function notify() {
    try { onPlaybackChange(activeSources.size > 0); } catch {}
  }

  function ensureContext() {
    if (!ctx) {
      if (typeof AudioContextImpl !== 'function') {
        throw Object.assign(new Error('audio_unavailable'), { code: 'audio_unavailable' });
      }
      ctx = new AudioContextImpl();
    }
    return ctx;
  }

  function unlock() {
    try {
      const audioCtx = ensureContext();
      if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
        void Promise.resolve(audioCtx.resume()).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function enqueue(pcmBuffer) {
    const samples = pcm16LeToFloat32(pcmBuffer);
    if (!samples.length) return false;
    const audioCtx = ensureContext();
    if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
      void Promise.resolve(audioCtx.resume()).catch(() => {});
    }
    const audioBuffer = audioCtx.createBuffer(1, samples.length, sampleRate);
    if (typeof audioBuffer.copyToChannel === 'function') {
      audioBuffer.copyToChannel(samples, 0);
    } else {
      audioBuffer.getChannelData(0).set(samples);
    }
    const source = audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(audioCtx.destination);
    const nowTime = Number(audioCtx.currentTime) || 0;
    const startAt = Math.max(nowTime + 0.02, nextStartTime);
    nextStartTime = startAt + audioBuffer.duration;
    activeSources.add(source);
    source.onended = () => {
      activeSources.delete(source);
      if (activeSources.size === 0) nextStartTime = 0;
      notify();
    };
    source.start(startAt);
    notify();
    return true;
  }

  function stopPlayback() {
    nextStartTime = 0;
    const sources = Array.from(activeSources);
    activeSources.clear();
    for (const source of sources) {
      source.onended = null;
      try { source.stop(); } catch {}
      try { source.disconnect(); } catch {}
    }
    notify();
  }

  function dispose() {
    stopPlayback();
    const audioCtx = ctx;
    ctx = null;
    if (audioCtx && typeof audioCtx.close === 'function') {
      try { void Promise.resolve(audioCtx.close()).catch(() => {}); } catch {}
    }
  }

  return Object.freeze({
    unlock,
    enqueue,
    stopPlayback,
    dispose,
    get playing() { return activeSources.size > 0; },
  });
}

function stopMediaStream(stream) {
  let tracks = [];
  try { tracks = stream?.getTracks?.() ?? []; } catch { return; }
  for (const track of tracks) {
    try { track.stop(); } catch {}
  }
}

export function createTeslaMonGeminiLiveClient({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  WebSocketImpl = globalThis.WebSocket,
  getUserMedia = globalThis.navigator?.mediaDevices?.getUserMedia?.bind(globalThis.navigator.mediaDevices),
  AudioContextImpl = globalThis.AudioContext || globalThis.webkitAudioContext,
  AudioWorkletNodeImpl = globalThis.AudioWorkletNode,
  workletUrl = DEFAULT_WORKLET_URL,
  locationObj = globalThis.location,
  timers = globalThis,
  now = () => Date.now(),
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  wakePostOutputCooldownMs = GEMINI_LIVE_WAKE_COOLDOWN_MS,
  canStart = () => true,
  playerFactory = createPcm24kPlayer,
  onState = () => {},
  onTranscript = () => {},
  onError = () => {},
} = {}) {
  let disposed = false;
  let parkedAcknowledged = false;
  let state = 'idle'; // idle | connecting | ready | listening | responding | error
  let detail = '';
  let ws = null;
  let wsReady = false;
  let connectPromise = null;
  let abortConnect = null;
  let connectTimer = null;
  let turnTimer = null;
  let limits = {
    maxTurnAudioMs: DEFAULT_MAX_TURN_AUDIO_MS,
    maxClientFrameBytes: DEFAULT_MAX_CLIENT_FRAME_BYTES,
  };
  let holding = false;
  let pressToken = 0;
  let sessionToken = 0;
  let awaitingTurnComplete = false;
  let capture = null; // { token, stream, ctx, source, node, sink, flush, stopped }
  let wasPlaying = false;
  let wakeInhibitedUntil = -Infinity;

  function extendWakeInhibit() {
    if (disposed || wakePostOutputCooldownMs <= 0) return;
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow)) return;
    wakeInhibitedUntil = Math.max(wakeInhibitedUntil, currentNow + wakePostOutputCooldownMs);
  }

  function isStartAllowed() {
    try { return Boolean(canStart()); } catch { return false; }
  }

  function isWakeInhibited() {
    if (disposed) return false;
    if (holding || player.playing) return true;
    if (state === 'connecting' || state === 'listening' || state === 'responding') return true;
    const currentNow = Number(now());
    return Number.isFinite(currentNow) && currentNow < wakeInhibitedUntil;
  }

  const player = playerFactory({
    AudioContextImpl,
    sampleRate: GEMINI_LIVE_OUTPUT_RATE,
    onPlaybackChange: (isPlaying) => {
      if (disposed) return;
      const changed = isPlaying !== wasPlaying;
      if (isPlaying) {
        wasPlaying = true;
      } else if (wasPlaying) {
        wasPlaying = false;
        extendWakeInhibit();
      }
      if (!isPlaying && state === 'responding' && !awaitingTurnComplete && wsReady) {
        setState('ready', 'Ready · hold to talk again or tap Stop.');
      } else if (changed) {
        setState(state, detail);
      }
    },
  });

  function setState(nextState, nextDetail = '') {
    state = nextState;
    detail = nextDetail;
    try {
      onState({
        state,
        detail,
        connected: wsReady,
        parkedAcknowledged,
        holding,
        playing: player.playing,
      });
    } catch {}
  }

  function reportError(code, customMessage) {
    const message = customMessage || formatGeminiLiveMessage(code);
    setState('error', message);
    try { onError({ code, message }); } catch {}
  }

  function clearTimer(ref) {
    if (ref !== null) {
      try { timers.clearTimeout(ref); } catch {}
    }
    return null;
  }

  function teardownCapture(activeCapture, { flush = false } = {}) {
    if (!activeCapture || activeCapture.stopped) return;
    activeCapture.stopped = true;
    if (flush && typeof activeCapture.flush === 'function') {
      try { activeCapture.flush(); } catch {}
    }
    try {
      if (activeCapture.node?.port) {
        activeCapture.node.port.onmessage = null;
        activeCapture.node.port.postMessage('stop');
      }
    } catch {}
    try { if (activeCapture.node) activeCapture.node.onaudioprocess = null; } catch {}
    try { activeCapture.source?.disconnect?.(); } catch {}
    try { activeCapture.node?.disconnect?.(); } catch {}
    try { activeCapture.sink?.disconnect?.(); } catch {}
    stopMediaStream(activeCapture.stream);
    if (activeCapture.ctx && typeof activeCapture.ctx.close === 'function') {
      try { void Promise.resolve(activeCapture.ctx.close()).catch(() => {}); } catch {}
    }
  }

  function stopMicCapture({ flush = false, token = null } = {}) {
    if (token !== null && capture?.token !== token) return;
    turnTimer = clearTimer(turnTimer);
    const activeCapture = capture;
    capture = null;
    teardownCapture(activeCapture, { flush });
  }

  function invalidatePress({ flush = false } = {}) {
    holding = false;
    pressToken++;
    stopMicCapture({ flush });
  }

  function sendPcmChunk(chunk) {
    if (!ws || ws.readyState !== 1 || state !== 'listening') return;
    const bytes = chunk instanceof Uint8Array
      ? chunk
      : chunk instanceof ArrayBuffer
        ? new Uint8Array(chunk)
        : null;
    if (!bytes || bytes.byteLength < 2 || bytes.byteLength % 2 !== 0) return;
    const maxBytes = limits.maxClientFrameBytes || DEFAULT_MAX_CLIENT_FRAME_BYTES;
    for (let offset = 0; offset < bytes.byteLength; offset += maxBytes) {
      let end = Math.min(offset + maxBytes, bytes.byteLength);
      if ((end - offset) % 2 !== 0) end -= 1;
      if (end - offset < 2) break;
      try {
        ws.send(bytes.subarray(offset, end));
      } catch {
        return;
      }
    }
  }

  async function startMicPipeline(owner) {
    const isCurrentOwner = () => !disposed && holding && owner.token === pressToken && capture === owner && !owner.stopped;
    if (typeof AudioContextImpl !== 'function') {
      throw Object.assign(new Error('audio_unavailable'), { code: 'audio_unavailable' });
    }
    const ctx = new AudioContextImpl();
    owner.ctx = ctx;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await Promise.resolve(ctx.resume()).catch(() => {});
    }
    if (!isCurrentOwner()) return false;

    const source = ctx.createMediaStreamSource(owner.stream);
    owner.source = source;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    owner.sink = sink;

    let node = null;
    let flush = null;
    if (typeof AudioWorkletNodeImpl === 'function' && ctx.audioWorklet?.addModule) {
      await ctx.audioWorklet.addModule(workletUrl);
      if (!isCurrentOwner()) return false;
      node = new AudioWorkletNodeImpl(ctx, 'teslamon-gemini-pcm16-processor');
      owner.node = node;
      node.port.onmessage = (event) => {
        if (capture === owner && owner.token === pressToken && !owner.stopped && event?.data instanceof ArrayBuffer) {
          sendPcmChunk(event.data);
        }
      };
      flush = () => {
        try { node.port.postMessage('flush'); } catch {}
      };
    } else if (typeof ctx.createScriptProcessor === 'function') {
      const resampler = createPcm16Resampler({
        inputSampleRate: ctx.sampleRate || 48000,
        outputSampleRate: GEMINI_LIVE_INPUT_RATE,
      });
      node = ctx.createScriptProcessor(4096, 1, 1);
      owner.node = node;
      node.onaudioprocess = (event) => {
        if (capture !== owner || owner.token !== pressToken || owner.stopped) return;
        const channel = event?.inputBuffer?.getChannelData?.(0);
        if (!channel) return;
        for (const chunk of resampler.push(channel)) sendPcmChunk(chunk);
      };
      flush = () => {
        const remainder = resampler.flush();
        if (remainder) sendPcmChunk(remainder);
      };
    } else {
      throw Object.assign(new Error('audio_unavailable'), { code: 'audio_unavailable' });
    }

    if (!isCurrentOwner()) return false;
    owner.flush = flush;
    source.connect(node);
    node.connect(sink);
    return true;
  }

  function closeSocket(sendStop = false) {
    connectTimer = clearTimer(connectTimer);
    connectPromise = null;
    const cancelConnect = abortConnect;
    abortConnect = null;
    wsReady = false;
    awaitingTurnComplete = false;
    const socket = ws;
    ws = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (sendStop && socket.readyState === 1) {
        try { socket.send(JSON.stringify({ type: 'stop' })); } catch {}
      }
      try { socket.close(1000, 'stopped'); } catch {}
    }
    if (cancelConnect) {
      try { cancelConnect(); } catch {}
    }
  }

  function handleServerMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      if (msg.limits && typeof msg.limits === 'object') {
        limits = { ...limits, ...msg.limits };
      }
      return;
    }
    if (msg.type === 'listening') {
      if (holding) setState('listening', 'Listening… release to send.');
      return;
    }
    if (msg.type === 'responding') {
      awaitingTurnComplete = true;
      setState('responding', 'Gemini Live is responding…');
      return;
    }
    if (msg.type === 'turn_limit') {
      invalidatePress({ flush: false });
      awaitingTurnComplete = true;
      setState('responding', formatGeminiLiveMessage(msg.code, 'Turn limit reached; waiting for reply…'));
      return;
    }
    if (msg.type === 'transcript') {
      const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
      const text = typeof msg.text === 'string' ? msg.text.slice(0, MAX_TRANSCRIPT_CHARS) : '';
      if (role && text) {
        if (role === 'assistant') extendWakeInhibit();
        try { onTranscript({ role, text }); } catch {}
      }
      return;
    }
    if (msg.type === 'interrupted') {
      player.stopPlayback();
      return;
    }
    if (msg.type === 'turn_complete') {
      awaitingTurnComplete = false;
      extendWakeInhibit();
      if (!player.playing && wsReady) {
        setState('ready', 'Ready · hold to talk again or tap Stop.');
      }
      return;
    }
    if (msg.type === 'session_limit') {
      invalidatePress({ flush: false });
      const msgText = formatGeminiLiveMessage(msg.code, 'Gemini Live session limit reached.');
      closeSocket(false);
      setState('idle', msgText);
      return;
    }
    if (msg.type === 'error') {
      invalidatePress({ flush: false });
      player.stopPlayback();
      closeSocket(false);
      reportError(msg.code || 'upstream_error');
    }
  }

  async function ensureSession() {
    if (ws && wsReady && ws.readyState === 1) return true;
    if (connectPromise) return connectPromise;
    if (typeof fetchImpl !== 'function' || typeof WebSocketImpl !== 'function') {
      reportError('upstream_connect_failed');
      return false;
    }

    const token = ++sessionToken;
    setState('connecting', 'Connecting to Gemini Live…');

    let pendingConnect;
    pendingConnect = (async () => {
      try {
        let response;
        let payload;
        try {
          response = await fetchImpl(GEMINI_LIVE_SESSION_ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ parkedAcknowledged: true }),
          });
          payload = await response.json().catch(() => ({}));
        } catch {
          if (token === sessionToken && !disposed) reportError('upstream_connect_failed');
          return false;
        }

        if (token !== sessionToken || disposed || !parkedAcknowledged) return false;
        if (!response?.ok || payload?.status !== 'ok' || typeof payload?.ticket !== 'string' || typeof payload?.socketPath !== 'string') {
          reportError(payload?.code || 'upstream_connect_failed');
          return false;
        }
        if (payload.limits && typeof payload.limits === 'object') {
          limits = { ...limits, ...payload.limits };
        }

        const proto = locationObj?.protocol === 'http:' ? 'ws:' : 'wss:';
        const host = locationObj?.host || 'stream.ameshalex.com';
        const wsUrl = `${proto}//${host}${payload.socketPath}`;

        return await new Promise((resolve) => {
          let settled = false;
          const cancelThisConnect = () => finish(false);
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            if (token === sessionToken) {
              connectTimer = clearTimer(connectTimer);
            }
            if (abortConnect === cancelThisConnect) {
              abortConnect = null;
            }
            if (connectPromise === pendingConnect) {
              connectPromise = null;
            }
            resolve(ok);
          };

          let socket;
          try {
            socket = new WebSocketImpl(wsUrl, payload.subprotocol || 'teslamon-gemini-live.v1');
            socket.binaryType = 'arraybuffer';
          } catch {
            if (token === sessionToken && !disposed) reportError('upstream_connect_failed');
            finish(false);
            return;
          }
          if (token !== sessionToken || disposed || !parkedAcknowledged) {
            try { socket.close(1000, 'stopped'); } catch {}
            finish(false);
            return;
          }
          ws = socket;
          abortConnect = cancelThisConnect;

          connectTimer = timers.setTimeout(() => {
            if (token !== sessionToken || ws !== socket) return;
            closeSocket(false);
            reportError('connect_timeout');
            finish(false);
          }, connectTimeoutMs);

          socket.onopen = () => {
            if (token !== sessionToken || ws !== socket) return;
            try {
              socket.send(JSON.stringify({
                type: 'auth',
                ticket: payload.ticket,
                parkedAcknowledged: true,
              }));
            } catch {
              closeSocket(false);
              reportError('upstream_connect_failed');
              finish(false);
            }
          };

          socket.onmessage = async (event) => {
            if (token !== sessionToken || ws !== socket) return;
            const data = event?.data;
            if (typeof data === 'string') {
              let parsed;
              try { parsed = JSON.parse(data); } catch { return; }
              if (!wsReady && parsed?.type === 'ready') {
                wsReady = true;
                handleServerMessage(parsed);
                if (state === 'connecting') {
                  setState('ready', 'Ready · hold to talk or tap Stop.');
                }
                finish(true);
                return;
              }
              if (!wsReady && parsed?.type === 'error') {
                handleServerMessage(parsed);
                finish(false);
                return;
              }
              handleServerMessage(parsed);
              return;
            }
            if (data instanceof ArrayBuffer) {
              try { player.enqueue(data); } catch {}
              return;
            }
            if (typeof Blob !== 'undefined' && data instanceof Blob) {
              try {
                const arrayBuffer = await data.arrayBuffer();
                if (token === sessionToken && ws === socket && !disposed) player.enqueue(arrayBuffer);
              } catch {}
            }
          };

          socket.onerror = () => {
            if (token !== sessionToken || ws !== socket) return;
            invalidatePress({ flush: false });
            closeSocket(false);
            reportError('upstream_error');
            finish(false);
          };

          socket.onclose = () => {
            if (token !== sessionToken || ws !== socket) return;
            const wasReady = wsReady;
            const wasSettled = settled;
            invalidatePress({ flush: false });
            closeSocket(false);
            if (!wasSettled) {
              reportError('upstream_closed');
              finish(false);
            } else if (wasReady && state !== 'error' && state !== 'idle') {
              setState('idle', 'Session ended.');
            }
          };
        });
      } finally {
        if (connectPromise === pendingConnect) {
          connectPromise = null;
        }
      }
    })();

    connectPromise = pendingConnect;
    return pendingConnect;
  }

  function cleanupPressOwner(owner, token) {
    if (capture === owner) {
      stopMicCapture({ flush: false, token });
    } else {
      teardownCapture(owner, { flush: false });
    }
    if (!disposed && token === pressToken) {
      holding = false;
    }
  }

  async function start() {
    if (disposed || holding || !isStartAllowed()) return false;
    if (!parkedAcknowledged) {
      reportError('parked_acknowledgment_required');
      return false;
    }
    if (typeof getUserMedia !== 'function') {
      reportError('mic_unavailable');
      return false;
    }
    if (state === 'responding') return false;

    holding = true;
    const token = ++pressToken;
    const isCurrentPress = () => !disposed && holding && token === pressToken;
    player.stopPlayback();
    player.unlock();

    let stream;
    try {
      stream = await requestTeslaMicrophone(getUserMedia);
    } catch (error) {
      if (!disposed && token === pressToken) {
        holding = false;
        const denied = error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError';
        reportError(denied ? 'mic_denied' : 'mic_unavailable');
      }
      return false;
    }

    if (!isCurrentPress() || !isStartAllowed()) {
      if (!disposed && token === pressToken) holding = false;
      stopMediaStream(stream);
      return false;
    }

    const owner = {
      token,
      stream,
      ctx: null,
      source: null,
      node: null,
      sink: null,
      flush: null,
      stopped: false,
    };
    capture = owner;

    const connected = await ensureSession();
    if (!connected || !isCurrentPress() || !isStartAllowed() || capture !== owner || !wsReady || !ws || ws.readyState !== 1) {
      cleanupPressOwner(owner, token);
      return false;
    }

    try {
      const pipelineReady = await startMicPipeline(owner);
      if (!pipelineReady) {
        cleanupPressOwner(owner, token);
        return false;
      }
    } catch (error) {
      cleanupPressOwner(owner, token);
      if (!disposed && token === pressToken) {
        reportError(error?.code || 'audio_unavailable');
      }
      return false;
    }

    if (!isCurrentPress() || !isStartAllowed() || capture !== owner || !wsReady || !ws || ws.readyState !== 1) {
      cleanupPressOwner(owner, token);
      return false;
    }

    setState('listening', 'Listening… release to send.');
    if (!isCurrentPress() || !isStartAllowed() || capture !== owner || !wsReady || !ws || ws.readyState !== 1) {
      cleanupPressOwner(owner, token);
      if (!disposed && state === 'listening' && wsReady && token === pressToken) {
        setState('ready', 'Ready · hold to talk or tap Stop.');
      }
      return false;
    }

    try {
      ws.send(JSON.stringify({ type: 'turn_start' }));
    } catch {
      cleanupPressOwner(owner, token);
      if (!disposed && token === pressToken) {
        reportError('upstream_closed');
      }
      return false;
    }

    if (!isCurrentPress() || capture !== owner) return false;

    const turnCap = limits.maxTurnAudioMs || DEFAULT_MAX_TURN_AUDIO_MS;
    turnTimer = timers.setTimeout(() => {
      if (holding && token === pressToken && capture === owner) {
        release();
      }
    }, turnCap);
    return true;
  }

  function release() {
    if (!holding) return;
    holding = false;
    pressToken++;
    if (state !== 'listening') {
      stopMicCapture({ flush: false });
      return;
    }
    stopMicCapture({ flush: true });
    if (ws && wsReady && ws.readyState === 1) {
      awaitingTurnComplete = true;
      setState('responding', 'Gemini Live is responding…');
      try {
        ws.send(JSON.stringify({ type: 'turn_end' }));
      } catch {
        closeSocket(false);
        reportError('upstream_closed');
      }
    }
  }

  function cancel() {
    if (!holding) {
      stopMicCapture({ flush: false });
      return;
    }
    holding = false;
    pressToken++;
    stopMicCapture({ flush: false });
    if (connectPromise || ws || state === 'connecting') {
      // Cancel cleanly ends the session/handshake so partial unrequested audio is never answered.
      sessionToken++;
      closeSocket(true);
      player.stopPlayback();
      setState('idle', 'Canceled. Hold to talk to start again.');
    }
  }

  function stop(reason = '') {
    invalidatePress({ flush: false });
    sessionToken++;
    player.stopPlayback();
    closeSocket(true);
    setState('idle', reason || (parkedAcknowledged ? 'Ready · hold to talk.' : 'Confirm you are parked to enable Gemini Live.'));
  }

  function setParkedAcknowledged(value) {
    const next = Boolean(value);
    if (parkedAcknowledged === next) return;
    parkedAcknowledged = next;
    if (!next) {
      stop('Confirm you are parked to enable Gemini Live.');
      return;
    }
    if (state === 'idle' || state === 'error') {
      setState('idle', 'Parked confirmed · hold to talk with Gemini Live.');
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    wasPlaying = false;
    wakeInhibitedUntil = -Infinity;
    invalidatePress({ flush: false });
    sessionToken++;
    closeSocket(true);
    player.dispose();
  }

  return Object.freeze({
    start,
    release,
    cancel,
    stop,
    targetChanged: () => stop(),
    setParkedAcknowledged,
    dispose,
    isWakeInhibited,
    get state() { return state; },
    get detail() { return detail; },
    get connected() { return wsReady; },
    get parkedAcknowledged() { return parkedAcknowledged; },
    get holding() { return holding; },
    get playing() { return player.playing; },
  });
}
