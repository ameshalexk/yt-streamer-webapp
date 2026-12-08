import {WakeWordEngine} from './teslamon-wake-engine.js?v=20261207-bounded-wake';

let engine=null, closed=false, paused=false;
let queue=Promise.resolve();
const report=error=>postMessage({type:'error',message:String(error?.message||error).slice(0,200)});
self.onmessage=({data})=>{
  if(data?.type==='pause'){paused=true;engine?.pause();return;}
  if(data?.type==='resume'){paused=false;engine?.resume();return;}
  if(data?.type==='start'&&!engine&&!closed){
    engine=new WakeWordEngine({
      keywords:data.keywords,
      baseAssetUrl:'/teslamon-wake-assets/models',ortWasmPath:'/teslamon-wake-assets/ort/',
      cooldownMs:2500,
    });
    engine.on('detect',event=>{if(!paused&&!closed)postMessage({type:'wake',event});});
    engine.on('error',error=>{if(!closed)report(error);});
    queue=engine.load().then(()=>{if(!closed)postMessage({type:'ready'});}).catch(error=>{closed=true;report(error);});
    return;
  }
  if(data?.type==='frame'&&data.chunk instanceof Float32Array){
    queue=queue.then(async()=>{
      if(engine&&!paused&&!closed)await engine.processAudioFrame(data.chunk);
    }).catch(report).finally(()=>postMessage({type:'frame_done'}));
  }
};
