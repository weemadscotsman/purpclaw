'use strict';

/**
 * lib/control/drivers/python.js
 * ══════════════════════════════════════════════════════
 * Native Python driver — executes Python scripts as a PurpClawDriver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md:
 *   "Direct native CLI / Native SDK"
 *
 * Capabilities:
 *   python.run_script  → python <script> [args...]
 *   python.check_syntax → python -m py_compile <script>
 *   python.version     → python --version
 *
 * Mutating: run_script (depends on script)
 * Destructive: none at the driver level
 */

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { BaseDriver } = require('../sdk/driver');

class PythonDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'python_native',
      application: 'python',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.cwd = opts.cwd || process.cwd();
    this.pythonBin = opts.pythonBin || process.env.PYTHON_BIN || 'python';
  }

  _exec(args, opts = {}) {
    const start = Date.now();
    try {
      const out = execFileSync(this.pythonBin, args, {
        cwd: this.cwd,
        encoding: 'utf8',
        timeout: opts.timeoutMs || 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { ok: true, stdout: out || '', stderr: '', durationMs: Date.now() - start };
    } catch (e) {
      return {
        ok: false,
        stdout: (e.stdout || '').toString(),
        stderr: (e.stderr || '').toString(),
        exitCode: e.status || 1,
        error: e.message,
        durationMs: Date.now() - start,
      };
    }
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
        { id: 'python.run_script',   actions: ['run'], mutating: false },
        { id: 'python.check_syntax', actions: ['run'], mutating: false },
        { id: 'python.version',      actions: ['run'], mutating: false },
      ],
    };
  }

  async health(ctx) {
    const start = Date.now();
    const problems = [];
    let version = null;
    const r = this._exec(['--version'], { timeoutMs: 5000 });
    if (!r.ok) {
      problems.push({ code: 'PYTHON_NOT_FOUND', message: r.error, severity: 'error' });
    } else {
      version = (r.stdout + r.stderr).trim();
    }
    return {
      driverId: this.id,
      status: problems.length ? 'BROKEN' : 'HEALTHY',
      applicationFound: version !== null,
      version,
      capabilityCount: 3,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    const issues = [];
    const args = operation.args || {};
    if (operation.capability === 'python.run_script' && !args.script) {
      issues.push('Missing required arg: script');
    }
    if (operation.capability === 'python.check_syntax' && !args.script) {
      issues.push('Missing required arg: script');
    }
    return { canExecute: issues.length === 0, problems: issues, checkedAt: new Date().toISOString() };
  }

  async execute(operation, ctx) {
    const opId = operation.id || `python-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const args = operation.args || {};
    let r;

    switch (operation.capability) {
      case 'python.run_script': {
        const scriptArgs = (args.scriptArgs || []).map(String);
        r = this._exec([args.script, ...scriptArgs], { timeoutMs: args.timeoutMs });
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { stdout: r.stdout, stderr: r.stderr, exitCode: 0 }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
      }
      case 'python.check_syntax': {
        r = this._exec(['-m', 'py_compile', args.script], { timeoutMs: 15000 });
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { syntaxOk: true, script: args.script }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
      }
      case 'python.version': {
        r = this._exec(['--version'], { timeoutMs: 5000 });
        if (!r.ok) return this.fail(opId, new Error(r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { version: (r.stdout + r.stderr).trim() }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
      }
      default:
        return this.fail(opId, new Error(`Unknown python capability: ${operation.capability}`), { durationMs: 0, startedAt, finishedAt: new Date().toISOString() });
    }
  }

  async verify(operation, result, ctx) {
    if (result.status === 'FAILURE') {
      return { passed: false, failedChecks: ['execution returned FAILURE'], verifiedAt: new Date().toISOString() };
    }
    return { passed: true, verifiedAt: new Date().toISOString() };
  }

  async recover(failure, ctx) {
    return { recovered: false, attemptedAt: new Date().toISOString() };
  }

  async snapshot(ctx) {
    return { id: `snap-python-${Date.now()}`, driverId: this.id, createdAt: new Date().toISOString(), restorable: false };
  }

  async restore(snap, ctx) {
    return { restored: false, restoredAt: new Date().toISOString() };
  }

  async shutdown(ctx, policy) {
    return { shutdown: true, shutdownAt: new Date().toISOString() };
  }
}

module.exports = new PythonDriver();
module.exports.PythonDriver = PythonDriver;
