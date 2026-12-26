'use strict';
// Canonical Agents surface for the CLI — reads the SAME registry (/api/agents/registry)
// and live swarm (/api/pipeline) the web cockpit reads. No hardcoded counts.
const { canon, isDown } = require('../cli/canon');

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const [reg, pipe] = await Promise.all([canon(ctx, '/api/agents/registry'), canon(ctx, '/api/pipeline')]);
  if (isDown(ctx, reg)) { process.exitCode = 1; return; }
  if (json) { console.log(JSON.stringify(reg, null, 2)); return reg; }
  const roster = (reg && (reg.agents || (reg.registry && reg.registry.agents))) || [];
  const swarm = (pipe && pipe.swarm && pipe.swarm.agents) || [];
  const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
  const divisions = {};
  roster.forEach(a => { (divisions[a.division || 'UNASSIGNED'] = divisions[a.division || 'UNASSIGNED'] || []).push(a); });
  console.log('');
  console.log(c(C.bold + C.cyan, 'AGENTS — canonical registry'));
  console.log(c(C.gray, `${roster.length} agents · ${Object.keys(divisions).length} divisions · ${swarm.length} spawned now`));
  for (const [div, list] of Object.entries(divisions).sort((a, b) => b[1].length - a[1].length)) {
    console.log('');
    console.log(c(C.bold, `${div} · ${list.length}`));
    for (const a of list) {
      const live = swarm.find(s => String(s.name || s.id || '').toLowerCase() === String(a.name).toLowerCase());
      console.log(`  ${c(C.green, (a.emoji || '') + ' ' + (a.name || '').padEnd(12))} ${c(C.gray, (a.role || '').padEnd(22))} ${c(C.gray, 'tier ' + (a.tier ?? '—'))}${live ? c(C.yellow, '  ● ' + (live.status || 'spawned')) : ''}`);
    }
  }
  console.log('');
  return reg;
}
module.exports = { run };
