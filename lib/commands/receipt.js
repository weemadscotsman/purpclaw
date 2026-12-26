'use strict';
/**
 * lib/commands/receipt.js — `purp receipt` verb.
 *
 * Mobile CLI parity adapter (Eddie 2026-08-28). Surfaces the most-recent
 * dispatcher receipt (the §36-shaped object the CLI envelope always emits
 * when --receipt is set, plus what we cache in module state).
 *
 * The canonical "ReceiptEngine" mapping is OPEN per Phase 5 of the mobile
 * CLI spec — we therefore do NOT mint new receipts here, only expose
 * what the dispatcher already produced.
 *
 *   purp receipt last       — show the latest receipt from this process
 *   purp receipt last --json — JSON form
 *
 * If you need a persistence-backed receipt store, that is Lane D scope;
 * the routing-receipt.js module is a likely candidate (confirm before use).
 */

function safeRequire(modPath) {
  try { return { mod: require(modPath) }; }
  catch (e) { return { error: e && e.message ? e.message : String(e) }; }
}

const DISPATCHER = safeRequire('../cli/dispatcher');

function fail(msg, code = 1) {
  console.error('purp receipt: ' + msg);
  process.exitCode = code;
  return { ok: false, error: msg };
}

function help() {
  console.log('');
  console.log('  purp receipt — surface the most-recent dispatcher receipt');
  console.log('');
  console.log('  USAGE');
  console.log('    purp receipt last           print last receipt from this CLI run');
  console.log('');
  console.log('  Persistent receipt store arrives with Lane D ReceiptEngine.');
  console.log('');
}

function render(receipt, ctx) {
  const C = (ctx && ctx.C) || {};
  const col = (ctx && ctx.col) || ((c, s) => s);
  const out = [];
  out.push('');
  out.push('  ' + col(C.cyan, 'CLI RECEIPT'));
  out.push('  ' + col(C.gray, '─'.repeat(56)));
  out.push('  schema   : ' + (receipt.schema || '—'));
  out.push('  who      : ' + (receipt.who || '—'));
  if (receipt.what) out.push('  what     : ' + receipt.what.command + '  (' + receipt.what.module + ')');
  if (receipt.result) out.push('  result   : ' + JSON.stringify(receipt.result));
  if (receipt.session) out.push('  session  : ' + (receipt.session.id || '—') + ' (' + (receipt.session.kind || '—') + ')');
  if (receipt.trace) out.push('  trace    : ' + (receipt.trace.traceId || receipt.trace.unavailable || '—'));
  out.push('  duration : ' + (receipt.durationMs != null ? receipt.durationMs + 'ms' : '—'));
  out.push('  at       : ' + (receipt.timestamp || '—'));
  out.push('');
  return out.join('\n');
}

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const sub = (args.find(a => !a.startsWith('--')) || 'last').toLowerCase();

  if (sub === 'help' || sub === '--help') { help(); return; }

  if (DISPATCHER.error) return fail('dispatcher unavailable: ' + DISPATCHER.error);
  const last = DISPATCHER.mod.lastReceipt;
  if (!last) {
    console.log('');
    console.log('  (no receipt cached for this CLI process — run a command with --receipt to populate)');
    console.log('');
    return null;
  }

  if (json) { console.log(JSON.stringify(last, null, 2)); return last; }
  console.log(render(last, ctx));
  return last;
}

module.exports = { run };