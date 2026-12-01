// Sprint 1 audiobook browser acceptance in isolated Google Chrome contexts.
// The app runs from a local loopback fixture; no signed-in profile or app media
// proxy is used. A real Archive request is opt-in with --real-source.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {parseLibriVoxFeed} from '../src/lib/audiobook-catalog.js';

const scriptDir=path.dirname(fileURLToPath(import.meta.url));
const webRoot=path.resolve(scriptDir,'../public');
const fixturePath=path.resolve(scriptDir,'../test/fixtures/librivox-509.xml');
const {edition,sections}=parseLibriVoxFeed(await fs.readFile(fixturePath,'utf8'));
const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
const profileRoot=await fs.mkdtemp(path.join(os.tmpdir(),'yt-audiobook-chrome-'));
let failNextCatalog=false;
let catalogRequests=0;
let catalogMode='fixture';
let mediaRequests=[];
let mediaOrigin;
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  if(url.pathname==='/api/teslamon/capabilities'){
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
    return res.end(JSON.stringify({codexAvailable:true}));
  }
  if(url.pathname==='/__fixture-stt.js'){
    res.writeHead(200,{'content-type':'text/javascript'});
    return res.end(`export function createTeslaMonLocalStt(){return {getState(){return {selectedModelId:'whisper-tiny.en',selectedModel:{label:'Fixture'},loaded:true};},async transcribe(_blob,{signal}={}){if(signal?.aborted)throw new DOMException('Aborted','AbortError');return {text:window.__fixturePhrase||''};},async setModel(){},cancelPending(){},dispose(){}}}`);
  }
  if(url.pathname==='/api/audiobooks/editions/nietzsche-zarathustra'){
    catalogRequests++;
    if(failNextCatalog){failNextCatalog=false;res.writeHead(503,{'content-type':'application/json'});return res.end(JSON.stringify({error:'fixture failure'}));}
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
    const feedSections=catalogMode==='real'?sections:sections.map(s=>({...s,enclosureUrl:`${mediaOrigin}/fake/${s.id}.wav`}));
    return res.end(JSON.stringify({edition,sections:feedSections}));
  }
  if(url.pathname.startsWith('/api/')){
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
    if(url.pathname==='/api/playlists')return res.end('[]');
    return res.end(JSON.stringify({ok:true,items:[],data:[],sessions:[],playlists:[]}));
  }
  const wanted=url.pathname==='/'?'/index.html':decodeURIComponent(url.pathname);
  const full=path.resolve(webRoot,'.'+wanted);
  if(!full.startsWith(webRoot+path.sep)){res.writeHead(403);return res.end();}
  try{
    let body=await fs.readFile(full);
    if(url.pathname==='/teslamon-pet.js'){
      let source=body.toString();
      const hostGate="['stream.ameshalex.com','teslamon-stage.ameshalex.com'].includes(location.hostname)&&location.protocol==='https:'";
      assert.ok(source.includes(hostGate),'TeslaMon host gate changed; update this local fixture adapter');
      source=source.replace(hostGate,"location.hostname==='127.0.0.1'");
      const sttImport=/import \{createTeslaMonLocalStt\} from '\.\/teslamon-local-stt\.js[^']*';/;
      assert.match(source,sttImport);
      source=source.replace(sttImport,"import {createTeslaMonLocalStt} from './__fixture-stt.js';");
      const detector="const module=await import('./teslamon-wake-engine.js?v=20261025-mycroft-rhasspy1');\n      return module.createTeslaMonWakeDetector(options);";
      assert.ok(source.includes(detector),'TeslaMon detector factory changed; update this local fixture adapter');
      source=source.replace(detector,"window.__triggerWake=()=>options.onWake({keyword:'hey_jarvis',score:0.99});return {start:async()=>true,pause(){},resume(){},stop:async()=>{}};");
      const silence='createSilenceMonitor:options=>createTeslaMonSilenceMonitor(options),';
      assert.ok(source.includes(silence),'TeslaMon silence-monitor wiring changed; update this local fixture adapter');
      source=source.replace(silence,"createSilenceMonitor:options=>({start(){setTimeout(options.onSpeechEnd,350);return Promise.resolve(true);},stop(){}}),");
      body=Buffer.from(source);
    }
    res.writeHead(200,{'content-type':mime[path.extname(full)]||'application/octet-stream','cache-control':'no-store'});res.end(body);
  }
  catch{res.writeHead(404);res.end();}
});
const chromePath=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const runRealSource=process.argv.includes('--real-source');
const runResponsive=!process.argv.includes('--core-only');
const browser=await chromium.launch({executablePath:chromePath,headless:true,args:['--no-first-run','--no-default-browser-check','--autoplay-policy=no-user-gesture-required']});

// Five minute 8 kHz PCM WAV: sufficiently long for the 03:17 bookmark walk.
const wav=(()=>{
  const sampleRate=8000,duration=330,samples=sampleRate*duration;
  const out=Buffer.alloc(44+samples*2);
  out.write('RIFF',0);out.writeUInt32LE(out.length-8,4);out.write('WAVE',8);
  out.write('fmt ',12);out.writeUInt32LE(16,16);out.writeUInt16LE(1,20);out.writeUInt16LE(1,22);
  out.writeUInt32LE(sampleRate,24);out.writeUInt32LE(sampleRate*2,28);out.writeUInt16LE(2,32);out.writeUInt16LE(16,34);
  out.write('data',36);out.writeUInt32LE(samples*2,40);
  for(let i=0;i<samples;i++)out.writeInt16LE(Math.round(Math.sin(i*2*Math.PI*440/sampleRate)*1800),44+i*2);
  return out;
})();
const mediaServer=http.createServer((req,res)=>{
  const range=req.headers.range||'';
  mediaRequests.push({url:req.url,method:req.method,range});
  if(req.method==='HEAD'){res.writeHead(200,{'content-type':'audio/wav','content-length':String(wav.length),'accept-ranges':'bytes'});return res.end();}
  let start=0,end=wav.length-1;
  const match=range.match(/bytes=(\d+)-(\d*)/);
  if(match){start=Math.min(Number(match[1]),wav.length-1);end=match[2]?Math.min(Number(match[2]),wav.length-1):end;}
  const body=wav.subarray(start,end+1);
  res.writeHead(match?206:200,{'content-type':'audio/wav','content-length':String(body.length),'accept-ranges':'bytes',...(match?{'content-range':`bytes ${start}-${end}/${wav.length}`}:{})});
  res.end(body);
});
await new Promise(resolve=>mediaServer.listen(0,'127.0.0.1',resolve));
mediaOrigin='http://127.0.0.1:'+mediaServer.address().port;
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const baseUrl='http://127.0.0.1:'+server.address().port;
const appOrigin=baseUrl;
const contexts=new Set();
const networkEvidence=[];
async function makeContext({viewport,ui='classic',persistentDir,failCatalog=false,realMedia=false,voice=false,blockFirstPlay=false}={}){
  const options={viewport,deviceScaleFactor:2,hasTouch:viewport.width<=1024,isMobile:viewport.width<=430,serviceWorkers:'block'};
  const context=persistentDir
    ?await chromium.launchPersistentContext(persistentDir,{...options,executablePath:chromePath,headless:true,args:['--no-first-run','--no-default-browser-check','--autoplay-policy=user-gesture-required']})
    :await browser.newContext(options);
  contexts.add(context);
  const page=context.pages()[0]||await context.newPage();
  if(viewport.width<=1024){
    const cdp=await context.newCDPSession(page);
    const landscape=viewport.width>viewport.height;
    await cdp.send('Emulation.setSafeAreaInsetsOverride',{insets:landscape?{left:47,right:47,top:0,bottom:21}:{left:0,right:0,top:24,bottom:34}});
    // The override lasts until this session's browser context closes.
  }
  if(voice)await page.addInitScript(()=>{
    window.__fixturePhrase='';
    window.YTStreamerMediaAgent={get_player_state:()=>({playback_phase:'idle',media_id:'',mode:'native_video',fullscreen_kind:'none'}),async execute(action){return action==='pause_for_voice'?{status:'completed'}:{status:'completed'};}};
    const track=()=>({readyState:'live',stop(){this.readyState='ended';},addEventListener(){},removeEventListener(){}});
    const stream=()=>({tracks:[track()],getAudioTracks(){return this.tracks;},getTracks(){return this.tracks;},clone(){return stream();}});
    Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:async()=>stream()}});
    window.MediaRecorder=class extends EventTarget{
      constructor(_stream,options={}){super();this.state='inactive';this.mimeType=options.mimeType||'audio/webm';}
      static isTypeSupported(){return true;}
      start(){this.state='recording';}
      stop(){if(this.state==='inactive')return;this.state='inactive';const data=new Event('dataavailable');Object.defineProperty(data,'data',{value:new Blob([new Uint8Array(300)],{type:this.mimeType})});this.dispatchEvent(data);this.dispatchEvent(new Event('stop'));}
    };
  });
  if(blockFirstPlay)await page.addInitScript(()=>{
    const nativePlay=HTMLMediaElement.prototype.play;
    let rejectOnce=true;
    HTMLMediaElement.prototype.play=function(...args){
      if(rejectOnce){rejectOnce=false;return Promise.reject(new DOMException('User gesture required','NotAllowedError'));}
      return nativePlay.apply(this,args);
    };
  });
  if(failCatalog)failNextCatalog=true;
  catalogMode=realMedia?'real':'fixture';
  await page.route('**/*',async route=>{
    const requestUrl=new URL(route.request().url());
    if(requestUrl.origin===appOrigin){
      return route.continue();
    }
    if(requestUrl.origin===mediaOrigin){
      networkEvidence.push({url:requestUrl.href,method:route.request().method(),kind:'direct-enclosure'});
      return route.continue();
    }
    if(requestUrl.origin==='https://www.archive.org'){
      networkEvidence.push({url:requestUrl.href,method:route.request().method(),kind:'real-enclosure'});
      return route.continue();
    }
    return route.abort();
  });
  await page.goto(appOrigin+'/?ui='+ui,{waitUntil:'domcontentloaded'});
  if(ui==='new')await page.locator('html[data-ui="new"]').waitFor({state:'attached'});
  await page.locator('#audiobooksTab').waitFor({state:'attached',timeout:8000});
  const aura=page.locator('#tmAura');
  if(await aura.count()){
    try{await aura.waitFor({state:'visible',timeout:2000});await aura.press('Escape');await aura.waitFor({state:'hidden',timeout:3000});}catch{}
  }
  return {context,page};
}
async function openAudiobooks(page,{waitForCatalog=true}={}){
  if(await page.locator('#menuToggle').isVisible()){
    await page.locator('#menuToggle').click();
    await page.locator('#modeTabs').waitFor({state:'visible'});
  }
  await page.locator('#audiobooksTab').click();
  await page.locator('#audiobooksView').waitFor({state:'visible'});
  if(waitForCatalog)await page.locator('#audiobookSections').waitFor({state:'visible',timeout:10000});
}
async function triggerTeslaMonPhrase(page,phrase){
  await page.waitForFunction(()=>typeof window.__triggerWake==='function'&&document.querySelector('#tmWakeState')?.textContent.includes('Listening for'),null,{timeout:12000});
  await page.evaluate(text=>{window.__fixturePhrase=text;window.__triggerWake();},phrase);
  await page.locator('#audiobooksView').waitFor({state:'visible',timeout:12000});
}
async function waitVoicePlaying(page){
  await page.waitForFunction(()=>document.querySelector('#tmState')?.textContent.includes('Audiobook is playing'),null,{timeout:12000});
  await page.waitForFunction(()=>{const a=document.querySelector('#audiobookAudio');return a&&!a.paused&&a.readyState>=1;},null,{timeout:10000});
}
async function waitAudiobookAdvancing(page,afterSeconds=0){
  await page.waitForFunction(offset=>{
    const a=document.querySelector('#audiobookAudio');
    return a&&!a.paused&&!a.seeking&&a.currentTime>offset+0.2&&document.querySelector('#audiobookStatus')?.textContent==='Playing';
  },afterSeconds,{timeout:10000});
}
async function measure(page){return page.evaluate(()=>{
  const rect=el=>{const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,left:r.left,right:r.right,top:r.top,bottom:r.bottom};};
  const ids=['#audiobookBack','#audiobookSections','#audiobookPlay'];
  const style=getComputedStyle(document.querySelector('#audiobooksView'));
  return {viewport:{width:innerWidth,height:innerHeight},documentWidth:document.documentElement.scrollWidth,
    bodyWidth:document.body.scrollWidth,view:rect(document.querySelector('#audiobooksView')),
    controls:Object.fromEntries(ids.map(id=>[id,rect(document.querySelector(id))])),
    safeAreaViewport:document.querySelector('meta[name="viewport"]')?.content.includes('viewport-fit=cover'),
    safeAreaPadding:{top:parseFloat(style.paddingTop),right:parseFloat(style.paddingRight),bottom:parseFloat(style.paddingBottom),left:parseFloat(style.paddingLeft)}};
});}

let passed=0;
try{
  // Verify entry and basic touch layout through the real top navigation path.
  if(runResponsive){
  const viewports=[
    ['320x568',{width:320,height:568}],['375x812',{width:375,height:812}],
    ['390x844',{width:390,height:844}],['430x932',{width:430,height:932}],
    ['iPad 1024x1366',{width:1024,height:1366}],['mobile landscape 844x390',{width:844,height:390}],
    ['desktop 1440x900',{width:1440,height:900}],
  ];
  for(const [label,viewport] of viewports)for(const ui of ['classic','new']){
    const {context,page}=await makeContext({viewport,ui});
    try{
      await openAudiobooks(page);
      const m=await measure(page);
      assert.ok(m.documentWidth<=m.viewport.width+2&&m.bodyWidth<=m.viewport.width+2,`${ui} ${label}: horizontal overflow ${JSON.stringify(m)}`);
      assert.equal(m.safeAreaViewport,true,`${ui} ${label}: viewport must include safe area support`);
      if(viewport.width<=1024){
        if(viewport.width>viewport.height)
          assert.ok(m.safeAreaPadding.left>=47&&m.safeAreaPadding.right>=47&&m.safeAreaPadding.bottom>=21,`${ui} ${label}: landscape safe-area padding missing ${JSON.stringify(m.safeAreaPadding)}`);
        else assert.ok(m.safeAreaPadding.top>=24&&m.safeAreaPadding.bottom>=34,`${ui} ${label}: portrait safe-area padding missing ${JSON.stringify(m.safeAreaPadding)}`);
      }
      for(const [selector,r] of Object.entries(m.controls)){
        assert.ok(r.width>=44&&r.height>=44,`${ui} ${label}: ${selector} is below 44px ${JSON.stringify(r)}`);
        assert.ok(r.left>=-1&&r.right<=m.viewport.width+1,`${ui} ${label}: ${selector} outside viewport ${JSON.stringify(r)}`);
      }
      console.log(`PASS responsive ${ui} ${label}: nav entry, touch targets, safe-area viewport, no horizontal overflow`);passed++;
    }finally{await context.close();contexts.delete(context);}
  }
  }

  // Retry must recover after a catalog failure without a reload.
  const retryCtx=await makeContext({viewport:{width:390,height:844},failCatalog:true});
  try{
    await openAudiobooks(retryCtx.page,{waitForCatalog:false});
    await retryCtx.page.locator('#audiobookRetry').waitFor({state:'visible'});
    await retryCtx.page.locator('#audiobookRetry').click();
    await retryCtx.page.locator('#audiobookSections').waitFor({state:'visible'});
    assert.ok(catalogRequests>=2,'Retry did not re-request the catalog');
    console.log('PASS catalog Retry: first request failed, button recovered metadata');passed++;
  }finally{await retryCtx.context.close();contexts.delete(retryCtx.context);}

  // Fresh and saved journeys use separate, disposable persistent Chrome profiles.
  const freshDir=path.join(profileRoot,'fresh');
  const fresh=await makeContext({viewport:{width:390,height:844},persistentDir:freshDir});
  try{
    await openAudiobooks(fresh.page);
    assert.equal(await fresh.page.locator('#audiobookSections').inputValue(),sections[0].id,'fresh profile should start at the prologue');
    assert.equal(await fresh.page.evaluate(()=>localStorage.getItem('ytStreamerAudiobookBookmark')),null,'fresh profile unexpectedly has a bookmark');
  }finally{await fresh.context.close();contexts.delete(fresh.context);}
  console.log('PASS fresh profile: actual menu entry opens prologue with no saved bookmark');passed++;

  const savedDir=path.join(profileRoot,'saved');
  let saved=await makeContext({viewport:{width:390,height:844},persistentDir:savedDir});
  try{
    await openAudiobooks(saved.page);
    const target=sections[1];
    assert.equal(mediaRequests.length,0,'opening a section must not request its audio');
    await saved.page.locator('#audiobookSections').selectOption(target.id);
    assert.equal(mediaRequests.length,0,'selecting a section must not prefetch its audio');
    const play=saved.page.locator('#audiobookPlay');
    await play.click();
    const audio=saved.page.locator('#audiobookAudio');
    await saved.page.waitForFunction(()=>{const a=document.querySelector('#audiobookAudio');return a?.readyState>=1&&Number.isFinite(a.duration);},null,{timeout:15000});
    assert.ok(mediaRequests.length>0&&mediaRequests.every(r=>r.url.startsWith('/fake/')),'browser did not request the external fixture enclosure directly');
    await saved.page.evaluate(()=>{const a=document.querySelector('#audiobookAudio');a.currentTime=12;});
    await saved.page.waitForFunction(()=>{const a=document.querySelector('#audiobookAudio');return !a.seeking&&Math.abs(a.currentTime-12)<1;},null,{timeout:5000});
    await audio.evaluate(a=>a.pause());
    await saved.page.waitForFunction(()=>document.querySelector('#audiobookStatus').textContent==='Paused');
    let checkpoint=await saved.page.evaluate(()=>JSON.parse(localStorage.getItem('ytStreamerAudiobookBookmark')));
    assert.equal(checkpoint.sectionId,target.id);assert.ok(Math.abs(checkpoint.position-12)<1,'pause did not save near 12 seconds: '+JSON.stringify(checkpoint));
    await saved.page.locator('#audiobookBack').click();
    await saved.page.waitForFunction(()=>document.querySelector('#audiobooksView').hidden);
    assert.equal(await audio.evaluate(a=>a.paused),true,'leaving Audiobooks did not yield playback');
    await openAudiobooks(saved.page);
    assert.equal(await saved.page.locator('#audiobookSections').inputValue(),target.id,'returning from Home lost current chapter focus');
    const previousUrl=await audio.evaluate(a=>a.currentSrc);
    const previousRequests=mediaRequests.length;
    await saved.page.locator('#audiobookSections').selectOption(sections[2].id);
    assert.equal(mediaRequests.length,previousRequests,'changing section must wait for explicit Play');
    await audio.evaluate(a=>{a.currentTime=77;a.dispatchEvent(new Event('timeupdate'));a.dispatchEvent(new Event('pause'));});
    checkpoint=await saved.page.evaluate(()=>JSON.parse(localStorage.getItem('ytStreamerAudiobookBookmark')));
    assert.equal(checkpoint.sectionId,sections[2].id,'stale previous-section event replaced current bookmark');
    assert.ok(checkpoint.position<1,'stale previous-section event overwrote current position');
    await saved.page.locator('#audiobookSections').selectOption(target.id);
    await saved.page.locator('#audiobookPlay').click();
    await saved.page.waitForFunction(()=>document.querySelector('#audiobookAudio')?.readyState>=1,null,{timeout:15000});
    await saved.page.waitForFunction(()=>{
      try{const b=JSON.parse(localStorage.getItem('ytStreamerAudiobookBookmark')||'null');return b?.sectionId?.endsWith('-01')&&b.position>=3;}catch{return false;}
    },null,{timeout:5500});
    const periodic=await saved.page.evaluate(()=>JSON.parse(localStorage.getItem('ytStreamerAudiobookBookmark')));
    assert.ok(periodic.position>=3&&periodic.position<=6,'periodic save did not checkpoint within five seconds: '+JSON.stringify(periodic));
    await saved.page.evaluate(()=>{const a=document.querySelector('#audiobookAudio');a.currentTime=197;});
    await saved.page.waitForFunction(()=>{const a=document.querySelector('#audiobookAudio');return !a.seeking&&Math.abs(a.currentTime-197)<1;},null,{timeout:5000});
    await audio.evaluate(a=>a.pause());
    const bookmarked=await saved.page.evaluate(()=>JSON.parse(localStorage.getItem('ytStreamerAudiobookBookmark')));
    assert.equal(bookmarked.sectionId,target.id);assert.ok(Math.abs(bookmarked.position-197)<2);
  }finally{await saved.context.close();contexts.delete(saved.context);}
  // Re-launch the same persistent Chrome profile, then verify resume loads the
  // enclosure URL directly and applies the saved position after metadata.
  saved=await makeContext({viewport:{width:390,height:844},persistentDir:savedDir});
  try{
    await openAudiobooks(saved.page);
    assert.equal(await saved.page.locator('#audiobookSections').inputValue(),sections[1].id,'saved section not restored');
    assert.match(await saved.page.locator('#audiobookElapsed').textContent(),/3:1[67]/,'saved position was not rendered after browser reopen');
    assert.ok(Math.abs(await saved.page.locator('#audiobookAudio').evaluate(a=>a.currentTime)-197)<1,'native pending start was not restored before fetch');
    assert.ok(Math.abs(await saved.page.locator('#audiobookProgress').evaluate(p=>Number(p.value))-197)<1,'progress bar did not reflect saved position');
    assert.equal(await saved.page.locator('#audiobookAudio').evaluate(a=>a.getAttribute('src')),null,'audio must not fetch before an explicit resume gesture');
    await saved.page.locator('#audiobookPlay').click();
    await saved.page.waitForFunction(()=>document.querySelector('#audiobookAudio')?.readyState>=1,null,{timeout:15000});
    const src=await saved.page.locator('#audiobookAudio').evaluate(a=>a.currentSrc);
    assert.equal(src,`${mediaOrigin}/fake/${sections[1].id}.wav`,'audio did not load the direct external fixture enclosure: '+src);
    await saved.page.waitForFunction(()=>Math.abs(document.querySelector('#audiobookAudio').currentTime-197)<4,null,{timeout:8000});
    assert.ok(mediaRequests.some(r=>r.url===new URL(src).pathname),'no direct browser request for the enclosure was observed');
    console.log('PASS browser restart: saved section/03:17 restored, no prefetch, direct fixture enclosure played from saved position');passed++;
  }finally{await saved.context.close();contexts.delete(saved.context);}

  // Exercise the real TeslaMon voice entry and phrase matcher. Wake detection,
  // captured audio and STT are controlled fixtures; the message still passes
  // through TeslaMon's transcript -> intent -> same-tab player path.
  let voice=await makeContext({viewport:{width:390,height:844},persistentDir:freshDir,voice:true});
  try{
    await triggerTeslaMonPhrase(voice.page,'Resume playing the audiobook');
    await waitVoicePlaying(voice.page);
    assert.equal(await voice.page.locator('#audiobookSections').inputValue(),sections[0].id,'fresh voice resume should choose the prologue');
    assert.ok(await voice.page.locator('#audiobookAudio').evaluate(a=>a.currentTime)<1,'fresh generic voice resume should begin at zero');
    await voice.page.evaluate(()=>{const a=document.querySelector('#audiobookAudio');a.currentTime=50;});
    await voice.page.waitForFunction(()=>{const a=document.querySelector('#audiobookAudio');return !a.seeking&&Math.abs(a.currentTime-50)<1;},null,{timeout:5000});
    await voice.page.locator('#audiobookAudio').evaluate(a=>a.pause());
    await voice.page.waitForFunction(()=>{
      try{const b=JSON.parse(localStorage.getItem('ytStreamerAudiobookBookmark')||'null');return b?.sectionId?.endsWith('-00')&&Math.abs(b.position-50)<1;}catch{return false;}
    },null,{timeout:3000});
  }finally{await voice.context.close();contexts.delete(voice.context);}

  voice=await makeContext({viewport:{width:390,height:844},persistentDir:freshDir,voice:true,blockFirstPlay:true});
  try{
    await triggerTeslaMonPhrase(voice.page,'Resume playing the Friedrich Nietzsche audiobook');
    await voice.page.waitForFunction(()=>document.querySelector('#audiobookStatus')?.textContent==='Tap Play to start listening.',null,{timeout:5000});
    assert.equal(await voice.page.locator('#audiobookSections').inputValue(),sections[0].id,'author-qualified phrase did not resume the saved audiobook');
    assert.ok(Math.abs(await voice.page.locator('#audiobookAudio').evaluate(a=>a.currentTime)-50)<1,'saved voice resume lost the saved position');
    assert.match(await voice.page.locator('#audiobookElapsed').textContent(),/0:50/);
    assert.equal(await voice.page.locator('#audiobookPlay').textContent(),'Play');
    assert.match((await voice.page.locator('#tmState').textContent()).toLowerCase(),/tap play/,'TeslaMon reported success before blocked playback was completed');
    // The first call is mocked as NotAllowedError. This is a normal trusted
    // Play button click, verifying the pending action is reachable to the user.
    await voice.page.locator('#audiobookPlay').click();
    await waitAudiobookAdvancing(voice.page,50);
    assert.ok(mediaRequests.some(r=>r.url.endsWith(`${sections[0].id}.wav`)),'second voice resume did not request the direct enclosure');
  }finally{await voice.context.close();contexts.delete(voice.context);}

  const authorFreshDir=path.join(profileRoot,'author-fresh');
  voice=await makeContext({viewport:{width:390,height:844},persistentDir:authorFreshDir,voice:true});
  try{
    await triggerTeslaMonPhrase(voice.page,'Resume playing the Friedrich Nietzsche audiobook');
    await waitVoicePlaying(voice.page);
    assert.equal(await voice.page.locator('#audiobookSections').inputValue(),sections[0].id,'author phrase fresh profile should choose the prologue');
    assert.ok(await voice.page.locator('#audiobookAudio').evaluate(a=>a.currentTime)<1,'fresh author-qualified resume should begin at zero');
  }finally{await voice.context.close();contexts.delete(voice.context);}

  voice=await makeContext({viewport:{width:390,height:844},persistentDir:freshDir,voice:true});
  try{
    await triggerTeslaMonPhrase(voice.page,'Resume playing the audiobook');
    await waitVoicePlaying(voice.page);
    assert.equal(await voice.page.locator('#audiobookSections').inputValue(),sections[0].id,'generic phrase did not restore saved chapter');
    assert.ok(Math.abs(await voice.page.locator('#audiobookAudio').evaluate(a=>a.currentTime)-50)<1,'generic saved resume lost its start position');
    console.log('PASS TeslaMon voice matrix: both exact phrases work from fresh and saved profiles; blocked starts complete by Play');passed++;
  }finally{await voice.context.close();contexts.delete(voice.context);}

  if(runRealSource){
    // Live-source smoke is deliberately narrow and opt-in: use the real
    // enclosure host and pause near 12 s. No proxy route is installed.
    const live=await makeContext({viewport:{width:390,height:844},realMedia:true});
    try{
      await openAudiobooks(live.page);
      await live.page.locator('#audiobookSections').selectOption(sections[1].id);
      await live.page.locator('#audiobookPlay').click();
      await live.page.waitForFunction(()=>document.querySelector('#audiobookAudio')?.readyState>=1,null,{timeout:30000});
      await live.page.evaluate(()=>{document.querySelector('#audiobookAudio').currentTime=12;});
      await live.page.waitForFunction(()=>Math.abs(document.querySelector('#audiobookAudio').currentTime-12)<1,null,{timeout:10000});
      await live.page.locator('#audiobookAudio').evaluate(a=>a.pause());
      const liveSrc=await live.page.locator('#audiobookAudio').evaluate(a=>a.currentSrc);
      assert.match(liveSrc,/^https:\/\/www\.archive\.org\/download\/zarathustra_0809_librivox\/zarathustra_01_.*\.mp3$/);
      assert.ok(networkEvidence.some(e=>e.kind==='real-enclosure'&&e.url===liveSrc),'real enclosure was not requested directly by Chrome');
      assert.ok(Math.abs(await live.page.locator('#audiobookAudio').evaluate(a=>a.currentTime)-12)<1,'live direct stream did not pause near 12 s');
      console.log('PASS live media smoke: Chrome fetched the actual Archive enclosure directly and paused near 12 s');passed++;
    }finally{await live.context.close();contexts.delete(live.context);}
  }

  console.log(`${passed} acceptance checks passed in Google Chrome. The app ran on local loopback with isolated profiles. No signed-in profile, real iPhone Safari, or Tesla browser was exercised.${runRealSource?'':' Run with --real-source to test the live Archive enclosure.'}`);
}finally{
  for(const context of contexts){try{await context.close();}catch{}}
  await browser.close();
  await new Promise(resolve=>server.close(resolve));
  await new Promise(resolve=>mediaServer.close(resolve));
  await fs.rm(profileRoot,{recursive:true,force:true});
}
