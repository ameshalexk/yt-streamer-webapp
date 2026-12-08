import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGeminiOwnerPlaybackRouter,
  parseGeminiOwnerVideoIntent,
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
    intent: {tool: 'preview_search', args: {query: 'MKBHD latest videos', source: 'latest_mkbhd'}},
    searchOnly: false,
  });
  for (const phrase of [
    'Hey Gemini, play the latest MKBHD video',
    'Hey, Mycroft! Play Marques Brownlee’s newest upload',
    'Hey Gemini play the latest M.K.B.H.D. video',
    "Hey Gemini's, play M.K.B.H.D. latest video",
  ]) {
    assert.deepEqual(parseGeminiOwnerVideoIntent(phrase), {
      intent: {tool: 'preview_search', args: {query: 'MKBHD latest videos', source: 'latest_mkbhd'}},
      searchOnly: false,
    });
  }
  assert.deepEqual(parseGeminiOwnerVideoIntent('Hey, Gemini!'), {wakeOnly: true});
  assert.deepEqual(parseGeminiOwnerVideoIntent('Hey Mycroft.'), {wakeOnly: true});
  assert.deepEqual(parseGeminiOwnerVideoIntent("Hey Mycroft's!"), {wakeOnly: true});
});

test('playback grammar refuses unrelated, compound, remote, private, and URL requests', () => {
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
});

test('recognized media commands and bare wake prompts return true once, with grant and current session', () => {
  let enabled = false;
  let session = 's1';
  const previews = [];
  const prompts = [];
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: turn => turn.sessionId === session,
    isPlaybackEnabled: () => enabled,
    routePreview: (...args) => previews.push(args),
    routeFullscreen: () => {},
    onCommandPrompt: turn => prompts.push(turn.turnId),
  });
  const makeTurn = (turnId, text) => ({role: 'user', finalized: true, sessionId: 's1', turnId, text});
  assert.equal(route(makeTurn('disabled', 'Hey Gemini')), false);
  enabled = true;
  assert.equal(route(makeTurn('wake', 'Hey Gemini')), true);
  assert.equal(route(makeTurn('wake', 'Hey Gemini')), false);
  assert.deepEqual(prompts, ['wake']);
  assert.equal(previews.length, 0, 'bare wake does not become a search');
  assert.equal(route(makeTurn('play', 'Hey Mycroft, Play the newest M.K.B.H.D. upload')), true);
  assert.equal(previews.length, 1);
  session = 's2';
  assert.equal(route(makeTurn('stale', 'Play MKBHD')), false);
  assert.equal(previews.length, 1);
});

test('playback-only routing leaves normal turns untouched and defers fullscreen handling to turn completion', () => {
  const previews = [];
  const fullscreenTurns = [];
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: () => true,
    isPlaybackEnabled: () => true,
    routePreview: (...args) => previews.push(args),
    routeFullscreen: turn => fullscreenTurns.push(turn),
  });
  const turn = {role:'user', finalized:true, sessionId:'s1', turnId:'early-1',
    playbackEligible:true, text:'Play Malayalam comedy'};
  assert.equal(route({...turn, turnId:'normal-1', text:'Show me today’s weather'}, {playbackOnly:true}), false);
  assert.equal(route({...turn, turnId:'ungranted', playbackEligible:false}, {playbackOnly:true}), false);
  assert.equal(route(turn, {playbackOnly:true}), true);
  assert.equal(previews.length, 1);
  assert.deepEqual(fullscreenTurns, [turn], 'recognized finalized input routes through existing owner-turn handling');
  assert.equal(route(turn), false, 'matching turn completion does not route playback twice');
  assert.deepEqual(fullscreenTurns, [turn], 'a deduplicated completion does not rerun owner-turn handling');
  assert.equal(route({...turn, turnId:'ungranted', playbackEligible:true}), true,
    'an early turn without a grant does not consume the matching completion fallback');
  assert.equal(previews.length, 2);
});

test('only a current finalized owner turn reaches the same-tab handlers and consumes its ID', () => {
  let currentSession = 's1';
  let playbackEnabled = false;
  const previews = [];
  const fullscreenTurns = [];
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: turn => turn.sessionId === currentSession,
    isPlaybackEnabled: () => playbackEnabled,
    routePreview: (...args) => previews.push(args),
    routeFullscreen: turn => fullscreenTurns.push(turn),
  });
  const turn = {role: 'user', finalized: true, sessionId: 's1', turnId: 't1', text: 'Play Malayalam comedy'};
  route(turn);
  assert.equal(previews.length, 0, 'a legacy server preserves fullscreen without enabling playback');
  assert.deepEqual(fullscreenTurns, [turn]);
  playbackEnabled = true;
  route(turn);
  route({...turn, turnId: 't2', role: 'assistant'});
  route({...turn, turnId: 't2', role: undefined});
  route({...turn, turnId: 't2', finalized: false});
  route({...turn, turnId: 't2', sessionId: 'stale'});
  assert.equal(previews.length, 0);
  route({...turn, turnId: 't2'});
  assert.equal(previews.length, 1);
  assert.equal(previews[0][1](), true);
  currentSession = 's2';
  assert.equal(previews[0][1](), false);
  route({...turn, sessionId: 's2'});
  assert.equal(previews.length, 2);
  playbackEnabled = false;
  assert.equal(previews[1][1](), false);
});

test('the video router blocks private turn metadata and rechecks the current session before preview work', () => {
  const previews = [];
  let privateSession = false;
  const route = createGeminiOwnerPlaybackRouter({
    isCurrentSession: () => true,
    isPlaybackEnabled: () => true,
    isPrivateSession: () => privateSession,
    routePreview: (...args) => previews.push(args),
    routeFullscreen: () => {},
  });
  const turn = {role: 'user', finalized: true, sessionId: 's1', text: 'Play Cedar Ridge repair notes'};
  route({...turn, turnId: 't1', privateTools: true});
  route({...turn, turnId: 't2', privateTools: true});
  assert.deepEqual(previews, []);
  route({...turn, turnId: 't3'});
  assert.equal(previews.length, 1);
  privateSession = true;
  assert.equal(previews[0][1](), false);
  route({...turn, turnId: 't4'});
  assert.equal(previews.length, 1);
});

test('private video query requires freshly finalized owner text and trusted expiring click confirming exact query', () => {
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

  // Never automatically routes a private turn, only emits exact displayed query prompt.
  route({role: 'user', finalized: true, sessionId: 's1', turnId: 't1', privateTools: true,
    accessExpiresAt: 50_000, text: 'Play Malayalam comedy videos'});
  assert.equal(previews.length, 0);
  assert.equal(fullscreenTurns.length, 1);
  const p1 = prompts.at(-1);
  assert.deepEqual(p1, {query: 'Malayalam comedy', searchOnly: false, expiresAt: 22_000});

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
  route({role: 'user', finalized: true, sessionId: 's1', turnId: 't2', privateTools: true, text: 'Search for Hindi songs'});
  const p2 = prompts.at(-1);
  assert.equal(p2.query, 'Hindi songs');
  advance(12_000);
  assert.equal(prompts.at(-1), null);
  assert.equal(route.confirmPrivateQuery(p2, trustedClick), false);

  // Hidden tab invalidates confirm.
  route({role: 'user', finalized: true, sessionId: 's1', turnId: 't3', privateTools: true, text: 'Play jazz music'});
  const p3 = prompts.at(-1);
  hidden = true;
  assert.equal(route.confirmPrivateQuery(p3, trustedClick), false);
  assert.equal(prompts.at(-1), null);
  hidden = false;

  // Cross-session invalidates confirm.
  route({role: 'user', finalized: true, sessionId: 's1', turnId: 't4', privateTools: true, text: 'Play synthwave'});
  const p4 = prompts.at(-1);
  currentSession = 's2';
  assert.equal(route.confirmPrivateQuery(p4, trustedClick), false);
  assert.equal(prompts.at(-1), null);
  assert.equal(previews[0][1](), false, 'previous confirmed preview becomes invalid across sessions');

  // New turn (including local fullscreen) supersedes previous prompt.
  route({role: 'user', finalized: true, sessionId: 's2', turnId: 't5', privateTools: true, text: 'Play piano music'});
  const p5 = prompts.at(-1);
  assert.equal(p5.query, 'piano music');
  route({role: 'user', finalized: true, sessionId: 's2', turnId: 't6', privateTools: true, text: 'Enter fullscreen'});
  assert.equal(prompts.at(-1), null);
  assert.equal(route.confirmPrivateQuery(p5, trustedClick), false);
  assert.equal(fullscreenTurns.at(-1).text, 'Enter fullscreen');
  assert.equal(previews.length, 1);

  // Cancel requires trusted click when event is passed.
  route({role: 'user', finalized: true, sessionId: 's2', turnId: 't7', privateTools: true, text: 'Play lo-fi beats'});
  const p7 = prompts.at(-1);
  assert.equal(route.cancelPrivateQuery(p7, {type: 'click', isTrusted: false}), false);
  assert.equal(route.getPendingPrivateQuery(), p7);
  assert.equal(route.cancelPrivateQuery(p7, trustedClick), true);
  assert.equal(prompts.at(-1), null);
  assert.equal(previews.length, 1);
});

test('Gemini preview uses the existing yt-dlp source ordering and generic relevance filters', async () => {
  const calls = [];
  const newer = {media_id: 'AAAAAAAAAAA', title: 'Newest studio tour', creator: 'Marques Brownlee'};
  const older = {media_id: 'BBBBBBBBBBB', title: 'Earlier upload', creator: 'MKBHD'};
  const hindi = {media_id: 'CCCCCCCCCCC', title: 'नया हिंदी गाना Official', creator: 'Studio'};
  const adapter = {
    async execute(action, args) {
      calls.push([action, args]);
      if (action === 'get_player_state') return {status: 'completed', state: {playback_phase: 'idle'}};
      if (action === 'search_media') return {
        status: 'completed', result: {results: args.source ? [hindi, newer, older] : [older, hindi]},
      };
      assert.fail('search must never commit a video');
    },
  };
  const player = createTeslaMonLocalPlayer({getPlayer: () => adapter});
  const latest = parseGeminiOwnerVideoIntent('Play the latest MKBHD video');
  const ordered = await player.resolvePreview(latest.intent);
  assert.deepEqual(ordered.candidates.map(item => item.media_id), [newer.media_id, older.media_id]);
  const search = parseGeminiOwnerVideoIntent('Search for नया हिंदी गाना videos');
  const matched = await player.resolvePreview(search.intent);
  assert.equal(search.searchOnly, true);
  assert.equal(matched.preview.media_id, hindi.media_id);
  assert.deepEqual(calls.filter(([action]) => action === 'search_media'), [
    ['search_media', {query: 'MKBHD latest videos', limit: 8, source: 'latest_mkbhd'}],
    ['search_media', {query: 'नया हिंदी गाना', limit: 8}],
  ]);
});

test('synthetic “Play MKBHD’s latest video” intent plays and expands the same tab player',async()=>{
  const actions=[];
  const selected='MKBhd000001';
  let mediaId='',phase='idle',fullscreen='none';
  const fixture={
    get_player_state:()=>({media_id:mediaId,playback_phase:phase,fullscreen_kind:fullscreen}),
    execute:async(action,args,options={})=>{
      actions.push({action,args,options});
      if(action==='search_media')return {status:'completed',result:{results:[
        {media_id:'Other000001',title:'A different creator upload',creator:'Other Channel'},
        {media_id:selected,title:'Latest synthetic upload',creator:'Marques Brownlee',adapterPin:'fixture-pin'}
      ]}};
      if(action==='play_media'){
        mediaId=args.media_id;phase='playing';
        return {status:'accepted'};
      }
      if(action==='request_fullscreen'){
        fullscreen='in_page';
        return {status:'completed'};
      }
      if(action==='get_player_state')return {status:'completed',state:{media_id:mediaId,
        playback_phase:phase,fullscreen_kind:fullscreen}};
      return {status:'failed'};
    }
  };
  const player=createTeslaMonLocalPlayer({getPlayer:()=>fixture,sleep:async()=>{}});
  let playback;
  const route=createGeminiOwnerPlaybackRouter({
    isCurrentSession:turn=>turn.sessionId==='fixture-session',
    isPlaybackEnabled:()=>true,
    onPrivateQueryChange:()=>{},
    routeFullscreen:()=>{},
    routePreview:(video,isCurrent)=>{
      assert.deepEqual(video,{
        intent:{tool:'preview_search',args:{query:'MKBHD latest videos',source:'latest_mkbhd'}},
        searchOnly:false,
      });
      playback=(async()=>{
        const preview=await player.resolvePreview(video.intent,{isCurrent});
        assert.equal(preview.status,'resolved');
        assert.equal(preview.autoPlay,true);
        assert.equal(preview.preview.media_id,selected);
        return player.commitPreview(preview.preview,{isCurrent});
      })();
    }
  });
  route({role:'user',finalized:true,sessionId:'fixture-session',turnId:'t1',privateTools:true,
    text:'Play MKBHD’s latest video'});
  const prompt=route.getPendingPrivateQuery();
  assert.equal(prompt.query,'MKBHD latest videos');
  assert.deepEqual(actions,[]);
  assert.equal(route.confirmPrivateQuery(prompt,{type:'click',isTrusted:false}),false);
  assert.deepEqual(actions,[]);
  assert.equal(route.confirmPrivateQuery(prompt,{type:'click',isTrusted:true}),true);
  assert.deepEqual(await playback,{status:'accepted',code:'preview_committed',mediaId:selected});
  assert.equal(actions[1].args.source,'latest_mkbhd');
  assert.equal(actions.find(call=>call.action==='play_media').args.media_id,selected);
  assert.equal(actions.find(call=>call.action==='play_media').options.intentOwner,'preview');

  const expanded=await player.run({tool:'request_fullscreen',args:{}});
  assert.equal(expanded.status,'observed');
  assert.equal(expanded.fullscreenMode,'in_page');
  assert.equal(actions.filter(call=>call.action==='request_fullscreen').length,1);
  assert.deepEqual(actions.map(call=>call.action),[
    'get_player_state','search_media','get_player_state','play_media',
    'request_fullscreen','get_player_state'
  ]);
});
