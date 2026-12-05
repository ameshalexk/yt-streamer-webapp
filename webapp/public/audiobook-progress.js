// Pure chapter state; media seconds, not wall-clock listening time.
export const knownDuration = value => Number.isFinite(value) && value > 0;
export const validPosition = value => Number.isFinite(value) && value >= 0;
export function mergeIntervals(intervals, duration) {
  const sorted = intervals.filter(r => Array.isArray(r) && validPosition(r[0]) && validPosition(r[1]) && r[1] > r[0])
    .map(([a,b]) => knownDuration(duration) ? [Math.min(a,duration),Math.min(b,duration)] : [a,b])
    .filter(([a,b]) => b>a).sort((a,b)=>a[0]-b[0]);
  const result=[];
  for (const [a,b] of sorted) {
    const last=result.at(-1);
    if (last && a<=last[1]) last[1]=Math.max(last[1],b);
    else result.push([a,b]);
  }
  return result;
}
export function chapterGroups(sections) {
  const labels=sections.map(s => s.group || (/\bprologue\b/i.test(s.title) && s.number === "00" ? "Prologue" :
    ({1:"Part I",2:"Part II",3:"Part III",4:"Part IV"})[/^Part ([1-4]):/i.exec(s.title)?.[1]]));
  if (labels.some(l=>!l)) return [{label:null,sections}];
  const groups=[];
  sections.forEach((s,i)=>{
    if (groups.at(-1)?.label!==labels[i]) groups.push({label:labels[i],sections:[]});
    groups.at(-1).sections.push(s);
  });
  return groups;
}
export function restoreProgress(catalog, modern, legacy) {
  const editionId=catalog.edition.id;
  const sections=new Map(catalog.sections.map(section=>[section.id,section]));
  const validId=id=>typeof id==="string" && id.startsWith(editionId+"-");
  const state={version:2,editionId,activeSectionId:catalog.sections[0].id,chapters:{},historicalUnknown:false,bookFinished:false};
  if(modern?.version===2 && modern.editionId===editionId) {
    if(validId(modern.activeSectionId)) state.activeSectionId=modern.activeSectionId;
    state.historicalUnknown=!!modern.historicalUnknown;
    state.bookFinished=!!modern.bookFinished;
    // Retain records for withdrawn chapters in case the publisher restores
    // them. Never bind them to another chapter based on order or title.
    for(const [id,record] of Object.entries(modern.chapters || {})) {
      if (!validId(id) || !validPosition(record?.position)) continue;
      const duration=sections.get(id)?.durationSeconds;
      state.chapters[id]={position:knownDuration(duration)?Math.min(record.position,duration):record.position,
        finished:!!record.finished,intervals:mergeIntervals(Array.isArray(record.intervals)?record.intervals:[],duration)};
    }
  }
  // A v1 mirror changed by a rolled-back app wins for its active position.
  const mirror=modern?.legacyMirror;
  if(legacy?.version===1 && legacy.editionId===editionId && validId(legacy.sectionId) && validPosition(legacy.position) &&
    (!mirror || mirror.sectionId!==legacy.sectionId || mirror.position!==legacy.position || !!mirror.finished!==!!legacy.finished)) {
    state.activeSectionId=legacy.sectionId;
    const previous=state.chapters[legacy.sectionId];
    state.chapters[legacy.sectionId]={position:legacy.position,finished:!!legacy.finished||!!previous?.finished,intervals:previous?.intervals||[]};
    state.bookFinished=!!legacy.finished && legacy.sectionId===catalog.sections.at(-1).id;
    state.historicalUnknown ||= legacy.position>0 || !!legacy.finished;
  }
  if (!sections.has(state.activeSectionId)) state.unavailableSectionId=state.activeSectionId;
  if (modern?.editionId === editionId && modern.version === 2 && !state.bookFinished &&
      modern.stopAfterSectionId === state.activeSectionId && sections.get(state.activeSectionId)?.enclosureUrl) {
    state.stopAfterSectionId = state.activeSectionId;
  }
  return state;
}
export function chapterRecord(state,id) {
  return state.chapters[id] || {position:0,finished:false,intervals:[]};
}
export function reconcileChapterProgress(state, latest) {
  for (const [id, saved] of Object.entries(latest.chapters)) {
    const local = chapterRecord(state, id);
    state.chapters[id] = {
      position: saved.position,
      finished: saved.finished || local.finished,
      intervals: mergeIntervals([...saved.intervals, ...local.intervals]),
    };
  }
  state.historicalUnknown ||= latest.historicalUnknown;
}
export function timeSummary(sections,index,position,duration,state,rate) {
  const remaining=knownDuration(duration)?Math.max(0,duration-position):null;
  const later=sections.slice(index+1);
  const bookRemaining=remaining!==null && later.every(s=>knownDuration(s.durationSeconds)) ?
    remaining+later.reduce((sum,s)=>sum+s.durationSeconds,0):null;
  const listened=Object.values(state.chapters).reduce((sum,r)=>sum+r.intervals.reduce((n,[a,b])=>n+b-a,0),0);
  return {remaining,bookRemaining,listened,chapterEstimate:remaining===null?null:remaining/rate,bookEstimate:bookRemaining===null?null:bookRemaining/rate};
}
export function rowProgress(record,duration) {
  const percent=knownDuration(duration)?Math.min(100,Math.max(0,record.position/duration*100)):null;
  return {percent,status:record.finished?"Finished":record.position>0||record.intervals.length?"In progress":"New"};
}
