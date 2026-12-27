'use strict';

// Opt-in MCP surface. Interpret a small declarative subset, never evaluate user JS.
// Dispatch through the same permission and tool runtime as a normal MCP request.
const readable = new Set(['read','list','ls','search','glob','grep','file_exists']);
const schema = (field, description) => ({
  type: 'object', properties: {[field]: {type: 'string',description}},
  additionalProperties:false, required:[field]
});
const tools = [
  {name:'search',description:'Find permitted operations and their input schemas. Empty query lists the first 8.',inputSchema:schema('query','Tool name or keyword')},
  {name:'execute',description:'Up to 8 sequential operations. Write requires a host-approved output filename and explicit content. Each line is await tools.NAME(JSON_OBJECT); Use "$previous" as a top-level field value to pass the prior text. Only the final output and per-step receipts return. No other code.',inputSchema:schema('program','Example: await tools.read({"path":"README.md"});')}
];

function parse(program, available) {
  if(typeof program !== 'string' || !program.trim() || Buffer.byteLength(program)>8192) throw Error('Invalid program size');
  const lines=program.trim().split(/\r?\n/);
  if(lines.length>8) throw Error('Too many steps');
  return lines.map((line,index)=>{
    const m=/^await tools\.([a-z_]+)\((\{.*\})\);$/.exec(line.trim());
    if(!m || !available.has(m[1])) throw Error('Unsupported or unapproved step '+(index+1));
    const args=JSON.parse(m[2]);
    for(const [key,value] of Object.entries(args)) {
      if(!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) || key in Object.prototype ||
         ['permissionProfile','operatorInitiated','approved','cwd','root','workspace','env'].includes(key) ||
         !['string','number','boolean'].includes(typeof value) || (index===0 && value==='$previous'))
        throw Error('Unsupported argument in step '+(index+1));
    }
    return {name:m[1],args};
  });
}
function validOutput(file) {
  return typeof file==='string' && /^[a-zA-Z0-9_-]{1,64}\.(?:txt|md|json|csv)$/.test(file)
    && !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(file);
}
async function run(name, args, {definitions, permitted, invoke, now=Date.now, outputFile}) {
  const allowed = tool=>(readable.has(tool) || (tool==='write' && validOutput(outputFile))) && permitted(tool);
  const available=new Map(definitions.filter(d=>allowed(d.name)).map(d=>[d.name,d]));
  if(name==='search'){
    if(typeof args.query!=='string'||args.query.length>120) throw Error('Invalid query');
    const q=args.query.toLowerCase();
    return [...available.values()].filter(d=>(d.name+' '+(d.description||'')).toLowerCase().includes(q)).slice(0,8)
      .map(d=>d.name==='write' ? {name:'write',description:'Write the approved report '+outputFile+' only',
        inputSchema:{type:'object',additionalProperties:false,required:['path','content'],properties:{path:{const:outputFile},content:{type:'string'}}}}
        : {name:d.name,description:d.description,inputSchema:d.inputSchema});
  }
  if(name!=='execute') throw Error('Compact mode exposes search and execute only');
  const steps=parse(args.program,available);
  for(const [i,step] of steps.entries()) {
    if(step.name==='write' && (i!==steps.length-1 || step.args.path!==outputFile ||
       typeof step.args.content!=='string' || Object.keys(step.args).length!==2))
      throw Error('Only a final write to the host-approved report is permitted');
  }
  const deadline=now()+15000, receipts=[];
  let output='';
  for(const step of steps){
    const start=now();
    if(start>=deadline || !allowed(step.name)) throw Error('Step stopped by budget or permissions');
    const input={...step.args};
    for(const k of Object.keys(input)) if(input[k]==='$previous') {
      if(output.length>2048) throw Error('Previous result exceeds argument limit');
      input[k]=output;
    }
    if(step.name==='write') {
      const fs=require('node:fs');
      try {
        const stat=fs.lstatSync(outputFile);
        if (!stat.isFile() || stat.nlink!==1) throw Error('Unsafe approved output');
      } catch(e) { if(e.code!=='ENOENT') throw e; }
    }
    let result;
    try { result=await invoke(step.name,input); }
    catch { result={ok:false,error:'Dispatcher did not return a result'}; }
    if (step.name==='write' && result?.ok===true) {
      let same=false;
      try {
        const fs=require('node:fs');
        const info=fs.lstatSync(outputFile);
        same=info.isFile() && info.nlink===1 && info.size===Buffer.byteLength(input.content) &&
          fs.readFileSync(outputFile).equals(Buffer.from(input.content));
      } catch {}
      if (!same) result={ok:false,error:'Write effect unconfirmed. Reconcile before retrying'};
    }
    if (!result) result={ok:false,error:'Missing dispatch result'};
    const receipt={tool:step.name,ok:result.ok===true,ms:now()-start};
    if (step.name==='write') receipt.effect=result.ok===true?'verified':'unconfirmed';
    receipts.push(receipt);
    if(result.ok!==true) return {ok:false,receipts,error:String(result.error||'Tool failed').slice(0,512)};
    output=String(result.content ?? result.stdout ?? '');
  }
  return {ok:true,receipts,output:output.slice(0,12000),truncated:output.length>12000};
}
module.exports={tools,run};
