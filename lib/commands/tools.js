'use strict';
// Canonical Tools surface for the CLI — reads /api/tools (the truth surface:
// every registered tool + what each access rung does with it). Same evaluator
// the dispatcher and cockpit use.
const { canon, isDown } = require('../cli/canon');

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const filter = args.find(a => !a.startsWith('--'));
  const r = await canon(ctx, '/api/tools');
  if (isDown(ctx, r)) { process.exitCode = 1; return; }
  if (json) { console.log(JSON.stringify(r, null, 2)); return r; }
  const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
  const s = r.summary || {};
  console.log('');
  console.log(c(C.bold + C.cyan, 'TOOLS — canonical registry'));
  console.log(c(C.gray, `${s.registered || 0} registered · ${s.missingSchema || 0} without schema`));
  console.log('');
  let list = (r.tools || []);
  if (filter) list = list.filter(t => t.name.includes(filter) || (t.category || '').includes(filter));
  for (const t of list.slice(0, 60)) {
    console.log(`${c(C.green, t.name.padEnd(24))} ${c(C.gray, (t.category || '').padEnd(16))} ${c(C.gray, 'RO:' + (t.access ? t.access['read-only'] : '?'))}`);
  }
  console.log(c(C.gray, `\n  showing ${Math.min(list.length, 60)} of ${list.length}${filter ? ` matching "${filter}"` : ''}`));
  console.log('');
  return r;
}
module.exports = { run };
