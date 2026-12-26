'use strict';
// Typed adapter for existing HOME git-pr owner. No endpoint or repository is created.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {trackedSpawn}=require('./child-registry');
async function git(cwd,args,options={}) {
 if(options.signal?.aborted)throw Error('GIT_CANCELLED_BEFORE_DISPATCH');
 return await new Promise((resolve,reject)=>{
  const child=trackedSpawn('git',args,{cwd,windowsHide:true,shell:false,
    timeoutMs:options.timeout||30000,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_LITERAL_PATHSPECS:'1'}});
  const stdout=[];let total=0,settled=false;
  const abort=()=>{child.kill();fail(Error('GIT_EFFECT_UNKNOWN_CANCELLED'));};
  options.signal?.addEventListener('abort',abort,{once:true});
  const fail=e=>{if(!settled){settled=true;reject(e);}};
  child.stdout.on('data',data=>{total+=data.length;if(total>16*1024*1024){child.kill();fail(Error('GIT_OUTPUT_LIMIT'));}else stdout.push(data);});
  // Drain stderr without exposing credentials/remote URLs in error messages.
  child.stderr.on('data',()=>{});
  child.on('error',()=>fail(Error('GIT_EXECUTION_UNAVAILABLE')));
  child.on('close',code=>{options.signal?.removeEventListener('abort',abort);if(settled)return;settled=true;
    if(code!==0)reject(Error('GIT_COMMAND_FAILED:'+String(code)));else resolve(options.binary?Buffer.concat(stdout):Buffer.concat(stdout).toString('utf8'));});
 });
}

function parseStatus(raw) {
 const chunks=raw.split('\0'); const entries=[];
 for(let i=0;i<chunks.length;i++) {
  const item=chunks[i]; if(!item)continue;
  if(item.length<4||item[2]!==' ')throw Error('GIT_STATUS_INVALID');
  const status=item.slice(0,2),file=item.slice(3);
  const renamed=/[RC]/.test(status); const original=renamed?chunks[++i]:null;
  if(renamed&&!original)throw Error('GIT_STATUS_RENAME_MISSING');
  entries.push({status,path:file,originalPath:original});
 }
 return entries;
}
async function rootFor(cwd,signal) {
 const root=fs.realpathSync(cwd);
 const reported=fs.realpathSync(((await git(root,['rev-parse','--show-toplevel'],{signal}))).trim());
 if(root!==reported)throw Error('GIT_PROJECT_ROOT_REQUIRED');
 return root;
}
function allowedPaths(root,paths) {
 if(!Array.isArray(paths)||!paths.length||paths.length>200)throw Error('GIT_EXPLICIT_PATHS_REQUIRED');
 return [...new Set(paths)].map(p=>{
  if(typeof p!=='string'||!p||p.includes('\0')||path.isAbsolute(p)||p.split(/[\\/]/).some(x=>x==='..'||x==='.git'))throw Error('GIT_PATH_INVALID');
  const resolved=path.resolve(root,p); if(!resolved.startsWith(root+path.sep))throw Error('GIT_PATH_ESCAPE');
  // Reject traversal via parent junctions/symlinks, including a deleted target's existing parent.
  let existing=resolved;while(!fs.existsSync(existing)&&existing!==root)existing=path.dirname(existing);
  const real=fs.realpathSync(existing);if(real!==root&&!real.startsWith(root+path.sep))throw Error('GIT_PATH_ESCAPE');
  return p;
 });
}
async function snapshot(cwd,paths,{signal}={}) {
 const root=await rootFor(cwd,signal);const selected=allowedPaths(root,paths);
 const head=(await git(root,['rev-parse','HEAD'],{signal})).trim();
 const branch=(await git(root,['symbolic-ref','--quiet','--short','HEAD'],{signal})).trim();
 const raw=await git(root,['status','--porcelain=v1','-z','--untracked-files=all'],{signal});
 const tracked=await git(root,['diff','--binary','HEAD','--',...selected],{signal});
 const fileMode=(await git(root,['config','--get','--default','true','--bool','core.filemode'],{signal})).trim()==='true';
 const files=[];for(const p of selected) {
  const f=path.join(root,p);if(!fs.existsSync(f)){files.push([p,'ABSENT']);continue;}
  if(!fs.lstatSync(f).isFile())throw Error('GIT_EXPLICIT_FILE_REQUIRED');
  const hash=crypto.createHash('sha256');const fd=fs.openSync(f,'r');
  try{const b=Buffer.alloc(65536);let n;while((n=fs.readSync(fd,b,0,b.length,null))>0)hash.update(b.subarray(0,n));}finally{fs.closeSync(fd);}
  const expectedGitBlob=(await git(root,['hash-object','--path='+p,'--',p],{signal})).trim();
  const index=await git(root,['ls-files','--stage','-z','--',p],{signal});
  const indexedMode=/^([0-9]+) /.exec(index)?.[1];
  const expectedMode=fileMode?((fs.statSync(f).mode&0o111)?'100755':'100644'):(indexedMode||'100644');
  files.push([p,hash.digest('hex'),expectedGitBlob,expectedMode]);
 }
 const snapshotId=crypto.createHash('sha256').update(JSON.stringify({root,head,branch,raw,tracked,files})).digest('hex');
 let reviewDiff=tracked;
 const untracked=new Set(parseStatus(raw).filter(entry=>entry.status==='??').map(entry=>entry.path));
 for(const selectedPath of selected.filter(file=>untracked.has(file))) {
  const file=path.join(root,selectedPath),size=fs.statSync(file).size;
  reviewDiff+='\nNew file: '+selectedPath+' ('+size+' bytes)\n';
  if(size>256*1024)throw Error('GIT_REVIEW_TOO_LARGE_NARROW_FILES');
  const bytes=fs.readFileSync(file);
  reviewDiff+=bytes.includes(0)?'[Binary file: inspect captured SHA-256 before confirmation]\n':bytes.toString('utf8')+'\n';
 }
 return {root,head,branch,paths:selected,entries:parseStatus(raw),snapshotId,diff:reviewDiff,files};
}
async function commitReviewedOwned({cwd,paths,snapshotId,message,explicitCommit=false,signal}) {
 if(!explicitCommit||typeof message!=='string'||!message.trim()||message.length>2000)throw Error('GIT_COMMIT_APPROVAL_REQUIRED');
 const before=await snapshot(cwd,paths,{signal});if(before.snapshotId!==snapshotId)throw Error('GIT_REVIEW_STALE');
 // Scope every argv path literally; never git add -A or implicit all-file commit.
 await git(before.root,['add','--',...before.paths],{signal});
 try{await git(before.root,['commit','--only','-m',message,'--',...before.paths],{signal});}
 catch(e){throw Object.assign(Error('GIT_COMMIT_FAILED_SCOPED_INDEX_MAY_REMAIN'),{cause:e});}
 const afterHead=(await git(before.root,['rev-parse','HEAD'],{signal})).trim();
 if(afterHead===before.head)throw Error('GIT_COMMIT_NOT_OBSERVED');
 const parentLine=(await git(before.root,['rev-list','--parents','-n','1',afterHead],{signal})).trim().split(/\s+/);
 if(parentLine.length!==2||parentLine[1]!==before.head)throw Error('GIT_COMMIT_EFFECT_UNKNOWN_PARENT');
 const committedPaths=(await git(before.root,['diff-tree','--no-commit-id','--name-only','-r','-z',afterHead],{signal})).split('\0').filter(Boolean);
 if(!committedPaths.length||committedPaths.some(p=>!before.paths.includes(p)))throw Error('GIT_COMMIT_EFFECT_OUTSIDE_REVIEW');
 for(const [selectedPath,expectedSha256,expectedGitBlob,expectedMode] of before.files) {
  const tree=await git(before.root,['ls-tree','-z',afterHead,'--',selectedPath],{signal});
  if(expectedSha256==='ABSENT') {if(tree)throw Error('GIT_COMMIT_EFFECT_UNKNOWN_REVIEWED_DELETION');continue;}
  const match=/^([0-9]+) blob ([a-f0-9]+)\t/.exec(tree);
  if(!match)throw Error('GIT_COMMIT_EFFECT_UNKNOWN_REVIEWED_BLOB_MISSING');
  if(match[1]!==expectedMode)throw Error('GIT_COMMIT_EFFECT_UNKNOWN_REVIEWED_MODE');
  if(match[2]!==expectedGitBlob)
   throw Error('GIT_COMMIT_EFFECT_UNKNOWN_REVIEWED_BYTES');
 }
 return {ok:true,operation:'COMMIT',beforeHead:before.head,commit:afterHead,paths:committedPaths,pushed:false};
}
async function reviewPush(cwd,remote,{signal}={}) {
 if(typeof remote!=='string'||!/^[-a-zA-Z0-9_]+$/.test(remote)||remote.startsWith('-'))throw Error('GIT_REMOTE_INVALID');
 const root=await rootFor(cwd,signal);
 const expectedHead=(await git(root,['rev-parse','HEAD'],{signal})).trim();
 const expectedBranch=(await git(root,['symbolic-ref','--quiet','--short','HEAD'],{signal})).trim();
 const urls=(await git(root,['remote','get-url','--push','--all',remote],{signal})).trim().split('\n').filter(Boolean);
 if(urls.length!==1)throw Error('GIT_MULTIPLE_PUSH_DESTINATIONS_UNSUPPORTED');
 const url=urls[0];
 let destination=url;
 try { const parsed=new URL(url);parsed.username='';parsed.password='';parsed.search='';parsed.hash='';destination=parsed.toString(); }
 catch (_) { destination=url.replace(/^[^@\s]+@/,'').replace(/[?#].*$/,''); }
 return {cwd:root,remote,destination,expectedHead,expectedBranch,
  expectedRemoteSha256:crypto.createHash('sha256').update(url).digest('hex')};
}
async function pushReviewedOwned({cwd,expectedHead,expectedBranch,remote,expectedRemoteSha256,explicitPush=false,signal}) {
 if(!explicitPush||typeof remote!=='string'||!/^[-a-zA-Z0-9_]+$/.test(remote)||remote.startsWith('-'))throw Error('GIT_PUSH_APPROVAL_REQUIRED');
 const root=await rootFor(cwd,signal);const head=(await git(root,['rev-parse','HEAD'],{signal})).trim();
 const branch=(await git(root,['symbolic-ref','--quiet','--short','HEAD'],{signal})).trim();
 if(head!==expectedHead||branch!==expectedBranch)throw Error('GIT_PUSH_REVIEW_STALE');
 // Must already exist; never create a remote or force-push.
 const urls=(await git(root,['remote','get-url','--push','--all',remote],{signal})).trim().split('\n').filter(Boolean);
 if(urls.length!==1)throw Error('GIT_MULTIPLE_PUSH_DESTINATIONS_UNSUPPORTED');
 const remoteUrl=urls[0];
 const remoteSha256=crypto.createHash('sha256').update(remoteUrl).digest('hex');
 if(!expectedRemoteSha256||remoteSha256!==expectedRemoteSha256)throw Error('GIT_REMOTE_REVIEW_STALE');
 const ref=`refs/heads/${branch}`;
 const receipt=await git(root,['push','--porcelain',remote,`${head}:${ref}`],{timeout:120000,signal});
 if(!receipt.split('\n').some(line=>/^([ =*]|\+)\t/.test(line)))throw Error('GIT_PUSH_NOT_CONFIRMED');
 return {ok:true,operation:'PUSH',commit:head,branch,remote,receipt};
}
// Serialize mutations from this adapter; external Git actors still require snapshot reconciliation.
const repositoryMutationOwners=new Map();
async function withRepositoryMutation(cwd,operation) {
 const root=fs.realpathSync(cwd);const previous=repositoryMutationOwners.get(root)||Promise.resolve();
 let release;const owned=new Promise(resolve=>{release=resolve;});repositoryMutationOwners.set(root,owned);
 await previous;
 try{return await operation();}finally{release();if(repositoryMutationOwners.get(root)===owned)repositoryMutationOwners.delete(root);}
}
const commitReviewed=options=>withRepositoryMutation(options.cwd,()=>commitReviewedOwned(options));
const pushReviewed=options=>withRepositoryMutation(options.cwd,()=>pushReviewedOwned(options));
module.exports={parseStatus,snapshot,commitReviewed,reviewPush,pushReviewed};
