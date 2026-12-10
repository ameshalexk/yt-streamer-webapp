import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGeminiOwnerPlaybackRouter,
  matchGeminiVideoChooserDismissIntent,
  matchGeminiVideoChooserOrdinalIntent,
  matchGeminiVideoPlaybackControlIntent,
  parseGeminiOwnerVideoIntent,
  validateGeminiPlaybackToolRequest,
} from '../public/teslamon-gemini-playback.js';
import {createTeslaMonLocalPlayer} from '../public/teslamon-local-player.js';

test('explicit play and search preserve public video phrases in multiple languages', () => {
  for (const [phrase, query, searchOnly] of [
    ['Play Malayalam comedy videos', 'Malayalam comedy', false],
    ['Search for Hindi movie songs', 'Hindi movie songs', true],
    ['Could you find മലയാളം കോമഡി videos?', 'മലയാളം കോമഡി', true],
    ['Play नया हिंदी गाना', 'नया हिंदी गाना', false],
    ['Search for Studio Ghibli interview videos', 'Studio Ghibli interview', true],
  ]) {
    assert.deepEqual(parseGeminiOwnerVideoIntent(phrase), {
      intent: {tool: 'preview_search', args: {query}}, searchOnly,
    });
  }
  assert.deepEqual(parseGeminiOwnerVideoIntent('Play the newest M.K.B.H.D. upload'), {
    intent: {tool: 'preview_search', args: {query: 'MKBHD', sort: 'newest'}},
    searchOnly: false,
  });
  assert.deepEqual(parseGeminiOwnerVideoIntent('Hey, Mycroft! Play Marques Brownlee’s newest upload').intent.args,
    {query:'Marques Brownlee',sort:'newest'});
  for (const phrase of [
    'Hey Gemini, play the latest MKBHD video',
    'Hey Gemini play the latest M.K.B.H.D. video',
    "Hey Gemini's, play M.K.B.H.D. latest video",
  ]) {
    assert.deepEqual(parseGeminiOwnerVideoIntent(phrase), {
      intent: {tool: 'preview_search', args: {query: 'MKBHD', sort: 'newest'}},
      searchOnly: false,
    });
  }
});

test('playback grammar and structured tool validation refuse URLs, commands, private context, and remote targets', () => {
  for (const phrase of [
    'What should I play?', 'Do not play the MKBHD video', 'pause', 'enter fullscreen',
    'show me fullscreen', 'play this', 'turn on the kitchen lights', 'search Obsidian',
    'find my notes', 'search for the previous answer', 'show me the charging status',
    'play my Tesla camera footage', 'search for Home Assistant entity state',
    'play Hindi music then turn on the lights', 'play Malayalam music and open the garage',
    'play Music on another tab', 'play videos on the TV', 'play https://youtu.be/a',
    'Hey Gemini, what is MKBHD doing?', 'Hey Gemini, hey Mycroft, play videos',
    'Show me today’s weather', 'Search for nearby restaurants', 'Find a dentist near me',
    'play the video at example.com', 'play javascript:alert(1)', 'play Music; echo test',
    'play M.K.B.H.D.com video',
  ]) assert.equal(parseGeminiOwnerVideoIntent(phrase), null, phrase);

  const base = {callId: 'c1', turnId: 't1', sessionId: 's1', searchOnly: false};
  assert.deepEqual(
    validateGeminiPlaybackToolRequest({...base, query: 'MKBHD', sort: 'newest'}),
    {intent: {tool: 'preview_search', args: {query: 'MKBHD', sort: 'newest'}}, searchOnly: false},
  );
  assert.deepEqual(
    validateGeminiPlaybackToolRequest({...base, query: 'Malayalam comedy', searchOnly: true}),
    {intent: {tool: 'preview_search', args: {query: 'Malayalam comedy'}}, searchOnly: true},
  );
  assert.deepEqual(
    validateGeminiPlaybackToolRequest({...base, query: 'नया हिंदी गाना'}),
    {intent: {tool: 'preview_search', args: {query: 'नया हिंदी गाना'}}, searchOnly: false},
  );

  for (const bad of [
    {...base, query: 'https://youtu.be/abc'},
    {...base, query: 'example.com/video'},
    {...base, query: 'javascript:alert(1)'},
    {...base, query: 'MKBHD; rm -rf /'},
    {...base, query: 'my private notes'},
    {...base, query: 'Obsidian vault'},
    {...base, query: 'Home Assistant lights'},
    {...base, query: 'on the TV'},
    {...base, query: 'enter fullscreen'},
    {...base, query: 'this'},
    {...base, query: 'Other channel', sort: 'popular'},
    {...base, query: 'MKBHD', source: 'arbitrary_source'},
    {...base, callId: 'bad id with spaces', query: 'MKBHD'},
  ]) {
    assert.equal(validateGeminiPlaybackToolRequest(bad), null, JSON.stringify(bad));
  }
});

test('transcript-only owner turns NEVER trigger playback and still route fullscreen cleanly', async () => {
  const previews = [];
  const fullscreenTurns = [];
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: () => true,
    isPlaybackEnabled: () => true,
    routePreview: (...args) => {
      previews.push(args);
      return {status: 'candidate_ready', title: 'X'};
    },
    routeFullscreen: turn => fullscreenTurns.push(turn),
  });
  const playTurn = {role: 'user', finalized: true, sessionId: 's1', turnId: 't1', text: 'Play the latest MKBHD video'};
  const fsTurn = {role: 'user', finalized: true, sessionId: 's1', turnId: 't2', text: 'Enter fullscreen'};
  assert.equal(route(playTurn), false);
  assert.equal(previews.length, 0, 'transcript-only turn never invokes video preview');
  assert.deepEqual(fullscreenTurns, [playTurn]);
  assert.equal(route(playTurn), false, 'duplicate turnId is ignored');
  assert.equal(fullscreenTurns.length, 1);
  assert.equal(route(fsTurn), false);
  assert.deepEqual(fullscreenTurns, [playTurn, fsTurn]);
  assert.equal(previews.length, 0);
});

test('handlePlaybackToolRequest enforces grant, active session, single call/turn dedupe, and returns real bridge status', async () => {
  let enabled = false;
  let session = 's1';
  let hidden = false;
  const previews = [];
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: req => req.sessionId === session,
    isPlaybackEnabled: () => enabled,
    isHidden: () => hidden,
    routePreview: async (video, isCurrent) => {
      previews.push({video, isCurrent});
      return {status: 'candidate_ready', title: 'Newest MKBHD', creator: 'Marques Brownlee', creator_handle: '@mkbhd', countdownSeconds: 5, alternatesCount: 2};
    },
    routeFullscreen: () => {},
  });
  const req = (overrides = {}) => ({
    callId: 'c1', turnId: 't1', sessionId: 's1',
    query: 'MKBHD', sort: 'newest', searchOnly: false,
    ...overrides,
  });

  // Disabled playback fails closed
  assert.deepEqual(await route.handlePlaybackToolRequest(req()), {status: 'cancelled', code: 'cancelled'});
  assert.equal(previews.length, 0);

  // Enabled + current session succeeds once
  enabled = true;
  const ok = await route.handlePlaybackToolRequest(req());
  assert.equal(ok.status, 'candidate_ready');
  assert.equal(ok.title, 'Newest MKBHD');
  assert.equal(previews.length, 1);
  assert.equal(previews[0].isCurrent(), true);

  // Duplicate callId and duplicate turnId are rejected
  assert.deepEqual(await route.handlePlaybackToolRequest(req()), {status: 'failed', code: 'invalid_playback_request'});
  assert.deepEqual(await route.handlePlaybackToolRequest(req({callId: 'c2'})), {status: 'failed', code: 'invalid_playback_request'});
  assert.equal(previews.length, 1);

  // Hidden document rejects
  hidden = true;
  assert.deepEqual(await route.handlePlaybackToolRequest(req({callId: 'c3', turnId: 't2'})), {status: 'cancelled', code: 'cancelled'});
  hidden = false;

  // Stale session rejects and invalidates prior preview isCurrent()
  session = 's2';
  assert.equal(previews[0].isCurrent(), false);
  assert.deepEqual(await route.handlePlaybackToolRequest(req({callId: 'c4', turnId: 't3', sessionId: 's1'})), {status: 'cancelled', code: 'cancelled'});
  assert.equal(previews.length, 1);

  // New session resets dedupe cleanly
  const ok2 = await route.handlePlaybackToolRequest(req({callId: 'c1', turnId: 't1', sessionId: 's2'}));
  assert.equal(ok2.status, 'candidate_ready');
  assert.equal(previews.length, 2);
  enabled = false;
  assert.equal(previews[1].isCurrent(), false);
});

test('private-tools session playback tool requires trusted expiring confirmation before external lookup', async () => {
  const previews = [];
  const prompts = [];
  const fullscreenTurns = [];
  let currentSession = 's1';
  let playbackEnabled = true;
  let hidden = false;
  let currentTime = 10_000;
  let nextTimerId = 1;
  const scheduled = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      scheduled.set(id, {fn, at: currentTime + ms});
      return id;
    },
    clearTimeout(id) { scheduled.delete(id); },
  };
  const advance = ms => {
    currentTime += ms;
    for (const [id, entry] of [...scheduled]) {
      if (entry.at <= currentTime) {
        scheduled.delete(id);
        entry.fn();
      }
    }
  };
  const trustedClick = {type: 'click', isTrusted: true};
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: turn => turn.sessionId === currentSession,
    isPlaybackEnabled: () => playbackEnabled,
    isPrivateSession: () => true,
    isHidden: () => hidden,
    now: () => currentTime,
    timers,
    privateQueryTtlMs: 12_000,
    onPrivateQueryChange: prompt => prompts.push(prompt),
    routePreview: (...args) => previews.push(args),
    routeFullscreen: turn => fullscreenTurns.push(turn),
  });

  // Tool call in private session NEVER searches externally; returns confirmation_required.
  const res1 = await route.handlePlaybackToolRequest({
    callId: 'c1', sessionId: 's1', turnId: 't1', privateTools: true,
    accessExpiresAt: 50_000, query: 'Malayalam comedy', searchOnly: false,
  });
  assert.deepEqual(res1, {status: 'confirmation_required', query: 'Malayalam comedy'});
  assert.equal(previews.length, 0);
  const p1 = prompts.at(-1);
  assert.deepEqual(p1, {query: 'Malayalam comedy', searchOnly: false, expiresAt: 22_000});

  // Same-turn completion keeps the prompt alive (does not dismiss it!).
  route({role: 'user', finalized: true, sessionId: 's1', turnId: 't1', privateTools: true, text: 'Play Malayalam comedy'});
  assert.equal(route.getPendingPrivateQuery(), p1);

  // Untrusted clicks, non-clicks, and modified/copied prompt objects are rejected.
  assert.equal(route.confirmPrivateQuery(p1, {type: 'click', isTrusted: false}), false);
  assert.equal(route.confirmPrivateQuery(p1, {type: 'keydown', isTrusted: true}), false);
  assert.equal(route.confirmPrivateQuery({...p1}, trustedClick), false);
  assert.equal(previews.length, 0);

  // Trusted click on exact displayed prompt routes once and consumes the prompt.
  assert.equal(route.confirmPrivateQuery(p1, trustedClick), true);
  assert.equal(prompts.at(-1), null);
  assert.equal(previews.length, 1);
  assert.equal(previews[0][0].intent.args.query, 'Malayalam comedy');
  assert.deepEqual(previews[0][3], {privateConfirmed: true, confirmedQuery: 'Malayalam comedy'});
  assert.equal(previews[0][1](), true);
  assert.equal(route.confirmPrivateQuery(p1, trustedClick), false, 'single-use confirm cannot replay');

  // Expiry invalidates pending prompt.
  await route.handlePlaybackToolRequest({
    callId: 'c2', sessionId: 's1', turnId: 't2', privateTools: true,
    query: 'Hindi songs', searchOnly: true,
  });
  const p2 = prompts.at(-1);
  assert.equal(p2.query, 'Hindi songs');
  advance(12_000);
  assert.equal(prompts.at(-1), null);
  assert.equal(route.confirmPrivateQuery(p2, trustedClick), false);

  // Hidden tab invalidates confirm.
  await route.handlePlaybackToolRequest({
    callId: 'c3', sessionId: 's1', turnId: 't3', privateTools: true,
    query: 'jazz music', searchOnly: false,
  });
  const p3 = prompts.at(-1);
  hidden = true;
  assert.equal(route.confirmPrivateQuery(p3, trustedClick), false);
  assert.equal(prompts.at(-1), null);
  hidden = false;

  // Cross-session invalidates confirm.
  await route.handlePlaybackToolRequest({
    callId: 'c4', sessionId: 's1', turnId: 't4', privateTools: true,
    query: 'synthwave', searchOnly: false,
  });
  const p4 = prompts.at(-1);
  currentSession = 's2';
  assert.equal(route.confirmPrivateQuery(p4, trustedClick), false);
  assert.equal(prompts.at(-1), null);
  assert.equal(previews[0][1](), false, 'previous confirmed preview becomes invalid across sessions');

  // Subsequent turn (including local fullscreen) supersedes previous prompt.
  await route.handlePlaybackToolRequest({
    callId: 'c5', sessionId: 's2', turnId: 't5', privateTools: true,
    query: 'piano music', searchOnly: false,
  });
  const p5 = prompts.at(-1);
  assert.equal(p5.query, 'piano music');
  route({role: 'user', finalized: true, sessionId: 's2', turnId: 't6', privateTools: true, text: 'Enter fullscreen'});
  assert.equal(prompts.at(-1), null);
  assert.equal(route.confirmPrivateQuery(p5, trustedClick), false);
  assert.equal(fullscreenTurns.at(-1).text, 'Enter fullscreen');
  assert.equal(previews.length, 1);

  // Cancel requires trusted click when event is passed.
  await route.handlePlaybackToolRequest({
    callId: 'c7', sessionId: 's2', turnId: 't7', privateTools: true,
    query: 'lo-fi beats', searchOnly: false,
  });
  const p7 = prompts.at(-1);
  assert.equal(route.cancelPrivateQuery(p7, {type: 'click', isTrusted: false}), false);
  assert.equal(route.getPendingPrivateQuery(), p7);
  assert.equal(route.cancelPrivateQuery(p7, trustedClick), true);
  assert.equal(prompts.at(-1), null);
  assert.equal(previews.length, 1);
});

test('Gemini preview uses the existing yt-dlp source ordering and generic relevance filters', async () => {
  const calls = [];
  const newer = {media_id: 'AAAAAAAAAAA', title: 'Newest studio tour', creator: 'Marques Brownlee', creator_handle: '@mkbhd'};
  const older = {media_id: 'BBBBBBBBBBB', title: 'Earlier upload', creator: 'MKBHD'};
  const hindi = {media_id: 'CCCCCCCCCCC', title: 'नया हिंदी गाना Official', creator: 'Studio'};
  const adapter = {
    async execute(action, args) {
      calls.push([action, args]);
      if (action === 'get_player_state') return {status: 'completed', state: {playback_phase: 'idle'}};
      if (action === 'search_media') return {
        status: 'completed', result: {newestFirst: Boolean(args.sort), results: args.sort ? [hindi, newer, older] : [older, hindi]},
      };
      assert.fail('search must never commit a video');
    },
  };
  const player = createTeslaMonLocalPlayer({getPlayer: () => adapter});
  const latest = validateGeminiPlaybackToolRequest({
    callId: 'c1', turnId: 't1', sessionId: 's1', query: 'MKBHD', sort: 'newest', searchOnly: false,
  });
  const ordered = await player.resolvePreview(latest.intent);
  assert.deepEqual(ordered.candidates.map(item => item.media_id), [newer.media_id, older.media_id]);
  const search = validateGeminiPlaybackToolRequest({
    callId: 'c2', turnId: 't2', sessionId: 's1', query: 'नया हिंदी गाना', searchOnly: true,
  });
  const matched = await player.resolvePreview(search.intent);
  assert.equal(search.searchOnly, true);
  assert.equal(matched.preview.media_id, hindi.media_id);
  assert.deepEqual(calls.filter(([action]) => action === 'search_media'), [
    ['search_media', {query: 'MKBHD', limit: 8, sort: 'newest'}],
    ['search_media', {query: 'नया हिंदी गाना', limit: 8}],
  ]);
});

test('synthetic “Play MKBHD’s latest video” tool call plays and expands the same tab player', async () => {
  const actions = [];
  const selected = 'MKBhd000001';
  let mediaId = '', phase = 'idle', fullscreen = 'none';
  const fixture = {
    get_player_state: () => ({media_id: mediaId, playback_phase: phase, fullscreen_kind: fullscreen}),
    execute: async (action, args, options = {}) => {
      actions.push({action, args, options});
      if (action === 'search_media') return {status: 'completed', result: {newestFirst:true, results: [
        {media_id: 'Other000001', title: 'A different creator upload', creator: 'Other Channel'},
        {media_id: selected, title: 'Latest synthetic upload', creator: 'Marques Brownlee', creator_handle: '@mkbhd', adapterPin: 'fixture-pin'},
      ]}};
      if (action === 'play_media') {
        mediaId = args.media_id; phase = 'playing';
        return {status: 'accepted'};
      }
      if (action === 'request_fullscreen') {
        fullscreen = 'in_page';
        return {status: 'completed'};
      }
      if (action === 'get_player_state') return {status: 'completed', state: {media_id: mediaId,
        playback_phase: phase, fullscreen_kind: fullscreen}};
      return {status: 'failed'};
    },
  };
  const player = createTeslaMonLocalPlayer({getPlayer: () => fixture, sleep: async () => {}});
  let playback;
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: turn => turn.sessionId === 'fixture-session',
    isPlaybackEnabled: () => true,
    onPrivateQueryChange: () => {},
    routeFullscreen: () => {},
    routePreview: (video, isCurrent) => {
      assert.deepEqual(video, {
        intent: {tool: 'preview_search', args: {query: 'MKBHD', sort: 'newest'}},
        searchOnly: false,
      });
      playback = (async () => {
        const preview = await player.resolvePreview(video.intent, {isCurrent});
        assert.equal(preview.status, 'resolved');
        assert.equal(preview.autoPlay, true);
        assert.equal(preview.preview.media_id, selected);
        return player.commitPreview(preview.preview, {isCurrent});
      })();
    },
  });
  const result = await route.handlePlaybackToolRequest({
    callId: 'c1', sessionId: 'fixture-session', turnId: 't1', privateTools: true,
    query: 'MKBHD', sort: 'newest', searchOnly: false,
  });
  assert.deepEqual(result, {status: 'confirmation_required', query: 'MKBHD'});
  const prompt = route.getPendingPrivateQuery();
  assert.equal(prompt.query, 'MKBHD');
  assert.deepEqual(actions, []);
  assert.equal(route.confirmPrivateQuery(prompt, {type: 'click', isTrusted: false}), false);
  assert.deepEqual(actions, []);
  assert.equal(route.confirmPrivateQuery(prompt, {type: 'click', isTrusted: true}), true);
  assert.deepEqual(await playback, {status: 'accepted', code: 'preview_committed', mediaId: selected});
  assert.equal(actions[1].args.sort, 'newest');
  assert.equal(actions.find(call => call.action === 'play_media').args.media_id, selected);
  assert.equal(actions.find(call => call.action === 'play_media').options.intentOwner, 'preview');

  const expanded = await player.run({tool: 'request_fullscreen', args: {}});
  assert.equal(expanded.status, 'observed');
  assert.equal(expanded.fullscreenMode, 'in_page');
  assert.equal(actions.filter(call => call.action === 'request_fullscreen').length, 1);
  assert.deepEqual(actions.map(call => call.action), [
    'get_player_state', 'search_media', 'get_player_state', 'play_media',
    'request_fullscreen', 'get_player_state',
  ]);
});

test('matchGeminiVideoChooserDismissIntent accepts only narrow chooser dismiss phrases and routeChooserVoice runs before routeFullscreen', () => {
  for (const phrase of [
    'back to chat', 'Back to chat.', 'close results', 'Close results!',
    'Hey Gemini, back to chat', 'please close results', 'back to chat please',
  ]) {
    assert.equal(matchGeminiVideoChooserDismissIntent(phrase), true, phrase);
  }
  for (const phrase of [
    '', 'back', 'go back', 'close', 'close tab', 'close browser', 'back to youtube',
    'back to chat?', 'do not close results', 'close results and enter fullscreen',
    'back to chat https://example.com', 'close results; echo test',
  ]) {
    assert.equal(matchGeminiVideoChooserDismissIntent(phrase), false, phrase);
  }

  const order = [];
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: () => true,
    isPlaybackEnabled: () => true,
    routePreview: () => ({status: 'cancelled'}),
    routeChooserVoice: turn => {
      order.push(['chooser', turn.turnId]);
      return matchGeminiVideoChooserDismissIntent(turn.text);
    },
    routeFullscreen: turn => order.push(['fullscreen', turn.turnId]),
  });
  assert.equal(route({role: 'user', finalized: true, sessionId: 's1', turnId: 't1', text: 'back to chat'}), true);
  assert.deepEqual(order, [['chooser', 't1']]);
  assert.equal(route({role: 'user', finalized: true, sessionId: 's1', turnId: 't1', text: 'back to chat'}), false, 'duplicate turnId is ignored');
  assert.equal(route({role: 'user', finalized: true, sessionId: 's1', turnId: 't2', text: 'enter fullscreen'}), false);
  assert.deepEqual(order, [['chooser', 't1'], ['chooser', 't2'], ['fullscreen', 't2']]);
});

test('matchGeminiVideoPlaybackControlIntent matches narrow pause/resume/rewind/skip-forward with bounded seconds only', () => {
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('pause'), {action: 'pause', args: {}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('Hey Gemini, pause the video.'), {action: 'pause', args: {}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('resume'), {action: 'resume', args: {}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('unpause please'), {action: 'resume', args: {}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('rewind'), {action: 'seek_relative', args: {delta_seconds: -10}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('rewind 30 seconds'), {action: 'seek_relative', args: {delta_seconds: -30}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('go back 2 minutes'), {action: 'seek_relative', args: {delta_seconds: -120}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('skip forward'), {action: 'seek_relative', args: {delta_seconds: 10}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('fast forward 45 sec'), {action: 'seek_relative', args: {delta_seconds: 45}});
  assert.deepEqual(matchGeminiVideoPlaybackControlIntent('skip ahead 5 minutes'), {action: 'seek_relative', args: {delta_seconds: 300}});

  for (const rejected of [
    '', 'play', 'play the video', 'play MKBHD', 'start video', 'next video',
    'rewind 0 seconds', 'rewind 301 seconds', 'skip forward 6 minutes', 'rewind 9999 seconds',
    'do not pause', 'pause?', 'pause and enter fullscreen', 'rewind 10 seconds on the TV',
    'close tab', 'open browser', 'turn off the lights', 'pause https://example.com',
  ]) {
    assert.equal(matchGeminiVideoPlaybackControlIntent(rejected), null, rejected);
  }
});

test('matchGeminiVideoChooserOrdinalIntent matches exact first/second/third ordinals only', () => {
  assert.equal(matchGeminiVideoChooserOrdinalIntent('play the first one'), 0);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('play the second one'), 1);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('play the third one'), 2);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('Hey Gemini, play the second one.'), 1);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('pick the 1st video'), 0);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('choose the 2nd option'), 1);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('select the 3rd result'), 2);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('the third one please'), 2);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('play option 2'), 1);
  assert.equal(matchGeminiVideoChooserOrdinalIntent('play number 3'), 2);

  for (const rejected of [
    '', 'first', 'second', 'third', 'play the fourth one', 'play option 4', 'play number 0',
    'play MKBHD', 'play the latest video', 'play the second one?', 'do not play the second one',
    'play the second one and enter fullscreen', 'play the second one on the TV',
    'play the second one from my private notes', 'play the second one https://youtu.be/abc',
  ]) {
    assert.equal(matchGeminiVideoChooserOrdinalIntent(rejected), null, rejected);
  }
});
