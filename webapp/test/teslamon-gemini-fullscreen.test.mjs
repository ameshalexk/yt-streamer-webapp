import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {
  DEFAULT_ALLOWED_STREAMER_ORIGINS,
  GEMINI_FULLSCREEN_ACTIONS,
  createTeslaMonGeminiFullscreenController,
  evaluateObservedFullscreenState,
  matchExplicitFullscreenIntent,
  verifySignedInStreamerAdapter,
} from "../public/teslamon-gemini-fullscreen.js";

const BASE_NOW = Date.UTC(2026, 11, 7, 15, 30, 0);
const STREAMER_LOCATION = Object.freeze({
  origin: "https://stream.ameshalex.com",
  protocol: "https:",
  host: "stream.ameshalex.com",
  hostname: "stream.ameshalex.com",
});

const ADAPTER_SOURCE = fs.readFileSync(
  new URL("../public/ai-media-agent-adapter.js", import.meta.url),
  "utf8",
);

function mountRealAdapter({ hostname = "stream.ameshalex.com", control = true, enterBehavior = null } = {}) {
  let mode = "none";
  const calls = [];
  const screen = { classList: { contains: (name) => name === "playing" } };
  const context = {
    location: { origin: `https://${hostname}`, protocol: "https:", host: hostname, hostname, search: "" },
    URLSearchParams,
    performance: { now: () => 0 },
    document: { querySelector: (sel) => (sel === "#screen" ? screen : null) },
    activeCompat: null,
    replayFn: null,
    state: {},
    streamAttempt: 0,
    playbackPaused: false,
    getStreamCurrentTime: () => 0,
    streamSeek: { duration: 0 },
  };
  if (control) {
    context.YTStreamerTeslaMonFullscreen = {
      kind: () => mode,
      enter: () => {
        calls.push("enter");
        if (enterBehavior) return enterBehavior(() => { mode = "native"; });
        mode = "in_page";
        return Promise.resolve();
      },
      exit: () => {
        calls.push("exit");
        mode = "none";
        return Promise.resolve();
      },
    };
  }
  vm.createContext(context);
  vm.runInContext(ADAPTER_SOURCE, context, { filename: "ai-media-agent-adapter.js" });
  return {
    context,
    calls,
    get mode() { return mode; },
    set mode(next) { mode = next; },
  };
}

test("matchExplicitFullscreenIntent matches explicit enter/exit phrases and rejects negations, questions, and compound commands", () => {
  assert.deepEqual(GEMINI_FULLSCREEN_ACTIONS, ["request_fullscreen", "exit_fullscreen"]);
  assert.deepEqual(DEFAULT_ALLOWED_STREAMER_ORIGINS, ["https://stream.ameshalex.com"]);

  for (const enterText of [
    "fullscreen",
    "Go full screen.",
    "please enter fullscreen mode!",
    "can you make it fullscreen",
    "put the video in full-screen",
    "switch to fullscreen please",
  ]) {
    const match = matchExplicitFullscreenIntent(enterText);
    assert.equal(match.matched, true, enterText);
    assert.equal(match.action, "request_fullscreen", enterText);
  }

  for (const exitText of [
    "exit fullscreen",
    "Leave full screen mode.",
    "please close the fullscreen",
    "get out of fullscreen",
    "turn off fullscreen",
    "unfullscreen",
  ]) {
    const match = matchExplicitFullscreenIntent(exitText);
    assert.equal(match.matched, true, exitText);
    assert.equal(match.action, "exit_fullscreen", exitText);
  }

  for (const rejected of [
    "",
    "don't go fullscreen",
    "do not exit fullscreen",
    "not fullscreen",
    "cancel fullscreen",
    "is it in fullscreen?",
    "are we fullscreen",
    "what is fullscreen mode",
    "go fullscreen and play MKBHD",
    "fullscreen, then turn on kitchen light",
    "play latest MKBHD",
    "pause the video",
    "https://stream.ameshalex.com fullscreen",
    "go fullscreen\x00",
  ]) {
    const match = matchExplicitFullscreenIntent(rejected);
    assert.equal(match.matched, false, `must reject: ${rejected}`);
    assert.equal(match.action, null);
  }
});

test("privacy default-off and signed-in Streamer + verified adapter gating", async () => {
  const real = mountRealAdapter();

  // Default disabled controller refuses everything.
  const defaultCtrl = createTeslaMonGeminiFullscreenController();
  assert.equal(defaultCtrl.enabled, false);
  assert.equal(defaultCtrl.beginSession({ sessionId: "sess-12345678", accessExpiresAt: BASE_NOW + 60_000 }), false);
  const disabledRes = await defaultCtrl.handleModelFullscreenTool({
    sessionId: "sess-12345678",
    turnId: "t-1",
    callId: "c-1",
    action: "request_fullscreen",
  });
  assert.equal(disabledRes.code, "fullscreen_disabled");
  assert.deepEqual(real.calls, []);

  // Unsigned-in, wrong origin, missing adapter, unverified adapter all fail closed.
  assert.equal(
    verifySignedInStreamerAdapter({
      locationObj: STREAMER_LOCATION,
      isSignedIn: () => false,
      getAdapter: () => real.context.YTStreamerMediaAgent,
    }).code,
    "signed_in_streamer_required",
  );
  assert.equal(
    verifySignedInStreamerAdapter({
      locationObj: { origin: "https://evil.example" },
      isSignedIn: () => true,
      getAdapter: () => real.context.YTStreamerMediaAgent,
    }).code,
    "unauthorized_origin",
  );
  assert.equal(
    verifySignedInStreamerAdapter({
      locationObj: STREAMER_LOCATION,
      isSignedIn: () => true,
      getAdapter: () => null,
    }).code,
    "adapter_unavailable",
  );
  assert.equal(
    verifySignedInStreamerAdapter({
      locationObj: STREAMER_LOCATION,
      isSignedIn: () => true,
      getAdapter: () => real.context.YTStreamerMediaAgent,
      verifyAdapter: () => false,
    }).code,
    "adapter_not_verified",
  );
  assert.equal(
    verifySignedInStreamerAdapter({
      locationObj: STREAMER_LOCATION,
      isSignedIn: () => true,
      getAdapter: () => real.context.YTStreamerMediaAgent,
      getFullscreenControl: () => null,
      requireFullscreenControl: true,
    }).code,
    "fullscreen_control_unavailable",
  );
});

test("model/tool result alone NEVER executes; requires matching finalized owner transcript in same turn and rejects general playback/device actions", async () => {
  const real = mountRealAdapter();
  const ctrl = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    getAdapter: () => real.context.YTStreamerMediaAgent,
    getFullscreenControl: () => real.context.YTStreamerTeslaMonFullscreen,
    requireFullscreenControl: true,
    now: () => BASE_NOW,
  });

  assert.equal(ctrl.beginSession({ sessionId: "sess-owner-01", accessExpiresAt: BASE_NOW + 60_000 }), true);
  assert.equal(ctrl.beginTurn("turn-1"), true);

  // 1. Model proposes request_fullscreen with NO transcript -> rejected.
  const noTranscript = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-owner-01",
    turnId: "turn-1",
    callId: "c-no-tx",
    action: "request_fullscreen",
  });
  assert.equal(noTranscript.code, "transcript_not_finalized");

  // 2. Partial (unfinalized) owner transcript -> STILL rejected!
  const partialRec = ctrl.recordOwnerTranscript({
    turnId: "turn-1",
    text: "go fullscreen",
    finalized: false,
  });
  assert.equal(partialRec.finalized, false);
  assert.equal(partialRec.authorizedAction, null);
  const partialAttempt = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-owner-01",
    turnId: "turn-1",
    callId: "c-partial",
    action: "request_fullscreen",
  });
  assert.equal(partialAttempt.code, "transcript_not_finalized");

  // 3. Finalized transcript asks to EXIT, model tries to ENTER -> rejected!
  ctrl.recordOwnerTranscript({ turnId: "turn-1", text: "exit fullscreen", finalized: true });
  const wrongDir = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-owner-01",
    turnId: "turn-1",
    callId: "c-mismatch",
    action: "request_fullscreen",
  });
  assert.equal(wrongDir.code, "missing_owner_transcript_intent");

  // 4. General playback/device actions and non-empty args -> rejected!
  for (const forbiddenAction of ["play_media", "search_media", "pause", "resume", "stop", "pause_for_voice", "control_light", "tesla_pull_over"]) {
    const res = await ctrl.handleModelFullscreenTool({
      sessionId: "sess-owner-01",
      turnId: "turn-1",
      callId: `c-${forbiddenAction}`,
      action: forbiddenAction,
    });
    assert.equal(res.code, "disallowed_action", forbiddenAction);
  }
  const extraArgs = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-owner-01",
    turnId: "turn-1",
    callId: "c-extra",
    action: "exit_fullscreen",
    args: { force: true },
  });
  assert.equal(extraArgs.code, "invalid_arguments");
  assert.deepEqual(real.calls, []);
});

test("executes request_fullscreen and exit_fullscreen through real YTStreamerMediaAgent with observed state and dedupe", async () => {
  const real = mountRealAdapter();
  const ctrl = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    getAdapter: () => real.context.YTStreamerMediaAgent,
    getFullscreenControl: () => real.context.YTStreamerTeslaMonFullscreen,
    requireFullscreenControl: true,
    now: () => BASE_NOW,
  });

  ctrl.beginSession({ sessionId: "sess-real-01", accessExpiresAt: BASE_NOW + 60_000 });
  ctrl.beginTurn("turn-enter");
  ctrl.recordOwnerTranscript({ turnId: "turn-enter", text: "Go fullscreen", finalized: true });

  // Synchronously triggers adapter enter before promise resolves (preserves user activation).
  const enterPromise = ctrl.handleModelFullscreenTool({
    sessionId: "sess-real-01",
    turnId: "turn-enter",
    callId: "call-enter-1",
    action: "request_fullscreen",
  });
  assert.deepEqual(real.calls, ["enter"], "must invoke adapter synchronously before any await");
  const enterResult = await enterPromise;
  assert.equal(enterResult.status, "observed");
  assert.equal(enterResult.confirmed, true);
  assert.equal(enterResult.fullscreenMode, "in_page");

  // Dedupe: replay same callId OR new callId for same turn/action is rejected.
  const dupCall = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-real-01",
    turnId: "turn-enter",
    callId: "call-enter-1",
    action: "request_fullscreen",
  });
  assert.equal(dupCall.code, "duplicate_call_id");

  const dupTurnAction = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-real-01",
    turnId: "turn-enter",
    callId: "call-enter-2",
    action: "request_fullscreen",
  });
  assert.equal(dupTurnAction.code, "duplicate_turn_action");

  // Next turn exits fullscreen and verifies observed "none".
  ctrl.beginTurn("turn-exit");
  ctrl.recordOwnerTranscript({ turnId: "turn-exit", text: "Exit fullscreen please", finalized: true });
  const exitResult = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-real-01",
    turnId: "turn-exit",
    callId: "call-exit-1",
    action: "exit_fullscreen",
  });
  assert.equal(exitResult.status, "observed");
  assert.equal(exitResult.fullscreenMode, "none");
  assert.deepEqual(real.calls, ["enter", "exit"]);
});

test("one-tap needs_user_gesture fallback preserves browser user activation, enforces activation, and is single-use", async () => {
  let allowEnter = false;
  const order = [];
  const real = mountRealAdapter({
    enterBehavior: (setNative) => {
      order.push("adapter_enter");
      if (!allowEnter) {
        throw Object.assign(new Error("gesture required"), { name: "NotAllowedError" });
      }
      setNative();
      return Promise.resolve();
    },
  });

  const fallbackEvents = [];
  let currentNow = BASE_NOW;
  const ctrl = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    getAdapter: () => real.context.YTStreamerMediaAgent,
    requireUserActivationOnFallback: true,
    fallbackTtlMs: 10_000,
    now: () => currentNow,
    onFallbackChange: (fb) => {
      order.push(fb ? "fallback_armed" : "fallback_cleared");
      fallbackEvents.push(fb);
    },
  });

  ctrl.beginSession({ sessionId: "sess-gesture-1", accessExpiresAt: BASE_NOW + 60_000 });
  ctrl.beginTurn("turn-1");
  ctrl.recordOwnerTranscript({ turnId: "turn-1", text: "fullscreen", finalized: true });

  const initial = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-gesture-1",
    turnId: "turn-1",
    callId: "c-gesture-1",
    action: "request_fullscreen",
  });
  assert.equal(initial.status, "needs_user_gesture");
  assert.equal(initial.confirmed, false);
  assert.equal(initial.needsUserGesture, true);
  assert.ok(initial.fallback?.token);
  assert.equal(initial.fallback.label, "Tap for fullscreen");

  const token = initial.fallback.token;

  // Triggering fallback without active browser userActivation does not consume token.
  const noGesture = await ctrl.triggerFallback(token, { userActivation: { isActive: false } });
  assert.equal(noGesture.status, "needs_user_gesture");
  assert.equal(noGesture.code, "user_activation_required");
  assert.equal(ctrl.getPendingFallback()?.token, token);

  // Real tap with active userActivation invokes adapter.execute synchronously BEFORE fallback_cleared UI callback!
  allowEnter = true;
  order.length = 0;
  const tapPromise = ctrl.triggerFallback(token, { userActivation: { isActive: true } });
  assert.deepEqual(
    order,
    ["adapter_enter", "fallback_cleared"],
    "adapter.execute must fire synchronously before any await or UI listener to preserve user activation",
  );
  const tapResult = await tapPromise;
  assert.equal(tapResult.status, "observed");
  assert.equal(tapResult.fullscreenMode, "native");
  assert.equal(ctrl.getPendingFallback(), null);

  // Single-use: second trigger with same token rejected.
  const replay = await ctrl.triggerFallback(token, { userActivation: { isActive: true } });
  assert.equal(replay.code, "invalid_fallback_token");
});

test("never claims false success if adapter returns completed without observed fullscreen change, and reports unsupported", async () => {
  const falseSuccess = evaluateObservedFullscreenState(
    "request_fullscreen",
    { status: "completed", state: { fullscreen_kind: "none" } },
    { fullscreen_kind: "none" },
  );
  assert.equal(falseSuccess.status, "unconfirmed");
  assert.equal(falseSuccess.code, "fullscreen_state_not_observed");
  assert.equal(falseSuccess.confirmed, false);

  const noHook = mountRealAdapter({ control: false });
  const ctrl = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    getAdapter: () => noHook.context.YTStreamerMediaAgent,
    now: () => BASE_NOW,
  });
  ctrl.beginSession({ sessionId: "sess-nohook-1", accessExpiresAt: BASE_NOW + 60_000 });
  ctrl.beginTurn("turn-1");
  ctrl.recordOwnerTranscript({ turnId: "turn-1", text: "go fullscreen", finalized: true });
  const res = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-nohook-1",
    turnId: "turn-1",
    callId: "c-nohook",
    action: "request_fullscreen",
  });
  assert.equal(res.status, "unsupported");
  assert.equal(res.confirmed, false);
});

test("cancellation on session entitlement loss aborts in-flight execution and clears pending fallback", async () => {
  let releaseAdapter;
  let capturedSignal;
  let entitled = true;
  const fallbackEvents = [];

  const mockAdapter = {
    get_player_state: () => ({ fullscreen_kind: "in_page" }),
    execute: (_action, _args, { signal }) => {
      capturedSignal = signal;
      return new Promise((resolve) => {
        releaseAdapter = () => resolve({ status: "completed", state: { fullscreen_kind: "in_page" } });
      });
    },
  };

  const ctrl = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    isEntitled: () => entitled,
    getAdapter: () => mockAdapter,
    now: () => BASE_NOW,
    onFallbackChange: (fb) => fallbackEvents.push(fb),
  });

  ctrl.beginSession({ sessionId: "sess-cancel-1", accessExpiresAt: BASE_NOW + 60_000 });
  ctrl.beginTurn("turn-1");
  ctrl.recordOwnerTranscript({ turnId: "turn-1", text: "enter fullscreen", finalized: true });

  const pending = ctrl.handleModelFullscreenTool({
    sessionId: "sess-cancel-1",
    turnId: "turn-1",
    callId: "c-cancel-1",
    action: "request_fullscreen",
  });
  assert.equal(capturedSignal.aborted, false);

  // Entitlement revoked mid-flight -> aborts signal immediately and cancels result.
  entitled = false;
  ctrl.revokeEntitlement();
  assert.equal(capturedSignal.aborted, true);

  releaseAdapter();
  const res = await pending;
  assert.equal(res.status, "cancelled");
  assert.equal(res.code, "session_entitlement_lost");
  assert.equal(res.confirmed, false);

  // Also test clearing pending fallback on entitlement loss / expiry.
  entitled = true;
  let currentNow = BASE_NOW;
  const fallbackAdapter = {
    get_player_state: () => ({ fullscreen_kind: "none" }),
    execute: () => Promise.resolve({ status: "needs_user_gesture" }),
  };
  const ctrl2 = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    isEntitled: () => entitled,
    getAdapter: () => fallbackAdapter,
    now: () => currentNow,
    onFallbackChange: (fb) => fallbackEvents.push(fb),
  });
  ctrl2.beginSession({ sessionId: "sess-cancel-2", accessExpiresAt: BASE_NOW + 5_000 });
  ctrl2.beginTurn("turn-2");
  ctrl2.recordOwnerTranscript({ turnId: "turn-2", text: "go fullscreen", finalized: true });
  const armed = await ctrl2.handleModelFullscreenTool({
    sessionId: "sess-cancel-2",
    turnId: "turn-2",
    callId: "c-arm-1",
    action: "request_fullscreen",
  });
  assert.ok(armed.fallback?.token);

  // Expire session and try to trigger fallback -> cancelled & cleared.
  currentNow = BASE_NOW + 6_000;
  const expiredTap = await ctrl2.triggerFallback(armed.fallback.token);
  assert.equal(expiredTap.status, "cancelled");
  assert.equal(expiredTap.code, "session_entitlement_lost");
  assert.equal(ctrl2.getPendingFallback(), null);
  assert.equal(fallbackEvents.at(-1), null);
});

test("turn superseding, fallback TTL expiration, cross-turn replay rejection, and dismiss/dispose", async () => {
  let currentNow = BASE_NOW;
  const fallbackAdapter = {
    get_player_state: () => ({ fullscreen_kind: "none" }),
    execute: () => Promise.resolve({ status: "needs_user_gesture" }),
  };

  const ctrl = createTeslaMonGeminiFullscreenController({
    enabled: true,
    locationObj: STREAMER_LOCATION,
    isSignedIn: () => true,
    getAdapter: () => fallbackAdapter,
    fallbackTtlMs: 5_000,
    now: () => currentNow,
  });

  ctrl.beginSession({ sessionId: "sess-turns-01", accessExpiresAt: BASE_NOW + 60_000 });
  ctrl.beginTurn("turn-1");
  ctrl.recordOwnerTranscript({ turnId: "turn-1", text: "go fullscreen", finalized: true });

  const armed1 = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-turns-01",
    turnId: "turn-1",
    callId: "c-t1",
    action: "request_fullscreen",
  });
  assert.ok(armed1.fallback?.token);

  // Starting turn-2 clears turn-1's fallback and rejects cross-turn authorization!
  ctrl.beginTurn("turn-2");
  assert.equal(ctrl.getPendingFallback(), null);
  const staleTap = await ctrl.triggerFallback(armed1.fallback.token);
  assert.equal(staleTap.code, "invalid_fallback_token");

  const crossTurnReplay = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-turns-01",
    turnId: "turn-2",
    callId: "c-t2-no-tx",
    action: "request_fullscreen",
  });
  assert.equal(crossTurnReplay.code, "transcript_not_finalized");

  // Arm fallback in turn-2, then expire TTL while session is still valid.
  ctrl.recordOwnerTranscript({ turnId: "turn-2", text: "enter fullscreen", finalized: true });
  const armed2 = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-turns-01",
    turnId: "turn-2",
    callId: "c-t2",
    action: "request_fullscreen",
  });
  assert.ok(armed2.fallback?.token);

  currentNow += 5_500;
  const ttlExpired = await ctrl.triggerFallback(armed2.fallback.token);
  assert.equal(ttlExpired.code, "fallback_expired");
  assert.equal(ctrl.getPendingFallback(), null);

  // Dismiss and dispose cleanly.
  ctrl.beginTurn("turn-3");
  ctrl.recordOwnerTranscript({ turnId: "turn-3", text: "fullscreen", finalized: true });
  const armed3 = await ctrl.handleModelFullscreenTool({
    sessionId: "sess-turns-01",
    turnId: "turn-3",
    callId: "c-t3",
    action: "request_fullscreen",
  });
  assert.ok(armed3.fallback?.token);
  ctrl.dismissFallback();
  assert.equal(ctrl.getPendingFallback(), null);

  ctrl.dispose();
  assert.equal(ctrl.beginSession({ sessionId: "sess-after-dispose", accessExpiresAt: BASE_NOW + 60_000 }), false);
});
