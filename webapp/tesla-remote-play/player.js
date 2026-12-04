const $ = (id) => document.getElementById(id);
const state = $("state");
const connectButton = $("connect");
const pairButton = $("pair");
const liveDisconnect = $("liveDisconnect");
const wakeButton = $("wake");
const retryButton = $("retry");
const audioToggle = $("audioToggle");
const qualityBefore = $("qualityBefore");
const qualityDuring = $("quality");
const fullscreenButton = $("fullscreen");
const micToggle = $("micToggle");
let micCaptureRequest = null, micSession = null, micConnected = false;
const diagnosticTimes = new Map();
function playerDiagnostic(event) {
  const now = performance.now();
  const last = diagnosticTimes.get(event);
  if (last !== undefined && now - last < 10000) return;
  diagnosticTimes.set(event, now);
  if (typeof fetch === "function") void fetch("/api/tesla-remote-play/diagnostic", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event }), redirect: "error",
  }).catch(() => {});
}

function renderMic(detail) {
  if (!micToggle) return;
  const live = micSession?.nativeOn === true;
  micToggle.setAttribute("aria-pressed", String(live));
  micToggle.title = live ? "Mute microphone" : micSession ? "Cancel microphone setup" : "Turn on microphone";
  const badge = $("micLive");
  if (badge) badge.hidden = !live;
  const status = $("micStatus");
  if (status) {
    status.textContent = detail || "";
    status.hidden = !detail;
  }
}
function disposeMic(session) {
  if (!session) return;
  if (session.permissionTimer !== undefined) clearTimeout(session.permissionTimer);
  if (session.node) {
    session.node.port.onmessage = null;
    session.node.port.close();
  }
  try { session.source?.disconnect(); session.node?.disconnect(); } catch {}
  for (const track of session.stream?.getTracks() ?? []) track.stop();
  void session.context?.close().catch(() => {});
  if (session.nativeRequested) { try { api?.micSetEnabled(0); } catch {} }
}
function stopMic(detail = "", event) {
  const previous = micSession;
  micSession = null;
  disposeMic(previous);
  renderMic(detail);
  if (event) playerDiagnostic(event);
}
function micAvailable() {
  return micConnected && !stopping && api?.micSetEnabled && api?.micStatus && api?.micWritePcm &&
    micCaptureRequest && navigator.mediaDevices?.getUserMedia;
}
function refreshMic() {
  if (micToggle) micToggle.hidden = !micConnected;
}
async function toggleMic() {
  if (micSession) return stopMic();
  if (!micAvailable()) {
    if (micConnected) stopMic("Microphone unavailable in this browser or session.", "mic_unavailable");
    return;
  }
  const current = { nativeOn: false };
  micSession = current;
  renderMic("Waiting for microphone permission…");
  playerDiagnostic("mic_requested");
  let phase = "audio";
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    try {
      current.context = new Context({ sampleRate: 48000, latencyHint: "interactive" });
    } catch {
      current.context = new Context({ latencyHint: "interactive" });
    }
    if (current.context.sampleRate !== 48000 && current.context.sampleRate !== 44100) {
      return stopMic("This browser opened the microphone at an unsupported rate.", "mic_rate");
    }
    const ready = Promise.all([
      current.context.resume(),
      current.context.audioWorklet.addModule("mic-worklet.js"),
    ]);
    // Handle an early worklet error even while a permission prompt is open.
    void ready.catch(() => {
      if (micSession === current)
        stopMic("Microphone audio setup failed in this browser.", "mic_audio_setup");
    });
    phase = "permission";
    current.permissionTimer = setTimeout(() => {
      if (micSession === current)
        stopMic("Microphone permission timed out. Tap the mic to try again.", "mic_permission_timeout");
    }, 30000);
    const stream = await micCaptureRequest(navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices));
    if (micSession !== current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    clearTimeout(current.permissionTimer);
    current.permissionTimer = undefined;
    current.stream = stream;
    const tracks = stream.getAudioTracks();
    if (!tracks.some(track => track.readyState === "live"))
      return stopMic("No live microphone was found.", "mic_no_track");
    for (const track of tracks)
      track.addEventListener("ended", () => {
        if (micSession === current) stopMic("Microphone disconnected.", "mic_track_ended");
      }, { once: true });
    renderMic("Connecting microphone to PS5…");
    phase = "audio";
    await ready;
    if (micSession !== current || !micAvailable()) return;
    current.source = current.context.createMediaStreamSource(stream);
    current.node = new AudioWorkletNode(current.context, "remote-play-mic");
    phase = "native";
    if (api.micSetEnabled(1) !== 0) throw Error("PS5 microphone unavailable");
    current.nativeRequested = true;
    const deadline = performance.now() + 1500;
    for (;;) {
      if (micSession !== current) return;
      const status = api.micStatus();
      if (status === 2) break;
      if (status !== 1) throw Error("PS5 microphone unavailable");
      if (performance.now() >= deadline)
        return stopMic("The PS5 did not confirm the microphone. Try again.", "mic_native_timeout");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    current.nativeOn = true;
    current.node.port.onmessage = ({ data }) => {
      if (micSession !== current || !micAvailable()) return;
      try {
        if (!(data instanceof Int16Array) || data.length !== 480 ||
            api.micWritePcm(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), data.length) !== 0) {
          stopMic("Microphone stopped: PS5 audio connection unavailable.", "mic_send_failed");
          return;
        }
        current.node.port.postMessage("ready");
      } catch { stopMic("Microphone stopped.", "mic_send_failed"); }
    };
    current.source.connect(current.node);
    current.node.connect(current.context.destination);
    current.node.port.postMessage("ready");
    renderMic();
    playerDiagnostic("mic_enabled");
  } catch (error) {
    if (micSession !== current) return;
    if (phase === "native")
      stopMic("The PS5 microphone connection could not start.", "mic_native_failed");
    else if (phase === "audio")
      stopMic("Microphone audio setup failed in this browser.", "mic_audio_setup");
    else if (error?.name === "NotFoundError")
      stopMic("No microphone was found.", "mic_no_track");
    else
      stopMic("Could not start microphone. Check browser permissions and try again.",
        error?.name === "NotAllowedError" ? "mic_permission_denied" : "mic_capture_failed");
  }
}
micToggle?.addEventListener("click", () => void toggleMic());
const videoStage = document.querySelector(".video-stage");
const player = $("player");
const canvas = $("screen");
const context = canvas.getContext("2d", { alpha: false });
var Module = {
  locateFile(path) {
    return new URL(path, document.baseURI).href;
  },
  onRuntimeInitialized() {
    window.__chiakiWasmReady = 1;
  },
};
// Gamepad standard mapping to Chiaki's button bits.
const buttonMapping = [
  [0, 1], [1, 2], [2, 4], [3, 8], [4, 256], [5, 512],
  [8, 8192], [9, 4096], [10, 1024], [11, 2048],
  [12, 64], [13, 128], [14, 16], [15, 32], [16, 32768], [17, 16384],
];
const VIDEO_PENDING_LIMIT = 6;
const VIDEO_MAX_AGE_MS = 150;
const IDR_REQUEST_INTERVAL_MS = 500;
const IDR_MAX_REQUESTS = 3;
const VIDEO_STALL_MS = 1500;
const pendingVideo = new Map();
const INPUT_INTERVAL_MS = 16;
const LATENCY_INPUT_INTERVAL_MS = 8;
const INPUT_EDGE_LIMIT = 8;
const INPUT_MAX_AGE_MS = 100;
const idleInput = [0, 0, 0, 0, 0, 0, 0];
const controllerLabel = $("controller");
let api,
  consoleInfo,
  configured = false,
  active = false,
  connecting = false,
  stopping = false,
  expandedFallback = false,
  wasNativeFullscreen = false,
  fullscreenHideTimer = null;
let consolePower = "unknown",
  connectionAttempt = 0;
let decoderGeneration = 0,
  checkedVideoConfig,
  nextIdrAt = 0,
  idrTimer,
  idrRequests = 0,
  recoveringVideo = false,
  lastDrawAt = 0,
  lastDrawTimestamp = -1,
  videoWatchdogSince = 0;
let decoderSetup,
  sessionFps = 60,
  latencyMode = false;
let videoDecoder,
  audioContext,
  audioNode,
  audioGain,
  frameTime = 0,
  haveKeyframe = false,
  parameterSets = [],
  audioChannels = 2,
  audioRate = 48000,
  selectedPad = null,
  displayedPad = null,
  lastInput = idleInput,
  sampledInput = idleInput,
  pendingNeutral = false,
  neutralDeadline = 0,
  inputSuppressed = false,
  lastInputPollAt = -Infinity,
  inputTimer;
const pendingEdges = [];
let decodedFrames = 0,
  measuredFps = 0,
  firstPictureAt = 0,
  sessionStartedAt = 0,
  sessionStopListener = null,
  muted = false,
  inertSiblings = [];
const QUALITY_PROFILES = {
  540: { resolution: 2, fps: 30, bitrate: 4500 },
  720: { resolution: 3, fps: 60, bitrate: 8000 },
  "720-latency": { resolution: 3, fps: 60, bitrate: 5500, latency: true },
  1080: { resolution: 4, fps: 60, bitrate: 15000 },
};
const hasQualityProfile = (value) => Object.hasOwn(QUALITY_PROFILES, value);
const report = (message) => {
  state.textContent = message;
};
const failure = () =>
  report("Connection failed. Check console, network and sign-in, then retry.");
const returnTargets = new Set([
  "/?mode=browse&ui=classic",
  "/?mode=browse&ui=new",
]);
const requestedReturn = new URLSearchParams(location.search).get("returnTo");
// Opt-in, session-local measurements. All times are browser-local and the
// snapshot contains numbers only. Keep a bounded window for percentiles.
const metrics = new URLSearchParams(location.search).get("diagnostics") === "1"
  ? createMetrics()
  : null;
function createMetrics() {
  const measurements = new Map();
  const arrivals = new Map();
  const counts = Object.create(null);
  const limit = 512;
  let lastDraw, lastPoll, audio;
  function sample(name, value) {
    let series = measurements.get(name);
    if (!series) measurements.set(name, series = { samples: [], count: 0, max: 0 });
    series.samples[series.count++ % limit] = value;
    series.max = Math.max(series.max, value);
  }
  function count(name) { counts[name] = (counts[name] || 0) + 1; }
  const diagnostic = {
    sample, count,
    discardVideo() { arrivals.clear(); },
    submit(timestamp, receivedAt, queue) {
      arrivals.set(timestamp, { receivedAt, submittedAt: performance.now() });
      if (arrivals.size > limit) arrivals.delete(arrivals.keys().next().value);
      sample("decodeQueue", queue);
    },
    decoded(timestamp, now) {
      const entry = arrivals.get(timestamp);
      arrivals.delete(timestamp);
      if (entry) sample("decodeMs", now - entry.submittedAt);
      count("decoded");
      return entry?.receivedAt;
    },
    draw(receivedAt, now) {
      if (receivedAt !== undefined) sample("receiveToDrawMs", now - receivedAt);
      if (lastDraw !== undefined) {
        const gap = now - lastDraw;
        sample("drawGapMs", gap);
        if (gap > 1000) count("freezesOver1s");
      }
      lastDraw = now;
      count("drawn");
    },
    poll(now, interval = 16) {
      if (lastPoll !== undefined) sample("pollLateMs", Math.max(0, now - lastPoll - interval));
      lastPoll = now;
      count("polls");
    },
    audio(data) {
      sample("audioQueueMs", data.queueMs);
      audio = { emptyFrames: data.emptyFrames, outputFrames: data.outputFrames, outputRate: data.outputRate };
    },
  };
  Object.defineProperty(window, "teslaRemotePlayDiagnostics", {
    value: () => ({
      counts: { ...counts },
      measurements: Object.fromEntries([...measurements].map(([name, series]) => {
        const sorted = [...series.samples].sort((a, b) => a - b);
        const p = fraction => Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 100) / 100;
        return [name, { count: series.count, p50: p(.5), p95: p(.95), max: Math.round(series.max * 100) / 100 }];
      })),
      ...(audio && { audio }),
    }),
  });
  return diagnostic;
}
document.querySelector(".back").href = returnTargets.has(requestedReturn)
  ? requestedReturn
  : "/";
const savedQuality = sessionStorage.getItem("tesla-remote-play-quality");
if (hasQualityProfile(savedQuality)) {
  qualityBefore.value = savedQuality;
  qualityDuring.value = savedQuality;
}
function saveQuality(value) {
  const selection = hasQualityProfile(value) ? value : "720";
  qualityBefore.value = selection;
  qualityDuring.value = selection;
  sessionStorage.setItem("tesla-remote-play-quality", selection);
}
function isVideoFullscreen() {
  return document.fullscreenElement === videoStage ||
    document.webkitFullscreenElement === videoStage || expandedFallback;
}
function showFullscreenControl() {
  clearTimeout(fullscreenHideTimer);
  fullscreenHideTimer = null;
  videoStage.classList.remove("fullscreen-controls-idle");
  fullscreenButton.inert = false;
  audioToggle.inert = false;
  if (micToggle) micToggle.inert = false;
  if (isVideoFullscreen()) {
    fullscreenHideTimer = setTimeout(() => {
      fullscreenHideTimer = null;
      if (!isVideoFullscreen()) return;
      videoStage.classList.add("fullscreen-controls-idle");
      fullscreenButton.inert = true;
      audioToggle.inert = true;
      if (micToggle) micToggle.inert = true;
    }, 5000);
  }
}
function updateFullscreenControls() {
  const native = document.fullscreenElement === videoStage ||
    document.webkitFullscreenElement === videoStage;
  if (native || wasNativeFullscreen) expandedFallback = false;
  wasNativeFullscreen = native;
  const shown = native || expandedFallback;
  player.classList.toggle("expanded-player", shown);
  fullscreenButton.title = shown ? "Exit full screen" : "Full screen";
  fullscreenButton.setAttribute("aria-label", fullscreenButton.title);
  fullscreenButton.setAttribute("aria-pressed", String(shown));
  fullscreenButton.querySelector(".fullscreen-glyph").textContent = shown ? "⤡" : "⛶";
  document.body.classList.toggle("player-expanded", shown);
  if (expandedFallback && !inertSiblings.length) {
    inertSiblings = Array.from(player.parentElement.children)
      .filter((element) => element !== player)
      .map((element) => [element, element.inert]);
    for (const [element] of inertSiblings) element.inert = true;
  } else if (!expandedFallback && inertSiblings.length) {
    for (const [element, wasInert] of inertSiblings) element.inert = wasInert;
    inertSiblings = [];
  }
  showFullscreenControl();
}
async function enterFullscreen() {
  if (isVideoFullscreen()) {
    await exitFullscreen();
    return;
  }
  try {
    if (videoStage.requestFullscreen) {
      await videoStage.requestFullscreen({ navigationUI: "hide" });
    } else if (videoStage.webkitRequestFullscreen) {
      await videoStage.webkitRequestFullscreen();
    } else {
      throw Error("unsupported");
    }
    if (document.fullscreenElement !== videoStage &&
        document.webkitFullscreenElement !== videoStage)
      throw Error("not entered");
    updateFullscreenControls();
  } catch {
    // Tesla browsers without native Fullscreen support still get a
    // viewport-sized VIDEO; no quality, disconnect or other settings row.
    expandedFallback = true;
    updateFullscreenControls();
  }
}
async function exitFullscreen() {
  if (document.fullscreenElement === videoStage && document.exitFullscreen) {
    try { await document.exitFullscreen(); } catch {}
  } else if (document.webkitFullscreenElement === videoStage && document.webkitExitFullscreen) {
    try { await document.webkitExitFullscreen(); } catch {}
  }
  expandedFallback = false;
  updateFullscreenControls();
  fullscreenButton.focus();
}
document.addEventListener("fullscreenchange", updateFullscreenControls);
document.addEventListener("webkitfullscreenchange", updateFullscreenControls);
fullscreenButton.addEventListener("click", () => void enterFullscreen());
videoStage.addEventListener("pointermove", () => {
  if (isVideoFullscreen()) showFullscreenControl();
});
videoStage.addEventListener("pointerdown", () => {
  if (isVideoFullscreen()) showFullscreenControl();
});
videoStage.addEventListener("touchstart", () => {
  if (isVideoFullscreen()) showFullscreenControl();
}, { passive: true });
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && expandedFallback) {
    event.preventDefault();
    void exitFullscreen();
  } else if (isVideoFullscreen()) showFullscreenControl();
});
qualityBefore.addEventListener("change", () =>
  saveQuality(qualityBefore.value),
);
qualityDuring.addEventListener("change", () =>
  saveQuality(qualityDuring.value),
);
function annexB(bytes) {
  const result = [];
  let start = -1;
  for (let i = 0; i + 3 < bytes.length; ) {
    const prefix =
      bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1
        ? 3
        : bytes[i] === 0 &&
            bytes[i + 1] === 0 &&
            bytes[i + 2] === 0 &&
            bytes[i + 3] === 1
          ? 4
          : 0;
    if (!prefix) {
      i++;
      continue;
    }
    if (start >= 0 && i > start) result.push(bytes.subarray(start, i));
    start = i + prefix;
    i = start;
  }
  if (start >= 0 && start < bytes.length) result.push(bytes.subarray(start));
  return result;
}
const nalType = (nal) => nal[0] & 31;
function lengthPrefix(nals) {
  const output = new Uint8Array(
    nals.reduce((total, nal) => total + 4 + nal.length, 0),
  );
  const view = new DataView(output.buffer);
  let offset = 0;
  for (const nal of nals) {
    view.setUint32(offset, nal.length);
    output.set(nal, offset + 4);
    offset += 4 + nal.length;
  }
  return output;
}
function avcConfig(sps, pps) {
  const result = new Uint8Array(11 + sps.length + pps.length);
  let i = 0;
  result.set([1, sps[1], sps[2], sps[3], 255, 225], i);
  i += 6;
  result[i++] = sps.length >> 8;
  result[i++] = sps.length & 255;
  result.set(sps, i);
  i += sps.length;
  result[i++] = 1;
  result[i++] = pps.length >> 8;
  result[i++] = pps.length & 255;
  result.set(pps, i);
  return result;
}
function stopKeyframeRequests() {
  clearTimeout(idrTimer);
  idrTimer = undefined;
}
function clearVideoRecovery() {
  if (recoveringVideo) $("recoveryStatus").hidden = true;
  stopKeyframeRequests();
  idrRequests = 0;
  recoveringVideo = false;
}
function retireVideo() {
  decoderGeneration++;
  if (videoDecoder && videoDecoder.state !== "closed") videoDecoder.close();
  decoderSetup = undefined;
  videoDecoder = undefined;
  haveKeyframe = false;
  pendingVideo.clear();
  metrics?.discardVideo();
}
function canRequestKeyframe() {
  return active && !stopping && firstPictureAt && !document.hidden &&
    api?.requestIdr && api.netReady() === 1;
}
function requestKeyframe() {
  if (!recoveringVideo || idrTimer !== undefined || !canRequestKeyframe()) return;
  const now = performance.now();
  if (now >= nextIdrAt) {
    if (idrRequests >= IDR_MAX_REQUESTS) {
      metrics?.count("videoRecoveryExhausted");
      const message = "Picture recovery timed out. Retry in a fresh session.";
      playerDiagnostic("video_recovery_timeout");
      endInterruptedSession(message);
      return;
    }
    nextIdrAt = now + IDR_REQUEST_INTERVAL_MS;
    idrRequests++;
    metrics?.count("idrRequests");
    api.requestIdr();
  }
  idrTimer = setTimeout(() => {
    idrTimer = undefined;
    requestKeyframe();
  }, Math.max(1, nextIdrAt - now));
}
function videoInterrupted(reason, request = true) {
  retireVideo();
  metrics?.count(reason);
  if (request && firstPictureAt) {
    if (!recoveringVideo) {
      $("recoveryStatus").hidden = false;
      playerDiagnostic("video_recovering");
    }
    recoveringVideo = true;
    requestKeyframe();
  }
}
function checkVideoStall(now) {
  if (!canRequestKeyframe() ||
      now - Math.max(lastDrawAt, videoWatchdogSince) < VIDEO_STALL_MS) return;
  if (recoveringVideo) requestKeyframe();
  else videoInterrupted("stalledVideo");
}
function sameNal(left, right) {
  return left?.length === right.length && right.every((value, index) => value === left[index]);
}
function showObservedVideo() {
  $("observed").textContent =
    "Observed: H.264 · " + canvas.width + "×" + canvas.height +
    " · about " + measuredFps + " fps";
}
async function configureDecoder(sps, pps, generation) {
  let config = checkedVideoConfig;
  if (!config) {
    const codec = "avc1." + [sps[1], sps[2], sps[3]]
      .map(value => value.toString(16).padStart(2, "0")).join("");
    config = { codec, description: avcConfig(sps, pps), optimizeForLatency: true };
    const support = await VideoDecoder.isConfigSupported(config);
    if (generation !== decoderGeneration || stopping || !active) return;
    if (!support.supported) throw Error("H264 unsupported");
    checkedVideoConfig = config;
  }
  const decoder = new VideoDecoder({
    output(frame) {
      try {
        if (generation !== decoderGeneration || stopping || !active) return;
        const now = performance.now();
        const receivedAt = metrics?.decoded(frame.timestamp, now);
        if (latencyMode) {
          const arrival = pendingVideo.get(frame.timestamp);
          pendingVideo.delete(frame.timestamp);
          if (arrival === undefined) return;
          if (now - arrival > VIDEO_MAX_AGE_MS) {
            metrics?.count("agedOutput");
            return;
          }
        }
        if (frame.timestamp <= lastDrawTimestamp) {
          metrics?.count("outOfOrderOutput");
          return;
        }
        const resized = canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight;
        if (resized) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        context.drawImage(frame, 0, 0, canvas.width, canvas.height);
        lastDrawAt = performance.now();
        lastDrawTimestamp = frame.timestamp;
        if (recoveringVideo) playerDiagnostic("video_recovered");
        clearVideoRecovery();
        metrics?.draw(receivedAt, lastDrawAt);
        decodedFrames++;
        if (!firstPictureAt) {
          $("overlay").hidden = true;
          showObservedVideo();
          firstPictureAt = performance.now();
          connecting = false;
          report("Connected · first picture in " +
            ((firstPictureAt - sessionStartedAt) / 1000).toFixed(1) + " s");
        } else if (resized) showObservedVideo();
      } finally {
        frame.close();
      }
    },
    error() {
      if (generation !== decoderGeneration || stopping || !active) return;
      videoInterrupted("decoderErrors");
    },
  });
  try {
    decoder.configure(config);
    videoDecoder = decoder;
  } catch (error) {
    if (decoder.state !== "closed") decoder.close();
    throw error;
  }
}
async function onVideo(ptr, size, lost) {
  if (!active || stopping || !size) return;
  const now = latencyMode || metrics ? performance.now() : undefined;
  if (latencyMode && now - lastInputPollAt >= LATENCY_INPUT_INTERVAL_MS) pollInputAt(now);
  metrics?.count("videoReceived");
  if (lost) metrics?.count("lossCallbacks");

  // The port owns this memory. Only the parameter sets and a configuring
  // callback's access unit need a copy beyond this synchronous callback.
  const bytes = Module.HEAPU8.subarray(ptr, ptr + size);
  let units = annexB(bytes);
  const key = units.some(nal => nalType(nal) === 5);
  if (lost) {
    if (latencyMode) videoInterrupted("lossRecovery", !key);
    else haveKeyframe = false;
  }

  for (const nal of units) {
    const type = nalType(nal);
    if (type !== 7 && type !== 8) continue;
    if (sameNal(parameterSets[type], nal)) continue;
    parameterSets[type] = nal.slice();
    if (latencyMode && (checkedVideoConfig || decoderSetup)) {
      checkedVideoConfig = undefined;
      retireVideo();
    }
  }
  const vcl = units.filter(nal => ![7, 8, 9].includes(nalType(nal)));
  const hasPicture = vcl.some(nal => nalType(nal) >= 1 && nalType(nal) <= 5);
  if (latencyMode) {
    const oldest = pendingVideo.values().next().value;
    if (videoDecoder && (videoDecoder.decodeQueueSize >= VIDEO_PENDING_LIMIT ||
        pendingVideo.size >= VIDEO_PENDING_LIMIT || now - oldest > VIDEO_MAX_AGE_MS)) {
      videoInterrupted("decodeOverload", !key);
    }
    if (!key && !haveKeyframe) {
      if (hasPicture) {
        metrics?.count("waitingForIdrDrops");
        if (parameterSets[7] && parameterSets[8] && firstPictureAt && !recoveringVideo) {
          recoveringVideo = true;
          requestKeyframe();
        }
      }
      return;
    }
  }
  if (!videoDecoder && parameterSets[7] && parameterSets[8]) {
    if (decoderSetup) {
      metrics?.count("configuringDrops");
      return;
    }
    // WASM releases its buffer once the callback returns to C.
    units = vcl.map(nal => nal.slice());
    const generation = decoderGeneration;
    decoderSetup ??= configureDecoder(parameterSets[7], parameterSets[8], generation);
    try {
      await decoderSetup;
    } catch (error) {
      if (generation === decoderGeneration) {
        if (!firstPictureAt) throw error;
        videoInterrupted("decoderErrors");
      }
      return;
    } finally {
      if (generation === decoderGeneration) decoderSetup = undefined;
    }
    if (generation !== decoderGeneration || stopping || !active) return;
  } else units = vcl;
  if (!videoDecoder || !hasPicture || (!key && !haveKeyframe)) return;
  frameTime += Math.round(1e6 / sessionFps);
  const timestamp = frameTime;
  try {
    const chunk = new EncodedVideoChunk({
      type: key ? "key" : "delta",
      timestamp,
      data: lengthPrefix(units),
    });
    if (latencyMode) {
      pendingVideo.set(timestamp, now);
      metrics?.sample("videoPending", pendingVideo.size);
    }
    metrics?.submit(timestamp, now, videoDecoder.decodeQueueSize + 1);
    videoDecoder.decode(chunk);
    if (key) haveKeyframe = true;
  } catch {
    videoInterrupted("decoderErrors");
  }
}
async function ensureAudio() {
  if (audioContext) return audioContext.resume();
  audioContext = new AudioContext({ latencyHint: "interactive" });
  audioGain = audioContext.createGain();
  audioGain.gain.value = muted ? 0 : 1;
  audioGain.connect(audioContext.destination);
  await audioContext.resume();
  await audioContext.audioWorklet.addModule("audio-worklet.js");
  audioNode = new AudioWorkletNode(audioContext, "chiaki-audio-output", {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
  });
  audioNode.connect(audioGain);
  if (metrics) {
    audioNode.port.onmessage = ({ data }) => metrics.audio(data);
    audioNode.port.postMessage({ diagnostics: true });
  }
  audioNode.port.postMessage({ sourceRate: audioRate });
}
function onAudio(ptr, count) {
  if (!active || !audioNode) return;
  metrics?.count("audioReceived");
  const pcm = Module.HEAP16.slice(ptr / 2, ptr / 2 + count * audioChannels);
  audioNode.port.postMessage({ pcm, channels: audioChannels }, [pcm.buffer]);
}
function bindWasm() {
  api = {
    init: Module.cwrap("chiaki_wasm_init", "number", ["string"]),
    netReady: Module.cwrap("chiaki_wasm_net_ready", "number", []),
    fini: typeof Module._chiaki_wasm_fini === "function"
      ? Module.cwrap("chiaki_wasm_fini", null, [])
      : null,
    regist: Module.cwrap("chiaki_wasm_regist", "number", [
      "string",
      "number",
      "string",
      "number",
      "number",
    ]),
    sessionStart: Module.cwrap("chiaki_wasm_session_start", "number", [
      "string",
      "string",
      "string",
      "number",
      "number",
      "number",
      "number",
      "number",
    ]),
    requestIdr: typeof Module._chiaki_wasm_session_request_idr === "function"
      ? Module.cwrap("chiaki_wasm_session_request_idr", "number", [])
      : null,
    sessionStop: Module.cwrap("chiaki_wasm_session_stop", null, []),
    sessionSetController: Module.cwrap(
      "chiaki_wasm_session_set_controller",
      "number",
      [
        "number",
        "number",
        "number",
        "number",
        "number",
        "number",
        "number",
        "number",
        "number",
        "number",
      ],
    ),
  };
  if (typeof Module._chiaki_wasm_session_mic_enable === "function" &&
      typeof Module._chiaki_wasm_session_mic_write === "function" &&
      typeof Module._chiaki_wasm_session_mic_status === "function") {
    api.micSetEnabled = Module.cwrap("chiaki_wasm_session_mic_enable", "number", ["number"]);
    api.micStatus = Module.cwrap("chiaki_wasm_session_mic_status", "number", []);
    api.micWritePcm = Module.cwrap("chiaki_wasm_session_mic_write", "number", ["array", "number"]);
    void import("/teslamon-capture.js").then(({ requestTeslaMicrophone }) => {
      micCaptureRequest = requestTeslaMicrophone;
      refreshMic();
    }).catch(() => {});
  }
  Module.onLog = () => {};
  Module.onVideo = (ptr, size, lost) =>
    void onVideo(ptr, size, lost).catch(failure);
  Module.onAudioSettings = (channels, rate) => {
    audioChannels = channels || 2;
    audioRate = rate || 48000;
    audioNode?.port.postMessage({ sourceRate: audioRate });
  };
  Module.onAudio = onAudio;
  Module.onEvent = (type) => {
    if (type === "connected") {
      micConnected = true;
      refreshMic();
      active = true;
      connecting = false;
      report("Connected · waiting for first picture");
      $("overlay").textContent = "Waiting for first picture…";
    }
    if (type === "quit") {
      micConnected = false;
      stopMic();
      refreshMic();
      neutralInput();
      clearVideoRecovery();
      retireVideo();
      if (sessionStopListener) sessionStopListener();
      else if (active && !stopping) {
        playerDiagnostic("session_ended");
        endInterruptedSession("PS5 session ended. Retry in a fresh session.");
      }
    }
    if (type === "pin")
      report(
        "PS5 requested a sign-in PIN. Complete account sign-in on the console, then retry.",
      );
  };
  Module.onRegist = (info) => {
    if (!info.ok) {
      connecting = false;
      $("pin").value = "";
      $("accountId").value = "";
      startFreshDocument("Pairing failed. Check the code and try again.");
      return;
    }
    const registration = { registKey: info.registKey, morning: info.morning };
    fetch("/api/tesla-remote-play/console", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(registration),
    })
      .then((response) => {
        if (!response.ok) throw Error("save");
        consoleInfo.registration = registration;
        startFreshDocument(
          "PS5 paired. Registration is stored for your signed-in account.",
        );
      })
      .catch(() =>
        startFreshDocument(
          "Pairing completed, but saving failed. Check sign-in and retry.",
        ),
      );
    $("pin").value = "";
    $("accountId").value = "";
  };
}
function startFreshDocument(message, failed = false) {
  micConnected = false;
  stopMic();
  if (message) sessionStorage.setItem("tesla-remote-play-message", message);
  if (failed) sessionStorage.setItem("tesla-remote-play-failed", "1");
  location.replace(location.pathname + location.search);
}
function browserLimitation() {
  if (
    !window.isSecureContext ||
    !crossOriginIsolated ||
    typeof SharedArrayBuffer !== "function"
  )
    return "Browser isolation and shared memory are required.";
  if (typeof VideoDecoder !== "function")
    return "This browser lacks the WebCodecs video decoder.";
  if (typeof AudioWorkletNode !== "function")
    return "This browser lacks AudioWorklet output.";
  return null;
}
async function loadRuntime() {
  if (window.__chiakiWasmReady && Module.cwrap) return;
  await new Promise((resolve, reject) => {
    Module.onRuntimeInitialized = () => {
      window.__chiakiWasmReady = 1;
      resolve();
    };
    Module.onAbort = () => reject(Error("WASM startup failed"));
    const script = document.createElement("script");
    script.src = "chiaki.js";
    script.onerror = () => reject(Error("WASM load failed"));
    document.head.append(script);
    setTimeout(() => reject(Error("WASM startup timed out")), 45000);
  });
}
async function prepareConnection() {
  const limitation = browserLimitation();
  if (limitation) throw new Error(limitation);
  try {
    await loadRuntime();
    bindWasm();
  } catch {
    throw new Error(
      "The Chiaki player could not start. Use Retry to reload it.",
    );
  }
  try {
    const url =
      (location.protocol === "https:" ? "wss" : "ws") +
      "://" +
      location.host +
      "/tesla-remote-play/posix-net";
    if (api.init(url) !== 0) throw Error("relay");
    const until = Date.now() + 8000;
    while (api.netReady() !== 1 && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 100));
    if (api.netReady() !== 1) throw Error("relay");
  } catch {
    throw new Error(
      "The relay did not connect. Check sign-in, another player, and the network.",
    );
  }
}
async function loadConsole() {
  const response = await fetch("/api/tesla-remote-play/console", {
    cache: "no-store",
  });
  if (!response.ok) throw Error("console");
  consoleInfo = await response.json();
  if (
    typeof consoleInfo.host !== "string" ||
    !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(consoleInfo.host)
  )
    throw Error("console missing");
  configured = true;
  pairButton.disabled = false;
  wakeButton.disabled = !consoleInfo.registration;
  await refreshConsolePower();
}
async function refreshConsolePower() {
  if (!consoleInfo?.registration) {
    consolePower = "unknown";
    connectButton.textContent = "Connect";
    connectButton.disabled = !configured;
    $("help").textContent = configured
      ? "PS5 address configured. Pair it once, then connect."
      : "Configure the home PS5 before connecting.";
    return consolePower;
  }
  const power = await readConsolePower();
  if (active || connecting) return consolePower;
  consolePower = power;
  connectButton.textContent =
    consolePower === "standby" ? "Wake PS5 and connect" : "Connect";
  connectButton.disabled = !configured;
  $("help").textContent =
    consolePower === "standby"
      ? "The PS5 is in rest mode. Use Wake PS5 and connect to start it, then open Remote Play."
      : consolePower === "ready"
        ? "Registered PS5 is ready. Pair again only to replace registration."
        : "Registered PS5 power is unknown. Connect tries the current state. Use Wake PS5 if it is in rest mode.";
  return consolePower;
}
async function readConsolePower() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch("/api/tesla-remote-play/power", {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return "unknown";
    const result = await response.json();
    return ["ready", "standby"].includes(result.power)
      ? result.power
      : "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timeout);
  }
}
async function requestConsoleWake() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch("/api/tesla-remote-play/wake", {
      method: "POST",
      signal: controller.signal,
    });
    return response.status === 204;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}
async function refreshStatus() {
  let response;
  let terminalAccess = false;
  try {
    response = await fetch("/api/tesla-remote-play/status", {
      cache: "no-store",
      redirect: "manual",
    }).catch(() => null);
    if (!response) {
      if (!active && !connecting && !stopping)
        report("Cannot check Remote Play access. Check your network.");
      return;
    }
    if (response.type === "opaqueredirect") throw Error("access");
    if (!response.ok) {
      if ([401, 403, 404].includes(response.status)) throw Error("access");
      return;
    }
    const data = await response.json();
    if (!data.available || (!data.configured && (active || connecting))) {
      terminalAccess = true;
      throw Error("closed");
    }
    if (!data.configured) {
      configured = false;
      consoleInfo = null;
      consolePower = "unknown";
      connectButton.disabled = true;
      pairButton.disabled = true;
      wakeButton.disabled = true;
    }
    if (!active && !connecting && !stopping)
      report(
        data.configured
          ? "Ready · signed in"
          : "Relay closed until the PS5 is configured",
      );
    if (data.configured && !active && !connecting) await loadConsole();
  } catch {
    if (active || connecting) {
      if (!terminalAccess && (!response ||
        (response.type !== "opaqueredirect" &&
          ![401, 403, 404].includes(response.status))))
        return;
      micConnected = false;
      stopMic();
      refreshMic();
      neutralInput();
      clearVideoRecovery();
      retireVideo();
      try {
        api?.sessionStop();
      } catch {}
      active = false;
      connecting = false;
      location.replace("/");
      return;
    }
    configured = false;
    consoleInfo = null;
    connectButton.disabled = true;
    pairButton.disabled = true;
    wakeButton.disabled = true;
    report("Tesla Remote Play is unavailable or sign-in expired.");
    $("help").textContent =
      "Configure the home PS5 before connecting. Return to the site and sign in again if needed.";
  }
}
async function pair() {
  const pin = $("pin").value.trim(),
    accountId = $("accountId").value.trim();
  if (!/^\d{8}$/.test(pin) || !/^[A-Za-z0-9+/]{11}=$/.test(accountId)) {
    report("Enter the 8-digit pairing code and base64 8-byte PSN account ID.");
    return;
  }
  if (connecting || active) return;
  pairButton.disabled = true;
  connecting = true;
  $("pin").value = "";
  $("accountId").value = "";
  try {
    await prepareConnection();
    if (api.regist(consoleInfo.host, Number(pin), accountId, 1, 0) !== 0) {
      throw Error(
        "Pairing could not start. Check the connection and try again.",
      );
    }
    report("Pairing request sent to the configured PS5.");
    setTimeout(
      () =>
        startFreshDocument(
          "Pairing did not finish. Open Pair Device for a fresh code.",
        ),
      30_000,
    );
  } catch (error) {
    startFreshDocument(error.message);
  }
}
async function connect() {
  if (!consoleInfo?.registration) {
    $("pairing").open = true;
    report("Pair this console before connecting.");
    return;
  }
  if (active || connecting) return;
  const attempt = ++connectionAttempt;
  const wakeAndConnect =
    connectButton.textContent === "Wake PS5 and connect";
  connecting = true;
  connectButton.disabled = true;
  liveDisconnect.disabled = false;
  player.hidden = false;
  $("overlay").hidden = false;
  $("overlay").textContent = "Starting PS5 session…";
  player.scrollIntoView({ behavior: "smooth", block: "center" });
  retireVideo();
  checkedVideoConfig = undefined;
  clearVideoRecovery();
  nextIdrAt = 0;
  lastDrawAt = 0;
  lastDrawTimestamp = -1;
  videoWatchdogSince = 0;
  parameterSets = [];
  frameTime = 0;
  firstPictureAt = 0;
  sessionStartedAt = performance.now();
  retryButton.hidden = true;
  try {
    const limitation = browserLimitation();
    if (limitation) throw Error(limitation);
    try {
      await ensureAudio();
    } catch {
      throw Error("Audio output could not start. Use Retry to try again.");
    }
    if (attempt !== connectionAttempt) return;
    if (wakeAndConnect) {
      if (!(await requestConsoleWake()))
        throw Error("The PS5 wake request failed. Use Wake PS5 and try again.");
      const deadline = Date.now() + 45_000;
      report("Wake request sent. Waiting for the PS5…");
      $("overlay").textContent = "Waking PS5…";
      let ready = false;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (attempt !== connectionAttempt) return;
        const power = await readConsolePower();
        if (attempt !== connectionAttempt) return;
        if (power === "ready") {
          ready = true;
          break;
        }
      }
      if (attempt !== connectionAttempt) return;
      if (!ready)
        throw Error("PS5 did not wake in time. Use Wake PS5 and try again.");
      report("PS5 is ready. Starting Remote Play…");
      $("overlay").textContent = "Starting PS5 session…";
    }
    await prepareConnection();
    if (attempt !== connectionAttempt) return;
    const profile = hasQualityProfile(qualityDuring.value)
      ? QUALITY_PROFILES[qualityDuring.value]
      : QUALITY_PROFILES[720];
    sessionFps = profile.fps;
    latencyMode = profile.latency === true;
    scheduleInputPolling();
    if (
      api.sessionStart(
        consoleInfo.host,
        consoleInfo.registration.registKey,
        consoleInfo.registration.morning,
        1,
        profile.resolution,
        sessionFps,
        0,
        profile.bitrate,
      ) !== 0
    )
      throw Error("The PS5 session did not start. Use Retry to try again.");
    active = true;
    report("Connecting to PS5…");
    setTimeout(() => {
      if (attempt === connectionAttempt && active && !firstPictureAt) {
        playerDiagnostic("first_picture_timeout");
        endInterruptedSession("No picture received from the PS5. Retry in a fresh session.");
      }
    }, 45_000);
  } catch (error) {
    if (attempt !== connectionAttempt) return;
    connecting = false;
    stopping = true;
    liveDisconnect.disabled = true;
    try {
      api?.sessionStop();
    } catch {}
    startFreshDocument(error.message, true);
  }
}
function sameInput(left, right) {
  return left.every((value, index) => value === right[index]);
}
function submitInput(values, polledAt) {
  if (api.sessionSetController(...values, 0, 0, 0) !== 0) {
    metrics?.count("inputRejected");
    return false;
  }
  lastInput = values;
  metrics?.count("inputAccepted");
  if (polledAt !== undefined) metrics?.sample("pollToWasmMs", performance.now() - polledAt);
  return true;
}
function neutralInput() {
  pendingEdges.length = 0;
  sampledInput = idleInput;
  if (!active || !api?.sessionSetController) return;
  if (!pendingNeutral && sameInput(lastInput, idleInput)) return;
  if (!pendingNeutral) neutralDeadline = performance.now() + INPUT_MAX_AGE_MS;
  pendingNeutral = true;
  try {
    pendingNeutral = !submitInput(idleInput);
  } catch {}
}
async function disconnect(
  message = "Disconnected. The PS5 remains in its current power state.",
) {
  if (stopping) return;
  connectionAttempt++;
  micConnected = false;
  stopMic();
  refreshMic();
  const waitingToConnect = connecting && !active;
  neutralInput();
  stopping = true;
  clearVideoRecovery();
  retireVideo();
  liveDisconnect.disabled = true;
  if (active || connecting) {
    const stopped = new Promise((resolve) => {
      sessionStopListener = resolve;
    });
    try {
      api?.sessionStop();
    } catch {}
    if (waitingToConnect) {
      active = false;
      connecting = false;
      startFreshDocument("Connection cancelled.");
      return;
    }
    await Promise.race([
      stopped,
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
  active = false;
  connecting = false;
  startFreshDocument(message);
}
async function wakeConsole() {
  if (!consoleInfo?.registration || connecting || active) return;
  connecting = true;
  wakeButton.disabled = true;
  try {
    if (!(await requestConsoleWake())) throw Error("wake");
    report("Wake request sent to the configured PS5.");
    setTimeout(
      () => startFreshDocument("Wake request sent to the configured PS5."),
      2500,
    );
  } catch {
    failure();
    wakeButton.disabled = false;
    startFreshDocument(
      "Wake request could not be sent. Check the connection and try again.",
    );
  }
}
function selectedGamepad() {
  const pads = navigator.getGamepads?.() || [];
  if (selectedPad !== null && pads[selectedPad]?.connected) return pads[selectedPad];
  selectedPad = null;
  for (const pad of pads) {
    if (!pad?.connected) continue;
    selectedPad = pad.index;
    return pad;
  }
  return null;
}
function scaleAxis(value) {
  return Math.round(Math.abs(value) < 0.12 ? 0 : Math.max(-1, Math.min(1, value)) * 32767);
}
function showController(padName) {
  if (inputSuppressed) {
    controllerLabel.textContent = "Controller paused · input was delayed. Release all controls.";
  } else {
    controllerLabel.textContent = padName ? "Controller: " + padName.slice(0, 56) : "Controller: waiting";
  }
  metrics?.count("controllerLabelWrites");
}
function suppressStaleInput() {
  metrics?.count("inputExpired");
  inputSuppressed = true;
  neutralInput();
  showController(displayedPad);
}
function pollInput(startedAt) {
  if (active) metrics?.poll(startedAt, latencyMode ? LATENCY_INPUT_INTERVAL_MS : INPUT_INTERVAL_MS);
  const previousPad = selectedPad;
  const pad = selectedGamepad();
  if (previousPad !== null && previousPad !== selectedPad) neutralInput();
  const padName = pad?.id ?? null;
  if (padName !== displayedPad) {
    displayedPad = padName;
    showController(padName);
  }
  if (!active || stopping || !api?.sessionSetController) return;
  if (!document.hasFocus() || document.hidden || !pad || pendingNeutral) {
    neutralInput();
    if (pendingNeutral && performance.now() >= neutralDeadline)
      void disconnect("Controller input could not be released. Connect to start a fresh session.");
    return;
  }

  let mask = 0;
  for (const [index, bit] of buttonMapping)
    if (pad.buttons[index]?.pressed) mask |= bit;
  const values = [
    mask,
    Math.round((pad.buttons[6]?.value || 0) * 255),
    Math.round((pad.buttons[7]?.value || 0) * 255),
    scaleAxis(pad.axes[0] || 0),
    scaleAxis(pad.axes[1] || 0),
    scaleAxis(pad.axes[2] || 0),
    scaleAxis(pad.axes[3] || 0),
  ];
  if (inputSuppressed) {
    if (sameInput(values, idleInput)) {
      inputSuppressed = false;
      showController(displayedPad);
    }
    return;
  }
  // Chiaki has its own finite feedback history. Send successful polls directly
  // and retain sampled buttons and trigger on/off edges only if WASM rejects.
  const edge = mask !== sampledInput[0] ||
    Boolean(values[1]) !== Boolean(sampledInput[1]) ||
    Boolean(values[2]) !== Boolean(sampledInput[2]);
  sampledInput = values;
  if (pendingEdges.length) {
    const oldest = pendingEdges[0];
    if (startedAt - oldest.at > INPUT_MAX_AGE_MS) {
      suppressStaleInput();
      return;
    }
    // Replay the sampled button and trigger edge with the current stick state.
    const edgeWithFreshSticks = [...oldest.values.slice(0, 3), ...values.slice(3)];
    if (submitInput(edgeWithFreshSticks, metrics ? startedAt : undefined)) {
      pendingEdges.shift();
      metrics?.sample("inputEdgeWaitMs", startedAt - oldest.at);
    }
    if (edge) {
      if (pendingEdges.length >= INPUT_EDGE_LIMIT) suppressStaleInput();
      else pendingEdges.push({ values, at: startedAt });
    }
    return;
  }
  if (!sameInput(values, lastInput) && !submitInput(values, metrics ? startedAt : undefined) && edge) {
    pendingEdges.push({ values, at: startedAt });
  }
}
function pollInputAt(now) {
  lastInputPollAt = now;
  pollInput(now);
}
window.addEventListener("gamepadconnected", (event) => {
  selectedPad = event.gamepad.index;
});
window.addEventListener("gamepaddisconnected", (event) => {
  if (event.gamepad.index === selectedPad) {
    selectedPad = null;
    neutralInput();
  }
});
window.addEventListener("blur", neutralInput);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopMic();
    stopKeyframeRequests();
    neutralInput();
  } else videoWatchdogSince = performance.now();
});
window.addEventListener("pagehide", () => {
  micConnected = false;
  stopMic();
  neutralInput();
  clearVideoRecovery();
  retireVideo();
  if (active)
    try {
      api?.sessionStop();
    } catch {}
});
connectButton.addEventListener("click", connect);
liveDisconnect.addEventListener("click", () => void disconnect());
pairButton.addEventListener("click", pair);
wakeButton.addEventListener("click", wakeConsole);
retryButton.addEventListener("click", () =>
  location.replace(location.pathname + location.search),
);
audioToggle.addEventListener("click", () => {
  muted = !muted;
  if (audioGain) audioGain.gain.value = muted ? 0 : 1;
  audioToggle.title = muted ? "Enable game audio" : "Mute game audio";
  audioToggle.setAttribute("aria-pressed", String(muted));
});
function scheduleInputPolling() {
  clearInterval(inputTimer);
  const interval = latencyMode ? LATENCY_INPUT_INTERVAL_MS : INPUT_INTERVAL_MS;
  inputTimer = setInterval(() => {
    const now = performance.now();
    // Avoid duplicating a poll just performed by a video callback.
    if (!latencyMode || now - lastInputPollAt >= interval / 2) pollInputAt(now);
  }, interval);
}
scheduleInputPolling();
function endInterruptedSession(message) {
  micConnected = false;
  stopMic();
  refreshMic();
  neutralInput();
  clearVideoRecovery();
  retireVideo();
  stopping = true;
  active = false;
  connecting = false;
  if (api?.fini) {
    // The WASM quit callback can be on the stack; close the relay after it returns.
    setTimeout(() => { try { api.fini(); } catch {} }, 0);
  } else {
    try { api?.sessionStop(); } catch {}
  }
  report(message);
  liveDisconnect.disabled = true;
  retryButton.hidden = false;
  $("overlay").hidden = false;
  $("overlay").textContent = message;
}
setInterval(() => {
  measuredFps = decodedFrames;
  decodedFrames = 0;
  if (active && firstPictureAt) showObservedVideo();
  if (active && !stopping && api && api.netReady() !== 1) {
    playerDiagnostic("transport_lost");
    endInterruptedSession("Connection lost. Retry in a fresh session.");
  } else checkVideoStall(performance.now());
}, 1000);
setInterval(() => {
  if (document.visibilityState === "visible") void refreshStatus();
}, 30000);
window.addEventListener("focus", () => void refreshStatus());
void refreshStatus().finally(() => {
  const message = sessionStorage.getItem("tesla-remote-play-message");
  const failed = sessionStorage.getItem("tesla-remote-play-failed") === "1";
  if (message) {
    sessionStorage.removeItem("tesla-remote-play-message");
    report(message);
  }
  if (failed) {
    sessionStorage.removeItem("tesla-remote-play-failed");
    player.hidden = false;
    $("overlay").hidden = false;
    $("overlay").textContent = message || "Remote Play disconnected.";
    retryButton.hidden = false;
    liveDisconnect.disabled = true;
  }
});
