'use strict';

/**
 * lib/control/drivers/shell.js
 * ══════════════════════════════════════════════════════════════
 * Native shell driver — wraps the OS shell (cmd.exe on Windows,
 * sh on Unix) as a PurpClawDriver with allowlist, blocklist, and
 * an audit trail. This is the backbone of every direct command
 * invocation that does not have a dedicated native driver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md, this driver implements the
 * PurpClawDriver contract (identify, capabilities, health, preflight,
 * execute, verify, recover, snapshot, restore, shutdown).
 *
 * Capabilities:
 *   shell.run         → exec a single shell command via the OS shell
 *   shell.run-script  → run a script file in the working dir
 *   shell.which       → resolve a command name to its full path (or null)
 *   shell.list-cmds    → return the current allowlist
 *   shell.audit       → return the audit log entries
 *
 * Mutating: shell.run, shell.run-script
 * Destructive: blocked by pattern list
 * MCP ranking: never (per PURPCLAW_INTEGRATION_MANIFEST.md §0)
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { BaseDriver } = require('../sdk/driver');

class ShellDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'shell_native',
      application: 'shell',
      surface: process.platform === 'win32' ? 'NATIVE_CLI' : 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.shellBin = process.platform === 'win32'
      ? (opts.shellBin || process.env.PURPCLAW_SHELL_BIN || 'cmd.exe')
      : (opts.shellBin || process.env.PURPCLAW_SHELL_BIN || '/bin/sh');
    this.shellFlag = process.platform === 'win32' ? '/c' : '-c';
    this.workingDir = opts.workingDir || process.cwd();
    this.allowedCommands = opts.allowedCommands || [
      'git', 'npm', 'node', 'python', 'pytest', 'tsc', 'eslint',
      'ffmpeg', 'ffprobe', 'where', 'where.exe', 'tasklist',
      'powershell', 'powershell.exe', 'curl', 'tar', 'unzip',
      'echo', 'dir', 'ls', 'cat', 'type', 'set', 'env', 'pwd', 'cd',
      'mkdir', 'rmdir', 'del', 'rm', 'move', 'mv', 'cp', 'copy',
      'findstr', 'find', 'grep', 'head', 'tail', 'wc', 'sort',
    ];
    this.blockedPatterns = opts.blockedPatterns || [
      /rm\s+-rf\s+\//i,                // rm -rf / (Unix)
      /rd\s+\/s\s+\/q\s+[a-z]:\\/i,    // rd /s /q C:\ (Windows)
      /format\s+[a-z]:/i,              // format C:
      /mkfs/i,                          // mkfs
      /dd\s+if=/i,                      // dd if=
      /del\s+\/s\s+\/q\s+[a-z]:\\/i,   // del /s /q C:\
      />\s*\/dev\/sd/i,                 // overwrite /dev/sd
      /:\(\s*\)\s*\{\s*:\|\:&\s*\}\s*;\:/,  // fork bomb
    ];
    this.maxTimeoutMs = opts.maxTimeoutMs || 120000;
    this.auditLog = [];
  }

  // ── internal: exec a command through the shell ────────────────────
  _runShell(command, opts = {}) {
    const start = Date.now();
    try {
      const out = execFileSync(this.shellBin, [this.shellFlag, command], {
        cwd: opts.cwd || this.workingDir,
        encoding: 'utf8',
        timeout: opts.timeoutMs || this.maxTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: opts.env || process.env,
      });
      return { ok: true, stdout: out || '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
    } catch (e) {
      return {
        ok: false,
        stdout: (e.stdout || '').toString(),
        stderr: (e.stderr || '').toString(),
        exitCode: e.status != null ? e.status : 1,
        error: e.message,
        durationMs: Date.now() - start,
      };
    }
  }

  // ── internal: exec a script file ─────────────────────────────────
  // Node.js on Windows can't spawn .bat / .cmd files directly
  // (CreateProcess refuses). The shell driver IS the controlled
  // shell interface; using `shell: true` inside the shell driver
  // is the only correct way to invoke .bat / .cmd scripts on
  // Windows. The general "no shell:true" rule applies to
  // uncontrolled spawning elsewhere in the codebase — here we
  // are the explicit, designed-for-this shell.
  _runScript(scriptPath, args = [], opts = {}) {
    const start = Date.now();
    try {
      const out = execFileSync(scriptPath, args, {
        cwd: opts.cwd || path.dirname(scriptPath),
        encoding: 'utf8',
        timeout: opts.timeoutMs || this.maxTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: opts.env || process.env,
        shell: process.platform === 'win32', // required for .bat / .cmd on Windows
      });
      return { ok: true, stdout: out || '', stderr: '', exitCode: 0, durationMs: Date.now() - start };
    } catch (e) {
      return {
        ok: false,
        stdout: (e.stdout || '').toString(),
        stderr: (e.stderr || '').toString(),
        exitCode: e.status != null ? e.status : 1,
        error: e.message,
        durationMs: Date.now() - start,
      };
    }
  }

  // ── safety: gate 1 — allowlist ────────────────────────────────────
  _gateAllowlist(command) {
    // First token (trim leading whitespace, strip quotes)
    const trimmed = command.trim().replace(/^["']|["']$/g, '');
    const first = trimmed.split(/\s+/)[0];
    if (!this.allowedCommands.includes(first)) {
      return {
        passed: false,
        reason: `Command '${first}' not in allowlist. Allowed: ${this.allowedCommands.join(', ')}`,
      };
    }
    return { passed: true };
  }

  // ── safety: gate 2 — blocklist patterns ──────────────────────────
  _gateBlocklist(command) {
    for (const pattern of this.blockedPatterns) {
      if (pattern.test(command)) {
        return { passed: false, reason: `Command matches dangerous pattern: ${pattern}` };
      }
    }
    return { passed: true };
  }

  // ── safety: gate 3 — working dir within project root ─────────────
  _gateWorkingDir(cwd) {
    const root = process.cwd();
    if (!cwd.startsWith(root) && !cwd.startsWith('C:\\Users\\Operator') && !cwd.startsWith(os.tmpdir())) {
      return { passed: false, reason: `Working dir escapes allowed roots: ${cwd}` };
    }
    return { passed: true };
  }

  // ── identify ──────────────────────────────────────────────────────
  async identify(ctx) {
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
      shellBin: this.shellBin,
      platform: process.platform,
    };
  }

  // ── capabilities ──────────────────────────────────────────────────
  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'shell.run',         actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'shell.run-script',  actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'shell.which',       actions: ['run'], mutating: false },
        { id: 'shell.list-cmds',   actions: ['run'], mutating: false },
        { id: 'shell.audit',       actions: ['run'], mutating: false },
      ],
    };
  }

  // ── health ────────────────────────────────────────────────────────
  async health(ctx) {
    const start = Date.now();
    const problems = [];
    let version = null;
    // Probe the shell by running a trivial echo + version detection.
    const probeCmd = process.platform === 'win32'
      ? 'echo SHELL_HEALTHY'
      : 'echo SHELL_HEALTHY';
    const r = this._runShell(probeCmd, { timeoutMs: 10000 });
    if (!r.ok || !r.stdout.includes('SHELL_HEALTHY')) {
      problems.push({
        code: 'SHELL_UNREACHABLE',
        message: `Shell binary not reachable: ${this.shellBin} (${r.error || 'exit ' + r.exitCode})`,
        severity: 'error',
      });
    } else {
      // Detect version string (e.g., "Microsoft Windows [Version 10.0.22631.4391]" or bash version)
      const verMatch = r.stdout.match(/Version\s+([\d.]+)/i) || r.stdout.match(/version\s+([\d.]+)/i);
      if (verMatch) version = verMatch[1];
    }
    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: r.ok,
      version: version || this.version,
      capabilityCount: 5,
      allowedCommands: this.allowedCommands.length,
      blockedPatterns: this.blockedPatterns.length,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  // ── preflight ─────────────────────────────────────────────────────
  async preflight(operation, ctx) {
    const issues = [];
    const cap = operation.capability;
    const args = operation.args || {};

    if (cap === 'shell.run') {
      if (!args.command || typeof args.command !== 'string' || args.command.trim() === '') {
        issues.push('Missing required arg: command');
      } else {
        const a = this._gateAllowlist(args.command);
        if (!a.passed) issues.push(a.reason);
        const b = this._gateBlocklist(args.command);
        if (!b.passed) issues.push(b.reason);
        const cwd = args.cwd || this.workingDir;
        const d = this._gateWorkingDir(cwd);
        if (!d.passed) issues.push(d.reason);
      }
    }

    if (cap === 'shell.run-script') {
      if (!args.script) {
        issues.push('Missing required arg: script (path to script file)');
      } else {
        const abs = path.resolve(this.workingDir, args.script);
        if (!fs.existsSync(abs)) {
          issues.push(`Script file does not exist: ${abs}`);
        }
      }
    }

    if (cap === 'shell.which') {
      if (!args.command) {
        issues.push('Missing required arg: command');
      }
    }

    return {
      canExecute: issues.length === 0,
      issues,
      checkedAt: new Date().toISOString(),
    };
  }

  // ── execute ───────────────────────────────────────────────────────
  async execute(operation, ctx) {
    const cap = operation.capability;
    const args = operation.args || {};
    const startedAt = new Date().toISOString();

    if (cap === 'shell.run')         return this._executeRun(args, startedAt);
    if (cap === 'shell.run-script')  return this._executeRunScript(args, startedAt);
    if (cap === 'shell.which')       return this._executeWhich(args, startedAt);
    if (cap === 'shell.list-cmds')   return this._executeListCmds(args, startedAt);
    if (cap === 'shell.audit')       return this._executeAudit(args, startedAt);

    return {
      status: 'FAILURE',
      capability: cap,
      error: `Unknown capability: ${cap}`,
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }

  _executeRun(args, startedAt) {
    const command = args.command;
    const cwd = args.cwd || this.workingDir;
    const r = this._runShell(command, { cwd, timeoutMs: args.timeoutMs });
    const hash = crypto.createHash('sha256').update(command).digest('hex').slice(0, 16);
    const audit = {
      timestamp: Date.now(),
      capability: 'shell.run',
      command,
      cwd,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      hash,
    };
    this.auditLog.push(audit);
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'shell.run',
        command,
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
        stdout: r.stdout,
        stderr: r.stderr,
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'shell.run',
      command,
      cwd,
      exitCode: 0,
      stdout: r.stdout,
      stderr: r.stderr,
      durationMs: r.durationMs,
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }

  _executeRunScript(args, startedAt) {
    // Bypass cmd.exe entirely for the script invocation. The OS's
    // CreateProcess handles .bat / .cmd files natively on Windows;
    // on Unix, execFile will fail loudly if the script isn't
    // executable, which is the correct behaviour. This sidesteps
    // the cmd /c quote-handling minefield for paths with spaces.
    const scriptPath = path.resolve(this.workingDir, args.script);
    const scriptArgs = Array.isArray(args.args) ? args.args : [];
    const r = this._runScript(scriptPath, scriptArgs, { cwd: args.cwd || path.dirname(scriptPath) });
    const hash = crypto.createHash('sha256').update(scriptPath).digest('hex').slice(0, 16);
    this.auditLog.push({
      timestamp: Date.now(),
      capability: 'shell.run-script',
      command: scriptPath,
      cwd: path.dirname(scriptPath),
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      hash,
    });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'shell.run-script',
        script: scriptPath,
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'shell.run-script',
      script: scriptPath,
      exitCode: 0,
      stdout: r.stdout,
      stderr: r.stderr,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeWhich(args, startedAt) {
    const command = args.command;
    const whichCmd = process.platform === 'win32' ? `where ${command}` : `command -v ${command}`;
    const r = this._runShell(whichCmd, { timeoutMs: 5000 });
    const firstLine = r.stdout.split(/\r?\n/).find(l => l.trim().length > 0) || null;
    return {
      status: r.ok && firstLine ? 'SUCCESS' : 'FAILURE',
      capability: 'shell.which',
      command,
      resolved: firstLine ? firstLine.trim() : null,
      exitCode: r.exitCode,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeListCmds(args, startedAt) {
    return {
      status: 'SUCCESS',
      capability: 'shell.list-cmds',
      allowedCommands: this.allowedCommands.slice(),
      blockedPatternCount: this.blockedPatterns.length,
      count: this.allowedCommands.length,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: 0,
    };
  }

  _executeAudit(args, startedAt) {
    const limit = args.limit != null ? Math.min(this.auditLog.length, Number(args.limit)) : this.auditLog.length;
    return {
      status: 'SUCCESS',
      capability: 'shell.audit',
      entries: this.auditLog.slice(-limit),
      total: this.auditLog.length,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: 0,
    };
  }

  // ── verify ────────────────────────────────────────────────────────
  async verify(operation, result, ctx) {
    if (result.status !== 'SUCCESS') {
      return {
        passed: false,
        reason: result.error || 'execute reported non-success',
        verifiedAt: new Date().toISOString(),
      };
    }
    return { passed: true, verifiedAt: new Date().toISOString() };
  }

  // ── recover ───────────────────────────────────────────────────────
  async recover(failure, ctx) {
    return {
      recovered: false,
      reason: 'shell operations are not auto-recoverable',
      attemptedAt: new Date().toISOString(),
    };
  }

  // ── snapshot ──────────────────────────────────────────────────────
  async snapshot(ctx) {
    return {
      id: `snap-shell-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      driverId: this.id,
      createdAt: new Date().toISOString(),
      restorable: false,
      note: 'shell driver is stateless; audit log is held in memory only',
    };
  }

  async restore(snapshot, ctx) {
    return { restored: false, reason: 'shell is stateless' };
  }

  async shutdown(ctx) {
    return {
      shutdown: true,
      driverId: this.id,
      auditEntriesAtShutdown: this.auditLog.length,
      closedAt: new Date().toISOString(),
    };
  }
}

module.exports = ShellDriver;
module.exports.ShellDriver = ShellDriver;
module.exports.default = ShellDriver;
