'use strict';
/**
 * lib/commands/work.js — `purp work` verb.
 *
 * Mobile CLI parity adapter (Eddie 2026-08-28). Wires the user-facing
 * `work` verb to the canonical orchestrator (lib/orchestrator/runtime.js).
 *
 *   purp work "perform a harmless diagnostic"
 *   purp work --detach "run a long task and exit"
 *   purp work --json "..."       → emit orchestrator receipt JSON
 *
 * Detach semantics (per Lane C finding): startGoal() returns a goalId
 * immediately. CLI exits; the goal survives independently because the
 * orchestrator persists state under .purpclaw/orchestrator/goals/.
 *
 * Canonical: lib/orchestrator/runtime.js (getOrchestrator() singleton).
 */

const path = require('path');

function safeRequire(modPath) {
  try { return { mod: require(modPath) }; }
  catch (e) { return { error: e && e.message ? e.message : String(e) }; }
}

const ORCH = safeRequire('../orchestrator/runtime');

function parseArgs(args = []) {
  const out = { goal: '', detach: false, json: false, force: false };
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--detach') { out.detach = true; continue; }
    if (a === '--json' || a === '--jsonl') { out.json = true; continue; }
    if (a === '--force') { out.force = true; continue; }
    rest.push(a);
  }
  out.goal = rest.join(' ').trim();
  return out;
}

function fail(msg, code = 1) {
  console.error('purp work: ' + msg);
  process.exitCode = code;
  return { ok: false, error: msg };
}

async function run(args = [], ctx = {}) {
  const opts = parseArgs(args);
  if (!opts.goal) return fail('usage: purp work [--detach] "<goal>"');
  if (ORCH.error) return fail('orchestrator unavailable: ' + ORCH.error);

  const orch = ORCH.mod.getOrchestrator();
  // startGoal(goalText, originLease?, opts?) — see lib/orchestrator/goal-mode/executor.js:20
  // originLease is optional from CLI (no SLASH or UI intent here); detached workflows
  // do not block — the executor does its own setImmediate detach.
  const startOpts = { detach: opts.detach, source: 'cli.work', executionNode: ctx.executionNode || 'desktop' };
  let goal;
  try {
    goal = await orch.start(opts.goal, null, startOpts);
  } catch (e) {
    return fail('startGoal failed: ' + (e && e.message ? e.message : String(e)));
  }

  // Detached: print goalId + receipt pointer, exit.
  // Attached: caller can tail the orchestrator stream themselves; we return the
  // goal descriptor so the dispatcher can attach a receipt.
  const payload = {
    ok: true,
    detached: !!opts.detach,
    goalId: goal && (goal.goal_id || goal.id || goal.goalId) || null,
    status: goal && goal.status || 'started',
    checkpoint: goal && goal.checkpoint_path || null,
    note: opts.detach
      ? 'workflow detached; CLI exiting. Persisted at .purpclaw/orchestrator/goals/'
      : 'workflow started; awaiting completion in-process',
  };
  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('');
    console.log('  purp work → goal started');
    console.log('  goalId   : ' + (payload.goalId || '(none)'));
    console.log('  status   : ' + payload.status);
    console.log('  detached : ' + payload.detached);
    if (payload.checkpoint) console.log('  ckpt     : ' + payload.checkpoint);
    console.log('');
  }
  return payload;
}

module.exports = { run };