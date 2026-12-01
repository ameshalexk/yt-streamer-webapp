import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTeslaMonAudiobookResumeCommand,
  resumeTeslaMonAudiobook
} from '../public/teslamon-audiobook-command.js';

test('recognizes only the two supported audiobook resume phrases',()=>{
  for(const phrase of [
    'Resume playing the audiobook',
    'Resume playing the Friedrich Nietzsche audiobook'
  ])assert.equal(isTeslaMonAudiobookResumeCommand(phrase),true,phrase);
  for(const phrase of [
    'resume the audiobook',
    'resume playing audiobook',
    'resume playing the Nietzsche audiobook',
    'please resume playing the audiobook',
    'resume playing the audiobook please',
    'play the Friedrich Nietzsche audiobook'
  ])assert.equal(isTeslaMonAudiobookResumeCommand(phrase),false,phrase);
  assert.equal(isTeslaMonAudiobookResumeCommand('  RESUME   PLAYING THE AUDIOBOOK!  '),true);
});

test('calls the same-tab audiobook API and preserves its four outcomes',async()=>{
  for(const status of ['playing','blocked','error','cancelled']){
    let calls=0;
    const api={resume:async()=>{calls++;return {status};}};
    assert.deepEqual(await resumeTeslaMonAudiobook(api),{status});
    assert.equal(calls,1);
  }
});

test('missing, malformed or rejected APIs become errors',async()=>{
  assert.deepEqual(await resumeTeslaMonAudiobook(null),{status:'error'});
  assert.deepEqual(await resumeTeslaMonAudiobook({resume:async()=>({status:'accepted'})}),
    {status:'error'});
  assert.deepEqual(await resumeTeslaMonAudiobook({resume:async()=>{throw new Error('failed');}}),
    {status:'error'});
});
