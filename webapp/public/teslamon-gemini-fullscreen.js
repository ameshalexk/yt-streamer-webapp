// Narrow, privacy-default-off Streamer fullscreen controller for TeslaMon Gemini Live.
//
// Security & UX invariants:
// - Fullscreen ONLY (`request_fullscreen` and `exit_fullscreen`). Never executes
//   general playback, media search, Home Assistant, Tesla, or browser-agent actions.
// - Targets ONLY the current signed-in Streamer origin and verified player adapter.
// - Never executes on a model/tool result alone: requires a matching, FINALIZED
//   owner transcript with explicit fullscreen intent in the SAME turn.
// - Deduplicates by callId and (turnId, action) so model retries/replays cannot re-fire.
// - Cancels in-flight actions and clears pending one-tap fallback immediately on
//   session entitlement loss, expiry, session end, or turn superseding.
// - Preserves browser transient user activation by performing all checks synchronously
//   with zero `await` before invoking `adapter.execute(action, {}, { signal })`.
// - Verifies observed fullscreen state from the adapter; never reports false success.
// - Provides a single-use, session/turn-bound one-tap `needs_user_gesture` fallback.

export const GEMINI_FULLSCREEN_ACTIONS = Object.freeze([
  "request_fullscreen",
  "exit_fullscreen",
]);

export const DEFAULT_ALLOWED_STREAMER_ORIGINS = Object.freeze([
  "https://stream.ameshalex.com",
]);

export const DEFAULT_FALLBACK_TTL_MS = 15_000;

const ALLOWED_ACTIONS = new Set(GEMINI_FULLSCREEN_ACTIONS);
const VALID_FULLSCREEN_MODES = new Set(["native", "in_page", "none", "unknown"]);
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

const NEGATION_RE = /\b(?:don'?t|do not|not|never|no|cancel|abort|avoid|without)\b/i;
const QUESTION_RE = /^(?:is|are|was|were|am|what|how|check|tell me|status)\b/i;
const COMPOUND_RE = /(?:\b(?:and(?: then)?|then|also|plus)\b|[,;])\s*(?:play|watch|pause|resume|stop|turn|switch|set|open|close|unlock|lock|dim|check|start|find|search|navigate|drive|pull)/i;
const EXIT_RE = /^(?:(?:please|can you|could you|would you)\s+)*(?:(?:exit|leave|close|quit|stop|turn off|disable|minimize|get out of|go out of|out of)\s+(?:the\s+|this\s+)?(?:(?:streamer|video|player)\s+)?full[\s-]?screen(?:\s+mode)?|unfullscreen)(?:\s+please)?$/i;
const ENTER_RE = /^(?:(?:please|can you|could you|would you)\s+)*(?:(?:go|enter|turn on|enable|open|show|switch to|expand to|put(?:\s+(?:it|this|the\s+(?:video|player|streamer)))?\s+(?:in|into)|make(?:\s+(?:it|this|the\s+(?:video|player|streamer)))?)\s+)?(?:the\s+)?full[\s-]?screen(?:\s+mode)?(?:\s+please)?$/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeOrigin(locationObj) {
  if (!locationObj || typeof locationObj !== "object") return null;
  if (typeof locationObj.origin === "string" && locationObj.origin && locationObj.origin !== "null") {
    return locationObj.origin.trim().toLowerCase();
  }
  const protocol = typeof locationObj.protocol === "string" ? locationObj.protocol.trim().toLowerCase() : "";
  const host = typeof locationObj.host === "string"
    ? locationObj.host.trim().toLowerCase()
    : typeof locationObj.hostname === "string"
      ? locationObj.hostname.trim().toLowerCase()
      : "";
  if (!protocol || !host) return null;
  return `${protocol}//${host}`;
}

/**
 * Pure explicit owner-transcript matcher for Streamer fullscreen intent.
 * Rejects partial/empty text, negations, questions, URLs, and compound commands.
 */
export function matchExplicitFullscreenIntent(transcript) {
  if (typeof transcript !== "string") {
    return Object.freeze({ matched: false, action: null, reason: "missing_transcript" });
  }
  if (/[\x00-\x1f\x7f]/.test(transcript)) {
    return Object.freeze({ matched: false, action: null, reason: "invalid_transcript" });
  }
  const cleaned = transcript
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/g, "")
    .trim();
  if (!cleaned || cleaned.length > 160) {
    return Object.freeze({ matched: false, action: null, reason: "invalid_transcript" });
  }
  if (/(?:https?:\/\/|www\.)/i.test(cleaned)) {
    return Object.freeze({ matched: false, action: null, reason: "disallowed_content" });
  }
  if (NEGATION_RE.test(cleaned)) {
    return Object.freeze({ matched: false, action: null, reason: "negated_intent" });
  }
  if (QUESTION_RE.test(cleaned)) {
    return Object.freeze({ matched: false, action: null, reason: "question_not_command" });
  }
  if (COMPOUND_RE.test(cleaned)) {
    return Object.freeze({ matched: false, action: null, reason: "compound_request" });
  }
  if (EXIT_RE.test(cleaned)) {
    return Object.freeze({ matched: true, action: "exit_fullscreen", reason: "matched" });
  }
  if (ENTER_RE.test(cleaned)) {
    return Object.freeze({ matched: true, action: "request_fullscreen", reason: "matched" });
  }
  return Object.freeze({ matched: false, action: null, reason: "no_fullscreen_intent" });
}

/**
 * Synchronously verify that the current document is an authorized signed-in
 * Streamer origin with a verified media adapter (and optional fullscreen hook).
 */
export function verifySignedInStreamerAdapter({
  locationObj = globalThis.location,
  isSignedIn = () => false,
  getAdapter = () => globalThis.YTStreamerMediaAgent,
  getFullscreenControl = () => globalThis.YTStreamerTeslaMonFullscreen,
  requireFullscreenControl = false,
  allowedOrigins = DEFAULT_ALLOWED_STREAMER_ORIGINS,
  verifyAdapter = null,
} = {}) {
  let signedIn = false;
  try { signedIn = typeof isSignedIn === "function" ? isSignedIn() === true : isSignedIn === true; } catch { signedIn = false; }
  if (!signedIn) {
    return { ok: false, code: "signed_in_streamer_required" };
  }

  const origin = normalizeOrigin(locationObj);
  const allowedSet = new Set(
    (Array.isArray(allowedOrigins) ? allowedOrigins : [...(allowedOrigins || [])])
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim().toLowerCase()),
  );
  if (!origin || !allowedSet.has(origin)) {
    return { ok: false, code: "unauthorized_origin" };
  }

  let adapter;
  try { adapter = typeof getAdapter === "function" ? getAdapter() : null; } catch { adapter = null; }
  if (
    !adapter ||
    typeof adapter !== "object" ||
    typeof adapter.execute !== "function" ||
    typeof adapter.get_player_state !== "function"
  ) {
    return { ok: false, code: "adapter_unavailable" };
  }

  if (typeof verifyAdapter === "function") {
    let verified = false;
    try { verified = verifyAdapter(adapter) === true; } catch { verified = false; }
    if (!verified) return { ok: false, code: "adapter_not_verified" };
  }

  if (requireFullscreenControl) {
    let control;
    try { control = typeof getFullscreenControl === "function" ? getFullscreenControl() : null; } catch { control = null; }
    if (
      !control ||
      typeof control !== "object" ||
      typeof control.enter !== "function" ||
      typeof control.exit !== "function" ||
      typeof control.kind !== "function"
    ) {
      return { ok: false, code: "fullscreen_control_unavailable" };
    }
  }

  return { ok: true, adapter, origin };
}

/**
 * Pure interpreter for observed adapter fullscreen state.
 */
export function evaluateObservedFullscreenState(action, adapterResult, observedSnapshot) {
  const stateObj = isRecord(observedSnapshot)
    ? observedSnapshot
    : isRecord(adapterResult?.state)
      ? adapterResult.state
      : null;
  const rawMode = stateObj?.fullscreen_kind;
  const fullscreenMode = typeof rawMode === "string" && VALID_FULLSCREEN_MODES.has(rawMode)
    ? rawMode
    : "unknown";

  if (adapterResult?.status === "cancelled") {
    return Object.freeze({
      status: "cancelled",
      code: "fullscreen_cancelled",
      action,
      fullscreenMode,
      confirmed: false,
      needsUserGesture: false,
    });
  }
  if (adapterResult?.status === "needs_user_gesture") {
    return Object.freeze({
      status: "needs_user_gesture",
      code: "needs_user_gesture",
      action,
      fullscreenMode,
      confirmed: false,
      needsUserGesture: true,
    });
  }
  if (adapterResult?.status === "unsupported") {
    return Object.freeze({
      status: "unsupported",
      code: "fullscreen_unsupported",
      action,
      fullscreenMode,
      confirmed: false,
      needsUserGesture: false,
    });
  }
  if (!["completed", "accepted"].includes(adapterResult?.status)) {
    return Object.freeze({
      status: "failed",
      code: "fullscreen_failed",
      action,
      fullscreenMode,
      confirmed: false,
      needsUserGesture: false,
    });
  }

  const confirmed = action === "request_fullscreen"
    ? fullscreenMode === "native" || fullscreenMode === "in_page"
    : action === "exit_fullscreen"
      ? fullscreenMode === "none"
      : false;

  if (!confirmed) {
    return Object.freeze({
      status: "unconfirmed",
      code: "fullscreen_state_not_observed",
      action,
      fullscreenMode,
      confirmed: false,
      needsUserGesture: false,
    });
  }

  return Object.freeze({
    status: "observed",
    code: "observed",
    action,
    fullscreenMode,
    confirmed: true,
    needsUserGesture: false,
  });
}

function createFallbackLabel(action) {
  return action === "exit_fullscreen" ? "Tap to exit fullscreen" : "Tap for fullscreen";
}

/**
 * Create the browser-side Gemini Live fullscreen controller.
 * Privacy default-off (`enabled = false`, `isSignedIn = () => false`).
 */
export function createTeslaMonGeminiFullscreenController({
  enabled = false,
  locationObj = globalThis.location,
  allowedOrigins = DEFAULT_ALLOWED_STREAMER_ORIGINS,
  isSignedIn = () => false,
  isEntitled = () => true,
  getAdapter = () => globalThis.YTStreamerMediaAgent,
  getFullscreenControl = () => globalThis.YTStreamerTeslaMonFullscreen,
  requireFullscreenControl = false,
  verifyAdapter = null,
  getUserActivation = () => globalThis.navigator?.userActivation || null,
  requireUserActivationOnFallback = false,
  fallbackTtlMs = DEFAULT_FALLBACK_TTL_MS,
  maxSeenCallIds = 128,
  now = () => Date.now(),
  onFallbackChange = () => {},
  onStateChange = () => {},
} = {}) {
  const isEnabled = enabled === true;
  const ttlMs = Number.isSafeInteger(fallbackTtlMs) && fallbackTtlMs > 0 ? fallbackTtlMs : DEFAULT_FALLBACK_TTL_MS;

  let disposed = false;
  let sessionEpoch = 0;
  let turnEpoch = 0;
  let fallbackCounter = 0;
  let activeSession = null; // { sessionId, accessExpiresAt, epoch, seenCallIds }
  let activeTurn = null; // { turnId, epoch, finalized, authorizedAction, previewText, executedActions }
  let inFlight = null; // { controller, sessionEpoch, turnEpoch }
  let pendingFallback = null; // { token, sessionId, sessionEpoch, turnId, turnEpoch, action, label, expiresAt }

  function emitFallback() {
    try { onFallbackChange(getPendingFallback()); } catch {}
  }

  function emitState(event) {
    try { onStateChange(Object.freeze({ ...event })); } catch {}
  }

  function clearPendingFallback({ notify = true } = {}) {
    if (!pendingFallback) return;
    pendingFallback = null;
    if (notify) emitFallback();
  }

  function abortInFlight() {
    const current = inFlight;
    inFlight = null;
    if (current) {
      try { current.controller.abort(); } catch {}
    }
  }

  function cancelOnEntitlementLoss(code = "session_entitlement_lost") {
    sessionEpoch += 1;
    turnEpoch += 1;
    abortInFlight();
    activeSession = null;
    activeTurn = null;
    clearPendingFallback({ notify: true });
    emitState({ status: "cancelled", code });
  }

  function checkEntitlementSync() {
    if (disposed || !isEnabled || !activeSession) {
      return { ok: false, code: !isEnabled ? "fullscreen_disabled" : "session_entitlement_lost" };
    }
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow) || currentNow >= activeSession.accessExpiresAt) {
      cancelOnEntitlementLoss("session_entitlement_lost");
      return { ok: false, code: "session_entitlement_lost" };
    }
    let entitled = false;
    try { entitled = typeof isEntitled === "function" ? isEntitled() === true : Boolean(isEntitled); } catch { entitled = false; }
    if (!entitled) {
      cancelOnEntitlementLoss("session_entitlement_lost");
      return { ok: false, code: "session_entitlement_lost" };
    }
    return { ok: true };
  }

  function beginSession({ sessionId, accessExpiresAt } = {}) {
    if (disposed || !isEnabled) return false;
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) return false;
    const currentNow = Number(now());
    if (!Number.isSafeInteger(accessExpiresAt) || !Number.isFinite(currentNow) || accessExpiresAt <= currentNow) {
      return false;
    }
    let entitled = false;
    try { entitled = typeof isEntitled === "function" ? isEntitled() === true : Boolean(isEntitled); } catch { entitled = false; }
    if (!entitled) return false;

    sessionEpoch += 1;
    turnEpoch += 1;
    abortInFlight();
    clearPendingFallback({ notify: true });
    activeTurn = null;
    activeSession = {
      sessionId,
      accessExpiresAt,
      epoch: sessionEpoch,
      seenCallIds: new Set(),
    };
    return true;
  }

  function endSession(code = "session_ended") {
    if (!activeSession && !pendingFallback && !inFlight) return;
    cancelOnEntitlementLoss(code);
  }

  function beginTurn(turnId) {
    const gate = checkEntitlementSync();
    if (!gate.ok) return false;
    if (typeof turnId !== "string" || !ID_PATTERN.test(turnId)) return false;
    turnEpoch += 1;
    abortInFlight();
    clearPendingFallback({ notify: true });
    activeTurn = {
      turnId,
      epoch: turnEpoch,
      finalized: false,
      authorizedAction: null,
      previewText: "",
      executedActions: new Set(),
    };
    return true;
  }

  function recordOwnerTranscript({ turnId, text, finalized = false } = {}) {
    const gate = checkEntitlementSync();
    if (!gate.ok) return Object.freeze({ ok: false, code: gate.code });
    if (!activeTurn || activeTurn.turnId !== turnId) {
      return Object.freeze({ ok: false, code: "turn_mismatch" });
    }
    if (typeof text !== "string") {
      return Object.freeze({ ok: false, code: "invalid_transcript" });
    }
    if (finalized !== true) {
      // Unfinalized partial transcripts NEVER authorize execution.
      activeTurn.previewText = text.slice(0, 160);
      return Object.freeze({ ok: true, finalized: false, authorizedAction: null });
    }
    const match = matchExplicitFullscreenIntent(text);
    activeTurn.finalized = true;
    activeTurn.authorizedAction = match.matched ? match.action : null;
    if (!match.matched) {
      clearPendingFallback({ notify: true });
    }
    return Object.freeze({
      ok: true,
      finalized: true,
      authorizedAction: activeTurn.authorizedAction,
      reason: match.reason,
    });
  }

  function getPendingFallback() {
    if (!pendingFallback) return null;
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow) || currentNow >= pendingFallback.expiresAt) {
      pendingFallback = null;
      return null;
    }
    return Object.freeze({
      token: pendingFallback.token,
      action: pendingFallback.action,
      label: pendingFallback.label,
      turnId: pendingFallback.turnId,
      expiresAt: pendingFallback.expiresAt,
    });
  }

  function dismissFallback() {
    clearPendingFallback({ notify: true });
  }

  function readObservedSnapshot(adapter) {
    try {
      const snap = adapter.get_player_state();
      return isRecord(snap) ? snap : null;
    } catch {
      return null;
    }
  }

  /**
   * Synchronous adapter dispatch wrapper: runs `adapter.execute(action, {}, { signal })`
   * immediately BEFORE returning a promise, preserving browser transient user activation.
   */
  function dispatchAdapterSync(adapter, action, { allowFallbackArm, sessionSnap, turnSnap }) {
    const controller = new AbortController();
    const op = {
      controller,
      sessionEpoch: sessionSnap.epoch,
      turnEpoch: turnSnap.epoch,
    };
    inFlight = op;

    let executePromise;
    try {
      // Synchronously invoke adapter.execute so browser user activation is preserved!
      executePromise = Promise.resolve(adapter.execute(action, {}, { signal: controller.signal }));
    } catch (error) {
      if (inFlight === op) inFlight = null;
      const isGestureError = ["NotAllowedError", "SecurityError"].includes(error?.name);
      executePromise = Promise.resolve(
        isGestureError ? { status: "needs_user_gesture" } : { status: "failed" },
      );
    }

    return executePromise
      .then((adapterResult) => {
        if (inFlight === op) inFlight = null;
        // Re-verify session entitlement and turn currency after async settle.
        if (
          disposed ||
          controller.signal.aborted ||
          !activeSession ||
          activeSession.epoch !== op.sessionEpoch ||
          !activeTurn ||
          activeTurn.epoch !== op.turnEpoch
        ) {
          return Object.freeze({
            status: "cancelled",
            code: "session_entitlement_lost",
            action,
            fullscreenMode: "unknown",
            confirmed: false,
            needsUserGesture: false,
          });
        }
        const postGate = checkEntitlementSync();
        if (!postGate.ok) {
          return Object.freeze({
            status: "cancelled",
            code: "session_entitlement_lost",
            action,
            fullscreenMode: "unknown",
            confirmed: false,
            needsUserGesture: false,
          });
        }

        const observedSnap = readObservedSnapshot(adapter);
        const evaluated = evaluateObservedFullscreenState(action, adapterResult, observedSnap);

        if (evaluated.status === "needs_user_gesture" && allowFallbackArm) {
          const currentNow = Number(now());
          const token = `fs-${op.sessionEpoch}-${op.turnEpoch}-${++fallbackCounter}`;
          pendingFallback = {
            token,
            sessionId: sessionSnap.sessionId,
            sessionEpoch: op.sessionEpoch,
            turnId: turnSnap.turnId,
            turnEpoch: op.turnEpoch,
            action,
            label: createFallbackLabel(action),
            expiresAt: Math.min(currentNow + ttlMs, sessionSnap.accessExpiresAt),
          };
          emitFallback();
          const resultWithFallback = Object.freeze({
            ...evaluated,
            fallback: getPendingFallback(),
          });
          emitState(resultWithFallback);
          return resultWithFallback;
        }

        emitState(evaluated);
        return evaluated;
      })
      .catch(() => {
        if (inFlight === op) inFlight = null;
        if (controller.signal.aborted || !activeSession || activeSession.epoch !== op.sessionEpoch) {
          return Object.freeze({
            status: "cancelled",
            code: "session_entitlement_lost",
            action,
            fullscreenMode: "unknown",
            confirmed: false,
            needsUserGesture: false,
          });
        }
        const failed = Object.freeze({
          status: "failed",
          code: "fullscreen_failed",
          action,
          fullscreenMode: "unknown",
          confirmed: false,
          needsUserGesture: false,
        });
        emitState(failed);
        return failed;
      });
  }

  /**
   * Handle a model/tool fullscreen proposal.
   * NEVER executes on model/tool result alone; requires matching finalized
   * owner transcript in the same turn, active signed-in Streamer entitlement,
   * verified adapter, and strict dedupe.
   */
  function handleModelFullscreenTool({ sessionId, turnId, callId, action, args = {} } = {}) {
    if (!isEnabled) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "fullscreen_disabled", confirmed: false }));
    }
    const gate = checkEntitlementSync();
    if (!gate.ok) {
      return Promise.resolve(Object.freeze({ status: "cancelled", code: gate.code, confirmed: false }));
    }
    if (sessionId !== activeSession.sessionId) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "session_mismatch", confirmed: false }));
    }
    if (typeof action !== "string" || !ALLOWED_ACTIONS.has(action)) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "disallowed_action", confirmed: false }));
    }
    if (!isPlainObject(args) || Object.keys(args).length !== 0) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "invalid_arguments", confirmed: false }));
    }
    if (typeof callId !== "string" || !ID_PATTERN.test(callId)) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "invalid_call_id", confirmed: false }));
    }
    if (!activeTurn || activeTurn.turnId !== turnId) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "turn_mismatch", confirmed: false }));
    }
    if (activeTurn.finalized !== true) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "transcript_not_finalized", confirmed: false }));
    }
    if (activeTurn.authorizedAction !== action) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "missing_owner_transcript_intent", confirmed: false }));
    }
    if (activeSession.seenCallIds.has(callId)) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "duplicate_call_id", confirmed: false }));
    }
    if (activeTurn.executedActions.has(action)) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "duplicate_turn_action", confirmed: false }));
    }
    if (inFlight) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "fullscreen_busy", confirmed: false }));
    }

    const verified = verifySignedInStreamerAdapter({
      locationObj,
      isSignedIn,
      getAdapter,
      getFullscreenControl,
      requireFullscreenControl,
      allowedOrigins,
      verifyAdapter,
    });
    if (!verified.ok) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: verified.code, confirmed: false }));
    }

    // Record dedupe markers synchronously before dispatch.
    activeSession.seenCallIds.add(callId);
    if (activeSession.seenCallIds.size > maxSeenCallIds) {
      const oldest = activeSession.seenCallIds.values().next().value;
      activeSession.seenCallIds.delete(oldest);
    }
    activeTurn.executedActions.add(action);

    return dispatchAdapterSync(verified.adapter, action, {
      allowFallbackArm: true,
      sessionSnap: activeSession,
      turnSnap: activeTurn,
    });
  }

  /**
   * Execute a pending one-tap `needs_user_gesture` fallback directly inside a
   * browser tap/click handler. Preserves transient user activation by performing
   * all validation synchronously before invoking `adapter.execute`.
   */
  function triggerFallback(token, { userActivation = null } = {}) {
    if (!isEnabled) {
      clearPendingFallback({ notify: true });
      return Promise.resolve(Object.freeze({ status: "rejected", code: "fullscreen_disabled", confirmed: false }));
    }
    const gate = checkEntitlementSync();
    if (!gate.ok) {
      return Promise.resolve(Object.freeze({ status: "cancelled", code: gate.code, confirmed: false }));
    }
    const pending = pendingFallback;
    if (!pending || typeof token !== "string" || pending.token !== token) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "invalid_fallback_token", confirmed: false }));
    }
    const currentNow = Number(now());
    if (!Number.isFinite(currentNow) || currentNow >= pending.expiresAt) {
      clearPendingFallback({ notify: true });
      return Promise.resolve(Object.freeze({ status: "rejected", code: "fallback_expired", confirmed: false }));
    }
    if (
      !activeSession ||
      pending.sessionEpoch !== activeSession.epoch ||
      pending.sessionId !== activeSession.sessionId ||
      !activeTurn ||
      pending.turnEpoch !== activeTurn.epoch ||
      pending.turnId !== activeTurn.turnId
    ) {
      clearPendingFallback({ notify: true });
      return Promise.resolve(Object.freeze({ status: "cancelled", code: "session_entitlement_lost", confirmed: false }));
    }
    if (inFlight) {
      return Promise.resolve(Object.freeze({ status: "rejected", code: "fullscreen_busy", confirmed: false }));
    }

    const activation = userActivation !== null ? userActivation : getUserActivation?.();
    if (requireUserActivationOnFallback || activation != null) {
      if (activation?.isActive !== true) {
        return Promise.resolve(Object.freeze({
          status: "needs_user_gesture",
          code: "user_activation_required",
          action: pending.action,
          confirmed: false,
          needsUserGesture: true,
        }));
      }
    }

    const verified = verifySignedInStreamerAdapter({
      locationObj,
      isSignedIn,
      getAdapter,
      getFullscreenControl,
      requireFullscreenControl,
      allowedOrigins,
      verifyAdapter,
    });
    if (!verified.ok) {
      clearPendingFallback({ notify: true });
      return Promise.resolve(Object.freeze({ status: "rejected", code: verified.code, confirmed: false }));
    }

    // Consume single-use fallback synchronously and dispatch adapter.execute
    // BEFORE notifying UI listeners so transient user activation is preserved.
    const action = pending.action;
    pendingFallback = null;

    const resultPromise = dispatchAdapterSync(verified.adapter, action, {
      allowFallbackArm: false,
      sessionSnap: activeSession,
      turnSnap: activeTurn,
    });
    emitFallback();
    return resultPromise;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelOnEntitlementLoss("disposed");
  }

  return Object.freeze({
    get enabled() {
      return isEnabled;
    },
    beginSession,
    endSession,
    revokeEntitlement: (code = "session_entitlement_lost") => cancelOnEntitlementLoss(code),
    beginTurn,
    recordOwnerTranscript,
    handleModelFullscreenTool,
    getPendingFallback,
    triggerFallback,
    dismissFallback,
    dispose,
  });
}
