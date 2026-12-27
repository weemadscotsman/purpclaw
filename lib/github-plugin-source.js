'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const reserved = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;
const validName = s => typeof s === 'string' && !(s in Object.prototype) && /^[\w-][\w.-]{0,95}$/.test(s) && !reserved.test(s) && !s.endsWith('.');
function check(file) {
  if (typeof file !== 'string' || !file || file.length > 240 || file.split('/').some(part =>
    !part || part === '.' || part === '..' || /[. ]$|[\\:*?"<>|\x00-\x1f]/.test(part) ||
    reserved.test(part) || /^(?:\.git|node_modules|\.npmrc|\.purp-source\.json)$/i.test(part)))
    throw Error('Unsafe or unsupported plugin path');
  return file;
}
async function bytes(fetcher, url, max) {
  const res = await fetcher(url, {redirect:'error', signal:AbortSignal.timeout(20000),
    headers:{'User-Agent':'PURPCLAW-plugin-installer'}});
  if (!res.ok) throw Error('GitHub HTTP '+res.status);
  let size = 0;
  const parts = [];
  for await (const part of res.body) {
    size += part.length;
    if (size > max) throw Error('Download exceeds limit');
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function github(source, fetcher) {
  const match = /^(?:https:\/\/github\.com\/|github\.com\/)?([\w-]+)\/([\w.-]+)(?:\/tree\/([\w.-]+)(?:\/(.+))?)?\/?$/.exec(source);
  if (!match || !validName(match[2]) || (match[3] && !validName(match[3]))) throw Error('Expected GitHub owner/repo or tree URL');
  const repo = match[1]+'/'+match[2].replace(/\.git$/,'');
  const prefix = match[4] ? check(match[4].replace(/\/$/,''))+'/' : '';
  const api = async suffix => JSON.parse(await bytes(fetcher,'https://api.github.com/repos/'+repo+suffix,8000000));
  const {sha} = await api('/commits/'+(match[3] || 'HEAD'));
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid revision');
  const tree = await api('/git/trees/'+sha+'?recursive=1');
  if (tree.truncated || !Array.isArray(tree.tree)) throw Error('Incomplete GitHub tree');
  const files = tree.tree.filter(t=>t.path.startsWith(prefix) && t.type!=='tree').map(t=>{
    if (t.type!=='blob' || !['100644','100755'].includes(t.mode)) throw Error('Links and submodules are unsupported');
    return {name:t.path.slice(prefix.length),size:t.size,load:async()=>{
      const data = await bytes(fetcher,'https://raw.githubusercontent.com/'+repo+'/'+sha+'/'+t.path.split('/').map(encodeURIComponent).join('/'),t.size);
      const digest = crypto.createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex');
      if (digest!==t.sha) throw Error('GitHub content mismatch');
      return data;
    }};
  });
  return {files,origin:{repo,sha,prefix}};
}
function local(source) {
  const files=[];
  function walk(dir) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error('Links are unsupported');
    for (const ent of fs.readdirSync(dir,{withFileTypes:true})) {
      if (/^(?:\.git|node_modules)$/i.test(ent.name)) continue;
      const child=path.join(dir,ent.name);
      if (ent.isDirectory()) walk(child);
      else if (ent.isFile()) {
        files.push({name:path.relative(source,child).split(path.sep).join('/'),size:fs.statSync(child).size,load:()=>fs.readFileSync(child)});
        if(files.length>512) throw Error('Too many files');
      } else throw Error('Links are unsupported');
    }
  }
  walk(source);
  return {files,origin:{local:true}};
}
function prepare(dir) {
  const read = file=>JSON.parse(fs.readFileSync(path.join(dir,file),'utf8'));
  if (!fs.existsSync(path.join(dir,'package.json'))) return false;
  const pkg=read('package.json');
  if (!['dependencies','optionalDependencies','peerDependencies'].some(k=>Object.keys(pkg[k]||{}).length)) return false;
  if (pkg.workspaces || fs.existsSync(path.join(dir,'npm-shrinkwrap.json'))) throw Error('Unsupported workspace or shrinkwrap');
  if (!fs.existsSync(path.join(dir,'package-lock.json'))) throw Error('Runtime dependencies require package-lock.json');
  const lock=read('package-lock.json');
  if (lock.lockfileVersion!==3 || !lock.packages || !lock.packages['']) throw Error('Require npm lock v3');
  for (const [key,item] of Object.entries(lock.packages)) {
    if (!key) continue;
    check(key.replace(/node_modules\//g,'deps/'));
    if (!/^node_modules\//.test(key) || item.link || !/^https:\/\/registry\.npmjs\.org\/[\w@./%-]+\.tgz$/.test(item.resolved) ||
        !/^sha512-[A-Za-z0-9+/]+=*$/.test(item.integrity)) throw Error('Require pinned npm registry tarballs');
  }
  const npm=path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
  if (!fs.existsSync(npm)) throw Error('Bundled npm required for runtime dependencies');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|temp|tmp|home|userprofile|localappdata|appdata)$/i.test(k)));
  try {
    execFileSync(process.execPath,[npm,'ci','--offline','--omit=dev','--ignore-scripts','--no-audit','--no-fund','--no-bin-links','--workspaces=false'],
      {cwd:dir,env,timeout:90000,windowsHide:true,stdio:'ignore'});
  } catch { throw Error('Offline npm ci failed. Verify the lock and cache dependencies before installing'); }
  return true;
}
async function installPluginFromSource(name,source,target,fetcher=globalThis.fetch) {
  let stage;
  try {
    if (!validName(name) || path.basename(target)!==name) throw Error('Invalid plugin name');
    if (fs.existsSync(target)) throw Error('Plugin already installed');
    const {files,origin} = fs.existsSync(source) ? local(source) : await github(source,fetcher);
    if (files.length>512) throw Error('Too many files');
    let total=0;
    const seen=new Set();
    for (const f of files) {
      const key=check(f.name).toLowerCase();
      if (seen.has(key)) throw Error('Duplicate plugin path');
      seen.add(key);
      if (!Number.isSafeInteger(f.size)||f.size<0||f.size>8000000||(total+=f.size)>24000000) throw Error('Plugin size limit exceeded');
    }
    if (!files.some(f=>f.name==='plugin.json')) throw Error('Missing plugin.json');
    const parent=path.dirname(target);
    fs.mkdirSync(parent,{recursive:true});
    stage=fs.mkdtempSync(path.join(path.dirname(parent),'.purp-install-'));
    for (let i=0;i<files.length;i+=4) {
      const batch=files.slice(i,i+4);
      const data=await Promise.all(batch.map(f=>f.load()));
      for (const [j,f] of batch.entries()) {
        if (data[j].length!==f.size) throw Error('Plugin file changed');
        const dest=path.join(stage,f.name);
        fs.mkdirSync(path.dirname(dest),{recursive:true});
        fs.writeFileSync(dest,data[j],{flag:'wx'});
      }
    }
    const manifest=JSON.parse(fs.readFileSync(path.join(stage,'plugin.json'),'utf8'));
    const valid=require('./plugin-manager').validateManifest(manifest,name);
    if (!valid.ok || valid.id!==name || Array.isArray(manifest)) throw Error('Invalid plugin manifest or id: '+valid.errors.join(', '));
    const main=check((manifest.main||'index.js').replace(/^\.\//,''));
    if (!files.some(f=>f.name===main)) throw Error('Missing entry file');
    const manager=require('./plugin-manager');
    const config=manager.config();
    if (config.enabled.some(id=>id===name || id===manifest.name) || config.grants[name]?.length)
      throw Error('Existing enablement or grants require review before install');
    const dependencies=prepare(stage);
    const digests=files.map(f=>[f.name,crypto.createHash('sha256').update(fs.readFileSync(path.join(stage,f.name))).digest('hex')])
      .sort(([a],[b])=>a<b?-1:a>b?1:0);
    const treeSha256=crypto.createHash('sha256').update(JSON.stringify(digests)).digest('hex');
    const receipt={ok:true,name,enabled:false,files:files.length,dependencies,origin,treeSha256};
    fs.writeFileSync(path.join(stage,'.purp-source.json'),JSON.stringify(receipt,null,2),{flag:'wx'});
    if (fs.existsSync(target)) throw Error('Plugin already installed');
    fs.renameSync(stage,target);
    stage=null;
    return receipt;
  } catch (e) { return {ok:false,name,error:e.message}; }
  finally { if (stage) fs.rmSync(stage,{recursive:true,force:true}); }
}
module.exports={installPluginFromSource,validName};
