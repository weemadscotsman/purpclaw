'use strict';

/**
 * lib/commands/model.js
 * /model — show, pin (MANUAL override), or clear model routing.
 *
 * MANUAL contract: `/model <name>` persists ~/.purpclaw/model-override.json;
 * streamChatAuto consults it every turn (SMART AUTO 0) until `/model auto`.
 */
const fs = require('fs');
const path = require('path');

function _ovFile() {
  return path.join(process.env.USERPROFILE || process.env.HOME || '.', '.purpclaw', 'model-override.json');
}

function readOverride() {
  try { return JSON.parse(fs.readFileSync(_ovFile(), 'utf8')); } catch { return null; }
}

function currentLine() {
  try {
    const c = require('../runtime/model-catalogue').current();
    return c.ok
      ? `Current:  ${c.provider} · ${c.model} (source: ${c.source})`
      : `Current:  NOT RESOLVABLE — ${c.error}`;
  } catch (e) {
    return `Current:  catalogue unavailable — ${e && e.message ? e.message : e}`;
  }
}

function run(args) {
  const envModel = process.env.LLM_MODEL || 'not set';
  const provider = process.env.LLM_PROVIDER || 'not set';

  if (!args.length || args[0] === 'show') {
    // §47 Models row: catalogue truth (provider-registry resolution) first,
    // env + MANUAL pin alongside. Provenance, not just a bare env echo.
    const ov = readOverride();
    const overrideLine = ov && ov.model
      ? `Override: ${ov.model}${ov.provider ? ' @ ' + ov.provider : ''} (MANUAL — /model auto to clear)`
      : 'Override: none (AUTO)';
    return `${currentLine()}\nProvider: ${provider}\nModel:    ${envModel}\n${overrideLine}`;
  }

  if (args[0] === 'community') {
    const { browse, describe, collections } = require('../runtime/community');
    const [,group='models',...rest]=args;
    if (group==='show') return JSON.stringify(describe(rest.join(' ')) || {error:'Unknown model ID'},null,2);
    if (!collections.includes(group)) return 'Use /model community ' + collections.join(' | ') + ' [search words]';
    const page=browse({collection:group,q:rest.join(' '),limit:30});
    return ['COMMUNITY · '+page.total+' matches · first '+page.rows.length+' · discovery only',
      ...page.rows.map(r=>[r.id||r.name||r.model||r.title,r.tier||r.type||r.provider,r.params_b && r.params_b+'B',
        group==='models' ? (r.contextTokens||'unknown')+' context' : '',r.license].filter(Boolean).join('  ·  ')),
      'Full details: /model community show <model-id>',page.source].join('\n');
  }

  if (args[0] === 'list' || args[0] === 'catalogue') {
    const models = require('../runtime/model-catalogue').listModels();
    if (!models.length) return 'Model catalogue empty — provider registry has no models registered.';
    const byProvider = new Map();
    for (const m of models) {
      if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
      byProvider.get(m.provider).push(m);
    }
    const lines = ['MODEL CATALOGUE — from provider registry (live truth)'];
    for (const [p, ms] of byProvider) {
      const configured = ms[0].configured;
      lines.push(`${p}${configured ? '' : '  (no credentials — unresolvable)'}:`);
      for (const m of ms) lines.push(`  ${m.kind === 'default' ? '*' : ' '} ${m.model}${m.kind === 'default' ? '  (default)' : ''}`);
    }
    lines.push('');
    lines.push(currentLine());
    return lines.join('\n');
  }

  const newModel = args.join(' ').trim();
  if (newModel === 'auto' || newModel === 'off' || newModel === 'none') {
    try { fs.rmSync(_ovFile(), { force: true }); } catch {}
    return 'Manual override cleared. Routing: AUTO.';
  }

  try {
    fs.mkdirSync(path.dirname(_ovFile()), { recursive: true });
    fs.writeFileSync(_ovFile(), JSON.stringify({ model: newModel, setAt: new Date().toISOString() }, null, 2));
    return `Manual override pinned: ${newModel}\nApplies on the next chat turn. /model auto to clear.`;
  } catch (e) {
    return `Failed to persist override: ${e.message}`;
  }
}

// Offline catalogue browser. No provider initialization or route mutation.
function terminal(args, input=process.stdin, output=process.stdout) {
  const { browse, collections } = require('../runtime/community');
  let group='models', query='', offset=0, page;
  const write = value => output.write(String(value).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g,' ')+'\n');
  const rl=require('node:readline').createInterface({input,output,terminal:!!(input.isTTY && output.isTTY)});
  function draw(){
    page=browse({collection:group,q:query,offset,limit:10});
    if(rl.terminal) output.write('\x1b[2J\x1b[H');
    write('PURP  /  '+group+'  ·  '+(page.rows.length ? (offset+1)+'–'+(offset+page.rows.length) : '0')+' of '+page.total+'  ·  discovery only');
    page.rows.forEach((r,i)=>write(String(i+1).padStart(2)+'  '+[r.id||r.name||r.model||r.title,r.tier||r.type||r.provider,
      group==='models' ? (r.contextTokens||'unknown')+' context' : ''].filter(Boolean).join('  ·  ')));
    write('n next   p previous   1–10 details   /search   q quit');
    write('Collections   '+collections.join('   '));
  }
  function search(words){
    if(collections.includes(words[0])) group=words.shift();
    query=words.join(' ').slice(0,160);
    offset=0;
    draw();
  }
  search(args.slice());
  rl.on('line',line=>{
    const s=line.trim();
    if(s==='q') return rl.close();
    if(s==='n') {if(offset+page.rows.length<page.total) offset+=page.rows.length;}
    else if(s==='p') offset=Math.max(0,offset-10);
    else if(/^\d+$/.test(s)){
      const row=page.rows[Number(s)-1];
      write(row ? JSON.stringify(row,null,2) : 'Choose a visible row.');
      return;
    }
    else if(s.startsWith('/')) {query=s.slice(1).trim().slice(0,160);offset=0;}
    else if(s) return search(s.split(/\s+/));
    draw();
  });
}

module.exports = { run, readOverride, terminal };
