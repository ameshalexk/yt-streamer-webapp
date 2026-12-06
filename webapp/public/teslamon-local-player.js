// TeslaMon: this-tab-only player coordinator.
// Intentionally does not use the remote browser registry, selected-device
// persistence, WebSockets, global controller or another tab's identity.
// Explicit play requests use the first valid ranked search hit in this tab.
const ACTIONS=new Set([
  'search_and_play','pause','resume','get_playback_state',
  'request_fullscreen','exit_fullscreen'
]);
const VIDEO=/^[a-zA-Z0-9_-]{11}$/;
const PHASES=new Set(['idle','playing','paused','buffering','ended','failed','needs_user_gesture']);
const MODES=new Set(['native','in_page','none','unknown']);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const PREVIEW_ACTION='preview_search';
const PREVIEW_MAX_POLLS=30;
const PREVIEW_MAX_CANDIDATES=3;
// Only explicit, locally parsed "play <title>" commands may skip Codex
// candidate selection. Require a strong literal match to the FIRST ranked
// result; ambiguous titles, generic searches, and assistant-generated plans
// continue through the existing selector rather than silently choosing media.
export function directRankedCandidate(query,candidates){
  if(typeof query!=='string'||!Array.isArray(candidates)||!candidates.length)return null;
  const tokens=text=>String(text).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu,' ').trim().split(/\s+/u).filter(Boolean);
  const ignored=new Set(['the','a','an','of','and','in','to','on','for','youtube','video','videos','movie','movies','song','songs','official','please','me','some']);
  const words=tokens(query).filter(token=>!ignored.has(token));
  if(words.join('').length<4||words.every(word=>/^(?:anything|something|random|another|latest|newest|most|recent)$/.test(word)))return null;
  const first=candidates[0];
  if(!plain(first)||!VIDEO.test(first.media_id||''))return null;
  const title=tokens(first.title||'');
  if(!words.every(token=>title.includes(token)))return null;
  return 0;
}
const fail=(code,status='failed')=>({status,code});
const supported=(intent)=>{
  if(!plain(intent)||!ACTIONS.has(intent.tool)||!plain(intent.args))return false;
  const keys=Object.keys(intent.args);
  if(intent.tool!=='search_and_play')return keys.length===0;
  return keys.length===1&&keys[0]==='query'&&
    typeof intent.args.query==='string'&&
    intent.args.query.trim().length>=2&&intent.args.query.trim().length<=120&&
    !/^(?:https?:\/\/|www\.)/i.test(intent.args.query.trim());
};
const isMkbhdCreator=value=>/^(?:mkbhd|marques brownlee)$/i.test(String(value||'').trim());
function delay(ms,signal){
  if(signal?.aborted)return Promise.resolve();
  return new Promise(resolve=>{
    const finish=()=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',finish);
      resolve();
    };
    const timer=setTimeout(finish,ms);
    signal?.addEventListener('abort',finish,{once:true});
  });
}
const previewWords=value=>String(value||'').normalize('NFKC').toLowerCase()
  .replace(/\bmarques\s+brownlee\b/g,'mkbhd').match(/[\p{L}\p{M}\p{N}]+/gu)||[];
const previewIgnored=new Set(['the','a','an','of','in','to','on','for','from','by','youtube',
  'latest','newest','recent','videos','video','upload','uploads','about','please','play']);
function eligiblePreviewItem(item){
  const title=typeof item?.title==='string'?item.title.trim():'';
  return plain(item)&&VIDEO.test(item.media_id||'')&&title&&title!==item.media_id&&
    !/^\[?(?:private video|deleted video|video unavailable|unavailable video)\]?$/i.test(title)&&
    !item.is_upcoming&&item.available!==false&&item.playable!==false&&
    !['private','premium_only','subscriber_only','needs_auth','unavailable','deleted','blocked'].includes(item.availability);
}
export function createTeslaMonLocalPlayer({
  getPlayer=()=>globalThis.YTStreamerMediaAgent,
  selectCandidate=async()=>({status:'unavailable'}),
  sleep=delay
}={}){
  if(typeof getPlayer!=='function'||typeof sleep!=='function')
    throw new TypeError('invalid_local_player_dependencies');
  let busy=false;
  const previewPins=new WeakMap();
  const sameRevision=(a,b)=>{
    try{return JSON.stringify(a)===JSON.stringify(b);}catch{return false;}
  };
  const revisionFromState=state=>plain(state)?{
    media_id:typeof state.media_id==='string'?state.media_id:'',
    playback_phase:typeof state.playback_phase==='string'?state.playback_phase:'unknown',
    current_time:Number.isFinite(state.current_time)?state.current_time:null
  }:null;
  const stateResult=(state,expectedAction)=>{
    if(!plain(state)||!PHASES.has(state.playback_phase))
      return fail('player_state_unavailable','uncertain');
    const phase=state.playback_phase;
    const fullscreenMode=MODES.has(state.fullscreen_kind)?state.fullscreen_kind:'unknown';
    if(expectedAction){
      const confirmed={
        pause:phase==='paused',
        resume:phase==='playing',
        request_fullscreen:fullscreenMode==='native'||fullscreenMode==='in_page',
        exit_fullscreen:fullscreenMode==='none'
      }[expectedAction];
      if(!confirmed)return {
        status:'accepted',code:'state_not_yet_confirmed',
        playbackPhase:phase,fullscreenMode
      };
    }
    return {status:'observed',playbackPhase:phase,fullscreenMode};
  };
  async function snapshot(player){
    const result=await player.execute('get_player_state',{});
    if(!plain(result)||result.status!=='completed')
      return fail('player_state_unavailable','uncertain');
    return stateResult(result.state);
  }
  async function resolvePreview(intent,{signal,isCurrent=()=>true,playbackRevision}={}){
    if(!plain(intent)||intent.tool!==PREVIEW_ACTION||!plain(intent.args)||
       Object.keys(intent.args).some(k=>!['query','source'].includes(k))||
       typeof intent.args.query!=='string'||intent.args.query.trim().length<2||
       intent.args.query.trim().length>120||
       (intent.args.source!==undefined&&intent.args.source!=='latest_mkbhd'))
      return fail('invalid_preview_request');
    let player;
    try{player=getPlayer();}catch{return fail('local_player_not_ready','offline');}
    if(!player||typeof player.execute!=='function')return fail('local_player_not_ready','offline');
    try{
      if(signal?.aborted||!isCurrent())return fail('preview_cancelled','uncertain');
      const initial=await player.execute('get_player_state',{});
      if(initial?.status!=='completed'||!plain(initial.state))return fail('playback_revision_unavailable','uncertain');
      if(signal?.aborted||!isCurrent())return fail('preview_cancelled','uncertain');
      const baseline=playbackRevision===undefined?revisionFromState(initial.state):playbackRevision;
      const found=await player.execute('search_media',{query:intent.args.query.trim(),limit:8,
        ...(intent.args.source?{source:intent.args.source}:{})},{signal,expectedPlaybackRevision:baseline,intentOwner:'preview'});
      if(signal?.aborted||!isCurrent())return fail('preview_cancelled','uncertain');
      if(found?.status==='unavailable')return fail('preview_search_unavailable','offline');
      if(found?.status!=='completed'||!Array.isArray(found?.result?.results))return fail('preview_search_failed');
      if(!found.result.results.length)return fail('preview_no_results');
      const seen=new Set();
      const candidates=[];
      for(const item of found.result.results.slice(0,8)){
        if(!eligiblePreviewItem(item)||seen.has(item.media_id))continue;
        seen.add(item.media_id);
        candidates.push(item);
      }
      if(!candidates.length)return fail('preview_no_eligible_results');
      let ranked=[],autoPlay=false;
      if(intent.args.source==='latest_mkbhd'){
        ranked=candidates.filter(item=>isMkbhdCreator(item.creator)).slice(0,PREVIEW_MAX_CANDIDATES);
        autoPlay=ranked.length>0;
      }else{
        const words=[...new Set(previewWords(intent.args.query).filter(word=>!previewIgnored.has(word)))];
        const wordSet=new Set(words);
        const scored=[];
        for(const item of candidates){
          if(words.includes('mkbhd')&&!isMkbhdCreator(item.creator))continue;
          const titleTokens=previewWords(item.title);
          const title=new Set(titleTokens),creator=new Set(previewWords(item.creator));
          if(!words.length||!words.every(word=>title.has(word)||creator.has(word)))continue;
          const base=words.reduce((total,word)=>total+(title.has(word)?4:2),0);
          const titleMeaningful=[...new Set(titleTokens.filter(word=>!previewIgnored.has(word)))];
          const exactTitle=titleMeaningful.length>0&&
            titleMeaningful.every(word=>wordSet.has(word))&&
            words.some(word=>title.has(word))?1:0;
          scored.push({item,score:base+exactTitle});
        }
        scored.sort((a,b)=>b.score-a.score);
        const top=scored.slice(0,PREVIEW_MAX_CANDIDATES);
        ranked=top.map(entry=>entry.item);
        autoPlay=top.length===1||(top.length>1&&top[0].score>top[1].score);
      }
      if(!ranked.length)return fail('preview_no_relevant_results');
      const query=intent.args.query.trim();
      const group={committed:false,items:[]};
      const pinnedCandidates=Object.freeze(ranked.map(item=>{
        const preview=Object.freeze({media_id:item.media_id,title:item.title.trim().slice(0,180),
          creator:typeof item.creator==='string'?item.creator.trim().slice(0,120):'',
          query,playbackRevision:baseline});
        previewPins.set(preview,{media_id:item.media_id,baseline,adapterPin:item.adapterPin,group});
        group.items.push(preview);
        return preview;
      }));
      return {status:'resolved',autoPlay,preview:autoPlay?pinnedCandidates[0]:null,candidates:pinnedCandidates};
    }catch{return fail('preview_resolution_uncertain','uncertain');}
  }
  async function commitPreview(preview,{signal,isCurrent=()=>true,expectedPlaybackRevision}={}){
    if(!plain(preview)||!previewPins.has(preview))return fail('invalid_preview_selection');
    const pin=previewPins.get(preview);
    if(pin.group?.committed)return fail('invalid_preview_selection');
    if(pin.group){
      pin.group.committed=true;
      for(const item of pin.group.items)previewPins.delete(item);
    }else previewPins.delete(preview);
    if(signal?.aborted||!isCurrent())return fail('preview_cancelled','uncertain');
    if(expectedPlaybackRevision!==undefined&&!sameRevision(pin.baseline,expectedPlaybackRevision))
      return fail('playback_changed_since_preview','uncertain');
    let player;
    try{player=getPlayer();}catch{return fail('local_player_not_ready','offline');}
    if(!player||typeof player.execute!=='function')return fail('local_player_not_ready','offline');
    try{
      if(signal?.aborted||!isCurrent())return fail('preview_cancelled','uncertain');
      // The adapter's revision is the authoritative app revision. Also guard
      // against a changed player state when no revision was supplied.
      if(expectedPlaybackRevision===undefined){
        const live=await player.execute('get_player_state',{});
        if(live?.status!=='completed'||!sameRevision(pin.baseline,revisionFromState(live.state)))
          return fail('playback_changed_since_preview','uncertain');
      }
      if(signal?.aborted||!isCurrent())return fail('preview_cancelled','uncertain');
      const result=await player.execute('play_media',{media_id:pin.media_id},
        {signal,expectedPlaybackRevision:expectedPlaybackRevision??pin.baseline,intentOwner:'preview',previewPin:pin.adapterPin});
      if(result?.status==='needs_user_gesture')return fail('needs_user_gesture','needs_user_gesture');
      if(!['completed','accepted','playing','buffering'].includes(result?.status))
        return fail('playback_command_failed',result?.status==='unsupported'?'unsupported':'failed');
      return {status:'accepted',code:'preview_committed',mediaId:pin.media_id};
    }catch{return fail('preview_commit_uncertain','uncertain');}
  }
  async function run(intent,{originalRequest='',signal,isCurrent=()=>true,explicitLocalPlay=false}={}){
    if(!supported(intent))return fail('invalid_local_playback_intent');
    if(busy)return fail('target_busy');
    let player;
    try{player=getPlayer();}catch{return fail('local_player_not_ready','offline');}
    if(!player||typeof player.execute!=='function')
      return fail('local_player_not_ready','offline');
    busy=true;
    try{
      if(intent.tool==='get_playback_state')return await snapshot(player);
      if(intent.tool==='search_and_play'){
        // Playback intent is explicit. Search ranking decides the default;
        // invalid catalog entries are ignored, never used for playback.
        const query=intent.args.query.trim();
        const latestMkbhd=/\b(latest|newest|most recent)\b/i.test(query)&&
          /\b(mkbhd|marques brownlee)\b/i.test(query);
        const found=await player.execute('search_media',{query,limit:8,
          ...(latestMkbhd?{source:'latest_mkbhd'}:{})},{signal});
        if(signal?.aborted||!isCurrent())return fail('candidate_selection_uncertain','uncertain');
        if(found?.status!=='completed'||!Array.isArray(found?.result?.results))
          return fail('search_failed');
        const candidates=found.result.results.slice(0,8).filter(item=>
          plain(item)&&VIDEO.test(item.media_id||'')).map(item=>({
            media_id:item.media_id,
            title:typeof item.title==='string'?item.title.slice(0,180):'',
            creator:typeof item.creator==='string'?item.creator.slice(0,120):'',
            duration:Number.isFinite(item.duration_seconds)&&item.duration_seconds>=0&&
              item.duration_seconds<=86400?item.duration_seconds:null
          }));
        if(!candidates.length)return fail('no_results');
        // The user's own bounded "play <title>" request can choose a strong
        // first-ranked literal title match without waiting on Codex quota.
        // All other search results retain the existing cautious AI selector.
        const explicitLatestMkbhd=latestMkbhd&&
          /^(?:the )?(?:latest|newest|most recent) (?:(?:mkbhd|marques brownlee)(?: (?:video|upload))?|(?:video|upload) from (?:mkbhd|marques brownlee))$/i.test(query);
        const directIndex=explicitLocalPlay?
          (explicitLatestMkbhd?0:directRankedCandidate(query,candidates)):null;
        let selection;
        if(directIndex!==null)selection={status:'selected',index:directIndex};
        else try{selection=await selectCandidate({originalRequest:String(originalRequest).slice(0,220),query,
          candidates,signal});}catch{return fail('candidate_selection_uncertain','uncertain');}
        if(signal?.aborted||!isCurrent())return fail('candidate_selection_uncertain','uncertain');
        if(!selection||selection.status!=='selected'||!Number.isInteger(selection.index)||
           selection.index<0||selection.index>=candidates.length)
          return fail(selection?.status==='ambiguous'?'candidate_selection_ambiguous':'candidate_selection_uncertain','uncertain');
        const mediaId=candidates[selection.index].media_id;
        const result=await player.execute('play_media',{media_id:mediaId},{signal});
        if(signal?.aborted||!isCurrent())return fail('playback_superseded','uncertain');
        if(result?.status==='needs_user_gesture')return fail('needs_user_gesture','needs_user_gesture');
        if(!['completed','accepted','playing','buffering'].includes(result?.status))
          return fail('playback_command_failed',result?.status==='unsupported'?'unsupported':'failed');
        // A new selection makes one fullscreen attempt in this same document.
        // Fullscreen is separate from playback: a browser gesture denial must
        // never turn an accepted play into a failed playback command.
        let fullscreenAttempt='unconfirmed';
        try{
          const fullscreen=await player.execute('request_fullscreen',{},{signal});
          if(fullscreen?.status==='needs_user_gesture')fullscreenAttempt='needs_user_gesture';
          else if(fullscreen?.status==='unsupported')fullscreenAttempt='unsupported';
        }catch{/* Fullscreen can fail while playback continues. */}
        const read=await snapshot(player);
        if(read.status!=='observed')return {...read,fullscreenAttempt};
        if(['native','in_page'].includes(read.fullscreenMode))fullscreenAttempt='observed';
        let direct;
        try{direct=player.get_player_state?.();}
        catch{/* Snapshot already confirmed playback state; direct frames are optional. */}
        if(direct?.media_id===mediaId&&direct.playback_phase==='playing'&&
           (direct.mode!=='buffered_mjpeg'||Number(direct.rendered_frames)>0))
          return {...read,mediaId,fullscreenAttempt};
        // Streaming startup may be buffering. Never claim sound/video output.
        return {status:'accepted',code:'state_not_yet_confirmed',
          playbackPhase:read.playbackPhase,fullscreenMode:read.fullscreenMode,
          mediaId,fullscreenAttempt};
      }
      const result=await player.execute(intent.tool,{},{signal});
      if(result?.status==='needs_user_gesture')return fail('needs_user_gesture','needs_user_gesture');
      if(result?.status==='unsupported')return fail('unsupported','unsupported');
      if(!['completed','accepted','playing','paused','buffering'].includes(result?.status))
        return fail('playback_command_failed');
      const read=await snapshot(player);
      if(read.status!=='observed')return read;
      return stateResult({
        playback_phase:read.playbackPhase,fullscreen_kind:read.fullscreenMode
      },intent.tool);
    }catch{
      return fail('local_action_uncertain','uncertain');
    }finally{busy=false;}
  }
  // An accepted play action only selects a stream. Watch the SAME browser
  // tab for actual advancing video frames without blocking voice commands.
  async function observe(mediaId,{attempts=12,intervalMs=1000,isCurrent=()=>true,preview=false,signal,onBufferingChange}={}){
    if(!VIDEO.test(mediaId)||typeof isCurrent!=='function')
      return fail('invalid_playback_observation');
    let player;
    try{player=getPlayer();}catch{return fail('local_player_not_ready','offline');}
    if(!player||typeof player.get_player_state!=='function')
      return fail('local_player_not_ready','offline');
    const initialLimit=preview?Math.min(attempts,PREVIEW_MAX_POLLS):attempts;
    let priorFrames=null,buffering=false,limit=initialLimit;
    for(let n=0;n<limit;n++){
      await sleep(intervalMs,signal);
      if(signal?.aborted||!isCurrent())return fail('playback_superseded','uncertain');
      let state;
      try{state=player.get_player_state();}catch{return fail('player_state_unavailable','uncertain');}
      if(!plain(state)||state.media_id!==mediaId)
        return fail('playback_interrupted','uncertain');
      if(preview&&state.playback_phase==='needs_user_gesture')
        return fail('needs_user_gesture','needs_user_gesture');
      if(state.playback_phase==='failed'||state.playback_phase==='needs_user_gesture')
        return fail('playback_stream_failed');
      const bufferedMjpeg=state.mode==='buffered_mjpeg';
      const frames=preview?state.rendered_frames:Number(state.rendered_frames);
      if(state.playback_phase==='playing'){
        if(!bufferedMjpeg)
          return {status:'observed',playbackPhase:'playing'};
        if(Number.isFinite(frames)&&frames>0&&priorFrames!==null&&frames>priorFrames)
          return {status:'observed',playbackPhase:'playing'};
      }
      if(bufferedMjpeg&&Number.isFinite(frames))priorFrames=frames;
      else if(preview)priorFrames=null;
      if(preview){
        const waiting=state.playback_phase==='buffering'||
          (bufferedMjpeg&&state.playback_phase==='playing');
        if(waiting!==buffering){
          buffering=waiting;
          onBufferingChange?.(buffering);
        }
        // Keep the initial budget. Extend it only while this preview is
        // buffering or its MJPEG frame counter has yet to advance.
        if(n+1>=initialLimit){
          if(!waiting)break;
          limit=PREVIEW_MAX_POLLS;
        }
      }
    }
    return fail('playback_not_confirmed','uncertain');
  }
  return Object.freeze({run,observe,resolvePreview,commitPreview,get ready(){
    try{return typeof getPlayer()?.execute==='function';}
    catch{return false;}
  }});
}
