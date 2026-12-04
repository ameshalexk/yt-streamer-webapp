import test from 'node:test';
import assert from 'node:assert/strict';
import { SEED_EDITION,normalizeAudiobookText,parseAudiobookRequest,isTeslaMonAudiobookResumeCommand,
  resolveAudiobookRequest,createAudiobookVoiceRouter,resumeTeslaMonAudiobook } from '../public/teslamon-audiobook-command.js';
import {RECENCY_KEY,readAudiobookRecency,recordAudiobookPlay,observedAudiobookAdvance} from '../public/audiobook-recency.js';
const seed=SEED_EDITION;
const other={id:'fixture-2',title:'Beyond Good and Evil',author:'Friedrich Nietzsche',authorAliases:['Nietzsche']};
const third={id:'fixture-3',title:'A Tale of Two Cities',author:'Charles Dickens',authorAliases:['Dickens']};
const editions=[seed,other,third];
const memory=()=>{const map=new Map();return {getItem:k=>map.get(k)??null,setItem:(k,v)=>map.set(k,v)};};
test('AB-20: natural variations stay on deterministic audiobook route; video/music and bare resume do not',()=>{
  for(const phrase of [
    'Resume playing the audiobook','Continue my audiobook','Go ahead and resume playing the audiobook.',
    'Resume playing the audiobook by Nietzsche','Continue Thus Spake Zarathustra.',
    'Resume playing the Friedrich Nietzsche audiobook','  RESUME   PLAYING THE AUDIOBOOK!  ',
    'please resume playing the audiobook','resume playing the audiobook please',
    'play the Friedrich Nietzsche audiobook','Continue thus SPOKE Zarathustra',
    'continue my audio book','Could you resume the audiobook by Friedrich Nietzche?'
  ])assert.equal(isTeslaMonAudiobookResumeCommand(phrase),true,phrase);
  for(const phrase of ['resume','continue','pause','play music','Play Nietzsche video','play a video about Nietzsche',
    'search for audiobook','find Nietzsche audiobook','play the song Zarathustra','play Nietzsche on YouTube',
    'what did Nietzsche mean','play the latest MKBHD video','resume video'])assert.equal(isTeslaMonAudiobookResumeCommand(phrase),false,phrase);
  assert.equal(normalizeAudiobookText('  AUDIO-book! '),'audiobook');
});
test('AB-21: exact title outranks author and generic recency; alias, unknown and ambiguity',()=>{
  const resolve=(text,p=()=>null)=>resolveAudiobookRequest(parseAudiobookRequest(text,editions),editions,p);
  assert.equal(resolve('continue Thus Spoke Zarathustra',()=>({lastPlayedAt:100})).edition.id,seed.id);
  assert.equal(resolve('play the audiobook by Dickens').edition.id,third.id);
  assert.equal(resolve('continue the audiobook by Nietzche').edition.id,seed.id);
  assert.equal(resolve('resume audiobook by Unknown Author').status,'unknown');
  const ambiguous=resolve('resume the audiobook by Nietzsche');
  assert.deepEqual(ambiguous.editions.map(e=>e.id),[seed.id,other.id]);
  assert.equal(ambiguous.status,'choice');
  assert.equal(resolve('resume the audiobook by Nietzsche',id=>({bookFinished:id===seed.id})).edition.id,other.id);
});
test('AB-21/23: ambiguity changes no transport, exact choice is scoped to originating router',async()=>{
  const calls=[];
  const make=label=>createAudiobookVoiceRouter({editions:()=>editions,progress:()=>null,
    resume:async(id,context)=>{calls.push([label,id,context.replay]);return {status:'playing',editionId:id};}});
  const a=make('a'),b=make('b');
  assert.equal((await a.run('resume the audiobook by Nietzsche')).status,'choice');
  assert.equal(calls.length,0);
  assert.equal(b.matches('second one'),false);
  assert.equal(a.matches('second one'),true);
  assert.equal((await a.run('second one')).editionId,other.id);
  assert.deepEqual(calls,[['a',other.id,false]]);
  assert.equal((await b.run('resume audiobook by Dickens',{isCurrent:()=>false})).status,'cancelled');
  const ac=new AbortController();ac.abort();
  assert.equal((await b.run('resume audiobook by Dickens',{signal:ac.signal})).status,'cancelled');
  assert.equal(calls.length,1);
});
test('AB-22: genuine recency determines unfinished generic selection; no inferred legacy play',()=>{
  const store=memory();
  const states={};
  const progress=id=>({...readAudiobookRecency(store)[id],...states[id]});
  const resolve=(text,list=editions)=>resolveAudiobookRequest(parseAudiobookRequest(text,list),list,progress);
  assert.equal(resolve('continue audiobook').status,'choice');
  assert.equal(resolve('continue audiobook',[seed]).edition.id,seed.id);
  recordAudiobookPlay(store,seed.id,'section-a',1.5,100);
  // Browsing, failed play and video do not call recordAudiobookPlay.
  states[other.id]={activeSectionId:'section-b',position:27,rate:2};
  assert.equal(resolve('continue audiobook').edition.id,seed.id);
  assert.deepEqual(progress(seed.id),{lastPlayedAt:100,sectionId:'section-a',rate:1.5});
  assert.equal(resolve('continue Beyond Good and Evil').edition.id,other.id);
  recordAudiobookPlay(store,other.id,'section-b',2,200);
  assert.equal(resolve('continue audiobook').edition.id,other.id);
  states[other.id].bookFinished=true;
  assert.equal(resolve('continue audiobook').edition.id,seed.id);
  states[seed.id]={bookFinished:true};states[third.id]={bookFinished:true};
  const replay=resolve('continue audiobook');
  assert.equal(replay.status,'choice');assert.equal(replay.replay,true);
  assert.equal(resolve('replay Thus Spake Zarathustra').edition.id,seed.id);
});
test('AB-22: clock evidence rejects promise-only, seeking, paused or uncovered movement',()=>{
  const played={length:1,start:()=>10,end:()=>12};
  const base={baseline:10,current:11,paused:false,seeking:false,played};
  assert.equal(observedAudiobookAdvance(base),true);
  for(const delta of [{baseline:null},{current:10},{current:50},{seeking:true},{paused:true},{played:{length:0}}])
    assert.equal(observedAudiobookAdvance({...base,...delta}),false);
  const store=memory();store.setItem(RECENCY_KEY,'invalid');assert.deepEqual(readAudiobookRecency(store),{});
});
test('same-tab adapter preserves all outcomes and context; malformed or rejected transport fails',async()=>{
  for(const status of ['playing','already-playing','blocked','error','cancelled','unknown','choice','library-unavailable']){
    let calls=0;
    const api={voice:async(text,context)=>{calls++;assert.equal(text,'continue audiobook');assert.ok(context.isCurrent());return {status};}};
    assert.deepEqual(await resumeTeslaMonAudiobook(api,'continue audiobook',{isCurrent:()=>true}),{status});
    assert.equal(calls,1);
  }
  assert.deepEqual(await resumeTeslaMonAudiobook(null),{status:'error'});
  assert.deepEqual(await resumeTeslaMonAudiobook({resume:async()=>({status:'accepted'})}),{status:'error'});
  assert.deepEqual(await resumeTeslaMonAudiobook({resume:async()=>{throw Error('failed');}}),{status:'error'});
  assert.deepEqual(await resumeTeslaMonAudiobook({voice:async()=>({status:'playing'})},'continue audiobook',{isCurrent:()=>false}),{status:'cancelled'});
});
