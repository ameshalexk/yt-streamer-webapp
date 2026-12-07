// Isolate the ONNX/WASM heap from the page so Stop can actually discard it.
export function createTeslaMonWakeWorkerDetector({
  stream, keywords, onWake=()=>{}, onError=()=>{},
  WorkerClass=globalThis.Worker, AudioContextClass=globalThis.AudioContext||globalThis.webkitAudioContext,
  AudioWorkletNodeClass=globalThis.AudioWorkletNode, timers=globalThis,
}={}) {
  let worker=null, context=null, source=null, node=null, mute=null;
  let stopped=false, paused=false, ready=false, pending=0, startPromise=null, abortStart=null;
  function pause() {
    if(stopped)return;
    paused=true;
    worker?.postMessage({type:'pause'});
  }
  function resume() {
    if(stopped)return;
    paused=false;
    worker?.postMessage({type:'resume'});
  }
  async function stop() {
    if(stopped)return;
    stopped=true;ready=false;paused=true;
    abortStart?.();abortStart=null;
    if(worker){worker.onmessage=null;worker.onerror=null;worker.terminate();worker=null;}
    if(node)node.port.onmessage=null;
    for(const x of [source,node,mute])try{x?.disconnect();}catch{}
    source=node=mute=null;
    const audio=context;context=null;
    if(audio&&audio.state!=='closed')try{await audio.close();}catch{}
  }
  function fail(error){
    if(stopped)return;
    const failure=error instanceof Error?error:new Error(String(error||'Wake detector failed.'));
    void stop();
    onError(failure);
  }
  function start() {
    if(stopped)return Promise.resolve(false);
    if(startPromise)return startPromise;
    startPromise=(async()=>{
      if(!WorkerClass||!AudioContextClass||!AudioWorkletNodeClass)throw new Error('Local wake is unavailable in this browser.');
      context=new AudioContextClass({sampleRate:16000});
      const audio=context;
      worker=new WorkerClass(new URL('./teslamon-wake-worker.js?v=20261207-bounded-wake',import.meta.url),{type:'module'});
      const loaded=new Promise((resolve,reject)=>{
        const timeout=timers.setTimeout(()=>{fail(new Error('Local wake model did not load in time.'));},15_000);
        const finish=(value)=>{timers.clearTimeout(timeout);abortStart=null;resolve(value);};
        abortStart=()=>finish(false);
        worker.onerror=event=>fail(new Error(event?.message||'Local wake worker stopped.'));
        worker.onmessage=({data})=>{
          if(stopped)return;
          if(data?.type==='error')fail(new Error(data.message||'Local wake could not start.'));
          else if(data?.type==='ready')finish(true);
          else if(data?.type==='frame_done')pending=Math.max(0,pending-1);
          else if(data?.type==='wake'&&ready&&!paused&&keywords.includes(data.event?.keyword)){
            pause();onWake(data.event);
          }
        };
        worker.postMessage({type:'start',keywords});
      });
      if(!await loaded||stopped)return false;
      await audio.audioWorklet.addModule('/teslamon-wake-worklet.js');
      if(stopped)return false;
      source=audio.createMediaStreamSource(stream);
      node=new AudioWorkletNodeClass(audio,'teslamon-audio-processor');
      mute=audio.createGain();mute.gain.value=0;
      node.port.onmessage=({data})=>{
        if(!ready||stopped||paused||pending>=3||!(data instanceof Float32Array))return;
        pending++;
        worker.postMessage({type:'frame',chunk:data},[data.buffer]);
      };
      source.connect(node);node.connect(mute);mute.connect(audio.destination);
      if(audio.state==='suspended')await audio.resume();
      if(stopped)return false;
      ready=true;return true;
    })().catch(error=>{fail(error);return false;});
    return startPromise;
  }
  return Object.freeze({start,stop,pause,resume,get active(){return ready&&!stopped&&!paused;}});
}
