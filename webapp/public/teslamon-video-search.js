// Search text is also used by the Gemini bridge to check owner entailment.
const VIDEO_RECENCY = /\b(?:latest|newest|most recent)\b/i;
const TOPICAL_RECENCY = /\b(?:videos?|uploads?)\s+(?:about|on)\b/i;
const GENERIC_QUERY = /^(?:(?:this|that|it|something|anything|another|random|video|videos|youtube|upload|uploads|one|next|current|latest|newest|most|recent|the|a|an)\s*)+$/i;

// Dotted initials are spoken as a name. Leave domain-like continuations intact
// so the same URL/command checks still run on both browser and server.
export const normalizeVideoInitials = text => text.replace(
  /(?<![.\p{L}\p{N}_-])(?:\p{L}\. *){2,}\p{L}(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}_-])\.?(?![.\p{L}\p{N}_-])/gu,
  initials => initials.replace(/[.\s]/g, '')
);

export function videoWords(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/['’]s\b/gu, '').match(/[\p{L}\p{M}\p{N}]+/gu) || [];
}

export function videoSearchArgs(text, sort) {
  const line = normalizeVideoInitials(text.normalize('NFKC').trim()).replace(/[.!?]+$/g, '');
  const query = line
    .replace(/^(?:(?:me|some)\s+)+/i, '')
    .replace(/^(?:the|a|an)\s+(?=(?:latest|newest|most recent|(?:youtube\s+)?videos?)\b)/i, '')
    .replace(/^(?:youtube\s+)?videos?\s+(?:of|about|called)\s+/i, '')
    .replace(/\b(?:latest|newest|most recent)\b/ig, ' ')
    .replace(/\b(?:videos?|uploads?)\s+(?:from|by|about|on)\b/ig, ' ')
    .replace(/^\s*(?:from|by)\s+/i, '')
    .replace(/['’]s(?=\s+(?:videos?|uploads?)\s*$|\s*$)/i, '')
    .replace(/(?:^|\s+)(?:youtube\s+)?(?:videos?|uploads?)$/i, '')
    .replace(/\s+please$/i, '')
    .replace(/\s+/g, ' ').trim();
  if (query.length < 2 || query.length > 120 || GENERIC_QUERY.test(query) ||
      /^(?:the\s+)?full[ -]?screen(?:\s+mode)?$/i.test(query)) return null;
  return {query, ...(sort === 'newest' || (VIDEO_RECENCY.test(line) && !TOPICAL_RECENCY.test(line)) ? {sort: 'newest'} : {})};
}

export function matchesVideoCreator(query, ...names) {
  const key = videoWords(query).join('');
  return key.length > 0 && names.some(name => videoWords(name).join('') === key);
}

// Compare whole token spans, allowing a boundary to move within the phrase
// (e.g. two spoken words written as one). Never match inside an unrelated word.
export function containsVideoPhrase(words, phrase) {
  const key = phrase.join('');
  if (!key) return false;
  return words.some((_, start) => {
    let joined = '';
    for (let i = start; i < words.length && joined.length < key.length; i++) {
      joined += words[i];
      if (!key.startsWith(joined)) return false;
    }
    return key === joined;
  });
}
