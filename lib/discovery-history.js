'use strict';

// Read tool status only. Filenames, session IDs, tool args, user and model text,
// credentials, returned content and error messages must not enter the cursor.
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash}=require('node:crypto');
function tag(value) {
  return createHash('sha256').update(value).digest('hex').slice(0,32);
}
function project(entry,source) {
  if (entry?.type!=='tool_call' || typeof entry.tool!=='string' ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,79}$/.test(entry.tool) || entry.tool in Object.prototype ||
      !Number.isSafeInteger(entry.seq) || entry.seq<1) return null;
  const failed=['FAILED','BLOCKED','LOOPING','TIMED_OUT','OUTCOME_UNKNOWN'].includes(entry.status);
  // A successful dispatch alone is not evidence of its effect.
  const verified=entry.status==='SUCCESS' && entry.verified===true;
  const key=entry.turnId;
  const turn=typeof key==='string'||typeof key==='number' ? tag(String(key)) : null;
  const ts=Date.parse(entry.timestamp);
  return {tool:entry.tool,sessionId:source,turn,seq:entry.seq,receipt:tag(source+':'+entry.seq),
    ts:Number.isFinite(ts)?new Date(ts).toISOString():null,ok:verified?true:failed?false:null};
}
async function readHistory(directory,previous,limit=16*1024*1024) {
  if (!Number.isSafeInteger(limit)||limit<1024||limit>32*1024*1024) throw Error('Invalid history budget');
  const cursor={version:1,files:{}};
  const summary={files:0,read:0,reused:0,removed:0,invalid:0,unverified:0,bytes:0};
  const prior=previous?.version===1 && previous.files || {};
  const root=await fs.lstat(directory).catch(err=>{
    if (err.code!=='ENOENT') throw err;
    return null;
  });
  if (!root) {
    summary.removed=Object.keys(prior).length;
    return {events:[],summary,cursor};
  }
  if(!root.isDirectory() || root.isSymbolicLink()) throw Error('Expected a real trace directory');
  const files=(await fs.readdir(directory,{withFileTypes:true})).filter(e=>e.isFile()&&e.name.endsWith('.jsonl'));
  if(files.length>5000) throw Error('Trace file limit exceeded');
  const events=[];
  for (const entry of files.sort((a,b)=>a.name.localeCompare(b.name))) {
    const file=path.join(directory,entry.name);
    const stat=await fs.lstat(file);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>4194304) throw Error('Unsupported trace file');
    const key=tag(entry.name);
    const rev=[stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
    let record=prior[key];
    if (record?.rev===rev && Array.isArray(record.events)) summary.reused++;
    else {
      if (summary.bytes+stat.size>limit) throw Error('History review exceeds read budget. No cursor committed');
      const raw=await fs.readFile(file,'utf8');
      const after=await fs.lstat(file);
      if (stat.ino!==after.ino || stat.mtimeMs!==after.mtimeMs || stat.size!==after.size)
        throw Error('Trace changed during review. Retry when stable');
      summary.bytes+=stat.size;
      summary.read++;
      record={rev,events:[],invalid:0};
      const seq=new Set();
      for(const line of raw.split('\n')) {
        if(!line.trim()) continue;
        let event;
        try { event=JSON.parse(line); } catch { record.invalid++; continue; }
        const item=project(event,key);
        if(!item) continue;
        if(seq.has(item.seq)) continue;
        seq.add(item.seq);
        record.events.push(item);
      }
    }
    cursor.files[key]=record;
    summary.files++;
    summary.invalid+=record.invalid;
    if (events.length+record.events.length>50000) throw Error('History event limit exceeded');
    for (const item of record.events) {
      if(item.ok===null) summary.unverified++;
      events.push(item);
    }
  }
  summary.removed=Object.keys(prior).filter(key=>!(key in cursor.files)).length;
  summary.toolEvents=events.length;
  return {events,summary,cursor};
}
module.exports={readHistory};
