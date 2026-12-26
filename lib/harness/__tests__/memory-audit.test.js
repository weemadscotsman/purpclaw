'use strict';

const {
  createAuditRecord,
  recordToolCall,
  recordVerification,
  recordError,
  finalizeAudit,
  findLastSuccessfulStep,
  buildResumeContext,
  listAuditRecords,
  getNextSubtaskIndex,
} = require('../memory-audit');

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

console.log('\n[memory-audit] running smoke tests...\n');

// ── createAuditRecord ────────────────────────────────────────────────────────

test('creates a valid audit record', () => {
  const task = { taskId: 'tsk_test', goal: 'fix the bug', preferredHarness: 'codex' };
  const job  = { id: 'harness_abc', goal: 'fix the bug', startedAt: new Date().toISOString(), plan: [] };
  const record = createAuditRecord(task, job);
  assert(record.auditId.startsWith('aud_'), 'should have auditId');
  assert(record.taskId === 'tsk_test', 'should carry taskId');
  assert(record.goal === 'fix the bug', 'should carry goal');
  assert(record.status === 'running', 'initial status should be running');
  assert(record.lineage.parentAuditId === null, 'no parent by default');
});

test('carries lineage from task', () => {
  const task = { goal: 'retry', parentAuditId: 'aud_123', retryCount: 2, rootTaskId: 'tsk_root' };
  const job  = { id: 'harness_x', goal: 'retry', startedAt: new Date().toISOString(), plan: [] };
  const record = createAuditRecord(task, job);
  assert(record.lineage.parentAuditId === 'aud_123', 'should carry parentAuditId');
  assert(record.lineage.retryCount === 2, 'should carry retryCount');
  assert(record.lineage.rootTaskId === 'tsk_root', 'should carry rootTaskId');
});

// ── recordToolCall ───────────────────────────────────────────────────────────

test('recordToolCall adds to toolCalls array', () => {
  const record = createAuditRecord({ goal: 'test' }, { id: 'h1', startedAt: new Date().toISOString(), plan: [] });
  recordToolCall(record, { tool: 'Read', args: { path: 'src/app.js' }, startedAt: new Date().toISOString(), durationMs: 50, ok: true });
  assert(record.toolCalls.length === 1, 'should have 1 tool call');
  assert(record.toolCalls[0].tool === 'Read', 'tool name recorded');
  assert(record.filesRead.includes('src/app.js'), 'file added to filesRead');
});

test('recordToolCall handles error', () => {
  const record = createAuditRecord({ goal: 'test' }, { id: 'h1', startedAt: new Date().toISOString(), plan: [] });
  recordToolCall(record, { tool: 'Write', args: { path: 'x.txt' }, startedAt: new Date().toISOString(), durationMs: 10, ok: false, error: 'permission denied' });
  assert(record.toolCalls[0].ok === false, 'should record failure');
  assert(record.toolCalls[0].error === 'permission denied', 'should record error message');
});

test('recordToolCall deduplicates filesRead', () => {
  const record = createAuditRecord({ goal: 'test' }, { id: 'h1', startedAt: new Date().toISOString(), plan: [] });
  recordToolCall(record, { tool: 'Read', args: { path: 'a.js' }, startedAt: new Date().toISOString(), durationMs: 10, ok: true });
  recordToolCall(record, { tool: 'Read', args: { path: 'a.js' }, startedAt: new Date().toISOString(), durationMs: 10, ok: true });
  assert(record.filesRead.length === 1, 'should not duplicate filesRead');
});

// ── recordVerification ───────────────────────────────────────────────────────

test('recordVerification stores gate results', () => {
  const record = createAuditRecord({ goal: 'test' }, { id: 'h1', startedAt: new Date().toISOString(), plan: [] });
  const vResult = { ok: false, passedGates: ['test'], failedGates: ['build'], skippedGates: ['lint'], totalDurationMs: 500, results: [] };
  recordVerification(record, vResult);
  assert(record.verification.ok === false, 'should store ok=false');
  assert(record.verification.passedGates[0] === 'test', 'should store passed gates');
  assert(record.verification.failedGates[0] === 'build', 'should store failed gates');
});

// ── recordError ─────────────────────────────────────────────────────────────

test('recordError appends to errors array', () => {
  const record = createAuditRecord({ goal: 'test' }, { id: 'h1', startedAt: new Date().toISOString(), plan: [] });
  recordError(record, { message: 'oops', stage: 'planning' });
  assert(record.errors.length === 1, 'should have 1 error');
  assert(record.errors[0].message === 'oops', 'should record message');
  assert(record.errors[0].stage === 'planning', 'should record stage');
});

// ── findLastSuccessfulStep ──────────────────────────────────────────────────

test('findLastSuccessfulStep returns null when none accepted', () => {
  const task = { goal: 'test' };
  const job  = { id: 'h1', startedAt: new Date().toISOString(), plan: [{ state: 'pending' }, { state: 'pending' }] };
  const record = createAuditRecord(task, job);
  assert(findLastSuccessfulStep(record) === null, 'should be null when no success');
});

test('findLastSuccessfulStep finds last accepted', () => {
  const task = { goal: 'test' };
  const job  = { id: 'h1', startedAt: new Date().toISOString(), plan: [
    { description: 'step 1', state: 'accepted' },
    { description: 'step 2', state: 'pending' },
    { description: 'step 3', state: 'accepted' },
  ]};
  const record = createAuditRecord(task, job);
  const resume = findLastSuccessfulStep(record);
  assert(resume !== null, 'should find a step');
  assert(resume.subtaskIndex === 2, 'should return last accepted index');
  assert(resume.description === 'step 3', 'should return correct description');
});

// ── getNextSubtaskIndex ─────────────────────────────────────────────────────

test('getNextSubtaskIndex skips completed', () => {
  const task = { goal: 'test' };
  const job  = { id: 'h1', startedAt: new Date().toISOString(), plan: [
    { state: 'accepted' },
    { state: 'accepted' },
    { state: 'pending' },
    { state: 'pending' },
  ]};
  const record = createAuditRecord(task, job);
  assert(getNextSubtaskIndex(record) === 2, 'should skip first 2 completed');
});

test('getNextSubtaskIndex returns length when all done', () => {
  const task = { goal: 'test' };
  const job  = { id: 'h1', startedAt: new Date().toISOString(), plan: [
    { state: 'accepted' }, { state: 'accepted' },
  ]};
  const record = createAuditRecord(task, job);
  assert(getNextSubtaskIndex(record) === 2, 'should return length when all done');
});

// ── finalizeAudit ───────────────────────────────────────────────────────────

test('finalizeAudit sets status, endedAt, duration', () => {
  const task = { goal: 'test' };
  const job  = { id: 'h1', startedAt: new Date().toISOString(), plan: [] };
  const record = createAuditRecord(task, job);
  finalizeAudit(record, 'passed', job);
  assert(record.status === 'passed', 'should set status');
  assert(record.endedAt !== null, 'should set endedAt');
  assert(record.totalDurationMs >= 0, 'should set duration');
  assert(record.resumeFrom === null, 'should have no resume point for passed job');
});

// ── buildResumeContext ───────────────────────────────────────────────────────

test('buildResumeContext renders completed subtasks correctly', () => {
  const task = { goal: 'test' };
  const job  = { id: 'h1', startedAt: new Date().toISOString(), plan: [
    { description: 'do thing one', state: 'accepted', verdict: 'ACCEPTED', verdictReason: 'done' },
    { description: 'do thing two', state: 'pending' },
  ]};
  const record = createAuditRecord(task, job);
  const ctx = buildResumeContext(record);
  assert(ctx.includes('✅'), 'should include check emoji for accepted');
  assert(ctx.includes('⏳'), 'should include hourglass for pending');
  assert(ctx.includes('do thing one'), 'should include description');
});

// ── listAuditRecords ────────────────────────────────────────────────────────

test('listAuditRecords returns array', () => {
  const records = listAuditRecords(5);
  assert(Array.isArray(records), 'should return array');
});

console.log(`\n[memory-audit] ${passed} passed, ${failed} failed\n`);

if (failed > 0) {
  process.exit(1);
} else {
  console.log('All memory-audit smoke tests passed.\n');
}
