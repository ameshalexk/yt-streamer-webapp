// TeslaMon foreground-only openWakeWord microphone lifecycle.
// Neither importing nor creating this controller requests microphone access.
import {normalizeTeslaMonWakeKeywords, teslaMonWakePhraseLabel} from './teslamon-wake-phrases.js?v=20261025-mycroft-rhasspy1';
export function createTeslaMonHandsFree({
  getUserMedia,
  createDetector,
  createCapture,
  createSilenceMonitor = () => ({start: async () => false, stop() {}}),
  onAudio = async () => {},
  onState = () => {},
  onError = () => {},
  duckPlayback = () => () => {},
  getKeywords = () => ['hey_jarvis', 'alexa', 'hey_mycroft', 'hey_rhasspy'],
  isWakeInhibited = () => false,
  shouldHandoffWake = () => false,
  onWakeHandoff = null,
  timers = globalThis,
  commandTimeoutMs = 12_000,
  cooldownMs = 1500,
  pauseDeadlineMs = 2500,
  releaseDetectorForCommands = false,
  armedIdleMs = 0,
} = {}) {
  if (typeof getUserMedia !== 'function' || typeof createDetector !== 'function' ||
      typeof createCapture !== 'function') throw new TypeError('Hands-free requires microphone, detector and capture adapters');

  let phase = 'off', wanted = false, suspended = false, serial = 0;
  let microphone = null, detector = null, recorder = null, silenceMonitor = null;
  let processingAbort = null, pauseAbort = null, handoffAbort = null, cooldownTimer = null, startPromise = null;
  let restorePlayback = null, trackListeners = [];
  let idleTimer = null, detectorTail = Promise.resolve();
  let commandConsumed = false, wakeInvocation = 0, activeInvocation = 0, activeKeywords = ['hey_jarvis', 'alexa', 'hey_mycroft', 'hey_rhasspy'];
  const listeningMessage=()=>`Listening for ${activeKeywords.map(teslaMonWakePhraseLabel).join(', ')}`;

  const current = id => wanted && serial === id;
  const wakeInhibited = () => {
    try { return Boolean(isWakeInhibited()); } catch { return false; }
  };
  const wantsHandoff = (detection) => {
    if (!detection?.keyword || typeof onWakeHandoff !== 'function') return false;
    try { return Boolean(shouldHandoffWake(detection)); } catch { return false; }
  };
  function emit(state, message, metadata = {}) {
    phase = state;
    try { onState({state, message, ...metadata}); } catch {}
  }
  function stopTracks(stream) {
    try { for (const track of stream?.getTracks?.() || []) track.stop(); } catch {}
  }
  function removeTrackListeners() {
    for (const [track, handler] of trackListeners) {
      try {track.removeEventListener?.('ended', handler);} catch {}
    }
    trackListeners = [];
  }
  function stopMonitor() {
    try {silenceMonitor?.stop?.();} catch {}
    silenceMonitor = null;
  }
  function restore() {
    const fn = restorePlayback;
    restorePlayback = null;
    try {fn?.();} catch {}
  }
  function clearCooldown() {
    if(cooldownTimer!==null){timers.clearTimeout(cooldownTimer);cooldownTimer=null;}
  }
  async function stopDetector(engine) {
    try {await engine?.stop?.();} catch {}
  }
  function clearIdle() {
    if(idleTimer!==null){timers.clearTimeout(idleTimer);idleTimer=null;}
  }
  function resetIdle(id) {
    clearIdle();
    if(!current(id)||!(armedIdleMs>0))return;
    idleTimer=timers.setTimeout(()=>{
      idleTimer=null;
      if(current(id))disable('Mic off after inactivity. Tap to listen again.');
    },armedIdleMs);
  }
  function releaseDetector() {
    const old=detector;
    detector=null;
    if(old)detectorTail=detectorTail.then(()=>stopDetector(old));
    return detectorTail;
  }
  function installDetector(id) {
    const work=detectorTail.then(async()=>{
      if(!current(id)||!microphone||suspended)return false;
      const engine=await createDetector({
        stream:microphone,keywords:[...activeKeywords],onWake:metadata=>{void onWake(id,metadata);},
        onError:error=>{if(current(id))fail(error);}
      });
      if(!current(id)||suspended){await stopDetector(engine);return false;}
      detector=engine;
      const started=await engine.start();
      if(!current(id)||suspended||detector!==engine)return false;
      if(started===false)throw new Error('Wake phrase detector could not start');
      return true;
    });
    detectorTail=work.catch(()=>{});
    return work;
  }
  function disable(message='Off') {
    serial++;
    wanted = false; suspended = false; commandConsumed = false;
    clearCooldown();clearIdle();
    processingAbort?.abort(); processingAbort = null;
    pauseAbort?.abort(); pauseAbort = null;
    handoffAbort?.abort(); handoffAbort = null;
    stopMonitor();
    try {recorder?.cancel?.();} catch {}
    recorder = null;
    restore();
    const stream = microphone;
    microphone = null;
    removeTrackListeners();
    // The tracks must stop immediately, even if a model-load promise hangs.
    stopTracks(stream);
    void releaseDetector();
    emit('off',message);
  }
  function fail(error) {
    if(!wanted)return;
    disable();
    const normalized=error instanceof Error?error:new Error(String(error||'Microphone error'));
    emit('error', normalized.name==='NotAllowedError'?
      'Error: Microphone permission denied. Check browser permissions.':
      'Error: '+(normalized.message||'Microphone unavailable'));
    try {onError(normalized);} catch {}
  }
  function pauseDetector() {try {detector?.pause?.();} catch(error) {fail(error);} }
  function resumeDetector() {try {detector?.resume?.();} catch(error) {fail(error);} }
  function resumeListening(id,{message='Waiting to rearm wake detection…'}={}) {
    if(!current(id) || suspended) return;
    clearCooldown();
    emit('cooldown',message,{invocationId:activeInvocation});
    cooldownTimer=timers.setTimeout(()=>{
      cooldownTimer=null;
      if(!current(id)||suspended||recorder||processingAbort||handoffAbort)return;
      if(detector){
        resumeDetector();
        if(current(id))emit('listening',listeningMessage(),{invocationId:activeInvocation});
        return;
      }
      void installDetector(id).then(started=>{
        if(started&&current(id)&&!suspended)emit('listening',listeningMessage(),{invocationId:activeInvocation});
      }).catch(error=>{if(current(id))fail(error);});
    },cooldownMs);
  }
  function finishNoSpeech(id) {
    if(!current(id)||phase!=='recording')return;
    stopMonitor();
    try{recorder?.cancel?.();}catch{}
    recorder=null;
    restore();
    if(wakeInhibited()){
      resumeListening(id);
      return;
    }
    emit('no_speech','No command speech detected.',{invocationId:activeInvocation});
    resumeListening(id,{message:'No command heard · rearming…'});
  }
  function requestSpeechEnd(id) {
    if(!current(id)||phase!=='recording')return;
    stopMonitor();
    try{recorder?.release?.();}catch(error){fail(error);}
  }
  async function processCommand(blob,id) {
    if(commandConsumed||!current(id)||phase!=='recording')return;
    commandConsumed=true;
    stopMonitor();
    recorder=null; // The recorder's stop event already released the clone.
    if(wakeInhibited()){
      restore();
      if(current(id))resumeListening(id);
      return;
    }
    emit('processing','Transcribing command locally…',{invocationId:activeInvocation});
    const controller = new AbortController();
    processingAbort = controller;
    try {
      if(releaseDetectorForCommands)await releaseDetector();
      if(!current(id)||controller.signal.aborted||wakeInhibited())return;
      await onAudio(blob,{signal:controller.signal,invocationId:activeInvocation,isCurrent:()=>current(id)&&!controller.signal.aborted&&!wakeInhibited()});
    } catch(error) {
      if(current(id)&&!controller.signal.aborted) {
        try{onError(error);}catch{}
      }
    } finally {
      if(processingAbort===controller)processingAbort=null;
      restore();
      if(current(id))resumeListening(id);
    }
  }
  async function onWake(id, detection = {}) {
    if(!current(id)||suspended||phase!=='listening'||recorder||pauseAbort||handoffAbort||wakeInhibited())return;
    if(detection?.keyword && !activeKeywords.includes(detection.keyword))return;
    const keyword=activeKeywords.includes(detection?.keyword)?detection.keyword:null;
    const score=Number.isFinite(detection?.score)?detection.score:undefined;
    const handoff=keyword?wantsHandoff({keyword,score}):false;
    commandConsumed=false;
    activeInvocation=++wakeInvocation;
    resetIdle(id);
    pauseDetector();
    if(releaseDetectorForCommands)void releaseDetector();
    if(!current(id))return;
    const controller=new AbortController();
    pauseAbort=controller;
    emit('preparing',handoff?'Pausing playback before Gemini Live…':'Pausing playback before recording…',{
      keyword,score,invocationId:activeInvocation,handoff,
    });
    let deadline=null,timedOut=false;
    // Abort marks the queued/active pause as obsolete. A late result must
    // never create a recorder or resume video for this invocation.
    const pauseWork=Promise.resolve().then(()=>duckPlayback({signal:controller.signal}));
    // Handle eventual late cleanups without reviving capture.
    void pauseWork.then(cleanup=>{
      if(timedOut||controller.signal.aborted||!current(id)){
        try{cleanup?.();}catch{}
      }
    },()=>{});
    try {
      const cleanup=await Promise.race([
        pauseWork,
        new Promise((_,reject)=>{
          deadline=timers.setTimeout(()=>{
            timedOut=true;
            controller.abort();
            reject(new Error('Playback pause timed out'));
          },pauseDeadlineMs);
        }),
      ]);
      if(deadline!==null){timers.clearTimeout(deadline);deadline=null;}
      if(pauseAbort===controller)pauseAbort=null;
      if(!current(id)||controller.signal.aborted)return;
      if(wakeInhibited()){
        try{cleanup?.();}catch{}
        resumeListening(id);
        return;
      }
      restorePlayback=typeof cleanup==='function'?cleanup:null;
      if(handoff){
        if(!wantsHandoff({keyword,score})){
          restore();
          resumeListening(id);
          return;
        }
        if(!microphone||typeof microphone.clone!=='function'){
          throw new Error('Microphone stream cloning is unsupported');
        }
        const clonedStream=microphone.clone();
        const handoffController=new AbortController();
        handoffAbort=handoffController;
        emit('handed_off',`“${teslaMonWakePhraseLabel(keyword)}” handed off to Gemini Live.`,{
          keyword,score,invocationId:activeInvocation,handoff:true,
        });
        try{
          await onWakeHandoff({
            keyword,
            score,
            invocationId:activeInvocation,
            signal:handoffController.signal,
            stream:clonedStream,
          });
        }catch(error){
          if(current(id)&&!handoffController.signal.aborted){
            try{onError(error);}catch{}
          }
        }finally{
          stopTracks(clonedStream);
          if(handoffAbort===handoffController)handoffAbort=null;
          restore();
          if(current(id))resumeListening(id,{message:'Rearming local wake…'});
        }
        return;
      }
      recorder=createCapture({
        getUserMedia:async()=>{
          if(!current(id)||controller.signal.aborted||!microphone)
            throw new Error('Microphone was turned off');
          if(typeof microphone.clone!=='function')throw new Error('Microphone stream cloning is unsupported');
          return microphone.clone();
        },
        maxDurationMs:commandTimeoutMs,
        onAudio:blob=>{void processCommand(blob,id);},
        onState:info=>{
          if(!current(id))return;
          if(info.state==='empty')finishNoSpeech(id);
          if(info.state==='complete' && !commandConsumed) {
            queueMicrotask(()=>{if(current(id)&&phase==='recording'&&!commandConsumed)finishNoSpeech(id);});
          }
        },
        onError:error=>{if(current(id))fail(error);}
      });
      const capture=recorder;
      const started=await capture.start();
      if(!current(id)||controller.signal.aborted||wakeInhibited()){
        try{capture.cancel?.();}catch{}
        if(recorder===capture)recorder=null;
        restore();
        if(current(id)&&!controller.signal.aborted)resumeListening(id);
        return;
      }
      if(!started){
        try{capture.cancel?.();}catch{}
        recorder=null;
        restore();
        emit('no_speech','No command recording started.',{invocationId:activeInvocation});
        resumeListening(id,{message:'No command captured · rearming…'});
        return;
      }
      emit('recording',keyword ? `“${teslaMonWakePhraseLabel(keyword)}” detected. Recording one command.` :
        'Recording one command.',{
        keyword,score:Number.isFinite(detection?.score)?detection.score:undefined,invocationId:activeInvocation,
      });
      silenceMonitor=createSilenceMonitor({
        stream:microphone,
        onSpeechEnd:()=>requestSpeechEnd(id),
        onNoSpeech:()=>finishNoSpeech(id),
      });
      const monitor=silenceMonitor;
      void Promise.resolve(monitor?.start?.()).catch(()=>{});
    } catch(error) {
      if(current(id)&&wakeInhibited()){
        try{recorder?.cancel?.();}catch{}
        recorder=null;stopMonitor();restore();
        resumeListening(id);
      }else if(current(id)&&!controller.signal.aborted){
        try{recorder?.cancel?.();}catch{}
        recorder=null;stopMonitor();restore();
        emit('recovering',String(error?.message||'Could not pause playback')+'. Try wake again.',{invocationId:activeInvocation});
        resumeListening(id,{message:'Pause failed · rearming…'});
      }else if(current(id)&&timedOut){
        try{recorder?.cancel?.();}catch{}
        recorder=null;stopMonitor();restore();
        emit('recovering','Playback pause timed out. Try wake again.',{invocationId:activeInvocation});
        resumeListening(id,{message:'Pause timed out · rearming…'});
      }
    } finally {
      if(deadline!==null)timers.clearTimeout(deadline);
      if(pauseAbort===controller)pauseAbort=null;
    }
  }
  function enable() {
    if(wanted)return startPromise??Promise.resolve(true);
    let requested;
    try { requested=normalizeTeslaMonWakeKeywords(getKeywords()); } catch { requested=null; }
    if(!requested) {
      emit('error','Select at least one valid wake phrase before turning Mic On.');
      return Promise.resolve(false);
    }
    activeKeywords=[...requested];
    wanted=true;suspended=false;
    const id=++serial;
    emit('starting','Requesting microphone permission…');
    resetIdle(id);
    const promise=(async()=>{
      let stream;
      try {
        stream=await getUserMedia({audio:{
          echoCancellation:true,noiseSuppression:true,autoGainControl:true
        }});
        if(!current(id)){stopTracks(stream);return false;}
        if(!stream?.getAudioTracks?.().some(t=>t.readyState!=='ended')) {
          stopTracks(stream);throw new Error('Microphone is disconnected');
        }
        microphone=stream;
        for(const track of stream.getAudioTracks()){
          const handler=()=>{if(current(id))fail(new Error('Microphone disconnected'));};
          track.addEventListener?.('ended',handler);
          trackListeners.push([track,handler]);
        }
        const started=await installDetector(id);
        if(!started||!current(id))return false;
        emit('listening',listeningMessage());
        return true;
      }catch(error){
        if(current(id))fail(error);
        else if(stream&&stream!==microphone)stopTracks(stream);
        return false;
      }
    })();
    startPromise=promise;
    void promise.finally(()=>{if(startPromise===promise)startPromise=null;});
    return promise;
  }
  // Accept the first command on page entry without requiring wake-word audio.
  // Reuse the exact same bounded pause, capture, STT and cooldown lifecycle.
  function startCommand() {
    if(!current(serial)||suspended||phase!=='listening'||recorder||pauseAbort||handoffAbort||wakeInhibited())return false;
    void onWake(serial,{});
    return true;
  }
  function suspend() {
    if(!wanted || suspended)return false;
    if(phase==='recording'||phase==='processing'||phase==='starting'||phase==='handed_off'||handoffAbort)return false;
    suspended=true;
    clearCooldown();
    pauseDetector();
    if(releaseDetectorForCommands)void releaseDetector();
    resetIdle(serial);
    emit('listening','Wake listening paused for hold-to-talk');
    return true;
  }
  function resume() {
    if(!wanted||!suspended)return false;
    suspended=false;
    resumeListening(serial);
    return true;
  }
  return Object.freeze({
    enable,disable,suspend,resume,startCommand,
    waitForDetectorRelease:()=>detectorTail,
    get state(){return phase;},
    get enabled(){return wanted;},
    get suspended(){return suspended;},
  });
}
