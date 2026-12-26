'use strict';

/**
 * lib/control/drivers/git.js
 * ══════════════════════════════════════════════════════
 * Native git driver — wraps the git CLI as a PurpClawDriver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md "Example: Git driver":
 *   Direct native CLI. MCP ranking: never.
 *
 * Capabilities:
 *   git.status      → git status --porcelain
 *   git.diff        → git diff (with optional -- file)
 *   git.log         → git log --oneline -n N
 *   git.add         → git add <path>
 *   git.commit      → git commit -m <msg>
 *   git.branch      → git branch --list
 *   git.checkout    → git checkout <ref>
 *   git.rev_parse   → git rev-parse HEAD
 *   git.worktree.create → git worktree add <path> <branch>
 *
 * Mutating: add, commit, checkout, worktree.create
 * Destructive: checkout (can lose work), worktree.create
 */

const { execFileSync, execSync } = require('child_process');
const path = require('path');
const { BaseDriver } = require('../sdk/driver');

class GitDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'git_native',
      application: 'git',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.cwd = opts.cwd || process.cwd();
  }

  _git(args, opts = {}) {
    const start = Date.now();
    try {
      const out = execFileSync('git', args, {
        cwd: this.cwd,
        encoding: 'utf8',
        timeout: opts.timeoutMs || 30000,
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
        { id: 'git.status',          actions: ['run'], mutating: false },
        { id: 'git.diff',            actions: ['run'], mutating: false },
        { id: 'git.log',             actions: ['run'], mutating: false },
        { id: 'git.add',             actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'git.commit',          actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'git.branch',          actions: ['run'], mutating: false },
        { id: 'git.checkout',        actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'git.rev_parse',       actions: ['run'], mutating: false },
        { id: 'git.worktree.create', actions: ['run'], mutating: true,  destructiveActions: ['run'] },
      ],
    };
  }

  async health(ctx) {
    const start = Date.now();
    const problems = [];
    let version = null;
    try {
      const r = this._git(['--version'], { timeoutMs: 5000 });
      if (!r.ok) {
        problems.push({ code: 'GIT_NOT_FOUND', message: r.error, severity: 'error' });
      } else {
        version = r.stdout.trim();
      }
    } catch (e) {
      problems.push({ code: 'GIT_INVOKE_FAILED', message: e.message, severity: 'error' });
    }
    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: version !== null,
      version,
      capabilityCount: 9,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    const issues = [];
    const args = operation.args || {};
    switch (operation.capability) {
      case 'git.commit':
        if (!args.message) issues.push('Missing required arg: message');
        break;
      case 'git.add':
        if (!args.path && !args.all) issues.push('Missing required arg: path or all=true');
        break;
      case 'git.checkout':
        if (!args.ref) issues.push('Missing required arg: ref');
        break;
      case 'git.worktree.create':
        if (!args.path || !args.branch) issues.push('Missing required args: path, branch');
        break;
    }
    return {
      canExecute: issues.length === 0,
      problems: issues,
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(operation, ctx) {
    const opId = operation.id || `git-${Date.now()}`;
    const startedAt = new Date().toISOString();
    const args = operation.args || {};
    let r;

    switch (operation.capability) {
      case 'git.status':
        r = this._git(['status', '--porcelain']);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        const files = r.stdout.split('\n').filter(Boolean).map(l => l.slice(3).trim());
        return this.ok(opId, { data: { files, count: files.length }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.diff':
        r = this._git(args.file ? ['diff', '--', args.file] : ['diff']);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { diff: r.stdout }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.log':
        r = this._git(['log', '--oneline', '-n', String(args.limit || 10)]);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        const commits = r.stdout.split('\n').filter(Boolean);
        return this.ok(opId, { data: { commits, count: commits.length }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.add':
        r = args.all ? this._git(['add', '-A']) : this._git(['add', args.path]);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { added: args.all ? '(all)' : args.path }, stateChanged: true, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.commit':
        r = this._git(['commit', '-m', args.message]);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { output: r.stdout }, stateChanged: true, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.branch':
        r = this._git(['branch', '--list']);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        const branches = r.stdout.split('\n').map(l => l.replace(/^[*\s]+/, '')).filter(Boolean);
        return this.ok(opId, { data: { branches, count: branches.length }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.checkout':
        r = this._git(['checkout', args.ref]);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { ref: args.ref }, stateChanged: true, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.rev_parse':
        r = this._git(['rev-parse', args.what || 'HEAD']);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { sha: r.stdout.trim() }, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      case 'git.worktree.create':
        r = this._git(['worktree', 'add', args.path, args.branch]);
        if (!r.ok) return this.fail(opId, new Error(r.stderr || r.error), { durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });
        return this.ok(opId, { data: { path: args.path, branch: args.branch }, stateChanged: true, durationMs: r.durationMs, startedAt, finishedAt: new Date().toISOString() });

      default:
        return this.fail(opId, new Error(`Unknown git capability: ${operation.capability}`), { durationMs: 0, startedAt, finishedAt: new Date().toISOString() });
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
    return { id: `snap-git-${Date.now()}`, driverId: this.id, createdAt: new Date().toISOString(), restorable: false };
  }

  async restore(snap, ctx) {
    return { restored: false, restoredAt: new Date().toISOString() };
  }

  async shutdown(ctx, policy) {
    return { shutdown: true, shutdownAt: new Date().toISOString() };
  }
}

module.exports = new GitDriver();
module.exports.GitDriver = GitDriver;
