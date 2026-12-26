'use strict';
// Canonical Skills surface for the CLI — reads /api/skills/registry (executable
// vs knowledge skills, what is callable). Same source as the cockpit Skills page.
const { canon, isDown } = require('../cli/canon');

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const kind = args.includes('--executable') ? 'executable' : args.includes('--knowledge') ? 'knowledge' : null;
  const r = await canon(ctx, '/api/skills/registry');
  if (isDown(ctx, r)) { process.exitCode = 1; return; }
  if (json) { console.log(JSON.stringify(r, null, 2)); return r; }
  const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
  const s = r.summary || {};
  console.log('');
  console.log(c(C.bold + C.cyan, 'SKILLS — registry'));
  console.log(c(C.gray, `${s.onDisk || 0} on disk · ${s.executable || 0} executable · ${s.knowledge || 0} knowledge · ${s.callable || 0} callable as tools`));
  console.log('');
  let list = (r.skills || []);
  if (kind) list = list.filter(x => x.kind === kind);
  for (const x of list.slice(0, 60)) {
    console.log(`${c(x.kind === 'executable' ? C.green : C.gray, x.name.padEnd(28))} ${c(C.gray, x.kind.padEnd(11))} ${c(C.gray, String(x.description || '').slice(0, 50))}`);
  }
  console.log(c(C.gray, `\n  showing ${Math.min(list.length, 60)} of ${list.length}`));
  console.log('');
  return r;
}
module.exports = { run };
