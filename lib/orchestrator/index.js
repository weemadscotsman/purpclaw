'use strict';
/**
 * Orchestrator facade — createOrchestrator(deps).
 * deps: { LLM, executeCapability, emit?, loadWorkflow?, originLeaseLookup?,
 *         dataDir?, llmChat?, goalSafeCapabilities?, redact? }
 */
const path = require('path');
const { WorkflowStateStore } = require('./workflow-graph/state');
const { WorkflowEngine } = require('./workflow-graph/engine');
const { validateWorkflow, topologicalOrder } = require('./workflow-graph/schema');
const { GoalCheckpointStore } = require('./goal-mode/checkpoint');
const { GoalPlanner } = require('./goal-mode/planner');
const { GoalExecutor } = require('./goal-mode/executor');
const { collectStream } = require('./util');

function createOrchestrator(deps = {}) {
  if (!deps.LLM) throw Object.assign(new Error('orchestrator missing LLM dep'), { code: 'ORCH_DEP_MISSING' });
  if (!deps.executeCapability) throw Object.assign(new Error('orchestrator missing executeCapability dep'), { code: 'ORCH_DEP_MISSING' });

  const dataDir = deps.dataDir || path.join(process.cwd(), '.purpclaw', 'orchestrator');
  const emit = deps.emit || (() => {});
  const loadWorkflow = deps.loadWorkflow || (() => null);
  const llmChat = deps.llmChat || (async (messages, opts = {}) =>
    // opts.model with a '/' (e.g. openrouter/free) routes via OpenRouter in
    // streamChat — lets goals escape a rate-limited default provider.
    (await collectStream(deps.LLM.streamChat, { messages, model: opts.model })).text);

  const workflowRuns = new WorkflowStateStore(path.join(dataDir, 'workflows'));
  const goals = new GoalCheckpointStore(path.join(dataDir, 'goals'));

  const planner = new GoalPlanner({ llmChat });
  if (deps.goalSafeCapabilities) {
    // H2: courtesy list in the prompt; code check is law (in executor)
    planner.setAllowlist([...deps.goalSafeCapabilities]);
  }

  const engine = new WorkflowEngine({
    stateStore: workflowRuns,
    emit,
    LLM: deps.LLM,
    executeCapability: deps.executeCapability,
    loadWorkflow,
    runWorkflow: null, // wired below after engine exists
    originLeaseLookup: deps.originLeaseLookup,
  });

  const executor = new GoalExecutor({
    planner,
    checkpointStore: goals,
    executeCapability: deps.executeCapability,
    llmChat,
    emit,
    originLeaseLookup: deps.originLeaseLookup,
    goalSafeCapabilities: deps.goalSafeCapabilities || null,
    redact: deps.redact,
  });

  // H4 subgraph depth cap — checked BEFORE recursing; depth tracked via a module-level counter per chain.
  let currentDepth = 0;
  const rawRunWorkflow = async (wf, originLease, opts = {}) => {
    if (currentDepth + 1 > 3) throw Object.assign(new Error('subgraph nesting limit'), { code: 'ORCH_SUBGRAPH_DEPTH' });
    currentDepth++;
    try { return await engine.run(wf, originLease, opts); }
    finally { currentDepth--; }
  };
  engine.deps.runWorkflow = rawRunWorkflow;

  const api = {
    runWorkflow: (wf, originLease, opts) => rawRunWorkflow(wf, originLease, opts),
    resumeWorkflow: (wf, runId, humanInput, originLease) => engine.run(wf, originLease, { resumeRunId: runId, humanInput }),
    listWorkflowRuns: () => workflowRuns.list(),
    getWorkflowRun: (runId) => workflowRuns.load(runId),
    getWorkflowJournal: (runId) => workflowRuns.journal(runId, {}) && undefined,
    validateWorkflow,
    topologicalOrder,

    startGoal: (goalText, originLease, opts) => executor.start(goalText, originLease, opts),
    cancelGoal: (goalId, originLease) => executor.cancel(goalId, originLease),
    listGoals: () => goals.list(),
    getGoal: (goalId) => goals.load(goalId),
  };
  return api;
}

module.exports = { createOrchestrator };
