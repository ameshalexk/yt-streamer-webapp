const EDITION_URL = "/api/audiobooks/editions/nietzsche-zarathustra";
const BOOKMARK_KEY = "ytStreamerAudiobookBookmark";
const SAVE_INTERVAL_MS = 4000;
const START_TIMEOUT_MS = 20000;
const byId = (id) => document.getElementById(id);

const shell = window.YTStreamerAudiobookShell;
const audio = byId("audiobookAudio");
const back = byId("audiobookBack");
const status = byId("audiobookStatus");
const retry = byId("audiobookRetry");
const heading = byId("audiobooksHeading");
const editionView = byId("audiobookEdition");
const sections = byId("audiobookSections");
const player = byId("audiobookPlayer");
const chapter = byId("audiobookChapter");
const progress = byId("audiobookProgress");
const elapsed = byId("audiobookElapsed");
const durationLabel = byId("audiobookDuration");
const playAction = byId("audiobookPlay");
const seek = byId("audiobookSeek");
const track = seek.querySelector(".audiobook-seek-track");
const thumb = byId("audiobookThumb");
const preview = byId("audiobookPreview");
const previous = byId("audiobookPrevious");
const nextButton = byId("audiobookNext");
const rateSelect = byId("audiobookRate");
const RATE_KEY = "ytStreamerAudiobookRate";
const RATES = [0.75, 1, 1.25, 1.5, 2];
let rate = 1;
try {
  const saved = Number(localStorage.getItem(RATE_KEY));
  if (RATES.includes(saved)) rate = saved;
} catch {}
rateSelect.value = String(rate);
let wantPlaying = false;
let finished = false;
let endedHandled = false;
let gesture;
let previewPosition = null;
const stepButtons = [
  [byId("audiobookFineBack"), -1], [byId("audiobookFineForward"), 1],
  [byId("audiobookSkipBack"), -15], [byId("audiobookSkipForward"), 30],
];

let catalog;
let catalogRequest;
let section;
let position = 0;
let duration = 0;
let loadedSection;
let hasMetadata = false;
let intent = 0;
let pendingPlay;
let saveTimer;
let openView = false;
let lastSaved;

function formatTime(seconds) {
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function canSeek() {
  return isActiveSource() && Number.isFinite(duration) && duration > 0 &&
    audio.seekable.length > 0 && audio.seekable.start(0) <= 0.1 &&
    audio.seekable.end(audio.seekable.length - 1) >= duration - 0.1;
}

function clampTime(value) {
  return Math.min(duration, Math.max(0, value));
}

function spokenTime(value) {
  const seconds = Math.floor(value);
  return `${Math.floor(seconds / 60)} minutes ${seconds % 60} seconds`;
}

function renderTime(current = position) {
  progress.max = duration || 1;
  progress.value = current;
  elapsed.textContent = formatTime(current);
  durationLabel.textContent = formatTime(duration);
  thumb.style.left = `${duration ? clampTime(current) / duration * 100 : 0}%`;
  const target = previewPosition ?? current;
  seek.setAttribute("aria-valuemax", String(Math.floor(duration)));
  seek.setAttribute("aria-valuenow", String(Math.floor(target)));
  seek.setAttribute("aria-valuetext", spokenTime(target));
  const enabled = canSeek();
  seek.setAttribute("aria-disabled", String(!enabled));
  for (const [button] of stepButtons) button.disabled = !enabled;
}

function renderNeighbors() {
  const index = catalog.sections.indexOf(section);
  for (const [button, delta, label] of [[previous, -1, "Previous"], [nextButton, 1, "Next"]]) {
    const target = catalog.sections[index + delta];
    button.disabled = !target;
    button.textContent = target ? `${label}: ${target.title}` : label;
    button.title = target?.title || "";
  }
}

function applyRate() {
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
}

function showPreview(value, x) {
  previewPosition = value;
  preview.textContent = formatTime(value);
  preview.hidden = false;
  const bounds = seek.getBoundingClientRect();
  const half = preview.offsetWidth / 2;
  preview.style.left = `${Math.max(half, Math.min(bounds.width - half, x - bounds.left))}px`;
  renderTime(isActiveSource() ? audio.currentTime : position);
}

function clearPreview() {
  previewPosition = null;
  preview.hidden = true;
}

function cancelGesture() {
  const id = gesture?.id;
  gesture = undefined;
  if (id !== undefined && seek.hasPointerCapture(id)) seek.releasePointerCapture(id);
  clearPreview();
}

function pointerTarget(x) {
  const bounds = track.getBoundingClientRect();
  return clampTime(Math.round((x - bounds.left) / Math.max(1, bounds.width) * duration));
}

function commitSeek(value) {
  if (!canSeek()) return;
  const target = clampTime(value);
  finished = false;
  endedHandled = false;
  position = target;
  audio.currentTime = target;
  renderTime();
  saveBookmark();
}

function stepBy(delta) {
  if (!canSeek()) return;
  // currentTime is set synchronously even while a previous seek is pending.
  cancelGesture();
  commitSeek(audio.currentTime + delta);
}

function navigate(delta) {
  const target = catalog.sections[catalog.sections.indexOf(section) + delta];
  if (!target) return;
  const playing = wantPlaying;
  intent++;
  checkpoint();
  selectSection(target);
  saveBookmark();
  if (playing) void startPlayback();
}

seek.addEventListener("pointerdown", event => {
  if (!canSeek() || gesture || !event.isPrimary || event.button !== 0) return;
  gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, section, horizontal: false };
  seek.setPointerCapture(event.pointerId);
  if (event.pointerType === "mouse") seek.focus({ preventScroll: true });
  showPreview(pointerTarget(event.clientX), event.clientX);
});
seek.addEventListener("pointermove", event => {
  if (!canSeek()) return;
  if (gesture) {
    if (event.pointerId !== gesture.id) return;
    const dx = Math.abs(event.clientX - gesture.x);
    const dy = Math.abs(event.clientY - gesture.y);
    if (!gesture.horizontal && dy > 8 && dy > dx) {
      cancelGesture();
      return;
    }
    if (dx > 8 && dx >= dy) gesture.horizontal = true;
  } else if (event.pointerType !== "mouse") return;
  showPreview(pointerTarget(event.clientX), event.clientX);
});
seek.addEventListener("pointerup", event => {
  if (gesture?.id !== event.pointerId) return;
  const valid = gesture.section === section && canSeek();
  const dx = Math.abs(event.clientX - gesture.x);
  const dy = Math.abs(event.clientY - gesture.y);
  const scroll = !gesture.horizontal && dy > 8 && dy > dx;
  const target = pointerTarget(event.clientX);
  cancelGesture();
  if (valid && !scroll) commitSeek(target);
  else renderTime();
});
for (const event of ["pointercancel", "lostpointercapture"]) {
  seek.addEventListener(event, () => { cancelGesture(); renderTime(); });
}
seek.addEventListener("pointerleave", () => {
  if (!gesture) { clearPreview(); renderTime(); }
});
window.addEventListener("resize", () => { cancelGesture(); renderTime(); });
seek.addEventListener("keydown", event => {
  if (!canSeek()) return;
  const delta = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
  if (delta === undefined && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  cancelGesture();
  if (delta !== undefined) stepBy(delta);
  else commitSeek(event.key === "Home" ? 0 : duration);
});
for (const [button, delta] of stepButtons) button.addEventListener("click", () => stepBy(delta));
previous.addEventListener("click", () => navigate(-1));
nextButton.addEventListener("click", () => navigate(1));
rateSelect.addEventListener("change", () => {
  const selected = Number(rateSelect.value);
  if (!RATES.includes(selected)) return;
  rate = selected;
  applyRate();
  try { localStorage.setItem(RATE_KEY, String(rate)); } catch {}
});

function readBookmark() {
  try {
    const record = JSON.parse(localStorage.getItem(BOOKMARK_KEY));
    if (record?.version === 1 && record.editionId === catalog.edition.id
        && Number.isFinite(record.position) && record.position >= 0) return record;
  } catch {}
  return null;
}

function saveBookmark() {
  if (lastSaved?.sectionId === section.id && lastSaved.position === position && !!lastSaved.finished === finished) return;
  const bookmark = { version: 1, editionId: catalog.edition.id, sectionId: section.id, position, ...(finished ? { finished: true } : {}) };
  try {
    localStorage.setItem(BOOKMARK_KEY, JSON.stringify(bookmark));
    lastSaved = bookmark;
  } catch {}
}

function isSelectedResource() {
  return loadedSection && loadedSection === section && audio.currentSrc === section.enclosureUrl;
}

function isActiveSource() {
  return isSelectedResource() && hasMetadata && audio.readyState >= 1;
}

function checkpoint() {
  if (!isActiveSource() || audio.seeking || !Number.isFinite(audio.currentTime)) return;
  position = audio.currentTime;
  renderTime();
  saveBookmark();
}

function stopSaveTimer() {
  clearInterval(saveTimer);
  saveTimer = null;
}

function finishPlay(result) {
  const attempt = pendingPlay;
  if (!attempt) return;
  pendingPlay = null;
  clearTimeout(attempt.timer);
  attempt.resolve({ status: result });
}

function showPlayAction(text = "Play") {
  playAction.textContent = text;
  playAction.hidden = false;
  audio.hidden = true;
}

function resetSource() {
  stopSaveTimer();
  // Invalidate the old source before load() aborts its pending media events.
  hasMetadata = false;
  loadedSection = undefined;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

function selectSection(next, offset = 0) {
  cancelGesture();
  wantPlaying = false;
  finished = false;
  endedHandled = false;
  finishPlay("cancelled");
  if (loadedSection) resetSource();
  section = next;
  sections.value = next.id;
  chapter.textContent = `${next.number} · ${next.title}`;
  duration = next.durationSeconds;
  position = Math.min(offset, duration || offset);
  // With no resource selected, this records the native default playback start
  // position without issuing a media request. Reapply after setting src.
  audio.currentTime = position;
  status.textContent = "";
  showPlayAction(position > 0 ? "Resume" : "Play");
  applyRate();
  renderTime();
  renderNeighbors();
}

function revealPlayer() {
  player.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function loadCatalog() {
  if (catalog) return Promise.resolve(true);
  if (catalogRequest) return catalogRequest;
  retry.hidden = true;
  status.textContent = "Loading audiobook…";
  catalogRequest = (async () => {
    try {
      const response = await fetch(EDITION_URL, { cache: "no-store" });
      if (!response.ok) throw new Error("Audiobook metadata unavailable");
      const data = await response.json();
      if (!data.edition?.id || !data.sections?.length) throw new Error("Audiobook has no chapters");
      catalog = data;
      heading.textContent = catalog.edition.title;
      byId("audiobookAuthor").textContent = catalog.edition.author;
      sections.replaceChildren(...catalog.sections.map((item) => new Option(`${item.number} · ${item.title}`, item.id)));
      const bookmark = readBookmark();
      lastSaved = bookmark;
      const saved = catalog.sections.find((item) => item.id === bookmark?.sectionId);
      selectSection(saved || catalog.sections[0], saved ? bookmark.position : 0);
      if (saved && bookmark.finished && saved === catalog.sections.at(-1)) {
        finished = true;
        status.textContent = "Book finished";
        showPlayAction("Replay book");
      }
      seek.before(status);
      editionView.hidden = false;
      return true;
    } catch {
      status.textContent = "Couldn’t load audiobook chapters from LibriVox.";
      retry.hidden = false;
      return false;
    } finally {
      catalogRequest = undefined;
    }
  })();
  return catalogRequest;
}

function open() {
  shell.open();
  openView = true;
  return loadCatalog();
}

function failPlayback() {
  wantPlaying = false;
  cancelGesture();
  checkpoint();
  finishPlay("error");
  resetSource();
  audio.currentTime = position;
  status.textContent = "Couldn’t play this chapter. Try again or choose another chapter.";
  showPlayAction("Try again");
  renderTime();
}

function startPlayback() {
  if (pendingPlay) return pendingPlay.result;
  shell.claimPlayback();
  if (finished) {
    selectSection(catalog.sections[0]);
    saveBookmark();
  }
  wantPlaying = true;
  endedHandled = false;
  showPlayAction("Pause");
  if (audio.ended || (duration > 0 && position >= duration)) {
    position = 0;
    audio.currentTime = 0;
    renderTime();
  }
  const attempt = { baseline: isActiveSource() && !audio.paused && !audio.seeking ? audio.currentTime : null };
  attempt.result = new Promise((resolve) => { attempt.resolve = resolve; });
  pendingPlay = attempt;
  attempt.timer = setTimeout(failPlayback, START_TIMEOUT_MS);
  if (loadedSection !== section) {
    loadedSection = section;
    audio.src = section.enclosureUrl;
    audio.currentTime = position;
  }
  applyRate();
  if (audio.paused) status.textContent = "Loading chapter…";
  audio.play().catch((error) => {
    if (pendingPlay !== attempt) return;
    if (error.name === "NotAllowedError") {
      wantPlaying = false;
      status.textContent = "Tap Play to start listening.";
      showPlayAction();
      finishPlay("blocked");
    } else {
      failPlayback();
    }
  });
  return attempt.result;
}

function resume() {
  const ready = open();
  if (catalog) {
    revealPlayer();
    return startPlayback();
  }
  const expected = intent;
  return ready.then((ok) => {
    if (!openView || intent !== expected) return { status: "cancelled" };
    if (!ok) return { status: "error" };
    revealPlayer();
    return startPlayback();
  });
}

function yieldPlayback() {
  intent++;
  wantPlaying = false;
  cancelGesture();
  if (!loadedSection) return;
  checkpoint();
  finishPlay("cancelled");
  stopSaveTimer();
  audio.pause();
  showPlayAction(finished ? "Replay book" : "Play");
}

function close() {
  openView = false;
  yieldPlayback();
}

audio.addEventListener("loadedmetadata", () => {
  if (!isSelectedResource() || audio.readyState < 1) return;
  if (Number.isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;
  position = clampTime(position);
  if (Math.abs(audio.currentTime - position) > 0.05) audio.currentTime = position;
  hasMetadata = true;
  applyRate();
  renderTime();
});

audio.addEventListener("play", () => {
  // Native controls can also start playback after a pause.
  if (loadedSection && !audio.paused) shell.claimPlayback();
});

audio.addEventListener("playing", () => {
  if (!isActiveSource() || audio.paused) return;
  wantPlaying = true;
  showPlayAction("Pause");
  if (pendingPlay) pendingPlay.baseline = audio.currentTime;
  else status.textContent = "Playing";
  if (!saveTimer) saveTimer = setInterval(checkpoint, SAVE_INTERVAL_MS);
});

audio.addEventListener("waiting", () => {
  if (isSelectedResource() && !audio.paused) status.textContent = "Loading chapter…";
});

audio.addEventListener("timeupdate", () => {
  if (!isActiveSource()) return;
  if (Number.isFinite(audio.currentTime)) {
    // Reflect native scrubbing immediately, but persist only committed seeks.
    const current = audio.currentTime;
    renderTime(current);
  }
  if (!pendingPlay || audio.paused || audio.seeking) return;
  if (pendingPlay.baseline === null) return;
  if (audio.currentTime > pendingPlay.baseline) {
    status.textContent = "Playing";
    finishPlay("playing");
  }
});

audio.addEventListener("seeking", () => {
  if (pendingPlay && isActiveSource() && audio.seeking) pendingPlay.baseline = null;
});

audio.addEventListener("seeked", () => {
  if (!isActiveSource() || audio.seeking) return;
  checkpoint();
  if (pendingPlay && !audio.paused) pendingPlay.baseline = audio.currentTime;
});

audio.addEventListener("pause", () => {
  if (!isActiveSource() || !audio.paused || audio.ended) return;
  wantPlaying = false;
  stopSaveTimer();
  checkpoint();
  finishPlay("cancelled");
  showPlayAction("Play");
  status.textContent = "Paused";
});

audio.addEventListener("ended", () => {
  if (!isActiveSource() || !audio.ended || endedHandled) return;
  endedHandled = true;
  const advance = wantPlaying;
  wantPlaying = false;
  cancelGesture();
  stopSaveTimer();
  checkpoint();
  finishPlay("cancelled");
  if (!advance) {
    showPlayAction("Play");
    status.textContent = "Paused";
    return;
  }
  const next = catalog.sections[catalog.sections.indexOf(section) + 1];
  if (next) {
    intent++;
    selectSection(next);
    saveBookmark();
    void startPlayback();
  } else {
    finished = true;
    saveBookmark();
    status.textContent = "Book finished";
    showPlayAction("Replay book");
  }
});

audio.addEventListener("durationchange", () => {
  if (!isActiveSource() || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  if (duration !== audio.duration) {
    cancelGesture();
    duration = audio.duration;
    position = clampTime(position);
  }
  renderTime(audio.currentTime);
});
for (const event of ["progress", "canplay"]) {
  audio.addEventListener(event, () => {
    if (isActiveSource()) renderTime(audio.currentTime);
  });
}
audio.addEventListener("error", () => {
  if (isSelectedResource() && audio.error) failPlayback();
});

sections.addEventListener("change", () => {
  const next = catalog.sections.find((item) => item.id === sections.value);
  if (!next || next === section) return;
  intent++;
  checkpoint();
  selectSection(next);
  saveBookmark();
  revealPlayer();
});

back.addEventListener("click", () => shell.back());
retry.addEventListener("click", () => void loadCatalog());
playAction.addEventListener("click", () => {
  if (wantPlaying) {
    yieldPlayback();
    status.textContent = "Paused";
  } else void resume();
});
window.addEventListener("pagehide", checkpoint);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) checkpoint();
});

window.YTStreamerAudiobooks = { open, resume, close, yieldPlayback };
