'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const ts=require('typescript');
const source=require('fs').readFileSync(require('path').resolve(__dirname,'../../apps/web/app/lib/tool-receipts.ts'),'utf8');
const target={};
new Function('exports',ts.transpile(source,{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}))(target);
test('overlapping calls finish in either order without turning a failed preview green',()=>{
  const r=target.receiptStream();
  for(const id of ['a','b'])r.push('tool-call',{tool:'preview',callId:id});
  r.push('tool-result',{tool:'preview',callId:'b',ok:false,error:'timeout'});
  r.push('tool-result',{tool:'preview',callId:'a',ok:true});
  const out=r.finish([{tool:'preview',callId:'b',ok:true},{tool:'preview',callId:'a'}]);
  assert.deepEqual(out.map(x=>x.status),['success','failure']);
  assert.equal(out[1].error,'timeout');
});
test('21 interrupted actions retain every result without inventing success',()=>{
  const r=target.receiptStream();
  for(let i=0;i<21;i++)r.push('tool-call',{tool:'preview'});
  for(let i=0;i<20;i++)r.push('tool-result',{tool:'preview',ok:false});
  const out=r.finish();
  assert.equal(out.length,21);
  assert.equal(out.filter(x=>x.status==='failure').length,20);
  assert.equal(out[20].status,'unknown');
  assert.equal(target.receiptStream().finish([{tool:'read'}])[0].status,'unknown');
});
