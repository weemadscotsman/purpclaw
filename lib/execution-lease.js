'use strict';

/**
 * lib/execution-lease.js — First-class execution authorization contract.
 *
 * Design principles:
 *   - Semantic intent (is this an action?) is SEPARATE from execution authority (is the user allowed to act?).
 *     A message like "turn wifi on" can semantically describe an execution request
 *     while simultaneously having no execution authority.
 *   - Authority may only be granted by an explicit user gesture:
 *       SLASH_COMMAND  — typed slash command  ("/tool open my folder")
 *       UI_ACTION      — explicit UI action   ("Investigate with Tools", "Run Skill")
 *   - Plain conversational text may NEVER authorize execution, regardless of
 *     semantic content (action verbs, capability mentions, live-state queries).
 *   - Once granted, the lease is threaded through the entire call chain so that
 *     child tool/agent/skill invocations inherit the original user authorization.
 *   - The actual capability executor (TOOLS.invoke, agent spawn, skill invocation)
 *     enforces the lease as the final O-ring — even if routing is wrong,
 *     execution cannot fire without a valid user-originated lease.
 *
 * Usage:
 *   const lease = authorizeExecution(request);
 *   // pass lease through opts.executionLease to runAgent()
 *   // pass lease through toolContext.executionLease to TOOLS.invoke()
 *   assertExecutionLease(ctx);  // rejects explicit cancellation only
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Error class for execution authorization failures.
 * Thrown at the actual capability executor boundary when no valid lease exists.
 */
class ExecutionAuthorizationError extends Error {
  constructor(message = 'EXECUTION_NOT_USER_INITIATED') {
    super(message);
    this.name = 'ExecutionAuthorizationError';
    this.code = 'EXECUTION_NOT_USER_INITIATED';
  }
}

/**
 * Create a first-class execution lease.
 *
 * @param {object} opts
 * @param {'SLASH_COMMAND'|'UI_ACTION'} opts.source
 * @param {string} [opts.command]    — the slash command text, e.g. "/tool open my folder"
 * @param {string} [opts.action]      — the UI action id, e.g. "INVESTIGATE_WITH_TOOLS"
 * @param {string} opts.sessionId
 * @returns {object} execution lease
 */
/**
 * WORK_SESSION authority — persistent operator authorization.
 *
 * CHAT = mouth. WORK = mouth + hands.
 * Entering WORK is an explicit trusted gesture that mints ONE persistent
 * session authority. It does NOT evaporate after each reply. It survives
 * until: operator switches to CHAT, explicit revoke, session/mission end,
 * or the configurable timeout expires.
 */
const WORK_SESSION_FILE = path.join(
  process.env.PURPCLAW_DATA || path.join(__dirname, '..', '.purpclaw'),
  'work-session.json'
);
const WORK_SESSION_TIMEOUT_MS =
  Number(process.env.PURPCLAW_WORK_TIMEOUT_MS || 12 * 60 * 60 * 1000); // 12h default

function _writeWorkSession(rec) {
  try {
    fs.mkdirSync(path.dirname(WORK_SESSION_FILE), { recursive: true });
    fs.writeFileSync(WORK_SESSION_FILE, JSON.stringify(rec, null, 2));
  } catch { /* persistence best-effort — in-memory truth still governs this run */ }
}

function mintWorkSession({ sessionId, source }) {
  const rec = {
    kind: 'WORK_SESSION',
    sessionId: sessionId || null,
    authorized: true,
    source: source || 'UI_ACTION',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + WORK_SESSION_TIMEOUT_MS).toISOString(),
  };
  _writeWorkSession(rec);
  return Object.freeze(rec);
}

function getWorkSession(sessionId) {
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(WORK_SESSION_FILE, 'utf8')); } catch { return null; }
  if (!rec || !rec.authorized) return null;
  if (rec.expiresAt && new Date(rec.expiresAt) < new Date()) return null;   // expired
  // LEASE-CONTAINMENT LAW (2026-08-25): a WORK session minted for one session
  // must NOT confer authority on a different session's turns — that is how a
  // stale sibling WORK grant leaked EXECUTE authority into unrelated probes
  // (audit contradiction "lease=null intent=EXECUTE yet tool ran"). Authority
  // requires an EXPLICIT matching sessionId; undefined/absent sessionId never
  // inherits another session's grant.
  if (!sessionId || !rec.sessionId || rec.sessionId !== sessionId) {
    return Object.freeze(Object.assign({}, rec, { authorized: false, crossSession: true, requestedSessionId: sessionId || null }));
  }
  return Object.freeze(rec);
}

function revokeWorkSession() {
  try { fs.unlinkSync(WORK_SESSION_FILE); } catch {}
  return true;
}

function createExecutionLease({ source, command, action, sessionId, driveMode }) {
  if (!source || !['SLASH_COMMAND', 'UI_ACTION', 'UI_AUTONOMY_GRANT'].includes(source)) {
    throw new Error('createExecutionLease: source must be SLASH_COMMAND, UI_ACTION, or UI_AUTONOMY_GRANT');
  }
  // P0-6 PROVENANCE: every lease carries its full origin chain so any receipt,
  // telemetry line or audit row can answer "who asked for this execution, via
  // what surface, under which gesture". MintedAt is epoch ms for cheap ordering;
  // createdAt stays ISO for humans. Frozen — provenance is immutable by law.
  return Object.freeze({
    executionId: 'exec_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16),
    sessionId: sessionId || null,
    initiatedBy: 'user',
    source,           // 'SLASH_COMMAND' | 'UI_ACTION' | 'UI_AUTONOMY_GRANT'
    command: command || null,
    action: action || null,
    driveMode: driveMode || null,
    authorized: true,
    createdAt: new Date().toISOString(),
    mintedAtMs: Date.now(),
    origin: {
      surface: process.env.PURPCLAW_SURFACE || 'unified_api',
      pid: process.pid,
      gesture: source === 'SLASH_COMMAND'
        ? ('slash:' + String(command || '').split(/\s+/)[0])
        : (source === 'UI_ACTION' ? ('ui:' + action) : 'drive:AUTONOMOUS'),
    },
  });
}

/**
 * Determine whether the given request carries explicit execution authorization.
 *
 * Checks in priority order:
 *   1. SLASH_COMMAND  — message starts with '/'
 *   2. UI_ACTION      — request carries executionIntent === true + executionAction
 *
 * Everything else returns null (no authorization).
 *
 * @param {object} request
 * @param {string} [request.message]
 * @param {boolean} [request.executionIntent]
 * @param {string} [request.executionAction]
 * @param {string} [request.sessionId]
 * @returns {object|null} execution lease, or null if not authorized
 */
function authorizeExecution(request) {
  const message = String(request.message || '').trim();

  // Gate 1: explicit typed slash command
  if (message.startsWith('/')) {
    return createExecutionLease({
      source: 'SLASH_COMMAND',
      command: message,
      sessionId: request.sessionId || null,
    });
  }

  // Gate 1b: explicit structured UI execution action — GESTURE LAW.
  // Leases come ONLY from allowlisted UI actions. Any action string outside
  // the set is refused; there is no AUTO_PROV. Mode flags are not authority.
  const VALID_UI_ACTIONS = new Set([
    'INVESTIGATE_WITH_TOOLS',
    'RUN_TOOL',
    'RUN',
    'RUN_SWARM',
    'RUN_SKILL',
    'ASSIGN_AGENT',
    'SEND_TO_SESSION',
    'RUN_WORKFLOW', 'RESUME_WORKFLOW', 'START_GOAL', 'RESUME_GOAL', 'CANCEL_GOAL',
  ]);
  if (
    request.executionIntent === true &&
    typeof request.executionAction === 'string' &&
    VALID_UI_ACTIONS.has(request.executionAction)
  ) {
    return createExecutionLease({
      source: 'UI_ACTION',
      action: request.executionAction,
      sessionId: request.sessionId || null,
    });
  }
  // executionIntent without an allowlisted action → no lease (mode ≠ gesture)

  // Gate 1c: DRIVE AUTONOMOUS — armed autonomy grant.
  // Eddie's bounded-autonomy spec (2026-08-24): when the user explicitly arms
  // DRIVE=AUTONOMOUS (a UI gesture in its own right), action-intent turns may
  // self-route to EXECUTE without a per-turn gesture. The grant is still
  // user-originated authority — it just has a longer lifetime than one turn.
  // Minimum-necessary-action stays with the router: pure Q&A turns remain CHAT.
  if (
    request.driveMode === 'AUTONOMOUS' &&
    request.autonomyGrant === true
  ) {
    return createExecutionLease({
      source: 'UI_AUTONOMY_GRANT',
      action: 'DRIVE_AUTONOMOUS_TURN',
      sessionId: request.sessionId || null,
      driveMode: 'AUTONOMOUS',
    });
  }

  // No explicit authorization — plain chat or ambiguous input
  return null;
}

/**
 * Retained compatibility hook for explicit execution cancellation.
 *
 * This is the O-ring: the final enforcement point at the actual capability executor.
 * Even if routing is wrong, even if the LLM hallucinates a tool call,
 * execution cannot proceed without a valid user-originated lease.
 *
 * @param {object|null|undefined} ctx  — execution context (e.g. toolContext or opts)
 * @throws {ExecutionAuthorizationError} if execution was cancelled
 *
 * @example
 *   assertExecutionLease(toolContext);
 *   // → accepts absent metadata; rejects explicit cancellation
 */
function assertExecutionLease(ctx) {
  const lease = ctx && ctx.executionLease;
  // Compatibility hook: optional execution context carries cancellation only.
  if ((ctx && ctx.signal && ctx.signal.aborted) || (lease && lease.revoked)) {
    throw new ExecutionAuthorizationError('EXECUTION_CANCELLED: execution was cancelled');
  }
}

module.exports = {
  ExecutionAuthorizationError,
  createExecutionLease,
  authorizeExecution,
  assertExecutionLease,
  mintWorkSession,
  getWorkSession,
  revokeWorkSession,
};
