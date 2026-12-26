'use strict';

/**
 * lib/__tests__/accuracy-fish-pipeline/verdict.test.js
 * Tests for the Accuracy Fish verdict/audit pipeline.
 *
 * Companion to lib/__tests__/accuracy-fish/claim_extractor.test.js.
 * That test covers the claim extractor (lib/accuracy-fish.js);
 * this test covers the verdict pipeline (lib/accuracy-fish-pipeline.js).
 */

const path  = require('path');
const pipeline = require(path.resolve(__dirname, '../../accuracy-fish-pipeline'));

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.log(`  ✗ ${name}`);
    console.log(`    ${e.message}`);
    process.exitCode = 1;
  }
}

function assertEqual(actual, expected, msg = '') {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}

function assertTrue(value, msg = '') {
  if (!value) throw new Error(msg || 'Expected truthy');
}

function assertFalse(value, msg = '') {
  if (value) throw new Error(msg || 'Expected falsy');
}

console.log('\naccuracy-fish-pipeline tests\n');

// ── Verdict constants ──

test('exports all 6 verdict constants', () => {
  const expected = ['WET_NOD','GENTLE_SLAP','HARD_SLAP','RED_SLAP','TANK_MODE','RELEASE'];
  for (const v of expected) {
    assertTrue(pipeline.VERDICT[v], `missing VERDICT.${v}`);
  }
});

test('VERDICT_ORDER ends with TANK_MODE (most severe)', () => {
  assertEqual(pipeline.VERDICT_ORDER[pipeline.VERDICT_ORDER.length - 1], 'TANK_MODE');
});

// ── audit() basics ──

test('audit returns releaseReady=true on empty input', () => {
  const a = pipeline.audit('');
  assertTrue(a.releaseReady);
  assertEqual(a.overallVerdict, 'RELEASE');
  assertEqual(a.claims.length, 0);
});

test('audit returns releaseReady=true on no claims', () => {
  const a = pipeline.audit('hi there how are you doing today');
  assertTrue(a.releaseReady);
});

test('audit on "production-ready" without evidence → HARD_SLAP', () => {
  // Per donor behavior: production-ready is a quality/readiness claim, NOT
  // security/absolute/universal — so it gets HARD_SLAP (require proof), not
  // RED_SLAP (which is reserved for high-risk unsupported overclaim).
  const a = pipeline.audit('The API is production-ready.');
  assertFalse(a.releaseReady);
  assertEqual(a.overallVerdict, 'HARD_SLAP');
  assertTrue(a.slapLog.length >= 1);
});

test('audit on "secure" without evidence → RED_SLAP', () => {
  const a = pipeline.audit('The system is fully secure and protected.');
  assertEqual(a.overallVerdict, 'RED_SLAP');
});

test('audit on "all/every" without evidence → HARD_SLAP', () => {
  const a = pipeline.audit('All tests pass and every endpoint works.');
  assertFalse(a.releaseReady);
  assertTrue(['RED_SLAP','HARD_SLAP','TANK_MODE'].includes(a.overallVerdict));
});

test('audit on "tested" with test evidence → WET_NOD or RELEASE', () => {
  const a = pipeline.audit('The system is fully tested.', {
    evidence: { tests: [{ name: 'smoke', passed: true }] },
  });
  assertTrue(a.releaseReady, `expected releaseReady=true, got overall=${a.overallVerdict}`);
});

// ── Evidence matching ──

test('matchEvidence returns empty on null context', () => {
  // When evidenceCtx is null/missing, matchEvidence short-circuits to empty
  // matched+needed. The verdict engine still flags the claim via its default
  // no-evidence branch in assignVerdict — see the "tested without evidence"
  // test below.
  const claim = { text: 'test claim', type: 'general' };
  const r = pipeline.matchEvidence(claim, null);
  assertEqual(r.matched.length, 0);
  assertEqual(r.needed.length, 0);

  // But the verdict engine still slaps unsupported claims:
  const a = pipeline.audit('All tests pass and every endpoint works.', { evidence: null });
  assertFalse(a.releaseReady);
});

test('matchEvidence matches test pass', () => {
  const claim = { text: 'tests pass', type: 'quality' };
  const r = pipeline.matchEvidence(claim, { tests: [{ name: 't1', passed: true }] });
  assertTrue(r.matched.some(m => m.type === 'test'));
});

test('matchEvidence matches command exit code 0', () => {
  const claim = { text: 'system is running', type: 'state' };
  const r = pipeline.matchEvidence(claim, { commands: [{ cmd: 'curl localhost', exitCode: 0, output: '200' }] });
  assertTrue(r.matched.some(m => m.type === 'command'));
});

// ── assignVerdict ──

test('assignVerdict on RED_SLAP condition returns RED_SLAP', () => {
  const claim = { text: 'guaranteed 100% secure', type: 'absolute', subtype: 'security' };
  const ev = { matched: [], needed: ['proof'] };
  const v = pipeline.assignVerdict(claim, ev);
  assertEqual(v.verdict, 'RED_SLAP');
});

test('assignVerdict on hedged claim stays light', () => {
  const claim = { text: 'might be faster by 10%', type: 'metric', certainty: 'speculative' };
  const ev = { matched: [], needed: [] };
  const v = pipeline.assignVerdict(claim, ev);
  // hedged claims should not be RED_SLAP
  assertTrue(['HARD_SLAP','GENTLE_SLAP','WET_NOD'].includes(v.verdict), `got ${v.verdict}`);
});

// ── aggregateVerdict ──

test('aggregateVerdict empty → RELEASE', () => {
  assertEqual(pipeline.aggregateVerdict([]).overall, 'RELEASE');
});

test('aggregateVerdict picks worst verdict', () => {
  const claims = [
    { verdict: 'WET_NOD' },
    { verdict: 'RED_SLAP' },
    { verdict: 'HARD_SLAP' },
  ];
  assertEqual(pipeline.aggregateVerdict(claims).overall, 'RED_SLAP');
});

// ── normalizeCertainty ──

test('normalizeCertainty maps verdicts to certainty levels', () => {
  assertEqual(pipeline.normalizeCertainty('WET_NOD'), 'Proven');
  assertEqual(pipeline.normalizeCertainty('RED_SLAP'), 'Unsupported');
  assertEqual(pipeline.normalizeCertainty('TANK_MODE'), 'Unsupported');
  assertEqual(pipeline.normalizeCertainty('HARD_SLAP'), 'Speculative');
  assertEqual(pipeline.normalizeCertainty('GENTLE_SLAP'), 'Inferred');
  assertEqual(pipeline.normalizeCertainty('RELEASE'), 'Proven');
});

// ── routeCorrection ──

test('routeCorrection returns RELEASE when releaseReady', () => {
  const a = pipeline.audit('hello world casual conversation', { evidence: {} });
  const fix = pipeline.routeCorrection(a);
  assertEqual(fix.action, 'RELEASE');
  assertEqual(fix.corrections.length, 0);
});

test('routeCorrection returns CRITICAL for RED_SLAPs', () => {
  const a = pipeline.audit('The system is fully secure and production-ready.');
  const fix = pipeline.routeCorrection(a);
  assertEqual(fix.action, 'CORRECT');
  assertEqual(fix.severity, 'CRITICAL');
  assertTrue(fix.instructions.length >= 1);
  assertTrue(fix.slapCount >= 1);
});

// ── runFishGate ──

test('runFishGate returns ok=false on unsupported claims', () => {
  const g = pipeline.runFishGate('This is guaranteed 100% secure and production-ready.');
  assertFalse(g.ok);
  assertEqual(g.gate, 'fish-claim-integrity');
  assertTrue(g.output.includes('🐟'));
});

test('runFishGate returns ok=true on casual text', () => {
  const g = pipeline.runFishGate('hey how is it going today friend');
  assertTrue(g.ok);
});

// ── audit() flags claims correctly ──

test('audit sets flagged=true on unsupported claims', () => {
  const a = pipeline.audit('The system is fully secure.');
  const flagged = a.claims.filter(c => c.flagged);
  assertTrue(flagged.length >= 1);
  for (const c of flagged) {
    assertTrue(c.verdict !== 'WET_NOD' && c.verdict !== 'RELEASE');
  }
});

test('audit sets flagged=false on evidenced claims', () => {
  const a = pipeline.audit('The tests pass.', {
    evidence: { tests: [{ name: 't1', passed: true }] },
  });
  const claims = a.claims;
  if (claims.length > 0) {
    const unflagged = claims.filter(c => !c.flagged);
    assertTrue(unflagged.length >= 1, 'expected at least one unflagged claim with evidence');
  }
});

// ── SELF_AUDIT_PROMPT ──

test('SELF_AUDIT_PROMPT mentions all verdict levels', () => {
  const p = pipeline.SELF_AUDIT_PROMPT;
  for (const v of ['WET_NOD', 'GENTLE_SLAP', 'HARD_SLAP', 'RED_SLAP', 'TANK_MODE', 'RELEASE']) {
    assertTrue(p.includes(v), `SELF_AUDIT_PROMPT missing ${v}`);
  }
});

// ── Display formatter ──

test('formatFishForDisplay produces readable output', () => {
  const a = pipeline.audit('The system is fully secure and production-ready.');
  const out = pipeline.formatFishForDisplay(a);
  assertTrue(out.includes('🐟'));
  assertTrue(out.includes('PURPCLAW'));
  assertTrue(out.includes('RED_SLAP') || out.includes('HARD_SLAP'));
});

// ── Evidence-acquisition hook (future-facing) ──

test('audit accepts claims parameter to skip extraction', () => {
  const preExtracted = [{
    id: 'c1', text: 'tests pass', type: 'quality', certainty: 'asserted', flagged: false,
  }];
  const a = pipeline.audit('', { claims: preExtracted, evidence: { tests: [{ name: 't1', passed: true }] } });
  assertEqual(a.claims.length, 1);
  assertEqual(a.claims[0].verdict, 'WET_NOD');
});

console.log('\nDone.\n');
