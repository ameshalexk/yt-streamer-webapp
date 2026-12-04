// Restricted local TeslaMon command grammar. This is NOT a general LLM.
// It can never instruct arbitrary URLs, system commands or unrelated devices.
const compact=text=>String(text||'').normalize('NFKC').trim()
  .replace(/\s+/g,' ').replace(/[.!?]+$/g,'');
export function interpretTeslaMon(text){
  const line=compact(text);
  if(line.length===0||line.length>220)return {error:'Please enter a short playback command.'};
  if(/^(?:pause|pause (?:the )?(?:video|movie|player|playback)|stop playback|hold on)$/i.test(line))
    return {tool:'pause',args:{}};
  if(/^(?:resume|continue|unpause|keep playing|resume (?:the )?(?:video|movie|player|playback))$/i.test(line))
    return {tool:'resume',args:{}};
  if(/^(?:what(?:'s| is) playing|player status|status|what(?:'s| is) on|how is playback|current video)$/i.test(line))
    return {tool:'get_playback_state',args:{}};
  if(/^(?:exit|leave|close) (?:the )?full.?screen(?: mode)?$/i.test(line))
    return {tool:'exit_fullscreen',args:{}};
  if(/^(?:go |enter |make (?:it )?|turn on |show )?(?:the )?full.?screen(?: mode)?$/i.test(line))
    return {tool:'request_fullscreen',args:{}};
  const query=line.match(/^(?:(?:please )?(?:play|find|search(?: for)?|put on|show me|watch|start)(?: (?:the|a|an))? )(.+)$/i);
  if(query){
    let phrase=query[1].replace(/^(?:video (?:of|about)|youtube video (?:of|about)|song called)\s+/i,'').trim();
    if(phrase.length<2||phrase.length>120)return {error:'Use a search phrase between 2 and 120 characters.'};
    if(/^(?:https?:\/\/|www\.)/i.test(phrase))return {error:'Search by title rather than a URL.'};
    return {tool:'search_and_play',args:{query:phrase}};
  }
  return {error:'Try “play [video title]”, “pause”, “resume”, “status” or “fullscreen”.'};
}

// Only deliberate microphone commands call this parser. Leave existing typed,
// URL and wake-word routing on interpretTeslaMon and the signed planner.
const MKBHD = String.raw`\b(?:m\.?\s*k\.?\s*b\.?\s*h\.?\s*d|marques\s+brownlee)\b(?:['’]s)?\.?`;
const previewPrefix=/^(?:(?:can you|could you|would you|can i|i want to|i['’]d like to|please) )*(?:play|watch|find|show me|put on|search for)\s+/i;
const action=String.raw`(?:play|watch|find|show me|put on|pause|resume|stop|skip|turn (?:on|off)|switch (?:on|off)|dim|set|open|unlock|lock|start|go fullscreen)\b`;
const compound=new RegExp(String.raw`(?:\b(?:and(?: then)?|then|also) |[,;]\s*)`+action,'i');
const namedVideo=/\b(?:video|videos|upload|uploads|youtube)\b/i;
export function parseTeslaMonVideoPreview(text){
  const line=compact(text);
  if(!line||line.length>220)return null;
  const command=line.match(previewPrefix);
  const mixed=(command||namedVideo.test(line)||/\b(?:play|watch)\b/i.test(line))&&compound.test(line);
  if(mixed)
    return {error:'Ask for one video or one other action.',code:'mixed_preview_request'};
  if(!command)return null;
  let query=line.slice(command[0].length).replace(/\s+please$/i,'').trim();
  if(/^(?:https?:\/\/|www\.)/i.test(query)||
      /\bon (?:the |my )?(?:tesla|ps5|playstation|another (?:tab|device))\b/i.test(query))
    return {error:'Give a title or creator for this tab.',code:'unsupported_preview_request'};
  const latest=/\b(?:latest|newest|most recent)\b/i.test(query);
  const canonicalCreator=new RegExp(MKBHD,'ig');
  query=query.replace(canonicalCreator,'MKBHD')
    .replace(/^(?:(?:the|a|an|me|some)\s+)+/i,'')
    .replace(/^(?:youtube )?videos? (?:of|about|called)\s+/i,'')
    .replace(/\b(?:latest|newest|most recent)\b/ig,' ')
    .replace(/\b(?:videos?|uploads?)\s+(?:from|by|about|on)\b/ig,' ')
    .replace(/\b(?:from|by|about)\s+(?=MKBHD\b)/ig,'')
    .replace(/\s+(?:about|on)\s+/ig,' ')
    .replace(/(?:^|\s+)(?:youtube\s+)?(?:videos?|uploads?)$/i,'')
    .replace(/\s+/g,' ').trim();
  if(latest&&/^MKBHD$/i.test(query))
    return {tool:'preview_search',args:{query:'MKBHD latest videos',source:'latest_mkbhd'}};
  if(query.length<2||query.length>120||
      /^(?:(?:this|that|it|something|anything|another|random|video|videos|youtube|upload|uploads|one|next|current)\s*)+$/i.test(query))
    return {error:'Name a specific video title or creator.',code:'unsupported_preview_request'};
  return {tool:'preview_search',args:{query}};
}
