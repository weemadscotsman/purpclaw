'use strict';

/**
 * lib/execution-trace.js
 *
 * Durable execution trace logger for PURPCLAW.
 *
 * Every tool invocation creates a trace event. Trace survives completion,
 * failure, reload, and retry. Events are written to disk (JSON lines) so
 * the operator can inspect exactly what happened after the fact.
 *
 * Status vocabulary (tight, canonical):
 *   QUEUED · RUNNING · SUCCESS · OUTCOME_UNKNOWN · RETRYING
 *   RECOVERING · FALLBACK · BLOCKED · TIMED_OUT · LOOPING
 *   BUDGET_EXTENDED · WAITING_APPROVAL · CANCELLED · FAILED
 *
 * UNKNOWN IS NOT FAILED. OUTCOME_UNKNOWN means "we do not know whether
 * reality changed." Recovery is attempted before any terminal state is set.
 *
 * Progress detection:
 *   A run is "making progress" if at least one of:
 *   - a file was created / modified / deleted
 *   - a test ran and produced a new result
 *   - a state transition occurred (PLANNING→EXECUTING→VERIFYING)
 *   - a new endpoint / API route responded successfully
 *   - a tool returned evidence not seen in prior calls
 *   - failed test count decreased
 *
 *   Mere repetition of read / head / tail on the same target
 *   does NOT count as progress.
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TRACE_DIR = path.join(process.cwd(), '.purpclaw', 'traces');

// ── Schema ──────────────────────────────────────────────────────────────────────

/**
 * Create a new trace session. Returns the runId.
 */
function beginTrace({ turnId, intentId, model, provider, prompt }) {
  const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const traceFile = path.join(TRACE_DIR, `${runId}.jsonl`);
  fs.mkdirSync(path.dirname(traceFile), { recursive: true });

  const session = {
    runId,
    turnId,
    intentId,
    model,
    provider,
    startedAt: new Date().toISOString(),
    status: 'RUNNING',
    prompt: String(prompt || '').slice(0, 500),
    events: [],
    stats: {
      totalCalls: 0,
      toolCalls: 0,
      filesRead: new Set(),
      filesChanged: new Set(),
      testsRun: 0,
      testsPassed: 0,
      testsFailed: 0,
      budgetExtensions: 0,
      blocked: 0,
      retries: 0,
      lastProgressAt: null,
    },
    stateTransitions: [],  // ['PLANNING','EXECUTING','VERIFYING','CONTINUING'...]
    _traceFile: traceFile,
  };

  _sessions.set(runId, session);
  _activeRunId = runId;
  return runId;
}

/**
 * Record a tool call event.
 */
function traceToolCall({ runId, tool, args, turnId, seq, durationMs, status, resultSummary, errorClass }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return;

  const event = {
    type: 'tool_call',
    seq: session.stats.totalCalls + 1,
    runId,
    turnId,
    timestamp: new Date().toISOString(),
    tool,
    target: _extractTarget(args),
    operation: _classifyOperation(tool, args),
    status,       // RUNNING | SUCCESS | FAILED | BLOCKED | TIMED_OUT | LOOPING
    durationMs,
    resultSummary: String(resultSummary || '').slice(0, 200),
    errorClass,
  };

  session.events.push(event);
  session.stats.totalCalls++;
  // P0 — Use operation class, not tool name. Future native drivers may mutate state
  // without touching any of the named tools; the operation class captures this.
  if (event.operation !== 'read') {
    session.stats.toolCalls++;
  }
  if (event.operation === 'read') {
    const t = event.target;
    if (t) session.stats.filesRead.add(t);
  }
  if (event.operation === 'write') {
    const t = event.target;
    if (t) session.stats.filesChanged.add(t);
  }
  if (tool === 'bash' && args?.command?.includes('jest') || args?.command?.includes('node --test')) {
    session.stats.testsRun++;
    if (status === 'SUCCESS') session.stats.testsPassed++;
    if (status === 'FAILED') session.stats.testsFailed++;
  }

  _appendEvent(session, event);
  return event;
}

/**
 * Record a state transition.
 */
function traceStateTransition({ runId, from, to }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return;

  const event = {
    type: 'state_transition',
    seq: session.events.length + 1,
    runId,
    timestamp: new Date().toISOString(),
    from,
    to,
  };

  session.stateTransitions.push(to);
  session.events.push(event);
  session.stats.lastProgressAt = new Date().toISOString(); // state change = progress
  _appendEvent(session, event);
  return event;
}

/**
 * Operation classification — used for recovery strategy selection.
 * Recovery depends on what kind of action was interrupted.
 */
const OPERATION_CLASS = Object.freeze({
  READ:       'READ',       // read-only observation — safe to retry
  SEARCH:     'SEARCH',     // search — safe to retry, frontier may survive
  NAVIGATION: 'NAVIGATION', // browser navigation — inspect state before replay
  MUTATION:   'MUTATION',   // write/edit/delete — verify reality before replay
  EXECUTION:  'EXECUTION',  // process/spawn/exec — inspect result state before replay
  APPROVAL:   'APPROVAL',   // waiting for operator — survives interruption
  OBSERVATION:'OBSERVATION',// screenshot/window inspect — inspect result state
  OTHER:      'OTHER',
});

/** Classify a tool into an operation class. Extend as new tools are added. */
function classifyOp(tool, args) {
  const t = String(tool || '').toLowerCase();
  if (['read', 'head', 'tail', 'cat', 'stat', 'exists', 'read_file'].includes(t)) return OPERATION_CLASS.READ;
  if (['grep', 'search', 'find', 'web_search', 'search_code'].includes(t)) return OPERATION_CLASS.SEARCH;
  if (['goto', 'click', 'navigate', 'open_url', 'browser_navigate'].includes(t)) return OPERATION_CLASS.NAVIGATION;
  if (['edit', 'write', 'write_file', 'delete', 'remove', 'move', 'copy', 'mkdir', 'rmdir'].includes(t)) return OPERATION_CLASS.MUTATION;
  if (['bash', 'exec', 'shell', 'run', 'spawn', 'kill', 'process_kill', 'process_spawn'].includes(t)) return OPERATION_CLASS.EXECUTION;
  if (['screenshot', 'window_list', 'inspect', 'get_visible_text', 'get_element'].includes(t)) return OPERATION_CLASS.OBSERVATION;
  return OPERATION_CLASS.OTHER;
}

/**
 * Record the durable active-action record BEFORE dispatch.
 *
 * This is the authoritative record of what was in flight when an interruption
 * occurred. Recovery MUST read this record — not infer from "last tool seen"
 * or chat history.
 *
 * Schema:
 *   missionId, runId, stepId, parentStepId, operationId
 *   tool, canonicalArgs, canonicalArgsHash
 *   classification (READ|MUTATION|EXECUTION|NAVIGATION|OBSERVATION|SEARCH|OTHER)
 *   target, expectedPostcondition
 *   state: 'RUNNING'
 *   attempt, startedAt
 */
function traceActiveAction({ runId, missionId, stepId, parentStepId, operationId, tool, args, classification, target, expectedPostcondition, attempt = 1 }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return null;

  const canonicalArgsHash = _shaArgs(args || {});
  const event = {
    type: 'active_action',
    seq: session.events.length + 1,
    runId,
    missionId: missionId || null,
    stepId: stepId || null,
    parentStepId: parentStepId || null,
    operationId: operationId || `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    tool,
    args: _safeArgs(args),           // serialisable copy only — no secrets
    canonicalArgsHash,
    classification: classification || classifyOp(tool, args),
    target: target || _extractTarget(args),
    expectedPostcondition: expectedPostcondition || null,
    state: 'RUNNING',
    attempt,
    startedAt: new Date().toISOString(),
  };

  session.activeAction = event; // in-memory reference for fast recovery lookup
  session.events.push(event);
  _appendEvent(session, event);
  return event;
}

/**
 * Update the active-action record to a terminal state.
 * Call this after SUCCESS, FAILURE, OUTCOME_UNKNOWN, or RECOVERING.
 */
function resolveActiveAction({ runId, state, outcome, outcomeDetail, recoveredAt }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session || !session.activeAction) return null;

  const event = {
    ...session.activeAction,
    type: 'active_action_resolved',
    seq: session.events.length + 1,
    runId: session.runId,
    timestamp: new Date().toISOString(),
    state,            // SUCCESS | OUTCOME_UNKNOWN | FAILED | RECOVERING
    outcome: outcome || null,       // what actually happened
    outcomeDetail: outcomeDetail || null,
    resolvedAt: new Date().toISOString(),
    recoveredAt: recoveredAt || null, // when recovery succeeded (if applicable)
  };

  session.activeAction = null; // clear — no action is currently in flight
  session.events.push(event);
  _appendEvent(session, event);
  return event;
}

/**
 * Record a recovery attempt. Each recovery step produces one of these.
 */
function traceRecoveryEvent({ runId, action, target, status, detail, attempt }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return null;

  const event = {
    type: 'recovery',
    seq: session.events.length + 1,
    runId,
    timestamp: new Date().toISOString(),
    action,     // 'OBSERVE' | 'RETRY' | 'RECONNECT' | 'REMEDIATE' | 'FALLBACK' | 'REPLAN' | 'BLOCK'
    target: target || null,
    status,     // 'attempted' | 'succeeded' | 'failed' | 'skipped'
    detail: detail || null,
    attempt: attempt || 1,
  };

  session.events.push(event);
  _appendEvent(session, event);
  return event;
}

/**
 * Record a budget extension.
 */
function traceBudgetExtended({ runId, reason, newLimit, totalExtensions }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return;

  session.stats.budgetExtensions = totalExtensions;

  const event = {
    type: 'budget_extended',
    seq: session.events.length + 1,
    runId,
    timestamp: new Date().toISOString(),
    reason,
    newLimit,
    totalExtensions,
  };

  session.events.push(event);
  _appendEvent(session, event);
  return event;
}

/**
 * Check if the session is making measurable progress.
 * Returns { progress: boolean, reason: string }
 */
function detectProgress(runId) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return { progress: false, reason: 'no session' };

  const { stats, events } = session;

  // Files were changed = progress
  if (stats.filesChanged.size > 0) {
    return { progress: true, reason: `files changed: ${[...stats.filesChanged].join(', ')}` };
  }

  // Tests were run and failed count decreased = progress
  // (this requires tracking across calls, simplified here)
  if (stats.testsRun > 0) {
    return { progress: true, reason: `${stats.testsRun} tests run (${stats.testsPassed} passed)` };
  }

  // Recent state transition = progress
  if (session.stateTransitions.length > 0) {
    return { progress: true, reason: `state: ${session.stateTransitions[session.stateTransitions.length - 1]}` };
  }

  // Last 5 tool calls all hit the same target with only read/grep = no progress
  const recentEvents = events.filter(e => e.type === 'tool_call').slice(-5);
  if (recentEvents.length >= 3) {
    const targets = new Set(recentEvents.map(e => e.target).filter(Boolean));
    const tools = recentEvents.map(e => e.tool);
    const allSameTarget = targets.size === 1;
    const allReadOnly = tools.every(t => ['read', 'head', 'tail', 'grep', 'glob'].includes(t));
    if (allSameTarget && allReadOnly) {
      return { progress: false, reason: `repeating ${[...targets][0]} without change` };
    }
  }

  // Recent successful tool result = progress
  const recentSuccess = recentEvents.filter(e => e.status === 'SUCCESS');
  if (recentSuccess.length > 0) {
    return { progress: true, reason: `successful calls: ${recentSuccess.length}` };
  }

  return { progress: false, reason: 'no measurable progress detected' };
}

/**
 * End a trace session.
 */
function endTrace({ runId, status, reason, completedAt }) {
  const session = _sessions.get(runId || _activeRunId);
  if (!session) return;

  session.status = status; // RUNNING | SUCCESS | PARTIAL | FAILED | CANCELLED | SUPERSEDED
  session.endedAt = completedAt || new Date().toISOString();
  session.endReason = reason;

  const event = {
    type: 'session_end',
    seq: session.events.length + 1,
    runId,
    timestamp: session.endedAt,
    status,
    reason,
    durationMs: new Date(session.endedAt) - new Date(session.startedAt),
    stats: _serializableStats(session.stats),
  };

  session.events.push(event);
  _appendEvent(session, event);
  _sessions.delete(runId);
  if (_activeRunId === runId) _activeRunId = null;

  return {
    runId,
    status,
    reason,
    stats: _serializableStats(session.stats),
    durationMs: event.durationMs,
  };
}

/**
 * Get trace summary for a runId.
 */
function getTrace(runId) {
  const session = _sessions.get(runId);
  if (session) return _formatSession(session);

  // Try to read from disk
  const traceFile = path.join(TRACE_DIR, `${runId}.jsonl`);
  if (!fs.existsSync(traceFile)) return null;

  const lines = fs.readFileSync(traceFile, 'utf8').split('\n').filter(Boolean);
  const events = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!events.length) return null;

  const first = events[0];
  const last = events[events.length - 1];

  const stats = {
    totalCalls: events.filter(e => e.type === 'tool_call').length,
    // P0 — Use operation class, not tool name. Backwards compat: fall back to tool-name list
    // for events emitted before the operation field was added.
    toolCalls: events.filter(e => e.type === 'tool_call' && (e.operation !== 'read' || ['edit', 'write', 'delete', 'move', 'copy'].includes(e.tool))).length,
    filesRead: [...new Set(events.filter(e => e.type === 'tool_call' && e.target).map(e => e.target))],
    // P0 — Use operation class, not tool name. Backwards compat: fall back to tool-name list
    // for events emitted before the operation field was added.
    filesChanged: [...new Set(events.filter(e => e.type === 'tool_call' && (e.operation === 'write' || ['edit', 'write', 'delete', 'move', 'copy'].includes(e.tool))).map(e => e.target))],
    testsRun: events.filter(e => e.type === 'tool_call' && e.tool === 'bash' && (e.resultSummary?.includes('pass') || e.resultSummary?.includes('fail'))).length,
    budgetExtensions: events.filter(e => e.type === 'budget_extended').length,
    blocked: events.filter(e => e.type === 'tool_call' && e.status === 'BLOCKED').length,
    retries: events.filter(e => e.type === 'tool_call' && e.status === 'RETRYING').length,
  };

  return {
    runId,
    turnId: first?.turnId,
    intentId: first?.intentId,
    model: first?.model,
    provider: first?.provider,
    startedAt: first?.timestamp,
    endedAt: last?.timestamp,
    status: last?.status || 'UNKNOWN',
    endReason: last?.reason,
    durationMs: last?.durationMs,
    events,
    stats,
    stateTransitions: events.filter(e => e.type === 'state_transition').map(e => e.to),
    // Most recent unresolved active_action — what was in flight when this trace was written.
    activeAction: events.filter(e => e.type === 'active_action').pop() || null,
  };
}

// ── Internal ────────────────────────────────────────────────────────────────────

const _sessions = new Map();
let _activeRunId = null;

function _appendEvent(session, event) {
  try {
    fs.appendFileSync(session._traceFile, JSON.stringify(event) + '\n');
  } catch {}
}

function _extractTarget(args) {
  if (!args) return null;
  return args.path || args.file_path || args.target || args.file || args.url || args.command?.slice(0, 80) || null;
}

function _classifyOperation(tool, args) {
  if (['read', 'head', 'tail', 'cat'].includes(tool)) return 'read';
  if (['edit', 'write', 'delete', 'move', 'copy'].includes(tool)) return 'write';
  if (['grep', 'search', 'find'].includes(tool)) return 'search';
  if (['bash', 'shell', 'exec'].includes(tool)) return 'execute';
  if (tool === 'glob') return 'list';
  return classifyOp(tool, args); // delegate to the richer classifier
}

/** SHA-256 fingerprint of canonical serialized args — used for idempotency checking. */
function _shaArgs(args) {
  try {
    // Sort keys for determinism, no trailing commas.
    const canon = JSON.stringify(args || {}, Object.keys(args || {}).sort(), 0);
    const { createHash } = require('crypto');
    return createHash('sha256').update(canon).digest('hex').slice(0, 16);
  } catch {
    return 'hash-unavailable';
  }
}

/** Strip known secret fields before writing to trace — trace is not secret-free. */
const SECRET_PATTERNS = /password|token|secret|api[_-]?key|bearer|auth|credential/i;
function _safeArgs(args) {
  if (!args || typeof args !== 'object') return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (SECRET_PATTERNS.test(k)) out[k] = '[REDACTED]';
    else if (typeof v === 'object' && v !== null) out[k] = _safeArgs(v);
    else out[k] = v;
  }
  return out;
}

function _serializableStats(stats) {
  return {
    totalCalls: stats.totalCalls,
    toolCalls: stats.toolCalls,
    filesRead: [...(stats.filesRead || [])],
    filesChanged: [...(stats.filesChanged || [])],
    testsRun: stats.testsRun,
    testsPassed: stats.testsPassed,
    testsFailed: stats.testsFailed,
    budgetExtensions: stats.budgetExtensions,
    blocked: stats.blocked,
    retries: stats.retries,
  };
}

function _formatSession(session) {
  return {
    runId: session.runId,
    turnId: session.turnId,
    intentId: session.intentId,
    model: session.model,
    provider: session.provider,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    status: session.status,
    endReason: session.endReason,
    durationMs: session.endedAt ? new Date(session.endedAt) - new Date(session.startedAt) : null,
    events: session.events,
    stats: _serializableStats(session.stats),
    stateTransitions: session.stateTransitions,
    activeAction: session.activeAction || null,
  };
}

module.exports = {
  beginTrace,
  traceToolCall,
  traceStateTransition,
  traceBudgetExtended,
  detectProgress,
  endTrace,
  getTrace,
  traceActiveAction,
  resolveActiveAction,
  traceRecoveryEvent,
  OPERATION_CLASS,
  classifyOp,
  TRACE_DIR,
};
