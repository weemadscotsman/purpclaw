'use strict';

/**
 * test-provider-parliament.js
 * ══════════════════════════════════════════════════════
 * Provider Parliament test suite.
 */

const { ProviderParliament, FAMILIES, CAPABILITY, COST_TIER } = require('../../lib/provider-parliament');

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  \x1b[32m✓\x1b[0m  ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m  ${name}${detail ? ' — ' + detail : ''}`); }
}

function run() {
  console.log('\n  \x1b[36mPROVIDER PARLIAMENT — Test Suite\x1b[0m\n');

  // ── Test 1: Family classification ────────────────────────────────────
  console.log('  ── Test 1: family classification ──');
  check('anthropic → claude family', FAMILIES.anthropic === 'claude');
  check('openai → openai family', FAMILIES.openai === 'openai');
  check('gemini → gemini family', FAMILIES.gemini === 'gemini');
  check('kimi → moonshot family', FAMILIES.kimi === 'moonshot');
  check('ollama → local family', FAMILIES.ollama === 'local');
  check('lmstudio → local family', FAMILIES.lmstudio === 'local');
  check('all 11 known providers classified', Object.keys(FAMILIES).length === 11);

  // ── Test 2: Capability buckets ──────────────────────────────────────
  console.log('\n  ── Test 2: capability buckets ──');
  check('reasoning bucket has 6 providers', CAPABILITY.reasoning.length === 6);
  check('code bucket has 5 providers', CAPABILITY.code.length === 5);
  check('speed bucket has 5 providers', CAPABILITY.speed.length === 5);
  check('review bucket has 4 providers', CAPABILITY.review.length === 4);
  check('cheap bucket starts with ollama', CAPABILITY.cheap[0] === 'ollama');
  check('reasoning bucket starts with anthropic', CAPABILITY.reasoning[0] === 'anthropic');

  // ── Test 3: Cost tiers ──────────────────────────────────────────────
  console.log('\n  ── Test 3: cost tier classification ──');
  check('ollama is free (0)', COST_TIER.ollama === 0);
  check('lmstudio is free (0)', COST_TIER.lmstudio === 0);
  check('deepseek is cheap (1)', COST_TIER.deepseek === 1);
  check('anthropic is mid (3)', COST_TIER.anthropic === 3);
  check('local providers are cheaper than cloud', COST_TIER.ollama < COST_TIER.anthropic);
  check('all known providers have a cost tier', Object.keys(FAMILIES).every(p => COST_TIER[p] != null));

  // ── Test 4: Task type inference ──────────────────────────────────────
  console.log('\n  ── Test 4: task type inference ──');
  const p = new ProviderParliament();
  check('"review the PR" → review', p._inferTaskType('review the pr') === 'review');
  check('"audit the system" → review', p._inferTaskType('audit the system') === 'review');
  check('"implement the feature" → code', p._inferTaskType('implement the feature') === 'code');
  check('"ship the build" → code', p._inferTaskType('ship the build') === 'code');
  check('"fast summary" → speed', p._inferTaskType('fast summary') === 'speed');
  check('"brief recap" → speed', p._inferTaskType('brief recap') === 'speed');
  check('"long document" → long', p._inferTaskType('long document') === 'long');
  check('"analyze the data" → long', p._inferTaskType('analyze the data') === 'long');
  check('"cheap summary please" → cheap', p._inferTaskType('cheap summary please') === 'cheap');
  check('"write a story" → creative', p._inferTaskType('write a story') === 'creative');
  check('"reason about X" → reasoning', p._inferTaskType('reason about X') === 'reasoning');
  check('"explain Y" → reasoning', p._inferTaskType('explain Y') === 'reasoning');
  check('empty task → reasoning (default)', p._inferTaskType('') === 'reasoning');

  // ── Test 5: Cross-family review ──────────────────────────────────────
  console.log('\n  ── Test 5: cross-family review (CONSTITUTIONAL) ──');
  // Force some providers to be "available" by setting env vars
  process.env.ANTHROPIC_API_KEY = 'test-key-anthropic';
  process.env.OPENAI_API_KEY = 'test-key-openai';
  process.env.GEMINI_API_KEY = 'test-key-gemini';
  process.env.KIMI_API_KEY = 'test-key-kimi';
  const p2 = new ProviderParliament();
  const reviewer1 = p2.pickReviewer('anthropic');
  check('reviewer for anthropic is NOT in claude family', reviewer1 && FAMILIES[reviewer1] !== 'claude', `got ${reviewer1}`);
  const reviewer2 = p2.pickReviewer('openai');
  check('reviewer for openai is NOT in openai family', reviewer2 && FAMILIES[reviewer2] !== 'openai', `got ${reviewer2}`);
  const reviewer3 = p2.pickReviewer('gemini');
  check('reviewer for gemini is NOT in gemini family', reviewer3 && FAMILIES[reviewer3] !== 'gemini', `got ${reviewer3}`);
  const reviewer4 = p2.pickReviewer('kimi');
  check('reviewer for kimi is NOT in moonshot family', reviewer4 && FAMILIES[reviewer4] !== 'moonshot', `got ${reviewer4}`);

  // ── Test 6: Reviewer respects availability ─────────────────────────
  console.log('\n  ── Test 6: reviewer only picks available providers ──');
  const reviewerWithLimit = p2.pickReviewer('anthropic');
  check('returned reviewer is "available" (has API key env)', reviewerWithLimit && p2._isAvailable(reviewerWithLimit), `got ${reviewerWithLimit}`);

  // ── Test 7: Historical success tracking ────────────────────────────
  console.log('\n  ── Test 7: historical success tracking ──');
  const p3 = new ProviderParliament();
  check('initial success rate is 0.5 (neutral)', p3._successRate('anthropic') === 0.5);
  p3.recordOutcome('anthropic', true, 1000);
  p3.recordOutcome('anthropic', true, 1500);
  p3.recordOutcome('anthropic', false, 2000);
  check('after 2 success + 1 failure: rate = 0.667', Math.abs(p3._successRate('anthropic') - 2/3) < 0.01, `got ${p3._successRate('anthropic')}`);
  p3.recordOutcome('anthropic', true, 1200);
  p3.recordOutcome('anthropic', true, 1100);
  check('after 4 success + 1 failure: rate = 0.8', Math.abs(p3._successRate('anthropic') - 0.8) < 0.01, `got ${p3._successRate('anthropic')}`);
  const stats = p3.getStats('anthropic');
  check('getStats returns 5 count', stats.count === 5);
  check('getStats returns 4 successes', stats.successes === 4);
  check('getStats returns 1 failure', stats.failures === 1);
  check('getStats records latency (sum of 1000+1500+2000+1200+1100 = 6800)', stats.totalLatencyMs === 6800, `got ${stats.totalLatencyMs}`);
  check('getStats computes average latency correctly', Math.abs(stats.totalLatencyMs / stats.count - 1360) < 1, `avg=${stats.totalLatencyMs / stats.count}`);

  // ── Test 8: pick() respects historical success ─────────────────────
  console.log('\n  ── Test 8: pick() uses historical success rate ──');
  const p4 = new ProviderParliament();
  // Make openai always-succeed and anthropic always-fail
  for (let i = 0; i < 10; i++) p4.recordOutcome('openai', true);
  for (let i = 0; i < 10; i++) p4.recordOutcome('anthropic', false);
  const pick = p4.pick('reason about this complex problem');
  check('openai ranks higher than anthropic after record', pick.provider === 'openai' || pick.candidates.indexOf('openai') < pick.candidates.indexOf('anthropic'), `pick=${pick.provider} candidates=${pick.candidates.join(',')}`);

  // ── Test 9: pick() avoids specified providers ──────────────────────
  console.log('\n  ── Test 9: pick() respects avoid list ──');
  const p5 = new ProviderParliament();
  const pickAvoid = p5.pick('general task', { avoid: ['anthropic'] });
  check('avoided provider not in candidates', !pickAvoid.candidates.includes('anthropic'), `candidates: ${pickAvoid.candidates.join(',')}`);

  // ── Test 10: listProviders + summary ───────────────────────────────
  console.log('\n  ── Test 10: listProviders + summary ──');
  const p6 = new ProviderParliament();
  const providers = p6.listProviders();
  check('listProviders returns array', Array.isArray(providers));
  check('each provider has family', providers.every(p => p.family));
  check('each provider has costTier', providers.every(p => typeof p.costTier === 'number'));
  check('each provider has successRate', providers.every(p => typeof p.successRate === 'number'));
  const summary = p6.summary();
  check('summary has providers', summary.providers.length > 0);
  check('summary has taskTypes', summary.taskTypes.length >= 6);
  check('summary has families', Object.keys(summary.families).length >= 10);

  // ── Summary ──────────────────────────────────────────────────────────
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
  console.log(`  \x1b[32m\x1b[1mPROVIDER PARLIAMENT: VALIDATED\x1b[0m`);
  console.log(`  Cross-family review enforced. Historical success tracked.`);
  console.log(`  Capability buckets for reasoning/code/speed/long/cheap/review/creative.\n`);
}

if (require.main === module) {
  run();
}
