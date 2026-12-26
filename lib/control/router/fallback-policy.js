'use strict';

/**
 * lib/control/router/fallback-policy.js
 * ══════════════════════════════════════════════════════
 * Failure-class → next-surface decision.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md "Fallback policy":
 *   Default:                       Do NOT fallback on:
 *     CAPABILITY_UNAVAILABLE          INVALID_ARGUMENT
 *     TRANSPORT_FAILURE               PERMISSION_DENIED
 *     VERSION_MISMATCH                AUTHENTICATION_REQUIRED
 *     TIMEOUT                         VERIFICATION_FAILURE
 *
 * The point: do not execute the same stupid request through six
 * technologies and proudly conclude the universe is broken.
 */

const FAILURE_KINDS = {
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',
  APPLICATION_NOT_FOUND: 'APPLICATION_NOT_FOUND',
  APPLICATION_NOT_RUNNING: 'APPLICATION_NOT_RUNNING',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  AUTHENTICATION_REQUIRED: 'AUTHENTICATION_REQUIRED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  TRANSPORT_FAILURE: 'TRANSPORT_FAILURE',
  PROCESS_CRASH: 'PROCESS_CRASH',
  TIMEOUT: 'TIMEOUT',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  OUTPUT_PARSE_FAILURE: 'OUTPUT_PARSE_FAILURE',
  STATE_CONFLICT: 'STATE_CONFLICT',
  VERIFICATION_FAILURE: 'VERIFICATION_FAILURE',
  UNKNOWN: 'UNKNOWN',
};

/**
 * Default policy: which failure kinds trigger fallback.
 * Per spec, fallback is enabled for transport/capability failures but
 * NOT for argument/permission/auth/verification failures.
 */
const DEFAULT_FALLBACK_ON = new Set([
  'CAPABILITY_UNAVAILABLE',
  'TRANSPORT_FAILURE',
  'TIMEOUT',
  'PROCESS_CRASH',
  'VERSION_MISMATCH',
  'OUTPUT_PARSE_FAILURE',
  'STATE_CONFLICT',
  'APPLICATION_NOT_RUNNING',
  'APPLICATION_NOT_FOUND',
  'UNKNOWN',
]);

class FallbackPolicy {
  constructor(opts = {}) {
    this.fallbackOn = opts.fallbackOn || DEFAULT_FALLBACK_ON;
    this.preserveProcessState = opts.preserveProcessState !== false;
    this.preserveCheckpoint = opts.preserveCheckpoint !== false;
  }

  /**
   * Should we attempt fallback to the next surface for this failure?
   * @param {string} failureKind  One of FAILURE_KINDS
   * @returns {boolean}
   */
  shouldFallback(failureKind) {
    if (!failureKind) return true; // default → try fallback
    return this.fallbackOn.has(failureKind);
  }

  /**
   * What action should be taken before falling back?
   * @param {string} failureKind
   * @returns {string}  'recover' | 'rediscover' | 'none'
   */
  actionBeforeFallback(failureKind) {
    switch (failureKind) {
      case 'VERSION_MISMATCH':
        return 'rediscover';
      case 'TIMEOUT':
      case 'PROCESS_CRASH':
      case 'APPLICATION_NOT_RUNNING':
        return 'recover';
      default:
        return 'none';
    }
  }
}

module.exports = { FallbackPolicy, FAILURE_KINDS, DEFAULT_FALLBACK_ON };
