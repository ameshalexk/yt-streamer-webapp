const RESUME_REQUESTS=new Set([
  'resume playing the audiobook',
  'resume playing the friedrich nietzsche audiobook'
]);

export function isTeslaMonAudiobookResumeCommand(text){
  const request=String(text||'').normalize('NFKC').trim()
    .replace(/[.!?]+$/u,'').replace(/\s+/gu,' ').toLocaleLowerCase('en');
  return RESUME_REQUESTS.has(request);
}

/** Invoke only the audiobook player belonging to the current document. */
export async function resumeTeslaMonAudiobook(api=globalThis.YTStreamerAudiobooks){
  if(typeof api?.resume!=='function')return {status:'error'};
  try{
    const result=await api.resume();
    return ['playing','blocked','error','cancelled'].includes(result?.status)?
      {status:result.status}:{status:'error'};
  }catch{
    return {status:'error'};
  }
}
