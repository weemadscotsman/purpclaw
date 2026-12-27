'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), crypto=require('node:crypto');
const {installPluginFromSource:install}=require('../github-plugin-source');
const sha='a'.repeat(40), url='https://github.com/example/apps/tree/tag/demo';
function fixture(t, extra={},change=()=>{}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'purp-tree-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const target=path.join(dir,'plugins','sample');
  const data={'plugin.json':'{"id":"sample","main":"src/main.js"}','src/main.js':'throw Error("must not execute")','img/logo.png':Buffer.from([0,255,1]),...extra};
  const tree=Object.entries(data).map(([file,value])=>({path:'demo/'+file,type:'blob',mode:'100644',size:Buffer.byteLength(value),
    sha:crypto.createHash('sha1').update('blob '+Buffer.byteLength(value)+'\0').update(value).digest('hex')}));
  const listing={tree};change(listing);
  return {target,run:()=>install('sample',url,target,async u=>{
    if(u.endsWith('/commits/tag'))return Response.json({sha});
    if(u.endsWith('/git/trees/'+sha+'?recursive=1'))return Response.json(listing);
    assert.ok(u.startsWith('https://raw.githubusercontent.com/example/apps/'+sha+'/demo/'));
    return new Response(data[u.split('/demo/')[1]]);
  })};
}
test('pin and install complete binary and nested tree offline without executing code',async t=>{
 const f=fixture(t),r=await f.run();
 assert.deepEqual([r.ok,r.enabled,r.files,r.origin.sha],[true,false,3,sha]);
 assert.deepEqual(fs.readFileSync(path.join(f.target,'img/logo.png')),Buffer.from([0,255,1]));
 assert.equal((await f.run()).ok,false);
 assert.ok(fs.existsSync(path.join(f.target,'src/main.js')));
});
test('incomplete or unsafe trees never become discoverable',async t=>{
 for(const change of [a=>a.truncated=true,a=>a.tree.splice(1,1),a=>a.tree[1].mode='120000',a=>a.tree[2].sha=sha,
   a=>a.tree[1].path='demo/../outside',a=>a.tree[2].path='demo/SRC/Main.js']) {
   const f=fixture(t,{},change);
   assert.equal((await f.run()).ok,false);
   assert.equal(fs.existsSync(f.target),false);
 }
});
test('reject ID, unpinned runtime dependencies and entry traversal',async t=>{
 for(const extra of [{'plugin.json':'{"id":"another"}'},{'plugin.json':'{"id":"sample","main":"../outside.js"}'},
   {'package.json':'{"dependencies":{"x":"1"}}'}]){
  const f=fixture(t,extra);assert.equal((await f.run()).ok,false);assert.ok(!fs.existsSync(f.target));
 }
});
