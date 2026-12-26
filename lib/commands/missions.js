'use strict';
// Canonical Missions surface for the CLI — reads the SAME durable ledger
// (/api/missions) the web cockpit reads. No second store, no drift.
const { canon, isDown } = require('../cli/canon');

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const r = await canon(ctx, '/api/missions');
  if (isDown(ctx, r)) { process.exitCode = 1; return; }
  if (json) { console.log(JSON.stringify(r, null, 2)); return r; }
  const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
  const t = r.totals || {};
  console.log('');
  console.log(c(C.bold + C.cyan, 'MISSIONS — durable operating ledger'));
  console.log(c(C.gray, `${t.all || 0} total · ${t.complete || 0} complete · ${t.partial || 0} partial · ${t.failed || 0} failed · ${t.toolCalls || 0} tool calls · ${t.approvals || 0} approvals`));
  console.log('');
  const tone = { complete: C.green, partial: C.yellow, failed: C.red, unverified: C.yellow };
  for (const m of (r.missions || []).slice(0, 25)) {
    const st = (m.status || '?').toUpperCase().padEnd(10);
    console.log(`${c(tone[m.status] || C.gray, st)} ${c(C.gray, String(m.completedAt || '').slice(0, 19))}  ${String(m.prompt || '').replace(/\s+/g, ' ').slice(0, 58)}`);
    const tools = (m.toolCalls || []).map(x => x.tool).join(' ');
    if (tools) console.log(`  ${c(C.gray, tools.slice(0, 96))}`);
  }
  if (!r.missions || !r.missions.length) console.log(c(C.gray, '  no missions recorded yet'));
  console.log('');
  return r;
}
module.exports = { run };
