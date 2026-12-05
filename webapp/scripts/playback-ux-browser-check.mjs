// Chrome click and layout acceptance. Intercept every request, including the
// loopback origin, so the fixture cannot contact any external service.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { SEED_EDITION } from "../public/teslamon-audiobook-command.js";

const origin = "http://127.0.0.1:18090";
const root = path.resolve(fileURLToPath(new URL("../public/", import.meta.url)));
const mpegtsPath = createRequire(import.meta.url).resolve("mpegts.js");
const types = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm",
};
const iphoneUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const video = (id, title, extra = {}) => ({ id, title, duration: 600, url: `https://www.youtube.com/watch?v=${id}`, ...extra });
const older = video("Bookmark001", "Bookmarked video", { positionSeconds: 197, lastPlayedAt: 3 });
const newer = video("Unseen00001", "Unseen video");
const completed = video("Complete001", "Completed video", { completed: true, positionSeconds: 590, lastPlayedAt: 2 });
const live = video("LiveVideo01", "Live video", { isLive: true });
const edition = { ...SEED_EDITION, title: "Fixture Book", author: "Fixture Author" };
const sections = [1, 2].map(number => ({
  id: edition.id + "-" + number, number: String(number), title: "Chapter " + number,
  durationSeconds: 12, enclosureUrl: `${origin}/fixture/chapter-${number}.wav`,
}));
const wav = Buffer.alloc(44 + 12 * 8000 * 2);
wav.write("RIFF", 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(wav.length - 44, 40);

function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

async function waitForFixtureReady(page, ui) {
  await page.waitForFunction(() => typeof window.beginNewPlaybackQuality === "function" &&
    typeof window.setMode === "function" && window.YTStreamerAudiobooks &&
    document.querySelector(".everyday-controls"));
  if (ui === "new") await page.locator('html[data-ui="new"]').waitFor({ state: "attached" });
}

async function createFixture(browser, ui, width, height, tesla) {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: !tesla,
    isMobile: !tesla,
    serviceWorkers: "block",
    userAgent: tesla ? "Mozilla/5.0 Tesla Chrome" : iphoneUA,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.addInitScript(fixtureOrigin => {
    // Keep TeslaMon's startup overlay out of these playback and keyboard flows.
    if (location.origin === fixtureOrigin) localStorage.setItem("ytStreamerTeslaMonDisabledV1", "1");
  }, origin);
  if (!tesla) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: width > height
      ? { left: 47, right: 47, top: 0, bottom: 21 }
      : { left: 0, right: 0, top: 24, bottom: 34 } });
  }
  let history = [older, completed];
  const playlists = [];
  let historyGate;
  const mediaGate = deferred();
  const records = [];
  let chapterTwoRequests = 0;
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const method = request.method();
    const json = (payload, status = 200) => route.fulfill({ status, json: payload });
    if (url.pathname === "/api/watch-history" && method === "GET") {
      const gate = historyGate;
      historyGate = undefined;
      if (gate) {
        const { body, status } = await gate.reply.promise;
        return json(body, status);
      }
      return json(history);
    }
    if (url.pathname === "/api/watch-history" && method === "POST") {
      const entry = request.postDataJSON();
      records.push(entry);
      const prior = history.find(item => item.id === entry.id);
      const next = {
        ...prior, ...entry, lastPlayedAt: Date.now(), progressSequence: -1,
        positionSeconds: entry.restartProgress ? 0 : (prior?.positionSeconds ?? 0),
        completed: entry.restartProgress ? false : (prior?.completed ?? false),
      };
      history = [next, ...history.filter(item => item.id !== entry.id)];
      return json(next, 201);
    }
    const progressRoute = /^\/api\/watch-history\/([^/]+)\/progress$/.exec(url.pathname);
    if (progressRoute && method === "PATCH") {
      const entry = history.find(item => item.id === decodeURIComponent(progressRoute[1]));
      if (!entry) return json({ error: "History entry not found" }, 404);
      const progress = request.postDataJSON();
      if (entry.playbackSessionId !== progress.playbackSessionId || progress.sequence <= entry.progressSequence) {
        return json({ error: "Stale watch progress" }, 409);
      }
      const duration = progress.duration ?? entry.duration;
      const positionSeconds = Math.min(progress.positionSeconds, duration);
      Object.assign(entry, {
        duration, positionSeconds, progressSequence: progress.sequence,
        completed: positionSeconds >= duration * 0.98 || (duration > 10 && duration - positionSeconds <= 5),
      });
      return json(entry);
    }
    if (url.pathname === "/api/youtube/search") return json({ items: [older, newer, completed, live] });
    if (url.pathname === "/api/health") return json({ ok: true, activeStreams: 0 });
    if (url.pathname === "/api/playlists") {
      if (method === "GET") return json(playlists);
      if (method === "POST") {
        const playlist = { id: "fixture", name: request.postDataJSON().name, items: [] };
        playlists.push(playlist);
        return json(playlist, 201);
      }
    }
    if (url.pathname === "/api/audiobooks/editions") return json({ editions: [edition] });
    if (url.pathname === "/api/audiobooks/editions/nietzsche-zarathustra") return json({ edition, sections });
    const chapter = sections.find(section => section.enclosureUrl === url.href);
    if (chapter) {
      if (chapter === sections[1]) chapterTwoRequests++;
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range || "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(wav.length - 1, Number(range[2])) : wav.length - 1;
      if (start > end) return route.fulfill({ status: 416, headers: { "Content-Range": `bytes */${wav.length}` } });
      return route.fulfill({ status: range ? 206 : 200, contentType: "audio/wav", body: wav.subarray(start, end + 1),
        headers: { "Accept-Ranges": "bytes", ...(range && { "Content-Range": `bytes ${start}-${end}/${wav.length}` }) } });
    }
    if (url.pathname.startsWith("/stream/")) {
      await mediaGate.promise;
      return route.abort().catch(() => {});
    }
    if (url.pathname.startsWith("/api/")) return json({ ok: true, items: [], sessions: [], data: [] });
    if (url.pathname === "/vendor/mpegts.js") {
      return route.fulfill({ contentType: types[".js"], body: await readFile(mpegtsPath) });
    }
    const full = path.resolve(root, url.pathname === "/" ? "index.html" : "." + url.pathname);
    if (!full.startsWith(root + path.sep)) return route.abort();
    try {
      return await route.fulfill({ contentType: types[path.extname(full)] || "application/octet-stream", body: await readFile(full) });
    } catch {
      return route.fulfill({ status: 404 });
    }
  });
  await page.goto(`${origin}/?ui=${ui}`, { waitUntil: "domcontentloaded" });
  await waitForFixtureReady(page, ui);
  await page.evaluate(() => {
    const original = playStream;
    window.fixtureStarts = [];
    playStream = (sources, title, meta) => {
      window.fixtureStarts.push({ sources, title, position: meta.startAt, isLive: meta.isLive });
      return original(sources, title, meta);
    };
    // Track the handler through its stale-intent check, not just the HTTP reply.
    const searchPlayback = streamYoutubeSearchResult;
    window.fixturePendingSearchPlays = 0;
    streamYoutubeSearchResult = async (...args) => {
      window.fixturePendingSearchPlays++;
      try {
        return await searchPlayback(...args);
      } finally {
        window.fixturePendingSearchPlays--;
      }
    };
    playbackRecovery.request = () => false;
    youtubePlaybackMethod = "mjpeg";
  });
  return {
    page, records, ui,
    holdHistory() {
      const gate = {
        waiting: page.waitForRequest(request => {
          const url = new URL(request.url());
          return url.origin === origin && url.pathname === "/api/watch-history" && request.method() === "GET";
        }),
        reply: deferred(),
      };
      historyGate = gate;
      return gate;
    },
    chapterTwoRequests: () => chapterTwoRequests,
    async close() { mediaGate.release(); await context.close(); },
  };
}

async function target(locator) {
  const rect = await locator.boundingBox();
  assert.ok(rect && rect.width >= 44 && rect.height >= 44, `44 px target required for ${locator}: ${JSON.stringify(rect)}`);
}

async function checkOverflow(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 2, `Horizontal overflow: ${overflow}px`);
}

async function revealPlayerControls(page) {
  const stop = page.locator("#stopBtn");
  if (!(await stop.isVisible())) await page.locator("#watch-playback-toggle").click();
  await stop.waitFor({ state: "visible" });
}

async function verifyVideoFlows(fixture) {
  const { page } = fixture;
  const home = page.locator('.everyday-control[data-action="resume"]');
  const retry = page.locator("#homeResumeRetry");
  const status = page.locator("#homeResumeStatus");
  const starts = () => page.evaluate(() => window.fixtureStarts);
  const waitStarts = count => page.waitForFunction(expected => window.fixtureStarts.length === expected, count);

  const delayedHome = fixture.holdHistory();
  await Promise.all([home.click(), delayedHome.waiting]);
  await page.locator("#ytSearchTab").click();
  await page.locator("#ytSearchInput").fill("fixture");
  await page.locator("#ytSearchBtn").click();
  const savedRow = page.locator(`#ytSearchResults [data-video-id="${older.id}"]`);
  const unseenRow = page.locator(`#ytSearchResults [data-video-id="${newer.id}"]`);
  const completeRow = page.locator(`#ytSearchResults [data-video-id="${completed.id}"]`);
  const liveRow = page.locator(`#ytSearchResults [data-video-id="${live.id}"]`);
  await unseenRow.getByRole("button", { name: "Stream", exact: true }).click();
  await waitStarts(1);
  delayedHome.reply.release({ body: [older], status: 200 });
  await page.waitForFunction(() => !state.youtubeHistoryLoading);
  assert.deepEqual((await starts()).map(item => item.title), [newer.title]);

  await revealPlayerControls(page);
  await page.locator("#stopBtn").click();
  const stopped = fixture.holdHistory();
  await Promise.all([home.click(), stopped.waiting]);
  await revealPlayerControls(page);
  await page.locator("#stopBtn").click();
  stopped.reply.release({ body: [older], status: 200 });
  await page.waitForFunction(() => !state.youtubeHistoryLoading);
  assert.equal((await starts()).length, 1);

  const failed = fixture.holdHistory();
  await home.focus();
  await Promise.all([home.press("Enter"), failed.waiting]);
  failed.reply.release({ body: { error: "Fixture offline" }, status: 503 });
  await retry.waitFor();
  await target(retry);
  assert.match(await status.textContent(), /couldn’t load History/i);
  assert.equal(await retry.evaluate(button => document.activeElement === button), true);

  const retried = fixture.holdHistory();
  await Promise.all([retry.click(), retried.waiting]);
  retried.reply.release({ body: [older], status: 200 });
  await waitStarts(2);
  assert.equal((await starts())[1].position, 197);
  assert.equal(await retry.isVisible(), false);

  await revealPlayerControls(page);
  await page.evaluate(() => {
    // Fail the real player attempt at 3:17 and then simulate the clock reset
    // expected once its media elements and buffers have been torn down.
    failStreamAttempt(streamAttempt, "Fixture stream failure");
    streamSeek.startAt = 0;
  });
  await page.locator("#restreamBtn").click();
  await waitStarts(3);
  assert.ok(Math.abs((await starts())[2].position - 197) <= 1);
  assert.match((await starts())[2].sources.audioUrl, /timestamp=197(?:&|$)/);
  assert.equal(await page.locator("#playerQualityBtn").isVisible(), true);
  await page.locator("#stopBtn").click();

  const empty = fixture.holdHistory();
  await Promise.all([home.click(), empty.waiting]);
  empty.reply.release({ body: [], status: 200 });
  await page.waitForFunction(() => document.querySelector("#homeResumeStatus").textContent === "No unfinished videos yet.");
  assert.equal(await retry.isVisible(), false);

  await page.locator("#ytSearchTab").click();
  await page.locator("#ytSearchBtn").click();
  await savedRow.getByRole("button", { name: "Resume 3:17", exact: true }).waitFor();
  await page.waitForFunction(() => state.youtubeHistoryReadUpdates === null);
  await target(savedRow.getByRole("button", { name: "Start over" }));
  await completeRow.getByRole("button", { name: "Stream", exact: true }).waitFor();
  assert.equal(await completeRow.getByRole("button", { name: "Start over" }).count(), 0);
  await checkOverflow(page);

  const delayedResume = fixture.holdHistory();
  await Promise.all([savedRow.getByRole("button", { name: "Resume 3:17", exact: true }).click(), delayedResume.waiting]);
  await savedRow.getByRole("button", { name: "Start over" }).click();
  await waitStarts(4);
  delayedResume.reply.release({ body: [older], status: 200 });
  await page.waitForFunction(() => window.fixturePendingSearchPlays === 0);
  assert.equal((await starts()).length, 4);
  assert.equal((await starts())[3].position, 0);
  await savedRow.getByRole("button", { name: "Stream", exact: true }).waitFor();
  assert.equal(fixture.records.filter(entry => entry.id === older.id && entry.restartProgress).length, 1);

  await liveRow.getByRole("button", { name: "Stream", exact: true }).click();
  await waitStarts(5);
  await revealPlayerControls(page);
  await page.locator("#restreamBtn").click();
  await waitStarts(6);
  assert.equal((await starts())[5].position, 0);
  assert.equal((await starts())[5].isLive, true);
  await page.locator("#stopBtn").click();
}

async function verifySavedChannels(page) {
  await page.locator('.everyday-control[data-action="saved"]').click();
  const create = page.getByRole("button", { name: "Create playlist", exact: true });
  await target(create);
  assert.equal(await page.locator("#addPlaylistBtn").isVisible(), false);
  await create.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("heading", { name: "New playlist" }).waitFor();
  await dialog.locator("#m_name").fill("Fixture playlist");
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  const add = page.getByRole("button", { name: "Add to playlist", exact: true });
  await add.waitFor();
  await target(add);
  assert.equal(await page.locator("#addItemBtn").isVisible(), false);
  await add.click();
  await dialog.getByRole("heading", { name: /Add to .*Fixture playlist/ }).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await checkOverflow(page);
}

async function verifyChapterStop(fixture) {
  const { page } = fixture;
  const openBook = async () => {
    const menu = page.locator('#menuToggle[aria-expanded="false"]');
    if (await menu.isVisible()) await menu.click();
    await page.locator("#audiobooksTab").click();
    await page.locator("#audiobookChapterList").waitFor();
    await page.locator("#audiobookPlay").waitFor();
  };
  const arm = page.getByRole("button", { name: "Stop after this chapter" });
  const play = page.locator("#audiobookPlay");
  await openBook();
  await target(arm);
  await play.click();
  await page.waitForFunction(() => document.querySelector("#audiobookStatus").textContent === "Playing");
  await arm.press("Space");
  assert.equal(await arm.getAttribute("aria-pressed"), "true");
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForFixtureReady(page, fixture.ui);
  await openBook();
  assert.equal(await arm.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#audiobookAudio").evaluate(audio => audio.paused), true);
  await play.click();
  await page.waitForFunction(() => document.querySelector("#audiobookStatus").textContent === "Playing");
  await page.locator("#audiobookAudio").evaluate(audio => { audio.currentTime = audio.duration - 0.4; });
  await page.waitForFunction(() => document.querySelector("#audiobookStatus").textContent === "Stopped after the previous chapter.");
  assert.match(await page.locator("#audiobookChapter").textContent(), /Chapter 2/);
  assert.equal(fixture.chapterTwoRequests(), 0);
  assert.equal(await arm.getAttribute("aria-pressed"), "false");
  const bookmark = await page.evaluate(() => JSON.parse(localStorage.getItem("ytStreamerAudiobookBookmark")));
  assert.equal(bookmark.sectionId, sections[1].id);
  await play.click();
  await page.waitForFunction(() => document.querySelector("#audiobookStatus").textContent === "Playing");
  assert.ok(fixture.chapterTwoRequests() >= 1);
  await checkOverflow(page);
}

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: true, args: ["--disable-gpu", "--autoplay-policy=no-user-gesture-required",
    "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
});
let passed = 0;
try {
  for (const [width, height] of [[320, 568], [375, 812], [390, 844], [430, 932], [768, 1024], [844, 390], [1280, 720]]) {
    for (const ui of ["classic", "new"]) {
      const label = `${ui} ${width}×${height}`;
      let fixture;
      try {
        fixture = await createFixture(browser, ui, width, height, width === 1280);
        const { page } = fixture;
        // Classic is the base stylesheet. Only New adds a data-ui marker.
        assert.equal(await page.locator("html").getAttribute("data-ui"), ui === "new" ? "new" : null);
        assert.equal(await page.locator(`#uiSwitch [data-ui-mode="${ui}"]`).getAttribute("aria-pressed"), "true");
        await verifyVideoFlows(fixture);
        await verifySavedChannels(fixture.page);
        await verifyChapterStop(fixture);
        console.log(`PASS ${label}`);
        passed++;
      } catch (error) {
        throw new Error(`${label} failed`, { cause: error });
      } finally {
        await fixture?.close();
      }
    }
  }
  console.log(`${passed}/14 fixture viewport and layout combinations passed`);
} finally {
  await browser.close();
}
