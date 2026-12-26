'use strict';
const path = require('path');
const cp = require('child_process');
exports.run = function(args) {
 const dir = process.env.PURP_MEMORY_HOME || 'L:\\PIMP-EDDIE-20261220';
 const op = args[0] || 'web';
 if(op === 'web') {
   const child=cp.spawn(path.join(dir,'PURP Memory.exe'),[],{cwd:dir,detached:true,stdio:'ignore',windowsHide:true});
   return new Promise((resolve,reject)=>{ child.once('error',reject);child.once('spawn',()=>{child.unref();resolve()}) });
 }
 if(op==='ask' || op==='approve') {
   if (op==='approve' && args.length!==1) throw Error('Use stdin to approve the decision');
   if (op==='ask' && (!['E2B','E4B'].includes(args[1]) || args.length>3 || !['off','on'].includes(args[2]||'off'))) throw Error('ask E2B|E4B on|off, question on stdin');
   const cmd = op==='ask'?['ask','--model',args[1],...(args[2]==='on'?[]:['--off'])]:['approve'];
   return invoke([...cmd,'--stdin']);
 }
 if(!(['status','restore'].includes(op) && args.length===1) &&
    !(op==='recall' && /^[a-f0-9]{64}$/.test(args[1]) && (args.length===2 || (args.length===4 && args[2]==='--model' && ['E2B','E4B','both'].includes(args[3])))))
   throw Error('Use pimp web for private search or questions. Commands: status, restore, recall <revision> [--model E2B|E4B|both]');
 return invoke(args);
 function invoke(args){
 const exe=path.join(process.env.LOCALAPPDATA,'Programs','Python','Python311','python.exe');
 const result=cp.spawnSync(exe,['mobile_link.py',...args],{cwd:dir,env:{...process.env,TEMP:dir,TMP:dir},stdio:'inherit',windowsHide:true});
 if(result.status!==0) throw Error('PIMP operation failed. Check paired S25 and reader.');
 }
};
