import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = source.indexOf('async function loadYoutubeHistory(');
const end = source.indexOf('\nasync function performYoutubeSearch()', start);
assert.ok(start >= 0 && end > start);

function setup() {
  const pending = [];
  const toasts = [];
  let renders = 0;
  const state = { youtubeHistory: [], youtubeHistoryLoaded: false, youtubeHistoryLoading: false, youtubeHistoryError: '' };
  const context = vm.createContext({
    state, Date, WATCH_HISTORY_LIMIT: 20, toast: message => toasts.push(message),
    api: { get: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) },
    renderYoutubeHistory: () => { renders++; }, updateYoutubeSearchBookmarks() {}
  });
  vm.runInContext(source.slice(start, end), context);
  return { state, pending, toasts, context, getRenders: () => renders };
}

test('older history success cannot overwrite newer history', async () => {
  const { state, pending, context, getRenders } = setup();
  const old = context.loadYoutubeHistory();
  const recent = context.loadYoutubeHistory();
  pending[1].resolve([{ id: 'recent' }]);
  await recent;
  const renders = getRenders();
  pending[0].resolve([{ id: 'old' }]);
  await old;
  assert.equal(state.youtubeHistory[0].id, 'recent');
  assert.equal(state.youtubeHistoryLoaded, true);
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(getRenders(), renders);
});

test('older history failure cannot clear newer results or show a stale error', async () => {
  const { state, pending, context, toasts, getRenders } = setup();
  const old = context.loadYoutubeHistory();
  const recent = context.loadYoutubeHistory();
  pending[1].resolve([{ id: 'recent' }]);
  await recent;
  const renders = getRenders();
  pending[0].reject(new Error('obsolete failure'));
  await old;
  assert.equal(state.youtubeHistory[0].id, 'recent');
  assert.equal(state.youtubeHistoryError, '');
  assert.equal(state.youtubeHistoryLoaded, true);
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(toasts.length, 0);
  assert.equal(getRenders(), renders);
});


test('older history success settling first leaves latest refresh pending', async () => {
  const { state, pending, context, getRenders } = setup();
  const old = context.loadYoutubeHistory();
  const recent = context.loadYoutubeHistory();
  pending[0].resolve([{ id: 'old' }]);
  await old;
  assert.equal(state.youtubeHistory.length, 0);
  assert.equal(state.youtubeHistoryLoaded, false);
  assert.equal(state.youtubeHistoryLoading, true);
  const renders = getRenders();
  pending[1].resolve([{ id: 'recent' }]);
  await recent;
  assert.equal(state.youtubeHistory[0].id, 'recent');
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(getRenders(), renders + 1);
});

test('latest history failure wins even when older refresh succeeds first', async () => {
  const { state, pending, context, toasts } = setup();
  const old = context.loadYoutubeHistory();
  const recent = context.loadYoutubeHistory();
  pending[0].resolve([{ id: 'old' }]);
  await old;
  pending[1].reject(new Error('latest failure'));
  await recent;
  assert.equal(state.youtubeHistory.length, 0);
  assert.equal(state.youtubeHistoryLoaded, false);
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(state.youtubeHistoryError, 'latest failure');
  assert.deepEqual(toasts, ['latest failure']);
});

test('three overlapping refreshes ignore both stale completions', async () => {
  const { state, pending, context, toasts, getRenders } = setup();
  const first = context.loadYoutubeHistory();
  const second = context.loadYoutubeHistory();
  const third = context.loadYoutubeHistory();
  pending[1].reject(new Error('stale middle error'));
  await second;
  assert.equal(state.youtubeHistoryLoading, true);
  assert.equal(state.youtubeHistoryError, '');
  pending[2].resolve([{ id: 'latest' }]);
  await third;
  const renders = getRenders();
  pending[0].resolve([{ id: 'first' }]);
  await first;
  assert.equal(state.youtubeHistory[0].id, 'latest');
  assert.equal(state.youtubeHistoryLoaded, true);
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(toasts.length, 0);
  assert.equal(getRenders(), renders);
});

test('latest refresh failure remains authoritative after two older successes', async () => {
  const { state, pending, context, toasts } = setup();
  const first = context.loadYoutubeHistory();
  const second = context.loadYoutubeHistory();
  const third = context.loadYoutubeHistory();
  pending[2].reject(new Error('current failure'));
  await third;
  pending[0].resolve([{ id: 'first' }]);
  pending[1].resolve([{ id: 'second' }]);
  await Promise.all([first, second]);
  assert.equal(state.youtubeHistory.length, 0);
  assert.equal(state.youtubeHistoryLoaded, false);
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(state.youtubeHistoryError, 'current failure');
  assert.deepEqual(toasts, ['current failure']);
});

test('stale failure settling first leaves latest refresh loading without a toast', async () => {
  const { state, pending, context, toasts, getRenders } = setup();
  const old = context.loadYoutubeHistory();
  const recent = context.loadYoutubeHistory();
  const renders = getRenders();
  pending[0].reject(new Error('outdated network error'));
  await old;
  assert.equal(state.youtubeHistoryLoading, true);
  assert.equal(state.youtubeHistoryError, '');
  assert.equal(state.youtubeHistoryLoaded, false);
  assert.equal(toasts.length, 0);
  assert.equal(getRenders(), renders);
  pending[1].resolve([{ id: 'newest' }]);
  await recent;
  assert.equal(state.youtubeHistory[0].id, 'newest');
  assert.equal(state.youtubeHistoryLoading, false);
});

test('failed latest refresh can be retried and replaces its error with fresh history', async () => {
  const { state, pending, context, toasts } = setup();
  const failed = context.loadYoutubeHistory();
  pending[0].reject(new Error('temporary outage'));
  await failed;
  assert.equal(state.youtubeHistoryLoaded, false);
  assert.equal(state.youtubeHistoryError, 'temporary outage');
  const retried = context.loadYoutubeHistory();
  assert.equal(state.youtubeHistoryLoading, true);
  assert.equal(state.youtubeHistoryError, '');
  pending[1].resolve([{ id: 'recovered' }]);
  await retried;
  assert.equal(state.youtubeHistory[0].id, 'recovered');
  assert.equal(state.youtubeHistoryLoaded, true);
  assert.equal(state.youtubeHistoryLoading, false);
  assert.equal(state.youtubeHistoryError, '');
  assert.deepEqual(toasts, ['temporary outage']);
});

test('background bookmark reads yield to foreground History and preserve writes acknowledged during the read', async () => {
  const { state, pending, context, toasts } = setup();
  const background = context.loadYoutubeHistory({ background: true });
  assert.equal(state.youtubeHistoryLoading, false);
  const foreground = context.loadYoutubeHistory();
  state.youtubeHistoryReadUpdates.set('current', { id: 'current', positionSeconds: 0, lastPlayedAt: 20 });
  pending[1].resolve([{ id: 'current', positionSeconds: 197, lastPlayedAt: 10 }]);
  await foreground;
  pending[0].resolve([{ id: 'stale' }]);
  await background;
  assert.equal(state.youtubeHistory.length, 1);
  assert.equal(state.youtubeHistory[0].id, 'current');
  assert.equal(state.youtubeHistory[0].positionSeconds, 0);
  assert.deepEqual(toasts, []);
});

test('a best-effort bookmark lookup failure leaves History and Search usable', async () => {
  const { state, pending, context, toasts } = setup();
  const foreground = context.loadYoutubeHistory();
  pending[0].resolve([{ id: 'cached' }]);
  await foreground;
  const background = context.loadYoutubeHistory({ background: true });
  pending[1].reject(new Error('offline'));
  await background;
  assert.equal(state.youtubeHistory[0].id, 'cached');
  assert.equal(state.youtubeHistoryError, '');
  assert.deepEqual(toasts, []);
});
