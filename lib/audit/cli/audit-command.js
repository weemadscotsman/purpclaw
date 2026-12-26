'use strict';
/**
 * lib/audit/cli/audit-command.js — CLI runner for the RUN-ON AUDIT /
 * SELF-REPAIR pipeline.
 *
 * Flags (per ratified spec):
 *   --report-only           audit only; write manifest+report, no repairs
 *   --repair                after audit, run repair-engine on the manifest
 *   --repair --continuous   interval loop (re-entrancy guarded, max-runs cap)
 *   --scope <subsystem>     limit to one collector (phantom-wiring|stub-sse|dead-service|receipt-gap)
 *   --dry-run               (with --repair) plan repairs without mutating
 *   --max-repairs <n>       cap applied repairs (default 10)
 *   --json                  emit manifest JSON to stdout
 *
 * This module is the dispatcher target for registry entry module:
 * "../audit/cli/audit-command" (path-joined from lib/commands/).
 *
 * Council initiation path: a council agent calling the `audit_run` tool
 * (registered in lib/tools/index.js) gets the SAME pipeline — the tool
 * invokes runAudit + applyRepairs just like this CLI. One engine, many
 * surfaces. See docs/parity/AGENT_NOTES_AUDIT_SELFREPAIR.md.
 */

const auditEngine = require('../audit-engine');
const repairEngine = require('../repair-engine');

const CONTINUOUS_DEFAULT_MS  = 5 * 60 * 1000; // 5 min
const CONTINUOUS_MAX_RUNS    = 12;             // hard cap (1h at 5min)

function parseArgs(args = []) {
  const opts = {
    reportOnly: false,
    repair: false,
    continuous: false,
    scope: null,
    dryRun: false,
    maxRepairs: 10,
    json: false,
    intervalMs: CONTINUOUS_DEFAULT_MS,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--report-only') opts.reportOnly = true;
    else if (a === '--repair') opts.repair = true;
    else if (a === '--continuous') opts.continuous = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--scope') opts.scope = args[++i] || null;
    else if (a === '--max-repairs') opts.maxRepairs = parseInt(args[++i], 10) || 10;
    else if (a === '--interval') opts.intervalMs = parseInt(args[++i], 10) || CONTINUOUS_DEFAULT_MS;
  }
  // --repair --continuous ⇒ report-only is false; engine + repair loop.
  if (opts.continuous) opts.repair = true;
  if (!opts.repair) opts.reportOnly = true; // safe default: audit-only
  return opts;
}

async function runOnce(opts) {
  const auditRes = auditEngine.runAudit({
    scope: opts.scope,
    reportOnly: opts.reportOnly,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(auditRes.manifest, null, 2) + '\n');
  } else {
    console.log(`\n  audit complete: ${auditRes.findings.length} finding(s)`);
    console.log(`  manifest:  ${auditRes.manifestPath}`);
    console.log(`  report:    ${auditRes.reportPath}`);
    const ts = auditRes.manifest.tier_summary || {};
    for (const k of Object.keys(ts)) console.log(`    ${k}: ${ts[k]}`);
  }
  if (!opts.repair) return auditRes;

  const repairRes = await repairEngine.applyRepairs(auditRes.manifest, {
    dryRun: opts.dryRun,
    maxRepairs: opts.maxRepairs,
  });
  if (!opts.json) {
    console.log(`\n  repair complete:`);
    console.log(`    applied:            ${repairRes.applied}`);
    console.log(`    skipped:            ${repairRes.skipped}`);
    console.log(`    rolled back:        ${repairRes.rolledBack}`);
    console.log(`    approval requests:  ${repairRes.approvalRequests}`);
    console.log(`    change report:      ${repairRes.changeReportPath}`);
  }
  return { audit: auditRes, repair: repairRes };
}

// Re-entrancy guard for continuous mode. Mirrors the touch/debounce
// pattern from lib/runtime/idle-scheduler.js without editing that file.
let _continuousRunning = false;

async function runContinuous(opts) {
  if (_continuousRunning) {
    console.error('audit: continuous loop already running — refusing to re-enter');
    return;
  }
  _continuousRunning = true;
  let runs = 0;
  const startedAt = Date.now();
  try {
    while (runs < CONTINUOUS_MAX_RUNS) {
      runs += 1;
      const t = new Date().toISOString();
      console.log(`\n  [audit-continuous] run ${runs}/${CONTINUOUS_MAX_RUNS} at ${t}`);
      try { await runOnce(opts); }
      catch (e) { console.error(`  [audit-continuous] run ${runs} failed: ${e && e.message || e}`); }
      if (runs >= CONTINUOUS_MAX_RUNS) break;
      // Sleep intervalMs between runs. Re-entrancy guard holds; we do not
      // use the idle-scheduler's touch() pattern because we own this loop.
      await new Promise(r => setTimeout(r, opts.intervalMs));
    }
    const elapsedMs = Date.now() - startedAt;
    console.log(`\n  [audit-continuous] complete: ${runs} runs in ${Math.round(elapsedMs / 1000)}s`);
  } finally {
    _continuousRunning = false;
  }
}

async function run(args = [], ctx = {}) {
  const opts = parseArgs(args);
  if (opts.continuous) return runContinuous(opts);
  return runOnce(opts);
}

module.exports = { run, parseArgs, runOnce, runContinuous };
