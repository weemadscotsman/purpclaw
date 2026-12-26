'use strict';

/**
 * lib/commands/route.js
 * purp route [explain] — route truth: candidates, rejections, overrides.
 *
 * Podcast-roast P0 repair (spec §12 / §47): "Available has never meant
 * tested" — this command surfaces WHY the router can land where it lands:
 *   - every provider candidate with configured/unresolvable + rejection reasons
 *   - the active override (MANUAL pin / pool pin) with provenance + timestamp
 *   - the outcome vocabulary routing receipts classify against
 *   - honest GAPs: what this command does NOT yet see (router-tier attempts,
 *     live reachability) rather than papering over them
 *
 * Backing (no second provider table — §55.3 adapter law):
 *   - lib/runtime/model-catalogue.js  explain()  (registry-derived candidates)
 *   - lib/routing-receipt.js          getRouterState() + OUTCOMES
 *
 * Read-only. Pin mutations stay with their owning commands; route never
 * writes routing-override.json.
 */

const path = require('path');

function buildExplain() {
  const catalogue = require(path.join(__dirname, '..', 'runtime', 'model-catalogue.js'));
  const routing = require(path.join(__dirname, '..', 'routing-receipt.js'));

  const exp = catalogue.explain();
  const state = routing.getRouterState();

  const candidates = exp.candidates.map(p => {
    const rejections = [];
    const warnings = [];
    if (!p.configured) rejections.push('no credentials — UNRESOLVABLE, router cannot dispatch');
    if (p.local) warnings.push('local endpoint — reachability not probed by explain (configured != reachable)');
    if (!p.defaultModel) rejections.push('registry has no defaultModel');
    return {
      provider: p.provider,
      defaultModel: p.defaultModel || null,
      apiMode: p.apiMode,
      local: !!p.local,
      configured: !!p.configured,
      source: p.source,
      eligible: p.configured && !!p.defaultModel,
      rejections,
      warnings,
    };
  });

  let override = null;
  if (state.routing_mode === 'MANUAL' && state.manual_pin) {
    override = {
      kind: 'MANUAL_PIN',
      provider: state.manual_pin.provider || null,
      model: state.manual_pin.model || null,
      provenance: 'routing-override.json (set by pin command)',
      updated_at: state.updated_at || null,
      note: 'MANUAL: fail-closed — no pool fallback under a manual model pin',
    };
  } else if (state.pool_id) {
    override = {
      kind: 'POOL_PIN',
      pool: state.pool_id,
      provenance: 'routing-override.json (explicit AUTO pool selection)',
      updated_at: state.updated_at || null,
      note: 'AUTO scoped to one pool — cross-pool fallback suppressed',
    };
  }

  return {
    schema: 'purpclaw.route.explain/1',
    routing_mode: state.routing_mode || 'AUTO',
    override,
    current: exp.current,
    candidates,
    outcome_vocabulary: Object.values(routing.OUTCOMES || {}),
    gaps: [
      'router-tier fallback attempts (unified_api providerAttempts) not yet projected here — engine lane owns',
      'candidate liveness is NOT probed by explain; run provider test <name> for reachability',
      'NO_ELIGIBLE_ROUTE outcome is now classified when zero candidates attempted — address root cause: no configured providers or all ineligible',
    ],
    note: exp.note,
  };
}

function printText(report, ctx) {
  const C = (ctx && ctx.C) || {};
  const col = (ctx && typeof ctx.col === 'function') ? ctx.col : ((_c, s) => s);
  const c = (color, value) => col(color || '', value);

  console.log('');
  console.log(c(C.bold && C.cyan ? C.bold + C.cyan : '\x1b[1m\x1b[36m', 'ROUTE TRUTH'));
  console.log(c(C.gray || '\x1b[90m', 'Candidates, rejections, and overrides — from the provider registry (live truth).'));
  console.log('');

  console.log(`Routing mode : ${report.routing_mode}`);
  if (report.override) {
    const o = report.override;
    const target = o.kind === 'MANUAL_PIN' ? `${o.provider || '(any)'} / ${o.model}` : `pool ${o.pool}`;
    console.log(`Override     : ${o.kind} -> ${target}`);
    console.log(`               ${o.provenance} (updated ${o.updated_at || 'unknown'})`);
    console.log(c(C.gray || '\x1b[90m', `               ${o.note}`));
  } else {
    console.log('Override     : none (pure AUTO — scored pool routing)');
  }

  if (report.current && report.current.ok) {
    console.log(`Current      : ${report.current.provider} / ${report.current.model} (source: ${report.current.source})`);
  } else if (report.current) {
    console.log(`Current      : NOT RESOLVABLE — ${report.current.error}`);
  }
  console.log('');

  console.log('Candidates:');
  for (const cand of report.candidates) {
    const mark = cand.eligible ? '+' : '-';
    const tag = cand.eligible
      ? c(C.green || '\x1b[32m', 'eligible')
      : c(C.red || '\x1b[31m', 'rejected');
    console.log(`  ${mark} ${cand.provider.padEnd(14)} ${cand.defaultModel || '(no default model)'}  [${tag}]${cand.local ? '  (local)' : ''}`);
    for (const r of cand.rejections) console.log(c(C.gray || '\x1b[90m', `      rejected: ${r}`));
    for (const w of cand.warnings) console.log(c(C.gray || '\x1b[90m', `      note: ${w}`));
  }
  console.log('');

  console.log('Outcome vocabulary (what routing receipts classify):');
  console.log(c(C.gray || '\x1b[90m', `  ${report.outcome_vocabulary.join('  ')}`));
  console.log('');

  console.log('Known gaps (honest — not hidden):');
  for (const g of report.gaps) console.log(c(C.gray || '\x1b[90m', `  - ${g}`));
  if (report.note) console.log(c(C.gray || '\x1b[90m', `  - ${report.note}`));
  console.log('');
}

async function run(args = [], ctx = {}) {
  const sub = (args.find(a => !a.startsWith('--')) || 'explain').toLowerCase();
  const json = args.includes('--json');

  if (sub !== 'explain') {
    console.log('Usage: purp route [explain] [--json]');
    console.log('  explain (default) — candidates, rejections, overrides, outcome vocabulary');
    process.exitCode = 1;
    return null;
  }

  const report = buildExplain();
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printText(report, ctx);
  }
  return report;
}

module.exports = { run, buildExplain };
