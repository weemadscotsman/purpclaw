'use strict';

/**
 * lib/control/drivers/repo-judge.js
 * ══════════════════════════════════════════════════════
 * Native Repo Judge driver — READ_ONLY evidence-based completion verdicts
 * over a directory tree, exposed as a PurpClawDriver capability.
 *
 * Capability:
 *   repo.judge.audit → judge({ root, prompt }) certificate
 *
 * Mutating: none (strict read-only — the judge never edits the repo)
 */

const path = require('path');
const { BaseDriver } = require('../sdk/driver');
const JUDGE = (() => { try { return require('../../repo-judge'); } catch { return null; } })();

class RepoJudgeDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'repo_judge_native',
      application: 'repo',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.cwd = opts.cwd || process.cwd();
  }

  async identify(ctx) {
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
    };
  }

  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'repo.judge.audit', actions: ['run'], mutating: false },
      ],
    };
  }

  async health(ctx) {
    const start = Date.now();
    const available = !!JUDGE && typeof JUDGE.judge === 'function';
    let smokeOk = false;
    if (available) {
      try {
        JUDGE.judge({ root: this.cwd, prompt: '' });
        smokeOk = true;
      } catch { smokeOk = false; }
    }
    return {
      driverId: this.id,
      status: available && smokeOk ? 'HEALTHY' : 'BROKEN',
      applicationFound: available,
      version: this.version,
      capabilityCount: 1,
      latencyMs: Date.now() - start,
      problems: available ? [] : [{ code: 'JUDGE_MODULE_MISSING', message: 'lib/repo-judge failed to load', severity: 'error' }],
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    const issues = [];
    const args = operation.args || {};
    if (!JUDGE) issues.push('repo-judge module unavailable');
    if (operation.capability !== 'repo.judge.audit') issues.push(`Unsupported capability: ${operation.capability}`);
    if (args.root != null && typeof args.root !== 'string') issues.push('root must be a string path');
    if (args.prompt != null && typeof args.prompt !== 'string') issues.push('prompt must be a string');
    return { canExecute: issues.length === 0, problems: issues, checkedAt: new Date().toISOString() };
  }

  async execute(operation, ctx) {
    // Accept both SDK-style ({ id, capability, args }) and router-style
    // (operationName string, args object) call conventions.
    const op = typeof operation === 'string'
      ? { id: `${operation}-${Date.now()}`, capability: `repo.judge.${operation}`, args: ctx || {} }
      : operation;
    const opId = op.id || `judge-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const args = op.args || {};
    try {
      const root = args.root ? path.resolve(this.cwd, args.root) : this.cwd;
      const certificate = JUDGE.judge({ root, prompt: args.prompt || '' });
      return this.ok(opId, {
        data: { verdict: certificate.verdict, certificate },
        durationMs: Date.now() - Date.parse(startedAt),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
    } catch (e) {
      return this.fail(opId, e, { durationMs: Date.now() - Date.parse(startedAt), startedAt, finishedAt: new Date().toISOString() });
    }
  }

  async verify(operation, result, ctx) {
    if (result.status === 'FAILURE') {
      return { passed: false, failedChecks: ['judge returned FAILURE'], verifiedAt: new Date().toISOString() };
    }
    const v = result.data && result.data.verdict;
    const passed = ['CLEAN', 'FLAGGED', 'EMPTY_INTAKE', 'FAIL'].includes(v);
    return { passed, failedChecks: passed ? [] : [`unexpected verdict ${v}`], verifiedAt: new Date().toISOString() };
  }

  async recover(failure, ctx) {
    return { recovered: false, attemptedAt: new Date().toISOString() };
  }

  async snapshot(ctx) {
    return { id: `snap-repo-judge-${Date.now()}`, driverId: this.id, createdAt: new Date().toISOString(), restorable: false };
  }

  async restore(snap, ctx) {
    return { restored: false, restoredAt: new Date().toISOString() };
  }

  async shutdown(ctx, policy) {
    return { shutdown: true, shutdownAt: new Date().toISOString() };
  }
}

module.exports = new RepoJudgeDriver();
module.exports.RepoJudgeDriver = RepoJudgeDriver;
