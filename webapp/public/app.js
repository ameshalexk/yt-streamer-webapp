// YT Streamer SPA. Vanilla JS, no build step. Talks to the same-origin API.
"use strict";

const $ = (s) => document.querySelector(s);
const api = {
  async parse(r) {
    if (r.status === 204) return null;
    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      const looksHtml = /^\s*</.test(text) || /html/i.test(r.headers.get("content-type") || "");
      throw new Error(looksHtml
        ? "Backend route is not active yet. Restart the Node webapp so the new API routes load."
        : "Backend returned a non-JSON response.");
    }
    if (!r.ok) {
      const error = new Error(data?.error || r.statusText);
      error.status = r.status;
      throw error;
    }
    return data;
  },
  async get(p, options = {}) {
    const data = await this.parse(await fetch(p, options));
    if (p.startsWith("/api/youtube/info?url=")) {
      try { rememberStreamStoryboard(new URL(p, location.origin).searchParams.get("url"), data); } catch {}
    }
    return data;
  },
  async send(method, p, body) {
    const r = await fetch(p, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return this.parse(r);
  },
  post(p, b) { return this.send("POST", p, b); },
  patch(p, b) { return this.send("PATCH", p, b); },
  del(p) { return this.send("DELETE", p); },
};

function reportPlaybackEvent(event, detail = {}) {
  const payload = {
    event,
    ...detail,
    userAgent: navigator.userAgent,
  };
  try {
    fetch("/api/playback-event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

// Retain a bounded snapshot while playback is still active, so intermittent
// buffer starvation can be diagnosed without requiring the viewer to press Stop.
let lastPlaybackBufferSample = { attempt: null, at: 0 };

function reportPeriodicPlaybackSample({ attempt, method, label, streamUrl, stats }) {
  if (!currentAttempt(attempt) || playbackPaused || document.hidden) return;
  if (!stats || !["playing", "buffering"].includes(stats.state)) return;
  if (!Number.isFinite(stats.renderedFrames) || stats.renderedFrames < 1) return;
  const now = Date.now();
  if (lastPlaybackBufferSample.attempt === attempt && now - lastPlaybackBufferSample.at < 15000) return;
  lastPlaybackBufferSample = { attempt, at: now };
  reportPlaybackEvent("playback_buffer_sample", {
    label,
    streamUrl,
    message: method,
    reason: streamQualitySelection || "auto",
    stats: streamQualitySelection === AUTO_STREAM_QUALITY_ID && stats.adaptiveEligible !== false
      ? { ...stats, ...autoQualityController?.getTelemetry() } : stats,
  });
}

const state = {
  playlists: [],
  selectedPlaylistId: null,
  playingItemId: null,
  mode: "watch",
  savedDrawerOpen: false,
  downloadsDrawerOpen: false,
  manageSaved: false,
  lastSavedPlaylistId: null,
  legacyItems: [],
  legacyPlayingId: null,
  legacyPlaylists: [],
  selectedLegacyPlaylistId: null,
  legacyPlaylistVideos: [],
  apneDaily: { today: "", shows: [], loading: false, pollTimer: null, pageByShow: {}, expandedByShow: {}, progressByKey: {}, progressReady: false },
  youtubeAuth: null,
  recommendations: [],
  recommendationCategory: "all",
  recommendationVisibleCount: 25,
  recommendationsLoadedAt: null,
  recommendedPlayingId: null,
  youtubeSearchResults: [],
  youtubeSearchQuery: "",
  youtubeSearchLoading: false,
  youtubeSearchPlayingId: null,
  youtubeSearchError: "",
  browseYoutubePanel: "search",
  youtubeHistory: [],
  youtubeHistoryLoaded: false,
  youtubeHistoryLoading: false,
  youtubeHistoryPlayingId: null,
  youtubeHistoryError: "",
  youtubeSearchDownloads: {},
  recommendationDownloads: {},
  recommendationPrepared: {},
  desktopSources: null,
  savedEmbeds: [],
  savedEmbedsLoaded: false,
  browserHistory: [],
  browserHistoryLoaded: false,
  browserHistoryLoading: false,
};

const FPS_OPTIONS = [
  { value: "5", label: "5" },
  { value: "8", label: "8" },
  { value: "12", label: "12" },
  { value: "15", label: "15" },
  { value: "20", label: "20", risky: true },
  { value: "24", label: "24", risky: true },
  { value: "30", label: "30", risky: true },
  { value: "45", label: "45", risky: true },
  { value: "60", label: "60", risky: true },
];

const DEFAULT_STREAM_SETTINGS = {
  height: "480",
  fps: "24",
  quality: "7",
};

const STREAM_QUALITY_PROFILE_KEY = "ytStreamerQualityProfileV2";
const STREAM_QUALITY_SWITCH_DELAY_MS = 140;
const STREAM_QUALITY_PROFILES = Object.freeze({
  low: Object.freeze({ id: "low", label: "Low", height: "360", fps: "12", quality: "12" }),
  medium: Object.freeze({ id: "medium", label: "Medium", height: "480", fps: "15", quality: "7" }),
  high: Object.freeze({ id: "high", label: "High", height: "480", fps: "24", quality: "4" }),
});

const AUTO_STREAM_QUALITY_ID = "auto";
const AUTO_STREAM_INITIAL_TIER = "high";
const autoQualityController = window.YtAutoQuality?.AutoQualityController
  ? new window.YtAutoQuality.AutoQualityController()
  : null;
let audiobookPreviousMode = "watch";
let audiobookClaimingPlayback = false;
let mediaSelectionEpoch = 0;
let streamQualitySelection = null;

const DESKTOP_AUDIO_KEY = "ytStreamerDesktopAudio";
const DESKTOP_AUDIO_NAME_KEY = "ytStreamerDesktopAudioName";
const DESKTOP_FEATURE_VISIBLE = false;
const EMBED_FEATURE_VISIBLE = false;
const BROWSER_AUDIO_KEY = "ytStreamerBrowserAudio";
const BROWSER_AUDIO_NAME_KEY = "ytStreamerBrowserAudioName";
const BROWSER_AUDIO_FORMAT_KEY = "ytStreamerBrowserAudioFormatV3";
const BROWSER_AUDIO_BITRATE_KEY = "ytStreamerBrowserAudioBitrateV3";
const BROWSER_AUDIO_DEFAULT_KEY = "ytStreamerBrowserAudioDefaultV3";
const BROWSER_AUDIO_CAPTURE_KEY = "ytStreamerBrowserAudioCaptureV3";
const BROWSER_QUALITY_KEY = "ytStreamerBrowserMjpegQuality";
const DESKTOP_INPUT_TOKEN_KEY = "ytStreamerDesktopInputToken";
const SAVED_EMBEDS_KEY = "ytStreamerSavedEmbeds";
const THEME_KEY = "ytStreamerTheme";
const AUTOPLAY_KEY = "ytStreamerAutoplay";
const WATCH_HISTORY_LIMIT = 300;
const RECOMMENDATION_PAGE_SIZE = 25;
const DEFAULT_EMBED_CODE = `<iframe title="Argentina vs Algeria Player" marginheight="0" marginwidth="0" src="https://embed.st/embed/admin/ppv-argentina-vs-algeria/1" scrolling="no" allowfullscreen="yes" allow="encrypted-media; picture-in-picture;" width="100%" height="100%" frameborder="0"></iframe>`;
// One production browser-audio path: process-scoped Core Tap -> raw PCM -> Web Audio.
const BROWSER_AUDIO_FORMATS = ["auto"];
const BROWSER_AUDIO_BITRATES = ["128"];
const DEFAULT_BROWSER_AUDIO_FORMAT = "auto";
const BROWSER_AUDIO_CAPTURE_MODES = ["core-tap"];
const DEFAULT_BROWSER_AUDIO_CAPTURE = "core-tap";
const TOAST_OK_DURATION_MS = 3200;
const SESSION_POLL_MS = 10000;

// ---- UI helpers ----
function hideToast() {
  const t = $("#toast");
  if (!t) return;
  clearTimeout(toast._t);
  toast._t = null;
  t.hidden = true;
}

function toast(msg, bad = false) {
  const t = $("#toast");
  const text = document.createElement("span");
  const close = document.createElement("button");
  text.className = "toast-message";
  text.textContent = msg;
  close.className = "toast-close";
  close.type = "button";
  close.setAttribute("aria-label", "Dismiss message");
  close.textContent = "×";
  close.onclick = hideToast;
  t.replaceChildren(text, close);
  t.className = "toast" + (bad ? " bad" : " ok");
  t.setAttribute("role", bad ? "alert" : "status");
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = bad ? null : setTimeout(hideToast, TOAST_OK_DURATION_MS);
}

function applyTheme(theme, persist = true) {
  const day = theme === "day";
  if (day) document.documentElement.dataset.theme = "day";
  else delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = day ? "light" : "dark";
  const button = $("#themeToggleBtn");
  if (button) {
    const nextLabel = day ? "Night" : "Day";
    button.querySelector(".theme-toggle-icon").textContent = day ? "☾" : "☀";
    button.querySelector(".theme-toggle-label").textContent = nextLabel;
    button.setAttribute("aria-label", `Switch to ${nextLabel.toLowerCase()} mode`);
    button.title = `Switch to ${nextLabel.toLowerCase()} mode`;
  }
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.content = day ? "#f4f6f8" : "#0b0d10";
  if (persist) {
    try { localStorage.setItem(THEME_KEY, day ? "day" : "night"); } catch {}
  }
}

function initTheme() {
  let savedTheme = "night";
  try { savedTheme = localStorage.getItem(THEME_KEY) || "night"; } catch {}
  applyTheme(savedTheme, false);
}
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function fmtDur(sec) {
  if (!sec || sec < 0) return "";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return (h ? h + ":" : "") + String(m).padStart(h ? 2 : 1, "0") + ":" + String(s).padStart(2, "0");
}
function cleanCountryName(name, code) {
  return String(name || code || "Unknown").replace(/\s*\([A-Z]{2}\)\s*$/i, "").trim() || "Unknown";
}
function itemCategory(it) { return it.meta?.category || it.meta?.group || "Other"; }
function isCountryChannelPlaylist(p) { return p?.meta?.kind === "channel-country"; }
function channelPlaylistSub(p) {
  if (!isCountryChannelPlaylist(p)) return `${p.items.length} item${p.items.length === 1 ? "" : "s"}`;
  const categories = new Set(p.items.map(itemCategory).filter(Boolean));
  return `${p.items.length} channel${p.items.length === 1 ? "" : "s"} · ${categories.size} categor${categories.size === 1 ? "y" : "ies"}`;
}
function categorySort(a, b) {
  const pinned = ["news", "movies"];
  const ar = pinned.indexOf(String(a || "").toLowerCase());
  const br = pinned.indexOf(String(b || "").toLowerCase());
  return (ar < 0 ? 99 : ar) - (br < 0 ? 99 : br) || String(a || "").localeCompare(String(b || ""));
}

let modalReturnFocus = null;
let modalDismissLocked = false;
function closeModal() {
  const backdrop = $("#modalBackdrop");
  if (backdrop.hidden) return;
  if (modalDismissLocked) return;
  backdrop.hidden = true;
  $("#modal").innerHTML = "";
  $("#modal").removeAttribute("aria-labelledby");
  $("#app").inert = false;
  document.body.classList.remove("modal-open");
  $("#restartMenuBtn")?.setAttribute("aria-expanded", "false");
  const returnFocus = modalReturnFocus;
  modalReturnFocus = null;
  if (returnFocus?.isConnected && typeof returnFocus.focus === "function") returnFocus.focus();
}
function openModal(html, { locked = false } = {}) {
  const backdrop = $("#modalBackdrop");
  const modal = $("#modal");
  if (backdrop.hidden) modalReturnFocus = document.activeElement;
  modalDismissLocked = locked;
  modal.innerHTML = html;
  const title = modal.querySelector("h3");
  if (title) {
    title.id ||= "modalTitle";
    modal.setAttribute("aria-labelledby", title.id);
  } else {
    modal.removeAttribute("aria-labelledby");
  }
  backdrop.hidden = false;
  $("#app").inert = true;
  document.body.classList.add("modal-open");
  requestAnimationFrame(() => {
    const target = modal.querySelector("[autofocus], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])");
    (target || modal).focus();
  });
}
$("#modalBackdrop").addEventListener("click", (e) => { if (e.target.id === "modalBackdrop") closeModal(); });
$("#modal").addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const focusable = [...$("#modal").querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex='-1'])")]
    .filter((element) => !element.hidden && element.getClientRects().length);
  if (!focusable.length) {
    e.preventDefault();
    $("#modal").focus();
    return;
  }
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("#modalBackdrop").hidden) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  closeModal();
}, true);

function isMobileMode() { return window.matchMedia("(max-width: 900px)").matches; }

function setPanelHidden(el, hidden) {
  if (!el) return;
  el.hidden = hidden;
  el.inert = hidden;
  el.setAttribute("aria-hidden", hidden ? "true" : "false");
}

function syncSavedDrawer() {
  if (watchAccordion) {
    if (state.savedDrawerOpen) setWatchSection("saved", { reveal: true });
    else if (watchAccordion.open === "saved") setWatchSection(null);
    return;
  }
  const drawer = $("#playlistDrawer");
  const backdrop = $("#savedDrawerBackdrop");
  const open = state.mode === "browse" && state.savedDrawerOpen;
  drawer.classList.toggle("open", open);
  drawer.inert = !open;
  drawer.setAttribute("aria-hidden", open ? "false" : "true");
  backdrop.hidden = !open;
}

function setSavedDrawerOpen(open) {
  state.savedDrawerOpen = Boolean(open);
  syncSavedDrawer();
}

function syncDownloadsDrawer() {
  if (watchAccordion) {
    if (state.downloadsDrawerOpen) setWatchSection("downloads", { reveal: true });
    else if (watchAccordion.open === "downloads") setWatchSection(null);
    return;
  }
  const drawer = $("#downloadsDrawer");
  const backdrop = $("#downloadsDrawerBackdrop");
  const open = state.mode === "library" && state.downloadsDrawerOpen;
  drawer.classList.toggle("open", open);
  drawer.inert = !open;
  drawer.setAttribute("aria-hidden", open ? "false" : "true");
  backdrop.hidden = !open;
}

function setDownloadsDrawerOpen(open) {
  state.downloadsDrawerOpen = Boolean(open);
  syncDownloadsDrawer();
}

function setMobileNavOpen(open) {
  const menu = $("#modeTabs");
  const toggle = $("#menuToggle");
  if (!menu || !toggle) return;
  const nextOpen = Boolean(open) && isMobileMode();
  menu.classList.toggle("open", nextOpen);
  toggle.setAttribute("aria-expanded", nextOpen ? "true" : "false");
  toggle.setAttribute("aria-label", nextOpen ? "Close navigation" : "Open navigation");
}

function screenIsPlaying() {
  return Boolean($("#screen")?.classList.contains("playing"));
}

// New playback must bring the player into view on narrow screens, regardless
// of whether the video was chosen in Browse, Recs, Library, or APNE. This is
// deliberately NOT called during seek/retry/quality changes: those must not
// steal the user's scroll position while browsing.
let mobilePlayerRevealPending = false;
let mobilePlayerRevealToken = 0;
function scheduleMobilePlayerReveal() {
  if (!isMobileMode() || isScreenFullscreen()) return;
  mobilePlayerRevealPending = true;
  ++mobilePlayerRevealToken;
  setPlayerDropdownOpen(true);
  requestAnimationFrame(maybeRevealMobilePlayer);
}
function maybeRevealMobilePlayer() {
  if (!mobilePlayerRevealPending || !isMobileMode() || !screenIsPlaying() || isScreenFullscreen()) return;
  const screen = $("#screen");
  if (!screen || !screen.getClientRects().length) return;
  const token = mobilePlayerRevealToken;
  mobilePlayerRevealPending = false;
  setPlayerDropdownOpen(true);
  setPlayerQualityPanelOpen(false);
  // Let the video replace its placeholders before scrolling. scrollIntoView
  // scrolls the correct ancestor in both Classic and the watch accordion.
  const reveal = () => {
    if (token !== mobilePlayerRevealToken || !screen.isConnected || !screenIsPlaying() || !isMobileMode()) return;
    screen.scrollIntoView({ block: "start", inline: "nearest", behavior: "auto" });
  };
  requestAnimationFrame(reveal);
  // The New UI, iOS dynamic address bar, and watch disclosures can finish
  // laying out after the first frame. Correct a shifted player once only.
  setTimeout(() => {
    if (token !== mobilePlayerRevealToken || !screen.isConnected || !screenIsPlaying()) return;
    const rect = screen.getBoundingClientRect();
    if (rect.top < -24 || rect.top > Math.max(40, window.innerHeight * 0.35)) reveal();
  }, 150);
}
function installMobilePlayerReveal() {
  const screen = $("#screen");
  if (!screen || screen.dataset.mobileRevealInstalled) return;
  screen.dataset.mobileRevealInstalled = "true";
  new MutationObserver(maybeRevealMobilePlayer).observe(screen, {
    attributes: true, attributeFilter: ["class"],
  });
}

function setPlayerDropdownOpen(open) {
  const player = $(".player");
  const button = $("#playerDropdownBtn");
  const expanded = Boolean(open);
  if (player) player.classList.toggle("player-collapsed", !expanded);
  if (button) {
    button.textContent = expanded ? "Hide Player" : "Show Player";
    button.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
}

function syncPlayerDropdownForMode(mode) {
  if (mode === "watch") {
    setPlayerDropdownOpen(true);
    return;
  }
  setPlayerDropdownOpen(!isMobileMode() || screenIsPlaying());
}

function setMode(mode) {
  setPlayerQualityPanelOpen(false);
  if (mode === "embed" && !EMBED_FEATURE_VISIBLE) mode = "watch";
  const previousMode = state.mode;
  if (previousMode === "audiobooks" && mode !== previousMode) window.YTStreamerAudiobooks?.close();
  state.mode = mode;
  setMobileNavOpen(false);
  if (mode !== "browse") state.savedDrawerOpen = false;
  if (mode !== "library") state.downloadsDrawerOpen = false;
  if (mode !== "apne" && state.apneDaily.pollTimer) { clearTimeout(state.apneDaily.pollTimer); state.apneDaily.pollTimer = null; }
  const layout = $("#layout");
  layout.classList.toggle("mode-watch", mode === "watch");
  layout.classList.toggle("mode-browse", mode === "browse");
  layout.classList.toggle("mode-recommended", mode === "recommended");
  layout.classList.toggle("mode-desktop", mode === "desktop");
  layout.classList.toggle("mode-browser", mode === "browser");
  layout.classList.toggle("mode-embed", mode === "embed");
  layout.classList.toggle("mode-library", mode === "library");
  layout.classList.toggle("mode-apne", mode === "apne");
  layout.classList.toggle("mode-audiobooks", mode === "audiobooks");
  setPanelHidden($("#audiobooksView"), mode !== "audiobooks");
  document.querySelectorAll(".mode-tab").forEach((tab) => {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle("active", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  });
  setPanelHidden($("#channelsView"), mode !== "browse");
  setPanelHidden($("#recommendationsView"), mode !== "recommended");
  setPanelHidden($("#desktopView"), mode !== "desktop");
  setPanelHidden($("#browserView"), mode !== "browser");
  setPanelHidden($("#embedView"), mode !== "embed");
  setPanelHidden($("#legacyLibraryView"), mode !== "library");
  setPanelHidden($("#apneDailyView"), mode !== "apne");
  syncSavedDrawer();
  syncDownloadsDrawer();
  const player = $(".player");
  player.inert = false;
  player.setAttribute("aria-hidden", "false");
  syncPlayerDropdownForMode(mode);
  syncWatchMode(mode, previousMode);
}

function closePlaylistDrawer() {
  setSavedDrawerOpen(false);
}
function revealDrawerItems() {
  if (!isMobileMode()) return;
  const itemsHead = $("#itemsTitle");
  if (!itemsHead) return;
  requestAnimationFrame(() => {
    itemsHead.scrollIntoView({ block: "start", behavior: "smooth" });
    $("#itemList").scrollTop = 0;
  });
}

function openSavedPlaylist(playlistId) {
  if (playlistId) state.selectedPlaylistId = playlistId;
  if (state.mode !== "browse") openChannels();
  setSavedDrawerOpen(true);
  renderPlaylists();
  renderItems();
  revealDrawerItems();
}

function showAttemptedUrl(url) {
  const input = $("#quickUrl");
  if (input && url) input.value = String(url).trim();
}

function bindTap(container, handler) {
  let suppressClickUntil = 0;
  container.addEventListener("pointerup", (e) => {
    if (e.pointerType === "mouse") return;
    suppressClickUntil = Date.now() + 750;
    handler(e);
  });
  container.addEventListener("click", (e) => {
    if (Date.now() < suppressClickUntil) return;
    handler(e);
  });
}

// ---- Health ----
async function pingHealth() {
  try {
    const h = await api.get("/api/health");
    $("#status").textContent = `online · ${h.activeStreams} stream${h.activeStreams === 1 ? "" : "s"}`;
    $("#status").className = "status ok";
  } catch {
    $("#status").textContent = "offline";
    $("#status").className = "status bad";
  }
}

// ---- Playlists ----
async function loadPlaylists() {
  state.playlists = await api.get("/api/playlists");
  renderPlaylists();
  const visible = visibleSavedPlaylists();
  if (!state.selectedPlaylistId && visible.length) selectPlaylist(visible[0].id);
  else if (state.selectedPlaylistId && !visible.some((playlist) => playlist.id === state.selectedPlaylistId)) {
    state.selectedPlaylistId = visible[0]?.id || null;
    renderItems();
  } else renderItems();
  refreshChannelSavedStates();
}

function isDownloadedVideosPlaylist(playlist) {
  return playlist?.meta?.kind === "downloaded-files";
}

function visibleSavedPlaylists() {
  return state.playlists.filter((playlist) => !isDownloadedVideosPlaylist(playlist));
}

function downloadedLocalItems() {
  return state.playlists
    .filter(isDownloadedVideosPlaylist)
    .flatMap((playlist) => playlist.items || [])
    .filter((item) => item.type === "file");
}

function renderPlaylists() {
  const ul = $("#playlistList");
  const playlists = visibleSavedPlaylists();
  if (!playlists.length) {
    ul.innerHTML = `<li class="empty saved-empty">No playlists yet.
      <button class="btn" type="button">Create playlist</button>
    </li>`;
    ul.querySelector("button").onclick = modalNewPlaylist;
    return;
  }
  ul.innerHTML = playlists.map((p) => `
    <li data-id="${p.id}" class="${p.id === state.selectedPlaylistId ? "active" : ""}">
      <div class="meta">
        <div class="title">${esc(p.name)}</div>
        <div class="sub">${esc(channelPlaylistSub(p))}</div>
      </div>
      <div class="row-actions manage-only">
        <button class="icon-btn" data-act="rename" title="Rename">✎</button>
        <button class="icon-btn danger" data-act="delPlaylist" title="Delete">🗑</button>
      </div>
    </li>`).join("");
}

function selectPlaylist(id) {
  state.selectedPlaylistId = id;
  renderPlaylists();
  renderItems();
  revealDrawerItems();
}

function currentPlaylist() { return state.playlists.find((p) => p.id === state.selectedPlaylistId) || null; }

// ---- Items ----
function itemRowHtml(it) {
  const category = isCountryChannelPlaylist(currentPlaylist()) ? `${esc(itemCategory(it))} · ` : "";
  return `<li data-id="${it.id}" class="${it.id === state.playingItemId ? "active" : ""}">
    <span class="badge ${it.type}">${it.type}</span>
    <div class="meta">
      <div class="title">${esc(it.title)}</div>
      <div class="sub">${category}${it.meta?.duration ? fmtDur(it.meta.duration) + " · " : ""}${esc((it.url || "").slice(0, 60))}</div>
    </div>
    <div class="row-actions manage-only">
      <button class="icon-btn danger" data-act="delItem" title="Remove">🗑</button>
    </div>
  </li>`;
}

function renderItems() {
  const p = currentPlaylist();
  $("#addItemBtn").disabled = !p;
  $("#itemsTitle").textContent = p ? p.name : "Select a playlist";
  const ul = $("#itemList");
  if (!p) { ul.innerHTML = `<div class="empty">Pick a playlist on the left.</div>`; return; }
  if (!p.items.length) {
    ul.innerHTML = `<li class="empty saved-empty">This playlist is empty.
      <button class="btn" type="button">Add to playlist</button>
    </li>`;
    ul.querySelector("button").onclick = modalAddItem;
    return;
  }
  if (!isCountryChannelPlaylist(p)) {
    ul.innerHTML = p.items.map(itemRowHtml).join("");
    return;
  }
  const byCategory = p.items.reduce((acc, it) => {
    const category = itemCategory(it);
    if (!acc.has(category)) acc.set(category, []);
    acc.get(category).push(it);
    return acc;
  }, new Map());
  ul.innerHTML = [...byCategory.keys()].sort(categorySort).map((category) => {
    const items = byCategory.get(category);
    return `<li class="category-header" role="presentation">
      <div class="meta"><div class="title">${esc(category)}</div><div class="sub">${items.length} channel${items.length === 1 ? "" : "s"}</div></div>
    </li>` + items.map(itemRowHtml).join("");
  }).join("");
}

function setManageSaved(enabled) {
  state.manageSaved = enabled;
  const panel = $("#playlistDrawer");
  const btn = $("#manageSavedBtn");
  panel.classList.toggle("manage", enabled);
  btn.textContent = enabled ? "Done" : "Manage";
  btn.setAttribute("aria-pressed", enabled ? "true" : "false");
}

// ---- Player ----
function timestampValue(startAt) {
  const n = Number(startAt);
  return Number.isFinite(n) && n > 0 ? Math.max(0, n) : 0;
}

function streamQuery(startAt = 0) {
  const p = new URLSearchParams({
    height: $("#ctlHeight").value,
    fps: $("#ctlFps").value,
    quality: $("#ctlQuality").value,
    _: Date.now(), // cache-bust so re-play restarts ffmpeg
  });
  const timestamp = timestampValue(startAt);
  if (timestamp) p.set("timestamp", String(Math.floor(timestamp * 1000) / 1000));
  return p.toString();
}

function audioQuery(startAt = 0) {
  const p = new URLSearchParams({ _: Date.now(), height: $("#ctlHeight").value });
  const timestamp = timestampValue(startAt);
  if (timestamp) p.set("timestamp", String(Math.floor(timestamp * 1000) / 1000));
  return p.toString();
}

let soundOn = true;
let replayFn = null;     // rebuilds the current stream with the latest control values
let mpegtsPlayer = null; // active mpegts.js player instance
let hlsAudioPlayer = null; // active hls.js player for audio-only Browser capture
let browserPcmAudio = null; // low-latency Browser capture via Web Audio
let browserPcmSharedContext = null; // unlocked by the user's Open Chrome gesture
let activeCompat = null; // active MJPEG + audio fallback URLs
let preserveBufferedCanvasUntilFrame = false;
let preserveBufferedCanvasReplayFn = null;
const YOUTUBE_PLAYBACK_METHOD_KEY = "ytStreamerYoutubePlaybackMethod";
const YOUTUBE_PLAYBACK_RATE_KEY = "ytStreamerYoutubePlaybackRate";
const YOUTUBE_PLAYBACK_RATES = [1, 1.25, 1.5, 2, 3, 4];
// JXL must be explicitly opted into on each page visit, never restored from storage.
const BUFFER_LAB_FLAG_KEY = "ytStreamerBufferLabV1";
let bufferLabEnabled = localStorage.getItem(BUFFER_LAB_FLAG_KEY) === "1";
let youtubePlaybackMethod = ["mjpeg", "webcodecs"].includes(localStorage.getItem(YOUTUBE_PLAYBACK_METHOD_KEY))
  ? localStorage.getItem(YOUTUBE_PLAYBACK_METHOD_KEY) : "mjpeg";
// One-shot transfer to video-first MJPEG when browser policy blocks Web Audio
// during a hands-free WebCodecs start. Never persist this fallback as a choice.
let pendingWebAudioFallbackUrl = null;
function isBlockedWebAudioStartup(error) {
  const name = String(error?.name || "");
  const message = String(error?.message || error || "");
  return name === "NotAllowedError"
    || /AudioContext (?:resume timed out|did not enter running state)/i.test(message);
}
// Only instantiated after an explicit JXL Experimental button press.
let jxlWasmDecoder = null;
let jxlModeSelectionTicket = 0;
const JXL_PROBE_FIXTURE = "/wpPBgATCAEAKAFnEygBAFChMsq4wcu5ni8/dFhM27jO0FbbFpYkioxjk3QCh5ACOzJmzBhjxswYg+eMMcZkSCk/AMDBOHQRBGzjP6/zLAR4hJUkAA==";
function releaseJxlWasmDecoder() {
  const decoder = jxlWasmDecoder;
  jxlWasmDecoder = null;
  try { decoder?.close(); } catch {}
}
let youtubePlaybackRate = (() => {
  const saved = Number(localStorage.getItem(YOUTUBE_PLAYBACK_RATE_KEY));
  return YOUTUBE_PLAYBACK_RATES.includes(saved) ? saved : 1;
})();
let cyberdashModulePromise = null;
let cyberdashModule = null;
let cyberdashPlayer = null;
let activeYoutubeSourceUrl = "";
let diagnosticsStats = null;
let diagnosticsMethod = null;
let diagnosticsError = null;
let diagnosticsQualityReason = null;

function playbackDiagnosticsSnapshot() {
  const screen = $("#screen");
  const playing = Boolean(screen?.classList.contains("playing"));
  const method = !playing ? (diagnosticsError ? diagnosticsMethod : null)
    : screen?.classList.contains("cyberdash-mode") ? "webcodecs"
    : screen?.classList.contains("mjpeg-buffered-mode") && activeCompat?.frameFormat === "jxl" ? "jxl"
    : screen?.classList.contains("mjpeg-buffered-mode") || screen?.classList.contains("mjpeg-mode") ? "mjpeg"
    : screen?.classList.contains("video-mode") ? "native" : diagnosticsMethod;
  const state = diagnosticsError ? "error"
    : !playing ? "idle" : playbackPaused ? "paused"
    : diagnosticsStats?.state || (screen?.classList.contains("loading") ? "buffering" : "playing");
  const audioStatus = !playing ? "idle"
    : !soundOn ? "muted" : activeCompat?.audioStatus || "source";
  const sourceManaged = playing && !qualityProfilesAvailableForCurrentMode();
  const mediaAudio = $("#audio");
  const audioBufferedEnd = (() => {
    try { return mediaAudio.buffered.length ? Number(mediaAudio.buffered.end(mediaAudio.buffered.length - 1).toFixed(3)) : 0; }
    catch { return 0; }
  })();
  const audioBufferedSeconds = Math.max(0, audioBufferedEnd - Number(mediaAudio.currentTime || 0));
  const stats = diagnosticsStats ? { ...diagnosticsStats,
    ...(playing && streamQualitySelection === AUTO_STREAM_QUALITY_ID && diagnosticsStats.adaptiveEligible !== false
      && ["mjpeg", "webcodecs"].includes(diagnosticsStats.transport) ? autoQualityController?.getTelemetry() : {}),
    audioMediaReadyState: Number(mediaAudio.readyState || 0),
    audioMediaNetworkState: Number(mediaAudio.networkState || 0),
    audioMediaPaused: Boolean(mediaAudio.paused),
    audioMediaTimeSec: Number((mediaAudio.currentTime || 0).toFixed(3)),
    audioBufferedSeconds: Number(audioBufferedSeconds.toFixed(3)),
    audioLoadElapsedMs: activeCompat?.audioLoadStartedAt ? Math.max(0, Date.now() - activeCompat.audioLoadStartedAt) : 0,
    audioErrorCode: Number(mediaAudio.error?.code || 0),
  } : null;
  return { method, state, audioStatus, quality: sourceManaged ? "source" : streamQualitySelection,
    stats: diagnosticsError ? null : stats,
    qualityReason: sourceManaged ? null : diagnosticsQualityReason, errorCategory: diagnosticsError };
}

function refreshPlaybackDiagnostics() {
  const panel = $("#playbackDiagnostics");
  if (!panel?.open || !window.PlaybackDiagnostics) return;
  window.PlaybackDiagnostics.render($("#playbackDiagnosticsContent"), playbackDiagnosticsSnapshot());
}

function initPlaybackDiagnostics() {
  const panel = $("#playbackDiagnostics");
  const copy = $("#playbackDiagnosticsCopy");
  const status = $("#playbackDiagnosticsCopyStatus");
  if (!panel || !copy || !status || !window.PlaybackDiagnostics) return;
  panel.addEventListener("toggle", refreshPlaybackDiagnostics);
  copy.addEventListener("click", async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(window.PlaybackDiagnostics.report(playbackDiagnosticsSnapshot()));
      status.textContent = "Report copied.";
    } catch {
      status.textContent = "Copy unavailable in this browser.";
    }
  });
  setInterval(refreshPlaybackDiagnostics, 1000);
}

function updateActivePlaybackStatus() {
  const codec = $("#activePlaybackCodec");
  const audioInfo = $("#activePlaybackAudio");
  const retry = $("#playerRetryAudioBtn");
  if (!codec || !audioInfo) return;
  const screen = $("#screen");
  const playing = Boolean(screen?.classList.contains("playing"));
  // These labels describe the renderer that is actually running. The selected
  // radio buttons describe only the preferred mode for a subsequent request.
  const actual = screen?.classList.contains("cyberdash-mode")
    ? "WebCodecs · H.264"
    : activeCompat?.frameFormat === "jxl" && screen?.classList.contains("mjpeg-buffered-mode")
      ? (activeCompat?.decodeEngine === "wasm" ? "JPEG XL · WebAssembly" : "JPEG XL · native JXL")
      : screen?.classList.contains("mjpeg-buffered-mode")
        ? "MJPEG · JPEG frames"
        : screen?.classList.contains("mjpeg-mode")
          ? "MJPEG · Browser image player"
          : screen?.classList.contains("video-mode")
            ? "Native video player"
            : null;
  const preference = {mjpeg: "MJPEG", webcodecs: "WebCodecs", jxl: "JXL Experimental"}[youtubePlaybackMethod] || "MJPEG";
  const videoState = playing
    ? (screen?.classList.contains("loading") ? "Loading" : "Playing")
    : "Not playing";
  const codecText = actual ? videoState + ": " + actual : videoState + " · Selected: " + preference;
  if (codec.textContent !== codecText) codec.textContent = codecText;
  // The blue selection is a preference; the green outline identifies the
  // actual running renderer, including when a fallback changed the output.
  const outputMethod = screen?.classList.contains("cyberdash-mode") ? "webcodecs"
    : activeCompat?.frameFormat === "jxl" && screen?.classList.contains("mjpeg-buffered-mode") ? "jxl"
    : screen?.classList.contains("mjpeg-buffered-mode") || screen?.classList.contains("mjpeg-mode") ? "mjpeg" : null;
  document.querySelectorAll("[data-playback-method]").forEach((button) => {
    const isOutput = playing && outputMethod === button.dataset.playbackMethod;
    button.classList.toggle("is-rendering", isOutput);
    button.dataset.output = isOutput ? "active" : "inactive";
  });
  const status = playing
    ? (!soundOn ? "muted" : activeCompat?.audioStatus || (actual ? "source" : "idle"))
    : "idle";
  const audioText = status === "synced" ? "Audio: synchronized"
    : status === "ready" ? "Audio: preparing"
    : status === "starting" ? "Audio: connecting"
    : status === "retrying" ? "Audio: reconnecting automatically"
    : status === "gesture-required" ? "Audio: tap to start"
    : status === "silent" ? "Audio: unavailable · video clock (silent)"
    : status === "muted" ? "Audio: muted"
    : status === "source" ? "Audio: source-managed"
    : "Audio: idle";
  if (audioInfo.textContent !== audioText) audioInfo.textContent = audioText;
  audioInfo.dataset.state = status;
  if (retry) {
    retry.hidden = !(playing && ["silent", "gesture-required"].includes(status)
      && typeof activeCompat?.repairAudio === "function");
    retry.textContent = status === "gesture-required" ? "Tap to start audio" : "Retry audio";
    retry.setAttribute("aria-label", status === "gesture-required" ? "Tap to start audio" : "Retry audio");
  }
}

function renderBufferLabToggle() {
  const toggle = document.querySelector("#bufferLabToggle");
  if (!toggle) return;
  toggle.checked = bufferLabEnabled;
  toggle.disabled = youtubePlaybackMethod !== "webcodecs";
  toggle.title = toggle.disabled
    ? "Select WebCodecs to enable experimental buffering"
    : "Experimental: bounded compressed look-ahead and conservative decoder backpressure";
}

function renderYoutubePlaybackMethod() {
  renderBufferLabToggle();
  document.querySelectorAll("[data-playback-method]").forEach((button) => {
    const active = button.dataset.playbackMethod === youtubePlaybackMethod;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
  });
  renderYoutubePlaybackRate();
  updateActivePlaybackStatus();
}

function renderYoutubePlaybackRate() {
  const select = $("#playbackSpeedSelect");
  if (!select) return;
  select.value = String(youtubePlaybackRate);
  const webcodecs = youtubePlaybackMethod === "webcodecs";
  select.disabled = !webcodecs;
  select.title = webcodecs ? "WebCodecs playback speed" : "Speed control is available with WebCodecs";
  const control = select.closest(".playback-speed-control");
  control?.classList.toggle("disabled", !webcodecs);
}

async function ensureCyberdashModule() {
  if (cyberdashModule) return cyberdashModule;
  if (!cyberdashModulePromise) {
    cyberdashModulePromise = import("/cyberdash-embedded.mjs?v=20261105-fast-quality-v3-bufferlab1")
      .then((module) => {
        cyberdashModule = module;
        return module;
      });
  }
  return cyberdashModulePromise;
}

async function stopCyberdashPlayback(options = {}) {
  const player = cyberdashPlayer;
  cyberdashPlayer = null;
  if (player) {
    try { await player.stop(options); } catch {}
  }
}

function adaptiveCyberdashFps(baseFps, playbackRate = youtubePlaybackRate, automatic = false) {
  const base = Number.isFinite(Number(baseFps)) ? Math.max(5, Math.min(30, Number(baseFps))) : 24;
  const rate = Number.isFinite(Number(playbackRate)) ? Math.max(1, Number(playbackRate)) : 1;
  if (rate <= 1) return Math.round(base);

  // The decoder consumes source frames at the playback rate. Preserve each
  // tier's source cadence through 2×, then cap its wall-time frame load.
  if (automatic) return Math.max(5, Math.floor(Math.min(base, base * 2 / rate)));

  // YouTube-style fast playback keeps the source's frame cadence instead of
  // throwing most frames away first. Our MJPEG-oriented low FPS setting can be
  // 12-15 fps, so raise WebCodecs to at least 24 fps when sped up and to 30 fps
  // at 2x+, while keeping the Tesla-safe 30 fps source cap.
  const minimumFastFps = rate >= 2 ? 30 : 24;
  return Math.min(30, Math.max(minimumFastFps, Math.round(base * rate)));
}

function currentCyberdashSettings() {
  const selectedHeight = Number.parseInt($("#ctlHeight")?.value || "0", 10);
  const selectedFps = Number.parseInt($("#ctlFps")?.value || "24", 10);
  const baseFps = Number.isFinite(selectedFps) ? Math.max(5, Math.min(30, selectedFps)) : 24;
  return {
    height: Number.isFinite(selectedHeight) ? Math.max(0, selectedHeight) : 0,
    baseFps,
    fps: adaptiveCyberdashFps(baseFps, youtubePlaybackRate, streamQualitySelection === AUTO_STREAM_QUALITY_ID),
  };
}

function cyberdashSettingsLabel(settings = currentCyberdashSettings()) {
  const height = settings.height > 0 ? `${settings.height}p` : "Source";
  const adaptive = settings.fps !== settings.baseFps ? ` · adaptive from ${settings.baseFps}` : "";
  return `${height} · ${settings.fps}fps${adaptive}`;
}

let pendingPlaybackMethodRestore = null;

function maybeRestorePlaybackAfterMethodSwitch(attempt) {
  const pending = pendingPlaybackMethodRestore;
  if (!pending) return;
  if (replayFn !== pending.replay) {
    pendingPlaybackMethodRestore = null;
    return;
  }
  if (attempt < pending.minAttempt || !currentAttempt(attempt)) return;
  pendingPlaybackMethodRestore = null;
  requestAnimationFrame(() => {
    if (currentAttempt(attempt) && replayFn === pending.replay && !playbackPaused) pausePlayback();
  });
}
let audioPrompted = false;
let playbackPaused = false;
let pausedResumeAt = 0;
let desktopStreamActive = false;
let desktopHlsSessionId = null;
let desktopAudioHlsSessionId = null;
let desktopAudioHlsStopBase = "/api/desktop/audio-hls";
let desktopInputStatus = null;
let desktopInputActive = false;
let desktopInputPointerId = null;
let desktopInputLastMoveAt = 0;
let desktopInputLastErrorAt = 0;
let browserSessionId = null;
let browserStreamActive = false;
let realChromeActive = false;
let browserInputActive = false;
let browserInputPointerId = null;
let browserInputLastMoveAt = 0;
let browserInputLastErrorAt = 0;
let browserInputStartX = 0;
let browserInputStartY = 0;
let browserInputLastX = 0;
let browserInputLastY = 0;
let browserInputTouchScroll = false;
let browserInputTouchMoved = false;
let browserInputMouseDragging = false;
let browserInputStartEvent = null;
let browserInputQueue = Promise.resolve();
let browserInputPendingMotion = null;
let browserInputPendingScroll = null;
let browserFullscreenTapAt = 0;
let browserFullscreenTapX = 0;
let browserFullscreenTapY = 0;
let browserSettingsTimer = null;
let browserSettingsInFlight = false;
let browserSettingsPending = false;
let browserSettingsOpen = false;
let browserViewport = { width: 1280, height: 720 };
let browserKeyboardFocusTimer = null;
let browserKeyboardSyncing = false;
let browserKeyboardLastValue = "";
let browserSessionPollLastTotal = null;
let browserAudioRetryTimer = null;
let youtubeAuthPairingTimer = null;
const DESKTOP_ZOOM_MIN = 1;
const DESKTOP_ZOOM_MAX = 4;
const DESKTOP_ZOOM_STEP = 0.25;
const BROWSER_ZOOM_MIN = 1;
const BROWSER_ZOOM_MAX = 4;
const BROWSER_ZOOM_STEP = 0.25;
// Tesla touch coordinates can jitter several CSS pixels even during an intentional tap.
// Keep taps forgiving while still handing deliberate movement to remote scrolling.
const BROWSER_TOUCH_SCROLL_THRESHOLD_PX = 18;
const desktopZoom = {
  scale: 1,
  panX: 0,
  panY: 0,
  panPointerId: null,
  panLastX: 0,
  panLastY: 0,
};
const browserZoom = {
  scale: 1,
  panX: 0,
  panY: 0,
  pointers: new Map(),
  pinching: false,
  pinchStartDistance: 0,
  pinchStartScale: 1,
  pinchLastCenterX: 0,
  pinchLastCenterY: 0,
};

function setDesktopStreamActive(active) {
  desktopStreamActive = Boolean(active);
  document.body.classList.toggle("desktop-streaming", desktopStreamActive);
}

function setBrowserStreamActive(active) {
  browserStreamActive = Boolean(active);
  document.body.classList.toggle("browser-streaming", browserStreamActive);
  if (!browserStreamActive) {
    browserSettingsOpen = false;
    hideBrowserKeyboard();
  }
  renderBrowserInputUi();
  renderBrowserZoomUi();
}

let syntheticFullscreen = false;
let fullscreenRequestSerial = 0;
let fullscreenExitRequested = false;
let expandedFromTeslaMon = false;
let activeEmbedCode = "";
let activeEmbedHeight = "";
let streamAttempt = 0;
let streamWarnTimer = null;
let streamFailTimer = null;
let streamWatchdog = null;
let restreamTimer = null;
let qualitySwitchTimer = null;
let qualitySwitchGeneration = 0;
let pendingQualityRestore = null;
let queuedAutoQuality = null;
let recoveryReplay = null;
let failedRecoveryPosition = null;
let awaitingRecoveredFrame = null;

function cancelAutoQualityTransition(outcome = "canceled") {
  if (queuedAutoQuality) {
    clearTimeout(qualitySwitchTimer);
    qualitySwitchTimer = null;
    autoQualityController?.cancelSwitch(queuedAutoQuality.decision);
    queuedAutoQuality = null;
  }
  if (pendingQualityRestore?.adaptive) finishAutoQualityTransition(outcome);
}

function finishAutoQualityTransition(outcome, attempt = streamAttempt) {
  const pending = pendingQualityRestore;
  if (!pending?.adaptive || (outcome === "playing" && (!currentAttempt(attempt)
      || attempt < pending.minAttempt || replayFn !== pending.replay))) return;
  pendingQualityRestore = null;
  reportPlaybackEvent("auto_quality_transition", {
    reason: pending.decision.reason,
    message: pending.decision.from + "->" + pending.decision.to + "; " + outcome,
    stats: { ...autoQualityController.getTelemetry(),
      switchInterruptionMs: Math.round(performance.now() - pending.startedAt) },
  });
  if (outcome === "failed" && pending.replay === replayFn && streamQualitySelection === AUTO_STREAM_QUALITY_ID) {
    autoQualityController.rejectSwitch(pending.decision);
    applyQualityProfileSettings(pending.decision.from, { selection: AUTO_STREAM_QUALITY_ID });
  }
  if (outcome === "playing" && pending.pause && !playbackPaused) {
    requestAnimationFrame(() => { if (currentAttempt(attempt) && !playbackPaused) pausePlayback(); });
  }
}

function noteRecoveredFrame(attempt) {
  const pending = awaitingRecoveredFrame;
  if (!pending || !currentAttempt(attempt) || attempt <= pending.previousAttempt || pending.replay !== replayFn) return;
  awaitingRecoveredFrame = null;
  reportPlaybackEvent("recovery_playing", { reason: pending.reason, message: String(pending.number) });
}
let autoplayEnabled = localStorage.getItem(AUTOPLAY_KEY) === "true";
let autoplayContext = null;
let autoplayAdvancing = false;
let fullscreenOverlayHideTimer = null;
const FULLSCREEN_OVERLAY_HIDE_MS = 5000;
const SLOW_BUFFER_STARTUP_SUGGEST_MS = 20000;
const SLOW_BUFFER_REBUFFER_SUGGEST_MS = 12000;
const SLOW_BUFFER_REPEAT_REBUFFER_SUGGEST_MS = 6000;
const SLOW_BUFFER_SYNC_SUGGEST_MS = 4000;
const SLOW_BUFFER_SUGGESTION_VISIBLE_MS = 10000;
const SLOW_BUFFER_SUGGESTION_MAX_PER_VIDEO = 3;
const SLOW_BUFFER_PROFILE = { height: "360", fps: "15", quality: "5" };
const ADAPTIVE_BUFFER_PROFILE_KEY = "ytStreamerAdaptiveBufferV2";
const ADAPTIVE_BUFFER_PROFILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ADAPTIVE_BUFFER_PROFILES = Object.freeze({
  fast: Object.freeze({ id: "fast", startupSeconds: 2, rebufferSeconds: 1.25, maxQueueSeconds: 4 }),
  balanced: Object.freeze({ id: "balanced", startupSeconds: 3, rebufferSeconds: 1.5, maxQueueSeconds: 5 }),
  resilient: Object.freeze({ id: "resilient", startupSeconds: 4, rebufferSeconds: 2, maxQueueSeconds: 6 }),
});
let slowBufferSuggestTimer = null;
let slowBufferCountdownTimer = null;
let slowBufferAutoHideTimer = null;
let slowBufferSuggestionShownAttempt = -1;
let slowBufferSuggestionScope = { key: "", count: 0, stopped: false };
let playbackStartupTraceSeq = 0;

function readAdaptiveBufferState() {
  try {
    const raw = JSON.parse(localStorage.getItem(ADAPTIVE_BUFFER_PROFILE_KEY) || "null");
    const tier = raw?.tier;
    const updatedAt = Number(raw?.updatedAt || 0);
    if (!ADAPTIVE_BUFFER_PROFILES[tier] || !updatedAt || Date.now() - updatedAt > ADAPTIVE_BUFFER_PROFILE_MAX_AGE_MS) {
      return { tier: "balanced", fastStreak: 0, updatedAt: Date.now() };
    }
    return { tier, fastStreak: Math.max(0, Math.min(3, Number(raw.fastStreak) || 0)), updatedAt };
  } catch {
    return { tier: "balanced", fastStreak: 0, updatedAt: Date.now() };
  }
}

function adaptiveBufferPolicy() {
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID && autoQualityController?.enabled) {
    const policy = autoQualityController.getBufferPolicy();
    return { ...policy, learnedTier: `auto-${autoQualityController.tier}` };
  }
  const state = readAdaptiveBufferState();
  return { ...ADAPTIVE_BUFFER_PROFILES[state.tier], learnedTier: state.tier };
}

function saveAdaptiveBufferState(state) {
  try {
    localStorage.setItem(ADAPTIVE_BUFFER_PROFILE_KEY, JSON.stringify({
      tier: ADAPTIVE_BUFFER_PROFILES[state?.tier] ? state.tier : "balanced",
      fastStreak: Math.max(0, Math.min(3, Number(state?.fastStreak) || 0)),
      updatedAt: Date.now(),
    }));
  } catch {}
}

function evaluateAdaptiveBufferSample(stats = {}) {
  const fps = Math.max(1, Number(stats.fps || 24));
  const renderedFps = Number(stats.renderedFps);
  const avgDecodeMs = Number(stats.averageDecodeMs);
  const frameBudgetMs = 1000 / fps;
  const rendered = Math.max(0, Number(stats.renderedFrames || 0));
  const dropped = Math.max(0, Number(stats.droppedFrames || 0));
  const dropRatio = dropped / Math.max(1, rendered + dropped);
  const driftMs = Math.abs(Number(stats.lastAvDriftMs || 0));
  const rebufferCount = Math.max(0, Number(stats.rebufferCount || 0));
  const renderRatio = Number.isFinite(renderedFps) ? renderedFps / fps : 0;
  const slow = rebufferCount > 0 || dropRatio > 0.05
    || (Number.isFinite(renderedFps) && renderRatio < 0.88)
    || (Number.isFinite(avgDecodeMs) && avgDecodeMs > frameBudgetMs * 0.75)
    || driftMs > 180;
  if (slow) return { grade: "slow", renderRatio, dropRatio, driftMs, frameBudgetMs };
  const fast = Number.isFinite(renderedFps) && renderRatio >= 0.97 && dropRatio < 0.01
    && (!Number.isFinite(avgDecodeMs) || avgDecodeMs <= frameBudgetMs * 0.45)
    && driftMs <= 100;
  return { grade: fast ? "fast" : "balanced", renderRatio, dropRatio, driftMs, frameBudgetMs };
}

function learnAdaptiveBufferProfile(stats, { force = false } = {}) {
  const fps = Math.max(1, Number(stats?.fps || 24));
  const renderedFrames = Math.max(0, Number(stats?.renderedFrames || 0));
  if (!force && renderedFrames < fps * 8) return null;
  const sample = evaluateAdaptiveBufferSample(stats);
  const previous = readAdaptiveBufferState();
  let nextTier = previous.tier;
  let fastStreak = previous.fastStreak;
  if (sample.grade === "slow") {
    nextTier = "resilient";
    fastStreak = 0;
  } else if (sample.grade === "fast") {
    fastStreak = Math.min(3, fastStreak + 1);
    if (fastStreak >= 2) nextTier = "fast";
    else if (nextTier === "resilient") nextTier = "balanced";
  } else {
    fastStreak = 0;
    nextTier = "balanced";
  }
  const changed = nextTier !== previous.tier || fastStreak !== previous.fastStreak;
  if (changed) saveAdaptiveBufferState({ tier: nextTier, fastStreak });
  return { ...sample, previousTier: previous.tier, nextTier, fastStreak, changed };
}

function beginPlaybackStartupTrace(kind, item = {}) {
  const trace = {
    id: ++playbackStartupTraceSeq,
    kind: String(kind || "play"),
    label: item.title || "Video",
    streamUrl: item.url || "",
    clickAt: performance.now(),
    playerStartedAt: null,
  };
  reportPlaybackEvent("play_click", {
    label: trace.label,
    streamUrl: trace.streamUrl,
    timing: { traceId: String(trace.id), kind: trace.kind, clickMs: 0 },
  });
  return trace;
}

function playbackStartupTiming(trace, stats = null) {
  if (!trace) return {};
  const out = { traceId: String(trace.id), kind: trace.kind };
  const playerOffset = Number.isFinite(trace.playerStartedAt) ? Math.max(0, trace.playerStartedAt - trace.clickAt) : 0;
  out.clickToPlayerMs = playerOffset;
  const mapping = {
    responseStartMs: "clickToResponseMs",
    firstByteMs: "clickToFirstByteMs",
    firstFrameReceivedMs: "clickToFirstFrameReceivedMs",
    firstFrameDecodedMs: "clickToFirstFrameDecodedMs",
    firstPictureMs: "clickToFirstPictureMs",
    bufferReadyMs: "clickToBufferReadyMs",
    audioReadyMs: "clickToAudioReadyMs",
    audioStartMs: "clickToAudioStartMs",
    firstRenderedMs: "clickToFirstRenderedMs",
    startupMs: "clickToPlayingMs",
  };
  for (const [source, target] of Object.entries(mapping)) {
    const raw = stats?.[source];
    if (raw == null) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) out[target] = playerOffset + value;
  }
  if (stats?.serverResolveMs != null && Number.isFinite(Number(stats.serverResolveMs))) out.serverResolveMs = Number(stats.serverResolveMs);
  if (stats?.serverFirstOutputMs != null && Number.isFinite(Number(stats.serverFirstOutputMs))) out.serverFirstOutputMs = Number(stats.serverFirstOutputMs);
  if (stats?.ffmpegFirstOutputMs != null && Number.isFinite(Number(stats.ffmpegFirstOutputMs))) out.ffmpegFirstOutputMs = Number(stats.ffmpegFirstOutputMs);
  if (stats?.resolveCache) out.resolveCache = String(stats.resolveCache);
  return out;
}

function applyLateVodDuration(duration) {
  const value = Number(duration || 0);
  if (!Number.isFinite(value) || value <= 0 || streamSeek.isLive) return;
  streamSeek.duration = value;
  streamSeek.seekable = true;
  streamSeek.showUnavailable = false;
  updateStreamSeekUi();
  if (!streamSeek.timer && $("#screen")?.classList.contains("playing")) startStreamSeekTimer();
}

function bufferedSlowdownDiagnosis(stats = null, reason = "buffering") {
  const s = stats || {};
  if (reason === "audio") return { kind: "audio", title: "Audio is buffering", detail: "Video quality will not fix an audio-only stall." };
  const targetFps = Math.max(1, Number(s.fps || 0));
  const receiveFps = Number(s.receiveFps);
  const renderedFps = Number(s.renderedFps);
  const queueSeconds = Number(s.queueSeconds || 0);
  const maxQueueSeconds = Number(s.maxQueueSeconds || 0);
  const driftMs = Math.abs(Number(s.lastAvDriftMs || 0));
  const dropped = Number(s.droppedFrames || 0);

  const enoughRenderedHistory = Number(s.renderedFrames || 0) >= Math.max(8, targetFps * 2);
  const rendererBehind = dropped > 0
    || (enoughRenderedHistory && Number.isFinite(renderedFps) && renderedFps < targetFps * 0.8 && queueSeconds >= Math.max(2, maxQueueSeconds * 0.65))
    || (driftMs > 220 && queueSeconds > 1.5);
  if (rendererBehind) {
    return {
      kind: "renderer",
      title: "This device is falling behind",
      detail: "Video frames are arriving, but rendering cannot keep up. Try Low for smoother real-time playback.",
    };
  }

  const producerSlow = Number.isFinite(receiveFps)
    && receiveFps < targetFps * 0.8
    && queueSeconds < Math.max(2, maxQueueSeconds * 0.4);
  if (producerSlow || s.queueTrend === "shrinking") {
    return {
      kind: "network",
      title: "Video delivery is too slow",
      detail: "The buffer is not refilling fast enough. Try Low to reduce video demand.",
    };
  }

  return {
    kind: reason === "syncing" ? "sync" : "buffering",
    title: reason === "syncing" ? "Video is catching up" : "Buffering is very slow",
    detail: "Try Low to reduce video demand while keeping normal playback speed.",
  };
}

const streamSeek = {
  seekable: false,
  isLive: false,
  showUnavailable: false,
  duration: 0,
  startAt: 0,
  timer: null,
  liveAtMs: 0,
};

// Sprite metadata is reused across quality switches and seek-triggered restarts.
// Images are fetched directly by the browser only while the user previews a time.
const seekPreview = {
  source: "",
  storyboard: null,
  metadataCache: new Map(),
  pendingSource: "",
  showing: false,
  dragging: false,
  time: 0,
};

function rememberStreamStoryboard(url, info) {
  const id = youtubeIdFromUrl(url);
  if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !info || info.id !== id) return;
  seekPreview.metadataCache.set(id, info.storyboard || null);
  if (seekPreview.metadataCache.size > 32) seekPreview.metadataCache.delete(seekPreview.metadataCache.keys().next().value);
  if (seekPreview.source && youtubeIdFromUrl(seekPreview.source) === id) {
    seekPreview.storyboard = info.storyboard || null;
    if (seekPreview.showing) renderStreamSeekPreview();
  }
}

function hideStreamSeekPreview() {
  seekPreview.showing = false;
  const node = $("#streamSeekPreview");
  if (node) node.hidden = true;
}

function renderStreamSeekPreview(clientX = null) {
  if (!seekPreview.showing || !streamSeek.seekable) return;
  const track = $("#streamSeekTrack");
  const popup = $("#streamSeekPreview");
  const frame = $("#streamSeekPreviewFrame");
  if (!track || !popup || !frame) return;
  const rect = track.getBoundingClientRect();
  const sheet = seekPreview.storyboard;
  const frameNumber = Math.floor(seekPreview.time * Number(sheet?.fps));
  const perSheet = Number(sheet?.columns) * Number(sheet?.rows);
  const index = perSheet > 0 ? Math.floor(frameNumber / perSheet) : -1;
  const url = index >= 0 && index < (sheet?.urls?.length || 0) ? sheet.urls[index] : null;

  // Small portrait players clip overflowing overlays. Fit the real frame above
  // the track; never allow the preview to extend outside the video viewport.
  const screenRect = $("#screen")?.getBoundingClientRect();
  const spaceAbove = Math.max(0, rect.top - (screenRect?.top ?? 0) - 8);
  const spaceBelow = Math.max(0, (screenRect?.bottom ?? 0) - rect.bottom - 8);
  const positionBelow = spaceBelow > spaceAbove && spaceBelow >= 70;
  const usableSpace = positionBelow ? spaceBelow : spaceAbove;
  popup.style.top = positionBelow ? (rect.height + 8) + "px" : "auto";
  popup.style.bottom = positionBelow ? "auto" : "52px";
  const ratio = sheet?.height && sheet?.width ? sheet.height / sheet.width : (90 / 160);
  const frameWidth = Math.floor(Math.min(window.innerWidth <= 480 ? 140 : 160,
    (usableSpace - 24) / ratio));
  const hasFrame = Boolean(url && frameWidth >= 78);
  const displayedWidth = hasFrame ? frameWidth : 76;
  popup.style.width = (displayedWidth + 4) + "px";
  popup.classList.toggle("has-frame", hasFrame);
  frame.style.width = displayedWidth + "px";
  frame.style.height = hasFrame ? Math.floor(sheet.height * displayedWidth / sheet.width) + "px" : "";
  const x = clientX == null ? rect.width * (seekPreview.time / (streamSeek.duration || 1)) : clientX - rect.left;
  const half = (displayedWidth + 4) / 2;
  popup.style.left = (rect.width <= half * 2 ? rect.width / 2 : Math.max(half, Math.min(rect.width - half, x))) + "px";
  popup.hidden = false;
  $("#streamSeekPreviewTime").textContent = clock(seekPreview.time);
  if (!hasFrame) {
    frame.style.backgroundImage = "none";
    return;
  }
  const scale = displayedWidth / sheet.width;
  frame.style.backgroundImage = 'url("' + url + '")';
  frame.style.backgroundSize = (sheet.columns * displayedWidth) + "px " + (sheet.rows * sheet.height * scale) + "px";
  frame.style.backgroundPosition = (-((frameNumber % perSheet) % sheet.columns) * displayedWidth) + "px "
    + (-Math.floor((frameNumber % perSheet) / sheet.columns) * sheet.height * scale) + "px";
}

function showStreamSeekPreview(time, clientX = null) {
  if (!streamSeek.seekable) return;
  seekPreview.time = streamSeekTarget(time);
  seekPreview.showing = true;
  renderStreamSeekPreview(clientX);
  const source = seekPreview.source;
  if (!source || seekPreview.storyboard || seekPreview.pendingSource === source
      || seekPreview.metadataCache.has(youtubeIdFromUrl(source))) return;
  seekPreview.pendingSource = source;
  void api.get("/api/youtube/info?url=" + encodeURIComponent(source))
    .catch(() => {
      // Restricted, live and unavailable videos still show an accurate timestamp.
      seekPreview.metadataCache.set(youtubeIdFromUrl(source), null);
    })
    .finally(() => { if (seekPreview.pendingSource === source) seekPreview.pendingSource = ""; });
}
const STREAM_WARN_MS = 12000;
const STREAM_FAIL_MS = 30000;
const COMPAT_STREAM_WARN_MS = 25000;
const COMPAT_STREAM_FAIL_MS = 60000;
const STREAM_END_GUARD_SECONDS = 2;

function currentSettingsLabel() {
  const h = $("#ctlHeight");
  const hl = h.value === "0" ? "Source" : h.value + "p";
  const q = $("#ctlQuality").selectedOptions[0]?.textContent || "";
  const settings = `${hl} · ${$("#ctlFps").value}fps · ${q}`;
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID && autoQualityController?.enabled) {
    const tier = STREAM_QUALITY_PROFILES[autoQualityController.tier];
    return `Auto ${tier?.label || "Medium"} · ${settings}`;
  }
  return settings;
}

function streamSettingsSnapshot() {
  return {
    height: $("#ctlHeight").value,
    fps: $("#ctlFps").value,
    quality: $("#ctlQuality").value,
  };
}

function streamQualityProfileForSettings(settings = streamSettingsSnapshot()) {
  return Object.values(STREAM_QUALITY_PROFILES).find((profile) =>
    profile.height === String(settings.height)
    && profile.fps === String(settings.fps)
    && profile.quality === String(settings.quality)
  ) || null;
}

function storedStreamQualityProfile() {
  const id = localStorage.getItem(STREAM_QUALITY_PROFILE_KEY);
  if (id === AUTO_STREAM_QUALITY_ID) return { id: AUTO_STREAM_QUALITY_ID, auto: true };
  return id && STREAM_QUALITY_PROFILES[id] ? STREAM_QUALITY_PROFILES[id] : null;
}

function setStreamQualitySelection(selection, { persist = true } = {}) {
  streamQualitySelection = selection || null;
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID) {
    if (!autoQualityController?.enabled) autoQualityController?.enable({ tier: AUTO_STREAM_INITIAL_TIER });
  } else {
    autoQualityController?.disable();
  }
  if (!persist) return;
  if (streamQualitySelection) localStorage.setItem(STREAM_QUALITY_PROFILE_KEY, streamQualitySelection);
  else localStorage.removeItem(STREAM_QUALITY_PROFILE_KEY);
}

function applyStreamSettings(settings) {
  $("#ctlHeight").value = String(settings.height);
  $("#ctlFps").value = String(settings.fps);
  $("#ctlQuality").value = String(settings.quality);
}

function resetStreamSettings({ persist = true } = {}) {
  // Every newly opened video starts in Auto. A manual Low/Medium/High choice is
  // scoped to the current video and is replaced by Auto when the next video starts.
  setStreamQualitySelection(AUTO_STREAM_QUALITY_ID, { persist });
  autoQualityController?.selectTier(AUTO_STREAM_INITIAL_TIER);
  applyStreamSettings(STREAM_QUALITY_PROFILES[AUTO_STREAM_INITIAL_TIER]);
}

function beginPlaybackIntent({ owner = null } = {}) {
  // The previous player's queue must not advance while this selection resolves.
  setAutoplayContext();
  clearHomeResume();
  const revision = ++mediaSelectionEpoch;
  try { window.dispatchEvent(new CustomEvent("yt-streamer:playback-intent", { detail: { revision, owner } })); } catch {}
  return revision;
}

function beginNewPlaybackQuality({ automatic = false, owner = null, selection } = {}) {
  scheduleMobilePlayerReveal();
  selection ??= automatic ? mediaSelectionEpoch : beginPlaybackIntent({ owner });
  window.YTStreamerAudiobooks?.yieldPlayback();
  cancelAutoQualityTransition();
  awaitingRecoveredFrame = failedRecoveryPosition = null;
  autoQualityController?.resetSession();
  if (typeof playbackRecovery !== "undefined") playbackRecovery?.reset();
  resetStreamSettings({ persist: true });
  renderFpsPresets();
  renderQuickQuality();
  renderSettingOptions();
  updateBwHint();
  return selection;
}

function qualityProfilesAvailableForCurrentMode() {
  const screen = $("#screen");
  return !desktopStreamActive
    && !browserStreamActive
    && !screen?.classList.contains("embed-mode")
    && !screen?.classList.contains("browser-mode");
}

function setPlayerQualityPanelOpen(open) {
  const panel = $("#playerQualityPanel");
  const button = $("#playerQualityBtn");
  if (!panel || !button) return;
  const expanded = Boolean(open);
  panel.hidden = !expanded;
  button.setAttribute("aria-expanded", String(expanded));
  if (expanded) {
    showFullscreenOverlays({ withProgress: false });
    renderQuickQuality();
  }
}

function updatePlayerQualityAccess() {
  const playing = screenIsPlaying();
  const available = qualityProfilesAvailableForCurrentMode();
  const trigger = $("#playerQualityBtn");
  const context = $("#playerQualityContext");
  const slot = $("#playerQualitySlot");
  if (slot) slot.hidden = playing && !available;
  if (trigger) {
    const active = streamQualitySelection === AUTO_STREAM_QUALITY_ID
      ? "Auto"
      : streamQualityProfileForSettings()?.label || "Custom";
    trigger.textContent = available ? "Quality · " + active : "Quality · Source";
    trigger.title = available ? "Change playback quality" : "Source controls quality in this playback mode";
  }
  if (context) context.textContent = available
    ? "Choose Auto, Low, Medium, or High. Changing quality may restart the stream at your saved position."
    : "This source manages its own resolution. Use the embedded video or remote player settings when available.";
}

function renderQuickQuality() {
  const current = streamQualitySelection === AUTO_STREAM_QUALITY_ID
    ? { id: AUTO_STREAM_QUALITY_ID }
    : streamQualityProfileForSettings();
  document.querySelectorAll("[data-stream-profile]").forEach((btn) => {
    const active = btn.dataset.streamProfile === current?.id;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
  const custom = $("#playerQualityCustom");
  if (custom) custom.hidden = Boolean(current);
  updatePlayerQualityAccess();
}

function renderSettingOptions() {
  const height = $("#ctlHeight").value;
  document.querySelectorAll("#heightOptions [data-height]").forEach((btn) => {
    const active = btn.dataset.height === height;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });

  const quality = $("#ctlQuality").value;
  document.querySelectorAll("#qualityOptions [data-quality-value]").forEach((btn) => {
    const active = btn.dataset.qualityValue === quality;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function renderFpsPresets() {
  const wrap = $("#ctlFpsPresets");
  if (!wrap) return;
  const current = $("#ctlFps").value;
  wrap.innerHTML = FPS_OPTIONS.map(({ value, label, risky }) => `
    <button
      class="fps-preset${risky ? " risky" : ""}${value === current ? " active" : ""}"
      data-fps="${value}"
      type="button"
      aria-pressed="${value === current ? "true" : "false"}"
    >${label}</button>
  `).join("");
}

function setBadge(mode, text, { revealControls = false } = {}) {
  const b = $("#streamBadge");
  if (mode === "hidden") { b.hidden = true; updateActivePlaybackStatus(); return; }
  b.hidden = false;
  b.className = "stream-badge " + mode;
  b.textContent = text;
  updateActivePlaybackStatus();
  if (revealControls) showFullscreenOverlays({ withProgress: false });
}

function clearStreamTimers() {
  clearTimeout(streamWarnTimer);
  clearTimeout(streamFailTimer);
  clearTimeout(restreamTimer);
  streamWarnTimer = null;
  streamFailTimer = null;
  restreamTimer = null;
  streamWatchdog = null;
}

function clearStreamNotice() {
  const n = $("#streamNotice");
  n.hidden = true;
  n.className = "stream-notice";
  $("#streamNoticeTitle").textContent = "";
  $("#streamNoticeDetail").textContent = "";
}

function showStreamNotice(kind, title, detail) {
  const n = $("#streamNotice");
  n.hidden = false;
  n.className = "stream-notice " + kind;
  $("#streamNoticeTitle").textContent = title;
  $("#streamNoticeDetail").textContent = detail;
  const lower = $("#streamLowerBtn");
  if (lower) lower.hidden = !canLowerPlaybackSettings();
  const actions = n.querySelector(".notice-actions");
  if (actions) actions.hidden = !lower || lower.hidden;
  showFullscreenOverlays();
}

function currentAttempt(attempt) {
  return attempt === streamAttempt;
}

function cancelSlowBufferSuggestionSchedule() {
  clearTimeout(slowBufferSuggestTimer);
  slowBufferSuggestTimer = null;
}

function hideSlowBufferSuggestion() {
  cancelSlowBufferSuggestionSchedule();
  clearInterval(slowBufferCountdownTimer);
  clearTimeout(slowBufferAutoHideTimer);
  slowBufferCountdownTimer = null;
  slowBufferAutoHideTimer = null;
  const popup = $("#slowBufferSuggestion");
  if (!popup) return;
  popup.classList.remove("is-counting");
  popup.hidden = true;
}

function slowBufferContentKey(streamUrl = "") {
  try {
    const parsed = new URL(String(streamUrl || ""), window.location.origin);
    for (const key of ["timestamp", "height", "fps", "quality", "_", "buffered"]) parsed.searchParams.delete(key);
    parsed.searchParams.sort();
    return `${parsed.pathname}?${parsed.searchParams.toString()}`;
  } catch {
    return String(streamUrl || "").replace(/([?&])(timestamp|height|fps|quality|_|buffered)=[^&]*/gi, "$1");
  }
}

function setSlowBufferSuggestionScope(streamUrl = "") {
  const key = slowBufferContentKey(streamUrl);
  if (!key || key === slowBufferSuggestionScope.key) return;
  hideSlowBufferSuggestion();
  slowBufferSuggestionScope = { key, count: 0, stopped: false };
  slowBufferSuggestionShownAttempt = -1;
}

function slowBufferSuggestionAllowed() {
  return streamQualitySelection !== AUTO_STREAM_QUALITY_ID
    && !slowBufferSuggestionScope.stopped
    && slowBufferSuggestionScope.count < SLOW_BUFFER_SUGGESTION_MAX_PER_VIDEO;
}

function stopSlowBufferSuggestions() {
  const stats = activeCompat?.bufferedPlayer?.getStats?.();
  slowBufferSuggestionScope.stopped = true;
  hideSlowBufferSuggestion();
  reportPlaybackEvent("slow_buffer_suggestions_stopped", {
    streamUrl: activeCompat?.mjpegUrl || "",
    reason: "user",
    message: `${slowBufferSuggestionScope.count}/${SLOW_BUFFER_SUGGESTION_MAX_PER_VIDEO} shown`,
    stats,
  });
  toast("Buffering suggestions stopped for this video");
}

function slowBufferProfileWouldHelp() {
  const height = Number.parseInt($("#ctlHeight")?.value || "0", 10);
  const fps = Number.parseInt($("#ctlFps")?.value || "0", 10);
  if (height > 0 && height <= 360 && fps > 0 && fps <= 15) return false;
  return Boolean(replayFn);
}

function showSlowBufferSuggestion(attempt, { reason = "buffering", label = "", streamUrl = "", stats = null } = {}) {
  if (!currentAttempt(attempt) || slowBufferSuggestionShownAttempt === attempt || !slowBufferSuggestionAllowed() || !slowBufferProfileWouldHelp()) return;
  const diagnosis = bufferedSlowdownDiagnosis(stats, reason);
  if (diagnosis.kind === "audio") return;
  const popup = $("#slowBufferSuggestion");
  if (!popup) return;
  slowBufferSuggestionShownAttempt = attempt;
  slowBufferSuggestionScope.count += 1;
  cancelSlowBufferSuggestionSchedule();
  clearInterval(slowBufferCountdownTimer);
  clearTimeout(slowBufferAutoHideTimer);
  popup.hidden = false;
  const title = $("#slowBufferTitle");
  const detail = $("#slowBufferDetail");
  if (title) title.textContent = diagnosis.title;
  if (detail) detail.textContent = diagnosis.detail;
  popup.classList.remove("is-counting");
  void popup.offsetWidth;
  popup.classList.add("is-counting");
  const startedAt = performance.now();
  const updateCountdown = () => {
    const remainingMs = Math.max(0, SLOW_BUFFER_SUGGESTION_VISIBLE_MS - (performance.now() - startedAt));
    const seconds = Math.max(0, Math.ceil(remainingMs / 1000));
    const text = $("#slowBufferCountdownText");
    if (text) text.textContent = String(seconds);
    $("#slowBufferCountdown")?.setAttribute("aria-label", `Closes in ${seconds} second${seconds === 1 ? "" : "s"}`);
  };
  updateCountdown();
  slowBufferCountdownTimer = setInterval(updateCountdown, 200);
  slowBufferAutoHideTimer = setTimeout(() => hideSlowBufferSuggestion(), SLOW_BUFFER_SUGGESTION_VISIBLE_MS);
  reportPlaybackEvent("slow_buffer_suggestion", {
    label,
    streamUrl,
    reason,
    diagnosis: diagnosis.kind,
    message: `${slowBufferSuggestionScope.count}/${SLOW_BUFFER_SUGGESTION_MAX_PER_VIDEO}`,
    stats,
  });
  if (slowBufferSuggestionScope.count >= SLOW_BUFFER_SUGGESTION_MAX_PER_VIDEO) {
    reportPlaybackEvent("slow_buffer_suggestion_limit_reached", {
      label,
      streamUrl,
      reason: "max-per-video",
      message: String(SLOW_BUFFER_SUGGESTION_MAX_PER_VIDEO),
      stats,
    });
  }
}

function scheduleSlowBufferSuggestion(attempt, { reason = "startup", label = "", streamUrl = "", stats = null } = {}) {
  if (!currentAttempt(attempt) || slowBufferSuggestionShownAttempt === attempt || !slowBufferSuggestionAllowed() || slowBufferSuggestTimer || !slowBufferProfileWouldHelp()) return;
  if (reason === "audio") return;
  const rebufferCount = Number(stats?.rebufferCount || 0);
  const delay = reason === "startup"
    ? SLOW_BUFFER_STARTUP_SUGGEST_MS
    : ((reason === "syncing" || reason === "renderer")
      ? SLOW_BUFFER_SYNC_SUGGEST_MS
      : (rebufferCount >= 2 ? SLOW_BUFFER_REPEAT_REBUFFER_SUGGEST_MS : SLOW_BUFFER_REBUFFER_SUGGEST_MS));
  slowBufferSuggestTimer = setTimeout(() => {
    slowBufferSuggestTimer = null;
    if (!currentAttempt(attempt) || slowBufferSuggestionShownAttempt === attempt || !slowBufferSuggestionAllowed() || !slowBufferProfileWouldHelp()) return;
    const latest = activeCompat?.bufferedPlayer?.getStats?.();
    const latestDiagnosis = latest ? bufferedSlowdownDiagnosis(latest, reason) : null;
    const stillSlow = latest && (
      latest.state === "buffering"
      || (reason === "syncing" && latest.state === "syncing")
      || (reason === "renderer" && latestDiagnosis?.kind === "renderer")
    );
    if (!stillSlow) return;
    showSlowBufferSuggestion(attempt, { reason, label, streamUrl, stats: latest });
  }, delay);
}

function applySlowBufferSuggestion() {
  cancelAutoQualityTransition();
  if (!replayFn) return hideSlowBufferSuggestion();
  const resumeAt = streamSeek.seekable ? streamReplayTime() : undefined;
  const attempt = streamAttempt;
  const stats = activeCompat?.bufferedPlayer?.getStats?.();
  $("#ctlHeight").value = SLOW_BUFFER_PROFILE.height;
  $("#ctlFps").value = SLOW_BUFFER_PROFILE.fps;
  $("#ctlQuality").value = SLOW_BUFFER_PROFILE.quality;
  renderFpsPresets();
  renderQuickQuality();
  renderSettingOptions();
  updateBwHint();
  hideSlowBufferSuggestion();
  reportPlaybackEvent("slow_buffer_suggestion_applied", {
    streamUrl: activeCompat?.mjpegUrl || "",
    reason: "360p/15fps/q5",
    stats,
  });
  toast("Switching to 360p · 15fps · Q5");
  replayFn(resumeAt);
  slowBufferSuggestionShownAttempt = attempt;
}

function streamErrorDetail(reason) {
  const s = String(reason || "");
  if (/Unrecognized option|Error splitting the argument list|Unknown encoder/i.test(s)) return `The server could not encode this stream: ${s}`;
  if (/403|forbidden|denied|access/i.test(s)) return "The source denied the request. VPN/geo blocking or a missing referer/user-agent is likely.";
  if (/404|not found/i.test(s)) return "The stream URL was not found. The channel may have moved or gone offline.";
  if (/429|too many/i.test(s)) return "Too many streams are active. Stop the current stream and retry.";
  if (/network|timeout|timed out|stalled/i.test(s)) return "The app could not get video data fast enough. Playback will reconnect automatically.";
  return s || "The app did not receive playable video. Playback will reconnect automatically.";
}

function formatMpegtsError(type, detail, info) {
  const parts = [type, detail, info?.msg, info?.code, info?.reason].filter(Boolean).map(String);
  return streamErrorDetail(parts.join(" "));
}

function isAutoplayRejection(error) {
  return error?.name === "NotAllowedError" || /autoplay|user gesture|user interaction/i.test(String(error?.message || ""));
}

function handleVideoPlayRejection(attempt, error) {
  if (!currentAttempt(attempt)) return;
  if (isAutoplayRejection(error)) {
    setBadge("reconnecting", "▶ Tap to play");
    showStreamNotice("warning", "Playback needs a tap", "The browser blocked autoplay. Tap the video or Resume to start playback.");
    return;
  }
  failStreamAttempt(attempt, "Playback could not start", error?.message || "The browser could not start video playback.");
}

function maybeRestorePlaybackAfterQualitySwitch(attempt) {
  const pending = pendingQualityRestore;
  if (!pending || pending.adaptive
      || pending.generation !== qualitySwitchGeneration
      || attempt < pending.minAttempt
      || !currentAttempt(attempt)) return;
  pendingQualityRestore = null;
  if (!pending.pause) return;
  requestAnimationFrame(() => {
    if (currentAttempt(attempt) && !playbackPaused) pausePlayback();
  });
}

function markStreamLive(attempt) {
  if (!currentAttempt(attempt)) return;
  noteRecoveredFrame(attempt);
  clearStreamTimers();
  clearStreamNotice();
  $("#screen").classList.remove("loading");
  setBadge("live", "● LIVE · " + currentSettingsLabel());
  if (streamSeek.seekable) {
    streamSeek.liveAtMs = Date.now();
    startStreamSeekTimer();
  }
  maybeRestorePlaybackAfterQualitySwitch(attempt);
  maybeRestorePlaybackAfterMethodSwitch(attempt);
}

function clampStreamSeekTime(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, streamSeek.duration ? Math.min(n, streamSeek.duration) : n);
}

function isStreamAtEnd(value = getStreamCurrentTime()) {
  if (!streamSeek.seekable || !streamSeek.duration) return false;
  const current = clampStreamSeekTime(value);
  return current >= Math.max(0, streamSeek.duration - STREAM_END_GUARD_SECONDS);
}

function streamReplayTime(value = getStreamCurrentTime()) {
  const current = clampStreamSeekTime(value);
  return isStreamAtEnd(current) ? 0 : current;
}

function streamSeekTarget(value) {
  const target = clampStreamSeekTime(value);
  if (!streamSeek.seekable || !streamSeek.duration) return target;
  return Math.min(target, Math.max(0, streamSeek.duration - STREAM_END_GUARD_SECONDS));
}

function getStreamCurrentTime() {
  if (!streamSeek.seekable) return 0;
  const cyberdashTime = cyberdashPlayer?.currentTime?.();
  if (Number.isFinite(cyberdashTime) && cyberdashTime > 0) return clampStreamSeekTime(cyberdashTime);
  const bufferedTime = activeCompat?.bufferedPlayer?.currentTime?.();
  if (Number.isFinite(bufferedTime)) return clampStreamSeekTime(streamSeek.startAt + bufferedTime);
  const videoTime = $("#video").currentTime || 0;
  const audioTime = $("#audio").currentTime || 0;
  if (legacy.playing && audioTime > 0) return clampStreamSeekTime(audioTime);
  const mediaTime = Math.max(videoTime, audioTime);
  if (mediaTime > 0) return clampStreamSeekTime(streamSeek.startAt + mediaTime);
  if (streamSeek.liveAtMs) {
    return clampStreamSeekTime(streamSeek.startAt + ((Date.now() - streamSeek.liveAtMs) / 1000));
  }
  return clampStreamSeekTime(streamSeek.startAt);
}

function updateStreamSeekUi(current = getStreamCurrentTime()) {
  const panel = $("#streamSeek");
  const unavailable = $("#liveSeekStatus");
  if (!panel) return;
  panel.hidden = !streamSeek.seekable;
  if (unavailable) {
    unavailable.hidden = streamSeek.seekable || !streamSeek.showUnavailable;
    $("#liveSeekLabel").textContent = streamSeek.isLive ? "LIVE" : "VIDEO";
    $("#liveSeekDetail").textContent = streamSeek.isLive ? "Seeking unavailable" : "This video cannot be seeked";
  }
  if (!streamSeek.seekable) return;
  const duration = streamSeek.duration || 0;
  const pct = duration ? Math.max(0, Math.min(100, (current / duration) * 100)) : 0;
  $("#streamSeekFill").style.width = `${pct}%`;
  $("#streamSeekThumb").style.left = `${pct}%`;
  $("#streamSeekTrack").setAttribute("aria-valuenow", String(Math.round(pct)));
  $("#streamSeekTime").textContent = `${clock(current)} / ${clock(duration)}`;
  $("#streamBackBtn").disabled = current <= 0;
  $("#streamForwardBtn").disabled = duration ? current >= duration - 1 : false;
  if (duration && current >= duration - 0.75 && !activeCompat?.bufferedPlayer && !cyberdashPlayer) void handleAutoplayEnd();
}

function canAutoHideScreenOverlays() {
  const screen = $("#screen");
  return Boolean(screen && (screen.classList.contains("playing") || screen.classList.contains("loading")));
}

function setScreenOverlaysIdle(idle) {
  document.body.classList.toggle("fullscreen-controls-idle", idle);
  for (const selector of ["#videoControlsOverlay", "#playerQualityBtn"]) {
    const control = $(selector);
    if (!control) continue;
    control.inert = idle;
    if (idle) control.setAttribute("aria-hidden", "true");
    else control.removeAttribute("aria-hidden");
  }
  if (idle) setPlayerQualityPanelOpen(false);
}

function clearFullscreenOverlayHide() {
  clearTimeout(fullscreenOverlayHideTimer);
  fullscreenOverlayHideTimer = null;
  setScreenOverlaysIdle(false);
}

function scheduleFullscreenOverlayHide() {
  clearTimeout(fullscreenOverlayHideTimer);
  fullscreenOverlayHideTimer = null;
  if (!canAutoHideScreenOverlays()) {
    clearFullscreenOverlayHide();
    return;
  }
  // Only an actual held pointer can defer hiding; retained focus cannot.
  if ($("#screen").classList.contains("controls-interacting")) return;
  fullscreenOverlayHideTimer = setTimeout(() => {
    fullscreenOverlayHideTimer = null;
    if (canAutoHideScreenOverlays()) setScreenOverlaysIdle(true);
  }, FULLSCREEN_OVERLAY_HIDE_MS);
}

function syncScreenOverlayLifecycle() {
  if (!canAutoHideScreenOverlays()) {
    clearFullscreenOverlayHide();
    return;
  }
  // Arm newly loaded players, including iframe/remote sources. Repeated class
  // or statistics updates must not reset an existing timer or reveal idle UI.
  if (fullscreenOverlayHideTimer === null
      && !document.body.classList.contains("fullscreen-controls-idle")) {
    scheduleFullscreenOverlayHide();
  }
}

function showFullscreenOverlays({ withProgress = true } = {}) {
  clearFullscreenOverlayHide();
  if (withProgress) updateStreamSeekUi();
  if (canAutoHideScreenOverlays()) scheduleFullscreenOverlayHide();
}

function beginScreenControlInteraction() {
  $("#screen")?.classList.add("controls-interacting");
  showFullscreenOverlays();
}

function endScreenControlInteraction() {
  $("#screen")?.classList.remove("controls-interacting");
  showFullscreenOverlays();
}

function renderAutoplayButton() {
  const btn = $("#autoplayBtn");
  if (!btn) return;
  btn.textContent = autoplayEnabled ? "Autoplay On" : "Autoplay Off";
  btn.setAttribute("aria-pressed", autoplayEnabled ? "true" : "false");
  btn.classList.toggle("secondary", autoplayEnabled);
  btn.classList.toggle("ghost", !autoplayEnabled);
}

function setAutoplayEnabled(enabled) {
  autoplayEnabled = Boolean(enabled);
  localStorage.setItem(AUTOPLAY_KEY, String(autoplayEnabled));
  renderAutoplayButton();
  toast(`Autoplay ${autoplayEnabled ? "on" : "off"}`);
}

function setAutoplayContext(kind = null, itemId = null, queue = []) {
  autoplayContext = kind && itemId
    ? { kind, itemId: String(itemId), queue: [...queue] }
    : null;
  autoplayAdvancing = false;
}

async function handleAutoplayEnd({ naturalEnd = false } = {}) {
  if (naturalEnd) markProcessedDownloadWatched();
  void watchProgress.save(streamSeek.duration ? { positionSeconds: streamSeek.duration } : {});
  if (!autoplayEnabled || autoplayAdvancing || !autoplayContext) return;
  const context = autoplayContext;
  const currentIndex = context.queue.findIndex((item) => String(item.id) === context.itemId);
  const next = currentIndex >= 0 ? context.queue[currentIndex + 1] : null;
  autoplayContext = null;
  if (!next) {
    toast("Autoplay reached the end");
    return;
  }

  autoplayAdvancing = true;
  const selection = mediaSelectionEpoch;
  toast(`Up next: ${next.title || "Video"}`);
  try {
    if (context.kind === "recommendations") await streamRecommendation(next, context.queue);
    else if (context.kind === "youtube-search") await streamYoutubeSearchResult(next, context.queue);
    else if (context.kind === "library") playLegacyItem(next, null, 0, context.queue);
    else if (context.kind === "library-playlist") await streamLegacyPlaylistVideo(next, context.queue);
  } catch (e) {
    if (selection !== mediaSelectionEpoch) return;
    autoplayAdvancing = false;
    toast(e.message || "Could not autoplay next video", true);
  }
}

function stopStreamSeekTimer(reset = false) {
  clearInterval(streamSeek.timer);
  streamSeek.timer = null;
  streamSeek.liveAtMs = 0;
  if (reset) {
    hideStreamSeekPreview();
    seekPreview.dragging = false;
    streamSeek.seekable = false;
    streamSeek.isLive = false;
    streamSeek.showUnavailable = false;
    streamSeek.duration = 0;
    streamSeek.startAt = 0;
    updateStreamSeekUi(0);
  }
}

function startStreamSeekTimer() {
  clearInterval(streamSeek.timer);
  updateStreamSeekUi();
  streamSeek.timer = setInterval(updateStreamSeekUi, 500);
}

function configureStreamSeek(meta = {}, startAt = 0) {
  stopStreamSeekTimer(false);
  const duration = Number(meta.duration || 0);
  streamSeek.duration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  streamSeek.seekable = Boolean(meta.seekable && streamSeek.duration);
  streamSeek.isLive = Boolean(meta.isLive || meta.live);
  streamSeek.showUnavailable = Boolean(!streamSeek.seekable && (streamSeek.isLive || meta.seekable === false));
  streamSeek.startAt = clampStreamSeekTime(startAt);
  const source = String(meta.youtubeUrl || "");
  const id = youtubeIdFromUrl(source);
  seekPreview.source = /^[A-Za-z0-9_-]{11}$/.test(id) && !streamSeek.isLive ? source : "";
  seekPreview.storyboard = seekPreview.metadataCache.get(id) || null;
  hideStreamSeekPreview();
  updateStreamSeekUi(streamSeek.startAt);
}

function seekStreamTo(time) {
  cancelAutoQualityTransition();
  awaitingRecoveredFrame = failedRecoveryPosition = null;
  playbackRecovery?.reset();
  if (!streamSeek.seekable || !replayFn) return;
  const target = streamSeekTarget(time);
  streamSeek.startAt = target;
  streamSeek.liveAtMs = 0;
  updateStreamSeekUi(target);
  toast("Seeking to " + clock(target));
  replayFn(target);
}

function failStreamAttempt(attempt, title, detail) {
  if (!currentAttempt(attempt)) return;
  diagnosticsMethod = playbackDiagnosticsSnapshot().method;
  diagnosticsError = "playback-failed";
  diagnosticsStats = null;
  cancelAutoQualityTransition("failed");
  awaitingRecoveredFrame = null;
  const recovery = playbackRecoverySample();
  if (recovery) failedRecoveryPosition = { replay: replayFn, position: recovery.position };
  const retrying = playbackRecovery?.request("failure", recovery && { ...recovery, transitioning: false });
  const keepLastBufferedFrame = Boolean(retrying && activeCompat?.buffered
    && Number(activeCompat?.bufferedPlayer?.getStats?.().renderedFrames || 0) > 0);
  if (keepLastBufferedFrame) {
    preserveBufferedCanvasUntilFrame = true;
    preserveBufferedCanvasReplayFn = replayFn;
  }
  pendingPlaybackMethodRestore = null;
  try { activeCompat?.cancelAudioRecovery?.(); } catch {}
  try { activeCompat?.bufferedPlayer?.destroy?.(); } catch {}
  streamAttempt++;
  clearStreamTimers();
  stopStreamSeekTimer(false);
  destroyPlayer();
  const screen = $("#screen"), video = $("#video"), img = $("#mjpeg"), canvas = $("#mjpegCanvas"), cyberdashCanvas = $("#cyberdashCanvas"), audio = $("#audio");
  void stopCyberdashPlayback();
  screen.classList.remove("loading", "cyberdash-mode", "startup-preview");
  if (!keepLastBufferedFrame) screen.classList.remove("mjpeg-buffered-mode");
  try { video.pause(); } catch {}
  video.removeAttribute("src");
  try { video.load(); } catch {}
  img.removeAttribute("src");
  if (canvas && !keepLastBufferedFrame) {
    const context = canvas.getContext("2d");
    context?.clearRect(0, 0, canvas.width, canvas.height);
  }
  if (cyberdashCanvas) {
    const context = cyberdashCanvas.getContext("2d");
    context?.clearRect(0, 0, cyberdashCanvas.width, cyberdashCanvas.height);
  }
  try { audio.pause(); } catch {}
  audio.removeAttribute("src");
  try { audio.load(); } catch {}
  activeCompat = null;
  updateBufferedMjpegDebug(null);
  resetPauseControl(true);
  if (retrying || navigator.onLine === false || document.hidden) {
    setBadge("reconnecting", navigator.onLine === false ? "Waiting for network…" : "Reconnecting playback…");
    // Recovery needs no tap. A large notice must never cover the video.
    clearStreamNotice();
  } else {
    setBadge("error", "Stream failed");
    showStreamNotice("error", title, detail);
    toast(title, true);
  }
}

function setPauseButtonState(text, pressed) {
  const btn = $("#pauseBtn");
  if (!btn) return;
  btn.textContent = text;
  btn.setAttribute("aria-pressed", pressed ? "true" : "false");
  btn.setAttribute("aria-label", pressed ? "Resume playback" : "Pause playback");
}

function renderMuteButton() {
  const btn = $("#muteBtn");
  if (!btn) return;
  btn.textContent = soundOn ? "🔊 Sound" : "🔇 Muted";
  btn.setAttribute("aria-label", soundOn ? "Mute sound" : "Turn sound on");
  btn.setAttribute("aria-pressed", soundOn ? "false" : "true");
  updateActivePlaybackStatus();
}

function resetPauseControl(disabled = false) {
  playbackPaused = false;
  pausedResumeAt = 0;
  const btn = $("#pauseBtn");
  const frame = $("#pauseFrame");
  $("#screen")?.classList.remove("playback-paused");
  if (frame) {
    frame.hidden = true;
    const context = frame.getContext("2d");
    context?.clearRect(0, 0, frame.width, frame.height);
  }
  if (btn) {
    btn.disabled = disabled;
  }
  setPauseButtonState("Ⅱ Pause", false);
}

function freezeMjpegFrame() {
  const img = $("#mjpeg");
  const frame = $("#pauseFrame");
  if (!img || !frame) return;
  const width = img.naturalWidth || img.clientWidth || 1280;
  const height = img.naturalHeight || img.clientHeight || 720;
  frame.width = width;
  frame.height = height;
  try { frame.getContext("2d")?.drawImage(img, 0, 0, width, height); } catch {}
  frame.hidden = false;
}

function pausePlayback() {
  autoQualityController?.hold();
  if (queuedAutoQuality) cancelAutoQualityTransition();
  if (pendingQualityRestore?.adaptive) pendingQualityRestore.pause = true;
  playbackRecovery?.hold();
  if (playbackPaused || $("#pauseBtn")?.disabled) return;
  suspendBufferedAudioRepairForHold();
  void watchProgress.save();
  const screen = $("#screen");
  if (screen.classList.contains("cyberdash-mode") && cyberdashPlayer?.isActive?.()) {
    pausedResumeAt = getStreamCurrentTime();
    playbackPaused = true;
    suspendStreamWatchdog();
    void cyberdashPlayer.pause();
    clearInterval(streamSeek.timer);
    streamSeek.timer = null;
    streamSeek.startAt = pausedResumeAt;
    streamSeek.liveAtMs = 0;
    updateStreamSeekUi(pausedResumeAt);
    screen.classList.add("playback-paused");
    setPauseButtonState("▶ Resume", true);
    setBadge("paused", "Ⅱ PAUSED · WebCodecs");
    showFullscreenOverlays();
    return;
  }
  const video = $("#video");
  const img = $("#mjpeg");
  const audio = $("#audio");
  const bufferedPauseActive = screen.classList.contains("mjpeg-buffered-mode") && activeCompat?.bufferedPlayer;
  const restartableMjpegPause = screen.classList.contains("mjpeg-mode") && !bufferedPauseActive;
  pausedResumeAt = legacy.playing ? (audio.currentTime || 0) : getStreamCurrentTime();
  playbackPaused = true;
  suspendStreamWatchdog();
  try { video.pause(); } catch {}
  try { audio.pause(); } catch {}
  if (restartableMjpegPause && activeCompat?.browserPcm) destroyBrowserPcmAudio();
  else try { browserPcmAudio?.ctx?.suspend?.(); } catch {}
  if (realChromeActive && browserSessionId) void setRealChromeMediaPlayback("pause");
  if (bufferedPauseActive) {
    activeCompat.bufferedPlayer.pauseUser();
  } else if (restartableMjpegPause) {
    freezeMjpegFrame();
    streamAttempt++;
    clearStreamTimers();
    img.onload = null;
    img.onerror = null;
    img.removeAttribute("src");
  }
  clearInterval(streamSeek.timer);
  streamSeek.timer = null;
  if (streamSeek.seekable) {
    // A buffered pause keeps the same live player and its original timeline base.
    // Rebasing startAt here double-counts the paused position after Resume.
    if (restartableMjpegPause) streamSeek.startAt = pausedResumeAt;
    streamSeek.liveAtMs = 0;
    updateStreamSeekUi(pausedResumeAt);
  }
  screen.classList.add("playback-paused");
  setPauseButtonState("▶ Resume", true);
  const buffered = Number(activeCompat?.bufferedPlayer?.getStats?.().queueSeconds || 0);
  setBadge("paused", buffered > 0 ? "Ⅱ PAUSED · " + buffered.toFixed(1) + "s buf" : "Ⅱ PAUSED");
  showFullscreenOverlays();
}

async function resumePlayback() {
  if (pendingQualityRestore?.adaptive) pendingQualityRestore.pause = false;
  if (!playbackPaused) return;
  const screen = $("#screen");
  if (screen.classList.contains("cyberdash-mode") && cyberdashPlayer?.isActive?.()) {
    playbackPaused = false;
    resumeStreamWatchdog();
    screen.classList.remove("playback-paused");
    setPauseButtonState("Ⅱ Pause", false);
    await cyberdashPlayer.resume();
    if (streamSeek.seekable) {
      streamSeek.liveAtMs = Date.now();
      startStreamSeekTimer();
    }
    setBadge("live", "● WebCodecs");
    showFullscreenOverlays();
    return;
  }
  const wasBufferedMjpeg = screen.classList.contains("mjpeg-buffered-mode") && activeCompat?.bufferedPlayer;
  const wasMjpeg = screen.classList.contains("mjpeg-mode");
  const resumeAt = streamReplayTime(pausedResumeAt);
  playbackPaused = false;
  resumeStreamWatchdog();
  screen.classList.remove("playback-paused");
  $("#pauseFrame").hidden = true;
  setPauseButtonState("Ⅱ Pause", false);
  showFullscreenOverlays();
  if (wasBufferedMjpeg) {
    activeCompat.bufferedPlayer.resumeUser();
    resumeSilentBufferedAudioRepair();
    return;
  }
  if (wasMjpeg && replayFn) {
    if (realChromeActive && browserSessionId) await setRealChromeMediaPlayback("play");
    const result = replayFn(streamSeek.seekable || legacy.playing ? resumeAt : undefined);
    if (result?.catch) result.catch((e) => toast(e.message, true));
    return;
  }
  if (pendingQualityRestore?.adaptive && screen.classList.contains("cyberdash-mode")) return;
  const video = $("#video");
  const audio = $("#audio");
  const attempt = streamAttempt;
  video.play().catch((error) => handleVideoPlayRejection(attempt, error));
  if (soundOn && activeCompat?.browserPcm) startBrowserPcmAudio(activeCompat.audioUrl, true);
  if (soundOn && audio.src) audio.play().catch(() => toast("Tap sound to resume audio"));
  markStreamLive(attempt);
}

function resumePreviewMedia(mediaId, { signal, expectedPlaybackRevision, userGesture = false, intentOwner = null } = {}) {
  if (signal?.aborted || (expectedPlaybackRevision !== undefined && expectedPlaybackRevision !== mediaSelectionEpoch))
    return { status: "cancelled" };
  const activeId = String(state?.youtubeSearchPlayingId || state?.youtubeHistoryPlayingId
    || state?.playingItemId || state?.legacyPlayingId || state?.recommendedPlayingId || "");
  if (!mediaId || activeId !== mediaId) return { status: "cancelled" };
  const badge = $("#streamBadge");
  const needsGesture = Boolean(activeCompat?.bufferedPlayer?.getStats?.().state === "autoplay-blocked"
    || (badge?.classList.contains("reconnecting") && /tap to play/i.test(badge.textContent || "")));
  if (playbackPaused) {
    void resumePlayback();
    return { status: "accepted", state: globalThis.YTStreamerMediaAgent?.get_player_state?.() };
  }
  if (!needsGesture) return { status: "accepted", state: globalThis.YTStreamerMediaAgent?.get_player_state?.() };
  if (!userGesture) return { status: "needs_user_gesture" };
  if (signal?.aborted || (expectedPlaybackRevision !== undefined && expectedPlaybackRevision !== mediaSelectionEpoch)
      || String(state?.youtubeSearchPlayingId || state?.youtubeHistoryPlayingId || state?.playingItemId
        || state?.legacyPlayingId || state?.recommendedPlayingId || "") !== mediaId)
    return { status: "cancelled" };
  // A physical retry tap fences an unrelated preview. A trusted preview retry
  // carries its own owner token so it advances only its own revision.
  beginPlaybackIntent({ owner: intentOwner });
  const buffered = activeCompat?.bufferedPlayer;
  if (buffered?.getStats?.().state === "autoplay-blocked" && buffered.retryFromGesture?.())
    return { status: "accepted", state: globalThis.YTStreamerMediaAgent?.get_player_state?.() };
  const video = $("#video");
  if (!video) return { status: "unsupported" };
  const attempt = streamAttempt;
  try {
    const result = video.play();
    result?.catch?.(error => handleVideoPlayRejection(attempt, error));
  } catch (error) { handleVideoPlayRejection(attempt, error); }
  return { status: "accepted", state: globalThis.YTStreamerMediaAgent?.get_player_state?.() };
}

function suspendBufferedAudioRepairForHold() {
  if (!activeCompat?.bufferedPlayer || activeCompat.audioStatus !== "retrying") return false;
  // The shared scheduler may be waiting between attempts while there is no
  // active local media promise to cancel. In that case cancelAudioRecovery()
  // returns false; nevertheless the held player must not remain "retrying".
  const canceled = Boolean(activeCompat.cancelAudioRecovery?.());
  if (!canceled && activeCompat?.bufferedPlayer && activeCompat.audioStatus === "retrying") {
    activeCompat.audioStatus = "silent";
    updateActivePlaybackStatus();
  }
  return true;
}

function resumeSilentBufferedAudioRepair() {
  if (!activeCompat?.buffered || activeCompat.audioStatus !== "silent"
      || !soundOn || !activeCompat.audioUrl || playbackPaused || document.hidden) return false;
  const sample = playbackRecoverySample();
  if (!sample || !playbackRecovery) return false;
  return playbackRecovery.request("audio", { ...sample, started: true, paused: false, hidden: false, audioError: true });
}

function togglePlaybackPause() {
  if (isPlaybackWaitingForGesture()) return;
  beginPlaybackIntent();
  if (playbackPaused) void resumePlayback();
  else pausePlayback();
}

function isPlaybackWaitingForGesture() {
  const badge = $("#streamBadge");
  return Boolean(activeCompat?.bufferedPlayer?.getStats?.().state === "autoplay-blocked"
    || (badge?.classList.contains("reconnecting") && /tap to play/i.test(badge.textContent || "")));
}

// Only active loading time counts toward a first-frame timeout. WebCodecs
// intentionally stops decoder input on Pause, which must not be an error.
function armStreamWatchdog(watchdog) {
  if (streamWatchdog !== watchdog || watchdog.suspended || !currentAttempt(watchdog.attempt)) return;
  watchdog.armedAt = Date.now();
  if (!watchdog.warned && !watchdog.silent) {
    streamWarnTimer = setTimeout(() => {
      if (streamWatchdog !== watchdog || !currentAttempt(watchdog.attempt)) return;
      if (playbackPaused) return suspendStreamWatchdog();
      watchdog.warned = true;
      setBadge("reconnecting", "Still connecting...");
      // A first-frame wait is not an actionable error. Keep the video visible.
      clearStreamNotice();
    }, watchdog.warnRemaining);
  }
  streamFailTimer = setTimeout(() => {
    if (streamWatchdog !== watchdog || !currentAttempt(watchdog.attempt)) return;
    if (playbackPaused) return suspendStreamWatchdog();
    failStreamAttempt(
      watchdog.attempt,
      "No video frames received",
      `No playable video frames arrived during ${Math.round(watchdog.failMs / 1000)} seconds of active loading. Playback will reconnect automatically.`
    );
  }, watchdog.failRemaining);
}

function suspendStreamWatchdog() {
  const watchdog = streamWatchdog;
  if (!watchdog || watchdog.suspended) return;
  const elapsed = Math.max(0, Date.now() - watchdog.armedAt);
  watchdog.warnRemaining = Math.max(0, watchdog.warnRemaining - elapsed);
  watchdog.failRemaining = Math.max(0, watchdog.failRemaining - elapsed);
  watchdog.suspended = true;
  clearTimeout(streamWarnTimer);
  clearTimeout(streamFailTimer);
  streamWarnTimer = null;
  streamFailTimer = null;
}

function resumeStreamWatchdog() {
  const watchdog = streamWatchdog;
  if (!watchdog || !watchdog.suspended || !currentAttempt(watchdog.attempt)) return;
  watchdog.suspended = false;
  // Resume gets a small grace window to fetch its next frame, while retaining
  // the active-loading budget accrued before Pause.
  watchdog.failRemaining = Math.max(10000, watchdog.failRemaining);
  armStreamWatchdog(watchdog);
}

function startStreamWatchdog(attempt, mode, { warnMs = STREAM_WARN_MS, failMs = STREAM_FAIL_MS, silent = false } = {}) {
  clearStreamTimers();
  const watchdog = {
    attempt, mode, failMs, silent, warned: false,
    warnRemaining: warnMs, failRemaining: failMs,
    suspended: playbackPaused, armedAt: Date.now(),
  };
  streamWatchdog = watchdog;
  if (!watchdog.suspended) armStreamWatchdog(watchdog);
}

// Lazy-load mpegts.js: local copy first, CDN fallback.
let _mpegtsLoading = null;
let _hlsLoading = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error("load failed: " + src));
    document.head.appendChild(s);
  });
}
async function ensureMpegts() {
  if (window.mpegts) return;
  if (_mpegtsLoading) return _mpegtsLoading;
  _mpegtsLoading = (async () => {
    for (const u of ["/vendor/mpegts.js", "https://cdn.jsdelivr.net/npm/mpegts.js@1.7.3/dist/mpegts.js"]) {
      try { await loadScript(u); if (window.mpegts) return; } catch {}
    }
    throw new Error("Could not load the mpegts.js player");
  })();
  return _mpegtsLoading;
}

async function ensureHls() {
  if (window.Hls) return;
  if (_hlsLoading) return _hlsLoading;
  _hlsLoading = (async () => {
    for (const u of ["/vendor/hls.min.js", "https://cdn.jsdelivr.net/npm/hls.js@1.5.15/dist/hls.min.js"]) {
      try { await loadScript(u); if (window.Hls) return; } catch {}
    }
    throw new Error("Could not load the HLS audio player");
  })();
  return _hlsLoading;
}

function destroyPlayer() {
  if (mpegtsPlayer) { try { mpegtsPlayer.destroy(); } catch {} mpegtsPlayer = null; }
}

function destroyAudioHlsPlayer() {
  if (hlsAudioPlayer) { try { hlsAudioPlayer.destroy(); } catch {} hlsAudioPlayer = null; }
}

function destroyBrowserPcmAudio() {
  const session = browserPcmAudio;
  browserPcmAudio = null;
  if (!session) return;
  session.closed = true;
  try { session.controller?.abort(); } catch {}
  try { session.processor?.disconnect(); } catch {}
  try { session.gain?.disconnect(); } catch {}
}

function setBrowserPcmOutputHeld(held) {
  const session = browserPcmAudio;
  if (!session || session.closed) return;
  session.outputHeld = Boolean(held);
  if (session.gain) {
    const now = session.ctx?.currentTime || 0;
    try {
      session.gain.gain.cancelScheduledValues(now);
      session.gain.gain.setValueAtTime(session.outputHeld ? 0 : 1, now);
    } catch {
      session.gain.gain.value = session.outputHeld ? 0 : 1;
    }
  }
}

function releaseBrowserPcmOutput() {
  setBrowserPcmOutputHeld(false);
}

function browserPcmReady(session, timeoutMs = 1400) {
  if (!session || session.closed || session.ready) return Promise.resolve(Boolean(session?.ready));
  return Promise.race([
    session.readyPromise,
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
  ]);
}

async function setRealChromeMediaPlayback(action) {
  if (!realChromeActive || !browserSessionId) return null;
  try {
    return await api.post(`/api/real-chrome/${encodeURIComponent(browserSessionId)}/media`, { action });
  } catch (error) {
    console.warn(`[real-chrome-media] ${action} failed:`, error.message);
    return null;
  }
}

function canTryMpegts() {
  return Boolean(window.MediaSource || window.ManagedMediaSource || window.mpegts);
}

function cleanupMedia(keepWatchProgress = false) {
  if (!audiobookClaimingPlayback) window.YTStreamerAudiobooks?.yieldPlayback();
  const qualityTransition = pendingQualityRestore?.adaptive && pendingQualityRestore.replay === replayFn
    ? pendingQualityRestore : null;
  if (!qualityTransition && (!recoveryReplay || recoveryReplay !== replayFn)) playbackRecovery?.reset();
  if (pendingQualityRestore?.adaptive && !qualityTransition) cancelAutoQualityTransition();
  if (queuedAutoQuality) cancelAutoQualityTransition();
  diagnosticsStats = null;
  diagnosticsMethod = null;
  diagnosticsError = null;
  if (!pendingQualityRestore) diagnosticsQualityReason = null;
  if (!keepWatchProgress) void watchProgress.stop();
  const screen = $("#screen"), video = $("#video"), img = $("#mjpeg"), canvas = $("#mjpegCanvas"), cyberdashCanvas = $("#cyberdashCanvas"), audio = $("#audio");
  void stopCyberdashPlayback({ report: true });
  screen.classList.remove("controls-interacting");
  clearFullscreenOverlayHide();
  setDesktopStreamActive(false);
  setBrowserStreamActive(false);
  try { activeCompat?.cancelAudioRecovery?.(); } catch {}
  try { activeCompat?.bufferedPlayer?.destroy?.(); } catch {}
  const preserveBufferedCanvas = qualityTransition?.transport === "mjpeg"
    || (preserveBufferedCanvasUntilFrame && replayFn === preserveBufferedCanvasReplayFn);
  const preserveCyberdashCanvas = qualityTransition?.transport === "webcodecs";
  if (preserveBufferedCanvasUntilFrame && !preserveBufferedCanvas) {
    preserveBufferedCanvasUntilFrame = false;
    preserveBufferedCanvasReplayFn = null;
  }
  screen.classList.remove("browser-mode", "browser-input-active", "browser-keyboard-active", "startup-preview");
  if (!preserveCyberdashCanvas) screen.classList.remove("cyberdash-mode");
  if (!preserveBufferedCanvas) screen.classList.remove("mjpeg-buffered-mode");
  streamAttempt++;
  clearStreamTimers();
  clearStreamNotice();
  hideSlowBufferSuggestion();
  stopStreamSeekTimer(false);
  destroyPlayer();
  destroyAudioHlsPlayer();
  destroyBrowserPcmAudio();
  clearBrowserAudioRetry();
  clearEmbedFrame();
  try { video.pause(); } catch {}
  video.onplaying = null;
  video.onerror = null;
  video.onstalled = null;
  video.onwaiting = null;
  video.onended = null;
  video.removeAttribute("src");
  try { video.load(); } catch {}
  img.onload = null;
  img.onerror = null;
  img.removeAttribute("src");
  img.style.visibility = "";
  if (canvas && !preserveBufferedCanvas) {
    const context = canvas.getContext("2d");
    context?.clearRect(0, 0, canvas.width, canvas.height);
  }
  if (cyberdashCanvas && !preserveCyberdashCanvas) {
    const context = cyberdashCanvas.getContext("2d");
    context?.clearRect(0, 0, cyberdashCanvas.width, cyberdashCanvas.height);
  }
  try { audio.pause(); } catch {}
  audio.onloadedmetadata = null;
  audio.onloadeddata = null;
  audio.oncanplay = null;
  audio.oncanplaythrough = null;
  audio.onseeked = null;
  audio.onerror = null;
  audio.onplaying = null;
  audio.onended = null;
  audio.removeAttribute("src");
  try { audio.load(); } catch {}
  activeCompat = null;
  updateBufferedMjpegDebug(null);
  audioPrompted = false;
}

function clearEmbedFrame(resetSize = true) {
  const screen = $("#screen");
  const frame = $("#embedFrame");
  if (!frame) return;
  frame.hidden = true;
  frame.removeAttribute("src");
  frame.removeAttribute("allow");
  frame.removeAttribute("width");
  frame.removeAttribute("height");
  frame.removeAttribute("frameborder");
  frame.removeAttribute("marginheight");
  frame.removeAttribute("marginwidth");
  frame.removeAttribute("scrolling");
  frame.removeAttribute("referrerpolicy");
  frame.removeAttribute("name");
  frame.allowFullscreen = false;
  frame.title = "Embedded player";
  screen.classList.remove("embed-mode");
  if (resetSize) {
    screen.style.height = "";
    screen.style.aspectRatio = "";
  }
}

function parseEmbedIframe(code) {
  const doc = new DOMParser().parseFromString(code, "text/html");
  const source = doc.querySelector("iframe");
  if (!source) throw new Error("Paste iframe embed code first");
  const src = (source.getAttribute("src") || "").trim();
  if (!/^https?:\/\//i.test(src)) throw new Error("Iframe src must start with http or https");
  return source;
}

function moonshineBlocksEmbeddedPlayer() {
  return new URLSearchParams(location.search).get("tm_stt_mode") === "moonshine";
}

function normalizedEmbedHeight(value) {
  const raw = String(value || "").trim();
  if (!raw) return "70vh";
  if (/^\d+$/.test(raw)) return `${raw}px`;
  if (/^\d+(?:\.\d+)?(px|vh|vw|vmin|vmax|rem|em|%)$/i.test(raw)) return raw;
  return "70vh";
}

function copyEmbedIframeAttributes(source, frame) {
  const allowed = ["title", "src", "scrolling", "allow", "width", "height", "frameborder", "marginheight", "marginwidth", "referrerpolicy", "name"];
  for (const attr of allowed) {
    const value = source.getAttribute(attr);
    if (value != null) frame.setAttribute(attr, value);
  }
  const fullscreenValue = source.getAttribute("allowfullscreen");
  frame.allowFullscreen = source.hasAttribute("allowfullscreen") && fullscreenValue !== "false";
  if (frame.allowFullscreen) frame.setAttribute("allowfullscreen", fullscreenValue || "true");
  frame.title = source.getAttribute("title") || "Embedded player";
}

function requestEmbedAutoplay(source) {
  const src = source.getAttribute("src");
  if (!src) return;
  const url = new URL(src);
  if (!url.searchParams.has("autoplay")) url.searchParams.set("autoplay", "1");
  if (!url.searchParams.has("muted")) url.searchParams.set("muted", "1");
  if (!url.searchParams.has("mute")) url.searchParams.set("mute", "1");
  if (!url.searchParams.has("playsinline")) url.searchParams.set("playsinline", "1");
  source.setAttribute("src", url.toString());
  const permissions = new Set((source.getAttribute("allow") || "").split(";").map((value) => value.trim()).filter(Boolean));
  permissions.add("autoplay");
  source.setAttribute("allow", [...permissions].join("; "));
}

function renderEmbedCode(code, heightValue) {
  const source = parseEmbedIframe(code);
  if (moonshineBlocksEmbeddedPlayer()) {
    throw new Error("Embedded website players are unavailable in Moonshine mode. Choose Whisper Tiny or Base, then reopen the player.");
  }
  requestEmbedAutoplay(source);
  stopDesktopHlsSession();
  stopDesktopAudioHlsSession();
  cleanupMedia();
  resetPauseControl(true);
  stopStreamSeekTimer(true);
  setDesktopStreamActive(false);
  desktopInputActive = false;
  desktopInputPointerId = null;
  resetDesktopZoom();
  renderDesktopInputUi();

  const screen = $("#screen");
  const frame = $("#embedFrame");
  copyEmbedIframeAttributes(source, frame);
  frame.hidden = false;
  screen.style.height = normalizedEmbedHeight(heightValue || $("#embedHeight")?.value);
  screen.style.aspectRatio = "auto";
  screen.classList.remove("loading", "video-mode", "mjpeg-mode", "mjpeg-buffered-mode", "browser-mode", "browser-input-active");
  screen.classList.add("playing", "embed-mode");
  activeEmbedCode = code;
  activeEmbedHeight = heightValue || $("#embedHeight")?.value || "";
  replayFn = () => renderEmbedCode(activeEmbedCode, activeEmbedHeight);
  $("#nowPlaying").textContent = frame.title || "Embed Player";
  $("#stopBtn").disabled = false;
  $("#restreamBtn").disabled = false;
  setBadge("live", "EMBED");
  $("#embedStatus").textContent = "Loaded · autoplay requested";
  if (isMobileMode()) setPlayerDropdownOpen(true);
}

function loadEmbedFromInput() {
  const input = $("#embedCodeInput");
  const code = input.value.trim();
  if (!code) {
    toast("Paste iframe embed code first", true);
    input.focus();
    return;
  }
  try {
    renderEmbedCode(code, $("#embedHeight").value);
  } catch (e) {
    $("#embedStatus").textContent = e.message;
    toast(e.message, true);
  }
}

function getLocalSavedEmbeds() {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_EMBEDS_KEY) || "[]");
    return Array.isArray(saved) ? saved.filter((item) => item && typeof item.code === "string") : [];
  } catch {
    return [];
  }
}

async function loadSavedEmbeds() {
  const local = getLocalSavedEmbeds();
  if (local.length) {
    await Promise.all(local.map((item) => api.post("/api/saved-embeds", item)));
    localStorage.removeItem(SAVED_EMBEDS_KEY);
  }
  state.savedEmbeds = await api.get("/api/saved-embeds");
  state.savedEmbedsLoaded = true;
  renderSavedEmbeds();
}

function formatEmbedSavedDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Saved date unavailable";
  return `Saved ${date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;
}

function renderSavedEmbeds() {
  const list = $("#embedSavedList");
  if (!list) return;
  const saved = state.savedEmbeds;
  $("#embedSavedCount").textContent = `${saved.length} saved`;
  if (!saved.length) {
    list.innerHTML = '<div class="embed-saved-empty">No saved iframe codes yet.</div>';
    return;
  }
  list.innerHTML = saved.map((item) => `
    <article class="embed-saved-row" data-embed-id="${esc(item.id)}">
      <div class="embed-saved-info">
        <strong>${esc(item.title || "Embedded player")}</strong>
        <span class="embed-saved-src">${esc(item.src || "Iframe code")}</span>
        <time datetime="${esc(item.savedAt || "")}">${esc(formatEmbedSavedDate(item.savedAt))}</time>
      </div>
      <div class="embed-saved-actions">
        <button class="btn small" type="button" data-embed-action="load">Load</button>
        <button class="btn small danger" type="button" data-embed-action="delete">Delete</button>
      </div>
    </article>`).join("");
}

async function saveEmbedFromInput() {
  const code = $("#embedCodeInput").value.trim();
  if (!code) {
    toast("Paste iframe embed code first", true);
    $("#embedCodeInput").focus();
    return;
  }
  try {
    const source = parseEmbedIframe(code);
    const saved = await api.post("/api/saved-embeds", {
      title: source.getAttribute("title") || "Embedded player",
      src: source.getAttribute("src") || "",
      code,
      height: $("#embedHeight").value.trim(),
      savedAt: new Date().toISOString(),
    });
    const existingIndex = state.savedEmbeds.findIndex((item) => item.id === saved.id);
    if (existingIndex >= 0) state.savedEmbeds.splice(existingIndex, 1);
    state.savedEmbeds.unshift(saved);
    renderSavedEmbeds();
    $("#embedStatus").textContent = "Saved";
    toast("Iframe code saved");
  } catch (e) {
    $("#embedStatus").textContent = e.message;
    toast(e.message, true);
  }
}

async function handleSavedEmbedClick(e) {
  const button = e.target.closest("[data-embed-action]");
  const row = button?.closest("[data-embed-id]");
  if (!button || !row) return;
  const saved = state.savedEmbeds;
  const item = saved.find((entry) => entry.id === row.dataset.embedId);
  if (!item) return;
  if (button.dataset.embedAction === "delete") {
    try {
      await api.del(`/api/saved-embeds/${encodeURIComponent(item.id)}`);
    } catch (error) {
      toast(error.message, true);
      return;
    }
    state.savedEmbeds = saved.filter((entry) => entry.id !== item.id);
    renderSavedEmbeds();
    $("#embedStatus").textContent = "Saved iframe deleted";
    toast("Saved iframe deleted");
    return;
  }
  $("#embedCodeInput").value = item.code;
  $("#embedHeight").value = item.height || "70vh";
  try {
    renderEmbedCode(item.code, item.height);
  } catch (error) {
    $("#embedStatus").textContent = error.message;
    toast(error.message, true);
  }
}

function openEmbed() {
  if (!EMBED_FEATURE_VISIBLE) {
    setMode("watch");
    return;
  }
  setMode("embed");
  renderSavedEmbeds();
  loadSavedEmbeds().catch((error) => {
    $("#embedStatus").textContent = error.message;
    toast(error.message, true);
  });
  const input = $("#embedCodeInput");
  if (input && !input.value.trim()) input.value = DEFAULT_EMBED_CODE;
  requestAnimationFrame(() => {
    input?.focus();
    input?.select();
  });
}

function startCompatAudio(notify = false) {
  if (activeCompat?.browserPcm) return startBrowserPcmAudio(activeCompat.audioUrl, notify);
  const audio = $("#audio");
  if (!activeCompat?.audioUrl || !soundOn) return null;
  if (!audio.src && !hlsAudioPlayer) audio.src = activeCompat.audioUrl;
  audio.muted = false;
  const play = audio.play();
  if (play?.catch) {
    play.catch(() => {
      if (notify && !audioPrompted) {
        audioPrompted = true;
        toast("Tap the sound button to start audio");
      }
    });
  }
  return play || null;
}

function clearBrowserAudioRetry() {
  clearTimeout(browserAudioRetryTimer);
  browserAudioRetryTimer = null;
}

function maybeStartBrowserAudio(notify = false) {
  if (!browserStreamActive || !activeCompat?.browserAudio || !activeCompat.audioUrl || !soundOn || playbackPaused) return null;
  if (activeCompat.browserPcm) {
    if (browserPcmAudio?.outputHeld && !activeCompat.playbackStarted) return browserPcmAudio.readyPromise;
    return startBrowserPcmAudio(activeCompat.audioUrl, notify);
  }
  const audio = $("#audio");
  if (!audio || (!audio.paused && audio.readyState > HTMLMediaElement.HAVE_NOTHING)) return null;
  return startCompatAudio(notify);
}

function scheduleBrowserAudioRetry(attempt, notify = false) {
  clearBrowserAudioRetry();
  browserAudioRetryTimer = setTimeout(() => {
    browserAudioRetryTimer = null;
    if (!currentAttempt(attempt) || !browserStreamActive || !activeCompat?.browserAudio || !soundOn || playbackPaused) return;
    maybeStartBrowserAudio(notify);
    scheduleBrowserAudioRetry(attempt, false);
  }, 1500);
}

function retryBrowserAudioFromGesture() {
  maybeStartBrowserAudio(false);
}

function loadCompatVideo(attempt, mjpegUrl) {
  const img = $("#mjpeg");
  if (!currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl || activeCompat.videoStarted) return;
  activeCompat.videoStarted = true;
  img.src = mjpegUrl;
}

function audioReadyForSync(audio) {
  return audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
}

function canUseBrowserPcmAudio() {
  return Boolean(window.AudioContext || window.webkitAudioContext);
}

function ensureBrowserPcmContext() {
  if (!canUseBrowserPcmAudio()) return null;
  if (browserPcmSharedContext && browserPcmSharedContext.state !== "closed") return browserPcmSharedContext;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  try {
    browserPcmSharedContext = new AudioCtx({ sampleRate: 48000, latencyHint: "interactive" });
  } catch {
    browserPcmSharedContext = new AudioCtx({ latencyHint: "interactive" });
  }
  return browserPcmSharedContext;
}

function primeBrowserAudioFromGesture() {
  const ctx = ensureBrowserPcmContext();
  const resumed = ctx?.resume?.();
  if (resumed?.catch) resumed.catch(() => {});
}

function isBrowserPcmUrl(url) {
  return /\/stream\/browser-pcm(?:[?#]|$)/i.test(String(url || ""));
}

function withUrlParam(url, key, value) {
  const parsed = new URL(url, window.location.origin);
  parsed.searchParams.set(key, String(value));
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function pcmUrlWithRate(url, rate) {
  const parsed = new URL(url, window.location.origin);
  parsed.searchParams.set("rate", String(rate));
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function appendPcmChunk(session, value) {
  if (!value?.byteLength || session.closed) return;
  let bytes = value;
  if (session.carry?.byteLength) {
    const merged = new Uint8Array(session.carry.byteLength + value.byteLength);
    merged.set(session.carry, 0);
    merged.set(value, session.carry.byteLength);
    bytes = merged;
    session.carry = null;
  }
  const usable = bytes.byteLength - (bytes.byteLength % 4);
  if (usable !== bytes.byteLength) session.carry = bytes.slice(usable);
  if (usable < 4) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, usable);
  const frames = usable / 4;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0, frame = 0; i < usable; i += 4, frame += 1) {
    left[frame] = view.getInt16(i, true) / 32768;
    right[frame] = view.getInt16(i + 2, true) / 32768;
  }
  session.chunks.push({ left, right, offset: 0, frames });
  session.queuedFrames += frames;
  if (!session.ready && session.queuedFrames >= session.targetFrames) {
    session.ready = true;
    session.readyAt = performance.now();
    session.readyResolve?.(true);
    session.readyResolve = null;
  }
  while (session.queuedFrames > session.maxFrames && session.chunks.length > 1) {
    const dropped = session.chunks.shift();
    session.queuedFrames -= (dropped.frames - dropped.offset);
    session.discontinuity = true;
  }
}

function fillPcmSilence(session, leftOut, rightOut, start = 0) {
  const fadeFrames = Math.min(session.fadeFrames, leftOut.length - start);
  const needsFade = Math.abs(session.lastLeft || 0) > 0.0001 || Math.abs(session.lastRight || 0) > 0.0001;
  let index = start;
  if (needsFade && fadeFrames > 0) {
    for (let i = 0; i < fadeFrames; i += 1) {
      const gain = 1 - ((i + 1) / fadeFrames);
      leftOut[index] = (session.lastLeft || 0) * gain;
      if (rightOut !== leftOut) rightOut[index] = (session.lastRight || 0) * gain;
      index += 1;
    }
  }
  leftOut.fill(0, index);
  if (rightOut !== leftOut) rightOut.fill(0, index);
  session.lastLeft = 0;
  session.lastRight = 0;
  session.starved = true;
}

function copyPcmFrames(session, chunk, leftOut, rightOut, start, count) {
  let offset = chunk.offset;
  let written = 0;
  if (session.discontinuity || session.fadeInRemaining > 0) {
    if (!session.fadeInRemaining) {
      session.fadeInRemaining = session.fadeFrames;
      session.fadeStartLeft = session.lastLeft || 0;
      session.fadeStartRight = session.lastRight || 0;
      session.discontinuity = false;
    }
    const fadeCount = Math.min(count, session.fadeInRemaining);
    for (let i = 0; i < fadeCount; i += 1) {
      const t = (session.fadeFrames - session.fadeInRemaining + i + 1) / session.fadeFrames;
      const left = chunk.left[offset + i];
      const right = chunk.right[offset + i];
      leftOut[start + i] = session.fadeStartLeft + ((left - session.fadeStartLeft) * t);
      if (rightOut !== leftOut) rightOut[start + i] = session.fadeStartRight + ((right - session.fadeStartRight) * t);
      session.fadeInRemaining -= 1;
    }
    written = fadeCount;
    offset += fadeCount;
  }
  if (written < count) {
    leftOut.set(chunk.left.subarray(offset, offset + count - written), start + written);
    if (rightOut !== leftOut) rightOut.set(chunk.right.subarray(offset, offset + count - written), start + written);
  }
  const lastIndex = chunk.offset + count - 1;
  session.lastLeft = chunk.left[lastIndex] || 0;
  session.lastRight = chunk.right[lastIndex] || 0;
}

function renderPcmAudio(session, event) {
  const leftOut = event.outputBuffer.getChannelData(0);
  const rightOut = event.outputBuffer.numberOfChannels > 1 ? event.outputBuffer.getChannelData(1) : leftOut;
  if (session.starved && session.queuedFrames < session.targetFrames) {
    fillPcmSilence(session, leftOut, rightOut);
    return;
  }
  if (session.starved) {
    session.starved = false;
    session.discontinuity = true;
  }
  if (session.queuedFrames > session.maxFrames) {
    while (session.queuedFrames > session.targetFrames && session.chunks.length > 1) {
      const dropped = session.chunks.shift();
      session.queuedFrames -= (dropped.frames - dropped.offset);
      session.discontinuity = true;
    }
  }
  let written = 0;
  while (written < leftOut.length) {
    const chunk = session.chunks[0];
    if (!chunk) {
      fillPcmSilence(session, leftOut, rightOut, written);
      break;
    }
    const available = chunk.frames - chunk.offset;
    const count = Math.min(available, leftOut.length - written);
    copyPcmFrames(session, chunk, leftOut, rightOut, written, count);
    chunk.offset += count;
    session.queuedFrames -= count;
    written += count;
    if (chunk.offset >= chunk.frames) session.chunks.shift();
  }
}

async function startBrowserPcmAudio(audioUrl, notify = false, { holdOutput = false } = {}) {
  if (!audioUrl || !soundOn) return null;
  if (!canUseBrowserPcmAudio()) {
    if (notify && !audioPrompted) {
      audioPrompted = true;
      toast("Low-latency audio is not supported here");
    }
    return null;
  }
  if (browserPcmAudio && browserPcmAudio.url === audioUrl && !browserPcmAudio.closed) {
    setBrowserPcmOutputHeld(holdOutput);
    const resumed = browserPcmAudio.ctx?.resume?.();
    if (resumed?.catch) resumed.catch(() => {});
    await browserPcmReady(browserPcmAudio);
    return resumed || null;
  }
  destroyBrowserPcmAudio();
  const ctx = ensureBrowserPcmContext();
  if (!ctx) throw new Error("Core Tap audio requires Web Audio support.");
  const processor = ctx.createScriptProcessor(1024, 0, 2);
  let readyResolve = null;
  const readyPromise = new Promise((resolve) => { readyResolve = resolve; });
  const gain = ctx.createGain();
  gain.gain.value = holdOutput ? 0 : 1;
  const session = {
    url: audioUrl,
    ctx,
    processor,
    gain,
    controller: new AbortController(),
    chunks: [],
    queuedFrames: 0,
    targetFrames: Math.round(ctx.sampleRate * 0.05),
    maxFrames: Math.round(ctx.sampleRate * 0.12),
    ready: false,
    readyAt: 0,
    readyPromise,
    readyResolve,
    outputHeld: Boolean(holdOutput),
    fadeFrames: Math.max(64, Math.round(ctx.sampleRate * 0.003)),
    fadeInRemaining: 0,
    fadeStartLeft: 0,
    fadeStartRight: 0,
    lastLeft: 0,
    lastRight: 0,
    starved: true,
    discontinuity: false,
    carry: null,
    error: null,
    closed: false,
  };
  browserPcmAudio = session;
  processor.onaudioprocess = (event) => renderPcmAudio(session, event);
  processor.connect(gain);
  gain.connect(ctx.destination);
  const resume = ctx.resume();
  if (resume?.catch) {
    resume.catch(() => {
      if (notify && !audioPrompted) {
        audioPrompted = true;
        toast("Tap the player to start audio");
      }
    });
  }
  const streamUrl = pcmUrlWithRate(audioUrl, Math.round(ctx.sampleRate || 48000));
  fetch(streamUrl, { cache: "no-store", signal: session.controller.signal }).then(async (response) => {
    if (!response.ok || !response.body) {
      let detail = "";
      try {
        const raw = await response.text();
        try { detail = JSON.parse(raw)?.error || raw; } catch { detail = raw; }
      } catch {}
      throw new Error(detail || `PCM audio failed: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    while (!session.closed) {
      const { value, done } = await reader.read();
      if (done) break;
      appendPcmChunk(session, value);
    }
  }).catch((error) => {
    if (!session.closed && error.name !== "AbortError") {
      session.error = error;
      session.readyResolve?.(false);
      session.readyResolve = null;
      console.warn("[browser-pcm-audio] stream failed:", error.message);
      if (notify) toast(error.message, true);
    }
  });
  const ready = await browserPcmReady(session, 3000);
  if (!ready) {
    const error = session.error || new Error("Core Tap audio did not start within 3 seconds.");
    destroyBrowserPcmAudio();
    throw error;
  }
  return resume || null;
}

function measuredAudioStartupDelayMs(startedAt) {
  if (!startedAt) return 0;
  return Math.max(0, Math.min(5000, Math.round(performance.now() - startedAt)));
}

function bufferedMjpegSupported() {
  const canvas = $("#mjpegCanvas");
  return Boolean(window.BufferedMjpeg?.BufferedMjpegPlayer
    && window.BufferedMjpeg?.supportsBufferedMjpeg?.(canvas));
}

function updateBufferedMjpegDebug(stats = null) {
  window.__YT_STREAMER_BUFFER_STATS__ = stats ? { ...stats, updatedAt: Date.now() } : null;
  if (stats) {
    diagnosticsStats = { ...stats };
    diagnosticsMethod = activeCompat?.frameFormat === "jxl" ? "jxl" : "mjpeg";
  }
}

function markBufferedStreamPlaying(attempt, stats = null, { revealControls = true } = {}) {
  if (!currentAttempt(attempt)) return;
  clearStreamTimers();
  clearStreamNotice();
  $("#screen").classList.remove("loading");
  const buffered = Number(stats?.queueSeconds || 0);
  const suffix = buffered > 0 ? " · " + buffered.toFixed(1) + "s buf" : "";
  const actualModeLabel = activeCompat?.frameFormat === "jxl"
    ? (activeCompat?.decodeEngine === "wasm"
      ? `JXL WASM EXP · 480p / ${activeCompat?.jxlFps || 12} FPS max`
      : "JXL EXP · up to 12 FPS")
    : "▶ " + currentSettingsLabel();
  setBadge("live", actualModeLabel + suffix, { revealControls });
  if (streamSeek.seekable) {
    if (!streamSeek.timer) startStreamSeekTimer();
  }
  maybeRestorePlaybackAfterQualitySwitch(attempt);
}

function finishBufferedStream(attempt) {
  if (!currentAttempt(attempt)) return;
  const recovery = playbackRecoverySample();
  if (streamSeek.duration && getStreamCurrentTime() < streamSeek.duration - 5
      && playbackRecovery?.request("early-end", { ...recovery, ended: false })) return;
  markProcessedDownloadWatched();
  void watchProgress.save(streamSeek.duration ? { positionSeconds: streamSeek.duration } : {});
  clearStreamTimers();
  stopStreamSeekTimer(false);
  if (streamSeek.duration) {
    streamSeek.startAt = streamSeek.duration;
    updateStreamSeekUi(streamSeek.duration);
  } else {
    updateStreamSeekUi();
  }
  $("#screen").classList.remove("loading");
  setBadge("paused", "■ ENDED");
  resetPauseControl(true);
  void handleAutoplayEnd();
}

function retryBufferedAudioFromGesture() {
  return Boolean(activeCompat?.bufferedPlayer?.retryFromGesture?.());
}

function playBufferedMjpegStream({ mjpegUrl, audioUrl }, label, meta = {}) {
  globalThis.ytStreamerVlcCast?.setSource({mjpegUrl,audioUrl},meta);
  if (!bufferedMjpegSupported()) {
    playCompatStream({ mjpegUrl, audioUrl }, label, {
      ...meta, looseAudioSync: Boolean(meta.silentAudioAutoplayFallback || meta.looseAudioSync),
    });
    if (!meta.silentAudioAutoplayFallback) {
      showStreamNotice(
        "warning",
        "Buffered playback unavailable",
        "This browser cannot use streaming fetch + canvas playback, so YT Streamer is using the legacy MJPEG player."
      );
    }
    return;
  }

  if (legacy.playing && !meta.keepLegacyState) {
    state.legacyPlayingId = null;
    legacy.playing = null;
    legacy.resolution = null;
    renderLegacyLibrary();
  }

  const screen = $("#screen");
  const canvas = $("#mjpegCanvas");
  const audio = $("#audio");
  const replacedWasmPlayback = activeCompat?.buffered && activeCompat?.decodeEngine === "wasm";
  cleanupMedia(Boolean(meta.watchHistoryKey && watchProgress.session?.key === meta.watchHistoryKey));
  // A seek to any position (including zero) must discard uninterruptible
  // pending decodes from the superseded JXL worker.
  if (meta.experimentalJxl && jxlWasmDecoder && replacedWasmPlayback) {
    const previous = jxlWasmDecoder;
    jxlWasmDecoder = previous.recreate();
    jxlWasmDecoder.profile = previous.profile;
  }
  resetPauseControl(false);
  if (meta.autoplayContext) {
    setAutoplayContext(meta.autoplayContext.kind, meta.autoplayContext.itemId, meta.autoplayContext.queue);
  } else {
    setAutoplayContext();
  }
  configureStreamSeek(meta, meta.startAt || 0);

  const attempt = streamAttempt;
  const quietTransition = Boolean(pendingQualityRestore?.silent);
  const startupTrace = meta.startupTrace || null;
  if (startupTrace && !Number.isFinite(startupTrace.playerStartedAt)) startupTrace.playerStartedAt = performance.now();
  let bufferedUrl = withUrlParam(
    meta.experimentalJxl ? withUrlParam(mjpegUrl, "format", "jxl") : mjpegUrl,
    "buffered", "1"
  );
  // Conservative Tesla experiment only: do not apply resolution or FPS limits
  // to native JPEG XL, standard MJPEG, or WebCodecs playback.
  if (meta.experimentalJxl && jxlWasmDecoder) {
    const chosenFps = jxlWasmDecoder.profile?.fps === 15 ? 15 : 12;
    bufferedUrl = withUrlParam(withUrlParam(bufferedUrl, "height", "480"), "fps", String(chosenFps));
    bufferedUrl = withUrlParam(bufferedUrl, "wasm", "1");
  }
  setSlowBufferSuggestionScope(bufferedUrl);
  let audioFailed = false;
  const parsed = new URL(bufferedUrl, window.location.origin);
  const requestedFps = Math.max(1, Number(parsed.searchParams.get("fps") || $("#ctlFps").value || 24));
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID) autoQualityController?.beginAttempt();
  const bufferPolicy = adaptiveBufferPolicy();
  window.__YT_STREAMER_BUFFER_POLICY__ = { ...bufferPolicy, selectedAt: Date.now() };
  let adaptiveBufferLearned = false;
  reportPlaybackEvent("buffered_start", {
    label,
    streamUrl: bufferedUrl,
    reason: `fps=${requestedFps};buffer=${bufferPolicy.id}:${bufferPolicy.startupSeconds}/${bufferPolicy.maxQueueSeconds}/${bufferPolicy.rebufferSeconds}`,
    timing: playbackStartupTiming(startupTrace),
  });

  $("#nowPlaying").textContent = label || "Playing";
  $("#stopBtn").disabled = false;
  $("#restreamBtn").disabled = false;
  screen.classList.remove("video-mode", "mjpeg-mode", "startup-preview");
  screen.classList.add("playing", "loading", "mjpeg-buffered-mode");
  if (!quietTransition) {
    setBadge("reconnecting", "Buffering 0.0 / " + bufferPolicy.startupSeconds.toFixed(1) + "s");
  }
  startStreamWatchdog(attempt, "Buffered MJPEG playback", {
    warnMs: COMPAT_STREAM_WARN_MS,
    failMs: COMPAT_STREAM_FAIL_MS,
    silent: quietTransition,
  });

  activeCompat = {
    mjpegUrl: bufferedUrl,
    audioUrl,
    audioReady: !audioUrl || !soundOn,
    videoReady: false,
    videoStarted: true,
    playbackStarted: false,
    buffered: true,
    frameFormat: meta.experimentalJxl ? "jxl" : "jpeg",
    decodeEngine: meta.experimentalJxl ? (jxlWasmDecoder ? "wasm" : "native") : "native",
    jxlFps: meta.experimentalJxl && jxlWasmDecoder ? (jxlWasmDecoder.profile?.fps || 12) : 12,
    bufferedPlayer: null,
    browserAudio: false,
    browserPcm: false,
    audioStatus: !soundOn ? "muted" : (audioUrl ? "starting" : "source"),
  };
  updateActivePlaybackStatus();

  let player = null;
  let loggedPlaying = false;
  let jxlFallbackInProgress = false;
  let loggedRebufferCount = 0;
  let audioLoadTimer = null;
  let audioFailureHandled = false;
  let audioRepairPromise = null;
  let resolveAudioRepair = null;
  let rejectAudioRepair = null;
  let audioRepairActive = false;
  let audioPrimeToken = 0;
  let initialAudioPrimed = false;
  let intentionalAudioAbortToken = 0;
  let repairBaseLocal = 0;
  let repairAlignmentReloaded = false;
  let repairSeekAttempted = false;
  let repairAlignmentComplete = false;
  const cancelAudioTimers = () => {
    clearTimeout(audioLoadTimer);
    audioLoadTimer = null;
  };
  player = new window.BufferedMjpeg.BufferedMjpegPlayer({
    url: bufferedUrl,
    canvas,
    audio,
    fps: requestedFps,
    frameFormat: meta.experimentalJxl ? "jxl" : "jpeg",
    frameDecoder: meta.experimentalJxl && jxlWasmDecoder ? (blob) => jxlWasmDecoder.decode(blob) : undefined,
    audioClockOffset: meta.audioElementStartAt || 0,
    sessionId: attempt,
    isCurrent: (sessionId) => currentAttempt(sessionId)
      && activeCompat?.bufferedPlayer === player
      && activeCompat?.mjpegUrl === bufferedUrl,
    audioEnabled: () => Boolean(audioUrl && soundOn && !audioFailed
      && !["retrying", "gesture-required"].includes(activeCompat?.audioStatus)),
    startupSeconds: bufferPolicy.startupSeconds,
    rebufferSeconds: bufferPolicy.rebufferSeconds,
    maxQueueSeconds: bufferPolicy.maxQueueSeconds,
    maxQueueBytes: 24 * 1024 * 1024,
    maxFrameBytes: meta.experimentalJxl ? 4 * 1024 * 1024 : 3 * 1024 * 1024,
    onState: (stateName, detail = {}) => {
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      const stats = detail.stats || player.getStats();
      updateBufferedMjpegDebug(stats);
      if (stateName === "buffering") {
        const initialBuffer = !activeCompat.playbackStarted && !stats.renderedFrames;
        if (initialBuffer) screen.classList.add("loading");
        else screen.classList.remove("loading");
        if (detail.reason === "audio" || detail.reason === "resume") cancelSlowBufferSuggestionSchedule();
        else scheduleSlowBufferSuggestion(attempt, { reason: detail.reason || "rebuffer", label, streamUrl: bufferedUrl, stats });
        if (stats.rebufferCount > loggedRebufferCount) {
          loggedRebufferCount = stats.rebufferCount;
          if (streamQualitySelection !== AUTO_STREAM_QUALITY_ID) {
            const learned = learnAdaptiveBufferProfile(stats, { force: true });
            if (learned) {
              reportPlaybackEvent("adaptive_buffer_learned", {
                label,
                streamUrl: bufferedUrl,
                reason: learned.grade,
                message: `${learned.previousTier}->${learned.nextTier}`,
                stats,
              });
            }
          }
          reportPlaybackEvent("buffered_rebuffer", { label, streamUrl: bufferedUrl, reason: detail.reason, stats });
        }
        const buffered = Number(detail.bufferedSeconds ?? stats.queueSeconds ?? 0);
        const target = Number(detail.targetSeconds || (stats.renderedFrames ? stats.recoveryTargetSeconds || bufferPolicy.rebufferSeconds : bufferPolicy.startupSeconds));
        if (playbackPaused) {
          setBadge("paused", "Ⅱ PAUSED", { revealControls: false });
        } else if (initialBuffer && !quietTransition) {
          if (detail.reason === "audio") {
            setBadge("reconnecting", "Buffering audio · " + buffered.toFixed(1) + "s video ready");
          } else {
            setBadge("reconnecting", "Buffering " + buffered.toFixed(1) + " / " + target.toFixed(1) + "s");
          }
        }
        return;
      }
      if (stateName === "autoplay-blocked") {
        cancelSlowBufferSuggestionSchedule();
        screen.classList.remove("loading");
        setBadge("reconnecting", "▶ Tap to start audio");
        showStreamNotice(
          "warning",
          "Playback needs a tap",
          "Audio is ready, but the browser requires a user gesture. Tap the player or Resume to start synchronized playback."
        );
        return;
      }
      if (stateName === "syncing") {
        screen.classList.remove("loading");
        scheduleSlowBufferSuggestion(attempt, { reason: "syncing", label, streamUrl: bufferedUrl, stats });
        if (!activeCompat.playbackStarted && !quietTransition) {
          setBadge("reconnecting", "Catching up video…");
        }
        return;
      }
      if (stateName === "playing") {
        cancelSlowBufferSuggestionSchedule();
        screen.classList.remove("startup-preview");
        activeCompat.playbackStarted = true;
        activeCompat.videoReady = true;
        // Audio may have emitted its playing event before video left the
        // startup buffer. Mark it synchronized only once both are playing.
        if (soundOn && audioUrl && !audioFailed && !audioRepairActive
            && audioReadyForSync(audio) && !audio.paused
            && activeCompat.audioStatus !== "synced") {
          activeCompat.audioStatus = "synced";
          updateActivePlaybackStatus();
        }
        if (!loggedPlaying) {
          loggedPlaying = true;
          reportPlaybackEvent("buffered_playing", {
            label,
            streamUrl: bufferedUrl,
            stats,
            timing: playbackStartupTiming(startupTrace, stats),
            diagnosis: bufferedSlowdownDiagnosis(stats, "playing").kind,
          });
        }
        markBufferedStreamPlaying(attempt, stats, { revealControls: !quietTransition });
        return;
      }
      if (stateName === "background") {
        setBadge("paused", "Paused in background");
      }
    },
    onMilestone: (name, detail = {}) => {
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      const stats = detail.stats || player.getStats();
      if (name === "first-picture") {
        screen.classList.add("startup-preview");
        if (!quietTransition) {
          setBadge("reconnecting", "Preview ready · buffering for smooth playback", { revealControls: false });
        }
      }
      reportPlaybackEvent("buffered_" + String(name).replace(/-/g, "_"), {
        label,
        streamUrl: bufferedUrl,
        stats,
        timing: playbackStartupTiming(startupTrace, stats),
        diagnosis: bufferedSlowdownDiagnosis(stats, stats.state).kind,
      });
    },
    onStats: (stats) => {
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      if (Number(stats.renderedFrames || 0) > 0) {
        preserveBufferedCanvasUntilFrame = false;
        preserveBufferedCanvasReplayFn = null;
        finishAutoQualityTransition("playing", attempt);
        noteRecoveredFrame(attempt);
      }
      updateBufferedMjpegDebug(stats);
      reportPeriodicPlaybackSample({ attempt, method: "mjpeg", label, streamUrl: bufferedUrl, stats });
      if (!meta.experimentalJxl && maybeAdaptAutoQuality(stats)) return;
      if (stats.state === "buffering") {
        const target = stats.renderedFrames ? Number(stats.recoveryTargetSeconds || bufferPolicy.rebufferSeconds) : bufferPolicy.startupSeconds;
        if (playbackPaused) {
          setBadge("paused", "Ⅱ PAUSED", { revealControls: false });
        } else if (!activeCompat.playbackStarted && !quietTransition) {
          setBadge("reconnecting", "Buffering " + stats.queueSeconds.toFixed(1) + " / " + target.toFixed(1) + "s", { revealControls: false });
        }
      } else if (stats.state === "paused") {
        setBadge("paused", "Ⅱ PAUSED · " + stats.queueSeconds.toFixed(1) + "s buf", { revealControls: false });
      } else if (stats.state === "playing") {
        if (streamQualitySelection !== AUTO_STREAM_QUALITY_ID
            && !adaptiveBufferLearned
            && stats.renderedFrames >= Math.max(1, Math.round(stats.fps * 8))) {
          adaptiveBufferLearned = true;
          const learned = learnAdaptiveBufferProfile(stats);
          if (learned) {
            reportPlaybackEvent("adaptive_buffer_learned", {
              label,
              streamUrl: bufferedUrl,
              reason: learned.grade,
              message: `${learned.previousTier}->${learned.nextTier}`,
              stats,
            });
          }
        }
        const diagnosis = bufferedSlowdownDiagnosis(stats, "renderer");
        if (diagnosis.kind === "renderer" && stats.renderedFrames >= Math.max(1, Math.round(stats.fps * 3))) {
          scheduleSlowBufferSuggestion(attempt, { reason: "renderer", label, streamUrl: bufferedUrl, stats });
        }
        if (stats.renderedFrames % Math.max(1, Math.round(stats.fps)) === 0) {
          // Refresh the live badge text without waking fullscreen controls every second.
          markBufferedStreamPlaying(attempt, stats, { revealControls: false });
        }
      }
    },
    onError: (error) => {
      if (!currentAttempt(attempt)) return;
      // Ignore late errors from a JXL player intentionally replaced by another mode.
      if (meta.experimentalJxl && (jxlFallbackInProgress || youtubePlaybackMethod !== "jxl")) return;
      if (meta.experimentalJxl && youtubePlaybackMethod === "jxl") {
        jxlFallbackInProgress = true;
        youtubePlaybackMethod = "mjpeg";
        localStorage.setItem(YOUTUBE_PLAYBACK_METHOD_KEY, "mjpeg");
        renderYoutubePlaybackMethod();
        toast("JPEG XL unavailable or decode failed · returning to MJPEG", true);
        const fallbackPosition = streamSeek.seekable ? streamReplayTime() : 0;
        queueMicrotask(() => {
          releaseJxlWasmDecoder();
          if (!currentAttempt(attempt) || !replayFn) return;
          const result = replayFn(fallbackPosition);
          if (result?.catch) result.catch((failure) => toast(failure.message, true));
        });
        return;
      }
      reportPlaybackEvent("buffered_error", {
        label,
        streamUrl: bufferedUrl,
        message: error?.message || String(error || ""),
        errorName: error?.name || "Error",
        stats: player?.getStats?.(),
      });
      failStreamAttempt(
        attempt,
        "Buffered MJPEG playback failed",
        streamErrorDetail(error?.message || "The browser could not parse or render the MJPEG stream.")
      );
    },
    onEnded: () => {
      reportPlaybackEvent("buffered_ended", { label, streamUrl: bufferedUrl, stats: player?.getStats?.() });
      finishBufferedStream(attempt);
    },
  });

  activeCompat.bufferedPlayer = player;
  const settleAudioRepair = (error = null) => {
    const resolve = resolveAudioRepair;
    const reject = rejectAudioRepair;
    resolveAudioRepair = rejectAudioRepair = null;
    audioRepairPromise = null;
    if (error) reject?.(error);
    else resolve?.(true);
  };
  const handleBufferedAudioFailure = (reason) => {
    if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
    const errorName = reason?.name || "";
    const message = reason?.message || String(reason || "Audio source failed");
    // Safari may reject play() even though the source is valid. That is a
    // gesture requirement, not evidence that the transport needs reloading.
    if (errorName === "NotAllowedError" || /notallowederror/i.test(message)) {
      audioFailureHandled = true;
      cancelAudioTimers();
      audioFailed = true;
      activeCompat.audioReady = true;
      activeCompat.audioStatus = "gesture-required";
      player.setAudioDisabled(true, player.currentTime());
      player.setAudioReady(true, { playable: false });
      updateActivePlaybackStatus();
      // A hands-free URL playback must keep its video visible without an
      // interrupting audio-permission dialog. The audio retry affordance remains
      // available in the player after the next user gesture.
      if (!meta.silentAudioAutoplayFallback) {
        showStreamNotice("warning", "Tap to start audio", "Your browser requires a tap before audio can play. Tap Retry audio when ready.");
      }
      settleAudioRepair();
      return;
    }
    // Some browsers emit both audio.onerror and a rejected source attach for
    // the same failed resource. Count one failure per loading attempt.
    if (audioFailureHandled) return;
    audioFailureHandled = true;
    cancelAudioTimers();
    const clockPosition = player.currentTime();
    audioFailed = true;
    activeCompat.audioReady = true;
    activeCompat.audioStatus = "silent";
    activeCompat.audioLoadStartedAt = 0;
    player.setAudioDisabled(true, clockPosition);
    // Release startup video without recording a successful audio milestone.
    player.setAudioReady(true, { playable: false });
    const mediaError = Number(audio.error?.code || 0);
    reportPlaybackEvent("buffered_audio_failed", {
      label,
      reason: "media=" + mediaError,
      message: String(message).slice(0, 100),
    });
    updateActivePlaybackStatus();
    if (audioRepairActive) {
      settleAudioRepair(Object.assign(new Error(message), { name: errorName || "AudioTransportError" }));
    } else {
      // Start the single shared recovery scheduler after the silent video path
      // has been released. It owns every retry and never replays the video.
      queueMicrotask(() => {
        if (currentAttempt(attempt) && activeCompat?.bufferedPlayer === player) {
          const sample = playbackRecoverySample();
          if (sample) playbackRecovery?.request("audio", { ...sample, started: true, audioError: true });
        }
      });
    }
  };

  // The video is often ready in 2–5s while broken upstream audio consumes the
  // old 12s hard gate. Release it sooner and let existing audio retry reconnect.
  // Resilient connections get a little more time than stable/fast ones.
  const audioStartupTimeoutMs = Math.round(Math.max(3000, Math.min(6000, bufferPolicy.startupSeconds * 1500)));
  const armAudioLoadTimeout = () => {
    clearTimeout(audioLoadTimer);
    audioLoadTimer = setTimeout(() => {
      audioLoadTimer = null;
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      if (!audioReadyForSync(audio) || (audioRepairActive && (!repairAlignmentComplete || audio.paused))) {
        handleBufferedAudioFailure(`Audio did not become playable and aligned within ${audioStartupTimeoutMs / 1000} seconds`);
      }
    }, audioStartupTimeoutMs);
  };

  const markAudioReady = () => {
    if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
    if (audioFailed || audioFailureHandled || (audioRepairActive && !repairAlignmentComplete) || !audioReadyForSync(audio)) return;
    // Initial play primes Safari's media pipeline; pause it again once there is
    // enough data so startup buffering cannot consume the beginning of audio.
    if (!audioRepairActive && !player.playbackStarted && !initialAudioPrimed) {
      // This priming pause must happen only once. A later canplay event can
      // arrive while the buffered player is already starting real playback.
      initialAudioPrimed = true;
      intentionalAudioAbortToken = audioPrimeToken;
      try { audio.pause(); } catch {}
      try { if (audio.currentTime < 1) audio.currentTime = 0; } catch {}
    }
    if (!audioRepairActive || !audio.paused) {
      clearTimeout(audioLoadTimer);
      audioLoadTimer = null;
    }
    audioFailureHandled = false;
    audioFailed = false;
    activeCompat.audioReady = true;
    activeCompat.audioStatus = audioRepairActive ? "retrying"
      : player.playbackStarted && !audio.paused ? "synced" : "ready";
    updateActivePlaybackStatus();
    player.setAudioReady(true);
    if (audioRepairActive && repairAlignmentComplete && !audio.paused) finishAudioRepair();
  };
  const finishAudioRepair = () => {
    if (!audioRepairActive || !repairAlignmentComplete || audio.paused) return;
    audioFailed = false;
    activeCompat.audioStatus = "synced";
    updateActivePlaybackStatus();
    settleAudioRepair();
  };
  activeCompat.repairAudio = async ({ manual = false } = {}) => {
    if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player
        || playbackPaused || document.hidden || !soundOn || !audioUrl) return false;
    if (audioRepairPromise) return audioRepairPromise;
    void manual;
    cancelAudioTimers();
    let localTime = Math.max(0, player.currentTime());
    let absoluteTime = streamSeek.startAt + localTime;
    const url = new URL(audioUrl, location.origin);
    const fullFile = url.pathname.startsWith("/stream/legacy-audio/");
    url.searchParams.set("_", String(Date.now()));
    if (!fullFile) url.searchParams.set("timestamp", String(absoluteTime));
    audioFailed = true;
    if (!player.beginAudioRecovery(fullFile ? streamSeek.startAt : -localTime, localTime)) return false;
    audioFailed = false;
    audioFailureHandled = false;
    audioRepairActive = true;
    activeCompat.audioLoadStartedAt = Date.now();
    repairBaseLocal = localTime;
    repairAlignmentReloaded = false;
    repairSeekAttempted = false;
    repairAlignmentComplete = false;
    activeCompat.audioReady = false;
    activeCompat.audioStatus = "retrying";
    updateActivePlaybackStatus();
    const alignRepairSource = () => {
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      if (!audioRepairActive || audioFailed || audioFailureHandled) return false;
      if (repairAlignmentComplete) return true;
      if (!audioReadyForSync(audio)) return false;
      const currentLocal = Math.max(0, player.currentTime());
      const alignment = window.PlaybackRecovery.audioAlignmentPlan({ fullFile,
        streamStartAt: streamSeek.startAt, requestedLocalTime: repairBaseLocal,
        currentLocalTime: currentLocal, toleranceSeconds: 0.1 });
      const targetAudio = alignment.targetAudioTime;
      let targetBuffered = false;
      try {
        for (let i = 0; i < audio.buffered.length; i += 1) {
          if (targetAudio >= audio.buffered.start(i) - 0.1 && targetAudio <= audio.buffered.end(i) + 0.1) targetBuffered = true;
        }
        for (let i = 0; i < audio.seekable.length; i += 1) {
          if (targetAudio >= audio.seekable.start(i) - 0.1 && targetAudio <= audio.seekable.end(i) + 0.1) targetBuffered = true;
        }
      } catch {}
      const action = window.PlaybackRecovery.audioRepairAlignmentAction({
        fullFile, targetAudioTime: targetAudio, currentAudioTime: Number(audio.currentTime || 0),
        targetBuffered, seeking: audio.seeking, seekAttempted: repairSeekAttempted,
        freshSegment: repairAlignmentReloaded,
      });
      if (action === "wait") return false;
      if (action === "seek") {
        repairSeekAttempted = true;
        try { audio.currentTime = targetAudio; } catch {
          // Let the next readiness event or timeout take the bounded retry path.
        }
        return false;
      }
      if (action === "reload") {
        // The source did not actually seek (or the clock moved during the
        // seek). Start one fresh segment at the current video position.
        repairAlignmentReloaded = true;
        repairSeekAttempted = false;
        repairBaseLocal = currentLocal;
        absoluteTime = alignment.sourceTimestamp;
        url.searchParams.set("timestamp", String(absoluteTime));
        url.searchParams.set("_", String(Date.now()));
        player.audioClockOffset = -repairBaseLocal;
        intentionalAudioAbortToken = audioPrimeToken;
        const sourcePromise = setCompatAudioSource(audio, url.pathname + url.search);
        const playToken = ++audioPrimeToken;
        const playPromise = audio.play?.();
        Promise.resolve(playPromise).catch((error) => {
          if (playToken !== audioPrimeToken || !audioRepairActive) return;
          if (error?.name === "AbortError" && intentionalAudioAbortToken === playToken) {
            intentionalAudioAbortToken = 0;
            return;
          }
          handleBufferedAudioFailure(error);
        });
        sourcePromise.catch((error) => {
          if (playToken === audioPrimeToken && audioRepairActive) handleBufferedAudioFailure(error);
        });
        return false;
      }
      if (action === "retry") {
        handleBufferedAudioFailure("Audio source could not align after a bounded seek/reload");
        return false;
      }
      repairAlignmentComplete = true;
      return true;
    };
    const onRepairAudioData = () => {
      if (alignRepairSource()) {
        markAudioReady();
        if (!audio.paused) finishAudioRepair();
      }
    };
    audio.onloadedmetadata = audio.onloadeddata = audio.oncanplay = audio.oncanplaythrough = audio.onseeked = onRepairAudioData;
    armAudioLoadTimeout();
    let repairPromise;
    try {
      repairPromise = new Promise((resolve, reject) => {
        resolveAudioRepair = resolve;
        rejectAudioRepair = reject;
      });
      audioRepairPromise = repairPromise;
      const sourcePromise = setCompatAudioSource(audio, url.pathname + url.search);
      // Invoke play synchronously after src/load assignment so Safari has the
      // best chance to associate it with the initiating user gesture.
      const playPromise = audio.play?.();
      const playToken = ++audioPrimeToken;
      Promise.resolve(playPromise).catch((error) => {
        if (playToken !== audioPrimeToken || !audioRepairActive) return;
        if (error?.name === "AbortError" && intentionalAudioAbortToken === playToken) {
          intentionalAudioAbortToken = 0;
          return;
        }
        handleBufferedAudioFailure(error);
      });
      await sourcePromise;
    } catch (error) {
      handleBufferedAudioFailure(error);
    }
    try { return await repairPromise; }
    finally { audioRepairActive = false; }
  };
  activeCompat.cancelAudioRecovery = () => {
    if (!audioRepairActive) return false;
    cancelAudioTimers();
    audioRepairActive = false;
    audioFailed = true;
    activeCompat.audioReady = true;
    activeCompat.audioStatus = "silent";
    updateActivePlaybackStatus();
    settleAudioRepair(Object.assign(new Error("Audio repair canceled"), { name: "AbortError" }));
    return true;
  };

  updateBufferedMjpegDebug(player.getStats());
  audio.muted = !soundOn;

  if (audioUrl && soundOn) {
    activeCompat.audioLoadStartedAt = Date.now();
    const markInitialAudioReady = () => {
      if (!audioRepairActive && !audioFailed && !audioFailureHandled) markAudioReady();
    };
    audio.onloadedmetadata = audio.onloadeddata = audio.oncanplay = audio.oncanplaythrough = markInitialAudioReady;
    audio.onplaying = () => {
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      if (playbackPaused || document.hidden || audioFailed || audioFailureHandled) return;
      if (audioRepairActive && !repairAlignmentComplete) return;
      cancelAudioTimers();
      audioFailed = false;
      activeCompat.audioStatus = player.playbackStarted ? "synced" : "ready";
      activeCompat.audioLoadStartedAt = 0;
      updateActivePlaybackStatus();
      if (audioRepairActive) finishAudioRepair();
    };
    audio.onerror = () => {
      if (!currentAttempt(attempt) || activeCompat?.bufferedPlayer !== player) return;
      handleBufferedAudioFailure("HTML audio error " + Number(audio.error?.code || 0));
    };
    armAudioLoadTimeout();
    const sourcePromise = setCompatAudioSource(audio, audioUrl);
    // Prime the media element before the future-data gate. iOS Safari can
    // defer network reads indefinitely when it sees only preload + load().
    const playToken = ++audioPrimeToken;
    const playPromise = audio.play?.();
    Promise.resolve(playPromise).catch((error) => {
      if (playToken !== audioPrimeToken || audioRepairActive) return;
      if (error?.name === "AbortError" && intentionalAudioAbortToken === playToken) {
        intentionalAudioAbortToken = 0;
        return;
      }
      handleBufferedAudioFailure(error);
    });
    sourcePromise.then(() => {
      if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) markInitialAudioReady();
    }).catch((error) => handleBufferedAudioFailure(error));
  } else {
    player.setAudioReady(true);
  }

  void player.start();
}

function playCompatStream({ mjpegUrl, audioUrl }, label, meta = {}) {
  const screen = $("#screen"), img = $("#mjpeg"), audio = $("#audio");
  cleanupMedia(Boolean(meta.watchHistoryKey && watchProgress.session?.key === meta.watchHistoryKey));
  resetPauseControl(false);
  if (meta.autoplayContext) {
    setAutoplayContext(meta.autoplayContext.kind, meta.autoplayContext.itemId, meta.autoplayContext.queue);
  } else {
    setAutoplayContext();
  }
  configureStreamSeek(meta, meta.startAt || 0);
  const attempt = streamAttempt;
  $("#nowPlaying").textContent = label || "Playing";
  $("#stopBtn").disabled = false;
  $("#restreamBtn").disabled = false;
  screen.classList.remove("video-mode");
  screen.classList.add("playing", "loading", "mjpeg-mode");
  setBadge("reconnecting", "↻ Connecting…");
  startStreamWatchdog(attempt, "MJPEG fallback", {
    warnMs: COMPAT_STREAM_WARN_MS,
    failMs: COMPAT_STREAM_FAIL_MS,
  });
  activeCompat = {
    mjpegUrl,
    audioUrl,
    audioReady: false,
    videoReady: false,
    videoStarted: false,
    playbackStarted: false,
    browserAudio: Boolean(meta.browserAudio),
    browserPcm: Boolean(meta.browserPcm),
    audioStatus: audioUrl && soundOn ? "starting" : "muted",
  };
  let liveAudioRetryTimer = null;
  let liveAudioRetryCount = 0;
  let cancelLiveAudioRecovery = false;
  const scheduleLiveAudioRetry = () => {
    if (!meta.isLive || !audioUrl || cancelLiveAudioRecovery || liveAudioRetryTimer
        || !currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl) return;
    if (liveAudioRetryCount >= 3) {
      activeCompat.audioStatus = "silent";
      updateActivePlaybackStatus();
      return;
    }
    const delay = 2500 * (2 ** liveAudioRetryCount++);
    activeCompat.audioStatus = "retrying";
    updateActivePlaybackStatus();
    liveAudioRetryTimer = setTimeout(() => {
      liveAudioRetryTimer = null;
      if (cancelLiveAudioRecovery || !currentAttempt(attempt)
          || activeCompat?.mjpegUrl !== mjpegUrl || !soundOn) return;
      // Reattach audio without restarting live video or the playback clock.
      void setCompatAudioSource(audio, audioUrl).catch(() => scheduleLiveAudioRetry());
    }, delay);
  };
  activeCompat.cancelAudioRecovery = () => {
    cancelLiveAudioRecovery = true;
    clearTimeout(liveAudioRetryTimer);
    liveAudioRetryTimer = null;
  };
  if (meta.isLive) activeCompat.repairAudio = () => {
    liveAudioRetryCount = 0;
    clearTimeout(liveAudioRetryTimer);
    liveAudioRetryTimer = null;
    scheduleLiveAudioRetry();
    return Promise.resolve(true);
  };
  audio.onended = () => { if (!meta.isLive) void handleAutoplayEnd({ naturalEnd: true }); };

  const releaseCompatPlayback = () => {
    if (!currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl || activeCompat.playbackStarted) return;
    if (!activeCompat.videoReady) return;
    if (audioUrl && soundOn && !activeCompat.audioReady && !meta.looseAudioSync) return;
    activeCompat.playbackStarted = true;
    if (audioUrl && soundOn && activeCompat.audioReady && !meta.looseAudioSync && activeCompat.browserPcm) {
      releaseBrowserPcmOutput();
      img.style.visibility = "";
      markStreamLive(attempt);
      return;
    }
    if (audioUrl && soundOn && activeCompat.audioReady && !meta.looseAudioSync) {
      let revealed = false;
      const revealAfterAudioStarts = () => {
        if (revealed || !currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl) return;
        revealed = true;
        audio.onplaying = null;
        img.style.visibility = "";
        markStreamLive(attempt);
      };
      audio.onplaying = revealAfterAudioStarts;
      const play = startCompatAudio(true);
      if (play?.then) {
        play.then(revealAfterAudioStarts).catch(() => {
          setTimeout(revealAfterAudioStarts, 1200);
        });
      } else {
        setTimeout(revealAfterAudioStarts, 100);
      }
      return;
    }
    img.style.visibility = "";
    markStreamLive(attempt);
  };

  img.onload = () => {
    if (activeCompat?.mjpegUrl !== mjpegUrl) return;
    activeCompat.videoReady = true;
    releaseCompatPlayback();
  };
  img.onerror = () => {
    if (activeCompat?.mjpegUrl !== mjpegUrl) return;
    if (activeCompat.videoReady && isStreamAtEnd()) {
      clearStreamTimers();
      stopStreamSeekTimer(false);
      streamSeek.startAt = streamSeek.duration;
      streamSeek.liveAtMs = 0;
      updateStreamSeekUi(streamSeek.duration);
      screen.classList.remove("loading");
      setBadge("paused", "■ ENDED");
      resetPauseControl(true);
      void handleAutoplayEnd();
      return;
    }
    if (meta.browserStream) {
      void stopBrowserSession();
      failStreamAttempt(attempt, "Browser stream failed", "The headless browser session stopped before it produced usable MJPEG frames. Try Reload, lower FPS, or open the site in Desktop mode.");
      return;
    }
    failStreamAttempt(attempt, "Mac could not convert stream", "The source opened, but ffmpeg did not produce MJPEG video frames. Try Lower quality, a lower resolution, or another channel.");
  };

  audio.muted = !soundOn;
  if (audioUrl && soundOn) {
    if (!meta.looseAudioSync) {
      img.style.visibility = "hidden";
      setBadge("reconnecting", "↻ Syncing A/V…");
    }
    const loadVideoIfAudioReady = () => {
      if (!currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl) return;
      if (!audioReadyForSync(audio)) return;
      activeCompat.audioReady = true;
      if (meta.isLive) {
        liveAudioRetryCount = 0;
        clearTimeout(liveAudioRetryTimer);
        liveAudioRetryTimer = null;
        activeCompat.audioStatus = "synced";
        updateActivePlaybackStatus();
      }
      // Live video may already be running after a temporary audio failure.
      // Restore sound in place instead of making the image wait or restart.
      if (meta.isLive && activeCompat.playbackStarted) {
        const resumedAudio = startCompatAudio(false);
        if (resumedAudio?.catch) resumedAudio.catch(() => {});
        return;
      }
      if (meta.syncVideoToAudio && !activeCompat.videoStarted) {
        const videoDelayMs = measuredAudioStartupDelayMs(activeCompat.audioLoadStartedAt);
        if (videoDelayMs > 0) {
          mjpegUrl = withUrlParam(mjpegUrl, "videoDelay", videoDelayMs);
          activeCompat.mjpegUrl = mjpegUrl;
        }
      }
      if (meta.looseAudioSync && activeCompat.playbackStarted) {
        const play = startCompatAudio(true);
        if (play?.catch) play.catch(() => {});
      } else {
        loadCompatVideo(attempt, mjpegUrl);
        releaseCompatPlayback();
      }
    };
    audio.onloadeddata = loadVideoIfAudioReady;
    audio.oncanplay = loadVideoIfAudioReady;
    audio.oncanplaythrough = loadVideoIfAudioReady;
    audio.onerror = () => {
      if (!currentAttempt(attempt)) return;
      activeCompat.audioReady = true;
      loadCompatVideo(attempt, mjpegUrl);
      releaseCompatPlayback();
      if (meta.isLive) {
        scheduleLiveAudioRetry();
      } else {
        toast("Audio unavailable · continuing video");
      }
    };
    activeCompat.audioLoadStartedAt = performance.now();
    setCompatAudioSource(audio, audioUrl, {
      holdPcmOutput: Boolean(activeCompat.browserPcm && !meta.looseAudioSync),
    }).catch((e) => {
      if (!currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl) return;
      console.warn("[compat-audio] failed to attach audio source:", e.message);
      activeCompat.audioReady = true;
      loadCompatVideo(attempt, mjpegUrl);
      releaseCompatPlayback();
      if (meta.isLive) scheduleLiveAudioRetry();
      return false;
    }).then((attached) => {
      if (attached === false || !currentAttempt(attempt) || activeCompat?.mjpegUrl !== mjpegUrl || !meta.browserAudio) return;
      activeCompat.audioReady = true;
      if (activeCompat.browserPcm && !meta.looseAudioSync) {
        loadCompatVideo(attempt, mjpegUrl);
        releaseCompatPlayback();
      } else {
        maybeStartBrowserAudio(true);
        scheduleBrowserAudioRetry(attempt, true);
      }
    });
    if (meta.looseAudioSync) {
      loadCompatVideo(attempt, mjpegUrl);
    } else {
      loadVideoIfAudioReady();
    }
  } else {
    activeCompat.audioReady = true;
    loadCompatVideo(attempt, mjpegUrl);
  }
}

async function playCyberdashStream(youtubeUrl, label, meta = {}) {
  globalThis.ytStreamerVlcCast?.setSource(null,{youtubeUrl});
  const screen = $("#screen");
  const canvas = $("#cyberdashCanvas");
  const preparedId = String(meta.preparedId || "").trim();
  const effectiveRate = meta.liveUrl ? 1 : youtubePlaybackRate;
  activeYoutubeSourceUrl = youtubeUrl || (preparedId ? `processed://${preparedId}` : "");
  $("#nowPlaying").textContent = label || "YouTube";
  $("#stopBtn").disabled = false;
  $("#restreamBtn").disabled = false;

  // cleanupMedia detaches the old player synchronously and lets its async cleanup finish in the background.
  // Avoiding an awaited stop here preserves the current click/change user activation for iOS/Tesla audio.
  cleanupMedia(Boolean(meta.watchHistoryKey && watchProgress.session?.key === meta.watchHistoryKey));
  resetPauseControl(false);
  if (meta.autoplayContext) {
    setAutoplayContext(meta.autoplayContext.kind, meta.autoplayContext.itemId, meta.autoplayContext.queue);
  } else {
    setAutoplayContext();
  }
  configureStreamSeek(meta, meta.startAt || 0);

  const attempt = streamAttempt;
  const quietTransition = Boolean(pendingQualityRestore?.silent);
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID) autoQualityController?.beginAttempt();
  screen.classList.remove("video-mode", "mjpeg-mode", "mjpeg-buffered-mode");
  screen.classList.add("playing", "loading", "cyberdash-mode");
  if (!quietTransition) setBadge("reconnecting", `↻ WebCodecs · ${effectiveRate}×…`);
  startStreamWatchdog(attempt, "WebCodecs playback", { warnMs: 18000, failMs: 40000, silent: quietTransition });

  // WebCodecs audio stays inside the DASH session. FFmpeg applies pitch-preserving
  // atempo on the server; AudioContext plays the resulting AAC at 1x.

  let player = null;
  let fatalHandled = false;
  try {
    const module = cyberdashModule || await ensureCyberdashModule();
    if (!currentAttempt(attempt)) return;
    const settings = currentCyberdashSettings();
    const requestedHeight = preparedId && Number(meta.preparedResolution) > 0
      ? Number(meta.preparedResolution)
      : settings.height;
    const sourceBadge = preparedId ? "CDN cache" : "WebCodecs";
    const sourceSettingsLabel = preparedId
      ? ((requestedHeight > 0 ? requestedHeight + "p" : "cached") + " · static fMP4")
      : cyberdashSettingsLabel(settings);
    player = module.createCyberdashPlayer({
      canvas,
      onPlaying() {
        if (!currentAttempt(attempt)) return;
        finishAutoQualityTransition("playing", attempt);
        markStreamLive(attempt);
        setBadge("live", "● " + sourceBadge + " · " + sourceSettingsLabel + " · " + effectiveRate + "×", { revealControls: !quietTransition });
      },
      onEnded() {
        if (currentAttempt(attempt)) void handleAutoplayEnd({ naturalEnd: true });
      },
      onStatus(status, detail = {}) {
        if (!currentAttempt(attempt)) return;
        if (playbackPaused) {
          // A tap can land before the new WebCodecs session exists. Apply
          // that intent once its AudioContext is ready, before drawing.
          if (status === "resolving" && pendingQualityRestore?.adaptive) void player.pause().catch(() => {});
          setBadge("paused", "Ⅱ PAUSED · WebCodecs", { revealControls: false });
          return;
        }
        if (status === "buffering") {
          // Startup may show progress. Once a picture has played, transient
          // rebuffering stays behind the current frame instead of waking the UI.
          if (screen.classList.contains("loading") && !quietTransition) {
            const phase = detail.phase === "startup" ? "Buffering" : "Rebuffering";
            setBadge("reconnecting", `↻ ${phase} · ${effectiveRate}×`);
          }
        } else if (status === "playing") {
          setBadge("live", "● " + sourceBadge + " · " + sourceSettingsLabel + " · " + effectiveRate + "×", { revealControls: false });
        }
      },
      onStats(stats) {
        if (!currentAttempt(attempt)) return;
        diagnosticsStats = { ...stats };
        diagnosticsMethod = "webcodecs";
        if (playbackPaused) return;
        reportPeriodicPlaybackSample({
          attempt, method: "webcodecs", label: sourceBadge, streamUrl: youtubeUrl || "", stats,
        });
        maybeAdaptAutoQuality(stats);
      },
      onError(error) {
        if (!currentAttempt(attempt)) return;
        fatalHandled = true;
        if (meta.liveUrl && typeof meta.fallbackLive === "function") {
          // An unsupported or silent live source must return to the existing
          // MPEG-TS/MJPEG path without changing the saved playback preference.
          toast("Live WebCodecs unavailable · using channel fallback");
          void Promise.resolve(meta.fallbackLive()).catch((fallbackError) => toast(fallbackError.message, true));
          return;
        }
        if (isBlockedWebAudioStartup(error) && replayFn && youtubePlaybackMethod === "webcodecs") {
          // Safari can refuse to start Web Audio without a user gesture. More
          // WebCodecs retries cannot grant permission; hand off to buffered
          // MJPEG which runs video without audio and can repair audio later.
          const restorePause = playbackPaused;
          const fallbackAt = Math.max(0, Number(meta.startAt) || 0);
          youtubePlaybackMethod = "mjpeg";
          renderYoutubePlaybackMethod();
          reportPlaybackEvent("webcodecs_audio_autoplay_fallback", {
            message: String(error?.message || error).slice(0, 100),
            reason: "video_first_mjpeg",
          });
          pendingWebAudioFallbackUrl = youtubeUrl;
          if (restorePause) {
            pendingPlaybackMethodRestore = { minAttempt: attempt + 1, replay: replayFn };
          }
          try {
            const result = replayFn(fallbackAt);
            if (result?.catch) result.catch((fallbackError) => toast(fallbackError.message, true));
          } finally {
            pendingWebAudioFallbackUrl = null;
          }
          return;
        }
        if (error?.body?.fallback === "mjpeg" && replayFn) {
          youtubePlaybackMethod = "mjpeg";
          localStorage.setItem(YOUTUBE_PLAYBACK_METHOD_KEY, youtubePlaybackMethod);
          renderYoutubePlaybackMethod();
          toast(preparedId ? "Prepared CDN cache unavailable · using MJPEG" : "Live YouTube detected · using MJPEG");
          const result = replayFn(meta.startAt || 0);
          if (result?.catch) result.catch((fallbackError) => toast(fallbackError.message, true));
          return;
        }
        failStreamAttempt(attempt, "WebCodecs playback failed", streamErrorDetail(error?.message || error));
      },
    });
    cyberdashPlayer = player;
    await player.play({
      url: preparedId ? null : youtubeUrl,
      preparedId: preparedId || null,
      live: Boolean(meta.liveUrl),
      userAgent: meta.liveUserAgent || "",
      referer: meta.liveReferer || "",
      height: requestedHeight,
      fps: settings.fps,
      startAt: meta.startAt || 0,
      muted: !soundOn,
      playbackRate: effectiveRate,
      bufferLab: bufferLabEnabled && !preparedId && !meta.liveUrl,
    });
  } catch (error) {
    // Ignore a rejected promise from a player that was intentionally replaced
    // by Stop, seek, method switch, or playback-rate change.
    if (!currentAttempt(attempt) || (cyberdashPlayer && cyberdashPlayer !== player)) return;
    if (!fatalHandled && meta.liveUrl && typeof meta.fallbackLive === "function") {
      toast("Live WebCodecs unavailable · using channel fallback");
      void Promise.resolve(meta.fallbackLive()).catch((fallbackError) => toast(fallbackError.message, true));
    } else if (!fatalHandled) {
      failStreamAttempt(attempt, "WebCodecs playback failed", streamErrorDetail(error?.message || error));
    }
  }
}

// Play one synced MPEG-TS stream (H.264+AAC) via mpegts.js / MSE.
async function playStream(sources, label, meta = {}) {
  globalThis.ytStreamerVlcCast?.setSource(sources, meta);
  const { tsUrl, mjpegUrl, audioUrl } = typeof sources === "string" ? { tsUrl: sources } : sources;
  const youtubeUrl = String(meta.youtubeUrl || "").trim();
  activeYoutubeSourceUrl = youtubeUrl;
  if (meta.isLive && meta.liveUrl && youtubePlaybackMethod === "webcodecs" && !meta.skipWebcodecs) {
    return playCyberdashStream(meta.liveUrl, label, {
      ...meta, audioUrl,
      fallbackLive: () => playStream(sources, label, { ...meta, skipWebcodecs: true }),
    });
  }
  if (youtubeUrl && youtubePlaybackMethod === "webcodecs" && !meta.isLive) {
    return playCyberdashStream(youtubeUrl, label, { ...meta, audioUrl });
  }
  if (youtubeUrl && youtubePlaybackMethod === "jxl" && !meta.isLive && mjpegUrl) {
    return playBufferedMjpegStream({ mjpegUrl, audioUrl }, label, { ...meta, experimentalJxl: true });
  }
  if (meta.bufferedMjpeg && mjpegUrl) {
    const silentAudioAutoplayFallback = Boolean(
      pendingWebAudioFallbackUrl && pendingWebAudioFallbackUrl === youtubeUrl
    );
    return playBufferedMjpegStream({ mjpegUrl, audioUrl }, label, {
      ...meta, silentAudioAutoplayFallback,
    });
  }
  const screen = $("#screen"), video = $("#video");
  if (legacy.playing) {
    state.legacyPlayingId = null;
    legacy.playing = null;
    legacy.resolution = null;
    renderLegacyLibrary();
  }
  $("#nowPlaying").textContent = label || "Playing";
  $("#stopBtn").disabled = false;
  $("#restreamBtn").disabled = false;
  cleanupMedia(Boolean(meta.watchHistoryKey && watchProgress.session?.key === meta.watchHistoryKey));
  resetPauseControl(false);
  if (meta.autoplayContext) {
    setAutoplayContext(meta.autoplayContext.kind, meta.autoplayContext.itemId, meta.autoplayContext.queue);
  } else {
    setAutoplayContext();
  }
  configureStreamSeek(meta, meta.startAt || 0);
  const attempt = streamAttempt;
  if (mjpegUrl && !canTryMpegts()) return playCompatStream({ mjpegUrl, audioUrl }, label, meta);
  screen.classList.remove("mjpeg-mode");
  screen.classList.add("playing", "loading", "video-mode");
  setBadge("reconnecting", "↻ Connecting…");
  startStreamWatchdog(attempt, "MPEG-TS playback");
  try { await ensureMpegts(); } catch (e) {
    if (mjpegUrl) return playCompatStream({ mjpegUrl, audioUrl }, label, meta);
    failStreamAttempt(attempt, "Player failed to load", streamErrorDetail(e.message)); return;
  }
  if (!currentAttempt(attempt)) return;
  if (!window.mpegts || !mpegts.isSupported()) {
    if (mjpegUrl) return playCompatStream({ mjpegUrl, audioUrl }, label, meta);
    failStreamAttempt(attempt, "Unsupported browser player", "This browser cannot play MPEG-TS/MSE video for this stream."); return;
  }

  mpegtsPlayer = mpegts.createPlayer({ type: "mpegts", isLive: true, url: tsUrl }, {
    enableWorker: true,
    enableStashBuffer: true,
    liveBufferLatencyChasing: false,
    liveBufferLatencyMaxLatency: 8,
    liveBufferLatencyMinRemain: 2,
    lazyLoad: false,
    stashInitialSize: 384,
  });
  mpegtsPlayer.attachMediaElement(video);
  mpegtsPlayer.on(mpegts.Events.ERROR, (type, detail, info) => {
    if (!currentAttempt(attempt)) return;
    if (mjpegUrl) return playCompatStream({ mjpegUrl, audioUrl }, label, meta);
    failStreamAttempt(attempt, "Stream playback failed", formatMpegtsError(type, detail, info));
  });
  video.onplaying = () => markStreamLive(attempt);
  video.onerror = () => failStreamAttempt(attempt, "Browser video error", streamErrorDetail(video.error?.message || "video element failed"));
  video.onstalled = () => {
    if (currentAttempt(attempt)) setBadge("reconnecting", "Buffering...");
  };
  video.onwaiting = () => {
    if (currentAttempt(attempt)) setBadge("reconnecting", "Buffering...");
  };
  video.onended = () => { void handleAutoplayEnd({ naturalEnd: true }); };
  video.muted = !soundOn;
  mpegtsPlayer.load();
  video.play().catch((error) => handleVideoPlayRejection(attempt, error));
}

function playNativeVideoStream({ nativeUrl, fallback }, label, meta = {}) {
  const screen = $("#screen"), video = $("#video");
  cleanupMedia();
  resetPauseControl(false);
  setAutoplayContext();
  configureStreamSeek(meta, meta.startAt || 0);
  const attempt = streamAttempt;
  $("#nowPlaying").textContent = label || "Playing";
  $("#stopBtn").disabled = false;
  $("#restreamBtn").disabled = false;
  screen.classList.remove("mjpeg-mode");
  screen.classList.add("playing", "loading", "video-mode");
  setBadge("reconnecting", "↻ Connecting…");
  startStreamWatchdog(attempt, "native video playback");
  video.muted = !soundOn;
  video.playsInline = true;
  video.onplaying = () => markStreamLive(attempt);
  video.oncanplay = () => markStreamLive(attempt);
  video.onerror = () => {
    if (!currentAttempt(attempt)) return;
    meta.onNativeFallback?.();
    if (fallback) return playStream(fallback, label, meta);
    failStreamAttempt(attempt, "Browser video error", streamErrorDetail(video.error?.message || "video element failed"));
  };
  video.onstalled = () => {
    if (currentAttempt(attempt)) setBadge("reconnecting", "Buffering...");
  };
  video.onwaiting = () => {
    if (currentAttempt(attempt)) setBadge("reconnecting", "Buffering...");
  };
  video.onended = () => { void handleAutoplayEnd({ naturalEnd: true }); };
  video.src = nativeUrl;
  try { video.load(); } catch {}
  video.play().catch((error) => handleVideoPlayRejection(attempt, error));
}

function refreshYoutubeMetadataInBackground(item, trace, { savedItem = false, active = () => true } = {}) {
  const existingDuration = savedItem ? item.meta?.duration : item.duration;
  if (!item?.url || existingDuration || item.isLive || item.isUpcoming) return;
  const startedAt = performance.now();
  void api.get(`/api/youtube/info?url=${encodeURIComponent(item.url)}`).then((info) => {
    if (savedItem) {
      item.meta = { ...(item.meta || {}), duration: info.duration, thumbnail: info.thumbnail || item.meta?.thumbnail };
    } else {
      item.duration = info.duration;
      item.isLive = info.isLive;
      if (!item.thumbnail && info.thumbnail) item.thumbnail = info.thumbnail;
      if (!item.channelTitle && info.uploader) item.channelTitle = info.uploader;
    }
    if (!item.title && info.title) item.title = info.title;
    reportPlaybackEvent("youtube_metadata_ready", {
      label: item.title || "YouTube",
      streamUrl: item.url,
      timing: {
        traceId: trace ? String(trace.id) : "",
        metadataRequestMs: performance.now() - startedAt,
        clickToMetadataMs: trace ? performance.now() - trace.clickAt : performance.now() - startedAt,
      },
    });
    if (active()) applyLateVodDuration(savedItem ? item.meta?.duration : item.duration);
  }).catch((e) => console.warn("youtube info background lookup failed:", e.message));
}

async function playItem(item) {
  const selection = beginNewPlaybackQuality();
  void watchProgress.stop();
  const resumePlan = item.type === "youtube"
    ? await watchResumePlan(item)
    : { position: 0, restartProgress: false };
  if (selection !== mediaSelectionEpoch) return;
  const startupTrace = beginPlaybackStartupTrace(item.type === "youtube" ? "saved-youtube" : "saved-item", item);
  if (item.type === "youtube") {
    refreshYoutubeMetadataInBackground(item, startupTrace, {
      savedItem: true,
      active: () => state.playingItemId === item.id,
    });
  }
  state.playingItemId = item.id;
  state.youtubeSearchPlayingId = null;
  state.youtubeHistoryPlayingId = null;
  state.recommendedPlayingId = null;
  renderItems();
  renderYoutubeSearch();
  renderYoutubeHistory();
  renderRecommendations();
  if (isMobileMode()) setPlayerDropdownOpen(true);
  showAttemptedUrl(item.url);
  let initialStartupTrace = startupTrace;
  replayFn = (startAt = 0) => {
    const q = streamQuery(startAt);
    const trace = initialStartupTrace;
    initialStartupTrace = null;
    playStream({
      tsUrl: `/stream/ts/item/${item.id}?${q}`,
      mjpegUrl: `/stream/item/${item.id}?${q}`,
      audioUrl: `/stream/audio/item/${item.id}?${audioQuery(startAt)}`,
    }, item.title, {
      seekable: item.type === "youtube" || item.type === "file",
      isLive: item.type !== "youtube" && item.type !== "file",
      liveUrl: item.type !== "youtube" && item.type !== "file" ? item.url : "",
      liveUserAgent: item.meta?.userAgent || "",
      liveReferer: item.meta?.referer || "",
      bufferedMjpeg: item.type === "youtube" || item.type === "file",
      duration: item.meta?.duration,
      youtubeUrl: item.type === "youtube" ? item.url : "",
      watchHistoryKey: watchHistoryKey(item),
      startAt,
      startupTrace: trace,
    });
  };
  replayFn(resumePlan.position);
  if (item.type === "youtube") {
    void recordWatchHistory(item, "saved", { restartProgress: resumePlan.restartProgress });
  }
}

function stopPlayback() {
  if (!audiobookClaimingPlayback) beginPlaybackIntent();
  cancelAutoQualityTransition();
  awaitingRecoveredFrame = failedRecoveryPosition = null;
  preserveBufferedCanvasUntilFrame = false;
  preserveBufferedCanvasReplayFn = null;
  mobilePlayerRevealPending = false;
  ++mobilePlayerRevealToken;
  setPlayerQualityPanelOpen(false);
  globalThis.ytStreamerVlcCast?.setSource(null);
  playbackRecovery?.reset();
  pendingPlaybackMethodRestore = null;
  stopDesktopHlsSession();
  stopDesktopAudioHlsSession();
  clearBrowserAudioRetry();
  stopBrowserSession({ stopRealChromeOrphans: true }).catch((err) => {
    console.warn("Browser cleanup failed:", err.message);
  });
  cleanupMedia();
  stopStreamSeekTimer(true);
  resetPauseControl(true);
  replayFn = null;
  activeYoutubeSourceUrl = "";
  setAutoplayContext();
  setDesktopStreamActive(false);
  desktopInputActive = false;
  desktopInputPointerId = null;
  setBrowserStreamActive(false);
  browserInputActive = false;
  browserInputPointerId = null;
  resetDesktopZoom();
  resetBrowserZoom();
  renderDesktopInputUi();
  setBadge("hidden");
  $("#screen").classList.remove("playing", "loading", "video-mode", "mjpeg-mode", "mjpeg-buffered-mode", "cyberdash-mode", "embed-mode", "browser-mode", "startup-preview");
  updateActivePlaybackStatus();
  $("#screen").style.height = "";
  $("#screen").style.aspectRatio = "";
  $("#nowPlaying").textContent = "Player";
  $("#stopBtn").disabled = true;
  $("#restreamBtn").disabled = true;
  state.playingItemId = null;
  state.legacyPlayingId = null;
  state.recommendedPlayingId = null;
  state.youtubeSearchPlayingId = null;
  activeEmbedCode = "";
  activeEmbedHeight = "";
  legacy.playing = null;
  legacy.resolution = null;
  renderItems();
  renderLegacyLibrary();
  renderRecommendations();
  renderYoutubeSearch();
}

function restreamPlayback() {
  cancelAutoQualityTransition();
  awaitingRecoveredFrame = null;
  playbackRecovery?.reset();
  if (!replayFn) return;
  const replay = replayFn;
  const selection = mediaSelectionEpoch;
  const failedAt = failedRecoveryPosition?.replay === replay ? failedRecoveryPosition.position : undefined;
  const resumeAt = streamSeek.seekable && !streamSeek.isLive
    ? (failedAt === undefined ? streamReplayTime() : clampStreamSeekTime(failedAt))
    : undefined;
  stopDesktopAudioHlsSession();
  clearBrowserAudioRetry();
  cleanupMedia();
  $("#screen").classList.remove("playing", "loading", "video-mode", "mjpeg-mode", "mjpeg-buffered-mode", "cyberdash-mode", "embed-mode", "browser-mode");
  setBadge("reconnecting", "↻ Restreaming...");
  toast("Reloading stream");
  clearTimeout(restreamTimer);
  restreamTimer = setTimeout(() => {
    restreamTimer = null;
    if (replayFn === replay && selection === mediaSelectionEpoch) {
      failedRecoveryPosition = null;
      const result = replay(resumeAt);
      if (result?.catch) result.catch((e) => toast(e.message, true));
    }
  }, 150);
}

const RESTART_ACTIONS = {
  stream: {
    title: "Restart current stream?",
    confirmLabel: "Restart stream",
    description: "Video and audio will reconnect at the current position. The app itself will keep running.",
  },
  reload: {
    title: "Reload this screen?",
    confirmLabel: "Reload screen",
    description: "This browser page will refresh. Any video playing on this screen will stop and can be started again afterward.",
  },
  app: {
    title: "Restart YT Streamer app?",
    confirmLabel: "Restart app",
    description: "YT Streamer and its Money dashboard will restart together. Streams and browser sessions disconnect briefly, then this screen reconnects. Your Cloudflare Access login protects this action.",
  },
};

function openRestartChooser() {
  const streamDisabled = !replayFn;
  openModal(`
    <h3>Restart &amp; recovery</h3>
    <p class="restart-dialog-copy">Choose what you want to restart. You will confirm the action on the next screen.</p>
    <div class="restart-options" id="restartOptions">
      <button class="restart-option" type="button" data-restart-action="stream" ${streamDisabled ? "disabled" : ""}>
        <span class="restart-option-icon" aria-hidden="true">↻</span>
        <span><span class="restart-option-title">Restart current stream</span><span class="restart-option-copy">${streamDisabled ? "Start a video first to use this option." : "Reconnect video and audio without restarting the app."}</span></span>
      </button>
      <button class="restart-option" type="button" data-restart-action="reload">
        <span class="restart-option-icon" aria-hidden="true">⟳</span>
        <span><span class="restart-option-title">Reload this screen</span><span class="restart-option-copy">Refresh this browser page; the Mac app keeps running.</span></span>
      </button>
      <button class="restart-option danger" type="button" data-restart-action="app">
        <span class="restart-option-icon" aria-hidden="true">⏻</span>
        <span><span class="restart-option-title">Restart app</span><span class="restart-option-copy">Restart YT Streamer on the Mac and reconnect when it is ready.</span></span>
      </button>
    </div>
    <div class="modal-actions"><button class="btn ghost" id="restartChooserCancel" type="button">Cancel</button></div>
  `);
  $("#restartMenuBtn").setAttribute("aria-expanded", "true");
  $("#restartOptions").addEventListener("click", (event) => {
    const button = event.target.closest("[data-restart-action]");
    if (!button || button.disabled) return;
    openRestartConfirmation(button.dataset.restartAction);
  });
  $("#restartChooserCancel").onclick = closeModal;
}

function openRestartConfirmation(actionName) {
  const action = RESTART_ACTIONS[actionName];
  if (!action) return openRestartChooser();
  openModal(`
    <h3>${esc(action.title)}</h3>
    <p class="restart-dialog-copy">${esc(action.description)}</p>
    <p class="restart-error" id="restartActionError" role="alert" hidden></p>
    <form id="restartConfirmForm">
      <div class="modal-actions">
        <button class="btn ghost" id="restartConfirmBack" type="button">Back</button>
        <button class="btn ${actionName === "app" ? "danger" : "secondary"}" id="restartConfirmBtn" type="submit">${esc(action.confirmLabel)}</button>
      </div>
    </form>
  `);
  $("#restartConfirmBack").onclick = openRestartChooser;
  $("#restartConfirmForm").onsubmit = (event) => {
    event.preventDefault();
    void runRestartAction(actionName);
  };
}

function restartActionError(message) {
  const error = $("#restartActionError");
  if (!error) return;
  error.textContent = message;
  error.hidden = !message;
}

async function requestAppRestart() {
  const response = await fetch("/api/app/restart", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    cache: "no-store",
    body: JSON.stringify({ confirm: "restart-app" }),
  });
  let data = null;
  try { data = await response.json(); } catch {}
  if (!response.ok) throw new Error(data?.error || `Restart request failed (${response.status})`);
  if (response.status !== 202 || data?.restarting !== true || !String(data?.instanceId || "")) {
    throw new Error("The app did not return a valid restart response.");
  }
  return data;
}

function renderRestartWaiting() {
  openModal(`
    <div class="restart-waiting" role="status" aria-live="polite">
      <div class="restart-spinner" aria-hidden="true"></div>
      <h3>Restarting YT Streamer…</h3>
      <p class="restart-dialog-copy">Waiting for the Mac app to come back online. This screen will reload automatically.</p>
    </div>
  `, { locked: true });
}

async function waitForAppRestart(previousInstanceId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    try {
      const response = await fetch(`/api/health?_=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) continue;
      const health = await response.json();
      if (health.instanceId && health.instanceId !== previousInstanceId) return health;
    } catch {}
  }
  throw new Error("YT Streamer is taking longer than expected to restart.");
}

function showRestartTimeout(previousInstanceId, message) {
  openModal(`
    <h3>Still waiting for YT Streamer</h3>
    <p class="restart-dialog-copy">${esc(message)}</p>
    <div class="modal-actions">
      <button class="btn ghost" id="restartWaitClose" type="button">Close</button>
      <button class="btn secondary" id="restartWaitRetry" type="button">Check again</button>
    </div>
  `);
  $("#restartWaitClose").onclick = closeModal;
  $("#restartWaitRetry").onclick = async () => {
    renderRestartWaiting();
    try {
      await waitForAppRestart(previousInstanceId);
      window.location.reload();
    } catch (error) {
      showRestartTimeout(previousInstanceId, error.message);
    }
  };
}

async function runRestartAction(actionName) {
  const button = $("#restartConfirmBtn");
  if (!button || button.disabled) return;
  button.disabled = true;
  restartActionError("");
  if (actionName === "stream") {
    closeModal();
    if (replayFn) restreamPlayback();
    else toast("Start a stream first", true);
    return;
  }
  if (actionName === "reload") {
    button.textContent = "Reloading…";
    window.location.reload();
    return;
  }
  if (actionName !== "app") return;

  modalDismissLocked = true;
  const backButton = $("#restartConfirmBack");
  if (backButton) backButton.disabled = true;
  button.textContent = "Restarting…";
  try {
    const result = await requestAppRestart();
    renderRestartWaiting();
    try {
      await waitForAppRestart(result.instanceId);
      window.location.reload();
    } catch (error) {
      showRestartTimeout(result.instanceId, error.message);
    }
  } catch (error) {
    modalDismissLocked = false;
    button.disabled = false;
    button.textContent = RESTART_ACTIONS.app.confirmLabel;
    if (backButton) backButton.disabled = false;
    restartActionError(error.message);
  }
}

function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

function isScreenFullscreen() {
  return fullscreenElement() === $("#screen") || syntheticFullscreen;
}

function updateFullscreenButton() {
  const btn = $("#fullscreenBtn");
  const active = isScreenFullscreen();
  const exitedFullscreen = !active && document.body.classList.contains("screen-fullscreen");
  document.body.classList.toggle("screen-fullscreen", active);
  if (active) showFullscreenOverlays();
  else {
    // Reveal only on actual fullscreen exit; ordinary render updates should
    // not keep resetting the five-second inactivity timer.
    if (exitedFullscreen) showFullscreenOverlays({ withProgress: false });
    else if (canAutoHideScreenOverlays()) scheduleFullscreenOverlayHide();
    else clearFullscreenOverlayHide();
    updateStreamSeekUi();
  }
  if (!btn) return;
  btn.classList.toggle("is-exit", active);
  btn.title = active ? (syntheticFullscreen ? "Exit expanded player" : "Exit full screen") : "Full screen";
  btn.setAttribute("aria-label", btn.title);
}

function setSyntheticFullscreen(enabled) {
  syntheticFullscreen = enabled;
  if (!enabled) expandedFromTeslaMon = false;
  $("#screen").classList.toggle("synthetic-fullscreen", enabled);
  updateFullscreenButton();
}

function hideFullscreenFallbackNotice() {
  const notice = $("#fullscreenFallbackNotice");
  if (!notice) return;
  notice.hidden = true;
  clearTimeout(notice._hideTimer);
  notice._hideTimer = null;
}

function handleObservedFullscreenChange() {
  const screen = $("#screen");
  if (fullscreenElement() === screen) {
    hideFullscreenFallbackNotice();
    if (fullscreenExitRequested) {
      try {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        const result = exit?.call(document);
        result?.catch?.(() => {});
      } catch {}
      return;
    }
  }
  setSyntheticFullscreen(false);
  updateFullscreenButton();
}

async function enterScreenFullscreen() {
  const screen = $("#screen");
  const fallbackNotice = $("#fullscreenFallbackNotice");
  const requestToken = ++fullscreenRequestSerial;
  fullscreenExitRequested = false;
  hideFullscreenFallbackNotice();
  const announceFallback = () => {
    if (!fallbackNotice) return;
    fallbackNotice.hidden = false;
    clearTimeout(fallbackNotice._hideTimer);
    fallbackNotice._hideTimer = setTimeout(() => { fallbackNotice.hidden = true; }, 4200);
  };
  try {
    if (screen.requestFullscreen) {
      await screen.requestFullscreen({ navigationUI: "hide" });
    } else if (screen.webkitRequestFullscreen) {
      let finishObservation;
      const observed = new Promise((resolve) => { finishObservation = resolve; });
      const onChange = () => finishObservation();
      const observationTimer = setTimeout(onChange, 300);
      const cleanup = () => {
        clearTimeout(observationTimer);
        document.removeEventListener("fullscreenchange", onChange);
        document.removeEventListener("webkitfullscreenchange", onChange);
      };
      document.addEventListener("fullscreenchange", onChange, { once: true });
      document.addEventListener("webkitfullscreenchange", onChange, { once: true });
      try {
        const result = screen.webkitRequestFullscreen();
        if (result?.then) await result;
        if (fullscreenElement() !== screen) await observed;
      } finally { cleanup(); }
    }
    if (requestToken !== fullscreenRequestSerial) return;
    if (fullscreenElement() !== screen) {
      setSyntheticFullscreen(true);
      announceFallback();
    }
  } catch {
    if (requestToken !== fullscreenRequestSerial) return;
    setSyntheticFullscreen(true);
    announceFallback();
  } finally {
    updateFullscreenButton();
  }
}

async function exitScreenFullscreen() {
  fullscreenRequestSerial += 1;
  fullscreenExitRequested = true;
  hideFullscreenFallbackNotice();
  if (syntheticFullscreen) {
    setSyntheticFullscreen(false);
    return;
  }
  try {
    if (document.exitFullscreen) await document.exitFullscreen();
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } catch {} finally {
    updateFullscreenButton();
  }
}

// Playback confirmation happens after async search and decoding. A native
// fullscreen request here would require a gesture that may have expired.
function expandAfterTeslaMonPlayback() {
  if (isScreenFullscreen()) return true;
  if (fullscreenElement()) return false;
  hideFullscreenFallbackNotice();
  ++fullscreenRequestSerial;
  fullscreenExitRequested = false;
  expandedFromTeslaMon = true;
  setSyntheticFullscreen(true);
  $("#fullscreenBtn")?.focus({ preventScroll: true });
  return true;
}

function toggleScreenFullscreen() {
  if (isScreenFullscreen()) exitScreenFullscreen();
  else enterScreenFullscreen();
}

// Narrow existing-player hooks for the private TeslaMon relay.
// Browser gesture restrictions are respected; the current player's existing
// in-page fullscreen fallback is used when native fullscreen is unavailable.
globalThis.YTStreamerTeslaMonFullscreen=Object.freeze({
  enter:()=>enterScreenFullscreen(),
  expandAfterPlayback:expandAfterTeslaMonPlayback,
  exit:()=>exitScreenFullscreen(),
  kind:()=>isScreenFullscreen()?(syntheticFullscreen?'in_page':'native'):'none'
});

function legacyProfileHeightFallback(requestedHeight) {
  if (!legacy.playing) return { height: String(requestedHeight), fallback: false };
  const available = [...new Set((legacy.playing.resolutions || [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0))]
    .sort((a, b) => a - b);
  const requested = Number(requestedHeight);
  if (!available.length || available.includes(requested)) {
    return { height: String(requestedHeight), fallback: false };
  }
  const atOrBelow = available.filter((value) => value <= requested);
  const chosen = atOrBelow.length ? atOrBelow[atOrBelow.length - 1] : available[0];
  return {
    height: String(chosen),
    fallback: true,
    requested: String(requestedHeight),
    available,
  };
}

function applyQualityProfileSettings(profileId, {
  selection = profileId,
  persist = true,
} = {}) {
  const profile = STREAM_QUALITY_PROFILES[profileId];
  if (!profile) return null;
  const heightResult = legacyProfileHeightFallback(profile.height);
  applyStreamSettings({ ...profile, height: heightResult.height });
  if (legacy.playing) legacy.resolution = Number(heightResult.height);
  if (persist && selection === profile.id) {
    localStorage.setItem(STREAM_QUALITY_PROFILE_KEY, profile.id);
    setStreamQualitySelection(selection, { persist: false });
  } else {
    setStreamQualitySelection(selection, { persist });
  }
  renderFpsPresets();
  renderQuickQuality();
  renderSettingOptions();
  updateBwHint();
  return { profile, ...heightResult };
}

function qualitySwitchResumeAt() {
  const pending = pendingQualityRestore;
  if (pending?.generation === qualitySwitchGeneration && Number.isFinite(pending.resumeAt)) return pending.resumeAt;
  if (!streamSeek.seekable) return undefined;
  return streamReplayTime(playbackPaused ? pausedResumeAt : getStreamCurrentTime());
}

function qualitySwitchPauseIntent() {
  return Boolean(playbackPaused || (pendingQualityRestore?.generation === qualitySwitchGeneration && pendingQualityRestore.pause));
}

function performQualityProfileSwitch(transition) {
  qualitySwitchTimer = null;
  if (transition.generation !== qualitySwitchGeneration || replayFn !== transition.replay) return;
  const beforeAttempt = streamAttempt;
  pendingQualityRestore = {
    generation: transition.generation,
    pause: transition.pause,
    resumeAt: transition.resumeAt,
    minAttempt: beforeAttempt + 1,
    silent: Boolean(transition.silentToast),
    adaptive: Boolean(transition.decision),
    decision: transition.decision,
    transport: transition.transport,
    replay: transition.replay,
    startedAt: performance.now(),
  };
  const fallback = transition.fallback
    ? " · " + transition.fallback.requested + "p unavailable, using " + transition.fallback.height + "p"
    : "";
  const transitionLabel = transition.statusLabel || transition.profile.label;
  const status = transition.isLive
    ? "Changing quality to " + transitionLabel + fallback + " · returning to live"
    : "Changing quality to " + transitionLabel + fallback + "…";
  if (!transition.silentToast) {
    setBadge("reconnecting", transition.isLive ? "Changing quality… Returning to live" : "Changing quality…");
    toast(status);
  }
  try {
    const result = transition.replay(transition.seekable ? transition.resumeAt : undefined);
    if (result?.catch) {
      result.catch((error) => {
        if (pendingQualityRestore?.generation === transition.generation) {
          if (transition.decision) {
            failStreamAttempt(streamAttempt, "Quality change could not start", streamErrorDetail(error?.message));
          }
          else { pendingQualityRestore = null; toast(error.message, true); }
        }
      });
    }
  } catch (error) {
    if (transition.generation === qualitySwitchGeneration) {
      if (transition.decision) failStreamAttempt(streamAttempt, "Quality change could not start", streamErrorDetail(error?.message));
      else { pendingQualityRestore = null; toast(error.message, true); }
    }
  }
}

function autoQualityReasonLabel(reason) {
  if (reason === "rebuffer") return "rebuffer";
  if (reason === "device-overload") return "device load";
  if (reason === "delivery-slow") return "slow delivery";
  if (reason === "stable-headroom") return "stable headroom";
  return String(reason || "adaptive");
}

function requestAutoQualityMode() {
  if (!autoQualityController) {
    toast("Auto quality is unavailable in this build", true);
    return;
  }
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID && autoQualityController.enabled) {
    const current = STREAM_QUALITY_PROFILES[autoQualityController.tier] || STREAM_QUALITY_PROFILES.medium;
    toast("Auto already selected · " + current.label);
    return;
  }

  const profile = STREAM_QUALITY_PROFILES[AUTO_STREAM_INITIAL_TIER];
  const resumeAt = qualitySwitchResumeAt();
  const pause = qualitySwitchPauseIntent();
  const seekable = streamSeek.seekable;
  const isLive = Boolean(streamSeek.isLive && !seekable);
  const replay = replayFn;
  const previousProfile = streamQualityProfileForSettings();
  cancelAutoQualityTransition();
  const generation = ++qualitySwitchGeneration;
  clearTimeout(qualitySwitchTimer);
  qualitySwitchTimer = null;
  pendingQualityRestore = null;

  autoQualityController.enable({ tier: AUTO_STREAM_INITIAL_TIER });
  const applied = applyQualityProfileSettings(AUTO_STREAM_INITIAL_TIER, {
    selection: AUTO_STREAM_QUALITY_ID,
  });
  if (!applied) return;

  reportPlaybackEvent("auto_quality_enabled", {
    streamUrl: activeCompat?.mjpegUrl || "",
    reason: "start-high",
    message: `tier=${AUTO_STREAM_INITIAL_TIER}`,
    stats: activeCompat?.bufferedPlayer?.getStats?.(),
  });

  const fallbackText = applied.fallback
    ? " · " + applied.requested + "p unavailable, using " + applied.height + "p"
    : "";
  const unchanged = previousProfile?.id === profile.id && !applied.fallback;
  if (unchanged || !replay || !qualityProfilesAvailableForCurrentMode()) {
    toast("Auto selected · starting " + profile.label + fallbackText);
    return;
  }

  const transition = {
    generation,
    replay,
    profile,
    statusLabel: "Auto · " + profile.label,
    seekable,
    resumeAt,
    pause,
    isLive,
    fallback: applied.fallback ? { requested: applied.requested, height: applied.height } : null,
  };
  qualitySwitchTimer = setTimeout(() => performQualityProfileSwitch(transition), STREAM_QUALITY_SWITCH_DELAY_MS);
}

function adaptiveQualityAllowed(stats) {
  return Boolean(replayFn && qualityProfilesAvailableForCurrentMode() && streamSeek.seekable
    && !isStreamAtEnd() && stats.adaptiveEligible !== false && !stats.sourceEnded && !stats.eof
    && !playbackPaused && !document.hidden && navigator.onLine !== false
    && !pendingQualityRestore && !queuedAutoQuality && !playbackRecovery?.isVideoRecoveryPending()
    && (!soundOn || !["retrying", "gesture-required", "silent"].includes(activeCompat?.audioStatus)));
}

function requestAutoQualityTier(decision, stats) {
  const profile = STREAM_QUALITY_PROFILES[decision.to];
  if (!profile || !adaptiveQualityAllowed(stats)) {
    autoQualityController.cancelSwitch(decision);
    return false;
  }
  const planned = { decision, replay: replayFn, attempt: streamAttempt };
  queuedAutoQuality = planned;
  // Leave the engine's stats/render callback before destroying its player.
  qualitySwitchTimer = setTimeout(() => {
    if (queuedAutoQuality !== planned) return;
    queuedAutoQuality = null;
    qualitySwitchTimer = null;
    if (!currentAttempt(planned.attempt) || replayFn !== planned.replay || !adaptiveQualityAllowed(stats)
        || streamQualitySelection !== AUTO_STREAM_QUALITY_ID) {
      autoQualityController.cancelSwitch(decision);
      return;
    }
    const resumeAt = qualitySwitchResumeAt();
    const applied = applyQualityProfileSettings(decision.to, { selection: AUTO_STREAM_QUALITY_ID });
    if (!applied) {
      autoQualityController.cancelSwitch(decision);
      return;
    }
    const generation = ++qualitySwitchGeneration;
    diagnosticsQualityReason = decision.reason;
    reportPlaybackEvent("auto_quality_switch", {
      streamUrl: activeCompat?.mjpegUrl || activeYoutubeSourceUrl || "",
      reason: decision.reason,
      message: `${decision.from}->${decision.to}; ${autoQualityReasonLabel(decision.reason)}`,
      stats: { ...stats, ...decision.metrics },
    });
    performQualityProfileSwitch({
      generation, replay: planned.replay, profile, seekable: true, resumeAt, pause: false,
      silentToast: true, decision, transport: stats.transport,
    });
  }, 0);
  return true;
}

function maybeAdaptAutoQuality(stats) {
  if (streamQualitySelection !== AUTO_STREAM_QUALITY_ID || !autoQualityController?.enabled) return false;
  if (!adaptiveQualityAllowed(stats) || stats.audioOnlyPressure || stats.renderedFrames < 1
      || !["playing", "buffering", "syncing"].includes(stats.state)) {
    autoQualityController.hold();
    return false;
  }
  if (!autoQualityController.readyForSample()) return false;
  const profiles = Object.fromEntries(Object.entries(STREAM_QUALITY_PROFILES).map(([tier, profile]) => [
    tier, { ...profile, height: Number(legacyProfileHeightFallback(profile.height).height),
      fps: stats.transport === "webcodecs" ? adaptiveCyberdashFps(profile.fps, stats.playbackRate, true) : Number(profile.fps) },
  ]));
  const decision = autoQualityController.observe({ ...stats, audioMuted: !soundOn, profiles });
  return decision ? requestAutoQualityTier(decision, stats) : false;
}

function requestQualityProfile(profileId) {
  if (profileId === AUTO_STREAM_QUALITY_ID) {
    requestAutoQualityMode();
    return;
  }
  const profile = STREAM_QUALITY_PROFILES[profileId];
  if (!profile) return;
  diagnosticsQualityReason = null;
  const resumeAt = qualitySwitchResumeAt();
  const pause = qualitySwitchPauseIntent();
  const seekable = streamSeek.seekable;
  const isLive = Boolean(streamSeek.isLive && !seekable);
  const replay = replayFn;
  const previousProfile = streamQualityProfileForSettings();
  cancelAutoQualityTransition();
  const generation = ++qualitySwitchGeneration;
  clearTimeout(qualitySwitchTimer);
  qualitySwitchTimer = null;
  pendingQualityRestore = null;

  const applied = applyQualityProfileSettings(profileId);
  if (!applied) return;
  const fallbackText = applied.fallback
    ? " · " + applied.requested + "p unavailable, using " + applied.height + "p"
    : "";

  const unchanged = previousProfile?.id === profile.id && !applied.fallback;
  if (unchanged) {
    toast(profile.label + " already selected · " + applied.height + "p · " + profile.fps + "fps");
    return;
  }

  if (!replay || !qualityProfilesAvailableForCurrentMode()) {
    toast(profile.label + " selected · " + applied.height + "p · " + profile.fps + "fps" + fallbackText);
    return;
  }

  const transition = {
    generation,
    replay,
    profile,
    seekable,
    resumeAt,
    pause,
    isLive,
    fallback: applied.fallback ? { requested: applied.requested, height: applied.height } : null,
  };
  qualitySwitchTimer = setTimeout(() => performQualityProfileSwitch(transition), STREAM_QUALITY_SWITCH_DELAY_MS);
}

// Re-apply controls live: restart whatever is currently playing with new params.
function reapplyControls() {
  cancelAutoQualityTransition();
  diagnosticsQualityReason = null;
  if (streamQualitySelection === AUTO_STREAM_QUALITY_ID) {
    setStreamQualitySelection(null);
  } else {
    streamQualitySelection = null;
  }
  renderFpsPresets();
  renderQuickQuality();
  renderSettingOptions();
  syncBrowserAudioControls();
  updateBwHint();
  if (legacy.playing) {
    const requested = parseInt($("#ctlHeight").value, 10);
    if (!legacy.playing.resolutions?.includes(requested)) {
      $("#ctlHeight").value = String(legacy.resolution);
      renderSettingOptions();
      toast("That resolution was not downloaded for this video", true);
      return;
    }
    legacy.resolution = requested;
  }
  if (!replayFn) return;
  toast("Restarting at " + currentSettingsLabel());
  replayFn(streamSeek.seekable ? streamReplayTime() : undefined);
}

function updateBwHint() {
  const h = parseInt($("#ctlHeight").value, 10) || 480;
  const fps = parseInt($("#ctlFps").value, 10);
  const q = parseInt($("#ctlQuality").value, 10);
  // very rough heuristic just to guide the user on 4G
  const est = Math.max(0.5, (h / 480) * (fps / 12) * (12 / q) * 4).toFixed(1);
  const risky = fps > 15;
  $("#ctlFps").classList.toggle("warn", risky);
  $("#bwHint").classList.toggle("warn", risky);
  $("#bwHint").textContent = risky ? `~${est} Mbps est. · risky` : `~${est} Mbps est.`;
}

function canLowerPlaybackSettings() {
  // Existing downloaded/embedded streams do not necessarily expose another
  // rendition. Offer the one-click action only for a configurable stream.
  if (!replayFn || !qualityProfilesAvailableForCurrentMode() || legacy.playing) return false;
  const { height, fps, quality } = streamSettingsSnapshot();
  return height === "0" || Number(height) > 360 || Number(fps) > 12 || Number(quality) < 12;
}

function lowerPlaybackSettings() {
  if (!canLowerPlaybackSettings()) return false;
  const height = $("#ctlHeight");
  const fps = $("#ctlFps");
  const quality = $("#ctlQuality");
  // Do not allow Auto to immediately override the user's chosen lower settings.
  setStreamQualitySelection(null, { persist: false });
  if (parseInt(height.value, 10) > 360 || height.value === "0") height.value = "360";
  if (parseInt(fps.value, 10) > 12) fps.value = "12";
  if (parseInt(quality.value, 10) < 12) quality.value = "12";
  renderFpsPresets();
  renderQuickQuality();
  renderSettingOptions();
  updateBwHint();
  return true;
}

// ---- Modals ----
function modalNewPlaylist() {
  openModal(`
    <h3>New playlist</h3>
    <label>Name</label>
    <input id="m_name" placeholder="e.g. Road Trip" autofocus />
    <div class="modal-actions">
      <button class="btn ghost" onclick="window.__closeModal()">Cancel</button>
      <button class="btn" id="m_save">Create</button>
    </div>`);
  $("#m_save").onclick = async () => {
    const name = $("#m_name").value.trim();
    if (!name) return toast("Enter a name", true);
    try { await api.post("/api/playlists", { name }); closeModal(); await loadPlaylists(); toast("Playlist created"); }
    catch (e) { toast(e.message, true); }
  };
}

function modalRename(p) {
  openModal(`
    <h3>Rename playlist</h3>
    <label>Name</label>
    <input id="m_name" value="${esc(p.name)}" />
    <div class="modal-actions">
      <button class="btn ghost" onclick="window.__closeModal()">Cancel</button>
      <button class="btn" id="m_save">Save</button>
    </div>`);
  $("#m_save").onclick = async () => {
    const name = $("#m_name").value.trim();
    if (!name) return;
    try { await api.patch(`/api/playlists/${p.id}`, { name }); closeModal(); await loadPlaylists(); }
    catch (e) { toast(e.message, true); }
  };
}

let addType = "m3u8";
function modalAddItem() {
  const p = currentPlaylist();
  if (!p) return;
  addType = "m3u8";
  openModal(`
    <h3>Add to “${esc(p.name)}”</h3>
    <div class="seg" id="m_seg">
      <button data-t="m3u8" class="on">M3U8 / Live</button>
      <button data-t="youtube">YouTube link</button>
      <button data-t="download">Download YT</button>
      <button data-t="ytplaylist">Import YT list</button>
    </div>

    <div id="m_body"></div>
    <div class="modal-actions">
      <button class="btn ghost" onclick="window.__closeModal()">Cancel</button>
      <button class="btn" id="m_save">Add</button>
    </div>`);

  const seg = $("#m_seg");
  seg.querySelectorAll("button").forEach((b) => b.onclick = () => {
    seg.querySelectorAll("button").forEach((x) => x.classList.remove("on"));
    b.classList.add("on"); addType = b.dataset.t; renderAddBody();
  });
  renderAddBody();
  $("#m_save").onclick = saveAddItem;
}

function renderAddBody() {
  const body = $("#m_body");
  const save = $("#m_save");
  if (addType === "m3u8") {
    save.textContent = "Add stream";
    body.innerHTML = `
      <label>Title (optional)</label><input id="m_title" placeholder="My channel" />
      <label>M3U8 / stream URL</label><input id="m_url" inputmode="url" placeholder="https://…/index.m3u8" />
      <div class="note">Saved as a live stream. ffmpeg transcodes it to MJPEG on play.</div>`;
  } else if (addType === "youtube") {
    save.textContent = "Add link";
    body.innerHTML = `
      <label>Title (optional)</label><input id="m_title" placeholder="auto from YouTube" />
      <label>YouTube video URL</label><input id="m_url" inputmode="url" placeholder="https://www.youtube.com/watch?v=…" />
      <div class="note">Saved as a reference. On play the stream URL is resolved fresh (nothing stored on disk).</div>`;
  } else if (addType === "download") {
    save.textContent = "Download";
    body.innerHTML = `
      <label>YouTube video URL</label><input id="m_url" inputmode="url" placeholder="https://www.youtube.com/watch?v=…" />
      <div class="note">Downloads to your library on the Mac (up to 720p) and adds it to this playlist. Plays offline-fast afterward.</div>
      <div class="progress" id="m_prog" hidden><i></i></div>`;
  } else if (addType === "ytplaylist") {
    save.textContent = "Import all";
    body.innerHTML = `
      <label>YouTube playlist / channel URL</label><input id="m_url" inputmode="url" placeholder="https://www.youtube.com/playlist?list=…" />
      <div class="note">Adds every video as a YouTube reference (no download). Great for big lists.</div>`;
  }
}

async function saveAddItem() {
  const p = currentPlaylist();
  if (!p) return;
  const url = ($("#m_url")?.value || "").trim();
  const title = ($("#m_title")?.value || "").trim();
  const save = $("#m_save");
  if (!url) return toast("Enter a URL", true);

  try {
    save.disabled = true;
    if (addType === "m3u8") {
      await api.post(`/api/playlists/${p.id}/items`, { type: "m3u8", url, title: title || url });
    } else if (addType === "youtube") {
      let t = title;
      if (!t) { try { t = (await api.get(`/api/youtube/info?url=${encodeURIComponent(url)}`)).title; } catch {} }
      await api.post(`/api/playlists/${p.id}/items`, { type: "youtube", url, title: t || url });
    } else if (addType === "ytplaylist") {
      save.textContent = "Importing…";
      const r = await api.post(`/api/playlists/${p.id}/import-youtube`, { url });
      toast(`Imported ${r.added} videos`);
    } else if (addType === "download") {
      save.textContent = "Starting…";
      $("#m_prog").hidden = false;
      const { jobId } = await api.post("/api/download", { url, playlistId: p.id });
      await pollDownload(jobId);
    }
    closeModal();
    await loadPlaylists();
    if (addType !== "download") toast("Added");
  } catch (e) {
    toast(e.message, true);
    save.disabled = false;
    save.textContent = "Retry";
  }
}

function pollDownload(jobId) {
  return new Promise((resolve, reject) => {
    const bar = $("#m_prog")?.querySelector("i");
    const tick = async () => {
      try {
        const j = await api.get(`/api/download/${jobId}`);
        if (bar) bar.style.width = (j.pct || 0) + "%";
        $("#m_save").textContent = `Downloading ${Math.round(j.pct || 0)}%`;
        if (j.status === "done") { toast("Download complete"); return resolve(j); }
        if (j.status === "error") return reject(new Error(j.error || "download failed"));
        setTimeout(tick, 1000);
      } catch (e) { reject(e); }
    };
    tick();
  });
}


// ---- APNE Daily ----
function apneStatusClass(status) {
  return "is-" + String(status || "Checking").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function apneStatusBusy(status) {
  return status === "Checking" || status === "Downloading" || status === "Saving to iCloud";
}

// For dates with verified official episode-specific artwork, avoid hydrating
// offloaded iCloud MP4s or attempting unsupported provider media extraction.
function apnePreviewKind(showId,dateKey,saved,status,sourceMode) {
  if (showId === "anupamaa" && /^2026-09-2[3-8]$/.test(dateKey || "")) return "official";
  if (saved) return "1";
  if (status === "Listed") return "check";
  return status === "Available" && sourceMode === "hls" ? "0" : "skip";
}

// Phases B/C: request thumbnails only when an episode tile is visible.
// HEAD starts/queries the backend worker without downloading image bytes.
let apneThumbnailObserver = null;
function observeApneThumbnails(list) {
  apneThumbnailObserver?.disconnect();
  if (!("IntersectionObserver" in window)) return;
  const seen = new WeakSet();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting || seen.has(entry.target)) continue;
      seen.add(entry.target);
      observer.unobserve(entry.target);
      const preview = entry.target;
      if (["1","0","official"].includes(preview.dataset.thumbSaved)) {
        void fetchApneThumbnail(preview);
      } else if (preview.dataset.thumbSaved === "check") {
        void checkApneSourceForTile(preview.dataset.showId, preview.dataset.dateKey).then((status) => {
          if (preview.isConnected && status === "Available") void fetchApneThumbnail(preview);
        });
      }
    }
  }, { threshold: 0.01 });
  apneThumbnailObserver = observer;
  function observeOpenTiles(details) {
    if (!details.open) return;
    for (const preview of details.querySelectorAll(".apne-episode-preview[data-thumb-saved='1'], .apne-episode-preview[data-thumb-saved='0'], .apne-episode-preview[data-thumb-saved='official'], .apne-episode-preview[data-thumb-saved='check']")) {
      if (!seen.has(preview)) observer.observe(preview);
    }
  }
  for (const details of list.querySelectorAll("details.apne-show-card")) {
    observeOpenTiles(details);
    details.addEventListener("toggle", () => observeOpenTiles(details));
  }
}
async function fetchApneThumbnail(preview) {
  const showId = preview.dataset.showId;
  const dateKey = preview.dataset.dateKey;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(showId || "") ||
      !/^\d{4}-\d{2}-\d{2}$/.test(dateKey || "")) return;
  const kind = preview.dataset.thumbSaved;
  const isSaved = kind === "1";
  const isOfficial = kind === "official";
  const url = (isOfficial ? "/apne/official-thumb/" : (isSaved ? "/apne/thumb/" : "/apne/live-thumb/")) + encodeURIComponent(showId) + "/" + dateKey + ".jpg";
  for (let attempt = 0; attempt < (isSaved || isOfficial ? 15 : 35) && preview.isConnected; attempt += 1) {
    let response;
    try { response = await fetch(url, { method: "HEAD", credentials: "same-origin", cache: "no-store" }); }
    catch { return; }
    if (response.status === 200) {
      const img = document.createElement("img");
      img.alt = isOfficial ? "Official episode artwork" : (isSaved ? "Saved episode preview" : "Episode preview");
      img.loading = "eager"; // Tile visibility is already gated by IntersectionObserver.
      img.decoding = "async";
      img.onload = () => {
        if (!preview.isConnected) return;
        preview.replaceChildren(img);
        preview.classList.add("has-thumbnail");
        preview.setAttribute("aria-label", isOfficial ? "Official episode artwork" : (isSaved ? "Saved episode thumbnail" : "Episode preview thumbnail"));
      };
      img.onerror = () => {};
      img.src = url;
      return;
    }
    if (response.status !== 202) return;
    await new Promise((resolve) => setTimeout(resolve, isSaved || isOfficial ? 1500 : 1800));
  }
}

// Source checks run only for visible, unsaved episode tiles. The UI refreshes
// just that tile to avoid resetting thumbnails, scroll position or accordions.
const apneSourceInflight = new Map();
function applyApneSourceStatus(showId, dateKey, result) {
  const show = state.apneDaily.shows.find(x => x.id === showId);
  const episode = show?.recentEpisodes?.find(x => x.dateKey === dateKey);
  if (!episode || ["Saved", "Downloading", "Saving to iCloud"].includes(episode.status)) return;
  episode.status = result.status;
  episode.detail = result.detail || "";
  episode.sourceMode = result.mode || null;
  const wrap = Array.from($("#apneDailyList").querySelectorAll(".apne-show-wrap[data-show-id]"))
    .find(node => node.dataset.showId === showId);
  const tile = Array.from(wrap?.querySelectorAll(".apne-episode-tile[data-date-key]") || [])
    .find(node => node.dataset.dateKey === dateKey);
  if (tile) {
    for (const name of ["is-listed", "is-stream-link-found", "is-available", "is-source-unavailable", "is-check-failed"])
      tile.classList.remove(name);
    tile.classList.add(apneStatusClass(result.status));
    const badge = tile.querySelector(".apne-episode-status");
    if (badge) { badge.className = "apne-episode-status " + apneStatusClass(result.status); badge.textContent = result.status; }
    const note = tile.querySelector(".apne-episode-note");
    if (note) note.textContent = result.detail || "";
    const actions = tile.querySelector('.apne-recent-actions');
    const primary = actions?.firstElementChild;
    const streamOnly = result.status === "Available" && result.mode === "embed";
    const retry = result.status === "Source unavailable" || result.status === "Check failed";
    if (primary) {
      primary.dataset.act = streamOnly ? "stream-apne" : (retry ? "check-apne-source" : "download-episode");
      primary.textContent = streamOnly ? "Stream" : (retry ? "Recheck" : "Download");
      primary.disabled = false;
    }
    const other = actions?.querySelector('button:nth-child(2)');
    if (streamOnly) other?.remove();
    else if (actions && primary && !other) {
      const secondary = document.createElement('button');
      secondary.type = 'button';
      secondary.className = 'btn small secondary apne-recent-action';
      secondary.dataset.act = 'stream-apne';
      secondary.dataset.dateKey = dateKey;
      secondary.textContent = 'Stream';
      actions.appendChild(secondary);
    }
    const stream = actions?.querySelector('[data-act="stream-apne"]');
    if (stream) stream.disabled = retry;
    const preview = tile.querySelector(".apne-episode-preview");
    if (preview) preview.dataset.thumbSaved = apnePreviewKind(showId,dateKey,false,result.status,result.mode);
  }
  if (show.episode?.dateKey === dateKey && show.status !== "Saved") {
    show.status = result.status;
    show.detail = result.detail || "";
    const badge = wrap?.querySelector(".apne-show-toggle .apne-status");
    if (badge) badge.lastChild.textContent = result.status;
    const mainButton = wrap?.querySelector(".apne-show-actions .apne-download-today");
    if (mainButton) {
      const retry = result.status === "Source unavailable" || result.status === "Check failed";
      mainButton.dataset.act = retry ? "check-latest-source" : "download";
      mainButton.textContent = retry ? "Recheck source" : "Download Latest";
    }
    const mainStream = wrap?.querySelector('.apne-show-actions [data-act="stream-apne"]');
    if (mainStream) mainStream.disabled = result.status === "Source unavailable";
  }
}

async function checkApneSourceForTile(showId, dateKey, {force = false} = {}) {
  const show = state.apneDaily.shows.find(x => x.id === showId);
  const episode = show?.recentEpisodes?.find(x => x.dateKey === dateKey);
  if (!episode || episode.status === "Saved") return episode?.status || null;
  if (!force && episode.status !== "Listed") return episode.status;
  const key = showId + ":" + dateKey;
  if (apneSourceInflight.has(key)) return apneSourceInflight.get(key);
  const request = (async () => {
    try {
      const result = await api.post("/api/apne-daily/shows/" + encodeURIComponent(showId) +
        "/episodes/" + encodeURIComponent(dateKey) + "/check-source", {force});
      applyApneSourceStatus(showId, dateKey, result);
      if (force) toast(result.status + ": " + (result.detail || ""));
      return result.status;
    } catch (error) {
      if (force) toast(error.message, true);
      return null;
    }
  })();
  apneSourceInflight.set(key, request);
  try { return await request; } finally { if (apneSourceInflight.get(key) === request) apneSourceInflight.delete(key); }
}

function renderApneDaily() {
  const list = $("#apneDailyList");
  if (!list) return;
  const shows = state.apneDaily.shows || [];
  // Polls redraw the cards while videos are downloading. Preserve native details
  // expansion before replacing the DOM, rather than closing the user's show.
  const focusedSummary = document.activeElement?.closest?.("summary.apne-show-toggle");
  const focusedShowId = focusedSummary?.closest("[data-show-id]")?.dataset.showId;
  for (const card of list.querySelectorAll("details.apne-show-card[data-show-id]")) {
    state.apneDaily.expandedByShow[card.dataset.showId] = card.open;
  }
  if (!shows.length) {
    list.innerHTML = '<article class="apne-show-card is-checking"><div class="apne-show-main"><h3>Anupamaa</h3><div class="apne-status"><span class="apne-status-dot"></span>Checking</div></div></article>';
    return;
  }

  list.innerHTML = shows.map((show) => {
    const status = show.status || "Checking";
    const busy = apneStatusBusy(status);
    const saved = status === "Saved";
    const episode = show.episode || {};
    const detail = show.detail || episode.dateLabel || "";
    const sourceRetry = status === "Source unavailable" || status === "Check failed";
    const buttonText = saved ? "Play Latest" : (sourceRetry ? "Recheck source" : (status === "Failed" ? "Retry Latest" : "Download Latest"));
    const disabled = busy;
    const action = saved ? "play" : (sourceRetry ? "check-latest-source" : "download");

    const historyEpisodes = show.recentEpisodes || [];
    const pageSize = Math.max(1, Number(show.history?.pageSize || 10));
    const pageCount = Math.max(1, Math.ceil(historyEpisodes.length / pageSize));
    const requestedPage = Math.max(1, Number(state.apneDaily.pageByShow?.[show.id] || 1));
    const page = Math.min(pageCount, requestedPage);
    state.apneDaily.pageByShow[show.id] = page;
    const pageStart = (page - 1) * pageSize;
    const pageEpisodes = historyEpisodes.slice(pageStart, pageStart + pageSize);
    const historyMonths = Number(show.history?.months || 3);
    const historyTotal = Number(show.history?.total ?? historyEpisodes.length);

    const historyHtml = historyEpisodes.length
      ? '<div class="apne-recent">' +
          '<div class="apne-recent-head">' +
            '<div class="apne-recent-title">Episodes</div>' +
            '<div class="apne-history-range">Last ' + esc(historyMonths) + ' months · ' + esc(historyTotal) + ' episodes</div>' +
          '</div>' +
          '<div class="apne-episode-grid" aria-label="Episode tiles for ' + esc(show.name) + '">' +
          pageEpisodes.map((recent, pageIndex) => {
            const recentStatus = recent.status || "Listed";
            const sourceMissing = recentStatus === "Source unavailable";
            const sourceRetry = sourceMissing || recentStatus === "Check failed";
            const recentSaved = recentStatus === "Saved" && recent.itemId;
            const streamOnly = recentStatus === "Available" && recent.sourceMode === "embed";
            const recentBusy = apneStatusBusy(recentStatus);
            const recentAction = recentSaved ? "play-episode" : (streamOnly ? "stream-apne" : (sourceRetry ? "check-apne-source" : "download-episode"));
            const recentButton = recentSaved ? "Play" : (streamOnly ? "Stream" : (sourceRetry ? "Recheck" : (recentBusy ? (recentStatus === "Saving to iCloud" ? "Saving…" : "Downloading…") : (recentStatus === "Failed" ? "Retry" : "Download"))));
            const recentLabel = recent.dateLabel || recent.dateKey || "Episode";
            const absoluteIndex = pageStart + pageIndex;
            const badge = absoluteIndex === 0 ? "Latest" : (recent.dateKey && recent.dateKey === state.apneDaily.today ? "Today" : "");
            const subLabel = recentBusy
              ? (recent.detail || "Saving to Mac…")
              : (recentStatus === "Failed" ? (recent.detail || "Download failed") : (recentSaved ? "Saved on Mac + iCloud Drive" : (recent.detail || "Listed by APNE; stream not checked yet.")));
            const progress = state.apneDaily.progressByKey[show.id + ":" + recent.dateKey];
            const progressPct = progress?.durationSeconds > 0
              ? (progress.completed ? 100 : Math.min(99, Math.floor(100 * progress.positionSeconds / progress.durationSeconds))) : null;
            const canResume = !progress?.completed && Number(progress?.positionSeconds) >= 5;
            const progressLabel = progress?.completed ? "Watched" : canResume
              ? "In progress · " + (progressPct === null ? "" : progressPct + "% · ") + fmtDur(progress.positionSeconds) + " position"
              : (streamOnly ? "Tracking unavailable for embedded video" : "Not started");
            const progressHtml = state.apneDaily.progressReady
              ? '<div class="apne-watch-tracker"><span class="apne-watch-label">' + esc(progressLabel) + '</span>' +
                  (progressPct !== null
                    ? '<div class="apne-watch-track" role="progressbar" aria-label="Episode playback position" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + progressPct + '"><i style="width:' + progressPct + '%"></i></div>' : '') +
                  '<div class="apne-watch-actions">' +
                    (canResume && !streamOnly ? '<button class="btn small secondary" type="button" data-act="resume-apne" data-date-key="' + esc(recent.dateKey) + '" data-item-id="' + esc(recentSaved ? recent.itemId : '') + '">Resume</button>' : '') +
                    '<button class="btn small ghost" type="button" data-act="mark-apne-watched" data-date-key="' + esc(recent.dateKey) + '" data-watched="' + (!progress?.completed) + '">' + (progress?.completed ? 'Mark unwatched' : 'Mark watched') + '</button>' +
                  '</div></div>' : '';
            const episodeMeta = [
              recent.episodeNumber ? "Episode " + recent.episodeNumber : "",
              recent.episodeTitle || "",
            ].filter(Boolean).join(" · ");

            return '<article class="apne-recent-row apne-episode-tile ' + apneStatusClass(recentStatus) + '" data-date-key="' + esc(recent.dateKey || "") + '">' +
              '<div class="apne-episode-preview" data-show-id="' + esc(show.id) + '" data-date-key="' + esc(recent.dateKey || "") + '" data-thumb-saved="' + apnePreviewKind(show.id,recent.dateKey,Boolean(recentSaved),recentStatus,recent.sourceMode) + '" role="img" aria-label="Thumbnail not available yet for ' + esc(recentLabel) + '">' +
                '<span class="apne-episode-preview-icon" aria-hidden="true"></span>' +
                '<span class="apne-episode-preview-label">APNE TV</span>' +
                '<span class="apne-episode-preview-caption">Preview coming soon</span>' +
              '</div>' +
              '<div class="apne-episode-tile-body">' +
                '<div class="apne-recent-heading"><strong>' + esc(recentLabel) + '</strong>' +
                  (badge ? '<span class="apne-date-badge">' + esc(badge) + '</span>' : '') +
                '</div>' +
                (episodeMeta ? '<p class="apne-episode-name">' + esc(episodeMeta) + '</p>' : '') +
                '<div class="apne-episode-status-row">' +
                  '<span class="apne-episode-status ' + apneStatusClass(recentStatus) + '">' + esc(recentStatus) + '</span>' +
                  '<span class="apne-episode-note ' + (recentStatus === "Failed" ? 'apne-recent-error' : '') + '">' + esc(subLabel) + '</span>' +
                '</div>' +
                progressHtml +
                '<div class="apne-recent-actions">' +
                  '<button class="btn small ' + (recentSaved ? 'secondary' : '') + ' apne-recent-action" type="button" data-act="' + recentAction + '" data-date-key="' + esc(recent.dateKey || "") + '" data-item-id="' + esc(recent.itemId || "") + '" ' + (recentBusy ? 'disabled' : '') + '>' + esc(recentButton) + '</button>' +
                  (recent.dateKey && !streamOnly ? '<button class="btn small secondary apne-recent-action" type="button" data-act="stream-apne" data-date-key="' + esc(recent.dateKey) + '" data-item-id="' + esc(recentSaved ? recent.itemId : '') + '" ' + (sourceMissing ? 'disabled title="Source unavailable. Use Recheck first."' : '') + '>Stream</button>' : '') +
                '</div>' +
              '</div>' +
            '</article>';
          }).join("") +
          '</div>' +
          (pageCount > 1
            ? '<div class="apne-pagination" aria-label="Episode history pages">' +
                '<button class="btn small ghost apne-page-btn" type="button" data-act="apne-page-newer" ' + (page <= 1 ? 'disabled' : '') + '>Newer</button>' +
                '<span class="apne-page-label">Page ' + esc(page) + ' of ' + esc(pageCount) + '</span>' +
                '<button class="btn small ghost apne-page-btn" type="button" data-act="apne-page-older" ' + (page >= pageCount ? 'disabled' : '') + '>Older</button>' +
              '</div>'
            : '') +
        '</div>'
      : '';

    const latestMeta = [
      episode.episodeNumber ? "Episode " + episode.episodeNumber : "",
      episode.episodeTitle || "",
    ].filter(Boolean).join(" · ");

    const expanded = state.apneDaily.expandedByShow[show.id] === true;
    return '<div class="apne-show-wrap" data-show-id="' + esc(show.id) + '">' +
      '<details class="apne-show-card ' + apneStatusClass(status) + '" data-show-id="' + esc(show.id) + '"' + (expanded ? ' open' : '') + '>' +
      '<summary class="apne-show-toggle">' +
        '<span class="apne-show-heading"><h3>' + esc(show.name) + '</h3>' +
          '<span class="apne-show-summary-line">' +
            '<span class="apne-status"><span class="apne-status-dot"></span>' + esc(status) + '</span>' +
            (detail ? '<span class="apne-show-summary-detail">' + esc(detail) + '</span>' : '') +
          '</span>' +
        '</span>' +
        '<span class="apne-show-chevron" aria-hidden="true"></span>' +
      '</summary>' +
      '<div class="apne-show-content">' +
        '<div class="apne-show-main">' +
          '<div class="apne-show-copy">' +
            (latestMeta ? '<div class="apne-latest-name">' + esc(latestMeta) + '</div>' : '') +
          '</div>' +
          '<div class="apne-show-actions">' +
            '<button class="btn apne-download-today ' + (saved ? 'secondary' : '') + '" data-act="' + action + '" type="button" ' + (disabled ? 'disabled' : '') + '>' + esc(buttonText) + '</button>' +
            (episode.dateKey ? '<button class="btn secondary apne-native-stream" data-act="stream-apne" data-date-key="' + esc(episode.dateKey) + '" data-item-id="' + esc(saved ? show.itemId : '') + '" type="button" ' + (status === "Source unavailable" ? 'disabled title="Source unavailable. Use Recheck first."' : '') + '>Stream</button>' : '') +
          '</div>' +
        '</div>' +
        (apneStatusBusy(status) && status !== "Checking" ? '<div class="apne-progress"><i></i></div>' : '') +
        historyHtml +
      '</div>' +
    '</details>' +
    '<button class="btn small ghost apne-edit-name-btn" type="button" data-act="edit-apne-name" aria-label="Edit name for ' + esc(show.name) + '">Edit name</button>' +
    '</div>';
  }).join("");
  observeApneThumbnails(list);
  if (focusedShowId) {
    const restored = Array.from(list.querySelectorAll("details.apne-show-card[data-show-id]"))
      .find((card) => card.dataset.showId === focusedShowId);
    restored?.querySelector("summary.apne-show-toggle")?.focus({ preventScroll: true });
  }
}
function scheduleApneDailyPoll() {
  if (state.apneDaily.pollTimer) clearTimeout(state.apneDaily.pollTimer);
  state.apneDaily.pollTimer = null;
  if (state.mode !== "apne") return;
  const hasBusyDownload = (state.apneDaily.shows || []).some((show) =>
    apneStatusBusy(show.status) ||
    (show.recentEpisodes || []).some((episode) => apneStatusBusy(episode.status))
  );
  if (!hasBusyDownload) return;
  state.apneDaily.pollTimer = setTimeout(() => loadApneDaily({ quiet: true }), 1600);
}

async function loadApneDaily({ quiet = false } = {}) {
  if (state.apneDaily.loading) return;
  state.apneDaily.loading = true;
  if (!quiet && state.apneDaily.shows.length) {
    state.apneDaily.shows = state.apneDaily.shows.map((show) => (
      apneStatusBusy(show.status) && show.status !== "Checking" ? show : { ...show, status: "Checking", detail: "Checking APNE TV…" }
    ));
    renderApneDaily();
  }
  try {
    const [data, progressResult] = await Promise.all([
      api.get("/api/apne-daily"),
      api.get("/api/apne/progress").catch(() => null),
    ]);
    if (progressResult && Array.isArray(progressResult.episodes)) {
      state.apneDaily.progressByKey = Object.fromEntries(progressResult.episodes.map((item) => [item.showId + ":" + item.dateKey, item]));
      state.apneDaily.progressReady = true;
    }
    state.apneDaily.today = data.today || "";
    state.apneDaily.shows = data.shows || [];
    renderApneDaily();
    scheduleApneDailyPoll();
  } catch (error) {
    if (!state.apneDaily.shows.length) {
      state.apneDaily.shows = [{ id: "anupamaa", name: "Anupamaa", status: "Failed", detail: error.message }];
    } else {
      state.apneDaily.shows = state.apneDaily.shows.map((show) => ({ ...show, status: "Failed", detail: error.message }));
    }
    renderApneDaily();
  } finally {
    state.apneDaily.loading = false;
  }
}

async function openApneDaily() {
  setMode("apne");
  if (!state.apneDaily.shows.length) {
    state.apneDaily.shows = [{ id: "anupamaa", name: "Anupamaa", status: "Checking", detail: "Checking APNE TV…" }];
    renderApneDaily();
  }
  await loadApneDaily();
}

async function startApneDailyDownload(showId) {
  const show = state.apneDaily.shows.find((item) => item.id === showId);
  if (!show) return;
  show.status = "Downloading";
  show.detail = "Preparing download on Mac…";
  renderApneDaily();
  try {
    const job = await api.post("/api/apne-daily/shows/" + encodeURIComponent(showId) + "/download", {});
    show.status = job.status || "Downloading";
    show.detail = job.detail || "Preparing download on Mac…";
    if (job.itemId) show.itemId = job.itemId;
    renderApneDaily();
    if (show.status === "Saved") {
      await loadPlaylists().catch(() => {});
      toast("Already saved on Mac + iCloud Drive");
    } else {
      toast("Preparing download on Mac…");
    }
    scheduleApneDailyPoll();
  } catch (error) {
    show.status = "Failed";
    show.detail = error.message;
    renderApneDaily();
    toast(error.message, true);
  }
}

async function startApneEpisodeDownload(showId, dateKey) {
  const show = state.apneDaily.shows.find((item) => item.id === showId);
  const episode = show?.recentEpisodes?.find((item) => item.dateKey === dateKey);
  if (!show || !episode) return;
  episode.status = "Downloading";
  episode.detail = "Resolving APNE stream…";
  renderApneDaily();
  try {
    const job = await api.post(
      "/api/apne-daily/shows/" + encodeURIComponent(showId) + "/episodes/" + encodeURIComponent(dateKey) + "/download",
      {}
    );
    episode.status = job.status || "Downloading";
    episode.detail = job.detail || "Saving to Mac…";
    if (job.itemId) episode.itemId = job.itemId;
    renderApneDaily();
    if (episode.status === "Saved") {
      await loadPlaylists().catch(() => {});
      toast("Episode already saved on Mac + iCloud Drive");
      await loadApneDaily({ quiet: true });
    } else {
      toast("Downloading episode to Mac, then iCloud Drive…");
      scheduleApneDailyPoll();
    }
  } catch (error) {
    episode.status = "Failed";
    episode.detail = error.message;
    renderApneDaily();
    toast(error.message, true);
  }
}

const APNE_RETURN_SESSION_KEY = "ytStreamerApneReturnState";

function rememberApneReturnState() {
  // Leave the native player independent of the SPA while remembering where the
  // viewer was in APNE Daily. sessionStorage is optional (private browsing).
  const expandedByShow = { ...state.apneDaily.expandedByShow };
  for (const card of document.querySelectorAll("details.apne-show-card[data-show-id]")) {
    expandedByShow[card.dataset.showId] = card.open;
  }
  try {
    sessionStorage.setItem(APNE_RETURN_SESSION_KEY, JSON.stringify({
      expandedByShow,
      pageByShow: state.apneDaily.pageByShow,
      scrollY: window.scrollY,
    }));
  } catch { /* Navigation still works when session storage is unavailable. */ }
}

function restoreApneReturnState() {
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(APNE_RETURN_SESSION_KEY) || "null");
    sessionStorage.removeItem(APNE_RETURN_SESSION_KEY);
  } catch { return null; }
  if (!saved || typeof saved !== "object") return null;
  for (const [id, page] of Object.entries(saved.pageByShow || {})) {
    if (/^[a-z0-9-]{1,90}$/.test(id) && Number.isInteger(page) && page >= 1 && page <= 100)
      state.apneDaily.pageByShow[id] = page;
  }
  for (const [id, expanded] of Object.entries(saved.expandedByShow || {})) {
    if (/^[a-z0-9-]{1,90}$/.test(id) && typeof expanded === "boolean")
      state.apneDaily.expandedByShow[id] = expanded;
  }
  return {
    scrollY: Number.isFinite(saved.scrollY) && saved.scrollY >= 0 ? saved.scrollY : null,
    expandedByShow: { ...state.apneDaily.expandedByShow },
    pageByShow: { ...state.apneDaily.pageByShow },
  };
}

function streamApneLiveEpisode(showId, dateKey, resume = false) {
  if (!/^[a-z0-9-]{1,90}$/.test(String(showId || "")) || !/^\d{4}-\d{2}-\d{2}(?:-e[1-9]\d{0,5})?$/.test(String(dateKey || "")))
    return toast("APNE episode unavailable", true);
  rememberApneReturnState();
  window.location.assign("https://stream.ameshalex.com/apne/live/watch/" + encodeURIComponent(showId) + "/" + encodeURIComponent(dateKey) + (resume ? "?resume=1" : ""));
}

function streamApneNativeItem(itemId, resume = false) {
  if (!/^[a-f0-9]{16}$/.test(String(itemId || ""))) return toast("Saved episode unavailable", true);
  // Keep the existing native HTML5 / iOS AVFoundation player and authenticated
  // external origin, but navigate in this tab rather than opening another.
  rememberApneReturnState();
  window.location.assign("https://stream.ameshalex.com/apne/watch/" + encodeURIComponent(itemId) + (resume ? "?resume=1" : ""));
}

async function playApneDailyItem(itemId) {
  let item = downloadedLocalItems().find((entry) => entry.id === itemId);
  if (!item) {
    await loadPlaylists().catch(() => {});
    item = downloadedLocalItems().find((entry) => entry.id === itemId);
  }
  if (!item) return toast("Saved episode is not in Downloaded Videos yet", true);
  await playItem(item);
}

function openApneRenameShow(showId) {
  const show = state.apneDaily.shows.find((item) => item.id === showId);
  if (!show) return toast("Show not found", true);
  openModal(
    '<h3>Edit show name</h3>' +
    '<label for="apneRenameInput">Show name</label>' +
    '<input id="apneRenameInput" maxlength="120" autocomplete="off" autofocus />' +
    '<div class="modal-actions">' +
      '<button class="btn ghost" id="apneRenameCancel" type="button">Cancel</button>' +
      '<button class="btn" id="apneRenameSave" type="button">Save name</button>' +
    '</div>'
  );
  const input = $("#apneRenameInput");
  input.value = show.name;
  input.select();
  $("#apneRenameCancel").onclick = closeModal;
  const save = async () => {
    const name = input.value.trim();
    if (!name || name.length > 120) return toast("Show name must be 1–120 characters", true);
    const button = $("#apneRenameSave");
    button.disabled = true;
    try {
      const updated = await api.patch("/api/apne-daily/shows/" + encodeURIComponent(showId), { name });
      show.name = updated.name;
      closeModal();
      renderApneDaily();
      const restored = Array.from($("#apneDailyList").querySelectorAll(".apne-show-wrap[data-show-id]"))
        .find((node) => node.dataset.showId === showId);
      restored?.querySelector("[data-act='edit-apne-name']")?.focus({ preventScroll: true });
      toast("Show renamed");
    } catch (error) {
      button.disabled = false;
      toast(error.message, true);
    }
  };
  $("#apneRenameSave").onclick = save;
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void save(); }
  });
}

function renderApneManageRows() {
  const list = $("#apneManageList");
  if (!list) return;
  const shows = state.apneDaily.shows || [];
  list.innerHTML = shows.map((show) =>
    '<div class="apne-manage-row" data-show-id="' + esc(show.id) + '">' +
      '<div><strong>' + esc(show.name) + '</strong><small>' + esc(show.url || "") + '</small></div>' +
      (show.builtIn ? '<span class="apne-built-in">Built in</span>' : '<button class="btn small ghost" data-act="remove-apne-show" type="button">Remove</button>') +
    '</div>'
  ).join("");
}

function openApneManageShows() {
  openModal(
    '<h3>Manage APNE Daily Shows</h3>' +
    '<div class="apne-manage-list" id="apneManageList"></div>' +
    '<label for="apneShowUrl">APNE show URL</label>' +
    '<input id="apneShowUrl" inputmode="url" placeholder="https://apnetv.xyz/Hindi-Serial/Show-Name" />' +
    '<label for="apneShowName">Name <span class="muted">(optional)</span></label>' +
    '<input id="apneShowName" placeholder="Show name" />' +
    '<div class="modal-actions"><button class="btn ghost" id="apneManageClose" type="button">Close</button><button class="btn" id="apneAddShow" type="button">Add Show</button></div>'
  );
  renderApneManageRows();
  $("#apneManageClose").onclick = closeModal;
  $("#apneAddShow").onclick = async () => {
    const url = $("#apneShowUrl").value.trim();
    const name = $("#apneShowName").value.trim();
    if (!url) return toast("Paste an APNE show URL", true);
    const button = $("#apneAddShow");
    button.disabled = true;
    try {
      await api.post("/api/apne-daily/shows", { url, name });
      closeModal();
      await loadApneDaily();
      openApneManageShows();
      toast("Show added");
    } catch (error) {
      toast(error.message, true);
      button.disabled = false;
    }
  };
  bindTap($("#apneManageList"), async (event) => {
    const button = event.target.closest('[data-act="remove-apne-show"]');
    if (!button) return;
    const row = button.closest("[data-show-id]");
    if (!row) return;
    button.disabled = true;
    try {
      await api.del("/api/apne-daily/shows/" + encodeURIComponent(row.dataset.showId));
      await loadApneDaily();
      renderApneManageRows();
      toast("Show removed");
    } catch (error) {
      toast(error.message, true);
      button.disabled = false;
    }
  });
}

// ---- Processed YouTube library ----
const legacy = {
  playing: null,
  resolution: null,
  downloading: false,
};

function clock(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return (h ? h + ":" : "") + String(m).padStart(h ? 2 : 1, "0") + ":" + String(s).padStart(2, "0");
}

function legacyStatus(text, bad = false) {
  const el = $("#legacyStatus");
  if (!el) return;
  el.textContent = text || "";
  el.style.color = bad ? "#ff8a8a" : "";
}

function setLegacyPlaylistSummary(text) {
  const el = $("#legacyPlaylistSummary");
  if (el) el.textContent = text;
}

function selectedLegacyResolutions() {
  return [...document.querySelectorAll("#legacyResolutions input:checked")].map((el) => parseInt(el.value, 10));
}

function setLegacyProgress(pct, hidden = false) {
  const bar = $("#legacyProgress");
  if (!bar) return;
  bar.hidden = hidden;
  bar.querySelector("i").style.width = `${Math.max(0, Math.min(100, pct || 0))}%`;
}

async function loadLegacyLibrary() {
  state.legacyItems = await api.get("/api/legacy-library");
  renderLegacyLibrary();
}

async function loadLegacyPlaylists() {
  state.legacyPlaylists = await api.get("/api/legacy-library/playlists");
  if (!state.selectedLegacyPlaylistId && state.legacyPlaylists.length) {
    state.selectedLegacyPlaylistId = state.legacyPlaylists[0].id;
  }
  if (!state.legacyPlaylists.some((playlist) => playlist.id === state.selectedLegacyPlaylistId)) {
    state.selectedLegacyPlaylistId = state.legacyPlaylists[0]?.id || null;
  }
  renderLegacyPlaylists();
  await loadSelectedLegacyPlaylistVideos();
}

function renderLegacyPlaylists() {
  const select = $("#legacyPlaylistSelect");
  if (!select) return;
  if (!state.legacyPlaylists.length) {
    select.innerHTML = `<option>No playlists</option>`;
    select.disabled = true;
    $("#legacyDeletePlaylistBtn").disabled = true;
    setLegacyPlaylistSummary("No playlists");
    return;
  }
  select.disabled = false;
  select.innerHTML = state.legacyPlaylists.map((playlist) => (
    `<option value="${esc(playlist.id)}" ${playlist.id === state.selectedLegacyPlaylistId ? "selected" : ""}>${esc(playlist.name || playlist.url)}</option>`
  )).join("");
  const active = selectedLegacyPlaylist();
  $("#legacyDeletePlaylistBtn").disabled = !active || active.builtin;
  setLegacyPlaylistSummary(active ? (active.name || active.url || "Selected playlist") : `${state.legacyPlaylists.length} playlist${state.legacyPlaylists.length === 1 ? "" : "s"}`);
}

function selectedLegacyPlaylist() {
  return state.legacyPlaylists.find((playlist) => playlist.id === state.selectedLegacyPlaylistId) || null;
}

async function loadSelectedLegacyPlaylistVideos() {
  const container = $("#legacyPlaylistVideos");
  const playlist = selectedLegacyPlaylist();
  if (!container) return;
  if (!playlist) {
    state.legacyPlaylistVideos = [];
    setLegacyPlaylistSummary("No playlist selected");
    container.innerHTML = `<div class="legacy-empty">No playlist selected.</div>`;
    return;
  }
  setLegacyPlaylistSummary("Loading playlist...");
  container.innerHTML = `<div class="legacy-empty">Loading playlist...</div>`;
  try {
    const data = await api.get(`/api/legacy-library/playlists/${encodeURIComponent(playlist.id)}/videos`);
    state.legacyPlaylistVideos = data.videos || [];
    renderLegacyPlaylistVideos();
  } catch (e) {
    state.legacyPlaylistVideos = [];
    setLegacyPlaylistSummary("Could not load playlist");
    container.innerHTML = `<div class="legacy-empty">Could not load playlist: ${esc(e.message)}</div>`;
  }
}

function legacyVideoProcessed(video) {
  const id = String(video.id || "");
  return state.legacyItems.some((item) => (
    item.originalYoutubeId === id ||
    String(item.originalUrl || "").includes(id)
  ));
}

function renderLegacyPlaylistVideos() {
  const container = $("#legacyPlaylistVideos");
  if (!container) return;
  const playlist = selectedLegacyPlaylist();
  const playlistName = playlist?.name || playlist?.url || "Playlist";
  setLegacyPlaylistSummary(`${playlistName} · ${state.legacyPlaylistVideos.length} video${state.legacyPlaylistVideos.length === 1 ? "" : "s"}`);
  if (!state.legacyPlaylistVideos.length) {
    container.innerHTML = `<div class="legacy-empty">Playlist is empty or could not be loaded.</div>`;
    return;
  }
  container.innerHTML = state.legacyPlaylistVideos.map((video) => {
    const processed = legacyVideoProcessed(video);
    return `<div class="legacy-playlist-row" data-video-id="${esc(video.id)}">
      <div class="meta">
        <div class="title">${esc(video.title)}</div>
        <div class="sub">${fmtDur(video.duration)}${video.duration ? " · " : ""}${esc(video.url)}</div>
      </div>
      <div class="actions">
        <button class="btn small ${processed ? "ghost" : "secondary"}" data-act="download-video" type="button" ${processed ? "disabled" : ""}>${processed ? "Processed" : "Download"}</button>
        <button class="btn small ghost" data-act="stream-video" type="button">Stream</button>
      </div>
    </div>`;
  }).join("");
}

function renderLegacyLibrary() {
  const list = $("#legacyList");
  if (!list) return;
  const localItems = downloadedLocalItems();
  if (!state.legacyItems.length && !localItems.length) {
    list.innerHTML = `<div class="legacy-empty">No downloaded videos yet.</div>`;
    return;
  }
  const localHtml = localItems.map((item) => `
    <div class="legacy-item ${item.id === state.playingItemId ? "active" : ""}" data-local-id="${esc(item.id)}">
      <div class="meta">
        <div class="title">${esc(item.title)}</div>
        <div class="sub">Local MP4 · synced video + audio</div>
      </div>
      <div class="actions">
        <button class="btn small secondary" data-act="play-local" type="button">Play</button>
      </div>
    </div>`).join("");
  const processedHtml = state.legacyItems.map((item) => {
    const cacheReady = item.webcodecsCache?.status === "ready";
    const cacheResolutions = cacheReady && Array.isArray(item.webcodecsCache?.resolutions)
      ? item.webcodecsCache.resolutions
      : [];
    const cacheLabel = cacheReady
      ? ` · CDN ${cacheResolutions.length ? cacheResolutions.join("p/") + "p " : ""}ready`
      : "";
    return `
    <div class="legacy-item ${item.id === state.legacyPlayingId ? "active" : ""}" data-id="${esc(item.id)}">
      <div class="meta">
        <div class="title">${esc(item.title)}</div>
        <div class="sub">${fmtDur(item.duration)}${item.duration ? " · " : ""}${esc((item.resolutions || []).join("p, "))}p${cacheLabel}</div>
      </div>
      <div class="actions">
        <button class="btn small secondary" data-act="play" type="button">Play</button>
        ${cacheReady ? "" : '<button class="btn small ghost" data-act="prepare-cdn" type="button">Prepare CDN</button>'}
        <button class="btn small ghost" data-act="delete" type="button">Delete</button>
      </div>
    </div>`;
  }).join("");
  list.innerHTML = localHtml + processedHtml;
}

async function probeLegacyFormats() {
  const url = $("#legacyUrl").value.trim();
  if (!url) return toast("Paste a YouTube URL first", true);
  const btn = $("#legacyProbeBtn");
  btn.disabled = true;
  btn.textContent = "Checking...";
  legacyStatus("Checking available qualities...");
  try {
    const info = await api.get(`/api/legacy-library/formats?url=${encodeURIComponent(url)}`);
    const available = info.availableResolutions || [];
    document.querySelectorAll("#legacyResolutions label").forEach((label) => {
      const input = label.querySelector("input");
      const value = parseInt(input.value, 10);
      const ok = available.some((height) => height <= value && height >= 240);
      input.disabled = !ok;
      if (!ok) input.checked = false;
      label.classList.toggle("disabled", !ok);
    });
    legacyStatus(`${info.title || "Video"} · available: ${available.join("p, ")}p`);
  } catch (e) {
    legacyStatus(e.message, true);
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Check";
  }
}

async function startLegacyDownload() {
  const url = $("#legacyUrl").value.trim();
  return startLegacyDownloadForUrl(url, { clearInput: true });
}

async function startLegacyDownloadForUrl(url, { clearInput = false } = {}) {
  if (!url) return toast("Paste a YouTube URL first", true);
  const resolutions = selectedLegacyResolutions();
  if (!resolutions.length) return toast("Select at least one quality", true);
  const btn = $("#legacyDownloadBtn");
  btn.disabled = true;
  legacy.downloading = true;
  setLegacyProgress(0, false);
  legacyStatus("Starting download...");
  try {
    const { jobId } = await api.post("/api/legacy-library/download", { url, resolutions });
    await pollLegacyDownload(jobId);
    if (clearInput) $("#legacyUrl").value = "";
    await loadLegacyLibrary();
    renderLegacyPlaylistVideos();
    toast("Processed video ready");
  } catch (e) {
    legacyStatus(e.message, true);
    toast(e.message, true);
  } finally {
    legacy.downloading = false;
    btn.disabled = false;
  }
}

function pollLegacyDownload(jobId) {
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const job = await api.get(`/api/legacy-library/jobs/${jobId}`);
        setLegacyProgress(job.pct || 0, false);
        legacyStatus(`${job.message || job.status || "Processing"} · ${Math.round(job.pct || 0)}%`);
        if (job.status === "done") return resolve(job);
        if (job.status === "error") return reject(new Error(job.error || "download failed"));
        setTimeout(tick, 1000);
      } catch (e) {
        reject(e);
      }
    };
    tick();
  });
}

async function prepareLegacyCdn(item) {
  if (!item?.id) return;
  legacyStatus(`Preparing CDN cache for ${item.title || "video"}…`);
  setLegacyProgress(0, false);
  try {
    const { jobId } = await api.post(`/api/legacy-library/${encodeURIComponent(item.id)}/prepare-cdn`, {});
    await pollLegacyDownload(jobId);
    await loadLegacyLibrary();
    const refreshed = state.legacyItems.find((entry) => entry.id === item.id);
    if (legacy.playing?.id === item.id && refreshed) legacy.playing = refreshed;
    renderLegacyLibrary();
    legacyStatus("CDN/WebCodecs cache ready");
    toast("CDN cache ready");
  } catch (error) {
    legacyStatus(error.message, true);
    toast(error.message, true);
  }
}

async function streamLegacyPlaylistVideo(video, autoplayQueue = null) {
  const selection = beginNewPlaybackQuality({ automatic: autoplayQueue !== null });
  void watchProgress.stop();
  const url = video.url;
  if (!video.duration) {
    try {
      const info = await api.get(`/api/youtube/info?url=${encodeURIComponent(url)}`);
      video.duration = info.duration;
      video.isLive = info.isLive;
      if (!video.title && info.title) video.title = info.title;
    } catch (e) {
      console.warn("youtube info failed for streamed playlist video:", e.message);
    }
  }
  if (selection !== mediaSelectionEpoch) return;
  state.playingItemId = null;
  state.legacyPlayingId = null;
  state.recommendedPlayingId = null;
  state.youtubeSearchPlayingId = null;
  state.youtubeHistoryPlayingId = null;
  renderItems();
  renderLegacyLibrary();
  renderRecommendations();
  renderYoutubeSearch();
  renderYoutubeHistory();
  if (isMobileMode()) setPlayerDropdownOpen(true);
  showAttemptedUrl(url);
  replayFn = (startAt = 0) => {
    const q = streamQuery(startAt);
    const u = encodeURIComponent(url);
    playStream({
      tsUrl: `/stream/ts/youtube?url=${u}&${q}`,
      mjpegUrl: `/stream/youtube?url=${u}&${q}`,
      audioUrl: `/stream/audio/youtube?url=${u}&${audioQuery(startAt)}`,
    }, video.title || "YouTube", {
      seekable: !video.isLive,
      isLive: Boolean(video.isLive),
      bufferedMjpeg: !video.isLive,
      duration: video.duration,
      youtubeUrl: video.url,
      watchHistoryKey: watchHistoryKey(video),
      startAt,
      autoplayContext: !video.isLive ? {
        kind: "library-playlist",
        itemId: video.id,
        queue: autoplayQueue || state.legacyPlaylistVideos.filter((item) => !item.isLive),
      } : null,
    });
  };
  const resumePlan = await watchResumePlan(video);
  replayFn(resumePlan.position).catch((e) => toast(e.message, true));
  void recordWatchHistory(video, "library-playlist", { restartProgress: resumePlan.restartProgress });
}

function legacyStreamUrl(startAt = 0) {
  const item = legacy.playing;
  const resolution = legacy.resolution || item?.resolutions?.[0];
  const params = new URLSearchParams({
    height: resolution,
    fps: $("#ctlFps").value,
    quality: $("#ctlQuality").value,
    timestamp: Math.max(0, Math.floor((startAt || 0) * 1000) / 1000),
    _: Date.now(),
  });
  return `/stream/legacy/${encodeURIComponent(item.id)}/${resolution}?${params}`;
}

function playLegacyItem(item, resolution = null, startAt = 0, autoplayQueue = null, options = {}) {
  if (!options.skipHistory) beginNewPlaybackQuality({ automatic: autoplayQueue !== null });
  if (!options.skipHistory) void watchProgress.stop();
  cleanupMedia(Boolean(options.skipHistory && watchProgress.session?.key === watchHistoryKey(item)));
  stopStreamSeekTimer(true);
  state.playingItemId = null;
  state.legacyPlayingId = item.id;
  state.recommendedPlayingId = null;
  state.youtubeSearchPlayingId = null;
  state.youtubeHistoryPlayingId = null;
  legacy.playing = item;
  legacy.resolution = resolution || item.resolutions?.[0];
  $("#ctlHeight").value = String(legacy.resolution);
  renderItems();
  renderLegacyLibrary();
  renderRecommendations();
  renderYoutubeSearch();
  renderYoutubeHistory();
  setDownloadsDrawerOpen(false);
  if (isMobileMode()) setPlayerDropdownOpen(true);

  if (!options.skipHistory) {
    replayFn = (resumeAt = getStreamCurrentTime() || startAt || 0) =>
      playLegacyItem(item, legacy.resolution, resumeAt, autoplayQueue, { skipHistory: true });
  }

  const autoplayContext = {
    kind: "library",
    itemId: item.id,
    queue: autoplayQueue || state.legacyItems,
  };
  const cacheReady = item.webcodecsCache?.status === "ready";
  const cachedResolutions = Array.isArray(item.webcodecsCache?.resolutions)
    ? item.webcodecsCache.resolutions.map(Number).filter(Number.isFinite).sort((a, b) => b - a)
    : [];
  const preparedResolution = cachedResolutions.find((height) => height <= Number(legacy.resolution))
    || cachedResolutions[cachedResolutions.length - 1]
    || legacy.resolution;

  if (youtubePlaybackMethod === "webcodecs" && cacheReady) {
    const sourceUrl = item.originalUrl || (item.originalYoutubeId
      ? `https://www.youtube.com/watch?v=${encodeURIComponent(item.originalYoutubeId)}`
      : `processed://${item.id}`);
    void playCyberdashStream(sourceUrl, item.title || "Processed video", {
      preparedId: item.id,
      preparedResolution,
      seekable: true,
      duration: item.duration,
      watchHistoryKey: watchHistoryKey(item),
      startAt,
      keepLegacyState: true,
      autoplayContext,
    });
  } else {
    if (youtubePlaybackMethod === "webcodecs" && !cacheReady && !options.skipHistory) {
      toast("CDN cache is not ready yet · using MJPEG");
    }
    playBufferedMjpegStream({
      mjpegUrl: legacyStreamUrl(startAt),
      audioUrl: `/stream/legacy-audio/${encodeURIComponent(item.id)}?_=${Date.now()}`,
    }, item.title || "Processed video", {
      experimentalJxl: youtubePlaybackMethod === "jxl",
      seekable: true,
      bufferedMjpeg: true,
      duration: item.duration,
      watchHistoryKey: watchHistoryKey(item),
      startAt,
      keepLegacyState: true,
      audioElementStartAt: startAt,
      autoplayContext,
    });
  }

  if (!options.skipHistory && (item.originalUrl || item.originalYoutubeId)) {
    void recordWatchHistory(item, "library", { restartProgress: startAt === 0 });
  }
}

window.__closeModal = closeModal;

// ---- Recommended YouTube tab (OAuth-backed, isolated from other modes) ----
function publishedLabel(value) {
  const ts = Date.parse(value || "");
  if (!ts) return "";
  const diff = Math.max(0, Date.now() - ts);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < hour) return `${Math.max(1, Math.round(diff / minute))}m ago`;
  if (diff < day) return `${Math.round(diff / hour)}h ago`;
  if (diff < 30 * day) return `${Math.round(diff / day)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function compactNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return "";
  return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

function youtubeSearchMeta(item) {
  const parts = [item.channelTitle];
  if (item.isLive) parts.push("Live");
  else if (item.isUpcoming) parts.push("Upcoming");
  else if (item.duration) parts.push(fmtDur(item.duration));
  const published = publishedLabel(item.publishedAt);
  if (published) parts.push(published);
  const views = compactNumber(item.viewCount);
  if (views) parts.push(`${views} views`);
  return parts.filter(Boolean).join(" · ");
}

function setYoutubeSearchStatus(text, bad = false) {
  const el = $("#ytSearchStatus");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("bad", bad);
}

function setYoutubeHistoryStatus(text, bad = false) {
  const el = $("#ytHistoryStatus");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("bad", bad);
}

function setBrowseYoutubePanel(panel, { load = true } = {}) {
  state.browseYoutubePanel = panel === "history" ? "history" : "search";
  const showHistory = state.browseYoutubePanel === "history";
  $("#ytSearchPanel").hidden = showHistory;
  $("#ytHistoryPanel").hidden = !showHistory;
  $("#ytSearchTab").classList.toggle("active", !showHistory);
  $("#ytHistoryTab").classList.toggle("active", showHistory);
  $("#ytSearchTab").setAttribute("aria-selected", showHistory ? "false" : "true");
  $("#ytHistoryTab").setAttribute("aria-selected", showHistory ? "true" : "false");
  if (load && showHistory && !state.youtubeHistoryLoaded && !state.youtubeHistoryLoading) void loadYoutubeHistory();
}

function historyPlayedLabel(item) {
  const ts = Number(item.lastPlayedAt) || Date.parse(item.lastPlayedAt || "");
  let label = "";
  if (ts) {
    const diff = Math.max(0, Date.now() - ts);
    const minute = 60 * 1000;
    const hour = 60 * minute;
    const day = 24 * hour;
    if (diff < hour) label = `${Math.max(1, Math.round(diff / minute))}m ago`;
    else if (diff < day) label = `${Math.round(diff / hour)}h ago`;
    else if (diff < 30 * day) label = `${Math.round(diff / day)}d ago`;
    else label = new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  const count = item.playCount > 1 ? `${item.playCount} plays` : "1 play";
  return [label ? `Played ${label}` : "Played", count].filter(Boolean).join(" · ");
}

function youtubeIdFromUrl(url) {
  try {
    const u = new URL(String(url || ""));
    if (u.hostname.includes("youtu.be")) return u.pathname.split("/").filter(Boolean)[0] || "";
    const fromQuery = u.searchParams.get("v");
    if (fromQuery) return fromQuery;
    const parts = u.pathname.split("/").filter(Boolean);
    const marker = parts.findIndex((part) => ["embed", "shorts", "live"].includes(part));
    if (marker >= 0 && parts[marker + 1]) return parts[marker + 1];
  } catch {}
  return "";
}

function historyVideoPayload(item, source = "webapp") {
  const url = item.url || item.originalUrl || "";
  const youtubeId = item.youtubeId || item.originalYoutubeId || youtubeIdFromUrl(url) || (/^[A-Za-z0-9_-]{11}$/.test(String(item.id || "")) ? item.id : "");
  return {
    id: youtubeId,
    youtubeId,
    url: url || (youtubeId ? `https://www.youtube.com/watch?v=${youtubeId}` : ""),
    title: item.title,
    thumbnail: item.thumbnail || item.meta?.thumbnail,
    channelTitle: item.channelTitle || item.uploader,
    duration: item.duration || item.meta?.duration,
    isLive: Boolean(item.isLive || item.isUpcoming),
    source,
  };
}

function watchHistoryKey(item) {
  const payload = historyVideoPayload(item);
  return payload.youtubeId || payload.url;
}

async function watchResumePlan(item, { refresh = false, signal } = {}) {
  if (signal?.aborted) return null;
  if (!item || item.isLive || item.isUpcoming) return { position: 0, restartProgress: false };
  const key = watchHistoryKey(item);
  if (!key) return { position: 0, restartProgress: false };

  const cachedHistory = state.youtubeHistoryLoaded ? state.youtubeHistory : null;
  let history = cachedHistory;
  if (refresh || !history) {
    try {
      history = await api.get(`/api/watch-history?_=${Date.now()}`, { signal });
      if (signal?.aborted) return null;
      if (!Array.isArray(history)) throw new Error("Invalid watch history response");
    } catch (error) {
      if (signal?.aborted) return null;
      console.warn("watch history resume lookup failed:", error.message);
      const cached = state.youtubeHistory.find((entry) => watchHistoryKey(entry) === key);
      return { position: window.WatchProgress.resumePosition(cached), restartProgress: false };
    }
  }

  const saved = (history || []).find((entry) => watchHistoryKey(entry) === key);
  if (!saved) return { position: 0, restartProgress: false };

  const position = window.WatchProgress.resumePosition(saved);
  return {
    position,
    restartProgress: position === 0 && (Boolean(saved.completed) || Number(saved.positionSeconds) > 0),
  };
}

const watchProgress = new window.WatchProgress.Tracker({
  record: (payload) => api.post("/api/watch-history", payload),
  update: async (id, payload, keepalive) => api.parse(await fetchProgress(id, payload, keepalive)),
  capture: () => {
    if (!streamSeek.seekable || streamSeek.isLive || $("#screen").classList.contains("loading")) return null;
    if ($("#pauseBtn")?.disabled && !playbackPaused) return null;
    return {
      positionSeconds: playbackPaused ? pausedResumeAt : getStreamCurrentTime(),
      duration: streamSeek.duration || undefined,
      isLive: false,
    };
  },
  onSaved: (saved) => {
    state.youtubeHistoryReadUpdates?.set(saved.id, saved);
    const index = state.youtubeHistory.findIndex((entry) => entry.id === saved.id);
    if (index >= 0) state.youtubeHistory[index] = saved;
    else state.youtubeHistory.unshift(saved);
    state.youtubeHistory.sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
    state.youtubeHistory = state.youtubeHistory.slice(0, WATCH_HISTORY_LIMIT);
    renderYoutubeHistory();
    updateYoutubeSearchBookmarks();
  },
  onError: (error) => console.warn("watch progress save failed:", error.message),
});

async function fetchProgress(id, payload, keepalive) {
  return fetch(`/api/watch-history/${encodeURIComponent(id)}/progress`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    keepalive,
  });
}

async function recordWatchHistory(item, source = "webapp", { restartProgress = source !== "history" } = {}) {
  const payload = historyVideoPayload(item, source);
  payload.restartProgress = restartProgress;
  if (!payload.url && !payload.youtubeId) return;
  try {
    await watchProgress.begin(payload);
  } catch (e) {
    console.warn("watch history record failed:", e.message);
  }
}

function renderYoutubeSearch() {
  const list = $("#ytSearchResults");
  if (!list) return;
  if (state.youtubeSearchLoading) {
    list.innerHTML = `<div class="yt-search-empty">Searching...</div>`;
    setYoutubeSearchStatus("Searching");
    return;
  }
  if (!state.youtubeSearchQuery) {
    list.innerHTML = `<div class="yt-search-empty">Enter a search term.</div>`;
    setYoutubeSearchStatus("");
    return;
  }
  if (state.youtubeSearchError) {
    list.innerHTML = `<div class="yt-search-empty">${esc(state.youtubeSearchError)}</div>`;
    setYoutubeSearchStatus(state.youtubeSearchError, true);
    return;
  }
  if (!state.youtubeSearchResults.length) {
    list.innerHTML = `<div class="yt-search-empty">No videos found.</div>`;
    setYoutubeSearchStatus("0 results");
    return;
  }
  setYoutubeSearchStatus(`${state.youtubeSearchResults.length} results`);
  list.innerHTML = state.youtubeSearchResults.map((item) => {
    const download = state.youtubeSearchDownloads[item.id] || null;
    const downloadLabel = download?.status === "done"
      ? "Downloaded"
      : download?.status === "error"
        ? "Retry"
        : download?.status === "running"
          ? `${Math.round(download.pct || 0)}%`
          : "Download";
    const thumb = item.thumbnail
      ? `<div class="yt-search-thumb"><img src="${esc(item.thumbnail)}" alt="" loading="lazy" /></div>`
      : `<div class="yt-search-thumb placeholder">▶</div>`;
    return `<div class="yt-search-row${item.id === state.youtubeSearchPlayingId ? " active" : ""}" data-video-id="${esc(item.id)}">
      ${thumb}
      <div class="yt-search-info">
        <div class="yt-search-title">${esc(item.title)}</div>
        <div class="yt-search-meta">${esc(youtubeSearchMeta(item))}</div>
      </div>
      <div class="yt-search-actions">
        <button class="btn small secondary" data-act="stream-search" type="button">Stream</button>
        <button class="btn small ghost" data-act="restart-search" type="button" hidden>Start over</button>
        <button class="btn small ghost" data-act="download-search" type="button" ${download?.status === "running" || download?.status === "done" ? "disabled" : ""}>${esc(downloadLabel)}</button>
      </div>
    </div>`;
  }).join("");
  updateYoutubeSearchBookmarks();
}

function updateYoutubeSearchBookmarks() {
  const bookmarks = new Map(state.youtubeHistory.map((entry) => [watchHistoryKey(entry), entry]));
  const results = new Map(state.youtubeSearchResults.map((item) => [item.id, item]));
  for (const row of $("#ytSearchResults").querySelectorAll(".yt-search-row")) {
    const item = results.get(row.dataset.videoId);
    if (!item) continue;
    const resumeAt = item.isLive || item.isUpcoming ? 0 :
      window.WatchProgress.resumePosition(bookmarks.get(watchHistoryKey(item)));
    const play = row.querySelector('[data-act="stream-search"]');
    const restart = row.querySelector('[data-act="restart-search"]');
    play.textContent = resumeAt > 0 ? `Resume ${clock(resumeAt)}` : "Stream";
    if (!resumeAt && document.activeElement === restart) play.focus({ preventScroll: true });
    restart.hidden = !resumeAt;
  }
}

function renderYoutubeHistory() {
  const list = $("#ytHistoryResults");
  if (!list) return;
  if (state.youtubeHistoryLoading) {
    list.innerHTML = `<div class="yt-search-empty">Loading history...</div>`;
    setYoutubeHistoryStatus("Loading");
    return;
  }
  if (state.youtubeHistoryError) {
    list.innerHTML = `<div class="yt-search-empty">${esc(state.youtubeHistoryError)}</div>`;
    setYoutubeHistoryStatus(state.youtubeHistoryError, true);
    return;
  }
  if (!state.youtubeHistory.length) {
    list.innerHTML = `<div class="yt-search-empty">No app history yet.</div>`;
    setYoutubeHistoryStatus("0 videos");
    return;
  }
  setYoutubeHistoryStatus(`${state.youtubeHistory.length} video${state.youtubeHistory.length === 1 ? "" : "s"}`);
  list.innerHTML = state.youtubeHistory.map((item) => {
    const download = state.youtubeSearchDownloads[item.id] || null;
    const downloadLabel = download?.status === "done"
      ? "Downloaded"
      : download?.status === "error"
        ? "Retry"
        : download?.status === "running"
          ? `${Math.round(download.pct || 0)}%`
          : "Download";
    const thumb = item.thumbnail
      ? `<div class="yt-search-thumb"><img src="${esc(item.thumbnail)}" alt="" loading="lazy" /></div>`
      : `<div class="yt-search-thumb placeholder">▶</div>`;
    const resumeAt = window.WatchProgress.resumePosition(item);
    const meta = [item.channelTitle, item.duration ? fmtDur(item.duration) : "", item.completed ? "Watched" : resumeAt > 0 ? `Resume at ${clock(resumeAt)}` : "", historyPlayedLabel(item)].filter(Boolean).join(" · ");
    return `<div class="yt-search-row${item.id === state.youtubeHistoryPlayingId ? " active" : ""}" data-video-id="${esc(item.id)}">
      ${thumb}
      <div class="yt-search-info">
        <div class="yt-search-title">${esc(item.title)}</div>
        <div class="yt-search-meta">${esc(meta)}</div>
      </div>
      <div class="yt-search-actions">
        <button class="btn small secondary" data-act="stream-history" type="button">${resumeAt > 0 ? "Resume" : "Stream"}</button>
        ${resumeAt > 0 ? '<button class="btn small ghost" data-act="restart-history" type="button">Start over</button>' : ""}
        <button class="btn small ghost" data-act="download-history" type="button" ${download?.status === "running" || download?.status === "done" ? "disabled" : ""}>${esc(downloadLabel)}</button>
        <button class="btn small ghost" data-act="remove-history" type="button">Remove</button>
      </div>
    </div>`;
  }).join("");
}

async function loadYoutubeHistory({ background = false, quiet = false } = {}) {
  if (background && state.youtubeHistoryLoading) return;
  // Only the most recently requested refresh may update history state.
  const requestId = (state.youtubeHistoryRequestId || 0) + 1;
  state.youtubeHistoryRequestId = requestId;
  const updates = new Map();
  state.youtubeHistoryReadUpdates = updates;
  if (!background) {
    state.youtubeHistoryLoading = true;
    state.youtubeHistoryError = "";
    renderYoutubeHistory();
  }
  try {
    const history = await api.get(`/api/watch-history?_=${Date.now()}`);
    if (requestId !== state.youtubeHistoryRequestId) return;
    if (!Array.isArray(history)) throw new Error("Invalid watch history response");
    // Keep writes acknowledged while this read was in flight.
    state.youtubeHistory = updates.size ? [...updates.values(), ...history.filter((entry) => !updates.has(entry.id))]
      .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt).slice(0, WATCH_HISTORY_LIMIT) : history;
    state.youtubeHistoryLoaded = true;
    state.youtubeHistoryError = "";
    updateYoutubeSearchBookmarks();
    return state.youtubeHistory;
  } catch (e) {
    if (background || requestId !== state.youtubeHistoryRequestId) return;
    state.youtubeHistory = [];
    // A failed refresh must not keep the old loaded flag: reopening History
    // should retry the request instead of being stuck on an empty list.
    state.youtubeHistoryLoaded = false;
    state.youtubeHistoryError = e.message;
    updateYoutubeSearchBookmarks();
    if (!quiet) toast(e.message, true);
    return null;
  } finally {
    if (state.youtubeHistoryReadUpdates === updates) state.youtubeHistoryReadUpdates = null;
    if (requestId === state.youtubeHistoryRequestId) {
      state.youtubeHistoryLoading = false;
      renderYoutubeHistory();
    }
  }
}

async function performYoutubeSearch() {
  const input = $("#ytSearchInput");
  const query = input.value.trim();
  if (!query) {
    input.focus();
    return toast("Enter a YouTube search", true);
  }
  const btn = $("#ytSearchBtn");
  const requestId = (state.youtubeSearchRequestId || 0) + 1;
  state.youtubeSearchRequestId = requestId;
  state.youtubeSearchQuery = query;
  state.youtubeSearchLoading = true;
  state.youtubeSearchPlayingId = null;
  state.youtubeSearchError = "";
  renderYoutubeSearch();
  btn.disabled = true;
  btn.textContent = "...";
  try {
    const data = await api.get(`/api/youtube/search?q=${encodeURIComponent(query)}&limit=20`);
    if (state.youtubeSearchRequestId !== requestId) return;
    state.youtubeSearchResults = data.items || [];
    if (state.youtubeSearchResults.length) void loadYoutubeHistory({ background: true });
  } catch (e) {
    if (state.youtubeSearchRequestId !== requestId) return;
    state.youtubeSearchResults = [];
    state.youtubeSearchError = e.message;
    toast(e.message, true);
  } finally {
    if (state.youtubeSearchRequestId === requestId) {
      state.youtubeSearchLoading = false;
      btn.disabled = false;
      btn.textContent = "Search";
      renderYoutubeSearch();
    }
  }
}

async function streamYoutubeSearchResult(item, autoplayQueue = null, options = {}) {
  if (!item) return;
  const { signal, expectedPlaybackRevision, intentOwner = null, previewCommit = false, restart = false } = options;
  if (signal?.aborted || (expectedPlaybackRevision !== undefined && expectedPlaybackRevision !== mediaSelectionEpoch)) return false;
  const selection = previewCommit
    ? beginPlaybackIntent({ owner: intentOwner })
    : beginNewPlaybackQuality({ automatic: autoplayQueue !== null, owner: intentOwner });
  if (!previewCommit) void watchProgress.stop();
  const resumePlan = restart
    ? { position: 0, restartProgress: true }
    : await watchResumePlan(item, { refresh: autoplayQueue === null, signal });
  if (!resumePlan || signal?.aborted || selection !== mediaSelectionEpoch) return false;
  if (previewCommit) {
    beginNewPlaybackQuality({ selection });
    void watchProgress.stop();
  }
  const startupTrace = beginPlaybackStartupTrace("youtube-search", item);
  refreshYoutubeMetadataInBackground(item, startupTrace, {
    active: () => state.youtubeSearchPlayingId === item.id,
  });
  state.playingItemId = null;
  state.legacyPlayingId = null;
  state.recommendedPlayingId = null;
  state.youtubeSearchPlayingId = item.id;
  state.youtubeHistoryPlayingId = null;
  renderItems();
  renderLegacyLibrary();
  renderRecommendations();
  renderYoutubeSearch();
  renderYoutubeHistory();
  showAttemptedUrl(item.url);
  if (isMobileMode()) setPlayerDropdownOpen(true);
  let initialStartupTrace = startupTrace;
  replayFn = (startAt = 0) => {
    const q = streamQuery(startAt);
    const u = encodeURIComponent(item.url);
    const trace = initialStartupTrace;
    initialStartupTrace = null;
    playStream({
      tsUrl: `/stream/ts/youtube?url=${u}&${q}`,
      mjpegUrl: `/stream/youtube?url=${u}&${q}`,
      audioUrl: `/stream/audio/youtube?url=${u}&${audioQuery(startAt)}`,
    }, item.title || "YouTube", {
      seekable: !item.isLive && !item.isUpcoming,
      isLive: Boolean(item.isLive || item.isUpcoming),
      bufferedMjpeg: !item.isLive && !item.isUpcoming,
      duration: item.duration,
      youtubeUrl: item.url,
      watchHistoryKey: watchHistoryKey(item),
      startAt,
      startupTrace: trace,
      autoplayContext: !item.isLive && !item.isUpcoming ? {
        kind: "youtube-search",
        itemId: item.id,
        queue: autoplayQueue || state.youtubeSearchResults.filter((entry) => !entry.isLive && !entry.isUpcoming),
      } : null,
    });
  };
  replayFn(resumePlan.position);
  void recordWatchHistory(item, "search", { restartProgress: resumePlan.restartProgress });
}

async function streamYoutubeHistoryItem(item, { restart = false, selection, resumeAt } = {}) {
  if (!item || (selection !== undefined && selection !== mediaSelectionEpoch)) return;
  selection = beginNewPlaybackQuality({ selection });
  void watchProgress.stop();
  const resumePlan = restart
    ? { position: 0, restartProgress: true }
    : resumeAt !== undefined ? { position: resumeAt, restartProgress: false }
      : await watchResumePlan(item, { refresh: true });
  if (selection !== mediaSelectionEpoch) return false;
  const startupTrace = beginPlaybackStartupTrace("youtube-history", item);
  refreshYoutubeMetadataInBackground(item, startupTrace, {
    active: () => state.youtubeHistoryPlayingId === item.id,
  });
  state.playingItemId = null;
  state.legacyPlayingId = null;
  state.recommendedPlayingId = null;
  state.youtubeSearchPlayingId = null;
  state.youtubeHistoryPlayingId = item.id;
  renderItems();
  renderLegacyLibrary();
  renderRecommendations();
  renderYoutubeSearch();
  renderYoutubeHistory();
  showAttemptedUrl(item.url);
  if (isMobileMode()) setPlayerDropdownOpen(true);
  let initialStartupTrace = startupTrace;
  replayFn = (startAt = 0) => {
    const q = streamQuery(startAt);
    const u = encodeURIComponent(item.url);
    const trace = initialStartupTrace;
    initialStartupTrace = null;
    playStream({
      tsUrl: `/stream/ts/youtube?url=${u}&${q}`,
      mjpegUrl: `/stream/youtube?url=${u}&${q}`,
      audioUrl: `/stream/audio/youtube?url=${u}&${audioQuery(startAt)}`,
    }, item.title || "YouTube", {
      seekable: !item.isLive,
      isLive: Boolean(item.isLive),
      bufferedMjpeg: !item.isLive,
      duration: item.duration,
      youtubeUrl: item.url,
      watchHistoryKey: watchHistoryKey(item),
      startAt,
      startupTrace: trace,
    });
  };
  replayFn(resumePlan.position);
  void recordWatchHistory(item, "history", { restartProgress: resumePlan.restartProgress });
}

function recommendationMeta(item) {
  const parts = [item.channelTitle];
  if (item.categoryTitle) parts.push(item.categoryTitle);
  if (item.isLive) parts.push("Live");
  else if (item.isUpcoming) parts.push("Upcoming");
  else if (item.duration) parts.push(fmtDur(item.duration));
  const published = publishedLabel(item.publishedAt);
  if (published) parts.push(published);
  return parts.filter(Boolean).join(" · ");
}

function setRecommendationStatus(text, bad = false) {
  const el = $("#ytStatusLine");
  if (!el) return;
  el.textContent = text || "";
  el.classList.toggle("bad", bad);
}

function recommendationMatchesFilter(item) {
  return state.recommendationCategory === "all" || item.categoryId === state.recommendationCategory;
}

function filteredRecommendations() {
  return state.recommendations.filter(recommendationMatchesFilter);
}

function renderRecommendationCategories() {
  const btn = $("#ytCategoryBtn");
  const panel = $("#ytCategoryPanel");
  if (!btn || !panel) return;
  const categories = new Map();
  state.recommendations.forEach((item) => {
    const id = String(item.categoryId || "other");
    const current = categories.get(id) || { title: item.categoryTitle || "Other", count: 0 };
    current.count += 1;
    categories.set(id, current);
  });
  const options = [...categories.entries()].sort((a, b) => a[1].title.localeCompare(b[1].title));
  if (state.recommendationCategory !== "all" && !categories.has(state.recommendationCategory)) {
    state.recommendationCategory = "all";
  }
  const allSelected = state.recommendationCategory === "all";
  panel.innerHTML = `<button class="ch-menu-option ${allSelected ? "active" : ""}" type="button" role="option" data-value="all" aria-selected="${allSelected ? "true" : "false"}">All videos (${state.recommendations.length})</button>${options.map(([id, value]) => {
    const selected = id === state.recommendationCategory;
    return `<button class="ch-menu-option ${selected ? "active" : ""}" type="button" role="option" data-value="${esc(id)}" aria-selected="${selected ? "true" : "false"}">${esc(value.title)} (${value.count})</button>`;
  }).join("")}`;
  const selectedCategory = categories.get(state.recommendationCategory);
  btn.textContent = selectedCategory
    ? `${selectedCategory.title} (${selectedCategory.count})`
    : `All videos (${state.recommendations.length})`;
  btn.disabled = !state.recommendations.length;
  if (btn.disabled) closeRecommendationCategoryMenu();
}

function toggleRecommendationCategoryMenu() {
  const btn = $("#ytCategoryBtn");
  const panel = $("#ytCategoryPanel");
  if (!btn || !panel || btn.disabled) return;
  const nextOpen = panel.hidden;
  panel.hidden = !nextOpen;
  btn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
}

function closeRecommendationCategoryMenu() {
  const btn = $("#ytCategoryBtn");
  const panel = $("#ytCategoryPanel");
  if (!btn || !panel) return;
  panel.hidden = true;
  btn.setAttribute("aria-expanded", "false");
}

function selectRecommendationCategory(category) {
  state.recommendationCategory = category || "all";
  state.recommendationVisibleCount = RECOMMENDATION_PAGE_SIZE;
  closeRecommendationCategoryMenu();
  renderRecommendations();
}

function renderYoutubeAuth() {
  const auth = state.youtubeAuth;
  const pairingOpen = youtubePairingIsVisible();
  if (!auth) {
    $("#ytConnectBtn").hidden = false;
    $("#ytConnectBtn").disabled = true;
    $("#ytDisconnectBtn").hidden = true;
    $("#ytRefreshBtn").disabled = true;
    setYoutubePairingVisible(false);
    setRecommendationStatus("Checking YouTube connection...");
    return;
  }
  const configured = Boolean(auth?.configured);
  const connected = Boolean(auth?.connected);
  const renewalRequired = Boolean(auth?.renewalRequired);
  if (!configured || connected) setYoutubePairingVisible(false);
  $("#ytConnectBtn").hidden = !configured;
  $("#ytConnectBtn").disabled = !configured;
  $("#ytConnectBtn").textContent = connected || renewalRequired ? "Renew" : "Connect";
  $("#ytDisconnectBtn").hidden = !auth?.hasCredentials;
  $("#ytRefreshBtn").disabled = !connected;

  if (!configured) {
    setRecommendationStatus(`Set YOUTUBE_OAUTH_CLIENT_ID and YOUTUBE_OAUTH_CLIENT_SECRET. Redirect: ${auth?.redirectUri || "/api/youtube-auth/callback"}`, true);
  } else if (pairingOpen && !connected) {
    setRecommendationStatus("Open the authorization link on your phone or Mac. Waiting for Google sign-in to finish...");
  } else if (renewalRequired) {
    setRecommendationStatus("YouTube authorization expired or was revoked. Tap Renew.", true);
  } else if (!connected) {
    setRecommendationStatus("YouTube not connected.");
  } else if (state.recommendationsLoadedAt) {
    setRecommendationStatus(`Updated ${new Date(state.recommendationsLoadedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  } else {
    setRecommendationStatus("Connected.");
  }
}

function renderRecommendations() {
  renderYoutubeAuth();
  renderRecommendationCategories();
  const list = $("#ytRecommendationList");
  const more = $("#ytMoreRecommendations");
  if (!list) return;
  if (more) more.hidden = true;
  if (!state.youtubeAuth) {
    list.innerHTML = `<div class="recommendation-empty">Loading...</div>`;
    return;
  }
  if (!state.youtubeAuth?.configured) {
    list.innerHTML = `<div class="recommendation-empty">OAuth credentials are missing on the Mac.</div>`;
    return;
  }
  if (!state.youtubeAuth?.connected) {
    const action = state.youtubeAuth?.renewalRequired ? "Renew YouTube authorization to refresh recommendations." : "Connect YouTube to load this tab.";
    list.innerHTML = `<div class="recommendation-empty">${esc(action)}</div>`;
    return;
  }
  if (!state.recommendations.length) {
    list.innerHTML = `<div class="recommendation-empty">No videos loaded. Tap Refresh.</div>`;
    return;
  }
  const filteredItems = filteredRecommendations();
  if (!filteredItems.length) {
    list.innerHTML = `<div class="recommendation-empty">No videos match these filters.</div>`;
    return;
  }
  const items = filteredItems.slice(0, state.recommendationVisibleCount);
  if (more && items.length < filteredItems.length) {
    const remaining = filteredItems.length - items.length;
    more.hidden = false;
    more.textContent = `Load more (${Math.min(RECOMMENDATION_PAGE_SIZE, remaining)} of ${remaining})`;
  }
  list.innerHTML = items.map((item) => {
    const download = state.recommendationDownloads[item.id] || null;
    const prepared = state.recommendationPrepared[item.id] || null;
    const preparedMark = prepared?.status === "ready"
      ? `<span class="prepared-check" title="Prepared for offline-fast playback" aria-label="Prepared">✓</span>`
      : "";
    const thumb = item.thumbnail
      ? `<div class="recommendation-thumb"><img src="${esc(item.thumbnail)}" alt="" loading="lazy" />${preparedMark}</div>`
      : `<div class="recommendation-thumb placeholder">▶${preparedMark}</div>`;
    const downloadLabel = download?.status === "done"
      ? "Downloaded"
      : download?.status === "error"
        ? "Retry"
        : download?.status === "running"
          ? `${Math.round(download.pct || 0)}%`
          : "Download";
    return `<div class="recommendation-row${item.id === state.recommendedPlayingId ? " active" : ""}" data-video-id="${esc(item.id)}">
      ${thumb}
      <div class="recommendation-info">
        <div class="recommendation-title">${esc(item.title)}</div>
        <div class="recommendation-meta">${esc(recommendationMeta(item))}</div>
        <div class="recommendation-actions">
          <button class="btn small secondary" data-act="stream-rec" type="button">Stream</button>
          <button class="btn small ghost" data-act="download-rec" type="button" ${download?.status === "running" || download?.status === "done" ? "disabled" : ""}>${esc(downloadLabel)}</button>
        </div>
      </div>
    </div>`;
  }).join("");
}

async function loadYoutubeAuthStatus() {
  state.youtubeAuth = await api.get("/api/youtube-auth/status");
  renderRecommendations();
  return state.youtubeAuth;
}

async function loadRecommendations() {
  const btn = $("#ytRefreshBtn");
  btn.disabled = true;
  btn.textContent = "Refreshing...";
  setRecommendationStatus("Refreshing...");
  try {
    const data = await api.get(`/api/youtube/recommendations?_=${Date.now()}`);
    state.recommendations = data.items || [];
    state.recommendationsLoadedAt = data.generatedAt || Date.now();
    state.recommendationVisibleCount = RECOMMENDATION_PAGE_SIZE;
    if (state.recommendations.length && !state.recommendations.some(recommendationMatchesFilter)) {
      state.recommendationCategory = "all";
    }
    renderRecommendations();
    void refreshPreparedRecommendationStatuses();
  } catch (e) {
    setRecommendationStatus(e.message, true);
    if (/not connected|authorization|expired|revoked|token/i.test(e.message)) await loadYoutubeAuthStatus().catch(() => {});
    toast(e.message, true);
  } finally {
    btn.disabled = !state.youtubeAuth?.connected;
    btn.textContent = "Refresh";
  }
}

async function openRecommendations() {
  setMode("recommended");
  renderRecommendations();
  try {
    const auth = await loadYoutubeAuthStatus();
    if (auth.connected && !state.recommendations.length) await loadRecommendations();
  } catch (e) {
    setRecommendationStatus(e.message, true);
  }
}

function youtubeAuthStartUrl() {
  return new URL("/api/youtube-auth/start", location.href).href;
}

function youtubePairingElements() {
  return [
    { panel: $("#ytPairingPanel"), input: $("#ytPairingUrl") },
  ].filter((item) => item.panel && item.input);
}

function youtubePairingIsVisible() {
  return youtubePairingElements().some((item) => !item.panel.hidden);
}

function stopYoutubePairingPoll() {
  clearInterval(youtubeAuthPairingTimer);
  youtubeAuthPairingTimer = null;
}

function setYoutubePairingVisible(visible) {
  const url = youtubeAuthStartUrl();
  for (const { panel, input } of youtubePairingElements()) {
    panel.hidden = !visible;
    if (visible) input.value = url;
  }
  if (visible) {
    requestAnimationFrame(() => {
      const visibleInput = youtubePairingElements().find((item) => !item.panel.hidden)?.input;
      try { visibleInput?.select(); } catch {}
    });
  }
}

function startYoutubePairingPoll() {
  stopYoutubePairingPoll();
  let tries = 0;
  youtubeAuthPairingTimer = setInterval(async () => {
    tries += 1;
    try {
      const auth = await loadYoutubeAuthStatus();
      if (auth.connected) {
        stopYoutubePairingPoll();
        setYoutubePairingVisible(false);
        toast("YouTube connected");
        await loadRecommendations();
      }
    } catch {}
    if (tries > 150) {
      stopYoutubePairingPoll();
      renderYoutubeAuth();
    }
  }, 2000);
}

function connectYoutube() {
  if (!state.youtubeAuth?.configured) {
    renderYoutubeAuth();
    return;
  }
  $("#ytConnectBtn").disabled = false;
  setYoutubePairingVisible(true);
  setRecommendationStatus("Open the authorization link on your phone or Mac. Waiting for Google sign-in to finish...");
  startYoutubePairingPoll();
}

async function disconnectYoutube() {
  if (!confirm("Disconnect YouTube from this Mac?")) return;
  try {
    stopYoutubePairingPoll();
    setYoutubePairingVisible(false);
    await api.post("/api/youtube-auth/logout");
    state.youtubeAuth = null;
    state.recommendations = [];
    state.recommendationsLoadedAt = null;
    await loadYoutubeAuthStatus();
    toast("YouTube disconnected");
  } catch (e) {
    toast(e.message, true);
  }
}

async function streamRecommendation(item, autoplayQueue = null) {
  if (!item) return;
  const selection = beginNewPlaybackQuality({ automatic: autoplayQueue !== null });
  void watchProgress.stop();
  const resumePlan = await watchResumePlan(item);
  if (selection !== mediaSelectionEpoch) return;
  const startupTrace = beginPlaybackStartupTrace("recommendation", item);
  state.playingItemId = null;
  state.legacyPlayingId = null;
  state.recommendedPlayingId = item.id;
  state.youtubeSearchPlayingId = null;
  state.youtubeHistoryPlayingId = null;
  renderItems();
  renderLegacyLibrary();
  renderRecommendations();
  renderYoutubeSearch();
  renderYoutubeHistory();
  showAttemptedUrl(item.url);
  if (isMobileMode()) setPlayerDropdownOpen(true);

  // Lock this viewing session to the source that was available when playback began.
  // Background preparation may finish later, but seek/restream/quality changes must not
  // silently switch an active YouTube session over to the prepared local file.
  const preparedForSession = state.recommendationPrepared[item.id]?.status === "ready";
  const sessionSource = preparedForSession ? "prepared" : "youtube";
  reportPlaybackEvent("recommendation_source_locked", {
    label: item.title || "YouTube",
    youtubeId: item.id || null,
    reason: sessionSource,
  });

  let initialStartupTrace = startupTrace;
  replayFn = (startAt = 0) => {
    const q = streamQuery(startAt);
    const prepared = preparedForSession;
    const trace = initialStartupTrace;
    initialStartupTrace = null;
    const u = encodeURIComponent(item.url);
    playStream({
      tsUrl: prepared ? `/stream/ts/prepared/${encodeURIComponent(item.id)}?${q}` : `/stream/ts/youtube?url=${u}&${q}`,
      mjpegUrl: prepared ? `/stream/prepared/${encodeURIComponent(item.id)}?${q}` : `/stream/youtube?url=${u}&${q}`,
      audioUrl: prepared ? `/stream/audio/prepared/${encodeURIComponent(item.id)}?${audioQuery(startAt)}` : `/stream/audio/youtube?url=${u}&${audioQuery(startAt)}`,
    }, item.title || "YouTube", {
      seekable: !item.isLive && !item.isUpcoming,
      isLive: Boolean(item.isLive || item.isUpcoming),
      bufferedMjpeg: !item.isLive && !item.isUpcoming,
      duration: item.duration,
      youtubeUrl: item.url,
      watchHistoryKey: watchHistoryKey(item),
      startAt,
      startupTrace: trace,
      autoplayContext: !item.isLive && !item.isUpcoming ? {
        kind: "recommendations",
        itemId: item.id,
        queue: autoplayQueue || filteredRecommendations()
          .slice(0, state.recommendationVisibleCount)
          .filter((entry) => !entry.isLive && !entry.isUpcoming),
      } : null,
    });
  };
  replayFn(resumePlan.position);
  void recordWatchHistory(item, "recommended", { restartProgress: resumePlan.restartProgress });
  if (!item.isLive && !item.isUpcoming) void prepareRecommendationInBackground(item);
}

async function refreshPreparedRecommendationStatuses() {
  const ids = state.recommendations
    .filter((item) => !item.isLive && !item.isUpcoming)
    .map((item) => item.id)
    .filter(Boolean);
  if (!ids.length) return;
  try {
    const data = await api.post("/api/prepared/status", { ids });
    state.recommendationPrepared = data.items || {};
    renderRecommendations();
  } catch (e) {
    console.warn("prepared status failed:", e.message);
  }
}

async function pollPreparedRecommendation(id) {
  try {
    const data = await api.post("/api/prepared/status", { ids: [id] });
    const status = data.items?.[id] || null;
    if (status) state.recommendationPrepared[id] = status;
    else delete state.recommendationPrepared[id];
    renderRecommendations();
    if (status?.status === "preparing") setTimeout(() => pollPreparedRecommendation(id), 3000);
  } catch (e) {
    console.warn("prepared polling failed:", e.message);
  }
}

async function prepareRecommendationInBackground(item) {
  const current = state.recommendationPrepared[item.id];
  if (!item?.id || !item.url || current?.status === "ready" || current?.status === "preparing") return;
  state.recommendationPrepared[item.id] = { status: "preparing", pct: 0 };
  renderRecommendations();
  try {
    const status = await api.post("/api/prepared", {
      id: item.id,
      url: item.url,
      title: item.title,
      duration: item.duration,
      thumbnail: item.thumbnail,
    });
    state.recommendationPrepared[item.id] = status;
    renderRecommendations();
    if (status.status === "preparing") setTimeout(() => pollPreparedRecommendation(item.id), 3000);
  } catch (e) {
    state.recommendationPrepared[item.id] = { status: "error" };
    renderRecommendations();
    console.warn("background preparation failed:", e.message);
  }
}

async function getOrCreateRecommendedDownloadsPlaylist() {
  await loadPlaylists().catch(() => {});
  let playlist = state.playlists.find((p) => p.meta?.kind === "youtube-recommended-downloads");
  if (!playlist) playlist = state.playlists.find((p) => p.name.toLowerCase() === "recommended downloads");
  if (playlist && playlist.meta?.kind !== "youtube-recommended-downloads") {
    playlist = await api.patch(`/api/playlists/${playlist.id}`, { meta: { kind: "youtube-recommended-downloads" } });
  }
  if (!playlist) {
    playlist = await api.post("/api/playlists", {
      name: "Recommended Downloads",
      meta: { kind: "youtube-recommended-downloads" },
    });
  }
  return playlist;
}

async function getOrCreateYoutubeSearchDownloadsPlaylist() {
  await loadPlaylists().catch(() => {});
  let playlist = state.playlists.find((p) => p.meta?.kind === "youtube-search-downloads");
  if (!playlist) playlist = state.playlists.find((p) => p.name.toLowerCase() === "youtube search downloads");
  if (playlist && playlist.meta?.kind !== "youtube-search-downloads") {
    playlist = await api.patch(`/api/playlists/${playlist.id}`, { meta: { kind: "youtube-search-downloads" } });
  }
  if (!playlist) {
    playlist = await api.post("/api/playlists", {
      name: "YouTube Search Downloads",
      meta: { kind: "youtube-search-downloads" },
    });
  }
  return playlist;
}

async function downloadRecommendation(item) {
  if (!item || state.recommendationDownloads[item.id]?.status === "running") return;
  state.recommendationDownloads[item.id] = { status: "running", pct: 0 };
  renderRecommendations();
  try {
    const playlist = await getOrCreateRecommendedDownloadsPlaylist();
    const { jobId } = await api.post("/api/download", { url: item.url, playlistId: playlist.id });
    await new Promise((resolve, reject) => {
      const tick = async () => {
        try {
          const job = await api.get(`/api/download/${jobId}`);
          state.recommendationDownloads[item.id] = { status: job.status, pct: job.pct || 0 };
          renderRecommendations();
          if (job.status === "done") return resolve(job);
          if (job.status === "error") return reject(new Error(job.error || "download failed"));
          setTimeout(tick, 1000);
        } catch (e) {
          reject(e);
        }
      };
      tick();
    });
    state.recommendationDownloads[item.id] = { status: "done", pct: 100 };
    await loadPlaylists().catch(() => {});
    renderRecommendations();
    toast("Download complete");
  } catch (e) {
    state.recommendationDownloads[item.id] = { status: "error", pct: 0 };
    renderRecommendations();
    toast(e.message, true);
  }
}

async function downloadYoutubeSearchResult(item) {
  if (!item || state.youtubeSearchDownloads[item.id]?.status === "running") return;
  state.youtubeSearchDownloads[item.id] = { status: "running", pct: 0 };
  renderYoutubeSearch();
  renderYoutubeHistory();
  try {
    const playlist = await getOrCreateYoutubeSearchDownloadsPlaylist();
    const { jobId } = await api.post("/api/download", { url: item.url, playlistId: playlist.id });
    await new Promise((resolve, reject) => {
      const tick = async () => {
        try {
          const job = await api.get(`/api/download/${jobId}`);
          state.youtubeSearchDownloads[item.id] = { status: job.status, pct: job.pct || 0 };
          renderYoutubeSearch();
          renderYoutubeHistory();
          if (job.status === "done") return resolve(job);
          if (job.status === "error") return reject(new Error(job.error || "download failed"));
          setTimeout(tick, 1000);
        } catch (e) {
          reject(e);
        }
      };
      tick();
    });
    state.youtubeSearchDownloads[item.id] = { status: "done", pct: 100 };
    await loadPlaylists().catch(() => {});
    renderYoutubeSearch();
    renderYoutubeHistory();
    toast("Download complete");
  } catch (e) {
    state.youtubeSearchDownloads[item.id] = { status: "error", pct: 0 };
    renderYoutubeSearch();
    renderYoutubeHistory();
    toast(e.message, true);
  }
}

async function removeYoutubeHistoryItem(item) {
  if (!item) return;
  try {
    await watchProgress.runHistoryMutation(
      () => api.del(`/api/watch-history/${encodeURIComponent(item.id)}`),
      { deletedEntry: item },
    );
    // A refresh started before deletion may contain the removed item.
    state.youtubeHistoryRequestId = (state.youtubeHistoryRequestId || 0) + 1;
    state.youtubeHistoryLoading = false;
    state.youtubeHistory = state.youtubeHistory.filter((entry) => entry.id !== item.id);
    if (state.youtubeHistoryPlayingId === item.id) state.youtubeHistoryPlayingId = null;
    renderYoutubeHistory();
    updateYoutubeSearchBookmarks();
    toast("Removed from history");
  } catch (e) {
    toast(e.message, true);
  }
}

async function clearYoutubeHistory() {
  if (!state.youtubeHistory.length) return;
  if (!confirm("Clear app playback history?")) return;
  try {
    await watchProgress.runHistoryMutation(() => api.del("/api/watch-history"), { clearAll: true });
    // Ignore responses from refreshes started before clearing history.
    state.youtubeHistoryRequestId = (state.youtubeHistoryRequestId || 0) + 1;
    state.youtubeHistoryLoading = false;
    state.youtubeHistory = [];
    state.youtubeHistoryPlayingId = null;
    renderYoutubeHistory();
    updateYoutubeSearchBookmarks();
    toast("History cleared");
  } catch (e) {
    toast(e.message, true);
  }
}

// ---- Channels browser (built-in IPTV catalog) ----
const CHANNEL_SOURCE_KEY = "ytStreamerChannelSource";

function initialChannelSource() {
  const saved = localStorage.getItem(CHANNEL_SOURCE_KEY);
  if (/^[a-z]{2}$/i.test(saved || "")) return `country:${saved.toLowerCase()}`;
  if (saved && saved !== "all") return saved;
  return "country:us";
}

const ch = {
  sourcesLoaded: false,
  sources: [],
  groups: [],
  src: initialChannelSource(),
  q: "",
  group: "",
  offset: 0,
  limit: 200,
  total: 0,
  loading: false,
  pendingReset: false,
};

function revealChannels() {
  const view = $("#channelsView");
  setMode("browse");
  if (watchAccordion) setWatchSection("browse");
  setBrowseYoutubePanel(state.browseYoutubePanel);
  view.scrollTop = 0;
}
function openChannels() { revealChannels(); if (!ch.sourcesLoaded) loadChannelSources(true); else loadChannels(true); }
function closeChannels() { closeChannelMenus(); if (state.mode === "browse") setMode("watch"); }

async function openLegacyLibrary() {
  setMode("library");
  try {
    await loadPlaylists();
    await loadLegacyLibrary();
    await loadLegacyPlaylists();
  }
  catch (e) { toast(e.message, true); }
}

async function openDesktop() {
  if (!DESKTOP_FEATURE_VISIBLE) {
    setMode("watch");
    toast("Desktop is hidden");
    return;
  }
  setMode("desktop");
  await loadDesktopSources().catch((e) => renderDesktopStatus({ error: e.message }));
  await loadDesktopInputStatus().catch((e) => {
    desktopInputStatus = {
      enabled: true,
      supported: false,
      available: false,
      trusted: false,
      error: e.message || "Desktop input status failed.",
    };
    renderDesktopInputUi();
  });
}

async function loadDesktopSources() {
  renderDesktopStatus({ loading: true });
  const sources = await api.get("/api/desktop/sources");
  state.desktopSources = sources;
  renderDesktopStatus(sources);
  renderDesktopAudioOptions(sources);
  renderBrowserAudioOptions(sources);
}

async function loadBrowserAudioSources() {
  const sources = await api.get("/api/browser/audio-sources");
  state.desktopSources = sources;
  renderBrowserAudioOptions(sources);
  return sources;
}

async function ensureBrowserAudioSourcesReady() {
  if (state.desktopSources?.audio?.length) {
    renderBrowserAudioOptions(state.desktopSources);
    return state.desktopSources;
  }
  try {
    return await loadBrowserAudioSources();
  } catch (e) {
    renderBrowserAudioOptions({ audio: [] });
    console.warn("browser audio probe failed:", e.message);
    return null;
  }
}

async function stopDesktopHlsSession() {
  const id = desktopHlsSessionId;
  desktopHlsSessionId = null;
  if (!id) return;
  await api.post(`/api/desktop/hls/${encodeURIComponent(id)}/stop`).catch(() => {});
}

async function stopDesktopAudioHlsSession() {
  const id = desktopAudioHlsSessionId;
  const stopBase = desktopAudioHlsStopBase;
  desktopAudioHlsSessionId = null;
  desktopAudioHlsStopBase = "/api/desktop/audio-hls";
  if (!id) return;
  await api.post(`${stopBase}/${encodeURIComponent(id)}/stop`).catch(() => {});
}

function stopDesktopAudioHlsSessionOnUnload() {
  const id = desktopAudioHlsSessionId;
  const stopBase = desktopAudioHlsStopBase;
  desktopAudioHlsSessionId = null;
  desktopAudioHlsStopBase = "/api/desktop/audio-hls";
  if (!id) return;
  const url = `${stopBase}/${encodeURIComponent(id)}/stop`;
  try {
    if (navigator.sendBeacon) {
      navigator.sendBeacon(url, new Blob([], { type: "text/plain" }));
      return;
    }
  } catch {}
  fetch(url, { method: "POST", keepalive: true }).catch(() => {});
}

function stopDesktopHlsSessionOnUnload() {
  const id = desktopHlsSessionId;
  desktopHlsSessionId = null;
  if (!id) return;
  const url = `/api/desktop/hls/${encodeURIComponent(id)}/stop`;
  try {
    if (navigator.sendBeacon) {
      navigator.sendBeacon(url, new Blob([], { type: "text/plain" }));
      return;
    }
  } catch {}
  fetch(url, { method: "POST", keepalive: true }).catch(() => {});
}

function supportsNativeAudioHls() {
  const audio = $("#audio");
  if (!audio?.canPlayType) return false;
  return Boolean(
    audio.canPlayType("application/vnd.apple.mpegurl") ||
    audio.canPlayType("application/x-mpegURL") ||
    audio.canPlayType("audio/mpegurl")
  );
}

function canTryAudioHlsJs() {
  return Boolean(window.MediaSource || window.ManagedMediaSource || window.Hls);
}

function isHlsUrl(url) {
  return /\.m3u8(?:[?#]|$)/i.test(String(url || ""));
}

function validBrowserAudioCapture(value) {
  const raw = String(value || "");
  return BROWSER_AUDIO_CAPTURE_MODES.includes(raw) ? raw : DEFAULT_BROWSER_AUDIO_CAPTURE;
}

function browserAudioCaptureValue() {
  return DEFAULT_BROWSER_AUDIO_CAPTURE;
}

function setBrowserAudioCapture(value, { persist = true } = {}) {
  const mode = validBrowserAudioCapture(value);
  const main = $("#browserAudioCapture");
  const player = $("#browserPlayerAudioCapture");
  const mainAudio = $("#browserAudio");
  const playerAudio = $("#browserPlayerAudio");
  if (main) main.value = mode;
  if (player) player.value = mode;
  const manual = mode === "manual";
  if (mainAudio) {
    mainAudio.disabled = !manual;
    mainAudio.title = manual ? "Choose the AVFoundation capture device" : "The selected capture backend chooses its own source";
  }
  if (playerAudio) {
    playerAudio.disabled = !manual;
    playerAudio.title = manual ? "Choose the AVFoundation capture device" : "The selected capture backend chooses its own source";
  }
  if (persist) localStorage.setItem(BROWSER_AUDIO_CAPTURE_KEY, mode);
  return mode;
}

function validBrowserAudioFormat(value) {
  return BROWSER_AUDIO_FORMATS.includes(String(value)) ? String(value) : DEFAULT_BROWSER_AUDIO_FORMAT;
}

function validBrowserAudioBitrate(value) {
  return BROWSER_AUDIO_BITRATES.includes(String(value)) ? String(value) : "128";
}

function storedBrowserAudioFormat() {
  return DEFAULT_BROWSER_AUDIO_FORMAT;
}

function browserAudioFormatValue() {
  return DEFAULT_BROWSER_AUDIO_FORMAT;
}

function browserAudioBitrateValue() {
  return "128";
}

function setBrowserAudioFormat(format, { persist = true } = {}) {
  const value = validBrowserAudioFormat(format);
  document.querySelectorAll("[data-browser-audio-format]").forEach((btn) => {
    const active = btn.dataset.browserAudioFormat === value;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
  if (persist) localStorage.setItem(BROWSER_AUDIO_FORMAT_KEY, value);
  return value;
}

function setBrowserAudioBitrate(bitrate, { persist = true } = {}) {
  const value = validBrowserAudioBitrate(bitrate);
  document.querySelectorAll("[data-browser-audio-bitrate]").forEach((btn) => {
    const active = btn.dataset.browserAudioBitrate === value;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
  if (persist) localStorage.setItem(BROWSER_AUDIO_BITRATE_KEY, value);
  return value;
}

function syncBrowserAudioControls() {
  // Overwrite stale A/B-test choices so BlackHole/HLS/manual settings cannot
  // silently override the single production browser-audio path.
  localStorage.setItem(BROWSER_AUDIO_CAPTURE_KEY, DEFAULT_BROWSER_AUDIO_CAPTURE);
  localStorage.setItem(BROWSER_AUDIO_FORMAT_KEY, DEFAULT_BROWSER_AUDIO_FORMAT);
  localStorage.setItem(BROWSER_AUDIO_BITRATE_KEY, "128");
  localStorage.setItem(BROWSER_AUDIO_DEFAULT_KEY, "1");
  setBrowserAudioCapture(DEFAULT_BROWSER_AUDIO_CAPTURE);
  setBrowserAudioFormat(DEFAULT_BROWSER_AUDIO_FORMAT);
  setBrowserAudioBitrate("128");
}

async function canUseAudioHls() {
  if (supportsNativeAudioHls()) return true;
  if (!canTryAudioHlsJs()) return false;
  try {
    await ensureHls();
    return Boolean(window.Hls?.isSupported?.());
  } catch {
    return false;
  }
}

async function setCompatAudioSource(audio, audioUrl, { holdPcmOutput = false } = {}) {
  destroyAudioHlsPlayer();
  destroyBrowserPcmAudio();
  if (isBrowserPcmUrl(audioUrl)) {
    await startBrowserPcmAudio(audioUrl, true, { holdOutput: holdPcmOutput });
    return;
  }
  if (isHlsUrl(audioUrl) && !supportsNativeAudioHls()) {
    await ensureHls();
    if (!window.Hls?.isSupported?.()) throw new Error("HLS audio is not supported in this browser");
    hlsAudioPlayer = new window.Hls({
      lowLatencyMode: true,
      liveSyncDurationCount: 2,
      liveMaxLatencyDurationCount: 5,
      maxBufferLength: 12,
      backBufferLength: 0,
    });
    hlsAudioPlayer.loadSource(audioUrl);
    hlsAudioPlayer.attachMedia(audio);
    return;
  }
  audio.src = audioUrl;
  try { audio.load(); } catch {}
}

async function desktopAudioUrl(audio) {
  await stopDesktopAudioHlsSession();
  if (!audio) return "";
  return `/stream/desktop-audio?audio=${encodeURIComponent(audio)}&_=${Date.now()}`;
}

async function browserAudioUrl(audio) {
  await stopDesktopAudioHlsSession();

  if (realChromeActive) {
    if (!browserSessionId) throw new Error("Core Tap requires an active Real Chrome session");
    if (!canUseBrowserPcmAudio()) throw new Error("This browser cannot play Core Tap PCM audio.");
    const query = new URLSearchParams({
      backend: "core-tap",
      session: browserSessionId,
      _: Date.now(),
    });
    return `/stream/browser-pcm?${query.toString()}`;
  }

  // Legacy private-browser support remains internal. User-facing Browser mode
  // uses Real Chrome + Core Tap only.
  if (!audio) return "";
  const query = new URLSearchParams({
    backend: "manual",
    audio,
    bitrate: "128",
    _: Date.now(),
  });
  return `/stream/browser-audio?${query.toString()}`;
}

function renderDesktopStatus(sources = state.desktopSources) {
  const status = $("#desktopStatus");
  const source = $("#desktopSource");
  const start = $("#desktopStartBtn");
  if (!status || !source || !start) return;
  status.className = "desktop-status";
  start.disabled = false;
  if (!sources || sources.loading) {
    status.textContent = "Checking capture devices...";
    source.textContent = "";
    start.disabled = true;
    return;
  }
  if (sources.error) {
    status.textContent = "Desktop capture probe failed";
    status.classList.add("bad");
    source.textContent = sources.error;
    start.disabled = false;
    return;
  }
  if (sources.enabled === false) {
    status.textContent = "Desktop streaming is disabled";
    status.classList.add("bad");
    source.textContent = "Set DESKTOP_STREAM_ENABLED=1 and restart the webapp to enable it.";
    start.disabled = true;
    return;
  }
  const screen = (sources.video || []).find((d) => /capture screen/i.test(d.name)) || sources.video?.[0];
  status.textContent = screen ? "Desktop capture is ready" : "No screen capture device found";
  status.classList.add(screen ? "ok" : "bad");
  const names = (sources.video || []).map((d) => `${d.index}: ${d.name}`).join(" · ");
  const recommendedAudio = (sources.audio || []).find((d) => String(d.index) === String(sources.recommendedAudio ?? ""));
  source.textContent = [
    `Configured input: ${sources.input || "0:none"}`,
    names ? `Video devices: ${names}` : "Video devices: none reported",
    recommendedAudio ? `Auto audio: ${recommendedAudio.index}: ${recommendedAudio.name}` : "Auto audio: none",
  ].join("\n");
  start.disabled = !screen;
}

function renderDesktopAudioOptions(sources = state.desktopSources) {
  const select = $("#desktopAudio");
  if (!select) return;
  const audio = sources?.audio || [];
  const saved = localStorage.getItem(DESKTOP_AUDIO_KEY);
  const savedName = localStorage.getItem(DESKTOP_AUDIO_NAME_KEY);
  const blackhole = audio.find((d) => /blackhole/i.test(d.name));
  const savedByName = savedName ? audio.find((d) => d.name === savedName) : null;
  const savedByIndex = saved ? audio.find((d) => String(d.index) === saved) : null;
  const recommended = blackhole || savedByName || savedByIndex || audio.find((d) => String(d.index) === String(sources?.recommendedAudio ?? ""));
  select.innerHTML = [
    `<option value="">No audio</option>`,
    ...audio.map((d) => `<option value="${esc(d.index)}">${esc(d.index)}: ${esc(d.name)}</option>`),
  ].join("");
  if (recommended && [...select.options].some((option) => option.value === String(recommended.index))) {
    select.value = String(recommended.index);
    localStorage.setItem(DESKTOP_AUDIO_KEY, String(recommended.index));
    localStorage.setItem(DESKTOP_AUDIO_NAME_KEY, recommended.name);
  }
  else select.value = "";
}

function preferredAudioDevice(audio, savedKey, savedNameKey, sources = state.desktopSources) {
  const saved = localStorage.getItem(savedKey);
  const savedName = localStorage.getItem(savedNameKey);
  const blackhole = audio.find((d) => /blackhole/i.test(d.name));
  const loopback = audio.find((d) => /loopback|soundflower|reincubate|virtual/i.test(d.name));
  const savedByName = savedName ? audio.find((d) => d.name === savedName) : null;
  const savedByIndex = saved ? audio.find((d) => String(d.index) === saved) : null;
  return blackhole || loopback || savedByName || savedByIndex || audio.find((d) => String(d.index) === String(sources?.recommendedAudio ?? ""));
}

function renderBrowserAudioOptions(sources = state.desktopSources) {
  const select = $("#browserAudio");
  if (!select) return;
  const playerSelect = $("#browserPlayerAudio");
  const audio = sources?.audio || [];
  const recommended = preferredAudioDevice(audio, BROWSER_AUDIO_KEY, BROWSER_AUDIO_NAME_KEY, sources);
  const html = [
    `<option value="">No audio</option>`,
    ...audio.map((d) => `<option value="${esc(d.index)}">${esc(d.index)}: ${esc(d.name)}</option>`),
  ].join("");
  select.innerHTML = html;
  if (playerSelect) playerSelect.innerHTML = html;
  if (recommended && [...select.options].some((option) => option.value === String(recommended.index))) {
    select.value = String(recommended.index);
    if (playerSelect) playerSelect.value = String(recommended.index);
    localStorage.setItem(BROWSER_AUDIO_KEY, String(recommended.index));
    localStorage.setItem(BROWSER_AUDIO_NAME_KEY, recommended.name);
  }
  else {
    select.value = "";
    if (playerSelect) playerSelect.value = "";
  }
}

function syncBrowserSettingsControls(source = "main") {
  const mainViewport = $("#browserViewport");
  const playerViewport = $("#browserPlayerViewport");
  const mainFps = $("#browserFps");
  const playerFps = $("#browserPlayerFps");
  const mainQuality = $("#browserQuality");
  const playerQuality = $("#browserPlayerQuality");
  const mainAudio = $("#browserAudio");
  const playerAudio = $("#browserPlayerAudio");
  const mainCapture = $("#browserAudioCapture");
  const playerCapture = $("#browserPlayerAudioCapture");
  const sourceFormat = source === "player"
    ? $("#browserPlayerAudioFormat [data-browser-audio-format].active")?.dataset.browserAudioFormat
    : $("#browserAudioFormat [data-browser-audio-format].active")?.dataset.browserAudioFormat;
  const sourceBitrate = source === "player"
    ? $("#browserPlayerAudioQuality [data-browser-audio-bitrate].active")?.dataset.browserAudioBitrate
    : $("#browserAudioQuality [data-browser-audio-bitrate].active")?.dataset.browserAudioBitrate;
  if (source === "player") {
    if (mainViewport && playerViewport) mainViewport.value = playerViewport.value;
    if (mainFps && playerFps) mainFps.value = playerFps.value;
    if (mainQuality && playerQuality) mainQuality.value = playerQuality.value;
    if (mainAudio && playerAudio) mainAudio.value = playerAudio.value;
    if (mainCapture && playerCapture) mainCapture.value = playerCapture.value;
  } else {
    if (mainViewport && playerViewport) playerViewport.value = mainViewport.value;
    if (mainFps && playerFps) playerFps.value = mainFps.value;
    if (mainQuality && playerQuality) playerQuality.value = mainQuality.value;
    if (mainAudio && playerAudio) playerAudio.value = mainAudio.value;
    if (mainCapture && playerCapture) playerCapture.value = mainCapture.value;
  }
  setBrowserAudioCapture(source === "player" ? playerCapture?.value : mainCapture?.value);
  if (sourceFormat) setBrowserAudioFormat(sourceFormat);
  if (sourceBitrate) setBrowserAudioBitrate(sourceBitrate);
  browserFpsValue();
  browserQualityValue();
}

function desktopInputReady() {
  return Boolean(desktopInputStatus?.enabled && desktopInputStatus?.available && desktopInputStatus?.trusted);
}

function desktopInputCanPrompt() {
  return Boolean(desktopInputStatus?.enabled && desktopInputStatus?.available && !desktopInputStatus?.trusted);
}

function clampDesktopZoomScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DESKTOP_ZOOM_MIN;
  return Math.max(DESKTOP_ZOOM_MIN, Math.min(DESKTOP_ZOOM_MAX, n));
}

function desktopMediaBaseRect() {
  const screen = $("#screen");
  const rect = screen.getBoundingClientRect();
  const media = activeScreenMediaElement();
  const display = desktopInputStatus?.display || {};
  const mediaW = media?.videoWidth || media?.naturalWidth || display.width || 16;
  const mediaH = media?.videoHeight || media?.naturalHeight || display.height || 9;
  const mediaAspect = mediaW > 0 && mediaH > 0 ? mediaW / mediaH : 16 / 9;
  const screenAspect = rect.width / rect.height;
  let left = rect.left;
  let top = rect.top;
  let width = rect.width;
  let height = rect.height;

  if (mediaAspect > screenAspect) {
    height = width / mediaAspect;
    top = rect.top + ((rect.height - height) / 2);
  } else {
    width = height * mediaAspect;
    left = rect.left + ((rect.width - width) / 2);
  }

  return { left, top, width, height, screenRect: rect };
}

function desktopMediaVisualRect() {
  const base = desktopMediaBaseRect();
  const cx = base.screenRect.left + (base.screenRect.width / 2);
  const cy = base.screenRect.top + (base.screenRect.height / 2);
  const scale = desktopZoom.scale;
  return {
    left: cx + desktopZoom.panX + (scale * (base.left - cx)),
    top: cy + desktopZoom.panY + (scale * (base.top - cy)),
    width: base.width * scale,
    height: base.height * scale,
    screenRect: base.screenRect,
  };
}

function clampDesktopPan() {
  if (desktopZoom.scale <= 1) {
    desktopZoom.panX = 0;
    desktopZoom.panY = 0;
    return;
  }
  const rect = $("#screen").getBoundingClientRect();
  const maxX = rect.width * (desktopZoom.scale - 1) / 2;
  const maxY = rect.height * (desktopZoom.scale - 1) / 2;
  desktopZoom.panX = Math.max(-maxX, Math.min(maxX, desktopZoom.panX));
  desktopZoom.panY = Math.max(-maxY, Math.min(maxY, desktopZoom.panY));
}

function renderDesktopZoomUi() {
  if (browserStreamActive) {
    renderBrowserZoomUi();
    return;
  }
  const screen = $("#screen");
  const controls = $("#desktopZoomControls");
  const out = $("#desktopZoomOutBtn");
  const reset = $("#desktopZoomResetBtn");
  const inn = $("#desktopZoomInBtn");
  const active = desktopStreamActive && desktopZoom.scale > 1;

  clampDesktopPan();
  screen.style.setProperty("--desktop-zoom-scale", String(desktopZoom.scale));
  screen.style.setProperty("--desktop-zoom-x", `${Math.round(desktopZoom.panX)}px`);
  screen.style.setProperty("--desktop-zoom-y", `${Math.round(desktopZoom.panY)}px`);
  screen.style.setProperty("--screen-zoom-scale", String(desktopZoom.scale));
  screen.style.setProperty("--screen-zoom-x", `${Math.round(desktopZoom.panX)}px`);
  screen.style.setProperty("--screen-zoom-y", `${Math.round(desktopZoom.panY)}px`);
  screen.classList.toggle("desktop-zoom-active", active);
  if (!controls) return;
  controls.hidden = !desktopStreamActive;
  out.disabled = !desktopStreamActive || desktopZoom.scale <= DESKTOP_ZOOM_MIN;
  inn.disabled = !desktopStreamActive || desktopZoom.scale >= DESKTOP_ZOOM_MAX;
  reset.textContent = desktopZoom.scale <= 1 ? "Fit" : `${Math.round(desktopZoom.scale * 100)}%`;
}

function setDesktopZoom(scale, { anchorX = null, anchorY = null } = {}) {
  const next = clampDesktopZoomScale(scale);
  const previous = desktopZoom.scale;
  if (next === previous) {
    renderDesktopZoomUi();
    return;
  }
  if (anchorX != null && anchorY != null && previous > 0) {
    const rect = $("#screen").getBoundingClientRect();
    const cx = rect.left + (rect.width / 2);
    const cy = rect.top + (rect.height / 2);
    desktopZoom.panX = anchorX - cx - ((next / previous) * (anchorX - cx - desktopZoom.panX));
    desktopZoom.panY = anchorY - cy - ((next / previous) * (anchorY - cy - desktopZoom.panY));
  }
  desktopZoom.scale = next;
  renderDesktopZoomUi();
}

function resetDesktopZoom() {
  desktopZoom.scale = 1;
  desktopZoom.panX = 0;
  desktopZoom.panY = 0;
  desktopZoom.panPointerId = null;
  $("#screen").classList.remove("desktop-panning");
  renderDesktopZoomUi();
}

function panDesktopZoom(dx, dy) {
  if (!desktopStreamActive || desktopZoom.scale <= 1) return;
  desktopZoom.panX += dx;
  desktopZoom.panY += dy;
  renderDesktopZoomUi();
}

function clampBrowserZoomScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return BROWSER_ZOOM_MIN;
  return Math.max(BROWSER_ZOOM_MIN, Math.min(BROWSER_ZOOM_MAX, n));
}

function clampBrowserPan() {
  if (browserZoom.scale <= 1) {
    browserZoom.panX = 0;
    browserZoom.panY = 0;
    return;
  }
  const rect = $("#screen").getBoundingClientRect();
  const maxX = rect.width * (browserZoom.scale - 1) / 2;
  const maxY = rect.height * (browserZoom.scale - 1) / 2;
  browserZoom.panX = Math.max(-maxX, Math.min(maxX, browserZoom.panX));
  browserZoom.panY = Math.max(-maxY, Math.min(maxY, browserZoom.panY));
}

function renderBrowserZoomUi() {
  const screen = $("#screen");
  if (!screen) return;
  const active = browserStreamActive && browserZoom.scale > 1;
  clampBrowserPan();
  if (browserStreamActive) {
    screen.style.setProperty("--screen-zoom-scale", String(browserZoom.scale));
    screen.style.setProperty("--screen-zoom-x", `${Math.round(browserZoom.panX)}px`);
    screen.style.setProperty("--screen-zoom-y", `${Math.round(browserZoom.panY)}px`);
  } else if (!desktopStreamActive) {
    screen.style.setProperty("--screen-zoom-scale", "1");
    screen.style.setProperty("--screen-zoom-x", "0px");
    screen.style.setProperty("--screen-zoom-y", "0px");
  }
  screen.classList.toggle("browser-zoom-active", active);
}

function setBrowserZoom(scale, { anchorX = null, anchorY = null } = {}) {
  const next = clampBrowserZoomScale(scale);
  const previous = browserZoom.scale;
  if (next === previous) {
    renderBrowserZoomUi();
    return;
  }
  if (anchorX != null && anchorY != null && previous > 0) {
    const rect = $("#screen").getBoundingClientRect();
    const cx = rect.left + (rect.width / 2);
    const cy = rect.top + (rect.height / 2);
    browserZoom.panX = anchorX - cx - ((next / previous) * (anchorX - cx - browserZoom.panX));
    browserZoom.panY = anchorY - cy - ((next / previous) * (anchorY - cy - browserZoom.panY));
  }
  browserZoom.scale = next;
  renderBrowserZoomUi();
}

function panBrowserZoom(dx, dy) {
  if (!browserStreamActive || browserZoom.scale <= 1) return;
  browserZoom.panX += dx;
  browserZoom.panY += dy;
  renderBrowserZoomUi();
}

function resetBrowserZoom() {
  browserZoom.scale = 1;
  browserZoom.panX = 0;
  browserZoom.panY = 0;
  browserZoom.pointers.clear();
  browserZoom.pinching = false;
  browserZoom.pinchStartDistance = 0;
  browserZoom.pinchStartScale = 1;
  browserZoom.pinchLastCenterX = 0;
  browserZoom.pinchLastCenterY = 0;
  $("#screen")?.classList.remove("browser-zoom-active");
  renderBrowserZoomUi();
}

function renderDesktopInputUi() {
  const panelBtn = $("#desktopInputToggle");
  const playerBtn = $("#desktopInputBtn");
  const status = $("#desktopInputStatus");
  const screen = $("#screen");
  const ready = desktopInputReady();
  const active = Boolean(desktopInputActive && desktopStreamActive && ready);

  screen.classList.toggle("desktop-input-active", active);
  renderDesktopZoomUi();
  if (playerBtn) {
    playerBtn.hidden = !desktopStreamActive || !ready;
    playerBtn.textContent = active ? "Touch on" : "Touch";
    playerBtn.classList.toggle("secondary", active);
    playerBtn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if (!panelBtn || !status) return;

  panelBtn.classList.toggle("secondary", active);
  panelBtn.setAttribute("aria-pressed", active ? "true" : "false");
  status.className = "desktop-input-status";

  if (!desktopInputStatus) {
    panelBtn.disabled = true;
    panelBtn.textContent = "Touch control";
    status.textContent = "Checking input...";
    return;
  }
  if (!desktopInputStatus.enabled) {
    desktopInputActive = false;
    panelBtn.disabled = true;
    panelBtn.textContent = "Touch control";
    status.textContent = "Input disabled";
    return;
  }
  if (!desktopInputStatus.supported || !desktopInputStatus.available) {
    desktopInputActive = false;
    panelBtn.disabled = true;
    panelBtn.textContent = "Touch control";
    status.textContent = desktopInputStatus.error || "Input unavailable";
    status.classList.add("bad");
    return;
  }
  if (!desktopInputStatus.trusted) {
    desktopInputActive = false;
    panelBtn.disabled = false;
    panelBtn.textContent = "Grant input";
    status.textContent = "Accessibility permission needed";
    status.classList.add("bad");
    return;
  }
  panelBtn.disabled = !desktopStreamActive;
  panelBtn.textContent = active ? "Touch on" : "Touch control";
  status.textContent = desktopStreamActive ? (active ? "Touch control active" : "Ready") : "Start stream first";
  if (desktopStreamActive || active) status.classList.add("ok");
}

async function loadDesktopInputStatus({ prompt = false } = {}) {
  const res = await fetch(`/api/desktop/input/status${prompt ? "?prompt=1" : ""}`, {
    headers: prompt ? desktopInputHeaders() : {},
  });
  if (res.status === 401 && prompt && requestDesktopInputToken()) {
    return loadDesktopInputStatus({ prompt: true });
  }
  desktopInputStatus = await api.parse(res);
  renderDesktopInputUi();
  return desktopInputStatus;
}

function desktopInputHeaders() {
  const token = localStorage.getItem(DESKTOP_INPUT_TOKEN_KEY);
  return token ? { "X-Desktop-Input-Token": token } : {};
}

function requestDesktopInputToken() {
  const token = window.prompt("Desktop input code");
  if (!token) return false;
  localStorage.setItem(DESKTOP_INPUT_TOKEN_KEY, token);
  return true;
}

async function postDesktopInput(payload, retried = false) {
  try {
    const res = await fetch("/api/desktop/input", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...desktopInputHeaders() },
      body: JSON.stringify(payload),
    });
    if (res.status === 401 && !retried && requestDesktopInputToken()) {
      return postDesktopInput(payload, true);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) throw new Error(data?.error || res.statusText);
    return data;
  } catch (err) {
    if (Date.now() - desktopInputLastErrorAt > 2500) {
      desktopInputLastErrorAt = Date.now();
      toast(err.message || "Desktop input failed", true);
    }
    if (/permission|disabled|unavailable|token/i.test(err.message || "")) {
      desktopInputActive = false;
      renderDesktopInputUi();
    }
    return null;
  }
}

async function toggleDesktopInput() {
  if (!desktopInputStatus) await loadDesktopInputStatus().catch(() => {});
  if (desktopInputCanPrompt()) {
    await loadDesktopInputStatus({ prompt: true }).catch((e) => toast(e.message, true));
    if (!desktopInputReady()) {
      toast("Grant Accessibility permission, then refresh input status", true);
      return;
    }
  }
  if (!desktopInputReady()) {
    toast(desktopInputStatus?.error || "Desktop input is not ready", true);
    return;
  }
  if (!desktopStreamActive) {
    toast("Start desktop stream first", true);
    return;
  }
  desktopInputActive = !desktopInputActive;
  renderDesktopInputUi();
}

function desktopStreamQuery(videoDelayMs = 0) {
  const params = new URLSearchParams({
    height: $("#desktopHeight").value,
    fps: $("#desktopFps").value,
    quality: $("#desktopQuality").value,
    _: Date.now(),
  });
  if (videoDelayMs > 0) params.set("videoDelay", String(videoDelayMs));
  return params.toString();
}

function selectedDesktopAudio() {
  const select = $("#desktopAudio");
  const audio = select?.value || "";
  if (audio) localStorage.setItem(DESKTOP_AUDIO_KEY, audio);
  else localStorage.removeItem(DESKTOP_AUDIO_KEY);
  const name = select?.selectedOptions?.[0]?.textContent?.replace(/^\d+:\s*/, "") || "";
  if (audio && name) localStorage.setItem(DESKTOP_AUDIO_NAME_KEY, name);
  else localStorage.removeItem(DESKTOP_AUDIO_NAME_KEY);
  return audio;
}

function selectedBrowserAudio() {
  const select = $("#browserAudio");
  const playerSelect = $("#browserPlayerAudio");
  const audio = select?.value || "";
  if (playerSelect && playerSelect.value !== audio) playerSelect.value = audio;
  if (audio) localStorage.setItem(BROWSER_AUDIO_KEY, audio);
  else localStorage.removeItem(BROWSER_AUDIO_KEY);
  const name = select?.selectedOptions?.[0]?.textContent?.replace(/^\d+:\s*/, "") || "";
  if (audio && name) localStorage.setItem(BROWSER_AUDIO_NAME_KEY, name);
  else localStorage.removeItem(BROWSER_AUDIO_NAME_KEY);
  return audio;
}

function reapplyBrowserAudioStream({ restreamVideo = false } = {}) {
  if (!browserStreamActive || !replayFn) return;
  if (restreamVideo) {
    clearBrowserAudioRetry();
    toast("Restarting audio and video");
  }
  const result = replayFn();
  if (result?.catch) result.catch((e) => toast(e.message, true));
}

function handleBrowserAudioFormatClick(event, source = "main") {
  const btn = event.target.closest("[data-browser-audio-format]");
  if (!btn) return;
  setBrowserAudioFormat(btn.dataset.browserAudioFormat);
  syncBrowserSettingsControls(source);
  reapplyBrowserAudioStream({ restreamVideo: true });
}

function handleBrowserAudioQualityClick(event, source = "main") {
  const btn = event.target.closest("[data-browser-audio-bitrate]");
  if (!btn) return;
  setBrowserAudioBitrate(btn.dataset.browserAudioBitrate);
  syncBrowserSettingsControls(source);
  reapplyBrowserAudioStream({ restreamVideo: true });
}

const DESKTOP_PRESETS = {
  smooth: { height: "240", fps: "5", quality: "18" },
  balanced: { height: "360", fps: "5", quality: "12" },
  sharp: { height: "480", fps: "8", quality: "12" },
};

function applyDesktopPreset(name) {
  const preset = DESKTOP_PRESETS[name];
  if (!preset) return;
  $("#desktopHeight").value = preset.height;
  $("#desktopFps").value = preset.fps;
  $("#desktopQuality").value = preset.quality;
  reapplyDesktopControls();
}

function playDesktopStream() {
  scheduleMobilePlayerReveal();
  state.playingItemId = null;
  renderItems();
  if (isMobileMode()) setPlayerDropdownOpen(true);
  resetDesktopZoom();
  renderDesktopInputUi();
  replayFn = async () => {
    const audio = selectedDesktopAudio();
    const q = desktopStreamQuery();
    stopDesktopHlsSession();
    const audioUrl = await desktopAudioUrl(audio);
    playCompatStream({
      mjpegUrl: `/stream/desktop?${q}`,
      audioUrl,
    }, audio ? "Desktop + Audio" : "Desktop", { live: true, syncVideoToAudio: Boolean(audio) });
    setDesktopStreamActive(true);
    renderDesktopInputUi();
  };
  replayFn().catch((e) => toast(e.message, true));
}

function reapplyDesktopControls() {
  if (!desktopStreamActive || !replayFn) return;
  restreamPlayback();
}

function setBrowserStatus(message, kind = "") {
  const status = $("#browserStatus");
  if (!status) return;
  status.textContent = message;
  status.className = `browser-status${kind ? ` ${kind}` : ""}`;
}

function formatSessionSeconds(ms) {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return `${minutes}m${remainder ? ` ${remainder}s` : ""}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function browserSessionTitle(session) {
  const title = String(session?.title || "").trim();
  if (title && !["real chrome", "chrome", "browser", "about:blank"].includes(title.toLowerCase())) return title;
  try {
    return new URL(session?.url || "").hostname.replace(/^www\./, "") || "Browser";
  } catch {
    return session?.url || "Browser";
  }
}

function renderBrowserSessionManager(snapshot = null) {
  const summary = $("#browserSessionSummary");
  const list = $("#browserSessionList");
  if (!summary || !list) return;
  if (!snapshot) {
    summary.textContent = "Session status unavailable";
    list.innerHTML = "";
    return;
  }
  const sessions = [
    ...(snapshot.realChrome || []),
    ...(snapshot.browser || []),
  ].sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  const total = sessions.length;
  const audio = snapshot.counts?.audioStreams || 0;
  summary.textContent = total
    ? `${total} browser session${total === 1 ? "" : "s"} running · ${audio} audio stream${audio === 1 ? "" : "s"}`
    : audio
      ? `No browser sessions · ${audio} audio stream${audio === 1 ? "" : "s"}`
      : "No browser sessions running";
  if (!sessions.length) {
    list.innerHTML = "";
    return;
  }
  list.innerHTML = sessions.slice(0, 4).map((session) => {
    const backend = session.backend === "real-chrome" ? "Chrome" : "Private";
    const backendPath = session.backend === "real-chrome" ? "real-chrome" : "browser";
    const clientText = `${session.clients || 0} client${session.clients === 1 ? "" : "s"}`;
    return `
      <div class="browser-session-row" data-browser-session-id="${esc(session.id)}" data-browser-session-backend="${esc(backendPath)}">
        <span>
          <strong>${esc(backend)} · ${esc(browserSessionTitle(session))}</strong>
          <span>${esc(clientText)} · idle ${esc(formatSessionSeconds(session.idleMs))}</span>
        </span>
        <time>${esc(formatSessionSeconds(session.ageMs))}</time>
        <button class="btn small ghost browser-session-close" type="button" data-browser-session-close aria-label="Close ${esc(backend)} session">Close</button>
      </div>`;
  }).join("");
}

function activeBrowserSessionExists(snapshot) {
  if (!browserSessionId || !snapshot) return true;
  const sessions = realChromeActive ? snapshot.realChrome || [] : snapshot.browser || [];
  return sessions.some((session) => session.id === browserSessionId);
}

function clearBrowserLocalPlayback(message = "") {
  const hadBrowserPlayback = browserStreamActive || $("#screen")?.classList.contains("browser-mode");
  browserSessionId = null;
  realChromeActive = false;
  browserInputActive = false;
  browserInputPointerId = null;
  hideBrowserKeyboard();
  resetBrowserZoom();
  setBrowserStreamActive(false);
  if (hadBrowserPlayback) {
    cleanupMedia();
    stopStreamSeekTimer(true);
    resetPauseControl(true);
    replayFn = null;
    setBadge("hidden");
    $("#screen")?.classList.remove("playing", "loading", "video-mode", "mjpeg-mode", "mjpeg-buffered-mode", "browser-mode", "browser-input-active", "browser-keyboard-active");
    $("#nowPlaying").textContent = "Player";
    $("#stopBtn").disabled = true;
    $("#restreamBtn").disabled = true;
  }
  setBrowserStatus(message || "Ready", message ? "bad" : "");
  renderBrowserInputUi();
}

async function refreshSessionManager({ notify = false } = {}) {
  let snapshot = null;
  try {
    snapshot = await api.get(`/api/sessions?_=${Date.now()}`);
    renderBrowserSessionManager(snapshot);
  } catch (err) {
    console.warn("session status failed:", err.message);
    renderBrowserSessionManager(null);
    return null;
  }

  const total = (snapshot.counts?.browserSessions || 0) + (snapshot.counts?.realChromeSessions || 0);
  if (browserSessionId && !activeBrowserSessionExists(snapshot)) {
    clearBrowserLocalPlayback("Browser session closed by server");
    if (notify) toast("Browser session closed to free memory");
  } else if (
    notify &&
    state.mode === "browser" &&
    browserSessionPollLastTotal != null &&
    browserSessionPollLastTotal > total
  ) {
    toast("Idle browser session cleaned up");
  }
  browserSessionPollLastTotal = total;
  return snapshot;
}

async function closeRemoteBrowserSessions() {
  const btn = $("#browserCleanupBtn");
  if (btn) btn.disabled = true;
  setBrowserStatus("Closing browser sessions...", "");
  try {
    await stopDesktopAudioHlsSession();
    const result = await api.post("/api/sessions/cleanup", {});
    clearBrowserLocalPlayback();
    await refreshSessionManager({ notify: false });
    const stopped = Number(result?.stopped || 0);
    if (!stopped) {
      toast("No browser sessions to close");
      return;
    }
    const details = [];
    const browserSessions = Number(result?.stoppedBrowser || 0) + Number(result?.stoppedRealChrome || 0);
    const audioHls = Number(result?.stoppedAudioHls || 0);
    const chromeOrphans = Number(result?.stoppedRealChromeOrphans || 0);
    if (browserSessions) details.push(`${browserSessions} browser session${browserSessions === 1 ? "" : "s"}`);
    if (audioHls) details.push(`${audioHls} audio stream${audioHls === 1 ? "" : "s"}`);
    if (chromeOrphans) details.push(`${chromeOrphans} Chrome orphan${chromeOrphans === 1 ? "" : "s"}`);
    toast(`Closed ${details.join(", ")}`);
  } catch (err) {
    setBrowserStatus(err.message, "bad");
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function closeBrowserSessionFromList(event) {
  const button = event.target.closest("[data-browser-session-close]");
  const row = button?.closest("[data-browser-session-id][data-browser-session-backend]");
  if (!button || !row) return;
  const id = row.dataset.browserSessionId;
  const backend = row.dataset.browserSessionBackend;
  if (!id || !["browser", "real-chrome"].includes(backend)) return;
  button.disabled = true;
  try {
    await api.post(`/api/${backend}/${encodeURIComponent(id)}/stop`);
    if (browserSessionId === id) {
      await stopDesktopAudioHlsSession();
      clearBrowserLocalPlayback("Browser session closed");
    }
    await refreshSessionManager({ notify: false });
    toast("Browser session closed");
  } catch (err) {
    button.disabled = false;
    toast(err.message, true);
  }
}

function parseBrowserViewport() {
  const raw = $("#browserViewport")?.value || "1280x720";
  const match = raw.match(/^(\d+)x(\d+)$/i);
  return {
    width: match ? Number(match[1]) : 1280,
    height: match ? Number(match[2]) : 720,
  };
}

function browserFpsValue() {
  const input = $("#browserFps");
  const n = Math.max(3, Math.min(60, parseInt(input?.value || "6", 10) || 6));
  if (input) input.value = String(n);
  const playerInput = $("#browserPlayerFps");
  if (playerInput) playerInput.value = String(n);
  const out = $("#browserFpsValue");
  if (out) out.textContent = `${n} FPS`;
  const playerOut = $("#browserPlayerFpsValue");
  if (playerOut) playerOut.textContent = `${n} FPS`;
  return String(n);
}

function browserQualityValue() {
  const input = $("#browserQuality");
  const stored = localStorage.getItem(BROWSER_QUALITY_KEY);
  if (input && stored && input.dataset.ready !== "true") input.value = stored;
  const raw = input?.value || stored || "70";
  const n = Math.max(20, Math.min(90, parseInt(raw, 10) || 70));
  if (input) input.value = String(n);
  if (input) input.dataset.ready = "true";
  const playerInput = $("#browserPlayerQuality");
  if (playerInput) playerInput.value = String(n);
  const out = $("#browserQualityValue");
  if (out) out.textContent = `${n}%`;
  const playerOut = $("#browserPlayerQualityValue");
  if (playerOut) playerOut.textContent = `${n}%`;
  localStorage.setItem(BROWSER_QUALITY_KEY, String(n));
  return String(n);
}

function browserHistoryTimeLabel(value) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function browserHistoryDisplayTitle(item) {
  const title = String(item?.title || "").trim();
  if (title && !["real chrome", "chrome", "browser", "about:blank"].includes(title.toLowerCase())) return title;
  try {
    return new URL(item?.url || "").hostname.replace(/^www\./, "") || item?.url || "Website";
  } catch {
    return item?.url || "Website";
  }
}

function setBrowserHistorySummary(text) {
  document.querySelectorAll("[data-browser-history-summary]").forEach((summary) => { summary.textContent = text; });
  const legacySummary = $("#browserHistorySummary");
  if (legacySummary) legacySummary.textContent = text;
}

function setBrowserHistoryLists(html) {
  document.querySelectorAll("[data-browser-history-list], #browserHistoryList, #browserPlayerHistoryList").forEach((list) => {
    list.innerHTML = html;
  });
}

function setBrowserHistoryClearDisabled(disabled) {
  document.querySelectorAll("[data-browser-history-clear], #browserHistoryClearBtn, #browserPlayerHistoryClearBtn").forEach((button) => {
    button.disabled = disabled;
  });
}

function renderBrowserHistory() {
  const hasList = $("#browserHistoryList") || $("#browserPlayerHistoryList") || document.querySelector("[data-browser-history-list]");
  if (!hasList) return;
  setBrowserHistoryClearDisabled(!state.browserHistory.length || state.browserHistoryLoading);
  if (state.browserHistoryLoading) {
    setBrowserHistorySummary("Loading...");
    setBrowserHistoryLists('<div class="browser-history-empty">Loading...</div>');
    return;
  }
  if (!state.browserHistory.length) {
    setBrowserHistorySummary("No browser history yet");
    setBrowserHistoryLists('<div class="browser-history-empty">No browser history yet.</div>');
    return;
  }
  setBrowserHistorySummary(`${state.browserHistory.length} saved site${state.browserHistory.length === 1 ? "" : "s"}`);
  setBrowserHistoryLists(state.browserHistory.map((item) => `
    <article class="browser-history-row" data-browser-history-id="${esc(item.id)}">
      <div class="browser-history-info">
        <strong>${esc(browserHistoryDisplayTitle(item))}</strong>
        <span>${esc(item.url || "")}</span>
        <time>${esc(browserHistoryTimeLabel(item.lastOpenedAt))}</time>
      </div>
      <div class="browser-history-actions">
        <button class="btn small secondary" type="button" data-browser-history-action="load">Load</button>
        <button class="btn small ghost" type="button" data-browser-history-action="delete">Delete</button>
      </div>
    </article>
  `).join(""));
}

async function loadBrowserHistory() {
  state.browserHistoryLoading = true;
  renderBrowserHistory();
  try {
    state.browserHistory = await api.get(`/api/browser-history?_=${Date.now()}`);
    state.browserHistoryLoaded = true;
  } catch (e) {
    state.browserHistory = [];
    toast(e.message, true);
  } finally {
    state.browserHistoryLoading = false;
    renderBrowserHistory();
  }
}

async function recordBrowserHistory(session) {
  if (!session?.url) return;
  try {
    const saved = await api.post("/api/browser-history", {
      url: session.url,
      title: session.title || session.url,
    });
    const existingIndex = state.browserHistory.findIndex((item) => item.id === saved.id);
    if (existingIndex >= 0) state.browserHistory.splice(existingIndex, 1);
    state.browserHistory.unshift(saved);
    renderBrowserHistory();
  } catch (e) {
    console.warn("browser history failed:", e.message);
  }
}

async function handleBrowserHistoryClick(e) {
  const button = e.target.closest("[data-browser-history-action]");
  const row = button?.closest("[data-browser-history-id]");
  if (!button || !row) return;
  const item = state.browserHistory.find((entry) => entry.id === row.dataset.browserHistoryId);
  if (!item) return;
  if (button.dataset.browserHistoryAction === "delete") {
    try {
      await api.del(`/api/browser-history/${encodeURIComponent(item.id)}`);
      state.browserHistory = state.browserHistory.filter((entry) => entry.id !== item.id);
      renderBrowserHistory();
      toast("Browser history deleted");
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  $("#browserUrl").value = item.url || "";
  await playRealChromeStream().catch((err) => {
    setBrowserStatus(err.message, "bad");
    toast(err.message, true);
  });
}

async function clearBrowserHistory() {
  if (!state.browserHistory.length) return;
  if (!confirm("Clear browser history?")) return;
  try {
    await api.del("/api/browser-history");
    state.browserHistory = [];
    renderBrowserHistory();
    toast("Browser history cleared");
  } catch (e) {
    toast(e.message, true);
  }
}

function browserInputReady() {
  return Boolean(browserStreamActive && browserSessionId);
}

function renderBrowserInputUi() {
  const panelBtn = $("#browserTouchToggle");
  const playerBtn = $("#browserInputBtn");
  const settingsBtn = $("#browserSettingsBtn");
  const settingsPanel = $("#browserPlayerSettings");
  const closePopupBtn = $("#browserClosePopupBtn");
  const screen = $("#screen");
  const ready = browserInputReady();
  const active = Boolean(browserInputActive && ready);
  screen?.classList.toggle("browser-input-active", active);
  if (playerBtn) {
    playerBtn.hidden = !browserStreamActive;
    playerBtn.textContent = active ? "Touch on" : "Touch";
    playerBtn.classList.toggle("secondary", active);
    playerBtn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if (panelBtn) {
    panelBtn.disabled = !browserStreamActive;
    panelBtn.textContent = active ? "Touch on" : "Touch control";
    panelBtn.classList.toggle("secondary", active);
    panelBtn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if (settingsBtn) {
    settingsBtn.hidden = !browserStreamActive;
    settingsBtn.classList.toggle("secondary", browserSettingsOpen && browserStreamActive);
    settingsBtn.setAttribute("aria-expanded", browserSettingsOpen && browserStreamActive ? "true" : "false");
  }
  if (settingsPanel) settingsPanel.hidden = !(browserStreamActive && browserSettingsOpen);
  if (closePopupBtn) closePopupBtn.hidden = !(browserStreamActive && realChromeActive);
  syncBrowserSettingsControls("main");
}

async function closeRealChromePopup() {
  if (!browserSessionId || !realChromeActive) return;
  const button = $("#browserClosePopupBtn");
  if (button) button.disabled = true;
  try {
    const result = await api.post(`/api/real-chrome/${encodeURIComponent(browserSessionId)}/close-tab`, {});
    const session = result?.session;
    if (session?.url) $("#browserUrl").value = session.url;
    if (result?.closed || result?.recovered) {
      setBrowserStatus(
        result?.recovered
          ? "Returned to APNE TV"
          : session?.title || session?.url || "Returned to main tab",
        "ok",
      );
      resetBrowserZoom();
      hideBrowserKeyboard();
    }
  } catch (err) {
    toast(err.message || "Could not close popup tab", true);
  } finally {
    if (button) button.disabled = false;
  }
}

async function stopBrowserSession({ stopRealChromeOrphans = false } = {}) {
  const id = browserSessionId;
  const wasRealChrome = realChromeActive;
  clearBrowserAudioRetry();
  destroyBrowserPcmAudio();
  browserSessionId = null;
  realChromeActive = false;
  browserInputActive = false;
  browserInputPointerId = null;
  hideBrowserKeyboard();
  resetBrowserZoom();
  setBrowserStreamActive(false);
  $("#screen")?.classList.remove("browser-mode", "browser-input-active", "browser-keyboard-active");
  if (id) {
    const base = wasRealChrome ? "real-chrome" : "browser";
    await api.post(`/api/${base}/${encodeURIComponent(id)}/stop`).catch(() => {});
  }
  if (stopRealChromeOrphans) {
    await api.post("/api/real-chrome/stop").catch(() => {});
  }
  setBrowserStatus("Ready");
  refreshSessionManager({ notify: false }).catch(() => {});
}

function postBrowserInput(payload) {
  // Capture the destination now: a queued gesture must never reach a new session.
  const id = browserSessionId;
  const base = realChromeActive ? "real-chrome" : "browser";
  if (!id) return Promise.resolve(null);
  const motion = payload.type === "move" || payload.type === "drag";
  const entry = { payload: { ...payload }, started: false };
  if (motion) {
    if (browserInputPendingMotion && !browserInputPendingMotion.started
      && browserInputPendingMotion.payload.type === payload.type) {
      browserInputPendingMotion.superseded = true;
    }
    browserInputPendingMotion = entry;
    browserInputPendingScroll = null;
  } else if (payload.type === "scroll") {
    const pending = browserInputPendingScroll;
    if (pending && !pending.started) {
      pending.payload.x = entry.payload.x;
      pending.payload.y = entry.payload.y;
      pending.payload.dx = Math.max(-2000, Math.min(2000, (Number(pending.payload.dx) || 0) + (Number(entry.payload.dx) || 0)));
      pending.payload.dy = Math.max(-2000, Math.min(2000, (Number(pending.payload.dy) || 0) + (Number(entry.payload.dy) || 0)));
      return pending.result;
    }
    browserInputPendingScroll = entry;
    browserInputPendingMotion = null;
  } else {
    browserInputPendingMotion = null;
    browserInputPendingScroll = null;
  }
  const result = browserInputQueue.then(async () => {
    entry.started = true;
    if (entry.superseded) return null;
    if (browserInputPendingMotion === entry) browserInputPendingMotion = null;
    if (browserInputPendingScroll === entry) browserInputPendingScroll = null;
    if (browserSessionId !== id || realChromeActive !== (base === "real-chrome")) return null;
    try {
      return await api.post(`/api/${base}/${encodeURIComponent(id)}/input`, entry.payload);
    } catch (err) {
      if (Date.now() - browserInputLastErrorAt > 2500) {
        browserInputLastErrorAt = Date.now();
        toast(err.message || "Browser input failed", true);
      }
      return null;
    }
  });
  entry.result = result;
  browserInputQueue = result.catch(() => null);
  return result;
}

function browserKeyboardInputMode(info = {}) {
  const type = String(info.type || "").toLowerCase();
  if (type === "search") return "search";
  if (type === "email") return "email";
  if (type === "url") return "url";
  if (type === "tel") return "tel";
  if (type === "number") return "decimal";
  return "text";
}

function hideBrowserKeyboard({ blur = true } = {}) {
  clearTimeout(browserKeyboardFocusTimer);
  browserKeyboardFocusTimer = null;
  browserKeyboardSyncing = false;
  browserKeyboardLastValue = "";
  const input = $("#browserKeyboardInput");
  if (!input) return;
  input.hidden = true;
  input.value = "";
  $("#screen")?.classList.remove("browser-keyboard-active");
  if (blur) input.blur();
}

function showBrowserKeyboard(info = {}) {
  const input = $("#browserKeyboardInput");
  if (!input || !browserInputActiveForScreen()) return;
  browserKeyboardSyncing = true;
  browserKeyboardLastValue = String(info.value || "");
  input.value = browserKeyboardLastValue;
  input.inputMode = browserKeyboardInputMode(info);
  if (Number.isFinite(info.maxLength) && info.maxLength > 0) input.maxLength = info.maxLength;
  else input.removeAttribute("maxlength");
  input.placeholder = info.placeholder || "Type here";
  input.hidden = false;
  $("#screen")?.classList.add("browser-keyboard-active");
  requestAnimationFrame(() => {
    input.focus({ preventScroll: true });
    try {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    } catch {}
    browserKeyboardSyncing = false;
  });
}

async function refreshBrowserKeyboardFocus() {
  if (!browserInputActiveForScreen()) {
    hideBrowserKeyboard();
    return;
  }
  const info = await postBrowserInput({ type: "focus-info" });
  if (info?.editable) showBrowserKeyboard(info);
  else hideBrowserKeyboard();
}

function queueBrowserKeyboardFocus(delay = 120) {
  clearTimeout(browserKeyboardFocusTimer);
  browserKeyboardFocusTimer = setTimeout(() => {
    browserKeyboardFocusTimer = null;
    refreshBrowserKeyboardFocus().catch(() => hideBrowserKeyboard());
  }, delay);
}

function syncBrowserKeyboardText() {
  const input = $("#browserKeyboardInput");
  if (!input || input.hidden || browserKeyboardSyncing) return;
  const value = input.value;
  if (value === browserKeyboardLastValue) return;
  browserKeyboardLastValue = value;
  void postBrowserInput({ type: "replace-text", text: value });
}

function browserStreamUrl(id) {
  return `/stream/browser/${encodeURIComponent(id)}?_=${Date.now()}`;
}

function realChromeStreamUrl(id) {
  return `/stream/real-chrome/${encodeURIComponent(id)}?_=${Date.now()}`;
}

async function applyBrowserSettingsNow() {
  if (!browserSessionId) return;
  const viewport = parseBrowserViewport();
  const fps = browserFpsValue();
  const quality = browserQualityValue();
  browserSettingsInFlight = true;
  try {
    const base = realChromeActive ? "/api/real-chrome" : "/api/browser";
    const session = await api.patch(`${base}/${encodeURIComponent(browserSessionId)}/settings`, {
      ...viewport,
      fps,
      quality,
    });
    browserViewport = { width: session.width || viewport.width, height: session.height || viewport.height };
    setBrowserStatus(session.title || session.url || "Browser running", "ok");
  } catch (err) {
    toast(err.message, true);
  } finally {
    browserSettingsInFlight = false;
    if (browserSettingsPending) {
      browserSettingsPending = false;
      queueBrowserSettingsUpdate();
    }
  }
}

function queueBrowserSettingsUpdate({ immediate = false } = {}) {
  browserFpsValue();
  browserQualityValue();
  if (!browserStreamActive || !browserSessionId) return;
  if (browserSettingsInFlight) {
    browserSettingsPending = true;
    return;
  }
  clearTimeout(browserSettingsTimer);
  browserSettingsTimer = setTimeout(() => {
    browserSettingsTimer = null;
    applyBrowserSettingsNow();
  }, immediate ? 0 : 120);
}

async function playBrowserStream() {
  scheduleMobilePlayerReveal();
  primeBrowserAudioFromGesture();
  const url = $("#browserUrl").value.trim();
  if (!url) {
    $("#browserUrl").focus();
    toast("Enter a website URL", true);
    return;
  }
  const viewport = parseBrowserViewport();
  const fps = browserFpsValue();
  const quality = browserQualityValue();
  setBrowserStatus("Starting browser...", "");
  await ensureBrowserAudioSourcesReady();
  await stopBrowserSession();
  resetBrowserZoom();
  const session = await api.post("/api/browser/start", { url, ...viewport, fps, quality });
  browserSessionId = session.id;
  browserViewport = { width: session.width || viewport.width, height: session.height || viewport.height };
  $("#browserUrl").value = session.url || url;
  replayFn = async () => {
    if (!browserSessionId) return;
    const audio = selectedBrowserAudio();
    const audioUrl = await browserAudioUrl(audio);
    playCompatStream({
      mjpegUrl: browserStreamUrl(browserSessionId),
      audioUrl,
    }, `Private browser: ${session.title || session.url || url}`, {
      live: true,
      browserStream: true,
      browserAudio: Boolean(audioUrl),
      browserPcm: isBrowserPcmUrl(audioUrl),
      looseAudioSync: false,
    });
    $("#screen").classList.add("browser-mode");
    setBrowserStreamActive(true);
    browserInputActive = true;
    renderBrowserInputUi();
  };
  if (isMobileMode()) setPlayerDropdownOpen(true);
  await replayFn();
  setBrowserStatus(session.title || session.url || "Browser running", "ok");
  refreshSessionManager({ notify: false }).catch(() => {});
  void recordBrowserHistory(session);
}

async function playRealChromeStream() {
  scheduleMobilePlayerReveal();
  primeBrowserAudioFromGesture();
  const viewport = parseBrowserViewport();
  const fps = browserFpsValue();
  const quality = browserQualityValue();
  const rawUrl = $("#browserUrl").value.trim();
  const startUrl = !rawUrl || /^https?:\/\/(www\.)?example\.com\/?$/i.test(rawUrl)
    ? "https://www.google.com/"
    : rawUrl;
  setBrowserStatus("Starting Real Chrome...", "");
  syncBrowserAudioControls();
  await stopBrowserSession({ stopRealChromeOrphans: true });
  resetBrowserZoom();
  const session = await api.post("/api/real-chrome/start", { url: startUrl, ...viewport, fps, quality });
  browserSessionId = session.id;
  realChromeActive = true;
  browserViewport = { width: session.width || viewport.width, height: session.height || viewport.height };
  $("#browserUrl").value = session.url || startUrl;
  replayFn = async () => {
    if (!browserSessionId) return;
    const audio = selectedBrowserAudio();
    const audioUrl = await browserAudioUrl(audio);
    playCompatStream({
      mjpegUrl: realChromeStreamUrl(browserSessionId),
      audioUrl,
    }, `Chrome: ${session.title || session.url || startUrl}`, {
      live: true,
      browserStream: true,
      browserAudio: Boolean(audioUrl),
      browserPcm: isBrowserPcmUrl(audioUrl),
      looseAudioSync: false,
    });
    $("#screen").classList.add("browser-mode");
    setBrowserStreamActive(true);
    browserInputActive = true;
    renderBrowserInputUi();
  };
  if (isMobileMode()) setPlayerDropdownOpen(true);
  await replayFn();
  setBrowserStatus(`Real Chrome running with persistent profile: ${session.profile || "dedicated profile"}`, "ok");
  refreshSessionManager({ notify: false }).catch(() => {});
  void recordBrowserHistory(session);
}

async function reloadBrowserStream() {
  if (!browserSessionId) {
    await playRealChromeStream();
    return;
  }
  if (realChromeActive) {
    const url = $("#browserUrl").value.trim();
    if (!url) return;
    setBrowserStatus("Loading in Real Chrome...", "");
    try {
      const session = await api.post(`/api/real-chrome/${encodeURIComponent(browserSessionId)}/navigate`, { url });
      $("#browserUrl").value = session.url || url;
      if (replayFn) await replayFn();
      setBrowserStatus(session.title || session.url || "Real Chrome running", "ok");
      refreshSessionManager({ notify: false }).catch(() => {});
      void recordBrowserHistory(session);
    } catch (err) {
      setBrowserStatus(err.message, "bad");
      toast(err.message, true);
    }
    return;
  }
  const url = $("#browserUrl").value.trim();
  if (!url) return;
  setBrowserStatus("Loading...", "");
  try {
    const session = await api.post(`/api/browser/${encodeURIComponent(browserSessionId)}/navigate`, { url });
    browserViewport = { width: session.width || browserViewport.width, height: session.height || browserViewport.height };
    $("#browserUrl").value = session.url || url;
    if (replayFn) await replayFn();
    setBrowserStatus(session.title || session.url || "Browser running", "ok");
    refreshSessionManager({ notify: false }).catch(() => {});
    void recordBrowserHistory(session);
  } catch (err) {
    setBrowserStatus(err.message, "bad");
    toast(err.message, true);
  }
}

function toggleBrowserInput() {
  if (!browserStreamActive || !browserSessionId) {
    toast("Start browser stream first", true);
    return;
  }
  browserInputActive = !browserInputActive;
  if (!browserInputActive) hideBrowserKeyboard();
  renderBrowserInputUi();
}

function toggleBrowserPlayerSettings() {
  if (!browserStreamActive || !browserSessionId) {
    toast("Start browser stream first", true);
    return;
  }
  browserSettingsOpen = !browserSettingsOpen;
  renderBrowserInputUi();
}

function openBrowser() {
  setMode("browser");
  renderBrowserInputUi();
  browserFpsValue();
  browserQualityValue();
  syncBrowserAudioControls();
  if (state.desktopSources?.audio?.length) renderBrowserAudioOptions(state.desktopSources);
  else loadBrowserAudioSources().catch((e) => {
    renderBrowserAudioOptions({ audio: [] });
    console.warn("browser audio probe failed:", e.message);
  });
  renderBrowserHistory();
  if (!state.browserHistoryLoaded) loadBrowserHistory().catch((e) => toast(e.message, true));
  refreshSessionManager({ notify: false }).catch(() => {});
  loadYoutubeAuthStatus().catch(() => renderYoutubeAuth());
  if (!$("#browserUrl").value.trim()) $("#browserUrl").value = "https://example.com";
}

function sourceName(id) {
  return ch.sources.find((s) => s.id === id)?.name || (id === "country:us" ? "United States (US)" : "Custom playlist");
}

function selectedSource() {
  return ch.sources.find((s) => s.id === ch.src) || null;
}

function sourceCountryMeta() {
  const src = selectedSource();
  const countryId = String(ch.src || "").match(/^country:([a-z]{2})$/i);
  const code = (src?.countryCode || countryId?.[1] || "").toString().toUpperCase();
  if (!code) return null;
  return {
    countryCode: code,
    countryName: cleanCountryName(src?.countryName || src?.name, code),
  };
}

function channelCategory(c) {
  return c.category || c.group || c.sourceCategory || "Other";
}

function channelCountryMeta(c) {
  const fromSource = sourceCountryMeta();
  if (fromSource) return fromSource;
  const raw = String(c.country || "").split(/[;,]/).map((part) => part.trim()).filter(Boolean)[0] || "";
  if (raw) {
    const code = raw.length <= 3 ? raw.toUpperCase() : "";
    return { countryCode: code || raw, countryName: code ? `Country ${code}` : raw };
  }
  return { countryCode: "CUSTOM", countryName: "Custom" };
}

function canonicalUrl(url) {
  return String(url || "").trim();
}

function canonicalCategory(category) {
  return String(category || "Other").trim().toLowerCase();
}

function displayCategory(category) {
  const parts = String(category || "Other").split(/[;/]/).map((part) => part.trim()).filter(Boolean);
  return parts[parts.length - 1] || "Other";
}

function savedChannelKey(c) {
  const country = channelCountryMeta(c);
  return {
    url: canonicalUrl(c.url),
    countryCode: String(country.countryCode || "").toUpperCase(),
    countryName: String(country.countryName || ""),
    category: canonicalCategory(channelCategory(c)),
  };
}

function itemSavedKey(playlist, item) {
  return {
    url: canonicalUrl(item.url),
    countryCode: String(item.meta?.countryCode || playlist.meta?.countryCode || "").toUpperCase(),
    countryName: String(item.meta?.countryName || playlist.meta?.countryName || ""),
    category: canonicalCategory(item.meta?.category || item.meta?.group || "Other"),
  };
}

function findSavedChannel(c) {
  const key = savedChannelKey(c);
  for (const playlist of state.playlists) {
    for (const item of playlist.items || []) {
      const existing = itemSavedKey(playlist, item);
      if (
        existing.url === key.url &&
        existing.category === key.category &&
        (existing.countryCode === key.countryCode || existing.countryName === key.countryName)
      ) {
        return { playlist, item };
      }
    }
  }
  return null;
}

function setChannelSaveState(row, c) {
  const addBtn = row.querySelector("[data-act='add']");
  if (!addBtn) return;
  const saved = findSavedChannel(c);
  row.classList.toggle("saved", Boolean(saved));
  addBtn.disabled = Boolean(saved);
  addBtn.classList.toggle("saved", Boolean(saved));
  addBtn.textContent = saved ? "Saved" : "+";
  addBtn.title = saved ? "Saved" : "Save to playlist";
  addBtn.setAttribute("aria-label", saved ? `Saved ${c.name}` : `Save ${c.name} to playlist`);
}

function refreshChannelSavedStates() {
  document.querySelectorAll("#chList .ch-row").forEach((row) => {
    try {
      const c = JSON.parse(decodeURIComponent(row.dataset.ch));
      setChannelSaveState(row, c);
    } catch {}
  });
}

function showSaveFeedback(playlist, category) {
  state.lastSavedPlaylistId = playlist.id;
  $("#chSaveMessage").textContent = `Saved to ${playlist.name} > ${displayCategory(category)}`;
  $("#chSaveFeedback").hidden = false;
}

function renderSourceMenu() {
  $("#chSourceBtn").textContent = sourceName(ch.src);
  const order = ["Countries", "Categories", "Catalog", "Custom"];
  const byGroup = ch.sources.reduce((acc, src) => {
    const group = src.group || "Catalog";
    if (!acc.has(group)) acc.set(group, []);
    acc.get(group).push(src);
    return acc;
  }, new Map());
  $("#chSourcePanel").innerHTML = order
    .filter((group) => byGroup.has(group))
    .map((group) => (
      `<div class="ch-menu-section">${esc(group)}</div>` +
      byGroup.get(group).map((s) => (
        `<button class="ch-menu-option ${s.id === ch.src ? "active" : ""}" type="button" role="option" data-value="${esc(s.id)}" aria-selected="${s.id === ch.src ? "true" : "false"}">${esc(s.name)}</button>`
      )).join("")
    )).join("");
}

function renderGroupMenu() {
  const label = ch.group || `All groups${ch.total ? ` (${ch.total})` : ""}`;
  $("#chGroupBtn").textContent = label;
  $("#chGroupPanel").innerHTML = `<button class="ch-menu-option ${ch.group ? "" : "active"}" type="button" role="option" data-value="" aria-selected="${ch.group ? "false" : "true"}">All groups${ch.total ? ` (${ch.total})` : ""}</button>` +
    ch.groups.map((g) => `<button class="ch-menu-option ${g === ch.group ? "active" : ""}" type="button" role="option" data-value="${esc(g)}" aria-selected="${g === ch.group ? "true" : "false"}">${esc(g)}</button>`).join("");
}

function toggleChannelMenu(kind) {
  const isSource = kind === "source";
  const btn = isSource ? $("#chSourceBtn") : $("#chGroupBtn");
  const panel = isSource ? $("#chSourcePanel") : $("#chGroupPanel");
  const otherBtn = isSource ? $("#chGroupBtn") : $("#chSourceBtn");
  const otherPanel = isSource ? $("#chGroupPanel") : $("#chSourcePanel");
  const nextOpen = panel.hidden;
  panel.hidden = !nextOpen;
  btn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
  otherPanel.hidden = true;
  otherBtn.setAttribute("aria-expanded", "false");
}

function closeChannelMenus() {
  $("#chSourcePanel").hidden = true;
  $("#chGroupPanel").hidden = true;
  $("#chSourceBtn").setAttribute("aria-expanded", "false");
  $("#chGroupBtn").setAttribute("aria-expanded", "false");
}

function selectChannelSource(src) {
  if (!src || src === ch.src) { closeChannelMenus(); return; }
  ch.src = src;
  localStorage.setItem(CHANNEL_SOURCE_KEY, ch.src);
  ch.group = "";
  ch.q = "";
  $("#chSearch").value = "";
  renderSourceMenu();
  renderGroupMenu();
  closeChannelMenus();
  loadChannels(true);
}

function selectChannelGroup(group) {
  ch.group = group || "";
  renderGroupMenu();
  closeChannelMenus();
  loadChannels(true);
}

async function loadChannelSources(autoLoad) {
  try {
    const sources = await api.get("/api/catalog");
    if (/^https?:\/\//i.test(ch.src) && !sources.some((s) => s.id === ch.src)) {
      sources.unshift({ id: ch.src, name: "Custom playlist", group: "Custom" });
    }
    if (!sources.some((s) => s.id === ch.src) && !/^https?:\/\//i.test(ch.src)) ch.src = "country:us";
    ch.sources = sources;
    renderSourceMenu();
    ch.sourcesLoaded = true;
    if (autoLoad) await loadChannels(true);
  } catch (e) { toast(e.message, true); }
}

// Open the Channels browser populated with a user-supplied M3U playlist URL.
async function openChannelsWithCustom(url) {
  revealChannels();
  if (!ch.sourcesLoaded) await loadChannelSources(false);
  if (!ch.sources.some((s) => s.id === url)) ch.sources.unshift({ id: url, name: "Custom playlist", group: "Custom" });
  localStorage.setItem(CHANNEL_SOURCE_KEY, url);
  ch.src = url; ch.group = ""; ch.q = ""; $("#chSearch").value = "";
  renderSourceMenu();
  renderGroupMenu();
  await loadChannels(true);
}

async function loadChannels(reset) {
  if (ch.loading) {
    if (reset) ch.pendingReset = true;
    return;
  }
  ch.loading = true;
  if (reset) { ch.offset = 0; $("#chList").innerHTML = `<div class="ch-empty">Loading channels…</div>`; }
  const request = { src: ch.src, q: ch.q, group: ch.group, offset: ch.offset };
  try {
    const qs = new URLSearchParams({ src: request.src, q: request.q, group: request.group, limit: ch.limit, offset: request.offset });
    const data = await api.get(`/api/catalog/channels?${qs}`);
    if (request.src !== ch.src || request.q !== ch.q || request.group !== ch.group) {
      ch.pendingReset = true;
      return;
    }
    ch.total = data.total;
    // populate group filter once per source load
    if (reset) {
      ch.groups = data.groups;
      renderGroupMenu();
    }
    renderChannels(data.channels, !reset);
    $("#chCount").textContent = `${Math.min(ch.offset + ch.limit, ch.total)} / ${ch.total}`;
    $("#chFoot").hidden = ch.offset + ch.limit >= ch.total;
  } catch (e) {
    $("#chList").innerHTML = `<div class="ch-empty">${esc(e.message)}<br><br>Check the Mac's internet connection.</div>`;
  } finally {
    ch.loading = false;
    if (ch.pendingReset) {
      ch.pendingReset = false;
      loadChannels(true);
    }
  }
}

function renderChannels(channels, append) {
  const list = $("#chList");
  if (!append) list.innerHTML = "";
  if (!channels.length && !append) { list.innerHTML = `<div class="ch-empty">No channels match.</div>`; return; }
  const html = channels.map((c) => {
    const saved = findSavedChannel(c);
    const logo = c.logo
      ? `<img class="logo" src="${esc(c.logo)}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'logo placeholder',textContent:'📺'}))" />`
      : `<div class="logo placeholder">📺</div>`;
    const payload = encodeURIComponent(JSON.stringify({
      name: c.name,
      url: c.url,
      group: c.group,
      category: c.category || c.group,
      country: c.country,
      sourceCategory: c.sourceCategory,
      logo: c.logo,
      userAgent: c.userAgent,
      referer: c.referer,
    }));
    return `<div class="ch-row${saved ? " saved" : ""}" data-ch="${payload}">
      ${logo}
      <div class="info"><div class="nm">${esc(c.name)}</div><div class="gp">${esc(c.group)}</div></div>
      <div class="acts">
        <button class="play" type="button" data-act="play" title="Play" aria-label="Play ${esc(c.name)}">▶</button>
        <button class="save-channel${saved ? " saved" : ""}" type="button" data-act="add" title="${saved ? "Saved" : "Save to playlist"}" aria-label="${saved ? "Saved" : "Save"} ${esc(c.name)}${saved ? "" : " to playlist"}" ${saved ? "disabled" : ""}>${saved ? "Saved" : "+"}</button>
      </div>
    </div>`;
  }).join("");
  list.insertAdjacentHTML("beforeend", html);
}

function channelStreamSrc(c) {
  const p = new URLSearchParams({ url: c.url, live: "1", height: $("#ctlHeight").value, fps: $("#ctlFps").value, quality: $("#ctlQuality").value });
  if (c.userAgent) p.set("ua", c.userAgent);
  if (c.referer) p.set("referer", c.referer);
  const a = new URLSearchParams({ url: c.url, live: "1", _: Date.now() });
  if (c.userAgent) a.set("ua", c.userAgent);
  if (c.referer) a.set("referer", c.referer);
  return {
    tsUrl: `/stream/ts/url?${p}`,
    mjpegUrl: `/stream/url?${p}`,
    audioUrl: `/stream/audio/url?${a}`,
  };
}

async function getOrCreateCountryChannelsPlaylist(c) {
  const country = channelCountryMeta(c);
  const countryKey = String(country.countryCode || country.countryName).toLowerCase();
  const playlistName = `${country.countryName} Channels`;
  const meta = { kind: "channel-country", countryCode: country.countryCode, countryName: country.countryName };
  let p = state.playlists.find((x) => (
    x.meta?.kind === "channel-country" &&
    String(x.meta?.countryCode || x.meta?.countryName).toLowerCase() === countryKey
  ));
  if (!p) p = state.playlists.find((x) => x.name.toLowerCase() === playlistName.toLowerCase());
  if (p && p.meta?.kind !== "channel-country") p = await api.patch(`/api/playlists/${p.id}`, { meta });
  if (!p) {
    p = await api.post("/api/playlists", {
      name: playlistName,
      meta,
    });
  }
  return { playlist: p, country };
}

// Channels event wiring
$("#chSourceBtn").onclick = () => toggleChannelMenu("source");
$("#chGroupBtn").onclick = () => toggleChannelMenu("group");
$("#chSourcePanel").onclick = (e) => {
  const opt = e.target.closest(".ch-menu-option");
  if (opt) selectChannelSource(opt.dataset.value);
};
$("#chGroupPanel").onclick = (e) => {
  const opt = e.target.closest(".ch-menu-option");
  if (opt) selectChannelGroup(opt.dataset.value);
};
document.addEventListener("click", (e) => {
  if (!e.target.closest(".ch-menu")) closeChannelMenus();
});
$("#chMore").onclick = () => { ch.offset += ch.limit; loadChannels(false); };
$("#chOpenSaved").onclick = () => openSavedPlaylist(state.lastSavedPlaylistId);
$("#browseSavedBtn").onclick = () => openSavedPlaylist(state.selectedPlaylistId || state.lastSavedPlaylistId);
$("#closeSavedDrawerBtn").onclick = closePlaylistDrawer;
$("#savedDrawerBackdrop").onclick = closePlaylistDrawer;
let chSearchTimer;
$("#chSearch").addEventListener("input", (e) => {
  clearTimeout(chSearchTimer);
  chSearchTimer = setTimeout(() => { ch.q = e.target.value.trim(); loadChannels(true); }, 350);
});
$("#ytSearchForm").addEventListener("submit", (e) => {
  e.preventDefault();
  performYoutubeSearch();
});
$("#chList").addEventListener("click", async (e) => {
  const row = e.target.closest(".ch-row"); if (!row) return;
  const c = JSON.parse(decodeURIComponent(row.dataset.ch));
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "add") {
    const addBtn = e.target.closest("[data-act='add']");
    const existing = findSavedChannel(c);
    if (existing) {
      setChannelSaveState(row, c);
      state.selectedPlaylistId = existing.playlist.id;
      showSaveFeedback(existing.playlist, channelCategory(c));
      return;
    }
    const originalText = addBtn.textContent;
    const originalTitle = addBtn.title;
    try {
      row.classList.remove("saved");
      row.classList.add("saving");
      addBtn.disabled = true;
      addBtn.classList.add("saving");
      addBtn.textContent = "Saving…";
      addBtn.title = "Saving";
      addBtn.setAttribute("aria-label", `Saving ${c.name}`);
      const { playlist: p, country } = await getOrCreateCountryChannelsPlaylist(c);
      const category = channelCategory(c);
      await api.post(`/api/playlists/${p.id}/items`, {
        type: "m3u8",
        url: c.url,
        title: c.name,
        meta: {
          userAgent: c.userAgent,
          referer: c.referer,
          logo: c.logo,
          group: category,
          category,
          countryCode: country.countryCode,
          countryName: country.countryName,
          source: sourceName(ch.src),
        },
      });
      state.selectedPlaylistId = p.id;
      await loadPlaylists();
      row.classList.remove("saving");
      addBtn.classList.remove("saving");
      setChannelSaveState(row, c);
      showSaveFeedback(p, category);
      toast(`Saved to ${p.name} > ${displayCategory(category)}`);
    } catch (err) {
      row.classList.remove("saving");
      addBtn.classList.remove("saving");
      addBtn.disabled = false;
      addBtn.textContent = originalText;
      addBtn.title = originalTitle;
      addBtn.setAttribute("aria-label", `Save ${c.name} to playlist`);
      toast(err.message, true);
    }
    return;
  }
  // default / play
  beginNewPlaybackQuality();
  state.playingItemId = null;
  state.youtubeSearchPlayingId = null;
  renderItems();
  renderYoutubeSearch();
  showAttemptedUrl(c.url);
  replayFn = () => playStream(channelStreamSrc(c), c.name, {
    isLive: true, seekable: false, liveUrl: c.url,
    liveUserAgent: c.userAgent || "", liveReferer: c.referer || "",
  });
  replayFn();
});

// ---- Event wiring ----
document.querySelectorAll('[data-mode="desktop"], #emptyDesktopBtn').forEach((entry) => {
  entry.hidden = !DESKTOP_FEATURE_VISIBLE;
  if (DESKTOP_FEATURE_VISIBLE) {
    entry.removeAttribute("aria-hidden");
    if ("disabled" in entry) entry.disabled = false;
  } else {
    entry.setAttribute("aria-hidden", "true");
    if ("disabled" in entry) entry.disabled = true;
  }
});
document.querySelectorAll('[data-mode="embed"], #emptyEmbedBtn').forEach((entry) => {
  entry.hidden = !EMBED_FEATURE_VISIBLE;
  if (EMBED_FEATURE_VISIBLE) {
    entry.removeAttribute("aria-hidden");
    if ("disabled" in entry) entry.disabled = false;
  } else {
    entry.setAttribute("aria-hidden", "true");
    if ("disabled" in entry) entry.disabled = true;
  }
});

$("#addPlaylistBtn").onclick = modalNewPlaylist;
$("#addItemBtn").onclick = modalAddItem;
$("#manageSavedBtn").onclick = () => setManageSaved(!state.manageSaved);
$("#ytSearchTab").onclick = () => setBrowseYoutubePanel("search");
$("#ytHistoryTab").onclick = () => setBrowseYoutubePanel("history");
$("#ytHistoryRefreshBtn").onclick = () => loadYoutubeHistory();
$("#ytHistoryClearBtn").onclick = () => clearYoutubeHistory();
document.querySelectorAll(".mode-tab").forEach((tab) => {
  tab.onclick = () => {
    if (tab.dataset.mode === "browse") openChannels();
    else if (tab.dataset.mode === "recommended") openRecommendations();
    else if (tab.dataset.mode === "desktop") openDesktop();
    else if (tab.dataset.mode === "browser") openBrowser();
    else if (tab.dataset.mode === "embed") openEmbed();
    else if (tab.dataset.mode === "library") openLegacyLibrary();
    else if (tab.dataset.mode === "audiobooks") void window.YTStreamerAudiobooks?.open();
    else if (tab.dataset.mode === "apne") window.location.assign("/apne/");
    else if (tab.dataset.mode === "retro") window.open("/retro-pc/", "_blank", "noopener");
    else if (tab.dataset.mode === "tesla") window.open("/tesla", "_blank", "noopener");
    else if (tab.dataset.mode === "money") window.open("/money", "_blank", "noopener");
    else setMode(tab.dataset.mode);
  };
});

window.YTStreamerAudiobookShell = {
  beginPlaybackIntent,
  get playbackIntent() { return mediaSelectionEpoch; },
  isPlaybackIntentCurrent(selection) { return selection === mediaSelectionEpoch; },
  open() {
    if (state.mode === "audiobooks") return;
    audiobookPreviousMode = state.mode;
    if (isScreenFullscreen()) void exitScreenFullscreen();
    setMode("audiobooks");
    $("#audiobooksHeading")?.focus();
  },
  back() {
    setMode(audiobookPreviousMode);
    (isMobileMode() ? $("#menuToggle") : $("#audiobooksTab"))?.focus();
  },
  claimPlayback() {
    if ($("#stopBtn").disabled && !screenIsPlaying()) return;
    audiobookClaimingPlayback = true;
    try { stopPlayback(); } finally { audiobookClaimingPlayback = false; }
  },
};
$("#menuToggle").onclick = () => setMobileNavOpen(!$("#modeTabs").classList.contains("open"));
document.addEventListener("click", (event) => {
  if (!event.target.closest(".topbar")) setMobileNavOpen(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("#modeTabs").classList.contains("open")) {
    setMobileNavOpen(false);
    $("#menuToggle").focus();
  }
});
$("#emptySavedBtn").onclick = () => openSavedPlaylist(state.selectedPlaylistId || state.lastSavedPlaylistId);
$("#emptyBrowseBtn").onclick = openChannels;
$("#emptyRecsBtn").onclick = openRecommendations;
$("#emptyDesktopBtn").onclick = openDesktop;
$("#emptyBrowserBtn").onclick = openBrowser;
$("#emptyEmbedBtn").onclick = openEmbed;
$("#emptyLibraryBtn").onclick = openLegacyLibrary;
$("#apneDailyRefreshBtn").onclick = () => loadApneDaily();
$("#apneManageShowsBtn").onclick = openApneManageShows;
bindTap($("#apneDailyList"), async (event) => {
  const button = event.target.closest("[data-act]");
  const card = event.target.closest("[data-show-id]");
  if (!button || !card) return;
  if (button.dataset.act === "edit-apne-name") {
    openApneRenameShow(card.dataset.showId);
  } else if (button.dataset.act === "apne-page-newer" || button.dataset.act === "apne-page-older") {
    const showId = card.dataset.showId;
    const current = Math.max(1, Number(state.apneDaily.pageByShow?.[showId] || 1));
    state.apneDaily.pageByShow[showId] = button.dataset.act === "apne-page-older"
      ? current + 1
      : Math.max(1, current - 1);
    renderApneDaily();
  } else if (button.dataset.act === "check-apne-source" || button.dataset.act === "check-latest-source") {
    const dateKey = button.dataset.act === "check-latest-source"
      ? state.apneDaily.shows.find(x => x.id === card.dataset.showId)?.episode?.dateKey : button.dataset.dateKey;
    if (dateKey) await checkApneSourceForTile(card.dataset.showId, dateKey, {force:true});
  } else if (button.dataset.act === "stream-apne" || button.dataset.act === "resume-apne") {
    const resume = button.dataset.act === "resume-apne";
    if (button.dataset.itemId) streamApneNativeItem(button.dataset.itemId, resume);
    else streamApneLiveEpisode(card.dataset.showId, button.dataset.dateKey, resume);
  } else if (button.dataset.act === "mark-apne-watched") {
    const showId = card.dataset.showId, dateKey = button.dataset.dateKey;
    if (!/^[a-z0-9-]{1,90}$/.test(showId || "") || !/^\d{4}-\d{2}-\d{2}(?:-e[1-9]\d{0,5})?$/.test(dateKey || "")) return;
    button.disabled = true;
    try {
      const result = await api.post("/api/apne/progress/" + encodeURIComponent(showId) + "/" + encodeURIComponent(dateKey) + "/mark-watched", {watched:button.dataset.watched === "true"});
      state.apneDaily.progressByKey[showId + ":" + dateKey] = result.progress;
      renderApneDaily();
    } catch (error) {
      button.disabled = false;
      toast(error.message, true);
    }
  }
  else if (button.dataset.act === "download") await startApneDailyDownload(card.dataset.showId);
  else if (button.dataset.act === "download-episode") await startApneEpisodeDownload(card.dataset.showId, button.dataset.dateKey);
  else if (button.dataset.act === "play-episode") {
    if (button.dataset.itemId) await playApneDailyItem(button.dataset.itemId);
  } else if (button.dataset.act === "play") {
    const show = state.apneDaily.shows.find((item) => item.id === card.dataset.showId);
    if (show?.itemId) await playApneDailyItem(show.itemId);
  }
});
$("#emptyPasteBtn").onclick = () => {
  setMode("watch");
  if (watchAccordion) setWatchSection("playback");
  setPlayerDropdownOpen(true);
  const input = $("#quickUrl");
  input.focus();
  input.select();
};
$("#desktopHomeBtn").onclick = () => setMode("watch");
$("#desktopRefreshBtn").onclick = () => loadDesktopSources().catch((e) => renderDesktopStatus({ error: e.message }));
$("#desktopStartBtn").onclick = playDesktopStream;
$("#desktopStopBtn").onclick = stopPlayback;
$("#desktopInputToggle").onclick = toggleDesktopInput;
$("#browserHomeBtn").onclick = () => setMode("watch");
$("#browserReloadBtn").onclick = reloadBrowserStream;
$("#browserStartBtn").onclick = () => playRealChromeStream().catch((e) => {
  setBrowserStatus(e.message, "bad");
  toast(e.message, true);
});
$("#browserStopBtn").onclick = stopPlayback;
$("#browserCleanupBtn").onclick = closeRemoteBrowserSessions;
$("#browserTouchToggle").onclick = toggleBrowserInput;
$("#browserSettingsBtn").onclick = toggleBrowserPlayerSettings;
$("#browserClosePopupBtn").onclick = (e) => {
  e.preventDefault();
  e.stopPropagation();
  closeRealChromePopup().catch(() => {});
};
$("#browserFps").addEventListener("input", () => {
  syncBrowserSettingsControls("main");
  queueBrowserSettingsUpdate();
});
$("#browserQuality").addEventListener("input", () => {
  syncBrowserSettingsControls("main");
  queueBrowserSettingsUpdate();
});
$("#browserViewport").addEventListener("change", () => {
  syncBrowserSettingsControls("main");
  queueBrowserSettingsUpdate({ immediate: true });
});
$("#browserAudioCapture").addEventListener("change", () => {
  setBrowserAudioCapture($("#browserAudioCapture").value);
  syncBrowserSettingsControls("main");
  reapplyBrowserAudioStream({ restreamVideo: true });
});
$("#browserAudio").addEventListener("change", () => {
  syncBrowserSettingsControls("main");
  selectedBrowserAudio();
  reapplyBrowserAudioStream({ restreamVideo: true });
});
$("#browserAudioFormat").addEventListener("click", (e) => handleBrowserAudioFormatClick(e, "main"));
$("#browserAudioQuality").addEventListener("click", (e) => handleBrowserAudioQualityClick(e, "main"));
$("#browserPlayerFps").addEventListener("input", () => {
  syncBrowserSettingsControls("player");
  queueBrowserSettingsUpdate();
});
$("#browserPlayerQuality").addEventListener("input", () => {
  syncBrowserSettingsControls("player");
  queueBrowserSettingsUpdate();
});
$("#browserPlayerViewport").addEventListener("change", () => {
  syncBrowserSettingsControls("player");
  queueBrowserSettingsUpdate({ immediate: true });
});
$("#browserPlayerAudioCapture").addEventListener("change", () => {
  setBrowserAudioCapture($("#browserPlayerAudioCapture").value);
  syncBrowserSettingsControls("player");
  reapplyBrowserAudioStream({ restreamVideo: true });
});
$("#browserPlayerAudio").addEventListener("change", () => {
  syncBrowserSettingsControls("player");
  selectedBrowserAudio();
  reapplyBrowserAudioStream({ restreamVideo: true });
});
$("#browserPlayerAudioFormat").addEventListener("click", (e) => handleBrowserAudioFormatClick(e, "player"));
$("#browserPlayerAudioQuality").addEventListener("click", (e) => handleBrowserAudioQualityClick(e, "player"));
$("#browserHistoryList").onclick = handleBrowserHistoryClick;
$("#browserHistoryClearBtn").onclick = clearBrowserHistory;
$("#browserSessionList").onclick = closeBrowserSessionFromList;
$("#browserPlayerHistoryList")?.addEventListener("click", handleBrowserHistoryClick);
$("#browserPlayerHistoryClearBtn")?.addEventListener("click", clearBrowserHistory);
$("#browserUrl").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  playRealChromeStream().catch((err) => {
    setBrowserStatus(err.message, "bad");
    toast(err.message, true);
  });
});
$("#embedHomeBtn").onclick = () => setMode("watch");
$("#embedLoadBtn").onclick = loadEmbedFromInput;
$("#embedSaveBtn").onclick = saveEmbedFromInput;
$("#embedSavedList").onclick = handleSavedEmbedClick;
$("#embedClearBtn").onclick = () => {
  $("#embedCodeInput").value = "";
  $("#embedStatus").textContent = "";
  stopPlayback();
  setMode("embed");
  $("#embedCodeInput").focus();
};
$("#embedCodeInput").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  loadEmbedFromInput();
});
$("#playerHomeBtn").onclick = () => setMode("watch");
$("#playerDropdownBtn").onclick = () => setPlayerDropdownOpen($(".player")?.classList.contains("player-collapsed"));
$("#desktopInputBtn").onclick = toggleDesktopInput;
$("#browserInputBtn").onclick = toggleBrowserInput;
$("#browserKeyboardInput").addEventListener("input", syncBrowserKeyboardText);
$("#browserKeyboardInput").addEventListener("keydown", (e) => {
  if (!browserInputActiveForScreen()) return;
  if (e.key === "Enter") {
    e.preventDefault();
    syncBrowserKeyboardText();
    void postBrowserInput({ type: "key", key: "Enter" });
    hideBrowserKeyboard({ blur: true });
  } else if (e.key === "Escape") {
    e.preventDefault();
    void postBrowserInput({ type: "key", key: "Escape" });
    hideBrowserKeyboard({ blur: true });
  }
});
$("#browserKeyboardInput").addEventListener("blur", () => {
  if (!browserStreamActive) hideBrowserKeyboard({ blur: false });
});
$("#desktopZoomOutBtn").onclick = () => setDesktopZoom(desktopZoom.scale - DESKTOP_ZOOM_STEP);
$("#desktopZoomResetBtn").onclick = resetDesktopZoom;
$("#desktopZoomInBtn").onclick = () => setDesktopZoom(desktopZoom.scale + DESKTOP_ZOOM_STEP);
document.querySelectorAll("[data-desktop-preset]").forEach((btn) => {
  btn.onclick = () => applyDesktopPreset(btn.dataset.desktopPreset);
});
["#desktopHeight", "#desktopFps", "#desktopQuality", "#desktopAudio"].forEach((sel) => {
  $(sel).addEventListener("change", reapplyDesktopControls);
  $(sel).addEventListener("input", reapplyDesktopControls);
});
$("#streamSettingsBtn").onclick = () => {
  const panel = $("#streamSettingsPanel");
  const nextOpen = panel.hidden;
  panel.hidden = !nextOpen;
  $("#streamSettingsBtn").setAttribute("aria-expanded", nextOpen ? "true" : "false");
};
function handleStreamProfileClick(e) {
  const btn = e.target.closest("[data-stream-profile]");
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  requestQualityProfile(btn.dataset.streamProfile);
  if (e.currentTarget?.id === "playerQualityPresets") {
    setPlayerQualityPanelOpen(false);
    if (isMobileMode()) requestAnimationFrame(() => $("#screen")?.scrollIntoView({ block: "start", behavior: "auto" }));
  }
}

$("#qualityQuick").addEventListener("click", handleStreamProfileClick);
$("#playerQualityPresets").addEventListener("click", handleStreamProfileClick);
$("#heightOptions").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-height]");
  if (!btn || $("#ctlHeight").value === btn.dataset.height) return;
  $("#ctlHeight").value = btn.dataset.height;
  reapplyControls();
});
$("#qualityOptions").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-quality-value]");
  if (!btn || $("#ctlQuality").value === btn.dataset.qualityValue) return;
  $("#ctlQuality").value = btn.dataset.qualityValue;
  reapplyControls();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (expandedFromTeslaMon && !e.defaultPrevented) {
    e.preventDefault();
    void exitScreenFullscreen();
  } else if (state.downloadsDrawerOpen) setDownloadsDrawerOpen(false);
  else if (state.savedDrawerOpen) closePlaylistDrawer();
  else if (state.mode !== "watch") setPlayerDropdownOpen(true);
});
$("#restartMenuBtn").onclick = openRestartChooser;
$("#stopBtn").onclick = stopPlayback;
$("#autoplayBtn").onclick = () => setAutoplayEnabled(!autoplayEnabled);
$("#restreamBtn").onclick = restreamPlayback;
$("#fullscreenBtn").onclick = toggleScreenFullscreen;
$("#playerQualityBtn").onclick = () => {
  if (isScreenFullscreen()) exitScreenFullscreen();
  setPlayerQualityPanelOpen($("#playerQualityPanel").hidden);
  if (!$("#playerQualityPanel").hidden && isMobileMode()) {
    $("#playerQualityPanel").scrollIntoView({ block: "nearest", behavior: "auto" });
  }
};
$("#playerQualityCloseBtn").onclick = () => setPlayerQualityPanelOpen(false);
$("#playerRetryAudioBtn").onclick = () => {
  const repair = activeCompat?.repairAudio;
  if (typeof repair !== "function") return;
  // A user gesture supersedes a queued automatic retry and is the only way to
  // satisfy browsers that returned NotAllowedError.
  playbackRecovery?.hold();
  void repair({ manual: true }).catch((error) => {
    toast("Audio retry failed: " + (error?.message || "unavailable"), true);
  });
};
$("#streamLowerBtn").onclick = () => {
  if (!replayFn || !lowerPlaybackSettings()) return;
  playbackRecovery?.reset();
  const resumeAt = streamSeek.seekable ? streamReplayTime() : undefined;
  toast("Switching to " + currentSettingsLabel());
  replayFn(resumeAt);
};
$("#slowBufferApplyBtn").onclick = applySlowBufferSuggestion;
$("#slowBufferDismissBtn").onclick = () => {
  reportPlaybackEvent("slow_buffer_suggestion_dismissed", { streamUrl: activeCompat?.mjpegUrl || "", stats: activeCompat?.bufferedPlayer?.getStats?.() });
  hideSlowBufferSuggestion();
};
$("#slowBufferStopBtn").onclick = stopSlowBufferSuggestions;
$("#legacyRefreshBtn").onclick = async () => {
  try {
    await loadLegacyLibrary();
    await loadLegacyPlaylists();
  } catch (e) {
    toast(e.message, true);
  }
};
$("#openDownloadsDrawerBtn").onclick = async () => {
  try {
    await loadPlaylists();
    await loadLegacyLibrary();
  } catch (e) {
    toast(e.message, true);
  }
  setDownloadsDrawerOpen(true);
};
$("#closeDownloadsDrawerBtn").onclick = () => setDownloadsDrawerOpen(false);
$("#downloadsDrawerBackdrop").onclick = () => setDownloadsDrawerOpen(false);
$("#legacyProbeBtn").onclick = probeLegacyFormats;
$("#legacyDownloadBtn").onclick = startLegacyDownload;
$("#legacyPlaylistSelect").onchange = async (e) => {
  state.selectedLegacyPlaylistId = e.target.value;
  renderLegacyPlaylists();
  await loadSelectedLegacyPlaylistVideos();
};
$("#legacyAddPlaylistBtn").onclick = async () => {
  const url = prompt("YouTube playlist URL:");
  if (!url) return;
  try {
    const playlist = await api.post("/api/legacy-library/playlists", { url });
    state.selectedLegacyPlaylistId = playlist.id;
    await loadLegacyPlaylists();
    toast("Playlist added");
  } catch (e) {
    toast(e.message, true);
  }
};
$("#legacyDeletePlaylistBtn").onclick = async () => {
  const playlist = selectedLegacyPlaylist();
  if (!playlist || playlist.builtin) return;
  if (!confirm(`Delete playlist "${playlist.name || playlist.url}"?`)) return;
  try {
    await api.del(`/api/legacy-library/playlists/${encodeURIComponent(playlist.id)}`);
    state.selectedLegacyPlaylistId = null;
    await loadLegacyPlaylists();
    toast("Playlist deleted");
  } catch (e) {
    toast(e.message, true);
  }
};
$("#ytConnectBtn").onclick = connectYoutube;
async function copyYoutubePairingUrl(inputSelector) {
  const input = $(inputSelector);
  if (!input) return;
  input.value = youtubeAuthStartUrl();
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
    toast("Authorization link copied");
  } catch {
    toast("Select and copy the link", true);
  }
}
function openYoutubePairingHere() {
  location.href = youtubeAuthStartUrl();
}
function cancelYoutubePairing() {
  stopYoutubePairingPoll();
  setYoutubePairingVisible(false);
  renderYoutubeAuth();
}
$("#ytCopyPairingBtn").onclick = () => copyYoutubePairingUrl("#ytPairingUrl");
$("#ytOpenPairingBtn").onclick = openYoutubePairingHere;
$("#ytCancelPairingBtn").onclick = cancelYoutubePairing;
$("#ytDisconnectBtn").onclick = disconnectYoutube;
$("#ytRefreshBtn").onclick = loadRecommendations;
$("#ytCategoryBtn").onclick = toggleRecommendationCategoryMenu;
$("#ytCategoryPanel").onclick = (e) => {
  const opt = e.target.closest(".ch-menu-option");
  if (opt) selectRecommendationCategory(opt.dataset.value);
};
document.addEventListener("click", (e) => {
  if (!e.target.closest("#ytCategoryMenu")) closeRecommendationCategoryMenu();
});
$("#ytMoreRecommendations").onclick = () => {
  state.recommendationVisibleCount += RECOMMENDATION_PAGE_SIZE;
  renderRecommendations();
};
window.addEventListener("message", async (event) => {
  if (event.origin !== location.origin || event.data?.type !== "ytstreamer-youtube-connected") return;
  await loadYoutubeAuthStatus().catch(() => {});
  if (state.youtubeAuth?.connected) await loadRecommendations();
});
$("#streamBackBtn").onclick = () => seekStreamTo(getStreamCurrentTime() - 10);
$("#streamForwardBtn").onclick = () => seekStreamTo(getStreamCurrentTime() + 10);
const seekTrack = $("#streamSeekTrack");
function streamSeekTimeAt(clientX) {
  const rect = seekTrack.getBoundingClientRect();
  return streamSeek.duration * Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
}
seekTrack.addEventListener("pointerenter", (e) => {
  if (e.pointerType === "mouse" && !seekPreview.dragging && streamSeek.seekable)
    showStreamSeekPreview(streamSeekTimeAt(e.clientX), e.clientX);
});
seekTrack.addEventListener("pointermove", (e) => {
  if (e.pointerType === "mouse" && !seekPreview.dragging && streamSeek.seekable)
    showStreamSeekPreview(streamSeekTimeAt(e.clientX), e.clientX);
});
seekTrack.addEventListener("pointerleave", () => {
  if (!seekPreview.dragging) hideStreamSeekPreview();
});
seekTrack.addEventListener("pointerdown", (e) => {
  if (!streamSeek.seekable || seekPreview.dragging) return;
  e.preventDefault();
  e.stopPropagation();
  seekPreview.dragging = true;
  beginScreenControlInteraction();
  clearInterval(streamSeek.timer);
  streamSeek.timer = null;
  const preview = (clientX) => {
    const time = streamSeekTimeAt(clientX);
    updateStreamSeekUi(time);
    showStreamSeekPreview(time, clientX);
    return time;
  };
  let target = preview(e.clientX);
  const pointerId = e.pointerId;
  const move = (ev) => { if (ev.pointerId === pointerId) target = preview(ev.clientX); };
  const finish = (commit) => {
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", up);
    document.removeEventListener("pointercancel", cancel);
    window.removeEventListener("blur", blur);
    seekPreview.dragging = false;
    hideStreamSeekPreview();
    if (commit) seekStreamTo(target);
    else if (streamSeek.seekable && $("#screen").classList.contains("playing")) startStreamSeekTimer();
    else updateStreamSeekUi();
    endScreenControlInteraction();
  };
  const up = (ev) => { if (ev.pointerId === pointerId) finish(true); };
  const cancel = (ev) => { if (ev.pointerId === pointerId) finish(false); };
  const blur = () => finish(false);
  window.addEventListener("blur", blur);
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", up);
  document.addEventListener("pointercancel", cancel);
});
$("#streamSeekTrack").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") { e.preventDefault(); seekStreamTo(getStreamCurrentTime() - 10); }
  if (e.key === "ArrowRight") { e.preventDefault(); seekStreamTo(getStreamCurrentTime() + 10); }
});
const videoControlsOverlay = $("#videoControlsOverlay");
videoControlsOverlay.addEventListener("pointerdown", (e) => {
  e.stopPropagation();
  beginScreenControlInteraction();
});
videoControlsOverlay.addEventListener("pointerup", (e) => {
  if (!e.target.closest(".stream-seek-track")) endScreenControlInteraction();
});
videoControlsOverlay.addEventListener("pointercancel", endScreenControlInteraction);
document.addEventListener("pointerup", () => {
  if ($("#screen").classList.contains("controls-interacting")) endScreenControlInteraction();
});
document.addEventListener("pointercancel", () => {
  if ($("#screen").classList.contains("controls-interacting")) endScreenControlInteraction();
});
videoControlsOverlay.addEventListener("focusin", () => showFullscreenOverlays());
// Inert controls may lose focus when hidden. Focus loss is not user activity.
window.addEventListener("blur", () => {
  if ($("#screen").classList.contains("controls-interacting")) endScreenControlInteraction();
});
videoControlsOverlay.addEventListener("lostpointercapture", () => {
  if (!seekPreview.dragging && $("#screen").classList.contains("controls-interacting")) endScreenControlInteraction();
});
const playerQualityPanel = $("#playerQualityPanel");
for (const event of ["pointerdown", "focusin", "keydown", "click"]) {
  playerQualityPanel.addEventListener(event, () => showFullscreenOverlays({ withProgress: false }));
}
playerQualityPanel.addEventListener("pointermove", (e) => {
  if (e.pointerType === "mouse") showFullscreenOverlays({ withProgress: false });
});
$("#muteBtn").onclick = () => {
  const a = $("#audio");
  const bufferedPlayer = activeCompat?.bufferedPlayer;
  if (bufferedPlayer) {
    if (!playbackPaused && soundOn && activeCompat?.audioUrl && bufferedPlayer.getStats?.().state === "autoplay-blocked") {
      bufferedPlayer.retryFromGesture();
      return;
    }
    const resumeAt = getStreamCurrentTime();
    const localTime = bufferedPlayer.currentTime();
    soundOn = !soundOn;
    renderMuteButton();
    a.muted = !soundOn;
    if (!soundOn) {
      bufferedPlayer.setAudioDisabled(true, localTime);
      return;
    }
    if (!playbackPaused && replayFn) {
      const result = replayFn(resumeAt);
      if (result?.catch) result.catch((error) => toast(error.message, true));
    }
    return;
  }
  if (!playbackPaused && soundOn && activeCompat?.audioUrl && a.paused) {
    startCompatAudio(true);
    return;
  }
  if ($("#screen")?.classList.contains("cyberdash-mode") && cyberdashPlayer?.isActive?.()) {
    soundOn = !soundOn;
    renderMuteButton();
    cyberdashPlayer.setMuted(!soundOn);
    return;
  }
  soundOn = !soundOn;
  renderMuteButton();
  cyberdashPlayer?.setMuted?.(!soundOn);
  const v = $("#video");
  v.muted = !soundOn;
  a.muted = !soundOn;
  if (!soundOn) {
    try { a.pause(); } catch {}
    destroyBrowserPcmAudio();
    a.removeAttribute("src");
    try { a.load(); } catch {}
  }
  if (soundOn && !playbackPaused) v.play().catch(() => {});
  if (soundOn && !playbackPaused && activeCompat?.audioUrl) startCompatAudio(true);
};
$("#pauseBtn").onclick = togglePlaybackPause;
// Check actual image decoding, not just the browser version/UA. Tesla's
// Chromium may lag desktop Chrome, so a libjxl-capable server isn't enough.
async function browserSupportsExperimentalJxl() {
  try {
    const bytes = Uint8Array.from(atob(JXL_PROBE_FIXTURE), (character) => character.charCodeAt(0));
    const blob = new Blob([bytes], { type: "image/jxl" });
    if (typeof createImageBitmap === "function") {
      try {
        const bitmap = await createImageBitmap(blob);
        try { if (bitmap.width === 64 && bitmap.height === 64) return true; }
        finally { bitmap.close?.(); }
      } catch {
        // Continue to <img>; WebKit can support JXL there but not via ImageBitmap.
      }
    }
    if (!window.Image || !URL.createObjectURL) return false;
    const imageUrl = URL.createObjectURL(blob);
    try {
      const image = await new Promise((resolve, reject) => {
        const value = new Image();
        value.onload = () => resolve(value);
        value.onerror = () => reject(new Error("JXL image decode failed"));
        value.src = imageUrl;
      });
      return image.naturalWidth === 64 && image.naturalHeight === 64;
    } finally {
      URL.revokeObjectURL(imageUrl);
    }
  } catch {
    return false;
  }
}

$("#playbackMethodToggle")?.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-playback-method]");
  if (!button) return;
  const next = button.dataset.playbackMethod;
  if (!["mjpeg", "webcodecs", "jxl"].includes(next)) return;
  const ticket = ++jxlModeSelectionTicket; // cancel any pending async probe
  if (next === youtubePlaybackMethod) return;
  let candidate = null;
  if (next === "jxl") {
    try {
      if (!bufferedMjpegSupported()) throw new Error("Buffered canvas streaming is unavailable in this browser");
      if (!await browserSupportsExperimentalJxl()) {
        if (typeof Worker !== "function" || typeof WebAssembly !== "object") {
          throw new Error("Browser has neither native JPEG XL nor WebAssembly workers");
        }
        // No decoder/worker/module is imported or started for ordinary playback.
        const { createExperimentalJxlDecoder } = await import("/experimental/jxl-wasm/decoder-client.mjs");
        candidate = createExperimentalJxlDecoder({ maxPending: 4, timeoutMs: 5000 });
        const bytes = Uint8Array.from(atob(JXL_PROBE_FIXTURE), (character) => character.charCodeAt(0));
        const result = await candidate.decode(new Blob([bytes], { type: "image/jxl" }));
        if (result.width !== 64 || result.height !== 64) throw new Error("JXL WASM capability test failed");
        result.release();
        // Warm decode of a representative 480p JXL frame, not the tiny 64px
        // capability fixture. Only faster browsers opt into 15 FPS; slower
        // Tesla Chromium remains at the known 12 FPS profile.
        candidate.profile = { fps: 12, height: 480 };
        try {
          const sampleResponse = await fetch("/experimental/jxl-wasm/480p-probe.jxl", { cache: "force-cache" });
          if (sampleResponse.ok) {
            const sample = await sampleResponse.blob();
            const warm = await candidate.decode(sample);
            warm.release();
            const started = performance.now();
            const measured = await candidate.decode(sample);
            measured.release();
            const elapsedMs = performance.now() - started;
            if (elapsedMs <= 48) candidate.profile.fps = 15;
            candidate.profile.probeMs = Math.round(elapsedMs);
          }
        } catch {
          // The experimental 15 FPS probe is optional, not a prerequisite for
          // proven JXL WASM 12 FPS availability.
        }
      }
      const response = await fetch("/api/experimental/jxl", { cache: "no-store" });
      if (!response.ok) throw new Error("Could not check JPEG XL encoder");
      const status = await response.json();
      if (!status.available) throw new Error(status.reason || "JPEG XL encoder unavailable");
      if (ticket !== jxlModeSelectionTicket) { candidate?.close(); return; }
    } catch (error) {
      candidate?.close();
      if (ticket === jxlModeSelectionTicket) toast(error.message || "JPEG XL unavailable", true);
      return;
    }
  }
  if (ticket !== jxlModeSelectionTicket) { candidate?.close(); return; }
  releaseJxlWasmDecoder();
  jxlWasmDecoder = candidate;
  const resumeAt = streamSeek.seekable ? streamReplayTime() : 0;
  const restorePause = playbackPaused;
  const beforeAttempt = streamAttempt;
  cancelAutoQualityTransition();
  youtubePlaybackMethod = next;
  // Explicit opt-in only: a reload cannot silently re-enable experimental JXL.
  if (next === "jxl") localStorage.removeItem(YOUTUBE_PLAYBACK_METHOD_KEY);
  else localStorage.setItem(YOUTUBE_PLAYBACK_METHOD_KEY, youtubePlaybackMethod);
  renderYoutubePlaybackMethod();
  if (activeYoutubeSourceUrl && replayFn) {
    pendingPlaybackMethodRestore = restorePause
      ? { minAttempt: beforeAttempt + 1, replay: replayFn }
      : null;
    const result = replayFn(resumeAt);
    if (result?.catch) result.catch((error) => toast(error.message, true));
  } else {
    toast(next === "jxl" ? (candidate ? `JXL WebAssembly experiment · 480p / ${candidate.profile?.fps || 12} FPS cap` : "JPEG XL experiment · capped at 12 FPS")
      : (next === "webcodecs" ? "WebCodecs selected for YouTube" : "MJPEG selected for YouTube"));
  }
});
$("#bufferLabToggle")?.addEventListener("change", (event) => {
  bufferLabEnabled = Boolean(event.target.checked);
  try {
    if (bufferLabEnabled) localStorage.setItem(BUFFER_LAB_FLAG_KEY, "1");
    else localStorage.removeItem(BUFFER_LAB_FLAG_KEY);
  } catch {}
  renderBufferLabToggle();
  // Switching a transport's buffer policy requires a new encoder session. Do
  // not touch any live session until this explicit user toggle is changed.
  if (youtubePlaybackMethod === "webcodecs" && activeYoutubeSourceUrl && replayFn) {
    const resumeAt = streamSeek.seekable ? streamReplayTime() : 0;
    const wasPaused = playbackPaused;
    const beforeAttempt = streamAttempt;
    cancelAutoQualityTransition();
    if (wasPaused) pendingPlaybackMethodRestore = { minAttempt: beforeAttempt + 1, replay: replayFn };
    const result = replayFn(resumeAt);
    if (result?.catch) result.catch((error) => toast(error.message, true));
  } else {
    toast(bufferLabEnabled ? "Buffer Lab enabled for next WebCodecs video" : "Standard buffering selected");
  }
});
$("#playbackSpeedSelect")?.addEventListener("change", (event) => {
  const requested = Number(event.target.value);
  const next = YOUTUBE_PLAYBACK_RATES.includes(requested) ? requested : 1;
  if (next === youtubePlaybackRate) return;
  const resumeAt = streamSeek.seekable ? streamReplayTime() : 0;
  const restorePause = playbackPaused;
  const beforeAttempt = streamAttempt;
  cancelAutoQualityTransition();
  youtubePlaybackRate = next;
  localStorage.setItem(YOUTUBE_PLAYBACK_RATE_KEY, String(youtubePlaybackRate));
  renderYoutubePlaybackRate();

  if (youtubePlaybackMethod !== "webcodecs") {
    toast("Speed control is available with WebCodecs");
    return;
  }
  if (activeYoutubeSourceUrl && replayFn) {
    pendingPlaybackMethodRestore = restorePause
      ? { minAttempt: beforeAttempt + 1, replay: replayFn }
      : null;
    toast("Switching to " + youtubePlaybackRate + "×…");
    const result = replayFn(resumeAt);
    if (result?.catch) result.catch((error) => toast(error.message, true));
  } else {
    toast("Speed " + youtubePlaybackRate + "× selected");
  }
});
renderYoutubePlaybackMethod();
void ensureCyberdashModule().catch(() => {});

bindTap($("#playlistList"), async (e) => {
  const li = e.target.closest("li"); if (!li) return;
  const id = li.dataset.id;
  if (!id) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  const p = state.playlists.find((x) => x.id === id);
  if (act === "rename") return modalRename(p);
  if (act === "delPlaylist") {
    if (!confirm(`Delete playlist “${p.name}” and its ${p.items.length} items?`)) return;
    try { await api.del(`/api/playlists/${id}`); if (state.selectedPlaylistId === id) state.selectedPlaylistId = null; await loadPlaylists(); }
    catch (err) { toast(err.message, true); }
    return;
  }
  selectPlaylist(id);
});

bindTap($("#itemList"), async (e) => {
  const li = e.target.closest("li"); if (!li) return;
  const id = li.dataset.id;
  if (!id) return;
  const p = currentPlaylist(); if (!p) return;
  const item = p.items.find((i) => i.id === id);
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "delItem") {
    try { await api.del(`/api/playlists/${p.id}/items/${id}`); if (state.playingItemId === id) stopPlayback(); await loadPlaylists(); }
    catch (err) { toast(err.message, true); }
    return;
  }
  if (item) {
    closePlaylistDrawer();
    if (isMobileMode()) setPlayerDropdownOpen(true);
    playItem(item);
  }
});

bindTap($("#legacyList"), async (e) => {
  const row = e.target.closest(".legacy-item");
  if (!row) return;
  const localId = row.dataset.localId;
  if (localId) {
    const item = downloadedLocalItems().find((entry) => entry.id === localId);
    if (!item) return;
    setDownloadsDrawerOpen(false);
    await playItem(item);
    return;
  }
  const item = state.legacyItems.find((x) => x.id === row.dataset.id);
  if (!item) return;
  const act = e.target.closest("[data-act]")?.dataset.act || "play";
  if (act === "prepare-cdn") {
    await prepareLegacyCdn(item);
    return;
  }
  if (act === "delete") {
    if (!confirm(`Delete "${item.title}" from the processed library?`)) return;
    try {
      await api.del(`/api/legacy-library/${encodeURIComponent(item.id)}`);
      if (state.legacyPlayingId === item.id) stopPlayback();
      await loadLegacyLibrary();
    } catch (err) {
      toast(err.message, true);
    }
    return;
  }
  playLegacyItem(item);
});

bindTap($("#legacyPlaylistVideos"), async (e) => {
  const row = e.target.closest(".legacy-playlist-row");
  if (!row) return;
  const video = state.legacyPlaylistVideos.find((entry) => entry.id === row.dataset.videoId);
  if (!video) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "stream-video") {
    await streamLegacyPlaylistVideo(video);
    return;
  }
  if (act === "download-video") {
    await startLegacyDownloadForUrl(video.url);
  }
});

bindTap($("#ytRecommendationList"), async (e) => {
  const row = e.target.closest(".recommendation-row");
  if (!row) return;
  const item = state.recommendations.find((entry) => entry.id === row.dataset.videoId);
  if (!item) return;
  const act = e.target.closest("[data-act]")?.dataset.act || "stream-rec";
  if (act === "download-rec") {
    await downloadRecommendation(item);
    return;
  }
  await streamRecommendation(item);
});

bindTap($("#ytSearchResults"), async (e) => {
  const row = e.target.closest(".yt-search-row");
  if (!row) return;
  const item = state.youtubeSearchResults.find((entry) => entry.id === row.dataset.videoId);
  if (!item) return;
  const act = e.target.closest("[data-act]")?.dataset.act || "stream-search";
  if (act === "download-search") {
    await downloadYoutubeSearchResult(item);
    return;
  }
  await streamYoutubeSearchResult(item, null, { restart: act === "restart-search" });
});

bindTap($("#ytHistoryResults"), async (e) => {
  const row = e.target.closest(".yt-search-row");
  if (!row) return;
  const item = state.youtubeHistory.find((entry) => entry.id === row.dataset.videoId);
  if (!item) return;
  const act = e.target.closest("[data-act]")?.dataset.act || "stream-history";
  if (act === "download-history") {
    await downloadYoutubeSearchResult(item);
    return;
  }
  if (act === "remove-history") {
    await removeYoutubeHistoryItem(item);
    return;
  }
  await streamYoutubeHistoryItem(item, { restart: act === "restart-history" });
});

function desktopInputActiveForScreen() {
  return Boolean(desktopStreamActive && desktopInputActive && desktopInputReady());
}

function browserInputActiveForScreen() {
  return Boolean(browserStreamActive && browserInputActive && browserSessionId);
}

function activeScreenMediaElement() {
  const screen = $("#screen");
  if (screen.classList.contains("video-mode")) return $("#video");
  if (screen.classList.contains("mjpeg-mode")) return $("#mjpeg");
  if (screen.classList.contains("mjpeg-buffered-mode")) return $("#mjpegCanvas");
  return null;
}

function desktopInputPointFromClient(clientX, clientY) {
  const { left, top, width, height } = desktopMediaVisualRect();

  if (clientX < left || clientX > left + width || clientY < top || clientY > top + height) return null;
  return {
    x: Math.max(0, Math.min(1, (clientX - left) / width)),
    y: Math.max(0, Math.min(1, (clientY - top) / height)),
  };
}

function desktopInputButton(e) {
  return e.button === 2 ? 2 : 1;
}

function sendDesktopPointer(type, e) {
  const point = desktopInputPointFromClient(e.clientX, e.clientY);
  if (!point) return false;
  void postDesktopInput({ type, ...point, button: desktopInputButton(e) });
  return true;
}

function handleDesktopInputPointerDown(e) {
  if (!desktopInputActiveForScreen()) return false;
  if (e.target.closest("button, input, select, textarea, a")) return false;
  if (e.pointerType === "mouse" && typeof e.button === "number" && e.button > 2) return false;
  if (!sendDesktopPointer("down", e)) return false;
  desktopInputPointerId = e.pointerId;
  desktopInputLastMoveAt = 0;
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopInputPointerMove(e) {
  if (!desktopInputActiveForScreen() || desktopInputPointerId !== e.pointerId) return false;
  const now = performance.now();
  if (now - desktopInputLastMoveAt < 45) return true;
  desktopInputLastMoveAt = now;
  sendDesktopPointer("drag", e);
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopInputPointerUp(e) {
  if (!desktopInputActiveForScreen() || desktopInputPointerId !== e.pointerId) return false;
  sendDesktopPointer("up", e);
  desktopInputPointerId = null;
  try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopInputWheel(e) {
  if (!desktopInputActiveForScreen()) return false;
  const point = desktopInputPointFromClient(e.clientX, e.clientY);
  if (!point) return false;
  void postDesktopInput({
    type: "scroll",
    ...point,
    dx: Math.max(-600, Math.min(600, -e.deltaX)),
    dy: Math.max(-600, Math.min(600, -e.deltaY)),
  });
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function browserMediaBaseRect() {
  const screen = $("#screen");
  const rect = screen.getBoundingClientRect();
  const media = activeScreenMediaElement();
  const mediaW = media?.naturalWidth || browserViewport.width || 16;
  const mediaH = media?.naturalHeight || browserViewport.height || 9;
  const mediaAspect = mediaW > 0 && mediaH > 0 ? mediaW / mediaH : 16 / 9;
  const screenAspect = rect.width / rect.height;
  let left = rect.left;
  let top = rect.top;
  let width = rect.width;
  let height = rect.height;
  if (mediaAspect > screenAspect) {
    height = width / mediaAspect;
    top = rect.top + ((rect.height - height) / 2);
  } else {
    width = height * mediaAspect;
    left = rect.left + ((rect.width - width) / 2);
  }
  return { left, top, width, height };
}

function browserMediaRect() {
  const base = browserMediaBaseRect();
  const rect = $("#screen").getBoundingClientRect();
  const cx = rect.left + (rect.width / 2);
  const cy = rect.top + (rect.height / 2);
  const scale = browserStreamActive ? browserZoom.scale : 1;
  return {
    left: cx + browserZoom.panX + (scale * (base.left - cx)),
    top: cy + browserZoom.panY + (scale * (base.top - cy)),
    width: base.width * scale,
    height: base.height * scale,
  };
}

function browserInputPointFromClient(clientX, clientY, clamp = false) {
  const { left, top, width, height } = browserMediaRect();
  if (!width || !height) return null;
  if (!clamp && (clientX < left || clientX > left + width || clientY < top || clientY > top + height)) return null;
  return {
    x: Math.max(0, Math.min(1, (clientX - left) / width)),
    y: Math.max(0, Math.min(1, (clientY - top) / height)),
  };
}

function browserInputPointOrCenter(clientX, clientY) {
  return browserInputPointFromClient(clientX, clientY) || { x: 0.5, y: 0.5 };
}

function sendBrowserPointer(type, e) {
  const point = browserInputPointFromClient(e.clientX, e.clientY, type === "up" || type === "drag");
  if (!point) return false;
  const result = postBrowserInput({ type, ...point, button: desktopInputButton(e), pointerType: e.pointerType || "" });
  if (type === "tap") {
    result?.then?.((response) => {
      if (!response) return;
      if (response?.download?.submitted) {
        toast("Preparing download on Mac…");
        hideBrowserKeyboard();
        return;
      }
      queueBrowserKeyboardFocus();
    }).catch(() => hideBrowserKeyboard());
  }
  return true;
}

function sendBrowserScrollFromClient(clientX, clientY, dx, dy) {
  void postBrowserInput({
    type: "scroll",
    ...browserInputPointOrCenter(clientX, clientY),
    dx: Math.max(-1200, Math.min(1200, dx)),
    dy: Math.max(-1200, Math.min(1200, dy)),
  });
}

function browserTouchPointers() {
  return Array.from(browserZoom.pointers.values());
}

function browserTouchDistance(points = browserTouchPointers()) {
  if (points.length < 2) return 0;
  return Math.hypot(points[0].clientX - points[1].clientX, points[0].clientY - points[1].clientY);
}

function browserTouchCenter(points = browserTouchPointers()) {
  if (points.length < 2) return null;
  return {
    x: (points[0].clientX + points[1].clientX) / 2,
    y: (points[0].clientY + points[1].clientY) / 2,
  };
}

function beginBrowserPinch() {
  const points = browserTouchPointers();
  if (points.length < 2) return false;
  const center = browserTouchCenter(points);
  browserZoom.pinching = true;
  browserZoom.pinchStartDistance = Math.max(1, browserTouchDistance(points));
  browserZoom.pinchStartScale = browserZoom.scale;
  browserZoom.pinchLastCenterX = center.x;
  browserZoom.pinchLastCenterY = center.y;
  browserInputPointerId = null;
  browserInputTouchMoved = true;
  return true;
}

function updateBrowserPinch() {
  if (!browserZoom.pinching || browserZoom.pointers.size < 2) return false;
  const points = browserTouchPointers();
  const center = browserTouchCenter(points);
  const distance = Math.max(1, browserTouchDistance(points));
  const nextScale = browserZoom.pinchStartScale * (distance / browserZoom.pinchStartDistance);
  setBrowserZoom(nextScale, { anchorX: center.x, anchorY: center.y });
  panBrowserZoom(center.x - browserZoom.pinchLastCenterX, center.y - browserZoom.pinchLastCenterY);
  browserZoom.pinchLastCenterX = center.x;
  browserZoom.pinchLastCenterY = center.y;
  return true;
}

function handleBrowserInputPointerDown(e) {
  if (!browserInputActiveForScreen()) return false;
  if (e.target.closest("button, input, select, textarea, a")) return false;
  if (e.pointerType === "mouse" && typeof e.button === "number" && e.button > 2) return false;
  if (e.pointerType !== "mouse") {
    if (!browserInputPointFromClient(e.clientX, e.clientY)) return false;
    browserZoom.pointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    if (browserZoom.pointers.size >= 2) {
      beginBrowserPinch();
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
  }
  if (!browserInputPointFromClient(e.clientX, e.clientY)) return false;
  browserInputPointerId = e.pointerId;
  browserInputLastMoveAt = 0;
  browserInputStartX = e.clientX;
  browserInputStartY = e.clientY;
  browserInputLastX = e.clientX;
  browserInputLastY = e.clientY;
  browserInputTouchScroll = e.pointerType !== "mouse";
  browserInputTouchMoved = false;
  browserInputMouseDragging = false;
  browserInputStartEvent = { clientX: e.clientX, clientY: e.clientY, button: e.button, pointerType: e.pointerType };
  // Ordinary mouse clicks are sent as one complete gesture on release.
  // Only a real drag needs separate down/move/up commands.
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleBrowserInputPointerMove(e) {
  if (!browserInputActiveForScreen()) return false;
  if (browserZoom.pointers.has(e.pointerId)) {
    browserZoom.pointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
  }
  if (browserZoom.pinching || browserZoom.pointers.size >= 2) {
    updateBrowserPinch();
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  if (browserInputPointerId !== e.pointerId) {
    if (browserInputPointerId === null && e.pointerType === "mouse") {
      const now = performance.now();
      if (now - browserInputLastMoveAt >= 80) {
        browserInputLastMoveAt = now;
        sendBrowserPointer("move", e);
      }
    }
    return false;
  }
  const now = performance.now();
  const totalDx = e.clientX - browserInputStartX;
  const totalDy = e.clientY - browserInputStartY;
  if (browserInputTouchScroll) {
    if (Math.hypot(totalDx, totalDy) > BROWSER_TOUCH_SCROLL_THRESHOLD_PX) {
      browserInputTouchMoved = true;
      if (now - browserInputLastMoveAt < 35) return true;
      browserInputLastMoveAt = now;
      const dx = browserInputLastX - e.clientX;
      const dy = browserInputLastY - e.clientY;
      browserInputLastX = e.clientX;
      browserInputLastY = e.clientY;
      sendBrowserScrollFromClient(e.clientX, e.clientY, dx * 1.8, dy * 1.8);
    }
    // Do not turn sub-threshold touch jitter into remote mouse moves. A short
    // touch stays a tap until it clearly crosses the scroll threshold.
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  // Touch jitter is neither a mouse drag nor a click until the gesture ends.
  if (browserInputTouchScroll) return true;
  if (!browserInputMouseDragging) {
    if (Math.hypot(totalDx, totalDy) < 4) return true;
    browserInputMouseDragging = true;
    sendBrowserPointer("down", browserInputStartEvent);
  }
  if (now - browserInputLastMoveAt < 45) return true;
  browserInputLastMoveAt = now;
  sendBrowserPointer("drag", e);
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleBrowserInputPointerUp(e) {
  if (!browserInputActiveForScreen()) return false;
  const wasPinching = browserZoom.pinching || browserZoom.pointers.size > 1;
  if (browserZoom.pointers.has(e.pointerId)) browserZoom.pointers.delete(e.pointerId);
  if (wasPinching) {
    if (browserZoom.pointers.size < 2) browserZoom.pinching = false;
    browserInputPointerId = null;
    browserInputTouchScroll = false;
    browserInputTouchMoved = true;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    e.preventDefault();
    e.stopPropagation();
    return true;
  }
  if (browserInputPointerId !== e.pointerId) return false;
  if (browserInputTouchScroll) {
    if (!browserInputTouchMoved && e.type !== "pointercancel" && e.type !== "lostpointercapture") {
      // Click where the finger went down, not wherever touch-end jitter happened
      // to land. This keeps small links/buttons stable on the Tesla touchscreen.
      sendBrowserPointer("tap", {
        clientX: browserInputStartX,
        clientY: browserInputStartY,
        pointerType: e.pointerType || "touch",
        button: e.button,
      });
    }
  } else if (browserInputMouseDragging) {
    sendBrowserPointer("up", { ...browserInputStartEvent, clientX: e.clientX, clientY: e.clientY });
  } else if (e.type !== "pointercancel" && e.type !== "lostpointercapture") {
    sendBrowserPointer("tap", e);
  }
  browserInputMouseDragging = false;
  browserInputStartEvent = null;
  browserInputPointerId = null;
  browserInputTouchScroll = false;
  browserInputTouchMoved = false;
  browserFullscreenTapAt = 0;
  browserFullscreenTapX = e.clientX;
  browserFullscreenTapY = e.clientY;
  try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleBrowserInputPointerCancel(e) {
  const tracked = browserInputPointerId === e.pointerId || browserZoom.pointers.has(e.pointerId);
  if (!tracked) return false;

  const releaseRemoteMouse = browserInputPointerId === e.pointerId
    && e.pointerType === "mouse"
    && !browserInputTouchScroll
    && browserInputMouseDragging;

  if (browserZoom.pointers.has(e.pointerId)) browserZoom.pointers.delete(e.pointerId);
  if (browserZoom.pointers.size < 2) browserZoom.pinching = false;
  if (browserInputPointerId === e.pointerId) browserInputPointerId = null;
  browserInputTouchScroll = false;
  browserInputTouchMoved = true;
  browserInputMouseDragging = false;
  browserInputStartEvent = null;

  // A cancelled touch must never be promoted to a tap. Mouse input is different:
  // if we already sent mousePressed, release it so Chrome cannot get stuck dragging.
  if (releaseRemoteMouse) sendBrowserPointer("up", e);

  try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleBrowserInputWheel(e) {
  if (!browserInputActiveForScreen()) return false;
  sendBrowserScrollFromClient(e.clientX, e.clientY, e.deltaX, e.deltaY);
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleBrowserZoomWheel(e) {
  if (!browserInputActiveForScreen()) return false;
  if (!e.ctrlKey && !e.metaKey) return false;
  const direction = e.deltaY > 0 ? -1 : 1;
  setBrowserZoom(browserZoom.scale + (direction * BROWSER_ZOOM_STEP), {
    anchorX: e.clientX,
    anchorY: e.clientY,
  });
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopZoomWheel(e) {
  if (!desktopStreamActive || desktopInputActiveForScreen()) return false;
  if (!e.ctrlKey && !e.metaKey) return false;
  const direction = e.deltaY > 0 ? -1 : 1;
  setDesktopZoom(desktopZoom.scale + (direction * DESKTOP_ZOOM_STEP), {
    anchorX: e.clientX,
    anchorY: e.clientY,
  });
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopPanPointerDown(e) {
  if (!desktopStreamActive || desktopInputActiveForScreen() || desktopZoom.scale <= 1) return false;
  if (e.target.closest("button, input, select, textarea, a")) return false;
  if (e.pointerType === "mouse" && typeof e.button === "number" && e.button > 0) return false;
  desktopZoom.panPointerId = e.pointerId;
  desktopZoom.panLastX = e.clientX;
  desktopZoom.panLastY = e.clientY;
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  e.currentTarget.classList.add("desktop-panning");
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopPanPointerMove(e) {
  if (desktopZoom.panPointerId !== e.pointerId) return false;
  panDesktopZoom(e.clientX - desktopZoom.panLastX, e.clientY - desktopZoom.panLastY);
  desktopZoom.panLastX = e.clientX;
  desktopZoom.panLastY = e.clientY;
  e.preventDefault();
  e.stopPropagation();
  return true;
}

function handleDesktopPanPointerUp(e) {
  if (desktopZoom.panPointerId !== e.pointerId) return false;
  desktopZoom.panPointerId = null;
  try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
  e.currentTarget.classList.remove("desktop-panning");
  e.preventDefault();
  e.stopPropagation();
  return true;
}

{
  const screen = $("#screen");
  let lastTapAt = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let singleTapTimer = null;
  let ignoreDblClickUntil = 0;
  let fullscreenTapRevealOnly = false;
  let controlsRevealOnlyUntil = 0;

  document.addEventListener("keydown", (e) => {
    const target = e.target;
    const editable = target?.closest?.("input, textarea, select, [contenteditable='true']");
    if (screen.contains(target) || playerQualityPanel.contains(target) || e.key === "Tab" && !editable) showFullscreenOverlays();
  }, true);

  function canTogglePlaybackFromTap(target) {
    if (!screen.classList.contains("playing") || screen.classList.contains("embed-mode")) return false;
    if ($("#pauseBtn")?.disabled) return false;
    return !target?.closest("button, input, select, textarea, a, .stream-notice, .video-controls-overlay");
  }

  function handleTap(x, y, target) {
    if (!canTogglePlaybackFromTap(target)) return false;
    const now = Date.now();
    const moved = Math.hypot(x - lastTapX, y - lastTapY) > 40;
    if (now - lastTapAt < 350 && !moved) {
      clearTimeout(singleTapTimer);
      singleTapTimer = null;
      lastTapAt = 0;
      ignoreDblClickUntil = now + 500;
      toggleScreenFullscreen();
      return true;
    }
    lastTapAt = now;
    lastTapX = x;
    lastTapY = y;
    clearTimeout(singleTapTimer);
    singleTapTimer = setTimeout(() => {
      singleTapTimer = null;
      lastTapAt = 0;
      if (canTogglePlaybackFromTap(target)) togglePlaybackPause();
    }, 350);
    return false;
  }

  screen.addEventListener("focusin", () => showFullscreenOverlays());
  if (window.PointerEvent) {
    screen.addEventListener("pointerdown", (e) => {
      if (isPlaybackWaitingForGesture()) {
        const mediaId = String(state?.youtubeSearchPlayingId || state?.youtubeHistoryPlayingId
          || state?.playingItemId || state?.legacyPlayingId || state?.recommendedPlayingId || "");
        if (mediaId) resumePreviewMedia(mediaId, { expectedPlaybackRevision: mediaSelectionEpoch, userGesture: true });
      }
      retryBufferedAudioFromGesture();
      fullscreenTapRevealOnly = canAutoHideScreenOverlays()
        && (document.body.classList.contains("fullscreen-controls-idle") || Date.now() < controlsRevealOnlyUntil)
        && !desktopInputActiveForScreen()
        && !browserInputActiveForScreen()
        && !e.target?.closest("button, input, select, textarea, a, .video-controls-overlay");
      if (fullscreenTapRevealOnly) controlsRevealOnlyUntil = 0;
      if (canAutoHideScreenOverlays() || isScreenFullscreen()) showFullscreenOverlays();
    });
    screen.addEventListener("pointerdown", handleDesktopInputPointerDown);
    screen.addEventListener("pointerdown", handleBrowserInputPointerDown);
    screen.addEventListener("pointerdown", handleDesktopPanPointerDown);
    screen.addEventListener("pointermove", (e) => {
      if (canAutoHideScreenOverlays() && e.pointerType === "mouse") {
        const controlsWereIdle = document.body.classList.contains("fullscreen-controls-idle");
        showFullscreenOverlays({ withProgress: false });
        if (controlsWereIdle) controlsRevealOnlyUntil = Date.now() + 500;
      }
    });
    screen.addEventListener("pointermove", handleDesktopInputPointerMove);
    screen.addEventListener("pointermove", handleBrowserInputPointerMove);
    screen.addEventListener("pointermove", handleDesktopPanPointerMove);
    screen.addEventListener("pointercancel", (e) => {
      fullscreenTapRevealOnly = false;
      handleDesktopInputPointerUp(e);
      handleBrowserInputPointerCancel(e);
    });
    screen.addEventListener("lostpointercapture", handleBrowserInputPointerCancel);
    screen.addEventListener("pointercancel", handleDesktopPanPointerUp);
    screen.addEventListener("pointerup", (e) => {
      if (handleDesktopInputPointerUp(e)) return;
      if (handleBrowserInputPointerUp(e)) return;
      if (handleDesktopPanPointerUp(e)) return;
      if (desktopInputActiveForScreen() || browserInputActiveForScreen()) return;
      if (typeof e.button === "number" && e.button > 0) return;
      if (fullscreenTapRevealOnly) {
        fullscreenTapRevealOnly = false;
        e.preventDefault();
        return;
      }
      if (handleTap(e.clientX, e.clientY, e.target)) e.preventDefault();
    });
  } else {
    screen.addEventListener("touchstart", (e) => {
      if (isPlaybackWaitingForGesture()) {
        const mediaId = String(state?.youtubeSearchPlayingId || state?.youtubeHistoryPlayingId
          || state?.playingItemId || state?.legacyPlayingId || state?.recommendedPlayingId || "");
        if (mediaId) resumePreviewMedia(mediaId, { expectedPlaybackRevision: mediaSelectionEpoch, userGesture: true });
      }
      retryBufferedAudioFromGesture();
      fullscreenTapRevealOnly = canAutoHideScreenOverlays()
        && document.body.classList.contains("fullscreen-controls-idle")
        && !desktopInputActiveForScreen()
        && !browserInputActiveForScreen()
        && !e.target?.closest("button, input, select, textarea, a, .video-controls-overlay");
      if (canAutoHideScreenOverlays() || isScreenFullscreen()) showFullscreenOverlays();
    }, { passive: true });
    screen.addEventListener("touchend", (e) => {
      if (desktopInputActiveForScreen() || browserInputActiveForScreen()) return;
      if (fullscreenTapRevealOnly) {
        fullscreenTapRevealOnly = false;
        e.preventDefault();
        return;
      }
      const touch = e.changedTouches?.[0];
      if (touch && handleTap(touch.clientX, touch.clientY, e.target)) e.preventDefault();
    }, { passive: false });
  }

  screen.addEventListener("wheel", (e) => {
    if (handleDesktopZoomWheel(e)) return;
    if (handleBrowserZoomWheel(e)) return;
    if (handleBrowserInputWheel(e)) return;
    handleDesktopInputWheel(e);
  }, { passive: false });
  screen.addEventListener("dblclick", (e) => {
    if (desktopInputActiveForScreen() || browserInputActiveForScreen()) return;
    if (e.target.closest(".video-controls-overlay")) return;
    if (Date.now() < ignoreDblClickUntil) return;
    e.preventDefault();
    toggleScreenFullscreen();
  });
  document.addEventListener("fullscreenchange", () => { handleObservedFullscreenChange(); renderDesktopZoomUi(); renderBrowserZoomUi(); });
  document.addEventListener("webkitfullscreenchange", () => { handleObservedFullscreenChange(); renderDesktopZoomUi(); renderBrowserZoomUi(); });
}

$("#quickPlayBtn").onclick = async () => {
  const url = $("#quickUrl").value.trim();
  if (!url) return toast("Paste a URL first", true);
  const selection = beginNewPlaybackQuality();
  showAttemptedUrl(url);

  // YouTube -> play directly.
  if (/youtube\.com|youtu\.be/.test(url)) {
    const ytBtn = $("#quickPlayBtn");
    const resumePlan = await watchResumePlan({
      id: youtubeIdFromUrl(url),
      youtubeId: youtubeIdFromUrl(url),
      url,
    });

    if (selection !== mediaSelectionEpoch) return;
    if (youtubePlaybackMethod === "webcodecs") {
      state.playingItemId = null;
      state.legacyPlayingId = null;
      state.recommendedPlayingId = null;
      state.youtubeSearchPlayingId = null;
      state.youtubeHistoryPlayingId = null;
      renderItems();
      renderLegacyLibrary();
      renderRecommendations();
      renderYoutubeSearch();
      renderYoutubeHistory();

      let info = null;
      replayFn = (startAt = 0) => {
        const q = streamQuery(startAt);
        const u = encodeURIComponent(url);
        return playStream({
          tsUrl: `/stream/ts/youtube?url=${u}&${q}`,
          mjpegUrl: `/stream/youtube?url=${u}&${q}`,
          audioUrl: `/stream/audio/youtube?url=${u}&${audioQuery(startAt)}`,
        }, info?.title || "YouTube", {
          seekable: true,
          isLive: false,
          bufferedMjpeg: true,
          duration: info?.duration,
          youtubeUrl: url,
          startAt,
        });
      };
      const started = replayFn(resumePlan.position);
      if (started?.catch) started.catch((error) => toast(error.message, true));

      void api.get(`/api/youtube/info?url=${encodeURIComponent(url)}`).then((metadata) => {
        info = metadata;
        if (activeYoutubeSourceUrl === url) {
          $("#nowPlaying").textContent = info?.title || "YouTube";
          applyLateVodDuration(info?.duration);
        }
        void recordWatchHistory({
          id: info?.id,
          url: info?.webpage_url || url,
          title: info?.title || "YouTube",
          thumbnail: info?.thumbnail,
          channelTitle: info?.uploader,
          duration: info?.duration,
          isLive: info?.isLive,
        }, "pasted-url", { restartProgress: resumePlan.restartProgress });
      }).catch((error) => console.warn("youtube info failed during WebCodecs playback:", error.message));
      return;
    }

    let info = null;
    ytBtn.disabled = true; ytBtn.textContent = "...";
    try {
      info = await api.get(`/api/youtube/info?url=${encodeURIComponent(url)}`);
    } catch (e) {
      console.warn("youtube info failed, streaming without seek metadata:", e.message);
    } finally {
      ytBtn.disabled = false; ytBtn.textContent = "Go";
    }
    if (selection !== mediaSelectionEpoch) return;
    void watchProgress.stop();
    state.playingItemId = null;
    state.legacyPlayingId = null;
    state.recommendedPlayingId = null;
    state.youtubeSearchPlayingId = null;
    state.youtubeHistoryPlayingId = null;
    renderItems();
    renderLegacyLibrary();
    renderRecommendations();
    renderYoutubeSearch();
    renderYoutubeHistory();
    replayFn = (startAt = 0) => {
      const q = streamQuery(startAt);
      const u = encodeURIComponent(url);
      playStream({
        tsUrl: `/stream/ts/youtube?url=${u}&${q}`,
        mjpegUrl: `/stream/youtube?url=${u}&${q}`,
        audioUrl: `/stream/audio/youtube?url=${u}&${audioQuery(startAt)}`,
      }, info?.title || "YouTube", {
        seekable: !info?.isLive,
        isLive: Boolean(info?.isLive),
        bufferedMjpeg: !info?.isLive,
        duration: info?.duration,
        youtubeUrl: url,
        watchHistoryKey: info?.id || youtubeIdFromUrl(url) || url,
        startAt,
      });
    };
    replayFn(resumePlan.position);
    void recordWatchHistory({
      id: info?.id,
      url: info?.webpage_url || url,
      title: info?.title || "YouTube",
      thumbnail: info?.thumbnail,
      channelTitle: info?.uploader,
      duration: info?.duration,
      isLive: info?.isLive,
    }, "pasted-url", { restartProgress: resumePlan.restartProgress });
    return;
  }

  if (/\.m3u8(?:[?#]|$)/i.test(url)) {
    state.playingItemId = null; renderItems();
    replayFn = () => {
      const q = streamQuery();
      const u = encodeURIComponent(url);
      playStream({
        tsUrl: `/stream/ts/url?url=${u}&live=1&${q}`,
        mjpegUrl: `/stream/url?url=${u}&live=1&${q}`,
        audioUrl: `/stream/audio/url?url=${u}&live=1&_=${Date.now()}`,
      }, "Live URL", { seekable: false, isLive: true });
    };
    return replayFn();
  }

  // Otherwise inspect: a multi-channel playlist opens the browser; a single stream plays.
  const btn = $("#quickPlayBtn");
  btn.disabled = true; btn.textContent = "…";
  try {
    const info = await api.get(`/api/catalog/inspect?url=${encodeURIComponent(url)}`);
    if (info.type === "channels") {
      toast(`Playlist with ${info.total} channels`);
      await openChannelsWithCustom(url);
      return;
    }
  } catch (e) {
    // If inspection fails (e.g. CORS/host quirk), fall back to treating it as a direct stream.
    console.warn("inspect failed, playing as direct stream:", e.message);
  } finally {
    btn.disabled = false; btn.textContent = "Go";
  }
  state.playingItemId = null; renderItems();
  replayFn = () => {
    const q = streamQuery();
    const u = encodeURIComponent(url);
    playStream({
      tsUrl: `/stream/ts/url?url=${u}&live=1&${q}`,
      mjpegUrl: `/stream/url?url=${u}&live=1&${q}`,
      audioUrl: `/stream/audio/url?url=${u}&live=1&_=${Date.now()}`,
    }, "Live URL", { seekable: false, isLive: true });
  };
  replayFn();
};

["#ctlHeight", "#ctlQuality"].forEach((sel) => {
  $(sel).addEventListener("change", reapplyControls);
  $(sel).addEventListener("input", reapplyControls);
});
["change", "input", "blur"].forEach((eventName) => $("#ctlFps").addEventListener(eventName, reapplyControls));
$("#ctlFpsPresets").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-fps]");
  if (!btn) return;
  const fps = btn.dataset.fps;
  if ($("#ctlFps").value === fps) return;
  $("#ctlFps").value = fps;
  reapplyControls();
});

// Playback recovery keeps media transport and watch-progress identity intact.
const playbackRecoverySourceKeys = new WeakMap();
let playbackRecoverySourceSequence = 0;
function playbackRecoverySample() {
  if (typeof replayFn !== 'function' || !$('#screen')?.classList.contains('playing')) return null;
  const stats = activeCompat?.bufferedPlayer?.getStats?.();
  const audio = $('#audio');
  // Resolve identity once per replay callback. Teardown may remove activeCompat,
  // but recovery must still have a key for TS-only and other live URLs.
  let key = playbackRecoverySourceKeys.get(replayFn);
  if (!key) {
    const source = activeYoutubeSourceUrl || activeCompat?.mjpegUrl || '';
    key = source || 'replay:' + (++playbackRecoverySourceSequence);
    if (source) {
      try {
        const parsed = new URL(source, location.origin);
        for (const name of ['timestamp', '_', 'height', 'fps', 'quality', 'buffered', 'eautoSession', 'videoDelay']) parsed.searchParams.delete(name);
        key = parsed.pathname + '?' + parsed.searchParams.toString();
      } catch {}
    }
    playbackRecoverySourceKeys.set(replayFn, key);
  }
  return {
    key, attempt: streamAttempt, replay: replayFn, position: getStreamCurrentTime(),
    paused: playbackPaused, hidden: document.hidden, offline: navigator.onLine === false,
    ended: stats?.state === 'ended' || isStreamAtEnd(), blocked: stats?.state === 'autoplay-blocked',
    transitioning: Boolean(pendingQualityRestore?.adaptive),
    started: Boolean(activeCompat?.playbackStarted || (cyberdashPlayer && diagnosticsStats?.renderedFrames > 0)),
    canMeasureVideo: Boolean(stats || cyberdashPlayer),
    videoProgress: Number(stats?.renderedFrames ?? diagnosticsStats?.renderedFrames ?? 0),
    videoAvailable: Boolean(stats ? stats.queueSeconds > 0.5 || stats.receiveFps > 0 : activeCompat?.videoReady),
    audioEnabled: Boolean(soundOn && activeCompat?.audioUrl && !activeCompat?.browserPcm),
    audioStatus: activeCompat?.audioStatus || "source",
    audioTime: Number(audio?.currentTime || 0), audioError: Boolean(audio?.error),
    driftMs: Number(stats?.lastAvDriftMs || 0), canRepairAudio: Boolean(activeCompat?.repairAudio),
    repairAudio: activeCompat?.repairAudio,
  };
}

async function recoverPlayback(sample) {
  const current = () => replayFn === sample.replay && !playbackPaused && !document.hidden
    && navigator.onLine !== false && !pendingQualityRestore?.adaptive;
  if (!current()) return { status: "canceled" };
  if (sample.audioOnly) {
    if (activeCompat?.repairAudio !== sample.repairAudio) return { status: "canceled" };
    const repaired = await sample.repairAudio();
    return { status: repaired ? "playing" : "noop" };
  }
  const before = streamAttempt;
  if (sample.attempt !== before && failedRecoveryPosition?.replay !== sample.replay) return { status: "canceled" };
  const fresh = playbackRecoverySample();
  if (fresh?.ended || fresh?.blocked || (fresh?.attempt === sample.attempt && fresh?.started
      && sample.reason === "video" && fresh.videoProgress > sample.videoProgress)) return { status: "noop" };
  const resumeAt = streamSeek.seekable ? clampStreamSeekTime(
    failedRecoveryPosition?.replay === replayFn ? failedRecoveryPosition.position : fresh?.position ?? sample.position) : undefined;
  void watchProgress.save();
  await stopDesktopAudioHlsSession();
  if (!current() || streamAttempt !== before) return { status: "canceled" };
  clearBrowserAudioRetry();
  failedRecoveryPosition = null;
  awaitingRecoveredFrame = { replay: sample.replay, previousAttempt: before,
    reason: sample.reason, number: sample.recoveryAttempt };
  recoveryReplay = sample.replay;
  try {
    // Player startup and later failures are handled by their attempt-scoped
    // callbacks; WebCodecs play() itself lasts until end of playback.
    const result = sample.replay(resumeAt);
    result?.catch?.(() => {
      if (replayFn === sample.replay && streamAttempt === before) {
        const failed = playbackRecoverySample();
        if (failed) playbackRecovery?.request("failure", failed);
      }
    });
  } finally { recoveryReplay = null; }
  return { status: "started" };
}

const playbackRecovery = window.PlaybackRecovery ? new window.PlaybackRecovery.Monitor({
  recover: recoverPlayback,
  notify: (event) => {
    if (event.state === 'recovering') {
      if (event.audioOnly && activeCompat?.buffered) {
        activeCompat.audioStatus = 'retrying';
        updateActivePlaybackStatus();
      }
      setBadge('reconnecting', `Reconnecting ${event.audioOnly ? 'audio' : 'playback'} automatically…`);
      clearStreamNotice();
    }
    reportPlaybackEvent('recovery_' + event.state, { reason: event.reason, message: String(event.attempt) });
  },
}) : null;

let storagePanel = null;
function markProcessedDownloadWatched() {
  const id = state.legacyPlayingId;
  if (!id || !streamSeek.duration || getStreamCurrentTime() < streamSeek.duration - 3) return;
  void api.post(`/api/storage/downloads/${encodeURIComponent(id)}/watched`, { completed: true })
    .then(() => storagePanel?.refresh()).catch(() => {});
}

function clearHomeResume() {
  if (state.homeResumeLookup) $("#stopBtn").disabled = state.homeResumeLookup.stopWasDisabled;
  state.homeResumeLookup = null;
  $("#homeResumeStatus").textContent = "";
  $("#homeResumeRetry").hidden = true;
}

async function resumeFromHome(event) {
  if (state.homeResumeLookup) return;
  const origin = event.currentTarget;
  const selection = beginPlaybackIntent();
  if (playbackPaused && replayFn) { await resumePlayback(); return; }
  state.homeResumeLookup = { stopWasDisabled: $("#stopBtn").disabled };
  $("#stopBtn").disabled = false;
  setMode("browse");
  setWatchSection("browse", { reveal: true });
  setBrowseYoutubePanel("history", { load: false });
  const status = $("#homeResumeStatus");
  const retry = $("#homeResumeRetry");
  status.textContent = "Finding your last unfinished video…";
  const history = await loadYoutubeHistory({ quiet: true });
  if (selection !== mediaSelectionEpoch) return;
  const moveFocus = state.mode === "browse" && state.browseYoutubePanel === "history" &&
    [document.body, origin].includes(document.activeElement);
  clearHomeResume();
  if (history === undefined) return;
  if (history === null) {
    status.textContent = "Couldn’t load History. Try again.";
    retry.hidden = false;
    if (moveFocus) retry.focus();
    return;
  }
  const item = history.find((entry) => window.WatchProgress.resumePosition(entry) > 0);
  if (!item) {
    status.textContent = "No unfinished videos yet.";
    if (moveFocus) status.focus();
    return;
  }
  await streamYoutubeHistoryItem(item, { selection, resumeAt: window.WatchProgress.resumePosition(item) });
  if (moveFocus && selection === mediaSelectionEpoch && document.activeElement === document.body) {
    $("#nowPlaying").focus({ preventScroll: true });
  }
}

function initEverydayControls() {
  if (!window.EverydayControls) return;
  $("#homeResumeRetry").onclick = resumeFromHome;
  const shortcuts = window.EverydayControls.init({ container: '#playerBody', actions: {
    resume: resumeFromHome,
    saved: () => { setMode('watch'); setWatchSection('saved', { reveal: true }); renderPlaylists(); renderItems(); },
    browse: () => { setMode('browse'); setWatchSection('browse', { reveal: true }); setBrowseYoutubePanel('search'); $('#ytSearchInput')?.focus(); },
    downloads: () => { setMode('watch'); setWatchSection('downloads', { reveal: true }); void loadLegacyLibrary(); void storagePanel?.refresh(); },
  }});
  if (shortcuts) $('#screen').after(shortcuts.element);
  storagePanel = window.EverydayControls.createStoragePanel({ container: '#downloadsDrawer', onCleanup: loadLegacyLibrary });
}

// ---- Init ----
(async function init() {
  initTheme();
  initPlaybackDiagnostics();
  initWatchAccordion();
  initEverydayControls();
  window.ExtractorControls?.init({ container: "#watch-settings-panel" });
  setInterval(() => playbackRecovery?.observe(playbackRecoverySample()), 1000);
  renderAutoplayButton();
  renderMuteButton();
  $("#themeToggleBtn").onclick = () => {
    applyTheme(document.documentElement.dataset.theme === "day" ? "night" : "day");
  };
  const params = new URLSearchParams(window.location.search);
  const returnToApne = params.get("mode") === "apne";
  const returnToBrowse = params.get("mode") === "browse";
  // Preserve old episode return bookmarks, but promote the new APNE list.
  // Classic mode is retained for the separate Manage Shows flow.
  if (returnToApne && params.get("classic") !== "1") {
    window.location.replace("/apne/");
    return;
  }
  const savedApneReturn = returnToApne ? restoreApneReturnState() : null;
  if (returnToApne) setMode("apne");
  else if (returnToBrowse) openChannels();
  else setMode("watch");
  installMobilePlayerReveal();
  new MutationObserver(() => {
    updatePlayerQualityAccess();
    syncScreenOverlayLifecycle();
  }).observe($("#screen"), {
    attributes: true, attributeFilter: ["class"],
  });
  resetStreamSettings();
  renderFpsPresets();
  renderQuickQuality();
  renderSettingOptions();
  updateBwHint();
  await pingHealth();
  await refreshSessionManager({ notify: false });
  await loadPlaylists().catch((e) => toast(e.message, true));
  if (returnToApne) {
    await openApneDaily();
    // Initial loading placeholders can reset both page count and expansion;
    // restore the snapshot after the real episode list is available.
    if (savedApneReturn) {
      Object.assign(state.apneDaily.pageByShow, savedApneReturn.pageByShow);
      for (const card of document.querySelectorAll("details.apne-show-card[data-show-id]")) {
        const expanded = savedApneReturn.expandedByShow[card.dataset.showId];
        if (typeof expanded === "boolean") card.open = expanded;
      }
      renderApneDaily();
      if (savedApneReturn.scrollY !== null)
        requestAnimationFrame(() => window.scrollTo(0, savedApneReturn.scrollY));
    }
  }
  setInterval(pingHealth, 10000);
  setInterval(() => refreshSessionManager({ notify: true }), SESSION_POLL_MS);
  window.addEventListener("resize", () => setMode(state.mode));
  window.addEventListener("pagehide", () => {
    playbackRecovery?.reset();
    void watchProgress.save({ keepalive: true });
    stopDesktopAudioHlsSessionOnUnload();
    stopDesktopHlsSessionOnUnload();
    try { browserPcmSharedContext?.close?.(); } catch {}
    browserPcmSharedContext = null;
  });
  document.addEventListener("pointerdown", retryBrowserAudioFromGesture, true);
  document.addEventListener("keydown", retryBrowserAudioFromGesture, true);
  window.addEventListener("offline", () => {
    autoQualityController?.hold();
    playbackRecovery?.hold();
  });
  function resumeInterruptedRecovery() {
    if (playbackPaused || document.hidden || navigator.onLine === false) return;
    const sample = playbackRecoverySample() || playbackRecovery?.last;
    if (!sample || sample.replay !== replayFn || sample.ended || sample.blocked) return;
    // Returning from background must never convert a held audio-only retry
    // into a full stream replay. A scheduler status can remain retrying even
    // after its local in-flight promise was canceled by visibility change.
    if (activeCompat?.buffered && activeCompat?.bufferedPlayer
        && activeCompat.audioStatus === "retrying") suspendBufferedAudioRepairForHold();
    if (resumeSilentBufferedAudioRepair()) return;
    if (!playbackRecovery?.resume(sample) && !playbackRecovery?.pending
        && $("#streamBadge")?.classList.contains("reconnecting") && !activeCompat) {
      playbackRecovery?.request("connection-restored", { ...sample, offline: false, hidden: false });
    }
  }
  window.addEventListener("online", resumeInterruptedRecovery);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      autoQualityController?.hold();
      playbackRecovery?.hold();
      suspendBufferedAudioRepairForHold();
    }
    else resumeInterruptedRecovery();
    if (document.hidden) void watchProgress.save({ keepalive: true });
    activeCompat?.bufferedPlayer?.setVisible?.(!document.hidden);
  });
  setInterval(() => { void watchProgress.save(); }, 5000);
})();
