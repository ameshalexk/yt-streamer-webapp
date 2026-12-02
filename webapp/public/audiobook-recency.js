// Additive profile-local record, deliberately separate from v1/v2 bookmarks
// so a rollback can continue reading and writing those unchanged formats.
export const RECENCY_KEY='ytStreamerAudiobookRecencyV1';
export function readAudiobookRecency(storage){
  try{
    const state=JSON.parse(storage.getItem(RECENCY_KEY));
    return state?.version===1&&state.editions&&typeof state.editions==='object'?state.editions:{};
  }catch{return {};}
}
export function recordAudiobookPlay(storage,editionId,sectionId,rate,now=Date.now()){
  if(!editionId||!sectionId||!Number.isFinite(now)||now<=0)return;
  try{
    const editions=readAudiobookRecency(storage);
    editions[editionId]={lastPlayedAt:now,sectionId,rate};
    storage.setItem(RECENCY_KEY,JSON.stringify({version:1,editions}));
  }catch{}
}
// Timeupdate must show positive, actually played media after a non-seeking
// baseline. Seeking, metadata changes, and a play promise alone are not proof.
export function observedAudiobookAdvance({baseline,current,paused,seeking,played}){
  if(paused||seeking||!Number.isFinite(baseline)||!Number.isFinite(current)||current<=baseline)return false;
  for(let i=0;i<played.length;i++){
    if(played.start(i)<=baseline+0.1&&played.end(i)>=current-0.1)return true;
  }
  return false;
}
