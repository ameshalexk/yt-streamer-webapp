import {containsVideoPhrase, matchesVideoCreator, videoSearchArgs, videoWords} from './teslamon-video-search.js';

// TeslaMon: this-tab-only player coordinator.
// Intentionally does not use the remote browser registry, selected-device
// persistence, WebSockets, global controller or another tab's identity.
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
// The legacy explicit-play shortcut still requires the first result to be
// the unambiguous match. Its other requests use the existing Codex selector.
export function directRankedCandidate(query,candidates){
  if(typeof query!=='string'||!Array.isArray(candidates))return null;
  const ranked=rankVideoCandidates(query,candidates.filter(eligiblePreviewItem));
  return ranked.autoPlay&&ranked.items[0]===candidates[0]?0:null;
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
const searchFraming=new Set(['the','a','an','of','and','in','to','on','for','from','by','about',
  'youtube','latest','newest','most','recent','video','videos','upload','uploads',
  'movie','movies','film','films','official','please','play','watch','me','some']);
const excerpt=/^(?:trailer|teaser|clip|reaction|review|recap|shorts?)$/i;
const requestedFormat=/^(?:trailer|teaser|clip|reaction|review|recap|remake|dubbed|subtitled|cover|live|episode|part|season|shorts?)$/i;
const contentWords=text=>videoWords(text.replace(/\bfull\s+(?=(?:movie|film|video)\b)/ig,'')).filter(word=>!searchFraming.has(word));
const titleWords=text=>contentWords(text).filter(word=>word!=='full');

function relevance(query,item,{titleOnly=false}={}){
  const words=contentWords(query);
  if(!words.length||words.every(word=>/^(?:anything|something|random|another|this|that|it)$/.test(word)))return 0;
  const title=titleWords(item.title);
  if(/\b(?:movies?|films?|full video)\b/i.test(query)&&
      !words.some(word=>excerpt.test(word))&&title.some(word=>excerpt.test(word)))return 0;
  const key=words.join('');
  if(key===title.join(''))return 4;
  if(containsVideoPhrase(title,words))return 3;
  if(words.length>1&&words.every(word=>title.includes(word)))return 2;
  if(titleOnly)return 0;
  const creators=[item.creator,item.creator_handle].filter(Boolean);
  if(creators.some(name=>{
    const creator=contentWords(name);
    return words.some((_,index)=>{
      if(index===0)return false;
      const left=words.slice(0,index),right=words.slice(index);
      return (left.join('')===creator.join('')&&containsVideoPhrase(title,right))||
        (right.join('')===creator.join('')&&containsVideoPhrase(title,left));
    })||(creator.length>0&&creator.every(word=>words.includes(word))&&
      words.some(word=>title.includes(word)&&!creator.includes(word))&&
      words.every(word=>title.includes(word)||creator.includes(word)));
  }))return 3;
  if(matchesVideoCreator(query,...creators))return 2;

  // Metadata can omit a trailing descriptor. Require a distinctive exact
  // headline, and allow multiple descriptors only after an explicit boundary.
  const [queryHeadline,descriptorClause]=query.split(/[,，|｜(]/u,2);
  const base=descriptorClause?contentWords(queryHeadline):words.slice(0,-1);
  const qualifiers=descriptorClause?contentWords(descriptorClause):words.slice(-1);
  const headline=titleWords(item.title.split(/[|｜:–—(\[]/u,1)[0]);
  const baseKey=base.join('');
  if(!/\b(?:by|from)\b/i.test(query)&&baseKey.length>=(base.length>=2?6:9)&&baseKey===headline.join('')&&
      qualifiers.length>0&&qualifiers.every(word=>!requestedFormat.test(word)&&!/[\p{N}]/u.test(word)))return 2;
  return 0;
}

function publicationTime(item){
  const time=Date.parse(item.published_at);
  return Number.isFinite(time)?time:Number.MIN_SAFE_INTEGER;
}

function rankVideoCandidates(query,candidates,{sort,newestFirst=false}={}){
  if(sort==='newest'){
    const matching=candidates.filter(item=>matchesVideoCreator(query,item.creator,item.creator_handle));
    if(matching.length||newestFirst){
      const uploads=matching.filter(item=>!item.is_live);
      const channelIds=new Set(matching.map(item=>item.creator_id).filter(Boolean));
      if(!newestFirst||uploads.every(item=>Number.isFinite(Date.parse(item.published_at)))){
        uploads.sort((a,b)=>publicationTime(b)-publicationTime(a));
      }
      return {items:uploads,autoPlay:uploads.length>0&&newestFirst&&channelIds.size<=1};
    }
    const topical=candidates.filter(item=>!item.is_live)
      .map(item=>({item,score:relevance(query,item,{titleOnly:true}),time:publicationTime(item)}))
      .filter(entry=>entry.score>0)
      .sort((a,b)=>b.time-a.time||b.score-a.score);
    return {items:topical.map(entry=>entry.item),autoPlay:false};
  }
  const ranked=candidates.map(item=>({item,score:relevance(query,item)}))
    .filter(entry=>entry.score>0).sort((a,b)=>b.score-a.score);
  return {items:ranked.map(entry=>entry.item),
    autoPlay:ranked.length>0&&(ranked.length===1||ranked[0].score>ranked[1].score)};
}
function eligiblePreviewItem(item){
  const title=typeof item?.title==='string'?item.title.trim():'';
  return plain(item)&&typeof item.media_id==='string'&&VIDEO.test(item.media_id)&&title&&title!==item.media_id&&
    !/^\[?(?:private video|deleted video|video unavailable|unavailable video)\]?$/i.test(title)&&
    !item.is_upcoming&&item.available!==false&&item.playable!==false&&
    !['private','premium_only','subscriber_only','needs_auth','unavailable','deleted','blocked'].includes(String(item.availability||'').toLowerCase());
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
  async function resolvePreview(intent,{signal,isCurrent=()=>true,playbackRevision,allowUnverifiedChoices=false}={}){
    if(!plain(intent)||intent.tool!==PREVIEW_ACTION||!plain(intent.args)||
       Object.keys(intent.args).some(k=>!['query','sort'].includes(k))||
       typeof intent.args.query!=='string'||intent.args.query.trim().length<2||
       intent.args.query.trim().length>120||
       (intent.args.sort!==undefined&&intent.args.sort!=='newest'))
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
        ...(intent.args.sort?{sort:intent.args.sort}:{})},{signal,expectedPlaybackRevision:baseline,intentOwner:'preview'});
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
      const {items,autoPlay}=rankVideoCandidates(intent.args.query,candidates,{
        sort:intent.args.sort,newestFirst:found.result.newestFirst===true
      });
      const unverified=allowUnverifiedChoices&&intent.args.sort!=='newest'&&items.length===0;
      const ranked=(unverified?candidates:items).slice(0,PREVIEW_MAX_CANDIDATES);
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
      return {status:'resolved',autoPlay,preview:autoPlay?pinnedCandidates[0]:null,
        candidates:pinnedCandidates,unverified};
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
        const searchArgs=videoSearchArgs(query.replace(/^play\s+/i,''))||{query};
        const found=await player.execute('search_media',
          searchArgs.sort?{...searchArgs,limit:8}:{query,limit:8},{signal});
        if(signal?.aborted||!isCurrent())return fail('candidate_selection_uncertain','uncertain');
        if(found?.status!=='completed'||!Array.isArray(found?.result?.results))
          return fail('search_failed');
        const candidates=found.result.results.slice(0,8).filter(item=>
          eligiblePreviewItem(item)).map(item=>({
            media_id:item.media_id,
            title:typeof item.title==='string'?item.title.slice(0,180):'',
            creator:typeof item.creator==='string'?item.creator.slice(0,120):'',
            creator_handle:item.creator_handle,creator_id:item.creator_id,published_at:item.published_at,
            is_live:item.is_live,
            duration:Number.isFinite(item.duration_seconds)&&item.duration_seconds>=0&&
              item.duration_seconds<=86400?item.duration_seconds:null
          }));
        if(!candidates.length)return fail('no_results');
        // The user's own bounded "play <title>" request can choose a strong
        // first-ranked literal title match without waiting on Codex quota.
        // All other search results retain the existing cautious AI selector.
        let directIndex=null;
        if(searchArgs.sort==='newest'){
          const ranked=rankVideoCandidates(searchArgs.query,candidates,{
            sort:searchArgs.sort,newestFirst:found.result.newestFirst===true
          });
          if(!ranked.items.length)return fail('no_results');
          if(!ranked.autoPlay)return fail('candidate_selection_ambiguous','uncertain');
          if(explicitLocalPlay)directIndex=candidates.indexOf(ranked.items[0]);
        }else if(explicitLocalPlay)directIndex=directRankedCandidate(query,candidates);
        let selection;
        if(directIndex!==null)selection={status:'selected',index:directIndex};
        else try{selection=await selectCandidate({originalRequest:String(originalRequest).slice(0,220),query,
          candidates:candidates.map(({media_id,title,creator,duration})=>({media_id,title,creator,duration})),signal});}catch{return fail('candidate_selection_uncertain','uncertain');}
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
