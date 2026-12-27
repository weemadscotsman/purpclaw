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

test('E03 incremental review over 500, redaction, repeat, deletion and budget',async t=>{
 const fs=require('node:fs'),path=require('node:path');
 const directory=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'discovery-'));
 t.after(()=>fs.rmSync(directory,{force:true,recursive:true}));
 const file=path.join(directory,'private-project.jsonl');
 const rows=Array.from({length:612},(_,i)=>JSON.stringify({type:'tool_call',seq:i+1,turnId:'my-private-id-'+i,tool:'preview',
  status:i<21?'FAILED':'SUCCESS',target:'secret-target',args:{content:'secret-text'},resultSummary:'secret-text'}));
 fs.writeFileSync(file,rows.concat(rows[0]).join('\n')+'\n');
 const first=await d.reviewHistory({directory});
 assert.equal(first.summary.toolEvents,612);assert.equal(first.summary.unverified,591);
 assert.equal(first.findings.length,1);
 assert.equal(first.findings[0].kind,'fragile');
 assert.doesNotMatch(JSON.stringify(first),/private|secret/);
 const again=await d.reviewHistory({directory,previous:first.cursor});
 assert.equal(again.summary.bytes,0);
 assert.deepEqual(again.findings,first.findings);
 fs.appendFileSync(file,JSON.stringify({type:'tool_call',seq:613,tool:'preview',status:'FAILED'})+'\n');
 const more=await d.reviewHistory({directory,previous:again.cursor});
 assert.equal(more.summary.toolEvents,613);
 assert.equal(more.findings[0].evidence.fail,22);
 await assert.rejects(d.reviewHistory({directory,limit:1024}),/budget/);
 fs.unlinkSync(file);
 const empty=await d.reviewHistory({directory,previous:more.cursor});
 assert.equal(empty.summary.removed,1);
 assert.deepEqual(empty.findings,[]);
});

test('no history source is an empty review and clears prior projections',async()=>{
 const r=await d.reviewHistory({directory:require('node:path').join(__dirname,'no-such-history-source'),previous:{version:1,files:{old:{}}}});
 assert.equal(r.summary.removed,1);assert.deepEqual(r.findings,[]);
});
