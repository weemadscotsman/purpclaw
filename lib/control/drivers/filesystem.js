'use strict';

/**
 * lib/control/drivers/filesystem.js
 * ══════════════════════════════════════════════════════
 * Native filesystem driver — first concrete implementation
 * of the PurpClawDriver contract.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md + LIVE_REPO_INTEGRATION_AUDIT.md:
 *   - Adapts existing fs.* operations into a typed driver surface
 *   - Provides deterministic, capability-first execution
 *   - Registered with priority over MCP fallback
 *
 * Capabilities:
 *   filesystem.read    → fs.readFileSync(path, encoding)
 *   filesystem.write   → fs.writeFileSync(path, content)
 *   filesystem.list    → fs.readdirSync(path)
 *   filesystem.stat    → fs.statSync(path)
 *   filesystem.mkdir   → fs.mkdirSync(path, { recursive: true })
 *   filesystem.unlink  → fs.unlinkSync(path)
 *   filesystem.exists  → fs.existsSync(path)
 *
 * Mutating operations: write, mkdir, unlink
 * Destructive operations: unlink
 */

const fs = require('fs');
const path = require('path');
const { BaseDriver } = require('../sdk/driver');

class FilesystemDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'filesystem_native',
      application: 'filesystem',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.root = opts.root || process.cwd();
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
        { id: 'filesystem.read',   actions: ['run'], mutating: false },
        { id: 'filesystem.write',  actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'filesystem.list',   actions: ['run'], mutating: false },
        { id: 'filesystem.stat',   actions: ['run'], mutating: false },
        { id: 'filesystem.mkdir',  actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'filesystem.unlink', actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'filesystem.exists', actions: ['run'], mutating: false },
      ],
    };
  }

  async health(ctx) {
    const start = Date.now();
    let problems = [];
    try {
      const stat = fs.statSync(this.root);
      if (!stat.isDirectory()) {
        problems.push({
          code: 'ROOT_NOT_DIRECTORY',
          message: `Root path is not a directory: ${this.root}`,
          severity: 'error',
        });
      }
    } catch (e) {
      problems.push({
        code: 'ROOT_INACCESSIBLE',
        message: `Cannot stat root: ${e.message}`,
        severity: 'error',
      });
    }
    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: problems.length === 0,
      version: this.version,
      capabilityCount: 7,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    const issues = [];
    const pathArg = operation.args && operation.args.path;
    if (!pathArg) {
      issues.push('Missing required arg: path');
    } else {
      const abs = this._resolve(pathArg);
      // For non-mutating ops, check the file exists
      if (['filesystem.read', 'filesystem.stat', 'filesystem.list', 'filesystem.exists'].includes(operation.capability)) {
        if (!fs.existsSync(abs)) {
          // exists is special — its job is to check existence
          if (operation.capability !== 'filesystem.exists') {
            issues.push(`Path does not exist: ${abs}`);
          }
        }
      }
      // For mutating ops, ensure parent dir exists
      if (['filesystem.write', 'filesystem.mkdir'].includes(operation.capability)) {
        const parent = path.dirname(abs);
        if (!fs.existsSync(parent)) {
          // For write, parent must exist (mkdir is the way to create parents)
          if (operation.capability === 'filesystem.write') {
            issues.push(`Parent directory does not exist: ${parent}`);
          }
        }
      }
    }
    return {
      canExecute: issues.length === 0,
      problems: issues,
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(operation, ctx) {
    // Accept router-style (operationName string, args object) as well as
    // SDK-style ({ id, capability, args }) — the router passes positionally.
    if (typeof operation === 'string') {
      operation = { id: `${operation}-${Date.now()}`, capability: operation, args: ctx || {} };
    }
    const opId = operation.id || `fs-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const pathArg = operation.args && operation.args.path;
    const content = operation.args && operation.args.content;

    try {
      let result;
      switch (operation.capability) {
        case 'filesystem.read':
          result = this._read(pathArg);
          return this.ok(opId, {
            data: { content: result, path: this._resolve(pathArg) },
            artifacts: [{ path: this._resolve(pathArg), type: 'file', size: result.length }],
            stateChanged: false,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        case 'filesystem.write':
          if (typeof content !== 'string') {
            return this.fail(opId, new Error('Missing required arg: content'), { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
          }
          this._write(pathArg, content);
          return this.ok(opId, {
            data: { path: this._resolve(pathArg), bytesWritten: content.length },
            artifacts: [{ path: this._resolve(pathArg), type: 'file', size: content.length }],
            stateChanged: true,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        case 'filesystem.list':
          result = this._list(pathArg);
          return this.ok(opId, {
            data: { entries: result, path: this._resolve(pathArg), count: result.length },
            stateChanged: false,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        case 'filesystem.stat':
          result = this._stat(pathArg);
          return this.ok(opId, {
            data: { stat: result, path: this._resolve(pathArg) },
            stateChanged: false,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        case 'filesystem.mkdir':
          this._mkdir(pathArg);
          return this.ok(opId, {
            data: { path: this._resolve(pathArg) },
            stateChanged: true,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        case 'filesystem.unlink':
          this._unlink(pathArg);
          return this.ok(opId, {
            data: { path: this._resolve(pathArg) },
            stateChanged: true,
            destructive: true,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        case 'filesystem.exists':
          const exists = fs.existsSync(this._resolve(pathArg));
          return this.ok(opId, {
            data: { path: this._resolve(pathArg), exists },
            stateChanged: false,
            durationMs: Date.now() - t0,
            startedAt, finishedAt: new Date().toISOString(),
          });
        default:
          return this.fail(opId, new Error(`Unknown filesystem capability: ${operation.capability}`), { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
      }
    } catch (e) {
      return this.fail(opId, e, { durationMs: Date.now() - t0, startedAt, finishedAt: new Date().toISOString() });
    }
  }

  async verify(operation, result, ctx) {
    // Default: trust the result, but for state-changing ops, re-check state
    if (result.status === 'FAILURE') {
      return { passed: false, failedChecks: ['execution returned FAILURE'], verifiedAt: new Date().toISOString() };
    }
    if (operation.capability === 'filesystem.write' && result.data && result.data.path) {
      const onDisk = fs.existsSync(result.data.path);
      if (!onDisk) {
        return { passed: false, failedChecks: ['file does not exist after write'], evidence: result.data.path, verifiedAt: new Date().toISOString() };
      }
    }
    if (operation.capability === 'filesystem.unlink' && result.data && result.data.path) {
      const onDisk = fs.existsSync(result.data.path);
      if (onDisk) {
        return { passed: false, failedChecks: ['file still exists after unlink'], evidence: result.data.path, verifiedAt: new Date().toISOString() };
      }
    }
    return { passed: true, verifiedAt: new Date().toISOString() };
  }

  async recover(failure, ctx) {
    return { recovered: false, attemptedAt: new Date().toISOString() };
  }

  async snapshot(ctx) {
    return {
      id: `snap-${Date.now()}`,
      driverId: this.id,
      createdAt: new Date().toISOString(),
      restorable: false,
    };
  }

  async restore(snap, ctx) {
    return { restored: false, restoredAt: new Date().toISOString() };
  }

  async shutdown(ctx, policy) {
    return { shutdown: true, shutdownAt: new Date().toISOString() };
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  _resolve(p) {
    if (!p) return this.root;
    return path.isAbsolute(p) ? p : path.resolve(this.root, p);
  }
  _read(p)  { return fs.readFileSync(this._resolve(p), 'utf8'); }
  _write(p, content) { fs.writeFileSync(this._resolve(p), content, 'utf8'); }
  _list(p)  { return fs.readdirSync(this._resolve(p)); }
  _stat(p)  { const s = fs.statSync(this._resolve(p)); return { isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size, mtime: s.mtimeMs }; }
  _mkdir(p) { fs.mkdirSync(this._resolve(p), { recursive: true }); }
  _unlink(p){ fs.unlinkSync(this._resolve(p)); }
}

module.exports = new FilesystemDriver();
module.exports.FilesystemDriver = FilesystemDriver;
