'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHarness, readHarnessCheckpoint, writeCheckpointFile } = require('../harness/engine');

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-harness-recovery-'));
}

function cleanup(directory) {
  const root = path.resolve(os.tmpdir());
  const target = path.resolve(directory);
  assert.equal(path.dirname(target), root);
  assert.match(path.basename(target), /^purpclaw-harness-recovery-/);
  fs.rmSync(target, { recursive: true, force: true });
}

function checkpoint(directory, plan) {
  const id = `harness_recovery_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const job = {
    id,
    goal: 'resume the same host job without repeating remote mutations',
    repoPath: null,
    repoContext: 'persisted repository context',
    state: 'interrupted',
    plan,
    log: [],
    trace: [],
    scratchpad: [],
    iteration: 1,
    maxIterations: 20,
    toolsUsed: 1,
    startedAt: Date.now() - 1000,
    classification: { type: 'build', confidence: 1 },
    iterationExtensions: 0,
    maxIterationExtensions: 8,
    lastProgressIteration: 1,
    progressScore: 0,
    stallScore: 0,
    reacharoundVerdict: null,
    reacharoundReason: null,
    currentObjective: null,
  };
  writeCheckpointFile(job, directory);
  return job;
}

function subtask(id, index, state, extras = {}) {
  return {
    id,
    index,
    description: `subtask ${index + 1}`,
    rationale: '',
    state,
    attempts: state === 'accepted' ? 1 : 0,
    contract: { routeIntent: 'build', preferredAgents: ['test-agent'], gates: [] },
    dispatchedTo: state === 'accepted' ? 'test-agent (test)' : null,
    karenEscalations: [],
    ...(state === 'accepted' ? {
      dispatchState: 'reviewed',
      lastDispatch: { agent: 'test-agent', route: 'test', duration: 1 },
      output: 'previously completed sibling deliverable',
      verdict: 'ACCEPTED',
      verdictReason: 'prior accepted evidence',
      finishedAt: Date.now() - 100,
    } : {}),
    ...extras,
  };
}

function engineOptions(checkpointDir, overrides = {}) {
  return {
    rootDir: checkpointDir,
    checkpointDir,
    maxRetriesPerSubtask: 2,
    skipFishAudit: true,
    skipEvolutionProposalGeneration: true,
    dispatcher: async () => ({ agent: 'test-agent', route: 'test', output: 'verified deliverable', receipt: { id: 'test-receipt' } }),
    runVerificationGates: () => ({ ok: true, results: [] }),
    reviewSubtask: async () => ({ verdict: 'ACCEPTED', reason: 'focused fixture accepted' }),
    synthesizeReport: async job => `same job ${job.id}; ${job.plan.length} subtasks`,
    recordHarnessScore: () => {},
    rememberSubtaskLesson: async () => {},
    recordMission: () => {},
    ...overrides,
  };
}

test('resume preserves accepted siblings and runs pending work under the same job and subtask IDs', async () => {
  const directory = tempDirectory();
  try {
    const accepted = subtask('st_completed_sibling', 0, 'accepted');
    const pending = subtask('st_pending_after_restart', 1, 'pending', {
      repairGuidance: 'Retain the gate failure context from the prior attempt.',
      previousOutput: 'earlier partial evidence',
    });
    const saved = checkpoint(directory, [accepted, pending]);
    const dispatches = [];
    const engine = createHarness(engineOptions(directory, {
      dispatcher: async task => {
        dispatches.push(task.id);
        assert.equal(task.repairGuidance, 'Retain the gate failure context from the prior attempt.');
        assert.equal(task.previousOutput, 'earlier partial evidence');
        return { agent: 'test-agent', route: 'test', output: 'verified pending sibling', receipt: { id: 'new-receipt' } };
      },
    }));

    const result = await engine.run(saved.goal, { resumeFrom: readHarnessCheckpoint(saved.id, { checkpointDir: directory }) });

    assert.equal(result.id, saved.id);
    assert.equal(result.state, 'done');
    assert.deepEqual(dispatches, ['st_pending_after_restart']);
    assert.equal(result.plan[0].id, 'st_completed_sibling');
    assert.equal(result.plan[0].state, 'accepted');
    assert.equal(result.plan[0].output, 'previously completed sibling deliverable');
    assert.equal(result.plan[1].id, 'st_pending_after_restart');
    assert.equal(result.plan[1].state, 'accepted');
    assert.equal(result.plan[1].attempts, 1);
    assert.equal(result.plan[1].repairGuidance, 'Retain the gate failure context from the prior attempt.');
    const persisted = readHarnessCheckpoint(saved.id, { checkpointDir: directory });
    assert.equal(persisted.id, saved.id);
    assert.deepEqual(persisted.plan.map(item => item.id), ['st_completed_sibling', 'st_pending_after_restart']);
  } finally {
    cleanup(directory);
  }
});

test('productive resumed work continues beyond maxIterations and the legacy extension count', async () => {
  const directory = tempDirectory();
  try {
    const plan = Array.from({ length: 35 }, (_, index) =>
      subtask(`st_long_productive_${index + 1}`, index, 'pending'));
    const saved = checkpoint(directory, plan);
    saved.iteration = 0;
    saved.maxIterations = 30;
    // This persisted compatibility field must not act as a lifetime cap.
    saved.maxIterationExtensions = 0;
    writeCheckpointFile(saved, directory);

    const engine = createHarness(engineOptions(directory));
    const result = await engine.run(saved.goal, { resumeFrom: saved });

    assert.equal(result.state, 'done');
    assert.equal(result.iteration, 35);
    assert.ok(result.iterationExtensions > result.maxIterationExtensions);
    assert.ok(result.trace.some(entry => entry.event === 'budget.extended'));
    assert.ok(result.trace.every(entry => !String(entry.summary || '').includes('ext ')));
  } finally {
    cleanup(directory);
  }
});

test('failure saturation does not block a viable pending sibling', async () => {
  const directory = tempDirectory();
  try {
    const failed = subtask('st_known_failed', 0, 'failed', {
      repairBlocked: true,
      dispatchState: 'reviewed',
      output: 'Known failed deliverable retained for the operator.',
      verdictReason: 'Verification failed and the last repair produced no change.',
    });
    const pending = subtask('st_pending_after_stall', 1, 'pending');
    const saved = checkpoint(directory, [failed, pending]);
    saved.iteration = 30;
    saved.maxIterations = 30;
    saved.lastProgressIteration = 1;
    writeCheckpointFile(saved, directory);

    const dispatched = [];
    const engine = createHarness(engineOptions(directory, {
      dispatcher: async task => {
        dispatched.push(task.id);
        return { agent: 'test-agent', route: 'test', output: 'verified pending sibling' };
      },
    }));
    const result = await engine.run(saved.goal, { resumeFrom: saved });

    assert.equal(result.state, 'partial');
    assert.deepEqual(dispatched, ['st_pending_after_stall']);
    assert.equal(result.plan[1].state, 'accepted');
    const persisted = readHarnessCheckpoint(saved.id, { checkpointDir: directory });
    assert.equal(persisted.state, 'partial');
    assert.equal(persisted.plan[0].verdictReason, failed.verdictReason);
    assert.equal(persisted.plan[1].state, 'accepted');
  } finally {
    cleanup(directory);
  }
});

test('a truly unschedulable failed plan is durably blocked for replanning', async () => {
  const directory = tempDirectory();
  try {
    const failed = subtask('st_unschedulable_failure', 0, 'failed', {
      repairBlocked: true,
      dispatchState: 'reviewed',
      output: 'Known failed deliverable retained for the operator.',
      verdictReason: 'Verification failed and the last repair produced no change.',
    });
    const saved = checkpoint(directory, [failed]);
    saved.iteration = 30;
    saved.maxIterations = 30;
    saved.lastProgressIteration = 1;
    writeCheckpointFile(saved, directory);

    const dispatched = [];
    const engine = createHarness(engineOptions(directory, {
      dispatcher: async task => {
        dispatched.push(task.id);
        return { agent: 'test-agent', route: 'test', output: 'must not dispatch' };
      },
    }));
    const result = await engine.run(saved.goal, { resumeFrom: saved });

    assert.equal(result.state, 'blocked');
    assert.deepEqual(dispatched, []);
    assert.equal(result.stallRequired.requiresReplan, true);
    assert.equal(result.stallRequired.automaticContinuation, false);
    assert.deepEqual(result.stallRequired.unresolvedSubtaskIds, ['st_unschedulable_failure']);
    assert.match(result.finalReport, /Known failed deliverable retained/);
    const persisted = readHarnessCheckpoint(saved.id, { checkpointDir: directory });
    assert.equal(persisted.state, 'blocked');
    assert.equal(persisted.plan[0].verdictReason, failed.verdictReason);
  } finally {
    cleanup(directory);
  }
});

test('unknown in-flight dispatch blocks resume before any dispatcher can replay it', async () => {
  const directory = tempDirectory();
  try {
    const accepted = subtask('st_already_done', 0, 'accepted');
    const uncertain = subtask('st_remote_mutation_unknown', 1, 'in_progress', {
      attempts: 1,
      dispatchState: 'dispatching',
      dispatchStartedAt: Date.now() - 50,
    });
    const saved = checkpoint(directory, [accepted, uncertain]);
    const dispatches = [];
    const engine = createHarness(engineOptions(directory, {
      dispatcher: async task => {
        dispatches.push(task.id);
        return { agent: 'test-agent', route: 'test', output: 'must never run' };
      },
    }));

    const result = await engine.run(saved.goal, { resumeFrom: saved });

    assert.equal(result.id, saved.id);
    assert.equal(result.state, 'recovery_required');
    assert.equal(result.recoveryRequired.reason, 'dispatch_outcome_unknown');
    assert.equal(result.plan[0].state, 'accepted');
    assert.equal(result.plan[0].id, 'st_already_done');
    assert.equal(result.plan[1].state, 'recovery_blocked');
    assert.equal(result.plan[1].id, 'st_remote_mutation_unknown');
    assert.deepEqual(dispatches, []);
  } finally {
    cleanup(directory);
  }
});

test('a failed durable pre-dispatch checkpoint blocks the remote mutation', async () => {
  const directory = tempDirectory();
  const checkpointBlocker = path.join(directory, 'checkpoint-target-is-a-file');
  fs.writeFileSync(checkpointBlocker, 'not a directory');
  try {
    const pending = subtask('st_no_dispatch_without_checkpoint', 0, 'pending');
    const saved = checkpoint(directory, [pending]);
    const dispatches = [];
    const engine = createHarness(engineOptions(checkpointBlocker, {
      rootDir: directory,
      checkpointDir: checkpointBlocker,
      dispatcher: async task => {
        dispatches.push(task.id);
        return { agent: 'test-agent', route: 'test', output: 'must not dispatch' };
      },
    }));

    const result = await engine.run(saved.goal, { resumeFrom: saved });
    assert.equal(result.id, saved.id);
    assert.equal(result.state, 'failed');
    assert.equal(result.errorCode, 'checkpoint_write_failed');
    assert.deepEqual(dispatches, []);
    assert.equal(result.plan[0].dispatchState, 'not_dispatched');
  } finally {
    cleanup(directory);
  }
});

test('persisted delivery resumes verification without redispatch; failed original gates block repair replay', async () => {
  const directory = tempDirectory();
  try {
    const delivered = subtask('st_delivered_before_restart', 0, 'in_progress', {
      attempts: 1,
      dispatchState: 'delivered',
      output: 'operator supplied completed output',
      dispatchReceipt: { id: 'receipt-acknowledged', verified: false },
      operatorReconciledDelivery: true,
      reconciliationProvenance: { source: 'operator_asserted_receipt', receiptVerified: false },
    });
    const saved = checkpoint(directory, [delivered]);
    const dispatches = [];
    const verificationCalls = [];
    const engine = createHarness(engineOptions(directory, {
      dispatcher: async task => {
        dispatches.push(task.id);
        return { agent: 'test-agent', route: 'test', output: 'duplicate mutation' };
      },
      runVerificationGates: (_root, contract) => {
        verificationCalls.push(contract);
        return { ok: false, results: [{ gate: 'original-acceptance', ok: false }] };
      },
    }));

    const result = await engine.run(saved.goal, { resumeFrom: saved });

    assert.equal(result.id, saved.id);
    assert.equal(result.state, 'failed');
    assert.deepEqual(dispatches, []);
    assert.equal(verificationCalls.length, 1);
    assert.equal(result.plan[0].state, 'failed');
    assert.equal(result.plan[0].repairBlocked, true);
    assert.match(result.plan[0].verdictReason, /did not pass the original verification gates/);
  } finally {
    cleanup(directory);
  }
});
