const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('existing artifact database retains exact project ownership across process restart without verification promotion', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-artifact-ownership-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.purpclaw'));
  fs.writeFileSync(path.join(root, '.purpclaw/project.json'), JSON.stringify({ root, projectSeedId: 'seed-exact' }));
  fs.writeFileSync(path.join(root, 'game.html'), '<html>actual revision</html>');
  const env = { ...process.env, PURPCLAW_SESSION_DB: path.join(root, 'state.db'), PURPCLAW_STATE_DIR: root, TEST_PROJECT_ROOT: root };
  const artifactsModule = require.resolve('../artifact-manager');
  function run(body) {
    const child = spawnSync(process.execPath, ['-e', `const A=require(${JSON.stringify(artifactsModule)}); const root=process.env.TEST_PROJECT_ROOT; ${body}`], { env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return JSON.parse(child.stdout.trim());
  }
  const first = run(`const a=A.register({sessionId:'chat-a',chatId:'chat-a',turnId:'turn-a',projectSeedId:'seed-exact',projectRoot:root,path:require('path').join(root,'game.html')});console.log(JSON.stringify(a));`);
  assert.equal(first.verificationState, 'UNVERIFIED');
  assert.equal(first.projectSeedId, 'seed-exact');
  assert.equal(first.projectRoot, root);
  const recovered = run(`console.log(JSON.stringify(A.list('chat-a')));`);
  assert.equal(recovered.length, 1);
  assert.deepEqual(recovered[0], first);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.purpclaw/project.json'), 'utf8')).provenance.currentArtifact, undefined);
  const denied = run(`let code;try{A.register({sessionId:'chat-a',chatId:'chat-a',turnId:'turn-a',projectSeedId:'foreign',projectRoot:root,path:require('path').join(root,'game.html')});}catch(e){code=e.code;}console.log(JSON.stringify({code,count:A.list('chat-a').length}));`);
  assert.equal(denied.code, 'ARTIFACT_PROJECT_IDENTITY_MISMATCH');
  assert.equal(denied.count, 1);
});


test('gateway admission unit contract retains ownership and transcript count on repository reload', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purp-gateway-ownership-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.purpclaw'));
  fs.writeFileSync(path.join(root, '.purpclaw/project.json'), JSON.stringify({ root, projectSeedId: 'seed-exact' }));
  const gatewayModule = require.resolve('../agent-gateway');
  const pluginModule = require.resolve('../plugin-manager');
  const routerModule = require.resolve('../agent-router');
  const toolsModule = require.resolve('../tools');
  const namespaceModule = require.resolve('../namespace-store');
  const script = `
    require.cache[${JSON.stringify(pluginModule)}]={exports:{load(){},async emit(){},async emitMutable(name,context){return{context};}}};
    require.cache[${JSON.stringify(routerModule)}]={exports:{runAgentRouted(){throw new Error('Unmocked provider execution');}}};
    require.cache[${JSON.stringify(toolsModule)}]={exports:{list(){return[];},register(){},_resolve(name){return name;}}};
    require.cache[${JSON.stringify(namespaceModule)}]={exports:{}};
    const Module=require('module'),traceFs=require('fs'),tracePath=require('path'),originalLoad=Module._load;Module._load=function(request,parent,...rest){traceFs.appendFileSync(tracePath.join(process.env.TEST_PROJECT_ROOT,'module-load.log'),request+'\\n');return originalLoad.call(this,request,parent,...rest);};
    console.error('fixture: loading gateway');
    const {AgentGateway}=require(${JSON.stringify(gatewayModule)});
    console.error('fixture: gateway loaded');
    const observed=[];
    const gateway=new AgentGateway({provider:'ollama',model:'fixture-model',cwd:process.env.TEST_PROJECT_ROOT,
      profile:{name:'fixture',permissionProfile:'autonomous'},runner:async function*(input){observed.push(input.opts);yield{type:'done',totalContent:'Fixture completion',turns:1};}});
    console.error('fixture: gateway constructed');
    (async()=>{
      const first=await gateway.submit({prompt:'Create exact project',projectRoot:process.env.TEST_PROJECT_ROOT,repo_map:false});
      gateway.sessions.clear();
      const second=await gateway.submit({prompt:'Continue same project',session_id:first.session_id,repo_map:false});
      console.log('OWNERSHIP_RESULT:'+JSON.stringify({first,second,observed:observed.map(o=>({projectSeedId:o.projectSeedId,projectRoot:o.projectRoot,turnId:o.turnId,cwd:o.cwd}))}));
      process.exit(0);
    })().catch(e=>{console.error(e.stack);process.exit(1);});
  `;
  const child=spawnSync(process.execPath,['-e',script],{encoding:'utf8',timeout:30000,
    env:{...process.env,PURPCLAW_SESSION_DB:path.join(root,'state.db'),PURPCLAW_STATE_DIR:root,TEST_PROJECT_ROOT:root}});
  assert.equal(child.status,0,(child.stderr || child.stdout)+'\n'+(fs.existsSync(path.join(root,'module-load.log'))?fs.readFileSync(path.join(root,'module-load.log'),'utf8').split('\n').slice(-15).join('\n'):''));
  const line=child.stdout.split(/\r?\n/).find(line=>line.startsWith('OWNERSHIP_RESULT:'));
  assert.ok(line,child.stdout);
  const result=JSON.parse(line.slice('OWNERSHIP_RESULT:'.length));
  assert.equal(result.second.projectSeedId,'seed-exact');
  assert.equal(result.first.session_id,result.second.session_id);
  assert.notEqual(result.first.turnId,result.second.turnId);
  assert.equal(result.observed.length,2);
  for(const turn of result.observed){assert.equal(turn.projectSeedId,'seed-exact');assert.equal(turn.projectRoot,root);assert.equal(turn.cwd,root);}
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'.purpclaw/project.json'),'utf8'));
  assert.equal(manifest.provenance.origin.request,'Create exact project');
  assert.equal(manifest.provenance.turnIds.length,2);
  const db=new (require('node:sqlite').DatabaseSync)(path.join(root,'state.db'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id=?').get(result.first.session_id).n,4);
  db.close();
});
