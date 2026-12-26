'use strict';
/**
 * lib/commands/agent.js — `purp agent` verb (singular form of agents).
 *
 * Mobile CLI parity adapter (Eddie 2026-08-28). Aliases the canonical
 * agents.js surface (which reads /api/agents/registry + /api/pipeline the
 * same way the web cockpit does).
 *
 *   purp agent list               — full agent roster
 *   purp agent show <name>        — one agent's record from the same registry
 *
 * The existing `purp agents` (plural) remains authoritative; this file
 * exists so the user-facing `agent` (singular) works on CLI + Mobile.
 */

const AGENTS = require('./agents');
const { canon, isDown } = require('../cli/canon');

function fail(msg, code = 1) {
  console.error('purp agent: ' + msg);
  process.exitCode = code;
  return { ok: false, error: msg };
}

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const sub = (args.find(a => !a.startsWith('--')) || 'list').toLowerCase();
  const rest = args.filter(a => !a.startsWith('--'));

  if (sub === 'help' || sub === '--help') {
    console.log('');
    console.log('  purp agent — singular surface (aliases canonical agents.js)');
    console.log('');
    console.log('  USAGE');
    console.log('    purp agent list             full roster');
    console.log('    purp agent show <name>      one agent');
    console.log('');
    return;
  }

  if (sub === 'list') {
    return AGENTS.run(args, ctx);
  }

  if (sub === 'show') {
    const name = rest[1];
    if (!name) return fail('usage: purp agent show <name>');
    const reg = await canon(ctx, '/api/agents/registry');
    if (isDown(ctx, reg)) { process.exitCode = 1; return; }
    const roster = (reg && (reg.agents || (reg.registry && reg.registry.agents))) || [];
    const match = roster.find(a => String(a.name || '').toLowerCase() === String(name).toLowerCase());
    if (!match) {
      console.log('  (no agent named "' + name + '" in canonical registry)');
      return null;
    }
    if (json) { console.log(JSON.stringify(match, null, 2)); return match; }
    const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
    console.log('');
    console.log(c(C.cyan, match.emoji || '·') + ' ' + c(C.bold, match.name));
    console.log('  role     : ' + (match.role || '—'));
    console.log('  division : ' + (match.division || '—'));
    console.log('  tier     : ' + (match.tier ?? '—'));
    if (match.skills && match.skills.length) console.log('  skills   : ' + match.skills.join(', '));
    console.log('');
    return match;
  }

  return fail('unknown subcommand: ' + sub + ' (try `purp agent help`)');
}

module.exports = { run };