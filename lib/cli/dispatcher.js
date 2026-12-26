'use strict';
/**
 * lib/cli/dispatcher.js — the ONE canonical CLI dispatcher (spec §48, §50, §55).
 *
 * §50 security-boundary pipeline, as a real envelope around every
 * module-routed command:
 *
 *   parse → session → identity → authority → capability → execution → verification → receipt
 *
 * Laws honored here:
 * - §55.5: Desktop (bin/purpclaw.js) and Mobile (MobileCommandService, §55.4
 *   transport facade) both call THIS entry. One dispatcher, one runtime,
 *   multiple platform adapters.
 * - §55.3: no business logic in this file. Command logic stays in
 *   lib/commands/<module>.run(). This is the envelope only.
 * - §46 fail-honest: stages whose backing module does not exist yet record
 *   their absence; nothing is fabricated.
 * - Zero over-gating: WORK/capability gates live in the runtime
 *   (capability-state.js, execution-lease.js). Phase 0 authority stage
 *   OBSERVES and records; it does not add a new gate.
 *
 * Contract:
 *   const DISPATCHER = require('lib/cli/dispatcher');
 *   const result = await DISPATCHER.run({ entry, command, args, ctx });
 *   // ctx gains: executionNode, outputMode, quiet, receiptWanted,
 *   //            session, identity, lastReceipt
 *   // DISPATCHER.lastReceipt holds the latest receipt (programmatic Mobile use).
 *   // `--receipt` prints the receipt to stderr (stdout stays pipe-clean).
 *   // `--node <x>` is dispatcher-owned and stripped; --json/--jsonl/--quiet
 *   //            are OBSERVED ONLY and left in args (modules already own them).
 */

const path = require('path');
const crypto = require('crypto');

// ── fail-honest optional deps ────────────────────────────────────────────────
function tryRequire(modPath) {
  try { return { mod: require(modPath) }; }
  catch (e) { return { error: e && e.message ? e.message : String(e) }; }
}

const IDENTITY = tryRequire('../runtime/identity');
const TRACES = tryRequire('../trace-manager');
const HEALTH = tryRequire('../capability-health');

let lastReceipt = null;

function randomId() {
  try { return crypto.randomUUID().split('-')[0]; }
  catch (_) { return Math.random().toString(36).slice(2, 10); }
}

/**
 * Split argv into dispatcher-owned flags (removed) and observed flags (kept).
 * Owned:   --node <v> / --node=<v> / --receipt
 * Observed (stay in args — command modules already parse these themselves):
 *          --json / --jsonl / --quiet / -q
 */
function extractFlags(argv) {
  const args = [];
  const flags = { node: null, receipt: false, force: false, observed: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--node') {
      const v = argv[i + 1];
      if (v !== undefined && !String(v).startsWith('-')) { flags.node = v; i++; }
      else flags.node = ''; // bare --node → resolver fails honestly
      continue;
    }
    if (a.startsWith('--node=')) { flags.node = a.slice('--node='.length); continue; }
    if (a === '--receipt') { flags.receipt = true; continue; }
    if (a === '--force') { flags.force = true; continue; }
    if (a === '--json' || a === '--jsonl' || a === '--quiet' || a === '-q') flags.observed[a] = true;
    args.push(a);
  }
  return { args, flags };
}

function printReceipt(receipt, ctx) {
  const RENDERER = tryRequire('./renderer');
  if (ctx && ctx.outputMode === 'json' || ctx && ctx.outputMode === 'jsonl') {
    console.error(JSON.stringify(receipt));
    return;
  }
  if (!RENDERER.error && typeof RENDERER.mod.renderReceipt === 'function') {
    console.error(RENDERER.mod.renderReceipt(receipt));
  } else {
    console.error(JSON.stringify(receipt, null, 2));
  }
}

/** Build the §36-shaped receipt object (presentation-free). */
function buildReceipt({ ctx, entry, command, cmdArgs, stages, resolved, startedAt, t0, traceId, failed }) {
  return {
    schema: 'purpclaw.cli-receipt/1',
    who: ctx.identity ? ctx.identity.runtimeId : 'unknown:identity-unavailable',
    what: { command, module: entry.module, args: cmdArgs },
    authority: stages.authority,
    capability: stages.capability,
    executor: { module: entry.module, node: ctx.executionNode, transport: resolved.transport || 'http' },
    result: failed ? { ok: false, error: String(failed).split('\n')[0] } : { ok: true },
    verification: stages.verification,
    session: ctx.session,
    timestamp: startedAt,
    durationMs: Date.now() - t0,
    trace: traceId
      ? { traceId }
      : { unavailable: TRACES.error ? 'trace-manager load failed' : 'trace write failed (SQLite lock debt)' },
  };
}

/**
 * Run one module-routed command through the §50 envelope.
 * @param {{entry: object, command: string, args: string[], ctx: object}} input
 * @returns {*} whatever the command module's run() returns (preserved verbatim)
 */
async function run({ entry, command, args = [], ctx }) {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  const stages = {};

  // ── 1. parse ─────────────────────────────────────────────────────────────
  const { args: cmdArgs, flags } = extractFlags(args);
  stages.parse = { ok: true, node: flags.node || 'desktop', receipt: flags.receipt };

  // Node resolution — fail-closed when explicitly requested and unresolvable.
  const RESOLVER = tryRequire('./node-resolver');
  let resolved = { resolved: true, node: 'desktop' };
  if (!RESOLVER.error) resolved = RESOLVER.mod.resolve(flags.node, ctx.PORTS && ctx.PORTS.api);
  if (flags.node && !resolved.resolved) {
    console.error('purpclaw: ' + (resolved.reason || 'node resolution failed'));
    process.exitCode = 2;
    return;
  }
  if (resolved.resolved && resolved.api && resolved.api !== (ctx.PORTS && ctx.PORTS.api)) {
    ctx.PORTS = Object.assign({}, ctx.PORTS, { api: resolved.api });
  }
  ctx.executionNode = resolved.node || 'desktop';
  ctx.outputMode = flags.observed['--json'] ? 'json'
    : flags.observed['--jsonl'] ? 'jsonl' : 'text';
  ctx.quiet = !!(flags.observed['--quiet'] || flags.observed['-q']);
  ctx.receiptWanted = flags.receipt;

  // ── 2. session ───────────────────────────────────────────────────────────
  // §20 full session records are Lane D scope. Phase 0 attaches an honest
  // invocation-scoped session: env-provided if a parent surface set it,
  // explicitly-ephemeral otherwise. Never fabricated as persistent.
  const envSession = process.env.PURPCLAW_SESSION_ID;
  ctx.session = envSession
    ? { id: envSession, kind: 'env' }
    : { id: 'eph-' + randomId(), kind: 'ephemeral-invocation' };
  stages.session = { ok: true, sessionId: ctx.session.id, kind: ctx.session.kind };

  // ── 3. identity ──────────────────────────────────────────────────────────
  if (IDENTITY.error) {
    ctx.identity = null;
    stages.identity = { ok: false, error: IDENTITY.error };
  } else {
    try {
      ctx.identity = IDENTITY.mod.identity();
      stages.identity = { ok: true, runtimeId: ctx.identity.runtimeId, profile: ctx.identity.profile };
    } catch (e) {
      ctx.identity = null;
      stages.identity = { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  // ── 4. authority ─────────────────────────────────────────────────────────
  // AuthorityResolver (§47) is a Lane B GAP. Record honestly; gate nothing
  // new here. Real authority lives in capability-state.js / execution-lease.js.
  stages.authority = {
    ok: true,
    gate: 'none-engaged',
    note: 'AuthorityResolver pending (Lane B §47 GAP); runtime gates unaffected',
  };

  // ── 5. capability (live truth, not registry fiction) ────────────────────
  // Podcast-amended Phase 0 (Eddie, 2026-08-28): registration ≠ liveness.
  // registered  — CLI registry maps this command (given: we arrived via entry)
  // configured  — the command module actually loads
  // health      — persisted liveness (capability-health.js): REGISTERED /
  //               CONFIGURED / COLD / WARM / DEGRADED / DEAD. Execution
  //               outcomes feed back into it after stage 6.
  // DEAD fail-closes unless the operator forces with --force (recorded).
  let mod = null;
  const capId = 'cli.' + entry.module;
  const modPath = path.join(ctx.PURP_DIR, 'lib', 'commands', entry.module + '.js');
  let capHealth = null;
  if (!HEALTH.error) capHealth = HEALTH.mod.healthFor(capId, ctx.PURP_DIR);
  else capHealth = { id: capId, health: 'UNKNOWN', dispatchEligible: true, reason: 'capability-health unavailable: ' + HEALTH.error };

  try {
    mod = require(modPath);
    if (capHealth.health === 'REGISTERED') capHealth.health = 'CONFIGURED';
  } catch (e) {
    mod = null;
    capHealth.health = 'UNAVAILABLE';
    capHealth.dispatchEligible = false;
    capHealth.reason = 'module failed to load: ' + (e && e.message ? e.message : String(e));
  }

  if (mod && capHealth.health === 'DEAD' && !flags.force) {
    stages.capability = {
      ok: false,
      id: capId,
      registered: true,
      configured: true,
      health: capHealth,
      blocked: 'DEAD — fail closed (operator force: --force)',
    };
    stages.execution = { ok: false, module: entry.module, skipped: 'capability DEAD' };
    stages.verification = { status: 'failed', basis: 'capability-health DEAD fail-close' };
    process.exitCode = 1;
    console.error('purpclaw: capability ' + capId + ' is DEAD — refusing to dispatch.');
    console.error('  ' + (capHealth.lastError ? 'last error: ' + capHealth.lastError : '') +
      ' (consecutive failures: ' + capHealth.consecutiveFailures + ')');
    console.error('  Force dispatch explicitly: re-run with --force');
    const deadReceipt = buildReceipt({ ctx, entry, command, cmdArgs, stages, resolved, startedAt, t0, traceId: null, failed: 'capability ' + capId + ' DEAD' });
    lastReceipt = deadReceipt;
    ctx.lastReceipt = deadReceipt;
    if (flags.receipt) printReceipt(deadReceipt, ctx);
    try { if (traceId) TRACES.mod.endTrace(traceId, 'error', { stages, blockedAt: 'capability' }); } catch (_) {}
    return;
  }

  stages.capability = {
    ok: !!mod,
    id: capId,
    registered: true,
    configured: !!mod,
    health: capHealth,
    forced: !!(mod && capHealth.health === 'DEAD' && flags.force),
  };

  // Trace scaffolding — fail-open (SQLite lock debt must not break commands).
  let traceId = null;
  try {
    if (!TRACES.error && TRACES.mod && typeof TRACES.mod.startTrace === 'function') {
      traceId = TRACES.mod.startTrace('cli.dispatch', {
        command,
        module: entry.module,
        node: ctx.executionNode,
        pipeline: 'parse>session>identity>authority>capability>execution>verification>receipt',
      });
    }
  } catch (_) { traceId = null; }
  if (TRACES.error) stages.trace = { note: 'trace-manager unavailable: ' + TRACES.error };

  // ── 6. execution ─────────────────────────────────────────────────────────
  let result;
  let failed = null;
  if (!mod) {
    failed = 'cannot load module ' + entry.module + ': ' + stages.capability.error;
    console.error('purpclaw: ' + failed);
    process.exitCode = 1;
    stages.execution = { ok: false, module: entry.module, error: failed };
  } else {
    let execSpan = null;
    const tExec = Date.now();
    try {
      if (traceId) execSpan = TRACES.mod.startSpan(traceId, 'EXECUTION', { input: { command, args: cmdArgs } });
    } catch (_) { execSpan = null; }
    try {
      result = mod.run(cmdArgs, ctx);
      if (result && typeof result.then === 'function') result = await result;
      try { if (execSpan) TRACES.mod.endSpan(execSpan, { status: 'ok' }); } catch (_) {}
      stages.execution = { ok: true, module: entry.module, durationMs: Date.now() - tExec };
    } catch (e) {
      failed = e && e.stack ? e.stack : String(e);
      try { if (execSpan) TRACES.mod.endSpan(execSpan, { status: 'error', error: String(e && e.message || e) }); } catch (_) {}
      stages.execution = { ok: false, module: entry.module, durationMs: Date.now() - tExec, error: String(e && e.message || e) };
    }
  }

  // ── 7. verification ──────────────────────────────────────────────────────
  // Phase 0 honesty: verification = error observation + exit-code contract.
  // Richer verification (§36 verification record) arrives with ReceiptEngine (Lane D).
  if (failed && !process.exitCode) process.exitCode = 1;
  stages.verification = {
    status: failed ? 'failed' : 'passed',
    basis: 'error-observation',
  };

  // ── 8. receipt ───────────────────────────────────────────────────────────
  try {
    if (traceId) TRACES.mod.endTrace(traceId, failed ? 'error' : 'complete', { stages, node: ctx.executionNode });
  } catch (_) {}

  // Execution outcomes feed capability health (podcast feedback loop:
  // success refreshes, failure degrades — "available" must mean "tested").
  if (!HEALTH.error && mod) {
    try {
      HEALTH.mod.recordOutcome(capId, {
        ok: !failed,
        latencyMs: stages.execution && stages.execution.durationMs,
        error: failed,
        traceId,
        purpDir: ctx.PURP_DIR,
      });
    } catch (_) { /* health persistence is fail-open at rest */ }
  }

  const receipt = buildReceipt({ ctx, entry, command, cmdArgs, stages, resolved, startedAt, t0, traceId, failed });
  lastReceipt = receipt;
  ctx.lastReceipt = receipt;
  if (flags.receipt) printReceipt(receipt, ctx);

  return result;
}

module.exports = { run, get lastReceipt() { return lastReceipt; } };
