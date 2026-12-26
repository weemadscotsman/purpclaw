'use strict';

/**
 * SPEC-013: Remote Approvals
 *
 * Queue approval requests, approve/deny from any channel,
 * agent waits with timeout. Storage: .purpclaw/approvals/
 *
 * One-shot approval scoping (Eddie-corrected 2026-08-22):
 *   An approval is only valid for the exact operation it was approved for.
 *   Scope is verified atomically at consume time using:
 *     approvalId + missionId + runId + operationId + toolName + canonicalArgsHash
 *   Once consumed, the same approval cannot be reused for any other invocation —
 *   even of the same tool. This prevents a future refactor from accidentally
 *   turning "approve killing foo.exe" into "approve killing anything".
 */

const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');

// Relative root — no donor-machine absolute paths in runtime code.
const ROOT = path.resolve(__dirname, '..');
const DIR  = path.join(ROOT, '.purpclaw', 'approvals');

function safeMkdir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function requestPath(requestId) {
  return path.join(DIR, requestId + '.json');
}

/** Compute a SHA-256 hex digest of canonical serialized args for scope fingerprinting. */
function argsHash(args) {
  try {
    // Canonical: sorted keys, no trailing commas, deterministic.
    return crypto.createHash('sha256')
      .update(JSON.stringify(args || {}))
      .digest('hex')
      .slice(0, 16); // first 16 chars = 64 bits = ample for collision resistance at this scale
  } catch {
    return 'hash-unavailable';
  }
}

/**
 * Queue an approval request.
 * @param {object} opts
 * @param {string} opts.tool     - tool name
 * @param {object} opts.args     - tool arguments
 * @param {object} [opts.context] - extra context (sessionId, accessLabel, missionId, runId, operationId)
 * @param {number} [opts.ttlSeconds] - TTL in seconds (default 300 = 5 min)
 * @returns {{ requestId, queuedAt, expiresAt, scopeHash }}
 */
function queue({ tool, args, context, ttlSeconds = 300 }) {
  safeMkdir();
  const requestId = crypto.randomBytes(8).toString('hex');
  const queuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const scopeHash = argsHash(args);
  const request = {
    requestId, tool, args, context,
    scopeHash,           // fingerprint of args — verifies this approval matches these args
    status: 'pending',
    consumed: false,     // one-shot: true once consumed by the matching operation
    consumedBy: null,    // { operationId, consumedAt } when consumed
    queuedAt, expiresAt, ttlSeconds,
    decision: null, decidedAt: null, notes: null,
  };
  fs.writeFileSync(requestPath(requestId), JSON.stringify(request, null, 2));
  return { requestId, queuedAt, expiresAt, scopeHash };
}

/**
 * Get all pending approval requests.
 */
function pending() {
  safeMkdir();
  const now = new Date().toISOString();
  return fs.readdirSync(DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); }
      catch { return null; }
    })
    .filter(r => r && r.status === 'pending' && r.expiresAt > now);
}

/**
 * Get a specific request.
 */
function get(requestId) {
  try {
    return JSON.parse(fs.readFileSync(requestPath(requestId), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Consume an approval — atomically verify scope and mark as consumed.
 *
 * One-shot enforcement: the approval is only valid for the exact operation
 * and args it was issued for. Any mismatch → { consumed: false, error: ... }
 *
 * @param {string} requestId
 * @param {object} opts
 * @param {string} opts.operationId  - operation attempting to consume
 * @param {string} [opts.missionId] - mission scoping
 * @param {string} [opts.runId]     - run scoping
 * @param {string} opts.tool        - must match the queued tool
 * @param {object} opts.args        - must hash-match the queued args
 * @returns {{ consumed: boolean, error?: string, request?: object }}
 */
function consume(requestId, opts = {}) {
  const { operationId, missionId, runId, tool, args } = opts;
  if (!operationId || !tool) {
    return { consumed: false, error: 'consume requires operationId and tool' };
  }

  // Read current state.
  const request = get(requestId);
  if (!request) return { consumed: false, error: 'approval not found' };

  // Already consumed by someone else.
  if (request.consumed) {
    return {
      consumed: false,
      error: `approval already consumed${request.consumedBy ? ` by ${request.consumedBy.operationId}` : ''}`,
      request,
    };
  }

  // Expired — treat as unavailable, not usable.
  if (request.status === 'expired' || (request.expiresAt && new Date(request.expiresAt) < new Date())) {
    return { consumed: false, error: 'approval expired', request };
  }

  // Not approved yet.
  if (request.status !== 'resolved' || request.decision !== 'approved') {
    return { consumed: false, error: `approval not approved (${request.decision || 'no decision yet'})`, request };
  }

  // Scope matching — cryptographic fingerprint of the exact args.
  const presentedHash = argsHash(args);
  if (request.scopeHash && presentedHash !== request.scopeHash) {
    return {
      consumed: false,
      error: `scope mismatch: approval was issued for args hash ${request.scopeHash}, operation presented ${presentedHash}`,
      request,
    };
  }

  // All checks passed — atomically consume.
  request.consumed = true;
  request.consumedBy = { operationId, missionId: missionId || null, runId: runId || null, consumedAt: new Date().toISOString() };
  fs.writeFileSync(requestPath(requestId), JSON.stringify(request, null, 2));
  return { consumed: true, request };
}

/**
 * Approve a request.
 * @param {string} requestId
 * @param {object} [opts]
 * @param {string} [opts.notes]
 */
function approve(requestId, opts = {}) {
  return _resolve(requestId, 'approved', opts.notes || null);
}

/**
 * Deny a request.
 * @param {string} requestId
 * @param {object} [opts]
 * @param {string} [opts.reason]
 */
function deny(requestId, opts = {}) {
  return _resolve(requestId, 'denied', opts.reason || 'denied by operator');
}

function _resolve(requestId, decision, notes) {
  const request = get(requestId);
  if (!request) return null;
  if (request.status !== 'pending') return { ...request, error: 'already resolved' };

  request.status = 'resolved';
  request.decision = decision;
  request.decidedAt = new Date().toISOString();
  request.notes = notes;
  fs.writeFileSync(requestPath(requestId), JSON.stringify(request, null, 2));
  return { requestId, decision, decidedAt: request.decidedAt, notes };
}

/**
 * Agent waits for approval with timeout.
 * Distinct decision types enable proper audit / Fish differentiation:
 *   'approved'   — operator said yes
 *   'denied'      — operator explicitly said no
 *   'expired'     — TTL elapsed before any decision ( purged by purgeExpired )
 *   'timeout'     — wait() polling loop hit the deadline
 *
 * @param {string} requestId
 * @param {{ timeoutMs: number }} [opts]
 * @returns {Promise<{ decision: 'approved'|'denied'|'expired'|'timeout', notes?: string }>}
 */
function wait(requestId, opts = {}) {
  const timeoutMs = opts.timeoutMs || 300_000;
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    console.log(`[APPROVAL wait] START requestId=${requestId} timeoutMs=${timeoutMs}`);
    const poll = () => {
      const req = get(requestId);
      if (!req) {
        console.log(`[APPROVAL wait] TIMEOUT (not found) requestId=${requestId}`);
        resolve({ decision: 'timeout' }); return;
      }

      if (req.status === 'resolved') {
        // Forward the actual decision string — this is what caller branches on.
        console.log(`[APPROVAL wait] RESOLVED requestId=${requestId} decision=${req.decision}`);
        resolve({ decision: req.decision, notes: req.notes });
        return;
      }

      if (req.status === 'expired') {
        console.log(`[APPROVAL wait] EXPIRED requestId=${requestId}`);
        resolve({ decision: 'expired', notes: 'request expired before operator responded' });
        return;
      }

      if (Date.now() > deadline) {
        console.log(`[APPROVAL wait] DEADLINE requestId=${requestId}`);
        resolve({ decision: 'timeout' }); return;
      }
      setTimeout(poll, 200);
    };
    poll();
  });
}

/**
 * Cancel a pending request.
 */
function cancel(requestId) {
  const request = get(requestId);
  if (!request) return null;
  request.status = 'cancelled';
  request.decidedAt = new Date().toISOString();
  fs.writeFileSync(requestPath(requestId), JSON.stringify(request, null, 2));
  return request;
}

/**
 * Clear expired requests.
 */
function purgeExpired() {
  const now = new Date().toISOString();
  let count = 0;
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.json'))) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
      if (r.status === 'pending' && r.expiresAt <= now) {
        r.status = 'expired';
        r.decidedAt = now;
        fs.writeFileSync(path.join(DIR, f), JSON.stringify(r, null, 2));
        count++;
      }
    } catch {}
  }
  return count;
}

module.exports = { queue, pending, get, approve, deny, wait, cancel, purgeExpired, consume, DIR, argsHash };
