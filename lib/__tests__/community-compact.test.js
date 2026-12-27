'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {browse,describe}=require('../runtime/community');
const {compact}=require('../code-mode');
const command=require('../commands/model');
test('directory pagination is bounded, every ID resolves, unknown limits stay unknown',()=>{
  const first=browse({limit:5000});
  assert.equal(first.rows.length,50);
  assert.equal(first.total,1636);
  assert.equal(first.counts.providers,28);
  const ids=new Set();
  let known=0;
  for(let i=0;i<first.total;i+=50) for(const m of browse({offset:i,limit:50}).rows) {
    assert.equal(describe(m.id).id,m.id);
    if(m.contextTokens!=null) {assert.ok(m.contextField && m.contextTokens>=128); known++;}
    ids.add(m.id);
  }
  assert.equal(ids.size,first.total); assert.equal(known,1485);
  assert.equal(browse({collection:'providers',category:'free-api-no-key'}).total,4);
  assert.throws(()=>browse({collection:'__proto__'}));
});
test('discovery cannot change a manual pin',()=>{
  const before=command.readOverride();
  assert.match(command.run(['community','models','gemma']),/gemma/i);
  assert.match(command.run(['community','show',browse().rows[0].id]),/contextTokens/);
  assert.deepEqual(command.readOverride(),before);
});
const allowed={definitions:[{name:'read'},{name:'shell'},{name:'grep'}],permitted:()=>true};
test('compact mode gives the model a small interface and chains two reads',async()=>{
  assert.deepEqual(compact.tools.map(x=>x.name),['search','execute']);
  const names=await compact.run('search',{query:''},allowed);
  assert.deepEqual(names.map(x=>x.name),['read','grep']);
  const calls=[];
  const result=await compact.run('execute',{program:'await tools.read({"path":"a"});\nawait tools.grep({"pattern":"$previous"});'},
    {...allowed,invoke:async(tool,args)=>{calls.push([tool,args]);return {ok:true,content:tool==='read'?'term':'line'}}});
  assert.equal(calls[1][1].pattern,'term');
  assert.equal(result.output,'line');assert.equal(result.receipts.length,2);
});
test('reject unsupported programs before the first operation',async()=>{
  let called=false;
  for(const program of ['await tools.shell({});','await tools.read({"approved":true});','await tools.read({});\nawait tools.write({});','await tools.read({});\n'.repeat(9),'return 3;'])
    await assert.rejects(compact.run('execute',{program},{...allowed,invoke:()=>{called=true}}));
  assert.equal(called,false);
});
test('permission revocation and tool failures stop a chain',async()=>{
  let permit=true;
  const program='await tools.read({});\nawait tools.read({});';
  await assert.rejects(compact.run('execute',{program},{...allowed,permitted:()=>permit,invoke:()=>{permit=false;return {ok:true}}}));
  const result=await compact.run('execute',{program},{...allowed,invoke:()=>({ok:false,error:'stopped'})});
  assert.equal(result.receipts.length,1);assert.equal(result.ok,false);
});

test('only explicitly permitted, host-selected final report writes',async()=>{
 const calls=[];
 const env={...allowed,definitions:[...allowed.definitions,{name:'write'}],outputFile:'purp-test-result.md',
  invoke:async(name,args)=>{calls.push([name,args]);return {ok:true,content:'read evidence'}}};
 const req={program:'await tools.read({"path":"README.md"});\nawait tools.write({"path":"purp-test-result.md","content":"$previous"});'};
 for(const disabled of [{outputFile:undefined},{permitted:name=>name!=='write'},{outputFile:'../report.txt'}])
  await assert.rejects(compact.run('execute',req,{...env,...disabled}));
 for(const program of [req.program.replace('purp-test-result.md','other.md'),req.program+'\nawait tools.read({});',req.program.replace('"content"', '"file":"else","content"')])
  await assert.rejects(compact.run('execute',{program},env));
 assert.equal(calls.length,0);
 const result=await compact.run('execute',req,env);
 assert.equal(result.receipts.length,2);assert.equal(calls[1][1].content,'read evidence');
 assert.equal(result.ok,false); // dispatcher said yes but never wrote the file
 assert.equal(result.receipts[1].effect,'unconfirmed');
});
