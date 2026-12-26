'use strict';

/**
 * test-cross-review-gate.js
 * ═══════════════════════════════════════════════════════
 * Cross-provider review gate test suite.
 */

const { shouldReview, parseVerdict, runReview, severityUp, VERDICTS, THRESHOLDS } = require('../../lib/cross-review-gate');
const { ProviderParliament } = require('../../lib/provider-parliament');

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  \x1b[32m✓\x1b[0m  ${name}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m  ${name}${detail ? ' — ' + detail : ''}`); }
}

async function run() {
  console.log('\n  \x1b[36mCROSS-PROVIDER REVIEW GATE — Test Suite\x1b[0m\n');

  // ── Test 1: shouldReview — security-critical patterns ───────────────
  console.log('  ── Test 1: shouldReview flags security-critical paths ──');
  const r1 = shouldReview({ file: 'lib/auth/login.js', linesChanged: 5 });
  check('auth path triggers review', r1.shouldReview, `reason: ${r1.reason}`);
  check('auth path is at least medium severity', ['medium', 'high', 'critical'].includes(r1.severity), `severity=${r1.severity}`);

  const r2 = shouldReview({ file: 'lib/security/oauth.js' });
  check('security/ path triggers review', r2.shouldReview);

  const r3 = shouldReview({ file: '.env.production' });
  check('.env file triggers review', r3.shouldReview);

  const r4 = shouldReview({ file: 'package.json' });
  check('package.json triggers review', r4.shouldReview);

  const r5 = shouldReview({ file: 'db/migrations/20260816_add_users.sql' });
  check('migration file triggers review', r5.shouldReview);

  // ── Test 2: shouldReview — large change ─────────────────────────────
  console.log('\n  ── Test 2: shouldReview flags large changes ──');
  const r6 = shouldReview({ file: 'lib/normal/code.js', linesChanged: 100 });
  check('100-line change triggers review', r6.shouldReview);

  const r7 = shouldReview({ file: 'lib/normal/code.js', linesChanged: 50 });
  check('50-line change does NOT trigger review', !r7.shouldReview);

  // ── Test 3: shouldReview — many files ──────────────────────────────
  console.log('\n  ── Test 3: shouldReview flags many-file mutations ──');
  const r8 = shouldReview({ files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'] });
  check('5-file mutation triggers review', r8.shouldReview);

  const r9 = shouldReview({ files: ['a.js', 'b.js'] });
  check('2-file mutation does NOT trigger review', !r9.shouldReview);

  // ── Test 4: shouldReview — high diff ratio ─────────────────────────
  console.log('\n  ── Test 4: shouldReview flags high diff ratio ──');
  const r10 = shouldReview({ file: 'lib/normal/code.js', linesChanged: 80, totalLines: 100 });
  check('80% rewrite triggers review', r10.shouldReview, `reason: ${r10.reason}`);

  const r11 = shouldReview({ file: 'lib/normal/code.js', linesChanged: 20, totalLines: 100 });
  check('20% rewrite does NOT trigger review', !r11.shouldReview);

  // ── Test 5: shouldReview — ordinary change skipped ────────────────
  console.log('\n  ── Test 5: ordinary changes are NOT reviewed ──');
  const r12 = shouldReview({ file: 'lib/utils/helper.js', linesChanged: 10 });
  check('10-line non-critical change skipped', !r12.shouldReview);

  const r13 = shouldReview({ file: 'README.md', linesChanged: 5 });
  check('5-line README change skipped', !r13.shouldReview);

  const r14 = shouldReview({});
  check('empty mutation skipped', !r14.shouldReview);

  // ── Test 6: parseVerdict — common patterns ────────────────────────
  console.log('\n  ── Test 6: parseVerdict maps common patterns ──');
  check('"LGTM, looks good" → APPROVE', parseVerdict('LGTM, looks good to me').verdict === VERDICTS.APPROVE);
  check('"Approved, ship it" → APPROVE', parseVerdict('Approved, ship it').verdict === VERDICTS.APPROVE);
  check('"This is broken" → REJECT', parseVerdict('This is broken, fix the auth').verdict === VERDICTS.REJECT);
  check('"I disagree with this" → REJECT', parseVerdict('I disagree with this approach').verdict === VERDICTS.REJECT);
  check('"ESCALATE: needs human" → ESCALATE', parseVerdict('ESCALATE: needs human').verdict === VERDICTS.ESCALATE);
  check('"uncertain, consult" → ESCALATE', parseVerdict('I am uncertain, please consult a human').verdict === VERDICTS.ESCALATE);
  check('empty response → ESCALATE', parseVerdict('').verdict === VERDICTS.ESCALATE);
  check('"approve but with a nit" → APPROVE (no reject keywords)', parseVerdict('approve but with a small nit').verdict === VERDICTS.APPROVE);

  // ── Test 7: severityUp ────────────────────────────────────────────
  console.log('\n  ── Test 7: severityUp monotonicity ──');
  check('low → medium', severityUp('low', 'medium') === 'medium');
  check('medium → high', severityUp('medium', 'high') === 'high');
  check('high → critical', severityUp('high', 'critical') === 'critical');
  check('low → critical jumps', severityUp('low', 'critical') === 'critical');
  check('critical → low stays critical (no downgrade)', severityUp('critical', 'low') === 'critical');

  // ── Test 8: pickReviewer — uses Parliament ────────────────────────
  console.log('\n  ── Test 8: pickReviewer cross-family ──');
  process.env.ANTHROPIC_API_KEY = 'test';
  process.env.OPENAI_API_KEY = 'test';
  process.env.GEMINI_API_KEY = 'test';
  process.env.KIMI_API_KEY = 'test';
  const reviewer1 = require('../../lib/cross-review-gate').pickReviewer({ executor: 'anthropic' });
  check('reviewer for anthropic is cross-family', reviewer1 && ['openai', 'gemini', 'kimi', 'minimax'].includes(reviewer1), `got ${reviewer1}`);

  // ── Test 9: runReview — error cases (async) ─────────────────────
  console.log('\n  ── Test 9: runReview error handling ──');
  const rErr1 = await runReview({ executor: 'anthropic', reviewer: null, mutation: 'test' });
  check('null reviewer → ESCALATE', rErr1.verdict === VERDICTS.ESCALATE);
  const rErr2 = await runReview({ executor: 'anthropic', reviewer: 'openai', mutation: 'test', llm: null });
  check('null LLM → ESCALATE', rErr2.verdict === VERDICTS.ESCALATE);

  const approveLlm = { complete: async () => 'APPROVE: looks good' };
  const rErr3 = await runReview({ executor: 'anthropic', reviewer: 'openai', mutation: 'fix typo', llm: approveLlm });
  check('LLM returns APPROVE → verdict=approve', rErr3.verdict === VERDICTS.APPROVE);
  check('approve review has provider', rErr3.provider === 'openai');
  check('approve review has duration', rErr3.durationMs >= 0);

  const rejectLlm = { complete: async () => 'REJECT: this breaks the auth flow' };
  const rErr4 = await runReview({ executor: 'anthropic', reviewer: 'gemini', mutation: 'removed auth check', llm: rejectLlm });
  check('LLM returns REJECT → verdict=reject', rErr4.verdict === VERDICTS.REJECT);

  const throwLlm = { complete: async () => { throw new Error('network down'); } };
  const rErr5 = await runReview({ executor: 'anthropic', reviewer: 'kimi', mutation: 'test', llm: throwLlm });
  check('LLM throws → ESCALATE', rErr5.verdict === VERDICTS.ESCALATE);
  check('LLM throws → feedback mentions error', rErr5.feedback.includes('network down'), `feedback: ${rErr5.feedback}`);

  // ── Summary ────────────────────────────────────────────────────────
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
  console.log(`  \x1b[32m\x1b[1mCROSS-PROVIDER REVIEW GATE: VALIDATED\x1b[0m`);
  console.log(`  Significance heuristic + cross-family routing + verdict parsing all working.\n`);
}

if (require.main === module) {
  run().catch(e => { console.error('FATAL:', e); process.exit(2); });
}
