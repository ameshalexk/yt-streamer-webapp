// Isolated Chrome Aura/pet integration; no production auth, microphone or media.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {parseTeslaMonVideoUrl} from '../public/teslamon-video-url.js';
import {parseTeslaMonDeviceUrl} from '../public/teslamon-device-url.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../public');
let fixtureScenario='ha_done';
let fixtureCapabilitiesGate=null,releaseFixtureCapabilities=null;
const fixtureBootstrap=()=>{
  window.__fixturePlayback='idle';
  window.__fixtureRenderedFrames=0;
  window.__fixtureUrl=/^\/play/i.test(location.pathname);
  window.__fixtureUrlPlanRequests=0;
  window.__fixtureRouteRequests=0;
  window.__fixtureDevicePlans=0;
  window.__fixtureConfirmRequests=0;
  window.__fixtureSpeechText='turn on office lights';
  window.__fixturePlanFailure=false;
  window.__fixtureCalls={search:0,play:0,pause:0,resume:0,commands:0};
  window.__fixtureMicRequests=0;
  window.__fixtureAllowMic=false;
  window.__fixtureRecorderStarts=0;
  window.__fixtureRecorderStops=0;
  window.__fixturePlanResponses=0;
  window.__fixtureSearchRequests=0;
  window.__fixtureSearchResponses=0;
  window.__fixtureSearchGate=null;
  window.__fixtureSearchRelease=null;
  window.__fixtureSelectedMedia='';
  window.__fixtureRevision=1;
  window.__fixturePlanRequests=0;
  window.__fixtureCapabilitiesRequests=0;
  window.__fixtureCapabilitiesResponses=0;
  window.__fixtureKeyboardRequests=0;
  try{
    const keyboard=navigator.virtualKeyboard;
    if(keyboard&&typeof keyboard.show==='function'){
      const nativeShow=keyboard.show.bind(keyboard);
      keyboard.show=(...args)=>{window.__fixtureKeyboardRequests++;return nativeShow(...args);};
    }
  }catch{}
  window.AudioContext=class FixtureAudioContext{
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    createAnalyser(){return {fftSize:0,connect(){},disconnect(){},getFloatTimeDomainData(frame){frame.fill(0);}};}
    resume(){return Promise.resolve();}close(){return Promise.resolve();}
  };
  if(!window.AudioWorkletNode)window.AudioWorkletNode=function(){};
  class FixtureMediaRecorder extends EventTarget{
    constructor(_stream,options={}){super();this.mimeType=options.mimeType||'audio/webm;codecs=opus';this.state='inactive';}
    static isTypeSupported(type){return type.startsWith('audio/webm');}
    start(){this.state='recording';window.__fixtureRecorderStarts++;}
    stop(){if(this.state==='inactive')return;
      const data=new Event('dataavailable');Object.defineProperty(data,'data',{value:new Blob(['fixture-command'],{type:this.mimeType})});
      this.dispatchEvent(data);this.state='inactive';window.__fixtureRecorderStops++;this.dispatchEvent(new Event('stop'));}
  }
  // A non-empty, supported chunk lets the normal bounded capture controller
  // and STT/planner path run without opening a real device.
  window.MediaRecorder=FixtureMediaRecorder;
  if(!window.Worker)window.Worker=function(){};
  window.YTStreamerMediaAgent={
    execute:async(action,args={},options={})=>{
      if(['pause_for_voice','pause_media','resume_media','stop_media','play_media'].includes(action))window.__fixtureCalls.commands++;
      if(action==='pause_for_voice'){window.__fixtureCalls.pause++;window.__fixturePlayback='paused';return {status:'completed'};}
      if(action==='get_player_state')return {status:'completed',state:{playback_phase:window.__fixturePlayback,fullscreen_kind:'none',media_id:window.__fixtureSelectedMedia||'abcdefghijk',current_time:0}};
      if(action==='search_media'){
        window.__fixtureCalls.search++;window.__fixtureSearchRequests++;
        if(window.__fixtureSearchGate)await window.__fixtureSearchGate;
        window.__fixtureSearchResponses++;
        // Seed the newest upload ahead of an older MKBHD result and a newer
        // unrelated channel so source selection must honor creator plus feed order.
        return {status:'completed',result:{newestFirst:true,results:[
          {media_id:'newmkbhd001',title:'MKBHD Latest Phone Review',creator:'Marques Brownlee',creator_handle:'@mkbhd',published_at:'2026-12-03'},
          {media_id:'oldmkbhd001',title:'Older MKBHD Smartphone Review',creator:'MKBHD',published_at:'2025-01-01'},
          {media_id:'otherfeed01',title:'Newest technology news',creator:'Other Tech Channel',published_at:'2026-12-04'}
        ]}};
      }
      if(action==='play_media'){
        window.__fixtureCalls.play++;
        window.__fixturePlayback=options?.intentOwner==='preview'?(window.__fixturePreviewPhase||'playing'):'buffering';
        if(options?.intentOwner==='preview'&&window.__fixtureFullscreenTest&&window.__fixturePlayback==='playing')
          document.querySelector('#screen').classList.add('playing');
        window.__fixtureSelectedMedia=args.media_id||window.__fixtureSelectedMedia;
        window.__fixtureRevision++;
        window.dispatchEvent(new CustomEvent('yt-streamer:playback-intent',{detail:{revision:window.YTStreamerMediaAgent.get_playback_revision(),owner:options?.signal}}));
        return {status:'accepted'};
      }
      if(action==='resume_media'){window.__fixtureCalls.resume++;window.__fixturePlayback='playing';return {status:'accepted'};}
      if(action==='request_fullscreen')return {status:'unsupported'};
      return {status:'completed'};
    },
    get_player_state:()=>({playback_phase:window.__fixturePlayback,fullscreen_kind:'none',
      media_id:window.__fixtureSelectedMedia||'abcdefghijk',rendered_frames:window.__fixtureRenderedFrames,
      mode:window.__fixtureUrl?'buffered_mjpeg':'native'}),
    get_playback_revision:()=>window.__fixtureRevision,
  };
  navigator.mediaDevices.getUserMedia=async()=>{
    window.__fixtureMicRequests++;
    if(!window.__fixtureAllowMic)throw new Error('Fixture must not request microphone');
    const track={stop(){},getSettings(){return {deviceId:'fixture'};}};
    return {getTracks:()=>[track],getAudioTracks:()=>[track]};
  };
  const nativeFetch=window.fetch.bind(window);
  window.fetch=async(...args)=>{
    const url=typeof args[0]==='string'?args[0]:args[0]?.url||'';
    const isPlan=new URL(url,location.href).pathname==='/api/teslamon/plan';
    const isCapabilities=new URL(url,location.href).pathname==='/api/teslamon/capabilities';
    if(isPlan)window.__fixturePlanRequests++;
    if(new URL(url,location.href).pathname==='/api/teslamon/url-video-plan')window.__fixtureUrlPlanRequests++;
    if(new URL(url,location.href).pathname==='/api/teslamon/url-route')window.__fixtureRouteRequests++;
    if(['/api/teslamon/ha-plan','/api/teslamon/mac-plan'].includes(new URL(url,location.href).pathname))window.__fixtureDevicePlans++;
    if(['/api/teslamon/ha-confirm','/api/teslamon/mac-confirm'].includes(new URL(url,location.href).pathname))window.__fixtureConfirmRequests++;
    if(isCapabilities)window.__fixtureCapabilitiesRequests++;
    if(isPlan&&window.__fixturePlanFailure)throw new Error('fixture planner network failure');
    const response=await nativeFetch(...args);
    if(isPlan)window.__fixturePlanResponses++;
    if(isCapabilities)window.__fixtureCapabilitiesResponses++;
    return response;
  };
};
const fixtureHiddenBootstrap=()=>{
  let hidden=true;
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
  Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>hidden?'hidden':'visible'});
  window.__fixtureSetHidden=value=>{hidden=Boolean(value);document.dispatchEvent(new Event('visibilitychange'));};
};
const fixtureBootstrapScript='<script>('+fixtureBootstrap.toString()+')();</script>';
const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript',
  '.css':'text/css','.svg':'image/svg+xml','.json':'application/json','.wasm':'application/wasm'};
const fakeHandsFree=String.raw`
export function createTeslaMonHandsFree({onState,onAudio}={}){
  let enabled=false,state='off',invocation=0,activeController=null,suspended=false;
  const emit=update=>{state=update.state;globalThis.__fixtureWakeState=state;onState?.(update);};
  globalThis.__fixtureWakeState='off';
  globalThis.__auraWake=keyword=>{
    if(!enabled||state!=='listening')return;
    let selected=['hey_jarvis','alexa','hey_mycroft','hey_rhasspy'];
    try{const stored=JSON.parse(localStorage.getItem('ytStreamerTeslaMonWakePhrasesV1')||'null');if(Array.isArray(stored))selected=stored;}catch{}
    if(!selected.includes(keyword))return;
    globalThis.__fixturePlayback='paused';
    const invocationId=++invocation;
    emit({state:'preparing',keyword,invocationId,message:'Pausing before recording'});
    emit({state:'recording',keyword,invocationId,message:'Recording one command'});
  };
  // Test-only fresh accepted wake. Used solely to model B arriving while A's
  // already-dispatched planner request is pending; it never submits audio.
  globalThis.__auraNewInvocation=keyword=>{
    if(!enabled)return false;
    let selected=['hey_jarvis','alexa','hey_mycroft','hey_rhasspy'];
    try{const stored=JSON.parse(localStorage.getItem('ytStreamerTeslaMonWakePhrasesV1')||'null');if(Array.isArray(stored))selected=stored;}catch{}
    if(!selected.includes(keyword))return false;
    globalThis.__fixturePlayback='paused';
    const invocationId=++invocation;
    emit({state:'preparing',keyword,invocationId,message:'Fixture accepted a new wake'});
    emit({state:'recording',keyword,invocationId,message:'Fixture wake ready; no second command submitted'});
    return invocationId;
  };
  globalThis.__auraProcessing=()=>emit({state:'processing',invocationId:invocation,message:'Processing'});
  // Test-only bootstrap transitions exercise Aura's inline status while the
  // page is still resolving startup capabilities. No recorder or mic is used.
  globalThis.__auraStartupState=update=>emit(update);
  globalThis.__auraRecover=()=>{
    emit({state:'recovering',invocationId:invocation,message:'Pause failed'});
    emit({state:'cooldown',invocationId:invocation,message:'Pause timed out · rearming…'});
  };
  globalThis.__auraVoiceSubmit=async()=>{
    if(!enabled||state!=='recording')return false;
    const submittedInvocation=invocation;
    const controller=new AbortController();
    activeController=controller;
    globalThis.__fixturePendingVoice=null;
    emit({state:'processing',invocationId:submittedInvocation,message:'Transcribing'});
    try{await onAudio(new Blob(['fixture-command'],{type:'audio/webm'}),{
      signal:controller.signal,invocationId:submittedInvocation,
      isCurrent:()=>enabled&&!controller.signal.aborted,
    });}finally{
      if(activeController===controller)activeController=null;
      if(enabled){emit({state:'cooldown',invocationId:submittedInvocation,message:'Rearming'});
        emit({state:'listening',invocationId:submittedInvocation,message:'Wake ready'});}
    }
    return true;
  };
  globalThis.__auraStandby=()=>{
    emit({state:'cooldown',invocationId:invocation,message:'Rearming'});
    emit({state:'listening',invocationId:invocation,message:'Listening for a wake phrase'});
  };
  return {async waitForDetectorRelease(){},enable(){enabled=true;emit({state:'listening',message:'Waiting for wake phrase'});return Promise.resolve(true);},
    startCommand(){
      if(!enabled||state!=='listening')return false;
      globalThis.__fixtureStartupCaptures=(globalThis.__fixtureStartupCaptures||0)+1;
      const invocationId=++invocation;
      emit({state:'preparing',invocationId,message:'Startup voice command ready'});
      emit({state:'recording',invocationId,message:'Recording the first command without wake'});
      return true;
    },
    disable(){enabled=false;suspended=false;activeController?.abort();activeController=null;emit({state:'off',message:'Off'});},
    suspend(){if(!enabled||state!=='listening')return false;suspended=true;return true;},
    resume(){if(suspended){suspended=false;return true;}return false;},
    get enabled(){return enabled;},get suspended(){return suspended;},get state(){return state;}};
}
`;
const fakeLocalStt=String.raw`
export function createTeslaMonLocalStt({modelId}={}){
  let selectedModelId=modelId||'whisper-tiny.en';
  return {getState(){return {selectedModelId,selectedModel:{label:'Tiny English'},loaded:true};},
    async transcribe(_blob,{signal,onPhase}={}){
      onPhase?.({phase:'transcribing',message:'Fake local transcription'});
      await Promise.resolve();
      if(signal?.aborted)throw new DOMException('Cancelled','AbortError');
      return {text:globalThis.__fixtureSpeechText??'turn on office lights'};
    },
    async setModel(value){selectedModelId=value;},cancelPending(){},dispose(){}};
}
`;
const server=http.createServer(async(req,res)=>{
  const requestUrl=new URL(req.url,'http://127.0.0.1');
  const pathname=requestUrl.pathname;
  if(pathname==='/__fixture/config'&&req.method==='POST'){
    let body='';for await(const chunk of req)body+=chunk;
    try{fixtureScenario=JSON.parse(body).scenario||'ha_done';}catch{fixtureScenario='ha_done';}
    if(fixtureScenario==='slow_capabilities')
      fixtureCapabilitiesGate=new Promise(resolve=>{releaseFixtureCapabilities=resolve;});
    else{fixtureCapabilitiesGate=null;releaseFixtureCapabilities=null;}
    res.writeHead(204);res.end();return;
  }
  if(pathname==='/__fixture/release-capabilities'){
    releaseFixtureCapabilities?.();releaseFixtureCapabilities=null;
    res.writeHead(204);res.end();return;
  }
  if(pathname==='/__fixture'){
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aura fixture controls</title>
      <style>body{font:16px system-ui;margin:16px}button{min-height:48px;margin:4px;padding:8px 14px}iframe{width:100%;height:75vh;border:1px solid #888}</style>
      <h1>Aura browser fixture</h1><p>Test-only controls. The framed page uses synthetic STT, media and planner responses; no microphone, HA or real playback.</p>
      <button data-action="mic">mockmicon</button><button data-action="wake">mockwake</button><button data-action="voice">mockvoice</button><button data-action="playing">mockplaying</button>
      <button data-action="search">mocksearch</button><button data-action="ha">mockha</button><button data-action="error">mockerror</button><button data-action="uncertain">mockuncertain</button>
      <button data-action="nospeech">mocknospeech</button><button data-action="cooldown">mockcooldown</button><button data-action="dismiss">mockdismiss</button>
      <output id="fixture-state" aria-live="polite">Waiting for the isolated app…</output>
      <iframe title="TeslaMon Aura fixture" src="/?ui=${requestUrl.searchParams.get('ui')==='new'?'new':'classic'}&fixture=1"></iframe>
      <script>const frame=document.querySelector('iframe');let scenario='ha_done';
      const set=async value=>{scenario=value;await fetch('/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scenario:value})});};
      document.querySelectorAll('button').forEach(button=>button.onclick=async()=>{const w=frame.contentWindow;
        switch(button.dataset.action){case 'mic':w.document.querySelector('#tmWakeToggle')?.click();break;case 'wake':w.__auraWake('hey_jarvis');break;case 'voice':w.__fixtureSpeechText=scenario==='no_speech'?'':'play a video';w.__fixturePendingVoice=w.__auraVoiceSubmit();break;
        case 'playing':w.__fixturePlayback='playing';break;case 'search':await set('search_play');break;case 'ha':await set('ha_done');break;case 'error':await set('error');break;
        case 'uncertain':await set('uncertain');break;case 'nospeech':await set('no_speech');break;case 'cooldown':w.__auraStandby();break;case 'dismiss':w.document.querySelector('#tmAura')?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));break;}
      });
      setInterval(()=>{try{const w=frame.contentWindow,d=w.document,a=d.querySelector('#tmAura'),rect=a?.getBoundingClientRect();
        document.querySelector('#fixture-state').textContent=['Aura visible: '+Boolean(a&&!a.hidden&&rect?.width>0),
          'phase: '+(a?.dataset.phase||'closed'),'status: '+(d.querySelector('#tmState')?.textContent||'loading'),
          'wake: '+(d.querySelector('#tmWakeState')?.textContent||'loading'),'playback: '+(w.__fixturePlayback||'idle'),
          'search/play: '+(w.__fixtureCalls?.search||0)+'/'+(w.__fixtureCalls?.play||0),'mic requests: '+(w.__fixtureMicRequests||0)].join(' · ');
      }catch{}} ,250);</script>`);return;
  }
  if(pathname==='/teslamon-handsfree.js'){
    res.writeHead(200,{'content-type':'text/javascript'});res.end(fakeHandsFree);return;
  }
  if(pathname==='/teslamon-local-stt.js'){
    res.writeHead(200,{'content-type':'text/javascript'});res.end(fakeLocalStt);return;
  }
  if(pathname.startsWith('/api/')){
    res.writeHead(200,{'content-type':'application/json'});
    const payload=pathname==='/api/teslamon/capabilities'?{codexAvailable:true,localTranscription:true}:
      pathname==='/api/teslamon/url-route'?
        (fixtureScenario==='url_limit'?{status:'unavailable',code:'codex_usage_limit'}:
        fixtureScenario==='url_light'?{status:'ok',route:'ha',text:'turn on game room lights'}:
        fixtureScenario==='url_mac'?{status:'ok',route:'mac',text:'open Safari'}:
        fixtureScenario==='url_answer'?{status:'ok',route:'answer',message:'Two plus two is four.'}:
        fixtureScenario==='url_unsupported'?{status:'unsupported',route:'unsupported',message:'Tesla is not yet connected to this URL router.'}:
        {status:'ok',route:'video',text:'play fixture video'}):
      pathname==='/api/teslamon/url-video-plan'?
        (fixtureScenario==='url_pause'?{status:'ok',tool:'pause',args:{}}:
          {status:'ok',tool:'search_and_play',args:{query:'fixture video'}}):
      pathname==='/api/teslamon/ha-plan'?
        {status:'ok',message:'Turn on game room lights — completed'}:
      pathname==='/api/teslamon/mac-plan'?
        {status:'confirm_required',id:'a'.repeat(48),message:'Open Safari?'}:
      pathname==='/api/teslamon/ha-confirm'||pathname==='/api/teslamon/mac-confirm'?
        {status:'ok',message:'Confirmed action complete'}:
      pathname==='/api/teslamon/plan'?(['search_play','slow_play'].includes(fixtureScenario)?{status:'ok',tool:'search_and_play',args:{query:'fixture video'}}:
        ['error','slow_error'].includes(fixtureScenario)?{status:'failed',code:'codex_unavailable'}:
        fixtureScenario==='unsupported_voice'?{status:'unsupported',code:'unsupported_voice_command'}:
        fixtureScenario==='uncertain'?{status:'uncertain',code:'invalid_codex_reply'}:
        fixtureScenario==='slow_ha'?{status:'ha_done',action:'light_checked'}:
        fixtureScenario==='no_speech'?{status:'failed',code:'no_speech_detected'}:{status:'ha_done',action:'light_checked'}):
      pathname==='/api/teslamon/select-candidate'?{status:'selected',index:0}:
      pathname==='/api/playlists'?[]:{ok:true,items:[]};
    const respond=()=>res.end(JSON.stringify(payload));
    if(pathname==='/api/teslamon/capabilities'&&fixtureScenario==='slow_capabilities'){
      await fixtureCapabilitiesGate;respond();
    }
    else if(pathname==='/api/teslamon/plan'&&fixtureScenario.startsWith('slow_'))setTimeout(respond,1800);
    else respond();
    return;
  }
  // Mirror production SPA fallback for eligible video commands. Ordinary
  // routes and assets are never interpreted as Codex requests.
  const urlCommand=parseTeslaMonVideoUrl(pathname);
  const deviceCommand=parseTeslaMonDeviceUrl(pathname);
  const target=path.resolve(root,decodeURIComponent(pathname==='/'||urlCommand||deviceCommand?'index.html':pathname.slice(1)));
  if(!target.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}
  try{
    let bytes=await fs.readFile(target);
    if((pathname==='/'||pathname==='/index.html'||urlCommand||deviceCommand)&&requestUrl.searchParams.get('fixture')==='1')
      bytes=Buffer.from(bytes.toString('utf8').replace('</head>',fixtureBootstrapScript+'</head>'));
    if(pathname==='/teslamon-pet.js')bytes=Buffer.from(bytes.toString('utf8').replace(
      "['stream.ameshalex.com','teslamon-stage.ameshalex.com'].includes(location.hostname)&&location.protocol==='https:'",
      "['stream.ameshalex.com','teslamon-stage.ameshalex.com','127.0.0.1'].includes(location.hostname)&&['https:','http:'].includes(location.protocol)"
    ));
    res.writeHead(200,{'content-type':mime[path.extname(target)]||'application/octet-stream'});
    res.end(bytes);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
if(process.env.TESLAMON_AURA_FIXTURE_ONLY==='1'){
  console.log('Aura test fixture ready at '+origin+'/__fixture');
  await new Promise(resolve=>{
    const stop=()=>server.close(()=>resolve());
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
  });
  process.exit(0);
}
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless:true,args:['--no-first-run','--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--use-fake-ui-for-media-stream']});
const viewports=process.env.TESLAMON_AURA_FAST==='1'?[[390,844]]:[[320,568],[375,667],[390,844],[430,932],[768,1024],[844,390],[1280,800],[1920,1080]];
const results=[],errors=[];
try{
  // URL command must show the original request, survive Mic Off and buffering,
  // and close only once the selected media has ADVANCING rendered frames.
  for(const [urlPath,expected] of [
    ['/play%20Kalyanraman%20Malayalam','play Kalyanraman Malayalam'],
    ['/play%20%E0%B4%AE%E0%B4%B2%E0%B4%AF%E0%B4%BE%E0%B4%B3%E0%B4%82','play മലയാളം'],
    ['/play%2520MKBHD%2520greatest%2520video','play MKBHD greatest video'],
    ['/play+MKBHD+50%25+video','play MKBHD 50% video']
  ]){
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario:'url_play'})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push('url-preview '+urlPath+' '+error.message));
    const urlPosts=[];
    page.on('request',req=>{if(new URL(req.url()).pathname==='/api/teslamon/url-video-plan')urlPosts.push({method:req.method(),body:req.postData()});});
    // Bootstrap is already injected by the fixture HTML; avoid double-wrapping fetch.
    await page.goto(origin+urlPath+'?fixture=1',{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'visible',timeout:5000});
    await page.locator('#tmAuraTranscript').waitFor({state:'visible',timeout:5000});
    assert.equal(await page.locator('#tmAuraTranscript').textContent(),expected);
    assert.equal(await page.evaluate(()=>location.pathname),'/','command path cleared after capture');
    await page.waitForFunction(()=>window.__fixtureCalls.play===1,null,{timeout:7000});
    assert.equal(await page.locator('#tmAura').isVisible(),true,'overlay survives accepted stream buffering');
    assert.match(await page.locator('#tmAuraDetail').textContent(),/waiting for video frames/i);
    assert.equal(urlPosts.length,1,'exactly one video planner POST '+JSON.stringify(urlPosts));
    assert.equal(await page.evaluate(()=>window.__fixtureRouteRequests),1,'exactly one general URL routing POST');
    assert.equal(await page.evaluate(()=>window.__fixturePlanRequests),0,'normal planner not used');
    assert.equal(await page.evaluate(()=>window.__fixtureMicRequests),0,'URL navigation does not request microphone');
    // An optimistic playing flag alone does not establish video frames.
    await page.evaluate(()=>{window.__fixturePlayback='playing';window.__fixtureRenderedFrames=0;});
    await page.waitForTimeout(1150);
    assert.equal(await page.locator('#tmAura').isVisible(),true,'playing without frames cannot dismiss Aura');
    // Transition from 0 to a newly rendered frame confirms real playback.
    await page.evaluate(()=>window.__fixtureRenderedFrames=1);
    await page.locator('#tmAura').waitFor({state:'hidden',timeout:3000});
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),1,'frame observation never replays media');
    await context.close();
  }
  // A trusted general URL routes to one HA plan POST, with no click dialog
  // or separate confirm POST. Navigation is never a generic MCP call.
  {
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario:'url_light'})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    await page.goto(origin+'/turnonnthegameroomlights?fixture=1');
    await page.waitForFunction(()=>window.__fixtureDevicePlans===1);
    await page.waitForFunction(()=>document.querySelector('#tmAuraDetail')?.textContent.includes('completed'));
    assert.equal(await page.evaluate(()=>window.__fixtureRouteRequests),1);
    assert.equal(await page.evaluate(()=>window.__fixtureDevicePlans),1);
    assert.equal(await page.evaluate(()=>window.__fixtureConfirmRequests),0);
    assert.equal(await page.locator('#tmDeviceApproval').count(),0,'HA must never show approval dialog');
    assert.equal(await page.evaluate(()=>window.__fixtureUrlPlanRequests),0);
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),0);
    assert.equal(await page.evaluate(()=>location.pathname),'/', 'command pathname cleared');
    await page.reload();
    assert.equal(await page.evaluate(()=>window.__fixtureRouteRequests),0,'reload never replays the URL command');
    assert.equal(await page.evaluate(()=>window.__fixtureDevicePlans),0,'reload never re-executes HA');
    assert.equal(await page.locator('#tmDeviceApproval').count(),0);
    await context.close();
  }
  // Mac changes follow the same one-use human confirmation path.
  {
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario:'url_mac'})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);// Bootstrap is already injected by the fixture HTML; avoid double-wrapping fetch.
    await page.goto(origin+'/openSafari?fixture=1');
    await page.locator('#tmDeviceApproval').waitFor({state:'visible',timeout:7000});
    assert.equal(await page.evaluate(()=>window.__fixtureConfirmRequests),0);
    assert.match(await page.locator('#tmDeviceApproval').textContent(),/Open Safari/i);
    await page.getByRole('button',{name:'Cancel'}).click();
    assert.equal(await page.evaluate(()=>window.__fixtureConfirmRequests),0);
    await context.close();
  }
  // /ha/ uses the same hands-free HA path and bypasses generic routing.
  {
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario:'url_light'})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    await page.goto(origin+'/ha/turnonnthegameroomlights?fixture=1');
    await page.waitForFunction(()=>window.__fixtureDevicePlans===1);
    assert.equal(await page.evaluate(()=>window.__fixtureRouteRequests),0);
    assert.equal(await page.evaluate(()=>window.__fixtureDevicePlans),1);
    assert.equal(await page.evaluate(()=>window.__fixtureConfirmRequests),0);
    assert.equal(await page.locator('#tmDeviceApproval').count(),0);
    await context.close();
  }
  // Answer and unsupported requests remain in Aura and never trigger tools.
  for(const [scenario,command,detail] of [
    ['url_answer','whatis2plus2','Two plus two is four'],
    ['url_unsupported','whatsmyteslabattery','Tesla is not yet connected']
  ]){
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);// Bootstrap is already injected by the fixture HTML; avoid double-wrapping fetch.
    await page.goto(origin+'/'+command+'?fixture=1');
    await page.waitForFunction(()=>['complete','error'].includes(document.querySelector('#tmAura')?.dataset.phase));
    assert.match(await page.locator('#tmAuraDetail').textContent(),new RegExp(detail));
    assert.equal(await page.evaluate(()=>window.__fixtureDevicePlans),0);
    assert.equal(await page.evaluate(()=>window.__fixtureUrlPlanRequests),0);
    await context.close();
  }
  // A Codex usage-limit reply stays visible instead of collapsing into Mic Off.
  {
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario:'url_limit'})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    // Bootstrap is already injected by the fixture HTML; avoid double-wrapping fetch.
    await page.goto(origin+'/play%20Kalyanraman?fixture=1');
    await page.locator('#tmAura').waitFor({state:'visible'});
    await page.waitForFunction(()=>document.querySelector('#tmAura')?.dataset.phase==='error');
    assert.equal(await page.locator('#tmAuraTranscript').textContent(),'play Kalyanraman');
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),0);
    assert.equal(await page.locator('#tmAura').isVisible(),true);
    await context.close();
  }
  // First-visible startup regression: browsers can load a tab in the
  // background. Startup Aura should appear on its first foreground transition.
  {
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push('first-visible-hidden '+error.message));
    await page.addInitScript(fixtureBootstrap);
    await page.addInitScript(fixtureHiddenBootstrap);
    await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'attached'});
    await page.waitForFunction(()=>typeof window.__auraWake==='function');
    assert.equal(await page.locator('#tmAura').isHidden(),true,'hidden initial document defers startup Aura');
    await page.evaluate(()=>window.__fixtureSetHidden(false));
    await page.locator('#tmAura').waitFor({state:'visible',timeout:1500});
    await page.waitForFunction(()=>window.__fixtureCapabilitiesResponses>0);
    assert.equal(await page.evaluate(()=>window.__fixtureWakeState),'off','first foreground stays disarmed');
    assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'standby',
      'first foreground appearance opens Aura ready for a deliberate hold');
    assert.equal(await page.evaluate(()=>window.__fixtureStartupCaptures||0),0,
      'foreground startup does not capture audio automatically');
    await context.close();
  }
  // A playing player wins at the first foreground transition. Startup Aura
  // does not obscure the video and is not queued until playback later pauses.
  {
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push('first-visible-playing '+error.message));
    await page.addInitScript(fixtureBootstrap);
    await page.addInitScript(fixtureHiddenBootstrap);
    await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'attached'});
    await page.waitForFunction(()=>typeof window.__auraWake==='function');
    await page.evaluate(()=>{window.__fixturePlayback='playing';window.__fixtureSetHidden(false);});
    await page.waitForTimeout(450);
    assert.equal(await page.locator('#tmAura').isHidden(),true,'playing video remains unobscured on first visible');
    await page.evaluate(()=>{window.__fixturePlayback='paused';document.dispatchEvent(new Event('visibilitychange'));});
    await page.waitForTimeout(450);
    assert.equal(await page.locator('#tmAura').isHidden(),true,'startup is not deferred until playback pauses');
    await context.close();
  }
  // Preference changes after module initialization but before first visible
  // cancel the pending startup. Controls remain usable after saved Off.
  for(const preference of ['off','master-disabled']){
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    await page.addInitScript(fixtureBootstrap);
    await page.addInitScript(fixtureHiddenBootstrap);
    page.on('pageerror',error=>errors.push('first-visible-'+preference+' '+error.message));
    await page.goto(origin+'/?ui=new',{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'attached'});
    await page.waitForFunction(()=>typeof window.__auraWake==='function');
    await page.evaluate(preference=>{
      const key=preference==='off'?'ytStreamerTeslaMonAuraEnabledV1':'ytStreamerTeslaMonDisabledV1';
      const value=preference==='off'?'0':'1';
      localStorage.setItem(key,value);
      window.dispatchEvent(new StorageEvent('storage',{key,newValue:value}));
    },preference);
    await page.evaluate(()=>window.__fixtureSetHidden(false));
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#tmAura').isHidden(),true,preference+' before first visible remains closed');
    if(preference==='master-disabled'){
      await page.locator('#tmRestore').click();
      assert.equal(await page.locator('#tmRestore').isHidden(),true,'restore re-enables master-disabled TeslaMon');
    }
    await page.locator('#tmFace').click();
    await page.locator('#tmAuraPreview').waitFor({state:'attached'});
    assert.equal(await page.locator('#tmAuraPreview').isDisabled(),preference==='off',
      preference+' controls work after hidden startup');
    if(preference==='off'){
      await page.locator('#tmAuraToggle').check();
      assert.equal(await page.locator('#tmAuraToggle').isChecked(),true,'saved Off can be turned on after initialization');
    }
    assert.equal(await page.locator('#tmAura').isHidden(),true,preference+' control use does not auto-open Aura');
    await context.close();
  }
  // Once first-visible startup opened and was dismissed, visibility cycles and
  // delayed capabilities cannot resurrect it.
  {
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scenario:'slow_capabilities'})});
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push('first-visible-dismissal '+error.message));
    await page.addInitScript(fixtureBootstrap);
    await page.addInitScript(fixtureHiddenBootstrap);
    await page.goto(origin+'/?ui=new',{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'attached'});
    await page.evaluate(()=>window.__fixtureSetHidden(false));
    await page.locator('#tmAura').waitFor({state:'visible',timeout:1500});
    await page.waitForFunction(()=>window.__fixtureCapabilitiesRequests>0&&window.__fixtureCapabilitiesResponses===0,null,{timeout:5000});
    await page.locator('#tmAura').press('Escape');
    await page.locator('#tmAura').waitFor({state:'hidden'});
    await page.evaluate(()=>{window.__fixtureSetHidden(true);window.__fixtureSetHidden(false);});
    await fetch(origin+'/__fixture/release-capabilities',{method:'POST'});
    await page.waitForFunction(()=>window.__fixtureCapabilitiesResponses>0,null,{timeout:5000});
    await page.evaluate(()=>{window.__fixtureSetHidden(true);window.__fixtureSetHidden(false);});
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#tmAura').isHidden(),true,'dismissal survives repeated visibility and late capabilities');
    await context.close();
  }
  // Aura hold and panel microphone keep the transcript visible before a
  // gated local search and offer the newest seeded MKBHD feed item.
  for(const [ui,width,height] of (process.env.TESLAMON_AURA_FAST==='1'?
    [['classic',390,844]]:[['classic',390,844],['new',390,844],['new',1280,720]])){
    await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({scenario:'search_play'})});
    const context=await browser.newContext({viewport:{width,height},isMobile:width<600,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(ui+' startup transcript '+error.message));
    await page.addInitScript(fixtureBootstrap);
    await page.clock.install();
    await page.goto(origin+'/?ui='+ui,{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'visible'});
    await page.waitForFunction(()=>window.__fixtureCapabilitiesResponses>0);
    assert.equal(await page.evaluate(()=>window.__fixtureWakeState),'off','startup view does not auto-arm wake');
    assert.equal(await page.evaluate(()=>window.__fixtureStartupCaptures||0),0,
      'opening Aura does not start command capture');
    assert.equal(await page.evaluate(()=>window.__fixturePlanRequests),0,
      'opening Aura never submits a speculative Codex request');
    await page.evaluate(()=>{
      window.__fixtureAllowMic=true;window.__fixtureSpeechText='Can you play MKBHD latest videos?';
      window.__fixtureSearchGate=new Promise(resolve=>{window.__fixtureSearchRelease=resolve;});
    });
    await page.locator('#tmAura').focus();
    await page.keyboard.down('Space');await page.waitForTimeout(300);
    await page.waitForFunction(()=>window.__fixtureRecorderStarts===1,null,{timeout:4000});
    await page.keyboard.up('Space');
    await page.waitForFunction(()=>window.__fixtureSearchRequests===1,null,{timeout:8000});
    const auraPreview=page.locator('#tmAuraCommandPreview');
    await page.waitForFunction(()=>document.querySelector('#tmAuraCommandPreview .tmcp-transcript')?.textContent==='Can you play MKBHD latest videos?');
    assert.equal(await auraPreview.locator('.tmcp-title').textContent(),'','candidate remains gated until search resolves');
    assert.equal(await page.evaluate(()=>window.__fixturePlanRequests),0,'explicit video preview bypasses the Codex planner');
    await page.clock.pauseAt(await page.evaluate(()=>Date.now()+1000));
    await page.evaluate(()=>window.__fixtureSearchRelease());
    await page.waitForFunction(()=>document.querySelector('#tmAuraCommandPreview .tmcp-title')?.textContent==='MKBHD Latest Phone Review');
    assert.equal(await auraPreview.locator('.tmcp-creator').textContent(),'Marques Brownlee','newest MKBHD candidate selected');
    const candidate=auraPreview.locator('.tmcp-candidate');
    assert.equal(await candidate.evaluate(el=>getComputedStyle(el).animationName),'tmcp-offer-in');
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await candidate.evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.emulateMedia({reducedMotion:'no-preference'});
    await page.evaluate(()=>{window.__fixtureFullscreenTest=true;window.__fixturePreviewPhase='buffering';});
    await page.clock.runFor(4999);
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),0,'countdown stays pending at 4999ms');
    assert.match(await auraPreview.locator('.tmcp-countdown').textContent(),/1/);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement?.className),'tmcp-play');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>window.__fixtureCalls.play===1,null,{timeout:5000});
    assert.equal(await page.evaluate(()=>document.activeElement?.className),'tmcp-retry','Play now hands focus to Stop & retry while waiting');
    assert.equal(await page.evaluate(()=>window.__fixtureSelectedMedia),'newmkbhd001','Play now commits the newest candidate');
    await page.clock.runFor(1000);
    assert.equal(await page.evaluate(()=>window.YTStreamerTeslaMonFullscreen.kind()),'none','buffering must not expand a blank player');
    await page.evaluate(()=>{
      window.__fixturePreviewPhase=null;window.__fixturePlayback='playing';
      document.querySelector('#screen').classList.add('playing');
    });
    await page.clock.runFor(1000);
    await page.waitForFunction(()=>document.querySelector('#tmAura')?.hidden===true,null,{timeout:5000});
    assert.equal(await page.evaluate(()=>window.__fixtureWakeState),'off','manual hold does not arm passive wake');
    assert.equal(await page.evaluate(()=>window.__fixtureRecorderStarts),1,'one hold starts one recorder');
    assert.equal(await page.evaluate(()=>window.__fixtureRecorderStops),1,'release stops the recorder once');
    assert.equal(await page.evaluate(()=>window.__fixtureMicRequests),1,'Aura hold requests microphone once');
    assert.equal(await page.evaluate(()=>window.__fixturePlanRequests),0,'spoken preview does not call the planner');
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.search),1,'Aura hold performs one search');
    await page.waitForFunction(()=>window.YTStreamerTeslaMonFullscreen.kind()==='in_page');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'fullscreenBtn','playback hands keyboard focus to the exit control');
    const fullBounds=await page.locator('#screen').boundingBox();
    const visibleSize=await page.evaluate(()=>({width:innerWidth,height:innerHeight}));
    assert.ok(fullBounds&&fullBounds.width>=visibleSize.width-2&&fullBounds.height>=visibleSize.height-2,
      'the expanded screen fills the visible browser viewport');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>window.YTStreamerTeslaMonFullscreen.kind()==='none');

    // The panel path uses the same display and deadline. Its 2-second edit
    // grace leaves the transcript visible before the local lookup starts.
    await page.evaluate(()=>{window.__fixtureSearchGate=null;window.__fixtureSearchRelease=null;window.__fixtureSpeechText='Can you play MKBHD latest videos?';});
    await page.locator('#tmFace').click({force:true});
    const panelMic=page.locator('#tmMic');await panelMic.focus();
    await page.keyboard.down('Space');await page.clock.runFor(300);
    await page.waitForFunction(()=>window.__fixtureRecorderStarts===2,null,{timeout:4000});
    await page.keyboard.up('Space');
    await page.waitForFunction(()=>window.__fixtureRecorderStops===2,null,{timeout:4000});
    const panelPreview=page.locator('#tmPanelCommandPreview');
    await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview .tmcp-transcript')?.textContent==='Can you play MKBHD latest videos?');
    assert.equal(await page.evaluate(()=>window.__fixtureSearchRequests),1,'panel transcript is available during edit grace');
    await page.clock.runFor(2000);
    await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview .tmcp-title')?.textContent==='MKBHD Latest Phone Review');
    const playsBefore=await page.evaluate(()=>window.__fixtureCalls.play);
    await page.clock.runFor(4999);
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),playsBefore,'panel countdown stays pending at 4999ms');
    await page.clock.runFor(1);
    await page.waitForFunction(target=>window.__fixtureCalls.play===target,playsBefore+1,{timeout:5000});
    assert.equal(await page.evaluate(()=>window.__fixtureSelectedMedia),'newmkbhd001','panel deadline commits at 5000ms');
    assert.equal(await page.evaluate(()=>window.__fixtureSearchRequests),2,'panel performs one local lookup');
    await page.clock.runFor(1000);
    await page.waitForFunction(()=>window.YTStreamerTeslaMonFullscreen.kind()==='in_page');
    await page.locator('#fullscreenBtn').click();
    await page.waitForFunction(()=>window.YTStreamerTeslaMonFullscreen.kind()==='none');
    await page.locator('#tmFace').click();

    // Stop & retry starts exactly one recorder. A zero-energy fake analyzer
    // verifies silence returns to an actionable retry state without searching.
    await page.evaluate(()=>window.__fixtureSpeechText='Can you play MKBHD latest videos?');
    await panelMic.focus();await page.keyboard.down('Space');await page.clock.runFor(300);
    await page.waitForFunction(()=>window.__fixtureRecorderStarts===3,null,{timeout:4000});
    await page.keyboard.up('Space');
    await page.waitForFunction(()=>window.__fixtureRecorderStops===3,null,{timeout:4000});
    await page.clock.runFor(2000);
    await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview .tmcp-title')?.textContent==='MKBHD Latest Phone Review');
    await panelPreview.locator('.tmcp-retry').click({force:true});
    await page.waitForFunction(()=>window.__fixtureRecorderStarts===4,null,{timeout:4000});
    assert.equal(await page.evaluate(()=>window.__fixtureMicRequests),4,'Stop & retry starts one additional capture');
    await page.clock.runFor(3500);
    await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview')?.textContent.includes('No speech detected'),null,{timeout:5000});
    assert.equal(await page.evaluate(()=>window.__fixtureSearchRequests),3,'silence retry does not launch a search');
    await page.clock.runFor(2000);
    assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),playsBefore+1,'cancelled countdown never commits');
    assert.equal(await page.evaluate(()=>window.YTStreamerTeslaMonFullscreen.kind()),'none','cancelled offer never expands');

    // Keyboard activation of Other matches keeps focus on the first choice
    // in the panel, then hands focus to Stop & retry when selecting an alternate.
    await page.evaluate(()=>{window.__fixturePreviewPhase='buffering';window.__fixtureSpeechText='Can you play MKBHD latest videos?';});
    await panelMic.focus();await page.keyboard.down('Space');await page.clock.runFor(300);
    await page.waitForFunction(()=>window.__fixtureRecorderStarts===5,null,{timeout:4000});
    await page.keyboard.up('Space');
    await page.waitForFunction(()=>window.__fixtureRecorderStops===5,null,{timeout:4000});
    await page.clock.runFor(2000);
    await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview .tmcp-alternates')!==null);
    await panelPreview.locator('.tmcp-alternates').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelectorAll('#tmPanelCommandPreview .tmcp-choice').length===2);
    assert.deepEqual(await page.evaluate(()=>({
      isChoice:document.activeElement?.classList.contains('tmcp-choice'),
      inside:document.querySelector('#tmPanelCommandPreview')?.contains(document.activeElement),
      first:document.activeElement===document.querySelector('#tmPanelCommandPreview .tmcp-choice'),
    })),{isChoice:true,inside:true,first:true},'Other matches moves panel keyboard focus to the first video match');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement===document.querySelectorAll('#tmPanelCommandPreview .tmcp-choice')[1]),true,
      'Tab moves to the second alternate match');
    await page.keyboard.press('Enter');
    await page.waitForFunction(target=>window.__fixtureCalls.play===target,playsBefore+2,{timeout:5000});
    assert.equal(await page.evaluate(()=>window.__fixtureSelectedMedia),'oldmkbhd001','second alternate match commits');
    assert.equal(await page.evaluate(()=>document.activeElement?.className),'tmcp-retry','selecting a choice keeps focus on Stop & retry');
    await page.evaluate(()=>{
      window.__fixturePreviewPhase=null;window.__fixturePlayback='playing';
      document.querySelector('#screen').classList.add('playing');
    });
    await page.clock.runFor(1000);
    await page.waitForFunction(()=>window.YTStreamerTeslaMonFullscreen.kind()==='in_page');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'fullscreenBtn','alternate match playback hands focus to exit control');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>window.YTStreamerTeslaMonFullscreen.kind()==='none');
    console.log('PASS TeslaMon preview fullscreen handoff',ui,width+'x'+height);
    await context.close();
  }
  // Short single taps stay in the command-ready Aura; only the second quick
  // tap dismisses. Neither short tap opens the microphone.
  {
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);await page.addInitScript(fixtureBootstrap);
    await page.clock.install();
    await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
    const aura=page.locator('#tmAura');
    await aura.waitFor({state:'visible'});
    // Use native touch input while controlling the interval seen by the handler.
    await page.clock.pauseAt(await page.evaluate(()=>Date.now()+1000));
    const bounds=await aura.boundingBox();
    const tap=()=>page.touchscreen.tap(bounds.x+90,bounds.y+90);
    await tap();
    await page.clock.runFor(50);
    assert.equal(await aura.isVisible(),true,'one short tap leaves Aura open');
    assert.equal(await page.evaluate(()=>window.__fixtureMicRequests),0,'short tap does not request microphone');
    await page.evaluate(()=>document.querySelector('#tmAura').dispatchEvent(new PointerEvent('pointerdown',{
      bubbles:true,pointerId:99,isPrimary:true,pointerType:'touch',button:0,clientX:90,clientY:90})));
    await page.clock.runFor(300);
    await page.evaluate(()=>document.querySelector('#tmAura').dispatchEvent(new PointerEvent('pointerup',{
      bubbles:true,pointerId:99,isPrimary:true,pointerType:'touch',button:0,clientX:90,clientY:90})));
    assert.equal(await aura.isVisible(),true,'a second press held past threshold does not dismiss');
    assert.equal(await page.evaluate(()=>window.__fixtureRecorderStarts),0,'second press begun inside double-tap window does not capture');
    await page.clock.runFor(400);
    await tap();
    await page.clock.runFor(50);
    await tap();
    await page.clock.resume();
    await aura.waitFor({state:'hidden',timeout:1500});
    assert.equal(await page.evaluate(()=>window.__fixtureMicRequests),0,'double-tap dismissal remains microphone-free');
    await context.close();
  }
  // Cancelling an active hold tears down the capture without sending audio.
  {
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);await page.addInitScript(fixtureBootstrap);
    await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'visible'});
    await page.waitForFunction(()=>window.__fixtureCapabilitiesResponses>0);
    await page.evaluate(()=>{window.__fixtureAllowMic=true;document.querySelector('#tmAura').dispatchEvent(new PointerEvent('pointerdown',{
      bubbles:true,pointerId:101,isPrimary:true,pointerType:'touch',button:0,clientX:90,clientY:90}));});
    await page.waitForFunction(()=>window.__fixtureRecorderStarts===1,null,{timeout:4000});
    await page.waitForTimeout(300);
    await page.evaluate(()=>document.querySelector('#tmAura').dispatchEvent(new PointerEvent('pointercancel',{
      bubbles:true,pointerId:101,isPrimary:true,pointerType:'touch',button:0,clientX:90,clientY:90})));
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>window.__fixturePlanRequests),0,'pointer cancellation never submits a command');
    assert.equal(await page.evaluate(()=>window.__fixtureRecorderStops),1,'cancel stops and tears down the active recorder');
    assert.equal(await page.locator('#tmAura').isVisible(),true,'cancelled hold leaves Aura available');
    await context.close();
  }
  for(const [width,height] of viewports){
    for(const ui of (process.env.TESLAMON_AURA_FAST==='1'?['classic']:['classic','new'])){
      console.log('checking',ui,width,height);
      const context=await browser.newContext({viewport:{width,height},isMobile:width<900,hasTouch:true,
        reducedMotion:(width===390?'reduce':'no-preference')});
      const page=await context.newPage();page.setDefaultTimeout(12000);
      page.on('pageerror',error=>errors.push(ui+' '+width+' '+error.message));
      await page.addInitScript(fixtureBootstrap);
      const plans=[];
      page.on('request',req=>{if(new URL(req.url()).pathname==='/api/teslamon/plan')plans.push(req.postDataJSON());});
      await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scenario:'ha_done'})});
      await page.goto(origin+'/?ui='+ui,{waitUntil:'domcontentloaded'});
      await page.locator('#tmAuraToggle').waitFor({state:'attached'});
      await page.waitForFunction(()=>typeof window.__auraWake==='function');
      assert.equal(await page.locator('#tmAuraToggle').isChecked(),true);
      await page.locator('#tmAura').waitFor({state:'visible'});
      assert.equal(await page.evaluate(()=>window.__fixtureWakeState),'off','startup never arms the wake worker');
      const startupState=await page.evaluate(()=>({startupCaptures:window.__fixtureStartupCaptures||0,mic:window.__fixtureMicRequests,
        plans:window.__fixturePlanRequests,calls:{...window.__fixtureCalls},playback:window.__fixturePlayback,
        focused:document.activeElement?.id||'',focusIsEditable:!!document.activeElement?.matches('input,textarea,[contenteditable=true]'),
        keyboard:window.__fixtureKeyboardRequests||0}));
      assert.deepEqual({...startupState,focused:'',focusIsEditable:false},
        {startupCaptures:0,mic:0,plans:0,calls:{search:0,play:0,pause:0,resume:0,commands:0},playback:'idle',focused:'',focusIsEditable:false,keyboard:0},
        ui+' '+width+' startup waits for a deliberate hold without capturing or opening the keyboard');
      assert.equal(startupState.focusIsEditable,false,ui+' '+width+' startup must not focus an editable command control');
      assert.notEqual(startupState.focused,'tmText',ui+' '+width+' startup must not focus the command editor');
      const startupMeasure=await page.evaluate(()=>{
        const root=document.querySelector('#tmAura'),r=root.getBoundingClientRect();
        return {rect:{x:r.x,y:r.y,width:r.width,height:r.height},
          overflow:document.documentElement.scrollWidth-innerWidth,
          focus:document.activeElement?.id||'',titleInside:(()=>{const t=root.querySelector('.ta-title').getBoundingClientRect();return t.left>=-1&&t.right<=innerWidth+1;})(),
          captionInside:(()=>{const t=root.querySelector('.ta-caption').getBoundingClientRect();return t.left>=-1&&t.right<=innerWidth+1;})()};
      });
      assert.ok(Math.abs(startupMeasure.rect.x)<=1&&Math.abs(startupMeasure.rect.y)<=1);
      assert.ok(Math.abs(startupMeasure.rect.width-width)<=1&&Math.abs(startupMeasure.rect.height-height)<=1,
        ui+' '+width+' startup overlay is full viewport '+JSON.stringify(startupMeasure));
      assert.ok(startupMeasure.titleInside&&startupMeasure.captionInside&&startupMeasure.overflow<=2,
        ui+' '+width+' startup overlay layout '+JSON.stringify(startupMeasure));
      if(process.env.TESLAMON_AURA_SCREENSHOTS==='1'&&width===390&&ui==='new'){
        const destination=path.resolve(root,'../docs/teslamon-aura-completion-evidence-20261029/startup-390-new.png');
        await fs.mkdir(path.dirname(destination),{recursive:true});
        await page.screenshot({path:destination});
      }
      // Explicitly exit startup presentation before editing controls. Escape
      // must not turn the preference off or dispatch a planner command.
      await page.locator('#tmAura').press('Escape');
      await page.locator('#tmAura').waitFor({state:'hidden'});
      // Saved Off survives a fresh page load and stays closed.
      await page.locator('#tmFace').click();
      if(await page.locator('#tmWakeToggle').getAttribute('aria-pressed')==='true')
        await page.locator('#tmWakeToggle').click();
      assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'false');
      await page.locator('#tmAuraToggle').uncheck();
      await page.reload({waitUntil:'domcontentloaded'});
      await page.locator('#tmAuraToggle').waitFor({state:'attached'});
      await page.waitForFunction(()=>typeof window.__auraWake==='function');
      assert.equal(await page.locator('#tmAura').isHidden(),true,ui+' '+width+' saved Off stays closed after reload');
      await page.locator('#tmFace').click();
      const preview=page.locator('#tmAuraPreview');
      await preview.waitFor({state:'attached'});
      assert.equal(await preview.isDisabled(),true,'Preview is disabled while Aura preference is Off');
      assert.equal(await page.locator('#tmAura').isHidden(),true,'disabled Preview leaves Aura closed');
      await page.locator('#tmAuraToggle').check();
      await page.reload({waitUntil:'domcontentloaded'});
      await page.locator('#tmAuraToggle').waitFor({state:'attached'});
      await page.waitForFunction(()=>typeof window.__auraWake==='function');
      await page.locator('#tmAura').waitFor({state:'visible'});
      assert.equal(await page.locator('#tmAuraToggle').isChecked(),true,'saved On survives reload');
      await page.locator('#tmAura').press('Escape');
      await page.locator('#tmAura').waitFor({state:'hidden'});
      await page.locator('#tmFace').click();
      if(await page.locator('#tmWakeToggle').getAttribute('aria-pressed')==='true')
        await page.locator('#tmWakeToggle').click();
      assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'false');
      // Preview is a presentation-only manual path. It works with the mic off
      // over existing playback, and must not touch voice, planner, or media.
      await page.evaluate(()=>window.__fixturePlayback='playing');
      const previewBefore=await page.evaluate(()=>({mic:window.__fixtureMicRequests,
        plans:window.__fixturePlanRequests,calls:{...window.__fixtureCalls},playback:window.__fixturePlayback}));
      if(width===390&&ui==='new'){
        await page.screenshot({path:'/tmp/teslamon-aura-preview-panel-'+ui+'-'+width+'x'+height+'.jpg',type:'jpeg',quality:70});
      }
      await preview.click();
      await page.locator('#tmAura').waitFor({state:'visible'});
      assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'standby','Preview uses standby phase');
      assert.match(await page.locator('#tmAura').innerText(),/Preview · double-tap to dismiss/,
        'Preview announces how to dismiss');
      await page.waitForTimeout(450);
      assert.equal(await page.locator('#tmAura').isVisible(),true,'playing media does not auto-dismiss Preview');
      assert.equal(await page.evaluate(()=>window.__fixturePlayback),'playing','Preview preserves existing playback');
      assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'false','Preview works with mic Off');
      assert.notEqual(await page.evaluate(()=>document.activeElement?.id),'tmText','Preview never focuses command text');
      // The focused touch fixture exercises real taps. In the viewport matrix,
      // send both pointer pairs in the same browser turn and omit the synthetic
      // click so we also verify the delayed dismissal fallback.
      const previewStayedOpen=await page.locator('#tmAura').evaluate(root=>{
        const tap=pointerId=>{
          for(const type of ['pointerdown','pointerup'])
            root.dispatchEvent(new PointerEvent(type,{pointerId,isPrimary:true,pointerType:'touch',
              button:0,clientX:24,clientY:24,bubbles:true,cancelable:true}));
        };
        tap(121);
        const stayedOpen=!root.hidden;
        tap(122);
        return stayedOpen;
      });
      assert.equal(previewStayedOpen,true,'one short tap leaves Preview open');
      await page.locator('#tmAura').waitFor({state:'hidden',timeout:2000});
      if(await page.locator('#tmPanel').isHidden())await page.locator('#tmFace').click();
      await preview.click();
      await page.locator('#tmAura').waitFor({state:'visible'});
      await page.locator('#tmAura').press('Escape');
      assert.equal(await page.locator('#tmAura').isHidden(),true,'Escape closes Preview');
      // Aura is announced as a modal visual. Keyboard traversal must stay in
      // that surface so the next Escape still dismisses it and restores focus.
      await page.locator('#tmFace').click();
      await preview.click();
      await page.locator('#tmAura').waitFor({state:'visible'});
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('#tmAura').evaluate(root=>root.contains(document.activeElement)),true,
        'Tab must keep keyboard focus inside Aura');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.locator('#tmAura').evaluate(root=>root.contains(document.activeElement)),true,
        'Shift+Tab must keep keyboard focus inside Aura');
      await page.locator('#themeToggleBtn').evaluate(button=>button.focus());
      assert.equal(await page.locator('#tmAura').evaluate(root=>root.contains(document.activeElement)),true,
        'focus moved to the background returns to Aura');
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#tmAura').isHidden(),true,'Escape dismisses Aura after keyboard navigation');
      assert.equal(await page.evaluate(()=>document.activeElement?.id),'tmFace',
        'Escape returns focus to TeslaMon controls');
      const previewAfter=await page.evaluate(()=>({mic:window.__fixtureMicRequests,
        plans:window.__fixturePlanRequests,calls:{...window.__fixtureCalls},playback:window.__fixturePlayback}));
      assert.deepEqual(previewAfter,{...previewBefore},'Preview does not request mic, plan commands, or control media');
      if(await page.locator('#tmPanel').isHidden())await page.locator('#tmFace').click();
      await page.locator('#tmWakeToggle').click();
      assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'true');
      await page.evaluate(()=>window.__auraWake('unselected_fixture_phrase'));
      assert.equal(await page.locator('#tmAura').isHidden(),true,'unselected wake cannot open Aura');
      await preview.click();
      await page.locator('#tmAura').waitFor({state:'visible'});
      assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'standby','mic-enabled Preview remains manual standby');
      await page.evaluate(()=>window.__auraWake('hey_jarvis'));
      await page.locator('#tmAura').waitFor({state:'visible'});
      assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'listening','accepted wake takes ownership from Preview');
      assert.notEqual(await page.evaluate(()=>document.activeElement?.id),'tmText','wake takeover never focuses the command field');
      assert.equal(await page.evaluate(()=>window.__fixtureMicRequests),0,'fixture wake uses no browser microphone capture');
      const measure=await page.evaluate(()=>{
        const root=document.querySelector('#tmAura'),rect=root.getBoundingClientRect();
        const title=root.querySelector('.ta-title').getBoundingClientRect();
        const caption=root.querySelector('.ta-caption').getBoundingClientRect();
        return {rect:{x:rect.x,y:rect.y,width:rect.width,height:rect.height},
          titleInside:title.left>=-1&&title.right<=innerWidth+1,
          captionInside:caption.left>=-1&&caption.right<=innerWidth+1,
          overflow:document.documentElement.scrollWidth-innerWidth,
          reducedMotion:getComputedStyle(root.querySelector('.ta-orb')).animationName};
      });
      assert.ok(Math.abs(measure.rect.x)<=1&&Math.abs(measure.rect.y)<=1);
      assert.ok(Math.abs(measure.rect.width-width)<=1&&Math.abs(measure.rect.height-height)<=1);
      assert.ok(measure.titleInside&&measure.captionInside,ui+' '+width+' text clipped');
      assert.ok(measure.overflow<=2,ui+' '+width+' horizontal overflow '+measure.overflow);
      // Only a selected wake phrase enters Aura; a rejected phrase does not.
      assert.equal(await page.locator('#tmAura .ta-title').innerText(),'I am listening');
      assert.equal(await page.locator('#tmAura .ta-hint').innerText(),'What would you like me to do?');
      assert.equal(await page.locator('#tmAura .ta-header, #tmAura .ta-footer, #tmAura .ta-transcript').count(),0);
      if(width===390)assert.equal(measure.reducedMotion,'none');
      if(process.env.TESLAMON_AURA_SCREENSHOTS==='1'){
        await page.screenshot({path:'/tmp/teslamon-aura-'+ui+'-'+width+'x'+height+'.jpg',type:'jpeg',quality:60});
      }
      await page.locator('#tmAura').press('Escape');
      assert.equal(await page.locator('#tmAura').isHidden(),true);
      await page.evaluate(()=>window.__auraStandby());
      assert.equal(await page.locator('#tmAura').isHidden(),true,'standby cannot reopen a dismissed takeover');
      if(await page.locator('#tmPanel').isHidden())await page.locator('#tmFace').click();
      const controls=await page.evaluate(()=>{
        const wake=document.querySelector('#tmWakeToggle')?.getBoundingClientRect();
        const toggle=document.querySelector('#tmAuraToggle')?.closest('label')?.getBoundingClientRect();
        const preview=document.querySelector('#tmAuraPreview')?.getBoundingClientRect();
        if(!wake||!toggle||!preview)return {missing:true,html:document.body.innerHTML.slice(0,200)};
        return {wakeWidth:wake.width,wakeHeight:wake.height,toggleHeight:toggle.height,
          previewWidth:preview.width,previewHeight:preview.height,
          previewInside:preview.left>=-1&&preview.right<=innerWidth+1};
      });
      assert.ok(!controls.missing,ui+' '+width+' controls missing '+JSON.stringify(controls));
      assert.ok(Math.min(controls.wakeWidth,controls.wakeHeight,controls.toggleHeight,controls.previewWidth,controls.previewHeight)>=44,
        ui+' '+width+' control <44px '+JSON.stringify(controls));
      assert.ok(controls.previewInside,ui+' '+width+' Preview button out of bounds '+JSON.stringify(controls));
      // Storage change from another tab updates preference without opening here.
      await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{
        key:'ytStreamerTeslaMonAuraEnabledV1',newValue:'1'})));
      assert.equal(await page.locator('#tmAura').isHidden(),true);
      // A later selected wake reopens after presentation-only dismissal.
      await page.evaluate(()=>window.__auraWake('hey_jarvis'));
      await page.locator('#tmAura').waitFor({state:'visible'});
      assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'listening');
      await page.evaluate(()=>window.__auraProcessing());
      assert.equal(await page.locator('#tmAura').isVisible(),true,'Aura stays during request processing');
      await page.locator('#tmAura').press('Escape');
      assert.equal(await page.locator('#tmAura').isHidden(),true,'Escape is presentation only');
      await page.evaluate(()=>window.__auraStandby());
      assert.equal(await page.locator('#tmAura').isHidden(),true,'late event cannot reopen dismissed Aura');
      // Voice-origin typed fallback still dispatches once after visual dismissal.
      await page.evaluate(()=>{
        const input=document.querySelector('#tmText');
        input.value='turn on the kitchen lights';
        input.dispatchEvent(new Event('input',{bubbles:true}));
      });
      await page.waitForFunction(()=>document.querySelector('#tmState')?.textContent?.includes('Home Assistant light'),null,{timeout:7000});
      assert.equal(plans.length,1,'one command after dismiss');
      if(width===390&&ui==='classic'){
        const scenario=async value=>page.evaluate(async value=>{
          await fetch('/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scenario:value})});
          window.__fixturePlanFailure=value==='network_error';
        },value);
        const submitVoice=async text=>page.evaluate(async text=>{
          window.__fixtureSpeechText=text;
          if(window.__fixtureWakeState!=='listening')throw new Error('Fixture voice case started before wake rearmed: '+window.__fixtureWakeState);
          window.__auraWake('hey_jarvis');
          window.__fixturePendingVoice=window.__auraVoiceSubmit();
          return true;
        },text);
        const waitForVoiceReady=async()=>{
          await page.evaluate(()=>window.__fixturePendingVoice);
          await page.waitForFunction(()=>window.__fixtureWakeState==='listening',null,{timeout:5000});
        };
        // Accepted search-and-play handoff closes Aura while the player is
        // still buffering. It never waits for a playing frame to restore UI.
        await scenario('search_play');
        await submitVoice('play a fixture video');
        await page.waitForFunction(()=>document.querySelector('#tmText')?.value==='play a fixture video');
        await page.waitForFunction(()=>document.querySelector('#tmState')?.textContent?.includes('Video selected'),null,{timeout:7000});
        await page.locator('#tmAura').waitFor({state:'hidden',timeout:4000});
        assert.equal(await page.evaluate(()=>window.__fixturePlayback),'buffering');
        assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'true','accepted handoff keeps mic enabled');
        assert.equal(await page.evaluate(()=>window.__fixtureCalls.search),1,'one media search per accepted transcript');
        assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),1,'one play dispatch per accepted transcript');
        if(process.env.TESLAMON_AURA_SCREENSHOTS==='1')
          await page.screenshot({path:'/tmp/teslamon-aura-handoff-buffering.jpg',type:'jpeg',quality:70});
        await page.waitForTimeout(2200);
        assert.equal(plans.length,1,'bounded direct video request does not invoke the Codex planner');
        assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),1,'buffering observation does not replay media');
        await waitForVoiceReady();

        // Terminal non-player outcomes, no speech, and cooldown all release
        // takeover. They leave Aura armed so a later accepted wake can return.
        for(const [mode,text] of [['ha_done','show me the office lights'],['error','turn on office lights'],
          ['uncertain','turn on office lights'],['no_speech','']]){
          await scenario(mode);
          await submitVoice(text);
          const terminalStatus={ha_done:'Home Assistant light',error:'Codex CLI is unavailable',
            uncertain:'Result uncertain',no_speech:'No words recognized'}[mode];
          await page.waitForFunction(status=>document.querySelector('#tmState')?.textContent?.includes(status),terminalStatus,{timeout:9000});
          if(mode==='ha_done')await page.locator('#tmAura').waitFor({state:'hidden',timeout:9000});
          else assert.equal(await page.locator('#tmAura').isVisible(),true,mode+' leaves actionable feedback visible in Aura');
          assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'true',mode+' keeps wake enabled');
          await waitForVoiceReady();
        }
        await page.evaluate(()=>{window.__auraWake('hey_jarvis');window.__auraProcessing();window.__auraStandby();});
        await page.locator('#tmAura').waitFor({state:'hidden',timeout:4000});
        await page.evaluate(()=>window.__auraWake('alexa'));
        await page.locator('#tmAura').waitFor({state:'visible'});
        await page.locator('#tmAura').press('Escape');
        await page.evaluate(()=>window.__auraStandby());
        assert.equal(await page.locator('#tmAura').isHidden(),true,'dismissal leaves wake armed for the next wake');

        // A delayed completion for A must not close the fresh B wake screen.
        for(const mode of ['slow_ha','slow_play','slow_error']){
          await scenario(mode);
          const beforeA=await page.evaluate(()=>({responses:window.__fixturePlanResponses,
            requests:window.__fixturePlanRequests,plays:window.__fixtureCalls.play}));
          await submitVoice('turn on hallway lights');
          await page.waitForFunction(count=>window.__fixturePlanRequests>count,beforeA.requests,{timeout:7000});
          const invocationB=await page.evaluate(()=>window.__auraNewInvocation('alexa'));
          assert.ok(invocationB>0,'fresh B invocation created while A planner response is pending');
          await page.locator('#tmAura').waitFor({state:'visible'});
          await page.waitForFunction(count=>window.__fixturePlanResponses>count,beforeA.responses,{timeout:5000});
          await waitForVoiceReady();
          assert.equal(await page.locator('#tmAura').isVisible(),true,mode+': late A cannot close B');
          assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'listening','B keeps its own phase');
          assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),beforeA.plays,mode+': stale A cannot dispatch playback');
          assert.equal(await page.locator('#tmText').inputValue(),'turn on hallway lights',mode+': stale A cannot clear the newer same-text draft');
          await page.evaluate(()=>{window.__auraStandby();document.querySelector('#tmText').value='';});
          await page.locator('#tmAura').waitFor({state:'hidden',timeout:4000});
        }

        // An incomplete transcript rejected by the planner stays visible in
        // Aura with the heard words and a useful retry prompt. Wake listening
        // can accept a corrected request, and rejection never plays a result.
        await scenario('unsupported_voice');
        const beforeRejected=await page.evaluate(()=>({plans:window.__fixturePlanRequests,
          searches:window.__fixtureCalls.search,plays:window.__fixtureCalls.play}));
        await submitVoice('video.');
        await page.waitForFunction(()=>document.querySelector('#tmAura')?.innerText?.includes('Which video should I play?'),null,{timeout:9000});
        await waitForVoiceReady();
        assert.equal(await page.locator('#tmAura').isVisible(),true,
          'unsupported voice request keeps Aura visible after wake re-arms');
        assert.equal(await page.locator('#tmAura').getAttribute('data-phase'),'error',
          'unsupported transcript presents an actionable error');
        assert.match(await page.locator('#tmAura').innerText(),/video\./i,
          'Aura shows the recognized fragment so the user can correct it');
        assert.match(await page.locator('#tmAura').innerText(),/(?:what would you like me to play|which video should i play)/i,
          'Aura asks a direct clarification question');
        const retryBounds=await page.locator('#tmAura').evaluate(root=>{
          const rect=root.getBoundingClientRect();
          return {left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,
            width:rect.width,height:rect.height,viewportWidth:innerWidth,viewportHeight:innerHeight};
        });
        assert.ok(retryBounds.width>0&&retryBounds.height>0&&retryBounds.left>=0&&retryBounds.top>=0&&
          retryBounds.right<=retryBounds.viewportWidth&&retryBounds.bottom<=retryBounds.viewportHeight,
          'clarification remains within the visible viewport '+JSON.stringify(retryBounds));
        assert.equal(await page.evaluate(()=>window.__fixturePlanRequests),beforeRejected.plans+1,
          'incomplete request is sent to the planner once');
        assert.equal(await page.evaluate(()=>window.__fixtureCalls.search),beforeRejected.searches,
          'rejected request never searches media');
        assert.equal(await page.evaluate(()=>window.__fixtureCalls.play),beforeRejected.plays,
          'rejected request never dispatches playback');

        await scenario('network_error');
        await submitVoice('video.');
        await page.waitForFunction(()=>document.querySelector('#tmAura')?.innerText?.includes('Could not connect'),null,{timeout:9000});
        await waitForVoiceReady();
        assert.equal(await page.locator('#tmAura').isVisible(),true,
          'planner network failure keeps Aura visible for retry');
        assert.match(await page.locator('#tmAura').innerText(),/could not connect · try again/i,
          'network failure leaves a visible actionable retry prompt');

        await scenario('search_play');
        await submitVoice('play a fixture video');
        await page.waitForFunction(count=>window.__fixtureCalls.play===count,beforeRejected.plays+1,{timeout:9000});
        await page.locator('#tmAura').waitFor({state:'hidden',timeout:4000});
        assert.equal(await page.evaluate(()=>window.__fixtureCalls.search),beforeRejected.searches+1,
          'corrected retry searches once');
        await waitForVoiceReady();
      }
      // Existing playback wins when a local toggle On overlaps real playback.
      await page.evaluate(()=>window.__fixturePlayback='playing');
      if(await page.locator('#tmPanel').isHidden())await page.locator('#tmFace').click();
      await page.locator('#tmAuraToggle').uncheck();
      await page.locator('#tmAuraToggle').check();
      assert.equal(await page.locator('#tmAura').isHidden(),true,'playing takes precedence over local toggle');
      results.push({ui,width,height,measure,plans:plans.length});
      await context.close();
    }
  }
  // A master-disabled pet must never enter Aura on a fresh document.
  for(const ui of ['classic','new']){
    const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    const page=await context.newPage();page.setDefaultTimeout(12000);
    await page.addInitScript(fixtureBootstrap);
    await page.addInitScript(()=>localStorage.setItem('ytStreamerTeslaMonDisabledV1','1'));
    await page.goto(origin+'/?ui='+ui,{waitUntil:'domcontentloaded'});
    await page.locator('#tmAura').waitFor({state:'attached'});
    await page.waitForTimeout(250);
    assert.equal(await page.locator('#tmAura').isHidden(),true,ui+': master-disabled TeslaMon stays closed at startup');
    assert.deepEqual(await page.evaluate(()=>({mic:window.__fixtureMicRequests,plans:window.__fixturePlanRequests,
      calls:{...window.__fixtureCalls},keyboard:window.__fixtureKeyboardRequests})),
      {mic:0,plans:0,calls:{search:0,play:0,pause:0,resume:0,commands:0},keyboard:0},
      ui+': master-disabled startup has no mic, keyboard, planner or media side effects');
    await context.close();
  }
  // Startup Aura is visible while capability discovery is pending. Once the
  // user dismisses it, late capabilities and visibility events cannot reopen it.
  await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scenario:'slow_capabilities'})});
  const lateContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const latePage=await lateContext.newPage();
  await latePage.addInitScript(fixtureBootstrap);
  await latePage.goto(origin+'/?ui=new',{waitUntil:'domcontentloaded'});
  await latePage.locator('#tmAura').waitFor({state:'visible'});
  await latePage.waitForFunction(()=>window.__fixtureCapabilitiesRequests>0&&window.__fixtureCapabilitiesResponses===0,
    null,{timeout:5000});
  await latePage.evaluate(()=>window.__auraStartupState({state:'starting',message:'Requesting microphone permission…'}));
  await latePage.waitForFunction(()=>document.querySelector('#tmAuraDetail')?.textContent.includes('Requesting microphone permission'));
  await latePage.evaluate(()=>window.__auraStartupState({state:'listening',message:'Listening for the selected wake phrase'}));
  await latePage.waitForFunction(()=>document.querySelector('#tmAuraDetail')?.textContent.includes('Tap Talk or hold the screen'));
  await latePage.evaluate(()=>window.__auraStartupState({state:'error',message:'Fixture startup error'}));
  await latePage.waitForFunction(()=>document.querySelector('#tmAuraDetail')?.textContent.includes('Fixture startup error'));
  assert.equal(await latePage.locator('#tmAura').isVisible(),true,'starting/listening/error bootstrap statuses retain startup Aura');
  await latePage.locator('#tmAura').press('Escape');
  await latePage.locator('#tmAura').waitFor({state:'hidden'});
  await latePage.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await fetch(origin+'/__fixture/release-capabilities',{method:'POST'});
  await latePage.waitForFunction(()=>window.__fixtureCapabilitiesResponses>0,null,{timeout:5000});
  await latePage.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await latePage.waitForTimeout(350);
  assert.equal(await latePage.locator('#tmAura').isHidden(),true,
    'late capabilities and visibility changes cannot reopen dismissed startup Aura');
  assert.deepEqual(await latePage.evaluate(()=>({mic:window.__fixtureMicRequests,plans:window.__fixturePlanRequests,
    calls:{...window.__fixtureCalls},keyboard:window.__fixtureKeyboardRequests})),
    {mic:0,plans:0,calls:{search:0,play:0,pause:0,resume:0,commands:0},keyboard:0},
    'late startup completion remains visual only');
  await lateContext.close();
  await fetch(origin+'/__fixture/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({scenario:'ha_done'})});
  assert.deepEqual(errors,[],'browser errors');
  if(process.env.TESLAMON_AURA_SCREENSHOTS==='1'){
    const destination=path.resolve(root,'../docs/teslamon-aura-completion-evidence-20261029/layout.json');
    await fs.mkdir(path.dirname(destination),{recursive:true});
    await fs.writeFile(destination,JSON.stringify({
      recordedAt:new Date().toISOString(),fixture:'isolated Chrome; synthetic STT, no real mic/media/HA',
      scenarios:results.length,allNoHorizontalOverflow:results.every(x=>x.measure.overflow<=2),
      bothUiModes:true,automaticStartup:{defaultOn:true,savedOnReload:true,savedOffReload:true,
        masterDisabledClosed:true,fullViewportAndNoOverflow:true,noMicKeyboardPlannerOrMedia:true,
        dismissalSurvivesLateCapabilitiesAndVisibilityChange:true},results,
    },null,2)+'\n');
  }
  console.log(JSON.stringify({passed:results.length,results},null,2));
}finally{
  await browser.close();
  await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
}
