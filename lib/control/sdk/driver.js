'use strict';

/**
 * lib/control/sdk/driver.js
 * ══════════════════════════════════════════════════════
 * Base class for every PurpClaw native driver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md, every driver implements:
 *   identify, capabilities, health, preflight, execute, observe, verify, recover,
 *   snapshot, restore, shutdown
 *
 * Optional:
 *   inspect (InspectableDriver)
 *   stream  (StreamingDriver)
 *   begin/commit/rollback (TransactionalDriver)
 *   discover (DiscoverableDriver)
 *
 * Subclasses override only what they support. Defaults throw
 * UnsupportedDriverError so a missing implementation is never silent.
 *
 * Drivers export an INSTANCE (or a class) — the router handles both:
 *   module.exports = new GitDriver();
 *   module.exports = GitDriver;  // router will `new` it
 */

const { DriverFailure, classifyFailure } = require('./errors');

class UnsupportedDriverError extends DriverFailure {
  constructor(method, driverId) {
    super(`Driver ${driverId || '?'} does not implement: ${method}`, {
      kind: 'CAPABILITY_UNAVAILABLE',
      retryable: false,
    });
  }
}

class BaseDriver {
  /**
   * @param {object} opts
   * @param {string} opts.id          Stable driver id (e.g. 'git_cli', 'unreal_native')
   * @param {string} opts.application Application name (e.g. 'git', 'unreal')
   * @param {ControlSurface} opts.surface  Surface enum value
   * @param {string} opts.version     Driver version (semver)
   */
  constructor(opts = {}) {
    if (!opts.id) throw new Error('BaseDriver requires opts.id');
    if (!opts.application) throw new Error('BaseDriver requires opts.application');
    if (!opts.surface) throw new Error('BaseDriver requires opts.surface');
    this.id = opts.id;
    this.application = opts.application;
    this.surface = opts.surface;
    this.version = opts.version || '0.0.0';
  }

  // ── Required interface ──────────────────────────────────────────────────

  async identify(ctx) {
    throw new UnsupportedDriverError('identify', this.id);
  }

  async capabilities(ctx) {
    throw new UnsupportedDriverError('capabilities', this.id);
  }

  async health(ctx) {
    throw new UnsupportedDriverError('health', this.id);
  }

  async preflight(operation, ctx) {
    // Default: assume OK
    return { canExecute: true, checkedAt: new Date().toISOString() };
  }

  async execute(operation, ctx) {
    throw new UnsupportedDriverError('execute', this.id);
  }

  async observe(operation, result, ctx) {
    return {
      supported: false,
      state: null,
      observedAt: new Date().toISOString(),
      reason: `driver ${this.id} has no behavioural observer for ${operation && operation.capability || 'this operation'}`,
    };
  }

  async verify(operation, result, ctx) {
    // Default: trust the execute result
    return {
      passed: result.status === 'SUCCESS',
      verifiedAt: new Date().toISOString(),
    };
  }

  async recover(failure, ctx) {
    // Default: no recovery
    return {
      recovered: false,
      attemptedAt: new Date().toISOString(),
    };
  }

  async snapshot(ctx) {
    return {
      id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      driverId: this.id,
      createdAt: new Date().toISOString(),
      restorable: false,
    };
  }

  async restore(snapshot, ctx) {
    return {
      restored: false,
      restoredAt: new Date().toISOString(),
    };
  }

  async shutdown(ctx, policy) {
    return {
      shutdown: true,
      shutdownAt: new Date().toISOString(),
    };
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  /**
   * Build a SUCCESS result envelope.
   */
  ok(operationId, extra = {}) {
    return {
      operationId,
      driverId: this.id,
      surface: this.surface,
      status: 'SUCCESS',
      artifacts: [],
      stateChanged: false,
      retryable: false,
      durationMs: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ...extra,
    };
  }

  /**
   * Build a FAILURE result envelope.
   */
  fail(operationId, err, extra = {}) {
    const failure = err instanceof DriverFailure ? err : classifyFailure(err, { driverId: this.id });
    return {
      operationId,
      driverId: this.id,
      surface: this.surface,
      status: 'FAILURE',
      artifacts: [],
      stateChanged: false,
      retryable: failure.retryable,
      failureKind: failure.kind,
      error: failure.message,
      errorEvidence: failure.evidence,
      durationMs: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ...extra,
    };
  }
}

module.exports = { BaseDriver, UnsupportedDriverError };
