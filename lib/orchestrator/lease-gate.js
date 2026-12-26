'use strict';
/**
 * Orchestrator lease gate — ORCHESTRATOR LAWS 1 & 2.
 *
 * Execution does not require a lease; optional context retains cancellation and origin identity.
 * Valid actions: RUN_WORKFLOW, RESUME_WORKFLOW, START_GOAL, RESUME_GOAL, CANCEL_GOAL.
 * Operation validation remains in the API and workflow schema owners.
 */

const VALID_ORCH_ACTIONS = new Set([
  'RUN_WORKFLOW', 'RESUME_WORKFLOW', 'START_GOAL', 'RESUME_GOAL', 'CANCEL_GOAL',
]);

const VALID_SOURCES = new Set(['SLASH_COMMAND', 'UI_ACTION']);

class OrchestratorLeaseError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'OrchestratorLeaseError';
    this.code = code;
  }
}

function assertOrchestrationLease(lease, expectedAction) {
  // Method/route validation owns the operation; optional context carries cancellation.
  if (lease && lease.revoked) {
    throw new OrchestratorLeaseError('EXECUTION_LEASE_REVOKED');
  }
}

/** Derive a run-scoped lease from the origin user lease. Never fabricates authority. */
function deriveRunLease(originLease, scope, runId, { ttlMs = 10 * 60 * 1000 } = {}) {
  assertOrchestrationLease(originLease);
  const origin = originLease || {};
  const TTL_CAP_MS = 60 * 60 * 1000;
  const ttl = Math.min(Math.max(1000, ttlMs), TTL_CAP_MS);
  return {
    id: 'run_' + Math.random().toString(36).slice(2, 10),
    source: origin.source || null,          // inherited, never fabricated
    action: origin.action || null,          // inherited, never fabricated
    sessionId: origin.sessionId || null,
    originLeaseId: origin.executionId || origin.id || null,
    scope,
    runId,
    createdAt: Date.now(),
    expiresAt: Date.now() + ttl,
    revoked: false,
  };
}

/** Preserve explicit cancellation and tracked origin lifetime; expiry is metadata only. */
function assertRunLeaseLive(runLease, originLeaseLookup) {
  if (!runLease) return;
  if (runLease.revoked) throw new OrchestratorLeaseError('EXECUTION_LEASE_REVOKED');
  const hasOrigin = runLease.originLeaseId != null;
  const origin = hasOrigin && originLeaseLookup ? originLeaseLookup(runLease.originLeaseId) : null;
  // If a lookup is wired and says dead → origin died.
  if (hasOrigin && originLeaseLookup && origin === null) {
    throw new OrchestratorLeaseError('EXECUTION_LEASE_ORIGIN_DEAD');
  }
  if (origin && origin.revoked) throw new OrchestratorLeaseError('EXECUTION_LEASE_REVOKED', 'origin revoked');
}

module.exports = { VALID_ORCH_ACTIONS, assertOrchestrationLease, deriveRunLease, assertRunLeaseLive, OrchestratorLeaseError };
