import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../tesla-remote-play/player.js", import.meta.url), "utf8");

function fixture({ latency = false } = {}) {
  let time = 1000;
  let serial = 0;
  let open = true;
  let stops = 0;
  const requests = [];
  const drawn = [];
  const decoders = [];
  const timers = new Map();
  const events = new Map();
  const elements = new Map();
  const element = key => {
    if (!elements.has(key)) elements.set(key, {
      addEventListener() {},
      setAttribute() {},
      getContext: () => ({ drawImage: frame => drawn.push(frame.timestamp) }),
      hidden: true,
    });
    return elements.get(key);
  };
  const document = {
    getElementById: element, querySelector: element, hidden: false,
    addEventListener: (name, callback) => events.set(name, callback),
  };
  class MockDecoder {
    static async isConfigSupported() { return { supported: true }; }
    constructor(callbacks) { this.callbacks = callbacks; decoders.push(this); }
    configure() { this.state = "configured"; }
    close() { this.state = "closed"; }
  }
  const global = vm.createContext({
    document, URLSearchParams, location: { search: "?diagnostics=1" },
    sessionStorage: { getItem: () => null },
    window: { addEventListener: (name, callback) => events.set(name, callback) },
    fetch: () => new Promise(() => {}),
    performance: { now: () => time },
    VideoDecoder: MockDecoder,
    setInterval() {},
    clearInterval() {},
    setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, due: time + delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    fixtureApi: {
      requestIdr: () => { requests.push(time); },
      netReady: () => open ? 1 : 0,
      sessionStop: () => { stops++; },
    },
  });
  const run = code => vm.runInContext(code, global);
  run(source);
  run("active = true; api = fixtureApi; checkedVideoConfig = {}; latencyMode = " + latency);
  const configure = () => run("configureDecoder([], [], decoderGeneration)");
  function advance(to) {
    for (;;) {
      const [next] = [...timers.entries()].sort((a, b) => a[1].due - b[1].due);
      if (!next || next[1].due > to) break;
      const [id, { fn, due }] = next;
      time = due;
      timers.delete(id);
      fn();
    }
    time = to;
  }
  function picture(timestamp, arrival = time, decoder = decoders.at(-1)) {
    run("pendingVideo.set(" + timestamp + ", " + arrival + ")");
    const frame = { timestamp, displayWidth: 8, displayHeight: 8, closed: false,
      close() { this.closed = true; } };
    decoder.callbacks.output(frame);
    assert.equal(frame.closed, true, "all output frames must be released");
  }
  return { run, configure, advance, picture, document, events, drawn, decoders, requests,
    counters: () => global.window.teslaRemotePlayDiagnostics().counts,
    retry: () => element("retry"),
    status: () => element("recoveryStatus"),
    overlay: () => element("overlay"),
    disableRelay: () => { open = false; },
    stops: () => stops,
  };
}

for (const profile of ["540", "720", "720-latency", "1080"]) {
  test("decoder recovery resumes drawing on " + profile, async () => {
    const f = fixture({ latency: profile === "720-latency" });
    await f.configure();
    f.picture(1);
    f.advance(1050);
    const failed = f.decoders.at(-1);
    failed.callbacks.error(Error("deterministic decoder failure"));
    assert.equal(failed.state, "closed");
    assert.equal(f.status().hidden, false);
    assert.deepEqual(f.requests, [1050]);
    f.advance(1200);
    await f.configure();
    f.picture(2);
    assert.equal(f.status().hidden, true);
    f.advance(2000);
    assert.deepEqual(f.drawn, [1, 2]);
    assert.deepEqual(f.requests, [1050]);
    assert.equal(f.counters().decoderErrors, 1);
    assert.equal(f.stops(), 0);
  });
}

test("silent-picture watchdog is bounded and stays idle without a live foreground picture", async () => {
  const f = fixture();
  await f.configure();
  f.advance(2500);
  f.run("checkVideoStall(performance.now())");
  assert.deepEqual(f.requests, [], "initial startup is not a stalled stream");
  f.picture(1);
  f.document.hidden = true;
  f.events.get("visibilitychange")();
  f.advance(5000);
  f.run("checkVideoStall(performance.now())");
  assert.deepEqual(f.requests, [], "background does not request frames");
  f.document.hidden = false;
  f.events.get("visibilitychange")();
  f.run("checkVideoStall(performance.now())");
  assert.deepEqual(f.requests, [], "foreground gets a fresh grace window");
  f.advance(6500);
  f.run("checkVideoStall(performance.now())");
  f.advance(8000);
  assert.deepEqual(f.requests, [6500, 7000, 7500]);
  assert.equal(f.stops(), 1);
  assert.equal(f.retry().hidden, false);
  assert.equal(f.status().hidden, true);
  assert.match(f.overlay().textContent, /recovery timed out/i);
  assert.equal(f.counters().videoRecoveryExhausted, 1);
  f.advance(10000);
  assert.deepEqual(f.requests, [6500, 7000, 7500]);
});

test("healthy decoding drops stale or reordered output without an unnecessary reset", async () => {
  const f = fixture({ latency: true });
  await f.configure();
  const sameDecoder = f.decoders.at(-1);
  f.picture(1);
  f.advance(1161);
  f.picture(2, 1000);
  assert.equal(sameDecoder.state, "configured");
  assert.deepEqual(f.requests, []);
  f.picture(4);
  f.picture(3);
  f.picture(5);
  assert.deepEqual(f.drawn, [1, 4, 5]);
  assert.equal(f.counters().agedOutput, 1);
  assert.equal(f.counters().outOfOrderOutput, 1);
  sameDecoder.callbacks.error(Error("actual decoder failure"));
  assert.equal(sameDecoder.state, "closed");
  assert.deepEqual(f.requests, [1161]);
});

test("a missing relay and an unsupported decoder recovery export do not request pictures", async () => {
  const f = fixture();
  await f.configure();
  f.picture(1);
  f.advance(5000);
  f.disableRelay();
  f.run("checkVideoStall(performance.now())");
  assert.deepEqual(f.requests, []);
  f.run("api = { netReady: () => 1 }; checkVideoStall(performance.now())");
  assert.deepEqual(f.requests, []);
});
