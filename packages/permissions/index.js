'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PURPOSE = 'PURPCLAW_PERMISSION_CONTRACT_v1';

// ── Database ─────────────────────────────────────────────────────────────────

function getDb() {
  const dbPath = process.env.PURPCLAW_PERMISSION_DB || path.join(__dirname, '..', '..', '.purpclaw', 'permissions.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS permission_requests(
  id TEXT PRIMARY KEY,
  capability TEXT NOT NULL,
  requested_action TEXT NOT NULL,
  target TEXT,
  risk TEXT NOT NULL DEFAULT 'medium',
  policy TEXT,
  decision TEXT,
  reason TEXT,
  operator TEXT,
  expiry TEXT,
  evidence TEXT,
  session_id TEXT,
  task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_perms_session ON permission_requests(session_id);
CREATE INDEX IF NOT EXISTS idx_perms_task ON permission_requests(task_id);
CREATE INDEX IF NOT EXISTS idx_perms_status ON permission_requests(status);`);
  return db;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const RISK_LEVELS = ['low', 'medium', 'high', 'critical'];
const DECISIONS = ['allow', 'deny', 'ask'];
const DECISION_ACTIONS = {
  allow: 'proceed',
  deny: 'block',
  ask: 'await_approval',
};

// Default capability policies
const DEFAULT_POLICIES = {
  'tool:read': { risk: 'low', default: 'allow' },
  'tool:write': { risk: 'medium', default: 'ask' },
  'tool:delete': { risk: 'high', default: 'ask' },
  'tool:exec': { risk: 'critical', default: 'ask' },
  'tool:network': { risk: 'high', default: 'ask' },
  'tool:env': { risk: 'medium', default: 'ask' },
  'session:create': { risk: 'low', default: 'allow' },
  'session:modify': { risk: 'medium', default: 'ask' },
  'memory:read': { risk: 'low', default: 'allow' },
  'memory:write': { risk: 'medium', default: 'ask' },
  'approval:grant': { risk: 'high', default: 'ask' },
  'approval:deny': { risk: 'high', default: 'ask' },
};

// System paths that are always denied for non-operator actions
const PROTECTED_PATHS = [
  /^[A-Z]:\\Windows\\/i, /^[A-Z]:\\Program Files/i,
  /^\/etc\//i, /^\/usr\/bin\//i, /^\/System\//i,
  /\.ssh\//i, /\.gnupg\//i, /\.aws\//i, /\.kube\//i,
];

// ── PermissionEngine class ────────────────────────────────────────────────────

class PermissionEngine {
  constructor(options = {}) {
    this._db = options.db || getDb();
    this._policies = { ...DEFAULT_POLICIES, ...options.policies };
    this._operator = options.operator || 'system';
    this._cache = new Map();
    this._cacheTTL = options.cacheTTL || 5 * 60 * 1000; // 5 min
  }

  _cacheKey(capability, action, target, sessionId) {
    return `${sessionId || 'global'}:${capability}:${action}:${target || ''}`;
  }

  _checkCache(key) {
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > this._cacheTTL) { this._cache.delete(key); return null; }
    return entry.decision === 'allow' ? 'allow' : null;
  }

  _isProtectedPath(target) {
    if (!target) return false;
    return PROTECTED_PATHS.some(re => re.test(String(target)));
  }

  /**
   * Check if an action is permitted without requiring a request.
   * Returns { allowed: boolean, reason: string, cached: boolean }
   */
  check(capability, action, target, context = {}) {
    const { sessionId, operatorInitiated, forceAsk } = context;
    const key = this._cacheKey(capability, action, target, sessionId);

    if (!forceAsk) {
      const cached = this._checkCache(key);
      if (cached !== null) return { allowed: cached === 'allow', reason: 'cache hit', cached: true };
    }

    // System operator bypass
    if (operatorInitiated || this._operator === 'operator') {
      return { allowed: true, reason: 'operator initiated', cached: false };
    }

    // Protected path check
    if (this._isProtectedPath(target) && action !== 'read') {
      return { allowed: false, reason: 'protected system path', cached: false };
    }

    const policy = this._policies[`${capability}:${action}`] || this._policies[capability];
    if (!policy) {
      return { allowed: false, reason: `no policy for ${capability}:${action}`, cached: false };
    }

    if (policy.default === 'allow') {
      this._cache.set(key, { decision: 'allow', ts: Date.now() });
      return { allowed: true, reason: `default allow for ${capability}:${action}`, cached: false };
    }

    return { allowed: false, reason: `requires approval for ${capability}:${action}`, cached: false };
  }

  /**
   * Request a permission decision (creates a pending request record).
   * @returns {Object} request record
   */
  request(capability, action, target, context = {}) {
    const { sessionId, taskId, operatorInitiated, command } = context;
    const policy = this._policies[`${capability}:${action}`] || { risk: 'medium' };
    const id = 'perm_' + crypto.randomUUID();
    const now = new Date().toISOString();

    this._db.prepare(
      `INSERT INTO permission_requests(id,capability,requested_action,target,risk,policy,decision,reason,operator,session_id,task_id,created_at,updated_at,status,evidence)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id, capability, action, target || null,
      policy.risk || 'medium', policy.name || null,
      null, null, this._operator,
      sessionId || null, taskId || null,
      now, now, 'pending',
      command ? JSON.stringify({ command }) : null
    );

    return {
      id,
      capability,
      requestedAction: action,
      target,
      risk: policy.risk || 'medium',
      status: 'pending',
      createdAt: now,
    };
  }

  /**
   * Approve a pending permission request.
   * @param {string} requestId
   * @param {string} [reason]
   * @param {number} [ttlSeconds] - auto-expire in N seconds (default: session)
   */
  approve(requestId, reason = 'approved', ttlSeconds = null) {
    const now = new Date().toISOString();
    const expiry = ttlSeconds
      ? new Date(Date.now() + ttlSeconds * 1000).toISOString()
      : null;

    this._db.prepare(
      `UPDATE permission_requests SET decision=?,reason=?,updated_at=?,status=?,expiry=? WHERE id=?`
    ).run('allow', reason, now, 'approved', expiry, requestId);

    // Populate cache
    const req = this._db.prepare('SELECT * FROM permission_requests WHERE id=?').get(requestId);
    if (req) {
      const key = this._cacheKey(req.capability, req.requested_action, req.target, req.session_id);
      this._cache.set(key, { decision: 'allow', ts: Date.now() });
    }

    return { ok: true, requestId, decision: 'allow', expiresAt: expiry };
  }

  /**
   * Deny a pending permission request.
   * @param {string} requestId
   * @param {string} [reason]
   */
  deny(requestId, reason = 'denied') {
    const now = new Date().toISOString();
    this._db.prepare(
      `UPDATE permission_requests SET decision=?,reason=?,updated_at=?,status=? WHERE id=?`
    ).run('deny', reason, now, 'denied', requestId);
    return { ok: true, requestId, decision: 'deny' };
  }

  /**
   * Get pending requests for a session.
   * @param {string} [sessionId]
   * @returns {Object[]}
   */
  getPending(sessionId = null) {
    const rows = sessionId
      ? this._db.prepare('SELECT * FROM permission_requests WHERE status=? AND session_id=? ORDER BY created_at ASC').all('pending', sessionId)
      : this._db.prepare('SELECT * FROM permission_requests WHERE status=? ORDER BY created_at ASC').all('pending');
    return rows.map(this._hydrate);
  }

  /**
   * Get decision history for a session or task.
   * @param {Object} filter - {sessionId, taskId, status, limit}
   * @returns {Object[]}
   */
  getHistory(filter = {}) {
    let sql = 'SELECT * FROM permission_requests WHERE 1=1';
    const params = [];
    if (filter.sessionId) { sql += ' AND session_id=?'; params.push(filter.sessionId); }
    if (filter.taskId) { sql += ' AND task_id=?'; params.push(filter.taskId); }
    if (filter.status) { sql += ' AND status=?'; params.push(filter.status); }
    sql += ' ORDER BY created_at DESC';
    if (filter.limit) { sql += ' LIMIT ?'; params.push(filter.limit); }
    return this._db.prepare(sql).all(...params).map(this._hydrate);
  }

  /**
   * Get current cached decision for a capability.
   * @param {string} capability
   * @param {string} action
   * @param {string} [target]
   * @param {string} [sessionId]
   * @returns {string|null} 'allow' | 'deny' | null
   */
  getCachedDecision(capability, action, target, sessionId = null) {
    const key = this._cacheKey(capability, action, target, sessionId);
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > this._cacheTTL) { this._cache.delete(key); return null; }
    return entry.decision === 'allow' ? 'allow' : 'deny';
  }

  _hydrate(row) {
    return {
      id: row.id,
      capability: row.capability,
      requestedAction: row.requested_action,
      target: row.target,
      risk: row.risk,
      policy: row.policy,
      decision: row.decision,
      reason: row.reason,
      operator: row.operator,
      expiry: row.expiry,
      evidence: row.evidence ? JSON.parse(row.evidence) : null,
      sessionId: row.session_id,
      taskId: row.task_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status: row.status,
    };
  }

  /**
   * Build a capability record for the parity matrix.
   * @param {string} capability
   * @param {string} action
   * @returns {Object}
   */
  capabilityRecord(capability, action) {
    const policy = this._policies[`${capability}:${action}`] || { risk: 'medium', default: 'ask' };
    return {
      capability,
      action,
      risk: policy.risk,
      policyDefault: policy.default || 'ask',
      policyName: policy.name || null,
      requiresApproval: policy.default !== 'allow',
    };
  }
}

// ── Module exports ─────────────────────────────────────────────────────────────

module.exports = {
  PURPOSE,
  RISK_LEVELS,
  DECISIONS,
  DECISION_ACTIONS,
  DEFAULT_POLICIES,
  PermissionEngine,
};
