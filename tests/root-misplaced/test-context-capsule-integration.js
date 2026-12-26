'use strict';

/**
 * test-context-capsule-integration.js
 * â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•â•
 * Tests for the integration of lib/forge/context-capsule.js into the
 * Forge Loop's act phase.
 *
 * Per PURPCLAW_INTEGRATION_INVENTORY.md P0 #3:
 *   "ContextCapsule integration into Forge act phase â€” act phase uses
 *    static class only."
 *
 * After this integration, every act call must:
 *   1. Instantiate a new ContextCapsule for the act
 *   2. Record the tool result into the capsule via addToolResult
 *   3. Merge the capsule into the parent context at end of iteration
 *   4. Persist the active capsule in this.capsule for inspection
 *
 * The test uses a mock LLM + mock parent context so the loop can run
 * end-to-end without real LLM calls.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const { ContextCapsule } = require('../../lib/forge/context-capsule');

let pass = 0, fail = 0;
function test(name, fn) {
  const isAsync = fn.constructor.name === 'AsyncFunction';
  if (isAsync) {
    return (async () => {
      try { await fn(); pass++; console.log(`  \u2713 ${name}`); }
      catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
    })();
  }
  try { fn(); pass++; console.log(`  \u2713 ${name}`); }
  catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
}

// Mock LLM that always agrees the goal is met
function makeMockLlm() {
  return {
    chatCalls: 0,
    summarizeCalls: 0,
    async chat(prompt) {
      this.chatCalls++;
      return 'yes'; // goal met
    },
    async summarize(text) {
      this.summarizeCalls++;
      return 'summary: ' + (text || '').slice(0, 80);
    },
  };
}

// Mock parent context that records every retrieve + store
function makeMockParent() {
  return {
    systemPrompt: [{ role: 'system', content: 'test-system' }],
    retrieveCalls: 0,
    storeCalls: 0,
    storedEntries: [],
    async retrieveRelevant(message, topK) {
      this.retrieveCalls++;
      return [];
    },
    async store(entry) {
      this.storeCalls++;
      this.storedEntries.push(entry);
      return true;
    },
  };
}

(async () => {
  console.log('\n  â”€â”€ context-capsule integration (P0 #3) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€\n');

  // â”€â”€ direct ContextCapsule class tests â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('ContextCapsule: instantiates with id and isolated context', () => {
    const llm = makeMockLlm();
    const parent = makeMockParent();
    const cap = new ContextCapsule(parent, 'test task', llm, 3);
    assert.ok(cap.id, 'capsule has an id');
    assert.strictEqual(cap.task, 'test task');
    assert.strictEqual(cap.isolated, true);
    assert.strictEqual(cap.localContext.length, 0);
    assert.strictEqual(cap.toolResults.length, 0);
  });

  await test('ContextCapsule: addToolResult records the result', () => {
    const cap = new ContextCapsule(null, 't', makeMockLlm());
    cap.addToolResult({ name: 'read_file' }, { filePath: 'a.js' }, { ok: true, output: 'content' });
    assert.strictEqual(cap.toolResults.length, 1);
    assert.strictEqual(cap.toolResults[0].tool.name, 'read_file');
    assert.strictEqual(cap.toolResults[0].result.ok, true);
  });

  await test('ContextCapsule: query records message in localContext', async () => {
    const cap = new ContextCapsule(null, 't', makeMockLlm());
    const r = await cap.query('hello');
    assert.strictEqual(r, 'yes');
    assert.strictEqual(cap.localContext.length, 2);
    assert.strictEqual(cap.localContext[0].role, 'user');
    assert.strictEqual(cap.localContext[1].role, 'assistant');
  });

  await test('ContextCapsule: merge calls parent.store with summary', async () => {
    const parent = makeMockParent();
    const cap = new ContextCapsule(parent, 't', makeMockLlm());
    cap.addToolResult({ name: 'x' }, {}, { ok: true });
    const summary = await cap.merge();
    assert.ok(summary, 'merge returns a summary');
    assert.strictEqual(parent.storeCalls, 1);
    assert.ok(parent.storedEntries[0].summary);
    assert.strictEqual(parent.storedEntries[0].task, 't');
    assert.strictEqual(parent.storedEntries[0].capsuleId, cap.id);
  });

  await test('ContextCapsule: merge with no parent is a no-op', async () => {
    const cap = new ContextCapsule(null, 't', makeMockLlm());
    const r = await cap.merge();
    assert.strictEqual(r, null);
  });

  await test('ContextCapsule: inspect returns summary metadata', () => {
    const cap = new ContextCapsule(null, 't', makeMockLlm());
    cap.addToolResult({ name: 'x' }, {}, { ok: true });
    const i = cap.inspect();
    assert.strictEqual(i.toolResults, 1);
    assert.strictEqual(i.localMessages, 0);
    assert.ok(i.age >= 0);
  });

  // â”€â”€ Forge Loop integration tests â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // We construct the loop's class shape without going through the full
  // ForgeLoop constructor (to avoid LLM client setup) by directly
  // instantiating the pieces we need to test.

  await test('Forge Loop: _act instantiates a ContextCapsule for each act', () => {
    // Load the loop module and inspect the integration surface
    const loopSrc = require('fs').readFileSync(path.join(__dirname, 'lib', 'forge', 'loop.js'), 'utf8');
    assert.match(loopSrc, /new ContextCapsule\(/, '_act must instantiate ContextCapsule');
    assert.match(loopSrc, /capsule\.addToolResult\(/, '_act must call addToolResult on the capsule');
    assert.match(loopSrc, /_mergeActCapsule\(/, 'run loop must call _mergeActCapsule');
  });

  await test('Forge Loop: _act stores the active capsule in this.capsule', () => {
    const loopSrc = require('fs').readFileSync(path.join(__dirname, 'lib', 'forge', 'loop.js'), 'utf8');
    assert.match(loopSrc, /this\.capsule = capsule/, 'must store active capsule in this.capsule');
    assert.match(loopSrc, /this\._lastActCapsule = capsule/, 'must track lastActCapsule for merge');
  });

  await test('Forge Loop: _parentContextForCapsule provides a default adapter when no parent given', () => {
    const loopSrc = require('fs').readFileSync(path.join(__dirname, 'lib', 'forge', 'loop.js'), 'utf8');
    assert.match(loopSrc, /_parentContextForCapsule\(/, 'must define _parentContextForCapsule');
    assert.match(loopSrc, /retrieveRelevant/, 'default parent must implement retrieveRelevant');
    assert.match(loopSrc, /\bstore\b/, 'default parent must implement store');
  });

  // â”€â”€ behavioral test: end-to-end run with the integration â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('behavioral: run loop with read_file tool, verify capsule integration', async () => {
    const { ForgeLoop } = require('../../lib/forge/loop');
    // Use a real file we know exists
    const targetFile = path.join(__dirname, 'package.json');
    const llm = makeMockLlm();
    const parent = makeMockParent();

    // Plan a sequence: read_file, then noop (to end)
    let planIndex = 0;
    const planSequence = [
      { tool: { name: 'read_file' }, args: { filePath: targetFile } },
      { tool: { name: 'noop' }, args: {} },
    ];

    const loop = new ForgeLoop({
      soul: 'test-soul',
      goal: 'integration test goal',
      maxIterations: 3,
      checkpointInterval: 100, // disable checkpointing for this test
      llmClient: llm,
      parentContext: parent,
      projectRoot: __dirname,
    });
    // Stub _plan to drive the loop deterministically
    loop._plan = async () => planSequence[planIndex++] || { tool: { name: 'noop' }, args: {} };
    loop._verify = async () => ({ allPass: true, details: 'mock-ok' });
    loop._checkpoint = async () => null;
    loop._isInterrupted = () => false;

    const r = await loop.run();
    assert.strictEqual(r.status, 'COMPLETE');
    // After run: parent must have received at least one store call
    // (the per-iteration capsule merge)
    assert.ok(parent.storeCalls >= 1, 'parent must have been called to store capsule merges');
    // The first merge entry must be a capsule_merge type
    const firstMerge = parent.storedEntries[0];
    assert.strictEqual(firstMerge.type, 'capsule_merge');
    assert.ok(firstMerge.capsuleId, 'merge must carry capsuleId');
  });

  await test('behavioral: capsule per-isolation â€” two act calls get two distinct capsules', async () => {
    const { ForgeLoop } = require('../../lib/forge/loop');
    const llm = makeMockLlm();
    const parent = makeMockParent();

    let planIndex = 0;
    const planSequence = [
      { tool: { name: 'read_file' }, args: { filePath: path.join(__dirname, 'package.json') } },
      { tool: { name: 'read_file' }, args: { filePath: path.join(__dirname, 'README.md') } },
      { tool: { name: 'noop' }, args: {} },
    ];
    const loop = new ForgeLoop({
      soul: 'test-soul', goal: 'isolation test', maxIterations: 5,
      checkpointInterval: 100, llmClient: llm, parentContext: parent,
      projectRoot: __dirname,
    });
    loop._plan = async () => planSequence[planIndex++] || { tool: { name: 'noop' }, args: {} };
    loop._verify = async () => ({ allPass: true, details: 'mock-ok' });
    loop._checkpoint = async () => null;
    loop._isInterrupted = () => false;
    // Goal not met until both act calls have happened
    let actCount = 0;
    loop._checkGoalMet = async () => ++actCount >= 2;

    await loop.run();
    // Two tool calls + one noop = two capsule merges
    assert.ok(parent.storeCalls >= 2, 'parent must receive >= 2 store calls (one per act)');
    const mergeIds = parent.storedEntries.map(e => e.capsuleId);
    // The capsule IDs should be distinct (each act gets a fresh capsule)
    const unique = new Set(mergeIds);
    assert.ok(unique.size >= 2, 'each act must produce a distinct capsule id');
  });

  // â”€â”€ design law: integration is non-fatal â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await test('design law: capsule merge failure does not block the loop', () => {
    const loopSrc = require('fs').readFileSync(path.join(__dirname, 'lib', 'forge', 'loop.js'), 'utf8');
    // The merge call is wrapped in try/catch
    assert.match(loopSrc, /try \{ await this\._mergeActCapsule\(\);/,
      'merge call must be wrapped in try/catch');
  });

  console.log(`\n  ${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
})();
