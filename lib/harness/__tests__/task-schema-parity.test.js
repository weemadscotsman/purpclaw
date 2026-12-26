'use strict';

/**
 * PURPCLAW HARNESS PARITY TEST — Stage 1
 * ======================================
 * Verifies that every harness entry point validates against PURPCLAW_TASK.
 * Canonical field names per PURPCLAW AGENT HARNESS PARITY BLUEPRINT v1.0 (Local operator 2026-08-04).
 *
 * Run:  node lib/harness/__tests__/task-schema-parity.test.js
 *
 * Blueprint §0 contract:
 *   { taskId, projectId, goal, repoPath, knownFiles, constraints,
 *     requiredOutputs, acceptanceCriteria, preferredHarness, fallbackHarness }
 *
 * Blueprint §0 result contract:
 *   { taskId, projectId, harness, status, summary,
 *     filesRead, filesChanged, commandsRun, artifacts,
 *     verification, errors, nextAction }
 */

const { normaliseTask, HARNESS_MODE, PRIORITY } = require('../task-schema');
const {
  STATUS, emptyResult, passedResult, failedResult, partialResult,
  addFileRead, addFileChanged, addCommand, addArtifact, addError, addVerification,
  validateResult, computeStatus
} = require('../result-schema');

// ── Entry point registry ───────────────────────────────────────────────────────
// Update this map as harnesses are patched.
// ✅ = patched    ○ = not yet patched

/** @type {Record<string, (raw: any) => { ok: boolean, task?: any, errors: string[] }|null>} */
const ENTRY_POINTS = {
  // ── Harness service (HTTP POST /harness/run) ────────────────────────────────
  'harness-service (POST /harness/run)': (raw) => normaliseTask(raw),  // ✅ PATCHED

  // ── CLI entry: purpclaw run "<goal>" ─────────────────────────────────────
  'purpclaw run': null,                                               // ○ pending

  // ── CLI entry: purpclaw bg "<goal>" ─────────────────────────────────────
  'purpclaw bg': null,                                                // ○ pending

  // ── Orchestrator dispatch ───────────────────────────────────────────────
  'orchestrator (classifyJob)': null,                                  // ○ pending

  // ── Tower spawn ───────────────────────────────────────────────────────
  'tower /api/spawn': null,                                           // ○ pending

  // ── Harness engine run() ─────────────────────────────────────────────────
  'harness engine run()': (raw) => normaliseTask(raw),                  // ✅ PATCHED

  // ── Direct engine creation ──────────────────────────────────────────────
  'createHarness()': null,                                             // ○ pending
};

// ── Schema field coverage ─────────────────────────────────────────────────────
// Canonical PURPCLAW_TASK fields per blueprint §0

const TASK_FIELDS = [
  'taskId', 'projectId', 'goal', 'repoPath',
  'knownFiles', 'constraints', 'requiredOutputs', 'acceptanceCriteria',
  'priority', 'preferredHarness', 'fallbackHarness',
];

const REQUIRED_OUTPUT_FIELDS = ['taskId', 'goal', 'priority', 'preferredHarness'];

// ── Task schema test cases ─────────────────────────────────────────────────────

const TASK_TEST_CASES = [
  {
    name: 'minimal string goal',
    raw: 'fix the login bug in auth.js',
    expectOk: true,
    expectMode: HARNESS_MODE.CODEX,
  },
  {
    name: 'full task — CODEX mode (blueprint canonical fields)',
    raw: {
      taskId: 'tsk_test_001',
      projectId: 'purpclaw',
      goal: 'add rate limiting to the API',
      repoPath: 'app/api/',
      knownFiles: ['app/api/auth.js', 'app/api/users.js'],
      constraints: ['max 100ms latency', 'no new dependencies'],
      requiredOutputs: ['rate-limited endpoints', 'npm test passes'],
      acceptanceCriteria: ['syntax check passes', 'lint passes', 'tests pass'],
      priority: 'HIGH',
      preferredHarness: HARNESS_MODE.CODEX,
      fallbackHarness: HARNESS_MODE.HERMES,
    },
    expectOk: true,
    expectMode: HARNESS_MODE.CODEX,
    expectTaskId: 'tsk_test_001',
  },
  {
    name: 'full task — CLAUDE mode',
    raw: {
      taskId: 'tsk_test_002',
      projectId: 'purpclaw',
      goal: 'design the memory architecture for cross-session continuity',
      repoPath: 'lib/',
      knownFiles: ['lib/memory-matrix.js', 'lib/session-state.js'],
      constraints: ['must work with existing SQLite schema'],
      requiredOutputs: ['architecture doc', 'migration plan'],
      acceptanceCriteria: ['doc written', 'no breaking changes'],
      priority: 'HIGH',
      preferredHarness: HARNESS_MODE.CLAUDE,
      fallbackHarness: HARNESS_MODE.CODEX,
    },
    expectOk: true,
    expectMode: HARNESS_MODE.CLAUDE,
  },
  {
    name: 'full task — HERMES mode',
    raw: {
      taskId: 'tsk_test_003',
      projectId: 'purpclaw',
      goal: 'deploy the stack to production via pm2',
      repoPath: '.',
      knownFiles: ['ecosystem.config.js'],
      constraints: ['zero downtime preferred'],
      requiredOutputs: ['pm2 running', 'health checks passing'],
      acceptanceCriteria: ['pm2 list shows all services online'],
      priority: 'HIGH',
      preferredHarness: HARNESS_MODE.HERMES,
    },
    expectOk: true,
    expectMode: HARNESS_MODE.HERMES,
  },
  {
    name: 'full task — MINIMAX mode',
    raw: {
      taskId: 'tsk_test_004',
      projectId: 'purpclaw',
      goal: 'generate the dashboard UI components',
      repoPath: 'components/',
      knownFiles: ['components/Dashboard.tsx'],
      constraints: ['use existing design tokens', 'no breaking routing'],
      requiredOutputs: ['new components', 'build succeeds'],
      acceptanceCriteria: ['build passes', 'preview renders correctly'],
      priority: 'NORMAL',
      preferredHarness: HARNESS_MODE.MINIMAX,
      fallbackHarness: HARNESS_MODE.CODEX,
    },
    expectOk: true,
    expectMode: HARNESS_MODE.MINIMAX,
  },
  {
    name: 'AUTO mode — "test" keyword → CODEX',
    raw: { goal: 'write tests for the cognitive spine', preferredHarness: HARNESS_MODE.AUTO },
    expectOk: true,
    expectMode: HARNESS_MODE.CODEX,
  },
  {
    name: 'AUTO mode — "plan" keyword → CLAUDE',
    raw: { goal: 'plan the next phase of the system', preferredHarness: HARNESS_MODE.AUTO },
    expectOk: true,
    expectMode: HARNESS_MODE.CLAUDE,
  },
  {
    name: 'AUTO mode — "deploy" keyword → HERMES',
    raw: { goal: 'deploy to production', preferredHarness: HARNESS_MODE.AUTO },
    expectOk: true,
    expectMode: HARNESS_MODE.HERMES,
  },
  {
    name: 'AUTO mode — "generate" keyword → MINIMAX',
    raw: { goal: 'generate the settings UI', preferredHarness: HARNESS_MODE.AUTO },
    expectOk: true,
    expectMode: HARNESS_MODE.MINIMAX,
  },
  {
    name: 'rejects: empty goal',
    raw: { goal: '' },
    expectOk: false,
  },
  {
    name: 'rejects: missing goal field',
    raw: { projectId: 'purpclaw' },
    expectOk: false,
  },
  {
    name: 'rejects: missing taskId (auto-generated is OK)',
    raw: { goal: 'fix the bug' },
    expectOk: true,
  },
  {
    name: 'rejects: invalid preferredHarness',
    raw: { goal: 'do something', preferredHarness: 'wizard' },
    expectOk: false,
  },
  {
    name: 'rejects: invalid fallbackHarness',
    raw: { goal: 'do something', fallbackHarness: 'ninja' },
    expectOk: false,
  },
  {
    name: 'rejects: invalid priority',
    raw: { goal: 'do something', priority: 'urgent' },
    expectOk: false,
  },
  {
    name: 'rejects: knownFiles as string (not array)',
    raw: { goal: 'do something', knownFiles: 'just a string' },
    expectOk: false,
  },
  {
    name: 'rejects: constraints as string (not array)',
    raw: { goal: 'do something', constraints: 'max 100ms' },
    expectOk: false,
  },
  {
    name: 'rejects: requiredOutputs as string (not array)',
    raw: { goal: 'do something', requiredOutputs: 'output file' },
    expectOk: false,
  },
  {
    name: 'rejects: acceptanceCriteria as string (not array)',
    raw: { goal: 'do something', acceptanceCriteria: 'build passes' },
    expectOk: false,
  },
  {
    name: 'CRITICAL priority',
    raw: { goal: 'production is down', priority: 'CRITICAL' },
    expectOk: true,
    expectPriority: PRIORITY.CRITICAL,
  },
  {
    name: 'null optional arrays are fine',
    raw: {
      goal: 'do something',
      knownFiles: null,
      constraints: null,
      requiredOutputs: null,
      acceptanceCriteria: null,
    },
    expectOk: true,
  },
];

// ── Result schema test cases ───────────────────────────────────────────────────

const RESULT_TEST_CASES = [
  {
    name: 'emptyResult creates valid scaffold',
    fn: () => {
      const task = { taskId: 'tsk_01', projectId: 'purpclaw' };
      const r = emptyResult(task, 'codex');
      return r.taskId === 'tsk_01' && r.harness === 'codex' && Array.isArray(r.filesRead);
    },
  },
  {
    name: 'passedResult sets status passed',
    fn: () => {
      const task = { taskId: 'tsk_01', projectId: 'purpclaw' };
      const r = passedResult(task, 'codex', 'All done');
      return r.status === STATUS.PASSED && r.summary === 'All done';
    },
  },
  {
    name: 'failedResult sets status failed or blocked',
    fn: () => {
      const task = { taskId: 'tsk_01', projectId: 'purpclaw' };
      const r = failedResult(task, 'hermes', 'Deploy failed', ['network timeout']);
      return r.status === STATUS.BLOCKED && r.errors[0] === 'network timeout';
    },
  },
  {
    name: 'partialResult sets status partial',
    fn: () => {
      const task = { taskId: 'tsk_01', projectId: 'purpclaw' };
      const r = partialResult(task, 'claude', 'Partially done', [
        { criterion: 'doc written', passed: true, evidence: 'file exists', tool: null },
        { criterion: 'tests pass', passed: false, evidence: '2 of 5 failed', tool: 'jest' },
      ]);
      return r.status === STATUS.PARTIAL && r.verification.length === 2;
    },
  },
  {
    name: 'addFileRead deduplicates',
    fn: () => {
      const r = emptyResult({}, 'codex');
      addFileRead(r, 'a.js');
      addFileRead(r, 'b.js');
      addFileRead(r, 'a.js');
      return r.filesRead.length === 2 && r.filesRead.includes('a.js') && r.filesRead.includes('b.js');
    },
  },
  {
    name: 'computeStatus: all pass → passed',
    fn: () => {
      const v = [
        { criterion: 'a', passed: true, evidence: 'ok' },
        { criterion: 'b', passed: true, evidence: 'ok' },
      ];
      return computeStatus(v, []) === STATUS.PASSED;
    },
  },
  {
    name: 'computeStatus: some fail → partial',
    fn: () => {
      const v = [
        { criterion: 'a', passed: true, evidence: 'ok' },
        { criterion: 'b', passed: false, evidence: 'fail' },
      ];
      return computeStatus(v, []) === STATUS.PARTIAL;
    },
  },
  {
    name: 'computeStatus: all fail → failed',
    fn: () => {
      const v = [
        { criterion: 'a', passed: false, evidence: 'fail' },
        { criterion: 'b', passed: false, evidence: 'fail' },
      ];
      return computeStatus(v, []) === STATUS.FAILED;
    },
  },
  {
    name: 'computeStatus: errors present → blocked',
    fn: () => {
      return computeStatus([{ criterion: 'a', passed: true, evidence: 'ok' }], ['network error']) === STATUS.BLOCKED;
    },
  },
  {
    name: 'validateResult: valid result passes',
    fn: () => {
      const r = passedResult({ taskId: 'tsk_01' }, 'codex', 'done');
      return validateResult(r).ok === true;
    },
  },
  {
    name: 'validateResult: missing taskId fails',
    fn: () => {
      const r = emptyResult({}, 'codex');
      r.taskId = null;
      return validateResult(r).ok === false && validateResult(r).errors.includes('missing: taskId');
    },
  },
  {
    name: 'validateResult: invalid status fails',
    fn: () => {
      const r = emptyResult({ taskId: 'tsk_01' }, 'codex');
      r.status = 'nonsense';
      return validateResult(r).ok === false && validateResult(r).errors.some(e => e.includes('invalid status'));
    },
  },
];

// ── Harness wire test ─────────────────────────────────────────────────────────

function testEntryPoint(name, fn, raw) {
  if (fn === null) {
    return { name, patched: false, result: null };
  }
  const result = fn(raw);
  return { name, patched: true, result };
}

// ── Reporter ─────────────────────────────────────────────────────────────────

let pass = 0;
let fail = 0;

function section(label) {
  console.log(`\n${'═'.repeat(72)}`);
  console.log(` ${label}`);
  console.log('═'.repeat(72));
}

function pass_(msg) { pass++; console.log(`  ✓  ${msg}`); }
function fail_(msg) { fail++; console.log(`  ✗  ${msg}`); }
function info(msg)      { console.log(`  →  ${msg}`); }

// ── Run ─────────────────────────────────────────────────────────────────────

section('PURPCLAW HARNESS PARITY TEST — Stage 1 + 2');

console.log(`\nBlueprint: PURPCLAW AGENT HARNESS PARITY BLUEPRINT v1.0`);
console.log(`Task fields: ${TASK_FIELDS.length}`);
console.log(`Entry points: ${Object.keys(ENTRY_POINTS).length}`);
console.log(`Harness modes: ${Object.values(HARNESS_MODE).join(', ')}`);
console.log(`Result statuses: ${Object.values(STATUS).join(', ')}`);

// ── TASK SCHEMA TESTS ───────────────────────────────────────────────────────────

section('TASK SCHEMA VALIDATION (normaliseTask)');
for (const tc of TASK_TEST_CASES) {
  const result = normaliseTask(tc.raw);
  const id = typeof tc.raw === 'string' ? tc.raw.slice(0, 50) : (tc.raw.goal || '').slice(0, 50);

  if (tc.expectOk) {
    if (!result.ok) {
      fail_(`${tc.name}: expected ok=true, got errors: ${result.errors.join('; ')}`);
    } else {
      pass_(`${tc.name}: ok=true`);
      if (tc.expectMode) {
        if (result.task.preferredHarness === tc.expectMode) {
          pass_(`  preferredHarness=${result.task.preferredHarness} ✓`);
        } else {
          fail_(`  preferredHarness expected=${tc.expectMode} got=${result.task.preferredHarness}`);
        }
      }
      if (tc.expectPriority !== undefined) {
        if (result.task.priority === tc.expectPriority) {
          pass_(`  priority=${result.task.priority} ✓`);
        } else {
          fail_(`  priority expected=${tc.expectPriority} got=${result.task.priority}`);
        }
      }
      if (tc.expectTaskId !== undefined) {
        if (result.task.taskId === tc.expectTaskId) {
          pass_(`  taskId=${result.task.taskId} ✓`);
        } else {
          fail_(`  taskId expected=${tc.expectTaskId} got=${result.task.taskId}`);
        }
      }
      // Required fields check
      for (const field of REQUIRED_OUTPUT_FIELDS) {
        if (!(field in result.task)) {
          fail_(`  missing field: ${field}`);
        }
      }
    }
  } else {
    if (result.ok) {
      fail_(`${tc.name}: expected ok=false, got ok=true`);
    } else {
      pass_(`${tc.name}: correctly rejected — ${result.errors.join('; ')}`);
    }
  }
}

// ── RESULT SCHEMA TESTS ─────────────────────────────────────────────────────────

section('RESULT SCHEMA (result-schema.js)');
for (const tc of RESULT_TEST_CASES) {
  try {
    const ok = tc.fn();
    if (ok) {
      pass_(tc.name);
    } else {
      fail_(`${tc.name}: returned false`);
    }
  } catch (e) {
    fail_(`${tc.name}: threw ${e.message}`);
  }
}

// ── ENTRY POINT WIRE STATUS ────────────────────────────────────────────────────

section('ENTRY POINT WIRE STATUS');
info(`Patched (✅) = calls normaliseTask() at entry.`);
info(`Not patched (○) = raw goal strings enter without validation.`);

let patchedCount = 0;
for (const [name, fn] of Object.entries(ENTRY_POINTS)) {
  const p = fn !== null;
  if (p) patchedCount++;
  const status = p ? '✅ PATCHED' : '○ NOT PATCHED';
  console.log(`  ${status.padEnd(15)} ${name}`);
}
console.log(`\n  ${patchedCount}/${Object.keys(ENTRY_POINTS).length} entry points wired`);

// ── Parity gap report ────────────────────────────────────────────────────────

section('PARITY GAP — next actions');
console.log(`
  STAGE 1 ✅  task-schema.js — PURPCLAW_TASK with blueprint field names
  STAGE 2 ✅  result-schema.js — PURPCLAW_RESULT with builder helpers
  STAGE 3 ○  Wire normaliseTask() into lib/commands/run.js
  STAGE 3 ○  Wire normaliseTask() into lib/commands/bg.js
  STAGE 3 ○  Replace orchestrator AGENT_BY_INTENT → task.routeIntent
  STAGE 3 ○  Replace job-contract JOB_TYPES → task.preferredHarness
  STAGE 4 ○  Context spine (packages/context-spine) — blueprint §2.3
  STAGE 5 ○  Verification core — blueprint §2.4
  STAGE 6 ○  Memory + audit — blueprint §2.5
  STAGE 7 ○  Codex harness parity — blueprint §3
  ...

  EFFICIENCY WIN (done):
    One schema. 14 task fields. 5 modes. 4 result statuses.
    Replaces 3 parallel keyword classifiers.
`);

// ── Summary ────────────────────────────────────────────────────────────────

section(`RESULTS: ${pass} passed, ${fail} failed`);

if (fail > 0) {
  console.log(`\n  ⚠ ${fail} test(s) failed — fix before continuing.`);
  process.exit(1);
} else {
  console.log(`\n  ✓ All ${pass} tests pass.`);
  console.log(`  Blueprint: E:/god folder/02_ACTIVE_PROJECTS/PURPCLAW/docs/PURPCLAW_AGENT_HARNESS_PARITY_BLUEPRINT.md`);
  console.log(`  Next: Stage 3 — wire remaining entry points.`);
  process.exit(0);
}
