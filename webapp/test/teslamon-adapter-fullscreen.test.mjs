import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {authorizePlaybackToolCall, validatePlaybackToolCallArgs} from '../src/lib/teslamon-gemini-live.js';
import {createGeminiOwnerPlaybackRouter} from '../public/teslamon-gemini-playback.js';
import {createTeslaMonLocalPlayer} from '../public/teslamon-local-player.js';

// Run the actual browser adapter, rather than a mock facade. This caught the
// missing fullscreen branch despite existing local-player unit tests passing.
const source=fs.readFileSync(new URL('../public/ai-media-agent-adapter.js',import.meta.url),'utf8');
function setup({hostname='stream.ameshalex.com',control=true,searchData={items:[{id:'ESABTN4VtrA',title:'Newest'}]},
  search=async()=>searchData}={}){
  let mode='none';
  const calls=[],requests=[];
  const screen={classList:{contains:name=>name==='playing'}};
  const context={
    location:{hostname,search:''},URLSearchParams,performance:{now:()=>0},
    document:{querySelector:selector=>selector==='#screen'?screen:null},
    activeCompat:null,replayFn:null,state:{},streamAttempt:0,mediaSelectionEpoch:0,playbackPaused:false,
    getStreamCurrentTime:()=>0,streamSeek:{duration:0},
    api:{get:async url=>{requests.push(url);return search(url);}},
  };
  if(control)context.YTStreamerTeslaMonFullscreen={
    kind:()=>mode,
    enter:()=>{calls.push('enter');mode='in_page';return Promise.resolve();},
    exit:()=>{calls.push('exit');mode='none';return Promise.resolve();}
  };
  vm.createContext(context);
  vm.runInContext(source,context,{filename:'ai-media-agent-adapter.js'});
  return {context,calls,requests,get mode(){return mode},
    player:createTeslaMonLocalPlayer({getPlayer:()=>context.YTStreamerMediaAgent})};
}

test('pet Fullscreen directly enters existing player, then reports in-page state',async()=>{
  const {player,calls}=setup();
  const pending=player.run({tool:'request_fullscreen',args:{}});
  assert.deepEqual(calls,['enter'],'fullscreen starts synchronously within the click gesture');
  const result=await pending;
  assert.equal(result.status,'observed');
  assert.equal(result.fullscreenMode,'in_page');
});

test('pet Exit fullscreen uses existing player and reports none',async()=>{
  const {player,calls}=setup();
  await player.run({tool:'request_fullscreen',args:{}});
  const result=await player.run({tool:'exit_fullscreen',args:{}});
  assert.deepEqual(calls,['enter','exit']);
  assert.equal(result.status,'observed');
  assert.equal(result.fullscreenMode,'none');
});

test('fullscreen controls do not wait for an in-progress asynchronous resume',async()=>{
  const x=setup();
  let release;
  x.context.replayFn=()=>{};
  x.context.resumePlayback=()=>new Promise(resolve=>{release=resolve});
  const resuming=x.context.YTStreamerMediaAgent.execute('resume',{});
  // The queued resume starts on the next microtask, but must not capture or
  // delay the trusted user activation of a separate fullscreen click.
  const fullscreen=x.context.YTStreamerMediaAgent.execute('request_fullscreen',{});
  assert.deepEqual(x.calls,['enter']);
  assert.equal((await fullscreen).status,'completed');
  await Promise.resolve();
  release();
  await resuming;
});

test('adapter returns unsupported rather than claiming fullscreen with no hook',async()=>{
  const x=setup({control:false});
  const response=await x.player.run({tool:'request_fullscreen',args:{}});
  assert.equal(response.status,'unsupported');
  assert.equal(x.context.YTStreamerMediaAgent.get_player_state().fullscreen_kind,'unknown');
});

test('native fullscreen permission denial is reported without a false success',async()=>{
  const x=setup();
  x.context.YTStreamerTeslaMonFullscreen.enter=()=>{
    throw Object.assign(new Error('blocked'),{name:'NotAllowedError'});
  };
  const response=await x.player.run({tool:'request_fullscreen',args:{}});
  assert.equal(response.status,'needs_user_gesture');
  assert.equal(x.context.YTStreamerMediaAgent.get_player_state().fullscreen_kind,'none');
});

test('adapter remains restricted to the authorized production host',()=>{
  const x=setup({hostname:'another.example'});
  assert.equal(x.context.YTStreamerMediaAgent,undefined);
  assert.equal(x.player.ready,false);
});

test('adapter uses shared search with explicit newest sort',async()=>{
  const x=setup();
  const newest=await x.context.YTStreamerMediaAgent.execute('search_media',{
    query:'MKBHD',sort:'newest',limit:8});
  assert.equal(newest.status,'completed');
  assert.equal(newest.result.results[0].media_id,'ESABTN4VtrA');
  assert.equal(x.requests[0],'/api/youtube/search?q=MKBHD&limit=8&sort=newest');
  await x.context.YTStreamerMediaAgent.execute('search_media',{query:'ordinary clip',limit:5});
  assert.equal(x.requests[1],'/api/youtube/search?q=ordinary%20clip&limit=5');
});

test('wake pause bypasses a pending resume and reasserts pause on late completion',async()=>{
  const x=setup();
  let release;
  x.context.replayFn=()=>{};
  x.context.pausePlayback=()=>{x.calls.push('pause');x.context.playbackPaused=true;};
  x.context.resumePlayback=()=>new Promise(resolve=>{release=()=>{
    x.context.playbackPaused=false;resolve();};});
  const resuming=x.context.YTStreamerMediaAgent.execute('resume',{});
  await Promise.resolve();
  assert.equal(typeof release,'function');
  const wake=await x.context.YTStreamerMediaAgent.execute('pause_for_voice',{});
  assert.equal(wake.status,'completed');
  assert.deepEqual(x.calls,['pause'],'pause runs before the unsettled resume settles');
  release();await resuming;
  assert.deepEqual(x.calls,['pause','pause'],'old resume cannot leave playback running');
});

test('old queued controls are fenced rather than firing after wake deadline',async()=>{
  const x=setup();
  let release;
  x.context.replayFn=()=>{};
  x.context.pausePlayback=()=>x.calls.push('pause');
  x.context.resumePlayback=()=>new Promise(resolve=>{release=resolve;});
  const resuming=x.context.YTStreamerMediaAgent.execute('resume',{});
  const stalePause=x.context.YTStreamerMediaAgent.execute('pause',{});
  await Promise.resolve();
  assert.equal((await x.context.YTStreamerMediaAgent.execute('pause_for_voice',{})).status,'completed');
  release();
  await resuming;
  assert.equal((await stalePause).status,'cancelled');
  assert.deepEqual(x.calls,['pause','pause'],'only priority pause and completion fence run');
});

test('wake pause bypasses a pending play, and late play cannot resume media',async()=>{
  const x=setup();
  let release;
  x.context.replayFn=()=>{};
  x.context.pausePlayback=()=>x.calls.push('pause');
  await x.context.YTStreamerMediaAgent.execute('search_media',{query:'latest MKBHD',limit:2});
  x.context.streamYoutubeSearchResult=()=>new Promise(resolve=>{release=resolve;});
  const playing=x.context.YTStreamerMediaAgent.execute('play_media',{media_id:'ESABTN4VtrA'});
  await Promise.resolve();
  const paused=await x.context.YTStreamerMediaAgent.execute('pause_for_voice',{});
  assert.equal(paused.status,'completed');
  assert.deepEqual(x.calls,['pause']);
  release();
  await playing;
  assert.deepEqual(x.calls,['pause','pause']);
});

async function runPlaybackFixture(ownerTranscript, args, searchData, search){
  const {player,requests}=setup({searchData,search});
  const router=createGeminiOwnerPlaybackRouter({
    isCurrentSession:request=>request.sessionId==='fixture',
    isPlaybackEnabled:()=>true,
    routeFullscreen:()=>{},
    routePreview:async (video,isCurrent)=>({
      ...await player.resolvePreview(video.intent,{isCurrent,playbackRevision:0}),searchOnly:video.searchOnly,
    }),
  });
  const auth=authorizePlaybackToolCall({
    parsedArgs:validatePlaybackToolCallArgs(args),ownerTranscript,turnAudioBytes:4,
  });
  if(!auth.ok)return {result:auth,requests};
  const {ok,...payload}=auth;
  const result=await router.handlePlaybackToolRequest({
    ...payload,callId:'lookup',turnId:'turn',sessionId:'fixture',
  });
  return {result,requests};
}

test('direct tool finds titles across punctuation, spacing and trailing descriptors',async()=>{
  for(const [phrase,query,title] of [
    ['Play Kalyana Raman Malayalam movie','Kalyanaraman Malayalam movie','Kalyanaraman (2002) | Full Movie'],
    ['Play Historias del Río, documental de naturaleza','Historias del Río, documental de naturaleza','Historias del Río | Estreno'],
    ['Play La-vie en rose version française','La vie en rose version française','La vie en rose (version française)'],
    ['Play 東京 タワー','東京タワー','東京タワー｜公式映像'],
    ['Play El viaje de Chihiro español','El viaje de Chihiro español','El viaje de Chihiro | Película completa'],
    ['Play नया हिंदी गाना','नया हिंदी गाना','नया हिंदी गाना Official'],
  ]){
    const {result,requests}=await runPlaybackFixture(phrase,{query},{items:[
      null,
      {id:'incorrect01',title:'Different video',channelTitle:'Fixture'},
      {id:'restricted1',title,availability:'private'},
      {id:'right000001',title,channelTitle:'Fixture'},
    ]});
    assert.equal(result.preview?.media_id,'right000001',phrase+' '+JSON.stringify(result));
    assert.equal(result.autoPlay,true,phrase);
    assert.equal(result.candidates.length,1,phrase);
    assert.equal(requests.length,1,phrase);
  }
});

test('direct tool keeps title ambiguity and search-only intent out of autoplay',async()=>{
  const items=[
    {id:'candidate01',title:'The Last Waltz | Original',channelTitle:'Studio A'},
    {id:'candidate02',title:'The Last Waltz | Performance',channelTitle:'Studio B'},
    {id:'invalid',title:'The Last Waltz',channelTitle:'Studio C'},
  ];
  const {result}=await runPlaybackFixture('Find The Last Waltz video',{query:'The Last Waltz'},{items});
  assert.equal(result.searchOnly,true);
  assert.equal(result.autoPlay,false);
  assert.equal(result.preview,null);
  assert.deepEqual(result.candidates.map(item=>item.media_id),['candidate01','candidate02']);
  const unrelated=await runPlaybackFixture('Play Blade Runner 2049',{query:'Blade Runner 2049'},{items:[
    {id:'candidate01',title:'Blade Runner | Original',channelTitle:'Studio A'},
  ]});
  assert.equal(unrelated.result.code,'preview_no_relevant_results');
  const excerpt=await runPlaybackFixture('Play Kalyana Raman Malayalam movie',
    {query:'Kalyana Raman Malayalam movie'},{items:[
      {id:'candidate01',title:'Kalyanaraman | Trailer',channelTitle:'Studio A'},
    ]});
  assert.equal(excerpt.result.code,'preview_no_relevant_results');
});

test('direct tool chooses the newest eligible upload by the requested creator',async()=>{
  for(const [spoken,query,creator,handle] of [
    ['M. K. B. H. D.', 'MKBHD', 'Marques Brownlee', '@mkbhd'],
    ['North Star Lab', 'NorthStar Lab', 'North-Star Lab', '@northstarlab'],
    ['Cocina de Ana', 'Cocina de Ana', 'Cocina de Ana', '@cocinadeana'],
    ['The Field Workshop', 'The Field Workshop', 'The Field Workshop', '@fieldworkshop'],
  ]){
    const {result,requests}=await runPlaybackFixture('Play the latest video from '+spoken,
      {query,sort:'newest'},{newestFirst:true,items:[
        {id:'older000001',title:'Earlier',channelTitle:creator,channelHandle:handle,publishedAt:'2025-02-01'},
        {id:'offtopic001',title:query+' newest upload',channelTitle:'Clips and Reactions',publishedAt:'2026-12-05'},
        {id:'upcoming001',title:'Future release',channelTitle:creator,isUpcoming:true,publishedAt:'2026-12-05'},
        {id:'newer000001',title:'New release',channelTitle:creator,channelHandle:handle,publishedAt:'2025-12-03'},
      ]});
    assert.equal(result.preview?.media_id,'newer000001',spoken);
    assert.deepEqual(result.candidates.map(item=>item.media_id),['newer000001','older000001'],spoken);
    assert.deepEqual(requests,[`/api/youtube/search?q=${encodeURIComponent(query)}&limit=8&sort=newest`]);
  }
});

test('a topical latest request uses one extractor search and returns only relevant choices',async()=>{
  const query='ceramic glaze review';
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'aura-search-fixture-'));
  const executable=path.join(root,'yt-dlp');
  const priorPath=process.env.YTDLP_PATH;
  const priorFallback=process.env.YTDLP_FALLBACK_PATH;
  process.env.YTDLP_PATH=executable;
  process.env.YTDLP_FALLBACK_PATH='';
  try{
    const entries=[
      {id:'distractor1',title:'How to repair a kiln',channel:'Glaze Lab',upload_date:'20261208'},
      {id:'undated0001',title:'Ceramic glaze review',channel:'Pottery Workshop'},
      {id:'earlier0001',title:'Ceramic glaze review: satin',channel:'Glaze Lab',upload_date:'20261001'},
      {id:'restricted1',title:'Ceramic glaze review',channel:'Glaze Lab',availability:'private'},
      {id:'invalid',title:'Ceramic glaze review',channel:'Glaze Lab'},
      {id:'recent00001',title:'Ceramic glaze review: gloss',channel:'Glaze Lab',upload_date:'20261201'},
    ];
    fs.writeFileSync(executable,`#!${process.execPath}
if (process.argv.at(-1) !== ${JSON.stringify('ytsearch20:'+query)}) process.exit(1);
console.log(JSON.stringify(${JSON.stringify({entries})}));
`,{mode:0o755});
    const {searchVideos}=await import('../src/lib/ytdlp.js');
    const {result,requests}=await runPlaybackFixture('Play latest '+query,{query},undefined,async url=>{
      const params=new URL(url,'http://fixture.test').searchParams;
      const data=await searchVideos(params.get('q'),{sort:params.get('sort'),limit:params.get('limit')});
      assert.equal(data.newestFirst,undefined);
      return data;
    });
    assert.deepEqual(requests,[`/api/youtube/search?q=${encodeURIComponent(query)}&limit=8&sort=newest`]);
    assert.equal(result.status,'resolved');
    assert.equal(result.searchOnly,false);
    assert.equal(result.autoPlay,false);
    assert.equal(result.preview,null);
    assert.deepEqual(result.candidates.map(item=>item.media_id),['recent00001','earlier0001','undated0001']);
  }finally{
    if(priorPath===undefined)delete process.env.YTDLP_PATH;
    else process.env.YTDLP_PATH=priorPath;
    if(priorFallback===undefined)delete process.env.YTDLP_FALLBACK_PATH;
    else process.env.YTDLP_FALLBACK_PATH=priorFallback;
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('direct tool rejects substitutions, injected recency and malformed initials or domains',async()=>{
  for(const [owner,args] of [
    ['Play the latest video from North Star Lab',{query:'North Star',sort:'newest'}],
    ['Play the latest video from Cocina de Ana',{query:'Cocina de Ana español',sort:'newest'}],
    ['Play North Star Lab',{query:'North Star Lab',sort:'newest'}],
    ['Play Blade Runner 2049',{query:'Blade Runner'}],
    ['Play 東京タワー',{query:'Paris, Texas'}],
    ['Play La vie en rose',{query:'東京タワー'}],
    ['Play The Last Waltz',{query:'The Last Waltz a.b.example'}],
    ['Play the latest video from A. B. C.example',{query:'ABC',sort:'newest'}],
  ]){
    const {result,requests}=await runPlaybackFixture(owner,args,{items:[]});
    assert.equal(result.ok,false,owner);
    assert.deepEqual(requests,[]);
  }
});
