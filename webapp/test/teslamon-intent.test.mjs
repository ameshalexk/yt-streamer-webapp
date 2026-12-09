import test from 'node:test';
import assert from 'node:assert/strict';
import {interpretTeslaMon,parseTeslaMonVideoPreview} from '../public/teslamon-intent.js';

test('common typed/speech phrases map only to six TeslaMon playback tools',()=>{
  const cases=[
    ['pause','pause'],['pause the video','pause'],['stop playback','pause'],
    ['unpause','resume'],['continue','resume'],['resume the player','resume'],
    ["what's playing",'get_playback_state'],['status','get_playback_state'],
    ['fullscreen','request_fullscreen'],['go fullscreen','request_fullscreen'],
    ['exit fullscreen','exit_fullscreen'],['leave fullscreen','exit_fullscreen']
  ];
  for(const [phrase,tool] of cases)assert.deepEqual(
    interpretTeslaMon(phrase),{tool,args:{}},phrase
  );
});
test('search-by-title is bounded and never grants model targets or URLs',()=>{
  for(const phrase of ['play the MKBHD video','find interstellar trailer',
    'search for doomsday explained','put on movie review']){
    const result=interpretTeslaMon(phrase);
    assert.equal(result.tool,'search_and_play',phrase);
    assert.ok(result.args.query.length>=2);
    assert.deepEqual(Object.keys(result.args),['query']);
  }
  for(const bad of ['play https://example.test/video','play www.example.com',
    'play a','play '+('a'.repeat(124))]){
    assert.ok(interpretTeslaMon(bad).error,bad);
  }
});
test('shell, filesystem and vehicle commands are not executable intents',()=>{
  for(const phrase of ['delete my files','unlock my Tesla','run shell ls',
    'brew install ffmpeg','ssh admin@example.com','set house alarm off']){
    assert.ok(interpretTeslaMon(phrase).error,phrase);
  }
});

test('preview button grammar preserves creator names and carries generic latest sort',()=>{
  for(const [text,query] of [['Can you play MKBHD latest videos?','MKBHD'],
    ['play Marques Brownlee latest video','Marques Brownlee'],
    ['could you play latest videos from M K B H D','M K B H D']]){
    assert.deepEqual(parseTeslaMonVideoPreview(text),{tool:'preview_search',args:{query,sort:'newest'}});
  }
  assert.deepEqual(parseTeslaMonVideoPreview('Can you play latest videos about space time?'),
    {tool:'preview_search',args:{query:'space time'}});
  assert.deepEqual(parseTeslaMonVideoPreview('play fixture video'),
    {tool:'preview_search',args:{query:'fixture'}});
  assert.deepEqual(parseTeslaMonVideoPreview('play the latest MKBHD video'),
    {tool:'preview_search',args:{query:'MKBHD',sort:'newest'}});
  assert.deepEqual(parseTeslaMonVideoPreview('play MKBHD latest video about AirPods'),
    {tool:'preview_search',args:{query:'MKBHD AirPods'}});
  assert.equal(parseTeslaMonVideoPreview('pause the video'),null);
  assert.equal(parseTeslaMonVideoPreview('play MKBHD latest videos then pause').code,'mixed_preview_request');
});

test('button grammar accepts grounded titles and rejects mixed, generic or external play requests',()=>{
  assert.deepEqual(parseTeslaMonVideoPreview('Would you play AirPods Max review?'),
    {tool:'preview_search',args:{query:'AirPods Max review'}});
  for(const text of ['Play the most recent Marques Brownlee uploads',
    'Please play the latest M K B H D videos','Play latest uploads from MKBHD']){
    assert.equal(parseTeslaMonVideoPreview(text).args.sort,'newest',text);
  }
  assert.deepEqual(parseTeslaMonVideoPreview('Play the latest Marquis Brown uploads').args,{query:'Marquis Brown',sort:'newest'});
  for(const text of ['play something','play https://example.test','play MKBHD on my PS5'])
    assert.equal(parseTeslaMonVideoPreview(text).code,'unsupported_preview_request',text);
  for(const text of ['pause the video then play MKBHD','play AirPods Max review and turn off the lights',
    'turn on the lights and play AirPods Max review'])
    assert.equal(parseTeslaMonVideoPreview(text).code,'mixed_preview_request',text);
  for(const text of ['turn on the office lights','pause','resume','fullscreen'])
    assert.equal(parseTeslaMonVideoPreview(text),null,text);
});
