import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS,
  MAX_SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS,
  hasPrivateContextLeak,
  sanitizePublicSearchQuery,
  parseSpokenPublicSearchDecision,
  createSpokenPublicSearchConfirmationController,
} from '../public/teslamon-public-search-confirm.js';
import {
  GEMINI_LIVE_MODEL_3_8,
  GEMINI_LIVE_MODEL_4,
  createTeslaMonGeminiLiveClient,
  isAllowedGeminiFullscreenLocation,
  normalizeGeminiLiveCapabilities,
} from '../public/teslamon-gemini-live.js';
import { createGeminiOwnerPlaybackRouter } from '../public/teslamon-gemini-playback.js';
import { createTeslaMonCommandPreview } from '../public/teslamon-command-preview.js';
import { createTeslaMonLocalPlayer } from '../public/teslamon-local-player.js';
import * as intent from '../public/teslamon-intent.js';
import * as wakePhrases from '../public/teslamon-wake-phrases.js';
import {
  ORDINARY_BROWSER_CONVERSATION_SEAM,
  detectOrdinaryBrowserHint,
  resolveOrdinaryBrowserVoiceAutostart,
} from '../public/teslamon-ordinary-autostart.js';

function stripStaticEsmImports(source) {
  return source.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '');
}

const petSource = stripStaticEsmImports(
  await readFile(new URL('../public/teslamon-pet.js', import.meta.url), 'utf8'),
);

const flush = async (ticks = 8) => {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function fakeClock(start = 1_700_000_000_000) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: current + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      current += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= current) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
  };
}

test('parseSpokenPublicSearchDecision accepts only explicit yes/no and rejects ambiguous or model echo', () => {
  for (const yesPhrase of ['yes', 'Yes.', 'yeah!', 'yep', 'Yes please', 'confirm', 'go ahead', 'switch to public search', 'Hey Gemini, yes']) {
    assert.equal(parseSpokenPublicSearchDecision(yesPhrase), 'yes', yesPhrase);
  }
  for (const noPhrase of ['no', 'No.', 'nope', 'no thanks', 'cancel', 'stop', 'never mind', "don't search", 'stay private', 'Hey Mycroft, no']) {
    assert.equal(parseSpokenPublicSearchDecision(noPhrase), 'no', noPhrase);
  }
  for (const ambiguous of [
    '',
    'maybe',
    'yes and no',
    'no actually yes',
    'sure I guess maybe later',
    'yes?',
    'what do you think',
    'a'.repeat(65),
  ]) {
    assert.equal(parseSpokenPublicSearchDecision(ambiguous), 'ambiguous', ambiguous);
  }
  for (const echo of [
    'Search videos for MKBHD?',
    'Would you like me to switch to public search?',
    'Say yes or no to confirm public search.',
    'Sends only this query outside your private session.',
  ]) {
    assert.equal(parseSpokenPublicSearchDecision(echo), 'model_echo', echo);
  }
});

test('hasPrivateContextLeak and sanitizePublicSearchQuery block private data, URLs, and commands', () => {
  assert.equal(sanitizePublicSearchQuery('MKBHD latest review'), 'MKBHD latest review');
  assert.equal(sanitizePublicSearchQuery('  weather in Austin  '), 'weather in Austin');

  for (const leaked of [
    'my notes about vacation',
    'obsidian vault summary',
    'home assistant kitchen light',
    'tesla battery level',
    'charging status',
    'my password reset',
    'api_key lookup',
    'search my previous answer',
    'https://example.com/watch',
    'curl http://127.0.0.1; ls',
    'a',
  ]) {
    assert.equal(sanitizePublicSearchQuery(leaked), null, leaked);
  }
  assert.equal(hasPrivateContextLeak('obsidian private vault'), true);
  assert.equal(hasPrivateContextLeak('MKBHD review'), false);
});

test('spoken yes confirms same-session follow-up turn once with zero private data carried over', () => {
  const clock = fakeClock();
  const confirmed = [];
  const cancelled = [];
  let currentSessionId = 'gl_session_1';
  let hidden = false;

  const ctrl = createSpokenPublicSearchConfirmationController({
    isCurrentSession: ({ sessionId }) => sessionId === currentSessionId,
    isHidden: () => hidden,
    now: clock.now,
    timers: clock,
    onConfirm: (payload) => confirmed.push(payload),
    onCancel: (payload) => cancelled.push(payload),
  });

  const offered = ctrl.offer({
    sessionId: 'gl_session_1',
    originTurnId: 'turn-1',
    accessExpiresAt: clock.now() + 60_000,
    kind: 'public_search_query',
    query: 'MKBHD AirPods review',
  });
  assert.equal(offered.ok, true);
  assert.equal(offered.prompt.carriesPrivateData, false);

  // Same origin turn cannot self-confirm
  const selfRes = ctrl.handleSpokenTurn({
    role: 'user',
    finalized: true,
    hasUserAudio: true,
    sessionId: 'gl_session_1',
    turnId: 'turn-1',
    text: 'yes',
  });
  assert.equal(selfRes.decision, 'rejected');
  assert.equal(selfRes.reason, 'origin_turn_cannot_self_confirm');
  assert.equal(confirmed.length, 0);

  // Explicit follow-up user audio turn confirms once
  const yesRes = ctrl.handleSpokenTurn({
    role: 'user',
    finalized: true,
    hasUserAudio: true,
    sessionId: 'gl_session_1',
    turnId: 'turn-2',
    text: 'Yes please',
  });
  assert.equal(yesRes.decision, 'confirmed');
  assert.equal(yesRes.carriesPrivateData, false);
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].query, 'MKBHD AirPods review');
  assert.equal(confirmed[0].confirmTurnId, 'turn-2');
  assert.equal(ctrl.getPending(), null);

  // Replay is inert
  const replay = ctrl.handleSpokenTurn({
    role: 'user',
    finalized: true,
    hasUserAudio: true,
    sessionId: 'gl_session_1',
    turnId: 'turn-2',
    text: 'yes',
  });
  assert.equal(replay.handled, false);
  assert.equal(confirmed.length, 1);
  assert.equal(cancelled.length, 0);
});

test('spoken no, ambiguous speech, model echo, unverified audio, expiry, hide, and Disconnect fail closed', () => {
  const clock = fakeClock();
  const confirmed = [];
  const cancelled = [];
  let currentSessionId = 'gl_session_1';
  let hidden = false;

  const ctrl = createSpokenPublicSearchConfirmationController({
    isCurrentSession: ({ sessionId }) => sessionId === currentSessionId,
    isHidden: () => hidden,
    now: clock.now,
    timers: clock,
    onConfirm: (payload) => confirmed.push(payload),
    onCancel: (payload) => cancelled.push(payload),
  });

  const makeOffer = (originTurnId = 'turn-1', query = 'latest space news') =>
    ctrl.offer({
      sessionId: currentSessionId,
      originTurnId,
      accessExpiresAt: clock.now() + 60_000,
      kind: 'public_search_query',
      query,
    });

  // 1) Private query rejected at offer time
  const privOffer = makeOffer('turn-p', 'search my obsidian notes for password');
  assert.equal(privOffer.ok, false);
  assert.equal(privOffer.code, 'private_or_invalid_query');

  // 2) Spoken No cancels cleanly
  assert.equal(makeOffer('turn-1').ok, true);
  const noRes = ctrl.handleSpokenTurn({
    role: 'user',
    finalized: true,
    hasUserAudio: true,
    sessionId: currentSessionId,
    turnId: 'turn-2',
    text: 'no thanks',
  });
  assert.equal(noRes.decision, 'cancelled');
  assert.equal(ctrl.getPending(), null);

  // 3) Ambiguous phrase rejects and clears pending prompt
  assert.equal(makeOffer('turn-3').ok, true);
  const ambRes = ctrl.handleSpokenTurn({
    role: 'user',
    finalized: true,
    hasUserAudio: true,
    sessionId: currentSessionId,
    turnId: 'turn-4',
    text: 'maybe, yes or no',
  });
  assert.equal(ambRes.decision, 'rejected');
  assert.equal(ambRes.reason, 'ambiguous');
  assert.equal(ctrl.getPending(), null);

  // 4) Model echo / assistant turn / transcript without user audio rejected
  assert.equal(makeOffer('turn-5').ok, true);
  assert.equal(
    ctrl.handleSpokenTurn({
      role: 'assistant',
      finalized: true,
      hasUserAudio: true,
      sessionId: currentSessionId,
      turnId: 'turn-6',
      text: 'yes',
    }).reason,
    'model_echo_or_unverified_audio',
  );
  assert.equal(
    ctrl.handleSpokenTurn({
      role: 'user',
      finalized: true,
      hasUserAudio: false,
      sessionId: currentSessionId,
      turnId: 'turn-6',
      text: 'yes',
    }).reason,
    'model_echo_or_unverified_audio',
  );
  assert.equal(
    ctrl.handleSpokenTurn({
      role: 'user',
      finalized: true,
      hasUserAudio: true,
      sessionId: currentSessionId,
      turnId: 'turn-6',
      text: 'Say yes or no to confirm public search.',
    }).reason,
    'model_echo',
  );
  assert.equal(ctrl.getPending(), null);

  // 5) Stale session rejected
  assert.equal(makeOffer('turn-7').ok, true);
  currentSessionId = 'gl_session_2';
  assert.equal(
    ctrl.handleSpokenTurn({
      role: 'user',
      finalized: true,
      hasUserAudio: true,
      sessionId: 'gl_session_1',
      turnId: 'turn-8',
      text: 'yes',
    }).reason,
    'stale_session',
  );
  assert.equal(ctrl.getPending(), null);

  // 6) TTL expiration
  assert.equal(
    ctrl.offer({
      sessionId: currentSessionId,
      originTurnId: 'turn-9',
      accessExpiresAt: clock.now() + 60_000,
      kind: 'public_search_context_switch',
      ttlMs: 99_999,
    }).ok,
    true,
  );
  assert.equal(ctrl.getPending().expiresAt - clock.now(), MAX_SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS);
  clock.advance(MAX_SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS + 1);
  assert.equal(ctrl.getPending(), null);

  // 7) Hidden tab & manual Disconnect
  assert.equal(makeOffer('turn-10').ok, true);
  hidden = true;
  assert.equal(
    ctrl.handleSpokenTurn({
      role: 'user',
      finalized: true,
      hasUserAudio: true,
      sessionId: currentSessionId,
      turnId: 'turn-11',
      text: 'yes',
    }).reason,
    'hidden',
  );
  hidden = false;

  assert.equal(makeOffer('turn-12').ok, true);
  assert.equal(ctrl.clear('disconnected'), true);
  assert.equal(ctrl.getPending(), null);
  assert.equal(confirmed.length, 0);
  assert.equal(SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS, 12_000);
});

// --- End-to-end synthetic integration test through real teslamon-pet.js + teslamon-gemini-live.js + teslamon-gemini-playback.js ---

class FakeElement extends EventTarget {
  dataset = {};
  style = {};
  value = '';
  textContent = '';
  hidden = false;
  disabled = false;
  checked = false;
  label = {};
  classList = { contains: () => false, add() {}, remove() {}, toggle() {} };
  querySelectorAll() { return []; }
  replaceChildren() {}
  closest() { return this.label; }
  append(child) { child.parentElement = this; }
  contains() { return false; }
  setAttribute() {}
  focus() {}
  click() { this.dispatchEvent(new Event('click')); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 80, bottom: 80, width: 280 }; }
}

test('end-to-end spoken public-search confirm: prompts on private playback tool, yes searches once, no and stale do nothing, physical button fallback preserved', async () => {
  const clock = fakeClock();
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) elements.set(selector, new FakeElement());
    return elements.get(selector);
  };
  const body = new FakeElement();
  const document = Object.assign(new EventTarget(), {
    body,
    hidden: false,
    createElement: () => {
      const element = Object.assign(new FakeElement(), { querySelector: $ });
      let id = '';
      Object.defineProperty(element, 'id', {
        get: () => id,
        set: (value) => {
          if (id && elements.get('#' + id) === element) elements.delete('#' + id);
          id = value;
          if (id) elements.set('#' + id, element);
        },
      });
      return element;
    },
    querySelector: () => null,
  });

  const sockets = [];
  let workletPort = null;
  let capturedCloudWakeOnWake = null;
  const searchCalls = [];

  class FakeWS {
    static OPEN = 1;
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.binaryType = '';
      this.sentJson = [];
      this.sentPcmBytes = 0;
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data) {
      if (typeof data === 'string') {
        this.sentJson.push(JSON.parse(data));
      } else {
        this.sentPcmBytes += data.byteLength || 0;
      }
    }
    emitJson(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    close() {
      this.closed = true;
      this.readyState = 3;
    }
  }

  class FakeAudioContext {
    sampleRate = 16000;
    state = 'running';
    currentTime = 0;
    destination = {};
    audioWorklet = { async addModule() {} };
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, disconnect() {} }; }
    createBuffer() { return { getChannelData: () => new Float32Array(1) }; }
    async resume() {}
    async close() { this.state = 'closed'; }
  }

  class FakeWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        captureEpoch: null,
        postMessage(msg) {
          if (msg && typeof msg === "object" && Object.hasOwn(msg, "captureEpoch")) {
            this.captureEpoch = msg.captureEpoch;
          }
        },
      };
      workletPort = this.port;
    }
    connect() {}
    disconnect() {}
  }

  function makeMicStream() {
    const track = {
      kind: 'audio',
      readyState: 'live',
      addEventListener() {},
      removeEventListener() {},
      stop() { this.readyState = 'ended'; },
    };
    return {
      getTracks: () => [track],
      getAudioTracks: () => [track],
      clone: () => makeMicStream(),
    };
  }

  const windowObj = Object.assign(new EventTarget(), {
    isSecureContext: true,
    innerWidth: 1280,
    innerHeight: 800,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode,
    MediaRecorder: class {},
    WebSocket: FakeWS,
    location: { hostname: 'stream.ameshalex.com', protocol: 'https:', host: 'stream.ameshalex.com', pathname: '/', search: '', hash: '' },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
  });

  const sessionId = 'gl_' + 'a'.repeat(32);
  const accessExpiresAt = clock.now() + 120_000;

  const context = vm.createContext({
    ...intent,
    ...wakePhrases,
    ORDINARY_BROWSER_CONVERSATION_SEAM,
    detectOrdinaryBrowserHint,
    resolveOrdinaryBrowserVoiceAutostart,
    createSpokenPublicSearchConfirmationController: (opts) =>
      createSpokenPublicSearchConfirmationController({ ...opts, now: clock.now, timers: clock }),
    GEMINI_LIVE_MODEL_3_8,
    GEMINI_LIVE_MODEL_4,
    normalizeGeminiLiveCapabilities,
    isAllowedGeminiFullscreenLocation,
    createGeminiOwnerPlaybackRouter: (opts) =>
      createGeminiOwnerPlaybackRouter({ ...opts, now: clock.now, timers: clock }),
    createTeslaMonGeminiFullscreenRouter: () => ({
      setOptIn() {},
      dismissFallback() {},
      revoke() {},
      handleOwnerTurnComplete() {},
    }),
    createTeslaMonGeminiLiveClient: (opts) =>
      createTeslaMonGeminiLiveClient({
        ...opts,
        now: clock.now,
        timers: clock,
        locationObj: windowObj.location,
        fetchImpl: context.fetch,
        WebSocketImpl: FakeWS,
        AudioContextImpl: FakeAudioContext,
        AudioWorkletNodeImpl: FakeWorkletNode,
        getUserMedia: async () => makeMicStream(),
      }),
    matchExplicitFullscreenIntent: () => ({ matched: false }),
    isTeslaMonAudiobookResumeCommand: () => false,
    resumeTeslaMonAudiobook: async () => ({ status: 'error' }),
    parseTeslaMonDeviceUrl: () => null,
    parseTeslaMonVideoUrl: () => null,
    GEMINI_COMMAND_STT_LABEL: 'Gemini STT',
    GEMINI_COMMAND_STT_MODEL_ID: 'gemini-3.5-transcribe-live',
    createTeslaMonGeminiCommandSttCapture: () => ({ start: async () => false, dispose() {} }),
    formatGeminiCommandSttError: () => '',
    createTeslaMonCloudWake: ({ onWake }) => {
      capturedCloudWakeOnWake = onWake;
      return { active: false, async arm() { return true; }, stop() {} };
    },
    createTeslaMonAura: () => ({
      open() { return 1; },
      close() {},
      get active() { return false; },
      get phase() { return 'standby'; },
      setPhase() {},
      setStatus() {},
      setVoiceControls() {},
      setCommandPreview() {},
      attachToFullscreen() {},
      destroy() {},
    }),
    createTeslaMonCommandPreviewView: () => () => {},
    createTeslaMonCommandPreview: (opts) => createTeslaMonCommandPreview({ ...opts, now: clock.now, timers: clock }),
    createTeslaMonAutoSend: () => ({ cancel() {}, changed() {}, flush() {}, dispose() {} }),
    createTeslaMonCapture: () => ({ start: async () => false, release() {}, cancel() {}, dispose() {} }),
    createTeslaMonSilenceMonitor: () => ({ start: async () => false, stop() {} }),
    bindTeslaMonCaptureButton: () => ({ targetChanged() {}, dispose() {} }),
    createTeslaMonHandsFree: () => ({
      state: 'off',
      enabled: false,
      suspended: false,
      async enable() { return false; },
      disable() {},
      async waitForDetectorRelease() {},
    }),
    createTeslaMonLocalPlayer: (opts) => createTeslaMonLocalPlayer({ ...opts, getPlayer: () => context.YTStreamerMediaAgent }),
    createTeslaMonLocalStt: () => ({
      getState: () => ({ selectedModelId: 'whisper-tiny.en', selectedModel: { label: 'Whisper Tiny' } }),
      dispose() {},
      cancelPending() {},
    }),
    getTeslaMonPetMotion: () => 'sitting',
    shouldDismissTeslaMon: () => false,
    YTStreamerTeslaMonFullscreen: { kind: () => 'none', expandAfterPlayback: () => true },
    YTStreamerMediaAgent: {
      get_playback_revision: () => 1,
      get_player_state: () => ({ playback_phase: 'idle', fullscreen_kind: 'none' }),
      async execute(action, args) {
        if (action === 'get_player_state') {
          return { status: 'completed', state: { playback_revision: 1, playback_phase: 'idle', fullscreen_kind: 'none' } };
        }
        if (action === 'search_media') {
          searchCalls.push({ action, args });
          return {
            status: 'completed',
            items: [{ id: 'comedy00001', title: 'Malayalam Comedy Clip', channelTitle: 'Studio', duration: 120, available: true, playable: true }],
          };
        }
        return { status: 'completed' };
      },
    },
    Date: Object.assign(function (...args) { return new Date(...args); }, { now: clock.now }),
    document,
    window: windowObj,
    innerWidth: 1280,
    innerHeight: 800,
    location: windowObj.location,
    history: { state: null, replaceState() {} },
    localStorage: {
      getItem: (key) => {
        if (key === 'ytStreamerTeslaMonAuraEnabledV1') return '0';
        if (key === 'ytStreamerTeslaMonVoiceMode') return 'gemini';
        return null;
      },
      setItem() {},
      removeItem() {},
    },
    navigator: {
      // Use Tesla UA so parked hands-free flow is exercised cleanly without ordinary autostart interference.
      userAgent: 'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36 Tesla/2026.20',
      mediaDevices: { getUserMedia: async () => makeMicStream() },
    },
    URL,
    URLSearchParams,
    AbortController,
    Event,
    MutationObserver: class { observe() {} disconnect() {} },
    Worker: class {},
    WebAssembly,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode,
    MediaRecorder: class {},
    WebSocket: FakeWS,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    performance: { now: clock.now },
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    fetch: async (url) => {
      if (url === '/api/teslamon/capabilities') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'ok',
            codexAvailable: true,
            geminiLiveAvailable: true,
            geminiLiveGoogleSearchAvailable: false,
            geminiLiveBrowserConversationAvailable: true,
            geminiLiveModels: [GEMINI_LIVE_MODEL_3_8],
            geminiLiveDefaultModel: GEMINI_LIVE_MODEL_3_8,
            geminiLiveDefaultThinkingLevel: 'off',
            geminiLiveThinkingModels: [],
            geminiLiveThinkingLevels: [],
            geminiLiveToolsAvailable: true,
            geminiLiveCapabilities: {
              haRead: true,
              haLightWrite: true,
              teslaRead: true,
              obsidianRead: true,
              playbackEnabled: true,
              fullscreenEnabled: true,
            },
            geminiCommandSttAvailable: true,
          }),
        };
      }
      if (url === '/api/teslamon/gemini-live/session') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'ok',
            ticket: 't'.repeat(43),
            socketPath: '/api/teslamon/gemini-live',
            subprotocol: 'teslamon-gemini-live.v1',
            sessionScope: 'parked',
            mode: 'handsfree',
            googleSearch: false,
            privateTools: true,
            accessExpiresAt,
            capabilities: {
              haRead: true,
              haLightWrite: true,
              teslaRead: true,
              obsidianRead: true,
              playbackEnabled: true,
              fullscreenEnabled: true,
            },
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  context.globalThis = context;

  vm.runInContext(petSource, context, { filename: 'teslamon-pet.js' });
  await flush();

  // Start parked hands-free Gemini session and trigger wake
  const trustedClick = () => Object.defineProperty(new Event('click'), 'isTrusted', { value: true });
  $('#tmGeminiStart').dispatchEvent(trustedClick());
  await flush();
  assert.equal(typeof capturedCloudWakeOnWake, 'function');

  void capturedCloudWakeOnWake({ keyword: 'hey_gemini', stream: makeMicStream() });
  await flush();
  assert.equal(sockets.length, 1);
  const ws = sockets[0];

  ws.emitJson({
    type: 'ready',
    sessionId,
    accessExpiresAt,
    sessionScope: 'parked',
    mode: 'handsfree',
    handsFreeFlowControl: true,
    googleSearch: false,
    privateTools: true,
    capabilities: {
      haRead: true,
      haLightWrite: true,
      teslaRead: true,
      obsidianRead: true,
      playbackEnabled: true,
      fullscreenEnabled: true,
    },
  });
  await flush();

  // Helper to simulate a real user audio turn with PCM16LE uplink frames
  const emitUserAudioTurn = async (turnId, { sendAudio = true } = {}) => {
    ws.emitJson({ type: 'listening', turnId, turnsRemaining: 9 });
    await flush(3);
    if (sendAudio) {
      const pcm = new Int16Array(320);
      pcm.fill(1000);
      workletPort.onmessage({ data: { epoch: workletPort.captureEpoch, pcm: pcm.buffer } });
      await flush(3);
    }
    ws.emitJson({ type: 'responding', turnId });
    await flush(3);
  };

  // --- Scenario 1: Pending public query prompts, next verified user audio "Yes" searches ONCE ---
  await emitUserAudioTurn('t-1', { sendAudio: true });
  ws.emitJson({
    type: 'playback_tool_request',
    callId: 'call-1',
    turnId: 't-1',
    tool: 'play_youtube_video',
    query: 'Malayalam comedy',
    searchOnly: false,
    expiresAt: clock.now() + 12_000,
  });
  await flush();

  assert.equal($('#tmGeminiPlaybackConfirm').hidden, false);
  assert.equal($('#tmGeminiPlaybackApprove').disabled, false);
  assert.match($('#tmGeminiPlaybackConfirmText').textContent, /"Malayalam comedy"/);
  assert.equal(searchCalls.length, 0, 'must not search before explicit confirmation');

  // Same-turn completion must NOT self-confirm
  ws.emitJson({ type: 'turn_complete', turnId: 't-1', ownerText: 'yes', turnsRemaining: 8 });
  await flush();
  assert.equal(searchCalls.length, 0, 'origin turn cannot self-confirm');
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, false);

  // Advance hands-free followup timer so client opens next listening turn automatically
  clock.advance(300);
  await flush();

  // Turn with ZERO user audio (text/model-only) must NOT confirm
  await emitUserAudioTurn('t-no-audio', { sendAudio: false });
  ws.emitJson({ type: 'turn_complete', turnId: 't-no-audio', ownerText: 'yes', turnsRemaining: 7 });
  await flush();
  assert.equal(searchCalls.length, 0, 'turn without actual user audio must not confirm');

  // Re-offer for clean next-turn verified audio "Yes"
  clock.advance(300);
  await flush();
  await emitUserAudioTurn('t-2', { sendAudio: true });
  ws.emitJson({
    type: 'playback_tool_request',
    callId: 'call-2',
    turnId: 't-2',
    tool: 'play_youtube_video',
    query: 'Malayalam comedy',
    searchOnly: false,
    expiresAt: clock.now() + 12_000,
  });
  await flush();
  ws.emitJson({ type: 'turn_complete', turnId: 't-2', ownerText: 'Play Malayalam comedy', turnsRemaining: 6 });
  await flush();
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, false);

  // Next verified user audio turn says "Yes" -> executes ONLY the allowed public query ONCE
  clock.advance(300);
  await flush();
  await emitUserAudioTurn('t-3', { sendAudio: true });
  ws.emitJson({ type: 'turn_complete', turnId: 't-3', ownerText: 'Yes please', turnsRemaining: 5 });
  await flush();

  assert.equal(searchCalls.length, 1, 'verified spoken yes must execute allowed search exactly once');
  assert.equal(searchCalls[0].args.query, 'Malayalam comedy');
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, true);
  assert.equal($('#tmGeminiPlaybackApprove').disabled, true);

  // Cancel preview before next scenario
  $('#tmGeminiStop').dispatchEvent(trustedClick());
  await flush();

  // --- Scenario 2: Spoken "No" and stale/expired prompt do nothing ---
  $('#tmGeminiStart').dispatchEvent(trustedClick());
  await flush();
  void capturedCloudWakeOnWake({ keyword: 'hey_gemini', stream: makeMicStream() });
  await flush();
  const ws2 = sockets[1];
  const sessionId2 = 'gl_' + 'b'.repeat(32);
  const accessExpiresAt2 = clock.now() + 120_000;
  ws2.emitJson({
    type: 'ready',
    sessionId: sessionId2,
    accessExpiresAt: accessExpiresAt2,
    sessionScope: 'parked',
    mode: 'handsfree',
    handsFreeFlowControl: true,
    googleSearch: false,
    privateTools: true,
    capabilities: {
      haRead: true,
      haLightWrite: true,
      teslaRead: true,
      obsidianRead: true,
      playbackEnabled: true,
      fullscreenEnabled: true,
    },
  });
  await flush();

  const emitTurnWs2 = async (turnId) => {
    ws2.emitJson({ type: 'listening', turnId, turnsRemaining: 9 });
    await flush(3);
    const pcm = new Int16Array(320);
    pcm.fill(1000);
    workletPort.onmessage({ data: { epoch: workletPort.captureEpoch, pcm: pcm.buffer } });
    await flush(3);
    ws2.emitJson({ type: 'responding', turnId });
    await flush(3);
  };

  // Offer query, then user says "No"
  await emitTurnWs2('t2-1');
  ws2.emitJson({
    type: 'playback_tool_request',
    callId: 'call-no',
    turnId: 't2-1',
    tool: 'play_youtube_video',
    query: 'Jazz piano',
    searchOnly: true,
    expiresAt: clock.now() + 12_000,
  });
  await flush();
  ws2.emitJson({ type: 'turn_complete', turnId: 't2-1', ownerText: 'Find jazz piano', turnsRemaining: 8 });
  await flush();
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, false);

  clock.advance(300);
  await flush();
  await emitTurnWs2('t2-2');
  ws2.emitJson({ type: 'turn_complete', turnId: 't2-2', ownerText: 'No thanks', turnsRemaining: 7 });
  await flush();
  assert.equal(searchCalls.length, 1, 'spoken no must not trigger search');
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, true);

  // Offer query, let TTL expire (stale), then user says "Yes" -> must do nothing
  clock.advance(300);
  await flush();
  await emitTurnWs2('t2-3');
  ws2.emitJson({
    type: 'playback_tool_request',
    callId: 'call-stale',
    turnId: 't2-3',
    tool: 'play_youtube_video',
    query: 'Space documentary',
    searchOnly: true,
    expiresAt: clock.now() + 12_000,
  });
  await flush();
  ws2.emitJson({ type: 'turn_complete', turnId: 't2-3', ownerText: 'Find space documentary', turnsRemaining: 6 });
  await flush();
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, false);

  clock.advance(12_500);
  await flush();
  assert.equal($('#tmGeminiPlaybackConfirm').hidden, true);

  await emitTurnWs2('t2-4');
  ws2.emitJson({ type: 'turn_complete', turnId: 't2-4', ownerText: 'Yes', turnsRemaining: 5 });
  await flush();
  assert.equal(searchCalls.length, 1, 'stale expired prompt must do nothing on yes');

  // --- Scenario 3: Physical button fallback still works (trusted click only) ---
  clock.advance(300);
  await flush();
  await emitTurnWs2('t2-5');
  ws2.emitJson({
    type: 'playback_tool_request',
    callId: 'call-phys',
    turnId: 't2-5',
    tool: 'play_youtube_video',
    query: 'Lo-fi beats',
    searchOnly: true,
    expiresAt: clock.now() + 12_000,
  });
  await flush();
  ws2.emitJson({ type: 'turn_complete', turnId: 't2-5', ownerText: 'Find lo-fi beats', turnsRemaining: 4 });
  await flush();
  assert.equal($('#tmGeminiPlaybackApprove').disabled, false);

  // Untrusted click rejected
  $('#tmGeminiPlaybackApprove').dispatchEvent(new Event('click'));
  await flush();
  assert.equal(searchCalls.length, 1);

  // Trusted physical click works
  $('#tmGeminiPlaybackApprove').dispatchEvent(trustedClick());
  await flush();
  assert.equal(searchCalls.length, 2);
  assert.equal(searchCalls[1].args.query, 'Lo-fi beats');
});
