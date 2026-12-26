'use strict';

/**
 * lib/harness/result-schema.js — result schema (re-exports canonical from packages/result-schema)
 * ============================================================================================
 * Re-exports the canonical result schema from packages/result-schema (blueprint §2.2)
 * so that lib/harness code and existing engine.js imports keep working.
 *
 * The local validateResult() is used (returns {ok, errors}) rather than the canonical
 * throw-on-invalid version.
 */

const canonical = require('../../packages/result-schema');

const STATUS = Object.freeze({
  PASSED:   'passed',
  PARTIAL:  'partial',
  BLOCKED:  'blocked',
  FAILED:   'failed',
});

const STATUSES = canonical.STATUSES;

const {
  createResult,
  pass,          // canonical: mark result as passed (mutates)
  partial,       // canonical: mark result as partial (mutates)
  block,         // canonical: mark result as blocked (mutates)
  fail,          // canonical: mark result as failed (mutates)
  addFileRead,
  addFileChanged,
  addCommand,
  addArtifact,
  addVerification,
  addError,
  summaryLine,
} = canonical;

// ── Local validateResult (returns {ok, errors}, does NOT throw) ───────────────

/**
 * Validate a result object. Returns {ok, errors} — does NOT throw.
 * @param {Object} result
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validateResult(result) {
  const errors = [];
  if (!result || typeof result !== 'object') {
    return { ok: false, errors: ['result must be an object'] };
  }
  if (!result.taskId)  errors.push('missing: taskId');
  if (!result.harness) errors.push('missing: harness');
  if (!result.status)   errors.push('missing: status');
  if (result.status && !STATUSES.includes(result.status)) {
    errors.push(`invalid status: '${result.status}' — must be one of ${STATUSES.join(',')}`);
  }
  if (result.filesRead   && !Array.isArray(result.filesRead))   errors.push('filesRead must be array');
  if (result.filesChanged && !Array.isArray(result.filesChanged)) errors.push('filesChanged must be array');
  if (result.commandsRun  && !Array.isArray(result.commandsRun))  errors.push('commandsRun must be array');
  if (result.artifacts    && !Array.isArray(result.artifacts))    errors.push('artifacts must be array');
  if (result.verification && !Array.isArray(result.verification)) errors.push('verification must be array');
  if (result.errors       && !Array.isArray(result.errors))       errors.push('errors must be array');
  return { ok: errors.length === 0, errors };
}

// ── Local result builders (immutable, return new object) ───────────────────────

function emptyResult(task, harness) {
  return createResult(task, harness);
}

function finaliseResult(result, overrides = {}) {
  return Object.assign({}, result, overrides);
}

function passedResult(task, harness, summary, extras = {}) {
  return Object.assign({}, createResult(task, harness), { status: 'passed', summary }, extras);
}

function failedResult(task, harness, summary, errors = [], extras = {}) {
  const status = (errors && errors.length > 0) ? STATUS.BLOCKED : STATUS.FAILED;
  return Object.assign({}, createResult(task, harness), { status, summary, errors }, extras);
}

function partialResult(task, harness, summary, verification = [], extras = {}) {
  return Object.assign({}, createResult(task, harness), { status: 'partial', summary, verification }, extras);
}

function blockedResult(task, harness, summary, nextAction = '', extras = {}) {
  return Object.assign({}, createResult(task, harness), { status: 'blocked', summary, nextAction }, extras);
}

function computeStatus(verification, errors) {
  if (errors && errors.length > 0) return STATUS.BLOCKED;
  if (!verification || verification.length === 0) return STATUS.FAILED;
  const allPassed = verification.every(v => v.passed);
  const somePassed = verification.some(v => v.passed);
  if (allPassed) return STATUS.PASSED;
  if (somePassed) return STATUS.PARTIAL;
  return STATUS.FAILED;
}

module.exports = {
  STATUS,
  STATUSES,
  createResult,
  pass,
  partial,
  block,
  fail,
  addFileRead,
  addFileChanged,
  addCommand,
  addArtifact,
  addVerification,
  addError,
  validateResult,       // LOCAL version — returns {ok, errors}, does NOT throw
  summaryLine,
  // Local helpers
  emptyResult,
  finaliseResult,
  passedResult,
  failedResult,
  partialResult,
  blockedResult,
  computeStatus,
};
