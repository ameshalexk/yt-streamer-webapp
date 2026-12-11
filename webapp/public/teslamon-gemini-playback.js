import {normalizeVideoInitials} from './teslamon-video-search.js';
import {parseTeslaMonVideoPreview} from './teslamon-intent.js?v=20261209-aura-search';

const VIDEO_PREFIX = /^(?:(?:can you|could you|would you|please)\s+)*(play|watch|put on|find|show me|search(?: for)?)\s+/i;
const WAKE_PREFIX = /^hey[,.!?’']*\s+(?:gemini|mycroft)\b(?:[’']s?)?[,.!?’']*\s*/i;
const BARE_WAKE = /^hey[,.!?’']*\s+(?:gemini|mycroft)\b(?:[’']s?)?[,.!?’']*$/i;
const LINK_OR_COMMAND = /[\x00-\x1f\x7f\\/`$<>|;&=@]|\b[a-z0-9-]+\.[a-z]{2,}\b|\b(?:https?|file|javascript|data|ws|wss|ftp):|\bwww\./iu;
const PRIVATE_CONTEXT = /\b(?:obsidian|(?:my|our|private|local|vault) (?:notes?|vault|files?|home|house|garage|tesla|car|vehicle|location|calendar|(?:security )?cameras?|passwords?|credentials?)|home assistant|(?:charging|battery|tesla) status|battery level|entity state|(?:last|previous|above|that|your|the) (?:answer|reply|result|note|transcript)|password|passwords|credential|credentials|api[\s_-]?key|access[\s_-]?token|secret|secrets)\b/iu;
const OTHER_ACTION = /\b(?:run|execute|unlock|lock|navigate|drive to|turn (?:on|off)|switch (?:on|off)|open (?:the |my )?(?:garage|door|browser|tab)|shell|terminal|command prompt|remote (?:tab|browser|device)|(?:other|another|different|new) (?:tab|browser|device)|on (?:the |my )?(?:tv|television|phone|mac mini|tesla|ps5|playstation)\b|(?:exit|enter|go) full[ -]?screen)\b/iu;
const SEARCH_MEDIA_CUE = /\b(?:video|videos|movie|movies|film|films|song|songs|music|trailer|trailers|clip|clips|upload|uploads|youtube|podcast|podcasts|stream|streams)\b/iu;
const CALL_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export function parseGeminiOwnerVideoIntent(text) {
  if (typeof text !== 'string' || text.length > 220) return null;
  const normalized = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const wakeOnly = BARE_WAKE.test(normalized);
  const line = normalized.replace(WAKE_PREFIX, '').trim();
  if (wakeOnly) return {wakeOnly: true};
  const command = line.match(VIDEO_PREFIX);
  const safeText = normalizeVideoInitials(text);
  const safeLine = normalizeVideoInitials(line);
  if (!command || LINK_OR_COMMAND.test(safeText) || LINK_OR_COMMAND.test(safeLine) ||
      PRIVATE_CONTEXT.test(safeLine) || OTHER_ACTION.test(safeLine)) return null;
  const verb = command[1].toLowerCase();
  // Normalize only the verb. Keep the owner's title, creator, and language.
  const intent = parseTeslaMonVideoPreview('play ' + line.slice(command[0].length));
  if (intent?.tool !== 'preview_search' || /^(?:the )?full[ -]?screen(?: mode)?$/i.test(intent.args.query)) return null;
  const searchOnly = ['find', 'show me', 'search', 'search for'].includes(verb);
  const requested = line.slice(command[0].length);
  if (searchOnly && !SEARCH_MEDIA_CUE.test(requested)) return null;
  return {intent, searchOnly};
}

/**
 * Validate a structured `play_youtube_video` tool request received over the
 * authenticated same-tab bridge. Rejects raw URLs, shell/commands, private
 * context, remote devices, generic queries, and invalid sort values.
 */
export function validateGeminiPlaybackToolRequest(request) {
  if (!request || typeof request !== 'object') return null;
  if (typeof request.callId !== 'string' || !CALL_ID_PATTERN.test(request.callId)) return null;
  if (typeof request.turnId !== 'string' || !request.turnId) return null;
  if (typeof request.sessionId !== 'string' || !request.sessionId) return null;
  if (typeof request.query !== 'string' || request.query.length < 2 || request.query.length > 120) return null;
  if (request.searchOnly !== undefined && typeof request.searchOnly !== 'boolean') return null;
  if (Object.hasOwn(request, 'source') ||
      (request.sort !== undefined && request.sort !== 'newest')) return null;

  const normalized = request.query.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const safeRaw = normalizeVideoInitials(request.query);
  const safeLine = normalizeVideoInitials(normalized);
  if (!normalized || normalized.length < 2 || normalized.length > 120 ||
      LINK_OR_COMMAND.test(safeRaw) || LINK_OR_COMMAND.test(safeLine) ||
      PRIVATE_CONTEXT.test(safeLine) || OTHER_ACTION.test(safeLine)) {
    return null;
  }

  const intent = parseTeslaMonVideoPreview('play ' + normalized);
  if (intent?.tool !== 'preview_search' || (intent.args.sort && !request.sort)) return null;
  return {
    intent: {tool: 'preview_search', args: {...intent.args, ...(request.sort ? {sort: request.sort} : {})}},
    searchOnly: request.searchOnly === true,
  };
}

export const DEFAULT_PRIVATE_QUERY_TTL_MS = 12_000;

export function createGeminiOwnerPlaybackRouter({
  isCurrentSession,
  isPlaybackEnabled,
  isPrivateSession = () => false,
  isHidden = () => false,
  now = () => Date.now(),
  timers = globalThis,
  privateQueryTtlMs = DEFAULT_PRIVATE_QUERY_TTL_MS,
  onPrivateQueryChange = null,
  routePreview,
  routeFullscreen,
}) {
  let sessionId = null;
  const consumedFullscreenTurns = new Set();
  const consumedToolCalls = new Set();
  const consumedToolTurns = new Set();
  let pendingPrivate = null;
  let pendingTimer = null;

  function resetIfSessionChanged(nextSessionId) {
    if (sessionId !== nextSessionId) {
      sessionId = nextSessionId;
      consumedFullscreenTurns.clear();
      consumedToolCalls.clear();
      consumedToolTurns.clear();
    }
  }

  function trackBounded(set, key) {
    if (set.size >= 64) set.delete(set.values().next().value);
    set.add(key);
  }

  function clearPendingTimer() {
    if (pendingTimer !== null) {
      try { timers?.clearTimeout?.(pendingTimer); } catch {}
      pendingTimer = null;
    }
  }

  function clearPendingPrivateQuery() {
    clearPendingTimer();
    if (!pendingPrivate) return;
    pendingPrivate = null;
    try { onPrivateQueryChange?.(null); } catch {}
  }

  function isPendingValid(entry) {
    if (!entry || isHidden() || !isPlaybackEnabled() || !isCurrentSession(entry.turn)) return false;
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow) || !(currentNow < entry.expiresAt)) return false;
    if (Number.isFinite(entry.turn.accessExpiresAt) && !(currentNow < entry.turn.accessExpiresAt)) return false;
    return true;
  }

  // Owner turn completion routes ONLY same-tab fullscreen. Video playback NEVER
  // triggers from transcripts — it executes solely via `handlePlaybackToolRequest`.
  function route(turn) {
    if (isHidden() || (pendingPrivate && !isPendingValid(pendingPrivate))) {
      clearPendingPrivateQuery();
    }
    if (turn?.role !== 'user' || turn.finalized !== true || typeof turn.turnId !== 'string' || !turn.turnId ||
        typeof turn.sessionId !== 'string' || !turn.sessionId || isHidden() || !isCurrentSession(turn)) return false;
    resetIfSessionChanged(turn.sessionId);
    if (consumedFullscreenTurns.has(turn.turnId)) return false;
    trackBounded(consumedFullscreenTurns, turn.turnId);
    // Keep any private confirmation created for THIS same turn alive; dismiss
    // only an older turn's pending prompt when a newer turn completes.
    if (pendingPrivate && pendingPrivate.turn.turnId !== turn.turnId) {
      clearPendingPrivateQuery();
    }
    // The fullscreen router also dismisses an outstanding native tap on
    // a subsequent owner turn that has no fullscreen intent.
    routeFullscreen(turn);
    return false;
  }

  async function handlePlaybackToolRequest(request) {
    if (isHidden() || (pendingPrivate && !isPendingValid(pendingPrivate))) {
      clearPendingPrivateQuery();
    }
    const video = validateGeminiPlaybackToolRequest(request);
    if (!video) {
      return {status: 'failed', code: 'invalid_playback_request'};
    }
    if (isHidden() || !isPlaybackEnabled() || !isCurrentSession(request)) {
      return {status: 'cancelled', code: 'cancelled'};
    }
    resetIfSessionChanged(request.sessionId);
    if (consumedToolCalls.has(request.callId) || consumedToolTurns.has(request.turnId)) {
      return {status: 'failed', code: 'invalid_playback_request'};
    }
    trackBounded(consumedToolCalls, request.callId);
    trackBounded(consumedToolTurns, request.turnId);
    clearPendingPrivateQuery();

    const isPrivate = request.privateTools === true || isPrivateSession();
    if (isPrivate) {
      if (typeof onPrivateQueryChange !== 'function' || !isPlaybackEnabled() || isHidden() || !isCurrentSession(request)) {
        return {status: 'cancelled', code: 'cancelled'};
      }
      const currentNow = Number(now());
      const ttl = Number(privateQueryTtlMs);
      if (!Number.isFinite(currentNow) || !Number.isFinite(ttl) || ttl <= 0) {
        return {status: 'failed', code: 'playback_failed'};
      }
      const deadline = Math.floor(currentNow + ttl);
      const expiresAt = Number.isFinite(request.accessExpiresAt)
        ? Math.min(deadline, request.accessExpiresAt) : deadline;
      const remaining = expiresAt - currentNow;
      if (!(remaining > 0)) {
        return {status: 'cancelled', code: 'cancelled'};
      }
      const prompt = Object.freeze({
        query: video.intent.args.query,
        searchOnly: video.searchOnly,
        expiresAt,
      });
      pendingPrivate = {
        turn: {
          sessionId: request.sessionId,
          turnId: request.turnId,
          accessExpiresAt: request.accessExpiresAt,
          text: video.intent.args.query,
        },
        video,
        prompt,
        expiresAt,
      };
      if (typeof timers?.setTimeout === 'function') {
        pendingTimer = timers.setTimeout(() => {
          pendingTimer = null;
          if (pendingPrivate?.prompt === prompt) clearPendingPrivateQuery();
        }, remaining);
      }
      try {
        onPrivateQueryChange(prompt, {
          sessionId: request.sessionId,
          originTurnId: request.turnId,
          accessExpiresAt: request.accessExpiresAt,
        });
      } catch {}
      return {
        status: 'confirmation_required',
        query: video.intent.args.query,
      };
    }

    const canPreview = () => !isHidden() && request.privateTools !== true && !isPrivateSession() &&
      isPlaybackEnabled() && isCurrentSession(request);
    if (!canPreview()) {
      return {status: 'cancelled', code: 'cancelled'};
    }
    try {
      const result = await routePreview(video, canPreview, video.intent.args.query, {
        signal: request.signal,
        callId: request.callId,
        turnId: request.turnId,
      });
      if (!result || typeof result !== 'object' || typeof result.status !== 'string') {
        return {status: 'failed', code: 'playback_failed'};
      }
      return result;
    } catch {
      return {status: 'failed', code: 'playback_failed'};
    }
  }

  function confirmPrivateQuery(prompt, event) {
    if (event?.type !== 'click' || event.isTrusted !== true) return false;
    const entry = pendingPrivate;
    if (!entry || entry.prompt !== prompt || typeof prompt?.query !== 'string' ||
        prompt.query !== entry.video.intent.args.query) {
      return false;
    }
    if (!isPendingValid(entry)) {
      clearPendingPrivateQuery();
      return false;
    }
    clearPendingPrivateQuery();
    const canConfirmedPreview = () => !isHidden() && isPlaybackEnabled() && isCurrentSession(entry.turn);
    if (!canConfirmedPreview()) return false;
    void routePreview(entry.video, canConfirmedPreview, entry.turn.text, {
      privateConfirmed: true,
      confirmedQuery: entry.prompt.query,
    });
    return true;
  }

  function confirmPrivateQueryBySpokenTurn({ prompt, sessionId, originTurnId, confirmTurnId } = {}) {
    const entry = pendingPrivate;
    if (
      !entry ||
      !prompt ||
      entry.prompt !== prompt ||
      typeof prompt.query !== 'string' ||
      prompt.query !== entry.video.intent.args.query ||
      typeof sessionId !== 'string' ||
      sessionId !== entry.turn.sessionId ||
      typeof originTurnId !== 'string' ||
      originTurnId !== entry.turn.turnId ||
      typeof confirmTurnId !== 'string' ||
      !confirmTurnId ||
      confirmTurnId === originTurnId
    ) {
      return false;
    }
    if (!isPendingValid(entry)) {
      clearPendingPrivateQuery();
      return false;
    }
    clearPendingPrivateQuery();
    const canConfirmedPreview = () => !isHidden() && isPlaybackEnabled() && isCurrentSession(entry.turn);
    if (!canConfirmedPreview()) return false;
    // Pass ONLY the already-validated public query; never private transcripts or notes.
    void routePreview(entry.video, canConfirmedPreview, entry.prompt.query, {
      privateConfirmed: true,
      confirmedQuery: entry.prompt.query,
      spokenConfirmTurnId: confirmTurnId,
    });
    return true;
  }

  function cancelPrivateQuery(prompt, event) {
    if (event !== undefined && (event?.type !== 'click' || event.isTrusted !== true)) return false;
    if (!pendingPrivate) return false;
    if (prompt !== undefined && pendingPrivate.prompt !== prompt) return false;
    clearPendingPrivateQuery();
    return true;
  }

  route.handlePlaybackToolRequest = handlePlaybackToolRequest;
  route.confirmPrivateQuery = confirmPrivateQuery;
  route.confirmPrivateQueryBySpokenTurn = confirmPrivateQueryBySpokenTurn;
  route.cancelPrivateQuery = cancelPrivateQuery;
  route.clearPendingPrivateQuery = clearPendingPrivateQuery;
  route.getPendingPrivateQuery = () => pendingPrivate?.prompt || null;
  return route;
}
