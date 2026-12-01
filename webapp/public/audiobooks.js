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

function renderTime() {
  progress.max = duration || 1;
  progress.value = position;
  elapsed.textContent = formatTime(position);
  durationLabel.textContent = formatTime(duration);
}

function readBookmark() {
  try {
    const record = JSON.parse(localStorage.getItem(BOOKMARK_KEY));
    if (record?.version === 1 && record.editionId === catalog.edition.id
        && Number.isFinite(record.position) && record.position >= 0) return record;
  } catch {}
  return null;
}

function saveBookmark() {
  if (lastSaved?.sectionId === section.id && lastSaved.position === position) return;
  const bookmark = { version: 1, editionId: catalog.edition.id, sectionId: section.id, position };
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
  renderTime();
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
      playAction.before(status);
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
  checkpoint();
  finishPlay("error");
  resetSource();
  audio.currentTime = position;
  status.textContent = "Couldn’t play this chapter. Try again or choose another chapter.";
  showPlayAction("Try again");
}

function startPlayback() {
  if (pendingPlay) return pendingPlay.result;
  shell.claimPlayback();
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
  if (audio.paused) status.textContent = "Loading chapter…";
  audio.play().catch((error) => {
    if (pendingPlay !== attempt) return;
    if (error.name === "NotAllowedError") {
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
  if (!loadedSection) return;
  checkpoint();
  finishPlay("cancelled");
  stopSaveTimer();
  audio.pause();
}

function close() {
  openView = false;
  yieldPlayback();
}

audio.addEventListener("loadedmetadata", () => {
  if (!isSelectedResource() || audio.readyState < 1) return;
  if (Number.isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;
  if (duration > 0 && position >= duration) position = 0;
  if (Math.abs(audio.currentTime - position) > 0.05) audio.currentTime = position;
  hasMetadata = true;
  renderTime();
});

audio.addEventListener("play", () => {
  // Native controls can also start playback after a pause.
  if (loadedSection && !audio.paused) shell.claimPlayback();
});

audio.addEventListener("playing", () => {
  if (!isActiveSource() || audio.paused) return;
  audio.hidden = false;
  playAction.hidden = true;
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
    progress.value = current;
    elapsed.textContent = formatTime(current);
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
  stopSaveTimer();
  checkpoint();
  finishPlay("cancelled");
  status.textContent = "Paused";
});

audio.addEventListener("ended", () => {
  if (!isActiveSource() || !audio.ended) return;
  stopSaveTimer();
  checkpoint();
  finishPlay("cancelled");
  status.textContent = "Chapter ended";
});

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
playAction.addEventListener("click", () => void resume());
window.addEventListener("pagehide", checkpoint);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) checkpoint();
});

window.YTStreamerAudiobooks = { open, resume, close, yieldPlayback };
