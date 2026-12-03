# Tesla Remote Play latency handoff

Local implementation on `feature/tesla-remote-play-latency`. Fetched `origin/main` was `d552796ce2f3b5db99bd1c88cbfd17ba2aa03f41`. Benchmark baseline is `d01e58297dd6ec42db5a08722c97e1c53e292b48`, which adds opt-in instrumentation to the original player. The tested code candidate is `7dd566b29f6a054a6746f050672888a439050383`. The grooming commit preceded all code. [Sprint grooming and sources](TESLA_REMOTE_PLAY_LATENCY_SPRINT.md)

| Story | Local commits and files | Acceptance evidence |
| --- | --- | --- |
| Grooming | `3d6797b` · [Sprint](TESLA_REMOTE_PLAY_LATENCY_SPRINT.md) | Baseline, measurable criteria and owner protocol committed first. |
| TK-15 · Benchmark | `d01e582` · [Player](../webapp/tesla-remote-play/player.js), [worklet](../webapp/tesla-remote-play/audio-worklet.js), [media fixture](../webapp/scripts/tesla-remote-play-media-check.mjs) | Numeric opt-in diagnostics with a 512-sample rolling window, synthetic sender, worklet queue and zero-fill measurements. All timing pairs share one clock. |
| TK-16 · Input | `9a9cf73`, `7251410`, `7dd566b` · [Player](../webapp/tesla-remote-play/player.js) | The opt-in path targets 8 ms controller polls and services a due poll before video callback work. The default cadence is 16 ms. Controller labels update on change. Rejected edges replay in order within the eight-entry/100 ms limit, with current stick values. Saturation or expiry cancels undelivered stale gestures with a visible pause, prioritizes releasing held input, and requires idle before resuming. Repeated neutral rejection ends the session. |
| TK-17 · Video | `26177ee`, `7251410` · [Player](../webapp/tesla-remote-play/player.js) | Latency preset bounds app outstanding decode submissions at six, skips expired work at the 150 ms threshold, closes invalid decoder work, and recovers from a decodable IDR. IDR retry is limited to once per 500 ms while waiting. Immediate draw avoids adding a presentation wait. Each decoded frame is closed, including ignored outputs. |
| TK-18 · Profile and audio | `532c3ce` · [Player options](../webapp/tesla-remote-play/index.html) | Explicit 720p60/5.5 Mbps H.264 SDR. Existing 540p30/4.5, 720p60/8 default, and 1080p60/15 Mbps remain available. A quality selection takes effect on the next connection. Audio capacity and resampling are unchanged. |
| TK-19 · Readiness | `7251410` · [Media and input](../webapp/scripts/tesla-remote-play-media-check.mjs), [navigation and responsive checks](../webapp/scripts/tesla-remote-play-browser-check.mjs) | Same authenticated loopback app route, desktop/Tesla-like Chrome, deterministic rejection, queue wrap, injected decoder error and relay reconnect. Physical acceptance remains with the owner. |

## Matched browser measurements

The fixture uses a disposable authenticated loopback peer for the lease and real WASM session-start boundary. It supplies the same FFmpeg 1280×720 H.264 access units, 20 controller edges and PCM pacing to both profiles, including scheduled burst, packet-loss, and 544-frame sustained sections. Media and controller acknowledgement are simulated. Controller timing ends at the local WASM-call boundary. The bitrate values are session requests. The fixed encoded footage measures the player scheduling and recovery changes independently of bitrate or network effects.

| Synthetic measurement | Instrumented 720p60 baseline | 720p60 low latency |
| --- | ---: | ---: |
| Fixture edge to WASM p95, 20 edges each | 19.08 ms | 16.24 ms |
| Poll lateness p95 relative to each scheduler's cadence | 10.14 ms | 9.93 ms |
| Poll to WASM p95 | 0.28 ms | 0.19 ms |
| Controller-label DOM mutations with the same pad attached | 679 | 0 |
| Decode p95 / receive-to-draw p95 | 3.33 / 4.08 ms | 3.27 / 4.05 ms |
| Receive-to-draw max including warm-up | 227.46 ms | 66.77 ms |
| WebCodecs admission queue max | 6 | 3 |
| App submissions awaiting output, max | Unbounded by admission policy | 6 |
| Frames drawn from 716 callbacks in the measured phase | 712 | 624 |
| Frames still drawn during the injected dependency gap | 0 | 0 |
| New IDR output observed within | 190 ms | 194 ms |
| Draw gaps over 1 second in the measured phase | 0 | 0 |
| Worklet queue p95 with the same synthetic lead-in | 74.67 ms | 76.00 ms |
| Worklet empty-output time in the measured phase | 0 ms | 0 ms |

The selected cadence was about 15% faster in this paired synthetic input sample. An earlier 16 ms implementation had inconsistent directional improvement, which led to the opt-in 8 ms cadence. The candidate intentionally drew fewer frames during overloaded bursts as it discarded invalid decoder generations. The matched result shows bounded recovery, similar rolling p95 receive-to-draw time and zero measured freezes in both runs. That establishes the local fixture gate. Physical latency and freeze targets remain pending. The worklet queue is buffered PCM, measured independently of display or speaker output. Both fixture runs produced a peak sample amplitude of 0.125.

## Local verification

- Apple Silicon macOS 27.2.1, Google Chrome 158.0.8127.107, native ARM Node 26.9.0 and FFmpeg 9.0.2. The paired browser fixture, default-profile media check, app syntax and 909/909 app tests passed.
- Chrome Remote Play navigation and layout passed 32/32 across Classic and New, desktop and Tesla-like user agents, 320/375/390/430 px, iPad and landscape. The general mobile player script passed 12/12. The pinned Chiaki artifact and source-offer checks passed 3/3.
- A supplemental x86 Node 22 run under Rosetta returned 904/909 in the app suite at the pre-cadence verification commit. It failed two unrelated timing assertions in the AI browser-grant and buffered-player tests and three PowerALX bridge checks, with the Python launcher reporting an x86/ARM Command Line Tools mismatch. The Rosetta browser benchmark stalled and was stopped. Native Node 26 completed the exact affected flows. Native Node 22, Linux/container and physical browser or device acceptance remain unverified.
- The original checkout and handoff were preserved. Canonical project notes were read for scope. The sprint and evidence stay in the isolated repository under the local-only task scope.

## Reproduce locally

From the isolated repository root, with dependencies installed via `npm ci --prefix webapp` and Google Chrome plus FFmpeg already available:

```sh
baseline_dir=$(mktemp -d)
git archive d01e582 webapp/tesla-remote-play | tar -xf - -C "$baseline_dir"
TESLA_REMOTE_PLAY_BENCHMARK=1 TESLA_REMOTE_PLAY_FIXTURE_BASELINE_ROOT="$baseline_dir/webapp" node webapp/scripts/tesla-remote-play-media-check.mjs
TESLA_REMOTE_PLAY_BENCHMARK=1 node webapp/scripts/tesla-remote-play-media-check.mjs
node webapp/scripts/tesla-remote-play-media-check.mjs
node webapp/scripts/tesla-remote-play-browser-check.mjs
node webapp/scripts/mobile-player-browser-check.mjs
python3 webapp/test/chiaki-ng-package-check.py
node --check webapp/tesla-remote-play/player.js
node --check webapp/tesla-remote-play/audio-worklet.js
node --check webapp/scripts/tesla-remote-play-media-check.mjs
node --check webapp/scripts/tesla-remote-play-browser-check.mjs
npm --prefix webapp run check
npm --prefix webapp test
```

## Owner acceptance

Repeat a controlled comparison with the Sony app and our iPhone Safari on the same network, then baseline and candidate in the parked Tesla on home Wi-Fi and the intended hotspot. Record at least 50 controller presses per configuration with one camera observing controller and screen. Compare p95 input-to-visible-response and count freezes over one second during the same ten-minute scene. Target at least 20% lower parked-Tesla p95, fewer freezes if the baseline has any, no stuck controls and no audio regression. Exercise the real controller, speaker audibility, button and analog mapping, loss of focus, and reconnect. The loopback runs establish browser and app behavior. Console response, real transport throughput and player display latency remain pending. A WebRTC spike only becomes relevant if these runs isolate relay transport as a bottleneck. Code and evidence are local; release and host verification are pending separate authorization.
