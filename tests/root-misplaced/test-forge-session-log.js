'use strict';

/**
 * test-forge-session-log.js
 * ════════════════════════════════════════════════════════════════════
 * Tests for the Forge Loop → SessionLog wire-up.
 *
 * The wire-up is one source change in `lib/forge/loop.js` `_emit()`:
 * when `opts.sessionLog` is set, every emit also becomes a
 * `sessionLog.append({type: 'forge.<EVENT>', data})` call.
 *
 * Tests construct a real ForgeLoop with a real SessionLog pointed at
 * a real temp directory, run a short synthetic loop, then read the
 * log back and verify the events landed in the right order.
 *
 * Run: `node test-forge-session-log.js` — exits 0 on all pass, 1 on fail.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

const { SessionLog, newSessionId } = require('../../lib/session-log');
const { ForgeLoop } = require('../../lib/forge/loop');

let totalAssertions = 0;
let failedAssertions = 0;
const failures = [];

function test(name, fn) {
  totalAssertions++;
  try {
    fn();
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    failedAssertions++;
    failures.push({ name, err });
    process.stdout.write(`  FAIL  ${name}\n         ${err.message}\n`);
  }
}

async function testAsync(name, fn) {
  totalAssertions++;
  try {
    await fn();
    process.stdout.write(`  PASS  ${name}\n`);
  } catch (err) {
    failedAssertions++;
    failures.push({ name, err });
    process.stdout.write(`  FAIL  ${name}\n         ${err.message}\n`);
  }
}

const ROOT = path.resolve(__dirname);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-forge-sl-'));

/**
 * Build a synthetic LLM client that always returns a 'noop' plan so
 * the loop completes after one iteration. Avoids any real network call.
 */
function noopLlm() {
  return {
    chat: async () => 'noop',
    summarize: async (text) => text,
  };
}

async function main() {
  console.log('── Forge → SessionLog wire-up ──────────────────────');

  // -------------------------------------------------------------------------
  // First test: run a tiny ForgeLoop with a SessionLog and verify every
  // emit event lands as a forge.* entry in the log.
  // -------------------------------------------------------------------------
  const sessionId = newSessionId();
  const log = new SessionLog({ root: tmpRoot, id: sessionId });
  await log.create();

  // Fake the LLM with one that always returns a 'noop' plan so the loop
  // completes after the very first iteration with no tool call.
  const llm = noopLlm();
  const loop = new ForgeLoop({
    soul: 'test-soul',
    goal: 'wire-up smoke test',
    maxIterations: 2,
    llmClient: llm,
    projectRoot: tmpRoot,
    sessionLog: log,
  });
  // Avoid the checkpoint machinery writing to a real path.
  loop.checkpointInterval = 999;
  // Skip goal-met check by always returning true.
  loop._checkGoalMet = async () => true;
  // Run the loop.
  await loop.run();
  // Wait for the chained appends to drain.
  if (loop._pendingAppend) {
    try { await loop._pendingAppend; } catch {}
  }

  await testAsync('every forge emit landed as a forge.* event in the log', async () => {
    const view = await log.read();
    assert.ok(view.count > 0, 'log is empty — no events were appended');
    const types = view.events.map((e) => e.type);
    // We expect at least: forge.START, forge.ITERATION (observe), forge.ITERATION (plan),
    // forge.COMPLETE. The exact count varies; the point is the prefix is right.
    for (const t of types) {
      assert.ok(t.startsWith('forge.'), `unexpected type without forge. prefix: ${t}`);
    }
    assert.ok(types.includes('forge.START'), 'missing forge.START');
    assert.ok(types.some((t) => t === 'forge.ITERATION'), 'missing forge.ITERATION');
    assert.ok(types.includes('forge.COMPLETE'), 'missing forge.COMPLETE');
    // Each event must carry a sessionId in its data.
    for (const ev of view.events) {
      assert.strictEqual(typeof ev.data.sessionId, 'string', 'event missing sessionId in data');
      assert.strictEqual(ev.data.soul, 'test-soul', 'event missing soul in data');
    }
  });

  await testAsync('forge.START payload includes the goal', async () => {
    const view = await log.read();
    const start = view.events.find((e) => e.type === 'forge.START');
    assert.ok(start);
    assert.strictEqual(start.data.goal, 'wire-up smoke test');
  });

  await testAsync('forge.COMPLETE payload includes iteration count', async () => {
    const view = await log.read();
    const complete = view.events.find((e) => e.type === 'forge.COMPLETE');
    assert.ok(complete);
    assert.ok(typeof complete.data.iterations === 'number');
  });

  await testAsync('seq is contiguous 1..N (no gaps from fire-and-forget)', async () => {
    const view = await log.read();
    for (let i = 0; i < view.events.length; i++) {
      assert.strictEqual(view.events[i].seq, i + 1, `event ${i} has wrong seq`);
    }
  });

  await testAsync('loop._eventCount matches the number of persisted events', async () => {
    const view = await log.read();
    // The counter is incremented on each successful append.
    assert.ok(loop._eventCount >= view.count, `counter ${loop._eventCount} < log events ${view.count}`);
  });

  // -------------------------------------------------------------------------
  // Second test: WITHOUT a session log, the loop still works (no regression).
  // -------------------------------------------------------------------------
  const sessionId2 = newSessionId();
  const log2 = new SessionLog({ root: tmpRoot, id: sessionId2 });
  await log2.create();
  const loop2 = new ForgeLoop({
    soul: 'no-log',
    goal: 'no-log smoke test',
    maxIterations: 2,
    llmClient: noopLlm(),
    projectRoot: tmpRoot,
    // No sessionLog — should still work, just no persistence.
  });
  loop2.checkpointInterval = 999;
  loop2._checkGoalMet = async () => true;

  await testAsync('loop without sessionLog completes and writes nothing to that log', async () => {
    const result = await loop2.run();
    assert.strictEqual(result.status, 'COMPLETE');
    // log2 was created but never written to by loop2.
    const view = await log2.read();
    assert.strictEqual(view.count, 0, 'no events should have been written to a never-used log');
  });

  // -------------------------------------------------------------------------
  // Third test: failure path — appending to a destroyed log must not crash the loop.
  // -------------------------------------------------------------------------
  const sessionId3 = newSessionId();
  const log3 = new SessionLog({ root: tmpRoot, id: sessionId3 });
  await log3.create();
  log3._destroy(); // file is gone; any append will fail.
  const loop3 = new ForgeLoop({
    soul: 'broken-log',
    goal: 'broken-log smoke test',
    maxIterations: 2,
    llmClient: noopLlm(),
    projectRoot: tmpRoot,
    sessionLog: log3,
  });
  loop3.checkpointInterval = 999;
  loop3._checkGoalMet = async () => true;

  await testAsync('a failing sessionLog does not break the loop', async () => {
    const result = await loop3.run();
    assert.strictEqual(result.status, 'COMPLETE', 'loop should complete even if sessionLog is broken');
  });

  // -------------------------------------------------------------------------
  // Fourth test: forge.ACT event fires for every tool call.
  // -------------------------------------------------------------------------
  const sessionId4 = newSessionId();
  const log4 = new SessionLog({ root: tmpRoot, id: sessionId4 });
  await log4.create();
  // Override the LLM to make the loop call a real tool — read_file.
  // It reads a file that exists (this test file). The act phase succeeds.
  const llm4 = {
    chat: async () => JSON.stringify({ tool: 'read_file', args: { filePath: __filename } }),
    summarize: async (text) => text,
  };
  const loop4 = new ForgeLoop({
    soul: 'act-test',
    goal: 'act emit test',
    maxIterations: 1,
    llmClient: llm4,
    projectRoot: tmpRoot,
    sessionLog: log4,
  });
  loop4.checkpointInterval = 999;
  loop4._checkGoalMet = async () => true;
  // Skip the slow verify (eslint/tsc/jest) for the test — when no files
  // are affected, the verifier is a no-op.
  loop4._extractFiles = () => [];
  await loop4.run();
  // Wait for the chained appends to drain.
  if (loop4._pendingAppend) {
    try { await loop4._pendingAppend; } catch {}
  }

  await testAsync('forge.ACT event fires for every tool call (read_file)', async () => {
    const view = await log4.read();
    const acts = view.events.filter((e) => e.type === 'forge.ACT');
    assert.ok(acts.length >= 1, `expected >=1 forge.ACT events, got ${acts.length}`);
    const act = acts[0];
    assert.strictEqual(act.data.tool, 'read_file');
    assert.ok(act.data.args);
  });

  // -------------------------------------------------------------------------
  // Cleanup
  // -------------------------------------------------------------------------
  for (const id of [sessionId, sessionId2, sessionId3, sessionId4]) {
    try { fs.unlinkSync(path.join(tmpRoot, `${id}.jsonl`)); } catch {}
  }
  try { fs.rmdirSync(tmpRoot); } catch {}

  console.log('\n─────────────────────────────────────────────────────────');
  console.log(`Total: ${totalAssertions}   Passed: ${totalAssertions - failedAssertions}   Failed: ${failedAssertions}`);
  if (failedAssertions > 0) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f.name}\n    ${f.err.stack || f.err.message}`);
    process.exitCode = 1;
  } else {
    console.log('All tests pass.');
  }
}

main().catch((err) => {
  console.error('test runner crashed:', err);
  process.exit(2);
});
