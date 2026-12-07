import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once,EventEmitter} from 'node:events';
import {WebSocket} from 'ws';
import {createTeslaMonCloudWake} from '../public/teslamon-cloud-wake.js';
import {createTeslaMonWakeWorkerDetector} from '../public/teslamon-wake-worker-client.js';
import {createTeslaMonGeminiCommandSttRelay,TESLAMON_GEMINI_COMMAND_STT_SOCKET,
  TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL} from '../src/lib/teslamon-gemini-command-stt.js';

const settle=()=>new Promise(resolve=>setImmediate(resolve));
const source=()=>{
  const item={stops:0,stop(){item.stops++;}};
  return {item,getTracks:()=>[item],clone:source};
};

test('cloud wake takes nothing on construction and only transfers an exact finalized wake',async()=>{
  const mic=source();
  let requests=0,opts=null,starts=0,closes=0,handed=null;
  let allowed=false;
  const wake=createTeslaMonCloudWake({
    canListen:()=>allowed,getUserMedia:async()=>{requests++;return mic;},
    createCapture:settings=>{opts=settings;return {start:async()=>{starts++;opts.onReady();return true;},dispose:()=>closes++};},
    onWake:info=>{handed=info;return true;},
  });
  assert.equal(requests,0);
  assert.equal(await wake.arm(),false);
  allowed=true;
  assert.equal(await wake.arm(),true);
  assert.equal(requests,1);assert.equal(starts,1);
  assert.equal(opts.wakeListening,true);
  assert.equal(opts.maxDurationMs,60_000);
  assert.notEqual(await opts.getUserMedia(),mic);
  assert.equal(handed,null);
  opts.onTranscript({text:'hey mycroft'});
  await settle();
  assert.equal(handed.keyword,'hey_mycroft');
  assert.equal(handed.stream,mic);
  assert.equal(closes,1);
  assert.equal(mic.item.stops,0);
  assert.equal(wake.active,false);
});

test('stopping during pending permission shuts down the late mic and opens no relay',async()=>{
  const mic=source();let give;
  const wake=createTeslaMonCloudWake({canListen:()=>true,
    getUserMedia:()=>new Promise(resolve=>{give=resolve;}),
    createCapture:()=>{assert.fail('obsolete permit started cloud audio');},
  });
  const arming=wake.arm();
  wake.stop();
  give(mic);
  assert.equal(await arming,false);
  assert.equal(wake.active,false);
  assert.equal(mic.item.stops,1);
});

test('local detector caps queued frames and terminates its WASM worker on Stop',async()=>{
  let worker,audio,node;
  class TestWorker {
    constructor(){worker=this;this.messages=[];this.terminated=0;}
    postMessage(msg){this.messages.push(msg);}
    terminate(){this.terminated++;}
  }
  class TestAudio {
    constructor(){audio=this;this.audioWorklet={addModule:async()=>{}};this.state='running';}
    createMediaStreamSource(){return {connect(){},disconnect(){}};}
    createGain(){return {gain:{},connect(){},disconnect(){}};}
    async close(){this.state='closed';}
  }
  class TestNode {
    constructor(){node=this;this.port={};}
    connect(){} disconnect(){}
  }
  const d=createTeslaMonWakeWorkerDetector({stream:source(),keywords:['hey_mycroft'],
    WorkerClass:TestWorker,AudioContextClass:TestAudio,AudioWorkletNodeClass:TestNode});
  const started=d.start();
  worker.onmessage({data:{type:'ready'}});
  assert.equal(await started,true);
  for(let i=0;i<40;i++)node.port.onmessage({data:new Float32Array(1280)});
  assert.equal(worker.messages.filter(x=>x.type==='frame').length,3);
  await d.stop();
  assert.equal(worker.terminated,1);
  assert.equal(audio.state,'closed');
  assert.equal(node.port.onmessage,null);
});

test('wake relay rejects missing park and exposes neither background nor partial words', {timeout:5000}, async t=>{
  let upstream,setup;
  class FakeUpstream extends EventEmitter {
    constructor(){super();this.readyState=WebSocket.OPEN;}
    send(raw){const data=JSON.parse(raw);if(data.setup){setup=data.setup;this.emit('message',Buffer.from('{"setupComplete":{}}'));}}
    close(){this.readyState=WebSocket.CLOSED;}
    terminate(){this.readyState=WebSocket.CLOSED;}
    publish(content){this.emit('message',Buffer.from(JSON.stringify({serverContent:content})));}
  }
  const relay=createTeslaMonGeminiCommandSttRelay({enabled:true,
    webSocketFactory:()=>{upstream=new FakeUpstream();queueMicrotask(()=>upstream.emit('open'));return upstream;},
    keyProvider:async()=>({key:'fake-unit-only'}),onDiagnostic:()=>{}});
  const origin='https://stream.ameshalex.com';
  const act=(body)=>relay.createSessionTicket({body,principal:{issuer:'mock',subject:'owner',expires_at:Date.now()+60_000}});
  assert.equal(act({mode:'wake',parked:false}).status,400);
  const permit=act({mode:'wake',parked:true});
  assert.equal(permit.status,200);
  const server=http.createServer((_req,res)=>res.end());relay.attach(server);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const socket=new WebSocket('ws://127.0.0.1:'+server.address().port+TESLAMON_GEMINI_COMMAND_STT_SOCKET,
    TESLAMON_GEMINI_COMMAND_STT_SUBPROTOCOL,{headers:{Origin:origin}});
  t.after(async()=>{socket.terminate();relay.close(server);await new Promise(resolve=>server.close(resolve));});
  const messages=[];
  socket.on('message',raw=>messages.push(JSON.parse(raw.toString())));
  await once(socket,'open');
  const ready=once(socket,'message');
  socket.send(JSON.stringify({type:'auth',ticket:permit.body.ticket}));
  await ready;assert.equal(messages.at(-1).type,'ready');assert.equal(setup.tools,undefined);
  upstream.publish({inputTranscription:{text:'hey gemini',finished:false},turnComplete:true});
  upstream.publish({inputTranscription:{text:'I said hey mycroft',finished:true},turnComplete:true});
  await settle();
  assert.equal(messages.length,1);
  const result=once(socket,'message');
  upstream.publish({inputTranscription:{text:'Hey Mycroft, private words',finished:true},turnComplete:true});
  await result;
  assert.deepEqual(messages.at(-1),{type:'final',text:'hey mycroft'});
});
