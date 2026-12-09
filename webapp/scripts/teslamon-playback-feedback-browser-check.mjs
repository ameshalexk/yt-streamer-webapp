// Real Aura and Gemini Live client, with fixture-only wake, audio, socket and same-tab lookup.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../public');
const origin='https://stream.ameshalex.com';
const socketPath='/api/teslamon/gemini-live';
const contentTypes={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript',
  '.css':'text/css','.svg':'image/svg+xml','.json':'application/json'};
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');
  const file=path.resolve(root,decodeURIComponent(url.pathname.slice(1)||'index.html'));
  if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}
  try{
    const body=await readFile(file);
    res.writeHead(200,{'content-type':contentTypes[path.extname(file)]||'application/octet-stream'});
    res.end(body);
  }catch{res.writeHead(404);res.end();}
});
await new Promise((resolve,reject)=>{
  server.once('error',reject);
  server.listen(0,'127.0.0.1',resolve);
});
const local='http://127.0.0.1:'+server.address().port;
let browser;
try{
  browser=await chromium.launch({
    executablePath:process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless:true,
    args:['--mute-audio','--disable-background-networking','--no-first-run'],
  });
  for(const ui of ['classic','new']){
    for(const [width,height] of [[320,568],[375,812],[390,844],[430,932],[768,1024],[844,390]]){
      const context=await browser.newContext({viewport:{width,height},hasTouch:true,serviceWorkers:'block'});
      try{
        await context.addInitScript(()=>{
          localStorage.setItem('ytStreamerTeslaMonVoiceMode','gemini');
          window.__audioFixture={cueStarts:0,gestureResumes:0};
          const node=()=>({connect(){},disconnect(){}});
          window.AudioContext=class {
            state='suspended';
            currentTime=0;
            sampleRate=48000;
            destination={};
            resume(){
              if(navigator.userActivation.isActive){
                this.state='running';
                window.__audioFixture.gestureResumes++;
              }
              return Promise.resolve();
            }
            close(){this.state='closed';return Promise.resolve();}
            createBuffer(_channels,length,rate){
              const pcm=new Float32Array(length);
              return {duration:length/rate,copyToChannel:data=>pcm.set(data),getChannelData:()=>pcm};
            }
            createBufferSource(){
              return {...node(),start(){
                window.__audioFixture.cueStarts++;
                setTimeout(()=>this.onended?.(),10);
              },stop(){}};
            }
            createMediaStreamSource(){return node();}
            createGain(){return {...node(),gain:{value:0}};}
            createScriptProcessor(){return node();}
          };
          navigator.mediaDevices.getUserMedia=async()=>{throw new Error('Real microphone request in fixture');};
        });
        const page=await context.newPage();
        page.setDefaultTimeout(8_000);
        const privateTools=width===768;
        const capabilities={codexAvailable:true,geminiLiveAvailable:true,geminiCommandSttAvailable:true,
          geminiLiveToolsAvailable:privateTools,geminiLiveCapabilities:{playbackEnabled:true}};
        const session={mode:'handsfree',googleSearch:false,privateTools};
        await page.route('**/*',async route=>{
          const url=new URL(route.request().url());
          if(url.origin!==origin)return route.abort();
          if(url.pathname==='/api/teslamon/capabilities')return route.fulfill({json:capabilities});
          if(url.pathname===socketPath+'/session')return route.fulfill({json:{
            ...session,status:'ok',ticket:'x'.repeat(43),socketPath,subprotocol:'teslamon-gemini-live.v1',
            model:'models/gemini-3.8-live',thinkingLevel:'off',
          }});
          if(url.pathname==='/teslamon-cloud-wake.js')return route.fulfill({
            contentType:'text/javascript',
            body:`export function createTeslaMonCloudWake({onWake}){
              return {active:false,async arm(){
                const track={readyState:'live',stop(){}};
                const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
                window.__fixtureWake=()=>{void onWake({keyword:'hey_gemini',stream});};
                return true;
              },stop(){}};
            }`,
          });
          if(url.pathname.startsWith('/api/'))return route.fulfill({json:[]});
          const response=await route.fetch({url:local+url.pathname+url.search,maxRedirects:0});
          await route.fulfill({response});
        });
        const fixture=width===320||width===390||width===768?
          {text:"Play MKBHD's latest video",query:'MKBHD',sort:'newest',
            expected:privateTools?'confirmation_required':'candidate_ready'}:
          {text:'Play Kalyanaraman, the Malayalam movie',query:'Kalyanaraman, the Malayalam movie',
            expected:width===844?'cancelled':width===430?'failed':'no_results'};
        let socket;
        const results=[];
        let receiveResult;
        const resultFrame=new Promise(resolve=>{receiveResult=resolve;});
        await page.routeWebSocket('**/*',ws=>{
          if(new URL(ws.url()).pathname!==socketPath){ws.close();return;}
          socket=ws;
          ws.onMessage(frame=>{
            if(typeof frame!=='string')return;
            const msg=JSON.parse(frame);
            if(msg.type==='auth')ws.send(JSON.stringify({type:'ready',...session,
              accessExpiresAt:Date.now()+30_000,capabilities:{playbackEnabled:true}}));
            if(msg.type==='turn_start'){
              ws.send(JSON.stringify({type:'listening',turnId:'fixture-turn'}));
              ws.send(JSON.stringify({type:'transcript',role:'user',turnId:'fixture-turn',text:fixture.text}));
              ws.send(JSON.stringify({type:'responding'}));
              const {query,source}=fixture;
              ws.send(JSON.stringify({type:'playback_tool_request',callId:'fixture-call',turnId:'fixture-turn',
                tool:'play_youtube_video',query,searchOnly:false,expiresAt:Date.now()+8_000,
                ...(source?{source}:{})}));
            }
            if(msg.type==='playback_tool_result'){
              results.push(msg);
              receiveResult(msg);
            }
          });
        });
        await page.goto(origin+'/?ui='+ui,{waitUntil:'domcontentloaded'});
        const aura=page.locator('#tmAura');
        const mic=aura.locator('.ta-voice-mic');
        await mic.waitFor({state:'visible'});
        const dimensions=await mic.boundingBox();
        assert.ok(dimensions&&dimensions.width>=44&&dimensions.height>=44,'Aura mic touch target');
        await page.evaluate(()=>{
          window.__lookupCalls=0;
          window.__playCalls=0;
          const state={playback_phase:'idle',media_id:'',mode:'native'};
          window.YTStreamerMediaAgent={
            get_player_state:()=>state,get_playback_revision:()=>1,
            async execute(action){
              if(action==='search_media'){
                window.__lookupCalls++;
                return await new Promise(resolve=>{window.__finishLookup=resolve;});
              }
              if(action==='play_media')window.__playCalls++;
              return {status:'completed',state};
            },
          };
        });
        await mic.click();
        assert.ok(await page.evaluate(()=>window.__audioFixture.gestureResumes)>0,'parked gesture unlocks output');
        await page.evaluate(()=>window.__fixtureWake());
        const status=aura.locator('.ta-voice-status');
        if(!privateTools){
          await page.waitForFunction(()=>window.__lookupCalls===1);
          assert.match(await status.innerText(),/Searching for a video/i);
        }else{
          const approval=aura.locator('#tmGeminiPlaybackApprove');
          await approval.waitFor({state:'visible'});
          await approval.focus();
          assert.ok(await approval.evaluate(button=>document.activeElement===button),'approval is inside Aura focus trap');
          assert.equal(await page.evaluate(()=>window.__lookupCalls),0,'private session waits for a trusted approval');
        }
        await page.waitForFunction(()=>window.__audioFixture.cueStarts>0);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'page overflow');
        if(fixture.expected==='cancelled'){
          socket.send(JSON.stringify({type:'playback_tool_cancelled',turnId:'fixture-turn',callId:'fixture-call',
            code:'tool_call_cancelled'}));
          await page.waitForFunction(()=>!document.querySelector('#tmAura .ta-voice-status')?.textContent.includes('Searching for a video'));
          await page.evaluate(()=>window.__finishLookup({status:'completed',result:{newestFirst:true,results:[]}}));
          socket.close();
          assert.deepEqual(results,[]);
          assert.equal(await page.evaluate(()=>window.__playCalls),0);
          console.log(`PASS ${ui} ${width}×${height} cancelled lookup discarded`);
          continue;
        }
        if(!privateTools){
          const outcome=fixture.expected==='failed'?{status:'failed'}:{status:'completed',result:{newestFirst:true,results:
            fixture.expected==='candidate_ready'?[{media_id:'newmkbhd001',title:'MKBHD Fixture Review',creator:'MKBHD'}]:[],
          }};
          await page.evaluate(value=>window.__finishLookup(value),outcome);
        }
        await page.waitForFunction(expected=>{
          const message=document.querySelector('#tmAura .ta-voice-status')?.textContent||'';
          return new RegExp(expected,'i').test(message);
        },{candidate_ready:'queued',no_results:'no matching video',failed:'couldn.t complete',
          confirmation_required:'confirm on screen'}[fixture.expected]);
        await page.waitForFunction(count=>window.__audioFixture.cueStarts>=count,privateTools?1:2);
        const reply=await Promise.race([resultFrame,page.waitForTimeout(2_000).then(()=>null)]);
        assert.equal(reply?.status,fixture.expected,'same-turn result reaches the relay');
        assert.deepEqual(results.map(result=>result.status),[fixture.expected]);
        assert.equal(await page.evaluate(()=>window.__playCalls),0,'queued is not observed playing');
        socket?.close();
        console.log(`PASS ${ui} ${width}×${height} ${fixture.expected} gesture, acknowledgment and outcome`);
      }finally{await context.close();}
    }
  }
}finally{
  await browser?.close();
  await new Promise(resolve=>server.close(resolve));
}
