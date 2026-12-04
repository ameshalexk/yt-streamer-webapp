# Tesla Remote Play feedback recovery

The follow-up builds on mic PR #186, revision `d464eda87ea1c98a1f445b251161f95eb1f9b67b`. The microphone lifecycle and public bindings remain in place; interruption and access loss also close its input.

## Native feedback behavior

A digitized button release is carried by Takion feedback history. The old sender removed its snapshot from the queue before sending. The Takion feedback wrapper discarded the raw socket status, and the history worker discarded the wrapper status. A failed final release could leave the peer holding the previous press until another useful history event arrived.

The patch retains each history snapshot at the FIFO head until the send returns success. It keeps the same history sequence and plaintext on retry and allocates a fresh Takion crypto position. The worker spaces attempts at least 8 ms apart and accepts controller submissions independently of socket I/O. Four failures on one snapshot, a full queue, or a formatting failure end the stream and discard the per-session queue. The feedback worker is joined before the transport closes. A new sender starts with empty history. The existing initializer remains available to callers.

WASM UDP SENDTO uses request id zero. Success here means immediate admission by the WASM WebSocket layer. The Node relay's asynchronous UDP send result and eventual console receipt are outside this signal. The retry path adds no per-input network acknowledgement.

## Local native reproducer

Apply `webapp/scripts/chiaki-web-feedback-recovery.patch` to a disposable copy of pinned Chiaki source. Set `chiaki_src` to the patched copy, `openssl_prefix` to Homebrew OpenSSL, and `check_dir` to a temporary directory. Run from the isolated repo root on macOS.

```sh
cc -std=gnu11 -Wno-deprecated-declarations -I"$chiaki_src/lib/include" \
  -Dsend=chiaki_feedback_test_send -c "$chiaki_src/lib/src/takion.c" \
  -o "$check_dir/takion.o"

cc -std=gnu11 -Wall -I"$chiaki_src/lib/include" -I"$openssl_prefix/include" \
  -I"$chiaki_src/third-party/jerasure/include" \
  -I"$chiaki_src/third-party/gf-complete/include" -pthread -Wl,-dead_strip \
  webapp/test/chiaki-feedback-recovery-check.c "$check_dir/takion.o" \
  "$chiaki_src/lib/src/feedbacksender.c" "$chiaki_src/lib/src/feedback.c" \
  "$chiaki_src/lib/src/controller.c" "$chiaki_src/lib/src/thread.c" \
  "$chiaki_src/lib/src/time.c" "$chiaki_src/lib/src/log.c" \
  "$chiaki_src/lib/src/gkcrypt.c" "$chiaki_src/lib/src/common.c" \
  -L"$openssl_prefix/lib" -lcrypto -lm -o "$check_dir/check"

"$check_dir/check"
```

The harness uses the actual native sender, Takion formatting and GKCrypt with a substituted socket send. It checks recovered release payload and sequence, fresh crypto position, pacing, later-edge order, permanent failure, reset and queue saturation. The original feedback sender and Takion source both reproduced the missing retry in the first case. Replacing only the Takion object with the preserved old version also reproduced it. This check does not start a browser or send any datagrams.

## Local WASM check

The same five cases passed with genuine Emscripten 4.0.23 WASM running on Node pthreads against the pinned mbed TLS. This covered the native feedback and Takion code up to the substituted socket send boundary. The decoder was outside this check.

To reproduce, use the same source inputs as the native check, compile `takion.c` with `emcc -std=gnu11 -O2 -pthread -Dsend=chiaki_feedback_test_send`, then compile and link the remaining inputs with `emcc`, the mbed TLS headers and the WASM build's `libmbedcrypto.a`. Use `-O2 -pthread -DCHIAKI_LIB_ENABLE_MBEDTLS -sENVIRONMENT=node -sPTHREAD_POOL_SIZE=2 -sEXIT_RUNTIME=1 -sPROXY_TO_PTHREAD`. Run the generated CommonJS entry point with Node. Use an isolated writable Emscripten cache.

## Local regression results

- Full integrated Node suite: 925/925. Package/source verification: 5/5 checks. Mobile layout: 12/12. Syntax checks passed.
- Chrome media regression passed registration, synthetic wake, all four quality profiles, H.264 and audio playback, real decoder-error recovery, controller neutral, transport loss and retry. The real console was not used.

## Authenticated browser fixture

Apply `webapp/test/chiaki-wasm-feedback-test-hook.patch` to a separate disposable source copy after the production patches. Configure the test build with the production flags plus `-DCHIAKI_WASM_FEEDBACK_TEST=ON`. Run the fixture from the repo root.

```sh
TESLA_REMOTE_PLAY_FEEDBACK_WASM_DIR=/path/to/test-build/wasm \
  node webapp/scripts/tesla-remote-play-feedback-transport-check.mjs
```

The fixture sets synthetic gamepad state and starts the real feedback sender with fixture-only keys. It uses the authenticated Node WebSocket and UDP relay; a fixture socket adapter restricts the peer to loopback. It supplies synthetic H.264 at the player's video callback boundary and separates synthetic drawing from measurements at the UDP peer. The test-only start hook bypasses PS5 session negotiation.

An authenticated Mac Chrome run passed real native feedback over the WebSocket and Node UDP relay, including a locally rejected final release retried with the same release sequence, four failures stopping the sender, and a fresh session without stale replay. The one rejected release took 10.6 ms from app polling to the synthetic UDP peer in this run. The H.264 callback load produced 12 visible synthetic frames.

| 12 sampled edges per run | Poll to synthetic UDP peer (p50 / p95) | Poll to synthetic frame draw after receipt (p50 / p95) |
| --- | --- | --- |
| Steady | 1.1 / 1.9 ms | 11.4 / 17.5 ms |
| Burst video callbacks and faster edges | 0.1 / 0.7 ms | 9.3 / 10.0 ms |

The UDP peer only runs on loopback and does not negotiate a real console session. Only after that peer records the edge does the fixture supply a marked H.264 IDR and wait for its exact frame timestamp to draw. These timings measure the fixture on this computer, not an improvement comparison, console response, a network guarantee, or Tesla input-to-display delay.

## Integration

The combined production WASM SHA-256 is `3731e69fd81ee9304d88fd43a950372334d6ce9bbcd1095fdfa1d3234fdfd71d`. The corresponding source archive SHA-256 is `be3de0db8e0d9a26cbd8d4a27321c9026264a1f522d1ab810a844343300c4c0b`. A separate rebuild from the extracted source archive matched the packaged JS and WASM bytes. The source includes both application patch files; the runtime has the existing mic bindings but excludes the test-only hooks.

- Build from pinned upstream `70669b47a16376768001db229e3e8c3baf3e5238` with the exact GF, microphone, and feedback patches. Apply the GF patch in `third-party/gf-complete` and both application patches at the Chiaki source root. Use the normalized Opus source prefix map recorded in the build recipe.
- Pass both `--mic-patch` and `--feedback-patch` to `webapp/scripts/package-chiaki-ng.py`. Distribute the generated JS, WASM, corresponding source and manifest together. Do not enable test hooks in that build.
- Device acceptance remains open. Compare on a parked Tesla with the same scene, network, controller, and quality profile.
