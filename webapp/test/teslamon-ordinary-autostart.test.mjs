import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import {
  MIC_PERMISSION_STATES,
  ORDINARY_BROWSER_CONVERSATION_SEAM,
  detectOrdinaryBrowserHint,
  normalizeMicPermissionState,
  queryRememberedMicPermission,
  evaluateOrdinaryBrowserVoiceAutostart,
  resolveOrdinaryBrowserVoiceAutostart,
} from '../public/teslamon-ordinary-autostart.js';
import {
  GEMINI_LIVE_MODEL_3_8,
  GEMINI_LIVE_MODEL_4,
  createTeslaMonGeminiLiveClient,
  isAllowedGeminiFullscreenLocation,
  normalizeGeminiLiveCapabilities,
} from '../public/teslamon-gemini-live.js';
import {
  TESLAMON_WAKE_KEYWORDS,
  normalizeTeslaMonWakeKeywords,
  restoreTeslaMonWakeKeywords,
  stripTeslaMonWakePhrasePrefix,
  teslaMonWakePhraseLabel,
} from '../public/teslamon-wake-phrases.js';

const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const TESLA_UA =
  'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chromium/120.0.0.0 Chrome/120.0.0.0 Safari/537.36 Tesla/2026.20';

function stripStaticEsmImports(source) {
  return source.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '');
}

const petSource = stripStaticEsmImports(
  await readFile(new URL('../public/teslamon-pet.js', import.meta.url), 'utf8'),
);

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function createAutostartFixture({
  authenticated = true,
  ordinaryBrowserContext = true,
  tabVisible = true,
  explicitOff = false,
  explicitStop = false,
  permissionState = 'granted',
  rejectPermissions = false,
  omitPermissions = false,
} = {}) {
  const permissionQueries = [];
  let getUserMediaCalls = 0;

  const permissions = omitPermissions
    ? null
    : {
        async query(descriptor) {
          permissionQueries.push(descriptor);
          if (rejectPermissions) {
            throw new Error('Permissions API unavailable');
          }
          return { state: permissionState };
        },
      };

  const mediaDevices = {
    async getUserMedia() {
      getUserMediaCalls += 1;
      throw new Error('Helper must never call getUserMedia directly');
    },
  };

  return {
    input: {
      authenticated,
      ordinaryBrowserContext,
      tabVisible,
      explicitOff,
      explicitStop,
      permissions,
    },
    mediaDevices,
    permissionQueries,
    get getUserMediaCalls() {
      return getUserMediaCalls;
    },
  };
}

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

async function createPetIntegrationFixture({
  userAgent = DESKTOP_CHROME_UA,
  isSecureContext = true,
  permissionState = 'granted',
  rejectPermissions = false,
  omitPermissions = false,
  voiceMode = 'gemini',
  disabled = false,
  hidden = false,
  capabilitiesOk = true,
  capabilitiesStatus = 200,
  codexAvailable = true,
  geminiLiveAvailable = true,
  geminiLiveBrowserConversationAvailable = false,
  geminiCommandSttAvailable = true,
} = {}) {
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) {
      elements.set(selector, new FakeElement());
    }
    return elements.get(selector);
  };
  const body = new FakeElement();
  const document = Object.assign(new EventTarget(), {
    body,
    hidden,
    createElement: () => Object.assign(new FakeElement(), { querySelector: $ }),
    querySelector: () => null,
  });

  const permissionQueries = [];
  const permissions = omitPermissions
    ? undefined
    : {
        async query(descriptor) {
          permissionQueries.push(descriptor);
          if (rejectPermissions) throw new Error('Permissions unavailable');
          return { state: permissionState };
        },
      };

  const storage = new Map();
  storage.set('ytStreamerTeslaMonAuraEnabledV1', '0');
  if (voiceMode !== null) storage.set('ytStreamerTeslaMonVoiceMode', voiceMode);
  if (disabled) storage.set('ytStreamerTeslaMonDisabledV1', '1');

  let handsFreeOptions = null;
  let handsFreeEnableCalls = 0;
  let handsFreeDisableCalls = 0;
  let handsFreeState = 'off';
  let handsFreeEnabled = false;
  let cloudWakeArmCalls = 0;
  let geminiLocalWakeCalls = 0;
  let geminiStartCalls = 0;
  let geminiParkedValue = false;
  let geminiBrowserReadyValue = false;
  let geminiModeValue = 'ptt';
  let auraControls = null;
  let auraCallbacks = null;
  let getUserMediaCalls = 0;
  const fetchCalls = [];

  const handsFreeMock = {
    get state() { return handsFreeState; },
    get enabled() { return handsFreeEnabled; },
    get suspended() { return false; },
    async enable() {
      handsFreeEnableCalls++;
      handsFreeEnabled = true;
      handsFreeState = 'listening';
      handsFreeOptions?.onState?.({ state: 'listening', message: 'Listening for Hey Jarvis' });
      return true;
    },
    disable(message = 'Off') {
      handsFreeDisableCalls++;
      handsFreeEnabled = false;
      handsFreeState = 'off';
      handsFreeOptions?.onState?.({ state: 'off', message });
    },
    async waitForDetectorRelease() {},
  };

  let geminiClientCallbacks = null;
  const geminiClientMock = {
    state: 'idle',
    detail: '',
    connected: false,
    holding: false,
    playing: false,
    handsFreeActive: false,
    sessionMode: null,
    sessionChoice: 'conversation',
    activeGoogleSearch: false,
    activePrivateTools: false,
    supportedModels: [GEMINI_LIVE_MODEL_3_8],
    supportedThinkingLevels: [],
    model: GEMINI_LIVE_MODEL_3_8,
    thinkingLevel: 'off',
    get parkedAcknowledged() { return geminiParkedValue; },
    get browserConversationReady() { return geminiBrowserReadyValue; },
    get mode() { return geminiModeValue; },
    setBrowserConversationReady(val) {
      geminiBrowserReadyValue = Boolean(val);
      if (!geminiBrowserReadyValue && !geminiParkedValue) geminiModeValue = 'ptt';
      geminiClientCallbacks?.onState?.(this);
    },
    setCapabilities() {},
    setParkedAcknowledged(val) {
      geminiParkedValue = Boolean(val);
      if (!geminiParkedValue) geminiModeValue = 'ptt';
      geminiClientCallbacks?.onState?.(this);
    },
    setMode(next) {
      geminiModeValue = next;
      geminiClientCallbacks?.onState?.(this);
      return true;
    },
    unlockPlayback() { return true; },
    stop() {
      this.connected = false;
      this.handsFreeActive = false;
      this.sessionMode = null;
      this.state = 'idle';
      geminiClientCallbacks?.onState?.(this);
    },
    start() {
      geminiStartCalls++;
      return false;
    },
    release() {},
    cancel() {},
    targetChanged() {},
    dispose() {},
    isWakeInhibited() { return false; },
    canClaimLocalWake() {
      return geminiParkedValue && geminiModeValue === 'handsfree';
    },
    async onLocalWake() {
      geminiLocalWakeCalls++;
      return true;
    },
  };

  const windowObj = Object.assign(new EventTarget(), {
    isSecureContext,
    innerWidth: 1280,
    innerHeight: 800,
    AudioContext: class {},
    AudioWorkletNode: class {},
    MediaRecorder: class {},
    WebSocket: class {},
    location: { hostname: 'stream.ameshalex.com', protocol: 'https:', pathname: '/', search: '', hash: '' },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
  });

  const context = vm.createContext({
    ORDINARY_BROWSER_CONVERSATION_SEAM,
    detectOrdinaryBrowserHint,
    resolveOrdinaryBrowserVoiceAutostart,
    GEMINI_LIVE_MODEL_3_8,
    GEMINI_LIVE_MODEL_4,
    normalizeGeminiLiveCapabilities,
    isAllowedGeminiFullscreenLocation,
    TESLAMON_WAKE_KEYWORDS,
    normalizeTeslaMonWakeKeywords,
    restoreTeslaMonWakeKeywords,
    stripTeslaMonWakePhrasePrefix,
    teslaMonWakePhraseLabel,
    createGeminiOwnerPlaybackRouter: () => Object.assign(() => {}, {
      clearPendingPrivateQuery() {},
      getPendingPrivateQuery: () => null,
      handlePlaybackToolRequest() {},
    }),
    matchExplicitFullscreenIntent: () => ({ matched: false }),
    isTeslaMonAudiobookResumeCommand: () => false,
    resumeTeslaMonAudiobook: async () => ({ status: 'error' }),
    parseTeslaMonDeviceUrl: () => null,
    parseTeslaMonVideoUrl: () => null,
    interpretTeslaMon: () => ({ error: 'unsupported' }),
    parseTeslaMonVideoPreview: () => null,
    createTeslaMonGeminiFullscreenRouter: () => ({
      setOptIn() {},
      dismissFallback() {},
      revoke() {},
      handleOwnerTurnComplete() {},
    }),
    createTeslaMonGeminiLiveClient: (callbacks) => {
      geminiClientCallbacks = callbacks;
      return geminiClientMock;
    },
    GEMINI_COMMAND_STT_LABEL: 'Gemini STT',
    GEMINI_COMMAND_STT_MODEL_ID: 'gemini-3.5-transcribe-live',
    createTeslaMonGeminiCommandSttCapture: () => ({ start: async () => false, dispose() {} }),
    formatGeminiCommandSttError: () => '',
    createTeslaMonCloudWake: () => ({
      active: false,
      async arm() {
        cloudWakeArmCalls++;
        return true;
      },
      stop() {},
    }),
    createTeslaMonAura: (callbacks) => {
      auraCallbacks = callbacks;
      return {
        open() { return 1; },
        close() {},
        get active() { return false; },
        get phase() { return 'standby'; },
        setPhase() {},
        setStatus() {},
        setVoiceControls(controls) { auraControls = controls; },
        setCommandPreview() {},
        attachToFullscreen() {},
        destroy() {},
      };
    },
    createTeslaMonCommandPreviewView: () => () => {},
    createTeslaMonCommandPreview: () => ({ active: null, cancel() {}, update() {} }),
    createTeslaMonAutoSend: () => ({ cancel() {}, changed() {}, flush() {}, dispose() {} }),
    createTeslaMonCapture: () => ({ start: async () => false, release() {}, cancel() {}, dispose() {} }),
    createTeslaMonSilenceMonitor: () => ({ start: async () => false, stop() {} }),
    bindTeslaMonCaptureButton: () => ({ targetChanged() {}, dispose() {} }),
    createTeslaMonHandsFree: (options) => {
      handsFreeOptions = options;
      return handsFreeMock;
    },
    createTeslaMonLocalPlayer: () => ({ ready: true }),
    createTeslaMonLocalStt: () => ({
      getState: () => ({ selectedModelId: 'whisper-tiny.en', selectedModel: { label: 'Whisper Tiny' } }),
      dispose() {},
      cancelPending() {},
    }),
    getTeslaMonPetMotion: () => 'sitting',
    shouldDismissTeslaMon: () => false,
    document,
    window: windowObj,
    innerWidth: 1280,
    innerHeight: 800,
    location: windowObj.location,
    history: { state: null, replaceState() {} },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, val) => storage.set(key, String(val)),
      removeItem: (key) => storage.delete(key),
    },
    navigator: {
      userAgent,
      permissions,
      mediaDevices: {
        async getUserMedia() {
          getUserMediaCalls++;
          return { getTracks: () => [], getAudioTracks: () => [] };
        },
      },
    },
    URL,
    URLSearchParams,
    AbortController,
    Event,
    MutationObserver: class { observe() {} disconnect() {} },
    Worker: class {},
    WebAssembly,
    AudioContext: windowObj.AudioContext,
    AudioWorkletNode: windowObj.AudioWorkletNode,
    MediaRecorder: windowObj.MediaRecorder,
    WebSocket: windowObj.WebSocket,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    performance: { now: () => Date.now() },
    getComputedStyle: () => ({ getPropertyValue: () => '0' }),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    fetch: async (url) => {
      fetchCalls.push(url);
      if (url === '/api/teslamon/capabilities') {
        if (!capabilitiesOk) {
          return {
            ok: false,
            status: capabilitiesStatus,
            json: async () => ({ status: 'failed', code: 'signed_access_required' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'ok',
            codexAvailable,
            geminiLiveAvailable,
            geminiLiveGoogleSearchAvailable: false,
            geminiLiveBrowserConversationAvailable,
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
            geminiCommandSttAvailable,
          }),
        };
      }
      throw new Error(`Unexpected fetch in offline/local standby test: ${url}`);
    },
  });
  context.globalThis = context;

  vm.runInContext(petSource, context, { filename: 'teslamon-pet.js' });
  await flush();

  return {
    $,
    document,
    window: windowObj,
    fetchCalls,
    permissionQueries,
    geminiClient: geminiClientMock,
    get handsFreeOptions() { return handsFreeOptions; },
    get handsFreeEnableCalls() { return handsFreeEnableCalls; },
    get handsFreeDisableCalls() { return handsFreeDisableCalls; },
    get handsFreeEnabled() { return handsFreeEnabled; },
    get cloudWakeArmCalls() { return cloudWakeArmCalls; },
    get geminiLocalWakeCalls() { return geminiLocalWakeCalls; },
    get geminiStartCalls() { return geminiStartCalls; },
    get getUserMediaCalls() { return getUserMediaCalls; },
    get auraControls() { return auraControls; },
    get auraCallbacks() { return auraCallbacks; },
  };
}

// --- Pure helper unit tests ---

test('detectOrdinaryBrowserHint classifies ordinary browsers vs Tesla, vehicle, embedded, and unknown', () => {
  assert.deepEqual(
    detectOrdinaryBrowserHint({ navigatorObj: { userAgent: DESKTOP_CHROME_UA }, windowObj: { isSecureContext: true } }),
    { isOrdinaryBrowser: true, classification: 'ordinary' },
  );
  assert.deepEqual(
    detectOrdinaryBrowserHint({ navigatorObj: { userAgent: MOBILE_SAFARI_UA }, windowObj: { isSecureContext: true } }),
    { isOrdinaryBrowser: true, classification: 'ordinary' },
  );
  assert.deepEqual(
    detectOrdinaryBrowserHint({ navigatorObj: { userAgent: TESLA_UA }, windowObj: { isSecureContext: true } }),
    { isOrdinaryBrowser: false, classification: 'tesla' },
  );
  assert.deepEqual(
    detectOrdinaryBrowserHint({
      navigatorObj: { userAgent: 'Mozilla/5.0 (Linux; Android 13; Android Automotive) Chrome/120.0' },
      windowObj: { isSecureContext: true },
    }),
    { isOrdinaryBrowser: false, classification: 'vehicle' },
  );
  assert.deepEqual(
    detectOrdinaryBrowserHint({ navigatorObj: { userAgent: '' }, windowObj: { isSecureContext: true } }),
    { isOrdinaryBrowser: false, classification: 'unknown' },
  );
  assert.deepEqual(
    detectOrdinaryBrowserHint({ navigatorObj: { userAgent: DESKTOP_CHROME_UA }, windowObj: { isSecureContext: false } }),
    { isOrdinaryBrowser: false, classification: 'unknown' },
  );
  assert.equal(ORDINARY_BROWSER_CONVERSATION_SEAM.implemented, true);
  assert.equal(ORDINARY_BROWSER_CONVERSATION_SEAM.scope, 'browser_conversation');
  assert.equal(ORDINARY_BROWSER_CONVERSATION_SEAM.privateToolsAllowed, false);
  assert.equal(ORDINARY_BROWSER_CONVERSATION_SEAM.requiresDistinctServerScope, true);
});

test('normalizeMicPermissionState accepts only known states and fails closed to unknown', () => {
  assert.deepEqual(MIC_PERMISSION_STATES, ['granted', 'prompt', 'denied', 'unknown']);
  assert.equal(normalizeMicPermissionState('granted'), 'granted');
  assert.equal(normalizeMicPermissionState('prompt'), 'prompt');
  assert.equal(normalizeMicPermissionState('denied'), 'denied');
  for (const invalid of ['GRANTED', 'allowed', '', null, undefined, 1, true, {}]) {
    assert.equal(normalizeMicPermissionState(invalid), 'unknown');
  }
});

test('queryRememberedMicPermission reads microphone permission without requesting mic access', async () => {
  for (const state of ['granted', 'prompt', 'denied']) {
    const fixture = createAutostartFixture({ permissionState: state });
    const result = await queryRememberedMicPermission({ permissions: fixture.input.permissions });
    assert.equal(result, state);
    assert.deepEqual(fixture.permissionQueries, [{ name: 'microphone' }]);
    assert.equal(fixture.getUserMediaCalls, 0);
  }

  assert.equal(await queryRememberedMicPermission(), 'unknown');
  assert.equal(await queryRememberedMicPermission({ permissions: {} }), 'unknown');

  const rejected = createAutostartFixture({ rejectPermissions: true });
  assert.equal(
    await queryRememberedMicPermission({ permissions: rejected.input.permissions }),
    'unknown',
  );
});

test('evaluateOrdinaryBrowserVoiceAutostart allows only when all explicit conditions pass', () => {
  const decision = evaluateOrdinaryBrowserVoiceAutostart({
    authenticated: true,
    ordinaryBrowserContext: true,
    tabVisible: true,
    explicitOff: false,
    explicitStop: false,
    micPermission: 'granted',
  });

  assert.deepEqual(decision, {
    allow: true,
    reason: 'ready',
    micPermission: 'granted',
    mode: 'local_wake_standby',
    cloudAudioOnLoad: false,
    setsParkedAcknowledged: false,
  });
  assert.equal(Object.isFrozen(decision), true);
});

test('evaluateOrdinaryBrowserVoiceAutostart fails closed on missing or non-boolean inputs', () => {
  assert.equal(evaluateOrdinaryBrowserVoiceAutostart().allow, false);
  assert.equal(evaluateOrdinaryBrowserVoiceAutostart(null).allow, false);

  const base = {
    authenticated: true,
    ordinaryBrowserContext: true,
    tabVisible: true,
    explicitOff: false,
    explicitStop: false,
    micPermission: 'granted',
  };

  assert.equal(evaluateOrdinaryBrowserVoiceAutostart({ ...base, authenticated: 'true' }).reason, 'auth_required');
  assert.equal(evaluateOrdinaryBrowserVoiceAutostart({ ...base, ordinaryBrowserContext: 1 }).reason, 'ordinary_context_required');
  assert.equal(evaluateOrdinaryBrowserVoiceAutostart({ ...base, tabVisible: 'yes' }).reason, 'tab_hidden');
  assert.equal(evaluateOrdinaryBrowserVoiceAutostart({ ...base, explicitOff: undefined }).reason, 'explicit_off');
  assert.equal(evaluateOrdinaryBrowserVoiceAutostart({ ...base, explicitStop: null }).reason, 'explicit_stop');
});

test('resolveOrdinaryBrowserVoiceAutostart short-circuits before querying permissions when guards fail', async () => {
  const blockedCases = [
    { name: 'unauthenticated', overrides: { authenticated: false }, reason: 'auth_required' },
    { name: 'vehicle or unknown context', overrides: { ordinaryBrowserContext: false }, reason: 'ordinary_context_required' },
    { name: 'hidden tab', overrides: { tabVisible: false }, reason: 'tab_hidden' },
    { name: 'explicit Off', overrides: { explicitOff: true }, reason: 'explicit_off' },
    { name: 'explicit Stop', overrides: { explicitStop: true }, reason: 'explicit_stop' },
  ];

  for (const scenario of blockedCases) {
    const fixture = createAutostartFixture(scenario.overrides);
    const result = await resolveOrdinaryBrowserVoiceAutostart(fixture.input);
    assert.equal(result.allow, false, scenario.name);
    assert.equal(result.reason, scenario.reason, scenario.name);
    assert.equal(fixture.permissionQueries.length, 0, `${scenario.name} should not query permissions`);
    assert.equal(fixture.getUserMediaCalls, 0, scenario.name);
  }
});

// --- Focused synthetic teslamon-pet.js integration tests ---

test('ordinary desktop/mobile browser enters Local Standby on load with Disconnect, no Park/Talk tap, and zero cloud audio', async () => {
  for (const ua of [DESKTOP_CHROME_UA, MOBILE_SAFARI_UA]) {
    const app = await createPetIntegrationFixture({ userAgent: ua, voiceMode: 'gemini', permissionState: 'granted' });

    assert.deepEqual(app.fetchCalls, ['/api/teslamon/capabilities']);
    assert.deepEqual(app.permissionQueries, [{ name: 'microphone' }]);
    assert.equal(app.handsFreeEnableCalls, 1);
    assert.equal(app.handsFreeEnabled, true);
    assert.equal(app.cloudWakeArmCalls, 0);
    assert.equal(app.geminiLocalWakeCalls, 0);
    assert.equal(app.geminiStartCalls, 0);
    assert.equal(app.geminiClient.parkedAcknowledged, false);
    assert.equal(app.$('#tmGeminiParked').checked, false);

    // Explicitly exposes 'Local Standby' (not 'Connected') and visible 'Disconnect'
    assert.equal(app.$('#tmGeminiBadge').textContent, 'Local Standby');
    assert.equal(app.$('#tmGeminiBadge').dataset.state, 'local_standby');
    assert.equal(app.$('#tmGeminiLive').dataset.localStandby, 'true');
    assert.equal(app.$('#tmGeminiStop').textContent, 'Disconnect');
    assert.equal(app.$('#tmGeminiStop').disabled, false);
    assert.equal(app.auraControls.micLabel, 'Disconnect');
    assert.equal(app.auraControls.micDisabled, false);
    assert.equal(app.$('#tmGeminiCloudNotice').hidden, true);

    // Local wake triggers the seam without opening cloud Live or setting parkedAcknowledged
    assert.equal(app.handsFreeOptions.shouldHandoffWake({ keyword: 'hey_jarvis' }), true);
    let trackStopped = 0;
    const seamResult = app.handsFreeOptions.onWakeHandoff({
      keyword: 'hey_jarvis',
      stream: { getTracks: () => [{ stop() { trackStopped++; } }] },
    });
    assert.equal(seamResult, false);
    assert.equal(trackStopped, 1);
    assert.equal(app.geminiLocalWakeCalls, 0);
    assert.equal(app.geminiClient.parkedAcknowledged, false);
    assert.match(app.$('#tmGeminiState').textContent, /no cloud audio sent/i);

    // Clicking Disconnect stops local wake and latches explicit stop across visibility changes
    app.$('#tmGeminiStop').click();
    await flush();
    assert.equal(app.handsFreeEnabled, false);
    assert.equal(app.handsFreeDisableCalls, 1);
    assert.equal(app.$('#tmGeminiLive').dataset.localStandby, 'false');

    // Hiding and returning visible must NOT re-arm after explicit Disconnect
    app.document.hidden = true;
    app.document.dispatchEvent(new Event('visibilitychange'));
    app.document.hidden = false;
    app.document.dispatchEvent(new Event('visibilitychange'));
    await flush();
    assert.equal(app.handsFreeEnableCalls, 1);
    assert.equal(app.handsFreeEnabled, false);
  }
});

test('ordinary browser local mode enters Local Standby, tears down on hide, and honors Disconnect', async () => {
  const app = await createPetIntegrationFixture({ userAgent: DESKTOP_CHROME_UA, voiceMode: 'local', permissionState: 'granted' });

  assert.equal(app.handsFreeEnableCalls, 1);
  assert.equal(app.handsFreeEnabled, true);
  assert.equal(app.$('#tmWakeToggle').textContent, 'Disconnect');
  assert.equal(app.auraControls.micLabel, 'Disconnect');
  assert.equal(app.cloudWakeArmCalls, 0);
  assert.equal(app.geminiClient.parkedAcknowledged, false);

  // Hiding tab immediately tears down mic without latching explicit stop
  app.document.hidden = true;
  app.document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  assert.equal(app.handsFreeEnabled, false);

  // Returning to foreground re-arms local standby when not explicitly stopped
  app.document.hidden = false;
  app.document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  assert.equal(app.handsFreeEnableCalls, 2);
  assert.equal(app.handsFreeEnabled, true);

  // Explicit Disconnect latches off
  app.$('#tmWakeToggle').click();
  await flush();
  assert.equal(app.handsFreeEnabled, false);
  app.document.hidden = true;
  app.document.dispatchEvent(new Event('visibilitychange'));
  app.document.hidden = false;
  app.document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  assert.equal(app.handsFreeEnableCalls, 2);
});

test('autostart never prompts for mic permission when remembered permission is prompt, denied, rejected, or missing', async () => {
  const cases = [
    { name: 'prompt', opts: { permissionState: 'prompt' } },
    { name: 'denied', opts: { permissionState: 'denied' } },
    { name: 'rejected', opts: { rejectPermissions: true } },
    { name: 'missing API', opts: { omitPermissions: true } },
  ];

  for (const scenario of cases) {
    const app = await createPetIntegrationFixture({
      userAgent: DESKTOP_CHROME_UA,
      voiceMode: 'gemini',
      ...scenario.opts,
    });
    assert.equal(app.handsFreeEnableCalls, 0, scenario.name);
    assert.equal(app.getUserMediaCalls, 0, scenario.name);
    assert.equal(app.cloudWakeArmCalls, 0, scenario.name);
    assert.equal(app.geminiClient.parkedAcknowledged, false, scenario.name);
    assert.equal(app.$('#tmGeminiLive').dataset.localStandby, 'false', scenario.name);
  }
});

test('Tesla and unknown/ambiguous browsers preserve existing parked UI and never autostart', async () => {
  for (const ua of [TESLA_UA, '', 'CustomEmbeddedClient/1.0', 'Mozilla/5.0 (SmartTV; Tizen 7.0) AppleWebKit/537.36']) {
    const app = await createPetIntegrationFixture({
      userAgent: ua,
      voiceMode: 'gemini',
      permissionState: 'granted',
    });
    assert.equal(app.handsFreeEnableCalls, 0, `UA=${ua}`);
    assert.equal(app.permissionQueries.length, 0, `UA=${ua}`);
    assert.equal(app.cloudWakeArmCalls, 0, `UA=${ua}`);
    assert.equal(app.geminiClient.parkedAcknowledged, false, `UA=${ua}`);
    assert.equal(app.$('#tmGeminiStop').textContent, 'Stop', `UA=${ua}`);
    assert.equal(app.$('#tmGeminiStop').disabled, true, `UA=${ua}`);
    assert.equal(app.auraControls.micLabel, 'Start Gemini (parked)', `UA=${ua}`);
  }
});

test('explicit Off, disabled TeslaMon, and unauthenticated capabilities never autostart or query permissions', async () => {
  const offApp = await createPetIntegrationFixture({ userAgent: DESKTOP_CHROME_UA, voiceMode: 'off', permissionState: 'granted' });
  assert.equal(offApp.handsFreeEnableCalls, 0);
  assert.equal(offApp.permissionQueries.length, 0);

  const disabledApp = await createPetIntegrationFixture({ userAgent: DESKTOP_CHROME_UA, voiceMode: 'gemini', disabled: true, permissionState: 'granted' });
  assert.equal(disabledApp.handsFreeEnableCalls, 0);
  assert.equal(disabledApp.permissionQueries.length, 0);

  const unauthApp = await createPetIntegrationFixture({
    userAgent: DESKTOP_CHROME_UA,
    voiceMode: 'gemini',
    permissionState: 'granted',
    capabilitiesOk: false,
    capabilitiesStatus: 401,
  });
  assert.equal(unauthApp.handsFreeEnableCalls, 0);
  assert.equal(unauthApp.permissionQueries.length, 0);
  assert.equal(unauthApp.geminiClient.parkedAcknowledged, false);
});

// --- Browser conversation client wiring, off/hidden race, and parked handshake preservation ---

function createFakeClientWsEnv() {
  const sockets = [];
  class FakeWS {
    static OPEN = 1;
    constructor(url, protocol) {
      this.url = url;
      this.protocol = protocol;
      this.readyState = 0;
      this.binaryType = "";
      this.sent = [];
      this.closed = false;
      this.closeArgs = null;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(data) { this.sent.push(typeof data === "string" ? JSON.parse(data) : data); }
    emitJson(payload) { this.onmessage?.({ data: JSON.stringify(payload) }); }
    close(code, reason) { this.closed = true; this.closeArgs = { code, reason }; this.readyState = 3; }
  }
  class FakeAudioContext {
    sampleRate = 16000;
    state = "running";
    currentTime = 0;
    destination = {};
    audioWorklet = { async addModule() {} };
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, disconnect() {} }; }
    createBuffer() { return { getChannelData: () => new Float32Array(1) }; }
    async resume() {}
    async close() { this.state = "closed"; }
  }
  class FakeWorkletNode {
    port = { onmessage: null, postMessage() {} };
    connect() {}
    disconnect() {}
  }
  return { sockets, FakeWS, FakeAudioContext, FakeWorkletNode };
}

function makeFakeMicStream() {
  const track = {
    kind: "audio",
    readyState: "live",
    stops: 0,
    listeners: new Map(),
    addEventListener(evt, fn) { this.listeners.set(evt, fn); },
    removeEventListener(evt) { this.listeners.delete(evt); },
    stop() { this.stops++; this.readyState = "ended"; },
  };
  return {
    track,
    stream: {
      getTracks: () => [track],
      getAudioTracks: () => [track],
      clone: () => makeFakeMicStream().stream,
    },
  };
}

test("ordinary browser local wake connects ONLY browser_conversation signed scope with zero page-load cloud audio", async () => {
  const env = createFakeClientWsEnv();
  const sessionRequests = [];
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const client = createTeslaMonGeminiLiveClient({
    documentObj: doc,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      sessionRequests.push({ url, body });
      return {
        ok: true, status: 200,
        json: async () => ({
          status: "ok", ticket: "a".repeat(43),
          socketPath: "/api/teslamon/gemini-live", subprotocol: "teslamon-gemini-live.v1",
          sessionScope: "browser_conversation", mode: "handsfree",
          googleSearch: false, privateTools: false,
          capabilities: { haRead: false, haLightWrite: false, teslaRead: false, obsidianRead: false, playbackEnabled: false, fullscreenEnabled: false },
        }),
      };
    },
    WebSocketImpl: env.FakeWS,
    AudioContextImpl: env.FakeAudioContext,
    AudioWorkletNodeImpl: env.FakeWorkletNode,
    canStart: () => !doc.hidden,
  });
  client.setCapabilities({
    models: [GEMINI_LIVE_MODEL_3_8], defaultModel: GEMINI_LIVE_MODEL_3_8,
    privateToolsProtocol: true, privateToolsAvailable: true,
    playbackEnabled: true, fullscreenEnabled: true, browserConversationAvailable: true,
  });
  client.setBrowserConversationReady(true);
  client.setMode("handsfree");
  assert.equal(client.parkedAcknowledged, false);
  assert.equal(client.browserConversationReady, true);
  assert.equal(sessionRequests.length, 0);
  assert.equal(env.sockets.length, 0);
  assert.equal(client.canClaimLocalWake({ keyword: "hey_jarvis" }), true);
  const { stream, track } = makeFakeMicStream();
  const wakePromise = client.onLocalWake({ keyword: "hey_jarvis", stream });
  await flush(8);
  assert.equal(sessionRequests.length, 1);
  assert.deepEqual(sessionRequests[0].body, { sessionScope: "browser_conversation", mode: "handsfree", model: GEMINI_LIVE_MODEL_3_8 });
  assert.equal("parkedAcknowledged" in sessionRequests[0].body, false);
  assert.equal("privateTools" in sessionRequests[0].body, false);
  assert.equal(env.sockets.length, 1);
  assert.deepEqual(env.sockets[0].sent[0], { type: "auth", ticket: "a".repeat(43), sessionScope: "browser_conversation" });
  env.sockets[0].emitJson({
    type: "ready", sessionId: "gl_" + "1".repeat(32),
    sessionScope: "browser_conversation", mode: "handsfree",
    googleSearch: false, privateTools: false,
    capabilities: { haRead: false, haLightWrite: false, teslaRead: false, obsidianRead: false, playbackEnabled: false, fullscreenEnabled: false },
  });
  await flush(8);
  assert.equal(client.connected, true);
  assert.equal(client.sessionScope, "browser_conversation");
  assert.equal(client.parkedAcknowledged, false);
  assert.equal(client.activePrivateTools, false);
  assert.equal(client.activePlayback, false);
  assert.equal(client.activeFullscreen, false);
  client.setBrowserConversationReady(false);
  await wakePromise;
  assert.equal(client.connected, false);
  assert.equal(track.stops >= 1, true);
});

test("off/hidden race during browser_conversation wake connect aborts cleanly with zero lingering session or mic", async () => {
  for (const raceKind of ["hidden", "off"]) {
    const env = createFakeClientWsEnv();
    const doc = Object.assign(new EventTarget(), { hidden: false });
    let resolveFetch;
    const fetchPromise = new Promise((resolve) => { resolveFetch = resolve; });
    const client = createTeslaMonGeminiLiveClient({
      documentObj: doc,
      locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
      fetchImpl: () => fetchPromise,
      WebSocketImpl: env.FakeWS,
      AudioContextImpl: env.FakeAudioContext,
      AudioWorkletNodeImpl: env.FakeWorkletNode,
      canStart: () => !doc.hidden,
    });
    client.setCapabilities({ models: [GEMINI_LIVE_MODEL_3_8], defaultModel: GEMINI_LIVE_MODEL_3_8, browserConversationAvailable: true });
    client.setBrowserConversationReady(true);
    client.setMode("handsfree");
    const { stream, track } = makeFakeMicStream();
    const wakePromise = client.onLocalWake({ keyword: "hey_jarvis", stream });
    await flush(4);
    if (raceKind === "hidden") {
      doc.hidden = true;
      doc.dispatchEvent(new Event("visibilitychange"));
      client.setBrowserConversationReady(false);
    } else {
      client.setBrowserConversationReady(false);
    }
    resolveFetch({
      ok: true, status: 200,
      json: async () => ({
        status: "ok", ticket: "b".repeat(43),
        socketPath: "/api/teslamon/gemini-live", subprotocol: "teslamon-gemini-live.v1",
        sessionScope: "browser_conversation", mode: "handsfree",
        googleSearch: false, privateTools: false,
        capabilities: { playbackEnabled: false, fullscreenEnabled: false },
      }),
    });
    await wakePromise;
    assert.equal(client.handsFreeActive, false, raceKind);
    assert.equal(env.sockets.length, 0, raceKind + " must not open WS after race");
    assert.equal(client.connected, false, raceKind);
    assert.equal(client.parkedAcknowledged, false, raceKind);
    assert.equal(track.stops >= 1, true, raceKind + " must stop mic track");
  }
});

test("old Park handshake remains unchanged with parkedAcknowledged: true", async () => {
  const env = createFakeClientWsEnv();
  const sessionRequests = [];
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const client = createTeslaMonGeminiLiveClient({
    documentObj: doc,
    locationObj: { protocol: "https:", host: "stream.ameshalex.com" },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      sessionRequests.push({ url, body });
      return {
        ok: true, status: 200,
        json: async () => ({
          status: "ok", ticket: "c".repeat(43),
          socketPath: "/api/teslamon/gemini-live", subprotocol: "teslamon-gemini-live.v1",
          sessionScope: "parked", mode: "handsfree",
          googleSearch: false, privateTools: true,
          capabilities: { haRead: true, haLightWrite: true, teslaRead: true, obsidianRead: true, playbackEnabled: true, fullscreenEnabled: true },
        }),
      };
    },
    WebSocketImpl: env.FakeWS,
    AudioContextImpl: env.FakeAudioContext,
    AudioWorkletNodeImpl: env.FakeWorkletNode,
    canStart: () => !doc.hidden,
  });
  client.setCapabilities({
    models: [GEMINI_LIVE_MODEL_3_8], defaultModel: GEMINI_LIVE_MODEL_3_8,
    privateToolsProtocol: true, privateToolsAvailable: true, lightWriteAvailable: true,
    playbackEnabled: true, fullscreenEnabled: true, browserConversationAvailable: true,
  });
  client.setParkedAcknowledged(true);
  client.setMode("handsfree");
  const { stream } = makeFakeMicStream();
  const wakePromise = client.onLocalWake({ keyword: "hey_jarvis", stream });
  await flush(8);
  assert.equal(sessionRequests.length, 1);
  assert.deepEqual(sessionRequests[0].body, { parkedAcknowledged: true, privateTools: true, mode: "handsfree", model: GEMINI_LIVE_MODEL_3_8 });
  assert.equal("sessionScope" in sessionRequests[0].body, false);
  assert.equal(env.sockets.length, 1);
  assert.deepEqual(env.sockets[0].sent[0], { type: "auth", ticket: "c".repeat(43), parkedAcknowledged: true });
  env.sockets[0].emitJson({
    type: "ready", sessionId: "gl_" + "2".repeat(32),
    sessionScope: "parked", mode: "handsfree", googleSearch: false, privateTools: true,
    capabilities: { haRead: true, haLightWrite: true, teslaRead: true, obsidianRead: true, playbackEnabled: true, fullscreenEnabled: true },
  });
  await flush(8);
  assert.equal(client.connected, true);
  assert.equal(client.sessionScope, "parked");
  assert.equal(client.parkedAcknowledged, true);
  assert.equal(client.activePrivateTools, true);
  assert.equal(client.activePlayback, true);
  assert.equal(client.activeFullscreen, true);
  client.setParkedAcknowledged(false);
  await wakePromise;
});

test("teslamon-pet ordinary browser hands off local wake to browser_conversation when advertised", async () => {
  const app = await createPetIntegrationFixture({
    userAgent: DESKTOP_CHROME_UA, voiceMode: "gemini",
    permissionState: "granted", geminiLiveBrowserConversationAvailable: true,
  });
  assert.equal(app.handsFreeEnableCalls, 1);
  assert.equal(app.cloudWakeArmCalls, 0);
  assert.equal(app.geminiLocalWakeCalls, 0);
  assert.equal(app.geminiClient.parkedAcknowledged, false);
  assert.equal(app.geminiClient.browserConversationReady, true);
  const { stream } = makeFakeMicStream();
  const handoffOk = await app.handsFreeOptions.onWakeHandoff({
    keyword: "hey_jarvis", signal: new AbortController().signal, stream,
  });
  assert.equal(handoffOk, true);
  assert.equal(app.geminiLocalWakeCalls, 1);
  assert.equal(app.geminiClient.parkedAcknowledged, false);
  app.$("#tmGeminiStop").click();
  await flush();
  assert.equal(app.geminiClient.browserConversationReady, false);
  assert.equal(app.handsFreeEnabled, false);
});
