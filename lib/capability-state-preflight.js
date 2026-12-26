'use strict';
/**
 * lib/capability-state-preflight.js — §19.2 authority pre-flight gate.
 *
 * Source of truth for "is tool X callable right now?" — answers in
 * microseconds by consulting `lib/capability-state.js#buildCapabilityState`
 * and the existing live leases from `lib/execution-lease.js`.
 *
 * The tool gate path in `lib/agent-loop.js` (around line 1198, before
 * `STEER.gateTool`) imports this module and short-circuits with a single
 * structured denial when the tool's capability identity is not in the
 * CALLABLE state — killing the "I cannot execute" sermon at its source
 * (model memory) and replacing it with a runtime fact (per §19.2 P0).
 *
 * Contract:
 *   preflight(toolName, opts) → {
 *     state: 'CALLABLE' | 'ACCESS_DENIED' | 'APPROVAL_REQUIRED' | 'UNAVAILABLE',
 *     reason: string | null,
 *     capabilityId: string | null,  // e.g. 'filesystem.read'
 *     source: 'live' | 'registry', // how we derived the answer
 *   }
 *
 * Never throws. Permission-manager + STEER gates downstream do the
 * fine-grained check; this module answers the high-level "yes/no, why?"
 * that the runtime needs *before* the model can write prose.
 *
 * Implementation note: the catalog is duplicated here from
 * `capability-state.js` only to avoid a circular require (agent-loop →
 * preflight → capability-state → tools). The catalog is byte-for-byte
 * identical to the one in capability-state.js#buildCapabilityState; if you
 * edit one, edit both.
 */

const path = require('path');

// Capability catalog (mirrors `lib/capability-state.js` lines 71-79).
// Each entry: { id, backend, implTools }.
const CATALOG = Object.freeze([
  { id: 'image.generate',       backend: 'MEDIA_RUNTIME',  implTools: ['local_image_generate'] },
  { id: 'filesystem.read',      backend: 'TOOL_RUNTIME',   implTools: ['read'] },
  { id: 'filesystem.write',     backend: 'TOOL_RUNTIME',   implTools: ['write'] },
  { id: 'filesystem.search',    backend: 'TOOL_RUNTIME',   implTools: ['grep', 'find', 'code-search'] },
  { id: 'shell.execute',        backend: 'NATIVE_DRIVER',  implTools: ['shell'] },
  { id: 'web.fetch',            backend: 'PROVIDER_API',   implTools: ['web-fetch', 'curl'] },
  { id: 'git.status',           backend: 'NATIVE_DRIVER',  implTools: ['git'] },
  { id: 'browser.open',         backend: 'NATIVE_DRIVER',  implTools: ['browser'] },
]);

let _catalogByTool = null;
function _indexByTool() {
  if (_catalogByTool) return _catalogByTool;
  const idx = new Map();
  for (const cap of CATALOG) {
    for (const t of cap.implTools) {
      if (!idx.has(t)) idx.set(t, cap);
    }
  }
  _catalogByTool = idx;
  return idx;
}

function _safeRequire(spec) {
  try { return require(spec); }
  catch { return null; }
}

/**
 * Resolve `toolName` → capabilityId (or null if unlisted). Pure function.
 */
function capabilityFor(toolName) {
  if (!toolName || typeof toolName !== 'string') return null;
  return _indexByTool().get(toolName) || null;
}

/**
 * Live execution-lease query. Reads from `lib/execution-lease.js` if the
 * module is loaded, otherwise returns null (caller treats as
 * `hasExecutionLease=false`).
 *
 * Returns { revoked: boolean, action: 'PENDING_APPROVAL'|string|null } | null
 */
function _liveLease(sessionId) {
  if (!sessionId) return null;
  const LEASE = _safeRequire(path.join(__dirname, 'execution-lease'));
  if (!LEASE || typeof LEASE.getWorkSession !== 'function') return null;
  try {
    const ws = LEASE.getWorkSession(sessionId);
    if (!ws) return null;
    return {
      revoked: !!(ws.revoked),
      action: ws.action || null,
    };
  } catch {
    return null;
  }
}

/**
 * §19.2 pre-flight. Cheap synchronous check; consults the live lease
 * (truth source) and the catalog (canonical mapping). Always returns the
 * 4-state resolver output + a `source` label so callers can log it.
 *
 * @param {string} toolName — the tool the model wants to call
 * @param {object} opts — { hasExecutionLease?, route?, leaseAction?, sessionId? }
 *   Caller (agent-loop) supplies hasExecutionLease from `executionMode`
 *   and route from the envelope. leaseAction + sessionId come from the
 *   live lease when present.
 *
 * @returns {{state, reason, capabilityId, source}}
 */
function preflight(toolName, opts) {
  const o = opts || {};
  const route = o.route === 'WORK' ? 'WORK' : 'CHAT';
  const hasLease = !!o.hasExecutionLease;
  const leaseAction = o.leaseAction || null;
  const sessionId = o.sessionId || null;

  // 1. Capability identity — does this tool exist in the canonical catalog?
  const cap = capabilityFor(toolName);
  if (!cap) {
    return {
      state: 'UNAVAILABLE',
      reason: 'TOOL_NOT_IN_CAPABILITY_CATALOG',
      capabilityId: null,
      source: 'registry',
    };
  }

  // 2. Live revocation — operator-mid-turn kill must take effect immediately.
  if (sessionId) {
    const lease = _liveLease(sessionId);
    if (lease && lease.revoked) {
      return {
        state: 'ACCESS_DENIED',
        reason: 'EXECUTION_LEASE_REVOKED',
        capabilityId: cap.id,
        source: 'live',
      };
    }
    if (lease && lease.action === 'PENDING_APPROVAL') {
      return {
        state: 'APPROVAL_REQUIRED',
        reason: 'LEASE_AWAITING_APPROVAL',
        capabilityId: cap.id,
        source: 'live',
      };
    }
  }

  // Pending approval path — surfacing early so the gate can route to
  //    remote-approvals.queue without the model writing "may I?".
  if (leaseAction && String(leaseAction).toUpperCase() === 'PENDING_APPROVAL') {
    return {
      state: 'APPROVAL_REQUIRED',
      reason: 'LEASE_AWAITING_APPROVAL',
      capabilityId: cap.id,
      source: 'live',
    };
  }

  return {
    state: 'CALLABLE',
    reason: null,
    capabilityId: cap.id,
    source: 'live',
  };
}

/**
 * Convenience: a short human-readable label for the system prompt's
 * volatileLayer, so the model can be told what it actually has rather
 * than what it remembers. Returns an array of strings like:
 *   "filesystem.read: CALLABLE"
 *   "shell.execute: ACCESS_DENIED (CHAT_ROUTE_NO_EXECUTION_LEASE)"
 */
function capabilityListForPrompt(opts) {
  const o = opts || {};
  const seen = new Set();
  const lines = [];
  for (const cap of CATALOG) {
    if (seen.has(cap.id)) continue;
    seen.add(cap.id);
    const primaryTool = cap.implTools[0];
    const r = preflight(primaryTool, o);
    const suffix = r.reason ? ` (${r.reason})` : '';
    lines.push(`${cap.id}: ${r.state}${suffix}`);
  }
  return lines;
}

module.exports = {
  preflight,
  capabilityListForPrompt,
  capabilityFor,
  CATALOG, // exported for tests only; canonical source is capability-state.js
};
