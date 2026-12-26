'use strict';

/**
 * lib/turn-state.js — canonical active-turn state for the PURPCLAW runtime.
 *
 * Single source of truth for cockpit's STEER / QUEUE / REPLACE UI.
 * Backed by priority-steer.js (interrupt + queue) and the active job registry.
 *
 * Turn states:
 *   IDLE        — no turn running
 *   PLANNING    — LLM is deliberating
 *   EXECUTING   — tools running
 *   WAITING_TOOL — waiting for async tool result
 *   CONTINUING  — model announced next step, awaiting tool call
 *   STEER_PENDING — operator steer received, awaiting safe boundary
 *   REPLANNING  — replan in progress (continuation watchdog)
 *   FINALISING  — turn complete, writing memory/provenance
 *
 * Terminal states (no further work unless superseded):
 *   COMPLETE / FAILED / CANCELLED / SUPERSEDED / HELD
 */

const PSTEER = (() => {
  try { return require('./priority-steer'); } catch { return null; }
})();

// Track the currently active logical turnId.
// Updated by the agent loop via setActiveTurnId().
let _activeTurnId = null;
let _activeTurnState = 'IDLE';     // IDLE | PLANNING | EXECUTING | WAITING_TOOL | CONTINUING | STEER_PENDING | REPLANNING | FINALISING
let _activeIntentId = null;
let _turnStartedAt = null;
let _releaseReason = null;

// Kernel job state — updated by the coordinator / chat lane
let _kernelJobId = null;
let _kernelJobState = null; // running | queued | completed | failed

// Continuation watchdog counters (per turn)
let _continuationStalledCount = 0;

/**
 * Mark the beginning of a new logical turn.
 */
function beginTurn(turnId, intentId) {
  _activeTurnId = turnId;
  _activeIntentId = intentId;
  _activeTurnState = 'PLANNING';
  _turnStartedAt = Date.now();
  _releaseReason = null;
  _continuationStalledCount = 0;
  _kernelJobId = null;
  _kernelJobState = null;
  if (PSTEER) PSTEER.turnStarted();
}

/**
 * Transition to a new turn state.
 */
function setTurnState(state) {
  _activeTurnState = state;
}

/**
 * Record the active kernel job for this turn.
 */
function setKernelJob(jobId, jobState) {
  _kernelJobId = jobId;
  _kernelJobState = jobState;
}

/**
 * Finalize the current turn.
 */
function endTurn(reason) {
  _activeTurnState = reason === 'complete' ? 'COMPLETE'
    : reason === 'failed' ? 'FAILED'
    : reason === 'cancelled' ? 'CANCELLED'
    : reason === 'superseded' ? 'SUPERSEDED'
    : 'COMPLETE';
  _releaseReason = reason;
  if (PSTEER) PSTEER.turnEnded();
  // Mirror the turn lifecycle into the durable spine as a temporal memory
  // (when things happened). Best-effort: never break turn finalization.
  try {
    const gw = require('./memory-gateway');
    Promise.resolve(gw.record({
      layer: 'temporal',
      kind: 'turn-lifecycle',
      source: 'tool-runtime',
      verified: true,
      importance: reason === 'complete' ? 0.4 : 0.6,
      scope: { sessionId: null, turnId: _activeTurnId, evidence: 'turn-state endTurn' },
      content: { text: `Turn ${_activeTurnId || '(anon)'} ended: ${_activeTurnState} (${reason})` },
    })).catch(() => {});
  } catch { /* spine mirror is best-effort */ }
  // Keep IDs visible after end for receipt purposes
}

/**
 * Increment continuation-stall counter.
 */
function recordContinuationStall() {
  _continuationStalledCount++;
}

/**
 * STEER: interrupt current turn, inject operator steer at next safe boundary.
 * Returns { ok, interruptPending, steerId }
 */
function steer(message, metadata = {}) {
  if (!PSTEER) return { ok: false, error: 'priority-steer unavailable' };
  const result = PSTEER.interrupt(`[operator steer] ${message}`);
  _activeTurnState = 'STEER_PENDING';
  return {
    ok: true,
    interruptPending: true,
    steerId: `steer_${Date.now().toString(36)}`,
    message,
    metadata,
    boundTurnId: _activeTurnId,
    boundIntentId: _activeIntentId,
  };
}

/**
 * QUEUE: add message to queue for execution after current turn completes.
 * Returns { ok, queueId, position }
 */
function queueMessage(message, metadata = {}) {
  if (!PSTEER) return { ok: false, error: 'priority-steer unavailable' };
  try {
    const item = PSTEER.queueNext(message, {
      priority: 'normal',
      tags: ['queued'],
      context: { ...metadata, _queuedAt: new Date().toISOString() },
    });
    return {
      ok: true,
      queueId: item.id,
      position: PSTEER.peekQueue().length,
      message,
      metadata,
      boundAfterTurnId: _activeTurnId,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * REPLACE: cancel current turn + queue replacement.
 * Returns { ok, supersededTurnId, queueId }
 */
function replace(message, metadata = {}) {
  if (!_activeTurnId) {
    // No active turn — just send as new
    return { ok: false, error: 'no active turn to replace' };
  }
  if (!PSTEER) return { ok: false, error: 'priority-steer unavailable' };
  const supersededId = _activeTurnId;
  // Interrupt immediately
  PSTEER.interrupt(`[operator replace] ${message}`);
  // Queue replacement message
  let queueItem;
  try {
    queueItem = PSTEER.queueNext(message, {
      priority: 'high',
      tags: ['replace'],
      context: { ...metadata, _replacesTurnId: supersededId, _queuedAt: new Date().toISOString() },
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  _activeTurnState = 'SUPERSEDED';
  return {
    ok: true,
    supersededTurnId: supersededId,
    queueId: queueItem.id,
    queuePosition: PSTEER.peekQueue().length,
    message,
  };
}

/**
 * Get the authoritative active-turn snapshot for the API.
 */
function activeTurnStatus() {
  const psteerState = PSTEER ? PSTEER.steerStatus() : { interrupting: false, queueSize: 0, queue: [], activeTurn: false };
  const terminalStates = ['COMPLETE', 'FAILED', 'CANCELLED', 'SUPERSEDED', 'HELD'];
  const isTerminal = terminalStates.includes(_activeTurnState);
  const isActive = _activeTurnId !== null && !isTerminal;

  return {
    active: isActive,
    turnId: _activeTurnId,
    intentId: _activeIntentId,
    state: _activeTurnState,
    terminal: isTerminal,
    releaseReason: _releaseReason,
    startedAt: _turnStartedAt,
    ageMs: _turnStartedAt ? Date.now() - _turnStartedAt : null,
    kernelJobId: _kernelJobId,
    kernelJobState: _kernelJobState,
    continuationStalledCount: _continuationStalledCount,
    // PSTEER integration
    steer: {
      interruptPending: psteerState.interrupting,
      interruptReason: psteerState.interruptReason || null,
      queueSize: psteerState.queueSize,
      queue: psteerState.queue.map(item => ({
        id: item.id,
        status: item.status,
        queuedAt: item.queuedAt,
        // Don't leak directive content in the status endpoint
        preview: String(item.directive || '').slice(0, 60),
      })),
    },
    // UI affordances derived from state
    canSteer: isActive && !psteerState.interrupting,
    canQueue: isActive || true,        // always can queue, even when idle
    canReplace: isActive,
    sendMode: isActive ? 'STEER' : 'SEND',  // default send mode
    queueDepth: psteerState.queueSize,
  };
}

module.exports = {
  beginTurn,
  setTurnState,
  setKernelJob,
  endTurn,
  recordContinuationStall,
  steer,
  queueMessage,
  replace,
  activeTurnStatus,
};
