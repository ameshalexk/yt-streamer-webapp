import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/ai-media-agent-adapter.js', import.meta.url), 'utf8');

function fixture(get) {
  const listeners = new Map();
  const playCalls = [];
  const screen = { classList: { contains: () => false } };
  const context = {
    location: { hostname: 'stream.ameshalex.com', search: '' }, URLSearchParams,
    addEventListener(name, fn) { listeners.set(name, fn); },
    dispatchEvent(event) { listeners.get(event.type)?.(event); },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: { querySelector: selector => selector === '#screen' ? screen : null },
    performance: { now: () => 0 }, mediaSelectionEpoch: 0,
    api: { get }, replayFn: null, streamAttempt: 0, playbackPaused: false,
    state: {}, streamSeek: {}, activeCompat: null, getStreamCurrentTime: () => 0,
    streamYoutubeSearchResult: async (item, _queue, options) => {
      playCalls.push({ item, options });
      return true;
    },
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'ai-media-agent-adapter.js' });
  return { agent: context.YTStreamerMediaAgent, context, playCalls };
}

const item = (id, title, extra = {}) => ({
  id, title, channelTitle: 'Fixture', duration: 60,
  url: `https://www.youtube.com/watch?v=${id}`, ...extra,
});
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

test('an older search completion cannot replace newer results', async () => {
  const old = deferred();
  const fresh = deferred();
  const { agent, playCalls } = fixture(url => url.includes('q=old') ? old.promise : fresh.promise);
  const first = agent.execute('search_media', { query: 'old' });
  const second = agent.execute('search_media', { query: 'fresh' });
  fresh.resolve({ items: [item('fresh000001', 'Fresh result')] });
  const latest = await second;
  old.resolve({ items: [item('older000001', 'Old result')] });
  assert.equal((await first).status, 'cancelled');
  assert.equal(latest.status, 'completed');
  assert.equal(latest.result.results[0].media_id, 'fresh000001');

  const played = await agent.execute('play_media', {
    media_id: 'fresh000001',
  }, { previewPin: latest.result.results[0].adapterPin, expectedPlaybackRevision: 0 });
  assert.equal(played.status, 'accepted');
  assert.equal(playCalls[0].item.id, 'fresh000001');
});

test('a candidate pin remains playable after a later search replaces the result list', async () => {
  const { agent, playCalls } = fixture(async url => ({ items: [
    url.includes('q=first') ? item('first000001', 'First result', { isUpcoming: true, available: false })
      : item('later000001', 'Later result'),
  ] }));
  const first = await agent.execute('search_media', { query: 'first' });
  const later = await agent.execute('search_media', { query: 'later' });
  const pinned = first.result.results[0];
  assert.equal(pinned.is_upcoming, true);
  assert.equal(pinned.available, false);
  assert.equal(pinned.playable, true);
  const played = await agent.execute('play_media', { media_id: pinned.media_id }, {
    previewPin: pinned.adapterPin, expectedPlaybackRevision: 0,
  });
  assert.equal(later.result.results[0].media_id, 'later000001');
  assert.equal(played.status, 'accepted');
  assert.equal(playCalls[0].item.id, 'first000001');
});

test('a same-tab playback intent cancels an in-flight play before it can complete', async () => {
  const gate = deferred();
  const { agent, context } = fixture(async () => ({ items: [item('fixture0001', 'Fixture')] }));
  // Hold the stream startup at the same boundary as the app history lookup.
  context.streamYoutubeSearchResult = async () => gate.promise;
  const results = await agent.execute('search_media', { query: 'fixture' });
  const owner = {};
  const pending = agent.execute('play_media', { media_id: 'fixture0001' }, {
    expectedPlaybackRevision: 0, owner,
  });
  await Promise.resolve();
  context.mediaSelectionEpoch = 1;
  context.dispatchEvent(new context.CustomEvent('yt-streamer:playback-intent', {
    detail: { revision: 1, owner: null },
  }));
  gate.resolve(true);
  assert.equal((await pending).status, 'cancelled');
  assert.equal(results.status, 'completed');
});

test('ordinary and preview searches do not cancel or populate each other', async () => {
  const ordinary = deferred();
  const preview = deferred();
  const { agent, playCalls } = fixture(url => url.includes('q=ordinary') ? ordinary.promise : preview.promise);
  const first = agent.execute('search_media', { query: 'ordinary' });
  const second = agent.execute('search_media', { query: 'preview' }, { intentOwner: 'preview' });
  preview.resolve({ items: [item('preview0001', 'Preview', {url:'https://example.test/not-the-video'})] });
  const offered = await second;
  ordinary.resolve({ items: [item('ordinary001', 'Ordinary')] });
  assert.equal((await first).status, 'completed');
  assert.equal((await agent.execute('play_media', { media_id: 'preview0001' })).status, 'failed');
  assert.equal((await agent.execute('play_media', { media_id: 'ordinary001' })).status, 'accepted');
  assert.equal((await agent.execute('play_media', { media_id: 'preview0001' }, {
    intentOwner: 'preview', previewPin: offered.result.results[0].adapterPin,
  })).status, 'accepted');
  assert.deepEqual(playCalls.map(call => call.item.id), ['ordinary001', 'preview0001']);
  assert.equal(playCalls[1].item.url, 'https://www.youtube.com/watch?v=preview0001');
});

test('YTStreamerMediaAgent seek_relative enforces bounded seconds and preserves paused vs playing state', async () => {
  let paused = false;
  let currentPos = 60;
  let pausedResumeAt = 60;
  const seeks = [];
  const uiUpdates = [];
  const screenClasses = new Set(['playing']);
  const screen = { classList: { contains: name => screenClasses.has(name) } };
  const streamSeek = { seekable: true, isLive: false, duration: 300, startAt: 60, liveAtMs: 0 };
  const ctx = vm.createContext({
    location: { hostname: 'stream.ameshalex.com', search: '' },
    URLSearchParams,
    performance: { now: () => 1000 },
    document: { querySelector: sel => (sel === '#screen' ? screen : null) },
    mediaSelectionEpoch: 1,
    replayFn: () => {},
    activeCompat: null,
    state: { youtubeSearchPlayingId: 'abc12345678' },
    streamAttempt: 1,
    get playbackPaused() { return paused; },
    set playbackPaused(v) { paused = v; },
    get pausedResumeAt() { return pausedResumeAt; },
    set pausedResumeAt(v) { pausedResumeAt = v; },
    streamSeek,
    getStreamCurrentTime: () => currentPos,
    streamSeekTarget: v => Math.max(0, Math.min(v, streamSeek.duration - 2)),
    updateStreamSeekUi: t => uiUpdates.push(t),
    seekStreamTo: t => { seeks.push(t); currentPos = t; streamSeek.startAt = t; },
    pausePlayback: () => { paused = true; pausedResumeAt = currentPos; },
    resumePlayback: async () => { paused = false; },
    YTStreamerTeslaMonFullscreen: { kind: () => 'none' },
  });
  ctx.globalThis = ctx;
  vm.runInContext(source, ctx, { filename: 'ai-media-agent-adapter.js' });

  // Out-of-bounds or zero seek delta is rejected.
  assert.equal((await ctx.YTStreamerMediaAgent.execute('seek_relative', { delta_seconds: 0 })).error, 'invalid_seek_delta');
  assert.equal((await ctx.YTStreamerMediaAgent.execute('seek_relative', { delta_seconds: 301 })).error, 'invalid_seek_delta');
  assert.equal((await ctx.YTStreamerMediaAgent.execute('seek_relative', { delta_seconds: -301 })).error, 'invalid_seek_delta');
  assert.deepEqual(seeks, []);

  // Playing seek calls seekStreamTo and stays playing.
  const fwd = await ctx.YTStreamerMediaAgent.execute('seek_relative', { delta_seconds: 15 });
  assert.equal(fwd.status, 'accepted');
  assert.deepEqual(seeks, [75]);
  assert.equal(paused, false);

  // Paused seek updates paused position without calling seekStreamTo/replayFn and stays paused.
  await ctx.YTStreamerMediaAgent.execute('pause', {});
  assert.equal(paused, true);
  const rew = await ctx.YTStreamerMediaAgent.execute('seek_relative', { delta_seconds: -20 });
  assert.equal(rew.status, 'completed');
  assert.equal(paused, true);
  assert.equal(pausedResumeAt, 55);
  assert.equal(streamSeek.startAt, 55);
  assert.deepEqual(seeks, [75], 'paused seek must not invoke seekStreamTo/replayFn');
  assert.deepEqual(uiUpdates, [55]);

  // Idle player refuses seek_relative.
  screenClasses.delete('playing');
  assert.equal((await ctx.YTStreamerMediaAgent.execute('seek_relative', { delta_seconds: 10 })).error, 'no_active_playback');
});
