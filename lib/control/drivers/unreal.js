'use strict';

/**
 * lib/control/drivers/unreal.js
 * ══════════════════════════════════════════════════════════════
 * Native Unreal Engine 5.8 driver — wraps the UE editor, build
 * tool, Python subsystem, and asset cooking pipeline as a
 * PurpClawDriver.
 *
 * Per PURPCLAW_DRIVER_SDK_SPEC.md, this driver implements the
 * PurpClawDriver contract (identify, capabilities, health,
 * preflight, execute, verify, recover, snapshot, restore, shutdown).
 *
 * Capabilities:
 *   unreal.info           → UE editor -Version + build info
 *   unreal.project-info   → read .uproject JSON
 *   unreal.python         → run a Python script via UE's bundled Python
 *   unreal.run-uat        → invoke RunUAT.bat with arbitrary command
 *   unreal.build          → invoke Build.bat for a target config
 *   unreal.cook           → cook content for a platform
 *   unreal.editor-status  → is the editor process running
 *
 * Mutating: python, run-uat, build, cook
 * Destructive: build, cook (can delete Intermediate/, Saved/)
 * MCP ranking: never (per PURPCLAW_INTEGRATION_MANIFEST.md §0)
 *
 * Real binary: D:\Epic Games\UE_5.8\Engine\Binaries\Win64\UnrealEditor.exe
 * Real Python: D:\Epic Games\UE_5.8\Engine\Binaries\ThirdParty\Python3\Win64\python.exe
 * Real Build:  D:\Epic Games\UE_5.8\Engine\Build\BatchFiles\Build.bat
 * Real RunUAT: D:\Epic Games\UE_5.8\Engine\Build\BatchFiles\RunUAT.bat
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { BaseDriver } = require('../sdk/driver');

const DEFAULT_ENGINE = 'D:\\Epic Games\\UE_5.8\\Engine';

class UnrealDriver extends BaseDriver {
  constructor(opts = {}) {
    super({
      id: 'unreal_native',
      application: 'unreal',
      surface: 'NATIVE_CLI',
      version: '0.1.0',
      ...opts,
    });
    this.enginePath = opts.enginePath || process.env.UE5_ENGINE || DEFAULT_ENGINE;
    this.projectPath = opts.projectPath || process.env.UE5_PROJECT || null;
    this.editorBin = path.join(this.enginePath, 'Binaries', 'Win64', 'UnrealEditor.exe');
    this.pythonBin = opts.pythonBin || path.join(this.enginePath, 'Binaries', 'ThirdParty', 'Python3', 'Win64', 'python.exe');
    this.buildBat = path.join(this.enginePath, 'Build', 'BatchFiles', 'Build.bat');
    this.uatBat = path.join(this.enginePath, 'Build', 'BatchFiles', 'RunUAT.bat');
    this.workingDir = opts.workingDir || process.cwd();
    this.defaultTimeoutMs = opts.defaultTimeoutMs || 600000; // 10 min — UAT can be slow
  }

  _exec(cmd, args, opts = {}) {
    const start = Date.now();
    try {
      const out = execFileSync(cmd, args, {
        encoding: 'utf8',
        timeout: opts.timeoutMs || this.defaultTimeoutMs,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: opts.cwd || this.workingDir,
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

  async identify(ctx) {
    return {
      driverId: this.id,
      application: this.application,
      version: this.version,
      surface: this.surface,
      detectedAt: new Date().toISOString(),
      enginePath: this.enginePath,
      projectPath: this.projectPath,
    };
  }

  async capabilities(ctx) {
    return {
      application: this.application,
      driverId: this.id,
      capabilities: [
        { id: 'unreal.info',           actions: ['run'], mutating: false },
        { id: 'unreal.project-info',   actions: ['run'], mutating: false },
        { id: 'unreal.python',         actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'unreal.run-uat',        actions: ['run'], mutating: true,  destructiveActions: [] },
        { id: 'unreal.build',          actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'unreal.cook',           actions: ['run'], mutating: true,  destructiveActions: ['run'] },
        { id: 'unreal.editor-status',  actions: ['run'], mutating: false },
      ],
    };
  }

  async health(ctx) {
    const start = Date.now();
    const problems = [];
    let version = null;

    if (!fs.existsSync(this.editorBin)) {
      problems.push({ code: 'UE_EDITOR_MISSING', message: `Editor not found: ${this.editorBin}`, severity: 'error' });
    }
    if (!fs.existsSync(this.pythonBin)) {
      problems.push({ code: 'UE_PYTHON_MISSING', message: `Bundled Python not found: ${this.pythonBin}`, severity: 'error' });
    }
    if (!fs.existsSync(this.buildBat)) {
      problems.push({ code: 'UE_BUILD_BAT_MISSING', message: `Build.bat not found: ${this.buildBat}`, severity: 'error' });
    }
    if (!fs.existsSync(this.uatBat)) {
      problems.push({ code: 'UE_UAT_BAT_MISSING', message: `RunUAT.bat not found: ${this.uatBat}`, severity: 'error' });
    }

    // Detect engine version from Build.version
    const buildVersion = path.join(this.enginePath, 'Build', 'Build.version');
    if (fs.existsSync(buildVersion)) {
      try {
        const data = JSON.parse(fs.readFileSync(buildVersion, 'utf8'));
        version = data.MajorVersion != null ? `${data.MajorVersion}.${data.MinorVersion}.${data.PatchVersion}` : null;
      } catch { /* parse fail */ }
    }

    return {
      driverId: this.id,
      status: problems.some(p => p.severity === 'error') ? 'BROKEN' : 'HEALTHY',
      applicationFound: problems.length === 0,
      version: version || this.version,
      enginePath: this.enginePath,
      capabilityCount: 7,
      latencyMs: Date.now() - start,
      problems,
      checkedAt: new Date().toISOString(),
    };
  }

  async preflight(operation, ctx) {
    const issues = [];
    const cap = operation.capability;
    const args = operation.args || {};

    if (cap === 'unreal.project-info' || cap === 'unreal.build' || cap === 'unreal.cook' || cap === 'unreal.python') {
      if (!args.project) {
        issues.push('Missing required arg: project (path to .uproject)');
      } else {
        const abs = path.resolve(this.workingDir, args.project);
        if (!fs.existsSync(abs)) {
          issues.push(`Project file does not exist: ${abs}`);
        } else if (!abs.toLowerCase().endsWith('.uproject')) {
          issues.push(`Project file is not a .uproject: ${abs}`);
        }
      }
    }

    if (cap === 'unreal.python') {
      if (!args.script && !args.code) {
        issues.push('Missing required arg: script (path) or code (inline string)');
      }
      if (args.script) {
        const abs = path.resolve(this.workingDir, args.script);
        if (!fs.existsSync(abs)) {
          issues.push(`Python script does not exist: ${abs}`);
        }
      }
    }

    if (cap === 'unreal.run-uat') {
      if (!args.command) {
        issues.push('Missing required arg: command (e.g. BuildCookRun, RebuildLighting)');
      }
    }

    if (cap === 'unreal.build') {
      if (!args.target) {
        issues.push('Missing required arg: target (e.g. Editor, Server, <ProjectName>)');
      }
      if (!args.platform) {
        issues.push('Missing required arg: platform (Win64, Linux, Mac)');
      }
      if (!args.configuration) {
        issues.push('Missing required arg: configuration (Debug, DebugGame, Development, Shipping, Test)');
      }
    }

    if (cap === 'unreal.cook') {
      if (!args.platform) {
        issues.push('Missing required arg: platform (Windows, Linux, Mac, Android, IOS)');
      }
    }

    return {
      canExecute: issues.length === 0,
      issues,
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(operation, ctx) {
    const cap = operation.capability;
    const args = operation.args || {};
    const startedAt = new Date().toISOString();

    if (cap === 'unreal.info')          return this._executeInfo(args, startedAt);
    if (cap === 'unreal.project-info')  return this._executeProjectInfo(args, startedAt);
    if (cap === 'unreal.python')        return this._executePython(args, startedAt);
    if (cap === 'unreal.run-uat')       return this._executeRunUat(args, startedAt);
    if (cap === 'unreal.build')         return this._executeBuild(args, startedAt);
    if (cap === 'unreal.cook')          return this._executeCook(args, startedAt);
    if (cap === 'unreal.editor-status') return this._executeEditorStatus(args, startedAt);

    return {
      status: 'FAILURE',
      capability: cap,
      error: `Unknown capability: ${cap}`,
      startedAt,
      completedAt: new Date().toISOString(),
    };
  }

  _executeInfo(args, startedAt) {
    // Use python -c to print unreal version + engine path
    const r = this._exec(this.pythonBin, [
      '-c', 'import sys, json; print(json.dumps({"python": sys.version.split()[0], "executable": sys.executable}))',
    ], { timeoutMs: 15000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'unreal.info',
        error: r.error || r.stderr,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    // Parse Build.version
    const buildVersion = path.join(this.enginePath, 'Build', 'Build.version');
    let engineVersion = null;
    if (fs.existsSync(buildVersion)) {
      try {
        const v = JSON.parse(fs.readFileSync(buildVersion, 'utf8'));
        engineVersion = `${v.MajorVersion}.${v.MinorVersion}.${v.PatchVersion}`;
      } catch { /* */ }
    }
    return {
      status: 'SUCCESS',
      capability: 'unreal.info',
      engineVersion,
      enginePath: this.enginePath,
      python: r.stdout.trim(),
      editorBinary: this.editorBin,
      buildBat: this.buildBat,
      uatBat: this.uatBat,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeProjectInfo(args, startedAt) {
    const project = path.resolve(this.workingDir, args.project);
    const r = this._exec('powershell', [
      '-NoProfile', '-Command',
      `Get-Content '${project}' -Raw | ConvertFrom-Json | ConvertTo-Json -Depth 5`,
    ], { timeoutMs: 15000 });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'unreal.project-info',
        error: r.error || r.stderr,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* leave null */ }
    return {
      status: 'SUCCESS',
      capability: 'unreal.project-info',
      project,
      parsed,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executePython(args, startedAt) {
    const project = path.resolve(this.workingDir, args.project);
    // Build the python invocation: if `code` is provided, use -c; if `script`, use the file
    let pyArgs;
    if (args.code) {
      pyArgs = ['-c', args.code];
    } else {
      const scriptAbs = path.resolve(this.workingDir, args.script);
      pyArgs = [scriptAbs];
    }
    const r = this._exec(this.pythonBin, pyArgs, {
      timeoutMs: args.timeoutMs || 300000,
      cwd: path.dirname(project),
      env: { ...process.env, UE_PROJECT: project, PYTHONUNBUFFERED: '1' },
    });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'unreal.python',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        project,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'unreal.python',
      project,
      code: args.code ? '<inline>' : args.script,
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: 0,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeRunUat(args, startedAt) {
    const project = path.resolve(this.workingDir, args.project || this.projectPath);
    if (!project || !fs.existsSync(project)) {
      return {
        status: 'FAILURE',
        capability: 'unreal.run-uat',
        error: 'Project file does not exist or was not provided',
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }
    const uatArgs = [args.command, `-project=${project}`];
    if (args.platform) uatArgs.push(`-platform=${args.platform}`);
    if (args.map) uatArgs.push(`-map=${args.map}`);
    if (Array.isArray(args.extra)) uatArgs.push(...args.extra);
    const r = this._exec(this.uatBat, uatArgs, {
      timeoutMs: args.timeoutMs || 1200000, // up to 20 min
      cwd: this.enginePath,
    });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'unreal.run-uat',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        project,
        command: args.command,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'unreal.run-uat',
      project,
      command: args.command,
      exitCode: 0,
      stdout: r.stdout.slice(-2000), // tail
      stderr: r.stderr,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeBuild(args, startedAt) {
    const project = path.resolve(this.workingDir, args.project || this.projectPath);
    const target = args.target;
    const platform = args.platform;
    const configuration = args.configuration;
    const buildArgs = [target, platform, configuration, project, args.waitMutex ? `-NoMutex` : ''];
    const r = this._exec(this.buildBat, buildArgs, {
      timeoutMs: args.timeoutMs || 1800000, // up to 30 min for shipping builds
      cwd: this.enginePath,
    });
    if (!r.ok) {
      return {
        status: 'FAILURE',
        capability: 'unreal.build',
        error: r.stderr || r.error,
        exitCode: r.exitCode,
        project,
        target,
        platform,
        configuration,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: r.durationMs,
      };
    }
    return {
      status: 'SUCCESS',
      capability: 'unreal.build',
      project,
      target,
      platform,
      configuration,
      exitCode: 0,
      stdout: r.stdout.slice(-2000),
      stderr: r.stderr,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

  _executeCook(args, startedAt) {
    // Cook delegates to RunUAT BuildCookRun
    return this._executeRunUat({
      project: args.project || this.projectPath,
      command: 'BuildCookRun',
      platform: args.platform,
      map: args.map,
      extra: ['-cook', '-stage', '-pak', '-archive', `-archivedirectory=${args.archive || path.join(this.workingDir, 'Saved', 'Cooked')}`],
      timeoutMs: args.timeoutMs || 1800000,
    }, startedAt);
  }

  _executeEditorStatus(args, startedAt) {
    const r = this._exec('tasklist', ['/FI', 'IMAGENAME eq UnrealEditor.exe', '/FO', 'CSV', '/NH'], { timeoutMs: 10000 });
    const lines = r.stdout.split(/\r?\n/).filter(l => l.trim().length > 0 && l.toLowerCase().includes('unrealeditor.exe'));
    return {
      status: 'SUCCESS',
      capability: 'unreal.editor-status',
      running: lines.length > 0,
      processCount: lines.length,
      processes: lines.map(l => l.replace(/"/g, '').split(',')[0]).filter(Boolean),
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: r.durationMs,
    };
  }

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

  async recover(failure, ctx) {
    return {
      recovered: false,
      reason: 'unreal operations are not auto-recoverable; check engine logs',
      attemptedAt: new Date().toISOString(),
    };
  }

  async snapshot(ctx) {
    return {
      id: `snap-unreal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      driverId: this.id,
      createdAt: new Date().toISOString(),
      restorable: false,
      note: 'unreal driver is stateless; engine state lives in .uproject/Saved/',
    };
  }

  async restore(snapshot, ctx) {
    return { restored: false, reason: 'unreal is stateless' };
  }

  async shutdown(ctx) {
    return { shutdown: true, driverId: this.id, closedAt: new Date().toISOString() };
  }
}

module.exports = UnrealDriver;
module.exports.UnrealDriver = UnrealDriver;
module.exports.default = UnrealDriver;
