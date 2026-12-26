'use strict';

const path = require('path');

function printText(report, ctx) {
  const { C, col } = ctx;
  const c = (color, value) => col ? col(color, value) : value;
  console.log('');
  console.log(c(C.bold + C.cyan, 'PURPCLAW SURFACE CAPABILITIES'));
  console.log(c(C.gray, 'One shared job catalog for CLI, TUI, and web UI.'));
  console.log('');
  for (const item of report.capabilities) {
    console.log(`${c(C.green, item.id.padEnd(16))} ${c(C.bold, item.label)}`);
    console.log(`  ${c(C.gray, item.reason)}`);
    console.log(`  CLI: ${item.cli.join('  |  ')}`);
    console.log(`  TUI: ${item.tui.join('  |  ')}`);
    console.log(`  Web: ${item.web.route} (${item.web.mode}) -> ${item.web.api}`);
    console.log(`  Setup: ${item.setup.join(', ')}`);
    console.log('');
  }
}

// ── health: live liveness snapshot (lib/capability-health.js) ───────────────
// Podcast-roast repair: "available has never meant tested." This prints what
// the dispatcher actually consults — REGISTERED/CONFIGURED/COLD/WARM/DEGRADED/
// DEAD per capability, with last-verified + failure streaks. Read-only.
async function runHealth(ctx = {}) {
  const PURP_DIR = ctx.PURP_DIR || path.resolve(__dirname, '..', '..');
  const HEALTH = require(path.join(PURP_DIR, 'lib', 'capability-health.js'));
  const rows = HEALTH.snapshot(PURP_DIR);

  console.log('');
  console.log('CAPABILITY HEALTH (live — what the dispatcher consults)');
  console.log('');
  if (!rows.length) {
    console.log('No health records yet. Records are minted when module-routed commands');
    console.log('execute (dispatcher outcome feedback) or via: purp capabilities verify <id> --exec');
  } else {
    for (const r of rows) {
      const mark = r.dispatchEligible ? 'ok ' : '!! ';
      console.log(`${mark}${r.id.padEnd(20)} ${String(r.health).padEnd(11)} fails=${r.consecutiveFailures || 0}  lastVerified=${r.lastVerifiedAt || 'never'}`);
      if (r.lastError) console.log(`    last error: ${String(r.lastError).slice(0, 100)}`);
      if (!r.dispatchEligible && r.reason) console.log(`    ${r.reason}`);
    }
  }
  console.log('');
  return { schema: 'purpclaw.capability-health.snapshot/1', capabilities: rows };
}

// ── verify <id>: bounded live probe ──────────────────────────────────────────
// Tier 1 (default): LOAD probe — require() the module. Real (catches broken
//   modules), safe for everything, but proves loadability, NOT execution.
//   Reported as configured:true; no WARM fabrication.
// Tier 2 (--exec): EXECUTION probe — actually calls mod.run([], ctx) under an
//   8s timeout and records the outcome into capability-health (the liveness
//   feedback loop). Explicit opt-in because no-arg execution of an arbitrary
//   module is operator intent, same as typing the command itself.
// Non-cli.* ids (surface-catalog capabilities): existence check only, with an
// honest note that no live probe path exists for them yet.
async function runVerify(id, execFlag, ctx = {}) {
  const PURP_DIR = ctx.PURP_DIR || path.resolve(__dirname, '..', '..');

  if (!id) {
    console.log('Usage: purp capabilities verify <id> [--exec]');
    console.log('  id  — capability id (cli.<module> for dispatcher-minted ones)');
    console.log('  --exec — run the module\'s no-arg path (bounded 8s) and record liveness');
    process.exitCode = 1;
    return null;
  }

  if (!id.startsWith('cli.')) {
    const catalog = require(path.join(PURP_DIR, 'lib', 'surface-capabilities.js'));
    const cap = catalog.findCapability(id);
    const result = {
      id, registered: !!cap, probe: 'catalog-existence',
      note: cap ? 'registered in surface catalog — no live probe path for surface-catalog capabilities yet (honest gap)'
                : 'not found in surface catalog',
    };
    console.log(JSON.stringify(result, null, 2));
    if (!cap) process.exitCode = 1;
    return result;
  }

  const modName = id.slice(4);
  const modPath = path.join(PURP_DIR, 'lib', 'commands', modName + '.js');
  const t0 = Date.now();
  let loaded = false, loadError = null;
  try { loaded = !!require(modPath); } catch (e) { loadError = e.message; }
  const loadMs = Date.now() - t0;

  const result = {
    id, probe: execFlag ? 'load+execution' : 'load',
    registered: true,
    configured: loaded,
    loadMs,
    loadError,
  };

  if (!loaded) {
    result.health = 'UNAVAILABLE (module failed to load)';
    const HEALTH = require(path.join(PURP_DIR, 'lib', 'capability-health.js'));
    HEALTH.recordOutcome(id, { ok: false, latencyMs: loadMs, error: loadError, purpDir: PURP_DIR });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = 1;
    return result;
  }

  if (!execFlag) {
    result.health = 'CONFIGURED (load proven; execution NOT probed — rerun with --exec for liveness)';
    console.log(JSON.stringify(result, null, 2));
    return result;
  }

  // Tier 2 — bounded execution probe.
  // The parent already `require()`d the module above for the load probe.
  // Re-executing it in-process from inside `runVerify` is fine: `runVerify`
  // is one frame below `run()`, so there is no recursive `require()` of
  // THIS module (capabilities.js). What blew up before was the probe
  // running with no ctx at all (parent `node -e` had no C/col/PORTS/httpGet).
  // We synthesize a minimal ctx here that mirrors bin/purpclaw.js' sharedCtx
  // shape so command files don't blow up on their first line. Live network
  // calls are bounded; an api-service outage produces __down, not a crash.
  const http = require('http');
  function probeHttpGet(port, pathname, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method: 'GET', timeout: timeoutMs }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => resolve({ statusCode: res.statusCode, body }));
      });
      req.on('timeout', () => { req.destroy(); reject(new Error(`timeout ${timeoutMs}ms on ${port}${pathname}`)); });
      req.on('error', e => reject(e));
      req.end();
    });
  }
  const COL = {
    cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m',
    red: '\x1b[31m', gray: '\x1b[90m', white: '\x1b[97m',
    bold: '\x1b[1m', magenta: '\x1b[35m', reset: '\x1b[0m',
  };
  const probeCtx = {
    ...ctx,
    PURP_DIR,
    PORTS: { api: 7780, orchestrator: 7784, tower: 7790, memory: 7880, pool: 7885 },
    httpGet: probeHttpGet,
    httpPost: async () => ({ ok: false, error: 'exec-probe does not POST' }),
    ping: async () => false,
    C: COL,
    col: (c, s) => (typeof c === 'string' && c.includes('\x1b[') && process.stdout.isTTY ? c + s + COL.reset : s),
    spinner: null,
    sectionHead: () => {},
    banner: () => {},
    isTTY: !!process.stdout.isTTY,
  };
  const mod = require(modPath);
  if (typeof mod.run !== 'function') {
    result.health = 'CONFIGURED (module has no run() — nothing to execute)';
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  const e0 = Date.now();
  let ok = true, error = null;
  try {
    await Promise.race([
      Promise.resolve(mod.run([], probeCtx)),
      new Promise((_r, rej) => setTimeout(() => rej(new Error('probe timeout after 8s')), 8000)),
    ]);
  } catch (e) { ok = false; error = e.message || String(e); }
  const execMs = Date.now() - e0;

  const HEALTH = require(path.join(PURP_DIR, 'lib', 'capability-health.js'));
  HEALTH.recordOutcome(id, { ok, latencyMs: execMs, error, purpDir: PURP_DIR });
  const after = HEALTH.healthFor(id, PURP_DIR);
  result.execution = { ok, ms: execMs, error };
  result.health = after.health;
  result.dispatchEligible = after.dispatchEligible;
  result.probeMode = 'in-process-with-built-ctx';
  console.log(JSON.stringify(result, null, 2));
  if (!ok) process.exitCode = 1;
  return result;
}

async function run(args = [], ctx = {}) {
  const PURP_DIR = ctx.PURP_DIR || path.resolve(__dirname, '..', '..');
  const catalog = require(path.join(PURP_DIR, 'lib', 'surface-capabilities.js'));
  const sub = args.find(arg => !arg.startsWith('--'));

  // Subcommands first (before the legacy id-filter interprets them as ids).
  if (sub === 'health') return runHealth(ctx);
  if (sub === 'verify') return runVerify(args.find((a, i) => i > 0 && !a.startsWith('--')), args.includes('--exec'), ctx);

  const json = args.includes('--json');
  const verify = args.includes('--verify') || args.includes('--check');
  const id = sub;
  const report = id
    ? { ...catalog.paritySummary(), capabilities: [catalog.findCapability(id)].filter(Boolean) }
    : catalog.paritySummary();

  if (verify) {
    const validation = catalog.validateCapabilityCatalog(report.capabilities);
    const verification = { ok: validation.ok, schema: 'purpclaw.surface-capabilities.verify.v1', validation };
    if (json) {
      console.log(JSON.stringify(verification, null, 2));
    } else if (validation.ok) {
      console.log(`Surface capability catalog verified: ${validation.checked} capabilities cover CLI, TUI, web, setup, and API metadata.`);
    } else {
      console.log('Surface capability catalog verification failed:');
      for (const failure of validation.failures) console.log(`- ${failure}`);
    }
    if (!validation.ok) process.exitCode = 1;
    return verification;
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }
  printText(report, ctx);
  return report;
}

module.exports = { run };
