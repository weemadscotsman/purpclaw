'use strict';

/**
 * PURPCLAW API Harness Kernel
 * ---------------------------
 * Canonical API-facing job intake for model/tool/agent work.
 *
 * This is intentionally a facade, not a second executor. It gives Unified API,
 * MCP tools, UI, and future clients one stable contract while routing execution
 * to the existing PURPCLAW harness engine.
 */

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const { createHarness, readHarnessCheckpoint, writeCheckpointFile } = require('./harness/engine');
const {
  classifyJob,
  createJobContract,
} = require('./job-contract');
const governance = require('./governance');
let omnicodeBridge = null;
try { omnicodeBridge = require('./omnicode-bridge'); } catch {}
let deepResearchGroup = null;
try { deepResearchGroup = require('./deep-research-group'); } catch {}

const PURP_ROOT = path.resolve(__dirname, '..');
const ARCHIVE_DIR = path.join(PURP_ROOT, 'agent_work', 'api_harness');
const MAX_EVENTS = 400;
const TERMINAL_JOB_STATES = new Set([
  'completed', 'complete', 'partial', 'failed', 'stopped', 'blocked',
  'waiting_approval', 'interrupted', 'cancelled', 'canceled', 'aborted',
]);
const RESTART_RECOVERY_REASON = 'process_restart_without_execution_checkpoint';

function now() {
  return Date.now();
}

function iso(ts = now()) {
  return new Date(ts).toISOString();
}

function makeId() {
  return `apih_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function compactGoal(input) {
  return String(input?.goal || input?.task || input?.query || '').trim();
}

function safeInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function optionalLimit(value) {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw Object.assign(new Error('limit must be a non-negative safe integer'), { code: 'HARNESS_INVALID_LIMIT' });
  return n;
}

function isDestructiveRepoGoal(goal) {
  const text = String(goal || '').toLowerCase();
  return /\b(delete|remove|wipe|purge|reset|rename|move|migrate|drop|destroy|prune|cleanup|clean up|refactor)\b/.test(text);
}

function ensureArchiveDir(archiveDir = ARCHIVE_DIR) {
  fs.mkdirSync(archiveDir, { recursive: true });
}

function mapEngineState(state) {
  if (state === 'done') return 'completed';
  if (state === 'partial') return 'partial';
  if (state === 'failed') return 'failed';
  if (state === 'stopped') return 'stopped';
  return state || 'running';
}

function publicSnapshot(job) {
  if (!job) return null;
  return {
    id: job.id,
    goal: job.goal,
    state: job.state,
    route: job.route,
    mode: job.mode,
    dryRun: Boolean(job.dryRun),
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs: job.finishedAt && job.startedAt ? job.finishedAt - job.startedAt : null,
    classification: job.classification,
    contract: job.contract,
    repoPath: job.request?.repoPath || null,
    omnicodeIntake: job.request?.omnicodeIntake || null,
    omnicodeIndex: job.request?.omnicodeIndex || null,
    repoFeedback: job.repoFeedback || null,
    recovery: job.recovery || null,
    stallRequired: job.stallRequired || null,
    engineJobId: job.engineJobId,
    clientRequestId: job.request?.clientRequestId || null,
    canvasNodeId: job.request?.canvasNodeId || null,
    deferredStart: Boolean(job.deferredStart),
    startRequestedAt: job.startRequestedAt || null,
    linkedMissionId: job.linkedMissionId,
    plan: job.plan || [],
    finalReport: job.finalReport,
    researchRun: job.researchRun,
    governance: job.governance,
    approvalRequest: job.approvalRequest,
    error: job.error,
    eventCount: job.events?.length || 0,
    events: job.events || [],
  };
}

class ApiHarnessKernel extends EventEmitter {
  constructor(options = {}) {
    super();
    this.rootDir = options.rootDir || PURP_ROOT;
    this.archiveDir = options.archiveDir || ARCHIVE_DIR;
    this.harnessCheckpointDir = options.harnessCheckpointDir || path.join(this.rootDir, 'agent_work', 'harness');
    this.swarmCoordinator = options.swarmCoordinator || null;
    this.active = new Map();
    this.archive = new Map();
    this.loaded = false;
  }

  loadArchive() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      ensureArchiveDir(this.archiveDir);
      const files = fs.readdirSync(this.archiveDir)
        .filter(f => f.endsWith('.json'))
        .sort()
        .reverse();
      for (const file of files) {
        try {
          const job = JSON.parse(fs.readFileSync(path.join(this.archiveDir, file), 'utf8'));
          if (!job?.id) continue;
          // A deferred Canvas admission has not released work to the engine.
          // Keep it queued across restart so the client can bind this exact ID
          // and explicitly start it. All other nonterminal work is recovery-only.
          if (job.deferredStart && !job.startRequestedAt && job.state === 'queued') {
            this.archive.set(job.id, job);
            continue;
          }
          if (!TERMINAL_JOB_STATES.has(String(job.state || '').toLowerCase())) {
            const detectedAt = now();
            const checkpointAvailable = job.route === 'harness-engine' && Boolean(job.engineJobId) &&
              Boolean(readHarnessCheckpoint(job.engineJobId, {
                rootDir: this.rootDir,
                checkpointDir: this.harnessCheckpointDir,
              }));
            const message = checkpointAvailable
              ? 'The API Harness process restarted while this job was nonterminal. No work was replayed automatically. A durable engine checkpoint is available; resume will continue the same job and may require reconciliation before any uncertain dispatch can proceed.'
              : 'The API Harness process restarted while this job was nonterminal. No engine is attached, so the job was not replayed. Inspect current repository and session state before starting new work; checkpoint resume is not available for this archived job.';
            job.state = 'interrupted';
            job.finishedAt = detectedAt;
            job.error = job.error || message;
            job.recovery = {
              required: true,
              reason: checkpointAvailable ? 'process_restart_with_engine_checkpoint' : RESTART_RECOVERY_REASON,
              message,
              detectedAt: iso(detectedAt),
              automaticReplay: false,
              checkpointResumeAvailable: checkpointAvailable,
            };
            if (!Array.isArray(job.events)) job.events = [];
            this.addEvent(job, 'interrupted', 'api-harness-recovery', message, {
              reason: job.recovery.reason,
              automaticReplay: false,
              checkpointResumeAvailable: checkpointAvailable,
            });
            this.persist(job);
          }
          this.archive.set(job.id, job);
        } catch {}
      }
    } catch {}
  }

  listJobs(limit = 40) {
    this.loadArchive();
    const rows = [
      ...Array.from(this.active.values()),
      ...Array.from(this.archive.values()).filter(j => !this.active.has(j.id)),
    ];
    return rows
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, safeInt(limit, 40, 1, 200))
      .map(publicSnapshot);
  }

  getJob(id) {
    this.loadArchive();
    return publicSnapshot(this.active.get(id) || this.archive.get(id) || null);
  }

  resumeJob(id, input = {}) {
    this.loadArchive();
    if (this.active.has(id)) return { ok: false, error: 'job_already_active', job: publicSnapshot(this.active.get(id)) };
    const job = this.archive.get(id);
    if (!job) return { ok: false, error: 'job_not_found' };
    if (job.route !== 'harness-engine') {
      return { ok: false, error: 'same_job_resume_unsupported_for_route', route: job.route, job: publicSnapshot(job) };
    }
    if (!job.engineJobId) return { ok: false, error: 'engine_checkpoint_unavailable', job: publicSnapshot(job) };

    const checkpoint = readHarnessCheckpoint(job.engineJobId, {
      rootDir: this.rootDir,
      checkpointDir: this.harnessCheckpointDir,
    });
    if (!checkpoint || !Array.isArray(checkpoint.plan)) {
      return { ok: false, error: 'engine_checkpoint_unavailable', job: publicSnapshot(job) };
    }
    const uncertain = checkpoint.plan.find(subtask => subtask.state === 'recovery_blocked' ||
      subtask.dispatchState === 'unknown' ||
      (subtask.state === 'in_progress' &&
        !(subtask.dispatchState === 'delivered' && typeof subtask.output === 'string')));
    if (uncertain) {
      const reconciliation = input.reconciliation;
      if (!reconciliation || reconciliation.subtaskId !== uncertain.id) {
        return {
          ok: false,
          error: 'dispatch_outcome_unknown_requires_reconciliation',
          subtaskId: uncertain.id,
          acceptedOutcomes: ['completed', 'not_started'],
          job: publicSnapshot(job),
        };
      }
      if (reconciliation.outcome === 'completed') {
        if (typeof reconciliation.output !== 'string' || !reconciliation.output.trim() ||
            !(typeof reconciliation.receipt === 'string' && reconciliation.receipt.trim()) &&
            !(reconciliation.receipt && typeof reconciliation.receipt === 'object')) {
          return { ok: false, error: 'reconciliation_requires_output_and_receipt', subtaskId: uncertain.id };
        }
        uncertain.output = reconciliation.output;
        uncertain.dispatchReceipt = reconciliation.receipt;
        uncertain.dispatchState = 'delivered';
        uncertain.state = 'in_progress';
        uncertain.recoveryBlocked = false;
        uncertain.operatorReconciledDelivery = true;
        uncertain.reconciliationProvenance = {
          source: 'operator_asserted_receipt',
          at: now(),
          assertion: String(reconciliation.assertion || '').trim() || null,
          receiptVerified: false,
        };
        if (reconciliation.agent || reconciliation.route) {
          uncertain.lastDispatch = {
            ...(uncertain.lastDispatch || {}),
            agent: reconciliation.agent || uncertain.lastDispatch?.agent || 'operator-reconciled',
            route: reconciliation.route || uncertain.lastDispatch?.route || 'operator-reconciled',
          };
        }
      } else if (reconciliation.outcome === 'not_started') {
        if (reconciliation.operatorConfirmed !== true ||
            typeof reconciliation.assertion !== 'string' || !reconciliation.assertion.trim()) {
          return { ok: false, error: 'not_started_requires_explicit_operator_assertion', subtaskId: uncertain.id };
        }
        uncertain.state = 'pending';
        uncertain.dispatchState = 'not_delivered';
        uncertain.recoveryBlocked = false;
        uncertain.verdictReason = 'Operator reconciled the interrupted dispatch as not started; safe to dispatch.';
      } else {
        return { ok: false, error: 'invalid_reconciliation_outcome', acceptedOutcomes: ['completed', 'not_started'] };
      }
      delete checkpoint.activeDispatch;
      delete checkpoint.recoveryRequired;
      checkpoint.reconciliation = {
        subtaskId: uncertain.id,
        outcome: reconciliation.outcome,
        source: 'operator_assertion',
        at: now(),
        assertion: String(reconciliation.assertion || '').trim() || null,
        receipt: reconciliation.receipt || null,
      };
    }

    checkpoint.state = 'executing';
    checkpoint.finishedAt = null;
    checkpoint.checkpoint = {
      ...(checkpoint.checkpoint || {}),
      stage: 'operator_resumed',
      savedAt: now(),
    };
    try {
      writeCheckpointFile(checkpoint, this.harnessCheckpointDir);
    } catch (error) {
      return { ok: false, error: 'checkpoint_write_failed', detail: error.message };
    }

    job.state = 'running';
    job.finishedAt = null;
    job.recovery = {
      ...(job.recovery || {}),
      required: false,
      resumedAt: iso(),
      resumeCount: (job.recovery?.resumeCount || 0) + 1,
      sameJobId: checkpoint.id,
    };
    this.active.set(id, job);
    this.addEvent(job, 'resumed', 'api-harness-recovery', 'resuming the same persisted harness job', {
      engineJobId: checkpoint.id,
      reconciledSubtaskId: checkpoint.reconciliation?.subtaskId || null,
      replayedUnknownDispatch: false,
    });
    this.persist(job);

    const engine = createHarness({
      rootDir: this.rootDir,
      checkpointDir: this.harnessCheckpointDir,
      maxIterations: job.options?.maxIterations,
      maxRetriesPerSubtask: job.options?.maxRetriesPerSubtask,
    });
    job.engine = engine;
    engine.on('start', engineJob => {
      job.engineJobId = engineJob.id;
      this.addEvent(job, 'engine_resumed', 'harness-engine', engineJob.id);
      this.persist(job);
    });
    engine.on('trace', entry => {
      this.addEvent(job, entry.event || 'trace', entry.stage || 'harness-engine', entry.summary || '', entry);
    });
    engine.on('log', entry => {
      this.addEvent(job, `log_${entry.level || 'info'}`, 'harness-engine', entry.message || '', entry);
    });
    const syncCheckpoint = engineJob => {
      job.engineJobId = engineJob.id;
      job.engineCheckpoint = engineJob.checkpoint || null;
      job.state = mapEngineState(engineJob.state);
      job.plan = JSON.parse(JSON.stringify(engineJob.plan || []));
      if (engineJob.recoveryRequired) job.recovery = { required: true, ...engineJob.recoveryRequired };
      this.persist(job);
    };
    engine.on('state', syncCheckpoint);
    engine.on('checkpoint', syncCheckpoint);
    setImmediate(() => engine.run(checkpoint.goal, { resumeFrom: checkpoint })
      .then(final => this.completeEngineJob(job, final))
      .catch(error => this.failJob(job, error)));
    return { ok: true, accepted: true, job: publicSnapshot(job) };
  }

  createJob(input = {}) {
    const goal = compactGoal(input);
    if (!goal) throw new Error('api harness requires goal, task, or query');

    const clientRequestId = String(input.clientRequestId || input.client_request_id || '').trim() || null;
    if (clientRequestId) {
      if (!/^[A-Za-z0-9_.:-]{8,160}$/.test(clientRequestId)) {
        throw new Error('invalid_client_request_id');
      }
      this.loadArchive();
      const fingerprint = JSON.stringify({
        goal,
        route: String(input.route || input.executionRoute || '').trim() || 'harness-engine',
        repoPath: input.repoPath || input.repo || input.repository || null,
        dryRun: Boolean(input.dryRun || input.dry_run || input.planOnly || input.plan_only),
        canvasNodeId: String(input.canvasNodeId || input.canvas_node_id || '').trim() || null,
      });
      const prior = [...this.active.values(), ...this.archive.values()]
        .find(job => job.request?.clientRequestId === clientRequestId);
      if (prior) {
        if (prior.request.clientRequestFingerprint !== fingerprint) {
          throw new Error('client_request_id_conflict');
        }
        return publicSnapshot(prior);
      }
    }

    const classification = classifyJob(goal);
    const contract = createJobContract(goal, { raw: goal }, {
      source: 'api-harness-kernel',
      client: input.client || input.source || 'unified-api',
    });
    const dryRun = Boolean(input.dryRun || input.dry_run || input.planOnly || input.plan_only);
    const requestedRoute = String(input.route || input.executionRoute || '').trim();
    const supportedExplicitRoute = !requestedRoute || [
      'harness-engine', 'swarm-coordinator', 'swarm', 'deep-research-group', 'research-group',
    ].includes(requestedRoute);
    const route = dryRun
      ? 'contract-preview'
      : !supportedExplicitRoute
        ? 'unsupported-execution-route'
      : requestedRoute === 'swarm-coordinator' || requestedRoute === 'swarm'
        ? 'swarm-coordinator'
        : requestedRoute === 'deep-research-group' || requestedRoute === 'research-group'
          ? 'deep-research-group'
        : 'harness-engine';
    const id = makeId();
    const deferredStart = input.deferStart === true || input.defer_start === true;

    const repoPath = input.repoPath || input.repo || input.repository || null;
    const omnicodeIntake = repoPath && omnicodeBridge
      ? omnicodeBridge.buildRepoIntake({ repoPath, goal }, { rootDir: this.rootDir })
      : null;

    const job = {
      id,
      goal,
      state: 'queued',
      route,
      mode: input.mode || (dryRun ? 'plan' : 'execute'),
      dryRun,
      createdAt: now(),
      classification,
      contract: {
        type: contract.type,
        routeIntent: contract.routeIntent,
        risk: contract.risk,
        preferredAgents: contract.preferredAgents,
        gates: contract.gates,
      },
      request: {
        source: input.source || input.client || 'unified-api',
        clientRequestId,
        clientRequestFingerprint: clientRequestId ? JSON.stringify({
          goal,
          route: String(input.route || input.executionRoute || '').trim() || 'harness-engine',
          repoPath: input.repoPath || input.repo || input.repository || null,
          dryRun: Boolean(input.dryRun || input.dry_run || input.planOnly || input.plan_only),
          canvasNodeId: String(input.canvasNodeId || input.canvas_node_id || '').trim() || null,
        }) : null,
        canvasNodeId: String(input.canvasNodeId || input.canvas_node_id || '').trim() || null,
        tags: Array.isArray(input.tags) ? input.tags.slice(0, 12) : [],
        repoPath,
        omnicodeIntake,
        researchOptions: route === 'deep-research-group' ? {
          query: input.query || goal,
          depth: input.depth,
          focus_areas: input.focus_areas,
          focusAreas: input.focusAreas,
          model_count: input.model_count,
          modelLimit: input.modelLimit,
          selectedModels: input.selectedModels,
          synthesisModel: input.synthesisModel || input.synthesis_model,
          concurrency: input.concurrency,
          memberMaxTokens: input.memberMaxTokens,
          synthesisMaxTokens: input.synthesisMaxTokens,
        } : null,
      },
      options: {
        maxIterations: optionalLimit(input.maxIterations ?? input.max_iter),
        maxRetriesPerSubtask: optionalLimit(input.maxRetriesPerSubtask ?? input.retries),
      },
      events: [],
      plan: [],
      deferredStart,
      startRequestedAt: null,
    };

    if (route === 'unsupported-execution-route') {
      job.state = 'failed';
      job.finishedAt = now();
      job.error = 'unsupported_execution_route';
      job.finalReport = `The requested execution route "${requestedRoute}" is not implemented by the API Harness Kernel. No work was dispatched.`;
      this.addEvent(job, 'route_unsupported', 'kernel', job.error, { requestedRoute, dispatched: false });
      this.persist(job);
      this.archive.set(id, job);
      return publicSnapshot(job);
    }

    const gov = governance.checkWorkflow(this.rootDir, goal, contract, {
      approvalId: input.approvalId || input.approval_id,
    });
    job.governance = gov;
    if (!gov.allowed) {
      const approval = governance.requestApproval(this.rootDir, id, goal, contract, gov);
      job.approvalRequest = approval;
      job.state = 'waiting_approval';
      job.route = 'governance-hold';
      job.finishedAt = now();
      job.finalReport = [
        '# API Harness Waiting For Approval',
        '',
        `Goal: ${goal}`,
        `Risks: ${(gov.risks || []).join(', ') || 'unknown'}`,
        `Approval: ${approval.id}`,
        '',
        'Read-only and diagnostic work can continue automatically. This workflow is paused before execution by governance.checkWorkflow().',
      ].join('\n');
      this.addEvent(job, 'waiting_approval', 'governance', `approval required: ${approval.id}`, { governance: gov, approval });
      this.persist(job);
      this.archive.set(id, job);
      return publicSnapshot(job);
    }

    if (!deferredStart) this.active.set(id, job);
    if (deferredStart) this.persistRequired(job);
    this.addEvent(job, deferredStart ? 'accepted_deferred' : 'accepted', 'kernel',
      deferredStart ? `accepted via ${route}; awaiting exact client binding and explicit start` : `accepted via ${route}`);
    if (deferredStart) this.persistRequired(job); else this.persist(job);
    if (deferredStart) {
      this.archive.set(id, job);
      return publicSnapshot(job);
    }
    if (route === 'swarm-coordinator') {
      this.runJob(job, input).catch(error => this.failJob(job, error));
    } else {
      setImmediate(() => this.runJob(job, input).catch(error => this.failJob(job, error)));
    }
    return publicSnapshot(job);
  }

  startJob(id) {
    this.loadArchive();
    const alreadyActive = this.active.get(id);
    if (alreadyActive) return { ok: true, accepted: true, alreadyActive: true, job: publicSnapshot(alreadyActive) };
    const job = this.archive.get(id);
    if (!job) return { ok: false, error: 'job_not_found' };
    if (!job.deferredStart) return { ok: false, error: 'job_not_deferred' };
    if (job.state !== 'queued') return { ok: false, error: 'job_not_startable', job: publicSnapshot(job) };
    if (job.startRequestedAt) {
      return { ok: false, error: 'start_outcome_unknown', job: publicSnapshot(job) };
    }
    const previous = { state: job.state, startedAt: job.startedAt, startRequestedAt: job.startRequestedAt };
    job.startRequestedAt = now();
    job.startedAt = job.startRequestedAt;
    job.state = 'running';
    try {
      this.persistRequired(job);
    } catch (error) {
      Object.assign(job, previous);
      return { ok: false, error: 'job_admission_persist_failed', message: error.message };
    }
    this.addEvent(job, 'start_requested', 'kernel', 'explicit start accepted for the bound deferred job');
    this.active.set(id, job);
    this.persist(job);
    setImmediate(() => this.runJob(job).catch(error => this.failJob(job, error)));
    return { ok: true, accepted: true, job: publicSnapshot(job) };
  }

  stopJob(id) {
    const job = this.active.get(id);
    if (!job) return { ok: false, error: 'job_not_active' };
    try {
      if (job.engine?.stop) job.engine.stop();
      job.state = 'stopping';
      this.addEvent(job, 'stop_requested', 'kernel', 'operator requested stop');
      this.persist(job);
      return { ok: true, accepted: true, jobId: id, state: job.state };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  /** Re-observe the repository after execution. Indexing is evidence of what
   * exists now; it is never by itself proof that the requested change works. */
  async recordRepoFeedback(job) {
    if (!job.request?.repoPath || job.dryRun) return;
    let observed;
    try {
      observed = await omnicodeBridge.indexRepository(job.request.repoPath, {
        force: true,
        noWatch: true,
        retrievalQuery: job.goal,
      });
    } catch (error) {
      observed = { ok: false, reason: 'OMNIPURP_POST_INDEX_EXCEPTION', detail: error.message };
    }
    const postIndexOk = observed.indexOk ?? Boolean(observed.ok);
    const postRetrievalOk = Boolean(observed.search?.ok);
    job.repoFeedback = {
      before: job.request.omnicodeIndex?.receipt || null,
      after: observed.receipt || null,
      postIndexOk,
      beforeRetrieval: job.request.omnicodeIndex?.search?.receipt || null,
      afterRetrieval: observed.search?.receipt || null,
      postRetrievalOk,
      retrievalResponseChanged: Boolean(
        job.request.omnicodeIndex?.search?.receipt?.responseSha256 &&
        observed.search?.receipt?.responseSha256 &&
        job.request.omnicodeIndex.search.receipt.responseSha256 !== observed.search.receipt.responseSha256
      ),
      failure: observed.ok ? null : {
        stage: postIndexOk ? 'retrieval' : 'index',
        reason: observed.reason,
        detail: observed.detail || null,
      },
      outcomeVerified: false,
      verificationBasis: 'Fresh OmniCode index and task-query retrieval are recorded; neither verifies task acceptance or artifact behavior',
      observedAt: iso(),
    };
    const eventType = !postIndexOk ? 'repo_reindex_failed'
      : postRetrievalOk ? 'repo_reindexed' : 'repo_retrieval_failed';
    this.addEvent(job, eventType,
      'omnipurp', observed.ok ? 'post-execution repository observation and task-query retrieval recorded' : observed.reason,
      job.repoFeedback);
    this.persist(job);
  }

  async runJob(job) {
    job.startedAt = now();
    job.state = 'running';
    this.addEvent(job, 'started', 'kernel', job.dryRun ? 'contract preview' : job.route);
    this.persist(job);

    // A planned OmniCode sequence is not repository ingestion. Run the index
    // before delegation and retain its actual MCP receipt on this job.
    if (job.request?.repoPath && !job.dryRun && omnicodeBridge?.indexRepository) {
      const indexed = await omnicodeBridge.indexRepository(job.request.repoPath, {
        retrievalQuery: job.goal,
      });
      job.request.omnicodeIndex = indexed;
      this.addEvent(job, indexed.ok ? 'repo_indexed' : 'repo_index_unavailable',
        'omnipurp', indexed.ok ? `${indexed.receipt.totalIndexedFiles} files indexed` : indexed.reason,
        indexed.ok ? {
          index: indexed.receipt,
          retrieval: indexed.search?.receipt || null,
        } : { reason: indexed.reason, detail: indexed.detail || null });
      this.persist(job);
    }
    if (job.request?.repoPath && !job.dryRun && !job.request.omnicodeIndex?.ok) {
      const failure = job.request.omnicodeIndex || { reason: 'OMNIPURP_BRIDGE_UNAVAILABLE' };
      job.state = 'blocked';
      job.finishedAt = now();
      job.finalReport = [
        '# API Harness Blocked: Repository Context Unavailable',
        '',
        `Goal: ${job.goal}`,
        `Repo: ${job.request.repoPath}`,
        `Reason: ${failure.reason}`,
        `Detail: ${typeof failure.detail === 'string' ? failure.detail : JSON.stringify(failure.detail || null)}`,
        '',
        'No repository work was delegated because OmniPurp could not provide a successful pre-run index and retrieval context.',
      ].join('\n');
      this.addEvent(job, 'blocked', 'omnipurp-intake', failure.reason, { reason: failure.reason, detail: failure.detail || null });
      this.finishJob(job);
      return job;
    }
    const intake = job.request?.omnicodeIntake;
    if (
      job.request?.repoPath &&
      (!job.request.omnicodeIndex?.ok || (intake && intake.destructiveRepairAllowed === false)) &&
      isDestructiveRepoGoal(job.goal)
    ) {
      job.state = 'blocked';
      job.finishedAt = now();
      job.finalReport = [
        '# API Harness Blocked By OmniCode Repair Governor',
        '',
        `Goal: ${job.goal}`,
        `Repo: ${job.request.repoPath}`,
        `Reason: ${job.request.omnicodeIndex?.reason || intake?.repairGovernor?.reason || 'repair governor blocked destructive repo work'}`,
        `Unknown files: ${intake?.proofPayload?.unknownFiles ?? 'unknown'}`,
        `Blocking repair gaps: ${intake?.proofPayload?.blockingRepairGaps ?? 'unknown'}`,
        '',
        'The job was not delegated to swarm. Run a non-destructive audit/planning job or clear the OmniCode repair gaps first.',
      ].join('\n');
      this.addEvent(job, 'blocked', 'omnicode-repair-governor', job.request.omnicodeIndex?.reason || intake?.repairGovernor?.reason || 'destructive repo job blocked', { intake, index: job.request.omnicodeIndex });
      this.finishJob(job);
      return job;
    }

    if (job.dryRun) {
      job.plan = [
        {
          index: 0,
          state: 'planned',
          description: job.goal,
          routeIntent: job.contract.routeIntent,
          preferredAgents: job.contract.preferredAgents || [],
          gates: job.contract.gates || [],
        },
      ];
      job.finalReport = [
        '# API Harness Contract Preview',
        '',
        `Goal: ${job.goal}`,
        `Route intent: ${job.contract.routeIntent || 'general'}`,
        `Preferred agents: ${(job.contract.preferredAgents || []).join(', ') || 'default tower routing'}`,
        `Verification gates: ${(job.contract.gates || []).join(', ') || 'none'}`,
      ].join('\n');
      job.state = 'completed';
      job.finishedAt = now();
      this.addEvent(job, 'completed', 'kernel', 'contract preview generated');
      this.finishJob(job);
      return job;
    }

    if (job.route === 'deep-research-group') {
      if (!deepResearchGroup || typeof deepResearchGroup.runGroupResearch !== 'function') {
        throw new Error('deep research group unavailable for kernel route');
      }
      const opts = job.request?.researchOptions || {};
      this.addEvent(job, 'research_sources_started', 'deep-research-group', 'collecting source pack');
      const run = await deepResearchGroup.runGroupResearch({
        ...opts,
        query: opts.query || job.goal,
      });
      job.researchRun = {
        ok: run.ok,
        mode: run.mode,
        query: run.query,
        depth: run.depth,
        requestedModelCount: run.requestedModelCount,
        freeModelCount: run.freeModelCount,
        memberCount: run.memberCount,
        successCount: run.successCount,
        sourceCount: run.sources?.pages?.length || 0,
        sources: (run.sources?.pages || []).map(page => ({
          url: page.url,
          ok: !page.error,
          error: page.error || null,
        })),
        members: (run.members || []).map(member => ({
          model: member.model,
          name: member.name,
          status: member.status,
          error: member.error || null,
          startedAt: member.startedAt,
          completedAt: member.completedAt,
        })),
        synthesisError: run.synthesisError || null,
        createdAt: run.createdAt,
      };
      job.finalReport = deepResearchGroup.formatReport(run);
      job.state = run.ok ? 'completed' : 'failed';
      job.finishedAt = now();
      this.addEvent(
        job,
        run.ok ? 'research_group_complete' : 'research_group_failed',
        'deep-research-group',
        `${run.successCount}/${run.memberCount} models answered`,
        job.researchRun
      );
      this.finishJob(job);
      return job;
    }

    if (job.route === 'swarm-coordinator') {
      const coord = this.swarmCoordinator;
      if (!coord) throw new Error('swarm coordinator unavailable for kernel route');
      const missionId = `${job.id}-mission`;
      job.linkedMissionId = missionId;
      job.state = 'delegated';
      this.addEvent(job, 'delegated', 'swarm-coordinator', missionId);
      this.persist(job);

      // Use coordinateMission (awaited) so we get real results back
      const coordinateFn = typeof coord.coordinateMission === 'function'
        ? coord.coordinateMission.bind(coord)
        : typeof coord.startMission === 'function'
          ? coord.startMission.bind(coord)
          : null;
      if (!coordinateFn) throw new Error('swarm coordinator missing coordinateMission/startMission');

      const mission = await coordinateFn(missionId, job.goal, {
        workflowId: job.id,
        intent: job.contract.routeIntent || 'api-harness-flow',
        memoryContext: omnicodeBridge?.formatRepositoryContext(job.request.omnicodeIndex) || '',
        source: job.request.source,
        repoPath: job.request.repoPath,
      });

      const synthesis = mission.synthesis?.summary || mission.result || '';
      const subtaskOutputs = (mission.subtasks || [])
        .filter(s => s.status === 'completed' && s.output)
        .map(s => `### ${s.agent} (${s.domain})\n${s.output}`)
        .join('\n\n');
      const failedSubtasks = (mission.subtasks || [])
        .filter(s => s.status === 'failed')
        .map(s => ({
          id: s.id,
          agent: s.agent,
          domain: s.domain,
          error: s.error || null,
          validation: s.validation || null,
        }));
      const completedCount = (mission.subtasks || []).filter(s => s.status === 'completed').length;
      const subtaskCount = mission.subtasks?.length || 0;
      const isMissionFailed = mission.status !== 'completed' || failedSubtasks.length > 0 ||
        subtaskCount === 0 || completedCount !== subtaskCount;
      const missionHeadline = isMissionFailed
        ? `Mission failed - ${failedSubtasks.length}/${subtaskCount} subtasks failed, ${completedCount}/${subtaskCount} completed`
        : `Mission completed - ${completedCount}/${subtaskCount} subtasks`;
      const failureReport = failedSubtasks.length
        ? [
            '## Failed Lanes',
            '',
            ...failedSubtasks.map(s => [
              `- ${s.agent} (${s.domain})`,
              `  Error: ${s.error || 'unknown'}`,
              s.validation?.reason ? `  Validation: ${s.validation.reason}` : null,
              Array.isArray(s.validation?.missingFiles) && s.validation.missingFiles.length
                ? `  Missing file citations: ${s.validation.missingFiles.slice(0, 8).join(', ')}`
                : null,
            ].filter(Boolean).join('\n')),
          ].join('\n')
        : '';

      job.linkedMission = {
        missionId: mission.missionId || missionId,
        status: mission.status,
        subtaskCount: mission.subtasks?.length || 0,
        completedSubtasks: (mission.subtasks || []).filter(s => s.status === 'completed').length,
        failedSubtasks: failedSubtasks.length,
        failures: failedSubtasks,
        agentsUsed: [...new Set((mission.subtasks || []).map(s => s.agent))],
        metrics: mission.metrics || {},
      };
      job.finalReport = [
        synthesis || `Mission completed — ${job.linkedMission.completedSubtasks}/${job.linkedMission.subtaskCount} subtasks`,
        subtaskOutputs ? `\n\n---\n\n${subtaskOutputs}` : '',
      ].join('').trim();
      job.finalReport = [
        synthesis || missionHeadline,
        failureReport ? `\n\n${failureReport}` : '',
        subtaskOutputs ? `\n\n---\n\n${subtaskOutputs}` : '',
      ].join('').trim();
      job.state = isMissionFailed ? 'failed' : 'completed';
      job.finishedAt = now();
      await this.recordRepoFeedback(job);
      this.addEvent(job, job.state === 'completed' ? 'completed' : 'failed', 'swarm-coordinator',
        `${job.linkedMission.completedSubtasks}/${job.linkedMission.subtaskCount} subtasks`);
      this.finishJob(job);
      return job;
    }

    const engine = createHarness({
      rootDir: this.rootDir,
      checkpointDir: this.harnessCheckpointDir,
      maxIterations: job.options.maxIterations,
      maxRetriesPerSubtask: job.options.maxRetriesPerSubtask,
    });
    job.engine = engine;

    engine.on('start', engineJob => {
      job.engineJobId = engineJob.id;
      this.addEvent(job, 'engine_started', 'harness-engine', engineJob.id);
      this.persist(job);
    });
    engine.on('trace', entry => {
      this.addEvent(job, entry.event || 'trace', entry.stage || 'harness-engine', entry.summary || '', entry);
    });
    engine.on('log', entry => {
      this.addEvent(job, `log_${entry.level || 'info'}`, 'harness-engine', entry.message || '', entry);
    });
    engine.on('state', engineJob => {
      job.state = mapEngineState(engineJob.state);
      job.plan = JSON.parse(JSON.stringify(engineJob.plan || []));
      this.persist(job);
    });
    engine.on('checkpoint', engineJob => {
      job.engineJobId = engineJob.id;
      job.engineCheckpoint = engineJob.checkpoint || null;
      job.state = mapEngineState(engineJob.state);
      job.plan = JSON.parse(JSON.stringify(engineJob.plan || []));
      if (engineJob.recoveryRequired) job.recovery = {
        required: true,
        ...engineJob.recoveryRequired,
      };
      this.persist(job);
    });

    const repoContext = omnicodeBridge?.formatRepositoryContext(job.request.omnicodeIndex) || '';
    const final = await engine.run(job.goal, { repoContext, repoPath: job.request.repoPath });
    return this.completeEngineJob(job, final);
  }

  async completeEngineJob(job, final) {
    if (final.state === 'recovery_required') {
      job.state = 'recovery_required';
      job.recovery = { required: true, ...(final.recoveryRequired || {}) };
      job.plan = JSON.parse(JSON.stringify(final.plan || job.plan));
      job.finishedAt = null;
      delete job.engine;
      this.active.delete(job.id);
      this.archive.set(job.id, job);
      this.addEvent(job, 'recovery_required', 'harness-engine', job.recovery.message || 'execution reconciliation required', job.recovery);
      this.persist(job);
      this.emit('job', publicSnapshot(job));
      return job;
    }
    job.state = mapEngineState(final.state);
    job.plan = final.plan || job.plan;
    if (job.state === 'blocked') {
      job.stallRequired = final.stallRequired || job.stallRequired || null;
    }
    job.finalReport = final.finalReport;
    job.engineJobId = final.id || job.engineJobId;
    job.finishedAt = final.finishedAt || now();
    job.persisted = final.persisted;
    delete job.engine;
    await this.recordRepoFeedback(job);
    const eventType = job.state === 'completed' ? 'completed'
      : job.state === 'partial' ? 'partial'
        : job.state === 'stopped' ? 'stopped'
          : job.state === 'blocked' ? 'blocked' : 'failed';
    this.addEvent(job, eventType, 'harness-engine', `engine finished as ${final.state}`,
      job.state === 'blocked' ? job.stallRequired : undefined);
    this.finishJob(job);
    return job;
  }

  async failJob(job, error) {
    job.state = 'failed';
    job.error = error?.message || String(error);
    job.finishedAt = now();
    delete job.engine;
    this.addEvent(job, 'failed', 'kernel', job.error);
    await this.recordRepoFeedback(job);
    this.finishJob(job);
  }

  finishJob(job) {
    this.persist(job);
    this.active.delete(job.id);
    this.archive.set(job.id, job);
    this.emit('job', publicSnapshot(job));
    // Self-training hook: every finished job is a training trajectory.
    // The buffer is best-effort and never throws — a disk failure here
    // does not break the runtime. Disabled by setting
    // PURPCLAW_TRAINING_DISABLED=1 in .env.
    try {
      const { TrainingBuffer } = require('./training-buffer');
      if (!this._trainingBuffer) this._trainingBuffer = new TrainingBuffer();
      this._trainingBuffer.record(job, { source: 'api-harness-kernel' });
    } catch (e) { /* swallow — training must not break runtime */ }
  }

  addEvent(job, type, stage, message, detail) {
    const event = {
      at: now(),
      iso: iso(),
      type,
      stage,
      message,
      detail,
    };
    job.events.push(event);
    if (job.events.length > MAX_EVENTS) job.events.shift();
    this.emit('event', { jobId: job.id, event, job: publicSnapshot(job) });
  }

  persist(job) {
    try {
      ensureArchiveDir(this.archiveDir);
      const filePath = path.join(this.archiveDir, `${job.id}.json`);
      const clean = { ...job };
      delete clean.engine;
      fs.writeFileSync(filePath, JSON.stringify(clean, null, 2));
      job.kernelPersisted = { path: filePath };
    } catch (error) {
      job.kernelPersisted = { error: error.message };
    }
  }

  /** Durable admission/start-intent write. Unlike best-effort lifecycle snapshots,
   * an accepted external operation must not be acknowledged before this succeeds. */
  persistRequired(job) {
    ensureArchiveDir(this.archiveDir);
    const filePath = path.join(this.archiveDir, `${job.id}.json`);
    const tempPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const clean = { ...job };
    delete clean.engine;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(clean, null, 2));
      fs.renameSync(tempPath, filePath);
      job.kernelPersisted = { path: filePath };
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch {}
      throw error;
    }
  }
}

let singleton = null;

function createApiHarnessKernel(options = {}) {
  return new ApiHarnessKernel(options);
}

function getApiHarnessKernel(options = {}) {
  if (!singleton) singleton = createApiHarnessKernel(options);
  return singleton;
}

module.exports = {
  ApiHarnessKernel,
  createApiHarnessKernel,
  getApiHarnessKernel,
  publicSnapshot,
};
