'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {createReviewedGitTools}=require('../lib/git-reviewed-tools');
const approvals=require('../lib/remote-approvals');
const authority={gitReviewAuthority:{principalId:'fixture-principal',sessionId:'fixture-session',turnId:'fixture-turn',callId:'fixture-call'}};
function fixture() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-grant-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(root,'file'),'one');git('add','--','file');git('commit','-m','fixture');fs.writeFileSync(path.join(root,'file'),'two');
 return {root,git};
}
test('actual approval queue binds owner/action and consumes exact commit once',async()=>{
 const {root,git}=fixture(),tools=createReviewedGitTools();
 try {
  const prepared=await tools.review({action:'COMMIT',root,paths:['file'],message:'reviewed fixture',clientReviewId:'client-fixture-01'},authority);
  const requestId=prepared.review.requestId;
  await assert.rejects(()=>tools.execute('git.commit.reviewed',{requestId},{gitReviewAuthority:{...authority.gitReviewAuthority,principalId:'wrong'}}),/OWNER_OR_ACTION/);
  await assert.rejects(()=>tools.execute('git.push.reviewed',{requestId},authority),/OWNER_OR_ACTION/);
  const receipt=await tools.execute('git.commit.reviewed',{requestId,cwd:'malicious ignored',message:'mutated ignored'},authority);
  assert.equal(receipt.operation,'COMMIT');assert.equal(git('show','HEAD:file'),'two');assert.equal(git('log','-1','--format=%s').trim(),'reviewed fixture');
  assert.equal(approvals.get(requestId).consumed,true);
  await assert.rejects(()=>tools.execute('git.commit.reviewed',{requestId},authority),/ALREADY_USED/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('stale reviewed content is consumed then withheld, never replayed',async()=>{
 const {root,git}=fixture(),tools=createReviewedGitTools();
 try {
  const before=git('rev-parse','HEAD');const r=await tools.review({action:'COMMIT',root,paths:['file'],message:'reviewed',clientReviewId:'client-fixture-02'},authority);
  fs.writeFileSync(path.join(root,'file'),'newer');
  await assert.rejects(()=>tools.execute('git.commit.reviewed',{requestId:r.review.requestId},authority),/REVIEW_STALE/);
  assert.equal(git('rev-parse','HEAD'),before);assert.equal(approvals.get(r.review.requestId).consumed,true);
  await assert.rejects(()=>tools.execute('git.commit.reviewed',{requestId:r.review.requestId},authority),/ALREADY_USED/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('missing authenticated owner never creates review or starts Git',async()=>{
 const tools=createReviewedGitTools();
 await assert.rejects(()=>tools.review({action:'COMMIT',root:'nonexistent',paths:['file'],message:'test',clientReviewId:'client-fixture-03'},{}),/AUTHENTICATED_OWNER/);
 await assert.rejects(()=>tools.execute('git.commit.reviewed',{requestId:'../escape'},authority),/ID_INVALID/);
});

test('expired grant never starts mutation and concurrent confirmations execute once',async()=>{
 const tools=createReviewedGitTools(),{root,git}=fixture();
 try {
  const expired=await tools.review({action:'COMMIT',root,paths:['file'],message:'expired',clientReviewId:'client-expired-01'},authority);
  const request=approvals.get(expired.review.requestId);request.expiresAt=new Date(0).toISOString();
  fs.writeFileSync(path.join(approvals.DIR,request.requestId+'.json'),JSON.stringify(request));
  await assert.rejects(()=>tools.execute('git.commit.reviewed',{requestId:request.requestId},authority),/EXPIRED/);
  const review=await tools.review({action:'COMMIT',root,paths:['file'],message:'once only',clientReviewId:'client-racing-01'},authority);
  const result=await Promise.allSettled([tools.execute('git.commit.reviewed',{requestId:review.review.requestId},authority),tools.execute('git.commit.reviewed',{requestId:review.review.requestId},authority)]);
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(git('rev-list','--count','HEAD').trim(),'2');
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
