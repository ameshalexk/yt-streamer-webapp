// Real index + TeslaMon controls in fixture Chrome. Server capabilities are
// mocked; no Gemini provider, credential, microphone, or device is contacted.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const publicRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../public');
const chromePath=process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browser=await chromium.launch({executablePath:chromePath,headless:true,args:[
  '--no-sandbox','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',
]});
const origin='https://stream.ameshalex.com';
const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'};
const cases=[
  {name:'legacy default',capabilities:null,expectedModels:['models/gemini-3.8-live'],expectedLevels:[],expectedSession:'conversation'},
  {name:'public search only',capabilities:{models:['models/gemini-3.8-live','models/gemini-4-live'],thinkingLevels:['off','low','medium','high'],toolsAvailable:false,playbackEnabled:true,fullscreenEnabled:true},expectedModels:['models/gemini-3.8-live','models/gemini-4-live'],expectedLevels:['off','low','medium','high'],expectedSession:'search'},
  {name:'advertised Gemini 3.8 and 4 private',capabilities:{models:['models/gemini-3.8-live','models/gemini-4-live'],thinkingLevels:['off','low','medium','high'],toolsAvailable:true,playbackEnabled:true,fullscreenEnabled:true},expectedModels:['models/gemini-3.8-live','models/gemini-4-live'],expectedLevels:['off','low','medium','high'],expectedSession:'private'},
];
const fixtureLimits={maxSessionDurationMs:180000,maxTurnAudioMs:20000,idleTimeoutMs:45000,
  handsFreeInactivityMs:15000,responseTimeoutMs:25000,maxTurnsPerSession:10,
  maxGroundedTurnsPerSession:5,maxClientFrameBytes:16384,actionConfirmCountdownMs:5000,
  actionConfirmTtlMs:12000,inputSampleRate:16000,outputSampleRate:24000};
const viewportCases=[
  {name:'320 mobile',width:320,height:720},
  {name:'375 mobile',width:375,height:812},
  {name:'390 mobile',width:390,height:844},
  {name:'430 mobile',width:430,height:900},
  {name:'iPad',width:768,height:1024},
  {name:'mobile landscape',width:844,height:390},
];
const results=[];
try{
  for(const [scenario,mode] of cases.flatMap(scenario=>['classic','new'].map(mode=>[scenario,mode]))){
    const context=await browser.newContext({isMobile:true,hasTouch:true,serviceWorkers:'block',
      viewport:{width:390,height:844}});
    await context.addInitScript(fixtureLimits=>{
      localStorage.setItem('ytStreamerTeslaMonAuraEnabledV1','0');
      Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia:async()=>{
        const track={kind:'audio',readyState:'live',stop(){this.readyState='ended';}};
        return {getTracks:()=>[track],getAudioTracks:()=>[track]};
      }}});
      window.AudioContext=class {
        state='running';
        sampleRate=48000;
        createMediaStreamSource(){return {connect(){},disconnect(){}};}
        createGain(){return {gain:{value:1},connect(){},disconnect(){}};}
        createScriptProcessor(){return {connect(){},disconnect(){}};}
        close(){}
      };
      window.fixtureSockets=[];
      window.fixtureTurn=0;
      window.fixtureSession=0;
      window.WebSocket=class {
        readyState=0;
        frames=[];
        turnId=null;
        constructor(url){
          if(url!=='wss://stream.ameshalex.com/api/teslamon/gemini-live')throw new Error('Unexpected socket');
          window.fixtureSockets.push(this);
          queueMicrotask(()=>{this.readyState=1;this.onopen?.();});
        }
        emit(frame){this.onmessage?.({data:JSON.stringify(frame)});}
        send(raw){
          const frame=JSON.parse(raw);
          this.frames.push(frame);
          if(frame.type==='auth'){
            const ticket=frame.ticket,privateTools=ticket.startsWith('P'),googleSearch=ticket.startsWith('S');
            const model=ticket[1]==='4'?'models/gemini-4-live':'models/gemini-3.8-live';
            const thinkingLevel=({o:'off',l:'low',m:'medium',h:'high'})[ticket[2]]||'off';
            const accessExpiresAt=Number.parseInt(ticket.slice(3,12),36);
            const capabilities={haRead:false,haLightWrite:privateTools,teslaRead:false,obsidianRead:false,
              playbackEnabled:true,fullscreenEnabled:true,
              privateTools:{enabled:privateTools,googleSearchCompatible:false,requiresConfirmation:privateTools,
                haRead:false,haLightWrite:privateTools,teslaRead:false,obsidianRead:false}};
            const sessionId='gl_'+(++window.fixtureSession).toString(16).padStart(32,'0');
            queueMicrotask(()=>this.emit({type:'ready',sessionId,
              model,thinkingLevel,thinkingActive:model==='models/gemini-4-live'&&thinkingLevel!=='off',
              mode:'ptt',privateTools,googleSearch,accessExpiresAt,capabilities,limits:fixtureLimits}));
          }
          if(frame.type==='turn_start'){
            this.turnId='t_'+(++window.fixtureTurn)+'_fixture';
            queueMicrotask(()=>this.emit({type:'listening',turnId:this.turnId}));
          }
          if(frame.type==='turn_end')queueMicrotask(()=>this.emit({type:'responding'}));
          if(frame.type==='action_confirm'||frame.type==='action_cancel')queueMicrotask(()=>this.emit({
            type:'action_confirm_resolved',token:frame.token,status:frame.type==='action_confirm'?'confirmed':'cancelled'}));
        }
        close(){this.readyState=3;}
      };
    },fixtureLimits);
    const page=await context.newPage();
    const errors=[],foreignRequests=[],sessionRequests=[],searchRequests=[];
    page.on('pageerror',error=>errors.push(String(error)));
    await page.route('**/*',async route=>{
      const requestUrl=new URL(route.request().url());
      if(route.request().resourceType()==='image'&&/^https:\/\/i\.ytimg\.com\/vi\/(?:ambig00000[12]|comedy0000[12])\/mqdefault\.jpg$/.test(requestUrl.href)){
        return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'});
      }
      if(requestUrl.origin!==origin){foreignRequests.push(requestUrl.href);return route.fulfill({status:204,body:''});}
      if(requestUrl.pathname==='/teslamon-cloud-wake.js'){
        return route.fulfill({contentType:'text/javascript',body:
          'export const createTeslaMonCloudWake=()=>({active:false,arm(){},stop(){}});'});
      }
      if(requestUrl.pathname.startsWith('/api/')){
        if(requestUrl.pathname==='/api/youtube/search'){
          const q=requestUrl.searchParams.get('q');
          searchRequests.push(q);
          if(q==='No matching obscure clip'){
            return route.fulfill({json:{items:[]}});
          }
          if(q==='Ambiguous comedy'){
            return route.fulfill({json:{items:[
              {id:'ambig000001',title:'Ambiguous Comedy Part 1',channelTitle:'Studio A',duration:300,available:true,playable:true},
              {id:'ambig000002',title:'Ambiguous Comedy Part 2',channelTitle:'Studio B',duration:240,available:true,playable:true},
            ]}});
          }
          return route.fulfill({json:{items:[
            {id:'comedy00001',title:'Malayalam Comedy',channelTitle:'Studio',duration:300,available:true,playable:true},
            {id:'comedy00002',title:'Malayalam Comedy Clips',channelTitle:'Studio 2',duration:240,available:true,playable:true},
          ]}});
        }
        if(requestUrl.pathname==='/api/teslamon/gemini-live/session'){
          const selection=route.request().postDataJSON();
          sessionRequests.push(selection);
          const privateTools=selection.privateTools===true,googleSearch=selection.googleSearch===true;
          const model=selection.model||'models/gemini-3.8-live';
          const expiresAt=Date.now()+15_000,accessExpiresAt=Date.now()+60*60_000;
          const capabilities={haRead:false,haLightWrite:privateTools,teslaRead:false,obsidianRead:false,
            playbackEnabled:true,fullscreenEnabled:true,
            privateTools:{enabled:privateTools,googleSearchCompatible:false,requiresConfirmation:privateTools,
              haRead:false,haLightWrite:privateTools,teslaRead:false,obsidianRead:false}};
          const modelCode=model==='models/gemini-4-live'?'4':'3';
          const thinkingCode=({off:'o',low:'l',medium:'m',high:'h'})[selection.thinkingLevel||'off'];
          const ticketPrefix=(privateTools?'P':googleSearch?'S':'C')+modelCode+thinkingCode;
          const ticket=(ticketPrefix+accessExpiresAt.toString(36).padStart(9,'0')+'x'.repeat(43)).slice(0,43);
          return route.fulfill({json:{status:'ok',ticket,
            expiresAt,accessExpiresAt,socketPath:'/api/teslamon/gemini-live',
            subprotocol:'teslamon-gemini-live.v1',model,thinkingLevel:selection.thinkingLevel||'off',
            thinkingActive:model==='models/gemini-4-live'&&(selection.thinkingLevel||'off')!=='off',
            mode:selection.mode||'ptt',privateTools,googleSearch,capabilities,limits:fixtureLimits}});
        }
        const body={status:'ok',geminiLiveAvailable:true,geminiLiveGoogleSearchAvailable:true,
          geminiCommandSttAvailable:true,codexAvailable:true};
        if(requestUrl.pathname==='/api/playlists')
          return route.fulfill({status:200,contentType:'application/json',body:'[]'});
        if(scenario.capabilities)Object.assign(body,{
          geminiLiveModels:scenario.capabilities.models,
          geminiLiveThinkingModels:['models/gemini-4-live'],
          geminiLiveThinkingLevels:scenario.capabilities.thinkingLevels,
          geminiLiveToolsAvailable:scenario.capabilities.toolsAvailable,
          geminiLiveCapabilities:{playbackEnabled:true,fullscreenEnabled:true,
            haLightWrite:scenario.capabilities.toolsAvailable,
            privateTools:{enabled:scenario.capabilities.toolsAvailable}},
        });
        return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(body)});
      }
      const relative=requestUrl.pathname==='/'?'index.html':decodeURIComponent(requestUrl.pathname.slice(1));
      const filename=path.resolve(publicRoot,relative);
      if(!filename.startsWith(publicRoot+path.sep))return route.fulfill({status:403,body:''});
      try{
        const data=await fs.readFile(filename);
        return route.fulfill({status:200,contentType:mime[path.extname(filename)]||'application/octet-stream',headers:{'cache-control':'no-store'},body:data});
      }catch{return route.fulfill({status:404,body:''});}
    });
    await page.goto(origin+'/?ui='+mode,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>document.querySelector('#tmGeminiModel')&&document.querySelector('#tmVoiceMode'));
    await page.waitForFunction(length=>document.querySelector('#tmGeminiModel')?.options.length===length,
      scenario.expectedModels.length,{timeout:10000});
    await page.locator('#tmFace').click();
    await page.locator('#tmVoiceMode').selectOption('gemini');
    await page.waitForFunction(()=>!document.querySelector('#tmGeminiLive')?.hidden);

    const initial=await page.evaluate(()=>({
      models:[...document.querySelector('#tmGeminiModel').options].map(option=>option.value),
      selectedModel:document.querySelector('#tmGeminiModel').value,
      selectedThinking:document.querySelector('#tmGeminiThinking').value,
      modelDisabled:document.querySelector('#tmGeminiModel').disabled,
      thinkingHidden:document.querySelector('#tmGeminiThinking').closest('label').hidden,
      thinkingDisabled:document.querySelector('#tmGeminiThinking').disabled,
    }));
    assert.deepEqual(initial.models,scenario.expectedModels,scenario.name+' model allowlist');
    assert.equal(initial.selectedModel,'models/gemini-3.8-live',scenario.name+' default model');
    assert.equal(initial.selectedThinking,scenario.expectedLevels.length?'off':'',scenario.name+' default thinking');
    assert.equal(initial.thinkingHidden,true,scenario.name+' hides thinking on 3.8');
    assert.equal(initial.modelDisabled,scenario.expectedModels.length<2,scenario.name+' model availability');
    assert.equal(await page.locator('#tmGeminiSessionChoice').count(),0,'manual session choice control is removed');
    const sessionHelp=page.locator('#tmGeminiSessionHelp');
    assert.equal(await sessionHelp.isVisible(),true,scenario.name+' shows privacy disclosure text');
    const disclosureText=await sessionHelp.textContent();
    if(scenario.expectedSession==='private')assert.match(disclosureText,/Private tools/i);
    else if(scenario.expectedSession==='search')assert.match(disclosureText,/Public Google Search/i);
    else assert.match(disclosureText,/Conversation only/i);
    const action=page.locator('#tmGeminiAction');
    const playbackConfirm=page.locator('#tmGeminiPlaybackConfirm');
    let turnNumber=0;
    const actionFrames=()=>page.evaluate(()=>window.fixtureSockets.flatMap(socket=>socket.frames.filter(frame=>frame.type.startsWith('action_'))));
    const playbackResultFrames=()=>page.evaluate(()=>window.fixtureSockets.flatMap(socket=>socket.frames.filter(frame=>frame.type==='playback_tool_result')));
    async function openTurn(){
      const baseline=await page.evaluate(()=>window.fixtureTurn);
      const talk=page.locator('#tmGeminiTalk');
      await talk.scrollIntoViewIfNeeded();
      const rect=await talk.boundingBox();
      await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
      await page.mouse.down();
      try{
        await page.waitForFunction(baseline=>window.fixtureTurn>baseline,baseline);
      }finally{await page.mouse.up();}
      turnNumber=await page.evaluate(()=>window.fixtureTurn);
      await page.waitForFunction(number=>window.fixtureSockets.some(socket=>socket.turnId==='t_'+number+'_fixture'&&
        socket.frames.some(frame=>frame.type==='turn_end')),turnNumber);
      await page.waitForFunction(()=>document.querySelector('#tmGeminiLive')?.textContent.includes('responding'));
    }
    async function emitPlaybackTool({callId,query,searchOnly=false,source=null,wrongTurnFirst=false,userTranscript=''}={}){
      await page.evaluate(({number,callId,query,searchOnly,source,wrongTurnFirst,userTranscript})=>{
        const socket=window.fixtureSockets.find(candidate=>candidate.turnId==='t_'+number+'_fixture');
        if(userTranscript)socket.emit({type:'transcript',role:'user',text:userTranscript,turnId:socket.turnId});
        if(wrongTurnFirst){
          socket.emit({type:'playback_tool_request',callId:'wrong_'+callId,turnId:'stale_'+socket.turnId,
            tool:'play_youtube_video',query,searchOnly,expiresAt:Date.now()+12000});
        }
        const payload={type:'playback_tool_request',callId,turnId:socket.turnId,
          tool:'play_youtube_video',query,searchOnly,expiresAt:Date.now()+12000};
        if(source)payload.source=source;
        socket.emit(payload);
      },{number:turnNumber,callId,query,searchOnly,source,wrongTurnFirst,userTranscript});
    }
    async function completeTurn(userTranscript='',{assistantText=''}={}){
      await page.evaluate(({number,transcript,assistantText})=>{
        const socket=window.fixtureSockets.find(candidate=>candidate.turnId==='t_'+number+'_fixture');
        if(transcript)socket.emit({type:'transcript',role:'user',text:transcript,turnId:socket.turnId});
        if(assistantText)socket.emit({type:'transcript',role:'assistant',text:assistantText,turnId:socket.turnId});
        socket.emit({type:'turn_complete',turnId:socket.turnId,ownerText:transcript||undefined,turnsRemaining:10-number});
      },{number:turnNumber,transcript:userTranscript,assistantText});
      await page.waitForFunction(()=>!document.querySelector('#tmGeminiLive')?.textContent.includes('responding'));
    }
    async function interruptWithLatePlaybackTool(callId,query){
      await page.evaluate(({number,callId,query})=>{
        const socket=window.fixtureSockets.find(candidate=>candidate.turnId==='t_'+number+'_fixture');
        socket.emit({type:'interrupted',turnId:socket.turnId});
        socket.emit({type:'playback_tool_request',callId,turnId:socket.turnId,
          tool:'play_youtube_video',query,searchOnly:false,expiresAt:Date.now()+12000});
        socket.emit({type:'turn_complete',turnId:socket.turnId,turnsRemaining:10-number});
      },{number:turnNumber,callId,query});
      await page.waitForFunction(()=>!document.querySelector('#tmGeminiLive')?.textContent.includes('responding'));
    }
    const showFixtureAction=token=>page.evaluate(token=>{
      const socket=window.fixtureSockets.at(-1);
      socket.emit({type:'action_confirm_request',token,tool:'control_home_light',turnId:socket.turnId,
      label:'Fixture light',command:'set_brightness',brightnessPct:30,countdownMs:5000,expiresAt:Date.now()+12000,
      });
    },token);

    // 1) Transcript-only turn NEVER triggers video playback in any session mode!
    await page.locator('#tmGeminiStart').click();
    await openTurn();
    const videoCommand='Hey Gemini, play Malayalam comedy videos';
    await completeTurn(videoCommand,{assistantText:'Tell me which video you want.'});
    await page.waitForTimeout(80);
    assert.deepEqual(searchRequests,[],'transcript-only turn must never trigger video search');
    assert.equal(await playbackConfirm.isVisible(),false);
    assert.deepEqual(await playbackResultFrames(),[]);

    // 2) Scoped play_youtube_video tool call from user entry point on Gemini 3.8
    await openTurn();
    if(scenario.expectedSession==='private'){
      await emitPlaybackTool({callId:'priv_call_1',query:'Malayalam comedy',wrongTurnFirst:true,userTranscript:videoCommand});
      await page.waitForFunction(()=>window.fixtureSockets.flatMap(s=>s.frames).some(f=>f.type==='playback_tool_result'&&f.callId==='priv_call_1'));
      const privResult=(await playbackResultFrames()).at(-1);
      assert.equal(privResult.status,'confirmation_required');
      assert.equal(privResult.query,'Malayalam comedy');
      await completeTurn('',{assistantText:'Tap Search video on screen to confirm searching for Malayalam comedy.'});
      await playbackConfirm.waitFor({state:'visible'});
      assert.match(await playbackConfirm.locator('p').textContent(),/"Malayalam comedy"/);
      assert.deepEqual(searchRequests,[],'private tool call never searches externally before trusted tap');
      assert.match(await page.locator('#tmGeminiUserText').textContent(),/You: Hey Gemini, play Malayalam comedy videos/);
      assert.match(await page.locator('#tmGeminiReplyText').textContent(),/Tap Search video/,
        'positive tool speech remains visible');
      await playbackConfirm.getByRole('button',{name:'Search video'}).evaluate(button=>button.click());
      assert.deepEqual(searchRequests,[],'untrusted click cannot trigger external video search');
      await playbackConfirm.getByRole('button',{name:'Search video'}).tap();
      await playbackConfirm.waitFor({state:'hidden'});
      await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview')?.textContent.includes('Malayalam Comedy'));
      assert.deepEqual(searchRequests,['Malayalam comedy']);
    }else if(scenario.expectedSession==='search'){
      await emitPlaybackTool({callId:'pub_call_1',query:'Malayalam comedy',wrongTurnFirst:true,userTranscript:videoCommand});
      await page.waitForFunction(()=>window.fixtureSockets.flatMap(s=>s.frames).some(f=>f.type==='playback_tool_result'&&f.callId==='pub_call_1'));
      const pubResult=(await playbackResultFrames()).at(-1);
      assert.equal(pubResult.status,'candidate_ready');
      assert.equal(pubResult.title,'Malayalam Comedy');
      assert.equal(pubResult.countdownSeconds,5);
      assert.equal(pubResult.alternatesCount,1);
      await completeTurn('',{assistantText:'Found Malayalam Comedy, starting in 5 seconds.'});
      await page.waitForFunction(()=>document.querySelector('#tmPanelCommandPreview')?.textContent.includes('Malayalam Comedy'));
      assert.match(await page.locator('#tmGeminiReplyText').textContent(),/Found Malayalam Comedy/,
        'positive tool speech is preserved after candidate_ready');
      assert.deepEqual(searchRequests,['Malayalam comedy']);
      // Ambiguous (no confident single match) keeps guard and returns choices_ready
      await openTurn();
      await emitPlaybackTool({callId:'pub_call_ambig',query:'Ambiguous comedy',userTranscript:'Play Ambiguous comedy'});
      await page.waitForFunction(()=>window.fixtureSockets.flatMap(s=>s.frames).some(f=>f.type==='playback_tool_result'&&f.callId==='pub_call_ambig'));
      const ambigResult=(await playbackResultFrames()).at(-1);
      assert.equal(ambigResult.status,'choices_ready');
      assert.equal(ambigResult.candidates.length,2);
      await completeTurn('',{assistantText:'I found two matches on screen for you to choose from.'});
      // Also test no_results path in public session
      await openTurn();
      await emitPlaybackTool({callId:'pub_call_empty',query:'No matching obscure clip',userTranscript:'Play No matching obscure clip'});
      await page.waitForFunction(()=>window.fixtureSockets.flatMap(s=>s.frames).some(f=>f.type==='playback_tool_result'&&f.callId==='pub_call_empty'));
      const emptyResult=(await playbackResultFrames()).at(-1);
      assert.equal(emptyResult.status,'no_results');
      assert.equal(emptyResult.code,'preview_no_results');
      await completeTurn('',{assistantText:'I found no matching videos for that request.'});
    }else{
      await emitPlaybackTool({callId:'legacy_call_1',query:'Malayalam comedy',userTranscript:videoCommand});
      await completeTurn('');
      await page.waitForTimeout(80);
      assert.deepEqual(searchRequests,[],'legacy capability response grants no playback');
      assert.equal(await playbackConfirm.isVisible(),false);
      assert.deepEqual(await playbackResultFrames(),[]);
    }

    if(scenario.expectedModels.includes('models/gemini-4-live')){
      await page.locator('#tmGeminiStop').click();
      await page.waitForFunction(()=>window.fixtureSockets.at(-1)?.readyState===3);
      await page.locator('#tmGeminiModel').selectOption('models/gemini-4-live');
      const thinking=page.locator('#tmGeminiThinking');
      await page.waitForFunction(()=>!document.querySelector('#tmGeminiThinking').closest('label').hidden);
      assert.deepEqual(await thinking.locator('option').evaluateAll(options=>options.map(option=>option.value)),scenario.expectedLevels);
      assert.equal(await thinking.inputValue(),'off');
      assert.equal(await thinking.isDisabled(),false);
      await thinking.selectOption('medium');
      assert.equal(await thinking.inputValue(),'medium','thinking preference is selectable for model 4');
      await page.locator('#tmGeminiModel').selectOption('models/gemini-3.8-live');
      await page.waitForFunction(()=>document.querySelector('#tmGeminiThinking').closest('label').hidden);
      assert.equal(await page.locator('#tmGeminiThinking').inputValue(),'off','thinking resets when switching back to 3.8');
      await page.locator('#tmGeminiModel').selectOption('models/gemini-4-live');
      await page.locator('#tmGeminiStart').click();
      await openTurn();
      if(scenario.expectedSession==='search'){
        assert.equal(sessionRequests.at(-1).googleSearch,true);
        assert.equal(sessionRequests.at(-1).privateTools,false);
        await showFixtureAction('fixture_public_prompt');
        assert.equal(await action.isVisible(),false);
        await completeTurn('Search for nearby restaurants',{assistantText:'Here are some nearby options to consider.'});
        assert.match(await page.locator('#tmGeminiReplyText').textContent(),/Here are some nearby options/,
          'non-media grounded responses remain visible');
        assert.deepEqual(searchRequests,['Malayalam comedy','Ambiguous comedy','No matching obscure clip'],'a nearby-restaurants request is not routed to video search');
      }else{
        assert.equal(sessionRequests.at(-1).googleSearch,undefined);
        assert.equal(sessionRequests.at(-1).privateTools,true);
        await showFixtureAction('fixture_confirm_token');
        await action.waitFor({state:'visible'});
        assert.equal(await action.locator('p').textContent(),'Set Fixture light to 30% brightness?');
        await action.getByRole('button',{name:'Confirm'}).evaluate(button=>button.click());
        assert.deepEqual(await actionFrames(),[]);
      }
    }

    const layout=[];
    for(const viewport of viewportCases){
      await page.setViewportSize({width:viewport.width,height:viewport.height});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      layout.push(await page.evaluate(({name,width})=>{
        const panel=document.querySelector('#tmPanel');
        const settings=document.querySelector('#tmGeminiSettings');
        const rect=settings.getBoundingClientRect();
        const controls=[
          ...settings.querySelectorAll('label:not([hidden]) select'),
          ...document.querySelectorAll('#tmGeminiAction:not([hidden]) button, #tmGeminiPlaybackConfirm:not([hidden]) button'),
        ].map(el=>{
          const box=el.getBoundingClientRect();return {width:box.width,height:box.height,right:box.right,left:box.left};
        });
        return {name,width,documentWidth:document.documentElement.scrollWidth,viewportWidth:innerWidth,
          panelWidth:panel.getBoundingClientRect().width,settingsWidth:rect.width,controls};
      },viewport));
      const sample=layout.at(-1);
      assert.ok(sample.documentWidth<=sample.viewportWidth,scenario.name+' '+viewport.name+' has no sideways page scroll');
      assert.ok(sample.panelWidth<=sample.viewportWidth,scenario.name+' '+viewport.name+' panel fits viewport');
      for(const control of sample.controls){
        assert.ok(control.height>=44&&control.width>=44,scenario.name+' '+viewport.name+' controls have 44px touch targets');
        assert.ok(control.left>=0&&control.right<=sample.viewportWidth,scenario.name+' '+viewport.name+' select fits viewport '+JSON.stringify({control,viewportWidth:sample.viewportWidth,panelWidth:sample.panelWidth}));
      }
    }
    if(scenario.expectedSession==='private'){
      await page.setViewportSize({width:390,height:844});
      await action.getByRole('button',{name:'Confirm'}).tap();
      assert.deepEqual(await actionFrames(),[{type:'action_confirm',token:'fixture_confirm_token'}]);
      assert.equal(await action.isVisible(),false);
      await showFixtureAction('fixture_cancel_token');
      await action.getByRole('button',{name:'Cancel'}).tap();
      assert.deepEqual(await actionFrames(),[
        {type:'action_confirm',token:'fixture_confirm_token'},{type:'action_cancel',token:'fixture_cancel_token'},
      ]);
      // Verify RGB color + room alias and Kelvin color-temp action confirmation rendering in real Chrome
      await page.evaluate(()=>{
        const socket=window.fixtureSockets.at(-1);
        socket.emit({type:'action_confirm_request',token:'fixture_rgb_room_tok',turnId:socket.turnId,
          tool:'control_home_light',label:'Living Room Lights',command:'set_color',
          rgbColor:[0,64,255],brightnessPct:60,entityCount:2,countdownMs:5000,expiresAt:Date.now()+12_000});
      });
      await action.waitFor({state:'visible'});
      assert.equal(await action.locator('p').textContent(),'Set Living Room Lights (2 lights) to RGB(0, 64, 255) at 60% brightness?');
      await action.getByRole('button',{name:'Cancel'}).tap();
      await action.waitFor({state:'hidden'});
      await page.evaluate(()=>{
        const socket=window.fixtureSockets.at(-1);
        socket.emit({type:'action_confirm_request',token:'fixture_temp_tok_001',turnId:socket.turnId,
          tool:'control_home_light',label:'Kitchen Light',command:'set_color_temp',
          colorTempKelvin:2700,countdownMs:5000,expiresAt:Date.now()+12_000});
      });
      await action.waitFor({state:'visible'});
      assert.equal(await action.locator('p').textContent(),'Set Kitchen Light to 2700K?');
      await action.getByRole('button',{name:'Cancel'}).tap();
      await action.waitFor({state:'hidden'});
      assert.deepEqual(await actionFrames(),[
        {type:'action_confirm',token:'fixture_confirm_token'},
        {type:'action_cancel',token:'fixture_cancel_token'},
        {type:'action_cancel',token:'fixture_rgb_room_tok'},
        {type:'action_cancel',token:'fixture_temp_tok_001'},
      ]);
      // Private playback tool on Gemini 4 also shows the exact query and waits for a trusted tap.
      await emitPlaybackTool({callId:'priv_call_2',query:'Hindi movie songs',searchOnly:true});
      await page.waitForFunction(()=>window.fixtureSockets.flatMap(s=>s.frames).some(f=>f.type==='playback_tool_result'&&f.callId==='priv_call_2'));
      await completeTurn('Search for Hindi movie songs');
      await playbackConfirm.waitFor({state:'visible'});
      assert.match(await playbackConfirm.locator('p').textContent(),/"Hindi movie songs"/);
      assert.deepEqual(searchRequests,['Malayalam comedy']);
      await playbackConfirm.getByRole('button',{name:'Search video'}).evaluate(button=>button.click());
      assert.deepEqual(searchRequests,['Malayalam comedy'],'untrusted click cannot trigger external video search');
      await playbackConfirm.getByRole('button',{name:'Search video'}).tap();
      await playbackConfirm.waitFor({state:'hidden'});
      assert.deepEqual(searchRequests,['Malayalam comedy','Hindi movie songs']);
      await openTurn();
      await interruptWithLatePlaybackTool('priv_call_interrupted','jazz music');
      assert.equal(await playbackConfirm.isVisible(),false,'interrupted turn cannot create a query confirmation');
      assert.deepEqual(searchRequests,['Malayalam comedy','Hindi movie songs']);
      await openTurn();
      await showFixtureAction('fixture_stop_token');
      await page.locator('#tmGeminiStop').click();
      await action.waitFor({state:'hidden'});
      await page.locator('#tmGeminiStart').click();
      await openTurn();
      await showFixtureAction('fixture_refresh_token');
      await action.waitFor({state:'visible'});
      await page.reload({waitUntil:'domcontentloaded'});
      await page.waitForFunction(()=>document.querySelector('#tmGeminiModel')?.options.length===2);
      assert.equal(await action.isVisible(),false);
      assert.equal(await playbackConfirm.isVisible(),false);
      assert.deepEqual(await actionFrames(),[]);
    }
    assert.deepEqual(errors,[],scenario.name+' browser errors');
    assert.deepEqual(foreignRequests,[],scenario.name+' external network requests');
    results.push({scenario:scenario.name,mode,initial,layout,errors,foreignRequests});
    await context.close();
  }
  console.log(JSON.stringify({environment:'Fixture Google Chrome, real index and TeslaMon UI; mocked capabilities; no provider, mic, credential or device access',results},null,2));
}finally{
  await browser.close();
}
