'use strict';
// Canonical Projects surface for the CLI — reads /api/projects (registered
// folder roots with derived counts). Same source as the cockpit Projects page.
const { canon, isDown } = require('../cli/canon');

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const r = await canon(ctx, '/api/projects');
  if (isDown(ctx, r)) { process.exitCode = 1; return; }
  if (json) { console.log(JSON.stringify(r, null, 2)); return r; }
  const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
  console.log('');
  console.log(c(C.bold + C.cyan, 'PROJECTS — registered folder roots'));
  console.log(c(C.gray, `${(r.projects || []).length} project(s) · counts derived live from canonical state`));
  console.log('');
  for (const p of (r.projects || [])) {
    console.log(`${c(C.green, (p.name || p.id))}${p.isCwd ? c(C.gray, '  (current)') : ''}`);
    console.log(`  ${c(C.gray, p.root || '')}`);
    console.log(`  ${c(C.gray, `${p.fileCountTruncated ? p.files + '+' : p.files} files · ${p.memoryAtoms || 0} memory atoms · ${p.snapshots || 0} snapshots · ${p.registered ? 'registered' : 'unregistered'}`)}`);
  }
  if (!r.projects || !r.projects.length) console.log(c(C.gray, '  no projects registered'));
  console.log('');
  return r;
}
module.exports = { run };
