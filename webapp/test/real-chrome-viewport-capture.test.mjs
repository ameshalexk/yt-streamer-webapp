import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { chromium } from "playwright-core";
import { enqueueBrowserInput } from "../src/lib/browser-input-queue.js";
import { FULLSCREEN_SHIM } from "../src/lib/browser-renderer.js";

// Real Chrome stream framing: Page.captureScreenshot clip coordinates are
// document-relative, so each frame must be anchored at the visual viewport's
// page offset. These tests drive the actual module-private capture() code.

const rendererFile = new URL("../src/lib/real-chrome-renderer.js", import.meta.url);
const rendererSource = fs.readFileSync(rendererFile, "utf8");

function loadRenderer() {
  const source = rendererSource.replace(/^import .+;\r?$/gm, "").replace(/^export /gm, "");
  return vm.runInNewContext(
    `${source}\n({ capture, preparePage, input, navigate, viewportCaptureClip, attach: (s) => sessions.set(s.id, s) })`,
    { Buffer, console, process: { env: {} }, URL, setTimeout, clearTimeout, enqueueBrowserInput, FULLSCREEN_SHIM },
    { filename: rendererFile.pathname },
  );
}

const plain = (value) => JSON.parse(JSON.stringify(value));

test("viewport capture clip follows the CSS visual viewport across sizes and scales", () => {
  const { viewportCaptureClip } = loadRenderer();
  const sizes = [[1280, 720], [720, 1280], [1920, 1080], [640, 360]];
  const scales = [1, 0.5, 1 / 3];
  for (const [width, height] of sizes) {
    for (const scale of scales) {
      const session = { width, height };
      const at = (metrics) => plain(viewportCaptureClip(session, metrics, scale));
      assert.deepEqual(at({ cssVisualViewport: { pageX: 0, pageY: 0 } }), { x: 0, y: 0, width, height, scale });
      assert.deepEqual(at({ cssVisualViewport: { pageX: 0, pageY: 270 } }), { x: 0, y: 270, width, height, scale });
      assert.deepEqual(at({ cssVisualViewport: { pageX: 640, pageY: 1840 } }), { x: 640, y: 1840, width, height, scale });
      // Fractional offsets (e.g. Retina scrolling) are kept, not rounded away.
      assert.deepEqual(at({ cssVisualViewport: { pageX: 0.5, pageY: 270.5 } }), { x: 0.5, y: 270.5, width, height, scale });
      // CSS-pixel metrics win over the DIP-based legacy field on Retina hosts.
      assert.deepEqual(at({ cssVisualViewport: { pageX: 0, pageY: 270 }, visualViewport: { pageX: 0, pageY: 540 } }), { x: 0, y: 270, width, height, scale });
      assert.deepEqual(at({ visualViewport: { pageX: 12, pageY: 34 } }), { x: 12, y: 34, width, height, scale });
      // Missing or invalid metrics keep the previous document-origin framing.
      for (const metrics of [null, undefined, {}, { cssVisualViewport: {} }, { cssVisualViewport: { pageX: -5, pageY: Number.NaN } }, { cssVisualViewport: { pageX: "x", pageY: Infinity } }]) {
        assert.deepEqual(at(metrics), { x: 0, y: 0, width, height, scale });
      }
    }
  }
  assert.equal(viewportCaptureClip({ width: 1280, height: 720 }, null, 0).scale, 1);
});

function fakeSession(cdp, extra = {}) {
  const writes = [];
  return {
    id: "unit", width: 1280, height: 720, quality: 70, cdp,
    clients: new Set([{ destroyed: false, write: (chunk) => writes.push(chunk) }]),
    captureErrors: 0, writes, ...extra,
  };
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

test("capture reads layout metrics then captures the scrolled viewport on the same target", async () => {
  const { capture } = loadRenderer();
  const calls = [];
  const cdp = {
    captureScale: 0.5,
    async call(method, params, timeoutMs) {
      calls.push({ method, params: plain(params), timeoutMs });
      if (method === "Page.getLayoutMetrics") return { cssVisualViewport: { pageX: 0, pageY: 1840, clientWidth: 1280, clientHeight: 720 } };
      return { data: JPEG };
    },
  };
  const session = fakeSession(cdp);
  const result = await capture(session);
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map((call) => call.method), ["Page.getLayoutMetrics", "Page.captureScreenshot"]);
  assert.ok(calls.every((call) => call.timeoutMs === 1500));
  assert.deepEqual(calls[1].params, {
    format: "jpeg", quality: 70, fromSurface: true,
    clip: { x: 0, y: 1840, width: 1280, height: 720, scale: 0.5 },
  });
  assert.equal(session.writes.length, 3);
  assert.match(session.writes[0].toString(), /Content-Type: image\/jpeg/);
});

test("capture stays pinned to its target when a handoff lands mid-frame", async () => {
  const { capture } = loadRenderer();
  const replacementCalls = [];
  const replacement = { async call(method) { replacementCalls.push(method); return {}; } };

  // Handoff during metrics with the old target going away: a transition, not an error.
  let session;
  const leaving = {
    async call(method) {
      if (method === "Page.getLayoutMetrics") {
        session.cdp = replacement;
        throw new Error("Chrome DevTools WebSocket closed");
      }
      throw new Error("unexpected screenshot on departed target");
    },
  };
  session = fakeSession(leaving);
  const transitioned = await capture(session);
  assert.equal(transitioned.transitioned, true);
  assert.equal(session.captureErrors, 0);
  assert.equal(session.capturing, false);

  // Handoff after metrics: the in-flight frame finishes on the pinned target.
  const pinnedCalls = [];
  const pinned = {
    async call(method, params) {
      pinnedCalls.push({ method, params: plain(params) });
      if (method === "Page.getLayoutMetrics") {
        session.cdp = replacement;
        return { cssVisualViewport: { pageX: 0, pageY: 270 } };
      }
      return { data: JPEG };
    },
  };
  session = fakeSession(pinned);
  assert.equal((await capture(session)).ok, true);
  assert.deepEqual(pinnedCalls.map((call) => call.method), ["Page.getLayoutMetrics", "Page.captureScreenshot"]);
  assert.equal(pinnedCalls[1].params.clip.y, 270);
  assert.deepEqual(replacementCalls, []);
});

test("capture bounds a stuck metrics call to one timeout and falls back on refusals", async () => {
  const { capture } = loadRenderer();
  const originalError = console.error;
  console.error = () => {};
  try {
    const timedOut = [];
    const stuck = fakeSession({
      async call(method) {
        timedOut.push(method);
        throw new Error(`${method} timed out`);
      },
    });
    const failed = await capture(stuck);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /Page\.getLayoutMetrics timed out/);
    assert.deepEqual(timedOut, ["Page.getLayoutMetrics"]);
    assert.equal(stuck.captureErrors, 1);
    assert.equal(stuck.capturing, false);
  } finally {
    console.error = originalError;
  }

  const refusedCalls = [];
  const refused = fakeSession({
    async call(method, params) {
      refusedCalls.push({ method, params: plain(params) });
      if (method === "Page.getLayoutMetrics") throw new Error("'Page.getLayoutMetrics' wasn't found");
      return { data: JPEG };
    },
  });
  assert.equal((await capture(refused)).ok, true);
  assert.deepEqual(refusedCalls[1].params.clip, { x: 0, y: 0, width: 1280, height: 720, scale: 1 });
});

// ---------------------------------------------------------------------------
// Actual frames from an offline Chrome: scroll, bottom marker, return, sideways,
// navigation and history restoration, at 1x and Retina (2x) device scale.

const ORIGIN = "http://yt-viewport.invalid";
const PALETTE = ["#d75046", "#2865aa", "#eb9328", "#28a982", "#ac58af", "#478fce", "#da5538", "#398560", "#ac693b", "#7559bc", "#fff341"];
const BACKGROUND = "#172b22";
const BAND = 240;
const TALL_BANDS = 10;
const END_TOP = TALL_BANDS * BAND;
const END_HEIGHT = 160;
const COLUMN = 320;
const COLUMNS = 8;
const PAGE_STYLE = `*{box-sizing:border-box}html,body{margin:0;background:${BACKGROUND}}`;
const PAGES = {
  "/tall": `<!doctype html><title>tall</title><style>${PAGE_STYLE}section{height:${BAND}px}footer{height:${END_HEIGHT}px}</style>`
    + PALETTE.slice(0, TALL_BANDS).map((color) => `<section style="background:${color}"></section>`).join("")
    + `<footer id="end" style="background:${PALETTE[10]}"></footer>`,
  "/wide": `<!doctype html><title>wide</title><style>${PAGE_STYLE}body{display:flex;width:${COLUMN * COLUMNS}px;height:100vh}div{flex:0 0 ${COLUMN}px}</style>`
    + PALETTE.slice(0, COLUMNS).map((color) => `<div style="background:${color}"></div>`).join(""),
};
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const NAMED = [...PALETTE.map((hex, i) => [i === 10 ? "END" : `C${i}`, rgb(hex)]), ["PAGE-BG", rgb(BACKGROUND)]];
function colorName(pixel) {
  let best = ["other", Infinity];
  for (const [name, value] of NAMED) {
    const distance = Math.max(...value.map((channel, i) => Math.abs(channel - pixel[i])));
    if (distance < best[1]) best = [name, distance];
  }
  return best[1] <= 24 ? best[0] : `other(${pixel.join(",")})`;
}
const tallTruth = (pageY) => (pageY >= END_TOP ? "END" : `C${Math.floor(pageY / BAND)}`);
const wideTruth = (pageX) => `C${Math.floor(pageX / COLUMN)}`;

function chromeCandidates() {
  if (process.env.CHROME_PATH) return [{ executablePath: process.env.CHROME_PATH, required: true }];
  const list = [];
  for (const executablePath of ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome"]) {
    if (fs.existsSync(executablePath)) list.push({ executablePath });
  }
  // Local fallback: an already-installed Playwright headless shell (never downloaded here).
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright");
  try {
    const dirs = fs.readdirSync(root).filter((name) => /^chromium_headless_shell-\d+$/.test(name)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const dir of dirs) {
      for (const arch of fs.readdirSync(path.join(root, dir)).filter((name) => name.startsWith("chrome-headless-shell-"))) {
        const executablePath = path.join(root, dir, arch, "chrome-headless-shell");
        if (fs.existsSync(executablePath)) list.push({ executablePath, singleProcess: true });
      }
    }
  } catch {}
  return list;
}

async function launchChrome(deviceScale) {
  const errors = [];
  for (const candidate of chromeCandidates()) {
    const args = [
      "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND", `--force-device-scale-factor=${deviceScale}`,
    ];
    if (candidate.singleProcess) args.push("--single-process", "--disable-gpu");
    try {
      const browser = await chromium.launch({ executablePath: candidate.executablePath, headless: true, args, timeout: 20_000 });
      browser.fixtureExecutable = candidate.executablePath;
      return browser;
    } catch (error) {
      if (candidate.required) throw error;
      errors.push(`${candidate.executablePath}: ${String(error.message).split("\n")[0]}`);
    }
  }
  return { unavailable: errors.join("; ") || "no Chrome executable found" };
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

for (const { deviceScale, sizes } of [
  { deviceScale: 1, sizes: [[1280, 720]] },
  { deviceScale: 2, sizes: [[1280, 720], [720, 1280]] },
]) {
  test(`Real Chrome stream frames match the scrolled viewport at ${deviceScale}x`, { timeout: 120_000 }, async (t) => {
    const browser = await launchChrome(deviceScale);
    if (browser.unavailable) {
      t.skip(`Chrome unavailable: ${browser.unavailable}`);
      return;
    }
    t.diagnostic(`Chrome ${browser.version()} at ${browser.fixtureExecutable}`);
    const renderer = loadRenderer();
    const timings = { metrics: [], screenshot: [] };
    try {
      const decoderContext = await withTimeout(
        browser.newContext({ offline: true, serviceWorkers: "block" }),
        10_000,
        `${deviceScale}x decoder newContext`,
      );
      const decoder = await withTimeout(decoderContext.newPage(), 10_000, `${deviceScale}x decoder newPage`);
      for (const [width, height] of sizes) {
        const label = `${width}x${height}@${deviceScale}x`;
        const context = await withTimeout(
          browser.newContext({ viewport: { width, height }, offline: true, serviceWorkers: "block" }),
          10_000,
          `${label} newContext`,
        );
        try {
          await context.route("**/*", (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== ORIGIN || !PAGES[url.pathname]) return route.abort();
            return route.fulfill({ contentType: "text/html", body: PAGES[url.pathname] });
          });
          // Track document lifecycle and wheel-initiated scroll completion
          // separately: real wheel input must wait for scrollend (including
          // macOS elastic overscroll bounce-back), whereas navigation and
          // history scroll restoration may emit scroll without scrollend on some
          // Chrome versions (or restore directly via bfcache pageshow).
          await context.addInitScript(() => {
            if (window.__ytScrollTracker) return;
            const tracker = {
              supported: "onscrollend" in window,
              pageShows: 0,
              pageVisible: false,
              persisted: false,
              scrolls: 0,
              scrollEnds: 0,
              wheelPending: false,
              wheelScrolling: false,
              wheelOrigin: null,
              wheelScrollEnds: 0,
            };
            const clearWheel = () => {
              tracker.wheelPending = false;
              tracker.wheelScrolling = false;
              tracker.wheelOrigin = null;
            };
            window.addEventListener("pageshow", (event) => {
              tracker.pageShows += 1;
              tracker.pageVisible = true;
              tracker.persisted = Boolean(event.persisted);
              clearWheel();
            });
            window.addEventListener("pagehide", () => {
              tracker.pageVisible = false;
              clearWheel();
            });
            window.addEventListener("scroll", () => {
              tracker.scrolls += 1;
              if (tracker.wheelPending) tracker.wheelScrolling = true;
            }, true);
            window.addEventListener("scrollend", () => {
              tracker.scrollEnds += 1;
              if (tracker.wheelPending) {
                const origin = tracker.wheelOrigin;
                if (!origin || scrollX !== origin.x || scrollY !== origin.y) {
                  tracker.wheelScrollEnds += 1;
                  clearWheel();
                }
              } else {
                tracker.wheelScrolling = false;
              }
            }, true);
            window.__ytScrollTracker = tracker;
          });
          const page = await withTimeout(context.newPage(), 10_000, `${label} newPage`);
          await withTimeout(page.goto(`${ORIGIN}/tall`, { timeout: 15_000 }), 16_000, `${label} goto /tall`);
          await withTimeout(page.bringToFront(), 5_000, `${label} bringToFront`);
          const target = await withTimeout(context.newCDPSession(page), 10_000, `${label} newCDPSession`);
          const cdp = {
            ready: Promise.resolve(),
            async call(method, params = {}, timeoutMs = 10_000) {
              const startedAt = performance.now();
              const callTimeoutMs = Math.max(Number(timeoutMs) || 0, 10_000);
              try {
                return await withTimeout(target.send(method, params), callTimeoutMs, `${label} CDP ${method}`);
              } finally {
                if (method === "Page.getLayoutMetrics") timings.metrics.push(performance.now() - startedAt);
                if (method === "Page.captureScreenshot") timings.screenshot.push(performance.now() - startedAt);
              }
            },
          };
          const session = {
            id: label, width, height, quality: 70, cdp, mainCdp: cdp, mainTargetId: "fixture",
            secondaryTargetId: null, clients: new Set(), captureErrors: 0,
          };
          renderer.attach(session);
          await withTimeout(renderer.preparePage(session), 10_000, `${label} preparePage`);
          assert.equal(
            await withTimeout(page.evaluate(() => devicePixelRatio), 5_000, `${label} devicePixelRatio`),
            deviceScale,
            `${label} device scale`,
          );

          const settle = async ({ waitForWheelEndAfter = null, previousPos = null, expectedPath = null } = {}) => {
            if (waitForWheelEndAfter !== null) {
              await withTimeout(
                page.waitForFunction(({ prevWheelEnds, prevPos }) => {
                  const tracker = window.__ytScrollTracker;
                  const moved = !prevPos || scrollX !== prevPos.x || scrollY !== prevPos.y;
                  const ended = !tracker?.supported || (
                    tracker.wheelScrollEnds > prevWheelEnds
                    && !tracker.wheelPending
                    && !tracker.wheelScrolling
                  );
                  return moved && ended;
                }, { prevWheelEnds: waitForWheelEndAfter, prevPos: previousPos }, { polling: 25, timeout: 3000 }),
                5_000,
                `${label} waitForFunction(wheelEnd)`,
              );
            } else {
              await withTimeout(
                page.waitForFunction((targetPath) => {
                  const tracker = window.__ytScrollTracker;
                  const pathOk = !targetPath || location.pathname === targetPath;
                  const lifecycleReady = document.readyState === "complete"
                    && Boolean(tracker?.pageShows > 0)
                    && Boolean(tracker?.pageVisible);
                  const wheelIdle = !tracker?.supported || (!tracker?.wheelPending && !tracker?.wheelScrolling);
                  return pathOk && lifecycleReady && wheelIdle;
                }, expectedPath, { polling: 25, timeout: 3000 }),
                5_000,
                `${label} waitForFunction(${expectedPath || "ready"})`,
              );
            }

            const settleDeadline = Date.now() + 6_000;
            let previous = "";
            let stableCount = 0;
            let rafFallbacks = 0;
            let settled = null;
            let lastSample = null;
            let lastViewport = null;
            for (let i = 0; i < 40 && Date.now() < settleDeadline; i += 1) {
              const remainingMs = Math.max(100, settleDeadline - Date.now());
              const sample = await withTimeout(
                page.evaluate((rafBudgetMs) => new Promise((resolve) => {
                  let done = false;
                  let raf1 = 0;
                  let raf2 = 0;
                  const finish = (sync) => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    if (raf1) cancelAnimationFrame(raf1);
                    if (raf2) cancelAnimationFrame(raf2);
                    const tracker = window.__ytScrollTracker;
                    resolve({
                      sync,
                      path: location.pathname,
                      x: scrollX,
                      y: scrollY,
                      maxX: document.documentElement.scrollWidth - innerWidth,
                      maxY: document.documentElement.scrollHeight - innerHeight,
                      w: innerWidth,
                      h: innerHeight,
                      readyState: document.readyState,
                      pageShows: Number(tracker?.pageShows || 0),
                      pageVisible: Boolean(tracker?.pageVisible),
                      persisted: Boolean(tracker?.persisted),
                      scrollEndSupported: Boolean(tracker?.supported),
                      scrolls: Number(tracker?.scrolls || 0),
                      scrollEnds: Number(tracker?.scrollEnds || 0),
                      wheelPending: Boolean(tracker?.wheelPending),
                      wheelScrolling: Boolean(tracker?.wheelScrolling),
                      wheelScrollEnds: Number(tracker?.wheelScrollEnds || 0),
                    });
                  };
                  const timer = setTimeout(() => finish("timeout"), rafBudgetMs);
                  raf1 = requestAnimationFrame(() => {
                    raf1 = 0;
                    raf2 = requestAnimationFrame(() => {
                      raf2 = 0;
                      finish("raf");
                    });
                  });
                }), Math.min(120, remainingMs)),
                Math.min(3_000, Math.max(1_000, remainingMs)),
                `${label} settle sample`,
              );
              if (sample.sync === "timeout") rafFallbacks += 1;
              const key = `${sample.path},${sample.x},${sample.y},${sample.maxX},${sample.maxY},${sample.w},${sample.h},${sample.pageShows},${sample.scrolls},${sample.scrollEnds}`;
              const ready = (!expectedPath || sample.path === expectedPath)
                && sample.readyState === "complete"
                && sample.pageShows > 0
                && sample.pageVisible
                && (!sample.scrollEndSupported || (!sample.wheelPending && !sample.wheelScrolling));
              if (ready) {
                stableCount = key === previous ? stableCount + 1 : 1;
                previous = key;
              } else {
                stableCount = 0;
                previous = "";
              }
              const requiredStable = sample.sync === "raf" ? 2 : 3;
              if (ready && stableCount >= requiredStable) {
                const metrics = await withTimeout(
                  target.send("Page.getLayoutMetrics"),
                  Math.min(3_000, Math.max(500, settleDeadline - Date.now())),
                  `${label} settle Page.getLayoutMetrics`,
                );
                const viewport = metrics?.cssVisualViewport || metrics?.visualViewport || {};
                const pageX = Number(viewport.pageX || 0);
                const pageY = Number(viewport.pageY || 0);
                lastViewport = { pageX, pageY };
                if (Math.abs(pageX - sample.x) <= 0.5 && Math.abs(pageY - sample.y) <= 0.5) {
                  settled = sample;
                  break;
                }
              }
              lastSample = sample;
            }
            assert.ok(
              settled,
              `${label} scroll/viewport did not settle (rafFallbacks=${rafFallbacks}, sample=${JSON.stringify(lastSample)}, viewport=${JSON.stringify(lastViewport)})`,
            );
            return settled;
          };
          const wheel = async (dx, dy) => {
            const before = await withTimeout(page.evaluate(({ deltaX, deltaY }) => {
              const x = scrollX;
              const y = scrollY;
              const maxX = document.documentElement.scrollWidth - innerWidth;
              const maxY = document.documentElement.scrollHeight - innerHeight;
              const expectsScroll = (deltaY > 0 && y < maxY)
                || (deltaY < 0 && y > 0)
                || (deltaX > 0 && x < maxX)
                || (deltaX < 0 && x > 0);
              const tracker = window.__ytScrollTracker;
              if (tracker?.supported && expectsScroll) {
                tracker.wheelPending = true;
                tracker.wheelScrolling = false;
                tracker.wheelOrigin = { x, y };
              }
              return {
                x,
                y,
                expectsScroll,
                wheelScrollEnds: Number(tracker?.wheelScrollEnds || 0),
              };
            }, { deltaX: dx, deltaY: dy }), 5_000, `${label} wheel pre-state`);
            await withTimeout(
              renderer.input(label, { type: "scroll", x: 0.5, y: 0.5, dx, dy }),
              10_000,
              `${label} wheel input(${dx},${dy})`,
            );
            return settle(before.expectsScroll
              ? { waitForWheelEndAfter: before.wheelScrollEnds, previousPos: { x: before.x, y: before.y } }
              : {});
          };
          const frame = async () => {
            const chunks = [];
            session.clients = new Set([{ destroyed: false, write: (chunk) => chunks.push(chunk) }]);
            const result = await withTimeout(renderer.capture(session), 15_000, `${label} capture`);
            assert.equal(result.ok, true, `${label} capture failed: ${result.error || ""}`);
            const decoded = await withTimeout(decoder.evaluate(async ({ data, width: cssWidth, height: cssHeight }) => {
              const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
              const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
              const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
              const ctx = canvas.getContext("2d");
              ctx.drawImage(bitmap, 0, 0);
              const { data: pixels } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
              const at = (x, y) => {
                const i = (Math.floor(y) * bitmap.width + Math.floor(x)) * 4;
                return [pixels[i], pixels[i + 1], pixels[i + 2]];
              };
              const column = [];
              for (let y = 0; y < cssHeight; y += 1) column.push(at(bitmap.width * 0.6, (y + 0.5) * bitmap.height / cssHeight));
              const row = [];
              for (let x = 0; x < cssWidth; x += 1) row.push(at((x + 0.5) * bitmap.width / cssWidth, bitmap.height * 0.4));
              return { width: bitmap.width, height: bitmap.height, column, row };
            }, { data: chunks[1].toString("base64"), width, height }), 10_000, `${label} decode frame`);
            assert.deepEqual([decoded.width, decoded.height], [width, height], `${label} stream dimensions stay at the requested size`);
            return { column: decoded.column.map(colorName), row: decoded.row.map(colorName) };
          };
          const expectVertical = async (state, step) => {
            const { column } = await frame();
            let rows = 0;
            let matches = 0;
            for (let y = 4; y < height - 4; y += 1) {
              const pageY = state.y + y;
              const edge = pageY % BAND;
              if (edge < 6 || edge >= BAND - 6 || Math.abs(pageY - END_TOP) < 6) continue;
              rows += 1;
              if (column[y] === tallTruth(pageY)) matches += 1;
            }
            assert.ok(rows > height * 0.8, `${label} ${step} sampled rows`);
            assert.ok(matches / rows > 0.98, `${label} ${step} at scrollY=${state.y}: ${matches}/${rows} rows match; top=${column[10]}, bottom=${column[height - 10]}`);
            if (state.y > 0) assert.notEqual(column[10], "PAGE-BG", `${label} ${step} must not show blank page background at the top`);
            return column;
          };
          const expectHorizontal = async (state, step) => {
            const { row } = await frame();
            let cols = 0;
            let matches = 0;
            for (let x = 4; x < width - 24; x += 1) {
              const edge = (state.x + x) % COLUMN;
              if (edge < 6 || edge >= COLUMN - 6) continue;
              cols += 1;
              if (row[x] === wideTruth(state.x + x)) matches += 1;
            }
            assert.ok(matches / cols > 0.98, `${label} ${step} at scrollX=${state.x}: ${matches}/${cols} columns match`);
          };

          // Top, then trusted wheel scrolls through the real input queue.
          let state = await settle({ expectedPath: "/tall" });
          assert.equal(state.y, 0);
          await expectVertical(state, "top");
          state = await wheel(0, 270);
          assert.ok(state.y > 0, `${label} wheel scrolled the document`);
          await expectVertical(state, "first scroll");
          state = await wheel(0, 540);
          await expectVertical(state, "deeper scroll");

          // Bottom: the END marker must fill the last rows of the frame.
          for (let i = 0; i < 6 && state.y < state.maxY; i += 1) state = await wheel(0, 2000);
          assert.equal(state.y, state.maxY, `${label} reached the bottom`);
          const bottom = await expectVertical(state, "bottom");
          const endStart = END_TOP - state.y;
          assert.equal(bottom[height - 6], "END", `${label} END marker at the bottom edge: ${bottom.slice(endStart - 2, endStart + 4).join(",")} … ${bottom.slice(height - 12).join(",")}`);
          const endSpan = bottom.slice(endStart + 6, height - 4);
          const badEndIndex = endSpan.findIndex((name) => name !== "END");
          assert.equal(badEndIndex, -1, `${label} END marker spans its rows (first mismatch at y=${endStart + 6 + badEndIndex}: ${endSpan[badEndIndex]}, tail=${bottom.slice(height - 12).join(",")})`);

          // Partway back up, then all the way back to the top.
          state = await wheel(0, -270);
          assert.ok(state.y < state.maxY);
          await expectVertical(state, "back up");
          for (let i = 0; i < 6 && state.y > 0; i += 1) state = await wheel(0, -2000);
          assert.equal(state.y, 0, `${label} returned to the top`);
          await expectVertical(state, "returned");

          // Navigation while scrolled lands on the new document's origin.
          state = await wheel(0, 810);
          assert.ok(state.y > 0);
          await withTimeout(renderer.navigate(label, { url: `${ORIGIN}/wide` }), 10_000, `${label} navigate /wide`);
          await withTimeout(page.waitForURL(`${ORIGIN}/wide`, { timeout: 15_000 }), 16_000, `${label} waitForURL /wide`);
          state = await settle({ expectedPath: "/wide" });
          assert.deepEqual([state.x, state.y], [0, 0]);
          await expectHorizontal(state, "navigated");

          // Sideways scroll, then back.
          state = await wheel(500, 0);
          assert.ok(state.x > 0, `${label} wheel scrolled sideways`);
          await expectHorizontal(state, "sideways");
          for (let i = 0; i < 6 && state.x < state.maxX; i += 1) state = await wheel(2000, 0);
          assert.equal(state.x, state.maxX);
          await expectHorizontal(state, "far right");
          state = await wheel(-2000, 0);
          assert.equal(state.x, 0);
          await expectHorizontal(state, "sideways return");

          // History back restores whatever scroll position Chrome chooses; frames follow it.
          await withTimeout(page.goBack({ timeout: 15_000 }), 16_000, `${label} goBack`);
          await withTimeout(page.waitForURL(`${ORIGIN}/tall`, { timeout: 15_000 }), 16_000, `${label} waitForURL /tall`);
          state = await settle({ expectedPath: "/tall" });
          assert.equal(state.x, 0, `${label} history back horizontal offset`);
          assert.ok(state.y >= 0 && state.y <= state.maxY && state.maxY > 0, `${label} history back restored viewport in bounds`);
          await expectVertical(state, "history back");
          const restoredY = state.y;
          state = await wheel(0, 270);
          assert.ok(state.y > restoredY, `${label} wheel scrolled further after history back`);
          await expectVertical(state, "scroll after history back");
        } finally {
          await withTimeout(context.close(), 10_000, `${label} close context`).catch((err) => {
            t.diagnostic(`${label} context close warning: ${err.message}`);
          });
        }
      }
      await withTimeout(decoderContext.close(), 10_000, `${deviceScale}x close decoderContext`);
    } finally {
      await withTimeout(browser.close(), 10_000, `${deviceScale}x close browser`).catch((err) => {
        t.diagnostic(`${deviceScale}x browser close warning: ${err.message}`);
      });
    }
    const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] || 0;
    t.diagnostic(`median CDP ms at ${deviceScale}x: getLayoutMetrics=${median(timings.metrics).toFixed(2)} captureScreenshot=${median(timings.screenshot).toFixed(2)} (n=${timings.metrics.length})`);
  });
}
