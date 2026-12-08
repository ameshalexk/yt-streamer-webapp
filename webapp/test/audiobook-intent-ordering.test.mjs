import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import * as progress from "../public/audiobook-progress.js";
import * as command from "../public/teslamon-audiobook-command.js";
import * as recency from "../public/audiobook-recency.js";
import * as storage from "../public/audiobook-storage.js";

const [audiobooks, app, watchProgress] = await Promise.all(
  ["audiobooks.js", "app.js", "watch-progress.js"].map(name =>
    fs.readFile(new URL("../public/" + name, import.meta.url), "utf8"))
);
const registryUrl = "/api/audiobooks/editions";
const nietzsche = command.SEED_EDITION;
const dickens = { id: "librivox-510", title: "A Christmas Carol", author: "Charles Dickens" };
const nietzscheUrl = registryUrl + "/nietzsche-zarathustra";
const dickensUrl = registryUrl + "/" + dickens.id;
const editions = { editions: [nietzsche, dickens] };

function catalog(edition, title) {
  const chapter = { id: edition.id + "-01", number: "01", title, durationSeconds: 600,
    enclosureUrl: "https://audio.invalid/" + edition.id + ".mp3" };
  return { edition, sections: [chapter] };
}

const seed = catalog(nietzsche, "Zarathustra's Prologue");
const saved = catalog(dickens, "Marley's Ghost");
const dickensBookmark = { version: 1, editionId: dickens.id, sectionId: saved.sections[0].id, position: 197 };
const ok = data => ({ ok: true, json: async () => data });
const unavailable = { ok: false, status: 503 };
const flushEvents = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

class Element {
  hidden = false;
  disabled = false;
  children = [];
  attributes = new Map();
  listeners = new Map();
  dataset = {};
  style = {};
  value = "";

  addEventListener(type, fn) {
    const handlers = this.listeners.get(type) || [];
    handlers.push(fn);
    this.listeners.set(type, handlers);
  }
  async emit(type, extra = {}) {
    await Promise.all((this.listeners.get(type) || []).map(fn => fn({ target: this, preventDefault() {}, ...extra })));
  }
  click() {
    assert.equal(this.disabled, false);
    return this.emit("click");
  }
  querySelector() { return new Element(); }
  append(...items) { this.children.push(...items); }
  prepend(...items) { this.children.unshift(...items); }
  replaceChildren() { this.children = []; }
  after() {}
  before() {}
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  removeAttribute(key) { this.attributes.delete(key); }
  focus() {}
  scrollIntoView() {}
  classList = { add() {}, remove() {}, toggle() {} };
}

const range = (start, end) => ({ length: 1, start: () => start, end: () => end });

class AudioElement extends Element {
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 600;
  readyState = 0;
  seekable = { length: 0 };
  played = { length: 0 };
  attempts = [];
  blockPlay = false;

  get currentSrc() { return this.src || ""; }
  removeAttribute(key) {
    super.removeAttribute(key);
    if (key === "src") this.src = "";
  }
  load() {
    this.ended = false;
    this.readyState = 0;
    this.seekable = this.played = { length: 0 };
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    void this.emit("pause");
  }
  async play() {
    this.attempts.push({ src: this.currentSrc, position: this.currentTime });
    if (this.blockPlay) {
      throw Object.assign(new Error("Gesture required"), { name: "NotAllowedError" });
    }
    this.ended = false;
    this.paused = false;
    await this.emit("play");
  }
  async advanceOneSecond() {
    assert.equal(this.paused, false, "a real play attempt must be active before advancing");
    this.readyState = 4;
    this.seekable = range(0, this.duration);
    await this.emit("loadedmetadata");
    await this.emit("playing");
    const start = this.currentTime;
    this.currentTime += 1;
    this.played = range(start, this.currentTime);
    await this.emit("timeupdate");
  }
  async finishChapter() {
    this.currentTime = this.duration;
    this.ended = this.paused = true;
    await this.emit("ended");
  }
}

function evaluateAppBlock(context, startMarker, endMarker, { includeEnd = false } = {}) {
  const start = app.indexOf(startMarker);
  const end = app.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing app.js block: ${startMarker}`);
  vm.runInContext(app.slice(start, end + (includeEnd ? endMarker.length : 0)), context, { filename: "app.js" });
}

function harness({ registry = [], dickensChapters = ok(saved), bookmark = null, seedCatalog = seed, entries = new Map() } = {}) {
  const localStorage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: key => entries.delete(key),
  };
  if (bookmark) {
    localStorage.setItem(storage.AUDIOBOOK_BOOKMARK_KEY, JSON.stringify(bookmark));
    recency.recordAudiobookPlay(localStorage, bookmark.editionId, bookmark.sectionId, 1, 1);
  }
  const audio = new AudioElement();
  const elements = new Map([["audiobookAudio", audio]]);
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  for (const id of ["audiobookLibrary", "audiobookEdition", "audiobookRetry"]) element(id).hidden = true;
  element("stopBtn").disabled = true;
  const window = { addEventListener() {} };
  const document = { hidden: false, getElementById: element, createElement: () => new Element(), addEventListener() {} };
  const requests = [];
  const videoStarts = [];
  const videoRecords = [];
  const noop = () => {};
  const context = vm.createContext({
    window, document, localStorage, URL, console, $: id => element(id.slice(1)),
    ...progress, ...command, ...recency,
    createAudiobookProgressStore: () => storage.createAudiobookProgressStore({ storage: localStorage }),
    // Media events are stepped by the test. No wall-clock callbacks are needed.
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop,
    fetch: async url => {
      requests.push(url);
      if (url === registryUrl) return registry.shift() ?? unavailable;
      if (url === nietzscheUrl) return ok(seedCatalog);
      if (url === dickensUrl) return dickensChapters;
      throw new Error("Unexpected fetch " + url);
    },
    state: { mode: "browse" }, setMode: mode => { context.state.mode = mode; },
    isScreenFullscreen: () => false, screenIsPlaying: () => false,
    mediaSelectionEpoch: 0, autoplayContext: null, autoplayAdvancing: false,
    clearHomeResume: noop, scheduleMobilePlayerReveal: noop, cancelAutoQualityTransition: noop,
    awaitingRecoveredFrame: null, failedRecoveryPosition: null, autoQualityController: null,
    resetStreamSettings: noop, renderFpsPresets: noop, renderQuickQuality: noop,
    renderSettingOptions: noop, updateBwHint: noop,
    watchProgress: { stop: noop }, replayFn: null,
    beginPlaybackStartupTrace: () => ({}), refreshYoutubeMetadataInBackground: noop,
    renderItems: noop, renderLegacyLibrary: noop, renderRecommendations: noop,
    renderYoutubeSearch: noop, renderYoutubeHistory: noop, showAttemptedUrl: noop,
    isMobileMode: () => false, streamQuery: () => "", audioQuery: () => "",
    playStream(sources, _label, meta) {
      videoStarts.push(meta);
      // Entering a video transport calls cleanupMedia, which yields the audiobook.
      window.YTStreamerAudiobooks.yieldPlayback();
    },
    recordWatchHistory: item => videoRecords.push(item.id),
  });
  vm.runInContext(watchProgress, context);
  window.WatchProgress = context.WatchProgress;
  evaluateAppBlock(context, "function setAutoplayContext(", "async function handleAutoplayEnd(");
  evaluateAppBlock(context, "function beginPlaybackIntent(", "function qualityProfilesAvailableForCurrentMode(");
  evaluateAppBlock(context, "window.YTStreamerAudiobookShell = {", "\n};", { includeEnd: true });
  evaluateAppBlock(context, "function youtubeIdFromUrl(", "\nconst watchProgress");
  evaluateAppBlock(context, "async function streamYoutubeHistoryItem(", "\nfunction recommendationMeta");
  vm.runInContext(audiobooks.replace(/^import .*;\n/gm, ""), context, { filename: "audiobooks.js" });
  return {
    api: window.YTStreamerAudiobooks, context, audio, element, requests, videoStarts, videoRecords,
    bookmark: edition => storage.createAudiobookProgressStore({ storage: localStorage }).peek(edition.id).legacy,
    progress: edition => storage.createAudiobookProgressStore({ storage: localStorage }).peek(edition.id).modern,
  };
}

test("a newer audiobook voice command wins while an old History lookup is still pending", async () => {
  const history = deferred();
  const registry = deferred();
  const { api, context, audio, requests, videoStarts, videoRecords, bookmark } =
    harness({ registry: [registry.promise], bookmark: dickensBookmark });
  const video = { id: "old", url: "https://youtu.be/old", positionSeconds: 73 };
  let historyRequests = 0;
  context.api = { get(url) {
    assert.match(url, /^\/api\/watch-history\?/);
    historyRequests++;
    return history.promise;
  } };

  const earlier = context.streamYoutubeHistoryItem(video);
  assert.equal(historyRequests, 1);
  const later = api.voice("Continue my audiobook");
  assert.deepEqual(requests, [registryUrl]);

  history.resolve([video]);
  await earlier;
  assert.deepEqual(videoStarts, []);
  assert.deepEqual(videoRecords, []);
  assert.deepEqual(audio.attempts, []);

  registry.resolve(ok(editions));
  await flushEvents();
  assert.deepEqual(requests, [registryUrl, dickensUrl]);
  assert.deepEqual(audio.attempts, [{ src: saved.sections[0].enclosureUrl, position: 197 }]);
  await audio.advanceOneSecond();
  const result = await later;
  assert.equal(result.status, "playing");
  assert.equal(result.sectionId, dickensBookmark.sectionId);
  assert.equal(result.observedPosition, 198);
  assert.equal(bookmark(dickens).position, 198);
});

test("a named voice selection keeps Tap Play on Nietzsche while Library Continue is waiting", async () => {
  const registry = deferred();
  const chapters = deferred();
  const { api, audio, element, requests, bookmark } = harness({
    registry: [unavailable, registry.promise], dickensChapters: chapters.promise, bookmark: dickensBookmark,
  });
  audio.blockPlay = true;
  const blocked = await api.voice("Continue Thus Spake Zarathustra");
  assert.equal(blocked.status, "blocked");
  assert.equal(element("audiobookStatus").textContent, "Tap Play to start listening.");
  await element("audiobookShowLibrary").click();
  const continuing = element("audiobookContinue").click();
  assert.deepEqual(requests, [registryUrl, nietzscheUrl, registryUrl]);

  api.pauseForVoice();
  const named = api.voice("Continue Thus Spake Zarathustra");
  registry.resolve(ok(editions));
  await continuing;
  await flushEvents();
  chapters.resolve(ok(saved));
  await flushEvents();

  const result = await named;
  assert.equal(result.status, "blocked");
  assert.equal(result.editionId, nietzsche.id);
  audio.blockPlay = false;
  await element("audiobookPlay").click();
  await audio.advanceOneSecond();
  assert.deepEqual(bookmark(dickens), dickensBookmark);
  assert.deepEqual(audio.attempts, [
    { src: seed.sections[0].enclosureUrl, position: 0 },
    { src: seed.sections[0].enclosureUrl, position: 0 },
  ]);
  assert.equal(element("audiobooksHeading").textContent, nietzsche.title);
  assert.equal(element("audiobookStatus").textContent, "Playing");
  assert.deepEqual(requests, [registryUrl, nietzscheUrl, registryUrl]);
  assert.equal(bookmark(nietzsche).position, 1);
});

test("an old voice registry 503 cannot replace the chapter started by Play with Library Retry", async () => {
  const registry = deferred();
  const { api, audio, element, requests, bookmark } = harness({ registry: [unavailable, registry.promise] });
  assert.equal(await api.open(), true);
  const voice = api.voice("Continue my audiobook");
  assert.deepEqual(requests, [registryUrl, nietzscheUrl, registryUrl]);

  await element("audiobookPlay").click();
  await audio.advanceOneSecond();
  assert.equal(element("audiobookStatus").textContent, "Playing");

  registry.resolve(unavailable);
  const result = await voice;
  assert.equal(element("audiobookLibrary").hidden, true);
  assert.equal(element("audiobookEdition").hidden, false);
  assert.equal(element("audiobookRetry").hidden, true);
  assert.equal(element("audiobookPlay").textContent, "Pause");
  assert.equal(element("audiobookPlay").hidden, false);
  assert.equal(element("audiobookStatus").textContent, "Playing");
  assert.equal(audio.currentSrc, seed.sections[0].enclosureUrl);
  assert.equal(audio.paused, false);
  assert.equal(bookmark(nietzsche).position, 1);
  assert.equal(result.status, "cancelled");
});

const nextChapter = { ...seed.sections[0], number: "02", id: nietzsche.id + "-02", title: "Next chapter",
  enclosureUrl: "https://audio.invalid/fixture-next.mp3" };
const twoChapters = { ...seed, sections: [...seed.sections, nextChapter] };

async function playAudiobook({ audio, api }) {
  void api.resume();
  await flushEvents();
  await audio.advanceOneSecond();
}

test("chapter stop survives reload, consumes once, and resumes the next chapter at its saved entry", async () => {
  const firstChapter = seed.sections[0];
  const initial = { version: 2, editionId: nietzsche.id, activeSectionId: firstChapter.id,
    chapters: { [nextChapter.id]: { position: 47, intervals: [[0, 47]] } } };
  const entries = new Map([[storage.AUDIOBOOK_PROGRESS_KEY, JSON.stringify(initial)]]);
  const before = harness({ seedCatalog: twoChapters, entries });
  await playAudiobook(before);
  await before.element("audiobookStopAfterChapter").click();
  assert.equal(before.progress(nietzsche).stopAfterSectionId, firstChapter.id);

  const reloaded = harness({ seedCatalog: twoChapters, entries });
  await reloaded.api.open();
  const toggle = reloaded.element("audiobookStopAfterChapter");
  assert.equal(toggle.attributes.get("aria-pressed"), "true");
  assert.equal(reloaded.audio.attempts.length, 0);
  await playAudiobook(reloaded);
  await reloaded.audio.finishChapter();
  await reloaded.audio.emit("ended");
  assert.equal(reloaded.audio.attempts.length, 1);
  assert.equal(toggle.attributes.get("aria-pressed"), "false");
  assert.equal(reloaded.progress(nietzsche).stopAfterSectionId, undefined);
  assert.equal(reloaded.progress(nietzsche).chapters[firstChapter.id].finished, true);
  assert.equal(reloaded.bookmark(nietzsche).sectionId, nextChapter.id);
  assert.equal(reloaded.bookmark(nietzsche).position, 47);

  const afterStop = harness({ seedCatalog: twoChapters, entries });
  await afterStop.api.open();
  assert.deepEqual(afterStop.audio.attempts, []);
  await afterStop.element("audiobookPlay").click();
  assert.deepEqual(afterStop.audio.attempts, [{ src: nextChapter.enclosureUrl, position: 47 }]);
});

test("chapter stop can be disarmed and cancels when changing chapters or playback source", async () => {
  const fixture = harness({ seedCatalog: twoChapters });
  await playAudiobook(fixture);
  const toggle = fixture.element("audiobookStopAfterChapter");
  await toggle.click();
  await toggle.click();
  assert.equal(toggle.attributes.get("aria-pressed"), "false");
  await fixture.audio.finishChapter();
  assert.equal(fixture.audio.attempts.at(-1).src, nextChapter.enclosureUrl);

  await fixture.audio.advanceOneSecond();
  await toggle.click();
  await fixture.element("audiobookPrevious").click();
  assert.equal(toggle.attributes.get("aria-pressed"), "false");
  assert.equal(fixture.progress(nietzsche).stopAfterSectionId, undefined);

  await toggle.click();
  fixture.api.yieldPlayback();
  assert.equal(toggle.attributes.get("aria-pressed"), "false");
  assert.equal(fixture.progress(nietzsche).stopAfterSectionId, undefined);
});

test("chapter stop on the final chapter preserves the finished book bookmark", async () => {
  const fixture = harness();
  await playAudiobook(fixture);
  const toggle = fixture.element("audiobookStopAfterChapter");
  await toggle.click();
  await fixture.audio.finishChapter();
  assert.equal(fixture.audio.attempts.length, 1);
  assert.equal(fixture.bookmark(nietzsche).finished, true);
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.attributes.get("aria-pressed"), "false");
  assert.equal(fixture.element("audiobookPlay").textContent, "Replay book");
});

test("seeking back after the final chapter finishes exits Book finished and re-enables Stop after this chapter", async () => {
  const fixture = harness({ seedCatalog: twoChapters });
  await playAudiobook(fixture);
  await fixture.audio.finishChapter();
  await fixture.audio.advanceOneSecond();
  await fixture.audio.finishChapter();
  const toggle = fixture.element("audiobookStopAfterChapter");
  const play = fixture.element("audiobookPlay");
  const status = fixture.element("audiobookStatus");
  assert.equal(status.textContent, "Book finished");
  assert.equal(play.textContent, "Replay book");
  assert.equal(toggle.disabled, true);

  // Seeking forward at the end is a no-op and preserves Book finished.
  await fixture.element("audiobookSkipForward").click();
  assert.equal(status.textContent, "Book finished");
  assert.equal(play.textContent, "Replay book");
  assert.equal(toggle.disabled, true);

  await fixture.element("audiobookSkipBack").click();
  fixture.audio.ended = false;
  await fixture.audio.emit("seeked");

  assert.equal(fixture.audio.currentTime, 585);
  assert.equal(fixture.progress(nietzsche).bookFinished, false);
  assert.equal(fixture.bookmark(nietzsche).sectionId, nextChapter.id);
  assert.equal(fixture.bookmark(nietzsche).position, 585);
  assert.equal(status.textContent, "Paused");
  assert.equal(play.textContent, "Resume");
  assert.equal(toggle.disabled, false);

  await toggle.click();
  assert.equal(toggle.attributes.get("aria-pressed"), "true");
  assert.equal(fixture.progress(nietzsche).stopAfterSectionId, nextChapter.id);

  await play.click();
  assert.deepEqual(fixture.audio.attempts.at(-1), { src: nextChapter.enclosureUrl, position: 585 });

  // Seeking to 0:00 from Book finished shows Play and re-enables Stop after this chapter.
  await fixture.audio.advanceOneSecond();
  await fixture.audio.finishChapter();
  assert.equal(status.textContent, "Book finished");
  assert.equal(play.textContent, "Replay book");
  assert.equal(toggle.disabled, true);

  await fixture.element("audiobookSeek").emit("keydown", { key: "Home" });
  fixture.audio.ended = false;
  await fixture.audio.emit("seeked");
  assert.equal(fixture.audio.currentTime, 0);
  assert.equal(status.textContent, "Paused");
  assert.equal(play.textContent, "Play");
  assert.equal(toggle.disabled, false);
});
