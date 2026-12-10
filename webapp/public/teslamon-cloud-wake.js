import {createTeslaMonGeminiCommandSttCapture} from './teslamon-gemini-command-stt.js?v=20261210-aura-private-tool-feedback';

const stopStream=stream=>{
  for(const track of stream?.getTracks?.()||[]) try{track.stop();}catch{}
};

// An explicit foreground lease owns the only source stream. The tools-free
// wake relay receives a clone; only a match transfers the original to Live.
export function createTeslaMonCloudWake({
  getUserMedia, createCapture=createTeslaMonGeminiCommandSttCapture,
  canListen=()=>false, onState=()=>{}, onWake=()=>false,
}={}) {
  let active=null, serial=0;
  function stop(reason='Mic off.') {
    serial++;
    const old=active;
    active=null;
    if(old){old.capture?.dispose();stopStream(old.stream);}
    onState('off',reason);
  }
  async function arm() {
    if(active||!canListen()||typeof getUserMedia!=='function')return false;
    const lease=active={id:++serial,stream:null,capture:null};
    const current=()=>active===lease&&serial===lease.id&&canListen();
    onState('connecting','Starting cloud wake. Audio goes to Google while the mic is on.');
    let stream;
    try{
      // Called directly from the parked Start button before any async work.
      stream=await getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
      if(!current()){stopStream(stream);return false;}
      lease.stream=stream;
      const capture=lease.capture=createCapture({
        wakeListening:true,maxDurationMs:60_000,
        getUserMedia:async()=>{
          if(!current()||typeof stream.clone!=='function')throw new Error('Cloud wake microphone unavailable.');
          return stream.clone();
        },
        onReady:()=>{if(current())onState('listening','Mic on · Google is listening for “Hey Gemini” or “Hey Mycroft”.');},
        onError:error=>{if(current())stop(error?.message||'Gemini wake failed. Tap Start to try again.');},
        onState:state=>{
          if(current()&&['empty','cancelled'].includes(state.state))stop('Mic off. Tap Start to listen again.');
        },
        onTranscript:({text})=>{
          if(!current())return;
          if(!['hey gemini','hey mycroft'].includes(text)){stop('Mic off after 60 seconds. Tap Start to listen again.');return;}
          active=null;
          lease.stream=null;
          capture.dispose();
          onState('handoff','Wake phrase heard · starting Gemini Live…');
          void Promise.resolve().then(()=>{
            if(serial!==lease.id||!canListen()){stopStream(stream);return false;}
            return onWake({keyword:text.replaceAll(' ','_'),stream});
          }).then(ok=>{if(!ok)stopStream(stream);},()=>{
            stopStream(stream);
            if(serial===lease.id)onState('off','Gemini Live could not start. Tap Start to try again.');
          });
        },
      });
      const started=await capture.start({submitAtDurationLimit:true});
      if(!started&&current())stop('Could not start Gemini wake. Tap Start to try again.');
      return started&&current();
    }catch(error){
      if(current())stop(error?.name==='NotAllowedError'?'Allow microphone access in browser settings.':'Could not start the cloud microphone.');
      else stopStream(stream);
      return false;
    }
  }
  return Object.freeze({arm,stop,get active(){return active!==null;}});
}
