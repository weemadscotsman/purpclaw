'use strict';
/**
 * lib/commands/memory.js — `purp memory` verb.
 *
 * Mobile CLI parity adapter. Default mode preserves the canonical read
 * surface (vault + dejavu via /api/memory/* on Core). Sub-verbs extend it
 * with the canonical memory-gateway surface (recall/record/forget/...).
 *
 *   purp memory                        — canonical vault + dejavu snapshot
 *   purp memory status                 — health + layer counts (gateway)
 *   purp memory recall <key>           — one record by key
 *   purp memory search <query>         — search across layers
 *   purp memory inspect <id>           — full atom body
 *   purp memory recent [N]             — newest N atoms
 *   purp memory write --key <k> --text <t> [--layer L]
 *   purp memory forget <id> [--reason r]
 *
 * Canonical sources:
 *   - /api/memory/vault + /api/memory/dejavu (default read; Core HTTP)
 *   - lib/memory-gateway.js (write/read sub-verbs)
 *   - lib/trace-manager.js (trace/span lineage survives every mutation)
 */

const { canon, isDown } = require('../cli/canon');

function safeRequire(modPath) {
  try { return { mod: require(modPath) }; }
  catch (e) { return { error: e && e.message ? e.message : String(e) }; }
}

const GW = safeRequire('../memory-gateway');

function fail(msg, code = 1) {
  console.error('purp memory: ' + msg);
  process.exitCode = code;
  return { ok: false, error: msg };
}

function help() {
  console.log('');
  console.log('  purp memory — canonical memory spine surface');
  console.log('');
  console.log('  USAGE');
  console.log('    purp memory                      canonical vault + dejavu snapshot');
  console.log('    purp memory status               health + layer counts');
  console.log('    purp memory recall <key>         one record by key');
  console.log('    purp memory search <query>       search across layers');
  console.log('    purp memory inspect <id>         full atom body');
  console.log('    purp memory recent [N]           newest N atoms');
  console.log('    purp memory write --key <k> --text <t> [--layer L]');
  console.log('    purp memory forget <id>          supersede/remove [--reason r]');
  console.log('');
}

function parseFlags(rest) {
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--key')    out.key = rest[++i];
    else if (a === '--text')   out.text = rest[++i];
    else if (a === '--layer')  out.layer = rest[++i];
    else if (a === '--reason') out.reason = rest[++i];
    else if (a === '--limit')  out.limit = parseInt(rest[++i], 10) || 20;
  }
  return out;
}

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const sub = (args.find(a => !a.startsWith('--')) || '').toLowerCase();

  if (sub === 'help' || sub === '--help') { help(); return; }

  // Sub-verb path: gateway-backed read/write/recall/forget.
  // Default (no sub): preserve canonical vault + dejavu snapshot.
  if (sub === 'status' || sub === 'recall' || sub === 'search' ||
      sub === 'inspect' || sub === 'recent' || sub === 'write' || sub === 'forget') {
    if (GW.error) return fail('memory-gateway unavailable: ' + GW.error);
    const gw = GW.mod.getGateway ? GW.mod.getGateway() : GW.mod;
    const rest = args.filter(a => !a.startsWith('--'));

    const emit = (payload) => {
      if (json) { console.log(JSON.stringify(payload, null, 2)); return payload; }
      return payload;
    };

    if (sub === 'status') return emit(await gw.health());

    if (sub === 'recall') {
      const key = rest[1];
      if (!key) return fail('usage: purp memory recall <key>');
      return emit(await gw.recall({ key }));
    }

    if (sub === 'search') {
      const q = rest.slice(1).join(' ');
      if (!q) return fail('usage: purp memory search <query>');
      return emit(await gw.recall({ query: q, limit: 20 }));
    }

    if (sub === 'inspect') {
      const id = rest[1];
      if (!id) return fail('usage: purp memory inspect <id>');
      return emit(await gw.recall({ id }));
    }

    if (sub === 'recent') {
      const n = parseInt(rest[1], 10) || 10;
      return emit(await gw.recall({ recent: true, limit: n }));
    }

    if (sub === 'write') {
      const f = parseFlags(args);
      if (!f.key || !f.text) return fail('usage: purp memory write --key <k> --text <t> [--layer L]');
      return emit(await gw.record({
        key: f.key,
        content: f.text,
        layer: f.layer || 'episodic',
        source: 'cli.memory',
        session: ctx.session
      }));
    }

    if (sub === 'forget') {
      const id = rest[1];
      if (!id) return fail('usage: purp memory forget <id> [--reason r]');
      const f = parseFlags(rest);
      return emit(await gw.forget({ id, reason: f.reason || 'cli-request', source: 'cli.memory' }));
    }
  }

  // Default path: canonical vault + dejavu snapshot (preserves existing CLI behaviour).
  const query = args.filter(a => !a.startsWith('--')).join(' ');
  const [v, dv] = await Promise.all([
    canon(ctx, '/api/memory/vault?limit=40&q=' + encodeURIComponent(query || '')),
    canon(ctx, '/api/memory/dejavu'),
  ]);
  if (isDown(ctx, v)) { process.exitCode = 1; return; }
  if (json) { console.log(JSON.stringify({ vault: v, dejavu: dv }, null, 2)); return v; }
  const { C, col } = ctx; const c = (x, val) => (col ? col(x, val) : val);
  const t = v.totals || {};
  console.log('');
  console.log(c(C.bold + C.cyan, 'MEMORY VAULT'));
  console.log(c(C.gray, `${t.atoms || 0} atoms · ${t.layers || 0} layers · ${t.traces || 0} déjà vu traces (${t.verifiedTraces || 0} verified)`));
  const CANON = ['episodic','semantic','procedural','symbolic','temporal','counterfactual','affective'];
  const onDisk = Object.fromEntries((v.layers || []).map(l => [l.layer, l.atoms]));
  console.log('');
  console.log(c(C.bold, 'Seven-layer spine:'));
  for (const n of CANON) console.log(`  ${c(onDisk[n] ? C.green : C.gray, String(onDisk[n] || 0).padStart(5))}  ${c(onDisk[n] ? C.bold : C.gray, n)}`);
  if (query) {
    console.log('');
    console.log(c(C.bold, `Matches for "${query}" (${v.matched || 0}):`));
    for (const r of (v.results || []).slice(0, 12)) {
      console.log(`  ${c(C.gray, (r.at ? new Date(r.at).toLocaleString() : '').padEnd(22))} ${c(C.cyan, (r.layer || '').padEnd(12))} ${String(r.text || '').replace(/\s+/g, ' ').slice(0, 56)}`);
    }
  }
  console.log('');
  return v;
}

module.exports = { run };
