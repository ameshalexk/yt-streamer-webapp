import {parseTeslaMonVideoPreview} from './teslamon-intent.js?v=20261204-command-preview';

const VIDEO_PREFIX = /^(?:(?:can you|could you|would you|please)\s+)*(play|watch|put on|find|show me|search(?: for)?)\s+/i;
const LINK_OR_COMMAND = /[\x00-\x1f\x7f\\/`$<>|;&=@]|\b[a-z0-9-]+\.[a-z]{2,}\b|\b(?:https?|file|javascript|data):/iu;
const PRIVATE_CONTEXT = /\b(?:obsidian|(?:my|our|private|local|vault) (?:notes?|vault|files?|home|house|garage|tesla|car|vehicle|location|calendar|(?:security )?cameras?|passwords?|credentials?)|home assistant|(?:charging|battery|tesla) status|battery level|entity state|(?:last|previous|above|that|your|the) (?:answer|reply|result|note|transcript))\b/iu;
const OTHER_ACTION = /\b(?:run|execute|unlock|navigate|drive to|turn (?:on|off)|switch (?:on|off)|open (?:the |my )?(?:garage|door|browser|tab)|shell|terminal|command prompt|remote (?:tab|browser|device)|(?:other|another|different|new) (?:tab|browser|device)|on (?:the |my )?(?:tv|television|phone|mac mini)\b|(?:exit|enter|go) full[ -]?screen)\b/iu;

export function parseGeminiOwnerVideoIntent(text) {
  if (typeof text !== 'string' || text.length > 220) return null;
  const line = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const command = line.match(VIDEO_PREFIX);
  if (!command || LINK_OR_COMMAND.test(text) || LINK_OR_COMMAND.test(line) ||
      PRIVATE_CONTEXT.test(line) || OTHER_ACTION.test(line)) return null;
  const verb = command[1].toLowerCase();
  // Normalize only the verb. Keep the owner's title, creator, and language.
  const intent = parseTeslaMonVideoPreview('play ' + line.slice(command[0].length));
  if (intent?.tool !== 'preview_search' || /^(?:the )?full[ -]?screen(?: mode)?$/i.test(intent.args.query)) return null;
  return {intent, searchOnly: ['find', 'show me', 'search', 'search for'].includes(verb)};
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

  function route(turn) {
    if (isHidden() || (pendingPrivate && !isPendingValid(pendingPrivate))) {
      clearPendingPrivateQuery();
    }
    if (turn?.role !== 'user' || turn.finalized !== true || typeof turn.turnId !== 'string' || !turn.turnId ||
        typeof turn.sessionId !== 'string' || !turn.sessionId || isHidden() || !isCurrentSession(turn)) return;
    if (sessionId !== turn.sessionId) {
      sessionId = turn.sessionId;
      consumed.clear();
    }
    if (consumed.has(turn.turnId)) return;
    consumed.add(turn.turnId);
    clearPendingPrivateQuery();
    const isPrivate = turn.privateTools === true || isPrivateSession();
    const canPreview = () => !isHidden() && turn.privateTools !== true && !isPrivateSession() &&
      isPlaybackEnabled() && isCurrentSession(turn);
    const canParseVideo = isPrivate
      ? (isPlaybackEnabled() && isCurrentSession(turn))
      : canPreview();
    const video = canParseVideo ? parseGeminiOwnerVideoIntent(turn.text) : null;
    // The fullscreen router also dismisses an outstanding native tap on
    // a subsequent owner turn that has no fullscreen intent.
    routeFullscreen(turn);
    if (!video) return;
    if (!isPrivate) {
      if (canPreview()) routePreview(video, canPreview, turn.text);
      return;
    }
    if (typeof onPrivateQueryChange !== 'function' || !isPlaybackEnabled() || isHidden() || !isCurrentSession(turn)) {
      return;
    }
    const currentNow = Number(now());
    const ttl = Number(privateQueryTtlMs);
    if (!Number.isFinite(currentNow) || !Number.isFinite(ttl) || ttl <= 0) return;
    const deadline = Math.floor(currentNow + ttl);
    const expiresAt = Number.isFinite(turn.accessExpiresAt)
      ? Math.min(deadline, turn.accessExpiresAt) : deadline;
    const remaining = expiresAt - currentNow;
    if (!(remaining > 0)) return;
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
