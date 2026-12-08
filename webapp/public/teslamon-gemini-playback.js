import {parseTeslaMonVideoPreview} from './teslamon-intent.js?v=20261204-command-preview';

const VIDEO_PREFIX = /^(?:(?:can you|could you|would you|please)\s+)*(play|watch|put on|find|show me|search(?: for)?)\s+/i;
const WAKE_PREFIX = /^hey[,.!?’']*\s+(?:gemini|mycroft)\b(?:[’']s?)?[,.!?’']*\s*/i;
const BARE_WAKE = /^hey[,.!?’']*\s+(?:gemini|mycroft)\b(?:[’']s?)?[,.!?’']*$/i;
const LINK_OR_COMMAND = /[\x00-\x1f\x7f\\/`$<>|;&=@]|\b[a-z0-9-]+\.[a-z]{2,}\b|\b(?:https?|file|javascript|data):/iu;
const KNOWN_MKBHD_VARIANT = /\bm\.?\s*k\.?\s*b\.?\s*h\.?\s*d\b/giu;
const PRIVATE_CONTEXT = /\b(?:obsidian|(?:my|our|private|local|vault) (?:notes?|vault|files?|home|house|garage|tesla|car|vehicle|location|calendar|(?:security )?cameras?|passwords?|credentials?)|home assistant|(?:charging|battery|tesla) status|battery level|entity state|(?:last|previous|above|that|your|the) (?:answer|reply|result|note|transcript))\b/iu;
const OTHER_ACTION = /\b(?:run|execute|unlock|navigate|drive to|turn (?:on|off)|switch (?:on|off)|open (?:the |my )?(?:garage|door|browser|tab)|shell|terminal|command prompt|remote (?:tab|browser|device)|(?:other|another|different|new) (?:tab|browser|device)|on (?:the |my )?(?:tv|television|phone|mac mini)\b|(?:exit|enter|go) full[ -]?screen)\b/iu;
const SEARCH_MEDIA_CUE = /\b(?:video|videos|movie|movies|film|films|song|songs|music|trailer|trailers|clip|clips|upload|uploads|youtube|podcast|podcasts|stream|streams)\b/iu;

export function parseGeminiOwnerVideoIntent(text) {
  if (typeof text !== 'string' || text.length > 220) return null;
  const normalized = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const wakeOnly = BARE_WAKE.test(normalized);
  const line = normalized.replace(WAKE_PREFIX, '').trim();
  if (wakeOnly) return {wakeOnly: true};
  const command = line.match(VIDEO_PREFIX);
  const safeText = text.replace(KNOWN_MKBHD_VARIANT, 'MKBHD');
  const safeLine = line.replace(KNOWN_MKBHD_VARIANT, 'MKBHD');
  if (!command || LINK_OR_COMMAND.test(safeText) || LINK_OR_COMMAND.test(safeLine) ||
      PRIVATE_CONTEXT.test(line) || OTHER_ACTION.test(line)) return null;
  const verb = command[1].toLowerCase();
  // Normalize only the verb. Keep the owner's title, creator, and language.
  const intent = parseTeslaMonVideoPreview('play ' + line.slice(command[0].length));
  if (intent?.tool !== 'preview_search' || /^(?:the )?full[ -]?screen(?: mode)?$/i.test(intent.args.query)) return null;
  const searchOnly = ['find', 'show me', 'search', 'search for'].includes(verb);
  const requested = line.slice(command[0].length);
  if (searchOnly && !SEARCH_MEDIA_CUE.test(requested) &&
      !/\bMKBHD\b/i.test(intent.args.query)) return null;
  return {intent, searchOnly};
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
  onCommandPrompt = () => {},
}) {
  let sessionId = null;
  const consumed = new Set();
  let pendingPrivate = null;
  let pendingTimer = null;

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

  function route(turn, {playbackOnly = false} = {}) {
    if (isHidden() || (pendingPrivate && !isPendingValid(pendingPrivate))) {
      clearPendingPrivateQuery();
    }
    if (turn?.role !== 'user' || turn.finalized !== true || typeof turn.turnId !== 'string' || !turn.turnId ||
        typeof turn.sessionId !== 'string' || !turn.sessionId || isHidden() || !isCurrentSession(turn)) return false;
    if (sessionId !== turn.sessionId) {
      sessionId = turn.sessionId;
      consumed.clear();
    }
    if (consumed.has(turn.turnId)) return false;
    const isPrivate = turn.privateTools === true || isPrivateSession();
    const canPreview = () => !isHidden() && turn.privateTools !== true && !isPrivateSession() &&
      isPlaybackEnabled() && isCurrentSession(turn);
    const canParseVideo = turn.playbackEligible !== false && (isPrivate
      ? (isPlaybackEnabled() && isCurrentSession(turn))
      : canPreview());
    const video = canParseVideo ? parseGeminiOwnerVideoIntent(turn.text) : null;
    if (playbackOnly && !video) return false;
    if (consumed.size >= 64) consumed.delete(consumed.values().next().value);
    consumed.add(turn.turnId);
    clearPendingPrivateQuery();
    // The fullscreen router also dismisses an outstanding native tap on
    // a subsequent owner turn that has no fullscreen intent.
    routeFullscreen(turn);
    return routeVideo(video, turn, isPrivate, canPreview);
  }

  function routeVideo(video, turn, isPrivate, canPreview) {
    if (video?.wakeOnly) {
      if (!isPlaybackEnabled() || !isCurrentSession(turn)) return false;
      try { onCommandPrompt(turn); } catch {}
      return true;
    }
    if (!video) return false;
    if (!isPrivate) {
      if (!canPreview()) return false;
      routePreview(video, canPreview, turn.text);
      return true;
    }
    if (typeof onPrivateQueryChange !== 'function' || !isPlaybackEnabled() || isHidden() || !isCurrentSession(turn)) {
      return false;
    }
    const currentNow = Number(now());
    const ttl = Number(privateQueryTtlMs);
    if (!Number.isFinite(currentNow) || !Number.isFinite(ttl) || ttl <= 0) return false;
    const deadline = Math.floor(currentNow + ttl);
    const expiresAt = Number.isFinite(turn.accessExpiresAt)
      ? Math.min(deadline, turn.accessExpiresAt) : deadline;
    const remaining = expiresAt - currentNow;
    if (!(remaining > 0)) return false;
    const prompt = Object.freeze({
      query: video.intent.args.query,
      searchOnly: video.searchOnly,
      expiresAt,
    });
    pendingPrivate = { turn, video, prompt, expiresAt };
    if (typeof timers?.setTimeout === 'function') {
      pendingTimer = timers.setTimeout(() => {
        pendingTimer = null;
        if (pendingPrivate?.prompt === prompt) clearPendingPrivateQuery();
      }, remaining);
    }
    try { onPrivateQueryChange(prompt); } catch {}
    return true;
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
    routePreview(entry.video, canConfirmedPreview, entry.turn.text, {
      privateConfirmed: true,
      confirmedQuery: entry.prompt.query,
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

  route.confirmPrivateQuery = confirmPrivateQuery;
  route.cancelPrivateQuery = cancelPrivateQuery;
  route.clearPendingPrivateQuery = clearPendingPrivateQuery;
  route.getPendingPrivateQuery = () => pendingPrivate?.prompt || null;
  return route;
}
