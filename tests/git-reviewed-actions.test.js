'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');const {execFileSync}=require('node:child_process');
const api=require('../lib/git-reviewed-actions');
test('NUL status preserves newline filenames and rename original',()=>{
 assert.deepEqual(api.parseStatus(' M line\nname.txt\0R  new name\0old name\0'),[
 {status:' M',path:'line\nname.txt',originalPath:null},{status:'R ',path:'new name',originalPath:'old name'}]);
 assert.throws(()=>api.parseStatus('R  new\0'),/RENAME/);
});
test('real reviewed commit preserves unrelated staged file; stale snapshot refuses',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 try{git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(root,'chosen.txt'),'one');fs.writeFileSync(path.join(root,'other.txt'),'one');
 git('add','--','chosen.txt','other.txt');git('commit','-m','fixture');
 fs.writeFileSync(path.join(root,'chosen.txt'),'two');fs.writeFileSync(path.join(root,'other.txt'),'two');git('add','--','other.txt');
 const review=await api.snapshot(root,['chosen.txt']);
 await assert.rejects(()=>api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'change'}),/APPROVAL/);
 const result=await api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'chosen only',explicitCommit:true});
 assert.equal(result.pushed,false);assert.equal(git('show','HEAD:other.txt'),'one');assert.match(git('diff','--cached','--name-only'),/other.txt/);
 await assert.rejects(()=>api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'stale',explicitCommit:true}),/STALE/);
 await assert.rejects(()=>api.snapshot(root,['../escape']),/INVALID/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('reviewed push uses existing remote and actual receipt; changed remote refused',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-push-'));
 const repo=path.join(root,'repo'),remote=path.join(root,'remote.git');fs.mkdirSync(repo);
 const git=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true});
 try{git(root,'init','--bare',remote);git(repo,'init');git(repo,'config','user.name','Fixture');git(repo,'config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(repo,'file'),'fixture');git(repo,'add','--','file');git(repo,'commit','-m','fixture');git(repo,'remote','add','fixture',remote);
 const review=await api.reviewPush(repo,'fixture');
 const receipt=await api.pushReviewed({...review,explicitPush:true});assert.equal(receipt.commit,review.expectedHead);
 assert.equal(git(remote,'rev-parse',`refs/heads/${review.expectedBranch}`).trim(),review.expectedHead);
 git(repo,'remote','set-url','--push','fixture',path.join(root,'missing.git'));
 await assert.rejects(()=>api.pushReviewed({...review,explicitPush:true}),/REMOTE_REVIEW_STALE/);
 const controller=new AbortController();controller.abort();
 await assert.rejects(()=>api.snapshot(repo,['file'],{signal:controller.signal}),/CANCELLED_BEFORE_DISPATCH/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('commit detects hook-added unreviewed path rather than certifying scope',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-hook-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 try{git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(root,'chosen.txt'),'one');fs.writeFileSync(path.join(root,'other.txt'),'one');
 git('add','--','chosen.txt','other.txt');git('commit','-m','fixture');
 fs.writeFileSync(path.join(root,'chosen.txt'),'two');fs.writeFileSync(path.join(root,'other.txt'),'two');
 git('config','core.hooksPath','.git/hooks');fs.writeFileSync(path.join(root,'.git/hooks/pre-commit'),'#!/bin/sh\ngit add -- other.txt\n');
 const review=await api.snapshot(root,['chosen.txt']);
 await assert.rejects(()=>api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'reviewed',explicitCommit:true}),/EFFECT_OUTSIDE_REVIEW/);
 assert.equal(git('show','HEAD:other.txt'),'two');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('same-path hook content mutation cannot certify reviewed bytes',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-hook-bytes-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 try {git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(root,'chosen.txt'),'one');git('add','--','chosen.txt');git('commit','-m','fixture');
 fs.writeFileSync(path.join(root,'chosen.txt'),'reviewed');
 fs.writeFileSync(path.join(root,'.git/hooks/pre-commit'),'#!/bin/sh\nprintf unreviewed > chosen.txt\ngit add -- chosen.txt\n');
 const review=await api.snapshot(root,['chosen.txt']);
 await assert.rejects(()=>api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'reviewed',explicitCommit:true}),/EFFECT_UNKNOWN_REVIEWED_BYTES/);
 assert.equal(git('show','HEAD:chosen.txt'),'unreviewed');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('Windows CRLF working bytes bind Git-cleaned expected blob without false UNKNOWN',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-crlf-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 try {git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');git('config','core.autocrlf','true');
 fs.writeFileSync(path.join(root,'chosen.txt'),'one\r\n');git('add','--','chosen.txt');git('commit','-m','fixture');
 fs.writeFileSync(path.join(root,'chosen.txt'),'two\r\n');const review=await api.snapshot(root,['chosen.txt']);
 const receipt=await api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'reviewed CRLF',explicitCommit:true});
 assert.equal(receipt.operation,'COMMIT');assert.equal(git('show','HEAD:chosen.txt'),'two\n');
 assert.equal(git('rev-parse','HEAD:chosen.txt').trim(),review.files[0][2]);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('multiple push URLs are rejected both during review and after a captured single destination',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-multi-push-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 try {git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.writeFileSync(path.join(root,'chosen.txt'),'one');git('add','--','chosen.txt');git('commit','-m','fixture');
 git('remote','add','fixture',path.join(root,'one.git'));const review=await api.reviewPush(root,'fixture');
 git('config','--add','remote.fixture.pushurl',path.join(root,'one.git'));git('config','--add','remote.fixture.pushurl',path.join(root,'two.git'));
 await assert.rejects(()=>api.reviewPush(root,'fixture'),/MULTIPLE_PUSH_DESTINATIONS/);
 await assert.rejects(()=>api.pushReviewed({...review,explicitPush:true}),/MULTIPLE_PUSH_DESTINATIONS/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('selected-path executable mode changed by hook is not certified even with identical bytes',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'purp-git-hook-mode-'));
 const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
 try {git('init');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');git('config','core.filemode','false');
 fs.writeFileSync(path.join(root,'chosen.txt'),'one');git('add','--','chosen.txt');git('commit','-m','fixture');
 fs.writeFileSync(path.join(root,'chosen.txt'),'two');const review=await api.snapshot(root,['chosen.txt']);
 fs.writeFileSync(path.join(root,'.git/hooks/pre-commit'),'#!/bin/sh\ngit update-index --chmod=+x -- chosen.txt\n');
 await assert.rejects(()=>api.commitReviewed({cwd:root,paths:['chosen.txt'],snapshotId:review.snapshotId,message:'reviewed',explicitCommit:true}),/EFFECT_UNKNOWN_REVIEWED_MODE/);
 assert.match(git('ls-tree','HEAD','--','chosen.txt'),/^100755 /);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
