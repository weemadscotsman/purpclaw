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

module.exports = { run, readOverride };
