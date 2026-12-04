import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const watchProgress = readFileSync(new URL("../public/watch-progress.js", import.meta.url), "utf8");
const block = (start, end) => {
  const from = app.indexOf(start);
  const to = app.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return app.slice(from, to);
};
const noop = () => {};
const saved = { id: "saved", positionSeconds: 197, duration: 600 };

function homeFixture() {
  const reads = [];
  const starts = [];
  const state = { mode: "watch", youtubeHistory: [] };
  const document = { body: {} };
  const elements = Object.fromEntries(["#stopBtn", "#homeResumeStatus", "#homeResumeRetry", "#nowPlaying", "#origin"]
    .map(id => [id, { hidden: id === "#homeResumeRetry", disabled: id === "#stopBtn", focus() {
      document.activeElement = this;
    } }]));
  const context = vm.createContext({
    state, document, CustomEvent, mediaSelectionEpoch: 0, playbackPaused: false, replayFn: null,
    $: selector => elements[selector], setAutoplayContext: noop,
    setMode: mode => { state.mode = mode; }, setWatchSection: noop,
    setBrowseYoutubePanel: panel => { state.browseYoutubePanel = panel; },
    api: { get() { return new Promise((resolve, reject) => reads.push({ resolve, reject })); } },
    renderYoutubeHistory: noop, updateYoutubeSearchBookmarks: noop,
    toast: () => assert.fail("Home Resume reports errors inline"),
    streamYoutubeHistoryItem: (item, options) => starts.push([item.id, options.resumeAt]),
  });
  vm.runInContext(watchProgress, context);
  context.window = Object.assign(new EventTarget(), { WatchProgress: context.WatchProgress });
  vm.runInContext(block("function beginPlaybackIntent(", "function beginNewPlaybackQuality(") +
    block("async function loadYoutubeHistory(", "async function performYoutubeSearch(") +
    block("function clearHomeResume(", "function initEverydayControls("), context);
  function click(selector = "#origin") {
    const currentTarget = elements[selector];
    currentTarget.focus();
    return context.resumeFromHome({ currentTarget });
  }
  return { context, reads, starts, document, elements, click };
}

for (const nextAction of ["video selection", "stop"]) {
  test(`a delayed Home Resume yields to a newer ${nextAction}`, async () => {
    const { context, reads, starts, elements, click } = homeFixture();
    const older = click();
    assert.equal(elements["#stopBtn"].disabled, false);
    context.beginPlaybackIntent();
    if (nextAction === "video selection") context.streamYoutubeHistoryItem({ id: "new" }, { resumeAt: 0 });
    reads[0].resolve([saved]);
    await older;
    assert.deepEqual(starts, nextAction === "stop" ? [] : [["new", 0]]);
    assert.equal(elements["#homeResumeStatus"].textContent, "");
    assert.equal(elements["#stopBtn"].disabled, true);
  });
}

test("Home Resume focuses Retry on error and starts exactly once after a delayed retry", async () => {
  const { reads, starts, document, elements, click } = homeFixture();
  const first = click();
  reads[0].reject(new Error("History offline"));
  await first;
  const retry = elements["#homeResumeRetry"];
  assert.equal(retry.hidden, false);
  assert.equal(document.activeElement, retry);
  assert.match(elements["#homeResumeStatus"].textContent, /Couldn’t load History/);
  const retried = click("#homeResumeRetry");
  await click();
  assert.equal(reads.length, 2);
  reads[1].resolve([{ ...saved, completed: true }, saved]);
  await retried;
  assert.deepEqual(starts, [["saved", 197]]);
  assert.equal(retry.hidden, true);
});

test("Home Resume cancels an in-flight voice preview and starts at the saved position", async () => {
  const { context, reads, starts, click } = homeFixture();
  const controller = new AbortController();
  const intents = [];
  context.window.addEventListener("yt-streamer:playback-intent", ({ detail }) => {
    intents.push([detail.revision, detail.owner]);
    if (detail.owner !== controller.signal) controller.abort();
  });
  context.watchResumePlan = (_item, { signal }) => {
    assert.equal(signal, controller.signal);
    return new Promise(resolve => reads.push({ resolve }));
  };
  context.beginNewPlaybackQuality = () => assert.fail("Cancelled preview must not prepare playback");
  vm.runInContext(block("async function streamYoutubeSearchResult(", "async function streamYoutubeHistoryItem("), context);
  const preview = context.streamYoutubeSearchResult({ id: "preview" }, [], {
    signal: controller.signal,
    expectedPlaybackRevision: 0,
    intentOwner: controller.signal,
    previewCommit: true,
  });
  const resume = click();
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(intents, [[1, controller.signal], [2, null]]);
  assert.deepEqual(starts, []);
  reads[0].resolve({ position: 42, restartProgress: false });
  assert.equal(await preview, false);
  reads[1].resolve([saved]);
  await resume;
  assert.deepEqual(starts, [["saved", 197]]);
  assert.equal(context.mediaSelectionEpoch, 2);
});

test("a successful empty or completed-only History response focuses the empty message", async () => {
  const { reads, starts, document, elements, click } = homeFixture();
  const first = click();
  reads[0].resolve([{ ...saved, completed: true }]);
  await first;
  assert.deepEqual(starts, []);
  assert.equal(elements["#homeResumeRetry"].hidden, true);
  assert.equal(elements["#homeResumeStatus"].textContent, "No unfinished videos yet.");
  assert.equal(document.activeElement, elements["#homeResumeStatus"]);
});

test("manual Restream uses only its own on-demand failure position and coalesces rapid clicks", () => {
  const calls = [];
  const replay = offset => calls.push(offset);
  let timer;
  const context = vm.createContext({
    replayFn: replay, mediaSelectionEpoch: 5, awaitingRecoveredFrame: null,
    failedRecoveryPosition: { replay, position: 197 },
    streamSeek: { seekable: true, isLive: false },
    streamReplayTime: () => 0, clampStreamSeekTime: time => time,
    cancelAutoQualityTransition: noop, playbackRecovery: { reset: noop },
    stopDesktopAudioHlsSession: noop, clearBrowserAudioRetry: noop, cleanupMedia: noop,
    $: () => ({ classList: { remove: noop } }), setBadge: noop, toast: noop,
    restreamTimer: null, clearTimeout: () => { timer = undefined; },
    setTimeout: callback => { timer = callback; return 1; },
  });
  vm.runInContext(block("function restreamPlayback(", "const RESTART_ACTIONS"), context);
  context.restreamPlayback();
  context.restreamPlayback();
  timer();
  assert.deepEqual(calls, [197]);

  context.failedRecoveryPosition = { replay: () => {}, position: 197 };
  context.restreamPlayback();
  timer();
  assert.deepEqual(calls, [197, 0]);

  context.failedRecoveryPosition = { replay, position: 197 };
  context.streamSeek.isLive = true;
  context.restreamPlayback();
  timer();
  assert.deepEqual(calls, [197, 0, undefined]);

  context.restreamPlayback();
  context.mediaSelectionEpoch++;
  timer();
  assert.deepEqual(calls, [197, 0, undefined]);
});

test("superseding Home’s History refresh leaves no false failure or stale playback", async () => {
  const { context, reads, starts, elements, click } = homeFixture();
  const home = click();
  const refresh = context.loadYoutubeHistory();
  reads[0].resolve([saved]);
  await home;
  assert.deepEqual(starts, []);
  assert.equal(elements["#homeResumeRetry"].hidden, true);
  assert.equal(elements["#homeResumeStatus"].textContent, "");
  reads[1].resolve([saved]);
  await refresh;
});

test("the Saved Channels empty states wire only their visible action to the existing form", () => {
  const elements = new Map();
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, { button: {}, querySelector() { return this.button; } });
    return elements.get(selector);
  };
  const actions = [];
  const playlist = { name: "First playlist", items: [] };
  const context = vm.createContext({
    $, visibleSavedPlaylists: () => [], currentPlaylist: () => playlist,
    modalNewPlaylist: () => actions.push("create"),
    modalAddItem: () => actions.push("add"),
  });
  vm.runInContext(block("function renderPlaylists(", "function selectPlaylist(") +
    block("function renderItems(", "function setManageSaved("), context);
  context.renderPlaylists();
  assert.match($("#playlistList").innerHTML, /<button[^>]+>Create playlist<\/button>/);
  assert.doesNotMatch($("#playlistList").innerHTML, /manage-only/);
  $("#playlistList").button.onclick();
  context.renderItems();
  assert.match($("#itemList").innerHTML, /<button[^>]+>Add to playlist<\/button>/);
  assert.doesNotMatch($("#itemList").innerHTML, /manage-only/);
  $("#itemList").button.onclick();
  assert.deepEqual(actions, ["create", "add"]);
});

test("Search only exposes Restart for resumable on-demand results and returns focus when a bookmark clears", () => {
  const document = { activeElement: null };
  const rows = ["saved", "unseen", "completed", "live"].map(id => {
    const play = { focus() { document.activeElement = this; } };
    const restart = {};
    return { play, restart, dataset: { videoId: id },
      querySelector: selector => selector.includes("stream-search") ? play : restart };
  });
  const state = {
    youtubeHistory: [saved, { ...saved, id: "completed", completed: true }, { ...saved, id: "live" }],
    youtubeSearchResults: rows.map(row => ({ id: row.dataset.videoId, isLive: row.dataset.videoId === "live" })),
  };
  const context = vm.createContext({
    document, state, $: () => ({ querySelectorAll: () => rows }),
    watchHistoryKey: item => item.id,
  });
  vm.runInContext(watchProgress, context);
  context.window = { WatchProgress: context.WatchProgress };
  vm.runInContext(block("function clock(", "function legacyStatus(") +
    block("function updateYoutubeSearchBookmarks(", "function renderYoutubeHistory("), context);
  context.updateYoutubeSearchBookmarks();
  assert.deepEqual(rows.map(({ play, restart }) => [play.textContent, restart.hidden]),
    [["Resume 3:17", false], ["Stream", true], ["Stream", true], ["Stream", true]]);

  document.activeElement = rows[0].restart;
  state.youtubeHistory = [];
  context.updateYoutubeSearchBookmarks();
  assert.equal(rows[0].play.textContent, "Stream");
  assert.equal(rows[0].restart.hidden, true);
  assert.equal(document.activeElement, rows[0].play);
});
