// Bounded, fail-closed spoken yes/no confirmation controller for public search
// and public-search context switches.
//
// Invariants:
// - Bound to one active sessionId, originTurnId, and accessExpiresAt.
// - Short-lived TTL (default 12s, hard max 15s); auto-expires and clears on
//   hide, Disconnect, Stop, or session end.
// - Accepts ONLY explicit, unambiguous finalized user audio turns (never model
//   echoes, assistant turns, unfinalized partials, or same-turn self-confirm).
// - Rejects ambiguous, mixed, stale, or replayed turns fail-closed.
// - Never carries private data/context into public search.

export const SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS = 12_000;
export const MAX_SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS = 15_000;

export const PUBLIC_SEARCH_CONFIRM_KINDS = Object.freeze([
  'public_search_query',
  'public_search_context_switch',
]);

const WAKE_PREFIX_RE = /^hey[,.!?’']*\s+(?:gemini|mycroft|jarvis|rhasspy)\b(?:[’']s?)?[,.!?’']*\s*/i;
const LINK_OR_COMMAND_RE = /[\x00-\x1f\x7f\\/`$<>|;&=@]|\b[a-z0-9-]+\.[a-z]{2,}\b|\b(?:https?|file|javascript|data|ws|wss|ftp):|\bwww\./iu;
const PRIVATE_CONTEXT_RE = /\b(?:obsidian|(?:my|our|private|local|vault)\s+(?:notes?|vault|files?|home|house|garage|tesla|car|vehicle|location|calendar|(?:security\s+)?cameras?|passwords?|credentials?)|home\s+assistant|(?:charging|battery|tesla)\s+status|battery\s+level|entity\s+state|(?:last|previous|above|that|your|the)\s+(?:answer|reply|result|note|transcript)|password|passwords|credential|credentials|api[\s_-]?key|access[\s_-]?token|secret|secrets)\b/iu;

const MODEL_ECHO_RE = /\b(?:search\s+videos?\s+for|would\s+you\s+like|do\s+you\s+want\s+me\s+to|say\s+yes\s+or\s+no|confirm\s+public\s+search|sends?\s+only\s+this\s+query|outside\s+your\s+private\s+session|tap\s+search\s+video|switching\s+to\s+public\s+search)\b/i;

const AFFIRMATIVE_PHRASES = Object.freeze(new Set([
  'yes',
  'yeah',
  'yep',
  'yes please',
  'yes search',
  'yes public search',
  'confirm',
  'approve',
  'go ahead',
  'do it',
  'switch to public search',
  'yes switch to public search',
]));

const NEGATIVE_PHRASES = Object.freeze(new Set([
  'no',
  'nope',
  'nah',
  'no thanks',
  'no thank you',
  'cancel',
  'stop',
  'never mind',
  'nevermind',
  'dont search',
  'do not search',
  'stay private',
  'no stay private',
  'no keep it private',
]));

export function hasPrivateContextLeak(text) {
  if (typeof text !== 'string') return true;
  const normalized = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!normalized) return false;
  return LINK_OR_COMMAND_RE.test(normalized) || PRIVATE_CONTEXT_RE.test(normalized);
}

export function sanitizePublicSearchQuery(query) {
  if (typeof query !== 'string') return null;
  const normalized = query.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (normalized.length < 2 || normalized.length > 120) return null;
  if (hasPrivateContextLeak(normalized)) return null;
  return normalized;
}

export function parseSpokenPublicSearchDecision(text) {
  if (typeof text !== 'string') return 'ambiguous';
  const raw = text.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!raw || raw.length > 60 || /[\x00-\x1f\x7f?]/.test(raw)) {
    return MODEL_ECHO_RE.test(raw) ? 'model_echo' : 'ambiguous';
  }
  if (MODEL_ECHO_RE.test(raw)) return 'model_echo';

  const stripped = raw
    .replace(WAKE_PREFIX_RE, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[.!,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) return 'ambiguous';
  if (MODEL_ECHO_RE.test(stripped)) return 'model_echo';

  const hasYesCue = /\b(?:yes|yeah|yep|confirm|approve|go ahead|do it)\b/.test(stripped);
  const hasNoCue = /\b(?:no|nope|nah|cancel|stop|never\s*mind|dont|do not|stay private)\b/.test(stripped);
  if (hasYesCue && hasNoCue) return 'ambiguous';

  if (AFFIRMATIVE_PHRASES.has(stripped)) return 'yes';
  if (NEGATIVE_PHRASES.has(stripped)) return 'no';
  return 'ambiguous';
}

export function createSpokenPublicSearchConfirmationController({
  isCurrentSession = () => false,
  isHidden = () => false,
  now = () => Date.now(),
  timers = globalThis,
  ttlMs = SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS,
  onChange = null,
  onConfirm = null,
  onCancel = null,
} = {}) {
  let pending = null;
  let pendingTimer = null;
  const consumedTurnIds = new Set();

  function trackBounded(set, key) {
    if (set.size >= 64) set.delete(set.values().next().value);
    set.add(key);
  }

  function clearTimer() {
    if (pendingTimer !== null) {
      try { timers?.clearTimeout?.(pendingTimer); } catch {}
      pendingTimer = null;
    }
  }

  function clear(reason = 'cleared') {
    clearTimer();
    if (!pending) return false;
    const old = pending;
    pending = null;
    try { onChange?.(null, { reason }); } catch {}
    if (
      reason === 'expired' ||
      reason === 'hidden' ||
      reason === 'disconnected' ||
      reason === 'stale_session' ||
      reason === 'ambiguous' ||
      reason === 'model_echo' ||
      reason === 'private_data_blocked' ||
      reason === 'replayed_turn'
    ) {
      try {
        onCancel?.({
          reason,
          kind: old.kind,
          query: old.query,
          sessionId: old.sessionId,
          originTurnId: old.originTurnId,
        });
      } catch {}
    }
    return true;
  }

  function isEntryValid(entry, currentNow) {
    if (!entry || isHidden()) return { ok: false, reason: 'hidden' };
    if (!Number.isFinite(currentNow) || !(currentNow < entry.expiresAt)) {
      return { ok: false, reason: 'expired' };
    }
    if (!Number.isFinite(entry.accessExpiresAt) || !(currentNow < entry.accessExpiresAt)) {
      return { ok: false, reason: 'expired' };
    }
    if (!isCurrentSession({ sessionId: entry.sessionId, accessExpiresAt: entry.accessExpiresAt })) {
      return { ok: false, reason: 'stale_session' };
    }
    return { ok: true, reason: 'ok' };
  }

  function offer({
    sessionId,
    originTurnId,
    accessExpiresAt,
    kind = 'public_search_context_switch',
    query = null,
    ttlMs: overrideTtlMs = ttlMs,
  } = {}) {
    clear('superseded');
    if (isHidden()) return { ok: false, code: 'hidden' };
    if (!PUBLIC_SEARCH_CONFIRM_KINDS.includes(kind)) {
      return { ok: false, code: 'invalid_kind' };
    }
    if (typeof sessionId !== 'string' || !sessionId || typeof originTurnId !== 'string' || !originTurnId) {
      return { ok: false, code: 'invalid_session' };
    }
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow) || !Number.isFinite(accessExpiresAt) || !(currentNow < accessExpiresAt)) {
      return { ok: false, code: 'expired' };
    }
    if (!isCurrentSession({ sessionId, accessExpiresAt })) {
      return { ok: false, code: 'stale_session' };
    }

    let safeQuery = null;
    if (kind === 'public_search_query' || query !== null) {
      safeQuery = sanitizePublicSearchQuery(query);
      if (!safeQuery) {
        return { ok: false, code: 'private_or_invalid_query' };
      }
    }

    const requestedTtl = Number(overrideTtlMs);
    if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
      return { ok: false, code: 'invalid_ttl' };
    }
    const boundedTtl = Math.min(Math.floor(requestedTtl), MAX_SPOKEN_PUBLIC_SEARCH_CONFIRM_TTL_MS);
    const expiresAt = Math.min(Math.floor(currentNow + boundedTtl), accessExpiresAt);
    const remaining = expiresAt - currentNow;
    if (!(remaining > 0)) {
      return { ok: false, code: 'expired' };
    }

    const prompt = Object.freeze({
      kind,
      query: safeQuery,
      sessionId,
      originTurnId,
      expiresAt,
      carriesPrivateData: false,
    });
    pending = {
      kind,
      query: safeQuery,
      sessionId,
      originTurnId,
      accessExpiresAt,
      expiresAt,
      prompt,
    };

    if (typeof timers?.setTimeout === 'function') {
      pendingTimer = timers.setTimeout(() => {
        pendingTimer = null;
        if (pending?.prompt === prompt) {
          clear('expired');
        }
      }, remaining);
    }

    try { onChange?.(prompt, { reason: 'offered' }); } catch {}
    return { ok: true, prompt };
  }

  function handleSpokenTurn(turn) {
    if (!pending) {
      return Object.freeze({ handled: false, decision: 'none', reason: 'no_pending_prompt' });
    }
    const currentNow = Number(now());
    const validity = isEntryValid(pending, currentNow);
    if (!validity.ok) {
      clear(validity.reason);
      return Object.freeze({ handled: true, decision: 'rejected', reason: validity.reason });
    }

    if (!turn || typeof turn !== 'object') {
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'invalid_turn' });
    }
    // Reject assistant turns, model echoes, unfinalized partials, or transcript-only turns without user audio.
    if (
      turn.role !== 'user' ||
      turn.finalized !== true ||
      turn.assistantEcho === true ||
      turn.hasUserAudio !== true
    ) {
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'model_echo_or_unverified_audio' });
    }
    if (typeof turn.sessionId !== 'string' || !turn.sessionId || typeof turn.turnId !== 'string' || !turn.turnId) {
      clear('stale_session');
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'stale_session' });
    }
    if (turn.sessionId !== pending.sessionId || !isCurrentSession(turn)) {
      clear('stale_session');
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'stale_session' });
    }
    if (turn.turnId === pending.originTurnId) {
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'origin_turn_cannot_self_confirm' });
    }
    if (consumedTurnIds.has(turn.turnId)) {
      clear('replayed_turn');
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'replayed_turn' });
    }

    const decision = parseSpokenPublicSearchDecision(turn.text);
    const entry = pending;
    trackBounded(consumedTurnIds, turn.turnId);

    if (decision === 'model_echo') {
      clear('model_echo');
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'model_echo' });
    }
    if (decision === 'ambiguous') {
      clear('ambiguous');
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'ambiguous' });
    }
    if (decision === 'no') {
      clear('spoken_no');
      try {
        onCancel?.({
          reason: 'spoken_no',
          kind: entry.kind,
          query: entry.query,
          sessionId: entry.sessionId,
          originTurnId: entry.originTurnId,
          turnId: turn.turnId,
        });
      } catch {}
      return Object.freeze({ handled: true, decision: 'cancelled', reason: 'spoken_no' });
    }

    // decision === 'yes': re-verify private-data isolation and clear single-use prompt before dispatch.
    if (entry.query !== null && hasPrivateContextLeak(entry.query)) {
      clear('private_data_blocked');
      return Object.freeze({ handled: true, decision: 'rejected', reason: 'private_data_blocked' });
    }

    clear('confirmed');
    const confirmation = Object.freeze({
      kind: entry.kind,
      query: entry.query,
      sessionId: entry.sessionId,
      originTurnId: entry.originTurnId,
      confirmTurnId: turn.turnId,
      carriesPrivateData: false,
    });
    try { onConfirm?.(confirmation); } catch {}
    return Object.freeze({
      handled: true,
      decision: 'confirmed',
      reason: 'spoken_yes',
      kind: entry.kind,
      query: entry.query,
      carriesPrivateData: false,
    });
  }

  return Object.freeze({
    offer,
    handleSpokenTurn,
    clear,
    getPending: () => pending?.prompt || null,
  });
}
