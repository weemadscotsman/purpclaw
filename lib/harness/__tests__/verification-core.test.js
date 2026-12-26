'use strict';

/**
 * Verification Core — unit tests
 * Tests the gate logic in isolation without needing npm scripts to exist.
 */

const { gateArtifact, gateAcceptance } = require('../verification-core');
const path = require('path');

let passed = 0;
let failed = 0;

function assert(condition, msg) {
  if (!condition) throw new Error(`FAIL: ${msg}`);
}

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${e.message}`);
    failed++;
  }
}

console.log('\n[verification-core] running unit tests...\n');

// ── gateArtifact ────────────────────────────────────────────────────────────

test('gateArtifact: passes when all files exist', async () => {
  const r = await gateArtifact(['package.json', 'lib/harness/context-spine.js']);
  assert(r.ok, 'should pass');
  assert(r.status === 'pass', 'status should be pass');
  assert(r.results.length === 2, 'should have 2 results');
});

test('gateArtifact: fails gracefully when files missing', async () => {
  const r = await gateArtifact(['/nonexistent/file-xyz.txt']);
  assert(!r.ok, 'should fail');
  assert(r.status === 'fail', 'status should be fail');
  assert(r.results[0].exists === false, 'should report missing');
});

test('gateArtifact: skipped when no outputs specified', async () => {
  const r = await gateArtifact([]);
  assert(r.ok, 'should pass (skipped)');
  assert(r.status === 'skipped', 'status should be skipped');
});

test('gateArtifact: handles null/undefined gracefully', async () => {
  const r = await gateArtifact(null);
  assert(r.ok, 'should pass when null');
  assert(r.status === 'skipped', 'should be skipped');
});

// ── gateAcceptance ──────────────────────────────────────────────────────────

test('gateAcceptance: passes when all criteria keywords match output', async () => {
  const task = { acceptanceCriteria: ['build passes', 'tests pass'] };
  const result = { summary: 'Build and tests passed successfully', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  assert(r.ok, 'should pass when keywords match');
  assert(r.criteriaResults.every(c => c.pass), 'all criteria should pass');
});

test('gateAcceptance: partial when some criteria match', async () => {
  const task = { acceptanceCriteria: ['build passes', 'lint clean'] };
  const result = { summary: 'Build passed but lint failed', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  assert(!r.ok, 'should not fully pass');
  assert(r.status === 'partial', 'should be partial');
  const passed = r.criteriaResults.filter(c => c.pass).length;
  assert(passed === 1, 'exactly one criterion should pass');
});

test('gateAcceptance: handles hyphenated terms (context-spine = context + spine)', async () => {
  const task = { acceptanceCriteria: ['context spine loads'] };
  const result = { summary: 'context-spine module loaded', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  const criterion = r.criteriaResults[0];
  assert(criterion.matchedKeywords.includes('context'), 'should match context');
  assert(criterion.matchedKeywords.includes('spine'), 'should match spine from hyphenated term');
});

test('gateAcceptance: skipped when no criteria', async () => {
  const task = {};
  const result = { summary: 'Did some work', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  assert(r.ok, 'should pass (skipped)');
  assert(r.status === 'skipped', 'status should be skipped');
});

test('gateAcceptance: score is correct fraction', async () => {
  const task = { acceptanceCriteria: ['one two three four'] };
  // "one two" appear in summary
  const result = { summary: 'one two is here', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  const c = r.criteriaResults[0];
  assert(c.score === 0.5, `score should be 0.5 (2/4), got ${c.score}`);
  assert(c.pass === true, '0.5 >= 0.3 threshold, should pass');
});

test('gateAcceptance: short words (<=2 chars) excluded from keywords', async () => {
  const task = { acceptanceCriteria: ['a bc def'] };  // 'a' is too short
  const result = { summary: 'bc def done', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  const c = r.criteriaResults[0];
  // Keywords: ['bc', 'def'] (excludes 'a')
  assert(c.score === 1, 'should be 1.0 since both bc and def are in output');
});

test('gateAcceptance: filesChanged included in evaluation', async () => {
  const task = { acceptanceCriteria: ['context spine'] };
  const result = { summary: 'Changed nothing', filesChanged: ['lib/harness/context-spine.js'], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  const c = r.criteriaResults[0];
  assert(c.matchedKeywords.includes('context'), 'should match context from filename');
  assert(c.matchedKeywords.includes('spine'), 'should match spine from filename');
});

test('gateAcceptance: commandsRun included in evaluation', async () => {
  const task = { acceptanceCriteria: ['eslint passed'] };
  const result = { summary: 'Did stuff', filesChanged: [], commandsRun: ['npx eslint .'] };
  const r = await gateAcceptance(task, result);
  const c = r.criteriaResults[0];
  assert(c.matchedKeywords.includes('eslint'), 'should match eslint from commandsRun');
});

test('gateAcceptance: durationMs is populated', async () => {
  const task = { acceptanceCriteria: ['done'] };
  const result = { summary: 'Done!', filesChanged: [], commandsRun: [] };
  const r = await gateAcceptance(task, result);
  assert(typeof r.durationMs === 'number', 'durationMs should be a number');
  assert(r.durationMs >= 0, 'durationMs should be non-negative');
});

console.log(`\n[verification-core] ${passed} passed, ${failed} failed\n`);

if (failed > 0) {
  process.exit(1);
} else {
  console.log('All verification-core unit tests passed.\n');
}
