'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handleKernelRequest } = require('../api-harness-http');
const { writeCheckpointFile } = require('../harness/engine');

const { ApiHarnessKernel } = require('../api-harness-kernel');

function archiveFixture(state, suffix) {
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-api-harness-recovery-'));
  const id = `apih_test_recovery_${Date.now()}_${suffix}`;
  const filePath = path.join(archiveDir, `${id}.json`);
  const receipt = { id: `receipt-${suffix}`, verified: true };
  const artifact = { path: `artifacts/${suffix}.md`, sha256: `hash-${suffix}` };
  const job = {
    id,
    goal: `recover ${suffix}`,
    state,
    route: 'harness-engine',
    mode: 'execute',
    dryRun: false,
    createdAt: Date.now(),
    startedAt: Date.now() - 100,
    finishedAt: null,
    plan: [{ index: 0, state: 'running', description: 'preserved plan step' }],
    events: [{ at: Date.now() - 50, type: 'artifact_recorded', detail: { receipt, artifact } }],
    artifactRefs: [artifact],
    repoFeedback: { before: { receipt }, after: null, outcomeVerified: false },
  };
  fs.writeFileSync(filePath, JSON.stringify(job, null, 2));
  return { id, archiveDir, filePath, job, receipt, artifact };
}

function cleanupArchive(archiveDir) {
  const root = path.resolve(os.tmpdir());
  const target = path.resolve(archiveDir);
  assert.equal(path.dirname(target), root);
  assert.match(path.basename(target), /^purpclaw-api-harness-recovery-/);
  fs.rmSync(target, { recursive: true, force: true });
}

test('archive load marks nonterminal snapshots interrupted without replay and preserves evidence', () => {
  const fixture = archiveFixture('running', 'running');
  try {
    const kernel = new ApiHarnessKernel({ archiveDir: fixture.archiveDir });
    const snapshot = kernel.getJob(fixture.id);

    assert.equal(snapshot.id, fixture.id);
    assert.equal(snapshot.state, 'interrupted');
    assert.equal(snapshot.recovery.required, true);
    assert.equal(snapshot.recovery.reason, 'process_restart_without_execution_checkpoint');
    assert.equal(snapshot.recovery.automaticReplay, false);
    assert.equal(snapshot.recovery.checkpointResumeAvailable, false);
    assert.match(snapshot.recovery.message, /was not replayed/);
    assert.equal(snapshot.plan[0].description, 'preserved plan step');
    assert.deepEqual(snapshot.repoFeedback.before.receipt, fixture.receipt);
    assert.deepEqual(snapshot.events[0].detail, {
      receipt: fixture.receipt,
      artifact: fixture.artifact,
    });
    assert.equal(snapshot.events.filter(event => event.type === 'interrupted').length, 1);

    // Loading the same archive again is idempotent; persisted identity and
    // evidence survive the state correction.
    const persisted = JSON.parse(fs.readFileSync(fixture.filePath, 'utf8'));
    assert.equal(persisted.id, fixture.id);
    assert.equal(persisted.state, 'interrupted');
    assert.deepEqual(persisted.artifactRefs, [fixture.artifact]);
    assert.deepEqual(persisted.events[0].detail, {
      receipt: fixture.receipt,
      artifact: fixture.artifact,
    });
    const reloaded = new ApiHarnessKernel({ archiveDir: fixture.archiveDir }).getJob(fixture.id);
    assert.equal(reloaded.events.filter(event => event.type === 'interrupted').length, 1);
  } finally {
    cleanupArchive(fixture.archiveDir);
  }
});

test('archive load leaves terminal snapshots unchanged', () => {
  const fixture = archiveFixture('completed', 'completed');
  fixture.job.finishedAt = Date.now() - 10;
  try {
    fs.writeFileSync(fixture.filePath, JSON.stringify(fixture.job, null, 2));
    const snapshot = new ApiHarnessKernel({ archiveDir: fixture.archiveDir }).getJob(fixture.id);
    assert.equal(snapshot.state, 'completed');
    assert.equal(snapshot.recovery, null);
    assert.equal(snapshot.events.filter(event => event.type === 'interrupted').length, 0);
  } finally {
    cleanupArchive(fixture.archiveDir);
  }
});

test('actual HTTP projection refuses unknown dispatch replay and explicit unsupported routes', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-kernel-http-recovery-'));
  const archiveDir = path.join(base, 'api-archive');
  const harnessCheckpointDir = path.join(base, 'engine-checkpoints');
  try {
    fs.mkdirSync(archiveDir, { recursive: true });
    const engineJobId = `harness_http_recovery_${Date.now()}`;
    const apiJobId = `apih_http_recovery_${Date.now()}`;
    const uncertainTask = {
      id: 'st_http_unknown_mutation',
      index: 0,
      description: 'remote mutation with unknown response',
      state: 'in_progress',
      attempts: 1,
      dispatchState: 'dispatching',
    };
    writeCheckpointFile({
      id: engineJobId,
      goal: 'resume an uncertain mutation safely',
      state: 'interrupted',
      plan: [uncertainTask],
      activeDispatch: { subtaskId: uncertainTask.id, attempt: 1 },
    }, harnessCheckpointDir);
    fs.writeFileSync(path.join(archiveDir, `${apiJobId}.json`), JSON.stringify({
      id: apiJobId,
      goal: 'resume an uncertain mutation safely',
      state: 'running',
      route: 'harness-engine',
      engineJobId,
      createdAt: Date.now(),
      plan: [uncertainTask],
      events: [],
      request: {},
      options: { maxIterations: 5, maxRetriesPerSubtask: 1 },
    }));
    const kernel = new ApiHarnessKernel({
      rootDir: base,
      archiveDir,
      harnessCheckpointDir,
    });
    const request = (method, pathname, input = {}) => handleKernelRequest({ method, pathname, input, kernel });

    const recovered = kernel.getJob(apiJobId);
    assert.equal(recovered.state, 'interrupted');
    assert.equal(recovered.recovery.checkpointResumeAvailable, true);
    const blocked = await request('POST', `/api/kernel/jobs/${apiJobId}/resume`);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.errorCode, 'dispatch_outcome_unknown_requires_reconciliation');
    assert.equal(kernel.getJob(apiJobId).state, 'interrupted');

    const noAssertion = kernel.resumeJob(apiJobId, {
      reconciliation: { subtaskId: uncertainTask.id, outcome: 'not_started' },
    });
    assert.equal(noAssertion.error, 'not_started_requires_explicit_operator_assertion');
    const noReceipt = kernel.resumeJob(apiJobId, {
      reconciliation: { subtaskId: uncertainTask.id, outcome: 'completed', output: 'result' },
    });
    assert.equal(noReceipt.error, 'reconciliation_requires_output_and_receipt');

    const unsupported = await request('POST', '/api/kernel/jobs', {
      goal: 'run the training route', route: 'training',
    });
    assert.equal(unsupported.status, 422);
    assert.equal(unsupported.body.errorCode, 'unsupported_execution_route');
    assert.equal(kernel.listJobs().some(job => job.goal === 'run the training route' && job.state === 'queued'), false);

    const previewCompletion = new Promise(resolve => {
      const onJob = completed => {
        if (completed.goal !== 'preview a repository maintenance plan') return;
        kernel.off('job', onJob);
        resolve(completed);
      };
      kernel.on('job', onJob);
    });
    const preview = await request('POST', '/api/kernel/jobs', {
      goal: 'preview a repository maintenance plan', dryRun: true,
    });
    assert.equal(preview.status, 202);
    assert.ok(preview.body.jobId);
    assert.equal(preview.body.job.dryRun, true);
    const previewJob = await previewCompletion;
    assert.equal(previewJob.id, preview.body.jobId);
    assert.equal(previewJob.state, 'completed');
    assert.equal(previewJob.route, 'contract-preview');
  } finally {
    const root = path.resolve(os.tmpdir());
    const target = path.resolve(base);
    assert.equal(path.dirname(target), root);
    assert.match(path.basename(target), /^purpclaw-kernel-http-recovery-/);
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('deferred Canvas admission is idempotent and survives restart without auto-start', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'purpclaw-canvas-deferred-'));
  const archiveDir = path.join(base, 'api-archive');
  const requestId = `canvas_node-42_${Date.now()}`;
  try {
    const input = {
      goal: 'Summarize this approved Canvas task',
      route: 'harness-engine',
      source: 'canvas-mobile',
      canvasNodeId: 'node-42',
      clientRequestId: requestId,
      deferStart: true,
    };
    const firstKernel = new ApiHarnessKernel({ rootDir: base, archiveDir });
    const create = body => handleKernelRequest({
      method: 'POST', pathname: '/api/kernel/jobs', input: body, kernel: firstKernel,
    });
    const created = await create(input);
    assert.equal(created.status, 202);
    const first = created.body.job;
    assert.equal(first.deferredStart, true);
    assert.equal(first.state, 'queued');
    assert.equal(first.clientRequestId, requestId);
    assert.equal(first.canvasNodeId, 'node-42');
    assert.equal(first.startRequestedAt, null);

    const duplicate = await create(input);
    assert.equal(duplicate.status, 202);
    assert.equal(duplicate.body.job.id, first.id);
    const conflict = await create({ ...input, goal: 'a different task' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.errorCode, 'client_request_id_conflict');

    const reloadedKernel = new ApiHarnessKernel({ rootDir: base, archiveDir });
    const reloaded = reloadedKernel.getJob(first.id);
    assert.equal(reloaded.id, first.id);
    assert.equal(reloaded.state, 'queued');
    assert.equal(reloaded.deferredStart, true);
    assert.equal(reloaded.startRequestedAt, null);

    let releaseStarted;
    const started = new Promise(resolve => { releaseStarted = resolve; });
    const dispatchedIds = [];
    reloadedKernel.runJob = async job => {
      dispatchedIds.push(job.id);
      releaseStarted();
    };
    const request = (method, pathname, body = {}) => handleKernelRequest({ method, pathname, input: body, kernel: reloadedKernel });
    const start = await request('POST', `/api/kernel/jobs/${first.id}/start`);
    assert.equal(start.status, 202);
    assert.equal(start.body.job.id, first.id);
    await started;
    assert.deepEqual(dispatchedIds, [first.id]);
    const duplicateStart = await request('POST', `/api/kernel/jobs/${first.id}/start`);
    assert.equal(duplicateStart.status, 202);
    assert.equal(duplicateStart.body.job.id, first.id);
    assert.equal(duplicateStart.body.alreadyActive, true);

    // A restart after start intent is durable is ambiguous and cannot call the
    // explicit start endpoint a second time without checkpoint reconciliation.
    const afterStartRestart = new ApiHarnessKernel({ rootDir: base, archiveDir });
    const interrupted = afterStartRestart.getJob(first.id);
    assert.equal(interrupted.state, 'interrupted');
    const blockedStart = await handleKernelRequest({
      method: 'POST', pathname: `/api/kernel/jobs/${first.id}/start`, input: {}, kernel: afterStartRestart,
    });
    assert.equal(blockedStart.status, 409);
    assert.equal(dispatchedIds.length, 1);
  } finally {
    const root = path.resolve(os.tmpdir());
    const target = path.resolve(base);
    assert.equal(path.dirname(target), root);
    assert.match(path.basename(target), /^purpclaw-canvas-deferred-/);
    fs.rmSync(target, { recursive: true, force: true });
  }
});
