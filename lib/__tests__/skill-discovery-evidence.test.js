'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const d=require('../skill-discovery');
const event=(tool,ok,turn)=>({tool,ok,turn,args:{}});
test('repeat failures are a fault and never a macro',()=>{
  const a=Array.from({length:11},()=>event('preview',false,1));
  assert.equal(d._fragilePatterns(a).length,1);
  assert.deepEqual(d._frequencyPatterns(a),[]);
  assert.deepEqual(d._sequencePatterns(a),[]);
});
test('an unrelated turn cannot recover a failure',()=>{
  const a=[1,2,3].flatMap(i=>[event('preview',false,i),event('read',true,i+5)]);
  assert.deepEqual(d._recoveryPatterns(a),[]);
});
test('three successful turns contribute one reviewable sequence',()=>{
  const a=[1,2,3].flatMap(i=>[event('read',true,i),event('preview',true,i)]);
  assert.deepEqual(d._sequencePatterns(a).map(p=>p.risk),['medium']);
  assert.equal(d._sequencePatterns(a.map(r=>({...r,turn:1}))).length,0);
});

for(const count of [11,21]) test('E01 '+count+' failed previews create just one non-runnable investigation',()=>{
 const failed=Array.from({length:count},(_,n)=>({...event('android.artifact.preview',false,n),result:{error:'private fragment',code:'TIMEOUT'}}));
 const items=d._classify(failed);
 assert.equal(items.length,1);
 assert.equal(items[0].kind,'fragile');
 assert.equal(items[0].actionable,false);
 assert.equal(items[0].evidence.fail,count);
 assert.deepEqual(items[0].steps,[]);
 assert.deepEqual(items[0].evidence.sampleErrors,['TIMEOUT']);
 assert.doesNotMatch(JSON.stringify(items),/private fragment/);
});
