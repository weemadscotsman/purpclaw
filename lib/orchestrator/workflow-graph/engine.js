'use strict';
/**
 * WorkflowEngine — DAG executor. Lease re-asserted before EVERY node (H4).
 * Save before AND after every node. Condition edges activate only the matching branch.
 */
const { validateWorkflow, topologicalOrder } = require('./schema');
const { handlers } = require('./node-types');
const { assertOrchestrationLease, deriveRunLease, assertRunLeaseLive, OrchestratorLeaseError } = require('../lease-gate');

const DEFAULT_NODE_TIMEOUT_MS = 120 * 1000;
const MAX_NODE_TIMEOUT_MS = 10 * 60 * 1000;

class WorkflowEngine {
  constructor({ stateStore, emit = () => {}, LLM, executeCapability, loadWorkflow, runWorkflow, originLeaseLookup, nodeHandlers } = {}) {
    this.stateStore = stateStore;
    this.emit = emit;
    this.deps = { LLM, executeCapability, loadWorkflow, runWorkflow };
    this.originLeaseLookup = originLeaseLookup || null;
    this.nodeHandlers = { ...handlers, ...(nodeHandlers || {}) };
  }

  async run(workflow, originLease, opts = {}) {
    assertOrchestrationLease(originLease, opts.resumeRunId ? 'RESUME_WORKFLOW' : 'RUN_WORKFLOW');
    validateWorkflow(workflow);

    let rec;
    if (opts.resumeRunId) {
      rec = this.stateStore.load(opts.resumeRunId);
      if (!rec) throw Object.assign(new Error('run not found: ' + opts.resumeRunId), { code: 'ORCH_RUN_NOT_FOUND' });
      if (rec.workflowId !== workflow.id) throw Object.assign(new Error('workflow mismatch'), { code: 'ORCH_RUN_WORKFLOW_MISMATCH' });
      if (rec.status === 'COMPLETED') throw Object.assign(new Error('already completed'), { code: 'ORCH_RUN_ALREADY_COMPLETED' });
      Object.assign(rec.humanInput, opts.humanInput || {});
      // H6 at-least-once: RUNNING nodes re-execute
      for (const [id, st] of Object.entries(rec.nodes)) {
        if (st.status === 'RUNNING') st.status = 'PENDING';
      }
    } else {
      rec = this.stateStore.create(workflow.id, originLease);
    }

    const runLease = deriveRunLease(originLease, workflow.scope || null, rec.runId, { ttlMs: opts.ttlMs });
    this.stateStore.journal(rec.runId, { event: 'lease-derived', leaseId: runLease.id });

    const order = topologicalOrder(workflow);
    const byId = new Map(workflow.nodes.map((n) => [n.id, n]));
    const activated = new Set(rec.active && rec.active.length ? rec.active : [order[0]]);
    const cancelled = { flag: false };

    for (const nodeId of order) {
      if (cancelled.flag) break;
      if (!activated.has(nodeId)) {
        if (!rec.nodes[nodeId]) { rec.nodes[nodeId] = { status: 'SKIPPED' }; }
        continue;
      }
      if (rec.nodes[nodeId] && rec.nodes[nodeId].status === 'COMPLETED') continue;

      // H4 cancellation + lease liveness before every node
      assertRunLeaseLive(runLease, this.originLeaseLookup);

      const node = byId.get(nodeId);
      const handler = this.nodeHandlers[node.type];
      if (!handler) {
        rec.nodes[nodeId] = { status: 'FAILED', error: `no handler for type ${node.type}` };
        rec.status = 'FAILED';
        this.stateStore.save(rec);
        this.emit('orch:node:failed', { runId: rec.runId, nodeId, error: 'no handler' });
        throw Object.assign(new Error(`no handler for ${node.type}`), { code: 'ORCH_DEP_MISSING' });
      }

      const timeoutMs = Math.min(node.config && node.config.timeoutMs || DEFAULT_NODE_TIMEOUT_MS, MAX_NODE_TIMEOUT_MS);
      rec.nodes[nodeId] = { status: 'RUNNING', startedAt: new Date().toISOString() };
      rec.active = [...activated];
      this.stateStore.save(rec);
      this.emit('orch:node:start', { runId: rec.runId, nodeId, type: node.type });

      // H8 OBSERVABILITY — heartbeat + budget snapshot from the canonical loop.
      const startedAtMs = Date.now();
      const hb = setInterval(() => this.emit('orch:node:heartbeat', {
        runId: rec.runId, workflowId: rec.workflowId, nodeId,
        type: node.type, state: 'RUNNING',
        elapsedMs: Date.now() - startedAtMs,
        attempt,
        timestamp: new Date().toISOString(),
      }), 5000);
      if (hb.unref) hb.unref();
      const emitBudget = () => this.emit('orch:budget', {
        runId: rec.runId, workflowId: rec.workflowId, nodeId,
        state: rec.status, timestamp: new Date().toISOString(),
        elapsedMs: Date.now() - startedAtMs, attempt,
        nodesCompleted: Object.values(rec.nodes).filter(n => n.status === 'COMPLETED').length,
        nodesFailed: Object.values(rec.nodes).filter(n => n.status === 'FAILED').length,
      });
      try { emitBudget(); } catch (_) {}

      // H5 node retry (tool/llm only)
      const retryMax = (node.type === 'tool' || node.type === 'llm') ? ((node.retry && node.retry.max) || 0) : 0;
      const backoffMs = (node.retry && node.retry.backoffMs) || 250;
      let attempt = 0;
      for (;;) {
        try {
          const ctx = {
            context: rec.context,
            humanInput: rec.humanInput,
            runLease,
            originLease,
            runId: rec.runId,
            emit: (evt, payload) => this.emit(evt, payload),
            _cancelFlag: cancelled,
          };
          const output = await withTimeout(
            handler(node, ctx, this.deps),
            timeoutMs,
            `node ${nodeId} timeout`,
          );
          // waiting → park
          if (output && output.waiting) {
            rec.nodes[nodeId] = { status: 'WAITING_HUMAN', inputKey: output.inputKey, prompt: output.prompt };
            rec.status = 'WAITING_HUMAN';
            rec.active = [...activated];
            this.stateStore.save(rec);
            clearInterval(hb); this.emit('orch:waiting', { runId: rec.runId, nodeId, inputKey: output.inputKey, prompt: output.prompt });
            return { runId: rec.runId, status: 'WAITING_HUMAN', inputKey: output.inputKey };
          }
          rec.context[nodeId] = truncate(output);
          rec.nodes[nodeId] = { status: 'COMPLETED', finishedAt: new Date().toISOString(), attempt };
          this._activateOutgoing(workflow, nodeId, output, activated);
          this.stateStore.save(rec);
          clearInterval(hb); this.emit('orch:budget', { runId: rec.runId, workflowId: rec.workflowId, nodeId, state: 'COMPLETED', timestamp: new Date().toISOString(), elapsedMs: Date.now() - startedAtMs, attempt });
          this.emit('orch:node:done', { runId: rec.runId, nodeId, type: node.type });
          break;
        } catch (err) {
          attempt++;
          if (attempt <= retryMax) {
            assertRunLeaseLive(runLease, this.originLeaseLookup); // H5 retries re-assert lease
            await sleep(backoffMs * attempt);
            continue;
          }
          rec.nodes[nodeId] = { status: 'FAILED', error: String(err.message || err), attempt };
          rec.status = 'FAILED';
          this.stateStore.save(rec);
          clearInterval(hb); this.emit('orch:node:failed', { runId: rec.runId, nodeId, error: String(err.message || err) });
          this.emit('orch:failed', { runId: rec.runId, error: String(err.message || err) });
          throw err;
        }
      }
    }

    if (!cancelled.flag) {
      rec.status = 'COMPLETED';
      this.stateStore.save(rec);
      this.emit('orch:done', { runId: rec.runId, kind: 'workflow', status: 'COMPLETED' });
    }
    return { runId: rec.runId, status: rec.status, context: rec.context };
  }

  _activateOutgoing(workflow, fromNodeId, output, activated) {
    const outgoing = (workflow.edges || []).filter((e) => e.from === fromNodeId);
    const isCondition = workflow.nodes.find((n) => n.id === fromNodeId)?.type === 'condition';
    for (const e of outgoing) {
      if (isCondition) {
        const branch = output && output.branch;
        if (e.branch && branch && e.branch[branch] === e.to) activated.add(e.to);
        else if (!e.branch) activated.add(e.to); // always-edge
      } else {
        // non-condition nodes ignore then/else semantics
        activated.add(e.to);
      }
    }
  }
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error(message), { code: 'ORCH_NODE_TIMEOUT' })), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// H9 context cap
function truncate(value, cap = 256 * 1024) {
  try {
    const s = JSON.stringify(value);
    if (s.length <= cap) return value;
    return JSON.parse(s.slice(0, cap));
  } catch {
    return { truncated: true };
  }
}

module.exports = { WorkflowEngine, OrchestratorLeaseError };
