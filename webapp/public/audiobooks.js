import { knownDuration, mergeIntervals, chapterGroups, restoreProgress, chapterRecord, timeSummary, rowProgress } from "./audiobook-progress.js";
const EDITION_URL = "/api/audiobooks/editions/nietzsche-zarathustra";
const BOOKMARK_KEY = "ytStreamerAudiobookBookmark";
const PROGRESS_KEY = "ytStreamerAudiobookProgressV2";
const SAVE_INTERVAL_MS = 4000;
const START_TIMEOUT_MS = 20000;
const byId = (id) => document.getElementById(id);
const setText = (el,value) => { if(el.textContent!==value) el.textContent=value; };

const shell = window.YTStreamerAudiobookShell;
const audio = byId("audiobookAudio");
const back = byId("audiobookBack");
const status = byId("audiobookStatus");
const retry = byId("audiobookRetry");
const heading = byId("audiobooksHeading");
const editionView = byId("audiobookEdition");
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
let bookProgress;
let lastProgressJSON;
const chapterRows = new Map();
const chapterList = byId("audiobookChapterList");
const rowsContainer = byId("audiobookChapterRows");

function readLocal(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function recordCurrent(current = position) {
  if (!bookProgress || !section) return;
  const old = chapterRecord(bookProgress, section.id);
  const intervals = [...old.intervals];
  // HTMLMediaElement.played records actual media playback ranges, excluding seeks.
  // Only sample the currently selected, metadata-confirmed resource.
  if (isActiveSource()) {
    const played=audio.played;
    for (let i=0; i<played.length; i++) intervals.push([played.start(i),played.end(i)]);
  }
  bookProgress.chapters[section.id] = { position: Math.max(0,current), finished: old.finished,
    intervals: mergeIntervals(intervals,duration) };
}
function renderRow(item, current) {
  const ui = chapterRows.get(item.id);
  if (!ui) return;
  const record = chapterRecord(bookProgress,item.id);
  const active = section === item;
  const len = active ? duration : item.durationSeconds;
  const snapshot = active && Number.isFinite(current) ? {...record,position:current} : record;
  const {percent,status:label}=rowProgress(snapshot,len);
  if(!active) ui.button.removeAttribute("aria-current");
  if(active) ui.button.setAttribute("aria-current","true");
  ui.button.classList.toggle("is-current",active);
  setText(ui.state,(active?"Current · ":"")+label);
  setText(ui.times,formatTime(snapshot.position)+" / "+formatTime(len)+" · "+(percent===null?"—":Math.round(percent)+"%"));
  ui.bar.max=100;
  if(percent===null) ui.bar.removeAttribute("value"); else ui.bar.value=percent;
  ui.button.setAttribute("aria-label", item.number+" · "+item.title+", "+ui.state.textContent+", elapsed "+spokenTime(snapshot.position)+", duration "+(knownDuration(len)?spokenTime(len):"unknown")+", "+(percent===null?"position percentage unknown":Math.round(percent)+" percent")+(item.reader?", Read by "+item.reader:""));
  ui.bar.setAttribute("aria-label", "Chapter "+item.number+" position: "+(percent===null?"unknown duration":Math.round(percent)+" percent"));
}
function buildChapterList() {
  rowsContainer.replaceChildren();
  chapterRows.clear();
  for(const group of chapterGroups(catalog.sections)) {
    const container=document.createElement("section");
    if(group.label) {
      const h=document.createElement("h3"); h.textContent=group.label; container.append(h);
    }
    for(const item of group.sections) {
      const button=document.createElement("button");
      button.type="button"; button.className="audiobook-row"; button.dataset.sectionId=item.id;
      const title=document.createElement("span"); title.className="audiobook-row-title"; title.textContent=item.number+" · "+item.title;
      const state=document.createElement("span"); state.className="audiobook-row-state";
      const times=document.createElement("span"); times.className="audiobook-row-times";
      const bar=document.createElement("progress"); bar.className="audiobook-row-progress";
      button.append(title,state,times,bar);
      if(item.reader) {const reader=document.createElement("span");reader.className="audiobook-reader";reader.textContent="Read by "+item.reader;button.append(reader);}
      button.addEventListener("click",()=>chooseChapter(item,true));
      container.append(button); chapterRows.set(item.id,{button,state,times,bar});
    }
    rowsContainer.append(container);
  }
}
function renderSummary(current) {
  if(!section||!bookProgress) return;
  const t=timeSummary(catalog.sections,catalog.sections.indexOf(section),current,duration,bookProgress,rate);
  setText(byId("audiobookRemaining"),formatTime(t.remaining));
  setText(byId("audiobookBookRemaining"),formatTime(t.bookRemaining,true));
  setText(byId("audiobookListened"),formatTime(t.listened,true)+(bookProgress.historicalUnknown?" (earlier coverage unknown)":""));
  setText(byId("audiobookEstimateLabel"),"Estimated at "+rate+"× (chapter / book)");
  setText(byId("audiobookEstimate"),formatTime(t.chapterEstimate)+" / "+formatTime(t.bookEstimate,true));
  renderRow(section,current);
}
function chooseChapter(item, focus=false) {
  if(item!==section) { intent++; checkpoint(); selectSection(item); saveBookmark(); }
  revealPlayer();
  if(focus) chapter.focus({preventScroll:true});
}
byId("audiobookBrowseChapters").addEventListener("click",()=>{
  chapterList.scrollIntoView({block:"start"}); chapterRows.get(section?.id)?.button.focus({preventScroll:false});
});
byId("audiobookReturnPlayer").addEventListener("click",()=>{
  revealPlayer(); byId("audiobookBrowseChapters").focus({preventScroll:true});
});

function formatTime(seconds, hours = false) {
  if (!Number.isFinite(seconds)) return "—";
  const total = Math.floor(Math.max(0,seconds));
  const minutes = Math.floor(total / 60);
  return (hours && minutes >= 60 ? Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2,"0") : String(minutes)) + ":" + String(total % 60).padStart(2,"0");
}

function canSeek() {
  return isActiveSource() && Number.isFinite(duration) && duration > 0 &&
    audio.seekable.length > 0 && audio.seekable.start(0) <= 0.1 &&
    audio.seekable.end(audio.seekable.length - 1) >= duration - 0.1;
}

function clampTime(value) {
  return knownDuration(duration) ? Math.min(duration, Math.max(0,value)) : Math.max(0,value);
}

function spokenTime(value) {
  const seconds = Math.floor(value);
  return `${Math.floor(seconds / 60)} minutes ${seconds % 60} seconds`;
}

function renderTime(current = position) {
  progress.max = duration || 1;
  progress.value = knownDuration(duration) ? clampTime(current) : 0;
  setText(elapsed,formatTime(current));
  setText(durationLabel,formatTime(duration));
  thumb.style.left = `${duration ? clampTime(current) / duration * 100 : 0}%`;
  const target = previewPosition ?? current;
  seek.setAttribute("aria-valuemax", String(Math.floor(duration || Math.max(0,target))));
  seek.setAttribute("aria-valuenow", String(Math.floor(target)));
  seek.setAttribute("aria-valuetext", spokenTime(target));
  const enabled = canSeek();
  seek.setAttribute("aria-disabled", String(!enabled));
  for (const [button] of stepButtons) button.disabled = !enabled;
  renderSummary(current);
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
  renderSummary(isActiveSource() ? audio.currentTime : position);
});

function saveBookmark() {
  if(!section || !bookProgress) return;
  recordCurrent(position);
  bookProgress.activeSectionId=section.id;
  bookProgress.bookFinished=finished;
  const bookmark = { version: 1, editionId: catalog.edition.id, sectionId: section.id, position, ...(finished ? { finished: true } : {}) };
  bookProgress.legacyMirror=bookmark;
  try {
    const encoded=JSON.stringify(bookProgress);
    if(encoded!==lastProgressJSON){localStorage.setItem(PROGRESS_KEY,encoded);lastProgressJSON=encoded;}
    if(lastSaved?.sectionId!==section.id || lastSaved.position!==position || !!lastSaved.finished!==finished){
      localStorage.setItem(BOOKMARK_KEY, JSON.stringify(bookmark));lastSaved=bookmark;
    }
  } catch {}
  renderSummary(position);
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

function selectSection(next, offset = chapterRecord(bookProgress,next.id).position) {
  const old=section;
  cancelGesture();
  wantPlaying = false;
  finished = false;
  endedHandled = false;
  finishPlay("cancelled");
  if (loadedSection) resetSource();
  section = next;
  chapter.textContent = `${next.number} · ${next.title}`;
  duration = next.durationSeconds ?? null;
  position = knownDuration(duration) ? Math.min(offset,duration) : offset;
  // With no resource selected, this records the native default playback start
  // position without issuing a media request. Reapply after setting src.
  audio.currentTime = position;
  status.textContent = chapterRecord(bookProgress,next.id).finished ? "Chapter finished" : "Paused";
  showPlayAction(knownDuration(duration) && position>=duration ? "Replay chapter" : position > 0 ? "Resume" : "Play");
  if(old) renderRow(old);
  applyRate();
  renderTime();
  renderNeighbors();
}

function revealPlayer() {
  player.scrollIntoView({ block: "start", inline: "nearest" });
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
      const bookmark = readLocal(BOOKMARK_KEY);
      lastSaved = bookmark;
      bookProgress = restoreProgress(catalog,readLocal(PROGRESS_KEY),bookmark);
      buildChapterList();
      const saved = catalog.sections.find((item) => item.id === bookProgress.activeSectionId);
      selectSection(saved || catalog.sections[0]);
      for(const item of catalog.sections) renderRow(item);
      if (saved && bookProgress.bookFinished && saved === catalog.sections.at(-1)) {
        finished = true;
        status.textContent = "Book finished";
        showPlayAction("Replay book");
      }
      seek.before(status);
      player.prepend(heading, byId("audiobookAuthor"));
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
  status.textContent = "Playback failed · "+section.number+" · "+section.title+". Retry required.";
  showPlayAction("Retry chapter");
  renderTime();
}

function startPlayback() {
  if (pendingPlay) return pendingPlay.result;
  shell.claimPlayback();
  if (finished) {
    selectSection(catalog.sections[0],0);
    saveBookmark();
  }
  wantPlaying = true;
  endedHandled = false;
  showPlayAction("Pause");
  if (audio.ended || (duration > 0 && position >= duration)) {
    position = 0;
    audio.currentTime = 0;
    renderTime();
    saveBookmark();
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
  if(!finished) status.textContent="Paused";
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
  if (isActiveSource() && !audio.paused && audio.readyState < 3) status.textContent = "Buffering…";
});

audio.addEventListener("timeupdate", () => {
  if (!isActiveSource()) return;
  if (Number.isFinite(audio.currentTime)) {
    // Reflect native scrubbing immediately, but persist only committed seeks.
    const current = audio.currentTime;
    recordCurrent(current);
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
  bookProgress.chapters[section.id].finished=true;
  saveBookmark();
  finishPlay("cancelled");
  if (!advance) {
    showPlayAction("Play");
    status.textContent = "Chapter finished";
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
