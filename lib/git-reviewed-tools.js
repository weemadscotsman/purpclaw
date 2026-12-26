'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const defaultActions=require('./git-reviewed-actions');
const defaultApprovals=require('./remote-approvals');
function createReviewedGitTools({actions=defaultActions,approvals=defaultApprovals,claimDirectory=approvals.DIR}={}) {
 function owner(context) {
  const a=context.gitReviewAuthority;
  if(!a||!a.principalId||!a.sessionId||!a.turnId||!a.callId)throw Error('GIT_EXPLICIT_AUTHENTICATED_OWNER_REQUIRED');
  return a;
 }
 async function review(args,context) {
  const a=owner(context);const action=args.action;
  if(!['COMMIT','PUSH'].includes(action))throw Error('GIT_ACTION_REQUIRED');
  if(typeof args.clientReviewId!=='string'||!args.clientReviewId.match(/^[a-zA-Z0-9_-]{8,80}$/))throw Error('GIT_CLIENT_REVIEW_ID_REQUIRED');
  const message=String(args.message||'').trim();
  let prepared;
  if(action==='COMMIT') {
   if(!message||message.length>2000)throw Error('GIT_COMMIT_MESSAGE_REQUIRED');
   const snap=await actions.snapshot(args.root,args.paths);
   if(snap.diff.length>256*1024)throw Error('GIT_REVIEW_TOO_LARGE_NARROW_FILES');
   prepared={cwd:snap.root,paths:snap.paths,snapshotId:snap.snapshotId,message,head:snap.head,branch:snap.branch,diff:snap.diff,files:snap.files};
  } else prepared=await actions.reviewPush(args.root,args.remote);
  const tool=action==='COMMIT'?'git.commit.reviewed':'git.push.reviewed';
  const scope={action,prepared,principalId:a.principalId,sessionId:a.sessionId,clientReviewId:args.clientReviewId};
  const operationId=crypto.randomUUID();
  const grant=approvals.queue({tool,args:scope,context:{missionId:a.principalId,runId:a.sessionId,operationId},ttlSeconds:300});
  return {ok:true,review:{...prepared,action,requestId:grant.requestId,expiresAt:grant.expiresAt,clientReviewId:args.clientReviewId,scopeHash:grant.scopeHash}};
 }
 async function execute(tool,args,context) {
  const a=owner(context);const id=args.requestId;
  if(typeof id!=='string'||!id.match(/^[a-f0-9]{16}$/))throw Error('GIT_REVIEW_ID_INVALID');
  const request=approvals.get(id);if(!request)throw Error('GIT_REVIEW_MISSING');
  const scope=request.args;
  if(request.tool!==tool||scope?.principalId!==a.principalId||scope?.sessionId!==a.sessionId||
    request.context?.missionId!==a.principalId||request.context?.runId!==a.sessionId)throw Error('GIT_REVIEW_OWNER_OR_ACTION_MISMATCH');
  const expiresAt=new Date(request.expiresAt).getTime();
  if(!Number.isFinite(expiresAt)||expiresAt<=Date.now())throw Error('GIT_REVIEW_EXPIRED');
  if(request.consumed||request.status!=='pending')throw Error('GIT_REVIEW_ALREADY_USED');
  // Durable exclusive claim across server processes. Never replay after an ambiguous mutation.
  fs.mkdirSync(claimDirectory,{recursive:true});const claim=path.join(claimDirectory,id+'.git-action-claim');
  let fd;try{fd=fs.openSync(claim,'wx');fs.writeFileSync(fd,JSON.stringify({callId:a.callId,turnId:a.turnId,claimedAt:Date.now()}));fs.fsyncSync(fd);}catch(_){throw Error('GIT_REVIEW_ALREADY_CLAIMED');}finally{if(fd!==undefined)fs.closeSync(fd);}
  const approved=approvals.approve(id,{notes:'Explicit authenticated composer confirmation for exact captured Git review'});
  if(approved?.decision!=='approved')throw Error('GIT_REVIEW_APPROVAL_FAILED');
  const consumed=approvals.consume(id,{operationId:request.context.operationId,missionId:a.principalId,runId:a.sessionId,tool,args:scope});
  if(!consumed.consumed)throw Error('GIT_REVIEW_CONSUME_FAILED');
  const result=tool==='git.commit.reviewed'?
   await actions.commitReviewed({...scope.prepared,explicitCommit:true}):await actions.pushReviewed({...scope.prepared,explicitPush:true});
  return {...result,requestId:id,clientReviewId:scope.clientReviewId,scopeHash:request.scopeHash};
 }
 return {review,execute};
}
module.exports={createReviewedGitTools};
