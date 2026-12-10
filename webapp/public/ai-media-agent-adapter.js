// Opt-in, same-origin browser adapter for the Phase 1 local relay.
// This is a thin facade over the existing YT Streamer player. It never accepts
// arbitrary URLs, scripts, or OS commands.
(() => {
  "use strict";
  const params = new URLSearchParams(location.search);
  // Both clients remain localhost-only. Neither mode is enabled by default.
  if (location.hostname !== "stream.ameshalex.com" &&
      (!(params.has("ai_agent_dev") || params.has("ai_agent_trusted_dev")) ||
      !["127.0.0.1", "localhost"].includes(location.hostname))) return;

  const results = new Map();
  // Keep candidate pins independently from the latest visible result set. A
  // second search must not invalidate an already selected preview candidate.
  const adapterPins = new WeakMap();
  const searchRequestIds = { preview: 0, ordinary: 0 };
  let searchSelectionEpoch = null;
  let lastEvidence = null;
  let lastProgressAt = null;
  let lastPlaybackKey = null;
  const clockEvidence = new Map();
  let controlTail = Promise.resolve();
  let voicePauseEpoch = 0;
  let voicePauseHeld = false;
  const activeOperations = new Set();
  const ownedRevisions = new WeakMap();
  const playbackRevision = () => Number.isFinite(mediaSelectionEpoch) ? mediaSelectionEpoch : null;
  const cancelled = () => ({ status: "cancelled" });
  function current(options = {}) {
    const owner = options.intentOwnerToken;
    const ownedRevision = owner && ownedRevisions.get(owner);
    return !options.signal?.aborted && !options._operation?.stale &&
      (options.expectedPlaybackRevision === undefined ||
        options.expectedPlaybackRevision === playbackRevision() ||
        Boolean(ownedRevision && ownedRevision.expected === options.expectedPlaybackRevision
          && ownedRevision.revision === playbackRevision()));
  }
  function trackOperation(options, owner = null) {
    const record = { signal: options.signal || null, owner };
    activeOperations.add(record);
    return () => activeOperations.delete(record);
  }
  globalThis.addEventListener?.("yt-streamer:playback-intent", (event) => {
    if (event.detail?.owner && typeof event.detail.owner === "object") {
      const prior = ownedRevisions.get(event.detail.owner);
      ownedRevisions.set(event.detail.owner, {
        expected: prior?.expected,
        revision: event.detail.revision,
      });
    }
    for (const operation of activeOperations) {
      if (operation.owner !== event.detail?.owner) {
        // The caller's signal may be shared with upstream selection code. Do
        // not abort it here; mark this adapter operation stale by revision.
        operation.stale = true;
      }
    }
  });
  const number = (value, fallback = 0) => Number.isFinite(value) ? Math.max(0, value) : fallback;
  function stateSnapshot() {
    const screen = document.querySelector("#screen");
    const video = document.querySelector("#video");
    const stats = activeCompat?.bufferedPlayer?.getStats?.();
    const active = Boolean(replayFn && screen?.classList.contains("playing"));
    const mode = screen?.classList.contains("cyberdash-mode") ? "webcodecs"
      : screen?.classList.contains("mjpeg-buffered-mode") ? "buffered_mjpeg"
      : screen?.classList.contains("mjpeg-mode") ? "mjpeg"
      : screen?.classList.contains("video-mode") ? "native_video" : "inactive";
    const mediaId = active ? String(state?.youtubeSearchPlayingId || state?.youtubeHistoryPlayingId || state?.playingItemId || state?.legacyPlayingId || state?.recommendedPlayingId || "") : "";
    const playbackKey = active ? `${mediaId}|${mode}|${streamAttempt}` : null;
    if (playbackKey !== lastPlaybackKey) {
      lastPlaybackKey = playbackKey;
      lastEvidence = null;
      lastProgressAt = null;
      clockEvidence.clear();
    }
    let playback_phase = "idle";
    if (active) {
      const badge = document.querySelector("#streamBadge");
      const now = performance.now();
      const sampleClock = (key, value) => {
        const previous = clockEvidence.get(key);
        const advanced = previous && value > previous.value + 0.03 && now - previous.at < 2500;
        clockEvidence.set(key, { value, at: now });
        return Boolean(advanced);
      };
      if (playbackPaused) { lastProgressAt = null; playback_phase = "paused"; }
      else if (document.querySelector("#streamBadge")?.classList.contains("error")) { lastProgressAt = null; playback_phase = "failed"; }
      else if (badge?.classList.contains("reconnecting") && /tap to play/i.test(badge.textContent || "")) { lastProgressAt = null; playback_phase = "needs_user_gesture"; }
      else if (stats?.state === "autoplay-blocked") { lastProgressAt = null; playback_phase = "needs_user_gesture"; }
      else if (screen.classList.contains("loading") || stats?.state === "buffering") { lastProgressAt = null; playback_phase = "buffering"; }
      const counterReset = stats && lastEvidence && (stats.renderedFrames < lastEvidence.rendered || stats.receivedFrames < lastEvidence.received);
      const countersAdvanced = stats && lastEvidence && !counterReset && (stats.renderedFrames > lastEvidence.rendered || stats.receivedFrames > lastEvidence.received);
      if (counterReset || !stats) lastProgressAt = null;
      if (countersAdvanced) lastProgressAt = now;
      const freshFrames = stats && lastProgressAt != null && now - lastProgressAt < 2500;
      if (stats) lastEvidence = { rendered: stats.renderedFrames || 0, received: stats.receivedFrames || 0 };
      else lastEvidence = null;
      if (playback_phase === "idle") {
        if (mode === "buffered_mjpeg") playback_phase = stats?.state === "playing" && stats.renderedFrames > 0 && freshFrames ? "playing" : "buffering";
        else if (mode === "webcodecs") {
          const currentTime = number(cyberdashPlayer?.currentTime?.());
          playback_phase = cyberdashPlayer?.isActive?.() && sampleClock("webcodecs", currentTime) ? "playing" : "buffering";
        } else if (mode === "native_video") {
          playback_phase = !video?.paused && video.readyState >= 2 && sampleClock("native_video", number(video.currentTime)) ? "playing" : "buffering";
        } else if (mode === "mjpeg") {
          const badge = document.querySelector("#streamBadge");
          playback_phase = !screen.classList.contains("loading") && videoFrameReady() && badge?.classList.contains("live") ? "playing" : "buffering";
        } else playback_phase = "buffering";
      }
    }
    return {
      title: active ? String(document.querySelector("#nowPlaying")?.textContent || "").slice(0, 180) : "",
      media_id: mediaId,
      mode, playback_phase, paused: active ? Boolean(playbackPaused) : true,
      position_seconds: active ? number(getStreamCurrentTime?.()) : 0,
      duration_seconds: active ? number(streamSeek?.duration) : 0,
      rendered_frames: Number.isFinite(stats?.renderedFrames) ? stats.renderedFrames : null,
      observed_at: new Date().toISOString(),
      fullscreen_kind: globalThis.YTStreamerTeslaMonFullscreen?.kind?.() || "unknown",
    };
  }
  function videoFrameReady() {
    const image = document.querySelector("#mjpeg");
    return Boolean(image?.complete && image.naturalWidth > 0 && image.naturalHeight > 0);
  }
  async function executeCommand(action, args = {}, options = {}) {
    if (action === "get_player_state") return { status: "completed", state: stateSnapshot() };
    if (action === "request_fullscreen" || action === "exit_fullscreen") {
      // Invoke the existing player's fullscreen helper immediately. A real
      // user click must reach requestFullscreen before transient activation
      // expires; serializing this behind an async playback command loses it.
      if (!current(options)) return cancelled();
      const control = globalThis.YTStreamerTeslaMonFullscreen;
      const run = action === "request_fullscreen" ? control?.enter : control?.exit;
      if (typeof run !== "function") return { status: "unsupported" };
      try {
        await run();
        if (!current(options)) return cancelled();
        return { status: "completed", state: stateSnapshot() };
      } catch (error) {
        if (["NotAllowedError", "SecurityError"].includes(error?.name))
          return { status: "needs_user_gesture" };
        return { status: "failed", error: "fullscreen_failed" };
      }
    }
    if (action === "search_media") {
      if (!current(options)) return cancelled();
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (query.length < 2 || query.length > 120) return { status: "failed", error: "invalid_query" };
      const limit = Number.isInteger(args.limit) ? Math.min(10, Math.max(1, args.limit)) : 5;
      const previewSearch = options.intentOwner === "preview";
      const lane = previewSearch ? "preview" : "ordinary";
      const requestId = ++searchRequestIds[lane];
      const sort = args.sort === "newest" ? "&sort=newest" : "";
      const searchEpoch = typeof mediaSelectionEpoch === "number" ? mediaSelectionEpoch : null;
      const data = await api.get(`/api/youtube/search?q=${encodeURIComponent(query)}&limit=${limit}${sort}`,
        { signal: options.signal });
      if (!current(options) || requestId !== searchRequestIds[lane] || (searchEpoch !== null && searchEpoch !== mediaSelectionEpoch)) return cancelled();
      const entries = Array.isArray(data?.items) ? data.items.slice(0, limit).filter(item =>
        typeof item?.id === "string" && /^[A-Za-z0-9_-]{11}$/.test(item.id)) : [];
      if (!previewSearch) {
        results.clear();
        entries.forEach((item) => results.set(item.id, item));
        searchSelectionEpoch = searchEpoch;
      }
      const publicResults = entries.map((item) => {
        const adapterPin = {};
        adapterPins.set(adapterPin, previewSearch
          ? { ...item, url: `https://www.youtube.com/watch?v=${item.id}` } : item);
        return {
          media_id: item.id, title: String(item.title || "").slice(0, 160),
          creator: String(item.channelTitle || "").slice(0, 100),
          creator_handle: String(item.channelHandle || "").slice(0, 100),
          creator_id: item.channelId || null, published_at: item.publishedAt || null,
          duration_seconds: Number.isFinite(item.duration) ? item.duration : null,
          is_upcoming: Boolean(item.isUpcoming), is_live: Boolean(item.isLive),
          available: item.available !== false, playable: item.playable !== false,
          availability: String(item.availability || ""), adapterPin,
        };
      });
      return { status: "completed", result: { results: publicResults, ...(sort && data?.newestFirst === true ? { newestFirst: true } : {}) } };
    }
    if (action === "play_media") {
      if (!current(options)) return cancelled();
      const operationEpoch = voicePauseEpoch;
      const isPreview = options.intentOwner === "preview";
      if (!isPreview && searchSelectionEpoch !== null && searchSelectionEpoch !== mediaSelectionEpoch) return {status:"cancelled"};
      const pinnedItem = options.previewPin ? adapterPins.get(options.previewPin) : null;
      if ((isPreview || options.previewPin) && (!pinnedItem || pinnedItem.id !== args.media_id))
        return { status: "failed", error: "invalid_preview_pin" };
      const item = pinnedItem || results.get(args.media_id);
      if (!item) return { status: "failed", error: "search_and_select_media_id_first" };
      const owner = options.intentOwnerToken || options.signal || {};
      if (owner && options.expectedPlaybackRevision !== undefined && !ownedRevisions.has(owner))
        ownedRevisions.set(owner, { expected: options.expectedPlaybackRevision, revision: playbackRevision() });
      const selected = await streamYoutubeSearchResult(item, isPreview ? [item] : [...results.values()], {
        signal: options.signal,
        expectedPlaybackRevision: options.expectedPlaybackRevision,
        intentOwner: owner,
        previewCommit: isPreview || Boolean(options.previewPin),
      });
      if (selected === false || !current(options)) return cancelled();
      // A superseding wake may have paused the player while the async play
      // request was still starting. Never allow its late completion to resume.
      if (voicePauseHeld && operationEpoch !== voicePauseEpoch) pausePlayback?.();
      return { status: "accepted", state: stateSnapshot() };
    }
    if (action === "resume_preview") {
      const mediaId = typeof args.media_id === "string" ? args.media_id : "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(mediaId)) return { status: "failed", error: "invalid_media_id" };
      if (!current(options)) return cancelled();
      const state = stateSnapshot();
      if (state.media_id !== mediaId) return cancelled();
      if (state.playback_phase !== "needs_user_gesture" && state.playback_phase !== "paused")
        return { status: "accepted", state };
      if (typeof resumePreviewMedia !== "function") return { status: "unsupported" };
      const owner = options.intentOwnerToken;
      if (owner && options.expectedPlaybackRevision !== undefined)
        ownedRevisions.set(owner, { expected: options.expectedPlaybackRevision, revision: playbackRevision() });
      const resumed = resumePreviewMedia(mediaId, {
        signal: options.signal,
        expectedPlaybackRevision: options.expectedPlaybackRevision,
        userGesture: options.userGesture === true,
        intentOwner: owner,
      });
      if (resumed?.status === "cancelled") return cancelled();
      return resumed || { status: "accepted", state: stateSnapshot() };
    }
    if (action === "seek_relative") {
      if (!current(options)) return cancelled();
      const delta = Number(args?.delta_seconds);
      if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 300) {
        return { status: "failed", error: "invalid_seek_delta" };
      }
      const screen = document.querySelector("#screen");
      if (!replayFn || !screen?.classList.contains("playing")) {
        return { status: "failed", error: "no_active_playback" };
      }
      if (!streamSeek?.seekable || streamSeek?.isLive) {
        return { status: "unsupported", error: "seek_unavailable" };
      }
      const baseTime = playbackPaused && Number.isFinite(pausedResumeAt)
        ? pausedResumeAt
        : number(getStreamCurrentTime?.());
      const target = typeof streamSeekTarget === "function"
        ? streamSeekTarget(baseTime + delta)
        : Math.max(0, baseTime + delta);
      if (playbackPaused) {
        pausedResumeAt = target;
        streamSeek.startAt = target;
        streamSeek.liveAtMs = 0;
        if (typeof updateStreamSeekUi === "function") updateStreamSeekUi(target);
        const video = document.querySelector("#video");
        if (screen.classList.contains("video-mode") && video && Number.isFinite(video.duration)) {
          try { video.currentTime = target; } catch {}
        }
        return { status: "completed", state: stateSnapshot() };
      }
      if (typeof seekStreamTo !== "function") return { status: "unsupported", error: "seek_unavailable" };
      seekStreamTo(target);
      return { status: "accepted", state: stateSnapshot() };
    }
    if (!["pause", "resume", "stop"].includes(action)) return { status: "failed", error: "unknown_action" };
    if (action === "stop") {
      if (!replayFn && stateSnapshot().playback_phase === "idle") return { status: "completed", state: stateSnapshot() };
      stopPlayback?.();
      return { status: "completed", state: stateSnapshot() };
    }
    if (!replayFn || !document.querySelector("#screen")?.classList.contains("playing")) return { status: "failed", error: "no_active_playback" };
    if (action === "pause") pausePlayback?.();
    else {
      const operationEpoch = voicePauseEpoch;
      await resumePlayback?.();
      if (voicePauseHeld && operationEpoch !== voicePauseEpoch) pausePlayback?.();
    }
    const state = stateSnapshot();
    return { status: state.playback_phase === "paused" ? "completed" : "accepted", state };
  }
  function execute(action, args = {}, options = {}) {
    const { signal } = options;
    if (signal?.aborted) return Promise.resolve(cancelled());
    if (!options.intentOwnerToken) options = { ...options, intentOwnerToken: options.signal || {} };
    if (action === "pause_for_voice") {
      // Wake pause is a priority control, never serialized behind a hanging
      // play/resume. There is no queued stale pause left to fire after timeout.
      if (signal?.aborted) return Promise.resolve({status:"cancelled"});
      voicePauseEpoch++;
      voicePauseHeld=true;
      try {
        if (replayFn && document.querySelector("#screen")?.classList.contains("playing")) {
          if (typeof pausePlayback !== "function") throw new Error("pause_unavailable");
          pausePlayback();
        }
        return Promise.resolve({status:"completed",state:stateSnapshot()});
      } catch {
        voicePauseHeld=false;
        return Promise.resolve({status:"failed",error:"wake_pause_failed"});
      }
    }
    if (action === "get_player_state") return executeCommand(action, args, options);
    if (action === "search_media") return executeCommand(action, args, options);
    if (action === "resume_preview") return executeCommand(action, args, options);
    if (action === "stop") return executeCommand(action, args, options);
    if (!["search_media", "play_media", "pause", "resume", "seek_relative", "stop"].includes(action)) return executeCommand(action, args, options);
    const untrack = trackOperation(options, options.intentOwnerToken || null);
    const operation = [...activeOperations].at(-1);
    options = { ...options, _operation: operation };
    const queuedEpoch=voicePauseEpoch;
    const run=()=> {
      if (!current(options) || queuedEpoch!==voicePauseEpoch) { untrack(); return cancelled(); }
      // A new explicit play/resume lifts the wake pause; voice cleanup itself
      // never calls resume and cannot inadvertently lift this fence.
      if (action==="play_media" || action==="resume") voicePauseHeld=false;
      return executeCommand(action, args, options);
    };
    const pending=controlTail.then(run,run);
    controlTail=pending.then(()=>undefined,()=>undefined);
    pending.finally(untrack).catch(()=>{});
    return pending;
  }
  globalThis.YTStreamerMediaAgent = { get_player_state: stateSnapshot, get_playback_revision: playbackRevision, execute };
})();
