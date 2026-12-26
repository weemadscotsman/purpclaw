'use strict';

/**
 * test-skill-forge.js
 * ════════════════════════════════════════════════════════════════════
 * v0.5 self-improving-skill contract:
 *   - attachSkillSpec(id, { trigger, preconditions, steps })
 *   - recordOutcome(id, success)
 *   - getSuccessRate(id)
 *   - shouldValidate(id) / shouldRetire(id)
 *   - evaluateLifecycle(id)
 *
 * Tests use the real EVO_DIR. Each test seeds and cleans up its own
 * fixture file so the suite is hermetic.
 */

const fs   = require('fs');
const path = require('path');
const assert = require('assert');

const skillForge = require('../../lib/evolution/skill-forge');
const { EVO_DIR } = skillForge;

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log(`  \u2713 ${name}`); }
  catch (e) { fail++; console.log(`  \u2717 ${name}\n      ${e.message}`); }
}

function writeFixture(id, data) {
  fs.mkdirSync(EVO_DIR, { recursive: true });
  fs.writeFileSync(path.join(EVO_DIR, `${id}.json`), JSON.stringify(data, null, 2));
}

function readFixture(id) {
  return JSON.parse(fs.readFileSync(path.join(EVO_DIR, `${id}.json`), 'utf8'));
}

function rmFixture(id) {
  try { fs.unlinkSync(path.join(EVO_DIR, `${id}.json`)); } catch {}
}

console.log('\n  ── skill-forge v0.5 self-improving contract ───────────────────\n');

// ── attachSkillSpec ───────────────────────────────────────────────────────────
test('attachSkillSpec: attaches trigger + preconditions + steps', () => {
  const id = 'forge_test_attach';
  writeFixture(id, { kind: 'job_type', id, name: 'fixture', status: 'pending' });
  try {
    const r = skillForge.attachSkillSpec(id, {
      trigger: 'keyword: "wire up the payment"',
      preconditions: ['lib/payments/*.js exists', 'PORT 8001 free'],
      steps: ['check preconditions', 'create handler', 'register route', 'smoke-test'],
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.spec.trigger, 'keyword: "wire up the payment"');
    assert.strictEqual(r.spec.preconditions.length, 2);
    assert.strictEqual(r.spec.steps.length, 4);

    const stored = readFixture(id);
    assert.strictEqual(stored.trigger, 'keyword: "wire up the payment"');
    assert.ok(stored.specAttachedAt > 0, 'specAttachedAt should be set');
  } finally { rmFixture(id); }
});

test('attachSkillSpec: missing trigger returns error-trigger-required', () => {
  const id = 'forge_test_no_trigger';
  writeFixture(id, { id, status: 'pending' });
  try {
    const r = skillForge.attachSkillSpec(id, { preconditions: ['x'] });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'trigger-required');
  } finally { rmFixture(id); }
});

test('attachSkillSpec: unknown id returns error-not-found', () => {
  const r = skillForge.attachSkillSpec('forge_does_not_exist', { trigger: 'x' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'not-found');
});

test('attachSkillSpec: null spec returns error-spec-required', () => {
  const r = skillForge.attachSkillSpec('anything', null);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'spec-required');
});

// ── recordOutcome + getSuccessRate ────────────────────────────────────────────
test('recordOutcome: increments counts and computes successRate', () => {
  const id = 'forge_test_outcomes';
  writeFixture(id, { id, status: 'pending' });
  try {
    skillForge.recordOutcome(id, true);
    skillForge.recordOutcome(id, true);
    skillForge.recordOutcome(id, false);
    const r = skillForge.getSuccessRate(id);
    assert.strictEqual(r.invocationCount, 3);
    assert.strictEqual(r.successCount, 2);
    assert.ok(Math.abs(r.successRate - 2/3) < 1e-9, `expected 0.6667, got ${r.successRate}`);
    assert.strictEqual(r.lastOutcome, 'failure');
    assert.ok(r.lastInvokedAt > 0);
  } finally { rmFixture(id); }
});

test('recordOutcome: rejects non-boolean success', () => {
  const id = 'forge_test_bad_success';
  writeFixture(id, { id, status: 'pending' });
  try {
    const r = skillForge.recordOutcome(id, 'yes');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'success-must-be-boolean');
  } finally { rmFixture(id); }
});

test('recordOutcome: unknown id returns not-found', () => {
  const r = skillForge.recordOutcome('forge_does_not_exist', true);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'not-found');
});

test('getSuccessRate: returns null for unknown id', () => {
  assert.strictEqual(skillForge.getSuccessRate('forge_does_not_exist'), null);
});

// ── shouldValidate ────────────────────────────────────────────────────────────
test('shouldValidate: false before minInvocations reached', () => {
  const id = 'forge_test_validate_early';
  writeFixture(id, { id, status: 'pending', invocationCount: 3, successCount: 3, successRate: 1.0 });
  try {
    assert.strictEqual(skillForge.shouldValidate(id), false);
  } finally { rmFixture(id); }
});

test('shouldValidate: false when successRate below threshold', () => {
  const id = 'forge_test_validate_lowrate';
  writeFixture(id, { id, status: 'pending', invocationCount: 10, successCount: 7, successRate: 0.7 });
  try {
    assert.strictEqual(skillForge.shouldValidate(id), false);
  } finally { rmFixture(id); }
});

test('shouldValidate: true when >=5 invocations AND successRate >= 0.8', () => {
  const id = 'forge_test_validate_hit';
  writeFixture(id, { id, status: 'pending', invocationCount: 6, successCount: 5, successRate: 5/6 });
  try {
    assert.strictEqual(skillForge.shouldValidate(id), true);
  } finally { rmFixture(id); }
});

// ── shouldRetire ──────────────────────────────────────────────────────────────
test('shouldRetire: false before minInvocations reached', () => {
  const id = 'forge_test_retire_early';
  writeFixture(id, { id, status: 'pending', invocationCount: 5, successCount: 0, successRate: 0.0 });
  try {
    assert.strictEqual(skillForge.shouldRetire(id), false);
  } finally { rmFixture(id); }
});

test('shouldRetire: false when successRate above floor', () => {
  const id = 'forge_test_retire_highrate';
  writeFixture(id, { id, status: 'pending', invocationCount: 20, successCount: 15, successRate: 0.75 });
  try {
    assert.strictEqual(skillForge.shouldRetire(id), false);
  } finally { rmFixture(id); }
});

test('shouldRetire: true when >=10 invocations AND successRate <= 0.3', () => {
  const id = 'forge_test_retire_hit';
  writeFixture(id, { id, status: 'pending', invocationCount: 10, successCount: 3, successRate: 0.3 });
  try {
    assert.strictEqual(skillForge.shouldRetire(id), true);
  } finally { rmFixture(id); }
});

// ── evaluateLifecycle ─────────────────────────────────────────────────────────
test('evaluateLifecycle: auto-validates a high-success skill', () => {
  const id = 'forge_test_lifecycle_validate';
  writeFixture(id, { id, status: 'pending', invocationCount: 7, successCount: 7, successRate: 1.0 });
  try {
    const r = skillForge.evaluateLifecycle(id);
    assert.strictEqual(r.action, 'validated');
    const stored = readFixture(id);
    assert.strictEqual(stored.status, 'validated');
    assert.match(stored.statusNote || '', /auto-promoted/);
  } finally { rmFixture(id); }
});

test('evaluateLifecycle: auto-retires a low-success skill', () => {
  const id = 'forge_test_lifecycle_retire';
  writeFixture(id, { id, status: 'pending', invocationCount: 12, successCount: 2, successRate: 2/12 });
  try {
    const r = skillForge.evaluateLifecycle(id);
    assert.strictEqual(r.action, 'retired');
    const stored = readFixture(id);
    assert.strictEqual(stored.status, 'retired');
    assert.match(stored.statusNote || '', /auto-retired/);
  } finally { rmFixture(id); }
});

test('evaluateLifecycle: noop when neither threshold is met', () => {
  const id = 'forge_test_lifecycle_noop';
  writeFixture(id, { id, status: 'pending', invocationCount: 3, successCount: 2, successRate: 2/3 });
  try {
    const r = skillForge.evaluateLifecycle(id);
    assert.strictEqual(r.action, 'noop');
    const stored = readFixture(id);
    assert.strictEqual(stored.status, 'pending');
  } finally { rmFixture(id); }
});

// ── backward compatibility ────────────────────────────────────────────────────
test('backward-compat: getForged still works on pre-spec proposals', () => {
  const id = 'forge_test_legacy';
  writeFixture(id, { kind: 'job_type', id, name: 'legacy', status: 'pending' });
  try {
    const item = skillForge.getForged(id);
    assert.ok(item);
    assert.strictEqual(item.name, 'legacy');
    assert.strictEqual(item.successRate, undefined, 'pre-spec items should not have successRate');
    const r = skillForge.getSuccessRate(id);
    assert.strictEqual(r.invocationCount, 0);
    assert.strictEqual(r.successRate, 0);
  } finally { rmFixture(id); }
});

test('backward-compat: listForged still works', () => {
  const id = 'forge_test_list_compat';
  writeFixture(id, { id, status: 'pending' });
  try {
    const list = skillForge.listForged();
    assert.ok(Array.isArray(list));
    assert.ok(list.some(x => x.id === id), 'should include our fixture');
  } finally { rmFixture(id); }
});

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
