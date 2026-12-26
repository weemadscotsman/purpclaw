'use strict';
async function* query(gateway,prompt,options={}){const queue=[],waiting=[];let finished=false,failure=null;const push=value=>{if(waiting.length)waiting.shift()({value,done:false});else queue.push(value);},listeners={
 'message.delta':payload=>push({type:'assistant',subtype:'content_block_delta',session_id:payload.session_id,delta:{type:'text_delta',text:payload.delta}}),
 'tool.start':payload=>push({type:'assistant',subtype:'tool_use',session_id:payload.session_id,tool:{name:payload.tool,input:payload.arguments}}),
 'tool.complete':payload=>push({type:'user',subtype:'tool_result',session_id:payload.session_id,tool_result:{name:payload.tool,is_error:payload.ok===false,content:payload.result,error:payload.error}}),
 'message.retry':payload=>push({type:'system',subtype:'retry',session_id:payload.session_id,attempt:payload.attempt,reason:payload.reason}),
 'approval.request':payload=>push({type:'system',subtype:'approval_request',session_id:payload.session_id,request:payload}),
 };
 for(const[event,handler]of Object.entries(listeners))gateway.on(event,handler);push({type:'system',subtype:'init',session_id:options.session_id||null,model:gateway.model,tools:gateway.capabilities?.().methods||[]});
 gateway.submit({prompt,...options,platform:'sdk'}).then(result=>{push({type:'result',subtype:'success',session_id:result.session_id,result:result.message,structured_output:result.output,usage:result.usage,trace_id:result.trace_id});}).catch(error=>{failure=error;push({type:'result',subtype:'error',session_id:options.session_id||null,error:error.message,code:error.code});}).finally(()=>{finished=true;while(waiting.length)waiting.shift()({done:true});for(const[event,handler]of Object.entries(listeners))gateway.off(event,handler);});
 try{while(!finished||queue.length){if(queue.length){yield queue.shift();continue;}const next=await new Promise(resolve=>waiting.push(resolve));if(next.done)break;yield next.value;}}finally{for(const[event,handler]of Object.entries(listeners))gateway.off(event,handler);}if(failure&&options.throw_on_error)throw failure;}
module.exports={query};
