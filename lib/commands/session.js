'use strict';
/**
 * lib/commands/session.js — `purp session` verb.
 *
 * Mobile CLI parity adapter (Eddie 2026-08-28). Read-only surface for the
 * current invocation session as the dispatcher has stamped it; full session
 * persistence lives in Lane D scope. This file does NOT mint new persistent
 * sessions on its own — it observes what the dispatcher already gave us.
 *
 *   purp session current        — show current invocation session
 *   purp session id             — just the sessionId
 *
 * Canonical sources:
 *   - dispatcher ctx.session   (the envelope we are inside)
 *   - lib/session-store.js    (deferred to Lane D; not imported here to avoid fail-coupling)
 */

function fail(msg, code = 1) {
  console.error('purp session: ' + msg);
  process.exitCode = code;
  return { ok: false, error: msg };
}

function help() {
  console.log('');
  console.log('  purp session — current invocation session surface');
  console.log('');
  console.log('  USAGE');
  console.log('    purp session current         show the session envelope');
  console.log('    purp session id              print only the sessionId');
  console.log('');
  console.log('  Persistent multi-turn sessions arrive with Lane D session board.');
  console.log('');
}

async function run(args = [], ctx = {}) {
  const json = args.includes('--json');
  const sub = (args.find(a => !a.startsWith('--')) || 'current').toLowerCase();

  if (sub === 'help' || sub === '--help') { help(); return; }

  const s = ctx.session || null;
  if (!s) return fail('no session envelope on ctx (dispatcher bug? lane D scope)');

  if (sub === 'current') {
    const payload = { sessionId: s.id, kind: s.kind, executionNode: ctx.executionNode || 'desktop' };
    if (json) { console.log(JSON.stringify(payload, null, 2)); return payload; }
    const { C, col } = ctx; const c = (x, v) => (col ? col(x, v) : v);
    console.log('');
    console.log(c(C.cyan, 'SESSION'));
    console.log('  id    : ' + payload.sessionId);
    console.log('  kind  : ' + payload.kind);
    console.log('  node  : ' + payload.executionNode);
    console.log('');
    return payload;
  }

  if (sub === 'id') {
    console.log(s.id);
    return s.id;
  }

  return fail('unknown subcommand: ' + sub + ' (try `purp session help`)');
}

module.exports = { run };