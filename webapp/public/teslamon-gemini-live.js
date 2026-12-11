import { playbackSpeechPcm24k } from './teslamon-playback-speech.js?v=20261208-aura-playback-feedback';
// Parked-only Gemini Live voice client (push-to-talk and local-wake hands-free) for TeslaMon.
// Reuses TeslaMon's microphone constraints, streams 16 kHz mono PCM16LE only
// during active turns, plays 24 kHz mono PCM16LE replies, and stores nothing
// persistently (no audio logs, no localStorage history, no API keys in browser).
import { requestTeslaMicrophone } from './teslamon-capture.js?v=20261204-command-preview';
import {
  DEFAULT_ALLOWED_STREAMER_ORIGINS,
  DEFAULT_FALLBACK_TTL_MS,
  createTeslaMonGeminiFullscreenController,
  matchExplicitFullscreenIntent,
} from './teslamon-gemini-fullscreen.js';

export { DEFAULT_ALLOWED_STREAMER_ORIGINS as GEMINI_FULLSCREEN_ALLOWED_ORIGINS };
export const GEMINI_LIVE_INPUT_RATE = 16000;
export const GEMINI_LIVE_OUTPUT_RATE = 24000;
export const GEMINI_LIVE_SESSION_ENDPOINT = '/api/teslamon/gemini-live/session';
export const GEMINI_LIVE_MODES = Object.freeze(['ptt', 'handsfree']);
export const GEMINI_LIVE_MODEL_3_8 = 'models/gemini-3.8-live';
export const GEMINI_LIVE_MODEL_4 = 'models/gemini-4-live';
const LIVE_MODELS = [GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4];
const THINKING_LEVELS = ['off', 'low', 'medium', 'high'];

export function normalizeGeminiLiveCapabilities(capabilities) {
  const allowed = (values, known) => Object.freeze(known.filter(value =>
    Array.isArray(values) && values.includes(value)));
  const models = allowed(capabilities?.models, LIVE_MODELS);
  const allowsThinking = models.includes(GEMINI_LIVE_MODEL_4) &&
    (!Array.isArray(capabilities?.thinkingModels) || capabilities.thinkingModels.includes(GEMINI_LIVE_MODEL_4));
  const thinkingLevels = allowsThinking
    ? allowed(capabilities?.thinkingLevels, THINKING_LEVELS) : Object.freeze([]);
  const defaultModel = models.includes(capabilities?.defaultModel)
    ? capabilities.defaultModel : models[0] || GEMINI_LIVE_MODEL_3_8;
  const defaultThinkingLevel = defaultModel === GEMINI_LIVE_MODEL_4 &&
    thinkingLevels.includes(capabilities?.defaultThinkingLevel) ? capabilities.defaultThinkingLevel : 'off';
  const privateToolsAvailable = capabilities?.privateToolsAvailable === true;
  const privateToolsProtocol = capabilities?.privateToolsProtocol === true || privateToolsAvailable;
  return Object.freeze({
    models,
    thinkingLevels,
    defaultModel,
    defaultThinkingLevel,
    // Never allow built-in public Google Search when scoped personal tools are available,
    // or when the server does not advertise an explicit non-private tool handshake.
    googleSearchAvailable: privateToolsProtocol && !privateToolsAvailable && capabilities?.googleSearchAvailable === true,
    privateToolsProtocol,
    privateToolsAvailable,
    lightWriteAvailable: privateToolsAvailable && capabilities?.lightWriteAvailable === true,
    playbackEnabled: privateToolsProtocol && capabilities?.playbackEnabled === true,
    fullscreenEnabled: capabilities?.fullscreenEnabled === true,
    browserConversationAvailable: capabilities?.browserConversationAvailable === true,
  });
}
export const GEMINI_LIVE_WAKE_COOLDOWN_MS = 800;
export const GEMINI_LIVE_HANDSFREE_FOLLOWUP_DELAY_MS = 250;
const DEFAULT_WORKLET_URL = '/teslamon-gemini-live-worklet.js?v=20261209-aura-session';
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
const LIVE_SOCKET_PATH = '/api/teslamon/gemini-live';
const ACTION_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const LIGHT_LABEL = /^[\p{L}\p{N} '\-]{2,60}$/u;
const ACTION_FIELDS = ['type', 'token', 'turnId', 'tool', 'label', 'command', 'countdownMs', 'expiresAt'];
const PLAYBACK_TOOL_NAME = 'play_youtube_video';
const PLAYBACK_CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const PLAYBACK_REQUEST_FIELDS = ['type', 'callId', 'turnId', 'tool', 'query', 'searchOnly', 'expiresAt'];
const PLAYBACK_CLIENT_STATUSES = new Set([
  'candidate_ready', 'choices_ready', 'confirmation_required',
  'playing', 'needs_user_gesture', 'no_results', 'cancelled', 'failed',
]);

const ERROR_MESSAGES = Object.freeze({
  gemini_live_disabled: 'Gemini Live is not enabled on this server.',
  parked_acknowledgment_required: 'Confirm you are parked before using Gemini Live.',
  invalid_session_options: 'Invalid Gemini Live session options.',
  google_search_disabled: 'Google Search grounding is disabled on this server.',
  private_tools_unavailable: 'Private tools are unavailable for this account or session.',
  owner_authorization_required: 'Owner sign-in is required for browser conversation.',
  private_tools_forbidden_in_browser_scope: 'Private tools are unavailable in ordinary browser mode.',
  private_tools_web_search_conflict: 'Choose either private tools or public Google Search.',
  session_options_mismatch: 'The server could not start Gemini Live with the selected session tools.',
  signed_access_required: 'Sign in with Cloudflare Access before using Gemini Live.',
  session_busy: 'Another Gemini Live session is already active.',
  rate_limited: 'Too many Gemini Live requests. Wait a moment and try again.',
  access_expired: 'Your session expired. Reload the page to sign in again.',
  api_key_unavailable: 'Gemini Live API key is not configured on the Mac server.',
  api_key_invalid: 'Gemini Live API key on the Mac server is invalid.',
  upstream_setup_timeout: 'Gemini Live did not finish starting in time.',
  upstream_setup_failed: 'Could not initialize Gemini Live session.',
  upstream_connect_failed: 'Could not connect to Gemini Live.',
  upstream_error: 'Gemini Live provider connection failed.',
  upstream_closed: 'Gemini Live provider disconnected.',
  upstream_closing: 'Gemini Live provider ended the session.',
  upstream_unavailable: 'Gemini Live connection is no longer open.',
  response_timeout: 'Gemini Live did not respond in time.',
  unexpected_binary_frame: 'Gemini Live lost audio sync. Tap Talk to retry.',
  invalid_pcm_frame: 'Gemini Live received invalid microphone audio. Tap Talk to retry.',
  invalid_turn_state: 'Gemini Live lost track of the voice turn. Tap Talk to retry.',
  unsupported_tool_call: 'Gemini Live attempted an unsupported action and was stopped.',
  idle_timeout: 'Session closed after inactivity.',
  inactivity_timeout: 'Hands-free session closed after inactivity.',
  max_session_duration_reached: 'Session reached the time limit and closed.',
  max_turns_reached: 'Session reached the turn limit and closed.',
  max_search_turns_reached: 'Session reached the Google Search turn limit and closed.',
  max_input_audio_reached: 'Session reached the audio limit and closed.',
  max_output_audio_reached: 'Session reached the reply audio limit and closed.',
  playback_followup_ended: 'Gemini Live closed after the playback follow-up timed out.',
  max_turn_duration_reached: 'Reached the 20-second turn limit; waiting for reply…',
  max_turn_audio_reached: 'Reached the turn audio limit; waiting for reply…',
  connect_timeout: 'Timed out connecting to Gemini Live.',
  network_disconnected: 'The connection to the voice relay was lost. Tap Talk to retry.',
  client_send_failed: 'The voice relay could not deliver the reply. Tap Talk to retry.',
  client_backpressure: 'The browser could not keep up with the voice relay. Tap Talk to retry.',
  server_shutdown: 'The voice relay shut down. Tap Talk to retry.',
  mic_unavailable: 'Microphone capture is unavailable in this browser.',
  mic_denied: 'Microphone permission was denied.',
  mic_disconnected: 'Microphone disconnected. Session stopped.',
  audio_unavailable: 'Web Audio playback is unavailable in this browser.',
});

const PRIVATE_TOOL_REJECT_FIELDS = Object.freeze(['type', 'turnId', 'category', 'code']);
const PRIVATE_TOOL_REJECT_MESSAGES = Object.freeze({
  home_light: Object.freeze({
    intent_not_confirmed: 'The light or action did not match what was heard. Say the light or room name and action again.',
    light_transcript_incomplete: 'The full light command wasn’t heard. Say the light or room name and action again.',
    light_requires_clean_turn: 'This turn already used another tool. Say the light command by itself in a new turn.',
    unknown_light_label: 'That light isn’t in your allowed list. Try naming a configured light.',
    unsupported_light_command: 'That light action isn’t supported. Try on, off, brightness, or color.',
    unsupported_light_capability: 'That light doesn’t support that setting. Try on, off, or another allowed option.',
    color_temp_out_of_range: 'That color temperature is out of range for this light. Try a warmer or cooler value.',
    device_unavailable: 'That light is currently unavailable. Try again in a moment.',
    device_change_not_confirmed: 'Couldn’t confirm the light changed. Check the light and try again.',
    lights_partially_applied: 'Reachable lights were verified. Some lights were unavailable and were left alone.',
    action_confirmation_busy: 'Another light confirmation is already open. Confirm or cancel it first.',
    confirmation_expired: 'Light confirmation expired. Ask again if you still want to change it.',
  }),
  obsidian: Object.freeze({
    intent_not_confirmed: 'Note lookup wasn’t confirmed. Ask for one specific Obsidian topic or note.',
    broad_export_forbidden: 'Broad vault exports aren’t allowed. Ask for one specific Obsidian topic.',
    one_tool_call_at_a_time: 'Ask for one Obsidian lookup at a time.',
    note_not_found: 'No matching Obsidian note was found. Try a more specific title or topic.',
    path_not_allowed: 'That Obsidian path isn’t allowed for read-only lookup. Try another note.',
    sensitive_content_blocked: 'That note can’t be read here. Try a non-sensitive Obsidian note.',
    obsidian_export_root_required: 'Read-only Obsidian lookup isn’t configured. Ask again after setup.',
  }),
});

export function formatGeminiLiveMessage(code, fallback = 'Gemini Live request failed.') {
  if (typeof code === 'string' && Object.hasOwn(ERROR_MESSAGES, code)) return ERROR_MESSAGES[code];
  return fallback;
}

export function formatGeminiFullscreenMessage(result) {
  if (!result || typeof result !== 'object') return '';
  if (result.status === 'observed' && result.confirmed === true) {
    if (result.action === 'exit_fullscreen') return 'Exited fullscreen.';
    if (result.fullscreenMode === 'native') return 'Fullscreen active (native).';
    if (result.fullscreenMode === 'in_page') return 'Fullscreen active (in-page).';
    return 'Fullscreen active.';
  }
  if (result.status === 'needs_user_gesture') {
    return result.action === 'exit_fullscreen'
      ? 'Browser requires a tap to exit fullscreen.'
      : 'Browser requires a tap to enter fullscreen.';
  }
  if (result.status === 'unsupported') return 'Fullscreen is unavailable in this player.';
  if (result.status === 'unconfirmed') return 'Could not confirm fullscreen state change.';
  if (result.status === 'failed') return 'Fullscreen request failed.';
  if (result.status === 'rejected') {
    if (result.code === 'user_activation_required' || result.code === 'untrusted_click') {
      return 'Tap the fullscreen button directly to confirm.';
    }
    if (
      result.code === 'signed_in_streamer_required' ||
      result.code === 'unauthorized_origin' ||
      result.code === 'adapter_unavailable'
    ) {
      return 'Fullscreen is only available on the signed-in Streamer tab.';
    }
    if (result.code === 'fallback_expired') {
      return 'Fullscreen tap prompt expired. Ask again if needed.';
    }
  }
  return '';
}

function safeBoolCheck(fn) {
  try {
    return typeof fn === 'function' ? fn() === true : fn === true;
  } catch {
    return false;
  }
}

function normalizeLocationOrigin(locationObj) {
  if (!locationObj || typeof locationObj !== 'object') return '';
  if (typeof locationObj.origin === 'string' && locationObj.origin && locationObj.origin !== 'null') {
    return locationObj.origin.trim().toLowerCase();
  }
  const protocol = typeof locationObj.protocol === 'string' ? locationObj.protocol.trim().toLowerCase() : '';
  const host = typeof locationObj.host === 'string'
    ? locationObj.host.trim().toLowerCase()
    : typeof locationObj.hostname === 'string'
      ? locationObj.hostname.trim().toLowerCase()
      : '';
  if (!protocol || !host) return '';
  return `${protocol}//${host}`;
}

export function isAllowedGeminiFullscreenLocation(
  locationObj = globalThis.location,
  allowedOrigins = DEFAULT_ALLOWED_STREAMER_ORIGINS,
) {
  const origin = normalizeLocationOrigin(locationObj);
  const allowedSet = new Set(
    (Array.isArray(allowedOrigins) ? allowedOrigins : [...(allowedOrigins || [])])
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().toLowerCase()),
  );
  if (!origin || !allowedSet.has(origin)) return false;
  const pathname = typeof locationObj?.pathname === 'string' ? locationObj.pathname : '';
  return pathname === '/' || pathname === '/index.html';
}

export function createTeslaMonGeminiFullscreenRouter({
  locationObj = globalThis.location,
  documentObj = globalThis.document,
  allowedOrigins = DEFAULT_ALLOWED_STREAMER_ORIGINS,
  isVisible = () => documentObj?.hidden !== true,
  isParked = () => false,
  isSignedIn = () => false,
  isSessionActive = () => false,
  getAdapter = () => globalThis.YTStreamerMediaAgent,
  getFullscreenControl = () => globalThis.YTStreamerTeslaMonFullscreen,
  requireFullscreenControl = true,
  verifyAdapter = null,
  getUserActivation = () => globalThis.navigator?.userActivation || null,
  requireUserActivationOnFallback = false,
  fallbackTtlMs = DEFAULT_FALLBACK_TTL_MS,
  now = () => Date.now(),
  onFallbackChange = () => {},
  onResult = () => {},
} = {}) {
  let disposed = false;
  let optIn = false;
  let controller = null;
  let activeSessionId = null;
  let fallbackSnapshot = null;
  const seenTurnIds = new Set();

  function isContextEntitled() {
    return (
      !disposed &&
      optIn &&
      documentObj?.hidden !== true &&
      safeBoolCheck(isVisible) &&
      safeBoolCheck(isParked) &&
      safeBoolCheck(isSignedIn) &&
      isAllowedGeminiFullscreenLocation(locationObj, allowedOrigins)
    );
  }

  function checkGuards({ sessionId = null, requireActiveSession = true } = {}) {
    if (disposed) return { ok: false, code: 'disposed' };
    if (!optIn) return { ok: false, code: 'fullscreen_disabled' };
    if (documentObj?.hidden === true || !safeBoolCheck(isVisible)) {
      return { ok: false, code: 'document_hidden' };
    }
    if (!safeBoolCheck(isParked)) {
      return { ok: false, code: 'parked_acknowledgment_required' };
    }
    if (!safeBoolCheck(isSignedIn)) {
      return { ok: false, code: 'signed_in_streamer_required' };
    }
    if (!isAllowedGeminiFullscreenLocation(locationObj, allowedOrigins)) {
      return { ok: false, code: 'unauthorized_origin' };
    }
    if (requireActiveSession && !safeBoolCheck(() => isSessionActive(sessionId))) {
      return { ok: false, code: 'session_entitlement_lost' };
    }
    return { ok: true };
  }

  function ensureController() {
    if (disposed || !optIn) return null;
    if (controller) return controller;
    controller = createTeslaMonGeminiFullscreenController({
      enabled: true,
      locationObj,
      allowedOrigins,
      isSignedIn: () => isContextEntitled(),
      isEntitled: () => isContextEntitled() && safeBoolCheck(() => isSessionActive(activeSessionId)),
      getAdapter,
      getFullscreenControl,
      requireFullscreenControl,
      verifyAdapter,
      getUserActivation,
      requireUserActivationOnFallback,
      fallbackTtlMs,
      now,
      onFallbackChange: (nextFallback) => {
        fallbackSnapshot = nextFallback;
        try { onFallbackChange(nextFallback); } catch {}
      },
    });
    return controller;
  }

  function revoke(code = 'session_entitlement_lost') {
    activeSessionId = null;
    if (controller) {
      controller.revokeEntitlement(code);
    }
    if (fallbackSnapshot !== null) {
      fallbackSnapshot = null;
      try { onFallbackChange(null); } catch {}
    }
  }

  function setOptIn(value) {
    const next = Boolean(value) && !disposed && isAllowedGeminiFullscreenLocation(locationObj, allowedOrigins);
    if (optIn === next) return optIn;
    optIn = next;
    if (!optIn) {
      revoke('fullscreen_disabled');
      if (controller) {
        const old = controller;
        controller = null;
        old.dispose();
      }
    }
    return optIn;
  }

  function handleOwnerTurnComplete(turnEvent) {
    if (!turnEvent || typeof turnEvent !== 'object') {
      return Promise.resolve(Object.freeze({ status: 'ignored', code: 'invalid_turn_event', confirmed: false }));
    }
    if (turnEvent.role !== undefined && turnEvent.role !== 'user') {
      return Promise.resolve(Object.freeze({ status: 'rejected', code: 'non_owner_role', confirmed: false }));
    }
    const { text, turnId, sessionId, accessExpiresAt } = turnEvent;
    if (typeof text !== 'string' || !text.trim() || typeof turnId !== 'string' || !turnId || typeof sessionId !== 'string' || !sessionId) {
      return Promise.resolve(Object.freeze({ status: 'ignored', code: 'invalid_turn_event', confirmed: false }));
    }

    const guard = checkGuards({ sessionId, requireActiveSession: true });
    if (!guard.ok) {
      if (guard.code !== 'fullscreen_disabled') {
        revoke(guard.code);
      }
      return Promise.resolve(Object.freeze({
        status: guard.code === 'session_entitlement_lost' ? 'cancelled' : 'rejected',
        code: guard.code,
        confirmed: false,
      }));
    }

    if (seenTurnIds.has(turnId)) {
      return Promise.resolve(Object.freeze({ status: 'rejected', code: 'stale_turn', confirmed: false }));
    }
    seenTurnIds.add(turnId);
    if (seenTurnIds.size > 128) {
      const oldest = seenTurnIds.values().next().value;
      seenTurnIds.delete(oldest);
    }

    const match = matchExplicitFullscreenIntent(text);
    if (!match.matched || !match.action) {
      controller?.dismissFallback?.();
      return Promise.resolve(Object.freeze({
        status: 'ignored',
        code: match.reason || 'no_fullscreen_intent',
        confirmed: false,
      }));
    }

    const ctrl = ensureController();
    if (!ctrl) {
      return Promise.resolve(Object.freeze({ status: 'rejected', code: 'fullscreen_disabled', confirmed: false }));
    }

    if (activeSessionId !== sessionId) {
      activeSessionId = sessionId;
      const started = ctrl.beginSession({ sessionId, accessExpiresAt });
      if (!started) {
        activeSessionId = null;
        return Promise.resolve(Object.freeze({ status: 'rejected', code: 'session_entitlement_lost', confirmed: false }));
      }
    }

    if (!ctrl.beginTurn(turnId)) {
      return Promise.resolve(Object.freeze({ status: 'rejected', code: 'turn_rejected', confirmed: false }));
    }

    const recorded = ctrl.recordOwnerTranscript({ turnId, text, finalized: true });
    if (!recorded.ok || recorded.finalized !== true || recorded.authorizedAction !== match.action) {
      return Promise.resolve(Object.freeze({
        status: 'rejected',
        code: recorded.code || 'missing_owner_transcript_intent',
        confirmed: false,
      }));
    }

    return ctrl.handleModelFullscreenTool({
      sessionId,
      turnId,
      callId: `owner-${turnId}`,
      action: match.action,
      args: {},
    }).then((result) => {
      try { onResult(result); } catch {}
      return result;
    });
  }

  function triggerFallback(token, event, { userActivation = null } = {}) {
    if (!event || event.isTrusted !== true) {
      const rejected = Object.freeze({
        status: 'rejected',
        code: 'untrusted_click',
        confirmed: false,
      });
      try { onResult(rejected); } catch {}
      return Promise.resolve(rejected);
    }
    const guard = checkGuards({ sessionId: activeSessionId, requireActiveSession: true });
    if (!guard.ok) {
      revoke(guard.code);
      const rejected = Object.freeze({
        status: guard.code === 'session_entitlement_lost' ? 'cancelled' : 'rejected',
        code: guard.code,
        confirmed: false,
      });
      try { onResult(rejected); } catch {}
      return Promise.resolve(rejected);
    }
    if (!controller) {
      const rejected = Object.freeze({
        status: 'rejected',
        code: 'fullscreen_disabled',
        confirmed: false,
      });
      try { onResult(rejected); } catch {}
      return Promise.resolve(rejected);
    }
    return controller.triggerFallback(token, { userActivation }).then((result) => {
      try { onResult(result); } catch {}
      return result;
    });
  }

  function dismissFallback() {
    controller?.dismissFallback?.();
  }

  function getPendingFallback() {
    return controller ? controller.getPendingFallback() : null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    optIn = false;
    activeSessionId = null;
    if (controller) {
      const old = controller;
      controller = null;
      old.dispose();
    }
    if (fallbackSnapshot !== null) {
      fallbackSnapshot = null;
      try { onFallbackChange(null); } catch {}
    }
  }

  return Object.freeze({
    get optIn() { return optIn; },
    setOptIn,
    handleOwnerTurnComplete,
    triggerFallback,
    dismissFallback,
    getPendingFallback,
    revoke,
    dispose,
  });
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

export function renderGeminiGroundingList(container, payload, { documentObj = container?.ownerDocument || globalThis.document } = {}) {
  if (!container) return false;
  container.textContent = '';
  const safe = sanitizeGeminiGrounding(payload);
  if (!safe || typeof documentObj?.createElement !== 'function') {
    container.hidden = true;
    return false;
  }
  let rendered = false;
  if (safe.queries.length > 0) {
    const queryEl = documentObj.createElement('p');
    queryEl.className = 'tm-gemini-grounding-queries';
    queryEl.textContent = `Searched: ${safe.queries.join(' · ')}`;
    container.appendChild(queryEl);
    rendered = true;
  }
  if (safe.sources.length > 0) {
    const heading = documentObj.createElement('p');
    heading.className = 'tm-gemini-grounding-heading';
    heading.textContent = 'Sources';
    const list = documentObj.createElement('ul');
    list.className = 'tm-gemini-grounding-list';
    if (list.style) {
      list.style.margin = '4px 0 0';
      list.style.paddingLeft = '16px';
    }
    let linkCount = 0;
    for (const source of safe.sources) {
      const href = sanitizeGeminiGroundingUrl(source.url);
      if (!href) continue;
      const item = documentObj.createElement('li');
      const anchor = documentObj.createElement('a');
      anchor.className = 'tm-gemini-grounding-link';
      anchor.href = href;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer nofollow';
      if (typeof anchor.setAttribute === 'function') {
        anchor.setAttribute('referrerpolicy', 'no-referrer');
      } else {
        anchor.referrerPolicy = 'no-referrer';
      }
      if (anchor.style) {
        anchor.style.color = '#8fd3ff';
        anchor.style.textDecoration = 'underline';
      }
      anchor.textContent = source.host && source.title !== source.host
        ? `${source.title} (${source.host})`
        : source.title;
      item.appendChild(anchor);
      list.appendChild(item);
      linkCount += 1;
    }
    if (linkCount > 0) {
      container.appendChild(heading);
      container.appendChild(list);
      rendered = true;
    }
  }
  container.hidden = !rendered;
  return rendered;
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
    reset() {
      position = 0;
      sampleIndex = 0;
      nextOutputAt = 0;
      previous = 0;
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

  function isPlaying() {
    return ctx?.state === 'running' && activeSources.size > 0;
  }

  function notify() {
    try { onPlaybackChange(isPlaying()); } catch {}
  }

  function onContextStateChange() {
    if (ctx?.state !== 'running' && activeSources.size) stopPlayback();
  }

  function ensureContext() {
    if (!ctx) {
      if (typeof AudioContextImpl !== 'function') {
        throw Object.assign(new Error('audio_unavailable'), { code: 'audio_unavailable' });
      }
      ctx = new AudioContextImpl();
      ctx.addEventListener?.('statechange', onContextStateChange);
    }
    return ctx;
  }

  function unlock() {
    try {
      const audioCtx = ensureContext();
      if (audioCtx.state !== 'running' && typeof audioCtx.resume === 'function') {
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
    const audioCtx = ctx;
    if (audioCtx?.state !== 'running') return false;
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
    source.onended = () => {
      activeSources.delete(source);
      try { source.disconnect(); } catch {}
      if (activeSources.size === 0) nextStartTime = 0;
      notify();
    };
    try {
      source.start(startAt);
    } catch {
      source.onended = null;
      try { source.disconnect(); } catch {}
      return false;
    }
    nextStartTime = startAt + audioBuffer.duration;
    activeSources.add(source);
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
    audioCtx?.removeEventListener?.('statechange', onContextStateChange);
    if (audioCtx && typeof audioCtx.close === 'function') {
      try { void Promise.resolve(audioCtx.close()).catch(() => {}); } catch {}
    }
  }

  return Object.freeze({
    unlock,
    enqueue,
    stopPlayback,
    dispose,
    get playing() { return isPlaying(); },
  });
}

function describePlaybackResult(result) {
  switch (result.status) {
    case 'candidate_ready': return 'Video queued. Use the countdown or choose another match.';
    case 'choices_ready': return 'Choose a video on screen.';
    case 'confirmation_required': return 'Confirm on screen to search for the video.';
    case 'needs_user_gesture': return 'Tap on screen to play the video.';
    case 'playing': return 'Video playback started.';
    case 'no_results': return 'No matching video found. Try another title or creator.';
    case 'failed': return result.code === 'lookup_timeout'
      ? 'Video search timed out. Try again.'
      : 'Video search couldn’t complete. Try again.';
    default: return '';
  }
}

function getStreamTracks(stream) {
  try {
    const audioTracks = stream?.getAudioTracks?.();
    if (Array.isArray(audioTracks)) return audioTracks;
    const allTracks = stream?.getTracks?.();
    return Array.isArray(allTracks) ? allTracks : [];
  } catch {
    return [];
  }
}

function hasLiveAudioTrack(stream) {
  const tracks = getStreamTracks(stream);
  return tracks.length > 0 && tracks.some((track) => track && track.readyState !== 'ended');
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
  documentObj = globalThis.document,
  timers = globalThis,
  now = () => Date.now(),
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  wakePostOutputCooldownMs = GEMINI_LIVE_WAKE_COOLDOWN_MS,
  handsFreeFollowupDelayMs = GEMINI_LIVE_HANDSFREE_FOLLOWUP_DELAY_MS,
  canStart = () => true,
  playerFactory = createPcm24kPlayer,
  onState = () => {},
  onTranscript = () => {},
  onPlaybackToolRequest = null,
  onOwnerTurnComplete = () => false,
  shouldDeferHandsFreeFollowup = () => false,
  onTurnInvalidated = () => {},
  onGrounding = () => {},
  onActionConfirmation = () => {},
  onError = () => {},
} = {}) {
  let disposed = false;
  let parkedAcknowledged = false;
  let browserConversationReady = false;
  let mode = 'ptt'; // 'ptt' | 'handsfree'
  let sessionMode = null; // null | 'ptt' | 'handsfree'
  let activeSessionScope = null; // null | 'parked' | 'browser_conversation'
  const isSessionAuthorized = () => parkedAcknowledged || browserConversationReady;
  let connectingMode = null;
  let activeGoogleSearch = false;
  let activePrivateTools = false;
  let activeLightWrite = false;
  let activePlayback = false;
  let activeFullscreen = false;
  let capabilities = normalizeGeminiLiveCapabilities();
  let model = GEMINI_LIVE_MODEL_3_8;
  let thinkingLevel = 'off';
  let modelPreference = null;
  let thinkingPreference = null;
  let state = 'idle'; // idle | connecting | ready | listening | responding | error
  let detail = '';
  let playbackRetry = null;
  let privateToolRetry = null;
  let playbackFeedback = '';
  let ws = null;
  let wsReady = false;
  let connectPromise = null;
  let abortConnect = null;
  let connectTimer = null;
  let turnTimer = null;
  let followupTimer = null;
  let limits = {
    maxTurnAudioMs: DEFAULT_MAX_TURN_AUDIO_MS,
    maxClientFrameBytes: DEFAULT_MAX_CLIENT_FRAME_BYTES,
  };
  let holding = false;
  let pressToken = 0;
  let sessionToken = 0;
  let activeSessionId = null;
  let activeSessionExpiresAt = 0;
  let lastServerTurnId = null;
  const seenServerTurnIds = new Set();
  let turnCounter = 0;
  let activeOwnerTurn = null;
  let pendingAction = null;
  let actionTimer = null;
  const seenActionTokens = new Set();
  let pendingPlaybackCall = null;
  let playbackCallTimer = null;
  const seenPlaybackCallIds = new Set();
  let awaitingTurnComplete = false;
  let turnsRemaining = null;
  let capture = null; // { token, handsFree, uplinkEnabled, stream, ctx, source, node, sink, flush, resetBuffer, trackListeners, stopped }
  let handsFreeFlowControl = false;
  let playbackDrainPending = false;
  let handsFreeRun = null; // { token, started, settled, finish }
  let wasPlaying = false;
  let wakeInhibitedUntil = -Infinity;

  function notifyTurnInvalidated(reason = 'turn_invalidated') {
    try { onTurnInvalidated({ reason }); } catch {}
  }

  function clearPendingPlaybackCall() {
    playbackCallTimer = clearTimer(playbackCallTimer);
    if (!pendingPlaybackCall) return;
    const entry = pendingPlaybackCall;
    pendingPlaybackCall = null;
    entry.settled = true;
    try { entry.controller?.abort?.(); } catch {}
  }

  function clearActiveOwnerTurn(reason = null) {
    activeOwnerTurn = null;
    clearActionConfirmation();
    clearPendingPlaybackCall();
    if (reason) {
      playbackFeedback = '';
      notifyTurnInvalidated(reason);
    }
  }

  function startActiveOwnerTurn() {
    clearActiveOwnerTurn('turn_started');
    if (
      disposed ||
      !ws ||
      !wsReady ||
      ws.readyState !== 1 ||
      !activeSessionId ||
      !parkedAcknowledged ||
      activeSessionScope === 'browser_conversation' ||
      documentObj?.hidden === true
    ) {
      return null;
    }
    const turn = {
      turnId: `turn-${sessionToken}-${++turnCounter}`,
      sessionId: activeSessionId,
      sessionToken,
      socket: ws,
      legacyText: '',
      interrupted: false,
      userAudioBytes: 0,
    };
    activeOwnerTurn = turn;
    return turn;
  }

  const handleDocumentVisibilityChange = () => {
    if (documentObj?.hidden === true) {
      clearActiveOwnerTurn('document_hidden');
      player.stopPlayback();
    }
  };
  if (typeof documentObj?.addEventListener === 'function') {
    try { documentObj.addEventListener('visibilitychange', handleDocumentVisibilityChange); } catch {}
  }

  function extendWakeInhibit() {
    if (disposed || wakePostOutputCooldownMs <= 0) return;
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow)) return;
    wakeInhibitedUntil = Math.max(wakeInhibitedUntil, currentNow + wakePostOutputCooldownMs);
  }

  function isStartAllowed() {
    try { return Boolean(canStart()); } catch { return false; }
  }

  function clearActionConfirmation() {
    actionTimer = clearTimer(actionTimer);
    if (!pendingAction) return;
    pendingAction = null;
    try { onActionConfirmation(null); } catch {}
  }

  function canAcceptPrivateToolRejection() {
    return !disposed && parkedAcknowledged && documentObj?.hidden !== true &&
      capabilities.privateToolsAvailable &&
      activePrivateTools && !activeGoogleSearch &&
      state === 'responding' && awaitingTurnComplete && wsReady && ws?.readyState === 1 &&
      typeof activeSessionId === 'string' && activeSessionId.length > 0 &&
      activeOwnerTurn?.serverTurnId && !activeOwnerTurn.interrupted && activeOwnerTurn.socket === ws &&
      activeOwnerTurn.sessionToken === sessionToken && activeOwnerTurn.sessionId === activeSessionId &&
      now() < activeSessionExpiresAt && isStartAllowed();
  }

  function receivePrivateToolRejection(msg) {
    if (!canAcceptPrivateToolRejection() || !msg || typeof msg !== 'object') return;
    const keys = Object.keys(msg);
    if (keys.length !== PRIVATE_TOOL_REJECT_FIELDS.length ||
        !PRIVATE_TOOL_REJECT_FIELDS.every(key => Object.hasOwn(msg, key))) return;
    if (msg.type !== 'private_tool_rejected' || typeof msg.turnId !== 'string' ||
        msg.turnId !== activeOwnerTurn.serverTurnId || typeof msg.category !== 'string' ||
        typeof msg.code !== 'string') return;
    if (msg.category === 'home_light' && !(capabilities.lightWriteAvailable && activeLightWrite)) return;
    const byCode = Object.hasOwn(PRIVATE_TOOL_REJECT_MESSAGES, msg.category)
      ? PRIVATE_TOOL_REJECT_MESSAGES[msg.category]
      : null;
    if (!byCode || !Object.hasOwn(byCode, msg.code)) return;
    privateToolRetry = {
      turnId: msg.turnId,
      message: byCode[msg.code],
    };
    setState(state, detail);
  }

  function canConfirmCurrentTurn() {
    return !disposed && parkedAcknowledged && activeSessionScope !== 'browser_conversation' && documentObj?.hidden !== true &&
      capabilities.privateToolsAvailable && capabilities.lightWriteAvailable &&
      activePrivateTools && activeLightWrite && !activeGoogleSearch &&
      state === 'responding' && awaitingTurnComplete && wsReady && ws?.readyState === 1 &&
      activeOwnerTurn?.serverTurnId && !activeOwnerTurn.interrupted && activeOwnerTurn.socket === ws &&
      activeOwnerTurn.sessionToken === sessionToken && activeOwnerTurn.sessionId === activeSessionId &&
      now() < activeSessionExpiresAt && isStartAllowed();
  }

  function receiveActionConfirmation(msg) {
    if (!canConfirmCurrentTurn() || pendingAction || msg.turnId !== activeOwnerTurn.serverTurnId ||
        msg.tool !== 'control_home_light' || typeof msg.token !== 'string' || !ACTION_TOKEN.test(msg.token) ||
        typeof msg.label !== 'string' || !LIGHT_LABEL.test(msg.label) ||
        !['turn_on', 'turn_off', 'set_brightness', 'set_color', 'set_color_temp'].includes(msg.command) ||
        !Number.isSafeInteger(msg.expiresAt) || !Number.isSafeInteger(msg.countdownMs) ||
        msg.countdownMs <= 0 || seenActionTokens.has(msg.token) || seenActionTokens.size >= 128) return;
    const hasBrightness = Object.hasOwn(msg, 'brightnessPct');
    const hasRgb = Object.hasOwn(msg, 'rgbColor');
    const hasColorTemp = Object.hasOwn(msg, 'colorTempKelvin');
    const hasEntityCount = Object.hasOwn(msg, 'entityCount');
    const expectedKeyCount = ACTION_FIELDS.length + Number(hasBrightness) + Number(hasRgb) +
      Number(hasColorTemp) + Number(hasEntityCount);
    const keys = Object.keys(msg);
    if (keys.length !== expectedKeyCount ||
        !ACTION_FIELDS.every(key => Object.hasOwn(msg, key))) return;
    if (hasBrightness && (msg.command === 'turn_off' || !Number.isInteger(msg.brightnessPct) ||
        msg.brightnessPct < 1 || msg.brightnessPct > 100)) return;
    if (!hasBrightness && msg.command === 'set_brightness') return;
    if (hasRgb) {
      if (msg.command === 'turn_off' || msg.command === 'set_brightness' || msg.command === 'set_color_temp' ||
          !Array.isArray(msg.rgbColor) || msg.rgbColor.length !== 3 ||
          !msg.rgbColor.every(ch => Number.isInteger(ch) && ch >= 0 && ch <= 255)) return;
    } else if (msg.command === 'set_color') return;
    if (hasColorTemp) {
      if (msg.command === 'turn_off' || msg.command === 'set_brightness' || msg.command === 'set_color' ||
          !Number.isInteger(msg.colorTempKelvin) ||
          msg.colorTempKelvin < 1000 || msg.colorTempKelvin > 10000) return;
    } else if (msg.command === 'set_color_temp') return;
    if (hasRgb && hasColorTemp) return;
    if (hasEntityCount && (!Number.isInteger(msg.entityCount) || msg.entityCount < 2 || msg.entityCount > (msg.label === 'All Home Lights' && msg.command === 'turn_off' ? 128 : 32))) return;

    const expiresAt = Math.min(msg.expiresAt, activeSessionExpiresAt);
    const remaining = expiresAt - now();
    if (!(remaining > 0)) return;
    seenActionTokens.add(msg.token);
    const promptObj = {
      label: msg.label,
      command: msg.command,
      brightnessPct: hasBrightness ? msg.brightnessPct : null,
    };
    if (hasRgb) promptObj.rgbColor = Object.freeze([...msg.rgbColor]);
    if (hasColorTemp) promptObj.colorTempKelvin = msg.colorTempKelvin;
    if (hasEntityCount) promptObj.entityCount = msg.entityCount;
    const prompt = Object.freeze(promptObj);
    pendingAction = { token: msg.token, turn: activeOwnerTurn, prompt, expiresAt };
    actionTimer = timers.setTimeout(clearActionConfirmation, remaining);
    try { onActionConfirmation(prompt); } catch {}
  }

  function answerActionConfirmation(decision, prompt, event) {
    if (event?.type !== 'click' || event.isTrusted !== true ||
        (decision !== 'confirm' && decision !== 'cancel')) return false;
    const pending = pendingAction;
    if (!pending || pending.prompt !== prompt) return false;
    if (pending.turn !== activeOwnerTurn || !canConfirmCurrentTurn() || !(now() < pending.expiresAt)) {
      clearActionConfirmation();
      return false;
    }
    const socket = ws;
    try {
      socket.send(JSON.stringify({ type: decision === 'confirm' ? 'action_confirm' : 'action_cancel', token: pending.token }));
      return true;
    } catch {
      return false;
    } finally {
      clearActionConfirmation();
    }
  }

  function isWakeInhibited() {
    if (disposed) return false;
    if (holding || handsFreeRun || player.playing) return true;
    if (state === 'connecting' || state === 'listening' || state === 'responding') return true;
    const currentNow = Number(now());
    return Number.isFinite(currentNow) && currentNow < wakeInhibitedUntil;
  }

  function defaultIdleDetail() {
    if (!parkedAcknowledged && browserConversationReady) {
      return 'Local standby · say a local wake phrase to start browser conversation.';
    }
    if (!parkedAcknowledged) return 'Confirm you are parked to enable Gemini Live.';
    if (mode === 'handsfree') {
      return 'Parked hands-free armed · say a local wake phrase to start a temporary cloud Live session.';
    }
    return 'Parked confirmed · hold to talk with Gemini Live.';
  }

  function isUplinkAllowed(owner) {
    if (disposed || !owner || owner.stopped || capture !== owner) return false;
    if (owner.token !== pressToken || !owner.uplinkEnabled) return false;
    if (!ws || !wsReady || ws.readyState !== 1 || state !== 'listening') return false;
    if (player.playing || awaitingTurnComplete) return false;
    if (owner.handsFree) {
      return Boolean(handsFreeRun) && handsFreeRun.token === owner.token && sessionMode === 'handsfree';
    }
    return holding;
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
        if (sessionMode === 'handsfree' && handsFreeRun) {
          if (!acknowledgePlaybackDrain()) return;
          setState('ready', 'Temporary cloud session · waiting for follow-up…');
          scheduleHandsFreeFollowup();
        } else {
          setState('ready', 'Ready · hold to talk again or tap Stop.');
        }
      } else if (changed) {
        setState(state, detail);
      }
    },
  });

  function unlockPlayback(event) {
    if (event?.isTrusted !== true || disposed || !isSessionAuthorized() ||
        documentObj?.hidden === true || !isStartAllowed()) return false;
    return player.unlock();
  }

  function showPlaybackFeedback(message, cue) {
    playbackFeedback = message;
    setState(state, detail);
    if (!cue || !ownerTurnIsCurrent(activeOwnerTurn)) return;
    try {
      const pcm = playbackSpeechPcm24k(cue);
      if (pcm) player.enqueue(pcm);
    } catch {}
  }

  function selectedSessionChoice(caps = capabilities) {
    if (caps.privateToolsAvailable) return 'private';
    if (caps.privateToolsProtocol && caps.googleSearchAvailable) return 'search';
    return 'conversation';
  }

  function setState(nextState, nextDetail = '') {
    if (nextState === 'responding' && playbackRetry?.turnId !== activeOwnerTurn?.serverTurnId) {
      playbackRetry = null;
    }
    if ((nextState === 'listening' || nextState === 'responding') &&
        privateToolRetry?.turnId !== activeOwnerTurn?.serverTurnId) {
      privateToolRetry = null;
    }
    state = nextState;
    detail = nextDetail;
    try {
      onState({
        state,
        detail,
        playbackRetry: playbackRetry?.message || '',
        privateToolRetry: privateToolRetry?.message || '',
        playbackFeedback,
        connected: wsReady,
        parkedAcknowledged,
        browserConversationReady,
        sessionScope: activeSessionScope,
        holding,
        playing: player.playing,
        mode,
        sessionMode,
        handsFreeActive: Boolean(handsFreeRun),
        sessionChoice: selectedSessionChoice(),
        activeGoogleSearch,
        activePrivateTools,
        sessionId: wsReady ? activeSessionId : null,
        accessExpiresAt: wsReady ? activeSessionExpiresAt : 0,
        model,
        thinkingLevel,
        supportedModels: capabilities.models,
        supportedThinkingLevels: capabilities.thinkingLevels,
      });
    } catch {}
  }

  function reportError(code, customMessage) {
    const message = customMessage || formatGeminiLiveMessage(code);
    finishHandsFreeRun(false);
    setState('error', message);
    try { onError({ code, message }); } catch {}
  }

  function clearTimer(ref) {
    if (ref !== null) {
      try { timers.clearTimeout(ref); } catch {}
    }
    return null;
  }

  function finishHandsFreeRun(ok) {
    const run = handsFreeRun;
    if (!run) return;
    handsFreeRun = null;
    run.finish(Boolean(ok));
  }

  function detachTrackDisconnectListeners(activeCapture) {
    const listeners = activeCapture?.trackListeners;
    if (!Array.isArray(listeners) || listeners.length === 0) return;
    activeCapture.trackListeners = [];
    for (const [track, handler] of listeners) {
      try { track.removeEventListener?.('ended', handler); } catch {}
    }
  }

  function attachTrackDisconnectListeners(owner) {
    const tracks = getStreamTracks(owner.stream);
    owner.trackListeners = [];
    for (const track of tracks) {
      if (typeof track?.addEventListener !== 'function') continue;
      const onEnded = () => {
        if (disposed || owner.stopped || capture !== owner) return;
        handleMicDisconnected();
      };
      try {
        track.addEventListener('ended', onEnded, { once: true });
        owner.trackListeners.push([track, onEnded]);
      } catch {}
    }
  }

  function teardownCapture(activeCapture, { flush = false } = {}) {
    if (!activeCapture || activeCapture.stopped) return;
    activeCapture.stopped = true;
    activeCapture.uplinkEnabled = false;
    detachTrackDisconnectListeners(activeCapture);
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

  function handleMicDisconnected() {
    followupTimer = clearTimer(followupTimer);
    invalidatePress({ flush: false });
    sessionToken++;
    player.stopPlayback();
    closeSocket(true);
    reportError('mic_disconnected');
  }

  function muteHandsFreeUplink() {
    turnTimer = clearTimer(turnTimer);
    followupTimer = clearTimer(followupTimer);
    if (capture && capture.handsFree) {
      capture.uplinkEnabled = false;
      try { capture.resetBuffer?.(); } catch {}
    }
  }

  function sendHandsFreeControl(type) {
    if (!wsReady || ws?.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify({ type }));
      return true;
    } catch {
      handleNetworkDisconnect();
      return false;
    }
  }

  function acknowledgePlaybackDrain() {
    if (!playbackDrainPending || player.playing) return true;
    playbackDrainPending = false;
    return sendHandsFreeControl('playback_drained');
  }

  function handleNetworkDisconnect(code = 'network_disconnected') {
    invalidatePress({ flush: false });
    closeSocket(false);
    player.stopPlayback();
    reportError(code);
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
        if (activeOwnerTurn && activeOwnerTurn.socket === ws) {
          activeOwnerTurn.userAudioBytes += (end - offset);
        }
      } catch {
        if (sessionMode === 'handsfree') handleNetworkDisconnect();
        return;
      }
    }
  }

  async function startMicPipeline(owner) {
    const isCurrentOwner = () => {
      if (disposed || owner.stopped || capture !== owner || owner.token !== pressToken) return false;
      if (owner.handsFree) return Boolean(handsFreeRun) && handsFreeRun.token === owner.token;
      return holding;
    };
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
    let resetBuffer = null;
    if (typeof AudioWorkletNodeImpl === 'function' && ctx.audioWorklet?.addModule) {
      await ctx.audioWorklet.addModule(workletUrl);
      if (!isCurrentOwner()) return false;
      node = new AudioWorkletNodeImpl(ctx, 'teslamon-gemini-pcm16-processor',
        owner.handsFree ? { processorOptions: { handsFree: true } } : undefined);
      owner.node = node;
      let captureEpoch = 0;
      node.port.onmessage = (event) => {
        if (!isUplinkAllowed(owner)) return;
        const data = event?.data;
        if (owner.handsFree && data?.epoch !== captureEpoch) return;
        const pcm = owner.handsFree ? data.pcm : data;
        if (pcm instanceof ArrayBuffer) sendPcmChunk(pcm);
      };
      if (owner.handsFree) {
        resetBuffer = () => node.port.postMessage({
          captureEpoch: owner.uplinkEnabled ? ++captureEpoch : null,
        });
      }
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
        if (!isUplinkAllowed(owner)) return;
        const channel = event?.inputBuffer?.getChannelData?.(0);
        if (!channel) return;
        for (const chunk of resampler.push(channel)) {
          if (!isUplinkAllowed(owner)) return;
          sendPcmChunk(chunk);
        }
      };
      flush = () => {
        const remainder = resampler.flush();
        if (remainder) sendPcmChunk(remainder);
      };
      resetBuffer = () => {
        resampler.reset();
      };
    } else {
      throw Object.assign(new Error('audio_unavailable'), { code: 'audio_unavailable' });
    }

    if (!isCurrentOwner()) return false;
    owner.flush = flush;
    owner.resetBuffer = resetBuffer;
    source.connect(node);
    node.connect(sink);
    return true;
  }

  function closeSocket(sendStop = false) {
    connectTimer = clearTimer(connectTimer);
    followupTimer = clearTimer(followupTimer);
    connectPromise = null;
    const cancelConnect = abortConnect;
    abortConnect = null;
    wsReady = false;
    activeSessionScope = null;
    handsFreeFlowControl = false;
    playbackDrainPending = false;
    playbackRetry = null;
    privateToolRetry = null;
    if (pendingPlaybackCall) playbackFeedback = '';
    awaitingTurnComplete = false;
    clearActiveOwnerTurn();
    seenActionTokens.clear();
    seenPlaybackCallIds.clear();
    activeSessionId = null;
    activeSessionExpiresAt = 0;
    lastServerTurnId = null;
    seenServerTurnIds.clear();
    sessionMode = null;
    connectingMode = null;
    activeGoogleSearch = false;
    activePrivateTools = false;
    activeLightWrite = false;
    activePlayback = false;
    activeFullscreen = false;
    turnsRemaining = null;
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

  function beginHandsFreeTurn(owner, { isFollowup = false } = {}) {
    const run = handsFreeRun;
    if (
      disposed ||
      !run ||
      !owner ||
      owner.stopped ||
      capture !== owner ||
      owner.token !== pressToken ||
      run.token !== owner.token ||
      sessionMode !== 'handsfree' ||
      mode !== 'handsfree' ||
      !isSessionAuthorized() ||
      !ws ||
      !wsReady ||
      ws.readyState !== 1 ||
      player.playing ||
      awaitingTurnComplete ||
      !isStartAllowed()
    ) {
      return false;
    }
    if (!hasLiveAudioTrack(owner.stream)) {
      handleMicDisconnected();
      return false;
    }

    followupTimer = clearTimer(followupTimer);
    turnTimer = clearTimer(turnTimer);
    owner.uplinkEnabled = true;
    try { owner.resetBuffer?.(); } catch {}
    setState(
      'listening',
      isFollowup
        ? 'Cloud listening (hands-free) · speak follow-up or tap Stop.'
        : 'Cloud listening (hands-free) · speak now or tap Stop.',
    );

    if (
      disposed ||
      handsFreeRun !== run ||
      capture !== owner ||
      owner.stopped ||
      !wsReady ||
      !ws ||
      ws.readyState !== 1 ||
      state !== 'listening' ||
      !isStartAllowed()
    ) {
      owner.uplinkEnabled = false;
      return false;
    }

    startActiveOwnerTurn();
    try {
      ws.send(JSON.stringify({
        type: 'turn_start',
        ...(handsFreeFlowControl ? { handsFreeFlowControl: true } : {}),
      }));
    } catch {
      clearActiveOwnerTurn();
      followupTimer = clearTimer(followupTimer);
      invalidatePress({ flush: false });
      sessionToken++;
      closeSocket(false);
      reportError('network_disconnected');
      return false;
    }

    if (disposed || handsFreeRun !== run || capture !== owner || owner.stopped) {
      clearActiveOwnerTurn();
      return false;
    }

    const turnCap = limits.maxTurnAudioMs || DEFAULT_MAX_TURN_AUDIO_MS;
    turnTimer = timers.setTimeout(() => {
      turnTimer = null;
      if (
        disposed ||
        handsFreeRun !== run ||
        capture !== owner ||
        owner.stopped ||
        state !== 'listening' ||
        sessionMode !== 'handsfree'
      ) {
        return;
      }
      owner.uplinkEnabled = false;
      try { owner.resetBuffer?.(); } catch {}
      if (ws && wsReady && ws.readyState === 1) {
        awaitingTurnComplete = true;
        setState('responding', formatGeminiLiveMessage('max_turn_duration_reached', 'Reached the turn limit; waiting for reply…'));
        try {
          ws.send(JSON.stringify({ type: 'turn_end' }));
        } catch {
          invalidatePress({ flush: false });
          sessionToken++;
          closeSocket(false);
          reportError('network_disconnected');
        }
      }
    }, turnCap);
    return true;
  }

  function scheduleHandsFreeFollowup(minimumDelayMs = 0) {
    followupTimer = clearTimer(followupTimer);
    if (
      disposed ||
      sessionMode !== 'handsfree' ||
      mode !== 'handsfree' ||
      !isSessionAuthorized() ||
      !handsFreeRun ||
      !capture ||
      !capture.handsFree ||
      capture.stopped ||
      !ws ||
      !wsReady ||
      ws.readyState !== 1 ||
      turnsRemaining === 0
    ) {
      return;
    }
    const owner = capture;
    const run = handsFreeRun;
    const delay = Math.max(minimumDelayMs, Number(handsFreeFollowupDelayMs) || 0);
    followupTimer = timers.setTimeout(() => {
      followupTimer = null;
      if (
        disposed ||
        handsFreeRun !== run ||
        capture !== owner ||
        owner.stopped ||
        sessionMode !== 'handsfree' ||
        mode !== 'handsfree' ||
        !isSessionAuthorized() ||
        !ws ||
        !wsReady ||
        ws.readyState !== 1 ||
        state !== 'ready' ||
        player.playing ||
        awaitingTurnComplete ||
        turnsRemaining === 0
      ) {
        return;
      }
      if (!isStartAllowed()) {
        stop('Hands-free session stopped.');
        return;
      }
      if (shouldDeferHandsFreeFollowup()) {
        scheduleHandsFreeFollowup(250);
        return;
      }
      beginHandsFreeTurn(owner, { isFollowup: true });
    }, delay);
  }

  function ownerTurnIsCurrent(turn) {
    return Boolean(
      turn && !turn.interrupted && !disposed && turn.socket === ws &&
      turn.sessionToken === sessionToken && turn.sessionId === activeSessionId &&
      wsReady && ws?.readyState === 1 && isSessionAuthorized() &&
      documentObj?.hidden !== true && Number(now()) < activeSessionExpiresAt && isStartAllowed()
    );
  }

  function emitOwnerTurn(callback, turn, text, { hasUserAudio = false } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TRANSCRIPT_CHARS) return false;
    try {
      return callback({
        role: 'user',
        finalized: true,
        hasUserAudio: hasUserAudio === true,
        text,
        turnId: turn.serverTurnId || turn.turnId,
        sessionId: turn.sessionId,
        accessExpiresAt: activeSessionExpiresAt,
        mode: sessionMode,
        googleSearch: activeGoogleSearch,
        privateTools: activePrivateTools,
      }) === true;
    } catch {
      return false;
    }
  }

  function sanitizeClientPlaybackResult(raw) {
    const cleanText = (value, max) => {
      if (typeof value !== 'string') return '';
      const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!cleaned || /\b(?:https?|file|javascript|data|ws|wss):/i.test(cleaned)) return '';
      return cleaned.slice(0, max);
    };
    if (!raw || typeof raw !== 'object' || typeof raw.status !== 'string' || !PLAYBACK_CLIENT_STATUSES.has(raw.status)) {
      return { status: 'failed', code: 'playback_failed' };
    }
    const status = raw.status;
    if (status === 'playing') {
      if (raw.observed !== true) return { status: 'failed', code: 'playback_not_confirmed' };
      const out = { status: 'playing', observed: true };
      const title = cleanText(raw.title, 120);
      const creator = cleanText(raw.creator, 80);
      if (title) out.title = title;
      if (creator) out.creator = creator;
      return out;
    }
    if (status === 'candidate_ready') {
      const title = cleanText(raw.title, 120);
      if (!title) return { status: 'failed', code: 'playback_failed' };
      const out = {
        status: 'candidate_ready',
        title,
        countdownSeconds: Number.isInteger(raw.countdownSeconds) && raw.countdownSeconds >= 1 && raw.countdownSeconds <= 10
          ? raw.countdownSeconds : 5,
        alternatesCount: Number.isInteger(raw.alternatesCount) && raw.alternatesCount >= 0 && raw.alternatesCount <= 3
          ? raw.alternatesCount : 0,
      };
      const creator = cleanText(raw.creator, 80);
      if (creator) out.creator = creator;
      return out;
    }
    if (status === 'choices_ready') {
      const list = Array.isArray(raw.candidates) ? raw.candidates.slice(0, 3) : [];
      const candidates = [];
      for (const item of list) {
        const title = cleanText(item?.title, 100);
        if (!title) continue;
        const creator = cleanText(item?.creator, 60);
        candidates.push(creator ? { title, creator } : { title });
      }
      if (!candidates.length) return { status: 'failed', code: 'playback_failed' };
      return { status: 'choices_ready', candidates };
    }
    if (status === 'confirmation_required') {
      const query = cleanText(raw.query, 120);
      if (!query) return { status: 'failed', code: 'playback_failed' };
      return { status: 'confirmation_required', query };
    }
    if (status === 'needs_user_gesture') {
      const out = { status: 'needs_user_gesture', code: 'needs_user_gesture' };
      const title = cleanText(raw.title, 120);
      const creator = cleanText(raw.creator, 80);
      if (title) out.title = title;
      if (creator) out.creator = creator;
      return out;
    }
    const out = {
      status,
      code: typeof raw.code === 'string' && raw.code ? raw.code.slice(0, 48) : (status === 'no_results' ? 'preview_no_results' : status === 'cancelled' ? 'cancelled' : 'playback_failed'),
    };
    if (status === 'no_results') {
      const query = cleanText(raw.query, 120);
      if (query) out.query = query;
    }
    return out;
  }

  function canRunPlaybackToolCall() {
    return !disposed && parkedAcknowledged && activeSessionScope !== 'browser_conversation' && documentObj?.hidden !== true &&
      capabilities.playbackEnabled && activePlayback &&
      state === 'responding' && awaitingTurnComplete && wsReady && ws?.readyState === 1 &&
      activeOwnerTurn?.serverTurnId && !activeOwnerTurn.interrupted && activeOwnerTurn.socket === ws &&
      activeOwnerTurn.sessionToken === sessionToken && activeOwnerTurn.sessionId === activeSessionId &&
      Number(now()) < activeSessionExpiresAt && isStartAllowed();
  }

  function receivePlaybackToolRequest(msg) {
    if (!canRunPlaybackToolCall() || pendingPlaybackCall || typeof onPlaybackToolRequest !== 'function') return;
    if (msg.turnId !== activeOwnerTurn.serverTurnId || msg.tool !== PLAYBACK_TOOL_NAME ||
        typeof msg.callId !== 'string' || !PLAYBACK_CALL_ID.test(msg.callId) ||
        seenPlaybackCallIds.has(msg.callId) || seenPlaybackCallIds.size >= 128 ||
        typeof msg.query !== 'string' || msg.query.length < 2 || msg.query.length > 120 ||
        typeof msg.searchOnly !== 'boolean' || !Number.isSafeInteger(msg.expiresAt)) return;
    const hasSort = Object.hasOwn(msg, 'sort');
    const keys = Object.keys(msg);
    if (keys.length !== PLAYBACK_REQUEST_FIELDS.length + Number(hasSort) ||
        !PLAYBACK_REQUEST_FIELDS.every(key => Object.hasOwn(msg, key)) ||
        (hasSort && msg.sort !== 'newest')) return;

    const currentNow = Number(now());
    const expiresAt = Math.min(msg.expiresAt, activeSessionExpiresAt);
    const remaining = expiresAt - currentNow;
    if (!Number.isFinite(remaining) || !(remaining > 0)) return;

    seenPlaybackCallIds.add(msg.callId);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const entry = {
      callId: msg.callId,
      turnId: msg.turnId,
      turn: activeOwnerTurn,
      socket: ws,
      sessionToken,
      controller,
      settled: false,
    };
    pendingPlaybackCall = entry;

    const finishCall = (rawResult, deadlineReached = false) => {
      if (entry.settled || pendingPlaybackCall !== entry) return;
      entry.settled = true;
      pendingPlaybackCall = null;
      playbackCallTimer = clearTimer(playbackCallTimer);
      if (!canRunPlaybackToolCall() || entry.turn !== activeOwnerTurn ||
          entry.socket !== ws || entry.sessionToken !== sessionToken) {
        return;
      }
      const timedOut = deadlineReached || Number(now()) >= expiresAt;
      if (timedOut) {
        try { entry.controller?.abort?.(); } catch {}
        notifyTurnInvalidated('playback_tool_timeout');
        if (!canRunPlaybackToolCall() || entry.turn !== activeOwnerTurn) return;
      }
      const safe = sanitizeClientPlaybackResult(timedOut ? { status: 'failed', code: 'lookup_timeout' } : rawResult);
      try {
        ws.send(JSON.stringify({
          type: 'playback_tool_result',
          callId: entry.callId,
          turnId: entry.turnId,
          ...safe,
        }));
      } catch {}
      const message = describePlaybackResult(safe);
      showPlaybackFeedback(message, !message || safe.status === 'playing' ? null
        : safe.status === 'confirmation_required' ? 'privatePrompt'
        : safe.code === 'lookup_timeout' ? 'timeout'
        : safe.status === 'no_results' || safe.status === 'failed' ? 'failed' : 'ready');
    };

    playbackCallTimer = timers.setTimeout(() => finishCall(null, true), remaining);

    playbackRetry = null;
    showPlaybackFeedback(activePrivateTools ? 'Preparing video confirmation…' : 'Searching for a video…',
      activePrivateTools ? null : 'acknowledge');
    void Promise.resolve().then(() => {
      if (pendingPlaybackCall !== entry || !canRunPlaybackToolCall()) return;
      if (Number(now()) >= expiresAt) {
        finishCall(null, true);
        return;
      }
      return onPlaybackToolRequest({
        callId: msg.callId,
        turnId: msg.turnId,
        sessionId: activeSessionId,
        accessExpiresAt: activeSessionExpiresAt,
        query: msg.query,
        searchOnly: msg.searchOnly,
        ...(hasSort ? {sort: msg.sort} : {}),
        privateTools: activePrivateTools,
        expiresAt,
        signal: controller?.signal,
      });
    }).then(
      (result) => finishCall(result),
      () => finishCall({ status: 'failed', code: 'playback_failed' }),
    );
  }

  function handleServerMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') {
      if (msg.limits && typeof msg.limits === 'object') {
        limits = { ...limits, ...msg.limits };
      }
      if (msg.mode === 'ptt' || msg.mode === 'handsfree') {
        sessionMode = msg.mode;
      }
      handsFreeFlowControl = sessionMode === 'handsfree' && msg.handsFreeFlowControl === true;
      activeSessionScope = msg.sessionScope === 'browser_conversation' ? 'browser_conversation' : 'parked';
      const isBrowserScope = activeSessionScope === 'browser_conversation';
      activeGoogleSearch = !isBrowserScope && capabilities.googleSearchAvailable && msg.googleSearch === true;
      activePrivateTools = !isBrowserScope && capabilities.privateToolsAvailable && msg.privateTools === true && !activeGoogleSearch;
      activeLightWrite = !isBrowserScope && activePrivateTools && capabilities.lightWriteAvailable && msg.capabilities?.haLightWrite === true;
      activePlayback = !isBrowserScope && capabilities.playbackEnabled && msg.capabilities?.playbackEnabled === true;
      activeFullscreen = !isBrowserScope && capabilities.fullscreenEnabled && msg.capabilities?.fullscreenEnabled === true;
      if (Number.isInteger(limits.maxTurnsPerSession)) {
        turnsRemaining = limits.maxTurnsPerSession;
      }
      const maxDur = Number(limits.maxSessionDurationMs) || DEFAULT_MAX_SESSION_DURATION_MS;
      const currentNow = Number(now());
      const baseNow = Number.isFinite(currentNow) ? currentNow : Date.now();
      activeSessionId = typeof msg.sessionId === 'string' && /^gl_[0-9a-f]{32}$/.test(msg.sessionId)
        ? msg.sessionId : `gemini-live-${sessionToken}`;
      const sessionDeadline = Math.floor(baseNow + Math.max(1000, maxDur));
      // New relays can send the signed Access deadline in epoch milliseconds.
      // Older relays are bounded by their advertised maximum session length.
      activeSessionExpiresAt = Number.isFinite(msg.accessExpiresAt)
        ? Math.min(sessionDeadline, msg.accessExpiresAt) : sessionDeadline;
      return;
    }
    if (msg.type === 'listening') {
      if (typeof msg.turnId === 'string' && msg.turnId && msg.turnId !== activeOwnerTurn?.serverTurnId) {
        if (seenServerTurnIds.has(msg.turnId) || seenServerTurnIds.size >= 128) return;
        if (activeOwnerTurn?.serverTurnId) {
          clearActiveOwnerTurn('turn_changed');
        } else if (activeOwnerTurn) {
          activeOwnerTurn.serverTurnId = msg.turnId;
          lastServerTurnId = msg.turnId;
          seenServerTurnIds.add(msg.turnId);
        }
      }
      if (Number.isInteger(msg.turnsRemaining)) {
        turnsRemaining = msg.turnsRemaining;
      }
      if (sessionMode === 'handsfree') {
        if (handsFreeRun && capture && !capture.stopped && capture.uplinkEnabled) {
          setState('listening', detail || 'Cloud listening (hands-free) · speak now or tap Stop.');
        }
      } else if (holding) {
        setState('listening', 'Listening… release to send.');
      }
      return;
    }
    if (msg.type === 'action_confirm_request') {
      receiveActionConfirmation(msg);
      return;
    }
    if (msg.type === 'action_confirm_resolved') {
      if (pendingAction?.token === msg.token) clearActionConfirmation();
      return;
    }
    if (msg.type === 'playback_tool_request') {
      receivePlaybackToolRequest(msg);
      return;
    }
    if (msg.type === 'private_tool_rejected') {
      receivePrivateToolRejection(msg);
      return;
    }
    if (msg.type === 'playback_request_rejected') {
      if (!canRunPlaybackToolCall() || msg.turnId !== activeOwnerTurn.serverTurnId ||
          !['owner_request_required', 'owner_request_denied', 'owner_request_unverified',
            'query_not_authorized_by_owner'].includes(msg.code)) return;
      playbackRetry = {
        turnId: msg.turnId,
        message: 'Gemini couldn’t verify the playback request. Try “Play” followed by the video title or creator.',
      };
      setState(state, detail);
      return;
    }
    if (msg.type === 'playback_tool_cancelled') {
      if (pendingPlaybackCall?.callId === msg.callId && pendingPlaybackCall?.turnId === msg.turnId) {
        clearPendingPlaybackCall();
        notifyTurnInvalidated('playback_tool_cancelled');
        const timedOut = msg.code === 'lookup_timeout' && canRunPlaybackToolCall();
        showPlaybackFeedback(timedOut ? describePlaybackResult({status: 'failed', code: 'lookup_timeout'}) : '',
          timedOut ? 'timeout' : null);
      }
      return;
    }
    if (msg.type === 'responding') {
      if (sessionMode === 'handsfree') {
        muteHandsFreeUplink();
        if (handsFreeFlowControl && msg.pauseInput === true && !sendHandsFreeControl('input_paused')) return;
      }
      awaitingTurnComplete = true;
      setState('responding', 'Gemini Live is responding…');
      return;
    }
    if (msg.type === 'turn_limit') {
      if (sessionMode === 'handsfree') {
        muteHandsFreeUplink();
      } else {
        invalidatePress({ flush: false });
      }
      awaitingTurnComplete = true;
      setState('responding', formatGeminiLiveMessage(msg.code, 'Turn limit reached; waiting for reply…'));
      return;
    }
    if (msg.type === 'transcript') {
      const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
      const text = typeof msg.text === 'string' ? msg.text.slice(0, MAX_TRANSCRIPT_CHARS) : '';
      const turn = activeOwnerTurn;
      if (msg.turnId && msg.turnId !== turn?.serverTurnId) return;
      if (role && text) {
        if (role === 'assistant') {
          extendWakeInhibit();
        } else if (ownerTurnIsCurrent(turn) && !msg.turnId) {
          // Legacy display streams can still feed the fullscreen callback, never playback.
          const combined = turn.legacyText ? turn.legacyText + ' ' + text : text;
          turn.legacyText = combined.slice(0, MAX_TRANSCRIPT_CHARS);
        }
        try { onTranscript({ role, text }); } catch {}
      }
      return;
    }
    if (msg.type === 'grounding') {
      const grounding = sanitizeGeminiGrounding(msg);
      if (grounding) {
        try { onGrounding(grounding); } catch {}
      }
      return;
    }
    if (msg.type === 'interrupted') {
      const turn = activeOwnerTurn;
      if (msg.turnId && msg.turnId !== turn?.serverTurnId) return;
      if (turn) turn.interrupted = true;
      privateToolRetry = null;
      playbackFeedback = '';
      clearActionConfirmation();
      clearPendingPlaybackCall();
      notifyTurnInvalidated('interrupted');
      player.stopPlayback();
      setState(state, detail);
      return;
    }
    if (msg.type === 'turn_complete') {
      if (sessionMode === 'ptt' && holding) return;
      const turn = activeOwnerTurn;
      const expectedTurnId = turn ? turn.serverTurnId : awaitingTurnComplete && lastServerTurnId;
      if ((expectedTurnId || msg.turnId) && msg.turnId !== expectedTurnId) return;
      const acceptedInput = awaitingTurnComplete;
      const isCurrent = ownerTurnIsCurrent(turn) && (sessionMode !== 'ptt' || acceptedInput);
      awaitingTurnComplete = false;
      if (Number.isInteger(msg.turnsRemaining)) {
        turnsRemaining = msg.turnsRemaining;
      }
      extendWakeInhibit();
      if (sessionMode === 'handsfree') {
        muteHandsFreeUplink();
        playbackDrainPending = handsFreeFlowControl && msg.drainPlayback === true;
        if (!acknowledgePlaybackDrain()) return;
      }
      clearActiveOwnerTurn();
      if (isCurrent) {
        const exactRelayTurn = Boolean(turn.serverTurnId);
        const relayText = exactRelayTurn && typeof msg.ownerText === 'string' ? msg.ownerText : null;
        const text = relayText ?? turn.legacyText;
        emitOwnerTurn(onOwnerTurnComplete, turn, text, {
          hasUserAudio: Boolean(exactRelayTurn && relayText !== null && turn.userAudioBytes > 0),
        });
      }
      if (!disposed && !player.playing && wsReady) {
        if (sessionMode === 'handsfree' && handsFreeRun) {
          setState('ready', 'Temporary cloud session · waiting for follow-up…');
          scheduleHandsFreeFollowup();
        } else {
          setState('ready', 'Ready · hold to talk again or tap Stop.');
        }
      }
      return;
    }
    if (msg.type === 'interaction_status') {
      // Gemini 4 can pause between tool updates. IDLE is not turn_complete.
      const status = typeof msg.status === 'string' ? msg.status.toLowerCase() : '';
      if (model === GEMINI_LIVE_MODEL_4 && activeOwnerTurn &&
          (status === 'in_progress' || status === 'tool_calling') &&
          (sessionMode === 'handsfree' || awaitingTurnComplete)) {
        if (sessionMode === 'handsfree') muteHandsFreeUplink();
        awaitingTurnComplete = true;
        setState('responding', 'Gemini Live is working…');
      }
      return;
    }
    if (msg.type === 'session_limit') {
      followupTimer = clearTimer(followupTimer);
      invalidatePress({ flush: false });
      const msgText = formatGeminiLiveMessage(msg.code, 'Gemini Live session limit reached.');
      closeSocket(false);
      finishHandsFreeRun(true);
      setState('idle', msgText);
      return;
    }
    if (msg.type === 'error') {
      followupTimer = clearTimer(followupTimer);
      invalidatePress({ flush: false });
      player.stopPlayback();
      closeSocket(false);
      reportError(msg.code || 'upstream_error');
    }
  }

  async function ensureSession({
    mode: requestedMode = 'ptt',
    scope: requestedScopeInput = null,
  } = {}) {
    const normalizedMode = requestedMode === 'handsfree' ? 'handsfree' : 'ptt';
    const requestedScope = requestedScopeInput === 'browser_conversation'
      ? 'browser_conversation'
      : (requestedScopeInput === 'parked'
          ? 'parked'
          : (!parkedAcknowledged && browserConversationReady ? 'browser_conversation' : 'parked'));
    const isBrowserScope = requestedScope === 'browser_conversation';
    const scopeStillAuthorized = () => isBrowserScope
      ? (browserConversationReady && !parkedAcknowledged && capabilities.browserConversationAvailable)
      : parkedAcknowledged;
    if (!scopeStillAuthorized()) {
      reportError(isBrowserScope ? 'owner_authorization_required' : 'parked_acknowledgment_required');
      return false;
    }
    const choice = isBrowserScope ? 'conversation' : selectedSessionChoice();
    const wantPrivate = !isBrowserScope && choice === 'private' && capabilities.privateToolsAvailable;
    const wantSearch = !isBrowserScope && !wantPrivate && choice === 'search' && capabilities.privateToolsProtocol && capabilities.googleSearchAvailable;
    const explicitToolSelection = !isBrowserScope && capabilities.privateToolsProtocol;
    const matchesSessionOptions = payload => {
      if (payload.mode !== undefined && payload.mode !== normalizedMode) return false;
      if (isBrowserScope) {
        return payload.sessionScope === 'browser_conversation' &&
          payload.privateTools === false &&
          payload.googleSearch === false &&
          payload.capabilities?.playbackEnabled !== true &&
          payload.capabilities?.fullscreenEnabled !== true;
      }
      if (payload.sessionScope !== undefined && payload.sessionScope !== 'parked') return false;
      if (explicitToolSelection) {
        return payload.googleSearch === wantSearch && payload.privateTools === wantPrivate;
      }
      // Older conversation relays omit tool flags. An explicit grant of
      // either tool would contradict the conversation-only request.
      return (payload.googleSearch === undefined || payload.googleSearch === false) &&
        (payload.privateTools === undefined || payload.privateTools === false);
    };

    if (ws && wsReady && ws.readyState === 1) {
      if (sessionMode === normalizedMode && (activeSessionScope || 'parked') === requestedScope && activeGoogleSearch === wantSearch && activePrivateTools === wantPrivate) return true;
      sessionToken++;
      closeSocket(true);
    }
    if (connectPromise) {
      if (connectingMode === normalizedMode) {
        return connectPromise;
      }
      sessionToken++;
      closeSocket(false);
    }
    if (typeof fetchImpl !== 'function' || typeof WebSocketImpl !== 'function') {
      reportError('upstream_connect_failed');
      return false;
    }

    const token = ++sessionToken;
    connectingMode = normalizedMode;
    sessionMode = normalizedMode;
    setState(
      'connecting',
      normalizedMode === 'handsfree'
        ? 'Starting temporary Gemini Live cloud session…'
        : 'Connecting to Gemini Live…',
    );

    const requestBody = isBrowserScope
      ? { sessionScope: 'browser_conversation' }
      : { parkedAcknowledged: true };
    // Private-tool relays can default to private on omission. Older relays
    // reject the field, so require the advertisement and verify both echoes.
    if (explicitToolSelection) requestBody.privateTools = wantPrivate;
    if (normalizedMode !== 'ptt') requestBody.mode = normalizedMode;
    if (wantSearch) requestBody.googleSearch = true;
    if (capabilities.models.includes(model)) requestBody.model = model;
    if (model === GEMINI_LIVE_MODEL_4 && capabilities.thinkingLevels.includes(thinkingLevel)) {
      requestBody.thinkingLevel = thinkingLevel;
    }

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
            body: JSON.stringify(requestBody),
          });
          payload = await response.json().catch(() => ({}));
        } catch {
          if (token === sessionToken && !disposed) {
            sessionMode = null;
            activeGoogleSearch = false;
            reportError('upstream_connect_failed');
          }
          return false;
        }

        if (token !== sessionToken || disposed || !scopeStillAuthorized()) return false;
        if (!response?.ok || payload?.status !== 'ok' || typeof payload?.ticket !== 'string' || payload.socketPath !== LIVE_SOCKET_PATH) {
          sessionMode = null;
          activeGoogleSearch = false;
          activePrivateTools = false;
          reportError(payload?.code || 'upstream_connect_failed');
          return false;
        }
        if (!matchesSessionOptions(payload)) {
          sessionMode = null;
          activeGoogleSearch = false;
          activePrivateTools = false;
          reportError('session_options_mismatch');
          return false;
        }
        if (payload.limits && typeof payload.limits === 'object') {
          limits = { ...limits, ...payload.limits };
        }
        if (payload.mode === 'ptt' || payload.mode === 'handsfree') {
          sessionMode = payload.mode;
        }

        const proto = locationObj?.protocol === 'http:' ? 'ws:' : 'wss:';
        const host = locationObj?.host || 'stream.ameshalex.com';
        const wsUrl = `${proto}//${host}${LIVE_SOCKET_PATH}`;

        return await new Promise((resolve) => {
          let settled = false;
          const cancelThisConnect = () => finish(false);
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            if (token === sessionToken) {
              connectTimer = clearTimer(connectTimer);
              connectingMode = null;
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
            if (token === sessionToken && !disposed) {
              sessionMode = null;
              activeGoogleSearch = false;
              reportError('upstream_connect_failed');
            }
            finish(false);
            return;
          }
          if (token !== sessionToken || disposed || !scopeStillAuthorized()) {
            try { socket.close(1000, 'stopped'); } catch {}
            finish(false);
            return;
          }
          ws = socket;
          abortConnect = cancelThisConnect;

          connectTimer = timers.setTimeout(() => {
            if (token !== sessionToken || ws !== socket) return;
            invalidatePress({ flush: false });
            closeSocket(false);
            reportError('connect_timeout');
            finish(false);
          }, connectTimeoutMs);

          socket.onopen = () => {
            if (token !== sessionToken || ws !== socket) return;
            try {
              socket.send(JSON.stringify(isBrowserScope
                ? {
                    type: 'auth',
                    ticket: payload.ticket,
                    sessionScope: 'browser_conversation',
                  }
                : {
                    type: 'auth',
                    ticket: payload.ticket,
                    parkedAcknowledged: true,
                  }));
            } catch {
              invalidatePress({ flush: false });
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
                if (!matchesSessionOptions(parsed)) {
                  invalidatePress({ flush: false });
                  closeSocket(true);
                  reportError('session_options_mismatch');
                  finish(false);
                  return;
                }
                wsReady = true;
                handleServerMessage(parsed);
                if (state === 'connecting') {
                  setState(
                    'ready',
                    sessionMode === 'handsfree'
                      ? 'Temporary cloud session connected…'
                      : 'Ready · hold to talk or tap Stop.',
                  );
                }
                finish(true);
                return;
              }
              if (!wsReady && parsed?.type === 'error') {
                handleServerMessage(parsed);
                finish(false);
                return;
              }
              if (wsReady && parsed?.type !== 'ready') handleServerMessage(parsed);
              return;
            }
            if (!wsReady || documentObj?.hidden === true || !isSessionAuthorized() || !isStartAllowed()) return;
            const audioTurn = activeOwnerTurn;
            if (audioTurn?.interrupted) return;
            if (data instanceof ArrayBuffer) {
              if (sessionMode === 'handsfree' && state === 'listening') {
                muteHandsFreeUplink();
                awaitingTurnComplete = true;
                setState('responding', 'Gemini Live is responding…');
              }
              try { player.enqueue(data); } catch {}
              return;
            }
            if (typeof Blob !== 'undefined' && data instanceof Blob) {
              try {
                const arrayBuffer = await data.arrayBuffer();
                if (token === sessionToken && ws === socket && !disposed && !audioTurn?.interrupted &&
                    documentObj?.hidden !== true && isSessionAuthorized() && isStartAllowed() &&
                    (!audioTurn || !activeOwnerTurn || audioTurn === activeOwnerTurn)) {
                  if (sessionMode === 'handsfree' && state === 'listening') {
                    muteHandsFreeUplink();
                    awaitingTurnComplete = true;
                    setState('responding', 'Gemini Live is responding…');
                  }
                  player.enqueue(arrayBuffer);
                }
              } catch {}
            }
          };

          // A browser WebSocket error is followed by close. Use the close
          // code and relay reason if available.
          socket.onclose = (event) => {
            if (token !== sessionToken || ws !== socket) return;
            const { code, reason } = event ?? {};
            if (code === 1000 && ['idle_timeout', 'inactivity_timeout', 'max_session_duration_reached',
              'max_turns_reached', 'max_search_turns_reached', 'max_input_audio_reached',
              'max_output_audio_reached', 'playback_followup_ended'].includes(reason)) {
              handleServerMessage({ type: 'session_limit', code: reason });
              return;
            }
            const knownReason = (code === 1001 && ['upstream_closing', 'server_shutdown'].includes(reason)) ||
              (code === 1011 && typeof reason === 'string' &&
                (reason.startsWith('upstream_') || reason === 'client_send_failed') &&
                Object.hasOwn(ERROR_MESSAGES, reason)) ||
              (code === 1008 && typeof reason === 'string' && Object.hasOwn(ERROR_MESSAGES, reason)) ||
              (code === 1000 && reason === 'response_timeout');
            handleNetworkDisconnect(knownReason ? reason : 'network_disconnected');
          };
        });
      } finally {
        if (connectPromise === pendingConnect) {
          connectPromise = null;
          connectingMode = null;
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
    if (disposed || holding || handsFreeRun || !isStartAllowed()) return false;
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

    if (!hasLiveAudioTrack(stream)) {
      if (!disposed && token === pressToken) holding = false;
      stopMediaStream(stream);
      reportError('mic_disconnected');
      return false;
    }

    const owner = {
      token,
      handsFree: false,
      uplinkEnabled: false,
      stream,
      ctx: null,
      source: null,
      node: null,
      sink: null,
      flush: null,
      resetBuffer: null,
      trackListeners: [],
      stopped: false,
    };
    capture = owner;
    attachTrackDisconnectListeners(owner);

    const connected = await ensureSession({ mode: 'ptt' });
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

    owner.uplinkEnabled = true;
    setState('listening', 'Listening… release to send.');
    if (!isCurrentPress() || !isStartAllowed() || capture !== owner || !wsReady || !ws || ws.readyState !== 1) {
      cleanupPressOwner(owner, token);
      if (!disposed && state === 'listening' && wsReady && token === pressToken) {
        setState('ready', 'Ready · hold to talk or tap Stop.');
      }
      return false;
    }

    startActiveOwnerTurn();
    try {
      ws.send(JSON.stringify({ type: 'turn_start' }));
    } catch {
      clearActiveOwnerTurn();
      cleanupPressOwner(owner, token);
      if (!disposed && token === pressToken) {
        reportError('upstream_closed');
      }
      return false;
    }

    if (!isCurrentPress() || capture !== owner) {
      clearActiveOwnerTurn();
      return false;
    }

    const turnCap = limits.maxTurnAudioMs || DEFAULT_MAX_TURN_AUDIO_MS;
    turnTimer = timers.setTimeout(() => {
      if (holding && token === pressToken && capture === owner) {
        release();
      }
    }, turnCap);
    return true;
  }

  function canClaimLocalWake(detection = {}) {
    const canBrowserWake = !parkedAcknowledged && browserConversationReady && capabilities.browserConversationAvailable;
    if (disposed || (!parkedAcknowledged && !canBrowserWake) || mode !== 'handsfree') return false;
    if (holding || handsFreeRun || ws || connectPromise) return false;
    if (isWakeInhibited() || !isStartAllowed()) return false;
    if (detection && detection.keyword !== undefined && (typeof detection.keyword !== 'string' || !detection.keyword)) {
      return false;
    }
    return true;
  }

  async function onLocalWake({ keyword = null, signal = null, stream: providedStream = null } = {}) {
    const requestedScope = parkedAcknowledged ? 'parked' : 'browser_conversation';
    const wakeScopeAuthorized = () => requestedScope === 'browser_conversation'
      ? (browserConversationReady && !parkedAcknowledged && capabilities.browserConversationAvailable)
      : parkedAcknowledged;
    if (
      disposed ||
      !wakeScopeAuthorized() ||
      mode !== 'handsfree' ||
      holding ||
      handsFreeRun ||
      ws ||
      connectPromise ||
      !isStartAllowed() ||
      signal?.aborted
    ) {
      stopMediaStream(providedStream);
      return false;
    }

    let stream = providedStream;
    if (stream) {
      if (!hasLiveAudioTrack(stream)) {
        stopMediaStream(stream);
        reportError('mic_disconnected');
        return false;
      }
    } else {
      if (typeof getUserMedia !== 'function') {
        reportError('mic_unavailable');
        return false;
      }
      try {
        stream = await requestTeslaMicrophone(getUserMedia);
      } catch (error) {
        if (!disposed) {
          const denied = error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError';
          reportError(denied ? 'mic_denied' : 'mic_unavailable');
        }
        return false;
      }
      if (
        disposed ||
        !wakeScopeAuthorized() ||
        mode !== 'handsfree' ||
        holding ||
        handsFreeRun ||
        ws ||
        connectPromise ||
        !isStartAllowed() ||
        signal?.aborted
      ) {
        stopMediaStream(stream);
        return false;
      }
      if (!hasLiveAudioTrack(stream)) {
        stopMediaStream(stream);
        reportError('mic_disconnected');
        return false;
      }
    }

    const token = ++pressToken;
    player.stopPlayback();

    let resolveRun;
    const runDone = new Promise((resolve) => {
      resolveRun = resolve;
    });
    let onSignalAbort = null;
    const run = {
      token,
      keyword,
      started: false,
      settled: false,
      finish(ok) {
        if (this.settled) return;
        this.settled = true;
        if (onSignalAbort && typeof signal?.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onSignalAbort); } catch {}
        }
        resolveRun(Boolean(ok));
      },
    };
    onSignalAbort = () => {
      if (handsFreeRun === run) {
        stop('Hands-free microphone stopped.');
      }
    };
    if (typeof signal?.addEventListener === 'function') {
      try { signal.addEventListener('abort', onSignalAbort, { once: true }); } catch {}
    }

    handsFreeRun = run;

    const owner = {
      token,
      handsFree: true,
      uplinkEnabled: false,
      stream,
      ctx: null,
      source: null,
      node: null,
      sink: null,
      flush: null,
      resetBuffer: null,
      trackListeners: [],
      stopped: false,
    };
    capture = owner;
    attachTrackDisconnectListeners(owner);

    const isCurrentHandsFree = () => (
      !disposed &&
      handsFreeRun === run &&
      capture === owner &&
      !owner.stopped &&
      owner.token === pressToken &&
      wakeScopeAuthorized() &&
      mode === 'handsfree' &&
      !signal?.aborted
    );

    const failHandsFreeSetup = (errorCode = null) => {
      followupTimer = clearTimer(followupTimer);
      if (capture === owner) {
        stopMicCapture({ flush: false, token });
      } else {
        teardownCapture(owner, { flush: false });
      }
      if (handsFreeRun === run) {
        if (ws || connectPromise) {
          sessionToken++;
          closeSocket(true);
        }
        if (errorCode && !disposed) {
          reportError(errorCode);
        } else if (!disposed && state !== 'error' && state !== 'idle') {
          setState('idle', defaultIdleDetail());
        }
        finishHandsFreeRun(false);
      }
    };

    const connected = await ensureSession({ mode: 'handsfree', scope: requestedScope });
    if (!connected || !isCurrentHandsFree() || !isStartAllowed() || !wsReady || !ws || ws.readyState !== 1) {
      failHandsFreeSetup();
      return await runDone;
    }

    try {
      const pipelineReady = await startMicPipeline(owner);
      if (!pipelineReady) {
        failHandsFreeSetup();
        return await runDone;
      }
    } catch (error) {
      failHandsFreeSetup(error?.code || 'audio_unavailable');
      return await runDone;
    }

    if (!isCurrentHandsFree() || !isStartAllowed() || !wsReady || !ws || ws.readyState !== 1) {
      failHandsFreeSetup();
      return await runDone;
    }

    const startedTurn = beginHandsFreeTurn(owner, { isFollowup: false });
    if (!startedTurn) {
      failHandsFreeSetup();
      return await runDone;
    }

    run.started = true;
    return await runDone;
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
    const hadPlaybackFeedback = Boolean(playbackFeedback);
    clearActiveOwnerTurn('cancelled');
    if (!holding) {
      if (!handsFreeRun) stopMicCapture({ flush: false });
      if (hadPlaybackFeedback) {
        player.stopPlayback();
        setState(state, detail);
      }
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

  function stop(reasonOrOptions = '') {
    const options = reasonOrOptions && typeof reasonOrOptions === 'object' ? reasonOrOptions : null;
    const reason = options ? String(options.reason || '') : String(reasonOrOptions || '');
    if (options?.resetMode) {
      mode = 'ptt';
    }
    playbackFeedback = '';
    clearActiveOwnerTurn();
    followupTimer = clearTimer(followupTimer);
    invalidatePress({ flush: false });
    sessionToken++;
    player.stopPlayback();
    closeSocket(true);
    const fallbackDetail = parkedAcknowledged
      ? (mode === 'handsfree'
          ? 'Parked hands-free armed · say a local wake phrase to start a temporary cloud Live session.'
          : 'Ready · hold to talk.')
      : (browserConversationReady
          ? 'Local standby · say a local wake phrase to start browser conversation.'
          : 'Confirm you are parked to enable Gemini Live.');
    setState('idle', reason || fallbackDetail);
    finishHandsFreeRun(true);
  }

  function setMode(nextMode) {
    if (!GEMINI_LIVE_MODES.includes(nextMode)) return false;
    if (mode === nextMode) return true;
    mode = nextMode;
    if (holding || handsFreeRun || ws || connectPromise || capture || player.playing) {
      stop(defaultIdleDetail());
      return true;
    }
    if (state === 'idle' || state === 'error') {
      setState('idle', defaultIdleDetail());
    } else {
      setState(state, detail);
    }
    return true;
  }

  function settingsChanged() {
    if (holding || handsFreeRun || ws || connectPromise || capture || player.playing) {
      stop('Gemini Live settings changed. Start a new session to apply them.');
    } else {
      setState(state, detail);
    }
  }

  function setCapabilities(nextCapabilities) {
    const next = normalizeGeminiLiveCapabilities(nextCapabilities);
    const previous = capabilities;
    capabilities = next;
    if (!next.models.includes(modelPreference)) modelPreference = null;
    model = modelPreference || next.defaultModel;
    if (model !== GEMINI_LIVE_MODEL_4 || !next.thinkingLevels.includes(thinkingPreference)) thinkingPreference = null;
    thinkingLevel = thinkingPreference || (model === next.defaultModel ? next.defaultThinkingLevel : 'off');
    if (JSON.stringify(previous) !== JSON.stringify(next)) settingsChanged();
  }

  function setModel(next) {
    if (!capabilities.models.includes(next)) return false;
    modelPreference = next;
    if (model !== next) {
      model = next;
      thinkingPreference = null;
      thinkingLevel = model === capabilities.defaultModel ? capabilities.defaultThinkingLevel : 'off';
      settingsChanged();
    }
    return true;
  }

  function setThinkingLevel(next) {
    if (model !== GEMINI_LIVE_MODEL_4 || !capabilities.thinkingLevels.includes(next)) return false;
    thinkingPreference = next;
    if (thinkingLevel !== next) {
      thinkingLevel = next;
      settingsChanged();
    }
    return true;
  }

  function setBrowserConversationReady(value) {
    const next = Boolean(value);
    if (browserConversationReady === next) return;
    browserConversationReady = next;
    if (!next) {
      if (!parkedAcknowledged) {
        mode = 'ptt';
        stop(defaultIdleDetail());
      }
      return;
    }
    if (state === 'idle' || state === 'error') {
      setState('idle', defaultIdleDetail());
    }
  }

  function setParkedAcknowledged(value) {
    const next = Boolean(value);
    if (parkedAcknowledged === next) return;
    parkedAcknowledged = next;
    if (!next) {
      mode = 'ptt';
      stop('Confirm you are parked to enable Gemini Live.');
      return;
    }
    if (state === 'idle' || state === 'error') {
      setState('idle', defaultIdleDetail());
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (typeof documentObj?.removeEventListener === 'function') {
      try { documentObj.removeEventListener('visibilitychange', handleDocumentVisibilityChange); } catch {}
    }
    wasPlaying = false;
    wakeInhibitedUntil = -Infinity;
    browserConversationReady = false;
    activeSessionScope = null;
    mode = 'ptt';
    clearActiveOwnerTurn();
    followupTimer = clearTimer(followupTimer);
    invalidatePress({ flush: false });
    sessionToken++;
    closeSocket(true);
    player.dispose();
    finishHandsFreeRun(false);
  }

  return Object.freeze({
    unlockPlayback,
    start,
    release,
    cancel,
    stop,
    targetChanged: () => stop({ resetMode: true }),
    setParkedAcknowledged,
    setBrowserConversationReady,
    setMode,
    setCapabilities,
    setModel,
    setThinkingLevel,
    answerActionConfirmation,
    canClaimLocalWake,
    onLocalWake,
    dispose,
    isWakeInhibited,
    get state() { return state; },
    get detail() { return detail; },
    get playbackRetry() { return playbackRetry?.message || ''; },
    get privateToolRetry() { return privateToolRetry?.message || ''; },
    get playbackFeedback() { return playbackFeedback; },
    get connected() { return wsReady && ws?.readyState === 1; },
    get parkedAcknowledged() { return parkedAcknowledged; },
    get browserConversationReady() { return browserConversationReady; },
    get sessionScope() { return activeSessionScope; },
    get holding() { return holding; },
    get playing() { return player.playing; },
    get mode() { return mode; },
    get sessionMode() { return sessionMode; },
    get handsFreeActive() { return Boolean(handsFreeRun); },
    get sessionChoice() { return selectedSessionChoice(); },
    get activeGoogleSearch() { return activeGoogleSearch; },
    get activePrivateTools() { return activePrivateTools; },
    get activePlayback() { return activePlayback; },
    get activeFullscreen() { return activeFullscreen; },
    get sessionId() { return wsReady ? activeSessionId : null; },
    get accessExpiresAt() { return wsReady ? activeSessionExpiresAt : 0; },
    get model() { return model; },
    get thinkingLevel() { return thinkingLevel; },
    get supportedModels() { return capabilities.models; },
    get supportedThinkingLevels() { return capabilities.thinkingLevels; },
  });
}
