import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {parseLibriVoxFeed} from "../src/lib/audiobook-catalog.js";
import {chapterGroups,restoreProgress,mergeIntervals,timeSummary,rowProgress,chapterRecord} from "../public/audiobook-progress.js";
const catalog=parseLibriVoxFeed(await fs.readFile(new URL("./fixtures/librivox-509.xml",import.meta.url),"utf8"));
const [a,b,c]=catalog.sections;
test("all sections in publisher order and five exact boundaries",()=>{
  const groups=chapterGroups(catalog.sections);
  assert.deepEqual(groups.map(g=>[g.label,g.sections[0].number,g.sections.at(-1).number]),[["Prologue","00","00"],["Part I","01","22"],["Part II","23","44"],["Part III","45","60"],["Part IV","61","80"]]);
  assert.equal(groups.flatMap(g=>g.sections).length,81);
  assert.equal(catalog.sections.reduce((n,s)=>n+s.durationSeconds,0),45566);
  const flat=[{title:"B"},{title:"A"}];
  assert.deepEqual(chapterGroups(flat),[{label:null,sections:flat}]);
});
test("legacy migration preserves position without inventing coverage; independent positions and completion",()=>{
  const old={version:1,editionId:catalog.edition.id,sectionId:b.id,position:80};
  const state=restoreProgress(catalog,null,old);
  assert.equal(state.activeSectionId,b.id);
  assert.deepEqual(chapterRecord(state,b.id),{position:80,finished:false,intervals:[]});
  assert.equal(state.historicalUnknown,true);
  assert.deepEqual(rowProgress(chapterRecord(state,b.id),320),{percent:25,status:"In progress"});
  state.chapters[a.id]={position:250,finished:true,intervals:[[0,10],[240,250]]};
  state.activeSectionId=a.id;
  state.legacyMirror={...old,sectionId:a.id,position:250};
  const restored=restoreProgress(catalog,JSON.parse(JSON.stringify(state)),state.legacyMirror);
  assert.equal(restored.activeSectionId,a.id);
  assert.equal(chapterRecord(restored,b.id).position,80);
  assert.equal(rowProgress(chapterRecord(restored,a.id),2129).status,"Finished");
  const rollback=restoreProgress(catalog,state,{...old,position:90});
  assert.equal(rollback.activeSectionId,b.id);assert.equal(rollback.chapters[b.id].position,90);assert.equal(rollback.chapters[a.id].finished,true);
});
test("seek gaps, rewind and repeat are not double counted",()=>{
  assert.deepEqual(mergeIntervals([[0,12],[80,90],[5,15],[85,100],[0,5]],320),[[0,15],[80,100]]);
  assert.deepEqual(mergeIntervals([[0,400],[-1,2],[5,4]],320),[[0,320]]);
});
test("positional remaining versus observed time and rate, unknown durations",()=>{
  const state=restoreProgress(catalog,null,null);
  state.chapters[b.id]={position:80,finished:false,intervals:[[0,10],[50,60]]};
  const r=timeSummary(catalog.sections,1,80,320,state,2);
  assert.equal(r.remaining,240);assert.equal(r.chapterEstimate,120);assert.equal(r.listened,20);
  assert.equal(r.bookRemaining,45566-2129-80);
  const skipped=timeSummary(catalog.sections,1,200,320,state,2);
  assert.equal(skipped.listened,20);assert.equal(skipped.remaining,120);
  const unknown=timeSummary([a,b,{...c,durationSeconds:null}],1,80,320,state,2);
  assert.equal(unknown.bookRemaining,null);assert.equal(unknown.bookEstimate,null);
  assert.equal(timeSummary([a],0,0,null,state,1).remaining,null);
  assert.equal(rowProgress(chapterRecord(state,c.id),null).percent,null);
});
