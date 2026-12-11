import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import * as intent from '../public/teslamon-intent.js';
import * as player from '../public/teslamon-local-player.js';
import * as capture from '../public/teslamon-capture.js';
import * as awake from '../public/teslamon-wake-phrases.js';
import * as book from '../public/teslamon-audiobook-command.js';
import * as geminiCommandStt from '../public/teslamon-gemini-command-stt.js';
import {
  GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4,
  isAllowedGeminiFullscreenLocation, normalizeGeminiLiveCapabilities,
} from '../public/teslamon-gemini-live.js';
import {createGeminiOwnerPlaybackRouter,matchGeminiVideoChooserDismissIntent,matchGeminiVideoChooserOrdinalIntent,matchGeminiVideoPlaybackControlIntent} from '../public/teslamon-gemini-playback.js';
import {matchExplicitFullscreenIntent} from '../public/teslamon-gemini-fullscreen.js';
import {createTeslaMonCommandPreview} from '../public/teslamon-command-preview.js';
import {createTeslaMonCommandPreviewView} from '../public/teslamon-aura.js';

function fakeClock() {
  let now = 0, nextId = 0;
  const tasks = new Map();
  const setTimeout = (fn, delay) => {
    const id = ++nextId;
    tasks.set(id, {fn, at: now + delay});
    return id;
  };
  const clearTimeout = id => tasks.delete(id);
  return {
    now: () => now, setTimeout, clearTimeout,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...tasks].filter(([, task]) => task.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next) break;
        const [id, task] = next;
        tasks.delete(id);
        now = task.at;
        task.fn();
      }
      now = end;
    },
  };
}

const newest = {title: 'The newest fixture upload', creator: 'MKBHD', media_id: 'newest12345'};

function fixture() {
  const clock = fakeClock();
  let visible = true, view = null;
  const ends = [], plays = [];
  const command = createTeslaMonCommandPreview({
    render: (_, fields) => { view = fields; },
    onEnd: (attempt, options) => ends.push({attempt, ...options}),
    isVisible: () => visible,
    timers: clock, now: clock.now,
  });
  return {command, clock, ends, plays,
    hide() { visible = false; command.cancel(); },
    show() { visible = true; },
    offer: attempt => command.offer(attempt, newest, () => plays.push(newest.media_id), () => command.cancel()),
    get view() { return view; },
  };
}

test('the displayed video auto-plays once at five seconds from presentation', () => {
  const f = fixture();
  const attempt = f.command.begin({});
  f.command.update(attempt, {transcript: 'Can you play MKBHD latest videos?', message: 'Looking for a video…'});
  f.clock.advance(2400);
  assert.deepEqual(f.plays, []);
  f.offer(attempt);
  assert.equal(f.view.seconds, 5);
  assert.equal(f.view.candidate, newest);
  assert.equal(f.view.transcript, 'Can you play MKBHD latest videos?');
  const clickAtExpiry = f.view.onPlay;
  f.clock.advance(4999);
  assert.equal(f.view.seconds, 1);
  assert.deepEqual(f.plays, []);
  f.clock.advance(1);
  clickAtExpiry();
  f.clock.advance(5000);
  assert.deepEqual(f.plays, [newest.media_id]);
  assert.equal(f.view.message, 'Waiting for playback…');
});

test('Play now and repeat clicks consume the same selection before asynchronous playback', () => {
  const f = fixture();
  f.offer(f.command.begin({}));
  const click = f.view.onPlay;
  f.clock.advance(901);
  click();
  click();
  f.clock.advance(5000);
  assert.deepEqual(f.plays, [newest.media_id]);
});

test('cancellation at 4,999 ms invalidates the timer, callbacks and presentation', () => {
  const f = fixture();
  const previous = f.command.begin({});
  f.offer(previous);
  const staleClick = f.view.onPlay;
  f.clock.advance(4999);
  f.view.onRetry();
  const next = f.command.begin({});
  f.command.update(next, {message: 'Listening…'});
  f.clock.advance(30_000);
  staleClick();
  assert.deepEqual(f.plays, []);
  assert.equal(f.view.message, 'Listening…');
  assert.equal(previous.signal.aborted, true);
  assert.equal(next.signal.aborted, false);
});

test('a superseding attempt and page hide prevent stale lookup, transcripts and playback', () => {
  const f = fixture();
  const a = f.command.begin({});
  let staleLookup = 0;
  f.command.startLookup(a, () => staleLookup++);
  const b = f.command.begin({});
  assert.equal(f.ends[0].resumeWake, false);
  assert.equal(f.command.update(a, {transcript: 'stale audio'}), false);
  f.command.update(b, {transcript: 'new audio'});
  f.offer(a);
  f.offer(b);
  f.hide();
  f.clock.advance(20_000);
  f.show();
  assert.equal(f.command.active, null);
  assert.equal(f.view, null);
  assert.equal(staleLookup, 0);
  assert.deepEqual(f.plays, []);
});

test('lookup timeout preserves the transcript and offers Retry while aborting the old work', () => {
  const f = fixture();
  const attempt = f.command.begin({});
  f.command.update(attempt, {transcript: 'Play an example'});
  const onRetry = () => f.command.begin({});
  f.command.startLookup(attempt, () => f.command.update(attempt, {message: 'Search timed out', onRetry}));
  f.clock.advance(11_999);
  assert.equal(attempt.signal.aborted, false);
  f.clock.advance(1);
  assert.equal(attempt.signal.aborted, true);
  assert.equal(f.view.transcript, 'Play an example');
  assert.equal(f.view.message, 'Search timed out');
  f.offer(attempt);
  assert.deepEqual(f.plays, []);
  f.view.onRetry();
  assert.notEqual(f.command.active, attempt);
});

// Strip top-level static ESM import declarations (single-line and multiline)
// while preserving line numbers and never matching dynamic import(...) or code.
const STATIC_ESM_IMPORT_RE =
  /^[ \t]*import(?:[ \t]*['"][^'"\r\n]+['"]|(?:[ \t]*\{[^};]*\}\s*from|[ \t]*\*[ \t]*as[ \t]+[A-Za-z_$][\w$]*\s+from|[ \t]+[A-Za-z_$][\w$]*(?:[ \t]*,[ \t]*(?:\*[ \t]*as[ \t]+[A-Za-z_$][\w$]*\s+from|\{[^};]*\}\s*from)|\s+from))\s*['"][^'"\r\n]+['"])(?:[ \t]+(?:with|assert)[ \t]*\{[^};]*\})?[ \t]*;?(?:[ \t]*\/\/[^\r\n]*)?$/gm;
const stripStaticEsmImports = source =>
  source.replace(STATIC_ESM_IMPORT_RE, match => match.replace(/[^\r\n]/g, ''));

const petSource = stripStaticEsmImports(
  await readFile(new URL('../public/teslamon-pet.js', import.meta.url), 'utf8'),
);
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred(){
  let resolve, reject;
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
const reportedPhrase = 'Can you play MKBHD latest videos?';

class Element extends EventTarget {
  dataset = {};
  style = {};
  value = '';
  label = {};
  classList = {contains: () => false};
  querySelectorAll() { return []; }
  replaceChildren() {}
  closest() { return this.label; }
  append(child) { child.parentElement = this; }
  contains() { return false; }
  setAttribute() {}
  focus() {}
  getBoundingClientRect() { return {left: 0, top: 0, right: 80, bottom: 80, width: 280}; }
}

async function petFixture({requireBookLookup = false, panel = false, enablePlanner = false, blockAutoplay = false, geminiPlayback = false} = {}) {
  const clock = fakeClock();
  const elements = new Map();
  const $ = selector => {
    if (!elements.has(selector)) {
      const element = new Element();
      elements.set(selector, element);
    }
    return elements.get(selector);
  };
  const body = new Element();
  const document = Object.assign(new EventTarget(), {body, hidden: false,
    createElement: () => Object.assign(new Element(), {querySelector: $}), querySelector: () => null});
  const events = new EventTarget();
  const requests = [], matches = [], lookups = [], plays = [], playCalls = [], tracks = [], transcripts = [], plans = [], books = [], controls = [];
  const adapterCalls = [], previewRoutes = [], fullscreenTurns = [];
  const ui = {aura: null, panel: null};
  const expansions = [];
  let phase = 'standby', entry = 0, active = false, revision = 0, recorderStarts = 0, monitor;
  const initialPlayer = {playback_phase: 'idle', fullscreen_kind: 'none'};
  let playerState = initialPlayer;
  const setRevision = owner => events.dispatchEvent(
    Object.assign(new Event('yt-streamer:playback-intent'),{detail:{revision:++revision,owner}}));
  const getUserMedia = () => {
    const grant = deferred();
    requests.push(grant);
    return grant.promise;
  };
  function grant(index = requests.length - 1) {
    const track = {stops: 0, stop() { this.stops++; }};
    tracks.push(track);
    requests[index].resolve({getTracks: () => [track]});
    return track;
  }
  class Recorder extends EventTarget {
    static isTypeSupported() { return true; }
    constructor() { super(); this.state = 'inactive'; }
    start() { this.state = 'recording'; recorderStarts++; }
    stop() {
      this.state = 'inactive';
      const data = new Event('dataavailable');
      data.data = new Blob(['fixture'], {type: 'audio/webm'});
      this.dispatchEvent(data);
      this.dispatchEvent(new Event('stop'));
    }
  }
  let auraCallbacks, panelCapture, geminiCallbacks;
  const geminiSession = {
    sessionId: 'mock-session', accessExpiresAt: Date.now() + 120_000,
    parkedAcknowledged: true, connected: true, state: 'ready', mode: 'ptt',
    activePlayback: geminiPlayback,
    activeFullscreen: geminiPlayback,
    setCapabilities() {},
    stop() {
      this.connected = false;
      geminiCallbacks.onState(this);
    },
    setParkedAcknowledged(value) {
      this.parkedAcknowledged = value;
      if(!value)this.stop();
    },
  };
  const context = vm.createContext({
    ...intent, ...awake, ...book,
    GEMINI_LIVE_MODEL_3_8, GEMINI_LIVE_MODEL_4, normalizeGeminiLiveCapabilities,
    matchExplicitFullscreenIntent, isAllowedGeminiFullscreenLocation, matchGeminiVideoChooserDismissIntent, matchGeminiVideoChooserOrdinalIntent, matchGeminiVideoPlaybackControlIntent,
    createGeminiOwnerPlaybackRouter: options => createGeminiOwnerPlaybackRouter({
      ...options,
      routePreview(...args) {
        previewRoutes.push(args[0]);
        return options.routePreview(...args);
      },
    }),
    createTeslaMonGeminiFullscreenRouter: () => ({
      handleOwnerTurnComplete: turn => fullscreenTurns.push(turn),
      setOptIn(){}, dismissFallback(){}, revoke(){},
    }),
    createTeslaMonGeminiLiveClient: geminiPlayback ? callbacks => {
      geminiCallbacks = callbacks;
      return geminiSession;
    } : undefined,
    GEMINI_COMMAND_STT_LABEL: geminiCommandStt.GEMINI_COMMAND_STT_LABEL,
    GEMINI_COMMAND_STT_MODEL_ID: geminiCommandStt.GEMINI_COMMAND_STT_MODEL_ID,
    createTeslaMonGeminiCommandSttCapture: geminiCommandStt.createTeslaMonGeminiCommandSttCapture,
    formatGeminiCommandSttError: geminiCommandStt.formatGeminiCommandSttError,
    parseTeslaMonDeviceUrl: () => null, parseTeslaMonVideoUrl: () => null,
    location: {hostname: geminiPlayback?'stream.ameshalex.com':'teslamon-stage.ameshalex.com', protocol: 'https:', pathname: '/', search: ''},
    localStorage: {getItem: key => panel && key==='ytStreamerTeslaMonAuraEnabledV1'?'0':
      geminiPlayback&&key==='ytStreamerTeslaMonVoiceMode'?'gemini':null, setItem(){}},
    document, URLSearchParams, AbortController, Blob,
    crypto: {randomUUID: () => '00000000-0000-4000-8000-000000000000'},
    MutationObserver: class { observe() {} disconnect() {} },
    MediaRecorder: Recorder, AudioContext: class {}, Worker: class {}, WebAssembly,
    WebSocket: class {},
    navigator: {mediaDevices: {getUserMedia}}, innerWidth: 390, innerHeight: 844,
    performance: {now: clock.now}, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setInterval: () => 0, clearInterval() {}, getComputedStyle: () => ({getPropertyValue: () => '0'}),
    getTeslaMonPetMotion: () => 'idle', shouldDismissTeslaMon: () => false,
    createTeslaMonAura: callbacks => {
      auraCallbacks = callbacks;
      return {open() { active = true; return ++entry; }, close() { active = false; },
        get active() { return active; }, get phase() { return phase; }, setPhase(value) { phase = value; },
        setStatus() {}, attachToFullscreen() {}, destroy(){}, setCommandPreview(view) {
          ui.aura = view && {...view};
        }};
    },
    createTeslaMonCommandPreviewView: () => view => { ui.panel = view && {...view}; },
    createTeslaMonCommandPreview: options => createTeslaMonCommandPreview({...options, now: clock.now, timers: clock}),
    createTeslaMonAutoSend: () => ({cancel(){}, changed(){}, flush(){}, dispose(){}}),
    createTeslaMonHandsFree: () => ({state:'off', enabled:false, disable(){}, async waitForDetectorRelease(){}}),
    createTeslaMonCapture: options => capture.createTeslaMonCapture({...options, timers: clock}),
    createTeslaMonSilenceMonitor: options => (monitor={...options,
      stopped: false, start: async () => true, stop() { this.stopped = true; }}),
    bindTeslaMonCaptureButton: ({capture: controller}) => {
      panelCapture = controller;
      return {targetChanged: controller.targetChanged, dispose:controller.dispose};
    },
    createTeslaMonLocalPlayer: options => player.createTeslaMonLocalPlayer({
      ...options, getPlayer: () => context.YTStreamerMediaAgent,
      sleep: (delay,signal) => new Promise(resolve => {
        const finish=()=>{
          clock.clearTimeout(timer);
          signal?.removeEventListener('abort',finish);
          resolve();
        };
        const timer=clock.setTimeout(finish,delay);
        if(signal?.aborted)finish();
        else signal?.addEventListener('abort',finish,{once:true});
      }),
    }),
    createTeslaMonLocalStt: () => ({
      getState: () => ({selectedModelId: 'whisper-tiny.en', selectedModel: {label:'Fixture Whisper'}}),
      dispose(){}, cancelPending(){},
      transcribe: (_, options) => {
        const reply = deferred();
        transcripts.push({...reply, ...options});
        options.onPhase({phase: 'transcribing'});
        return reply.promise;
      },
    }),
    YTStreamerTeslaMonFullscreen: {
      kind: () => 'none',
      expandAfterPlayback() { expansions.push(playerState.media_id); return true; },
    },
    YTStreamerMediaAgent: {
      get_playback_revision: () => revision,
      get_player_state: () => playerState,
      execute(action, args, options) {
        adapterCalls.push(action);
        if(action==='get_player_state')return {status:'completed', state:playerState};
        if(action==='search_media'){
          const reply = deferred();
          lookups.push({...reply, args, options});
          return reply.promise;
        }
        if(action==='pause'){
          controls.push(action);
          playerState = {...playerState, playback_phase:'paused'};
          return {status:'completed'};
        }
        if(action==='resume'){
          controls.push(action);
          playerState = {...playerState, playback_phase:'playing'};
          return {status:'accepted'};
        }
        if(action==='seek_relative'){
          controls.push({action, delta: args.delta_seconds, phase: playerState.playback_phase});
          const nextPos = Math.max(0, (playerState.position_seconds || 0) + args.delta_seconds);
          playerState = {...playerState, position_seconds: nextPos};
          return {status: playerState.playback_phase === 'paused' ? 'completed' : 'accepted'};
        }
        if(action==='play_media'){
          assert.equal(options.signal.aborted, false);
          plays.push(args.media_id);
          playCalls.push({media_id:args.media_id, options});
          setRevision(options.signal);
          playerState = {...initialPlayer, media_id:args.media_id,
            playback_phase:blockAutoplay?'needs_user_gesture':'buffering'};
          return {status:'accepted'};
        }
        if(action==='resume_preview'){
          assert.equal(args.media_id,playerState.media_id);
          assert.equal(options.expectedPlaybackRevision,revision);
          assert.equal(options.userGesture,true);
          controls.push(action);
          setRevision(options.signal);
          playerState={...playerState,playback_phase:'playing'};
          return {status:'accepted'};
        }
        throw new Error('Unexpected action '+action);
      },
    },
    YTStreamerAudiobooks: {
      async matchesVoice(text) {
        if(!requireBookLookup)return false;
        const reply = deferred();
        matches.push({...reply, text});
        return reply.promise;
      },
      voice(text,options){
        books.push({text, options});
        return {status:'choice',message:'Which audiobook?'};
      },
      pauseForVoice(){}, clearVoiceChoice(){},
    },
    fetch: async (endpoint,request) => {
      if(endpoint==='/api/teslamon/capabilities')
        return {status: 200, json: async () => ({codexAvailable: true,
          geminiLiveAvailable: geminiPlayback,
          geminiLiveToolsAvailable: geminiPlayback,
          geminiLiveCapabilities: {playbackEnabled: geminiPlayback, fullscreenEnabled: geminiPlayback}})};
      if(enablePlanner&&endpoint==='/api/teslamon/plan'){
        const plan=deferred();
        plans.push({...plan,request});
        return {status:200,json:()=>plan.promise};
      }
      throw new Error('Unexpected network fixture '+endpoint);
    },
  });
  context.window = context;
  context.addEventListener = events.addEventListener.bind(events);
  vm.runInContext(petSource, context, {filename:'teslamon-pet.js'});
  if(geminiPlayback)$('#tmGeminiParked').checked=true;
  if(panel)$('#tmFace').dispatchEvent(new Event('click'));
  await flush();
  const f = {clock, ui, requests, tracks, matches, lookups, plays, playCalls, transcripts, plans, books, controls, expansions, $, grant,
    adapterCalls, previewRoutes, fullscreenTurns, geminiSession,
    emitGeminiTranscript(role, text) { geminiCallbacks.onTranscript({role, text}); },
    invalidateGeminiTurn(reason) { geminiCallbacks.onTurnInvalidated({reason}); },
    setGeminiSession(fields) { Object.assign(geminiSession, fields); },
    get view(){ return panel ? ui.panel : ui.aura; },
    get recorderStarts(){ return recorderStarts; },
    get monitor(){ return monitor; },
    setActiveElement(node){ document.activeElement = node; },
    press() { return panel ? panelCapture.start() : auraCallbacks.onHoldStart({entry}); },
    release() { return panel ? panelCapture.release() : auraCallbacks.onHoldEnd({entry}); },
    hide() { document.hidden = true;document.dispatchEvent(new Event('visibilitychange')); },
    show() { document.hidden = false;document.dispatchEvent(new Event('visibilitychange')); },
    dismiss() { active = false;auraCallbacks.onDismiss(entry, 'keyboard'); },
    pagehide() { events.dispatchEvent(new Event('pagehide')); },
    manualPlayback: () => setRevision(null),
    updatePlayback: fields => { playerState={...playerState,...fields}; },
    async finishGeminiTurn(text, fields = {}) {
      geminiCallbacks.onOwnerTurnComplete({role:'user',finalized:true,turnId:'turn-1',
        sessionId:geminiSession.sessionId,accessExpiresAt:geminiSession.accessExpiresAt,text,...fields});
      await flush();
    },
    async invokeGeminiPlaybackTool(request = {}) {
      const promise = geminiCallbacks.onPlaybackToolRequest({
        callId: 'call-1',
        turnId: 'turn-1',
        sessionId: geminiSession.sessionId,
        accessExpiresAt: geminiSession.accessExpiresAt,
        query: 'MKBHD',
        sort: 'newest',
        searchOnly: false,
        privateTools: geminiSession.activePrivateTools,
        ...request,
      });
      await flush();
      return promise;
    },
    stopGemini: () => geminiSession.stop(),
    async poll(seconds) {
      for(let i=0;i<seconds;i++){clock.advance(1000);await flush();}
    },
    async startPreview() {
      await f.record();
      await f.completeTranscript(0);
      lookups[0].resolve(results(newest));await flush();
      clock.advance(5000);await flush();
    },
    async record() { f.press();grant();await flush();f.release();await flush(); },
    async completeTranscript(index, text = reportedPhrase) {
      transcripts[index].resolve({text});await flush();
      if(panel){clock.advance(2000);await flush();}
    },
  };
  return f;
}

function results(...items) {
  return {status:'completed', result:{results:items,newestFirst:true}};
}

test('Gemini owner play tool uses the current-tab preview, matches MKBHD uploads, never triggers on transcript alone, and cancels on disconnect', async()=>{
  const f=await petFixture({panel:true,geminiPlayback:true});
  // Transcript-only owner turns NEVER trigger playback!
  await f.finishGeminiTurn('Play the latest MKBHD video');
  assert.equal(f.lookups.length,0,'transcript-only turn must never trigger video search');
  assert.equal(f.view,null);

  // Stale session tool call is rejected
  const staleRes = await f.invokeGeminiPlaybackTool({sessionId:'stale-session',callId:'call-stale'});
  assert.equal(staleRes.status,'cancelled');
  assert.equal(f.lookups.length,0);

  // Valid tool call runs search and returns candidate_ready (not playing!) with alternates
  const pending = f.invokeGeminiPlaybackTool({callId:'call-mkbhd',turnId:'turn-mkbhd'});
  await flush();
  assert.equal(f.lookups.length,1);
  assert.equal(f.lookups[0].args.sort,'newest');
  // Duplicate callId / same turn is rejected while in flight
  const dupRes = await f.invokeGeminiPlaybackTool({callId:'call-mkbhd-2',turnId:'turn-mkbhd'});
  assert.equal(dupRes.status,'failed');
  assert.equal(f.lookups.length,1);

  const earlier = {media_id:'MKBhd000002', title:'Earlier MKBHD review', creator:'Marques Brownlee',creator_handle:'@mkbhd'};
  f.lookups[0].resolve(results(newest, earlier));await flush();
  const bridgeResult = await pending;
  assert.deepEqual(structuredClone(bridgeResult),{
    status:'candidate_ready',
    title:newest.title,
    creator:newest.creator,
    countdownSeconds:5,
    alternatesCount:1,
  });
  assert.equal(f.view.seconds,5);
  assert.equal(typeof f.view.onShowAlternates,'function','alternate matches are offered');

  // Same-turn turn_complete does NOT cancel the active preview countdown!
  await f.finishGeminiTurn('Play the latest MKBHD video',{turnId:'turn-mkbhd'});
  assert.equal(f.view.seconds,5);

  const stalePlay=f.view.onPlay;
  f.stopGemini();stalePlay();
  f.clock.advance(5000);await flush();
  assert.equal(f.view,null);
  assert.deepEqual(f.plays,[]);
  assert.deepEqual(f.plans,[]);
  assert.deepEqual(f.requests,[]);
});

test('repeated Private transcripts reach no video route or adapter; explicit fullscreen stays local', async()=>{
  const f=await petFixture({panel:true,geminiPlayback:true,enablePlanner:true});
  const phrase='Search for Cedar Ridge repair notes';
  f.setGeminiSession({sessionChoice:'private',activePrivateTools:false});
  await f.finishGeminiTurn(phrase,{turnId:'selected'});
  await f.finishGeminiTurn(phrase,{turnId:'selected-repeat'});
  f.setGeminiSession({sessionChoice:'conversation',activePrivateTools:true});
  await f.finishGeminiTurn(phrase,{turnId:'active'});
  await f.finishGeminiTurn(phrase,{turnId:'active-repeat'});
  f.$('#tmText').value=phrase;
  f.$('#tmForm').dispatchEvent(new Event('submit',{cancelable:true}));
  await flush();
  assert.deepEqual(f.previewRoutes,[]);
  assert.deepEqual(f.adapterCalls,[]);
  assert.deepEqual(f.fullscreenTurns,[]);
  assert.deepEqual(f.plans,[]);
  await f.finishGeminiTurn('Enter fullscreen',{turnId:'fullscreen'});
  assert.equal(f.fullscreenTurns.length,1);
  assert.deepEqual(f.adapterCalls,[]);
  assert.deepEqual(f.previewRoutes,[]);
});

test('a public preview cannot commit after the session becomes Private', async()=>{
  const f=await petFixture({panel:true,geminiPlayback:true});
  const pending=f.invokeGeminiPlaybackTool({callId:'call-pub',turnId:'turn-pub'});
  await flush();
  f.lookups[0].resolve(results(newest));await flush();
  assert.equal((await pending).status,'candidate_ready');
  const stalePlay=f.view.onPlay;
  f.setGeminiSession({sessionChoice:'private'});
  stalePlay();
  await f.poll(6);
  assert.deepEqual(f.adapterCalls,['get_player_state','search_media']);
  assert.deepEqual(f.plays,[]);
});

test('private video tool call waits for trusted expiring confirmation and then shows existing playback preview', async()=>{
  const f=await petFixture({panel:true,geminiPlayback:true});
  const trustedClick=()=>Object.defineProperty(new Event('click'),'isTrusted',{value:true});
  f.setGeminiSession({sessionChoice:'private',activePrivateTools:true});
  const res1=await f.invokeGeminiPlaybackTool({
    callId:'priv-c1',turnId:'priv-1',privateTools:true,query:'Malayalam comedy',sort:undefined,searchOnly:false,
  });
  assert.deepEqual(res1,{status:'confirmation_required',query:'Malayalam comedy'});
  assert.deepEqual(f.previewRoutes,[]);
  assert.deepEqual(f.adapterCalls,[]);
  assert.match(f.$('#tmGeminiPlaybackConfirmText').textContent,/"Malayalam comedy"/);
  assert.equal(f.$('#tmGeminiPlaybackApprove').disabled,false);
  // Same-turn completion preserves the pending confirmation prompt.
  await f.finishGeminiTurn('Play Malayalam comedy videos',{turnId:'priv-1',privateTools:true});
  assert.equal(f.$('#tmGeminiPlaybackApprove').disabled,false);
  // Untrusted click does not perform external search.
  f.$('#tmGeminiPlaybackApprove').dispatchEvent(new Event('click'));
  await flush();
  assert.deepEqual(f.adapterCalls,[]);
  // Trusted click performs lookup and shows the existing playback preview.
  f.$('#tmGeminiPlaybackApprove').dispatchEvent(trustedClick());
  await flush();
  assert.equal(f.$('#tmGeminiPlaybackApprove').disabled,true);
  assert.equal(f.lookups.length,1);
  assert.equal(f.lookups[0].args.query,'Malayalam comedy');
  const video={title:'Malayalam Comedy',creator:'Studio',media_id:'comedy00002'};
  f.lookups[0].resolve(results(video));await flush();
  assert.equal(f.view.seconds,5);
  assert.equal(f.view.candidate.media_id,video.media_id);
  f.view.onPlay();await flush();
  assert.deepEqual(f.plays,[video.media_id]);
  // Stale (expired) and hidden prompts are rejected.
  await f.invokeGeminiPlaybackTool({
    callId:'priv-c2',turnId:'priv-2',privateTools:true,query:'Hindi movie songs',sort:undefined,searchOnly:true,
  });
  assert.match(f.$('#tmGeminiPlaybackConfirmText').textContent,/"Hindi movie songs"/);
  f.clock.advance(12_000);await flush();
  assert.equal(f.$('#tmGeminiPlaybackApprove').disabled,true);
  f.$('#tmGeminiPlaybackApprove').dispatchEvent(trustedClick());
  await flush();
  assert.equal(f.lookups.length,1);
  await f.invokeGeminiPlaybackTool({
    callId:'priv-c3',turnId:'priv-3',privateTools:true,query:'Tamil songs',sort:undefined,searchOnly:true,
  });
  f.hide();await flush();
  assert.equal(f.$('#tmGeminiPlaybackApprove').disabled,true);
  f.$('#tmGeminiPlaybackApprove').dispatchEvent(trustedClick());
  await flush();
  assert.equal(f.lookups.length,1);
});

test('Gemini playback tool handles search choices, ambiguous no-autoplay, no results, and Tap Play recovery', async()=>{
  const f=await petFixture({geminiPlayback:true,blockAutoplay:true});
  const pending=f.invokeGeminiPlaybackTool({
    callId:'call-search',turnId:'turn-search',query:'Malayalam comedy',sort:undefined,searchOnly:true,
  });
  await flush();
  assert.equal(f.lookups[0].args.query,'Malayalam comedy');
  const video={title:'Malayalam Comedy',creator:'Studio',media_id:'comedy00001'};
  const alt={title:'Malayalam Comedy Clips',creator:'Studio 2',media_id:'comedy00003'};
  f.lookups[0].resolve(results(video, alt));await flush();
  assert.deepEqual(structuredClone(await pending),{
    status:'choices_ready',
    candidates:[
      {title:'Malayalam Comedy',creator:'Studio'},
      {title:'Malayalam Comedy Clips',creator:'Studio 2'},
    ],
  });
  assert.equal(f.view.choices[0].candidate.media_id,video.media_id);
  await f.poll(6);
  assert.deepEqual(f.plays,[]);
  f.view.choices[0].onSelect();await flush();
  assert.deepEqual(f.plays,[video.media_id]);
  await f.poll(1);
  assert.equal(f.view.playLabel,'Tap Play');
  f.view.onPlay();await flush();
  assert.deepEqual(f.controls,['resume_preview']);
  assert.equal(f.lookups.length,1);

  // No results returns no_results without claiming playing
  const emptyPending=f.invokeGeminiPlaybackTool({
    callId:'call-empty',turnId:'turn-empty',query:'Nonexistent obscure clip',sort:undefined,searchOnly:false,
  });
  await flush();
  f.lookups[1].resolve(results());await flush();
  assert.deepEqual(structuredClone(await emptyPending),{
    status:'no_results',
    code:'preview_no_results',
    query:'Nonexistent obscure clip',
  });
});

test('Gemini playback tool labels zero strict matches, commits only a chosen hit, and names ineligible results',async()=>{
  const f=await petFixture({geminiPlayback:true});
  const query='The Night the Tides Stopped';
  const pending=f.invokeGeminiPlaybackTool({callId:'fallback',turnId:'fallback-turn',query,sort:undefined,searchOnly:false});
  await flush();
  const first={title:'Watching the Harbor',creator:'Sample Studio',media_id:'example0001'};
  const second={title:'Waiting for Sunrise',creator:'Sample Films',media_id:'example0002'};
  const unavailable={title:query,media_id:'example0003',availability:'private'};
  f.lookups[0].resolve(results(unavailable,first,second));
  assert.equal((await pending).status,'choices_ready');
  assert.match(f.view.message,/Unverified YouTube results/);
  assert.equal(f.view.seconds,null);
  assert.deepEqual(Array.from(f.view.choices,choice=>choice.candidate.media_id),[first.media_id,second.media_id]);
  await f.poll(6);
  assert.deepEqual(f.plays,[]);
  const choose=f.view.choices[1].onSelect;
  choose();
  choose();
  await flush();
  assert.deepEqual(f.plays,[second.media_id]);
  assert.equal(f.lookups.length,1);

  const empty=f.invokeGeminiPlaybackTool({callId:'unavailable',turnId:'unavailable-turn',query,sort:undefined,searchOnly:false});
  await flush();
  f.lookups[1].resolve(results(unavailable));
  assert.equal((await empty).code,'preview_no_eligible_results');
  assert.match(f.view.message,/I found no playable videos/);
  assert.equal(f.view.choices,null);
});

for(const panel of [false,true]){
  test(`${panel?'panel mic':'Aura hold'} shows the exact STT words before audiobook and channel lookup`, async () => {
    const f = await petFixture({panel, requireBookLookup:true});
    await f.record();
    assert.match(f.view.message,/Transcribing locally/);
    assert.equal(f.view.transcript, undefined);
    await f.completeTranscript(0);
    assert.equal(f.view.transcript, reportedPhrase);
    assert.equal(f.matches.length, 1);
    assert.equal(f.lookups.length, 0);
    f.matches[0].resolve(false);
    await flush();
    assert.equal(f.lookups.length, 1);
    assert.equal(f.lookups[0].args.sort, 'newest');
    const oldVideo = {title:'Older fixture upload',creator:'Marques Brownlee',creator_handle:'@mkbhd',media_id:'older000001'};
    f.lookups[0].resolve(results(newest,oldVideo));
    await flush();
    assert.equal(f.view.candidate.media_id, newest.media_id);
    assert.equal(f.view.transcript, reportedPhrase);
    assert.equal(f.view.seconds,5);
    f.clock.advance(4999);
    assert.deepEqual(f.plays, []);
    f.clock.advance(1);
    await flush();
    assert.deepEqual(f.plays, [newest.media_id]);
    assert.equal(f.view.message,'Waiting for playback…');
  });
}

test('Retry re-arms one recorder immediately and old lookup cannot replace new speech', async () => {
  const f = await petFixture();
  await f.record();
  f.transcripts[0].onInterim('Can you play');
  assert.equal(f.view.transcript,'Can you play');
  assert.deepEqual(f.lookups,[]);
  await f.completeTranscript(0);
  const retry = f.view.onRetry;
  retry();retry();
  assert.equal(f.requests.length, 2);
  const stale = f.lookups[0];
  assert.equal(stale.options.signal.aborted,true);
  f.transcripts[0].onInterim('old interim text');
  assert.equal(f.view.transcript,undefined);
  f.grant();
  await flush();
  assert.equal(f.recorderStarts, 2);
  assert.equal(f.view.message,'Listening…');
  f.monitor.onSpeechEnd();
  await flush();
  await f.completeTranscript(1, 'Play AirPods Max review');
  const latest = {title:'AirPods Max review',creator:'Fixture Studio',media_id:'airpodsmax1'};
  f.lookups[1].resolve(results(latest));
  await flush();
  stale.resolve(results(newest));
  await flush();
  assert.equal(f.view.transcript,'Play AirPods Max review');
  assert.equal(f.view.candidate.media_id,latest.media_id);
  f.view.onPlay();
  await flush();
  assert.deepEqual(f.plays,[latest.media_id]);
});

test('a manual playback intent during STT wins and a late transcript is discarded', async () => {
  const f = await petFixture();
  await f.record();
  f.manualPlayback();
  assert.equal(f.transcripts[0].signal.aborted, true);
  await f.completeTranscript(0);
  f.clock.advance(20_000);
  assert.equal(f.view, null);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.plays, []);
  assert.equal(f.tracks[0].stops,1);
});

for(const boundary of ['hide', 'pagehide','dismiss']){
  test(`${boundary} discards a pending Retry permission grant and foreground does not revive it`, async () => {
    const f = await petFixture();
    await f.record();
    await f.completeTranscript(0);
    f.lookups[0].resolve(results());
    await flush();
    assert.equal(f.view.retryLabel, 'Retry');
    f.view.onRetry();
    assert.equal(f.requests.length,2);
    f[boundary]();
    if(boundary==='hide')f.show();
    const late = f.grant();
    await flush();
    f.clock.advance(20_000);
    assert.equal(late.stops,1);
    assert.equal(f.recorderStarts,1);
    assert.equal(f.requests.length,2);
    assert.equal(f.view,null);
    assert.deepEqual(f.plays,[]);
  });
}

test('permission denial and silence end Retry without playback or another microphone request',async()=>{
  const f=await petFixture();
  await f.record();
  await f.completeTranscript(0);
  f.lookups[0].resolve(results());
  await flush();
  f.view.onRetry();
  f.requests[1].reject(Object.assign(new Error('denied'),{name:'NotAllowedError'}));
  await flush();
  assert.match(f.view.message,/Microphone access was blocked/);
  assert.equal(f.recorderStarts,1);
  f.view.onRetry();const track=f.grant();await flush();
  assert.match(f.view.message,/Listening/);
  f.monitor.onNoSpeech();await flush();
  assert.match(f.view.message,/No speech detected/);
  assert.equal(track.stops,1);
  assert.equal(f.monitor.stopped,true);
  assert.equal(f.requests.length,3);
  assert.equal(f.lookups.length,1);
  assert.deepEqual(f.plays,[]);
});

test('editing the panel draft cancels its voice grace and makes late results inert',async()=>{
  const f=await petFixture({panel:true});
  await f.record();
  f.transcripts[0].resolve({text:reportedPhrase});
  await flush();
  assert.equal(f.view.transcript,reportedPhrase);
  const draft=f.$('#tmText');
  draft.value='edited draft';
  draft.dispatchEvent(new Event('input'));
  f.clock.advance(15_000);await flush();
  assert.equal(draft.value,'edited draft');
  assert.equal(f.view,null);
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.plays,[]);
});

for(const control of ['#tmWakeToggle','#tmDisable']){
  test(`${control} stops the Retry recorder and countdown work`,async()=>{
    const f=await petFixture();
    await f.record();
    await f.completeTranscript(0);
    f.lookups[0].resolve(results(newest));await flush();
    f.view.onRetry();
    const track=f.grant();await flush();
    f.$(control).dispatchEvent(new Event('click'));
    f.clock.advance(20_000);await flush();
    assert.equal(track.stops,1);
    assert.equal(f.monitor.stopped,true);
    assert.deepEqual(f.plays,[]);
  });
}

test('the transcript remains present during the signed Home Assistant route and mixed speech never dispatches',async()=>{
  const f=await petFixture({enablePlanner:true});
  await f.record();
  const phrase='Turn on the office lights';
  await f.completeTranscript(0,phrase);
  assert.equal(f.view.transcript,phrase);
  assert.equal(f.plans.length,1);
  assert.equal(f.plans[0].request.credentials,'same-origin');
  assert.equal(JSON.parse(f.plans[0].request.body).text,phrase);
  assert.deepEqual(f.lookups,[]);
  f.plans[0].resolve({status:'ha_done',action:'light_changed'});await flush();
  assert.equal(f.view,null);
  assert.match(f.$('#tmState').textContent,/light command completed/);
  await f.record();
  await f.completeTranscript(1,'Play the latest MKBHD video and turn off the lights');
  assert.match(f.view.message,/one video or one other action/);
  assert.equal(f.plans.length,1);
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.plays,[]);
});

test('an audiobook choice and the local pause control keep their existing routing precedence',async()=>{
  const f=await petFixture({requireBookLookup:true});
  await f.record();
  await f.completeTranscript(0,'Play the first one');
  f.matches[0].resolve(true);await flush();
  assert.equal(f.books[0].text,'Play the first one');
  assert.deepEqual(f.lookups,[]);
  await f.record();
  await f.completeTranscript(1,'Pause the video');
  f.matches[1].resolve(false);await flush();
  assert.deepEqual(f.controls,['pause']);
  assert.equal(f.view,null);
  assert.deepEqual(f.plays,[]);
});

test('Tap Play continues the selected ID after autoplay is blocked without another search or play dispatch',async()=>{
  const f=await petFixture({blockAutoplay:true});
  await f.record();
  await f.completeTranscript(0);
  f.lookups[0].resolve(results(newest));await flush();
  f.clock.advance(5000);await flush();
  assert.deepEqual(f.plays,[newest.media_id]);
  f.clock.advance(1000);await flush();
  assert.equal(f.view.playLabel,'Tap Play');
  const tap=f.view.onPlay;
  tap();tap();await flush();
  assert.deepEqual(f.controls,['resume_preview']);
  f.clock.advance(1000);await flush();
  assert.equal(f.view,null);
  assert.deepEqual(f.expansions,[newest.media_id]);
  assert.equal(f.lookups.length,1);
  assert.deepEqual(f.plays,[newest.media_id]);
});

for(const panel of [false,true]){
  test(`${panel?'panel':'Aura'} preview waits for advancing MJPEG frames after 15 seconds`,async()=>{
    const f=await petFixture({panel});
    await f.startPreview();
    f.updatePlayback({mode:'buffered_mjpeg',rendered_frames:4});
    await f.poll(12);
    assert.equal(f.view.message,'Buffering…');
    assert.equal(f.view.retryLabel,'Stop & retry');
    assert.equal(typeof f.view.onRetry,'function');
    f.updatePlayback({playback_phase:'playing'});
    await f.poll(4);
    assert.equal(f.view.message,'Buffering…');
    assert.deepEqual(f.expansions,[]);
    f.updatePlayback({rendered_frames:5});
    await f.poll(1);
    assert.equal(f.view,null);
    await f.poll(15);
    assert.deepEqual(f.expansions,[newest.media_id]);
    assert.deepEqual(f.plays,[newest.media_id]);
    assert.deepEqual(f.controls,[]);
  });
}

for(const change of ['retry','manual selection','different media']){
  test(`late ${change} prevents the old preview from fullscreening`,async()=>{
    const f=await petFixture();
    await f.startPreview();
    await f.poll(17);
    assert.equal(f.view.message,'Buffering…');
    if(change==='retry')f.view.onRetry();
    if(change==='manual selection')f.manualPlayback();
    f.updatePlayback({playback_phase:'playing',
      ...(change==='different media'?{media_id:'another0001'}:{})});
    await f.poll(14);
    assert.deepEqual(f.expansions,[]);
    assert.deepEqual(f.plays,[newest.media_id]);
    assert.deepEqual(f.controls,[]);
    if(change==='retry')assert.equal(f.requests.length,2);
    if(change==='manual selection')assert.equal(f.view,null);
    if(change==='different media')assert.match(f.view.message,/Could not confirm playback/);
  });
}

test('stalled buffered MJPEG reaches Retry at 30 seconds and late frames stay inert',async()=>{
  const f=await petFixture();
  await f.startPreview();
  f.updatePlayback({mode:'buffered_mjpeg',playback_phase:'playing',rendered_frames:4});
  await f.poll(29);
  assert.equal(f.view.message,'Buffering…');
  assert.equal(f.view.retryLabel,'Stop & retry');
  await f.poll(1);
  assert.match(f.view.message,/Could not confirm playback/);
  assert.equal(f.view.retryLabel,'Retry');
  f.updatePlayback({rendered_frames:5});
  await f.poll(5);
  assert.deepEqual(f.expansions,[]);
  assert.deepEqual(f.controls,[]);
});

test('autoplay blocked during grace keeps Tap Play on the same selection',async()=>{
  const f=await petFixture();
  await f.startPreview();
  await f.poll(16);
  f.updatePlayback({playback_phase:'needs_user_gesture'});
  await f.poll(1);
  assert.equal(f.view.playLabel,'Tap Play');
  assert.equal(f.view.retryLabel,'Stop & retry');
  assert.deepEqual(f.expansions,[]);
  f.view.onPlay();
  await flush();
  await f.poll(1);
  assert.deepEqual(f.controls,['resume_preview']);
  assert.deepEqual(f.plays,[newest.media_id]);
  assert.deepEqual(f.expansions,[newest.media_id]);
});

test('manual playback during the offer wins before the countdown or a stale Play now click',async()=>{
  const f=await petFixture();
  await f.record();
  await f.completeTranscript(0);
  f.lookups[0].resolve(results(newest));await flush();
  const oldClick=f.view.onPlay;
  f.clock.advance(4999);
  f.manualPlayback();
  oldClick();
  f.clock.advance(1);await flush();
  assert.equal(f.view,null);
  assert.deepEqual(f.plays,[]);
});

test('Other matches stops the countdown immediately and allows exactly one pinned choice', () => {
  const f = fixture();
  const second = {title: 'Second match', creator: 'MKBHD', media_id: 'second12345'};
  const third = {title: 'Third match', creator: 'MKBHD', media_id: 'third123456'};
  const fourth = {title: 'Fourth match', creator: 'MKBHD', media_id: 'fourth12345'};
  const committed = [];
  const attempt = f.command.begin({});
  f.command.offer(attempt, newest, chosen => committed.push(chosen.media_id), () => f.command.cancel(), {
    alternates: [second, third, fourth],
  });
  assert.equal(f.view.seconds, 5);
  assert.equal(typeof f.view.onShowAlternates, 'function');
  const stalePlay = f.view.onPlay;
  f.clock.advance(4999);
  f.view.onShowAlternates();
  assert.equal(f.view.seconds, null);
  assert.equal(f.view.onPlay, null);
  assert.equal(f.view.onShowAlternates, null);
  assert.deepEqual(f.view.choices.map(c => c.candidate.media_id), [newest.media_id, second.media_id, third.media_id]);
  stalePlay();
  f.clock.advance(30_000);
  assert.deepEqual(committed, []);
  const [pickFirst, pickSecond, pickThird] = f.view.choices.map(c => c.onSelect);
  pickSecond();
  pickSecond();
  pickFirst();
  pickThird();
  assert.deepEqual(committed, [second.media_id]);
  assert.equal(f.view.candidate, second);
  assert.equal(f.view.choices, null);
  assert.equal(f.view.message, 'Waiting for playback…');
});

test('offerChoices never auto-plays and rejects repeated or stale choice clicks', () => {
  const f = fixture();
  const optA = {title: 'AirPods Max Review', creator: 'MKBHD', media_id: 'airpods0001'};
  const optB = {title: 'AirPods Pro 2 Review', creator: 'MKBHD', media_id: 'airpods0002'};
  const committed = [];
  const first = f.command.begin({});
  f.command.offerChoices(first, [optA, optB], chosen => committed.push(chosen.media_id), () => f.command.cancel());
  assert.equal(f.view.seconds, null);
  assert.equal(f.view.onPlay, null);
  assert.equal(f.view.retryLabel, 'Retry');
  const staleChoice = f.view.choices[0].onSelect;
  f.clock.advance(60_000);
  assert.deepEqual(committed, []);
  f.hide();
  staleChoice();
  assert.deepEqual(committed, []);
  f.show();
  const second = f.command.begin({});
  f.command.offerChoices(second, [optA, optB], chosen => committed.push(chosen.media_id), () => f.command.cancel());
  staleChoice();
  assert.deepEqual(committed, []);
  const [chooseA, chooseB] = f.view.choices.map(c => c.onSelect);
  chooseB();
  chooseA();
  chooseB();
  assert.deepEqual(committed, [optB.media_id]);
});

for(const panel of [false,true]){
  test(`${panel?'panel':'Aura'} latest MKBHD strong match keeps 5s countdown and Other matches selects an alternate pinned video`,async()=>{
    const f=await petFixture({panel});
    const pin1={id:'mkbhd-1'},pin2={id:'mkbhd-2'},pin3={id:'mkbhd-3'},pin4={id:'mkbhd-4'};
    const item1={title:'Newest MKBHD Upload',creator:'Marques Brownlee',creator_handle:'@mkbhd',media_id:'mkbhdnew001',adapterPin:pin1};
    const item2={title:'Previous MKBHD Upload',creator:'MKBHD',media_id:'mkbhdold002',adapterPin:pin2};
    const item3={title:'Earlier MKBHD Upload',creator:'Marques Brownlee',creator_handle:'@mkbhd',media_id:'mkbhdold003',adapterPin:pin3};
    const item4={title:'Fourth MKBHD Upload',creator:'MKBHD',media_id:'mkbhdold004',adapterPin:pin4};
    await f.record();
    await f.completeTranscript(0,reportedPhrase);
    assert.equal(f.lookups[0].args.sort,'newest');
    f.lookups[0].resolve(results(
      {title:'[Video unavailable]',creator:'MKBHD',media_id:'unavail0001'},
      {title:'Other Channel Latest',creator:'Other Tech',media_id:'othertech01'},
      item1,item2,item3,item4
    ));
    await flush();
    assert.equal(f.view.candidate.media_id,item1.media_id);
    assert.equal(f.view.seconds,5);
    assert.equal(typeof f.view.onShowAlternates,'function');
    const stalePlay=f.view.onPlay;
    f.clock.advance(4999);
    assert.deepEqual(f.plays,[]);
    f.view.onShowAlternates();
    assert.equal(f.view.seconds,null);
    assert.equal(f.view.onPlay,null);
    assert.deepEqual(f.view.choices.map(c=>c.candidate.media_id),[item1.media_id,item2.media_id,item3.media_id]);
    stalePlay();
    f.clock.advance(20_000);await flush();
    assert.deepEqual(f.plays,[]);
    const [select1,select2,select3]=f.view.choices.map(c=>c.onSelect);
    select2();select2();select1();select3();
    await flush();
    assert.deepEqual(f.plays,[item2.media_id]);
    assert.equal(f.playCalls[0].options.previewPin,pin2);
    assert.equal(f.view.candidate.media_id,item2.media_id);
    assert.equal(f.view.choices,null);
    f.updatePlayback({playback_phase:'playing'});
    await f.poll(1);
    assert.equal(f.view,null);
    assert.deepEqual(f.expansions,[item2.media_id]);
    assert.equal(f.lookups.length,1);
  });
}

for(const panel of [false,true]){
  test(`${panel?'panel':'Aura'} ambiguous grounded matches never auto-play and commit one exact choice with Tap Play recovery`,async()=>{
    const f=await petFixture({panel,blockAutoplay:true});
    const pin1={id:'ap-1'},pin2={id:'ap-2'},pin3={id:'ap-3'};
    const ap1={title:'AirPods Max Review',creator:'MKBHD',media_id:'airpods0001',adapterPin:pin1};
    const ap2={title:'AirPods Pro 2 Review',creator:'Marques Brownlee',creator_handle:'@mkbhd',media_id:'airpods0002',adapterPin:pin2};
    const ap3={title:'AirPods 4 First Look',creator:'MKBHD',media_id:'airpods0003',adapterPin:pin3};
    const ap4={title:'AirPods 3 Impressions',creator:'MKBHD',media_id:'airpods0004'};
    await f.record();
    await f.completeTranscript(0,'Play MKBHD AirPods');
    f.lookups[0].resolve(results(
      {title:'Phone review',creator:'MKBHD',media_id:'unrelated01'},
      {title:'Video unavailable',creator:'MKBHD',media_id:'unavail0002'},
      ap1,ap2,ap3,ap4
    ));
    await flush();
    assert.equal(f.view.candidate,null);
    assert.equal(f.view.seconds,null);
    assert.equal(f.view.onPlay,null);
    assert.equal(f.view.retryLabel,'Retry');
    assert.deepEqual(f.view.choices.map(c=>c.candidate.media_id),[ap1.media_id,ap2.media_id,ap3.media_id]);
    f.clock.advance(30_000);await flush();
    assert.deepEqual(f.plays,[]);
    const [pick1,pick2,pick3]=f.view.choices.map(c=>c.onSelect);
    pick2();pick2();pick1();pick3();
    await flush();
    assert.deepEqual(f.plays,[ap2.media_id]);
    assert.equal(f.playCalls[0].options.previewPin,pin2);
    await f.poll(1);
    assert.equal(f.view.playLabel,'Tap Play');
    assert.equal(f.view.candidate.media_id,ap2.media_id);
    f.view.onPlay();
    await flush();
    await f.poll(1);
    assert.deepEqual(f.controls,['resume_preview']);
    assert.equal(f.view,null);
    assert.deepEqual(f.expansions,[ap2.media_id]);
    assert.equal(f.lookups.length,1);
    assert.deepEqual(f.plays,[ap2.media_id]);
  });
}

for(const [label,items] of [
  ['empty results',[]],
  ['video unavailable only',[{title:'[Video unavailable]',creator:'MKBHD',media_id:'unavail0001'}]],
  ['unrelated mismatches',[{title:'Cooking pasta',creator:'Chef',media_id:'cooking0001'}]],
]){
  test(`${label} fall back to Retry with no choices and no playback`,async()=>{
    const f=await petFixture();
    await f.record();
    await f.completeTranscript(0,'Play MKBHD AirPods');
    f.lookups[0].resolve(results(...items));
    await flush();
    assert.equal(f.view.choices,null);
    assert.equal(f.view.onShowAlternates,null);
    assert.equal(f.view.onPlay,null);
    assert.equal(f.view.seconds,null);
    assert.equal(f.view.retryLabel,'Retry');
    assert.deepEqual(f.plays,[]);
    f.view.onRetry();
    assert.equal(f.requests.length,2);
  });
}

for(const invalidation of ['manual','retry','hide','pagehide','dismiss']){
  test(`stale choice clicks after ${invalidation} stay completely inert`,async()=>{
    const f=await petFixture();
    const ap1={title:'AirPods Max Review',creator:'MKBHD',media_id:'airpods0001',adapterPin:{id:1}};
    const ap2={title:'AirPods Pro 2 Review',creator:'MKBHD',media_id:'airpods0002',adapterPin:{id:2}};
    await f.record();
    await f.completeTranscript(0,'Play MKBHD AirPods');
    f.lookups[0].resolve(results(ap1,ap2));
    await flush();
    const staleSelect=f.view.choices[1].onSelect;
    if(invalidation==='manual')f.manualPlayback();
    if(invalidation==='retry')f.view.onRetry();
    if(invalidation==='hide')f.hide();
    if(invalidation==='pagehide')f.pagehide();
    if(invalidation==='dismiss')f.dismiss();
    staleSelect();
    f.clock.advance(10_000);await flush();
    assert.deepEqual(f.plays,[]);
    assert.deepEqual(f.expansions,[]);
  });
}

test('command preview preserves keyboard focus across Other matches, choice commit, and Play now without stealing external focus', () => {
  class MiniNode extends EventTarget {
    constructor(tag, doc) {
      super();
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.parentNode = null;
      this.children = [];
      this.hidden = false;
      this.className = '';
      this.textContent = '';
      this.attrs = new Map();
      this.classList = {add: name => { if (!this.className.split(/\s+/).includes(name)) this.className = (this.className ? this.className + ' ' : '') + name; }};
    }
    get childElementCount() { return this.children.length; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    append(...nodes) {
      for (const node of nodes) {
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.children.push(node);
      }
    }
    insertBefore(node, ref) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
    }
    replaceChildren(...nodes) {
      for (const child of this.children) {
        child.parentNode = null;
        if (child.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
      }
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const list = this.parentNode.children;
      const idx = list.indexOf(this);
      if (idx !== -1) list.splice(idx, 1);
      this.parentNode = null;
      if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    contains(target) {
      for (let node = target; node; node = node.parentNode) if (node === this) return true;
      return false;
    }
    closest(selector) {
      if (selector !== '[hidden]') return null;
      for (let node = this; node; node = node.parentNode) if (node.hidden) return node;
      return null;
    }
    querySelector(selector) {
      const match = node => {
        if (selector === 'button:not([hidden])') return node.tagName === 'BUTTON' && !node.hidden;
        if (selector.startsWith('.')) return node.className.split(/\s+/).includes(selector.slice(1));
        return false;
      };
      const walk = root => {
        for (const child of root.children) {
          if (match(child)) return child;
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this);
    }
    focus() { this.ownerDocument.activeElement = this; }
    click() { this.dispatchEvent(new Event('click')); }
  }

  const doc = {
    body: null,
    activeElement: null,
    createElement(tag) { return new MiniNode(tag, doc); },
  };
  doc.body = new MiniNode('body', doc);
  const external = doc.createElement('button');
  const container = doc.createElement('div');
  doc.body.append(external, container);
  external.focus();

  const clock = fakeClock();
  const render = createTeslaMonCommandPreviewView({container});
  const command = createTeslaMonCommandPreview({
    render: (_, view) => render(view),
    onEnd: () => {},
    isVisible: () => true,
    timers: clock,
    now: clock.now,
  });
  const second = {title: 'Second match', creator: 'Example Studio', media_id: '//bad.test',
    thumbnail: 'https://images.invalid/injected.jpg'};
  const committed = [];

  // Initial offer must never steal focus from outside the preview.
  const firstAttempt = command.begin({});
  command.offer(firstAttempt, newest, chosen => committed.push(chosen.media_id), () => {}, {alternates: [second]});
  assert.equal(doc.activeElement, external);

  // Activating Other matches while focused moves focus to the first choice button.
  const altBtn = container.querySelector('.tmcp-alternates');
  altBtn.focus();
  altBtn.click();
  assert.equal(doc.activeElement, container.querySelector('.tmcp-choice'));
  const thumbnail=doc.activeElement.querySelector('.tmcp-thumbnail');
  assert.equal(thumbnail?.src,`https://i.ytimg.com/vi/${newest.media_id}/mqdefault.jpg`);
  assert.equal(thumbnail.referrerPolicy,'no-referrer');
  const [,secondChoice]=container.querySelector('.tmcp-choices').children;
  assert.equal(secondChoice.querySelector('.tmcp-thumbnail'),null);
  assert.equal(container.contains(doc.activeElement), true);

  // Activating a choice moves focus to the remaining Stop & retry button.
  doc.activeElement.click();
  assert.equal(doc.activeElement?.className, 'tmcp-retry');
  assert.equal(container.contains(doc.activeElement), true);
  assert.deepEqual(committed, [newest.media_id]);

  // Activating Play now while focused also moves focus to Stop & retry.
  const secondAttempt = command.begin({});
  command.offer(secondAttempt, newest, chosen => committed.push(chosen.media_id), () => {}, {alternates: [second]});
  const playBtn = container.querySelector('.tmcp-play');
  playBtn.focus();
  playBtn.click();
  assert.equal(doc.activeElement?.className, 'tmcp-retry');
  assert.equal(container.contains(doc.activeElement), true);
  assert.deepEqual(committed, [newest.media_id, newest.media_id]);
});

test('panel preview cancellation returns lost focus to the panel mic button instead of document body or text input', async () => {
  const f = await petFixture({panel: true});
  const previewEl = f.$('#tmPanelCommandPreview');
  const micEl = f.$('#tmMic');
  let micFocuses = 0;
  let textFocuses = 0;
  micEl.focus = () => { micFocuses++; };
  f.$('#tmText').focus = () => { textFocuses++; };
  previewEl.contains = node => node === previewEl;
  f.$('#tmPanel').contains = () => false;

  await f.record();
  await f.completeTranscript(0);
  f.lookups[0].resolve(results(newest));
  await flush();
  assert.equal(f.view.candidate.media_id, newest.media_id);
  // Simulate keyboard focus inside the panel preview when manual playback cancels it.
  previewEl.ownerDocument = null;
  f.$('#tmPanel').hidden = false;
  // Trigger cancel via manual playback while activeElement is considered inside preview.
  f.setActiveElement(previewEl);
  f.manualPlayback();
  assert.equal(micFocuses, 1);
  assert.equal(textFocuses, 0);
});

test('a local WASM allocation failure is recoverable without submitting a request',async()=>{
  const f=await petFixture();
  await f.record();
  f.transcripts[0].reject(new RangeError('no available backend found. ERR: [wasm] RangeError: Out of memory'));
  await flush();
  assert.match(f.view.message,/browser ran out of memory/i);
  assert.match(f.view.message,/Whisper Tiny or type/i);
  assert.deepEqual(f.lookups,[]);
  assert.deepEqual(f.plays,[]);
  assert.ok(f.tracks.length>0&&f.tracks.every(track=>track.stops===1));
});

test('command preview view renders an accessible Back to chat button only for choices with onBackToChat and dismisses on click', () => {
  class MiniNode extends EventTarget {
    constructor(tag, doc) {
      super();
      this.tagName = tag.toUpperCase();
      this.ownerDocument = doc;
      this.parentNode = null;
      this.children = [];
      this.hidden = false;
      this.className = '';
      this.textContent = '';
      this.type = '';
      this.attrs = new Map();
      this.classList = {add: name => { if (!this.className.split(/\s+/).includes(name)) this.className = (this.className ? this.className + ' ' : '') + name; }};
    }
    get childElementCount() { return this.children.length; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    append(...nodes) {
      for (const node of nodes) {
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.children.push(node);
      }
    }
    insertBefore(node, ref) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const list = this.parentNode.children;
      const idx = list.indexOf(this);
      if (idx !== -1) list.splice(idx, 1);
      this.parentNode = null;
    }
    contains(target) {
      for (let node = target; node; node = node.parentNode) if (node === this) return true;
      return false;
    }
    closest() { return null; }
    querySelector(selector) {
      const walk = root => {
        for (const child of root.children) {
          if (selector.startsWith('.') && child.className.split(/\s+/).includes(selector.slice(1))) return child;
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this);
    }
    click() { this.dispatchEvent(new Event('click')); }
  }
  const doc = {body: null, activeElement: null, createElement(tag) { return new MiniNode(tag, doc); }};
  doc.body = new MiniNode('body', doc);
  const container = doc.createElement('div');
  doc.body.append(container);
  const render = createTeslaMonCommandPreviewView({container});
  let backClicks = 0;
  const choices = [{candidate: newest, onSelect: () => {}}];

  // Without choices, Back to chat is not attached even if callback is present.
  render({candidate: newest, onBackToChat: () => backClicks++});
  assert.equal(container.querySelector('.tmcp-back'), null);

  // With choices and onBackToChat, Back to chat is visible and accessible.
  render({choices, onBackToChat: () => backClicks++});
  const backBtn = container.querySelector('.tmcp-back');
  assert.ok(backBtn);
  assert.equal(backBtn.tagName, 'BUTTON');
  assert.equal(backBtn.type, 'button');
  assert.equal(backBtn.hidden, false);
  assert.equal(backBtn.textContent, 'Back to chat');
  assert.equal(container.querySelector('.tmcp-actions').hidden, false);
  backBtn.click();
  assert.equal(backClicks, 1);

  // Clearing choices removes the Back to chat button.
  render(null);
  assert.equal(container.hidden, true);
  assert.equal(container.querySelector('.tmcp-back'), null);
});

for (const panel of [false, true]) {
  test(`Gemini ${panel ? 'panel' : 'Aura'} Back to chat dismisses only the video chooser and preserves conversation and parked-mode mic`, async () => {
    const f = await petFixture({panel, geminiPlayback: true});
    f.setGeminiSession({mode: 'handsfree', parkedAcknowledged: true, connected: true});
    f.emitGeminiTranscript('user', 'Show me Malayalam comedy');
    f.emitGeminiTranscript('assistant', 'Here are a few options.');
    const pending = f.invokeGeminiPlaybackTool({
      callId: 'call-back-1', turnId: 'turn-back-1', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
    });
    await flush();
    const v1 = {title: 'Malayalam Comedy', creator: 'Studio', media_id: 'comedy00001'};
    const v2 = {title: 'Malayalam Comedy Clips', creator: 'Studio 2', media_id: 'comedy00003'};
    f.lookups[0].resolve(results(v1, v2));
    await flush();
    assert.equal((await pending).status, 'choices_ready');
    assert.equal(typeof f.view.onBackToChat, 'function');
    const staleChoice = f.view.choices[0].onSelect;

    // Dismiss chooser via Back to chat.
    f.view.onBackToChat();
    await flush();
    assert.equal(f.view, null);
    staleChoice();
    await flush();
    assert.deepEqual(f.plays, []);
    // Conversation and parked-mode mic state are preserved.
    assert.equal(f.geminiSession.connected, true);
    assert.equal(f.geminiSession.parkedAcknowledged, true);
    assert.equal(f.geminiSession.mode, 'handsfree');
    assert.equal(f.$('#tmGeminiParked').checked, true);
    assert.equal(f.$('#tmGeminiTranscript').hidden, false);
    assert.equal(f.$('#tmGeminiUserText').textContent, 'You: Show me Malayalam comedy');
    assert.equal(f.$('#tmGeminiReplyText').textContent, 'Gemini: Here are a few options.');

    // Also verify Back to chat appears when expanding Other matches from a Gemini offer.
    const pendingOffer = f.invokeGeminiPlaybackTool({
      callId: 'call-back-2', turnId: 'turn-back-2', query: 'MKBHD', sort: 'newest', searchOnly: false,
    });
    await flush();
    const alt = {media_id: 'MKBhd000002', title: 'Earlier MKBHD review', creator: 'Marques Brownlee', creator_handle: '@mkbhd'};
    f.lookups[1].resolve(results(newest, alt));
    await flush();
    assert.equal((await pendingOffer).status, 'candidate_ready');
    assert.equal(f.view.onBackToChat, null);
    f.view.onShowAlternates();
    assert.equal(typeof f.view.onBackToChat, 'function');
    f.view.onBackToChat();
    await flush();
    assert.equal(f.view, null);
    assert.equal(f.geminiSession.connected, true);
    assert.equal(f.geminiSession.parkedAcknowledged, true);
  });
}

test('non-Gemini local voice video choices do not attach onBackToChat', async () => {
  const f = await petFixture({panel: true});
  const ap1 = {title: 'AirPods Max Review', creator: 'MKBHD', media_id: 'airpods0001'};
  const ap2 = {title: 'AirPods Pro 2 Review', creator: 'MKBHD', media_id: 'airpods0002'};
  await f.record();
  await f.completeTranscript(0, 'Play MKBHD AirPods');
  f.lookups[0].resolve(results(ap1, ap2));
  await flush();
  assert.equal(f.view.choices.length, 2);
  assert.equal(f.view.onBackToChat, null);
});

for (const phrase of ['back to chat', 'close results']) {
  test(`spoken "${phrase}" in a new authenticated parked Gemini turn routes before stale-turn cleanup and preserves conversation and parked mic`, async () => {
    const f = await petFixture({panel: true, geminiPlayback: true});
    f.setGeminiSession({mode: 'handsfree', parkedAcknowledged: true, connected: true});
    f.emitGeminiTranscript('user', 'Show me Malayalam comedy');
    f.emitGeminiTranscript('assistant', 'Here are a few options.');
    const pending = f.invokeGeminiPlaybackTool({
      callId: 'call-voice-dismiss-1', turnId: 'turn-choices-1', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
    });
    await flush();
    const v1 = {title: 'Malayalam Comedy', creator: 'Studio', media_id: 'comedy00001'};
    const v2 = {title: 'Malayalam Comedy Clips', creator: 'Studio 2', media_id: 'comedy00003'};
    f.lookups[0].resolve(results(v1, v2));
    await flush();
    assert.equal((await pending).status, 'choices_ready');
    const staleChoice = f.view.choices[0].onSelect;

    // Starting the next spoken turn must not cancel the visible chooser before routing.
    f.invalidateGeminiTurn('turn_started');
    assert.ok(f.view?.choices?.length === 2);

    // Unfinalized or wrong-role/wrong-session/unparked turns are rejected.
    await f.finishGeminiTurn(phrase, {turnId: 'turn-unfinalized', finalized: false});
    assert.ok(f.view?.choices?.length === 2);
    await f.finishGeminiTurn(phrase, {turnId: 'turn-wrong-session', sessionId: 'other-session'});
    assert.ok(f.view?.choices?.length === 2);
    f.setGeminiSession({parkedAcknowledged: false});
    await f.finishGeminiTurn(phrase, {turnId: 'turn-unparked'});
    assert.ok(f.view?.choices?.length === 2);
    f.setGeminiSession({parkedAcknowledged: true});

    // Current authenticated parked Gemini turn dismisses only the chooser.
    await f.finishGeminiTurn(phrase, {turnId: 'turn-dismiss-2'});
    assert.equal(f.view, null);
    assert.deepEqual(f.fullscreenTurns, [], 'spoken chooser dismissal must not fall through to fullscreen routing');
    staleChoice();
    await flush();
    assert.deepEqual(f.plays, []);
    assert.equal(f.geminiSession.connected, true);
    assert.equal(f.geminiSession.parkedAcknowledged, true);
    assert.equal(f.geminiSession.mode, 'handsfree');
    assert.equal(f.$('#tmGeminiParked').checked, true);
    assert.equal(f.$('#tmGeminiTranscript').hidden, false);
    assert.equal(f.$('#tmGeminiUserText').textContent, 'You: Show me Malayalam comedy');
    assert.equal(f.$('#tmGeminiReplyText').textContent, 'Gemini: Here are a few options.');
  });
}

test('dismissGeminiVideoChoices evaluates the session-current predicate and stale-turn cleanup still cancels choices on unrelated turns', async () => {
  const f = await petFixture({panel: true, geminiPlayback: true});
  const pending = f.invokeGeminiPlaybackTool({
    callId: 'call-pred-1', turnId: 'turn-pred-1', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  await flush();
  const v1 = {title: 'Malayalam Comedy', creator: 'Studio', media_id: 'comedy00001'};
  const v2 = {title: 'Malayalam Comedy Clips', creator: 'Studio 2', media_id: 'comedy00003'};
  f.lookups[0].resolve(results(v1, v2));
  await flush();
  assert.equal((await pending).status, 'choices_ready');

  // Switching a public preview to a Private session makes geminiSessionCurrent() false;
  // dismissGeminiVideoChoices must call the predicate and refuse to act.
  f.setGeminiSession({sessionChoice: 'private'});
  f.view.onBackToChat();
  await flush();
  assert.ok(f.view?.choices?.length === 2, 'stale/private session predicate must block dismissGeminiVideoChoices');

  // Restoring public session allows a subsequent unrelated turn to still cancel stale choices.
  f.setGeminiSession({sessionChoice: 'conversation'});
  await f.finishGeminiTurn('Enter fullscreen', {turnId: 'turn-unrelated-2'});
  assert.equal(f.view, null, 'unrelated newer turn still cancels stale chooser');
  assert.equal(f.fullscreenTurns.length, 1, 'unrelated newer turn still routes to fullscreen');
});

test('spoken back to chat works for confirmed private Gemini video choices and ignores non-choice countdown offers', async () => {
  const f = await petFixture({panel: true, geminiPlayback: true});
  const trustedClick = () => Object.defineProperty(new Event('click'), 'isTrusted', {value: true});
  f.setGeminiSession({sessionChoice: 'private', activePrivateTools: true});
  await f.invokeGeminiPlaybackTool({
    callId: 'priv-voice-1', turnId: 'priv-turn-1', privateTools: true, query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  f.$('#tmGeminiPlaybackApprove').dispatchEvent(trustedClick());
  await flush();
  const v1 = {title: 'Malayalam Comedy', creator: 'Studio', media_id: 'comedy00001'};
  const v2 = {title: 'Malayalam Comedy Clips', creator: 'Studio 2', media_id: 'comedy00003'};
  f.lookups[0].resolve(results(v1, v2));
  await flush();
  assert.equal(f.view.choices.length, 2);

  await f.finishGeminiTurn('Close results', {turnId: 'priv-turn-2', privateTools: true});
  assert.equal(f.view, null);
  assert.deepEqual(f.fullscreenTurns, []);
  assert.equal(f.geminiSession.connected, true);
  assert.equal(f.geminiSession.parkedAcknowledged, true);

  // Same-turn "back to chat" during a single-candidate countdown offer (no choices visible) does not dismiss it.
  f.setGeminiSession({sessionChoice: 'conversation', activePrivateTools: false});
  const offerPending = f.invokeGeminiPlaybackTool({
    callId: 'call-offer-1', turnId: 'turn-offer-1', query: 'MKBHD', sort: 'newest', searchOnly: false,
  });
  await flush();
  f.lookups[1].resolve(results(newest));
  await flush();
  assert.equal((await offerPending).status, 'candidate_ready');
  assert.equal(f.view.choices, null);
  await f.finishGeminiTurn('back to chat', {turnId: 'turn-offer-1'});
  assert.equal(f.view.seconds, 5);
});

test('authorized parked Gemini owner turns control pause, resume, rewind, and skip-forward for the current same-tab video only', async () => {
  const f = await petFixture({panel: true, geminiPlayback: true});
  f.setGeminiSession({mode: 'handsfree', parkedAcknowledged: true, connected: true});

  // Idle player: resume, pause, rewind, and skip-forward must never start playback or select a video.
  await f.finishGeminiTurn('resume', {turnId: 'idle-1'});
  await f.finishGeminiTurn('pause', {turnId: 'idle-2'});
  await f.finishGeminiTurn('rewind 15 seconds', {turnId: 'idle-3'});
  await f.finishGeminiTurn('skip forward 20 seconds', {turnId: 'idle-4'});
  assert.deepEqual(f.controls, []);
  assert.deepEqual(f.plays, []);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.requests, []);

  // Active playing video in this tab.
  f.updatePlayback({media_id: 'active00001', playback_phase: 'playing', position_seconds: 60});
  await f.finishGeminiTurn('rewind 15 seconds', {turnId: 'ctrl-1'});
  await f.finishGeminiTurn('skip forward 30 seconds', {turnId: 'ctrl-2'});
  await f.finishGeminiTurn('pause', {turnId: 'ctrl-3'});
  // Rewind while paused preserves paused state.
  await f.finishGeminiTurn('rewind', {turnId: 'ctrl-4'});
  await f.finishGeminiTurn('resume', {turnId: 'ctrl-5'});
  assert.deepEqual(f.controls, [
    {action: 'seek_relative', delta: -15, phase: 'playing'},
    {action: 'seek_relative', delta: 30, phase: 'playing'},
    'pause',
    {action: 'seek_relative', delta: -10, phase: 'paused'},
    'resume',
  ]);
  assert.deepEqual(f.plays, []);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.fullscreenTurns.map(t => t.turnId), ['idle-1', 'idle-2', 'idle-3', 'idle-4']);
  assert.deepEqual(f.requests, [], 'must never start a new mic recording or session');
});

test('stale, hidden, unparked, and out-of-bounds Gemini playback controls are blocked', async () => {
  const f = await petFixture({panel: true, geminiPlayback: true});
  f.updatePlayback({media_id: 'active00001', playback_phase: 'playing', position_seconds: 90});

  // Stale sessionId / expired access / unfinalized turn.
  await f.finishGeminiTurn('pause', {turnId: 'bad-1', sessionId: 'stale-session'});
  await f.finishGeminiTurn('pause', {turnId: 'bad-2', accessExpiresAt: Date.now() - 1000});
  await f.finishGeminiTurn('pause', {turnId: 'bad-3', finalized: false});
  // Out-of-bounds seek.
  await f.finishGeminiTurn('rewind 10 minutes', {turnId: 'bad-4'});
  // Unparked state.
  f.setGeminiSession({parkedAcknowledged: false});
  await f.finishGeminiTurn('pause', {turnId: 'bad-5'});
  f.setGeminiSession({parkedAcknowledged: true});
  // Hidden tab.
  f.hide();
  await f.finishGeminiTurn('pause', {turnId: 'bad-6'});
  f.show();

  assert.deepEqual(f.controls, []);
  assert.deepEqual(f.plays, []);
  assert.deepEqual(f.lookups, []);
});

test('spoken ordinal selection plays exact verified first/second/third choice only for active same-tab owner session', async () => {
  const f = await petFixture({panel: true, geminiPlayback: true});
  f.setGeminiSession({mode: 'handsfree', parkedAcknowledged: true, connected: true});

  // Without an active chooser, spoken ordinal never triggers search or playback.
  await f.finishGeminiTurn('play the second one', {turnId: 'no-chooser-1'});
  assert.deepEqual(f.plays, []);
  assert.deepEqual(f.lookups, []);

  const v1 = {title: 'Malayalam Comedy Part 1', creator: 'Studio 1', media_id: 'comedy00001'};
  const v2 = {title: 'Malayalam Comedy Part 2', creator: 'Studio 2', media_id: 'comedy00002'};
  const v3 = {title: 'Malayalam Comedy Part 3', creator: 'Studio 3', media_id: 'comedy00003'};
  const pending = f.invokeGeminiPlaybackTool({
    callId: 'call-ord-1', turnId: 'turn-ord-1', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  await flush();
  f.lookups[0].resolve(results(v1, v2, v3));
  await flush();
  assert.equal((await pending).status, 'choices_ready');
  assert.equal(f.view.choices.length, 3);

  // Next turn starting keeps chooser alive so spoken ordinal can route.
  f.invalidateGeminiTurn('turn_started');
  await f.finishGeminiTurn('play the second one', {turnId: 'turn-ord-2'});
  await flush();
  assert.deepEqual(f.plays, [v2.media_id]);
  assert.equal(f.lookups.length, 1, 'must never trigger a new search');
  assert.deepEqual(f.fullscreenTurns.map(t => t.turnId), ['no-chooser-1']);

  // First and third ordinals also commit their exact verified choices (including after Other matches).
  f.manualPlayback();
  const pending2 = f.invokeGeminiPlaybackTool({
    callId: 'call-ord-2', turnId: 'turn-ord-3', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  await flush();
  f.lookups[1].resolve(results(v1, v2, v3));
  await flush();
  assert.equal((await pending2).status, 'choices_ready');
  await f.finishGeminiTurn('play the third one', {turnId: 'turn-ord-4'});
  await flush();
  assert.deepEqual(f.plays, [v2.media_id, v3.media_id]);

  f.manualPlayback();
  const pending3 = f.invokeGeminiPlaybackTool({
    callId: 'call-ord-3', turnId: 'turn-ord-5', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  await flush();
  f.lookups[2].resolve(results(v1, v2));
  await flush();
  assert.equal((await pending3).status, 'choices_ready');
  await f.finishGeminiTurn('play the first one', {turnId: 'turn-ord-6'});
  await flush();
  assert.deepEqual(f.plays, [v2.media_id, v3.media_id, v1.media_id]);
});

test('spoken ordinal never selects unverified, private, stale, wrong-session, hidden, or out-of-range choices', async () => {
  const f = await petFixture({panel: true, geminiPlayback: true});
  const trustedClick = () => Object.defineProperty(new Event('click'), 'isTrusted', {value: true});

  // 1. Unverified results must never be selected by spoken ordinal.
  const unverifiedPending = f.invokeGeminiPlaybackTool({
    callId: 'call-unv-1', turnId: 'turn-unv-1', query: 'The Night the Tides Stopped', sort: undefined, searchOnly: false,
  });
  await flush();
  const u1 = {title: 'Watching the Harbor', creator: 'Sample Studio', media_id: 'unverif0001'};
  const u2 = {title: 'Waiting for Sunrise', creator: 'Sample Films', media_id: 'unverif0002'};
  f.lookups[0].resolve(results(u1, u2));
  await flush();
  assert.equal((await unverifiedPending).status, 'choices_ready');
  assert.equal(f.view.unverified, true);
  await f.finishGeminiTurn('play the second one', {turnId: 'turn-unv-2'});
  await flush();
  assert.deepEqual(f.plays, [], 'unverified choices must not play via spoken ordinal');

  // 2. Out-of-range ordinal (third when only 2 choices) must not play.
  const twoPending = f.invokeGeminiPlaybackTool({
    callId: 'call-two-1', turnId: 'turn-two-1', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  await flush();
  const v1 = {title: 'Malayalam Comedy 1', creator: 'Studio 1', media_id: 'comedy00001'};
  const v2 = {title: 'Malayalam Comedy 2', creator: 'Studio 2', media_id: 'comedy00002'};
  f.lookups[1].resolve(results(v1, v2));
  await flush();
  assert.equal((await twoPending).status, 'choices_ready');
  await f.finishGeminiTurn('play the third one', {turnId: 'turn-two-2'});
  await flush();
  assert.deepEqual(f.plays, [], 'out-of-range ordinal must not play');

  // 3. Stale/wrong-session and hidden tab must not select.
  const stalePending = f.invokeGeminiPlaybackTool({
    callId: 'call-stale-1', turnId: 'turn-stale-1', query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  await flush();
  f.lookups[2].resolve(results(v1, v2));
  await flush();
  assert.equal((await stalePending).status, 'choices_ready');
  await f.finishGeminiTurn('play the first one', {turnId: 'turn-stale-2', sessionId: 'other-session'});
  await flush();
  assert.deepEqual(f.plays, []);
  f.hide();
  await f.finishGeminiTurn('play the first one', {turnId: 'turn-stale-3'});
  await flush();
  assert.deepEqual(f.plays, []);
  f.show();

  // 4. Private confirmed choices must never be selected by spoken ordinal.
  f.setGeminiSession({connected: true, parkedAcknowledged: true, sessionChoice: 'private', activePrivateTools: true});
  f.$('#tmGeminiParked').checked = true;
  await f.invokeGeminiPlaybackTool({
    callId: 'call-priv-ord-1', turnId: 'turn-priv-ord-1', privateTools: true, query: 'Malayalam comedy', sort: undefined, searchOnly: true,
  });
  f.$('#tmGeminiPlaybackApprove').dispatchEvent(trustedClick());
  await flush();
  f.lookups[3].resolve(results(v1, v2));
  await flush();
  assert.equal(f.view.choices.length, 2);
  await f.finishGeminiTurn('play the second one', {turnId: 'turn-priv-ord-2', privateTools: true});
  await flush();
  assert.deepEqual(f.plays, [], 'private choices must not play via spoken ordinal');
});
