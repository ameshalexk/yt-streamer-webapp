# Audiobooks Sprint 5 acceptance

The public-source capture used the actual app server on loopback, a disposable
Google Chrome profile and the menu's Audiobooks entry. The server fetched both
published RSS feeds. Chrome started the Nietzsche prologue at 1×, sought to
about 17:45 at 1.5×, advanced to chapter 01 and played chapter 01 of Dickens
after opening its library card. The same flow passed on the opt-in Moonshine
page with its cross-origin isolation headers.

The [metadata-only capture](public-source.json) records direct Archive media
requests, redirects and HTTP 206 responses. The application had zero active
jobs or streams. No media appeared in the isolated library, iCloud, cache
or download directories, and Chrome had no CacheStorage entries or service
worker registrations. The advancing Chrome media clock verified playback.
Audible speech still requires a listening check.

- [Thus Spake Zarathustra on LibriVox](https://librivox.org/thus-spake-zarathustra-by-friedrich-nietzsche/) · [Feed 509](https://librivox.org/rss/509)
- [A Tale of Two Cities on LibriVox](https://librivox.org/510) · [Feed 510](https://librivox.org/rss/510)

## Repeat the browser acceptance

From `webapp`, run `node scripts/audiobook-sprint1-browser-check.mjs` for
the deterministic fixtures and add `--real-source` for the public media check.
Set `AUDIOBOOK_SCREENSHOTS` to an output directory for layout evidence.
The controlled transcripts exercise TeslaMon's dispatch while browser
viewports and touch emulation exercise the UI.

[Chrome layout measurements](chrome-layout.json) cover Classic and New UI
at 320, 375, 390 and 430 CSS px, iPad portrait and landscape, phone
landscape, desktop and Tesla width. The fixture also asserts safe areas,
44 px touch targets, library and player controls within the viewport, and
zero horizontal overflow. Representative captures show
[Classic at 320 px](classic-320-player.png), [New UI at 390 px](new-390-player.png)
and [Tesla-width Chrome at the saved position](tesla-wide-saved-03-17.png).

## Owner device acceptance

On iPhone Safari and in the parked Tesla, record the OS or software version,
interface mode, before/after media times and whether speech is audible.
Use a fresh test profile when possible without clearing existing listening
history. Open Audiobooks from the menu, play the Nietzsche prologue, select
chapter 01 and pause at 03:17. Close and reopen the browser. Use both
“Resume playing the Friedrich Nietzsche audiobook” and “Resume playing the
audiobook” after returning to Home. At 03:17 the restored playhead should be
within one second of the saved position. If the browser blocks autoplay,
verify that one Play tap starts the saved chapter. On iPhone also exercise
orientation, background interruption, fine adjustment and two speeds. In
the parked Tesla, also check reachability, touch seeking, chapter changes
and audible in-car output. Record transcription, dispatch and audio output
separately if a step fails.
