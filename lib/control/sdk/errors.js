'use strict';

/**
 * lib/control/sdk/errors.js
 * ══════════════════════════════════════════════════════
 * DriverFailure taxonomy — typed error classes for every category.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md "DriverFailure taxonomy":
 *   PurpClaw must NOT treat INVALID_ARGUMENT the same as PROCESS_CRASH,
 *   otherwise the old agent tradition runs:
 *   command had typo → reboot Unreal → reinstall plugin → create new harness
 *
 * Each class carries a `kind` matching the spec taxonomy and a `retryable` hint.
 */

class DriverFailure extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = this.constructor.name;
    this.kind = opts.kind || 'UNKNOWN';
    this.driverId = opts.driverId || null;
    this.surface = opts.surface || null;
    this.operationId = opts.operationId || null;
    this.retryable = opts.retryable !== false;
    this.cause = opts.cause || null;
    this.evidence = opts.evidence || null;
    this.timestamp = opts.timestamp || new Date().toISOString();
  }

  toJSON() {
    return {
      kind: this.kind,
      name: this.name,
      message: this.message,
      driverId: this.driverId,
      surface: this.surface,
      operationId: this.operationId,
      retryable: this.retryable,
      timestamp: this.timestamp,
      evidence: this.evidence,
      cause: this.cause ? { message: this.cause.message, stack: this.cause.stack } : null,
    };
  }
}

class CapabilityUnavailableFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'CAPABILITY_UNAVAILABLE', retryable: true });
  }
}

class ApplicationNotFoundFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'APPLICATION_NOT_FOUND', retryable: true });
  }
}

class ApplicationNotRunningFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'APPLICATION_NOT_RUNNING', retryable: true });
  }
}

class InvalidArgumentFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'INVALID_ARGUMENT', retryable: false });
  }
}

class AuthenticationRequiredFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'AUTHENTICATION_REQUIRED', retryable: false });
  }
}

class PermissionDeniedFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'PERMISSION_DENIED', retryable: false });
  }
}

class TransportFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'TRANSPORT_FAILURE', retryable: true });
  }
}

class ProcessCrashFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'PROCESS_CRASH', retryable: true });
  }
}

class TimeoutFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'TIMEOUT', retryable: true });
  }
}

class VersionMismatchFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'VERSION_MISMATCH', retryable: true });
  }
}

class OutputParseFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'OUTPUT_PARSE_FAILURE', retryable: true });
  }
}

class StateConflictFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'STATE_CONFLICT', retryable: true });
  }
}

class VerificationFailure extends DriverFailure {
  constructor(message, opts = {}) {
    super(message, { ...opts, kind: 'VERIFICATION_FAILURE', retryable: false });
  }
}

/**
 * Factory: classify any thrown error into a DriverFailure.
 * Used by the router when a driver throws or returns a result with status='failure'.
 */
function classifyFailure(err, ctx = {}) {
  if (err instanceof DriverFailure) {
    return err;
  }
  // Try to classify by message keywords
  const msg = (err && err.message) || String(err);
  const lower = msg.toLowerCase();
  if (lower.includes('permission') || lower.includes('eacces')) {
    return new PermissionDeniedFailure(msg, ctx);
  }
  if (lower.includes('auth') || lower.includes('login') || lower.includes('credential')) {
    return new AuthenticationRequiredFailure(msg, ctx);
  }
  if (lower.includes('timeout') || lower.includes('etimedout')) {
    return new TimeoutFailure(msg, ctx);
  }
  if (lower.includes('not found') || lower.includes('enoent')) {
    return new ApplicationNotFoundFailure(msg, ctx);
  }
  if (lower.includes('crash') || lower.includes('sigsegv') || lower.includes('sigabrt')) {
    return new ProcessCrashFailure(msg, ctx);
  }
  if (lower.includes('parse') || lower.includes('json') || lower.includes('syntax')) {
    return new OutputParseFailure(msg, ctx);
  }
  if (lower.includes('transport') || lower.includes('econnrefused') || lower.includes('econnreset')) {
    return new TransportFailure(msg, ctx);
  }
  if (lower.includes('version') || lower.includes('incompatible')) {
    return new VersionMismatchFailure(msg, ctx);
  }
  if (lower.includes('invalid') || lower.includes('argument')) {
    return new InvalidArgumentFailure(msg, ctx);
  }
  return new DriverFailure(msg, { ...ctx, kind: 'UNKNOWN' });
}

module.exports = {
  DriverFailure,
  CapabilityUnavailableFailure,
  ApplicationNotFoundFailure,
  ApplicationNotRunningFailure,
  InvalidArgumentFailure,
  AuthenticationRequiredFailure,
  PermissionDeniedFailure,
  TransportFailure,
  ProcessCrashFailure,
  TimeoutFailure,
  VersionMismatchFailure,
  OutputParseFailure,
  StateConflictFailure,
  VerificationFailure,
  classifyFailure,
};
