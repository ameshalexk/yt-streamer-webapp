import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";

const clientSource = await fs.readFile(new URL("../public/apne-watch-progress.js", import.meta.url), "utf8");

function makeEventTarget(extra = {}) {
  const listeners = new Map();
  return Object.assign(extra, {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type) {
      for (const fn of listeners.get(type) || []) fn();
    },
  });
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function createApneFixture({ fetchImpl, initialTime = 12, duration = 1200 } = {}) {
  let now = 1_000_000;
  const video = makeEventTarget({
    dataset: { progressShow: "anupamaa", progressDate: "2026-12-07" },
    currentTime: initialTime,
    duration,
    paused: false,
    seeking: false,
    hidden: false,
    readyState: 4,
    seekable: { length: 1, start: () => 0, end: () => duration },
    play: async () => {},
  });
  const panel = {
    textContent: "",
    children: [],
    replaceChildren() { this.children = []; },
    append(...nodes) { this.children.push(...nodes); },
  };
  const doc = makeEventTarget({
    hidden: false,
    querySelector(selector) {
      if (selector.startsWith("video[")) return video;
      if (selector === "#apneWatchProgress") return panel;
      if (selector === "#apneEmbedStage") return { hidden: true };
      return null;
    },
    createElement(tag) {
      return makeEventTarget({ tagName: tag.toUpperCase(), style: {}, textContent: "" });
    },
  });
  const win = makeEventTarget();
  const requests = [];
  const context = vm.createContext({
    document: doc,
    window: win,
    location: { search: "" },
    URLSearchParams,
    encodeURIComponent,
    Math,
    Number,
    Promise,
    Error,
    Date: { now: () => now },
    fetch: async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      const req = { url, method: init.method || "GET", body, keepalive: Boolean(init.keepalive) };
      requests.push(req);
      return fetchImpl(req);
    },
  });
  vm.runInContext(clientSource, context);
  return {
    video,
    panel,
    document: doc,
    window: win,
    requests,
    advanceTime(ms) { now += ms; },
  };
}

function jsonResponse(status, body = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test("APNE progress clears stale session on HTTP 409, drops queued writes, and only re-begins on play", async () => {
  let sessionCount = 0;
  let releaseFirstPatch;
  const firstPatchGate = new Promise((resolve) => { releaseFirstPatch = resolve; });
  let patchCount = 0;

  const fx = createApneFixture({
    fetchImpl: async (req) => {
      if (req.method === "GET") return jsonResponse(200, { progress: null });
      if (req.method === "POST") {
        sessionCount += 1;
        return jsonResponse(201, { sessionId: `00000000-0000-0000-0000-00000000000${sessionCount}` });
      }
      if (req.method === "PATCH") {
        patchCount += 1;
        if (patchCount === 1) {
          await firstPatchGate;
          return jsonResponse(409, { error: "Stale playback session or sequence" });
        }
        return jsonResponse(200, { progress: { positionSeconds: req.body.positionSeconds } });
      }
      throw new Error(`unexpected ${req.method}`);
    },
  });

  await flush();
  fx.video.dispatch("play");
  await flush();

  // Trigger two ordinary saves while the first is in flight.
  fx.video.currentTime = 30;
  fx.video.dispatch("seeked");
  fx.video.currentTime = 45;
  fx.video.dispatch("pause");
  await flush();
  assert.equal(patchCount, 1, "second save waits behind the in-flight first save");

  // First PATCH returns 409 -> invalidates session and skips queued second save.
  releaseFirstPatch();
  await flush();
  await flush();
  assert.equal(patchCount, 1, "queued save for invalidated session must be skipped");

  // Periodic timeupdate / pause / visibilitychange must stop spamming PATCH.
  fx.video.currentTime = 60;
  fx.advanceTime(15_000);
  fx.video.dispatch("timeupdate");
  fx.video.dispatch("pause");
  fx.document.hidden = true;
  fx.document.dispatch("visibilitychange");
  await flush();
  assert.equal(patchCount, 1, "superseded tab must not keep sending PATCH after 409");

  // Actively resuming playback opens a new session starting back at sequence 0.
  fx.video.dispatch("play");
  await flush();
  assert.equal(sessionCount, 2);
  fx.video.currentTime = 65;
  fx.video.dispatch("pause");
  await flush();
  const patches = fx.requests.filter((r) => r.method === "PATCH");
  assert.equal(patches.length, 2);
  assert.equal(patches[1].body.sessionId, "00000000-0000-0000-0000-000000000002");
  assert.equal(patches[1].body.sequence, 0);
});

test("APNE progress deduplicates back-to-back visibilitychange and pagehide keepalive saves", async () => {
  const fx = createApneFixture({
    fetchImpl: async (req) => {
      if (req.method === "GET") return jsonResponse(200, { progress: null });
      if (req.method === "POST") return jsonResponse(201, { sessionId: "11111111-1111-1111-1111-111111111111" });
      if (req.method === "PATCH") return jsonResponse(200, { progress: { positionSeconds: req.body.positionSeconds } });
      throw new Error(`unexpected ${req.method}`);
    },
  });

  await flush();
  fx.video.dispatch("play");
  await flush();

  fx.video.currentTime = 120;
  fx.document.hidden = true;
  fx.document.dispatch("visibilitychange");
  fx.window.dispatch("pagehide");
  await flush();

  let patches = fx.requests.filter((r) => r.method === "PATCH");
  assert.equal(patches.length, 1, "back-to-back visibilitychange + pagehide at same position sends once");
  assert.equal(patches[0].keepalive, true);
  assert.equal(patches[0].body.positionSeconds, 120);

  // When position meaningfully advances later, a new keepalive save is allowed.
  fx.video.currentTime = 135;
  fx.window.dispatch("pagehide");
  await flush();
  patches = fx.requests.filter((r) => r.method === "PATCH");
  assert.equal(patches.length, 2);
  assert.equal(patches[1].body.positionSeconds, 135);
  assert.equal(patches[1].body.sequence, 1);
});

test("APNE progress keeps session alive if a newer keepalive overtakes an older in-flight PATCH", async () => {
  const deferred = [];
  const fx = createApneFixture({
    fetchImpl: async (req) => {
      if (req.method === "GET") return jsonResponse(200, { progress: null });
      if (req.method === "POST") return jsonResponse(201, { sessionId: "22222222-2222-2222-2222-222222222222" });
      if (req.method === "PATCH") {
        return new Promise((resolve) => {
          deferred.push({ req, resolve });
        });
      }
      throw new Error(`unexpected ${req.method}`);
    },
  });

  await flush();
  fx.video.dispatch("play");
  await flush();

  // Queue seq 0 (in flight) and seq 1 (waiting behind seq 0).
  fx.video.currentTime = 50;
  fx.video.dispatch("seeked");
  fx.video.currentTime = 60;
  fx.video.dispatch("pause");
  await flush();
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].req.body.sequence, 0);

  // visibilitychange sends seq 2 immediately via keepalive at a newer position.
  fx.video.currentTime = 75;
  fx.document.hidden = true;
  fx.document.dispatch("visibilitychange");
  await flush();
  assert.equal(deferred.length, 2);
  assert.equal(deferred[1].req.body.sequence, 2);
  assert.equal(deferred[1].req.keepalive, true);

  // Server processes seq 2 first (200), then seq 0 arrives late and gets 409.
  deferred[1].resolve(jsonResponse(200, { progress: { positionSeconds: 75 } }));
  deferred[0].resolve(jsonResponse(409, { error: "Stale playback session or sequence" }));
  await flush();
  await flush();

  // Queued seq 1 must have been skipped (never dispatched), and session must remain valid.
  const allPatches = fx.requests.filter((r) => r.method === "PATCH");
  assert.deepEqual(allPatches.map((r) => r.body.sequence), [0, 2]);

  fx.video.currentTime = 90;
  fx.video.dispatch("pause");
  await flush();
  assert.equal(deferred.length, 3);
  assert.equal(deferred[2].req.body.sequence, 3);
  deferred[2].resolve(jsonResponse(200, { progress: { positionSeconds: 90 } }));
  await flush();
});

test("APNE progress allows keepalive retry after a transient 500 failure", async () => {
  let failOnce = true;
  const fx = createApneFixture({
    fetchImpl: async (req) => {
      if (req.method === "GET") return jsonResponse(200, { progress: null });
      if (req.method === "POST") return jsonResponse(201, { sessionId: "33333333-3333-3333-3333-333333333333" });
      if (req.method === "PATCH") {
        if (failOnce) {
          failOnce = false;
          return jsonResponse(500, { error: "temporary server error" });
        }
        return jsonResponse(200, { progress: { positionSeconds: req.body.positionSeconds } });
      }
      throw new Error(`unexpected ${req.method}`);
    },
  });

  await flush();
  fx.video.dispatch("play");
  await flush();

  fx.video.currentTime = 88;
  fx.video.dispatch("pause");
  await flush();
  await flush();

  // Even at the same position, keepalive retries because the prior save failed transiently.
  fx.window.dispatch("pagehide");
  await flush();
  const patches = fx.requests.filter((r) => r.method === "PATCH");
  assert.equal(patches.length, 2);
  assert.equal(patches[1].keepalive, true);
  assert.equal(patches[1].body.positionSeconds, 88);
});
