import { knownDuration, mergeIntervals, chapterGroups, restoreProgress, chapterRecord, reconcileChapterProgress, timeSummary, rowProgress } from "./audiobook-progress.js?v=6";
import { SEED_EDITION, createAudiobookVoiceRouter, normalizeAudiobookText, parseAudiobookRequest, resolveAudiobookRequest } from "./teslamon-audiobook-command.js?v=6";
import { readAudiobookRecency, recordAudiobookPlay, observedAudiobookAdvance } from "./audiobook-recency.js";
import { createAudiobookProgressStore } from "./audiobook-storage.js?v=5";
const EDITIONS_URL = "/api/audiobooks/editions";
const SAVE_INTERVAL_MS = 4000;
const START_TIMEOUT_MS = 20000;
const STALL_TIMEOUT_MS = 12000;
const byId = (id) => document.getElementById(id);
const setText = (el,value) => { if(el.textContent!==value) el.textContent=value; };

const shell = window.YTStreamerAudiobookShell;
const audio = byId("audiobookAudio");
const back = byId("audiobookBack");
const status = byId("audiobookStatus");
const retry = byId("audiobookRetry");
const heading = byId("audiobooksHeading");
const editionView = byId("audiobookEdition");
const library = byId("audiobookLibrary");
const libraryHeading = byId("audiobookLibraryHeading");
const libraryStatus = byId("audiobookLibraryStatus");
const libraryPlayer = byId("audiobookLibraryPlayer");
const libraryFilter = byId("audiobookFilter");
const showLibraryButton = byId("audiobookShowLibrary");
const bookList = byId("audiobookBooks");
const bookDetails = byId("audiobookBookDetails");
const seekLimit = byId("audiobookSeekLimit");
const recovery = byId("audiobookRecovery");
const startOver = byId("audiobookStartOver");
const unavailableChapterMessage = "Your saved chapter is unavailable. Choose another chapter below. Your saved position is kept.";
const player = byId("audiobookPlayer");
const chapter = byId("audiobookChapter");
const progress = byId("audiobookProgress");
const elapsed = byId("audiobookElapsed");
const durationLabel = byId("audiobookDuration");
const playAction = byId("audiobookPlay");
const stopAfterChapter = byId("audiobookStopAfterChapter");
const seek = byId("audiobookSeek");
const track = seek.querySelector(".audiobook-seek-track");
const thumb = byId("audiobookThumb");
const preview = byId("audiobookPreview");
const previous = byId("audiobookPrevious");
const nextButton = byId("audiobookNext");
const rateSelect = byId("audiobookRate");
const RATE_KEY = "ytStreamerAudiobookRate";
const RATES = [0.75, 1, 1.25, 1.5, 2];
const progressStore = createAudiobookProgressStore();
const profileStorage = progressStore.getStorage();
let rate = 1;
try {
  const saved = Number(profileStorage.getItem(RATE_KEY));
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
let editions = [SEED_EDITION];
let registryReady = false;
let registryRequest;
const editionRequests = new Map();
let metadataRetry;
let browsedEdition;
let missingBookmark = false;
let viewRevision = 0;
let section;
let position = 0;
let duration = 0;
let loadedSection;
let loadedUrl;
let hasMetadata = false;
let restoreOffset = null;
let restoreSeekIssued = false;
let requestedSeek = null;
let stallTimer;
let playbackFailed = false;
let intent = 0;
let pendingPlay;
let blockedTarget;
let clockBaseline = null;
let clockConfirmed = false;
let lastClockAdvance = 0;
let voiceStartup;
let voiceRouter;
let saveTimer;
let openView = false;
let bookProgress;
const chapterRows = new Map();
const chapterList = byId("audiobookChapterList");
const rowsContainer = byId("audiobookChapterRows");

function updateStorageStatus() {
  const storageStatus = byId("audiobookStorageStatus");
  const { sessionOnly, message } = progressStore.getStatus();
  storageStatus.hidden = !sessionOnly;
  setText(storageStatus, message || "");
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
function claimProgress() {
  const { claimedAt, previousOwner } = progressStore.claimPlayback();
  if (previousOwner && previousOwner !== progressStore.sessionId) {
    const { modern, legacy } = progressStore.read(catalog);
    reconcileChapterProgress(bookProgress, restoreProgress(catalog, modern, legacy));
    for (const item of catalog.sections) renderRow(item);
  }
  return claimedAt;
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
  setText(ui.state,(active?"Current · ":"")+(item.enclosureUrl ? label : "Unavailable from LibriVox"));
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
      button.disabled = !item.enclosureUrl;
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
  if (!item.enclosureUrl) return;
  shell.beginPlaybackIntent();
  if (blockedTarget || pendingPlay || voiceStartup) yieldPlayback();
  voiceRouter?.clearChoice();
  if (item !== section || missingBookmark) {
    intent++;
    checkpoint();
    claimProgress();
    missingBookmark = false;
    selectSection(item);
    showPlayAction(position > 0 ? "Resume" : "Play");
    saveBookmark();
  }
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
    audio.seekable.length === 1 && audio.seekable.start(0) <= 0.1 &&
    audio.seekable.end(0) >= duration - 0.1;
}

function seekableAt(target) {
  for (let i = 0; i < audio.seekable.length; i++) {
    if (audio.seekable.start(i) <= target + 0.05 && audio.seekable.end(i) >= target - 0.05) return true;
  }
  return false;
}

function renderSeekLimit() {
  seekLimit.hidden = !isActiveSource() || !knownDuration(duration) || canSeek();
  setText(seekLimit, "The source does not currently support seeking across this chapter.");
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
  renderSeekLimit();
}

function neighbor(delta) {
  const index = catalog.sections.indexOf(section);
  for (let i = index + delta; i >= 0 && i < catalog.sections.length; i += delta) {
    if (catalog.sections[i].enclosureUrl) return catalog.sections[i];
  }
}

function renderNeighbors() {
  for (const [button, delta, label] of [[previous, -1, "Previous"], [nextButton, 1, "Next"]]) {
    const target = neighbor(delta);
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
  if (!audio.seeking && Math.abs(audio.currentTime - target) < 0.001) return;
  // Record ownership at the gesture, before a late seek completion can run.
  claimProgress();
  const wasFinished = finished || endedHandled;
  blockedTarget = undefined;
  finished = false;
  endedHandled = false;
  requestedSeek = target;
  audio.currentTime = target;
  if (wasFinished && !wantPlaying) {
    status.textContent = "Paused";
    showPlayAction(target > 0 ? "Resume" : "Play");
  }
  renderTime(target);
  scheduleStall();
}

function stepBy(delta) {
  if (!canSeek()) return;
  // currentTime is set synchronously even while a previous seek is pending.
  cancelGesture();
  commitSeek(audio.currentTime + delta);
}

function navigate(delta) {
  const target = neighbor(delta);
  if (!target) return;
  shell.beginPlaybackIntent();
  const playing = wantPlaying;
  voiceRouter?.clearChoice();
  intent++;
  checkpoint();
  claimProgress();
  missingBookmark = false;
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
  profileStorage.setItem(RATE_KEY, String(rate));
  updateStorageStatus();
  renderSummary(isActiveSource() ? audio.currentTime : position);
});

function saveBookmark() {
  if (!section || !bookProgress || missingBookmark) return;
  recordCurrent(position);
  bookProgress.activeSectionId=section.id;
  bookProgress.bookFinished=finished;
  const bookmark = { version: 1, editionId: catalog.edition.id, sectionId: section.id, position, ...(finished ? { finished: true } : {}) };
  bookProgress.legacyMirror=bookmark;
  progressStore.save({ modern: bookProgress, legacy: bookmark });
  updateStorageStatus();
  renderSummary(position);
}

function isSelectedResource() {
  return loadedSection && loadedSection === section && audio.currentSrc === loadedUrl;
}

function isActiveSource() {
  return isSelectedResource() && hasMetadata && audio.readyState >= 1;
}

function checkpoint() {
  if (!isActiveSource() || audio.error || audio.seeking || restoreOffset !== null || requestedSeek !== null ||
      !Number.isFinite(audio.currentTime)) return;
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
  attempt.signal?.removeEventListener("abort", attempt.abort);
  attempt.resolve({ status: result, ...attempt.target, ...(result==="playing"?{observedPosition:audio.currentTime}: {}) });
}

function showPlayAction(text = "Play") {
  playAction.textContent = text;
  playAction.hidden = false;
  playAction.disabled = missingBookmark || !section?.enclosureUrl;
  stopAfterChapter.disabled = playAction.disabled || finished;
  stopAfterChapter.setAttribute("aria-pressed", String(!!section && bookProgress?.stopAfterSectionId === section.id));
  audio.hidden = true;
}

function resetSource() {
  stopSaveTimer();
  clearStall();
  // Invalidate the old source before load() aborts its pending media events.
  hasMetadata = false;
  clockBaseline = null;
  clockConfirmed = false;
  restoreOffset = null;
  restoreSeekIssued = false;
  requestedSeek = null;
  loadedSection = undefined;
  loadedUrl = undefined;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}

function selectSection(next, offset = chapterRecord(bookProgress,next.id).position) {
  const old=section;
  if (old && old !== next) delete bookProgress.stopAfterSectionId;
  cancelGesture();
  wantPlaying = false;
  playbackFailed = false;
  recovery.hidden = true;
  startOver.hidden = true;
  blockedTarget = undefined;
  clockBaseline = null;
  clockConfirmed = false;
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
  showPlayer();
  player.scrollIntoView({ block: "start", inline: "nearest" });
}

function loadRegistry() {
  if (registryReady) return Promise.resolve(true);
  if (registryRequest) return registryRequest;
  registryRequest = (async () => {
    try {
      const response = await fetch(EDITIONS_URL, { cache: "no-store" });
      const data = response.ok ? await response.json() : null;
      if (!Array.isArray(data?.editions) || !data.editions.length) return false;
      editions = data.editions;
      registryReady = true;
      return true;
    } catch {
      return false;
    } finally {
      registryRequest = undefined;
    }
  })();
  return registryRequest;
}

function fetchEdition(id, refresh) {
  if (editionRequests.has(id)) return editionRequests.get(id);
  const key = id === SEED_EDITION.id ? "nietzsche-zarathustra" : id;
  const request = (async () => {
    try {
      const response = await fetch(EDITIONS_URL + "/" + encodeURIComponent(key) + (refresh ? "?refresh=1" : ""),
        { cache: "no-store" });
      if (!response.ok) throw new Error("Edition unavailable");
      const data = await response.json();
      if (data.edition?.id !== id || !data.sections?.length) throw new Error("Edition has no chapters");
      return data;
    } finally {
      editionRequests.delete(id);
    }
  })();
  editionRequests.set(id, request);
  return request;
}

function showPlayer() {
  library.hidden = true;
  editionView.hidden = !catalog;
  showLibraryButton.hidden = false;
  status.after(retry);
}

function applyEdition(data) {
  // Stop the old resource before changing the catalog used by bookmarks.
  if (loadedSection) resetSource();
  catalog = data;
  section = undefined;
  heading.textContent = catalog.edition.title;
  byId("audiobookAuthor").textContent = catalog.edition.author;
  const { modern, legacy: bookmark } = progressStore.read(catalog);
  bookProgress = restoreProgress(catalog, modern, bookmark);
  const saved = catalog.sections.find(item => item.id === bookProgress.activeSectionId && item.enclosureUrl);
  const fallback = catalog.sections.find(item => item.enclosureUrl) || catalog.sections[0];
  missingBookmark = !!bookProgress.unavailableSectionId || (!saved && !!(modern?.activeSectionId || bookmark?.sectionId));
  buildChapterList();
  selectSection(saved || fallback);
  for (const item of catalog.sections) renderRow(item);
  if (missingBookmark) {
    status.textContent = unavailableChapterMessage;
    showPlayAction("Choose a chapter");
    recovery.hidden = false;
  } else if (!fallback.enclosureUrl) {
    status.textContent = "LibriVox has no playable chapters for this edition.";
    recovery.hidden = false;
  } else if (saved && bookProgress.bookFinished && saved === catalog.sections.at(-1)) {
    finished = true;
    status.textContent = "Book finished";
    showPlayAction("Replay book");
  }
  seek.before(status);
  player.prepend(heading, byId("audiobookAuthor"));
  player.append(showLibraryButton);
  updateStorageStatus();
  showPlayer();
}

async function loadEdition(id, { refresh = false, current = () => true } = {}) {
  if (catalog?.edition.id === id && !refresh) return current();
  const selection = shell.playbackIntent;
  const expected = intent;
  const view = viewRevision;
  const stillCurrent = () => openView && intent === expected && viewRevision === view &&
    shell.isPlaybackIntentCurrent(selection) && current();
  retry.hidden = true;
  const inLibrary = !library.hidden;
  const notice = inLibrary ? libraryStatus : status;
  notice.textContent = "Loading audiobook…";
  try {
    const data = await fetchEdition(id, refresh);
    if (!stillCurrent()) return false;
    checkpoint();
    if (inLibrary) libraryStatus.textContent = "";
    applyEdition(data);
    return true;
  } catch {
    if (!stillCurrent()) return false;
    notice.textContent = "Couldn’t load audiobook chapters from LibriVox.";
    metadataRetry = () => loadEdition(id, { refresh, current: () => !inLibrary || browsedEdition?.id === id });
    retry.hidden = false;
    return false;
  }
}

function open() {
  shell.open();
  openView = true;
  void loadRegistry();
  if (catalog) {
    showPlayer();
    return Promise.resolve(true);
  }
  return loadEdition(SEED_EDITION.id);
}

function renderBooks() {
  const filter = normalizeAudiobookText(libraryFilter.value);
  const results = editions.filter(edition => normalizeAudiobookText(edition.title).includes(filter) ||
    normalizeAudiobookText(edition.author).includes(filter));
  bookList.replaceChildren();
  for (const edition of results) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "audiobook-card";
    button.dataset.editionId = edition.id;
    const title = document.createElement("span");
    title.className = "audiobook-row-title";
    title.textContent = edition.title;
    const author = document.createElement("span");
    author.className = "audiobook-reader";
    author.textContent = edition.author;
    button.append(title, author);
    button.addEventListener("click", () => {
      intent++;
      retry.hidden = true;
      browsedEdition = edition;
      bookDetails.hidden = false;
      byId("audiobookBookTitle").textContent = edition.title;
      byId("audiobookBookAuthor").textContent = edition.author;
      byId("audiobookBookTitle").focus();
    });
    bookList.append(button);
  }
  libraryStatus.textContent = results.length ? "" : "No audiobooks match your filter.";
}

function showLibraryView() {
  if (library.hidden) viewRevision++;
  library.hidden = false;
  editionView.hidden = true;
  showLibraryButton.hidden = true;
  if (!catalog) status.textContent = "";
  libraryPlayer.hidden = !catalog;
  libraryStatus.after(retry);
  retry.hidden = true;
  libraryHeading.focus();
  renderBooks();
}

function showLibraryLoadFailure() {
  libraryStatus.textContent = "Couldn’t load the full audiobook library.";
  metadataRetry = showLibrary;
  retry.hidden = false;
}

async function showLibrary() {
  showLibraryView();
  if (!registryReady) libraryStatus.textContent = "Loading audiobook library…";
  const view = viewRevision;
  const ready = await loadRegistry();
  if (!openView || library.hidden || viewRevision !== view) return;
  if (ready) renderBooks();
  else showLibraryLoadFailure();
}

libraryFilter.addEventListener("input", () => {
  browsedEdition = undefined;
  bookDetails.hidden = true;
  renderBooks();
});
showLibraryButton.addEventListener("click", () => void showLibrary());
libraryPlayer.addEventListener("click", () => {
  viewRevision++;
  showPlayer();
  revealPlayer();
  chapter.focus({ preventScroll: true });
});
byId("audiobookOpenBook").addEventListener("click", async () => {
  const selected = browsedEdition;
  if (!selected) return;
  const selection = shell.beginPlaybackIntent();
  if (catalog?.edition.id !== selected.id) {
    yieldPlayback();
    const ready = await loadEdition(selected.id, { current: () => browsedEdition === selected && !library.hidden });
    if (!ready || !shell.isPlaybackIntentCurrent(selection)) return;
  }
  showPlayer();
  revealPlayer();
  chapter.focus({ preventScroll: true });
});
byId("audiobookContinue").addEventListener("click", async () => {
  const selection = shell.beginPlaybackIntent();
  const expected = intent;
  const view = viewRevision;
  retry.hidden = true;
  if (!registryReady) libraryStatus.textContent = "Loading audiobook library…";
  const ready = await loadRegistry();
  if (!openView || library.hidden || intent !== expected || viewRevision !== view ||
      !shell.isPlaybackIntentCurrent(selection)) return;
  if (!ready) {
    showLibraryLoadFailure();
    return;
  }
  const choice = resolveAudiobookRequest({ kind: "generic" }, editions, voiceProgress);
  if (choice.status !== "resolved") {
    libraryStatus.textContent = choice.message;
    return;
  }
  void resumeVoiceEdition(choice.edition.id, { replay: choice.replay });
});

function failPlayback({ unsupportedSeek = false } = {}) {
  if (!loadedSection) return;
  wantPlaying = false;
  blockedTarget = undefined;
  cancelGesture();
  // No checkpoint here: an interrupted seek or a demuxer error may reset the clock.
  if (clockConfirmed) saveBookmark();
  finishPlay("error");
  resetSource();
  audio.currentTime = position;
  playbackFailed = true;
  status.textContent = unsupportedSeek ?
    "The source could not seek to this position. Retry or start the chapter from the beginning." :
    "Playback failed · "+section.number+" · "+section.title+". Retry required.";
  recovery.hidden = false;
  startOver.hidden = !unsupportedSeek;
  showPlayAction("Retry chapter");
  renderTime();
}

function clearStall() {
  clearTimeout(stallTimer);
  stallTimer = undefined;
}

function scheduleStall() {
  if (stallTimer || !loadedSection) return;
  stallTimer = setTimeout(() => {
    stallTimer = undefined;
    if (wantPlaying || requestedSeek !== null) {
      failPlayback({ unsupportedSeek: restoreOffset !== null && hasMetadata && !seekableAt(restoreOffset) });
    }
  }, STALL_TIMEOUT_MS);
}

function selectedTarget() {
  return { mediaId: "audiobook:"+catalog.edition.id+":"+section.id,
    editionId: catalog.edition.id, title: catalog.edition.title,
    sectionId: section.id, chapter: section.number+" · "+section.title, position, rate };
}
function mediaUrl(enclosure) {
  const url = new URL(enclosure);
  // Moonshine's isolated page needs CORS on each media redirect. Archive.org
  // serves the same published path with CORS after its initial www redirect.
  if (globalThis.crossOriginIsolated && url.hostname === "www.archive.org") url.hostname = "archive.org";
  return url.href;
}
function validVoice(context) {
  return !document.hidden && !context?.signal?.aborted && context?.isCurrent?.() !== false;
}
function startPlayback(context, { automatic = false } = {}) {
  if (context && !validVoice(context)) return Promise.resolve({status:"cancelled"});
  if (missingBookmark || !section?.enclosureUrl) return Promise.resolve({ status: "error" });
  if (pendingPlay) return pendingPlay.result;
  if (context && blockedTarget?.sectionId === section.id)
    return Promise.resolve({status:"blocked", ...blockedTarget});
  if (clockConfirmed && Date.now()-lastClockAdvance<2500 && isActiveSource() && !audio.paused && !audio.seeking && wantPlaying)
    return Promise.resolve({status:"already-playing", ...selectedTarget()});
  shell.claimPlayback();
  blockedTarget = undefined;
  if (finished) {
    selectSection(catalog.sections.find(item => item.enclosureUrl),0);
    saveBookmark();
  }
  wantPlaying = true;
  playbackFailed = false;
  recovery.hidden = true;
  clockConfirmed = false;
  clockBaseline = null;
  endedHandled = false;
  showPlayAction("Pause");
  if (audio.ended || (duration > 0 && position >= duration)) {
    position = 0;
    audio.currentTime = 0;
    renderTime();
    saveBookmark();
  }
  const alreadyStarted = isActiveSource() && !audio.paused;
  const attempt = { target: selectedTarget(), context, signal: context?.signal, automatic };
  attempt.result = new Promise((resolve) => { attempt.resolve = resolve; });
  pendingPlay = attempt;
  attempt.abort = () => { if (pendingPlay === attempt) yieldPlayback(); };
  attempt.signal?.addEventListener("abort",attempt.abort,{once:true});
  attempt.timer = setTimeout(() => {
    if (pendingPlay === attempt) {
      failPlayback({ unsupportedSeek: restoreOffset !== null && hasMetadata && !seekableAt(restoreOffset) });
    }
  }, START_TIMEOUT_MS);
  if (loadedSection !== section) {
    loadedSection = section;
    loadedUrl = mediaUrl(section.enclosureUrl);
    restoreOffset = position > 0 ? position : null;
    restoreSeekIssued = false;
    if (globalThis.crossOriginIsolated) audio.crossOrigin = "anonymous";
    audio.src = loadedUrl;
    audio.currentTime = position;
  }
  applyRate();
  if (audio.paused) status.textContent = "Loading chapter…";
  if (alreadyStarted) { clockBaseline = audio.seeking ? null : audio.currentTime; return attempt.result; }
  audio.play().catch((error) => {
    if (pendingPlay !== attempt) return;
    if (context && !validVoice(context)) { yieldPlayback(); return; }
    if (error.name === "NotAllowedError") {
      wantPlaying = false;
      blockedTarget = attempt.target;
      // The existing title, chapter and elapsed display identify this target.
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
  const selection = shell.beginPlaybackIntent();
  const ready = open();
  if (catalog) {
    revealPlayer();
    return startPlayback();
  }
  const expected = intent;
  return ready.then((ok) => {
    if (!openView || intent !== expected || !shell.isPlaybackIntentCurrent(selection)) return { status: "cancelled" };
    if (!ok) return { status: "error" };
    revealPlayer();
    return startPlayback();
  });
}

function voiceProgress(id) {
  const recent = readAudiobookRecency(profileStorage)[id];
  const { modern, legacy } = progressStore.peek(id);
  return {...recent, bookFinished: modern?.version === 2 ?
    !!modern.bookFinished : legacy?.finished && legacy.sectionId === id+"-80"};
}
async function resumeVoiceEdition(id,context) {
  if (!validVoice(context)) return {status:"cancelled"};
  const selection = shell.playbackIntent;
  if (catalog?.edition.id !== id || context.replay) yieldPlayback();
  shell.open();
  openView = true;
  if (!context.replay && blockedTarget?.editionId === id) {
    revealPlayer();
    return {status:"blocked",...blockedTarget};
  }
  const expected = intent;
  const current = () => openView && intent === expected && validVoice(context) && shell.isPlaybackIntentCurrent(selection);
  const request = {};
  voiceStartup = request;
  try {
    const ready = catalog?.edition.id === id || await loadEdition(id, { current });
    if (!current()) return {status:"cancelled"};
    if (!ready) return {status:"error"};
    if (context.replay) {
      const first = catalog.sections.find(item => item.enclosureUrl);
      if (!first) return { status: "error" };
      checkpoint();
      missingBookmark = false;
      selectSection(first,0);
    } else if (!wantPlaying) {
      const { modern, legacy } = progressStore.read(catalog);
      const latest = restoreProgress(catalog, modern, legacy);
      if ((modern || legacy) && (latest.activeSectionId !== section.id ||
          Math.abs(chapterRecord(latest, section.id).position - position) > 0.5)) {
        applyEdition(catalog);
      }
    }
    revealPlayer();
    return await startPlayback(context);
  } finally {
    if (voiceStartup === request) voiceStartup = undefined;
  }
}
voiceRouter = createAudiobookVoiceRouter({
  editions:()=>editions, progress:voiceProgress, resume:resumeVoiceEdition
});

function yieldPlayback({capture=false, preserveChapterStop=false}={}) {
  // A blocked gesture remains pending across another voice capture. New
  // selections, explicit pause and navigation invalidate it instead.
  if (capture && blockedTarget && !pendingPlay) return;
  intent++;
  voiceStartup = undefined;
  if (!capture) voiceRouter?.clearChoice();
  blockedTarget = undefined;
  wantPlaying = false;
  clockBaseline = null;
  clockConfirmed = false;
  cancelGesture();
  if (!capture && !preserveChapterStop && bookProgress?.stopAfterSectionId) {
    delete bookProgress.stopAfterSectionId;
    saveBookmark();
    stopAfterChapter.setAttribute("aria-pressed", "false");
  }
  if (!loadedSection) return;
  checkpoint();
  const wasPending = !!pendingPlay;
  finishPlay("cancelled");
  stopSaveTimer();
  if (requestedSeek === null) clearStall();
  audio.pause();
  if (wasPending) {
    resetSource();
    audio.currentTime = position;
  }
  showPlayAction(finished ? "Replay book" : "Play");
  if(!finished) status.textContent="Paused";
}

function close() {
  openView = false;
  yieldPlayback();
}

function restorePosition() {
  if (restoreOffset === null || audio.seeking || !seekableAt(restoreOffset)) return;
  if (Math.abs(audio.currentTime - restoreOffset) <= 0.5) {
    restoreOffset = null;
    clearStall();
    if (!audio.paused) clockBaseline = audio.currentTime;
  } else if (!restoreSeekIssued) {
    restoreSeekIssued = true;
    audio.currentTime = restoreOffset;
  }
}

audio.addEventListener("loadedmetadata", () => {
  if (!isSelectedResource() || audio.readyState < 1) return;
  if (Number.isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;
  position = clampTime(position);
  if (restoreOffset !== null) restoreOffset = position;
  hasMetadata = true;
  restorePosition();
  applyRate();
  renderTime();
});

audio.addEventListener("play", () => {
  // Native controls can also start playback after a pause.
  if (!wantPlaying || loadedSection !== section) { audio.pause(); return; }
  if (pendingPlay?.context && !validVoice(pendingPlay.context)) { yieldPlayback(); return; }
  shell.claimPlayback();
});

audio.addEventListener("playing", () => {
  if (!isActiveSource() || audio.paused) return;
  if (!wantPlaying || (pendingPlay?.context && !validVoice(pendingPlay.context))) { yieldPlayback(); return; }
  showPlayAction("Pause");
  clockBaseline = audio.seeking ? null : audio.currentTime;
  if (clockConfirmed && !pendingPlay) status.textContent = "Playing";
  if (!saveTimer) saveTimer = setInterval(checkpoint, SAVE_INTERVAL_MS);
});

audio.addEventListener("waiting", () => {
  if (!isSelectedResource() || (!wantPlaying && requestedSeek === null) || audio.readyState >= 3) return;
  status.textContent = "Buffering…";
  scheduleStall();
});

audio.addEventListener("stalled", () => {
  if (!isSelectedResource() || (!wantPlaying && requestedSeek === null)) return;
  // A stalled background fetch is harmless while buffered playback advances.
  if (audio.readyState < 3 || audio.seeking || restoreOffset !== null) {
    status.textContent = "Connection stalled · waiting for audio…";
    scheduleStall();
  }
});

audio.addEventListener("timeupdate", () => {
  if (!isActiveSource()) return;
  if (restoreOffset !== null) {
    restorePosition();
    if (restoreOffset !== null) return;
  }
  if (Number.isFinite(audio.currentTime)) {
    // Reflect native scrubbing immediately, but persist only committed seeks.
    const current = audio.currentTime;
    if (!audio.seeking && requestedSeek === null) {
      if (clockConfirmed) position = current;
      recordCurrent(current);
    }
    renderTime(current);
  }
  if (!wantPlaying || audio.paused || audio.seeking || requestedSeek !== null) return;
  if (pendingPlay?.context && !validVoice(pendingPlay.context)) { yieldPlayback(); return; }
  if (observedAudiobookAdvance({baseline:clockBaseline,current:audio.currentTime,
    paused:audio.paused,seeking:audio.seeking,played:audio.played})) {
    lastClockAdvance = Date.now();
    clearStall();
    if (!clockConfirmed) {
      clockConfirmed = true;
      // Auto-advance keeps the previous session's fence. It must not acquire
      // ownership from a different tab that the listener started meanwhile.
      if (!pendingPlay?.automatic) {
        const playedAt = claimProgress();
        recordAudiobookPlay(profileStorage,catalog.edition.id,section.id,rate,playedAt);
      }
      position = audio.currentTime;
      saveBookmark();
    }
    setText(status, "Playing");
    finishPlay("playing");
  }
  clockBaseline = audio.currentTime;
});

audio.addEventListener("seeking", () => {
  if (isActiveSource() && audio.seeking) { clockBaseline = null; lastClockAdvance = 0; }
});

audio.addEventListener("seeked", () => {
  if (!isActiveSource() || audio.seeking) return;
  if (restoreOffset !== null) {
    restorePosition();
    if (restoreOffset !== null) return;
  }
  if (requestedSeek !== null && Math.abs(audio.currentTime - requestedSeek) > 1) {
    failPlayback({ unsupportedSeek: true });
    return;
  }
  requestedSeek = null;
  clearStall();
  checkpoint();
  if (!audio.paused) clockBaseline = audio.currentTime;
});

audio.addEventListener("pause", () => {
  if (!isActiveSource() || !audio.paused || audio.ended || audio.error || playbackFailed) return;
  wantPlaying = false;
  clockBaseline = null;
  clockConfirmed = false;
  stopSaveTimer();
  // A pending seek still needs its own recovery deadline after a pause.
  if (requestedSeek === null) clearStall();
  checkpoint();
  finishPlay("cancelled");
  showPlayAction("Play");
  status.textContent = "Paused";
});

audio.addEventListener("ended", () => {
  if (!isActiveSource() || !audio.ended || endedHandled) return;
  endedHandled = true;
  const advance = wantPlaying;
  const stopHere = bookProgress.stopAfterSectionId === section.id;
  delete bookProgress.stopAfterSectionId;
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
  const next = neighbor(1);
  if (next) {
    selectSection(next);
    saveBookmark();
    if (stopHere) status.textContent = "Stopped after the previous chapter.";
    else void startPlayback(undefined, { automatic: true });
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
    if (!isActiveSource()) return;
    if (restoreOffset !== null) restorePosition();
    renderTime(restoreOffset ?? audio.currentTime);
  });
}
audio.addEventListener("error", () => {
  if (isSelectedResource() && audio.error) failPlayback();
});

back.addEventListener("click", () => shell.back());
retry.addEventListener("click", () => void metadataRetry?.());
byId("audiobookRefresh").addEventListener("click", () => {
  yieldPlayback({ preserveChapterStop: true });
  void loadEdition(catalog.edition.id, { refresh: true });
});
startOver.addEventListener("click", () => {
  shell.beginPlaybackIntent();
  position = 0;
  audio.currentTime = 0;
  void startPlayback();
});
playAction.addEventListener("click", () => {
  if (wantPlaying) {
    shell.beginPlaybackIntent();
    yieldPlayback({ preserveChapterStop: true });
    status.textContent = "Paused";
  } else void resume();
});
stopAfterChapter.addEventListener("click", () => {
  if (stopAfterChapter.disabled) return;
  claimProgress();
  const enabled = bookProgress.stopAfterSectionId !== section.id;
  if (enabled) bookProgress.stopAfterSectionId = section.id;
  else delete bookProgress.stopAfterSectionId;
  stopAfterChapter.setAttribute("aria-pressed", String(enabled));
  saveBookmark();
});
window.addEventListener("pagehide", () => {
  checkpoint();
  if (voiceStartup || pendingPlay?.context || blockedTarget) yieldPlayback({ preserveChapterStop: true });
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    checkpoint();
    if (voiceStartup || pendingPlay?.context) yieldPlayback({ preserveChapterStop: true });
    voiceRouter.clearChoice();
  }
});

window.YTStreamerAudiobooks = {
  open, resume, close, yieldPlayback,
  pauseForVoice:()=>yieldPlayback({capture:true}),
  async matchesVoice(text) {
    if (voiceRouter.matches(text)) return true;
    await loadRegistry();
    return voiceRouter.matches(text);
  },
  clearVoiceChoice:()=>voiceRouter.clearChoice(),
  async voice(text, context) {
    if (!validVoice(context)) return { status: "cancelled" };
    const generic = parseAudiobookRequest(text, editions)?.kind === "generic";
    const selection = shell.beginPlaybackIntent();
    const expected = intent;
    const view = viewRevision;
    const ready = await loadRegistry();
    if (!validVoice(context) || intent !== expected || viewRevision !== view ||
        !shell.isPlaybackIntentCurrent(selection)) return { status: "cancelled" };
    if (generic && !ready) {
      voiceRouter.clearChoice();
      shell.open();
      openView = true;
      if (library.hidden) showLibraryView();
      showLibraryLoadFailure();
      return { status: "library-unavailable" };
    }
    return voiceRouter.run(text, context);
  },
  active:()=>openView && !!section,
};
