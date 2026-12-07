// Synthetic Chrome UI integration: real wake-model lifecycle, fake Chrome mic,
// and mocked APIs. A separate deterministic wake trigger checks pause ordering
// through the real same-tab player adapter. No real speech/device acceptance.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../public');
const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.wasm':'application/wasm','.css':'text/css','.onnx':'application/octet-stream'};
const replaceExactOnce=(source,needle,replacement,label)=>{
 const count=source.split(needle).length-1;
 assert.equal(count,1,`Fixture transform expected exactly 1 match for ${label}, found ${count}`);
 return source.replace(needle,()=>replacement);
};
const server=http.createServer(async(req,res)=>{
 const requested=new URL(req.url,'http://127.0.0.1');
 const pathname=requested.pathname;
 const pauseFixture=pathname==='/__teslamon_pause_fixture__';
 const full=path.resolve(root,pauseFixture?'index.html':decodeURIComponent(pathname.slice(1)||'index.html'));
 if(!full.startsWith(root+path.sep)){res.writeHead(403);return res.end();}
 let bytes;
 try{bytes=await fs.readFile(full);}
 catch{res.writeHead(404);return res.end();}
 try{
  if(path.basename(full)==='teslamon-pet.js'){
   let source=replaceExactOnce(
    bytes.toString('utf8'),
    "['stream.ameshalex.com','teslamon-stage.ameshalex.com'].includes(location.hostname)&&location.protocol==='https:'",
    "['stream.ameshalex.com','teslamon-stage.ameshalex.com','127.0.0.1'].includes(location.hostname)&&['https:','http:'].includes(location.protocol)",
    'teslamon-pet.js host gate'
   );
   if(requested.searchParams.has('teslamon_pause_fixture')){
    source=replaceExactOnce(
     source,
     "const module=await import('./teslamon-wake-worker-client.js?v=20261207-bounded-wake');\n      return module.createTeslaMonWakeWorkerDetector(options);",
     "const detector={start:async()=>{window.__teslamonWakeFixture.events.push('detector-start');return true;},pause(){window.__teslamonWakeFixture.events.push('detector-pause');},resume(){window.__teslamonWakeFixture.events.push('detector-resume');},stop:async()=>{window.__teslamonWakeFixture.events.push('detector-stop');}};\n      window.__teslamonTriggerWake=()=>options.onWake({keyword:options.keywords[0],score:0.99});\n      return detector;",
     'teslamon-pet.js wake detector factory'
    );
   }
   bytes=Buffer.from(source);
  }
  if(path.basename(full)==='teslamon-capture.js'){
   const source=replaceExactOnce(
    bytes.toString('utf8'),
    'export function createTeslaMonCapture(',
    'function __teslamonFixtureCreateCapture(',
    'teslamon-capture.js createTeslaMonCapture export'
   );
   bytes=Buffer.from(
    source+
    "\nexport function createTeslaMonCapture(...args){\n"+
    " if(location.pathname==='/__teslamon_pause_fixture__'&&new URLSearchParams(location.search).has('teslamon_pause_fixture')){\n"+
    "  window.__teslamonWakeFixture?.events?.push('capture-created');\n"+
    " }\n"+
    " return __teslamonFixtureCreateCapture(...args);\n"+
    "}\n"
   );
  }
  if(path.basename(full)==='app.js'&&requested.searchParams.has('teslamon_pause_fixture')){
   bytes=Buffer.concat([bytes,Buffer.from("\nif(new URLSearchParams(location.search).has('teslamon_pause_fixture')){window.__teslamonPauseFixture={async start(){const video=document.querySelector('#video');const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;const ctx=canvas.getContext('2d');let frame=0;window.__teslamonPauseFixture.timer=setInterval(()=>{ctx.fillStyle=frame++%2?'#2879c8':'#22aa70';ctx.fillRect(0,0,canvas.width,canvas.height);},50);video.srcObject=canvas.captureStream(20);replayFn=()=>{};state.youtubeSearchPlayingId='abcDEF12345';const screen=document.querySelector('#screen');screen.classList.remove('mjpeg-mode','mjpeg-buffered-mode','cyberdash-mode');screen.classList.add('playing','video-mode');const button=document.querySelector('#pauseBtn');if(button)button.disabled=false;playbackPaused=false;await video.play();},get paused(){return playbackPaused;}};}\n")]);
  }
  if(pauseFixture){
   // Keep the deterministic pause fixture attached when production assets get
   // a fresh cache version. Never silently run the real wake detector instead.
   let html=bytes.toString('utf8');
   for(const name of ['app.js','teslamon-pet.js']){
    const pattern=new RegExp('(/'+name.replaceAll('.','\\.')+'\\?v=[^"\\s]+)');
    assert.ok(pattern.test(html),'pause fixture script missing: '+name);
    html=html.replace(pattern,'$1&teslamon_pause_fixture=1');
   }
   bytes=Buffer.from(html.replace('</head>','<style>#aiAgentDevPanel{display:none!important}</style></head>'));
  }
  const headers={'content-type':mime[path.extname(full)]||'application/octet-stream'};
  if(pathname==='/teslamon-wake-worker.js'){
    headers['Cross-Origin-Embedder-Policy']='require-corp';
    headers['Cross-Origin-Resource-Policy']='same-origin';
 }
 if((pathname==='/'||pathname==='/index.html')&&requested.searchParams.get('tm_stt_mode')==='moonshine'){
    headers['Cross-Origin-Opener-Policy']='same-origin';
    headers['Cross-Origin-Embedder-Policy']='require-corp';
  }
  res.writeHead(200,headers);res.end(bytes);
 }
 catch(error){
  res.writeHead(500,{'content-type':'text/plain'});
  res.end(String(error?.message||error));
  throw error;
 }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({
 executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
 headless:true,args:['--no-sandbox','--no-first-run','--autoplay-policy=no-user-gesture-required','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']
});
const dismissStartupAura=async page=>{
 const aura=page.locator('#tmAura');
 await aura.waitFor({state:'attached',timeout:7000});
 if(await aura.isVisible()){
  await aura.press('Escape');
  await aura.waitFor({state:'hidden',timeout:3000});
 }
};
const openSettings=async page=>{
 const settings=page.locator('#tmSettings');
 if(await settings.getAttribute('open')===null)await page.locator('#tmSettings summary').click();
};
// Explicitly arm wake; reload and permission readiness must not do it.
const preparePassiveWake=async page=>{
 await page.waitForFunction(()=>!document.querySelector('#tmWakeToggle')?.disabled,null,{timeout:10000});
 if(await page.locator('#tmWakeToggle').getAttribute('aria-pressed')!=='true'){
   assert.equal(await page.locator('#tmWakeState').textContent(),'Off','no auto-arm on a fresh document');
   assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),0,'fresh page opens no microphone');
   await page.evaluate(()=>document.querySelector('#tmWakeToggle').click());
 }
 try {
   await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent?.includes('Listening for'),null,{timeout:15000});
 } catch(error){
   console.error('WAKE ARM',await page.evaluate(()=>({state:document.querySelector('#tmWakeState')?.textContent,isolated:crossOriginIsolated})));
   throw error;
 }
};

try{
 const context=await browser.newContext({viewport:{width:390,height:844},permissions:['microphone'],serviceWorkers:'block'});
 const page=await context.newPage();
 const unexpected=[],apiUploads=[],errors=[],modelRequests=[];
 const voiceFixtureRequests=[];let voiceModeFixture=false;
 await page.addInitScript(()=>{
   window.__teslamonMicStreams=[];
   window.__teslamonWakeFixture={events:[]};
   if(!location.pathname.includes('__teslamon_pause_fixture__'))
     window.YTStreamerMediaAgent={execute:async()=>({status:'completed',state:{playback_phase:'idle',fullscreen_kind:'none'}})};
   const NativeMediaRecorder=window.MediaRecorder;
   window.MediaRecorder=class extends NativeMediaRecorder{
     constructor(...args){super(...args);window.__teslamonWakeFixture.events.push('recorder-created');}
     start(...args){window.__teslamonWakeFixture.events.push('recorder-start');return super.start(...args);}
   };
   const original=navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
   if(original)navigator.mediaDevices.getUserMedia=async (...args)=>{
     const stream=await original(...args);
     window.__teslamonMicStreams.push(stream);
     return stream;
   };
 });
 page.on('pageerror',error=>errors.push(String(error)));
 await page.route('**/*',async route=>{
   const requested=new URL(route.request().url());
   if(requested.pathname.startsWith('/games/models/'))modelRequests.push(requested.pathname);
   if(requested.origin!==origin){unexpected.push(requested.href);return route.abort();}
   if(voiceModeFixture&&(/teslamon-wake-worker|\/games\/models\//.test(requested.pathname)))
     voiceFixtureRequests.push(requested.pathname);
   if(requested.pathname==='/api/teslamon/capabilities'){
     return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({
       codexAvailable:true,localTranscription:true,geminiLiveAvailable:voiceModeFixture,
       geminiLiveGoogleSearchAvailable:voiceModeFixture,geminiCommandSttAvailable:voiceModeFixture,
     })});
   }
   if(voiceModeFixture&&requested.pathname==='/api/teslamon/gemini-command-stt/session'){
     assert.deepEqual(route.request().postDataJSON(),{mode:'wake',parked:true});
     voiceFixtureRequests.push('parked-wake-ticket');
     return route.fulfill({status:429,contentType:'application/json',body:'{"status":"failed","code":"rate_limited"}'});
   }
   if(requested.pathname.startsWith('/api/')){
     if(['/api/teslamon/transcribe','/api/teslamon/plan'].includes(requested.pathname))apiUploads.push(requested.pathname);
     return route.fulfill({status:403,contentType:'application/json',body:JSON.stringify({status:'failed'})});
   }
   const target='http://127.0.0.1:'+server.address().port+requested.pathname+requested.search;
   try{const result=await route.fetch({url:target,timeout:15000});return route.fulfill({response:result});}
   catch{return route.abort();}
 });
 await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded',timeout:20000});
 try{await page.locator('#tmAura').waitFor({state:'visible',timeout:7000});}catch(error){console.error('AURA INIT',errors,unexpected,await page.locator('#teslamonPet').count(),await page.locator('#tmAura').count());throw error;}
 await dismissStartupAura(page);
 await page.locator('#tmFace').click();
 await openSettings(page);
 try{await page.waitForFunction(()=>!document.querySelector('#tmWakeToggle').disabled,null,{timeout:5000});}catch(error){console.error('INIT DEBUG',JSON.stringify(await page.evaluate(()=>({wake:document.querySelector('#tmWakeState')?.textContent,mic:document.querySelector('#tmMic')?.textContent,main:document.querySelector('#tmState')?.textContent,pet:!!document.querySelector('#teslamonPet'),toggleDisabled:document.querySelector('#tmWakeToggle')?.disabled})),null,2),'pageErrors',errors,'api',apiUploads,'unexpected',unexpected);throw error;}
 await preparePassiveWake(page);
 assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'true');
 assert.match(await page.locator('#tmWakeState').innerText(),/Hey Jarvis, Alexa, Hey Mycroft, Hey Rhasspy/);
 assert.equal(await page.locator('#tmWakePhraseSet').evaluate(fieldset=>fieldset.disabled),true,'phrase changes locked while listening');
 assert.equal(await page.locator('#tmSttModel').isDisabled(),false,'model choice works during passive Mic On');
 assert.deepEqual(modelRequests,[],'default passive wake must not eagerly fetch Whisper model weights');
 assert.match(await page.locator('#tmSttModelState').innerText(),/Changing the model turns Mic Off/);
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),1,'explicit arm obtains one mic stream');
 assert.equal(await page.locator('#teslamonPet').getAttribute('data-mic'),'on');
 assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('#tmFace'),'::after').content),'"MIC ON"');
 // Mobile selector switching must automatically release the mic instead of
 // trapping the user in a disabled model picker.
 await page.locator('#tmSttModel').selectOption('whisper-base.en');
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent==='Off',null,{timeout:10000});
 assert.equal(await page.locator('#tmSttModel').inputValue(),'whisper-base.en','model switched directly while wake listening');
 assert.match(await page.locator('#tmSttModelState').innerText(),/Mic Off — tap Mic On/);
 assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'false');
 assert.equal(await page.locator('#teslamonPet').getAttribute('data-mic'),'off');
 assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('#tmFace'),'::after').content),'"MIC OFF"');
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))),true,'Mic Off ends all tracks');
 // Select only Mycroft while Off; reject attempts to disable the last phrase.
 assert.equal(await page.locator('#tmWakePhraseSet').evaluate(fieldset=>fieldset.disabled),false);
 assert.equal(await page.locator('#tmSttModel').isDisabled(),false);
 await page.locator('#tmSttModel').selectOption('whisper-base.en');
 assert.equal(await page.locator('#tmSttModel').inputValue(),'whisper-base.en');
 await page.locator('input[value=hey_jarvis]').uncheck();
 await page.locator('input[value=alexa]').uncheck();
 await page.locator('input[value=hey_rhasspy]').uncheck();
 await page.locator('input[value=hey_mycroft]').click();
 assert.equal(await page.locator('input[value=hey_mycroft]').isChecked(),true,'last phrase stays enabled');
 assert.match(await page.locator('#tmWakePhraseHelp').innerText(),/at least one/);
 // Manual On starts a fresh stream with only Mycroft.
 await page.locator('#tmWakeToggle').click();
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent?.includes('Listening for'),null,{timeout:12000});
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),2);
 assert.equal(await page.locator('#tmWakeState').innerText(),'Listening for Hey Mycroft');
 await page.locator('#tmWakeToggle').click();
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent==='Off',null,{timeout:10000});
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))),true);
 // Reload restores Mycroft but does not automatically arm its microphone.
 await page.reload({waitUntil:'domcontentloaded'});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent==='Listening for Hey Mycroft',null,{timeout:15000});
 await page.locator('#tmFace').click();
 await openSettings(page);
 assert.equal(await page.locator('input[value=hey_mycroft]').isChecked(),true);
 assert.equal(await page.locator('input[value=alexa]').isChecked(),false);
 assert.equal(await page.locator('input[value=hey_jarvis]').isChecked(),false);
 assert.equal(await page.locator('#tmSttModel').inputValue(),'whisper-base.en','transcription choice survives reload');
 assert.equal(await page.locator('input[value=hey_rhasspy]').isChecked(),false);
 await page.locator('#tmWakeToggle').click();
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))),true);
 // Existing Luna-only browser choice must migrate to both replacement phrases.
 await page.evaluate(()=>localStorage.setItem('ytStreamerTeslaMonWakePhrasesV1',JSON.stringify(['hey_luna'])));
 await page.reload({waitUntil:'domcontentloaded'});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent==='Listening for Hey Mycroft, Hey Rhasspy',null,{timeout:15000});
 await page.locator('#tmFace').click();
 await openSettings(page);
 assert.equal(await page.locator('input[value=hey_mycroft]').isChecked(),true);
 assert.equal(await page.locator('input[value=hey_rhasspy]').isChecked(),true);
 assert.equal(await page.locator('input[value=hey_jarvis]').isChecked(),false);
 assert.equal(await page.locator('#tmSttModel').inputValue(),'whisper-base.en','transcription choice survives reload');
 assert.equal(await page.locator('input[value=alexa]').isChecked(),false);
 await page.locator('#tmWakeToggle').click();
 await page.evaluate(()=>localStorage.setItem('ytStreamerTeslaMonSttModelV1','__proto__'));
 await page.reload({waitUntil:'domcontentloaded'});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.locator('#tmFace').click();
 await openSettings(page);
 assert.equal(await page.locator('#tmSttModel').inputValue(),'whisper-tiny.en','invalid saved model falls back to Tiny');
 await page.locator('#tmWakeToggle').click();
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))),true);
 // Turn off via the small X on the puppy: this must stop the microphone,
 // survive reloads and synchronize the opt-out across same-origin tabs.
 await page.locator('#tmWakeToggle').click();
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent?.includes('Listening for'),null,{timeout:15000});
 const other=await context.newPage();
 await other.goto(origin+'/?ui=new',{waitUntil:'domcontentloaded'});
 await dismissStartupAura(other);
 await other.locator('#tmFace').waitFor({state:'visible'});
 const puppyHandle=await page.locator('#tmHandle').boundingBox();
 await page.mouse.move(puppyHandle.x+22,puppyHandle.y+22);
 await page.mouse.down();await page.mouse.move(135,225,{steps:10});await page.mouse.up();
 const dogPosition=JSON.parse(await page.evaluate(()=>localStorage.getItem('ytStreamerTeslaMonPetPositionV1')));
 assert.ok(Number.isFinite(dogPosition?.x)&&Number.isFinite(dogPosition?.y),'dog remembers its own position');
 const closeBox=await page.locator('#tmDisable').boundingBox();
 assert.ok(closeBox&&closeBox.width>=44&&closeBox.height>=44,'puppy X needs 44px touch target');
 await page.locator('#tmDisable').click();
 await page.waitForFunction(()=>document.querySelector('#teslamonPet')?.dataset.disabled==='true');
 await other.waitForFunction(()=>document.querySelector('#teslamonPet')?.dataset.disabled==='true');
 assert.equal(await page.locator('#tmFace').isVisible(),false,'dog hides when disabled');
 assert.equal(await page.locator('#tmRestore').isVisible(),true,'restore paw stays accessible');
 assert.equal(await page.evaluate(()=>localStorage.getItem('ytStreamerTeslaMonDisabledV1')),'1');
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))),true,'puppy X must stop all tracks');
 assert.equal(await other.locator('#tmFace').isVisible(),false,'other tab hides dog as well');
 await other.close();
 const initialPaw=await page.locator('#tmRestore').boundingBox();
 const viewport=page.viewportSize();
 assert.ok(viewport.width-initialPaw.x-initialPaw.width<=20&&
   viewport.height-initialPaw.y-initialPaw.height<=20,'closed paw defaults to bottom-right');
 const pawCenter={x:initialPaw.x+initialPaw.width/2,y:initialPaw.y+initialPaw.height/2};
 await page.mouse.move(pawCenter.x,pawCenter.y);await page.mouse.down();
 await page.mouse.move(90,145,{steps:12});await page.mouse.up();
 assert.equal(await page.locator('#teslamonPet').getAttribute('data-disabled'),'true','dragging paw must not re-enable TeslaMon');
 const movedPaw=await page.locator('#tmRestore').boundingBox();
 assert.ok(movedPaw.x<150&&movedPaw.y<200,'paw moves independently to upper left');
 const pawSaved=JSON.parse(await page.evaluate(()=>localStorage.getItem('ytStreamerTeslaMonPawPositionV1')));
 assert.ok(Number.isFinite(pawSaved?.x)&&Number.isFinite(pawSaved?.y),'paw position persists');
 assert.deepEqual(JSON.parse(await page.evaluate(()=>localStorage.getItem('ytStreamerTeslaMonPetPositionV1'))),dogPosition,
   'paw drag cannot overwrite the dog position');
 await page.reload({waitUntil:'domcontentloaded'});
 await dismissStartupAura(page);
 await page.locator('#tmRestore').waitFor({state:'visible'});
 const afterPawReload=await page.locator('#tmRestore').boundingBox();
 assert.ok(Math.abs(afterPawReload.x-pawSaved.x)<=1&&Math.abs(afterPawReload.y-pawSaved.y)<=1,
   'disabled paw drag position survives reload');
 await page.locator('#tmRestore').focus();
 await page.keyboard.press('ArrowDown');
 const pawKeyboardSaved=JSON.parse(await page.evaluate(()=>localStorage.getItem('ytStreamerTeslaMonPawPositionV1')));
 assert.ok(pawKeyboardSaved.y>pawSaved.y,'paw arrow keys move and save position');
 await page.reload({waitUntil:'domcontentloaded'});
 await dismissStartupAura(page);
 await page.locator('#tmRestore').waitFor({state:'visible'});
 const restoreBox=await page.locator('#tmRestore').boundingBox();
 assert.ok(restoreBox&&restoreBox.width>=44&&restoreBox.height>=44,'restore paw needs 44px touch target');
 assert.equal(await page.locator('#tmFace').isVisible(),false);
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),0,'opted-out page must not request microphone on load');
 await page.locator('#tmRestore').click();
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),0,'restore alone does not arm');
 await preparePassiveWake(page);
 assert.equal(await page.locator('#tmFace').isVisible(),true,'dog returns after restore');
 const restoredDog=await page.locator('#teslamonPet').evaluate(el=>({x:el.offsetLeft,y:el.offsetTop}));
 assert.ok(Math.abs(restoredDog.x-dogPosition.x)<=1&&Math.abs(restoredDog.y-dogPosition.y)<=1,
   'restoring dog uses its own saved position rather than the paw position');
 assert.equal(await page.evaluate(()=>localStorage.getItem('ytStreamerTeslaMonDisabledV1')),null,'restore clears persistent opt-out');
 console.log('PASS puppy X stops mic; paw defaults bottom-right, drags/keyboard-moves independently, persists and restores');
 // Earlier steps explicitly selected Whisper. Only requests made during the
 // subsequent Base-mode pause fixture belong to this no-eager-download gate.
 const modelRequestsBeforeBase=modelRequests.length;
 await page.evaluate(()=>localStorage.clear());
 await page.goto(origin+'/__teslamon_pause_fixture__?ui=classic&ai_agent_dev=1&teslamon_pause_fixture=1',{waitUntil:'domcontentloaded',timeout:20000});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.waitForFunction(()=>typeof window.YTStreamerMediaAgent?.execute==='function'&&typeof window.__teslamonPauseFixture?.start==='function'&&typeof window.__teslamonTriggerWake==='function');
 await page.evaluate(async()=>{
   await window.__teslamonPauseFixture.start();
   const nativeExecute=window.YTStreamerMediaAgent.execute.bind(window.YTStreamerMediaAgent);
   window.YTStreamerMediaAgent.execute=async(action,args,options)=>{
     const verb=action==='pause_for_voice'?'pause':action;
     if(['pause','resume'].includes(verb))window.__teslamonWakeFixture.events.push('adapter-'+verb+'-requested');
     const result=await nativeExecute(action,args,options);
     if(['pause','resume'].includes(verb))window.__teslamonWakeFixture.events.push('adapter-'+verb+'-'+result.status);
     return result;
   };
 });
 const pauseProofs=[];
 async function acceptedWakeMustPausePlayback(){
   const before=await page.evaluate(()=>({captures:window.__teslamonWakeFixture.events.filter(item=>item==='capture-created').length,
     starts:window.__teslamonWakeFixture.events.filter(item=>item==='recorder-start').length,
     eventIndex:window.__teslamonWakeFixture.events.length,
     paused:document.querySelector('#video').paused,time:document.querySelector('#video').currentTime}));
   assert.equal(before.paused,false,'native video must be running before an accepted wake');
   await page.evaluate(()=>window.__teslamonTriggerWake());
   await page.waitForFunction(count=>window.__teslamonWakeFixture.events.filter(item=>item==='capture-created').length>count,before.captures,{timeout:10000});
   await page.waitForFunction(count=>window.__teslamonWakeFixture.events.filter(item=>item==='recorder-start').length>count,before.starts,{timeout:10000});
   const proof=await page.evaluate(eventIndex=>({events:window.__teslamonWakeFixture.events.slice(eventIndex),state:window.YTStreamerMediaAgent.get_player_state(),
     videoPaused:document.querySelector('#video').paused,time:document.querySelector('#video').currentTime}),before.eventIndex);
   const pauseRequest=proof.events.indexOf('adapter-pause-requested');
   const pauseDone=proof.events.indexOf('adapter-pause-completed',pauseRequest);
   const captureAt=proof.events.indexOf('capture-created',pauseRequest);
   const recorderAt=proof.events.indexOf('recorder-start',captureAt);
   assert.ok(pauseRequest>=0&&pauseDone>pauseRequest&&captureAt>pauseDone&&recorderAt>captureAt,
     'same-tab adapter pause must complete before wake command capture starts');
   assert.equal(proof.videoPaused,true,'native video element must actually pause before command recording');
   assert.equal(proof.state.playback_phase,'paused','accepted wake pauses the actual native-video player through its adapter');
   await page.waitForTimeout(250);
   const stoppedTime=await page.locator('#video').evaluate(video=>video.currentTime);
   assert.ok(Math.abs(stoppedTime-proof.time)<=0.03,'native video clock stays stopped during command capture');
   pauseProofs.push({events:proof.events.filter(item=>['adapter-pause-requested','adapter-pause-completed','capture-created','recorder-start'].includes(item)),
     playbackBefore:{paused:before.paused,time:before.time},playbackAfter:{paused:proof.videoPaused,time:proof.time},
     timeAfter250ms:stoppedTime,playbackPhase:proof.state.playback_phase,mode:proof.state.mode});
 }
 await preparePassiveWake(page);
 await page.waitForFunction(()=>{const video=document.querySelector('#video');return video&&!video.paused&&video.readyState>=2&&video.currentTime>0.2;},null,{timeout:10000});
 await acceptedWakeMustPausePlayback();
 assert.equal(await page.locator('#tmAura').isVisible(),true,'wake presents Aura by default');
 await page.locator('#tmAura').press('Escape');
 assert.equal(await page.locator('#tmWakeToggle').getAttribute('aria-pressed'),'true','Escape dismissal keeps mic on');
 await page.locator('#tmFace').click();
 await page.locator('#tmWakeToggle').click();
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent==='Off',null,{timeout:10000});
 await page.waitForTimeout(300);
 assert.equal(await page.evaluate(()=>window.YTStreamerMediaAgent.get_player_state().playback_phase),'paused','Mic Off cleanup leaves playback paused');
 assert.equal(await page.evaluate(()=>window.__teslamonWakeFixture.events.filter(item=>item==='adapter-resume-requested').length),0,
   'terminal cleanup never automatically resumes the player');
 const explicitResume=await page.evaluate(()=>window.YTStreamerMediaAgent.execute('resume',{}));
 assert.ok(['completed','accepted'].includes(explicitResume.status),'explicit player resume remains available');
 const pausedAt=await page.locator('#video').evaluate(video=>video.currentTime);
 await page.waitForFunction(time=>{const video=document.querySelector('#video');return !video.paused&&video.readyState>=2&&video.currentTime>time+0.2;},pausedAt,{timeout:5000});
 await page.locator('#tmWakeToggle').click();
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent?.includes('Listening for'),null,{timeout:12000});
 await acceptedWakeMustPausePlayback();
 assert.equal(await page.evaluate(()=>window.YTStreamerMediaAgent.get_player_state().playback_phase),'paused',
   'a later accepted wake pauses again after explicit playback resume');
 await page.locator('#tmAura').press('Escape');
 await page.locator('#tmFace').click();
 await page.locator('#tmWakeToggle').click();
 await page.waitForFunction(()=>document.querySelector('#tmWakeState')?.textContent==='Off',null,{timeout:10000});
 await page.waitForTimeout(300);
 assert.equal(await page.evaluate(()=>window.YTStreamerMediaAgent.get_player_state().playback_phase),'paused');
 assert.equal(await page.evaluate(()=>window.__teslamonWakeFixture.events.filter(item=>item==='adapter-resume-requested').length),1,
   'only the explicit user resume reaches the player adapter');
 await page.locator('#tmDisable').click();
 assert.equal(await page.evaluate(()=>window.__teslamonWakeFixture.events.filter(item=>item==='adapter-resume-requested').length),1,
   'puppy close cleanup does not issue another player resume');
 assert.equal(await page.evaluate(()=>window.YTStreamerMediaAgent.get_player_state().playback_phase),'paused');
 console.log('PAUSE FIXTURE EVIDENCE '+JSON.stringify({playbackBeforeWake:'playing',wakes:pauseProofs,
   explicitResume:{status:explicitResume.status,phase:'playing'},playbackAfterSecondWake:'paused',automaticResumes:0,
   fixture:'local Chrome native video via canvas captureStream; deterministic accepted-wake trigger; real app adapter'}));
 console.log('PASS accepted wake pauses through the actual same-tab adapter before capture; explicit resume and repeated wake work; cleanup does not resume');
 assert.deepEqual(modelRequests.slice(modelRequestsBeforeBase),[],'choosing Base never eagerly downloads transcription weights');
 assert.deepEqual(apiUploads,[],'no ambient audio uploaded to PowerALX or Codex');
 assert.deepEqual(unexpected,[],'no third-party network calls');
 assert.deepEqual(errors,[],'no page JS errors');
 console.log('PASS Chrome synthetic explicit Mic On -> Off -> On -> Off with persistent badge; tracks stopped, no ambient upload');
 // Moonshine is a third transcription engine in the SAME YT Streamer UI,
 // not a separate lab page. Selecting it isolates only the next main-page
 // response. Leaving Moonshine restores the ordinary media page headers.
 await page.evaluate(()=>localStorage.clear());
 await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.locator('#tmFace').click();
 await openSettings(page);
 assert.equal(await page.locator('#tmSttModel').isDisabled(),false,'Moonshine entry clickable during wake standby');
 await page.locator('#tmSttModel').selectOption('moonshine-tiny-streaming');
 await page.waitForURL(url=>url.pathname==='/'&&url.searchParams.get('tm_stt_mode')==='moonshine',{timeout:12000});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.locator('#tmFace').click();
 await openSettings(page);
 assert.equal(await page.locator('#tmSttModel').inputValue(),'moonshine-tiny-streaming');
 assert.equal(await page.evaluate(()=>crossOriginIsolated),true,'WASM mode isolates the normal player document');
 assert.equal(await page.evaluate(()=>typeof SharedArrayBuffer==='function'),true,'Moonshine WASM has shared memory');
 assert.equal(await page.locator('#screen').count(),1,'YT Streamer player remains visible in Moonshine mode');
 assert.equal(await page.locator('#tmMic').count(),1,'normal voice command controls remain available');
 await page.locator('#tmSttModel').selectOption('whisper-tiny.en');
 await page.waitForURL(url=>url.pathname==='/'&&!url.searchParams.has('tm_stt_mode'),{timeout:12000});
 await dismissStartupAura(page);
 await preparePassiveWake(page);
 await page.locator('#tmFace').click();
 await openSettings(page);
 assert.equal(await page.locator('#tmSttModel').inputValue(),'whisper-tiny.en');
 assert.equal(await page.evaluate(()=>crossOriginIsolated),false,'Whisper mode restores ordinary media headers');
 console.log('PASS Moonshine works as an in-page STT option with isolated load and Whisper restoration');
 voiceModeFixture=true;
 await page.goto(origin+'/?ui=classic',{waitUntil:'domcontentloaded'});
 await page.locator('#tmAura').waitFor({state:'visible'});
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),0,'refresh leaves the mic closed');
 await dismissStartupAura(page);
 await page.evaluate(()=>document.body.classList.add('screen-fullscreen'));
 await page.locator('.tm-fullscreen-talk').click();
 await page.locator('#tmAura .ta-voice-mode').selectOption('gemini');
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),0,'selecting Gemini is not mic consent');
 assert.match(await page.locator('#tmAura .ta-voice-status').innerText(),/sent to Google/);
 await page.locator('#tmAura .ta-voice-mic').click();
 await page.waitForFunction(()=>document.querySelector('.ta-voice-status')?.textContent.includes('Too many Gemini'),null,{timeout:8000});
 await page.waitForFunction(()=>window.__teslamonMicStreams.length===1&&window.__teslamonMicStreams[0].getTracks().every(t=>t.readyState==='ended'));
 assert.deepEqual(voiceFixtureRequests,['parked-wake-ticket'],'no local worker/model or Gemini conversation on failed arming');
 await page.reload({waitUntil:'domcontentloaded'});
 await page.locator('#tmAura .ta-voice-mode').waitFor({state:'visible'});
 assert.equal(await page.locator('#tmAura .ta-voice-mode').inputValue(),'gemini','chosen mode survives refresh');
 assert.equal(await page.evaluate(()=>window.__teslamonMicStreams.length),0,'saved Gemini mode never reopens mic');
 assert.deepEqual(voiceFixtureRequests,['parked-wake-ticket']);
 assert.deepEqual(errors,[]);
 console.log('PASS fullscreen Gemini discloses cloud audio, waits for parked start, cleans up on quota error, and never auto-arms on reload');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
