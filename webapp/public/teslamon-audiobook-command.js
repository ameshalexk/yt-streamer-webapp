// Local intent routing: no model or YouTube lookup is needed for known books.
export const SEED_EDITION = Object.freeze({
  id:'librivox-509',title:'Thus Spake Zarathustra',author:'Friedrich Nietzsche',
  titleAliases:['Thus Spoke Zarathustra','Zarathustra'],
  authorAliases:['Nietzsche','Friedrich Nietzche','Nietzche']
});
export function normalizeAudiobookText(value){
  return String(value||'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ')
    .replace(/\baudio books?\b/g,'audiobook');
}
const aliases=(e,kind)=>[e[kind],...(e[kind+'Aliases']||[])].filter(Boolean).map(normalizeAudiobookText);
const generalAliases=e=>(e.aliases||[]).map(normalizeAudiobookText);
const nameMatches=(name,e)=>aliases(e,'title').includes(name)||aliases(e,'author').includes(name)||generalAliases(e).includes(name);
const choiceNames=(choices)=>choices.map(e=>e.title).join(' or ');
export function parseAudiobookRequest(text,editions=[SEED_EDITION],choice=null){
  let line=normalizeAudiobookText(text).replace(/^(?:(?:please|go ahead and|can you|could you|would you) )+/,'').replace(/ please$/,'');
  if(!line)return null;
  // Explicit music/video/search commands keep their original routing.
  if(/\b(?:youtube|music video|video|song|music|playlist|movie|search|find)\b/.test(line))return null;
  if(choice){
    const reply=line.replace(/^(?:play|resume|continue|choose|replay|the) +/,'');
    const ordinal={'one':0,'first':0,'1':0,'two':1,'second':1,'2':1,'three':2,'third':2,'3':2}[reply.replace(/ (?:one|book)$/,'')];
    const matches=choice.editions.filter(e=>aliases(e,'title').includes(reply)||generalAliases(e).includes(reply));
    const chosen=Number.isInteger(ordinal)?choice.editions[ordinal]:matches.length===1?matches[0]:
      choice.replay&&choice.editions.length===1&&/^(?:yes|replay|replay it)$/.test(line)?choice.editions[0]:null;
    if(chosen)return {kind:'choice',editionId:chosen.id,replay:choice.replay};
  }
  const m=/^(?:resume|continue|play|start|keep playing|replay)(?: playing)?(?: listening to)? (.+)$/.exec(line);
  if(!m)return null;
  let name=m[1].replace(/^(?:the|my|an|a) /,'');
  const explicit=/\baudiobook\b/.test(name);
  if(explicit)name=name.replace(/\baudiobook\b/g,' ').trim().replace(/^by\s+/,'').replace(/\s+by$/,'').replace(/\s+/g,' ');
  name=name.replace(/^(?:the|my) /,'').trim();
  if(!explicit&&!editions.some(e=>nameMatches(name,e)))return null;
  return {kind:name?'named':'generic',name,replay:line.startsWith('replay ')};
}
export function isTeslaMonAudiobookResumeCommand(text,editions,choice){
  return !!parseAudiobookRequest(text,editions,choice);
}
export function resolveAudiobookRequest(request,editions,progress=()=>null){
  if(!request)return {status:'unhandled'};
  let candidates=editions;
  if(request.kind==='choice'){
    const chosen=editions.find(e=>e.id===request.editionId);
    return chosen?{status:'resolved',edition:chosen,replay:!!request.replay}:{status:'unknown',message:'That audiobook is no longer available.'};
  }
  if(request.kind==='named'){
    const titles=editions.filter(e=>aliases(e,'title').includes(request.name));
    candidates=titles.length?titles:editions.filter(e=>aliases(e,'author').includes(request.name)||generalAliases(e).includes(request.name));
    if(!candidates.length)return {status:'unknown',message:'No available audiobook matches '+request.name+'.'};
  }
  if(!candidates.length)return {status:'unknown',message:'No audiobooks are available.'};
  const unfinished=candidates.filter(e=>!progress(e.id)?.bookFinished);
  if(request.replay&&candidates.length===1)return {status:'resolved',edition:candidates[0],replay:true};
  if(!unfinished.length)return {status:'choice',editions:candidates,replay:true,message:'All matching audiobooks are finished. Replay '+choiceNames(candidates)+'?'};
  if(unfinished.length===1)return {status:'resolved',edition:unfinished[0],replay:false};
  if(request.kind==='generic'){
    const recent=unfinished.filter(e=>Number.isFinite(progress(e.id)?.lastPlayedAt)&&progress(e.id).lastPlayedAt>0)
      .sort((a,b)=>progress(b.id).lastPlayedAt-progress(a.id).lastPlayedAt);
    if(recent.length)return {status:'resolved',edition:recent[0],replay:false};
  }
  return {status:'choice',editions:unfinished,replay:false,message:'Which audiobook: '+choiceNames(unfinished)+'?'};
}
// The router owns only this document's disambiguation state. Transport owns
// the media clock, pending gesture and cancellation generation.
export function createAudiobookVoiceRouter({editions,progress,resume}){
  let choice=null;
  return {
    matches(text){return !!parseAudiobookRequest(text,editions(),choice);},
    clearChoice(){choice=null;},
    async run(text,{isCurrent=()=>true,signal}={}){
      if(signal?.aborted||!isCurrent())return {status:'cancelled'};
      const request=parseAudiobookRequest(text,editions(),choice);
      if(!request){choice=null;return {status:'unhandled'};}
      const result=resolveAudiobookRequest(request,editions(),progress);
      if(result.status==='choice'){choice=result;return result;}
      choice=null;
      if(result.status!=='resolved')return result;
      if(signal?.aborted||!isCurrent())return {status:'cancelled'};
      try{
        return await resume(result.edition.id,{replay:result.replay,isCurrent,signal});
      }catch{return {status:'error'};}
    }
  };
}
/** Invoke only the audiobook player belonging to the current document. */
export async function resumeTeslaMonAudiobook(api=globalThis.YTStreamerAudiobooks,text,context={}){
  if(context.signal?.aborted||context.isCurrent?.()===false)return {status:'cancelled'};
  try{
    const result=text&&typeof api?.voice==='function'?await api.voice(text,context):await api?.resume?.();
    if(context.signal?.aborted||context.isCurrent?.()===false)return {status:'cancelled'};
    return ['playing','already-playing','blocked','error','cancelled','unknown','choice','library-unavailable'].includes(result?.status)?result:{status:'error'};
  }catch{return {status:'error'};}
}
