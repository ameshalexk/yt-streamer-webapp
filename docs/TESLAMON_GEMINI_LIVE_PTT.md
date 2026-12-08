# TeslaMon Gemini 3.8 Live Push-to-Talk (Parked Use Only)

This document describes the separate, opt-in **Gemini 3.8 Live** push-to-talk (PTT) voice assistant inside TeslaMon and how to safely enable and verify it on a real Tesla when separately authorized.

## Scope & Safety Boundaries

- **Separate from existing TeslaMon voice & media controls**:
  - Does not change wake word (`Hey Jarvis` / `Alexa` / `Hey Mycroft` / `Hey Rhasspy`), existing local STT (`Hold to talk`), Aura overlay, auto-play media, Remote Play mic, or release workflows.
  - Hidden in the TeslaMon panel unless explicitly enabled on the Mac server.
- **Parked use only**:
  - YT Streamer has no trustworthy vehicle gear/park state telemetry, so the UI requires an explicit per-tab **"I am parked (required)"** acknowledgment (never persisted in `localStorage`) before the push-to-talk button enables, and the server rejects session requests without `parkedAcknowledged: true`.
  - Unchecking the box, tapping **Stop**, closing the TeslaMon panel, disabling TeslaMon, or hiding/unloading the tab immediately stops microphone tracks, halts audio playback, and closes the session.
- **No always-on microphone**:
  - Microphone tracks are requested via TeslaMon's shared `requestTeslaMicrophone` constraints only while push-to-talk is actively held, and stopped immediately on release, cancel, turn limit, or error.
- **Conversation-only (zero tools/commands)**:
  - Upstream `setup` targets `models/gemini-3.8-live` with `responseModalities: ["AUDIO"]`, manual VAD (`automaticActivityDetection.disabled: true`), `inputAudioTranscription`, `outputAudioTranscription`, and **no tool or function declarations**.
  - The browser never sends raw Gemini `setup`, `tools`, or arbitrary JSON; the server relay enforces a strict schema and fails closed if an upstream `toolCall` ever arrives.
- **No persistent storage or audio logs**:
  - Audio frames and optional live transcripts exist strictly in memory during an active session and are discarded on close.
  - Server diagnostics log only bounded session metadata (durations, byte counts, turn counts, reason codes) — never API keys, tickets, identities, audio, or transcripts.

## Server Relay Limits & Protections

- **Authentication & Origin**:
  - `POST /api/teslamon/gemini-live/session` uses existing `verifyTeslaMonVoiceRequest` (pinned `Origin: https://stream.ameshalex.com`, `Sec-Fetch-Site: same-origin`, and cryptographically verified Cloudflare Access JWT via `productionMediaRelay.authenticateTeslaMonVoice`).
  - Mints a 15-second single-use 256-bit ticket (never placed in any URL).
  - WebSocket upgrade at `/api/teslamon/gemini-live` enforces `TESLAMON_GEMINI_LIVE_ENABLED=1`, pinned `Origin`, `Sec-Fetch-Site: same-origin`, and exact subprotocol `teslamon-gemini-live.v1`, then requires redeeming the single-use ticket on the first text frame within 5 seconds.
- **Hard Defaults**:
  - Concurrent sessions: `1`
  - Session creation rate limit: `10` per `5` minutes
  - Setup timeout: `10 s`
  - Idle timeout: `45 s`
  - Max push-to-talk turn duration: `20 s` (and `640,000` bytes ≈ 20 s of 16 kHz mono PCM16LE)
  - Response timeout: `25 s`
  - Hard session duration cap: `180 s` (`3` minutes)
  - Max turns per session: `10`
  - Max client WebSocket frame size: `16,384` bytes (even-length PCM16LE only)
  - Max session input audio: `2,560,000` bytes (~80 s)
  - Max session output audio: `8,000,000` bytes (~166 s of 24 kHz mono PCM16LE)
- **Audio Formats**:
  - Browser input: PCM16 little-endian mono at **16 kHz** (`audio/pcm;rate=16000`) via `teslamon-gemini-live-worklet.js` (with ScriptProcessor resampler fallback).
  - Model output: PCM16 little-endian mono at **24 kHz** decoded from Gemini Live binary JSON `serverContent.modelTurn.parts[].inlineData` frames and played via Web Audio.

## Credential Setup and Migration

The feature is **disabled by default** (`TESLAMON_GEMINI_LIVE_ENABLED` unset or not `"1"`).

### 1. Provision the shared credential on the Mac server

On macOS, Gemini Live and Gemini Command STT both use `~/Library/Application Support/YTStreamerSecrets/gemini.key` in the server account's registered home directory. Keep that directory outside the repository, deployment directory, and public files. The key is **plaintext**, readable by processes running as that account and by root. Exclude the directory from unencrypted backups.

Run the provisioner from the project root in Terminal, as the account running YT Streamer, without `sudo`:

```sh
python3 -IS webapp/src/lib/teslamon-gemini-credential.py provision
```

Use an installed Python 3 from Apple Command Line Tools or Homebrew. The relay uses the installed interpreter directly under `/Library/Developer/CommandLineTools/usr/bin`, `/opt/homebrew/bin`, or `/usr/local/bin`. The script prompts once with echo disabled and writes or atomically replaces the key. The secret directory requires mode `0700` and the file requires mode `0600`. Both must be owned by the server account and free of extended ACLs. A symlink in the path or a linked key file is rejected. The script expects the account's `Library/Application Support` directory to exist. Keep the key out of arguments, shell history, logs, screenshots, and browser code.

For migration, provision the file before running the updated Mac relay. Remove `TESLAMON_GEMINI_LIVE_API_KEY` and `TESLAMON_GEMINI_COMMAND_STT_API_KEY` from the Mac service environment during the authorized migration. Both variables are ignored on macOS, and the previous Keychain item is never read or migrated automatically. Missing, unsafe, or invalid files produce `api_key_unavailable`. Both relays read the file only after successful WebSocket ticket redemption and send the key upstream in the `x-goog-api-key` handshake header. Rotation uses the same provisioner and takes effect on new authenticated sessions.

On non-Mac hosts with intentionally enabled Gemini relays, Live still reads `TESLAMON_GEMINI_LIVE_API_KEY`. Command STT reads `TESLAMON_GEMINI_COMMAND_STT_API_KEY` first and uses `TESLAMON_GEMINI_LIVE_API_KEY` if the dedicated variable is unset or blank. Keep those variables in the private service environment.

### 2. Enable the feature flag

Ensure Cloudflare Access authentication (`YT_AI_AGENT_ACCESS_AUDIENCE` and `YT_AI_AGENT_CONTROL_DIR`) is already active, then set:

```sh
TESLAMON_GEMINI_LIVE_ENABLED=1
```

in the Mac server's runtime environment and restart the service. (Home Assistant Pi / Linux hosts without `TESLAMON_GEMINI_LIVE_ENABLED=1` and Cloudflare Access auth remain disabled.)

### 3. Immediate Disable / Rollback

Unset `TESLAMON_GEMINI_LIVE_ENABLED` (or set it to `0`) and restart the Mac server. Both `POST /api/teslamon/gemini-live/session` and WebSocket `/api/teslamon/gemini-live` immediately return `503` and the UI section hides automatically.

## Local Automated Verification (Mock-Only)

Run inside `webapp/` (uses deterministic local loopback mocks only — never reads Keychain and never contacts Google/Gemini):

```sh
npm run check
node --test test/teslamon-gemini-live-server.test.mjs test/teslamon-gemini-live-client.test.mjs test/teslamon-voice-modes.test.mjs
# macOS only. Uses fake keys and disposable fixtures inside webapp/.
python3 -ISB test/teslamon-gemini-credential-mac.py
npm test
node scripts/mobile-player-browser-check.mjs
```

## Real Tesla Verification Checklist (When Separately Authorized, Parked Only)

Perform **only while the vehicle is safely parked** after an authorized deployment with `TESLAMON_GEMINI_LIVE_ENABLED=1`:

1. **Authentication & Visibility**:
   - Open `https://stream.ameshalex.com` signed in through Cloudflare Access and open the TeslaMon panel.
   - Confirm the **Gemini Live (3.8)** card is visible, the badge reads `Idle`, the parked checkbox is **unchecked**, and **Hold to talk (Gemini Live)** is **disabled**.
2. **Parked Gate**:
   - Tap **I am parked (required)**. Confirm **Hold to talk (Gemini Live)** becomes enabled and no microphone prompt appears yet.
3. **Push-to-Talk & Synthesized Audio**:
   - Press and hold **Hold to talk (Gemini Live)**; approve microphone permission if prompted.
   - Verify the badge transitions `Connecting` → `Listening`, speak a short general question (e.g., *"Give me a one-sentence fun fact about Mars"*), and release.
   - Verify the browser microphone indicator turns **off** immediately on release, the badge switches to `Responding`, synthesized 24 kHz voice plays audibly through the cabin speakers, and optional ephemeral transcripts update (if returned) before returning to `Ready`.
4. **Stop & Clean Teardown**:
   - Start a reply and tap **Stop** mid-response: verify audio stops immediately, badge returns to `Idle`, and transcripts clear.
   - Confirm unchecking **I am parked (required)** or closing the TeslaMon panel immediately ends an active session and turns off any active mic/audio.
5. **Conversation-Only Boundary**:
   - Ask *"Turn off the living room lights"* or *"Play a video"*: verify Gemini responds conversationally without executing any car, Home Assistant, Mac, or media playback action.
6. **Timeouts & Secret Hygiene**:
   - Leave an open session idle for >45 seconds and confirm it closes cleanly (`Session closed after inactivity`).
   - Confirm existing TeslaMon `Hold to talk`, wake word, and Remote Play are unaffected.
   - Confirm server logs contain only `[teslamon-gemini-live]` metadata events with zero API keys, tickets, transcripts, or audio payloads.
