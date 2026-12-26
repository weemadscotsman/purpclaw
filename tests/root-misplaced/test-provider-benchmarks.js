'use strict';

/**
 * test-provider-benchmarks.js
 * ════════════════════════════════════════════════════════════════════
 * Tests for lib/provider-benchmarks.js — per-(provider, taskType) JSONL
 * persistence + aggregation + ranking. P2 #9 in INTEGRATION_INVENTORY.
 *
 * Tests reset the global history file at start so they're hermetic.
 */

const fs   = require('fs');
const path = require('path');
const assert = require('assert');

const bench = require('../../lib/provider-benchmarks');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log(`  \u2713 ${name}`); }
  catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
}

// Reset at start
bench._resetForTests();

console.log('\n  ── provider-benchmarks v0.5 per-task empirical routing ─────────\n');

// ── record() ──────────────────────────────────────────────────────────────────
test('record: writes a single observation to JSONL', () => {
  const r = bench.record({ provider: 'anthropic', taskType: 'code', success: true, latencyMs: 1500 });
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(bench.HISTORY_PATH), 'history file should exist');
  const text = fs.readFileSync(bench.HISTORY_PATH, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  assert.ok(lines.length >= 1);
});

test('record: rejects missing provider', () => {
  const r = bench.record({ taskType: 'code', success: true });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'provider-required');
});

test('record: rejects missing taskType', () => {
  const r = bench.record({ provider: 'anthropic', success: true });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'taskType-required');
});

test('record: rejects non-boolean success', () => {
  const r = bench.record({ provider: 'anthropic', taskType: 'code', success: 'yes' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'success-must-be-boolean');
});

test('record: clamps qualityScore to [0,1]', () => {
  bench._resetForTests();
  bench.record({ provider: 'p', taskType: 't', success: true, qualityScore: 1.5 });
  bench.record({ provider: 'p', taskType: 't', success: true, qualityScore: -0.5 });
  const rows = bench.loadRecent({ provider: 'p' });
  // loadRecent returns newest-first; rows[0] is the -0.5 record, rows[1] is the 1.5 record.
  assert.strictEqual(rows[0].qualityScore, 0, 'should clamp -0.5 → 0');
  assert.strictEqual(rows[1].qualityScore, 1, 'should clamp 1.5 → 1');
});

// ── loadRecent() ──────────────────────────────────────────────────────────────
test('loadRecent: filters by provider', () => {
  bench._resetForTests();
  bench.record({ provider: 'anthropic', taskType: 'code', success: true });
  bench.record({ provider: 'minimax',    taskType: 'code', success: true });
  bench.record({ provider: 'anthropic', taskType: 'review', success: false });
  const aRows = bench.loadRecent({ provider: 'anthropic' });
  assert.strictEqual(aRows.length, 2);
  assert.ok(aRows.every(r => r.provider === 'anthropic'));
});

test('loadRecent: filters by taskType', () => {
  bench._resetForTests();
  bench.record({ provider: 'p', taskType: 'code', success: true });
  bench.record({ provider: 'p', taskType: 'review', success: true });
  const codeRows = bench.loadRecent({ taskType: 'code' });
  assert.strictEqual(codeRows.length, 1);
  assert.strictEqual(codeRows[0].taskType, 'code');
});

test('loadRecent: returns newest-first', () => {
  bench._resetForTests();
  bench.record({ provider: 'p', taskType: 't', success: true });
  bench.record({ provider: 'p', taskType: 't', success: false });
  bench.record({ provider: 'p', taskType: 't', success: true });
  const rows = bench.loadRecent({ provider: 'p' });
  assert.strictEqual(rows.length, 3);
  assert.ok(rows[0].ts >= rows[1].ts, 'newest first');
  assert.ok(rows[1].ts >= rows[2].ts);
});

// ── scoreFor() ────────────────────────────────────────────────────────────────
test('scoreFor: returns neutral defaults when no samples', () => {
  bench._resetForTests();
  const s = bench.scoreFor('unknown-provider', 'code');
  assert.strictEqual(s.samples, 0);
  assert.strictEqual(s.successRate, 0.5, 'neutral prior');
  assert.strictEqual(s.confidence, 0);
});

test('scoreFor: computes successRate, avgLatency, avgCost', () => {
  bench._resetForTests();
  bench.record({ provider: 'anthropic', taskType: 'code', success: true,  latencyMs: 1000, costTokens: 100 });
  bench.record({ provider: 'anthropic', taskType: 'code', success: true,  latencyMs: 2000, costTokens: 200 });
  bench.record({ provider: 'anthropic', taskType: 'code', success: false, latencyMs: 3000, costTokens: 300 });
  const s = bench.scoreFor('anthropic', 'code', { minSamples: 1 });
  assert.strictEqual(s.samples, 3);
  assert.ok(Math.abs(s.successRate - 2/3) < 1e-9);
  assert.strictEqual(s.avgLatencyMs, 2000);
  assert.strictEqual(s.avgCostTokens, 200);
  assert.ok(s.confidence > 0);
});

test('scoreFor: includes avgQuality when supplied', () => {
  bench._resetForTests();
  bench.record({ provider: 'p', taskType: 't', success: true, qualityScore: 0.8 });
  bench.record({ provider: 'p', taskType: 't', success: true, qualityScore: 0.6 });
  const s = bench.scoreFor('p', 't', { minSamples: 1 });
  assert.ok(Math.abs(s.avgQuality - 0.7) < 1e-9);
});

test('scoreFor: avgQuality is null when no quality supplied', () => {
  bench._resetForTests();
  bench.record({ provider: 'p', taskType: 't', success: true });
  const s = bench.scoreFor('p', 't', { minSamples: 1 });
  assert.strictEqual(s.avgQuality, null);
});

test('scoreFor: returns separate stats per taskType', () => {
  bench._resetForTests();
  bench.record({ provider: 'p', taskType: 'code',   success: true,  latencyMs: 1000 });
  bench.record({ provider: 'p', taskType: 'code',   success: true,  latencyMs: 1100 });
  bench.record({ provider: 'p', taskType: 'review', success: false, latencyMs: 5000 });
  const codeS   = bench.scoreFor('p', 'code',   { minSamples: 1 });
  const reviewS = bench.scoreFor('p', 'review', { minSamples: 1 });
  assert.strictEqual(codeS.successRate, 1.0);
  assert.strictEqual(reviewS.successRate, 0.0);
  assert.ok(codeS.avgLatencyMs < reviewS.avgLatencyMs);
});

// ── getProviderRanking() ──────────────────────────────────────────────────────
test('getProviderRanking: ranks by composite score (success × confidence − penalties)', () => {
  bench._resetForTests();
  // anthropic: 5/5 success, low latency
  for (let i = 0; i < 5; i++) bench.record({ provider: 'anthropic', taskType: 'code', success: true,  latencyMs: 800,  costTokens: 100 });
  // minimax: 4/5 success, mid latency — should beat a no-data provider
  for (let i = 0; i < 4; i++) bench.record({ provider: 'minimax',   taskType: 'code', success: true,  latencyMs: 2000, costTokens: 300 });
  bench.record({ provider: 'minimax',   taskType: 'code', success: false, latencyMs: 2000, costTokens: 300 });
  // deepseek: no samples
  const ranking = bench.getProviderRanking('code', ['anthropic', 'minimax', 'deepseek'], { minSamples: 1 });
  assert.strictEqual(ranking[0].provider, 'anthropic', 'anthropic should win with high success + low latency');
  assert.ok(ranking[0].composite > ranking[1].composite);
  assert.strictEqual(ranking[1].provider, 'minimax', 'known-OK provider should beat unknown');
  assert.strictEqual(ranking[2].provider, 'deepseek', 'no-data provider has zero confidence + noDataPenalty');
  assert.strictEqual(ranking[2].confidence, 0, 'no-data provider has zero confidence');
});

test('getProviderRanking: empty candidates returns empty array', () => {
  assert.deepStrictEqual(bench.getProviderRanking('code', []), []);
});

test('getProviderRanking: high-latency provider can be penalized below high-success', () => {
  bench._resetForTests();
  // slow-but-correct
  for (let i = 0; i < 5; i++) bench.record({ provider: 'slow', taskType: 't', success: true, latencyMs: 8000 });
  // fast-and-shoddy
  for (let i = 0; i < 5; i++) bench.record({ provider: 'fast', taskType: 't', success: true, latencyMs: 500 });
  const ranking = bench.getProviderRanking('t', ['slow', 'fast'], { minSamples: 1, latencyBudgetMs: 4000 });
  assert.strictEqual(ranking[0].provider, 'fast', 'faster provider should rank higher under latency budget');
});

// ── summary() ─────────────────────────────────────────────────────────────────
test('summary: aggregates byProvider, byTaskType, topByTaskType', () => {
  bench._resetForTests();
  bench.record({ provider: 'anthropic', taskType: 'code',   success: true });
  bench.record({ provider: 'anthropic', taskType: 'code',   success: true });
  bench.record({ provider: 'anthropic', taskType: 'review', success: false });
  bench.record({ provider: 'minimax',   taskType: 'code',   success: true });
  const s = bench.summary();
  assert.strictEqual(s.totalObservations, 4);
  assert.ok(s.byProvider.anthropic);
  assert.ok(s.byProvider.minimax);
  assert.ok(s.byTaskType.code);
  assert.ok(s.byTaskType.review);
  assert.ok(s.topByTaskType.code, 'should have a top provider for code');
  assert.strictEqual(s.topByTaskType.code.provider, 'anthropic', '2/2 success beats 1/1');
});

test('summary: empty history returns zeros', () => {
  bench._resetForTests();
  const s = bench.summary();
  assert.strictEqual(s.totalObservations, 0);
  assert.deepStrictEqual(s.byProvider, {});
  assert.deepStrictEqual(s.byTaskType, {});
});

// ── backward compatibility ────────────────────────────────────────────────────
test('backward-compat: parliament module still exports ProviderParliament + FAMILIES', () => {
  const p = require('../../lib/provider-parliament');
  assert.strictEqual(typeof p.ProviderParliament, 'function');
  assert.strictEqual(typeof p.FAMILIES, 'object');
  assert.ok(p.FAMILIES.anthropic, 'anthropic family should be registered');
  assert.ok(p.CAPABILITY.code.includes('anthropic'));
});

test('Parliament still records in-memory outcomes (no behavior regression)', () => {
  const { ProviderParliament } = require('../../lib/provider-parliament');
  const parl = new ProviderParliament();
  parl.recordOutcome('anthropic', true, 1500);
  parl.recordOutcome('anthropic', false, 2000);
  const stats = parl.getStats('anthropic');
  assert.strictEqual(stats.count, 2);
  assert.strictEqual(stats.successes, 1);
  assert.strictEqual(stats.failures, 1);
});

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
